import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DishCacheDb } from './db/cache.js';
import {
  buildStageBPrompt,
  formatStageBCandidateLine,
} from './services/bedrock.js';
import {
  expandDishQuery,
  extractModifiersFromQuery,
} from './services/dishExpander.js';
import {
  classifyGroundedDishMatch,
  finalizeGroundedEvidence,
} from './services/dishMatcher.js';
import {
  computeDishSignatureHash,
  computeL2NormInt8,
  LocalMenuIndex,
  STAGE_B_RUBRIC_VERSION,
  type StageBCandidateInput,
} from './services/localMenuIndex.js';
import { hydrateLocalRestaurants } from './services/placesHydrator.js';
import {
  detectVegetarianContext,
  evaluateDietaryMismatch,
  parseDietaryTags,
  queryImpliesAnimalProtein,
  queryRequestsVegetarianOrVegan,
} from './utils/dietaryContext.js';

describe('dietaryContext pure helpers', () => {
  it('parses dietary_tags from JSON arrays, delimited strings, and arrays safely', () => {
    expect(parseDietaryTags(null)).toEqual([]);
    expect(parseDietaryTags('')).toEqual([]);
    expect(parseDietaryTags('[]')).toEqual([]);
    expect(parseDietaryTags('["vegetarian", "gluten-free"]')).toEqual([
      'vegetarian',
      'gluten-free',
    ]);
    expect(parseDietaryTags('vegan, nut-free')).toEqual(['vegan', 'nut-free']);
    expect(parseDietaryTags([' vegetarian ', ''])).toEqual(['vegetarian']);
  });

  it('detects vegetarian/vegan/chay intent without false positives on tonal words or tofu dishes', () => {
    expect(queryRequestsVegetarianOrVegan('súp cua chay')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('sup cua chay')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('vegetarian crab soup')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('crab soup vegan')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('plant-based bun bo hue')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('meatless pho')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('mock crab soup')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('素蟹羹')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('súp cua', ['chay'])).toBe(true);

    // Must NOT falsely flag non-vegetarian dishes, tonal "cháy" (crispy rice), or classic tofu dishes
    expect(queryRequestsVegetarianOrVegan('súp cua')).toBe(false);
    expect(queryRequestsVegetarianOrVegan('cơm cháy')).toBe(false);
    expect(queryRequestsVegetarianOrVegan('trứng muối chảy')).toBe(false);
    expect(queryRequestsVegetarianOrVegan('mapo tofu')).toBe(false);
    expect(queryRequestsVegetarianOrVegan('stinky tofu')).toBe(false);
    expect(queryRequestsVegetarianOrVegan('bún bò huế')).toBe(false);
  });

  it('detects animal-protein queries accurately across English, Vietnamese (accented & ASCII), and CJK', () => {
    expect(queryImpliesAnimalProtein('súp cua')).toBe(true);
    expect(queryImpliesAnimalProtein('sup cua')).toBe(true);
    expect(queryImpliesAnimalProtein('crab soup')).toBe(true);
    expect(queryImpliesAnimalProtein('crab&asparagus')).toBe(true);
    expect(queryImpliesAnimalProtein('bún bò huế')).toBe(true);
    expect(queryImpliesAnimalProtein('bun bo hue')).toBe(true);
    expect(queryImpliesAnimalProtein('pho bo')).toBe(true);
    expect(queryImpliesAnimalProtein('pho ga')).toBe(true);
    expect(queryImpliesAnimalProtein('bun rieu')).toBe(true);
    expect(queryImpliesAnimalProtein('cha ca')).toBe(true);
    expect(queryImpliesAnimalProtein('chả cá')).toBe(true);
    expect(queryImpliesAnimalProtein('hainanese chicken rice')).toBe(true);
    expect(queryImpliesAnimalProtein('tacos al pastor')).toBe(true);
    expect(queryImpliesAnimalProtein('luosifen')).toBe(true);
    expect(queryImpliesAnimalProtein('tom yum goong')).toBe(true);

    // Must NOT falsely flag non-animal Vietnamese / English queries
    expect(queryImpliesAnimalProtein('ca phe')).toBe(false);
    expect(queryImpliesAnimalProtein('cà phê sữa đá')).toBe(false);
    expect(queryImpliesAnimalProtein('ca rot')).toBe(false);
    expect(queryImpliesAnimalProtein('cà rốt')).toBe(false);
    expect(queryImpliesAnimalProtein('banh mi')).toBe(false);
    expect(queryImpliesAnimalProtein('bánh bèo')).toBe(false);
    expect(queryImpliesAnimalProtein('pad thai')).toBe(false);
    expect(queryImpliesAnimalProtein('tom yum')).toBe(false);
    expect(queryImpliesAnimalProtein('cheese pizza')).toBe(false);
    expect(queryImpliesAnimalProtein('mango sticky rice')).toBe(false);
    expect(queryImpliesAnimalProtein('mapo tofu')).toBe(false);
    expect(queryImpliesAnimalProtein('pho')).toBe(false);
    expect(
      queryImpliesAnimalProtein('xiao long bao', 'Xiao Long Bao', [
        'xiao long bao',
        'xiaolongbao',
        'xlb',
        'soup dumplings',
        'shanghai soup dumplings',
        'juicy pork buns',
        '小笼包',
      ]),
    ).toBe(false);
  });

  it('detects vegetarian/mock-meat context from dish, tags, description, and restaurant without false positives', () => {
    const chayDish = detectVegetarianContext({
      dishName: 'Súp Măng Cua Chay',
      canonicalName: 'Crab & Asparagus Soup',
      restaurantName: 'Golden Lotus',
    });
    expect(chayDish.isVegetarian).toBe(true);
    expect(chayDish.isVegetarianDish).toBe(true);

    const vegRestUnmarked = detectVegetarianContext({
      dishName: 'Súp Măng Cua (Crab & Asparagus Soup)',
      canonicalName: 'Súp Cua',
      restaurantName: 'DiLac Vegetarian Cuisine',
    });
    expect(vegRestUnmarked.isVegetarian).toBe(true);
    expect(vegRestUnmarked.isVegetarianRestaurant).toBe(true);

    const lovingHut = detectVegetarianContext({
      dishName: 'Crab Asparagus Soup',
      restaurantName: 'Loving Hut',
    });
    expect(lovingHut.isVegetarian).toBe(true);
    expect(lovingHut.isVegetarianRestaurant).toBe(true);

    const mockCrab = detectVegetarianContext({
      dishName: 'Asparagus and Veggie Crab Soup',
      description: 'Made with mock crab and bamboo shoots',
    });
    expect(mockCrab.isVegetarian).toBe(true);
    expect(mockCrab.isMockMeat).toBe(true);

    const taggedVeg = detectVegetarianContext({
      dishName: 'Súp Măng Cua',
      dietaryTags: '["vegetarian"]',
      restaurantName: 'Saigon Kitchen',
    });
    expect(taggedVeg.isVegetarian).toBe(true);

    // False-positive guards on non-vegetarian dishes
    const sideVeggies = detectVegetarianContext({
      dishName: 'Grilled Chicken with Mixed Veggies',
      description: 'Served with fresh veggies and jasmine rice. Vegetarian option available.',
      dietaryTags: '["vegetarian-option"]',
      restaurantName: 'Cha Ca Long Phung',
    });
    expect(sideVeggies.isVegetarian).toBe(false);

    const optionalVegan = detectVegetarianContext({
      dishName: 'Súp Cua Trứng Cút',
      description: 'Crab soup with quail egg (can be made vegetarian upon request)',
      restaurantName: 'Pho Ha Noi',
    });
    expect(optionalVegan.isVegetarian).toBe(false);

    const crispyRice = detectVegetarianContext({
      dishName: 'Cơm Cháy Chà Bông',
      description: 'Crispy scorched rice with pork floss',
      restaurantName: 'Saigon Street Eats',
    });
    expect(crispyRice.isVegetarian).toBe(false);

    const tofuDeli = detectVegetarianContext({
      dishName: 'Bún Đậu Mắm Tôm',
      description: 'Crispy tofu, pork, and fermented shrimp paste',
      restaurantName: 'Dong Phuong Tofu',
    });
    expect(tofuDeli.isVegetarian).toBe(false);
  });

  it('evaluates dietary alignment consistently across all four outcomes', () => {
    expect(
      evaluateDietaryMismatch({
        rawQuery: 'súp cua',
        candidate: {
          dishName: 'Súp Măng Cua Chay',
          restaurantName: 'DiLac Vegetarian Cuisine',
        },
      }).alignment,
    ).toBe('veg_substitute_for_meat_query');

    expect(
      evaluateDietaryMismatch({
        rawQuery: 'súp cua chay',
        modifiers: ['chay'],
        candidate: {
          dishName: 'Súp Măng Cua',
          restaurantName: 'DiLac Vegetarian Cuisine',
        },
      }).alignment,
    ).toBe('veg_match_for_veg_query');

    expect(
      evaluateDietaryMismatch({
        rawQuery: 'súp cua chay',
        modifiers: ['chay'],
        candidate: {
          dishName: 'Súp Cua Trứng Cút',
          description: 'Real crab meat soup with shredded chicken',
          restaurantName: 'Cha Ca Long Phung',
        },
      }).alignment,
    ).toBe('non_veg_for_veg_query');

    // Non-animal-protein dish at a vegetarian restaurant stays neutral
    expect(
      evaluateDietaryMismatch({
        rawQuery: 'bánh bèo',
        candidate: {
          dishName: 'Bánh Bèo Chén',
          restaurantName: 'DiLac Vegetarian Cuisine',
        },
      }).alignment,
    ).toBe('neutral');
  });
});

