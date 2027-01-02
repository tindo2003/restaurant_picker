import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { config } from './config.js';
import { DishCacheDb } from './db/cache.js';
import { searchRouter } from './routes/search.js';
import {
  createMemoryRateLimiter,
  createTelemetryRouter,
  timingSafeTokenMatch,
} from './routes/telemetry.js';
import { computeL2NormInt8, LocalMenuIndex } from './services/localMenuIndex.js';
import {
  createTelemetryContext,
  markFirstResult,
  recordApiUsage,
  recordCacheLookup,
  recordSpan,
  recordStageBMetrics,
  roundCoarseCoord,
  runWithTelemetryContext,
} from './telemetry/context.js';
import {
  estimateBedrockConverseCostUsd,
  estimateCohereEmbedCostUsd,
  estimateCohereEmbedTokens,
  estimateGeminiCostUsd,
  estimatePlacesCostUsd,
  getPricingRates,
} from './telemetry/pricing.js';
import {
  backupTelemetryDbToS3,
  parseS3BackupPrefix,
  type S3BackupAdapter,
} from './telemetry/s3Backup.js';
import {
  getSqliteTelemetrySink,
  getTelemetrySink,
  initTelemetry,
  setTelemetrySink,
  shutdownTelemetry,
} from './telemetry/sink.js';
import { renderTelemetryAdminHtml } from './telemetry/adminUi.js';
import { SqliteTelemetrySink } from './telemetry/sqliteSink.js';
import type { SearchRunEvent } from './telemetry/types.js';

