import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  PlacesHydrateRequest,
  PlacesHydrateResponse,
  PlacesHydrationPatch,
  VerifiedRestaurant,
} from '../../shared/types.js';
import {
  DishCacheDb,
  HOURS_ONLY_MODIFIERS,
  buildDishKey,
  isHoursOnlyModifier,
} from './db/cache.js';
import type { HydratableLocalRestaurant } from './services/localHydrationTypes.js';
import type { LocalMatchedRestaurant } from './services/localMenuIndex.js';
import { circleToBoundingBox, haversineMiles } from './utils/geo.js';

const M1_CONFIG_ENV_KEYS = [
  'LOCAL_INDEX_INITIAL_HYDRATE_K',
  'GROUNDING_BATCH_SIZE',
  'GROUNDING_CONCURRENCY',
  'LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN',
  'LIVE_FALLBACK_SKIP_INDEXED',
  'LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES',
  'LIVE_EARLY_STOP_MIN_VERIFIED',
] as const;

describe('M1 Foundation — circleToBoundingBox minRadiusMiles', () => {
  const sanJoseLat = 37.3382;
  const sanJoseLng = -121.8863;

  it('preserves default minRadiusMiles = 0.5 backward compatibility', () => {
    const smallDefault = circleToBoundingBox(sanJoseLat, sanJoseLng, 0.2);
    const halfMileDefault = circleToBoundingBox(sanJoseLat, sanJoseLng, 0.5);
    expect(smallDefault).toEqual(halfMileDefault);

    const northHalfSpan = haversineMiles(
      sanJoseLat,
      sanJoseLng,
      smallDefault.high.latitude,
      sanJoseLng,
    );
    expect(northHalfSpan).toBeGreaterThanOrEqual(0.5);
    expect(northHalfSpan).toBeLessThanOrEqual(0.56);
  });

  it('builds a tight ~0.35 mi rectangle for C1 reconciliation when minRadiusMiles = 0.1', () => {
    const defaultBox = circleToBoundingBox(sanJoseLat, sanJoseLng, 0.35);
    const tightBox = circleToBoundingBox(
      sanJoseLat,
      sanJoseLng,
      0.35,
      1.05,
      0.1,
    );

    expect(tightBox.high.latitude).toBeLessThan(defaultBox.high.latitude);
    expect(tightBox.low.latitude).toBeGreaterThan(defaultBox.low.latitude);
    expect(tightBox.high.longitude).toBeLessThan(defaultBox.high.longitude);
    expect(tightBox.low.longitude).toBeGreaterThan(defaultBox.low.longitude);

    const northHalfSpan = haversineMiles(
      sanJoseLat,
      sanJoseLng,
      tightBox.high.latitude,
      sanJoseLng,
    );
    expect(northHalfSpan).toBeGreaterThanOrEqual(0.35);
    expect(northHalfSpan).toBeLessThanOrEqual(0.4);
  });

  it('clamps radiusMiles below minRadiusMiles up to minRadiusMiles', () => {
    const tiny = circleToBoundingBox(sanJoseLat, sanJoseLng, 0.02, 1.05, 0.1);
    const exactMin = circleToBoundingBox(
      sanJoseLat,
      sanJoseLng,
      0.1,
      1.05,
      0.1,
    );
    expect(tiny).toEqual(exactMin);
  });

  it('handles zero, negative, and non-finite radius/minRadius/padFactor without inverting bounds', () => {
    const zeroMin = circleToBoundingBox(sanJoseLat, sanJoseLng, 0.2, 1.05, 0);
    expect(zeroMin.low.latitude).toBeLessThan(sanJoseLat);
    expect(zeroMin.high.latitude).toBeGreaterThan(sanJoseLat);
    const halfSpan = haversineMiles(
      sanJoseLat,
      sanJoseLng,
      zeroMin.high.latitude,
      sanJoseLng,
    );
    expect(halfSpan).toBeGreaterThanOrEqual(0.2);
    expect(halfSpan).toBeLessThanOrEqual(0.23);

    const negativeInputs = circleToBoundingBox(
      sanJoseLat,
      sanJoseLng,
      -1,
      1.05,
      -0.5,
    );
    expect(negativeInputs.low.latitude).toBeLessThanOrEqual(
      negativeInputs.high.latitude,
    );
    expect(negativeInputs.low.longitude).toBeLessThanOrEqual(
      negativeInputs.high.longitude,
    );

    const nonFiniteInputs = circleToBoundingBox(
      sanJoseLat,
      sanJoseLng,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NaN,
    );
    expect(Number.isFinite(nonFiniteInputs.low.latitude)).toBe(true);
    expect(Number.isFinite(nonFiniteInputs.high.latitude)).toBe(true);
    expect(nonFiniteInputs.low.latitude).toBeLessThanOrEqual(
      nonFiniteInputs.high.latitude,
    );
    expect(nonFiniteInputs.low.longitude).toBeLessThanOrEqual(
      nonFiniteInputs.high.longitude,
    );
  });

  it('clamps bounds safely near poles and antimeridian', () => {
    const northEast = circleToBoundingBox(89.8, 179.8, 50);
    expect(northEast.high.latitude).toBeLessThanOrEqual(89.9);
    expect(northEast.high.longitude).toBeLessThanOrEqual(179.9);
    expect(northEast.low.latitude).toBeLessThanOrEqual(northEast.high.latitude);

    const southWest = circleToBoundingBox(-89.8, -179.8, 50);
    expect(southWest.low.latitude).toBeGreaterThanOrEqual(-89.9);
    expect(southWest.low.longitude).toBeGreaterThanOrEqual(-179.9);
    expect(southWest.low.latitude).toBeLessThanOrEqual(southWest.high.latitude);
  });

  it('never inverts bounding boxes at extreme poles (±89.99) or dateline (±179.99) across zero, C1, default, and 5 mi radii', () => {
    const coords: Array<{ label: string; lat: number; lng: number }> = [
      { label: 'north-pole', lat: 89.99, lng: 0 },
      { label: 'south-pole', lat: -89.99, lng: 0 },
      { label: 'dateline-east', lat: 0, lng: 179.99 },
      { label: 'dateline-west', lat: 0, lng: -179.99 },
      { label: 'corner-ne', lat: 89.99, lng: 179.99 },
      { label: 'corner-sw', lat: -89.99, lng: -179.99 },
      { label: 'non-finite', lat: Number.NaN, lng: Number.POSITIVE_INFINITY },
    ];

    const radii: Array<{
      label: string;
      radiusMiles: number;
      minRadiusMiles: number;
    }> = [
      { label: 'zero', radiusMiles: 0, minRadiusMiles: 0 },
      { label: 'c1-0.35mi', radiusMiles: 0.35, minRadiusMiles: 0.1 },
      { label: 'default-0.5mi', radiusMiles: 0.5, minRadiusMiles: 0.5 },
      { label: 'standard-5mi', radiusMiles: 5, minRadiusMiles: 0.5 },
    ];

    for (const coord of coords) {
      for (const r of radii) {
        const box = circleToBoundingBox(
          coord.lat,
          coord.lng,
          r.radiusMiles,
          1.05,
          r.minRadiusMiles,
        );
        const ctx = `${coord.label} @ ${r.label}`;
        expect(Number.isFinite(box.low.latitude), ctx).toBe(true);
        expect(Number.isFinite(box.high.latitude), ctx).toBe(true);
        expect(Number.isFinite(box.low.longitude), ctx).toBe(true);
        expect(Number.isFinite(box.high.longitude), ctx).toBe(true);

        expect(box.low.latitude, ctx).toBeGreaterThanOrEqual(-89.9);
        expect(box.high.latitude, ctx).toBeLessThanOrEqual(89.9);
        expect(box.low.longitude, ctx).toBeGreaterThanOrEqual(-179.9);
        expect(box.high.longitude, ctx).toBeLessThanOrEqual(179.9);

        expect(box.low.latitude, ctx).toBeLessThanOrEqual(box.high.latitude);
        expect(box.low.longitude, ctx).toBeLessThanOrEqual(box.high.longitude);

        if (r.radiusMiles > 0) {
          expect(box.high.latitude - box.low.latitude, ctx).toBeGreaterThan(0);
          expect(box.high.longitude - box.low.longitude, ctx).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe('M1 Foundation — Config Knobs, Clamps & Immutable 6h Places TTL', () => {
  const savedEnv: Partial<Record<(typeof M1_CONFIG_ENV_KEYS)[number], string | undefined>> = {};

  function snapshotEnv() {
    for (const key of M1_CONFIG_ENV_KEYS) {
      if (!(key in savedEnv)) {
        savedEnv[key] = process.env[key];
      }
    }
  }

  afterEach(() => {
    for (const key of M1_CONFIG_ENV_KEYS) {
      if (key in savedEnv) {
        const val = savedEnv[key];
        if (val === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = val;
        }
        delete savedEnv[key];
      }
    }
    vi.resetModules();
  });

  async function loadFreshConfig(
    overrides: Partial<Record<(typeof M1_CONFIG_ENV_KEYS)[number], string>>,
  ) {
    snapshotEnv();
    for (const key of M1_CONFIG_ENV_KEYS) {
      // Setting empty string prevents dotenv from overwriting while triggering fallback
      process.env[key] = overrides[key] ?? '';
    }
    vi.resetModules();
    const mod = await import('./config.js');
    return mod.config;
  }

  it('uses exact M1 defaults and preserves immutable 6h placesHydrationTtlMs', async () => {
    const cfg = await loadFreshConfig({});
    expect(cfg.localIndexInitialHydrateK).toBe(6);
    expect(cfg.groundingBatchSize).toBe(3);
    expect(cfg.groundingConcurrency).toBe(4);
    expect(cfg.localIndexFtsShortCircuitMin).toBe(12);
    expect(cfg.liveFallbackSkipIndexed).toBe(true);
    expect(cfg.liveFallbackSkipIndexedMinDishes).toBe(5);
    expect(cfg.liveEarlyStopMinVerified).toBe(3);
    // Immutable Google Maps ToS §3.2.3 invariant (6h = 21,600,000 ms)
    expect(cfg.placesHydrationTtlMs).toBe(6 * 60 * 60 * 1000);
  });

  it('clamps lower bounds and parses false boolean overrides accurately', async () => {
    const cfg = await loadFreshConfig({
      LOCAL_INDEX_INITIAL_HYDRATE_K: '-5',
      GROUNDING_BATCH_SIZE: '0',
      GROUNDING_CONCURRENCY: '0',
      LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN: '-1',
      LIVE_FALLBACK_SKIP_INDEXED: 'false',
      LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES: '0',
      LIVE_EARLY_STOP_MIN_VERIFIED: '-3',
    });
    expect(cfg.localIndexInitialHydrateK).toBe(0);
    expect(cfg.groundingBatchSize).toBe(1);
    expect(cfg.groundingConcurrency).toBe(1);
    expect(cfg.localIndexFtsShortCircuitMin).toBe(0);
    expect(cfg.liveFallbackSkipIndexed).toBe(false);
    expect(cfg.liveFallbackSkipIndexedMinDishes).toBe(1);
    expect(cfg.liveEarlyStopMinVerified).toBe(0);

    const cfgZeroBool = await loadFreshConfig({
      LOCAL_INDEX_INITIAL_HYDRATE_K: '0',
      LIVE_FALLBACK_SKIP_INDEXED: '0',
    });
    expect(cfgZeroBool.localIndexInitialHydrateK).toBe(0);
    expect(cfgZeroBool.liveFallbackSkipIndexed).toBe(false);
  });

  it('clamps upper bounds accurately', async () => {
    const cfg = await loadFreshConfig({
      LOCAL_INDEX_INITIAL_HYDRATE_K: '999',
      GROUNDING_BATCH_SIZE: '99',
      GROUNDING_CONCURRENCY: '99',
      LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN: '999',
      LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES: '999',
      LIVE_EARLY_STOP_MIN_VERIFIED: '999',
    });
    expect(cfg.localIndexInitialHydrateK).toBe(30);
    expect(cfg.groundingBatchSize).toBe(3);
    expect(cfg.groundingConcurrency).toBe(6);
    expect(cfg.localIndexFtsShortCircuitMin).toBe(50);
    expect(cfg.liveFallbackSkipIndexedMinDishes).toBe(100);
    expect(cfg.liveEarlyStopMinVerified).toBe(18);
  });

  it('falls back to defaults on invalid non-numeric values and accepts truthy boolean aliases', async () => {
    const cfg = await loadFreshConfig({
      LOCAL_INDEX_INITIAL_HYDRATE_K: 'not-a-number',
      GROUNDING_BATCH_SIZE: 'abc',
      GROUNDING_CONCURRENCY: 'NaN',
      LOCAL_INDEX_FTS_SHORT_CIRCUIT_MIN: 'invalid',
      LIVE_FALLBACK_SKIP_INDEXED: 'yes',
      LIVE_FALLBACK_SKIP_INDEXED_MIN_DISHES: 'nope',
      LIVE_EARLY_STOP_MIN_VERIFIED: 'xyz',
    });
    expect(cfg.localIndexInitialHydrateK).toBe(6);
    expect(cfg.groundingBatchSize).toBe(3);
    expect(cfg.groundingConcurrency).toBe(4);
    expect(cfg.localIndexFtsShortCircuitMin).toBe(12);
    expect(cfg.liveFallbackSkipIndexed).toBe(true);
    expect(cfg.liveFallbackSkipIndexedMinDishes).toBe(5);
    expect(cfg.liveEarlyStopMinVerified).toBe(3);

    const cfgOn = await loadFreshConfig({ LIVE_FALLBACK_SKIP_INDEXED: 'on' });
    expect(cfgOn.liveFallbackSkipIndexed).toBe(true);
    const cfgOne = await loadFreshConfig({ LIVE_FALLBACK_SKIP_INDEXED: '1' });
    expect(cfgOne.liveFallbackSkipIndexed).toBe(true);
  });
});

describe('M1 Foundation — Shared & Local Hydration Contracts', () => {
  it('supports VerifiedRestaurant.placesHydrated and PlacesHydrate request/response/patch shapes', () => {
    const baseRestaurant: VerifiedRestaurant = {
      placeId: 'local:bay-area:42',
      name: 'Pho House',
      address: '123 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 1.2,
      rating: null,
      ratingCount: 0,
      priceLevel: '$$',
      isOpenNow: null,
      todayHours: null,
      websiteUri: 'https://phohouse.example.com',
      googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Pho+House',
      cuisineLabel: 'Vietnamese',
      evidence: {
        tier: 'confirmed_menu',
        matchedItemName: 'Pho Tai',
        price: '$15.95',
        snippet: 'Rare beef noodle soup',
        sourceUrl: 'https://phohouse.example.com/menu',
        sourceLabel: 'Official menu',
        sourceType: 'official_menu',
        modifierMatch: true,
        verifiedAt: Date.now(),
        fromCache: true,
      },
      indexerRestaurantId: 42,
      indexerShardId: 'bay-area',
      indexerRestaurantKey: 'bay-area:42',
    };

    const unhydrated: VerifiedRestaurant = {
      ...baseRestaurant,
      placesHydrated: false,
    };
    const hydrated: VerifiedRestaurant = {
      ...baseRestaurant,
      placeId: 'ChIJ-PHO-42',
      placesHydrated: true,
    };

    const patch: PlacesHydrationPatch = {
      indexerRestaurantKey: 'bay-area:42',
      placeId: 'ChIJ-PHO-42',
      placesHydrated: true,
      name: 'Pho House',
      address: '123 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      rating: 4.6,
      ratingCount: 412,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '11:00 AM - 10:00 PM',
      googleMapsUri: 'https://maps.google.com/?cid=42',
      websiteUri: 'https://phohouse.example.com',
      cuisineLabel: 'Vietnamese',
    };

    const req: PlacesHydrateRequest = {
      searchId: 'search-123',
      keys: ['bay-area:42', 'bay-area:43'],
    };

    const res: PlacesHydrateResponse = {
      patches: { 'bay-area:42': patch },
      closedKeys: ['bay-area:43'],
    };

    const hydratable: HydratableLocalRestaurant = {
      restaurantKey: 'bay-area:42',
      shardId: 'bay-area',
      restaurantId: 42,
      placeId: 'local:bay-area:42',
      name: 'Pho House',
      address: '123 Story Rd, San Jose, CA',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      phone: '(408) 555-0142',
      website: 'https://phohouse.example.com',
      cuisine: null,
    };

    // Structural assignability between LocalMatchedRestaurant and HydratableLocalRestaurant reconciliation fields
    type ReconcileFields = Pick<
      HydratableLocalRestaurant,
      'name' | 'address' | 'city' | 'lat' | 'lng' | 'phone'
    >;
    const checkAssignable = (r: LocalMatchedRestaurant): ReconcileFields => r;

    expect(baseRestaurant.placesHydrated).toBeUndefined();
    expect(unhydrated.placesHydrated).toBe(false);
    expect(hydrated.placesHydrated).toBe(true);
    expect(req.keys).toHaveLength(2);
    expect(res.patches['bay-area:42']?.rating).toBe(4.6);
    expect(res.closedKeys).toEqual(['bay-area:43']);
    expect(hydratable.restaurantKey).toBe('bay-area:42');
    expect(typeof checkAssignable).toBe('function');
  });
});

describe('M1 Foundation — HOURS_ONLY_MODIFIERS & isHoursOnlyModifier', () => {
  it('exports HOURS_ONLY_MODIFIERS and classifies hours-only vs non-hours modifiers via canonicalKey', () => {
    expect(HOURS_ONLY_MODIFIERS.has('open_late')).toBe(true);
    expect(HOURS_ONLY_MODIFIERS.has('late_night')).toBe(true);
    expect(HOURS_ONLY_MODIFIERS.has('after_midnight')).toBe(true);

    const hoursVariants = [
      'open late',
      'Open Late',
      'open_late',
      'open-late',
      'late_night',
      'late night',
      'Late Night',
      'after midnight',
      'after_midnight',
      'After-Midnight',
      '  Open   Late  ',
    ];
    for (const mod of hoursVariants) {
      expect(isHoursOnlyModifier(mod), `expected "${mod}" to be hours-only`).toBe(
        true,
      );
    }

    const nonHoursVariants = [
      'spicy',
      'vegan',
      'gluten free',
      'quail egg',
      'without pork',
      '',
      '   ',
    ];
    for (const mod of nonHoursVariants) {
      expect(
        isHoursOnlyModifier(mod),
        `expected "${mod}" NOT to be hours-only`,
      ).toBe(false);
    }

    // Consistency with buildDishKey
    expect(buildDishKey('Phở', ['Open Late'])).toBe(buildDishKey('Phở', []));
    expect(buildDishKey('Phở', ['spicy'])).not.toBe(buildDishKey('Phở', []));
  });
});

describe('M1 Foundation — Cache Reverse-Link Index, Migration & Lookups', () => {
  const tempDirs: string[] = [];

  function makeTmpDbPath(filename: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-m1-cache-'));
    tempDirs.push(dir);
    return path.join(dir, filename);
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates idx_restaurant_place_links_google_place_id on fresh DB and uses it in query plan', async () => {
    const dbPath = makeTmpDbPath('fresh-cache.db');
    const cache = new DishCacheDb(dbPath);
    await cache.setPlaceLink('bay-area:1', 'ChIJ-FRESH-1');
    expect(cache.getRestaurantKeysByGooglePlaceId('ChIJ-FRESH-1')).toEqual([
      'bay-area:1',
    ]);
    cache.close();

    const raw = new DatabaseSync(dbPath);
    try {
      const indexList = raw
        .prepare("PRAGMA index_list('restaurant_place_links')")
        .all() as Array<{ name: string }>;
      expect(
        indexList.some(
          (idx) => idx.name === 'idx_restaurant_place_links_google_place_id',
        ),
      ).toBe(true);

      const masterRow = raw
        .prepare(
          `SELECT name, tbl_name, sql
           FROM sqlite_master
           WHERE type = 'index'
             AND name = 'idx_restaurant_place_links_google_place_id'`,
        )
        .get() as { name: string; tbl_name: string; sql: string } | undefined;
      expect(masterRow).toBeDefined();
      expect(masterRow?.tbl_name).toBe('restaurant_place_links');
      expect(masterRow?.sql).toContain('google_place_id');

      const plan = raw
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT restaurant_key
           FROM restaurant_place_links
           WHERE google_place_id = 'ChIJ-FRESH-1'
           ORDER BY restaurant_key ASC`,
        )
        .all() as Array<{ detail: string }>;
      const planText = plan.map((row) => row.detail).join(' ');
      expect(planText).toContain(
        'USING INDEX idx_restaurant_place_links_google_place_id',
      );
    } finally {
      raw.close();
    }
  });

  it('creates idx_restaurant_place_links_google_place_id strictly AFTER migrating populated legacy DB', async () => {
    const dbPath = makeTmpDbPath('legacy-populated.db');
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE restaurant_place_links (
          indexer_restaurant_id INTEGER PRIMARY KEY,
          google_place_id TEXT NOT NULL,
          matched_at INTEGER NOT NULL
        );
        CREATE INDEX idx_restaurant_place_links_google_place_id
          ON restaurant_place_links (google_place_id);
      `);
      const now = Date.now();
      legacy
        .prepare(
          'INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at) VALUES (?, ?, ?)',
        )
        .run(42, 'ChIJ-LEGACY-42', now);
      legacy
        .prepare(
          'INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at) VALUES (?, ?, ?)',
        )
        .run(43, '__UNMATCHED__', now);
      legacy
        .prepare(
          'INSERT INTO restaurant_place_links (indexer_restaurant_id, google_place_id, matched_at) VALUES (?, ?, ?)',
        )
        .run(44, '__CLOSED_PERMANENTLY__:ChIJ-CLOSED', now);
    } finally {
      legacy.close();
    }

    const cache1 = new DishCacheDb(dbPath);
    const link42 = await cache1.getPlaceLink(42);
    expect(link42?.restaurantKey).toBe('bay-area:42');
    expect(link42?.googlePlaceId).toBe('ChIJ-LEGACY-42');
    expect(cache1.getRestaurantKeysByGooglePlaceId('ChIJ-LEGACY-42')).toEqual([
      'bay-area:42',
    ]);
    expect(cache1.getRestaurantKeysByGooglePlaceId('__UNMATCHED__')).toEqual(
      [],
    );
    expect(
      cache1.getRestaurantKeysByGooglePlaceId(
        '__CLOSED_PERMANENTLY__:ChIJ-CLOSED',
      ),
    ).toEqual([]);
    expect(cache1.getRestaurantKeysByGooglePlaceId('ChIJ-CLOSED')).toEqual([]);
    cache1.close();

    // Verify index survived DROP/RENAME migration
    const inspect = new DatabaseSync(dbPath);
    try {
      const indexList = inspect
        .prepare("PRAGMA index_list('restaurant_place_links')")
        .all() as Array<{ name: string }>;
      expect(
        indexList.some(
          (idx) => idx.name === 'idx_restaurant_place_links_google_place_id',
        ),
      ).toBe(true);
      const masterRow = inspect
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index'
             AND name = 'idx_restaurant_place_links_google_place_id'`,
        )
        .get() as { name: string } | undefined;
      expect(masterRow?.name).toBe(
        'idx_restaurant_place_links_google_place_id',
      );
    } finally {
      inspect.close();
    }

    // Re-open second time to verify idempotency and index persistence
    const cache2 = new DishCacheDb(dbPath);
    expect(cache2.getRestaurantKeysByGooglePlaceId('ChIJ-LEGACY-42')).toEqual([
      'bay-area:42',
    ]);
    cache2.close();
  });

  it('creates idx_restaurant_place_links_google_place_id after migrating an empty legacy DB', async () => {
    const dbPath = makeTmpDbPath('legacy-empty.db');
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE restaurant_place_links (
          indexer_restaurant_id INTEGER PRIMARY KEY,
          google_place_id TEXT NOT NULL,
          matched_at INTEGER NOT NULL
        );
      `);
    } finally {
      legacy.close();
    }

    const cache = new DishCacheDb(dbPath);
    await cache.setPlaceLink('bay-area:9', 'ChIJ-NEW-9');
    expect(cache.getRestaurantKeysByGooglePlaceId('ChIJ-NEW-9')).toEqual([
      'bay-area:9',
    ]);
    cache.close();

    const inspect = new DatabaseSync(dbPath);
    try {
      const masterRow = inspect
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index'
             AND name = 'idx_restaurant_place_links_google_place_id'`,
        )
        .get() as { name: string } | undefined;
      expect(masterRow?.name).toBe(
        'idx_restaurant_place_links_google_place_id',
      );
    } finally {
      inspect.close();
    }
  });

  it('handles multi-key border duplicates, shard deletion, sentinel filtering, case sensitivity, and >100 batch chunking', async () => {
    const cache = new DishCacheDb(':memory:');
    try {
      // Cross-shard border duplicates inserted out of lexical order
      await cache.setPlaceLink('oc:75', 'ChIJ-BORDER');
      await cache.setPlaceLink('la:50', 'ChIJ-BORDER');
      expect(cache.getRestaurantKeysByGooglePlaceId('ChIJ-BORDER')).toEqual([
        'la:50',
        'oc:75',
      ]);

      // Shard deletion coherence
      const deleted = await cache.deletePlaceLinksForShard('la');
      expect(deleted).toBe(1);
      expect(cache.getRestaurantKeysByGooglePlaceId('ChIJ-BORDER')).toEqual([
        'oc:75',
      ]);

      // Sentinels vs active link
      await cache.setPlaceLink('bay-area:1', '__UNMATCHED__');
      await cache.setPlaceLink('bay-area:2', '__CLOSED_PERMANENTLY__');
      await cache.setPlaceLink(
        'bay-area:3',
        '__CLOSED_PERMANENTLY__:ChIJ-CLOSED-3',
      );
      await cache.setPlaceLink('bay-area:4', 'ChIJ-ACTIVE-4');

      expect(cache.getRestaurantKeysByGooglePlaceId('__UNMATCHED__')).toEqual(
        [],
      );
      expect(
        cache.getRestaurantKeysByGooglePlaceId('__CLOSED_PERMANENTLY__'),
      ).toEqual([]);
      expect(
        cache.getRestaurantKeysByGooglePlaceId(
          '__CLOSED_PERMANENTLY__:ChIJ-CLOSED-3',
        ),
      ).toEqual([]);
      expect(cache.getRestaurantKeysByGooglePlaceId('ChIJ-CLOSED-3')).toEqual(
        [],
      );
      expect(cache.getRestaurantKeysByGooglePlaceId('')).toEqual([]);
      expect(cache.getRestaurantKeysByGooglePlaceId('   ')).toEqual([]);
      expect(cache.getRestaurantKeysByGooglePlaceId('ChIJ-UNKNOWN')).toEqual(
        [],
      );

      // Case sensitivity (Google Place IDs are case-sensitive)
      expect(cache.getRestaurantKeysByGooglePlaceId('chij-active-4')).toEqual(
        [],
      );
      expect(
        cache.getRestaurantKeysByGooglePlaceId('  ChIJ-ACTIVE-4  '),
      ).toEqual(['bay-area:4']);

      // Batch lookup with sentinels, whitespace, duplicates, unknown
      const batchMap = cache.getRestaurantKeysByGooglePlaceIds([
        '__UNMATCHED__',
        '__CLOSED_PERMANENTLY__',
        '__CLOSED_PERMANENTLY__:ChIJ-CLOSED-3',
        'ChIJ-CLOSED-3',
        '',
        '  ',
        'ChIJ-ACTIVE-4',
        ' ChIJ-ACTIVE-4 ',
        'ChIJ-UNKNOWN',
      ]);
      expect(batchMap.size).toBe(1);
      expect(batchMap.get('ChIJ-ACTIVE-4')).toEqual(['bay-area:4']);

      // Empty batch input
      expect(cache.getRestaurantKeysByGooglePlaceIds([]).size).toBe(0);

      // Batch chunking > 100 (250 distinct place IDs)
      const bulkIds: string[] = [];
      for (let i = 1; i <= 250; i++) {
        const pid = `ChIJ-BULK-${i}`;
        bulkIds.push(pid);
        await cache.setPlaceLink(`bay-area:${1000 + i}`, pid);
      }
      const bulkResult = cache.getRestaurantKeysByGooglePlaceIds([
        ...bulkIds,
        'ChIJ-BULK-1',
        '__UNMATCHED__',
        '__CLOSED_PERMANENTLY__:ChIJ-X',
      ]);
      expect(bulkResult.size).toBe(250);
      expect(bulkResult.get('ChIJ-BULK-1')).toEqual(['bay-area:1001']);
      expect(bulkResult.get('ChIJ-BULK-101')).toEqual(['bay-area:1101']);
      expect(bulkResult.get('ChIJ-BULK-250')).toEqual(['bay-area:1250']);
    } finally {
      cache.close();
    }
  });
});
