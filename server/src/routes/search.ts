import crypto from 'node:crypto';
import { Router } from 'express';
import type {
  ExpandResponse,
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
import { runDishSearchStream } from '../services/searchEngine.js';

export const searchRouter = Router();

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

  if (!query) {
    res.status(400).json({ error: 'Missing dish or craving query (`q`).' });
    return;
  }

  const abortController = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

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
  const rawSid = String(req.query.sid ?? '').trim().slice(0, 64);
  const searchId = rawSid || crypto.randomUUID();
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

  // Configure Server-Sent Events headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const abortController = new AbortController();
  let aborted = false;
  req.on('close', () => {
    aborted = true;
    abortController.abort();
  });

  const tStart = performance.now();
  const topDishes: TelemetryDishSnapshot[] = [];
  let donePayload: {
    effectiveRadiusMiles: number;
    requestedRadiusMiles: number;
    widened: boolean;
    stats: SearchStats;
  } | null = null;

  const emit = (event: SearchSSEEvent) => {
    if (aborted) return;
    if (event.type === 'restaurant' && topDishes.length < 3) {
      const primaryDish =
        event.restaurant.matchedDishes?.[0]?.name ||
        event.restaurant.evidence.matchedItemName ||
        event.restaurant.cuisineLabel;
      topDishes.push({
        restaurant: event.restaurant.name,
        dish: primaryDish,
        tier: event.restaurant.evidence.tier,
      });
    }
    if (event.type === 'done') {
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
      res.write(`data: ${JSON.stringify({ ...event, stats: enrichedStats, searchId })}\n\n`);
      return;
    }
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    const cache = getCacheDb();
    const { usage } = await runWithBedrockUsageScope(async () => {
      await runDishSearchStream(
        {
          query: query || dishes.join(', '),
          dishes: dishes.length > 0 ? dishes : undefined,
          literal,
          lat,
          lng,
          radiusMiles: Number.isNaN(radiusMiles) ? 5 : radiusMiles,
          refresh,
          offset,
        },
        cache,
        emit,
        () => aborted,
        abortController.signal,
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
          searchId,
          tabSessionHash,
          query: query || dishes.join(', '),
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
        console.warn('[telemetry] Failed to record search telemetry:', telemetryErr);
      }
    }
  } catch (error) {
    if (!aborted) {
      console.error('[search] Stream error:', error);
      emit({
        type: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Unexpected error while searching restaurants.',
      });
    }
  } finally {
    if (!aborted) {
      res.end();
    }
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
