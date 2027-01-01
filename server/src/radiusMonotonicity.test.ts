import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { DishExpansion, SearchSSEEvent } from '../../shared/types.js';
import {
  clampRadiusMiles,
  formatFilterRadiusLabel,
  formatRadiusSliderLabel,
  formatWidenNoticeText,
  reconcileServerRadius,
  resolveRefreshLiveParams,
  shouldAutoResearchOnRadiusCommit,
} from '../../client/src/utils/radiusSync.js';
import { DishCacheDb } from './db/cache.js';
import { expandDishQuery } from './services/dishExpander.js';
import {
  computeL2NormInt8,
  computeStageABudgets,
  LocalMenuIndex,
} from './services/localMenuIndex.js';
import {
  buildDiscoveryRings,
  buildPlacesSearchRequestBody,
  discoverCandidatesFromPlaces,
  type CandidatePlace,
} from './services/places.js';
import { runDishSearchStream } from './services/searchEngine.js';

const SAN_JOSE = { lat: 37.3382, lng: -121.8863 };

/** Moves north by `miles` degrees latitude from SAN_JOSE. */
function offsetMiles(milesNorth: number, milesEast = 0): { lat: number; lng: number } {
  const lat = SAN_JOSE.lat + milesNorth / 69.0548;
  const cosLat = Math.cos((SAN_JOSE.lat * Math.PI) / 180);
  const lng = SAN_JOSE.lng + milesEast / (69.172 * cosLat);
  return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
}

function createBaseMenuDb(prefix: string): {
  dir: string;
  dbPath: string;
  db: DatabaseSync;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'menus.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT 'SAN JOSE',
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
      source_url TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE dishes_fts USING fts5(
      raw_name, canonical_name, native_name, description, flavor_tags,
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TABLE dish_embeddings (
      dish_id INTEGER PRIMARY KEY,
      model_id TEXT NOT NULL,
      vector_i8 BLOB NOT NULL,
      l2_norm REAL NOT NULL
    );
  `);
  return { dir, dbPath, db };
}

function insertRestaurantDish(
  db: DatabaseSync,
  params: {
    restaurantName: string;
    lat: number;
    lng: number;
    rawName: string;
    canonicalName: string;
    description?: string;
    vector?: Int8Array;
  },
): { restaurantId: number; dishId: number } {
  const r = db
    .prepare(
      `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, source_type)
       VALUES (?, '100 Main St', 'SAN JOSE', '95113', ?, ?, 'official_site') RETURNING id`,
    )
    .get(params.restaurantName, params.lat, params.lng) as { id: number };

  const d = db
    .prepare(
      `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, price_raw, is_addon, source_url)
       VALUES (?, ?, ?, ?, '$12.50', 0, 'https://example.com/menu') RETURNING id`,
    )
    .get(r.id, params.rawName, params.canonicalName, params.description ?? '') as {
    id: number;
  };

  db.prepare(
    `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags)
     VALUES (?, ?, ?, '', ?, '')`,
  ).run(d.id, params.rawName, params.canonicalName, params.description ?? '');

  if (params.vector) {
    const buf = Buffer.from(
      params.vector.buffer,
      params.vector.byteOffset,
      params.vector.byteLength,
    );
    db.prepare(
      `INSERT INTO dish_embeddings (dish_id, model_id, vector_i8, l2_norm)
       VALUES (?, 'cohere.embed-v4:0', ?, ?)`,
    ).run(d.id, buf, computeL2NormInt8(params.vector));
  }

  return { restaurantId: r.id, dishId: d.id };
}

function makeCandidatePlace(
  id: string,
  name: string,
  milesNorth: number,
  milesEast = 0,
): CandidatePlace {
  const pos = offsetMiles(milesNorth, milesEast);
  return {
    placeId: id,
    name,
    address: `100 Test St, San Jose, CA`,
    city: 'San Jose',
    lat: pos.lat,
    lng: pos.lng,
    distanceMiles: Number(Math.hypot(milesNorth, milesEast).toFixed(2)),
    rating: 4.5,
    ratingCount: 200,
    priceLevel: '$$',
    isOpenNow: true,
    todayHours: '11:00 AM – 9:30 PM',
    websiteUri: 'https://example.com',
    googleMapsUri: `https://maps.google.com/?q=place_id:${id}`,
    cuisineLabel: 'Vietnamese Restaurant',
    reviews: [],
    updatedAt: Date.now(),
    isDirectDishHit: true,
  };
}

