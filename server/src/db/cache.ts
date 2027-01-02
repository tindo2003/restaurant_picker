import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpeningPeriod } from '../../../shared/hours.js';
import type {
  DishEvidence,
  DishExpansion,
  GeocodeResult,
  PriceLevel,
} from '../../../shared/types.js';
import { config, DEFAULT_MENU_SHARD_ID } from '../config.js';
import { recordCacheLookup } from '../telemetry/context.js';
import { queryRequestsVegetarianOrVegan } from '../utils/dietaryContext.js';
import { canonicalKey, normalizeText } from '../utils/text.js';

export { DEFAULT_MENU_SHARD_ID };

export type RestaurantLinkKey = string | number;

const SHARD_KEY_PREFIX_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function formatPlaceLinkKey(
  shardId: string,
  restaurantId: number,
): string {
  const cleanShard = shardId.trim().toLowerCase();
  if (!cleanShard || !SHARD_KEY_PREFIX_REGEX.test(cleanShard)) {
    throw new Error(`Invalid menu shard ID: "${shardId}"`);
  }
  return `${cleanShard}:${restaurantId}`;
}

export function normalizePlaceLinkKey(
  key: RestaurantLinkKey,
  defaultShardId = DEFAULT_MENU_SHARD_ID,
): string {
  if (typeof key === 'number') {
    return formatPlaceLinkKey(defaultShardId, key);
  }
  const trimmed = key.trim();
  if (!trimmed) {
    throw new Error('Restaurant place link key must be non-empty.');
  }
  const sep = trimmed.indexOf(':');
  if (sep === -1) {
    const cleanDefault = defaultShardId.trim().toLowerCase();
    if (!cleanDefault || !SHARD_KEY_PREFIX_REGEX.test(cleanDefault)) {
      throw new Error(`Invalid menu shard ID: "${defaultShardId}"`);
    }
    return `${cleanDefault}:${trimmed}`;
  }
  const rawShard = trimmed.slice(0, sep);
  const cleanShard = rawShard.trim().toLowerCase();
  const restId = trimmed.slice(sep + 1).trim();
  if (!cleanShard || !SHARD_KEY_PREFIX_REGEX.test(cleanShard)) {
    throw new Error(`Invalid menu shard ID: "${rawShard}"`);
  }
  if (!restId) {
    throw new Error('Restaurant place link key must include a restaurant ID.');
  }
  return `${cleanShard}:${restId}`;
}

export function parsePlaceLinkKey(key: string): {
  shardId: string;
  indexerRestaurantId: number;
} {
  const sep = key.indexOf(':');
  if (sep === -1) {
    return {
      shardId: DEFAULT_MENU_SHARD_ID,
      indexerRestaurantId: Number.parseInt(key, 10) || 0,
    };
  }
  return {
    shardId: key.slice(0, sep),
    indexerRestaurantId: Number.parseInt(key.slice(sep + 1), 10) || 0,
  };
}

export interface CachedPlaceReview {
  text: string;
  publishTime: string | null;
  authorName: string | null;
}

export interface CachedPlace {
  placeId: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  rating: number | null;
  ratingCount: number;
  priceLevel: PriceLevel;
  isOpenNow: boolean | null;
  todayHours: string | null;
  weekdayDescriptions?: string[] | null;
  openingPeriods?: OpeningPeriod[] | null;
  utcOffsetMinutes?: number | null;
  websiteUri: string | null;
  googleMapsUri: string;
  cuisineLabel: string;
  businessStatus?: string | null;
  reviews: CachedPlaceReview[];
  updatedAt: number;
}

export interface CachedHydeEntry {
  hydeText: string;
  canonicalTitle: string | null;
  modelId: string;
  queryVector: Int8Array | null;
  createdAt: number;
}

export interface RestaurantPlaceLink {
  restaurantKey: string;
  shardId: string;
  indexerRestaurantId: number;
  googlePlaceId: string;
  matchedAt: number;
}

export type StageBMode = 'dish' | 'vibe';
export type StageBVerdict = 'exact' | 'similar' | 'reject';

export interface CachedStageBVerdict {
  verdict: StageBVerdict;
  modelId: string;
  createdAt: number;
}

export interface TelemetryDishSnapshot {
  restaurant: string;
  dish: string;
  tier: string;
}

export interface SearchTelemetryInput {
  searchId: string;
  tabSessionHash?: string | null;
  query: string;
  lat: number;
  lng: number;
  requestedRadiusMiles: number;
  effectiveRadiusMiles: number;
  widened: boolean;
  searchSource: 'local_index' | 'live_pipeline' | 'mock';
  confirmedCount: number;
  mentionedCount: number;
  similarCount: number;
  stageBOmissions: number;
  elapsedMs: number;
  bedrockCalls: number;
  placesCalls: number;
  estimatedCostUsd: number;
  topDishes: TelemetryDishSnapshot[];
}

