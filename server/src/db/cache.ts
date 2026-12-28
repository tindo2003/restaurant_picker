import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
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
  reviews: CachedPlaceReview[];
  updatedAt: number;
}

export interface DishCacheStore {
  readonly backend: 'firestore' | 'sqlite';
  getDishExpansion(rawQuery: string): Promise<DishExpansion | null>;
  setDishExpansion(rawQuery: string, expansion: DishExpansion): Promise<void>;
  getPlace(placeId: string, ignoreTtl?: boolean): Promise<CachedPlace | null>;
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
  getGeocode(query: string): Promise<GeocodeResult | null>;
  setGeocode(query: string, result: GeocodeResult): Promise<void>;
  close(): void;
}

function buildDishKey(canonicalDish: string, modifiers: string[]): string {
  const base = canonicalKey(canonicalDish);
  if (modifiers.length === 0) return base;
  const modKey = [...modifiers]
    .map((m) => canonicalKey(m))
    .filter(Boolean)
    .sort()
    .join('+');
  return modKey ? `${base}__${modKey}` : base;
}

function safeDocId(raw: string): string {
  const cleaned = raw
    .replace(/\//g, '_')
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_+-]/g, '_')
    .slice(0, 180);
  return cleaned || 'default';
}

/**
 * Named Firestore Enterprise cache store (server-only via firebase-admin/firestore).
 * Actively reads/writes all 4 collections declared in firebase-blueprint.json:
 * dish_expansions, places_cache, verifications, geocode_cache.
 */
export class FirestoreCacheStore implements DishCacheStore {
  readonly backend = 'firestore' as const;
  private db: Firestore;
  private ttlMs: number;

  constructor(
    projectId = config.firebaseProjectId,
    databaseId = config.firestoreDatabaseId,
    ttlMs = config.cacheTtlMs,
  ) {
    let app: App;
    if (getApps().length > 0) {
      app = getApps()[0];
    } else {
      app = initializeApp({ projectId });
    }
    this.db = getFirestore(app, databaseId);
    this.ttlMs = ttlMs;
  }

  async getDishExpansion(rawQuery: string): Promise<DishExpansion | null> {
    const queryKey = safeDocId(normalizeText(rawQuery));
    try {
      const snap = await this.db.collection('dish_expansions').doc(queryKey).get();
      if (!snap.exists) return null;
      const data = snap.data() as { payloadJson?: string } | undefined;
      if (!data?.payloadJson) return null;
      return JSON.parse(data.payloadJson) as DishExpansion;
    } catch (err) {
      console.warn('[firestore] getDishExpansion failed:', (err as Error).message);
      return null;
    }
  }

  async setDishExpansion(rawQuery: string, expansion: DishExpansion): Promise<void> {
    const queryKey = safeDocId(normalizeText(rawQuery));
    try {
      await this.db.collection('dish_expansions').doc(queryKey).set({
        queryKey,
        payloadJson: JSON.stringify(expansion),
        createdAt: Date.now(),
      });
    } catch (err) {
      console.warn('[firestore] setDishExpansion failed:', (err as Error).message);
    }
  }

  async getPlace(placeId: string, ignoreTtl = false): Promise<CachedPlace | null> {
    const docId = safeDocId(placeId);
    try {
      const snap = await this.db.collection('places_cache').doc(docId).get();
      if (!snap.exists) return null;
      const data = snap.data() as
        | { payloadJson?: string; updatedAt?: number }
        | undefined;
      if (!data?.payloadJson) return null;
      if (!ignoreTtl && Date.now() - (data.updatedAt ?? 0) > this.ttlMs) return null;
      return JSON.parse(data.payloadJson) as CachedPlace;
    } catch (err) {
      console.warn('[firestore] getPlace failed:', (err as Error).message);
      return null;
    }
  }

  async upsertPlace(place: CachedPlace): Promise<void> {
    const docId = safeDocId(place.placeId);
    try {
      await this.db.collection('places_cache').doc(docId).set({
        placeId: place.placeId,
        payloadJson: JSON.stringify(place),
        updatedAt: place.updatedAt,
      });
    } catch (err) {
      console.warn('[firestore] upsertPlace failed:', (err as Error).message);
    }
  }