function makeSearchRun(overrides: Partial<SearchRunEvent> = {}): SearchRunEvent {
  return {
    searchId: 'search-default',
    sessionId: 'sess-default',
    sourceApp: 'web_server',
    createdAt: Date.now(),
    queryRaw: 'súp cua',
    queryNorm: 'sup cua',
    queryType: 'dish',
    selectedDishes: [],
    literal: false,
    refresh: false,
    offset: 0,
    latRound: 37.34,
    lngRound: -121.89,
    presetId: 'san-jose',
    requestedRadiusMi: 5,
    effectiveRadiusMi: 5,
    widened: false,
    inIndexedCoverage: true,
    searchSource: 'local_index',
    mockMode: false,
    confirmedCount: 4,
    mentionedCount: 0,
    similarCount: 1,
    cuisineOnlyCount: 0,
    chipCount: 2,
    stageB: {
      candidates: 12,
      cacheHits: 6,
      exact: 4,
      similar: 2,
      reject: 6,
      omitted: 0,
      failedClosed: false,
    },
    hydeUsed: false,
    hydeCacheHit: true,
    vectorUsed: true,
    ttfrMs: 140,
    totalMs: 420,
    localIndexMs: 38,
    hydrationMs: 310,
    estCostUsd: 0.025,
    bedrockCalls: 1,
    bedrockInputTokens: 600,
    bedrockOutputTokens: 120,
    cohereEmbedTokens: 10,
    groundingCalls: 0,
    placesTextSearchCalls: 0,
    placesReconcileCalls: 0,
    placesDetailsCalls: 1,
    geminiCalls: 0,
    cacheHits: 8,
    cacheMisses: 2,
    cacheBreakdown: {
      hyde_cache: { hits: 1, misses: 0 },
      stage_b_verdicts: { hits: 6, misses: 1 },
      places_cache: { hits: 1, misses: 1 },
    },
    aborted: false,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}

describe('Telemetry Pricing', () => {
  it('computes exact USD rates for Haiku, Nova 2 Lite, nova_grounding, Cohere embed, Places SKUs, and Gemini', () => {
    const rates = getPricingRates({});

    // Claude Haiku 4.5: $1.00 / 1M in, $5.00 / 1M out
    expect(
      estimateBedrockConverseCostUsd({
        modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        inputTokens: 100_000,
        outputTokens: 20_000,
        rates,
      }),
    ).toBe(0.2);

    // Nova 2 Lite: $0.30 / 1M in, $2.50 / 1M out + $0.005 grounding fee
    expect(
      estimateBedrockConverseCostUsd({
        modelId: 'us.amazon.nova-2-lite-v1:0',
        inputTokens: 10_000,
        outputTokens: 1_000,
        usedNovaGrounding: true,
        rates,
      }),
    ).toBe(0.0105);

    // Cohere embed: ceil(chars/4) * $0.10 / 1M
    expect(estimateCohereEmbedTokens('spicy noodle soup')).toBe(5);
    expect(estimateCohereEmbedCostUsd(1_000_000, rates)).toBe(0.1);

    // Google Places SKUs & Gemini grounding
    expect(estimatePlacesCostUsd('places_search_atmosphere', 2, rates)).toBe(0.08);
    expect(estimatePlacesCostUsd('places_search_enterprise', 1, rates)).toBe(0.035);
    expect(estimatePlacesCostUsd('places_search_ids_only', 1, rates)).toBe(0);
    expect(estimatePlacesCostUsd('places_search_ids_only', 5, rates)).toBe(0);
    expect(estimatePlacesCostUsd('places_search_ids_only', 0, rates)).toBe(0);
    expect(estimatePlacesCostUsd('places_details_enterprise', 3, rates)).toBe(0.06);
    expect(estimateGeminiCostUsd(true, 1, rates)).toBe(0.035);
    expect(estimateGeminiCostUsd(false, 1, rates)).toBe(0);

    // Env overrides
    const custom = getPricingRates({
      HAIKU_INPUT_USD_PER_1M: '2.0',
      PLACES_DETAILS_ENTERPRISE_USD_PER_REQ: '0.025',
    });
    expect(custom.haikuInputPer1M).toBe(2.0);
    expect(custom.placesDetailsEnterprisePerReq).toBe(0.025);
  });
});

describe('Telemetry AsyncLocalStorage Context', () => {
  it('isolates spans, API usage, cache hits, and Stage B metrics across concurrent requests', async () => {
    const ctxA = createTelemetryContext({ searchId: 'req-A', sessionId: 's-1' });
    const ctxB = createTelemetryContext({ searchId: 'req-B', sessionId: 's-2' });

    await Promise.all([
      runWithTelemetryContext(ctxA, async () => {
        recordSpan('tier0.fts', 12, 'ok');
        recordCacheLookup('hyde_cache', true);
        await new Promise((r) => setTimeout(r, 15));
        recordApiUsage({
          provider: 'bedrock',
          operation: 'stage_b_classify',
          modelOrSku: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
          inputTokens: 1000,
          outputTokens: 200,
          estCostUsd: 0.002,
          latencyMs: 320,
          status: 'ok',
        });
        recordStageBMetrics({ candidates: 10, exact: 4, omitted: 1 });
        markFirstResult();
      }),
      runWithTelemetryContext(ctxB, async () => {
        recordSpan('live.discover', 250, 'ok');
        recordCacheLookup('places_cache', false);
        await new Promise((r) => setTimeout(r, 5));
        recordApiUsage({
          provider: 'google_places',
          operation: 'text_search',
          modelOrSku: 'places_search_atmosphere',
          requestUnits: 2,
          estCostUsd: 0.08,
          latencyMs: 240,
          status: 'ok',
        });
      }),
    ]);

    expect(ctxA.spans.map((s) => s.stage)).toEqual(['tier0.fts']);
    expect(ctxA.bedrockInputTokens).toBe(1000);
    expect(ctxA.bedrockOutputTokens).toBe(200);
    expect(ctxA.placesTextSearchCalls).toBe(0);
    expect(ctxA.cacheHits).toBe(1);
    expect(ctxA.cacheMisses).toBe(0);
    expect(ctxA.stageB.omitted).toBe(1);
    expect(ctxA.ttfrMs).not.toBeNull();

    expect(ctxB.spans.map((s) => s.stage)).toEqual(['live.discover']);
    expect(ctxB.bedrockCalls).toBe(0);
    expect(ctxB.placesTextSearchCalls).toBe(2);
    expect(ctxB.cacheHits).toBe(0);
    expect(ctxB.cacheMisses).toBe(1);
    expect(ctxB.estCostUsd).toBe(0.08);
    expect(ctxB.ttfrMs).toBeNull();
  });

  it('rounds coordinates to 2 decimal places (~0.7 mi coarse geo)', () => {
    expect(roundCoarseCoord(37.33824)).toBe(37.34);
    expect(roundCoarseCoord(-121.88631)).toBe(-121.89);
    expect(roundCoarseCoord(Number.NaN)).toBeNull();
  });

  it('only increments groundingCalls for successful Gemini grounding requests with requestUnits > 0', async () => {
    const ctx = createTelemetryContext({ searchId: 'req-gemini', sessionId: 's-g' });
    await runWithTelemetryContext(ctx, async () => {
      recordApiUsage({
        provider: 'gemini',
        operation: 'google_search_grounding',
        modelOrSku: 'gemini-2.5-flash',
        requestUnits: 0,
        estCostUsd: 0,
        latencyMs: 120,
        status: 'error',
        errorMessage: '503 unavailable',
      });
      recordApiUsage({
        provider: 'gemini',
        operation: 'google_search_grounding',
        modelOrSku: 'gemini-2.5-flash',
        requestUnits: 1,
        estCostUsd: 0.035,
        latencyMs: 250,
        status: 'ok',
      });
    });

    expect(ctx.geminiCalls).toBe(2);
    expect(ctx.groundingCalls).toBe(1);
    expect(ctx.estCostUsd).toBe(0.035);
  });

  it('records places_search_ids_only in apiUsage at $0 without incrementing paid Places call counters', async () => {
    const ctx = createTelemetryContext({
      searchId: 'req-places-ids-only',
      sessionId: 's-ids',
    });

    await runWithTelemetryContext(ctx, async () => {
      recordApiUsage({
        provider: 'google_places',
        operation: 'reconcile_ids_only',
        modelOrSku: 'places_search_ids_only',
        requestUnits: 3,
        estCostUsd: estimatePlacesCostUsd('places_search_ids_only', 3),
        latencyMs: 85,
        status: 'ok',
      });
      // Defense-in-depth: even if caller passes a stray cost, places_search_ids_only stays $0
      recordApiUsage({
        provider: 'google_places',
        operation: 'reconcile_ids_only',
        modelOrSku: 'places_search_ids_only',
        requestUnits: 1,
        estCostUsd: 0.035,
        latencyMs: 42,
        status: 'ok',
      });
    });

    expect(ctx.apiUsage).toHaveLength(2);
    expect(ctx.apiUsage[0].modelOrSku).toBe('places_search_ids_only');
    expect(ctx.apiUsage[0].requestUnits).toBe(3);
    expect(ctx.apiUsage[0].estCostUsd).toBe(0);
    expect(ctx.apiUsage[1].estCostUsd).toBe(0);
    expect(ctx.estCostUsd).toBe(0);
    expect(ctx.placesTextSearchCalls).toBe(0);
    expect(ctx.placesReconcileCalls).toBe(0);
    expect(ctx.placesDetailsCalls).toBe(0);

    await runWithTelemetryContext(ctx, async () => {
      recordApiUsage({
        provider: 'google_places',
        operation: 'place_details',
        modelOrSku: 'places_details_enterprise',
        requestUnits: 1,
        estCostUsd: 0.02,
        latencyMs: 110,
        status: 'ok',
      });
    });

    expect(ctx.placesDetailsCalls).toBe(1);
    expect(ctx.placesReconcileCalls).toBe(0);
    expect(ctx.placesTextSearchCalls).toBe(0);
    expect(ctx.estCostUsd).toBe(0.02);
    expect(ctx.apiUsage).toHaveLength(3);
  });
});

describe('SqliteTelemetrySink & S3 Snapshot Backup', () => {
  it('fails open on ring buffer overflow and tracks droppedEventsTotal', () => {
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      maxBufferSize: 5,
      flushBatchSize: 100,
      enableTimers: false,
    });
    try {
      for (let i = 0; i < 8; i++) {
        sink.recordClientEvent({
          createdAt: Date.now(),
          sessionId: 'sess-overflow',
          searchId: null,
          eventType: 'mobile_tab_switch',
          payload: { tab: 'map', idx: i },
        });
      }
      expect(sink.getDroppedEventsTotal()).toBe(3);
      expect(sink.getBufferedCount()).toBe(5);
      sink.flush();
      expect(sink.getBufferedCount()).toBe(0);
      expect(sink.getFunnel(7).totalClientEvents).toBe(5);
    } finally {
      sink.close();
    }
  });

  it('computes KPI overview, Click@K, MRR, latency percentiles, eval exports, and retention rollups', () => {
    const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
      now: () => nowMs,
      searchRetentionDays: 90,
      eventRetentionDays: 30,
    });
    try {
      // 1. Healthy local search with rank #1 outbound click
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 's-good',
          createdAt: nowMs - 1_000,
          totalMs: 400,
          ttfrMs: 120,
          estCostUsd: 0.02,
        }),
      );
      sink.recordSpan({
        searchId: 's-good',
        sourceApp: 'web_server',
        stage: 'tier0.fts',
        startedAt: nowMs - 1_000,
        durationMs: 11,
        status: 'ok',
      });
      sink.recordApiUsage({
        searchId: 's-good',
        sourceApp: 'web_server',
        createdAt: nowMs - 1_000,
        provider: 'google_places',
        operation: 'place_details',
        modelOrSku: 'places_details_enterprise',
        inputTokens: 0,
        outputTokens: 0,
        requestUnits: 1,
        estCostUsd: 0.02,
        latencyMs: 180,
        status: 'ok',
        httpStatus: 200,
        retries: 0,
        errorMessage: null,
      });
      sink.recordClientEvent({
        createdAt: nowMs - 500,
        sessionId: 'sess-1',
        searchId: 's-good',
        eventType: 'outbound_click',
        payload: { target: 'maps', rank: 1, tier: 'confirmed_menu' },
      });

      // 2. Zero-result / Stage B fail-closed search with refresh_live_click
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 's-bad',
          createdAt: nowMs - 2_000,
          queryRaw: 'stinky tofu spicy',
          queryNorm: 'stinky tofu spicy',
          queryType: 'vibe',
          searchSource: 'hybrid_backfill',
          confirmedCount: 0,
          mentionedCount: 0,
          similarCount: 0,
          totalMs: 1800,
          ttfrMs: 900,
          estCostUsd: 0.06,
          stageB: {
            candidates: 15,
            cacheHits: 0,
            exact: 0,
            similar: 0,
            reject: 0,
            omitted: 0,
            failedClosed: true,
          },
        }),
      );
      sink.recordClientEvent({
        createdAt: nowMs - 1_500,
        sessionId: 'sess-2',
        searchId: 's-bad',
        eventType: 'refresh_live_click',
        payload: { priorSource: 'local_index' },
      });

      // 3. Old search (> 100 days old) to test rollup + pruning
      const oldTs = nowMs - 100 * 24 * 60 * 60 * 1000;
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 's-old',
          createdAt: oldTs,
          queryRaw: 'old query',
          queryNorm: 'old query',
        }),
      );

      const ov = sink.getOverview(7);
      expect(ov.totalSearches).toBe(2);
      expect(ov.quality.zeroResultCount).toBe(1);
      expect(ov.quality.zeroResultRate).toBe(0.5);
      expect(ov.quality.backfillCount).toBe(1);
      expect(ov.quality.stageBFailClosedCount).toBe(1);
      expect(ov.quality.outboundCtr).toBe(0.5);
      expect(ov.quality.clickAt1Rate).toBe(0.5);
      expect(ov.quality.mrr).toBe(0.5);
      expect(ov.quality.refreshLiveCount).toBe(1);
      expect(ov.cost.totalCostUsd).toBe(0.08);

      const costs = sink.getCosts(7);
      expect(costs.byModel.length).toBe(1);
      expect(costs.byModel[0].model_or_sku).toBe('places_details_enterprise');

      const lat = sink.getLatency(7);
      expect(lat.stages[0].stage).toBe('tier0.fts');
      expect(lat.stages[0].p50Ms).toBe(11);

      const evalExport = sink.exportEvalCandidates(30, 20);
      expect(evalExport.count).toBe(1);
      expect(evalExport.cases[0].query).toBe('stinky tofu spicy');
      expect(evalExport.cases[0].category).toBe('vibe');

      // Prune & rollup should summarize old day into daily_rollups and delete s-old from search_runs
      sink.pruneAndRollup();
      const health = sink.getSystemHealth(24);
      expect(health.tableCounts.search_runs).toBe(2);
      expect(health.tableCounts.daily_rollups).toBeGreaterThanOrEqual(2);
      expect(sink.getSearchDetail('s-old')).toBeNull();
      expect(sink.getSearchDetail('s-good')?.clientEvents.length).toBe(1);
    } finally {
      sink.close();
    }
  });

  it('preserves daily_rollups click counts after client_events age past 30d and surfaces rollups in 365d overview', () => {
    let clockMs = Date.UTC(2026, 0, 10, 15, 30, 0); // 2026-01-10T15:30:00Z
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
      now: () => clockMs,
      searchRetentionDays: 90,
      eventRetentionDays: 30,
      rollupRetentionDays: 365,
    });
    try {
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'day1-s1',
          createdAt: clockMs - 1000,
          estCostUsd: 0.05,
        }),
      );
      sink.recordClientEvent({
        createdAt: clockMs,
        sessionId: 'sess-day1',
        searchId: 'day1-s1',
        eventType: 'outbound_click',
        payload: { target: 'maps', rank: 1 },
      });
      sink.recordClientEvent({
        createdAt: clockMs,
        sessionId: 'sess-day1',
        searchId: 'day1-s1',
        eventType: 'refresh_live_click',
        payload: {},
      });

      // Prune on Day 1: rollup captures clicks
      sink.pruneAndRollup();

      // Advance 35 days (past 30d client_events retention, within 90d search_runs retention)
      clockMs += 35 * 24 * 60 * 60 * 1000;
      sink.pruneAndRollup();
      // Run a second prune cycle after client_events are gone -> must NOT wipe outbound_clicks to 0
      sink.pruneAndRollup();

      // Advance past 90d search_runs retention (100 days total)
      clockMs += 65 * 24 * 60 * 60 * 1000;
      sink.pruneAndRollup();

      // Raw search_runs & client_events for Day 1 are pruned, but 365d overview surfaces daily_rollups
      expect(sink.getSearchDetail('day1-s1')).toBeNull();
      const ov365 = sink.getOverview(365);
      expect(ov365.totalSearches).toBe(1);
      expect(ov365.quality.outboundClicks).toBe(1);
      expect(ov365.quality.refreshLiveCount).toBe(1);
      expect(ov365.cost.totalCostUsd).toBe(0.05);
      expect(ov365.dailySeries.some((d) => d.day === '2026-01-10' && d.outboundClicks === 1)).toBe(true);
    } finally {
      sink.close();
    }
  });

  it('prevents overwriting historical search_runs via INSERT OR IGNORE and excludes mock runs by default', () => {
    const sink = new SqliteTelemetrySink({ dbPath: ':memory:', enableTimers: false });
    try {
      sink.recordSearchRun(
        makeSearchRun({ searchId: 'immutable-1', queryRaw: 'original query' }),
      );
      sink.recordSearchRun(
        makeSearchRun({ searchId: 'immutable-1', queryRaw: 'overwritten query' }),
      );
      sink.recordSearchRun(
        makeSearchRun({ searchId: 'mock-run-1', mockMode: true, searchSource: 'mock' }),
      );
      // Out-of-window / orphan refresh_live_click should never inflate refreshLiveRate > 1
      sink.recordClientEvent({
        createdAt: Date.now(),
        sessionId: 'sess-orphan',
        searchId: 'non-existent-search',
        eventType: 'refresh_live_click',
        payload: {},
      });

      const detail = sink.getSearchDetail('immutable-1') as { run: { query_raw: string } };
      expect(detail.run.query_raw).toBe('original query');
      expect(sink.hasSearchRun('immutable-1')).toBe(true);

      const liveOv = sink.getOverview(7, false);
      expect(liveOv.totalSearches).toBe(1);
      expect(liveOv.mockSearchesExcluded).toBe(1);
      expect(liveOv.quality.refreshLiveRate).toBe(0);

      const allOv = sink.getOverview(7, true);
      expect(allOv.totalSearches).toBe(2);
    } finally {
      sink.close();
    }
  });

  it('creates a worker-thread VACUUM INTO gzipped snapshot, streams PutObject, and uses CopyObject for latest', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-tel-s3-'));
    const dbPath = path.join(tmpDir, 'telemetry.db');
    const sink = new SqliteTelemetrySink({ dbPath, enableTimers: false });
    const uploaded = new Map<string, Buffer>();
    let copyCalls = 0;

    const mockAdapter: S3BackupAdapter = {
      async putObject(params) {
        const chunks: Buffer[] = [];
        for await (const chunk of params.body) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const buf = Buffer.concat(chunks);
        expect(buf.length).toBe(params.contentLength);
        uploaded.set(`${params.bucket}/${params.key}`, buf);
      },
      async copyObject(params) {
        copyCalls += 1;
        const src = uploaded.get(`${params.bucket}/${params.sourceKey}`);
        expect(src).toBeDefined();
        uploaded.set(`${params.bucket}/${params.destinationKey}`, src!);
      },
    };

    try {
      sink.recordSearchRun(
        makeSearchRun({ searchId: 'snap-run-1', queryRaw: 'bánh bèo' }),
      );

      expect(
        parseS3BackupPrefix('s3://your-bucket/telemetry/backups/'),
      ).toEqual({
        bucket: 'your-bucket',
        prefix: 'telemetry/backups/',
      });

      const res = await backupTelemetryDbToS3({
        s3Uri: 's3://your-bucket/telemetry/backups',
        now: new Date('2026-12-30T08:00:00Z'),
        createSnapshot: (targetPath) => sink.createConsistentSnapshot(targetPath),
        adapter: mockAdapter,
      });

      expect(res.status).toBe('uploaded');
      expect(res.key).toBe('telemetry/backups/telemetry-2026-12-30.db.gz');
      expect(res.latestKey).toBe('telemetry/backups/telemetry-latest.db.gz');
      expect(res.bytesUploaded).toBeGreaterThan(100);
      expect(copyCalls).toBe(1);

      const gzBuf = uploaded.get('your-bucket/telemetry/backups/telemetry-latest.db.gz');
      expect(gzBuf).toBeDefined();

      // Decompress and verify SQLite integrity
      const restoredPath = path.join(tmpDir, 'restored.db');
      fs.writeFileSync(restoredPath, gunzipSync(gzBuf!));
      const restoredDb = new DatabaseSync(restoredPath, { readOnly: true });
      const row = restoredDb
        .prepare('SELECT query_raw FROM search_runs WHERE search_id = ?')
        .get('snap-run-1') as { query_raw: string } | undefined;
      restoredDb.close();
      expect(row?.query_raw).toBe('bánh bèo');

      // Persisted backup schedule metadata survives restarts
      const nowMs = Date.now();
      sink.setMeta('last_backup_at', String(nowMs));
      expect(sink.getMeta('last_backup_at')).toBe(String(nowMs));
    } finally {
      sink.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to a second PutObject when CopyObject returns AccessDenied (write-only IAM policy)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-tel-s3-fb-'));
    const dbPath = path.join(tmpDir, 'telemetry.db');
    const sink = new SqliteTelemetrySink({ dbPath, enableTimers: false });
    const uploaded = new Map<string, Buffer>();
    let putCalls = 0;

    const writeOnlyAdapter: S3BackupAdapter = {
      async putObject(params) {
        putCalls += 1;
        const chunks: Buffer[] = [];
        for await (const chunk of params.body) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        uploaded.set(`${params.bucket}/${params.key}`, Buffer.concat(chunks));
      },
      async copyObject() {
        const err = new Error('Access Denied') as Error & {
          name: string;
          $metadata?: { httpStatusCode: number };
        };
        err.name = 'AccessDenied';
        err.$metadata = { httpStatusCode: 403 };
        throw err;
      },
    };

    try {
      sink.recordSearchRun(makeSearchRun({ searchId: 'fb-run-1', queryRaw: 'phở gà' }));

      const res = await backupTelemetryDbToS3({
        s3Uri: 's3://your-bucket/telemetry/backups',
        now: new Date('2026-12-30T09:00:00Z'),
        createSnapshot: (targetPath, signal) =>
          sink.createConsistentSnapshot(targetPath, signal),
        adapter: writeOnlyAdapter,
      });

      expect(res.status).toBe('uploaded');
      expect(putCalls).toBe(2);
      const dated = uploaded.get('your-bucket/telemetry/backups/telemetry-2026-12-30.db.gz');
      const latest = uploaded.get('your-bucket/telemetry/backups/telemetry-latest.db.gz');
      expect(dated).toBeDefined();
      expect(latest).toBeDefined();
      expect(latest!.equals(dated!)).toBe(true);
    } finally {
      sink.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not leak out-of-window boundary-day daily_rollups into 24h overview or costs', () => {
    let clockMs = Date.UTC(2026, 5, 14, 10, 0, 0); // 2026-06-14T10:00:00Z
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
      now: () => clockMs,
      searchRetentionDays: 90,
      eventRetentionDays: 30,
    });
    try {
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'yesterday-morning',
          createdAt: clockMs,
          estCostUsd: 0.04,
        }),
      );
      sink.pruneAndRollup(); // writes 2026-06-14 into daily_rollups

      // Advance 37 hours to 2026-06-15T23:00:00Z -> 24h cutoff is 2026-06-14T23:00:00Z
      // cutoffDay is still '2026-06-14', but 10:00Z is outside the 24h window.
      clockMs = Date.UTC(2026, 5, 15, 23, 0, 0);

      const ov1 = sink.getOverview(1);
      expect(ov1.totalSearches).toBe(0);
      expect(ov1.cost.totalCostUsd).toBe(0);
      expect(ov1.dailySeries).toHaveLength(0);

      const costs1 = sink.getCosts(1);
      expect(costs1.dailySpend).toHaveLength(0);
    } finally {
      sink.close();
    }
  });

  it('attributes cross-midnight clicks to search day, excludes mock clicks from rollups, and keeps days 31-90 CTR/MRR accurate', () => {
    let clockMs = Date.UTC(2026, 0, 11, 0, 5, 0); // 2026-01-11T00:05:00Z
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
      now: () => clockMs,
      searchRetentionDays: 90,
      eventRetentionDays: 30,
    });
    try {
      const day1SearchTs = Date.UTC(2026, 0, 10, 23, 59, 0);
      const day2ClickTs = Date.UTC(2026, 0, 11, 0, 1, 0);

      // Real search at 23:59Z on Jan 10 + cross-midnight rank #1 click at 00:01Z on Jan 11
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'cross-midnight-real',
          createdAt: day1SearchTs,
        }),
      );
      sink.recordClientEvent({
        createdAt: day2ClickTs,
        sessionId: 'sess-cm',
        searchId: 'cross-midnight-real',
        eventType: 'outbound_click',
        payload: { target: 'maps', rank: 1 },
      });

      // Mock search on Jan 10 + outbound click (must be excluded from rollups and live default overview)
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'day1-mock',
          createdAt: day1SearchTs,
          mockMode: true,
          searchSource: 'mock',
        }),
      );
      sink.recordClientEvent({
        createdAt: day1SearchTs + 1000,
        sessionId: 'sess-mock',
        searchId: 'day1-mock',
        eventType: 'outbound_click',
        payload: { target: 'maps', rank: 1 },
      });

      // Live view attributes cross-midnight click to Jan 10 and ignores mock click
      const liveOv = sink.getOverview(7);
      expect(liveOv.totalSearches).toBe(1);
      expect(liveOv.quality.outboundClicks).toBe(1);
      expect(liveOv.dailySeries).toEqual([
        expect.objectContaining({ day: '2026-01-10', searches: 1, outboundClicks: 1 }),
      ]);

      // Materialize Day 1 rollup while client_events are still live
      sink.pruneAndRollup();

      // Advance +45 days (past 30d eventRetentionDays, inside 90d searchRetentionDays)
      clockMs = Date.UTC(2026, 1, 25, 12, 0, 0);
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'day46-real',
          createdAt: clockMs - 5_000,
        }),
      );
      sink.recordClientEvent({
        createdAt: clockMs - 1_000,
        sessionId: 'sess-day46',
        searchId: 'day46-real',
        eventType: 'outbound_click',
        payload: { target: 'maps', rank: 1 },
      });
      sink.pruneAndRollup(); // deletes Day 1 client_events, keeps Day 1 search_runs & daily_rollups

      const ov90 = sink.getOverview(90);
      expect(ov90.totalSearches).toBe(2);
      // Both clicks counted (1 backfilled from Jan 10 rollup + 1 live Feb 25); mock click excluded
      expect(ov90.quality.outboundClicks).toBe(2);
      // Click-rank rates computed over click-eligible searches (1), not collapsed to 0.5
      expect(ov90.quality.outboundCtr).toBe(1);
      expect(ov90.quality.clickAt1Rate).toBe(1);
      expect(ov90.quality.mrr).toBe(1);
      expect(
        ov90.dailySeries.find((d) => d.day === '2026-01-10')?.outboundClicks,
      ).toBe(1);
    } finally {
      sink.close();
    }
  });
});

