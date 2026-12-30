import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  DishEvidence,
  DishExpansion,
  GeocodeResult,
  PriceLevel,
} from '../../../shared/types.js';
import { config } from '../config.js';
import { canonicalKey, normalizeText } from '../utils/text.js';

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
  websiteUri: string | null;
  googleMapsUri: string;
  cuisineLabel: string;
  businessStatus?: string | null;
  reviews: CachedPlaceReview[];
  updatedAt: number;
}

export interface CachedHydeEntry {
  hydeText: string;
  modelId: string;
  queryVector: Int8Array | null;
  createdAt: number;
}

export interface RestaurantPlaceLink {
  indexerRestaurantId: number;
  googlePlaceId: string;
  matchedAt: number;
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
    entry: { hydeText: string; modelId: string; queryVector: Int8Array | null },
  ): Promise<void>;
  getPlaceLink(indexerRestaurantId: number): Promise<RestaurantPlaceLink | null>;
  setPlaceLink(indexerRestaurantId: number, googlePlaceId: string): Promise<void>;
  close(): void;
}

const HOURS_ONLY_MODIFIERS = new Set([
  'open_late',
  'late_night',
  'after_midnight',
]);

export function buildDishKey(canonicalDish: string, modifiers: string[]): string {
  const base = canonicalKey(canonicalDish);
  if (modifiers.length === 0) return base;
  const modKey = [...modifiers]
    .map((m) => canonicalKey(m))
    .filter((m) => Boolean(m) && !HOURS_ONLY_MODIFIERS.has(m))
    .sort()
    .join('+');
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

  constructor(
    dbPath = config.dbPath,
    ttlMs = config.cacheTtlMs,
    negativeTtlMs = config.negativeCacheTtlMs,
    candidatePoolTtlMs = config.candidatePoolTtlMs,
    now: () => number = Date.now,
  ) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.ttlMs = ttlMs;
    this.negativeTtlMs = Math.min(ttlMs, negativeTtlMs);
    this.candidatePoolTtlMs = candidatePoolTtlMs;
    this.now = now;
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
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
        model_id TEXT NOT NULL,
        query_vector_i8 BLOB,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS restaurant_place_links (
        indexer_restaurant_id INTEGER PRIMARY KEY,
        google_place_id TEXT NOT NULL,
        matched_at INTEGER NOT NULL
      );
    `);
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
    if (!row) return null;
    if (!ignoreTtl && this.now() - row.created_at > this.ttlMs) return null;
    try {
      return JSON.parse(row.payload_json) as DishExpansion;
    } catch {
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
    if (!row) return null;
    const effectiveTtl = customTtlMs ?? this.ttlMs;
    if (!ignoreTtl && this.now() - row.updated_at > effectiveTtl) return null;
    try {
      return JSON.parse(row.payload_json) as CachedPlace;
    } catch {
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
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as DishEvidence;
      const effectiveTtl =
        parsed.tier === 'cuisine_only' ? this.negativeTtlMs : this.ttlMs;
      if (this.now() - row.verified_at > effectiveTtl) return null;
      return { ...parsed, fromCache: true };
    } catch {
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
    if (!row) return null;
    if (this.now() - row.updated_at > this.candidatePoolTtlMs) return null;
    try {
      const parsed = JSON.parse(row.payload_json);
      return Array.isArray(parsed) ? (parsed as T[]) : null;
    } catch {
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
    const key = normalizeText(query);
    const row = this.db
      .prepare(
        'SELECT payload_json, updated_at FROM geocode_cache WHERE query_key = ?',
      )
      .get(key) as { payload_json: string; updated_at: number } | undefined;
    if (!row) return null;
    if (this.now() - row.updated_at > 30 * 24 * 60 * 60 * 1000) return null;
    try {
      return JSON.parse(row.payload_json) as GeocodeResult;
    } catch {
      return null;
    }
  }

  async setGeocode(query: string, result: GeocodeResult): Promise<void> {
    const key = normalizeText(query);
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
        'SELECT hyde_text, model_id, query_vector_i8, created_at FROM hyde_cache WHERE query_key = ?',
      )
      .get(key) as
      | {
          hyde_text: string;
          model_id: string;
          query_vector_i8: Uint8Array | null;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    if (this.now() - row.created_at > ttlMs) return null;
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
      modelId: row.model_id,
      queryVector: vec,
      createdAt: row.created_at,
    };
  }

  async setHydeEntry(
    queryKey: string,
    entry: { hydeText: string; modelId: string; queryVector: Int8Array | null },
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
        `INSERT INTO hyde_cache (query_key, hyde_text, model_id, query_vector_i8, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(query_key) DO UPDATE SET
           hyde_text = excluded.hyde_text,
           model_id = excluded.model_id,
           query_vector_i8 = excluded.query_vector_i8,
           created_at = excluded.created_at`,
      )
      .run(key, entry.hydeText, entry.modelId, blob, this.now());
  }

  async getPlaceLink(
    indexerRestaurantId: number,
  ): Promise<RestaurantPlaceLink | null> {
    const row = this.db
      .prepare(
        'SELECT indexer_restaurant_id, google_place_id, matched_at FROM restaurant_place_links WHERE indexer_restaurant_id = ?',
      )
      .get(indexerRestaurantId) as
      | {
          indexer_restaurant_id: number;
          google_place_id: string;
          matched_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      indexerRestaurantId: row.indexer_restaurant_id,
      googlePlaceId: row.google_place_id,
      matchedAt: row.matched_at,
    };
  }

  async setPlaceLink(
    indexerRestaurantId: number,
    googlePlaceId: string,
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at)
         VALUES (?, ?, ?)
         ON CONFLICT(indexer_restaurant_id) DO UPDATE SET
           google_place_id = excluded.google_place_id,
           matched_at = excluded.matched_at`,
      )
      .run(indexerRestaurantId, googlePlaceId, this.now());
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
