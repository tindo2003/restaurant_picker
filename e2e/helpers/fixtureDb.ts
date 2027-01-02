import { DatabaseSync } from 'node:sqlite';
import type {
  DishEvidence,
  DishExpansion,
  PriceLevel,
} from '../../shared/types.js';
import type {
  CachedPlace,
  DishCacheStore,
} from '../../server/src/db/cache.js';
import type { LocalMatchedRestaurant } from '../../server/src/services/localMenuIndex.js';
import type { CandidatePlace } from '../../server/src/services/places.js';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export const ORIGIN_SAN_JOSE: GeoPoint = { lat: 37.3382, lng: -121.8863 };
export const ORIGIN_LA_OC_BORDER: GeoPoint = { lat: 33.861, lng: -118.062 };
export const ORIGIN_SAN_MATEO: GeoPoint = { lat: 37.563, lng: -122.3255 };

const MILES_PER_DEG_LAT = 69.0548;

export function coordAtMilesNorth(origin: GeoPoint, miles: number): GeoPoint {
  return {
    lat: origin.lat + miles / MILES_PER_DEG_LAT,
    lng: origin.lng,
  };
}

export function coordAtOffset(
  origin: GeoPoint,
  northMiles: number,
  eastMiles: number,
): GeoPoint {
  const latRad = (origin.lat * Math.PI) / 180;
  const milesPerDegLng = MILES_PER_DEG_LAT * Math.cos(latRad);
  return {
    lat: origin.lat + northMiles / MILES_PER_DEG_LAT,
    lng: origin.lng + eastMiles / milesPerDegLng,
  };
}

export function computeL2NormInt8(vec: Int8Array): number {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  return Math.sqrt(sumSq);
}

