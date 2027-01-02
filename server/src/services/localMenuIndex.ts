import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  areSamePhysicalVenue,
  cleanCardText,
  cleanDishTitleAndPrice,
  normalizeDishKey,
} from '../../../shared/cardFormat.js';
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
  isHoursOnlyModifier,
  type DishCacheStore,
  type StageBMode,
  type StageBVerdict,
} from '../db/cache.js';
import type { HydratableLocalRestaurant } from './localHydrationTypes.js';
import {
  countMatchingContentModifiers,
  detectVegetarianContext,
  evaluateDietaryMismatch,
  KOREAN_TOFU_HOUSE_REGEX,
  parseDietaryTags,
  queryImpliesAnimalProtein,
  queryRequestsVegetarianOrVegan,
  type DietaryAlignment,
  type DietaryMismatchEvaluation,
  type VegetarianContextInput,
  type VegetarianContextResult,
} from '../utils/dietaryContext.js';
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


const GENERIC_SINGLE_TOKEN_NAMES = new Set([
  'cafe',
  'pho',
  'grill',
  'bar',
  'kitchen',
  'bistro',
  'diner',
  'deli',
  'bakery',
  'pizza',
  'sushi',
  'tacos',
  'taco',
  'noodle',
  'noodles',
  'ramen',
  'thai',
  'chinese',
  'vietnamese',
  'mexican',
  'indian',
  'restaurant',
  'house',
  'express',
  'market',
  'shop',
  'lounge',
  'pub',
  'tea',
  'coffee',
  'bbq',
  'steakhouse',
  'seafood',
  'buffet',
  'eatery',
  'cantina',
  'taqueria',
  'pizzeria',
  'trattoria',
  'osteria',
]);

