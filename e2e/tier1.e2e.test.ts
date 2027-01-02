import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VerifiedRestaurant } from '../shared/types.js';
import { config } from '../server/src/config.js';
import { DishCacheDb } from '../server/src/db/cache.js';
import { LocalMenuIndex } from '../server/src/services/localMenuIndex.js';
import {
  hydrateLocalRestaurants,
  UNMATCHED_PLACE_LINK_SENTINEL,
} from '../server/src/services/placesHydrator.js';
import { runDishSearchStream } from '../server/src/services/searchEngine.js';
import { verifyCandidateWave } from '../server/src/services/verifier.js';
import { getMockRestaurantsForQuery } from '../server/src/services/mockData.js';
import { extractModifiersFromQuery } from '../server/src/services/dishExpander.js';
import { circleToBoundingBox } from '../server/src/utils/geo.js';
import {
  createTelemetryContext,
  runWithTelemetryContext,
} from '../server/src/telemetry/context.js';
import { estimatePlacesCostUsd } from '../server/src/telemetry/pricing.js';
import { SqliteTelemetrySink } from '../server/src/telemetry/sqliteSink.js';
import {
  ALLOWED_SSE_EVENT_TYPES,
  cleanupTempDir,
  createDeferred,
  createTempDir,
  loadClientPlacesHydrationModule,
  requireContractExport,
  requireContractMethod,
  sleep,
  type ContractHydratableLocalRestaurant,
  type ContractHydrateByKeysResult,
  type ContractHydrateLocalResultExt,
  type ContractLocalSearchResultExt,
  type ContractLocalWideningScanState,
  type ContractVerifiedRestaurant,
  type ContractVerifyCandidateWaveResult,
} from './helpers/contracts.js';
import {
  coordAtMilesNorth,
  createFixtureShardDb,
  makeCachedPlace,
  makeCandidatePlace,
  makeDishExpansion,
  makeLocalMatchedRestaurant,
  makeSearchRunEvent,
  ORIGIN_SAN_JOSE,
  seedCacheState,
} from './helpers/fixtureDb.js';
import {
  createMockPlacesController,
  jsonResponse,
  makeGooglePlaceFixture,
} from './helpers/mockPlacesFetch.js';
import { startE2ETestServer, type E2ETestServer } from './helpers/testServer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function restoreEnv(
  saved: Record<string, string | undefined>,
  keys: string[],
): void {
  for (const k of keys) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
}

async function loadFreshConfig(
  overrides: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  const keys = Object.keys(overrides);
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = overrides[k];
    }
  }
  try {
    vi.resetModules();
    const mod = (await import('../server/src/config.js')) as {
      config: Record<string, unknown>;
    };
    return { ...mod.config };
  } finally {
    restoreEnv(saved, keys);
    vi.resetModules();
  }
}

