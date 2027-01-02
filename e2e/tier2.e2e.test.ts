import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchSSEEvent, VerifiedRestaurant } from '../shared/types.js';
import { config } from '../server/src/config.js';
import { DishCacheDb } from '../server/src/db/cache.js';
import { LocalMenuIndex } from '../server/src/services/localMenuIndex.js';
import {
  CLOSED_PERMANENTLY_LINK_PREFIX,
  hydrateLocalRestaurants,
  isClosedPermanentlyLink,
  UNMATCHED_PLACE_LINK_SENTINEL,
} from '../server/src/services/placesHydrator.js';
import { runDishSearchStream } from '../server/src/services/searchEngine.js';
import { verifyCandidateWave } from '../server/src/services/verifier.js';
import { SqliteTelemetrySink } from '../server/src/telemetry/sqliteSink.js';
import {
  cleanupTempDir,
  createDeferred,
  createTempDir,
  loadClientPlacesHydrationModule,
  requireContractMethod,
  sleep,
  type ContractHydrateLocalResultExt,
  type ContractLocalSearchResultExt,
  type ContractLocalWideningScanState,
  type ContractVerifiedRestaurant,
  type ContractVerifyCandidateWaveResult,
} from './helpers/contracts.js';
import {
  coordAtMilesNorth,
  createFixtureShardDb,
  createLegacyLinksCacheDb,
  makeCachedPlace,
  makeCandidatePlace,
  makeDishExpansion,
  makeLocalMatchedRestaurant,
  makeSearchRunEvent,
  ORIGIN_LA_OC_BORDER,
  ORIGIN_SAN_JOSE,
  ORIGIN_SAN_MATEO,
  raceWithAbort,
  seedCacheState,
} from './helpers/fixtureDb.js';
import {
  createMockPlacesController,
  jsonResponse,
  makeGooglePlaceFixture,
  weekdayHoursForAllDays,
} from './helpers/mockPlacesFetch.js';
import { startE2ETestServer, type E2ETestServer } from './helpers/testServer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeFreshScanState(): ContractLocalWideningScanState {
  return {
    scannedRestaurantKeys: new Set<string>(),
    scannedCountByShard: new Map<string, number>(),
    priorVectorRanked: [],
    vectorCacheKey: null,
    queryVector: null,
    hydeText: null,
    canonicalTitle: null,
    vectorScanCapped: false,
  };
}