describe('Telemetry HTTP Routes, Bearer Auth & End-to-End Mock SSE Search', () => {
  let sink: SqliteTelemetrySink | null = null;
  let server: ReturnType<express.Express['listen']> | null = null;

  afterEach(async () => {
    setTelemetrySink(null);
    sink?.close();
    sink = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  async function startTestApp(adminToken: string, maxRateLimit = 50) {
    sink = new SqliteTelemetrySink({ dbPath: ':memory:', enableTimers: false });
    setTelemetrySink(sink);

    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json({ limit: '64kb' }));
    app.use('/api', searchRouter);
    app.use(
      '/api',
      createTelemetryRouter({
        adminTokenProvider: () => adminToken,
        rateLimiter: createMemoryRateLimiter(maxRateLimit, 60_000),
      }),
    );

    server = await new Promise<ReturnType<express.Express['listen']>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  it('validates POST /api/telemetry/events atomically (JSON, text/plain sendBeacon, allowlist, size caps, rate limits)', async () => {
    const base = await startTestApp('secret-token-123', 6);

    // 1. application/json accepted
    const okJson = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-http-1',
        events: [
          {
            eventType: 'outbound_click',
            searchId: 'search-http-1',
            payload: { target: 'maps', rank: 1 },
          },
        ],
      }),
    });
    expect(okJson.status).toBe(202);

    // 2. text/plain (navigator.sendBeacon) accepted
    const okBeacon = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        sessionId: 'sess-http-1',
        events: [
          {
            eventType: 'dish_chip_click',
            searchId: 'search-http-1',
            payload: { label: 'Súp Cua', active: true },
          },
        ],
      }),
    });
    expect(okBeacon.status).toBe(202);

    // 3. Mixed valid + invalid event batch rejected atomically (0 events persisted from this batch!)
    const beforeCount = sink!.getFunnel(7).totalClientEvents;
    const badBatch = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-http-1',
        events: [
          { eventType: 'mobile_tab_switch', payload: { tab: 'map' } },
          { eventType: 'not_in_allowlist', payload: {} },
        ],
      }),
    });
    expect(badBatch.status).toBe(400);
    expect(sink!.getFunnel(7).totalClientEvents).toBe(beforeCount);

    // 4. > 25 events rejected
    const tooMany = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-http-1',
        events: Array.from({ length: 26 }, () => ({
          eventType: 'mobile_tab_switch',
          payload: { tab: 'list' },
        })),
      }),
    });
    expect(tooMany.status).toBe(400);

    // 5. Payload > 1 KB rejected
    const bigPayload = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-http-1',
        events: [
          {
            eventType: 'filter_change',
            payload: { blob: 'x'.repeat(1200) },
          },
        ],
      }),
    });
    expect(bigPayload.status).toBe(400);

    // 6. Body > 16 KB rejected with 413
    const hugeBody = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'a'.repeat(17_000),
    });
    expect(hugeBody.status).toBe(413);

    // 7. Rate limit enforced (maxRateLimit = 6; requests 1..5 counted, 6 passes, 7 returns 429)
    const req6 = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-http-1',
        events: [{ eventType: 'mobile_tab_switch', payload: { tab: 'map' } }],
      }),
    });
    expect(req6.status).toBe(202);

    const req7 = await fetch(`${base}/api/telemetry/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-http-1',
        events: [{ eventType: 'mobile_tab_switch', payload: { tab: 'map' } }],
      }),
    });
    expect(req7.status).toBe(429);
  });

  it('fails closed (503) when TELEMETRY_ADMIN_TOKEN is unset and enforces constant-time Bearer auth + security headers', async () => {
    expect(timingSafeTokenMatch('abc', 'abc')).toBe(true);
    expect(timingSafeTokenMatch('abc', 'abd')).toBe(false);
    expect(timingSafeTokenMatch('abc', 'abcd')).toBe(false);

    // Unset token -> 503
    const baseUnset = await startTestApp('');
    const unsetOv = await fetch(`${baseUnset}/api/admin/telemetry/overview`);
    expect(unsetOv.status).toBe(503);
    const unsetUi = await fetch(`${baseUnset}/api/admin/telemetry/ui`);
    expect(unsetUi.status).toBe(503);

    // Restart with token set
    server!.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    sink?.close();
    sink = null;

    const baseAuth = await startTestApp('super-secret-admin-token');

    // Missing/wrong bearer -> 401
    const noAuth = await fetch(`${baseAuth}/api/admin/telemetry/overview`);
    expect(noAuth.status).toBe(401);
    const wrongAuth = await fetch(`${baseAuth}/api/admin/telemetry/overview`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrongAuth.status).toBe(401);

    // Correct bearer -> 200
    const goodAuth = await fetch(`${baseAuth}/api/admin/telemetry/overview`, {
      headers: { Authorization: 'Bearer super-secret-admin-token' },
    });
    expect(goodAuth.status).toBe(200);
    const ov = (await goodAuth.json()) as { totalSearches: number };
    expect(ov.totalSearches).toBe(0);

    // UI shell serves HTML with security headers and zero telemetry data embedded
    const uiRes = await fetch(`${baseAuth}/api/admin/telemetry/ui`);
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(uiRes.headers.get('x-frame-options')).toBe('DENY');
    const html = await uiRes.text();
    expect(html).toContain('DishMap Telemetry');
    expect(html).toContain('TELEMETRY_ADMIN_TOKEN');
  });

  it('records end-to-end mock SSE search run, blocks searchId overwrite on collision, and correlates outbound click', async () => {
    const prevMock = config.useMockData;
    config.useMockData = true;
    try {
      const base = await startTestApp('test-admin-token');
      const searchId = 'e2e-search-42';
      const sessionId = 'e2e-session-99';

      const sseRes = await fetch(
        `${base}/api/search?q=${encodeURIComponent('súp cua')}&lat=37.3382&lng=-121.8863&radius=5&searchId=${searchId}&sessionId=${sessionId}&presetId=san-jose`,
      );
      expect(sseRes.status).toBe(200);
      const rawStream = await sseRes.text();

      const events = rawStream
        .split('\n\n')
        .map((chunk) => chunk.replace(/^data:\s*/, '').trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; searchId?: string });

      const expEvent = events.find((e) => e.type === 'expansion');
      const doneEvent = events.find((e) => e.type === 'done');
      expect(expEvent?.searchId).toBe(searchId);
      expect(doneEvent?.searchId).toBe(searchId);

      // Re-sending the same searchId must mint a fresh server-side ID instead of overwriting
      const retryRes = await fetch(
        `${base}/api/search?q=${encodeURIComponent('phở')}&lat=37.3382&lng=-121.8863&radius=5&searchId=${searchId}&sessionId=${sessionId}&presetId=san-jose`,
      );
      expect(retryRes.status).toBe(200);
      const retryRaw = await retryRes.text();
      const retryEvents = retryRaw
        .split('\n\n')
        .map((chunk) => chunk.replace(/^data:\s*/, '').trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; searchId?: string });
      const retryDone = retryEvents.find((e) => e.type === 'done');
      expect(retryDone?.searchId).toBeTruthy();
      expect(retryDone?.searchId).not.toBe(searchId);

      // Post a correlated outbound click
      const clickRes = await fetch(`${base}/api/telemetry/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          events: [
            {
              eventType: 'outbound_click',
              searchId,
              payload: { target: 'maps', rank: 1, tier: 'confirmed_menu' },
            },
          ],
        }),
      });
      expect(clickRes.status).toBe(202);

      // Inspect original trace detail via Admin API (must remain intact with 'súp cua')
      const detailRes = await fetch(
        `${base}/api/admin/telemetry/searches/${searchId}`,
        {
          headers: { Authorization: 'Bearer test-admin-token' },
        },
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        run: {
          search_id: string;
          session_id: string;
          query_raw: string;
          preset_id: string;
          ttfr_ms: number | null;
          total_ms: number;
        };
        spans: Array<{ stage: string }>;
        clientEvents: Array<{ event_type: string }>;
      };

      expect(detail.run.search_id).toBe(searchId);
      expect(detail.run.query_raw).toBe('súp cua');
      expect(detail.run.session_id).toBe(sessionId);
      expect(detail.run.preset_id).toBe('san-jose');
      expect(detail.run.total_ms).toBeGreaterThanOrEqual(0);
      expect(detail.spans.some((s) => s.stage === 'live.expand')).toBe(true);
      expect(detail.clientEvents.length).toBe(1);
      expect(detail.clientEvents[0].event_type).toBe('outbound_click');
    } finally {
      config.useMockData = prevMock;
    }
  });

  it('prevents concurrent /api/search requests with the same searchId from colliding via inFlightSearchIds', async () => {
    const prevMock = config.useMockData;
    config.useMockData = true;
    try {
      const base = await startTestApp('test-admin-token');
      const sharedId = 'dup-race-search-id';

      const [resA, resB] = await Promise.all([
        fetch(
          `${base}/api/search?q=${encodeURIComponent('bún bò huế')}&lat=37.3382&lng=-121.8863&radius=5&searchId=${sharedId}&sessionId=s-race-1`,
        ),
        fetch(
          `${base}/api/search?q=${encodeURIComponent('cơm tấm')}&lat=37.3382&lng=-121.8863&radius=5&searchId=${sharedId}&sessionId=s-race-2`,
        ),
      ]);

      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      const parseDoneId = async (res: Response) => {
        const text = await res.text();
        const done = text
          .split('\n\n')
          .map((c) => c.replace(/^data:\s*/, '').trim())
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { type: string; searchId?: string })
          .find((e) => e.type === 'done');
        return done?.searchId ?? null;
      };

      const [idA, idB] = await Promise.all([parseDoneId(resA), parseDoneId(resB)]);
      expect(idA).toBeTruthy();
      expect(idB).toBeTruthy();
      expect(idA).not.toBe(idB);
      expect([idA, idB]).toContain(sharedId);

      // Both search runs must persist in SQLite without either being dropped
      expect(sink!.getSearchDetail(idA!)).not.toBeNull();
      expect(sink!.getSearchDetail(idB!)).not.toBeNull();
    } finally {
      config.useMockData = prevMock;
    }
  });
});

