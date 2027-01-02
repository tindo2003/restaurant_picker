import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { isWithinLocalIndexBounds } from '../../client/src/hooks/useDishSearch.js';
import type { LocalIndexStatus } from '../../shared/types.js';
import {
  DEFAULT_MENU_SHARD_ID,
  inferShardIdFromFilename,
  parseLocalMenuShards,
} from './config.js';
import {
  DishCacheDb,
  formatPlaceLinkKey,
  normalizePlaceLinkKey,
} from './db/cache.js';
import { geocodeLocation } from './services/geocode.js';
import { syncLocalMenuShardsFromS3 } from './services/localMenuDbSync.js';
import {
  buildGroundedDishChips,
  computeL2NormInt8,
  LocalMenuIndex,
  type LocalMatchedRestaurant,
} from './services/localMenuIndex.js';
import {
  CLOSED_PERMANENTLY_LINK_PREFIX,
  hydrateLocalRestaurants,
  isClosedPermanentlyLink,
  remapGroundedChipPlaceIds,
  UNMATCHED_PLACE_LINK_SENTINEL,
  type HydratorFetchFn,
} from './services/placesHydrator.js';
import { runDishSearchStream } from './services/searchEngine.js';

interface SeedSpot {
  externalId?: string;
  name: string;
  city: string;
  lat: number;
  lng: number;
  dishes: Array<{
    rawName: string;
    canonicalName: string;
    description?: string;
    price?: string;
    isAddon?: boolean;
    vector?: number[];
  }>;
}

