import type { TelemetryClientEventType } from '../../../shared/types.js';

export type TelemetrySourceApp = 'web_server' | 'indexer';

export type TelemetrySearchSource =
  | 'local_index'
  | 'live_pipeline'
  | 'hybrid_backfill'
  | 'mock';

export type TelemetrySpanStage =
  | 'tier0.fts'
  | 'tier0.hyde'
  | 'tier0.embed'
  | 'tier0.vector_scan'
  | 'tier0.stage_b'
  | 'tier0.hydrate'
  | 'live.expand'
  | 'live.discover'
  | 'live.menu_fetch'
  | 'live.ocr'
  | 'live.grounding';

export type TelemetrySpanStatus =
  | 'ok'
  | 'error'
  | 'timeout'
  | 'aborted'
  | 'cache_hit';

export type TelemetryApiProvider =
  | 'bedrock'
  | 'google_places'
  | 'gemini'
  | 'nominatim'
  | 'menu_http';

export type TelemetryCacheTable =
  | 'dish_expansions'
  | 'places_cache'
  | 'verifications'
  | 'candidate_pools'
  | 'geocode_cache'
  | 'hyde_cache'
  | 'restaurant_place_links'
  | 'stage_b_verdicts';

export interface StageBTelemetrySummary {
  candidates: number;
  cacheHits: number;
  exact: number;
  similar: number;
  reject: number;
  omitted: number;
  failedClosed: boolean;
}

export interface SearchRunEvent {
  searchId: string;
  sessionId: string | null;
  sourceApp: TelemetrySourceApp;
  createdAt: number;
  queryRaw: string;
  queryNorm: string;
  queryType: string | null;
  selectedDishes: string[];
  literal: boolean;
  refresh: boolean;
  offset: number;
  latRound: number | null;
  lngRound: number | null;
  presetId: string | null;
  requestedRadiusMi: number;
  effectiveRadiusMi: number;
  widened: boolean;
  inIndexedCoverage: boolean;
  searchSource: TelemetrySearchSource;
  mockMode: boolean;
  confirmedCount: number;
  mentionedCount: number;
  similarCount: number;
  cuisineOnlyCount: number;
  chipCount: number;
  stageB: StageBTelemetrySummary;
  hydeUsed: boolean;
  hydeCacheHit: boolean;
  vectorUsed: boolean;
  ttfrMs: number | null;
  totalMs: number;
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
  aborted: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface SearchRunHydrateDeltaEvent {
  searchId: string;
  estCostUsdDelta: number;
  placesReconcileCallsDelta: number;
  placesDetailsCallsDelta: number;
}

export interface PipelineSpanEvent {
  searchId: string;
  sourceApp: TelemetrySourceApp;
  stage: TelemetrySpanStage;
  startedAt: number;
  durationMs: number;
  status: TelemetrySpanStatus;
  meta?: Record<string, unknown>;
}

export interface ApiUsageEvent {
  searchId: string | null;
  sourceApp: TelemetrySourceApp;
  createdAt: number;
  provider: TelemetryApiProvider;
  operation: string;
  modelOrSku: string;
  inputTokens: number;
  outputTokens: number;
  requestUnits: number;
  estCostUsd: number;
  latencyMs: number;
  status: TelemetrySpanStatus;
  httpStatus: number | null;
  retries: number;
  errorMessage: string | null;
}

export interface ClientEventRecord {
  createdAt: number;
  sessionId: string;
  searchId: string | null;
  eventType: TelemetryClientEventType;
  payload: Record<string, unknown>;
}

export interface SystemSnapshotEvent {
  createdAt: number;
  rssMb: number;
  heapUsedMb: number;
  cacheDbMb: number;
  menuDbMb: number;
  telemetryStorageMb: number;
  activeSseStreams: number;
  droppedEventsTotal: number;
  uptimeSec: number;
}

export interface TelemetryBackupResult {
  status: 'disabled' | 'uploaded' | 'failed';
  bucket: string | null;
  key: string | null;
  latestKey: string | null;
  bytesUploaded: number;
  elapsedMs: number;
  timestamp: number;
  error?: string;
}

export interface TelemetrySink {
  recordSearchRun(event: SearchRunEvent): void;
  recordSearchRunHydrateDelta(event: SearchRunHydrateDeltaEvent): void;
  recordSpan(event: PipelineSpanEvent): void;
  recordApiUsage(event: ApiUsageEvent): void;
  recordClientEvent(event: ClientEventRecord): void;
  recordSystemSnapshot(event: SystemSnapshotEvent): void;
  flush(): void;
  getDroppedEventsTotal(): number;
  close(): void;
}
