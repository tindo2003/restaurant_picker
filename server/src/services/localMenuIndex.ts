import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type {
  GroundedDishChip,
  LocalIndexBounds,
  LocalIndexShardStatus,
  LocalIndexStatus,
  MatchedMenuDish,
} from '../../../shared/types.js';
import {
  config,
  DEFAULT_MENU_SHARD_ID,
  inferShardLabel,
  sanitizeShardId,
  type LocalMenuShardConfig,
} from '../config.js';
import {
  formatPlaceLinkKey,
  type DishCacheStore,
  type StageBMode,
  type StageBVerdict,
} from '../db/cache.js';
import {
  circleToBoundingBox,
  haversineMiles,
  type GeoBoundingBox,
} from '../utils/geo.js';
import { canonicalKey, normalizeText } from '../utils/text.js';
import {
  classifyDishCandidatesListwise,
  embedQueryCohereInt8,
  generateHydeQueryExpansion,
  isBedrockConfigured,
  type StageBCandidateInput,
  type StageBClassifyParams,
  type StageBClassifyResult,
} from './bedrock.js';
import {
  extractModifiersFromQuery,
  getCuratedDishVariants,
  isDeterministicNonFoodQuery,
  stripHoursModifiers,
} from './dishExpander.js';
import {
  recordCacheLookup,
  recordSpan,
  recordStageBMetrics,
  recordTier0Signals,
} from '../telemetry/context.js';

export type {
  StageBCandidateInput,
  StageBClassifyParams,
  StageBClassifyResult,
  StageBMode,
  StageBVerdict,
};

export const SANTA_CLARA_COUNTY_BOUNDS: LocalIndexBounds = {
  minLat: 36.89,
  maxLat: 37.49,
  minLng: -122.21,
  maxLng: -121.2,
};

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CJK_RUN_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

function formatFtsTerm(term: string): string {
  // Avoid prefix-matching short 2-3 char tokens (e.g. "cua"* matching "cuatro", "pho"* matching "photo")
  return term.length >= 4 ? `"${term}"*` : `"${term}"`;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function boxIntersectsBounds(
  box: GeoBoundingBox,
  bounds: LocalIndexBounds,
): boolean {
  return (
    box.low.latitude <= bounds.maxLat &&
    box.high.latitude >= bounds.minLat &&
    box.low.longitude <= bounds.maxLng &&
    box.high.longitude >= bounds.minLng
  );
}

function nameTokenOverlap(a: string, b: string): number {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const toSet = (s: string) =>
    new Set(s.split(' ').filter((t) => t.length >= 2));
  const sa = toSet(normA);
  const sb = toSet(normB);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const union = sa.size + sb.size - inter;
  if (union === 0) return 0;
  const jaccard = inter / union;
  // Extra guard for short generic names (<= 2 tokens) so e.g. "Sushi Bar"
  // does not collapse with "Kura Revolving Sushi Bar" in a border strip mall.
  if (Math.min(sa.size, sb.size) <= 2 && jaccard < 0.75) {
    return 0;
  }
  return jaccard;
}

/**
 * Computes a deterministic content-based SHA-256 signature hash for a dish row
 * (`normalized raw_name | canonical_name | category | description`) so identical
 * dishes across restaurants share a single Stage B classifier slot and cached
 * verdicts survive SQLite menu index rebuilds.
 */
export function computeDishSignatureHash(dish: {
  rawName: string;
  canonicalName: string;
  category?: string | null;
  description?: string | null;
}): string {
  const payload = [
    normalizeText(dish.rawName || ''),
    normalizeText(dish.canonicalName || ''),
    normalizeText(dish.category || ''),
    normalizeText(dish.description || ''),
  ].join(' | ');
  return crypto.createHash('sha256').update(payload).digest('hex');
}

const LOCAL_FTS_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'with',
  'without',
  'for',
  'of',
  'in',
  'on',
  'to',
  'at',
  'near',
  'me',
  'my',
  'something',
  'craving',
  'want',
  'like',
  'mood',
  'feeling',
  'best',
  'good',
  'great',
  'food',
  'dish',
  'day',
  'open',
  'late',
  'night',
]);

function foldVietnameseD(input: string): string {
  return input.replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

function tokenizeCjkForQuery(input: string): string[] {
  const runs = input.match(CJK_RUN_REGEX);
  if (!runs || runs.length === 0) return [];
  const terms: string[] = [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      terms.push(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        terms.push(chars[i] + chars[i + 1]);
      }
    }
  }
  return Array.from(new Set(terms));
}

