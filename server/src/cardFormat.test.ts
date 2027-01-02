import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  areSamePhysicalVenue,
  cleanCardText,
  cleanDishTitle,
  cleanDishTitleAndPrice,
  cleanProofSnippet,
  deduplicateRestaurants,
  extractTrailingPriceFromTitle,
  formatDishPrice,
  inferPriceLevelFromPrices,
  normalizeDishKey,
  reconcilePriceLevelWithShownPrices,
  sanitizeDishPrice,
} from '../../shared/cardFormat.js';
import type {
  GroundedDishChip,
  VerifiedRestaurant,
} from '../../shared/types.js';
import { DishCacheDb } from './db/cache.js';
import {
  LocalMenuIndex,
  type LocalMatchedRestaurant,
} from './services/localMenuIndex.js';
import { decodeHtmlBuffer } from './services/menuFetcher.js';
import {
  hydrateLocalRestaurants,
  remapGroundedChipPlaceIds,
  UNMATCHED_PLACE_LINK_SENTINEL,
} from './services/placesHydrator.js';
import { runDishSearchStream } from './services/searchEngine.js';

function makeVerifiedRestaurant(
  overrides: Partial<VerifiedRestaurant> = {},
): VerifiedRestaurant {
  return {
    placeId: 'ChIJ-default',
    name: 'Pho Kim Long',
    address: '2082 N Capitol Ave, San Jose, CA 95132',
    city: 'San Jose',
    lat: 37.4091,
    lng: -121.8698,
    distanceMiles: 1.2,
    rating: 4.5,
    ratingCount: 320,
    priceLevel: '$$',
    isOpenNow: true,
    todayHours: '10:00 AM – 9:00 PM',
    websiteUri: 'https://phokimlong.example.com',
    googleMapsUri: 'https://maps.google.com/?cid=123',
    cuisineLabel: 'Vietnamese Restaurant',
    evidence: {
      tier: 'confirmed_menu',
      matchedItemName: 'Bún Bò Huế',
      price: '$15.95',
      snippet: 'Spicy Hue beef noodle soup',
      sourceUrl: 'https://phokimlong.example.com/menu',
      sourceLabel: 'Menu Index',
      sourceType: 'official_menu',
      modifierMatch: false,
      verifiedAt: Date.now(),
      fromCache: true,
    },
    ...overrides,
  };
}

describe('Issue 5 — cleanCardText (HTML entities, mojibake, ligatures, control chars)', () => {
  it('decodes single and double-encoded HTML entities including numeric decimal and hex entities', () => {
    expect(cleanCardText('Crab &amp; Asparagus Soup')).toBe(
      'Crab & Asparagus Soup',
    );
    expect(cleanCardText('Salt &amp;amp; Pepper Squid')).toBe(
      'Salt & Pepper Squid',
    );
    expect(
      cleanCardText(
        'Chef&#39;s &quot;Special&quot; Ph&#x1edf; &apos;House&apos;&nbsp;Bowl &lt;Spicy&gt;',
      ),
    ).toBe('Chef\'s "Special" Phở \'House\' Bowl <Spicy>');
    expect(cleanCardText('Caf&#233; S&#146;more &#x2013; Roast')).toBe(
      "Café S'more – Roast",
    );
  });

  it('repairs Vietnamese PDF mojibake (súp m‰ng tây -> súp măng tây) while preserving numeric per-mille', () => {
    expect(cleanCardText('Asparagus soup • súp m‰ng tây')).toBe(
      'Asparagus soup • súp măng tây',
    );
    expect(cleanCardText('SÚP M‰NG CUA')).toBe('SÚP MĂNG CUA');
    expect(cleanCardText('Alcohol 5‰ or 12 ‰ proof')).toBe(
      'Alcohol 5‰ or 12 ‰ proof',
    );
  });

  it('repairs Windows-1252 UTF-8 mojibake and typographic ligatures', () => {
    expect(
      cleanCardText(
        'Chefâ€™s â€˜Phởâ€™ â€œSpecialâ€\u009d â€“ CafÃ© CrÃ¨me BrÃ»lÃ©e â€” JalapeÃ±o Â  ﬁsh ﬂake ﬀ ﬃ ﬄ',
      ),
    ).toBe('Chef\'s \'Phở\' "Special" – Café Crème Brûlée — Jalapeño fish flake ff ffi ffl');
    expect(cleanCardText('Ã¡ Ã¢ Ãª Ã´ Ãº Ã  â€¢ test')).toBe(
      'á â ê ô ú à • test',
    );
  });

  it('strips replacement chars, zero-width chars, soft hyphens, C0/C1 control chars, and trims dangling separators', () => {
    expect(
      cleanCardText(
        '  • | Phở\u200B Tái\uFEFF\u00AD\uFFFD\n\tNạm\u0007  |  -  ',
      ),
    ).toBe('Phở Tái Nạm');
  });
});

describe('Issue 5 — cleanDishTitle, extractTrailingPriceFromTitle, cleanDishTitleAndPrice', () => {
  it('cleans pipe-delimited OCR table debris and recovers trailing bare price', () => {
    const res = extractTrailingPriceFromTitle(
      '#32 Hũ Tiêu Tôm | Hue-style Spicy Beef Noodle Soup | 18',
    );
    expect(res.title).toBe('Hũ Tiêu Tôm — Hue-style Spicy Beef Noodle Soup');
    expect(res.extractedPrice).toBe('$18');

    const combined = cleanDishTitleAndPrice(
      '#32 Hũ Tiêu Tôm | Hue-style Spicy Beef Noodle Soup | 18',
      null,
      null,
    );
    expect(combined).toEqual({
      title: 'Hũ Tiêu Tôm — Hue-style Spicy Beef Noodle Soup',
      price: '$18',
    });
  });

  it('strips redundant trailing inline prices and leading menu codes while preserving real dish numbers', () => {
    expect(cleanDishTitle('Bún Bò Huế - $10.00', '$10.00')).toBe('Bún Bò Huế');
    expect(cleanDishTitle('Phở Đặc Biệt $15.95')).toBe('Phở Đặc Biệt');
    expect(cleanDishTitle('#38. Bánh Canh Cua')).toBe('Bánh Canh Cua');
    expect(cleanDishTitle('A14. Crispy Imperial Rolls')).toBe(
      'Crispy Imperial Rolls',
    );

    // Recovers inline price when price column is null
    expect(cleanDishTitleAndPrice('Bún Bò Huế - $10.00', null)).toEqual({
      title: 'Bún Bò Huế',
      price: '$10.00',
    });

    // Preserves legitimate numbered dish names
    expect(cleanDishTitle('3 Cup Chicken')).toBe('3 Cup Chicken');
    expect(cleanDishTitle('Pho #1')).toBe('Pho #1');
    expect(cleanDishTitle('1000 Year Egg Porridge')).toBe(
      '1000 Year Egg Porridge',
    );
  });

  it('normalizes dish dedupe keys across menu code and inline price variants', () => {
    expect(normalizeDishKey('#38. Bún Bò Huế - $10.00')).toBe(
      normalizeDishKey('Bún Bò Huế'),
    );
    expect(normalizeDishKey('#38. Bún Bò Huế - $10.00')).toBe('bun bo hue');
  });
});

