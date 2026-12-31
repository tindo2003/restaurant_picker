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
import { recordCacheLookup } from '../telemetry/context.js';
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
  getPlaceLink(indexerRestaurantId: number): Promise<RestaurantPlaceLink | null>;
  setPlaceLink(indexerRestaurantId: number, googlePlaceId: string): Promise<void>;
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
        canonical_title TEXT,
        model_id TEXT NOT NULL,
        query_vector_i8 BLOB,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS restaurant_place_links (
        indexer_restaurant_id INTEGER PRIMARY KEY,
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
    `);

    const hydeColumns = this.db
      .prepare('PRAGMA table_info(hyde_cache)')
      .all() as Array<{ name: string }>;
    if (!hydeColumns.some((col) => col.name === 'canonical_title')) {
      this.db.exec('ALTER TABLE hyde_cache ADD COLUMN canonical_title TEXT;');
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
    const key = normalizeText(query);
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
    if (!row) {
      recordCacheLookup('restaurant_place_links', false);
      return null;
    }
    recordCacheLookup('restaurant_place_links', true);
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