export interface SearchTelemetryRecord {
  searchId: string;
  query: string;
  normalizedQuery: string;
  latRounded: number;
  lngRounded: number;
  requestedRadiusMiles: number;
  effectiveRadiusMiles: number;
  widened: boolean;
  searchSource: string;
  confirmedCount: number;
  mentionedCount: number;
  similarCount: number;
  stageBOmissions: number;
  elapsedMs: number;
  bedrockCalls: number;
  placesCalls: number;
  estimatedCostUsd: number;
  isReformulation: boolean;
  clickCount: number;
  topDishes: TelemetryDishSnapshot[];
  createdAt: number;
}

export interface TelemetryClickInput {
  searchId: string;
  targetType: 'menu' | 'maps' | 'card';
  placeId: string;
  restaurantName?: string | null;
  dishName?: string | null;
  tier?: string | null;
}

/**
 * Rounds coordinates to 0.01° (~1.1 km) before storing in search_telemetry
 * to avoid persisting precise user locations.
 */
export function roundCoordForPrivacy(coord: number): number {
  return Math.round(coord * 100) / 100;
}

export interface DishCacheStore {
  readonly backend: 'sqlite';
  getDishExpansion(
    rawQuery: string,
    ignoreTtl?: boolean,
  ): Promise<DishExpansion | null>;
  setDishExpansion(rawQuery: string, expansion: DishExpansion): Promise<void>;
  getPlace(
    placeId: string,
    ignoreTtl?: boolean,
    customTtlMs?: number,
  ): Promise<CachedPlace | null>;
  upsertPlace(place: CachedPlace): Promise<void>;
  getVerification(
    placeId: string,
    canonicalDish: string,
    modifiers?: string[],
  ): Promise<DishEvidence | null>;
  setVerification(
    placeId: string,
    canonicalDish: string,
    evidence: DishEvidence,
    modifiers?: string[],
  ): Promise<void>;
  getCandidatePool<T>(poolKey: string): Promise<T[] | null>;
  setCandidatePool<T>(poolKey: string, candidates: T[]): Promise<void>;
  getGeocode(query: string): Promise<GeocodeResult | null>;
  setGeocode(query: string, result: GeocodeResult): Promise<void>;
  getHydeEntry(
    queryKey: string,
    ttlMs?: number,
  ): Promise<CachedHydeEntry | null>;
  setHydeEntry(
    queryKey: string,
    entry: {
      hydeText: string;
      canonicalTitle?: string | null;
      modelId: string;
      queryVector: Int8Array | null;
    },
  ): Promise<void>;
  getPlaceLink(key: RestaurantLinkKey): Promise<RestaurantPlaceLink | null>;
  setPlaceLink(key: RestaurantLinkKey, googlePlaceId: string): Promise<void>;
  deletePlaceLinksForShard(shardId: string): Promise<number>;
  getRestaurantKeysByGooglePlaceId(googlePlaceId: string): string[];
  getRestaurantKeysByGooglePlaceIds(
    googlePlaceIds: string[],
  ): Map<string, string[]>;
  getStageBVerdicts(
    normalizedQuery: string,
    mode: StageBMode,
    signatureHashes: string[],
    ttlMs?: number,
  ): Promise<Map<string, CachedStageBVerdict>>;
  setStageBVerdicts(
    normalizedQuery: string,
    mode: StageBMode,
    entries: Array<{
      dishSignatureHash: string;
      verdict: StageBVerdict;
      modelId: string;
    }>,
  ): Promise<void>;
  recordSearchTelemetry(input: SearchTelemetryInput): { isReformulation: boolean };
  recordTelemetryClick(input: TelemetryClickInput): void;
  getTelemetryRowsForExport(
    sinceMs: number,
    limit?: number,
    untilMs?: number,
  ): SearchTelemetryRecord[];
  pruneExpiredRows(telemetryRetentionDays?: number): number;
  close(): void;
}

// Must stay aligned with UNMATCHED_PLACE_LINK_SENTINEL & CLOSED_PERMANENTLY_LINK_PREFIX
// in services/placesHydrator.ts (kept local here to avoid a circular dependency).
const UNMATCHED_PLACE_LINK_SENTINEL = '__UNMATCHED__';
const CLOSED_PERMANENTLY_LINK_PREFIX = '__CLOSED_PERMANENTLY__';

function isPlaceLinkSentinel(googlePlaceId: string): boolean {
  return (
    googlePlaceId === UNMATCHED_PLACE_LINK_SENTINEL ||
    googlePlaceId === CLOSED_PERMANENTLY_LINK_PREFIX ||
    googlePlaceId.startsWith(`${CLOSED_PERMANENTLY_LINK_PREFIX}:`)
  );
}

export const HOURS_ONLY_MODIFIERS: ReadonlySet<string> = new Set([
  'open_late',
  'late_night',
  'after_midnight',
]);

export function isHoursOnlyModifier(modifier: string): boolean {
  return HOURS_ONLY_MODIFIERS.has(canonicalKey(modifier));
}

