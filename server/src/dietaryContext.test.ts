import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { DishExpansion, VerifiedRestaurant } from '../../shared/types.js';
import { buildDishKey, DishCacheDb } from './db/cache.js';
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
  findVariantMatchesInText,
} from './services/dishMatcher.js';
import {
  computeDishSignatureHash,
  computeL2NormInt8,
  LocalMenuIndex,
  STAGE_B_RUBRIC_VERSION,
  type StageBCandidateInput,
} from './services/localMenuIndex.js';
import { getMockRestaurantsForQuery } from './services/mockData.js';
import type { CandidatePlace } from './services/places.js';
import { hydrateLocalRestaurants } from './services/placesHydrator.js';
import {
  verifyCandidateWave as verifyCandidateWaveRaw,
  type VerifyWaveOptions,
} from './services/verifier.js';
import {
  detectVegetarianContext,
  evaluateDietaryMismatch,
  parseDietaryTags,
  queryImpliesAnimalProtein,
  queryRequestsVegetarianOrVegan,
} from './utils/dietaryContext.js';

const verifyCandidateWave = async (
  opts: VerifyWaveOptions,
): Promise<VerifiedRestaurant[]> =>
  (await verifyCandidateWaveRaw(opts)).results;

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

    const tofuDishAtMeatRestaurant = detectVegetarianContext({
      dishName: 'Bún Đậu Mắm Tôm',
      description: 'Crispy tofu, pork, and fermented shrimp paste',
      restaurantName: 'Bun Dau Mam Tom House',
    });
    expect(tofuDishAtMeatRestaurant.isVegetarian).toBe(false);

    const tofuDeli = detectVegetarianContext({
      dishName: 'Bún Đậu Mắm Tôm',
      description: 'Crispy tofu, pork, and fermented shrimp paste',
      restaurantName: 'Dong Phuong Tofu',
    });
    expect(tofuDeli.isVegetarianRestaurant).toBe(true);
    expect(tofuDeli.isVegetarian).toBe(true);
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

describe('Round 2 regressions — precision, cache isolation, multi-dish, verifier & mockData', () => {
  it('fixes bo de, CJK restaurant names, mock-meat false positives, blood orange, and canh chua ca', () => {
    // 1A: diacritic-preserved Bồ Đề vs meat restaurants Lẩu Bò Dê / Phở Bò Đệ Nhất
    expect(
      detectVegetarianContext({
        dishName: 'Lẩu Bò Thập Cẩm',
        restaurantName: 'Lẩu Bò Dê',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Phở Bò Tái Nạm',
        restaurantName: 'Phở Bò Đệ Nhất',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Súp Măng Cua',
        restaurantName: 'Nhà Hàng Bồ Đề',
      }).isVegetarianRestaurant,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Súp Măng Cua',
        restaurantName: 'Bo De Vegetarian',
      }).isVegetarianRestaurant,
    ).toBe(true);

    // 1E: tightened CJK restaurant regex avoids non-veg parlors with 斋/元素
    expect(
      detectVegetarianContext({
        dishName: '红烧牛肉面',
        restaurantName: '老北京茶斋',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: '蟹肉羹',
        restaurantName: '元素餐厅',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: '蟹肉羹',
        restaurantName: '妙善素食',
      }).isVegetarianRestaurant,
    ).toBe(true);

    // 1B: Soy Chicken, Mushroom Crab Soup, Imitation Crab (surimi) are NOT vegetarian/mock-meat
    for (const nonVegDish of [
      'Soy Chicken',
      'Soy Duck',
      'Mushroom Chicken',
      'Mushroom Crab Soup',
      'Imitation Crab',
      'Imitation Crab Soup',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: nonVegDish,
          restaurantName: 'Harbor Seafood',
        }).isVegetarian,
        nonVegDish,
      ).toBe(false);
      expect(queryRequestsVegetarianOrVegan(nonVegDish), nonVegDish).toBe(false);
    }

    // Genuine mock-meat prefixes still trigger mock-meat detection
    for (const mockDish of [
      'Mock Crab Soup',
      'Faux Duck',
      'Soy Protein Beef',
      'Textured Soy Chicken',
      'Tofu Duck',
      'Konjac Shrimp',
      'Asparagus and Veggie Crab Soup',
    ]) {
      const ctx = detectVegetarianContext({
        dishName: mockDish,
        restaurantName: 'Golden Wok',
      });
      expect(ctx.isVegetarian, mockDish).toBe(true);
      expect(ctx.isMockMeat, mockDish).toBe(true);
    }

    // 1E: blood orange is not animal protein; unaccented canh chua ca is animal protein
    expect(queryImpliesAnimalProtein('blood orange sorbet')).toBe(false);
    expect(queryImpliesAnimalProtein('pork blood congee')).toBe(true);
    expect(queryImpliesAnimalProtein('canh chua ca')).toBe(true);
  });

  it('handles mixed meat + veggie dishes/queries and compound optional veg phrases cleanly', () => {
    // 1C: Mixed meat + veggie dishes are NOT vegetarian
    for (const mixedDish of [
      'Crab & Veggie Soup',
      'Chicken and Veggie Soup',
      'Beef & Veggie Stir Fry',
      'Beef w/ Veggie',
      'Beef w/ Veggies',
      'Veggie & Crab Soup',
      'Veggie & Beef Stir Fry',
      'Veggie and Shrimp Stir Fry',
      'Grilled Chicken with Mixed Veggies',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: mixedDish,
          restaurantName: 'Harbor Seafood',
        }).isVegetarian,
        mixedDish,
      ).toBe(false);
    }

    expect(
      evaluateDietaryMismatch({
        rawQuery: 'crab soup',
        candidate: {
          dishName: 'Crab & Veggie Soup',
          restaurantName: 'Harbor Seafood',
        },
      }).alignment,
    ).toBe('neutral');

    // 1C: Mixed meat + veggie queries do NOT request vegetarian mode
    for (const nonVegQuery of [
      'beef with veggies',
      'chicken and mixed veggies',
      'pho with extra veggies',
      'crab & veggie soup',
      'veggie & beef stir fry',
    ]) {
      expect(queryRequestsVegetarianOrVegan(nonVegQuery), nonVegQuery).toBe(false);
    }
    expect(
      evaluateDietaryMismatch({
        rawQuery: 'beef with veggies',
        canonicalQueryName: 'beef',
        modifiers: ['veggies'],
        candidate: {
          dishName: 'Beef with Mixed Veggies',
          restaurantName: 'Golden Wok',
        },
      }).alignment,
    ).toBe('neutral');

    // Positive veggie queries remain true
    for (const vegQuery of [
      'veggie crab soup',
      'veggie pho',
      'veggie burger',
      'vegetarian crab soup',
    ]) {
      expect(queryRequestsVegetarianOrVegan(vegQuery), vegQuery).toBe(true);
    }

    // 1D: Compound optional-veg phrases on description AND title fields
    expect(
      detectVegetarianContext({
        dishName: 'Crab Soup',
        description: 'Real crab soup. Vegetarian/vegan option available.',
        restaurantName: 'Saigon Grill',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Crab Soup',
        description: 'Real crab soup. Vegetarian / Vegan upon request.',
        restaurantName: 'Saigon Grill',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Noodle Soup',
        description: 'Choice of Chicken / Vegetarian',
        restaurantName: 'Noodle House',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Súp Cua (Vegetarian Option)',
        restaurantName: 'Saigon Grill',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Pho (Beef or Vegan)',
        restaurantName: 'Pho House',
      }).isVegetarian,
    ).toBe(false);
    // Bilingual slash-separated vegetarian title remains vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Súp Măng Cua / Vegetarian Crab Soup',
        restaurantName: 'Saigon Grill',
      }).isVegetarian,
    ).toBe(true);
  });

  it('isolates tonal cơm chay vs cơm cháy in dish_expansions, Stage B cache, and signature hashes', async () => {
    // 2B: tonal signature hash isolation & nativeName isolation
    expect(
      computeDishSignatureHash({
        rawName: 'Cơm Cháy',
        canonicalName: 'Cơm Cháy',
      }),
    ).not.toBe(
      computeDishSignatureHash({
        rawName: 'Cơm Chay',
        canonicalName: 'Cơm Chay',
      }),
    );

    expect(
      computeDishSignatureHash({
        rawName: 'Crab & Asparagus Soup',
        canonicalName: 'Crab Soup',
        nativeName: 'Súp Măng Cua',
      }),
    ).not.toBe(
      computeDishSignatureHash({
        rawName: 'Crab & Asparagus Soup',
        canonicalName: 'Crab Soup',
        nativeName: 'Súp Măng Cua Chay',
      }),
    );

    // 2A: dish_expansions cache isolation between cơm cháy and cơm chay
    const expCache = new DishCacheDb(':memory:', 60_000);
    try {
      const crispy = await expandDishQuery('cơm cháy', expCache, { skipLlm: true });
      const vegRice = await expandDishQuery('cơm chay', expCache, { skipLlm: true });
      expect(crispy.expansion.rawQuery).toBe('cơm cháy');
      expect(vegRice.expansion.rawQuery).toBe('cơm chay');
      expect(vegRice.fromCache).toBe(false);
      expect(vegRice.expansion.canonicalName).not.toBe('cơm cháy');
    } finally {
      expCache.close();
    }

    // 2A + 2B: End-to-end LocalMenuIndex isolation for cơm chay vs cơm cháy & native_name
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r2-cache-'));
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
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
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
      const insertSpot = (
        restName: string,
        raw: string,
        canon: string,
        nativeName: string,
        desc: string,
        category = 'Soups',
        dietaryTags = '[]',
        vec = [100, 10, 0, 0],
      ) => {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', 37.3382, -121.8863, 'official_site') RETURNING id`,
          )
          .get(restName) as { id: number };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, dietary_tags, is_addon, source_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, raw, canon, nativeName, category, desc, dietaryTags) as {
          id: number;
        };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, ?, ?, '', ?)`,
        ).run(d.id, raw, canon, nativeName, desc, dietaryTags);
        const v = new Int8Array(vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-${d.id}`,
          new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
          computeL2NormInt8(v),
        );
      };

      insertSpot(
        'Saigon Crispy Rice House',
        'Cơm Cháy Chà Bông',
        'Crispy Scorched Rice',
        'Cơm Cháy Chà Bông',
        'Crispy scorched rice topped with pork floss',
        'Appetizers',
        '[]',
        [100, 0, 0, 0],
      );
      insertSpot(
        'Lotus Vegetarian Kitchen',
        'Cơm Chay Thập Cẩm',
        'Vegetarian Rice',
        'Cơm Chay Thập Cẩm',
        'Assorted vegetarian rice plate',
        'Entrees',
        '["vegetarian"]',
        [100, 0, 0, 0],
      );
      // Identical English dish names differing ONLY in native_name
      insertSpot(
        'Saigon Harbor Kitchen',
        'Crab & Asparagus Soup',
        'Crab Soup',
        'Súp Măng Cua',
        'Thickened crab and asparagus soup',
        'Soups',
        '[]',
        [0, 100, 0, 0],
      );
      insertSpot(
        'Golden Lotus Bistro',
        'Crab & Asparagus Soup',
        'Crab Soup',
        'Súp Măng Cua Chay',
        'Thickened crab and asparagus soup',
        'Soups',
        '[]',
        [0, 120, 0, 0],
      );
      // Non-veg restaurant where vegetarian context comes ONLY from dietary_tags
      insertSpot(
        'Saigon Kitchen',
        'Súp Măng Cua',
        'Crab Soup',
        '',
        'House bamboo shoot soup',
        'Soups',
        '["vegetarian"]',
        [0, 110, 0, 0],
      );
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    let stageBCalls = 0;
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async () => null,
      hydeFn: async () => null,
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        stageBCalls += 1;
        const isRiceQuery = rawQuery.toLowerCase().includes('cơm');
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          const isRiceDish = c.rawName.toLowerCase().includes('cơm');
          verdicts.set(
            c.signatureHash,
            isRiceQuery === isRiceDish ? 'exact' : 'reject',
          );
        }
        return { verdicts, modelId: 'test-stage-b' };
      },
    });

    try {
      const vegRiceRes = await idx.searchLocalIndex({
        query: 'cơm chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(vegRiceRes.restaurants.map((r) => r.name)).toEqual([
        'Lotus Vegetarian Kitchen',
      ]);

      // Searching cơm cháy on the SAME warm cache must NOT reuse cơm chay verdicts
      const crispyRiceRes = await idx.searchLocalIndex({
        query: 'cơm cháy',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(stageBCalls).toBe(2);
      expect(crispyRiceRes.stageBCacheHits).toBe(0);
      expect(crispyRiceRes.restaurants.map((r) => r.name)).toContain(
        'Saigon Crispy Rice House',
      );

      // Identical English dishes differing only in native_name must NOT collide
      const crabRes = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(crabRes.restaurants[0].name).toBe('Saigon Harbor Kitchen');
      expect(crabRes.restaurants[0].matchTier).toBe('confirmed_menu');
      expect(
        crabRes.restaurants.find((r) => r.name === 'Golden Lotus Bistro')
          ?.matchTier,
      ).toBe('similar_dish');

      const vegCrabRes = await idx.searchLocalIndex({
        query: 'súp cua chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      const vegCrabNames = vegCrabRes.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      expect(vegCrabNames).toContain('Golden Lotus Bistro');
      expect(vegCrabNames).toContain('Saigon Kitchen');
      expect(vegCrabNames).not.toContain('Saigon Harbor Kitchen');

      // 2F: placesHydrator sets modifierMatch = true from dietary_tags alone
      const saigonKitchen = vegCrabRes.restaurants.find(
        (r) => r.name === 'Saigon Kitchen',
      )!;
      expect(saigonKitchen.matchedDishes[0].dietaryTags).toContain('vegetarian');
      const hydrated = await hydrateLocalRestaurants([saigonKitchen], cache, {
        skipNetwork: true,
        modifiers: ['chay'],
      });
      expect(hydrated.restaurants[0].evidence.modifierMatch).toBe(true);
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on strict-AND veg queries without animal keywords, handles mixed selectedDishes, and orders mixed-menu winningItems by dietary alignment', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r2-local-'));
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
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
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
        dishes: Array<{
          raw: string;
          canon: string;
          desc: string;
          vec: number[];
        }>,
      ) => {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', 37.3382, -121.8863, 'official_site') RETURNING id`,
          )
          .get(restName) as { id: number };
        for (const dish of dishes) {
          const d = db
            .prepare(
              `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, source_url)
               VALUES (?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
            )
            .get(r.id, dish.raw, dish.canon, dish.desc) as { id: number };
          db.prepare(
            `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
             VALUES (?, ?, ?, '', ?, '', '')`,
          ).run(d.id, dish.raw, dish.canon, dish.desc);
          const v = new Int8Array(dish.vec);
          db.prepare(
            `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
             VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
          ).run(
            d.id,
            `h-${d.id}`,
            new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
            computeL2NormInt8(v),
          );
        }
      };

      addSpot('Merit Vegan', [
        {
          raw: 'Pho',
          canon: 'Pho',
          desc: 'Aromatic herbal rice noodle soup',
          vec: [100, 0, 0, 0],
        },
      ]);
      addSpot('Pho Saigon Regular', [
        {
          raw: 'House Special Pho',
          canon: 'Pho',
          desc: 'Traditional rice noodle soup',
          vec: [100, 0, 0, 0],
        },
      ]);
      addSpot('Chiang Mai Street Kitchen', [
        {
          raw: 'Pad Thai',
          canon: 'Pad Thai',
          desc: 'Stir fried rice noodles with egg and peanuts',
          vec: [0, 100, 0, 0],
        },
      ]);
      addSpot('DiLac Vegetarian Cuisine', [
        {
          raw: 'Súp Măng Cua',
          canon: 'Crab & Asparagus Soup',
          desc: 'Silky crab and asparagus soup',
          vec: [0, 0, 100, 0],
        },
        {
          raw: 'Bánh Bèo Chén',
          canon: 'Bánh Bèo',
          desc: 'Steamed rice cakes with crispy shallots',
          vec: [0, 0, 0, 100],
        },
      ]);
      addSpot('Harbor Cantonese Seafood', [
        {
          raw: 'Vegetarian Crab & Sweet Corn Soup',
          canon: 'Vegetarian Crab Corn Soup',
          desc: 'Vegetarian crab & sweet corn soup',
          vec: [0, 0, 125, 0],
        },
        {
          raw: 'Crab & Sweet Corn Soup',
          canon: 'Crab & Sweet Corn Soup',
          desc: 'Real crab meat & sweet corn soup',
          vec: [0, 0, 90, 0],
        },
      ]);
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const qCrabVec = new Int8Array([0, 0, 120, 0]);

    // 2C: Stage B unavailable -> strict-AND fails closed on unmarked non-veg dishes for vegan pho / vegan pad thai
    const failingIdx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async () => null,
      hydeFn: async () => null,
      stageBClassifyFn: async () => null,
    });

    try {
      const veganPho = await failingIdx.searchLocalIndex({
        query: 'vegan pho',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(veganPho.restaurants.map((r) => r.name)).toEqual(['Merit Vegan']);

      const veganPadThai = await failingIdx.searchLocalIndex({
        query: 'vegan pad thai',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(veganPadThai.restaurants).toHaveLength(0);
    } finally {
      failingIdx.close();
    }

    // 2D + 2E: Mixed selectedDishes & winningItems alignment sort
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async () => ({
        vector: qCrabVec,
        l2Norm: computeL2NormInt8(qCrabVec),
      }),
      hydeFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          if (c.rawName.includes('Corn')) {
            verdicts.set(c.signatureHash, 'similar');
          } else {
            verdicts.set(c.signatureHash, 'exact');
          }
        }
        return { verdicts, modelId: 'test-stage-b' };
      },
    });

    try {
      // 2D: selectedDishes = ['Súp Cua', 'Bánh Bèo'] keeps DiLac's Bánh Bèo Chén as confirmed_menu
      const multiRes = await idx.searchLocalIndex({
        query: 'vietnamese snacks',
        dishes: ['Súp Cua', 'Bánh Bèo'],
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      const dilac = multiRes.restaurants.find(
        (r) => r.name === 'DiLac Vegetarian Cuisine',
      );
      expect(dilac?.matchTier).toBe('confirmed_menu');
      expect(dilac?.matchedDishes[0].name).toBe('Bánh Bèo Chén');

      // 2E: Harbor Cantonese Seafood puts real "Crab & Sweet Corn Soup" ahead of veg version
      const crabRes = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      const harbor = crabRes.restaurants.find(
        (r) => r.name === 'Harbor Cantonese Seafood',
      );
      expect(harbor?.matchedDishes[0].name).toBe('Crab & Sweet Corn Soup');
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports isVibe in dishMatcher and multi-hit menu matching without adjacent-line bleed', () => {
    // 3C: Vibe query does not downgrade Loving Hut Xiao Long Bao
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Xiao Long Bao',
        snippet: 'Xiao Long Bao — hot soup dumplings $14',
        variants: [
          'súp cua',
          'sup cua',
          'crab asparagus soup',
          'crab soup',
          'bún bò huế',
          'khao soi',
          'xiao long bao',
          'soup dumplings',
        ],
        relatedCousins: [],
        restaurantName: 'Loving Hut',
        rawQuery: 'warm comforting soup',
        canonicalQueryName: 'Warm Comforting Soup',
        modifiers: ['warm', 'comforting'],
        isVibe: true,
      }),
    ).toBe('confirmed_menu');

    const finalizedVibe = finalizeGroundedEvidence({
      item: {
        placeId: 'p-loving-hut',
        tier: 'confirmed_menu',
        matchedItemName: 'Xiao Long Bao',
        price: '$14',
        snippet: 'Xiao Long Bao — hot soup dumplings $14',
        sourceUrl: 'https://lovinghut.example.com/menu',
        sourceLabel: 'Official Menu',
        sourceType: 'official_menu',
      },
      candidateName: 'Loving Hut',
      variants: ['súp cua', 'crab soup', 'bún bò huế', 'xiao long bao'],
      relatedCousins: [],
      citations: [{ url: 'https://lovinghut.example.com/menu', title: 'Loving Hut' }],
      rawQuery: 'warm comforting soup',
      canonicalQueryName: 'Warm Comforting Soup',
      isVibe: true,
    });
    expect(finalizedVibe.tier).toBe('confirmed_menu');

    // 3B: findVariantMatchesInText returns distinct matches without adjacent-line bleed
    const mixedMenu = [
      'SOUPS',
      'Súp Măng Cua Chay — $11.95',
      'Súp Măng Cua — $12.95',
    ].join('\n');
    const hits = findVariantMatchesInText(mixedMenu, ['súp măng cua', 'súp cua']);
    expect(hits).toHaveLength(2);
    expect(hits[0].snippet).toBe('Súp Măng Cua Chay — $11.95');
    expect(hits[1].snippet).toBe('Súp Măng Cua — $12.95');
  });

  it('guards verifier Step 2C cousins, multi-dish menus/reviews, stale cache hits, and vegetarian broad cuisine queries', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const makeCandidate = (
      overrides: Partial<CandidatePlace> & { placeId: string; name: string },
    ): CandidatePlace => ({
      address: '100 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 1.2,
      rating: 4.5,
      ratingCount: 200,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?q=test',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      ...overrides,
    });

    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/harbor-cousin',
        '<html><body><h1>Menu</h1><p>Crab and Corn Soup - $16.50</p><p>Crab Meat Fish Maw Soup - $22.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/mixed-bistro',
        '<html><body><h1>Menu</h1><p>Súp Măng Cua Chay — $11.95</p><p>Súp Măng Cua — $12.95</p></body></html>',
      ],
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const html = htmlByUrl.get(url);
        if (!html) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    try {
      const counters = { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 };

      // 3A: Step 2C blocks non-veg relatedCousins on "súp cua chay"
      const vegExpansion: DishExpansion = {
        rawQuery: 'súp cua chay',
        queryType: 'dish',
        canonicalName: 'Súp Cua',
        variants: ['súp măng cua', 'súp cua', 'crab soup'],
        modifiers: ['chay'],
        inferredCuisine: 'Vietnamese',
        relatedCousins: ['crab and corn soup', 'crab meat fish maw soup'],
        openLateRequested: false,
        searchQueries: ['vegetarian Súp Cua restaurant'],
      };
      const emptyGroundingBatchFn = async ({
        candidates: cands,
      }: {
        candidates: Array<{ placeId: string }>;
      }) => ({
        matches: new Map(),
        respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
        succeeded: true,
      });

      const step2cResults = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-harbor-2c',
            name: 'Harbor Cantonese Seafood',
            websiteUri: 'https://93.184.216.34/harbor-cousin',
          }),
        ],
        expansion: vegExpansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(step2cResults[0].evidence.tier).toBe('cuisine_only');

      // 3B: Mixed menu containing BOTH "Súp Măng Cua Chay" (first) and "Súp Măng Cua" (second)
      const nonVegExpansion: DishExpansion = {
        rawQuery: 'súp cua',
        queryType: 'dish',
        canonicalName: 'Súp Cua',
        variants: ['súp măng cua', 'súp cua', 'crab soup'],
        modifiers: [],
        inferredCuisine: 'Vietnamese',
        relatedCousins: ['crab and corn soup'],
        openLateRequested: false,
        searchQueries: ['Súp Cua restaurant'],
      };
      const mixedNonVeg = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-mixed-menu',
            name: 'Saigon Mixed Bistro',
            websiteUri: 'https://93.184.216.34/mixed-bistro',
          }),
        ],
        expansion: nonVegExpansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(mixedNonVeg[0].evidence.tier).toBe('confirmed_menu');
      expect(mixedNonVeg[0].evidence.snippet).toBe('Súp Măng Cua — $12.95');

      const mixedVeg = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-mixed-menu',
            name: 'Saigon Mixed Bistro',
            websiteUri: 'https://93.184.216.34/mixed-bistro',
          }),
        ],
        expansion: vegExpansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(mixedVeg[0].evidence.tier).toBe('confirmed_menu');
      expect(mixedVeg[0].evidence.snippet).toBe('Súp Măng Cua Chay — $11.95');
      expect(mixedVeg[0].evidence.modifierMatch).toBe(true);

      // 3B: Multi-hit reviews (first review mentions chay, second mentions real crab soup)
      const reviewMixed = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-mixed-reviews',
            name: 'Pho Palace',
            reviews: [
              { text: 'They offer Súp Măng Cua Chay on Fridays.' },
              { text: 'Best real Súp Măng Cua with crab meat in San Jose!' },
            ],
          }),
        ],
        expansion: nonVegExpansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(reviewMixed[0].evidence.tier).toBe('mentioned');
      expect(reviewMixed[0].evidence.snippet).toContain('Best real Súp Măng Cua');

      // 3D: Stale live verification cache guardrail downgrades/rejects mismatched cached rows
      await cache.setVerification(
        'p-stale-dilac',
        'Súp Cua',
        {
          tier: 'confirmed_menu',
          matchedItemName: 'Súp Măng Cua',
          price: '$13.95',
          snippet: 'Súp Măng Cua — Crab & Asparagus Soup',
          sourceUrl: 'https://dilac.example.com',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
          modifierMatch: false,
          verifiedAt: Date.now(),
          fromCache: false,
        },
        [],
      );
      const guardedStale = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-stale-dilac',
            name: 'DiLac Vegetarian Cuisine',
          }),
        ],
        expansion: nonVegExpansion,
        cache,
        refresh: false,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(guardedStale[0].evidence.tier).toBe('similar_dish');

      // 3E: Broad cuisine + vegetarian modifier ("vegetarian vietnamese")
      const vegCuisineExp = await expandDishQuery('vegetarian vietnamese', cache, {
        skipLlm: true,
      });
      expect(vegCuisineExp.expansion.queryType).toBe('cuisine');
      expect(vegCuisineExp.expansion.searchQueries[0].toLowerCase()).toContain(
        'vegetarian',
      );
      const vegCuisineResults: VerifiedRestaurant[] = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-dilac-cuisine',
            name: 'DiLac Vegetarian Cuisine',
          }),
          makeCandidate({
            placeId: 'p-pho-beef-cuisine',
            name: 'Pho Saigon Beef Noodle',
          }),
        ],
        expansion: vegCuisineExp.expansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(
        vegCuisineResults.find((r) => r.placeId === 'p-dilac-cuisine')?.evidence
          .tier,
      ).toBe('confirmed_menu');
      expect(
        vegCuisineResults.find((r) => r.placeId === 'p-dilac-cuisine')?.evidence
          .modifierMatch,
      ).toBe(true);
      expect(
        vegCuisineResults.find((r) => r.placeId === 'p-pho-beef-cuisine')
          ?.evidence.tier,
      ).toBe('cuisine_only');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });

  it('guards mockData.ts so súp cua chay never confirms non-veg crab soup while súp cua keeps real crab soup #1', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const nonVegExp = await expandDishQuery('súp cua', cache, { skipLlm: true });
      const nonVegMock = getMockRestaurantsForQuery({
        expansion: nonVegExp.expansion,
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 15,
      });
      expect(nonVegMock[0].name).toBe('Phở Hà Nội — Story Rd');
      expect(nonVegMock[0].evidence.tier).toBe('confirmed_menu');

      const vegExp = await expandDishQuery('súp cua chay', cache, { skipLlm: true });
      const vegMock = getMockRestaurantsForQuery({
        expansion: vegExp.expansion,
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 15,
      });
      expect(
        vegMock.filter((r) => r.evidence.tier !== 'cuisine_only'),
      ).toHaveLength(0);
    } finally {
      cache.close();
    }
  });
});

