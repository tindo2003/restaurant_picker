import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DishCacheDb } from '../db/cache.js';
import {
  computeL2NormInt8,
  LocalMenuIndex,
  type LocalMatchedRestaurant,
} from '../services/localMenuIndex.js';
import {
  buildFixtureQueryVector,
  createFixtureMenuIndexDb,
  createFixtureStageBClassifier,
} from './runTier0Eval.js';

const SAN_JOSE = { lat: 37.3382, lng: -121.8863 };
const MOUNTAIN_VIEW = { lat: 37.3861, lng: -122.0839 };

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 1 : inter / union;
}

function confirmedNames(restaurants: LocalMatchedRestaurant[]): Set<string> {
  return new Set(
    restaurants
      .filter((r) => (r.matchTier ?? 'confirmed_menu') === 'confirmed_menu')
      .map((r) => r.name),
  );
}

describe('Tier 0 Metamorphic & Invariance Suite (2C)', () => {
  let fixture: { dbPath: string; cleanup: () => void };
  let index: LocalMenuIndex;

  beforeAll(() => {
    fixture = createFixtureMenuIndexDb();
    index = new LocalMenuIndex({
      dbPath: fixture.dbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async (text) => {
        const vector = buildFixtureQueryVector(text);
        return { vector, l2Norm: computeL2NormInt8(vector) };
      },
      hydeFn: async (rawQuery) => ({
        hydeText: `Bay Area menu dish matching ${rawQuery}`,
        canonicalTitle: `Canonical ${rawQuery}`,
        modelId: 'metamorphic-hyde-mock',
      }),
      stageBClassifyFn: createFixtureStageBClassifier(),
    });
    expect(index.isAvailable()).toBe(true);
  });

  afterAll(() => {
    index.close();
    fixture.cleanup();
  });

  it('1. Diacritic invariance: accented and ASCII queries achieve >= 0.90 Jaccard overlap', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const pairs: Array<[string, string]> = [
        ['súp cua', 'sup cua'],
        ['bún bò huế', 'bun bo hue'],
        ['bánh bèo', 'banh beo'],
        ['mì quảng', 'mi quang'],
      ];

      for (const [accented, ascii] of pairs) {
        const resA = await index.searchLocalIndex({
          query: accented,
          ...SAN_JOSE,
          radiusMiles: 10,
          cache,
        });
        const resB = await index.searchLocalIndex({
          query: ascii,
          ...SAN_JOSE,
          radiusMiles: 10,
          cache,
        });
        const setA = confirmedNames(resA.restaurants);
        const setB = confirmedNames(resB.restaurants);
        expect(setA.size, `Expected hits for "${accented}"`).toBeGreaterThan(0);
        expect(
          jaccard(setA, setB),
          `Diacritic invariance failed for "${accented}" vs "${ascii}"`,
        ).toBeGreaterThanOrEqual(0.9);
      }
    } finally {
      cache.close();
    }
  });

  it('2. Punctuation & tokenization invariance: possessives, hyphens, and ampersands match spaced equivalents', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const cases: Array<{ a: string; b: string; coords: { lat: number; lng: number } }> = [
        { a: "general tso's chicken", b: 'general tsos chicken', coords: SAN_JOSE },
        { a: 'tom-yum', b: 'tom yum', coords: MOUNTAIN_VIEW },
        { a: 'banh-mi', b: 'banh mi', coords: SAN_JOSE },
        { a: 'crab&asparagus', b: 'crab asparagus', coords: SAN_JOSE },
      ];

      for (const pair of cases) {
        const resA = await index.searchLocalIndex({
          query: pair.a,
          ...pair.coords,
          radiusMiles: 10,
          cache,
        });
        const resB = await index.searchLocalIndex({
          query: pair.b,
          ...pair.coords,
          radiusMiles: 10,
          cache,
        });
        const setA = confirmedNames(resA.restaurants);
        const setB = confirmedNames(resB.restaurants);
        expect(setA.size, `Expected confirmed hits for "${pair.a}"`).toBeGreaterThan(0);
        expect(
          jaccard(setA, setB),
          `Punctuation invariance failed for "${pair.a}" vs "${pair.b}"`,
        ).toBeGreaterThanOrEqual(0.9);
      }
    } finally {
      cache.close();
    }
  });

  it('3. Radius monotonicity: confirmed(10 mi) is a superset of confirmed(5 mi)', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      for (const query of ['súp cua', 'bún bò huế', 'tacos al pastor']) {
        const r5 = await index.searchLocalIndex({
          query,
          ...SAN_JOSE,
          radiusMiles: 5,
          cache,
        });
        const r10 = await index.searchLocalIndex({
          query,
          ...SAN_JOSE,
          radiusMiles: 10,
          cache,
        });
        const set5 = confirmedNames(r5.restaurants);
        const set10 = confirmedNames(r10.restaurants);
        expect(set10.size).toBeGreaterThanOrEqual(set5.size);
        for (const name of set5) {
          expect(
            set10.has(name),
            `Radius monotonicity violated for "${query}": "${name}" found at 5mi but missing at 10mi`,
          ).toBe(true);
        }
      }
    } finally {
      cache.close();
    }
  });

  it('4. Modifier non-collapse: adding "with quail egg" or "open late" does not collapse recall to 0', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const pairs: Array<[string, string]> = [
        ['súp cua', 'sup cua with quail egg'],
        ['bún bò huế', 'bún bò huế open late'],
      ];
      for (const [base, modified] of pairs) {
        const baseRes = await index.searchLocalIndex({
          query: base,
          ...SAN_JOSE,
          radiusMiles: 10,
          cache,
        });
        const modRes = await index.searchLocalIndex({
          query: modified,
          ...SAN_JOSE,
          radiusMiles: 10,
          cache,
        });
        expect(confirmedNames(baseRes.restaurants).size).toBeGreaterThan(0);
        expect(
          confirmedNames(modRes.restaurants).size,
          `Modifier collapsed recall for "${modified}"`,
        ).toBeGreaterThan(0);
      }
    } finally {
      cache.close();
    }
  });

  it('5. Abstention / negative queries: absent dishes return 0 confirmed_menu results', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      for (const query of ['zanzibari urojo mix', 'antarctic krill soufflé']) {
        const res = await index.searchLocalIndex({
          query,
          ...SAN_JOSE,
          radiusMiles: 10,
          cache,
        });
        expect(
          confirmedNames(res.restaurants).size,
          `Expected 0 confirmed_menu for absent query "${query}"`,
        ).toBe(0);
      }
    } finally {
      cache.close();
    }
  });

  it('6. Cache-mode isolation: sparse (HyDE) and dense (raw) keys in hyde_cache do not collide or overwrite canonicalTitle', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const modelId = 'cohere.embed-multilingual-v3';
      const vecA = new Int8Array([10, 20, 30, 40]);
      const vecB = new Int8Array([50, 60, 70, 80]);

      await cache.setHydeEntry('hyde:sup cua', {
        hydeText: 'Silky crab and asparagus soup HyDE text',
        canonicalTitle: 'Súp Cua (HyDE)',
        modelId,
        queryVector: vecA,
      });

      await cache.setHydeEntry('raw:sup cua', {
        hydeText: 'sup cua',
        canonicalTitle: null,
        modelId,
        queryVector: vecB,
      });

      const hydeHit = await cache.getHydeEntry('hyde:sup cua', 60_000);
      const rawHit = await cache.getHydeEntry('raw:sup cua', 60_000);

      expect(hydeHit?.canonicalTitle).toBe('Súp Cua (HyDE)');
      expect(hydeHit?.hydeText).toContain('Silky crab');
      expect(Array.from(hydeHit?.queryVector ?? [])).toEqual([10, 20, 30, 40]);

      expect(rawHit?.canonicalTitle).toBeNull();
      expect(rawHit?.hydeText).toBe('sup cua');
      expect(Array.from(rawHit?.queryVector ?? [])).toEqual([50, 60, 70, 80]);
    } finally {
      cache.close();
    }
  });
});
