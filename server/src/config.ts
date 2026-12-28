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

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseAppletConfig {
  const cfgPath = path.join(repoRoot, 'firebase-applet-config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as FirebaseAppletConfig;
    }
  } catch {
    // ignore malformed config
  }
  return {};
}

const firebaseCfg = loadFirebaseConfig();
const isCloudRun = Boolean(process.env.K_SERVICE);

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

// Default to mock mode if USE_MOCK_DATA is true OR if no Places key is configured yet
const explicitMock = process.env.USE_MOCK_DATA;
const useMockData =
  explicitMock !== undefined && explicitMock.trim() !== ''
    ? parseBool(explicitMock, true)
    : googlePlacesApiKey.length === 0;

export const config = {
  repoRoot,
  isCloudRun,
  port: parseIntClamped(process.env.PORT, isCloudRun ? 8080 : 3001, 1024, 65535),
  useMockData,
  googlePlacesApiKey,
  geminiApiKey,
  geminiModelId: (process.env.GEMINI_MODEL_ID ?? 'gemini-2.5-flash').trim(),
  awsRegion: (process.env.AWS_REGION ?? 'us-west-2').trim(),
  bedrockFastModelId: (
    process.env.BEDROCK_FAST_MODEL_ID ?? 'us.amazon.nova-micro-v1:0'
  ).trim(),
  bedrockModelId: (
    process.env.BEDROCK_MODEL_ID ?? 'us.amazon.nova-2-lite-v1:0'
  ).trim(),
  hasAwsCredentials:
    (awsAccessKeyId.length > 0 && awsSecretAccessKey.length > 0) ||
    awsProfile.length > 0,
  firebaseProjectId: (
    process.env.GOOGLE_CLOUD_PROJECT ||
    firebaseCfg.projectId ||
    ''
  ).trim(),
  firestoreDatabaseId: (
    process.env.FIRESTORE_DATABASE_ID ||
    firebaseCfg.firestoreDatabaseId ||
    ''
  ).trim(),
  maxCandidatesPerWave: parseIntClamped(
    process.env.MAX_CANDIDATES_PER_WAVE,
    18,
    5,
    30,
  ),
  autoWidenMaxMiles: parseIntClamped(
    process.env.AUTO_WIDEN_MAX_MILES,
    15,
    5,
    25,
  ),
  cacheTtlDays: parseIntClamped(process.env.CACHE_TTL_DAYS, 7, 1, 30),
  get cacheTtlMs(): number {
    return this.cacheTtlDays * 24 * 60 * 60 * 1000;
  },
  dbPath: path.join(repoRoot, 'data', 'cache.db'),
  clientDistDir: path.join(repoRoot, 'client', 'dist'),
  fetchTimeoutMs: 4500,
};
