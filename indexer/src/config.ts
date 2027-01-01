import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });
// Fallback to repo root .env (without overriding indexer/.env or shell env vars)
dotenv.config({ path: path.resolve(PROJECT_ROOT, '..', '.env') });

function envNumber(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function detectChromiumPath(): string | undefined {
  if (process.env.CHROMIUM_EXECUTABLE_PATH) {
    return process.env.CHROMIUM_EXECUTABLE_PATH;
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

export interface BboxSpec {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

export type OvertureRegionPreset =
  | 'sf'
  | 'san_mateo'
  | 'alameda'
  | 'contra_costa'
  | 'scc'
  | 'bay_area_core5';

export const OVERTURE_REGION_PRESETS: Record<OvertureRegionPreset, BboxSpec> = {
  // San Francisco City & County (incl. Treasure Island; north of Daly City border ~37.708)
  sf: {
    minLon: -122.52,
    minLat: 37.708,
    maxLon: -122.355,
    maxLat: 37.815,
  },
  // San Mateo County (Daly City / SSF / San Bruno / Millbrae / San Mateo / Redwood City / Menlo Park / Coast)
  san_mateo: {
    minLon: -122.53,
    minLat: 37.1,
    maxLon: -122.08,
    maxLat: 37.708,
  },
  // Alameda County (Berkeley / Oakland / Alameda / San Leandro / Hayward / Fremont / Tri-Valley)
  alameda: {
    minLon: -122.36,
    minLat: 37.45,
    maxLon: -121.47,
    maxLat: 37.91,
  },
  // Contra Costa County (Richmond / Walnut Creek / Concord / San Ramon / Antioch / Brentwood)
  contra_costa: {
    minLon: -122.43,
    minLat: 37.72,
    maxLon: -121.53,
    maxLat: 38.1,
  },
  // Full Santa Clara County bounding box (Palo Alto / Mountain View / Sunnyvale / Cupertino / SJ / Milpitas / Morgan Hill / Gilroy)
  scc: {
    minLon: -122.21,
    minLat: 36.89,
    maxLon: -121.2,
    maxLat: 37.49,
  },
  // Union of Bay Area Core 5 counties (SF + San Mateo + Santa Clara + Alameda + Contra Costa)
  bay_area_core5: {
    minLon: -122.53,
    minLat: 36.89,
    maxLon: -121.2,
    maxLat: 38.1,
  },
};

export function isOvertureRegionPreset(raw: string): raw is OvertureRegionPreset {
  return Object.prototype.hasOwnProperty.call(OVERTURE_REGION_PRESETS, raw);
}

/**
 * Parses a `--bbox <minLng,minLat,maxLng,maxLat>` CLI value into a validated BboxSpec.
 */
export function parseBboxString(raw: string): BboxSpec {
  const parts = raw
    .split(',')
    .map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Invalid --bbox "${raw}". Expected 4 comma-separated numbers: minLng,minLat,maxLng,maxLat`,
    );
  }
  const [minLon, minLat, maxLon, maxLat] = parts;
  if (
    minLon < -180 ||
    maxLon > 180 ||
    minLat < -90 ||
    maxLat > 90 ||
    minLon >= maxLon ||
    minLat >= maxLat
  ) {
    throw new Error(
      `Invalid --bbox "${raw}". Require -180 <= minLng < maxLng <= 180 and -90 <= minLat < maxLat <= 90`,
    );
  }
  return { minLon, minLat, maxLon, maxLat };
}

export const config = {
  projectRoot: PROJECT_ROOT,
  dataDir: path.join(PROJECT_ROOT, 'data'),
  dbPath: process.env.INDEXER_DB_PATH
    ? path.resolve(process.env.INDEXER_DB_PATH)
    : path.join(PROJECT_ROOT, 'data', 'menus.db'),
  cacheDir: path.join(PROJECT_ROOT, 'data', 'cache'),
  reportsDir: path.join(PROJECT_ROOT, 'reports'),
  exportsDir: path.join(PROJECT_ROOT, 'exports'),

  // AWS Bedrock
  awsRegion: process.env.AWS_REGION || 'us-west-2',
  bedrockModelId: process.env.BEDROCK_MODEL_ID || 'us.amazon.nova-2-lite-v1:0',
  bedrockTimeoutMs: envNumber('BEDROCK_TIMEOUT_MS', 45_000, 5_000),
  // Cohere Multilingual v3 int8 embeddings (Track 2)
  cohereEmbedModelId:
    process.env.COHERE_EMBED_MODEL_ID || 'cohere.embed-multilingual-v3',
  cohereEmbedUsdPer1M: envNumber('COHERE_EMBED_USD_PER_1M', 0.10, 0),
  embedBatchSize: Math.min(96, envNumber('EMBED_BATCH_SIZE', 96, 1)),
  embedBatchDelayMs: envNumber('EMBED_BATCH_DELAY_MS', 3000, 0),
  // Amazon Nova 2 Lite approximate on-demand pricing (USD per 1M tokens)
  // Used for run_metrics tracking & hard budget cap enforcement.
  novaInputUsdPer1M: envNumber('NOVA_INPUT_USD_PER_1M', 0.30, 0),
  novaOutputUsdPer1M: envNumber('NOVA_OUTPUT_USD_PER_1M', 2.50, 0),
  novaGroundingUsdPerRequest: envNumber('NOVA_GROUNDING_USD_PER_REQ', 0.005, 0),
  maxBudgetUsd: envNumber('MAX_BUDGET_USD', 150, 0.1),

  // Optional Tier 4 SerpApi Google Place Menu + Google Maps Photos backfill (opt-in, quota-capped)
  serpApiKey: (process.env.SERPAPI_API_KEY || '').trim(),
  serpApiTimeoutMs: envNumber('SERPAPI_TIMEOUT_MS', 15_000, 3_000),
  maxSerpApiCalls: envNumber('MAX_SERPAPI_CALLS', 50, 0),

  // Optional Tier 2.5 Cloud Browser / Bright Data (opt-in, quota-capped)
  brightDataBrowserEnabled: envBool('BRIGHTDATA_BROWSER_ENABLED', false),
  brightDataApiKey: (process.env.BRIGHTDATA_API_KEY || '').trim(),
  brightDataBrowserWss: (process.env.BRIGHTDATA_BROWSER_WSS || '').trim(),
  brightDataBrowserZone: (process.env.BRIGHTDATA_BROWSER_ZONE || '').trim(),
  brightDataCountry:
    (process.env.BRIGHTDATA_COUNTRY || 'us').trim().toLowerCase() || 'us',
  brightDataMaxSessions: envNumber('BRIGHTDATA_MAX_SESSIONS', 100, 0),
  brightDataConcurrency: envNumber('BRIGHTDATA_CONCURRENCY', 2, 1),
  brightDataConnectTimeoutMs: envNumber(
    'BRIGHTDATA_CONNECT_TIMEOUT_MS',
    60_000,
    5_000,
  ),
  brightDataNavTimeoutMs: envNumber('BRIGHTDATA_NAV_TIMEOUT_MS', 45_000, 5_000),
  crawlBrightDataDeadlineMs: envNumber(
    'CRAWL_BRIGHTDATA_DEADLINE_MS',
    150_000,
    15_000,
  ),

  // Mention Prioritization (Arctic Shift / Reddit OAuth)
  arcticShiftBaseUrl: (
    process.env.ARCTIC_SHIFT_BASE_URL || 'https://arctic-shift.photon-reddit.com'
  ).trim(),
  redditClientId: (process.env.REDDIT_CLIENT_ID || '').trim(),
  redditClientSecret: (process.env.REDDIT_CLIENT_SECRET || '').trim(),
  redditUserAgent: (
    process.env.REDDIT_USER_AGENT ||
    'BayAreaMenuIndexer/0.2 (mention-prioritizer)'
  ).trim(),
  redditLookbackMonths: envNumber('REDDIT_LOOKBACK_MONTHS', 24, 1),
  redditMaxPostsPerSub: envNumber('REDDIT_MAX_POSTS_PER_SUB', 500, 1),
  redditMinDelayMs: envNumber('REDDIT_MIN_DELAY_MS', 650, 0),

  // Seed & Overture Maps
  sccSocrataUrl: 'https://data.sccgov.org/resource/vuw7-jmjk.json',
  overtureRelease: process.env.OVERTURE_RELEASE || '2026-12-16.0',
  overtureSeedMinConfidence: envNumber('OVERTURE_SEED_MIN_CONFIDENCE', 0.75, 0),
  // San Jose pilot bounding box
  sanJoseBbox: {
    minLon: -122.06,
    maxLon: -121.65,
    minLat: 37.18,
    maxLat: 37.47,
  },
  // Full Santa Clara County bounding box (Palo Alto / Mountain View / Sunnyvale / Cupertino / SJ / Milpitas / Morgan Hill / Gilroy)
  santaClaraBbox: OVERTURE_REGION_PRESETS.scc,

  // Crawl & politeness guardrails
  userAgent:
    process.env.CRAWLER_USER_AGENT ||
    'BayAreaMenuIndexer/0.1 (+https://local-pilot.invalid; polite menu indexer)',
  browserUserAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  fetchTimeoutMs: envNumber('FETCH_TIMEOUT_MS', 12_000, 2_000),
  playwrightTimeoutMs: envNumber('PLAYWRIGHT_TIMEOUT_MS', 22_000, 5_000),
  crawlRestaurantDeadlineMs: envNumber('CRAWL_RESTAURANT_DEADLINE_MS', 90_000, 15_000),
  resolveConcurrency: envNumber('RESOLVE_CONCURRENCY', 6, 1),
  groundingConcurrency: envNumber('GROUNDING_CONCURRENCY', 3, 1),
  crawlConcurrency: envNumber('CRAWL_CONCURRENCY', 8, 1),
  playwrightConcurrency: envNumber('PLAYWRIGHT_CONCURRENCY', 3, 1),
  playwrightRecycleEveryPages: envNumber('PLAYWRIGHT_RECYCLE_EVERY', 100, 10),
  extractConcurrency: envNumber('EXTRACT_CONCURRENCY', 4, 1),
  domainMinDelayMs: envNumber('DOMAIN_MIN_DELAY_MS', 1500, 0),
  maxHtmlBytes: envNumber('MAX_HTML_BYTES', 2_500_000, 100_000),
  maxMediaBytes: envNumber('MAX_MEDIA_BYTES', 25_000_000, 500_000),
  bedrockInlineMediaCapBytes: 4_200_000, // Stay safely below 4.5MB Bedrock inline limit
  minMenuImageBytes: 35_000,
  keepMediaCache: envBool('KEEP_MEDIA_CACHE', false),
  backupsDir: path.join(PROJECT_ROOT, 'data', 'backups'),
  maxRollingBackups: envNumber('MAX_ROLLING_BACKUPS', 3, 1),

  // Exhaustive multi-page & OCR caps (per settled spec)
  maxMenuPagesPerRestaurant: envNumber('MAX_MENU_PAGES_PER_RESTAURANT', 10, 1),
  maxOcrPagesPerRestaurant: envNumber('MAX_OCR_PAGES_PER_RESTAURANT', 25, 1),
  chromiumExecutablePath: detectChromiumPath(),
} as const;

export function ensureRuntimeDirs(): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.cacheDir, { recursive: true });
  fs.mkdirSync(config.backupsDir, { recursive: true });
  fs.mkdirSync(config.reportsDir, { recursive: true });
  fs.mkdirSync(config.exportsDir, { recursive: true });
}

export function estimateBedrockCostUsd(
  inputTokens: number,
  outputTokens: number,
  groundingCalls = 0,
): number {
  const tokenCost =
    (inputTokens / 1_000_000) * config.novaInputUsdPer1M +
    (outputTokens / 1_000_000) * config.novaOutputUsdPer1M;
  return tokenCost + groundingCalls * config.novaGroundingUsdPerRequest;
}

export function estimateEmbedCostUsd(embedTokens: number): number {
  return (Math.max(0, embedTokens) / 1_000_000) * config.cohereEmbedUsdPer1M;
}