describe('Issue 5 — formatDishPrice & price_min_cents fallback', () => {
  it('adds missing $ prefixes to bare numeric, multi-tier, and range prices', () => {
    expect(formatDishPrice('12.95')).toBe('$12.95');
    expect(formatDishPrice('18')).toBe('$18');
    expect(formatDishPrice('$ 12.95')).toBe('$12.95');
    expect(formatDishPrice('USD 12.95')).toBe('$12.95');
    expect(formatDishPrice('US$12.95')).toBe('$12.95');
    expect(formatDishPrice('S 11.50 / L 14.50')).toBe('S $11.50 / L $14.50');
    expect(formatDishPrice('Small 12.50 / Large 15')).toBe(
      'Small $12.50 / Large $15',
    );
    expect(formatDishPrice('12.95 - 15.95')).toBe('$12.95 – $15.95');
    expect(formatDishPrice('12.50 / 15.50')).toBe('$12.50 / $15.50');
  });

  it('falls back to priceMinCents when priceRaw is missing or empty', () => {
    expect(formatDishPrice(null, 1295)).toBe('$12.95');
    expect(formatDishPrice('', 1800)).toBe('$18.00');
    expect(formatDishPrice('   ', 950)).toBe('$9.50');
    expect(formatDishPrice(null, 0)).toBeNull();
    expect(formatDishPrice(null, -100)).toBeNull();
    expect(formatDishPrice(null, 60000)).toBeNull();
  });

  it('strictly protects non-price numbers, quantities, weights, counts, percentages, hours, and labels', () => {
    expect(formatDishPrice('6 pcs')).toBe('6 pcs');
    expect(formatDishPrice('12 oz')).toBe('12 oz');
    expect(formatDishPrice('2-3 people')).toBe('2-3 people');
    expect(formatDishPrice('#12')).toBe('#12');
    expect(formatDishPrice('10%')).toBe('10%');
    expect(formatDishPrice('24 hr')).toBe('24 hr');
    expect(formatDishPrice('Market Price')).toBe('Market Price');
    expect(formatDishPrice('MP')).toBe('MP');
    expect(formatDishPrice('3pc')).toBe('3pc');
    expect(formatDishPrice('Serves 2-4')).toBe('Serves 2-4');
    // Quantity + actual trailing price keeps quantity clean and formats price
    expect(formatDishPrice('6 pcs 11.95')).toBe('6 pcs $11.95');
  });

  it('infers priceLevel accurately from formatted or bare price strings', () => {
    expect(inferPriceLevelFromPrices(['12.50'])).toBe('$');
    expect(inferPriceLevelFromPrices(['$18.95', '$22.00'])).toBe('$$');
    expect(inferPriceLevelFromPrices(['$42.00'])).toBe('$$$');
    expect(inferPriceLevelFromPrices(['$75.00'])).toBe('$$$$');
    expect(inferPriceLevelFromPrices(['Market Price', null])).toBeNull();
  });
});

describe('Issue 5 — cleanProofSnippet', () => {
  it('cleans entities/mojibake and truncates cleanly at word boundaries', () => {
    expect(cleanProofSnippet('   ')).toBeNull();
    expect(cleanProofSnippet('Rich crab &amp; súp m‰ng tây broth')).toBe(
      'Rich crab & súp măng tây broth',
    );
    const longText =
      'Slow-simmered traditional Saigon crab meat soup with fresh asparagus spears, quail eggs, shredded free-range chicken, wood ear mushrooms, cilantro, cracked black pepper, and house chili vinegar served steaming hot in a clay bowl.';
    const truncated = cleanProofSnippet(longText, 120);
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBeLessThanOrEqual(120);
    expect(truncated!.endsWith('…')).toBe(true);
    // Must not cut mid-word
    expect(truncated).not.toMatch(/\b[a-z]{1,2}…$/);
  });
});

describe('Issue 5 — Physical-venue deduplication (areSamePhysicalVenue & deduplicateRestaurants)', () => {
  it('matches by exact placeId, externalId, normalized phone within 0.25 mi, or tight proximity + name/street', () => {
    // Exact placeId
    expect(
      areSamePhysicalVenue(
        { placeId: 'ChIJ1', name: 'Spot A' },
        { placeId: 'ChIJ1', name: 'Spot A Updated' },
      ),
    ).toBe(true);

    // Exact externalId
    expect(
      areSamePhysicalVenue(
        { placeId: 'local:bay:1', externalId: 'overture:xyz', name: 'Spot A' },
        { placeId: 'local:bay:2', externalId: 'overture:xyz', name: 'Spot A Kitchen' },
      ),
    ).toBe(true);

    // Normalized 10-digit phone within 0.25 mi
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'local:bay:1',
          name: 'Hue Kitchen',
          phone: '(408) 555-1234',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-hue',
          name: 'Hue Kitchen & Noodle House',
          phone: '+1 408-555-1234',
          lat: 37.3322,
          lng: -121.8571,
        },
      ),
    ).toBe(true);

    // Same phone > 0.25 mi apart -> NOT same physical branch
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-branch-1',
          name: 'Chain Pho',
          phone: '408-555-1234',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-branch-2',
          name: 'Chain Pho',
          phone: '408-555-1234',
          lat: 37.4016,
          lng: -121.9268,
        },
      ),
    ).toBe(false);

    // Tight proximity (<= 0.08 mi) + Vietnamese diacritics & suite variation
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'local:bay:10',
          name: 'Phở Hà Nội',
          address: '969 Story Rd Ste 6048, San Jose, CA',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-phohanoi',
          name: 'Pho Ha Noi San Jose',
          address: '969 Story Road, San Jose, CA 95122',
          lat: 37.3318,
          lng: -121.8569,
        },
      ),
    ).toBe(true);
  });

  it('guards against strip-mall false positives and distinct numbered spots', () => {
    // Two genuinely different restaurants in the exact same strip mall
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-a',
          name: 'Pho Ha Noi',
          address: '969 Story Rd Ste 100, San Jose, CA',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-b',
          name: 'Banh Mi Oven',
          address: '969 Story Rd Ste 102, San Jose, CA',
          lat: 37.3316,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // Two different pho shops in the same plaza
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-a',
          name: 'Pho Ha Noi',
          address: '969 Story Rd Ste 100',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-b',
          name: 'Pho Tau Bay',
          address: '969 Story Rd Ste 102',
          lat: 37.3316,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // Short generic name vs longer restaurant name at the exact same strip-mall address
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-a',
          name: 'Sushi Bar',
          address: '100 Plaza Dr Ste A',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-b',
          name: 'Kura Revolving Sushi Bar',
          address: '100 Plaza Dr Ste B',
          lat: 37.3316,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // Distinct numbered locations
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-1',
          name: 'Pho 90',
          address: '100 Main St',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-2',
          name: 'Pho 99',
          address: '100 Main St',
          lat: 37.3316,
          lng: -121.8568,
        },
      ),
    ).toBe(false);
  });

  it('prefers hydrated ChIJ... over local:* and merges up to 3 unique cleaned matchedDishes', () => {
    const localRec = makeVerifiedRestaurant({
      placeId: 'local:bay-area:42',
      name: 'Pho Kim Long',
      rating: null,
      ratingCount: 0,
      isOpenNow: null,
      todayHours: null,
      matchedDishes: [
        {
          dishId: 1,
          name: '#38. Bún Bò Huế - $15.95',
          canonicalName: 'Bún Bò Huế',
          nativeName: 'Bún Bò Huế',
          price: '$15.95',
          description: 'Spicy beef noodle soup',
          sourceUrl: 'https://phokimlong.example.com/menu',
          clusterKey: 'bun bo hue',
        },
        {
          dishId: 2,
          name: 'Súp Măng Cua',
          canonicalName: 'Súp Cua',
          nativeName: 'Súp Măng Cua',
          price: '$13.95',
          description: 'Crab and asparagus soup',
          sourceUrl: 'https://phokimlong.example.com/menu',
          clusterKey: 'sup cua',
        },
      ],
    });

    const hydratedRec = makeVerifiedRestaurant({
      placeId: 'ChIJ-pho-kim-long',
      name: 'Pho Kim Long Restaurant',
      lat: 37.4092,
      lng: -121.8699,
      rating: 4.6,
      ratingCount: 510,
      matchedDishes: [
        {
          dishId: 10,
          name: 'Bún Bò Huế',
          canonicalName: 'Bún Bò Huế',
          nativeName: 'Bún Bò Huế',
          price: '$15.95',
          description: null,
          sourceUrl: 'https://phokimlong.example.com/menu',
          clusterKey: 'bun bo hue',
        },
        {
          dishId: 11,
          name: 'Bánh Canh Cua',
          canonicalName: 'Bánh Canh Cua',
          nativeName: 'Bánh Canh Cua',
          price: '$16.50',
          description: null,
          sourceUrl: 'https://phokimlong.example.com/menu',
          clusterKey: 'banh canh cua',
        },
        {
          dishId: 12,
          name: 'Bún Riêu Cua',
          canonicalName: 'Bún Riêu',
          nativeName: 'Bún Riêu Cua',
          price: '$15.50',
          description: null,
          sourceUrl: 'https://phokimlong.example.com/menu',
          clusterKey: 'bun rieu',
        },
      ],
    });

    const deduped = deduplicateRestaurants([localRec, hydratedRec]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].placeId).toBe('ChIJ-pho-kim-long');
    expect(deduped[0].rating).toBe(4.6);
    expect(deduped[0].matchedDishes).toHaveLength(3);
  });
});

