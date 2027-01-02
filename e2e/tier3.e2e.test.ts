import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchSSEEvent, VerifiedRestaurant } from '../shared/types.js';
import { DishCacheDb } from '../server/src/db/cache.js';
import { LocalMenuIndex } from '../server/src/services/localMenuIndex.js';
import { isClosedPermanentlyLink } from '../server/src/services/placesHydrator.js';
import { runDishSearchStream } from '../server/src/services/searchEngine.js';
import { verifyCandidateWave } from '../server/src/services/verifier.js';
import {
  cleanupTempDir,
  createDeferred,
  createTempDir,
  loadClientPlacesHydrationModule,
  sleep,
  type ContractVerifiedRestaurant,
} from './helpers/contracts.js';
import {
  coordAtMilesNorth,
  createFixtureShardDb,
  makeCachedPlace,
  makeCandidatePlace,
  makeDishExpansion,
  ORIGIN_LA_OC_BORDER,
  ORIGIN_SAN_JOSE,
  seedCacheState,
} from './helpers/fixtureDb.js';
import {
  createMockPlacesController,
  makeGooglePlaceFixture,
  weekdayHoursForAllDays,
} from './helpers/mockPlacesFetch.js';
import { startE2ETestServer, type E2ETestServer } from './helpers/testServer.js';