describe('Telemetry Review Fix Regressions (H1, H3, H4, M1, M3)', () => {
  it('[H1] initTelemetry() fails open to noopSink when SQLite open fails', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-tel-h1-'));
    const blockingFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockingFile, 'x');
    const prevEnabled = config.telemetryEnabled;
    const prevPath = config.telemetryDbPath;
    try {
      shutdownTelemetry();
      config.telemetryEnabled = true;
      config.telemetryDbPath = path.join(blockingFile, 'telemetry.db');

      const returned = initTelemetry();
      expect(getSqliteTelemetrySink()).toBeNull();
      expect(getTelemetrySink()).toBe(returned);
      expect(() => returned.recordClientEvent({
        createdAt: Date.now(),
        sessionId: 's',
        searchId: null,
        eventType: 'mobile_tab_switch',
        payload: { tab: 'list' },
      })).not.toThrow();
      expect(() =>
        returned.recordSearchRunHydrateDelta({
          searchId: 's',
          estCostUsdDelta: 0.02,
          placesReconcileCallsDelta: 0,
          placesDetailsCallsDelta: 1,
        }),
      ).not.toThrow();
    } finally {
      shutdownTelemetry();
      config.telemetryEnabled = prevEnabled;
      config.telemetryDbPath = prevPath;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('[H3] createMemoryRateLimiter() enforces 5,000-bucket hard cap with O(1) eviction and window sweep', () => {
    const limiter = createMemoryRateLimiter(1, 60_000);
    const t0 = 100_000;

    // Fill all 5,000 buckets within the same window
    for (let i = 0; i < 5_000; i++) {
      expect(limiter.allow(`ip-${i}`, t0)).toBe(true);
    }
    // Oldest key is currently rate-limited (1/1 used)
    expect(limiter.allow('ip-0', t0 + 1)).toBe(false);

    // Inserting a 5,001st unique key evicts oldest ('ip-0') in O(1)
    expect(limiter.allow('ip-5000', t0 + 2)).toBe(true);
    // 'ip-0' was evicted, so it is allowed again (while 'ip-2' remains tracked)
    expect(limiter.allow('ip-2', t0 + 3)).toBe(false);
    expect(limiter.allow('ip-0', t0 + 3)).toBe(true);

    // Advancing past window sweeps expired buckets cleanly
    expect(limiter.allow('ip-2', t0 + 60_005)).toBe(true);
  });

  it('[H4] prevents UTC-midnight double-counting between live search_runs and daily_rollups in getOverview() and getCosts()', () => {
    let clockMs = Date.UTC(2026, 0, 10, 12, 0, 0); // 2026-01-10
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
      now: () => clockMs,
      searchRetentionDays: 90,
      eventRetentionDays: 30,
      rollupRetentionDays: 365,
    });
    try {
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'boundary-day-s1',
          createdAt: clockMs,
          estCostUsd: 0.05,
        }),
      );
      sink.recordClientEvent({
        createdAt: clockMs + 500,
        sessionId: 'sess-b',
        searchId: 'boundary-day-s1',
        eventType: 'outbound_click',
        payload: { target: 'maps', rank: 1 },
      });
      sink.recordClientEvent({
        createdAt: clockMs + 600,
        sessionId: 'sess-b',
        searchId: 'boundary-day-s1',
        eventType: 'refresh_live_click',
        payload: {},
      });

      // Prune on day 1 -> materializes 2026-01-10 in daily_rollups with clicks
      sink.pruneAndRollup();

      // Advance 40 days -> prunes client_events for 2026-01-10, keeps search_runs + rollup
      clockMs += 40 * 24 * 60 * 60 * 1000;
      sink.pruneAndRollup();

      // Cross the 90-day searchRetentionDays UTC midnight (now day +91) WITHOUT running pruneAndRollup yet:
      // 2026-01-10 is < liveSearchCutoffDay, yet its search_runs row still exists alongside daily_rollups!
      clockMs = Date.UTC(2026, 3, 11, 0, 5, 0); // 2026-04-11T00:05:00Z (91 days after Jan 10)

      const ov365 = sink.getOverview(365);
      expect(ov365.totalSearches).toBe(1);
      expect(ov365.cost.totalCostUsd).toBe(0.05);
      expect(ov365.quality.outboundClicks).toBe(1);
      expect(ov365.quality.refreshLiveCount).toBe(1);
      expect(ov365.dailySeries).toHaveLength(1);
      expect(ov365.dailySeries[0]).toEqual(
        expect.objectContaining({
          day: '2026-01-10',
          searches: 1,
          costUsd: 0.05,
          outboundClicks: 1,
        }),
      );

      const costs365 = sink.getCosts(365);
      expect(costs365.dailySpend).toHaveLength(1);
      expect(costs365.dailySpend[0].day).toBe('2026-01-10');
      expect(costs365.dailySpend[0].searches).toBe(1);
    } finally {
      sink.close();
    }
  });

  it('[M1] getFunnel() avoids prototype collisions, buckets invalid/missing ranks as unknown, and adminUi escapes kvList values', () => {
    const sink = new SqliteTelemetrySink({ dbPath: ':memory:', enableTimers: false });
    try {
      const now = Date.now();
      sink.recordClientEvent({
        createdAt: now,
        sessionId: 'sess-m1',
        searchId: 's-m1',
        eventType: 'outbound_click',
        payload: { target: 'toString', rank: null },
      });
      sink.recordClientEvent({
        createdAt: now,
        sessionId: 'sess-m1',
        searchId: 's-m1',
        eventType: 'outbound_click',
        payload: { target: 'constructor', rank: 0 },
      });
      sink.recordClientEvent({
        createdAt: now,
        sessionId: 'sess-m1',
        searchId: 's-m1',
        eventType: 'outbound_click',
        payload: { target: '__proto__', rank: 'bad' },
      });
      sink.recordClientEvent({
        createdAt: now,
        sessionId: 'sess-m1',
        searchId: 's-m1',
        eventType: 'outbound_click',
        payload: { target: 'maps', rank: 2 },
      });
      sink.recordClientEvent({
        createdAt: now,
        sessionId: 'sess-m1',
        searchId: 's-m1',
        eventType: 'filter_change',
        payload: { filter: 'valueOf' },
      });

      const funnel = sink.getFunnel(7);
      expect(funnel.outboundByTarget.toString).toBe(1);
      expect(funnel.outboundByTarget.constructor).toBe(1);
      expect(funnel.outboundByTarget['__proto__']).toBe(1);
      expect(funnel.outboundByTarget.maps).toBe(1);
      expect(funnel.outboundByTarget.menu).toBe(0);
      expect(funnel.outboundByRank.unknown).toBe(3);
      expect(funnel.outboundByRank['#2-3']).toBe(1);
      expect(funnel.filterUsage.valueOf).toBe(1);

      const html = renderTelemetryAdminHtml();
      expect(html).toContain("<strong>' + esc(v) + '</strong>");
      expect(html).toContain('if (res.status === 401)');
      expect(html).toContain('clearToken();');
    } finally {
      sink.close();
    }
  });

  it('[M3] backupTelemetryDbToS3() catches invalid S3 URI / adapter init errors fail-open', async () => {
    const res = await backupTelemetryDbToS3({
      s3Uri: 'https://not-an-s3-uri/bucket',
      createSnapshot: () => {
        throw new Error('should not be called');
      },
    });
    expect(res.status).toBe('failed');
    expect(res.error).toContain('Invalid TELEMETRY_S3_BACKUP_URI');
  });
});

