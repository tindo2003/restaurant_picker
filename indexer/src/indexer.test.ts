import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MenuStore } from './db/store.js';
import {
  filterAndDedupeSccRecords,
  isNationalFastFoodChain,
  isNonRestaurantName,
  isSantaClaraCountyZip,
  normalizeBrandKey,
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
  buildOvertureSpatialIndex,
  isNonFoodOvertureCategory,
  matchRestaurantToOverture,
  type OverturePlace,
} from './discover/overture.js';
import { AsyncSemaphore } from './fetch/playwrightFetcher.js';
import { isPrivateIp, looksLikeWafChallenge } from './fetch/robots.js';
import {
  GOOGLE_MAPS_MENU_PHOTO_CATEGORY_ID,
  asHttpUrl,
  parseSerpApiMenuPayload,
  runSerpApiBackfillStage,
  type FetchLike,
} from './fetch/serpapiFallback.js';
import { detectMediaKind, extractTextFromHtml } from './fetch/staticFetcher.js';
import {
  chunkMenuText,
  dedupeDishesAcrossSnapshots,
  normalizeRawExtractedItem,
  runExtractStage,
  salvageTruncatedDishObjects,
  snapshotLooksExtractable,
} from './extract/dishExtractor.js';
import { BudgetCapError, BudgetTracker } from './utils/budget.js';
import { normalizeText, sha256 } from './utils/text.js';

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
    assert.equal(
      looksLikeWafChallenge(200, '<html><body><h1>Pho Menu</h1><p>Pho Tai $14.95</p></body></html>'),
      false,
    );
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

    const runTask = async () => {
      await sem.acquire();
      try {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
      } finally {
        active--;
        sem.release();
      }
    };

    await Promise.all([runTask(), runTask(), runTask(), runTask(), runTask()]);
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
      assert.equal(store.getTotalSerpApiCalls(), 6);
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

      const sib2 = store.findReusableSibling(store.getRestaurantById(id2)!);
      assert.ok(sib2);
      assert.equal(sib2.sourceRestaurantId, id1);
      assert.equal(sib2.crawlStatus, 'extracted');

      // Distinct first_party_ordering Toast URL must NOT match sibling reuse
      const sibToast = store.findReusableSibling(store.getRestaurantById(idToast)!);
      assert.equal(sibToast, null);

      const clonedCount = store.cloneDishesFromRestaurant(id2, id1);
      assert.equal(clonedCount, 5);
      store.updateRestaurantCrawlStatus(id2, 'extracted', null);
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
        store.findExtractedByCombinedHash(combinedHash, idOther, 'Shabuway'),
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
