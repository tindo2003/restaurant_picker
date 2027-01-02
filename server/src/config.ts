import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works both from server/src (tsx) and server/dist/server/src (compiled)
const repoRoot = __dirname.includes(`${path.sep}dist${path.sep}`)
  ? path.resolve(__dirname, '../../../..')
  : path.resolve(__dirname, '../..');

dotenv.config({ path: path.join(repoRoot, '.env') });

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function parseIntClamped(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export const DEFAULT_MENU_SHARD_ID = 'bay-area';

export interface LocalMenuShardConfig {
  id: string;
  label: string;
  dbPath: string | null;
  s3Uri: string | null;
  optional: boolean;
}

const SHARD_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const FRIENDLY_SHARD_LABELS: Record<string, string> = {
  'bay-area': 'Bay Area Menu Index',
  scc: 'Bay Area Menu Index',
  sf: 'San Francisco Menu Index',
  la: 'LA Menu Index',
  oc: 'Orange County Menu Index',
  sd: 'San Diego Menu Index',
  nyc: 'NYC Menu Index',
};

export function inferShardLabel(shardId: string): string {
  const key = shardId.trim().toLowerCase();
  return FRIENDLY_SHARD_LABELS[key] ?? 'Local Menu Index';
}

export function sanitizeShardId(rawId: string): string {
  const cleaned = rawId.trim().toLowerCase();
  if (!cleaned || !SHARD_ID_REGEX.test(cleaned)) {
    throw new Error(
      `Invalid menu shard ID "${rawId}". Must match ${SHARD_ID_REGEX.source}.`,
    );
  }
  return cleaned;
}

export function inferShardIdFromFilename(filename: string): string {
  const base = path.posix.basename(filename.trim().replace(/\\/g, '/'));
  const stem = base
    .replace(/\.db$/i, '')
    .replace(/-compact$/i, '')
    .replace(/-menus$/i, '')
    .trim()
    .toLowerCase();
  if (!stem || stem === 'scc' || stem === 'default' || stem === 'bay-area') {
    return DEFAULT_MENU_SHARD_ID;
  }
  return sanitizeShardId(stem);
}

function assertNoPathTraversal(rawPath: string, contextLabel: string): void {
  const normalized = rawPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.includes('..')) {
    throw new Error(
      `Path traversal ("..") is not allowed in ${contextLabel}: "${rawPath}"`,
    );
  }
}