function createIssue25MenuFixtureDb(): { dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-issue25-menu-'));
  const dbPath = path.join(dir, 'menu.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT 'SAN JOSE',
      postal_code TEXT NOT NULL DEFAULT '',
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
      is_addon INTEGER NOT NULL DEFAULT 0,
      flavor_tags TEXT NOT NULL DEFAULT '[]',
      dietary_tags TEXT NOT NULL DEFAULT '[]',
      source_url TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE dishes_fts USING fts5(
      raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
      content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
    );

    CREATE VIRTUAL TABLE dishes_fts_cjk USING fts5(
      cjk_tokens, tokenize='unicode61'
    );

    CREATE TABLE dish_embeddings (
      dish_id INTEGER PRIMARY KEY,
      model_id TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vector_i8 BLOB NOT NULL,
      l2_norm REAL NOT NULL,
      vibe_cues TEXT
    );
  `);

  const insertRest = db.prepare(
    `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, phone, website_url, source_type)
     VALUES (?, ?, 'SAN JOSE', '95122', ?, ?, '(408) 555-0100', ?, 'official_site') RETURNING id`,
  );
  const insertDish = db.prepare(
    `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
     VALUES (?, ?, ?, ?, 'Noodle Soups', ?, '$15.50', 1550, 0, ?, '[]', ?) RETURNING id`,
  );
  const insertFts = db.prepare(
    `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
     VALUES (?, ?, ?, ?, ?, ?, '')`,
  );
  const insertEmb = db.prepare(
    `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
     VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, ?)`,
  );

  // 5 distinct "Phở Gà" dishes across 3 restaurants so `pho ga` yields >= 5 FTS hits
  // (needsHyde === false) and 5 unique Stage B candidate signatures.
  const fixtureRestaurants = [
    {
      name: 'Pho Ga Nha',
      address: '100 Story Rd',
      lat: 37.3316,
      lng: -121.8568,
      url: 'https://phoganha.example.com/menu',
      dishes: [
        {
          raw: 'Phở Gà Ta',
          canonical: 'Phở Gà',
          native: 'Phở Gà',
          desc: 'Free-range chicken noodle soup with ginger',
          flavors: ['brothy', 'comforting'],
          vec: [100, 15, 0, 0],
        },
        {
          raw: 'Phở Gà Đùi',
          canonical: 'Phở Gà',
          native: 'Phở Gà',
          desc: 'Dark meat chicken thigh rice noodle soup',
          flavors: ['brothy', 'savory'],
          vec: [98, 18, 0, 0],
        },
      ],
    },
    {
      name: 'Pho Ga An Nam',
      address: '200 Story Rd',
      lat: 37.3324,
      lng: -121.8581,
      url: 'https://phogaannam.example.com/menu',
      dishes: [
        {
          raw: 'Phở Gà Xé Phay',
          canonical: 'Phở Gà',
          native: 'Phở Gà',
          desc: 'Shredded poached chicken pho broth',
          flavors: ['brothy', 'warm'],
          vec: [96, 20, 0, 0],
        },
        {
          raw: 'Phở Gà Trứng Non',
          canonical: 'Phở Gà',
          native: 'Phở Gà',
          desc: 'Chicken noodle soup with quail egg yolks',
          flavors: ['brothy', 'rich'],
          vec: [94, 22, 0, 0],
        },
      ],
    },
    {
      name: 'Pho Ga Story',
      address: '300 Story Rd',
      lat: 37.3335,
      lng: -121.8601,
      url: 'https://phogastory.example.com/menu',
      dishes: [
        {
          raw: 'Phở Gà Đặc Biệt',
          canonical: 'Phở Gà',
          native: 'Phở Gà',
          desc: 'House special chicken pho with white and dark meat',
          flavors: ['brothy', 'comforting'],
          vec: [92, 25, 0, 0],
        },
      ],
    },
  ];

  const fold = (s: string) => s.replace(/đ/g, 'd').replace(/Đ/g, 'D');
  for (const r of fixtureRestaurants) {
    const rRow = insertRest.get(r.name, r.address, r.lat, r.lng, r.url) as { id: number };
    for (const d of r.dishes) {
      const dRow = insertDish.get(
        rRow.id,
        d.raw,
        d.canonical,
        d.native,
        d.desc,
        JSON.stringify(d.flavors),
        r.url,
      ) as { id: number };
      insertFts.run(
        dRow.id,
        fold(d.raw),
        fold(d.canonical),
        fold(d.native),
        fold(d.desc),
        d.flavors.join(' '),
      );
      const vec = new Int8Array(d.vec);
      insertEmb.run(
        dRow.id,
        `hash-${dRow.id}`,
        new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
        computeL2NormInt8(vec),
      );
    }
  }

  db.close();
  return {
    dbPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('Issue #25 — L1 LRU Cache Telemetry, Raw Embed hyde_used Guard, and Reliability KPI', () => {
  it('records L1 LRU hits for hyde_cache and stage_b_verdicts without double-counting L2 hits and skips lookups on refresh', async () => {
    const fixture = createIssue25MenuFixtureDb();
    const cache = new DishCacheDb(':memory:', 60_000);
    let embedCalls = 0;
    let stageBCalls = 0;

    const makeIndex = () =>
      new LocalMenuIndex({
        dbPath: fixture.dbPath,
        minCoverageRestaurants: 3,
        cohereModelId: 'cohere.embed-multilingual-v3',
        hydeFn: async () => {
          throw new Error('hydeFn should not be called for dense raw dish query');
        },
        embedQueryFn: async () => {
          embedCalls += 1;
          const vec = new Int8Array([100, 15, 0, 0]);
          return { vector: vec, l2Norm: computeL2NormInt8(vec) };
        },
        stageBClassifyFn: async ({ candidates }) => {
          stageBCalls += 1;
          const verdicts = new Map(
            candidates.map((c) => [c.signatureHash, 'exact' as const]),
          );
          return { verdicts, modelId: 'test-stageb' };
        },
      });

    const index1 = makeIndex();
    let index2: LocalMenuIndex | null = null;
    try {
      // 1. Cold search: L1 miss -> L2 miss -> populates L1 + L2
      const ctxCold = createTelemetryContext({ searchId: 'issue25-cold' });
      const coldRes = await runWithTelemetryContext(ctxCold, () =>
        index1.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      const nCandidates = ctxCold.stageB.candidates;
      expect(nCandidates).toBe(5);
      expect(coldRes.stageBCacheHits).toBe(0);
      expect(ctxCold.cacheBreakdown.hyde_cache).toEqual({ hits: 0, misses: 1 });
      expect(ctxCold.cacheBreakdown.stage_b_verdicts).toEqual({
        hits: 0,
        misses: nCandidates,
      });
      expect(ctxCold.cacheHits).toBe(0);
      expect(ctxCold.cacheMisses).toBe(1 + nCandidates);
      expect(embedCalls).toBe(1);
      expect(stageBCalls).toBe(1);

      // 2. Warm L1 LRU search on same LocalMenuIndex instance: all hits come from L1 LRU
      const ctxWarmLru = createTelemetryContext({ searchId: 'issue25-warm-lru' });
      const warmLruRes = await runWithTelemetryContext(ctxWarmLru, () =>
        index1.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(warmLruRes.stageBCacheHits).toBe(nCandidates);
      expect(ctxWarmLru.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(ctxWarmLru.cacheBreakdown.stage_b_verdicts).toEqual({
        hits: nCandidates,
        misses: 0,
      });
      expect(ctxWarmLru.cacheHits).toBe(1 + nCandidates);
      expect(ctxWarmLru.cacheMisses).toBe(0);
      expect(embedCalls).toBe(1);
      expect(stageBCalls).toBe(1);

      // 3. Warm L2 SQLite search on fresh LocalMenuIndex instance (empty L1 LRU, shared SQLite cache):
      // L1 miss -> L2 hit must record exactly 1 hit per key with 0 misses (no double-counting!)
      index2 = makeIndex();
      const ctxWarmSqlite = createTelemetryContext({ searchId: 'issue25-warm-sqlite' });
      const warmSqliteRes = await runWithTelemetryContext(ctxWarmSqlite, () =>
        index2!.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(warmSqliteRes.stageBCacheHits).toBe(nCandidates);
      expect(ctxWarmSqlite.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(ctxWarmSqlite.cacheBreakdown.stage_b_verdicts).toEqual({
        hits: nCandidates,
        misses: 0,
      });
      expect(ctxWarmSqlite.cacheHits).toBe(1 + nCandidates);
      expect(ctxWarmSqlite.cacheMisses).toBe(0);
      expect(embedCalls).toBe(1);
      expect(stageBCalls).toBe(1);

      // 4. Refresh bypass (`refresh: true`): neither L1 nor L2 is consulted -> 0 hits, 0 misses
      const ctxRefresh = createTelemetryContext({ searchId: 'issue25-refresh' });
      await runWithTelemetryContext(ctxRefresh, () =>
        index1.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
          refresh: true,
        }),
      );
      expect(ctxRefresh.cacheBreakdown.hyde_cache).toBeUndefined();
      expect(ctxRefresh.cacheBreakdown.stage_b_verdicts).toBeUndefined();
      expect(ctxRefresh.cacheHits).toBe(0);
      expect(ctxRefresh.cacheMisses).toBe(0);
      expect(embedCalls).toBe(2);
      expect(stageBCalls).toBe(2);
    } finally {
      index1.close();
      index2?.close();
      cache.close();
      fixture.cleanup();
    }
  });

  it('never marks hydeUsed on raw non-HyDE embed cache hits (including legacy SQLite rows), while preserving vibe HyDE and HyDE-null fallback semantics', async () => {
    const fixture = createIssue25MenuFixtureDb();
    const cache = new DishCacheDb(':memory:', 60_000);
    const modelId = 'cohere.embed-multilingual-v3';
    const rawCacheKey = `dish::raw::${modelId}::pho ga`;
    const vec = new Int8Array([100, 15, 0, 0]);

    const makeIndex = (hydeResult: { hydeText: string; canonicalTitle: string | null; modelId: string } | null) =>
      new LocalMenuIndex({
        dbPath: fixture.dbPath,
        minCoverageRestaurants: 3,
        cohereModelId: modelId,
        hydeFn: async () => hydeResult,
        embedQueryFn: async () => ({ vector: vec, l2Norm: computeL2NormInt8(vec) }),
        stageBClassifyFn: async ({ candidates }) => ({
          verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
          modelId: 'test-stageb',
        }),
      });

    const rawIdx1 = makeIndex(null);
    let rawIdx2: LocalMenuIndex | null = null;
    let legacyIdx: LocalMenuIndex | null = null;
    let vibeIdx1: LocalMenuIndex | null = null;
    let vibeIdx2: LocalMenuIndex | null = null;
    let fallbackIdx1: LocalMenuIndex | null = null;
    let fallbackIdx2: LocalMenuIndex | null = null;
    let wsSeededIdx: LocalMenuIndex | null = null;
    let wsColdIdx: LocalMenuIndex | null = null;

    try {
      // --- A. Dense dish query (`pho ga`, >= 5 FTS hits -> needsHyde === false) ---
      const ctxCold = createTelemetryContext({ searchId: 'raw-cold' });
      const resCold = await runWithTelemetryContext(ctxCold, () =>
        rawIdx1.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxCold.hydeUsed).toBe(false);
      expect(ctxCold.hydeCacheHit).toBe(false);
      expect(resCold.hydeCacheHit).toBe(false);
      expect(resCold.hydeText).toBeNull();
      const persistedRaw = await cache.getHydeEntry(rawCacheKey);
      expect(persistedRaw).not.toBeNull();
      expect(persistedRaw?.hydeText).toBe('');

      // Warm L1 LRU hit
      const ctxWarmLru = createTelemetryContext({ searchId: 'raw-warm-lru' });
      const resWarmLru = await runWithTelemetryContext(ctxWarmLru, () =>
        rawIdx1.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxWarmLru.hydeUsed).toBe(false);
      expect(ctxWarmLru.hydeCacheHit).toBe(false);
      expect(resWarmLru.hydeCacheHit).toBe(true);
      expect(ctxWarmLru.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(resWarmLru.hydeText).toBeNull();

      // Warm L2 SQLite hit (fresh LocalMenuIndex instance)
      rawIdx2 = makeIndex(null);
      const ctxWarmSqlite = createTelemetryContext({ searchId: 'raw-warm-sqlite' });
      const resWarmSqlite = await runWithTelemetryContext(ctxWarmSqlite, () =>
        rawIdx2!.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxWarmSqlite.hydeUsed).toBe(false);
      expect(ctxWarmSqlite.hydeCacheHit).toBe(false);
      expect(resWarmSqlite.hydeCacheHit).toBe(true);
      expect(ctxWarmSqlite.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(resWarmSqlite.hydeText).toBeNull();

      // Legacy SQLite row regression: row persisted with hydeText = raw embedQueryText
      await cache.setHydeEntry(rawCacheKey, {
        hydeText: 'pho ga',
        canonicalTitle: null,
        modelId,
        queryVector: vec,
      });
      legacyIdx = makeIndex(null);
      const ctxLegacyL2 = createTelemetryContext({ searchId: 'raw-legacy-l2' });
      const resLegacyL2 = await runWithTelemetryContext(ctxLegacyL2, () =>
        legacyIdx!.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxLegacyL2.hydeUsed).toBe(false);
      expect(ctxLegacyL2.hydeCacheHit).toBe(false);
      expect(resLegacyL2.hydeCacheHit).toBe(true);
      expect(ctxLegacyL2.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(resLegacyL2.hydeText).toBeNull();

      // Subsequent L1 LRU hit after loading legacy SQLite row must also keep hydeUsed = false
      const ctxLegacyL1 = createTelemetryContext({ searchId: 'raw-legacy-l1' });
      const resLegacyL1 = await runWithTelemetryContext(ctxLegacyL1, () =>
        legacyIdx!.searchLocalIndex({
          query: 'pho ga',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxLegacyL1.hydeUsed).toBe(false);
      expect(ctxLegacyL1.hydeCacheHit).toBe(false);
      expect(resLegacyL1.hydeCacheHit).toBe(true);
      expect(ctxLegacyL1.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(resLegacyL1.hydeText).toBeNull();

      // --- B. Control case: Vibe query (needsHyde === true) with real HyDE output ---
      const expectedHyde = 'warm comforting rainy day chicken noodle broth Pho Ga';
      const expectedTitle = 'Comforting Rainy Day Chicken Broth';
      vibeIdx1 = makeIndex({
        hydeText: expectedHyde,
        canonicalTitle: expectedTitle,
        modelId: 'test-haiku',
      });
      const ctxVibeCold = createTelemetryContext({ searchId: 'vibe-cold' });
      const resVibeCold = await runWithTelemetryContext(ctxVibeCold, () =>
        vibeIdx1!.searchLocalIndex({
          query: 'comforting rainy day broth',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(resVibeCold.isVibeQuery).toBe(true);
      expect(ctxVibeCold.hydeUsed).toBe(true);
      expect(ctxVibeCold.hydeCacheHit).toBe(false);
      expect(resVibeCold.hydeText).toBe(expectedHyde);
      expect(resVibeCold.canonicalTitle).toBe(expectedTitle);

      // Warm L1 LRU hit on vibe query
      const ctxVibeWarmLru = createTelemetryContext({ searchId: 'vibe-warm-lru' });
      const resVibeWarmLru = await runWithTelemetryContext(ctxVibeWarmLru, () =>
        vibeIdx1!.searchLocalIndex({
          query: 'comforting rainy day broth',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxVibeWarmLru.hydeUsed).toBe(true);
      expect(ctxVibeWarmLru.hydeCacheHit).toBe(true);
      expect(resVibeWarmLru.hydeCacheHit).toBe(true);
      expect(resVibeWarmLru.hydeText).toBe(expectedHyde);
      expect(resVibeWarmLru.canonicalTitle).toBe(expectedTitle);
      expect(ctxVibeWarmLru.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });

      // Warm L2 SQLite hit on vibe query
      vibeIdx2 = makeIndex(null);
      const ctxVibeWarmSqlite = createTelemetryContext({ searchId: 'vibe-warm-sqlite' });
      const resVibeWarmSqlite = await runWithTelemetryContext(ctxVibeWarmSqlite, () =>
        vibeIdx2!.searchLocalIndex({
          query: 'comforting rainy day broth',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxVibeWarmSqlite.hydeUsed).toBe(true);
      expect(ctxVibeWarmSqlite.hydeCacheHit).toBe(true);
      expect(resVibeWarmSqlite.hydeCacheHit).toBe(true);
      expect(resVibeWarmSqlite.hydeText).toBe(expectedHyde);
      expect(resVibeWarmSqlite.canonicalTitle).toBe(expectedTitle);

      // --- C. Control case: needsHyde === true when hydeFn returns null (embed fallback) ---
      fallbackIdx1 = makeIndex(null);
      const ctxFallbackCold = createTelemetryContext({ searchId: 'hyde-fallback-cold' });
      const resFallbackCold = await runWithTelemetryContext(ctxFallbackCold, () =>
        fallbackIdx1!.searchLocalIndex({
          query: 'cozy winter noodle soup',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxFallbackCold.hydeUsed).toBe(false);
      expect(resFallbackCold.hydeCacheHit).toBe(false);
      expect(resFallbackCold.hydeText).toBeNull();

      // Warm L1 LRU hit after HyDE fallback must still report hydeUsed === false
      const ctxFallbackWarmLru = createTelemetryContext({ searchId: 'hyde-fallback-lru' });
      const resFallbackWarmLru = await runWithTelemetryContext(ctxFallbackWarmLru, () =>
        fallbackIdx1!.searchLocalIndex({
          query: 'cozy winter noodle soup',
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxFallbackWarmLru.hydeUsed).toBe(false);
      expect(resFallbackWarmLru.hydeCacheHit).toBe(true);
      expect(ctxFallbackWarmLru.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(resFallbackWarmLru.hydeText).toBeNull();

      // Warm L2 SQLite hit after HyDE fallback must also report hydeUsed === false
      fallbackIdx2 = makeIndex(null);
      const ctxFallbackWarmSqlite = createTelemetryContext({
        searchId: 'hyde-fallback-sqlite',
      });
      const resFallbackWarmSqlite = await runWithTelemetryContext(
        ctxFallbackWarmSqlite,
        () =>
          fallbackIdx2!.searchLocalIndex({
            query: 'cozy winter noodle soup',
            lat: 37.332,
            lng: -121.858,
            radiusMiles: 5,
            cache,
          }),
      );
      expect(ctxFallbackWarmSqlite.hydeUsed).toBe(false);
      expect(resFallbackWarmSqlite.hydeCacheHit).toBe(true);
      expect(ctxFallbackWarmSqlite.cacheBreakdown.hyde_cache).toEqual({
        hits: 1,
        misses: 0,
      });
      expect(resFallbackWarmSqlite.hydeText).toBeNull();

      // --- D. Whitespace-only HyDE text regression (pre-seeded SQLite row + cold hydeFn return) ---
      const wsSeededQuery = 'cozy warm spicy broth';
      const wsSeededKey = `vibe::hyde::${modelId}::${wsSeededQuery}`;
      await cache.setHydeEntry(wsSeededKey, {
        hydeText: '   ',
        canonicalTitle: null,
        modelId,
        queryVector: vec,
      });
      wsSeededIdx = makeIndex(null);
      const ctxWsSeededL2 = createTelemetryContext({ searchId: 'vibe-ws-seeded-l2' });
      const resWsSeededL2 = await runWithTelemetryContext(ctxWsSeededL2, () =>
        wsSeededIdx!.searchLocalIndex({
          query: wsSeededQuery,
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(resWsSeededL2.hydeCacheHit).toBe(true);
      expect(ctxWsSeededL2.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(ctxWsSeededL2.hydeUsed).toBe(false);
      expect(resWsSeededL2.hydeText).toBeNull();

      const ctxWsSeededL1 = createTelemetryContext({ searchId: 'vibe-ws-seeded-l1' });
      const resWsSeededL1 = await runWithTelemetryContext(ctxWsSeededL1, () =>
        wsSeededIdx!.searchLocalIndex({
          query: wsSeededQuery,
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(resWsSeededL1.hydeCacheHit).toBe(true);
      expect(ctxWsSeededL1.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(ctxWsSeededL1.hydeUsed).toBe(false);
      expect(resWsSeededL1.hydeText).toBeNull();

      // Cold hydeFn returning whitespace-only text must treat it as fallback (store '', span 'error')
      const wsColdQuery = 'hearty soothing herbal soup';
      const wsColdKey = `vibe::hyde::${modelId}::${wsColdQuery}`;
      wsColdIdx = makeIndex({
        hydeText: '   ',
        canonicalTitle: 'Should Not Persist',
        modelId: 'test-haiku',
      });
      const ctxWsCold = createTelemetryContext({ searchId: 'vibe-ws-cold' });
      const resWsCold = await runWithTelemetryContext(ctxWsCold, () =>
        wsColdIdx!.searchLocalIndex({
          query: wsColdQuery,
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(ctxWsCold.hydeUsed).toBe(false);
      expect(resWsCold.hydeText).toBeNull();
      expect(resWsCold.canonicalTitle).toBeNull();
      expect(
        ctxWsCold.spans.find((s) => s.stage === 'tier0.hyde')?.status,
      ).toBe('error');
      const persistedWsCold = await cache.getHydeEntry(wsColdKey);
      expect(persistedWsCold?.hydeText).toBe('');

      const ctxWsColdWarmLru = createTelemetryContext({ searchId: 'vibe-ws-cold-lru' });
      const resWsColdWarmLru = await runWithTelemetryContext(ctxWsColdWarmLru, () =>
        wsColdIdx!.searchLocalIndex({
          query: wsColdQuery,
          lat: 37.332,
          lng: -121.858,
          radiusMiles: 5,
          cache,
        }),
      );
      expect(resWsColdWarmLru.hydeCacheHit).toBe(true);
      expect(ctxWsColdWarmLru.cacheBreakdown.hyde_cache).toEqual({ hits: 1, misses: 0 });
      expect(ctxWsColdWarmLru.hydeUsed).toBe(false);
      expect(resWsColdWarmLru.hydeText).toBeNull();
    } finally {
      rawIdx1.close();
      rawIdx2?.close();
      legacyIdx?.close();
      vibeIdx1?.close();
      vibeIdx2?.close();
      fallbackIdx1?.close();
      fallbackIdx2?.close();
      wsSeededIdx?.close();
      wsColdIdx?.close();
      cache.close();
      fixture.cleanup();
    }
  });

  it('surfaces stageErrorCount and apiErrorCount in getOverview().latency and Reliability KPI without inflating stream errorCount', () => {
    const nowMs = Date.UTC(2026, 6, 10, 12, 0, 0);
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      enableTimers: false,
      now: () => nowMs,
    });
    try {
      // Healthy non-mock search run (errorCode: null)
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'rel-live-1',
          createdAt: nowMs - 1_000,
          mockMode: false,
          errorCode: null,
        }),
      );
      // Mock search run with errors (must be excluded when includeMock = false, included when true)
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'rel-mock-1',
          createdAt: nowMs - 1_000,
          mockMode: true,
          searchSource: 'mock',
          errorCode: null,
        }),
      );

      // In-window non-mock pipeline_spans: 2 failures (error + timeout) + 3 non-errors (ok, cache_hit, aborted)
      sink.recordSpan({
        searchId: 'rel-live-1',
        sourceApp: 'web_server',
        stage: 'live.grounding',
        startedAt: nowMs - 900,
        durationMs: 420,
        status: 'error',
      });
      sink.recordSpan({
        searchId: 'rel-live-1',
        sourceApp: 'web_server',
        stage: 'tier0.stage_b',
        startedAt: nowMs - 800,
        durationMs: 3000,
        status: 'timeout',
      });
      sink.recordSpan({
        searchId: 'rel-live-1',
        sourceApp: 'web_server',
        stage: 'tier0.fts',
        startedAt: nowMs - 700,
        durationMs: 10,
        status: 'ok',
      });
      sink.recordSpan({
        searchId: 'rel-live-1',
        sourceApp: 'web_server',
        stage: 'tier0.hyde',
        startedAt: nowMs - 650,
        durationMs: 0,
        status: 'cache_hit',
      });
      sink.recordSpan({
        searchId: 'rel-live-1',
        sourceApp: 'web_server',
        stage: 'live.discover',
        startedAt: nowMs - 600,
        durationMs: 150,
        status: 'aborted',
      });

      // Out-of-window (> 7d) error span -> must be excluded from 7d overview
      sink.recordSpan({
        searchId: 'rel-live-1',
        sourceApp: 'web_server',
        stage: 'live.grounding',
        startedAt: nowMs - 10 * 24 * 60 * 60 * 1000,
        durationMs: 500,
        status: 'error',
      });

      // Mock search error span -> excluded when includeMock = false, included when true
      sink.recordSpan({
        searchId: 'rel-mock-1',
        sourceApp: 'web_server',
        stage: 'live.grounding',
        startedAt: nowMs - 500,
        durationMs: 250,
        status: 'error',
      });

      // In-window non-mock api_usage_events: 2 linked failures + 1 unlinked (searchId: null) failure
      // + 2 non-errors (ok, aborted)
      const baseApi = {
        sourceApp: 'web_server' as const,
        provider: 'bedrock' as const,
        operation: 'nova_grounding',
        modelOrSku: 'us.amazon.nova-2-lite-v1:0',
        inputTokens: 0,
        outputTokens: 0,
        requestUnits: 1,
        estCostUsd: 0,
        latencyMs: 300,
        httpStatus: 500,
        retries: 0,
        errorMessage: 'upstream error',
      };
      sink.recordApiUsage({
        ...baseApi,
        searchId: 'rel-live-1',
        createdAt: nowMs - 900,
        status: 'error',
      });
      sink.recordApiUsage({
        ...baseApi,
        searchId: 'rel-live-1',
        createdAt: nowMs - 850,
        status: 'timeout',
        errorMessage: 'timed out',
      });
      sink.recordApiUsage({
        ...baseApi,
        searchId: null,
        operation: 'embed_query',
        createdAt: nowMs - 800,
        status: 'error',
      });
      sink.recordApiUsage({
        ...baseApi,
        searchId: 'rel-live-1',
        createdAt: nowMs - 750,
        status: 'ok',
        httpStatus: 200,
        errorMessage: null,
      });
      sink.recordApiUsage({
        ...baseApi,
        searchId: 'rel-live-1',
        createdAt: nowMs - 700,
        status: 'aborted',
        httpStatus: null,
        errorMessage: null,
      });

      // Out-of-window (> 7d) API error -> excluded from 7d overview
      sink.recordApiUsage({
        ...baseApi,
        searchId: 'rel-live-1',
        createdAt: nowMs - 10 * 24 * 60 * 60 * 1000,
        status: 'error',
      });

      // Mock search API error -> excluded when includeMock = false, included when true
      sink.recordApiUsage({
        ...baseApi,
        searchId: 'rel-mock-1',
        createdAt: nowMs - 500,
        status: 'error',
      });

      const liveOv = sink.getOverview(7, false);
      expect(liveOv.latency.errorCount).toBe(0);
      expect(liveOv.latency.errorRate).toBe(0);
      expect(liveOv.latency.stageErrorCount).toBe(2);
      expect(liveOv.latency.apiErrorCount).toBe(3);

      const allOv = sink.getOverview(7, true);
      expect(allOv.latency.errorCount).toBe(0);
      expect(allOv.latency.errorRate).toBe(0);
      expect(allOv.latency.stageErrorCount).toBe(3);
      expect(allOv.latency.apiErrorCount).toBe(4);

      const html = renderTelemetryAdminHtml();
      expect(html).toContain("'Reliability'");
      expect(html).toContain('l.stageErrorCount');
      expect(html).toContain('l.apiErrorCount');
      expect(html).toContain('pct(l.errorRate)');
    } finally {
      sink.close();
    }
  });
});

describe('Issue #32 — places_search_ids_only SKU & search_run_hydrate_delta', () => {
  it('applies search_run_hydrate_delta before flush in same transaction and reports places_search_ids_only at $0 in getCosts()', () => {
    const nowMs = Date.parse('2026-06-14T18:00:00.000Z');
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      flushBatchSize: 100,
      enableTimers: false,
      now: () => nowMs,
    });

    try {
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'hydrate-before-flush-1',
          createdAt: nowMs - 1_000,
          estCostUsd: 0.02,
          placesTextSearchCalls: 0,
          placesReconcileCalls: 0,
          placesDetailsCalls: 1,
        }),
      );
      sink.recordApiUsage({
        searchId: 'hydrate-before-flush-1',
        sourceApp: 'web_server',
        createdAt: nowMs - 800,
        provider: 'google_places',
        operation: 'reconcile_ids_only',
        modelOrSku: 'places_search_ids_only',
        inputTokens: 0,
        outputTokens: 0,
        requestUnits: 2,
        estCostUsd: 0,
        latencyMs: 65,
        status: 'ok',
        httpStatus: 200,
        retries: 0,
        errorMessage: null,
      });
      sink.recordSearchRunHydrateDelta({
        searchId: 'hydrate-before-flush-1',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 2,
      });

      expect(sink.getBufferedCount()).toBe(3);
      sink.flush();
      expect(sink.getBufferedCount()).toBe(0);

      const detail = sink.getSearchDetail('hydrate-before-flush-1');
      expect(detail).not.toBeNull();
      const run = detail!.run as Record<string, unknown>;
      expect(run.est_cost_usd).toBe(0.06);
      expect(run.places_reconcile_calls).toBe(0);
      expect(run.places_details_calls).toBe(3);

      const overview = sink.getOverview(7);
      expect(overview.cost.totalCostUsd).toBe(0.06);

      const costs = sink.getCosts(7);
      const idsOnlyModel = costs.byModel.find(
        (m) => m.model_or_sku === 'places_search_ids_only',
      );
      expect(idsOnlyModel).toBeDefined();
      expect(idsOnlyModel?.call_count).toBe(1);
      expect(idsOnlyModel?.total_cost_usd).toBe(0);

      expect(costs.dailySpend).toHaveLength(1);
      expect(costs.dailySpend[0].total_cost_usd).toBe(0.06);
      expect(costs.dailySpend[0].places_calls).toBe(3);
    } finally {
      sink.close();
    }
  });

  it('applies search_run_hydrate_delta even when queued BEFORE search_run in the same flush batch', () => {
    const nowMs = Date.parse('2026-06-14T18:05:00.000Z');
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      flushBatchSize: 100,
      enableTimers: false,
      now: () => nowMs,
    });

    try {
      sink.recordSearchRunHydrateDelta({
        searchId: 'hydrate-reversed-order-1',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 1,
        placesDetailsCallsDelta: 2,
      });
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'hydrate-reversed-order-1',
          createdAt: nowMs - 500,
          estCostUsd: 0.02,
          placesReconcileCalls: 0,
          placesDetailsCalls: 1,
        }),
      );

      sink.flush();

      const detail = sink.getSearchDetail('hydrate-reversed-order-1');
      expect(detail).not.toBeNull();
      const run = detail!.run as Record<string, unknown>;
      expect(run.est_cost_usd).toBe(0.06);
      expect(run.places_reconcile_calls).toBe(1);
      expect(run.places_details_calls).toBe(3);
    } finally {
      sink.close();
    }
  });

  it('accumulates multiple post-flush deltas without floating-point drift', () => {
    const nowMs = Date.parse('2026-06-14T18:10:00.000Z');
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      flushBatchSize: 100,
      enableTimers: false,
      now: () => nowMs,
    });

    try {
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'hydrate-post-flush-1',
          createdAt: nowMs - 1_000,
          estCostUsd: 0.02,
          placesReconcileCalls: 0,
          placesDetailsCalls: 1,
        }),
      );
      sink.flush();

      sink.recordSearchRunHydrateDelta({
        searchId: 'hydrate-post-flush-1',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 2,
      });
      sink.flush();

      sink.recordSearchRunHydrateDelta({
        searchId: 'hydrate-post-flush-1',
        estCostUsdDelta: 0.035,
        placesReconcileCallsDelta: 1,
        placesDetailsCallsDelta: 1,
      });
      sink.flush();

      const detail = sink.getSearchDetail('hydrate-post-flush-1');
      const run = detail!.run as Record<string, unknown>;
      expect(run.est_cost_usd).toBe(0.095);
      expect(run.places_reconcile_calls).toBe(1);
      expect(run.places_details_calls).toBe(4);
    } finally {
      sink.close();
    }
  });

  it('safely handles unknown searchId, empty searchId, and zero/negative/NaN/Infinity deltas', () => {
    const nowMs = Date.parse('2026-06-14T18:15:00.000Z');
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      flushBatchSize: 100,
      enableTimers: false,
      now: () => nowMs,
    });

    try {
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'hydrate-safe-1',
          createdAt: nowMs - 1_000,
          estCostUsd: 0.02,
          placesReconcileCalls: 1,
          placesDetailsCalls: 1,
        }),
      );
      sink.flush();

      // Unknown searchId -> 0-row safe no-op
      sink.recordSearchRunHydrateDelta({
        searchId: 'does-not-exist',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 2,
      });

      // Empty/whitespace searchId & all-zero / negative / NaN deltas -> ignored pre-enqueue
      sink.recordSearchRunHydrateDelta({
        searchId: '   ',
        estCostUsdDelta: 0.02,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 1,
      });
      sink.recordSearchRunHydrateDelta({
        searchId: 'hydrate-safe-1',
        estCostUsdDelta: 0,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 0,
      });
      sink.recordSearchRunHydrateDelta({
        searchId: 'hydrate-safe-1',
        estCostUsdDelta: -0.05,
        placesReconcileCallsDelta: -2,
        placesDetailsCallsDelta: Number.NaN,
      });

      // Mixed invalid + valid delta -> clamps non-finite to 0 while applying valid count
      sink.recordSearchRunHydrateDelta({
        searchId: 'hydrate-safe-1',
        estCostUsdDelta: Number.POSITIVE_INFINITY,
        placesReconcileCallsDelta: Number.NEGATIVE_INFINITY,
        placesDetailsCallsDelta: 1,
      });

      expect(() => sink.flush()).not.toThrow();
      expect(sink.getDroppedEventsTotal()).toBe(0);
      expect(sink.getSearchDetail('does-not-exist')).toBeNull();

      const detail = sink.getSearchDetail('hydrate-safe-1');
      const run = detail!.run as Record<string, unknown>;
      expect(run.est_cost_usd).toBe(0.02);
      expect(run.places_reconcile_calls).toBe(1);
      expect(run.places_details_calls).toBe(2);
    } finally {
      sink.close();
    }
  });

  it('recomputes daily_rollups via pruneAndRollup() without UTC-midnight skew and preserves cost after retention pruning', () => {
    let fakeNow = Date.parse('2026-06-14T23:59:00.000Z');
    const sink = new SqliteTelemetrySink({
      dbPath: ':memory:',
      flushBatchSize: 100,
      searchRetentionDays: 90,
      enableTimers: false,
      now: () => fakeNow,
    });

    try {
      sink.recordSearchRun(
        makeSearchRun({
          searchId: 'midnight-search-1',
          createdAt: fakeNow,
          estCostUsd: 0.02,
          placesReconcileCalls: 0,
          placesDetailsCalls: 1,
        }),
      );
      sink.pruneAndRollup();

      expect(sink.getOverview(7).cost.totalCostUsd).toBe(0.02);

      // Advance past UTC midnight into Day 2 and apply lazy hydration delta for Day 1's search
      fakeNow = Date.parse('2026-06-15T00:05:00.000Z');
      sink.recordSearchRunHydrateDelta({
        searchId: 'midnight-search-1',
        estCostUsdDelta: 0.04,
        placesReconcileCallsDelta: 0,
        placesDetailsCallsDelta: 2,
      });
      sink.pruneAndRollup();

      // Advance 100 days past 90-day searchRetentionDays so raw search_runs row is pruned
      fakeNow = Date.parse('2026-09-23T12:00:00.000Z');
      sink.pruneAndRollup();

      expect(sink.getSearchDetail('midnight-search-1')).toBeNull();
      const overview = sink.getOverview(365);
      expect(overview.cost.totalCostUsd).toBe(0.06);

      const day1 = overview.dailySeries.find((d) => d.day === '2026-06-14');
      const day2 = overview.dailySeries.find((d) => d.day === '2026-06-15');
      expect(day1?.costUsd).toBe(0.06);
      expect(day2).toBeUndefined();
    } finally {
      sink.close();
    }
  });
});
