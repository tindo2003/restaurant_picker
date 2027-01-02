import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  buildHeroHeading,
  DEFAULT_COMMITTED_LOCATION,
  formatExpansionHeadingTitle,
} from '../../client/src/utils/locationState.js';
import type { DishExpansion } from '../../shared/types.js';
import { DishCacheDb } from './db/cache.js';
import { computeL2NormInt8, LocalMenuIndex } from './services/localMenuIndex.js';
import { hydrateLocalRestaurants } from './services/placesHydrator.js';
import {
  countMatchingContentModifiers,
  detectVegetarianContext,
  evaluateDietaryMismatch,
  matchesQueryModifier,
} from './utils/dietaryContext.js';

function makeExpansion(overrides: Partial<DishExpansion>): DishExpansion {
  return {
    rawQuery: 'súp cua',
    queryType: 'dish',
    canonicalName: 'Súp Cua',
    variants: ['súp cua', 'sup cua'],
    modifiers: [],
    inferredCuisine: 'Vietnamese',
    relatedCousins: [],
    openLateRequested: false,
    searchQueries: ['súp cua'],
    ...overrides,
  };
}

describe('Issue #69 (#39 leftovers): Modifier ranking, heading preservation & vegetarian tofu deli context', () => {
  it('preserves modifiers like "with quail egg" in the hero heading', () => {
    const exp = makeExpansion({
      rawQuery: 'súp cua with quail egg',
      canonicalName: 'Súp Cua',
      modifiers: ['quail egg'],
    });
    expect(formatExpansionHeadingTitle(exp)).toBe('Súp Cua with quail egg');
    expect(
      buildHeroHeading({
        query: 'súp cua with quail egg',
        committedLocation: DEFAULT_COMMITTED_LOCATION,
        expansion: exp,
        hasSearched: true,
      }),
    ).toBe('Súp Cua with quail egg near San Jose');

    expect(
      formatExpansionHeadingTitle(
        makeExpansion({
          rawQuery: 'bún bò huế open late',
          canonicalName: 'Bún Bò Huế',
          modifiers: ['open late'],
          openLateRequested: true,
        }),
      ),
    ).toBe('Bún Bò Huế open late');

    expect(
      formatExpansionHeadingTitle(
        makeExpansion({
          rawQuery: 'bún bò huế without pork blood',
          canonicalName: 'Bún Bò Huế',
          modifiers: ['without pork blood'],
        }),
      ),
    ).toBe('Bún Bò Huế without pork blood');

    // Vibe queries keep canonicalName cleanly without duplicating modifiers
    expect(
      formatExpansionHeadingTitle(
        makeExpansion({
          rawQuery: 'something noodle soup and spicy',
          queryType: 'vibe',
          canonicalName: 'Spicy Noodle Soup',
          modifiers: ['spicy', 'noodle soup'],
        }),
      ),
    ).toBe('Spicy Noodle Soup');
  });

  it('matches multilingual modifiers such as "quail egg" <-> "trứng cút"', () => {
    expect(
      matchesQueryModifier('Súp Măng Cua Trứng Cút (Crab & Asparagus Soup)', 'quail egg'),
    ).toBe(true);
    expect(
      matchesQueryModifier('Crab Meat & Asparagus Soup with Quail Egg', 'quail egg'),
    ).toBe(true);
    expect(
      matchesQueryModifier('Súp Măng Cua (Crab & Asparagus Soup)', 'quail egg'),
    ).toBe(false);
    expect(
      countMatchingContentModifiers('Súp Măng Cua Trứng Cút', ['quail egg']),
    ).toBe(1);
    expect(
      countMatchingContentModifiers('Súp Măng Cua', ['quail egg']),
    ).toBe(0);
  });

  it('detects Dong Phuong Tofu as vegetarian while never false-matching Korean tofu houses', () => {
    const dongPhuong = detectVegetarianContext({
      dishName: 'Beef Noodle Soup Hue Style',
      restaurantName: 'Dong Phuong Tofu',
    });
    expect(dongPhuong.isVegetarian).toBe(true);
    expect(dongPhuong.isVegetarianRestaurant).toBe(true);

    const evalBbh = evaluateDietaryMismatch({
      rawQuery: 'bún bò huế',
      canonicalQueryName: 'Bún Bò Huế',
      queryVariants: ['bún bò huế', 'bun bo hue', 'hue spicy beef noodle soup'],
      candidate: {
        dishName: 'Beef Noodle Soup Hue Style',
        restaurantName: 'Dong Phuong Tofu',
      },
    });
    expect(evalBbh.alignment).toBe('veg_substitute_for_meat_query');

    // Korean soondubu houses must NOT be flagged as vegetarian restaurants
    const sgd = detectVegetarianContext({
      dishName: 'CRAB TOFU SOUP',
      restaurantName: 'Milpitas SGD Tofu House',
    });
    expect(sgd.isVegetarian).toBe(false);
    expect(sgd.isVegetarianRestaurant).toBe(false);

    const bcd = detectVegetarianContext({
      dishName: 'Beef Soondubu',
      restaurantName: 'BCD Tofu House',
    });
    expect(bcd.isVegetarian).toBe(false);
  });

  it('ranks quail-egg matches first on "súp cua with quail egg" and demotes/labels vegetarian venues on "bún bò huế"', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-pr69-rel-'));
    const dbPath = path.join(tmpDir, 'test-rel.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          address TEXT,
          city TEXT,
          postal_code TEXT,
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
          is_addon INTEGER DEFAULT 0,
          dietary_tags TEXT DEFAULT '[]',
          source_url TEXT
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TABLE dish_embeddings (
          dish_id INTEGER PRIMARY KEY,
          model_id TEXT NOT NULL,
          dims INTEGER NOT NULL,
          text_hash TEXT NOT NULL,
          vector_i8 BLOB NOT NULL,
          l2_norm REAL NOT NULL
        );
      `);

      let addrSeq = 0;
      const insertRest = (name: string, lat: number) => {
        addrSeq += 1;
        return (
          db
            .prepare(
              `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
               VALUES (?, ?, 'SAN JOSE', '95112', ?, -121.8863, 'official_site') RETURNING id`,
            )
            .get(name, `${200 + addrSeq * 20} Story Rd`, lat) as { id: number }
        ).id;
      };

      const insertDish = (opts: {
        restId: number;
        rawName: string;
        canonicalName: string;
        nativeName?: string | null;
        description?: string;
        dietaryTags?: string;
        vec: number[];
      }) => {
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, dietary_tags, source_url)
             VALUES (?, ?, ?, ?, 'Soups', ?, '$16.00', 1600, 0, ?, 'https://example.com/menu') RETURNING id`,
          )
          .get(
            opts.restId,
            opts.rawName,
            opts.canonicalName,
            opts.nativeName ?? null,
            opts.description ?? '',
            opts.dietaryTags ?? '[]',
          ) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, ?, ?, '', ?)`,
        ).run(
          d.id,
          opts.rawName,
          opts.canonicalName,
          opts.nativeName ?? '',
          opts.description ?? '',
          opts.dietaryTags ?? '[]',
        );
        const qvec = new Int8Array(opts.vec);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
        ).run(
          d.id,
          `h-rel-${d.id}`,
          new Uint8Array(qvec.buffer, qvec.byteOffset, qvec.byteLength),
          computeL2NormInt8(qvec),
        );
      };

      // Closer súp cua WITHOUT quail egg
      const plainCrabRest = insertRest('Plain Crab Kitchen', 37.3385);
      insertDish({
        restId: plainCrabRest,
        rawName: 'Súp Măng Cua',
        canonicalName: 'Sup Mang Cua',
        nativeName: 'Súp Măng Cua',
        description: 'Crab meat and asparagus soup',
        vec: [100, 0, 0, 0],
      });

      // Slightly farther súp cua WITH Vietnamese "Trứng Cút" (quail egg)
      const quailCrabRest = insertRest('Cha Ca Long Phung', 37.352);
      insertDish({
        restId: quailCrabRest,
        rawName: 'Súp Măng Cua Trứng Cút',
        canonicalName: 'Sup Mang Cua Trung Cut',
        nativeName: 'Súp Măng Cua Trứng Cút',
        description: 'Crab meat and asparagus soup with trứng cút',
        vec: [100, 0, 0, 0],
      });

      // Dong Phuong Tofu with an unlabeled "Beef Noodle Soup Hue Style" (bún bò huế)
      const dongPhuongRest = insertRest('Dong Phuong Tofu', 37.3383);
      insertDish({
        restId: dongPhuongRest,
        rawName: 'Beef Noodle Soup Hue Style (Bun Bo Hue)',
        canonicalName: 'Bun Bo Hue',
        nativeName: 'Bún Bò Huế',
        description: 'Lemongrass noodle soup Hue style',
        vec: [0, 100, 0, 0],
      });

      // Unlabeled neutral-name restaurant whose full menu is 75% vegetarian/chay
      const hiddenVegRest = insertRest('Peaceful Kitchen', 37.3384);
      insertDish({
        restId: hiddenVegRest,
        rawName: 'Bun Bo Hue',
        canonicalName: 'Bun Bo Hue',
        nativeName: 'Bún Bò Huế',
        description: 'Spicy Hue noodle soup',
        vec: [0, 100, 0, 0],
      });
      for (const chayDish of [
        'Pho Chay',
        'Com Tam Chay',
        'Hu Tieu Chay',
      ]) {
        insertDish({
          restId: hiddenVegRest,
          rawName: chayDish,
          canonicalName: chayDish,
          dietaryTags: '["vegetarian"]',
          vec: [0, 0, 100, 0],
        });
      }

      // Real meat Bún Bò Huế restaurant farther away
      const realBbhRest = insertRest('Bun Bo Hue An Nam', 37.356);
      insertDish({
        restId: realBbhRest,
        rawName: 'Bún Bò Huế Đặc Biệt',
        canonicalName: 'Bun Bo Hue Dac Biet',
        nativeName: 'Bún Bò Huế Đặc Biệt',
        description: 'Spicy beef shank, pork hock, and pork blood noodle soup',
        vec: [0, 100, 0, 0],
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
        const vec = new Int8Array(
          text.toLowerCase().includes('cua') ? [100, 0, 0, 0] : [0, 100, 0, 0],
        );
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ rawQuery, candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => {
            const lowerQ = rawQuery.toLowerCase();
            const lowerC = c.rawName.toLowerCase();
            if (lowerQ.includes('cua')) {
              return [
                c.signatureHash,
                lowerC.includes('cua') ? ('exact' as const) : ('reject' as const),
              ];
            }
            return [
              c.signatureHash,
              lowerC.includes('bun bo') || lowerC.includes('bún bò')
                ? ('exact' as const)
                : ('reject' as const),
            ];
          }),
        ),
        modelId: 'mock',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      }),
    });

    try {
      // 1. "súp cua with quail egg": quail-egg match ranks #1 ahead of closer plain soup
      const quailRes = await idx.searchLocalIndex({
        query: 'súp cua with quail egg',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(quailRes.restaurants.length).toBeGreaterThanOrEqual(2);
      expect(quailRes.restaurants[0].name).toBe('Cha Ca Long Phung');

      const hydratedQuail = await hydrateLocalRestaurants(
        quailRes.restaurants,
        cache,
        {
          skipNetwork: true,
          modifiers: ['quail egg'],
        },
      );
      expect(hydratedQuail.restaurants[0].name).toBe('Cha Ca Long Phung');
      expect(hydratedQuail.restaurants[0].evidence.modifierMatch).toBe(true);
      expect(hydratedQuail.restaurants[1].evidence.modifierMatch).toBe(false);

      // 2. "bún bò huế": real beef spot ranks #1 confirmed_menu; Dong Phuong Tofu & Peaceful Kitchen demoted to similar_dish & labeled Vegetarian
      const bbhRes = await idx.searchLocalIndex({
        query: 'bún bò huế',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 10,
        refresh: true,
        cache,
      });
      expect(bbhRes.restaurants[0].name).toBe('Bun Bo Hue An Nam');
      expect(bbhRes.restaurants[0].matchTier).toBe('confirmed_menu');

      const dongPhuong = bbhRes.restaurants.find(
        (r) => r.name === 'Dong Phuong Tofu',
      );
      expect(dongPhuong?.matchTier).toBe('similar_dish');
      expect(dongPhuong?.isVegetarianRestaurant).toBe(true);

      const peaceful = bbhRes.restaurants.find(
        (r) => r.name === 'Peaceful Kitchen',
      );
      expect(peaceful?.matchTier).toBe('similar_dish');
      expect(peaceful?.isVegetarianRestaurant).toBe(true);

      const hydratedBbh = await hydrateLocalRestaurants(
        bbhRes.restaurants,
        cache,
        { skipNetwork: true },
      );
      const hydratedDp = hydratedBbh.restaurants.find(
        (r) => r.name === 'Dong Phuong Tofu',
      );
      expect(hydratedDp?.evidence.isVegetarian).toBe(true);
      const hydratedReal = hydratedBbh.restaurants.find(
        (r) => r.name === 'Bun Bo Hue An Nam',
      );
      expect(hydratedReal?.evidence.isVegetarian).toBeFalsy();
    } finally {
      idx.close();
      cache.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