describe('Issue 5 — Intra-shard deduplication, sanitization, hydrator remap & Keep-and-Backfill', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-issue5-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('deduplicates intra-shard duplicate restaurants while cleaning mojibake/prices and preserving strip-mall neighbors', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bay-area-menus-compact.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          external_id TEXT,
          name TEXT NOT NULL,
          address TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT '',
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
          flavor_tags TEXT,
          dietary_tags TEXT,
          source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);

      // Row 1 & Row 2: SAME physical restaurant in a single shard (dual permit + suite variation)
      db.prepare(
        `INSERT INTO restaurants (external_id, name, address, city, postal_code, lat, lng, phone, website_url, source_type)
         VALUES ('permit:1', 'Saigon &amp; Soup House', '969 Story Rd Ste 100', 'SAN JOSE', '95122', 37.3316, -121.8568, '(408) 555-8888', 'https://saigonsoup.example.com', 'official_site')`,
      ).run();
      db.prepare(
        `INSERT INTO restaurants (external_id, name, address, city, postal_code, lat, lng, phone, website_url, source_type)
         VALUES ('permit:2', 'Saigon & Soup House', '969 Story Road', 'SAN JOSE', '95122', 37.3317, -121.8569, '408-555-8888', NULL, 'official_site')`,
      ).run();
      // Row 3: DIFFERENT restaurant in the exact same strip mall
      db.prepare(
        `INSERT INTO restaurants (external_id, name, address, city, postal_code, lat, lng, phone, website_url, source_type)
         VALUES ('permit:3', 'Grand Century Banh Mi', '969 Story Rd Ste 104', 'SAN JOSE', '95122', 37.3316, -121.8568, '(408) 555-9999', 'https://gcbm.example.com', 'official_site')`,
      ).run();

      // Dish for Row 1: mojibake + bare price without $
      db.prepare(
        `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
         VALUES (1, 'Asparagus soup • súp m‰ng tây', 'Sup Mang Cua', 'súp m‰ng tây', 'Soups', 'Silky crab &amp; asparagus soup', '13.95', 1395, 0, '["savory"]', '[]', 'https://saigonsoup.example.com/menu')`,
      ).run();
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (1, 'Asparagus soup sup mang tay', 'Sup Mang Cua', 'sup mang cua', 'Silky crab and asparagus soup', 'savory', '')`,
      ).run();

      // Dish for Row 2: pipe table debris with null price_raw (should recover $18 from pipe column)
      db.prepare(
        `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
         VALUES (2, '#32 Súp Cua Đặc Biệt | Crab Soup | 18', 'Sup Cua', 'Súp Cua', 'Soups', 'Special crab soup', NULL, NULL, 0, '["savory"]', '[]', 'https://saigonsoup.example.com/menu')`,
      ).run();
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (2, 'Sup Cua Dac Biet Crab Soup', 'Sup Cua', 'Sup Cua', 'Special crab soup', 'savory', '')`,
      ).run();

      // Dish for Row 3 (strip-mall neighbor): null price_raw with price_min_cents = 1295
      db.prepare(
        `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
         VALUES (3, 'Súp Cua Trứng Cút', 'Sup Cua', 'Súp Cua', 'Soups', 'Crab meat soup with quail egg', NULL, 1295, 0, '["savory"]', '[]', 'https://gcbm.example.com/menu')`,
      ).run();
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (3, 'Sup Cua Trung Cut', 'Sup Cua', 'Sup Cua', 'Crab meat soup with quail egg', 'savory', '')`,
      ).run();
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      shards: [
        {
          id: 'bay-area',
          label: 'Bay Area Menu Index',
          dbPath,
          s3Uri: null,
          optional: false,
        },
      ],
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        ),
        modelId: 'test-stageb',
      }),
    });

    try {
      const res = await index.searchLocalIndex({
        query: 'sup cua',
        lat: 37.3316,
        lng: -121.8568,
        radiusMiles: 5,
        cache,
      });

      // Row 1 & Row 2 collapsed into 1; Row 3 strip-mall neighbor preserved -> 2 total
      expect(res.restaurants).toHaveLength(2);

      const saigon = res.restaurants.find((r) =>
        r.name.includes('Saigon & Soup House'),
      );
      expect(saigon).toBeDefined();
      expect(saigon!.name).toBe('Saigon & Soup House');
      expect(saigon!.matchedDishes).toHaveLength(2);
      const dishNames = saigon!.matchedDishes.map((d) => d.name);
      expect(dishNames).toContain('Asparagus soup • súp măng tây');
      expect(dishNames).toContain('Súp Cua Đặc Biệt — Crab Soup');
      const dishPrices = saigon!.matchedDishes.map((d) => d.price);
      expect(dishPrices).toContain('$13.95');
      expect(dishPrices).toContain('$18');

      const neighbor = res.restaurants.find(
        (r) => r.name === 'Grand Century Banh Mi',
      );
      expect(neighbor).toBeDefined();
      expect(neighbor!.matchedDishes[0].price).toBe('$12.95');
    } finally {
      index.close();
      cache.close();
    }
  });

  it('merges local:* and ChIJ... physical duplicates in hydrateLocalRestaurants and updates placeIdRemap for C3 chips', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      await cache.setPlaceLink('bay-area:10', UNMATCHED_PLACE_LINK_SENTINEL);
      await cache.setPlaceLink('bay-area:20', 'ChIJ-hydrated-pho');
      await cache.upsertPlace({
        placeId: 'ChIJ-hydrated-pho',
        name: 'Pho Ha Noi &amp; Kitchen',
        address: '969 Story Rd, San Jose, CA 95122',
        city: 'San Jose',
        lat: 37.3316,
        lng: -121.8568,
        rating: 4.7,
        ratingCount: 410,
        priceLevel: '$$',
        isOpenNow: true,
        todayHours: '10:00 AM – 9:00 PM',
        websiteUri: 'https://phohanoi.example.com',
        googleMapsUri: 'https://maps.google.com/?cid=999',
        cuisineLabel: 'Vietnamese Restaurant',
        businessStatus: 'OPERATIONAL',
        reviews: [],
        updatedAt: Date.now(),
      });

      const localA: LocalMatchedRestaurant = {
        shardId: 'bay-area',
        restaurantKey: 'bay-area:10',
        restaurantId: 10,
        placeId: 'local:bay-area:10',
        matchTier: 'confirmed_menu',
        name: 'Pho Ha Noi Kitchen',
        address: '969 Story Rd Ste A',
        city: 'San Jose',
        postalCode: '95122',
        lat: 37.3316,
        lng: -121.8568,
        phone: '(408) 555-7777',
        websiteUrl: null,
        sourceType: 'official_site',
        distanceMiles: 0.3,
        bestRrfScore: 0.04,
        bestVectorScore: 0.9,
        matchedDishes: [
          {
            dishId: 1,
            name: 'Phở Tái - $14.50',
            canonicalName: 'Pho Tai',
            nativeName: 'Phở Tái',
            price: '14.50',
            description: 'Rare beef pho',
            sourceUrl: 'https://phohanoi.example.com/menu',
            clusterKey: 'pho tai',
          },
        ],
        clusterLabels: new Map([['pho tai', 'Phở Tái']]),
      };

      const localB: LocalMatchedRestaurant = {
        ...localA,
        restaurantKey: 'bay-area:20',
        restaurantId: 20,
        placeId: 'local:bay-area:20',
        matchedDishes: [
          {
            dishId: 2,
            name: 'Bún Bò Huế',
            canonicalName: 'Bun Bo Hue',
            nativeName: 'Bún Bò Huế',
            price: '16',
            description: 'Spicy Hue noodle soup',
            sourceUrl: 'https://phohanoi.example.com/menu',
            clusterKey: 'bun bo hue',
          },
        ],
        clusterLabels: new Map([['bun bo hue', 'Bún Bò Huế']]),
      };

      const hydrated = await hydrateLocalRestaurants([localA, localB], cache, {
        apiKey: '',
      });

      expect(hydrated.restaurants).toHaveLength(1);
      expect(hydrated.restaurants[0].placeId).toBe('ChIJ-hydrated-pho');
      expect(hydrated.restaurants[0].name).toBe('Pho Ha Noi & Kitchen');
      expect(hydrated.restaurants[0].matchedDishes?.map((d) => d.price)).toEqual(
        ['$16', '$14.50'],
      );
      expect(hydrated.placeIdRemap.get('local:bay-area:10')).toBe(
        'ChIJ-hydrated-pho',
      );
      expect(hydrated.placeIdRemap.get('local:bay-area:20')).toBe(
        'ChIJ-hydrated-pho',
      );

      const chips: GroundedDishChip[] = [
        {
          id: 'pho tai',
          label: 'Phở Tái',
          restaurantCount: 1,
          dishIds: [1],
          placeIds: ['local:bay-area:10'],
        },
        {
          id: 'bun bo hue',
          label: 'Bún Bò Huế',
          restaurantCount: 1,
          dishIds: [2],
          placeIds: ['local:bay-area:20'],
        },
      ];
      const remapped = remapGroundedChipPlaceIds(chips, hydrated.placeIdRemap);
      expect(remapped).toHaveLength(2);
      expect(remapped[0].placeIds).toEqual(['ChIJ-hydrated-pho']);
      expect(remapped[1].placeIds).toEqual(['ChIJ-hydrated-pho']);
    } finally {
      cache.close();
    }
  });

  it('drops a $2 soup parse from the local index and raises a Places $ tier that contradicts $50–$70 dishes', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bay-area-menus-compact.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          external_id TEXT,
          name TEXT NOT NULL,
          address TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT '',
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
          flavor_tags TEXT,
          dietary_tags TEXT,
          source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);
      db.prepare(
        `INSERT INTO restaurants (external_id, name, address, city, postal_code, lat, lng, phone, website_url, source_type)
         VALUES ('ext:pho', 'House of Pho', '1852 Camden Ave', 'SAN JOSE', '95124', 37.2614, -121.9207, '(408) 555-0101', 'https://houseofpho.example.com', 'official_site')`,
      ).run();
      db.prepare(
        `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
         VALUES (1, 'Bun Rieu Soup', 'Bun Rieu Soup', 'Bún Riêu', 'Soups', 'Crab noodle soup', '$2', 200, 0, '["savory"]', '[]', 'https://houseofpho.example.com/menu')`,
      ).run();
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (1, 'Bun Rieu Soup', 'Bun Rieu Soup', 'Bun Rieu', 'Crab noodle soup', 'savory', '')`,
      ).run();
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      shards: [
        {
          id: 'bay-area',
          label: 'Bay Area Menu Index',
          dbPath,
          s3Uri: null,
          optional: false,
        },
      ],
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        ),
        modelId: 'test-stageb',
      }),
    });

    try {
      const res = await index.searchLocalIndex({
        query: 'bun rieu',
        lat: 37.2614,
        lng: -121.9207,
        radiusMiles: 5,
        cache,
      });
      expect(res.restaurants).toHaveLength(1);
      expect(res.restaurants[0].matchedDishes[0].name).toBe('Bun Rieu Soup');
      expect(res.restaurants[0].matchedDishes[0].price).toBeNull();
    } finally {
      index.close();
    }

    try {
      await cache.setPlaceLink('bay-area:1', 'ChIJ-cha-ca-long-phung');
      await cache.upsertPlace({
        placeId: 'ChIJ-cha-ca-long-phung',
        name: 'Cha Ca Long Phung',
        address: '2145 Tully Rd, San Jose, CA 95122',
        city: 'San Jose',
        lat: 37.3022,
        lng: -121.8521,
        rating: 4.4,
        ratingCount: 150,
        priceLevel: '$',
        isOpenNow: true,
        todayHours: '8:00 AM – 6:00 PM',
        websiteUri: 'https://www.chacalongphung.com',
        googleMapsUri: 'https://maps.google.com/?cid=300',
        cuisineLabel: 'Vietnamese Restaurant',
        businessStatus: 'OPERATIONAL',
        reviews: [],
        updatedAt: Date.now(),
      });

      const local: LocalMatchedRestaurant = {
        shardId: 'bay-area',
        restaurantKey: 'bay-area:1',
        restaurantId: 1,
        placeId: 'local:bay-area:1',
        matchTier: 'confirmed_menu',
        name: 'Cha Ca Long Phung',
        address: '2145 Tully Rd',
        city: 'San Jose',
        postalCode: '95122',
        lat: 37.3022,
        lng: -121.8521,
        phone: '(408) 254-9941',
        websiteUrl: 'https://www.chacalongphung.com',
        sourceType: 'official_site',
        distanceMiles: 0.2,
        bestRrfScore: 0.04,
        bestVectorScore: 0.9,
        matchedDishes: [
          {
            dishId: 9,
            name: 'Soup Măng Cua – Crab Meat w/ Asparagus Soup',
            canonicalName: 'Sup Cua',
            nativeName: 'Súp Măng Cua',
            price: 'Small $50.00 / Medium $60.00 / Large $70.00',
            description: 'Party tray crab asparagus soup',
            sourceUrl: 'https://www.chacalongphung.com',
            clusterKey: 'sup cua',
          },
        ],
        clusterLabels: new Map([['sup cua', 'Súp Cua']]),
      };

      const hydrated = await hydrateLocalRestaurants([local], cache, {
        apiKey: '',
      });
      expect(hydrated.restaurants).toHaveLength(1);
      expect(hydrated.restaurants[0].matchedDishes?.[0].price).toBe(
        'Small $50.00 / Medium $60.00 / Large $70.00',
      );
      expect(hydrated.restaurants[0].priceLevel).toBe('$$$$');
    } finally {
      cache.close();
    }
  });

  it('prevents Keep-and-Backfill from duplicating an unhydrated local:* Tier 0 spot with a live Google Places ChIJ... candidate', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bay-area-menus-compact.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          external_id TEXT,
          name TEXT NOT NULL,
          address TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT '',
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
          flavor_tags TEXT,
          dietary_tags TEXT,
          source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);
      db.prepare(
        `INSERT INTO restaurants (external_id, name, address, city, postal_code, lat, lng, phone, website_url, source_type)
         VALUES ('ext:1', 'Cha Ca Long Phung', '2865 Senter Rd', 'SAN JOSE', '95111', 37.3022, -121.8521, '(408) 555-0102', 'https://chaca.example.com', 'official_site')`,
      ).run();
      db.prepare(
        `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
         VALUES (1, 'Súp Cua', 'Sup Cua', 'Súp Cua', 'Soups', 'Crab soup', '12.50', 1250, 0, '["savory"]', '[]', 'https://chaca.example.com/menu')`,
      ).run();
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (1, 'Sup Cua', 'Sup Cua', 'Sup Cua', 'Crab soup', 'savory', '')`,
      ).run();
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      shards: [
        {
          id: 'bay-area',
          label: 'Bay Area Menu Index',
          dbPath,
          s3Uri: null,
          optional: false,
        },
      ],
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        ),
        modelId: 'test-stageb',
      }),
    });

    const emitted: VerifiedRestaurant[] = [];
    try {
      await runDishSearchStream(
        {
          query: 'sup cua',
          lat: 37.3022,
          lng: -121.8521,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (evt) => {
          if (evt.type === 'restaurant') emitted.push(evt.restaurant);
        },
        () => false,
        new AbortController().signal,
        {
          localIndex: index,
          hydrateOptions: { apiKey: '', skipNetwork: true },
          expandDishFn: async () => ({
            expansion: {
              rawQuery: 'sup cua',
              queryType: 'dish',
              canonicalName: 'Sup Cua',
              variants: ['Sup Cua'],
              modifiers: [],
              inferredCuisine: 'Vietnamese',
              relatedCousins: [],
              openLateRequested: false,
              searchQueries: ['sup cua'],
            },
            fromCache: false,
            usedBedrock: false,
          }),
          discoverCandidatesFn: async () => ({
            candidates: [
              {
                // Duplicate of unhydrated Tier 0 `local:bay-area:1` with a Google Place ID!
                placeId: 'ChIJ-live-cha-ca-long-phung',
                name: 'Cha Ca Long Phung',
                address: '2865 Senter Rd, San Jose, CA 95111',
                city: 'San Jose',
                lat: 37.3022,
                lng: -121.8521,
                distanceMiles: 0.01,
                rating: 4.4,
                ratingCount: 200,
                priceLevel: '$$',
                isOpenNow: true,
                todayHours: '10:00 AM – 8:00 PM',
                websiteUri: 'https://chaca.example.com',
                googleMapsUri: 'https://maps.google.com/?cid=200',
                cuisineLabel: 'Vietnamese Restaurant',
                reviews: [],
                updatedAt: Date.now(),
                isDirectDishHit: true,
              },
              {
                // Distinct second spot that SHOULD be emitted
                placeId: 'ChIJ-live-brand-new-spot',
                name: 'Brand New Crab House',
                address: '500 Tully Rd, San Jose, CA 95111',
                city: 'San Jose',
                lat: 37.315,
                lng: -121.84,
                distanceMiles: 1.1,
                rating: 4.6,
                ratingCount: 150,
                priceLevel: '$$',
                isOpenNow: true,
                todayHours: '11:00 AM – 9:00 PM',
                websiteUri: null,
                googleMapsUri: 'https://maps.google.com/?cid=201',
                cuisineLabel: 'Seafood Restaurant',
                reviews: [],
                updatedAt: Date.now(),
                isDirectDishHit: true,
              },
            ],
            placesApiCalls: 1,
            fromPoolCache: false,
          }),
          verifyCandidateWaveFn: async ({ candidates, onResult, onProgress }) => {
            const out: VerifiedRestaurant[] = [];
            for (const c of candidates) {
              const r = makeVerifiedRestaurant({
                placeId: c.placeId,
                name: c.name,
                address: c.address,
                lat: c.lat,
                lng: c.lng,
                distanceMiles: c.distanceMiles,
              });
              out.push(r);
              onResult(r);
              onProgress(1, `Verified ${c.name}`);
            }
            return out;
          },
        },
      );

      // Must emit ONLY local:bay-area:1 + ChIJ-live-brand-new-spot (NOT ChIJ-live-cha-ca-long-phung!)
      expect(emitted.map((r) => r.placeId)).toEqual([
        'local:bay-area:1',
        'ChIJ-live-brand-new-spot',
      ]);
    } finally {
      index.close();
      cache.close();
    }
  });
});

describe('Issue 5 — Charset-aware HTML decoding (decodeHtmlBuffer)', () => {
  it('decodes windows-1252 and iso-8859-1 from Content-Type header', () => {
    // Windows-1252 bytes: "Caf" + 0xE9 ('é') + " " + 0x92 ('’') + "s " + 0x96 ('–') + " Special"
    const cp1252Bytes = Buffer.from([
      0x43, 0x61, 0x66, 0xe9, 0x20, 0x92, 0x73, 0x20, 0x96, 0x20, 0x53, 0x70,
      0x65, 0x63, 0x69, 0x61, 0x6c,
    ]);
    expect(
      decodeHtmlBuffer(cp1252Bytes, 'text/html; charset=windows-1252'),
    ).toBe('Café ’s – Special');

    // ISO-8859-1 bytes: "Cr" + 0xE8 ('è') + "me Br" + 0xFB ('û') + "l" + 0xE9 ('é') + "e"
    const latin1Bytes = Buffer.from([
      0x43, 0x72, 0xe8, 0x6d, 0x65, 0x20, 0x42, 0x72, 0xfb, 0x6c, 0xe9, 0x65,
    ]);
    expect(
      decodeHtmlBuffer(latin1Bytes, 'text/html; charset=ISO-8859-1'),
    ).toBe('Crème Brûlée');
  });

  it('detects charset from <meta charset> and <meta http-equiv="Content-Type"> tags', () => {
    const htmlWithMeta = Buffer.concat([
      Buffer.from(
        '<!doctype html><html><head><meta charset="windows-1252"></head><body>',
        'ascii',
      ),
      Buffer.from([0x43, 0x61, 0x66, 0xe9]), // Café
      Buffer.from('</body></html>', 'ascii'),
    ]);
    expect(decodeHtmlBuffer(htmlWithMeta, 'text/html')).toContain('Café');

    const htmlWithHttpEquiv = Buffer.concat([
      Buffer.from(
        '<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"></head><body>',
        'ascii',
      ),
      Buffer.from([0x4a, 0x61, 0x6c, 0x61, 0x70, 0x65, 0xf1, 0x6f]), // Jalapeño
      Buffer.from('</body></html>', 'ascii'),
    ]);
    expect(decodeHtmlBuffer(htmlWithHttpEquiv, 'text/html')).toContain(
      'Jalapeño',
    );
  });

  it('falls back gracefully to UTF-8 on unknown or unsupported charset labels', () => {
    const utf8Bytes = Buffer.from('Phở Bò Đặc Biệt — $15.95', 'utf8');
    expect(
      decodeHtmlBuffer(utf8Bytes, 'text/html; charset=x-made-up-encoding-999'),
    ).toBe('Phở Bò Đặc Biệt — $15.95');
  });

  it('falls through invalid HTTP header charset to valid <meta charset> and ignores decoy meta tags', () => {
    // CP1252 bytes for: Café “Chef’s” €12
    const cp1252Body = Buffer.from([
      0x43, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x43, 0x68, 0x65, 0x66, 0x92, 0x73,
      0x94, 0x20, 0x80, 0x31, 0x32,
    ]);

    const withMeta = Buffer.concat([
      Buffer.from(
        '<html><head><meta charset="windows-1252"></head><body>',
        'ascii',
      ),
      cp1252Body,
      Buffer.from('</body></html>', 'ascii'),
    ]);
    // Invalid header charset must fall through to <meta charset="windows-1252">
    expect(decodeHtmlBuffer(withMeta, 'text/html; charset=bogus-999')).toContain(
      'Café “Chef’s” €12',
    );

    // Decoy charset= inside <meta name="description" content="..."> must be ignored
    const withDecoyMeta = Buffer.concat([
      Buffer.from(
        '<html><head><meta name="description" content="charset=bogus"><meta charset="windows-1252"></head><body>',
        'ascii',
      ),
      cp1252Body,
      Buffer.from('</body></html>', 'ascii'),
    ]);
    expect(decodeHtmlBuffer(withDecoyMeta, 'text/html')).toContain(
      'Café “Chef’s” €12',
    );

    // Reversed http-equiv/content attribute order after decoy meta
    const withReversedHttpEquiv = Buffer.concat([
      Buffer.from(
        '<html><head><meta name="keywords" content="charset=fake"><meta content="text/html; charset=windows-1252" http-equiv="Content-Type"></head><body>',
        'ascii',
      ),
      cp1252Body,
      Buffer.from('</body></html>', 'ascii'),
    ]);
    expect(decodeHtmlBuffer(withReversedHttpEquiv, 'text/html')).toContain(
      'Café “Chef’s” €12',
    );
  });
});

describe('Issue 5 — Iteration 2 regression suite (ReDoS, edge prices, mojibake, pipes, surrogates, dedupe)', () => {
  it('completes adversarial multi-tier pipe strings in linear time (< 50ms, no ReDoS)', () => {
    const adversarial = 'Pho | ' + 'S 11.50 / '.repeat(40) + 'X';
    const start = performance.now();
    const res = extractTrailingPriceFromTitle(adversarial);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);
    expect(res.title).toContain('Pho');
  });

  it('protects decimal quantities, 4-digit numbers, fractions, non-USD currencies, and clock times in formatDishPrice', () => {
    // Decimal quantities, volumes, percentages
    expect(formatDishPrice('1.5 oz')).toBe('1.5 oz');
    expect(formatDishPrice('12.5 oz')).toBe('12.5 oz');
    expect(formatDishPrice('2.5 lbs')).toBe('2.5 lbs');
    expect(formatDishPrice('16.9 fl oz')).toBe('16.9 fl oz');
    expect(formatDishPrice('3.5%')).toBe('3.5%');
    expect(formatDishPrice('2.5%')).toBe('2.5%');
    expect(formatDishPrice('1.5L')).toBe('1.5L');

    // 4-digit numbers, volumes, calories, years, 3-decimal numbers
    expect(formatDishPrice('1000')).toBe('1000');
    expect(formatDishPrice('1000 ml')).toBe('1000 ml');
    expect(formatDishPrice('1500')).toBe('1500');
    expect(formatDishPrice('1500ml')).toBe('1500ml');
    expect(formatDishPrice('1200 cal')).toBe('1200 cal');
    expect(formatDishPrice('2025')).toBe('2025');
    expect(formatDishPrice('12.950')).toBe('12.950');

    // Non-USD currencies & clock times
    expect(formatDishPrice('€12.50')).toBe('€12.50');
    expect(formatDishPrice('£15')).toBe('£15');
    expect(formatDishPrice('11:30')).toBe('11:30');

    // Fractions preserved while trailing prices still get formatted
    expect(formatDishPrice('1/2 lb')).toBe('1/2 lb');
    expect(formatDishPrice('1/4 lb')).toBe('1/4 lb');
    expect(formatDishPrice('1/2 dozen')).toBe('1/2 dozen');
    expect(formatDishPrice('1/2 Order 9.95')).toBe('1/2 Order $9.95');
    expect(formatDishPrice('1/2 Rack 18.95')).toBe('1/2 Rack $18.95');

    // Duplicate $$ and USD suffix normalization
    expect(formatDishPrice('$12.95 USD')).toBe('$12.95');
    expect(formatDishPrice('$12.95 - $15.95 USD')).toBe('$12.95 – $15.95');
    expect(formatDishPrice('$$12.95')).toBe('$12.95');

    // Single-decimal ranges
    expect(formatDishPrice('12.5 - 15.5')).toBe('$12.5 – $15.5');
    expect(formatDishPrice('Small 12.5 - 15.5')).toBe('Small $12.5 – $15.5');

    // Standalone negative and variant-zero prices rejected / fall back to priceMinCents
    expect(formatDishPrice('-5.00')).toBeNull();
    expect(formatDishPrice('-$5.00')).toBeNull();
    expect(formatDishPrice('-5.00', 1295)).toBe('$12.95');
    expect(formatDishPrice('0')).toBeNull();
    expect(formatDishPrice('0.0')).toBeNull();
    expect(formatDishPrice('0.00')).toBeNull();
    expect(formatDishPrice('$0')).toBeNull();
    expect(formatDishPrice('$0.0')).toBeNull();
    expect(formatDishPrice('$0.00')).toBeNull();
    expect(formatDishPrice('0.0', 950)).toBe('$9.50');
  });

  it('handles single-decimal and high-end prices consistently in inferPriceLevelFromPrices', () => {
    expect(inferPriceLevelFromPrices(['$14.5'])).toBe('$$');
    expect(inferPriceLevelFromPrices(['14.5'])).toBe('$$');
    expect(inferPriceLevelFromPrices(['$14.50'])).toBe('$$');
    expect(inferPriceLevelFromPrices(['$350'])).toBe('$$$$');
    expect(inferPriceLevelFromPrices(['$1000'])).toBeNull();
  });

  it('preserves valid ALL-CAPS Ã words, repairs Vietnamese UTF-8-as-CP1252 mojibake, and decodes triple/uppercase HTML entities', () => {
    // Valid ALL-CAPS Vietnamese & Portuguese words ending in Ã must stay intact
    expect(cleanCardText('BÁNH ĐÃ NƯỚNG')).toBe('BÁNH ĐÃ NƯỚNG');
    expect(cleanCardText('CHẢ CÁ LÃ VỌNG')).toBe('CHẢ CÁ LÃ VỌNG');
    expect(cleanCardText('BÚN ĐÃ NẤU')).toBe('BÚN ĐÃ NẤU');
    expect(cleanCardText('MANHÃ DE SOL')).toBe('MANHÃ DE SOL');
    expect(cleanCardText('CHÃ VERDE')).toBe('CHÃ VERDE');

    // Genuine Vietnamese & Latin UTF-8-as-CP1252 mojibake
    expect(cleanCardText('BÃ¡nh MÃ¬')).toBe('Bánh Mì');
    expect(cleanCardText('BÃºn BÃ² Huáº¿')).toBe('Bún Bò Huế');
    expect(cleanCardText('Phá»Ÿ Ä‘áº·c biá»‡t')).toBe('Phở đặc biệt');
    expect(cleanCardText('CÆ¡m táº¥m sÆ°á»\u009dn')).toBe('Cơm tấm sườn');

    // Triple-encoded, uppercase hex, case-insensitive, and French circumflex HTML entities
    expect(cleanCardText('Pho &amp;amp;amp; Grill')).toBe('Pho & Grill');
    expect(cleanCardText('Chef&amp;amp;#39;s Special')).toBe("Chef's Special");
    expect(cleanCardText('Ph&#X1edf; &AMP; &QUOT;Special&QUOT;')).toBe(
      'Phở & "Special"',
    );
    expect(cleanCardText('&icirc;le &ucirc; &acirc; &ocirc; &ecirc;')).toBe(
      'île û â ô ê',
    );
  });

  it('extracts multi-column pipe prices, labeled pipe tiers, leading code columns, non-$ trailing prices, and dash-only debris', () => {
    expect(cleanDishTitleAndPrice('Phở Tái | 11.50 | 14.50')).toEqual({
      title: 'Phở Tái',
      price: '$11.50 / $14.50',
    });
    expect(cleanDishTitleAndPrice('Phở Tái | S 11.50 | L 14.50')).toEqual({
      title: 'Phở Tái',
      price: 'S $11.50 / L $14.50',
    });
    expect(cleanDishTitleAndPrice('#12 | Bún Riêu | 16.95')).toEqual({
      title: 'Bún Riêu',
      price: '$16.95',
    });
    expect(cleanDishTitleAndPrice('Bún Bò Huế (14.95)')).toEqual({
      title: 'Bún Bò Huế',
      price: '$14.95',
    });
    expect(cleanDishTitleAndPrice('Bún Bò Huế ($14.5)')).toEqual({
      title: 'Bún Bò Huế',
      price: '$14.5',
    });
    expect(cleanDishTitleAndPrice('Pho Tai $12.5')).toEqual({
      title: 'Pho Tai',
      price: '$12.5',
    });
    expect(cleanDishTitleAndPrice('Pho Tai S 11.50 / L 14.50')).toEqual({
      title: 'Pho Tai',
      price: 'S $11.50 / L $14.50',
    });
    expect(cleanDishTitleAndPrice('Pho Tai (S 11.50 / L 14.50)')).toEqual({
      title: 'Pho Tai',
      price: 'S $11.50 / L $14.50',
    });
    expect(cleanDishTitleAndPrice('---')).toEqual({
      title: '',
      price: null,
    });
    // Piece count in parens must NOT be extracted as price
    expect(cleanDishTitleAndPrice('Spring Rolls (2)')).toEqual({
      title: 'Spring Rolls (2)',
      price: null,
    });
  });

  it('never splits UTF-16 surrogate pairs when truncating proof snippets', () => {
    const input = 'a'.repeat(188) + '🍜' + ' soup';
    const truncated = cleanProofSnippet(input, 190);
    expect(truncated).not.toBeNull();
    expect(truncated!.endsWith('…')).toBe(true);
    expect(truncated!.length).toBeLessThanOrEqual(190);
    // Verify zero lone high or low surrogates anywhere in the truncated string
    for (let i = 0; i < truncated!.length; i++) {
      const code = truncated!.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = truncated!.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        const prev = truncated!.charCodeAt(i - 1);
        expect(prev).toBeGreaterThanOrEqual(0xd800);
        expect(prev).toBeLessThanOrEqual(0xdbff);
      }
    }
  });

  it('rejects strip-mall conflicting-suite and generic-token false-positive venue merges while preserving true duplicates', () => {
    // 1. Conflicting suites at same strip-mall address
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-gd',
          name: 'Golden Dragon Restaurant',
          address: '969 Story Rd Suite 100',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-gl',
          name: 'Golden Lotus Restaurant',
          address: '969 Story Rd Suite 200',
          lat: 37.3317,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // 2. Conflicting suites with shared city token
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-sk',
          name: 'Saigon Kitchen Restaurant',
          address: '969 Story Rd Ste 100',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-sb',
          name: 'Saigon Bakery Restaurant',
          address: '969 Story Rd Ste 200',
          lat: 37.3317,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // 3. Generic-token Jaccard inflation across distinct nearby spots
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-gd2',
          name: 'Golden Dragon Chinese Seafood Restaurant',
          address: '100 Main St',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-gl2',
          name: 'Golden Lotus Chinese Seafood Restaurant',
          address: '120 Main St',
          lat: 37.3319,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // 4. Zero distinctive shared tokens (generic cuisine filler)
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-ri',
          name: 'Royal Indian Vegetarian Cuisine Restaurant',
          address: '200 El Camino Real',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-bi',
          name: 'Bombay Indian Vegetarian Cuisine Restaurant',
          address: '220 El Camino Real',
          lat: 37.3319,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // 5. All-generic names with zero distinctive tokens
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'ChIJ-acs',
          name: 'Asian Chinese Seafood Restaurant',
          address: '100 Main St',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-cs',
          name: 'Chinese Seafood Restaurant',
          address: '120 Main St',
          lat: 37.3319,
          lng: -121.8568,
        },
      ),
    ).toBe(false);

    // True positive: matching suites ("Ste 100" vs "#100") still merge
    expect(
      areSamePhysicalVenue(
        {
          placeId: 'local:sj:1',
          name: 'Pho Kim Long',
          address: '1234 Story Rd Ste 100',
          lat: 37.3316,
          lng: -121.8568,
        },
        {
          placeId: 'ChIJ-pkl',
          name: 'Pho Kim Long Restaurant',
          address: '1234 Story Rd #100',
          lat: 37.3318,
          lng: -121.8569,
        },
      ),
    ).toBe(true);
  });

  it('cleans merged matchedDishes and backfills missing prices without mutating inputs', () => {
    const dirtyChij = makeVerifiedRestaurant({
      placeId: 'ChIJ-merge-clean',
      name: 'Pho Kim Long',
      matchedDishes: [
        {
          dishId: 1,
          name: '#38. Bún Bò Huế',
          canonicalName: '#38. Bún Bò Huế',
          price: null,
          sourceUrl: null,
          clusterKey: 'bun bo hue',
          clusterLabel: 'Bún Bò Huế',
        },
      ],
    });
    const cleanLocal = makeVerifiedRestaurant({
      placeId: 'local:bay-area:99',
      name: 'Phở Kim Long',
      rating: null,
      ratingCount: 0,
      matchedDishes: [
        {
          dishId: 2,
          name: 'Bún Bò Huế',
          canonicalName: 'Bún Bò Huế',
          price: '$10.00',
          sourceUrl: 'https://phokimlong.example.com/menu',
          clusterKey: 'bun bo hue',
          clusterLabel: 'Bún Bò Huế',
        },
        {
          dishId: 3,
          name: '#40. Phở Gà - 14.50',
          canonicalName: 'Phở Gà',
          price: null,
          sourceUrl: null,
          clusterKey: 'pho ga',
          clusterLabel: 'Phở Gà',
        },
      ],
    });

    const deduped = deduplicateRestaurants([dirtyChij, cleanLocal]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].placeId).toBe('ChIJ-merge-clean');
    expect(deduped[0].matchedDishes).toHaveLength(2);
    expect(deduped[0].matchedDishes![0].name).toBe('Bún Bò Huế');
    expect(deduped[0].matchedDishes![0].price).toBe('$10.00');
    expect(deduped[0].matchedDishes![1].name).toBe('Phở Gà');
    expect(deduped[0].matchedDishes![1].price).toBe('$14.50');

    // Original inputs must remain unmutated
    expect(dirtyChij.matchedDishes![0].name).toBe('#38. Bún Bò Huế');
    expect(dirtyChij.matchedDishes![0].price).toBeNull();
    expect(cleanLocal.matchedDishes![1].name).toBe('#40. Phở Gà - 14.50');
  });
});

describe('Issue 5 — Iteration 3 surgical regression suite (paren ranges, mojibake pass order & C1, trailing non-USD, negative inference)', () => {
  it('preserves parenthesized bare integer piece/serving ranges while still extracting parenthesized prices', () => {
    // Bare integer ranges in parens must stay in the title (no fake $ prices)
    expect(cleanDishTitleAndPrice('Spring Rolls (2-3)', null)).toEqual({
      title: 'Spring Rolls (2-3)',
      price: null,
    });
    expect(cleanDishTitleAndPrice('Pork Dumplings (6-8)', null)).toEqual({
      title: 'Pork Dumplings (6-8)',
      price: null,
    });
    expect(cleanDishTitleAndPrice('Hot Pot (2-4)', null)).toEqual({
      title: 'Hot Pot (2-4)',
      price: null,
    });

    // Real parenthesized prices (with $, decimals, or / tiers) still extract cleanly
    expect(cleanDishTitleAndPrice('Bún Bò Huế ($12 - $15)', null)).toEqual({
      title: 'Bún Bò Huế',
      price: '$12 – $15',
    });
    expect(cleanDishTitleAndPrice('Bún Bò Huế (12.95 - 15.95)', null)).toEqual({
      title: 'Bún Bò Huế',
      price: '$12.95 – $15.95',
    });
    expect(cleanDishTitleAndPrice('Pho Tai (S 11.50 / L 14.50)', null)).toEqual(
      {
        title: 'Pho Tai',
        price: 'S $11.50 / L $14.50',
      },
    );
  });

  it('repairs mid-word Ã‰ -> É before PDF ‰ -> Ă/ă and repairs C1 uppercase Á/Í/Ý mojibake', () => {
    // Mid-word UTF-8-as-CP1252 É must not be corrupted by PDF ‰ -> Ă/ă pass
    expect(cleanCardText('ENTRÃ‰E')).toBe('ENTRÉE');
    expect(cleanCardText('Ã‰clair')).toBe('Éclair');
    expect(cleanCardText('CAFÃ‰S')).toBe('CAFÉS');
    expect(cleanCardText('BÃ‰BÃ‰')).toBe('BÉBÉ');

    // Vietnamese PDF ‰ -> Ă/ă repair & numeric per-mille preservation remain intact
    expect(cleanCardText('súp m‰ng tây')).toBe('súp măng tây');
    expect(cleanCardText('SÚP M‰NG CUA')).toBe('SÚP MĂNG CUA');
    expect(cleanCardText('5‰')).toBe('5‰');

    // Missing C1 unassigned uppercase Á (0x81), Í (0x8D), Ý (0x9D)
    expect(cleanCardText('BÃ\u0081NH MÃŒ THá»ŠT NÆ¯á»šNG')).toBe(
      'BÁNH MÌ THỊT NƯỚNG',
    );
    expect(cleanCardText('CHáº¢ CÃ\u0081 LÃƒ Vá»ŒNG')).toBe('CHẢ CÁ LÃ VỌNG');
    expect(cleanCardText('CÃ€ PHÃŠ Sá»®A Ä\u0090Ã\u0081')).toBe(
      'CÀ PHÊ SỮA ĐÁ',
    );
    expect(cleanCardText('MÃ\u008d TÃ\u008dM')).toBe('MÍ TÍM');
    expect(cleanCardText('MÃŒ Ã\u009d')).toBe('MÌ Ý');
  });

  it('protects trailing non-USD currency symbols/ISO codes and rejects negative price ranges', () => {
    expect(formatDishPrice('12.50€')).toBe('12.50€');
    expect(formatDishPrice('12.50 €')).toBe('12.50 €');
    expect(formatDishPrice('15£')).toBe('15£');
    expect(formatDishPrice('12.50 EUR')).toBe('12.50 EUR');
    expect(formatDishPrice('15 GBP')).toBe('15 GBP');
    expect(formatDishPrice('12.50 CAD')).toBe('12.50 CAD');
    expect(formatDishPrice('12.50 VND')).toBe('12.50 VND');
    expect(formatDishPrice('12.50 - 15.50€')).toBe('12.50 - 15.50€');
    expect(formatDishPrice('12.50 - 15.50 EUR')).toBe('12.50 - 15.50 EUR');
    expect(formatDishPrice('EUR 12.50')).toBe('EUR 12.50');

    // Negative price ranges rejected & fall back to priceMinCents if provided
    expect(formatDishPrice('-5.00 - 10.00', null)).toBeNull();
    expect(formatDishPrice('-$5.00 - $10.00', null)).toBeNull();
    expect(formatDishPrice('-5.00 - 10.00', 1295)).toBe('$12.95');
  });

  it('never infers a price level from direct negative-dollar inputs or trailing non-USD currencies', () => {
    expect(inferPriceLevelFromPrices(['-$15.00'])).toBeNull();
    expect(inferPriceLevelFromPrices(['$-15.00'])).toBeNull();
    expect(inferPriceLevelFromPrices(['Discount -$15.00'])).toBeNull();
    expect(inferPriceLevelFromPrices(['-5.00 - 10.00'])).toBeNull();
    expect(inferPriceLevelFromPrices(['12.50€'])).toBeNull();
    expect(inferPriceLevelFromPrices(['12.50 EUR'])).toBeNull();
    expect(inferPriceLevelFromPrices(['15 GBP'])).toBeNull();
    // Positive USD prices still infer normally
    expect(inferPriceLevelFromPrices(['Pho - $15.00'])).toBe('$$');
  });
});

describe('Issue 67 — outlier dish prices and tier consistency', () => {
  it('drops implausible main-dish prices while keeping cheap sides, drinks, and party trays', () => {
    expect(cleanDishTitleAndPrice('Bun Rieu Soup', '$2')).toEqual({
      title: 'Bun Rieu Soup',
      price: null,
    });
    expect(cleanDishTitleAndPrice('Bún Riêu Noodle Soup', '2', 200)).toEqual({
      title: 'Bún Riêu Noodle Soup',
      price: null,
    });
    expect(sanitizeDishPrice('Bun Rieu Soup', '$2 / $19.99')).toBe('$19.99');
    expect(sanitizeDishPrice('Phở Tái', '$2.00', 1495)).toBe('$14.95');

    // Genuine cheap unit-priced sides and drinks stay visible.
    expect(cleanDishTitleAndPrice('Egg Roll', '$1.60')).toEqual({
      title: 'Egg Roll',
      price: '$1.60',
    });
    expect(cleanDishTitleAndPrice('Coca-Cola', '$2.99')).toEqual({
      title: 'Coca-Cola',
      price: '$2.99',
    });
    expect(cleanDishTitleAndPrice('Extra noodles', '+$2')).toEqual({
      title: 'Extra noodles',
      price: '+$2',
    });

    // Party-tray crab soup at $50–$70 is a real menu price, not an outlier.
    expect(
      cleanDishTitleAndPrice(
        'Soup Măng Cua – Crab Meat w/ Asparagus Soup',
        'Small $50.00 / Medium $60.00 / Large $70.00',
      ),
    ).toEqual({
      title: 'Soup Măng Cua – Crab Meat w/ Asparagus Soup',
      price: 'Small $50.00 / Medium $60.00 / Large $70.00',
    });
  });

  it('raises a $ Places tier when shown menu prices are $50–$70 and never lowers a higher Places tier', () => {
    expect(
      reconcilePriceLevelWithShownPrices('$', [
        'Small $50.00 / Medium $60.00 / Large $70.00',
      ]),
    ).toBe('$$$$');
    expect(reconcilePriceLevelWithShownPrices('$', ['$19.99'])).toBe('$$');
    expect(reconcilePriceLevelWithShownPrices('$$$$', ['$12.50'])).toBe('$$$$');
    expect(reconcilePriceLevelWithShownPrices(null, ['$18.95'])).toBe('$$');
    expect(inferPriceLevelFromPrices(['$50.00', '$60.00', '$70.00'])).toBe(
      '$$$$',
    );
  });

  it('does not regress $ prefixes, menu-number stripping, or dish-key dedupe', () => {
    expect(formatDishPrice('12.95')).toBe('$12.95');
    expect(formatDishPrice('18')).toBe('$18');
    expect(cleanDishTitle('#38. Bánh Canh Cua')).toBe('Bánh Canh Cua');
    expect(cleanDishTitle('21. Bun Rieu')).toBe('Bun Rieu');
    expect(cleanDishTitle('3 Cup Chicken')).toBe('3 Cup Chicken');
    expect(normalizeDishKey('#38. Bún Bò Huế - $10.00')).toBe('bun bo hue');
    expect(normalizeDishKey('#38. Bún Bò Huế - $10.00')).toBe(
      normalizeDishKey('Bún Bò Huế'),
    );
  });

  it('dedupe prefers a plausible sibling price over a $2 soup parse', () => {
    const cheapParse = makeVerifiedRestaurant({
      placeId: 'local:sj:house-of-pho',
      name: 'House of Pho',
      priceLevel: '$',
      evidence: {
        ...makeVerifiedRestaurant().evidence,
        matchedItemName: 'Bun Rieu Soup',
        price: '$2',
      },
      matchedDishes: [
        {
          dishId: 1,
          name: 'Bun Rieu Soup',
          canonicalName: 'Bun Rieu Soup',
          price: '$2',
          sourceUrl: 'https://houseofpho.example.com/menu',
          clusterKey: 'bun rieu soup',
        },
      ],
    });
    const realPrice = makeVerifiedRestaurant({
      placeId: 'ChIJ-house-of-pho',
      name: 'House of Pho',
      priceLevel: '$',
      evidence: {
        ...makeVerifiedRestaurant().evidence,
        matchedItemName: 'Bun Rieu Soup',
        price: '$19.99',
      },
      matchedDishes: [
        {
          dishId: 2,
          name: 'Bun Rieu Soup',
          canonicalName: 'Bun Rieu Soup',
          price: '$19.99',
          sourceUrl: 'https://houseofpho.example.com/menu',
          clusterKey: 'bun rieu soup',
        },
      ],
    });

    const deduped = deduplicateRestaurants([cheapParse, realPrice]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].matchedDishes?.[0].price).toBe('$19.99');
    expect(deduped[0].evidence.price).toBe('$19.99');
    expect(deduped[0].priceLevel).toBe('$$');
  });
});


