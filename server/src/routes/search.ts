import crypto from 'node:crypto';
import { Router } from 'express';
import type {
  ExpandResponse,
  PlacesHydrateResponse,
  SearchSSEEvent,
  SearchStats,
} from '../../../shared/types.js';
import { config } from '../config.js';
import { getCacheDb, type TelemetryDishSnapshot } from '../db/cache.js';
import {
  getActiveBedrockUsage,
  runWithBedrockUsageScope,
} from '../services/bedrock.js';
import { expandDishQuery } from '../services/dishExpander.js';
import { getLocalMenuIndex } from '../services/localMenuIndex.js';
import { hydrateLocalRestaurantsByKeys } from '../services/placesHydrator.js';
import { runDishSearchStream } from '../services/searchEngine.js';
import {
  createTelemetryContext,
  generateSearchId,
  roundCoarseCoord,
  runWithTelemetryContext,
  sanitizeId,
  type TelemetryRequestContext,
} from '../telemetry/context.js';
import { roundUsd } from '../telemetry/pricing.js';
import {
  decrementActiveSseStreams,
  getSqliteTelemetrySink,
  getTelemetrySink,
  incrementActiveSseStreams,
} from '../telemetry/sink.js';
import type {
  TelemetryCacheTable,
  TelemetrySearchSource,
} from '../telemetry/types.js';
import { normalizeText } from '../utils/text.js';
import { createMemoryRateLimiter } from './telemetry.js';

export const searchRouter = Router();

interface ExpandTelemetryCarryOver {
  recordedAt: number;
  estCostUsd: number;
  bedrockCalls: number;
  bedrockInputTokens: number;
  bedrockOutputTokens: number;
  geminiCalls: number;
  cacheHits: number;
  cacheMisses: number;
  cacheBreakdown: Partial<
    Record<TelemetryCacheTable, { hits: number; misses: number }>
  >;
}

const EXPAND_CARRYOVER_TTL_MS = 15 * 60 * 1000;
const EXPAND_CARRYOVER_MAX_ENTRIES = 500;
const expandCarryOver = new Map<string, ExpandTelemetryCarryOver>();

function storeExpandCarryOver(ctx: TelemetryRequestContext): void {
  const now = Date.now();
  // Prune expired or oldest entries when bounded cap is approached
  if (expandCarryOver.size >= EXPAND_CARRYOVER_MAX_ENTRIES) {
    for (const [key, val] of expandCarryOver.entries()) {
      if (now - val.recordedAt > EXPAND_CARRYOVER_TTL_MS) {
        expandCarryOver.delete(key);
      }
    }
    if (expandCarryOver.size >= EXPAND_CARRYOVER_MAX_ENTRIES) {
      const oldestKey = expandCarryOver.keys().next().value;
      if (oldestKey) expandCarryOver.delete(oldestKey);
    }
  }

  const prev = expandCarryOver.get(ctx.searchId);
  const mergedBreakdown: Partial<
    Record<TelemetryCacheTable, { hits: number; misses: number }>
  > = { ...(prev?.cacheBreakdown ?? {}) };
  for (const [tbl, counts] of Object.entries(ctx.cacheBreakdown) as Array<
    [TelemetryCacheTable, { hits: number; misses: number }]
  >) {
    const existing = mergedBreakdown[tbl] ?? { hits: 0, misses: 0 };
    mergedBreakdown[tbl] = {
      hits: existing.hits + counts.hits,
      misses: existing.misses + counts.misses,
    };
  }

  expandCarryOver.set(ctx.searchId, {
    recordedAt: now,
    estCostUsd: roundUsd((prev?.estCostUsd ?? 0) + ctx.estCostUsd),
    bedrockCalls: (prev?.bedrockCalls ?? 0) + ctx.bedrockCalls,
    bedrockInputTokens: (prev?.bedrockInputTokens ?? 0) + ctx.bedrockInputTokens,
    bedrockOutputTokens: (prev?.bedrockOutputTokens ?? 0) + ctx.bedrockOutputTokens,
    geminiCalls: (prev?.geminiCalls ?? 0) + ctx.geminiCalls,
    cacheHits: (prev?.cacheHits ?? 0) + ctx.cacheHits,
    cacheMisses: (prev?.cacheMisses ?? 0) + ctx.cacheMisses,
    cacheBreakdown: mergedBreakdown,
  });
}