describe('dishExpander dietary modifier extraction', () => {
  it('detects leading, trailing, and mid-query vegetarian/vegan/chay modifiers cleanly', async () => {
    expect(extractModifiersFromQuery('súp cua chay')).toEqual({
      baseQuery: 'súp cua',
      modifiers: ['chay'],
      openLateRequested: false,
    });
    expect(extractModifiersFromQuery('crab soup vegetarian')).toEqual({
      baseQuery: 'crab soup',
      modifiers: ['vegetarian'],
      openLateRequested: false,
    });
    expect(extractModifiersFromQuery('plant-based bun bo hue')).toEqual({
      baseQuery: 'bun bo hue',
      modifiers: ['plant-based'],
      openLateRequested: false,
    });
    expect(extractModifiersFromQuery('vietnamese vegetarian crab soup')).toEqual({
      baseQuery: 'vietnamese crab soup',
      modifiers: ['vegetarian'],
      openLateRequested: false,
    });
    expect(extractModifiersFromQuery('spicy vegetarian pho')).toEqual({
      baseQuery: 'pho',
      modifiers: ['spicy', 'vegetarian'],
      openLateRequested: false,
    });
    // Preserves tonal "cơm cháy" (crispy rice) and standalone "cơm chay"
    expect(extractModifiersFromQuery('cơm cháy')).toEqual({
      baseQuery: 'cơm cháy',
      modifiers: [],
      openLateRequested: false,
    });
    expect(extractModifiersFromQuery('cơm chay').baseQuery).toBe('cơm chay');

    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const expanded = await expandDishQuery('súp cua chay', cache, {
        skipLlm: true,
      });
      expect(expanded.expansion.canonicalName).toBe('Súp Cua');
      expect(expanded.expansion.modifiers).toContain('chay');
      expect(expanded.expansion.searchQueries[0].toLowerCase()).toContain(
        'vegetarian',
      );
    } finally {
      cache.close();
    }
  });
});

