import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type {
  GroundedDishChip,
  LocalIndexBounds,
  LocalIndexStatus,
  MatchedMenuDish,
} from '../../../shared/types.js';
import { config } from '../config.js';
import type {
  DishCacheStore,
  StageBMode,
  StageBVerdict,
} from '../db/cache.js';
import { circleToBoundingBox, haversineMiles } from '../utils/geo.js';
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
  stripHoursModifiers,
} from './dishExpander.js';
import {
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
  restaurantId: number;
  placeId: string; // Temporary `local:<id>` until hydrated to Google Place ID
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
  isVibeQuery: boolean;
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
) => Promise<{ hydeText: string; canonicalTitle: string | null; modelId: string } | null>;

export type StageBClassifyFn = (
  params: StageBClassifyParams,
) => Promise<StageBClassifyResult | null>;

export interface LocalMenuIndexOptions {
  dbPath?: string | null;
  minCoverageRestaurants?: number;
  cohereModelId?: string;
  embedQueryFn?: QueryEmbedFn;
  hydeFn?: HydeExpandFn;
  stageBClassifyFn?: StageBClassifyFn;
}

interface LruHydeEntry {
  hydeText: string;
  canonicalTitle: string | null;
  modelId: string;
  queryVector: Int8Array | null;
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

interface RawJoinedDishRow {
  dish_id: number;
  restaurant_id: number;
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

/**
 * Track 3 Option 4 Tier 0 Local Menu Index Service.
 * Opens the compacted Santa Clara County SQLite menu DB in read-only mode (`node:sqlite`),
 * runs Stage A geo-filtered Dual-FTS5 + pure-Node Int8Array cosine RRF with 7-day HyDE caching,
 * classifies deduplicated dish signatures via cached Stage B listwise LLM judging (fail-closed),
 * groups dishes into `confirmed_menu` and `similar_dish` restaurants, and emits grounded
 * Choice C3 dish filter chips.
 */
export class LocalMenuIndex {
  private db: DatabaseSync | null = null;
  private readonly dbPath: string | null;
  private readonly minCoverageRestaurants: number;
  private readonly cohereModelId: string;
  private readonly embedQueryFn: QueryEmbedFn;
  private readonly hydeFn: HydeExpandFn;
  private readonly stageBClassifyFn: StageBClassifyFn;
  private readonly hydeLru = new Map<string, LruHydeEntry>();
  private readonly stageBLru = new Map<string, LruStageBEntry>();

  private hasEmbeddingsTable = false;
  private hasCjkTable = false;
  private ftsBm25Expr = 'bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0)';
  private ftsVariantColumns = '{raw_name canonical_name native_name}';
  private statusCache: LocalIndexStatus = {
    enabled: false,
    bounds: null,
    restaurantCount: 0,
    dishCount: 0,
    embeddedDishCount: 0,
  };

  constructor(options: LocalMenuIndexOptions = {}) {
    this.dbPath =
      options.dbPath !== undefined ? options.dbPath : config.localMenuDbPath;
    this.minCoverageRestaurants =
      options.minCoverageRestaurants ?? config.localIndexMinCoverageRestaurants;
    this.cohereModelId = options.cohereModelId ?? config.cohereEmbedModelId;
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

    if (this.dbPath && fs.existsSync(this.dbPath)) {
      this.openReadOnly(this.dbPath);
    }
  }

  private openReadOnly(dbPath: string): void {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA cache_size = -65536;'); // ~64 MB page cache
        db.exec('PRAGMA temp_store = MEMORY;');
      } catch {
        // Non-fatal if SQLite restricts pragma in read-only mode
      }

      const tables = db
        .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view')`)
        .all() as Array<{ name: string }>;
      const tableSet = new Set(tables.map((t) => t.name));

      if (!tableSet.has('restaurants') || !tableSet.has('dishes') || !tableSet.has('dishes_fts')) {
        db.close();
        return;
      }

