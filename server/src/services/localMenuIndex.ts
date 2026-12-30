import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type {
  GroundedDishChip,
  LocalIndexBounds,
  LocalIndexStatus,
  MatchedMenuDish,
} from '../../../shared/types.js';
import { config } from '../config.js';
import type { DishCacheStore } from '../db/cache.js';
import { circleToBoundingBox, haversineMiles } from '../utils/geo.js';
import { canonicalKey, normalizeText } from '../utils/text.js';
import {
  embedQueryCohereInt8,
  generateHydeQueryExpansion,
  isBedrockConfigured,
} from './bedrock.js';
import { getCuratedDishVariants } from './dishExpander.js';

export const SANTA_CLARA_COUNTY_BOUNDS: LocalIndexBounds = {
  minLat: 36.89,
  maxLat: 37.49,
  minLng: -122.21,
  maxLng: -121.2,
};

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CJK_RUN_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

// Guards non-noodle exact dish queries (e.g. "súp cua") from matching noodle soups
// (e.g. Bún Riêu, Bún Bò Huế, Bánh Canh Cua, Mì Tôm Cua, Phở) via OR or vector similarity.
const NOODLE_CONFLICT_REGEX =
  /\b(bun\s+(?:bo|rieu|dau|mam|cha|thit|oc|ca|mang|tom|thang)|banh\s+canh|mi\s+(?:tom|quang|xao|vit|hoanh|xa|bo|ga|hai)|mien|hu\s+tieu|pho|ramen|udon|vermicelli|noodle|noodles)\b/i;

function formatFtsTerm(term: string): string {
  // Avoid prefix-matching short 2-3 char tokens (e.g. "cua"* matching "cuatro", "pho"* matching "photo")
  return term.length >= 4 ? `"${term}"*` : `"${term}"`;
}

function countWholeWordMatches(normText: string, terms: string[]): number {
  if (!normText || terms.length === 0) return 0;
  let count = 0;
  for (const term of terms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, 'i');
    if (rx.test(normText)) count += 1;
  }
  return count;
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

export interface LocalMenuIndexOptions {
  dbPath?: string | null;
  minCoverageRestaurants?: number;
  cohereModelId?: string;
  embedQueryFn?: QueryEmbedFn;
  hydeFn?: HydeExpandFn;
}

interface LruHydeEntry {
  hydeText: string;
  canonicalTitle: string | null;
  modelId: string;
  queryVector: Int8Array | null;
  createdAt: number;
}

const MAX_LRU_ENTRIES = 256;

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
 * runs geo-filtered Dual-FTS5 + pure-Node Int8Array cosine RRF with 7-day HyDE caching,
 * groups top-60 dishes into restaurants with top 1-3 matched items, and emits grounded
 * Choice C3 dish filter chips.
 */
export class LocalMenuIndex {
  private db: DatabaseSync | null = null;
  private readonly dbPath: string | null;
  private readonly minCoverageRestaurants: number;
  private readonly cohereModelId: string;
  private readonly embedQueryFn: QueryEmbedFn;
  private readonly hydeFn: HydeExpandFn;
  private readonly hydeLru = new Map<string, LruHydeEntry>();

