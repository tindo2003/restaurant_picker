import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_SSE_EVENT_TYPES,
  type ContractPlacesHydrateResponse,
} from './helpers/contracts.js';
import {
  coordAtMilesNorth,
  ORIGIN_LA_OC_BORDER,
  ORIGIN_SAN_JOSE,
  ORIGIN_SAN_MATEO,
} from './helpers/fixtureDb.js';
import {
  makeGooglePlaceFixture,
  weekdayHoursForAllDays,
} from './helpers/mockPlacesFetch.js';
import { startE2ETestServer, type E2ETestServer } from './helpers/testServer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

describe('Tier 4 — Real-World End-to-End Application Scenarios', () => {
  const servers: E2ETestServer[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
    }
  });

  // =========================================================================
  // S4-01: Cold -> Lazy Scroll -> Filter -> Warm Repeat (San Jose Dense Dish)
  // =========================================================================
  it('S4-01: Cold -> Lazy Scroll -> Filter -> Warm Repeat ("pho ga" in San Jose over real HTTP SSE + POST /api/places/hydrate + Telemetry)', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 15 }, (_, i) => {
      const id = i + 1;
      const name = `San Jose Pho Ga ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.25 + i * 0.22);
      placesById[`ChIJ-SJ-PG-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-SJ-PG-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
        rating: id % 3 === 0 ? 3.7 : 4.6,
        userRatingCount: 150 + id * 10,
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [
          {
            rawName: i % 2 === 0 ? 'Pho Ga' : 'Pho Ga Dac Biet',
            canonicalName: i % 2 === 0 ? 'Pho Ga' : 'Pho Ga Dac Biet',
            embedding: [100, 10, 0, 0],
          },
        ],
      };
    });

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants }],
      configOverrides: { localIndexInitialHydrateK: 6 },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    // Search 1 (Cold): L1 short-circuits vector scan; Top-K hydrates 6 ($0.12), defers 9
    const search1 = await srv.getSearchSse({
      q: 'pho ga',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 's4-01-cold',
    });

    expect(search1.status).toBe(200);
    expect(search1.contentType).toContain('text/event-stream');
    expect(search1.done).not.toBeNull();
    expect(search1.done?.stats.usedVector).toBe(false);
    expect(search1.restaurants).toHaveLength(15);

    const initialHydrated = search1.restaurants.filter(
      (r) => r.placesHydrated === true,
    );
    const deferred = search1.restaurants.filter(
      (r) => r.placesHydrated === false,
    );
    expect(initialHydrated).toHaveLength(6);
    expect(deferred).toHaveLength(9);

    // Verify zero legacy $0.035 Enterprise Text Search calls; strictly 6 IDs Only + 6 Place Details
    expect(srv.mockPlaces.callsByKind('search_enterprise')).toHaveLength(0);
    expect(srv.mockPlaces.callsByKind('search_ids_only')).toHaveLength(6);
    expect(srv.mockPlaces.callsByKind('place_details')).toHaveLength(6);

    // User scrolls down -> batch of 6 lazy hydrated
    const deferredKeys = deferred.map((r) => r.indexerRestaurantKey!);
    const scrollBatch = await srv.postHydrate({
      searchId: 's4-01-cold',
      keys: deferredKeys.slice(0, 6),
    });
    expect(scrollBatch.status).toBe(200);
    const scrollBody = scrollBatch.body as ContractPlacesHydrateResponse;
    expect(Object.keys(scrollBody.patches)).toHaveLength(6);
    for (const k of deferredKeys.slice(0, 6)) {
      expect(scrollBody.patches[k]?.placesHydrated).toBe(true);
    }

    // User toggles 4.0+ stars + Open now -> remaining 3 lazy hydrated
    const filterBatch = await srv.postHydrate({
      searchId: 's4-01-cold',
      keys: deferredKeys.slice(6, 9),
    });
    expect(filterBatch.status).toBe(200);
    const filterBody = filterBatch.body as ContractPlacesHydrateResponse;
    expect(Object.keys(filterBody.patches)).toHaveLength(3);

    // Single flush commits search_run INSERT + both hydrate deltas accurately ($0.30, 15 details)
    srv.flushTelemetry();
    const trace1 = await srv.getAdminSearchTrace('s4-01-cold');
    expect(trace1.status).toBe(200);
    const run1 = trace1.body.run as Record<string, unknown>;
    expect(Number(run1.placesDetailsCalls ?? run1.places_details_calls)).toBe(15);
    expect(Number(run1.placesReconcileCalls ?? run1.places_reconcile_calls)).toBe(
      0,
    );
    expect(Number(run1.estCostUsd ?? run1.est_cost_usd)).toBeCloseTo(0.3, 6);

    // Search 2 (Warm repeat < 6h): 100% Pass 1 $0 SQLite hits, 0 Places calls, all 15 hydrated!
    srv.mockPlaces.resetCalls();
    const search2 = await srv.getSearchSse({
      q: 'pho ga',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 's4-01-warm',
    });

    expect(search2.status).toBe(200);
    expect(search2.restaurants).toHaveLength(15);
    expect(search2.restaurants.every((r) => r.placesHydrated === true)).toBe(true);
    expect(srv.mockPlaces.calls).toHaveLength(0);
    expect(search2.done?.stats.placesApiCalls).toBe(0);
  });

  // =========================================================================
  // S4-02: Late-Night Craving ("bun bo hue open late")
  // =========================================================================
  it('S4-02: Late-night craving ("bun bo hue open late") bypasses Top-K, sorts 2:00 AM spot first, and bills $0.020/spot', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 10 }, (_, i) => {
      const id = i + 1;
      const name = `BBH Kitchen ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.3 + i * 0.25);
      const isLate = id === 8;
      placesById[`ChIJ-BBH-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-BBH-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
        currentOpeningHours: weekdayHoursForAllDays(
          isLate ? '5:00 PM – 2:00 AM' : '11:00 AM – 9:00 PM',
        ),
        regularOpeningHours: weekdayHoursForAllDays(
          isLate ? '5:00 PM – 2:00 AM' : '11:00 AM – 9:00 PM',
        ),
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [{ rawName: 'Bun Bo Hue', canonicalName: 'Bun Bo Hue' }],
      };
    });

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants, options: { withEmbeddings: false } }],
      configOverrides: { localIndexInitialHydrateK: 6 },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'bun bo hue open late',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 's4-02-late',
    });

    expect(sse.status).toBe(200);
    expect(sse.restaurants).toHaveLength(10);
    expect(sse.restaurants.every((r) => r.placesHydrated === true)).toBe(true);
    expect(sse.restaurants[0].placeId).toBe('ChIJ-BBH-8');

    expect(srv.mockPlaces.callsByKind('search_enterprise')).toHaveLength(0);
    expect(srv.mockPlaces.callsByKind('place_details')).toHaveLength(10);

    srv.flushTelemetry();
    const trace = await srv.getAdminSearchTrace('s4-02-late');
    const run = trace.body.run as Record<string, unknown>;
    expect(Number(run.placesDetailsCalls ?? run.places_details_calls)).toBe(10);
    expect(Number(run.estCostUsd ?? run.est_cost_usd)).toBeCloseTo(0.2, 6);
  });

  // =========================================================================
  // S4-03: Sparse Dish with Widening + CLOSED_PERMANENTLY + Keep-and-Backfill
  // =========================================================================
  it('S4-03: Sparse dish ("cha ca la vong") widens 5 -> 15 mi, filters CLOSED_PERMANENTLY, and runs Keep-and-Backfill over collapsed [15] live wave', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {
        'ChIJ-CCLV-1': makeGooglePlaceFixture({
          id: 'ChIJ-CCLV-1',
          name: 'Hanoi Grill 1',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 11.0),
        }),
        'ChIJ-CCLV-2': makeGooglePlaceFixture({
          id: 'ChIJ-CCLV-2',
          name: 'Hanoi Grill 2',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 12.0),
        }),
        'ChIJ-CCLV-CLOSED': makeGooglePlaceFixture({
          id: 'ChIJ-CCLV-CLOSED',
          name: 'Closed Hanoi Spot',
          ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 13.0),
          businessStatus: 'CLOSED_PERMANENTLY',
        }),
      };

    const liveSearchCandidates = [
      // Duplicate of Tier 0 ChIJ-CCLV-1 -> MUST be deduped via seenPlaceIds!
      makeGooglePlaceFixture({
        id: 'ChIJ-CCLV-1',
        name: 'Hanoi Grill 1',
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 11.0),
        reviews: [
          {
            text: { text: 'Amazing cha ca la vong!' },
            rating: 5,
            relativePublishTimeDescription: '1 week ago',
          },
        ],
      }),
      makeGooglePlaceFixture({
        id: 'ChIJ-CCLV-LIVE-A',
        name: 'Live Cha Ca Kitchen A',
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 6.0),
        websiteUri: undefined,
        reviews: [
          {
            text: { text: 'Best cha ca la vong in San Jose!' },
            rating: 5,
            relativePublishTimeDescription: '2 weeks ago',
          },
        ],
      }),
      makeGooglePlaceFixture({
        id: 'ChIJ-CCLV-LIVE-B',
        name: 'Live Cha Ca Kitchen B',
        ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 8.0),
        websiteUri: undefined,
        reviews: [
          {
            text: { text: 'Authentic cha ca la vong with dill and turmeric fish.' },
            rating: 5,
            relativePublishTimeDescription: '3 weeks ago',
          },
        ],
      }),
    ];

    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: [
            // 3 filler spots at 2 mi so San Jose is in indexed coverage
            ...Array.from({ length: 3 }, (_, i) => ({
              id: i + 1,
              name: `Inner Filler ${i + 1}`,
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1 + i * 0.4),
              dishes: [{ rawName: 'Sandwich' }],
            })),
            // 2 operational + 1 CLOSED_PERMANENTLY at 11-13 mi
            {
              id: 10,
              name: 'Hanoi Grill 1',
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 11.0),
              dishes: [{ rawName: 'Cha Ca La Vong' }],
            },
            {
              id: 11,
              name: 'Hanoi Grill 2',
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 12.0),
              dishes: [{ rawName: 'Cha Ca La Vong' }],
            },
            {
              id: 12,
              name: 'Closed Hanoi Spot',
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 13.0),
              dishes: [{ rawName: 'Cha Ca La Vong' }],
            },
          ],
          options: { withEmbeddings: false },
        },
      ],
      mockPlaces: { placesById, liveSearchCandidates },
    });
    servers.push(srv);

    const sse = await srv.getSearchSse({
      q: 'cha ca la vong',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 's4-03-sparse',
    });

    expect(sse.status).toBe(200);
    expect(sse.done?.widened).toBe(true);
    expect(sse.done?.effectiveRadiusMiles).toBe(15);
    expect(sse.widened.length).toBeGreaterThanOrEqual(1);

    const ids = sse.restaurants.map((r) => r.placeId);
    // Zero duplicates and closed spot filtered out
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain('ChIJ-CCLV-CLOSED');
    expect(ids).toContain('ChIJ-CCLV-1');
    expect(ids).toContain('ChIJ-CCLV-2');
    expect(ids).toContain('ChIJ-CCLV-LIVE-A');
    expect(ids).toContain('ChIJ-CCLV-LIVE-B');

    srv.flushTelemetry();
    const trace = await srv.getAdminSearchTrace('s4-03-sparse');
    const run = trace.body.run as Record<string, unknown>;
    expect(run.searchSource ?? run.search_source).toBe('hybrid_backfill');
  });

  // =========================================================================
  // S4-04: Non-Indexed City (San Mateo) Progressive Widening + Load More
  // =========================================================================
  it('S4-04: Non-indexed city (San Mateo) progressive widening + early-stop + Load More recovery', async () => {
    const liveCandidates = Array.from({ length: 12 }, (_, i) => {
      const pt = coordAtMilesNorth(ORIGIN_SAN_MATEO, 1 + i * 0.3);
      return makeGooglePlaceFixture({
        id: `ChIJ-SM-SC-${i + 1}`,
        name: `San Mateo Crab Soup ${i + 1}`,
        lat: pt.lat,
        lng: pt.lng,
        websiteUri: undefined,
        reviews:
          i < 4
            ? [
                {
                  text: { text: 'The sup cua crab soup here is amazing!' },
                  rating: 5,
                  relativePublishTimeDescription: '1 week ago',
                },
              ]
            : [],
      });
    });

    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: [
            // Strictly in San Jose (~28 mi away) so San Mateo is outside coverage
            ...Array.from({ length: 3 }, (_, i) => ({
              id: i + 1,
              name: `SJ Only ${i + 1}`,
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5 + i * 0.2),
              dishes: [{ rawName: 'Pho' }],
            })),
          ],
          options: { withEmbeddings: false },
        },
      ],
      mockPlaces: { liveSearchCandidates: liveCandidates },
    });
    servers.push(srv);

    const wave1 = await srv.getSearchSse({
      q: 'sup cua',
      lat: ORIGIN_SAN_MATEO.lat,
      lng: ORIGIN_SAN_MATEO.lng,
      radius: 5,
      offset: 0,
      searchId: 's4-04-w1',
    });

    expect(wave1.status).toBe(200);
    expect(wave1.done).not.toBeNull();
    expect(wave1.restaurants.length).toBeGreaterThanOrEqual(3);
    expect(wave1.restaurants.every((r) => r.placesHydrated === true)).toBe(true);
    expect(wave1.done!.hasMore).toBe(true);
    expect(wave1.done!.nextOffset).toBeGreaterThanOrEqual(3);
    expect(wave1.done!.nextOffset).toBeLessThan(12);

    // Load More resumes cleanly from nextOffset
    const wave2 = await srv.getSearchSse({
      q: 'sup cua',
      lat: ORIGIN_SAN_MATEO.lat,
      lng: ORIGIN_SAN_MATEO.lng,
      radius: wave1.done!.effectiveRadiusMiles,
      offset: wave1.done!.nextOffset,
      searchId: 's4-04-w2',
    });
    expect(wave2.status).toBe(200);
    expect(wave2.done).not.toBeNull();
    expect(wave2.restaurants.length).toBeGreaterThan(0);
  });

  // =========================================================================
  // S4-05: Multi-Shard Border Duplicate + Lazy Hydration + Restart Recovery + Disconnect
  // =========================================================================
  it('S4-05: Multi-shard LA/OC border search + lazy hydrate + unknown searchId $0 restart recovery + mid-stream disconnect cleanup', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {
        'ChIJ-LAOC-1': makeGooglePlaceFixture({
          id: 'ChIJ-LAOC-1',
          name: 'Border Birria King',
          ...ORIGIN_LA_OC_BORDER,
          rating: 4.8,
        }),
      };
    for (let i = 2; i <= 7; i++) {
      const pt = coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.2 * i);
      placesById[`ChIJ-LAOC-${i}`] = makeGooglePlaceFixture({
        id: `ChIJ-LAOC-${i}`,
        name: `Border Birria ${i}`,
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
              name: 'Border Birria King',
              ...ORIGIN_LA_OC_BORDER,
              dishes: [{ rawName: 'Birria Tacos' }],
            },
            ...Array.from({ length: 6 }, (_, i) => ({
              id: i + 2,
              name: `Border Birria ${i + 2}`,
              ...coordAtMilesNorth(ORIGIN_LA_OC_BORDER, 0.2 * (i + 2)),
              dishes: [{ rawName: 'Birria Tacos' }],
            })),
          ],
          options: { withEmbeddings: false },
        },
        {
          id: 'oc',
          restaurants: [
            {
              id: 75,
              name: 'Border Birria King OC',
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
          if (String(body.textQuery ?? '').includes('Border Birria King OC')) {
            return new Response(
              JSON.stringify({ places: [{ id: 'ChIJ-LAOC-1' }] }),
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
      searchId: 's4-05-border',
    });
    expect(sse.status).toBe(200);

    // Hydrate oc:75 -> resolves to ChIJ-LAOC-1 (border collision patch for client dedupe)
    const hyd = await srv.postHydrate({
      searchId: 's4-05-border',
      keys: ['oc:75'],
    });
    expect(hyd.status).toBe(200);
    const body = hyd.body as ContractPlacesHydrateResponse;
    expect(body.patches['oc:75']?.placeId).toBe('ChIJ-LAOC-1');

    // Post-restart unknown searchId: serves warm cached key at $0, zero upstream Places calls
    srv.mockPlaces.resetCalls();
    const afterRestart = await srv.postHydrate({
      searchId: 'stale-tab-after-restart',
      keys: ['la:1', 'la:7'],
    });
    expect(afterRestart.status).toBe(200);
    expect(srv.mockPlaces.calls).toHaveLength(0);
    const restartBody = afterRestart.body as ContractPlacesHydrateResponse;
    expect(restartBody.patches['la:1']?.placeId).toBe('ChIJ-LAOC-1');
    expect(restartBody.patches['la:1']?.placesHydrated).toBe(true);

    // Mid-stream client disconnect cleanup (zero unhandled rejections)
    const ac = new AbortController();
    await expect(
      srv.getSearchSse(
        {
          q: 'birria tacos',
          lat: ORIGIN_LA_OC_BORDER.lat,
          lng: ORIGIN_LA_OC_BORDER.lng,
          radius: 5,
          searchId: 's4-05-abort',
        },
        {
          signal: ac.signal,
          onEvent: () => {
            ac.abort();
          },
        },
      ),
    ).rejects.toThrow();
  });

  // =========================================================================
  // S4-06: Security / Abuse Hardening & Canary Telemetry Isolation
  // =========================================================================
  it('S4-06: Abuse / security probes (400, forged searchId $0, 429 burst) & canary telemetry isolation (telemetry=0 & x-dishmap-canary: 1)', async () => {
    const srv = await startE2ETestServer({
      shards: [
        {
          id: 'bay-area',
          restaurants: [
            {
              id: 1,
              name: 'Canary Pho',
              ...ORIGIN_SAN_JOSE,
              dishes: [{ rawName: 'Pho Ga' }],
            },
            {
              id: 2,
              name: 'Canary Pho Two',
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.5),
              dishes: [{ rawName: 'Pho Ga' }],
            },
            {
              id: 3,
              name: 'Canary Pho Three',
              ...coordAtMilesNorth(ORIGIN_SAN_JOSE, 1.0),
              dishes: [{ rawName: 'Pho Ga' }],
            },
          ],
          options: { withEmbeddings: false },
        },
      ],
      mockPlaces: {
        placesById: {
          'ChIJ-CAN-S4-1': makeGooglePlaceFixture({
            id: 'ChIJ-CAN-S4-1',
            name: 'Canary Pho',
            ...ORIGIN_SAN_JOSE,
          }),
        },
      },
    });
    servers.push(srv);

    // 1. Canary search leaves ZERO rows in telemetry
    const canarySse = await srv.getSearchSse(
      {
        q: 'pho ga',
        lat: ORIGIN_SAN_JOSE.lat,
        lng: ORIGIN_SAN_JOSE.lng,
        radius: 5,
        searchId: 's4-06-canary',
        telemetry: 0,
      },
      { headers: { 'x-dishmap-canary': '1' } },
    );
    expect(canarySse.status).toBe(200);
    srv.flushTelemetry();
    const canaryTrace = await srv.getAdminSearchTrace('s4-06-canary');
    expect(canaryTrace.status).toBe(404);

    // 2. Abuse probes
    srv.mockPlaces.resetCalls();
    const badTooMany = await srv.postHydrate({
      searchId: 'forged',
      keys: Array.from({ length: 12 }, (_, i) => `bay-area:${i + 1}`),
    });
    expect(badTooMany.status).toBe(400);

    const badMalformed = await srv.postHydrate({
      searchId: 'forged',
      keys: ['../../etc/passwd:1'],
    });
    expect(badMalformed.status).toBe(400);

    const forgedRes = await srv.postHydrate({
      searchId: 'forged-never-existed',
      keys: ['bay-area:1', 'bay-area:2'],
    });
    expect(forgedRes.status).toBe(200);
    expect(srv.mockPlaces.calls).toHaveLength(0);

    // 3. Burst triggers 429
    let hit429 = false;
    for (let i = 0; i < 150; i++) {
      const r = await srv.postHydrate({
        searchId: 'forged-burst',
        keys: ['bay-area:1'],
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
    expect(srv.mockPlaces.calls).toHaveLength(0);
  });

  // =========================================================================
  // S4-07: Explicit Exclusions Guard Over Live HTTP SSE Stream
  // =========================================================================
  it('S4-07: Live HTTP SSE stream emits zero L6 events (restaurant_update/restaurant_remove), keeps 6h TTL (no C4), and sends full Enterprise Details FieldMask (no C5)', async () => {
    const placesById: Record<string, ReturnType<typeof makeGooglePlaceFixture>> =
      {};
    const restaurants = Array.from({ length: 8 }, (_, i) => {
      const id = i + 1;
      const name = `Exclusion Pho ${id}`;
      const pt = coordAtMilesNorth(ORIGIN_SAN_JOSE, 0.3 + i * 0.25);
      placesById[`ChIJ-EX-${id}`] = makeGooglePlaceFixture({
        id: `ChIJ-EX-${id}`,
        name,
        lat: pt.lat,
        lng: pt.lng,
      });
      return {
        id,
        name,
        lat: pt.lat,
        lng: pt.lng,
        dishes: [{ rawName: 'Pho Tai' }],
      };
    });

    const srv = await startE2ETestServer({
      shards: [{ id: 'bay-area', restaurants, options: { withEmbeddings: false } }],
      configOverrides: { localIndexInitialHydrateK: 4 },
      mockPlaces: { placesById },
    });
    servers.push(srv);

    expect(srv.config.placesHydrationTtlMs).toBe(6 * 60 * 60 * 1000);

    const sse = await srv.getSearchSse({
      q: 'pho tai',
      lat: ORIGIN_SAN_JOSE.lat,
      lng: ORIGIN_SAN_JOSE.lng,
      radius: 5,
      searchId: 's4-07-excl',
    });

    expect(sse.status).toBe(200);
    expect(sse.events.length).toBeGreaterThan(0);
    for (const ev of sse.events) {
      expect(ALLOWED_SSE_EVENT_TYPES.has(ev.type)).toBe(true);
    }

    const detailsCalls = srv.mockPlaces.callsByKind('place_details');
    expect(detailsCalls.length).toBeGreaterThan(0);
    const fields = (detailsCalls[0].fieldMask ?? '')
      .split(',')
      .map((s) => s.trim());
    expect(fields).toContain('rating');
    expect(fields).toContain('currentOpeningHours');
    expect(fields).toContain('nationalPhoneNumber');
    expect(fields).not.toContain('reviews');
    expect(fields).not.toContain('photos');
  });

  // =========================================================================
  // S4-08: Offline Tier 0 Eval Baseline Ratchet (npm run eval:tier0:ci)
  // =========================================================================
  it(
    'S4-08: Offline Tier 0 eval baseline ratchet (npm run eval:tier0:ci) exits 0 with zero regressions',
    () => {
      const output = execFileSync('npm', ['run', 'eval:tier0:ci'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(output).toBeTruthy();
    },
    60_000,
  );
});