      this.hasEmbeddingsTable = tableSet.has('dish_embeddings');
      this.hasCjkTable = tableSet.has('dishes_fts_cjk');

      // Dynamically detect 9-column enriched dishes_fts vs legacy 6-column dishes_fts
      // so bm25() argument count always matches the table schema.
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
          this.ftsBm25Expr =
            'bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0, 4.5, 3.5, 1.5)';
          this.ftsVariantColumns =
            '{raw_name canonical_name native_name canonical_concept aliases_json}';
        } else if (ftsCols.length === 6) {
          this.ftsBm25Expr =
            'bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0)';
          this.ftsVariantColumns = '{raw_name canonical_name native_name}';
        } else {
          this.ftsBm25Expr = 'bm25(dishes_fts)';
          this.ftsVariantColumns = '{raw_name canonical_name native_name}';
        }
      } catch {
        this.ftsBm25Expr = 'bm25(dishes_fts)';
        this.ftsVariantColumns = '{raw_name canonical_name native_name}';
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
      if (this.hasEmbeddingsTable) {
        const embRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM dish_embeddings`)
          .get() as { cnt: number };
        embeddedDishCount = embRow.cnt ?? 0;
      }

      const restaurantCount = restStats.cnt ?? 0;
      const dishCount = dishRow.cnt ?? 0;

      if (restaurantCount === 0 || dishCount === 0) {
        db.close();
        return;
      }

      // Derive coverage bounding box dynamically from actual indexed restaurants (with ~7 mi edge pad)
      // so expanding the DB to San Mateo, SF, or Alameda works automatically with zero code changes.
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

      this.db = db;
      this.statusCache = {
        enabled: true,
        bounds,
        restaurantCount,
        dishCount,
        embeddedDishCount,
      };

      console.log(
        `[local-menu-index] Loaded read-only SQLite index (${restaurantCount} restaurants, ${dishCount} main dishes, ${embeddedDishCount} embeddings) from ${dbPath}`,
      );
    } catch (err) {
      console.warn(
        `[local-menu-index] Could not open ${dbPath}:`,
        err instanceof Error ? err.message : String(err),
      );
      this.db = null;
    }
  }

  public isAvailable(): boolean {
    return this.db !== null && this.statusCache.enabled;
  }

  public getStatus(): LocalIndexStatus {
    return { ...this.statusCache };
  }

  /**
   * Checks whether (lat, lng) lies within the DB's dynamic coverage bounds
   * AND has at least `minCoverageRestaurants` indexed restaurants nearby.
   */
  public isInIndexedCoverage(
    lat: number,
    lng: number,
    radiusMiles = 5,
  ): boolean {
    const bounds = this.statusCache.bounds;
    if (!this.db || !this.statusCache.enabled || !bounds) return false;

    if (
      lat < bounds.minLat ||
      lat > bounds.maxLat ||
      lng < bounds.minLng ||
      lng > bounds.maxLng
    ) {
      return false;
    }

    const checkRadius = Math.max(radiusMiles, 5);
    const box = circleToBoundingBox(lat, lng, checkRadius);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM restaurants r
         WHERE r.lat IS NOT NULL AND r.lng IS NOT NULL
           AND r.lat BETWEEN ? AND ?
           AND r.lng BETWEEN ? AND ?
           AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND +d.is_addon = 0)`,
      )
      .get(
        box.low.latitude,
        box.high.latitude,
        box.low.longitude,
        box.high.longitude,
      ) as { cnt: number };

    return (row.cnt ?? 0) >= this.minCoverageRestaurants;
  }

  private getFromLru(key: string): LruHydeEntry | null {
    const entry = this.hydeLru.get(key);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > config.hydeCacheTtlMs) {
      this.hydeLru.delete(key);
      return null;
    }
    // Refresh LRU order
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
    // Refresh LRU order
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