export function buildDishKey(canonicalDish: string, modifiers: string[]): string {
  const base = canonicalKey(canonicalDish);
  const modTokens = [...modifiers]
    .map((m) => canonicalKey(m))
    .filter((m) => Boolean(m) && !HOURS_ONLY_MODIFIERS.has(m));
  if (queryRequestsVegetarianOrVegan(canonicalDish, modifiers)) {
    modTokens.push('vegq');
  }
  const modKey = Array.from(new Set(modTokens)).sort().join('+');
  return modKey ? `${base}__${modKey}` : base;
}

/**
 * Node built-in SQLite cache store used for production (EC2), local dev,
 * and offline unit tests (:memory:).
 */
export class DishCacheDb implements DishCacheStore {
  readonly backend = 'sqlite' as const;
  private db: DatabaseSync;
  private ttlMs: number;
  private negativeTtlMs: number;
  private candidatePoolTtlMs: number;
  private now: () => number;
  private defaultShardId: string;
  private readonly isFileBacked: boolean;

  constructor(
    dbPath = config.dbPath,
    ttlMs = config.cacheTtlMs,
    negativeTtlMs = config.negativeCacheTtlMs,
    candidatePoolTtlMs = config.candidatePoolTtlMs,
    now: () => number = Date.now,
    defaultShardId = DEFAULT_MENU_SHARD_ID,
  ) {
    this.isFileBacked = dbPath !== ':memory:';
    if (this.isFileBacked) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.ttlMs = ttlMs;
    this.negativeTtlMs = Math.min(ttlMs, negativeTtlMs);
    this.candidatePoolTtlMs = candidatePoolTtlMs;
    this.now = now;
    this.defaultShardId = defaultShardId.trim().toLowerCase() || DEFAULT_MENU_SHARD_ID;
    if (this.isFileBacked) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dish_expansions (
        query_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS places_cache (
        place_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS verifications (
        place_id TEXT NOT NULL,
        dish_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        verified_at INTEGER NOT NULL,
        PRIMARY KEY (place_id, dish_key)
      );

      CREATE TABLE IF NOT EXISTS candidate_pools (
        pool_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS geocode_cache (
        query_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hyde_cache (
        query_key TEXT PRIMARY KEY,
        hyde_text TEXT NOT NULL,
        canonical_title TEXT,
        model_id TEXT NOT NULL,
        query_vector_i8 BLOB,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS restaurant_place_links (
        restaurant_key TEXT PRIMARY KEY,
        google_place_id TEXT NOT NULL,
        matched_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stage_b_verdicts (
        normalized_query TEXT NOT NULL,
        mode TEXT NOT NULL,
        dish_signature_hash TEXT NOT NULL,
        verdict TEXT NOT NULL,
        model_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (normalized_query, mode, dish_signature_hash)
      );

      CREATE TABLE IF NOT EXISTS search_telemetry (
        search_id TEXT PRIMARY KEY,
        tab_session_hash TEXT,
        query TEXT NOT NULL,
        normalized_query TEXT NOT NULL,
        lat_rounded REAL NOT NULL,
        lng_rounded REAL NOT NULL,
        requested_radius_miles INTEGER NOT NULL,
        effective_radius_miles INTEGER NOT NULL,
        widened INTEGER NOT NULL DEFAULT 0,
        search_source TEXT NOT NULL,
        confirmed_count INTEGER NOT NULL DEFAULT 0,
        mentioned_count INTEGER NOT NULL DEFAULT 0,
        similar_count INTEGER NOT NULL DEFAULT 0,
        stage_b_omissions INTEGER NOT NULL DEFAULT 0,
        elapsed_ms REAL NOT NULL DEFAULT 0,
        bedrock_calls INTEGER NOT NULL DEFAULT 0,
        places_calls INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        is_reformulation INTEGER NOT NULL DEFAULT 0,
        top_dishes_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_search_telemetry_created_at
        ON search_telemetry (created_at);
      CREATE INDEX IF NOT EXISTS idx_search_telemetry_session
        ON search_telemetry (tab_session_hash, created_at);

      CREATE TABLE IF NOT EXISTS telemetry_clicks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        search_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        place_id TEXT NOT NULL,
        restaurant_name TEXT,
        dish_name TEXT,
        tier TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_telemetry_clicks_search_id
        ON telemetry_clicks (search_id);
      CREATE INDEX IF NOT EXISTS idx_telemetry_clicks_created_at
        ON telemetry_clicks (created_at);
    `);

    const hydeColumns = this.db
      .prepare('PRAGMA table_info(hyde_cache)')
      .all() as Array<{ name: string }>;
    if (!hydeColumns.some((col) => col.name === 'canonical_title')) {
      this.db.exec('ALTER TABLE hyde_cache ADD COLUMN canonical_title TEXT;');
    }

    this.migrateRestaurantPlaceLinks();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_restaurant_place_links_google_place_id
        ON restaurant_place_links (google_place_id);
    `);
  }

  /**
   * Idempotently upgrades legacy `restaurant_place_links(indexer_restaurant_id INTEGER PRIMARY KEY, ...)`
   * to shard-safe `restaurant_key TEXT PRIMARY KEY` (`<shardId>:<id>`, e.g. `bay-area:42`),
   * preserving all ChIJ links, `__UNMATCHED__`, and `__CLOSED_PERMANENTLY__*` sentinels verbatim.
   */
  private migrateRestaurantPlaceLinks(): void {
    const cols = this.db
      .prepare('PRAGMA table_info(restaurant_place_links)')
      .all() as Array<{ name: string; type: string }>;

    if (cols.length === 0 || cols.some((c) => c.name === 'restaurant_key')) {
      return;
    }

    const hasLegacyCol = cols.some((c) => c.name === 'indexer_restaurant_id');
    if (!hasLegacyCol) {
      return;
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DROP TABLE IF EXISTS restaurant_place_links_v2');
      this.db.exec(`
        CREATE TABLE restaurant_place_links_v2 (
          restaurant_key TEXT PRIMARY KEY,
          google_place_id TEXT NOT NULL,
          matched_at INTEGER NOT NULL
        )
      `);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO restaurant_place_links_v2 (
             restaurant_key, google_place_id, matched_at
           )
           SELECT
             CASE
               WHEN typeof(indexer_restaurant_id) = 'text'
                    AND instr(indexer_restaurant_id, ':') > 0
                 THEN indexer_restaurant_id
               ELSE ? || ':' || CAST(indexer_restaurant_id AS TEXT)
             END,
             google_place_id,
             matched_at
           FROM restaurant_place_links`,
        )
        .run(this.defaultShardId);
      this.db.exec('DROP TABLE restaurant_place_links');
      this.db.exec(
        'ALTER TABLE restaurant_place_links_v2 RENAME TO restaurant_place_links',
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async getDishExpansion(
    rawQuery: string,
    ignoreTtl = false,
  ): Promise<DishExpansion | null> {
    const key = normalizeText(rawQuery);
    const row = this.db
      .prepare(
        'SELECT payload_json, created_at FROM dish_expansions WHERE query_key = ?',
      )
      .get(key) as { payload_json: string; created_at: number } | undefined;
    if (!row || (!ignoreTtl && this.now() - row.created_at > this.ttlMs)) {
      recordCacheLookup('dish_expansions', false);
      return null;
    }
    try {
      const parsed = JSON.parse(row.payload_json) as DishExpansion;
      recordCacheLookup('dish_expansions', true);
      return parsed;
    } catch {
      recordCacheLookup('dish_expansions', false);
      return null;
    }
  }

  async setDishExpansion(
    rawQuery: string,
    expansion: DishExpansion,
  ): Promise<void> {
    const key = normalizeText(rawQuery);
    this.db
      .prepare(
        `INSERT INTO dish_expansions (query_key, payload_json, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(query_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           created_at = excluded.created_at`,
      )
      .run(key, JSON.stringify(expansion), this.now());
  }

  async getPlace(
    placeId: string,
    ignoreTtl = false,
    customTtlMs?: number,
  ): Promise<CachedPlace | null> {
    const row = this.db
      .prepare(
        'SELECT payload_json, updated_at FROM places_cache WHERE place_id = ?',
      )
      .get(placeId) as { payload_json: string; updated_at: number } | undefined;
    const effectiveTtl = customTtlMs ?? this.ttlMs;
    if (!row || (!ignoreTtl && this.now() - row.updated_at > effectiveTtl)) {
      recordCacheLookup('places_cache', false);
      return null;
    }
    try {
      const parsed = JSON.parse(row.payload_json) as CachedPlace;
      recordCacheLookup('places_cache', true);
      return parsed;
    } catch {
      recordCacheLookup('places_cache', false);
      return null;
    }
  }

  async upsertPlace(place: CachedPlace): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO places_cache (place_id, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(place_id) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(place.placeId, JSON.stringify(place), place.updatedAt);
  }

  async getVerification(
    placeId: string,
    canonicalDish: string,
    modifiers: string[] = [],
  ): Promise<DishEvidence | null> {
    const dishKey = buildDishKey(canonicalDish, modifiers);
    const row = this.db
      .prepare(
        'SELECT payload_json, verified_at FROM verifications WHERE place_id = ? AND dish_key = ?',
      )
      .get(placeId, dishKey) as
      | { payload_json: string; verified_at: number }
      | undefined;
    if (!row) {
      recordCacheLookup('verifications', false);
      return null;
    }
    try {
      const parsed = JSON.parse(row.payload_json) as DishEvidence;
      const effectiveTtl =
        parsed.tier === 'cuisine_only' ? this.negativeTtlMs : this.ttlMs;
      if (this.now() - row.verified_at > effectiveTtl) {
        recordCacheLookup('verifications', false);
        return null;
      }
      recordCacheLookup('verifications', true);
      return { ...parsed, fromCache: true };
    } catch {
      recordCacheLookup('verifications', false);
      return null;
    }
  }

  async setVerification(
    placeId: string,
    canonicalDish: string,
    evidence: DishEvidence,
    modifiers: string[] = [],
  ): Promise<void> {
    const dishKey = buildDishKey(canonicalDish, modifiers);
    this.db
      .prepare(
        `INSERT INTO verifications (place_id, dish_key, payload_json, verified_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(place_id, dish_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           verified_at = excluded.verified_at`,
      )
      .run(placeId, dishKey, JSON.stringify(evidence), evidence.verifiedAt);
  }

  async getCandidatePool<T>(poolKey: string): Promise<T[] | null> {
    const row = this.db
      .prepare(
        'SELECT payload_json, updated_at FROM candidate_pools WHERE pool_key = ?',
      )
      .get(poolKey) as { payload_json: string; updated_at: number } | undefined;
    if (!row || this.now() - row.updated_at > this.candidatePoolTtlMs) {
      recordCacheLookup('candidate_pools', false);
      return null;
    }
    try {
      const parsed = JSON.parse(row.payload_json);
      if (Array.isArray(parsed)) {
        recordCacheLookup('candidate_pools', true);
        return parsed as T[];
      }
      recordCacheLookup('candidate_pools', false);
      return null;
    } catch {
      recordCacheLookup('candidate_pools', false);
      return null;
    }
  }

  async setCandidatePool<T>(poolKey: string, candidates: T[]): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO candidate_pools (pool_key, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(pool_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(poolKey, JSON.stringify(candidates), this.now());
  }

  async getGeocode(query: string): Promise<GeocodeResult | null> {
    const key = `v2:${normalizeText(query)}`;
    const row = this.db
      .prepare(
        'SELECT payload_json, updated_at FROM geocode_cache WHERE query_key = ?',
      )
      .get(key) as { payload_json: string; updated_at: number } | undefined;
    if (!row || this.now() - row.updated_at > 30 * 24 * 60 * 60 * 1000) {
      recordCacheLookup('geocode_cache', false);
      return null;
    }
    try {
      const parsed = JSON.parse(row.payload_json) as GeocodeResult;
      recordCacheLookup('geocode_cache', true);
      return parsed;
    } catch {
      recordCacheLookup('geocode_cache', false);
      return null;
    }
  }

  async setGeocode(query: string, result: GeocodeResult): Promise<void> {
    const key = `v2:${normalizeText(query)}`;
    this.db
      .prepare(
        `INSERT INTO geocode_cache (query_key, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(query_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(result), this.now());
  }

  async getHydeEntry(
    queryKey: string,
    ttlMs = config.hydeCacheTtlMs,
  ): Promise<CachedHydeEntry | null> {
    const key = normalizeText(queryKey);
    const row = this.db
      .prepare(
        'SELECT hyde_text, canonical_title, model_id, query_vector_i8, created_at FROM hyde_cache WHERE query_key = ?',
      )
      .get(key) as
      | {
          hyde_text: string;
          canonical_title: string | null;
          model_id: string;
          query_vector_i8: Uint8Array | null;
          created_at: number;
        }
      | undefined;
    if (!row || this.now() - row.created_at > ttlMs) {
      recordCacheLookup('hyde_cache', false);
      return null;
    }
    recordCacheLookup('hyde_cache', true);
    const vec = row.query_vector_i8
      ? new Int8Array(
          row.query_vector_i8.buffer.slice(
            row.query_vector_i8.byteOffset,
            row.query_vector_i8.byteOffset + row.query_vector_i8.byteLength,
          ),
        )
      : null;
    return {
      hydeText: row.hyde_text,
      canonicalTitle: row.canonical_title ?? null,
      modelId: row.model_id,
      queryVector: vec,
      createdAt: row.created_at,
    };
  }

  async setHydeEntry(
    queryKey: string,
    entry: {
      hydeText: string;
      canonicalTitle?: string | null;
      modelId: string;
      queryVector: Int8Array | null;
    },
  ): Promise<void> {
    const key = normalizeText(queryKey);
    const blob = entry.queryVector
      ? new Uint8Array(
          entry.queryVector.buffer,
          entry.queryVector.byteOffset,
          entry.queryVector.byteLength,
        )
      : null;
    this.db
      .prepare(
        `INSERT INTO hyde_cache (query_key, hyde_text, canonical_title, model_id, query_vector_i8, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(query_key) DO UPDATE SET
           hyde_text = excluded.hyde_text,
           canonical_title = excluded.canonical_title,
           model_id = excluded.model_id,
           query_vector_i8 = excluded.query_vector_i8,
           created_at = excluded.created_at`,
      )
      .run(
        key,
        entry.hydeText,
        entry.canonicalTitle ?? null,
        entry.modelId,
        blob,
        this.now(),
      );
  }

  async getPlaceLink(
    key: RestaurantLinkKey,
  ): Promise<RestaurantPlaceLink | null> {
    const normalizedKey = normalizePlaceLinkKey(key, this.defaultShardId);
    const row = this.db
      .prepare(
        'SELECT restaurant_key, google_place_id, matched_at FROM restaurant_place_links WHERE restaurant_key = ?',
      )
      .get(normalizedKey) as
      | {
          restaurant_key: string;
          google_place_id: string;
          matched_at: number;
        }
      | undefined;
    if (!row) {
      recordCacheLookup('restaurant_place_links', false);
      return null;
    }
    recordCacheLookup('restaurant_place_links', true);
    const parsed = parsePlaceLinkKey(row.restaurant_key);
    return {
      restaurantKey: row.restaurant_key,
      shardId: parsed.shardId,
      indexerRestaurantId: parsed.indexerRestaurantId,
      googlePlaceId: row.google_place_id,
      matchedAt: row.matched_at,
    };
  }

  async setPlaceLink(
    key: RestaurantLinkKey,
    googlePlaceId: string,
  ): Promise<void> {
    const normalizedKey = normalizePlaceLinkKey(key, this.defaultShardId);
    this.db
      .prepare(
        `INSERT INTO restaurant_place_links (restaurant_key, google_place_id, matched_at)
         VALUES (?, ?, ?)
         ON CONFLICT(restaurant_key) DO UPDATE SET
           google_place_id = excluded.google_place_id,
           matched_at = excluded.matched_at`,
      )
      .run(normalizedKey, googlePlaceId, this.now());
  }

  async deletePlaceLinksForShard(shardId: string): Promise<number> {
    const cleanShard = shardId.trim().toLowerCase();
    if (!cleanShard || !SHARD_KEY_PREFIX_REGEX.test(cleanShard)) {
      throw new Error(`Invalid menu shard ID: "${shardId}"`);
    }
    const lowerBound = `${cleanShard}:`;
    const upperBound = `${cleanShard};`; // ASCII ';' (59) is immediately after ':' (58)
    const info = this.db
      .prepare(
        'DELETE FROM restaurant_place_links WHERE restaurant_key >= ? AND restaurant_key < ?',
      )
      .run(lowerBound, upperBound);
    return Number(info.changes ?? 0);
  }

  getRestaurantKeysByGooglePlaceId(googlePlaceId: string): string[] {
    const trimmed = googlePlaceId.trim();
    if (!trimmed || isPlaceLinkSentinel(trimmed)) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT restaurant_key
         FROM restaurant_place_links
         WHERE google_place_id = ?
         ORDER BY restaurant_key ASC`,
      )
      .all(trimmed) as Array<{ restaurant_key: string }>;
    return rows.map((row) => row.restaurant_key);
  }

  getRestaurantKeysByGooglePlaceIds(
    googlePlaceIds: string[],
  ): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const uniqueIds = Array.from(
      new Set(
        googlePlaceIds
          .map((id) => id.trim())
          .filter((id) => Boolean(id) && !isPlaceLinkSentinel(id)),
      ),
    );
    if (uniqueIds.length === 0) {
      return out;
    }

    const CHUNK = 100;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const chunk = uniqueIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT google_place_id, restaurant_key
           FROM restaurant_place_links
           WHERE google_place_id IN (${placeholders})
           ORDER BY google_place_id ASC, restaurant_key ASC`,
        )
        .all(...chunk) as Array<{
        google_place_id: string;
        restaurant_key: string;
      }>;
      for (const row of rows) {
        const existing = out.get(row.google_place_id);
        if (existing) {
          existing.push(row.restaurant_key);
        } else {
          out.set(row.google_place_id, [row.restaurant_key]);
        }
      }
    }
    return out;
  }

  async getStageBVerdicts(
    normalizedQuery: string,
    mode: StageBMode,
    signatureHashes: string[],
    ttlMs = 7 * 24 * 60 * 60 * 1000,
  ): Promise<Map<string, CachedStageBVerdict>> {
    const out = new Map<string, CachedStageBVerdict>();
    const key = normalizeText(normalizedQuery);
    const uniqueHashes = Array.from(new Set(signatureHashes.filter(Boolean)));
    if (!key || uniqueHashes.length === 0) return out;

    const nowMs = this.now();
    const CHUNK = 100;
    for (let i = 0; i < uniqueHashes.length; i += CHUNK) {
      const chunk = uniqueHashes.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT dish_signature_hash, verdict, model_id, created_at
           FROM stage_b_verdicts
           WHERE normalized_query = ? AND mode = ? AND dish_signature_hash IN (${placeholders})`,
        )
        .all(key, mode, ...chunk) as Array<{
        dish_signature_hash: string;
        verdict: string;
        model_id: string;
        created_at: number;
      }>;
      for (const row of rows) {
        if (nowMs - row.created_at > ttlMs) continue;
        if (
          row.verdict === 'exact' ||
          row.verdict === 'similar' ||
          row.verdict === 'reject'
        ) {
          out.set(row.dish_signature_hash, {
            verdict: row.verdict,
            modelId: row.model_id,
            createdAt: row.created_at,
          });
        }
      }
    }
    for (let i = 0; i < out.size; i++) {
      recordCacheLookup('stage_b_verdicts', true);
    }
    for (let i = 0; i < Math.max(0, uniqueHashes.length - out.size); i++) {
      recordCacheLookup('stage_b_verdicts', false);
    }
    return out;
  }

  async setStageBVerdicts(
    normalizedQuery: string,
    mode: StageBMode,
    entries: Array<{
      dishSignatureHash: string;
      verdict: StageBVerdict;
      modelId: string;
    }>,
  ): Promise<void> {
    const key = normalizeText(normalizedQuery);
    if (!key || entries.length === 0) return;
    const nowMs = this.now();
    const stmt = this.db.prepare(
      `INSERT INTO stage_b_verdicts (normalized_query, mode, dish_signature_hash, verdict, model_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(normalized_query, mode, dish_signature_hash) DO UPDATE SET
         verdict = excluded.verdict,
         model_id = excluded.model_id,
         created_at = excluded.created_at`,
    );
    for (const entry of entries) {
      if (!entry.dishSignatureHash) continue;
      stmt.run(
        key,
        mode,
        entry.dishSignatureHash,
        entry.verdict,
        entry.modelId,
        nowMs,
      );
    }
  }

  recordSearchTelemetry(input: SearchTelemetryInput): { isReformulation: boolean } {
    const nowMs = this.now();
    const normQuery = normalizeText(input.query);
    let isReformulation = false;

    if (input.tabSessionHash) {
      const prev = this.db
        .prepare(
          `SELECT search_id, normalized_query, created_at
           FROM search_telemetry
           WHERE tab_session_hash = ? AND created_at >= ?
           ORDER BY created_at DESC
           LIMIT 1`,
        )
        .get(input.tabSessionHash, nowMs - 15_000) as
        | { search_id: string; normalized_query: string; created_at: number }
        | undefined;

      if (prev && prev.normalized_query !== normQuery) {
        const clicks = this.db
          .prepare('SELECT COUNT(*) AS c FROM telemetry_clicks WHERE search_id = ?')
          .get(prev.search_id) as { c: number };
        if (Number(clicks?.c ?? 0) === 0) {
          isReformulation = true;
        }
      }
    }

    const topDishes = input.topDishes.slice(0, 3).map((d) => ({
      restaurant: String(d.restaurant || '').slice(0, 100),
      dish: String(d.dish || '').slice(0, 120),
      tier: String(d.tier || '').slice(0, 32),
    }));

    this.db
      .prepare(
        `INSERT INTO search_telemetry (
           search_id, tab_session_hash, query, normalized_query,
           lat_rounded, lng_rounded, requested_radius_miles, effective_radius_miles,
           widened, search_source, confirmed_count, mentioned_count, similar_count,
           stage_b_omissions, elapsed_ms, bedrock_calls, places_calls,
           estimated_cost_usd, is_reformulation, top_dishes_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(search_id) DO UPDATE SET
           effective_radius_miles = excluded.effective_radius_miles,
           widened = excluded.widened,
           confirmed_count = excluded.confirmed_count,
           mentioned_count = excluded.mentioned_count,
           similar_count = excluded.similar_count,
           stage_b_omissions = excluded.stage_b_omissions,
           elapsed_ms = excluded.elapsed_ms,
           bedrock_calls = excluded.bedrock_calls,
           places_calls = excluded.places_calls,
           estimated_cost_usd = excluded.estimated_cost_usd,
           top_dishes_json = excluded.top_dishes_json`,
      )
      .run(
        input.searchId.slice(0, 64),
        input.tabSessionHash ? input.tabSessionHash.slice(0, 32) : null,
        input.query.trim().slice(0, 200),
        normQuery.slice(0, 200),
        roundCoordForPrivacy(input.lat),
        roundCoordForPrivacy(input.lng),
        Math.round(input.requestedRadiusMiles),
        Math.round(input.effectiveRadiusMiles),
        input.widened ? 1 : 0,
        input.searchSource,
        input.confirmedCount,
        input.mentionedCount,
        input.similarCount,
        input.stageBOmissions,
        Math.round(input.elapsedMs * 100) / 100,
        input.bedrockCalls,
        input.placesCalls,
        Math.round(input.estimatedCostUsd * 1_000_000) / 1_000_000,
        isReformulation ? 1 : 0,
        JSON.stringify(topDishes),
        nowMs,
      );

    return { isReformulation };
  }

  recordTelemetryClick(input: TelemetryClickInput): void {
    const nowMs = this.now();
    this.db
      .prepare(
        `INSERT INTO telemetry_clicks (
           search_id, target_type, place_id, restaurant_name, dish_name, tier, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.searchId.slice(0, 64),
        input.targetType,
        input.placeId.slice(0, 128),
        input.restaurantName ? input.restaurantName.slice(0, 120) : null,
        input.dishName ? input.dishName.slice(0, 140) : null,
        input.tier ? input.tier.slice(0, 32) : null,
        nowMs,
      );
  }

  getTelemetryRowsForExport(
    sinceMs: number,
    limit = 5000,
    untilMs?: number,
  ): SearchTelemetryRecord[] {
    const safeLimit = Math.max(1, Math.min(20000, limit));
    const whereClause =
      untilMs !== undefined
        ? 'WHERE t.created_at >= ? AND t.created_at < ?'
        : 'WHERE t.created_at >= ?';
    const queryParams =
      untilMs !== undefined ? [sinceMs, untilMs, safeLimit] : [sinceMs, safeLimit];

    const rows = this.db
      .prepare(
        `SELECT
           t.search_id, t.query, t.normalized_query, t.lat_rounded, t.lng_rounded,
           t.requested_radius_miles, t.effective_radius_miles, t.widened,
           t.search_source, t.confirmed_count, t.mentioned_count, t.similar_count,
           t.stage_b_omissions, t.elapsed_ms, t.bedrock_calls, t.places_calls,
           t.estimated_cost_usd, t.is_reformulation, t.top_dishes_json, t.created_at,
           (SELECT COUNT(*) FROM telemetry_clicks c WHERE c.search_id = t.search_id) AS click_count
         FROM search_telemetry t
         ${whereClause}
         ORDER BY t.created_at ASC
         LIMIT ?`,
      )
      .all(...queryParams) as Array<{
      search_id: string;
      query: string;
      normalized_query: string;
      lat_rounded: number;
      lng_rounded: number;
      requested_radius_miles: number;
      effective_radius_miles: number;
      widened: number;
      search_source: string;
      confirmed_count: number;
      mentioned_count: number;
      similar_count: number;
      stage_b_omissions: number;
      elapsed_ms: number;
      bedrock_calls: number;
      places_calls: number;
      estimated_cost_usd: number;
      is_reformulation: number;
      top_dishes_json: string;
      created_at: number;
      click_count: number;
    }>;

    return rows.map((r) => {
      let topDishes: TelemetryDishSnapshot[] = [];
      try {
        const parsed = JSON.parse(r.top_dishes_json);
        if (Array.isArray(parsed)) topDishes = parsed as TelemetryDishSnapshot[];
      } catch {
        topDishes = [];
      }
      return {
        searchId: r.search_id,
        query: r.query,
        normalizedQuery: r.normalized_query,
        latRounded: r.lat_rounded,
        lngRounded: r.lng_rounded,
        requestedRadiusMiles: r.requested_radius_miles,
        effectiveRadiusMiles: r.effective_radius_miles,
        widened: r.widened === 1,
        searchSource: r.search_source,
        confirmedCount: r.confirmed_count,
        mentionedCount: r.mentioned_count,
        similarCount: r.similar_count,
        stageBOmissions: r.stage_b_omissions,
        elapsedMs: r.elapsed_ms,
        bedrockCalls: r.bedrock_calls,
        placesCalls: r.places_calls,
        estimatedCostUsd: r.estimated_cost_usd,
        isReformulation: r.is_reformulation === 1,
        clickCount: Number(r.click_count ?? 0),
        topDishes,
        createdAt: r.created_at,
      };
    });
  }

  pruneExpiredRows(telemetryRetentionDays = 30): number {
    const nowMs = this.now();
    const telemetryCutoff = nowMs - telemetryRetentionDays * 24 * 60 * 60 * 1000;
    const cacheCutoff = nowMs - Math.max(this.ttlMs, 7 * 24 * 60 * 60 * 1000);
    const poolCutoff = nowMs - Math.max(this.candidatePoolTtlMs, 60 * 60 * 1000);

    let totalChanges = 0;
    const runDelete = (sql: string, cutoff: number) => {
      const res = this.db.prepare(sql).run(cutoff);
      totalChanges += Number(res.changes ?? 0);
    };

    runDelete('DELETE FROM search_telemetry WHERE created_at < ?', telemetryCutoff);
    runDelete('DELETE FROM telemetry_clicks WHERE created_at < ?', telemetryCutoff);
    runDelete('DELETE FROM candidate_pools WHERE updated_at < ?', poolCutoff);
    runDelete('DELETE FROM dish_expansions WHERE created_at < ?', cacheCutoff);
    runDelete('DELETE FROM hyde_cache WHERE created_at < ?', cacheCutoff);
    runDelete('DELETE FROM stage_b_verdicts WHERE created_at < ?', cacheCutoff);

    if (this.isFileBacked) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // best effort
      }
    }
    return totalChanges;
  }

  close(): void {
    this.db.close();
  }
}

let singletonCache: DishCacheStore | null = null;

export function getCacheDb(): DishCacheStore {
  if (!singletonCache) {
    singletonCache = new DishCacheDb();
  }
  return singletonCache;
}