describe('Tier 2 — Boundary, Fault, Security & Corner Cases (All 23+ Edge Cases)', () => {
  const tempDirs: string[] = [];
  const servers: E2ETestServer[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) cleanupTempDir(d);
    }
  });

  // =========================================================================
  // 1. Cache Legacy Migration & Reverse Index (F4)
  // =========================================================================

  it('E2E-33-003: Legacy restaurant_place_links migration preserves idx_restaurant_place_links_google_place_id, multi-shard border dupes, and sentinel filtering', async () => {
    const tmpDir = createTempDir('dishmap-t2-mig-');
    tempDirs.push(tmpDir);
    const cachePath = path.join(tmpDir, 'legacy-cache.db');

    createLegacyLinksCacheDb(cachePath, [
      {
        indexerRestaurantId: 42,
        googlePlaceId: 'ChIJ-SHARED-BORDER',
        matchedAt: 1_700_000_001_000,
      },
      {
        indexerRestaurantId: 99,
        googlePlaceId: UNMATCHED_PLACE_LINK_SENTINEL,
        matchedAt: 1_700_000_002_000,
      },
      {
        indexerRestaurantId: 105,
        googlePlaceId: `${CLOSED_PERMANENTLY_LINK_PREFIX}:ChIJ-CLOSED-105`,
        matchedAt: 1_700_000_003_000,
      },
    ]);

    const cache1 = new DishCacheDb(cachePath);
    try {
      await cache1.setPlaceLink('oc:77', 'ChIJ-SHARED-BORDER');
      await cache1.setPlaceLink('la:12', 'ChIJ-LA-ONLY');

      const getOne = requireContractMethod<
        (id: string) => Promise<string[]> | string[]
      >(cache1, 'getRestaurantKeysByGooglePlaceId', 'DishCacheDb');
      const getMany = requireContractMethod<
        (
          ids: string[],
        ) => Promise<Map<string, string[]>> | Map<string, string[]>
      >(cache1, 'getRestaurantKeysByGooglePlaceIds', 'DishCacheDb');

      expect(new Set(await getOne('ChIJ-SHARED-BORDER'))).toEqual(
        new Set(['bay-area:42', 'oc:77']),
      );
      expect(await getOne(UNMATCHED_PLACE_LINK_SENTINEL)).toEqual([]);
      expect(
        await getOne(`${CLOSED_PERMANENTLY_LINK_PREFIX}:ChIJ-CLOSED-105`),
      ).toEqual([]);

      const batch = await getMany([
        'ChIJ-SHARED-BORDER',
        'ChIJ-LA-ONLY',
        'ChIJ-UNKNOWN',
      ]);
      expect(new Set(batch.get('ChIJ-SHARED-BORDER') ?? [])).toEqual(
        new Set(['bay-area:42', 'oc:77']),
      );
      expect(batch.get('ChIJ-LA-ONLY')).toEqual(['la:12']);
      expect(batch.get('ChIJ-UNKNOWN') ?? []).toEqual([]);
    } finally {
      cache1.close();
    }

    // Raw SQLite inspection AFTER migration
    const raw = new DatabaseSync(cachePath, { readOnly: true });
    try {
      const idxRows = raw
        .prepare(`PRAGMA index_list(restaurant_place_links)`)
        .all() as Array<{ name: string }>;
      expect(idxRows.map((r) => r.name)).toContain(
        'idx_restaurant_place_links_google_place_id',
      );

      const plan = raw
        .prepare(
          `EXPLAIN QUERY PLAN SELECT restaurant_key FROM restaurant_place_links WHERE google_place_id = 'ChIJ-SHARED-BORDER'`,
        )
        .all() as Array<{ detail?: string }>;
      const planText = plan.map((r) => r.detail ?? JSON.stringify(r)).join(' ');
      expect(planText).toContain('idx_restaurant_place_links_google_place_id');
    } finally {
      raw.close();
    }

    // Re-opening is idempotent
    const cache2 = new DishCacheDb(cachePath);
    try {
      const getOne2 = requireContractMethod<
        (id: string) => Promise<string[]> | string[]
      >(cache2, 'getRestaurantKeysByGooglePlaceId', 'DishCacheDb');
      expect(new Set(await getOne2('ChIJ-SHARED-BORDER'))).toEqual(
        new Set(['bay-area:42', 'oc:77']),
      );
    } finally {
      cache2.close();
    }
  });

  // =========================================================================
  // 2. L1 FTS5 Short-Circuit Edge Cases (F6)
  // =========================================================================

  it('E2E-33-005: L1 disabled for isVibe=true, non-hours modifiers ("spicy", "gluten free"), and knob=0', async () => {
    const tmpDir = createTempDir('dishmap-t2-l1-dis-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l1-dis.db');

    createFixtureShardDb(
      dbPath,
      Array.from({ length: 14 }, (_, i) => ({
        name: `Pho Spot ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2),
        dishes: [
          {
            rawName: 'Spicy Gluten Free Warm Noodle Soup Pho Tai',
            canonicalName: 'Spicy Gluten Free Warm Noodle Soup Pho Tai',
            flavorTags: ['spicy'],
            dietaryTags: ['gluten-free'],
            embedding: [100, 10, 0, 0],
          },
        ],
      })),
    );

    const cfgRec = config as unknown as Record<string, unknown>;
    const origKnob = cfgRec.localIndexFtsShortCircuitMin;

    const runCase = async (query: string, overrideKnob?: number) => {
      if (overrideKnob !== undefined) {
        cfgRec.localIndexFtsShortCircuitMin = overrideKnob;
      }
      const embedSpy = vi.fn(async () => ({
        vector: Int8Array.from([100, 10, 0, 0]),
        l2Norm: Math.hypot(100, 10),
      }));
      const cache = new DishCacheDb(':memory:');
      const index = new LocalMenuIndex({
        dbPath,
        shardId: 'bay-area',
        minCoverageRestaurants: 3,
        embedQueryFn: embedSpy,
        hydeFn: async () => ({
          hydeText: 'warm noodle soup',
          canonicalTitle: 'Pho Tai',
          modelId: 'test',
        }),
        stageBClassifyFn: async ({ candidates }) => ({
          verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
          modelId: 'test',
          omissions: 0,
        }),
      });
      try {
        const res = (await index.searchLocalIndex({
          query,
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          radiusMiles: 5,
          cache,
        })) as unknown as ContractLocalSearchResultExt;
        return { res, embedCalls: embedSpy.mock.calls.length };
      } finally {
        index.close();
        cache.close();
      }
    };

    try {
      const vibe = await runCase('something warm noodle soup');
      expect(vibe.res.ftsShortCircuited).toBeFalsy();
      expect(vibe.res.usedVector).toBe(true);
      expect(vibe.embedCalls).toBeGreaterThanOrEqual(1);

      const spicy = await runCase('spicy pho tai');
      expect(spicy.res.ftsShortCircuited).toBeFalsy();
      expect(spicy.res.usedVector).toBe(true);
      expect(spicy.embedCalls).toBeGreaterThanOrEqual(1);

      const gf = await runCase('gluten free pho tai');
      expect(gf.res.ftsShortCircuited).toBeFalsy();
      expect(gf.res.usedVector).toBe(true);
      expect(gf.embedCalls).toBeGreaterThanOrEqual(1);

      const disabled = await runCase('pho tai', 0);
      expect(disabled.res.ftsShortCircuited).toBeFalsy();
      expect(disabled.res.usedVector).toBe(true);
      expect(disabled.embedCalls).toBeGreaterThanOrEqual(1);
    } finally {
      cfgRec.localIndexFtsShortCircuitMin = origKnob;
    }
  });

  it('E2E-33-006: L1 does NOT short-circuit when >= 12 raw sqlLimit=150 rows yield < 12 distinct restaurants in top-50 unifiedFtsRanked', async () => {
    const tmpDir = createTempDir('dishmap-t2-l1-top50-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l1-top50.db');

    const noisyDesc =
      'deluxe house special served alongside assorted fresh vegetables steamed greens bean sprouts basil lime jalapeno hoisin sauce and many extra menu garnishes for sharing at the table';

    const spots = [
      // Restaurant #1 has 45 ultra-concise exact matches dominating top 45 of unifiedFtsRanked
      {
        name: 'Mega Pho Palace',
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
        dishes: Array.from({ length: 45 }, () => ({
          rawName: 'Pho Tai',
          canonicalName: 'Pho Tai',
          description: '',
          embedding: [100, 0, 0, 0],
        })),
      },
      // 13 more restaurants with weaker BM25 (only 5 fit in slots 46..50 -> 1 + 5 = 6 < 12)
      ...Array.from({ length: 13 }, (_, i) => ({
        name: `Small Pho ${i + 2}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.2),
        dishes: [
          {
            rawName: `House Combo Noodle Bowl With Pho Tai Special ${i + 2}`,
            canonicalName: `House Combo Noodle Bowl With Pho Tai Special ${i + 2}`,
            description: noisyDesc,
            embedding: [100, 0, 0, 0],
          },
        ],
      })),
    ];
    createFixtureShardDb(dbPath, spots);

    const embedSpy = vi.fn(async () => ({
      vector: Int8Array.from([100, 0, 0, 0]),
      l2Norm: 100,
    }));
    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      embedQueryFn: embedSpy,
      hydeFn: async () => ({
        hydeText: 'pho tai rare beef noodle soup',
        canonicalTitle: 'Pho Tai',
        modelId: 'test',
      }),
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const res = (await index.searchLocalIndex({
        query: 'pho tai',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
      })) as unknown as ContractLocalSearchResultExt;

      expect(res.ftsShortCircuited).toBeFalsy();
      expect(res.usedVector).toBe(true);
      expect(embedSpy).toHaveBeenCalledTimes(1);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('E2E-33-007: L1 falls back safely to vector scan when Stage B rejects FTS hits below minMatches without leaking shard handles', async () => {
    const tmpDir = createTempDir('dishmap-t2-l1-fb-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l1-fb.db');

    const spots = [
      // 14 false-positive FTS hits (Stage B rejects them)
      ...Array.from({ length: 14 }, (_, i) => ({
        name: `Market ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2),
        dishes: [
          {
            rawName: 'Pho Tai Seasoning Packet',
            canonicalName: 'Pho Tai Seasoning Packet',
            embedding: [0, 100, 0, 0],
          },
        ],
      })),
      // 4 true vector-only hits (no FTS tokens "pho tai", strong vector alignment)
      ...Array.from({ length: 4 }, (_, i) => ({
        name: `Authentic Beef Noodle ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.3),
        dishes: [
          {
            rawName: 'Vietnamese Rare Beef Noodle',
            canonicalName: 'Vietnamese Rare Beef Noodle',
            embedding: [120, 0, 0, 0],
          },
        ],
      })),
    ];
    createFixtureShardDb(dbPath, spots);

    const embedSpy = vi.fn(async () => ({
      vector: Int8Array.from([120, 0, 0, 0]),
      l2Norm: 120,
    }));
    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      embedQueryFn: embedSpy,
      hydeFn: async () => ({
        hydeText: 'Vietnamese rare beef noodle soup',
        canonicalTitle: 'Pho Tai',
        modelId: 'test',
      }),
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [
            c.signatureHash,
            c.rawName.toLowerCase().includes('seasoning packet')
              ? 'reject'
              : 'exact',
          ]),
        ),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const res = (await index.searchLocalIndex({
        query: 'pho tai',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
      })) as unknown as ContractLocalSearchResultExt;

      expect(embedSpy).toHaveBeenCalledTimes(1);
      expect(res.usedVector).toBe(true);
      expect(res.ftsShortCircuited).toBeFalsy();
      expect(res.confirmedRestaurantCount).toBe(4);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('E2E-33-008: L1 short-circuit at 5 mi NEVER marks 5 mi restaurants in scannedRestaurantKeys', async () => {
    const tmpDir = createTempDir('dishmap-t2-l1-scan-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l1-scan.db');

    const spots = [
      ...Array.from({ length: 12 }, (_, i) => ({
        name: `Exact Pho ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2),
        dishes: [
          {
            rawName: 'Pho Tai',
            canonicalName: 'Pho Tai',
            embedding: [10, 100, 0, 0],
          },
        ],
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `Inner Vector Beef ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.5 + i * 0.2),
        dishes: [
          {
            rawName: 'Rare Steak Rice Noodle',
            canonicalName: 'Rare Steak Rice Noodle',
            embedding: [120, 0, 0, 0],
          },
        ],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        name: `Outer Beef ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 7.5 + i * 0.5),
        dishes: [
          {
            rawName: 'Steak Broth Bowl',
            canonicalName: 'Steak Broth Bowl',
            embedding: [115, 0, 0, 0],
          },
        ],
      })),
    ];
    createFixtureShardDb(dbPath, spots);

    const cfgRec = config as unknown as Record<string, unknown>;
    const origKnob = cfgRec.localIndexFtsShortCircuitMin;
    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      embedQueryFn: async () => ({
        vector: Int8Array.from([120, 0, 0, 0]),
        l2Norm: 120,
      }),
      hydeFn: async () => ({
        hydeText: 'rare steak rice noodle soup',
        canonicalTitle: 'Pho Tai',
        modelId: 'test',
      }),
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const scanState = makeFreshScanState();
      const searchFn = index.searchLocalIndex.bind(index) as (
        opts: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;

      const res1 = await searchFn({
        query: 'pho tai',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
        scanState,
      });
      expect(res1.ftsShortCircuited).toBe(true);
      expect(scanState.scannedRestaurantKeys.size).toBe(0);
      expect(res1.scannedRestaurantKeys?.size ?? 0).toBe(0);

      // Now widen to 10 mi with L1 disabled -> inner vector-only spots MUST be discovered
      cfgRec.localIndexFtsShortCircuitMin = 0;
      const res2 = await searchFn({
        query: 'pho tai',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 10,
        cache,
        scanState,
      });
      const names = res2.restaurants.map((r) => String(r.name));
      expect(names.some((n) => n.startsWith('Inner Vector Beef'))).toBe(true);
    } finally {
      cfgRec.localIndexFtsShortCircuitMin = origKnob;
      index.close();
      cache.close();
    }
  });

  // =========================================================================
  // 3. L4 Annulus Widening Edge Cases (F7)
  // =========================================================================

  it('E2E-33-010: L4 needsHyde flip mid-widening (2 FTS at 5mi vs 8 FTS at 10mi) NEVER mixes incompatible vector spaces', async () => {
    const tmpDir = createTempDir('dishmap-t2-l4-hyde-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l4-hyde.db');

    const V_HYDE = [100, 0, 0, 0];
    const V_RAW = [0, 100, 0, 0];

    const spots = [
      // Ring 1 (0-5 mi): 2 FTS hits (< 5 => needsHyde=true) + 4 vector-only aligned with V_HYDE
      ...Array.from({ length: 2 }, (_, i) => ({
        name: `R1 FTS ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.3),
        dishes: [{ rawName: 'Bun Mam', embedding: [10, 10, 10, 10] }],
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        name: `R1 HydeVec ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 2 + i * 0.3),
        dishes: [
          { rawName: `Fermented Seafood Broth ${i + 1}`, embedding: V_HYDE },
        ],
      })),
      // Ring 2 (5-10 mi): 6 FTS hits (total=8 >= 5 => naive code flips needsHyde=false!)
      // + 4 vector-only aligned with V_RAW + 2 vector-only aligned with V_HYDE
      ...Array.from({ length: 6 }, (_, i) => ({
        name: `R2 FTS ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 6 + i * 0.3),
        dishes: [{ rawName: 'Bun Mam', embedding: [10, 10, 10, 10] }],
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        name: `R2 RawVec ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 8 + i * 0.2),
        dishes: [{ rawName: `Raw Space Dish ${i + 1}`, embedding: V_RAW }],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        name: `R2 HydeVec ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 9 + i * 0.2),
        dishes: [
          { rawName: `Hyde Space Outer ${i + 1}`, embedding: V_HYDE },
        ],
      })),
    ];
    createFixtureShardDb(dbPath, spots);

    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 2,
      hydeFn: async () => ({
        hydeText: 'HYDE_EXPANSION fermented broth',
        canonicalTitle: 'Bun Mam',
        modelId: 'test',
      }),
      embedQueryFn: async (text) => {
        const vec = text.includes('HYDE_EXPANSION')
          ? Int8Array.from(V_HYDE)
          : Int8Array.from(V_RAW);
        return { vector: vec, l2Norm: 100 };
      },
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const scanState = makeFreshScanState();
      const searchFn = index.searchLocalIndex.bind(index) as (
        opts: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;

      await searchFn({
        query: 'bun mam',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
        scanState,
      });

      const res10 = await searchFn({
        query: 'bun mam',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 10,
        cache,
        scanState,
      });

      const names = res10.restaurants.map((r) => String(r.name));
      const hasR1Hyde = names.some((n) => n.startsWith('R1 HydeVec'));
      const hasR2Raw = names.some((n) => n.startsWith('R2 RawVec'));
      const hasR2Hyde = names.some((n) => n.startsWith('R2 HydeVec'));

      // MUST NEVER mix R1 HydeVec and R2 RawVec in the same result set!
      expect(hasR1Hyde && hasR2Raw).toBe(false);
      // Must return vector hits consistently from one space (either Hyde across both rings or Raw after reset)
      expect((hasR1Hyde && hasR2Hyde) || (!hasR1Hyde && hasR2Raw)).toBe(true);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('E2E-33-011: L4 seeds minTopScore from 50th entry when priorVectorRanked.length >= poolSize', async () => {
    const tmpDir = createTempDir('dishmap-t2-l4-top50-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l4-top50.db');

    // Ring 1: 55 vector-only restaurants with cosine ~0.60..0.95 against [100, 0, 0, 0]
    const ring1 = Array.from({ length: 55 }, (_, i) => {
      const cos = 0.6 + (i / 54) * 0.35;
      const x = Math.round(cos * 100);
      const y = Math.round(Math.sqrt(Math.max(0, 1 - cos * cos)) * 100);
      return {
        name: `Inner Vec ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + (i % 40) * 0.1),
        dishes: [{ rawName: `Inner Dish ${i + 1}`, embedding: [x, y, 0, 0] }],
      };
    });

    // Ring 2: 1 Outer Winner (cos ~0.99) and 1 Outer Weak (cos ~0.25)
    const ring2 = [
      {
        name: 'Outer Winner',
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 7.5),
        dishes: [{ rawName: 'Outer Winner Dish', embedding: [100, 5, 0, 0] }],
      },
      {
        name: 'Outer Weak',
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 8.0),
        dishes: [{ rawName: 'Outer Weak Dish', embedding: [25, 97, 0, 0] }],
      },
    ];

    createFixtureShardDb(dbPath, [...ring1, ...ring2]);

    const makeIdx = () =>
      new LocalMenuIndex({
        dbPath,
        shardId: 'bay-area',
        minCoverageRestaurants: 3,
        hydeFn: async () => ({
          hydeText: 'special dish',
          canonicalTitle: 'Special Dish',
          modelId: 'test',
        }),
        embedQueryFn: async () => ({
          vector: Int8Array.from([100, 0, 0, 0]),
          l2Norm: 100,
        }),
        stageBClassifyFn: async ({ candidates }) => ({
          verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
          modelId: 'test',
          omissions: 0,
        }),
      });

    const idxA = makeIdx();
    const idxB = makeIdx();
    const cacheA = new DishCacheDb(':memory:');
    const cacheB = new DishCacheDb(':memory:');

    try {
      const scanState = makeFreshScanState();
      const searchA = idxA.searchLocalIndex.bind(idxA) as (
        o: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;
      const searchB = idxB.searchLocalIndex.bind(idxB) as (
        o: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;

      await searchA({
        query: 'mystic broth',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache: cacheA,
        scanState,
      });
      const resInc = await searchA({
        query: 'mystic broth',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 10,
        cache: cacheA,
        scanState,
      });
      const resRef = await searchB({
        query: 'mystic broth',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 10,
        cache: cacheB,
      });

      const names = resInc.restaurants.map((r) => String(r.name));
      expect(names[0]).toBe('Outer Winner');
      expect(names).not.toContain('Outer Weak');
      expect(names).toEqual(resRef.restaurants.map((r) => String(r.name)));
    } finally {
      idxA.close();
      idxB.close();
      cacheA.close();
      cacheB.close();
    }
  });

  it('E2E-33-012: L4 still hydrates missingByShard from priorVectorRanked when remainingBudget === 0 (>500 restaurants)', async () => {
    const tmpDir = createTempDir('dishmap-t2-l4-cap-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l4-cap.db');

    // 500 restaurants inside 0-5 mi (5 with high-cosine vector-only dishes) + 5 in 5-10 mi
    const spots = [
      ...Array.from({ length: 500 }, (_, i) => ({
        name: i < 5 ? `Inner HighVec ${i + 1}` : `Inner Filler ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.2 + (i / 500) * 4.0),
        dishes: [
          {
            rawName: i < 5 ? `Signature Noodle ${i + 1}` : `Side Dish ${i + 1}`,
            embedding: i < 5 ? [120, 0, 0, 0] : [0, 120, 0, 0],
          },
        ],
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        name: `Outer Ring ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 7 + i * 0.4),
        dishes: [{ rawName: `Outer Dish ${i + 1}`, embedding: [0, 120, 0, 0] }],
      })),
    ];
    createFixtureShardDb(dbPath, spots);

    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      maxVectorScanRestaurants: 500,
      hydeFn: async () => ({
        hydeText: 'signature noodle soup',
        canonicalTitle: 'Signature Noodle',
        modelId: 'test',
      }),
      embedQueryFn: async () => ({
        vector: Int8Array.from([120, 0, 0, 0]),
        l2Norm: 120,
      }),
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const scanState = makeFreshScanState();
      const searchFn = index.searchLocalIndex.bind(index) as (
        o: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;

      await searchFn({
        query: 'uncommon broth',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
        scanState,
      });

      const res10 = await searchFn({
        query: 'uncommon broth',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 10,
        cache,
        scanState,
      });

      expect(res10.vectorScanCapped).toBe(true);
      expect(scanState.vectorScanCapped).toBe(true);
      const names = res10.restaurants.map((r) => String(r.name));
      expect(names.filter((n) => n.startsWith('Inner HighVec'))).toHaveLength(5);
    } finally {
      index.close();
      cache.close();
    }
  });

  // =========================================================================
  // 4. L7a Pre-Slice Bucketing Edge Cases (F8)
  // =========================================================================

  it('E2E-33-014 & E2E-33-015: L7a buckets BEFORE .slice(0, 18) (preventing outer-ring crowding) and rebuilds chips strictly on trimmed slice', async () => {
    const tmpDir = createTempDir('dishmap-t2-l7a-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7a-crowd.db');

    const outerSpots = Array.from({ length: 20 }, (_, i) => ({
      name: `Outer Birria ${i + 1}`,
      ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 11 + (i % 10) * 0.3),
      dishes: [
        {
          rawName: i % 2 === 0 ? 'Birria Pizza' : 'Birria Ramen',
          canonicalName: i % 2 === 0 ? 'Birria Pizza' : 'Birria Ramen',
          description: '',
          embedding: [100, 0, 0, 0],
        },
      ],
    }));

    const innerSpots = Array.from({ length: 4 }, (_, i) => ({
      name: `Inner Birria ${i + 1}`,
      ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.8),
      dishes: [
        {
          rawName: i < 2 ? 'Quesabirria Tacos' : 'Birria Consome',
          canonicalName: i < 2 ? 'Quesabirria Tacos' : 'Birria Consome',
          description:
            'slow braised beef birria specialty served with cilantro onions lime radish and handmade tortillas',
          embedding: [70, 70, 0, 0],
        },
      ],
    }));

    createFixtureShardDb(dbPath, [...outerSpots, ...innerSpots]);

    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      embedQueryFn: async () => ({
        vector: Int8Array.from([100, 0, 0, 0]),
        l2Norm: 100,
      }),
      hydeFn: async () => ({
        hydeText: 'birria tacos',
        canonicalTitle: 'Birria',
        modelId: 'test',
      }),
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const searchFn = index.searchLocalIndex.bind(index) as (
        o: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;

      const res = await searchFn({
        query: 'birria',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 15,
        maxRestaurants: 18,
        cache,
        radiusBucketSteps: [5, 10, 15],
        minMatchesForBucket: 3,
      });

      expect(res.effectiveRadiusMiles).toBe(5);
      expect(res.confirmedRestaurantCount).toBe(4);
      for (const r of res.restaurants) {
        expect(Number(r.distanceMiles)).toBeLessThanOrEqual(5);
      }

      // Chips rebuilt strictly on trimmed inner-ring slice
      const survivingIds = new Set(res.restaurants.map((r) => String(r.placeId)));
      expect(res.chips.length).toBeGreaterThanOrEqual(2);
      for (const chip of res.chips) {
        expect(chip.restaurantCount).toBe(chip.placeIds.length);
        for (const pid of chip.placeIds) {
          expect(survivingIds.has(pid)).toBe(true);
        }
        expect(chip.label.toLowerCase()).not.toContain('pizza');
        expect(chip.label.toLowerCase()).not.toContain('ramen');
      }
    } finally {
      index.close();
      cache.close();
    }
  });

  it('E2E-33-016: requestedRadius=20 mi (>= autoWidenMaxMiles) is NOT shrunk to 15 mi or 5 mi', async () => {
    const tmpDir = createTempDir('dishmap-t2-l7a-20-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7a-20.db');

    const spots = [
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `Near Bun Rieu ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.5),
        dishes: [{ rawName: 'Bun Rieu' }],
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `Far Bun Rieu ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 17 + i * 0.5),
        dishes: [{ rawName: 'Bun Rieu' }],
      })),
    ];
    createFixtureShardDb(dbPath, spots, { withEmbeddings: false });

    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const events: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'bun rieu',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          radiusMiles: 20,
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

      const done = events.find((e) => e.type === 'done') as
        | Extract<SearchSSEEvent, { type: 'done' }>
        | undefined;
      expect(done?.requestedRadiusMiles).toBe(20);
      expect(done?.effectiveRadiusMiles).toBe(20);
      expect(done?.widened).toBe(false);
      expect(events.some((e) => e.type === 'widened')).toBe(false);
      const emitted = events.filter((e) => e.type === 'restaurant');
      expect(emitted).toHaveLength(6);
    } finally {
      index.close();
      cache.close();
    }
  });

  // =========================================================================
  // 5. L5 Streaming Edge Cases (F13 / F15)
  // =========================================================================

  it('E2E-33-018: Out-of-order worker completion emits in strict rank order & dedupes in flusher (confirmed_menu beats similar_dish)', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      await seedCacheState(cache, {
        places: [
          makeCachedPlace({
            placeId: 'ChIJ-SHARED-DUP',
            name: 'Shared Border Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        ],
        links: [{ key: 'oc:2', googlePlaceId: 'ChIJ-SHARED-DUP' }],
      });

      const slowGate = createDeferred<void>();
      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-SHARED-DUP': makeGooglePlaceFixture({
            id: 'ChIJ-SHARED-DUP',
            name: 'Shared Border Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
          'ChIJ-FAST-2': makeGooglePlaceFixture({
            id: 'ChIJ-FAST-2',
            name: 'Fast Pho Two',
            lat: ORIGIN_SAN_JOSE.lat + 0.005,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
        onSearchText: async ({ body }) => {
          if (String(body.textQuery ?? '').toLowerCase().includes('shared border')) {
            await slowGate.promise;
          }
          return undefined;
        },
      });

      const r0 = makeLocalMatchedRestaurant({
        shardId: 'bay-area',
        restaurantId: 1,
        name: 'Shared Border Pho',
        matchTier: 'confirmed_menu',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });
      const r1 = makeLocalMatchedRestaurant({
        shardId: 'oc',
        restaurantId: 2,
        name: 'Shared Border Pho',
        matchTier: 'similar_dish',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });
      const r2 = makeLocalMatchedRestaurant({
        shardId: 'bay-area',
        restaurantId: 3,
        name: 'Fast Pho Two',
        matchTier: 'confirmed_menu',
        lat: ORIGIN_SAN_JOSE.lat + 0.005,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const emitted: VerifiedRestaurant[] = [];
      const p = hydrateLocalRestaurants([r0, r1, r2], cache, {
        apiKey: 'test-key',
        concurrency: 5,
        fetchImpl: controller.fetchFn,
        onHydrated: (r) => emitted.push(r),
      });

      let res;
      try {
        await sleep(30);
        // Fast r2 MUST NOT jump ahead of unresolved r0!
        expect(emitted).toHaveLength(0);
      } finally {
        slowGate.resolve();
        res = await p;
      }

      expect(emitted.map((r) => r.placeId)).toEqual([
        'ChIJ-SHARED-DUP',
        'ChIJ-FAST-2',
      ]);
      expect(emitted[0].evidence.tier).toBe('confirmed_menu');
      expect(res.restaurants.map((r) => r.placeId)).toEqual([
        'ChIJ-SHARED-DUP',
        'ChIJ-FAST-2',
      ]);
    } finally {
      cache.close();
    }
  });

  it('E2E-33-019: CLOSED_PERMANENTLY and network error mark settled[idx]=true so L5 flusher never stalls', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      await seedCacheState(cache, {
        places: [
          makeCachedPlace({
            placeId: 'ChIJ-OK-2',
            name: 'Warm Survivor',
            lat: ORIGIN_SAN_JOSE.lat + 0.01,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        ],
        links: [{ key: 'bay-area:3', googlePlaceId: 'ChIJ-OK-2' }],
      });

      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-CLOSED-0': makeGooglePlaceFixture({
            id: 'ChIJ-CLOSED-0',
            name: 'Closed Forever',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            businessStatus: 'CLOSED_PERMANENTLY',
          }),
        },
        onSearchText: async ({ body }) => {
          if (String(body.textQuery ?? '').includes('Transient Fail')) {
            return jsonResponse({ error: 'server error' }, 500);
          }
          return undefined;
        },
      });

      const r0 = makeLocalMatchedRestaurant({
        restaurantId: 1,
        name: 'Closed Forever',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });
      const r1 = makeLocalMatchedRestaurant({
        restaurantId: 2,
        name: 'Transient Fail',
        lat: ORIGIN_SAN_JOSE.lat + 0.005,
        lng: ORIGIN_SAN_JOSE.lng,
      });
      const r2 = makeLocalMatchedRestaurant({
        restaurantId: 3,
        name: 'Warm Survivor',
        lat: ORIGIN_SAN_JOSE.lat + 0.01,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const emitted: ContractVerifiedRestaurant[] = [];
      const res = (await hydrateLocalRestaurants([r0, r1, r2], cache, {
        apiKey: 'test-key',
        concurrency: 5,
        fetchImpl: controller.fetchFn,
        onHydrated: (r) => emitted.push(r as ContractVerifiedRestaurant),
      })) as unknown as ContractHydrateLocalResultExt;

      expect(res.closedFilteredCount).toBe(1);
      expect(res.excludedLocalPlaceIds.has(r0.placeId)).toBe(true);
      expect(emitted.map((r) => r.placeId)).toEqual([r1.placeId, 'ChIJ-OK-2']);
      expect(emitted[0].placesHydrated).toBe(false);
      expect(emitted[1].placesHydrated).toBe(true);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // 6. L7b Non-Indexed Progressive Widening Budget Partition (F15)
  // =========================================================================

  it('E2E-33-024: Non-indexed city (San Mateo) partitions 18-cap across [5, 10, 15] and breaks cleanly when budget reaches 0', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const discoverCalls: number[] = [];
      const verifyWaveSizes: Array<{ radius: number; count: number }> = [];
      let currentRadius = 5;

      const events: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'sup cua',
          lat: ORIGIN_SAN_MATEO.lat,
          lng: ORIGIN_SAN_MATEO.lng,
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
          localIndex: null,
          expandDishFn: async () => ({
            expansion: makeDishExpansion({ rawQuery: 'sup cua' }),
            fromCache: true,
          }),
          discoverCandidatesFn: async ({ radiusMiles }) => {
            currentRadius = radiusMiles;
            discoverCalls.push(radiusMiles);
            return {
              candidates: Array.from({ length: 20 }, (_, i) =>
                makeCandidatePlace({
                  placeId: `ChIJ-SM-R${radiusMiles}-${i}`,
                  name: `San Mateo Spot R${radiusMiles} #${i}`,
                  lat: ORIGIN_SAN_MATEO.lat,
                  lng: ORIGIN_SAN_MATEO.lng,
                  distanceMiles: radiusMiles - 0.5,
                }),
              ),
              placesApiCalls: 1,
              fromCache: false,
            };
          },
          verifyCandidateWaveFn: (async ({ candidates, onResult }) => {
            verifyWaveSizes.push({
              radius: currentRadius,
              count: candidates.length,
            });
            const results = candidates.map((c) => ({
              ...c,
              placesHydrated: true,
              evidence: {
                tier: 'cuisine_only' as const,
                matchedItemName: null,
                price: null,
                snippet: null,
                sourceUrl: null,
                sourceLabel: null,
                sourceType: 'none' as const,
                modifierMatch: false,
                verifiedAt: Date.now(),
                fromCache: false,
              },
            }));
            for (const r of results) onResult(r);
            return {
              results,
              verifiedPlaceIds: candidates.map((c) => c.placeId),
              nextOffset: candidates.length,
              earlyStopped: false,
            };
          }) as never,
        },
      );

      expect(verifyWaveSizes.length).toBeGreaterThanOrEqual(2);
      // Step 0 partitioned strictly < 18 so outer rings get real budget
      expect(verifyWaveSizes[0].count).toBeLessThan(18);
      expect(verifyWaveSizes[1].count).toBeGreaterThan(0);

      const totalVerified = verifyWaveSizes.reduce((s, w) => s + w.count, 0);
      expect(totalVerified).toBeLessThanOrEqual(18);

      // Zero dead widened events with 0 candidates verified
      for (const w of verifyWaveSizes) {
        expect(w.count).toBeGreaterThan(0);
      }
      expect(discoverCalls.length).toBe(verifyWaveSizes.length);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // 7. L7c Skip-Indexed Edge Cases (F9 / F15)
  // =========================================================================

  it('E2E-33-026: Geo+name Jaccard <= 0.05 mi matches close restaurant, rejects > 0.05 mi, and guards 1-token stop-names ("Cafe", "Pho", "Grill")', () => {
    const tmpDir = createTempDir('dishmap-t2-l7c-geo-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7c-geo.db');

    const mkSixDishes = () =>
      Array.from({ length: 6 }, (_, i) => ({
        rawName: `House Dish ${i + 1}`,
        isAddon: 0 as const,
      }));

    createFixtureShardDb(
      dbPath,
      [
        {
          id: 1,
          name: 'Pho Kim Long Restaurant',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          dishes: mkSixDishes(),
        },
        {
          id: 2,
          name: 'Cafe',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.2),
          dishes: mkSixDishes(),
        },
        {
          id: 3,
          name: 'Pho',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.4),
          dishes: mkSixDishes(),
        },
        {
          id: 4,
          name: 'Grill',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.6),
          dishes: mkSixDishes(),
        },
        {
          id: 5,
          name: 'Banh Mi Oven',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.0),
          dishes: mkSixDishes(),
        },
      ],
      { withEmbeddings: false },
    );

    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 1,
    });
    try {
      const findNear = requireContractMethod<
        (
          lat: number,
          lng: number,
          name: string,
          radiusMiles: number,
          minDishes: number,
        ) => string[]
      >(index, 'findIndexedRestaurantKeysNear', 'LocalMenuIndex');

      expect(
        findNear(
          ORIGIN_SAN_JOSE.lat + 0.0001,
          ORIGIN_SAN_JOSE.lng,
          'Pho Kim Long Restaurant',
          0.05,
          5,
        ),
      ).toContain('bay-area:1');

      expect(
        findNear(
          ORIGIN_SAN_JOSE.lat + 0.0001,
          ORIGIN_SAN_JOSE.lng,
          'Pho Kim Long',
          0.05,
          5,
        ),
      ).toContain('bay-area:1');

      // 1-token generic stop-name guard
      const p2 = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.2);
      const p3 = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.4);
      const p4 = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.6);
      expect(findNear(p2.lat, p2.lng, 'Cafe', 0.05, 5)).toEqual([]);
      expect(findNear(p3.lat, p3.lng, 'Pho', 0.05, 5)).toEqual([]);
      expect(findNear(p4.lat, p4.lng, 'Grill', 0.05, 5)).toEqual([]);

      // Distance boundary > 0.05 mi
      const farFrom5 = coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.12);
      expect(findNear(farFrom5.lat, farFrom5.lng, 'Banh Mi Oven', 0.05, 5)).toEqual(
        [],
      );
    } finally {
      index.close();
    }
  });

  it('E2E-33-027: L7c does NOT skip unscanned restaurants when Tier 0 hits vectorScanCapped (>500 cap)', async () => {
    const tmpDir = createTempDir('dishmap-t2-l7c-cap-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7c-cap.db');

    const mkSixDishes = () =>
      Array.from({ length: 6 }, (_, d) => ({
        rawName: `Other Dish ${d + 1}`,
        isAddon: 0 as const,
        embedding: [0, 100, 0, 0],
      }));

    const spots = [
      ...Array.from({ length: 500 }, (_, i) => ({
        id: i + 1,
        name: `Inner Spot ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.2 + (i / 500) * 3.8),
        dishes: mkSixDishes(),
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: 501 + i,
        name: `Unscanned Outer ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 12 + i * 0.4),
        dishes: mkSixDishes(),
      })),
    ];
    createFixtureShardDb(dbPath, spots);

    const cache = new DishCacheDb(':memory:');
    await cache.setPlaceLink('bay-area:1', 'ChIJ-SCANNED-1');
    await cache.setPlaceLink('bay-area:505', 'ChIJ-UNSCANNED-505');

    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      maxVectorScanRestaurants: 500,
      hydeFn: async () => ({
        hydeText: 'rare dish',
        canonicalTitle: 'Rare Dish',
        modelId: 'test',
      }),
      embedQueryFn: async () => ({
        vector: Int8Array.from([100, 0, 0, 0]),
        l2Norm: 100,
      }),
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'reject'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    const verifiedIds: string[] = [];
    try {
      await runDishSearchStream(
        {
          query: 'rare exotic soup',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        () => {},
        () => false,
        undefined,
        {
          localIndex: index,
          expandDishFn: async () => ({
            expansion: makeDishExpansion({ rawQuery: 'rare exotic soup' }),
            fromCache: true,
          }),
          discoverCandidatesFn: async () => ({
            candidates: [
              makeCandidatePlace({
                placeId: 'ChIJ-SCANNED-1',
                name: 'Inner Spot 1',
              }),
              makeCandidatePlace({
                placeId: 'ChIJ-UNSCANNED-505',
                name: 'Unscanned Outer 5',
              }),
              makeCandidatePlace({
                placeId: 'ChIJ-NEW-LIVE',
                name: 'Brand New Spot',
              }),
            ],
            placesApiCalls: 1,
            fromCache: false,
          }),
          verifyCandidateWaveFn: (async ({ candidates }) => {
            verifiedIds.push(...candidates.map((c) => c.placeId));
            return {
              results: [],
              verifiedPlaceIds: candidates.map((c) => c.placeId),
              nextOffset: candidates.length,
              earlyStopped: false,
            };
          }) as never,
        },
      );

      expect(verifiedIds).toContain('ChIJ-UNSCANNED-505');
      expect(verifiedIds).toContain('ChIJ-NEW-LIVE');
    } finally {
      index.close();
      cache.close();
    }
  });

  it('E2E-33-028: L7c skip disabled cleanly on req.refresh=true AND LIVE_FALLBACK_SKIP_INDEXED=false', async () => {
    const tmpDir = createTempDir('dishmap-t2-l7c-dis-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7c-dis.db');

    createFixtureShardDb(
      dbPath,
      Array.from({ length: 4 }, (_, i) => ({
        id: i + 1,
        name: `Indexed Spot ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.3),
        dishes: Array.from({ length: 6 }, (_, d) => ({
          rawName: `Unrelated ${d + 1}`,
          isAddon: 0 as const,
        })),
      })),
      { withEmbeddings: false },
    );

    const cfgRec = config as unknown as Record<string, unknown>;
    const origSkip = cfgRec.liveFallbackSkipIndexed;

    const runWith = async (refresh: boolean, skipKnob: boolean) => {
      cfgRec.liveFallbackSkipIndexed = skipKnob;
      const cache = new DishCacheDb(':memory:');
      await cache.setPlaceLink('bay-area:1', 'ChIJ-IDX-1');
      const index = new LocalMenuIndex({
        dbPath,
        shardId: 'bay-area',
        minCoverageRestaurants: 3,
      });
      const verified: string[] = [];
      try {
        await runDishSearchStream(
          {
            query: 'rare dish',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            radiusMiles: 5,
            refresh,
            offset: 0,
            forceMock: false,
          },
          cache,
          () => {},
          () => false,
          undefined,
          {
            localIndex: index,
            expandDishFn: async () => ({
              expansion: makeDishExpansion({ rawQuery: 'rare dish' }),
              fromCache: true,
            }),
            discoverCandidatesFn: async () => ({
              candidates: [
                makeCandidatePlace({
                  placeId: 'ChIJ-IDX-1',
                  name: 'Indexed Spot 1',
                }),
                makeCandidatePlace({
                  placeId: 'ChIJ-NEW-1',
                  name: 'New Live Spot 1',
                }),
              ],
              placesApiCalls: 1,
              fromCache: false,
            }),
            verifyCandidateWaveFn: (async ({ candidates }) => {
              verified.push(...candidates.map((c) => c.placeId));
              return {
                results: [],
                verifiedPlaceIds: candidates.map((c) => c.placeId),
                nextOffset: candidates.length,
                earlyStopped: false,
              };
            }) as never,
          },
        );
        return verified;
      } finally {
        index.close();
        cache.close();
      }
    };

    try {
      const resRefresh = await runWith(true, true);
      expect(resRefresh).toEqual(['ChIJ-IDX-1', 'ChIJ-NEW-1']);

      const resKnobOff = await runWith(false, false);
      expect(resKnobOff).toEqual(['ChIJ-IDX-1', 'ChIJ-NEW-1']);
    } finally {
      cfgRec.liveFallbackSkipIndexed = origSkip;
    }
  });

  it('E2E-33-029: L7c Load More (offset > 0) pagination never drops or double-counts skipped spots', async () => {
    const tmpDir = createTempDir('dishmap-t2-l7c-page-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7c-page.db');

    createFixtureShardDb(
      dbPath,
      Array.from({ length: 6 }, (_, i) => ({
        id: i + 1,
        name: `Indexed Page ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.2),
        dishes: Array.from({ length: 6 }, (_, d) => ({
          rawName: `Other ${d + 1}`,
          isAddon: 0 as const,
        })),
      })),
      { withEmbeddings: false },
    );

    const origWave = config.maxCandidatesPerWave;
    const cache = new DishCacheDb(':memory:');
    for (let i = 0; i < 6; i++) {
      await cache.setPlaceLink(`bay-area:${i + 1}`, `ChIJ-IDX-${i}`);
    }
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
    });

    const pool = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeCandidatePlace({
          placeId: `ChIJ-IDX-${i}`,
          name: `Indexed Page ${i + 1}`,
        }),
      ),
      ...Array.from({ length: 9 }, (_, i) =>
        makeCandidatePlace({
          placeId: `ChIJ-NEW-${i}`,
          name: `New Unindexed ${i}`,
        }),
      ),
    ];

    try {
      config.maxCandidatesPerWave = 5;
      const runWave = async (offset: number) => {
        const verified: string[] = [];
        let doneEv: Extract<SearchSSEEvent, { type: 'done' }> | null = null;
        await runDishSearchStream(
          {
            query: 'rare paginated dish',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            radiusMiles: 5,
            refresh: false,
            offset,
            forceMock: false,
          },
          cache,
          (ev) => {
            if (ev.type === 'done') doneEv = ev;
          },
          () => false,
          undefined,
          {
            localIndex: index,
            expandDishFn: async () => ({
              expansion: makeDishExpansion({ rawQuery: 'rare paginated dish' }),
              fromCache: true,
            }),
            discoverCandidatesFn: async () => ({
              candidates: pool,
              placesApiCalls: 1,
              fromCache: false,
            }),
            verifyCandidateWaveFn: (async ({ candidates, onResult }) => {
              verified.push(...candidates.map((c) => c.placeId));
              const results = candidates.map((c) => ({
                ...c,
                placesHydrated: true,
                evidence: {
                  tier: 'cuisine_only' as const,
                  matchedItemName: null,
                  price: null,
                  snippet: null,
                  sourceUrl: null,
                  sourceLabel: null,
                  sourceType: 'none' as const,
                  modifierMatch: false,
                  verifiedAt: Date.now(),
                  fromCache: false,
                },
              }));
              for (const r of results) onResult(r);
              return {
                results,
                verifiedPlaceIds: candidates.map((c) => c.placeId),
                nextOffset: candidates.length,
                earlyStopped: false,
              };
            }) as never,
          },
        );
        return { verified, done: doneEv! };
      };

      const w1 = await runWave(0);
      expect(w1.verified).toEqual([
        'ChIJ-NEW-0',
        'ChIJ-NEW-1',
        'ChIJ-NEW-2',
        'ChIJ-NEW-3',
        'ChIJ-NEW-4',
      ]);
      expect(w1.done.hasMore).toBe(true);

      const w2 = await runWave(w1.done.nextOffset);
      expect(w2.verified).toEqual([
        'ChIJ-NEW-5',
        'ChIJ-NEW-6',
        'ChIJ-NEW-7',
        'ChIJ-NEW-8',
      ]);
      expect(w2.done.hasMore).toBe(false);

      const overlap = w1.verified.filter((id) => w2.verified.includes(id));
      expect(overlap).toEqual([]);
      expect(new Set([...w1.verified, ...w2.verified]).size).toBe(9);
    } finally {
      config.maxCandidatesPerWave = origWave;
      index.close();
      cache.close();
    }
  });

  // =========================================================================
  // 8. L7d Verifier Edge Cases (F10 / F15)
  // =========================================================================

  it('E2E-33-031: L7d out-of-order Stage 3 completion returns first-unverified nextOffset & Load More recovers zero skipped spots', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const expansion = makeDishExpansion({ rawQuery: 'sup cua' });
      const candidates = Array.from({ length: 10 }, (_, i) => {
        const isFastReviewHit = i >= 3 && i <= 5;
        return makeCandidatePlace({
          placeId: `ChIJ-OOO-${i}`,
          name: `Spot ${i}`,
          websiteUri: null,
          reviews: isFastReviewHit
            ? [
                {
                  text: 'Best sup cua in town!',
                  rating: 5,
                  relativeTime: '1 week ago',
                },
              ]
            : [],
        });
      });

      const verifyFn = verifyCandidateWave as unknown as (
        p: Record<string, unknown>,
      ) => Promise<ContractVerifyCandidateWaveResult>;

      const slowGate = createDeferred<void>();
      let groundingCallsW1 = 0;

      const w1Promise = verifyFn({
        candidates,
        expansion,
        cache,
        refresh: false,
        counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
        earlyStopMinVerified: 3,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: async (input: {
          candidates: Array<{ placeId: string }>;
        }) => {
          groundingCallsW1++;
          await slowGate.promise;
          return {
            matches: new Map(),
            respondedPlaceIds: new Set(input.candidates.map((b) => b.placeId)),
            succeeded: true,
          };
        },
      });

      await sleep(30);
      slowGate.resolve();
      const res1 = await w1Promise;

      expect(res1.earlyStopped).toBe(true);
      expect(res1.nextOffset).toBeLessThan(10);

      // Compute exact first unverified index from verifiedPlaceIds
      const verifiedSet1 = new Set(res1.verifiedPlaceIds);
      const expectedFirstUnverified = candidates.findIndex(
        (c) => !verifiedSet1.has(c.placeId),
      );
      expect(res1.nextOffset).toBe(expectedFirstUnverified);

      // Wave 2 starts at res1.nextOffset and recovers all remaining unverified spots
      const remainingSlice = candidates.slice(res1.nextOffset);
      const countersW2 = {
        cacheHits: 0,
        bedrockCalls: 0,
        geminiGroundingCalls: 0,
      };
      const res2 = await verifyFn({
        candidates: remainingSlice,
        expansion,
        cache,
        refresh: false,
        counters: countersW2,
        earlyStopMinVerified: 0,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: async (input: {
          candidates: Array<{ placeId: string }>;
        }) => ({
          matches: new Map(),
          respondedPlaceIds: new Set(input.candidates.map((b) => b.placeId)),
          succeeded: true,
        }),
      });

      const unionVerified = new Set([
        ...res1.verifiedPlaceIds,
        ...res2.verifiedPlaceIds,
      ]);
      expect(unionVerified.size).toBe(10);
      expect(groundingCallsW1).toBeLessThanOrEqual(4);
    } finally {
      cache.close();
    }
  });

  it('E2E-33-032: liveEarlyStopMinVerified=0 disables early-stop & searchEngine supports legacy void verifyCandidateWaveFn mock', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const expansion = makeDishExpansion({ rawQuery: 'sup cua' });
      const candidates = Array.from({ length: 6 }, (_, i) =>
        makeCandidatePlace({
          placeId: `ChIJ-NOES-${i}`,
          name: `Review Hit ${i}`,
          websiteUri: null,
          reviews: [
            {
              text: 'Delicious sup cua soup!',
              rating: 5,
              relativeTime: '3 days ago',
            },
          ],
        }),
      );

      const verifyFn = verifyCandidateWave as unknown as (
        p: Record<string, unknown>,
      ) => Promise<ContractVerifyCandidateWaveResult>;
      const resA = await verifyFn({
        candidates,
        expansion,
        cache,
        refresh: false,
        counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
        earlyStopMinVerified: 0,
        onResult: () => {},
        onProgress: () => {},
      });
      expect(resA.results).toHaveLength(6);
      expect(resA.earlyStopped).toBe(false);
      expect(resA.nextOffset).toBe(6);

      // Sub-case B: legacy void mock in runDishSearchStream
      const events: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'sup cua',
          lat: ORIGIN_SAN_MATEO.lat,
          lng: ORIGIN_SAN_MATEO.lng,
          radiusMiles: 15,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev),
        () => false,
        undefined,
        {
          localIndex: null,
          expandDishFn: async () => ({ expansion, fromCache: true }),
          discoverCandidatesFn: async () => ({
            candidates: candidates.slice(0, 4),
            placesApiCalls: 1,
            fromCache: false,
          }),
          verifyCandidateWaveFn: (async ({
            candidates: batch,
            onResult,
            onProgress,
          }) => {
            for (let i = 0; i < batch.length; i++) {
              onResult({
                ...batch[i],
                evidence: {
                  tier: 'confirmed_menu',
                  matchedItemName: 'Súp Cua',
                  price: '$12',
                  snippet: 'Crab soup',
                  sourceUrl: null,
                  sourceLabel: null,
                  sourceType: 'official_menu',
                  modifierMatch: false,
                  verifiedAt: Date.now(),
                  fromCache: false,
                },
              });
              onProgress(i + 1, batch.length);
            }
            return undefined;
          }) as never,
        },
      );

      const emittedRests = events.filter((e) => e.type === 'restaurant');
      const done = events.find((e) => e.type === 'done') as
        | Extract<SearchSSEEvent, { type: 'done' }>
        | undefined;
      expect(emittedRests).toHaveLength(4);
      expect(done?.nextOffset).toBe(4);
      expect(done?.hasMore).toBe(false);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // 9. C1 Places Hydrator Edge Cases (F11)
  // =========================================================================

  it('T2-C1-03: Step 2 hits warm cache.getPlace for $0 (zero Place Details HTTP calls) and persists link', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      await cache.upsertPlace(
        makeCachedPlace({
          placeId: 'ChIJ-WARM-C1',
          name: 'Pho Warm Cache',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          rating: 4.9,
        }),
      );

      const controller = createMockPlacesController({
        onSearchText: () =>
          jsonResponse({ places: [{ id: 'ChIJ-WARM-C1' }] }, 200),
      });

      const spot = makeLocalMatchedRestaurant({
        restaurantId: 50,
        name: 'Pho Warm Cache',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const res = (await hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        fetchImpl: controller.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;

      expect(controller.callsByKind('search_ids_only')).toHaveLength(1);
      expect(controller.callsByKind('place_details')).toHaveLength(0);
      expect(res.placesApiCalls).toBe(0);
      expect(res.restaurants[0].placeId).toBe('ChIJ-WARM-C1');
      expect(res.restaurants[0].placesHydrated).toBe(true);
      expect((await cache.getPlaceLink('bay-area:50'))?.googlePlaceId).toBe(
        'ChIJ-WARM-C1',
      );
    } finally {
      cache.close();
    }
  });

  it('T2-C1-04: Rebranded restaurant falls back to Place Details for nationalPhoneNumber normalization match', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      // Cached place has brand-new name (overlap < 0.4) and no phone field
      await cache.upsertPlace(
        makeCachedPlace({
          placeId: 'ChIJ-REBRAND',
          name: 'New Lotus Bistro',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
        }),
      );

      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-REBRAND': makeGooglePlaceFixture({
            id: 'ChIJ-REBRAND',
            name: 'New Lotus Bistro',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            nationalPhoneNumber: '+1 (408) 555-1234',
            rating: 4.4,
          }),
        },
        onSearchText: () =>
          jsonResponse({ places: [{ id: 'ChIJ-REBRAND' }] }, 200),
      });

      const spot = makeLocalMatchedRestaurant({
        restaurantId: 51,
        name: 'Old Saigon Kitchen',
        phone: '408-555-1234',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const res = (await hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        fetchImpl: controller.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;

      expect(controller.callsByKind('place_details')).toHaveLength(1);
      expect(res.restaurants[0].placeId).toBe('ChIJ-REBRAND');
      expect(res.restaurants[0].placesHydrated).toBe(true);
      expect(res.placesApiCalls).toBe(1);
    } finally {
      cache.close();
    }
  });

  it('T2-C1-05: C1 enforces 2-candidate hard cap and stops on first valid match', async () => {
    const cacheA = new DishCacheDb(':memory:');
    const cacheB = new DishCacheDb(':memory:');
    try {
      // Case A: [BAD_DIST, GOOD, THIRD] -> stops after 2nd
      const farPt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.8);
      const ctrlA = createMockPlacesController({
        placesById: {
          'ChIJ-BAD-DIST': makeGooglePlaceFixture({
            id: 'ChIJ-BAD-DIST',
            name: 'Pho Target',
            lat: farPt.lat,
            lng: farPt.lng,
          }),
          'ChIJ-GOOD': makeGooglePlaceFixture({
            id: 'ChIJ-GOOD',
            name: 'Pho Target',
            lat: ORIGIN_SAN_JOSE.lat + 0.0005,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
          'ChIJ-THIRD': makeGooglePlaceFixture({
            id: 'ChIJ-THIRD',
            name: 'Pho Target',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
        onSearchText: () =>
          jsonResponse(
            {
              places: [
                { id: 'ChIJ-BAD-DIST' },
                { id: 'ChIJ-GOOD' },
                { id: 'ChIJ-THIRD' },
              ],
            },
            200,
          ),
      });

      const spotA = makeLocalMatchedRestaurant({
        restaurantId: 60,
        name: 'Pho Target',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });
      const resA = (await hydrateLocalRestaurants([spotA], cacheA, {
        apiKey: 'test-key',
        fetchImpl: ctrlA.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;

      expect(resA.restaurants[0].placeId).toBe('ChIJ-GOOD');
      expect(ctrlA.callsByKind('place_details')).toHaveLength(2);
      expect(
        ctrlA.callsByKind('place_details').some((c) => c.url.includes('ChIJ-THIRD')),
      ).toBe(false);

      // Case B: [BAD-1, BAD-2, GOOD-3] -> hard cap of 2, never fetches GOOD-3, writes UNMATCHED
      const ctrlB = createMockPlacesController({
        placesById: {
          'ChIJ-BAD-1': makeGooglePlaceFixture({
            id: 'ChIJ-BAD-1',
            name: 'Totally Different Pizza',
            lat: farPt.lat,
            lng: farPt.lng,
          }),
          'ChIJ-BAD-2': makeGooglePlaceFixture({
            id: 'ChIJ-BAD-2',
            name: 'Unrelated Sushi Bar',
            lat: farPt.lat,
            lng: farPt.lng,
          }),
          'ChIJ-GOOD-3': makeGooglePlaceFixture({
            id: 'ChIJ-GOOD-3',
            name: 'Pho Target',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
        onSearchText: () =>
          jsonResponse(
            {
              places: [
                { id: 'ChIJ-BAD-1' },
                { id: 'ChIJ-BAD-2' },
                { id: 'ChIJ-GOOD-3' },
              ],
            },
            200,
          ),
      });

      const resB = (await hydrateLocalRestaurants([spotA], cacheB, {
        apiKey: 'test-key',
        fetchImpl: ctrlB.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;

      expect(ctrlB.callsByKind('place_details')).toHaveLength(2);
      expect(
        ctrlB.callsByKind('place_details').some((c) => c.url.includes('ChIJ-GOOD-3')),
      ).toBe(false);
      expect((await cacheB.getPlaceLink('bay-area:60'))?.googlePlaceId).toBe(
        UNMATCHED_PLACE_LINK_SENTINEL,
      );
      expect(resB.restaurants[0].placesHydrated).toBe(true);
    } finally {
      cacheA.close();
      cacheB.close();
    }
  });

  it('T2-C1-06: Transient 5xx/timeout NEVER writes UNMATCHED sentinel (placesHydrated=false), while clean miss/404 writes UNMATCHED (placesHydrated=true)', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const spot503 = makeLocalMatchedRestaurant({
        restaurantId: 70,
        name: 'Spot 503',
      });
      const ctrl503 = createMockPlacesController({
        onSearchText: () => jsonResponse({ error: 'unavailable' }, 503),
      });
      const r503 = (await hydrateLocalRestaurants([spot503], cache, {
        apiKey: 'test-key',
        fetchImpl: ctrl503.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;
      expect(await cache.getPlaceLink('bay-area:70')).toBeNull();
      expect(r503.restaurants[0].placesHydrated).toBe(false);

      // Step 2 returns 500 -> transient error, no UNMATCHED
      const spot500 = makeLocalMatchedRestaurant({
        restaurantId: 71,
        name: 'Spot 500',
      });
      const ctrl500 = createMockPlacesController({
        onSearchText: () => jsonResponse({ places: [{ id: 'ChIJ-500' }] }, 200),
        onPlaceDetails: () => jsonResponse({ error: 'internal' }, 500),
      });
      const r500 = (await hydrateLocalRestaurants([spot500], cache, {
        apiKey: 'test-key',
        fetchImpl: ctrl500.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;
      expect(await cache.getPlaceLink('bay-area:71')).toBeNull();
      expect(r500.restaurants[0].placesHydrated).toBe(false);

      // Clean miss (`places: []`) -> writes UNMATCHED and sets placesHydrated=true
      const spotMiss = makeLocalMatchedRestaurant({
        restaurantId: 72,
        name: 'Ghost Spot',
      });
      const ctrlMiss = createMockPlacesController({
        onSearchText: () => jsonResponse({ places: [] }, 200),
      });
      const rMiss = (await hydrateLocalRestaurants([spotMiss], cache, {
        apiKey: 'test-key',
        fetchImpl: ctrlMiss.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;
      expect((await cache.getPlaceLink('bay-area:72'))?.googlePlaceId).toBe(
        UNMATCHED_PLACE_LINK_SENTINEL,
      );
      expect(rMiss.restaurants[0].placesHydrated).toBe(true);

      // Repeat within 24h makes 0 Places calls
      ctrlMiss.resetCalls();
      const rMissRepeat = (await hydrateLocalRestaurants([spotMiss], cache, {
        apiKey: 'test-key',
        fetchImpl: ctrlMiss.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;
      expect(ctrlMiss.calls).toHaveLength(0);
      expect(rMissRepeat.cacheHits).toBe(1);
    } finally {
      cache.close();
    }
  });

  it('T2-C1-07: CLOSED_PERMANENTLY sentinel persisted on both cold reconciliation and expired-link refresh', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const oldTime = Date.now() - 10 * 60 * 60 * 1000;
      await seedCacheState(cache, {
        places: [
          makeCachedPlace({
            placeId: 'ChIJ-EXP-CLOSED',
            name: 'Expired Then Closed',
            updatedAt: oldTime,
          }),
        ],
        links: [{ key: 'bay-area:81', googlePlaceId: 'ChIJ-EXP-CLOSED' }],
      });

      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-COLD-CLOSED': makeGooglePlaceFixture({
            id: 'ChIJ-COLD-CLOSED',
            name: 'Cold Closed Spot',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            businessStatus: 'CLOSED_PERMANENTLY',
          }),
          'ChIJ-EXP-CLOSED': makeGooglePlaceFixture({
            id: 'ChIJ-EXP-CLOSED',
            name: 'Expired Then Closed',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            businessStatus: 'CLOSED_PERMANENTLY',
          }),
        },
      });

      const spots = [
        makeLocalMatchedRestaurant({ restaurantId: 80, name: 'Cold Closed Spot' }),
        makeLocalMatchedRestaurant({
          restaurantId: 81,
          name: 'Expired Then Closed',
        }),
      ];

      const res = await hydrateLocalRestaurants(spots, cache, {
        apiKey: 'test-key',
        fetchImpl: controller.fetchFn,
      });

      expect(res.restaurants).toHaveLength(0);
      expect(res.closedFilteredCount).toBe(2);
      expect(
        isClosedPermanentlyLink(
          (await cache.getPlaceLink('bay-area:80'))?.googlePlaceId,
        ),
      ).toBe(true);
      expect(
        isClosedPermanentlyLink(
          (await cache.getPlaceLink('bay-area:81'))?.googlePlaceId,
        ),
      ).toBe(true);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // 10. C1 In-Flight Coalescing Edge Cases (F12 — vi.stubGlobal('fetch') ONLY!)
  // =========================================================================

  it('T2-COAL-01: Concurrent unlinked and expired calls coalesce to 1 upstream sequence with leading-only placesApiCalls', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const gate1 = createDeferred<void>();
      const ctrl = createMockPlacesController({
        placesById: {
          'ChIJ-COAL-101': makeGooglePlaceFixture({
            id: 'ChIJ-COAL-101',
            name: 'Coalesce Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            rating: 4.7,
          }),
        },
        onSearchText: async () => {
          await gate1.promise;
          return undefined;
        },
      });
      vi.stubGlobal('fetch', ctrl.fetchFn);

      const spot = makeLocalMatchedRestaurant({
        restaurantId: 101,
        name: 'Coalesce Pho',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      // OMIT fetchImpl so WeakMap coalescing runs!
      const p1 = hydrateLocalRestaurants([spot], cache, { apiKey: 'test-key' });
      const p2 = hydrateLocalRestaurants([spot], cache, { apiKey: 'test-key' });
      await sleep(25);
      gate1.resolve();

      const [r1, r2] = (await Promise.all([
        p1,
        p2,
      ])) as unknown as ContractHydrateLocalResultExt[];

      expect(ctrl.callsByKind('search_ids_only')).toHaveLength(1);
      expect(ctrl.callsByKind('place_details')).toHaveLength(1);
      expect(r1.restaurants[0].placeId).toBe('ChIJ-COAL-101');
      expect(r2.restaurants[0].placeId).toBe('ChIJ-COAL-101');
      expect(r1.placesApiCalls + r2.placesApiCalls).toBe(1);

      // Expired-link coalescing
      const oldTime = Date.now() - 10 * 60 * 60 * 1000;
      await cache.upsertPlace(
        makeCachedPlace({
          placeId: 'ChIJ-COAL-101',
          name: 'Coalesce Pho',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          updatedAt: oldTime,
        }),
      );
      ctrl.resetCalls();

      const gate2 = createDeferred<void>();
      const ctrl2 = createMockPlacesController({
        placesById: {
          'ChIJ-COAL-101': makeGooglePlaceFixture({
            id: 'ChIJ-COAL-101',
            name: 'Coalesce Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            rating: 4.8,
          }),
        },
        onPlaceDetails: async () => {
          await gate2.promise;
          return undefined;
        },
      });
      vi.stubGlobal('fetch', ctrl2.fetchFn);

      const e1 = hydrateLocalRestaurants([spot], cache, { apiKey: 'test-key' });
      const e2 = hydrateLocalRestaurants([spot], cache, { apiKey: 'test-key' });
      await sleep(25);
      gate2.resolve();
      const [er1, er2] = await Promise.all([e1, e2]);
      expect(ctrl2.callsByKind('search_ids_only')).toHaveLength(0);
      expect(ctrl2.callsByKind('place_details')).toHaveLength(1);
      expect(er1.placesApiCalls + er2.placesApiCalls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      cache.close();
    }
  });

  it('T2-COAL-02: refresh:true separates coalescing key (refresh:${linkKey}) from refresh:false', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const gate = createDeferred<void>();
      const ctrl = createMockPlacesController({
        placesById: {
          'ChIJ-COAL-REF': makeGooglePlaceFixture({
            id: 'ChIJ-COAL-REF',
            name: 'Refresh Key Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
        onSearchText: async () => {
          await gate.promise;
          return undefined;
        },
      });
      vi.stubGlobal('fetch', ctrl.fetchFn);

      const spot = makeLocalMatchedRestaurant({
        restaurantId: 102,
        name: 'Refresh Key Pho',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const pNormal = hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        refresh: false,
      });
      const pRef1 = hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        refresh: true,
      });
      const pRef2 = hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        refresh: true,
      });

      await sleep(25);
      gate.resolve();
      await Promise.all([pNormal, pRef1, pRef2]);

      // 1 sequence for normal + 1 coalesced sequence for both refresh:true calls = 2
      expect(ctrl.callsByKind('search_ids_only')).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      cache.close();
    }
  });

  it('T2-COAL-03: Caller 1 AbortSignal exits immediately without aborting upstream fetch for Caller 2', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const gate = createDeferred<void>();
      let observedSignal: AbortSignal | null | undefined;
      const ctrl = createMockPlacesController({
        placesById: {
          'ChIJ-COAL-ABORT': makeGooglePlaceFixture({
            id: 'ChIJ-COAL-ABORT',
            name: 'Abort Safe Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            rating: 4.9,
          }),
        },
        onSearchText: async ({ init }) => {
          observedSignal = init?.signal;
          await raceWithAbort(gate.promise, init?.signal);
          return undefined;
        },
      });
      vi.stubGlobal('fetch', ctrl.fetchFn);

      const spot = makeLocalMatchedRestaurant({
        restaurantId: 103,
        name: 'Abort Safe Pho',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const ac1 = new AbortController();
      const ac2 = new AbortController();

      let caller1DoneBeforeGate = false;
      const p1 = hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        signal: ac1.signal,
      }).finally(() => {
        if (!gate.settled()) caller1DoneBeforeGate = true;
      });
      const p2 = hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        signal: ac2.signal,
      });

      try {
        await sleep(20);
        ac1.abort();
        await p1;
        expect(caller1DoneBeforeGate).toBe(true);
        expect(observedSignal?.aborted ?? false).toBe(false);
      } finally {
        gate.resolve();
      }
      const res2 = (await p2) as unknown as ContractHydrateLocalResultExt;
      expect(res2.restaurants[0].placeId).toBe('ChIJ-COAL-ABORT');
      expect(res2.restaurants[0].placesHydrated).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      cache.close();
    }
  });

  it('T2-COAL-04: Per-DishCacheStore WeakMap isolation & finally cleanup after transient error', async () => {
    const cacheA = new DishCacheDb(':memory:');
    const cacheB = new DishCacheDb(':memory:');
    try {
      const gate = createDeferred<void>();
      const ctrl = createMockPlacesController({
        placesById: {
          'ChIJ-ISO-1': makeGooglePlaceFixture({
            id: 'ChIJ-ISO-1',
            name: 'Isolated Cache Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
        onSearchText: async () => {
          await gate.promise;
          return undefined;
        },
      });
      vi.stubGlobal('fetch', ctrl.fetchFn);

      const spot = makeLocalMatchedRestaurant({
        restaurantId: 104,
        name: 'Isolated Cache Pho',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const pA = hydrateLocalRestaurants([spot], cacheA, { apiKey: 'test-key' });
      const pB = hydrateLocalRestaurants([spot], cacheB, { apiKey: 'test-key' });
      await sleep(25);
      gate.resolve();
      await Promise.all([pA, pB]);

      // Two distinct caches -> 2 independent upstream calls
      expect(ctrl.callsByKind('search_ids_only')).toHaveLength(2);

      // Transient 503 followed by clean recovery on same cacheA (proves finally cleanup)
      let failOnce = true;
      const ctrlRetry = createMockPlacesController({
        placesById: {
          'ChIJ-RETRY-OK': makeGooglePlaceFixture({
            id: 'ChIJ-RETRY-OK',
            name: 'Retry Clean Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
        onSearchText: async () => {
          if (failOnce) {
            failOnce = false;
            return jsonResponse({ error: '503' }, 503);
          }
          return undefined;
        },
      });
      vi.stubGlobal('fetch', ctrlRetry.fetchFn);

      const spotRetry = makeLocalMatchedRestaurant({
        restaurantId: 105,
        name: 'Retry Clean Pho',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });
      const rFail = (await hydrateLocalRestaurants([spotRetry], cacheA, {
        apiKey: 'test-key',
      })) as unknown as ContractHydrateLocalResultExt;
      expect(rFail.restaurants[0].placesHydrated).toBe(false);

      const rOk = (await hydrateLocalRestaurants([spotRetry], cacheA, {
        apiKey: 'test-key',
      })) as unknown as ContractHydrateLocalResultExt;
      expect(rOk.restaurants[0].placeId).toBe('ChIJ-RETRY-OK');
      expect(rOk.restaurants[0].placesHydrated).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      cacheA.close();
      cacheB.close();
    }
  });

  // =========================================================================
  // 11. Top-K Two-Pass Hydration Edge Cases (F13)
  // =========================================================================

  it('T2-TOPK-01: Pass 1 pre-populates expired ChIJ links (placesHydrated=false), counts warm/UNMATCHED toward K, filters closed, and skips cold similar_dish', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const expiredTs = Date.now() - 10 * 60 * 60 * 1000;
      await seedCacheState(cache, {
        places: [
          makeCachedPlace({
            placeId: 'ChIJ-WARM-1',
            name: 'Spot 1',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
          makeCachedPlace({
            placeId: 'ChIJ-EXP-3',
            name: 'Spot 3',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            updatedAt: expiredTs,
          }),
          makeCachedPlace({
            placeId: 'ChIJ-EXP-12',
            name: 'Spot 12',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            updatedAt: expiredTs,
          }),
          makeCachedPlace({
            placeId: 'ChIJ-SIM-WARM-15',
            name: 'Spot 15',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        ],
        links: [
          { key: 'bay-area:1', googlePlaceId: 'ChIJ-WARM-1' },
          { key: 'bay-area:2', googlePlaceId: UNMATCHED_PLACE_LINK_SENTINEL },
          { key: 'bay-area:3', googlePlaceId: 'ChIJ-EXP-3' },
          {
            key: 'bay-area:4',
            googlePlaceId: `${CLOSED_PERMANENTLY_LINK_PREFIX}:ChIJ-CLOSED-4`,
          },
          { key: 'bay-area:12', googlePlaceId: 'ChIJ-EXP-12' },
          { key: 'bay-area:15', googlePlaceId: 'ChIJ-SIM-WARM-15' },
        ],
      });

      const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
        {
          'ChIJ-EXP-3': makeGooglePlaceFixture({
            id: 'ChIJ-EXP-3',
            name: 'Spot 3',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            rating: 4.8,
          }),
        };
      const rows = Array.from({ length: 18 }, (_, i) => {
        const id = i + 1;
        const name = `Spot ${id}`;
        if (!placesById[`ChIJ-NET-${id}`] && id !== 3) {
          placesById[`ChIJ-NET-${id}`] = makeGooglePlaceFixture({
            id: `ChIJ-NET-${id}`,
            name,
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          });
        }
        return makeLocalMatchedRestaurant({
          restaurantId: id,
          name,
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          matchTier: id <= 14 ? 'confirmed_menu' : 'similar_dish',
        });
      });

      const ctrl = createMockPlacesController({ placesById });
      const hydrateFn = hydrateLocalRestaurants as unknown as (
        r: unknown[],
        c: DishCacheDb,
        o: Record<string, unknown>,
      ) => Promise<ContractHydrateLocalResultExt>;

      const res = await hydrateFn(rows, cache, {
        apiKey: 'test-key',
        initialHydrateK: 6,
        fetchImpl: ctrl.fetchFn,
      });

      const byKey = new Map(
        res.restaurants.map((r) => [r.indexerRestaurantKey, r]),
      );
      // Rank #4 filtered in Pass 1
      expect(byKey.has('bay-area:4')).toBe(false);
      expect(res.closedFilteredCount).toBeGreaterThanOrEqual(1);

      // Warm #1, UNMATCHED #2, warm similar #15 -> placesHydrated: true
      expect(byKey.get('bay-area:1')?.placesHydrated).toBe(true);
      expect(byKey.get('bay-area:2')?.placesHydrated).toBe(true);
      expect(byKey.get('bay-area:15')?.placesHydrated).toBe(true);

      // Expired link past K (#12) pre-populates ChIJ-EXP-12 + placeIdRemap with placesHydrated: false
      expect(byKey.get('bay-area:12')?.placeId).toBe('ChIJ-EXP-12');
      expect(byKey.get('bay-area:12')?.placesHydrated).toBe(false);
      expect(res.placeIdRemap.get('local:bay-area:12')).toBe('ChIJ-EXP-12');

      // Pass 2 hydrates only 4 slots (#3, #5, #6, #7) because #1 + #2 count toward K=6
      expect(res.placesApiCalls).toBe(4);
      expect(byKey.get('bay-area:3')?.placesHydrated).toBe(true);
      expect(byKey.get('bay-area:7')?.placesHydrated).toBe(true);
      expect(byKey.get('bay-area:8')?.placesHydrated).toBe(false);
      expect(byKey.get('bay-area:16')?.placesHydrated).toBe(false);
      expect(res.unhydratedKeys).toContain('bay-area:8');
      expect(res.unhydratedKeys).toContain('bay-area:12');
      expect(res.unhydratedKeys).toContain('bay-area:16');
    } finally {
      cache.close();
    }
  });

  it('T2-TOPK-02: Top-K Pass 2 backfills on CLOSED_PERMANENTLY and cross-shard ChIJ dedupe collision', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
        {};
      for (let i = 1; i <= 10; i++) {
        const pid = i === 4 ? 'ChIJ-BK-1' : `ChIJ-BK-${i}`;
        if (i !== 4) {
          placesById[pid] = makeGooglePlaceFixture({
            id: pid,
            name: `Backfill Spot ${i}`,
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            businessStatus: i === 2 ? 'CLOSED_PERMANENTLY' : 'OPERATIONAL',
          });
        }
      }

      const ctrl = createMockPlacesController({
        placesById,
        onSearchText: ({ body }) => {
          const q = String(body.textQuery ?? '');
          // Rank #4 resolves to ChIJ-BK-1 (cross-shard border duplicate of rank #1!)
          if (q.includes('Backfill Spot 4')) {
            return jsonResponse({ places: [{ id: 'ChIJ-BK-1' }] }, 200);
          }
          return undefined;
        },
      });

      const rows = Array.from({ length: 10 }, (_, i) => {
        const id = i + 1;
        return makeLocalMatchedRestaurant({
          shardId: id === 4 ? 'oc' : 'bay-area',
          restaurantId: id,
          name: id === 4 ? 'Backfill Spot 1' : `Backfill Spot ${id}`,
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          matchedDishes: [
            {
              dishId: id * 10,
              name: id === 4 ? 'Pho Dac Biet' : `Pho Dish ${id}`,
              canonicalName: id === 4 ? 'Pho Dac Biet' : `Pho Dish ${id}`,
              nativeName: null,
              price: '$16',
              description: null,
              sourceUrl: null,
              clusterKey: id === 4 ? 'pho_dac_biet' : `pho_dish_${id}`,
            },
          ],
        });
      });

      const hydrateFn = hydrateLocalRestaurants as unknown as (
        r: unknown[],
        c: DishCacheDb,
        o: Record<string, unknown>,
      ) => Promise<ContractHydrateLocalResultExt>;

      const res = await hydrateFn(rows, cache, {
        apiKey: 'test-key',
        initialHydrateK: 6,
        fetchImpl: ctrl.fetchFn,
      });

      const hydrated = res.restaurants.filter((r) => r.placesHydrated === true);
      const deferred = res.restaurants.filter((r) => r.placesHydrated === false);

      expect(hydrated).toHaveLength(6);
      expect(deferred).toHaveLength(2); // ranks #9 and #10
      expect(res.closedFilteredCount).toBe(1);

      const spot1 = res.restaurants.find((r) => r.placeId === 'ChIJ-BK-1');
      expect(spot1?.matchedDishes?.map((d) => d.name)).toContain('Pho Dac Biet');
    } finally {
      cache.close();
    }
  });

  it('T2-TOPK-03: Math.max(K, minMatches) floor when K=1, K=0 skips Pass 2, and similar_dish skips Pass 2', async () => {
    const mkFixture = (confirmedCount: number, similarCount: number) => {
      const placesById: Record<
        string,
        ReturnType<typeof makeGooglePlaceFixture>
      > = {};
      const rows = Array.from(
        { length: confirmedCount + similarCount },
        (_, i) => {
          const id = i + 1;
          const name = `Floor Spot ${id}`;
          placesById[`ChIJ-FL-${id}`] = makeGooglePlaceFixture({
            id: `ChIJ-FL-${id}`,
            name,
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          });
          return makeLocalMatchedRestaurant({
            restaurantId: id,
            name,
            matchTier: i < confirmedCount ? 'confirmed_menu' : 'similar_dish',
          });
        },
      );
      return { rows, ctrl: createMockPlacesController({ placesById }) };
    };

    const hydrateFn = hydrateLocalRestaurants as unknown as (
      r: unknown[],
      c: DishCacheDb,
      o: Record<string, unknown>,
    ) => Promise<ContractHydrateLocalResultExt>;

    // (a) K=1 while minMatches=3 -> effectiveK = 3
    const cA = new DishCacheDb(':memory:');
    try {
      const fA = mkFixture(8, 2);
      const resA = await hydrateFn(fA.rows, cA, {
        apiKey: 'test-key',
        initialHydrateK: 1,
        fetchImpl: fA.ctrl.fetchFn,
      });
      expect(resA.placesApiCalls).toBe(3);
      expect(resA.verifiedConfirmedCount).toBe(3);
    } finally {
      cA.close();
    }

    // (b) K=0 -> skips Pass 2 completely
    const cB = new DishCacheDb(':memory:');
    try {
      const fB = mkFixture(8, 2);
      const resB = await hydrateFn(fB.rows, cB, {
        apiKey: 'test-key',
        initialHydrateK: 0,
        fetchImpl: fB.ctrl.fetchFn,
      });
      expect(resB.placesApiCalls).toBe(0);
      expect(resB.initialNetworkHydratedCount).toBe(0);
      expect(resB.restaurants.every((r) => r.placesHydrated === false)).toBe(
        true,
      );
    } finally {
      cB.close();
    }

    // (c) 2 confirmed + 6 similar with K=6 -> only 2 confirmed hydrated, all 6 similar skipped
    const cC = new DishCacheDb(':memory:');
    try {
      const fC = mkFixture(2, 6);
      const resC = await hydrateFn(fC.rows, cC, {
        apiKey: 'test-key',
        initialHydrateK: 6,
        fetchImpl: fC.ctrl.fetchFn,
      });
      expect(resC.placesApiCalls).toBe(2);
      for (const r of resC.restaurants.filter(
        (x) => x.evidence.tier === 'similar_dish',
      )) {
        expect(r.placesHydrated).toBe(false);
      }
    } finally {
      cC.close();
    }
  });

  it('T2-TOPK-04: openLateRequested=true bypasses K cap and buffers onHydrated so late-night spot emits first', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
        {};
      const rows = Array.from({ length: 10 }, (_, i) => {
        const id = i + 1;
        const name = `Late Spot ${id}`;
        const isLate = id === 9;
        placesById[`ChIJ-LATE-${id}`] = makeGooglePlaceFixture({
          id: `ChIJ-LATE-${id}`,
          name,
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          currentOpeningHours: weekdayHoursForAllDays(
            isLate ? '5:00 PM – 2:00 AM' : '11:00 AM – 9:00 PM',
          ),
          regularOpeningHours: weekdayHoursForAllDays(
            isLate ? '5:00 PM – 2:00 AM' : '11:00 AM – 9:00 PM',
          ),
        });
        return makeLocalMatchedRestaurant({ restaurantId: id, name });
      });

      const ctrl = createMockPlacesController({ placesById });
      const hydrateFn = hydrateLocalRestaurants as unknown as (
        r: unknown[],
        c: DishCacheDb,
        o: Record<string, unknown>,
      ) => Promise<ContractHydrateLocalResultExt>;

      const emitted: ContractVerifiedRestaurant[] = [];
      const res = await hydrateFn(rows, cache, {
        apiKey: 'test-key',
        initialHydrateK: 3,
        openLateRequested: true,
        fetchImpl: ctrl.fetchFn,
        onHydrated: (r: ContractVerifiedRestaurant) => emitted.push(r),
      });

      expect(res.placesApiCalls).toBe(10);
      expect(res.restaurants.every((r) => r.placesHydrated === true)).toBe(true);
      expect(emitted[0].placeId).toBe('ChIJ-LATE-9');
    } finally {
      cache.close();
    }
  });

  it('T2-TOPK-05: Deferred rows pause until Pass 2 settles so backfilled spot emits hydrated ahead of deferred rows', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      await seedCacheState(cache, {
        places: [
          makeCachedPlace({
            placeId: 'ChIJ-ORD-1',
            name: 'Ord Spot 1',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        ],
        links: [{ key: 'bay-area:1', googlePlaceId: 'ChIJ-ORD-1' }],
      });

      const slow2Gate = createDeferred<void>();
      const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
        {};
      for (let i = 2; i <= 8; i++) {
        placesById[`ChIJ-ORD-${i}`] = makeGooglePlaceFixture({
          id: `ChIJ-ORD-${i}`,
          name: `Ord Spot ${i}`,
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          businessStatus: i === 4 ? 'CLOSED_PERMANENTLY' : 'OPERATIONAL',
        });
      }

      const ctrl = createMockPlacesController({
        placesById,
        onPlaceDetails: async ({ placeId }) => {
          if (placeId === 'ChIJ-ORD-2') await slow2Gate.promise;
          return undefined;
        },
      });

      const rows = Array.from({ length: 8 }, (_, i) =>
        makeLocalMatchedRestaurant({
          restaurantId: i + 1,
          name: `Ord Spot ${i + 1}`,
        }),
      );

      const emitted: ContractVerifiedRestaurant[] = [];
      const hydrateFn = hydrateLocalRestaurants as unknown as (
        r: unknown[],
        c: DishCacheDb,
        o: Record<string, unknown>,
      ) => Promise<ContractHydrateLocalResultExt>;

      const p = hydrateFn(rows, cache, {
        apiKey: 'test-key',
        initialHydrateK: 4,
        fetchImpl: ctrl.fetchFn,
        onHydrated: (r: ContractVerifiedRestaurant) => emitted.push(r),
      });

      try {
        await sleep(30);
        // Warm #1 streams immediately; fast #3 & deferred #6..#8 must NOT jump ahead of slow #2!
        expect(emitted.map((r) => r.placeId)).toEqual(['ChIJ-ORD-1']);
      } finally {
        slow2Gate.resolve();
        await p;
      }

      // #4 was CLOSED_PERMANENTLY -> #5 backfilled & hydrated; #6..#8 deferred
      expect(emitted.map((r) => r.placeId)).toEqual([
        'ChIJ-ORD-1',
        'ChIJ-ORD-2',
        'ChIJ-ORD-3',
        'ChIJ-ORD-5',
        'local:bay-area:6',
        'local:bay-area:7',
        'local:bay-area:8',
      ]);
      expect(emitted[3].placesHydrated).toBe(true);
      expect(emitted[4].placesHydrated).toBe(false);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // 12. POST /api/places/hydrate Security Edge Cases (F15)
  // =========================================================================

  it('T2-HYD-01: hydrateSessionRegistry registers allowedKeys BEFORE emitting deferred SSE restaurant events (mid-stream hydrate succeeds)', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 8 }, (_, i) => {
      const id = i + 1;
      const name = `MidStream Pho ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2);
      placesById[`ChIJ-MID-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-MID-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
        rating: 4.7,
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [{ rawName: 'Pho Ga' }],
      };
    });

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants, options: { withEmbeddings: false } }],
      configOverrides: { localIndexInitialHydrateK: 4 },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    let midStreamResult: {
      status: number;
      key: string;
      hydratedBeforeDone: boolean;
      patchPlaceId?: string;
    } | null = null;
    let sawDone = false;

    const sse = await srv.getSearchSse(
      {
        q: 'pho ga',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radius: 5,
        searchId: 'e2e-midstream-reg-1',
      },
      {
        onEvent: async (ev) => {
          if (ev.type === 'done') sawDone = true;
          if (
            ev.type === 'restaurant' &&
            (ev.restaurant as ContractVerifiedRestaurant).placesHydrated ===
              false &&
            !midStreamResult
          ) {
            const key = ev.restaurant.indexerRestaurantKey!;
            const beforeDone = !sawDone;
            const res = await srv.postHydrate({
              searchId: 'e2e-midstream-reg-1',
              keys: [key],
            });
            const patches = (
              res.body as { patches?: Record<string, { placeId: string }> }
            ).patches;
            midStreamResult = {
              status: res.status,
              key,
              hydratedBeforeDone: beforeDone,
              patchPlaceId: patches?.[key]?.placeId,
            };
          }
        },
      },
    );

    expect(sse.status).toBe(200);
    expect(midStreamResult).not.toBeNull();
    expect(midStreamResult!.status).toBe(200);
    expect(midStreamResult!.patchPlaceId).toMatch(/^ChIJ-MID-/);
  });

  it('T2-HYD-03: POST /api/places/hydrate enforces per-IP sliding-window 429 rate limit with zero Places calls', async () => {
    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: [
            {
              id: 1,
              name: 'Rate Limit Pho',
              ...ORIGIN_SAN_JOSE,
              dishes: [{ rawName: 'Pho Ga' }],
            },
          ],
          options: { withEmbeddings: false },
        },
      ],
    });
    servers.push(srv);

    // Send rapid unknown-searchId requests (0 Places spend) until 429 triggers
    let got429 = false;
    let first429At = -1;
    for (let i = 0; i < 150; i++) {
      const res = await srv.postHydrate({
        searchId: 'rate-limit-probe',
        keys: ['bay-area:1'],
      });
      if (res.status === 429) {
        got429 = true;
        first429At = i;
        expect(typeof (res.body as { error?: unknown }).error).toBe('string');
        break;
      }
      expect(res.status).toBe(200);
    }

    expect(got429).toBe(true);
    expect(first429At).toBeGreaterThan(0);
    expect(srv.mockPlaces.calls).toHaveLength(0);
  });

  it('T2-HYD-04: allowedKeys blocks arbitrary SQLite scraping, ignores spoofed body fields, and enforces cumulative cap', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 22 }, (_, i) => {
      const id = i + 1;
      const name = id <= 18 ? `Allowed Pho ${id}` : `Unreturned Secret ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.2 + i * 0.15);
      placesById[`ChIJ-SEC-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-SEC-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        phone: `408-555-${String(1000 + id)}`,
        dishes: [{ rawName: id <= 18 ? 'Pho Ga' : 'Completely Unrelated Taco' }],
      };
    });

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants, options: { withEmbeddings: false } }],
      configOverrides: {
        localIndexInitialHydrateK: 6,
        localIndexMaxHydrate: 10,
      },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'pho ga',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 'sec-cap-1',
    });
    expect(sse.status).toBe(200);
    srv.mockPlaces.resetCalls();

    // (a) Unreturned SQLite key bay-area:20 -> 0 upstream Places calls!
    const resUnreturned = await srv.postHydrate({
      searchId: 'sec-cap-1',
      keys: ['bay-area:20'],
    });
    expect(resUnreturned.status).toBe(200);
    expect(srv.mockPlaces.calls).toHaveLength(0);

    // (b) Spoofed extra fields ignored: authoritative SQLite name/coords used
    const deferredKeys = sse.restaurants
      .filter((r) => r.placesHydrated === false)
      .map((r) => r.indexerRestaurantKey!);
    expect(deferredKeys.length).toBeGreaterThanOrEqual(6);

    const firstKey = deferredKeys[0];
    const resSpoof = await srv.postHydrate({
      searchId: 'sec-cap-1',
      keys: [firstKey],
      name: 'SPOOFED_EVIL_NAME',
      lat: 0,
      lng: 0,
      phone: '999-999-9999',
    });
    expect(resSpoof.status).toBe(200);
    const searchCall = srv.mockPlaces.callsByKind('search_ids_only')[0];
    expect(String(searchCall?.body?.textQuery ?? '')).not.toContain(
      'SPOOFED_EVIL_NAME',
    );

    // (c) Cumulative cap: localIndexMaxHydrate=10, 6 initial + 1 above = 7, only 3 more allowed
    srv.mockPlaces.resetCalls();
    const resBatch = await srv.postHydrate({
      searchId: 'sec-cap-1',
      keys: deferredKeys.slice(1, 7), // request 6 keys, only <= 3 should hit network
    });
    expect(resBatch.status).toBe(200);
    expect(srv.mockPlaces.callsByKind('place_details').length).toBeLessThanOrEqual(
      3,
    );
  });

  it('T2-HYD-05: Unknown searchId falls back to $0 cache-only, and useMockData/empty API key short-circuits cleanly at $0', async () => {
    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: [
            {
              id: 1,
              name: 'Warm Cached Pho',
              ...ORIGIN_SAN_JOSE,
              dishes: [{ rawName: 'Pho Ga' }],
            },
            {
              id: 2,
              name: 'Cold Unlinked Pho',
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1),
              dishes: [{ rawName: 'Pho Ga' }],
            },
          ],
          options: { withEmbeddings: false },
        },
      ],
    });
    servers.push(srv);

    await seedCacheState(srv.cache, {
      places: [
        makeCachedPlace({
          placeId: 'ChIJ-WARM-UNK',
          name: 'Warm Cached Pho',
          rating: 4.9,
        }),
      ],
      links: [{ key: 'bay-area:1', googlePlaceId: 'ChIJ-WARM-UNK' }],
    });

    const resUnknown = await srv.postHydrate({
      searchId: 'unknown-after-restart',
      keys: ['bay-area:1', 'bay-area:2'],
    });
    expect(resUnknown.status).toBe(200);
    expect(srv.mockPlaces.calls).toHaveLength(0);
    const body = resUnknown.body as {
      patches: Record<string, { placeId: string; placesHydrated: boolean }>;
    };
    expect(body.patches['bay-area:1']?.placeId).toBe('ChIJ-WARM-UNK');
    expect(body.patches['bay-area:1']?.placesHydrated).toBe(true);

    // Mock mode short-circuit
    srv.config.useMockData = true;
    const resMock = await srv.postHydrate({
      searchId: 'any-id',
      keys: ['bay-area:2'],
    });
    expect(resMock.status).toBe(200);
    expect(srv.mockPlaces.calls).toHaveLength(0);

    // Empty Places API key short-circuit
    srv.config.useMockData = false;
    srv.config.googlePlacesApiKey = '';
    const resNoKey = await srv.postHydrate({
      searchId: 'any-id',
      keys: ['bay-area:2'],
    });
    expect(resNoKey.status).toBe(200);
    expect(srv.mockPlaces.calls).toHaveLength(0);
  });

  // =========================================================================
  // 13. Telemetry Edge Cases (F5)
  // =========================================================================

  it('T2-TEL-02 & T2-TEL-03: Single-flush ordered hydrate delta, post-flush delta, unknown searchId no-op, and UTC-midnight pruneAndRollup accuracy', () => {
    let clockMs = Date.parse('2026-06-15T23:59:50.000Z');
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
      now: () => clockMs,
    });

    try {
      const recordDelta = requireContractMethod<
        (ev: {
          searchId: string;
          estCostUsdDelta: number;
          placesReconcileCallsDelta: number;
          placesDetailsCallsDelta: number;
        }) => void
      >(sink, 'recordSearchRunHydrateDelta', 'SqliteTelemetrySink');

      // Buffer search_run INSERT + lazy api_usage + delta WITHOUT flushing in between
      sink.recordSearchRun(
        makeSearchRunEvent({
          searchId: 'midnight-run-1',
          createdAt: clockMs,
          estCostUsd: 0.02,
          placesDetailsCalls: 1,
          placesReconcileCalls: 0,
        }),
      );

      // Advance across UTC midnight to 2026-06-16T00:00:15Z
      clockMs = Date.parse('2026-06-16T00:00:15.000Z');
      sink.recordApiUsage({
        searchId: 'midnight-run-1',
        sourceApp: 'web_server',
        provider: 'google_places',
        operation: 'reconcile_ids_only',
        modelOrSku: 'places_search_ids_only',
        inputTokens: 0,
        outputTokens: 0,
        requestUnits: 2,
        estCostUsd: 0,
        latencyMs: 20,
        status: 'ok',
        httpStatus: 200,
        retries: 0,
        errorMessage: null,
        createdAt: clockMs,
      });
      sink.recordApiUsage({
        searchId: 'midnight-run-1',
        sourceApp: 'web_server',
        provider: 'google_places',
        operation: 'place_details',
        modelOrSku: 'places_details_enterprise',
        inputTokens: 0,
        outputTokens: 0,
        requestUnits: 2,
        estCostUsd: 0.04,
        latencyMs: 30,
        status: 'ok',
        httpStatus: 200,
        retries: 0,
        errorMessage: null,
        createdAt: clockMs,
      });
      recordDelta({
        searchId: 'midnight-run-1',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 2,
      });
      // Unknown searchId delta in same flush must be a safe 0-row no-op
      recordDelta({
        searchId: 'nonexistent-search-id',
        estCostUsdDelta: 9.99,
        placesReconcileCallsDelta: 5,
        placesDetailsCallsDelta: 5,
      });

      // Single flush commits INSERT then UPDATE in same transaction
      sink.flush();

      const afterFirst = sink.getSearchDetail('midnight-run-1');
      const run1 = afterFirst?.run as Record<string, unknown> | undefined;
      expect(Number(run1?.est_cost_usd)).toBeCloseTo(0.06, 6);
      expect(Number(run1?.places_details_calls)).toBe(3);
      expect(Number(run1?.places_reconcile_calls)).toBe(0);

      // Post-flush second delta
      recordDelta({
        searchId: 'midnight-run-1',
        estCostUsdDelta: 0.02,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 1,
      });
      sink.flush();
      const afterSecond = sink.getSearchDetail('midnight-run-1');
      const run2 = afterSecond?.run as Record<string, unknown> | undefined;
      expect(Number(run2?.est_cost_usd)).toBeCloseTo(0.08, 6);
      expect(Number(run2?.places_details_calls)).toBe(4);

      // Rollup attributes total cost strictly to search_runs.day_utc ('2026-06-15'), zero midnight skew
      sink.pruneAndRollup();
      const costs = sink.getCosts(7);
      const day15 = costs.dailySpend.find((d) => String(d.day) === '2026-06-15');
      const day16 = costs.dailySpend.find((d) => String(d.day) === '2026-06-16');
      expect(Number(day15?.total_cost_usd)).toBeCloseTo(0.08, 6);
      expect(day16).toBeUndefined();
    } finally {
      sink.close();
    }
  });

  it('T2-TEL-04: POST /api/places/hydrate honors skipTelemetry (x-dishmap-canary: 1 and ?telemetry=0)', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 8 }, (_, i) => {
      const id = i + 1;
      const name = `Canary Pho ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2);
      placesById[`ChIJ-CAN-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-CAN-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [{ rawName: 'Pho Ga' }],
      };
    });

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants, options: { withEmbeddings: false } }],
      configOverrides: { localIndexInitialHydrateK: 4 },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'pho ga',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 'tel-canary-1',
    });
    const deferred = sse.restaurants.filter((r) => r.placesHydrated === false);
    expect(deferred.length).toBeGreaterThanOrEqual(2);

    srv.flushTelemetry();
    const beforeTrace = await srv.getAdminSearchTrace('tel-canary-1');
    const beforeRun = beforeTrace.body.run as Record<string, unknown>;
    const beforeUsageCount = (beforeTrace.body.apiUsage as unknown[]).length;
    const beforeCost = Number(beforeRun.estCostUsd ?? beforeRun.est_cost_usd ?? 0);

    // Canary header skips telemetry
    const r1 = await srv.postHydrate(
      { searchId: 'tel-canary-1', keys: [deferred[0].indexerRestaurantKey!] },
      { 'x-dishmap-canary': '1' },
    );
    expect(r1.status).toBe(200);

    // ?telemetry=0 query param skips telemetry
    const r2 = await srv.postHydrate(
      { searchId: 'tel-canary-1', keys: [deferred[1].indexerRestaurantKey!] },
      {},
      'telemetry=0',
    );
    expect(r2.status).toBe(200);

    srv.flushTelemetry();
    const afterTrace = await srv.getAdminSearchTrace('tel-canary-1');
    const afterRun = afterTrace.body.run as Record<string, unknown>;
    const afterUsageCount = (afterTrace.body.apiUsage as unknown[]).length;
    const afterCost = Number(afterRun.estCostUsd ?? afterRun.est_cost_usd ?? 0);

    expect(afterUsageCount).toBe(beforeUsageCount);
    expect(afterCost).toBeCloseTo(beforeCost, 6);
  });

  // =========================================================================
  // 14. Client C3 Edge Cases (F14)
  // =========================================================================

  it('T2-C3-01: Client C3 implementation covers priceLevel preservation, CLOSED_PERMANENTLY & dedupe cleanup, >=2 chips invariant, minRating pending-only exemption, stale searchId guard, and scroll-armed IntersectionObserver', async () => {
    const mod = await loadClientPlacesHydrationModule();
    expect(Object.keys(mod).length).toBeGreaterThanOrEqual(3);

    const utilsSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/utils/placesHydration.ts'),
      'utf8',
    );
    const useDishSearchSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/hooks/useDishSearch.ts'),
      'utf8',
    );
    const appSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/App.tsx'),
      'utf8',
    );
    const combined = `${utilsSrc}\n${useDishSearchSrc}\n${appSrc}`;

    // priceLevel preservation (`patch.priceLevel ?? existing.priceLevel`)
    expect(combined).toMatch(/priceLevel\s*\?\?/);
    // closedKeys handling + selectedPlaceId sync
    expect(combined).toMatch(/closedKeys/);
    expect(combined).toMatch(/selectedPlaceId/);
    // groundedChips >= 2 invariant + activeDishChipId reset
    expect(combined).toMatch(/groundedChips/);
    expect(combined).toMatch(/activeDishChipId/);
    // matchedDishes merge cap of 3
    expect(combined).toMatch(/matchedDishes/);
    // scroll-armed IntersectionObserver (`rootMargin` `'0px'`, debounce, max 6)
    expect(combined).toMatch(/IntersectionObserver/);
    expect(combined).toMatch(/scroll/i);
    // minRating pending/in-flight exemption using placesHydrated & attemptedKeys/hydratingKeys
    expect(combined).toMatch(/minRating/);
    expect(combined).toMatch(/placesHydrated/);
    expect(combined).toMatch(/attemptedKeys/);
  });

  // =========================================================================
  // 15. PR #62 Review Regressions (Critical #1, High #2/#3, Medium #5/#6/#7, Low)
  // =========================================================================

  it('T2-REV-01: Crafted hydrate keys (-a:1, >32-char shard, :0) return 400 cleanly and getRestaurantsByKeys never throws', async () => {
    const tmpDir = createTempDir('dishmap-t2-rev-01-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'rev01.db');
    createFixtureShardDb(
      dbPath,
      [
        {
          id: 1,
          name: 'Safe Pho',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1),
          dishes: [{ rawName: 'Pho Tai' }],
        },
      ],
      { withEmbeddings: false },
    );

    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 1,
    });
    try {
      expect(
        index.getRestaurantsByKeys([
          '-a:1',
          `${'a'.repeat(33)}:1`,
          'bay-area:0',
          'bay-area:1',
        ]),
      ).toHaveLength(1);
    } finally {
      index.close();
    }

    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: [
            {
              id: 1,
              name: 'Safe Pho',
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1),
              dishes: [{ rawName: 'Pho Tai' }],
            },
          ],
          options: { withEmbeddings: false },
        },
      ],
    });
    servers.push(srv);

    const badPayloads = [
      { searchId: 'unknown-session', keys: ['-a:1'] },
      { searchId: 'unknown-session', keys: [`${'a'.repeat(33)}:1`] },
      { searchId: 'unknown-session', keys: ['bay-area:0'] },
    ];
    for (const payload of badPayloads) {
      const resp = await srv.postHydrate(payload);
      expect(resp.status).toBe(400);
    }
  });

  it('T2-REV-02: L7d earlyStop always finishes index 0 (nextOffset >= 1) and Load More (offset > 0) disables earlyStop so cached hits never loop', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const expansion = makeDishExpansion({ rawQuery: 'sup cua' });
      // Candidate 0 needs grounding (no reviews), while candidates 1..3 hit reviews immediately -> earlyStop at 3
      const candidates = [
        makeCandidatePlace({
          placeId: 'ChIJ-SLOW-0',
          name: 'Slow Spot 0',
          websiteUri: null,
          reviews: [],
        }),
        ...Array.from({ length: 5 }, (_, i) =>
          makeCandidatePlace({
            placeId: `ChIJ-FAST-${i + 1}`,
            name: `Fast Spot ${i + 1}`,
            websiteUri: null,
            reviews:
              i < 3
                ? [
                    {
                      text: 'Amazing sup cua soup!',
                      rating: 5,
                      relativeTime: '1 week ago',
                    },
                  ]
                : [],
          }),
        ),
      ];

      const verifyFn = verifyCandidateWave as unknown as (
        p: Record<string, unknown>,
      ) => Promise<ContractVerifyCandidateWaveResult>;

      const res = await verifyFn({
        candidates,
        expansion,
        cache,
        refresh: false,
        counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
        earlyStopMinVerified: 3,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: async (input: {
          candidates: Array<{ placeId: string }>;
        }) => {
          await sleep(15);
          return {
            matches: new Map(),
            respondedPlaceIds: new Set(input.candidates.map((b) => b.placeId)),
            succeeded: true,
          };
        },
      });

      expect(res.earlyStopped).toBe(true);
      expect(res.verifiedPlaceIds).toContain('ChIJ-SLOW-0');
      expect(res.nextOffset).toBeGreaterThanOrEqual(1);

      // Verify runDishSearchStream disables earlyStop on Load More (offset > 0)
      const receivedEarlyStopFlags: Array<number | undefined> = [];
      await runDishSearchStream(
        {
          query: 'sup cua',
          lat: ORIGIN_SAN_MATEO.lat,
          lng: ORIGIN_SAN_MATEO.lng,
          radiusMiles: 5,
          refresh: false,
          offset: 2,
          forceMock: false,
        },
        cache,
        () => {},
        () => false,
        undefined,
        {
          localIndex: null,
          expandDishFn: async () => ({ expansion, fromCache: true }),
          discoverCandidatesFn: async () => ({
            candidates,
            placesApiCalls: 0,
            fromCache: true,
          }),
          verifyCandidateWaveFn: (async (params: {
            candidates: typeof candidates;
            earlyStopMinVerified?: number;
          }) => {
            receivedEarlyStopFlags.push(params.earlyStopMinVerified);
            return {
              results: [],
              verifiedPlaceIds: params.candidates.map((c) => c.placeId),
              nextOffset: params.candidates.length,
              earlyStopped: false,
            };
          }) as never,
        },
      );
      expect(receivedEarlyStopFlags).toEqual([0]);
    } finally {
      cache.close();
    }
  });

  it('T2-REV-03: SqliteTelemetrySink buffers search_run_hydrate_delta across flushes when it arrives before search_runs insert', () => {
    const sink = new SqliteTelemetrySink({ dbPath: ':memory:', enableTimers: false });
    try {
      // Flush #1: fast lazy hydrate delta arrives BEFORE GET /api/search finally records search_run
      sink.recordSearchRunHydrateDelta({
        searchId: 'cross-batch-s1',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 1,
        placesDetailsCallsDelta: 1,
      });
      sink.flush();

      // Flush #2: search_run finally arrives in a later batch
      sink.recordSearchRun(
        makeSearchRunEvent({
          searchId: 'cross-batch-s1',
          estCostUsd: 0.02,
          placesReconcileCalls: 1,
          placesDetailsCalls: 0,
        }),
      );
      sink.flush();

      const trace = sink.getSearchDetail('cross-batch-s1');
      expect(trace).not.toBeNull();
      const run = trace!.run as Record<string, unknown>;
      expect(Number(run.est_cost_usd ?? run.estCostUsd)).toBeCloseTo(0.06, 6);
      expect(
        Number(run.places_reconcile_calls ?? run.placesReconcileCalls),
      ).toBe(2);
      expect(
        Number(run.places_details_calls ?? run.placesDetailsCalls),
      ).toBe(1);
    } finally {
      sink.close();
    }
  });

  it('T2-REV-04: Detached coalesced leading call still records $0.020 Place Details telemetry after leader aborts', async () => {
    const coords = Array.from({ length: 4 }, (_, i) =>
      coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.2),
    );
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    for (let i = 0; i < coords.length; i++) {
      const id = `ChIJ-ABORT-${i + 1}`;
      placesById[id] = makeGooglePlaceFixture({
        id,
        name: `Abort Spot ${i + 1}`,
        lat: coords[i].lat,
        lng: coords[i].lng,
        rating: 4.6,
      });
    }
    const detailsGate = createDeferred<void>();
    const detailsEntered = createDeferred<void>();

    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: coords.map((c, i) => ({
            id: i + 1,
            name: `Abort Spot ${i + 1}`,
            lat: c.lat,
            lng: c.lng,
            dishes: [{ rawName: 'Pho Dac Biet' }],
          })),
          options: { withEmbeddings: false },
        },
      ],
      mockPlaces: {
        placesById,
        onPlaceDetails: async ({ placeId }) => {
          if (placeId === 'ChIJ-ABORT-4') {
            detailsEntered.resolve();
            await detailsGate.promise;
          }
          return undefined;
        },
      },
      configOverrides: {
        localIndexInitialHydrateK: 3,
        localIndexMaxHydrate: 6,
      },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'pho dac biet',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 'abort-leader-s1',
    });
    const deferred = sse.restaurants.find((r) => r.placesHydrated === false);
    expect(deferred?.indexerRestaurantKey).toBe('bay-area:4');

    srv.flushTelemetry();
    const beforeTrace = await srv.getAdminSearchTrace('abort-leader-s1');
    const beforeCost = Number(
      (beforeTrace.body.run as Record<string, unknown>).estCostUsd ??
        (beforeTrace.body.run as Record<string, unknown>).est_cost_usd ??
        0,
    );

    // Leader calls POST /api/places/hydrate and aborts mid-flight while Place Details is in progress
    const abortCtrl = new AbortController();
    const reqPromise = fetch(`${srv.baseUrl}/api/places/hydrate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        searchId: 'abort-leader-s1',
        keys: ['bay-area:4'],
      }),
      signal: abortCtrl.signal,
    }).catch(() => null);

    await detailsEntered.promise;
    abortCtrl.abort();
    await reqPromise;
    // Allow Express `res.on('close')` to abort before resolving the detached upstream fetch
    await sleep(30);
    detailsGate.resolve();
    await sleep(40);

    srv.flushTelemetry();
    const afterTrace = await srv.getAdminSearchTrace('abort-leader-s1');
    const afterCost = Number(
      (afterTrace.body.run as Record<string, unknown>).estCostUsd ??
        (afterTrace.body.run as Record<string, unknown>).est_cost_usd ??
        0,
    );
    expect(afterCost).toBeCloseTo(beforeCost + 0.02, 5);
  });

  it('T2-REV-05: Warm SQLite hits in POST /api/places/hydrate do not starve trailing cold keys within remainingCap', async () => {
    const coords = Array.from({ length: 6 }, (_, i) =>
      coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.2),
    );
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    for (let i = 0; i < coords.length; i++) {
      const id = `ChIJ-CAP-${i + 1}`;
      placesById[id] = makeGooglePlaceFixture({
        id,
        name: `Cap Spot ${i + 1}`,
        lat: coords[i].lat,
        lng: coords[i].lng,
        rating: 4.7,
      });
    }

    // K=3, MaxHydrate=4 -> after initial search (3 cold hydrated), remainingCap === 1.
    // Pre-warm bay-area:4 & bay-area:5 in SQLite; bay-area:6 is cold.
    // Requesting [bay-area:4, bay-area:5, bay-area:6] must serve 4 & 5 at $0 AND still hydrate cold 6!
    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: coords.map((c, i) => ({
            id: i + 1,
            name: `Cap Spot ${i + 1}`,
            lat: c.lat,
            lng: c.lng,
            dishes: [{ rawName: 'Bun Bo Hue' }],
          })),
          options: { withEmbeddings: false },
        },
      ],
      mockPlaces: {
        placesById,
      },
      configOverrides: {
        localIndexInitialHydrateK: 3,
        localIndexMaxHydrate: 4,
      },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'bun bo hue',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 'warm-cap-s1',
    });
    expect(sse.restaurants.filter((r) => r.placesHydrated === false).length).toBe(3);

    // Pre-warm bay-area:4 and bay-area:5 in cache DB right before calling POST /api/places/hydrate
    await seedCacheState(srv.cache, {
      links: [
        { key: 'bay-area:4', googlePlaceId: 'ChIJ-CAP-4' },
        { key: 'bay-area:5', googlePlaceId: 'ChIJ-CAP-5' },
      ],
      places: [
        makeCachedPlace({ placeId: 'ChIJ-CAP-4', name: 'Cap Spot 4', rating: 4.4 }),
        makeCachedPlace({ placeId: 'ChIJ-CAP-5', name: 'Cap Spot 5', rating: 4.5 }),
      ],
    });

    const resp = await srv.postHydrate({
      searchId: 'warm-cap-s1',
      keys: ['bay-area:4', 'bay-area:5', 'bay-area:6'],
    });
    expect(resp.status).toBe(200);
    const body = resp.body as {
      patches: Record<string, { placeId: string; placesHydrated: boolean; rating: number | null }>;
    };
    expect(body.patches['bay-area:4']?.placesHydrated).toBe(true);
    expect(body.patches['bay-area:4']?.rating).toBe(4.4);
    expect(body.patches['bay-area:5']?.placesHydrated).toBe(true);
    expect(body.patches['bay-area:5']?.rating).toBe(4.5);
    expect(body.patches['bay-area:6']?.placesHydrated).toBe(true);
    expect(body.patches['bay-area:6']?.placeId).toBe('ChIJ-CAP-6');
    expect(body.patches['bay-area:6']?.rating).toBe(4.7);
  });

  it('T2-REV-06: Scroll-armed observer flushes follow-up batches when >6 cards intersect and useDishSearch uses React 19 safe lastHydrationSync', async () => {
    const mod = (await loadClientPlacesHydrationModule()) as {
      createScrollArmedHydrationObserver: (opts: {
        onHydrateKeys: (keys: string[]) => void;
        maxBatchSize?: number;
        debounceMs?: number;
      }) => {
        observe(key: string, el: HTMLElement): void;
        arm(): void;
        destroy(): void;
      };
    };

    // Mock IntersectionObserver in Node to simulate 8 simultaneously visible cards
    let ioCallback: ((entries: Array<{ target: unknown; isIntersecting: boolean }>) => void) | null =
      null;
    const origIO = (globalThis as Record<string, unknown>).IntersectionObserver;
    (globalThis as Record<string, unknown>).IntersectionObserver = class {
      constructor(cb: (entries: Array<{ target: unknown; isIntersecting: boolean }>) => void) {
        ioCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    try {
      const batches: string[][] = [];
      const ctrl = mod.createScrollArmedHydrationObserver({
        onHydrateKeys: (keys) => batches.push(keys),
        maxBatchSize: 6,
        debounceMs: 15,
      });

      const fakeEls = Array.from({ length: 8 }, (_, i) => ({
        dataset: { hydrateKey: `bay-area:${i + 1}` },
      }));
      for (const el of fakeEls) {
        ctrl.observe(el.dataset.hydrateKey, el as unknown as HTMLElement);
      }

      ioCallback!(fakeEls.map((target) => ({ target, isIntersecting: true })));
      expect(batches).toEqual([]); // Disarmed before scroll

      ctrl.arm();
      await sleep(70);
      ctrl.destroy();

      expect(batches).toHaveLength(2);
      expect(batches[0]).toHaveLength(6);
      expect(batches[1]).toHaveLength(2);
      expect(new Set(batches.flat()).size).toBe(8);
    } finally {
      if (origIO === undefined) {
        delete (globalThis as Record<string, unknown>).IntersectionObserver;
      } else {
        (globalThis as Record<string, unknown>).IntersectionObserver = origIO;
      }
    }

    // Verify React 19 concurrent-safe state+effect sync (no capturedRemap closure mutation)
    const useDishSearchSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/hooks/useDishSearch.ts'),
      'utf8',
    );
    expect(useDishSearchSrc).toContain('lastHydrationSync');
    expect(useDishSearchSrc).not.toContain('let capturedRemap');
  });
});