function createRegionalShardDb(
  dbPath: string,
  spots: SeedSpot[],
  options: { includeExternalId?: boolean } = {},
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const withExt = options.includeExternalId !== false;
  try {
    db.exec(`
      CREATE TABLE restaurants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ${withExt ? 'external_id TEXT,' : ''}
        name TEXT NOT NULL,
        address TEXT NOT NULL DEFAULT '100 Main St',
        city TEXT NOT NULL DEFAULT '',
        postal_code TEXT NOT NULL DEFAULT '90001',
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
        flavor_tags TEXT,
        dietary_tags TEXT,
        source_url TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE dishes_fts USING fts5(
        raw_name,
        canonical_name,
        native_name,
        description,
        flavor_tags,
        dietary_tags,
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TABLE dish_embeddings (
        dish_id INTEGER PRIMARY KEY,
        model_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector_i8 BLOB NOT NULL,
        l2_norm REAL NOT NULL
      );
    `);

    db.exec('BEGIN');
    try {
      for (const spot of spots) {
        const r = withExt
          ? (db
              .prepare(
                `INSERT INTO restaurants (external_id, name, address, city, postal_code, lat, lng, website_url, source_type)
                 VALUES (?, ?, '100 Main St', ?, '90001', ?, ?, 'https://example.com/menu', 'official_site') RETURNING id`,
              )
              .get(
                spot.externalId ?? null,
                spot.name,
                spot.city,
                spot.lat,
                spot.lng,
              ) as { id: number })
          : (db
              .prepare(
                `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, website_url, source_type)
                 VALUES (?, '100 Main St', ?, '90001', ?, ?, 'https://example.com/menu', 'official_site') RETURNING id`,
              )
              .get(spot.name, spot.city, spot.lat, spot.lng) as { id: number });

        for (const dish of spot.dishes) {
          const d = db
            .prepare(
              `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
               VALUES (?, ?, ?, NULL, 'Main', ?, ?, 1500, ?, '["savory"]', '[]', 'https://example.com/menu') RETURNING id`,
            )
            .get(
              r.id,
              dish.rawName,
              dish.canonicalName,
              dish.description ?? '',
              dish.price ?? '$15.00',
              dish.isAddon ? 1 : 0,
            ) as { id: number };

          db.prepare(
            `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
             VALUES (?, ?, ?, '', ?, 'savory', '')`,
          ).run(d.id, dish.rawName, dish.canonicalName, dish.description ?? '');

          if (dish.vector && dish.vector.length > 0) {
            const i8 = new Int8Array(dish.vector);
            const norm = computeL2NormInt8(i8);
            db.prepare(
              `INSERT INTO dish_embeddings (dish_id, model_id, dims, vector_i8, l2_norm)
               VALUES (?, 'cohere.embed-multilingual-v3', ?, ?, ?)`,
            ).run(
              d.id,
              i8.length,
              new Uint8Array(i8.buffer, i8.byteOffset, i8.byteLength),
              norm,
            );
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }
}

describe('Multi-shard config parser (LOCAL_MENU_SHARDS)', () => {
  it('parses compact CSV and JSON array formats with canonical shard IDs and optional flags', () => {
    const dataDir = '/opt/dishmap/data';
    const csv = parseLocalMenuShards(
      'bay-area=s3://dishmap-bucket/bay-area-menus-compact.db,la=s3://dishmap-bucket/la-menus-compact.db?optional,s3://dishmap-bucket/sd-menus-compact.db?optional=true',
      dataDir,
    );
    expect(csv).toEqual([
      {
        id: 'bay-area',
        label: 'Bay Area Menu Index',
        dbPath: path.resolve(dataDir, 'bay-area-menus-compact.db'),
        s3Uri: 's3://dishmap-bucket/bay-area-menus-compact.db',
        optional: false,
      },
      {
        id: 'la',
        label: 'LA Menu Index',
        dbPath: path.resolve(dataDir, 'la-menus-compact.db'),
        s3Uri: 's3://dishmap-bucket/la-menus-compact.db',
        optional: true,
      },
      {
        id: 'sd',
        label: 'San Diego Menu Index',
        dbPath: path.resolve(dataDir, 'sd-menus-compact.db'),
        s3Uri: 's3://dishmap-bucket/sd-menus-compact.db',
        optional: true,
      },
    ]);

    const json = parseLocalMenuShards(
      JSON.stringify([
        {
          id: 'nyc',
          label: 'NYC Five Boroughs',
          s3Uri: 's3://dishmap-bucket/nyc-menus-compact.db',
          optional: true,
        },
        {
          dbPath: '/var/data/scc-menus-compact.db',
        },
      ]),
      dataDir,
    );
    expect(json[0]).toMatchObject({
      id: 'nyc',
      label: 'NYC Five Boroughs',
      optional: true,
    });
    expect(json[1]).toMatchObject({
      id: DEFAULT_MENU_SHARD_ID,
      dbPath: '/var/data/scc-menus-compact.db',
    });

    expect(inferShardIdFromFilename('scc-menus-compact.db')).toBe('bay-area');
    expect(inferShardIdFromFilename('bay-area-menus-compact.db')).toBe(
      'bay-area',
    );
    expect(inferShardIdFromFilename('oc-menus-compact.db')).toBe('oc');
  });

  it('rejects invalid shard IDs, duplicate IDs, duplicate dbPaths, and path traversal', () => {
    const dataDir = '/opt/dishmap/data';
    expect(() =>
      parseLocalMenuShards('BAD/ID=s3://bucket/a.db', dataDir),
    ).toThrow(/Invalid menu shard ID/i);

    expect(() =>
      parseLocalMenuShards(
        'la=s3://bucket/la1.db,la=s3://bucket/la2.db',
        dataDir,
      ),
    ).toThrow(/Duplicate shard ID/i);

    expect(() =>
      parseLocalMenuShards(
        'la=s3://bucket/same.db,oc=s3://bucket/same.db',
        dataDir,
      ),
    ).toThrow(/Duplicate local DB path/i);

    expect(() =>
      parseLocalMenuShards('la=../../etc/passwd.db', dataDir),
    ).toThrow(/Path traversal/i);

    expect(() =>
      parseLocalMenuShards(
        JSON.stringify([{ id: 'la', dbPath: '../escape.db' }]),
        dataDir,
      ),
    ).toThrow(/Path traversal/i);
  });
});

describe('Shard-safe restaurant_place_links migration & cross-shard isolation', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-multishard-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('migrates legacy integer restaurant_place_links to bay-area:<id>, preserves sentinels verbatim, and is idempotent', async () => {
    const dir = makeTempDir();
    const cachePath = path.join(dir, 'cache.db');

    // Pre-create exact legacy production schema
    const legacyDb = new DatabaseSync(cachePath);
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE restaurant_place_links (
        indexer_restaurant_id INTEGER PRIMARY KEY,
        google_place_id TEXT NOT NULL,
        matched_at INTEGER NOT NULL
      );
    `);
    legacyDb
      .prepare(
        'INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at) VALUES (?, ?, ?)',
      )
      .run(42, 'ChIJ-PROD-SCC-42', 1700000001000);
    legacyDb
      .prepare(
        'INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at) VALUES (?, ?, ?)',
      )
      .run(99, UNMATCHED_PLACE_LINK_SENTINEL, 1700000002000);
    legacyDb
      .prepare(
        'INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at) VALUES (?, ?, ?)',
      )
      .run(105, `${CLOSED_PERMANENTLY_LINK_PREFIX}:ChIJ-CLOSED-105`, 1700000003000);
    legacyDb.close();

    // First open triggers atomic migration
    const cache1 = new DishCacheDb(cachePath);
    try {
      const link42ByNum = await cache1.getPlaceLink(42);
      const link42ByKey = await cache1.getPlaceLink('bay-area:42');
      expect(link42ByNum).toEqual({
        restaurantKey: 'bay-area:42',
        shardId: 'bay-area',
        indexerRestaurantId: 42,
        googlePlaceId: 'ChIJ-PROD-SCC-42',
        matchedAt: 1700000001000,
      });
      expect(link42ByKey).toEqual(link42ByNum);

      const link99 = await cache1.getPlaceLink('bay-area:99');
      expect(link99?.googlePlaceId).toBe(UNMATCHED_PLACE_LINK_SENTINEL);
      expect(link99?.matchedAt).toBe(1700000002000);

      const link105 = await cache1.getPlaceLink('bay-area:105');
      expect(link105?.googlePlaceId).toBe(
        `${CLOSED_PERMANENTLY_LINK_PREFIX}:ChIJ-CLOSED-105`,
      );
      expect(link105?.matchedAt).toBe(1700000003000);

      // Non-colliding LA & LA-county rows with identical numeric id=42
      await cache1.setPlaceLink('la:42', 'ChIJ-LA-42');
      await cache1.setPlaceLink('la-county:42', 'ChIJ-LA-COUNTY-42');
      expect((await cache1.getPlaceLink('la:42'))?.googlePlaceId).toBe(
        'ChIJ-LA-42',
      );
      expect((await cache1.getPlaceLink('bay-area:42'))?.googlePlaceId).toBe(
        'ChIJ-PROD-SCC-42',
      );

      // B-tree range delete for 'la' must NOT delete 'la-county' or 'bay-area'
      const deleted = await cache1.deletePlaceLinksForShard('la');
      expect(deleted).toBe(1);
      expect(await cache1.getPlaceLink('la:42')).toBeNull();
      expect((await cache1.getPlaceLink('la-county:42'))?.googlePlaceId).toBe(
        'ChIJ-LA-COUNTY-42',
      );
      expect((await cache1.getPlaceLink('bay-area:42'))?.googlePlaceId).toBe(
        'ChIJ-PROD-SCC-42',
      );
    } finally {
      cache1.close();
    }

    // Re-open twice to verify 100% idempotency
    const cache2 = new DishCacheDb(cachePath);
    try {
      expect((await cache2.getPlaceLink(42))?.googlePlaceId).toBe(
        'ChIJ-PROD-SCC-42',
      );
      expect(normalizePlaceLinkKey(42)).toBe('bay-area:42');
      expect(formatPlaceLinkKey('OC', 7)).toBe('oc:7');
    } finally {
      cache2.close();
    }
  });

  it('migrates an empty legacy restaurant_place_links table cleanly without SQLITE_MISMATCH on string keys', async () => {
    const dir = makeTempDir();
    const cachePath = path.join(dir, 'empty-legacy-cache.db');
    const legacyDb = new DatabaseSync(cachePath);
    legacyDb.exec(`
      CREATE TABLE restaurant_place_links (
        indexer_restaurant_id INTEGER PRIMARY KEY,
        google_place_id TEXT NOT NULL,
        matched_at INTEGER NOT NULL
      );
    `);
    legacyDb.close();

    const cache = new DishCacheDb(cachePath);
    try {
      await cache.setPlaceLink('la:1', 'ChIJ-LA-1');
      expect((await cache.getPlaceLink('la:1'))?.googlePlaceId).toBe(
        'ChIJ-LA-1',
      );
    } finally {
      cache.close();
    }
  });

  it('normalizes explicit <shard>:<id> prefixes to lowercase across setPlaceLink, getPlaceLink, and deletePlaceLinksForShard', async () => {
    expect(normalizePlaceLinkKey('LA:77')).toBe('la:77');
    expect(normalizePlaceLinkKey(' Bay-Area : 42 ')).toBe('bay-area:42');
    expect(() => normalizePlaceLinkKey('BAD!:77')).toThrow(/Invalid menu shard ID/i);
    expect(() => normalizePlaceLinkKey('LA:')).toThrow(/restaurant ID/i);

    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      await cache.setPlaceLink('LA:77', 'ChIJ-LA-UPPER-77');
      const byLower = await cache.getPlaceLink('la:77');
      expect(byLower).toMatchObject({
        restaurantKey: 'la:77',
        shardId: 'la',
        indexerRestaurantId: 77,
        googlePlaceId: 'ChIJ-LA-UPPER-77',
      });
      const byUpper = await cache.getPlaceLink('LA:77');
      expect(byUpper).toEqual(byLower);

      const deleted = await cache.deletePlaceLinksForShard('LA');
      expect(deleted).toBe(1);
      expect(await cache.getPlaceLink('la:77')).toBeNull();
    } finally {
      cache.close();
    }
  });

  it('isolates identical restaurantId=1 across bay-area & la shards during hydration and deduplicates same resolved Google placeId', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    const makeLocal = (
      shardId: string,
      restaurantId: number,
      name: string,
      lat: number,
      lng: number,
      dishName: string,
      clusterKey: string,
      tier: 'confirmed_menu' | 'similar_dish' = 'confirmed_menu',
    ): LocalMatchedRestaurant => ({
      shardId,
      restaurantKey: `${shardId}:${restaurantId}`,
      restaurantId,
      placeId: `local:${shardId}:${restaurantId}`,
      matchTier: tier,
      name,
      address: '100 Main St',
      city: shardId === 'bay-area' ? 'San Jose' : 'Los Angeles',
      postalCode: shardId === 'bay-area' ? '95112' : '90012',
      lat,
      lng,
      phone: null,
      websiteUrl: 'https://example.com',
      sourceType: 'official_site',
      distanceMiles: 1.0,
      bestRrfScore: 0.05,
      bestVectorScore: 0.85,
      matchedDishes: [
        {
          dishId: 100 + restaurantId,
          name: dishName,
          canonicalName: dishName,
          nativeName: null,
          price: '$15.00',
          description: null,
          sourceUrl: 'https://example.com',
          clusterKey,
        },
      ],
      clusterLabels: new Map([[clusterKey, dishName]]),
    });

    const bay1 = makeLocal(
      'bay-area',
      1,
      'Bay Pho Spot',
      37.332,
      -121.856,
      'Pho Tai',
      'pho_tai',
    );
    const la1 = makeLocal(
      'la',
      1,
      'LA Closed Noodle',
      34.052,
      -118.243,
      'Bun Bo Hue',
      'bun_bo_hue',
    );
    const bay2 = makeLocal(
      'bay-area',
      2,
      'Bay Bun Spot',
      37.334,
      -121.858,
      'Bun Rieu',
      'bun_rieu',
    );

    const detailsById: Record<string, Record<string, unknown>> = {
      'ChIJ-LA-CLOSED-1': {
        id: 'ChIJ-LA-CLOSED-1',
        displayName: { text: 'LA Closed Noodle' },
        formattedAddress: '100 Main St, Los Angeles, CA 90012',
        location: { latitude: 34.052, longitude: -118.243 },
        businessStatus: 'CLOSED_PERMANENTLY',
      },
      'ChIJ-BAY-OPEN-1': {
        id: 'ChIJ-BAY-OPEN-1',
        displayName: { text: 'Bay Pho Spot' },
        formattedAddress: '100 Main St, San Jose, CA 95112',
        location: { latitude: 37.332, longitude: -121.856 },
        businessStatus: 'OPERATIONAL',
        rating: 4.6,
        userRatingCount: 300,
      },
      'ChIJ-BAY-OPEN-2': {
        id: 'ChIJ-BAY-OPEN-2',
        displayName: { text: 'Bay Bun Spot' },
        formattedAddress: '100 Main St, San Jose, CA 95112',
        location: { latitude: 37.334, longitude: -121.858 },
        businessStatus: 'OPERATIONAL',
        rating: 4.5,
        userRatingCount: 200,
      },
    };

    const mockFetch: HydratorFetchFn = async (url, init) => {
      if (url.includes(':searchText')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          textQuery?: string;
        };
        const q = (body.textQuery ?? '').toLowerCase();
        const id = q.includes('la closed')
          ? 'ChIJ-LA-CLOSED-1'
          : q.includes('bay pho')
            ? 'ChIJ-BAY-OPEN-1'
            : 'ChIJ-BAY-OPEN-2';
        return new Response(JSON.stringify({ places: [{ id }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const match = /\/places\/([^/?]+)$/.exec(url);
      if (match) {
        const place = detailsById[decodeURIComponent(match[1])];
        if (place) {
          return new Response(JSON.stringify(place), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const chips = buildGroundedDishChips([bay1, la1, bay2]);
      expect(chips.length).toBe(3);

      const res = await hydrateLocalRestaurants([bay1, la1, bay2], cache, {
        apiKey: 'test-key',
        fetchImpl: mockFetch,
      });

      // la:1 is closed, bay-area:1 (same restaurantId=1!) MUST remain operational and intact
      expect(res.closedFilteredCount).toBe(1);
      expect(res.excludedLocalPlaceIds.has('local:la:1')).toBe(true);
      expect(res.excludedLocalPlaceIds.has('local:bay-area:1')).toBe(false);
      expect(res.restaurants.map((r) => r.placeId)).toEqual([
        'ChIJ-BAY-OPEN-1',
        'ChIJ-BAY-OPEN-2',
      ]);
      expect(res.restaurants[0].indexerShardId).toBe('bay-area');
      expect(res.restaurants[0].indexerRestaurantKey).toBe('bay-area:1');

      expect((await cache.getPlaceLink('bay-area:1'))?.googlePlaceId).toBe(
        'ChIJ-BAY-OPEN-1',
      );
      expect(
        isClosedPermanentlyLink(
          (await cache.getPlaceLink('la:1'))!.googlePlaceId,
        ),
      ).toBe(true);

      const remappedChips = remapGroundedChipPlaceIds(
        chips,
        res.placeIdRemap,
        res.excludedLocalPlaceIds,
      );
      expect(remappedChips.map((c) => c.id).sort()).toEqual([
        'bun_rieu',
        'pho_tai',
      ]);

      // Now test border dedupe when two shards hydrate to the SAME Google placeId
      const borderSimilar = makeLocal(
        'la',
        50,
        'Border Taco House',
        33.86,
        -118.06,
        'Carne Asada Taco',
        'carne_asada',
        'similar_dish',
      );
      const borderConfirmed = makeLocal(
        'oc',
        75,
        'Border Taco House',
        33.86,
        -118.06,
        'Al Pastor Taco',
        'al_pastor',
        'confirmed_menu',
      );
      await cache.setPlaceLink('la:50', 'ChIJ-SHARED-BORDER');
      await cache.setPlaceLink('oc:75', 'ChIJ-SHARED-BORDER');
      await cache.upsertPlace({
        placeId: 'ChIJ-SHARED-BORDER',
        name: 'Border Taco House',
        address: '100 Border Blvd, Cerritos, CA',
        city: 'Cerritos',
        lat: 33.86,
        lng: -118.06,
        rating: 4.7,
        ratingCount: 512,
        priceLevel: '$',
        isOpenNow: true,
        todayHours: '10:00 AM – 10:00 PM',
        websiteUri: 'https://bordertacos.example.com',
        googleMapsUri: 'https://maps.google.com/?cid=1',
        cuisineLabel: 'Mexican Restaurant',
        businessStatus: 'OPERATIONAL',
        reviews: [],
        updatedAt: Date.now(),
      });

      const deduped = await hydrateLocalRestaurants(
        [borderSimilar, borderConfirmed],
        cache,
        { skipNetwork: true },
      );
      expect(deduped.restaurants.length).toBe(1);
      expect(deduped.restaurants[0].placeId).toBe('ChIJ-SHARED-BORDER');
      // Higher tier (confirmed_menu) wins over similar_dish
      expect(deduped.restaurants[0].evidence.tier).toBe('confirmed_menu');
    } finally {
      cache.close();
    }
  });
});

describe('Multi-shard LocalMenuIndex routing, border dedupe, and concurrent hot-reload', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-ms-index-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('routes 0, 1, and 2-overlapping border shards with shared HyDE/Stage B and cross-shard dedupe', async () => {
    const dir = makeTempDir();
    const bayPath = path.join(dir, 'bay-area-menus-compact.db');
    const laPath = path.join(dir, 'la-menus-compact.db');
    const ocPath = path.join(dir, 'oc-menus-compact.db');

    createRegionalShardDb(bayPath, [
      {
        externalId: 'overture:bay-1',
        name: 'San Jose Pho House',
        city: 'SAN JOSE',
        lat: 37.332,
        lng: -121.856,
        dishes: [
          {
            rawName: 'Birria Tacos',
            canonicalName: 'Birria Tacos',
            vector: [100, 10, 0, 0],
          },
        ],
      },
      {
        externalId: 'overture:bay-2',
        name: 'San Jose Noodle Bar',
        city: 'SAN JOSE',
        lat: 37.334,
        lng: -121.858,
        dishes: [
          {
            rawName: 'Birria Tacos',
            canonicalName: 'Birria Tacos',
            vector: [98, 12, 0, 0],
          },
        ],
      },
      {
        externalId: 'overture:bay-3',
        name: 'San Jose Taqueria',
        city: 'SAN JOSE',
        lat: 37.336,
        lng: -121.86,
        dishes: [
          {
            rawName: 'Birria Tacos',
            canonicalName: 'Birria Tacos',
            vector: [95, 15, 0, 0],
          },
        ],
      },
    ]);

    // LA shard: 2 spots near Cerritos/Artesia border (including 1 shared border spot by external_id + 1 by coords/name)
    createRegionalShardDb(laPath, [
      {
        externalId: 'overture:border-shared-ext',
        name: 'Cerritos Birria Kitchen',
        city: 'CERRITOS',
        lat: 33.861,
        lng: -118.062,
        dishes: [
          {
            rawName: 'Quesabirria Tacos',
            canonicalName: 'Birria Tacos',
            description: 'Crispy birria tacos with consome',
            vector: [100, 20, 0, 0],
          },
        ],
      },
      {
        externalId: 'overture:la-only-1',
        name: 'Artesia Street Tacos',
        city: 'ARTESIA',
        lat: 33.865,
        lng: -118.081,
        dishes: [
          {
            rawName: 'Birria Tacos',
            canonicalName: 'Birria Tacos',
            vector: [99, 18, 0, 0],
          },
        ],
      },
      {
        externalId: 'overture:la-coord-dup',
        name: 'La Palma Birria Grill',
        city: 'LA PALMA',
        lat: 33.85,
        lng: -118.045,
        dishes: [
          {
            rawName: 'Birria Tacos',
            canonicalName: 'Birria Tacos',
            vector: [96, 15, 0, 0],
          },
        ],
      },
    ]);

    // OC shard: overlaps border with same external_id + same coord/name spot + 1 unique OC spot
    createRegionalShardDb(ocPath, [
      {
        externalId: 'overture:border-shared-ext',
        name: 'Cerritos Birria Kitchen',
        city: 'CERRITOS',
        lat: 33.861,
        lng: -118.062,
        dishes: [
          {
            rawName: 'Birria Ramen',
            canonicalName: 'Birria Ramen',
            description: 'Birria beef broth with ramen noodles',
            vector: [90, 20, 0, 0],
          },
        ],
      },
      {
        externalId: 'overture:oc-different-ext-same-spot',
        name: 'La Palma Birria Grill',
        city: 'LA PALMA',
        lat: 33.8501,
        lng: -118.0451,
        dishes: [
          {
            rawName: 'Birria Tacos',
            canonicalName: 'Birria Tacos',
            vector: [95, 14, 0, 0],
          },
        ],
      },
      {
        externalId: 'overture:oc-only-1',
        name: 'Buena Park Birria Spot',
        city: 'BUENA PARK',
        lat: 33.858,
        lng: -118.015,
        dishes: [
          {
            rawName: 'Birria Tacos',
            canonicalName: 'Birria Tacos',
            vector: [97, 16, 0, 0],
          },
        ],
      },
    ]);

    let embedCalls = 0;
    let stageBCalls = 0;
    const cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      shards: [
        {
          id: 'bay-area',
          label: 'Bay Area Menu Index',
          dbPath: bayPath,
          s3Uri: null,
          optional: false,
        },
        {
          id: 'la',
          label: 'LA Menu Index',
          dbPath: laPath,
          s3Uri: null,
          optional: false,
        },
        {
          id: 'oc',
          label: 'Orange County Menu Index',
          dbPath: ocPath,
          s3Uri: null,
          optional: false,
        },
        {
          id: 'sd',
          label: 'San Diego Menu Index',
          dbPath: path.join(dir, 'missing-sd.db'),
          s3Uri: null,
          optional: true,
        },
      ],
      minCoverageRestaurants: 3,
      hydeFn: async () => ({
        hydeText: 'Birria tacos slow braised beef consome',
        canonicalTitle: 'Birria Tacos',
        modelId: 'test-hyde',
      }),
      embedQueryFn: async () => {
        embedCalls += 1;
        const vector = new Int8Array([100, 15, 0, 0]);
        return { vector, l2Norm: computeL2NormInt8(vector) };
      },
      stageBClassifyFn: async ({ candidates }) => {
        stageBCalls += 1;
        return {
          verdicts: new Map(
            candidates.map((c) => [c.signatureHash, 'exact' as const]),
          ),
          modelId: 'test-stageb',
        };
      },
    });

    try {
      const status = index.getStatus();
      expect(status.enabled).toBe(true);
      expect(status.restaurantCount).toBe(9);
      expect(status.shards?.length).toBe(4);
      expect(status.shards?.find((s) => s.id === 'sd')?.enabled).toBe(false);

      // 0 intersecting shards: Fresno (Central CA between Bay Area and LA)
      expect(index.isInIndexedCoverage(36.7378, -119.7871, 5)).toBe(false);
      const centralCaRes = await index.searchLocalIndex({
        query: 'birria tacos',
        lat: 36.7378,
        lng: -119.7871,
        radiusMiles: 10,
        cache,
      });
      expect(centralCaRes.restaurants).toEqual([]);
      expect(embedCalls).toBe(0);
      expect(stageBCalls).toBe(0);

      // 1 intersecting shard: Bay Area
      expect(index.isInIndexedCoverage(37.333, -121.857, 5)).toBe(true);
      const bayRes = await index.searchLocalIndex({
        query: 'birria tacos',
        lat: 37.333,
        lng: -121.857,
        radiusMiles: 5,
        cache,
      });
      expect(bayRes.confirmedRestaurantCount).toBe(3);
      expect(bayRes.indexLabel).toBe('Bay Area Menu Index');
      expect(bayRes.restaurants.every((r) => r.shardId === 'bay-area')).toBe(
        true,
      );
      expect(
        bayRes.restaurants.every((r) => r.placeId.startsWith('local:bay-area:')),
      ).toBe(true);

      // 2 overlapping border shards: LA + OC border (Cerritos / Buena Park)
      expect(index.isInIndexedCoverage(33.86, -118.04, 5)).toBe(true);
      embedCalls = 0;
      stageBCalls = 0;
      const borderRes = await index.searchLocalIndex({
        query: 'birria tacos',
        lat: 33.86,
        lng: -118.04,
        radiusMiles: 5,
        cache,
        refresh: true, // force fresh HyDE/embed/Stage B to prove they run ONCE across 2 shards
      });

      // Exactly ONE embed call and ONE Stage B call across both shards!
      expect(embedCalls).toBe(1);
      expect(stageBCalls).toBe(1);

      // 6 total rows across LA+OC collapse to 4 unique physical restaurants:
      // 1) Cerritos Birria Kitchen (deduped by external_id)
      // 2) La Palma Birria Grill (deduped by <= 0.05 mi + normalized name)
      // 3) Artesia Street Tacos (la only)
      // 4) Buena Park Birria Spot (oc only)
      expect(borderRes.confirmedRestaurantCount).toBe(4);
      const names = borderRes.restaurants.map((r) => r.name).sort();
      expect(names).toEqual([
        'Artesia Street Tacos',
        'Buena Park Birria Spot',
        'Cerritos Birria Kitchen',
        'La Palma Birria Grill',
      ]);
      expect(borderRes.indexLabel).toBe('Local Menu Index');
    } finally {
      index.close();
      cache.close();
    }
  });

  it('keeps an in-flight async search alive across concurrent reloadShard() swap via refcounted ShardHandle pinning', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bay-area-menus-compact.db');
    const v2TmpPath = path.join(dir, 'bay-area-v2.db');

    createRegionalShardDb(dbPath, [
      {
        name: 'V1 Pho Spot',
        city: 'SAN JOSE',
        lat: 37.332,
        lng: -121.856,
        dishes: [
          {
            rawName: 'Sup Cua',
            canonicalName: 'Sup Cua',
            vector: [100, 0, 0, 0],
          },
          {
            rawName: 'Vector Only Crab Broth',
            canonicalName: 'Crab Broth',
            vector: [99, 5, 0, 0],
          },
        ],
      },
    ]);

    createRegionalShardDb(v2TmpPath, [
      {
        name: 'V1 Pho Spot',
        city: 'SAN JOSE',
        lat: 37.332,
        lng: -121.856,
        dishes: [
          {
            rawName: 'Sup Cua',
            canonicalName: 'Sup Cua',
            vector: [100, 0, 0, 0],
          },
        ],
      },
      {
        name: 'V2 Brand New Kitchen',
        city: 'SAN JOSE',
        lat: 37.334,
        lng: -121.858,
        dishes: [
          {
            rawName: 'Sup Cua Dac Biet',
            canonicalName: 'Sup Cua',
            vector: [100, 2, 0, 0],
          },
        ],
      },
    ]);

    let enteredEmbed!: () => void;
    const enteredEmbedPromise = new Promise<void>((resolve) => {
      enteredEmbed = resolve;
    });
    let releaseEmbed!: () => void;
    const gateEmbedPromise = new Promise<void>((resolve) => {
      releaseEmbed = resolve;
    });
    let embedCallCount = 0;

    const cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      shards: [
        {
          id: 'bay-area',
          label: 'Bay Area Menu Index',
          dbPath,
          s3Uri: null,
          optional: false,
        },
      ],
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async () => {
        embedCallCount += 1;
        if (embedCallCount === 1) {
          enteredEmbed();
          await gateEmbedPromise;
        }
        const vector = new Int8Array([100, 2, 0, 0]);
        return { vector, l2Norm: computeL2NormInt8(vector) };
      },
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        ),
        modelId: 'test-stageb',
      }),
    });

    try {
      // Launch Search #1 (runs Step 1 FTS5 on v1, then pauses inside Step 2 embedQueryFn before Step 3 vector scan!)
      const inFlightSearch = index.searchLocalIndex({
        query: 'sup cua',
        lat: 37.332,
        lng: -121.856,
        radiusMiles: 5,
        cache,
      });

      await enteredEmbedPromise;

      // Atomically swap file on disk and trigger hot reload WHILE Search #1 is suspended mid-flight
      fs.renameSync(v2TmpPath, dbPath);
      const reloaded = index.reloadShard('bay-area', dbPath);
      expect(reloaded).toBe(true);
      expect(index.getStatus().restaurantCount).toBe(2);

      // Resume Search #1 -> Step 3 vector scan + hydration MUST complete cleanly on pinned v1 handle!
      releaseEmbed();
      const v1Result = await inFlightSearch;
      expect(v1Result.usedVector).toBe(true);
      expect(v1Result.restaurants.map((r) => r.name)).toEqual(['V1 Pho Spot']);

      // Search #2 immediately sees the newly reloaded v2 shard!
      const v2Result = await index.searchLocalIndex({
        query: 'sup cua',
        lat: 37.332,
        lng: -121.856,
        radiusMiles: 5,
        cache,
      });
      expect(v2Result.restaurants.map((r) => r.name).sort()).toEqual([
        'V1 Pho Spot',
        'V2 Brand New Kitchen',
      ]);

      // Rejecting an invalid DB during reloadShard preserves v2 untouched
      const corruptPath = path.join(dir, 'corrupt.db');
      fs.writeFileSync(corruptPath, 'not a sqlite file at all');
      expect(index.reloadShard('bay-area', corruptPath)).toBe(false);
      expect(index.getStatus().restaurantCount).toBe(2);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('does not let nearer 0-dish or addon-only restaurants consume maxVectorScanRestaurants slots and evict valid menus', async () => {
    const dir = makeTempDir();
    const laPath = path.join(dir, 'la-dense-metro.db');

    const spots: SeedSpot[] = [];
    // 600 nearer unextracted (0-dish) restaurants clustered within ~2.1 miles of center
    for (let i = 0; i < 600; i++) {
      spots.push({
        externalId: `overture:la-empty-${i}`,
        name: `Unextracted Spot ${i}`,
        city: 'LOS ANGELES',
        lat: 34.0522 + i * 0.00005,
        lng: -118.2437,
        dishes: [],
      });
    }
    // 10 nearer addon-only restaurants (must also be excluded by +d.is_addon = 0)
    for (let i = 0; i < 10; i++) {
      spots.push({
        externalId: `overture:la-addon-${i}`,
        name: `Addon Only Spot ${i}`,
        city: 'LOS ANGELES',
        lat: 34.053 + i * 0.0001,
        lng: -118.2437,
        dishes: [
          {
            rawName: 'Extra Chili Oil',
            canonicalName: 'Extra Chili Oil',
            isAddon: true,
            vector: [100, 0, 0, 0],
          },
        ],
      });
    }
    // 1 farther restaurant (~3.4 miles away) with a valid non-addon embedded dish
    // whose text intentionally does NOT match the query via FTS5 (vector-only recall)
    spots.push({
      externalId: 'overture:la-valid-far',
      name: 'Farther Indexed Kitchen',
      city: 'LOS ANGELES',
      lat: 34.102,
      lng: -118.2437,
      dishes: [
        {
          rawName: 'Chef Signature House Bowl',
          canonicalName: 'Chef Signature House Bowl',
          description: 'Seasonal house specialty',
          vector: [100, 0, 0, 0],
        },
      ],
    });

    createRegionalShardDb(laPath, spots);

    const cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      shards: [
        {
          id: 'la',
          label: 'LA Menu Index',
          dbPath: laPath,
          s3Uri: null,
          optional: false,
        },
      ],
      minCoverageRestaurants: 1,
      maxVectorScanRestaurants: 500,
      hydeFn: async () => null,
      embedQueryFn: async () => {
        const vector = new Int8Array([100, 0, 0, 0]);
        return { vector, l2Norm: computeL2NormInt8(vector) };
      },
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [c.signatureHash, 'exact' as const]),
        ),
        modelId: 'test-stageb',
      }),
    });

    try {
      expect(index.getStatus().restaurantCount).toBe(1);
      const res = await index.searchLocalIndex({
        query: 'rich slow simmered bone broth',
        lat: 34.0522,
        lng: -118.2437,
        radiusMiles: 10,
        cache,
      });

      expect(res.usedVector).toBe(true);
      expect(res.restaurants.map((r) => r.name)).toEqual([
        'Farther Indexed Kitchen',
      ]);
      expect(res.restaurants[0].shardId).toBe('la');
    } finally {
      index.close();
      cache.close();
    }
  });
});

describe('Client per-shard bounds check (isWithinLocalIndexBounds)', () => {
  it('checks per-shard bounds when status.shards is present to avoid Central CA union-bbox false positives', () => {
    const multiShardStatus: LocalIndexStatus = {
      enabled: true,
      // Union box spans Bay Area (37.8) down to LA (33.7) — includes Fresno & Bakersfield!
      bounds: { minLat: 33.6, maxLat: 37.9, minLng: -122.6, maxLng: -117.7 },
      restaurantCount: 5000,
      dishCount: 250000,
      embeddedDishCount: 240000,
      shards: [
        {
          id: 'bay-area',
          label: 'Bay Area Menu Index',
          enabled: true,
          bounds: { minLat: 36.89, maxLat: 37.9, minLng: -122.6, maxLng: -121.2 },
          restaurantCount: 2500,
          dishCount: 125000,
          embeddedDishCount: 120000,
        },
        {
          id: 'la',
          label: 'LA Menu Index',
          enabled: true,
          bounds: { minLat: 33.6, maxLat: 34.4, minLng: -118.7, maxLng: -117.7 },
          restaurantCount: 2500,
          dishCount: 125000,
          embeddedDishCount: 120000,
        },
        {
          id: 'sd',
          label: 'San Diego Menu Index',
          enabled: false,
          bounds: { minLat: 32.5, maxLat: 33.2, minLng: -117.4, maxLng: -116.8 },
          restaurantCount: 0,
          dishCount: 0,
          embeddedDishCount: 0,
        },
      ],
    };

    // Inside Bay Area shard -> true
    expect(isWithinLocalIndexBounds(37.3382, -121.8863, multiShardStatus)).toBe(
      true,
    );
    // Inside LA shard -> true
    expect(isWithinLocalIndexBounds(34.0522, -118.2437, multiShardStatus)).toBe(
      true,
    );
    // Inside union bbox, OUTSIDE all shards (Fresno & Bakersfield & Santa Barbara) -> FALSE!
    expect(isWithinLocalIndexBounds(36.7378, -119.7871, multiShardStatus)).toBe(
      false,
    );
    expect(isWithinLocalIndexBounds(35.3733, -119.0187, multiShardStatus)).toBe(
      false,
    );
    expect(isWithinLocalIndexBounds(34.4208, -119.6982, multiShardStatus)).toBe(
      false,
    );
    // Inside disabled SD shard -> false
    expect(isWithinLocalIndexBounds(32.7157, -117.1611, multiShardStatus)).toBe(
      false,
    );

    // Legacy single-DB status without `shards` falls back to top-level `bounds`
    const legacyStatus: LocalIndexStatus = {
      enabled: true,
      bounds: { minLat: 36.89, maxLat: 37.49, minLng: -122.21, maxLng: -121.2 },
      restaurantCount: 2292,
      dishCount: 129656,
      embeddedDishCount: 126643,
    };
    expect(isWithinLocalIndexBounds(37.3382, -121.8863, legacyStatus)).toBe(
      true,
    );
    expect(isWithinLocalIndexBounds(34.0522, -118.2437, legacyStatus)).toBe(
      false,
    );
    expect(isWithinLocalIndexBounds(37.3382, -121.8863, null)).toBe(false);
  });
});

describe('PR #2 Review Fixes & Multi-Region Geocoding', () => {
  const tempDirs: string[] = [];
  const makeTempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-pr2-review-'));
    tempDirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles LOCAL_MENU_SHARDS=none/false and malformed % in CSV label without throwing URIError (Review #8 & Low #4)', () => {
    const dir = makeTempDir();
    expect(parseLocalMenuShards('none', dir)).toEqual([]);
    expect(parseLocalMenuShards('false', dir)).toEqual([]);
    const parsed = parseLocalMenuShards(
      'la=s3://dishmap-bucket/la-menus-compact.db?label=100%Beef',
      dir,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0].label).toBe('100%Beef');
  });

  it('surfaces partial_failure instead of up_to_date when one shard fails S3 sync (Review #4)', async () => {
    const dir = makeTempDir();
    const okPath = path.join(dir, 'bay-area-menus-compact.db');
    const failPath = path.join(dir, 'la-menus-compact.db');
    createRegionalShardDb(okPath, [
      {
        name: 'Bay Pho',
        city: 'SAN JOSE',
        lat: 37.33,
        lng: -121.89,
        dishes: [{ rawName: 'Pho Tai', canonicalName: 'Pho Tai' }],
      },
    ]);
    const validBytes = fs.readFileSync(okPath);

    const res = await syncLocalMenuShardsFromS3({
      shards: [
        {
          id: 'bay-area',
          label: 'Bay Area Menu Index',
          dbPath: okPath,
          s3Uri: 's3://dishmap-bucket/bay-area-menus-compact.db',
          optional: false,
        },
        {
          id: 'la',
          label: 'LA Menu Index',
          dbPath: failPath,
          s3Uri: 's3://dishmap-bucket/la-menus-compact.db',
          optional: false,
        },
      ],
      adapter: {
        async headObject(_b, key) {
          if (key.includes('la-menus')) {
            throw new Error('503 SlowDown');
          }
          return { etag: '"bay-ok-1"', contentLength: validBytes.length };
        },
        async getObject() {
          return { etag: '"bay-ok-1"', contentLength: validBytes.length, body: validBytes };
        },
      },
    });
    expect(res.status).toBe('partial_failure');
    expect(res.shards['bay-area'].status).toBe('downloaded');
    expect(res.shards['la'].status).toBe('failed');
  });

  it('detects ID-generation change on reloadShard rebuild vs append-preserving merge (Review #3)', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'la-menus-compact.db');
    const appendPath = path.join(dir, 'la-append.db');
    const rebuildPath = path.join(dir, 'la-rebuild.db');

    createRegionalShardDb(dbPath, [
      {
        externalId: 'overture:spot-alpha',
        name: 'Alpha Tacos',
        city: 'LOS ANGELES',
        lat: 34.05,
        lng: -118.25,
        dishes: [{ rawName: 'Carne Asada Taco', canonicalName: 'Carne Asada Taco' }],
      },
    ]);
    // Append-preserving update: id=1 still maps to overture:spot-alpha
    createRegionalShardDb(appendPath, [
      {
        externalId: 'overture:spot-alpha',
        name: 'Alpha Tacos',
        city: 'LOS ANGELES',
        lat: 34.05,
        lng: -118.25,
        dishes: [{ rawName: 'Carne Asada Taco', canonicalName: 'Carne Asada Taco' }],
      },
      {
        externalId: 'overture:spot-beta',
        name: 'Beta Tacos',
        city: 'LOS ANGELES',
        lat: 34.06,
        lng: -118.24,
        dishes: [{ rawName: 'Al Pastor Taco', canonicalName: 'Al Pastor Taco' }],
      },
    ]);
    // From-scratch rebuild: id=1 now maps to a completely different external_id!
    createRegionalShardDb(rebuildPath, [
      {
        externalId: 'overture:spot-gamma',
        name: 'Gamma Ramen',
        city: 'LOS ANGELES',
        lat: 34.05,
        lng: -118.25,
        dishes: [{ rawName: 'Tonkotsu Ramen', canonicalName: 'Tonkotsu Ramen' }],
      },
    ]);

    const index = new LocalMenuIndex({
      shards: [
        { id: 'la', label: 'LA Menu Index', dbPath, s3Uri: null, optional: false },
      ],
    });
    try {
      const invalidated: string[] = [];
      expect(index.isShardEnabled('la')).toBe(true);
      expect(
        index.reloadShard('la', appendPath, {
          onIdGenerationChanged: (id) => invalidated.push(id),
        }),
      ).toBe(true);
      expect(invalidated).toEqual([]);

      expect(
        index.reloadShard('la', rebuildPath, {
          onIdGenerationChanged: (id) => invalidated.push(id),
        }),
      ).toBe(true);
      expect(invalidated).toEqual(['la']);
    } finally {
      index.close();
    }
  });

  it('does not over-merge distinct neighboring strip-mall spots with short generic names on shard borders (Review #7)', async () => {
    const dir = makeTempDir();
    const laPath = path.join(dir, 'la-menus-compact.db');
    const ocPath = path.join(dir, 'oc-menus-compact.db');

    createRegionalShardDb(laPath, [
      {
        externalId: 'overture:sushi-bar-1',
        name: 'Sushi Bar',
        city: 'CERRITOS',
        lat: 33.861,
        lng: -118.062,
        dishes: [{ rawName: 'Spicy Tuna Roll', canonicalName: 'Spicy Tuna Roll' }],
      },
    ]);
    createRegionalShardDb(ocPath, [
      {
        externalId: 'overture:kura-revolving-2',
        name: 'Kura Revolving Sushi Bar',
        city: 'CERRITOS',
        lat: 33.8611,
        lng: -118.0621,
        dishes: [{ rawName: 'Spicy Tuna Roll', canonicalName: 'Spicy Tuna Roll' }],
      },
    ]);

    const cache = new DishCacheDb(':memory:', 60_000);
    const index = new LocalMenuIndex({
      shards: [
        { id: 'la', label: 'LA', dbPath: laPath, s3Uri: null, optional: false },
        { id: 'oc', label: 'OC', dbPath: ocPath, s3Uri: null, optional: false },
      ],
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-stageb',
      }),
    });
    try {
      const res = await index.searchLocalIndex({
        query: 'spicy tuna roll',
        lat: 33.861,
        lng: -118.062,
        radiusMiles: 3,
        cache,
      });
      expect(res.restaurants.map((r) => r.name).sort()).toEqual([
        'Kura Revolving Sushi Bar',
        'Sushi Bar',
      ]);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('merges up to 3 unique same-tier matchedDishes when hydration dedupes duplicate cross-shard placeIds (Review Low #1)', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      await cache.setPlaceLink('la:10', 'ChIJSharedBorderSpot');
      await cache.setPlaceLink('oc:20', 'ChIJSharedBorderSpot');
      await cache.upsertPlace({
        placeId: 'ChIJSharedBorderSpot',
        name: 'Border Birria House',
        address: '100 Border Way, Cerritos, CA',
        lat: 33.861,
        lng: -118.062,
        rating: 4.7,
        ratingCount: 250,
        priceLevel: '$$',
        isOpenNow: true,
        todayHours: '11:00 AM – 10:00 PM',
        websiteUri: 'https://borderbirria.example.com',
        googleMapsUri: 'https://maps.google.com/?cid=123',
        primaryTypeDisplayName: 'Mexican Restaurant',
        businessStatus: 'OPERATIONAL',
        updatedAt: Date.now(),
      });

      const mkLocal = (
        shardId: string,
        restaurantId: number,
        dishName: string,
      ): LocalMatchedRestaurant => ({
        shardId,
        restaurantKey: `${shardId}:${restaurantId}`,
        restaurantId,
        placeId: `local:${shardId}:${restaurantId}`,
        matchTier: 'confirmed_menu',
        name: 'Border Birria House',
        address: '100 Border Way',
        city: 'Cerritos',
        postalCode: '90703',
        lat: 33.861,
        lng: -118.062,
        phone: null,
        websiteUrl: 'https://borderbirria.example.com',
        sourceType: 'official_site',
        distanceMiles: 0.4,
        bestRrfScore: 0.03,
        bestVectorScore: 0.85,
        matchedDishes: [
          {
            name: dishName,
            canonicalName: dishName,
            nativeName: null,
            category: 'Tacos',
            description: null,
            priceRaw: '$5',
            sourceUrl: 'https://borderbirria.example.com/menu',
            clusterKey: dishName.toLowerCase(),
          },
        ],
        clusterLabels: new Map([[dishName.toLowerCase(), dishName]]),
      });

      const hydrated = await hydrateLocalRestaurants(
        [mkLocal('la', 10, 'Birria Tacos'), mkLocal('oc', 20, 'Quesabirria')],
        cache,
        { apiKey: '' },
      );
      expect(hydrated.restaurants).toHaveLength(1);
      expect(
        hydrated.restaurants[0].matchedDishes?.map((d) => d.name).sort(),
      ).toEqual(['Birria Tacos', 'Quesabirria']);
    } finally {
      cache.close();
    }
  });

  it('falls through to live backfill when CLOSED_PERMANENTLY drops post-hydration confirmed_menu below minMatches (Review #1)', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bay-area-menus-compact.db');
    createRegionalShardDb(dbPath, [
      {
        name: 'Closed Spot 1',
        city: 'SAN JOSE',
        lat: 37.332,
        lng: -121.856,
        dishes: [{ rawName: 'Pho Tai', canonicalName: 'Pho Tai' }],
      },
      {
        name: 'Closed Spot 2',
        city: 'SAN JOSE',
        lat: 37.333,
        lng: -121.857,
        dishes: [{ rawName: 'Pho Tai', canonicalName: 'Pho Tai' }],
      },
      {
        name: 'Open Spot 3',
        city: 'SAN JOSE',
        lat: 37.334,
        lng: -121.858,
        dishes: [{ rawName: 'Pho Tai', canonicalName: 'Pho Tai' }],
      },
    ]);

    const cache = new DishCacheDb(':memory:', 60_000);
    await cache.setPlaceLink('bay-area:1', `${CLOSED_PERMANENTLY_LINK_PREFIX}:ChIJClosed1`);
    await cache.setPlaceLink('bay-area:2', `${CLOSED_PERMANENTLY_LINK_PREFIX}:ChIJClosed2`);
    await cache.setPlaceLink('bay-area:3', 'ChIJOpen3');
    await cache.upsertPlace({
      placeId: 'ChIJOpen3',
      name: 'Open Spot 3',
      address: '3 Main St, San Jose, CA',
      lat: 37.334,
      lng: -121.858,
      rating: 4.5,
      ratingCount: 100,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      websiteUri: 'https://open3.example.com',
      googleMapsUri: 'https://maps.google.com/?cid=3',
      primaryTypeDisplayName: 'Vietnamese Restaurant',
      businessStatus: 'OPERATIONAL',
      updatedAt: Date.now(),
    });

    const index = new LocalMenuIndex({
      shards: [
        { id: 'bay-area', label: 'Bay Area Menu Index', dbPath, s3Uri: null, optional: false },
      ],
      minCoverageRestaurants: 3,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-stageb',
      }),
    });

    let liveSearchCalled = false;
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    try {
      await runDishSearchStream(
        {
          query: 'pho tai',
          lat: 37.333,
          lng: -121.857,
          radiusMiles: 5,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (evt) => events.push(evt as unknown as { type: string; [k: string]: unknown }),
        () => false,
        new AbortController().signal,
        {
          localIndex: index,
          hydrateOptions: { apiKey: '' },
          expandDishFn: async () => ({
            expansion: {
              rawQuery: 'pho tai',
              queryType: 'dish',
              canonicalName: 'Pho Tai',
              variants: ['Pho Tai'],
              suggestedDishes: ['Pho Tai'],
              modifiers: [],
              inferredCuisine: 'Vietnamese',
              relatedCousins: [],
              openLateRequested: false,
              searchQueries: ['pho tai'],
            },
            fromCache: false,
            mockMode: false,
          }),
          discoverCandidatesFn: async () => {
            liveSearchCalled = true;
            return {
              candidates: [],
              fromCache: false,
              apiCallsUsed: 0,
            };
          },
        },
      );

      // Post-hydration confirmed count dropped from 3 -> 1 (< MIN_VERIFIED_BEFORE_WIDEN=3), so live backfill MUST run!
      expect(liveSearchCalled).toBe(true);
      const emittedPlaces = events
        .filter((e) => e.type === 'restaurant')
        .map((e) => (e.restaurant as { placeId: string }).placeId);
      expect(emittedPlaces).toEqual(['ChIJOpen3']);
      const statusMessages = events
        .filter((e) => e.type === 'status')
        .map((e) => String(e.message));
      expect(statusMessages.some((m) => m.includes('Matched 3 confirmed'))).toBe(false);
    } finally {
      index.close();
      cache.close();
    }
  });

  it('geocodes LA, OC, and NYC presets and free-text Nominatim queries without forcing ", California"', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const nyc = await geocodeLocation('Manhattan', cache);
      expect(nyc?.displayName).toBe('Manhattan, NY');
      expect(nyc?.isBayArea).toBe(false);
      expect(nyc?.lat).toBeGreaterThan(40.7);

      const flushing = await geocodeLocation('Flushing', cache);
      expect(flushing?.displayName).toBe('Flushing, Queens, NY');

      const irvine = await geocodeLocation('Irvine', cache);
      expect(irvine?.displayName).toBe('Irvine, CA');
      expect(irvine?.lat).toBeLessThan(34);

      const la = await geocodeLocation('LA', cache);
      expect(la?.displayName).toBe('Los Angeles, CA');

      // Free-text NYC neighborhood query must NOT append ", California" and should prefer active NYC shard bounds
      let requestedUrl = '';
      const mockFetch = (async (input: string | URL) => {
        requestedUrl = String(input);
        return new Response(
          JSON.stringify([
            {
              display_name: 'Greenpoint, Ohio, United States',
              lat: '40.1',
              lon: '-83.0',
            },
            {
              display_name: 'Greenpoint, Brooklyn, New York, United States',
              lat: '40.7282',
              lon: '-73.9542',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const greenpoint = await geocodeLocation('Greenpoint', cache, {
        fetchFn: mockFetch,
        activeBounds: [
          { minLat: 40.48, maxLat: 40.93, minLng: -74.27, maxLng: -73.68 },
        ],
      });
      expect(requestedUrl).toContain('q=Greenpoint');
      expect(requestedUrl).not.toContain('California');
      expect(greenpoint?.displayName).toBe('Greenpoint, Brooklyn, New York');
      expect(greenpoint?.lat).toBeCloseTo(40.7282, 3);
    } finally {
      cache.close();
    }
  });
});