function applyExpandCarryOver(ctx: TelemetryRequestContext): void {
  const entry = expandCarryOver.get(ctx.searchId);
  if (!entry) return;
  expandCarryOver.delete(ctx.searchId);
  if (Date.now() - entry.recordedAt > EXPAND_CARRYOVER_TTL_MS) return;

  ctx.estCostUsd = roundUsd(ctx.estCostUsd + entry.estCostUsd);
  ctx.bedrockCalls += entry.bedrockCalls;
  ctx.bedrockInputTokens += entry.bedrockInputTokens;
  ctx.bedrockOutputTokens += entry.bedrockOutputTokens;
  ctx.geminiCalls += entry.geminiCalls;
  ctx.cacheHits += entry.cacheHits;
  ctx.cacheMisses += entry.cacheMisses;

  for (const [tbl, counts] of Object.entries(entry.cacheBreakdown) as Array<
    [TelemetryCacheTable, { hits: number; misses: number }]
  >) {
    const existing = ctx.cacheBreakdown[tbl] ?? { hits: 0, misses: 0 };
    ctx.cacheBreakdown[tbl] = {
      hits: existing.hits + counts.hits,
      misses: existing.misses + counts.misses,
    };
  }
}

const inFlightSearchIds = new Set<string>();

function resolveNonCollidingSearchId(
  incoming: string | null,
  reserveForSearch = false,
): string {
  const sqlite = getSqliteTelemetrySink();
  let resolved = incoming || generateSearchId();
  while (
    inFlightSearchIds.has(resolved) ||
    (sqlite ? sqlite.hasSearchRun(resolved) : false)
  ) {
    resolved = generateSearchId();
  }
  if (reserveForSearch) {
    inFlightSearchIds.add(resolved);
  }
  return resolved;
}

// Lightweight in-memory per-IP rate limiter for click beacons (IPs are NEVER persisted to SQLite)
const CLICK_RATE_WINDOW_MS = 60_000;
const CLICK_RATE_MAX_PER_WINDOW = 60;
const clickRateBuckets = new Map<string, { count: number; resetAt: number }>();

function allowClickBeacon(ipKey: string): boolean {
  const now = Date.now();
  if (clickRateBuckets.size > 4096) {
    for (const [k, b] of clickRateBuckets.entries()) {
      if (now >= b.resetAt) clickRateBuckets.delete(k);
    }
  }
  const existing = clickRateBuckets.get(ipKey);
  if (!existing || now >= existing.resetAt) {
    clickRateBuckets.set(ipKey, { count: 1, resetAt: now + CLICK_RATE_WINDOW_MS });
    return true;
  }
  if (existing.count >= CLICK_RATE_MAX_PER_WINDOW) {
    return false;
  }
  existing.count += 1;
  return true;
}

interface HydrateSessionRecord {
  allowedKeys: Set<string>;
  hydratedCount: number;
  createdAt: number;
}

const HYDRATE_SESSION_TTL_MS = 30 * 60 * 1000;
const HYDRATE_SESSION_MAX_ENTRIES = 500;
const HYDRATE_KEY_REGEX = /^([a-z0-9_-]+):(\d+)$/i;
const HYDRATE_MAX_KEYS_PER_REQUEST = 10;
const hydrateSessionRegistry = new Map<string, HydrateSessionRecord>();
const hydrateRateLimiter = createMemoryRateLimiter(30, 60_000);

