import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compareRestaurants } from '../../shared/sortRestaurants.js';
import type { SearchSSEEvent, VerifiedRestaurant } from '../../shared/types.js';
import { buildDishKey, DishCacheDb } from './db/cache.js';
import { parseStageBVerdictsResponse } from './services/bedrock.js';
import {
  buildExpansionPrompt,
  buildNonFoodExpansion,
  expandDishQuery,
  expandMultipleDishes,
  extractModifiersFromQuery,
  isBroadCuisineQuery,
  isDeterministicNonFoodQuery,
} from './services/dishExpander.js';
import {
  classifyGroundedDishMatch,
  finalizeGroundedEvidence,
  findMatchingCitation,
  findVariantInText,
} from './services/dishMatcher.js';
import {
  buildGroundedDishChips,
  computeDishSignatureHash,
  computeL2NormInt8,
  LocalMenuIndex,
  type LocalMatchedRestaurant,
  type StageBClassifyFn,
} from './services/localMenuIndex.js';
import {
  htmlToCleanText,
  selectMenuSubLinks,
  shouldSkipStaticScrape,
} from './services/menuFetcher.js';
import {
  extractCityFromAddress,
  isOpenLateHours,
  rankCandidates,
  type CandidatePlace,
} from './services/places.js';
import {
  hydrateLocalRestaurants,
  isClosedPermanentlyLink,
  remapGroundedChipPlaceIds,
  UNMATCHED_PLACE_LINK_SENTINEL,
  type HydratorFetchFn,
} from './services/placesHydrator.js';
import {
  buildAutoWidenSteps,
  runDishSearchStream,
} from './services/searchEngine.js';
import { verifyCandidateWave } from './services/verifier.js';
import {
  circleToBoundingBox,
  haversineMiles,
} from './utils/geo.js';
import { normalizeText } from './utils/text.js';