  private runFtsLeg(params: {
    queries: string[];
    strictOnlyVariants?: string[];
    lat: number;
    lng: number;
    radiusMiles: number;
    poolSize: number;
  }): {
    rankedDishIds: Array<[number, number]>;
    exactMatchDishIds: Set<number>;
    hydrated: Map<number, { row: RawJoinedDishRow; distMiles: number }>;
  } {
    const db = this.db!;
    const box = circleToBoundingBox(params.lat, params.lng, params.radiusMiles);
    const sqlLimit = params.poolSize * 3;
    const ftsScores = new Map<number, number>();
    const exactMatchDishIds = new Set<number>();
    const hydrated = new Map<number, { row: RawJoinedDishRow; distMiles: number }>();

    const collect = (rows: RawJoinedDishRow[], isStrictAnd: boolean) => {
      for (const row of rows) {
        if (row.lat === null || row.lng === null) continue;
        const distMiles = haversineMiles(params.lat, params.lng, row.lat, row.lng);
        if (distMiles > params.radiusMiles) continue;
        if (isStrictAnd) {
          exactMatchDishIds.add(row.dish_id);
        }
        const prev = ftsScores.get(row.dish_id);
        if (prev === undefined || row.rank < prev) {
          ftsScores.set(row.dish_id, row.rank);
        }
        if (!hydrated.has(row.dish_id)) {
          hydrated.set(row.dish_id, { row, distMiles });
        }
      }
    };

    const geoWhere = `AND d.is_addon = 0 AND r.lat IS NOT NULL AND r.lng IS NOT NULL AND r.lat BETWEEN ? AND ? AND r.lng BETWEEN ? AND ?`;
    const geoParams = [
      box.low.latitude,
      box.high.latitude,
      box.low.longitude,
      box.high.longitude,
    ];

    const runCjkQuery = (cjkTerms: string[], joiner: ' AND ' | ' OR ') => {
      const matchExpr = cjkTerms
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(joiner);
      return db
        .prepare(
          `SELECT
             d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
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
        .all(matchExpr, ...geoParams, sqlLimit) as unknown as RawJoinedDishRow[];
    };

    const runLatinQuery = (matchExpr: string) =>
      db
        .prepare(
          `SELECT
             d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
             r.address, r.city, r.postal_code, r.lat, r.lng, r.phone,
             r.website_url, r.source_type, d.raw_name, d.canonical_name,
             d.native_name, d.category, d.description, d.price_raw,
             d.price_min_cents, d.source_url,
             ${this.ftsBm25Expr} AS rank
           FROM dishes_fts
           JOIN dishes d ON d.id = dishes_fts.rowid
           JOIN restaurants r ON r.id = d.restaurant_id
           WHERE dishes_fts MATCH ?
           ${geoWhere}
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(matchExpr, ...geoParams, sqlLimit) as unknown as RawJoinedDishRow[];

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

    // Pass 1A: Strict AND on primary user queries across all FTS columns
    const primaryQuerySet = new Set(
      params.queries.map((q) => q.trim()).filter(Boolean),
    );
    for (const trimmed of primaryQuerySet) {
      if (this.hasCjkTable && CJK_REGEX.test(trimmed)) {
        const cjkTerms = tokenizeCjkForQuery(trimmed);
        if (cjkTerms.length > 0) {
          collect(runCjkQuery(cjkTerms, ' AND '), true);
        }
      }

      const terms = parseLatinTerms(trimmed);
      if (terms.length > 0) {
        collect(runLatinQuery(terms.map(formatFtsTerm).join(' AND ')), true);
      }
    }

    // Pass 1B: Strict AND on curated exact variants restricted to dish-name/concept columns
    // (prevents broad English aliases like "crab soup" from matching unrelated dish descriptions
    // such as "Pork & Crab Xiao Long Bao — soup dumplings" or "Caldo Marisquero").
    for (const rawVariant of params.strictOnlyVariants ?? []) {
      const trimmed = rawVariant.trim();
      if (!trimmed || primaryQuerySet.has(trimmed)) continue;

      if (this.hasCjkTable && CJK_REGEX.test(trimmed)) {
        const cjkTerms = tokenizeCjkForQuery(trimmed);
        if (cjkTerms.length > 0) {
          collect(runCjkQuery(cjkTerms, ' AND '), true);
        }
      }

      const terms = parseLatinTerms(trimmed);
      if (terms.length > 0) {
        const innerExpr = terms.map(formatFtsTerm).join(' AND ');
        collect(
          runLatinQuery(`${this.ftsVariantColumns} : (${innerExpr})`),
          true,
        );
      }
    }

    // Pass 2: Relaxed OR ONLY on primary queries if strict AND found < 5 dishes
    if (ftsScores.size < 5) {
      for (const rawQ of params.queries) {
        const trimmed = rawQ.trim();
        if (!trimmed) continue;

        if (this.hasCjkTable && CJK_REGEX.test(trimmed)) {
          const cjkTerms = tokenizeCjkForQuery(trimmed);
          if (cjkTerms.length >= 2) {
            collect(runCjkQuery(cjkTerms, ' OR '), false);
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
              runLatinQuery(relaxed.map(formatFtsTerm).join(' OR ')),
              false,
            );
          }
        }
      }
    }

    const rankedDishIds = Array.from(ftsScores.entries())
      .sort((a, b) => a[1] - b[1])
      .slice(0, params.poolSize);

    return { rankedDishIds, exactMatchDishIds, hydrated };
  }

  public async searchLocalIndex(params: {
    query: string;
    dishes?: string[];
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
    if (!this.db || !this.statusCache.enabled) {
      return {
        restaurants: [],
        chips: [],
        canonicalTitle: null,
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
        elapsedMs: 0,
      };
    }

    const cleanedQuery = params.query.trim();
    const hasSelectedDishes = Boolean(params.dishes && params.dishes.length > 0);
    const extracted = extractModifiersFromQuery(cleanedQuery);
    const { strippedQuery: hoursStrippedQuery } = stripHoursModifiers(cleanedQuery);
    const hasCuratedDish =
      !hasSelectedDishes && getCuratedDishVariants(cleanedQuery).length > 0;
    const isVibe =
      !hasSelectedDishes &&
      !hasCuratedDish &&
      looksLikeVibeQuery(normalizeText(hoursStrippedQuery));

    const poolSize = 50;
    const maxStageARows = Math.max(params.maxDishes ?? 60, 120);
    const maxRestaurants = params.maxRestaurants ?? config.localIndexMaxHydrate;
    const rrfK = 60;

    // 1. Stage A Preprocessing & FTS5 (~10 ms): strip hours & ingredient modifiers
    // before FTS5 AND/OR queries so menus omitting modifiers still enter Stage A recall,
    // while keeping curated dish variants as a Stage A recall booster.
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
    const ftsStart = performance.now();
    const ftsWallStart = Date.now();
    const {
      rankedDishIds: ftsRanked,
      exactMatchDishIds,
      hydrated,
    } = this.runFtsLeg({
      queries: ftsQueries,
      strictOnlyVariants: curatedVariants,
      lat: params.lat,
      lng: params.lng,
      radiusMiles: params.radiusMiles,
      poolSize,
    });
    recordSpan(
      'tier0.fts',
      performance.now() - ftsStart,
      'ok',
      {
        radiusMiles: params.radiusMiles,
        hits: ftsRanked.length,
        exactHits: exactMatchDishIds.size,
      },
      ftsWallStart,
    );

    // 2. Check normalized-query HyDE + Cohere search_query cache (LRU -> SQLite 7-day TTL)
    let hydeText: string | null = null;
    let canonicalTitle: string | null = null;
    let queryVector: Int8Array | null = null;
    let hydeCacheHit = false;
    let usedBedrock = false;

    const embedQueryText = hasSelectedDishes
      ? ftsQueries.join(' ')
      : isVibe
        ? hoursStrippedQuery
        : extracted.baseQuery;
    const normEmbedQuery = normalizeText(embedQueryText);

    const canUseVectors =
      this.hasEmbeddingsTable && this.statusCache.embeddedDishCount > 0;
    const needsHyde = isVibe || ftsRanked.length < 5;
    const cacheKey = `${isVibe ? 'vibe' : 'dish'}::${needsHyde ? 'hyde' : 'raw'}::${this.cohereModelId}::${normEmbedQuery}`;

    if (canUseVectors && embedQueryText && !params.signal?.aborted) {
      if (!params.refresh) {
        const lruHit = this.getFromLru(cacheKey);
        if (lruHit) {
          hydeText = lruHit.hydeText;
          canonicalTitle = lruHit.canonicalTitle;
          queryVector = lruHit.queryVector;
          hydeCacheHit = true;
          recordSpan(needsHyde ? 'tier0.hyde' : 'tier0.embed', 0, 'cache_hit', {
            layer: 'lru',
            needsHyde,
          });
        } else {
          const dbHit = await params.cache.getHydeEntry(
            cacheKey,
            config.hydeCacheTtlMs,
          );
          if (dbHit && dbHit.queryVector) {
            hydeText = dbHit.hydeText;
            canonicalTitle = dbHit.canonicalTitle;
            queryVector = dbHit.queryVector;
            hydeCacheHit = true;
            recordSpan(needsHyde ? 'tier0.hyde' : 'tier0.embed', 0, 'cache_hit', {
              layer: 'sqlite',
              needsHyde,
            });
            this.setInLru(cacheKey, {
              hydeText: dbHit.hydeText,
              canonicalTitle: dbHit.canonicalTitle,
              modelId: dbHit.modelId,
              queryVector: dbHit.queryVector,
              createdAt: dbHit.createdAt,
            });
          }
        }
      }

      // On cache miss, invoke HyDE (for vibes / sparse FTS) + Cohere search_query embedder
      if (!queryVector && !params.skipLlm && !params.signal?.aborted) {
        let textToEmbed = embedQueryText;
        if (needsHyde) {
          const hydeStart = performance.now();
          const hydeWallStart = Date.now();
          const hydeRes = await this.hydeFn(embedQueryText, params.signal);
          recordSpan(
            'tier0.hyde',
            performance.now() - hydeStart,
            params.signal?.aborted ? 'aborted' : hydeRes?.hydeText ? 'ok' : 'error',
            { layer: 'bedrock', isVibe },
            hydeWallStart,
          );
          if (hydeRes?.hydeText) {
            hydeText = hydeRes.hydeText;
            canonicalTitle = hydeRes.canonicalTitle;
            textToEmbed = `${embedQueryText}. ${hydeRes.hydeText}`;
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
            const storedText = hydeText ?? embedQueryText;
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

    // 3. Pure-Node Int8Array cosine scan over geo-filtered dish_embeddings
    const vectorRanked: Array<{ dish_id: number; score: number; distMiles: number }> = [];
    const usedVector = Boolean(queryVector && queryVector.length > 0);
    if (usedVector && queryVector) {
      const vecStart = performance.now();
      const vecWallStart = Date.now();
      const qNorm = computeL2NormInt8(queryVector);
      if (qNorm > 0) {
        const box = circleToBoundingBox(
          params.lat,
          params.lng,
          params.radiusMiles,
        );

        // Two-step geo pre-filter:
        // 1) Resolve exact in-circle restaurant IDs once via idx_restaurants_lat_lng + Haversine.
        // 2) Stream matching dish_embeddings via stmt.iterate() in bounded ID chunks with `+d.is_addon = 0`
        //    so SQLite uses idx_dishes_restaurant (never idx_dishes_addon) and peak RSS stays flat on t4g.small.
        const candidateRests = this.db
          .prepare(
            `SELECT id, lat, lng
             FROM restaurants
             WHERE lat IS NOT NULL AND lng IS NOT NULL
               AND lat BETWEEN ? AND ?
               AND lng BETWEEN ? AND ?`,
          )
          .all(
            box.low.latitude,
            box.high.latitude,
            box.low.longitude,
            box.high.longitude,
          ) as Array<{ id: number; lat: number; lng: number }>;

        const distByRestId = new Map<number, number>();
        for (const r of candidateRests) {
          const distMiles = haversineMiles(params.lat, params.lng, r.lat, r.lng);
          if (distMiles <= params.radiusMiles) {
            distByRestId.set(r.id, distMiles);
          }
        }

        const inCircleIds = Array.from(distByRestId.keys());
        const CHUNK_SIZE = 500;
        let minTopScore = 0.05;

        for (let offset = 0; offset < inCircleIds.length; offset += CHUNK_SIZE) {
          const chunk = inCircleIds.slice(offset, offset + CHUNK_SIZE);
          const stmt = this.db.prepare(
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
            if (sim > 0.05 && (vectorRanked.length < poolSize || sim >= minTopScore)) {
              const distMiles =
                distByRestId.get(row.restaurant_id) ?? params.radiusMiles;
              vectorRanked.push({ dish_id: row.dish_id, score: sim, distMiles });
              if (vectorRanked.length >= poolSize * 4) {
                vectorRanked.sort((a, b) => b.score - a.score);
                vectorRanked.length = poolSize;
                minTopScore = Math.max(0.05, vectorRanked[poolSize - 1].score);
              }
            }
          }
        }

        vectorRanked.sort((a, b) => b.score - a.score);
        if (vectorRanked.length > poolSize) {
          vectorRanked.length = poolSize;
        }

        const missingIds = vectorRanked
          .map((v) => v.dish_id)
          .filter((id) => !hydrated.has(id));
        if (missingIds.length > 0) {
          const rows = this.db
            .prepare(
              `SELECT
                 d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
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
            hydrated.set(row.dish_id, { row, distMiles });
          }
        }
      }
      recordSpan(
        'tier0.vector_scan',
        performance.now() - vecStart,
        'ok',
        { hits: vectorRanked.length, radiusMiles: params.radiusMiles },
        vecWallStart,
      );
    }

    // 4. Stage A Reciprocal Rank Fusion (k = 60) -> dedupe top-40 unique dish signatures
    const rrfByDish = new Map<
      number,
      { rrf: number; vecScore: number | null }
    >();
    const exactMatchBonus = !isVibe ? 1 / (rrfK + 1) : 0;
    for (let i = 0; i < ftsRanked.length; i++) {
      const [dishId] = ftsRanked[i];
      const bonus = exactMatchDishIds.has(dishId) ? exactMatchBonus : 0;
      rrfByDish.set(dishId, { rrf: 1 / (rrfK + i + 1) + bonus, vecScore: null });
    }
    for (let i = 0; i < vectorRanked.length; i++) {
      const v = vectorRanked[i];
      const contrib = 1 / (rrfK + i + 1);
      const existing = rrfByDish.get(v.dish_id);
      if (existing) {
        existing.rrf += contrib;
        existing.vecScore = v.score;
      } else {
        rrfByDish.set(v.dish_id, { rrf: contrib, vecScore: v.score });
      }
    }

    const rrfCandidates = Array.from(rrfByDish.entries())
      .map(([dishId, scores]) => ({
        dishId,
        isStrictAnd: exactMatchDishIds.has(dishId),
        rrf: scores.rrf,
        vecScore: scores.vecScore,
        entry: hydrated.get(dishId),
      }))
      .filter(
        (
          item,
        ): item is {
          dishId: number;
          isStrictAnd: boolean;
          rrf: number;
          vecScore: number | null;
          entry: { row: RawJoinedDishRow; distMiles: number };
        } => Boolean(item.entry),
      )
      .sort((a, b) => {
        if (Math.abs(b.rrf - a.rrf) > 1e-9) return b.rrf - a.rrf;
        const vecDiff = (b.vecScore ?? -1) - (a.vecScore ?? -1);
        if (Math.abs(vecDiff) > 1e-9) return vecDiff;
        return a.entry.distMiles - b.entry.distMiles;
      });

    // Deduplicate Stage A candidates by normalized content signature hash (cap 40 unique signatures,
    // covering 60-100+ raw dish rows in a single Stage B classifier call).
    const signatureCandidates = new Map<string, StageBCandidateInput>();
    const stageARows: Array<{
      dishId: number;
      isStrictAnd: boolean;
      rrf: number;
      vecScore: number | null;
      signatureHash: string;
      entry: { row: RawJoinedDishRow; distMiles: number };
    }> = [];

    for (const item of rrfCandidates) {
      if (stageARows.length >= maxStageARows) break;
      const { row } = item.entry;
      const sigHash = computeDishSignatureHash({
        rawName: row.raw_name,
        canonicalName: row.canonical_name,
        category: row.category,
        description: row.description,
      });

      if (!signatureCandidates.has(sigHash)) {
        if (signatureCandidates.size >= STAGE_B_MAX_SIGNATURES) {
          continue;
        }
        signatureCandidates.set(sigHash, {
          id: String(signatureCandidates.size + 1),
          signatureHash: sigHash,
          rawName: row.raw_name,
          canonicalName: row.canonical_name,
          nativeName: row.native_name,
          category: row.category,
          description: row.description,
        });
      }

      stageARows.push({ ...item, signatureHash: sigHash });
    }

    // 5. Stage B Listwise LLM Classifier (LRU -> SQLite 7-day TTL -> Bedrock, FAIL-CLOSED)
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
      hydeUsed: Boolean(hydeText),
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

    // 6. Per-restaurant grouping:
    // - Restaurants with >= 1 `exact` dish get `matchTier: 'confirmed_menu'` and ONLY keep `exact` dishes.
    // - Restaurants with only `similar` dishes get `matchTier: 'similar_dish'`.
    // - Restaurants with only `reject` dishes are excluded.
    interface RestaurantBucket {
      baseRow: RawJoinedDishRow;
      distMiles: number;
      exactItems: ClassifiedDishRow[];
      similarItems: ClassifiedDishRow[];
    }
    const buckets = new Map<number, RestaurantBucket>();

    for (const item of classifiedDishes) {
      const { row, distMiles } = item.entry;
      if (row.lat === null || row.lng === null) continue;
      let bucket = buckets.get(row.restaurant_id);
      if (!bucket) {
        bucket = {
          baseRow: row,
          distMiles,
          exactItems: [],
          similarItems: [],
        };
        buckets.set(row.restaurant_id, bucket);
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
      const { baseRow, distMiles } = bucket;
      restaurantPool.push({
        restaurantId: baseRow.restaurant_id,
        placeId: `local:${baseRow.restaurant_id}`,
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
    const rankedRestaurants = restaurantPool
      .sort((a, b) => {
        if (a.matchTier !== b.matchTier) {
          return a.matchTier === 'confirmed_menu' ? -1 : 1;
        }
        const scoreA =
          a.bestRrfScore + Math.min(2, a.matchedDishes.length - 1) * 0.002;
        const scoreB =
          b.bestRrfScore + Math.min(2, b.matchedDishes.length - 1) * 0.002;
        if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
        return a.distanceMiles - b.distanceMiles;
      })
      .slice(0, maxRestaurants);

    const confirmedRestaurantCount = rankedRestaurants.filter(
      (r) => r.matchTier === 'confirmed_menu',
    ).length;
    const similarRestaurantCount = rankedRestaurants.filter(
      (r) => r.matchTier === 'similar_dish',
    ).length;

    // 7. Build grounded dish filter chips (Choice C3) from confirmed_menu restaurants only
    // (falling back to similar_dish only when confirmed_menu is empty)
    const chips = buildGroundedDishChips(rankedRestaurants);

    return {
      restaurants: rankedRestaurants,
      chips,
      canonicalTitle,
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
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

function formatCityTitle(city: string): string {
  const cleaned = city.trim();
  if (!cleaned) return 'San Jose';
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
