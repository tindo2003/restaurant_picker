import { Router } from 'express';
import type {
  ExpandResponse,
  SearchSSEEvent,
  SearchStats,
} from '../../../shared/types.js';
import { config } from '../config.js';
import { getCacheDb } from '../db/cache.js';
import { expandDishQuery } from '../services/dishExpander.js';
import { getLocalMenuIndex } from '../services/localMenuIndex.js';
import { runDishSearchStream } from '../services/searchEngine.js';
import {
  createTelemetryContext,
  roundCoarseCoord,
  runWithTelemetryContext,
  sanitizeId,
} from '../telemetry/context.js';
import {
  decrementActiveSseStreams,
  getTelemetrySink,
  incrementActiveSseStreams,
} from '../telemetry/sink.js';
import type { TelemetrySearchSource } from '../telemetry/types.js';
import { normalizeText } from '../utils/text.js';

export const searchRouter = Router();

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

  if (!query) {
    res.status(400).json({ error: 'Missing dish or craving query (`q`).' });
    return;
  }

  const telemetryCtx = createTelemetryContext({
    searchId: incomingSearchId,
    sessionId,
  });

  const abortController = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  await runWithTelemetryContext(telemetryCtx, async () => {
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
        searchId: telemetryCtx.searchId,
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
    } finally {
      const sink = getTelemetrySink();
      for (const usage of telemetryCtx.apiUsage) {
        sink.recordApiUsage(usage);
      }
      for (const span of telemetryCtx.spans) {
        sink.recordSpan(span);
      }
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
  const incomingSearchId = sanitizeId(req.query.searchId);
  const sessionId = sanitizeId(req.query.sessionId);
  const presetId = sanitizeId(req.query.presetId, 48);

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
    searchId: incomingSearchId,
    sessionId,
  });

  // Configure Server-Sent Events headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  incrementActiveSseStreams();
  const abortController = new AbortController();
  let aborted = false;
  req.on('close', () => {
    if (!res.writableEnded) {
      aborted = true;
      abortController.abort();
    }
  });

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
    if (aborted) return;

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
    } else if (event.type === 'done') {
      observedEffectiveRadius = event.effectiveRadiusMiles;
      observedWidened = event.widened;
      observedStats = event.stats;
      if (event.stats.searchSource) {
        observedSearchSource = event.stats.searchSource;
      }
      outbound = { ...event, searchId: telemetryCtx.searchId };
    } else if (event.type === 'error') {
      errorCode = 'stream_error';
      errorMessage = event.message.slice(0, 240);
    }

    res.write(`data: ${JSON.stringify(outbound)}\n\n`);
  };

  const queryRaw = query || dishes.join(', ');

  await runWithTelemetryContext(telemetryCtx, async () => {
    try {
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
        getCacheDb(),
        emit,
        () => aborted,
        abortController.signal,
      );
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
      if (!aborted) {
        res.end();
      }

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
  });
});