function registerHydrateSession(searchId: string, keys: string[]): void {
  const now = Date.now();
  if (hydrateSessionRegistry.size >= HYDRATE_SESSION_MAX_ENTRIES) {
    for (const [k, entry] of hydrateSessionRegistry.entries()) {
      if (now - entry.createdAt > HYDRATE_SESSION_TTL_MS) {
        hydrateSessionRegistry.delete(k);
      }
    }
    if (hydrateSessionRegistry.size >= HYDRATE_SESSION_MAX_ENTRIES) {
      const oldestKey = hydrateSessionRegistry.keys().next().value;
      if (oldestKey !== undefined) {
        hydrateSessionRegistry.delete(oldestKey);
      }
    }
  }

  const existing = hydrateSessionRegistry.get(searchId);
  const allowedKeys = existing ? existing.allowedKeys : new Set<string>();
  for (const key of keys) {
    const trimmed = key.trim().toLowerCase();
    if (HYDRATE_KEY_REGEX.test(trimmed)) {
      allowedKeys.add(trimmed);
    }
  }
  hydrateSessionRegistry.set(searchId, {
    allowedKeys,
    hydratedCount: existing?.hydratedCount ?? 0,
    createdAt: existing?.createdAt ?? now,
  });
}

function updateHydrateSessionCount(searchId: string, delta: number): void {
  if (delta <= 0) return;
  const entry = hydrateSessionRegistry.get(searchId);
  if (entry) {
    entry.hydratedCount += delta;
  }
}

function getActiveHydrateSession(searchId: string): HydrateSessionRecord | null {
  const entry = hydrateSessionRegistry.get(searchId);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > HYDRATE_SESSION_TTL_MS) {
    hydrateSessionRegistry.delete(searchId);
    return null;
  }
  return entry;
}

function hashEphemeralTabSession(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  return crypto.createHash('sha256').update(cleaned).digest('hex').slice(0, 24);
}

function parseDishesParam(raw: unknown): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return Array.from(
    new Set(
      list
        .flatMap((item) => String(item).split('|'))
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ).slice(0, 3);
}

/**
 * Fast Stage 1 query expansion endpoint for the two-step vibe picker.
 * Client calls this first (~1-2s): if `dish`, `cuisine`, or inside local indexed coverage,
 * it proceeds straight to `/api/search`; if `vibe` outside indexed coverage, it pauses on
 * the 4-6 suggested dishes until the user confirms 1-3 dishes.
 */
searchRouter.get('/expand', async (req, res) => {
  const query = String(req.query.q ?? '').trim().slice(0, 200);
  const refresh = String(req.query.refresh ?? 'false') === 'true';
  const literal = String(req.query.literal ?? 'false') === 'true';
  const lat = Number.parseFloat(String(req.query.lat ?? ''));
  const lng = Number.parseFloat(String(req.query.lng ?? ''));
  const radius = Number.parseFloat(String(req.query.radius ?? '5'));
  const incomingSearchId = sanitizeId(req.query.searchId);
  const sessionId = sanitizeId(req.query.sessionId);
  const skipTelemetry =
    req.get('x-dishmap-canary') === '1' ||
    String(req.query.telemetry ?? '').trim() === '0';

  if (!query) {
    res.status(400).json({ error: 'Missing dish or craving query (`q`).' });
    return;
  }

  const searchId = resolveNonCollidingSearchId(incomingSearchId);
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  const executeExpand = async () => {
    try {
      const { expansion, fromCache } = await expandDishQuery(query, getCacheDb(), {
        skipLlm: config.useMockData,
        skipCache: refresh,
        forceLiteral: literal,
        signal: abortController.signal,
      });

      if (abortController.signal.aborted) return;

      const inIndexedCoverage =
        !config.useMockData &&
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        getLocalMenuIndex().isInIndexedCoverage(
          lat,
          lng,
          Number.isFinite(radius) ? radius : 5,
        );

      const payload: ExpandResponse = {
        expansion,
        mockMode: config.useMockData,
        fromCache,
        inIndexedCoverage,
        searchId,
      };
      res.json(payload);
    } catch (error) {
      if (abortController.signal.aborted) return;
      console.error('[expand] Error:', error);
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Unexpected error while analyzing your dish query.',
      });
    }
  };

  if (skipTelemetry) {
    await executeExpand();
    return;
  }

  const telemetryCtx = createTelemetryContext({
    searchId,
    sessionId,
  });

  await runWithTelemetryContext(telemetryCtx, async () => {
    try {
      await executeExpand();
    } finally {
      const sink = getTelemetrySink();
      for (const usage of telemetryCtx.apiUsage) {
        sink.recordApiUsage(usage);
      }
      for (const span of telemetryCtx.spans) {
        sink.recordSpan(span);
      }
      storeExpandCarryOver(telemetryCtx);
    }
  });
});