export function foldVietnameseD(text: string): string {
  return text.replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

export interface FixtureDishInput {
  rawName: string;
  canonicalName?: string;
  nativeName?: string | null;
  category?: string | null;
  description?: string | null;
  priceRaw?: string | null;
  priceMinCents?: number | null;
  isAddon?: 0 | 1;
  flavorTags?: string[];
  dietaryTags?: string[];
  sourceUrl?: string;
  embedding?: number[] | Int8Array | null;
  cjkTokens?: string | null;
}

export interface FixtureRestaurantInput {
  id?: number;
  externalId?: string | null;
  name: string;
  address?: string;
  city?: string;
  postalCode?: string;
  lat: number;
  lng: number;
  phone?: string | null;
  websiteUrl?: string | null;
  sourceType?: string | null;
  dishes: FixtureDishInput[];
}

export interface CreateFixtureShardOptions {
  withEmbeddings?: boolean;
  withCjkFts?: boolean;
  modelId?: string;
}

export interface CreatedShardInfo {
  dbPath: string;
  restaurantIds: number[];
  dishIdsByRestaurant: Map<number, number[]>;
}

/**
 * Creates a valid read-only SQLite menu shard matching LocalMenuIndex's exact
 * openShardHandle() validation and FTS5 / Int8 embedding schemas.
 */
export function createFixtureShardDb(
  dbPath: string,
  restaurants: FixtureRestaurantInput[],
  options: CreateFixtureShardOptions = {},
): CreatedShardInfo {
  const withEmbeddings = options.withEmbeddings ?? true;
  const withCjkFts = options.withCjkFts ?? false;
  const modelId = options.modelId ?? 'cohere.embed-v4:0';

  const db = new DatabaseSync(dbPath);
  const restaurantIds: number[] = [];
  const dishIdsByRestaurant = new Map<number, number[]>();

  try {
    db.exec(`
      CREATE TABLE restaurants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        external_id TEXT,
        name TEXT NOT NULL,
        address TEXT NOT NULL DEFAULT '100 Main St',
        city TEXT NOT NULL DEFAULT 'San Jose',
        postal_code TEXT NOT NULL DEFAULT '95113',
        lat REAL,
        lng REAL,
        phone TEXT,
        website_url TEXT,
        source_type TEXT
      );

      CREATE TABLE dishes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        restaurant_id INTEGER NOT NULL,
        raw_name TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        native_name TEXT,
        category TEXT,
        description TEXT,
        price_raw TEXT,
        price_min_cents INTEGER,
        is_addon INTEGER NOT NULL DEFAULT 0,
        flavor_tags TEXT NOT NULL DEFAULT '[]',
        dietary_tags TEXT NOT NULL DEFAULT '[]',
        source_url TEXT NOT NULL DEFAULT 'https://fixture-menu.test/menu'
      );

      CREATE INDEX idx_dishes_restaurant_id ON dishes(restaurant_id);

      CREATE VIRTUAL TABLE dishes_fts USING fts5(
        raw_name,
        canonical_name,
        native_name,
        description,
        flavor_tags,
        dietary_tags,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    if (withCjkFts) {
      db.exec(`
        CREATE VIRTUAL TABLE dishes_fts_cjk USING fts5(
          cjk_tokens,
          tokenize='unicode61'
        );
      `);
    }

    if (withEmbeddings) {
      db.exec(`
        CREATE TABLE dish_embeddings (
          dish_id INTEGER PRIMARY KEY,
          model_id TEXT NOT NULL,
          dims INTEGER NOT NULL,
          vector_i8 BLOB NOT NULL,
          l2_norm REAL NOT NULL
        );
      `);
    }

    const insertRestExplicit = db.prepare(`
      INSERT INTO restaurants (
        id, external_id, name, address, city, postal_code, lat, lng, phone, website_url, source_type
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRestAuto = db.prepare(`
      INSERT INTO restaurants (
        external_id, name, address, city, postal_code, lat, lng, phone, website_url, source_type
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertDish = db.prepare(`
      INSERT INTO dishes (
        restaurant_id, raw_name, canonical_name, native_name, category, description,
        price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare(`
      INSERT INTO dishes_fts (
        rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertCjk = withCjkFts
      ? db.prepare(`INSERT INTO dishes_fts_cjk (rowid, cjk_tokens) VALUES (?, ?)`)
      : null;
    const insertEmb = withEmbeddings
      ? db.prepare(`
          INSERT INTO dish_embeddings (dish_id, model_id, dims, vector_i8, l2_norm)
          VALUES (?, ?, ?, ?, ?)
        `)
      : null;

    db.exec('BEGIN');
    try {
      for (const r of restaurants) {
        let restId: number;
        if (r.id !== undefined) {
          insertRestExplicit.run(
            r.id,
            r.externalId ?? null,
            r.name,
            r.address ?? '100 Main St, San Jose, CA 95113',
            r.city ?? 'San Jose',
            r.postalCode ?? '95113',
            r.lat,
            r.lng,
            r.phone ?? null,
            r.websiteUrl ?? 'https://fixture-menu.test/menu',
            r.sourceType ?? 'official_site',
          );
          restId = r.id;
        } else {
          const info = insertRestAuto.run(
            r.externalId ?? null,
            r.name,
            r.address ?? '100 Main St, San Jose, CA 95113',
            r.city ?? 'San Jose',
            r.postalCode ?? '95113',
            r.lat,
            r.lng,
            r.phone ?? null,
            r.websiteUrl ?? 'https://fixture-menu.test/menu',
            r.sourceType ?? 'official_site',
          );
          restId = Number(info.lastInsertRowid);
        }

        restaurantIds.push(restId);
        const dishIds: number[] = [];

        for (const d of r.dishes) {
          const canonicalName = d.canonicalName ?? d.rawName;
          const flavorJson = JSON.stringify(d.flavorTags ?? []);
          const dietaryJson = JSON.stringify(d.dietaryTags ?? []);
          const dishInfo = insertDish.run(
            restId,
            d.rawName,
            canonicalName,
            d.nativeName ?? null,
            d.category ?? 'Main',
            d.description ?? null,
            d.priceRaw ?? '$15.95',
            d.priceMinCents ?? 1595,
            d.isAddon ?? 0,
            flavorJson,
            dietaryJson,
            d.sourceUrl ?? 'https://fixture-menu.test/menu',
          );
          const dishId = Number(dishInfo.lastInsertRowid);
          dishIds.push(dishId);

          insertFts.run(
            dishId,
            foldVietnameseD(d.rawName),
            foldVietnameseD(canonicalName),
            foldVietnameseD(d.nativeName ?? ''),
            foldVietnameseD(d.description ?? ''),
            (d.flavorTags ?? []).join(' '),
            (d.dietaryTags ?? []).join(' '),
          );

          if (insertCjk && d.cjkTokens) {
            insertCjk.run(dishId, d.cjkTokens);
          }

          if (insertEmb && d.embedding) {
            const i8 =
              d.embedding instanceof Int8Array
                ? d.embedding
                : Int8Array.from(d.embedding);
            const blob = new Uint8Array(i8.buffer, i8.byteOffset, i8.byteLength);
            insertEmb.run(
              dishId,
              modelId,
              i8.length,
              blob,
              computeL2NormInt8(i8),
            );
          }
        }

        dishIdsByRestaurant.set(restId, dishIds);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }

  return { dbPath, restaurantIds, dishIdsByRestaurant };
}

/**
 * Builds a legacy SQLite cache.db containing the pre-multi-shard
 * `restaurant_place_links(indexer_restaurant_id INTEGER PRIMARY KEY, ...)` table
 * to verify migration + post-migration reverse index creation.
 */
export function createLegacyLinksCacheDb(
  cachePath: string,
  rows: Array<{
    indexerRestaurantId: number;
    googlePlaceId: string;
    matchedAt: number;
  }>,
): void {
  const db = new DatabaseSync(cachePath);
  try {
    db.exec(`
      CREATE TABLE restaurant_place_links (
        indexer_restaurant_id INTEGER PRIMARY KEY,
        google_place_id TEXT NOT NULL,
        matched_at INTEGER NOT NULL
      );
    `);
    const stmt = db.prepare(`
      INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at)
      VALUES (?, ?, ?)
    `);
    for (const row of rows) {
      stmt.run(row.indexerRestaurantId, row.googlePlaceId, row.matchedAt);
    }
  } finally {
    db.close();
  }
}

export async function seedCacheState(
  cache: DishCacheStore,
  seed: {
    links?: Array<{ key: string; googlePlaceId: string }>;
    places?: CachedPlace[];
    verifications?: Array<{
      placeId: string;
      dishKey: string;
      evidence: DishEvidence;
    }>;
  },
): Promise<void> {
  if (seed.places) {
    for (const p of seed.places) {
      await cache.upsertPlace(p);
    }
  }
  if (seed.links) {
    for (const l of seed.links) {
      await cache.setPlaceLink(l.key, l.googlePlaceId);
    }
  }
  if (seed.verifications) {
    for (const v of seed.verifications) {
      await cache.setVerification(v.placeId, v.dishKey, v.evidence);
    }
  }
}

export function makeCachedPlace(
  overrides: Partial<CachedPlace> & { placeId: string; name: string },
): CachedPlace {
  return {
    placeId: overrides.placeId,
    name: overrides.name,
    address: overrides.address ?? '100 Main St, San Jose, CA 95113',
    city: overrides.city ?? 'San Jose',
    lat: overrides.lat ?? ORIGIN_SAN_JOSE.lat,
    lng: overrides.lng ?? ORIGIN_SAN_JOSE.lng,
    rating: overrides.rating === undefined ? 4.5 : overrides.rating,
    ratingCount: overrides.ratingCount ?? 220,
    priceLevel:
      overrides.priceLevel === undefined ? ('$$' as PriceLevel) : overrides.priceLevel,
    isOpenNow: overrides.isOpenNow === undefined ? true : overrides.isOpenNow,
    todayHours:
      overrides.todayHours === undefined ? '11:00 AM – 9:30 PM' : overrides.todayHours,
    websiteUri:
      overrides.websiteUri === undefined
        ? 'https://fixture-menu.test/menu'
        : overrides.websiteUri,
    googleMapsUri:
      overrides.googleMapsUri ??
      `https://www.google.com/maps/place/?q=place_id:${overrides.placeId}`,
    cuisineLabel: overrides.cuisineLabel ?? 'Vietnamese Restaurant',
    reviews: overrides.reviews ?? [],
    updatedAt: overrides.updatedAt ?? Date.now(),
  };
}

export function makeLocalMatchedRestaurant(
  overrides: Partial<LocalMatchedRestaurant> & {
    restaurantId: number;
    name: string;
  },
): LocalMatchedRestaurant {
  const shardId = overrides.shardId ?? 'bay-area';
  const restaurantKey =
    overrides.restaurantKey ?? `${shardId}:${overrides.restaurantId}`;
  const placeId = overrides.placeId ?? `local:${restaurantKey}`;
  const dishName =
    overrides.matchedDishes?.[0]?.name ?? 'Pho Tai';
  const clusterKey =
    overrides.matchedDishes?.[0]?.clusterKey ?? 'pho_tai';

  return {
    shardId,
    restaurantKey,
    externalId: overrides.externalId ?? null,
    restaurantId: overrides.restaurantId,
    placeId,
    matchTier: overrides.matchTier ?? 'confirmed_menu',
    name: overrides.name,
    address: overrides.address ?? '100 Main St, San Jose, CA 95113',
    city: overrides.city ?? 'San Jose',
    postalCode: overrides.postalCode ?? '95113',
    lat: overrides.lat ?? ORIGIN_SAN_JOSE.lat,
    lng: overrides.lng ?? ORIGIN_SAN_JOSE.lng,
    phone: overrides.phone === undefined ? '408-555-0100' : overrides.phone,
    websiteUrl:
      overrides.websiteUrl === undefined
        ? 'https://fixture-menu.test/menu'
        : overrides.websiteUrl,
    sourceType: overrides.sourceType ?? 'official_site',
    distanceMiles: overrides.distanceMiles ?? 1.2,
    bestRrfScore: overrides.bestRrfScore ?? 0.032,
    bestVectorScore:
      overrides.bestVectorScore === undefined ? 0.85 : overrides.bestVectorScore,
    matchedDishes: overrides.matchedDishes ?? [
      {
        dishId: overrides.restaurantId * 100 + 1,
        name: dishName,
        canonicalName: dishName,
        nativeName: null,
        price: '$15.95',
        description: 'Classic beef noodle soup',
        sourceUrl: 'https://fixture-menu.test/menu',
        clusterKey,
      },
    ],
    clusterLabels:
      overrides.clusterLabels ?? new Map([[clusterKey, dishName]]),
  };
}

export function makeCandidatePlace(
  overrides: Partial<CandidatePlace> & { placeId: string; name: string },
): CandidatePlace {
  return {
    ...makeCachedPlace(overrides),
    distanceMiles: overrides.distanceMiles ?? 2.0,
    isDirectDishHit: overrides.isDirectDishHit ?? true,
  };
}

export function makeDishExpansion(
  overrides: Partial<DishExpansion> = {},
): DishExpansion {
  const raw = overrides.rawQuery ?? 'sup cua';
  return {
    rawQuery: raw,
    queryType: overrides.queryType ?? 'dish',
    canonicalName: overrides.canonicalName ?? 'Súp Cua',
    variants: overrides.variants ?? ['sup cua', 'súp cua', 'crab soup'],
    modifiers: overrides.modifiers ?? [],
    inferredCuisine: overrides.inferredCuisine ?? 'Vietnamese',
    relatedCousins: overrides.relatedCousins ?? ['banh canh cua'],
    openLateRequested: overrides.openLateRequested ?? false,
    searchQueries: overrides.searchQueries ?? ['sup cua', 'Vietnamese restaurant'],
    ...(overrides.suggestedDishes
      ? { suggestedDishes: overrides.suggestedDishes }
      : {}),
    ...(overrides.selectedDishes
      ? { selectedDishes: overrides.selectedDishes }
      : {}),
  };
}

export function makeSearchRunEvent(
  overrides: Partial<import('../../server/src/telemetry/types.js').SearchRunEvent> & {
    searchId: string;
  },
): import('../../server/src/telemetry/types.js').SearchRunEvent {
  return {
    searchId: overrides.searchId,
    sessionId: overrides.sessionId ?? null,
    sourceApp: overrides.sourceApp ?? 'web_server',
    createdAt: overrides.createdAt ?? Date.now(),
    queryRaw: overrides.queryRaw ?? 'pho ga',
    queryNorm: overrides.queryNorm ?? 'pho ga',
    queryType: overrides.queryType ?? 'dish',
    selectedDishes: overrides.selectedDishes ?? [],
    literal: overrides.literal ?? false,
    refresh: overrides.refresh ?? false,
    offset: overrides.offset ?? 0,
    latRound: overrides.latRound ?? 37.34,
    lngRound: overrides.lngRound ?? -121.89,
    presetId: overrides.presetId ?? null,
    requestedRadiusMi: overrides.requestedRadiusMi ?? 5,
    effectiveRadiusMi: overrides.effectiveRadiusMi ?? 5,
    widened: overrides.widened ?? false,
    inIndexedCoverage: overrides.inIndexedCoverage ?? true,
    searchSource: overrides.searchSource ?? 'local_index',
    mockMode: overrides.mockMode ?? false,
    confirmedCount: overrides.confirmedCount ?? 6,
    mentionedCount: overrides.mentionedCount ?? 0,
    similarCount: overrides.similarCount ?? 0,
    cuisineOnlyCount: overrides.cuisineOnlyCount ?? 0,
    chipCount: overrides.chipCount ?? 0,
    stageB: overrides.stageB ?? {
      candidates: 0,
      cacheHits: 0,
      exact: 0,
      similar: 0,
      reject: 0,
      omitted: 0,
      failedClosed: false,
    },
    hydeUsed: overrides.hydeUsed ?? false,
    hydeCacheHit: overrides.hydeCacheHit ?? false,
    vectorUsed: overrides.vectorUsed ?? false,
    ttfrMs: overrides.ttfrMs ?? 15,
    totalMs: overrides.totalMs ?? 100,
    localIndexMs: overrides.localIndexMs ?? 10,
    hydrationMs: overrides.hydrationMs ?? 60,
    estCostUsd: overrides.estCostUsd ?? 0.02,
    bedrockCalls: overrides.bedrockCalls ?? 0,
    bedrockInputTokens: overrides.bedrockInputTokens ?? 0,
    bedrockOutputTokens: overrides.bedrockOutputTokens ?? 0,
    cohereEmbedTokens: overrides.cohereEmbedTokens ?? 0,
    groundingCalls: overrides.groundingCalls ?? 0,
    placesTextSearchCalls: overrides.placesTextSearchCalls ?? 0,
    placesReconcileCalls: overrides.placesReconcileCalls ?? 0,
    placesDetailsCalls: overrides.placesDetailsCalls ?? 1,
    geminiCalls: overrides.geminiCalls ?? 0,
    cacheHits: overrides.cacheHits ?? 0,
    cacheMisses: overrides.cacheMisses ?? 1,
    cacheBreakdown: overrides.cacheBreakdown ?? {},
    aborted: overrides.aborted ?? false,
    errorCode: overrides.errorCode ?? null,
    errorMessage: overrides.errorMessage ?? null,
  };
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