describe('bedrock Stage B prompt & candidate line formatting', () => {
  it('renders restaurant name, dietary tags, and [VEGETARIAN/MOCK-MEAT] marker and forbids exact for Súp Măng Cua Chay on non-veg súp cua', () => {
    const candidates: StageBCandidateInput[] = [
      {
        id: '1',
        signatureHash: 'sig-veg',
        rawName: 'Súp Măng Cua Chay',
        canonicalName: 'Súp Cua',
        restaurantName: 'DiLac Vegetarian Cuisine',
        dietaryTags: ['vegetarian'],
        isVegetarianContext: true,
      },
      {
        id: '2',
        signatureHash: 'sig-real',
        rawName: 'Súp Cua Trứng Cút',
        canonicalName: 'Súp Cua',
        restaurantName: 'Cha Ca Long Phung',
        isVegetarianContext: false,
      },
    ];

    const lineVeg = formatStageBCandidateLine(candidates[0]);
    expect(lineVeg).toContain('rest: DiLac Vegetarian Cuisine');
    expect(lineVeg).toContain('tags: vegetarian');
    expect(lineVeg).toContain('[VEGETARIAN/MOCK-MEAT]');

    const lineReal = formatStageBCandidateLine(candidates[1]);
    expect(lineReal).toContain('rest: Cha Ca Long Phung');
    expect(lineReal).not.toContain('[VEGETARIAN/MOCK-MEAT]');

    const { userPrompt } = buildStageBPrompt({
      rawQuery: 'súp cua',
      baseQuery: 'súp cua',
      mode: 'dish',
      candidates,
    });
    expect(userPrompt).toContain('MUST be classified as "similar", NEVER "exact"');
    expect(userPrompt).not.toContain('"Súp Măng Cua Chay", and "Crab & Asparagus Soup" are "exact"');
  });
});

