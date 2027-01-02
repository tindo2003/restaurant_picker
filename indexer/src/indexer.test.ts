import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Browser, Page } from 'playwright-core';
import { MenuStore } from './db/store.js';
import { mergeCompactedMenuDbs } from './db/merge.js';
import { DISHES_FTS_COLUMNS } from './db/fts.js';
import {
  filterAndDedupeSccRecords,
  isNationalFastFoodChain,
  isNonRestaurantName,
  isSantaClaraCountyZip,
  sampleStratifiedCanary,
  sampleStratifiedPilot,
  type RawSccBusiness,
} from './seed/filters.js';
import {
  classifyHostSourceType,
  isCrawlableSourceType,
  isRejectedDomain,
} from './discover/hostPolicy.js';
import { extractPdfLinks, selectMenuSubLinks } from './discover/menuLinks.js';
import {
  OVERTURE_REGION_PRESETS,
  parseBboxString,
} from './config.js';
import {
  filterAndDedupeOverturePlaces,
  runOvertureSeedStage,
} from './seed/overtureSeed.js';
import {
  buildOvertureSpatialIndex,
  isNonFoodOvertureCategory,
  isOvertureFoodCategory,
  matchRestaurantToOverture,
  type OverturePlace,
  type OvertureSeedPlace,
} from './discover/overture.js';
import { AsyncSemaphore, CrawlBlockedError, isPrivateIp } from './net/guard.js';
import {
  DomainRateLimiter,
  looksLikeWafChallenge,
  RobotsCache,
  safeFetchBuffer,
} from './fetch/robots.js';
import {
  classifyPlaywrightNavigationError,
  collectPageMenuOutcome,
  extractDishesFromJsonPayload,
  fetchWithPlaywright,
  type PlaywrightFetchOutcome,
} from './fetch/playwrightFetcher.js';
import {
  BaseCloudBrowserProvider,
  CloudBrowserAuthError,
  CloudBrowserCapError,
  CloudBrowserFetchError,
  CloudBrowserSessionBudget,
  redactSecrets,
  type CloudBrowserErrorKind,
  type ResolvedCloudBrowserEndpoint,
} from './fetch/cloudBrowserProvider.js';
import {
  BrightDataBrowserProvider,
  BrightDataSessionBudget,
  classifyBrightDataError,
  clearBrightDataEndpointCache,
  resolveBrightDataCdpEndpoint,
} from './fetch/brightDataBrowser.js';
import { runCrawlStage } from './fetch/crawlOrchestrator.js';
import {
  GOOGLE_MAPS_MENU_PHOTO_CATEGORY_ID,
  asHttpUrl,
  parseSerpApiMenuPayload,
  runSerpApiBackfillStage,
  type FetchLike,
} from './fetch/serpapiFallback.js';
import {
  detectMediaKind,
  extractTextFromHtml,
  htmlLooksLikeSpaShell,
  looksLikeUnhydratedSpaText,
} from './fetch/staticFetcher.js';
import {
  chunkMenuText,
  dedupeDishesAcrossSnapshots,
  normalizeRawExtractedItem,
  runExtractStage,
  salvageTruncatedDishObjects,
  snapshotLooksExtractable,
} from './extract/dishExtractor.js';
import {
  buildEnrichDishKey,
  classifyEnrichTier,
  runEnrichStage,
  type EnrichInvokeBatchFn,
} from './enrich/dishEnricher.js';
import {
  buildDishEmbeddingText,
  hashEmbeddingText,
  runEmbedStage,
  type EmbedBatchFn,
} from './embed/dishEmbedder.js';
import {
  computeL2NormInt8,
  cosineSimilarityInt8,
  quantizeToInt8,
} from './db/vector.js';
import { BudgetCapError, BudgetTracker } from './budget.js';
import { parseStrictNumericOpt } from './utils/cliOptions.js';
import { normalizeBrandKey, normalizeText, sha256 } from './utils/text.js';

describe('Stage 1 — SCC DEH hygiene filter & stratified sampler', () => {
  it('filters out convenience, liquor, schools, hospitals, storage, gas stations, marts, and care centers', () => {
    assert.equal(isNonRestaurantName('7-ELEVEN #2345'), true);
    assert.equal(isNonRestaurantName('LUCKY LIQUORS'), true);
    assert.equal(isNonRestaurantName('STORAGE #SFC-12'), true);
    assert.equal(isNonRestaurantName('APPLE-CAFE 3'), true);
    assert.equal(isNonRestaurantName('SAN JOSE HIGH SCHOOL'), true);
    assert.equal(isNonRestaurantName('ADDIS MART'), true);
    assert.equal(isNonRestaurantName('DE ANZA BLVD GAS'), true);
    assert.equal(isNonRestaurantName('QUEEN OF APOSTLES KITCHEN'), true);
    assert.equal(isNonRestaurantName('LHCF - WHITE BLOSSOM CARE CENTER'), true);
    assert.equal(isNonRestaurantName('TOWNE PLACE SUITES BY MARRIOTT'), true);
    assert.equal(isNonRestaurantName('CRATE & BARREL (STORE 404)'), true);
    assert.equal(isNonRestaurantName('ROTTEN ROBBIE #11'), true);
    assert.equal(isNonRestaurantName('FOOD MAXX 461-BAKERY'), true);
    assert.equal(isNonRestaurantName('PHO HA NOI'), false);
    assert.equal(isNonRestaurantName('MEET FRESH'), false);
    assert.equal(isNonRestaurantName('LA PLAZA MARKET TAQUERIA'), false);
  });

  it('dedupes multi-permit restaurants at same address within 75m and samples deterministically', () => {
    const rows: RawSccBusiness[] = [
      {
        business_id: 'PR01',
        name: 'COM TAM THIEN HUONG',
        address: '1111 STORY RD',
        city: 'SAN JOSE',
        postal_code: '95122-1234',
        latitude: '37.3324',
        longitude: '-121.8551',
      },
      {
        business_id: 'PR02',
        name: 'COM TAM THIEN HUONG KITCHEN',
        address: '1111 STORY RD',
        city: 'SAN JOSE',
        postal_code: '95122',
        latitude: '37.33241',
        longitude: '-121.85512',
        phone_number: '+14085551234',
      },
      {
        business_id: 'PR03',
        name: '7-ELEVEN FOOD STORE',
        address: '1200 STORY RD',
        city: 'SAN JOSE',
        postal_code: '95122',
        latitude: '37.333',
        longitude: '-121.850',
      },
    ];

    const res = filterAndDedupeSccRecords(rows);
    assert.equal(res.filteredOutCount, 1);
    assert.equal(res.dedupedCount, 1);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].postal_code, '95122');
    assert.equal(res.accepted[0].phone, '+14085551234');

    const s1 = sampleStratifiedPilot(res.accepted);
    const s2 = sampleStratifiedPilot(res.accepted);
    assert.deepEqual(s1, s2);
  });
});

