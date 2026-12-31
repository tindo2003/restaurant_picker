import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { config } from './config.js';
import { searchRouter } from './routes/search.js';
import {
  createMemoryRateLimiter,
  createTelemetryRouter,
  timingSafeTokenMatch,
} from './routes/telemetry.js';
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