searchRouter.get('/search', async (req, res) => {
  const query = String(req.query.q ?? '').trim().slice(0, 200);
  const dishes = parseDishesParam(req.query.dishes);
  const literal = String(req.query.literal ?? 'false') === 'true';
  const lat = Number.parseFloat(String(req.query.lat ?? ''));
  const lng = Number.parseFloat(String(req.query.lng ?? ''));
  const radiusMiles = Number.parseFloat(String(req.query.radius ?? '5'));
  const refresh = String(req.query.refresh ?? 'false') === 'true';
  const offset = Math.max(
    0,
    Number.parseInt(String(req.query.offset ?? '0'), 10) || 0,
  );
  const incomingSearchId =
    sanitizeId(req.query.searchId) ?? sanitizeId(req.query.sid);
  const sessionId = sanitizeId(req.query.sessionId);
  const presetId = sanitizeId(req.query.presetId, 48);
  const tabSessionHash = hashEphemeralTabSession(String(req.query.tsid ?? ''));
  const skipTelemetry =
    req.get('x-dishmap-canary') === '1' ||
    String(req.query.telemetry ?? '').trim() === '0';

  if (!query && dishes.length === 0) {
    res.status(400).json({ error: 'Missing dish or cuisine query (`q`).' });
    return;
  }
  if (
    Number.isNaN(lat) ||
    Number.isNaN(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    res
      .status(400)
      .json({ error: 'Valid `lat` and `lng` coordinates are required.' });
    return;
  }

  const normalizedRadius = Number.isNaN(radiusMiles) ? 5 : radiusMiles;
  const telemetryCtx = createTelemetryContext({
    searchId: resolveNonCollidingSearchId(incomingSearchId, true),
    sessionId,
  });

  try {
    // Fold in any Bedrock/cache costs incurred during the preceding /api/expand step for this searchId
    applyExpandCarryOver(telemetryCtx);

    // Configure Server-Sent Events headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    incrementActiveSseStreams();
    const abortController = new AbortController();
    let aborted = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        aborted = true;
        abortController.abort();
      }
    });

    const tStart = performance.now();
    const topDishes: TelemetryDishSnapshot[] = [];
    let donePayload: {
      effectiveRadiusMiles: number;
      requestedRadiusMiles: number;
      widened: boolean;
      stats: SearchStats;
    } | null = null;
    let observedQueryType: string | null = null;
    let observedSearchSource: TelemetrySearchSource = config.useMockData
      ? 'mock'
      : 'live_pipeline';
    let observedEffectiveRadius = normalizedRadius;
    let observedWidened = false;
    let observedChipCount = 0;
    let observedStats: SearchStats | null = null;
    let observedConfirmed = 0;
    let observedMentioned = 0;
    let observedSimilar = 0;
    let observedCuisineOnly = 0;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;

    const emit = (event: SearchSSEEvent) => {
      if (aborted || res.writableEnded || res.destroyed) return;

      let outbound: SearchSSEEvent = event;
      if (event.type === 'expansion') {
        observedQueryType = event.expansion.queryType;
        if (event.searchSource) {
          observedSearchSource = event.searchSource;
        }
        outbound = { ...event, searchId: telemetryCtx.searchId };
      } else if (event.type === 'chips') {
        observedChipCount = event.chips.length;
      } else if (event.type === 'restaurant') {
        const tier = event.restaurant.evidence.tier;
        if (tier === 'confirmed_menu') observedConfirmed += 1;
        else if (tier === 'mentioned') observedMentioned += 1;
        else if (tier === 'similar_dish') observedSimilar += 1;
        else observedCuisineOnly += 1;

        if (topDishes.length < 3) {
          const primaryDish =
            event.restaurant.matchedDishes?.[0]?.name ||
            event.restaurant.evidence.matchedItemName ||
            event.restaurant.cuisineLabel;
          topDishes.push({
            restaurant: event.restaurant.name,
            dish: primaryDish,
            tier,
          });
        }
      } else if (event.type === 'done') {
        const activeUsage = getActiveBedrockUsage();
        const enrichedStats: SearchStats = {
          ...event.stats,
          estimatedBedrockCostUsd: activeUsage?.estimatedCostUsd ?? 0,
        };
        donePayload = {
          effectiveRadiusMiles: event.effectiveRadiusMiles,
          requestedRadiusMiles: event.requestedRadiusMiles,
          widened: event.widened,
          stats: enrichedStats,
        };
        observedEffectiveRadius = event.effectiveRadiusMiles;
        observedWidened = event.widened;
        observedStats = enrichedStats;
        if (enrichedStats.searchSource) {
          observedSearchSource = enrichedStats.searchSource;
        }
        outbound = {
          ...event,
          stats: enrichedStats,
          searchId: telemetryCtx.searchId,
        };
      } else if (event.type === 'error') {
        errorCode = 'stream_error';
        errorMessage = event.message.slice(0, 240);
      }

      try {
        res.write(`data: ${JSON.stringify(outbound)}\n\n`);
      } catch {
        aborted = true;
        abortController.abort();
      }
    };

    const queryRaw = query || dishes.join(', ');

    await runWithTelemetryContext(telemetryCtx, async () => {
      try {
        const cache = getCacheDb();
        const { usage } = await runWithBedrockUsageScope(async () => {
          await runDishSearchStream(
            {
              query: queryRaw,
              dishes: dishes.length > 0 ? dishes : undefined,
              literal,
              lat,
              lng,
              radiusMiles: normalizedRadius,
              refresh,
              offset,
            },
            cache,
            emit,
            () => aborted,
            abortController.signal,
            {
              onRegisterHydrateSession: (keys) => {
                registerHydrateSession(telemetryCtx.searchId, keys);
              },
              onUpdateHydrateSessionCount: (initialCount) => {
                updateHydrateSessionCount(telemetryCtx.searchId, initialCount);
              },
            },
          );
        });

        const completed = donePayload as {
          effectiveRadiusMiles: number;
          requestedRadiusMiles: number;
          widened: boolean;
          stats: SearchStats;
        } | null;

        if (!aborted && !skipTelemetry && offset === 0 && completed) {
          try {
            cache.recordSearchTelemetry({
              searchId: telemetryCtx.searchId,
              tabSessionHash,
              query: queryRaw,
              lat,
              lng,
              requestedRadiusMiles: completed.requestedRadiusMiles,
              effectiveRadiusMiles: completed.effectiveRadiusMiles,
              widened: completed.widened,
              searchSource: completed.stats.searchSource ?? 'live_pipeline',
              confirmedCount: completed.stats.confirmedCount,
              mentionedCount: completed.stats.mentionedCount,
              similarCount: completed.stats.similarCount,
              stageBOmissions: completed.stats.stageBOmissions ?? 0,
              elapsedMs: Math.round((performance.now() - tStart) * 100) / 100,
              bedrockCalls: Math.max(completed.stats.bedrockCalls, usage.calls),
              placesCalls: completed.stats.placesApiCalls,
              estimatedCostUsd: usage.estimatedCostUsd,
              topDishes,
            });
          } catch (telemetryErr) {
            console.warn(
              '[telemetry] Failed to record search telemetry:',
              telemetryErr,
            );
          }
        }
      } catch (error) {
        if (!aborted) {
          errorCode = error instanceof Error ? error.name || 'error' : 'error';
          errorMessage = (
            error instanceof Error
              ? error.message
              : 'Unexpected error while searching restaurants.'
          ).slice(0, 240);
          console.error('[search] Stream error:', error);
          emit({
            type: 'error',
            message: errorMessage,
          });
        }
      } finally {
        decrementActiveSseStreams();
        if (!aborted && !res.writableEnded && !res.destroyed) {
          res.end();
        }

        if (!skipTelemetry) {
          const finalSource: TelemetrySearchSource = config.useMockData
            ? 'mock'
            : telemetryCtx.usedHybridBackfill
              ? 'hybrid_backfill'
              : observedSearchSource;

          const totalMs = Math.max(0, Date.now() - telemetryCtx.startedAtMs);
          const sink = getTelemetrySink();

          for (const span of telemetryCtx.spans) {
            sink.recordSpan(span);
          }
          for (const usage of telemetryCtx.apiUsage) {
            sink.recordApiUsage(usage);
          }

          sink.recordSearchRun({
            searchId: telemetryCtx.searchId,
            sessionId: telemetryCtx.sessionId,
            sourceApp: telemetryCtx.sourceApp,
            createdAt: telemetryCtx.startedAtMs,
            queryRaw,
            queryNorm: normalizeText(queryRaw),
            queryType: observedQueryType,
            selectedDishes: dishes,
            literal,
            refresh,
            offset,
            latRound: roundCoarseCoord(lat),
            lngRound: roundCoarseCoord(lng),
            presetId,
            requestedRadiusMi: normalizedRadius,
            effectiveRadiusMi: observedEffectiveRadius,
            widened: observedWidened,
            inIndexedCoverage: telemetryCtx.inIndexedCoverage,
            searchSource: finalSource,
            mockMode: observedStats?.mockMode ?? config.useMockData,
            confirmedCount: observedStats?.confirmedCount ?? observedConfirmed,
            mentionedCount: observedStats?.mentionedCount ?? observedMentioned,
            similarCount: observedStats?.similarCount ?? observedSimilar,
            cuisineOnlyCount:
              observedStats?.cuisineOnlyCount ?? observedCuisineOnly,
            chipCount: observedChipCount,
            stageB: telemetryCtx.stageB,
            hydeUsed: telemetryCtx.hydeUsed,
            hydeCacheHit: telemetryCtx.hydeCacheHit,
            vectorUsed: telemetryCtx.vectorUsed,
            ttfrMs: telemetryCtx.ttfrMs,
            totalMs,
            localIndexMs:
              observedStats?.localIndexMs ?? telemetryCtx.localIndexMs,
            hydrationMs: telemetryCtx.hydrationMs,
            estCostUsd: telemetryCtx.estCostUsd,
            bedrockCalls: Math.max(
              telemetryCtx.bedrockCalls,
              observedStats?.bedrockCalls ?? 0,
            ),
            bedrockInputTokens: telemetryCtx.bedrockInputTokens,
            bedrockOutputTokens: telemetryCtx.bedrockOutputTokens,
            cohereEmbedTokens: telemetryCtx.cohereEmbedTokens,
            groundingCalls: telemetryCtx.groundingCalls,
            placesTextSearchCalls: telemetryCtx.placesTextSearchCalls,
            placesReconcileCalls: telemetryCtx.placesReconcileCalls,
            placesDetailsCalls: telemetryCtx.placesDetailsCalls,
            geminiCalls: Math.max(
              telemetryCtx.geminiCalls,
              observedStats?.geminiGroundingCalls ?? 0,
            ),
            cacheHits: telemetryCtx.cacheHits,
            cacheMisses: telemetryCtx.cacheMisses,
            cacheBreakdown: telemetryCtx.cacheBreakdown,
            aborted,
            errorCode,
            errorMessage,
          });
        }
      }
    });
  } finally {
    inFlightSearchIds.delete(telemetryCtx.searchId);
  }
});