describe('Issue 6 — Backend Radius Monotonicity & Frontend Radius Sync', () => {
  const cleanupDirs: string[] = [];
  const cleanupCaches: DishCacheDb[] = [];

  afterEach(() => {
    for (const c of cleanupCaches.splice(0)) {
      c.close();
    }
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1. Dense-noise Tier 0 monotonicity (2 mi vs 10 mi vs 25 mi) with >55 distinct signatures and >180 FTS rows', async () => {
    const budgets2 = computeStageABudgets(2);
    const budgets10 = computeStageABudgets(10);
    const budgets25 = computeStageABudgets(25);
    expect(budgets25.poolSize).toBeGreaterThan(budgets10.poolSize);
    expect(budgets10.poolSize).toBeGreaterThan(budgets2.poolSize);
    expect(budgets25.sqlLimit).toBeGreaterThan(budgets10.sqlLimit);
    expect(budgets25.stageBMaxSignatures).toBeGreaterThan(budgets2.stageBMaxSignatures);

    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-dense-');
    cleanupDirs.push(dir);

    const inner2MiNames = [
      'Inner Exact Sup Cua 1',
      'Inner Exact Sup Cua 2',
      'Inner Exact Sup Cua 3',
      'Inner Exact Sup Cua 4',
    ];
    const midRingNames = ['Mid Ring Exact Sup Cua 1', 'Mid Ring Exact Sup Cua 2'];
    const outerRingNames = ['Outer Ring Exact Sup Cua 1', 'Outer Ring Exact Sup Cua 2'];

    try {
      db.exec('BEGIN');
      // 4 genuine exact matches inside 2 mi (modest text so noisy outer dishes beat them in raw BM25)
      inner2MiNames.forEach((name, idx) => {
        const pos = offsetMiles(0.4 + idx * 0.35);
        insertRestaurantDish(db, {
          restaurantName: name,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Authentic Sup Cua #${idx + 1}`,
          canonicalName: 'Sup Cua',
          description: 'Vietnamese crab and egg drop soup with asparagus',
        });
      });

      // 2 genuine exact matches between 6–9 mi (inside 10 mi)
      midRingNames.forEach((name, idx) => {
        const pos = offsetMiles(6.5 + idx * 1.5);
        insertRestaurantDish(db, {
          restaurantName: name,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `House Sup Cua Special ${idx + 1}`,
          canonicalName: 'Sup Cua',
          description: 'Crab meat soup with quail egg',
        });
      });

      // 2 genuine exact matches between 16–21 mi (inside 25 mi)
      outerRingNames.forEach((name, idx) => {
        const pos = offsetMiles(16.5 + idx * 3.5);
        insertRestaurantDish(db, {
          restaurantName: name,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Bay Area Sup Cua Bowl ${idx + 1}`,
          canonicalName: 'Sup Cua',
          description: 'Rich crab asparagus soup',
        });
      });

      // >180 noisy distant FTS rows across 60 distinct false-positive signatures at 8–24 mi
      // (keyword-stuffed so they get better BM25 rank than the genuine 2-mi items!)
      for (let sigIdx = 1; sigIdx <= 60; sigIdx++) {
        const dist = 8 + (sigIdx % 16);
        const pos = offsetMiles(dist, (sigIdx % 5) - 2);
        for (let copy = 1; copy <= 3; copy++) {
          insertRestaurantDish(db, {
            restaurantName: `Distant Noise Spot ${sigIdx}-${copy}`,
            lat: pos.lat,
            lng: pos.lng,
            rawName: `Sup Cua Noise Platter #${sigIdx}`,
            canonicalName: `Sup Cua Noise Platter #${sigIdx}`,
            description: `Not real soup: sup cua sup cua sup cua noise variant ${sigIdx}`,
          });
        }
      }

      // 40 square-corner noise rows at ~29–33 mi (inside the 25-mi bounding box corners, outside 25-mi circle!)
      for (let cornerIdx = 1; cornerIdx <= 40; cornerIdx++) {
        const pos = offsetMiles(22, 22); // sqrt(22^2 + 22^2) ~= 31.1 mi > 25 mi
        insertRestaurantDish(db, {
          restaurantName: `Corner Overflow Noise ${cornerIdx}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Sup Cua Sup Cua Corner Noise #${cornerIdx}`,
          canonicalName: `Sup Cua Corner Noise #${cornerIdx}`,
          description: 'sup cua sup cua corner overflow',
        });
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);

    const index = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          if (c.rawName.includes('Noise')) {
            verdicts.set(c.signatureHash, 'reject');
          } else {
            verdicts.set(c.signatureHash, 'exact');
          }
        }
        return { verdicts, modelId: 'test-stage-b' };
      },
    });

    try {
      const r2 = await index.searchLocalIndex({
        query: 'sup cua',
        ...SAN_JOSE,
        radiusMiles: 2,
        cache,
      });
      const r10 = await index.searchLocalIndex({
        query: 'sup cua',
        ...SAN_JOSE,
        radiusMiles: 10,
        cache,
      });
      const r25 = await index.searchLocalIndex({
        query: 'sup cua',
        ...SAN_JOSE,
        radiusMiles: 25,
        cache,
      });

      const confirmed2 = r2.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      const confirmed10 = r10.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      const confirmed25 = r25.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);

      expect(confirmed2.length).toBe(4);
      expect(confirmed10.length).toBeGreaterThanOrEqual(confirmed2.length);
      expect(confirmed25.length).toBeGreaterThanOrEqual(confirmed10.length);
      expect(confirmed25.length).toBe(8);

      // Every single inner 2-mi match MUST be preserved at 10 mi and 25 mi
      for (const name of inner2MiNames) {
        expect(confirmed10).toContain(name);
        expect(confirmed25).toContain(name);
      }
      // No noisy distant false positive should ever appear
      expect(confirmed25.some((n) => n.includes('Noise'))).toBe(false);
    } finally {
      index.close();
    }
  });

  it('2a. < 5 Pass 2 OR recall-gate cliff: Pass 2 OR stays active for inner-core matches at 25 mi despite distant noise crossing 5 rows', async () => {
    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-pass2-');
    cleanupDirs.push(dir);

    try {
      // Inner 2 mi: ONLY 1 strict AND ("crispy crab") + 1 relaxed OR ("Golden Crab Cake" matching "crab")
      const p1 = offsetMiles(0.8);
      insertRestaurantDish(db, {
        restaurantName: 'Inner Strict Crispy Crab',
        lat: p1.lat,
        lng: p1.lng,
        rawName: 'Crispy Crab Roll',
        canonicalName: 'Crispy Crab Roll',
        description: 'Crunchy soft shell crab',
      });
      const p2 = offsetMiles(1.2);
      insertRestaurantDish(db, {
        restaurantName: 'Inner Relaxed OR Crab',
        lat: p2.lat,
        lng: p2.lng,
        rawName: 'Golden Crab Cake',
        canonicalName: 'Golden Crab Cake',
        description: 'Pan-fried dungeness crab patty',
      });

      // Distant 10–20 mi: 10 strict AND noisy rows (>= 5!) that previously turned Pass 2 OR OFF at 25 mi
      for (let i = 1; i <= 10; i++) {
        const pos = offsetMiles(10 + i);
        insertRestaurantDish(db, {
          restaurantName: `Distant Noise Crispy Crab ${i}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Crispy Crab Seasoning Packet ${i}`,
          canonicalName: `Crispy Crab Seasoning ${i}`,
          description: 'Dry spice pack, not a dish',
        });
      }
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);

    const index = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          verdicts.set(
            c.signatureHash,
            c.rawName.includes('Seasoning') ? 'reject' : 'exact',
          );
        }
        return { verdicts, modelId: 'test-stage-b' };
      },
    });

    try {
      const r2 = await index.searchLocalIndex({
        query: 'crispy crab',
        ...SAN_JOSE,
        radiusMiles: 2,
        cache,
      });
      const r25 = await index.searchLocalIndex({
        query: 'crispy crab',
        ...SAN_JOSE,
        radiusMiles: 25,
        cache,
      });

      const names2 = r2.restaurants.map((r) => r.name);
      const names25 = r25.restaurants.map((r) => r.name);

      expect(names2).toContain('Inner Strict Crispy Crab');
      expect(names2).toContain('Inner Relaxed OR Crab');
      // At 25 mi, Pass 2 OR MUST still recover 'Inner Relaxed OR Crab'!
      expect(names25).toContain('Inner Strict Crispy Crab');
      expect(names25).toContain('Inner Relaxed OR Crab');
      expect(names25.length).toBeGreaterThanOrEqual(names2.length);
    } finally {
      index.close();
    }
  });

  it('2b. < 5 HyDE recall-gate cliff: HyDE stays ON at 25 mi when inner-core exact FTS < 5 despite distant noise >= 5', async () => {
    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-hyde-');
    cleanupDirs.push(dir);

    const hydeSemanticVec = new Int8Array([0, 120, 0, 0]);
    const rawQueryVec = new Int8Array([120, 0, 0, 0]);

    try {
      // Inner 2 mi: 1 FTS hit + 1 semantic-only dish (recalled ONLY via HyDE embedding!)
      const p1 = offsetMiles(0.6);
      insertRestaurantDish(db, {
        restaurantName: 'Inner FTS Khao Soi',
        lat: p1.lat,
        lng: p1.lng,
        rawName: 'Khao Soi Gai',
        canonicalName: 'Khao Soi',
        vector: rawQueryVec,
      });
      const p2 = offsetMiles(1.4);
      insertRestaurantDish(db, {
        restaurantName: 'Inner HyDE Semantic Curry Noodles',
        lat: p2.lat,
        lng: p2.lng,
        rawName: 'Chiang Mai Golden Coconut Noodle Bowl',
        canonicalName: 'Northern Thai Curry Noodles',
        description: 'Rich coconut curry broth with crispy egg noodles',
        vector: hydeSemanticVec,
      });

      // Distant 10–22 mi: 10 noisy FTS rows (>= 5!) that previously disabled HyDE at 25 mi
      for (let i = 1; i <= 10; i++) {
        const pos = offsetMiles(10 + i);
        insertRestaurantDish(db, {
          restaurantName: `Distant Noise Khao Soi ${i}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Khao Soi Sauce Bottle ${i}`,
          canonicalName: `Khao Soi Sauce ${i}`,
          vector: rawQueryVec,
        });
      }
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);

    let hydeCalls = 0;
    const index = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => {
        hydeCalls += 1;
        return {
          hydeText: 'Northern Thai coconut curry noodle soup Chiang Mai',
          canonicalTitle: 'Khao Soi',
          modelId: 'test-hyde',
        };
      },
      embedQueryFn: async (text) => {
        const vec = text.includes('Northern Thai coconut curry')
          ? hydeSemanticVec
          : rawQueryVec;
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ candidates }) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of candidates) {
          verdicts.set(
            c.signatureHash,
            c.rawName.includes('Bottle') ? 'reject' : 'exact',
          );
        }
        return { verdicts, modelId: 'test-stage-b' };
      },
    });

    try {
      const r2 = await index.searchLocalIndex({
        query: 'khao soi',
        ...SAN_JOSE,
        radiusMiles: 2,
        cache,
      });
      // Use a fresh cache for 25 mi so we prove HyDE is selected independently at 25 mi
      const freshCache = new DishCacheDb(':memory:', 60_000);
      cleanupCaches.push(freshCache);

      const r25 = await index.searchLocalIndex({
        query: 'khao soi',
        ...SAN_JOSE,
        radiusMiles: 25,
        cache: freshCache,
      });

      expect(hydeCalls).toBeGreaterThanOrEqual(1);
      expect(r2.hydeText).toContain('Northern Thai coconut curry');
      expect(r25.hydeText).toContain('Northern Thai coconut curry');

      const names2 = r2.restaurants.map((r) => r.name);
      const names25 = r25.restaurants.map((r) => r.name);
      expect(names2).toContain('Inner HyDE Semantic Curry Noodles');
      expect(names25).toContain('Inner HyDE Semantic Curry Noodles');
      expect(names25.length).toBeGreaterThanOrEqual(names2.length);
    } finally {
      index.close();
    }
  });

  it('3a. Concentric live discovery (places.ts) captures inner-ring winners at 25 mi and filters > radius via Haversine', async () => {
    expect(buildDiscoveryRings(2)).toEqual([2]);
    expect(buildDiscoveryRings(10)).toEqual([10]);
    expect(buildDiscoveryRings(15)).toEqual([5, 15]);
    expect(buildDiscoveryRings(25)).toEqual([5, 12, 25]);

    const rectBody = buildPlacesSearchRequestBody({
      textQuery: 'sup cua',
      ...SAN_JOSE,
      radiusMiles: 5,
      useCircularBias: false,
    });
    expect(rectBody).toHaveProperty('locationRestriction.rectangle');

    const circleBody = buildPlacesSearchRequestBody({
      textQuery: 'sup cua',
      ...SAN_JOSE,
      radiusMiles: 25,
      useCircularBias: true,
    });
    expect(circleBody).toHaveProperty('locationBias.circle');
    const circleRadius = (
      circleBody.locationBias as { circle: { radius: number } }
    ).circle.radius;
    expect(circleRadius).toBeLessThanOrEqual(50_000);
    expect(circleRadius).toBeGreaterThan(35_000);

    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);

    const expansion: DishExpansion = {
      rawQuery: 'sup cua',
      queryType: 'dish',
      canonicalName: 'Súp Cua',
      variants: ['súp cua', 'crab soup'],
      modifiers: [],
      inferredCuisine: 'Vietnamese',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['sup cua', 'Vietnamese restaurant'],
    };

    const calledRings: Array<{ radius: number; circular: boolean }> = [];
    const res = await discoverCandidatesFromPlaces({
      expansion,
      ...SAN_JOSE,
      radiusMiles: 25,
      cache,
      searchTextFn: async (_q, _lat, _lng, ringRadius, _sig, opts) => {
        calledRings.push({
          radius: ringRadius,
          circular: Boolean(opts?.useCircularBias),
        });
        if (ringRadius === 5) {
          const p1 = offsetMiles(1.2);
          const p2 = offsetMiles(2.0);
          return [
            {
              id: 'ChIJ-INNER-1',
              displayName: { text: 'Inner Winner 1' },
              formattedAddress: '100 Story Rd, San Jose, CA 95122',
              location: { latitude: p1.lat, longitude: p1.lng },
              rating: 4.7,
              userRatingCount: 400,
            },
            {
              id: 'ChIJ-INNER-2',
              displayName: { text: 'Inner Winner 2' },
              formattedAddress: '200 Story Rd, San Jose, CA 95122',
              location: { latitude: p2.lat, longitude: p2.lng },
              rating: 4.6,
              userRatingCount: 300,
            },
          ];
        }
        if (ringRadius === 12) {
          const p3 = offsetMiles(9.5);
          return [
            {
              id: 'ChIJ-MID-1',
              displayName: { text: 'Mid Ring Winner 1' },
              formattedAddress: '300 Castro St, Mountain View, CA 94041',
              location: { latitude: p3.lat, longitude: p3.lng },
              rating: 4.5,
              userRatingCount: 250,
            },
          ];
        }
        // Outer 25 mi ring returns 1 valid outer place + 1 out-of-circle 31-mi place
        const validOuter = offsetMiles(20);
        const outsideCircle = offsetMiles(22, 22); // ~31.1 mi > 25 mi
        return [
          {
            id: 'ChIJ-OUTER-1',
            displayName: { text: 'Outer Winner 1' },
            formattedAddress: '400 El Camino, San Mateo, CA 94402',
            location: { latitude: validOuter.lat, longitude: validOuter.lng },
            rating: 4.4,
            userRatingCount: 180,
          },
          {
            id: 'ChIJ-OUT-OF-CIRCLE',
            displayName: { text: 'Too Far 31mi Spot' },
            formattedAddress: '999 Far Rd, San Francisco, CA 94103',
            location: { latitude: outsideCircle.lat, longitude: outsideCircle.lng },
            rating: 4.9,
            userRatingCount: 900,
          },
        ];
      },
    });

    // Must have queried concentric rings [5, 12, 25] with circular bias on rings > 10 mi
    expect(calledRings.map((r) => r.radius)).toEqual([5, 12, 25, 25]);
    expect(calledRings.find((r) => r.radius === 5)?.circular).toBe(false);
    expect(calledRings.find((r) => r.radius === 12)?.circular).toBe(true);
    expect(calledRings.find((r) => r.radius === 25)?.circular).toBe(true);

    const ids = res.candidates.map((c) => c.placeId);
    expect(ids).toContain('ChIJ-INNER-1');
    expect(ids).toContain('ChIJ-INNER-2');
    expect(ids).toContain('ChIJ-MID-1');
    expect(ids).toContain('ChIJ-OUTER-1');
    // Strict Haversine filter MUST drop the 31-mi spot
    expect(ids).not.toContain('ChIJ-OUT-OF-CIRCLE');
  });

  it('3b. Keep-and-Backfill >= 3 cliff & live budget monotonicity (2 mi vs 25 mi in searchEngine.ts)', async () => {
    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-backfill-');
    cleanupDirs.push(dir);

    try {
      // 2 local confirmed spots inside 2 mi + 1 local confirmed spot at 20 mi
      // At 2 mi (widens to 15 mi): Tier 0 finds 2 (< 3) -> runs Keep-and-Backfill -> +3 live = 5 confirmed!
      // At 25 mi: Tier 0 finds 3 (>= 3), BUT only 2 inside 15 mi -> Keep-and-Backfill MUST stay active -> +3 live = 6 confirmed (>= 5)!
      const p1 = offsetMiles(0.7);
      const p2 = offsetMiles(1.5);
      const p3 = offsetMiles(20.0);
      insertRestaurantDish(db, {
        restaurantName: 'Local Inner Spot 1',
        lat: p1.lat,
        lng: p1.lng,
        rawName: 'Bánh Canh Cua',
        canonicalName: 'Banh Canh Cua',
      });
      insertRestaurantDish(db, {
        restaurantName: 'Local Inner Spot 2',
        lat: p2.lat,
        lng: p2.lng,
        rawName: 'Bánh Canh Cua Đặc Biệt',
        canonicalName: 'Banh Canh Cua',
      });
      insertRestaurantDish(db, {
        restaurantName: 'Local Outer 20mi Spot',
        lat: p3.lat,
        lng: p3.lng,
        rawName: 'Bánh Canh Cua Hải Sản',
        canonicalName: 'Banh Canh Cua',
      });
    } finally {
      db.close();
    }

    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);

    const index = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => null,
      embedQueryFn: async () => null,
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-stage-b',
      }),
    });

    const liveSpots: CandidatePlace[] = [
      makeCandidatePlace('ChIJ-LIVE-1', 'Live Crab Noodle 1', 6.0),
      makeCandidatePlace('ChIJ-LIVE-2', 'Live Crab Noodle 2', 9.0),
      makeCandidatePlace('ChIJ-LIVE-3', 'Live Crab Noodle 3', 12.0),
    ];

    const runAt = async (radiusMiles: number) => {
      const events: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'banh canh cua',
          ...SAN_JOSE,
          radiusMiles,
          refresh: false,
          offset: 0,
          forceMock: false,
        },
        cache,
        (ev) => events.push(ev),
        () => false,
        undefined,
        {
          localIndex: index,
          hydrateOptions: { skipNetwork: true },
          expandDishFn: async (q, c, opts) =>
            expandDishQuery(q, c, { ...opts, skipLlm: true }),
          discoverCandidatesFn: async ({ radiusMiles: r }) => ({
            placesApiCalls: 1,
            fromPoolCache: false,
            candidates: liveSpots.filter((s) => s.distanceMiles <= r),
          }),
          verifyCandidateWaveFn: async ({ candidates, onResult, onProgress }) => {
            for (const c of candidates) {
              onProgress(1, `Checked ${c.name}`);
              onResult({
                placeId: c.placeId,
                name: c.name,
                address: c.address,
                city: c.city,
                lat: c.lat,
                lng: c.lng,
                distanceMiles: c.distanceMiles,
                rating: c.rating,
                ratingCount: c.ratingCount,
                priceLevel: c.priceLevel,
                isOpenNow: c.isOpenNow,
                todayHours: c.todayHours,
                websiteUri: c.websiteUri,
                googleMapsUri: c.googleMapsUri,
                cuisineLabel: c.cuisineLabel,
                evidence: {
                  tier: 'confirmed_menu',
                  matchedItemName: 'Bánh Canh Cua',
                  price: '$15.50',
                  snippet: 'Thick tapioca crab noodle soup',
                  sourceUrl: 'https://example.com',
                  sourceLabel: 'Official Menu',
                  sourceType: 'official_menu',
                  modifierMatch: false,
                  verifiedAt: Date.now(),
                  fromCache: false,
                },
              });
            }
          },
        },
      );
      return events;
    };

    try {
      const events2 = await runAt(2);
      const events25 = await runAt(25);

      const done2 = events2.find(
        (e): e is Extract<SearchSSEEvent, { type: 'done' }> => e.type === 'done',
      );
      const done25 = events25.find(
        (e): e is Extract<SearchSSEEvent, { type: 'done' }> => e.type === 'done',
      );

      expect(done2).toBeDefined();
      expect(done25).toBeDefined();

      // 2 mi widened to 10 mi and backfilled: 2 local + 2 live = 4 confirmed
      expect(done2!.requestedRadiusMiles).toBe(2);
      expect(done2!.effectiveRadiusMiles).toBe(10);
      expect(done2!.widened).toBe(true);
      expect(done2!.stats.confirmedCount).toBe(4);

      // 25 mi MUST NOT drop below 2 mi due to the >= 3 Keep-and-Backfill cliff!
      expect(done25!.requestedRadiusMiles).toBe(25);
      expect(done25!.effectiveRadiusMiles).toBe(25);
      expect(done25!.widened).toBe(false);
      expect(done25!.stats.confirmedCount).toBe(6);
      expect(done25!.stats.confirmedCount).toBeGreaterThanOrEqual(
        done2!.stats.confirmedCount,
      );
    } finally {
      index.close();
    }
  });

  it('3c. Wide single-step live pipeline verifies follow-up wave when initial wave finds < 3 matches', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);

    // 32 candidates: first 27 are cuisine_only noise, candidates #28..#31 are confirmed hits!
    const allCandidates: CandidatePlace[] = [];
    for (let i = 1; i <= 32; i++) {
      allCandidates.push(
        makeCandidatePlace(
          `ChIJ-WIDE-${i}`,
          i >= 28 ? `True Dish Winner ${i}` : `Noise Spot ${i}`,
          Math.min(24, i * 0.7),
        ),
      );
    }

    const events: SearchSSEEvent[] = [];
    await runDishSearchStream(
      {
        query: 'bun rieu cua',
        ...SAN_JOSE,
        radiusMiles: 25,
        refresh: false,
        offset: 0,
        forceMock: false,
      },
      cache,
      (ev) => events.push(ev),
      () => false,
      undefined,
      {
        localIndex: null,
        expandDishFn: async (q, c, opts) =>
          expandDishQuery(q, c, { ...opts, skipLlm: true }),
        discoverCandidatesFn: async () => ({
          placesApiCalls: 4,
          fromPoolCache: false,
          candidates: allCandidates,
        }),
        verifyCandidateWaveFn: async ({ candidates, onResult, onProgress }) => {
          for (const c of candidates) {
            onProgress(1, `Checked ${c.name}`);
            const isHit = c.name.startsWith('True Dish Winner');
            onResult({
              placeId: c.placeId,
              name: c.name,
              address: c.address,
              city: c.city,
              lat: c.lat,
              lng: c.lng,
              distanceMiles: c.distanceMiles,
              rating: c.rating,
              ratingCount: c.ratingCount,
              priceLevel: c.priceLevel,
              isOpenNow: c.isOpenNow,
              todayHours: c.todayHours,
              websiteUri: c.websiteUri,
              googleMapsUri: c.googleMapsUri,
              cuisineLabel: c.cuisineLabel,
              evidence: {
                tier: isHit ? 'confirmed_menu' : 'cuisine_only',
                matchedItemName: isHit ? 'Bún Riêu Cua' : null,
                price: isHit ? '$16.00' : null,
                snippet: isHit ? 'Crab tomato vermicelli soup' : null,
                sourceUrl: isHit ? 'https://example.com' : null,
                sourceLabel: isHit ? 'Official Menu' : null,
                sourceType: isHit ? 'official_menu' : 'none',
                modifierMatch: false,
                verifiedAt: Date.now(),
                fromCache: false,
              },
            });
          }
        },
      },
    );

    const done = events.find(
      (e): e is Extract<SearchSSEEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(done).toBeDefined();
    expect(done!.requestedRadiusMiles).toBe(25);
    expect(done!.effectiveRadiusMiles).toBe(25);
    expect(done!.widened).toBe(false);
    // Initial 27 + follow-up wave checks candidates #28..#32 and finds all 5 confirmed winners!
    expect(done!.stats.confirmedCount).toBe(5);
    expect(done!.stats.checkedCount).toBe(32);
  });

  it('4. Frontend radiusSync helpers: auto-widen slider sync, loop-free commit guard, dynamic widen labels, and refreshLive override', () => {
    expect(clampRadiusMiles(0)).toBe(1);
    expect(clampRadiusMiles(30)).toBe(25);
    expect(clampRadiusMiles(Number.NaN)).toBe(5);

    // Server auto-widens 2 mi -> 15 mi: slider syncs to 15 mi
    const synced = reconcileServerRadius({
      currentSliderMiles: 2,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: 'Widened to 15 mi.' },
      isDraggingSlider: false,
    });
    expect(synced.nextSliderMiles).toBe(15);
    expect(synced.effectiveMiles).toBe(15);
    expect(synced.wasAutoWidened).toBe(true);
    expect(synced.syncedFromAutoWiden).toBe(true);

    // Once slider already equals 15 mi, syncedFromAutoWiden becomes false (no loop!)
    const settled = reconcileServerRadius({
      currentSliderMiles: 15,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: 'Widened to 15 mi.' },
      isDraggingSlider: false,
    });
    expect(settled.syncedFromAutoWiden).toBe(false);

    // While user is actively dragging, never snap slider back to server value
    const dragging = reconcileServerRadius({
      currentSliderMiles: 22,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: 'Widened to 15 mi.' },
      isDraggingSlider: true,
    });
    expect(dragging.nextSliderMiles).toBe(22);
    expect(dragging.syncedFromAutoWiden).toBe(false);

    // Loop-free auto-research commit guard
    expect(
      shouldAutoResearchOnRadiusCommit({
        hasSearched: false,
        hasVibePicker: false,
        query: 'sup cua',
        nextRadiusMiles: 10,
        activeEffectiveRadiusMiles: 5,
        syncedFromServerRadiusMiles: null,
      }),
    ).toBe(false);

    expect(
      shouldAutoResearchOnRadiusCommit({
        hasSearched: true,
        hasVibePicker: false,
        query: 'sup cua',
        nextRadiusMiles: 15,
        activeEffectiveRadiusMiles: 15,
        syncedFromServerRadiusMiles: 15,
      }),
    ).toBe(false);

    expect(
      shouldAutoResearchOnRadiusCommit({
        hasSearched: true,
        hasVibePicker: false,
        query: 'sup cua',
        nextRadiusMiles: 20,
        activeEffectiveRadiusMiles: 15,
        syncedFromServerRadiusMiles: 15,
      }),
    ).toBe(true);

    // Slider badge & aria-valuetext
    const widenedLabel = formatRadiusSliderLabel({
      sliderMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: '' },
      hasSearched: true,
    });
    expect(widenedLabel.valueText).toBe('15 mi');
    expect(widenedLabel.badgeText).toBe('Widened from 2 mi to 15 mi');
    expect(widenedLabel.ariaValueText).toBe('15 miles, widened from 2 miles');

    const normalLabel = formatRadiusSliderLabel({
      sliderMiles: 25,
      widenNotice: null,
      hasSearched: true,
    });
    expect(normalLabel.valueText).toBe('25 mi');
    expect(normalLabel.badgeText).toBeNull();

    // Dynamic ProgressBanner notice text (no hardcoded "(15 mi cap)")
    const tier0Notice = formatWidenNoticeText({
      fromMiles: 2,
      toMiles: 10,
      reason:
        'Fewer than 3 confirmed local menu matches within 2 mi — widened straight-line radius to 10 mi.',
    });
    expect(tier0Notice).toContain('2 mi');
    expect(tier0Notice).toContain('10 mi');
    expect(tier0Notice).not.toContain('15 mi cap');

    const multiStepNotice = formatWidenNoticeText({
      fromMiles: 2,
      toMiles: 15,
      reason:
        'Fewer than 3 verified matches within 10 mi — widening straight-line radius to 15 mi (auto-widen cap: 15 mi).',
    });
    expect(multiStepNotice).toContain('Widened from 2 mi to 15 mi');

    const fallbackNotice = formatWidenNoticeText({
      fromMiles: 3,
      toMiles: 12,
      reason: '',
    });
    expect(fallbackNotice).toBe(
      'Widened straight-line radius from 3 mi to 12 mi to find more verified matches.',
    );
    expect(fallbackNotice).not.toContain('15 mi cap');

    // FilterBar label
    expect(
      formatFilterRadiusLabel(15, { fromMiles: 2, toMiles: 15, reason: '' }),
    ).toBe('within 15 mi (widened from 2 mi)');
    expect(formatFilterRadiusLabel(25, null)).toBe('within 25 mi');

    // refreshLive radius override
    const baseParams = { query: 'sup cua', lat: 37.33, lng: -121.88, radiusMiles: 5 };
    expect(resolveRefreshLiveParams(baseParams, 25)).toEqual({
      ...baseParams,
      radiusMiles: 25,
    });
    expect(resolveRefreshLiveParams(baseParams, undefined)).toBe(baseParams);
  });
});
