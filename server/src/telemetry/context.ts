import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { roundUsd } from './pricing.js';
import type {
  ApiUsageEvent,
  PipelineSpanEvent,
  StageBTelemetrySummary,
  TelemetryApiProvider,
  TelemetryCacheTable,
  TelemetrySourceApp,
  TelemetrySpanStage,
  TelemetrySpanStatus,
} from './types.js';

export interface TelemetryRequestContext {
  readonly searchId: string;
  readonly sessionId: string | null;
  readonly sourceApp: TelemetrySourceApp;
  readonly startedAtMs: number;
  ttfrMs: number | null;
  localIndexMs: number | null;
  hydrationMs: number | null;
  estCostUsd: number;
  bedrockCalls: number;
  bedrockInputTokens: number;
  bedrockOutputTokens: number;
  cohereEmbedTokens: number;
  groundingCalls: number;
  placesTextSearchCalls: number;
  placesReconcileCalls: number;
  placesDetailsCalls: number;
  geminiCalls: number;
  cacheHits: number;
  cacheMisses: number;
  cacheBreakdown: Partial<
    Record<TelemetryCacheTable, { hits: number; misses: number }>
  >;
  stageB: StageBTelemetrySummary;
  hydeUsed: boolean;
  hydeCacheHit: boolean;
  vectorUsed: boolean;
  inIndexedCoverage: boolean;
  usedHybridBackfill: boolean;
  spans: PipelineSpanEvent[];
  apiUsage: ApiUsageEvent[];
}

const telemetryAls = new AsyncLocalStorage<TelemetryRequestContext>();

export function generateSearchId(): string {
  return crypto.randomUUID();
}

export function sanitizeId(raw: unknown, maxLen = 64): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Rounds lat/lng to 2 decimal places (~0.01°, ~0.7 mi) for coarse privacy-safe geo analytics.
 */