describe('dishMatcher vegetarian context guardrails', () => {
  const crabVariants = [
    'súp cua',
    'sup cua',
    'súp măng cua',
    'crab soup',
    'crab asparagus soup',
  ];

  it('downgrades vegetarian/chay/veg-restaurant crab soup to similar_dish for non-veg queries', () => {
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Măng Cua Chay',
        snippet: 'Súp Măng Cua Chay (Vegetarian Crab & Asparagus Soup) $13.95',
        variants: crabVariants,
        relatedCousins: ['crab and corn soup'],
        restaurantName: 'DiLac Vegetarian Cuisine',
        rawQuery: 'súp cua',
      }),
    ).toBe('similar_dish');

    // Unmarked dish title at a vegetarian restaurant
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Măng Cua',
        snippet: 'Súp Măng Cua — Crab & Asparagus Soup $13.95',
        variants: crabVariants,
        relatedCousins: ['crab and corn soup'],
        restaurantName: 'DiLac Vegetarian Cuisine',
        rawQuery: 'súp cua',
      }),
    ).toBe('similar_dish');

    // finalizeGroundedEvidence propagates candidateName into the vegetarian guard
    const finalizedVeg = finalizeGroundedEvidence({
      item: {
        placeId: 'p-dilac',
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Măng Cua',
        price: '$13.95',
        snippet: 'Súp Măng Cua — Crab & Asparagus Soup $13.95',
        sourceUrl: 'https://dilac.example.com/menu',
        sourceLabel: 'Official Menu',
        sourceType: 'official_menu',
      },
      candidateName: 'DiLac Vegetarian Cuisine',
      variants: crabVariants,
      relatedCousins: ['crab and corn soup'],
      citations: [{ url: 'https://dilac.example.com/menu', title: 'DiLac Menu' }],
      rawQuery: 'súp cua',
    });
    expect(finalizedVeg.tier).toBe('similar_dish');

    // Real crab soup at non-veg restaurant remains confirmed_menu
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Măng Cua Trứng Cút',
        snippet: 'Súp Măng Cua Trứng Cút — Real crab & asparagus soup $12.95',
        variants: crabVariants,
        relatedCousins: ['crab and corn soup'],
        restaurantName: 'Cha Ca Long Phung',
        rawQuery: 'súp cua',
      }),
    ).toBe('confirmed_menu');
  });

  it('confirms vegetarian crab soup and rejects non-veg crab soup on explicit vegetarian query', () => {
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Măng Cua Chay',
        snippet: 'Súp Măng Cua Chay — Vegetarian Crab & Asparagus Soup $13.95',
        variants: crabVariants,
        relatedCousins: [],
        restaurantName: 'DiLac Vegetarian Cuisine',
        rawQuery: 'súp cua chay',
        modifiers: ['chay'],
      }),
    ).toBe('confirmed_menu');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Súp Cua Trứng Cút',
        snippet: 'Súp Cua Trứng Cút — Real crab meat soup with chicken $12.95',
        variants: crabVariants,
        relatedCousins: [],
        restaurantName: 'Cha Ca Long Phung',
        rawQuery: 'súp cua chay',
        modifiers: ['chay'],
      }),
    ).toBe('cuisine_only');
  });
});