function jaccardNameOverlapForGeoMatch(a: string, b: string): number {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  if (!normA || !normB) return 0;
  const toSet = (s: string) =>
    new Set(s.split(' ').filter((t) => t.length >= 2));
  const sa = toSet(normA);
  const sb = toSet(normB);
  if (sa.size === 0 || sb.size === 0) return 0;
  // Guard 1-token generic names (e.g. "Cafe", "Pho", "Grill") against false-positive geo matches
  if (sa.size === 1 && GENERIC_SINGLE_TOKEN_NAMES.has(Array.from(sa)[0])) {
    return 0;
  }
  if (sb.size === 1 && GENERIC_SINGLE_TOKEN_NAMES.has(Array.from(sb)[0])) {
    return 0;
  }
  if (normA === normB) return 1;
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const union = sa.size + sb.size - inter;
  if (union === 0) return 0;
  return inter / union;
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
  nativeName?: string | null;
  category?: string | null;
  description?: string | null;
  dietaryTags?: string[] | string | null;
  isVegetarianDish?: boolean;
  isVegetarianRestaurant?: boolean;
}): string {
  const parts = [
    normalizeText(dish.rawName || ''),
    normalizeText(dish.canonicalName || ''),
    normalizeText(dish.category || ''),
    normalizeText(dish.description || ''),
  ];
  const normNative = normalizeText(dish.nativeName || '');
  if (normNative) {
    parts.push(`native:${normNative}`);
  }
  const tags = parseDietaryTags(dish.dietaryTags)
    .map((t) => normalizeText(t))
    .filter(Boolean)
    .sort();
  if (tags.length > 0) {
    parts.push(`tags:${tags.join(',')}`);
  }
  const isVegDish =
    dish.isVegetarianDish ??
    detectVegetarianContext({
      dishName: dish.rawName,
      canonicalName: dish.canonicalName,
      nativeName: dish.nativeName,
      category: dish.category,
      description: dish.description,
      dietaryTags: dish.dietaryTags,
    }).isVegetarianDish;
  if (isVegDish) {
    parts.push('veg_dish:1');
  }
  if (dish.isVegetarianRestaurant) {
    parts.push('veg_rest:1');
  }
  return crypto.createHash('sha256').update(parts.join(' | ')).digest('hex');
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
  return cleanCardText(raw)
    .replace(/^\s*(?:#\s*)?(?:[A-Za-z]?\d{1,3}[.)\-:]\s*)+/, '')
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
  isVegetarianRestaurant?: boolean;
}

export interface VectorRankedDish {
  dishKey: string;
  shardId: string;
  dishId: number;
  score: number;
  distMiles: number;
}

export interface LocalWideningScanState {
  scannedRestaurantKeys: Set<string>;
  scannedCountByShard: Map<string, number>;
  priorVectorRanked: VectorRankedDish[];
  vectorCacheKey: string | null;
  queryVector: Int8Array | Float32Array | null;
  hydeText: string | null;
  canonicalTitle: string | null;
  vectorScanCapped: boolean;
}

export function createLocalWideningScanState(): LocalWideningScanState {
  return {
    scannedRestaurantKeys: new Set(),
    scannedCountByShard: new Map(),
    priorVectorRanked: [],
    vectorCacheKey: null,
    queryVector: null,
    hydeText: null,
    canonicalTitle: null,
    vectorScanCapped: false,
  };
}

export interface LocalSearchOptions {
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
  scanState?: LocalWideningScanState;
  radiusBucketSteps?: number[];
  minMatchesForBucket?: number;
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
  effectiveRadiusMiles?: number;
  ftsShortCircuited?: boolean;
  vectorScanCapped?: boolean;
  scannedRestaurantKeys?: Set<string>;
  rawFtsMatchCount?: number;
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
export const STAGE_B_RUBRIC_VERSION = 'rubricv3';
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
  dietary_tags?: string | null;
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
  hasDietaryTags: boolean;
  hasCuisine: boolean;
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
      let hasCuisine = false;
      try {
        const restCols = db
          .prepare('PRAGMA table_info(restaurants)')
          .all() as Array<{ name: string }>;
        hasExternalId = restCols.some((c) => c.name === 'external_id');
        hasCuisine = restCols.some((c) => c.name === 'cuisine');
      } catch {
        hasExternalId = false;
        hasCuisine = false;
      }

      let hasDietaryTags = false;
      try {
        const dishCols = db
          .prepare('PRAGMA table_info(dishes)')
          .all() as Array<{ name: string }>;
        hasDietaryTags = dishCols.some((c) => c.name === 'dietary_tags');
      } catch {
        hasDietaryTags = false;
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
        hasDietaryTags,
        hasCuisine,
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
    const dietaryTagsCol = handle.hasDietaryTags
      ? 'd.dietary_tags'
      : 'NULL AS dietary_tags';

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
             d.native_name, d.category, d.description, ${dietaryTagsCol},
             d.price_raw, d.price_min_cents, d.source_url, bm25(dishes_fts_cjk) AS rank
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
             d.native_name, d.category, d.description, ${dietaryTagsCol},
             d.price_raw, d.price_min_cents, d.source_url,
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

  public async searchLocalIndex(
    params: LocalSearchOptions,
  ): Promise<LocalSearchResult> {
    const start = performance.now();
    const scanState = params.scanState;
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
      effectiveRadiusMiles: params.radiusMiles,
      ftsShortCircuited: false,
      vectorScanCapped: Boolean(scanState?.vectorScanCapped),
      scannedRestaurantKeys: scanState
        ? scanState.scannedRestaurantKeys
        : new Set<string>(),
      rawFtsMatchCount: 0,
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
    const localScannedRestaurantKeys = new Set<string>();
    let vectorRanked: VectorRankedDish[] = [];

    let hydeText: string | null = null;
    let canonicalTitle: string | null = null;
    let queryVector: Int8Array | null = null;
    let hydeCacheHit = false;
    let needsHyde = false;
    let usedBedrock = false;
    let usedVector = false;
    let ftsShortCircuited = false;
    let vectorScanCapped = Boolean(scanState?.vectorScanCapped);
    let totalFtsCount = 0;
    let canUseVectors = false;
    let singlePinnedLabel: string | null = null;
    let initialPinnedCount = 0;

    const queryWantsVeg =
      !hasSelectedDishes &&
      !isVibe &&
      queryRequestsVegetarianOrVegan(cleanedQuery, extracted.modifiers);
    const ftsQueries = hasSelectedDishes
      ? params.dishes!.map((d) => extractModifiersFromQuery(d).baseQuery)
      : isVibe
        ? [hoursStrippedQuery]
        : queryWantsVeg &&
            normalizeText(hoursStrippedQuery) !==
              normalizeText(extracted.baseQuery)
          ? [hoursStrippedQuery, extracted.baseQuery]
          : [extracted.baseQuery];
    const curatedVariants = !isVibe
      ? Array.from(
          new Set(ftsQueries.flatMap((q) => getCuratedDishVariants(q))),
        )
      : [];
    const embedQueryText = hasSelectedDishes
      ? ftsQueries.join(' ')
      : isVibe
        ? hoursStrippedQuery
        : extracted.baseQuery;
    const normEmbedQuery = normalizeText(embedQueryText);

    const effectiveModifiers = hasSelectedDishes
      ? Array.from(
          new Set(
            params.dishes!.flatMap((d) => extractModifiersFromQuery(d).modifiers),
          ),
        )
      : extracted.modifiers;
    const hasNonHoursModifiers = effectiveModifiers.some(
      (m) => !isHoursOnlyModifier(m),
    );

    const runVectorAndHydrationLeg = async (
      activePinned: Array<{ slot: ShardSlot; handle: ShardHandle }>,
    ): Promise<LocalSearchResult | null> => {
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
      const embedVegSuffix = queryRequestsVegetarianOrVegan(embedQueryText)
        ? '::vegintent1'
        : '';
      needsHyde =
        isVibe ||
        totalFtsCount < 5 ||
        innerCoreExactCount < 5 ||
        nearCoreExactCount < 5;
      const literalPrefix = params.literal ? 'literal::' : '';
      let cacheKey = `${literalPrefix}${isVibe ? 'vibe' : 'dish'}::${needsHyde ? 'hyde' : 'raw'}::${this.cohereModelId}::${normEmbedQuery}${embedVegSuffix}`;

      if (canUseVectors && embedQueryText && !params.signal?.aborted) {
        // L4 vector-space consistency: reuse prior queryVector across widening steps
        // even if totalFtsCount crossed the needsHyde threshold (5) between rings.
        if (scanState?.queryVector && scanState.vectorCacheKey) {
          queryVector =
            scanState.queryVector instanceof Int8Array
              ? scanState.queryVector
              : Int8Array.from(scanState.queryVector);
          cacheKey = scanState.vectorCacheKey;
          hydeText = scanState.hydeText;
          canonicalTitle = scanState.canonicalTitle;
          hydeCacheHit = true;
          needsHyde = cacheKey.includes('::hyde::');
        } else {
          if (
            scanState &&
            scanState.vectorCacheKey !== null &&
            scanState.vectorCacheKey !== cacheKey
          ) {
            scanState.priorVectorRanked = [];
            scanState.scannedRestaurantKeys.clear();
            scanState.scannedCountByShard.clear();
            scanState.vectorScanCapped = false;
            vectorScanCapped = false;
          }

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

          if (scanState && queryVector) {
            scanState.vectorCacheKey = cacheKey;
            scanState.queryVector = queryVector;
            scanState.hydeText = hydeText;
            scanState.canonicalTitle = canonicalTitle;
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

          vectorRanked = scanState
            ? scanState.priorVectorRanked
                .filter((v) => v.distMiles <= safeRadius)
                .map((v) => ({ ...v }))
            : [];

          // Seed concentricVectorPools from priorVectorRanked so prior inner-ring hits stay preserved across widening
          for (const v of vectorRanked) {
            for (const ringPool of concentricVectorPools) {
              if (v.distMiles <= ringPool.maxMiles) {
                ringPool.items.push(v);
              }
            }
          }

          // Seed minTopScore from carried 50th entry when priorVectorRanked is already full
          let minTopScore = 0.05;
          if (vectorRanked.length >= poolSize) {
            vectorRanked.sort((a, b) => b.score - a.score);
            vectorRanked.length = poolSize;
            minTopScore = Math.max(0.05, vectorRanked[poolSize - 1].score);
          }

          for (const { handle } of activePinned) {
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

            // Sort nearest-first so per-shard remaining-budget annulus scans preserve exact equivalence
            inCircleRests.sort((a, b) => a.distMiles - b.distMiles);

            const unscannedRests = scanState
              ? inCircleRests.filter(
                  (r) =>
                    !scanState.scannedRestaurantKeys.has(
                      formatPlaceLinkKey(handle.shardId, r.id),
                    ),
                )
              : inCircleRests;

            const priorShardScanned =
              scanState?.scannedCountByShard.get(handle.shardId) ?? 0;
            const remainingBudget = Math.max(
              0,
              this.maxVectorScanRestaurants - priorShardScanned,
            );

            if (unscannedRests.length > remainingBudget) {
              vectorScanCapped = true;
              if (scanState) {
                scanState.vectorScanCapped = true;
              }
              unscannedRests.length = remainingBudget;
            }

            const distByRestId = new Map<number, number>();
            const inCircleIds: number[] = [];
            for (const item of unscannedRests) {
              distByRestId.set(item.id, item.distMiles);
              inCircleIds.push(item.id);
            }

            let scannedInThisShard = 0;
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

              for (const restId of chunk) {
                const restKey = formatPlaceLinkKey(handle.shardId, restId);
                localScannedRestaurantKeys.add(restKey);
                if (scanState) {
                  scanState.scannedRestaurantKeys.add(restKey);
                }
              }
              scannedInThisShard += chunk.length;

              // Yield between chunks so /api/health and concurrent SSE streams never stall
              if (offset + CHUNK_SIZE < inCircleIds.length) {
                await yieldToEventLoop();
              }
            }

            if (scanState && scannedInThisShard > 0) {
              scanState.scannedCountByShard.set(
                handle.shardId,
                priorShardScanned + scannedInThisShard,
              );
            }
          }

          // Dedupe by dishKey keeping highest score before slicing to poolSize
          const bestByDishKey = new Map<string, VectorRankedDish>();
          for (const v of vectorRanked) {
            const prev = bestByDishKey.get(v.dishKey);
            if (!prev || v.score > prev.score) {
              bestByDishKey.set(v.dishKey, v);
            }
          }
          vectorRanked = Array.from(bestByDishKey.values()).sort(
            (a, b) => b.score - a.score,
          );
          if (vectorRanked.length > poolSize) {
            vectorRanked.length = poolSize;
          }
          if (scanState) {
            scanState.priorVectorRanked = vectorRanked.map((v) => ({ ...v }));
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

          // Hydrate any vector-only dish rows grouped by shardId (ALWAYS runs even when remainingBudget === 0)
          const missingByShard = new Map<string, number[]>();
          for (const v of vectorRanked) {
            if (!hydrated.has(v.dishKey)) {
              const list = missingByShard.get(v.shardId) ?? [];
              list.push(v.dishId);
              missingByShard.set(v.shardId, list);
            }
          }

          for (const { handle } of activePinned) {
            const missingIds = missingByShard.get(handle.shardId);
            if (!missingIds || missingIds.length === 0) continue;
            const externalIdCol = handle.hasExternalId
              ? 'r.external_id'
              : 'NULL AS external_id';
            const dietaryTagsCol = handle.hasDietaryTags
              ? 'd.dietary_tags'
              : 'NULL AS dietary_tags';
            const rows = handle.db
              .prepare(
                `SELECT
                   d.id AS dish_id, d.restaurant_id, ${externalIdCol}, r.name AS restaurant_name,
                   r.address, r.city, r.postal_code, r.lat, r.lng, r.phone,
                   r.website_url, r.source_type, d.raw_name, d.canonical_name,
                   d.native_name, d.category, d.description, ${dietaryTagsCol},
                   d.price_raw, d.price_min_cents, d.source_url, 0 AS rank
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

      return null;
    };

    const mostlyVegRestaurantKeys = new Set<string>();
    const checkedVegRestaurantKeys = new Set<string>();
    const collectMostlyVegRestaurants = (
      handles: Array<{ slot: ShardSlot; handle: ShardHandle }>,
    ) => {
      const handleByShard = new Map<string, ShardHandle>();
      for (const { handle } of handles) {
        handleByShard.set(handle.shardId, handle);
      }
      const idsByShard = new Map<
        string,
        Array<{ id: number; key: string; name: string }>
      >();
      for (const entry of hydrated.values()) {
        const key = formatPlaceLinkKey(entry.shardId, entry.row.restaurant_id);
        if (checkedVegRestaurantKeys.has(key)) continue;
        checkedVegRestaurantKeys.add(key);
        const list = idsByShard.get(entry.shardId) ?? [];
        list.push({
          id: entry.row.restaurant_id,
          key,
          name: entry.row.restaurant_name,
        });
        idsByShard.set(entry.shardId, list);
      }

      for (const [shardId, items] of idsByShard.entries()) {
        const handle = handleByShard.get(shardId);
        if (!handle || items.length === 0) continue;
        const nameById = new Map<number, string>();
        for (const it of items) nameById.set(it.id, it.name);
        const ids = items.map((it) => it.id);
        const vegTagExpr = handle.hasDietaryTags
          ? `LOWER(COALESCE(dietary_tags, '')) LIKE '%vegetarian%' OR LOWER(COALESCE(dietary_tags, '')) LIKE '%vegan%' OR LOWER(COALESCE(dietary_tags, '')) LIKE '%chay%'`
          : '0';
        const rows = handle.db
          .prepare(
            `SELECT restaurant_id,
                    COUNT(*) AS total_cnt,
                    SUM(CASE WHEN (
                      ${vegTagExpr}
                      OR LOWER(COALESCE(raw_name, '')) LIKE '%chay%'
                      OR LOWER(COALESCE(raw_name, '')) LIKE '%vegetarian%'
                      OR LOWER(COALESCE(raw_name, '')) LIKE '%vegan%'
                      OR LOWER(COALESCE(raw_name, '')) LIKE '%mock %'
                      OR LOWER(COALESCE(canonical_name, '')) LIKE '%vegetarian%'
                      OR LOWER(COALESCE(canonical_name, '')) LIKE '%vegan%'
                      OR LOWER(COALESCE(category, '')) LIKE '%vegetarian%'
                      OR LOWER(COALESCE(category, '')) LIKE '%vegan%'
                      OR LOWER(COALESCE(category, '')) LIKE '%chay%'
                    ) THEN 1 ELSE 0 END) AS veg_cnt
             FROM dishes
             WHERE restaurant_id IN (${ids.map(() => '?').join(',')})
               AND is_addon = 0
             GROUP BY restaurant_id`,
          )
          .all(...ids) as Array<{
          restaurant_id: number;
          total_cnt: number;
          veg_cnt: number;
        }>;
        for (const row of rows) {
          if (row.total_cnt <= 0) continue;
          const restName = nameById.get(row.restaurant_id) ?? '';
          const normName = normalizeText(restName);
          const ratio = row.veg_cnt / row.total_cnt;
          const isTofuDeli =
            /\btofu\b/i.test(normName) && !KOREAN_TOFU_HOUSE_REGEX.test(normName);
          if (
            (row.total_cnt >= 4 && ratio >= 0.65) ||
            (isTofuDeli && row.total_cnt >= 3 && ratio >= 0.35)
          ) {
            mostlyVegRestaurantKeys.add(
              formatPlaceLinkKey(shardId, row.restaurant_id),
            );
          }
        }
      }
    };

    // Pin all target shard handles across Step 1 (FTS5), Step 2 (await HyDE/Cohere),
    // and Step 3 (vector scan + hydration) so concurrent reloadShard() never closes
    // an in-use DatabaseSync handle mid-query. Acquire inside try/finally so no
    // synchronous throw can ever leak ShardHandle.inFlight.
    let unifiedFtsRanked: Array<[string, number]> = [];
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
      initialPinnedCount = pinned.length;
      if (pinned.length === 1) {
        singlePinnedLabel = pinned[0].handle.label;
      }

      // 1. Stage A FTS5 across all intersecting shards
      const ftsStart = performance.now();
      const ftsWallStart = Date.now();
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

      // Merge FTS hits across intersecting shards BEFORE deciding L1 short-circuit
      // so we count distinct exact-match restaurants surviving into the poolSize slice.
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
      unifiedFtsRanked = sortedUnifiedFts.slice(0, poolSize);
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

      canUseVectors = pinned.some(
        ({ handle }) =>
          handle.hasEmbeddingsTable && handle.status.embeddedDishCount > 0,
      );

      // L1: FTS5 short-circuit gate for dense, non-vibe, hours-only-or-unmodified queries
      const exactFtsRestaurants = new Set<string>();
      for (const [dishKey] of unifiedFtsRanked) {
        if (!exactMatchDishKeys.has(dishKey)) continue;
        const entry = hydrated.get(dishKey);
        if (entry) {
          exactFtsRestaurants.add(
            formatPlaceLinkKey(entry.shardId, entry.row.restaurant_id),
          );
        }
      }
      const ftsShortCircuitMin = config.localIndexFtsShortCircuitMin;
      const shouldShortCircuitVector =
        ftsShortCircuitMin > 0 &&
        !isVibe &&
        !hasNonHoursModifiers &&
        exactFtsRestaurants.size >= ftsShortCircuitMin;

      if (shouldShortCircuitVector) {
        ftsShortCircuited = true;
      } else {
        const earlyNonFood = await runVectorAndHydrationLeg(pinned);
        if (earlyNonFood) {
          return earlyNonFood;
        }
      }
      collectMostlyVegRestaurants(pinned);
    } finally {
      for (const { slot, handle } of pinned) {
        this.releaseHandle(slot, handle);
      }
    }

    // 4 & 5 & 6. Stage A RRF -> Stage B Listwise LLM Classifier -> Per-restaurant grouping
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
    const baseStageBQueryKey = hasSelectedDishes
      ? normalizeText(
          [...params.dishes!]
            .map((d) => {
              const dMod = extractModifiersFromQuery(d);
              const dWantsVeg = queryRequestsVegetarianOrVegan(d, dMod.modifiers);
              const dNorm = normalizeText(stripHoursModifiers(d).strippedQuery);
              return dNorm ? `${dWantsVeg ? 'veg' : 'std'} ${dNorm}` : '';
            })
            .filter(Boolean)
            .sort()
            .join(' | '),
        )
      : normalizeText(hoursStrippedQuery);
    const stageBQueryWantsVeg = queryRequestsVegetarianOrVegan(
      stageBRawQuery,
      stageBModifiers,
    );
    const stageBQueryKey = baseStageBQueryKey
      ? hasSelectedDishes
        ? `${STAGE_B_RUBRIC_VERSION} multi ${baseStageBQueryKey}`
        : `${STAGE_B_RUBRIC_VERSION} ${stageBQueryWantsVeg ? 'veg' : 'std'} ${baseStageBQueryKey}`
      : '';

    const alignmentPriority = (a: DietaryAlignment): number => {
      switch (a) {
        case 'veg_match_for_veg_query':
          return 0;
        case 'neutral':
          return 1;
        case 'veg_substitute_for_meat_query':
          return 2;
        case 'non_veg_for_veg_query':
          return 3;
      }
    };

    const isUnconfirmedVegMismatch = (
      evaluation: DietaryMismatchEvaluation,
    ): boolean =>
      evaluation.alignment === 'non_veg_for_veg_query' ||
      (evaluation.queryWantsVegetarian &&
        !evaluation.candidateContext.isVegetarian);

    const evaluationPriority = (
      evaluation: DietaryMismatchEvaluation,
    ): number => {
      if (evaluation.alignment === 'veg_match_for_veg_query') return 0;
      if (isUnconfirmedVegMismatch(evaluation)) return 3;
      if (evaluation.alignment === 'veg_substitute_for_meat_query') return 2;
      return 1;
    };

    const selectedDishProfiles =
      hasSelectedDishes && params.dishes!.length > 1
        ? params.dishes!.map((dishQuery) => {
            const mod = extractModifiersFromQuery(dishQuery);
            const baseQ = mod.baseQuery || dishQuery;
            const variants = getCuratedDishVariants(baseQ);
            const phrases = Array.from(
              new Set(
                [dishQuery, baseQ, ...variants]
                  .map((t) => normalizeText(t))
                  .filter((t) => t.length >= 2),
              ),
            );
            const phraseTokenSets = phrases
              .map((ph) =>
                Array.from(
                  new Set(
                    ph
                      .split(/\s+/)
                      .filter(
                        (tok) =>
                          tok.length >= 2 && !LOCAL_FTS_STOP_WORDS.has(tok),
                      ),
                  ),
                ),
              )
              .filter((toks) => toks.length > 0);
            return {
              rawQuery: dishQuery,
              baseQuery: baseQ,
              modifiers: mod.modifiers,
              variants,
              phrases,
              phraseTokenSets,
            };
          })
        : null;

    const evaluateCandidateDietary = (
      candidate: VegetarianContextInput,
    ): DietaryMismatchEvaluation => {
      if (!selectedDishProfiles || selectedDishProfiles.length <= 1) {
        return evaluateDietaryMismatch({
          rawQuery: stageBRawQuery,
          canonicalQueryName: stageBBaseQuery,
          queryVariants: curatedVariants,
          modifiers: stageBModifiers,
          isVibe,
          candidate,
        });
      }

      const candText = normalizeText(
        [
          candidate.dishName,
          candidate.canonicalName,
          candidate.nativeName,
          candidate.description,
        ]
          .filter(Boolean)
          .join(' '),
      );
      const candTokenSet = new Set(candText.split(/\s+/).filter(Boolean));
      const matchesPhrase = (ph: string): boolean =>
        ph.includes(' ') ? candText.includes(ph) : candTokenSet.has(ph);

      const scoredProfiles = selectedDishProfiles.map((p) => {
        if (p.phrases.some(matchesPhrase)) {
          return { profile: p, score: 2 };
        }
        let bestRatio = 0;
        let bestHits = 0;
        for (const phraseToks of p.phraseTokenSets) {
          const hits = phraseToks.filter((tok) => candTokenSet.has(tok)).length;
          if (hits === 0) continue;
          const ratio = hits / phraseToks.length;
          if (ratio > bestRatio || (ratio === bestRatio && hits > bestHits)) {
            bestRatio = ratio;
            bestHits = hits;
          }
        }
        const score = bestRatio >= 0.5 && bestHits >= 1 ? bestRatio : 0;
        return { profile: p, score };
      });

      const maxScore = Math.max(0, ...scoredProfiles.map((s) => s.score));
      let profilesToEval =
        maxScore > 0
          ? scoredProfiles
              .filter((s) => s.score >= maxScore - 1e-9)
              .map((s) => s.profile)
          : selectedDishProfiles;

      if (maxScore === 0 && queryImpliesAnimalProtein(candText)) {
        const proteinProfiles = selectedDishProfiles.filter((p) =>
          queryImpliesAnimalProtein(p.rawQuery, p.baseQuery, p.variants),
        );
        if (proteinProfiles.length > 0) {
          profilesToEval = proteinProfiles;
        }
      }

      let bestEval: DietaryMismatchEvaluation | null = null;
      for (const p of profilesToEval) {
        const ev = evaluateDietaryMismatch({
          rawQuery: p.rawQuery,
          canonicalQueryName: p.baseQuery,
          queryVariants: p.variants,
          modifiers: p.modifiers,
          isVibe: false,
          candidate,
        });
        if (
          !bestEval ||
          evaluationPriority(ev) < evaluationPriority(bestEval)
        ) {
          bestEval = ev;
        }
      }
      return bestEval!;
    };

    const applyDietaryGuard = (
      verdict: StageBVerdict,
      evaluation: DietaryMismatchEvaluation,
    ): StageBVerdict => {
      if (
        evaluation.alignment === 'veg_substitute_for_meat_query' &&
        verdict === 'exact'
      ) {
        return 'similar';
      }
      if (
        isUnconfirmedVegMismatch(evaluation) &&
        (verdict === 'exact' || verdict === 'similar')
      ) {
        return 'reject';
      }
      return verdict;
    };

    const verdictBySig = new Map<string, StageBVerdict>();
    let stageBCacheHits = 0;
    let stageBUsed = false;
    let stageBOmissions = 0;

    const runFusionStageBAndGroup = async (
      queriedShardCount: number,
    ): Promise<{
      dedupedPool: LocalMatchedRestaurant[];
      dietaryRankByRestKey: Map<string, number>;
      modifierRankByRestKey: Map<string, number>;
      totalDishesMatched: number;
      stageBMetrics: Parameters<typeof recordStageBMetrics>[0] | null;
    }> => {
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
      // radius-scaled budget and concentric ring stratification (<= 2/5/10/15 mi, full).
      // Vegetarian-restaurant context & dietary_tags are hashed in so identically named dishes
      // at a real crab restaurant vs a vegetarian restaurant never share a Stage B cache verdict.
      const candidatesWithSig = rrfCandidates.map((item) => {
        const { shardId, row } = item.entry;
        const dietaryTags = parseDietaryTags(row.dietary_tags);
        const restKey = formatPlaceLinkKey(shardId, row.restaurant_id);
        const restaurantMostlyVegetarian = mostlyVegRestaurantKeys.has(restKey);
        const vegContext = detectVegetarianContext({
          dishName: row.raw_name,
          canonicalName: row.canonical_name,
          nativeName: row.native_name,
          category: row.category,
          description: row.description,
          dietaryTags,
          restaurantName: row.restaurant_name,
          restaurantMostlyVegetarian,
        });
        return {
          ...item,
          dietaryTags,
          vegContext,
          restaurantMostlyVegetarian,
          signatureHash: computeDishSignatureHash({
            rawName: row.raw_name,
            canonicalName: row.canonical_name,
            nativeName: row.native_name,
            category: row.category,
            description: row.description,
            dietaryTags,
            isVegetarianDish: vegContext.isVegetarianDish,
            isVegetarianRestaurant: vegContext.isVegetarianRestaurant,
          }),
        };
      });

      const signatureCandidates = new Map<string, StageBCandidateInput>();
      const signatureMostlyVeg = new Map<string, boolean>();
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
          restaurantName: row.restaurant_name,
          dietaryTags: item.dietaryTags.length > 0 ? item.dietaryTags : null,
          isVegetarianContext: item.vegContext.isVegetarian,
        });
        signatureMostlyVeg.set(
          item.signatureHash,
          item.restaurantMostlyVegetarian,
        );
        return true;
      };

      const admitRingSignatures = (maxRingMiles: number, quota: number) => {
        for (const item of candidatesWithSig) {
          if (signatureCandidates.size >= quota) break;
          if (item.entry.distMiles > maxRingMiles) continue;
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

      const sigEvalMap = new Map<string, DietaryMismatchEvaluation>();
      for (const [sigHash, cand] of signatureCandidates.entries()) {
        const evaluation = evaluateCandidateDietary({
          dishName: cand.rawName,
          canonicalName: cand.canonicalName,
          nativeName: cand.nativeName,
          category: cand.category,
          description: cand.description,
          dietaryTags: cand.dietaryTags,
          restaurantName: cand.restaurantName,
          restaurantMostlyVegetarian: signatureMostlyVeg.get(sigHash) ?? false,
        });
        sigEvalMap.set(sigHash, evaluation);
      }

      const stageARows: Array<{
        dishKey: string;
        isStrictAnd: boolean;
        rrf: number;
        vecScore: number | null;
        signatureHash: string;
        dietaryTags: string[];
        vegContext: VegetarianContextResult;
        restaurantMostlyVegetarian: boolean;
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

      // Stage B Listwise LLM Classifier (ONE unified pass across all shards, FAIL-CLOSED)
      let stageBFailedClosed = false;
      let stageBMetrics: Parameters<typeof recordStageBMetrics>[0] | null = null;
      const allSigHashes = Array.from(signatureCandidates.keys());
      if (allSigHashes.length > 0 && stageBQueryKey) {
        const stageBStart = performance.now();
        const stageBWallStart = Date.now();
        const missingAfterLru: string[] = [];

        if (!params.refresh) {
          for (const sigHash of allSigHashes) {
            if (verdictBySig.has(sigHash)) continue;
            const lruKey = `${stageBMode}::${stageBQueryKey}::${sigHash}`;
            const hit = this.getStageBFromLru(lruKey);
            if (hit) {
              const sigEval = sigEvalMap.get(sigHash);
              const guardedHit = sigEval ? applyDietaryGuard(hit, sigEval) : hit;
              verdictBySig.set(sigHash, guardedHit);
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
              const sigEval = sigEvalMap.get(sigHash);
              const guardedCached = sigEval
                ? applyDietaryGuard(cached.verdict, sigEval)
                : cached.verdict;
              verdictBySig.set(sigHash, guardedCached);
              stageBCacheHits += 1;
              const lruKey = `${stageBMode}::${stageBQueryKey}::${sigHash}`;
              this.setStageBInLru(lruKey, {
                verdict: guardedCached,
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
            for (const [sigHash, rawVerdict] of stageBRes.verdicts.entries()) {
              if (!signatureCandidates.has(sigHash)) continue;
              const sigEval = sigEvalMap.get(sigHash);
              const verdict = sigEval
                ? applyDietaryGuard(rawVerdict, sigEval)
                : rawVerdict;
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
              stageBOmissions += uncachedCandidates.length - appliedCount;
              console.warn(
                `[local-menu-index] Stage B omitted ${uncachedCandidates.length - appliedCount}/${uncachedCandidates.length} candidates; applying strict-AND rescue`,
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
        stageBMetrics = {
          candidates: allSigHashes.length,
          cacheHits: stageBCacheHits,
          exact: exactVerdicts,
          similar: similarVerdicts,
          reject: rejectVerdicts,
          omitted: stageBOmissions,
          failedClosed: stageBFailedClosed,
        };
      }

      // Resolve final per-dish verdict (FAIL-CLOSED: never stamp unchecked vector/OR noise,
      // rescue unjudged Pass 1A/1B strict-AND matches, and enforce deterministic dietary guardrails)
      type ClassifiedDishRow = (typeof stageARows)[number] & {
        verdict: 'exact' | 'similar';
        dietaryAlignment: DietaryAlignment;
        modifierMatchCount: number;
      };
      const classifiedDishes: ClassifiedDishRow[] = [];
      for (const item of stageARows) {
        const { row } = item.entry;
        const dietaryEval = evaluateCandidateDietary({
          dishName: row.raw_name,
          canonicalName: row.canonical_name,
          nativeName: row.native_name,
          category: row.category,
          description: row.description,
          dietaryTags: item.dietaryTags,
          restaurantName: row.restaurant_name,
          restaurantMostlyVegetarian: item.restaurantMostlyVegetarian,
        });
        const known = verdictBySig.get(item.signatureHash);
        const canRescueStrictAnd =
          !isVibe &&
          item.isStrictAnd &&
          (!dietaryEval.queryWantsVegetarian ||
            dietaryEval.candidateContext.isVegetarian);
        const rawVerdict: StageBVerdict = known
          ? known
          : canRescueStrictAnd
            ? 'exact'
            : 'reject';
        const verdict = applyDietaryGuard(rawVerdict, dietaryEval);
        if (verdict === 'exact' || verdict === 'similar') {
          const modifierText = `${row.raw_name} ${row.canonical_name} ${row.native_name ?? ''} ${row.description ?? ''} ${row.category ?? ''}`;
          const modifierMatchCount = countMatchingContentModifiers(
            modifierText,
            stageBModifiers,
          );
          classifiedDishes.push({
            ...item,
            verdict,
            dietaryAlignment: dietaryEval.alignment,
            modifierMatchCount,
          });
        }
      }

      // Per-restaurant grouping keyed by composite `${shardId}:${restaurant_id}`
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
      const dietaryRankByRestKey = new Map<string, number>();
      const modifierRankByRestKey = new Map<string, number>();
      for (const bucket of buckets.values()) {
        const hasExact = bucket.exactItems.length > 0;
        const winningItems = [
          ...(hasExact ? bucket.exactItems : bucket.similarItems),
        ].sort((a, b) => {
          const pa = alignmentPriority(a.dietaryAlignment);
          const pb = alignmentPriority(b.dietaryAlignment);
          if (pa !== pb) return pa - pb;
          if (b.modifierMatchCount !== a.modifierMatchCount) {
            return b.modifierMatchCount - a.modifierMatchCount;
          }
          return b.rrf - a.rrf;
        });
        if (winningItems.length === 0) continue;

        const matchTier: 'confirmed_menu' | 'similar_dish' = hasExact
          ? 'confirmed_menu'
          : 'similar_dish';
        const seenDishKeys = new Set<string>();
        const matchedDishes: MatchedMenuDish[] = [];
        const clusterLabels = new Map<string, string>();
        let bestRrfScore = -Infinity;
        let bestVectorScore: number | null = null;
        let hasVegBoost = false;
        let allVegDemoted = true;
        let bestModifierCount = 0;
        let isVegRestaurant = false;

        for (const item of winningItems) {
          if (item.dietaryAlignment === 'veg_match_for_veg_query') {
            hasVegBoost = true;
          }
          if (item.dietaryAlignment !== 'veg_substitute_for_meat_query') {
            allVegDemoted = false;
          }
          if (item.modifierMatchCount > bestModifierCount) {
            bestModifierCount = item.modifierMatchCount;
          }
          if (item.vegContext.isVegetarianRestaurant || item.restaurantMostlyVegetarian) {
            isVegRestaurant = true;
          }
          if (item.rrf > bestRrfScore) bestRrfScore = item.rrf;
          if (
            item.vecScore !== null &&
            (bestVectorScore === null || item.vecScore > bestVectorScore)
          ) {
            bestVectorScore = item.vecScore;
          }
          const { row } = item.entry;
          const { title: cleanedName, price: formattedPrice } =
            cleanDishTitleAndPrice(
              row.raw_name,
              row.price_raw,
              row.price_min_cents,
            );
          const cleanedCanonical =
            cleanCardText(row.canonical_name) || cleanedName || row.canonical_name;
          const cleanedNative = row.native_name
            ? cleanCardText(row.native_name) || null
            : null;
          const cleanedDescription = row.description
            ? cleanCardText(row.description) || null
            : null;
          const { clusterKey, displayLabel } = buildDishCluster({
            raw_name: cleanedName || row.raw_name,
            canonical_name: cleanedCanonical,
            native_name: cleanedNative,
          });
          const dishKeys = Array.from(
            new Set(
              [
                normalizeDishKey(cleanedName || row.raw_name),
                canonicalKey(cleanedName || row.raw_name),
                canonicalKey(cleanedCanonical),
                cleanedNative ? canonicalKey(cleanedNative) : '',
              ].filter(Boolean),
            ),
          );
          const isDuplicate = dishKeys.some((k) => seenDishKeys.has(k));
          if (matchedDishes.length < 3 && !isDuplicate) {
            for (const k of dishKeys) seenDishKeys.add(k);
            matchedDishes.push({
              dishId: row.dish_id,
              name: cleanedName || row.raw_name,
              canonicalName: cleanedCanonical,
              nativeName: cleanedNative,
              price: formattedPrice,
              description: cleanedDescription,
              sourceUrl: row.source_url,
              clusterKey,
              category: row.category ?? null,
              dietaryTags:
                item.dietaryTags.length > 0 ? item.dietaryTags : undefined,
            });
            if (!clusterLabels.has(clusterKey)) {
              clusterLabels.set(clusterKey, displayLabel);
            }
          }
        }

        if (matchedDishes.length === 0) continue;
        const { shardId, baseRow, distMiles } = bucket;
        const restaurantKey = formatPlaceLinkKey(shardId, baseRow.restaurant_id);
        dietaryRankByRestKey.set(
          restaurantKey,
          hasVegBoost ? -1 : allVegDemoted ? 1 : 0,
        );
        modifierRankByRestKey.set(restaurantKey, bestModifierCount);
        const cleanedRestName =
          cleanCardText(baseRow.restaurant_name) || baseRow.restaurant_name;
        const cleanedAddress = cleanCardText(baseRow.address);
        const cleanedCity = formatCityTitle(cleanCardText(baseRow.city));
        restaurantPool.push({
          shardId,
          restaurantKey,
          externalId: baseRow.external_id ?? null,
          restaurantId: baseRow.restaurant_id,
          placeId: `local:${shardId}:${baseRow.restaurant_id}`,
          matchTier,
          name: cleanedRestName,
          address: cleanedAddress,
          city: cleanedCity,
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
          ...(isVegRestaurant ? { isVegetarianRestaurant: true } : {}),
        });
      }

      // Order `confirmed_menu` restaurants strictly ahead of `similar_dish` restaurants,
      // boosting vegetarian matches on vegetarian queries, demoting vegetarian substitutes
      // on non-vegetarian animal-protein queries, and boosting requested content modifiers
      // (e.g. "quail egg" / "trứng cút") within each tier.
      restaurantPool.sort((a, b) => {
        if (a.matchTier !== b.matchTier) {
          return a.matchTier === 'confirmed_menu' ? -1 : 1;
        }
        const dietA = dietaryRankByRestKey.get(a.restaurantKey ?? '') ?? 0;
        const dietB = dietaryRankByRestKey.get(b.restaurantKey ?? '') ?? 0;
        if (dietA !== dietB) return dietA - dietB;
        const modA = modifierRankByRestKey.get(a.restaurantKey ?? '') ?? 0;
        const modB = modifierRankByRestKey.get(b.restaurantKey ?? '') ?? 0;
        if (modA !== modB) return modB - modA;
        const scoreA =
          a.bestRrfScore + Math.min(2, a.matchedDishes.length - 1) * 0.002;
        const scoreB =
          b.bestRrfScore + Math.min(2, b.matchedDishes.length - 1) * 0.002;
        if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
        return a.distanceMiles - b.distanceMiles;
      });

      // Deduplicate physical-venue duplicates unconditionally (both intra-shard and cross-shard)
      // before radius bucketing and slicing so duplicate health permits / suite rows never consume slots.
      void queriedShardCount;
      const dedupedPool: LocalMatchedRestaurant[] =
        deduplicateLocalRestaurants(restaurantPool);

      return {
        dedupedPool,
        dietaryRankByRestKey,
        modifierRankByRestKey,
        totalDishesMatched: classifiedDishes.length,
        stageBMetrics,
      };
    };

    let grouped = await runFusionStageBAndGroup(initialPinnedCount);

    // L1 Stage B fallback: if FTS short-circuit skipped vector search and Stage B rejected
    // enough candidates to drop confirmed matches below minMatches, re-acquire handles cleanly
    // and fall back to vector search.
    const fallbackMinMatches =
      params.minMatchesForBucket ?? config.localIndexMinMatches;
    const preBucketConfirmedCount = grouped.dedupedPool.filter(
      (r) => r.matchTier === 'confirmed_menu',
    ).length;

    if (
      ftsShortCircuited &&
      preBucketConfirmedCount < fallbackMinMatches &&
      canUseVectors &&
      embedQueryText &&
      !params.signal?.aborted
    ) {
      const fallbackPinned: Array<{ slot: ShardSlot; handle: ShardHandle }> = [];
      let earlyNonFood: LocalSearchResult | null = null;
      try {
        for (const slot of candidateSlots) {
          const handle = this.acquireHandle(slot);
          if (handle) {
            fallbackPinned.push({ slot, handle });
          }
        }
        if (fallbackPinned.length > 0) {
          ftsShortCircuited = false;
          earlyNonFood = await runVectorAndHydrationLeg(fallbackPinned);
          collectMostlyVegRestaurants(fallbackPinned);
        }
      } finally {
        for (const { slot, handle } of fallbackPinned) {
          this.releaseHandle(slot, handle);
        }
      }
      if (earlyNonFood) {
        return earlyNonFood;
      }
      if (fallbackPinned.length > 0) {
        grouped = await runFusionStageBAndGroup(
          Math.max(initialPinnedCount, fallbackPinned.length),
        );
      }
    }

    if (grouped.stageBMetrics) {
      recordStageBMetrics(grouped.stageBMetrics);
    }

    recordTier0Signals({
      hydeUsed: needsHyde && Boolean(hydeText),
      hydeCacheHit: needsHyde && hydeCacheHit,
      vectorUsed: usedVector,
      localIndexMs: performance.now() - start,
    });

    // L7a: Pre-slice radius bucketing on dedupedPool BEFORE .slice(0, maxRestaurants)
    let effectiveRadiusMiles = params.radiusMiles;
    let bucketedPool = grouped.dedupedPool;
    if (params.radiusBucketSteps && params.radiusBucketSteps.length > 0) {
      const minMatchesForBucket =
        params.minMatchesForBucket ?? config.localIndexMinMatches;
      const sortedSteps = Array.from(
        new Set(
          params.radiusBucketSteps.filter(
            (s) => Number.isFinite(s) && s > 0 && s <= params.radiusMiles,
          ),
        ),
      ).sort((a, b) => a - b);

      for (const stepRadius of sortedSteps) {
        const confirmedInStep = grouped.dedupedPool.filter(
          (r) => r.matchTier === 'confirmed_menu' && r.distanceMiles <= stepRadius,
        ).length;
        if (confirmedInStep >= minMatchesForBucket) {
          effectiveRadiusMiles = stepRadius;
          bucketedPool = grouped.dedupedPool.filter(
            (r) => r.distanceMiles <= stepRadius,
          );
          break;
        }
      }
    }

    const rankedRestaurants = bucketedPool.slice(0, maxRestaurants);

    // On wide radii (> 5 mi), preserve nearby confirmed_menu matches that fell past
    // maxRestaurants so widening never evicts inner-core confirmed restaurants.
    if (
      effectiveRadiusMiles > INNER_CORE_RADIUS_MILES &&
      bucketedPool.length > maxRestaurants
    ) {
      const innerConfirmedQuota = Math.ceil(maxRestaurants / 2);
      const overflowInnerConfirmed = bucketedPool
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
          const dietA = grouped.dietaryRankByRestKey.get(a.restaurantKey ?? '') ?? 0;
          const dietB = grouped.dietaryRankByRestKey.get(b.restaurantKey ?? '') ?? 0;
          if (dietA !== dietB) return dietA - dietB;
          const modA = grouped.modifierRankByRestKey.get(a.restaurantKey ?? '') ?? 0;
          const modB = grouped.modifierRankByRestKey.get(b.restaurantKey ?? '') ?? 0;
          if (modA !== modB) return modB - modA;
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

    // Rebuild grounded dish chips strictly from the trimmed & sliced rankedRestaurants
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
    } else if (contributingShardIds.length === 0 && singlePinnedLabel) {
      indexLabel = singlePinnedLabel;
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
      totalDishesMatched: grouped.totalDishesMatched,
      confirmedRestaurantCount,
      similarRestaurantCount,
      stageBCacheHits,
      stageBUsed,
      stageBOmissions,
      elapsedMs: Math.round((performance.now() - start) * 100) / 100,
      effectiveRadiusMiles,
      ftsShortCircuited,
      vectorScanCapped,
      scannedRestaurantKeys: scanState
        ? scanState.scannedRestaurantKeys
        : localScannedRestaurantKeys,
      rawFtsMatchCount: totalFtsCount,
    };
  }

  /**
   * Authoritative restaurant metadata lookup by `<shardId>:<restaurantId>` keys
   * for on-demand Google Places hydration (`POST /api/places/hydrate`).
   */
  public getRestaurantsByKeys(keys: string[]): HydratableLocalRestaurant[] {
    if (!this.statusCache.enabled || keys.length === 0) return [];

    const parsedOrder: Array<{
      key: string;
      shardId: string;
      restaurantId: number;
    }> = [];
    const seenKeys = new Set<string>();
    const idsByShard = new Map<string, number[]>();

    for (const rawKey of keys) {
      const m = /^([a-z0-9][a-z0-9_-]{0,31}):(\d+)$/i.exec(rawKey.trim());
      if (!m) continue;
      const shardId = m[1].toLowerCase();
      const restaurantId = Number.parseInt(m[2], 10);
      if (!Number.isSafeInteger(restaurantId) || restaurantId <= 0) continue;
      const canonical = formatPlaceLinkKey(shardId, restaurantId);
      if (seenKeys.has(canonical)) continue;
      seenKeys.add(canonical);
      parsedOrder.push({ key: canonical, shardId, restaurantId });
      const list = idsByShard.get(shardId) ?? [];
      list.push(restaurantId);
      idsByShard.set(shardId, list);
    }

    const foundByKey = new Map<string, HydratableLocalRestaurant>();
    for (const [shardId, ids] of idsByShard.entries()) {
      const slot = this.shards.get(shardId);
      if (!slot) continue;
      const handle = this.acquireHandle(slot);
      if (!handle) continue;
      try {
        const cuisineCol = handle.hasCuisine
          ? 'cuisine'
          : 'NULL AS cuisine';
        const rows = handle.db
          .prepare(
            `SELECT id, name, address, city, lat, lng, phone, website_url, ${cuisineCol}
             FROM restaurants
             WHERE id IN (${ids.map(() => '?').join(',')})`,
          )
          .all(...ids) as Array<{
          id: number;
          name: string;
          address: string;
          city: string;
          lat: number | null;
          lng: number | null;
          phone: string | null;
          website_url: string | null;
          cuisine: string | null;
        }>;

        for (const row of rows) {
          if (
            row.lat === null ||
            row.lng === null ||
            !Number.isFinite(row.lat) ||
            !Number.isFinite(row.lng)
          ) {
            continue;
          }
          const restaurantKey = formatPlaceLinkKey(shardId, row.id);
          foundByKey.set(restaurantKey, {
            restaurantKey,
            shardId,
            restaurantId: row.id,
            placeId: `local:${shardId}:${row.id}`,
            name: row.name,
            address: row.address ?? '',
            city: formatCityTitle(row.city ?? ''),
            lat: row.lat,
            lng: row.lng,
            phone: row.phone ?? null,
            website: row.website_url ?? null,
            cuisine: row.cuisine ?? null,
          });
        }
      } finally {
        this.releaseHandle(slot, handle);
      }
    }

    const ordered: HydratableLocalRestaurant[] = [];
    for (const item of parsedOrder) {
      const hit = foundByKey.get(item.key);
      if (hit) ordered.push(hit);
    }
    return ordered;
  }

  /**
   * Returns main-dish counts (`is_addon = 0`) keyed by `<shardId>:<restaurantId>`
   * for L7c live-fallback skip checks.
   */
  public getIndexedDishCountsByKeys(keys: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    if (!this.statusCache.enabled || keys.length === 0) return counts;

    const idsByShard = new Map<string, Set<number>>();
    for (const rawKey of keys) {
      const m = /^([a-z0-9][a-z0-9_-]{0,31}):(\d+)$/i.exec(rawKey.trim());
      if (!m) continue;
      const shardId = m[1].toLowerCase();
      const restaurantId = Number.parseInt(m[2], 10);
      if (!Number.isSafeInteger(restaurantId) || restaurantId <= 0) continue;
      const set = idsByShard.get(shardId) ?? new Set<number>();
      set.add(restaurantId);
      idsByShard.set(shardId, set);
    }

    for (const [shardId, idSet] of idsByShard.entries()) {
      const ids = Array.from(idSet);
      const slot = this.shards.get(shardId);
      if (!slot || ids.length === 0) continue;
      const handle = this.acquireHandle(slot);
      if (!handle) continue;
      try {
        const rows = handle.db
          .prepare(
            `SELECT restaurant_id, COUNT(*) AS cnt
             FROM dishes
             WHERE restaurant_id IN (${ids.map(() => '?').join(',')})
               AND is_addon = 0
             GROUP BY restaurant_id`,
          )
          .all(...ids) as Array<{ restaurant_id: number; cnt: number }>;
        for (const row of rows) {
          counts.set(formatPlaceLinkKey(shardId, row.restaurant_id), row.cnt);
        }
      } finally {
        this.releaseHandle(slot, handle);
      }
    }

    return counts;
  }

  /**
   * Finds indexed restaurant keys within `radiusMiles` of `(lat, lng)` whose name
   * matches `name` via Jaccard token overlap (with 1-token generic stop-name guard)
   * and whose indexed menu contains at least `minDishes` main dishes (`is_addon = 0`).
   */
  public findIndexedRestaurantKeysNear(
    lat: number,
    lng: number,
    name: string,
    radiusMiles = 0.05,
    minDishes = 1,
  ): string[] {
    if (
      !this.statusCache.enabled ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      !name.trim()
    ) {
      return [];
    }

    const effectiveRadius = Math.max(0.005, radiusMiles);
    const effectiveMinDishes = Math.max(1, Math.floor(minDishes));
    const box = circleToBoundingBox(lat, lng, effectiveRadius, 1.05, 0.005);
    const matchedKeys: string[] = [];

    for (const slot of this.shards.values()) {
      const bounds = slot.active?.status.bounds;
      if (!slot.active || !bounds || !boxIntersectsBounds(box, bounds)) {
        continue;
      }
      const handle = this.acquireHandle(slot);
      if (!handle) continue;
      try {
        const rows = handle.db
          .prepare(
            `SELECT r.id, r.name, r.lat, r.lng,
                    (SELECT COUNT(*) FROM dishes d WHERE d.restaurant_id = r.id AND +d.is_addon = 0) AS dish_cnt
             FROM restaurants r
             WHERE r.lat IS NOT NULL AND r.lng IS NOT NULL
               AND r.lat BETWEEN ? AND ?
               AND r.lng BETWEEN ? AND ?`,
          )
          .all(
            box.low.latitude,
            box.high.latitude,
            box.low.longitude,
            box.high.longitude,
          ) as Array<{
          id: number;
          name: string;
          lat: number;
          lng: number;
          dish_cnt: number;
        }>;

        for (const row of rows) {
          if (row.dish_cnt < effectiveMinDishes) continue;
          const dist = haversineMiles(lat, lng, row.lat, row.lng);
          if (dist > effectiveRadius) continue;
          if (jaccardNameOverlapForGeoMatch(name, row.name) >= 0.5) {
            matchedKeys.push(formatPlaceLinkKey(handle.shardId, row.id));
          }
        }
      } finally {
        this.releaseHandle(slot, handle);
      }
    }

    return matchedKeys;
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
 * Deduplicates physical restaurant duplicates across both intra-shard rows
 * (e.g., dual health permits, suite variations) and cross-shard border entries.
 * Input must already be sorted by tier + RRF score descending so the stronger match wins.
 */
function deduplicateLocalRestaurants(
  sorted: LocalMatchedRestaurant[],
): LocalMatchedRestaurant[] {
  const kept: LocalMatchedRestaurant[] = [];

  for (const candidate of sorted) {
    const match = kept.find((existing) =>
      areSamePhysicalVenue(
        {
          externalId: existing.externalId,
          name: existing.name,
          address: existing.address,
          city: existing.city,
          phone: existing.phone,
          lat: existing.lat,
          lng: existing.lng,
        },
        {
          externalId: candidate.externalId,
          name: candidate.name,
          address: candidate.address,
          city: candidate.city,
          phone: candidate.phone,
          lat: candidate.lat,
          lng: candidate.lng,
        },
      ),
    );

    if (!match) {
      kept.push(candidate);
      continue;
    }

    // Backfill optional metadata if missing on the winning record
    if (!match.phone && candidate.phone) match.phone = candidate.phone;
    if (!match.websiteUrl && candidate.websiteUrl) match.websiteUrl = candidate.websiteUrl;
    if (!match.address && candidate.address) match.address = candidate.address;

    // Merge unique dishes (up to 3) from same tier into the winning entry
    if (
      match.matchTier === candidate.matchTier &&
      match.matchedDishes.length < 3
    ) {
      const existingDishKeys = new Set(
        match.matchedDishes.map(
          (d) =>
            normalizeDishKey(d.name) ||
            canonicalKey(d.canonicalName || d.name),
        ),
      );
      for (const d of candidate.matchedDishes) {
        if (match.matchedDishes.length >= 3) break;
        const k =
          normalizeDishKey(d.name) || canonicalKey(d.canonicalName || d.name);
        if (k && !existingDishKeys.has(k)) {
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