  private hasEmbeddingsTable = false;
  private hasCjkTable = false;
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
   *
   * Uses a bounded 5-mile Haversine probe around `(lat, lng)` (rather than scaling
   * up to wide search radii like 15 mi or relying on square bbox corners) so unindexed
   * gaps between two indexed counties (e.g. San Mateo between SF & SCC, or Oakland across
   * the Bay) cleanly fall back to the live pipeline instead of starving local results.
   */
  public isInIndexedCoverage(
    lat: number,
    lng: number,
    _radiusMiles = 5,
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

    const probeRadiusMiles = 5;
    const box = circleToBoundingBox(lat, lng, probeRadiusMiles);
    const stmt = this.db.prepare(
      `SELECT r.lat, r.lng
       FROM restaurants r
       WHERE r.lat IS NOT NULL AND r.lng IS NOT NULL
         AND r.lat BETWEEN ? AND ?
         AND r.lng BETWEEN ? AND ?
         AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND +d.is_addon = 0)`,
    );

    let nearbyCount = 0;
    for (const rawRow of stmt.iterate(
      box.low.latitude,
      box.high.latitude,
      box.low.longitude,
      box.high.longitude,
    )) {
      const row = rawRow as { lat: number; lng: number };
      if (haversineMiles(lat, lng, row.lat, row.lng) <= probeRadiusMiles) {
        nearbyCount++;
        if (nearbyCount >= this.minCoverageRestaurants) {
          return true;
        }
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
             bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0) AS rank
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
        rawQ.replace(CJK_RUN_REGEX, ' ').trim(),
      );
      if (!latinPart) return [];
      return latinPart
        .split(/\s+/)
        .map((t) => t.replace(/[^\p{L}\p{N}]+/gu, ''))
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

    // Pass 1B: Strict AND on curated exact variants restricted to dish-name columns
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
          runLatinQuery(`{raw_name canonical_name native_name} : (${innerExpr})`),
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
        elapsedMs: 0,
      };
    }

    const cleanedQuery = params.query.trim();
    const normQuery = normalizeText(cleanedQuery);
    const isVibe = !params.dishes?.length && looksLikeVibeQuery(normQuery);
    const poolSize = 50;
    const maxDishes = params.maxDishes ?? 60;
    const maxRestaurants = params.maxRestaurants ?? config.localIndexMaxHydrate;
    const rrfK = 60;

    // 1. Run FTS5 immediately (~10 ms), including curated exact dish variants for non-vibe queries
    const ftsQueries =
      params.dishes && params.dishes.length > 0 ? params.dishes : [cleanedQuery];
    const curatedVariants = !isVibe
      ? Array.from(
          new Set(ftsQueries.flatMap((q) => getCuratedDishVariants(q))),
        )
      : [];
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

    // 2. Check normalized-query HyDE + Cohere search_query cache (LRU -> SQLite 7-day TTL)
    let hydeText: string | null = null;
    let canonicalTitle: string | null = null;
    let queryVector: Int8Array | null = null;
    let hydeCacheHit = false;
    let usedBedrock = false;

    const canUseVectors =
      this.hasEmbeddingsTable && this.statusCache.embeddedDishCount > 0;
    const cacheKey = `${isVibe ? 'vibe' : 'dish'}::${this.cohereModelId}::${normQuery}`;

    if (canUseVectors && cleanedQuery && !params.signal?.aborted) {
      if (!params.refresh) {
        const lruHit = this.getFromLru(cacheKey);
        if (lruHit) {
          hydeText = lruHit.hydeText;
          canonicalTitle = lruHit.canonicalTitle;
          queryVector = lruHit.queryVector;
          hydeCacheHit = true;
        } else {
          const dbHit = await params.cache.getHydeEntry(
            cacheKey,
            config.hydeCacheTtlMs,
          );
          if (dbHit && dbHit.queryVector) {
            hydeText = dbHit.hydeText;
            queryVector = dbHit.queryVector;
            hydeCacheHit = true;
            this.setInLru(cacheKey, {
              hydeText: dbHit.hydeText,
              canonicalTitle: null,
              modelId: dbHit.modelId,
              queryVector: dbHit.queryVector,
              createdAt: dbHit.createdAt,
            });
          }
        }
      }

      // On cache miss, invoke HyDE (for vibes / sparse FTS) + Cohere search_query embedder
      const needsHyde = isVibe || ftsRanked.length < 5;
      if (!queryVector && !params.skipLlm && !params.signal?.aborted) {
        let textToEmbed = cleanedQuery;
        if (needsHyde) {
          const hydeRes = await this.hydeFn(cleanedQuery, params.signal);
          if (hydeRes?.hydeText) {
            hydeText = hydeRes.hydeText;
            canonicalTitle = hydeRes.canonicalTitle;
            textToEmbed = `${cleanedQuery}. ${hydeRes.hydeText}`;
            usedBedrock = true;
          }
        }

        if (!params.signal?.aborted) {
          const emb = await this.embedQueryFn(textToEmbed, params.signal);
          if (emb && emb.vector.length > 0) {
            queryVector = emb.vector;
            usedBedrock = true;
            const storedText = hydeText ?? cleanedQuery;
            this.setInLru(cacheKey, {
              hydeText: storedText,
              canonicalTitle,
              modelId: this.cohereModelId,
              queryVector,
              createdAt: Date.now(),
            });
            await params.cache.setHydeEntry(cacheKey, {
              hydeText: storedText,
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
    }

    // 4. Reciprocal Rank Fusion (k = 60) -> top-60 dishes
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

    const queryAllowsNoodles = [...ftsQueries, ...curatedVariants].some((q) =>
      NOODLE_CONFLICT_REGEX.test(normalizeText(q)),
    );
    const significantQueryTerms = Array.from(
      new Set(
        ftsQueries
          .flatMap((q) =>
            normalizeText(q)
              .split(/\s+/)
              .filter(
                (t) => t.length >= 2 && !LOCAL_FTS_STOP_WORDS.has(t),
              ),
          ),
      ),
    );

    const topDishes = Array.from(rrfByDish.entries())
      .map(([dishId, scores]) => ({
        dishId,
        isExact: exactMatchDishIds.has(dishId),
        rrf: scores.rrf,
        vecScore: scores.vecScore,
        entry: hydrated.get(dishId),
      }))
      .filter(
        (
          item,
        ): item is {
          dishId: number;
          isExact: boolean;
          rrf: number;
          vecScore: number | null;
          entry: { row: RawJoinedDishRow; distMiles: number };
        } => {
          if (!item.entry) return false;
          if (isVibe) return true;

          const { row } = item.entry;
          const normDishName = normalizeText(
            `${row.raw_name} ${row.canonical_name} ${row.native_name ?? ''}`,
          );

          // Reject obvious noodle-dish category mismatches on non-noodle exact dish queries
          if (!queryAllowsNoodles && NOODLE_CONFLICT_REGEX.test(normDishName)) {
            return false;
          }

          if (item.isExact) return true;

          // For non-exact dishes on exact dish queries, require multi-term lexical overlap
          // or strong semantic similarity so relaxed OR / low-cosine tail noise doesn't leak in.
          if (significantQueryTerms.length === 0) {
            return item.vecScore !== null && item.vecScore >= 0.58;
          }
          const matchedTerms = countWholeWordMatches(
            normDishName,
            significantQueryTerms,
          );
          if (matchedTerms >= 2) return true;
          if (
            item.vecScore !== null &&
            item.vecScore >= 0.58 &&
            (matchedTerms >= 1 || item.vecScore >= 0.68)
          ) {
            return true;
          }
          return false;
        },
      )
      .sort((a, b) => {
        if (Math.abs(b.rrf - a.rrf) > 1e-9) return b.rrf - a.rrf;
        const vecDiff = (b.vecScore ?? -1) - (a.vecScore ?? -1);
        if (Math.abs(vecDiff) > 1e-9) return vecDiff;
        return a.entry.distMiles - b.entry.distMiles;
      })
      .slice(0, maxDishes);

    // 5. Group top dishes by restaurant (dedupe by raw/canonical/native name, keep top 1-3 per restaurant)
    const byRestaurant = new Map<
      number,
      LocalMatchedRestaurant & {
        seenDishKeys: Set<string>;
        hasExactMatch: boolean;
      }
    >();

    for (const item of topDishes) {
      const { row, distMiles } = item.entry;
      if (row.lat === null || row.lng === null) continue;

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

      let rest = byRestaurant.get(row.restaurant_id);
      if (!rest) {
        rest = {
          restaurantId: row.restaurant_id,
          placeId: `local:${row.restaurant_id}`,
          name: row.restaurant_name,
          address: row.address,
          city: formatCityTitle(row.city),
          postalCode: row.postal_code,
          lat: row.lat,
          lng: row.lng,
          phone: row.phone,
          websiteUrl: row.website_url,
          sourceType: row.source_type,
          distanceMiles: distMiles,
          bestRrfScore: item.rrf,
          bestVectorScore: item.vecScore,
          matchedDishes: [],
          clusterLabels: new Map<string, string>(),
          seenDishKeys: new Set<string>(),
          hasExactMatch: item.isExact,
        };
        byRestaurant.set(row.restaurant_id, rest);
      } else if (item.isExact) {
        rest.hasExactMatch = true;
      }

      // On exact dish queries, once a restaurant already has exact matches,
      // do not pad its card with weaker non-exact secondary dishes.
      if (!isVibe && rest.hasExactMatch && !item.isExact) {
        continue;
      }

      const isDuplicate = dishKeys.some((k) => rest!.seenDishKeys.has(k));
      if (rest.matchedDishes.length < 3 && !isDuplicate) {
        for (const k of dishKeys) rest.seenDishKeys.add(k);
        rest.matchedDishes.push({
          dishId: row.dish_id,
          name: row.raw_name,
          canonicalName: row.canonical_name,
          nativeName: row.native_name,
          price: row.price_raw,
          description: row.description,
          sourceUrl: row.source_url,
          clusterKey,
        });
        if (!rest.clusterLabels.has(clusterKey)) {
          rest.clusterLabels.set(clusterKey, displayLabel);
        }
      }
    }

    let restaurantPool = Array.from(byRestaurant.values());
    if (!isVibe) {
      const exactRestaurantCount = restaurantPool.filter(
        (r) => r.hasExactMatch,
      ).length;
      if (exactRestaurantCount >= config.localIndexMinMatches) {
        restaurantPool = restaurantPool.filter(
          (r) =>
            r.hasExactMatch ||
            (r.bestVectorScore !== null && r.bestVectorScore >= 0.62),
        );
      }
    }

    const rankedRestaurants = restaurantPool
      .sort((a, b) => {
        const scoreA = a.bestRrfScore + Math.min(2, a.matchedDishes.length - 1) * 0.002;
        const scoreB = b.bestRrfScore + Math.min(2, b.matchedDishes.length - 1) * 0.002;
        if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
        return a.distanceMiles - b.distanceMiles;
      })
      .slice(0, maxRestaurants)
      .map(
        ({ seenDishKeys: _ignored, hasExactMatch: _exactIgnored, ...rest }) =>
          rest,
      );

    // 6. Build grounded dish filter chips (Choice C3) strictly from returned restaurants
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
      totalDishesMatched: topDishes.length,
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
  if (!cleaned) return '';
  return cleaned
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
}

/**
 * Builds Choice C3 grounded dish filter chips from returned local restaurants.
 * Every chip is guaranteed to match at least 1 returned restaurant (`placeIds.length >= 1`).
 */
export function buildGroundedDishChips(
  restaurants: LocalMatchedRestaurant[],
  maxChips = 8,
): GroundedDishChip[] {
  if (restaurants.length === 0) return [];

  const clusters = new Map<
    string,
    {
      labelVotes: Map<string, number>;
      placeIds: Set<string>;
      dishIds: Set<number>;
      bestRrf: number;
    }
  >();

  for (const r of restaurants) {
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
