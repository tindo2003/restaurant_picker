import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { compareRestaurants } from '../../shared/sortRestaurants.js';
import type { SearchSSEEvent, VerifiedRestaurant } from '../../shared/types.js';
import { buildDishKey, DishCacheDb } from './db/cache.js';
import { expandDishQuery, expandMultipleDishes } from './services/dishExpander.js';
import {
  classifyGroundedDishMatch,
  findMatchingCitation,
  findVariantInText,
} from './services/dishMatcher.js';
import {
  computeL2NormInt8,
  LocalMenuIndex,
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
      expect(hydeCalls).toBe(1);
      expect(embedCalls).toBe(1);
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

      // Second identical query hits LRU/SQLite HyDE cache -> 0 new HyDE or embed calls!
      const second = await index.searchLocalIndex({
        query: 'comforting rainy day broth',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(second.hydeCacheHit).toBe(true);
      expect(hydeCalls).toBe(1);
      expect(embedCalls).toBe(1);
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
    });

    let placesSearchCalls = 0;
    const mockFetch: HydratorFetchFn = async (url) => {
      if (url.includes('places:searchText')) {
        placesSearchCalls++;
        return new Response(
          JSON.stringify({
            places: [
              {
                id: `gplace-${placesSearchCalls}`,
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
              },
            ],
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
      // Transient 503 must NOT store a negative sentinel
      const errRes = await hydrateLocalRestaurants(target, cache, {
        apiKey: 'test-places-key',
        fetchImpl: transientErrorFetch,
      });
      expect(errRes.placesApiCalls).toBe(1);
      expect(await cache.getPlaceLink(target[0].restaurantId)).toBeNull();

      // Genuine 200 with no matching places caches UNMATCHED_PLACE_LINK_SENTINEL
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
      expect(miss1.placesApiCalls).toBe(1);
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
      expect(miss3.placesApiCalls).toBe(1);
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
    });

    try {
      const res = await idx.searchLocalIndex({
        query: 'bun dau mam tom',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 8,
        cache,
      });
      expect(res.restaurants.length).toBeGreaterThanOrEqual(2);
      expect(res.restaurants[0].name).toBe('Buon Me Cafe');
      expect(res.restaurants[0].matchedDishes[0].name).toBe('Bún Đậu Mắm Tôm');
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tightens exact-dish matching (súp cua), deduplicates same-name dishes, and omits boilerplate snippets', async () => {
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

      // True súp cua spot + unrelated noodle soup on same menu + duplicate raw_name with different canonical_name
      addSpot('DiLac Cuisine', [
        { raw: 'Súp Măng Cua Chay', canon: 'Crab & Bamboo Shoots Soup', vec: [100, 10, 0, 0] },
        { raw: 'Súp Măng Cua Chay', canon: 'Vegetarian Crab Soup', vec: [99, 10, 0, 0] },
        { raw: 'Mì Tôm Cua', canon: 'Shrimp & Crab Noodle Soup', vec: [95, 20, 0, 0] },
      ]);
      // Spelled "Soup" instead of "Súp" (matched via curated variant)
      addSpot('Cha Ca Long Phung', [
        { raw: 'Soup Măng Cua – Crab Meat w/ Asparagus Soup', canon: 'Crab Meat with Asparagus Soup', vec: [98, 12, 0, 0] },
      ]);
      addSpot('Long Phung Restaurant', [
        { raw: 'Soup Măng Cua – Crab Meat w/ Asparagus Soup', canon: 'Crab Meat with Asparagus Soup', vec: [96, 15, 0, 0] },
      ]);
      // Noodle soup + short-token prefix noise that should NOT show up for "súp cua"
      addSpot('Bun Bo Hue Song Huong', [
        { raw: 'Bún Riêu Cua Đồng', canon: 'Crab Vermicelli Soup', vec: [97, 14, 0, 0] },
        { raw: 'Bún Riêu Cua Đồng', canon: 'Savory crab cake tomato noodle soup', vec: [96, 14, 0, 0] },
      ]);
      addSpot('La Bodega', [
        { raw: 'Tarta de Queso de Cuatro Quesos', canon: 'Four Cheese Tart', vec: [20, 90, 0, 0] },
      ]);
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const qVec = new Int8Array([100, 10, 0, 0]);
    const idx = new LocalMenuIndex({
      dbPath,
      embedQueryFn: async () => ({
        vector: qVec,
        l2Norm: computeL2NormInt8(qVec),
      }),
      hydeFn: async () => null,
    });

    try {
      const res = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });

      const names = res.restaurants.map((r) => r.name);
      expect(names).toContain('DiLac Cuisine');
      expect(names).toContain('Cha Ca Long Phung');
      expect(names).toContain('Long Phung Restaurant');
      // Noodle soups & prefix noise excluded
      expect(names).not.toContain('Bun Bo Hue Song Huong');
      expect(names).not.toContain('La Bodega');

      // DiLac should have only 1 deduplicated Súp Măng Cua Chay (no duplicate, no Mì Tôm Cua)
      const dilac = res.restaurants.find((r) => r.name === 'DiLac Cuisine')!;
      expect(dilac.matchedDishes.map((d) => d.name)).toEqual(['Súp Măng Cua Chay']);

      // Hydrated evidence omits boilerplate snippet when description is null
      const hydrated = await hydrateLocalRestaurants(res.restaurants, cache, {
        skipNetwork: true,
      });
      expect(hydrated.restaurants[0].evidence.snippet).toBeNull();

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
      expect(songHuong.matchedDishes.length).toBe(1);
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requests businessStatus, filters out CLOSED_PERMANENTLY spots, caches closure to avoid repeat API calls, and prunes closed IDs from chips', async () => {
    const fixture = createFixtureMenuIndexDb();
    let nowMs = Date.now();
    cache = new DishCacheDb(':memory:', 60_000, 60_000, 60_000, () => nowMs);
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
    });

    try {
      const localRes = await index.searchLocalIndex({
        query: 'something warm and brothy',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 5,
        cache,
      });
      expect(localRes.restaurants.length).toBe(3);

      const seenFieldMasks: string[] = [];
      let apiCalls = 0;

      const mockFetch: HydratorFetchFn = async (url, init) => {
        apiCalls++;
        const headers = new Headers(init?.headers);
        seenFieldMasks.push(headers.get('X-Goog-FieldMask') ?? '');

        if (url.includes('places:searchText')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            textQuery?: string;
          };
          const q = (body.textQuery ?? '').toLowerCase();
          if (q.includes('pho ha noi')) {
            return new Response(
              JSON.stringify({
                places: [
                  {
                    id: 'gplace-closed-pho',
                    displayName: { text: 'Pho Ha Noi' },
                    formattedAddress: '969 Story Rd, San Jose, CA 95122',
                    location: { latitude: 37.3316, longitude: -121.8568 },
                    businessStatus: 'CLOSED_PERMANENTLY',
                    rating: 4.5,
                    userRatingCount: 500,
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (q.includes('an nam')) {
            return new Response(
              JSON.stringify({
                places: [
                  {
                    id: 'gplace-open-annam',
                    displayName: { text: 'Bun Bo Hue An Nam' },
                    formattedAddress: '740 Story Rd, San Jose, CA 95122',
                    location: { latitude: 37.3324, longitude: -121.8581 },
                    businessStatus: 'OPERATIONAL',
                    rating: 4.4,
                    userRatingCount: 800,
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              places: [
                {
                  id: 'gplace-open-penang',
                  displayName: { text: 'Penang Curry House' },
                  formattedAddress: '300 S 2nd St, San Jose, CA 95113',
                  location: { latitude: 37.3335, longitude: -121.8861 },
                  businessStatus: 'OPERATIONAL',
                  rating: 4.3,
                  userRatingCount: 400,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      };

      const h1 = await hydrateLocalRestaurants(localRes.restaurants, cache, {
        apiKey: 'test-places-key',
        fetchImpl: mockFetch,
      });

      // FieldMask must request places.businessStatus
      expect(seenFieldMasks.some((m) => m.includes('places.businessStatus'))).toBe(true);
      // Permanently closed Pho Ha Noi must be filtered out
      expect(h1.closedFilteredCount).toBe(1);
      expect(h1.restaurants.map((r) => r.name)).not.toContain('Pho Ha Noi');
      expect(h1.restaurants.length).toBe(2);

      // Persisted closed link sentinel in restaurant_place_links + businessStatus in places_cache
      const phoLocal = localRes.restaurants.find((r) => r.name === 'Pho Ha Noi')!;
      const closedLink = await cache.getPlaceLink(phoLocal.restaurantId);
      expect(closedLink).not.toBeNull();
      expect(isClosedPermanentlyLink(closedLink!.googlePlaceId)).toBe(true);
      const cachedClosedPlace = await cache.getPlace('gplace-closed-pho', true);
      expect(cachedClosedPlace?.businessStatus).toBe('CLOSED_PERMANENTLY');

      // Remapped chips must exclude the closed restaurant and update restaurantCount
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

      // Advance clock past placesHydrationTtlMs (6h) -> Pho Ha Noi MUST NOT be re-hydrated (0 calls for closed spot)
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

      // Also verify Place Details reporting CLOSED_PERMANENTLY on an already-linked restaurant filters & persists it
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
      // Indexed counties return true across tight & wide radii
      expect(index.isInIndexedCoverage(37.3382, -121.8863, 1)).toBe(true); // San Jose (SCC)
      expect(index.isInIndexedCoverage(37.3382, -121.8863, 15)).toBe(true);
      expect(index.isInIndexedCoverage(37.762, -122.421, 1)).toBe(true); // SF Mission
      expect(index.isInIndexedCoverage(37.762, -122.421, 15)).toBe(true);

      // Unindexed gaps INSIDE the union bounding box (San Mateo, Burlingame, Redwood City, Oakland)
      // must return FALSE even when user sets a wide 15-mile search radius!
      expect(index.isInIndexedCoverage(37.563, -122.3255, 5)).toBe(false); // San Mateo
      expect(index.isInIndexedCoverage(37.563, -122.3255, 15)).toBe(false); // San Mateo @ 15 mi
      expect(index.isInIndexedCoverage(37.5841, -122.3661, 15)).toBe(false); // Burlingame @ 15 mi
      expect(index.isInIndexedCoverage(37.4852, -122.2364, 15)).toBe(false); // Redwood City @ 15 mi
      expect(index.isInIndexedCoverage(37.8044, -122.2712, 15)).toBe(false); // Oakland @ 15 mi
    } finally {
      index.close();
      fixture.cleanup();
    }
  });
});