  async getVerification(
    placeId: string,
    canonicalDish: string,
    modifiers: string[] = [],
  ): Promise<DishEvidence | null> {
    const dishKey = buildDishKey(canonicalDish, modifiers);
    const verificationId = safeDocId(`${placeId}__${dishKey}`);
    try {
      const snap = await this.db
        .collection('verifications')
        .doc(verificationId)
        .get();
      if (!snap.exists) return null;
      const data = snap.data() as
        | { payloadJson?: string; verifiedAt?: number }
        | undefined;
      if (!data?.payloadJson) return null;
      if (Date.now() - (data.verifiedAt ?? 0) > this.ttlMs) return null;
      const parsed = JSON.parse(data.payloadJson) as DishEvidence;
      return { ...parsed, fromCache: true };
    } catch (err) {
      console.warn('[firestore] getVerification failed:', (err as Error).message);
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
    const verificationId = safeDocId(`${placeId}__${dishKey}`);
    try {
      await this.db.collection('verifications').doc(verificationId).set({
        placeId,
        dishKey,
        payloadJson: JSON.stringify(evidence),
        verifiedAt: evidence.verifiedAt,
      });
    } catch (err) {
      console.warn('[firestore] setVerification failed:', (err as Error).message);
    }
  }

  async getGeocode(query: string): Promise<GeocodeResult | null> {
    const queryKey = safeDocId(normalizeText(query));
    try {
      const snap = await this.db.collection('geocode_cache').doc(queryKey).get();
      if (!snap.exists) return null;
      const data = snap.data() as
        | { payloadJson?: string; updatedAt?: number }
        | undefined;
      if (!data?.payloadJson) return null;
      if (Date.now() - (data.updatedAt ?? 0) > 30 * 24 * 60 * 60 * 1000) return null;
      return JSON.parse(data.payloadJson) as GeocodeResult;
    } catch (err) {
      console.warn('[firestore] getGeocode failed:', (err as Error).message);
      return null;
    }
  }

  async setGeocode(query: string, result: GeocodeResult): Promise<void> {
    const queryKey = safeDocId(normalizeText(query));
    try {
      await this.db.collection('geocode_cache').doc(queryKey).set({
        queryKey,
        payloadJson: JSON.stringify(result),
        updatedAt: Date.now(),
      });
    } catch (err) {
      console.warn('[firestore] setGeocode failed:', (err as Error).message);
    }
  }

  close(): void {
    // Firestore Admin SDK manages connections automatically
  }
}

/**
 * Local Node built-in SQLite cache store used for offline unit tests (:memory:)
 * and local dev when Cloud Run / ADC is not active.
 */
export class DishCacheDb implements DishCacheStore {
  readonly backend = 'sqlite' as const;
  private db: DatabaseSync;
  private ttlMs: number;

  constructor(dbPath = config.dbPath, ttlMs = config.cacheTtlMs) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.ttlMs = ttlMs;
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

      CREATE TABLE IF NOT EXISTS geocode_cache (
        query_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  async getDishExpansion(rawQuery: string): Promise<DishExpansion | null> {
    const key = normalizeText(rawQuery);
    const row = this.db
      .prepare('SELECT payload_json FROM dish_expansions WHERE query_key = ?')
      .get(key) as { payload_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.payload_json) as DishExpansion;
    } catch {
      return null;
    }
  }

  async setDishExpansion(rawQuery: string, expansion: DishExpansion): Promise<void> {
    const key = normalizeText(rawQuery);
    this.db
      .prepare(
        `INSERT INTO dish_expansions (query_key, payload_json, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(query_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           created_at = excluded.created_at`,
      )
      .run(key, JSON.stringify(expansion), Date.now());
  }

  async getPlace(placeId: string, ignoreTtl = false): Promise<CachedPlace | null> {
    const row = this.db
      .prepare('SELECT payload_json, updated_at FROM places_cache WHERE place_id = ?')
      .get(placeId) as { payload_json: string; updated_at: number } | undefined;
    if (!row) return null;
    if (!ignoreTtl && Date.now() - row.updated_at > this.ttlMs) return null;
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
    if (Date.now() - row.verified_at > this.ttlMs) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as DishEvidence;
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

  async getGeocode(query: string): Promise<GeocodeResult | null> {
    const key = normalizeText(query);
    const row = this.db
      .prepare('SELECT payload_json, updated_at FROM geocode_cache WHERE query_key = ?')
      .get(key) as { payload_json: string; updated_at: number } | undefined;
    if (!row) return null;
    if (Date.now() - row.updated_at > 30 * 24 * 60 * 60 * 1000) return null;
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
      .run(key, JSON.stringify(result), Date.now());
  }

  close(): void {
    this.db.close();
  }
}

let singletonCache: DishCacheStore | null = null;

export function getCacheDb(): DishCacheStore {
  if (!singletonCache) {
    if (
      config.isCloudRun &&
      config.firebaseProjectId &&
      config.firestoreDatabaseId
    ) {
      singletonCache = new FirestoreCacheStore(
        config.firebaseProjectId,
        config.firestoreDatabaseId,
        config.cacheTtlMs,
      );
    } else {
      singletonCache = new DishCacheDb();
    }
  }
  return singletonCache;
}