describe('Vietnamese, CJK & Unicode text matching and citation guards', () => {
  it('normalizes Vietnamese diacritics including đ/Đ and preserves CJK characters', () => {
    expect(normalizeText('Súp Cua Măng Tây')).toBe('sup cua mang tay');
    expect(normalizeText('Bún Bò Huế Đặc Biệt')).toBe('bun bo hue dac biet');
    expect(normalizeText('Phở Đắk Lắk')).toBe('pho dak lak');
    expect(normalizeText('小笼包 (Xiao Long Bao)')).toBe('小笼包 xiao long bao');
    expect(normalizeText('螺蛳粉')).toBe('螺蛳粉');
  });

  it('finds exact, CJK, and flexible multi-token variants in multi-line menu text', () => {
    const menu = [
      'APPETIZERS',
      'A12. Gỏi Cuốn (Spring Rolls) — $8.50',
      'A14. Súp Cua Măng Tây (Crab & Asparagus Soup w/ quail egg) $12.95',
      'B2. 招牌小笼包 (Juicy Pork Dumplings) $16.00',
      'C5. Dungeness Crab, Corn & Asparagus Soup $15.50',
    ].join('\n');

    const hit = findVariantInText(menu, ['sup cua', 'crab asparagus soup']);
    expect(hit).not.toBeNull();
    expect(hit?.price).toBe('$12.95');
    expect(hit?.snippet).toContain('Súp Cua Măng Tây');

    const cjkHit = findVariantInText(menu, ['小笼包']);
    expect(cjkHit).not.toBeNull();
    expect(cjkHit?.price).toBe('$16.00');

    const flexHit = findVariantInText(
      'C5. Dungeness Crab, Corn & Asparagus Soup $15.50',
      ['crab asparagus soup'],
    );
    expect(flexHit).not.toBeNull();
    expect(flexHit?.price).toBe('$15.50');
  });

  it('enforces anti-hallucination dish classification and stop-word citation attribution', () => {
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Bún Riêu Cua',
        snippet: 'Crab paste tomato noodle soup $16',
        variants: ['súp cua', 'crab soup', 'crab meat soup', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Bánh Canh Cua',
        snippet: 'Thick tapioca crab meat soup $12.95',
        variants: ['súp cua', 'crab soup', 'crab meat soup', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'MI Tôm Cua',
        snippet: 'Crab and shrimp egg noodle soup $19.95',
        variants: ['súp cua', 'crab soup', 'crab meat soup', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Crab and Corn Soup',
        snippet: 'Cantonese crab meat & sweet corn soup',
        variants: ['súp cua', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('similar_dish');

    // Should NOT match another "Pho" restaurant's URL via generic token "pho"
    const citations = [
      { url: 'https://yelp.com/biz/pho-kim-long-san-jose', title: 'Pho Kim Long Menu' },
      { url: 'https://yelp.com/biz/oc-lau-nuong-san-jose', title: 'Oc Lau Nuong San Jose' },
    ];
    expect(findMatchingCitation('Phở Hà Nội', citations)).toBeNull();
    expect(findMatchingCitation('Oc Lau Nuong Restaurant', citations)?.url).toBe(
      'https://yelp.com/biz/oc-lau-nuong-san-jose',
    );
  });

  it('parses late-night closing hours accurately', () => {
    expect(isOpenLateHours('11:00 AM – 11:30 PM')).toBe(true);
    expect(isOpenLateHours('5:00 PM – 1:00 AM')).toBe(true);
    expect(isOpenLateHours('Open 24 hours')).toBe(true);
    expect(isOpenLateHours('10:00 AM – 8:30 PM')).toBe(false);
    expect(isOpenLateHours(null)).toBe(false);
  });
});

describe('Bay Area straight-line geo, bounding box & 15-mile auto-widen ladder', () => {
  it('computes accurate straight-line Haversine distance and bounding box', () => {
    const miles = haversineMiles(37.3382, -121.8863, 37.4323, -121.8996);
    expect(miles).toBeGreaterThan(6);
    expect(miles).toBeLessThan(7);

    const box = circleToBoundingBox(37.3382, -121.8863, 5);
    expect(box.low.latitude).toBeLessThan(37.3382);
    expect(box.high.latitude).toBeGreaterThan(37.3382);
    expect(box.low.longitude).toBeLessThan(-121.8863);
    expect(box.high.longitude).toBeGreaterThan(-121.8863);
    // Corner-to-center distance along latitude is slightly > 5 mi (5% safety pad)
    expect(haversineMiles(37.3382, -121.8863, box.high.latitude, -121.8863)).toBeGreaterThan(5);
  });

  it('caps auto-widening strictly at 15 miles', () => {
    const steps = buildAutoWidenSteps(2, 15);
    expect(steps[0]).toBe(2);
    expect(steps[steps.length - 1]).toBe(15);
    expect(steps.every((s) => s <= 15)).toBe(true);
    expect(buildAutoWidenSteps(20, 15)).toEqual([20]);
  });

  it('extracts city whether or not ", USA" is present', () => {
    expect(extractCityFromAddress('969 Story Rd, San Jose, CA 95122, USA')).toBe('San Jose');
    expect(extractCityFromAddress('969 Story Rd, San Jose, CA 95122')).toBe('San Jose');
    expect(extractCityFromAddress('174 Castro St, Mountain View, CA 94041')).toBe('Mountain View');
  });
});

describe('Menu fetcher domain routing & Cheerio spacing', () => {
  it('skips known JS-SPA and social domains while allowing regular restaurant sites', () => {
    expect(shouldSkipStaticScrape('https://www.instagram.com/phohanoi')).toBe(true);
    expect(shouldSkipStaticScrape('https://order.toasttab.com/online/test')).toBe(true);
    expect(shouldSkipStaticScrape('https://www.yelp.com/biz/test')).toBe(true);
    expect(shouldSkipStaticScrape('https://phohanoi.com/menu')).toBe(false);
  });

  it('preserves spacing between adjacent HTML block elements so prices do not glue together', () => {
    const { text } = htmlToCleanText(
      '<div>Súp Cua Măng Tây</div><div>$12.95</div><div>Gỏi Cuốn</div>',
    );
    const hit = findVariantInText(text, ['sup cua']);
    expect(hit).not.toBeNull();
    expect(hit?.price).toBe('$12.95');
  });

  it('filters out off-domain press links, prioritizes food/PDF menus over drink menus, and allows CDN PDFs', () => {
    const selected = selectMenuSubLinks('https://comtamthienhuong.net/', [
      'https://www.newsbreak.com/news/123-vietnamese-dishes',
      '/san-jose-com-tam-thien-huong-drink-menu',
      '/san-jose-com-tam-thien-huong-food-menu',
      'https://cdn.example-files.net/menus/full-menu.pdf',
    ]);
    expect(selected).not.toContain(
      'https://www.newsbreak.com/news/123-vietnamese-dishes',
    );
    expect(selected[0]).toBe('https://cdn.example-files.net/menus/full-menu.pdf');
    expect(selected[1]).toBe(
      'https://comtamthienhuong.net/san-jose-com-tam-thien-huong-food-menu',
    );
  });
});

describe('Candidate wave prioritization & open-late boost', () => {
  it('ranks direct Places dish hits ahead of cuisine-only candidates and boosts open-late spots', () => {
    const base: Omit<
      CandidatePlace,
      'placeId' | 'name' | 'distanceMiles' | 'rating' | 'isDirectDishHit' | 'todayHours'
    > = {
      address: 'San Jose, CA',
      city: 'San Jose',
      lat: 37.33,
      lng: -121.88,
      ratingCount: 500,
      priceLevel: '$$',
      isOpenNow: true,
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: 1_700_000_000_000,
    };

    const ranked = rankCandidates(
      [
        { ...base, placeId: 'c1', name: 'Closest Generic', distanceMiles: 0.5, rating: 4.9, isDirectDishHit: false, todayHours: '10:00 AM – 8:30 PM' },
        { ...base, placeId: 'c2', name: 'Direct Dish Hit', distanceMiles: 3.5, rating: 4.3, isDirectDishHit: true, todayHours: '10:00 AM – 8:30 PM' },
        { ...base, placeId: 'c3', name: 'Late Direct Hit', distanceMiles: 4.0, rating: 4.3, isDirectDishHit: true, todayHours: '11:00 AM – 1:00 AM' },
      ],
      5,
      { openLateRequested: true },
    );

    expect(ranked[0].placeId).toBe('c3');
    expect(ranked[1].placeId).toBe('c2');
    expect(ranked[2].placeId).toBe('c1');
  });
});

describe('Dish expansion, multi-dish selection, SQLite cache hygiene, and SSE auto-widening', () => {
  let cache: DishCacheDb;

  afterEach(() => {
    cache?.close();
  });

  it('expands exact dishes, modifiers, broad cuisines, descriptive vibes, and multi-dish selections', async () => {
    cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);

    const exact = await expandDishQuery('súp cua with quail egg', cache, { skipLlm: true });
    expect(exact.expansion.queryType).toBe('dish');
    expect(exact.expansion.canonicalName).toBe('Súp Cua');
    expect(exact.expansion.modifiers).toContain('quail egg');
    expect(exact.expansion.variants).toContain('crab asparagus soup');

    const cuisine = await expandDishQuery('Vietnamese', cache, { skipLlm: true });
    expect(cuisine.expansion.queryType).toBe('cuisine');

    const vibe = await expandDishQuery('something noodle soup and spicy', cache, { skipLlm: true });
    expect(vibe.expansion.queryType).toBe('vibe');
    expect(vibe.expansion.suggestedDishes).toContain('Bún Bò Huế');
    expect(vibe.expansion.suggestedDishes).toContain('Khao Soi');

    const multi = await expandMultipleDishes('spicy craving', ['Súp Cua', 'Khao Soi'], cache, {
      skipLlm: true,
    });
    expect(multi.expansion.queryType).toBe('dish');
    expect(multi.expansion.selectedDishes).toEqual(['Súp Cua', 'Khao Soi']);
    expect(multi.expansion.searchQueries.length).toBe(2);
  });

  it('strips open-late from menu cache keys, enforces shorter negative TTL, and caches candidate pools', async () => {
    expect(buildDishKey('Bún Bò Huế', ['open late'])).toBe(buildDishKey('Bún Bò Huế', []));
    expect(buildDishKey('Súp Cua', ['quail egg', 'open late'])).toBe(
      buildDishKey('Súp Cua', ['quail egg']),
    );

    // Positive TTL = 60s, Negative (cuisine_only) TTL = 5s with injectable fake clock
    let clockMs = 1_700_000_000_000;
    cache = new DishCacheDb(':memory:', 60_000, 5_000, 10_000, () => clockMs);

    await cache.setVerification('place-1', 'Súp Cua', {
      tier: 'confirmed_menu',
      matchedItemName: 'Súp Cua Măng Tây',
      price: '$12.95',
      snippet: 'Crab & asparagus soup',
      sourceUrl: 'https://example.com/menu',
      sourceLabel: 'Official Menu',
      sourceType: 'official_menu',
      modifierMatch: false,
      verifiedAt: clockMs,
      fromCache: false,
    });
    await cache.setVerification('place-miss', 'Súp Cua', {
      tier: 'cuisine_only',
      matchedItemName: null,
      price: null,
      snippet: null,
      sourceUrl: null,
      sourceLabel: null,
      sourceType: 'none',
      modifierMatch: false,
      verifiedAt: clockMs,
      fromCache: false,
    });

    // Advance fake clock 10s -> positive (60s TTL) still valid, negative (5s TTL) expired
    clockMs += 10_000;

    const pos = await cache.getVerification('place-1', 'Súp Cua', ['open late']);
    expect(pos?.fromCache).toBe(true);
    expect(pos?.matchedItemName).toBe('Súp Cua Măng Tây');
    expect(await cache.getVerification('place-miss', 'Súp Cua')).toBeNull();

    // Candidate pool round-trip
    await cache.setCandidatePool('pool-1', [{ placeId: 'p1' }, { placeId: 'p2' }]);
    const pool = await cache.getCandidatePool<{ placeId: string }>('pool-1');
    expect(pool?.map((p) => p.placeId)).toEqual(['p1', 'p2']);
  });

  it('auto-widens a tight 1-mile San Jose súp cua search up to <=15 mi until >=3 verified matches', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    const events: SearchSSEEvent[] = [];

    await runDishSearchStream(
      {
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 1,
        refresh: false,
        offset: 0,
        forceMock: true,
      },
      cache,
      (ev) => events.push(ev),
      () => false,
    );

    const widenedEvents = events.filter((e) => e.type === 'widened');
    const doneEvent = events.find((e) => e.type === 'done');

    expect(widenedEvents.length).toBeGreaterThan(0);
    expect(doneEvent?.type).toBe('done');
    if (doneEvent?.type === 'done') {
      expect(doneEvent.widened).toBe(true);
      expect(doneEvent.effectiveRadiusMiles).toBeGreaterThan(1);
      expect(doneEvent.effectiveRadiusMiles).toBeLessThanOrEqual(15);
      expect(doneEvent.stats.confirmedCount + doneEvent.stats.mentionedCount).toBeGreaterThanOrEqual(3);
    }
  });

  it('streams verified matches across selected dishes in a multi-dish search', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    const events: SearchSSEEvent[] = [];

    await runDishSearchStream(
      {
        query: 'something noodle soup and spicy',
        dishes: ['Bún Bò Huế', 'Khao Soi'],
        lat: 37.3541,
        lng: -121.9552,
        radiusMiles: 12,
        refresh: false,
        offset: 0,
        forceMock: true,
      },
      cache,
      (ev) => events.push(ev),
      () => false,
    );

    const restaurants = events
      .filter((e): e is Extract<SearchSSEEvent, { type: 'restaurant' }> => e.type === 'restaurant')
      .map((e) => e.restaurant);

    expect(restaurants.length).toBeGreaterThanOrEqual(3);
    const names = restaurants.map((r) => r.evidence.matchedItemName ?? '');
    expect(names.some((n) => n.toLowerCase().includes('bún bò huế'))).toBe(true);
    expect(names.some((n) => n.toLowerCase().includes('khao soi'))).toBe(true);
  });
});

function createFixtureMenuIndexDb(): { dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-track3-test-'));
  const dbPath = path.join(dir, 'scc-menus-compact.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT 'SAN JOSE',
      postal_code TEXT NOT NULL DEFAULT '',
      lat REAL,
      lng REAL,
      phone TEXT,
      website_url TEXT,
      source_type TEXT
    );

    CREATE TABLE dishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL,
      raw_name TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      native_name TEXT,
      category TEXT,
      description TEXT,
      price_raw TEXT,
      price_min_cents INTEGER,
      is_addon INTEGER NOT NULL DEFAULT 0,
      flavor_tags TEXT NOT NULL DEFAULT '[]',
      dietary_tags TEXT NOT NULL DEFAULT '[]',
      source_url TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE dishes_fts USING fts5(
      raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
      content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
    );

    CREATE VIRTUAL TABLE dishes_fts_cjk USING fts5(
      cjk_tokens, tokenize='unicode61'
    );

    CREATE TABLE dish_embeddings (
      dish_id INTEGER PRIMARY KEY,
      model_id TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vector_i8 BLOB NOT NULL,
      l2_norm REAL NOT NULL,
      vibe_cues TEXT
    );
  `);

  const insertRest = db.prepare(
    `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, phone, website_url, source_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'official_site') RETURNING id`,
  );
  const insertDish = db.prepare(
    `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '[]', ?) RETURNING id`,
  );
  const insertFts = db.prepare(
    `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
     VALUES (?, ?, ?, ?, ?, ?, '')`,
  );
  const insertEmb = db.prepare(
    `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
     VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
  );

  const addRestaurantWithDishes = (
    r: { name: string; address: string; city: string; zip: string; lat: number; lng: number; phone: string; url: string },
    dishes: Array<{
      raw: string;
      canonical: string;
      native: string | null;
      desc: string;
      price: string;
      cents: number;
      flavors: string[];
      vec: number[];
    }>,
  ) => {
    const rRow = insertRest.get(
      r.name,
      r.address,
      r.city,
      r.zip,
      r.lat,
      r.lng,
      r.phone,
      r.url,
    ) as { id: number };
    for (const d of dishes) {
      const dRow = insertDish.get(
        rRow.id,
        d.raw,
        d.canonical,
        d.native,
        'Noodle Soups',
        d.desc,
        d.price,
        d.cents,
        JSON.stringify(d.flavors),
        r.url,
      ) as { id: number };
      const fold = (s: string) => s.replace(/đ/g, 'd').replace(/Đ/g, 'D');
      insertFts.run(
        dRow.id,
        fold(d.raw),
        fold(d.canonical),
        fold(d.native ?? ''),
        fold(d.desc),
        d.flavors.join(' '),
      );
      const vec = new Int8Array(d.vec);
      insertEmb.run(
        dRow.id,
        `hash-${dRow.id}`,
        new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
        computeL2NormInt8(vec),
      );
    }
  };

  addRestaurantWithDishes(
    {
      name: 'Pho Ha Noi',
      address: '969 Story Rd',
      city: 'SAN JOSE',
      zip: '95122',
      lat: 37.3316,
      lng: -121.8568,
      phone: '(408) 555-1001',
      url: 'https://phohanoi.example.com/menu',
    },
    [
      {
        raw: 'Phở Gà Ta',
        canonical: 'Phở Gà',
        native: 'Phở Gà',
        desc: 'Comforting free-range ginger chicken noodle soup',
        price: '$15.50',
        cents: 1550,
        flavors: ['brothy', 'comforting'],
        vec: [100, 15, 0, 0],
      },
      {
        raw: 'Bún Bò Huế Đặc Biệt',
        canonical: 'Bún Bò Huế',
        native: 'Bún Bò Huế',
        desc: 'Spicy lemongrass beef noodle soup',
        price: '$16.95',
        cents: 1695,
        flavors: ['spicy', 'brothy'],
        vec: [95, 25, 0, 0],
      },
    ],
  );

  addRestaurantWithDishes(
    {
      name: 'Bun Bo Hue An Nam',
      address: '740 Story Rd',
      city: 'SAN JOSE',
      zip: '95122',
      lat: 37.3324,
      lng: -121.8581,
      phone: '(408) 555-1002',
      url: 'https://bbhannam.example.com/menu',
    },
    [
      {
        raw: '1. Bún Bò Huế',
        canonical: 'Bún Bò Huế',
        native: 'Bún Bò Huế',
        desc: 'Fiery Hue beef and pork knuckle noodle soup',
        price: '$16.50',
        cents: 1650,
        flavors: ['spicy', 'brothy'],
        vec: [98, 20, 0, 0],
      },
    ],
  );

  addRestaurantWithDishes(
    {
      name: 'Penang Curry House',
      address: '300 S 2nd St',
      city: 'SAN JOSE',
      zip: '95113',
      lat: 37.3335,
      lng: -121.8861,
      phone: '(408) 555-1003',
      url: 'https://penangcurry.example.com/menu',
    },
    [
      {
        raw: 'Curry Laksa',
        canonical: 'Laksa',
        native: null,
        desc: 'Rich spicy coconut curry noodle broth',
        price: '$17.25',
        cents: 1725,
        flavors: ['spicy', 'creamy', 'brothy'],
        vec: [92, 30, 0, 0],
      },
      {
        raw: 'Phở Gà',
        canonical: 'Phở Gà',
        native: 'Phở Gà',
        desc: 'Warm aromatic chicken noodle broth',
        price: '$14.95',
        cents: 1495,
        flavors: ['warm', 'brothy'],
        vec: [88, 10, 0, 0],
      },
    ],
  );

  db.close();
  return {
    dbPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('Track 3 — Option 4 Grounded Hybrid (LocalMenuIndex + PlacesHydrator + Choice C3 Chips)', () => {
  let cache: DishCacheDb | null = null;

  afterEach(() => {
    cache?.close();
    cache = null;
  });

  it('detects Santa Clara County coverage accurately and rejects SF/Oakland outside coverage', () => {
    const fixture = createFixtureMenuIndexDb();
    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
    });
    try {
      expect(index.isAvailable()).toBe(true);
      const status = index.getStatus();
      expect(status.enabled).toBe(true);
      expect(status.restaurantCount).toBe(3);
      expect(status.embeddedDishCount).toBe(5);

      // San Jose inside SCC coverage
      expect(index.isInIndexedCoverage(37.3382, -121.8863, 5)).toBe(true);
      // San Francisco outside SCC coverage
      expect(index.isInIndexedCoverage(37.7749, -122.4194, 5)).toBe(false);
      // Oakland outside SCC coverage
      expect(index.isInIndexedCoverage(37.8044, -122.2712, 5)).toBe(false);
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('runs HyDE + Cohere vector + FTS5 RRF with 7-day cache reuse and builds Choice C3 grounded dish chips', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);
    let hydeCalls = 0;
    let embedCalls = 0;
    let stageBCalls = 0;

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => {
        hydeCalls++;
        return {
          hydeText: 'warm comforting rainy day spicy noodle broth Pho Ga Bun Bo Hue Laksa',
          canonicalTitle: 'Warm Rainy Day Noodle Broth',
          modelId: 'test-haiku',
        };
      },
      embedQueryFn: async () => {
        embedCalls++;
        const vec = new Int8Array([100, 20, 0, 0]);
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ candidates }) => {
        stageBCalls++;
        const verdicts = new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        );
        return { verdicts, modelId: 'test-haiku-stageb' };
      },
    });

    try {
      const first = await index.searchLocalIndex({
        query: 'comforting rainy day broth',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });

      expect(first.isVibeQuery).toBe(true);
      expect(first.usedVector).toBe(true);
      expect(first.hydeCacheHit).toBe(false);
      expect(first.stageBUsed).toBe(true);
      expect(first.stageBCacheHits).toBe(0);
      expect(first.confirmedRestaurantCount).toBe(3);
      expect(first.similarRestaurantCount).toBe(0);
      expect(hydeCalls).toBe(1);
      expect(embedCalls).toBe(1);
      expect(stageBCalls).toBe(1);
      expect(first.restaurants.length).toBe(3);

      // Pho Ha Noi matched 2 distinct dishes (Phở Gà + Bún Bò Huế)
      const phoHaNoi = first.restaurants.find((r) => r.name === 'Pho Ha Noi');
      expect(phoHaNoi?.matchedDishes.length).toBe(2);

      // Grounded Choice C3 dish chips guarantee >= 1 local restaurant match per chip
      expect(first.chips.length).toBeGreaterThanOrEqual(2);
      for (const chip of first.chips) {
        expect(chip.restaurantCount).toBeGreaterThanOrEqual(1);
        expect(chip.placeIds.length).toBe(chip.restaurantCount);
      }
      const bbhChip = first.chips.find((c) => c.label.includes('Bún Bò Huế'));
      expect(bbhChip?.restaurantCount).toBe(2);

      // Second identical query hits LRU/SQLite HyDE + Stage B caches -> 0 new calls!
      const second = await index.searchLocalIndex({
        query: 'comforting rainy day broth',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(second.hydeCacheHit).toBe(true);
      expect(second.stageBUsed).toBe(true);
      expect(second.stageBCacheHits).toBeGreaterThanOrEqual(3);
      expect(hydeCalls).toBe(1);
      expect(embedCalls).toBe(1);
      expect(stageBCalls).toBe(1);
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('reconciles local restaurants once via restaurant_place_links and serves Tier 0 SSE stream end-to-end', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => ({
        hydeText: 'spicy noodle broth Bun Bo Hue Laksa Pho Ga',
        canonicalTitle: 'Spicy Noodle Broth',
        modelId: 'test-haiku',
      }),
      embedQueryFn: async () => {
        const vec = new Int8Array([100, 20, 0, 0]);
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        ),
        modelId: 'test-haiku-stageb',
      }),
    });

    let placesSearchCalls = 0;
    const mockFetch: HydratorFetchFn = async (url) => {
      if (url.includes('places:searchText')) {
        placesSearchCalls++;
        return new Response(
          JSON.stringify({
            places: [{ id: `gplace-${placesSearchCalls}` }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const detailsMatch = /\/places\/([^/?]+)$/.exec(url);
      if (detailsMatch) {
        return new Response(
          JSON.stringify({
            id: decodeURIComponent(detailsMatch[1]),
            displayName: { text: 'Pho Ha Noi' },
            formattedAddress: '969 Story Rd, San Jose, CA 95122',
            location: { latitude: 37.3316, longitude: -121.8568 },
            rating: 4.6,
            userRatingCount: 1200,
            priceLevel: 'PRICE_LEVEL_MODERATE',
            nationalPhoneNumber: '(408) 555-1001',
            currentOpeningHours: {
              openNow: true,
              weekdayDescriptions: [
                'Monday: 9:00 AM – 11:00 PM',
                'Tuesday: 9:00 AM – 11:00 PM',
                'Wednesday: 9:00 AM – 11:00 PM',
                'Thursday: 9:00 AM – 11:00 PM',
                'Friday: 9:00 AM – 11:00 PM',
                'Saturday: 9:00 AM – 11:00 PM',
                'Sunday: 9:00 AM – 11:00 PM',
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    try {
      // 1. Hydrator reconciles Pho Ha Noi once, persists link, and reuses cache on repeat call
      const localRes = await index.searchLocalIndex({
        query: 'spicy noodle soup',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      const phoOnly = localRes.restaurants.filter((r) => r.name === 'Pho Ha Noi');
      const h1 = await hydrateLocalRestaurants(phoOnly, cache, {
        apiKey: 'test-places-key',
        fetchImpl: mockFetch,
        nowMs: Date.UTC(2026, 4, 1, 20, 0, 0), // Friday 1:00 PM PDT (inside 9:00 AM – 11:00 PM)
      });
      expect(h1.placesApiCalls).toBe(1);
      expect(h1.restaurants[0].placeId).toBe('gplace-1');
      expect(h1.restaurants[0].rating).toBe(4.6);
      expect(h1.restaurants[0].isOpenNow).toBe(true);
      expect(await cache.getPlaceLink(phoOnly[0].restaurantId)).not.toBeNull();

      // Repeat hydration hits restaurant_place_links + places_cache -> 0 Places API calls!
      const h2 = await hydrateLocalRestaurants(phoOnly, cache, {
        apiKey: 'test-places-key',
        fetchImpl: mockFetch,
      });
      expect(h2.placesApiCalls).toBe(0);
      expect(h2.cacheHits).toBe(1);
      expect(h2.restaurants[0].placeId).toBe('gplace-1');

      // 2. Full Option 4 Tier 0 SSE stream inside Santa Clara County
      const events: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'something warm and brothy',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          hydrateOptions: { skipNetwork: true },
        },
      );

      const expansionEv = events.find((e) => e.type === 'expansion');
      const chipsEv = events.find((e) => e.type === 'chips');
      const restEvs = events.filter(
        (e): e is Extract<SearchSSEEvent, { type: 'restaurant' }> =>
          e.type === 'restaurant',
      );
      const doneEv = events.find((e) => e.type === 'done');

      expect(expansionEv?.type).toBe('expansion');
      if (expansionEv?.type === 'expansion') {
        expect(expansionEv.searchSource).toBe('local_index');
      }
      expect(chipsEv?.type).toBe('chips');
      if (chipsEv?.type === 'chips') {
        expect(chipsEv.chips.length).toBeGreaterThanOrEqual(2);
      }
      expect(restEvs.length).toBe(3);
      expect(restEvs[0].restaurant.matchedDishes?.length).toBeGreaterThanOrEqual(1);
      expect(doneEv?.type).toBe('done');
      if (doneEv?.type === 'done') {
        expect(doneEv.stats.searchSource).toBe('local_index');
        expect(doneEv.stats.confirmedCount).toBe(3);
      }
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('expands coverage dynamically to new Bay Area counties from DB bounds and caches unmatched Places misses', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);

    // Add 3 San Francisco restaurants directly to the fixture DB to verify dynamic bounds
    const db = new DatabaseSync(fixture.dbPath);
    for (let i = 1; i <= 3; i++) {
      const r = db
        .prepare(
          `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, website_url, source_type)
           VALUES (?, ?, 'SAN FRANCISCO', '94103', ?, ?, 'https://sf.example.com/menu', 'official_site') RETURNING id`,
        )
        .get(`SF Spot ${i}`, `${100 + i} Mission St`, 37.775 + i * 0.001, -122.419) as {
        id: number;
      };
      const d = db
        .prepare(
          `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
           VALUES (?, 'Spicy Dan Dan Noodles', 'Dan Dan Noodles', 'Numbing chili sesame noodles', '$16.00', 1600, 0, '["spicy"]', '[]', 'https://sf.example.com/menu') RETURNING id`,
        )
        .get(r.id) as { id: number };
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (?, 'Spicy Dan Dan Noodles', 'Dan Dan Noodles', '', 'Numbing chili sesame noodles', 'spicy', '')`,
      ).run(d.id);
    }
    db.close();

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
    });

    try {
      // SF is now automatically in coverage without changing hardcoded bounds,
      // while unindexed Oakland still returns false because nearby count < 3
      expect(index.isInIndexedCoverage(37.7749, -122.4194, 5)).toBe(true);
      expect(index.isInIndexedCoverage(37.8044, -122.2712, 5)).toBe(false);

      // Negative reconciliation cache: genuine HTTP 200 empty Places miss caches sentinel for 24h
      const localRes = await index.searchLocalIndex({
        query: 'Dan Dan Noodles',
        lat: 37.7749,
        lng: -122.4194,
        radiusMiles: 5,
        cache,
        skipLlm: true,
      });
      const target = [localRes.restaurants[0]];

      let calls = 0;
      const transientErrorFetch: HydratorFetchFn = async () => {
        calls++;
        return new Response('Service Unavailable', { status: 503 });
      };
      // Transient 503 must NOT store a negative sentinel (IDs-Only step is $0 -> 0 paid placesApiCalls)
      const errRes = await hydrateLocalRestaurants(target, cache, {
        apiKey: 'test-places-key',
        fetchImpl: transientErrorFetch,
      });
      expect(calls).toBe(1);
      expect(errRes.placesApiCalls).toBe(0);
      expect(await cache.getPlaceLink(target[0].restaurantId)).toBeNull();

      // Genuine 200 with no matching places caches UNMATCHED_PLACE_LINK_SENTINEL ($0 IDs-Only -> 0 paid calls)
      const emptyFetch: HydratorFetchFn = async () => {
        calls++;
        return new Response(JSON.stringify({ places: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };
      const miss1 = await hydrateLocalRestaurants(target, cache, {
        apiKey: 'test-places-key',
        fetchImpl: emptyFetch,
      });
      expect(calls).toBe(2);
      expect(miss1.placesApiCalls).toBe(0);
      expect((await cache.getPlaceLink(target[0].restaurantId))?.googlePlaceId).toBe(
        UNMATCHED_PLACE_LINK_SENTINEL,
      );

      // Repeat hydration hits the 24h negative cache -> 0 Places API calls!
      const miss2 = await hydrateLocalRestaurants(target, cache, {
        apiKey: 'test-places-key',
        fetchImpl: emptyFetch,
      });
      expect(miss2.placesApiCalls).toBe(0);
      expect(miss2.cacheHits).toBe(1);
      expect(calls).toBe(2);

      // Explicit refresh bypasses the negative miss sentinel and retries Places
      const miss3 = await hydrateLocalRestaurants(target, cache, {
        apiKey: 'test-places-key',
        fetchImpl: emptyFetch,
        refresh: true,
      });
      expect(miss3.placesApiCalls).toBe(0);
      expect(calls).toBe(3);
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('preserves Tier 0 RRF relevance order on "best" sort while honoring distance/rating and live-pipeline sorting', () => {
    const makeRestaurant = (
      id: string,
      distanceMiles: number,
      rating: number,
      tier: VerifiedRestaurant['evidence']['tier'] = 'confirmed_menu',
      modifierMatch = false,
    ): VerifiedRestaurant => ({
      placeId: id,
      name: id,
      address: '100 Main St, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles,
      rating,
      ratingCount: 100,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '11:00 AM – 9:00 PM',
      websiteUri: 'https://example.com',
      googleMapsUri: 'https://maps.google.com',
      cuisineLabel: 'Vietnamese',
      evidence: {
        tier,
        matchedItemName: 'Bun Bo Hue',
        price: '$16.00',
        snippet: 'Menu match',
        sourceUrl: 'https://example.com/menu',
        sourceLabel: 'Menu Index',
        sourceType: 'official_menu',
        modifierMatch,
        verifiedAt: Date.now(),
        fromCache: true,
      },
    });

    // Arrival order from Tier 0 RRF: far-high-relevance (#1), mid (#2), close-low-relevance (#3)
    const rrfOrdered = [
      makeRestaurant('rrf-1-far', 4.6, 4.4),
      makeRestaurant('rrf-2-mid', 2.3, 4.8),
      makeRestaurant('rrf-3-close', 0.7, 4.2),
    ];

    // 1. Tier 0 `best` preserves server RRF order instead of re-sorting by distance
    const tier0Best = [...rrfOrdered].sort((a, b) =>
      compareRestaurants(a, b, 'best', 'local_index'),
    );
    expect(tier0Best.map((r) => r.placeId)).toEqual([
      'rrf-1-far',
      'rrf-2-mid',
      'rrf-3-close',
    ]);

    // 2. Tier 0 `best` still promotes explicit modifier matches while keeping relative RRF order
    const withModifier = [
      makeRestaurant('rrf-1-far', 4.6, 4.4, 'confirmed_menu', false),
      makeRestaurant('rrf-2-mod', 3.1, 4.5, 'confirmed_menu', true),
      makeRestaurant('rrf-3-close', 0.5, 4.2, 'confirmed_menu', false),
    ];
    const tier0ModBest = [...withModifier].sort((a, b) =>
      compareRestaurants(a, b, 'best', 'local_index'),
    );
    expect(tier0ModBest.map((r) => r.placeId)).toEqual([
      'rrf-2-mod',
      'rrf-1-far',
      'rrf-3-close',
    ]);

    // 3. Explicit `distance` and `rating` sorts still work under Tier 0
    const tier0Dist = [...rrfOrdered].sort((a, b) =>
      compareRestaurants(a, b, 'distance', 'local_index'),
    );
    expect(tier0Dist.map((r) => r.placeId)).toEqual([
      'rrf-3-close',
      'rrf-2-mid',
      'rrf-1-far',
    ]);

    const tier0Rating = [...rrfOrdered].sort((a, b) =>
      compareRestaurants(a, b, 'rating', 'local_index'),
    );
    expect(tier0Rating.map((r) => r.placeId)).toEqual([
      'rrf-2-mid',
      'rrf-1-far',
      'rrf-3-close',
    ]);

    // 4. Live pipeline `best` still ranks by evidence tier -> distance
    const liveList = [
      makeRestaurant('mentioned-close', 0.4, 4.9, 'mentioned'),
      makeRestaurant('confirmed-far', 4.1, 4.3, 'confirmed_menu'),
      makeRestaurant('confirmed-close', 1.2, 4.1, 'confirmed_menu'),
    ];
    const liveBest = [...liveList].sort((a, b) =>
      compareRestaurants(a, b, 'best', 'live_pipeline'),
    );
    expect(liveBest.map((r) => r.placeId)).toEqual([
      'confirmed-close',
      'confirmed-far',
      'mentioned-close',
    ]);
  });

  it('ranks strict all-term AND FTS5 dish matches ahead of relaxed OR partial matches', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-exact-and-test-'));
    const dbPath = path.join(dir, 'scc-menus-compact.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT 'SAN JOSE',
          postal_code TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, phone TEXT, website_url TEXT, source_type TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, restaurant_id INTEGER NOT NULL,
          raw_name TEXT NOT NULL, canonical_name TEXT NOT NULL, native_name TEXT,
          category TEXT, description TEXT, price_raw TEXT, price_min_cents INTEGER,
          is_addon INTEGER NOT NULL DEFAULT 0, flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TABLE dish_embeddings (
          dish_id INTEGER PRIMARY KEY, model_id TEXT NOT NULL, dims INTEGER NOT NULL,
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL, vibe_cues TEXT
        );
      `);

      const addRow = (
        restName: string,
        dishes: Array<{ name: string; vec: number[] }>,
      ) => {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '1111 Story Rd', 'SAN JOSE', '95122', 37.3328, -121.8563, 'official_site') RETURNING id`,
          )
          .get(restName) as { id: number };
        for (const d of dishes) {
          const dRow = db
            .prepare(
              `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, is_addon, source_url)
               VALUES (?, ?, ?, 0, 'https://example.com') RETURNING id`,
            )
            .get(r.id, d.name, d.name) as { id: number };
          const folded = d.name.replace(/đ/g, 'd').replace(/Đ/g, 'D');
          db.prepare(
            `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
             VALUES (?, ?, ?, '', '', '', '')`,
          ).run(dRow.id, folded, folded);
          const v = new Int8Array(d.vec);
          db.prepare(
            `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
             VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
          ).run(
            dRow.id,
            `h-${dRow.id}`,
            new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
            computeL2NormInt8(v),
          );
        }
      };

      // Restaurant A only matches 1 term via OR ("Dau") across 2 dishes, with high vector score
      addRow('Nuoc Mia Stall', [
        { name: 'Mia Dau', vec: [120, 0, 0, 0] },
        { name: 'Mia Thom', vec: [115, 10, 0, 0] },
      ]);
      // Restaurant B has the exact 4-term Vietnamese dish (matching strict AND) with lower vector score
      addRow('Buon Me Cafe', [
        { name: 'Bún Đậu Mắm Tôm', vec: [40, 90, 0, 0] },
      ]);
      // Third restaurant so coverage >= 3
      addRow('Dong Phuong Tofu', [
        { name: 'Bún Mắm', vec: [60, 60, 0, 0] },
      ]);
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const qVec = new Int8Array([120, 0, 0, 0]);
    const idx = new LocalMenuIndex({
      dbPath,
      embedQueryFn: async () => ({
        vector: qVec,
        l2Norm: computeL2NormInt8(qVec),
      }),
      hydeFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          const norm = normalizeText(c.rawName);
          if (norm.includes('bun dau mam tom')) verdicts.set(c.signatureHash, 'exact');
          else if (norm.includes('bun mam')) verdicts.set(c.signatureHash, 'similar');
          else verdicts.set(c.signatureHash, 'reject');
        }
        return { verdicts, modelId: 'test-haiku-stageb' };
      },
    });

    try {
      const res = await idx.searchLocalIndex({
        query: 'bun dau mam tom',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 8,
        cache,
      });
      expect(res.restaurants.length).toBe(2);
      expect(res.confirmedRestaurantCount).toBe(1);
      expect(res.similarRestaurantCount).toBe(1);
      expect(res.restaurants[0].name).toBe('Buon Me Cafe');
      expect(res.restaurants[0].matchTier).toBe('confirmed_menu');
      expect(res.restaurants[0].matchedDishes[0].name).toBe('Bún Đậu Mắm Tôm');
      expect(res.restaurants[1].name).toBe('Dong Phuong Tofu');
      expect(res.restaurants[1].matchTier).toBe('similar_dish');
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies súp cua via Stage B (exact vs similar vs reject), dedupes identical dish signatures across restaurants, caches 7d verdicts, and propagates tiers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-precision-test-'));
    const dbPath = path.join(dir, 'scc-menus-compact.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT 'SAN JOSE',
          postal_code TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, phone TEXT, website_url TEXT, source_type TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, restaurant_id INTEGER NOT NULL,
          raw_name TEXT NOT NULL, canonical_name TEXT NOT NULL, native_name TEXT,
          category TEXT, description TEXT, price_raw TEXT, price_min_cents INTEGER,
          is_addon INTEGER NOT NULL DEFAULT 0, flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TABLE dish_embeddings (
          dish_id INTEGER PRIMARY KEY, model_id TEXT NOT NULL, dims INTEGER NOT NULL,
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL, vibe_cues TEXT
        );
      `);

      const addSpot = (
        restName: string,
        dishes: Array<{ raw: string; canon: string; vec: number[] }>,
      ) => {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 Tully Rd', 'SAN JOSE', '95122', 37.3268, -121.8203, 'official_site') RETURNING id`,
          )
          .get(restName) as { id: number };
        for (const d of dishes) {
          const dRow = db
            .prepare(
              `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, is_addon, source_url)
               VALUES (?, ?, ?, 0, 'https://example.com') RETURNING id`,
            )
            .get(r.id, d.raw, d.canon) as { id: number };
          const foldedRaw = d.raw.replace(/đ/g, 'd').replace(/Đ/g, 'D');
          const foldedCanon = d.canon.replace(/đ/g, 'd').replace(/Đ/g, 'D');
          db.prepare(
            `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
             VALUES (?, ?, ?, '', '', '', '')`,
          ).run(dRow.id, foldedRaw, foldedCanon);
          const v = new Int8Array(d.vec);
          db.prepare(
            `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
             VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
          ).run(
            dRow.id,
            `h-${dRow.id}`,
            new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
            computeL2NormInt8(v),
          );
        }
      };

      // True súp cua spot + close cousin on same menu + duplicate raw_name with different canonical_name
      addSpot('Saigon Crab Kitchen', [
        { raw: 'Súp Măng Cua', canon: 'Crab & Bamboo Shoots Soup', vec: [100, 10, 0, 0] },
        { raw: 'Súp Măng Cua', canon: 'Crab Meat Soup', vec: [99, 10, 0, 0] },
        { raw: 'Mì Tôm Cua', canon: 'Shrimp & Crab Noodle Soup', vec: [95, 20, 0, 0] },
      ]);
      // Two restaurants sharing the EXACT same dish signature -> must consume ONLY 1 Stage B slot!
      addSpot('Cha Ca Long Phung', [
        { raw: 'Soup Măng Cua – Crab Meat w/ Asparagus Soup', canon: 'Crab Meat with Asparagus Soup', vec: [98, 12, 0, 0] },
      ]);
      addSpot('Long Phung Restaurant', [
        { raw: 'Soup Măng Cua – Crab Meat w/ Asparagus Soup', canon: 'Crab Meat with Asparagus Soup', vec: [96, 15, 0, 0] },
      ]);
      // Close cousin crab noodle soup -> classified as `similar_dish` (not `confirmed_menu`)
      addSpot('Bun Bo Hue Song Huong', [
        { raw: 'Bún Riêu Cua Đồng', canon: 'Crab Vermicelli Soup', vec: [97, 14, 0, 0] },
        { raw: 'Bún Riêu Cua Đồng', canon: 'Savory crab cake tomato noodle soup', vec: [96, 14, 0, 0] },
      ]);
      // Unrelated noise -> rejected
      addSpot('La Bodega', [
        { raw: 'Tarta de Queso de Cuatro Quesos', canon: 'Four Cheese Tart', vec: [20, 90, 0, 0] },
      ]);
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const qVec = new Int8Array([100, 10, 0, 0]);
    let stageBCalls = 0;
    let lastCandidateCount = 0;
    const mockStageB: StageBClassifyFn = async ({ rawQuery, candidates }) => {
      stageBCalls++;
      lastCandidateCount = candidates.length;
      const qNorm = normalizeText(rawQuery);
      const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
      for (const c of candidates) {
        const nameNorm = normalizeText(`${c.rawName} ${c.canonicalName}`);
        if (qNorm.includes('sup cua')) {
          if (nameNorm.includes('sup mang cua') || nameNorm.includes('soup mang cua')) {
            verdicts.set(c.signatureHash, 'exact');
          } else if (nameNorm.includes('bun rieu') || nameNorm.includes('mi tom cua')) {
            verdicts.set(c.signatureHash, 'similar');
          } else {
            verdicts.set(c.signatureHash, 'reject');
          }
        } else if (qNorm.includes('bun rieu')) {
          verdicts.set(
            c.signatureHash,
            nameNorm.includes('bun rieu') ? 'exact' : 'reject',
          );
        }
      }
      return { verdicts, modelId: 'test-haiku-4.5' };
    };

    const idx = new LocalMenuIndex({
      dbPath,
      embedQueryFn: async () => ({
        vector: qVec,
        l2Norm: computeL2NormInt8(qVec),
      }),
      hydeFn: async () => null,
      stageBClassifyFn: mockStageB,
    });

    try {
      const res = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });

      // 8 raw dish rows across 5 restaurants, but Cha Ca Long Phung + Long Phung Restaurant share 1 signature -> <= 7 unique signatures
      expect(stageBCalls).toBe(1);
      expect(lastCandidateCount).toBeLessThanOrEqual(7);
      expect(res.stageBUsed).toBe(true);
      expect(res.stageBCacheHits).toBe(0);
      expect(res.confirmedRestaurantCount).toBe(3);
      expect(res.similarRestaurantCount).toBe(1);

      // Confirmed restaurants come strictly ahead of similar_dish restaurants
      const confirmedNames = res.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      const similarNames = res.restaurants
        .filter((r) => r.matchTier === 'similar_dish')
        .map((r) => r.name);
      expect(confirmedNames).toContain('Saigon Crab Kitchen');
      expect(confirmedNames).toContain('Cha Ca Long Phung');
      expect(confirmedNames).toContain('Long Phung Restaurant');
      expect(similarNames).toEqual(['Bun Bo Hue Song Huong']);
      expect(res.restaurants[res.restaurants.length - 1].name).toBe('Bun Bo Hue Song Huong');
      // Rejected dish/restaurant excluded completely
      expect(res.restaurants.map((r) => r.name)).not.toContain('La Bodega');

      // Saigon Crab Kitchen has >= 1 exact dish so it ONLY keeps exact dishes (never padded with similar `Mì Tôm Cua`)
      const saigonCrab = res.restaurants.find((r) => r.name === 'Saigon Crab Kitchen')!;
      expect(saigonCrab.matchedDishes.map((d) => d.name)).toEqual(['Súp Măng Cua']);

      // Hydrator propagates r.matchTier (`confirmed_menu` vs `similar_dish`) & omits null snippet
      const hydrated = await hydrateLocalRestaurants(res.restaurants, cache, {
        skipNetwork: true,
      });
      expect(hydrated.restaurants[0].evidence.snippet).toBeNull();
      const hydratedSaigon = hydrated.restaurants.find((r) => r.name === 'Saigon Crab Kitchen')!;
      const hydratedSongHuong = hydrated.restaurants.find((r) => r.name === 'Bun Bo Hue Song Huong')!;
      expect(hydratedSaigon.evidence.tier).toBe('confirmed_menu');
      expect(hydratedSongHuong.evidence.tier).toBe('similar_dish');

      // Second identical query hits Stage B in-memory LRU -> 0 new Stage B calls!
      const warmLru = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(stageBCalls).toBe(1);
      expect(warmLru.stageBUsed).toBe(true);
      expect(warmLru.stageBCacheHits).toBe(lastCandidateCount);

      // Fresh LocalMenuIndex (empty LRU) still hits 7-day SQLite stage_b_verdicts cache -> 0 new calls!
      const idx2 = new LocalMenuIndex({
        dbPath,
        embedQueryFn: async () => ({ vector: qVec, l2Norm: computeL2NormInt8(qVec) }),
        hydeFn: async () => null,
        stageBClassifyFn: mockStageB,
      });
      try {
        const warmSqlite = await idx2.searchLocalIndex({
          query: 'súp cua',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          cache,
        });
        expect(stageBCalls).toBe(1);
        expect(warmSqlite.stageBUsed).toBe(true);
        expect(warmSqlite.stageBCacheHits).toBe(lastCandidateCount);
      } finally {
        idx2.close();
      }

      // Same-name dedupe also works when searching directly for "bún riêu"
      const rieuRes = await idx.searchLocalIndex({
        query: 'bún riêu',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      const songHuong = rieuRes.restaurants.find(
        (r) => r.name === 'Bun Bo Hue Song Huong',
      )!;
      expect(songHuong.matchTier).toBe('confirmed_menu');
      expect(songHuong.matchedDishes.length).toBe(1);
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 1 — Stage B Precision, Fail-Closed, Modifiers, Broad Cuisine Bypass, Keep-and-Backfill & Chips', () => {
  let cache: DishCacheDb | null = null;

  afterEach(() => {
    cache?.close();
    cache = null;
  });

  it('validates Stage B JSON strictly and computes content-based dish signature hashes independent of dish_id', () => {
    const h1 = computeDishSignatureHash({
      rawName: 'Soup Măng Cua',
      canonicalName: 'Crab Asparagus Soup',
      category: 'Appetizers',
      description: 'Crab & asparagus',
    });
    const h2 = computeDishSignatureHash({
      rawName: 'soup mang cua',
      canonicalName: 'crab asparagus soup',
      category: 'appetizers',
      description: 'Crab & Asparagus',
    });
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);

    const candidates = [
      { id: '1', signatureHash: 'sig-a', rawName: 'Súp Cua', canonicalName: 'Crab Soup' },
      { id: '2', signatureHash: 'sig-b', rawName: 'Bún Riêu', canonicalName: 'Bun Rieu' },
      { id: '3', signatureHash: 'sig-c', rawName: 'Four Cheese Tart', canonicalName: 'Four Cheese Tart' },
    ];

    const valid = parseStageBVerdictsResponse(
      { verdicts: { '1': 'exact', '2': 'similar', '3': 'reject' } },
      candidates,
    );
    expect(valid?.get('sig-a')).toBe('exact');
    expect(valid?.get('sig-b')).toBe('similar');
    expect(valid?.get('sig-c')).toBe('reject');

    // Invalid verdict values or missing verdicts field -> null (fail closed)
    expect(parseStageBVerdictsResponse({ verdicts: { '1': 'maybe' } }, candidates)).toBeNull();
    expect(parseStageBVerdictsResponse({ wrongKey: {} }, candidates)).toBeNull();
    expect(parseStageBVerdictsResponse(null, candidates)).toBeNull();
  });

  it('fails closed on Bedrock error/timeout/invalid JSON without stamping unchecked vector tail matches', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);
    const qVec = new Int8Array([100, 20, 0, 0]);

    const failingIndex = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => null,
      embedQueryFn: async () => ({ vector: qVec, l2Norm: computeL2NormInt8(qVec) }),
      stageBClassifyFn: async () => {
        throw new Error('Bedrock throttled / timed out');
      },
    });

    try {
      // 1. Vibe query with Bedrock error -> fail closed cleanly to empty (never stamp vector matches!)
      const vibeFail = await failingIndex.searchLocalIndex({
        query: 'something warm and comforting',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(vibeFail.stageBUsed).toBe(false);
      expect(vibeFail.restaurants).toEqual([]);
      expect(vibeFail.confirmedRestaurantCount).toBe(0);

      // 2. Dish query with ZERO strict-AND FTS matches (only vector hits) -> fail closed to empty!
      const vectorOnlyDishFail = await failingIndex.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(vectorOnlyDishFail.stageBUsed).toBe(false);
      expect(vectorOnlyDishFail.restaurants).toEqual([]);
      expect(vectorOnlyDishFail.confirmedRestaurantCount).toBe(0);

      // 3. Dish query WITH strict-AND FTS match ("bún bò huế") -> keeps ONLY strict-AND matches, drops vector-only Curry Laksa & Phở Gà!
      const strictOnlyDishFail = await failingIndex.searchLocalIndex({
        query: 'bún bò huế',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(strictOnlyDishFail.stageBUsed).toBe(false);
      expect(strictOnlyDishFail.restaurants.map((r) => r.name).sort()).toEqual([
        'Bun Bo Hue An Nam',
        'Pho Ha Noi',
      ]);
      expect(
        strictOnlyDishFail.restaurants.every((r) =>
          r.matchedDishes.every((d) => normalizeText(d.name).includes('bun bo hue')),
        ),
      ).toBe(true);
    } finally {
      failingIndex.close();
      fixture.cleanup();
    }
  });

  it('strips hours and ingredient modifiers before Stage A FTS5 while preserving them for Stage B & modifierMatch highlighting', async () => {
    expect(extractModifiersFromQuery('sup cua with quail egg')).toEqual({
      baseQuery: 'sup cua',
      modifiers: ['quail egg'],
      openLateRequested: false,
    });
    expect(extractModifiersFromQuery('bun bo hue open late')).toEqual({
      baseQuery: 'bun bo hue',
      modifiers: ['open late'],
      openLateRequested: true,
    });
    expect(extractModifiersFromQuery('bun bo hue without pork blood')).toEqual({
      baseQuery: 'bun bo hue',
      modifiers: ['without pork blood'],
      openLateRequested: false,
    });
    expect(extractModifiersFromQuery('pho no cilantro after midnight')).toEqual({
      baseQuery: 'pho',
      modifiers: ['open late', 'no cilantro'],
      openLateRequested: true,
    });
    expect(extractModifiersFromQuery('ohn no khao swe').baseQuery).toBe('ohn no khao swe');

    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);
    const seenStageBRequests: Array<{ rawQuery: string; baseQuery?: string; modifiers?: string[] }> = [];

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => null,
      embedQueryFn: async () => null,
      stageBClassifyFn: async (params) => {
        seenStageBRequests.push({
          rawQuery: params.rawQuery,
          baseQuery: params.baseQuery,
          modifiers: params.modifiers,
        });
        const verdicts = new Map(
          params.candidates.map((c) => [c.signatureHash, 'exact' as const]),
        );
        return { verdicts, modelId: 'test-haiku-4.5' };
      },
    });

    try {
      // Fixture menus have "Bún Bò Huế" (no mention of "open late" or "pork knuckle" on one spot)
      const lateRes = await index.searchLocalIndex({
        query: 'bun bo hue open late',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(lateRes.confirmedRestaurantCount).toBe(2);
      expect(seenStageBRequests[0]).toEqual({
        rawQuery: 'bun bo hue open late',
        baseQuery: 'bun bo hue',
        modifiers: ['open late'],
      });

      // Repeating without "open late" hits the same Stage B verdict cache!
      const plainRes = await index.searchLocalIndex({
        query: 'bun bo hue',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(seenStageBRequests.length).toBe(1);
      expect(plainRes.stageBCacheHits).toBeGreaterThanOrEqual(2);

      // Ingredient modifier "with pork knuckle": menus omitting it (Pho Ha Noi) STILL enter recall,
      // while Bun Bo Hue An Nam (description includes "pork knuckle") gets modifierMatch=true!
      const modRes = await index.searchLocalIndex({
        query: 'bun bo hue with pork knuckle',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(modRes.confirmedRestaurantCount).toBe(2);
      expect(seenStageBRequests[1]).toEqual({
        rawQuery: 'bun bo hue with pork knuckle',
        baseQuery: 'bun bo hue',
        modifiers: ['pork knuckle'],
      });

      const hydrated = await hydrateLocalRestaurants(modRes.restaurants, cache, {
        skipNetwork: true,
        modifiers: ['pork knuckle'],
      });
      const anNam = hydrated.restaurants.find((r) => r.name === 'Bun Bo Hue An Nam')!;
      const phoHaNoi = hydrated.restaurants.find((r) => r.name === 'Pho Ha Noi')!;
      expect(anNam.evidence.modifierMatch).toBe(true);
      expect(phoHaNoi.evidence.modifierMatch).toBe(false);
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('bypasses Tier 0 completely for broad cuisines ("Vietnamese", "Burmese") and routes straight to live pipeline', async () => {
    expect(isBroadCuisineQuery('Vietnamese')).toBe(true);
    expect(isBroadCuisineQuery('Burmese open late')).toBe(true);
    expect(isBroadCuisineQuery('Vietnamese restaurant')).toBe(true);
    expect(isBroadCuisineQuery('Vietnamese crab soup')).toBe(false);

    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);
    let stageBCalls = 0;
    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      stageBClassifyFn: async () => {
        stageBCalls++;
        return null;
      },
    });

    let discoverCalled = false;
    const events: SearchSSEEvent[] = [];
    try {
      await runDishSearchStream(
        {
          query: 'Vietnamese',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          discoverCandidatesFn: async () => {
            discoverCalled = true;
            return { candidates: [], placesApiCalls: 1 };
          },
          verifyCandidateWaveFn: async () => {},
        },
      );

      expect(stageBCalls).toBe(0);
      expect(discoverCalled).toBe(true);
      const expansionEv = events.find((e) => e.type === 'expansion');
      expect(expansionEv?.type).toBe('expansion');
      if (expansionEv?.type === 'expansion') {
        expect(expansionEv.searchSource).toBe('live_pipeline');
        expect(expansionEv.expansion.queryType).toBe('cuisine');
      }
      const doneEv = events.find((e) => e.type === 'done');
      expect(doneEv?.type).toBe('done');
      if (doneEv?.type === 'done') {
        expect(doneEv.stats.searchSource).toBe('live_pipeline');
        expect(doneEv.stats.localIndexMs).toBeUndefined();
      }
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('auto-widens counting only confirmed_menu and performs Keep-and-Backfill deduping by resolved Google Place ID', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);
    const radiiSearched: number[] = [];

    // 1 confirmed_menu (Pho Ha Noi) + 2 similar_dish (Bun Bo Hue An Nam, Penang Curry House) = 3 total,
    // but ONLY 1 confirmed_menu (< 3) -> MUST auto-widen 5 -> 10 -> 15 mi and then Keep-and-Backfill!
    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => null,
      embedQueryFn: async () => {
        const vec = new Int8Array([100, 20, 0, 0]);
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          if (normalizeText(c.rawName).includes('pho ga ta')) {
            verdicts.set(c.signatureHash, 'exact');
          } else {
            verdicts.set(c.signatureHash, 'similar');
          }
        }
        return { verdicts, modelId: 'test-haiku-4.5' };
      },
    });

    const origSearch = index.searchLocalIndex.bind(index);
    index.searchLocalIndex = async (params) => {
      radiiSearched.push(params.radiusMiles);
      return origSearch(params);
    };

    // Pre-seed place link + cached place for Pho Ha Noi -> resolves to Google Place ID 'ChIJ-PHO-HA-NOI'
    const firstRes = await origSearch({
      query: 'pho ga ta',
      lat: 37.3382,
      lng: -121.8863,
      radiusMiles: 5,
      cache,
    });
    const phoLocal = firstRes.restaurants.find((r) => r.name === 'Pho Ha Noi')!;
    await cache.setPlaceLink(phoLocal.restaurantId, 'ChIJ-PHO-HA-NOI');
    await cache.upsertPlace({
      placeId: 'ChIJ-PHO-HA-NOI',
      name: 'Pho Ha Noi',
      address: '969 Story Rd, San Jose, CA 95122',
      city: 'San Jose',
      lat: 37.3316,
      lng: -121.8568,
      rating: 4.6,
      ratingCount: 1500,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '9:00 AM – 9:00 PM',
      websiteUri: 'https://phohanoi.example.com',
      googleMapsUri: 'https://maps.google.com/?q=place_id:ChIJ-PHO-HA-NOI',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    });

    const verifiedLivePlaceIds: string[] = [];
    const events: SearchSSEEvent[] = [];

    try {
      await runDishSearchStream(
        {
          query: 'pho ga ta',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          hydrateOptions: { skipNetwork: true },
          expandDishFn: async (q, c, opts) =>
            expandDishQuery(q, c, { ...opts, skipLlm: true }),
          discoverCandidatesFn: async () => ({
            placesApiCalls: 1,
            candidates: [
              // Duplicate of already-emitted Tier 0 place! Must be deduped before verification!
              {
                placeId: 'ChIJ-PHO-HA-NOI',
                name: 'Pho Ha Noi',
                address: '969 Story Rd, San Jose, CA 95122',
                city: 'San Jose',
                lat: 37.3316,
                lng: -121.8568,
                distanceMiles: 1.7,
                rating: 4.6,
                ratingCount: 1500,
                priceLevel: '$$',
                isOpenNow: true,
                todayHours: '9:00 AM – 9:00 PM',
                websiteUri: null,
                googleMapsUri: 'https://maps.google.com',
                cuisineLabel: 'Vietnamese Restaurant',
                reviews: [],
                updatedAt: Date.now(),
                isDirectDishHit: true,
              },
              // Fresh live backfill spots
              {
                placeId: 'ChIJ-LIVE-NEW-1',
                name: 'Ga Ta House',
                address: '500 Capitol Ave, San Jose, CA',
                city: 'San Jose',
                lat: 37.34,
                lng: -121.86,
                distanceMiles: 2.1,
                rating: 4.5,
                ratingCount: 400,
                priceLevel: '$$',
                isOpenNow: true,
                todayHours: '10:00 AM – 9:00 PM',
                websiteUri: null,
                googleMapsUri: 'https://maps.google.com',
                cuisineLabel: 'Vietnamese Restaurant',
                reviews: [],
                updatedAt: Date.now(),
                isDirectDishHit: true,
              },
              {
                placeId: 'ChIJ-LIVE-NEW-2',
                name: 'Saigon Chicken Pho',
                address: '800 Tully Rd, San Jose, CA',
                city: 'San Jose',
                lat: 37.32,
                lng: -121.84,
                distanceMiles: 2.8,
                rating: 4.4,
                ratingCount: 320,
                priceLevel: '$$',
                isOpenNow: true,
                todayHours: '10:00 AM – 9:00 PM',
                websiteUri: null,
                googleMapsUri: 'https://maps.google.com',
                cuisineLabel: 'Vietnamese Restaurant',
                reviews: [],
                updatedAt: Date.now(),
                isDirectDishHit: true,
              },
            ],
          }),
          verifyCandidateWaveFn: async ({ candidates, onResult, onProgress }) => {
            for (const c of candidates) {
              verifiedLivePlaceIds.push(c.placeId);
              onProgress(1, `Checked ${c.name}`);
              onResult({
                placeId: c.placeId,
                name: c.name,
                address: c.address,
                city: c.city,
                lat: c.lat,
                lng: c.lng,
                distanceMiles: c.distanceMiles,
                rating: c.rating,
                ratingCount: c.ratingCount,
                priceLevel: c.priceLevel,
                isOpenNow: c.isOpenNow,
                todayHours: c.todayHours,
                websiteUri: c.websiteUri,
                googleMapsUri: c.googleMapsUri,
                cuisineLabel: c.cuisineLabel,
                evidence: {
                  tier: 'confirmed_menu',
                  matchedItemName: 'Phở Gà Ta',
                  price: '$15.95',
                  snippet: 'Free-range chicken pho',
                  sourceUrl: 'https://example.com',
                  sourceLabel: 'Official Menu',
                  sourceType: 'official_menu',
                  modifierMatch: false,
                  verifiedAt: Date.now(),
                  fromCache: false,
                },
              });
            }
          },
        },
      );

      // Widened all the way 5 -> 10 -> 15 mi because confirmedRestaurantCount was only 1 (ignoring 2 similar_dish)
      expect(radiiSearched).toEqual([5, 10, 15]);
      // Live pipeline NEVER re-verified already-emitted Google Place ID 'ChIJ-PHO-HA-NOI'
      expect(verifiedLivePlaceIds).toEqual(['ChIJ-LIVE-NEW-1', 'ChIJ-LIVE-NEW-2']);

      const emittedRestaurants = events
        .filter((e): e is Extract<SearchSSEEvent, { type: 'restaurant' }> => e.type === 'restaurant')
        .map((e) => e.restaurant);
      const emittedIds = emittedRestaurants.map((r) => r.placeId);
      // Zero duplicate placeIds across Tier 0 + live backfill
      expect(new Set(emittedIds).size).toBe(emittedIds.length);
      expect(emittedIds).toContain('ChIJ-PHO-HA-NOI');
      expect(emittedIds).toContain('ChIJ-LIVE-NEW-1');
      expect(emittedIds).toContain('ChIJ-LIVE-NEW-2');

      const doneEv = events.find((e) => e.type === 'done');
      expect(doneEv?.type).toBe('done');
      if (doneEv?.type === 'done') {
        expect(doneEv.stats.confirmedCount).toBe(3); // 1 Tier 0 + 2 live backfill
        expect(doneEv.stats.similarCount).toBe(2); // 2 Tier 0 similar_dish preserved
        // Under #33 L7b, after Tier 0 exhausted 5 -> 10 -> 15 mi without reaching 3 confirmed hits,
        // live backfill collapses to a single 15-mi wave and emits a matching widened SSE event.
        expect(doneEv.widened).toBe(true);
        expect(doneEv.effectiveRadiusMiles).toBe(15);
        expect(events.some((e) => e.type === 'widened' && e.toMiles === 15)).toBe(true);
      }

      // Also verify 0 confirmed_menu (even with similar_dish present) falls through cleanly to live pipeline
      const zeroConfirmedIndex = new LocalMenuIndex({
        dbPath: fixture.dbPath,
        minCoverageRestaurants: 3,
        hydeFn: async () => null,
        embedQueryFn: async () => {
          const vec = new Int8Array([100, 20, 0, 0]);
          return { vector: vec, l2Norm: computeL2NormInt8(vec) };
        },
        stageBClassifyFn: async ({ candidates }) => ({
          verdicts: new Map(
            candidates.map((c) => [c.signatureHash, 'similar' as const]),
          ),
          modelId: 'test-haiku-4.5',
        }),
      });
      const fallthroughEvents: SearchSSEEvent[] = [];
      let fallthroughDiscoverCalled = false;
      try {
        await runDishSearchStream(
          {
            query: 'pho ga ta',
            lat: 37.3382,
            lng: -121.8863,
            radiusMiles: 5,
            refresh: true,
            offset: 0,
            forceMock: false,
          },
          cache,
          (ev) => fallthroughEvents.push(ev),
          () => false,
          undefined,
          {
            localIndex: zeroConfirmedIndex,
            hydrateOptions: { skipNetwork: true },
            expandDishFn: async (q, c, opts) =>
              expandDishQuery(q, c, { ...opts, skipLlm: true }),
            discoverCandidatesFn: async () => {
              fallthroughDiscoverCalled = true;
              return { candidates: [], placesApiCalls: 1 };
            },
            verifyCandidateWaveFn: async () => {},
          },
        );
        expect(fallthroughDiscoverCalled).toBe(true);
        const emittedFromZero = fallthroughEvents.filter((e) => e.type === 'restaurant');
        expect(emittedFromZero.length).toBe(0);
      } finally {
        zeroConfirmedIndex.close();
      }
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('builds Choice C3 chips from confirmed_menu restaurants only, falling back to similar_dish only when 0 confirmed', () => {
    const makeLocal = (
      id: number,
      tier: 'confirmed_menu' | 'similar_dish',
      dishes: Array<{ id: number; name: string; clusterKey: string; label: string }>,
    ): LocalMatchedRestaurant => ({
      shardId: 'bay-area',
      restaurantKey: `bay-area:${id}`,
      restaurantId: id,
      placeId: `local:bay-area:${id}`,
      matchTier: tier,
      name: `Spot ${id}`,
      address: '100 Main St',
      city: 'San Jose',
      postalCode: '95112',
      lat: 37.33,
      lng: -121.88,
      phone: null,
      websiteUrl: null,
      sourceType: 'official_site',
      distanceMiles: 1.0,
      bestRrfScore: 0.05,
      bestVectorScore: 0.8,
      matchedDishes: dishes.map((d) => ({
        dishId: d.id,
        name: d.name,
        canonicalName: d.name,
        nativeName: null,
        price: '$14.00',
        description: null,
        sourceUrl: 'https://example.com',
        clusterKey: d.clusterKey,
      })),
      clusterLabels: new Map(dishes.map((d) => [d.clusterKey, d.label])),
    });

    const confirmed1 = makeLocal(1, 'confirmed_menu', [
      { id: 10, name: 'Súp Cua Măng Tây', clusterKey: 'sup_cua_mang_tay', label: 'Súp Cua Măng Tây' },
    ]);
    const confirmed2 = makeLocal(2, 'confirmed_menu', [
      { id: 11, name: 'Súp Cua Óc Heo', clusterKey: 'sup_cua_oc_heo', label: 'Súp Cua Óc Heo' },
    ]);
    const similar1 = makeLocal(3, 'similar_dish', [
      { id: 12, name: 'Bún Riêu Cua', clusterKey: 'bun_rieu_cua', label: 'Bún Riêu Cua' },
    ]);
    const similar2 = makeLocal(4, 'similar_dish', [
      { id: 13, name: 'Bánh Canh Cua', clusterKey: 'banh_canh_cua', label: 'Bánh Canh Cua' },
    ]);

    // When confirmed_menu is present, similar_dish clusters MUST NOT leak into chips
    const mixedChips = buildGroundedDishChips([confirmed1, confirmed2, similar1, similar2]);
    expect(mixedChips.map((c) => c.id).sort()).toEqual(['sup_cua_mang_tay', 'sup_cua_oc_heo']);

    // When confirmed_menu has only 1 cluster (even with similar_dish present), do NOT pull in similar_dish chips
    const singleConfirmedChips = buildGroundedDishChips([confirmed1, similar1, similar2]);
    expect(singleConfirmedChips).toEqual([]);

    // When confirmed_menu is EMPTY, fall back to similar_dish clusters
    const fallbackChips = buildGroundedDishChips([similar1, similar2]);
    expect(fallbackChips.map((c) => c.id).sort()).toEqual(['banh_canh_cua', 'bun_rieu_cua']);
  });

  it('supports enriched 9-column dishes_fts schema dynamically without bm25 argument mismatch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-fts9-test-'));
    const dbPath = path.join(dir, 'scc-menus-9col.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT 'SAN JOSE',
          postal_code TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, phone TEXT, website_url TEXT, source_type TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, restaurant_id INTEGER NOT NULL,
          raw_name TEXT NOT NULL, canonical_name TEXT NOT NULL, native_name TEXT,
          category TEXT, description TEXT, price_raw TEXT, price_min_cents INTEGER,
          is_addon INTEGER NOT NULL DEFAULT 0, flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL,
          canonical_concept TEXT, aliases_json TEXT NOT NULL DEFAULT '[]', dish_format TEXT
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          canonical_concept, aliases_json, dish_format,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);
      for (let i = 1; i <= 3; i++) {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', ?, -121.856, 'official_site') RETURNING id`,
          )
          .get(`Enriched Spot ${i}`, 37.33 + i * 0.001) as { id: number };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, is_addon, source_url, canonical_concept, aliases_json, dish_format)
             VALUES (?, 'Soup Măng Cua', 'Crab Asparagus Soup', 0, 'https://example.com', 'Súp Cua', '["sup cua","vietnamese crab soup"]', 'broth_soup') RETURNING id`,
          )
          .get(r.id) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags, canonical_concept, aliases_json, dish_format)
           VALUES (?, 'Soup Mang Cua', 'Crab Asparagus Soup', '', '', '', '', 'Sup Cua', 'sup cua vietnamese crab soup', 'broth_soup')`,
        ).run(d.id);
      }
    } finally {
      db.close();
    }

    cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 3,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-haiku-4.5',
      }),
    });
    try {
      const res = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.332,
        lng: -121.856,
        radiusMiles: 5,
        cache,
      });
      expect(res.confirmedRestaurantCount).toBe(3);
      expect(res.stageBUsed).toBe(true);
    } finally {
      idx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters CLOSED_PERMANENTLY restaurants, persists sentinel links, excludes from chips, and skips future API calls', async () => {
    const fixture = createFixtureMenuIndexDb();
    let nowMs = Date.now();
    cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000, 15 * 60 * 1000, () => nowMs);

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => ({
        hydeText: 'Spicy noodle soup broth',
        canonicalTitle: 'Spicy Noodle Soup',
        modelId: 'test-hyde',
      }),
      embedQueryFn: async () => {
        const vector = new Int8Array([100, 80, 10, 10]);
        return { vector, l2Norm: computeL2NormInt8(vector) };
      },
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-haiku',
      }),
    });

    try {
      const localRes = await index.searchLocalIndex({
        query: 'something noodle soup and spicy',
        lat: 37.332,
        lng: -121.86,
        radiusMiles: 5,
        cache,
      });
      expect(localRes.restaurants.length).toBe(3);

      let apiCalls = 0;
      const seenFieldMasks: string[] = [];
      const detailsById: Record<string, Record<string, unknown>> = {
        'gplace-closed-pho': {
          id: 'gplace-closed-pho',
          displayName: { text: 'Pho Ha Noi' },
          formattedAddress: '969 Story Rd, San Jose, CA 95122',
          location: { latitude: 37.3316, longitude: -121.8568 },
          businessStatus: 'CLOSED_PERMANENTLY',
          rating: 4.5,
          userRatingCount: 500,
        },
        'gplace-open-annam': {
          id: 'gplace-open-annam',
          displayName: { text: 'Bun Bo Hue An Nam' },
          formattedAddress: '740 Story Rd, San Jose, CA 95122',
          location: { latitude: 37.3324, longitude: -121.8581 },
          businessStatus: 'OPERATIONAL',
          rating: 4.4,
          userRatingCount: 800,
        },
        'gplace-open-penang': {
          id: 'gplace-open-penang',
          displayName: { text: 'Penang Curry House' },
          formattedAddress: '300 S 2nd St, San Jose, CA 95113',
          location: { latitude: 37.3335, longitude: -121.8861 },
          businessStatus: 'OPERATIONAL',
          rating: 4.3,
          userRatingCount: 400,
        },
      };

      const mockFetch: HydratorFetchFn = async (url, init) => {
        apiCalls++;
        const mask = new Headers(init?.headers).get('X-Goog-FieldMask') ?? '';
        seenFieldMasks.push(mask);
        if (url.includes(':searchText')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { textQuery?: string };
          const q = (body.textQuery ?? '').toLowerCase();
          const id = q.includes('pho ha noi')
            ? 'gplace-closed-pho'
            : q.includes('an nam')
              ? 'gplace-open-annam'
              : 'gplace-open-penang';
          return new Response(
            JSON.stringify({ places: [{ id }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const match = /\/places\/([^/?]+)$/.exec(url);
        if (match) {
          const place = detailsById[decodeURIComponent(match[1])];
          if (place) {
            return new Response(JSON.stringify(place), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        }
        return new Response('{}', { status: 404 });
      };

      const h1 = await hydrateLocalRestaurants(localRes.restaurants, cache, {
        apiKey: 'test-places-key',
        fetchImpl: mockFetch,
      });

      expect(seenFieldMasks.some((m) => m === 'places.id')).toBe(true);
      expect(seenFieldMasks.some((m) => m.includes('businessStatus'))).toBe(true);
      expect(h1.closedFilteredCount).toBe(1);
      expect(h1.restaurants.map((r) => r.name)).not.toContain('Pho Ha Noi');
      expect(h1.restaurants.length).toBe(2);

      const phoLocal = localRes.restaurants.find((r) => r.name === 'Pho Ha Noi')!;
      const closedLink = await cache.getPlaceLink(phoLocal.restaurantId);
      expect(closedLink).not.toBeNull();
      expect(isClosedPermanentlyLink(closedLink!.googlePlaceId)).toBe(true);
      const cachedClosedPlace = await cache.getPlace('gplace-closed-pho', true);
      expect(cachedClosedPlace?.businessStatus).toBe('CLOSED_PERMANENTLY');

      const remappedChips = remapGroundedChipPlaceIds(
        localRes.chips,
        h1.placeIdRemap,
        h1.excludedLocalPlaceIds,
      );
      for (const chip of remappedChips) {
        expect(chip.placeIds).not.toContain(phoLocal.placeId);
        expect(chip.placeIds).not.toContain('gplace-closed-pho');
        expect(chip.restaurantCount).toBe(chip.placeIds.length);
      }

      // Past placesHydrationTtlMs (6h) -> Pho Ha Noi MUST NOT be re-hydrated (0 calls)
      nowMs += 8 * 60 * 60 * 1000;
      const callsBefore = apiCalls;
      const h2 = await hydrateLocalRestaurants([phoLocal], cache, {
        apiKey: 'test-places-key',
        fetchImpl: mockFetch,
      });
      expect(apiCalls).toBe(callsBefore);
      expect(h2.placesApiCalls).toBe(0);
      expect(h2.cacheHits).toBe(1);
      expect(h2.closedFilteredCount).toBe(1);
      expect(h2.restaurants.length).toBe(0);

      // Place Details reporting CLOSED_PERMANENTLY on an already-linked restaurant filters & persists it
      const annamLocal = localRes.restaurants.find((r) => r.name === 'Bun Bo Hue An Nam')!;
      let detailsMask = '';
      const closingDetailsFetch: HydratorFetchFn = async (url, init) => {
        expect(url).toContain('/v1/places/gplace-open-annam');
        detailsMask = new Headers(init?.headers).get('X-Goog-FieldMask') ?? '';
        return new Response(
          JSON.stringify({
            id: 'gplace-open-annam',
            displayName: { text: 'Bun Bo Hue An Nam' },
            formattedAddress: '740 Story Rd, San Jose, CA 95122',
            location: { latitude: 37.3324, longitude: -121.8581 },
            businessStatus: 'CLOSED_PERMANENTLY',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };
      const h3 = await hydrateLocalRestaurants([annamLocal], cache, {
        apiKey: 'test-places-key',
        fetchImpl: closingDetailsFetch,
      });
      expect(detailsMask).toContain('businessStatus');
      expect(h3.closedFilteredCount).toBe(1);
      expect(h3.restaurants.length).toBe(0);
      const updatedLink = await cache.getPlaceLink(annamLocal.restaurantId);
      expect(isClosedPermanentlyLink(updatedLink!.googlePlaceId)).toBe(true);
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('prevents multi-county coverage false positives in unindexed San Mateo / Oakland gaps between SF and SCC even at 15-mile radius', () => {
    const fixture = createFixtureMenuIndexDb();

    // Merge 3 San Francisco spots into the Santa Clara County DB (simulating merged bay-area-menus-compact.db)
    const db = new DatabaseSync(fixture.dbPath);
    for (let i = 1; i <= 3; i++) {
      const r = db
        .prepare(
          `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, website_url, source_type)
           VALUES (?, ?, 'SAN FRANCISCO', '94110', ?, ?, 'https://sf.example.com/menu', 'official_site') RETURNING id`,
        )
        .get(`SF Mission Spot ${i}`, `${500 + i} Valencia St`, 37.76 + i * 0.002, -122.421) as {
        id: number;
      };
      const d = db
        .prepare(
          `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
           VALUES (?, 'Al Pastor Taco', 'Al Pastor Taco', 'Spit-roasted pork taco', '$4.50', 450, 0, '["savory"]', '[]', 'https://sf.example.com/menu') RETURNING id`,
        )
        .get(r.id) as { id: number };
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (?, 'Al Pastor Taco', 'Al Pastor Taco', '', 'Spit-roasted pork taco', 'savory', '')`,
      ).run(d.id);
    }
    db.close();

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
    });

    try {
      expect(index.isInIndexedCoverage(37.3382, -121.8863, 1)).toBe(true);
      expect(index.isInIndexedCoverage(37.3382, -121.8863, 15)).toBe(true);
      expect(index.isInIndexedCoverage(37.762, -122.421, 1)).toBe(true);
      expect(index.isInIndexedCoverage(37.762, -122.421, 15)).toBe(true);

      // Unindexed gaps INSIDE union bbox must return FALSE even at 15-mile radius
      expect(index.isInIndexedCoverage(37.563, -122.3255, 5)).toBe(false);
      expect(index.isInIndexedCoverage(37.563, -122.3255, 15)).toBe(false);
      expect(index.isInIndexedCoverage(37.5841, -122.3661, 15)).toBe(false);
      expect(index.isInIndexedCoverage(37.4852, -122.2364, 15)).toBe(false);
      expect(index.isInIndexedCoverage(37.8044, -122.2712, 15)).toBe(false);
    } finally {
      index.close();
      fixture.cleanup();
    }
  });
});

describe('RAG Pipeline Bug Audit regressions (P1–P4)', () => {
  let cache: DishCacheDb | null = null;

  afterEach(() => {
    cache?.close();
    cache = null;
    vi.restoreAllMocks();
  });

  it('P1: splits punctuation and normalizes possessives/NFC in FTS5 Pass 1A to match unicode61 tokens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-p1-fts-'));
    const dbPath = path.join(dir, 'p1-menus.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT 'SAN JOSE',
          postal_code TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, phone TEXT, website_url TEXT, source_type TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, restaurant_id INTEGER NOT NULL,
          raw_name TEXT NOT NULL, canonical_name TEXT NOT NULL, native_name TEXT,
          category TEXT, description TEXT, price_raw TEXT, price_min_cents INTEGER,
          is_addon INTEGER NOT NULL DEFAULT 0, flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);

      const seedRows = [
        { rest: 'Sichuan House', raw: "General Tso's Chicken", canonical: "General Tso's Chicken" },
        { rest: 'Thai Spice', raw: 'Tom Yum Soup', canonical: 'Tom Yum Soup' },
        { rest: 'Saigon Bakery', raw: 'Bánh Mì Đặc Biệt', canonical: 'Bánh Mì' },
        { rest: 'Silk Road Noodles', raw: "Xi'an Famous Noodles", canonical: "Xi'an Famous Noodles" },
        { rest: 'Golden Palace', raw: 'Crab & Asparagus Soup', canonical: 'Crab & Asparagus Soup' },
      ];

      const fold = (s: string) => s.replace(/đ/g, 'd').replace(/Đ/g, 'D');
      for (let i = 0; i < seedRows.length; i++) {
        const s = seedRows[i];
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 Main St', 'SAN JOSE', '95113', ?, -121.886, 'official_site') RETURNING id`,
          )
          .get(s.rest, 37.335 + i * 0.001) as { id: number };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, is_addon, source_url)
             VALUES (?, ?, ?, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, s.raw, s.canonical) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags)
           VALUES (?, ?, ?, '', '', '')`,
        ).run(d.id, fold(s.raw), fold(s.canonical));
      }
    } finally {
      db.close();
    }

    cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({ dbPath, minCoverageRestaurants: 3 });

    try {
      // With skipLlm: true, ONLY Pass 1A/1B strict-AND FTS5 matches survive fail-closed rescue.
      const cases: Array<{ query: string; expectedRest: string }> = [
        { query: "general tso's chicken", expectedRest: 'Sichuan House' },
        { query: "GENERAL TSO'S CHICKEN", expectedRest: 'Sichuan House' },
        { query: 'tom-yum', expectedRest: 'Thai Spice' },
        { query: 'banh-mi', expectedRest: 'Saigon Bakery' },
        { query: "xi'an", expectedRest: 'Silk Road Noodles' },
        { query: 'crab&asparagus', expectedRest: 'Golden Palace' },
        // NFD-decomposed Vietnamese text must not split mid-word on combining marks
        { query: 'ba\u0301nh-mi\u0300', expectedRest: 'Saigon Bakery' },
      ];

      for (const tc of cases) {
        const res = await idx.searchLocalIndex({
          query: tc.query,
          lat: 37.336,
          lng: -121.886,
          radiusMiles: 5,
          cache,
          skipLlm: true,
        });
        expect(res.confirmedRestaurantCount, `Pass 1A failed for "${tc.query}"`).toBeGreaterThan(0);
        expect(res.restaurants.map((r) => r.name)).toContain(tc.expectedRest);
      }
    } finally {
      idx.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2: separates raw vs hyde cache keys across geo densities, persists canonicalTitle in SQLite, and migrates legacy hyde_cache', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-p2-hyde-'));
    const dbPath = path.join(dir, 'p2-menus.db');
    const legacyCachePath = path.join(dir, 'legacy-cache.db');

    // 1. Verify idempotent ALTER TABLE migration on legacy 5-column hyde_cache DB
    const legacyDb = new DatabaseSync(legacyCachePath);
    try {
      legacyDb.exec(`
        CREATE TABLE hyde_cache (
          query_key TEXT PRIMARY KEY,
          hyde_text TEXT NOT NULL,
          model_id TEXT NOT NULL,
          query_vector_i8 BLOB,
          created_at INTEGER NOT NULL
        );
      `);
    } finally {
      legacyDb.close();
    }
    const migratedCache = new DishCacheDb(legacyCachePath, 60_000);
    try {
      const vec = new Int8Array([10, 20, 30, 40]);
      await migratedCache.setHydeEntry('dish::hyde::cohere.test::khao soi', {
        hydeText: 'Northern Thai coconut curry egg noodle soup',
        canonicalTitle: 'Chiang Mai Khao Soi',
        modelId: 'cohere.test',
        queryVector: vec,
      });
      const loaded = await migratedCache.getHydeEntry('dish::hyde::cohere.test::khao soi');
      expect(loaded?.canonicalTitle).toBe('Chiang Mai Khao Soi');
      expect(loaded?.hydeText).toBe('Northern Thai coconut curry egg noodle soup');
    } finally {
      migratedCache.close();
    }

    // 2. Seed menu DB with >= 5 "Khao Soi" FTS hits in Downtown San Jose and 0 in Morgan Hill
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT 'SAN JOSE',
          postal_code TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, phone TEXT, website_url TEXT, source_type TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, restaurant_id INTEGER NOT NULL,
          raw_name TEXT NOT NULL, canonical_name TEXT NOT NULL, native_name TEXT,
          category TEXT, description TEXT, price_raw TEXT, price_min_cents INTEGER,
          is_addon INTEGER NOT NULL DEFAULT 0, flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags,
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TABLE dish_embeddings (
          dish_id INTEGER PRIMARY KEY, text_hash TEXT NOT NULL,
          vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      const vec = new Int8Array([100, 10, 0, 0]);
      const vecBlob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
      const vecNorm = computeL2NormInt8(vec);

      for (let i = 1; i <= 5; i++) {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 S 1st St', 'SAN JOSE', '95113', ?, -121.886, 'official_site') RETURNING id`,
          )
          .get(`SJ Thai ${i}`, 37.335 + i * 0.001) as { id: number };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, is_addon, source_url)
             VALUES (?, 'Khao Soi', 'Khao Soi', 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags)
           VALUES (?, 'Khao Soi', 'Khao Soi', '', '', '')`,
        ).run(d.id);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, text_hash, vector_i8, l2_norm) VALUES (?, ?, ?, ?)`,
        ).run(d.id, `h-sj-${i}`, vecBlob, vecNorm);
      }

      // Morgan Hill (~19 mi away): 0 FTS matches for "khao soi", rescuable only via HyDE + vector
      const mhRest = db
        .prepare(
          `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
           VALUES ('Morgan Hill Thai', '100 Monterey Rd', 'MORGAN HILL', '95037', 37.1305, -121.6544, 'official_site') RETURNING id`,
        )
        .get() as { id: number };
      const mhDish = db
        .prepare(
          `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, source_url)
           VALUES (?, 'Chiang Mai Curry Noodles', 'Chiang Mai Curry Noodles', 'Northern Thai coconut curry egg noodles', 0, 'https://example.com') RETURNING id`,
        )
        .get(mhRest.id) as { id: number };
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags)
         VALUES (?, 'Chiang Mai Curry Noodles', 'Chiang Mai Curry Noodles', '', 'Northern Thai coconut curry egg noodles', '')`,
      ).run(mhDish.id);
      db.prepare(
        `INSERT INTO dish_embeddings (dish_id, text_hash, vector_i8, l2_norm) VALUES (?, ?, ?, ?)`,
      ).run(mhDish.id, 'h-mh-1', vecBlob, vecNorm);
    } finally {
      db.close();
    }

    cache = new DishCacheDb(':memory:', 60_000);
    let hydeCalls = 0;
    const embedInputs: string[] = [];

    const makeIndex = () =>
      new LocalMenuIndex({
        dbPath,
        minCoverageRestaurants: 3,
        hydeFn: async () => {
          hydeCalls += 1;
          return {
            hydeText: 'Northern Thai coconut curry egg noodles with crispy noodles',
            canonicalTitle: 'Chiang Mai Khao Soi',
            modelId: 'test-haiku',
          };
        },
        embedQueryFn: async (text) => {
          embedInputs.push(text);
          const v = new Int8Array([100, 10, 0, 0]);
          return { vector: v, l2Norm: computeL2NormInt8(v) };
        },
        stageBClassifyFn: async ({ candidates }) => ({
          verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
          modelId: 'test-haiku-stageb',
        }),
      });

    const idx1 = makeIndex();
    let idx2: LocalMenuIndex | null = null;
    try {
      // Dense location (San Jose): >= 5 FTS hits -> needsHyde = false -> embeds raw query only
      const denseRes = await idx1.searchLocalIndex({
        query: 'khao soi',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(denseRes.confirmedRestaurantCount).toBe(5);
      expect(hydeCalls).toBe(0);
      expect(embedInputs).toEqual(['khao soi']);

      // Sparse location (Morgan Hill): 0 FTS hits -> MUST NOT hit dense raw cache; MUST run HyDE
      const sparseRes = await idx1.searchLocalIndex({
        query: 'khao soi',
        lat: 37.1305,
        lng: -121.6544,
        radiusMiles: 5,
        cache,
      });
      expect(hydeCalls).toBe(1);
      expect(sparseRes.hydeCacheHit).toBe(false);
      expect(sparseRes.canonicalTitle).toBe('Chiang Mai Khao Soi');
      expect(embedInputs.length).toBe(2);
      expect(embedInputs[1]).toContain('Northern Thai coconut curry');
      expect(sparseRes.restaurants.map((r) => r.name)).toContain('Morgan Hill Thai');

      // Fresh LocalMenuIndex (empty LRU -> reads SQLite hyde_cache) preserves canonicalTitle
      idx2 = makeIndex();
      const postRestartRes = await idx2.searchLocalIndex({
        query: 'khao soi',
        lat: 37.1305,
        lng: -121.6544,
        radiusMiles: 5,
        cache,
      });
      expect(postRestartRes.hydeCacheHit).toBe(true);
      expect(postRestartRes.canonicalTitle).toBe('Chiang Mai Khao Soi');
      expect(hydeCalls).toBe(1);
      expect(embedInputs.length).toBe(2);
    } finally {
      idx1.close();
      idx2?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P3: rescues omitted Pass 1A strict-AND matches on partial Stage B responses while failing closed on omitted vector noise', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);
    const qVec = new Int8Array([100, 20, 0, 0]);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => null,
      embedQueryFn: async () => ({ vector: qVec, l2Norm: computeL2NormInt8(qVec) }),
      // Simulate partial LLM response: judge ONLY "1. Bún Bò Huế" and omit all other candidates
      // (including strict-AND "Bún Bò Huế Đặc Biệt" AND vector-only "Curry Laksa" / "Phở Gà")
      stageBClassifyFn: async ({ candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        const judged = candidates.find((c) => c.rawName === '1. Bún Bò Huế');
        if (judged) verdicts.set(judged.signatureHash, 'exact');
        return { verdicts, modelId: 'test-haiku-partial' };
      },
    });

    try {
      const res = await index.searchLocalIndex({
        query: 'bún bò huế',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });

      expect(res.stageBUsed).toBe(true);
      // Both judged exact match (Bun Bo Hue An Nam) AND omitted strict-AND match (Pho Ha Noi) survive
      expect(res.restaurants.map((r) => r.name).sort()).toEqual([
        'Bun Bo Hue An Nam',
        'Pho Ha Noi',
      ]);
      expect(res.confirmedRestaurantCount).toBe(2);

      // Vector-only noise (Penang Curry House's Curry Laksa / Phở Gà and Pho Ha Noi's Phở Gà Ta) still fails closed
      const phoHaNoi = res.restaurants.find((r) => r.name === 'Pho Ha Noi')!;
      expect(phoHaNoi.matchTier).toBe('confirmed_menu');
      expect(phoHaNoi.matchedDishes.map((d) => d.name)).toEqual(['Bún Bò Huế Đặc Biệt']);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/Stage B omitted \d+\/\d+ candidates; applying strict-AND rescue/),
      );
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('P4: starts Keep-and-Backfill live discovery at keptTier0Radius after Tier 0 auto-widening', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-p4-radius-'));
    const dbPath = path.join(dir, 'p4-menus.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT 'SAN JOSE',
          postal_code TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, phone TEXT, website_url TEXT, source_type TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT, restaurant_id INTEGER NOT NULL,
          raw_name TEXT NOT NULL, canonical_name TEXT NOT NULL, native_name TEXT,
          category TEXT, description TEXT, price_raw TEXT, price_min_cents INTEGER,
          is_addon INTEGER NOT NULL DEFAULT 0, flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);

      // 3 non-matching downtown San Jose restaurants within 5 mi so isInIndexedCoverage returns true
      for (let i = 1; i <= 3; i++) {
        const r0 = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 S 1st St', 'SAN JOSE', '95113', ?, -121.8863, 'official_site') RETURNING id`,
          )
          .get(`Downtown Pad Thai ${i}`, 37.3382 + i * 0.001) as { id: number };
        const d0 = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, is_addon, source_url)
             VALUES (?, 'Pad Thai', 'Pad Thai', 0, 'https://example.com') RETURNING id`,
          )
          .get(r0.id) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags)
           VALUES (?, 'Pad Thai', 'Pad Thai', '', '', '')`,
        ).run(d0.id);
      }

      // 2 confirmed "Khao Soi" spots ~11.5 mi away (outside 5 mi and 10 mi, inside 15 mi)
      const farSpots = [
        { name: 'Mountain View Khao Soi 1', lat: 37.41, lng: -122.075 },
        { name: 'Mountain View Khao Soi 2', lat: 37.412, lng: -122.078 },
      ];
      for (const s of farSpots) {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '200 Castro St', 'MOUNTAIN VIEW', '94041', ?, ?, 'official_site') RETURNING id`,
          )
          .get(s.name, s.lat, s.lng) as { id: number };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, is_addon, source_url)
             VALUES (?, 'Khao Soi', 'Khao Soi', 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags)
           VALUES (?, 'Khao Soi', 'Khao Soi', '', '', '')`,
        ).run(d.id);
      }
    } finally {
      db.close();
    }

    cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 3,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-haiku-stageb',
      }),
    });

    const discoverRadii: number[] = [];
    const events: SearchSSEEvent[] = [];

    try {
      await runDishSearchStream(
        {
          query: 'khao soi',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          hydrateOptions: { skipNetwork: true },
          expandDishFn: async (q, c, opts) =>
            expandDishQuery(q, c, { ...opts, skipLlm: true }),
          discoverCandidatesFn: async (params) => {
            discoverRadii.push(params.radiusMiles);
            return {
              placesApiCalls: 1,
              candidates: [
                {
                  placeId: 'ChIJ-LIVE-KHAO-SOI',
                  name: 'Live Khao Soi Spot',
                  address: '500 El Camino Real, Mountain View, CA',
                  city: 'Mountain View',
                  lat: 37.39,
                  lng: -122.08,
                  distanceMiles: 11.2,
                  rating: 4.7,
                  ratingCount: 250,
                  priceLevel: '$$',
                  isOpenNow: true,
                  todayHours: '11:00 AM – 9:30 PM',
                  websiteUri: null,
                  googleMapsUri: 'https://maps.google.com',
                  cuisineLabel: 'Thai Restaurant',
                  reviews: [],
                  updatedAt: Date.now(),
                  isDirectDishHit: true,
                },
              ],
            };
          },
          verifyCandidateWaveFn: async ({ candidates, onResult, onProgress }) => {
            for (const c of candidates) {
              onProgress(1, `Checked ${c.name}`);
              onResult({
                placeId: c.placeId,
                name: c.name,
                address: c.address,
                city: c.city,
                lat: c.lat,
                lng: c.lng,
                distanceMiles: c.distanceMiles,
                rating: c.rating,
                ratingCount: c.ratingCount,
                priceLevel: c.priceLevel,
                isOpenNow: c.isOpenNow,
                todayHours: c.todayHours,
                websiteUri: c.websiteUri,
                googleMapsUri: c.googleMapsUri,
                cuisineLabel: c.cuisineLabel,
                evidence: {
                  tier: 'confirmed_menu',
                  matchedItemName: 'Khao Soi',
                  price: '$17.50',
                  snippet: 'Northern Thai curry noodles',
                  sourceUrl: 'https://example.com',
                  sourceLabel: 'Official Menu',
                  sourceType: 'official_menu',
                  modifierMatch: false,
                  verifiedAt: Date.now(),
                  fromCache: false,
                },
              });
            }
          },
        },
      );

      // Live backfill MUST start at keptTier0Radius (15 mi), never regressing back to 5 mi
      expect(discoverRadii).toEqual([15]);

      const widenedIdx = events.findIndex((e) => e.type === 'widened');
      expect(widenedIdx).toBeGreaterThanOrEqual(0);
      const statusAfterWiden = events
        .slice(widenedIdx + 1)
        .filter((e): e is Extract<SearchSSEEvent, { type: 'status' }> => e.type === 'status');
      expect(statusAfterWiden.length).toBeGreaterThan(0);
      for (const s of statusAfterWiden) {
        expect(s.currentRadiusMiles).toBe(15);
      }

      const doneEv = events.find((e) => e.type === 'done');
      expect(doneEv?.type).toBe('done');
      if (doneEv?.type === 'done') {
        expect(doneEv.widened).toBe(true);
        expect(doneEv.requestedRadiusMiles).toBe(5);
        expect(doneEv.effectiveRadiusMiles).toBe(15);
        expect(doneEv.stats.confirmedCount).toBe(3);
      }
    } finally {
      index.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Issue #21: explicit refresh=true ("Check again live") augments full Tier 0 (>=3 confirmed) via Keep-and-Backfill without duplicating or re-hydrating cached Tier 0 rows', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => null,
      embedQueryFn: async () => {
        const vec = new Int8Array([100, 20, 0, 0]);
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        ),
        modelId: 'test-haiku-4.5',
      }),
    });

    // Pre-seed cached place link & fresh Places hydration for Pho Ha Noi
    const initialLocal = await index.searchLocalIndex({
      query: 'spicy noodle broth',
      lat: 37.3382,
      lng: -121.8863,
      radiusMiles: 5,
      cache,
    });
    expect(initialLocal.confirmedRestaurantCount).toBe(3);

    const phoLocal = initialLocal.restaurants.find((r) => r.name === 'Pho Ha Noi')!;
    await cache.setPlaceLink(phoLocal.restaurantId, 'ChIJ-PHO-HA-NOI');
    await cache.upsertPlace({
      placeId: 'ChIJ-PHO-HA-NOI',
      name: 'Pho Ha Noi',
      address: '969 Story Rd, San Jose, CA 95122',
      city: 'San Jose',
      lat: 37.3316,
      lng: -121.8568,
      rating: 4.6,
      ratingCount: 1500,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '9:00 AM – 9:00 PM',
      websiteUri: 'https://phohanoi.example.com',
      googleMapsUri: 'https://maps.google.com/?q=place_id:ChIJ-PHO-HA-NOI',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    });

    // Pre-seed links for the other 2 Tier 0 spots too so hydrator needs 0 network calls
    for (const r of initialLocal.restaurants) {
      if (r.name === 'Pho Ha Noi') continue;
      const pid = `ChIJ-LOCAL-${r.restaurantId}`;
      await cache.setPlaceLink(r.restaurantId, pid);
      await cache.upsertPlace({
        placeId: pid,
        name: r.name,
        address: r.address,
        city: r.city,
        lat: r.lat,
        lng: r.lng,
        rating: 4.5,
        ratingCount: 300,
        priceLevel: '$$',
        isOpenNow: true,
        todayHours: '10:00 AM – 9:00 PM',
        websiteUri: null,
        googleMapsUri: `https://maps.google.com/?q=place_id:${pid}`,
        cuisineLabel: 'Restaurant',
        reviews: [],
        updatedAt: Date.now(),
      });
    }

    let hydratorNetworkCalls = 0;
    const discoverRadii: number[] = [];
    const verifiedLivePlaceIds: string[] = [];
    const events: SearchSSEEvent[] = [];

    try {
      await runDishSearchStream(
        {
          query: 'spicy noodle broth',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          refresh: true,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          hydrateOptions: {
            apiKey: 'test-places-key',
            fetchImpl: async () => {
              hydratorNetworkCalls++;
              return new Response('{}', { status: 500 });
            },
          },
          expandDishFn: async (q, c, opts) =>
            expandDishQuery(q, c, { ...opts, skipLlm: true }),
          discoverCandidatesFn: async (p) => {
            discoverRadii.push(p.radiusMiles);
            return {
              placesApiCalls: 1,
              candidates: [
                // Duplicate of already-emitted Tier 0 place -> must be deduped!
                {
                  placeId: 'ChIJ-PHO-HA-NOI',
                  name: 'Pho Ha Noi',
                  address: '969 Story Rd, San Jose, CA 95122',
                  city: 'San Jose',
                  lat: 37.3316,
                  lng: -121.8568,
                  distanceMiles: 1.7,
                  rating: 4.6,
                  ratingCount: 1500,
                  priceLevel: '$$',
                  isOpenNow: true,
                  todayHours: '9:00 AM – 9:00 PM',
                  websiteUri: null,
                  googleMapsUri: 'https://maps.google.com',
                  cuisineLabel: 'Vietnamese Restaurant',
                  reviews: [],
                  updatedAt: Date.now(),
                  isDirectDishHit: true,
                },
                // Iconic unindexed spot discovered via live wave!
                {
                  placeId: 'ChIJ-DUC-HUONG',
                  name: 'Duc Huong Sandwiches',
                  address: '1020 Story Rd, San Jose, CA 95122',
                  city: 'San Jose',
                  lat: 37.331,
                  lng: -121.855,
                  distanceMiles: 1.8,
                  rating: 4.7,
                  ratingCount: 2800,
                  priceLevel: '$',
                  isOpenNow: true,
                  todayHours: '7:00 AM – 7:00 PM',
                  websiteUri: 'https://duchuongsandwiches.com/',
                  googleMapsUri: 'https://maps.google.com',
                  cuisineLabel: 'Sandwich Shop',
                  reviews: [],
                  updatedAt: Date.now(),
                  isDirectDishHit: true,
                },
              ],
            };
          },
          verifyCandidateWaveFn: async ({ candidates, onResult, onProgress }) => {
            for (const c of candidates) {
              verifiedLivePlaceIds.push(c.placeId);
              onProgress(1, `Checked ${c.name}`);
              onResult({
                placeId: c.placeId,
                name: c.name,
                address: c.address,
                city: c.city,
                lat: c.lat,
                lng: c.lng,
                distanceMiles: c.distanceMiles,
                rating: c.rating,
                ratingCount: c.ratingCount,
                priceLevel: c.priceLevel,
                isOpenNow: c.isOpenNow,
                todayHours: c.todayHours,
                websiteUri: c.websiteUri,
                googleMapsUri: c.googleMapsUri,
                cuisineLabel: c.cuisineLabel,
                evidence: {
                  tier: 'confirmed_menu',
                  matchedItemName: 'Bánh Mì Đặc Biệt',
                  price: '$8.50',
                  snippet: 'House special Vietnamese sandwich',
                  sourceUrl: 'https://duchuongsandwiches.com/',
                  sourceLabel: 'Live Web Grounding',
                  sourceType: 'web_grounding',
                  modifierMatch: false,
                  verifiedAt: Date.now(),
                  fromCache: false,
                },
              });
            }
          },
        },
      );

      // Zero redundant Place Details calls for already-cached Tier 0 spots
      expect(hydratorNetworkCalls).toBe(0);
      // Exactly 1 live wave at requested 5 mi (no wasteful auto-widening since Tier 0 already had >=3)
      expect(discoverRadii).toEqual([5]);
      // Only the unindexed spot is verified; Tier 0 duplicate ChIJ-PHO-HA-NOI is skipped
      expect(verifiedLivePlaceIds).toEqual(['ChIJ-DUC-HUONG']);

      const emittedIds = events
        .filter((e): e is Extract<SearchSSEEvent, { type: 'restaurant' }> => e.type === 'restaurant')
        .map((e) => e.restaurant.placeId);
      expect(new Set(emittedIds).size).toBe(4);
      expect(emittedIds).toContain('ChIJ-PHO-HA-NOI');
      expect(emittedIds).toContain('ChIJ-DUC-HUONG');

      const refreshStatus = events.find(
        (e) => e.type === 'status' && e.message.includes('checking live web & reviews for more'),
      );
      expect(refreshStatus).toBeDefined();

      const doneEv = events.find((e) => e.type === 'done');
      expect(doneEv?.type).toBe('done');
      if (doneEv?.type === 'done') {
        expect(doneEv.widened).toBe(false);
        expect(doneEv.effectiveRadiusMiles).toBe(5);
        expect(doneEv.stats.confirmedCount).toBe(4);
        expect(doneEv.stats.searchSource).toBe('live_pipeline');
      }
    } finally {
      index.close();
      fixture.cleanup();
    }
  });
});