describe('Round 3 regressions — mixed meat+veggie pipeline, verifier self-contamination, cache isolation, broad veg cuisine, fail-closed live veg, selectedDishes & line bleed', () => {
  it('1 & 6: keeps mixed meat+veggie queries non-veg through extractModifiersFromQuery and preserves meatless Tofu/Mushroom & Veggie dishes', async () => {
    // 1: extractModifiersFromQuery + queryRequestsVegetarianOrVegan pipeline
    for (const mixedQuery of [
      'beef with veggie',
      'beef w/ veggie',
      'beef w/veggie',
      'pho with mixed veggie',
      'crab soup with veggie',
      'veggie & crab soup',
      'veggie and shrimp stir fry',
      'veggie/crab soup',
    ]) {
      const extracted = extractModifiersFromQuery(mixedQuery);
      expect(
        queryRequestsVegetarianOrVegan(mixedQuery, extracted.modifiers),
        mixedQuery,
      ).toBe(false);
    }

    expect(extractModifiersFromQuery('veggie & crab soup')).toMatchObject({
      baseQuery: 'veggie & crab soup',
      modifiers: [],
    });
    expect(extractModifiersFromQuery('veggie and shrimp stir fry')).toMatchObject({
      baseQuery: 'veggie and shrimp stir fry',
      modifiers: [],
    });
    // Positive veggie queries remain vegetarian through modifier extraction
    for (const vegQuery of [
      'veggie crab soup',
      'veggie pho',
      'veggie & tofu pho',
      'tofu & veggie pho',
      'pho with vegetarian broth',
    ]) {
      const extracted = extractModifiersFromQuery(vegQuery);
      expect(
        queryRequestsVegetarianOrVegan(vegQuery, extracted.modifiers),
        vegQuery,
      ).toBe(true);
    }
    expect(queryRequestsVegetarianOrVegan('', ['veggie'])).toBe(true);
    expect(queryRequestsVegetarianOrVegan('pho', ['vegan'])).toBe(true);

    // 6: Meatless "& Veggie" / "and Veggie" stay vegetarian; meat "Crab/Veggie" & "Beef w/Veggie" stay non-veg
    for (const meatlessVeggie of [
      'Tofu & Veggie Pho',
      'Tofu and Veggie Soup',
      'Mushroom & Veggie Pho',
      'Veggie & Tofu Pho',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: meatlessVeggie,
          restaurantName: 'Pho House',
        }).isVegetarian,
        meatlessVeggie,
      ).toBe(true);
    }
    for (const meatVeggie of [
      'Crab/Veggie Soup',
      'Crab / Veggie Soup',
      'Veggie/Crab Soup',
      'Crab & Veggie Soup',
      'Chicken and Veggie Soup',
      'Beef & Veggie Stir Fry',
      'Beef w/Veggie',
      'Beef w/ Veggie',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: meatVeggie,
          restaurantName: 'Harbor Seafood',
        }).isVegetarian,
        meatVeggie,
      ).toBe(false);
    }
    // Mock-meat compound after slash/and still stays vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Crab Soup / Veggie Crab Soup',
        restaurantName: 'Saigon Grill',
      }).isVegetarian,
    ).toBe(true);

    // End-to-end LocalMenuIndex: mixed meat+veggie queries confirm real meat/crab dishes,
    // and strict-AND vegan pho rescues "Tofu & Veggie Pho"
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r3-veggie-'));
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
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
        );
      `);
      const insert = (rest: string, raw: string, canon: string, desc: string) => {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', 37.3382, -121.8863, 'official_site') RETURNING id`,
          )
          .get(rest) as { id: number };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, source_url)
             VALUES (?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, raw, canon, desc) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, '', ?, '', '')`,
        ).run(d.id, raw, canon, desc);
      };

      insert('Golden Wok', 'Beef with Veggie', 'Beef with Veggie', 'Wok seared beef with mixed veggies');
      insert('Harbor Seafood', 'Veggie & Crab Soup', 'Crab & Veggie Soup', 'Real crab meat soup with seasonal veggies');
      insert('DiLac Vegetarian Cuisine', 'Veggie Crab Soup', 'Vegetarian Crab Soup', 'Mock crab soup with tofu and asparagus');
      insert('Pho House', 'Tofu & Veggie Pho', 'Tofu & Veggie Pho', 'Rice noodle soup with tofu and vegetables');
      insert('Pho Saigon', 'House Special Pho', 'Pho', 'Traditional rice noodle soup');
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async () => null,
      hydeFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-stage-b',
      }),
    });
    const strictAndIdx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async () => null,
      hydeFn: async () => null,
      stageBClassifyFn: async () => null,
    });

    try {
      const beefRes = await idx.searchLocalIndex({
        query: 'beef with veggie',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(beefRes.restaurants[0]?.name).toBe('Golden Wok');
      expect(beefRes.restaurants[0]?.matchTier).toBe('confirmed_menu');

      const crabVeggieRes = await idx.searchLocalIndex({
        query: 'veggie & crab soup',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(crabVeggieRes.restaurants[0]?.name).toBe('Harbor Seafood');
      expect(crabVeggieRes.restaurants[0]?.matchTier).toBe('confirmed_menu');
      expect(
        crabVeggieRes.restaurants.find((r) => r.name === 'DiLac Vegetarian Cuisine')
          ?.matchTier,
      ).toBe('similar_dish');

      // Strict-AND rescue for "vegan pho" rescues "Tofu & Veggie Pho" and rejects unmarked "House Special Pho"
      const veganPhoRes = await strictAndIdx.searchLocalIndex({
        query: 'vegan pho',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(veganPhoRes.restaurants.map((r) => r.name)).toEqual(['Pho House']);
    } finally {
      idx.close();
      strictAndIdx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2, 3, 4, 5 & 8: prevents verifier hit.variant self-contamination, isolates verifications cache, allows veg vietnamese noodles, fails closed on live veg queries, and stops adjacent-item bleed', async () => {
    // 3: buildDishKey isolates tonal cơm chay vs cơm cháy while preserving non-veg keys
    expect(buildDishKey('cơm chay', [])).not.toBe(buildDishKey('cơm cháy', []));
    expect(buildDishKey('cơm cháy', [])).toBe('com_chay');
    expect(buildDishKey('Súp Cua', ['open late'])).toBe('sup_cua');

    // 8: buildLineMatch prevents adjacent vegetarian item bleed when current line has a price and line+2 has a price
    const adjacentMenu = [
      'Súp Măng Cua - $14.00',
      'Chả Giò Chay',
      '$9.00',
    ].join('\n');
    const lineHits = findVariantMatchesInText(adjacentMenu, ['súp măng cua', 'súp cua']);
    expect(lineHits).toHaveLength(1);
    expect(lineHits[0].snippet).toBe('Súp Măng Cua - $14.00');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: null,
        snippet: lineHits[0].snippet,
        variants: ['súp măng cua', 'súp cua'],
        relatedCousins: [],
        restaurantName: 'Saigon Grill',
        rawQuery: 'súp cua',
        canonicalQueryName: 'Súp Cua',
        modifiers: [],
      }),
    ).toBe('confirmed_menu');

    // 5: classifyGroundedDishMatch fails closed for "vegan pho" on unmarked "House Pho"
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'House Pho',
        snippet: 'House Pho - $14.00 slow-simmered broth with rice noodles',
        variants: ['pho'],
        relatedCousins: [],
        restaurantName: 'Pho Saigon',
        rawQuery: 'vegan pho',
        canonicalQueryName: 'pho',
        modifiers: ['vegan'],
      }),
    ).toBe('cuisine_only');

    // 4: finalizeGroundedEvidence allows vegetarian noodle dishes on broad veg cuisine ("vegetarian vietnamese")
    const finalizedVegPho = finalizeGroundedEvidence({
      item: {
        placeId: 'p-pho-saigon',
        tier: 'confirmed_menu',
        matchedItemName: 'Vegetarian Pho',
        price: '$14.00',
        snippet: 'Vegetarian Pho - $14.00',
        sourceUrl: 'https://phosaigon.example.com/menu',
        sourceLabel: 'Official Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
      candidateName: 'Pho Saigon',
      variants: [
        'vegetarian Vietnamese',
        'vegan Vietnamese',
        'vegetarian',
        'vegan',
        'chay',
        'plant-based',
      ],
      relatedCousins: [],
      citations: [{ url: 'https://phosaigon.example.com/menu', title: 'Pho Saigon' }],
      rawQuery: 'vegetarian vietnamese',
      canonicalQueryName: 'Vietnamese',
      modifiers: ['vegetarian'],
      isCuisine: true,
    });
    expect(finalizedVegPho.tier).toBe('confirmed_menu');

    const cache = new DishCacheDb(':memory:', 60_000);
    const makeCandidate = (
      overrides: Partial<CandidatePlace> & { placeId: string; name: string },
    ): CandidatePlace => ({
      address: '100 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 1.2,
      rating: 4.5,
      ratingCount: 200,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?q=test',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      ...overrides,
    });

    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/com-chay-pork',
        '<html><body><h1>Menu</h1><p>Cơm Cháy Kho Quẹt - $15.00 Crispy scorched rice with pork cracklings dipping sauce</p></body></html>',
      ],
      [
        'https://93.184.216.34/pho-saigon-veg',
        '<html><body><h1>Menu</h1><p>Phở Chay - $14.00</p><p>Vegan Pho - $14.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/pho-saigon-house',
        '<html><body><h1>Menu</h1><p>House Pho - $14.00 Traditional rice noodle soup with herbs</p></body></html>',
      ],
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const html = htmlByUrl.get(url);
        if (!html) return new Response('Not Found', { status: 404 });
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const emptyGroundingBatchFn = async ({
      candidates: cands,
    }: {
      candidates: Array<{ placeId: string }>;
    }) => ({
      matches: new Map(),
      respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
      succeeded: true,
    });

    try {
      const counters = { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 };

      // 2: "cơm chay" must NOT confirm pork "Cơm Cháy Kho Quẹt" in Step 2A HTML or Step 3 reviews
      const comChayExp = await expandDishQuery('cơm chay', cache, { skipLlm: true });
      const comChayHtml = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-saigon-street',
            name: 'Saigon Street Eats',
            websiteUri: 'https://93.184.216.34/com-chay-pork',
          }),
        ],
        expansion: comChayExp.expansion,
        cache,
        refresh: false,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(comChayHtml[0].evidence.tier).toBe('cuisine_only');

      const comChayReview = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-crispy-rice',
            name: 'Saigon Crispy Rice House',
            reviews: [
              {
                text: 'Their Cơm Cháy Chà Bông with pork floss is super crunchy and addictive!',
              },
            ],
          }),
        ],
        expansion: comChayExp.expansion,
        cache,
        refresh: false,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(comChayReview[0].evidence.tier).toBe('cuisine_only');

      // 3: Warm verifications cache for "cơm chay" must NOT poison subsequent "cơm cháy" lookup
      const comChayBurntExp = await expandDishQuery('cơm cháy', cache, {
        skipLlm: true,
      });
      const prevCacheHits = counters.cacheHits;
      const comChayBurntReview = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-crispy-rice',
            name: 'Saigon Crispy Rice House',
            reviews: [
              {
                text: 'Their Cơm Cháy Chà Bông with pork floss is super crunchy and addictive!',
              },
            ],
          }),
        ],
        expansion: comChayBurntExp.expansion,
        cache,
        refresh: false,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(counters.cacheHits).toBe(prevCacheHits);
      expect(comChayBurntReview[0].evidence.tier).toBe('mentioned');

      // 4: "vegetarian vietnamese" confirms Phở Chay / Vegan Pho in HTML menus & reviews
      const vegVietExp = await expandDishQuery('vegetarian vietnamese', cache, {
        skipLlm: true,
      });
      const vegVietHtml = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-pho-saigon-html',
            name: 'Pho Saigon',
            websiteUri: 'https://93.184.216.34/pho-saigon-veg',
          }),
        ],
        expansion: vegVietExp.expansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(vegVietHtml[0].evidence.tier).toBe('confirmed_menu');
      expect(vegVietHtml[0].evidence.modifierMatch).toBe(true);

      const vegVietReview = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-pho-saigon-rev',
            name: 'Pho Saigon',
            reviews: [{ text: 'Their Vegan Pho is amazing!' }],
          }),
        ],
        expansion: vegVietExp.expansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(vegVietReview[0].evidence.tier).toBe('mentioned');
      expect(vegVietReview[0].evidence.modifierMatch).toBe(true);

      // 5: Live pipeline fails closed on "vegan pho" for unmarked "House Pho" (both HTML and stale cache)
      const veganPhoExp = await expandDishQuery('vegan pho', cache, {
        skipLlm: true,
      });
      const veganPhoHtml = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-pho-house-unmarked',
            name: 'Pho Saigon',
            websiteUri: 'https://93.184.216.34/pho-saigon-house',
          }),
        ],
        expansion: veganPhoExp.expansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(veganPhoHtml[0].evidence.tier).toBe('cuisine_only');

      await cache.setVerification(
        'p-pho-stale',
        veganPhoExp.expansion.canonicalName,
        {
          tier: 'confirmed_menu',
          matchedItemName: 'House Pho',
          price: '$14.00',
          snippet: 'House Pho - $14.00 Traditional rice noodle soup with herbs',
          sourceUrl: 'https://phosaigon.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
          modifierMatch: false,
          verifiedAt: Date.now(),
          fromCache: false,
        },
        veganPhoExp.expansion.modifiers,
      );
      const veganPhoStale = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-pho-stale',
            name: 'Pho Saigon',
          }),
        ],
        expansion: veganPhoExp.expansion,
        cache,
        refresh: false,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(veganPhoStale[0].evidence.tier).toBe('cuisine_only');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });

  it('3 & 7: isolates hyde_cache for cơm chay vs cơm cháy and matches heterogeneous selectedDishes per-phrase', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r3-index-'));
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
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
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
      const addDish = (
        rest: string,
        raw: string,
        canon: string,
        desc: string,
        vec: number[],
      ) => {
        let r = db
          .prepare('SELECT id FROM restaurants WHERE name = ?')
          .get(rest) as { id: number } | undefined;
        if (!r) {
          r = db
            .prepare(
              `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
               VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', 37.3382, -121.8863, 'official_site') RETURNING id`,
            )
            .get(rest) as { id: number };
        }
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, source_url)
             VALUES (?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, raw, canon, desc) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, '', ?, '', '')`,
        ).run(d.id, raw, canon, desc);
        const v = new Int8Array(vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-${d.id}`,
          new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
          computeL2NormInt8(v),
        );
      };

      addDish(
        'Harbor Cantonese Seafood',
        'Crab & Sweet Corn Soup',
        'Crab & Sweet Corn Soup',
        'Fresh Dungeness crab with sweet corn egg drop soup',
        [100, 0, 0, 0],
      );
      addDish(
        'DiLac Vegetarian Cuisine',
        'Crab & Sweet Corn Soup',
        'Crab & Sweet Corn Soup',
        'Sweet corn and vegan crab broth',
        [100, 0, 0, 0],
      );
      addDish(
        'Lotus Veg Soup House',
        'Crab & Sweet Corn Soup',
        'Crab & Sweet Corn Soup',
        'Sweet corn and vegan crab broth',
        [100, 0, 0, 0],
      );
      addDish(
        'DiLac Vegetarian Cuisine',
        'Bánh Bèo Chén',
        'Bánh Bèo',
        'Steamed rice cakes with crispy shallots',
        [0, 100, 0, 0],
      );
      addDish(
        'Lotus Vegetarian Kitchen',
        'Cơm Chay Thập Cẩm',
        'Vegetarian Rice',
        'Buddhist vegetarian tofu rice plate',
        [0, 0, 100, 0],
      );
      addDish(
        'Saigon Crispy Rice House',
        'Cơm Cháy Chà Bông',
        'Crispy Scorched Rice',
        'Crispy scorched rice topped with pork floss',
        [0, 0, 0, 100],
      );
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const hydeCalls: string[] = [];
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async (q) => {
        hydeCalls.push(q);
        const isVeg = q.toLowerCase().includes('chay');
        return {
          hydeText: isVeg
            ? 'Vegetarian Buddhist tofu rice'
            : 'Crispy scorched rice with pork floss',
          canonicalTitle: q,
        };
      },
      embedQueryFn: async (text) => {
        const vec = new Int8Array(
          text.includes('Vegetarian')
            ? [0, 0, 100, 0]
            : text.includes('pork')
              ? [0, 0, 0, 100]
              : [100, 100, 0, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          if (rawQuery.toLowerCase().includes('cơm')) {
            verdicts.set(
              c.signatureHash,
              c.rawName.toLowerCase().includes('cơm') ? 'exact' : 'reject',
            );
          } else if (c.rawName.includes('Corn')) {
            verdicts.set(
              c.signatureHash,
              rawQuery.includes('Chay') ? 'similar' : 'exact',
            );
          } else {
            verdicts.set(c.signatureHash, 'exact');
          }
        }
        return { verdicts, modelId: 'test-stage-b' };
      },
    });

    try {
      // 3: hyde_cache must NOT collide between "cơm chay" and "cơm cháy"
      const hydeVeg = await idx.searchLocalIndex({
        query: 'cơm chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(hydeVeg.hydeCacheHit).toBe(false);
      expect(hydeVeg.hydeText).toBe('Vegetarian Buddhist tofu rice');

      const hydeBurnt = await idx.searchLocalIndex({
        query: 'cơm cháy',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(hydeBurnt.hydeCacheHit).toBe(false);
      expect(hydeBurnt.hydeText).toBe('Crispy scorched rice with pork floss');
      expect(hydeCalls).toHaveLength(2);

      // 7A: selectedDishes = ['Súp Cua Chay', 'Bánh Bèo'] rejects real "Crab & Sweet Corn Soup"
      const vegMulti = await idx.searchLocalIndex({
        query: 'vietnamese lunch',
        dishes: ['Súp Cua Chay', 'Bánh Bèo'],
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(vegMulti.restaurants.map((r) => r.name)).not.toContain(
        'Harbor Cantonese Seafood',
      );

      // 7B: selectedDishes = ['Súp Cua', 'Bánh Bèo'] downgrades DiLac's vegan "Crab & Sweet Corn Soup"
      // while keeping DiLac's "Bánh Bèo Chén" confirmed_menu (and real Harbor crab soup confirmed_menu)
      const meatMulti = await idx.searchLocalIndex({
        query: 'vietnamese lunch',
        dishes: ['Súp Cua', 'Bánh Bèo'],
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      const harbor = meatMulti.restaurants.find(
        (r) => r.name === 'Harbor Cantonese Seafood',
      );
      expect(harbor?.matchTier).toBe('confirmed_menu');
      const dilac = meatMulti.restaurants.find(
        (r) => r.name === 'DiLac Vegetarian Cuisine',
      );
      expect(dilac?.matchTier).toBe('confirmed_menu');
      expect(dilac?.matchedDishes[0].name).toBe('Bánh Bèo Chén');
      const lotusVegSoup = meatMulti.restaurants.find(
        (r) => r.name === 'Lotus Veg Soup House',
      );
      expect(lotusVegSoup?.matchTier).toBe('similar_dish');
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Round 4 Bug R3-1: standalone veggie detection across descriptions, cache-hit shapes & live HTML/review pipeline', () => {
  it('detects meatless veggie dishes across snippet-only, structured, and cache-hit shapes while rejecting meat combos, optional veg, plural veggies, and garnishes', () => {
    // Snippet-only (dishName: null) AND structured (dishName set) positives
    const positiveSnippets = [
      'Veggie Wrap - $12.00 Fresh avocado, lettuce, cucumber, hummus',
      'Veggie Stir Fry - $13.00 Broccoli, snap peas, tofu, garlic sauce',
      'Veggie Sandwich - $11.50 Roasted peppers, hummus, greens',
      'Veggie Bowl - $13.50 Brown rice, roasted seasonal vegetables, tahini',
      'Veggie Vermicelli - $14.00 Rice vermicelli with crispy tofu and herbs',
      'Veggie Bao - $8.00 Steamed bun with shiitake mushrooms and greens',
      'Veggie Quesadilla - $12.00 Melted cheese, peppers, black beans',
      'Veggie & Tofu Pho - $14.00 Aromatic herbal broth with rice noodles',
      'Tofu & Veggie Pho - $14.00',
      'Veggie Ramen - $15.00',
      'Veggie Wrap - $12.00 Avocado, hummus (add chicken +$4)',
      'Veggie Bowl (add tofu or grilled chicken +$4)',
      'Veggie Pad Thai (no fish sauce, no shrimp)',
    ];
    for (const text of positiveSnippets) {
      expect(
        detectVegetarianContext({
          dishName: null,
          description: text,
          restaurantName: 'Bay Cafe',
        }).isVegetarian,
        `snippet-only positive: ${text}`,
      ).toBe(true);
      expect(
        detectVegetarianContext({
          dishName: text,
          restaurantName: 'Bay Cafe',
        }).isVegetarian,
        `title positive: ${text}`,
      ).toBe(true);
    }

    // House veggie broth remains vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'House Pho',
        description: 'Rice noodles in house veggie broth with tofu',
        restaurantName: 'Pho House',
      }).isVegetarian,
    ).toBe(true);

    // Cache-hit shapes (non-veg matchedItemName + 'Veggie ...' snippet)
    for (const cachedShape of [
      { dishName: 'wrap', description: 'Veggie Wrap - $12.00' },
      { dishName: 'Phở', description: 'Veggie & Tofu Pho - $14.00' },
      { dishName: 'Phở', description: 'Their Veggie & Tofu Pho is amazing!' },
    ]) {
      expect(
        detectVegetarianContext({
          ...cachedShape,
          restaurantName: 'Bay Cafe',
        }).isVegetarian,
        `cache-hit shape: ${cachedShape.dishName} / ${cachedShape.description}`,
      ).toBe(true);
    }

    // Meat-with-veggie negatives (both dishName: null and dishName set)
    const meatWithVeggie = [
      'Grilled Chicken with Veggie Slaw',
      'Beef with Mixed Veggies',
      'Crab & Veggie Soup',
      'Veggie & Crab Soup',
      'Veggie w/ Crab Soup',
      'Chicken and Veggie Stir Fry',
      'Chicken Veggie Stir Fry',
      'Beef Veggie Bowl',
    ];
    for (const text of meatWithVeggie) {
      expect(
        detectVegetarianContext({
          dishName: null,
          description: text,
          restaurantName: 'Harbor Grill',
        }).isVegetarian,
        `snippet-only meat+veggie negative: ${text}`,
      ).toBe(false);
      expect(
        detectVegetarianContext({
          dishName: text,
          restaurantName: 'Harbor Grill',
        }).isVegetarian,
        `title meat+veggie negative: ${text}`,
      ).toBe(false);
    }

    expect(
      detectVegetarianContext({
        dishName: 'Grilled Chicken Sandwich',
        description: 'Topped with house veggie slaw and garlic aioli',
        restaurantName: 'Bay Cafe',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Chicken Teriyaki Bento',
        description: 'Grilled chicken, rice, salad, and 2 veggie gyoza',
        restaurantName: 'Tokyo Grill',
      }).isVegetarian,
    ).toBe(false);

    // Optional-veg negatives (including leading-veggie Choice of ...)
    for (const optText of [
      'House Pho (veggie option available)',
      'Choice of chicken or veggie',
      'Choice of veggie, chicken, or beef',
      'Choice of vegetarian, chicken, or beef',
      'Súp Cua - vegetarian upon request',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: null,
          description: optText,
          restaurantName: 'Saigon Grill',
        }).isVegetarian,
        `optional-veg negative: ${optText}`,
      ).toBe(false);
    }

    // Unmarked, tonal, plural veggies, and side-accompaniment / garnish negatives
    for (const negText of [
      'House Pho - Traditional rice noodle soup with herbs',
      'Cơm Cháy Kho Quẹt - Crispy scorched rice with pork cracklings',
      'Fresh seasonal veggies, tofu, and rice noodles',
      'Beef broth with fresh veggies',
      'Served with steamed veggies',
      'Sauteed veggies and tofu',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: null,
          description: negText,
          restaurantName: 'Saigon Grill',
        }).isVegetarian,
        `unmarked/plural negative: ${negText}`,
      ).toBe(false);
    }

    expect(
      detectVegetarianContext({
        dishName: 'House Pho',
        description: 'Traditional rice noodle soup served with a veggie platter',
        restaurantName: 'Pho Saigon',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'House Ramen',
        description: 'Rich broth, scallions, veggie garnish',
        restaurantName: 'Ramen House',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Combo #1',
        description: 'House fried rice, includes a veggie spring roll',
        restaurantName: 'Golden Wok',
      }).isVegetarian,
    ).toBe(false);
  });

  it('confirms genuine live HTML and review Veggie items on both cache miss and cache hit without cross-review bleed', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const makeCandidate = (
      overrides: Partial<CandidatePlace> & { placeId: string; name: string },
    ): CandidatePlace => ({
      address: '100 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 1.2,
      rating: 4.5,
      ratingCount: 200,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?q=test',
      cuisineLabel: 'Cafe',
      reviews: [],
      ...overrides,
    });

    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/bay-cafe-veggie',
        [
          '<html><body><h1>Menu</h1>',
          '<p>Veggie Wrap - $12.00 Fresh avocado, lettuce, cucumber, hummus</p>',
          '<p>Veggie Stir Fry - $13.00 Seasonal vegetables and tofu</p>',
          '<p>Veggie Sandwich - $11.50 Roasted peppers and hummus</p>',
          '<p>Veggie Bowl - $13.50 Brown rice and roasted vegetables</p>',
          '<p>Veggie Vermicelli - $14.00 Rice vermicelli with crispy tofu</p>',
          '<p>Veggie Bao - $8.00 Steamed bun with shiitake mushrooms</p>',
          '<p>Veggie Quesadilla - $12.00 Melted cheese and black beans</p>',
          '<p>Veggie &amp; Tofu Pho - $14.00 Rice noodles in herbal broth</p>',
          '</body></html>',
        ].join(''),
      ],
      [
        'https://93.184.216.34/meat-and-opt',
        [
          '<html><body><h1>Menu</h1>',
          '<p>Grilled Chicken with Veggie Slaw Wrap - $15.00</p>',
          '<p>House Pho (veggie option available) - $14.00</p>',
          '<p>House Pho - $14.00 Traditional rice noodle soup with herbs</p>',
          '</body></html>',
        ].join(''),
      ],
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const html = htmlByUrl.get(url);
        if (!html) return new Response('Not Found', { status: 404 });
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const emptyGroundingBatchFn = async ({
      candidates: cands,
    }: {
      candidates: Array<{ placeId: string }>;
    }) => ({
      matches: new Map(),
      respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
      succeeded: true,
    });

    try {
      const counters = { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 };

      // Verify all 10 live HTML Veggie cases on BOTH cache miss AND subsequent cache hit!
      const liveVeggieCases = [
        { query: 'veggie wrap', expectModMatch: true },
        { query: 'vegetarian wrap', expectModMatch: true },
        { query: 'veggie stir fry', expectModMatch: true },
        { query: 'vegetarian stir fry', expectModMatch: true },
        { query: 'veggie sandwich', expectModMatch: true },
        { query: 'veggie bowl', expectModMatch: true },
        { query: 'veggie vermicelli', expectModMatch: true },
        { query: 'veggie bao', expectModMatch: true },
        { query: 'veggie quesadilla', expectModMatch: true },
        { query: 'veggie & tofu pho', expectModMatch: false },
      ];

      for (const tc of liveVeggieCases) {
        const exp = await expandDishQuery(tc.query, cache, { skipLlm: true });
        const cand = makeCandidate({
          placeId: `p-html-${tc.query.replace(/\W+/g, '-')}`,
          name: 'Bay Cafe',
          websiteUri: 'https://93.184.216.34/bay-cafe-veggie',
        });

        // Cache miss
        const missRes = await verifyCandidateWave({
          candidates: [cand],
          expansion: exp.expansion,
          cache,
          refresh: false,
          counters,
          onResult: () => {},
          onProgress: () => {},
          verifyGroundingBatchFn: emptyGroundingBatchFn,
        });
        expect(missRes[0].evidence.tier, `cache miss: ${tc.query}`).toBe(
          'confirmed_menu',
        );
        if (tc.expectModMatch) {
          expect(
            missRes[0].evidence.modifierMatch,
            `modifierMatch miss: ${tc.query}`,
          ).toBe(true);
        }

        // Subsequent cache hit (must NOT regress when matchedItemName is non-veg like 'wrap'/'pho')
        const hitsBefore = counters.cacheHits;
        const hitRes = await verifyCandidateWave({
          candidates: [cand],
          expansion: exp.expansion,
          cache,
          refresh: false,
          counters,
          onResult: () => {},
          onProgress: () => {},
          verifyGroundingBatchFn: emptyGroundingBatchFn,
        });
        expect(counters.cacheHits, `cache hit counter: ${tc.query}`).toBe(
          hitsBefore + 1,
        );
        expect(hitRes[0].evidence.fromCache, `fromCache: ${tc.query}`).toBe(
          true,
        );
        expect(hitRes[0].evidence.tier, `cache hit: ${tc.query}`).toBe(
          'confirmed_menu',
        );
      }

      // Reject meat-with-veggie slaw, optional veg, and unmarked pho
      for (const rejectQuery of ['veggie wrap', 'vegan pho']) {
        const exp = await expandDishQuery(rejectQuery, cache, { skipLlm: true });
        const res = await verifyCandidateWave({
          candidates: [
            makeCandidate({
              placeId: `p-reject-${rejectQuery.replace(/\W+/g, '-')}`,
              name: 'Saigon Grill',
              websiteUri: 'https://93.184.216.34/meat-and-opt',
            }),
          ],
          expansion: exp.expansion,
          cache,
          refresh: true,
          counters,
          onResult: () => {},
          onProgress: () => {},
          verifyGroundingBatchFn: emptyGroundingBatchFn,
        });
        expect(res[0].evidence.tier, `reject live HTML: ${rejectQuery}`).toBe(
          'cuisine_only',
        );
      }

      // Review Step 3: cache miss AND cache hit for "Their Veggie & Tofu Pho is amazing!"
      const vegPhoExp = await expandDishQuery('veggie & tofu pho', cache, {
        skipLlm: true,
      });
      const reviewPhoCand = makeCandidate({
        placeId: 'p-rev-veggie-tofu-pho',
        name: 'Pho House',
        reviews: [{ text: 'Their Veggie & Tofu Pho is amazing!' }],
      });
      const revPhoMiss = await verifyCandidateWave({
        candidates: [reviewPhoCand],
        expansion: vegPhoExp.expansion,
        cache,
        refresh: false,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(revPhoMiss[0].evidence.tier).toBe('mentioned');

      const revHitsBefore = counters.cacheHits;
      const revPhoHit = await verifyCandidateWave({
        candidates: [reviewPhoCand],
        expansion: vegPhoExp.expansion,
        cache,
        refresh: false,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(counters.cacheHits).toBe(revHitsBefore + 1);
      expect(revPhoHit[0].evidence.tier).toBe('mentioned');

      // Review Step 3: zero cross-review contamination when Reviewer 1 has a short veg review
      // and Reviewer 2 mentions meat
      const vegWrapExp = await expandDishQuery('veggie wrap', cache, {
        skipLlm: true,
      });
      const crossReviewRes = await verifyCandidateWave({
        candidates: [
          makeCandidate({
            placeId: 'p-rev-cross-bleed',
            name: 'Corner Bistro',
            reviews: [
              { text: 'I loved their Veggie Wrap!' },
              { text: 'Best beef pho in town!' },
            ],
          }),
        ],
        expansion: vegWrapExp.expansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(crossReviewRes[0].evidence.tier).toBe('mentioned');
      expect(crossReviewRes[0].evidence.snippet).not.toContain('beef');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });
});

describe('Round 4 Bug R3-2: Tier 0 applyDietaryGuard fail-closed, cache safety, order-independent selectedDishes & Stage B prompt', () => {
  it('fails closed on unmarked non-veg dishes for explicit veg/vegan queries, guards stale warm cache, handles heterogeneous selectedDishes order-independently, and guards veg vibes', async () => {
    expect(STAGE_B_RUBRIC_VERSION).toBe('rubricv3');

    const { userPrompt } = buildStageBPrompt({
      rawQuery: 'vegan pho',
      baseQuery: 'pho',
      modifiers: ['vegan'],
      mode: 'dish',
      candidates: [
        {
          id: '1',
          signatureHash: 'sig-1',
          rawName: 'House Pho',
          canonicalName: 'Pho',
          restaurantName: 'Pho Saigon',
          isVegetarianContext: false,
        },
      ],
    });
    expect(userPrompt).toContain('unmarked dishes at non-vegetarian restaurants');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r4-guard-'));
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
          dietary_tags TEXT NOT NULL DEFAULT '[]', source_url TEXT NOT NULL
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
      const addDish = (
        rest: string,
        raw: string,
        canon: string,
        desc: string,
        vec: number[],
      ) => {
        let r = db
          .prepare('SELECT id FROM restaurants WHERE name = ?')
          .get(rest) as { id: number } | undefined;
        if (!r) {
          r = db
            .prepare(
              `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
               VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', 37.3382, -121.8863, 'official_site') RETURNING id`,
            )
            .get(rest) as { id: number };
        }
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, source_url)
             VALUES (?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, raw, canon, desc) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, '', ?, '', '')`,
        ).run(d.id, raw, canon, desc);
        const v = new Int8Array(vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-${d.id}`,
          new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
          computeL2NormInt8(v),
        );
      };

      addDish(
        'Pho Saigon',
        'House Pho',
        'Pho',
        'Traditional rice noodle soup with herbs',
        [100, 0, 0, 0],
      );
      addDish(
        'Pho House',
        'Tofu & Veggie Pho',
        'Vegetarian Pho',
        'Vegetable broth rice noodle soup with tofu',
        [100, 0, 0, 0],
      );
      addDish(
        'DiLac Vegetarian Cuisine',
        'House Pho',
        'Pho',
        'Traditional rice noodle soup with herbs',
        [100, 0, 0, 0],
      );
      addDish(
        'Ramen Nagi',
        'Original Butao Ramen',
        'Ramen',
        'Signature house ramen with noodles and green onion',
        [0, 100, 0, 0],
      );
      addDish(
        'Pho & Hue Kitchen',
        'House Pho',
        'Pho',
        'Traditional rice noodle soup with herbs',
        [100, 0, 0, 0],
      );
      addDish(
        'Pho & Hue Kitchen',
        'Bánh Bèo Chén',
        'Bánh Bèo',
        'Steamed rice cakes with crispy shallots',
        [0, 0, 100, 0],
      );
    } finally {
      db.close();
    }

    const phoSaigonSig = computeDishSignatureHash({
      rawName: 'House Pho',
      canonicalName: 'Pho',
      description: 'Traditional rice noodle soup with herbs',
      isVegetarianRestaurant: false,
    });
    const phoHouseSig = computeDishSignatureHash({
      rawName: 'Tofu & Veggie Pho',
      canonicalName: 'Vegetarian Pho',
      description: 'Vegetable broth rice noodle soup with tofu',
      isVegetarianRestaurant: false,
    });

    const cache = new DishCacheDb(':memory:', 60_000);
    let stageBReturnVerdict: 'exact' | 'similar' = 'exact';
    let stageBCallCount = 0;

    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => ({
        hydeText: 'warm comforting vegan herbal noodle broth',
        canonicalTitle: 'vegan noodle soup',
      }),
      embedQueryFn: async (text) => {
        const lower = text.toLowerCase();
        const vec = new Int8Array(
          lower.includes('ramen')
            ? [0, 100, 0, 0]
            : lower.includes('bèo') || lower.includes('beo')
              ? [0, 0, 100, 0]
              : [100, 0, 0, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        stageBCallCount += 1;
        const lowerQ = rawQuery.toLowerCase();
        return {
          verdicts: new Map(
            candidates.map((c) => {
              if (
                lowerQ.includes('ramen') &&
                !c.rawName.toLowerCase().includes('ramen')
              ) {
                return [c.signatureHash, 'reject' as const];
              }
              return [c.signatureHash, stageBReturnVerdict];
            }),
          ),
          modelId: 'test-permissive-stage-b',
        };
      },
    });

    try {
      // 1a. Single-dish "vegan pho" when permissive Stage B returns 'exact'
      const veganPhoExact = await idx.searchLocalIndex({
        query: 'vegan pho',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      const exactNames = veganPhoExact.restaurants.map((r) => r.name);
      expect(exactNames).not.toContain('Pho Saigon');
      expect(exactNames).not.toContain('Pho & Hue Kitchen');
      expect(exactNames).toContain('Pho House');
      expect(exactNames).toContain('DiLac Vegetarian Cuisine');
      expect(
        veganPhoExact.restaurants.every((r) => r.matchTier === 'confirmed_menu'),
      ).toBe(true);

      // Persisted SQLite verdict for Pho Saigon MUST be 'reject' (not 'exact')
      const persisted = await cache.getStageBVerdicts(
        `${STAGE_B_RUBRIC_VERSION} veg vegan pho`,
        'dish',
        [phoSaigonSig],
        60_000,
      );
      expect(persisted.get(phoSaigonSig)?.verdict).toBe('reject');

      // 1b. Single-dish "vegan pho" when permissive Stage B returns 'similar'
      stageBReturnVerdict = 'similar';
      const veganPhoSimilar = await idx.searchLocalIndex({
        query: 'vegan pho',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(veganPhoSimilar.restaurants.map((r) => r.name)).not.toContain(
        'Pho Saigon',
      );
      stageBReturnVerdict = 'exact';

      // 1c. Single-dish "vegetarian ramen" excludes unmarked Ramen Nagi
      const vegRamen = await idx.searchLocalIndex({
        query: 'vegetarian ramen',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        cache,
      });
      expect(vegRamen.restaurants).toHaveLength(0);

      // 2. Pre-seeded stale warm SQLite cache ('exact' for Pho Saigon) MUST still be guarded on read
      const staleCache = new DishCacheDb(':memory:', 60_000);
      const dilacSig = computeDishSignatureHash({
        rawName: 'House Pho',
        canonicalName: 'Pho',
        description: 'Traditional rice noodle soup with herbs',
        isVegetarianRestaurant: true,
      });
      await staleCache.setStageBVerdicts(
        `${STAGE_B_RUBRIC_VERSION} veg vegan pho`,
        'dish',
        [
          { dishSignatureHash: phoSaigonSig, verdict: 'exact', modelId: 'stale' },
          { dishSignatureHash: phoHouseSig, verdict: 'exact', modelId: 'stale' },
          { dishSignatureHash: dilacSig, verdict: 'exact', modelId: 'stale' },
        ],
      );
      let staleSpyCalls = 0;
      const staleIdx = new LocalMenuIndex({
        dbPath,
        minCoverageRestaurants: 1,
        hydeFn: async () => null,
        embedQueryFn: async () => null,
        stageBClassifyFn: async ({ candidates }) => {
          staleSpyCalls += 1;
          return {
            verdicts: new Map(
              candidates.map((c) => [c.signatureHash, 'exact' as const]),
            ),
            modelId: 'should-not-be-called',
          };
        },
      });
      try {
        const warmRes = await staleIdx.searchLocalIndex({
          query: 'vegan pho',
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 10,
          refresh: false,
          cache: staleCache,
        });
        expect(staleSpyCalls).toBe(0);
        expect(warmRes.stageBCacheHits).toBeGreaterThanOrEqual(2);
        expect(warmRes.restaurants.map((r) => r.name)).not.toContain('Pho Saigon');
        expect(warmRes.restaurants.map((r) => r.name)).toContain('Pho House');
      } finally {
        staleIdx.close();
        staleCache.close();
      }

      // 3a. Heterogeneous selectedDishes in BOTH orders
      for (const dishOrder of [
        ['vegan pho', 'bánh bèo'],
        ['bánh bèo', 'vegan pho'],
      ]) {
        const multiRes = await idx.searchLocalIndex({
          query: 'vietnamese meal',
          dishes: dishOrder,
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 10,
          refresh: true,
          cache,
        });
        expect(
          multiRes.restaurants.map((r) => r.name),
          `order ${dishOrder.join(',')}`,
        ).not.toContain('Pho Saigon');
        const phoHue = multiRes.restaurants.find(
          (r) => r.name === 'Pho & Hue Kitchen',
        );
        expect(phoHue?.matchTier).toBe('confirmed_menu');
        expect(phoHue?.matchedDishes.map((d) => d.name)).toContain('Bánh Bèo Chén');
        expect(phoHue?.matchedDishes.map((d) => d.name)).not.toContain('House Pho');
        const phoHouse = multiRes.restaurants.find((r) => r.name === 'Pho House');
        expect(phoHouse?.matchTier).toBe('confirmed_menu');
      }

      // 3b. Order-independent tie-breaking for ['vegan pho', 'pho'] vs ['pho', 'vegan pho']
      const orderA = await idx.searchLocalIndex({
        query: 'pho options',
        dishes: ['vegan pho', 'pho'],
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      const orderB = await idx.searchLocalIndex({
        query: 'pho options',
        dishes: ['pho', 'vegan pho'],
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(orderA.restaurants.map((r) => r.name)).toContain('Pho Saigon');
      expect(orderB.restaurants.map((r) => r.name)).toContain('Pho Saigon');

      // 4. Vegetarian vibe query fails closed on unmarked House Pho while confirming Tofu & Veggie Pho
      const vegVibeRes = await idx.searchLocalIndex({
        query: 'something warm and vegan for a rainy day',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(vegVibeRes.isVibeQuery).toBe(true);
      expect(vegVibeRes.restaurants.map((r) => r.name)).not.toContain(
        'Pho Saigon',
      );
      expect(vegVibeRes.restaurants.map((r) => r.name)).toContain('Pho House');
      expect(stageBCallCount).toBeGreaterThan(0);
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Round 4 Bug R3-3: w/ boundary precision, dishExpander withMatch, negated/excluded veg & modifierMatch safety', () => {
  it('handles Veggie w/ <protein>, comma lists, BBQ/Roast adjectives, negated/excluded veg, optional style, and diacritic-safe tags', async () => {
    // Mixed meat + veggie matrix MUST return false for both detectVegetarianContext and queryRequestsVegetarianOrVegan
    for (const nonVeg of [
      'Veggie w/ Crab Soup',
      'Veggie w/ Shrimp',
      'Veggie w/ Beef',
      'Veggie w/Crab Soup',
      'Veggie with Crab Soup',
      'Veggie & Crab Soup',
      'Veggie / Crab Soup',
      'Veggie + Crab Soup',
      'Crab w/ Veggie Soup',
      'Crab w/Veggie Soup',
      'Veggie w/ BBQ Pork',
      'Veggie w/ Roast Duck',
      'Veggie, Crab & Corn Soup',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: nonVeg,
          restaurantName: 'Harbor Seafood',
        }).isVegetarian,
        `detectVegetarianContext(${nonVeg})`,
      ).toBe(false);
      expect(
        queryRequestsVegetarianOrVegan(nonVeg),
        `queryRequestsVegetarianOrVegan(${nonVeg})`,
      ).toBe(false);
    }

    // Genuine meatless & mock-meat compounds remain true
    for (const veg of [
      'Veggie, Tofu & Mushroom Soup',
      'Veggie & Tofu Pho',
      'Veggie w/ Tofu',
      'Veggie Crab Soup',
      'Crab Soup / Veggie Crab Soup',
      'Noodles with Veggie-Crab',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: veg,
          restaurantName: 'Saigon Grill',
        }).isVegetarian,
        `veg positive: ${veg}`,
      ).toBe(true);
    }

    // extractModifiersFromQuery keeps veggie-prefix meat queries intact
    expect(extractModifiersFromQuery('veggie w/ crab soup')).toMatchObject({
      baseQuery: 'veggie w/ crab soup',
      modifiers: [],
    });
    expect(extractModifiersFromQuery('veggie w/ shrimp')).toMatchObject({
      baseQuery: 'veggie w/ shrimp',
      modifiers: [],
    });
    expect(extractModifiersFromQuery('veggie with crab soup')).toMatchObject({
      baseQuery: 'veggie with crab soup',
      modifiers: [],
    });
    expect(extractModifiersFromQuery('spicy veggie w/ crab soup')).toMatchObject({
      baseQuery: 'veggie w/ crab soup',
      modifiers: ['spicy'],
    });
    expect(extractModifiersFromQuery('veggie pho')).toMatchObject({
      baseQuery: 'pho',
      modifiers: ['veggie'],
    });
    expect(extractModifiersFromQuery('veggie wrap')).toMatchObject({
      baseQuery: 'wrap',
      modifiers: ['veggie'],
    });
    expect(extractModifiersFromQuery('veggie & tofu pho')).toMatchObject({
      baseQuery: 'veggie & tofu pho',
      modifiers: [],
    });
    expect(extractModifiersFromQuery('crab soup with veggie')).toMatchObject({
      baseQuery: 'crab soup',
      modifiers: ['veggie'],
    });
    expect(extractModifiersFromQuery('veggie pho with tofu')).toMatchObject({
      baseQuery: 'pho',
      modifiers: ['tofu', 'veggie'],
    });
    expect(extractModifiersFromQuery('non vegetarian crab soup')).toMatchObject({
      baseQuery: 'non vegetarian crab soup',
      modifiers: [],
    });
    expect(queryRequestsVegetarianOrVegan('non vegetarian crab soup')).toBe(false);

    // Negated / excluded vegetarian & optional style traps
    expect(
      detectVegetarianContext({
        dishName: 'Non-Vegetarian Thali',
        restaurantName: 'Curry House',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Butter Chicken',
        category: 'Non-Vegetarian Entrees',
        dietaryTags: ['non-vegetarian'],
        restaurantName: 'Curry House',
      }).isVegetarian,
    ).toBe(false);

    for (const excludedVeg of [
      'Chicken Pho (no veggie)',
      'Beef Pho without Veggie',
      'Beef w/o Veggie',
      'pho no veggie',
      'House Pho (no veggie broth)',
      'pho without veggie broth',
    ]) {
      expect(
        detectVegetarianContext({
          dishName: excludedVeg,
          restaurantName: 'Pho Saigon',
        }).isVegetarian,
        `excluded veg context: ${excludedVeg}`,
      ).toBe(false);
      expect(
        queryRequestsVegetarianOrVegan(excludedVeg),
        `excluded veg query: ${excludedVeg}`,
      ).toBe(false);
    }

    // "no meat" / "without meat" remain vegetarian queries
    expect(queryRequestsVegetarianOrVegan('pho no meat')).toBe(true);
    expect(queryRequestsVegetarianOrVegan('pho without meat')).toBe(true);

    // Optional "Veggie style available" and diacritic-safe tag check
    expect(
      detectVegetarianContext({
        dishName: 'Crab Soup (Veggie style available)',
        restaurantName: 'Harbor Seafood',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Crispy Rice',
        dietaryTags: ['cơm cháy'],
        restaurantName: 'Saigon Street Eats',
      }).isVegetarian,
    ).toBe(false);

    // placesHydrator short-circuits unambiguous dietary modifiers on tonal / optional non-veg dishes
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const hydrated = await hydrateLocalRestaurants(
        [
          {
            shardId: 's1',
            restaurantId: 1,
            externalId: null,
            name: 'Saigon Street Eats',
            address: '100 Story Rd',
            city: 'SAN JOSE',
            postalCode: '95122',
            lat: 37.3382,
            lng: -121.8863,
            distanceMiles: 1.0,
            phone: null,
            websiteUrl: null,
            sourceType: 'official_site',
            matchTier: 'confirmed_menu',
            relevanceScore: 10,
            matchedDishes: [
              {
                dishId: 1,
                name: 'Cơm Cháy Chà Bông',
                canonicalName: 'Crispy Rice',
                nativeName: 'Cơm Cháy Chà Bông',
                category: 'Appetizers',
                description: 'Crispy scorched rice (vegetarian option available)',
                dietaryTags: [],
                price: '$14.00',
                sourceUrl: null,
                verdict: 'exact',
              },
            ],
          },
        ],
        cache,
        { skipNetwork: true, modifiers: ['chay', 'vegetarian'] },
      );
      expect(hydrated.restaurants[0].evidence.modifierMatch).toBe(false);
    } finally {
      cache.close();
    }
  });
});

describe('Round 5 targeted refinement: R4-1 query/candidate symmetry, R4-2 veggie soup/pho/bun safety, R4-3 priced/compound add-ons & w/o negation, Attacks D & E', () => {
  it('R4-1 unit: keeps meat+veggie queries non-vegetarian while preserving unambiguous veg, mock-meat, and negated-protein veggie queries', () => {
    const meatVeggieQueries = [
      'chicken veggie stir fry',
      'beef veggie bowl',
      'shrimp veggie fried rice',
      'veggie w/ teriyaki chicken',
      'veggie with mongolian beef',
      'veggie, corn & crab soup',
      'Veggie, Crab & Corn Soup',
    ];
    for (const q of meatVeggieQueries) {
      expect(
        queryRequestsVegetarianOrVegan(q),
        `queryRequestsVegetarianOrVegan(${q})`,
      ).toBe(false);
      const ev = evaluateDietaryMismatch({
        rawQuery: q,
        candidate: {
          dishName: q,
          restaurantName: 'Golden Wok',
        },
      });
      expect(ev.queryWantsVegetarian, `eval.queryWantsVegetarian(${q})`).toBe(
        false,
      );
      expect(ev.candidateContext.isVegetarian, `eval.candIsVeg(${q})`).toBe(
        false,
      );
      expect(ev.alignment, `eval.alignment(${q})`).toBe('neutral');
    }

    // Modifier-only guard when rawQuery is empty
    expect(queryRequestsVegetarianOrVegan('', ['chicken veggie'])).toBe(false);
    expect(queryRequestsVegetarianOrVegan('', ['veggie'])).toBe(true);
    expect(queryRequestsVegetarianOrVegan('', ['veggie crab'])).toBe(true);
    expect(queryRequestsVegetarianOrVegan('', ['vegetarian chicken'])).toBe(
      true,
    );

    // Positive veg, mock-meat, and negated-protein veggie queries remain true
    const vegQueries = [
      'veggie crab soup',
      'veggie beef pho',
      'veggie chicken',
      'mock crab',
      'vegetarian chicken pho',
      'vegan beef bowl',
      'meatless duck',
      'meat-free wrap',
      'veggie pho',
      'veggie wrap',
      'veggie & tofu pho',
      'veggie pad thai (no fish sauce)',
      'veggie pad thai (w/o fish sauce)',
    ];
    for (const q of vegQueries) {
      const extracted = extractModifiersFromQuery(q);
      expect(
        queryRequestsVegetarianOrVegan(q, extracted.modifiers),
        `positive veg query: ${q}`,
      ).toBe(true);
    }
  });

  it('R4-2 unit: rejects meat+veggie pho/soup/bun dishes while keeping meatless Veggie Pho/Soup/Bun and Veggie Crab Soup vegetarian', () => {
    const meatVeggieDishCases: Array<{
      label: string;
      dishName: string;
      description?: string;
    }> = [
      { label: 'Beef Veggie Pho', dishName: 'Beef Veggie Pho' },
      { label: 'Chicken Veggie Soup', dishName: 'Chicken Veggie Soup' },
      { label: 'Shrimp Veggie Soup', dishName: 'Shrimp Veggie Soup' },
      { label: 'Pork Veggie Bun', dishName: 'Pork Veggie Bun' },
      { label: 'Crab Veggie Soup', dishName: 'Crab Veggie Soup' },
      { label: 'Veggie Soup with Chicken', dishName: 'Veggie Soup with Chicken' },
      {
        label: 'Chicken Teriyaki Bento + desc veggie soup',
        dishName: 'Chicken Teriyaki Bento',
        description: 'Served with steamed rice, house salad, and veggie soup',
      },
      {
        label: 'Single-line Chicken Teriyaki Bento veggie soup',
        dishName: 'Chicken Teriyaki Bento — served with rice, salad, veggie soup',
      },
      {
        label: 'Beef Burger + desc veggie bun',
        dishName: 'Beef Burger',
        description: 'Angus beef patty on house-made veggie bun',
      },
    ];
    for (const tc of meatVeggieDishCases) {
      const ctx = detectVegetarianContext({
        dishName: tc.dishName,
        description: tc.description,
        restaurantName: 'Saigon Grill',
      });
      expect(ctx.isVegetarian, `isVegetarian(${tc.label})`).toBe(false);
      expect(ctx.isMockMeat, `isMockMeat(${tc.label})`).toBe(false);
    }

    for (const vegDish of [
      'Veggie Pho',
      'Veggie Soup',
      'Veggie Bun',
      'Veggie Pho (w/o beef broth)',
    ]) {
      const ctx = detectVegetarianContext({
        dishName: vegDish,
        restaurantName: 'Saigon Grill',
      });
      expect(ctx.isVegetarian, `meatless positive: ${vegDish}`).toBe(true);
      expect(ctx.isMockMeat, `not mock-meat: ${vegDish}`).toBe(false);
    }

    const veggieCrab = detectVegetarianContext({
      dishName: 'Veggie Crab Soup',
      restaurantName: 'Saigon Grill',
    });
    expect(veggieCrab.isVegetarian).toBe(true);
    expect(veggieCrab.isMockMeat).toBe(true);
  });

  it('R4-3 & Attack D unit: handles priced/compound add-ons, w/o negation, co-equal Optional: lists, mid-list choice-of, vegetarian broth available, and expanded negations', () => {
    const vegPositives: Array<{
      label: string;
      dishName: string;
      description?: string;
    }> = [
      {
        label: 'priced comma add-ons',
        dishName: 'Veggie Wrap',
        description: 'Avocado and hummus (add chicken +$4, shrimp +$5)',
      },
      {
        label: 'priced slash add-ons',
        dishName: 'Veggie Pad Thai - $14 (Add Chicken $3 / Shrimp $4)',
      },
      {
        label: 'priced Oxford-comma add-ons',
        dishName: 'Veggie Fried Rice',
        description: 'Wok tossed rice (Add Chicken +$3, Beef +$4, or Shrimp +$5)',
      },
      {
        label: 'compound chashu pork add-on',
        dishName: 'Veggie Ramen',
        description: 'Mushroom miso broth (add chashu pork +$3)',
      },
      {
        label: 'roast pork add-on',
        dishName: 'Veggie Ramen (add roast pork +$3)',
      },
      {
        label: 'bbq pork add-on',
        dishName: 'Veggie Ramen (add bbq pork +$3)',
      },
      {
        label: 'w/o fish sauce',
        dishName: 'Veggie Pad Thai',
        description: 'Tofu rice noodles (w/o fish sauce)',
      },
      {
        label: 'w/o beef broth',
        dishName: 'Veggie Pho (w/o beef broth)',
      },
      {
        label: 'Optional grilled chicken add-on',
        dishName: 'Veggie Wrap (Optional: grilled chicken +$4)',
      },
      {
        label: 'Meat-Free Veggie Wrap',
        dishName: 'Meat-Free Veggie Wrap',
      },
      {
        label: 'Súp Măng Cua Chay preserved',
        dishName: 'Súp Măng Cua Chay',
      },
    ];
    for (const tc of vegPositives) {
      expect(
        detectVegetarianContext({
          dishName: tc.dishName,
          description: tc.description,
          restaurantName: 'Bay Bistro',
        }).isVegetarian,
        `R4-3/D positive: ${tc.label}`,
      ).toBe(true);
    }

    const nonVegNegatives: Array<{
      label: string;
      dishName: string;
      description?: string;
    }> = [
      {
        label: 'co-equal Optional: veggie list',
        dishName: 'Optional: Chicken, Beef, or Veggie Stir Fry',
      },
      {
        label: 'co-equal Optional: vegetarian list',
        dishName: 'Optional: Chicken, Beef, or Vegetarian Stir Fry',
      },
      {
        label: 'co-equal Optional: two-item list',
        dishName: 'Optional: Chicken or Veggie Stir Fry',
      },
      {
        label: 'mid-list choice of vegetarian',
        dishName: 'Stir Fry — Choice of chicken, vegetarian, or beef',
      },
      {
        label: 'multi-comma choice of vegetarian',
        dishName: 'Stir Fry — Choice of chicken, beef, vegetarian, or pork',
      },
      {
        label: 'vegetarian broth available',
        dishName: 'Chicken Pho',
        description:
          'Shredded chicken noodle soup. Vegetarian broth available.',
      },
      {
        label: 'not vegan or vegetarian friendly',
        dishName: 'House Pho',
        description:
          'Warning: their pho is not vegan or vegetarian friendly',
      },
      {
        label: 'not a vegetarian soup',
        dishName: 'House Pho',
        description: 'Note: this pho is not a vegetarian soup',
      },
      {
        label: 'Non-chay crab soup',
        dishName: 'Non-chay crab soup',
      },
      {
        label: 'Vietnamese không chay',
        dishName: 'Súp cua không chay',
      },
      {
        label: 'meat-free option available',
        dishName: 'Chicken Soup (meat-free option available)',
      },
    ];
    for (const tc of nonVegNegatives) {
      expect(
        detectVegetarianContext({
          dishName: tc.dishName,
          description: tc.description,
          restaurantName: 'Bay Bistro',
        }).isVegetarian,
        `R4-3/D negative: ${tc.label}`,
      ).toBe(false);
    }

    expect(queryRequestsVegetarianOrVegan('Non-chay crab soup')).toBe(false);
    expect(queryRequestsVegetarianOrVegan('Súp cua không chay')).toBe(false);
    expect(extractModifiersFromQuery('crab soup non chay')).toMatchObject({
      baseQuery: 'crab soup non chay',
      modifiers: [],
    });
  });

  it('R4-1 & R4-2 Tier 0 LocalMenuIndex E2E: confirms meat+veggie queries & Chicken Veggie Soup while rejecting Beef Veggie Pho on vegetarian pho', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r5-tier0-'));
    const dbPath = path.join(dir, 'index.sqlite');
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
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      const addDish = (
        rest: string,
        raw: string,
        canon: string,
        desc: string,
        vec: number[],
      ) => {
        let r = db
          .prepare('SELECT id FROM restaurants WHERE name = ?')
          .get(rest) as { id: number } | undefined;
        if (!r) {
          r = db
            .prepare(
              `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
               VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', 37.3382, -121.8863, 'official_site') RETURNING id`,
            )
            .get(rest) as { id: number };
        }
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, source_url)
             VALUES (?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, raw, canon, desc) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, '', ?, '', '')`,
        ).run(d.id, raw, canon, desc);
        const v = new Int8Array(vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-${d.id}`,
          new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
          computeL2NormInt8(v),
        );
      };

      addDish(
        'Golden Wok',
        'Chicken Veggie Stir Fry',
        'Chicken Veggie Stir Fry',
        'Wok-seared chicken breast with broccoli and carrots',
        [100, 0, 0, 0],
      );
      addDish(
        'Golden Wok',
        'Beef Veggie Bowl',
        'Beef Veggie Bowl',
        'Sliced beef and steamed vegetables over rice',
        [100, 0, 0, 0],
      );
      addDish(
        'Golden Wok',
        'Veggie w/ Teriyaki Chicken',
        'Veggie w/ Teriyaki Chicken',
        'Grilled teriyaki chicken with mixed vegetables',
        [100, 0, 0, 0],
      );
      addDish(
        'Saigon Grill',
        'Beef Veggie Pho',
        'Beef Veggie Pho',
        'Sliced rare beef and mixed vegetables in beef broth',
        [0, 100, 0, 0],
      );
      addDish(
        'Saigon Grill',
        'Chicken Veggie Soup',
        'Chicken Veggie Soup',
        'Shredded chicken breast and seasonal vegetables in clear chicken broth',
        [0, 0, 100, 0],
      );
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async (text) => {
        const lower = text.toLowerCase();
        const vec = new Int8Array(
          lower.includes('pho')
            ? [0, 100, 0, 0]
            : lower.includes('soup')
              ? [0, 0, 100, 0]
              : [100, 0, 0, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        const normQ = rawQuery.toLowerCase();
        return {
          verdicts: new Map(
            candidates.map((c) => {
              const normC = c.rawName.toLowerCase();
              if (normQ === normC) return [c.signatureHash, 'exact' as const];
              if (normQ.includes('pho') && normC.includes('pho')) {
                return [c.signatureHash, 'exact' as const];
              }
              if (
                normQ.includes('chicken soup') &&
                normC.includes('chicken veggie soup')
              ) {
                return [c.signatureHash, 'exact' as const];
              }
              return [c.signatureHash, 'reject' as const];
            }),
          ),
          modelId: 'mock',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
      },
    });

    try {
      // R4-1: Meat+veggie queries return Golden Wok as confirmed_menu
      for (const q of [
        'chicken veggie stir fry',
        'beef veggie bowl',
        'veggie w/ teriyaki chicken',
      ]) {
        const res = await idx.searchLocalIndex({
          query: q,
          lat: 37.3382,
          lng: -121.8863,
          radiusMiles: 10,
          refresh: true,
          cache,
        });
        expect(res.stageBUsed).toBe(true);
        expect(res.stageBOmissions).toBe(0);
        expect(
          res.restaurants.map((r) => r.name),
          `Tier 0 R4-1 query: ${q}`,
        ).toEqual(['Golden Wok']);
        expect(res.restaurants[0].matchTier).toBe('confirmed_menu');
      }

      // R4-2: "vegetarian pho" MUST reject "Beef Veggie Pho" even when Stage B hallucinates 'exact'
      const vegPhoRes = await idx.searchLocalIndex({
        query: 'vegetarian pho',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(vegPhoRes.stageBUsed).toBe(true);
      expect(vegPhoRes.stageBOmissions).toBe(0);
      expect(vegPhoRes.restaurants).toEqual([]);

      // R4-2: "chicken soup" MUST keep "Chicken Veggie Soup" as confirmed_menu (not demoted to similar_dish)
      const chickenSoupRes = await idx.searchLocalIndex({
        query: 'chicken soup',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(chickenSoupRes.stageBUsed).toBe(true);
      expect(chickenSoupRes.stageBOmissions).toBe(0);
      expect(chickenSoupRes.restaurants.map((r) => r.name)).toEqual([
        'Saigon Grill',
      ]);
      expect(chickenSoupRes.restaurants[0].matchTier).toBe('confirmed_menu');
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R4-1, R4-2 & Attack E Live HTML + placesHydrator E2E: confirms meat+veggie HTML, rejects Beef Veggie Pho HTML, and preserves mixed veggie modifierMatch', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/golden-wok',
        '<html><body><h1>Menu</h1><p>Chicken Veggie Stir Fry - $14.00</p><p>Beef Veggie Bowl - $15.00</p><p>Beef with Mixed Veggie - $15.50</p></body></html>',
      ],
      [
        'https://93.184.216.34/saigon-grill',
        '<html><body><h1>Menu</h1><p>Beef Veggie Pho - $15.00 Rare beef and mixed vegetables in beef broth</p></body></html>',
      ],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const html = htmlByUrl.get(url);
        if (!html) return new Response('Not Found', { status: 404 });
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const emptyGroundingBatchFn = async ({
      candidates: cands,
    }: {
      candidates: Array<{ placeId: string }>;
    }) => ({
      matches: new Map(),
      respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
      succeeded: true,
    });

    const baseCandidate = {
      address: '100 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 1.0,
      rating: 4.5,
      ratingCount: 120,
      priceLevel: '$$' as const,
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      googleMapsUri: 'https://maps.google.com/?q=test',
      cuisineLabel: 'Asian',
      reviews: [],
    };

    try {
      const counters = { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 };

      // R4-1 Live HTML: meat+veggie queries confirm
      for (const q of ['chicken veggie stir fry', 'beef veggie bowl']) {
        const exp = await expandDishQuery(q, cache, { skipLlm: true });
        const res = await verifyCandidateWave({
          candidates: [
            {
              ...baseCandidate,
              placeId: `p-r5-${q.replace(/\W+/g, '-')}`,
              name: 'Golden Wok',
              websiteUri: 'https://93.184.216.34/golden-wok',
            },
          ],
          expansion: exp.expansion,
          cache,
          refresh: true,
          counters,
          onResult: () => {},
          onProgress: () => {},
          verifyGroundingBatchFn: emptyGroundingBatchFn,
        });
        expect(res[0].evidence.tier, `live HTML R4-1: ${q}`).toBe(
          'confirmed_menu',
        );
      }

      // R4-2 Live HTML: "vegetarian pho" rejects "Beef Veggie Pho"
      const vegPhoExp = await expandDishQuery('vegetarian pho', cache, {
        skipLlm: true,
      });
      const vegPhoRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r5-saigon-grill',
            name: 'Saigon Grill',
            websiteUri: 'https://93.184.216.34/saigon-grill',
          },
        ],
        expansion: vegPhoExp.expansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(vegPhoRes[0].evidence.tier).toBe('cuisine_only');

      // Attack E: "Beef with Mixed Veggie" gets modifierMatch: true in both live verifier and placesHydrator
      const mixedVeggieExp = await expandDishQuery('beef with mixed veggie', cache, {
        skipLlm: true,
      });
      expect(mixedVeggieExp.expansion.modifiers).toContain('mixed veggie');
      const mixedVeggieCounters = {
        cacheHits: 0,
        bedrockCalls: 0,
        geminiGroundingCalls: 0,
      };
      const mixedVeggieLive = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r5-golden-wok-mixed-veggie',
            name: 'Golden Wok',
            websiteUri: 'https://93.184.216.34/golden-wok',
          },
        ],
        expansion: mixedVeggieExp.expansion,
        cache,
        refresh: true,
        counters: mixedVeggieCounters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });
      expect(mixedVeggieLive[0].evidence.tier).toBe('confirmed_menu');
      expect(mixedVeggieLive[0].evidence.modifierMatch).toBe(true);
      expect(mixedVeggieLive[0].evidence.snippet).toContain(
        'Beef with Mixed Veggie',
      );
      expect(mixedVeggieCounters.bedrockCalls).toBe(0);

      const hydrated = await hydrateLocalRestaurants(
        [
          {
            shardId: 's1',
            restaurantId: 2,
            placeId: 'local:s1:2',
            externalId: null,
            name: 'Golden Wok',
            address: '100 Story Rd',
            city: 'SAN JOSE',
            postalCode: '95122',
            lat: 37.3382,
            lng: -121.8863,
            distanceMiles: 1.0,
            phone: null,
            websiteUrl: null,
            sourceType: 'official_site',
            matchTier: 'confirmed_menu',
            bestRrfScore: 0.05,
            bestVectorScore: 0.9,
            clusterLabels: new Map([
              ['beef with mixed veggie', 'Beef with Mixed Veggie'],
            ]),
            matchedDishes: [
              {
                dishId: 2,
                name: 'Beef with Mixed Veggie',
                canonicalName: 'Beef with Mixed Veggie',
                nativeName: null,
                category: 'Entrees',
                description: 'Sliced tender beef stir-fried with mixed veggie',
                dietaryTags: [],
                price: '$15.50',
                sourceUrl: null,
                clusterKey: 'beef with mixed veggie',
              },
            ],
          },
        ],
        cache,
        { skipNetwork: true, modifiers: ['mixed veggie'] },
      );
      expect(hydrated.restaurants[0].evidence.modifierMatch).toBe(true);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });

  it('ReDoS timing sanity: Round 5 regexes stay linear on pathological repeated inputs', () => {
    const pathological = [
      'Veggie Wrap (' + 'add grilled chicken +$4, '.repeat(60) + 'tofu)',
      'Optional: ' + 'chicken, beef, '.repeat(60) + 'or veggie stir fry',
      'Choice of ' + 'chicken, '.repeat(60) + 'vegetarian, or beef',
      'not ' + 'vegan or '.repeat(60) + 'vegetarian friendly',
      'Veggie Pad Thai (' + 'w/o fish sauce, '.repeat(60) + 'shrimp paste)',
    ];
    const start = performance.now();
    for (const text of pathological) {
      detectVegetarianContext({ dishName: text, description: text });
      queryRequestsVegetarianOrVegan(text);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('Round 6 targeted refinement: R5-1..R5-4 and minor hardening', () => {
  it('R5-1 unit + grounding: strips adjective-qualified vegetable accompaniment before animal protein while preserving genuine mock meats', () => {
    const accompanimentDishes = [
      'Mixed Veggie Chicken Stir Fry',
      'Fresh Veggie Beef Bowl',
      'Steamed Veggie Shrimp Plate',
      'Sauteed Veggie Pork Stir Fry',
      'Sautéed Veggie Beef Bowl',
      'Stir-Fried Veggie Chicken',
      'Extra Veggie Chicken Bowl',
    ];
    for (const dishName of accompanimentDishes) {
      const ctx = detectVegetarianContext({
        dishName,
        description: 'Savory wok-tossed house special',
      });
      expect(ctx.isVegetarian, `candidate should be non-veg: ${dishName}`).toBe(
        false,
      );
      expect(ctx.isMockMeat, `candidate should not be mock-meat: ${dishName}`).toBe(
        false,
      );
      expect(
        queryRequestsVegetarianOrVegan(dishName.toLowerCase()),
        `query should be non-veg: ${dishName}`,
      ).toBe(false);
    }

    const mockMeatDishes = [
      'Veggie Chicken',
      'Crispy Veggie Chicken',
      'Grilled Veggie Beef',
      'BBQ Veggie Pork',
      'Veggie Crab Soup',
      'Veggie Mutton Curry',
    ];
    for (const dishName of mockMeatDishes) {
      const ctx = detectVegetarianContext({ dishName });
      expect(ctx.isVegetarian, `mock meat should be veg: ${dishName}`).toBe(true);
      expect(ctx.isMockMeat, `mock meat flag should be true: ${dishName}`).toBe(
        true,
      );
    }
    expect(queryRequestsVegetarianOrVegan('veggie mutton')).toBe(true);

    // Meatless adjective-qualified veggie dishes stay vegetarian
    expect(
      detectVegetarianContext({ dishName: 'Fresh Veggie Soup' }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({ dishName: 'Mixed Veggie Tofu Stir Fry' })
        .isVegetarian,
    ).toBe(true);

    // Live grounding: "vegetarian chicken" rejects "Mixed Veggie Chicken Stir Fry",
    // while "chicken stir fry" confirms it
    const vegChickenGrounded = classifyGroundedDishMatch({
      proposedTier: 'confirmed_menu',
      matchedItemName: 'Mixed Veggie Chicken Stir Fry',
      snippet:
        'Mixed Veggie Chicken Stir Fry - $14.25 Tender sliced chicken breast with mixed vegetables',
      rawQuery: 'vegetarian chicken',
      canonicalQueryName: 'Chicken',
      variants: ['chicken', 'vegetarian chicken'],
      relatedCousins: [],
      modifiers: ['vegetarian'],
      restaurantName: 'Wok Express',
    });
    expect(vegChickenGrounded).toBe('cuisine_only');

    const chickenStirFryGrounded = classifyGroundedDishMatch({
      proposedTier: 'confirmed_menu',
      matchedItemName: 'Mixed Veggie Chicken Stir Fry',
      snippet:
        'Mixed Veggie Chicken Stir Fry - $14.25 Tender sliced chicken breast with mixed vegetables',
      rawQuery: 'chicken stir fry',
      canonicalQueryName: 'Chicken Stir Fry',
      variants: ['chicken stir fry'],
      relatedCousins: [],
      modifiers: [],
      restaurantName: 'Wok Express',
    });
    expect(chickenStirFryGrounded).toBe('confirmed_menu');
  });

  it('R5-1 & R5-2 Tier 0 LocalMenuIndex E2E: rejects Mixed Veggie Chicken on veg query, keeps it confirmed on meat query, and rejects ASCII-folded Com Chay Cha Bong on com chay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r6-e2e-'));
    const dbPath = path.join(dir, 'menu.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT, city TEXT, postal_code TEXT,
          lat REAL NOT NULL, lng REAL NOT NULL, phone TEXT, website_url TEXT,
          source_type TEXT, external_id TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL, raw_name TEXT NOT NULL,
          canonical_name TEXT NOT NULL, native_name TEXT,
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
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      const addDish = (
        rest: string,
        raw: string,
        canon: string,
        nativeName: string | null,
        desc: string,
        vec: number[],
      ) => {
        let r = db
          .prepare('SELECT id FROM restaurants WHERE name = ?')
          .get(rest) as { id: number } | undefined;
        if (!r) {
          r = db
            .prepare(
              `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
               VALUES (?, '100 Story Rd', 'SAN JOSE', '95122', 37.3382, -121.8863, 'official_site') RETURNING id`,
            )
            .get(rest) as { id: number };
        }
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, description, is_addon, source_url)
             VALUES (?, ?, ?, ?, ?, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, raw, canon, nativeName, desc) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, ?, ?, '', '')`,
        ).run(d.id, raw, canon, nativeName ?? '', desc);
        const v = new Int8Array(vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-${d.id}`,
          new Uint8Array(v.buffer, v.byteOffset, v.byteLength),
          computeL2NormInt8(v),
        );
      };

      addDish(
        'Wok Express',
        'Mixed Veggie Chicken Stir Fry',
        'Mixed Veggie Chicken Stir Fry',
        null,
        'Tender sliced chicken breast stir-fried with broccoli, carrots, and snap peas',
        [100, 0, 0, 0],
      );
      addDish(
        'Lotus Veggie House',
        'Crispy Veggie Chicken',
        'Crispy Veggie Chicken',
        null,
        'Crispy plant-based soy chicken glazed in sweet sesame sauce',
        [100, 0, 0, 0],
      );
      addDish(
        'Saigon Street Eats',
        'Cơm Cháy Chà Bông',
        'Com Chay Cha Bong',
        'Cơm Cháy Chà Bông',
        'Crispy scorched rice topped with savory pork floss',
        [0, 100, 0, 0],
      );
      addDish(
        'Zen Lotus Kitchen',
        'Cơm Chay Thập Cẩm',
        'Com Chay Thap Cam',
        'Cơm Chay Thập Cẩm',
        'Assorted vegetarian rice plate with braised tofu and mushrooms',
        [0, 100, 0, 0],
      );
      addDish(
        'Pho House',
        'Veggie Pho',
        'Veggie Pho',
        null,
        'Rice noodles in aromatic vegetable broth with tofu and bok choy',
        [0, 0, 100, 0],
      );
      addDish(
        'Pho Saigon',
        'Pho Tai',
        'Pho Tai',
        'Phở Tái',
        'Rare beef noodle soup simmered in rich beef bone broth',
        [0, 0, 100, 0],
      );
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async (text) => {
        const lower = text.toLowerCase();
        const vec = new Int8Array(
          lower.includes('pho')
            ? [0, 0, 100, 0]
            : lower.includes('com') || lower.includes('cơm')
              ? [0, 100, 0, 0]
              : [100, 0, 0, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      // Permissive Stage B mock returning 'exact' for all domain-matched candidates
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        const lowerQ = rawQuery.toLowerCase();
        return {
          verdicts: new Map(
            candidates.map((c) => {
              const lowerC = c.rawName.toLowerCase();
              if (lowerQ.includes('chicken') && lowerC.includes('chicken')) {
                return [c.signatureHash, 'exact' as const];
              }
              if (
                (lowerQ.includes('com') || lowerQ.includes('cơm')) &&
                (lowerC.includes('cơm') || lowerC.includes('com'))
              ) {
                return [c.signatureHash, 'exact' as const];
              }
              return [c.signatureHash, 'reject' as const];
            }),
          ),
          modelId: 'mock',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
      },
    });

    try {
      // R5-1: "vegetarian chicken" MUST reject "Mixed Veggie Chicken Stir Fry" and confirm "Crispy Veggie Chicken"
      const vegChickenRes = await idx.searchLocalIndex({
        query: 'vegetarian chicken',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(vegChickenRes.stageBUsed).toBe(true);
      expect(vegChickenRes.stageBOmissions).toBe(0);
      expect(vegChickenRes.restaurants.map((r) => r.name)).toEqual([
        'Lotus Veggie House',
      ]);
      expect(vegChickenRes.restaurants[0].matchTier).toBe('confirmed_menu');

      // R5-1: "chicken stir fry" MUST keep "Mixed Veggie Chicken Stir Fry" as confirmed_menu
      const chickenStirFryRes = await idx.searchLocalIndex({
        query: 'chicken stir fry',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(chickenStirFryRes.stageBUsed).toBe(true);
      expect(chickenStirFryRes.stageBOmissions).toBe(0);
      const wokExpress = chickenStirFryRes.restaurants.find(
        (r) => r.name === 'Wok Express',
      );
      expect(wokExpress?.matchTier).toBe('confirmed_menu');

      // R5-2: "cơm chay" MUST reject "Cơm Cháy Chà Bông" even with ASCII canonical_name "Com Chay Cha Bong"
      const comChayRes = await idx.searchLocalIndex({
        query: 'cơm chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(comChayRes.stageBUsed).toBe(true);
      expect(comChayRes.stageBOmissions).toBe(0);
      expect(comChayRes.restaurants.map((r) => r.name)).toEqual([
        'Zen Lotus Kitchen',
      ]);
      expect(comChayRes.restaurants[0].matchTier).toBe('confirmed_menu');

      // R5-3: "meat-free pho" with skipLlm: true rescues Pho House via curated pho variants
      const meatFreePhoRes = await idx.searchLocalIndex({
        query: 'meat-free pho',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        skipLlm: true,
        cache,
      });
      expect(meatFreePhoRes.restaurants.map((r) => r.name)).toEqual([
        'Pho House',
      ]);
      expect(meatFreePhoRes.restaurants[0].matchTier).toBe('confirmed_menu');
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R5-2 unit: suppresses ASCII chay transliteration when primary Vietnamese fields have tonal cháy/chảy without literal chay, while preserving Cơm Cháy Chay and explicit markers', () => {
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy Chà Bông',
        canonicalName: 'Com Chay Cha Bong',
        nativeName: 'Cơm Cháy Chà Bông',
        description: 'Crispy scorched rice topped with savory pork floss',
      }).isVegetarian,
    ).toBe(false);

    expect(
      detectVegetarianContext({
        dishName: 'Bánh Bao Trứng Muối Chảy',
        canonicalName: 'Banh Bao Trung Muoi Chay',
        nativeName: 'Bánh Bao Trứng Muối Chảy',
        category: 'Banh Chay',
        dietaryTags: ['com chay'],
        description: 'Banh bao trung muoi chay with salted egg custard',
      }).isVegetarian,
    ).toBe(false);

    // Dish explicitly has BOTH tonal cháy AND vegetarian chay -> stays vegetarian
    const comChayChay = detectVegetarianContext({
      dishName: 'Cơm Cháy Chay',
      canonicalName: 'Com Chay Chay',
      nativeName: 'Cơm Cháy Chay',
      description: 'Crispy scorched rice with vegetarian mushroom floss',
    });
    expect(comChayChay.isVegetarian).toBe(true);
    expect(comChayChay.reasons).toContain('dish_chay');

    // Explicit non-chay markers (vegan/vegetarian/CJK) and vegetarian restaurant still work
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy',
        canonicalName: 'Com Chay',
        description: 'Vegan crispy rice with braised mushrooms',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy',
        canonicalName: 'Com Chay',
        restaurantName: 'Quán Chay Bồ Đề',
      }).isVegetarianRestaurant,
    ).toBe(true);
  });

  it('R5-3 unit: wires meat-free / meat free in dishExpander while guarding non-meat-free / not meat-free', async () => {
    expect(extractModifiersFromQuery('meat-free pho')).toMatchObject({
      baseQuery: 'pho',
      modifiers: ['meat-free'],
    });
    expect(extractModifiersFromQuery('meat free pho')).toMatchObject({
      baseQuery: 'pho',
      modifiers: ['meat-free'],
    });
    expect(extractModifiersFromQuery('pho meat-free')).toMatchObject({
      baseQuery: 'pho',
      modifiers: ['meat-free'],
    });
    expect(extractModifiersFromQuery('vietnamese meat-free pho')).toMatchObject({
      baseQuery: 'vietnamese pho',
      modifiers: ['meat-free'],
    });

    // Guarded negations must NOT extract meat-free
    for (const neg of [
      'non-meat-free pho',
      'not meat-free pho',
      'pho not meat-free',
    ]) {
      expect(
        extractModifiersFromQuery(neg).modifiers,
        `negated meat-free should not extract modifier: ${neg}`,
      ).toEqual([]);
      expect(queryRequestsVegetarianOrVegan(neg)).toBe(false);
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const phoExp = await expandDishQuery('meat-free pho', cache, {
        skipLlm: true,
      });
      expect(phoExp.expansion.modifiers).toContain('meat-free');
      expect(phoExp.expansion.canonicalName.toLowerCase()).toBe('pho');
      expect(phoExp.expansion.variants).toContain('pho');

      const bbhExp = await expandDishQuery('meat-free bun bo hue', cache, {
        skipLlm: true,
      });
      expect(bbhExp.expansion.modifiers).toContain('meat-free');
      expect(bbhExp.expansion.canonicalName).toBe('Bún Bò Huế');
      expect(bbhExp.expansion.variants).toContain('bún bò huế');
    } finally {
      cache.close();
    }
  });

  it('R5-4 & Minor hardening: single-negator allergen+animal chains, plural/compound negations, extra add-on adjectives, parenthesized prices, không phải chay, and non-protein choice lists', () => {
    // R5-4: All 8 Challenger 2 allergen+animal / add-on / parenthesized price cases -> true
    const vegAllowedCases = [
      {
        dishName: 'Veggie Pad Thai',
        description: 'Rice noodles with tofu and bean sprouts (no egg or fish sauce)',
      },
      {
        dishName: 'Veggie Pad Thai',
        description: 'Rice noodles with tofu and bean sprouts (w/o egg or fish sauce)',
      },
      {
        dishName: 'Veggie Fried Rice',
        description: 'Jasmine rice with seasonal greens (without egg, oyster sauce)',
      },
      {
        dishName: 'Veggie Pho',
        description: 'Aromatic herbal soup (no MSG or beef broth)',
      },
      {
        dishName: 'Veggie Wrap',
        description: 'Fresh greens and avocado wrap (no dairy, cheese, or meat)',
      },
      {
        dishName: 'Veggie Pho',
        description: 'Tofu and bok choy in herbal broth (add rare beef +$4)',
      },
      {
        dishName: 'Veggie Bowl',
        description: 'Steamed broccoli and rice (add spicy chicken +$3)',
      },
      {
        dishName: 'Veggie Wrap',
        description: 'Grilled veggies and hummus (add chicken (+$4), shrimp (+$5))',
      },
      // Reviewer 2 Finding 2: plural & compound proteins ordered longer-first
      {
        dishName: 'Veggie Soup',
        description: 'Clear mushroom broth (no crabs, shrimp)',
      },
      {
        dishName: 'Veggie Pasta',
        description: 'Garlic olive oil pasta (no clams, mussels)',
      },
      {
        dishName: 'Veggie Pho',
        description: 'Vegetable broth noodle soup (no meatballs, beef)',
      },
      {
        dishName: 'Veggie Ramen',
        description: 'Miso sesame broth with tofu (add pork belly, chicken)',
      },
      // Reviewer 2 Finding 1: non-protein Choice of clause must NOT strip trailing veg broth/sauce
      {
        dishName: 'Tofu Pho',
        description: 'Choice of rice noodles or egg noodles, vegan broth',
      },
      {
        dishName: 'Tofu Bowl',
        description: 'Choice of white or brown rice, vegetarian sauce',
      },
    ];
    for (const c of vegAllowedCases) {
      expect(
        detectVegetarianContext(c).isVegetarian,
        `expected vegetarian: ${c.dishName} — ${c.description}`,
      ).toBe(true);
    }

    // Protein choice lists and negated non-veg dishes MUST stay non-vegetarian
    const nonVegCases = [
      {
        dishName: 'Stir Fry',
        description: 'Choice of chicken, vegetarian, or beef',
      },
      {
        dishName: 'Optional: Chicken, Beef, or Vegetarian Stir Fry',
        description: 'House wok stir fry',
      },
      {
        dishName: 'Súp cua không phải chay',
        description: 'Real crab and asparagus soup',
      },
      {
        dishName: 'Beef Veggie Pho',
        description: 'Rare beef pho (no garlic, no onions)',
      },
      {
        dishName: 'Chicken Pad Thai',
        description: 'Stir-fried rice noodles (no peanuts, no egg)',
      },
    ];
    for (const c of nonVegCases) {
      expect(
        detectVegetarianContext(c).isVegetarian,
        `expected non-veg: ${c.dishName} — ${c.description}`,
      ).toBe(false);
    }

    // Vietnamese "không phải chay" query and modifier extraction
    expect(queryRequestsVegetarianOrVegan('súp cua không phải chay')).toBe(false);
    expect(queryRequestsVegetarianOrVegan('sup cua khong phai chay')).toBe(false);
    expect(
      extractModifiersFromQuery('súp cua không phải chay').modifiers,
    ).not.toContain('chay');
  });

  it('ReDoS timing sanity: Round 6 regex additions stay linear on pathological repeated inputs', () => {
    const pathological = [
      'mixed '.repeat(60) + 'veggie chicken stir fry',
      'Veggie Wrap (' + 'add spicy chicken (+$4), '.repeat(60) + 'tofu)',
      'Veggie Pad Thai (' + 'no egg or fish sauce, '.repeat(60) + 'oyster sauce)',
      'Tofu Pho — Choice of ' + 'rice noodles, '.repeat(60) + 'vegan broth',
      'Súp cua ' + 'không phải chay / '.repeat(60) + 'vegetarian',
    ];
    const start = performance.now();
    for (const text of pathological) {
      detectVegetarianContext({ dishName: text, description: text });
      queryRequestsVegetarianOrVegan(text);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('Round 7 targeted refinement: offline verifier hit preference, BBQ/hyphen accompaniment, ASCII dishName + tonal nativeName, not-a negation, and choice/negated-protein polish', () => {
  it('Fix 2 Live HTML: prefers modifier-matching confirmed_menu hit with zero Bedrock calls and falls back to first confirmed_menu hit when no hit matches modifier', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/multi-hit-menu',
        '<html><body><h1>Menu</h1><p>Beef Veggie Bowl - $15.00</p><p>Beef with Mixed Veggie - $15.50</p></body></html>',
      ],
      [
        'https://93.184.216.34/fallback-only-menu',
        '<html><body><h1>Menu</h1><p>Beef Noodle Soup - $14.00</p><p>Beef Stir Fry - $15.00</p></body></html>',
      ],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const html = htmlByUrl.get(url);
        if (!html) return new Response('Not Found', { status: 404 });
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const emptyGroundingBatchFn = async ({
      candidates: cands,
    }: {
      candidates: Array<{ placeId: string }>;
    }) => ({
      matches: new Map(),
      respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
      succeeded: true,
    });

    const baseCandidate = {
      address: '200 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 1.0,
      rating: 4.6,
      ratingCount: 150,
      priceLevel: '$$' as const,
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      googleMapsUri: 'https://maps.google.com/?q=r7-test',
      cuisineLabel: 'Asian',
      reviews: [],
    };

    try {
      const counters = { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 };
      const exp = await expandDishQuery('beef with mixed veggie', cache, {
        skipLlm: true,
      });
      expect(exp.expansion.modifiers).toContain('mixed veggie');

      const preferredRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r7-multi-hit',
            name: 'Golden Wok',
            websiteUri: 'https://93.184.216.34/multi-hit-menu',
          },
        ],
        expansion: exp.expansion,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
      });

      expect(preferredRes[0].evidence.tier).toBe('confirmed_menu');
      expect(preferredRes[0].evidence.modifierMatch).toBe(true);
      expect(preferredRes[0].evidence.snippet).toContain(
        'Beef with Mixed Veggie',
      );
      expect(preferredRes[0].evidence.price).toBe('$15.50');
      expect(counters.bedrockCalls).toBe(0);

      // When no hit matches modifier, still falls back to first confirmed_menu hit
      const fallbackCounters = {
        cacheHits: 0,
        bedrockCalls: 0,
        geminiGroundingCalls: 0,
      };
      const fallbackRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r7-fallback-only',
            name: 'Plain Beef Kitchen',
            websiteUri: 'https://93.184.216.34/fallback-only-menu',
          },
        ],
        expansion: exp.expansion,
        cache,
        refresh: true,
        counters: fallbackCounters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: async () => ({ result: null, usedBedrock: false }),
      });
      expect(fallbackRes[0].evidence.tier).toBe('confirmed_menu');
      expect(fallbackRes[0].evidence.snippet).toContain('Beef Noodle Soup');
      expect(fallbackCounters.bedrockCalls).toBe(0);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });

  it('Fix 3 unit + grounding: handles BBQ/barbecue and hyphenated veggie accompaniments while preserving genuine BBQ mock meats', () => {
    const nonVegAccompanimentDishes = [
      'Mixed Veggie BBQ Pork Stir Fry',
      'Fresh Veggie BBQ Chicken',
      'Steamed Veggie BBQ Pork',
      'Mixed Veggie Barbecue Ribs',
      'Mixed-Veggie Chicken Stir Fry',
      'Mixed Veggie-Chicken Stir Fry',
      'Fresh Veggie-Beef Bowl',
      'Mixed-Veggie-BBQ-Pork',
    ];
    for (const dishName of nonVegAccompanimentDishes) {
      const ctx = detectVegetarianContext({ dishName });
      expect(ctx.isVegetarian, `dishName should be non-veg: ${dishName}`).toBe(
        false,
      );
      expect(ctx.isMockMeat, `dishName should not be mock meat: ${dishName}`).toBe(
        false,
      );
      expect(
        queryRequestsVegetarianOrVegan(dishName),
        `query should not request veg: ${dishName}`,
      ).toBe(false);
    }

    // Genuine mock meats stay vegetarian + mock meat
    for (const mockMeat of ['BBQ Veggie Pork', 'Veggie BBQ Pork']) {
      const ctx = detectVegetarianContext({ dishName: mockMeat });
      expect(ctx.isVegetarian, `mock meat should be veg: ${mockMeat}`).toBe(true);
      expect(ctx.isMockMeat, `mock meat flag should be true: ${mockMeat}`).toBe(
        true,
      );
    }

    // Grounding alignment for Mixed Veggie BBQ Pork Stir Fry
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Mixed Veggie BBQ Pork Stir Fry',
        snippet: 'Mixed Veggie BBQ Pork Stir Fry - $15.95',
        variants: ['vegetarian pork', 'pork'],
        relatedCousins: [],
        restaurantName: 'Canton BBQ Wok',
        rawQuery: 'vegetarian pork',
        canonicalQueryName: 'Pork',
        modifiers: ['vegetarian'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Mixed Veggie BBQ Pork Stir Fry',
        snippet: 'Mixed Veggie BBQ Pork Stir Fry - $15.95',
        variants: ['bbq pork'],
        relatedCousins: [],
        restaurantName: 'Canton BBQ Wok',
        rawQuery: 'bbq pork',
        canonicalQueryName: 'BBQ Pork',
        modifiers: [],
      }),
    ).toBe('confirmed_menu');
  });

  it('Fix 4 unit: suppresses ASCII dishName chay when nativeName carries tonal cháy/chảy without literal chay, while preserving Cơm Cháy Chay and veg venues/descriptions', () => {
    expect(
      detectVegetarianContext({
        dishName: 'Com Chay Cha Bong',
        canonicalName: 'Com Chay Cha Bong',
        nativeName: 'Cơm Cháy Chà Bông',
        description: 'Crispy scorched rice with pork floss',
      }).isVegetarian,
    ).toBe(false);

    expect(
      detectVegetarianContext({
        dishName: 'Banh Bao Trung Muoi Chay',
        canonicalName: 'Banh Bao Trung Muoi Chay',
        nativeName: 'Bánh Bao Trứng Muối Chảy',
        description: 'Salted egg custard lava bun',
      }).isVegetarian,
    ).toBe(false);

    // Genuine Cơm Cháy Chay with ASCII dishName + tonal+chay nativeName stays vegetarian
    const asciiComChayChay = detectVegetarianContext({
      dishName: 'Com Chay Chay',
      canonicalName: 'Com Chay Chay',
      nativeName: 'Cơm Cháy Chay',
      description: 'Crispy scorched rice with mushroom floss',
    });
    expect(asciiComChayChay.isVegetarian).toBe(true);
    expect(asciiComChayChay.reasons).toContain('dish_chay');

    // Veg restaurant and explicit Vegan description remain vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Com Chay Cha Bong',
        canonicalName: 'Com Chay Cha Bong',
        nativeName: 'Cơm Cháy Chà Bông',
        restaurantName: 'DiLac Vegetarian Cuisine',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Com Chay',
        canonicalName: 'Com Chay',
        nativeName: 'Cơm Cháy',
        description: 'Vegan crispy scorched rice with braised mushrooms',
      }).isVegetarian,
    ).toBe(true);
  });

  it('Fix 3 & Fix 4 Tier 0 LocalMenuIndex E2E (offline, hydeFn mocked): rejects ASCII Com Chay Cha Bong on cơm chay and Mixed Veggie BBQ Pork on vegetarian pork while confirming bbq pork', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r7-e2e-'));
    const dbPath = path.join(dir, 'menu.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT, city TEXT, postal_code TEXT,
          lat REAL NOT NULL, lng REAL NOT NULL, phone TEXT, website_url TEXT,
          source_type TEXT, external_id TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL, raw_name TEXT NOT NULL,
          canonical_name TEXT NOT NULL, native_name TEXT,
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
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      const addDish = (
        restName: string,
        rawName: string,
        canonicalName: string,
        nativeName: string | null,
        desc: string,
        vecArr: number[],
      ) => {
        let r = db
          .prepare('SELECT id FROM restaurants WHERE name = ?')
          .get(restName) as { id: number } | undefined;
        if (!r) {
          r = db
            .prepare(
              `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
               VALUES (?, '100 Main St', 'SAN JOSE', '95112', 37.3382, -121.8863, 'official_site') RETURNING id`,
            )
            .get(restName) as { id: number };
        }
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, source_url)
             VALUES (?, ?, ?, ?, 'Entrees', ?, '$14.95', 1495, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, rawName, canonicalName, nativeName, desc) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, ?, ?, '', '')`,
        ).run(d.id, rawName, canonicalName, nativeName ?? '', desc);
        const vec = new Int8Array(vecArr);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-r7-${d.id}`,
          new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
          computeL2NormInt8(vec),
        );
      };

      addDish(
        'ASCII Menu Bistro',
        'Com Chay Cha Bong',
        'Com Chay Cha Bong',
        'Cơm Cháy Chà Bông',
        'Crispy scorched rice topped with savory pork floss',
        [100, 0, 0, 0],
      );
      addDish(
        'Lotus Chay Kitchen',
        'Cơm Chay Thập Cẩm',
        'Com Chay Thap Cam',
        'Cơm Chay Thập Cẩm',
        'Vegetarian rice plate with braised tofu and mushrooms',
        [100, 0, 0, 0],
      );
      addDish(
        'Canton BBQ Wok',
        'Mixed Veggie BBQ Pork Stir Fry',
        'Mixed Veggie BBQ Pork Stir Fry',
        null,
        'Roasted BBQ pork wok-tossed with seasonal mixed vegetables',
        [0, 100, 0, 0],
      );
      addDish(
        'Bodhi Veggie House',
        'BBQ Veggie Pork',
        'BBQ Veggie Pork',
        null,
        'House-made plant-based soy BBQ pork',
        [0, 100, 0, 0],
      );
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async (text) => {
        const lower = text.toLowerCase();
        const vec = new Int8Array(
          lower.includes('pork') || lower.includes('bbq')
            ? [0, 100, 0, 0]
            : [100, 0, 0, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        const lowerQ = rawQuery.toLowerCase();
        return {
          verdicts: new Map(
            candidates.map((c) => {
              const lowerC = c.rawName.toLowerCase();
              if (
                (lowerQ.includes('com') || lowerQ.includes('cơm')) &&
                (lowerC.includes('com') || lowerC.includes('cơm'))
              ) {
                return [c.signatureHash, 'exact' as const];
              }
              if (lowerQ.includes('pork') && lowerC.includes('pork')) {
                return [c.signatureHash, 'exact' as const];
              }
              return [c.signatureHash, 'reject' as const];
            }),
          ),
          modelId: 'mock',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
      },
    });

    try {
      const comChayRes = await idx.searchLocalIndex({
        query: 'cơm chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(comChayRes.stageBUsed).toBe(true);
      expect(comChayRes.stageBOmissions).toBe(0);
      expect(comChayRes.restaurants.map((r) => r.name)).toEqual([
        'Lotus Chay Kitchen',
      ]);
      expect(comChayRes.restaurants[0].matchTier).toBe('confirmed_menu');

      const vegPorkRes = await idx.searchLocalIndex({
        query: 'vegetarian pork',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(vegPorkRes.stageBUsed).toBe(true);
      expect(vegPorkRes.stageBOmissions).toBe(0);
      expect(vegPorkRes.restaurants.map((r) => r.name)).toEqual([
        'Bodhi Veggie House',
      ]);
      expect(vegPorkRes.restaurants[0].matchTier).toBe('confirmed_menu');

      const bbqPorkRes = await idx.searchLocalIndex({
        query: 'bbq pork',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(bbqPorkRes.stageBUsed).toBe(true);
      expect(bbqPorkRes.stageBOmissions).toBe(0);
      const canton = bbqPorkRes.restaurants.find(
        (r) => r.name === 'Canton BBQ Wok',
      );
      expect(canton?.matchTier).toBe('confirmed_menu');
      const bodhi = bbqPorkRes.restaurants.find(
        (r) => r.name === 'Bodhi Veggie House',
      );
      expect(bodhi?.matchTier).toBe('similar_dish');
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Fix 5 unit: guards "not a" / "not an" before vegetarian/vegan/meat-free modifiers in dishExpander', () => {
    const negatedQueries = [
      'not a meat-free pho',
      'not a vegetarian pho',
      'not a vegan soup',
      'pho not a vegetarian',
      'soup not an vegetarian',
      'pho not a chay',
    ];
    for (const q of negatedQueries) {
      const ext = extractModifiersFromQuery(q);
      expect(ext.modifiers, `expected empty modifiers for: ${q}`).toEqual([]);
      expect(
        queryRequestsVegetarianOrVegan(q, ext.modifiers),
        `expected non-veg query for: ${q}`,
      ).toBe(false);
    }

    // Positive article phrasing remains unaffected
    expect(extractModifiersFromQuery('want a vegetarian pho').modifiers).toEqual([
      'vegetarian',
    ]);
    expect(
      extractModifiersFromQuery('vietnamese meat-free pho').modifiers,
    ).toEqual(['meat-free']);
  });

  it('Fix 6 unit: checks trailing choice-list animal proteins and allows any/animal-fat/animal-products inside negated protein chains', () => {
    // Trailing animal protein in Choice of list -> non-veg
    expect(
      detectVegetarianContext({
        dishName: 'Stir Fry',
        description: 'Choice of tofu, vegetarian, or chicken',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Banh Mi',
        description: 'Choice of tofu, vegetarian, or grilled pork',
      }).isVegetarian,
    ).toBe(false);

    // Non-protein Choice of lists stay vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Tofu Pho',
        description: 'Choice of rice noodles or egg noodles, vegan broth',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Tofu Stir Fry',
        description: 'Choice of tofu, vegetarian, or mushrooms',
      }).isVegetarian,
    ).toBe(true);

    // Negated protein chains with animal fat, animal products, and "any" stay vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Veggie Pho',
        description: 'Tofu pho (no MSG, animal fat, or beef broth)',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Veggie Pad Thai',
        description: 'Rice noodles with tofu (without any fish sauce)',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Veggie Soup',
        description:
          'Herbal mushroom soup (free of any animal products or chicken stock)',
      }).isVegetarian,
    ).toBe(true);

    // Meat dish with negated allergens still stays non-veg
    expect(
      detectVegetarianContext({
        dishName: 'Chicken Pho',
        description: 'Chicken noodle soup (no MSG, animal fat, or beef broth)',
      }).isVegetarian,
    ).toBe(false);
  });

  it('ReDoS timing sanity: Round 7 regex updates remain strictly linear on long pathological strings', () => {
    const pathological = [
      'mixed-'.repeat(120) + 'veggie-bbq-pork stir fry',
      'Veggie Pho (' + 'no MSG, any added animal fat, '.repeat(120) + 'beef broth)',
      'Stir Fry — Choice of ' + 'tofu, '.repeat(120) + 'vegetarian, or grilled pork',
      'Tofu Pho — Choice of ' + 'rice noodles, '.repeat(120) + 'vegan broth',
    ];
    const start = performance.now();
    for (const text of pathological) {
      detectVegetarianContext({ dishName: text, description: text });
      queryRequestsVegetarianOrVegan(text);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('Round 8 targeted refinement: punctuation-preserving mock-meat compounds (R7-1), description & bilingual HTML chay homograph suppression (R7-2), and tightened BBQ lookahead (R7-3)', () => {
  it('R7-1 unit & grounding: preserves clause/list punctuation for compound mock-meat matching and supports hyphenated multi-word proteins', () => {
    const nonVegPunctuatedAndHyphenated: Array<{
      dishName: string;
      description?: string;
    }> = [
      {
        dishName: 'Silken Tofu, Crab & Corn Soup',
        description: 'Fresh crab meat with silken tofu and sweet corn',
      },
      {
        dishName: 'Crab & Asparagus Soup',
        description: 'Rich soup with silken tofu, crab meat, and egg',
      },
      { dishName: 'Braised Tofu, Duck & Shiitake Mushrooms' },
      { dishName: 'Crispy Tofu, Bacon & Egg Fried Rice' },
      { dishName: 'Mixed Veggie — Chicken & Shrimp Stir Fry' },
      { dishName: 'Mixed Veggie | BBQ Pork' },
      { dishName: 'Mixed Veggie (Chicken or Beef)' },
      { dishName: 'Banh Mi (Veggie) / Pork Belly' },
      { dishName: 'Combo A: Spring Roll (Veggie) | Beef Pho' },
      { dishName: 'Steamed Veggie. Chicken Teriyaki' },
      { dishName: 'Mixed Veggie Char-Siu' },
      { dishName: 'Fresh-Veggie Char-Siu Bowl' },
      { dishName: 'Silken Tofu - Crab & Corn Soup' },
    ];

    for (const item of nonVegPunctuatedAndHyphenated) {
      const ctx = detectVegetarianContext(item);
      expect(
        ctx.isVegetarian,
        `expected non-veg: ${item.dishName} (${item.description ?? ''})`,
      ).toBe(false);
      expect(
        ctx.isMockMeat,
        `expected isMockMeat=false: ${item.dishName} (${item.description ?? ''})`,
      ).toBe(false);
      expect(
        queryRequestsVegetarianOrVegan(item.dishName),
        `expected non-veg query: ${item.dishName}`,
      ).toBe(false);
    }

    // Genuine mock-meat compounds with space or ASCII hyphen stay isVegetarian: true, isMockMeat: true
    const genuineMockMeats = [
      'Tofu Crab',
      'Tofu-Crab',
      'Veggie Chicken',
      'Veggie-Chicken',
      'Veggie BBQ Pork',
      'BBQ Veggie Pork',
      'Veggie-BBQ-Pork',
      'Plant-Based Beef',
      'Mock Duck',
      'Tofu (Mock Duck)',
      'Veggie Char-Siu',
    ];
    for (const mockMeat of genuineMockMeats) {
      const ctx = detectVegetarianContext({ dishName: mockMeat });
      expect(ctx.isVegetarian, `expected veg: ${mockMeat}`).toBe(true);
      expect(ctx.isMockMeat, `expected mock meat: ${mockMeat}`).toBe(true);
      expect(
        queryRequestsVegetarianOrVegan(mockMeat),
        `expected veg query: ${mockMeat}`,
      ).toBe(true);
    }

    // Grounding alignment for Silken Tofu, Crab & Corn Soup and Mixed Veggie Char-Siu
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Silken Tofu, Crab & Corn Soup',
        snippet:
          'Silken Tofu, Crab & Corn Soup $16.00 - Fresh crab meat with silken tofu and sweet corn',
        variants: ['crab soup', 'crab & corn soup', 'crab and corn soup'],
        relatedCousins: [],
        restaurantName: 'Golden Harbor Seafood',
        rawQuery: 'crab soup',
        canonicalQueryName: 'Crab Soup',
        modifiers: [],
      }),
    ).toBe('confirmed_menu');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Silken Tofu, Crab & Corn Soup',
        snippet:
          'Silken Tofu, Crab & Corn Soup $16.00 - Fresh crab meat with silken tofu and sweet corn',
        variants: ['crab soup', 'crab & corn soup'],
        relatedCousins: [],
        restaurantName: 'Golden Harbor Seafood',
        rawQuery: 'vegetarian crab soup',
        canonicalQueryName: 'Crab Soup',
        modifiers: ['vegetarian'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Mixed Veggie Char-Siu',
        snippet: 'Mixed Veggie Char-Siu $16.50 - Roast BBQ pork with mixed greens',
        variants: ['char siu', 'char-siu'],
        relatedCousins: [],
        restaurantName: 'Canton Roast Kitchen',
        rawQuery: 'char siu',
        canonicalQueryName: 'Char Siu',
        modifiers: [],
      }),
    ).toBe('confirmed_menu');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Mixed Veggie Char-Siu',
        snippet: 'Mixed Veggie Char-Siu $16.50 - Roast BBQ pork with mixed greens',
        variants: ['char siu', 'char-siu'],
        relatedCousins: [],
        restaurantName: 'Canton Roast Kitchen',
        rawQuery: 'vegetarian char siu',
        canonicalQueryName: 'Char Siu',
        modifiers: ['vegetarian'],
      }),
    ).toBe('cuisine_only');
  });

  it('R7-2 unit: suppresses ASCII chay across description and bilingual single-line HTML snippets when tonal cháy/chảy is present while preserving Cơm Cháy Chay and accented veg categories', () => {
    // Cross-field tonal cháy in description
    expect(
      detectVegetarianContext({
        dishName: 'Com Chay',
        canonicalName: 'Com Chay',
        nativeName: null,
        description:
          'Cơm Cháy Chà Bông — crispy scorched rice topped with pork floss',
        dietaryTags: '["chay"]',
      }).isVegetarian,
    ).toBe(false);

    // Bilingual single-line HTML snippets (dishName: null or combined title)
    expect(
      detectVegetarianContext({
        dishName: null,
        description:
          'Com Chay / Cơm Cháy Chà Bông - Crispy scorched rice with pork floss $12.00',
      }).isVegetarian,
    ).toBe(false);

    expect(
      detectVegetarianContext({
        dishName: null,
        description: 'Cơm Cháy (Com Chay) Chà Bông',
      }).isVegetarian,
    ).toBe(false);

    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy (Com Chay) Chà Bông',
      }).isVegetarian,
    ).toBe(false);

    expect(
      detectVegetarianContext({
        dishName: null,
        description:
          'Banh Bao Trung Muoi Chay / Bánh Bao Trứng Muối Chảy - Salted egg custard lava bun $6.50',
      }).isVegetarian,
    ).toBe(false);

    // Unaccented "Com Chay" category still respects suppression
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy Chà Bông',
        category: 'Com Chay',
        restaurantName: 'Saigon Street Bites',
      }).isVegetarian,
    ).toBe(false);

    // Genuine Cơm Cháy Chay (single-field, bilingual, and cross-field) stays vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy Chay',
        description: 'Crispy scorched rice with mushroom floss',
      }).isVegetarian,
    ).toBe(true);

    expect(
      detectVegetarianContext({
        dishName: 'Com Chay Chay',
        nativeName: 'Cơm Cháy Chay',
      }).isVegetarian,
    ).toBe(true);

    expect(
      detectVegetarianContext({
        dishName: null,
        description:
          'Com Chay Chay / Cơm Cháy Chay - Crispy scorched rice with mushroom floss $12.00',
      }).isVegetarian,
    ).toBe(true);

    // Accented Vietnamese vegetarian section headers ("Món Chay" / "Đồ Chay") remain vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy',
        category: 'Món Chay',
        restaurantName: 'Pho Saigon',
      }).isVegetarian,
    ).toBe(true);

    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy',
        category: 'Đồ Chay',
        restaurantName: 'Pho Saigon',
      }).isVegetarian,
    ).toBe(true);

    // Veg restaurant and explicit Vegan description remain vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Com Chay',
        nativeName: null,
        description: 'Cơm Cháy Chà Bông — crispy scorched rice',
        restaurantName: 'DiLac Vegetarian Cuisine',
      }).isVegetarian,
    ).toBe(true);

    expect(
      detectVegetarianContext({
        dishName: 'Com Chay',
        nativeName: null,
        description: 'Cơm Cháy — Vegan crispy scorched rice with mushrooms',
      }).isVegetarian,
    ).toBe(true);
  });

  it('R7-3 unit: tightens bbq/barbecue in VEGGIE_ADJ_BEFORE_PROTEIN_REGEX so non-meat BBQ veggie dishes stay vegetarian while BBQ meat accompaniments stay non-veg', () => {
    for (const nonVeg of [
      'Mixed Veggie BBQ Pork Stir Fry',
      'Fresh Veggie BBQ Chicken',
      'Steamed Veggie Barbecue Ribs',
      'Mixed-Veggie-BBQ-Pork',
      'Mixed Veggie Char-Siu',
    ]) {
      const ctx = detectVegetarianContext({ dishName: nonVeg });
      expect(ctx.isVegetarian, `expected non-veg: ${nonVeg}`).toBe(false);
      expect(ctx.isMockMeat, `expected isMockMeat=false: ${nonVeg}`).toBe(false);
    }

    for (const vegBbq of [
      'Mixed Veggie BBQ Tofu',
      'Fresh Veggie BBQ Skewers',
    ]) {
      const ctx = detectVegetarianContext({ dishName: vegBbq });
      expect(ctx.isVegetarian, `expected veg: ${vegBbq}`).toBe(true);
      expect(ctx.isMockMeat, `expected isMockMeat=false: ${vegBbq}`).toBe(false);
    }

    for (const mockBbq of [
      'BBQ Veggie Pork',
      'Veggie BBQ Pork',
      'Veggie-BBQ-Pork',
    ]) {
      const ctx = detectVegetarianContext({ dishName: mockBbq });
      expect(ctx.isVegetarian, `expected veg mock meat: ${mockBbq}`).toBe(true);
      expect(ctx.isMockMeat, `expected isMockMeat=true: ${mockBbq}`).toBe(true);
    }
  });

  it('R7-1 & R7-2 Tier 0 LocalMenuIndex E2E (offline, hydeFn mocked): confirms real Silken Tofu, Crab & Corn Soup and Mixed Veggie Char-Siu on meat queries, rejects on veg queries, and rejects description-tonal Com Chay on cơm chay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r8-e2e-'));
    const dbPath = path.join(dir, 'menu.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT, city TEXT, postal_code TEXT,
          lat REAL NOT NULL, lng REAL NOT NULL, phone TEXT, website_url TEXT,
          source_type TEXT, external_id TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL, raw_name TEXT NOT NULL,
          canonical_name TEXT NOT NULL, native_name TEXT,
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
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      const addDish = (
        restName: string,
        rawName: string,
        canonicalName: string,
        nativeName: string | null,
        desc: string,
        vecArr: number[],
      ) => {
        let r = db
          .prepare('SELECT id FROM restaurants WHERE name = ?')
          .get(restName) as { id: number } | undefined;
        if (!r) {
          r = db
            .prepare(
              `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
               VALUES (?, '100 Main St', 'SAN JOSE', '95112', 37.3382, -121.8863, 'official_site') RETURNING id`,
            )
            .get(restName) as { id: number };
        }
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, source_url)
             VALUES (?, ?, ?, ?, 'Entrees', ?, '$15.95', 1595, 0, 'https://example.com') RETURNING id`,
          )
          .get(r.id, rawName, canonicalName, nativeName, desc) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, ?, ?, '', '')`,
        ).run(d.id, rawName, canonicalName, nativeName ?? '', desc);
        const vec = new Int8Array(vecArr);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-r8-${d.id}`,
          new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
          computeL2NormInt8(vec),
        );
      };

      addDish(
        'Golden Harbor Seafood',
        'Silken Tofu, Crab & Corn Soup',
        'Crab Soup',
        null,
        'Fresh crab meat with silken tofu and sweet corn',
        [100, 0, 0, 0],
      );
      addDish(
        'Canton Roast Kitchen',
        'Mixed Veggie Char-Siu',
        'Char Siu',
        null,
        'Cantonese roast BBQ pork with seasonal mixed vegetables',
        [0, 100, 0, 0],
      );
      addDish(
        'Saigon Street Bites',
        'Com Chay',
        'Com Chay',
        null,
        'Cơm Cháy Chà Bông — crispy scorched rice topped with pork floss',
        [0, 0, 100, 0],
      );
      addDish(
        'Lotus Chay Kitchen',
        'Cơm Chay Thập Cẩm',
        'Com Chay Thap Cam',
        'Cơm Chay Thập Cẩm',
        'Vegetarian rice plate with braised tofu and mushrooms',
        [0, 0, 100, 0],
      );
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async (text) => {
        const lower = text.toLowerCase();
        const vec = new Int8Array(
          lower.includes('crab')
            ? [100, 0, 0, 0]
            : lower.includes('char')
              ? [0, 100, 0, 0]
              : [0, 0, 100, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        const lowerQ = rawQuery.toLowerCase();
        return {
          verdicts: new Map(
            candidates.map((c) => {
              const lowerC = c.rawName.toLowerCase();
              if (lowerQ.includes('crab') && lowerC.includes('crab')) {
                return [c.signatureHash, 'exact' as const];
              }
              if (lowerQ.includes('char') && lowerC.includes('char')) {
                return [c.signatureHash, 'exact' as const];
              }
              if (
                (lowerQ.includes('com') || lowerQ.includes('cơm')) &&
                (lowerC.includes('com') || lowerC.includes('cơm'))
              ) {
                return [c.signatureHash, 'exact' as const];
              }
              return [c.signatureHash, 'reject' as const];
            }),
          ),
          modelId: 'mock',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
      },
    });

    try {
      const crabRes = await idx.searchLocalIndex({
        query: 'crab soup',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(crabRes.stageBOmissions).toBe(0);
      expect(crabRes.restaurants.map((r) => `${r.name}:${r.matchTier}`)).toEqual(
        ['Golden Harbor Seafood:confirmed_menu'],
      );

      const vegCrabRes = await idx.searchLocalIndex({
        query: 'vegetarian crab soup',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(vegCrabRes.stageBOmissions).toBe(0);
      expect(vegCrabRes.restaurants).toEqual([]);

      const charSiuRes = await idx.searchLocalIndex({
        query: 'char siu',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(charSiuRes.stageBOmissions).toBe(0);
      expect(
        charSiuRes.restaurants.map((r) => `${r.name}:${r.matchTier}`),
      ).toEqual(['Canton Roast Kitchen:confirmed_menu']);

      const vegCharSiuRes = await idx.searchLocalIndex({
        query: 'vegetarian char siu',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(vegCharSiuRes.stageBOmissions).toBe(0);
      expect(vegCharSiuRes.restaurants).toEqual([]);

      const comChayRes = await idx.searchLocalIndex({
        query: 'cơm chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(comChayRes.stageBOmissions).toBe(0);
      expect(
        comChayRes.restaurants.map((r) => `${r.name}:${r.matchTier}`),
      ).toEqual(['Lotus Chay Kitchen:confirmed_menu']);
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R7-1 & R7-2 Live HTML verifyCandidateWave E2E (strictly offline): enforces punctuation-safe mock-meat guards and bilingual Com Chay / Cơm Cháy suppression', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/tofu-crab-menu',
        '<html><body><h1>Soups</h1><p>Silken Tofu, Crab &amp; Corn Soup $16.00 - Fresh crab meat with silken tofu and sweet corn</p></body></html>',
      ],
      [
        'https://93.184.216.34/mixed-veggie-dash-menu',
        '<html><body><h1>Stir Fry</h1><p>Mixed Veggie — Chicken &amp; Shrimp Stir Fry $15.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/mixed-veggie-charsiu-menu',
        '<html><body><h1>Roast</h1><p>Mixed Veggie Char-Siu $16.50 - Cantonese roast pork with greens</p></body></html>',
      ],
      [
        'https://93.184.216.34/bilingual-com-chay-slash',
        '<html><body><h1>Appetizers</h1><p>Com Chay / Cơm Cháy Chà Bông - Crispy scorched rice with pork floss $12.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/bilingual-com-chay-paren',
        '<html><body><h1>Appetizers</h1><p>Cơm Cháy (Com Chay) Chà Bông - Crispy rice with pork floss $12.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/bilingual-com-chay-chay',
        '<html><body><h1>Vegetarian</h1><p>Com Chay Chay / Cơm Cháy Chay - Crispy scorched rice with mushroom floss $12.00</p></body></html>',
      ],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const html = htmlByUrl.get(url);
        if (!html) return new Response('Not Found', { status: 404 });
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    let groundingBatchCalls = 0;
    const emptyGroundingBatchFn = async ({
      candidates: cands,
    }: {
      candidates: Array<{ placeId: string }>;
    }) => {
      groundingBatchCalls += 1;
      return {
        matches: new Map(),
        respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
        succeeded: true,
      };
    };
    const noopRefineFn = async () => ({ result: null, usedBedrock: false });

    const baseCandidate = {
      address: '200 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 1.0,
      rating: 4.5,
      ratingCount: 120,
      priceLevel: '$$' as const,
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      googleMapsUri: 'https://maps.google.com/?q=r8-test',
      cuisineLabel: 'Asian',
      reviews: [],
    };

    try {
      const counters = {
        cacheHits: 0,
        bedrockCalls: 0,
        geminiGroundingCalls: 0,
      };

      const crabExp: DishExpansion = {
        rawQuery: 'crab soup',
        canonicalName: 'Crab Soup',
        nativeName: null,
        cuisine: 'Chinese',
        variants: ['crab soup', 'crab & corn soup', 'crab and corn soup'],
        relatedCousins: [],
        modifiers: [],
        searchQueries: ['crab soup'],
        source: 'rules',
      };
      const crabRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r8-tofu-crab',
            name: 'Golden Harbor Seafood',
            websiteUri: 'https://93.184.216.34/tofu-crab-menu',
          },
        ],
        expansion: crabExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(crabRes[0].evidence.tier).toBe('confirmed_menu');

      const vegCrabExp: DishExpansion = {
        ...crabExp,
        rawQuery: 'vegetarian crab soup',
        modifiers: ['vegetarian'],
      };
      const vegCrabRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r8-tofu-crab-veg',
            name: 'Golden Harbor Seafood',
            websiteUri: 'https://93.184.216.34/tofu-crab-menu',
          },
        ],
        expansion: vegCrabExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(vegCrabRes[0].evidence.tier).toBe('cuisine_only');

      const vegChickenExp: DishExpansion = {
        rawQuery: 'vegetarian chicken',
        canonicalName: 'Chicken',
        nativeName: null,
        cuisine: 'Asian',
        variants: ['chicken', 'chicken stir fry'],
        relatedCousins: [],
        modifiers: ['vegetarian'],
        searchQueries: ['vegetarian chicken'],
        source: 'rules',
      };
      const vegChickenRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r8-veggie-dash',
            name: 'Wok Express',
            websiteUri: 'https://93.184.216.34/mixed-veggie-dash-menu',
          },
        ],
        expansion: vegChickenExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(vegChickenRes[0].evidence.tier).toBe('cuisine_only');

      const charSiuExp: DishExpansion = {
        rawQuery: 'char siu',
        canonicalName: 'Char Siu',
        nativeName: null,
        cuisine: 'Cantonese',
        variants: ['char siu', 'char-siu'],
        relatedCousins: [],
        modifiers: [],
        searchQueries: ['char siu'],
        source: 'rules',
      };
      const charSiuRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r8-charsiu',
            name: 'Canton Roast Kitchen',
            websiteUri: 'https://93.184.216.34/mixed-veggie-charsiu-menu',
          },
        ],
        expansion: charSiuExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(charSiuRes[0].evidence.tier).toBe('confirmed_menu');

      const vegCharSiuRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r8-charsiu-veg',
            name: 'Canton Roast Kitchen',
            websiteUri: 'https://93.184.216.34/mixed-veggie-charsiu-menu',
          },
        ],
        expansion: {
          ...charSiuExp,
          rawQuery: 'vegetarian char siu',
          modifiers: ['vegetarian'],
        },
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(vegCharSiuRes[0].evidence.tier).toBe('cuisine_only');

      const comChayExp: DishExpansion = {
        rawQuery: 'cơm chay',
        canonicalName: 'Cơm Chay',
        nativeName: 'Cơm Chay',
        cuisine: 'Vietnamese',
        variants: ['cơm chay', 'com chay'],
        relatedCousins: [],
        modifiers: ['chay'],
        searchQueries: ['cơm chay'],
        source: 'rules',
      };
      const slashRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r8-comchay-slash',
            name: 'Saigon Street Bites',
            websiteUri: 'https://93.184.216.34/bilingual-com-chay-slash',
          },
          {
            ...baseCandidate,
            placeId: 'p-r8-comchay-paren',
            name: 'Saigon Street Corner',
            websiteUri: 'https://93.184.216.34/bilingual-com-chay-paren',
          },
          {
            ...baseCandidate,
            placeId: 'p-r8-comchay-chay',
            name: 'Lotus Bistro',
            websiteUri: 'https://93.184.216.34/bilingual-com-chay-chay',
          },
        ],
        expansion: comChayExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      const tierById = new Map(slashRes.map((r) => [r.placeId, r.evidence.tier]));
      expect(tierById.get('p-r8-comchay-slash')).toBe('cuisine_only');
      expect(tierById.get('p-r8-comchay-paren')).toBe('cuisine_only');
      expect(tierById.get('p-r8-comchay-chay')).toBe('confirmed_menu');
      expect(counters.bedrockCalls).toBe(groundingBatchCalls);
      expect(counters.geminiGroundingCalls).toBe(0);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });

  it('ReDoS timing sanity: Round 8 compound-punctuation, chay-echo, and BBQ-lookahead regexes remain strictly linear on long pathological strings', () => {
    const pathological = [
      'Silken Tofu, '.repeat(120) + 'Crab & Corn Soup',
      'Mixed-Veggie-BBQ-'.repeat(120) + 'Tofu Skewers',
      'Com Chay / '.repeat(120) + 'Cơm Cháy Chà Bông',
      'Banh Bao Trung Muoi Chay / '.repeat(120) + 'Bánh Bao Trứng Muối Chảy',
      'veggie-bbq-'.repeat(120) + 'char-siu-pork-belly',
    ];
    const start = performance.now();
    for (const text of pathological) {
      detectVegetarianContext({
        dishName: text,
        description: text,
        category: text,
      });
      queryRequestsVegetarianOrVegan(text);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('Round 9 refinements: dynamic tonal cháy/chảy neighbor-pair echo stripping, R8-1..R8-3 & newline guards', () => {
  it('R8-1 unit & grounding: preserves genuine Vietnamese vegetarian titles, categories, and dietaryTags when description mentions tonal cháy/chảy (NFC & NFD)', () => {
    const supMangCuaChay = {
      dishName: 'Súp Măng Cua Chay',
      canonicalName: 'Sup Mang Cua Chay',
      nativeName: 'Súp Măng Cua Chay',
      description: 'Món khai vị nóng ăn kèm cơm cháy giòn',
      dietaryTags: ['chay'],
      restaurantName: 'Mixed Bistro SJ',
    };
    expect(detectVegetarianContext(supMangCuaChay).isVegetarian).toBe(true);
    expect(
      detectVegetarianContext({
        ...supMangCuaChay,
        dishName: supMangCuaChay.dishName.normalize('NFD'),
        nativeName: supMangCuaChay.nativeName.normalize('NFD'),
        description: supMangCuaChay.description.normalize('NFD'),
      }).isVegetarian,
    ).toBe(true);

    expect(
      evaluateDietaryMismatch({
        rawQuery: 'súp cua',
        canonicalQueryName: 'Crab Soup',
        candidate: supMangCuaChay,
      }).alignment,
    ).toBe('veg_substitute_for_meat_query');
    expect(
      evaluateDietaryMismatch({
        rawQuery: 'súp cua chay',
        canonicalQueryName: 'Crab Soup',
        modifiers: ['chay'],
        candidate: supMangCuaChay,
      }).alignment,
    ).toBe('veg_match_for_veg_query');

    // Unaccented veg dishName whose neighbor word does not match tonal "cơm cháy"
    expect(
      detectVegetarianContext({
        dishName: 'Sup Mang Cua Chay',
        description: 'Served with crispy cơm cháy',
        dietaryTags: ['chay'],
        restaurantName: 'Mixed Bistro SJ',
      }).isVegetarian,
    ).toBe(true);

    // Accented Vietnamese veg titles with tonal cháy/chảy accompaniments or fillings
    const genuineVegWithTonalDesc = [
      {
        dishName: 'Phở Chay',
        description: 'Served with crispy scorched rice (cơm cháy) on the side',
      },
      {
        dishName: 'Bánh Bao Chay',
        description: 'Nhân kim sa trứng muối chảy (molten custard filling)',
      },
      {
        dishName: 'Cơm Chay',
        description: 'Đậu hũ nấm kho tiêu ăn kèm cơm cháy',
      },
      {
        dishName: 'Bánh Mì Chay',
        description: 'Bánh mì giòn nhân đậu hũ và phô mai chảy',
      },
      {
        dishName: null,
        description: 'Cơm Chay — Đậu hũ nấm kho tiêu ăn kèm cơm cháy',
      },
    ];
    for (const candidate of genuineVegWithTonalDesc) {
      expect(
        detectVegetarianContext(candidate).isVegetarian,
        `expected veg=true for ${JSON.stringify(candidate)}`,
      ).toBe(true);
    }

    // Accented Vietnamese veg categories (including Đồ Ăn Chay / Món Ăn Chay / Thức Ăn Chay)
    for (const cat of [
      'Món Chay',
      'Đồ Chay',
      'Món Ăn Chay',
      'Đồ Ăn Chay',
      'Thức Ăn Chay',
      'Thực Đơn Chay',
      'ĐỒ ĂN CHAY',
      'Đồ Ăn Chay'.normalize('NFD'),
    ]) {
      expect(
        detectVegetarianContext({
          dishName: 'Cơm Cháy',
          category: cat,
          restaurantName: 'Pho Saigon',
        }).isVegetarian,
        `expected veg=true for category ${cat}`,
      ).toBe(true);
    }

    // Unaccented "Com Chay" category, bare tonal echo, and French-accented loanword + ASCII echo stay non-veg
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy',
        category: 'Com Chay',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Sautéed Com Chay',
        description: 'Cơm Cháy Chà Bông — crispy scorched rice with pork floss',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Chay',
        nativeName: 'Cháy',
      }).isVegetarian,
    ).toBe(false);

    // Grounding check: Súp Măng Cua Chay + cơm cháy description
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        rawQuery: 'súp cua',
        canonicalQueryName: 'Crab Soup',
        variants: ['súp cua', 'sup cua', 'súp măng cua', 'crab soup'],
        relatedCousins: [],
        modifiers: [],
        matchedItemName: 'Súp Măng Cua Chay',
        snippet: 'Súp Măng Cua Chay — Món khai vị nóng ăn kèm cơm cháy giòn',
        restaurantName: 'Mixed Bistro SJ',
      }),
    ).toBe('similar_dish');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        rawQuery: 'súp cua chay',
        canonicalQueryName: 'Crab Soup',
        variants: ['súp cua', 'sup cua', 'súp măng cua', 'crab soup'],
        relatedCousins: [],
        modifiers: ['chay'],
        matchedItemName: 'Súp Măng Cua Chay',
        snippet: 'Súp Măng Cua Chay — Món khai vị nóng ăn kèm cơm cháy giòn',
        restaurantName: 'Mixed Bistro SJ',
      }),
    ).toBe('confirmed_menu');
  });

  it('R8-2 unit & grounding: dynamically strips bilingual ASCII echoes for cháy tỏi, xôi cháy, and cháy cạnh without a hardcoded prefix allowlist (NFC & NFD)', () => {
    const nonVegBilingualTonal = [
      {
        dishName: 'Com Chay',
        nativeName: null,
        description:
          'Cơm Cháy Chà Bông — crispy scorched rice topped with pork floss',
      },
      {
        dishName: 'Com Chay Cha Bong',
        canonicalName: 'Com Chay Cha Bong',
        nativeName: 'Cơm Cháy Chà Bông',
        dietaryTags: ['chay'],
      },
      {
        dishName: null,
        description:
          'Com Chay / Cơm Cháy Chà Bông - Crispy scorched rice with pork floss $12.00',
      },
      {
        dishName: null,
        description: 'Cơm Cháy (Com Chay) Chà Bông',
      },
      {
        dishName: null,
        description: 'Cua Chay Toi / Cua Cháy Tỏi - Crispy Garlic Crab $28.00',
      },
      {
        dishName: null,
        description:
          'Cua Chay Toi / Cua Cháy Tỏi - Crispy Garlic Crab $28.00'.normalize(
            'NFD',
          ),
      },
      {
        dishName: null,
        description:
          'Tom Chay Toi / Tôm Cháy Tỏi - Crispy Garlic Shrimp $16.00',
      },
      {
        dishName: null,
        description: 'Suon Chay Toi (Sườn Cháy Tỏi)',
      },
      {
        dishName: null,
        description: 'Ga Chay Toi / Gà Cháy Tỏi',
      },
      {
        dishName: null,
        description:
          'Xoi Chay / Xôi Cháy Chà Bông - Crispy sticky rice with pork floss $13.00',
      },
      {
        dishName: null,
        description:
          'Banh Xeo Chay Canh / Bánh Xèo Cháy Cạnh - Crispy-edge crepe with shrimp and pork $15.00',
      },
      {
        dishName: 'Banh Bao Trung Muoi Chay',
        nativeName: 'Bánh Bao Trứng Muối Chảy',
      },
      {
        dishName: null,
        description: 'Banh Bao Trung Muoi Chay / Bánh Bao Trứng Muối Chảy',
      },
    ];
    for (const candidate of nonVegBilingualTonal) {
      expect(
        detectVegetarianContext(candidate).isVegetarian,
        `expected veg=false for ${JSON.stringify(candidate)}`,
      ).toBe(false);
    }

    // Genuine veg forms remain vegetarian
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy Chay',
        canonicalName: 'Com Chay Chay',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: null,
        description: 'Com Chay Chay / Cơm Cháy Chay',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy Chà Bông',
        restaurantName: 'DiLac Vegetarian Cuisine',
      }).isVegetarian,
    ).toBe(true);
    expect(
      detectVegetarianContext({
        dishName: 'Cơm Cháy',
        description: 'Vegan crispy rice',
      }).isVegetarian,
    ).toBe(true);

    // Grounding check on garlic crab ("Cua Chay Toi / Cua Cháy Tỏi")
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        rawQuery: 'garlic crab',
        canonicalQueryName: 'Garlic Crab',
        variants: ['garlic crab', 'cua cháy tỏi', 'cua chay toi'],
        relatedCousins: [],
        modifiers: [],
        matchedItemName: 'Cua Chay Toi / Cua Cháy Tỏi',
        snippet: 'Cua Chay Toi / Cua Cháy Tỏi - Crispy Garlic Crab $28.00',
        restaurantName: 'Saigon Seafood Palace',
      }),
    ).toBe('confirmed_menu');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        rawQuery: 'vegetarian crab',
        canonicalQueryName: 'Crab',
        variants: ['crab', 'garlic crab', 'cua cháy tỏi', 'cua chay toi'],
        relatedCousins: [],
        modifiers: ['vegetarian'],
        matchedItemName: 'Cua Chay Toi / Cua Cháy Tỏi',
        snippet: 'Cua Chay Toi / Cua Cháy Tỏi - Crispy Garlic Crab $28.00',
        restaurantName: 'Saigon Seafood Palace',
      }),
    ).toBe('cuisine_only');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        rawQuery: 'vegetarian garlic crab',
        canonicalQueryName: 'Garlic Crab',
        variants: ['garlic crab', 'cua cháy tỏi', 'cua chay toi'],
        relatedCousins: [],
        modifiers: ['vegetarian'],
        matchedItemName: 'Cua Chay Toi / Cua Cháy Tỏi',
        snippet: 'Cua Chay Toi / Cua Cháy Tỏi - Crispy Garlic Crab $28.00',
        restaurantName: 'Saigon Seafood Palace',
      }),
    ).toBe('cuisine_only');
  });

  it('R8-3 & newline polish: prevents clause re-welding in optional/accompaniment strippers and prevents newline bridging in foldForCompoundMatch', () => {
    const nonVegCases = [
      'Tofu Vegetarian Option Crab Soup',
      'Silken Tofu Vegan Option Crab Soup',
      'Silken Tofu No Veggies Crab Soup',
      'Tofu Non-Vegetarian Crab Soup',
      'Silken Tofu\nCrab & Corn Soup',
      'Silken Tofu\r\n\r\nCrab & Corn Soup',
      'Mixed Veggie\nChicken & Shrimp Stir Fry',
    ];
    for (const dishName of nonVegCases) {
      const ctx = detectVegetarianContext({ dishName });
      expect(ctx.isVegetarian, `expected veg=false: ${JSON.stringify(dishName)}`).toBe(
        false,
      );
      expect(
        ctx.isMockMeat,
        `expected isMockMeat=false: ${JSON.stringify(dishName)}`,
      ).toBe(false);
    }

    // Genuine mock-meat compounds remain vegetarian & mock-meat
    for (const mockName of [
      'Tofu Crab Soup',
      'Tofu-Crab Soup',
      'Tofu\u00a0Crab Soup',
      'Veggie Char-Siu',
    ]) {
      const ctx = detectVegetarianContext({ dishName: mockName });
      expect(ctx.isVegetarian, `expected veg=true: ${mockName}`).toBe(true);
      expect(ctx.isMockMeat, `expected isMockMeat=true: ${mockName}`).toBe(
        true,
      );
    }
  });

  it('R8-1 & R8-2 Tier 0 LocalMenuIndex + placesHydrator E2E (strictly offline, hydeFn mocked): demotes Súp Măng Cua Chay w/ cơm cháy desc on súp cua, confirms on súp cua chay, confirms Phở Chay, and confirms real Cua Cháy Tỏi on garlic crab only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r9-e2e-'));
    const dbPath = path.join(dir, 'menu.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT, city TEXT, postal_code TEXT,
          lat REAL NOT NULL, lng REAL NOT NULL, phone TEXT, website_url TEXT,
          source_type TEXT, external_id TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL, raw_name TEXT NOT NULL,
          canonical_name TEXT NOT NULL, native_name TEXT,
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
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      const addDish = (opts: {
        restName: string;
        lat: number;
        rawName: string;
        canonicalName: string;
        nativeName: string | null;
        description: string;
        category: string;
        dietaryTags: string;
        vec: number[];
      }) => {
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, '123 Story Rd', 'SAN JOSE', '95112', ?, -121.8863, 'official_site') RETURNING id`,
          )
          .get(opts.restName, opts.lat) as { id: number };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, dietary_tags, source_url)
             VALUES (?, ?, ?, ?, ?, ?, '$16.00', 1600, 0, ?, 'https://example.com') RETURNING id`,
          )
          .get(
            r.id,
            opts.rawName,
            opts.canonicalName,
            opts.nativeName,
            opts.category,
            opts.description,
            opts.dietaryTags,
          ) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, ?, ?, '', ?)`,
        ).run(
          d.id,
          opts.rawName,
          opts.canonicalName,
          opts.nativeName ?? '',
          opts.description,
          opts.dietaryTags,
        );
        const qvec = new Int8Array(opts.vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-r9-${d.id}`,
          new Uint8Array(qvec.buffer, qvec.byteOffset, qvec.byteLength),
          computeL2NormInt8(qvec),
        );
      };

      // Closer veg Súp Măng Cua Chay with tonal "cơm cháy" in description
      addDish({
        restName: 'Mixed Bistro SJ',
        lat: 37.3382,
        rawName: 'Súp Măng Cua Chay',
        canonicalName: 'Sup Mang Cua Chay',
        nativeName: 'Súp Măng Cua Chay',
        description: 'Món khai vị nóng ăn kèm cơm cháy giòn',
        category: 'Appetizers',
        dietaryTags: '["chay"]',
        vec: [100, 0, 0, 0],
      });
      // Further real crab soup
      addDish({
        restName: 'Cha Ca Long Phung',
        lat: 37.352,
        rawName: 'Súp Măng Cua Trứng Cút',
        canonicalName: 'Sup Mang Cua Trung Cut',
        nativeName: 'Súp Măng Cua Trứng Cút',
        description: 'Real lump crab meat, asparagus, and quail egg soup',
        category: 'Appetizers',
        dietaryTags: '[]',
        vec: [100, 0, 0, 0],
      });
      // Genuine Phở Chay with tonal "cơm cháy" side note
      addDish({
        restName: 'Pho Saigon Bistro',
        lat: 37.339,
        rawName: 'Phở Chay',
        canonicalName: 'Pho Chay',
        nativeName: 'Phở Chay',
        description: 'Served with crispy scorched rice (cơm cháy) on the side',
        category: 'Noodle Soups',
        dietaryTags: '["chay"]',
        vec: [0, 100, 0, 0],
      });
      // Real bilingual garlic crab ("Cua Chay Toi / Cua Cháy Tỏi")
      addDish({
        restName: 'Saigon Seafood Palace',
        lat: 37.34,
        rawName: 'Cua Chay Toi / Cua Cháy Tỏi',
        canonicalName: 'Cua Chay Toi',
        nativeName: 'Cua Cháy Tỏi',
        description: 'Crispy Garlic Crab tossed with roasted garlic $28.00',
        category: 'Seafood',
        dietaryTags: '[]',
        vec: [0, 0, 100, 0],
      });
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async (text) => {
        const lower = text.toLowerCase();
        const vec = new Int8Array(
          lower.includes('cua') && !lower.includes('garlic')
            ? [100, 0, 0, 0]
            : lower.includes('phở') || lower.includes('pho')
              ? [0, 100, 0, 0]
              : [0, 0, 100, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        const lowerQ = rawQuery.toLowerCase();
        return {
          verdicts: new Map(
            candidates.map((c) => {
              const lowerC = c.rawName.toLowerCase();
              if (lowerQ.includes('súp') || lowerQ.includes('sup')) {
                return [
                  c.signatureHash,
                  lowerC.includes('súp') || lowerC.includes('sup')
                    ? ('exact' as const)
                    : ('reject' as const),
                ];
              }
              if (lowerQ.includes('phở') || lowerQ.includes('pho')) {
                return [
                  c.signatureHash,
                  lowerC.includes('phở') || lowerC.includes('pho')
                    ? ('exact' as const)
                    : ('reject' as const),
                ];
              }
              if (lowerQ.includes('garlic') || lowerQ.includes('tỏi')) {
                return [
                  c.signatureHash,
                  lowerC.includes('tỏi') || lowerC.includes('toi')
                    ? ('exact' as const)
                    : ('reject' as const),
                ];
              }
              return [c.signatureHash, 'reject' as const];
            }),
          ),
          modelId: 'mock',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
      },
    });

    try {
      // 1. Non-veg "súp cua" -> Cha Ca Long Phung #1 confirmed_menu, Mixed Bistro SJ demoted to similar_dish
      const supCuaRes = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(supCuaRes.stageBOmissions).toBe(0);
      expect(supCuaRes.restaurants[0]?.name).toBe('Cha Ca Long Phung');
      expect(supCuaRes.restaurants[0]?.matchTier).toBe('confirmed_menu');
      const mixedOnMeat = supCuaRes.restaurants.find(
        (r) => r.name === 'Mixed Bistro SJ',
      );
      expect(mixedOnMeat?.matchTier).toBe('similar_dish');

      // 2. Veg "súp cua chay" -> Mixed Bistro SJ confirmed_menu (and modifierMatch=true via placesHydrator)
      const supCuaChayRes = await idx.searchLocalIndex({
        query: 'súp cua chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(supCuaChayRes.stageBOmissions).toBe(0);
      expect(
        supCuaChayRes.restaurants.map((r) => `${r.name}:${r.matchTier}`),
      ).toEqual(['Mixed Bistro SJ:confirmed_menu']);

      const hydrated = await hydrateLocalRestaurants(
        supCuaChayRes.restaurants,
        cache,
        { skipNetwork: true, modifiers: ['vegetarian'] },
      );
      expect(hydrated.restaurants[0]?.evidence.modifierMatch).toBe(true);

      // 3. Veg "phở chay" -> Pho Saigon Bistro confirmed_menu
      const phoChayRes = await idx.searchLocalIndex({
        query: 'phở chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(phoChayRes.stageBOmissions).toBe(0);
      expect(
        phoChayRes.restaurants.map((r) => `${r.name}:${r.matchTier}`),
      ).toEqual(['Pho Saigon Bistro:confirmed_menu']);

      // 4. Non-veg "garlic crab" -> Saigon Seafood Palace confirmed_menu
      const garlicCrabRes = await idx.searchLocalIndex({
        query: 'garlic crab',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(garlicCrabRes.stageBOmissions).toBe(0);
      expect(
        garlicCrabRes.restaurants.map((r) => `${r.name}:${r.matchTier}`),
      ).toEqual(['Saigon Seafood Palace:confirmed_menu']);

      // 5. Veg "vegetarian garlic crab" -> Saigon Seafood Palace rejected
      const vegGarlicCrabRes = await idx.searchLocalIndex({
        query: 'vegetarian garlic crab',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(vegGarlicCrabRes.stageBOmissions).toBe(0);
      expect(vegGarlicCrabRes.restaurants).toEqual([]);
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R8-2 Live HTML verifyCandidateWave E2E (strictly offline): confirms real bilingual Cua Chay Toi / Cua Cháy Tỏi on garlic crab and rejects on vegetarian garlic crab / xôi chay', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/garlic-crab-menu',
        '<html><body><h1>Seafood</h1><p>Cua Chay Toi / Cua Cháy Tỏi - Crispy Garlic Crab $28.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/xoi-chay-menu',
        '<html><body><h1>Appetizers</h1><p>Xoi Chay / Xôi Cháy Chà Bông - Crispy sticky rice with pork floss $13.00</p></body></html>',
      ],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const html = htmlByUrl.get(url);
        if (!html) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    let groundingBatchCalls = 0;
    const emptyGroundingBatchFn = async ({
      candidates: cands,
    }: {
      candidates: Array<{ placeId: string }>;
    }) => {
      groundingBatchCalls += 1;
      return {
        matches: new Map(),
        respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
        succeeded: true,
      };
    };
    const noopRefineFn = async () => ({ result: null, usedBedrock: false });
    const baseCandidate = {
      address: '100 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 0.5,
      rating: 4.5,
      ratingCount: 150,
      priceLevel: '$$' as const,
      isOpenNow: true,
      todayHours: '11:00 AM – 9:00 PM',
      googleMapsUri: 'https://maps.google.com/?cid=999',
      cuisineLabel: 'Vietnamese',
      reviews: [],
    };
    const counters = {
      cacheHits: 0,
      bedrockCalls: 0,
      geminiGroundingCalls: 0,
    };

    try {
      const garlicCrabExp: DishExpansion = {
        rawQuery: 'garlic crab',
        canonicalName: 'Garlic Crab',
        nativeName: 'Cua Cháy Tỏi',
        cuisine: 'Vietnamese',
        variants: ['garlic crab', 'cua cháy tỏi', 'cua chay toi'],
        relatedCousins: [],
        modifiers: [],
        searchQueries: ['garlic crab'],
        source: 'rules',
      };
      const meatRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r9-garlic-crab',
            name: 'Saigon Seafood Palace',
            websiteUri: 'https://93.184.216.34/garlic-crab-menu',
          },
        ],
        expansion: garlicCrabExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(meatRes[0].evidence.tier).toBe('confirmed_menu');

      const vegRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r9-garlic-crab-veg',
            name: 'Saigon Seafood Palace',
            websiteUri: 'https://93.184.216.34/garlic-crab-menu',
          },
        ],
        expansion: {
          ...garlicCrabExp,
          rawQuery: 'vegetarian garlic crab',
          modifiers: ['vegetarian'],
        },
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(vegRes[0].evidence.tier).toBe('cuisine_only');

      const xoiRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r9-xoi-chay',
            name: 'Saigon Street Kitchen',
            websiteUri: 'https://93.184.216.34/xoi-chay-menu',
          },
        ],
        expansion: {
          rawQuery: 'xôi chay',
          canonicalName: 'Xôi Chay',
          nativeName: 'Xôi Chay',
          cuisine: 'Vietnamese',
          variants: ['xôi chay', 'xoi chay'],
          relatedCousins: [],
          modifiers: ['chay'],
          searchQueries: ['xôi chay'],
          source: 'rules',
        },
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      expect(xoiRes[0].evidence.tier).toBe('cuisine_only');
      expect(counters.bedrockCalls).toBe(groundingBatchCalls);
      expect(counters.geminiGroundingCalls).toBe(0);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });

  it('ReDoS timing sanity: Round 9 dynamic tonal chay echo stripping, clause-safe stripping, and newline folding remain strictly O(n)', () => {
    const pathological = [
      'Cua Chay Toi / '.repeat(120) + 'Cua Cháy Tỏi - Crispy Garlic Crab',
      'Xoi Chay / '.repeat(120) + 'Xôi Cháy Chà Bông',
      'Banh Xeo Chay Canh / '.repeat(120) + 'Bánh Xèo Cháy Cạnh',
      'Tofu Vegetarian Option '.repeat(120) + 'Crab Soup',
      'Silken Tofu\n'.repeat(120) + 'Crab & Corn Soup',
    ];
    const start = performance.now();
    for (const text of pathological) {
      detectVegetarianContext({
        dishName: text,
        description: text,
        category: text,
      });
      queryRequestsVegetarianOrVegan(text);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe('Round 10 regression fixes (R9-1, R9-2, R9-3)', () => {
  it('R9-1 unit & Grounding: preserves genuine Chay when description has tonal cháy/chảy followed by shared words or bare (cháy), while still suppressing bilingual tonal non-veg echoes', () => {
    const genuineVegCases: Array<{
      label: string;
      input: Parameters<typeof detectVegetarianContext>[0];
    }> = [
      {
        label: 'Súp Măng Cua Chay with Tofu + cơm cháy with chili oil',
        input: {
          dishName: 'Súp Măng Cua Chay with Tofu',
          description:
            'Herbal asparagus broth served with crispy cơm cháy with chili oil',
          dietaryTags: ['chay'],
        },
      },
      {
        label: 'Sup Mang Cua Chay and Mushrooms + cơm cháy and chili oil',
        input: {
          dishName: 'Sup Mang Cua Chay and Mushrooms',
          description: 'Served with crispy cơm cháy and chili oil',
          dietaryTags: ['chay'],
        },
      },
      {
        label: 'Sup Cua Chay Nong + cơm cháy nóng',
        input: {
          dishName: 'Sup Cua Chay Nong',
          description: 'Ăn kèm cơm cháy nóng',
          dietaryTags: ['chay'],
        },
      },
      {
        label: 'Mi Chay Gion + cơm cháy giòn',
        input: {
          dishName: 'Mi Chay Gion',
          description: 'Crispy noodles served with crispy cơm cháy giòn',
          dietaryTags: ['chay'],
        },
      },
      {
        label: 'Banh Mi Chay Gion + cơm cháy giòn',
        input: {
          dishName: 'Banh Mi Chay Gion',
          description: 'Served with crispy cơm cháy giòn on the side',
        },
      },
      {
        label: 'Cha Gio Chay Gion + cơm cháy giòn',
        input: {
          dishName: 'Cha Gio Chay Gion',
          description: 'Món khai vị nóng ăn kèm cơm cháy giòn',
          dietaryTags: ['chay'],
        },
      },
      {
        label: 'Banh Xeo Chay Gion + cơm cháy giòn',
        input: {
          dishName: 'Banh Xeo Chay Gion',
          description: 'Ăn kèm cơm cháy giòn',
          dietaryTags: ['chay'],
        },
      },
      {
        label: 'Sup Mang Cua Chay Dac Biet + cơm cháy đặc biệt',
        input: {
          dishName: 'Sup Mang Cua Chay Dac Biet',
          description: 'Ăn kèm cơm cháy đặc biệt',
        },
      },
      {
        label: 'Sup Mang Cua Chay va Nam + cơm cháy và nước chấm',
        input: {
          dishName: 'Sup Mang Cua Chay va Nam',
          description: 'Ăn kèm cơm cháy và nước chấm',
          dietaryTags: ['chay'],
        },
      },
      {
        label: 'Bánh Bao Chay and Soy Milk + trứng muối chảy and sweet custard',
        input: {
          dishName: 'Bánh Bao Chay and Soy Milk',
          description:
            'Steamed bun filled with molten trứng muối chảy and sweet custard',
        },
      },
      {
        label: 'Bánh Canh Cua Chay with Mushrooms + cơm cháy with soy glaze',
        input: {
          dishName: 'Bánh Canh Cua Chay with Mushrooms',
          description:
            'Thick tapioca noodles served with house cơm cháy with soy glaze',
        },
      },
      {
        label: 'Súp Măng Cua Chay in Herbal Broth + cơm cháy in herbal sauce',
        input: {
          dishName: 'Súp Măng Cua Chay in Herbal Broth',
          description: 'Served with crispy cơm cháy in herbal sauce',
        },
      },
      {
        label: 'Súp Măng Cua (Chay) + bare (cháy) in description',
        input: {
          dishName: 'Súp Măng Cua (Chay)',
          description: 'Served with crispy scorched rice (cháy) on the side',
        },
      },
      {
        label: 'Single-line Súp Măng Cua (Chay) with bare (cháy)',
        input: {
          dishName:
            'Súp Măng Cua (Chay) — Served with crispy scorched rice (cháy) on the side',
        },
      },
      {
        label: 'Phở - Chay + bare (cháy) in description',
        input: {
          dishName: 'Phở - Chay',
          description: 'Served with crispy scorched rice (cháy) on the side',
        },
      },
      {
        label: 'Genuine Cơm Cháy Chay',
        input: { dishName: 'Cơm Cháy Chay' },
      },
      {
        label: 'Genuine Com Chay Chay / Cơm Cháy Chay',
        input: { dishName: 'Com Chay Chay / Cơm Cháy Chay' },
      },
    ];

    for (const { label, input } of genuineVegCases) {
      const ctx = detectVegetarianContext(input);
      expect(ctx.isVegetarian, `expected veg=true for ${label}`).toBe(true);
    }

    // All R8-2 / R7-2 bilingual tonal non-veg echoes must remain isVegetarian: false
    const nonVegEchoCases: Array<{
      label: string;
      input: Parameters<typeof detectVegetarianContext>[0];
    }> = [
      {
        label: 'Cua Chay Toi / Cua Cháy Tỏi',
        input: { dishName: 'Cua Chay Toi / Cua Cháy Tỏi' },
      },
      {
        label: 'Tom Chay Toi / Tôm Cháy Tỏi',
        input: { dishName: 'Tom Chay Toi / Tôm Cháy Tỏi' },
      },
      {
        label: 'Suon Chay Toi (Sườn Cháy Tỏi)',
        input: { dishName: 'Suon Chay Toi (Sườn Cháy Tỏi)' },
      },
      {
        label: 'Ga Chay Toi / Gà Cháy Tỏi',
        input: { dishName: 'Ga Chay Toi / Gà Cháy Tỏi' },
      },
      {
        label: 'Xoi Chay / Xôi Cháy Chà Bông',
        input: { dishName: 'Xoi Chay / Xôi Cháy Chà Bông' },
      },
      {
        label: 'Banh Xeo Chay Canh / Bánh Xèo Cháy Cạnh',
        input: { dishName: 'Banh Xeo Chay Canh / Bánh Xèo Cháy Cạnh' },
      },
      {
        label: 'Com Chay / Cơm Cháy Chà Bông',
        input: { dishName: 'Com Chay / Cơm Cháy Chà Bông' },
      },
      {
        label: 'Cơm Cháy (Com Chay) Chà Bông',
        input: { dishName: 'Cơm Cháy (Com Chay) Chà Bông' },
      },
      {
        label: 'Sautéed Com Chay + Cơm Cháy Chà Bông',
        input: {
          dishName: 'Sautéed Com Chay',
          nativeName: 'Cơm Cháy Chà Bông',
        },
      },
      {
        label: 'Chay Toi / Cua Cháy Tỏi (leading echo)',
        input: { dishName: 'Chay Toi / Cua Cháy Tỏi' },
      },
      {
        label: 'Garlic Crab (Chay Toi) + Cua Cháy Tỏi',
        input: {
          dishName: 'Garlic Crab (Chay Toi)',
          description: 'Traditional Cua Cháy Tỏi tossed with butter and garlic',
        },
      },
      {
        label: 'Bare Chay + Cháy',
        input: { dishName: 'Chay', nativeName: 'Cháy' },
      },
      {
        label: 'Same-field bare Chay / Cháy',
        input: { dishName: 'Chay / Cháy' },
      },
      {
        label: 'Cua Chay Toi + leading Cháy Tỏi in description',
        input: {
          dishName: 'Cua Chay Toi',
          description: 'Cháy Tỏi — crispy roasted garlic crab',
        },
      },
    ];

    for (const { label, input } of nonVegEchoCases) {
      const ctx = detectVegetarianContext(input);
      expect(ctx.isVegetarian, `expected veg=false for ${label}`).toBe(false);
    }

    // Grounding parity on R9-1 cases
    const meatExpansion: DishExpansion = {
      rawQuery: 'súp cua',
      canonicalName: 'Súp Cua',
      nativeName: 'Súp Cua',
      cuisine: 'Vietnamese',
      variants: ['súp cua', 'sup cua', 'súp măng cua', 'crab soup'],
      relatedCousins: [],
      modifiers: [],
      searchQueries: ['súp cua'],
      source: 'rules',
    };
    const vegExpansion: DishExpansion = {
      ...meatExpansion,
      rawQuery: 'súp cua chay',
      canonicalName: 'Súp Cua Chay',
      nativeName: 'Súp Cua Chay',
      variants: ['súp cua chay', 'sup cua chay', 'súp măng cua chay'],
      modifiers: ['chay'],
    };

    for (const [itemName, snippet] of [
      [
        'Súp Măng Cua Chay with Tofu',
        'Súp Măng Cua Chay with Tofu — Herbal asparagus broth served with crispy cơm cháy with chili oil',
      ],
      [
        'Sup Mang Cua Chay and Mushrooms',
        'Sup Mang Cua Chay and Mushrooms — Served with crispy cơm cháy and chili oil',
      ],
      [
        'Sup Cua Chay Nong',
        'Sup Cua Chay Nong — Ăn kèm cơm cháy nóng',
      ],
      [
        'Súp Măng Cua (Chay)',
        'Súp Măng Cua (Chay) — Served with crispy scorched rice (cháy) on the side',
      ],
    ]) {
      expect(
        classifyGroundedDishMatch({
          proposedTier: 'confirmed_menu',
          matchedItemName: itemName,
          snippet,
          variants: meatExpansion.variants,
          relatedCousins: meatExpansion.relatedCousins,
          restaurantName: 'Lotus Bistro',
          rawQuery: meatExpansion.rawQuery,
          canonicalQueryName: meatExpansion.canonicalName,
          modifiers: meatExpansion.modifiers,
        }),
        `expected similar_dish on súp cua for ${itemName}`,
      ).toBe('similar_dish');
      expect(
        classifyGroundedDishMatch({
          proposedTier: 'confirmed_menu',
          matchedItemName: itemName,
          snippet,
          variants: vegExpansion.variants,
          relatedCousins: vegExpansion.relatedCousins,
          restaurantName: 'Lotus Bistro',
          rawQuery: vegExpansion.rawQuery,
          canonicalQueryName: vegExpansion.canonicalName,
          modifiers: vegExpansion.modifiers,
        }),
        `expected confirmed_menu on súp cua chay for ${itemName}`,
      ).toBe('confirmed_menu');
    }
  });

  it('R9-2 unit: NBSP (\\u00A0) and Unicode horizontal spaces pair tonal tokens while newline (\\n) still does not bridge', () => {
    expect(
      detectVegetarianContext({
        dishName: 'Com Chay / Cơm\u00A0Cháy Chà Bông',
        description: 'Crispy scorched rice with pork floss',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Com\u00A0Chay / Cơm Cháy Chà Bông',
        description: 'Crispy scorched rice with pork floss',
      }).isVegetarian,
    ).toBe(false);
    expect(
      detectVegetarianContext({
        dishName: 'Cua\u2009Chay Toi / Cua\u00A0Cháy Tỏi',
        description: 'Crispy garlic crab',
      }).isVegetarian,
    ).toBe(false);
    // Newline must NOT match WORD_JOIN_SEP_REGEX to pair "Cơm\nCháy" as "com chay"
    expect(
      detectVegetarianContext({
        dishName: 'Com Chay',
        description: 'Served with Cơm\nCháy on the side',
      }).isVegetarian,
    ).toBe(true);
  });

  it('R9-3 unit & Grounding: strips bilingual tonal cháy/chảy ASCII echoes on restaurantName while preserving genuine vegetarian restaurants', () => {
    for (const [restName, dishName] of [
      ['Com Chay / Cơm Cháy Ninh Bình', 'Cơm Cháy Chà Bông'],
      ['Com Chay / Cơm Cháy Ninh Bình', 'Súp Măng Cua'],
      ['Com Chay (Cơm Cháy) Sài Gòn', 'Súp Măng Cua'],
      ['Cua Chay Toi / Cua Cháy Tỏi House', 'Garlic Crab'],
      ['Com Chay / Cơm\u00A0Cháy Ninh Bình', 'Súp Măng Cua'],
    ]) {
      const ctx = detectVegetarianContext({
        dishName,
        restaurantName: restName,
      });
      expect(
        ctx.isVegetarianRestaurant,
        `expected isVegetarianRestaurant=false for ${restName}`,
      ).toBe(false);
      expect(
        ctx.isVegetarian,
        `expected isVegetarian=false for ${dishName} @ ${restName}`,
      ).toBe(false);
    }

    for (const restName of [
      'Quán Chay Bồ Đề',
      'DiLac Vegetarian Cuisine',
      'Quán Cơm Cháy Chay',
      'Nhà Hàng Chay & Cơm Cháy Ninh Bình',
    ]) {
      const ctx = detectVegetarianContext({
        dishName: 'House Special',
        restaurantName: restName,
      });
      expect(
        ctx.isVegetarianRestaurant,
        `expected isVegetarianRestaurant=true for ${restName}`,
      ).toBe(true);
    }

    const garlicCrabExp: DishExpansion = {
      rawQuery: 'garlic crab',
      canonicalName: 'Garlic Crab',
      nativeName: 'Cua Cháy Tỏi',
      cuisine: 'Vietnamese',
      variants: ['garlic crab', 'cua cháy tỏi', 'cua chay toi'],
      relatedCousins: [],
      modifiers: [],
      searchQueries: ['garlic crab'],
      source: 'rules',
    };
    const vegGarlicCrabExp: DishExpansion = {
      ...garlicCrabExp,
      rawQuery: 'vegetarian garlic crab',
      modifiers: ['vegetarian'],
    };
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Garlic Crab',
        snippet: 'Garlic Crab — Roasted Dungeness crab with garlic butter $32',
        variants: garlicCrabExp.variants,
        relatedCousins: garlicCrabExp.relatedCousins,
        restaurantName: 'Cua Chay Toi / Cua Cháy Tỏi House',
        rawQuery: garlicCrabExp.rawQuery,
        canonicalQueryName: garlicCrabExp.canonicalName,
        modifiers: garlicCrabExp.modifiers,
      }),
    ).toBe('confirmed_menu');
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Garlic Crab',
        snippet: 'Garlic Crab — Roasted Dungeness crab with garlic butter $32',
        variants: vegGarlicCrabExp.variants,
        relatedCousins: vegGarlicCrabExp.relatedCousins,
        restaurantName: 'Cua Chay Toi / Cua Cháy Tỏi House',
        rawQuery: vegGarlicCrabExp.rawQuery,
        canonicalQueryName: vegGarlicCrabExp.canonicalName,
        modifiers: vegGarlicCrabExp.modifiers,
      }),
    ).toBe('cuisine_only');
  });

  it('R9-1, R9-2 & R9-3 Tier 0 LocalMenuIndex + placesHydrator E2E (strictly offline, hydeFn mocked)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-r10-e2e-'));
    const dbPath = path.join(dir, 'menu.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, address TEXT, city TEXT, postal_code TEXT,
          lat REAL NOT NULL, lng REAL NOT NULL, phone TEXT, website_url TEXT,
          source_type TEXT, external_id TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL, raw_name TEXT NOT NULL,
          canonical_name TEXT NOT NULL, native_name TEXT,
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
          text_hash TEXT NOT NULL, vector_i8 BLOB NOT NULL, l2_norm REAL NOT NULL
        );
      `);

      let restSeq = 0;
      const addDish = (opts: {
        restName: string;
        lat: number;
        rawName: string;
        canonicalName: string;
        nativeName: string | null;
        description: string;
        category: string;
        dietaryTags: string;
        vec: number[];
      }) => {
        restSeq += 1;
        const r = db
          .prepare(
            `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
             VALUES (?, ?, 'SAN JOSE', '95112', ?, -121.8863, 'official_site') RETURNING id`,
          )
          .get(opts.restName, `${100 + restSeq * 10} Story Rd`, opts.lat) as {
          id: number;
        };
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, dietary_tags, source_url)
             VALUES (?, ?, ?, ?, ?, ?, '$15.00', 1500, 0, ?, 'https://example.com') RETURNING id`,
          )
          .get(
            r.id,
            opts.rawName,
            opts.canonicalName,
            opts.nativeName,
            opts.category,
            opts.description,
            opts.dietaryTags,
          ) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, ?, ?, '', ?)`,
        ).run(
          d.id,
          opts.rawName,
          opts.canonicalName,
          opts.nativeName ?? '',
          opts.description,
          opts.dietaryTags,
        );
        const qvec = new Int8Array(opts.vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-r10-${d.id}`,
          new Uint8Array(qvec.buffer, qvec.byteOffset, qvec.byteLength),
          computeL2NormInt8(qvec),
        );
      };

      // R9-1 veg crab soups closer than real crab soup
      addDish({
        restName: 'Lotus Bistro',
        lat: 37.3382,
        rawName: 'Súp Măng Cua Chay with Tofu',
        canonicalName: 'Sup Mang Cua Chay with Tofu',
        nativeName: 'Súp Măng Cua Chay with Tofu',
        description:
          'Herbal asparagus broth served with crispy cơm cháy with chili oil',
        category: 'Soups',
        dietaryTags: '["chay"]',
        vec: [100, 0, 0, 0],
      });
      addDish({
        restName: 'Lotus Corner Bistro',
        lat: 37.3383,
        rawName: 'Sup Mang Cua Chay and Mushrooms',
        canonicalName: 'Sup Mang Cua Chay and Mushrooms',
        nativeName: null,
        description: 'Served with crispy cơm cháy and chili oil',
        category: 'Soups',
        dietaryTags: '["chay"]',
        vec: [100, 0, 0, 0],
      });
      addDish({
        restName: 'Saigon Kitchen',
        lat: 37.3384,
        rawName: 'Sup Cua Chay Nong',
        canonicalName: 'Sup Cua Chay Nong',
        nativeName: null,
        description: 'Ăn kèm cơm cháy nóng',
        category: 'Soups',
        dietaryTags: '["chay"]',
        vec: [100, 0, 0, 0],
      });
      addDish({
        restName: 'Soup Spot',
        lat: 37.3385,
        rawName: 'Súp Măng Cua (Chay)',
        canonicalName: 'Sup Mang Cua (Chay)',
        nativeName: 'Súp Măng Cua (Chay)',
        description: 'Served with crispy scorched rice (cháy) on the side',
        category: 'Soups',
        dietaryTags: '["chay"]',
        vec: [100, 0, 0, 0],
      });
      // R9-3 real crab soup at bilingual tonal restaurantName
      addDish({
        restName: 'Com Chay / Cơm Cháy Ninh Bình',
        lat: 37.345,
        rawName: 'Súp Măng Cua',
        canonicalName: 'Sup Mang Cua',
        nativeName: 'Súp Măng Cua',
        description: 'Real lump crab meat and asparagus soup',
        category: 'Soups',
        dietaryTags: '[]',
        vec: [100, 0, 0, 0],
      });
      // Real crab soup further away
      addDish({
        restName: 'Cha Ca Long Phung',
        lat: 37.355,
        rawName: 'Súp Măng Cua Trứng Cút',
        canonicalName: 'Sup Mang Cua Trung Cut',
        nativeName: 'Súp Măng Cua Trứng Cút',
        description: 'Real lump crab meat, asparagus, and quail egg soup',
        category: 'Soups',
        dietaryTags: '[]',
        vec: [100, 0, 0, 0],
      });
      // R9-1 veg Mi Chay Gion with cơm cháy giòn description
      addDish({
        restName: 'Noodle Zen',
        lat: 37.339,
        rawName: 'Mi Chay Gion',
        canonicalName: 'Mi Chay Gion',
        nativeName: null,
        description: 'Crispy noodles served with crispy cơm cháy giòn',
        category: 'Noodles',
        dietaryTags: '["chay"]',
        vec: [0, 100, 0, 0],
      });
      // R9-2 non-veg scorched rice with NBSP between Cơm and Cháy
      addDish({
        restName: 'Saigon Crispy NBSP',
        lat: 37.34,
        rawName: 'Com Chay / Cơm\u00A0Cháy Chà Bông',
        canonicalName: 'Com Chay',
        nativeName: 'Cơm\u00A0Cháy Chà Bông',
        description: 'Crispy scorched rice topped with pork floss',
        category: 'Appetizers',
        dietaryTags: '[]',
        vec: [0, 0, 100, 0],
      });
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    const idx = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async (text) => {
        const lower = text.toLowerCase();
        const vec = new Int8Array(
          lower.includes('cua')
            ? [100, 0, 0, 0]
            : lower.includes('mì') || lower.includes('mi')
              ? [0, 100, 0, 0]
              : [0, 0, 100, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => {
        const lowerQ = rawQuery.toLowerCase();
        return {
          verdicts: new Map(
            candidates.map((c) => {
              const lowerC = c.rawName.toLowerCase();
              if (lowerQ.includes('cua')) {
                return [
                  c.signatureHash,
                  lowerC.includes('cua')
                    ? ('exact' as const)
                    : ('reject' as const),
                ];
              }
              if (lowerQ.includes('mì') || lowerQ.includes('mi')) {
                return [
                  c.signatureHash,
                  lowerC.includes('mi ')
                    ? ('exact' as const)
                    : ('reject' as const),
                ];
              }
              if (lowerQ.includes('cơm') || lowerQ.includes('com')) {
                return [
                  c.signatureHash,
                  lowerC.includes('com') || lowerC.includes('cơm')
                    ? ('exact' as const)
                    : ('reject' as const),
                ];
              }
              return [c.signatureHash, 'reject' as const];
            }),
          ),
          modelId: 'mock',
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
      },
    });

    try {
      // 1. Non-veg "súp cua": real crab soups confirmed_menu (including R9-3 venue), all 4 R9-1 veg soups demoted to similar_dish
      const supCuaRes = await idx.searchLocalIndex({
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(supCuaRes.stageBOmissions).toBe(0);
      const confirmedMeat = supCuaRes.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      expect(confirmedMeat).toEqual([
        'Com Chay / Cơm Cháy Ninh Bình',
        'Cha Ca Long Phung',
      ]);
      for (const vegRest of [
        'Lotus Bistro',
        'Lotus Corner Bistro',
        'Saigon Kitchen',
        'Soup Spot',
      ]) {
        const entry = supCuaRes.restaurants.find((r) => r.name === vegRest);
        expect(
          entry?.matchTier,
          `expected ${vegRest} demoted to similar_dish on súp cua`,
        ).toBe('similar_dish');
      }

      // 2. Veg "súp cua chay": confirms all 4 R9-1 veg soups, excludes real crab soups (including R9-3 venue)
      const supCuaChayRes = await idx.searchLocalIndex({
        query: 'súp cua chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(supCuaChayRes.stageBOmissions).toBe(0);
      expect(
        supCuaChayRes.restaurants
          .map((r) => `${r.name}:${r.matchTier}`)
          .sort(),
      ).toEqual([
        'Lotus Bistro:confirmed_menu',
        'Lotus Corner Bistro:confirmed_menu',
        'Saigon Kitchen:confirmed_menu',
        'Soup Spot:confirmed_menu',
      ]);

      // placesHydrator sets modifierMatch=true for R9-1 veg dishes
      const hydrated = await hydrateLocalRestaurants(
        supCuaChayRes.restaurants,
        cache,
        { skipNetwork: true, modifiers: ['vegetarian'] },
      );
      expect(hydrated.restaurants.length).toBe(4);
      for (const r of hydrated.restaurants) {
        expect(
          r.evidence.modifierMatch,
          `expected modifierMatch=true for ${r.name}`,
        ).toBe(true);
      }

      // 3. Veg "mì chay": confirms Noodle Zen (Mi Chay Gion w/ cơm cháy giòn desc)
      const miChayRes = await idx.searchLocalIndex({
        query: 'mì chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(miChayRes.stageBOmissions).toBe(0);
      expect(
        miChayRes.restaurants.map((r) => `${r.name}:${r.matchTier}`),
      ).toEqual(['Noodle Zen:confirmed_menu']);

      // 4. R9-2 Veg "cơm chay": rejects Saigon Crispy NBSP ("Com Chay / Cơm\u00A0Cháy Chà Bông")
      const comChayRes = await idx.searchLocalIndex({
        query: 'cơm chay',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(comChayRes.stageBOmissions).toBe(0);
      expect(comChayRes.restaurants).toEqual([]);
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R9-1 & R9-3 Live HTML verifyCandidateWave E2E (strictly offline): demotes R9-1 veg crab soups on súp cua, confirms on súp cua chay, and rejects bilingual tonal non-veg venues on broad vegetarian vietnamese', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const originalFetch = globalThis.fetch;
    const htmlByUrl = new Map<string, string>([
      [
        'https://93.184.216.34/r10-tofu-soup',
        '<html><body><h1>Soups</h1><p>Súp Măng Cua Chay with Tofu — Served with crispy cơm cháy with chili oil $13.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/r10-mushroom-soup',
        '<html><body><h1>Soups</h1><p>Sup Mang Cua Chay and Mushrooms - served with crispy cơm cháy and chili oil $13.50</p></body></html>',
      ],
      [
        'https://93.184.216.34/r10-ninh-binh',
        '<html><body><h1>Specialties</h1><p>Cơm Cháy Chà Bông - Crispy scorched rice with pork floss $14.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/r10-garlic-crab-house',
        '<html><body><h1>Seafood</h1><p>Garlic Crab - Roasted Dungeness crab with garlic butter $32.00</p></body></html>',
      ],
      [
        'https://93.184.216.34/r10-bo-de',
        '<html><body><h1>Menu</h1><p>Phở Chay - Herbal vegetable noodle soup $13.00</p></body></html>',
      ],
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const html = htmlByUrl.get(url);
        if (!html) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }),
    );

    const emptyGroundingBatchFn = async ({
      candidates: cands,
    }: {
      candidates: Array<{ placeId: string }>;
    }) => ({
      matches: new Map(),
      respondedPlaceIds: new Set(cands.map((c) => c.placeId)),
      succeeded: true,
    });
    const noopRefineFn = async () => ({ result: null, usedBedrock: false });
    const baseCandidate = {
      address: '100 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 0.5,
      rating: 4.5,
      ratingCount: 150,
      priceLevel: '$$' as const,
      isOpenNow: true,
      todayHours: '11:00 AM – 9:00 PM',
      googleMapsUri: 'https://maps.google.com/?cid=1001',
      cuisineLabel: 'Vietnamese',
      reviews: [],
    };
    const counters = {
      cacheHits: 0,
      bedrockCalls: 0,
      geminiGroundingCalls: 0,
    };

    try {
      const supCuaExp: DishExpansion = {
        rawQuery: 'súp cua',
        canonicalName: 'Súp Cua',
        nativeName: 'Súp Cua',
        cuisine: 'Vietnamese',
        variants: ['súp cua', 'sup cua', 'súp măng cua', 'sup mang cua'],
        relatedCousins: [],
        modifiers: [],
        searchQueries: ['súp cua'],
        source: 'rules',
      };
      const supCuaChayExp: DishExpansion = {
        ...supCuaExp,
        rawQuery: 'súp cua chay',
        canonicalName: 'Súp Cua Chay',
        nativeName: 'Súp Cua Chay',
        variants: [
          'súp cua chay',
          'sup cua chay',
          'súp măng cua chay',
          'sup mang cua chay',
        ],
        modifiers: ['chay'],
      };

      const soupCandidates = [
        {
          ...baseCandidate,
          placeId: 'p-r10-tofu-soup',
          name: 'Lotus Bistro',
          websiteUri: 'https://93.184.216.34/r10-tofu-soup',
        },
        {
          ...baseCandidate,
          placeId: 'p-r10-mushroom-soup',
          name: 'Lotus Corner Bistro',
          websiteUri: 'https://93.184.216.34/r10-mushroom-soup',
        },
      ];

      const meatSoupRes = await verifyCandidateWave({
        candidates: soupCandidates,
        expansion: supCuaExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      for (const r of meatSoupRes) {
        expect(r.evidence.tier, `meat query tier for ${r.name}`).toBe(
          'similar_dish',
        );
      }

      const vegSoupRes = await verifyCandidateWave({
        candidates: soupCandidates,
        expansion: supCuaChayExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      for (const r of vegSoupRes) {
        expect(r.evidence.tier, `veg query tier for ${r.name}`).toBe(
          'confirmed_menu',
        );
      }

      // R9-3: Broad "vegetarian vietnamese" must NOT auto-confirm bilingual tonal non-veg venues
      const broadVegExp: DishExpansion = {
        rawQuery: 'vegetarian vietnamese',
        canonicalName: 'Vegetarian Vietnamese',
        nativeName: 'Chay',
        cuisine: 'Vietnamese',
        variants: ['vegetarian vietnamese', 'chay'],
        relatedCousins: [],
        modifiers: ['vegetarian'],
        searchQueries: ['vegetarian vietnamese'],
        source: 'rules',
        isVibe: true,
      };
      const broadRes = await verifyCandidateWave({
        candidates: [
          {
            ...baseCandidate,
            placeId: 'p-r10-ninh-binh',
            name: 'Com Chay / Cơm Cháy Ninh Bình',
            websiteUri: 'https://93.184.216.34/r10-ninh-binh',
          },
          {
            ...baseCandidate,
            placeId: 'p-r10-crab-house',
            name: 'Cua Chay Toi / Cua Cháy Tỏi House',
            websiteUri: 'https://93.184.216.34/r10-garlic-crab-house',
          },
          {
            ...baseCandidate,
            placeId: 'p-r10-bo-de',
            name: 'Quán Chay Bồ Đề',
            websiteUri: 'https://93.184.216.34/r10-bo-de',
          },
        ],
        expansion: broadVegExp,
        cache,
        refresh: true,
        counters,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: emptyGroundingBatchFn,
        refineMenuSnippetFn: noopRefineFn,
      });
      const byName = new Map(broadRes.map((r) => [r.name, r.evidence.tier]));
      expect(byName.get('Com Chay / Cơm Cháy Ninh Bình')).not.toBe(
        'confirmed_menu',
      );
      expect(byName.get('Cua Chay Toi / Cua Cháy Tỏi House')).not.toBe(
        'confirmed_menu',
      );
      expect(byName.get('Quán Chay Bồ Đề')).toBe('confirmed_menu');
      expect(counters.geminiGroundingCalls).toBe(0);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      cache.close();
    }
  });

  it('ReDoS O(n) timing sanity: Round 10 paired tonal matching remains strictly linear even with N distinct tonal words and N ASCII chay tokens', () => {
    const distinctTonal = Array.from(
      { length: 200 },
      (_, idx) => `w${String.fromCharCode(97 + (idx % 26))}${'a'.repeat((idx % 5) + 1)} cháy t${String.fromCharCode(97 + (idx % 26))}`,
    ).join(' / ');
    const distinctAscii = Array.from(
      { length: 200 },
      (_, idx) => `x${String.fromCharCode(97 + (idx % 26))} chay y${String.fromCharCode(97 + (idx % 26))}`,
    ).join(' / ');
    const pathological = [
      `${distinctAscii} / ${distinctTonal}`,
      'Súp Măng Cua Chay with Tofu / '.repeat(120) +
        'cơm cháy with chili oil',
      'Com Chay / Cơm\u00A0Cháy Ninh Bình '.repeat(120),
    ];
    const start = performance.now();
    for (const text of pathological) {
      detectVegetarianContext({
        dishName: text,
        description: text,
        restaurantName: text,
      });
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
  });
});