describe('LocalMenuIndex end-to-end vegetarian relevance, cache isolation & strict-AND rescue', () => {
  function createDietaryTestDb(options: { includeDietaryTagsCol?: boolean } = {}) {
    const includeDietaryTagsCol = options.includeDietaryTagsCol ?? true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-dietary-test-'));
    const dbPath = path.join(dir, 'menus.db');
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
          ${includeDietaryTagsCol ? "dietary_tags TEXT NOT NULL DEFAULT '[]'," : ''}
          source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TABLE dish_embeddings (
          dish_id INTEGER PRIMARY KEY, model_id TEXT NOT NULL, dims INTEGER NOT NULL,
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      const addSpot = (
        restName: string,
        lat: number,
        lng: number,
        dishes: Array<{
          raw: string;
          canon: string;
          desc?: string;
          dietaryTags?: string;
          vec: number[];
        }>,
      ) => {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', ?, ?, 'official_site') RETURNING id`,
          )
          .get(restName, lat, lng) as { id: number };

        for (const d of dishes) {
          const dRow = includeDietaryTagsCol
            ? (db
                .prepare(
                  `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, dietary_tags, is_addon, source_url)
                   VALUES (?, ?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
                )
                .get(r.id, d.raw, d.canon, d.desc ?? '', d.dietaryTags ?? '[]') as {
                id: number;
              })
            : (db
                .prepare(
                  `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, source_url)
                   VALUES (?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
                )
                .get(r.id, d.raw, d.canon, d.desc ?? '') as { id: number });

          db.prepare(
            `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
             VALUES (?, ?, ?, '', ?, '', '')`,
          ).run(
            dRow.id,
            d.raw.replace(/đ/g, 'd').replace(/Đ/g, 'D'),
            d.canon.replace(/đ/g, 'd').replace(/Đ/g, 'D'),
            d.desc ?? '',
          );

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

      // Closer vegetarian restaurant with UNMARKED identical dish name ("Súp Măng Cua")
      addSpot('DiLac Vegetarian Cuisine', 37.3382, -121.8863, [
        {
          raw: 'Súp Măng Cua',
          canon: 'Crab & Asparagus Soup',
          desc: 'Silky thickened crab and asparagus soup',
          vec: [120, 10, 0, 0],
        },
        {
          raw: 'Bánh Bèo Chén',
          canon: 'Bánh Bèo',
          desc: 'Steamed rice cakes with crispy shallots',
          vec: [10, 120, 0, 0],
        },
      ]);

      // Explicit Chay dish at another restaurant
      addSpot('Tofoo Com Chay', 37.3385, -121.8860, [
        {
          raw: 'Súp Măng Cua Chay',
          canon: 'Vegetarian Crab Soup',
          desc: 'Plant-based bamboo shoot and mock crab soup',
          dietaryTags: '["vegetarian"]',
          vec: [118, 10, 0, 0],
        },
      ]);

      // Slightly farther REAL crab soup restaurant with IDENTICAL dish name ("Súp Măng Cua")
      addSpot('Cha Ca Long Phung', 37.3022, -121.8521, [
        {
          raw: 'Súp Măng Cua',
          canon: 'Crab & Asparagus Soup',
          desc: 'Silky thickened crab and asparagus soup',
          vec: [110, 10, 0, 0],
        },
      ]);
    } finally {
      db.close();
    }

    return {
      dbPath,
      cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
  }

  it('ranks real crab soup #1 (confirmed_menu), isolates identical titles across veg vs non-veg restaurants, and demotes vegetarian substitutes on non-veg súp cua', async () => {
    const fixture = createDietaryTestDb();
    const cache = new DishCacheDb(':memory:', 60_000);
    const qVec = new Int8Array([120, 10, 0, 0]);
    const seenCandidates: StageBCandidateInput[] = [];

    // Seed a legacy unversioned Stage B cache entry that mistakenly marked Súp Măng Cua Chay as 'exact'
    const legacySig = computeDishSignatureHash({
      rawName: 'Súp Măng Cua Chay',
      canonicalName: 'Vegetarian Crab Soup',
      description: 'Plant-based bamboo shoot and mock crab soup',
      dietaryTags: ['vegetarian'],
      isVegetarianRestaurant: true,
    });
    await cache.setStageBVerdicts('sup cua', 'dish', [
      {
        dishSignatureHash: legacySig,
        verdict: 'exact',
        modelId: 'legacy-v1-model',
      },
    ]);

    const idx = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async () => ({
        vector: qVec,
        l2Norm: computeL2NormInt8(qVec),
      }),
      hydeFn: async () => null,
      // Simulate even a permissive Stage B model returning 'exact' for all crab soup candidates:
      // deterministic guardrails must still downgrade veg substitutes on non-veg query!
      stageBClassifyFn: async ({ candidates }) => {
        seenCandidates.push(...candidates);
        const verdicts = new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        );
        return { verdicts, modelId: 'test-permissive-stage-b' };
      },
    });

    try {
      expect(STAGE_B_RUBRIC_VERSION).toBeTruthy();

      const res = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });

      // Stage B received distinct signatures for identical "Súp Măng Cua" at veg vs non-veg restaurants
      const supMangCuaCands = seenCandidates.filter(
        (c) => c.rawName === 'Súp Măng Cua',
      );
      expect(supMangCuaCands).toHaveLength(2);
      expect(supMangCuaCands[0].signatureHash).not.toBe(
        supMangCuaCands[1].signatureHash,
      );
      expect(
        supMangCuaCands.some(
          (c) =>
            c.restaurantName === 'DiLac Vegetarian Cuisine' &&
            c.isVegetarianContext === true,
        ),
      ).toBe(true);
      expect(
        supMangCuaCands.some(
          (c) =>
            c.restaurantName === 'Cha Ca Long Phung' &&
            c.isVegetarianContext === false,
        ),
      ).toBe(true);

      // Legacy unversioned cache entry did NOT bypass the v2 Stage B run
      expect(res.stageBCacheHits).toBe(0);

      // Real crab soup MUST be ranked #1 and be the ONLY confirmed_menu result
      expect(res.restaurants[0].name).toBe('Cha Ca Long Phung');
      expect(res.restaurants[0].matchTier).toBe('confirmed_menu');
      expect(res.confirmedRestaurantCount).toBe(1);

      // Both vegetarian spots MUST be downgraded to similar_dish below real crab soup
      const similarNames = res.restaurants
        .filter((r) => r.matchTier === 'similar_dish')
        .map((r) => r.name);
      expect(similarNames).toContain('DiLac Vegetarian Cuisine');
      expect(similarNames).toContain('Tofoo Com Chay');

      // Explicit vegetarian query ("súp cua chay") promotes vegetarian spots to confirmed_menu & excludes non-veg spot!
      const vegRes = await idx.searchLocalIndex({
        query: 'súp cua chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      const vegConfirmed = vegRes.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      expect(vegConfirmed).toContain('Tofoo Com Chay');
      expect(vegConfirmed).toContain('DiLac Vegetarian Cuisine');
      expect(vegRes.restaurants.map((r) => r.name)).not.toContain(
        'Cha Ca Long Phung',
      );

      // Hydrator sets modifierMatch = true for vegetarian restaurant on "súp cua chay"
      const hydratedVeg = await hydrateLocalRestaurants(
        vegRes.restaurants,
        cache,
        { skipNetwork: true, modifiers: ['chay'] },
      );
      expect(
        hydratedVeg.restaurants.every((r) => r.evidence.modifierMatch === true),
      ).toBe(true);
    } finally {
      idx.close();
      cache.close();
      fixture.cleanup();
    }
  });

  it('enforces dietary guardrails during strict-AND fallback rescue when Stage B fails and handles minimal schemas without dietary_tags', async () => {
    const fixture = createDietaryTestDb({ includeDietaryTagsCol: false });
    const cache = new DishCacheDb(':memory:', 60_000);

    const idx = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async () => null,
      hydeFn: async () => null,
      stageBClassifyFn: async () => {
        throw new Error('Stage B unavailable');
      },
    });

    try {
      // Non-veg query: strict-AND rescues real crab soup as confirmed_menu,
      // but vegetarian substitutes are rescued ONLY as similar_dish (never confirmed_menu)
      const nonVegRes = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(nonVegRes.stageBUsed).toBe(false);
      expect(nonVegRes.restaurants[0].name).toBe('Cha Ca Long Phung');
      expect(nonVegRes.restaurants[0].matchTier).toBe('confirmed_menu');
      expect(nonVegRes.confirmedRestaurantCount).toBe(1);
      const rescuedSimilar = nonVegRes.restaurants
        .filter((r) => r.matchTier === 'similar_dish')
        .map((r) => r.name);
      expect(rescuedSimilar).toContain('DiLac Vegetarian Cuisine');
      expect(rescuedSimilar).toContain('Tofoo Com Chay');

      // Veg query: strict-AND rescues ONLY vegetarian spots, NEVER non-veg crab soup
      const vegRes = await idx.searchLocalIndex({
        query: 'vegetarian súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(vegRes.confirmedRestaurantCount).toBe(2);
      expect(vegRes.restaurants.map((r) => r.name)).not.toContain(
        'Cha Ca Long Phung',
      );
    } finally {
      idx.close();
      cache.close();
      fixture.cleanup();
    }
  });
});