export function computeL2NormInt8(vec: Int8Array): number {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

export function cosineSimilarityInt8(
  qVec: Int8Array,
  qNorm: number,
  dVec: Int8Array,
  dNorm: number,
): number {
  if (
    qNorm <= 0 ||
    dNorm <= 0 ||
    qVec.length === 0 ||
    qVec.length !== dVec.length
  ) {
    return 0;
  }
  let dot = 0;
  for (let i = 0; i < qVec.length; i++) {
    dot += qVec[i] * dVec[i];
  }
  return dot / (qNorm * dNorm);
}

function looksLikeVibeQuery(norm: string): boolean {
  return (
    /\b(something|vibe|craving|mood|feeling like|i want|warm|comforting|rainy|hearty|light|refreshing|brothy|creamy|tangy|sour|savory|crispy|crunchy|rich|stinky|funky|pungent|fermented|garlicky|buttery|smoky|icy|sweet|chewy|drinking snacks?)\b/.test(
      norm,
    ) ||
    (/\b(noodle|soup|broth|rice|dumpling|seafood|taco|dessert|snack|breakfast)\b/.test(
      norm,
    ) &&
      /\b(and|with|spicy|sweet|sour|crispy|creamy|hot|cold|rich|light|soft|warm)\b/.test(
        norm,
      ))
  );
}

function cleanClusterLabel(raw: string): string {
  return raw
    .replace(/^\s*(?:[A-Za-z]?\d{1,3}[.)\-:]\s*)+/, '')
    .replace(/\([^)]{1,40}\)/g, ' ')
    .replace(/\b(small|medium|large|regular|combo|special|house|bowl|plate|order|w\/.*)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildDishCluster(dish: {
  canonical_name: string;
  raw_name: string;
  native_name: string | null;
}): { clusterKey: string; displayLabel: string } {
  const preferred =
    (dish.native_name && !CJK_REGEX.test(dish.native_name)
      ? cleanClusterLabel(dish.native_name)
      : '') ||
    cleanClusterLabel(dish.canonical_name) ||
    cleanClusterLabel(dish.raw_name) ||
    dish.canonical_name.trim() ||
    dish.raw_name.trim();

  const words = preferred.split(/\s+/).filter(Boolean);
  const compact = words.length > 4 ? words.slice(0, 4).join(' ') : preferred;
  const clusterKey = canonicalKey(compact) || canonicalKey(dish.canonical_name) || 'dish';

  return {
    clusterKey,
    displayLabel: compact,
  };
}

export interface LocalMatchedRestaurant {
  shardId?: string; // e.g. 'bay-area', 'la', 'oc', 'sd', 'nyc'
  restaurantKey?: string; // `${shardId}:${restaurantId}` for shard-safe restaurant_place_links
  externalId?: string | null;
  restaurantId: number;
  placeId: string; // Temporary `local:<shardId>:<id>` until hydrated to Google Place ID
  matchTier: 'confirmed_menu' | 'similar_dish';
  name: string;
  address: string;
  city: string;
  postalCode: string;
  lat: number;
  lng: number;
  phone: string | null;
  websiteUrl: string | null;
  sourceType: string | null;
  distanceMiles: number;
  bestRrfScore: number;
  bestVectorScore: number | null;
  matchedDishes: MatchedMenuDish[];
  clusterLabels: Map<string, string>;
}

export interface LocalSearchResult {
  restaurants: LocalMatchedRestaurant[];
  chips: GroundedDishChip[];
  canonicalTitle: string | null;
  indexLabel?: string;
  isVibeQuery: boolean;
  isNonFood?: boolean;
  hydeText: string | null;
  hydeCacheHit: boolean;
  usedVector: boolean;
  usedBedrock: boolean;
  totalDishesMatched: number;
  confirmedRestaurantCount: number;
  similarRestaurantCount: number;
  stageBCacheHits: number;
  stageBUsed: boolean;
  stageBOmissions: number;
  elapsedMs: number;
}

export type QueryEmbedFn = (
  text: string,
  signal?: AbortSignal,
) => Promise<{ vector: Int8Array; l2Norm: number } | null>;

export type HydeExpandFn = (
  rawQuery: string,
  signal?: AbortSignal,
) => Promise<{
  hydeText: string;
  canonicalTitle: string | null;
  modelId: string;
  isNonFood?: boolean;
} | null>;

export type StageBClassifyFn = (
  params: StageBClassifyParams,
) => Promise<StageBClassifyResult | null>;

export interface LocalMenuIndexOptions {
  dbPath?: string | null;
  shardId?: string;
  shards?: LocalMenuShardConfig[];
  minCoverageRestaurants?: number;
  cohereModelId?: string;
  totalCacheMb?: number;
  maxVectorScanRestaurants?: number;
  embedQueryFn?: QueryEmbedFn;
  hydeFn?: HydeExpandFn;
  stageBClassifyFn?: StageBClassifyFn;
}

interface LruHydeEntry {
  hydeText: string;
  canonicalTitle: string | null;
  modelId: string;
  queryVector: Int8Array | null;
  isNonFood?: boolean;
  createdAt: number;
}

interface LruStageBEntry {
  verdict: StageBVerdict;
  createdAt: number;
}

const MAX_LRU_ENTRIES = 256;
const MAX_STAGE_B_LRU_ENTRIES = 2048;
const STAGE_B_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STAGE_B_MAX_SIGNATURES = 40;
export const NEAR_CORE_RADIUS_MILES = 2;
export const INNER_CORE_RADIUS_MILES = 5;
export const MID_RING_RADIUS_MILES = 10;
export const WIDE_MID_RADIUS_MILES = 15;
const NON_FOOD_HYDE_SENTINEL = '__NON_FOOD__';

export interface StageABudgets {
  poolSize: number;
  sqlLimit: number;
  maxStageARows: number;
  stageBMaxSignatures: number;
  nearCoreSignatureQuota: number;
  innerCoreSignatureQuota: number;
  midRingSignatureQuota: number;
  wideMidSignatureQuota: number;
}

/**
 * Scales Stage A retrieval and Stage B signature budgets with search radius so wide
 * radii (10–25 mi) absorb Haversine bounding-box corner drops and distant lexical/vector
 * noise without evicting nearby high-confidence matches. All concentric ring quotas are
 * monotonically non-decreasing so widening NEVER shrinks a narrower ring's budget.
 */
export function computeStageABudgets(
  radiusMiles: number,
  maxDishes?: number,
): StageABudgets {
  const r =
    Number.isFinite(radiusMiles) && radiusMiles > 0
      ? Math.max(1, radiusMiles)
      : 5;
  const poolSize =
    r > WIDE_MID_RADIUS_MILES
      ? 200
      : r > MID_RING_RADIUS_MILES
        ? 150
        : r > INNER_CORE_RADIUS_MILES
          ? 100
          : 50;
  const sqlLimit = poolSize * 4;
  const stageBMaxSignatures =
    r > WIDE_MID_RADIUS_MILES
      ? 96
      : r > MID_RING_RADIUS_MILES
        ? 80
        : r > INNER_CORE_RADIUS_MILES
          ? 60
          : STAGE_B_MAX_SIGNATURES;
  const maxStageARows = Math.max(
    maxDishes ?? 60,
    r > WIDE_MID_RADIUS_MILES
      ? 360
      : r > MID_RING_RADIUS_MILES
        ? 280
        : r > INNER_CORE_RADIUS_MILES
          ? 200
          : 120,
  );
  const nearCoreSignatureQuota = STAGE_B_MAX_SIGNATURES;
  const innerCoreSignatureQuota = STAGE_B_MAX_SIGNATURES;
  const midRingSignatureQuota =
    r > MID_RING_RADIUS_MILES ? 60 : stageBMaxSignatures;
  const wideMidSignatureQuota =
    r > WIDE_MID_RADIUS_MILES ? 80 : stageBMaxSignatures;

  return {
    poolSize,
    sqlLimit,
    maxStageARows,
    stageBMaxSignatures,
    nearCoreSignatureQuota,
    innerCoreSignatureQuota,
    midRingSignatureQuota,
    wideMidSignatureQuota,
  };
}

interface RawJoinedDishRow {
  dish_id: number;
  restaurant_id: number;
  external_id?: string | null;
  restaurant_name: string;
  address: string;
  city: string;
  postal_code: string;
  lat: number | null;
  lng: number | null;
  phone: string | null;
  website_url: string | null;
  source_type: string | null;
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  category: string | null;
  description: string | null;
  price_raw: string | null;
  price_min_cents: number | null;
  source_url: string;
  rank: number;
}

interface ShardHandle {
  shardId: string;
  label: string;
  dbPath: string;
  db: DatabaseSync;
  hasEmbeddingsTable: boolean;
  hasCjkTable: boolean;
  hasExternalId: boolean;
  idAnchors: Map<number, string>;
  ftsBm25Expr: string;
  ftsVariantColumns: string;
  status: LocalIndexShardStatus;
  inFlight: number;
  retired: boolean;
}

interface ShardSlot {
  config: LocalMenuShardConfig;
  active: ShardHandle | null;
  retiredHandles: Set<ShardHandle>;
}

interface HydratedDishEntry {
  shardId: string;
  row: RawJoinedDishRow;
  distMiles: number;
}

/**
 * Track 3 Option 4 Tier 0 Local Menu Index Service (Single-DB & Multi-Shard Coordinator).
 * Opens one or more regional read-only SQLite menu DBs (`node:sqlite`) with refcounted
 * `ShardHandle` pinning for safe concurrent hot-reload, enforces `t4g.small` (2 GB RAM)
 * SQLite cache & event-loop bounds, routes `(lat, lng)` across 0/1/2+ intersecting shards,
 * runs Stage A Dual-FTS5 + pure-Node Int8Array cosine RRF with ONE shared HyDE/Cohere pass
 * and ONE unified Stage B listwise LLM classifier pass (fail-closed), deduplicates cross-shard
 * border duplicates, and emits grounded Choice C3 dish filter chips.
 */
export class LocalMenuIndex {
  private readonly shards = new Map<string, ShardSlot>();
  private readonly minCoverageRestaurants: number;
  private readonly cohereModelId: string;
  private readonly totalCacheMb: number;
  private readonly maxVectorScanRestaurants: number;
  private readonly embedQueryFn: QueryEmbedFn;
  private readonly hydeFn: HydeExpandFn;
  private readonly stageBClassifyFn: StageBClassifyFn;
  private readonly hydeLru = new Map<string, LruHydeEntry>();
  private readonly stageBLru = new Map<string, LruStageBEntry>();

  private statusCache: LocalIndexStatus = {
    enabled: false,
    bounds: null,
    restaurantCount: 0,
    dishCount: 0,
    embeddedDishCount: 0,
    shards: [],
  };

  constructor(options: LocalMenuIndexOptions = {}) {
    this.minCoverageRestaurants =
      options.minCoverageRestaurants ?? config.localIndexMinCoverageRestaurants;
    this.cohereModelId = options.cohereModelId ?? config.cohereEmbedModelId;
    this.totalCacheMb = Math.max(
      16,
      Math.min(256, options.totalCacheMb ?? config.localMenuSqliteCacheTotalMb),
    );
    this.maxVectorScanRestaurants = Math.max(
      500,
      Math.min(
        15_000,
        options.maxVectorScanRestaurants ??
          config.localMenuMaxVectorScanRestaurants,
      ),
    );
    this.embedQueryFn =
      options.embedQueryFn ??
      ((text, signal) =>
        embedQueryCohereInt8(text, {
          modelId: this.cohereModelId,
          signal,
        }));
    this.hydeFn =
      options.hydeFn ??
      ((rawQuery, signal) => generateHydeQueryExpansion(rawQuery, { signal }));
    this.stageBClassifyFn =
      options.stageBClassifyFn ??
      ((params) => classifyDishCandidatesListwise(params));

    const shardConfigs = this.resolveInitialShardConfigs(options);
    const targetCacheKb = this.computePerShardCacheKb(
      Math.max(1, shardConfigs.length),
    );

    for (const shardCfg of shardConfigs) {
      const slot: ShardSlot = {
        config: { ...shardCfg },
        active: null,
        retiredHandles: new Set(),
      };
      this.shards.set(shardCfg.id, slot);
      if (shardCfg.dbPath && fs.existsSync(shardCfg.dbPath)) {
        slot.active = this.openShardHandle(
          shardCfg,
          shardCfg.dbPath,
          targetCacheKb,
        );
      }
    }

    this.recomputeStatusAndCacheBudget();
  }

  private resolveInitialShardConfigs(
    options: LocalMenuIndexOptions,
  ): LocalMenuShardConfig[] {
    if (options.shards !== undefined) {
      return options.shards.map((s) => ({
        ...s,
        id: sanitizeShardId(s.id),
        label: s.label?.trim() || inferShardLabel(s.id),
      }));
    }
    if (options.dbPath !== undefined) {
      if (!options.dbPath) return [];
      const shardId = options.shardId
        ? sanitizeShardId(options.shardId)
        : DEFAULT_MENU_SHARD_ID;
      return [
        {
          id: shardId,
          label: inferShardLabel(shardId),
          dbPath: options.dbPath,
          s3Uri: null,
          optional: false,
        },
      ];
    }
    return config.localMenuShards.map((s) => ({ ...s }));
  }

  private computePerShardCacheKb(activeCount: number): number {
    const budgetPerShardKb = Math.floor(
      (this.totalCacheMb * 1024) / Math.max(1, activeCount),
    );
    return Math.max(1024, Math.min(65536, budgetPerShardKb));
  }

  private openShardHandle(
    shardCfg: LocalMenuShardConfig,
    dbPath: string,
    perShardCacheKb: number,
  ): ShardHandle | null {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA query_only = ON;');
        db.exec('PRAGMA mmap_size = 0;');
        db.exec(`PRAGMA cache_size = -${perShardCacheKb};`);
        db.exec('PRAGMA temp_store = MEMORY;');
      } catch {
        // Non-fatal if SQLite restricts pragma in read-only mode
      }

      const tables = db
        .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view')`)
        .all() as Array<{ name: string }>;
      const tableSet = new Set(tables.map((t) => t.name));

      if (
        !tableSet.has('restaurants') ||
        !tableSet.has('dishes') ||
        !tableSet.has('dishes_fts')
      ) {
        db.close();
        return null;
      }

      const hasEmbeddingsTable = tableSet.has('dish_embeddings');
      const hasCjkTable = tableSet.has('dishes_fts_cjk');

      let hasExternalId = false;
      try {
        const restCols = db
          .prepare('PRAGMA table_info(restaurants)')
          .all() as Array<{ name: string }>;
        hasExternalId = restCols.some((c) => c.name === 'external_id');
      } catch {
        hasExternalId = false;
      }

      // Sample deterministic (id -> external_id) anchors so reloadShard() can detect
      // from-scratch AUTOINCREMENT rebuilds and invalidate stale restaurant_place_links
      // while keeping links warm on append-preserving updates (e.g. Bay Area Core 5 merges).
      const idAnchors = new Map<number, string>();
      if (hasExternalId) {
        try {
          const anchorRows = db
            .prepare(
              `SELECT id, external_id FROM (
                 SELECT id, external_id FROM restaurants WHERE external_id IS NOT NULL ORDER BY id ASC LIMIT 25
               )
               UNION
               SELECT id, external_id FROM (
                 SELECT id, external_id FROM restaurants WHERE external_id IS NOT NULL ORDER BY id DESC LIMIT 25
               )`,
            )
            .all() as Array<{ id: number; external_id: string }>;
          for (const row of anchorRows) {
            if (row.external_id && row.external_id.trim()) {
              idAnchors.set(row.id, row.external_id.trim());
            }
          }
        } catch {
          // Non-fatal
        }
      }

      // Dynamically detect 9-column enriched dishes_fts vs legacy 6-column dishes_fts
      // so bm25() argument count always matches the table schema.
      let ftsBm25Expr = 'bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0)';
      let ftsVariantColumns = '{raw_name canonical_name native_name}';
      try {
        const ftsCols = db
          .prepare('PRAGMA table_info(dishes_fts)')
          .all() as Array<{ name: string }>;
        const colSet = new Set(ftsCols.map((c) => c.name));
        if (
          ftsCols.length === 9 &&
          colSet.has('canonical_concept') &&
          colSet.has('aliases_json') &&
          colSet.has('dish_format')
        ) {
          ftsBm25Expr =
            'bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0, 4.5, 3.5, 1.5)';
          ftsVariantColumns =
            '{raw_name canonical_name native_name canonical_concept aliases_json}';
        } else if (ftsCols.length === 6) {
          ftsBm25Expr = 'bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0)';
          ftsVariantColumns = '{raw_name canonical_name native_name}';
        } else {
          ftsBm25Expr = 'bm25(dishes_fts)';
          ftsVariantColumns = '{raw_name canonical_name native_name}';
        }
      } catch {
        ftsBm25Expr = 'bm25(dishes_fts)';
        ftsVariantColumns = '{raw_name canonical_name native_name}';
      }

      const restStats = db
        .prepare(
          `SELECT
             COUNT(*) AS cnt,
             MIN(lat) AS min_lat,
             MAX(lat) AS max_lat,
             MIN(lng) AS min_lng,
             MAX(lng) AS max_lng
           FROM restaurants
           WHERE lat IS NOT NULL AND lng IS NOT NULL
             AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = restaurants.id AND +d.is_addon = 0)`,
        )
        .get() as {
        cnt: number;
        min_lat: number | null;
        max_lat: number | null;
        min_lng: number | null;
        max_lng: number | null;
      };

      const dishRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM dishes WHERE is_addon = 0`)
        .get() as { cnt: number };

      let embeddedDishCount = 0;
      if (hasEmbeddingsTable) {
        const embRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM dish_embeddings`)
          .get() as { cnt: number };
        embeddedDishCount = embRow.cnt ?? 0;
      }

      const restaurantCount = restStats.cnt ?? 0;
      const dishCount = dishRow.cnt ?? 0;

      if (restaurantCount === 0 || dishCount === 0) {
        db.close();
        return null;
      }

      // Release startup metadata scan pages from SQLite's private cache
      try {
        db.exec('PRAGMA shrink_memory;');
      } catch {
        // Non-fatal
      }

      // Derive coverage bounding box dynamically from actual indexed restaurants (with ~7 mi edge pad)
      const latPad = 0.1;
      const lngPad = 0.12;
      const bounds: LocalIndexBounds | null =
        restStats.min_lat !== null &&
        restStats.max_lat !== null &&
        restStats.min_lng !== null &&
        restStats.max_lng !== null
          ? {
              minLat: Number((restStats.min_lat - latPad).toFixed(5)),
              maxLat: Number((restStats.max_lat + latPad).toFixed(5)),
              minLng: Number((restStats.min_lng - lngPad).toFixed(5)),
              maxLng: Number((restStats.max_lng + lngPad).toFixed(5)),
            }
          : null;

      const status: LocalIndexShardStatus = {
        id: shardCfg.id,
        label: shardCfg.label,
        enabled: true,
        bounds,
        restaurantCount,
        dishCount,
        embeddedDishCount,
      };

      console.log(
        `[local-menu-index] Loaded shard "${shardCfg.id}" (${restaurantCount} restaurants, ${dishCount} main dishes, ${embeddedDishCount} embeddings, cache=${Math.round(perShardCacheKb / 1024)}MB) from ${dbPath}`,
      );

      return {
        shardId: shardCfg.id,
        label: shardCfg.label,
        dbPath,
        db,
        hasEmbeddingsTable,
        hasCjkTable,
        hasExternalId,
        idAnchors,
        ftsBm25Expr,
        ftsVariantColumns,
        status,
        inFlight: 0,
        retired: false,
      };
    } catch (err) {
      try {
        db?.close();
      } catch {
        // ignore close failure
      }
      console.warn(
        `[local-menu-index] Could not open shard "${shardCfg.id}" at ${dbPath}:`,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  private acquireHandle(slot: ShardSlot): ShardHandle | null {
    const handle = slot.active;
    if (!handle || handle.retired) return null;
    handle.inFlight += 1;
    return handle;
  }

  private releaseHandle(slot: ShardSlot, handle: ShardHandle): void {
    handle.inFlight = Math.max(0, handle.inFlight - 1);
    if (handle.retired && handle.inFlight === 0) {
      slot.retiredHandles.delete(handle);
      try {
        handle.db.close();
      } catch {
        // ignore close errors on already-closed handles
      }
    }
  }

  private retireHandle(slot: ShardSlot, handle: ShardHandle | null): void {
    if (!handle) return;
    handle.retired = true;
    if (handle.inFlight === 0) {
      slot.retiredHandles.delete(handle);
      try {
        handle.db.close();
      } catch {
        // ignore close errors
      }
    } else {
      slot.retiredHandles.add(handle);
    }
  }

  private recomputeStatusAndCacheBudget(): void {
    let activeCount = 0;
    let totalRestaurants = 0;
    let totalDishes = 0;
    let totalEmbedded = 0;
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    const shardStatuses: LocalIndexShardStatus[] = [];

    for (const slot of this.shards.values()) {
      if (slot.active && slot.active.status.enabled) {
        activeCount += 1;
        const st = slot.active.status;
        totalRestaurants += st.restaurantCount;
        totalDishes += st.dishCount;
        totalEmbedded += st.embeddedDishCount;
        if (st.bounds) {
          minLat = Math.min(minLat, st.bounds.minLat);
          maxLat = Math.max(maxLat, st.bounds.maxLat);
          minLng = Math.min(minLng, st.bounds.minLng);
          maxLng = Math.max(maxLng, st.bounds.maxLng);
        }
        shardStatuses.push({
          ...st,
          bounds: st.bounds ? { ...st.bounds } : null,
        });
      } else {
        shardStatuses.push({
          id: slot.config.id,
          label: slot.config.label,
          enabled: false,
          bounds: null,
          restaurantCount: 0,
          dishCount: 0,
          embeddedDishCount: 0,
        });
      }
    }

    const unionBounds: LocalIndexBounds | null =
      activeCount > 0 &&
      Number.isFinite(minLat) &&
      Number.isFinite(maxLat) &&
      Number.isFinite(minLng) &&
      Number.isFinite(maxLng)
        ? { minLat, maxLat, minLng, maxLng }
        : null;

    this.statusCache = {
      enabled: activeCount > 0,
      bounds: unionBounds,
      restaurantCount: totalRestaurants,
      dishCount: totalDishes,
      embeddedDishCount: totalEmbedded,
      shards: shardStatuses,
    };

    if (activeCount > 0) {
      const perShardCacheKb = this.computePerShardCacheKb(activeCount);
      for (const slot of this.shards.values()) {
        if (!slot.active) continue;
        try {
          slot.active.db.exec(`PRAGMA cache_size = -${perShardCacheKb};`);
        } catch {
          // Non-fatal
        }
      }
    }
  }

  public isShardEnabled(shardId: string): boolean {
    const cleanId = sanitizeShardId(shardId);
    const slot = this.shards.get(cleanId);
    return Boolean(slot?.active?.status.enabled);
  }

  /**
   * Atomically hot-reloads a configured shard after S3 sync swaps its `.db` file on disk.
   * Uses refcounted `ShardHandle` retirement so any concurrent in-flight `searchLocalIndex`
   * suspended across `await` boundaries keeps reading its pinned snapshot until completion,
   * then closes the retired handle cleanly. If the candidate file fails validation, the
   * currently active shard remains untouched.
   *
   * When an existing shard is replaced and any sampled `(id -> external_id)` anchor changes
   * (indicating a from-scratch AUTOINCREMENT rebuild rather than an ID-preserving append),
   * invokes `options.onIdGenerationChanged(cleanId)` so callers can clear stale place links.
   */
  public reloadShard(
    shardId: string,
    newDbPath?: string,
    options?: { onIdGenerationChanged?: (shardId: string) => void },
  ): boolean {
    const cleanId = sanitizeShardId(shardId);
    const slot = this.shards.get(cleanId);
    if (!slot) {
      console.warn(
        `[local-menu-index] reloadShard ignored: unknown shard "${shardId}"`,
      );
      return false;
    }

    const targetPath = newDbPath ?? slot.config.dbPath;
    if (!targetPath || !fs.existsSync(targetPath)) {
      console.warn(
        `[local-menu-index] reloadShard skipped for "${cleanId}": DB path missing (${targetPath ?? 'null'})`,
      );
      return false;
    }

    const activeCount = Array.from(this.shards.values()).filter((s) =>
      Boolean(s.active),
    ).length;
    const perShardCacheKb = this.computePerShardCacheKb(
      Math.max(1, slot.active ? activeCount : activeCount + 1),
    );

    const nextHandle = this.openShardHandle(
      slot.config,
      targetPath,
      perShardCacheKb,
    );
    if (!nextHandle) {
      console.warn(
        `[local-menu-index] reloadShard rejected invalid DB for "${cleanId}"; keeping existing shard active`,
      );
      return false;
    }

    const previousHandle = slot.active;
    let idGenerationChanged = false;
    if (
      previousHandle &&
      previousHandle.idAnchors.size > 0 &&
      nextHandle.idAnchors.size > 0
    ) {
      let overlapChecked = 0;
      for (const [id, prevExt] of previousHandle.idAnchors) {
        const nextExt = nextHandle.idAnchors.get(id);
        if (nextExt !== undefined) {
          overlapChecked++;
          if (nextExt !== prevExt) {
            idGenerationChanged = true;
            break;
          }
        }
      }
      // If none of the previously anchored IDs even exist in the rebuilt DB, treat as new generation
      if (!idGenerationChanged && overlapChecked === 0) {
        idGenerationChanged = true;
      }
    }

    if (newDbPath) {
      slot.config.dbPath = newDbPath;
    }
    slot.active = nextHandle;
    this.retireHandle(slot, previousHandle);
    this.recomputeStatusAndCacheBudget();
    if (idGenerationChanged) {
      options?.onIdGenerationChanged?.(cleanId);
    }
    return true;
  }

  public isAvailable(): boolean {
    return this.statusCache.enabled;
  }

  public getStatus(): LocalIndexStatus {
    return {
      enabled: this.statusCache.enabled,
      bounds: this.statusCache.bounds ? { ...this.statusCache.bounds } : null,
      restaurantCount: this.statusCache.restaurantCount,
      dishCount: this.statusCache.dishCount,
      embeddedDishCount: this.statusCache.embeddedDishCount,
      shards: (this.statusCache.shards ?? []).map((s) => ({
        ...s,
        bounds: s.bounds ? { ...s.bounds } : null,
      })),
    };
  }

  /**
   * Checks whether (lat, lng) lies within any loaded shard's dynamic coverage bounds
   * AND has at least `minCoverageRestaurants` indexed restaurants nearby.
   *
   * Uses a bounded 5-mile Haversine probe around `(lat, lng)` (rather than scaling
   * up to wide search radii like 15 mi or relying on square bbox corners) so unindexed
   * gaps between indexed counties cleanly fall back to the live pipeline. Sums across
   * overlapping border shards (deduping identical border spots) with early exit.
   */
  public isInIndexedCoverage(
    lat: number,
    lng: number,
    _radiusMiles = 5,
  ): boolean {
    if (!this.statusCache.enabled) return false;

    const probeRadiusMiles = 5;
    const probeBox = circleToBoundingBox(lat, lng, probeRadiusMiles);

    const candidateSlots: ShardSlot[] = [];
    for (const slot of this.shards.values()) {
      const bounds = slot.active?.status.bounds;
      if (slot.active && bounds && boxIntersectsBounds(probeBox, bounds)) {
        candidateSlots.push(slot);
      }
    }

    if (candidateSlots.length === 0) return false;

    const dedupeBorder = candidateSlots.length >= 2;
    const seenBorderSpots = dedupeBorder ? new Set<string>() : null;
    let nearbyCount = 0;

    for (const slot of candidateSlots) {
      const handle = this.acquireHandle(slot);
      if (!handle) continue;
      try {
        const selectCols = dedupeBorder
          ? handle.hasExternalId
            ? 'r.id, r.name, r.lat, r.lng, r.external_id'
            : 'r.id, r.name, r.lat, r.lng, NULL AS external_id'
          : 'r.lat, r.lng';
        const stmt = handle.db.prepare(
          `SELECT ${selectCols}
           FROM restaurants r
           WHERE r.lat IS NOT NULL AND r.lng IS NOT NULL
             AND r.lat BETWEEN ? AND ?
             AND r.lng BETWEEN ? AND ?
             AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND +d.is_addon = 0)`,
        );

        for (const rawRow of stmt.iterate(
          probeBox.low.latitude,
          probeBox.high.latitude,
          probeBox.low.longitude,
          probeBox.high.longitude,
        )) {
          const row = rawRow as {
            id?: number;
            name?: string;
            lat: number;
            lng: number;
            external_id?: string | null;
          };
          if (haversineMiles(lat, lng, row.lat, row.lng) <= probeRadiusMiles) {
            if (seenBorderSpots) {
              const ext = row.external_id?.trim();
              const dedupeKey = ext
                ? `ext:${ext}`
                : `${normalizeText(row.name ?? '')}|${Math.round(row.lat * 2000)}|${Math.round(row.lng * 2000)}`;
              if (seenBorderSpots.has(dedupeKey)) continue;
              seenBorderSpots.add(dedupeKey);
            }
            nearbyCount += 1;
            if (nearbyCount >= this.minCoverageRestaurants) {
              return true;
            }
          }
        }
      } finally {
        this.releaseHandle(slot, handle);
      }
    }

    return false;
  }

  private getFromLru(key: string): LruHydeEntry | null {
    const entry = this.hydeLru.get(key);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > config.hydeCacheTtlMs) {
      this.hydeLru.delete(key);
      return null;
    }
    this.hydeLru.delete(key);
    this.hydeLru.set(key, entry);
    return entry;
  }

  private setInLru(key: string, entry: LruHydeEntry): void {
    if (this.hydeLru.has(key)) {
      this.hydeLru.delete(key);
    } else if (this.hydeLru.size >= MAX_LRU_ENTRIES) {
      const oldestKey = this.hydeLru.keys().next().value;
      if (oldestKey !== undefined) this.hydeLru.delete(oldestKey);
    }
    this.hydeLru.set(key, entry);
  }

  private getStageBFromLru(key: string): StageBVerdict | null {
    const entry = this.stageBLru.get(key);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > STAGE_B_CACHE_TTL_MS) {
      this.stageBLru.delete(key);
      return null;
    }
    this.stageBLru.delete(key);
    this.stageBLru.set(key, entry);
    return entry.verdict;
  }

  private setStageBInLru(key: string, entry: LruStageBEntry): void {
    if (this.stageBLru.has(key)) {
      this.stageBLru.delete(key);
    } else if (this.stageBLru.size >= MAX_STAGE_B_LRU_ENTRIES) {
      const oldestKey = this.stageBLru.keys().next().value;
      if (oldestKey !== undefined) this.stageBLru.delete(oldestKey);
    }
    this.stageBLru.set(key, entry);
  }

  private runFtsLegForHandle(
    handle: ShardHandle,
    params: {
      queries: string[];
      strictOnlyVariants?: string[];
      lat: number;
      lng: number;
      radiusMiles: number;
      poolSize: number;
      sqlLimit?: number;
    },
    hydrated: Map<string, HydratedDishEntry>,
  ): {
    rankedDishKeys: Array<[string, number]>;
    exactMatchDishKeys: Set<string>;
  } {
    const db = handle.db;
    const shardId = handle.shardId;
    const safeRadius =
      Number.isFinite(params.radiusMiles) && params.radiusMiles > 0
        ? params.radiusMiles
        : 5;
    const box = circleToBoundingBox(params.lat, params.lng, safeRadius);
    const sqlLimit = params.sqlLimit ?? params.poolSize * 4;
    const ftsScores = new Map<string, number>();
    const exactMatchDishKeys = new Set<string>();
    const externalIdCol = handle.hasExternalId
      ? 'r.external_id'
      : 'NULL AS external_id';

    const collect = (
      rows: RawJoinedDishRow[],
      isStrictAnd: boolean,
      maxDistMiles = safeRadius,
    ) => {
      for (const row of rows) {
        if (row.lat === null || row.lng === null) continue;
        const distMiles = haversineMiles(params.lat, params.lng, row.lat, row.lng);
        if (distMiles > maxDistMiles) continue;
        const dishKey = `${shardId}:${row.dish_id}`;
        if (isStrictAnd) {
          exactMatchDishKeys.add(dishKey);
        }
        const prev = ftsScores.get(dishKey);
        if (prev === undefined || row.rank < prev) {
          ftsScores.set(dishKey, row.rank);
        }
        if (!hydrated.has(dishKey)) {
          hydrated.set(dishKey, { shardId, row, distMiles });
        }
      }
    };

    const geoWhere = `AND d.is_addon = 0 AND r.lat IS NOT NULL AND r.lng IS NOT NULL AND r.lat BETWEEN ? AND ? AND r.lng BETWEEN ? AND ?`;
    const toGeoParams = (targetBox: ReturnType<typeof circleToBoundingBox>) => [
      targetBox.low.latitude,
      targetBox.high.latitude,
      targetBox.low.longitude,
      targetBox.high.longitude,
    ];

    const runCjkQuery = (
      cjkTerms: string[],
      joiner: ' AND ' | ' OR ',
      targetBox = box,
      limit = sqlLimit,
    ) => {
      const matchExpr = cjkTerms
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(joiner);
      return db
        .prepare(
          `SELECT
             d.id AS dish_id, d.restaurant_id, ${externalIdCol}, r.name AS restaurant_name,
             r.address, r.city, r.postal_code, r.lat, r.lng, r.phone,
             r.website_url, r.source_type, d.raw_name, d.canonical_name,
             d.native_name, d.category, d.description, d.price_raw,
             d.price_min_cents, d.source_url, bm25(dishes_fts_cjk) AS rank
           FROM dishes_fts_cjk
           JOIN dishes d ON d.id = dishes_fts_cjk.rowid
           JOIN restaurants r ON r.id = d.restaurant_id
           WHERE dishes_fts_cjk MATCH ?
           ${geoWhere}
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(
          matchExpr,
          ...toGeoParams(targetBox),
          limit,
        ) as unknown as RawJoinedDishRow[];
    };

    const runLatinQuery = (
      matchExpr: string,
      targetBox = box,
      limit = sqlLimit,
    ) =>
      db
        .prepare(
          `SELECT
             d.id AS dish_id, d.restaurant_id, ${externalIdCol}, r.name AS restaurant_name,
             r.address, r.city, r.postal_code, r.lat, r.lng, r.phone,
             r.website_url, r.source_type, d.raw_name, d.canonical_name,
             d.native_name, d.category, d.description, d.price_raw,
             d.price_min_cents, d.source_url,
             ${handle.ftsBm25Expr} AS rank
           FROM dishes_fts
           JOIN dishes d ON d.id = dishes_fts.rowid
           JOIN restaurants r ON r.id = d.restaurant_id
           WHERE dishes_fts MATCH ?
           ${geoWhere}
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(
          matchExpr,
          ...toGeoParams(targetBox),
          limit,
        ) as unknown as RawJoinedDishRow[];

    const parseLatinTerms = (rawQ: string): string[] => {
      const latinPart = foldVietnameseD(
        rawQ.normalize('NFC').replace(CJK_RUN_REGEX, ' ').trim(),
      );
      if (!latinPart) return [];
      return latinPart
        // Normalize English possessives ("tso's" -> "tso") so strict AND doesn't require a standalone "s" token
        .replace(/(\p{L}\p{M}*)['’]s\b/giu, '$1')
        // Split on any non-letter/non-number punctuation just like SQLite unicode61
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 0);
    };

    const primaryQuerySet = new Set(
      params.queries.map((q) => q.trim()).filter(Boolean),
    );

    const runStrictPasses = (
      targetBox: ReturnType<typeof circleToBoundingBox>,
      maxDistMiles: number,
      limit: number,
    ) => {
      // Pass 1A: Strict AND on primary user queries across all FTS columns
      for (const trimmed of primaryQuerySet) {
        if (handle.hasCjkTable && CJK_REGEX.test(trimmed)) {
          const cjkTerms = tokenizeCjkForQuery(trimmed);
          if (cjkTerms.length > 0) {
            collect(runCjkQuery(cjkTerms, ' AND ', targetBox, limit), true, maxDistMiles);
          }
        }

        const terms = parseLatinTerms(trimmed);
        if (terms.length > 0) {
          collect(
            runLatinQuery(terms.map(formatFtsTerm).join(' AND '), targetBox, limit),
            true,
            maxDistMiles,
          );
        }
      }

      // Pass 1B: Strict AND on curated exact variants restricted to dish-name/concept columns
      for (const rawVariant of params.strictOnlyVariants ?? []) {
        const trimmed = rawVariant.trim();
        if (!trimmed || primaryQuerySet.has(trimmed)) continue;

        if (handle.hasCjkTable && CJK_REGEX.test(trimmed)) {
          const cjkTerms = tokenizeCjkForQuery(trimmed);
          if (cjkTerms.length > 0) {
            collect(runCjkQuery(cjkTerms, ' AND ', targetBox, limit), true, maxDistMiles);
          }
        }

        const terms = parseLatinTerms(trimmed);
        if (terms.length > 0) {
          const innerExpr = terms.map(formatFtsTerm).join(' AND ');
          collect(
            runLatinQuery(`${handle.ftsVariantColumns} : (${innerExpr})`, targetBox, limit),
            true,
            maxDistMiles,
          );
        }
      }
    };

    const runRelaxedOrPass = (
      targetBox: ReturnType<typeof circleToBoundingBox>,
      maxDistMiles: number,
      limit: number,
    ) => {
      for (const rawQ of params.queries) {
        const trimmed = rawQ.trim();
        if (!trimmed) continue;

        if (handle.hasCjkTable && CJK_REGEX.test(trimmed)) {
          const cjkTerms = tokenizeCjkForQuery(trimmed);
          if (cjkTerms.length >= 2) {
            collect(runCjkQuery(cjkTerms, ' OR ', targetBox, limit), false, maxDistMiles);
          }
        }

        const terms = parseLatinTerms(trimmed);
        if (terms.length >= 2) {
          const sig = terms.filter(
            (t) => t.length >= 2 && !LOCAL_FTS_STOP_WORDS.has(t.toLowerCase()),
          );
          const relaxed = sig.length > 0 ? sig : terms;
          if (relaxed.length > 0) {
            collect(
              runLatinQuery(relaxed.map(formatFtsTerm).join(' OR '), targetBox, limit),
              false,
              maxDistMiles,
            );
          }
        }
      }
    };

    // Full-radius strict AND passes
    runStrictPasses(box, safeRadius, sqlLimit);

    // Union concentric inner rings (<= 2, <= 5, <= 10, <= 15 mi) on wider radii with
    // SQL limits at least as large as a direct search at each ring so bounding-box corner
    // overflow and distant high-BM25 noise can never evict nearer exact matches.
    const concentricRingDefs: Array<{
      radiusMiles: number;
      sqlLimit: number;
      poolReserve: number;
    }> = [
      { radiusMiles: NEAR_CORE_RADIUS_MILES, sqlLimit: 200, poolReserve: 50 },
      { radiusMiles: INNER_CORE_RADIUS_MILES, sqlLimit: 200, poolReserve: 50 },
      { radiusMiles: MID_RING_RADIUS_MILES, sqlLimit: 400, poolReserve: 100 },
      { radiusMiles: WIDE_MID_RADIUS_MILES, sqlLimit: 600, poolReserve: 150 },
    ];
    const concentricRings = concentricRingDefs
      .filter((def) => safeRadius > def.radiusMiles)
      .map((def) => ({
        ...def,
        box: circleToBoundingBox(params.lat, params.lng, def.radiusMiles),
      }));

    for (const ring of concentricRings) {
      runStrictPasses(ring.box, ring.radiusMiles, ring.sqlLimit);
    }

    // Count strict hits across ALL concentric rings BEFORE Pass 2 OR so relaxed OR
    // never turns OFF for any narrower ring merely because distant noise crossed 5 rows.
    const totalStrictCount = ftsScores.size;
    const strictCountByRing = new Map<number, number>();
    for (const ring of concentricRings) {
      strictCountByRing.set(ring.radiusMiles, 0);
    }
    for (const dishKey of ftsScores.keys()) {
      const h = hydrated.get(dishKey);
      if (!h) continue;
      for (const ring of concentricRings) {
        if (h.distMiles <= ring.radiusMiles) {
          strictCountByRing.set(
            ring.radiusMiles,
            (strictCountByRing.get(ring.radiusMiles) ?? 0) + 1,
          );
        }
      }
    }

    // Pass 2: Relaxed OR on full radius when strict AND found < 5 dishes overall,
    // plus ring-scoped OR for every concentric ring (< safeRadius) with < 5 strict hits.
    if (totalStrictCount < 5) {
      runRelaxedOrPass(box, safeRadius, sqlLimit);
    }
    for (const ring of concentricRings) {
      if ((strictCountByRing.get(ring.radiusMiles) ?? 0) < 5) {
        runRelaxedOrPass(ring.box, ring.radiusMiles, ring.sqlLimit);
      }
    }

    const sortedAll = Array.from(ftsScores.entries()).sort((a, b) => {
      const aExact = exactMatchDishKeys.has(a[0]) ? 0 : 1;
      const bExact = exactMatchDishKeys.has(b[0]) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return a[1] - b[1];
    });

    const rankedDishKeys = sortedAll.slice(0, params.poolSize);
    if (concentricRings.length > 0 && sortedAll.length > params.poolSize) {
      const included = new Set(rankedDishKeys.map(([k]) => k));
      const appendRingReserve = (maxRingMiles: number, reserveCap: number) => {
        let added = 0;
        for (const entry of sortedAll) {
          if (added >= reserveCap) break;
          const h = hydrated.get(entry[0]);
          if (!h || h.distMiles > maxRingMiles) continue;
          added += 1;
          if (!included.has(entry[0])) {
            included.add(entry[0]);
            rankedDishKeys.push(entry);
          }
        }
      };
      for (const ring of concentricRings) {
        appendRingReserve(
          ring.radiusMiles,
          Math.min(ring.poolReserve, params.poolSize),
        );
      }
    }

    return { rankedDishKeys, exactMatchDishKeys };
  }

  public async searchLocalIndex(params: {
    query: string;
    dishes?: string[];
    literal?: boolean;
    lat: number;
    lng: number;
    radiusMiles: number;
    cache: DishCacheStore;
    refresh?: boolean;
    skipLlm?: boolean;
    signal?: AbortSignal;
    maxDishes?: number;
    maxRestaurants?: number;
  }): Promise<LocalSearchResult> {
    const start = performance.now();
    const emptyResult = (): LocalSearchResult => ({
      restaurants: [],
      chips: [],
      canonicalTitle: null,
      indexLabel: 'Local Menu Index',
      isVibeQuery: false,
      hydeText: null,
      hydeCacheHit: false,
      usedVector: false,
      usedBedrock: false,
      totalDishesMatched: 0,
      confirmedRestaurantCount: 0,
      similarRestaurantCount: 0,
      stageBCacheHits: 0,
      stageBUsed: false,
      stageBOmissions: 0,
      elapsedMs: Math.round((performance.now() - start) * 100) / 100,
    });

    if (!this.statusCache.enabled) {
      return emptyResult();
    }

    const safeRadius =
      Number.isFinite(params.radiusMiles) && params.radiusMiles > 0
        ? params.radiusMiles
        : 5;

    const searchBox = circleToBoundingBox(
      params.lat,
      params.lng,
      safeRadius,
    );
    const candidateSlots: ShardSlot[] = [];
    for (const slot of this.shards.values()) {
      const bounds = slot.active?.status.bounds;
      if (slot.active && bounds && boxIntersectsBounds(searchBox, bounds)) {
        candidateSlots.push(slot);
      }
    }

    if (candidateSlots.length === 0) {
      return emptyResult();
    }

    const cleanedQuery = params.query.trim();
    const hasSelectedDishes = Boolean(params.dishes && params.dishes.length > 0);
    if (
      !params.literal &&
      !hasSelectedDishes &&
      isDeterministicNonFoodQuery(cleanedQuery)
    ) {
      return { ...emptyResult(), isNonFood: true };
    }
    const extracted = extractModifiersFromQuery(cleanedQuery);
    const { strippedQuery: hoursStrippedQuery } = stripHoursModifiers(cleanedQuery);
    const hasCuratedDish =
      !hasSelectedDishes && getCuratedDishVariants(cleanedQuery).length > 0;
    const isVibe =
      !hasSelectedDishes &&
      !hasCuratedDish &&
      looksLikeVibeQuery(normalizeText(hoursStrippedQuery));

    const budgets = computeStageABudgets(safeRadius, params.maxDishes);
    const poolSize = budgets.poolSize;
    const maxStageARows = budgets.maxStageARows;
    const maxRestaurants = params.maxRestaurants ?? config.localIndexMaxHydrate;
    const rrfK = 60;

    const hydrated = new Map<string, HydratedDishEntry>();
    const perShardFtsRanked: Array<Array<[string, number]>> = [];
    const exactMatchDishKeys = new Set<string>();
    const vectorRanked: Array<{
      dishKey: string;
      shardId: string;
      dishId: number;
      score: number;
      distMiles: number;
    }> = [];

    let hydeText: string | null = null;
    let canonicalTitle: string | null = null;
    let queryVector: Int8Array | null = null;
    let hydeCacheHit = false;
    let needsHyde = false;
    let usedBedrock = false;
    let usedVector = false;

    const ftsQueries = hasSelectedDishes
      ? params.dishes!.map((d) => extractModifiersFromQuery(d).baseQuery)
      : isVibe
        ? [hoursStrippedQuery]
        : [extracted.baseQuery];
    const curatedVariants = !isVibe
      ? Array.from(
          new Set(ftsQueries.flatMap((q) => getCuratedDishVariants(q))),
        )
      : [];
    // Pin all target shard handles across Step 1 (FTS5), Step 2 (await HyDE/Cohere),
    // and Step 3 (vector scan + hydration) so concurrent reloadShard() never closes
    // an in-use DatabaseSync handle mid-query. Acquire inside try/finally so no
    // synchronous throw can ever leak ShardHandle.inFlight.
    const pinned: Array<{ slot: ShardSlot; handle: ShardHandle }> = [];
    try {
      for (const slot of candidateSlots) {
        const handle = this.acquireHandle(slot);
        if (handle) {
          pinned.push({ slot, handle });
        }
      }
      if (pinned.length === 0) {
        return emptyResult();
      }
      // 1. Stage A FTS5 across all intersecting shards
      const ftsStart = performance.now();
      const ftsWallStart = Date.now();
      let totalFtsCount = 0;
      for (const { handle } of pinned) {
        const leg = this.runFtsLegForHandle(
          handle,
          {
            queries: ftsQueries,
            strictOnlyVariants: curatedVariants,
            lat: params.lat,
            lng: params.lng,
            radiusMiles: safeRadius,
            poolSize,
            sqlLimit: budgets.sqlLimit,
          },
          hydrated,
        );
        perShardFtsRanked.push(leg.rankedDishKeys);
        totalFtsCount += leg.rankedDishKeys.length;
        for (const k of leg.exactMatchDishKeys) {
          exactMatchDishKeys.add(k);
        }
      }
      recordSpan(
        'tier0.fts',
        performance.now() - ftsStart,
        'ok',
        {
          radiusMiles: safeRadius,
          shards: pinned.length,
          hits: totalFtsCount,
          exactHits: exactMatchDishKeys.size,
        },
        ftsWallStart,
      );

      // 2. Shared HyDE + Cohere query embedding (computed ONCE across all intersecting shards)
      const embedQueryText = hasSelectedDishes
        ? ftsQueries.join(' ')
        : isVibe
          ? hoursStrippedQuery
          : extracted.baseQuery;
      const normEmbedQuery = normalizeText(embedQueryText);

      const canUseVectors = pinned.some(
        ({ handle }) =>
          handle.hasEmbeddingsTable && handle.status.embeddedDishCount > 0,
      );
      const coreRadiusForHyde = Math.min(safeRadius, INNER_CORE_RADIUS_MILES);
      const nearRadiusForHyde = Math.min(safeRadius, NEAR_CORE_RADIUS_MILES);
      let innerCoreExactCount = 0;
      let nearCoreExactCount = 0;
      for (const dishKey of exactMatchDishKeys) {
        const entry = hydrated.get(dishKey);
        if (!entry) continue;
        if (entry.distMiles <= coreRadiusForHyde) {
          innerCoreExactCount += 1;
        }
        if (entry.distMiles <= nearRadiusForHyde) {
          nearCoreExactCount += 1;
        }
      }
      // Keep HyDE enabled whenever either the 5-mile inner core or 2-mile near core has < 5
      // exact FTS matches so lexical noise in outer bands never disables HyDE semantic recall.
      needsHyde =
        isVibe ||
        totalFtsCount < 5 ||
        innerCoreExactCount < 5 ||
        nearCoreExactCount < 5;
      const literalPrefix = params.literal ? 'literal::' : '';
      const cacheKey = `${literalPrefix}${isVibe ? 'vibe' : 'dish'}::${needsHyde ? 'hyde' : 'raw'}::${this.cohereModelId}::${normEmbedQuery}`;

      if (canUseVectors && embedQueryText && !params.signal?.aborted) {
        if (!params.refresh) {
          const lruHit = this.getFromLru(cacheKey);
          if (lruHit) {
            if (lruHit.isNonFood || lruHit.hydeText === NON_FOOD_HYDE_SENTINEL) {
              if (!params.literal && !hasSelectedDishes) {
                recordCacheLookup('hyde_cache', true);
                recordSpan(needsHyde ? 'tier0.hyde' : 'tier0.embed', 0, 'cache_hit', {
                  layer: 'lru',
                  needsHyde,
                });
                return { ...emptyResult(), isNonFood: true, hydeCacheHit: true };
              }
            } else {
              hydeText = needsHyde ? (lruHit.hydeText.trim() || null) : null;
              canonicalTitle = lruHit.canonicalTitle;
              queryVector = lruHit.queryVector;
              hydeCacheHit = true;
              recordCacheLookup('hyde_cache', true);
              recordSpan(needsHyde ? 'tier0.hyde' : 'tier0.embed', 0, 'cache_hit', {
                layer: 'lru',
                needsHyde,
              });
            }
          } else {
            const dbHit = await params.cache.getHydeEntry(
              cacheKey,
              config.hydeCacheTtlMs,
            );
            if (
              dbHit &&
              dbHit.hydeText === NON_FOOD_HYDE_SENTINEL &&
              !params.literal &&
              !hasSelectedDishes
            ) {
              recordSpan(needsHyde ? 'tier0.hyde' : 'tier0.embed', 0, 'cache_hit', {
                layer: 'sqlite',
                needsHyde,
              });
              this.setInLru(cacheKey, {
                hydeText: NON_FOOD_HYDE_SENTINEL,
                canonicalTitle: null,
                modelId: dbHit.modelId,
                queryVector: null,
                isNonFood: true,
                createdAt: dbHit.createdAt,
              });
              return { ...emptyResult(), isNonFood: true, hydeCacheHit: true };
            }
            if (dbHit && dbHit.queryVector) {
              hydeText = needsHyde ? (dbHit.hydeText.trim() || null) : null;
              canonicalTitle = dbHit.canonicalTitle;
              queryVector = dbHit.queryVector;
              hydeCacheHit = true;
              recordSpan(needsHyde ? 'tier0.hyde' : 'tier0.embed', 0, 'cache_hit', {
                layer: 'sqlite',
                needsHyde,
              });
              this.setInLru(cacheKey, {
                hydeText: hydeText ?? '',
                canonicalTitle: dbHit.canonicalTitle,
                modelId: dbHit.modelId,
                queryVector: dbHit.queryVector,
                createdAt: dbHit.createdAt,
              });
            }
          }
        }

        if (!queryVector && !params.skipLlm && !params.signal?.aborted) {
          let textToEmbed = embedQueryText;
          let hydeFlaggedNonFood = false;
          if (needsHyde) {
            const hydeStart = performance.now();
            const hydeWallStart = Date.now();
            const hydeRes = await this.hydeFn(embedQueryText, params.signal);
            const generatedHydeText = hydeRes?.hydeText?.trim() || null;
            recordSpan(
              'tier0.hyde',
              performance.now() - hydeStart,
              params.signal?.aborted
                ? 'aborted'
                : hydeRes?.isNonFood || generatedHydeText
                  ? 'ok'
                  : 'error',
              { layer: 'bedrock', isVibe },
              hydeWallStart,
            );
            if (hydeRes?.isNonFood) {
              if (!params.literal && !hasSelectedDishes) {
                this.setInLru(cacheKey, {
                  hydeText: NON_FOOD_HYDE_SENTINEL,
                  canonicalTitle: null,
                  modelId: hydeRes.modelId,
                  queryVector: null,
                  isNonFood: true,
                  createdAt: Date.now(),
                });
                await params.cache.setHydeEntry(cacheKey, {
                  hydeText: NON_FOOD_HYDE_SENTINEL,
                  canonicalTitle: null,
                  modelId: hydeRes.modelId,
                  queryVector: null,
                });
                return { ...emptyResult(), isNonFood: true, usedBedrock: true };
              }
              hydeFlaggedNonFood = true;
            }
            if (generatedHydeText) {
              hydeText = generatedHydeText;
              canonicalTitle = hydeRes?.canonicalTitle ?? null;
              textToEmbed = `${embedQueryText}. ${generatedHydeText}`;
              usedBedrock = true;
            }
          }

          if (!params.signal?.aborted) {
            const embedStart = performance.now();
            const embedWallStart = Date.now();
            const emb = await this.embedQueryFn(textToEmbed, params.signal);
            recordSpan(
              'tier0.embed',
              performance.now() - embedStart,
              params.signal?.aborted
                ? 'aborted'
                : emb && emb.vector.length > 0
                  ? 'ok'
                  : 'error',
              { textLen: textToEmbed.length },
              embedWallStart,
            );
            if (emb && emb.vector.length > 0) {
              queryVector = emb.vector;
              usedBedrock = true;
              if (!hydeFlaggedNonFood) {
                const storedText = needsHyde && hydeText ? hydeText : '';
                this.setInLru(cacheKey, {
                  hydeText: storedText,
                  canonicalTitle,
                  modelId: this.cohereModelId,
                  queryVector,
                  createdAt: Date.now(),
                });
                await params.cache.setHydeEntry(cacheKey, {
                  hydeText: storedText,
                  canonicalTitle,
                  modelId: this.cohereModelId,
                  queryVector,
                });
              }
            }
          }
        }
      }

      // 3. Pure-Node Int8Array cosine scan over geo-filtered dish_embeddings per intersecting shard
      usedVector = Boolean(queryVector && queryVector.length > 0);
      if (usedVector && queryVector && !params.signal?.aborted) {
        const vecStart = performance.now();
        const vecWallStart = Date.now();
        const qNorm = computeL2NormInt8(queryVector);
        if (qNorm > 0) {
          const CHUNK_SIZE = 500;
          let minTopScore = 0.05;
          const concentricVectorPools: Array<{
            maxMiles: number;
            cap: number;
            minScore: number;
            items: typeof vectorRanked;
          }> = [
            { maxMiles: NEAR_CORE_RADIUS_MILES, cap: Math.min(50, poolSize) },
            { maxMiles: INNER_CORE_RADIUS_MILES, cap: Math.min(50, poolSize) },
            { maxMiles: MID_RING_RADIUS_MILES, cap: Math.min(100, poolSize) },
            { maxMiles: WIDE_MID_RADIUS_MILES, cap: Math.min(150, poolSize) },
          ]
            .filter((ring) => safeRadius > ring.maxMiles)
            .map((ring) => ({
              ...ring,
              minScore: 0.05,
              items: [],
            }));

          for (const { handle } of pinned) {
            if (params.signal?.aborted) break;
            if (!handle.hasEmbeddingsTable || handle.status.embeddedDishCount <= 0) {
              continue;
            }

            const candidateRests = handle.db
              .prepare(
                `SELECT id, lat, lng
                 FROM restaurants
                 WHERE lat IS NOT NULL AND lng IS NOT NULL
                   AND lat BETWEEN ? AND ?
                   AND lng BETWEEN ? AND ?
                   AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = restaurants.id AND +d.is_addon = 0)`,
              )
              .all(
                searchBox.low.latitude,
                searchBox.high.latitude,
                searchBox.low.longitude,
                searchBox.high.longitude,
              ) as Array<{ id: number; lat: number; lng: number }>;

            const inCircleRests: Array<{ id: number; distMiles: number }> = [];
            for (const r of candidateRests) {
              const distMiles = haversineMiles(
                params.lat,
                params.lng,
                r.lat,
                r.lng,
              );
              if (distMiles <= safeRadius) {
                inCircleRests.push({ id: r.id, distMiles });
              }
            }

            // Cap dense metros (e.g. LA / Midtown Manhattan) to nearest N restaurants
            if (inCircleRests.length > this.maxVectorScanRestaurants) {
              inCircleRests.sort((a, b) => a.distMiles - b.distMiles);
              inCircleRests.length = this.maxVectorScanRestaurants;
            }

            const distByRestId = new Map<number, number>();
            const inCircleIds: number[] = [];
            for (const item of inCircleRests) {
              distByRestId.set(item.id, item.distMiles);
              inCircleIds.push(item.id);
            }

            for (let offset = 0; offset < inCircleIds.length; offset += CHUNK_SIZE) {
              if (params.signal?.aborted) break;
              const chunk = inCircleIds.slice(offset, offset + CHUNK_SIZE);
              const stmt = handle.db.prepare(
                `SELECT de.dish_id, d.restaurant_id, de.vector_i8, de.l2_norm
                 FROM dishes d
                 JOIN dish_embeddings de ON de.dish_id = d.id
                 WHERE d.restaurant_id IN (${chunk.map(() => '?').join(',')})
                   AND +d.is_addon = 0`,
              );

              for (const rawRow of stmt.iterate(...chunk)) {
                const row = rawRow as unknown as {
                  dish_id: number;
                  restaurant_id: number;
                  vector_i8: Uint8Array;
                  l2_norm: number;
                };
                const docVec = new Int8Array(
                  row.vector_i8.buffer,
                  row.vector_i8.byteOffset,
                  row.vector_i8.byteLength,
                );
                const sim = cosineSimilarityInt8(
                  queryVector,
                  qNorm,
                  docVec,
                  row.l2_norm,
                );
                if (sim <= 0.05) continue;
                const distMiles =
                  distByRestId.get(row.restaurant_id) ?? safeRadius;
                const dishKey = `${handle.shardId}:${row.dish_id}`;

                if (vectorRanked.length < poolSize || sim >= minTopScore) {
                  vectorRanked.push({
                    dishKey,
                    shardId: handle.shardId,
                    dishId: row.dish_id,
                    score: sim,
                    distMiles,
                  });
                  if (vectorRanked.length >= poolSize * 4) {
                    vectorRanked.sort((a, b) => b.score - a.score);
                    vectorRanked.length = poolSize;
                    minTopScore = Math.max(0.05, vectorRanked[poolSize - 1].score);
                  }
                }

                for (const ringPool of concentricVectorPools) {
                  if (
                    distMiles <= ringPool.maxMiles &&
                    (ringPool.items.length < ringPool.cap ||
                      sim >= ringPool.minScore)
                  ) {
                    ringPool.items.push({
                      dishKey,
                      shardId: handle.shardId,
                      dishId: row.dish_id,
                      score: sim,
                      distMiles,
                    });
                    if (ringPool.items.length >= ringPool.cap * 4) {
                      ringPool.items.sort((a, b) => b.score - a.score);
                      ringPool.items.length = ringPool.cap;
                      ringPool.minScore = Math.max(
                        0.05,
                        ringPool.items[ringPool.cap - 1].score,
                      );
                    }
                  }
                }
              }

              // Yield between chunks so /api/health and concurrent SSE streams never stall
              if (offset + CHUNK_SIZE < inCircleIds.length) {
                await yieldToEventLoop();
              }
            }
          }

          vectorRanked.sort((a, b) => b.score - a.score);
          if (vectorRanked.length > poolSize) {
            vectorRanked.length = poolSize;
          }

          if (concentricVectorPools.length > 0) {
            const seenVecKeys = new Set(vectorRanked.map((v) => v.dishKey));
            let addedFromRings = false;
            for (const ringPool of concentricVectorPools) {
              if (ringPool.items.length === 0) continue;
              ringPool.items.sort((a, b) => b.score - a.score);
              if (ringPool.items.length > ringPool.cap) {
                ringPool.items.length = ringPool.cap;
              }
              for (const item of ringPool.items) {
                if (!seenVecKeys.has(item.dishKey)) {
                  seenVecKeys.add(item.dishKey);
                  vectorRanked.push(item);
                  addedFromRings = true;
                }
              }
            }
            if (addedFromRings) {
              vectorRanked.sort((a, b) => b.score - a.score);
            }
          }

          // Hydrate any vector-only dish rows grouped by shardId
          const missingByShard = new Map<string, number[]>();
          for (const v of vectorRanked) {
            if (!hydrated.has(v.dishKey)) {
              const list = missingByShard.get(v.shardId) ?? [];
              list.push(v.dishId);
              missingByShard.set(v.shardId, list);
            }
          }

          for (const { handle } of pinned) {
            const missingIds = missingByShard.get(handle.shardId);
            if (!missingIds || missingIds.length === 0) continue;
            const externalIdCol = handle.hasExternalId
              ? 'r.external_id'
              : 'NULL AS external_id';
            const rows = handle.db
              .prepare(
                `SELECT
                   d.id AS dish_id, d.restaurant_id, ${externalIdCol}, r.name AS restaurant_name,
                   r.address, r.city, r.postal_code, r.lat, r.lng, r.phone,
                   r.website_url, r.source_type, d.raw_name, d.canonical_name,
                   d.native_name, d.category, d.description, d.price_raw,
                   d.price_min_cents, d.source_url, 0 AS rank
                 FROM dishes d
                 JOIN restaurants r ON r.id = d.restaurant_id
                 WHERE d.id IN (${missingIds.map(() => '?').join(',')})`,
              )
              .all(...missingIds) as unknown as RawJoinedDishRow[];

            for (const row of rows) {
              if (row.lat === null || row.lng === null) continue;
              const distMiles = haversineMiles(
                params.lat,
                params.lng,
                row.lat,
                row.lng,
              );
              hydrated.set(`${handle.shardId}:${row.dish_id}`, {
                shardId: handle.shardId,
                row,
                distMiles,
              });
            }
          }
        }
        recordSpan(
          'tier0.vector_scan',
          performance.now() - vecStart,
          'ok',
          { hits: vectorRanked.length, radiusMiles: safeRadius },
          vecWallStart,
        );
      }
    } finally {
      for (const { slot, handle } of pinned) {
        this.releaseHandle(slot, handle);
      }
    }

    // 4. Stage A Reciprocal Rank Fusion (k = 60) -> dedupe top-40 unique dish signatures
    // Merge FTS hits across intersecting shards by exact-match tier + BM25 rank BEFORE
    // computing RRF so a lone weak border-shard hit never receives rank #1 (1/61) over
    // stronger primary-shard matches.
    const unifiedFtsByDish = new Map<string, number>();
    for (const shardFts of perShardFtsRanked) {
      for (const [dishKey, bm25Rank] of shardFts) {
        const prev = unifiedFtsByDish.get(dishKey);
        if (prev === undefined || bm25Rank < prev) {
          unifiedFtsByDish.set(dishKey, bm25Rank);
        }
      }
    }
    const sortedUnifiedFts = Array.from(unifiedFtsByDish.entries()).sort((a, b) => {
      const aExact = exactMatchDishKeys.has(a[0]) ? 0 : 1;
      const bExact = exactMatchDishKeys.has(b[0]) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return a[1] - b[1];
    });
    const unifiedFtsRanked = sortedUnifiedFts.slice(0, poolSize);
    if (safeRadius > NEAR_CORE_RADIUS_MILES && sortedUnifiedFts.length > poolSize) {
      const includedFts = new Set(unifiedFtsRanked.map(([k]) => k));
      const appendUnifiedRingReserve = (maxRingMiles: number, reserveCap: number) => {
        let added = 0;
        for (const entry of sortedUnifiedFts) {
          if (added >= reserveCap) break;
          const h = hydrated.get(entry[0]);
          if (!h || h.distMiles > maxRingMiles) continue;
          added += 1;
          if (!includedFts.has(entry[0])) {
            includedFts.add(entry[0]);
            unifiedFtsRanked.push(entry);
          }
        }
      };
      appendUnifiedRingReserve(NEAR_CORE_RADIUS_MILES, Math.min(50, poolSize));
      if (safeRadius > INNER_CORE_RADIUS_MILES) {
        appendUnifiedRingReserve(INNER_CORE_RADIUS_MILES, Math.min(50, poolSize));
      }
      if (safeRadius > MID_RING_RADIUS_MILES) {
        appendUnifiedRingReserve(MID_RING_RADIUS_MILES, Math.min(100, poolSize));
      }
      if (safeRadius > WIDE_MID_RADIUS_MILES) {
        appendUnifiedRingReserve(WIDE_MID_RADIUS_MILES, Math.min(150, poolSize));
      }
    }

    const rrfByDish = new Map<
      string,
      { rrf: number; vecScore: number | null }
    >();
    const exactMatchBonus = !isVibe ? 1 / (rrfK + 1) : 0;
    for (let i = 0; i < unifiedFtsRanked.length; i++) {
      const [dishKey] = unifiedFtsRanked[i];
      const bonus = exactMatchDishKeys.has(dishKey) ? exactMatchBonus : 0;
      rrfByDish.set(dishKey, {
        rrf: 1 / (rrfK + i + 1) + bonus,
        vecScore: null,
      });
    }
    for (let i = 0; i < vectorRanked.length; i++) {
      const v = vectorRanked[i];
      const contrib = 1 / (rrfK + i + 1);
      const existing = rrfByDish.get(v.dishKey);
      if (existing) {
        existing.rrf += contrib;
        existing.vecScore = v.score;
      } else {
        rrfByDish.set(v.dishKey, { rrf: contrib, vecScore: v.score });
      }
    }

    const rrfCandidates = Array.from(rrfByDish.entries())
      .map(([dishKey, scores]) => ({
        dishKey,
        isStrictAnd: exactMatchDishKeys.has(dishKey),
        rrf: scores.rrf,
        vecScore: scores.vecScore,
        entry: hydrated.get(dishKey),
      }))
      .filter(
        (
          item,
        ): item is {
          dishKey: string;
          isStrictAnd: boolean;
          rrf: number;
          vecScore: number | null;
          entry: HydratedDishEntry;
        } => Boolean(item.entry),
      )
      .sort((a, b) => {
        if (Math.abs(b.rrf - a.rrf) > 1e-9) return b.rrf - a.rrf;
        const vecDiff = (b.vecScore ?? -1) - (a.vecScore ?? -1);
        if (Math.abs(vecDiff) > 1e-9) return vecDiff;
        return a.entry.distMiles - b.entry.distMiles;
      });

    // Deduplicate Stage A candidates by normalized content signature hash with
    // radius-scaled budget and concentric ring stratification (<= 5 mi, <= 10 mi, full)
    // so distant false positives at 15–25 mi never crowd out nearby high-confidence matches.
    const candidatesWithSig = rrfCandidates.map((item) => {
      const { row } = item.entry;
      return {
        ...item,
        signatureHash: computeDishSignatureHash({
          rawName: row.raw_name,
          canonicalName: row.canonical_name,
          category: row.category,
          description: row.description,
        }),
      };
    });

    const signatureCandidates = new Map<string, StageBCandidateInput>();
    const admitSignature = (
      item: (typeof candidatesWithSig)[number],
      maxSigs: number,
    ): boolean => {
      if (signatureCandidates.has(item.signatureHash)) return true;
      if (signatureCandidates.size >= maxSigs) return false;
      const { row } = item.entry;
      signatureCandidates.set(item.signatureHash, {
        id: String(signatureCandidates.size + 1),
        signatureHash: item.signatureHash,
        rawName: row.raw_name,
        canonicalName: row.canonical_name,
        nativeName: row.native_name,
        category: row.category,
        description: row.description,
      });
      return true;
    };

    const admitRingSignatures = (maxRingMiles: number, quota: number) => {
      const ringCandidates = candidatesWithSig
        .filter((item) => item.entry.distMiles <= maxRingMiles)
        .sort((a, b) => {
          if (a.isStrictAnd !== b.isStrictAnd) return a.isStrictAnd ? -1 : 1;
          if (Math.abs(b.rrf - a.rrf) > 1e-9) return b.rrf - a.rrf;
          const vecDiff = (b.vecScore ?? -1) - (a.vecScore ?? -1);
          if (Math.abs(vecDiff) > 1e-9) return vecDiff;
          return a.entry.distMiles - b.entry.distMiles;
        });
      for (const item of ringCandidates) {
        if (signatureCandidates.size >= quota) break;
        admitSignature(item, quota);
      }
    };

    if (safeRadius > NEAR_CORE_RADIUS_MILES) {
      admitRingSignatures(NEAR_CORE_RADIUS_MILES, budgets.nearCoreSignatureQuota);
    }
    if (safeRadius > INNER_CORE_RADIUS_MILES) {
      admitRingSignatures(INNER_CORE_RADIUS_MILES, budgets.innerCoreSignatureQuota);
    }
    if (safeRadius > MID_RING_RADIUS_MILES) {
      admitRingSignatures(MID_RING_RADIUS_MILES, budgets.midRingSignatureQuota);
    }
    if (safeRadius > WIDE_MID_RADIUS_MILES) {
      admitRingSignatures(WIDE_MID_RADIUS_MILES, budgets.wideMidSignatureQuota);
    }

    for (const item of candidatesWithSig) {
      if (signatureCandidates.size >= budgets.stageBMaxSignatures) break;
      admitSignature(item, budgets.stageBMaxSignatures);
    }

    const stageARows: Array<{
      dishKey: string;
      isStrictAnd: boolean;
      rrf: number;
      vecScore: number | null;
      signatureHash: string;
      entry: HydratedDishEntry;
    }> = [];
    const includedStageADishKeys = new Set<string>();

    const admitRingStageARows = (maxRingMiles: number, cumulativeCap: number) => {
      const cap = Math.min(maxStageARows, cumulativeCap);
      for (const item of candidatesWithSig) {
        if (stageARows.length >= cap) break;
        if (includedStageADishKeys.has(item.dishKey)) continue;
        if (item.entry.distMiles > maxRingMiles) continue;
        if (!signatureCandidates.has(item.signatureHash)) continue;
        includedStageADishKeys.add(item.dishKey);
        stageARows.push(item);
      }
    };

    if (safeRadius > NEAR_CORE_RADIUS_MILES) {
      admitRingStageARows(NEAR_CORE_RADIUS_MILES, 120);
    }
    if (safeRadius > INNER_CORE_RADIUS_MILES) {
      admitRingStageARows(INNER_CORE_RADIUS_MILES, 120);
    }
    if (safeRadius > MID_RING_RADIUS_MILES) {
      admitRingStageARows(MID_RING_RADIUS_MILES, 200);
    }
    if (safeRadius > WIDE_MID_RADIUS_MILES) {
      admitRingStageARows(WIDE_MID_RADIUS_MILES, 280);
    }

    for (const item of candidatesWithSig) {
      if (stageARows.length >= maxStageARows) break;
      if (includedStageADishKeys.has(item.dishKey)) continue;
      if (!signatureCandidates.has(item.signatureHash)) continue;
      includedStageADishKeys.add(item.dishKey);
      stageARows.push(item);
    }

    // 5. Stage B Listwise LLM Classifier (ONE unified pass across all shards, FAIL-CLOSED)
    const stageBMode: StageBMode = isVibe ? 'vibe' : 'dish';
    const stageBRawQuery = hasSelectedDishes
      ? params.dishes!.join(' or ')
      : cleanedQuery;
    const stageBBaseQuery = hasSelectedDishes
      ? ftsQueries.join(' or ')
      : isVibe
        ? hoursStrippedQuery
        : extracted.baseQuery;
    const stageBModifiers = hasSelectedDishes
      ? Array.from(
          new Set(
            params.dishes!.flatMap((d) => extractModifiersFromQuery(d).modifiers),
          ),
        )
      : isVibe
        ? extracted.openLateRequested
          ? ['open late']
          : []
        : extracted.modifiers;
    const stageBQueryKey = hasSelectedDishes
      ? normalizeText(
          [...params.dishes!]
            .map((d) => normalizeText(stripHoursModifiers(d).strippedQuery))
            .sort()
            .join(' | '),
        )
      : normalizeText(hoursStrippedQuery);

    const verdictBySig = new Map<string, StageBVerdict>();
    let stageBCacheHits = 0;
    let stageBUsed = false;
    let stageBOmissions = 0;
    let stageBFailedClosed = false;

    const allSigHashes = Array.from(signatureCandidates.keys());
    if (allSigHashes.length > 0 && stageBQueryKey) {
      const stageBStart = performance.now();
      const stageBWallStart = Date.now();
      const missingAfterLru: string[] = [];

      if (!params.refresh) {
        for (const sigHash of allSigHashes) {
          const lruKey = `${stageBMode}::${stageBQueryKey}::${sigHash}`;
          const hit = this.getStageBFromLru(lruKey);
          if (hit) {
            verdictBySig.set(sigHash, hit);
            stageBCacheHits += 1;
            recordCacheLookup('stage_b_verdicts', true);
          } else {
            missingAfterLru.push(sigHash);
          }
        }

        if (missingAfterLru.length > 0) {
          const dbHits = await params.cache.getStageBVerdicts(
            stageBQueryKey,
            stageBMode,
            missingAfterLru,
            STAGE_B_CACHE_TTL_MS,
          );
          for (const [sigHash, cached] of dbHits.entries()) {
            verdictBySig.set(sigHash, cached.verdict);
            stageBCacheHits += 1;
            const lruKey = `${stageBMode}::${stageBQueryKey}::${sigHash}`;
            this.setStageBInLru(lruKey, {
              verdict: cached.verdict,
              createdAt: cached.createdAt,
            });
          }
        }
      }

      const uncachedCandidates: StageBCandidateInput[] = [];
      for (const [sigHash, cand] of signatureCandidates.entries()) {
        if (!verdictBySig.has(sigHash)) {
          uncachedCandidates.push({
            ...cand,
            id: String(uncachedCandidates.length + 1),
          });
        }
      }

      if (uncachedCandidates.length === 0) {
        stageBUsed = true;
        recordSpan(
          'tier0.stage_b',
          performance.now() - stageBStart,
          'cache_hit',
          { candidates: allSigHashes.length, cacheHits: stageBCacheHits },
          stageBWallStart,
        );
      } else if (!params.skipLlm && !params.signal?.aborted) {
        let stageBRes: StageBClassifyResult | null = null;
        try {
          stageBRes = await this.stageBClassifyFn({
            rawQuery: stageBRawQuery,
            baseQuery: stageBBaseQuery,
            modifiers: stageBModifiers,
            mode: stageBMode,
            candidates: uncachedCandidates,
            signal: params.signal,
          });
        } catch (err) {
          if (!params.signal?.aborted) {
            console.warn(
              '[local-menu-index] Stage B classifier threw; failing closed:',
              err instanceof Error ? err.message : String(err),
            );
          }
          stageBRes = null;
        }

        if (stageBRes && stageBRes.verdicts.size > 0) {
          usedBedrock = true;
          stageBUsed = true;
          const nowMs = Date.now();
          let appliedCount = 0;
          const toPersist: Array<{
            dishSignatureHash: string;
            verdict: StageBVerdict;
            modelId: string;
          }> = [];
          for (const [sigHash, verdict] of stageBRes.verdicts.entries()) {
            if (!signatureCandidates.has(sigHash)) continue;
            verdictBySig.set(sigHash, verdict);
            appliedCount += 1;
            const lruKey = `${stageBMode}::${stageBQueryKey}::${sigHash}`;
            this.setStageBInLru(lruKey, { verdict, createdAt: nowMs });
            toPersist.push({
              dishSignatureHash: sigHash,
              verdict,
              modelId: stageBRes.modelId,
            });
          }
          if (appliedCount < uncachedCandidates.length) {
            stageBOmissions = uncachedCandidates.length - appliedCount;
            console.warn(
              `[local-menu-index] Stage B omitted ${stageBOmissions}/${uncachedCandidates.length} candidates; applying strict-AND rescue`,
            );
          }
          if (toPersist.length > 0) {
            await params.cache.setStageBVerdicts(
              stageBQueryKey,
              stageBMode,
              toPersist,
            );
          }
          recordSpan(
            'tier0.stage_b',
            performance.now() - stageBStart,
            'ok',
            {
              candidates: allSigHashes.length,
              uncached: uncachedCandidates.length,
              omitted: stageBOmissions,
              modelId: stageBRes.modelId,
            },
            stageBWallStart,
          );
        } else {
          stageBUsed = false;
          stageBFailedClosed = !params.signal?.aborted;
          recordSpan(
            'tier0.stage_b',
            performance.now() - stageBStart,
            params.signal?.aborted ? 'aborted' : 'error',
            {
              candidates: allSigHashes.length,
              uncached: uncachedCandidates.length,
              failedClosed: stageBFailedClosed,
            },
            stageBWallStart,
          );
        }
      } else {
        // skipLlm: true or aborted with uncached candidates -> fail closed
        stageBUsed = false;
        stageBFailedClosed = !params.signal?.aborted;
      }

      let exactVerdicts = 0;
      let similarVerdicts = 0;
      let rejectVerdicts = 0;
      for (const v of verdictBySig.values()) {
        if (v === 'exact') exactVerdicts += 1;
        else if (v === 'similar') similarVerdicts += 1;
        else rejectVerdicts += 1;
      }
      recordStageBMetrics({
        candidates: allSigHashes.length,
        cacheHits: stageBCacheHits,
        exact: exactVerdicts,
        similar: similarVerdicts,
        reject: rejectVerdicts,
        omitted: stageBOmissions,
        failedClosed: stageBFailedClosed,
      });
    }

    recordTier0Signals({
      hydeUsed: needsHyde && Boolean(hydeText),
      hydeCacheHit: needsHyde && hydeCacheHit,
      vectorUsed: usedVector,
      localIndexMs: performance.now() - start,
    });

    // Resolve final per-dish verdict (FAIL-CLOSED: never stamp unchecked vector/OR noise,
    // while rescuing unjudged Pass 1A/1B strict-AND matches on full or partial Stage B misses)
    type ClassifiedDishRow = (typeof stageARows)[number] & {
      verdict: 'exact' | 'similar';
    };
    const classifiedDishes: ClassifiedDishRow[] = [];
    for (const item of stageARows) {
      const known = verdictBySig.get(item.signatureHash);
      const verdict: StageBVerdict = known
        ? known
        : !isVibe && item.isStrictAnd
          ? 'exact'
          : 'reject';
      if (verdict === 'exact' || verdict === 'similar') {
        classifiedDishes.push({ ...item, verdict });
      }
    }

    // 6. Per-restaurant grouping keyed by composite `${shardId}:${restaurant_id}`
    interface RestaurantBucket {
      shardId: string;
      baseRow: RawJoinedDishRow;
      distMiles: number;
      exactItems: ClassifiedDishRow[];
      similarItems: ClassifiedDishRow[];
    }
    const buckets = new Map<string, RestaurantBucket>();

    for (const item of classifiedDishes) {
      const { shardId, row, distMiles } = item.entry;
      if (row.lat === null || row.lng === null) continue;
      const restKey = formatPlaceLinkKey(shardId, row.restaurant_id);
      let bucket = buckets.get(restKey);
      if (!bucket) {
        bucket = {
          shardId,
          baseRow: row,
          distMiles,
          exactItems: [],
          similarItems: [],
        };
        buckets.set(restKey, bucket);
      }
      if (item.verdict === 'exact') {
        bucket.exactItems.push(item);
      } else {
        bucket.similarItems.push(item);
      }
    }

    const restaurantPool: LocalMatchedRestaurant[] = [];
    for (const bucket of buckets.values()) {
      const hasExact = bucket.exactItems.length > 0;
      const winningItems = hasExact ? bucket.exactItems : bucket.similarItems;
      if (winningItems.length === 0) continue;

      const matchTier: 'confirmed_menu' | 'similar_dish' = hasExact
        ? 'confirmed_menu'
        : 'similar_dish';
      const seenDishKeys = new Set<string>();
      const matchedDishes: MatchedMenuDish[] = [];
      const clusterLabels = new Map<string, string>();
      let bestRrfScore = -Infinity;
      let bestVectorScore: number | null = null;

      for (const item of winningItems) {
        if (item.rrf > bestRrfScore) bestRrfScore = item.rrf;
        if (
          item.vecScore !== null &&
          (bestVectorScore === null || item.vecScore > bestVectorScore)
        ) {
          bestVectorScore = item.vecScore;
        }
        const { row } = item.entry;
        const { clusterKey, displayLabel } = buildDishCluster(row);
        const dishKeys = Array.from(
          new Set(
            [
              canonicalKey(row.raw_name),
              canonicalKey(row.canonical_name),
              row.native_name ? canonicalKey(row.native_name) : '',
            ].filter(Boolean),
          ),
        );
        const isDuplicate = dishKeys.some((k) => seenDishKeys.has(k));
        if (matchedDishes.length < 3 && !isDuplicate) {
          for (const k of dishKeys) seenDishKeys.add(k);
          matchedDishes.push({
            dishId: row.dish_id,
            name: row.raw_name,
            canonicalName: row.canonical_name,
            nativeName: row.native_name,
            price: row.price_raw,
            description: row.description,
            sourceUrl: row.source_url,
            clusterKey,
          });
          if (!clusterLabels.has(clusterKey)) {
            clusterLabels.set(clusterKey, displayLabel);
          }
        }
      }

      if (matchedDishes.length === 0) continue;
      const { shardId, baseRow, distMiles } = bucket;
      const restaurantKey = formatPlaceLinkKey(shardId, baseRow.restaurant_id);
      restaurantPool.push({
        shardId,
        restaurantKey,
        externalId: baseRow.external_id ?? null,
        restaurantId: baseRow.restaurant_id,
        placeId: `local:${shardId}:${baseRow.restaurant_id}`,
        matchTier,
        name: baseRow.restaurant_name,
        address: baseRow.address,
        city: formatCityTitle(baseRow.city),
        postalCode: baseRow.postal_code,
        lat: baseRow.lat!,
        lng: baseRow.lng!,
        phone: baseRow.phone,
        websiteUrl: baseRow.website_url,
        sourceType: baseRow.source_type,
        distanceMiles: distMiles,
        bestRrfScore,
        bestVectorScore,
        matchedDishes,
        clusterLabels,
      });
    }

    // Order `confirmed_menu` restaurants strictly ahead of `similar_dish` restaurants
    restaurantPool.sort((a, b) => {
      if (a.matchTier !== b.matchTier) {
        return a.matchTier === 'confirmed_menu' ? -1 : 1;
      }
      const scoreA =
        a.bestRrfScore + Math.min(2, a.matchedDishes.length - 1) * 0.002;
      const scoreB =
        b.bestRrfScore + Math.min(2, b.matchedDishes.length - 1) * 0.002;
      if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
      return a.distanceMiles - b.distanceMiles;
    });

    // Deduplicate cross-shard border duplicates (when >= 2 shards were queried)
    const dedupedPool: LocalMatchedRestaurant[] =
      pinned.length >= 2
        ? deduplicateCrossShardRestaurants(restaurantPool)
        : restaurantPool;

    const rankedRestaurants = dedupedPool.slice(0, maxRestaurants);

    // On wide radii (> 5 mi), preserve nearby confirmed_menu matches that fell past
    // maxRestaurants so widening never evicts inner-core confirmed restaurants.
    if (
      safeRadius > INNER_CORE_RADIUS_MILES &&
      dedupedPool.length > maxRestaurants
    ) {
      const innerConfirmedQuota = Math.ceil(maxRestaurants / 2);
      const overflowInnerConfirmed = dedupedPool
        .slice(maxRestaurants)
        .filter(
          (r) =>
            r.matchTier === 'confirmed_menu' &&
            r.distanceMiles <= INNER_CORE_RADIUS_MILES,
        );
      if (overflowInnerConfirmed.length > 0) {
        let currentInnerConfirmed = rankedRestaurants.filter(
          (r) =>
            r.matchTier === 'confirmed_menu' &&
            r.distanceMiles <= INNER_CORE_RADIUS_MILES,
        ).length;
        for (const innerRest of overflowInnerConfirmed) {
          if (currentInnerConfirmed >= innerConfirmedQuota) break;
          // Prefer displacing a tail outer similar_dish first, else tail outer confirmed_menu
          let replaceIdx = -1;
          for (let i = rankedRestaurants.length - 1; i >= 0; i--) {
            const candidate = rankedRestaurants[i];
            if (
              candidate.distanceMiles > INNER_CORE_RADIUS_MILES &&
              candidate.matchTier !== 'confirmed_menu'
            ) {
              replaceIdx = i;
              break;
            }
          }
          if (replaceIdx === -1) {
            for (let i = rankedRestaurants.length - 1; i >= 0; i--) {
              if (rankedRestaurants[i].distanceMiles > INNER_CORE_RADIUS_MILES) {
                replaceIdx = i;
                break;
              }
            }
          }
          if (replaceIdx === -1) break;
          rankedRestaurants[replaceIdx] = innerRest;
          currentInnerConfirmed += 1;
        }
        rankedRestaurants.sort((a, b) => {
          if (a.matchTier !== b.matchTier) {
            return a.matchTier === 'confirmed_menu' ? -1 : 1;
          }
          const scoreA =
            a.bestRrfScore + Math.min(2, a.matchedDishes.length - 1) * 0.002;
          const scoreB =
            b.bestRrfScore + Math.min(2, b.matchedDishes.length - 1) * 0.002;
          if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
          return a.distanceMiles - b.distanceMiles;
        });
      }
    }

    const confirmedRestaurantCount = rankedRestaurants.filter(
      (r) => r.matchTier === 'confirmed_menu',
    ).length;
    const similarRestaurantCount = rankedRestaurants.filter(
      (r) => r.matchTier === 'similar_dish',
    ).length;

    const chips = buildGroundedDishChips(rankedRestaurants);

    const contributingShardIds = Array.from(
      new Set(
        rankedRestaurants
          .map((r) => r.shardId)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    let indexLabel = 'Local Menu Index';
    if (contributingShardIds.length === 1) {
      indexLabel =
        this.shards.get(contributingShardIds[0])?.config.label ??
        inferShardLabel(contributingShardIds[0]);
    } else if (contributingShardIds.length === 0 && pinned.length === 1) {
      indexLabel = pinned[0].handle.label;
    }

    return {
      restaurants: rankedRestaurants,
      chips,
      canonicalTitle,
      indexLabel,
      isVibeQuery: isVibe,
      hydeText,
      hydeCacheHit,
      usedVector,
      usedBedrock,
      totalDishesMatched: classifiedDishes.length,
      confirmedRestaurantCount,
      similarRestaurantCount,
      stageBCacheHits,
      stageBUsed,
      stageBOmissions,
      elapsedMs: Math.round((performance.now() - start) * 100) / 100,
    };
  }

  public close(): void {
    for (const slot of this.shards.values()) {
      const prev = slot.active;
      slot.active = null;
      this.retireHandle(slot, prev);
      for (const retired of Array.from(slot.retiredHandles)) {
        if (retired.inFlight === 0) {
          slot.retiredHandles.delete(retired);
          try {
            retired.db.close();
          } catch {
            // ignore
          }
        }
      }
    }
    this.recomputeStatusAndCacheBudget();
  }
}

/**
 * Deduplicates physical border restaurants returned by two adjacent regional shards.
 * Input must already be sorted by tier + RRF score descending so the stronger match wins.
 */
function deduplicateCrossShardRestaurants(
  sorted: LocalMatchedRestaurant[],
): LocalMatchedRestaurant[] {
  const kept: LocalMatchedRestaurant[] = [];

  for (const candidate of sorted) {
    const match = kept.find((existing) => {
      if (existing.shardId === candidate.shardId) return false;
      if (
        existing.externalId &&
        candidate.externalId &&
        existing.externalId.trim().length > 0 &&
        existing.externalId.trim() === candidate.externalId.trim()
      ) {
        return true;
      }
      const dist = haversineMiles(
        existing.lat,
        existing.lng,
        candidate.lat,
        candidate.lng,
      );
      if (dist <= 0.05 && nameTokenOverlap(existing.name, candidate.name) >= 0.7) {
        return true;
      }
      return false;
    });

    if (!match) {
      kept.push(candidate);
      continue;
    }

    // Merge unique dishes (up to 3) from same tier into the winning entry
    if (
      match.matchTier === candidate.matchTier &&
      match.matchedDishes.length < 3
    ) {
      const existingDishKeys = new Set(
        match.matchedDishes.map((d) => canonicalKey(d.canonicalName || d.name)),
      );
      for (const d of candidate.matchedDishes) {
        if (match.matchedDishes.length >= 3) break;
        const k = canonicalKey(d.canonicalName || d.name);
        if (!existingDishKeys.has(k)) {
          existingDishKeys.add(k);
          match.matchedDishes.push(d);
          const lbl = candidate.clusterLabels.get(d.clusterKey);
          if (lbl && !match.clusterLabels.has(d.clusterKey)) {
            match.clusterLabels.set(d.clusterKey, lbl);
          }
        }
      }
    }
  }

  return kept;
}

function formatCityTitle(city: string): string {
  const cleaned = city.trim();
  if (!cleaned) return '';
  return cleaned
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

/**
 * Builds Choice C3 grounded dish filter chips from returned local restaurants.
 * Uses `confirmed_menu` restaurants ONLY (falling back to `similar_dish` ONLY when
 * `confirmed_menu` is empty). Every chip is guaranteed to match at least 1 returned restaurant.
 */
export function buildGroundedDishChips(
  restaurants: LocalMatchedRestaurant[],
  maxChips = 8,
): GroundedDishChip[] {
  if (restaurants.length === 0) return [];

  const confirmedOnly = restaurants.filter(
    (r) => r.matchTier === 'confirmed_menu',
  );
  const chipSource = confirmedOnly.length > 0 ? confirmedOnly : restaurants;

  const clusters = new Map<
    string,
    {
      labelVotes: Map<string, number>;
      placeIds: Set<string>;
      dishIds: Set<number>;
      bestRrf: number;
    }
  >();

  for (const r of chipSource) {
    for (const d of r.matchedDishes) {
      const key = d.clusterKey;
      const label = r.clusterLabels.get(key) || d.canonicalName || d.name;
      let cluster = clusters.get(key);
      if (!cluster) {
        cluster = {
          labelVotes: new Map<string, number>(),
          placeIds: new Set<string>(),
          dishIds: new Set<number>(),
          bestRrf: r.bestRrfScore,
        };
        clusters.set(key, cluster);
      }
      cluster.labelVotes.set(label, (cluster.labelVotes.get(label) ?? 0) + 1);
      cluster.placeIds.add(r.placeId);
      cluster.dishIds.add(d.dishId);
      if (r.bestRrfScore > cluster.bestRrf) {
        cluster.bestRrf = r.bestRrfScore;
      }
    }
  }

  const allChips: Array<GroundedDishChip & { bestRrf: number }> = [];
  for (const [id, c] of clusters.entries()) {
    let bestLabel = id;
    let bestVotes = -1;
    for (const [lbl, votes] of c.labelVotes.entries()) {
      if (votes > bestVotes || (votes === bestVotes && lbl.length < bestLabel.length)) {
        bestLabel = lbl;
        bestVotes = votes;
      }
    }
    allChips.push({
      id,
      label: bestLabel,
      restaurantCount: c.placeIds.size,
      dishIds: Array.from(c.dishIds),
      placeIds: Array.from(c.placeIds),
      bestRrf: c.bestRrf,
    });
  }

  allChips.sort((a, b) => {
    if (b.restaurantCount !== a.restaurantCount) {
      return b.restaurantCount - a.restaurantCount;
    }
    return b.bestRrf - a.bestRrf;
  });

  // Only show chips when there are at least 2 distinct dish clusters to filter between
  if (allChips.length < 2) return [];

  return allChips.slice(0, maxChips).map(({ bestRrf: _ignored, ...chip }) => chip);
}

let singletonLocalIndex: LocalMenuIndex | null = null;

export function getLocalMenuIndex(): LocalMenuIndex {
  if (!singletonLocalIndex) {
    singletonLocalIndex = new LocalMenuIndex();
  }
  return singletonLocalIndex;
}

export function isLocalIndexBedrockReady(): boolean {
  return isBedrockConfigured();
}
