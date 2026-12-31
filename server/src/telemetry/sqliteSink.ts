import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { emitStructuredLog } from './logger.js';
import type {
  ApiUsageEvent,
  ClientEventRecord,
  PipelineSpanEvent,
  SearchRunEvent,
  SystemSnapshotEvent,
  TelemetrySink,
} from './types.js';

type BufferedEvent =
  | { kind: 'search_run'; data: SearchRunEvent }
  | { kind: 'pipeline_span'; data: PipelineSpanEvent }
  | { kind: 'api_usage'; data: ApiUsageEvent }
  | { kind: 'client_event'; data: ClientEventRecord }
  | { kind: 'system_snapshot'; data: SystemSnapshotEvent };

export interface SqliteTelemetryOptions {
  dbPath?: string;
  maxBufferSize?: number;
  flushBatchSize?: number;
  flushIntervalMs?: number;
  maxDbMb?: number;
  searchRetentionDays?: number;
  eventRetentionDays?: number;
  rollupRetentionDays?: number;
  now?: () => number;
  enableTimers?: boolean;
}

export interface SearchFilterOptions {
  days?: number;
  limit?: number;
  offset?: number;
  problem?:
    | 'all'
    | 'zero_results'
    | 'backfill'
    | 'stage_b_issue'
    | 'refresh_live'
    | 'aborted'
    | 'error'
    | 'no_click';
  query?: string;
}

const DEFAULT_MAX_BUFFER = 2_000;
const DEFAULT_FLUSH_BATCH = 50;
const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DAY_MS = 24 * 60 * 60 * 1000;