/**
 * Privacy-safe outbound click beacon (`Menu` / `Google Maps`) linked only by ephemeral `searchId`.
 * Rate-limited in memory without persisting any IP address or user identifier.
 */
searchRouter.post('/telemetry/click', (req, res) => {
  const ipKey = req.ip || 'unknown';
  if (!allowClickBeacon(ipKey)) {
    res.status(429).json({ ok: false, error: 'Rate limit exceeded' });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const searchId = String(body.searchId ?? '').trim();
  const targetType = String(body.targetType ?? '').trim();
  const placeId = String(body.placeId ?? '').trim();

  if (
    !searchId ||
    !placeId ||
    (targetType !== 'menu' && targetType !== 'maps' && targetType !== 'card')
  ) {
    res.status(400).json({ ok: false, error: 'Invalid telemetry click payload' });
    return;
  }

  try {
    getCacheDb().recordTelemetryClick({
      searchId,
      targetType,
      placeId,
      restaurantName:
        typeof body.restaurantName === 'string' ? body.restaurantName : null,
      dishName: typeof body.dishName === 'string' ? body.dishName : null,
      tier: typeof body.tier === 'string' ? body.tier : null,
    });
  } catch (err) {
    console.warn('[telemetry] Failed to record click beacon:', err);
  }

  res.status(204).end();
});

/**
 * On-demand lazy Google Places hydration for below-the-fold / clicked / filtered Tier 0 cards.
 * - Rate-limited per IP (429)
 * - Validates `{ searchId, keys }` (1..10 `<shard>:<id>` keys -> 400 on invalid input)
 * - Verifies keys against `hydrateSessionRegistry` allowlist & cumulative cap (`localIndexMaxHydrate`)
 * - Unknown/expired `searchId` falls back to SQLite cache-only (`$0` spend, zero telemetry pollution)
 * - Records lazy `api_usage_events` and ordered `search_run_hydrate_delta` honoring `skipTelemetry`
 */
searchRouter.post('/places/hydrate', async (req, res) => {
  const ipKey = req.ip || 'unknown';
  if (!hydrateRateLimiter.allow(ipKey)) {
    res.status(429).json({ error: 'Rate limit exceeded for places hydration.' });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const searchId = sanitizeId(body.searchId);
  if (!searchId) {
    res.status(400).json({ error: 'Valid `searchId` is required.' });
    return;
  }

  if (!Array.isArray(body.keys)) {
    res.status(400).json({ error: '`keys` must be a non-empty array of restaurant keys.' });
    return;
  }
  if (
    body.keys.length === 0 ||
    body.keys.length > HYDRATE_MAX_KEYS_PER_REQUEST
  ) {
    res.status(400).json({
      error: `\`keys\` must contain between 1 and ${HYDRATE_MAX_KEYS_PER_REQUEST} restaurant keys.`,
    });
    return;
  }

  const normalizedKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const raw of body.keys) {
    if (typeof raw !== 'string') {
      res.status(400).json({ error: 'Every entry in `keys` must be a string.' });
      return;
    }
    const trimmed = raw.trim().toLowerCase();
    if (!HYDRATE_KEY_REGEX.test(trimmed)) {
      res.status(400).json({
        error: `Invalid restaurant key "${raw}". Expected "<shard>:<id>".`,
      });
      return;
    }
    if (!seenKeys.has(trimmed)) {
      seenKeys.add(trimmed);
      normalizedKeys.push(trimmed);
    }
  }

  if (config.useMockData || !config.googlePlacesApiKey) {
    const empty: PlacesHydrateResponse = { patches: {}, closedKeys: [] };
    res.json(empty);
    return;
  }

  const skipTelemetry =
    req.get('x-dishmap-canary') === '1' ||
    String(req.query.telemetry ?? '').trim() === '0';

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  const localIndex = getLocalMenuIndex();
  const cache = getCacheDb();
  const session = getActiveHydrateSession(searchId);

  // Unknown or expired searchId (e.g. server restart, idle tab, or forged searchId):
  // serve strictly from SQLite cache ($0 spend) and never pollute search_runs telemetry.
  if (!session) {
    const spots = localIndex.getRestaurantsByKeys(normalizedKeys);
    const cacheOnly = await hydrateLocalRestaurantsByKeys(spots, {
      apiKey: config.googlePlacesApiKey,
      cache,
      skipNetwork: true,
      signal: abortController.signal,
    });
    if (abortController.signal.aborted) return;
    const payload: PlacesHydrateResponse = {
      patches: cacheOnly.patches,
      closedKeys: cacheOnly.closedKeys,
    };
    res.json(payload);
    return;
  }

  // Known active session: restrict strictly to keys emitted for this searchId
  const allowedKeys = normalizedKeys.filter((k) => session.allowedKeys.has(k));
  if (allowedKeys.length === 0) {
    const empty: PlacesHydrateResponse = { patches: {}, closedKeys: [] };
    res.json(empty);
    return;
  }

  const spots = localIndex.getRestaurantsByKeys(allowedKeys);
  if (spots.length === 0) {
    const empty: PlacesHydrateResponse = { patches: {}, closedKeys: [] };
    res.json(empty);
    return;
  }

  // Reserve cumulative per-search network budget upfront to prevent concurrent races
  const remainingCap = Math.max(
    0,
    config.localIndexMaxHydrate - session.hydratedCount,
  );
  const reservedNetworkSlots = Math.min(spots.length, remainingCap);
  session.hydratedCount += reservedNetworkSlots;

  const networkSpots = spots.slice(0, reservedNetworkSlots);
  const cacheOnlySpots = spots.slice(reservedNetworkSlots);

  const runHydration = async (): Promise<PlacesHydrateResponse> => {
    let usedNetworkSlots = 0;
    try {
      const [netRes, cacheRes] = await Promise.all([
        networkSpots.length > 0
          ? hydrateLocalRestaurantsByKeys(networkSpots, {
              apiKey: config.googlePlacesApiKey,
              cache,
              skipNetwork: false,
              signal: abortController.signal,
            })
          : Promise.resolve({
              patches: {},
              closedKeys: [],
              networkAttemptedKeys: [],
              placesApiCalls: 0,
              cacheHits: 0,
            }),
        cacheOnlySpots.length > 0
          ? hydrateLocalRestaurantsByKeys(cacheOnlySpots, {
              apiKey: config.googlePlacesApiKey,
              cache,
              skipNetwork: true,
              signal: abortController.signal,
            })
          : Promise.resolve({
              patches: {},
              closedKeys: [],
              networkAttemptedKeys: [],
              placesApiCalls: 0,
              cacheHits: 0,
            }),
      ]);
      usedNetworkSlots = netRes.networkAttemptedKeys.length;
      return {
        patches: { ...netRes.patches, ...cacheRes.patches },
        closedKeys: Array.from(
          new Set([...netRes.closedKeys, ...cacheRes.closedKeys]),
        ),
      };
    } finally {
      // Refund any reserved slots satisfied by $0 SQLite cache hits or aborted before network
      const refund = Math.max(0, reservedNetworkSlots - usedNetworkSlots);
      session.hydratedCount = Math.max(0, session.hydratedCount - refund);
    }
  };

  try {
    let payload: PlacesHydrateResponse;
    if (skipTelemetry) {
      payload = await runHydration();
    } else {
      const hydrateTelemetryCtx = createTelemetryContext({
        searchId,
        sessionId: null,
      });
      payload = await runWithTelemetryContext(hydrateTelemetryCtx, async () => {
        try {
          return await runHydration();
        } finally {
          const sink = getTelemetrySink();
          for (const usage of hydrateTelemetryCtx.apiUsage) {
            sink.recordApiUsage(usage);
          }
          for (const span of hydrateTelemetryCtx.spans) {
            sink.recordSpan(span);
          }
          if (
            hydrateTelemetryCtx.estCostUsd > 0 ||
            hydrateTelemetryCtx.placesReconcileCalls > 0 ||
            hydrateTelemetryCtx.placesDetailsCalls > 0
          ) {
            sink.recordSearchRunHydrateDelta({
              searchId,
              estCostUsdDelta: hydrateTelemetryCtx.estCostUsd,
              placesReconcileCallsDelta:
                hydrateTelemetryCtx.placesReconcileCalls,
              placesDetailsCallsDelta: hydrateTelemetryCtx.placesDetailsCalls,
            });
          }
        }
      });
    }

    if (abortController.signal.aborted) return;
    res.json(payload);
  } catch (error) {
    if (abortController.signal.aborted) return;
    console.error('[places/hydrate] Error:', error);
    res.status(500).json({ error: 'Failed to hydrate restaurant details.' });
  }
});