describe('Issue #20: non-food query rejection, echo-hallucination guard, and uncited grounding downgrade', () => {
  let cache: DishCacheDb | null = null;

  afterEach(() => {
    cache?.close();
    cache = null;
  });

  it('AC #1 & #5: expandDishQuery rejects clear non-food objects and gibberish while preserving forceLiteral override', async () => {
    cache = new DishCacheDb(':memory:', 60_000);

    for (const q of [
      'pencil',
      'screwdriver',
      'asdfgh',
      'asdfghjkl',
      '12345',
      '!!!',
      'a',
      'aaaaa',
      'laptop charger',
      'hammer and wrench',
    ]) {
      expect(isDeterministicNonFoodQuery(q), `Expected "${q}" to be rejected`).toBe(true);

      const res = await expandDishQuery(q, cache, { skipLlm: true });
      expect(res.expansion.queryType).toBe('non_food');
      expect(res.expansion.variants).toEqual([]);
      expect(res.expansion.relatedCousins).toEqual([]);
      expect(res.expansion.searchQueries).toEqual([]);
      expect(res.expansion.rejectionReason).toBeTruthy();
      expect(res.usedBedrock).toBe(false);
    }

    // Explicit forceLiteral bypasses non-food classification
    const literalRes = await expandDishQuery('pencil', cache, {
      skipLlm: true,
      forceLiteral: true,
    });
    expect(literalRes.expansion.queryType).toBe('dish');
    expect(literalRes.expansion.variants.length).toBeGreaterThan(0);

    // Stage 1 LLM prompt exposes non_food escape hatch when !forceLiteral, and omits it when forceLiteral
    const normalPrompt = buildExpansionPrompt('quantum physics');
    expect(normalPrompt.userPrompt).toContain('"non_food"');
    expect(normalPrompt.userPrompt).toContain('Pencil Asparagus');
    const literalPrompt = buildExpansionPrompt('pencil', { forceLiteral: true });
    expect(literalPrompt.userPrompt).not.toContain('"non_food"');
  });

  it('AC #2: zero false positives on legitimate obscure, misspelled, multilingual, and compound food queries', async () => {
    cache = new DishCacheDb(':memory:', 60_000);

    const legitimateQueries = [
      'sup cua',
      'súp cua',
      'khao soi',
      'xlb',
      'bánh cuốn',
      'spicy noodle soup',
      'pho',
      'phở',
      'borscht',
      'luosifen',
      'xiao long boa',
      'kao soy',
      '小笼包',
      '螺蛳粉',
      'zanzibari urojo mix',
      'pencil asparagus',
      'screwdriver cocktail',
      'mỳ',
      'kbbq',
      'bbqs',
      'jbbq',
      'kbbq open late',
      'xlbs',
      "xlb's",
      'blts',
      'pbjs',
      'szchwn',
      'tbbq',
      'shrmp',
      'sndwch',
      'mac and cheese',
      'Vietnamese',
      'Burmese',
    ];

    for (const q of legitimateQueries) {
      expect(
        isDeterministicNonFoodQuery(q),
        `Legitimate food query "${q}" must NOT be rejected as non_food`,
      ).toBe(false);

      const res = await expandDishQuery(q, cache, { skipLlm: true });
      expect(
        res.expansion.queryType,
        `expandDishQuery("${q}") must NOT return non_food`,
      ).not.toBe('non_food');
    }
  });

  it('AC #1 & #5: runDishSearchStream exits immediately with 0 widening and 0 external/index calls for deterministic non-food queries (inside and outside coverage)', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);

    let hydeCalls = 0;
    let embedCalls = 0;
    let stageBCalls = 0;
    let placesCalls = 0;
    let verifyCalls = 0;

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => {
        hydeCalls += 1;
        return null;
      },
      embedQueryFn: async () => {
        embedCalls += 1;
        return null;
      },
      stageBClassifyFn: async () => {
        stageBCalls += 1;
        return null;
      },
    });

    try {
      for (const localIndexArg of [index, null] as const) {
        for (const q of ['pencil', 'asdfgh']) {
          const events: SearchSSEEvent[] = [];
          await runDishSearchStream(
            {
              query: q,
              lat: 37.3382,
              lng: -121.8863,
              radiusMiles: 5,
              offset: 0,
              refresh: false,
              forceMock: false,
            },
            cache,
            (ev) => events.push(ev),
            () => false,
            undefined,
            {
              localIndex: localIndexArg,
              discoverCandidatesFn: async () => {
                placesCalls += 1;
                return { candidates: [], placesApiCalls: 1 };
              },
              verifyCandidateWaveFn: async () => {
                verifyCalls += 1;
                return [];
              },
            },
          );

          const expEv = events.find((e) => e.type === 'expansion');
          expect(expEv?.type).toBe('expansion');
          if (expEv?.type === 'expansion') {
            expect(expEv.expansion.queryType).toBe('non_food');
            expect(expEv.expansion.rejectionReason).toBeTruthy();
          }

          const doneEv = events.find((e) => e.type === 'done');
          expect(doneEv?.type).toBe('done');
          if (doneEv?.type === 'done') {
            expect(doneEv.widened).toBe(false);
            expect(doneEv.effectiveRadiusMiles).toBe(5);
            expect(doneEv.requestedRadiusMiles).toBe(5);
          }

          expect(events.filter((e) => e.type === 'widened')).toHaveLength(0);
          expect(events.filter((e) => e.type === 'restaurant')).toHaveLength(0);
        }
      }

      expect(hydeCalls).toBe(0);
      expect(embedCalls).toBe(0);
      expect(stageBCalls).toBe(0);
      expect(placesCalls).toBe(0);
      expect(verifyCalls).toBe(0);
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('AC #1 & #5: Tier 0 HyDE isNonFood breaks on first radius step with 0 embed/Stage B/Places/grounding calls and caches sentinel cleanly', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);

    let hydeCalls = 0;
    let embedCalls = 0;
    let stageBCalls = 0;
    let placesCalls = 0;
    let verifyCalls = 0;

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => {
        hydeCalls += 1;
        return {
          hydeText: '',
          canonicalTitle: null,
          modelId: 'test-haiku-4.5',
          isNonFood: true,
        };
      },
      embedQueryFn: async () => {
        embedCalls += 1;
        const vec = new Int8Array([100, 0, 0, 0]);
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async () => {
        stageBCalls += 1;
        return null;
      },
    });

    try {
      // First run: HyDE returns isNonFood: true -> breaks at 5 mi, zero widening/embed/Stage B/live fallthrough
      const firstEvents: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'quantum physics',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          offset: 0,
          refresh: false,
          forceMock: false,
        },
        cache,
        (ev) => firstEvents.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          discoverCandidatesFn: async () => {
            placesCalls += 1;
            return { candidates: [], placesApiCalls: 1 };
          },
          verifyCandidateWaveFn: async () => {
            verifyCalls += 1;
            return [];
          },
        },
      );

      expect(hydeCalls).toBe(1);
      expect(embedCalls).toBe(0);
      expect(stageBCalls).toBe(0);
      expect(placesCalls).toBe(0);
      expect(verifyCalls).toBe(0);
      expect(firstEvents.filter((e) => e.type === 'widened')).toHaveLength(0);
      expect(firstEvents.filter((e) => e.type === 'restaurant')).toHaveLength(0);

      const firstExp = firstEvents.find((e) => e.type === 'expansion');
      expect(firstExp?.type === 'expansion' && firstExp.expansion.queryType).toBe('non_food');
      const firstDone = firstEvents.find((e) => e.type === 'done');
      expect(firstDone?.type === 'done' && firstDone.widened).toBe(false);

      // Second run: hits cached NON_FOOD_HYDE_SENTINEL without calling hydeFn again
      const secondEvents: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'quantum physics',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 5,
          offset: 0,
          refresh: false,
          forceMock: false,
        },
        cache,
        (ev) => secondEvents.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          discoverCandidatesFn: async () => {
            placesCalls += 1;
            return { candidates: [], placesApiCalls: 1 };
          },
          verifyCandidateWaveFn: async () => {
            verifyCalls += 1;
            return [];
          },
        },
      );

      expect(hydeCalls).toBe(1);
      expect(embedCalls).toBe(0);
      expect(placesCalls).toBe(0);
      const secondDone = secondEvents.find((e) => e.type === 'done');
      expect(secondDone?.type).toBe('done');
      if (secondDone?.type === 'done') {
        expect(secondDone.stats.hydeCacheHit).toBe(true);
        expect(secondDone.widened).toBe(false);
      }
    } finally {
      index.close();
      fixture.cleanup();
    }
  });

  it('AC #1 & #5: literal:true / selectedDishes bypass does not poison NON_FOOD_HYDE_SENTINEL and cold-LRU instance hits persisted SQLite sentinel', async () => {
    const fixture = createFixtureMenuIndexDb();
    cache = new DishCacheDb(':memory:', 60_000);

    let hydeCalls = 0;
    let embedCalls = 0;

    const index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 3,
      hydeFn: async () => {
        hydeCalls += 1;
        return {
          hydeText: '',
          canonicalTitle: null,
          modelId: 'test-haiku-4.5',
          isNonFood: true,
        };
      },
      embedQueryFn: async () => {
        embedCalls += 1;
        const vec = new Int8Array([100, 0, 0, 0]);
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async () => null,
    });

    let freshIndex: LocalMenuIndex | null = null;
    try {
      // 1. Normal search caches NON_FOOD_HYDE_SENTINEL in both LRU and SQLite
      const normalFirst = await index.searchLocalIndex({
        query: 'quantum physics',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(normalFirst.isNonFood).toBe(true);
      expect(hydeCalls).toBe(1);
      expect(embedCalls).toBe(0);

      // 2. Explicit literal:true search bypasses sentinel (separate cacheKey namespace + skips overwrite on isNonFood)
      const literalRun = await index.searchLocalIndex({
        query: 'quantum physics',
        literal: true,
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(literalRun.isNonFood).toBeUndefined();
      expect(embedCalls).toBe(1);

      // 3. Explicit selected dishes bypass also must not overwrite the cached normal-mode sentinel
      const selectedRun = await index.searchLocalIndex({
        query: 'quantum physics',
        dishes: ['quantum physics'],
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(selectedRun.isNonFood).toBeUndefined();
      expect(embedCalls).toBe(2);

      // 4. Subsequent normal search on the same instance still hits the LRU sentinel with 0 new calls
      const hydeBeforeLru = hydeCalls;
      const embedBeforeLru = embedCalls;
      const normalAfterLiteral = await index.searchLocalIndex({
        query: 'quantum physics',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(normalAfterLiteral.isNonFood).toBe(true);
      expect(normalAfterLiteral.hydeCacheHit).toBe(true);
      expect(hydeCalls).toBe(hydeBeforeLru);
      expect(embedCalls).toBe(embedBeforeLru);

      // 5. Fresh LocalMenuIndex (cold LRU, warm SQLite hyde_cache) hits persisted SQLite sentinel with 0 calls
      let freshHydeCalls = 0;
      let freshEmbedCalls = 0;
      freshIndex = new LocalMenuIndex({
        dbPath: fixture.dbPath,
        minCoverageRestaurants: 3,
        hydeFn: async () => {
          freshHydeCalls += 1;
          return null;
        },
        embedQueryFn: async () => {
          freshEmbedCalls += 1;
          return null;
        },
        stageBClassifyFn: async () => null,
      });

      const sqliteHit = await freshIndex.searchLocalIndex({
        query: 'quantum physics',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(sqliteHit.isNonFood).toBe(true);
      expect(sqliteHit.hydeCacheHit).toBe(true);
      expect(freshHydeCalls).toBe(0);
      expect(freshEmbedCalls).toBe(0);
    } finally {
      freshIndex?.close();
      index.close();
      fixture.cleanup();
    }
  });

  it('AC #1 & #5: Stage 1 LLM non_food expansion terminates immediately outside indexed coverage with 0 Places/grounding calls', async () => {
    cache = new DishCacheDb(':memory:', 60_000);

    let placesCalls = 0;
    let verifyCalls = 0;
    const events: SearchSSEEvent[] = [];

    await runDishSearchStream(
      {
        query: 'tax return',
        lat: 37.7749,
        lng: -122.4194,
        radiusMiles: 5,
        offset: 0,
        refresh: false,
        forceMock: false,
      },
      cache,
      (ev) => events.push(ev),
      () => false,
      undefined,
      {
        localIndex: null,
        expandDishFn: async (q) => ({
          expansion: buildNonFoodExpansion(q),
          usedBedrock: true,
          fromCache: false,
        }),
        discoverCandidatesFn: async () => {
          placesCalls += 1;
          return { candidates: [], placesApiCalls: 1 };
        },
        verifyCandidateWaveFn: async () => {
          verifyCalls += 1;
          return [];
        },
      },
    );

    expect(placesCalls).toBe(0);
    expect(verifyCalls).toBe(0);
    expect(events.filter((e) => e.type === 'widened')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'restaurant')).toHaveLength(0);

    const expEv = events.find((e) => e.type === 'expansion');
    expect(expEv?.type === 'expansion' && expEv.expansion.queryType).toBe('non_food');
    const doneEv = events.find((e) => e.type === 'done');
    expect(doneEv?.type === 'done' && doneEv.widened).toBe(false);
  });

  it('AC #3 & #5: classifyGroundedDishMatch rejects matchedItemName echo hallucinations when snippet is unrelated or empty', () => {
    // Exact Issue #20 reproduction
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Pencil',
        snippet: 'Kids Pancakes $12.00 • 96% (29)',
        variants: ['Pencil', 'Pencil Asparagus', 'Pencil Thin Asparagus'],
        relatedCousins: [],
      }),
    ).toBe('cuisine_only');

    // Echoed real dish name with unrelated menu snippet
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        snippet: 'Kids Pancakes $12.00 • 96% (29)',
        variants: ['súp cua', 'crab soup'],
        relatedCousins: [],
      }),
    ).toBe('cuisine_only');

    // Echoed matchedItemName with empty or null snippet
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        snippet: null,
        variants: ['súp cua', 'crab soup'],
        relatedCousins: [],
      }),
    ).toBe('cuisine_only');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'mentioned',
        matchedItemName: 'Súp Cua',
        snippet: '   ',
        variants: ['súp cua', 'crab soup'],
        relatedCousins: [],
      }),
    ).toBe('cuisine_only');

    // Mentioned and similar_dish rejected when snippet names an unrelated item
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'mentioned',
        matchedItemName: 'Súp Cua',
        snippet: 'Great pho and spring rolls here!',
        variants: ['súp cua', 'crab soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'similar_dish',
        matchedItemName: 'Crab and Corn Soup',
        snippet: 'Garlic Noodles $14.95',
        variants: ['súp cua', 'crab soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');

    // Genuine snippet-corroborated matches continue to pass
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Cua Măng Tây',
        snippet: 'A14. Súp Cua Măng Tây (Crab & Asparagus Soup) $12.95',
        variants: ['súp cua', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('confirmed_menu');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'mentioned',
        matchedItemName: 'Súp Cua',
        snippet: 'Their súp cua is rich and full of crab meat.',
        variants: ['súp cua', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('mentioned');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'similar_dish',
        matchedItemName: 'Crab and Corn Soup',
        snippet: 'Cantonese crab meat & sweet corn soup $14.50',
        variants: ['súp cua', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('similar_dish');
  });

  it('AC #4 & #5: finalizeGroundedEvidence downgrades uncited confirmed_menu to cuisine_only and preserves cited confirmed_menu', () => {
    // Uncited confirmed_menu (no matching citations, hallucinated URL) -> downgraded to cuisine_only with nulled fields
    const uncited = finalizeGroundedEvidence({
      item: {
        placeId: 'place-1',
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        price: '$12.95',
        snippet: 'Súp Cua Măng Tây $12.95',
        sourceUrl: 'https://invented.example.com/fake-menu',
        sourceLabel: 'Official Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
      candidateName: 'Oc Lau Nuong Restaurant',
      variants: ['súp cua', 'crab asparagus soup'],
      relatedCousins: [],
      citations: [],
    });

    expect(uncited.tier).toBe('cuisine_only');
    expect(uncited.matchedItemName).toBeNull();
    expect(uncited.price).toBeNull();
    expect(uncited.snippet).toBeNull();
    expect(uncited.sourceUrl).toBeNull();
    expect(uncited.sourceLabel).toBeNull();
    expect(uncited.sourceType).toBe('none');
    expect(uncited.modifierMatch).toBe(false);

    // Direct verified citation URL -> preserved as confirmed_menu
    const directCited = finalizeGroundedEvidence({
      item: {
        placeId: 'place-1',
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        price: '$12.95',
        snippet: 'Súp Cua Măng Tây $12.95',
        sourceUrl: 'https://yelp.com/biz/oc-lau-nuong-san-jose',
        sourceLabel: 'Yelp Menu',
        sourceType: 'delivery_menu',
        modifierMatch: false,
      },
      candidateName: 'Oc Lau Nuong Restaurant',
      variants: ['súp cua', 'crab asparagus soup'],
      relatedCousins: [],
      citations: [
        {
          url: 'https://yelp.com/biz/oc-lau-nuong-san-jose',
          title: 'Oc Lau Nuong San Jose',
        },
      ],
    });

    expect(directCited.tier).toBe('confirmed_menu');
    expect(directCited.sourceUrl).toBe('https://yelp.com/biz/oc-lau-nuong-san-jose');
    expect(directCited.sourceLabel).toBe('Yelp Menu');

    // Citation matched via findMatchingCitation fallback -> preserved as confirmed_menu
    const fallbackCited = finalizeGroundedEvidence({
      item: {
        placeId: 'place-1',
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        price: '$12.95',
        snippet: 'Súp Cua Măng Tây $12.95',
        sourceUrl: null,
        sourceLabel: null,
        sourceType: 'official_menu',
        modifierMatch: false,
      },
      candidateName: 'Oc Lau Nuong Restaurant',
      variants: ['súp cua', 'crab asparagus soup'],
      relatedCousins: [],
      citations: [
        {
          url: 'https://yelp.com/biz/oc-lau-nuong-san-jose',
          title: 'Oc Lau Nuong San Jose',
        },
      ],
    });

    expect(fallbackCited.tier).toBe('confirmed_menu');
    expect(fallbackCited.sourceUrl).toBe('https://yelp.com/biz/oc-lau-nuong-san-jose');
    expect(fallbackCited.sourceLabel).toBe('Oc Lau Nuong San Jose');

    // Whitespace-only citation URL must NOT bypass uncited confirmed_menu downgrade
    const blankCitationUrl = finalizeGroundedEvidence({
      item: {
        placeId: 'place-1',
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        price: '$12.95',
        snippet: 'Súp Cua Măng Tây $12.95',
        sourceUrl: null,
        sourceLabel: null,
        sourceType: 'official_menu',
        modifierMatch: false,
      },
      candidateName: 'Oc Lau Nuong Restaurant',
      variants: ['súp cua', 'crab asparagus soup'],
      relatedCousins: [],
      citations: [{ url: '   ', title: 'Oc Lau Nuong San Jose' }],
    });
    expect(blankCitationUrl.tier).toBe('cuisine_only');
    expect(blankCitationUrl.sourceUrl).toBeNull();

    // Citation URL with surrounding whitespace still matches and emits trimmed URL
    const paddedCitationUrl = finalizeGroundedEvidence({
      item: {
        placeId: 'place-1',
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        price: '$12.95',
        snippet: 'Súp Cua Măng Tây $12.95',
        sourceUrl: 'https://yelp.com/biz/oc-lau-nuong-san-jose',
        sourceLabel: 'Yelp Menu',
        sourceType: 'delivery_menu',
        modifierMatch: false,
      },
      candidateName: 'Oc Lau Nuong Restaurant',
      variants: ['súp cua', 'crab asparagus soup'],
      relatedCousins: [],
      citations: [
        {
          url: '  https://yelp.com/biz/oc-lau-nuong-san-jose  ',
          title: 'Oc Lau Nuong San Jose',
        },
      ],
    });
    expect(paddedCitationUrl.tier).toBe('confirmed_menu');
    expect(paddedCitationUrl.sourceUrl).toBe('https://yelp.com/biz/oc-lau-nuong-san-jose');
  });

  it('AC #4 & #5: verifyCandidateWave defense-in-depth never emits uncited confirmed_menu with googleMapsUri / Web Verification', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    const emitted: VerifiedRestaurant[] = [];

    const candidate: CandidatePlace = {
      placeId: 'place-uncited-test',
      name: 'Sunny Diner',
      address: '100 Main St, San Jose, CA 95113',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 0.4,
      rating: 4.5,
      ratingCount: 200,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '8:00 AM – 8:00 PM',
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?q=place_id:place-uncited-test',
      cuisineLabel: 'American Diner',
      reviews: [],
      updatedAt: Date.now(),
      isDirectDishHit: false,
    };

    const expansion = {
      rawQuery: 'sup cua',
      queryType: 'dish' as const,
      canonicalName: 'Súp Cua',
      variants: ['súp cua', 'sup cua', 'crab asparagus soup'],
      suggestedDishes: [],
      modifiers: [],
      inferredCuisine: 'Vietnamese',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['Súp Cua restaurant'],
    };

    await verifyCandidateWave({
      candidates: [candidate],
      expansion,
      cache,
      refresh: true,
      counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
      onResult: (r) => emitted.push(r),
      onProgress: () => {},
      verifyGroundingBatchFn: async () => ({
        matches: new Map([
          [
            candidate.placeId,
            {
              placeId: candidate.placeId,
              tier: 'confirmed_menu',
              matchedItemName: 'Súp Cua',
              price: '$12.95',
              snippet: 'Súp Cua Măng Tây $12.95',
              sourceUrl: null,
              sourceLabel: 'Web Verification',
              sourceType: 'official_menu',
              modifierMatch: false,
            },
          ],
        ]),
        respondedPlaceIds: new Set([candidate.placeId]),
        succeeded: true,
      }),
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0].evidence.tier).toBe('cuisine_only');
    expect(emitted[0].evidence.sourceUrl).toBeNull();
    expect(emitted[0].evidence.sourceLabel).toBeNull();
  });
});