describe('Tier 3 — Cross-Feature Pairwise Interactions (#33 × #32)', () => {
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

  // P3-01: #33 L5 Streaming × #32 Top-K Two-Pass
  it('P3-01: L5 Streaming × Top-K Two-Pass streams warm #1-#2 immediately, hydrates cold #3-#4, defers #5-#12, and emits single post-hydration chips', async () => {
    const tmpDir = createTempDir('dishmap-p3-01-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-01.db');

    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const spots = Array.from({ length: 12 }, (_, i) => {
      const id = i + 1;
      const name = `Pho Stream ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.3 + i * 0.25);
      placesById[`ChIJ-P301-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-P301-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [
          {
            rawName: i % 2 === 0 ? 'Pho Tai' : 'Pho Ga',
            canonicalName: i % 2 === 0 ? 'Pho Tai' : 'Pho Ga',
          },
        ],
      };
    });
    createFixtureShardDb(dbPath, spots, { withEmbeddings: false });

    const cache = new DishCacheDb(':memory:');
    await seedCacheState(cache, {
      places: [
        makeCachedPlace({
          placeId: 'ChIJ-P301-1',
          name: 'Pho Stream 1',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.3),
        }),
        makeCachedPlace({
          placeId: 'ChIJ-P301-2',
          name: 'Pho Stream 2',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.55),
        }),
      ],
      links: [
        { key: 'bay-area:1', googlePlaceId: 'ChIJ-P301-1' },
        { key: 'bay-area:2', googlePlaceId: 'ChIJ-P301-2' },
      ],
    });

    const coldGate = createDeferred<void>();
    const ctrl = createMockPlacesController({
      placesById,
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
      const events: SearchSSEEvent[] = [];
      const emittedBeforeGate: string[] = [];

      const runPromise = runDishSearchStream(
        {
          query: 'pho',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => {
          events.push(ev);
          if (ev.type === 'restaurant' && !coldGate.settled()) {
            emittedBeforeGate.push(ev.restaurant.placeId);
          }
        },
        () => false,
        undefined,
        {
          localIndex: index,
          hydrateOptions: {
            apiKey: 'test-key',
            initialHydrateK: 4,
            fetchImpl: ctrl.fetchFn,
          } as Record<string, unknown>,
        },
      );

      try {
        await sleep(50);
        expect(emittedBeforeGate).toEqual(['ChIJ-P301-1', 'ChIJ-P301-2']);

        // Neutral initial status (no premature "Matched 12 confirmed local menus")
        const firstStatus = events.find((e) => e.type === 'status') as
          | Extract<SearchSSEEvent, { type: 'status' }>
          | undefined;
        expect(firstStatus?.message ?? '').not.toMatch(/Matched 12 confirmed/i);
      } finally {
        coldGate.resolve();
        await runPromise;
      }

      const emittedRests = events
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e as Extract<SearchSSEEvent, { type: 'restaurant' }>).restaurant as ContractVerifiedRestaurant);

      expect(emittedRests).toHaveLength(12);
      expect(emittedRests.slice(0, 4).every((r) => r.placesHydrated === true)).toBe(
        true,
      );
      expect(emittedRests.slice(4).every((r) => r.placesHydrated === false)).toBe(
        true,
      );

      // Single post-hydration chips event
      const chipsEvents = events.filter((e) => e.type === 'chips');
      expect(chipsEvents.length).toBeLessThanOrEqual(1);
      if (chipsEvents.length === 1) {
        const chipIdx = events.indexOf(chipsEvents[0]);
        const lastRestIdx = events.findLastIndex((e) => e.type === 'restaurant');
        expect(chipIdx).toBeGreaterThan(lastRestIdx);
      }
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-02: #33 Keep-and-Backfill × #32 Pass 1 Known ChIJ Links & E2E-33-022 (refresh=true)
  it('P3-02 / E2E-33-022: Keep-and-Backfill & refresh=true seed seenPlaceIds from Pass 1 expired ChIJ links (zero dupes, no premature local_index expansion)', async () => {
    const tmpDir = createTempDir('dishmap-p3-02-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-02.db');

    createFixtureShardDb(
      dbPath,
      [
        {
          id: 1,
          name: 'Expired Linked A',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
          dishes: [{ rawName: 'Pho Ga' }],
        },
        {
          id: 2,
          name: 'Expired Linked B',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.0),
          dishes: [{ rawName: 'Pho Ga' }],
        },
        {
          id: 3,
          name: 'Filler C',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.5),
          dishes: [{ rawName: 'Taco' }],
        },
      ],
      { withEmbeddings: false },
    );

    const cache = new DishCacheDb(':memory:');
    const expiredTs = Date.now() - 12 * 60 * 60 * 1000;
    await seedCacheState(cache, {
      places: [
        makeCachedPlace({
          placeId: 'ChIJ-EXP-A',
          name: 'Expired Linked A',
          updatedAt: expiredTs,
        }),
        makeCachedPlace({
          placeId: 'ChIJ-EXP-B',
          name: 'Expired Linked B',
          updatedAt: expiredTs,
        }),
      ],
      links: [
        { key: 'bay-area:1', googlePlaceId: 'ChIJ-EXP-A' },
        { key: 'bay-area:2', googlePlaceId: 'ChIJ-EXP-B' },
      ],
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

    const liveVerifiedIds: string[] = [];
    const events: SearchSSEEvent[] = [];

    try {
      await runDishSearchStream(
        {
          query: 'pho ga',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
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
            apiKey: 'test-key',
            initialHydrateK: 0, // force Pass 1 only so ChIJ-EXP-A & ChIJ-EXP-B come strictly from Pass 1!
          } as Record<string, unknown>,
          expandDishFn: async () => ({
            expansion: makeDishExpansion({ rawQuery: 'pho ga', canonicalName: 'Pho Ga' }),
            fromCache: true,
          }),
          discoverCandidatesFn: async () => ({
            candidates: [
              makeCandidatePlace({ placeId: 'ChIJ-EXP-A', name: 'Expired Linked A' }),
              makeCandidatePlace({ placeId: 'ChIJ-EXP-B', name: 'Expired Linked B' }),
              makeCandidatePlace({ placeId: 'ChIJ-LIVE-NEW-1', name: 'Live New 1' }),
              makeCandidatePlace({ placeId: 'ChIJ-LIVE-NEW-2', name: 'Live New 2' }),
            ],
            placesApiCalls: 1,
            fromCache: false,
          }),
          verifyCandidateWaveFn: (async ({ candidates, onResult }) => {
            liveVerifiedIds.push(...candidates.map((c) => c.placeId));
            const results = candidates.map((c) => ({
              ...c,
              placesHydrated: true,
              evidence: {
                tier: 'confirmed_menu' as const,
                matchedItemName: 'Pho Ga',
                price: '$15',
                snippet: 'Chicken pho',
                sourceUrl: null,
                sourceLabel: null,
                sourceType: 'official_menu' as const,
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

      // Zero premature local_index expansion on req.refresh=true
      const expansions = events.filter((e) => e.type === 'expansion') as Array<
        Extract<SearchSSEEvent, { type: 'expansion' }>
      >;
      expect(expansions.some((e) => e.searchSource === 'local_index')).toBe(
        false,
      );
      expect(expansions.some((e) => e.searchSource === 'live_pipeline')).toBe(
        true,
      );

      // Live verifier MUST NOT re-verify ChIJ-EXP-A or ChIJ-EXP-B
      expect(liveVerifiedIds).toEqual(['ChIJ-LIVE-NEW-1', 'ChIJ-LIVE-NEW-2']);

      const emittedPlaceIds = events
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e as Extract<SearchSSEEvent, { type: 'restaurant' }>).restaurant.placeId);
      expect(new Set(emittedPlaceIds).size).toBe(emittedPlaceIds.length);
      expect(emittedPlaceIds).toEqual([
        'ChIJ-EXP-A',
        'ChIJ-EXP-B',
        'ChIJ-LIVE-NEW-1',
        'ChIJ-LIVE-NEW-2',
      ]);
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-03 & E2E-33-020: Keep-and-Backfill (minMatches=3) × Top-K CLOSED_PERMANENTLY Backfill
  it('P3-03 / E2E-33-020: CLOSED_PERMANENTLY triggers Pass 2 backfill, drops surviving confirmed < 3 into Keep-and-Backfill, and deduplicates via seenPlaceIds', async () => {
    const tmpDir = createTempDir('dishmap-p3-03-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-03.db');

    createFixtureShardDb(
      dbPath,
      Array.from({ length: 4 }, (_, i) => ({
        id: i + 1,
        name: `Backfill Pho ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.4),
        dishes: [{ rawName: 'Pho Ga' }],
      })),
      { withEmbeddings: false },
    );

    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {
        'ChIJ-BF-1': makeGooglePlaceFixture({
          id: 'ChIJ-BF-1',
          name: 'Backfill Pho 1',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
          businessStatus: 'CLOSED_PERMANENTLY',
        }),
        'ChIJ-BF-2': makeGooglePlaceFixture({
          id: 'ChIJ-BF-2',
          name: 'Backfill Pho 2',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.9),
          businessStatus: 'CLOSED_PERMANENTLY',
        }),
        'ChIJ-BF-3': makeGooglePlaceFixture({
          id: 'ChIJ-BF-3',
          name: 'Backfill Pho 3',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.3),
        }),
        'ChIJ-BF-4': makeGooglePlaceFixture({
          id: 'ChIJ-BF-4',
          name: 'Backfill Pho 4',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.7),
        }),
      };

    const ctrl = createMockPlacesController({ placesById });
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

    const verifiedLiveIds: string[] = [];
    const events: SearchSSEEvent[] = [];

    try {
      await runDishSearchStream(
        {
          query: 'pho ga',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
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
          hydrateOptions: {
            apiKey: 'test-key',
            initialHydrateK: 3,
            fetchImpl: ctrl.fetchFn,
          } as Record<string, unknown>,
          expandDishFn: async () => ({
            expansion: makeDishExpansion({ rawQuery: 'pho ga', canonicalName: 'Pho Ga' }),
            fromCache: true,
          }),
          discoverCandidatesFn: async () => ({
            candidates: [
              makeCandidatePlace({ placeId: 'ChIJ-BF-3', name: 'Backfill Pho 3' }),
              makeCandidatePlace({ placeId: 'ChIJ-BF-LIVE', name: 'Live Backfill Pho' }),
            ],
            placesApiCalls: 1,
            fromCache: false,
          }),
          verifyCandidateWaveFn: (async ({ candidates, onResult }) => {
            verifiedLiveIds.push(...candidates.map((c) => c.placeId));
            const results = candidates.map((c) => ({
              ...c,
              placesHydrated: true,
              evidence: {
                tier: 'confirmed_menu' as const,
                matchedItemName: 'Pho Ga',
                price: '$15',
                snippet: 'Live verified chicken pho',
                sourceUrl: null,
                sourceLabel: null,
                sourceType: 'official_menu' as const,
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

      // Spot #4 was backfilled, surviving confirmed = 2 < 3 -> Keep-and-Backfill ran!
      // ChIJ-BF-3 was deduped via seenPlaceIds seeded inside onHydrated
      expect(verifiedLiveIds).toEqual(['ChIJ-BF-LIVE']);

      const emittedIds = events
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e as Extract<SearchSSEEvent, { type: 'restaurant' }>).restaurant.placeId);
      expect(emittedIds).toEqual(['ChIJ-BF-3', 'ChIJ-BF-4', 'ChIJ-BF-LIVE']);
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-04 & E2E-33-021: All-Closed Tier 0 Fallback × C1 × L5
  it('P3-04 / E2E-33-021: All confirmed_menu CLOSED_PERMANENTLY suppresses premature similar_dish streaming and falls cleanly to live', async () => {
    const tmpDir = createTempDir('dishmap-p3-04-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-04.db');

    createFixtureShardDb(
      dbPath,
      [
        {
          id: 1,
          name: 'Closed Confirmed 1',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
          dishes: [{ rawName: 'Bun Bo Hue' }],
        },
        {
          id: 2,
          name: 'Closed Confirmed 2',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.9),
          dishes: [{ rawName: 'Bun Bo Hue' }],
        },
        {
          id: 3,
          name: 'Warm Similar 1',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.2),
          dishes: [{ rawName: 'Bun Bo Hue Cousin' }],
        },
        {
          id: 4,
          name: 'Warm Similar 2',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.5),
          dishes: [{ rawName: 'Bun Bo Hue Style Soup' }],
        },
      ],
      { withEmbeddings: false },
    );

    const cache = new DishCacheDb(':memory:');
    await seedCacheState(cache, {
      places: [
        makeCachedPlace({
          placeId: 'ChIJ-SIM-3',
          name: 'Warm Similar 1',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.2),
        }),
        makeCachedPlace({
          placeId: 'ChIJ-SIM-4',
          name: 'Warm Similar 2',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.5),
        }),
      ],
      links: [
        { key: 'bay-area:3', googlePlaceId: 'ChIJ-SIM-3' },
        { key: 'bay-area:4', googlePlaceId: 'ChIJ-SIM-4' },
      ],
    });

    const ctrl = createMockPlacesController({
      placesById: {
        'ChIJ-CL-1': makeGooglePlaceFixture({
          id: 'ChIJ-CL-1',
          name: 'Closed Confirmed 1',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
          businessStatus: 'CLOSED_PERMANENTLY',
        }),
        'ChIJ-CL-2': makeGooglePlaceFixture({
          id: 'ChIJ-CL-2',
          name: 'Closed Confirmed 2',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.9),
          businessStatus: 'CLOSED_PERMANENTLY',
        }),
      },
      latencyMs: 15,
    });

    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [
            c.signatureHash,
            c.rawName === 'Bun Bo Hue' ? 'exact' : 'similar',
          ]),
        ),
        modelId: 'test',
        omissions: 0,
      }),
    });

    const events: SearchSSEEvent[] = [];
    try {
      await runDishSearchStream(
        {
          query: 'bun bo hue',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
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
          hydrateOptions: {
            apiKey: 'test-key',
            fetchImpl: ctrl.fetchFn,
          },
          expandDishFn: async () => ({
            expansion: makeDishExpansion({ rawQuery: 'bun bo hue', canonicalName: 'Bún Bò Huế' }),
            fromCache: true,
          }),
          discoverCandidatesFn: async () => ({
            candidates: [
              makeCandidatePlace({
                placeId: 'ChIJ-LIVE-ONLY',
                name: 'Live Operational BBH',
              }),
            ],
            placesApiCalls: 1,
            fromCache: false,
          }),
          verifyCandidateWaveFn: (async ({ candidates, onResult }) => {
            const results = candidates.map((c) => ({
              ...c,
              placesHydrated: true,
              evidence: {
                tier: 'confirmed_menu' as const,
                matchedItemName: 'Bún Bò Huế',
                price: '$16',
                snippet: 'Spicy beef noodle soup',
                sourceUrl: null,
                sourceLabel: null,
                sourceType: 'official_menu' as const,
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

      // Zero premature similar_dish or local_index expansion!
      const emittedIds = events
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e as Extract<SearchSSEEvent, { type: 'restaurant' }>).restaurant.placeId);
      expect(emittedIds).toEqual(['ChIJ-LIVE-ONLY']);
      expect(
        events.some(
          (e) => e.type === 'expansion' && e.searchSource === 'local_index',
        ),
      ).toBe(false);
      expect(events.some((e) => e.type === 'chips')).toBe(false);

      // Both closed links cached as CLOSED_PERMANENTLY
      expect(
        isClosedPermanentlyLink(
          (await cache.getPlaceLink('bay-area:1'))?.googlePlaceId ?? '',
        ),
      ).toBe(true);
      expect(
        isClosedPermanentlyLink(
          (await cache.getPlaceLink('bay-area:2'))?.googlePlaceId ?? '',
        ),
      ).toBe(true);
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-05: #33 L1 FTS Short-Circuit × #32 Top-K + openLate Hours Modifier
  it('P3-05: "pho tai open late" triggers L1 FTS short-circuit (usedVector=false) while bypassing Top-K cap to hydrate & sort late-night first', async () => {
    const tmpDir = createTempDir('dishmap-p3-05-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-05.db');

    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const spots = Array.from({ length: 13 }, (_, i) => {
      const id = i + 1;
      const name = `Late Pho ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.3 + i * 0.2);
      const isLate = id === 12;
      placesById[`ChIJ-P305-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-P305-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
        currentOpeningHours: weekdayHoursForAllDays(
          isLate ? '5:00 PM – 2:30 AM' : '11:00 AM – 9:00 PM',
        ),
        regularOpeningHours: weekdayHoursForAllDays(
          isLate ? '5:00 PM – 2:30 AM' : '11:00 AM – 9:00 PM',
        ),
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [{ rawName: 'Pho Tai', embedding: [100, 0, 0, 0] }],
      };
    });
    createFixtureShardDb(dbPath, spots);

    const embedSpy = vi.fn(async () => ({
      vector: Int8Array.from([100, 0, 0, 0]),
      l2Norm: 100,
    }));
    const ctrl = createMockPlacesController({ placesById });
    const cache = new DishCacheDb(':memory:');
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      embedQueryFn: embedSpy,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact'])),
        modelId: 'test',
        omissions: 0,
      }),
    });

    const events: SearchSSEEvent[] = [];
    try {
      await runDishSearchStream(
        {
          query: 'pho tai open late',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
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
          hydrateOptions: {
            apiKey: 'test-key',
            initialHydrateK: 4,
            fetchImpl: ctrl.fetchFn,
          } as Record<string, unknown>,
        },
      );

      // L1 short-circuited vector scan
      expect(embedSpy).toHaveBeenCalledTimes(0);
      const done = events.find((e) => e.type === 'done') as
        | Extract<SearchSSEEvent, { type: 'done' }>
        | undefined;
      expect(done?.stats.usedVector).toBe(false);

      // Top-K bypassed: all 13 hydrated and late-night #12 ranked FIRST
      const emitted = events
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e as Extract<SearchSSEEvent, { type: 'restaurant' }>).restaurant as ContractVerifiedRestaurant);
      expect(emitted).toHaveLength(13);
      expect(emitted.every((r) => r.placesHydrated === true)).toBe(true);
      expect(emitted[0].placeId).toBe('ChIJ-P305-12');
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-06 & E2E-33-013: #33 L7a Pre-Slice Bucketing × #32 Top-K + Chips
  it('P3-06 / E2E-33-013: L7a 0-FTS 15mi jump buckets before slice, hydrates only bucketed top-K, and keeps chips strictly within bucket', async () => {
    const tmpDir = createTempDir('dishmap-p3-06-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-06.db');

    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const spots = [
      // 3 filler at 2 mi (0 FTS for "khao soi" at 5 mi)
      ...Array.from({ length: 3 }, (_, i) => ({
        id: i + 1,
        name: `Filler ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.5),
        dishes: [{ rawName: 'Burrito' }],
      })),
      // 8 confirmed at 7-9 mi (inside 10 mi)
      ...Array.from({ length: 8 }, (_, i) => {
        const id = 10 + i;
        const name = `Thai Mid ${id}`;
        const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 7 + i * 0.25);
        placesById[`ChIJ-MID-${id}`] = makeGooglePlaceFixture({
          id: `ChIJ-MID-${id}`,
          name,
          lat: pt.lat,
          lng: pt.lng,
        });
        return {
          id,
          name,
          lat: pt.lat,
          lng: pt.lng,
          dishes: [
            {
              rawName: i < 4 ? 'Khao Soi Gai' : 'Khao Soi Beef',
              canonicalName: i < 4 ? 'Khao Soi Gai' : 'Khao Soi Beef',
            },
          ],
        };
      }),
      // 6 confirmed at 12-14 mi (outside 10 mi -> must be trimmed!)
      ...Array.from({ length: 6 }, (_, i) => {
        const id = 30 + i;
        const name = `Thai Far ${id}`;
        const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 12 + i * 0.3);
        placesById[`ChIJ-FAR-${id}`] = makeGooglePlaceFixture({
          id: `ChIJ-FAR-${id}`,
          name,
          lat: pt.lat,
          lng: pt.lng,
        });
        return {
          id,
          name,
          lat: pt.lat,
          lng: pt.lng,
          dishes: [{ rawName: 'Khao Soi Duck', canonicalName: 'Khao Soi Duck' }],
        };
      }),
    ];
    createFixtureShardDb(dbPath, spots, { withEmbeddings: false });

    const ctrl = createMockPlacesController({ placesById });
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

    const radiiSearched: number[] = [];
    const origSearch = index.searchLocalIndex.bind(index);
    vi.spyOn(index, 'searchLocalIndex').mockImplementation((opts) => {
      radiiSearched.push(opts.radiusMiles);
      return origSearch(opts);
    });

    const events: SearchSSEEvent[] = [];
    try {
      await runDishSearchStream(
        {
          query: 'khao soi',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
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
          hydrateOptions: {
            apiKey: 'test-key',
            initialHydrateK: 6,
            fetchImpl: ctrl.fetchFn,
          } as Record<string, unknown>,
        },
      );

      // Jumped directly to 15 mi without scanning 10 mi separately
      expect(radiiSearched.length).toBeLessThanOrEqual(2);
      expect(radiiSearched).not.toEqual([5, 10, 15]);

      const done = events.find((e) => e.type === 'done') as
        | Extract<SearchSSEEvent, { type: 'done' }>
        | undefined;
      expect(done?.effectiveRadiusMiles).toBe(10);
      expect(done?.widened).toBe(true);
      expect(
        events.some(
          (e) => e.type === 'widened' && e.fromMiles === 5 && e.toMiles === 10,
        ),
      ).toBe(true);

      // Only the 8 mid-ring spots emitted (6 hydrated + 2 deferred); zero far spots
      const emitted = events
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e as Extract<SearchSSEEvent, { type: 'restaurant' }>).restaurant as ContractVerifiedRestaurant);
      expect(emitted).toHaveLength(8);
      expect(emitted.filter((r) => r.placesHydrated === true)).toHaveLength(6);
      expect(emitted.filter((r) => r.placesHydrated === false)).toHaveLength(2);
      expect(emitted.every((r) => r.distanceMiles <= 10)).toBe(true);

      // Chips contain ONLY surviving mid-ring placeIds
      const survivingIds = new Set(emitted.map((r) => r.placeId));
      const chipsEv = events.find((e) => e.type === 'chips') as
        | Extract<SearchSSEEvent, { type: 'chips' }>
        | undefined;
      expect(chipsEv?.chips.length).toBeGreaterThanOrEqual(2);
      for (const chip of chipsEv?.chips ?? []) {
        for (const pid of chip.placeIds) {
          expect(survivingIds.has(pid)).toBe(true);
        }
      }
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-07: #33 L4 Annulus Widening × #32 Hydrate Route + Telemetry Delta
  it('P3-07: Widened Tier 0 search registers outer-ring deferred keys in hydrateSessionRegistry & POST /api/places/hydrate updates telemetry', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = [
      // 3 filler at 2 mi (so 5 mi has 0 hits and widens to 10 mi)
      ...Array.from({ length: 3 }, (_, i) => ({
        id: i + 1,
        name: `Filler Inner ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.4),
        dishes: [{ rawName: 'Plain Toast' }],
      })),
      // 8 confirmed at 7-9 mi (widened ring)
      ...Array.from({ length: 8 }, (_, i) => {
        const id = 10 + i;
        const name = `Outer Widen Pho ${id}`;
        const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 7 + i * 0.25);
        placesById[`ChIJ-WID-${id}`] = makeGooglePlaceFixture({
          id: `ChIJ-WID-${id}`,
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
          dishes: [{ rawName: 'Bun Cha' }],
        };
      }),
    ];

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants, options: { withEmbeddings: false } }],
      configOverrides: { localIndexInitialHydrateK: 4 },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'bun cha',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 'p3-widen-hyd-1',
    });

    expect(sse.done?.widened).toBe(true);
    expect(sse.done?.effectiveRadiusMiles).toBe(10);
    const deferred = sse.restaurants.filter((r) => r.placesHydrated === false);
    expect(deferred.length).toBeGreaterThanOrEqual(2);

    const outerKey = deferred[0].indexerRestaurantKey!;
    const hyd = await srv.postHydrate({
      searchId: 'p3-widen-hyd-1',
      keys: [outerKey],
    });
    expect(hyd.status).toBe(200);
    const body = hyd.body as {
      patches: Record<string, { placeId: string; placesHydrated: boolean }>;
    };
    expect(body.patches[outerKey]?.placesHydrated).toBe(true);
    expect(body.patches[outerKey]?.placeId).toMatch(/^ChIJ-WID-/);

    srv.flushTelemetry();
    const trace = await srv.getAdminSearchTrace('p3-widen-hyd-1');
    const run = trace.body.run as Record<string, unknown>;
    expect(Number(run.placesDetailsCalls ?? run.places_details_calls)).toBe(5); // 4 initial + 1 lazy
  });

  // P3-08 & E2E-33-025: #33 L7c Skip-Indexed × Multi-Shard Border Dupes × C1 Reverse-Link Index × Cap-After-Skip
  it('P3-08 / E2E-33-025: L7c uses reverse-link index across border shards, excludes is_addon=1, and applies cap AFTER skipping', async () => {
    const tmpDir = createTempDir('dishmap-p3-08-');
    tempDirs.push(tmpDir);
    const laPath = path.join(tmpDir, 'la.db');
    const ocPath = path.join(tmpDir, 'oc.db');

    const mkDishes = (count: number, addonCount = 0) => [
      ...Array.from({ length: count }, (_, d) => ({
        rawName: `Other Main ${d + 1}`,
        isAddon: 0 as const,
      })),
      ...Array.from({ length: addonCount }, (_, d) => ({
        rawName: `Extra Sauce ${d + 1}`,
        isAddon: 1 as const,
      })),
    ];

    createFixtureShardDb(
      laPath,
      [
        // la:1 has only 2 main dishes, but oc:1 shares ChIJ-BORDER-SKIP with 6 main dishes!
        { id: 1, name: 'Border Spot', ...ORIGIN_LA_OC_BORDER, dishes: mkDishes(2) },
        // la:2 has 4 main + 5 addon -> MUST NOT be skipped!
        {
          id: 2,
          name: 'Addon Heavy Spot',
          ...coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.3),
          dishes: mkDishes(4, 5),
        },
        ...Array.from({ length: 14 }, (_, i) => ({
          id: 3 + i,
          name: `Indexed LA ${3 + i}`,
          ...coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.5 + i * 0.2),
          dishes: mkDishes(6),
        })),
      ],
      { withEmbeddings: false },
    );

    createFixtureShardDb(
      ocPath,
      [
        { id: 1, name: 'Border Spot', ...ORIGIN_LA_OC_BORDER, dishes: mkDishes(6) },
      ],
      { withEmbeddings: false },
    );

    const cache = new DishCacheDb(':memory:');
    await cache.setPlaceLink('la:1', 'ChIJ-BORDER-SKIP');
    await cache.setPlaceLink('oc:1', 'ChIJ-BORDER-SKIP');
    await cache.setPlaceLink('la:2', 'ChIJ-ADDON-KEEP');
    for (let i = 3; i <= 16; i++) {
      await cache.setPlaceLink(`la:${i}`, `ChIJ-IDX-${i}`);
    }

    const index = new LocalMenuIndex({
      shards: [
        { id: 'la', label: 'LA', dbPath: laPath, enabled: true },
        { id: 'oc', label: 'OC', dbPath: ocPath, enabled: true },
      ],
      minCoverageRestaurants: 3,
    });

    const verifiedIds: string[] = [];
    try {
      await runDishSearchStream(
        {
          query: 'ultra rare dish',
          lat: ORIGIN_LA_OC_BORDER.lat,
          lng: ORIGIN_LA_OC_BORDER.lng,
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
              makeCandidatePlace({ placeId: 'ChIJ-BORDER-SKIP', name: 'Border Spot' }),
              ...Array.from({ length: 14 }, (_, i) =>
                makeCandidatePlace({
                  placeId: `ChIJ-IDX-${3 + i}`,
                  name: `Indexed LA ${3 + i}`,
                }),
              ),
              makeCandidatePlace({ placeId: 'ChIJ-ADDON-KEEP', name: 'Addon Heavy Spot' }),
              ...Array.from({ length: 6 }, (_, i) =>
                makeCandidatePlace({
                  placeId: `ChIJ-UNIDX-${i + 1}`,
                  name: `Unindexed Spot ${i + 1}`,
                }),
              ),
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

      // ChIJ-BORDER-SKIP & ChIJ-IDX-3..16 skipped; ChIJ-ADDON-KEEP + all 6 unindexed survive!
      expect(verifiedIds).not.toContain('ChIJ-BORDER-SKIP');
      expect(verifiedIds).toContain('ChIJ-ADDON-KEEP');
      expect(verifiedIds).toHaveLength(7);
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-09 & T3-COAL-06: POST /api/places/hydrate × C1 Coalescing × Telemetry Buffered Delta
  it('P3-09 / T3-COAL-06: Overlapping concurrent POST /api/places/hydrate coalesces shared key and commits exact single-flush telemetry delta', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 10 }, (_, i) => {
      const id = i + 1;
      const name = `Coal Tel Pho ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.3 + i * 0.2);
      placesById[`ChIJ-CT-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-CT-${id}`,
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

    const gateKey8 = createDeferred<void>();
    let gateEnabled = false;
    let pausedKey8 = false;

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants, options: { withEmbeddings: false } }],
      configOverrides: { localIndexInitialHydrateK: 6 },
      mockPlaces: {
        placesById,
        onSearchText: async ({ body }) => {
          if (
            gateEnabled &&
            String(body.textQuery ?? '').includes('Coal Tel Pho 8') &&
            !pausedKey8
          ) {
            pausedKey8 = true;
            await gateKey8.promise;
          }
          return undefined;
        },
      },
    });
    servers.push(srv);

    // Search completes (search_run buffered in SqliteTelemetrySink, NOT flushed yet!)
    const sse = await srv.getSearchSse({
      q: 'pho ga',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 'p3-coal-tel-1',
    });
    expect(sse.done).not.toBeNull();
    srv.mockPlaces.resetCalls();

    // Two concurrent POST /api/places/hydrate overlapping on bay-area:8
    gateEnabled = true;
    const pA = srv.postHydrate({
      searchId: 'p3-coal-tel-1',
      keys: ['bay-area:7', 'bay-area:8'],
    });
    const pB = srv.postHydrate({
      searchId: 'p3-coal-tel-1',
      keys: ['bay-area:8', 'bay-area:9'],
    });

    await sleep(40);
    gateKey8.resolve();
    const [rA, rB] = await Promise.all([pA, pB]);

    expect(rA.status).toBe(200);
    expect(rB.status).toBe(200);

    // Key 8 coalesced -> exactly 3 paid Place Details calls for keys {7, 8, 9}
    expect(srv.mockPlaces.callsByKind('place_details')).toHaveLength(3);

    // Single flush commits buffered search_run INSERT + both hydrate deltas
    srv.flushTelemetry();
    const trace = await srv.getAdminSearchTrace('p3-coal-tel-1');
    const run = trace.body.run as Record<string, unknown>;
    const apiUsage = trace.body.apiUsage as Array<Record<string, unknown>>;

    expect(Number(run.placesDetailsCalls ?? run.places_details_calls)).toBe(9); // 6 initial + 3 lazy
    expect(Number(run.estCostUsd ?? run.est_cost_usd)).toBeCloseTo(0.18, 6);

    const usageSum = apiUsage.reduce(
      (s, u) => s + Number(u.estCostUsd ?? u.est_cost_usd ?? 0),
      0,
    );
    expect(Number(run.estCostUsd ?? run.est_cost_usd)).toBeCloseTo(usageSum, 6);
  });

  // P3-10: Pass 1 ChIJ × Cross-Shard Border Dedupe × CLOSED_PERMANENTLY × C3 Client Module
  it('P3-10: Multi-shard border search + lazy hydrate produces cross-shard ChIJ patch & closedKeys compatible with C3 client module', async () => {
    const clientMod = await loadClientPlacesHydrationModule();
    expect(Object.keys(clientMod).length).toBeGreaterThanOrEqual(3);

    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {
        'ChIJ-BORDER-1': makeGooglePlaceFixture({
          id: 'ChIJ-BORDER-1',
          name: 'Tacos Border Prime',
          ...ORIGIN_LA_OC_BORDER,
          rating: 4.8,
        }),
        'ChIJ-CLOSED-9': makeGooglePlaceFixture({
          id: 'ChIJ-CLOSED-9',
          name: 'Closed Birria Barn',
          ...coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.8),
          businessStatus: 'CLOSED_PERMANENTLY',
        }),
      };

    for (let i = 2; i <= 7; i++) {
      const pt = coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.1 * i);
      placesById[`ChIJ-LA-${i}`] = makeGooglePlaceFixture({
        id: `ChIJ-LA-${i}`,
        name: `Birria House ${i}`,
        lat: pt.lat,
        lng: pt.lng,
      });
    }

    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'la',
          restaurants: [
            {
              id: 1,
              name: 'Tacos Border Prime',
              ...ORIGIN_LA_OC_BORDER,
              dishes: [{ rawName: 'Birria Tacos' }],
            },
            ...Array.from({ length: 6 }, (_, i) => ({
              id: i + 2,
              name: `Birria House ${i + 2}`,
              ...coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.1 * (i + 2)),
              dishes: [{ rawName: 'Birria Tacos' }],
            })),
            {
              id: 9,
              name: 'Closed Birria Barn',
              ...coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.8),
              dishes: [{ rawName: 'Birria Tacos' }],
            },
          ],
          options: { withEmbeddings: false },
        },
        {
          id: 'oc',
          restaurants: [
            // Duplicate of la:1 with slightly different coordinates so LocalMenuIndex keeps both before Places dedupe
            {
              id: 8,
              name: 'Tacos Border Prime OC',
              lat: ORIGIN_LA_OC_BORDER.lat + 0.002,
              lng: ORIGIN_LA_OC_BORDER.lng + 0.002,
              dishes: [{ rawName: 'Birria Tacos' }],
            },
          ],
          options: { withEmbeddings: false },
        },
      ],
      configOverrides: { localIndexInitialHydrateK: 4 },
      mockPlaces: {
        placesById,
        onSearchText: ({ body }) => {
          if (String(body.textQuery ?? '').includes('Tacos Border Prime OC')) {
            return new Response(
              JSON.stringify({ places: [{ id: 'ChIJ-BORDER-1' }] }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return undefined;
        },
      },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'birria tacos',
      lat: ORIGIN_LA_OC_BORDER.lat,
      lng: ORIGIN_LA_OC_BORDER.lng,
      radius: 5,
      searchId: 'p3-border-1',
    });

    const deferred = sse.restaurants.filter((r) => r.placesHydrated === false);
    const keysToHydrate = deferred
      .map((r) => r.indexerRestaurantKey!)
      .filter((k) => k === 'oc:8' || k === 'la:9');

    expect(keysToHydrate.length).toBeGreaterThanOrEqual(1);
    const hyd = await srv.postHydrate({
      searchId: 'p3-border-1',
      keys: keysToHydrate,
    });
    expect(hyd.status).toBe(200);
    const body = hyd.body as {
      patches: Record<string, { placeId: string; placesHydrated: boolean }>;
      closedKeys: string[];
    };
    if (keysToHydrate.includes('oc:8')) {
      expect(body.patches['oc:8']?.placeId).toBe('ChIJ-BORDER-1');
    }
    if (keysToHydrate.includes('la:9')) {
      expect(body.closedKeys).toContain('la:9');
    }
  });

  // P3-11: Full rare-dish fallback waterfall: L7a × L7b × L7c × L7d
  it('P3-11: Rare-dish waterfall combines L7a (0-FTS 15mi) × L7b (collapsed [15] + widened) × L7c (skip-indexed) × L7d (early-stop + accurate nextOffset)', async () => {
    const tmpDir = createTempDir('dishmap-p3-11-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-11.db');

    createFixtureShardDb(
      dbPath,
      Array.from({ length: 5 }, (_, i) => ({
        id: i + 1,
        name: `Indexed Regular ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.4),
        dishes: Array.from({ length: 6 }, (_, d) => ({
          rawName: `Standard Plate ${d + 1}`,
          isAddon: 0 as const,
        })),
      })),
      { withEmbeddings: false },
    );

    const cache = new DishCacheDb(':memory:');
    for (let i = 1; i <= 5; i++) {
      await cache.setPlaceLink(`bay-area:${i}`, `ChIJ-WF-IDX-${i}`);
    }

    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
    });

    const discoverRadii: number[] = [];
    const verifiedOrder: string[] = [];
    const events: SearchSSEEvent[] = [];

    try {
      await runDishSearchStream(
        {
          query: 'cha ca la vong',
          lat: ORIGIN_SAN_JOSE.lat,
          lng: ORIGIN_SAN_JOSE.lng,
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
          expandDishFn: async () => ({
            expansion: makeDishExpansion({
              rawQuery: 'cha ca la vong',
              canonicalName: 'Chả Cá Lã Vọng',
              variants: ['cha ca la vong', 'chả cá lã vọng'],
            }),
            fromCache: true,
          }),
          discoverCandidatesFn: async ({ radiusMiles }) => {
            discoverRadii.push(radiusMiles);
            return {
              candidates: [
                // 5 already-indexed spots -> L7c skips all 5!
                ...Array.from({ length: 5 }, (_, i) =>
                  makeCandidatePlace({
                    placeId: `ChIJ-WF-IDX-${i + 1}`,
                    name: `Indexed Regular ${i + 1}`,
                  }),
                ),
                // 9 unindexed live spots (first 3 have matching reviews -> trigger L7d early-stop at 3!)
                ...Array.from({ length: 9 }, (_, i) =>
                  makeCandidatePlace({
                    placeId: `ChIJ-WF-LIVE-${i + 1}`,
                    name: `Live Hanoi Fish ${i + 1}`,
                    websiteUri: null,
                    reviews:
                      i < 3
                        ? [
                            {
                              text: 'Their cha ca la vong is phenomenal!',
                              rating: 5,
                              relativeTime: '1 week ago',
                            },
                          ]
                        : [],
                  }),
                ),
              ],
              placesApiCalls: 1,
              fromCache: false,
            };
          },
          verifyCandidateWaveFn: (async (params) => {
            verifiedOrder.push(...params.candidates.map((c) => c.placeId));
            return verifyCandidateWave({
              ...params,
              verifyGroundingBatchFn: async (input) => {
                await sleep(30);
                return {
                  matches: new Map(),
                  respondedPlaceIds: new Set(
                    input.candidates.map((b) => b.placeId),
                  ),
                  succeeded: true,
                };
              },
            });
          }) as never,
        },
      );

      // L7b collapsed to single [15] wave and emitted widened event
      expect(discoverRadii).toEqual([15]);
      expect(
        events.some(
          (e) => e.type === 'widened' && e.fromMiles === 5 && e.toMiles === 15,
        ),
      ).toBe(true);

      // L7c skipped all 5 already-indexed spots before verification
      for (let i = 1; i <= 5; i++) {
        expect(verifiedOrder).not.toContain(`ChIJ-WF-IDX-${i}`);
      }
      expect(verifiedOrder).toContain('ChIJ-WF-LIVE-1');

      // L7d early-stopped with accurate hasMore & nextOffset
      const done = events.find((e) => e.type === 'done') as
        | Extract<SearchSSEEvent, { type: 'done' }>
        | undefined;
      expect(done?.widened).toBe(true);
      expect(done?.effectiveRadiusMiles).toBe(15);
      expect(done?.hasMore).toBe(true);
      expect(done?.nextOffset).toBeGreaterThanOrEqual(3);
      expect(done?.nextOffset).toBeLessThan(14);
    } finally {
      index.close();
      cache.close();
    }
  });

  // P3-12: #33 L1 FTS Short-Circuit × #33 L4 Annulus Widening
  it('P3-12: L1 short-circuit at 5 mi followed by L4 widening to 10 mi preserves unscanned inner-ring vector discovery', async () => {
    const tmpDir = createTempDir('dishmap-p3-12-');
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'p3-12.db');

    const spots = [
      // 12 exact FTS hits at 1-3 mi (triggers L1 at 5 mi)
      ...Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        name: `L1 Exact Spot ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2),
        dishes: [{ rawName: 'Pho Tai', embedding: [10, 100, 0, 0] }],
      })),
      // 3 inner-ring vector-only hits at 2 mi
      ...Array.from({ length: 3 }, (_, i) => ({
        id: 20 + i,
        name: `Inner Vec Spot ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.8 + i * 0.15),
        dishes: [
          {
            rawName: `Rare Beef Broth Bowl ${i + 1}`,
            embedding: [120, 0, 0, 0],
          },
        ],
      })),
      // 2 outer-ring vector-only hits at 8 mi
      ...Array.from({ length: 2 }, (_, i) => ({
        id: 30 + i,
        name: `Outer Vec Spot ${i + 1}`,
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 8.0 + i * 0.3),
        dishes: [
          {
            rawName: `Outer Beef Broth Bowl ${i + 1}`,
            embedding: [115, 0, 0, 0],
          },
        ],
      })),
    ];
    createFixtureShardDb(dbPath, spots);

    const cache = new DishCacheDb(':memory:');
    const embedSpy = vi.fn(async () => ({
      vector: Int8Array.from([120, 0, 0, 0]),
      l2Norm: 120,
    }));
    const index = new LocalMenuIndex({
      dbPath,
      shardId: 'bay-area',
      minCoverageRestaurants: 3,
      embedQueryFn: embedSpy,
      hydeFn: async () => ({
        hydeText: 'rare beef broth bowl',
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
      const scanState = {
        scannedRestaurantKeys: new Set<string>(),
        scannedCountByShard: new Map<string, number>(),
        priorVectorRanked: [],
        vectorCacheKey: null,
        queryVector: null,
        hydeText: null,
        canonicalTitle: null,
        vectorScanCapped: false,
      };
      const searchFn = index.searchLocalIndex.bind(index) as (
        o: Record<string, unknown>,
      ) => Promise<{
        ftsShortCircuited?: boolean;
        usedVector: boolean;
        restaurants: Array<{ name: string }>;
      }>;

      const step1 = await searchFn({
        query: 'pho tai',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 5,
        cache,
        scanState,
      });
      expect(step1.ftsShortCircuited).toBe(true);
      expect(step1.usedVector).toBe(false);
      expect(scanState.scannedRestaurantKeys.size).toBe(0);
      expect(embedSpy).toHaveBeenCalledTimes(0);

      // Step 2: non-hours modifier disables L1 while reusing scanState -> scans BOTH inner & outer rings
      const step2 = await searchFn({
        query: 'spicy pho tai',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radiusMiles: 10,
        cache,
        scanState,
      });
      expect(step2.usedVector).toBe(true);
      expect(embedSpy).toHaveBeenCalledTimes(1);
      expect(scanState.scannedRestaurantKeys.size).toBe(17);
      const names = step2.restaurants.map((r) => r.name);
      expect(names.some((n) => n.startsWith('Inner Vec Spot'))).toBe(true);
      expect(names.some((n) => n.startsWith('Outer Vec Spot'))).toBe(true);
    } finally {
      index.close();
      cache.close();
    }
  });
});