export function roundCoarseCoord(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

export function createTelemetryContext(params: {
  searchId?: string | null;
  sessionId?: string | null;
  sourceApp?: TelemetrySourceApp;
  startedAtMs?: number;
}): TelemetryRequestContext {
  return {
    searchId: sanitizeId(params.searchId) ?? generateSearchId(),
    sessionId: sanitizeId(params.sessionId),
    sourceApp: params.sourceApp ?? 'web_server',
    startedAtMs: params.startedAtMs ?? Date.now(),
    ttfrMs: null,
    localIndexMs: null,
    hydrationMs: null,
    estCostUsd: 0,
    bedrockCalls: 0,
    bedrockInputTokens: 0,
    bedrockOutputTokens: 0,
    cohereEmbedTokens: 0,
    groundingCalls: 0,
    placesTextSearchCalls: 0,
    placesReconcileCalls: 0,
    placesDetailsCalls: 0,
    geminiCalls: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheBreakdown: {},
    stageB: {
      candidates: 0,
      cacheHits: 0,
      exact: 0,
      similar: 0,
      reject: 0,
      omitted: 0,
      failedClosed: false,
    },
    hydeUsed: false,
    hydeCacheHit: false,
    vectorUsed: false,
    inIndexedCoverage: false,
    usedHybridBackfill: false,
    spans: [],
    apiUsage: [],
  };
}

export function runWithTelemetryContext<T>(
  ctx: TelemetryRequestContext,
  fn: () => T,
): T {
  return telemetryAls.run(ctx, fn);
}

export function getTelemetryContext(): TelemetryRequestContext | undefined {
  return telemetryAls.getStore();
}

export function markFirstResult(): void {
  const ctx = telemetryAls.getStore();
  if (!ctx || ctx.ttfrMs !== null) return;
  ctx.ttfrMs = Math.max(0, Date.now() - ctx.startedAtMs);
}

export function recordSpan(
  stage: TelemetrySpanStage,
  durationMs: number,
  status: TelemetrySpanStatus,
  meta?: Record<string, unknown>,
  startedAt?: number,
): void {
  const ctx = telemetryAls.getStore();
  if (!ctx) return;
  const roundedDuration = Math.max(0, Math.round(durationMs * 100) / 100);
  const startTs = startedAt ?? Math.max(0, Date.now() - Math.round(roundedDuration));
  ctx.spans.push({
    searchId: ctx.searchId,
    sourceApp: ctx.sourceApp,
    stage,
    startedAt: startTs,
    durationMs: roundedDuration,
    status,
    meta,
  });
  if (stage === 'tier0.hydrate') {
    ctx.hydrationMs =
      Math.round(((ctx.hydrationMs ?? 0) + roundedDuration) * 100) / 100;
  }
}

export function recordCacheLookup(table: TelemetryCacheTable, hit: boolean): void {
  const ctx = telemetryAls.getStore();
  if (!ctx) return;
  if (hit) ctx.cacheHits += 1;
  else ctx.cacheMisses += 1;

  const entry = ctx.cacheBreakdown[table] ?? { hits: 0, misses: 0 };
  if (hit) entry.hits += 1;
  else entry.misses += 1;
  ctx.cacheBreakdown[table] = entry;
}

export function recordStageBMetrics(update: {
  candidates?: number;
  cacheHits?: number;
  exact?: number;
  similar?: number;
  reject?: number;
  omitted?: number;
  failedClosed?: boolean;
}): void {
  const ctx = telemetryAls.getStore();
  if (!ctx) return;
  if (update.candidates !== undefined) ctx.stageB.candidates += update.candidates;
  if (update.cacheHits !== undefined) ctx.stageB.cacheHits += update.cacheHits;
  if (update.exact !== undefined) ctx.stageB.exact += update.exact;
  if (update.similar !== undefined) ctx.stageB.similar += update.similar;
  if (update.reject !== undefined) ctx.stageB.reject += update.reject;
  if (update.omitted !== undefined) ctx.stageB.omitted += update.omitted;
  if (update.failedClosed) ctx.stageB.failedClosed = true;
}

export function recordTier0Signals(signals: {
  hydeUsed?: boolean;
  hydeCacheHit?: boolean;
  vectorUsed?: boolean;
  localIndexMs?: number;
}): void {
  const ctx = telemetryAls.getStore();
  if (!ctx) return;
  if (signals.hydeUsed) ctx.hydeUsed = true;
  if (signals.hydeCacheHit) ctx.hydeCacheHit = true;
  if (signals.vectorUsed) ctx.vectorUsed = true;
  if (signals.localIndexMs !== undefined) {
    ctx.localIndexMs =
      Math.round(((ctx.localIndexMs ?? 0) + signals.localIndexMs) * 100) / 100;
  }
}

export interface RecordApiUsageParams {
  provider: TelemetryApiProvider;
  operation: string;
  modelOrSku: string;
  inputTokens?: number;
  outputTokens?: number;
  requestUnits?: number;
  estCostUsd?: number;
  latencyMs: number;
  status: TelemetrySpanStatus;
  httpStatus?: number | null;
  retries?: number;
  errorMessage?: string | null;
  usedNovaGrounding?: boolean;
  isCohereEmbed?: boolean;
}

export function recordApiUsage(params: RecordApiUsageParams): void {
  const ctx = telemetryAls.getStore();
  if (!ctx) return;

  const inputTokens = Math.max(0, Math.round(params.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(params.outputTokens ?? 0));
  const requestUnits = Math.max(0, params.requestUnits ?? 1);
  const estCostUsd =
    params.provider === 'google_places' &&
    params.modelOrSku === 'places_search_ids_only'
      ? 0
      : roundUsd(params.estCostUsd ?? 0);

  ctx.apiUsage.push({
    searchId: ctx.searchId,
    sourceApp: ctx.sourceApp,
    createdAt: Date.now(),
    provider: params.provider,
    operation: params.operation,
    modelOrSku: params.modelOrSku,
    inputTokens,
    outputTokens,
    requestUnits,
    estCostUsd,
    latencyMs: Math.max(0, Math.round(params.latencyMs * 100) / 100),
    status: params.status,
    httpStatus: params.httpStatus ?? null,
    retries: Math.max(0, params.retries ?? 0),
    errorMessage: params.errorMessage
      ? params.errorMessage.slice(0, 240)
      : null,
  });

  ctx.estCostUsd = roundUsd(ctx.estCostUsd + estCostUsd);

  if (params.provider === 'bedrock') {
    ctx.bedrockCalls += 1;
    if (params.isCohereEmbed) {
      ctx.cohereEmbedTokens += inputTokens;
    } else {
      ctx.bedrockInputTokens += inputTokens;
      ctx.bedrockOutputTokens += outputTokens;
    }
    if (params.usedNovaGrounding) {
      ctx.groundingCalls += 1;
    }
  } else if (params.provider === 'google_places') {
    if (params.modelOrSku === 'places_search_atmosphere') {
      ctx.placesTextSearchCalls += requestUnits;
    } else if (params.modelOrSku === 'places_search_enterprise') {
      ctx.placesReconcileCalls += requestUnits;
    } else if (params.modelOrSku === 'places_details_enterprise') {
      ctx.placesDetailsCalls += requestUnits;
    } else if (params.modelOrSku === 'places_search_ids_only') {
      // $0 unlimited IDs-Only SKU: recorded in api_usage_events above;
      // intentionally does NOT increment paid Places counters on search_runs.
    }
  } else if (params.provider === 'gemini') {
    ctx.geminiCalls += 1;
    if (
      params.operation.includes('grounding') &&
      requestUnits > 0 &&
      params.status === 'ok'
    ) {
      ctx.groundingCalls += 1;
    }
  }
}
