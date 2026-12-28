import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MenuStore } from './db/store.js';
import {
  filterAndDedupeSccRecords,
  isNonRestaurantName,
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
  isNonFoodOvertureCategory,
  matchRestaurantToOverture,
  type OverturePlace,
} from './discover/overture.js';
import { isPrivateIp, looksLikeWafChallenge } from './fetch/robots.js';
import { detectMediaKind, extractTextFromHtml } from './fetch/staticFetcher.js';
import {
  chunkMenuText,
  dedupeDishesAcrossSnapshots,
  normalizeRawExtractedItem,
  salvageTruncatedDishObjects,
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

      // Vietnamese diacritic-insensitive search
      const supHits = store.searchDishes('sup cua', { zip: '95122' });
      assert.equal(supHits.length, 1);
      assert.equal(supHits[0].native_name, 'Súp Cua');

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