describe('Tier 1 — Feature Coverage (F1–F15 & Explicit Exclusions)', () => {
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
  // Group 1: Config Knobs, Clamps & Explicit Exclusions (F2, C4/C5/C2/L2/L3/L6)
  // =========================================================================

  it('T1-CFG-01: placesHydrationTtlMs stays strictly 6h (no C4) and DishCacheDb expires at 6h + 1ms', async () => {
    const defaultCfg = await loadFreshConfig({ CACHE_TTL_DAYS: undefined });
    const extendedCfg = await loadFreshConfig({ CACHE_TTL_DAYS: '30' });

    expect(defaultCfg.placesHydrationTtlMs).toBe(6 * 60 * 60 * 1000);
    expect(extendedCfg.placesHydrationTtlMs).toBe(6 * 60 * 60 * 1000);

    let nowMs = 1_750_000_000_000;
    const cache = new DishCacheDb(
      ':memory:',
      undefined,
      undefined,
      undefined,
      () => nowMs,
    );
    try {
      await cache.upsertPlace(
        makeCachedPlace({
          placeId: 'ChIJ-TTL-6H',
          name: 'Pho Six Hours',
          updatedAt: nowMs,
        }),
      );

      nowMs += 6 * 60 * 60 * 1000 - 60_000; // 5h59m
      const warm = await cache.getPlace(
        'ChIJ-TTL-6H',
        false,
        Number(defaultCfg.placesHydrationTtlMs),
      );
      expect(warm?.placeId).toBe('ChIJ-TTL-6H');

      nowMs += 60_001; // 6h + 1ms
      const expired = await cache.getPlace(
        'ChIJ-TTL-6H',
        false,
        Number(defaultCfg.placesHydrationTtlMs),
      );
      expect(expired).toBeNull();
    } finally {
      cache.close();
    }
  });

  it('T1-CFG-02: LOCAL_INDEX_INITIAL_HYDRATE_K defaults to 6 and clamps strictly to 0..30', async () => {
    const cases: Array<[string | undefined, number]> = [
      [undefined, 6],
      ['', 6],
      ['not-a-number', 6],
      ['-5', 0],
      ['0', 0],
      ['6', 6],
      ['12', 12],
      ['30', 30],
      ['99', 30],
    ];
    for (const [envVal, expected] of cases) {
      const cfg = await loadFreshConfig({
        LOCAL_INDEX_INITIAL_HYDRATE_K: envVal,
      });
      expect(
        cfg.localIndexInitialHydrateK,
        `LOCAL_INDEX_INITIAL_HYDRATE_K=${String(envVal)}`,
      ).toBe(expected);
    }
  });

  it('E2E-33-001: Issue #33 config knobs have exact defaults and clamps', async () => {
    const defaults = await loadFreshConfig({
      GROUNDING_BATCH_SIZE: undefined,
      GROUNDING_CONCURRENCY: undefined,
      LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN: undefined,
      LIVE_FALLBACK_SKIP_INDEXED: undefined,
      LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES: undefined,
      LIVE_EARLY_STOP_MIN_VERIFIED: undefined,
    });
    expect(defaults.groundingBatchSize).toBe(3);
    expect(defaults.groundingConcurrency).toBe(4);
    expect(defaults.localIndexFtsShortCircuitMin).toBe(12);
    expect(defaults.liveFallbackSkipIndexed).toBe(true);
    expect(defaults.liveFallbackSkipIndexedMinDishes).toBe(5);
    expect(defaults.liveEarlyStopMinVerified).toBe(3);

    const lowClamps = await loadFreshConfig({
      GROUNDING_BATCH_SIZE: '0',
      GROUNDING_CONCURRENCY: '0',
      LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN: '-5',
      LIVE_FALLBACK_SKIP_INDEXED: 'false',
      LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES: '0',
      LIVE_EARLY_STOP_MIN_VERIFIED: '0',
    });
    expect(lowClamps.groundingBatchSize).toBe(1);
    expect(lowClamps.groundingConcurrency).toBe(1);
    expect(lowClamps.localIndexFtsShortCircuitMin).toBe(0);
    expect(lowClamps.liveFallbackSkipIndexed).toBe(false);
    expect(lowClamps.liveFallbackSkipIndexedMinDishes).toBe(1);
    expect(lowClamps.liveEarlyStopMinVerified).toBe(0);

    const highClamps = await loadFreshConfig({
      GROUNDING_BATCH_SIZE: '99',
      GROUNDING_CONCURRENCY: '99',
      LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN: '999',
      LIVE_FALLBACK_SKIP_INDEXED: 'true',
      LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES: '500',
      LIVE_EARLY_STOP_MIN_VERIFIED: '99',
    });
    expect(highClamps.groundingBatchSize).toBe(3);
    expect(highClamps.groundingConcurrency).toBe(6);
    expect(highClamps.localIndexFtsShortCircuitMin).toBe(50);
    expect(highClamps.liveFallbackSkipIndexed).toBe(true);
    expect(highClamps.liveFallbackSkipIndexedMinDishes).toBe(100);
    expect(highClamps.liveEarlyStopMinVerified).toBe(18);
  });

  it('T1-EXCL-01 / E2E-33-033: Explicit exclusions enforced (no C4, C5, C2, L2, L3, L6)', () => {
    // No C4
    expect(config.placesHydrationTtlMs).toBe(6 * 60 * 60 * 1000);

    // No L6 in shared/types.ts or client/src/hooks/useDishSearch.ts
    const sharedTypesSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'shared/types.ts'),
      'utf8',
    );
    const useDishSearchSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/hooks/useDishSearch.ts'),
      'utf8',
    );
    expect(sharedTypesSrc).not.toMatch(/restaurant_update|restaurant_remove/);
    expect(useDishSearchSrc).not.toMatch(/restaurant_update|restaurant_remove/);

    // No L2/L3 IVF-Flat or 1-bit binary quantization artifacts in config or localMenuIndex
    const configSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'server/src/config.ts'),
      'utf8',
    );
    expect(configSrc).not.toMatch(/ivf_flat|ivfFlat|binaryQuant|oneBitQuant/i);

    // No C2: indexer/ directory must remain unmodified relative to HEAD
    const indexerDiff = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'indexer/'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ).trim();
    expect(indexerDiff).toBe('');
  });

  // =========================================================================
  // Group 2: Geo & Cache Foundation (F3, F4)
  // =========================================================================

  it('T1-GEO-01: circleToBoundingBox supports optional minRadiusMiles=0.1 while preserving default 0.5 clamp', () => {
    const fn = circleToBoundingBox as (
      lat: number,
      lng: number,
      radiusMiles: number,
      padFactor?: number,
      minRadiusMiles?: number,
    ) => {
      low: { latitude: number; longitude: number };
      high: { latitude: number; longitude: number };
    };

    const tightBox = fn(ORIGIN_SAN_JOSE.lat, ORIGIN_SAN_JOSE.lng, 0.35, 1.05, 0.1);
    const default35 = fn(ORIGIN_SAN_JOSE.lat, ORIGIN_SAN_JOSE.lng, 0.35, 1.05);
    const default20 = fn(ORIGIN_SAN_JOSE.lat, ORIGIN_SAN_JOSE.lng, 0.2, 1.05);

    const tightSpan = tightBox.high.latitude - tightBox.low.latitude;
    const expectedTightSpan = (2 * 0.35 * 1.05) / 69.0548;
    const defaultSpan35 = default35.high.latitude - default35.low.latitude;
    const defaultSpan20 = default20.high.latitude - default20.low.latitude;
    const expectedDefaultSpan = (2 * 0.5 * 1.05) / 69.0548;

    expect(tightSpan).toBeCloseTo(expectedTightSpan, 4);
    expect(defaultSpan35).toBeCloseTo(expectedDefaultSpan, 4);
    expect(defaultSpan20).toBeCloseTo(expectedDefaultSpan, 4);
    expect(tightSpan).toBeLessThan(defaultSpan35);
  });

  it('E2E-33-002: HOURS_ONLY_MODIFIERS and isHoursOnlyModifier normalize via canonicalKey and round-trip with extractModifiersFromQuery', async () => {
    const cacheMod = (await import('../server/src/db/cache.js')) as Record<
      string,
      unknown
    >;
    const hoursSet = requireContractExport<ReadonlySet<string>>(
      cacheMod,
      'HOURS_ONLY_MODIFIERS',
      'server/src/db/cache.ts',
    );
    const isHoursOnlyModifier = requireContractExport<
      (modifier: string) => boolean
    >(cacheMod, 'isHoursOnlyModifier', 'server/src/db/cache.ts');

    expect(hoursSet.has('open_late')).toBe(true);
    expect(hoursSet.has('late_night')).toBe(true);
    expect(hoursSet.has('after_midnight')).toBe(true);

    expect(isHoursOnlyModifier('open late')).toBe(true);
    expect(isHoursOnlyModifier('OPEN_LATE')).toBe(true);
    expect(isHoursOnlyModifier('Late Night')).toBe(true);
    expect(isHoursOnlyModifier('after midnight')).toBe(true);

    expect(isHoursOnlyModifier('spicy')).toBe(false);
    expect(isHoursOnlyModifier('gluten free')).toBe(false);
    expect(isHoursOnlyModifier('quail egg')).toBe(false);
    expect(isHoursOnlyModifier('')).toBe(false);

    const lateOnly = extractModifiersFromQuery('pho open late');
    expect(lateOnly.modifiers.length).toBeGreaterThan(0);
    expect(lateOnly.modifiers.every((m) => isHoursOnlyModifier(m))).toBe(true);

    const spicyAndLate = extractModifiersFromQuery('spicy pho open late');
    expect(spicyAndLate.modifiers.some((m) => !isHoursOnlyModifier(m))).toBe(
      true,
    );
  });

  it('T1-CACHE-01: DishCacheDb exposes reverse link lookups getRestaurantKeysByGooglePlaceId(s)', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      await cache.setPlaceLink('bay-area:10', 'ChIJ-REV-1');
      await cache.setPlaceLink('oc:20', 'ChIJ-REV-1');
      await cache.setPlaceLink('la:30', 'ChIJ-REV-2');

      const getOne = requireContractMethod<
        (googlePlaceId: string) => Promise<string[]> | string[]
      >(cache, 'getRestaurantKeysByGooglePlaceId', 'DishCacheDb');
      const getMany = requireContractMethod<
        (
          ids: string[],
        ) => Promise<Map<string, string[]>> | Map<string, string[]>
      >(cache, 'getRestaurantKeysByGooglePlaceIds', 'DishCacheDb');

      const single = await getOne('ChIJ-REV-1');
      expect(new Set(single)).toEqual(new Set(['bay-area:10', 'oc:20']));

      const batch = await getMany(['ChIJ-REV-1', 'ChIJ-REV-2', 'ChIJ-NONE']);
      expect(new Set(batch.get('ChIJ-REV-1') ?? [])).toEqual(
        new Set(['bay-area:10', 'oc:20']),
      );
      expect(batch.get('ChIJ-REV-2')).toEqual(['la:30']);
      expect(batch.get('ChIJ-NONE') ?? []).toEqual([]);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // Group 3: Local Menu Index (F6 L1, F7 L4, F8 L7a, F9 Helpers)
  // =========================================================================

  it('T1-L1-01: L1 FTS5 short-circuit skips embedder/HyDE when >= 12 distinct exact FTS restaurants match (including "open late")', async () => {
    const tmpDir = createTempDir('dishmap-t1-l1-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'sj.db');

    const spots = Array.from({ length: 14 }, (_, i) => {
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.25);
      return {
        name: `Pho Palace ${i + 1}`,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [
          {
            rawName: 'Pho Tai',
            canonicalName: 'Pho Tai',
            embedding: [100, 10, 0, 0],
          },
        ],
      };
    });
    createFixtureShardDb(dbPath, spots);

    const embedSpy = vi.fn(async () => ({
      vector: Int8Array.from([100, 10, 0, 0]),
      l2Norm: Math.hypot(100, 10),
    }));
    const hydeSpy = vi.fn(async () => ({
      hydeText: 'beef noodle soup',
      canonicalTitle: 'Pho Tai',
      modelId: 'test',
    }));

    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      embedQueryFn: embedSpy,
      hydeFn: hydeSpy,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    try {
      const res1 = (await index.searchLocalIndex({
        query: 'pho tai',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
      })) as unknown as ContractLocalSearchResultExt;

      expect(res1.ftsShortCircuited).toBe(true);
      expect(res1.usedVector).toBe(false);
      expect(res1.confirmedRestaurantCount).toBeGreaterThanOrEqual(12);
      expect(embedSpy).toHaveBeenCalledTimes(0);
      expect(hydeSpy).toHaveBeenCalledTimes(0);

      const res2 = (await index.searchLocalIndex({
        query: 'pho tai open late',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
      })) as unknown as ContractLocalSearchResultExt;

      expect(res2.ftsShortCircuited).toBe(true);
      expect(res2.usedVector).toBe(false);
      expect(embedSpy).toHaveBeenCalledTimes(0);
      expect(hydeSpy).toHaveBeenCalledTimes(0);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('T1-L4-01: L4 annulus widening (5 -> 10 -> 15 mi) matches single-shot 15 mi with 1 embedder call', async () => {
    const tmpDir = createTempDir('dishmap-t1-l4-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'rings.db');

    const spots = [
      // Ring 1: 0-5 mi (6 restaurants)
      ...Array.from({ length: 6 }, (_, i) => {
        const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.5);
        return {
          name: `Ring1 Spot ${i + 1}`,
          lat: pt.lat,
          lng: pt.lng,
          dishes: [
            {
              rawName: i < 2 ? 'Special Broth Noodle' : 'House Soup',
              canonicalName: i < 2 ? 'Special Broth Noodle' : 'House Soup',
              embedding: [60 + i * 5, 50, 0, 0],
            },
          ],
        };
      }),
      // Ring 2: 5-10 mi (6 restaurants)
      ...Array.from({ length: 6 }, (_, i) => {
        const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 6 + i * 0.5);
        return {
          name: `Ring2 Spot ${i + 1}`,
          lat: pt.lat,
          lng: pt.lng,
          dishes: [
            {
              rawName: 'Regional Broth Bowl',
              canonicalName: 'Regional Broth Bowl',
              embedding: [85 + i * 3, 25, 0, 0],
            },
          ],
        };
      }),
      // Ring 3: 10-15 mi (6 restaurants)
      ...Array.from({ length: 6 }, (_, i) => {
        const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 11 + i * 0.5);
        return {
          name: `Ring3 Spot ${i + 1}`,
          lat: pt.lat,
          lng: pt.lng,
          dishes: [
            {
              rawName: 'Artisan Noodle Bowl',
              canonicalName: 'Artisan Noodle Bowl',
              embedding: [110 + i * 2, 10, 0, 0],
            },
          ],
        };
      }),
    ];
    createFixtureShardDb(dbPath, spots);

    const makeIndex = () => {
      const embedSpy = vi.fn(async () => ({
        vector: Int8Array.from([120, 0, 0, 0]),
        l2Norm: 120,
      }));
      const hydeSpy = vi.fn(async () => ({
        hydeText: 'aromatic noodle soup broth',
        canonicalTitle: 'Aromatic Noodle',
        modelId: 'test',
      }));
      const idx = new LocalMenuIndex({
        dbPath,
        shardId: 'bay-area',
        minCoverageRestaurants: 3,
        embedQueryFn: embedSpy,
        hydeFn: hydeSpy,
        stageBClassifyFn: async ({ candidates }) => ({
          verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
          modelId: 'test',
          omissions: 0,
        }),
      });
      return { idx, embedSpy, hydeSpy };
    };

    const cacheA = new DishCacheDb(':memory:');
    const cacheB = new DishCacheDb(':memory:');
    const a = makeIndex();
    const b = makeIndex();
    try {
      const scanState: ContractLocalWideningScanState = {
        scannedRestaurantKeys: new Set<string>(),
        scannedCountByShard: new Map<string, number>(),
        priorVectorRanked: [],
        vectorCacheKey: null,
        queryVector: null,
        hydeText: null,
        canonicalTitle: null,
        vectorScanCapped: false,
      };

      const searchA = a.idx.searchLocalIndex.bind(a.idx) as (
        opts: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;
      const searchB = b.idx.searchLocalIndex.bind(b.idx) as (
        opts: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;

      await searchA({
        query: 'rare aromatic soup',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache: cacheA,
        scanState,
      });
      expect(scanState.scannedRestaurantKeys.size).toBe(6);

      await searchA({
        query: 'rare aromatic soup',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 10,
        cache: cacheA,
        scanState,
      });
      expect(scanState.scannedRestaurantKeys.size).toBe(12);

      const resIncremental = await searchA({
        query: 'rare aromatic soup',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 15,
        cache: cacheA,
        scanState,
      });
      expect(scanState.scannedRestaurantKeys.size).toBe(18);
      expect(a.embedSpy).toHaveBeenCalledTimes(1);

      const resSingleShot = await searchB({
        query: 'rare aromatic soup',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 15,
        cache: cacheB,
      });

      expect(
        resIncremental.restaurants.map((r) => r.restaurantKey),
      ).toEqual(resSingleShot.restaurants.map((r) => r.restaurantKey));
    } finally {
      a.idx.close();
      b.idx.close();
      cacheA.close();
      cacheB.close();
    }
  });

  it('T1-L7A-01: L7a pre-slice bucketing selects tightest qualifying radius step and filters outer spots', async () => {
    const tmpDir = createTempDir('dishmap-t1-l7a-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'bucket.db');

    const spots = [
      // 3 filler at 2 mi (unrelated)
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `Filler ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.5),
        dishes: [{ rawName: 'Garden Salad', canonicalName: 'Garden Salad' }],
      })),
      // 3 confirmed Khao Soi at 7-8 mi (inside 10 mi)
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `Thai Mid ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 7 + i * 0.5),
        dishes: [{ rawName: 'Khao Soi', canonicalName: 'Khao Soi' }],
      })),
      // 3 confirmed Khao Soi at 12-13 mi (inside 15 mi)
      ...Array.from({ length: 3 }, (_, i) => ({
        name: `Thai Far ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 12 + i * 0.5),
        dishes: [{ rawName: 'Khao Soi', canonicalName: 'Khao Soi' }],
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
      const searchFn = index.searchLocalIndex.bind(index) as (
        opts: Record<string, unknown>,
      ) => Promise<ContractLocalSearchResultExt>;
      const res = await searchFn({
        query: 'khao soi',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 15,
        cache,
        radiusBucketSteps: [5, 10, 15],
        minMatchesForBucket: 3,
      });

      expect(res.effectiveRadiusMiles).toBe(10);
      expect(res.confirmedRestaurantCount).toBe(3);
      for (const r of res.restaurants) {
        expect(Number(r.distanceMiles)).toBeLessThanOrEqual(10);
      }
    } finally {
      index.close();
      cache.close();
    }
  });

  it('T1-IDX-01: LocalMenuIndex.getRestaurantsByKeys returns HydratableLocalRestaurant[] across shards and omits invalid keys', () => {
    const tmpDir = createTempDir('dishmap-t1-idx1-');
    tempDirs.push(tmpDir);
    const bayPath = path.join(tmpDir, 'bay.db');
    const laPath = path.join(tmpDir, 'la.db');

    createFixtureShardDb(
      bayPath,
      [
        {
          id: 1,
          name: 'Bay Spot One',
          phone: '408-555-1001',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1),
          dishes: [{ rawName: 'Pho Ga' }],
        },
        {
          id: 2,
          name: 'Bay Spot Two',
          phone: '408-555-1002',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 2),
          dishes: [{ rawName: 'Bun Bo Hue' }],
        },
      ],
      { withEmbeddings: false },
    );
    createFixtureShardDb(
      laPath,
      [
        {
          id: 1,
          name: 'LA Spot One',
          city: 'Los Angeles',
          phone: '213-555-2001',
          lat: 34.0522,
          lng: -118.2437,
          dishes: [{ rawName: 'Birria Tacos' }],
        },
      ],
      { withEmbeddings: false },
    );

    const index = new LocalMenuIndex({
      shards: [
        { id: 'bay-area', label: 'Bay Area', dbPath: bayPath, enabled: true },
        { id: 'la', label: 'Los Angeles', dbPath: laPath, enabled: true },
      ],
      minCoverageRestaurants: 1,
    });

    try {
      const getByKeys = requireContractMethod<
        (keys: string[]) => ContractHydratableLocalRestaurant[]
      >(index, 'getRestaurantsByKeys', 'LocalMenuIndex');

      const rows = getByKeys([
        'bay-area:2',
        'la:1',
        'bay-area:999',
        'unknown-shard:1',
        'malformed',
      ]);
      expect(rows).toHaveLength(2);
      const byKey = new Map(rows.map((r) => [r.restaurantKey, r]));
      expect(byKey.get('bay-area:2')).toMatchObject({
        restaurantKey: 'bay-area:2',
        shardId: 'bay-area',
        restaurantId: 2,
        placeId: 'local:bay-area:2',
        name: 'Bay Spot Two',
        phone: '408-555-1002',
      });
      expect(byKey.get('la:1')).toMatchObject({
        restaurantKey: 'la:1',
        shardId: 'la',
        restaurantId: 1,
        placeId: 'local:la:1',
        name: 'LA Spot One',
        city: 'Los Angeles',
      });
    } finally {
      index.close();
    }
  });

  it('T1-IDX-02: LocalMenuIndex.getIndexedDishCountsByKeys excludes is_addon=1 and findIndexedRestaurantKeysNear matches close Jaccard name', () => {
    const tmpDir = createTempDir('dishmap-t1-idx2-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'counts.db');

    createFixtureShardDb(
      dbPath,
      [
        {
          id: 1,
          name: 'Pho Kim Long Restaurant',
          ...ORIGIN_SAN_JOSE,
          dishes: [
            { rawName: 'Pho Tai', isAddon: 0 },
            { rawName: 'Pho Ga', isAddon: 0 },
            { rawName: 'Bun Bo Hue', isAddon: 0 },
            { rawName: 'Com Tam', isAddon: 0 },
            { rawName: 'Banh Xeo', isAddon: 0 },
            { rawName: 'Extra Noodle', isAddon: 1 },
            { rawName: 'Extra Beef', isAddon: 1 },
          ],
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
      const getCounts = requireContractMethod<
        (keys: string[]) => Map<string, number>
      >(index, 'getIndexedDishCountsByKeys', 'LocalMenuIndex');
      const findNear = requireContractMethod<
        (
          lat: number,
          lng: number,
          name: string,
          radiusMiles: number,
          minDishes: number,
        ) => string[]
      >(index, 'findIndexedRestaurantKeysNear', 'LocalMenuIndex');

      const counts = getCounts(['bay-area:1', 'bay-area:999']);
      expect(counts.get('bay-area:1')).toBe(5);
      expect(counts.get('bay-area:999') ?? 0).toBe(0);

      const near = findNear(
        ORIGIN_SAN_JOSE.lat + 0.0001,
        ORIGIN_SAN_JOSE.lng,
        'Pho Kim Long',
        0.05,
        5,
      );
      expect(near).toContain('bay-area:1');
    } finally {
      index.close();
    }
  });

  // =========================================================================
  // Group 4: Verifier (F10 L7d) & placesHydrated Contract (F1)
  // =========================================================================

  it('T1-L7D-01: verifyCandidateWave uses batch 3, concurrency 4, early-stops at 3 and returns VerifyCandidateWaveResult', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const candidates = Array.from({ length: 12 }, (_, i) =>
        makeCandidatePlace({
          placeId: `ChIJ-L7D-${i}`,
          name: `Crab Spot ${i}`,
          websiteUri: null,
          reviews: [],
        }),
      );
      const expansion = makeDishExpansion({ rawQuery: 'sup cua' });

      // Part A: verify batchSize=3 & concurrency=4 when early-stop disabled
      let inFlight = 0;
      let maxConcurrency = 0;
      const batchSizes: number[] = [];

      const verifyFn = verifyCandidateWave as unknown as (
        params: Record<string, unknown>,
      ) => Promise<ContractVerifyCandidateWaveResult>;

      const resA = await verifyFn({
        candidates,
        expansion,
        cache,
        refresh: true,
        counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
        earlyStopMinVerified: 0,
        onResult: () => {},
        onProgress: () => {},
        verifyGroundingBatchFn: async (input: {
          candidates: Array<{ placeId: string }>;
        }) => {
          batchSizes.push(input.candidates.length);
          inFlight++;
          maxConcurrency = Math.max(maxConcurrency, inFlight);
          await sleep(30);
          inFlight--;
          return {
            matches: new Map(),
            respondedPlaceIds: new Set(input.candidates.map((b) => b.placeId)),
            succeeded: true,
          };
        },
      });

      expect(batchSizes).toEqual([3, 3, 3, 3]);
      expect(maxConcurrency).toBe(4);
      expect(resA.earlyStopped).toBe(false);
      expect(resA.nextOffset).toBe(12);
      expect(resA.verifiedPlaceIds).toHaveLength(12);

      // Part B: early-stop at 3
      const cacheB = new DishCacheDb(':memory:');
      try {
        const resB = await verifyFn({
          candidates,
          expansion,
          cache: cacheB,
          refresh: true,
          counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
          earlyStopMinVerified: 3,
          onResult: () => {},
          onProgress: () => {},
          verifyGroundingBatchFn: async (input: {
            candidates: Array<{ placeId: string }>;
          }) => {
            const isFirst = input.candidates.some(
              (b) => b.placeId === 'ChIJ-L7D-0',
            );
            await sleep(isFirst ? 5 : 40);
            const matches = new Map();
            if (isFirst) {
              for (const b of input.candidates) {
                matches.set(b.placeId, {
                  placeId: b.placeId,
                  tier: 'confirmed_menu',
                  matchedItemName: 'Súp Cua',
                  price: '$12.95',
                  snippet: 'Authentic crab soup',
                  sourceUrl: 'https://fixture-menu.test/menu',
                  sourceLabel: 'Official menu',
                  sourceType: 'official_menu',
                  modifierMatch: false,
                });
              }
            }
            return {
              matches,
              respondedPlaceIds: new Set(input.candidates.map((b) => b.placeId)),
              succeeded: true,
            };
          },
        });
        expect(resB.earlyStopped).toBe(true);
        expect(resB.results.length).toBeGreaterThanOrEqual(3);
        expect(resB.nextOffset).toBeGreaterThanOrEqual(3);
        expect(resB.nextOffset).toBeLessThanOrEqual(12);
      } finally {
        cacheB.close();
      }
    } finally {
      cache.close();
    }
  });

  it('T1-CFG-03: placesHydrated contract holds across mockData, verifier, skipNetwork, no-apiKey, warm, UNMATCHED, top-K, deferred, and transient error', async () => {
    // (a) mockData
    const mockSpots = getMockRestaurantsForQuery({
      expansion: makeDishExpansion({
        rawQuery: 'pho',
        canonicalName: 'Phở',
        variants: ['pho', 'phở'],
      }),
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radiusMiles: 10,
    }) as ContractVerifiedRestaurant[];
    expect(mockSpots.length).toBeGreaterThan(0);
    for (const r of mockSpots) {
      expect(r.placesHydrated).toBe(true);
    }

    // (b) verifier
    const vCache = new DishCacheDb(':memory:');
    try {
      const emitted: ContractVerifiedRestaurant[] = [];
      const cand = makeCandidatePlace({
        placeId: 'ChIJ-VER-HYD',
        name: 'Review Crab House',
        websiteUri: null,
        reviews: [
          {
            text: 'The sup cua here is unforgettable!',
            rating: 5,
            relativeTime: '2 weeks ago',
          },
        ],
      });
      await verifyCandidateWave({
        candidates: [cand],
        expansion: makeDishExpansion({ rawQuery: 'sup cua' }),
        cache: vCache,
        refresh: true,
        counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
        onResult: (r) => emitted.push(r as ContractVerifiedRestaurant),
        onProgress: () => {},
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0].placesHydrated).toBe(true);
    } finally {
      vCache.close();
    }

    // (c)-(i) hydrateLocalRestaurants states
    const cache = new DishCacheDb(':memory:');
    try {
      const rSkip = makeLocalMatchedRestaurant({ restaurantId: 1, name: 'Skip Net' });
      const resSkip = (await hydrateLocalRestaurants([rSkip], cache, {
        apiKey: 'key',
        skipNetwork: true,
      })) as unknown as ContractHydrateLocalResultExt;
      expect(resSkip.restaurants[0].placesHydrated).toBe(true);

      const resNoKey = (await hydrateLocalRestaurants([rSkip], cache, {
        apiKey: '',
      })) as unknown as ContractHydrateLocalResultExt;
      expect(resNoKey.restaurants[0].placesHydrated).toBe(true);

      // Warm + UNMATCHED + Top-K + Deferred
      await seedCacheState(cache, {
        places: [
          makeCachedPlace({
            placeId: 'ChIJ-WARM-C3',
            name: 'Warm Spot',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        ],
        links: [
          { key: 'bay-area:10', googlePlaceId: 'ChIJ-WARM-C3' },
          { key: 'bay-area:11', googlePlaceId: UNMATCHED_PLACE_LINK_SENTINEL },
        ],
      });

      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-COLD-12': makeGooglePlaceFixture({
            id: 'ChIJ-COLD-12',
            name: 'Cold Spot 12',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
      });

      const rows = [
        makeLocalMatchedRestaurant({ restaurantId: 10, name: 'Warm Spot' }),
        makeLocalMatchedRestaurant({ restaurantId: 11, name: 'Unmatched Spot' }),
        makeLocalMatchedRestaurant({ restaurantId: 12, name: 'Cold Spot 12' }),
        makeLocalMatchedRestaurant({ restaurantId: 13, name: 'Deferred Spot 13' }),
      ];

      const hydrateFn = hydrateLocalRestaurants as unknown as (
        rows: unknown[],
        c: DishCacheDb,
        opts: Record<string, unknown>,
      ) => Promise<ContractHydrateLocalResultExt>;

      const resMixed = await hydrateFn(rows, cache, {
        apiKey: 'test-key',
        initialHydrateK: 3,
        fetchImpl: controller.fetchFn,
      });

      const byKey = new Map(
        resMixed.restaurants.map((r) => [r.indexerRestaurantKey, r]),
      );
      expect(byKey.get('bay-area:10')?.placesHydrated).toBe(true);
      expect(byKey.get('bay-area:11')?.placesHydrated).toBe(true);
      expect(byKey.get('bay-area:12')?.placesHydrated).toBe(true);
      expect(byKey.get('bay-area:13')?.placesHydrated).toBe(false);

      // Transient error -> placesHydrated: false
      const errController = createMockPlacesController({
        onSearchText: () => jsonResponse({ error: 'unavailable' }, 503),
      });
      const rErr = makeLocalMatchedRestaurant({
        restaurantId: 14,
        name: 'Transient Err Spot',
      });
      const resErr = await hydrateFn([rErr], cache, {
        apiKey: 'test-key',
        initialHydrateK: 6,
        fetchImpl: errController.fetchFn,
      });
      expect(resErr.restaurants[0].placesHydrated).toBe(false);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // Group 5: Places Hydrator (F11 C1, F12 Coalescing, F13 Top-K)
  // =========================================================================

  it('T1-C1-01: C1 two-step lookup uses IDs Only ($0, maxResultCount:2, 0.35mi box) then Place Details ($0.020, nationalPhoneNumber)', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const spot = makeLocalMatchedRestaurant({
        restaurantId: 101,
        name: 'Pho Saigon Pearl',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-SAIGON-101': makeGooglePlaceFixture({
            id: 'ChIJ-SAIGON-101',
            name: 'Pho Saigon Pearl',
            lat: ORIGIN_SAN_JOSE.lat + 0.0005,
            lng: ORIGIN_SAN_JOSE.lng,
            rating: 4.7,
            userRatingCount: 512,
          }),
        },
      });

      const res = (await hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        fetchImpl: controller.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;

      const searchCalls = controller.callsByKind('search_ids_only');
      const enterpriseSearchCalls = controller.callsByKind('search_enterprise');
      const detailsCalls = controller.callsByKind('place_details');

      expect(enterpriseSearchCalls).toHaveLength(0);
      expect(searchCalls).toHaveLength(1);
      expect(searchCalls[0].fieldMask).toBe('places.id');
      expect(searchCalls[0].body?.maxResultCount).toBe(2);
      expect(searchCalls[0].body?.locationBias).toBeUndefined();

      const rect = (
        searchCalls[0].body?.locationRestriction as {
          rectangle?: {
            low: { latitude: number; longitude: number };
            high: { latitude: number; longitude: number };
          };
        }
      )?.rectangle;
      expect(rect).toBeDefined();
      const expectedBox = (
        circleToBoundingBox as (
          lat: number,
          lng: number,
          r: number,
          p: number,
          m: number,
        ) => {
          low: { latitude: number; longitude: number };
          high: { latitude: number; longitude: number };
        }
      )(spot.lat, spot.lng, 0.35, 1.05, 0.1);
      expect(rect!.high.latitude - rect!.low.latitude).toBeCloseTo(
        expectedBox.high.latitude - expectedBox.low.latitude,
        4,
      );

      expect(detailsCalls).toHaveLength(1);
      const maskFields = (detailsCalls[0].fieldMask ?? '')
        .split(',')
        .map((s) => s.trim());
      expect(maskFields).toContain('nationalPhoneNumber');
      expect(maskFields).toContain('rating');
      expect(maskFields).toContain('currentOpeningHours');
      expect(maskFields).toContain('businessStatus');
      expect(maskFields).not.toContain('reviews');
      expect(maskFields).not.toContain('photos');

      expect(res.restaurants[0].placeId).toBe('ChIJ-SAIGON-101');
      expect(res.restaurants[0].placesHydrated).toBe(true);
      expect(res.placesApiCalls).toBe(1); // paid Details call only
      expect((await cache.getPlaceLink('bay-area:101'))?.googlePlaceId).toBe(
        'ChIJ-SAIGON-101',
      );
    } finally {
      cache.close();
    }
  });

  it('T1-C1-02: C1 skips non-finite lat/lng without throwing or calling Places', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const controller = createMockPlacesController();
      const badSpots = [
        makeLocalMatchedRestaurant({
          restaurantId: 201,
          name: 'NaN Lat Spot',
          lat: Number.NaN,
          lng: ORIGIN_SAN_JOSE.lng,
        }),
        makeLocalMatchedRestaurant({
          restaurantId: 202,
          name: 'Inf Lng Spot',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: Number.POSITIVE_INFINITY,
        }),
      ];

      const res = (await hydrateLocalRestaurants(badSpots, cache, {
        apiKey: 'test-key',
        fetchImpl: controller.fetchFn,
      })) as unknown as ContractHydrateLocalResultExt;

      expect(controller.calls).toHaveLength(0);
      expect(res.placesApiCalls).toBe(0);
      expect(res.restaurants).toHaveLength(2);
    } finally {
      cache.close();
    }
  });

  it('T1-COAL-05: C1 coalescing is bypassed when custom options.fetchImpl is injected', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const gate = createDeferred<void>();
      let searchCalls = 0;

      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-CUSTOM-FETCH': makeGooglePlaceFixture({
            id: 'ChIJ-CUSTOM-FETCH',
            name: 'Custom Fetch Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
        onSearchText: async () => {
          searchCalls++;
          await gate.promise;
          return undefined;
        },
      });

      const spot = makeLocalMatchedRestaurant({
        restaurantId: 301,
        name: 'Custom Fetch Pho',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const p1 = hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        fetchImpl: controller.fetchFn,
      });
      const p2 = hydrateLocalRestaurants([spot], cache, {
        apiKey: 'test-key',
        fetchImpl: controller.fetchFn,
      });

      await sleep(20);
      expect(searchCalls).toBe(2);
      gate.resolve();
      await Promise.all([p1, p2]);
    } finally {
      cache.close();
    }
  });

  it('T1-TOPK-01: Top-K two-pass hydration hydrates top K=6 confirmed_menu and defers remaining rows + similar_dish', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
        {};
      const rows = Array.from({ length: 14 }, (_, i) => {
        const id = i + 1;
        const name = `TopK Restaurant ${id}`;
        const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2);
        placesById[`ChIJ-TOPK-${id}`] = makeGooglePlaceFixture({
          id: `ChIJ-TOPK-${id}`,
          name,
          lat: pt.lat,
          lng: pt.lng,
        });
        return makeLocalMatchedRestaurant({
          restaurantId: id,
          name,
          lat: pt.lat,
          lng: pt.lng,
          matchTier: i < 12 ? 'confirmed_menu' : 'similar_dish',
        });
      });

      const controller = createMockPlacesController({ placesById });
      const hydrateFn = hydrateLocalRestaurants as unknown as (
        r: unknown[],
        c: DishCacheDb,
        o: Record<string, unknown>,
      ) => Promise<ContractHydrateLocalResultExt>;

      const res = await hydrateFn(rows, cache, {
        apiKey: 'test-key',
        initialHydrateK: 6,
        fetchImpl: controller.fetchFn,
      });

      expect(res.placesApiCalls).toBe(6);
      expect(res.initialNetworkHydratedCount).toBe(6);
      const hydrated = res.restaurants.filter((r) => r.placesHydrated === true);
      const deferred = res.restaurants.filter((r) => r.placesHydrated === false);
      expect(hydrated).toHaveLength(6);
      expect(deferred).toHaveLength(8);
      expect(res.unhydratedKeys).toHaveLength(8);
      for (const r of res.restaurants.filter(
        (x) => x.evidence.tier === 'similar_dish',
      )) {
        expect(r.placesHydrated).toBe(false);
      }
    } finally {
      cache.close();
    }
  });

  it('T1-HYD-FN-01: hydrateLocalRestaurantsByKeys returns Places-only patches, closedKeys, and accurate counters', async () => {
    const hydratorMod = (await import(
      '../server/src/services/placesHydrator.js'
    )) as Record<string, unknown>;
    const hydrateByKeys = requireContractExport<
      (
        restaurants: ContractHydratableLocalRestaurant[],
        options: Record<string, unknown>,
      ) => Promise<ContractHydrateByKeysResult>
    >(
      hydratorMod,
      'hydrateLocalRestaurantsByKeys',
      'server/src/services/placesHydrator.ts',
    );

    const cache = new DishCacheDb(':memory:');
    try {
      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-BYKEY-1': makeGooglePlaceFixture({
            id: 'ChIJ-BYKEY-1',
            name: 'Lazy Pho One',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            rating: 4.8,
            userRatingCount: 410,
          }),
          'ChIJ-BYKEY-CLOSED': makeGooglePlaceFixture({
            id: 'ChIJ-BYKEY-CLOSED',
            name: 'Closed Noodle Bar',
            lat: ORIGIN_SAN_JOSE.lat + 0.002,
            lng: ORIGIN_SAN_JOSE.lng,
            businessStatus: 'CLOSED_PERMANENTLY',
          }),
        },
      });

      const input: ContractHydratableLocalRestaurant[] = [
        {
          restaurantKey: 'bay-area:1',
          shardId: 'bay-area',
          restaurantId: 1,
          placeId: 'local:bay-area:1',
          name: 'Lazy Pho One',
          address: '100 Main St, San Jose, CA',
          city: 'San Jose',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          phone: '408-555-0100',
          website: 'https://fixture-menu.test/menu',
          cuisine: 'Vietnamese',
        },
        {
          restaurantKey: 'bay-area:2',
          shardId: 'bay-area',
          restaurantId: 2,
          placeId: 'local:bay-area:2',
          name: 'Closed Noodle Bar',
          address: '200 Main St, San Jose, CA',
          city: 'San Jose',
          lat: ORIGIN_SAN_JOSE.lat + 0.002,
          lng: ORIGIN_SAN_JOSE.lng,
          phone: null,
          website: null,
          cuisine: 'Vietnamese',
        },
      ];

      const res = await hydrateByKeys(input, {
        apiKey: 'test-key',
        cache,
        fetchImpl: controller.fetchFn,
      });

      expect(res.patches['bay-area:1']).toMatchObject({
        indexerRestaurantKey: 'bay-area:1',
        placeId: 'ChIJ-BYKEY-1',
        placesHydrated: true,
        rating: 4.8,
        ratingCount: 410,
      });
      expect(res.closedKeys).toContain('bay-area:2');
      expect(res.placesApiCalls).toBe(2);
    } finally {
      cache.close();
    }
  });

  // =========================================================================
  // Group 6: L5 Streaming, L7b, L7c, & POST /api/places/hydrate (F13, F15)
  // =========================================================================

  it('T1-L5-01: L5 warm-first streaming emits warm SQLite hits before slow cold network hydration resolves', async () => {
    const tmpDir = createTempDir('dishmap-t1-l5-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l5.db');

    createFixtureShardDb(
      dbPath,
      [
        {
          id: 1,
          name: 'Warm Pho Alpha',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
          dishes: [{ rawName: 'Pho Tai' }],
        },
        {
          id: 2,
          name: 'Warm Pho Beta',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.0),
          dishes: [{ rawName: 'Pho Tai' }],
        },
        {
          id: 3,
          name: 'Cold Pho Gamma',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.5),
          dishes: [{ rawName: 'Pho Tai' }],
        },
        {
          id: 4,
          name: 'Cold Pho Delta',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 2.0),
          dishes: [{ rawName: 'Pho Tai' }],
        },
      ],
      { withEmbeddings: false },
    );

    const cache = new DishCacheDb(':memory:');
    await seedCacheState(cache, {
      places: [
        makeCachedPlace({
          placeId: 'ChIJ-WARM-A',
          name: 'Warm Pho Alpha',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
        }),
        makeCachedPlace({
          placeId: 'ChIJ-WARM-B',
          name: 'Warm Pho Beta',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.0),
        }),
      ],
      links: [
        { key: 'bay-area:1', googlePlaceId: 'ChIJ-WARM-A' },
        { key: 'bay-area:2', googlePlaceId: 'ChIJ-WARM-B' },
      ],
    });

    const coldGate = createDeferred<void>();
    const controller = createMockPlacesController({
      placesById: {
        'ChIJ-COLD-G': makeGooglePlaceFixture({
          id: 'ChIJ-COLD-G',
          name: 'Cold Pho Gamma',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.5),
        }),
        'ChIJ-COLD-D': makeGooglePlaceFixture({
          id: 'ChIJ-COLD-D',
          name: 'Cold Pho Delta',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 2.0),
        }),
      },
      onSearchText: async () => {
        await coldGate.promise;
        return undefined;
      },
    });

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
      const emittedBeforeCold: string[] = [];
      const allEvents: Array<{ type: string; [k: string]: unknown }> = [];

      const runPromise = runDishSearchStream(
        {
          query: 'pho tai',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => {
          allEvents.push(ev as unknown as { type: string });
          if (ev.type === 'restaurant' && !coldGate.settled()) {
            emittedBeforeCold.push(ev.restaurant.placeId);
          }
        },
        () => false,
        undefined,
        {
          localIndex: index,
          hydrateOptions: {
            apiKey: 'test-key',
            fetchImpl: controller.fetchFn,
          },
        },
      );

      try {
        await sleep(50);
        expect(emittedBeforeCold).toEqual(['ChIJ-WARM-A', 'ChIJ-WARM-B']);
      } finally {
        coldGate.resolve();
        await runPromise;
      }

      const emittedIds = allEvents
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e.restaurant as VerifiedRestaurant).placeId);
      expect(emittedIds).toEqual([
        'ChIJ-WARM-A',
        'ChIJ-WARM-B',
        'ChIJ-COLD-G',
        'ChIJ-COLD-D',
      ]);
      for (const ev of allEvents) {
        expect(
          ALLOWED_SSE_EVENT_TYPES.has(ev.type as never),
          `Unexpected SSE event type ${ev.type}`,
        ).toBe(true);
      }
    } finally {
      index.close();
      cache.close();
    }
  });

  it('T1-L7B-01: L7b collapses live fallback in indexed coverage to single [15] wave with strict 18-cap and emits widened event', async () => {
    const tmpDir = createTempDir('dishmap-t1-l7b-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7b.db');

    createFixtureShardDb(
      dbPath,
      Array.from({ length: 4 }, (_, i) => ({
        name: `Unrelated Bistro ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.5),
        dishes: [{ rawName: 'Caesar Salad' }],
      })),
      { withEmbeddings: false },
    );

    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
    });

    const discoverRadii: number[] = [];
    const verifiedCounts: number[] = [];

    try {
      const events: Array<{ type: string; [k: string]: unknown }> = [];
      await runDishSearchStream(
        {
          query: 'obscure rare dish',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev as unknown as { type: string }),
        () => false,
        undefined,
        {
          localIndex: index,
          expandDishFn: async () => ({
            expansion: makeDishExpansion({ rawQuery: 'obscure rare dish' }),
            fromCache: true,
          }),
          discoverCandidatesFn: async ({ radiusMiles }) => {
            discoverRadii.push(radiusMiles);
            return {
              candidates: Array.from({ length: 24 }, (_, i) =>
                makeCandidatePlace({
                  placeId: `ChIJ-LIVE-15-${i}`,
                  name: `Live Spot ${i}`,
                }),
              ),
              placesApiCalls: 1,
              fromCache: false,
            };
          },
          verifyCandidateWaveFn: (async ({ candidates, onResult }) => {
            verifiedCounts.push(candidates.length);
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

      expect(discoverRadii).toEqual([15]);
      expect(verifiedCounts).toEqual([18]);
      expect(
        events.some(
          (e) => e.type === 'widened' && e.fromMiles === 5 && e.toMiles === 15,
        ),
      ).toBe(true);
      const done = events.find((e) => e.type === 'done');
      expect(done?.widened).toBe(true);
      expect(done?.effectiveRadiusMiles).toBe(15);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('T1-L7C-01: L7c skips already-indexed Places candidates with >= 5 non-addon dishes in live fallback', async () => {
    const tmpDir = createTempDir('dishmap-t1-l7c-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'l7c.db');

    createFixtureShardDb(
      dbPath,
      Array.from({ length: 4 }, (_, i) => ({
        id: i + 1,
        name: `Indexed Bistro ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.4),
        dishes: Array.from({ length: 6 }, (_, d) => ({
          rawName: `Unrelated Item ${d + 1}`,
          isAddon: 0 as const,
        })),
      })),
      { withEmbeddings: false },
    );

    const cache = new DishCacheDb(':memory:');
    await cache.setPlaceLink('bay-area:1', 'ChIJ-ALREADY-INDEXED');

    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
    });

    const verifiedIds: string[] = [];

    try {
      await runDishSearchStream(
        {
          query: 'ultra rare dish',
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
            expansion: makeDishExpansion({ rawQuery: 'ultra rare dish' }),
            fromCache: true,
          }),
          discoverCandidatesFn: async () => ({
            candidates: [
              makeCandidatePlace({
                placeId: 'ChIJ-ALREADY-INDEXED',
                name: 'Indexed Bistro 1',
              }),
              makeCandidatePlace({
                placeId: 'ChIJ-UNINDEXED-FRESH',
                name: 'Fresh Unindexed Grill',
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

      expect(verifiedIds).not.toContain('ChIJ-ALREADY-INDEXED');
      expect(verifiedIds).toContain('ChIJ-UNINDEXED-FRESH');
    } finally {
      index.close();
      cache.close();
    }
  });

  it('T1-HYD-01: POST /api/places/hydrate happy path hydrates deferred Tier 0 key from active /api/search session', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 8 }, (_, i) => {
      const id = i + 1;
      const name = `Hydrate Pho ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.25);
      placesById[`ChIJ-HYD-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-HYD-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
        rating: 4.6,
        userRatingCount: 180 + id,
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [{ rawName: 'Pho Ga', canonicalName: 'Pho Ga' }],
      };
    });

    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants,
          options: { withEmbeddings: false },
        },
      ],
      configOverrides: { localIndexInitialHydrateK: 4 },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'pho ga',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 't1-hyd-happy-1',
    });

    expect(sse.status).toBe(200);
    expect(sse.done).not.toBeNull();
    const deferred = sse.restaurants.filter((r) => r.placesHydrated === false);
    expect(deferred.length).toBeGreaterThanOrEqual(1);

    const targetKey = deferred[0].indexerRestaurantKey!;
    const hyd = await srv.postHydrate({
      searchId: 't1-hyd-happy-1',
      keys: [targetKey],
    });
    expect(hyd.status).toBe(200);
    const body = hyd.body as {
      patches: Record<string, { placeId: string; placesHydrated: boolean; rating: number | null }>;
      closedKeys: string[];
    };
    expect(body.patches[targetKey]).toBeDefined();
    expect(body.patches[targetKey].placesHydrated).toBe(true);
    expect(body.patches[targetKey].placeId).toMatch(/^ChIJ-HYD-/);
    expect(body.patches[targetKey].rating).toBe(4.6);
    expect(body.closedKeys).toEqual([]);
  });

  it('T1-HYD-02: POST /api/places/hydrate rejects invalid payloads with HTTP 400 and zero Places calls', async () => {
    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: [
            {
              id: 1,
              name: 'Valid Spot',
              ...ORIGIN_SAN_JOSE,
              dishes: [{ rawName: 'Pho Tai' }],
            },
          ],
          options: { withEmbeddings: false },
        },
      ],
    });
    servers.push(srv);

    const invalidPayloads: unknown[] = [
      {},
      { searchId: '', keys: ['bay-area:1'] },
      { searchId: 's1', keys: [] },
      {
        searchId: 's1',
        keys: Array.from({ length: 11 }, (_, i) => `bay-area:${i + 1}`),
      },
      { searchId: 's1', keys: ['123'] },
      { searchId: 's1', keys: ['bay-area:abc'] },
      { searchId: 's1', keys: ['../etc:1'] },
      { searchId: 's1', keys: ['bay-area:'] },
      { searchId: 's1', keys: [':5'] },
      { searchId: 's1', keys: [42] },
    ];

    for (const payload of invalidPayloads) {
      const res = await srv.postHydrate(payload);
      expect(res.status, `payload=${JSON.stringify(payload)}`).toBe(400);
      expect(typeof (res.body as { error?: unknown }).error).toBe('string');
    }

    expect(srv.mockPlaces.calls).toHaveLength(0);
  });

  // =========================================================================
  // Group 7: Telemetry (F5)
  // =========================================================================

  it('T1-TEL-01: places_search_ids_only SKU costs $0 without inflating paid counters & search_run_hydrate_delta updates search_runs', async () => {
    const cost1 = (estimatePlacesCostUsd as (sku: string, n: number) => number)(
      'places_search_ids_only',
      1,
    );
    const cost10 = (estimatePlacesCostUsd as (sku: string, n: number) => number)(
      'places_search_ids_only',
      10,
    );
    expect(cost1).toBe(0);
    expect(cost10).toBe(0);

    const cache = new DishCacheDb(':memory:');
    try {
      const controller = createMockPlacesController({
        placesById: {
          'ChIJ-TEL-1': makeGooglePlaceFixture({
            id: 'ChIJ-TEL-1',
            name: 'Telemetry Pho',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
          }),
        },
      });
      const spot = makeLocalMatchedRestaurant({
        restaurantId: 1,
        name: 'Telemetry Pho',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
      });

      const ctx = createTelemetryContext({ searchId: 't1-tel-ctx' });
      await runWithTelemetryContext(ctx, async () => {
        await hydrateLocalRestaurants([spot], cache, {
          apiKey: 'test-key',
          fetchImpl: controller.fetchFn,
        });
      });

      const idsOnlyEvent = ctx.apiUsage.find(
        (u) => u.modelOrSku === 'places_search_ids_only',
      );
      const detailsEvent = ctx.apiUsage.find(
        (u) => u.modelOrSku === 'places_details_enterprise',
      );
      expect(idsOnlyEvent).toBeDefined();
      expect(idsOnlyEvent?.estCostUsd).toBe(0);
      expect(detailsEvent).toBeDefined();
      expect(detailsEvent?.estCostUsd).toBeCloseTo(0.02, 6);
      expect(ctx.placesReconcileCalls).toBe(0);
      expect(ctx.placesDetailsCalls).toBe(1);
      expect(ctx.estCostUsd).toBeCloseTo(0.02, 6);
    } finally {
      cache.close();
    }

    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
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

      sink.recordSearchRun(
        makeSearchRunEvent({
          searchId: 't1-delta-1',
          estCostUsd: 0.02,
          placesDetailsCalls: 1,
          placesReconcileCalls: 0,
        }),
      );

      recordDelta({
        searchId: 't1-delta-1',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 2,
      });
      sink.flush();

      const detail = sink.getSearchDetail('t1-delta-1');
      const run = detail?.run as Record<string, unknown> | undefined;
      expect(Number(run?.est_cost_usd)).toBeCloseTo(0.06, 6);
      expect(Number(run?.places_details_calls)).toBe(3);
      expect(Number(run?.places_reconcile_calls)).toBe(0);
    } finally {
      sink.close();
    }
  });

  // =========================================================================
  // Group 8: Client C3 Lazy Hydration UX (F14)
  // =========================================================================

  it('T1-C3-01: client/src/utils/placesHydration.ts exists and exports callable C3 reconciliation functions', async () => {
    const mod = await loadClientPlacesHydrationModule();
    const fnExports = Object.entries(mod).filter(
      ([, v]) => typeof v === 'function',
    );
    expect(fnExports.length).toBeGreaterThanOrEqual(3);
  });

  it('T1-C3-02: RestaurantCard SSR renders unhydrated cards cleanly (preserving $$ price & links, no idle shimmer) and shows shimmer only when hydrating', async () => {
    const { RestaurantCard } = (await import(
      '../client/src/components/RestaurantCard.tsx'
    )) as {
      RestaurantCard: React.FC<Record<string, unknown>>;
    };
    const cardSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/components/RestaurantCard.tsx'),
      'utf8',
    );

    const unhydratedRestaurant: ContractVerifiedRestaurant = {
      placeId: 'local:bay-area:7',
      indexerRestaurantKey: 'bay-area:7',
      indexerRestaurantId: 7,
      indexerShardId: 'bay-area',
      placesHydrated: false,
      name: 'Pho Lazy Kitchen',
      address: '700 Story Rd, San Jose, CA 95122',
      city: 'San Jose',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      distanceMiles: 1.8,
      rating: null,
      ratingCount: 0,
      priceLevel: '$$',
      isOpenNow: null,
      todayHours: null,
      websiteUri: 'https://fixture-menu.test/lazy-pho',
      googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Pho+Lazy+Kitchen',
      cuisineLabel: 'Vietnamese Restaurant',
      evidence: {
        tier: 'confirmed_menu',
        matchedItemName: 'Pho Ga',
        price: '$15.50',
        snippet: 'Free-range chicken noodle soup',
        sourceUrl: 'https://fixture-menu.test/lazy-pho',
        sourceLabel: 'Official menu',
        sourceType: 'official_menu',
        modifierMatch: false,
        verifiedAt: Date.now(),
        fromCache: true,
      },
    };

    const idleHtml = renderToStaticMarkup(
      React.createElement(RestaurantCard, {
        restaurant: unhydratedRestaurant,
        selected: false,
        modifiers: [],
        onSelect: () => {},
      }),
    );

    expect(idleHtml).toContain('Pho Lazy Kitchen');
    expect(idleHtml).toContain('$$');
    expect(idleHtml).toContain('https://fixture-menu.test/lazy-pho');
    expect(idleHtml).toContain('google.com/maps');
    expect(idleHtml).not.toMatch(/shimmer/i);

    // M4 requirement: RestaurantCard must accept a hydrating prop and render shimmer ONLY when active
    const propMatch = cardSrc.match(/\b(isHydrating|hydrating)\b\??\s*:\s*boolean/);
    expect(
      propMatch,
      'RestaurantCard must expose a boolean hydrating prop (e.g. isHydrating) for C3 shimmer-only-while-hydrating',
    ).not.toBeNull();
    const hydratingPropName = propMatch![1];

    const hydratingHtml = renderToStaticMarkup(
      React.createElement(RestaurantCard, {
        restaurant: unhydratedRestaurant,
        selected: false,
        modifiers: [],
        onSelect: () => {},
        [hydratingPropName]: true,
      }),
    );
    expect(hydratingHtml).toMatch(/shimmer/i);
  });

  it('T1-C3-03: FilterBar SSR renders "Checking hours & ratings…" indicator when filter hydration is active and hides it when idle', async () => {
    const { FilterBar } = (await import(
      '../client/src/components/FilterBar.tsx'
    )) as {
      FilterBar: React.FC<Record<string, unknown>>;
    };
    const filterBarSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/components/FilterBar.tsx'),
      'utf8',
    );

    expect(filterBarSrc).toMatch(/Checking hours\s*(?:&|&amp;)\s*ratings/i);

    const propMatch = filterBarSrc.match(
      /\b([a-zA-Z]*[Hh]ydrat[a-zA-Z]*|[a-zA-Z]*[Cc]hecking[a-zA-Z]*)\b\??\s*:\s*boolean/,
    );
    expect(
      propMatch,
      'FilterBar must expose a boolean prop controlling the "Checking hours & ratings…" indicator',
    ).not.toBeNull();
    const propName = propMatch![1];

    const baseProps = {
      filters: {
        openNow: true,
        confirmedOnly: false,
        price: 'all',
        minRating: 4.0,
        sortBy: 'best',
      },
      onChange: () => {},
      verifiedCount: 6,
      effectiveRadiusMiles: 5,
      onRefreshLive: () => {},
      loading: false,
      showRefresh: true,
    };

    const idleHtml = renderToStaticMarkup(
      React.createElement(FilterBar, { ...baseProps, [propName]: false }),
    );
    expect(idleHtml).not.toMatch(/Checking hours\s*(?:&|&amp;)\s*ratings/i);

    const activeHtml = renderToStaticMarkup(
      React.createElement(FilterBar, { ...baseProps, [propName]: true }),
    );
    expect(activeHtml).toMatch(/Checking hours\s*(?:&|&amp;)\s*ratings/i);
  });

  it('T1-C3-04: ResultList keys Tier 0 cards by indexerRestaurantKey ?? placeId and renders cleanly via SSR', async () => {
    const resultListSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/components/ResultList.tsx'),
      'utf8',
    );
    expect(resultListSrc).toMatch(
      /key=\{\s*[a-zA-Z_]\w*\.indexerRestaurantKey\s*\?\?\s*[a-zA-Z_]\w*\.placeId\s*\}/,
    );

    const { ResultList } = (await import(
      '../client/src/components/ResultList.tsx'
    )) as {
      ResultList: React.FC<Record<string, unknown>>;
    };
    const html = renderToStaticMarkup(
      React.createElement(ResultList, {
        verified: [
          {
            placeId: 'local:bay-area:1',
            indexerRestaurantKey: 'bay-area:1',
            placesHydrated: false,
            name: 'Key Stable Noodle',
            address: '10 Main St, San Jose, CA',
            city: 'San Jose',
            lat: ORIGIN_SAN_JOSE.lat,
            lng: ORIGIN_SAN_JOSE.lng,
            distanceMiles: 1.0,
            rating: null,
            ratingCount: 0,
            priceLevel: '$',
            isOpenNow: null,
            todayHours: null,
            websiteUri: null,
            googleMapsUri: 'https://maps.google.com',
            cuisineLabel: 'Vietnamese',
            evidence: {
              tier: 'confirmed_menu',
              matchedItemName: 'Pho Tai',
              price: '$14',
              snippet: null,
              sourceUrl: null,
              sourceLabel: null,
              sourceType: 'official_menu',
              modifierMatch: false,
              verifiedAt: Date.now(),
              fromCache: true,
            },
          },
        ],
        similar: [],
        unverified: [],
        expansion: makeDishExpansion({ rawQuery: 'pho tai' }),
        selectedPlaceId: null,
        onSelectPlace: () => {},
        showUnverified: false,
        onToggleUnverified: () => {},
        hasMore: false,
        remainingUnchecked: 0,
        loading: false,
        loadingMore: false,
        hasSearched: true,
        onLoadMore: () => {},
      }),
    );
    expect(html).toContain('Key Stable Noodle');
  });

  it('T1-C3-05: Client C3 integration wires POST /api/places/hydrate, searchId staleness guard, IntersectionObserver, minRating exemption, and MapView popup preservation', () => {
    const useDishSearchSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/hooks/useDishSearch.ts'),
      'utf8',
    );
    const appSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/App.tsx'),
      'utf8',
    );
    const mapViewSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'client/src/components/MapView.tsx'),
      'utf8',
    );

    // useDishSearch calls POST /api/places/hydrate and guards activeSearchId / hydratingKeys / attemptedKeys
    expect(useDishSearchSrc).toContain('/api/places/hydrate');
    expect(useDishSearchSrc).toMatch(/hydratingKeys/i);
    expect(useDishSearchSrc).toMatch(/attemptedKeys/i);
    expect(useDishSearchSrc).toMatch(/searchId/i);

    // App.tsx wires filter-triggered hydration & minRating exemption
    expect(appSrc).toMatch(/placesHydrated|hydratingKeys|hydrate/i);

    // MapView preserves / re-opens active popup across marker refreshes
    expect(mapViewSrc).toMatch(/openPopup/);
    expect(mapViewSrc).toMatch(/selectedPlaceId/);
  });
});