describe('Stage 2 — Host policy, Overture matching, and menu link ranker', () => {
  it('classifies official sites, first-party ordering, link hubs, marketplaces, and rejects non-food/school/gov domains', () => {
    assert.equal(classifyHostSourceType('https://comtamthienhuong.net/'), 'official_site');
    assert.equal(classifyHostSourceType('https://order.toasttab.com/online/demo'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://demo.square.site/menu'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://www.ezcater.com/catering/pvt/bills-cafe'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://linktr.ee/phokingsj'), 'link_hub');
    assert.equal(classifyHostSourceType('https://www.doordash.com/store/demo'), 'third_party_marketplace');
    assert.equal(isCrawlableSourceType('official_site'), true);
    assert.equal(isCrawlableSourceType('first_party_ordering'), true);
    assert.equal(isCrawlableSourceType('link_hub'), true);
    assert.equal(isCrawlableSourceType('third_party_marketplace'), false);
    assert.equal(isRejectedDomain('https://www.newsbreak.com/california/san-jose/foo'), true);
    assert.equal(isRejectedDomain('https://www.exxon.com/en/find-station/foo'), true);
    assert.equal(isRejectedDomain('http://www.qofa-school.org/'), true);
    assert.equal(isRejectedDomain('https://www.sanjoseca.gov/facility'), true);
  });

  it('ranks CDN PDF, off-domain Toast/EzCater ordering links, and Linktree children while blocking nutrition PDFs and alcohol/press noise', () => {
    const html = `
      <html><body>
        <a href="https://www.newsbreak.com/article">Press Coverage</a>
        <a href="/wine-and-cocktails">Wine & Cocktail List</a>
        <a href="/catering">Catering</a>
        <a href="https://static1.squarespace.com/Chai+Nutritional+Facts+Table.pdf">Nutritional Facts PDF</a>
        <a href="/dessert-boba-menu">Desserts & Boba Menu</a>
        <a href="/locations">San Jose Locations</a>
        <a href="https://cdn.example-static.com/uploads/food-menu.pdf">Full Food Menu PDF</a>
        <a href="https://order.toasttab.com/online/pho-demo">Order Online</a>
        <a href="https://www.ezcater.com/catering/pvt/bills-cafe">Order Catering Menu</a>
        <a href="https://www.doordash.com/store/demo">DoorDash</a>
      </body></html>
    `;
    const links = selectMenuSubLinks('https://comtamthienhuong.net/', html, 10);
    const urls = links.map((l) => l.url);

    assert.ok(urls.includes('https://cdn.example-static.com/uploads/food-menu.pdf'));
    assert.ok(urls.includes('https://order.toasttab.com/online/pho-demo'));
    assert.ok(urls.includes('https://www.ezcater.com/catering/pvt/bills-cafe'));
    assert.ok(urls.includes('https://comtamthienhuong.net/dessert-boba-menu'));
    assert.ok(urls.includes('https://comtamthienhuong.net/locations'));
    assert.ok(!urls.some((u) => u.includes('Nutritional+Facts')));
    assert.ok(!urls.some((u) => u.includes('doordash.com')));
    assert.ok(!urls.some((u) => u.includes('newsbreak.com')));
    assert.ok(!urls.some((u) => u.includes('wine-and-cocktails')));

    // Linktree hub follows outbound official/ordering links
    const linktreeHtml = `<html><body><a href="https://phoking.square.site/">Our Menu</a><a href="https://www.instagram.com/phoking">IG</a></body></html>`;
    const ltLinks = selectMenuSubLinks('https://linktr.ee/phokingsj', linktreeHtml, 5);
    assert.equal(ltLinks.length, 1);
    assert.equal(ltLinks[0].url, 'https://phoking.square.site/');

    // extractPdfLinks also excludes nutrition PDFs
    const pdfs = extractPdfLinks('https://teaspoonlife.com/', html);
    assert.ok(!pdfs.some((p) => p.includes('Nutritional+Facts')));
  });

  it('matches SCC restaurant to Overture food place and blocks strip-mall gas station false positives', () => {
    const overture: OverturePlace[] = [
      {
        id: 'ov-1',
        name: 'Pho Ha Noi',
        normalized_name: normalizeText('Pho Ha Noi'),
        lat: 37.33165,
        lng: -121.85682,
        websites: ['https://www.doordash.com/store/pho-ha-noi', 'https://phohanoi.com'],
        socials: [],
        phones: ['4085559999'],
        category: 'vietnamese_restaurant',
      },
      {
        id: 'ov-gas',
        name: 'Exxon Mobil San Jose',
        normalized_name: normalizeText('Exxon Mobil San Jose'),
        lat: 37.3237,
        lng: -121.9351,
        websites: ['https://www.exxon.com/en/find-station/san-jose'],
        socials: [],
        phones: [],
        category: 'gas_station',
      },
    ];
    const match = matchRestaurantToOverture(
      {
        name: 'PHO HA NOI',
        normalized_name: 'pho ha noi',
        lat: 37.3316,
        lng: -121.8568,
        phone: '(408) 555-9999',
      },
      overture,
    );
    assert.ok(match);
    assert.equal(match.overture_id, 'ov-1');
    assert.equal(match.website_url, 'https://phohanoi.com/');
    assert.equal(match.source_type, 'official_site');
    assert.equal(match.fallback_url, 'https://www.doordash.com/store/pho-ha-noi');

    assert.equal(isNonFoodOvertureCategory('gas_station'), true);
    assert.equal(isNonFoodOvertureCategory('vietnamese_restaurant'), false);
    const badMatch = matchRestaurantToOverture(
      {
        name: 'YAKINIQ SAN JOSE',
        normalized_name: 'yakiniq san jose',
        lat: 37.3237,
        lng: -121.9351,
        phone: null,
      },
      overture,
    );
    assert.equal(badMatch, null);
  });
});

describe('Stage 3 — SSRF, WAF detection, magic-byte sniffing, and HTML/JSON-LD extraction', () => {
  it('blocks private/loopback/IMDS IPs and detects Cloudflare WAF challenges', () => {
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('169.254.169.254'), true);
    assert.equal(isPrivateIp('10.20.30.40'), true);
    assert.equal(isPrivateIp('::1'), true);
    assert.equal(isPrivateIp('::ffff:192.168.1.5'), true);
    assert.equal(isPrivateIp('8.8.8.8'), false);

    assert.equal(
      looksLikeWafChallenge(403, '<html><title>Just a moment...</title></html>'),
      true,
    );
    // SiteGround CAPTCHA returns HTTP 202 with sg-captcha header and/or /.well-known/sgcaptcha meta refresh
    assert.equal(
      looksLikeWafChallenge(
        202,
        '<html><head><meta http-equiv="refresh" content="0;/.well-known/sgcaptcha/?r=%2F"></head></html>',
      ),
      true,
    );
    assert.equal(
      looksLikeWafChallenge(202, '<html><body></body></html>', {
        'sg-captcha': 'challenge',
      }),
      true,
    );
    assert.equal(
      looksLikeWafChallenge(
        202,
        '<html><body><h1>Order Accepted</h1></body></html>',
      ),
      false,
    );
    assert.equal(
      looksLikeWafChallenge(200, '<html><body><h1>Pho Menu</h1><p>Pho Tai $14.95</p></body></html>'),
      false,
    );
  });

  it('includes probe_blocked and probe_timeout in SerpApi --verified-only Priority #1 ahead of marketplace_only', () => {
    const store = new MenuStore(':memory:');
    try {
      const mktId = store.upsertRestaurant({
        external_id: 'serp-prio-mkt',
        name: 'Marketplace Spot',
        postal_code: '95122',
      });
      store.updateRestaurantResolution(mktId, {
        website_url: null,
        website_source: 'nova_grounding',
        source_type: 'third_party_marketplace',
        fallback_url: 'https://www.facebook.com/example',
        crawl_status: 'no_website',
        error_reason: 'marketplace_only',
      });

      const noWebId = store.upsertRestaurant({
        external_id: 'serp-prio-noweb',
        name: 'Ghost Permit',
        postal_code: '95122',
      });
      store.updateRestaurantResolution(noWebId, {
        website_url: null,
        website_source: 'none',
        source_type: null,
        crawl_status: 'no_website',
        error_reason: 'no_website',
      });

      const probeTimeoutId = store.upsertRestaurant({
        external_id: 'serp-prio-timeout',
        name: 'DUC HUONG',
        postal_code: '95116',
      });
      store.updateRestaurantResolution(probeTimeoutId, {
        website_url: 'https://duchuongsandwiches.com/',
        website_source: 'nova_grounding',
        source_type: 'official_site',
        crawl_status: 'failed',
        error_reason: 'probe_timeout: timeout',
      });

      const probeBlockedId = store.upsertRestaurant({
        external_id: 'serp-prio-blocked',
        name: 'BANH MI OVEN',
        postal_code: '95122',
      });
      store.updateRestaurantResolution(probeBlockedId, {
        website_url: 'https://banhmioven.com/',
        website_source: 'nova_grounding',
        source_type: 'official_site',
        crawl_status: 'failed',
        error_reason: 'probe_blocked: HTTP 503',
      });

      const crawlTimeoutId = store.upsertRestaurant({
        external_id: 'serp-prio-crawl-timeout',
        name: 'THANH HUONG',
        postal_code: '95122',
      });
      store.updateRestaurantResolution(crawlTimeoutId, {
        website_url: 'https://thanhhuong.example.com/',
        website_source: 'nova_grounding',
        source_type: 'official_site',
        crawl_status: 'failed',
        error_reason: 'timeout: Timeout fetching https://thanhhuong.example.com/',
      });

      const verified = store.getRestaurantsForStage('serpapi_backfill', {
        verifiedOnly: true,
      });
      const ids = verified.map((r) => r.id);
      assert.deepEqual(ids, [probeTimeoutId, probeBlockedId, crawlTimeoutId, mktId]);
      assert.ok(!ids.includes(noWebId));
    } finally {
      store.close();
    }
  });

  it('safeFetchBuffer classifies network errors, HTTP statuses, and SiteGround 202 sg-captcha into CrawlBlockedError taxonomy', async () => {
    const rateLimiter = new DomainRateLimiter(0);
    const robots = new RobotsCache();
    const baseOpts = {
      rateLimiter,
      robots,
      skipRobots: true,
      skipSsrfCheck: true,
    };

    const expectBlocked = async (
      url: string,
      fetchFn: typeof fetch,
      expectedTaxonomy: CrawlBlockedError['taxonomy'],
    ) => {
      await assert.rejects(
        () => safeFetchBuffer(url, { ...baseOpts, fetchFn }),
        (err: unknown) => {
          assert.ok(err instanceof CrawlBlockedError);
          assert.equal(err.taxonomy, expectedTaxonomy);
          return true;
        },
      );
    };

    // TCP reset (ECONNRESET) -> probe_blocked (keeps SerpApi Priority #1)
    await expectBlocked(
      'https://duchuongsandwiches.com/',
      async () => {
        const err = new Error('fetch failed') as Error & {
          cause?: { code?: string; message?: string };
        };
        err.cause = { code: 'ECONNRESET', message: 'read ECONNRESET' };
        throw err;
      },
      'probe_blocked',
    );

    // TimeoutError whose message omits "timeout"/"abort" -> timeout (via err.name)
    await expectBlocked(
      'https://slow-restaurant.example.com/',
      async () => {
        const err = new Error('signal triggered');
        err.name = 'TimeoutError';
        throw err;
      },
      'timeout',
    );

    // UND_ERR_CONNECT_TIMEOUT -> timeout
    await expectBlocked(
      'https://connect-timeout.example.com/',
      async () => {
        const err = new Error('fetch failed') as Error & {
          cause?: { code?: string };
        };
        err.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' };
        throw err;
      },
      'timeout',
    );

    // ENOTFOUND -> dead_domain
    await expectBlocked(
      'https://nonexistent.invalid/',
      async () => {
        const err = new Error('fetch failed') as Error & {
          cause?: { code?: string };
        };
        err.cause = { code: 'ENOTFOUND' };
        throw err;
      },
      'dead_domain',
    );

    // HTTP 503 (non-WAF) and HTTP 502 -> probe_blocked
    await expectBlocked(
      'https://temp-503.example.com/',
      async () =>
        new Response('Service temporarily unavailable', {
          status: 503,
          headers: { 'content-type': 'text/plain' },
        }),
      'probe_blocked',
    );
    await expectBlocked(
      'https://temp-502.example.com/',
      async () =>
        new Response('Bad Gateway', {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        }),
      'probe_blocked',
    );

    // HTTP 404 and HTTP 410 -> dead_domain
    await expectBlocked(
      'https://missing-404.example.com/menu',
      async () => new Response('Not Found', { status: 404 }),
      'dead_domain',
    );
    await expectBlocked(
      'https://gone-410.example.com/menu',
      async () => new Response('Gone', { status: 410 }),
      'dead_domain',
    );

    // SiteGround HTTP 202 with sg-captcha header -> blocked_waf
    await expectBlocked(
      'https://duchuongsandwiches.com/',
      async () =>
        new Response('<html><body></body></html>', {
          status: 202,
          headers: {
            'content-type': 'text/html',
            'sg-captcha': 'challenge',
          },
        }),
      'blocked_waf',
    );

    // SiteGround HTTP 202 with /.well-known/sgcaptcha meta refresh -> blocked_waf
    await expectBlocked(
      'https://duchuongsandwiches.com/menu',
      async () =>
        new Response(
          '<html><head><meta http-equiv="refresh" content="0;/.well-known/sgcaptcha/?r=%2Fmenu"></head></html>',
          {
            status: 202,
            headers: { 'content-type': 'text/html' },
          },
        ),
      'blocked_waf',
    );

    // Clean HTTP 200 succeeds
    const ok = await safeFetchBuffer('https://clean-menu.example.com/', {
      ...baseOpts,
      fetchFn: async () =>
        new Response('<html><body><h1>Banh Mi Dac Biet $8.50</h1></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.finalUrl, 'https://clean-menu.example.com/');
    assert.match(ok.buffer.toString('utf8'), /Banh Mi Dac Biet/);
  });

  it('classifyPlaywrightNavigationError preserves timeout, dead_domain, probe_blocked, unknown_error, and existing CrawlBlockedError', () => {
    const url = 'https://order.online/store/duc-huong-san-jose';

    // Playwright TimeoutError -> timeout
    const pwTimeout = new Error('page.goto: Timeout 25000ms exceeded.');
    pwTimeout.name = 'TimeoutError';
    const timeoutErr = classifyPlaywrightNavigationError(pwTimeout, url);
    assert.ok(timeoutErr instanceof CrawlBlockedError);
    assert.equal(timeoutErr.taxonomy, 'timeout');

    // TimeoutError with generic message -> timeout (via err.name)
    const namedTimeout = new Error('limit reached');
    namedTimeout.name = 'TimeoutError';
    assert.equal(classifyPlaywrightNavigationError(namedTimeout, url).taxonomy, 'timeout');

    // Chromium ERR_CONNECTION_TIMED_OUT / ERR_TIMED_OUT -> timeout
    assert.equal(
      classifyPlaywrightNavigationError(
        new Error(`page.goto: net::ERR_CONNECTION_TIMED_OUT at ${url}`),
        url,
      ).taxonomy,
      'timeout',
    );
    assert.equal(
      classifyPlaywrightNavigationError(
        new Error(`page.goto: net::ERR_TIMED_OUT at ${url}`),
        url,
      ).taxonomy,
      'timeout',
    );

    // DNS failure -> dead_domain
    assert.equal(
      classifyPlaywrightNavigationError(
        new Error(`page.goto: net::ERR_NAME_NOT_RESOLVED at ${url}`),
        url,
      ).taxonomy,
      'dead_domain',
    );

    // Connection reset / HTTP2 / TLS errors -> probe_blocked
    for (const msg of [
      `page.goto: net::ERR_CONNECTION_RESET at ${url}`,
      `page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at ${url}`,
      `page.goto: net::ERR_CONNECTION_CLOSED at ${url}`,
      `page.goto: net::ERR_CONNECTION_REFUSED at ${url}`,
      `page.goto: net::ERR_CONNECTION_ABORTED at ${url}`,
      `page.goto: net::ERR_EMPTY_RESPONSE at ${url}`,
      `page.goto: net::ERR_SSL_PROTOCOL_ERROR at ${url}`,
      `page.goto: net::ERR_CERT_AUTHORITY_INVALID at ${url}`,
      `page.goto: net::ERR_SOCKET_NOT_CONNECTED at ${url}`,
    ]) {
      assert.equal(
        classifyPlaywrightNavigationError(new Error(msg), url).taxonomy,
        'probe_blocked',
        `Expected probe_blocked for: ${msg}`,
      );
    }

    // ERR_ABORTED (downloads/frame aborts) & non-network Playwright errors -> unknown_error
    assert.equal(
      classifyPlaywrightNavigationError(
        new Error(`page.goto: net::ERR_ABORTED at ${url}`),
        url,
      ).taxonomy,
      'unknown_error',
    );
    assert.equal(
      classifyPlaywrightNavigationError(
        new Error('Target page, context or browser has been closed'),
        url,
      ).taxonomy,
      'unknown_error',
    );

    // Existing CrawlBlockedError passes through unchanged
    const existing = new CrawlBlockedError('blocked_waf', 'already classified');
    assert.strictEqual(classifyPlaywrightNavigationError(existing, url), existing);
  });

  it('sniffs WebP/PDF magic bytes regardless of Content-Type and extracts JSON-LD menus', () => {
    const webpBuf = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary');
    assert.equal(detectMediaKind(webpBuf, 'image/jpeg'), 'webp');

    const pdfBuf = Buffer.from('%PDF-1.7\n...', 'ascii');
    assert.equal(detectMediaKind(pdfBuf, 'application/octet-stream'), 'pdf');

    const html = `
      <html><head>
        <script type="application/ld+json">
          {"@type":"MenuSection","name":"Noodles","hasMenuItem":[{"@type":"MenuItem","name":"Súp Cua","offers":{"price":"12.50"}}]}
        </script>
      </head><body><h1>Menu</h1></body></html>
    `;
    const extracted = extractTextFromHtml(html);
    assert.match(extracted.jsonLdMenuText, /Súp Cua/);
    assert.match(extracted.jsonLdMenuText, /\$12\.50/);
  });
});

describe('Stage 4 & 5 — Dish dedupe, Dual FTS5 (Vietnamese + CJK), and Budget cap', () => {
  it('parses multi-size variants, deduplicates across overlapping pages, and chunks long menus', () => {
    const d1 = normalizeRawExtractedItem(
      {
        raw_name: '12. Phở Tái',
        canonical_name: 'Pho Tai',
        native_name: 'Phở Tái',
        category: 'Noodle Soups',
        price_raw: '$13.95 / $15.95',
        variants: [
          { label: 'Small', price_raw: '$13.95' },
          { label: 'Large', price_raw: '$15.95' },
        ],
        flavor_tags: ['brothy', 'savory'],
        dietary_tags: ['beef'],
      },
      'https://example.com/lunch',
    )!;

    const d2 = normalizeRawExtractedItem(
      {
        raw_name: 'Pho Tai',
        canonical_name: 'Pho Tai',
        description: 'Rare steak beef noodle soup simmered 12 hours with star anise',
        variants: [{ label: 'X-Large', price_raw: '$18.50' }],
        flavor_tags: ['aromatic'],
        dietary_tags: ['beef'],
      },
      'https://example.com/dinner',
    )!;

    const deduped = dedupeDishesAcrossSnapshots([d1, d2]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].price_min_cents, 1395);
    assert.equal(deduped[0].price_max_cents, 1850);
    assert.equal(deduped[0].variants.length, 3);
    assert.equal(deduped[0].source_urls?.length, 2);
    assert.match(deduped[0].description ?? '', /star anise/);

    const addonPolluted = normalizeRawExtractedItem(
      {
        raw_name: 'Bun Rieu Soup',
        canonical_name: 'Bun Rieu Soup',
        price_raw: '$19.99 +$2 extra noodles',
      },
      'https://example.com/menu',
    )!;
    assert.equal(addonPolluted.price_min_cents, 1999);

    const implausibleSoup = normalizeRawExtractedItem(
      {
        raw_name: 'Bun Rieu Soup',
        canonical_name: 'Bun Rieu Soup',
        price_raw: '$2',
      },
      'https://example.com/menu',
    )!;
    assert.equal(implausibleSoup.price_min_cents, null);
    assert.equal(implausibleSoup.price_max_cents, null);

    const cheapEggRoll = normalizeRawExtractedItem(
      {
        raw_name: 'Egg Roll',
        canonical_name: 'Egg Roll',
        price_raw: '$1.60',
      },
      'https://example.com/menu',
    )!;
    assert.equal(cheapEggRoll.price_min_cents, 160);

    const bigText = Array.from({ length: 400 }, (_, i) => `Dish ${i} — $12.00`).join('\n');
    const chunks = chunkMenuText(bigText, 1200);
    assert.ok(chunks.length >= 5);
  });

  it('searches Vietnamese diacritics and 2-char/3-char CJK substrings via dual FTS5 and syncs on replace', () => {
    const store = new MenuStore(':memory:');
    try {
      const rid = store.upsertRestaurant({
        external_id: 'test-1',
        name: 'Taiwan & Saigon Kitchen',
        address: '100 Story Rd',
        postal_code: '95122',
      });
      const sid = store.upsertSnapshot({
        restaurant_id: rid,
        source_url: 'https://example.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'Súp Cua $12.50\n臭豆腐 Stinky Tofu $11.95',
        content_hash: sha256('sample'),
      });

      store.replaceDishesForRestaurant(rid, sid, sha256('v1'), [
        {
          raw_name: 'Súp Cua',
          canonical_name: 'Crab Asparagus Soup',
          native_name: 'Súp Cua',
          category: 'Soups',
          description: 'Rich crabmeat soup with quail egg',
          price_raw: '$12.50',
          price_min_cents: 1250,
          price_max_cents: 1250,
          variants: [],
          is_addon: false,
          flavor_tags: ['brothy', 'umami'],
          dietary_tags: ['seafood', 'egg'],
          source_url: 'https://example.com/menu',
        },
        {
          raw_name: '臭豆腐 Crispy Stinky Tofu',
          canonical_name: 'Crispy Stinky Tofu',
          native_name: '臭豆腐',
          category: 'Taiwanese Street Food',
          description: 'Deep fried fermented tofu with pickled cabbage',
          price_raw: '$11.95',
          price_min_cents: 1195,
          price_max_cents: 1195,
          variants: [],
          is_addon: false,
          flavor_tags: ['pungent', 'fermented', 'crispy'],
          dietary_tags: ['vegetarian'],
          source_url: 'https://example.com/menu',
        },
        {
          raw_name: 'BÚN ĐẬU MẮM TÔM (2 NGƯỜI ĂN)',
          canonical_name: 'Fried Tofu and Vermicelli with Fermented Shrimp Paste',
          native_name: 'Bún Đậu Mắm Tôm',
          category: 'Specialties',
          description: null,
          price_raw: '$24.95',
          price_min_cents: 2495,
          price_max_cents: 2495,
          variants: [],
          is_addon: false,
          flavor_tags: ['pungent', 'fermented'],
          dietary_tags: ['seafood'],
          source_url: 'https://example.com/menu',
        },
        {
          raw_name: 'Extra Quail Egg',
          canonical_name: 'Extra Quail Egg',
          native_name: null,
          category: 'Add-ons',
          description: null,
          price_raw: '$2.00',
          price_min_cents: 200,
          price_max_cents: 200,
          variants: [],
          is_addon: true,
          flavor_tags: [],
          dietary_tags: ['egg'],
          source_url: 'https://example.com/menu',
        },
      ]);

      // Vietnamese diacritic-insensitive search (including Đ/đ -> D/d folding)
      const supHits = store.searchDishes('sup cua', { zip: '95122' });
      assert.equal(supHits.length, 1);
      assert.equal(supHits[0].native_name, 'Súp Cua');

      const bunDauAscii = store.searchDishes('bun dau mam tom', { zip: '95122' });
      assert.equal(bunDauAscii.length, 1);
      assert.equal(bunDauAscii[0].native_name, 'Bún Đậu Mắm Tôm');

      const bunDauAccented = store.searchDishes('bún đậu mắm tôm', { zip: '95122' });
      assert.equal(bunDauAccented.length, 1);
      assert.equal(bunDauAccented[0].native_name, 'Bún Đậu Mắm Tôm');

      // 2-character CJK substring query ("豆腐" matches "臭豆腐"!)
      const cjk2 = store.searchDishes('豆腐');
      assert.equal(cjk2.length, 1);
      assert.equal(cjk2[0].native_name, '臭豆腐');

      // 3-character CJK query
      const cjk3 = store.searchDishes('臭豆腐');
      assert.equal(cjk3.length, 1);

      // Flavor tag query + max price filter
      const stinky = store.searchDishes('fermented', { maxPriceCents: 1200 });
      assert.equal(stinky.length, 1);
      assert.equal(stinky[0].canonical_name, 'Crispy Stinky Tofu');

      // Add-ons excluded by default
      assert.equal(store.searchDishes('quail egg').length, 1); // Only Súp Cua description, not add-on
      assert.equal(
        store.searchDishes('quail egg', { includeAddons: true }).length,
        2,
      );

      // Re-replace dishes cleanly updates both FTS5 indexes without stale rows
      store.replaceDishesForRestaurant(rid, sid, sha256('v2'), [
        {
          raw_name: '牛肉麵 Beef Noodle Soup',
          canonical_name: 'Beef Noodle Soup',
          native_name: '牛肉麵',
          category: 'Noodles',
          description: 'Braised beef shank noodle soup',
          price_raw: '$16.50',
          price_min_cents: 1650,
          price_max_cents: 1650,
          variants: [],
          is_addon: false,
          flavor_tags: ['rich', 'brothy'],
          dietary_tags: ['beef'],
          source_url: 'https://example.com/menu',
        },
      ]);
      assert.equal(store.searchDishes('豆腐').length, 0);
      assert.equal(store.searchDishes('牛肉').length, 1);
    } finally {
      store.close();
    }
  });

  it('enforces the hard Bedrock USD budget cap', () => {
    const tracker = new BudgetTracker(100, 99.99);
    tracker.assertWithinBudget();
    tracker.recordUsage(100_000, 5_000, 0);
    assert.throws(() => tracker.assertWithinBudget(), BudgetCapError);
  });

  it('salvages complete dish objects from a truncated LLM JSON output', () => {
    const truncated =
      '{"dishes":[{"raw_name":"Súp Cua","canonical_name":"Crab Soup","price_raw":"$12.00"},{"raw_name":"Bánh Cuốn","canonical_name":"Steamed Rice Rolls","price_raw":"$14.50"},{"raw_name":"Cut Off Dish","description":"trun';
    const recovered = salvageTruncatedDishObjects(truncated);
    assert.equal(recovered.length, 2);
    assert.equal(recovered[0].raw_name, 'Súp Cua');
    assert.equal(recovered[1].raw_name, 'Bánh Cuốn');
  });
});

describe('County-scale hardening — spatial index, semaphore, pre-extract gate, recovery & SerpApi Tier 4', () => {
  it('filters county-wide tech campuses and universities while keeping real restaurants', () => {
    assert.equal(isNonRestaurantName('NVIDIA ENDEAVOR CAFE'), true);
    assert.equal(isNonRestaurantName('INTEL SC12 DINING'), true);
    assert.equal(isNonRestaurantName('STANFORD UNIVERSITY DINING'), true);
    assert.equal(isNonRestaurantName('EUREST DINING SERVICES'), true);
    assert.equal(isNonRestaurantName('SILVER CREEK VALLEY COUNTRY CLUB'), true);
    assert.equal(isNonRestaurantName('Pho Ha Noi'), false);
    assert.equal(isNonRestaurantName('Taiwan Porridge Kingdom'), false);
  });

  it('matches Overture places identically via O(1) spatial grid + phone index', () => {
    const places: OverturePlace[] = [
      {
        id: 'ov-far',
        name: 'Pho Ha Noi',
        normalized_name: 'pho ha noi',
        lat: 37.39,
        lng: -122.08,
        websites: ['https://phohanoi-mtv.example.com'],
        socials: [],
        phones: ['6505551234'],
        category: 'vietnamese_restaurant',
      },
      {
        id: 'ov-near',
        name: 'Pho Ha Noi San Jose',
        normalized_name: 'pho ha noi san jose',
        lat: 37.3319,
        lng: -121.8569,
        websites: ['https://phohanoi.com'],
        socials: [],
        phones: ['4085559999'],
        category: 'vietnamese_restaurant',
      },
    ];
    const index = buildOvertureSpatialIndex(places);
    const match = matchRestaurantToOverture(
      {
        name: 'Pho Ha Noi',
        normalized_name: 'pho ha noi',
        lat: 37.3316,
        lng: -121.8568,
        phone: '(408) 555-9999',
      },
      index,
    );
    assert.ok(match);
    assert.equal(match.overture_id, 'ov-near');
    assert.equal(match.website_url, 'https://phohanoi.com/');
  });

  it('strictly bounds concurrent access with AsyncSemaphore', async () => {
    const sem = new AsyncSemaphore(2);
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const flushMicrotasks = async () => {
      for (let i = 0; i < 4; i++) {
        await Promise.resolve();
      }
    };

    const runTask = async () => {
      await sem.acquire();
      try {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
      } finally {
        active--;
        sem.release();
      }
    };

    const allDone = Promise.all([
      runTask(),
      runTask(),
      runTask(),
      runTask(),
      runTask(),
    ]);

    await flushMicrotasks();
    assert.equal(active, 2);
    assert.equal(sem.inFlight, 2);
    assert.equal(releases.length, 2);

    while (releases.length > 0) {
      const release = releases.shift()!;
      release();
      await flushMicrotasks();
      assert.ok(active <= 2);
    }

    await allDone;
    assert.equal(peak, 2);
    assert.equal(sem.inFlight, 0);
  });

  it('blocks nav-only stub pages at $0 in pre-extract gate and marks failed/empty_menu instead of extracted', async () => {
    const navStub = [
      'Home',
      'About Us',
      'Contact',
      'Privacy Policy',
      'Terms of Service',
      'Accept All',
      'Instagram',
      'Facebook',
      '© 2026 Example Restaurant LLC. All rights reserved. Visit us soon!',
    ].join('\n');
    assert.equal(snapshotLooksExtractable(navStub).ok, false);

    const realMenu = [
      '## Appetizers',
      'Súp Cua Măng Tây — Crab & Asparagus Soup $12.95',
      'Gỏi Cuốn — Shrimp & Pork Spring Rolls $9.50',
    ].join('\n');
    assert.equal(snapshotLooksExtractable(realMenu).ok, true);

    const store = new MenuStore(':memory:');
    try {
      const rid = store.upsertRestaurant({
        external_id: 'stub-1',
        name: 'Nav Only Cafe',
        postal_code: '95112',
        website_url: 'https://navonly.example.com',
      });
      store.upsertSnapshot({
        restaurant_id: rid,
        source_url: 'https://navonly.example.com',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: navStub,
        content_hash: sha256(navStub),
      });
      store.updateRestaurantCrawlStatus(rid, 'crawled', null);

      const budget = new BudgetTracker(10, 0);
      const res = await runExtractStage(store, budget);
      assert.equal(res.failed, 1);
      assert.equal(res.extracted, 0);
      assert.equal(budget.sessionCostUsd, 0);

      const updated = store.getRestaurantById(rid);
      assert.equal(updated?.crawl_status, 'failed');
      assert.ok(updated?.error_reason?.startsWith('empty_menu:'));

      // Default stage queries must NOT re-select failed jobs (prevents run-all infinite batch loops)
      assert.equal(store.getRestaurantsForStage('extract').length, 0);
      assert.equal(store.getRestaurantsForStage('extract', { onlyFailed: true }).length, 1);

      // Travel/directory aggregators must never be classified as official_site
      assert.equal(
        classifyHostSourceType('https://wanderlog.com/place/details/437131/back-a-yard-caribbean-grill'),
        'unknown',
      );
    } finally {
      store.close();
    }
  });

  it('recovers stuck running jobs on startup and respects serpapi_calls metrics', () => {
    const store = new MenuStore(':memory:');
    try {
      const rid = store.upsertRestaurant({
        external_id: 'stuck-1',
        name: 'Interrupted Bistro',
        postal_code: '95122',
        website_url: 'https://bistro.example.com',
      });
      store.updateJob(rid, 'crawl', 'running');
      assert.equal(store.getRestaurantsForStage('crawl').length, 0);

      const recovered = store.recoverStuckRunningJobs('crawl');
      assert.equal(recovered, 1);
      assert.equal(store.getRestaurantsForStage('crawl').length, 1);

      store.recordRunMetrics({
        run_id: 'r1',
        stage: 'backfill_serpapi',
        restaurants_processed: 3,
        input_tokens: 0,
        output_tokens: 0,
        serpapi_calls: 6,
        estimated_cost_usd: 0,
        duration_ms: 1200,
      });
      assert.equal(store.getRunTotals().serpApiCalls, 6);
    } finally {
      store.close();
    }
  });

  it('runs quota-capped SerpApi Tier 4 backfill, prioritizes golden spots, and rejects bare domain URLs', async () => {
    assert.equal(asHttpUrl('order.online'), null);
    assert.equal(asHttpUrl('https://order.online/store/123'), 'https://order.online/store/123');

    const parsedBare = parseSerpApiMenuPayload(
      {
        name: 'Da Lat',
        address: '408 E William St',
        city: 'SAN JOSE',
        postal_code: '95112',
      },
      { title: 'Đà Lạt', menu: 'order.online' },
      {
        menu: {
          categories: [
            {
              title: 'Soups',
              items: [{ title: 'Súp Cua', price: '$12.50', description: 'Crab meat soup' }],
            },
          ],
        },
      },
    );
    assert.ok(parsedBare);
    assert.ok(parsedBare.sourceUrl.startsWith('https://www.google.com/maps/search/'));

    const store = new MenuStore(':memory:');
    try {
      const gId = store.upsertRestaurant({
        external_id: 'golden-missed-1',
        name: 'Bun Bo Hue An Nam',
        address: '740 Story Rd Ste 3',
        city: 'SAN JOSE',
        postal_code: '95122',
        is_golden: true,
      });
      store.updateRestaurantCrawlStatus(gId, 'failed', 'blocked_waf: 403');

      const pId = store.upsertRestaurant({
        external_id: 'pilot-missed-2',
        name: 'Another Spot',
        address: '100 Main St',
        city: 'SAN JOSE',
        postal_code: '95112',
        is_golden: false,
      });
      store.updateRestaurantCrawlStatus(pId, 'no_website', 'no_website');

      const mockFetch: FetchLike = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.searchParams.get('engine') === 'google') {
          return new Response(
            JSON.stringify({
              knowledge_graph: {
                title: 'Bun Bo Hue An Nam',
                address: '740 Story Rd, San Jose, CA 95122',
                place_menu_token: 'tok_bbh',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            place: { name: 'Bun Bo Hue An Nam' },
            menu: {
              provider: { name: 'DoorDash' },
              categories: [
                {
                  title: 'Noodle Soups',
                  items: [
                    { title: 'Bún Bò Huế Đặc Biệt', price: '$16.95', description: 'Spicy Hue beef noodle soup with pork knuckle' },
                    { title: 'Bún Riêu Cua', price: '$15.95', description: 'Crab paste tomato vermicelli soup' },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      // Cap at 2 calls -> only processes golden restaurant (2 calls) and stops before pilot restaurant
      const budget = new BudgetTracker(10, 0);
      const summary = await runSerpApiBackfillStage(store, budget, {
        apiKey: 'test-serp-key',
        maxCalls: 2,
        fetchImpl: mockFetch,
      });

      assert.equal(summary.processed, 1);
      assert.equal(summary.recoveredStructured, 1);
      assert.equal(summary.serpApiCalls, 2);
      assert.equal(summary.stoppedAtCallCap, true);

      const goldenAfter = store.getRestaurantById(gId);
      assert.equal(goldenAfter?.crawl_status, 'crawled');
      const snaps = store.getSnapshotsForRestaurant(gId);
      assert.equal(snaps.length, 1);
      assert.equal(snaps[0].fetch_tier, 'serpapi_google');
      assert.ok(snaps[0].raw_text.includes('Bún Bò Huế Đặc Biệt'));
    } finally {
      store.close();
    }
  });

  it('excludes top national QSR/coffee chains & retail/Stanford dorms while keeping regional Bay Area chains and sampling proportionally', () => {
    // Excluded top national chains
    assert.equal(isNationalFastFoodChain('STARBUCKS COFFEE #1234'), true);
    assert.equal(isNationalFastFoodChain('SUBWAY SANDWICHES'), true);
    assert.equal(isNationalFastFoodChain("MCDONALD'S RESTAURANT"), true);
    assert.equal(isNationalFastFoodChain('CHIPOTLE MEXICAN GRILL'), true);
    assert.equal(isNationalFastFoodChain('PANDA EXPRESS #452'), true);

    // Kept regional / California / Asian chains
    assert.equal(isNationalFastFoodChain('IN-N-OUT BURGER'), false);
    assert.equal(isNationalFastFoodChain('PIZZA MY HEART'), false);
    assert.equal(isNationalFastFoodChain('85C BAKERY CAFE'), false);
    assert.equal(isNationalFastFoodChain('DIN TAI FUNG'), false);
    assert.equal(isNationalFastFoodChain('MEET FRESH'), false);
    assert.equal(isNationalFastFoodChain("TOGO'S EATERY"), false);

    // County hygiene leaks
    assert.equal(isNonRestaurantName('ROSS DRESS FOR LESS'), true);
    assert.equal(isNonRestaurantName('24 HOUR FITNESS'), true);
    assert.equal(isNonRestaurantName('ST-WILBUR HALL', 'STANFORD'), true);
    assert.equal(isNonRestaurantName('SIGMA CHI', 'STANFORD'), true);
    assert.equal(isNonRestaurantName('SUITES AVANTI'), true);
    assert.equal(isNonRestaurantName('BUCKSHAW CONCESSIONS'), true);
    assert.equal(isNonRestaurantName('CARAVAN LOUNGE', 'SAN JOSE'), false);

    // Valid SCC ZIPs vs out-of-county/malformed
    assert.equal(isSantaClaraCountyZip('95122'), true);
    assert.equal(isSantaClaraCountyZip('94301'), true);
    assert.equal(isSantaClaraCountyZip('95020'), true);
    assert.equal(isSantaClaraCountyZip('10017'), false);
    assert.equal(isSantaClaraCountyZip('95023'), false);
    assert.equal(isSantaClaraCountyZip('9520'), false);

    // Brand key normalization
    assert.equal(normalizeBrandKey('Pizza My Heart #14 LLC'), 'pizza my heart');
    assert.equal(classifyHostSourceType('https://www.groupon.com/biz/san-jose/foo'), 'unknown');

    const raw: RawSccBusiness[] = [
      { business_id: 'b1', name: 'STARBUCKS COFFEE', city: 'SAN JOSE', postal_code: '95112' },
      { business_id: 'b2', name: 'ROSS DRESS FOR LESS', city: 'SAN JOSE', postal_code: '95122' },
      { business_id: 'b3', name: 'NYC CATERER', city: 'NEW YORK', postal_code: '10017' },
      { business_id: 'b4', name: 'Pho Ha Noi', city: 'SAN JOSE', postal_code: '95122' },
      { business_id: 'b5', name: 'Din Tai Fung', city: 'SANTA CLARA', postal_code: '95050' },
      { business_id: 'b6', name: 'Pizza My Heart', city: 'MOUNTIAN VIEW', postal_code: '94041' },
    ];
    const res = filterAndDedupeSccRecords(raw);
    assert.equal(res.accepted.length, 3);
    assert.equal(res.nationalChainsExcluded, 1);
    assert.equal(res.accepted.find((r) => r.external_id === 'b6')?.city, 'MOUNTAIN VIEW');

    // Proportional canary sampling across multiple cities
    const bigPool = [
      ...Array.from({ length: 60 }, (_, i) => ({
        external_id: `sj-${i}`,
        name: `SJ Spot ${i}`,
        normalized_name: `sj spot ${i}`,
        address: `${i} Main St`,
        city: 'SAN JOSE',
        postal_code: '95112',
        lat: 37.33,
        lng: -121.88,
        phone: null,
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        external_id: `cu-${i}`,
        name: `Cupertino Spot ${i}`,
        normalized_name: `cupertino spot ${i}`,
        address: `${i} Stevens Creek`,
        city: 'CUPERTINO',
        postal_code: '95014',
        lat: 37.32,
        lng: -122.03,
        phone: null,
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        external_id: `pa-${i}`,
        name: `Palo Alto Spot ${i}`,
        normalized_name: `palo alto spot ${i}`,
        address: `${i} University Ave`,
        city: 'PALO ALTO',
        postal_code: '94301',
        lat: 37.44,
        lng: -122.16,
        phone: null,
      })),
    ];
    const canary = sampleStratifiedCanary(bigPool, 20);
    assert.equal(canary.length, 20);
    const byCity = new Map<string, number>();
    for (const c of canary) byCity.set(c.city, (byCity.get(c.city) ?? 0) + 1);
    assert.equal(byCity.get('SAN JOSE'), 12);
    assert.equal(byCity.get('CUPERTINO'), 4);
    assert.equal(byCity.get('PALO ALTO'), 4);
  });

  it('clones menus across regional siblings sharing official domain and skips cloning distinct ordering store slugs', () => {
    const store = new MenuStore(':memory:');
    try {
      const id1 = store.upsertRestaurant({
        external_id: 'pmh-1',
        name: 'Pizza My Heart #1',
        city: 'SAN JOSE',
        postal_code: '95128',
        website_url: 'https://www.pizzamyheart.com/menu',
        source_type: 'official_site',
      });
      const id2 = store.upsertRestaurant({
        external_id: 'pmh-2',
        name: 'Pizza My Heart #2',
        city: 'CUPERTINO',
        postal_code: '95014',
        website_url: 'https://pizzamyheart.com/cupertino',
        source_type: 'official_site',
      });
      const idToast = store.upsertRestaurant({
        external_id: 'pmh-toast',
        name: 'Pizza My Heart #3',
        city: 'SUNNYVALE',
        postal_code: '94086',
        website_url: 'https://order.toasttab.com/online/pizza-my-heart-sunnyvale',
        source_type: 'first_party_ordering',
      });

      const snapId = store.upsertSnapshot({
        restaurant_id: id1,
        source_url: 'https://www.pizzamyheart.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'Big Sur $24.95\nSurfer Joe $23.95\nMaui Wowie $22.95\nPesto Slice $5.50\nGarlic Knots $7.95',
        content_hash: sha256('pmh-menu-v1'),
      });
      store.replaceDishesForRestaurant(
        id1,
        snapId,
        sha256('pmh-combined'),
        ['Big Sur', 'Surfer Joe', 'Maui Wowie', 'Pesto Slice', 'Garlic Knots'].map((name) => ({
          raw_name: name,
          canonical_name: name,
          native_name: null,
          category: 'Pizza',
          description: 'Classic slice',
          price_raw: '$10.00',
          price_min_cents: 1000,
          price_max_cents: 1000,
          variants: [],
          is_addon: false,
          flavor_tags: ['pizza'],
          dietary_tags: [],
          source_url: 'https://www.pizzamyheart.com/menu',
        })),
      );
      store.updateRestaurantCrawlStatus(id1, 'extracted', null);

      // Distinct first_party_ordering Toast URL must NOT match sibling reuse
      const toastReuse = store.tryReuseSiblingMenu(store.getRestaurantById(idToast)!);
      assert.equal(toastReuse, null);

      const reused = store.tryReuseSiblingMenu(store.getRestaurantById(id2)!);
      assert.ok(reused);
      assert.equal(reused.kind, 'dishes');
      assert.equal(reused.sourceRestaurantId, id1);
      assert.equal(reused.count, 5);
      assert.equal(store.getRestaurantById(id2)?.crawl_status, 'extracted');

      const searchHits = store.searchDishes('Big Sur', { zip: '95014' });
      assert.equal(searchHits.length, 1);
      assert.equal(searchHits[0].restaurant_id, id2);
    } finally {
      store.close();
    }
  });

  it('reuses already-extracted dishes by combined_hash at $0 Bedrock cost in runExtractStage', async () => {
    const store = new MenuStore(':memory:');
    try {
      const menuText = 'Appetizers\nSúp Cua Măng Tây $13.50\nGỏi Cuốn $9.50\nPhở Đặc Biệt $17.50';
      const url = 'https://example-chain.com/menu';

      const id1 = store.upsertRestaurant({
        external_id: 'hash-1',
        name: 'Spot A',
        postal_code: '95122',
        website_url: url,
        source_type: 'official_site',
      });
      const id2 = store.upsertRestaurant({
        external_id: 'hash-2',
        name: 'Spot A #2',
        postal_code: '95129',
        website_url: url,
        source_type: 'official_site',
      });
      const idOther = store.upsertRestaurant({
        external_id: 'hash-other',
        name: 'Shabuway',
        postal_code: '95129',
        website_url: url,
        source_type: 'official_site',
      });

      const snap1 = store.upsertSnapshot({
        restaurant_id: id1,
        source_url: url,
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: menuText,
        content_hash: sha256(menuText),
      });
      store.upsertSnapshot({
        restaurant_id: id2,
        source_url: url,
        source_type: 'official_site',
        fetch_tier: 'chain_clone',
        raw_text: menuText,
        content_hash: sha256(menuText),
      });

      const combinedHash = sha256(`${url}:${sha256(menuText)}`);
      store.replaceDishesForRestaurant(id1, snap1, combinedHash, [
        {
          raw_name: 'Súp Cua Măng Tây',
          canonical_name: 'Crab Asparagus Soup',
          native_name: 'Súp Cua Măng Tây',
          category: 'Soups',
          description: null,
          price_raw: '$13.50',
          price_min_cents: 1350,
          price_max_cents: 1350,
          variants: [],
          is_addon: false,
          flavor_tags: ['crab', 'soup'],
          dietary_tags: [],
          source_url: url,
        },
      ]);
      store.updateRestaurantCrawlStatus(id1, 'extracted', null);
      store.updateJob(id1, 'extract', 'done');
      store.updateRestaurantCrawlStatus(id2, 'crawled', null);

      // Unrelated brand sharing the same hospitality-group URL hash must NOT cross-clone
      assert.equal(
        store.tryReuseSiblingMenu(store.getRestaurantById(idOther)!, {
          combinedHash,
          requireExtracted: true,
        }),
        null,
      );

      const budget = new BudgetTracker(10, 0);
      const res = await runExtractStage(store, budget);
      assert.equal(res.processed, 1);
      assert.equal(res.extracted, 1);
      assert.equal(res.cloned, 1);
      assert.equal(budget.sessionCostUsd, 0);
      assert.equal(store.getRestaurantById(id2)?.crawl_status, 'extracted');
      assert.equal(store.searchDishes('sup cua', { zip: '95129' }).length, 1);
    } finally {
      store.close();
    }
  });

  it('falls back to Tier 4B Google Maps Menu Photos OCR (category_id=CgIYIQ) when Tier 4A has no place_menu_token', async () => {
    const store = new MenuStore(':memory:');
    try {
      const rid = store.upsertRestaurant({
        external_id: 'tier4b-1',
        name: 'Taiwan Porridge Kingdom',
        address: '10562 S De Anza Blvd',
        city: 'CUPERTINO',
        postal_code: '95014',
        lat: 37.3167,
        lng: -122.0323,
        is_golden: true,
      });
      store.updateRestaurantCrawlStatus(rid, 'failed', 'blocked_waf: 403');

      let sawMenuCategoryParam = false;
      const mockFetch: FetchLike = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const engine = url.searchParams.get('engine');
        if (engine === 'google') {
          return new Response(
            JSON.stringify({
              knowledge_graph: {
                title: 'Taiwan Porridge Kingdom',
                address: '10562 S De Anza Blvd, Cupertino, CA 95014',
                // No place_menu_token -> triggers Tier 4B
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (engine === 'google_maps') {
          return new Response(
            JSON.stringify({
              place_results: {
                title: 'Taiwan Porridge Kingdom',
                address: '10562 S De Anza Blvd, Cupertino, CA 95014',
                data_id: '0x808fb5a1:0x123456',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (engine === 'google_maps_photos') {
          sawMenuCategoryParam =
            url.searchParams.get('category_id') === GOOGLE_MAPS_MENU_PHOTO_CATEGORY_ID &&
            url.searchParams.get('data_id') === '0x808fb5a1:0x123456';
          return new Response(
            JSON.stringify({
              photos: [
                { image: 'https://lh5.googleusercontent.com/p/menu-photo-1' },
                { image: 'https://lh5.googleusercontent.com/p/menu-photo-2' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      };

      const budget = new BudgetTracker(10, 0);
      const summary = await runSerpApiBackfillStage(store, budget, {
        apiKey: 'test-key',
        maxCalls: 5,
        fetchImpl: mockFetch,
        ocrPhotoImpl: async (_id, urls) => ({
          photosOcrd: urls.length,
          combinedText:
            '--- GOOGLE MENU PHOTO 1 ---\n臭豆腐 Stinky Tofu $12.95\n地瓜稀飯 Sweet Potato Porridge $3.50\n三杯雞 Three Cup Chicken $18.95',
        }),
      });

      assert.equal(sawMenuCategoryParam, true);
      assert.equal(summary.serpApiCalls, 3);
      assert.equal(summary.recoveredMapsPhotosOcr, 1);
      assert.equal(summary.ocrPhotosProcessed, 2);
      assert.equal(store.getRestaurantById(rid)?.crawl_status, 'crawled');
      const snaps = store.getSnapshotsForRestaurant(rid);
      assert.equal(snaps.length, 1);
      assert.equal(snaps[0].fetch_tier, 'vision_ocr');
      assert.ok(snaps[0].raw_text.includes('Stinky Tofu'));
    } finally {
      store.close();
    }
  });

  it('creates rotating WAL-safe SQLite backups capped at maxKeep files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-backup-test-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const backupDir = path.join(tmpDir, 'backups');
    const store = new MenuStore(dbPath);
    try {
      store.upsertRestaurant({
        external_id: 'bk-1',
        name: 'Backup Test Pho',
        postal_code: '95122',
      });
      const b1 = store.createRotatingBackup(backupDir, 'scc-batch', 2);
      // Ensure distinct timestamps on fast filesystems
      fs.writeFileSync(path.join(backupDir, 'scc-batch-2020-01-01.db'), 'old');
      const b2 = store.createRotatingBackup(backupDir, 'scc-batch', 2);
      assert.ok(b1 && b2);
      const files = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db'));
      assert.ok(files.length <= 2, `expected <= 2 backups, got ${files.length}`);
      assert.equal(files.includes('scc-batch-2020-01-01.db'), false);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Track 2 — dish_embeddings, Cohere int8 embed stage, and searchDishesHybrid RRF', () => {
  it('builds deterministic embedding text with canonical_concept, dish_format, vibe_cues, and NO restaurant_name bleed', () => {
    const baseInput = {
      raw_name: '12. Bún Bò Huế Đặc Biệt',
      canonical_name: 'Spicy Hue Beef Noodle Soup',
      native_name: 'Bún Bò Huế',
      category: 'Noodle Soups',
      description: 'Lemongrass chili beef broth with pork knuckle',
      flavor_tags: ['spicy', 'brothy'],
      dietary_tags: ['beef', 'pork'],
      restaurant_name: 'Bun Bo Hue An Nam',
    };
    const baseText = buildDishEmbeddingText(baseInput);
    const enrichedText = buildDishEmbeddingText({
      ...baseInput,
      canonical_concept: 'Bún Bò Huế',
      dish_format: 'noodle_soup',
      vibe_cues: 'fiery comforting rainy day broth',
    });

    assert.match(enrichedText, /12\. Bún Bò Huế Đặc Biệt/);
    assert.match(enrichedText, /\(Spicy Hue Beef Noodle Soup\)/);
    assert.match(enrichedText, /concept: Bún Bò Huế/);
    assert.match(enrichedText, /format: noodle soup/);
    assert.match(enrichedText, /\[Noodle Soups\]/);
    assert.match(enrichedText, /flavors: spicy, brothy/);
    assert.match(enrichedText, /dietary: beef, pork/);
    assert.match(enrichedText, /vibe: fiery comforting rainy day broth/);
    // Restaurant name must NEVER bleed into dish embedding text
    assert.equal(enrichedText.includes('Bun Bo Hue An Nam'), false);
    assert.equal(enrichedText.includes('@ '), false);
    // Enriching fields naturally changes text_hash to trigger re-embedding
    assert.notEqual(hashEmbeddingText(baseText), hashEmbeddingText(enrichedText));

    // Avoid duplicating canonical_name when normalized form equals raw_name
    const sameName = buildDishEmbeddingText({
      raw_name: 'Pho Tai',
      canonical_name: 'Phở Tái',
      restaurant_name: 'Pho Ha Noi',
    });
    assert.equal(sameName.includes('(Phở Tái)'), false);
    assert.equal(sameName.includes('Pho Ha Noi'), false);
  });

  it('computes accurate Int8Array quantization, L2 norm, and cosine similarity with zero-vector safety', () => {
    const a = quantizeToInt8([100, 0, -50, 200]); // 200 clamps to 127
    assert.equal(a[3], 127);

    const v1 = new Int8Array([100, 0, 0, 0]);
    const v2 = new Int8Array([100, 0, 0, 0]);
    const orth = new Int8Array([0, 100, 0, 0]);
    const opp = new Int8Array([-100, 0, 0, 0]);
    const zero = new Int8Array([0, 0, 0, 0]);

    assert.ok(Math.abs(cosineSimilarityInt8(v1, computeL2NormInt8(v1), v2, computeL2NormInt8(v2)) - 1) < 1e-6);
    assert.ok(Math.abs(cosineSimilarityInt8(v1, computeL2NormInt8(v1), orth, computeL2NormInt8(orth))) < 1e-6);
    assert.ok(Math.abs(cosineSimilarityInt8(v1, computeL2NormInt8(v1), opp, computeL2NormInt8(opp)) + 1) < 1e-6);
    assert.equal(cosineSimilarityInt8(v1, computeL2NormInt8(v1), zero, computeL2NormInt8(zero)), 0);
  });

  it('runs incremental Cohere int8 embed stage with text_hash idempotency, batching, budget cap, and ON DELETE CASCADE', async () => {
    const store = new MenuStore(':memory:');
    try {
      const rid = store.upsertRestaurant({
        external_id: 'embed-r1',
        name: 'Pho Ha Noi',
        address: '969 Story Rd',
        city: 'SAN JOSE',
        postal_code: '95122',
        lat: 37.3316,
        lng: -121.8568,
      });
      const sid = store.upsertSnapshot({
        restaurant_id: rid,
        source_url: 'https://phohanoi.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'Pho Ga $15.50\nBun Bo Hue $16.50\nExtra Noodles $3.00',
        content_hash: sha256('pho-menu'),
      });
      store.replaceDishesForRestaurant(rid, sid, sha256('v1'), [
        {
          raw_name: 'Phở Gà',
          canonical_name: 'Chicken Pho Noodle Soup',
          native_name: 'Phở Gà',
          category: 'Noodle Soups',
          description: 'Comforting aromatic ginger chicken broth',
          price_raw: '$15.50',
          price_min_cents: 1550,
          price_max_cents: 1550,
          variants: [],
          is_addon: false,
          flavor_tags: ['comforting', 'brothy'],
          dietary_tags: ['chicken'],
          source_url: 'https://phohanoi.com/menu',
        },
        {
          raw_name: 'Bún Bò Huế',
          canonical_name: 'Spicy Hue Beef Noodle Soup',
          native_name: 'Bún Bò Huế',
          category: 'Noodle Soups',
          description: 'Spicy lemongrass beef noodle soup',
          price_raw: '$16.50',
          price_min_cents: 1650,
          price_max_cents: 1650,
          variants: [],
          is_addon: false,
          flavor_tags: ['spicy', 'brothy'],
          dietary_tags: ['beef'],
          source_url: 'https://phohanoi.com/menu',
        },
        {
          raw_name: 'Extra Noodles',
          canonical_name: 'Extra Noodles',
          native_name: null,
          category: 'Add-ons',
          description: null,
          price_raw: '$3.00',
          price_min_cents: 300,
          price_max_cents: 300,
          variants: [],
          is_addon: true,
          flavor_tags: [],
          dietary_tags: [],
          source_url: 'https://phohanoi.com/menu',
        },
      ]);

      let apiCalls = 0;
      const mockEmbed: EmbedBatchFn = async (texts) => {
        apiCalls++;
        return {
          dims: 4,
          estimatedTokens: texts.length * 25,
          vectors: texts.map((t) =>
            t.includes('Chicken')
              ? new Int8Array([100, 20, 0, 0])
              : new Int8Array([10, 100, 0, 0]),
          ),
        };
      };

      const budget = new BudgetTracker(5, 0);
      const run1 = await runEmbedStage(store, budget, {
        batchSize: 1,
        batchDelayMs: 0,
        embedBatchFn: mockEmbed,
        sleepFn: async () => {},
      });

      // Only the 2 main dishes (is_addon = 0) are embedded across 2 batches
      assert.equal(run1.totalMainDishes, 2);
      assert.equal(run1.embedded, 2);
      assert.equal(run1.skippedUnchanged, 0);
      assert.equal(run1.batchesProcessed, 2);
      assert.equal(apiCalls, 2);
      assert.equal(store.getEmbeddingStats().embedded_dishes, 2);

      // Re-run with unchanged text_hash -> 0 Bedrock calls
      const run2 = await runEmbedStage(store, budget, {
        batchSize: 96,
        batchDelayMs: 0,
        embedBatchFn: mockEmbed,
        sleepFn: async () => {},
      });
      assert.equal(run2.embedded, 0);
      assert.equal(run2.skippedUnchanged, 2);
      assert.equal(apiCalls, 2);

      // Replacing restaurant dishes triggers ON DELETE CASCADE on dish_embeddings
      store.replaceDishesForRestaurant(rid, sid, sha256('v2'), [
        {
          raw_name: 'Phở Gà',
          canonical_name: 'Chicken Pho Noodle Soup',
          native_name: 'Phở Gà',
          category: 'Noodle Soups',
          description: 'Updated free-range chicken broth',
          price_raw: '$16.00',
          price_min_cents: 1600,
          price_max_cents: 1600,
          variants: [],
          is_addon: false,
          flavor_tags: ['comforting', 'brothy'],
          dietary_tags: ['chicken'],
          source_url: 'https://phohanoi.com/menu',
        },
      ]);
      assert.equal(store.getEmbeddingStats().embedded_dishes, 0);

      // Budget cap blocks embedding when prior spend already at cap
      const cappedBudget = new BudgetTracker(1.0, 1.0);
      await assert.rejects(
        () =>
          runEmbedStage(store, cappedBudget, {
            batchDelayMs: 0,
            embedBatchFn: mockEmbed,
            sleepFn: async () => {},
          }),
        BudgetCapError,
      );
    } finally {
      store.close();
    }
  });

  it('performs geo bounding-box + Haversine filtering, relaxed OR FTS5 fallback, and RRF vector+FTS fusion', () => {
    const store = new MenuStore(':memory:');
    try {
      // Restaurant A: Downtown San Jose (~0.2 mi from query center 37.3382, -121.8863)
      const rNear = store.upsertRestaurant({
        external_id: 'geo-near',
        name: 'Saigon Comfort Kitchen',
        address: '100 E Santa Clara St',
        city: 'SAN JOSE',
        postal_code: '95112',
        lat: 37.339,
        lng: -121.885,
      });
      const sNear = store.upsertSnapshot({
        restaurant_id: rNear,
        source_url: 'https://saigoncomfort.example.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'menu',
        content_hash: sha256('near'),
      });
      store.replaceDishesForRestaurant(rNear, sNear, sha256('near-v1'), [
        {
          raw_name: 'Phở Gà Ta',
          canonical_name: 'Free Range Chicken Pho',
          native_name: 'Phở Gà Ta',
          category: 'Soups',
          description: 'Warm soothing ginger chicken broth with rice noodles',
          price_raw: '$15.50',
          price_min_cents: 1550,
          price_max_cents: 1550,
          variants: [],
          is_addon: false,
          flavor_tags: ['brothy', 'comforting'],
          dietary_tags: ['chicken'],
          source_url: 'https://saigoncomfort.example.com/menu',
        },
        {
          raw_name: 'Bánh Cống',
          canonical_name: 'Crispy Shrimp Mung Bean Fritter',
          native_name: 'Bánh Cống',
          category: 'Snacks',
          description: 'Crunchy savory fried rice batter cake with shrimp',
          price_raw: '$9.50',
          price_min_cents: 950,
          price_max_cents: 950,
          variants: [],
          is_addon: false,
          flavor_tags: ['crispy', 'savory'],
          dietary_tags: ['seafood'],
          source_url: 'https://saigoncomfort.example.com/menu',
        },
        {
          raw_name: 'Súp Cua',
          canonical_name: 'Crab Asparagus Soup',
          native_name: 'Súp Cua',
          category: 'Soups',
          description: 'Warm silky crab soup',
          price_raw: '$12.50',
          price_min_cents: 1250,
          price_max_cents: 1250,
          variants: [],
          is_addon: false,
          flavor_tags: ['warm', 'umami'],
          dietary_tags: ['seafood'],
          source_url: 'https://saigoncomfort.example.com/menu',
        },
      ]);

      // Restaurant B: Gilroy (~28 mi away — must be excluded by 5-mile radius filter)
      const rFar = store.upsertRestaurant({
        external_id: 'geo-far',
        name: 'Gilroy Broth House',
        address: '500 First St',
        city: 'GILROY',
        postal_code: '95020',
        lat: 37.0058,
        lng: -121.5683,
      });
      const sFar = store.upsertSnapshot({
        restaurant_id: rFar,
        source_url: 'https://gilroybroth.example.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'menu',
        content_hash: sha256('far'),
      });
      store.replaceDishesForRestaurant(rFar, sFar, sha256('far-v1'), [
        {
          raw_name: 'Rainy Day Chicken Broth',
          canonical_name: 'Comforting Rainy Day Chicken Broth',
          native_name: null,
          category: 'Soups',
          description: 'Comforting rainy day broth with herbs',
          price_raw: '$14.00',
          price_min_cents: 1400,
          price_max_cents: 1400,
          variants: [],
          is_addon: false,
          flavor_tags: ['comforting', 'brothy'],
          dietary_tags: ['chicken'],
          source_url: 'https://gilroybroth.example.com/menu',
        },
      ]);

      const nearDishes = store.getDishesForRestaurant(rNear);
      const farDishes = store.getDishesForRestaurant(rFar);
      const phoGa = nearDishes.find((d) => d.raw_name === 'Phở Gà Ta')!;
      const banhCong = nearDishes.find((d) => d.raw_name === 'Bánh Cống')!;
      const supCua = nearDishes.find((d) => d.raw_name === 'Súp Cua')!;
      const gilroyBroth = farDishes[0]!;

      // Insert synthetic int8 vectors:
      // Query vector for "comforting rainy day broth" = [100, 0, 0, 0]
      // phoGa aligns strongly with broth + matches relaxed OR FTS ("broth") -> hybrid #1!
      // supCua aligns moderately with broth (vector-only) -> #2
      // banhCong is orthogonal -> excluded from vector leg
      // gilroyBroth aligns 1.0 with broth but is 28 mi away -> excluded by geo filter!
      const embedRows = [
        { dish_id: phoGa.id, vec: new Int8Array([100, 10, 0, 0]) },
        { dish_id: supCua.id, vec: new Int8Array([80, 40, 0, 0]) },
        { dish_id: banhCong.id, vec: new Int8Array([0, 100, 0, 0]) },
        { dish_id: gilroyBroth.id, vec: new Int8Array([120, 0, 0, 0]) },
      ];
      store.upsertDishEmbeddingsBatch(
        embedRows.map((e) => ({
          dish_id: e.dish_id,
          model_id: 'cohere.embed-multilingual-v3',
          dims: 4,
          text_hash: sha256(String(e.dish_id)),
          vector_i8: new Uint8Array(e.vec.buffer, e.vec.byteOffset, e.vec.byteLength),
          l2_norm: computeL2NormInt8(e.vec),
        })),
      );

      const hits = store.searchDishesHybrid('comforting rainy day broth', {
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        queryVector: new Int8Array([100, 0, 0, 0]),
        limit: 10,
      });

      // Gilroy spot (28 mi away) must be filtered out
      assert.equal(
        hits.some((h) => h.restaurant_name === 'Gilroy Broth House'),
        false,
      );
      // Phở Gà Ta matches BOTH relaxed FTS ("comforting" / "broth") AND vector -> RRF hybrid #1!
      assert.ok(hits.length >= 2);
      assert.equal(hits[0].dish_id, phoGa.id);
      assert.equal(hits[0].match_source, 'hybrid');
      assert.ok(hits[0].rrf_score > hits[1].rrf_score);
      assert.ok(hits[0].distance_miles !== null && hits[0].distance_miles < 1);
      // Súp Cua rescued by vector leg even without exact query words
      assert.equal(hits[1].dish_id, supCua.id);
      assert.equal(hits[1].match_source, 'vector');

      // Price filter excludes Phở Gà ($15.50) and keeps Súp Cua ($12.50)
      const budgetHits = store.searchDishesHybrid('comforting rainy day broth', {
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        maxPriceCents: 1300,
        queryVector: new Int8Array([100, 0, 0, 0]),
        limit: 10,
      });
      assert.equal(budgetHits.length, 1);
      assert.equal(budgetHits[0].dish_id, supCua.id);
    } finally {
      store.close();
    }
  });

  it('uses maps_first 1-2 call strategy, skips closed & non-food places after 1 call, and respects verifiedOnly ROI order', async () => {
    const store = new MenuStore(':memory:');
    try {
      const wafId = store.upsertRestaurant({
        external_id: 'waf-1',
        name: 'Nick The Greek',
        address: '100 S 2nd St',
        city: 'SAN JOSE',
        postal_code: '95113',
      });
      store.updateRestaurantCrawlStatus(wafId, 'failed', 'blocked_waf: 403');

      const closedId = store.upsertRestaurant({
        external_id: 'closed-1',
        name: 'Old Closed Diner',
        address: '200 Main St',
        city: 'SAN JOSE',
        postal_code: '95113',
      });
      store.updateRestaurantCrawlStatus(closedId, 'no_website', 'marketplace_only');

      const hardwareId = store.upsertRestaurant({
        external_id: 'hw-1',
        name: 'Ace Hardware',
        address: '300 Main St',
        city: 'SAN JOSE',
        postal_code: '95113',
        overture_id: 'ov-hw-1',
      });
      store.updateRestaurantCrawlStatus(hardwareId, 'failed', 'empty_menu: 0 dishes');

      const unverifiedJunkId = store.upsertRestaurant({
        external_id: 'junk-1',
        name: 'Unverified Herb Shop',
        address: '400 Main St',
        city: 'SAN JOSE',
        postal_code: '95113',
      });
      store.updateRestaurantCrawlStatus(unverifiedJunkId, 'no_website', 'no_website');

      // verifiedOnly skips unverifiedJunkId and orders blocked_waf -> marketplace_only -> overture empty_menu
      const ordered = store.getRestaurantsForStage('serpapi_backfill', {
        verifiedOnly: true,
      });
      assert.deepEqual(
        ordered.map((r) => r.id),
        [wafId, closedId, hardwareId],
      );

      let sawGoogleEngine = false;
      const mockFetch: FetchLike = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const engine = url.searchParams.get('engine');
        if (engine === 'google') sawGoogleEngine = true;
        const q = url.searchParams.get('q') ?? '';
        if (engine === 'google_maps') {
          if (q.includes('Nick The Greek')) {
            return new Response(
              JSON.stringify({
                place_results: {
                  title: 'Nick The Greek',
                  address: '100 S 2nd St, San Jose, CA 95113',
                  data_id: 'data_ntg',
                  type: 'Greek restaurant',
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (q.includes('Old Closed Diner')) {
            return new Response(
              JSON.stringify({
                place_results: {
                  title: 'Old Closed Diner',
                  address: '200 Main St, San Jose, CA 95113',
                  data_id: 'data_closed',
                  type: 'Diner',
                  open_state: 'Permanently closed',
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (q.includes('Ace Hardware')) {
            return new Response(
              JSON.stringify({
                place_results: {
                  title: 'Ace Hardware',
                  address: '300 Main St, San Jose, CA 95113',
                  data_id: 'data_hw',
                  type: 'Hardware store',
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        if (engine === 'google_maps_photos' && url.searchParams.get('data_id') === 'data_ntg') {
          return new Response(
            JSON.stringify({
              photos: [{ image: 'https://lh5.googleusercontent.com/p/ntg-menu-1' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      };

      const budget = new BudgetTracker(10, 0);
      const summary = await runSerpApiBackfillStage(store, budget, {
        apiKey: 'test-key',
        maxCalls: 10,
        verifiedOnly: true,
        strategy: 'maps_first',
        fetchImpl: mockFetch,
        ocrPhotoImpl: async (_id, urls) => ({
          photosOcrd: urls.length,
          combinedText:
            '--- GOOGLE MENU PHOTO 1 ---\nBeef/Lamb Gyro Pita $13.95\nFalafel Plate $16.95\nLoukoumades $7.50',
        }),
      });

      assert.equal(sawGoogleEngine, false);
      // 2 calls for Nick The Greek + 1 for closed + 1 for Ace Hardware = 4 total!
      assert.equal(summary.serpApiCalls, 4);
      assert.equal(summary.recoveredMapsPhotosOcr, 1);
      assert.equal(summary.skippedClosed, 1);
      assert.equal(summary.skippedNonFood, 1);
      assert.equal(store.getRestaurantById(wafId)?.crawl_status, 'crawled');
      assert.equal(store.getRestaurantById(closedId)?.error_reason, 'permanently_closed');
      assert.ok(store.getRestaurantById(hardwareId)?.error_reason?.startsWith('non_restaurant_maps:'));
    } finally {
      store.close();
    }
  });
});

describe('Phase 2a — Universal Overture Maps Places Seed & Region Presets', () => {
  it('validates Bay Area region presets and parses custom --bbox strings', () => {
    for (const key of ['sf', 'san_mateo', 'alameda', 'contra_costa', 'scc', 'bay_area_core5'] as const) {
      const box = OVERTURE_REGION_PRESETS[key];
      assert.ok(box.minLon < box.maxLon, `${key} minLon < maxLon`);
      assert.ok(box.minLat < box.maxLat, `${key} minLat < maxLat`);
    }
    const parsed = parseBboxString('-122.52,37.708,-122.355,37.815');
    assert.deepEqual(parsed, {
      minLon: -122.52,
      minLat: 37.708,
      maxLon: -122.355,
      maxLat: 37.815,
    });
    assert.throws(() => parseBboxString('-122.3,37.7,-122.5,37.8'));
    assert.throws(() => parseBboxString('bad,bbox'));
  });

  it('filters Overture places by status/confidence/food category/chains, preserves SF locals, carries crawlable websites, and dedupes 75m keeping richer record', async () => {
    assert.equal(isOvertureFoodCategory('restaurant', 'vietnamese_restaurant', ['food_and_drink', 'restaurant']), true);
    assert.equal(isOvertureFoodCategory('casual_eatery', 'bakery', ['food_and_drink', 'bakery']), true);
    assert.equal(isOvertureFoodCategory('bar', 'cocktail_bar', ['food_and_drink', 'bar']), true);
    assert.equal(isOvertureFoodCategory('lounge', 'airport_lounge', ['food_and_drink', 'lounge']), false);
    assert.equal(isOvertureFoodCategory('distillery', 'distillery', ['food_and_drink', 'distillery']), false);
    assert.equal(isOvertureFoodCategory('grocery_store', 'grocery_store', ['shopping', 'grocery_store']), false);

    // Legacy directory/reservation junk domains caught in SF dry-run must be rejected
    assert.equal(isRejectedDomain('https://sanfrancisco.menupages.com/restaurants/demo'), true);
    assert.equal(isRejectedDomain('http://www.citysearch.com/profile/889381/yamo.html'), true);
    assert.equal(isRejectedDomain('https://www.opentable.com/r/son-and-garden'), true);

    // SF neighborhood/saint names must NOT be falsely filtered by SCC-specific rules
    assert.equal(isNonRestaurantName('St Francis Fountain', 'SAN FRANCISCO'), false);
    assert.equal(isNonRestaurantName('Marina Submarine', 'SAN FRANCISCO'), false);
    assert.equal(isNonRestaurantName('ST-WILBUR HALL', 'STANFORD'), true);
    assert.equal(isNonRestaurantName('Tartine Restaurant Group, Llc', 'SAN FRANCISCO'), true);

    const samplePlaces: OvertureSeedPlace[] = [
      // 1. Valid SF spot with official site + DoorDash fallback
      {
        id: 'ov-tartine',
        name: 'Tartine Bakery',
        normalized_name: normalizeText('Tartine Bakery'),
        lat: 37.7614,
        lng: -122.4241,
        category: 'bakery',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'bakery',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'bakery'],
        operating_status: 'open',
        confidence: 0.99,
        address: '600 Guerrero St',
        city: 'San Francisco',
        postal_code: '94110-1501',
        region: 'CA',
        websites: ['https://www.doordash.com/store/tartine', 'https://tartinebakery.com/'],
        socials: ['https://www.instagram.com/tartinebakery'],
        phones: ['4154872600'],
      },
      // 2. Duplicate within 75m (missing ZIP, lower confidence, no website) -> must collapse into Tartine Bakery
      {
        id: 'ov-tartine-dup',
        name: 'Tartine Bakery SF',
        normalized_name: normalizeText('Tartine Bakery SF'),
        lat: 37.76145,
        lng: -122.42415,
        category: 'bakery',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'bakery',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'bakery'],
        operating_status: 'open',
        confidence: 0.82,
        address: '600 Guerrero St',
        city: 'SF',
        postal_code: '',
        region: 'CA',
        websites: [],
        socials: [],
        phones: [],
      },
      // 2b. Legal-entity LLC duplicate sharing same official URL at same storefront -> must collapse into DBA Tartine Bakery
      {
        id: 'ov-tartine-llc',
        name: '600 Guerrero Holdings Llc',
        normalized_name: normalizeText('600 Guerrero Holdings Llc'),
        lat: 37.76142,
        lng: -122.42412,
        category: 'bakery',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'bakery',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'bakery'],
        operating_status: 'open',
        confidence: 0.99,
        address: '600 Guerrero St',
        city: 'San Francisco',
        postal_code: '94110',
        region: 'CA',
        websites: ['https://tartinebakery.com/'],
        socials: [],
        phones: [],
      },
      // 3. Valid SF spot whose `websites[]` only has Instagram -> website_url MUST remain null (resolve pending), Instagram saved in fallback_url
      {
        id: 'ov-swan',
        name: 'Swan Oyster Depot',
        normalized_name: normalizeText('Swan Oyster Depot'),
        lat: 37.7897,
        lng: -122.4206,
        category: 'seafood_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'seafood_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'seafood_restaurant'],
        operating_status: 'open',
        confidence: 0.98,
        address: '1517 Polk St',
        city: 'San Francisco',
        postal_code: '94109',
        region: 'CA',
        websites: ['https://www.instagram.com/swanoysterdepotsf/'],
        socials: [],
        phones: ['4156731101'],
      },
      // 4. Valid SF local with "St " and "Marina" names -> must NOT be dropped
      {
        id: 'ov-st-francis',
        name: 'St Francis Fountain',
        normalized_name: normalizeText('St Francis Fountain'),
        lat: 37.7525,
        lng: -122.4095,
        category: 'diner',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'diner',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'diner'],
        operating_status: 'open',
        confidence: 0.95,
        address: '2801 24th St',
        city: 'San Francisco',
        postal_code: '94110',
        region: 'CA',
        websites: ['https://order.toasttab.com/online/st-francis-fountain'],
        socials: [],
        phones: [],
      },
      // 5. Filtered out: national chain
      {
        id: 'ov-starbucks',
        name: 'Starbucks',
        normalized_name: normalizeText('Starbucks'),
        lat: 37.78,
        lng: -122.41,
        category: 'coffee_shop',
        basic_category: 'coffee_shop',
        taxonomy_primary: 'coffee_shop',
        taxonomy_hierarchy: ['food_and_drink', 'coffee_shop'],
        operating_status: 'open',
        confidence: 0.99,
        address: '100 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: ['https://starbucks.com'],
        socials: [],
        phones: [],
      },
      // 6. Filtered out: low confidence (< 0.75)
      {
        id: 'ov-low-conf',
        name: 'Ghost Noodle Shop',
        normalized_name: normalizeText('Ghost Noodle Shop'),
        lat: 37.781,
        lng: -122.412,
        category: 'restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'chinese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.62,
        address: '200 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: [],
        socials: [],
        phones: [],
      },
      // 7. Filtered out: operating_status != 'open'
      {
        id: 'ov-closed',
        name: 'Closed Bistro',
        normalized_name: normalizeText('Closed Bistro'),
        lat: 37.782,
        lng: -122.413,
        category: 'restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'french_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'permanently_closed',
        confidence: 0.95,
        address: '300 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: ['https://closedbistro.example.com'],
        socials: [],
        phones: [],
      },
      // 8. Filtered out: non-food category
      {
        id: 'ov-grocery',
        name: 'Corner Fresh Market',
        normalized_name: normalizeText('Corner Fresh Market'),
        lat: 37.783,
        lng: -122.414,
        category: 'grocery_store',
        basic_category: 'grocery_store',
        taxonomy_primary: 'grocery_store',
        taxonomy_hierarchy: ['shopping', 'grocery_store'],
        operating_status: 'open',
        confidence: 0.96,
        address: '400 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: [],
        socials: [],
        phones: [],
      },
    ];

    const filtered = filterAndDedupeOverturePlaces(samplePlaces, { minConfidence: 0.75 });
    assert.equal(filtered.accepted.length, 3);
    assert.equal(filtered.dedupedCount, 2);
    assert.equal(filtered.nationalChainsExcluded, 1);
    assert.equal(filtered.filteredNonOpenOrLowConf, 2);
    assert.equal(filtered.filteredNonFoodCategory, 1);
    assert.equal(filtered.withCrawlableWebsiteCount, 2);
    assert.equal(filtered.withMarketplaceFallbackOnlyCount, 1);

    const tartine = filtered.accepted.find((r) => r.overture_id === 'ov-tartine')!;
    assert.equal(tartine.website_url, 'https://tartinebakery.com/');
    assert.equal(tartine.website_source, 'overture');
    assert.equal(tartine.source_type, 'official_site');
    assert.equal(tartine.fallback_url, 'https://www.doordash.com/store/tartine');
    assert.equal(tartine.postal_code, '94110');

    const swan = filtered.accepted.find((r) => r.overture_id === 'ov-swan')!;
    assert.equal(swan.website_url, null);
    assert.equal(swan.website_source, null);
    assert.equal(swan.fallback_url, 'https://www.instagram.com/swanoysterdepotsf/');

    // Verify runOvertureSeedStage marks pre-populated official sites as resolved/done (skipping Stage 2 nova_grounding)
    // while leaving social-only spots pending for Stage 2 resolve, and merges SF golden benchmark spots without duplication.
    const store = new MenuStore(':memory:');
    try {
      const summary = await runOvertureSeedStage(store, {
        region: 'sf',
        includeGolden: false,
        loadPlacesFn: async () => samplePlaces,
      });
      assert.equal(summary.seeded, 3);
      assert.equal(summary.goldenUpserted, 0);
      assert.equal(summary.withCrawlableWebsite, 2);
      assert.equal(summary.withMarketplaceFallbackOnly, 1);

      const pendingResolve = store.getRestaurantsForStage('resolve');
      assert.deepEqual(
        pendingResolve.map((r) => r.name),
        ['Swan Oyster Depot'],
      );

      const pendingCrawl = store.getRestaurantsForStage('crawl');
      assert.deepEqual(
        pendingCrawl.map((r) => r.name).sort(),
        ['St Francis Fountain', 'Tartine Bakery'],
      );

      // Now run with includeGolden: true -> Tartine Bakery & Swan Oyster Depot merge in-place (is_golden = 1)
      const goldenSummary = await runOvertureSeedStage(store, {
        region: 'sf',
        includeGolden: true,
        loadPlacesFn: async () => samplePlaces,
      });
      assert.equal(goldenSummary.goldenUpserted, 18);
      const allGolden = store.getAllRestaurants().filter((r) => r.is_golden === 1);
      assert.equal(allGolden.length, 18);
      const goldenTartines = store
        .getAllRestaurants()
        .filter((r) => r.name === 'Tartine Bakery');
      assert.equal(goldenTartines.length, 1);
      assert.equal(goldenTartines[0].is_golden, 1);
      assert.equal(goldenTartines[0].website_url, 'https://tartinebakery.com/');
    } finally {
      store.close();
    }
  });
});

describe('Phase 2 — Schema migration, raw_name dedupe, two-tier enrichment, and DB compaction', () => {
  it('non-destructively migrates an older 6-column dishes_fts SQLite DB to 9 columns + enrichment columns', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-migrate-test-'));
    const dbPath = path.join(tmpDir, 'legacy.db');
    try {
      // Create a legacy DB with the old 6-column dishes_fts and without enrichment columns on dishes
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          external_id TEXT NOT NULL UNIQUE,
          overture_id TEXT,
          source TEXT NOT NULL DEFAULT 'scc_deh',
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL,
          address TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT 'SAN JOSE',
          postal_code TEXT NOT NULL DEFAULT '',
          lat REAL, lng REAL, phone TEXT,
          website_url TEXT, website_source TEXT, source_type TEXT, fallback_url TEXT,
          is_golden INTEGER NOT NULL DEFAULT 0, golden_note TEXT,
          crawl_status TEXT NOT NULL DEFAULT 'extracted',
          last_crawled_at TEXT, error_reason TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE menu_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
          source_url TEXT NOT NULL,
          source_type TEXT NOT NULL DEFAULT 'official_site',
          fetch_tier TEXT NOT NULL,
          raw_text TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          char_count INTEGER NOT NULL,
          cache_path TEXT,
          page_count INTEGER NOT NULL DEFAULT 1,
          fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(restaurant_id, source_url)
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
          snapshot_id INTEGER NOT NULL REFERENCES menu_snapshots(id) ON DELETE CASCADE,
          raw_name TEXT NOT NULL,
          canonical_name TEXT NOT NULL,
          native_name TEXT,
          category TEXT,
          description TEXT,
          price_raw TEXT,
          price_min_cents INTEGER,
          price_max_cents INTEGER,
          variants_json TEXT NOT NULL DEFAULT '[]',
          is_addon INTEGER NOT NULL DEFAULT 0,
          flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]',
          source_url TEXT NOT NULL,
          source_urls_json TEXT NOT NULL DEFAULT '[]',
          extracted_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
        );
        CREATE VIRTUAL TABLE dishes_fts_cjk USING fts5(cjk_tokens, tokenize='unicode61');

        INSERT INTO restaurants (id, external_id, name, normalized_name, postal_code)
        VALUES (1, 'leg-1', 'Legacy Pho House', 'legacy pho house', '95122');
        INSERT INTO menu_snapshots (id, restaurant_id, source_url, fetch_tier, raw_text, content_hash, char_count)
        VALUES (1, 1, 'https://legacy.example.com/menu', 'static_html', 'Súp Cua $12.50', 'abc', 15);
        INSERT INTO dishes (id, restaurant_id, snapshot_id, raw_name, canonical_name, native_name, description, price_raw, price_min_cents, price_max_cents, source_url)
        VALUES (10, 1, 1, 'Súp Cua', 'Crab Soup', 'Súp Cua', 'Warm crab soup', '$12.50', 1250, 1250, 'https://legacy.example.com/menu');
        INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
        VALUES (10, 'Sup Cua', 'Crab Soup', 'Sup Cua', 'Warm crab soup', '', '');
      `);
      legacy.close();

      // Re-open with MenuStore -> must auto-migrate dishes columns + 9-column dishes_fts & preserve data
      const store = new MenuStore(dbPath);
      try {
        const dishCols = new Set(
          (store.db.prepare(`PRAGMA table_info(dishes)`).all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        for (const col of ['canonical_concept', 'aliases_json', 'dish_format', 'vibe_cues', 'enriched_at']) {
          assert.equal(dishCols.has(col), true, `missing migrated column dishes.${col}`);
        }

        const ftsCols = (
          store.db.prepare(`PRAGMA table_info(dishes_fts)`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        assert.deepEqual(ftsCols, [...DISHES_FTS_COLUMNS]);

        const hits = store.searchDishes('sup cua', { zip: '95122' });
        assert.equal(hits.length, 1);
        assert.equal(hits[0].dish_id, 10);
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deduplicates by normalized raw_name in dedupeDishesAcrossSnapshots and repeatable store.dedupeDishes()', () => {
    // 1. Extraction-time dedupe when Nova varies canonical_name for identical raw_name
    const sparse = normalizeRawExtractedItem(
      {
        raw_name: 'A1. Súp Măng Cua',
        canonical_name: 'Crab Soup',
        description: null,
        price_raw: null,
        flavor_tags: ['brothy'],
      },
      'https://example.com/lunch',
    )!;
    const rich = normalizeRawExtractedItem(
      {
        raw_name: 'A1. Súp Măng Cua',
        canonical_name: 'Vietnamese Crab & Asparagus Soup',
        native_name: 'Súp Măng Cua',
        category: 'Appetizers',
        description: 'Rich silky crabmeat and white asparagus soup topped with quail egg',
        price_raw: '$13.50',
        flavor_tags: ['umami', 'silky', 'savory'],
        dietary_tags: ['seafood'],
      },
      'https://example.com/dinner',
    )!;

    const merged = dedupeDishesAcrossSnapshots([sparse, rich]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].canonical_name, 'Vietnamese Crab & Asparagus Soup');
    assert.equal(merged[0].native_name, 'Súp Măng Cua');
    assert.equal(merged[0].price_min_cents, 1350);
    assert.ok((merged[0].description ?? '').includes('quail egg'));
    assert.ok(merged[0].flavor_tags.includes('brothy'));
    assert.ok(merged[0].flavor_tags.includes('umami'));
    assert.equal(merged[0].source_urls?.length, 2);

    // 2. Repeatable SQLite store.dedupeDishes() preserves richest row, cascades embeddings, rebuilds FTS5
    const store = new MenuStore(':memory:');
    try {
      const rid = store.upsertRestaurant({
        external_id: 'dup-r1',
        name: 'Saigon Soup Spot',
        postal_code: '95122',
      });
      const sid = store.upsertSnapshot({
        restaurant_id: rid,
        source_url: 'https://saigonsoup.example.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'Súp Cua $13.50',
        content_hash: sha256('dup-menu'),
      });

      // Insert 2 duplicate rows with same normalized raw_name but different canonical_name directly
      store.replaceDishesForRestaurant(rid, sid, sha256('dup-v1'), [
        {
          raw_name: 'Súp Cua',
          canonical_name: 'Crab Soup',
          native_name: null,
          category: null,
          description: null,
          price_raw: null,
          price_min_cents: null,
          price_max_cents: null,
          variants: [],
          is_addon: false,
          flavor_tags: [],
          dietary_tags: [],
          source_url: 'https://saigonsoup.example.com/menu',
        },
        {
          raw_name: 'Sup Cua',
          canonical_name: 'Vietnamese Crab Asparagus Soup',
          native_name: 'Súp Cua',
          category: 'Soups',
          description: 'Silky crabmeat and asparagus soup with quail egg',
          price_raw: '$13.50',
          price_min_cents: 1350,
          price_max_cents: 1350,
          variants: [],
          is_addon: false,
          flavor_tags: ['umami', 'silky'],
          dietary_tags: ['seafood'],
          source_url: 'https://saigonsoup.example.com/menu',
        },
        {
          raw_name: 'Gỏi Cuốn',
          canonical_name: 'Fresh Spring Rolls',
          native_name: 'Gỏi Cuốn',
          category: 'Appetizers',
          description: 'Shrimp and pork wrapped in rice paper',
          price_raw: '$9.50',
          price_min_cents: 950,
          price_max_cents: 950,
          variants: [],
          is_addon: false,
          flavor_tags: ['fresh'],
          dietary_tags: ['seafood'],
          source_url: 'https://saigonsoup.example.com/menu',
        },
      ]);

      const beforeDishes = store.getDishesForRestaurant(rid);
      assert.equal(beforeDishes.length, 3);
      const sparseRow = beforeDishes.find((d) => d.canonical_name === 'Crab Soup')!;
      const richRow = beforeDishes.find((d) => d.canonical_name === 'Vietnamese Crab Asparagus Soup')!;

      // Attach embeddings to both duplicate rows to verify ON DELETE CASCADE on dedupe
      const vec = new Int8Array([50, 50, 0, 0]);
      store.upsertDishEmbeddingsBatch(
        [sparseRow.id, richRow.id].map((dish_id) => ({
          dish_id,
          model_id: 'cohere.embed-multilingual-v3',
          dims: 4,
          text_hash: sha256(String(dish_id)),
          vector_i8: new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
          l2_norm: computeL2NormInt8(vec),
        })),
      );
      assert.equal(store.getEmbeddingStats().embedded_dishes, 2);

      // Dry-run does not modify DB
      const drySummary = store.dedupeDishes({ dryRun: true });
      assert.equal(drySummary.dryRun, true);
      assert.equal(drySummary.duplicateGroups, 1);
      assert.equal(drySummary.duplicatesRemoved, 1);
      assert.equal(store.getDishesForRestaurant(rid).length, 3);

      // Real dedupe keeps richRow, deletes sparseRow, cascades sparseRow's embedding, rebuilds FTS5
      const applied = store.dedupeDishes({ dryRun: false });
      assert.equal(applied.dryRun, false);
      assert.equal(applied.totalDishesBefore, 3);
      assert.equal(applied.totalDishesAfter, 2);
      assert.equal(applied.duplicatesRemoved, 1);
      assert.equal(applied.restaurantsAffected, 1);
      assert.equal(applied.ftsRebuiltRows, 2);

      const afterDishes = store.getDishesForRestaurant(rid);
      assert.equal(afterDishes.length, 2);
      assert.equal(afterDishes.some((d) => d.id === richRow.id), true);
      assert.equal(afterDishes.some((d) => d.id === sparseRow.id), false);
      assert.equal(store.getEmbeddingStats().embedded_dishes, 1);

      const ftsHits = store.searchDishes('sup cua');
      assert.equal(ftsHits.length, 1);
      assert.equal(ftsHits[0].dish_id, richRow.id);

      // Second run is idempotent (0 removed)
      const second = store.dedupeDishes();
      assert.equal(second.duplicatesRemoved, 0);
    } finally {
      store.close();
    }
  });

  it('routes two-tier enrichment (English+desc -> Nova, non-English/no-desc -> Haiku), validates enum, repairs names, updates FTS aliases, and is idempotent', async () => {
    // Key normalization strips menu numbers and size suffixes
    assert.equal(
      buildEnrichDishKey({ raw_name: 'A1. Phở Tái (Large)', canonical_name: 'Pho Tai' }),
      'pho tai',
    );
    assert.equal(
      buildEnrichDishKey({ raw_name: '14. Pho Tai Small', canonical_name: 'Rare Beef Pho' }),
      'pho tai',
    );
    assert.equal(
      buildEnrichDishKey({ raw_name: '#7 - Classic Cheeseburger (Regular)', canonical_name: 'Classic Cheeseburger' }),
      'classic cheeseburger',
    );

    // Tier classifier unit checks
    assert.equal(
      classifyEnrichTier({
        raw_name: 'Classic Cheeseburger',
        canonical_name: 'Classic Cheeseburger',
        description: 'Angus beef patty with cheddar, lettuce, tomato, and house sauce',
      }),
      'tier1_nova',
    );
    assert.equal(
      classifyEnrichTier({
        raw_name: 'Garlic Fries',
        canonical_name: 'Garlic Fries',
        description: null,
      }),
      'tier2_haiku',
    );
    assert.equal(
      classifyEnrichTier({
        raw_name: 'Bánh Canh Cua',
        canonical_name: 'Snail Claypot',
        native_name: 'Bánh Canh Cua',
        description: 'Thick tapioca noodles in rich crab broth',
      }),
      'tier2_haiku',
    );
    assert.equal(
      classifyEnrichTier({
        raw_name: 'Bun Bo Hue',
        canonical_name: 'Spicy Beef Noodle Soup',
        description: 'Lemongrass chili beef broth with vermicelli',
      }),
      'tier2_haiku',
    );

    const store = new MenuStore(':memory:');
    try {
      const r1 = store.upsertRestaurant({
        external_id: 'enr-r1',
        name: 'Bay Area Bistro',
        postal_code: '95122',
        is_golden: true,
      });
      const r2 = store.upsertRestaurant({
        external_id: 'enr-r2',
        name: 'Story Rd Pho',
        postal_code: '95122',
        is_golden: true,
      });
      const s1 = store.upsertSnapshot({
        restaurant_id: r1,
        source_url: 'https://bistro.example.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'menu1',
        content_hash: sha256('menu1'),
      });
      const s2 = store.upsertSnapshot({
        restaurant_id: r2,
        source_url: 'https://storypho.example.com/menu',
        source_type: 'official_site',
        fetch_tier: 'static_html',
        raw_text: 'menu2',
        content_hash: sha256('menu2'),
      });

      store.replaceDishesForRestaurant(r1, s1, sha256('r1-v1'), [
        {
          raw_name: 'Classic Cheeseburger',
          canonical_name: 'Classic Cheeseburger',
          native_name: null,
          category: 'Burgers',
          description: 'Chargrilled beef patty with sharp cheddar on brioche',
          price_raw: '$14.50',
          price_min_cents: 1450,
          price_max_cents: 1450,
          variants: [],
          is_addon: false,
          flavor_tags: ['savory'],
          dietary_tags: ['beef'],
          source_url: 'https://bistro.example.com/menu',
        },
        {
          raw_name: 'Garlic Fries',
          canonical_name: 'Garlic Fries',
          native_name: null,
          category: 'Sides',
          description: null,
          price_raw: '$6.50',
          price_min_cents: 650,
          price_max_cents: 650,
          variants: [],
          is_addon: false,
          flavor_tags: ['crispy'],
          dietary_tags: [],
          source_url: 'https://bistro.example.com/menu',
        },
        {
          raw_name: 'A1. Bánh Canh Cua (Large)',
          canonical_name: 'Snail Claypot',
          native_name: 'Bánh Canh Cua',
          category: 'Noodles',
          description: 'Thick udon-like tapioca noodle soup with lump crab',
          price_raw: '$16.95',
          price_min_cents: 1695,
          price_max_cents: 1695,
          variants: [],
          is_addon: false,
          flavor_tags: ['brothy', 'rich'],
          dietary_tags: ['seafood'],
          source_url: 'https://bistro.example.com/menu',
        },
        {
          raw_name: 'Extra Cheese',
          canonical_name: 'Extra Cheese',
          native_name: null,
          category: 'Add-ons',
          description: null,
          price_raw: '$1.50',
          price_min_cents: 150,
          price_max_cents: 150,
          variants: [],
          is_addon: true,
          flavor_tags: [],
          dietary_tags: [],
          source_url: 'https://bistro.example.com/menu',
        },
      ]);

      // Restaurant 2 shares the stripped key `banh canh cua` with Restaurant 1!
      store.replaceDishesForRestaurant(r2, s2, sha256('r2-v1'), [
        {
          raw_name: '12. Banh Canh Cua Small',
          canonical_name: 'Snail Claypot',
          native_name: null,
          category: 'Soups',
          description: null,
          price_raw: '$14.95',
          price_min_cents: 1495,
          price_max_cents: 1495,
          variants: [],
          is_addon: false,
          flavor_tags: ['savory'],
          dietary_tags: ['seafood'],
          source_url: 'https://storypho.example.com/menu',
        },
      ]);

      const budget = new BudgetTracker(20, 0);

      // Dry-run does not invoke LLM or mutate rows
      let callCount = 0;
      const dryRes = await runEnrichStage(store, budget, {
        dryRun: true,
        invokeBatchFn: async () => {
          callCount++;
          return { items: [], inputTokens: 0, outputTokens: 0 };
        },
      });
      assert.equal(dryRes.dryRun, true);
      assert.equal(dryRes.candidateDishRows, 4); // Excludes is_addon = 1
      assert.equal(dryRes.uniqueDishKeys, 3); // Cheeseburger, Garlic Fries, shared banh canh cua
      assert.equal(dryRes.tier1NovaKeys, 1);
      assert.equal(dryRes.tier2HaikuKeys, 2);
      assert.equal(callCount, 0);

      // Real enrichment with dependency-injected invokeBatchFn
      const routedTiers = new Map<string, { tier: string; modelId: string }>();
      const mockInvoke: EnrichInvokeBatchFn = async ({ tier, modelId, items }) => {
        callCount++;
        for (const item of items) {
          routedTiers.set(item.key, { tier, modelId });
        }
        return {
          inputTokens: 400,
          outputTokens: 200,
          items: items.map((item) => {
            if (item.key === 'classic cheeseburger') {
              return {
                key: item.key,
                canonical_concept: 'Cheeseburger',
                aliases: ['cheeseburger', 'american burger', 'beef burger'],
                dish_format: 'invalid_enum_value', // Must be safely rejected to null!
                vibe_cues: 'juicy charred cheesy savory classic comfort burger',
                repaired_canonical_name: null,
              };
            }
            if (item.key === 'garlic fries') {
              return {
                key: item.key,
                canonical_concept: 'Garlic Fries',
                aliases: ['garlic french fries', 'crispy garlic fries'],
                dish_format: 'fried_snack',
                vibe_cues: 'crispy salty garlicky golden bar snack',
                repaired_canonical_name: null,
              };
            }
            // banh canh cua
            return {
              key: item.key,
              canonical_concept: 'Bánh Canh Cua',
              aliases: ['banh canh cua', 'vietnamese crab udon soup', '蟹肉粗麵'],
              dish_format: 'noodle_soup',
              vibe_cues: 'thick silky rich umami crab tapioca noodle broth',
              repaired_canonical_name: 'Vietnamese Crab Tapioca Noodle Soup',
            };
          }),
        };
      };

      const res = await runEnrichStage(store, budget, {
        concurrency: 1,
        invokeBatchFn: mockInvoke,
      });

      assert.equal(callCount, 2); // 1 Tier 1 Nova batch + 1 Tier 2 Haiku batch
      assert.equal(routedTiers.get('classic cheeseburger')?.tier, 'tier1_nova');
      assert.equal(routedTiers.get('garlic fries')?.tier, 'tier2_haiku');
      assert.equal(routedTiers.get('banh canh cua')?.tier, 'tier2_haiku');
      assert.ok(routedTiers.get('banh canh cua')?.modelId.includes('haiku'));

      assert.equal(res.enrichedKeys, 3);
      assert.equal(res.rowsUpdated, 4); // Shared banh canh cua updated BOTH restaurants!
      assert.equal(res.repairedNames, 1);
      assert.equal(res.invalidFormatCount, 1);
      assert.ok(res.ftsRebuiltRows >= 4);
      assert.ok(res.estimatedCostUsd > 0);
      assert.equal(budget.inputTokens, 400);
      assert.equal(budget.outputTokens, 200);
      assert.equal(budget.haikuInputTokens, 400);
      assert.equal(budget.haikuOutputTokens, 200);
      assert.ok(Math.abs(budget.sessionCostUsd - res.estimatedCostUsd) < 1e-9);

      // Verify Haiku 4.5 pricing trips BudgetCapError earlier than Nova 2 Lite rates for identical tokens
      const novaBudget = new BudgetTracker(0.8, 0);
      novaBudget.recordUsage(500_000, 100_000); // ~$0.40 at Nova rates -> within $0.80 cap
      assert.doesNotThrow(() => novaBudget.assertWithinBudget());

      const haikuBudget = new BudgetTracker(0.8, 0);
      haikuBudget.recordHaikuUsage(500_000, 100_000); // ~$1.00 at Haiku 4.5 rates -> trips $0.80 cap
      assert.throws(() => haikuBudget.assertWithinBudget(), BudgetCapError);

      // Verify SQLite updates & enum rejection
      const r1Dishes = store.getDishesForRestaurant(r1);
      const r2Dishes = store.getDishesForRestaurant(r2);
      const burger = r1Dishes.find((d) => d.raw_name === 'Classic Cheeseburger')!;
      const bcc1 = r1Dishes.find((d) => d.raw_name.includes('Bánh Canh Cua'))!;
      const bcc2 = r2Dishes.find((d) => d.raw_name.includes('Banh Canh Cua'))!;

      assert.equal(burger.dish_format, null); // Invalid enum rejected safely
      assert.equal(burger.canonical_concept, 'Cheeseburger');
      assert.ok(burger.enriched_at);

      assert.equal(bcc1.dish_format, 'noodle_soup');
      assert.equal(bcc1.canonical_name, 'Vietnamese Crab Tapioca Noodle Soup');
      assert.equal(bcc2.dish_format, 'noodle_soup');
      assert.equal(bcc2.canonical_name, 'Vietnamese Crab Tapioca Noodle Soup');
      assert.equal(bcc2.canonical_concept, 'Bánh Canh Cua');

      // Verify FTS5 alias search (both Latin alias and CJK alias!)
      const aliasHits = store.searchDishes('vietnamese crab udon');
      assert.equal(aliasHits.length, 2);
      const cjkAliasHits = store.searchDishes('蟹肉');
      assert.equal(cjkAliasHits.length, 2);
      const formatHits = store.searchDishes('fried_snack');
      assert.equal(formatHits.length, 1);
      assert.equal(formatHits[0].raw_name, 'Garlic Fries');

      // Idempotency: re-running without --force selects 0 candidates and makes 0 LLM calls
      const callsBefore = callCount;
      const rerun = await runEnrichStage(store, budget, {
        invokeBatchFn: mockInvoke,
      });
      assert.equal(rerun.candidateDishRows, 0);
      assert.equal(callCount, callsBefore);

      // Re-running with --force re-selects all 4 main dishes
      const forced = await runEnrichStage(store, budget, {
        force: true,
        dryRun: true,
      });
      assert.equal(forced.candidateDishRows, 4);
    } finally {
      store.close();
    }
  });

  it('compacts database to deployable runtime-only SQLite artifact omitting menu_snapshots while keeping FTS + vectors', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-compact-test-'));
    const srcPath = path.join(tmpDir, 'menus.db');
    const outPath = path.join(tmpDir, 'menus.compact.db');
    try {
      const store = new MenuStore(srcPath);
      try {
        const rid = store.upsertRestaurant({
          external_id: 'cmp-1',
          name: 'Compact Noodle House',
          address: '100 Story Rd',
          city: 'SAN JOSE',
          postal_code: '95122',
          lat: 37.3316,
          lng: -121.8568,
        });
        // Store a bulky 300KB raw menu snapshot to verify meaningful compaction savings
        const bulkyRaw = 'Súp Cua $12.50\n臭豆腐 Stinky Tofu $11.95\n'.repeat(8000);
        const sid = store.upsertSnapshot({
          restaurant_id: rid,
          source_url: 'https://compact.example.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: bulkyRaw,
          content_hash: sha256(bulkyRaw),
        });
        store.replaceDishesForRestaurant(rid, sid, sha256('cmp-v1'), [
          {
            raw_name: 'Súp Cua',
            canonical_name: 'Vietnamese Crab Soup',
            native_name: 'Súp Cua',
            category: 'Soups',
            description: 'Silky crab soup with quail egg',
            price_raw: '$12.50',
            price_min_cents: 1250,
            price_max_cents: 1250,
            variants: [],
            is_addon: false,
            flavor_tags: ['umami', 'silky'],
            dietary_tags: ['seafood'],
            source_url: 'https://compact.example.com/menu',
            canonical_concept: 'Súp Cua',
            aliases: ['sup cua', 'crab asparagus soup', '蟹肉羹'],
            dish_format: 'broth_soup',
            vibe_cues: 'warm silky savory crab broth',
            enriched_at: '2026-12-30 00:00:00',
          },
        ]);
        const dish = store.getDishesForRestaurant(rid)[0]!;
        const vec = new Int8Array([100, 10, 0, 0]);
        store.upsertDishEmbeddingsBatch([
          {
            dish_id: dish.id,
            model_id: 'cohere.embed-multilingual-v3',
            dims: 4,
            text_hash: sha256('cmp-dish'),
            vector_i8: new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
            l2_norm: computeL2NormInt8(vec),
            vibe_cues: dish.vibe_cues,
          },
        ]);
        store.recordRunMetrics({
          run_id: 'cmp-run',
          stage: 'extract',
          restaurants_processed: 1,
          input_tokens: 1000,
          output_tokens: 500,
          estimated_cost_usd: 0.01,
          duration_ms: 500,
        });

        const summary = store.compactDatabase(outPath);
        assert.equal(summary.outputPath, path.resolve(outPath));
        assert.ok(fs.existsSync(outPath));
        assert.equal(fs.existsSync(`${outPath}-wal`), false);
        assert.equal(fs.existsSync(`${outPath}-shm`), false);
        assert.ok(
          summary.outputBytes < summary.sourceBytes,
          `expected compacted size (${summary.outputBytes}) < source size (${summary.sourceBytes})`,
        );
        assert.equal(summary.counts.restaurants, 1);
        assert.equal(summary.counts.dishes, 1);
        assert.equal(summary.counts.mainDishes, 1);
        assert.equal(summary.counts.dishEmbeddings, 1);
        assert.equal(summary.counts.dishesFts, 1);
        assert.equal(summary.counts.dishesFtsCjk, 1);
      } finally {
        store.close();
      }

      // Inspect compacted DB directly with raw read-only DatabaseSync
      const compactDb = new DatabaseSync(outPath, { readOnly: true });
      try {
        const tables = new Set(
          (
            compactDb
              .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
              .all() as Array<{ name: string }>
          ).map((t) => t.name),
        );

        // Runtime tables present
        assert.equal(tables.has('restaurants'), true);
        assert.equal(tables.has('dishes'), true);
        assert.equal(tables.has('dish_embeddings'), true);
        assert.equal(tables.has('dishes_fts'), true);
        assert.equal(tables.has('dishes_fts_cjk'), true);

        // Operational tables omitted
        assert.equal(tables.has('menu_snapshots'), false);
        assert.equal(tables.has('crawl_jobs'), false);
        assert.equal(tables.has('extraction_state'), false);
        assert.equal(tables.has('run_metrics'), false);

        // Foreign keys intact (no dangling FK to menu_snapshots)
        const fkErrors = compactDb.prepare(`PRAGMA foreign_key_check`).all();
        assert.equal(fkErrors.length, 0);

        // FTS5 alias search + CJK alias search + vector table all work on compacted artifact
        const ftsMatch = compactDb
          .prepare(
            `SELECT d.canonical_concept, d.dish_format
             FROM dishes_fts
             JOIN dishes d ON d.id = dishes_fts.rowid
             WHERE dishes_fts MATCH '"asparagus"'`,
          )
          .all() as Array<{ canonical_concept: string; dish_format: string }>;
        assert.equal(ftsMatch.length, 1);
        assert.equal(ftsMatch[0].canonical_concept, 'Súp Cua');
        assert.equal(ftsMatch[0].dish_format, 'broth_soup');

        const cjkMatch = compactDb
          .prepare(
            `SELECT rowid FROM dishes_fts_cjk WHERE dishes_fts_cjk MATCH '"蟹肉"'`,
          )
          .all();
        assert.equal(cjkMatch.length, 1);

        const embRow = compactDb
          .prepare(`SELECT dims, l2_norm FROM dish_embeddings`)
          .get() as { dims: number; l2_norm: number };
        assert.equal(embRow.dims, 4);
        assert.ok(embRow.l2_norm > 0);
      } finally {
        compactDb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('append-merges two compacted DBs while strictly preserving base IDs, deduplicating overlaps, remapping embeddings, and rebuilding FTS5 + CJK', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-merge-test-'));
    const sccSrcPath = path.join(tmpDir, 'scc-src.db');
    const sfSrcPath = path.join(tmpDir, 'sf-src.db');
    const sccCompactPath = path.join(tmpDir, 'scc-compact.db');
    const sfCompactPath = path.join(tmpDir, 'sf-compact.db');
    const mergedPath = path.join(tmpDir, 'bay-area-compact.db');
    const vec = new Int8Array([40, 30, 20, 10]);

    try {
      // Build compacted SCC base DB
      const sccStore = new MenuStore(sccSrcPath);
      let sccRest1Id = 0;
      let sccDish1Id = 0;
      try {
        sccRest1Id = sccStore.upsertRestaurant({
          external_id: 'scc-101',
          overture_id: 'ov-shared-border',
          name: 'Pho Ha Noi',
          city: 'SAN JOSE',
          postal_code: '95122',
          lat: 37.3316,
          lng: -121.8568,
          website_url: 'https://phohanoi.example.com',
        });
        const sid = sccStore.upsertSnapshot({
          restaurant_id: sccRest1Id,
          source_url: 'https://phohanoi.example.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: 'Bún Đậu Mắm Tôm $19.00',
          content_hash: sha256('scc-menu'),
        });
        sccStore.replaceDishesForRestaurant(sccRest1Id, sid, sha256('scc-v1'), [
          {
            raw_name: 'Bún Đậu Mắm Tôm',
            canonical_name: 'Vermicelli with Fried Tofu and Shrimp Paste',
            native_name: 'Bún Đậu Mắm Tôm',
            category: 'Specialties',
            description: 'Crispy fried tofu and fermented shrimp paste platter',
            price_raw: '$19.00',
            price_min_cents: 1900,
            price_max_cents: 1900,
            variants: [],
            is_addon: false,
            flavor_tags: ['umami', 'crispy'],
            dietary_tags: [],
            source_url: 'https://phohanoi.example.com/menu',
          },
        ]);
        sccDish1Id = sccStore.getDishesForRestaurant(sccRest1Id)[0].id;
        sccStore.applyDishEnrichmentsBatch([
          {
            dishIds: [sccDish1Id],
            canonical_concept: 'Vietnamese Tofu Vermicelli Platter',
            aliases: ['bun dau mam tom', 'hanoi tofu platter'],
            dish_format: 'dry_noodle',
            vibe_cues: 'savory funky crispy authentic hanoi',
          },
        ]);
        sccStore.upsertDishEmbeddingsBatch([
          {
            dish_id: sccDish1Id,
            model_id: 'cohere.embed-multilingual-v3',
            dims: 4,
            text_hash: sha256('scc-dish-1'),
            vector_i8: new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
            l2_norm: computeL2NormInt8(vec),
            vibe_cues: 'savory funky crispy authentic hanoi',
          },
        ]);
        sccStore.compactDatabase(sccCompactPath);
      } finally {
        sccStore.close();
      }

      // Build compacted SF append DB (1 duplicate border spot sharing overture_id + 1 new SF spot with CJK dish)
      const sfStore = new MenuStore(sfSrcPath);
      try {
        const dupId = sfStore.upsertRestaurant({
          external_id: 'overture:ov-shared-border',
          overture_id: 'ov-shared-border',
          source: 'overture',
          name: 'Pho Ha Noi Border Dup',
          city: 'SAN JOSE',
          postal_code: '95122',
          lat: 37.3316,
          lng: -121.8568,
        });
        const dupSid = sfStore.upsertSnapshot({
          restaurant_id: dupId,
          source_url: 'https://dup.example.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: 'Dup Dish $10',
          content_hash: sha256('dup-menu'),
        });
        sfStore.replaceDishesForRestaurant(dupId, dupSid, sha256('dup-v1'), [
          {
            raw_name: 'Duplicate Dish',
            canonical_name: 'Duplicate Dish',
            native_name: null,
            category: 'Mains',
            description: 'Should be skipped',
            price_raw: '$10.00',
            price_min_cents: 1000,
            price_max_cents: 1000,
            variants: [],
            is_addon: false,
            flavor_tags: [],
            dietary_tags: [],
            source_url: 'https://dup.example.com/menu',
          },
        ]);

        const sfRestId = sfStore.upsertRestaurant({
          external_id: 'overture:ov-sf-z-and-y',
          overture_id: 'ov-sf-z-and-y',
          source: 'overture',
          name: 'Z & Y Restaurant',
          city: 'SAN FRANCISCO',
          postal_code: '94133',
          lat: 37.7959,
          lng: -122.4059,
          website_url: 'https://zandyrestaurant.com/',
        });
        const sfSid = sfStore.upsertSnapshot({
          restaurant_id: sfRestId,
          source_url: 'https://zandyrestaurant.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: '麻婆豆腐 Mapo Tofu $16.95',
          content_hash: sha256('sf-menu'),
        });
        sfStore.replaceDishesForRestaurant(sfRestId, sfSid, sha256('sf-v1'), [
          {
            raw_name: '麻婆豆腐 Mapo Tofu',
            canonical_name: 'Sichuan Mapo Tofu',
            native_name: '麻婆豆腐',
            category: 'Sichuan Classics',
            description: 'Silken tofu in fiery numbing chili bean sauce',
            price_raw: '$16.95',
            price_min_cents: 1695,
            price_max_cents: 1695,
            variants: [],
            is_addon: false,
            flavor_tags: ['spicy', 'numbing', 'mala'],
            dietary_tags: [],
            source_url: 'https://zandyrestaurant.com/menu',
          },
        ]);
        const sfDishId = sfStore.getDishesForRestaurant(sfRestId)[0].id;
        sfStore.applyDishEnrichmentsBatch([
          {
            dishIds: [sfDishId],
            canonical_concept: 'Sichuan Mapo Tofu',
            aliases: ['mapo doufu', 'mala tofu'],
            dish_format: 'stir_fry',
            vibe_cues: 'fiery numbing sichuan comforting rice-killer',
          },
        ]);
        sfStore.upsertDishEmbeddingsBatch([
          {
            dish_id: sfDishId,
            model_id: 'cohere.embed-multilingual-v3',
            dims: 4,
            text_hash: sha256('sf-dish-1'),
            vector_i8: new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
            l2_norm: computeL2NormInt8(vec),
            vibe_cues: 'fiery numbing sichuan comforting rice-killer',
          },
        ]);
        sfStore.compactDatabase(sfCompactPath);
      } finally {
        sfStore.close();
      }

      const summary = mergeCompactedMenuDbs({
        basePath: sccCompactPath,
        appendPath: sfCompactPath,
        outPath: mergedPath,
      });

      assert.equal(summary.quickCheckOk, true);
      assert.equal(summary.foreignKeyErrors, 0);
      assert.equal(summary.baseAnchorsVerified, 1);
      assert.equal(summary.baseCounts.restaurants, 1);
      assert.equal(summary.appendedCounts.restaurants, 1);
      assert.equal(summary.appendedCounts.skippedDuplicateRestaurants, 1);
      assert.equal(summary.mergedCounts.restaurants, 2);
      assert.equal(summary.mergedCounts.dishes, 2);
      assert.equal(summary.mergedCounts.dishEmbeddings, 2);
      assert.equal(summary.mergedCounts.dishesFts, 2);
      assert.equal(summary.mergedCounts.dishesFtsCjk, 1);

      const mergedDb = new DatabaseSync(mergedPath, { readOnly: true });
      try {
        // 1. Journal mode is DELETE
        const jm = mergedDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
        assert.equal(jm.journal_mode.toLowerCase(), 'delete');

        // 2. Base SCC restaurant and dish IDs strictly preserved
        const baseRest = mergedDb
          .prepare('SELECT id, external_id, name FROM restaurants WHERE id = ?')
          .get(sccRest1Id) as { id: number; external_id: string; name: string };
        assert.equal(baseRest.external_id, 'scc-101');
        assert.equal(baseRest.name, 'Pho Ha Noi');

        const baseDish = mergedDb
          .prepare('SELECT id, restaurant_id, canonical_concept FROM dishes WHERE id = ?')
          .get(sccDish1Id) as { id: number; restaurant_id: number; canonical_concept: string };
        assert.equal(baseDish.restaurant_id, sccRest1Id);
        assert.equal(baseDish.canonical_concept, 'Vietnamese Tofu Vermicelli Platter');

        // 3. Appended SF restaurant & dish received strictly higher IDs and remapped embedding
        const sfRest = mergedDb
          .prepare(`SELECT id, name FROM restaurants WHERE external_id = 'overture:ov-sf-z-and-y'`)
          .get() as { id: number; name: string };
        assert.ok(sfRest.id > sccRest1Id);
        const sfDish = mergedDb
          .prepare('SELECT id, restaurant_id FROM dishes WHERE restaurant_id = ?')
          .get(sfRest.id) as { id: number; restaurant_id: number };
        assert.ok(sfDish.id > sccDish1Id);
        const sfEmb = mergedDb
          .prepare('SELECT dish_id, dims FROM dish_embeddings WHERE dish_id = ?')
          .get(sfDish.id) as { dish_id: number; dims: number };
        assert.equal(sfEmb.dish_id, sfDish.id);
        assert.equal(sfEmb.dims, 4);

        // 4. Both FTS5 (Vietnamese Đ/đ folded + alias) and CJK bigram FTS5 work across both regions
        const ftsViet = mergedDb
          .prepare(`SELECT rowid FROM dishes_fts WHERE dishes_fts MATCH 'bun dau'`)
          .all() as Array<{ rowid: number }>;
        assert.deepEqual(ftsViet.map((r) => r.rowid), [sccDish1Id]);

        const ftsAlias = mergedDb
          .prepare(`SELECT rowid FROM dishes_fts WHERE dishes_fts MATCH 'doufu'`)
          .all() as Array<{ rowid: number }>;
        assert.deepEqual(ftsAlias.map((r) => r.rowid), [sfDish.id]);

        const ftsCjk = mergedDb
          .prepare(`SELECT rowid FROM dishes_fts_cjk WHERE dishes_fts_cjk MATCH '豆腐'`)
          .all() as Array<{ rowid: number }>;
        assert.deepEqual(ftsCjk.map((r) => r.rowid), [sfDish.id]);
      } finally {
        mergedDb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('R2 — Tier 2.5 Cloud Browser (BaseCloudBrowserProvider, BrightDataBrowserProvider & WAF Recovery)', () => {
  function createMockPlaywrightPage(opts: {
    initialUrl: string;
    html: string;
    domText: string;
    tabDomTexts?: Record<string, string>;
    buttons?: Array<{ label: string; href?: string | null; visible?: boolean }>;
    jsonResponses?: Array<{ url: string; headers: Record<string, string>; body: string }>;
    popupUrl?: string;
    status?: number;
  }) {
    let currentUrl = opts.initialUrl;
    let activeDomText = opts.domText;
    const responseListeners = new Set<(res: unknown) => Promise<void> | void>();
    const pageListeners = new Set<(popup: unknown) => Promise<void> | void>();
    const routedHandlers: Array<{ pattern: string; handler: (route: unknown) => unknown }> = [];
    const unroutedHandlers: unknown[] = [];
    const clickedLabels: string[] = [];
    let popupClosed = false;

    const fakeContext = {
      on(event: string, listener: (popup: unknown) => Promise<void> | void) {
        if (event === 'page') pageListeners.add(listener);
      },
      off(event: string, listener: (popup: unknown) => Promise<void> | void) {
        if (event === 'page') pageListeners.delete(listener);
      },
    };

    const buttons = opts.buttons ?? [];

    const fakePage = {
      context: () => fakeContext,
      async route(pattern: string, handler: (route: unknown) => unknown) {
        routedHandlers.push({ pattern, handler });
      },
      async unroute(_pattern: string, handler: (route: unknown) => unknown) {
        unroutedHandlers.push(handler);
      },
      on(event: string, listener: (res: unknown) => Promise<void> | void) {
        if (event === 'response') responseListeners.add(listener);
      },
      off(event: string, listener: (res: unknown) => Promise<void> | void) {
        if (event === 'response') responseListeners.delete(listener);
      },
      async goto(targetUrl: string) {
        currentUrl = targetUrl;
        return {
          status: () => opts.status ?? 200,
          headers: () => ({ 'content-type': 'text/html' }),
        };
      },
      url: () => currentUrl,
      async waitForLoadState() {
        for (const res of opts.jsonResponses ?? []) {
          for (const listener of responseListeners) {
            await listener({
              url: () => res.url,
              headers: () => res.headers,
              text: async () => res.body,
            });
          }
        }
        if (opts.popupUrl) {
          for (const listener of pageListeners) {
            await listener({
              waitForLoadState: async () => {},
              url: () => opts.popupUrl!,
              close: async () => {
                popupClosed = true;
              },
            });
          }
        }
      },
      async waitForTimeout() {},
      async content() {
        return opts.html;
      },
      async evaluate() {
        return activeDomText;
      },
      locator() {
        return {
          count: async () => buttons.length,
          nth(i: number) {
            const btn = buttons[i];
            return {
              isVisible: async () => btn.visible !== false,
              innerText: async () => btn.label,
              getAttribute: async (attr: string) =>
                attr === 'href' ? (btn.href ?? null) : null,
              click: async () => {
                clickedLabels.push(btn.label);
                if (opts.tabDomTexts?.[btn.label]) {
                  activeDomText = opts.tabDomTexts[btn.label];
                }
              },
            };
          },
        };
      },
    };

    return {
      page: fakePage as unknown as Page,
      state: {
        get routedCount() {
          return routedHandlers.length;
        },
        get routedHandlers() {
          return routedHandlers;
        },
        get unroutedCount() {
          return unroutedHandlers.length;
        },
        get remainingResponseListeners() {
          return responseListeners.size;
        },
        get remainingPageListeners() {
          return pageListeners.size;
        },
        get clickedLabels() {
          return clickedLabels;
        },
        get popupClosed() {
          return popupClosed;
        },
      },
    };
  }

  it('extractDishesFromJsonPayload and collectPageMenuOutcome capture JSON, popups, <=6 tabs, media/font blocking, and clean up listeners', async () => {
    assert.equal(typeof fetchWithPlaywright, 'function');

    // Cyclic object safety + nested sections + cents/priceMoney extraction
    const cyclicNode: Record<string, unknown> = { name: 'Cyclic' };
    cyclicNode.self = cyclicNode;
    const jsonPayload = {
      categories: [
        {
          name: 'Noodle Soups',
          items: [
            { name: 'Pho Tai', price: 1650, description: 'Rare steak rice noodle soup' },
            { name: 'Pho Bo Vien', priceMoney: { amount: 1595 }, description: 'Beef meatball noodle soup' },
            { name: 'Bun Bo Hue', formattedPrice: '$18.25', description: 'Spicy central Vietnamese beef soup' },
            { itemName: 'Com Tam Suon', price: 19.5, description: 'Grilled pork chop broken rice' },
            { name: 'Bun Rieu', basePrice: 1750, shortDescription: 'Crab and tomato vermicelli soup' },
          ],
        },
      ],
    };
    const cyclicPayload = {
      ...jsonPayload,
      extra: cyclicNode,
    };
    const extracted = extractDishesFromJsonPayload(cyclicPayload);
    assert.ok(extracted.some((l) => l === '\n## Noodle Soups'));
    assert.ok(extracted.some((l) => l.includes('Pho Tai — $16.50')));
    assert.ok(extracted.some((l) => l.includes('Pho Bo Vien — $15.95')));
    assert.ok(extracted.some((l) => l.includes('Com Tam Suon — $19.50')));

    // Default blockMediaAndFonts=true registers route blocking media/font and cleans up all listeners
    const mock1 = createMockPlaywrightPage({
      initialUrl: 'https://pho-demo.example.com/',
      html: '<html><body><a href="/dinner-menu.pdf">PDF</a><a href="https://order.toasttab.com/online/pho-demo">Order</a></body></html>',
      domText: 'Pho Demo\nAppetizers\nImperial Rolls $9.50',
      buttons: [
        { label: 'Wine List' }, // skipped by filter
        { label: 'Lunch' },
        { label: 'Dinner' },
        { label: 'Menu' },
        { label: 'Dessert' },
        { label: 'Order Now' },
        { label: 'Full Menu' },
        { label: 'View Menu' },
        { label: 'Ordering' }, // beyond maxClicks=6
      ],
      tabDomTexts: {
        Lunch: 'Pho Demo\nLunch Pho $14.00',
        Dinner: 'Pho Demo\nDinner Ribeye Pho $21.00',
      },
      jsonResponses: [
        {
          url: 'https://www.google-analytics.com/collect',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(jsonPayload),
        },
        {
          url: 'https://api.pho-demo.example.com/menu.json',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify(jsonPayload),
        },
      ],
      popupUrl: 'https://squareup.com/store/pho-demo',
    });

    const outcome = await collectPageMenuOutcome(
      mock1.page,
      'https://pho-demo.example.com/',
      { settleMs: 0, skipSsrfCheck: true },
    );

    assert.equal(outcome.finalUrl, 'https://pho-demo.example.com/');
    assert.match(outcome.renderedText, /Imperial Rolls \$9\.50/);
    assert.match(outcome.renderedText, /--- TAB: Lunch ---/);
    assert.match(outcome.renderedText, /Lunch Pho \$14\.00/);
    assert.match(outcome.interceptedMenuJsonText, /Pho Tai — \$16\.50/);
    assert.ok(outcome.discoveredPdfUrls.includes('https://pho-demo.example.com/dinner-menu.pdf'));
    assert.ok(outcome.discoveredMenuUrls.includes('https://order.toasttab.com/online/pho-demo'));
    assert.ok(outcome.discoveredMenuUrls.includes('https://squareup.com/store/pho-demo'));
    assert.equal(mock1.state.popupClosed, true);
    assert.ok(mock1.state.clickedLabels.length <= 6);
    assert.equal(mock1.state.clickedLabels.includes('Wine List'), false);
    assert.equal(mock1.state.clickedLabels.includes('Ordering'), false);

    // Media/font route handler attached and aborts media/font while continuing document
    assert.equal(mock1.state.routedCount, 1);
    const routeActions: string[] = [];
    await mock1.state.routedHandlers[0].handler({
      request: () => ({ resourceType: () => 'media' }),
      abort: async () => routeActions.push('abort:media'),
      continue: async () => routeActions.push('continue:media'),
    });
    await mock1.state.routedHandlers[0].handler({
      request: () => ({ resourceType: () => 'font' }),
      abort: async () => routeActions.push('abort:font'),
      continue: async () => routeActions.push('continue:font'),
    });
    await mock1.state.routedHandlers[0].handler({
      request: () => ({ resourceType: () => 'document' }),
      abort: async () => routeActions.push('abort:document'),
      continue: async () => routeActions.push('continue:document'),
    });
    assert.deepEqual(routeActions, ['abort:media', 'abort:font', 'continue:document']);

    // Listener cleanup verified in finally
    assert.equal(mock1.state.remainingResponseListeners, 0);
    assert.equal(mock1.state.remainingPageListeners, 0);
    assert.equal(mock1.state.unroutedCount, 1);

    // blockMediaAndFonts=false (cloud browser mode) does NOT attach page.route
    const mock2 = createMockPlaywrightPage({
      initialUrl: 'https://pho-demo.example.com/',
      html: '<html><body></body></html>',
      domText: 'Pho Demo $15.00',
    });
    await collectPageMenuOutcome(mock2.page, 'https://pho-demo.example.com/', {
      settleMs: 0,
      skipSsrfCheck: true,
      blockMediaAndFonts: false,
    });
    assert.equal(mock2.state.routedCount, 0);
    assert.equal(mock2.state.remainingResponseListeners, 0);
    assert.equal(mock2.state.remainingPageListeners, 0);
  });

  it('works with a vendor-agnostic BaseCloudBrowserProvider subclass inside runCrawlStage with zero Bright Data coupling', async () => {
    class CustomCloudProvider extends BaseCloudBrowserProvider {
      public readonly name = 'custom_cloud';
      public readonly browserTier = 'playwright' as const;
      public readonly jsonTier = 'playwright_json' as const;
      public readonly missTag = 'custom_cloud_miss';

      protected override async resolveEndpointImpl(): Promise<ResolvedCloudBrowserEndpoint> {
        return { wsEndpoint: 'wss://custom-user:custom-secret@cloud.example.invalid:9222' };
      }

      protected override classifyProviderError(err: unknown): CloudBrowserErrorKind {
        const msg = err instanceof Error ? err.message : String(err);
        if (/auth_401/.test(msg)) return 'auth_quota';
        if (/temp_timeout/.test(msg)) return 'transient';
        return 'other';
      }
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r2-custom-'));
    const dbPath = path.join(tmpDir, 'menus.db');
    try {
      const store = new MenuStore(dbPath);
      try {
        const okId = store.upsertRestaurant({
          external_id: 'custom-ok',
          name: 'Custom Cloud Bistro',
          city: 'SAN JOSE',
          website_url: 'https://custom-bistro.example.com/menu',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(okId, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(okId, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');

        const missId = store.upsertRestaurant({
          external_id: 'custom-miss',
          name: 'Custom Cloud Still Blocked',
          city: 'SAN JOSE',
          website_url: 'https://still-blocked.example.com/menu',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(missId, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(missId, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');

        let browserClosedCount = 0;
        const provider = new CustomCloudProvider({
          maxSessions: 5,
          skipSsrfCheck: true,
          skipRobots: true,
          sleepFn: async () => {},
          connectOverCDP: async () =>
            ({
              contexts: () => [],
              newContext: async () => ({
                newPage: async () => ({}) as Page,
                close: async () => {},
              }),
              close: async () => {
                browserClosedCount++;
              },
            }) as unknown as Browser,
          collectPageFn: async (_page, targetUrl) => {
            if (targetUrl.includes('still-blocked')) {
              throw new CrawlBlockedError('blocked_waf', 'Cloudflare challenge persisted');
            }
            return {
              finalUrl: targetUrl,
              renderedText: 'Fallback DOM text',
              interceptedMenuJsonText:
                '## Chef Specials\n' +
                Array.from({ length: 18 }, (_, idx) => `Signature Dish ${idx + 1} — $${12 + idx}.00`).join('\n'),
              html: '<html><body></body></html>',
              discoveredPdfUrls: [],
              discoveredImageUrls: [],
              discoveredMenuUrls: [],
            };
          },
        });

        const budget = new BudgetTracker(50, 0);
        const summary = await runCrawlStage(store, budget, {
          onlyWaf: true,
          cloudBrowserProvider: provider,
          concurrency: 1,
        });

        assert.equal(summary.processed, 2);
        assert.equal(summary.succeeded, 1);
        assert.equal(summary.failed, 1);
        assert.equal(summary.brightDataSessionsUsed, 2);
        assert.equal(summary.brightDataRecovered, 1);
        assert.equal(browserClosedCount, 2);

        const okRow = store.getRestaurantById(okId)!;
        assert.equal(okRow.crawl_status, 'crawled');
        const okSnaps = store.getSnapshotsForRestaurant(okId);
        assert.equal(okSnaps.length, 1);
        assert.equal(okSnaps[0].fetch_tier, 'playwright_json'); // provider.jsonTier

        const missRow = store.getRestaurantById(missId)!;
        assert.equal(missRow.crawl_status, 'failed');
        assert.match(missRow.error_reason ?? '', /^blocked_waf: custom_cloud_miss /);

        // Re-running with custom provider skips the tagged custom_cloud_miss row
        const rerun = store.getRestaurantsForStage('crawl', {
          onlyWaf: true,
          wafMissTag: provider.missTag,
        });
        assert.equal(rerun.length, 0);
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves Bright Data Design A (WSS), Design B (API key + credentials.json + cache), and redacts secrets in errors and logs', async () => {
    clearBrightDataEndpointCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-bd-creds-'));
    const credsPath = path.join(tmpDir, 'credentials.json');
    try {
      // Design A
      const wssRes = await resolveBrightDataCdpEndpoint({
        wss: 'wss://brd-customer-cust1-zone-b1:SuperSecretPass!99@brd.superproxy.io:9222',
      });
      assert.equal(
        wssRes.wsEndpoint,
        'wss://brd-customer-cust1-zone-b1:SuperSecretPass!99@brd.superproxy.io:9222',
      );
      assert.ok(wssRes.secretsToRedact?.includes('SuperSecretPass!99'));

      // Design B via API key + in-memory cache
      let fetchCount = 0;
      const apiCalls: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        fetchCount++;
        const url = String(input);
        apiCalls.push(url);
        assert.equal(
          (init?.headers as Record<string, string>)?.Authorization,
          'Bearer bd_api_secret_12345',
        );
        if (url.endsWith('/status')) {
          return new Response(JSON.stringify({ customer: 'hl_998877' }), { status: 200 });
        }
        if (url.endsWith('/zone/get_active_zones')) {
          return new Response(
            JSON.stringify([
              { name: 'serp_zone', type: 'serp' },
              { name: 'browser_us_zone', type: 'browser_api' },
            ]),
            { status: 200 },
          );
        }
        if (url.includes('/zone/passwords?zone=browser_us_zone')) {
          return new Response(JSON.stringify({ passwords: ['ZoneSecretPass77'] }), {
            status: 200,
          });
        }
        return new Response('Not found', { status: 404 });
      };

      const designB1 = await resolveBrightDataCdpEndpoint({
        apiKey: 'bd_api_secret_12345',
        country: 'us',
        fetchImpl: mockFetch,
      });
      assert.equal(
        designB1.wsEndpoint,
        'wss://brd-customer-hl_998877-zone-browser_us_zone-country-us:ZoneSecretPass77@brd.superproxy.io:9222',
      );
      assert.equal(fetchCount, 3);
      assert.ok(designB1.secretsToRedact?.includes('bd_api_secret_12345'));
      assert.ok(designB1.secretsToRedact?.includes('ZoneSecretPass77'));

      // Second call uses in-memory cache (still 3 total fetches)
      const designB2 = await resolveBrightDataCdpEndpoint({
        apiKey: 'bd_api_secret_12345',
        country: 'us',
        fetchImpl: mockFetch,
      });
      assert.equal(designB2.wsEndpoint, designB1.wsEndpoint);
      assert.equal(fetchCount, 3);

      // Design B via credentials.json fallback
      fs.writeFileSync(
        credsPath,
        JSON.stringify({ api_key: 'cli_cred_key_54321' }),
        'utf8',
      );
      let sawCliKey = false;
      const cliFetch: typeof fetch = async (input, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        if (auth === 'Bearer cli_cred_key_54321') sawCliKey = true;
        const url = String(input);
        if (url.endsWith('/status')) return new Response(JSON.stringify({ customer_id: 'cli_cust' }), { status: 200 });
        if (url.endsWith('/zone/get_active_zones')) {
          return new Response(JSON.stringify({ zones: [{ name: 'cli_browser', type: 'browser_api' }] }), { status: 200 });
        }
        return new Response(JSON.stringify(['CliZonePass88']), { status: 200 });
      };
      const prevEnvKey = process.env.BRIGHTDATA_API_KEY;
      const prevEnvWss = process.env.BRIGHTDATA_BROWSER_WSS;
      try {
        delete process.env.BRIGHTDATA_API_KEY;
        delete process.env.BRIGHTDATA_BROWSER_WSS;
        const cliResolved = await resolveBrightDataCdpEndpoint({
          credentialsPath: credsPath,
          fetchImpl: cliFetch,
          bypassCache: true,
        });
        assert.equal(sawCliKey, true);
        assert.match(cliResolved.wsEndpoint, /^wss:\/\/brd-customer-cli_cust-zone-cli_browser-country-us:CliZonePass88@/);
      } finally {
        if (prevEnvKey !== undefined) process.env.BRIGHTDATA_API_KEY = prevEnvKey;
        if (prevEnvWss !== undefined) process.env.BRIGHTDATA_BROWSER_WSS = prevEnvWss;
      }

      // Secret redaction utility + provider logs + thrown errors
      const scrubbed = redactSecrets(
        'Failed wss://brd-customer-c:MyRawPass123@brd.superproxy.io:9222 with key MyApiKey999',
        ['MyApiKey999', 'MyRawPass123'],
      );
      assert.equal(scrubbed.includes('MyRawPass123'), false);
      assert.equal(scrubbed.includes('MyApiKey999'), false);
      assert.match(scrubbed, /wss:\/\/brd-customer-c:\*\*\*@brd\.superproxy\.io:9222/);

      const progressLogs: string[] = [];
      const provider = new BrightDataBrowserProvider({
        wss: 'wss://brd-customer-c1-zone-z1:TopSecretWssPw@brd.superproxy.io:9222',
        skipSsrfCheck: true,
        skipRobots: true,
        sleepFn: async () => {},
        onProgress: (m) => progressLogs.push(m),
        connectOverCDP: async () => {
          throw new Error(
            'no_free_workers connecting wss://brd-customer-c1-zone-z1:TopSecretWssPw@brd.superproxy.io:9222',
          );
        },
      });
      await assert.rejects(
        () =>
          provider.fetch(
            'https://waf-site.example.com/',
            new DomainRateLimiter(0),
            new RobotsCache(),
          ),
        (err: unknown) => {
          assert.ok(err instanceof CloudBrowserFetchError);
          assert.equal(err.cdpSessionRan, false);
          assert.equal(err.message.includes('TopSecretWssPw'), false);
          return true;
        },
      );
      assert.ok(progressLogs.length >= 1);
      for (const line of progressLogs) {
        assert.equal(line.includes('TopSecretWssPw'), false);
      }
    } finally {
      clearBrightDataEndpointCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces pre-session SSRF/robots checks, concurrency <= 2, maxSessions cap, transient retry once, and auth/quota circuit breaker', async () => {
    assert.equal(BrightDataSessionBudget, CloudBrowserSessionBudget);
    assert.equal(classifyBrightDataError(new Error('no_free_workers')), 'transient');
    assert.equal(classifyBrightDataError(new Error('Timeout 60000ms exceeded')), 'transient');
    assert.equal(classifyBrightDataError(new Error('worker_disconnect')), 'transient');
    assert.equal(classifyBrightDataError(new Error('HTTP 401 unauthorized')), 'auth_quota');
    assert.equal(classifyBrightDataError(new Error('HTTP 403 forbidden')), 'auth_quota');
    assert.equal(classifyBrightDataError(new Error('407 Proxy Authentication Required')), 'auth_quota');
    assert.equal(classifyBrightDataError(new Error('zone_not_found')), 'auth_quota');

    // 1. Pre-session SSRF (127.0.0.1) & robots.txt disallow happen BEFORE consuming a session slot
    let cdpCalled = 0;
    const guardProvider = new BrightDataBrowserProvider({
      wss: 'wss://u:p@brd.superproxy.io:9222',
      maxSessions: 5,
      connectOverCDP: async () => {
        cdpCalled++;
        throw new Error('should not be called');
      },
    });
    const rl = new DomainRateLimiter(0);
    const disallowRobots = {
      isAllowed: async () => false,
    } as unknown as RobotsCache;

    await assert.rejects(
      () => guardProvider.fetch('http://127.0.0.1/menu', rl, disallowRobots),
      (err: unknown) => err instanceof CrawlBlockedError && err.taxonomy === 'ssrf_blocked',
    );
    assert.equal(guardProvider.sessionsUsed, 0);
    assert.equal(cdpCalled, 0);

    const dnsMock = mock.method(dns, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    try {
      await assert.rejects(
        () => guardProvider.fetch('https://robots-blocked.example.com/menu', rl, disallowRobots),
        (err: unknown) => err instanceof CrawlBlockedError && err.taxonomy === 'blocked_robots',
      );
      assert.equal(guardProvider.sessionsUsed, 0);
      assert.equal(cdpCalled, 0);
    } finally {
      dnsMock.mock.restore();
    }

    // 2. Concurrency capped at 2 via AsyncSemaphore (deterministic deferred gates, no timers)
    let active = 0;
    let maxActive = 0;
    const gates: Array<() => void> = [];
    const flushMicrotasks = async () => {
      for (let i = 0; i < 32; i++) {
        await Promise.resolve();
      }
    };
    const concProvider = new BrightDataBrowserProvider({
      wss: 'wss://u:p@brd.superproxy.io:9222',
      maxSessions: 10,
      concurrency: 2,
      skipSsrfCheck: true,
      skipRobots: true,
      connectOverCDP: async () =>
        ({
          contexts: () => [],
          newContext: async () => ({
            newPage: async () => ({}) as Page,
            close: async () => {},
          }),
          close: async () => {},
        }) as unknown as Browser,
      collectPageFn: async (_page, targetUrl) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => {
          gates.push(resolve);
        });
        active--;
        return {
          finalUrl: targetUrl,
          renderedText: 'Pho $15.00\nBun Bo Hue $17.00\nCom Tam $18.00\n' + 'x'.repeat(200),
          interceptedMenuJsonText: '',
          html: '<html></html>',
          discoveredPdfUrls: [],
          discoveredImageUrls: [],
          discoveredMenuUrls: [],
        };
      },
    });
    const allFetches = Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        concProvider.fetch(`https://site-${i}.example.com/`, rl, new RobotsCache()),
      ),
    );
    await flushMicrotasks();
    assert.equal(active, 2);
    assert.equal(gates.length, 2);

    while (gates.length > 0) {
      const release = gates.shift()!;
      release();
      await flushMicrotasks();
      assert.ok(active <= 2);
    }

    await allFetches;
    assert.equal(maxActive, 2);
    assert.equal(concProvider.sessionsUsed, 5);

    // 3. Transient retry once succeeds on 2nd connect attempt without double-consuming session slot
    let attempts = 0;
    const retryProvider = new BrightDataBrowserProvider({
      wss: 'wss://u:p@brd.superproxy.io:9222',
      maxSessions: 5,
      skipSsrfCheck: true,
      skipRobots: true,
      retryBackoffMs: 0,
      sleepFn: async () => {},
      connectOverCDP: async () => {
        attempts++;
        if (attempts === 1) {
          throw new Error('no_free_workers');
        }
        return {
          contexts: () => [],
          newContext: async () => ({
            newPage: async () => ({}) as Page,
            close: async () => {},
          }),
          close: async () => {},
        } as unknown as Browser;
      },
      collectPageFn: async (_page, targetUrl) => ({
        finalUrl: targetUrl,
        renderedText: 'Recovered Menu $14.00\nDish 2 $15.00\nDish 3 $16.00\n' + 'a'.repeat(200),
        interceptedMenuJsonText: '',
        html: '<html></html>',
        discoveredPdfUrls: [],
        discoveredImageUrls: [],
        discoveredMenuUrls: [],
      }),
    });
    const retriedOutcome = await retryProvider.fetch('https://retry.example.com/', rl, new RobotsCache());
    assert.equal(attempts, 2);
    assert.equal(retryProvider.sessionsUsed, 1);
    assert.match(retriedOutcome.renderedText, /Recovered Menu/);

    // 4. Auth/quota error (401/403/407/zone_not_found) fails fast (no retry) and trips authHalted
    for (const authErrMsg of ['HTTP 401', 'HTTP 403', '407 Proxy Auth', 'zone_not_found']) {
      let authAttempts = 0;
      let retrySleepCalls = 0;
      const authProvider = new BrightDataBrowserProvider({
        wss: 'wss://u:p@brd.superproxy.io:9222',
        maxSessions: 5,
        skipSsrfCheck: true,
        skipRobots: true,
        sleepFn: async () => {
          retrySleepCalls++;
        },
        connectOverCDP: async () => {
          authAttempts++;
          throw new Error(authErrMsg);
        },
      });
      await assert.rejects(
        () => authProvider.fetch('https://auth-err.example.com/', rl, new RobotsCache()),
        (err: unknown) => err instanceof CloudBrowserAuthError,
      );
      assert.equal(authAttempts, 1);
      assert.equal(retrySleepCalls, 0);
      assert.equal(authProvider.authHalted, true);
      assert.equal(authProvider.canAttempt(), false);

      // Subsequent fetch throws CloudBrowserAuthError immediately without consuming session
      await assert.rejects(
        () => authProvider.fetch('https://auth-err-2.example.com/', rl, new RobotsCache()),
        (err: unknown) => err instanceof CloudBrowserAuthError,
      );
      assert.equal(authProvider.sessionsUsed, 1);
    }

    // 5. Session cap halts runCrawlStage early and preserves untouched spots as plain blocked_waf
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r2-cap-'));
    try {
      const store = new MenuStore(path.join(tmpDir, 'menus.db'));
      try {
        const ids: number[] = [];
        const capDomains = ['alpha-cafe', 'beta-bistro', 'gamma-grill', 'delta-pho'];
        for (let i = 0; i < capDomains.length; i++) {
          const id = store.upsertRestaurant({
            external_id: `cap-${i}`,
            name: capDomains[i].replace('-', ' ').toUpperCase(),
            city: 'SAN JOSE',
            website_url: `https://${capDomains[i]}.test/`,
            source_type: 'official_site',
          });
          store.updateRestaurantCrawlStatus(id, 'failed', 'blocked_waf: Cloudflare 403');
          store.updateJob(id, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');
          ids.push(id);
        }

        const cappedProvider = new BrightDataBrowserProvider({
          wss: 'wss://u:p@brd.superproxy.io:9222',
          maxSessions: 2,
          skipSsrfCheck: true,
          skipRobots: true,
          connectOverCDP: async () =>
            ({
              contexts: () => [],
              newContext: async () => ({
                newPage: async () => ({}) as Page,
                close: async () => {},
              }),
              close: async () => {},
            }) as unknown as Browser,
          collectPageFn: async (_page, targetUrl) => ({
            finalUrl: targetUrl,
            renderedText: 'Pho $15.00\nBun $16.00\nCom $17.00\n' + 'z'.repeat(200),
            interceptedMenuJsonText: '',
            html: '<html></html>',
            discoveredPdfUrls: [],
            discoveredImageUrls: [],
            discoveredMenuUrls: [],
          }),
        });

        const summary = await runCrawlStage(store, new BudgetTracker(50, 0), {
          onlyWaf: true,
          cloudBrowserProvider: cappedProvider,
          concurrency: 1,
        });
        assert.equal(summary.brightDataSessionsUsed, 2);
        assert.equal(summary.brightDataRecovered, 2);
        assert.equal(summary.stoppedAtBrightDataCap, true);

        assert.equal(store.getRestaurantById(ids[0])!.crawl_status, 'crawled');
        assert.equal(store.getRestaurantById(ids[1])!.crawl_status, 'crawled');
        // Untouched spots remain plain blocked_waf without brightdata_miss
        for (const untouchedId of [ids[2], ids[3]]) {
          const r = store.getRestaurantById(untouchedId)!;
          assert.equal(r.crawl_status, 'failed');
          assert.equal(r.error_reason, 'blocked_waf: Cloudflare 403');
        }
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('follows up to 2 same-origin sub-links in 1 CDP session and hands off cross-origin discoveredMenuUrls through local Tier 1/2 up to 2 cloud sessions per restaurant', async () => {
    // Part A: Same-origin sub-link hops (<= 2) inside 1 CDP session
    const visitedInSession: string[] = [];
    const sameOriginProvider = new BrightDataBrowserProvider({
      wss: 'wss://u:p@brd.superproxy.io:9222',
      maxSessions: 5,
      skipSsrfCheck: true,
      skipRobots: true,
      connectOverCDP: async () =>
        ({
          contexts: () => [],
          newContext: async () => ({
            newPage: async () => ({}) as Page,
            close: async () => {},
          }),
          close: async () => {},
        }) as unknown as Browser,
      collectPageFn: async (_page, targetUrl) => {
        visitedInSession.push(targetUrl);
        if (targetUrl === 'https://pho-home.example.com/') {
          return {
            finalUrl: 'https://pho-home.example.com/',
            renderedText: 'Welcome to Pho Home (only 1 price $9.00)',
            interceptedMenuJsonText: '',
            html: `
              <html><body>
                <a href="/menu-lunch">Lunch Menu</a>
                <a href="/menu-dinner">Dinner Menu</a>
                <a href="/order">Order</a>
                <a href="https://order.toasttab.com/online/pho-home">Toast Online</a>
              </body></html>
            `,
            discoveredPdfUrls: [],
            discoveredImageUrls: [],
            discoveredMenuUrls: ['https://order.toasttab.com/online/pho-home'],
          };
        }
        return {
          finalUrl: targetUrl,
          renderedText: `${targetUrl} Dish A $14.00\nDish B $15.00\nDish C $16.00`,
          interceptedMenuJsonText: '',
          html: '<html></html>',
          discoveredPdfUrls: [],
          discoveredImageUrls: [],
          discoveredMenuUrls: [],
        };
      },
    });

    const sameOriginOutcome = await sameOriginProvider.fetch(
      'https://pho-home.example.com/',
      new DomainRateLimiter(0),
      new RobotsCache(),
    );
    assert.equal(sameOriginProvider.sessionsUsed, 1);
    assert.deepEqual(visitedInSession, [
      'https://pho-home.example.com/',
      'https://pho-home.example.com/menu-lunch',
      'https://pho-home.example.com/menu-dinner',
    ]);
    assert.match(sameOriginOutcome.renderedText, /menu-lunch Dish A \$14\.00/);
    assert.match(sameOriginOutcome.renderedText, /menu-dinner Dish A \$14\.00/);
    assert.deepEqual(sameOriginOutcome.discoveredMenuUrls, [
      'https://order.toasttab.com/online/pho-home',
    ]);

    // Part B: Cross-origin discoveredMenuUrls tries local Tier 1/2 first, escalates to 2nd cloud session on blocked_waf, capped at 2 sessions/restaurant
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r2-cross-'));
    const dnsMock = mock.method(dns, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    const localFetchAttempts: string[] = [];
    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) {
          return new Response('', { status: 404 });
        }
        localFetchAttempts.push(url);
        if (url.includes('orders-blocked.test')) {
          return new Response('<html><title>Attention Required! | Cloudflare</title></html>', {
            status: 403,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    );

    try {
      const store = new MenuStore(path.join(tmpDir, 'menus.db'));
      try {
        const restId = store.upsertRestaurant({
          external_id: 'cross-origin-waf',
          name: 'Cross Origin Bistro',
          city: 'SAN JOSE',
          website_url: 'https://primary-waf.test/',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(restId, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(restId, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');

        const cdpTargets: string[] = [];
        const crossProvider = new BrightDataBrowserProvider({
          wss: 'wss://u:p@brd.superproxy.io:9222',
          maxSessions: 5,
          connectOverCDP: async () =>
            ({
              contexts: () => [],
              newContext: async () => ({
                newPage: async () => ({}) as Page,
                close: async () => {},
              }),
              close: async () => {},
            }) as unknown as Browser,
          collectPageFn: async (_page, targetUrl) => {
            cdpTargets.push(targetUrl);
            if (targetUrl === 'https://primary-waf.test/') {
              // Thin landing page pointing to two cross-origin ordering URLs
              return {
                finalUrl: targetUrl,
                renderedText: 'Order online via our partner.',
                interceptedMenuJsonText: '',
                html: '<html><body><a href="https://orders-blocked.test/menu">Order</a><a href="https://orders-third.test/menu">Order 2</a></body></html>',
                discoveredPdfUrls: [],
                discoveredImageUrls: [],
                discoveredMenuUrls: [
                  'https://orders-blocked.test/menu',
                  'https://orders-third.test/menu',
                ],
              };
            }
            // 2nd cloud session on cross-origin link yields rich JSON menu (>= 250 chars)
            return {
              finalUrl: targetUrl,
              renderedText: 'Cross-origin menu DOM',
              interceptedMenuJsonText:
                '## Cross Origin Menu\n' +
                Array.from({ length: 16 }, (_, idx) => `House Special ${idx + 1} — $${14 + idx}.00`).join('\n'),
              html: '<html></html>',
              discoveredPdfUrls: [],
              discoveredImageUrls: [],
              discoveredMenuUrls: [],
            };
          },
        });

        const summary = await runCrawlStage(store, new BudgetTracker(50, 0), {
          onlyWaf: true,
          cloudBrowserProvider: crossProvider,
          concurrency: 1,
        });

        // Local Tier 1 tried on cross-origin link BEFORE escalating to 2nd cloud session
        assert.ok(localFetchAttempts.includes('https://orders-blocked.test/menu'));
        assert.deepEqual(cdpTargets, [
          'https://primary-waf.test/',
          'https://orders-blocked.test/menu',
        ]);
        assert.equal(summary.brightDataSessionsUsed, 2);
        assert.equal(summary.brightDataRecovered, 1);

        const snaps = store.getSnapshotsForRestaurant(restId);
        assert.equal(snaps.length, 1);
        assert.equal(snaps[0].fetch_tier, 'brightdata_json');
      } finally {
        store.close();
      }
    } finally {
      fetchMock.mock.restore();
      dnsMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('--only-waf orders by priority_score ahead of overture_id, respects minPriority, handles recovery/chain_clone/brightdata_miss, and supports serpapi_backfill minPriority', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r2-onlywaf-'));
    try {
      const store = new MenuStore(path.join(tmpDir, 'menus.db'));
      try {
        // 1. High priority_score WITHOUT overture_id should beat lower priority_score WITH overture_id
        const idHighPrioNoOverture = store.upsertRestaurant({
          external_id: 'waf-high-prio',
          overture_id: null,
          name: 'Reddit Favorite Spot',
          city: 'SAN JOSE',
          website_url: 'https://reddit-fav.test/menu',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(idHighPrioNoOverture, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(idHighPrioNoOverture, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');
        store.updateRestaurantPriorities([
          { restaurantId: idHighPrioNoOverture, priorityScore: 25.5, redditThreadCount: 8 },
        ]);

        // 2. Sibling of #1 sharing brand + domain -> should $0 chain_clone after #1 recovers!
        const idSibling = store.upsertRestaurant({
          external_id: 'waf-sibling',
          overture_id: null,
          name: 'Reddit Favorite Spot',
          city: 'SUNNYVALE',
          website_url: 'https://reddit-fav.test/sunnyvale',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(idSibling, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(idSibling, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');
        store.updateRestaurantPriorities([
          { restaurantId: idSibling, priorityScore: 10.0, redditThreadCount: 3 },
        ]);

        // 3. Lower priority WITH overture_id (priority 5.0)
        const idOvertureLower = store.upsertRestaurant({
          external_id: 'waf-overture-low',
          overture_id: 'ov-123',
          name: 'Overture Lower Prio',
          city: 'SAN JOSE',
          website_url: 'https://overture-low.test/menu',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(idOvertureLower, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(idOvertureLower, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');
        store.updateRestaurantPriorities([
          { restaurantId: idOvertureLower, priorityScore: 5.0, redditThreadCount: 2 },
        ]);

        // 4. Below minPriority=4 (priority 1.0) -> excluded when minPriority: 4
        const idBelowMin = store.upsertRestaurant({
          external_id: 'waf-below-min',
          overture_id: 'ov-999',
          name: 'Below Min Spot',
          city: 'SAN JOSE',
          website_url: 'https://below-min.test/menu',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(idBelowMin, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(idBelowMin, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');
        store.updateRestaurantPriorities([
          { restaurantId: idBelowMin, priorityScore: 1.0, redditThreadCount: 1 },
        ]);

        // 5. Transient CDP connect failure (cdpSessionRan=false) -> must NOT get brightdata_miss tag
        const idConnectFail = store.upsertRestaurant({
          external_id: 'waf-connect-fail',
          name: 'Connect Fail Spot',
          city: 'SAN JOSE',
          website_url: 'https://connect-fail.test/menu',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(idConnectFail, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(idConnectFail, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');
        store.updateRestaurantPriorities([
          { restaurantId: idConnectFail, priorityScore: 4.5, redditThreadCount: 1 },
        ]);

        // Verify exact queue order with minPriority=4
        const selected = store.getRestaurantsForStage('crawl', {
          onlyWaf: true,
          wafMissTag: 'brightdata_miss',
          minPriority: 4,
        });
        assert.deepEqual(
          selected.map((r) => r.id),
          [idHighPrioNoOverture, idSibling, idOvertureLower, idConnectFail],
        );

        // Pre-mark extract job as 'done' on idHighPrioNoOverture to prove recovery resets extract -> 'pending'
        store.updateJob(idHighPrioNoOverture, 'extract', 'done');

        let cdpCallIdx = 0;
        const provider = new BrightDataBrowserProvider({
          wss: 'wss://u:p@brd.superproxy.io:9222',
          maxSessions: 10,
          skipSsrfCheck: true,
          skipRobots: true,
          retryBackoffMs: 0,
          sleepFn: async () => {},
          connectOverCDP: async () => {
            cdpCallIdx++;
            // #1: idHighPrioNoOverture (call 1)
            // #2: idSibling -> $0 chain_clone (no CDP!)
            // #3: idOvertureLower (call 2)
            // #4: idConnectFail (calls 3 & 4 -> transient connect failure, cdpSessionRan=false)
            if (cdpCallIdx >= 3) {
              throw new Error('worker_disconnect during CDP connect');
            }
            return {
              contexts: () => [],
              newContext: async () => ({
                newPage: async () => ({}) as Page,
                close: async () => {},
              }),
              close: async () => {},
            } as unknown as Browser;
          },
          collectPageFn: async (_page, targetUrl) => {
            if (targetUrl.includes('overture-low')) {
              throw new CrawlBlockedError('blocked_waf', 'Still challenged by Cloudflare');
            }
            return {
              finalUrl: targetUrl,
              renderedText:
                '## Pho Menu\n' +
                'Pho Dac Biet $17.50 — House special beef noodle soup with brisket and tendon\n' +
                'Pho Tai $15.50 — Eye of round rare steak beef noodle soup\n' +
                'Cha Gio $9.50 — Crispy pork and taro imperial rolls\n' +
                'Banh Mi Thit Nuong $11.00 — Grilled pork Vietnamese baguette',
              interceptedMenuJsonText: '',
              html: '<html></html>',
              discoveredPdfUrls: [],
              discoveredImageUrls: [],
              discoveredMenuUrls: [],
            };
          },
        });

        const summary = await runCrawlStage(store, new BudgetTracker(50, 0), {
          onlyWaf: true,
          minPriority: 4,
          cloudBrowserProvider: provider,
          concurrency: 1,
        });

        assert.equal(summary.processed, 4);
        assert.equal(summary.succeeded, 2); // #1 recovered + #2 chain_clone
        assert.equal(summary.clonedFromSibling, 1);
        assert.equal(summary.brightDataSessionsUsed, 3); // #1, #3, #4 (sibling skipped CDP)
        assert.equal(summary.brightDataRecovered, 1);
        assert.equal(summary.byTier['brightdata_browser'], 1);
        assert.equal(summary.byTier['chain_clone'], 1);

        // #1 recovered: crawl_status='crawled', extract job reset to 'pending'
        assert.equal(store.getRestaurantById(idHighPrioNoOverture)!.crawl_status, 'crawled');
        const extractJob1 = store.db
          .prepare(`SELECT status FROM crawl_jobs WHERE restaurant_id = ? AND stage = 'extract'`)
          .get(idHighPrioNoOverture) as { status: string };
        assert.equal(extractJob1.status, 'pending');

        // #2 sibling cloned snapshot with fetch_tier='chain_clone' and extract job='pending'
        const sibSnaps = store.getSnapshotsForRestaurant(idSibling);
        assert.equal(sibSnaps.length, 1);
        assert.equal(sibSnaps[0].fetch_tier, 'chain_clone');

        // #3 CDP ran & failed -> tagged with brightdata_miss
        const missRow = store.getRestaurantById(idOvertureLower)!;
        assert.equal(missRow.crawl_status, 'failed');
        assert.match(missRow.error_reason ?? '', /^blocked_waf: brightdata_miss /);

        // #4 cdpSessionRan === false -> plain blocked_waf preserved (NO brightdata_miss)
        const connFailRow = store.getRestaurantById(idConnectFail)!;
        assert.equal(connFailRow.crawl_status, 'failed');
        assert.equal(connFailRow.error_reason, 'blocked_waf: Cloudflare 403');

        // Verify serpapi_backfill minPriority selection + ordering
        const serpQueue = store.getRestaurantsForStage('serpapi_backfill', {
          verifiedOnly: true,
          minPriority: 4,
        });
        assert.deepEqual(
          serpQueue.map((r) => r.id),
          [idOvertureLower, idConnectFail],
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('continues !onlyWaf crawls after cloud browser cap is hit while stopping onlyWaf early', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r2-nonwaf-cont-'));
    const dnsMock = mock.method(dns, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith('/robots.txt')) {
          return new Response('', { status: 404 });
        }
        if (url.includes('waf-cap-r1.test')) {
          return new Response(
            '<html><title>Attention Required! | Cloudflare</title></html>',
            {
              status: 403,
              headers: { 'content-type': 'text/html' },
            },
          );
        }
        if (url.includes('static-ok-r2.test')) {
          return new Response(
            `<html><body><h1>Pho Garden Full Menu</h1>
              <p>Pho Tai — $15.50 — Traditional Vietnamese beef noodle soup with eye of round steak and herbs</p>
              <p>Pho Dac Biet — $17.50 — House special combination beef noodle soup with brisket, flank, tendon, and meatballs</p>
              <p>Cha Gio — $9.50 — Crispy fried pork, shrimp, and taro imperial rolls served with lettuce and nuoc cham</p>
              <p>Banh Mi Thit Nuong — $11.50 — Charbroiled pork baguette with pickled daikon, carrots, cilantro, and jalapeno</p>
              <p>Bun Thit Nuong — $16.25 — Vermicelli rice noodles topped with grilled lemongrass pork and crispy egg rolls</p>
              <p>Com Tam Suon Bi Cha — $18.00 — Broken jasmine rice with grilled pork chop, shredded pork skin, and steamed egg cake</p>
            </body></html>`,
            {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            },
          );
        }
        return new Response('Not found', { status: 404 });
      },
    );

    try {
      // 1. !onlyWaf: r1 hits WAF -> maxSessions=0 halts cloud escalation, r2 STILL crawls & succeeds
      const store = new MenuStore(path.join(tmpDir, 'nonwaf.db'));
      try {
        const r1Id = store.upsertRestaurant({
          external_id: 'nonwaf-r1',
          name: 'WAF Cap Restaurant',
          city: 'SAN JOSE',
          website_url: 'https://waf-cap-r1.test/menu',
          source_type: 'official_site',
        });
        const r2Id = store.upsertRestaurant({
          external_id: 'nonwaf-r2',
          name: 'Static Ok Restaurant',
          city: 'SAN JOSE',
          website_url: 'https://static-ok-r2.test/menu',
          source_type: 'official_site',
        });

        const summary = await runCrawlStage(store, new BudgetTracker(50, 0), {
          onlyWaf: false,
          cloudBrowserProvider: new BrightDataBrowserProvider({
            wss: 'wss://u:p@brd.superproxy.io:9222',
            maxSessions: 0,
          }),
          concurrency: 1,
        });

        assert.equal(summary.processed, 2);
        assert.equal(summary.succeeded, 1);
        assert.equal(summary.failed, 1);
        assert.equal(summary.stoppedAtBrightDataCap, true);

        const r1 = store.getRestaurantById(r1Id)!;
        assert.equal(r1.crawl_status, 'failed');
        assert.match(r1.error_reason ?? '', /^blocked_waf/);
        assert.equal((r1.error_reason ?? '').includes('brightdata_miss'), false);

        const r2 = store.getRestaurantById(r2Id)!;
        assert.equal(r2.crawl_status, 'crawled');
        assert.equal(store.getSnapshotsForRestaurant(r2Id).length, 1);
      } finally {
        store.close();
      }

      // 2. onlyWaf: true with maxSessions=0 stops early without touching remaining WAF rows
      const wafStore = new MenuStore(path.join(tmpDir, 'onlywaf.db'));
      try {
        const w1 = wafStore.upsertRestaurant({
          external_id: 'waf-stop-1',
          name: 'WAF Stop One',
          city: 'SAN JOSE',
          website_url: 'https://waf-stop-1.test/menu',
          source_type: 'official_site',
        });
        wafStore.updateRestaurantCrawlStatus(w1, 'failed', 'blocked_waf: Cloudflare 403');
        wafStore.updateJob(w1, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');

        const w2 = wafStore.upsertRestaurant({
          external_id: 'waf-stop-2',
          name: 'WAF Stop Two',
          city: 'SAN JOSE',
          website_url: 'https://waf-stop-2.test/menu',
          source_type: 'official_site',
        });
        wafStore.updateRestaurantCrawlStatus(w2, 'failed', 'blocked_waf: Cloudflare 403');
        wafStore.updateJob(w2, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');

        const wafSummary = await runCrawlStage(wafStore, new BudgetTracker(50, 0), {
          onlyWaf: true,
          cloudBrowserProvider: new BrightDataBrowserProvider({
            wss: 'wss://u:p@brd.superproxy.io:9222',
            maxSessions: 0,
          }),
          concurrency: 1,
        });

        assert.equal(wafSummary.processed, 0);
        assert.equal(wafSummary.stoppedAtBrightDataCap, true);
        assert.equal(wafStore.getRestaurantById(w1)!.error_reason, 'blocked_waf: Cloudflare 403');
        assert.equal(wafStore.getRestaurantById(w2)!.error_reason, 'blocked_waf: Cloudflare 403');
      } finally {
        wafStore.close();
      }
    } finally {
      fetchMock.mock.restore();
      dnsMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('redactSecrets scrubs full passwords containing literal @ in malformed WSS URLs', async () => {
    const malformed =
      'Invalid Bright Data WSS URL: wss://brd-customer-c1-zone-z1:p@ss%21@bad host:9222';
    const scrubbed = redactSecrets(malformed);
    assert.equal(scrubbed.includes('ss%21'), false);
    assert.equal(scrubbed.includes('p@ss%21'), false);
    assert.equal(
      scrubbed,
      'Invalid Bright Data WSS URL: wss://brd-customer-c1-zone-z1:***@bad host:9222',
    );

    await assert.rejects(
      () =>
        resolveBrightDataCdpEndpoint({
          wss: 'wss://brd-customer-c1-zone-z1:p@ss%21@bad host:9222',
        }),
      (err: unknown) => {
        assert.ok(err instanceof CloudBrowserAuthError);
        assert.equal(err.message.includes('ss%21'), false);
        assert.equal(err.message.includes('p@ss%21'), false);
        return true;
      },
    );
  });

  it('forwards --min-priority from CLI crawl --use-serpapi and runSerpApiBackfillStage', async () => {
    const execFileAsync = promisify(execFile);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-cli-serp-prio-'));
    const dbPath = path.join(tmpDir, 'menus.db');
    const logPath = path.join(tmpDir, 'serpapi-urls.log');

    try {
      const store = new MenuStore(dbPath);
      let highId = 0;
      let lowId = 0;
      try {
        highId = store.upsertRestaurant({
          external_id: 'cli-serp-high',
          name: 'Alpha HighSpot',
          address: '100 Main St',
          city: 'SAN JOSE',
          postal_code: '95112',
          website_url: 'https://alpha-highspot.test/',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(highId, 'failed', 'blocked_waf: 403');
        store.updateJob(highId, 'crawl', 'failed', 'blocked_waf: 403');

        lowId = store.upsertRestaurant({
          external_id: 'cli-serp-low',
          name: 'Beta LowSpot',
          address: '200 Second St',
          city: 'SAN JOSE',
          postal_code: '95112',
          website_url: 'https://beta-lowspot.test/',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(lowId, 'failed', 'blocked_waf: 403');
        store.updateJob(lowId, 'crawl', 'failed', 'blocked_waf: 403');

        store.updateRestaurantPriorities([
          { restaurantId: highId, priorityScore: 15, redditThreadCount: 5 },
          { restaurantId: lowId, priorityScore: 2, redditThreadCount: 1 },
        ]);

        // Direct runSerpApiBackfillStage minPriority check
        const directUrls: string[] = [];
        await runSerpApiBackfillStage(store, new BudgetTracker(50, 0), {
          apiKey: 'direct-test-key',
          minPriority: 10,
          maxCalls: 5,
          fetchImpl: async (input) => {
            directUrls.push(String(input));
            return new Response('{}', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        });
        assert.ok(directUrls.some((u) => u.includes('Alpha')));
        assert.equal(directUrls.some((u) => u.includes('Beta')), false);

        // Reset error_reason for CLI subprocess run (since direct run marked serpapi_miss)
        store.updateRestaurantCrawlStatus(highId, 'failed', 'blocked_waf: 403');
        store.updateRestaurantCrawlStatus(lowId, 'failed', 'blocked_waf: 403');
      } finally {
        store.close();
      }

      const preloadScript =
        `import fs from 'node:fs';` +
        `globalThis.fetch = async (input) => {` +
        `  const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;` +
        `  if (process.env.SERPAPI_LOG_PATH) fs.appendFileSync(process.env.SERPAPI_LOG_PATH, u + '\\n');` +
        `  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });` +
        `};`;
      const preloadUrl = `data:text/javascript;base64,${Buffer.from(preloadScript, 'utf8').toString('base64')}`;
      const cliPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        'cli.js',
      );

      await execFileAsync(
        process.execPath,
        [
          '--import',
          preloadUrl,
          cliPath,
          '--db',
          dbPath,
          'crawl',
          '--use-serpapi',
          '--min-priority',
          '10',
          '--max-serpapi-calls',
          '5',
        ],
        {
          env: {
            ...process.env,
            SERPAPI_API_KEY: 'cli-test-serp-key',
            SERPAPI_LOG_PATH: logPath,
          },
        },
      );

      const logged = fs.readFileSync(logPath, 'utf8');
      assert.match(logged, /Alpha\+HighSpot|Alpha%20HighSpot/);
      assert.equal(/Beta|LowSpot/.test(logged), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('R1-B1 & R1-N2: does not trip authHalted on third-party URLs containing forbidden/403 and redacts credentials.json apiKey on network errors', async () => {
    // 1. classifyBrightDataError ignores forbidden/403 inside URLs and non-HTTP paths
    assert.equal(
      classifyBrightDataError(
        new Error(
          'page.goto: Timeout 45000ms exceeded navigating to https://forbiddenislandalameda.com/403-menu',
        ),
      ),
      'transient',
    );
    assert.equal(
      classifyBrightDataError(
        new Error('Navigation error at https://www.forbiddenislandalameda.com/menu'),
      ),
      'other',
    );
    assert.equal(
      classifyBrightDataError(new Error('Navigation error at /403-castro-st')),
      'other',
    );
    // Real Bright Data auth/quota errors still classify accurately
    assert.equal(classifyBrightDataError(new Error('HTTP 401')), 'auth_quota');
    assert.equal(classifyBrightDataError(new Error('HTTP 403 Forbidden')), 'auth_quota');
    assert.equal(
      classifyBrightDataError(new Error('Unexpected server response: 407')),
      'auth_quota',
    );
    assert.equal(classifyBrightDataError(new Error('ERR_PROXY_AUTH_REQUESTED')), 'auth_quota');
    assert.equal(classifyBrightDataError(new Error('wrong_password')), 'auth_quota');
    assert.equal(classifyBrightDataError(new Error('insufficient_balance')), 'auth_quota');
    assert.equal(classifyBrightDataError(new Error('account_suspended')), 'auth_quota');

    const rl = new DomainRateLimiter(0);
    const robots = new RobotsCache();

    // 2. Navigation timeout on https://forbiddenislandalameda.com/403-menu throws CloudBrowserFetchError('timeout', ..., true) & leaves authHalted === false
    const navTimeoutProvider = new BrightDataBrowserProvider({
      wss: 'wss://u:p@brd.superproxy.io:9222',
      maxSessions: 5,
      skipSsrfCheck: true,
      skipRobots: true,
      connectOverCDP: async () =>
        ({
          contexts: () => [],
          newContext: async () => ({
            newPage: async () => ({}) as Page,
            close: async () => {},
          }),
          close: async () => {},
        }) as unknown as Browser,
      collectPageFn: async (_page, targetUrl, opts) => {
        const timeoutErr = new Error(
          `page.goto: Timeout 45000ms exceeded.\nCall log:\n  - navigating to "${targetUrl}", waiting until "domcontentloaded"`,
        );
        timeoutErr.name = 'TimeoutError';
        throw opts?.mapNavigationError
          ? opts.mapNavigationError(timeoutErr, targetUrl)
          : timeoutErr;
      },
    });

    await assert.rejects(
      () =>
        navTimeoutProvider.fetch(
          'https://forbiddenislandalameda.com/403-menu',
          rl,
          robots,
        ),
      (err: unknown) => {
        assert.ok(err instanceof CloudBrowserFetchError);
        assert.equal(err.taxonomy, 'timeout');
        assert.equal(err.cdpSessionRan, true);
        return true;
      },
    );
    assert.equal(navTimeoutProvider.authHalted, false);
    assert.equal(navTimeoutProvider.canAttempt(), true);

    // 3. Explicit proxy auth error during navigation DOES trip authHalted
    const proxyAuthProvider = new BrightDataBrowserProvider({
      wss: 'wss://u:p@brd.superproxy.io:9222',
      maxSessions: 5,
      skipSsrfCheck: true,
      skipRobots: true,
      connectOverCDP: async () =>
        ({
          contexts: () => [],
          newContext: async () => ({
            newPage: async () => ({}) as Page,
            close: async () => {},
          }),
          close: async () => {},
        }) as unknown as Browser,
      collectPageFn: async (_page, targetUrl, opts) => {
        const proxyErr = new Error(
          `page.goto: net::ERR_PROXY_AUTH_REQUESTED at ${targetUrl}`,
        );
        throw opts?.mapNavigationError
          ? opts.mapNavigationError(proxyErr, targetUrl)
          : proxyErr;
      },
    });

    await assert.rejects(
      () => proxyAuthProvider.fetch('https://example.com/menu', rl, robots),
      (err: unknown) => err instanceof CloudBrowserAuthError,
    );
    assert.equal(proxyAuthProvider.authHalted, true);

    // 4. R1-N2: fetchJsonChecked redacts credentials.json-loaded apiKey when fetchImpl throws before Response
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r1-n2-'));
    const credsPath = path.join(tmpDir, 'credentials.json');
    const prevEnvKey = process.env.BRIGHTDATA_API_KEY;
    const prevEnvWss = process.env.BRIGHTDATA_BROWSER_WSS;
    try {
      clearBrightDataEndpointCache();
      delete process.env.BRIGHTDATA_API_KEY;
      delete process.env.BRIGHTDATA_BROWSER_WSS;
      const secretKey = 'bd_cred_super_secret_987654';
      fs.writeFileSync(credsPath, JSON.stringify({ api_key: secretKey }), 'utf8');

      await assert.rejects(
        () =>
          resolveBrightDataCdpEndpoint({
            credentialsPath: credsPath,
            bypassCache: true,
            fetchImpl: async () => {
              const netErr = new Error(`ECONNRESET with Bearer ${secretKey}`);
              (netErr as { cause?: { message: string } }).cause = {
                message: `socket hangup key=${secretKey}`,
              };
              throw netErr;
            },
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(secretKey), false);
          assert.match(err.message, /ECONNRESET/);
          return true;
        },
      );
    } finally {
      clearBrightDataEndpointCache();
      if (prevEnvKey !== undefined) process.env.BRIGHTDATA_API_KEY = prevEnvKey;
      if (prevEnvWss !== undefined) process.env.BRIGHTDATA_BROWSER_WSS = prevEnvWss;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('R1-I2: skips CDP retry attempt 2 when authHalted flips during retry backoff', async () => {
    const budget = new CloudBrowserSessionBudget(5);
    let connectCalls = 0;
    let sleepCalls = 0;

    const provider = new BrightDataBrowserProvider({
      wss: 'wss://u:p@brd.superproxy.io:9222',
      budget,
      skipSsrfCheck: true,
      skipRobots: true,
      retryBackoffMs: 25,
      connectOverCDP: async () => {
        connectCalls++;
        throw new Error('no_free_workers');
      },
      sleepFn: async () => {
        sleepCalls++;
        // Simulate a concurrent worker tripping authHalted while this worker is sleeping in backoff
        budget.tripAuthHalt('HTTP 407 Proxy Authentication Required');
      },
    });

    await assert.rejects(
      () =>
        provider.fetch(
          'https://concurrent-retry.example.com/',
          new DomainRateLimiter(0),
          new RobotsCache(),
        ),
      (err: unknown) => err instanceof CloudBrowserAuthError,
    );
    assert.equal(connectCalls, 1);
    assert.equal(sleepCalls, 1);
    assert.equal(provider.authHalted, true);
  });

  it('R1-I3: redirect to link_hub in cloud browser outcome does not falsely set capturedCleanText or usedCloudRecovery and keeps fallback behavior intact', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r1-i3-'));
    const dnsMock = mock.method(dns, 'lookup', async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    const localFetched: string[] = [];
    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith('/robots.txt')) {
          return new Response('', { status: 404 });
        }
        localFetched.push(url);
        return new Response('Not Found', { status: 404 });
      },
    );

    try {
      const store = new MenuStore(path.join(tmpDir, 'menus.db'));
      try {
        const restId = store.upsertRestaurant({
          external_id: 'r1-i3-linkhub',
          name: 'LinkHub Redirect Bistro',
          city: 'SAN JOSE',
          website_url: 'https://redirect-bistro.test/',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(restId, 'failed', 'blocked_waf: Cloudflare 403');
        store.updateJob(restId, 'crawl', 'failed', 'blocked_waf: Cloudflare 403');

        const cloudProvider = new BrightDataBrowserProvider({
          wss: 'wss://u:p@brd.superproxy.io:9222',
          maxSessions: 2,
          skipSsrfCheck: true,
          skipRobots: true,
          connectOverCDP: async () =>
            ({
              contexts: () => [],
              newContext: async () => ({
                newPage: async () => ({}) as Page,
                close: async () => {},
              }),
              close: async () => {},
            }) as unknown as Browser,
          collectPageFn: async () => ({
            // Primary restaurant URL redirects to a Linktree link_hub with >= 250 chars and a menu image fallback
            finalUrl: 'https://linktr.ee/redirectbistro',
            renderedText:
              'LinkHub Redirect Bistro\nOrder Online $12.00\nView Menu $15.00\nCatering $20.00\n' +
              'Follow us on Instagram and TikTok for daily specials and hours. '.repeat(6),
            interceptedMenuJsonText:
              '{"links":["Menu","Order","Instagram"]}' + ' '.repeat(260),
            html: '<html><body><a href="https://redirect-bistro.test/menu-child">Menu</a></body></html>',
            discoveredPdfUrls: [],
            discoveredImageUrls: ['https://cdn.redirect-bistro.test/menu-board.jpg'],
            discoveredMenuUrls: [],
          }),
        });

        const summary = await runCrawlStage(store, new BudgetTracker(50, 0), {
          onlyWaf: true,
          cloudBrowserProvider: cloudProvider,
          concurrency: 1,
        });

        // No link_hub snapshot persisted, and brightDataRecovered is NOT falsely incremented
        assert.equal(store.getSnapshotsForRestaurant(restId).length, 0);
        assert.equal(summary.snapshotsSaved, 0);
        assert.equal(summary.brightDataRecovered, 0);
        assert.equal(summary.succeeded, 0);
        assert.equal(summary.failed, 1);

        // Because capturedCleanText stayed false, fallback discoveredImageUrls was still enqueued & attempted
        assert.ok(
          localFetched.includes('https://cdn.redirect-bistro.test/menu-board.jpg'),
        );
      } finally {
        store.close();
      }
    } finally {
      fetchMock.mock.restore();
      dnsMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('R1-B4: strictly rejects invalid numeric CLI flags while respecting valid 0 values and omitted defaults', async () => {
    // 1. Direct unit tests for strict CLI numeric parser
    assert.equal(parseStrictNumericOpt(undefined, '--lookback-months', 'positive_int'), undefined);
    assert.equal(parseStrictNumericOpt('12', '--lookback-months', 'positive_int'), 12);
    for (const bad of ['0', '-1', '1.5', 'NaN', 'abc', '', '  ', '10px', 'Infinity']) {
      assert.throws(
        () => parseStrictNumericOpt(bad, '--lookback-months', 'positive_int'),
        /--lookback-months/,
      );
    }

    assert.equal(parseStrictNumericOpt(undefined, '--max-brightdata-sessions', 'nonneg_int'), undefined);
    assert.equal(parseStrictNumericOpt('0', '--max-brightdata-sessions', 'nonneg_int'), 0);
    assert.equal(parseStrictNumericOpt('25', '--max-brightdata-sessions', 'nonneg_int'), 25);
    for (const bad of ['-1', '1.5', 'NaN', 'abc', '', '  ', '5x']) {
      assert.throws(
        () => parseStrictNumericOpt(bad, '--max-brightdata-sessions', 'nonneg_int'),
        /--max-brightdata-sessions/,
      );
    }

    assert.equal(parseStrictNumericOpt(undefined, '--min-priority', 'nonneg_float'), undefined);
    assert.equal(parseStrictNumericOpt('0', '--min-priority', 'nonneg_float'), 0);
    assert.equal(parseStrictNumericOpt('0.75', '--min-priority', 'nonneg_float'), 0.75);
    assert.equal(parseStrictNumericOpt('12', '--min-priority', 'nonneg_float'), 12);
    for (const bad of ['-0.1', '-5', 'NaN', 'Infinity', 'abc', '', '  ', '1.2.3']) {
      assert.throws(
        () => parseStrictNumericOpt(bad, '--min-priority', 'nonneg_float'),
        /--min-priority/,
      );
    }

    // 2. End-to-end CLI subprocess validation for invalid flags AND valid 0 flags
    const execFileAsync = promisify(execFile);
    const cliPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'cli.js',
    );
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-r1-b4-'));
    const dbPath = path.join(tmpDir, 'menus.db');

    try {
      const store = new MenuStore(dbPath);
      store.close();

      const invalidCases: Array<{ args: string[]; expectedFlag: RegExp }> = [
        {
          args: ['--db', dbPath, 'crawl', '--max-brightdata-sessions=-5'],
          expectedFlag: /--max-brightdata-sessions/,
        },
        {
          args: ['--db', dbPath, 'crawl', '--max-brightdata-sessions', 'abc'],
          expectedFlag: /--max-brightdata-sessions/,
        },
        {
          args: ['--db', dbPath, 'crawl', '--max-brightdata-sessions', '2.5'],
          expectedFlag: /--max-brightdata-sessions/,
        },
        {
          args: ['--db', dbPath, 'crawl', '--min-priority', 'NaN'],
          expectedFlag: /--min-priority/,
        },
        {
          args: ['--db', dbPath, 'crawl', '--min-priority=-1'],
          expectedFlag: /--min-priority/,
        },
        {
          args: [
            '--db',
            dbPath,
            'prioritize-reddit',
            '--region',
            'scc',
            '--max-comments-per-sub=-3',
          ],
          expectedFlag: /--max-comments-per-sub/,
        },
        {
          args: [
            '--db',
            dbPath,
            'prioritize-reddit',
            '--region',
            'scc',
            '--lookback-months',
            '0',
          ],
          expectedFlag: /--lookback-months/,
        },
        {
          args: [
            '--db',
            dbPath,
            'prioritize-reddit',
            '--region',
            'scc',
            '--max-posts-per-sub',
            '1.5',
          ],
          expectedFlag: /--max-posts-per-sub/,
        },
        {
          args: [
            '--db',
            dbPath,
            'prioritize-reddit',
            '--region',
            'scc',
            '--min-gap-threads',
            'foo',
          ],
          expectedFlag: /--min-gap-threads/,
        },
      ];

      await Promise.all(
        invalidCases.map((tc) =>
          assert.rejects(
            () => execFileAsync(process.execPath, [cliPath, ...tc.args]),
            (err: unknown) => {
              const e = err as { code?: number; stderr?: string };
              assert.notEqual(e.code, 0);
              assert.match(e.stderr ?? '', tc.expectedFlag);
              return true;
            },
          ),
        ),
      );

      // Valid 0 values are accepted cleanly on crawl (--max-brightdata-sessions 0 --min-priority 0)
      const { stdout } = await execFileAsync(process.execPath, [
        cliPath,
        '--db',
        dbPath,
        'crawl',
        '--only-waf',
        '--use-brightdata',
        '--max-brightdata-sessions',
        '0',
        '--min-priority',
        '0',
      ]);
      assert.match(stdout, /Crawl summary:/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Issue #81: Deterministic POS/SPA menu capture', () => {
  it('detects MealKeyway/Menusifu unhydrated i18n shells and additional POS SPA markers', () => {
    const mealKeywayText =
      'COUNTRY_STATES_PROVINCE_TERRITORY — Country-State/Province/Territory ENABLE_ROUND_DISH_TAX — Enable round dish tax IS_CHARGE_TAX — Tax charged ' +
      'padding '.repeat(60);
    assert.equal(looksLikeUnhydratedSpaText(mealKeywayText), true);
    assert.equal(
      htmlLooksLikeSpaShell(
        '<html><head><meta name="menusifu-version" content="3.9.36.2"/></head><body></body></html>',
        mealKeywayText,
      ),
      true,
    );

    const orderOnlineHtml =
      '<html><body><script src="https://cdn.order.online/app.js"></script><div>Home About Contact</div></body></html>';
    assert.equal(
      htmlLooksLikeSpaShell(orderOnlineHtml, 'Home About Contact '.repeat(25)),
      true,
    );

    const hydratedMenuText =
      'Appetizers\nCrispy Pork Egg Rolls $8.50\nSpecial Beef Pho $16.95\n' +
      'Grilled Lemongrass Pork Vermicelli Bowl with fresh herbs $17.50\n'.repeat(8);
    assert.equal(looksLikeUnhydratedSpaText(hydratedMenuText), false);
    assert.equal(
      htmlLooksLikeSpaShell(
        '<html><body><div id="root">menu</div></body></html>',
        hydratedMenuText,
      ),
      false,
    );
  });

  it('extractDishesFromJsonPayload extracts MealKeyway/Menusifu, Square Catalog, ToastTab, and explicit cents schemas', () => {
    const mealKeywayPayload = {
      subCategories: [
        {
          englishName: 'Signature Noodles',
          saleItems: [
            {
              englishName: 'Braised Beef Noodle Soup',
              salePrice: 16.5,
              englishDescription: 'Slow-braised beef shank with hand-pulled wheat noodles',
            },
            {
              enName: 'Dan Dan Noodles',
              onlinePrice: '13.75',
              enDescription: 'Sichuan chili oil sesame noodles with minced pork',
            },
          ],
        },
      ],
    };
    const mkLines = extractDishesFromJsonPayload(mealKeywayPayload);
    assert.ok(mkLines.some((l) => l === '\n## Signature Noodles'));
    assert.ok(mkLines.some((l) => l.includes('Braised Beef Noodle Soup — $16.50')));
    assert.ok(mkLines.some((l) => l.includes('Dan Dan Noodles — $13.75')));

    const squareCatalogPayload = {
      objects: [
        {
          type: 'ITEM',
          item_data: {
            name: 'Matcha Einspanner Latte',
            description: 'Ceremonial Uji matcha topped with sweet cream',
            variations: [
              {
                item_variation_data: {
                  price_money: { amount: 725, currency: 'USD' },
                },
              },
            ],
          },
        },
      ],
    };
    const sqLines = extractDishesFromJsonPayload(squareCatalogPayload);
    assert.ok(sqLines.some((l) => l.includes('Matcha Einspanner Latte — $7.25')));

    const toastAndCentsPayload = {
      menuGroups: [
        {
          displayName: 'Tacos & Sides',
          menuItems: [
            {
              item_name: 'Birria Quesataco',
              priceInfo: { price: 5.5 },
              item_description: 'Crispy corn tortilla with slow-cooked beef birria',
            },
            {
              dish_name: 'Extra Salsa Verde',
              priceCents: 75,
              short_description: 'Roasted tomatillo salsa side cup',
            },
            {
              display_name: 'Carne Asada Burrito',
              price_cents: 1495,
              itemDescription: 'Chargrilled steak with rice, beans, and guacamole',
            },
          ],
        },
      ],
    };
    const toastLines = extractDishesFromJsonPayload(toastAndCentsPayload);
    assert.ok(toastLines.some((l) => l === '\n## Tacos & Sides'));
    assert.ok(toastLines.some((l) => l.includes('Birria Quesataco — $5.50')));
    assert.ok(toastLines.some((l) => l.includes('Extra Salsa Verde — $0.75')));
    assert.ok(toastLines.some((l) => l.includes('Carne Asada Burrito — $14.95')));
  });

  it('collectPageMenuOutcome waits for late SPA hydration, intercepts text/plain JSON, and dismisses modals before menu clicks', async () => {
    const responseListeners: Array<(res: unknown) => Promise<void> | void> = [];
    const clicked: string[] = [];
    let domReadCount = 0;

    const textPlainPosPayload = {
      subCategories: [
        {
          englishName: 'Banh Mi',
          saleItems: [
            { englishName: 'Grilled Pork Banh Mi', salePrice: 9.5, englishDescription: 'House baguette with pickled daikon and carrot' },
            { englishName: 'Special Combo Banh Mi', salePrice: 10.25, englishDescription: 'Vietnamese cold cuts with house pate' },
            { englishName: 'Lemongrass Chicken Banh Mi', salePrice: 9.75, englishDescription: 'Chargrilled lemongrass chicken thigh' },
            { englishName: 'Crispy Tofu Banh Mi', salePrice: 9.25, englishDescription: 'Five-spice tofu with jalapeno and cilantro' },
            { englishName: 'Vietnamese Iced Coffee', salePrice: 5.5, englishDescription: 'Dark roast phin coffee with condensed milk' },
          ],
        },
      ],
    };

    const hydratedDom =
      'Banh Mi House\n' +
      'Grilled Pork Banh Mi $9.50\n'.repeat(15);

    const buttons = [
      { label: 'Accept All' },
      { label: 'Dine-In Menu' },
      { label: 'Food' },
    ];

    const fakePage = {
      context: () => ({ on: () => {}, off: () => {} }),
      route: async () => {},
      unroute: async () => {},
      on: (ev: string, fn: (arg: unknown) => Promise<void> | void) => {
        if (ev === 'response') responseListeners.push(fn);
      },
      off: () => {},
      goto: async () => ({ status: () => 200, headers: () => ({}) }),
      url: () => 'https://banhmihouseorder.example.com/',
      waitForLoadState: async () => {},
      waitForTimeout: async () => {
        // Simulate late text/plain POS JSON response arriving during hydration wait
        if (domReadCount === 1) {
          for (const fn of responseListeners) {
            await fn({
              url: () => 'https://banhmihouseorder.example.com/api/menu',
              headers: () => ({ 'content-type': 'text/plain; charset=utf-8' }),
              text: async () => JSON.stringify(textPlainPosPayload),
            });
          }
        }
      },
      content: async () => '<html><body><div>Banh Mi House</div></body></html>',
      evaluate: async () => {
        domReadCount++;
        if (domReadCount === 1) {
          return 'COUNTRY_STATES_PROVINCE_TERRITORY — ENABLE_ROUND_DISH_TAX';
        }
        return hydratedDom;
      },
      locator: () => ({
        count: async () => buttons.length,
        nth: (i: number) => ({
          isVisible: async () => true,
          innerText: async () => buttons[i].label,
          getAttribute: async () => null,
          click: async () => {
            clicked.push(buttons[i].label);
          },
        }),
      }),
    } as unknown as Page;

    const outcome = await collectPageMenuOutcome(
      fakePage,
      'https://banhmihouseorder.example.com/',
      { settleMs: 0, spaHydrationWaitMs: 1000, skipSsrfCheck: true },
    );

    assert.match(outcome.interceptedMenuJsonText, /Grilled Pork Banh Mi — \$9\.50/);
    assert.match(outcome.renderedText, /Grilled Pork Banh Mi \$9\.50/);
    assert.equal(clicked[0], 'Accept All');
    assert.ok(clicked.includes('Dine-In Menu'));
    assert.ok(clicked.includes('Food'));
  });
});

