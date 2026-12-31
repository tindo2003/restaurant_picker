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

const localMenuDbS3Uri = (process.env.LOCAL_MENU_DB_S3_URI ?? '').trim() || null;

function resolveLocalMenuDbPath(s3Uri: string | null): string | null {
  const raw = (process.env.LOCAL_MENU_DB_PATH ?? '').trim();
  if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'false') {
    return null;
  }
  if (raw.length > 0) {
    return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  }
  const defaultDataPath = path.join(repoRoot, 'data', 'scc-menus-compact.db');
  if (s3Uri) {
    return defaultDataPath;
  }
  const candidates = [
    defaultDataPath,
    path.join(repoRoot, 'indexer', 'data', 'scc-menus-compact.db'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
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
    2,
    1,
    3,
  ),
  autoWidenMaxMiles: parseIntClamped(
    process.env.AUTO_WIDEN_MAX_MILES,
    15,
    5,
    25,
  ),
  // Track 3 Option 4 Tier 0 local menu index settings
  localMenuDbS3Uri,
  localMenuDbPath: resolveLocalMenuDbPath(localMenuDbS3Uri),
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