function deriveSafeLocalDbPathFromS3Uri(s3Uri: string, dataDir: string): string {
  const trimmed = s3Uri.trim();
  const uriBase = path.posix.basename(trimmed);
  if (
    !uriBase ||
    !uriBase.endsWith('.db') ||
    uriBase.includes('..') ||
    uriBase.includes('/') ||
    uriBase.includes('\\')
  ) {
    throw new Error(
      `Invalid S3 DB filename in "${s3Uri}". Expected a .db object basename without path traversal.`,
    );
  }
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedTarget = path.resolve(resolvedDataDir, uriBase);
  const rel = path.relative(resolvedDataDir, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Resolved DB path for "${s3Uri}" escapes data directory "${resolvedDataDir}".`,
    );
  }
  return resolvedTarget;
}

function resolveShardDbPath(
  rawDbPath: string | undefined,
  s3Uri: string | null,
  dataDir: string,
  baseRoot: string,
): string | null {
  const trimmed = (rawDbPath ?? '').trim();
  if (trimmed.length > 0) {
    assertNoPathTraversal(trimmed, 'LOCAL_MENU_SHARDS dbPath');
    return path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(baseRoot, trimmed);
  }
  if (s3Uri) {
    return deriveSafeLocalDbPathFromS3Uri(s3Uri, dataDir);
  }
  return null;
}

/**
 * Parses `LOCAL_MENU_SHARDS` supporting either:
 * 1) JSON array: `[{"id":"bay-area","s3Uri":"s3://...","optional":false}, ...]`
 * 2) Compact CSV: `bay-area=s3://bucket/bay-area-menus-compact.db,la=s3://bucket/la-menus-compact.db?optional`
 *
 * Enforces shard ID sanitization, path-traversal rejection, and duplicate ID / duplicate dbPath rejection.
 */
export function parseLocalMenuShards(
  rawValue: string,
  dataDir: string,
  baseRoot = repoRoot,
): LocalMenuShardConfig[] {
  const trimmed = rawValue.trim();
  const lowered = trimmed.toLowerCase();
  if (!trimmed || lowered === 'none' || lowered === 'false') return [];

  const parsedEntries: LocalMenuShardConfig[] = [];

  if (trimmed.startsWith('[')) {
    let rawList: unknown;
    try {
      rawList = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Invalid JSON in LOCAL_MENU_SHARDS: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(rawList)) {
      throw new Error('LOCAL_MENU_SHARDS JSON must be an array of shard objects.');
    }

    for (const item of rawList) {
      if (!item || typeof item !== 'object') {
        throw new Error('Each LOCAL_MENU_SHARDS JSON entry must be an object.');
      }
      const obj = item as Record<string, unknown>;
      const s3Uri =
        typeof obj.s3Uri === 'string' && obj.s3Uri.trim().length > 0
          ? obj.s3Uri.trim()
          : null;
      const rawDbPath =
        typeof obj.dbPath === 'string' && obj.dbPath.trim().length > 0
          ? obj.dbPath.trim()
          : undefined;
      if (!s3Uri && !rawDbPath) {
        throw new Error(
          'Each LOCAL_MENU_SHARDS JSON entry must specify at least `s3Uri` or `dbPath`.',
        );
      }
      const dbPath = resolveShardDbPath(rawDbPath, s3Uri, dataDir, baseRoot);
      const id =
        typeof obj.id === 'string' && obj.id.trim().length > 0
          ? sanitizeShardId(obj.id)
          : inferShardIdFromFilename(s3Uri ?? rawDbPath ?? '');
      const label =
        typeof obj.label === 'string' && obj.label.trim().length > 0
          ? obj.label.trim()
          : inferShardLabel(id);
      const optional = Boolean(obj.optional);

      parsedEntries.push({ id, label, dbPath, s3Uri, optional });
    }
  } else {
    const tokens = trimmed
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    for (const token of tokens) {
      let explicitId: string | null = null;
      let targetSpec = token;

      const eqIdx = token.indexOf('=');
      const s3Idx = token.toLowerCase().indexOf('s3://');
      const queryIdx = token.indexOf('?');
      // Treat `=` as `id=spec` only when it appears before any `s3://` and before any `?`
      if (
        eqIdx > 0 &&
        (s3Idx === -1 || eqIdx < s3Idx) &&
        (queryIdx === -1 || eqIdx < queryIdx)
      ) {
        explicitId = token.slice(0, eqIdx).trim();
        targetSpec = token.slice(eqIdx + 1).trim();
      }

      if (!targetSpec) {
        throw new Error(`Empty shard target in LOCAL_MENU_SHARDS entry "${token}".`);
      }

      let baseTarget = targetSpec;
      let optional = false;
      let customLabel: string | null = null;

      const qIdx = targetSpec.indexOf('?');
      if (qIdx !== -1) {
        baseTarget = targetSpec.slice(0, qIdx).trim();
        const queryPart = targetSpec.slice(qIdx + 1).trim();
        for (const flag of queryPart.split('&').filter(Boolean)) {
          const [kRaw, vRaw] = flag.split('=');
          const k = (kRaw ?? '').trim().toLowerCase();
          const v = (vRaw ?? '').trim();
          if (k === 'optional') {
            optional = v === '' ? true : parseBool(v, true);
          } else if (k === 'label' && v) {
            try {
              customLabel = decodeURIComponent(v);
            } catch {
              customLabel = v;
            }
          }
        }
      }

      if (!baseTarget) {
        throw new Error(`Missing URI or path in LOCAL_MENU_SHARDS entry "${token}".`);
      }

      const isS3 = /^s3:\/\//i.test(baseTarget);
      const s3Uri = isS3 ? baseTarget : null;
      const rawDbPath = isS3 ? undefined : baseTarget;
      const dbPath = resolveShardDbPath(rawDbPath, s3Uri, dataDir, baseRoot);
      const id = explicitId
        ? sanitizeShardId(explicitId)
        : inferShardIdFromFilename(baseTarget);
      const label = customLabel ?? inferShardLabel(id);

      parsedEntries.push({ id, label, dbPath, s3Uri, optional });
    }
  }

  // Enforce unique shard IDs and unique resolved dbPaths
  const seenIds = new Set<string>();
  const seenDbPaths = new Set<string>();
  for (const shard of parsedEntries) {
    if (seenIds.has(shard.id)) {
      throw new Error(`Duplicate shard ID "${shard.id}" in LOCAL_MENU_SHARDS.`);
    }
    seenIds.add(shard.id);
    if (shard.dbPath) {
      const resolved = path.resolve(shard.dbPath);
      if (seenDbPaths.has(resolved)) {
        throw new Error(
          `Duplicate local DB path "${resolved}" in LOCAL_MENU_SHARDS (shard "${shard.id}").`,
        );
      }
      seenDbPaths.add(resolved);
    }
  }

  return parsedEntries;
}

const localMenuDataDir = (() => {
  const raw = (process.env.LOCAL_MENU_DATA_DIR ?? '').trim();
  if (!raw) return path.join(repoRoot, 'data');
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoRoot, raw);
})();

const localMenuDbS3Uri = (process.env.LOCAL_MENU_DB_S3_URI ?? '').trim() || null;

function resolveLocalMenuDbPath(s3Uri: string | null): string | null {
  const raw = (process.env.LOCAL_MENU_DB_PATH ?? '').trim();
  if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'false') {
    return null;
  }
  if (raw.length > 0) {
    return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  }
  if (s3Uri) {
    const uriBase = path.posix.basename(s3Uri.trim());
    const targetName =
      uriBase && uriBase.endsWith('.db') && !uriBase.includes('..')
        ? uriBase
        : 'scc-menus-compact.db';
    return path.join(localMenuDataDir, targetName);
  }
  const candidates = [
    path.join(localMenuDataDir, 'bay-area-menus-compact.db'),
    path.join(repoRoot, 'indexer', 'data', 'bay-area-menus-compact.db'),
    path.join(localMenuDataDir, 'scc-menus-compact.db'),
    path.join(repoRoot, 'indexer', 'data', 'scc-menus-compact.db'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

const resolvedSingleLocalMenuDbPath = resolveLocalMenuDbPath(localMenuDbS3Uri);

function resolveConfiguredLocalMenuShards(): LocalMenuShardConfig[] {
  const rawDbPath = (process.env.LOCAL_MENU_DB_PATH ?? '').trim().toLowerCase();
  if (rawDbPath === 'none' || rawDbPath === 'false') {
    return [];
  }
  const rawShards = (process.env.LOCAL_MENU_SHARDS ?? '').trim();
  if (rawShards.length > 0) {
    return parseLocalMenuShards(rawShards, localMenuDataDir, repoRoot);
  }
  if (!resolvedSingleLocalMenuDbPath) {
    return [];
  }
  // Canonicalize legacy single-DB mode (scc-menus-compact.db / bay-area-menus-compact.db / unnamed)
  // to 'bay-area' so existing production restaurant_place_links stay 100% warm across Bay Area merges.
  return [
    {
      id: DEFAULT_MENU_SHARD_ID,
      label: inferShardLabel(DEFAULT_MENU_SHARD_ID),
      dbPath: resolvedSingleLocalMenuDbPath,
      s3Uri: localMenuDbS3Uri,
      optional: false,
    },
  ];
}

const localMenuShards = resolveConfiguredLocalMenuShards();

function parseSyncIntervalMs(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (Number.isNaN(parsed) || parsed <= 0) return 0;
  return Math.max(60_000, Math.min(86_400_000, parsed));
}

const googlePlacesApiKey = (
  process.env.GOOGLE_MAPS_API_KEY ||
  process.env.GOOGLE_PLACES_RAW_KEY ||
  process.env.GOOGLE_PLACES_API_KEY ||
  ''
).trim();
const geminiApiKey = (process.env.GEMINI_API_KEY ?? '').trim();
const awsAccessKeyId = (process.env.AWS_ACCESS_KEY_ID ?? '').trim();
const awsSecretAccessKey = (process.env.AWS_SECRET_ACCESS_KEY ?? '').trim();
const awsProfile = (process.env.AWS_PROFILE ?? '').trim();
const useAwsIamRole = parseBool(process.env.USE_AWS_IAM_ROLE, false);

// Default to mock mode if USE_MOCK_DATA is true OR if no Places key is configured yet
const explicitMock = process.env.USE_MOCK_DATA;
const useMockData =
  explicitMock !== undefined && explicitMock.trim() !== ''
    ? parseBool(explicitMock, true)
    : googlePlacesApiKey.length === 0;

export const config = {
  repoRoot,
  host: (process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1',
  port: parseIntClamped(process.env.PORT, 3001, 1024, 65535),
  useMockData,
  googlePlacesApiKey,
  geminiApiKey,
  geminiModelId: (process.env.GEMINI_MODEL_ID ?? 'gemini-2.5-flash').trim(),
  awsRegion: (process.env.AWS_REGION ?? 'us-west-2').trim(),
  awsS3Region: (
    process.env.LOCAL_MENU_DB_S3_REGION ??
    process.env.AWS_S3_REGION ??
    process.env.AWS_REGION ??
    'us-west-2'
  ).trim(),
  // Primary Stage 1 query/vibe expander (Claude Haiku 4.5 scored 4.72/5 overall, 4.88/5 vibes; falls back to Nova 2 Lite)
  bedrockExpandModelId: (
    process.env.BEDROCK_EXPAND_MODEL_ID ??
    'us.anthropic.claude-haiku-4-5-20251001-v1:0'
  ).trim(),
  // Fast text model for light snippet parsing
  bedrockFastModelId: (
    process.env.BEDROCK_FAST_MODEL_ID ?? 'us.amazon.nova-2-lite-v1:0'
  ).trim(),
  // Multimodal OCR + live Web Grounding model (requires IAM bedrock:InvokeTool on amazon.nova_grounding)
  bedrockModelId: (
    process.env.BEDROCK_MODEL_ID ?? 'us.amazon.nova-2-lite-v1:0'
  ).trim(),
  // Cohere Multilingual v3 int8 query embedder (Track 3 Tier 0 hybrid vector search)
  cohereEmbedModelId: (
    process.env.COHERE_EMBED_MODEL_ID ?? 'cohere.embed-multilingual-v3'
  ).trim(),
  hasAwsCredentials:
    useAwsIamRole ||
    (awsAccessKeyId.length > 0 && awsSecretAccessKey.length > 0) ||
    awsProfile.length > 0,
  maxCandidatesPerWave: parseIntClamped(
    process.env.MAX_CANDIDATES_PER_WAVE,
    18,
    5,
    30,
  ),
  groundingBatchSize: parseIntClamped(
    process.env.GROUNDING_BATCH_SIZE,
    3,
    1,
    3,
  ),
  groundingConcurrency: parseIntClamped(
    process.env.GROUNDING_CONCURRENCY,
    4,
    1,
    6,
  ),
  liveFallbackSkipIndexed: parseBool(
    process.env.LIVE_FALLBACK_SKIP_INDEXED,
    true,
  ),
  liveFallbackSkipIndexedMinDishes: parseIntClamped(
    process.env.LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES,
    5,
    1,
    100,
  ),
  liveEarlyStopMinVerified: parseIntClamped(
    process.env.LIVE_EARLY_STOP_MIN_VERIFIED,
    3,
    0,
    18,
  ),
  autoWidenMaxMiles: parseIntClamped(
    process.env.AUTO_WIDEN_MAX_MILES,
    15,
    5,
    25,
  ),
  // Track 3 Option 4 Tier 0 local menu index settings (single-DB & multi-shard)
  localMenuDataDir,
  localMenuDbS3Uri,
  localMenuDbPath: resolvedSingleLocalMenuDbPath,
  localMenuShards,
  localMenuSqliteCacheTotalMb: parseIntClamped(
    process.env.LOCAL_MENU_SQLITE_CACHE_TOTAL_MB,
    64,
    16,
    256,
  ),
  localMenuDbSyncIntervalMs: parseSyncIntervalMs(
    process.env.LOCAL_MENU_DB_SYNC_INTERVAL_MS ??
      process.env.LOCAL_MENU_SYNC_INTERVAL_MS,
  ),
  localMenuMaxVectorScanRestaurants: parseIntClamped(
    process.env.LOCAL_MENU_MAX_VECTOR_SCAN_RESTAURANTS,
    3000,
    500,
    15_000,
  ),
  localIndexMinCoverageRestaurants: parseIntClamped(
    process.env.LOCAL_INDEX_MIN_COVERAGE,
    3,
    1,
    50,
  ),
  localIndexMinMatches: parseIntClamped(
    process.env.LOCAL_INDEX_MIN_MATCHES,
    3,
    1,
    10,
  ),
  localIndexMaxHydrate: parseIntClamped(
    process.env.LOCAL_INDEX_MAX_HYDRATE,
    18,
    5,
    30,
  ),
  localIndexInitialHydrateK: parseIntClamped(
    process.env.LOCAL_INDEX_INITIAL_HYDRATE_K,
    6,
    0,
    30,
  ),
  localIndexFtsShortCircuitMin: parseIntClamped(
    process.env.LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN,
    12,
    0,
    50,
  ),
  hydeCacheTtlMs: 7 * 24 * 60 * 60 * 1000, // 7-day TTL for normalized-query HyDE + query vector
  placesHydrationTtlMs: 6 * 60 * 60 * 1000, // 6h TTL for live ratings/hours hydration
  cacheTtlDays: parseIntClamped(process.env.CACHE_TTL_DAYS, 7, 1, 30),
  get cacheTtlMs(): number {
    return this.cacheTtlDays * 24 * 60 * 60 * 1000;
  },
  negativeCacheTtlMs: 24 * 60 * 60 * 1000, // 24h TTL for genuine cuisine_only misses
  candidatePoolTtlMs: 15 * 60 * 1000, // 15m TTL for Places candidate pools (stable pagination)
  dbPath: path.join(repoRoot, 'data', 'cache.db'),
  telemetryEnabled: parseBool(process.env.TELEMETRY_ENABLED, true),
  telemetryDbPath: (() => {
    const raw = (process.env.TELEMETRY_DB_PATH ?? '').trim();
    if (!raw) return path.join(repoRoot, 'data', 'telemetry.db');
    if (raw === ':memory:') return ':memory:';
    return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  })(),
  telemetryAdminToken: (process.env.TELEMETRY_ADMIN_TOKEN ?? '').trim(),
  telemetryMaxDbMb: parseIntClamped(process.env.TELEMETRY_MAX_DB_MB, 256, 16, 2048),
  telemetrySearchRetentionDays: parseIntClamped(
    process.env.TELEMETRY_SEARCH_RETENTION_DAYS,
    90,
    1,
    365,
  ),
  telemetryEventRetentionDays: parseIntClamped(
    process.env.TELEMETRY_EVENT_RETENTION_DAYS,
    30,
    1,
    180,
  ),
  telemetryRollupRetentionDays: parseIntClamped(
    process.env.TELEMETRY_ROLLUP_RETENTION_DAYS,
    365,
    30,
    1825,
  ),
  telemetryS3BackupUri: (process.env.TELEMETRY_S3_BACKUP_URI ?? '').trim() || null,
  telemetryS3BackupIntervalHours: parseIntClamped(
    process.env.TELEMETRY_S3_BACKUP_INTERVAL_HOURS,
    24,
    1,
    168,
  ),
  telemetryStdoutJsonl: parseBool(
    process.env.TELEMETRY_STDOUT_JSONL,
    process.env.NODE_ENV === 'production',
  ),
  trustProxy: ((): boolean | number => {
    const raw = (process.env.TRUST_PROXY ?? '').trim().toLowerCase();
    if (!raw) return 1;
    if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') return false;
    if (raw === 'true' || raw === 'on' || raw === 'yes') return true;
    const hops = Number.parseInt(raw, 10);
    return Number.isFinite(hops) && hops > 0 ? hops : 1;
  })(),
  clientDistDir: path.join(repoRoot, 'client', 'dist'),
  fetchTimeoutMs: 4500,
  placesTimeoutMs: 10_000,
  bedrockTimeoutMs: 14_000,
};