function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  if (sortedAsc.length === 1) return Math.round(sortedAsc[0] * 100) / 100;
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const val =
    lo === hi
      ? sortedAsc[lo]
      : sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
  return Math.round(val * 100) / 100;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function dayKeyUtc(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/**
 * Dedicated WAL-mode SQLite telemetry store (`data/telemetry.db`, isolated from `data/cache.db`).
 * Implements fail-open batched ring-buffer ingestion, 6-hour rolling retention + daily rollups,
 * `VACUUM INTO` consistent snapshots for S3 backup, and analytical queries for the Admin UI.
 */
export class SqliteTelemetrySink implements TelemetrySink {
  readonly dbPath: string;
  private db: DatabaseSync;
  private readonly maxBufferSize: number;
  private readonly flushBatchSize: number;
  private readonly maxDbBytes: number;
  private readonly searchRetentionDays: number;
  private readonly eventRetentionDays: number;
  private readonly rollupRetentionDays: number;
  private readonly now: () => number;

  private buffer: BufferedEvent[] = [];
  private droppedEventsTotal = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: SqliteTelemetryOptions = {}) {
    this.dbPath = options.dbPath ?? config.telemetryDbPath;
    this.maxBufferSize = options.maxBufferSize ?? DEFAULT_MAX_BUFFER;
    this.flushBatchSize = options.flushBatchSize ?? DEFAULT_FLUSH_BATCH;
    this.maxDbBytes = (options.maxDbMb ?? config.telemetryMaxDbMb) * 1024 * 1024;
    this.searchRetentionDays =
      options.searchRetentionDays ?? config.telemetrySearchRetentionDays;
    this.eventRetentionDays =
      options.eventRetentionDays ?? config.telemetryEventRetentionDays;
    this.rollupRetentionDays =
      options.rollupRetentionDays ?? config.telemetryRollupRetentionDays;
    this.now = options.now ?? Date.now;

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA busy_timeout = 3000;');
    }
    this.initSchema();

    const enableTimers = options.enableTimers ?? this.dbPath !== ':memory:';
    if (enableTimers) {
      const flushMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
      this.flushTimer = setInterval(() => this.flush(), flushMs);
      this.flushTimer.unref();

      this.pruneTimer = setInterval(() => this.pruneAndRollup(), PRUNE_INTERVAL_MS);
      this.pruneTimer.unref();
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_runs (
        search_id TEXT PRIMARY KEY,
        session_id TEXT,
        source_app TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        day_utc TEXT NOT NULL,
        query_raw TEXT NOT NULL,
        query_norm TEXT NOT NULL,
        query_type TEXT,
        selected_dishes_json TEXT NOT NULL,
        literal INTEGER NOT NULL,
        refresh INTEGER NOT NULL,
        offset_val INTEGER NOT NULL,
        lat_round REAL,
        lng_round REAL,
        preset_id TEXT,
        requested_radius_mi REAL NOT NULL,
        effective_radius_mi REAL NOT NULL,
        widened INTEGER NOT NULL,
        in_indexed_coverage INTEGER NOT NULL,
        search_source TEXT NOT NULL,
        mock_mode INTEGER NOT NULL,
        confirmed_count INTEGER NOT NULL,
        mentioned_count INTEGER NOT NULL,
        similar_count INTEGER NOT NULL,
        cuisine_only_count INTEGER NOT NULL,
        chip_count INTEGER NOT NULL,
        stage_b_candidates INTEGER NOT NULL,
        stage_b_cache_hits INTEGER NOT NULL,
        stage_b_exact INTEGER NOT NULL,
        stage_b_similar INTEGER NOT NULL,
        stage_b_reject INTEGER NOT NULL,
        stage_b_omitted INTEGER NOT NULL,
        stage_b_failed_closed INTEGER NOT NULL,
        hyde_used INTEGER NOT NULL,
        hyde_cache_hit INTEGER NOT NULL,
        vector_used INTEGER NOT NULL,
        ttfr_ms REAL,
        total_ms REAL NOT NULL,
        local_index_ms REAL,
        hydration_ms REAL,
        est_cost_usd REAL NOT NULL,
        bedrock_calls INTEGER NOT NULL,
        bedrock_input_tokens INTEGER NOT NULL,
        bedrock_output_tokens INTEGER NOT NULL,
        cohere_embed_tokens INTEGER NOT NULL,
        grounding_calls INTEGER NOT NULL,
        places_text_search_calls INTEGER NOT NULL,
        places_reconcile_calls INTEGER NOT NULL,
        places_details_calls INTEGER NOT NULL,
        gemini_calls INTEGER NOT NULL,
        cache_hits INTEGER NOT NULL,
        cache_misses INTEGER NOT NULL,
        cache_breakdown_json TEXT NOT NULL,
        aborted INTEGER NOT NULL,
        error_code TEXT,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_search_runs_created ON search_runs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_search_runs_day ON search_runs(day_utc);
      CREATE INDEX IF NOT EXISTS idx_search_runs_session ON search_runs(session_id);
      CREATE INDEX IF NOT EXISTS idx_search_runs_query_norm ON search_runs(query_norm);

      CREATE TABLE IF NOT EXISTS pipeline_spans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        search_id TEXT NOT NULL,
        source_app TEXT NOT NULL,
        stage TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        duration_ms REAL NOT NULL,
        status TEXT NOT NULL,
        meta_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_pipeline_spans_search ON pipeline_spans(search_id);
      CREATE INDEX IF NOT EXISTS idx_pipeline_spans_started ON pipeline_spans(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pipeline_spans_stage ON pipeline_spans(stage, started_at DESC);

      CREATE TABLE IF NOT EXISTS api_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        search_id TEXT,
        source_app TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        provider TEXT NOT NULL,
        operation TEXT NOT NULL,
        model_or_sku TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        request_units INTEGER NOT NULL,
        est_cost_usd REAL NOT NULL,
        latency_ms REAL NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER,
        retries INTEGER NOT NULL,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_api_usage_search ON api_usage_events(search_id);
      CREATE INDEX IF NOT EXISTS idx_api_usage_created ON api_usage_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_api_usage_provider ON api_usage_events(provider, created_at DESC);

      CREATE TABLE IF NOT EXISTS client_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        search_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_client_events_created ON client_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_client_events_search ON client_events(search_id);
      CREATE INDEX IF NOT EXISTS idx_client_events_type ON client_events(event_type, created_at DESC);

      CREATE TABLE IF NOT EXISTS daily_rollups (
        day_utc TEXT PRIMARY KEY,
        total_searches INTEGER NOT NULL,
        zero_result_searches INTEGER NOT NULL,
        backfill_searches INTEGER NOT NULL,
        stage_b_fail_closed INTEGER NOT NULL,
        aborted_searches INTEGER NOT NULL,
        error_searches INTEGER NOT NULL,
        total_cost_usd REAL NOT NULL,
        avg_total_ms REAL NOT NULL,
        avg_ttfr_ms REAL,
        outbound_clicks INTEGER NOT NULL,
        refresh_live_clicks INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        rss_mb REAL NOT NULL,
        heap_used_mb REAL NOT NULL,
        cache_db_mb REAL NOT NULL,
        menu_db_mb REAL NOT NULL,
        telemetry_storage_mb REAL NOT NULL,
        active_sse_streams INTEGER NOT NULL,
        dropped_events_total INTEGER NOT NULL,
        uptime_sec INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_system_snapshots_created ON system_snapshots(created_at DESC);
    `);
  }

  private enqueue(item: BufferedEvent): void {
    if (this.closed) return;
    if (this.buffer.length >= this.maxBufferSize) {
      // Fail-open ring buffer: drop oldest event so new traffic stays observable without unbounded RAM
      this.buffer.shift();
      this.droppedEventsTotal += 1;
    }
    this.buffer.push(item);
    if (this.buffer.length >= this.flushBatchSize) {
      this.flush();
    }
  }

  recordSearchRun(event: SearchRunEvent): void {
    emitStructuredLog('search_run', {
      searchId: event.searchId,
      sessionId: event.sessionId,
      queryRaw: event.queryRaw,
      queryType: event.queryType,
      searchSource: event.searchSource,
      confirmedCount: event.confirmedCount,
      mentionedCount: event.mentionedCount,
      similarCount: event.similarCount,
      totalMs: event.totalMs,
      ttfrMs: event.ttfrMs,
      estCostUsd: event.estCostUsd,
      aborted: event.aborted,
      errorCode: event.errorCode,
    });
    this.enqueue({ kind: 'search_run', data: event });
  }

  recordSpan(event: PipelineSpanEvent): void {
    this.enqueue({ kind: 'pipeline_span', data: event });
  }

  recordApiUsage(event: ApiUsageEvent): void {
    this.enqueue({ kind: 'api_usage', data: event });
  }

  recordClientEvent(event: ClientEventRecord): void {
    emitStructuredLog('client_event', {
      sessionId: event.sessionId,
      searchId: event.searchId,
      eventType: event.eventType,
    });
    this.enqueue({ kind: 'client_event', data: event });
  }

  recordSystemSnapshot(event: SystemSnapshotEvent): void {
    emitStructuredLog('system_snapshot', { ...event });
    this.enqueue({ kind: 'system_snapshot', data: event });
  }

  getDroppedEventsTotal(): number {
    return this.droppedEventsTotal;
  }

  getBufferedCount(): number {
    return this.buffer.length;
  }

  getStorageSizeMb(): number {
    if (this.dbPath === ':memory:') return 0;
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        total += fs.statSync(`${this.dbPath}${suffix}`).size;
      } catch {
        // ignore missing sidecar
      }
    }
    return Math.round((total / (1024 * 1024)) * 100) / 100;
  }

  flush(): void {
    if (this.closed || this.buffer.length === 0) return;
    const batch = this.buffer.splice(0, this.buffer.length);

    try {
      this.db.exec('BEGIN IMMEDIATE');
      const insertSearch = this.db.prepare(`
        INSERT OR REPLACE INTO search_runs (
          search_id, session_id, source_app, created_at, day_utc,
          query_raw, query_norm, query_type, selected_dishes_json,
          literal, refresh, offset_val, lat_round, lng_round, preset_id,
          requested_radius_mi, effective_radius_mi, widened, in_indexed_coverage,
          search_source, mock_mode, confirmed_count, mentioned_count, similar_count,
          cuisine_only_count, chip_count, stage_b_candidates, stage_b_cache_hits,
          stage_b_exact, stage_b_similar, stage_b_reject, stage_b_omitted,
          stage_b_failed_closed, hyde_used, hyde_cache_hit, vector_used,
          ttfr_ms, total_ms, local_index_ms, hydration_ms, est_cost_usd,
          bedrock_calls, bedrock_input_tokens, bedrock_output_tokens,
          cohere_embed_tokens, grounding_calls, places_text_search_calls,
          places_reconcile_calls, places_details_calls, gemini_calls,
          cache_hits, cache_misses, cache_breakdown_json, aborted,
          error_code, error_message
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?
        )
      `);

      const insertSpan = this.db.prepare(`
        INSERT INTO pipeline_spans (
          search_id, source_app, stage, started_at, duration_ms, status, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const insertApi = this.db.prepare(`
        INSERT INTO api_usage_events (
          search_id, source_app, created_at, provider, operation, model_or_sku,
          input_tokens, output_tokens, request_units, est_cost_usd, latency_ms,
          status, http_status, retries, error_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertClient = this.db.prepare(`
        INSERT INTO client_events (
          created_at, session_id, search_id, event_type, payload_json
        ) VALUES (?, ?, ?, ?, ?)
      `);

      const insertSnapshot = this.db.prepare(`
        INSERT INTO system_snapshots (
          created_at, rss_mb, heap_used_mb, cache_db_mb, menu_db_mb,
          telemetry_storage_mb, active_sse_streams, dropped_events_total, uptime_sec
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of batch) {
        switch (item.kind) {
          case 'search_run': {
            const e = item.data;
            insertSearch.run(
              e.searchId,
              e.sessionId,
              e.sourceApp,
              e.createdAt,
              dayKeyUtc(e.createdAt),
              e.queryRaw,
              e.queryNorm,
              e.queryType,
              JSON.stringify(e.selectedDishes),
              e.literal ? 1 : 0,
              e.refresh ? 1 : 0,
              e.offset,
              e.latRound,
              e.lngRound,
              e.presetId,
              e.requestedRadiusMi,
              e.effectiveRadiusMi,
              e.widened ? 1 : 0,
              e.inIndexedCoverage ? 1 : 0,
              e.searchSource,
              e.mockMode ? 1 : 0,
              e.confirmedCount,
              e.mentionedCount,
              e.similarCount,
              e.cuisineOnlyCount,
              e.chipCount,
              e.stageB.candidates,
              e.stageB.cacheHits,
              e.stageB.exact,
              e.stageB.similar,
              e.stageB.reject,
              e.stageB.omitted,
              e.stageB.failedClosed ? 1 : 0,
              e.hydeUsed ? 1 : 0,
              e.hydeCacheHit ? 1 : 0,
              e.vectorUsed ? 1 : 0,
              e.ttfrMs,
              e.totalMs,
              e.localIndexMs,
              e.hydrationMs,
              e.estCostUsd,
              e.bedrockCalls,
              e.bedrockInputTokens,
              e.bedrockOutputTokens,
              e.cohereEmbedTokens,
              e.groundingCalls,
              e.placesTextSearchCalls,
              e.placesReconcileCalls,
              e.placesDetailsCalls,
              e.geminiCalls,
              e.cacheHits,
              e.cacheMisses,
              JSON.stringify(e.cacheBreakdown ?? {}),
              e.aborted ? 1 : 0,
              e.errorCode,
              e.errorMessage,
            );
            break;
          }
          case 'pipeline_span': {
            const s = item.data;
            insertSpan.run(
              s.searchId,
              s.sourceApp,
              s.stage,
              s.startedAt,
              s.durationMs,
              s.status,
              s.meta ? JSON.stringify(s.meta) : null,
            );
            break;
          }
          case 'api_usage': {
            const a = item.data;
            insertApi.run(
              a.searchId,
              a.sourceApp,
              a.createdAt,
              a.provider,
              a.operation,
              a.modelOrSku,
              a.inputTokens,
              a.outputTokens,
              a.requestUnits,
              a.estCostUsd,
              a.latencyMs,
              a.status,
              a.httpStatus,
              a.retries,
              a.errorMessage,
            );
            break;
          }
          case 'client_event': {
            const c = item.data;
            insertClient.run(
              c.createdAt,
              c.sessionId,
              c.searchId,
              c.eventType,
              JSON.stringify(c.payload ?? {}),
            );
            break;
          }
          case 'system_snapshot': {
            const snap = item.data;
            insertSnapshot.run(
              snap.createdAt,
              snap.rssMb,
              snap.heapUsedMb,
              snap.cacheDbMb,
              snap.menuDbMb,
              snap.telemetryStorageMb,
              snap.activeSseStreams,
              snap.droppedEventsTotal,
              snap.uptimeSec,
            );
            break;
          }
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      this.droppedEventsTotal += batch.length;
      console.warn(
        '[telemetry] SQLite flush failed (fail-open):',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Computes/updates `daily_rollups`, prunes rows older than configured retention windows,
   * and enforces the hard DB file-size cap (`maxDbBytes`).
   */
  pruneAndRollup(): void {
    if (this.closed) return;
    this.flush();

    try {
      const nowMs = this.now();
      const searchCutoff = nowMs - this.searchRetentionDays * DAY_MS;
      const eventCutoff = nowMs - this.eventRetentionDays * DAY_MS;
      const rollupCutoffDay = dayKeyUtc(nowMs - this.rollupRetentionDays * DAY_MS);

      // 1. Refresh daily_rollups from current search_runs + client_events before pruning
      const days = this.db
        .prepare('SELECT DISTINCT day_utc FROM search_runs ORDER BY day_utc ASC')
        .all() as Array<{ day_utc: string }>;

      const upsertRollup = this.db.prepare(`
        INSERT INTO daily_rollups (
          day_utc, total_searches, zero_result_searches, backfill_searches,
          stage_b_fail_closed, aborted_searches, error_searches,
          total_cost_usd, avg_total_ms, avg_ttfr_ms, outbound_clicks,
          refresh_live_clicks, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(day_utc) DO UPDATE SET
          total_searches = excluded.total_searches,
          zero_result_searches = excluded.zero_result_searches,
          backfill_searches = excluded.backfill_searches,
          stage_b_fail_closed = excluded.stage_b_fail_closed,
          aborted_searches = excluded.aborted_searches,
          error_searches = excluded.error_searches,
          total_cost_usd = excluded.total_cost_usd,
          avg_total_ms = excluded.avg_total_ms,
          avg_ttfr_ms = excluded.avg_ttfr_ms,
          outbound_clicks = excluded.outbound_clicks,
          refresh_live_clicks = excluded.refresh_live_clicks,
          updated_at = excluded.updated_at
      `);

      for (const { day_utc } of days) {
        const agg = this.db
          .prepare(
            `SELECT
              COUNT(*) AS total_searches,
              SUM(CASE WHEN confirmed_count = 0 AND mentioned_count = 0 AND similar_count = 0 THEN 1 ELSE 0 END) AS zero_res,
              SUM(CASE WHEN search_source = 'hybrid_backfill' THEN 1 ELSE 0 END) AS backfill,
              SUM(CASE WHEN stage_b_failed_closed = 1 THEN 1 ELSE 0 END) AS sb_fail,
              SUM(CASE WHEN aborted = 1 THEN 1 ELSE 0 END) AS aborted_cnt,
              SUM(CASE WHEN error_code IS NOT NULL THEN 1 ELSE 0 END) AS err_cnt,
              COALESCE(SUM(est_cost_usd), 0) AS cost_sum,
              COALESCE(AVG(total_ms), 0) AS avg_total,
              AVG(ttfr_ms) AS avg_ttfr
            FROM search_runs WHERE day_utc = ?`,
          )
          .get(day_utc) as {
          total_searches: number;
          zero_res: number;
          backfill: number;
          sb_fail: number;
          aborted_cnt: number;
          err_cnt: number;
          cost_sum: number;
          avg_total: number;
          avg_ttfr: number | null;
        };

        const dayStart = Date.parse(`${day_utc}T00:00:00.000Z`);
        const dayEnd = dayStart + DAY_MS;
        const clickAgg = this.db
          .prepare(
            `SELECT
              SUM(CASE WHEN event_type = 'outbound_click' THEN 1 ELSE 0 END) AS outbound_clicks,
              SUM(CASE WHEN event_type = 'refresh_live_click' THEN 1 ELSE 0 END) AS refresh_clicks
            FROM client_events WHERE created_at >= ? AND created_at < ?`,
          )
          .get(dayStart, dayEnd) as {
          outbound_clicks: number | null;
          refresh_clicks: number | null;
        };

        upsertRollup.run(
          day_utc,
          agg.total_searches ?? 0,
          agg.zero_res ?? 0,
          agg.backfill ?? 0,
          agg.sb_fail ?? 0,
          agg.aborted_cnt ?? 0,
          agg.err_cnt ?? 0,
          Math.round((agg.cost_sum ?? 0) * 1_000_000) / 1_000_000,
          Math.round((agg.avg_total ?? 0) * 100) / 100,
          agg.avg_ttfr !== null ? Math.round(agg.avg_ttfr * 100) / 100 : null,
          clickAgg.outbound_clicks ?? 0,
          clickAgg.refresh_clicks ?? 0,
          nowMs,
        );
      }

      // 2. Prune expired rows
      this.db.prepare('DELETE FROM search_runs WHERE created_at < ?').run(searchCutoff);
      this.db.prepare('DELETE FROM pipeline_spans WHERE started_at < ?').run(eventCutoff);
      this.db.prepare('DELETE FROM api_usage_events WHERE created_at < ?').run(eventCutoff);
      this.db.prepare('DELETE FROM client_events WHERE created_at < ?').run(eventCutoff);
      this.db.prepare('DELETE FROM system_snapshots WHERE created_at < ?').run(eventCutoff);
      this.db.prepare('DELETE FROM daily_rollups WHERE day_utc < ?').run(rollupCutoffDay);

      // 3. Hard disk cap enforcement (256 MB default)
      if (this.dbPath !== ':memory:') {
        const sizeBytes = this.getStorageSizeMb() * 1024 * 1024;
        if (sizeBytes > this.maxDbBytes) {
          this.db.exec(`
            DELETE FROM pipeline_spans WHERE id IN (SELECT id FROM pipeline_spans ORDER BY started_at ASC LIMIT 25000);
            DELETE FROM api_usage_events WHERE id IN (SELECT id FROM api_usage_events ORDER BY created_at ASC LIMIT 25000);
            DELETE FROM client_events WHERE id IN (SELECT id FROM client_events ORDER BY created_at ASC LIMIT 25000);
            DELETE FROM system_snapshots WHERE id IN (SELECT id FROM system_snapshots ORDER BY created_at ASC LIMIT 5000);
          `);
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        }
      }
    } catch (err) {
      console.warn(
        '[telemetry] Retention prune failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Flushes pending writes and creates a standalone compacted SQLite snapshot at `targetPath`
   * using `VACUUM INTO` (safe while WAL readers/writers are active).
   */
  createConsistentSnapshot(targetPath: string): void {
    if (this.closed) {
      throw new Error('Telemetry database is closed');
    }
    this.flush();
    const escaped = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  // ===========================================================================
  // Analytical Queries for Admin API & Web Dashboard
  // ===========================================================================

  getOverview(days = 7) {
    this.flush();
    const clampedDays = Math.max(1, Math.min(365, Math.round(days)));
    const cutoff = this.now() - clampedDays * DAY_MS;

    const rows = this.db
      .prepare(
        `SELECT
          search_id, day_utc, search_source, mock_mode,
          confirmed_count, mentioned_count, similar_count, cuisine_only_count,
          stage_b_candidates, stage_b_omitted, stage_b_failed_closed,
          ttfr_ms, total_ms, est_cost_usd,
          bedrock_calls, bedrock_input_tokens, bedrock_output_tokens,
          cohere_embed_tokens, grounding_calls,
          places_text_search_calls, places_reconcile_calls, places_details_calls,
          gemini_calls, cache_hits, cache_misses, cache_breakdown_json,
          aborted, error_code, widened
        FROM search_runs
        WHERE created_at >= ?`,
      )
      .all(cutoff) as Array<Record<string, unknown>>;

    const totalSearches = rows.length;
    let zeroResults = 0;
    let backfillCount = 0;
    let localIndexCount = 0;
    let livePipelineCount = 0;
    let mockCount = 0;
    let stageBFailClosed = 0;
    let stageBOmittedRuns = 0;
    let abortedCount = 0;
    let errorCount = 0;
    let widenedCount = 0;
    let totalCostUsd = 0;
    let totalCacheHits = 0;
    let totalCacheMisses = 0;

    const totalMsArr: number[] = [];
    const ttfrMsArr: number[] = [];
    const searchIdSet = new Set<string>();
    const tableCacheTotals: Record<string, { hits: number; misses: number }> = {};

    const dailyMap = new Map<
      string,
      {
        day: string;
        searches: number;
        zeroResults: number;
        costUsd: number;
        outboundClicks: number;
      }
    >();

    for (const r of rows) {
      const sid = String(r.search_id);
      searchIdSet.add(sid);
      const day = String(r.day_utc);
      const confirmed = Number(r.confirmed_count ?? 0);
      const mentioned = Number(r.mentioned_count ?? 0);
      const similar = Number(r.similar_count ?? 0);
      const isZero = confirmed === 0 && mentioned === 0 && similar === 0;
      if (isZero) zeroResults += 1;

      const src = String(r.search_source);
      if (src === 'hybrid_backfill') backfillCount += 1;
      else if (src === 'local_index') localIndexCount += 1;
      else if (src === 'mock') mockCount += 1;
      else livePipelineCount += 1;

      if (Number(r.stage_b_failed_closed) === 1) stageBFailClosed += 1;
      if (Number(r.stage_b_omitted) > 0) stageBOmittedRuns += 1;
      if (Number(r.aborted) === 1) abortedCount += 1;
      if (r.error_code) errorCount += 1;
      if (Number(r.widened) === 1) widenedCount += 1;

      const cost = Number(r.est_cost_usd ?? 0);
      totalCostUsd += cost;
      totalCacheHits += Number(r.cache_hits ?? 0);
      totalCacheMisses += Number(r.cache_misses ?? 0);

      const tot = Number(r.total_ms ?? 0);
      if (Number.isFinite(tot)) totalMsArr.push(tot);
      if (r.ttfr_ms !== null && r.ttfr_ms !== undefined) {
        const ttfr = Number(r.ttfr_ms);
        if (Number.isFinite(ttfr)) ttfrMsArr.push(ttfr);
      }

      const breakdown = safeJsonParse<
        Record<string, { hits?: number; misses?: number }>
      >(String(r.cache_breakdown_json ?? '{}'), {});
      for (const [tbl, val] of Object.entries(breakdown)) {
        const acc = tableCacheTotals[tbl] ?? { hits: 0, misses: 0 };
        acc.hits += Number(val.hits ?? 0);
        acc.misses += Number(val.misses ?? 0);
        tableCacheTotals[tbl] = acc;
      }

      const dEntry = dailyMap.get(day) ?? {
        day,
        searches: 0,
        zeroResults: 0,
        costUsd: 0,
        outboundClicks: 0,
      };
      dEntry.searches += 1;
      if (isZero) dEntry.zeroResults += 1;
      dEntry.costUsd = Math.round((dEntry.costUsd + cost) * 1_000_000) / 1_000_000;
      dailyMap.set(day, dEntry);
    }

    totalMsArr.sort((a, b) => a - b);
    ttfrMsArr.sort((a, b) => a - b);

    // Outbound CTR, Click@1, Click@3, MRR, refresh-live rate from client_events
    const clientRows = this.db
      .prepare(
        `SELECT created_at, search_id, event_type, payload_json
         FROM client_events
         WHERE created_at >= ?`,
      )
      .all(cutoff) as Array<{
      created_at: number;
      search_id: string | null;
      event_type: string;
      payload_json: string;
    }>;

    const bestRankBySearch = new Map<string, number>();
    const refreshLiveSearches = new Set<string>();
    let totalOutboundClicks = 0;

    for (const ev of clientRows) {
      if (ev.event_type === 'outbound_click') {
        totalOutboundClicks += 1;
        const dKey = dayKeyUtc(ev.created_at);
        const dEntry = dailyMap.get(dKey);
        if (dEntry) dEntry.outboundClicks += 1;
        if (ev.search_id && searchIdSet.has(ev.search_id)) {
          const payload = safeJsonParse<Record<string, unknown>>(
            ev.payload_json,
            {},
          );
          const rank = Number(payload.rank ?? 0);
          if (rank >= 1) {
            const prev = bestRankBySearch.get(ev.search_id);
            if (prev === undefined || rank < prev) {
              bestRankBySearch.set(ev.search_id, rank);
            }
          } else if (!bestRankBySearch.has(ev.search_id)) {
            bestRankBySearch.set(ev.search_id, 999);
          }
        }
      } else if (ev.event_type === 'refresh_live_click') {
        if (ev.search_id) refreshLiveSearches.add(ev.search_id);
      }
    }

    let clickAt1 = 0;
    let clickAt3 = 0;
    let mrrSum = 0;
    for (const rank of bestRankBySearch.values()) {
      if (rank === 1) clickAt1 += 1;
      if (rank <= 3) clickAt3 += 1;
      if (rank >= 1 && rank < 999) mrrSum += 1 / rank;
    }

    const rate = (n: number, denom: number) =>
      denom > 0 ? Math.round((n / denom) * 10000) / 10000 : 0;

    return {
      windowDays: clampedDays,
      totalSearches,
      sourceBreakdown: {
        local_index: localIndexCount,
        live_pipeline: livePipelineCount,
        hybrid_backfill: backfillCount,
        mock: mockCount,
      },
      quality: {
        zeroResultCount: zeroResults,
        zeroResultRate: rate(zeroResults, totalSearches),
        backfillCount,
        backfillRate: rate(backfillCount, totalSearches),
        stageBFailClosedCount: stageBFailClosed,
        stageBOmittedRuns,
        widenedRate: rate(widenedCount, totalSearches),
        outboundClicks: totalOutboundClicks,
        searchesWithOutboundClick: bestRankBySearch.size,
        outboundCtr: rate(bestRankBySearch.size, totalSearches),
        clickAt1Rate: rate(clickAt1, totalSearches),
        clickAt3Rate: rate(clickAt3, totalSearches),
        mrr: rate(mrrSum, totalSearches),
        refreshLiveCount: refreshLiveSearches.size,
        refreshLiveRate: rate(refreshLiveSearches.size, totalSearches),
      },
      latency: {
        totalP50Ms: percentile(totalMsArr, 0.5),
        totalP95Ms: percentile(totalMsArr, 0.95),
        ttfrP50Ms: percentile(ttfrMsArr, 0.5),
        ttfrP95Ms: percentile(ttfrMsArr, 0.95),
        abortedCount,
        abortRate: rate(abortedCount, totalSearches),
        errorCount,
        errorRate: rate(errorCount, totalSearches),
      },
      cost: {
        totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
        avgCostPerSearchUsd:
          totalSearches > 0
            ? Math.round((totalCostUsd / totalSearches) * 1_000_000) / 1_000_000
            : 0,
        cacheHits: totalCacheHits,
        cacheMisses: totalCacheMisses,
        cacheHitRate: rate(totalCacheHits, totalCacheHits + totalCacheMisses),
        cacheByTable: tableCacheTotals,
      },
      dailySeries: Array.from(dailyMap.values()).sort((a, b) =>
        a.day.localeCompare(b.day),
      ),
    };
  }

  getCosts(days = 7) {
    this.flush();
    const clampedDays = Math.max(1, Math.min(365, Math.round(days)));
    const cutoff = this.now() - clampedDays * DAY_MS;

    const byModel = this.db
      .prepare(
        `SELECT
          provider, operation, model_or_sku,
          COUNT(*) AS call_count,
          SUM(request_units) AS total_units,
          SUM(input_tokens) AS total_input_tokens,
          SUM(output_tokens) AS total_output_tokens,
          ROUND(SUM(est_cost_usd), 6) AS total_cost_usd,
          ROUND(AVG(latency_ms), 2) AS avg_latency_ms,
          SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS error_count
        FROM api_usage_events
        WHERE created_at >= ?
        GROUP BY provider, operation, model_or_sku
        ORDER BY total_cost_usd DESC, call_count DESC`,
      )
      .all(cutoff) as Array<Record<string, unknown>>;

    const byProvider = this.db
      .prepare(
        `SELECT
          provider,
          COUNT(*) AS call_count,
          ROUND(SUM(est_cost_usd), 6) AS total_cost_usd
        FROM api_usage_events
        WHERE created_at >= ?
        GROUP BY provider
        ORDER BY total_cost_usd DESC`,
      )
      .all(cutoff) as Array<Record<string, unknown>>;

    const dailySpend = this.db
      .prepare(
        `SELECT
          day_utc AS day,
          COUNT(*) AS searches,
          ROUND(SUM(est_cost_usd), 6) AS total_cost_usd,
          SUM(bedrock_calls) AS bedrock_calls,
          SUM(places_text_search_calls + places_reconcile_calls + places_details_calls) AS places_calls,
          SUM(cache_hits) AS cache_hits,
          SUM(cache_misses) AS cache_misses
        FROM search_runs
        WHERE created_at >= ?
        GROUP BY day_utc
        ORDER BY day_utc ASC`,
      )
      .all(cutoff) as Array<Record<string, unknown>>;

    return {
      windowDays: clampedDays,
      byProvider,
      byModel,
      dailySpend,
    };
  }

  getLatency(days = 7) {
    this.flush();
    const clampedDays = Math.max(1, Math.min(365, Math.round(days)));
    const cutoff = this.now() - clampedDays * DAY_MS;

    const spanRows = this.db
      .prepare(
        `SELECT stage, duration_ms, status
         FROM pipeline_spans
         WHERE started_at >= ?`,
      )
      .all(cutoff) as Array<{
      stage: string;
      duration_ms: number;
      status: string;
    }>;

    const grouped = new Map<
      string,
      {
        durations: number[];
        ok: number;
        cacheHit: number;
        error: number;
        timeout: number;
        aborted: number;
      }
    >();

    for (const row of spanRows) {
      const g = grouped.get(row.stage) ?? {
        durations: [],
        ok: 0,
        cacheHit: 0,
        error: 0,
        timeout: 0,
        aborted: 0,
      };
      g.durations.push(row.duration_ms);
      if (row.status === 'ok') g.ok += 1;
      else if (row.status === 'cache_hit') g.cacheHit += 1;
      else if (row.status === 'timeout') g.timeout += 1;
      else if (row.status === 'aborted') g.aborted += 1;
      else g.error += 1;
      grouped.set(row.stage, g);
    }

    const stages = Array.from(grouped.entries())
      .map(([stage, g]) => {
        g.durations.sort((a, b) => a - b);
        const avg =
          g.durations.reduce((sum, v) => sum + v, 0) /
          Math.max(1, g.durations.length);
        return {
          stage,
          count: g.durations.length,
          avgMs: Math.round(avg * 100) / 100,
          p50Ms: percentile(g.durations, 0.5),
          p95Ms: percentile(g.durations, 0.95),
          maxMs: g.durations[g.durations.length - 1] ?? 0,
          statuses: {
            ok: g.ok,
            cache_hit: g.cacheHit,
            error: g.error,
            timeout: g.timeout,
            aborted: g.aborted,
          },
        };
      })
      .sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0));

    return {
      windowDays: clampedDays,
      stages,
    };
  }

  getFunnel(days = 7) {
    this.flush();
    const clampedDays = Math.max(1, Math.min(365, Math.round(days)));
    const cutoff = this.now() - clampedDays * DAY_MS;

    const events = this.db
      .prepare(
        `SELECT event_type, payload_json
         FROM client_events
         WHERE created_at >= ?`,
      )
      .all(cutoff) as Array<{ event_type: string; payload_json: string }>;

    const countsByType: Record<string, number> = {};
    const outboundByTarget: Record<string, number> = { maps: 0, menu: 0 };
    const outboundByRank: Record<string, number> = {};
    const vibeActions: Record<string, number> = {};
    const filterUsage: Record<string, number> = {};
    const mobileTabs: Record<string, number> = { list: 0, map: 0 };
    const locationMethods: Record<string, number> = {};

    for (const ev of events) {
      countsByType[ev.event_type] = (countsByType[ev.event_type] ?? 0) + 1;
      const p = safeJsonParse<Record<string, unknown>>(ev.payload_json, {});

      if (ev.event_type === 'outbound_click') {
        const target = String(p.target ?? 'other');
        outboundByTarget[target] = (outboundByTarget[target] ?? 0) + 1;
        const rank = Number(p.rank ?? 0);
        const bucket =
          rank === 1 ? '#1' : rank <= 3 ? '#2-3' : rank <= 5 ? '#4-5' : '#6+';
        outboundByRank[bucket] = (outboundByRank[bucket] ?? 0) + 1;
      } else if (ev.event_type === 'vibe_picker_action') {
        const act = String(p.action ?? 'unknown');
        vibeActions[act] = (vibeActions[act] ?? 0) + 1;
      } else if (ev.event_type === 'filter_change') {
        const key = String(p.filter ?? 'unknown');
        filterUsage[key] = (filterUsage[key] ?? 0) + 1;
      } else if (ev.event_type === 'mobile_tab_switch') {
        const tab = String(p.tab ?? 'list');
        mobileTabs[tab] = (mobileTabs[tab] ?? 0) + 1;
      } else if (ev.event_type === 'location_method') {
        const method = `${String(p.method ?? 'unknown')}:${String(p.status ?? 'ok')}`;
        locationMethods[method] = (locationMethods[method] ?? 0) + 1;
      }
    }

    return {
      windowDays: clampedDays,
      totalClientEvents: events.length,
      countsByType,
      outboundByTarget,
      outboundByRank,
      vibePicker: {
        shown: countsByType.vibe_picker_shown ?? 0,
        actions: vibeActions,
      },
      filterUsage,
      mobileTabs,
      locationMethods,
    };
  }

  getSearches(options: SearchFilterOptions = {}) {
    this.flush();
    const days = Math.max(1, Math.min(365, Math.round(options.days ?? 14)));
    const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 50)));
    const offset = Math.max(0, Math.round(options.offset ?? 0));
    const cutoff = this.now() - days * DAY_MS;

    const where: string[] = ['s.created_at >= ?'];
    const params: Array<string | number> = [cutoff];

    if (options.query && options.query.trim()) {
      where.push('(s.query_raw LIKE ? OR s.query_norm LIKE ?)');
      const pat = `%${options.query.trim()}%`;
      params.push(pat, pat);
    }

    switch (options.problem) {
      case 'zero_results':
        where.push(
          's.confirmed_count = 0 AND s.mentioned_count = 0 AND s.similar_count = 0',
        );
        break;
      case 'backfill':
        where.push(`s.search_source = 'hybrid_backfill'`);
        break;
      case 'stage_b_issue':
        where.push('(s.stage_b_failed_closed = 1 OR s.stage_b_omitted > 0)');
        break;
      case 'refresh_live':
        where.push(
          `EXISTS (SELECT 1 FROM client_events c WHERE c.search_id = s.search_id AND c.event_type = 'refresh_live_click')`,
        );
        break;
      case 'aborted':
        where.push('s.aborted = 1');
        break;
      case 'error':
        where.push('s.error_code IS NOT NULL');
        break;
      case 'no_click':
        where.push(
          `NOT EXISTS (SELECT 1 FROM client_events c WHERE c.search_id = s.search_id AND c.event_type = 'outbound_click')`,
        );
        break;
      default:
        break;
    }

    const sql = `
      SELECT
        s.search_id, s.session_id, s.created_at, s.query_raw, s.query_type,
        s.lat_round, s.lng_round, s.preset_id,
        s.requested_radius_mi, s.effective_radius_mi, s.widened,
        s.search_source, s.mock_mode,
        s.confirmed_count, s.mentioned_count, s.similar_count, s.cuisine_only_count,
        s.chip_count, s.stage_b_candidates, s.stage_b_omitted, s.stage_b_failed_closed,
        s.ttfr_ms, s.total_ms, s.est_cost_usd, s.aborted, s.error_code,
        (SELECT COUNT(*) FROM client_events c WHERE c.search_id = s.search_id AND c.event_type = 'outbound_click') AS outbound_clicks,
        (SELECT COUNT(*) FROM client_events c WHERE c.search_id = s.search_id AND c.event_type = 'refresh_live_click') AS refresh_clicks
      FROM search_runs s
      WHERE ${where.join(' AND ')}
      ORDER BY s.created_at DESC
      LIMIT ? OFFSET ?
    `;

    const items = this.db.prepare(sql).all(...params, limit, offset);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM search_runs s WHERE ${where.join(' AND ')}`)
      .get(...params) as { cnt: number };

    return {
      total: totalRow.cnt ?? 0,
      limit,
      offset,
      items,
    };
  }

  getSearchDetail(searchId: string) {
    this.flush();
    const run = this.db
      .prepare('SELECT * FROM search_runs WHERE search_id = ?')
      .get(searchId);
    if (!run) return null;

    const spans = this.db
      .prepare(
        `SELECT stage, started_at, duration_ms, status, meta_json
         FROM pipeline_spans
         WHERE search_id = ?
         ORDER BY started_at ASC`,
      )
      .all(searchId);

    const apiUsage = this.db
      .prepare(
        `SELECT created_at, provider, operation, model_or_sku, input_tokens, output_tokens,
                request_units, est_cost_usd, latency_ms, status, http_status, retries, error_message
         FROM api_usage_events
         WHERE search_id = ?
         ORDER BY created_at ASC`,
      )
      .all(searchId);

    const clientEvents = this.db
      .prepare(
        `SELECT created_at, session_id, event_type, payload_json
         FROM client_events
         WHERE search_id = ?
         ORDER BY created_at ASC`,
      )
      .all(searchId);

    return { run, spans, apiUsage, clientEvents };
  }

  getSystemHealth(hours = 24) {
    this.flush();
    const clampedHours = Math.max(1, Math.min(720, Math.round(hours)));
    const cutoff = this.now() - clampedHours * 60 * 60 * 1000;
    const snapshots = this.db
      .prepare(
        `SELECT created_at, rss_mb, heap_used_mb, cache_db_mb, menu_db_mb,
                telemetry_storage_mb, active_sse_streams, dropped_events_total, uptime_sec
         FROM system_snapshots
         WHERE created_at >= ?
         ORDER BY created_at DESC
         LIMIT 200`,
      )
      .all(cutoff);

    const tableCounts = {
      search_runs: (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM search_runs').get() as {
          cnt: number;
        }
      ).cnt,
      pipeline_spans: (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM pipeline_spans').get() as {
          cnt: number;
        }
      ).cnt,
      api_usage_events: (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM api_usage_events').get() as {
          cnt: number;
        }
      ).cnt,
      client_events: (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM client_events').get() as {
          cnt: number;
        }
      ).cnt,
      daily_rollups: (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM daily_rollups').get() as {
          cnt: number;
        }
      ).cnt,
      system_snapshots: (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM system_snapshots').get() as {
          cnt: number;
        }
      ).cnt,
    };

    return {
      dbPath: this.dbPath,
      storageMb: this.getStorageSizeMb(),
      maxDbMb: Math.round(this.maxDbBytes / (1024 * 1024)),
      bufferedEvents: this.buffer.length,
      droppedEventsTotal: this.droppedEventsTotal,
      tableCounts,
      snapshots,
    };
  }

  /**
   * Exports problematic production queries formatted as `Tier0EvalCase`-compatible JSON
   * for direct promotion into `server/src/eval/tier0Dataset.ts`.
   */
  exportEvalCandidates(days = 30, limit = 50) {
    this.flush();
    const clampedDays = Math.max(1, Math.min(365, Math.round(days)));
    const clampedLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const cutoff = this.now() - clampedDays * DAY_MS;

    const rows = this.db
      .prepare(
        `SELECT
          s.search_id, s.created_at, s.query_raw, s.query_norm, s.query_type,
          s.lat_round, s.lng_round, s.preset_id, s.requested_radius_mi,
          s.search_source, s.confirmed_count, s.mentioned_count, s.similar_count,
          s.stage_b_omitted, s.stage_b_failed_closed,
          (SELECT COUNT(*) FROM client_events c WHERE c.search_id = s.search_id AND c.event_type = 'outbound_click') AS outbound_clicks,
          (SELECT COUNT(*) FROM client_events c WHERE c.search_id = s.search_id AND c.event_type = 'refresh_live_click') AS refresh_clicks
        FROM search_runs s
        WHERE s.created_at >= ?
          AND s.mock_mode = 0
          AND (
            (s.confirmed_count = 0 AND s.mentioned_count = 0)
            OR s.search_source = 'hybrid_backfill'
            OR s.stage_b_failed_closed = 1
            OR s.stage_b_omitted > 0
            OR EXISTS (SELECT 1 FROM client_events c WHERE c.search_id = s.search_id AND c.event_type = 'refresh_live_click')
          )
        ORDER BY s.created_at DESC
        LIMIT ?`,
      )
      .all(cutoff, clampedLimit * 3) as Array<Record<string, unknown>>;

    const seenNorm = new Set<string>();
    const cases: Array<Record<string, unknown>> = [];

    for (const r of rows) {
      const norm = String(r.query_norm ?? '').trim();
      if (!norm || seenNorm.has(norm)) continue;
      seenNorm.add(norm);

      const reasons: string[] = [];
      if (Number(r.confirmed_count) === 0 && Number(r.mentioned_count) === 0) {
        reasons.push('zero_verified_results');
      }
      if (String(r.search_source) === 'hybrid_backfill') {
        reasons.push('hybrid_backfill');
      }
      if (Number(r.stage_b_failed_closed) === 1) {
        reasons.push('stage_b_failed_closed');
      }
      if (Number(r.stage_b_omitted) > 0) {
        reasons.push(`stage_b_omitted_${r.stage_b_omitted}`);
      }
      if (Number(r.refresh_clicks) > 0) {
        reasons.push('user_clicked_refresh_live');
      }
      if (Number(r.outbound_clicks) === 0) {
        reasons.push('zero_outbound_clicks');
      }

      const slug = norm
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36);
      const qType = String(r.query_type ?? 'dish');
      const category = qType === 'vibe' ? 'vibe' : 'exact_dish';

      cases.push({
        id: `prod-${slug || 'query'}-${cases.length + 1}`,
        query: String(r.query_raw),
        category,
        locationLabel: r.preset_id ? String(r.preset_id) : 'Bay Area, CA',
        lat: Number(r.lat_round ?? 37.34),
        lng: Number(r.lng_round ?? -121.89),
        radiusMiles: Number(r.requested_radius_mi ?? 5),
        expectedDishSignals: [],
        falsePositiveTraps: [],
        notes: `Exported from production search ${r.search_id} (${reasons.join(', ')})`,
      });

      if (cases.length >= clampedLimit) break;
    }

    return {
      generatedAt: new Date(this.now()).toISOString(),
      windowDays: clampedDays,
      count: cases.length,
      cases,
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.flush();
    this.closed = true;
    this.db.close();
  }
}
