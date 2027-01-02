import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { DishExpansion, SearchSSEEvent } from '../../shared/types.js';
import {
  buildAutoWidenTransitionKey,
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
import {
  buildAutoWidenSteps,
  runDishSearchStream,
} from './services/searchEngine.js';
import { circleToBoundingBox } from './utils/geo.js';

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

      // 2 mi widened (L7b collapses live backfill to 15 mi after Tier 0 exhausts 15 mi): 2 local + 3 live = 5 confirmed
      expect(done2!.requestedRadiusMiles).toBe(2);
      expect(done2!.effectiveRadiusMiles).toBe(15);
      expect(done2!.widened).toBe(true);
      expect(done2!.stats.confirmedCount).toBe(5);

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

  it('5. Inner-core <= 2 mi survival across 2 -> 5 -> 5.01 -> 10 -> 15 -> 25 with 34 noisy signatures in 2.5–4.5 mi + 60 outer noisy signatures', async () => {
    // Verify computeStageABudgets ring quotas are monotonically non-decreasing
    const b2 = computeStageABudgets(2);
    const b5 = computeStageABudgets(5);
    const b10 = computeStageABudgets(10);
    const b15 = computeStageABudgets(15);
    const b25 = computeStageABudgets(25);
    expect(b2.stageBMaxSignatures).toBe(40);
    expect(b5.stageBMaxSignatures).toBe(40);
    expect(b10.stageBMaxSignatures).toBe(60);
    expect(b15.stageBMaxSignatures).toBe(80);
    expect(b25.stageBMaxSignatures).toBe(96);
    expect(b10.innerCoreSignatureQuota).toBeGreaterThanOrEqual(b5.stageBMaxSignatures);
    expect(b15.innerCoreSignatureQuota).toBeGreaterThanOrEqual(b5.stageBMaxSignatures);
    expect(b15.midRingSignatureQuota).toBeGreaterThanOrEqual(b10.stageBMaxSignatures);
    expect(b25.innerCoreSignatureQuota).toBeGreaterThanOrEqual(b5.stageBMaxSignatures);
    expect(b25.midRingSignatureQuota).toBeGreaterThanOrEqual(b10.stageBMaxSignatures);
    expect(b25.wideMidSignatureQuota).toBeGreaterThanOrEqual(b15.stageBMaxSignatures);

    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-r2-1c-');
    cleanupDirs.push(dir);

    const nearNames = ['NearCore Genuine 1', 'NearCore Genuine 2', 'NearCore Genuine 3'];
    try {
      db.exec('BEGIN');
      // 3 genuine matches inside 2 mi with lower BM25 density
      nearNames.forEach((name, idx) => {
        const pos = offsetMiles(0.5 + idx * 0.45);
        insertRestaurantDish(db, {
          restaurantName: name,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Genuine Bun Mam ${idx + 1}`,
          canonicalName: 'Bun Mam',
          description: 'Fermented fish noodle soup',
        });
      });

      // 34 keyword-stuffed noisy signatures in 2.5–4.5 mi
      for (let i = 1; i <= 34; i++) {
        const pos = offsetMiles(2.5 + (i % 20) * 0.1, ((i % 3) - 1) * 0.2);
        insertRestaurantDish(db, {
          restaurantName: `InnerBand Noise ${i}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Bun Mam Noise Pack #${i}`,
          canonicalName: `Bun Mam Noise Pack #${i}`,
          description: `bun mam bun mam bun mam inner noise ${i}`,
        });
      }

      // 60 keyword-stuffed noisy signatures in 6–22 mi
      for (let i = 1; i <= 60; i++) {
        const pos = offsetMiles(6 + (i % 16), ((i % 5) - 2) * 0.3);
        insertRestaurantDish(db, {
          restaurantName: `OuterBand Noise ${i}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Bun Mam Outer Noise #${i}`,
          canonicalName: `Bun Mam Outer Noise #${i}`,
          description: `bun mam bun mam bun mam outer noise ${i}`,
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
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [
            c.signatureHash,
            c.rawName.includes('Noise') ? ('reject' as const) : ('exact' as const),
          ]),
        ),
        modelId: 'test-stage-b',
      }),
    });

    try {
      const radii = [2, 5, 5.01, 10, 15, 25];
      let prevCount = 0;
      for (const r of radii) {
        const res = await index.searchLocalIndex({
          query: 'bun mam',
          ...SAN_JOSE,
          radiusMiles: r,
          cache,
        });
        const confirmedNames = res.restaurants
          .filter((x) => x.matchTier === 'confirmed_menu')
          .map((x) => x.name);
        expect(confirmedNames.length).toBeGreaterThanOrEqual(prevCount);
        for (const name of nearNames) {
          expect(confirmedNames).toContain(name);
        }
        prevCount = confirmedNames.length;
      }
    } finally {
      index.close();
    }
  });

  it('6. 15 mi -> 25 mi monotonicity under dense 12–24 mi noise and 850 corner rows at 26–34 mi', async () => {
    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-r2-1ad-');
    cleanupDirs.push(dir);

    const innerNames = ['InnerMi1', 'InnerMi2', 'InnerMi3'];
    const midNames = ['MidMi1', 'MidMi2'];
    const ring15Names = ['Ring15Match1', 'Ring15Match2'];

    try {
      db.exec('BEGIN');
      innerNames.forEach((name, idx) => {
        const pos = offsetMiles(0.6 + idx * 0.4);
        insertRestaurantDish(db, {
          restaurantName: name,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Mi Quang Authentic ${idx + 1}`,
          canonicalName: 'Mi Quang',
          description: 'Turmeric noodle bowl',
        });
      });
      midNames.forEach((name, idx) => {
        const pos = offsetMiles(7.2 + idx * 1.3);
        insertRestaurantDish(db, {
          restaurantName: name,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Mi Quang Central ${idx + 1}`,
          canonicalName: 'Mi Quang',
          description: 'Central Vietnam noodle bowl',
        });
      });
      ring15Names.forEach((name, idx) => {
        const pos = offsetMiles(13.0 + idx * 1.1);
        insertRestaurantDish(db, {
          restaurantName: name,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Mi Quang Peninsula ${idx + 1}`,
          canonicalName: 'Mi Quang',
          description: 'Shrimp and pork turmeric noodles',
        });
      });

      // 120 noisy signatures across 12–24 mi (3 rows each = 360 rows)
      for (let sig = 1; sig <= 120; sig++) {
        const dist = 12 + (sig % 12);
        const pos = offsetMiles(dist, ((sig % 5) - 2) * 0.4);
        for (let copy = 1; copy <= 3; copy++) {
          insertRestaurantDish(db, {
            restaurantName: `DenseNoise ${sig}-${copy}`,
            lat: pos.lat,
            lng: pos.lng,
            rawName: `Mi Quang Noise Seasoning #${sig}`,
            canonicalName: `Mi Quang Noise Seasoning #${sig}`,
            description: `mi quang mi quang mi quang noise ${sig}`,
          });
        }
      }

      // 850 corner rows at ~29–33 mi (inside 25-mi bounding box corners, outside 25-mi circle!)
      // Saturates LIMIT 800 on the full 25-mi FTS query unless <= 15 mi concentric ring runs.
      for (let c = 1; c <= 850; c++) {
        const pos = offsetMiles(21 + (c % 4), 21 + ((c >> 2) % 4));
        insertRestaurantDish(db, {
          restaurantName: `CornerSpam ${c}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Mi Quang Mi Quang Corner Noise #${c % 40}`,
          canonicalName: `Mi Quang Corner Noise #${c % 40}`,
          description: 'mi quang mi quang mi quang corner spam',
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
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [
            c.signatureHash,
            c.rawName.includes('Noise') ? ('reject' as const) : ('exact' as const),
          ]),
        ),
        modelId: 'test-stage-b',
      }),
    });

    try {
      const r15 = await index.searchLocalIndex({
        query: 'mi quang',
        ...SAN_JOSE,
        radiusMiles: 15,
        cache,
      });
      const r25 = await index.searchLocalIndex({
        query: 'mi quang',
        ...SAN_JOSE,
        radiusMiles: 25,
        cache,
      });

      const names15 = r15.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      const names25 = r25.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);

      expect(names15.length).toBe(7);
      expect(names25.length).toBeGreaterThanOrEqual(names15.length);
      for (const expectedName of [...innerNames, ...midNames, ...ring15Names]) {
        expect(names25).toContain(expectedName);
      }
    } finally {
      index.close();
    }
  });

  it('7. Mid-ring 10 mi -> 25 mi Pass 2 OR cliff: 6–9 mi OR matches survive 6 distant FPs at 16–22 mi', async () => {
    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-r2-3b-');
    cleanupDirs.push(dir);

    try {
      // 2 exact + 2 relaxed-OR matches in 6–9 mi
      insertRestaurantDish(db, {
        restaurantName: 'MidExact_1',
        lat: offsetMiles(6.5).lat,
        lng: offsetMiles(6.5).lng,
        rawName: 'Smoked Duck Ramen',
        canonicalName: 'Smoked Duck Ramen',
      });
      insertRestaurantDish(db, {
        restaurantName: 'MidExact_2',
        lat: offsetMiles(7.5).lat,
        lng: offsetMiles(7.5).lng,
        rawName: 'Smoked Duck Ramen Bowl',
        canonicalName: 'Smoked Duck Ramen',
      });
      insertRestaurantDish(db, {
        restaurantName: 'MidOR_1',
        lat: offsetMiles(8.2).lat,
        lng: offsetMiles(8.2).lng,
        rawName: 'Roast Duck Noodle Soup',
        canonicalName: 'Duck Noodle Soup',
      });
      insertRestaurantDish(db, {
        restaurantName: 'MidOR_2',
        lat: offsetMiles(8.9).lat,
        lng: offsetMiles(8.9).lng,
        rawName: 'Crispy Duck Shoyu Bowl',
        canonicalName: 'Duck Shoyu Bowl',
      });

      // 6 distant FP strict rows at 16–22 mi
      for (let i = 1; i <= 6; i++) {
        const pos = offsetMiles(16 + i);
        insertRestaurantDish(db, {
          restaurantName: `DistantFP_${i}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Smoked Duck Ramen Broth Packet ${i}`,
          canonicalName: `Smoked Duck Ramen Packet ${i}`,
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
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [
            c.signatureHash,
            c.rawName.includes('Packet') ? ('reject' as const) : ('exact' as const),
          ]),
        ),
        modelId: 'test-stage-b',
      }),
    });

    try {
      const r10 = await index.searchLocalIndex({
        query: 'smoked duck ramen',
        ...SAN_JOSE,
        radiusMiles: 10,
        cache,
      });
      const r25 = await index.searchLocalIndex({
        query: 'smoked duck ramen',
        ...SAN_JOSE,
        radiusMiles: 25,
        cache,
      });

      const names10 = r10.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);
      const names25 = r25.restaurants
        .filter((r) => r.matchTier === 'confirmed_menu')
        .map((r) => r.name);

      expect(names10).toEqual(
        expect.arrayContaining(['MidExact_1', 'MidExact_2', 'MidOR_1', 'MidOR_2']),
      );
      expect(names25).toEqual(
        expect.arrayContaining(['MidExact_1', 'MidExact_2', 'MidOR_1', 'MidOR_2']),
      );
      expect(names25.length).toBeGreaterThanOrEqual(names10.length);
    } finally {
      index.close();
    }
  });

  it('8. Pure vector-only inner HyDE cliff (2 mi -> 5 mi / 25 mi) with 5 FP strict rows in 2.5–4.5 mi', async () => {
    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-r2-3c-');
    cleanupDirs.push(dir);

    const hydeVec = new Int8Array([0, 120, 0, 0]);
    const rawVec = new Int8Array([120, 0, 0, 0]);

    try {
      // 1 strict exact + 2 pure vector-only HyDE matches within 1.8 mi (zero lexical overlap!)
      insertRestaurantDish(db, {
        restaurantName: 'NearExactLaksa',
        lat: offsetMiles(0.6).lat,
        lng: offsetMiles(0.6).lng,
        rawName: 'Penang Laksa',
        canonicalName: 'Penang Laksa',
        vector: rawVec,
      });
      insertRestaurantDish(db, {
        restaurantName: 'NearVectorOnly1',
        lat: offsetMiles(1.1).lat,
        lng: offsetMiles(1.1).lng,
        rawName: 'Nonya Tamarind Fish Vermicelli',
        canonicalName: 'Tamarind Fish Vermicelli',
        description: 'Sour mackerel broth with rice noodles and mint',
        vector: hydeVec,
      });
      insertRestaurantDish(db, {
        restaurantName: 'NearVectorOnly2',
        lat: offsetMiles(1.6).lat,
        lng: offsetMiles(1.6).lng,
        rawName: 'Malacca Tangy Coconut Bowl',
        canonicalName: 'Malacca Tangy Coconut Bowl',
        description: 'Fragrant galangal lemongrass soup',
        vector: hydeVec,
      });

      // 5 FP strict rows in 2.5–4.5 mi (crossing 5 inside <= 5 mi!)
      for (let i = 1; i <= 5; i++) {
        const pos = offsetMiles(2.5 + i * 0.35);
        insertRestaurantDish(db, {
          restaurantName: `InnerFP_${i}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Penang Laksa Paste Jar ${i}`,
          canonicalName: `Penang Laksa Paste ${i}`,
          vector: rawVec,
        });
      }
    } finally {
      db.close();
    }

    const index = new LocalMenuIndex({
      dbPath,
      minCoverageRestaurants: 1,
      hydeFn: async () => ({
        hydeText: 'Malaysian sour fish tamarind coconut noodle soup Nonya',
        canonicalTitle: 'Penang Laksa',
        modelId: 'test-hyde',
      }),
      embedQueryFn: async (text) => {
        const vec = text.includes('tamarind') ? hydeVec : rawVec;
        return { vector: vec, l2Norm: computeL2NormInt8(vec) };
      },
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(
          candidates.map((c) => [
            c.signatureHash,
            c.rawName.includes('Jar') ? ('reject' as const) : ('exact' as const),
          ]),
        ),
        modelId: 'test-stage-b',
      }),
    });

    try {
      for (const r of [2, 5, 25]) {
        const freshCache = new DishCacheDb(':memory:', 60_000);
        cleanupCaches.push(freshCache);
        const res = await index.searchLocalIndex({
          query: 'penang laksa',
          ...SAN_JOSE,
          radiusMiles: r,
          cache: freshCache,
        });
        const confirmed = res.restaurants
          .filter((x) => x.matchTier === 'confirmed_menu')
          .map((x) => x.name);
        expect(res.hydeText).toContain('tamarind');
        expect(confirmed).toEqual(
          expect.arrayContaining([
            'NearExactLaksa',
            'NearVectorOnly1',
            'NearVectorOnly2',
          ]),
        );
      }
    } finally {
      index.close();
    }
  });

  it('9. discoverCandidatesFromPlaces partial ring failure preserves inner-ring winners and skips caching partial pool', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);

    const expansion: DishExpansion = {
      rawQuery: 'sup cua',
      queryType: 'dish',
      canonicalName: 'Súp Cua',
      variants: ['súp cua'],
      modifiers: [],
      inferredCuisine: 'Vietnamese',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['sup cua', 'Vietnamese restaurant'],
    };

    let failOuter = true;
    let totalCalls = 0;

    const searchTextFn = async (
      _q: string,
      _lat: number,
      _lng: number,
      ringRadius: number,
    ) => {
      totalCalls += 1;
      if (ringRadius === 25 && failOuter) {
        throw new Error('Google Places Text Search failed (503): Service Unavailable');
      }
      if (ringRadius === 5) {
        const p = offsetMiles(1.2);
        return [
          {
            id: 'ChIJ-INNER-SURVIVOR',
            displayName: { text: 'Inner Survivor' },
            formattedAddress: '100 Story Rd, San Jose, CA',
            location: { latitude: p.lat, longitude: p.lng },
            rating: 4.8,
            userRatingCount: 300,
          },
        ];
      }
      if (ringRadius === 12) {
        const p = offsetMiles(9.0);
        return [
          {
            id: 'ChIJ-MID-SURVIVOR',
            displayName: { text: 'Mid Survivor' },
            formattedAddress: '200 Castro St, Mountain View, CA',
            location: { latitude: p.lat, longitude: p.lng },
            rating: 4.6,
            userRatingCount: 200,
          },
        ];
      }
      const p = offsetMiles(20.0);
      return [
        {
          id: 'ChIJ-OUTER-RECOVERED',
          displayName: { text: 'Outer Recovered' },
          formattedAddress: '300 El Camino, San Mateo, CA',
          location: { latitude: p.lat, longitude: p.lng },
          rating: 4.5,
          userRatingCount: 150,
        },
      ];
    };

    // First call: outer 25-mi ring fails with 503 -> inner + mid winners MUST survive!
    const partialRes = await discoverCandidatesFromPlaces({
      expansion,
      ...SAN_JOSE,
      radiusMiles: 25,
      cache,
      searchTextFn,
    });
    expect(partialRes.candidates.map((c) => c.placeId)).toEqual(
      expect.arrayContaining(['ChIJ-INNER-SURVIVOR', 'ChIJ-MID-SURVIVOR']),
    );
    expect(partialRes.fromPoolCache).toBe(false);

    // Second call (outer now healthy): partial pool MUST NOT have been cached, so it recovers outer!
    failOuter = false;
    const callsBefore = totalCalls;
    const fullRes = await discoverCandidatesFromPlaces({
      expansion,
      ...SAN_JOSE,
      radiusMiles: 25,
      cache,
      searchTextFn,
    });
    expect(totalCalls).toBeGreaterThan(callsBefore);
    expect(fullRes.fromPoolCache).toBe(false);
    expect(fullRes.candidates.map((c) => c.placeId)).toEqual(
      expect.arrayContaining([
        'ChIJ-INNER-SURVIVOR',
        'ChIJ-MID-SURVIVOR',
        'ChIJ-OUTER-RECOVERED',
      ]),
    );

    // If ALL rings fail, discoverCandidatesFromPlaces rethrows the first error
    const freshCache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(freshCache);
    await expect(
      discoverCandidatesFromPlaces({
        expansion,
        ...SAN_JOSE,
        radiusMiles: 25,
        cache: freshCache,
        searchTextFn: async () => {
          throw new Error('Places total outage (503)');
        },
      }),
    ).rejects.toThrow('Places total outage (503)');
  });

  it('10. NaN / non-finite / non-positive radius sanitization across places, geo, localMenuIndex, and searchEngine', async () => {
    for (const badRadius of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -5]) {
      const rings = buildDiscoveryRings(badRadius);
      expect(rings).toEqual([5]);
      expect(rings.every((r) => Number.isFinite(r) && r >= 1 && r <= 25)).toBe(true);

      const steps = buildAutoWidenSteps(badRadius, 15);
      expect(steps).toEqual([5, 10, 15]);
      expect(steps.every((s) => Number.isFinite(s) && s >= 1 && s <= 25)).toBe(true);

      const circleBody = buildPlacesSearchRequestBody({
        textQuery: 'sup cua',
        ...SAN_JOSE,
        radiusMiles: badRadius,
        useCircularBias: true,
      });
      const circleRadius = (
        circleBody.locationBias as { circle: { radius: number } }
      ).circle.radius;
      expect(Number.isFinite(circleRadius)).toBe(true);
      expect(circleRadius).toBeGreaterThanOrEqual(500);
      expect(circleRadius).toBeLessThanOrEqual(50_000);

      const box = circleToBoundingBox(SAN_JOSE.lat, SAN_JOSE.lng, badRadius);
      expect(Number.isFinite(box.low.latitude)).toBe(true);
      expect(Number.isFinite(box.low.longitude)).toBe(true);
      expect(Number.isFinite(box.high.latitude)).toBe(true);
      expect(Number.isFinite(box.high.longitude)).toBe(true);

      const budgets = computeStageABudgets(badRadius);
      expect(budgets.poolSize).toBe(50);
      expect(budgets.stageBMaxSignatures).toBe(40);
    }

    // SSE done event from runDishSearchStream with NaN radius MUST emit finite requested/effective radii
    const cache = new DishCacheDb(':memory:', 60_000);
    cleanupCaches.push(cache);
    const events: SearchSSEEvent[] = [];
    await runDishSearchStream(
      {
        query: '12345', // deterministic offline non-food fast path (zero LLM calls)
        ...SAN_JOSE,
        radiusMiles: Number.NaN,
        refresh: false,
        offset: 0,
        forceMock: false,
      },
      cache,
      (ev) => events.push(ev),
      () => false,
      undefined,
      { localIndex: null },
    );
    const done = events.find(
      (e): e is Extract<SearchSSEEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(done).toBeDefined();
    expect(done!.requestedRadiusMiles).toBe(5);
    expect(done!.effectiveRadiusMiles).toBe(5);
    expect(Number.isFinite(done!.requestedRadiusMiles)).toBe(true);
    expect(Number.isFinite(done!.effectiveRadiusMiles)).toBe(true);
  });

  it('11. Keep-and-Backfill boundary cliff: 25 mi with 2 inner + 4 outer local (6 total) still backfills live spots so 25 mi >= 2 mi', async () => {
    const { dir, dbPath, db } = createBaseMenuDb('dishmap-issue6-r2-3e-');
    cleanupDirs.push(dir);

    try {
      // 2 local inside 15 mi + 4 local at 18–23 mi = 6 total local confirmed
      insertRestaurantDish(db, {
        restaurantName: 'Local Inner 1',
        lat: offsetMiles(0.8).lat,
        lng: offsetMiles(0.8).lng,
        rawName: 'Com Hen',
        canonicalName: 'Com Hen',
      });
      insertRestaurantDish(db, {
        restaurantName: 'Local Inner 2',
        lat: offsetMiles(1.4).lat,
        lng: offsetMiles(1.4).lng,
        rawName: 'Com Hen Hue',
        canonicalName: 'Com Hen',
      });
      for (let i = 1; i <= 4; i++) {
        const pos = offsetMiles(18 + i);
        insertRestaurantDish(db, {
          restaurantName: `Local Outer ${i}`,
          lat: pos.lat,
          lng: pos.lng,
          rawName: `Com Hen Outer ${i}`,
          canonicalName: 'Com Hen',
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
      stageBClassifyFn: async ({ candidates }) => ({
        verdicts: new Map(candidates.map((c) => [c.signatureHash, 'exact' as const])),
        modelId: 'test-stage-b',
      }),
    });

    // 7 unindexed live spots inside 1.8 mi
    const liveSpots: CandidatePlace[] = Array.from({ length: 7 }, (_, idx) =>
      makeCandidatePlace(`ChIJ-LIVE-CH-${idx + 1}`, `Live Com Hen ${idx + 1}`, 0.5 + idx * 0.18),
    );

    const runAt = async (radiusMiles: number) => {
      const events: SearchSSEEvent[] = [];
      await runDishSearchStream(
        {
          query: 'com hen',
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
                  matchedItemName: 'Cơm Hến',
                  price: '$14.00',
                  snippet: 'Hue baby clam rice',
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
      return events.find(
        (e): e is Extract<SearchSSEEvent, { type: 'done' }> => e.type === 'done',
      )!;
    };

    try {
      const done2 = await runAt(2);
      const done25 = await runAt(25);
      // 2 mi gets 2 local + 7 live = 9 confirmed
      expect(done2.stats.confirmedCount).toBe(9);
      // 25 mi MUST also run Keep-and-Backfill (6 local + 7 live = 13 >= 9), not short-circuit at 6!
      expect(done25.stats.confirmedCount).toBe(13);
      expect(done25.stats.confirmedCount).toBeGreaterThanOrEqual(
        done2.stats.confirmedCount,
      );
    } finally {
      index.close();
    }
  });

  it('12. Frontend radiusSync: clamped-equal float guard and once-per-server-widen transition key (no keyboard snap-back)', () => {
    // Clamped-equal floats MUST NEVER produce bogus "Widened from 2 mi to 2 mi" or wasAutoWidened=true
    const sameClampedLabel = formatRadiusSliderLabel({
      sliderMiles: 2,
      widenNotice: { fromMiles: 2, toMiles: 2.3, reason: '' },
      hasSearched: true,
    });
    expect(sameClampedLabel.badgeText).toBeNull();
    expect(sameClampedLabel.valueText).toBe('2 mi');

    expect(
      formatFilterRadiusLabel(2, { fromMiles: 2, toMiles: 2.3, reason: '' }),
    ).toBe('within 2 mi');

    const cappedSame = reconcileServerRadius({
      currentSliderMiles: 25,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 25,
      serverEffectiveMiles: 30,
      widenNotice: { fromMiles: 25, toMiles: 30, reason: '' },
      searchId: 'search-cap',
      lastAppliedWidenKey: null,
    });
    expect(cappedSame.wasAutoWidened).toBe(false);
    expect(cappedSame.syncedFromAutoWiden).toBe(false);
    expect(cappedSame.widenKey).toBeNull();

    // Once-per-server-widen transition key: first widen 2 -> 15 syncs slider to 15
    const widenKey = buildAutoWidenTransitionKey({
      searchId: 'search-1',
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: 'Widened to 15 mi.' },
    });
    expect(widenKey).toBe('search-1:2->15');

    const firstSync = reconcileServerRadius({
      currentSliderMiles: 2,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: 'Widened to 15 mi.' },
      isDraggingSlider: false,
      searchId: 'search-1',
      lastAppliedWidenKey: null,
    });
    expect(firstSync.syncedFromAutoWiden).toBe(true);
    expect(firstSync.nextSliderMiles).toBe(15);
    expect(firstSync.widenKey).toBe('search-1:2->15');

    // Keyboard ArrowRight edits slider from 15 -> 16 while server still reports search-1 (2 -> 15):
    // because lastAppliedWidenKey === 'search-1:2->15', slider MUST NOT snap back to 15!
    const afterKeyboardEdit = reconcileServerRadius({
      currentSliderMiles: 16,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: 'Widened to 15 mi.' },
      isDraggingSlider: false,
      searchId: 'search-1',
      lastAppliedWidenKey: firstSync.widenKey,
    });
    expect(afterKeyboardEdit.syncedFromAutoWiden).toBe(false);
    expect(afterKeyboardEdit.nextSliderMiles).toBe(16);

    // Multi-step server auto-widen within same search (2 -> 10 then 2 -> 15) has a NEW key and DOES sync!
    const step1 = reconcileServerRadius({
      currentSliderMiles: 2,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 10,
      widenNotice: { fromMiles: 2, toMiles: 10, reason: 'Widened to 10 mi.' },
      isDraggingSlider: false,
      searchId: 'search-2',
      lastAppliedWidenKey: firstSync.widenKey,
    });
    expect(step1.syncedFromAutoWiden).toBe(true);
    expect(step1.nextSliderMiles).toBe(10);
    expect(step1.widenKey).toBe('search-2:2->10');

    const step2 = reconcileServerRadius({
      currentSliderMiles: 10,
      hasSearched: true,
      hasVibePicker: false,
      serverRequestedMiles: 2,
      serverEffectiveMiles: 15,
      widenNotice: { fromMiles: 2, toMiles: 15, reason: 'Widened to 15 mi.' },
      isDraggingSlider: false,
      searchId: 'search-2',
      lastAppliedWidenKey: step1.widenKey,
    });
    expect(step2.syncedFromAutoWiden).toBe(true);
    expect(step2.nextSliderMiles).toBe(15);
    expect(step2.widenKey).toBe('search-2:2->15');
  });

  it('13. Vibe-query monotonicity across 2 -> 5 -> 10 -> 15 -> 25 mi: admitRingSignatures preserves semantic matches under 40 lexical strict-AND FPs and outer high-RRF FPs', async () => {
    const queryVec = new Int8Array([0, 120, 0, 0]);
    const fpLexOnlyVec = new Int8Array([120, 0, 0, 0]); // orthogonal -> cosine 0
    const outerHighRrfVec = new Int8Array([0, 115, 30, 0]); // high cosine (~0.967) < 1.0

    const runVibeBandScenario = async (opts: {
      prefix: string;
      bandDistances: [number, number, number];
      fpStartMiles: number;
      fpSpanMiles: number;
      expectedActiveRadii: number[];
    }) => {
      const { dir, dbPath, db } = createBaseMenuDb(opts.prefix);
      cleanupDirs.push(dir);

      const semanticNames = [
        'Semantic Vibe Match 1',
        'Semantic Vibe Match 2',
        'Semantic Vibe Match 3',
      ];

      try {
        db.exec('BEGIN');
        // 3 genuine semantic vector matches inside target band (zero lexical overlap -> isStrictAnd=false)
        semanticNames.forEach((name, idx) => {
          const pos = offsetMiles(opts.bandDistances[idx]);
          insertRestaurantDish(db, {
            restaurantName: name,
            lat: pos.lat,
            lng: pos.lng,
            rawName: `Signature Tonkotsu Ramen Bowl #${idx + 1}`,
            canonicalName: `Tonkotsu Ramen #${idx + 1}`,
            description: 'Slow-simmered pork bone ramen with chashu and soft egg',
            vector: queryVec,
          });
        });

        // 40 lexical strict-AND FPs inside the SAME ring (each distinct signature, orthogonal vector)
        for (let i = 1; i <= 40; i++) {
          const dist =
            opts.fpStartMiles + ((i - 1) / 39) * opts.fpSpanMiles;
          const pos = offsetMiles(dist, ((i % 3) - 1) * 0.05);
          insertRestaurantDish(db, {
            restaurantName: `Band Strict FP ${i}`,
            lat: pos.lat,
            lng: pos.lng,
            rawName: `Warm Comforting Promo Tea Pack #${i}`,
            canonicalName: `Warm Comforting Promo #${i}`,
            description: `warm comforting dry sachet item ${i}`,
            vector: fpLexOnlyVec,
          });
        }

        // 60 outer high-RRF FPs (5.5–22 mi) with BOTH strict-AND FTS and high vector score
        // so they dominate post-ring slots above quota 40 if inner semantic matches were ever skipped
        for (let i = 1; i <= 60; i++) {
          const dist = 5.5 + ((i - 1) / 59) * 16.5;
          const pos = offsetMiles(dist, ((i % 5) - 2) * 0.3);
          insertRestaurantDish(db, {
            restaurantName: `Outer HighRRF FP ${i}`,
            lat: pos.lat,
            lng: pos.lng,
            rawName: `Warm Comforting Gift Box #${i}`,
            canonicalName: `Warm Comforting Gift Box #${i}`,
            description: `warm comforting bottled merchandise ${i}`,
            vector: outerHighRrfVec,
          });
        }
        db.exec('COMMIT');
      } finally {
        db.close();
      }

      const observedModes = new Set<string>();
      const index = new LocalMenuIndex({
        dbPath,
        minCoverageRestaurants: 1,
        hydeFn: async () => ({
          hydeText: 'rich tonkotsu ramen pho broth noodle bowl',
          canonicalTitle: 'Comforting Soup',
          modelId: 'test-hyde',
        }),
        embedQueryFn: async () => ({
          vector: queryVec,
          l2Norm: computeL2NormInt8(queryVec),
        }),
        stageBClassifyFn: async ({ candidates, mode }) => {
          observedModes.add(mode);
          const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
          for (const c of candidates) {
            if (
              c.rawName.includes('Promo') ||
              c.rawName.includes('Gift Box')
            ) {
              verdicts.set(c.signatureHash, 'reject');
            } else {
              verdicts.set(c.signatureHash, 'exact');
            }
          }
          return { verdicts, modelId: 'test-stage-b' };
        },
      });

      try {
        const radii = [2, 5, 10, 15, 25];
        let prevCount = 0;
        for (const r of radii) {
          const freshCache = new DishCacheDb(':memory:', 60_000);
          cleanupCaches.push(freshCache);
          const res = await index.searchLocalIndex({
            query: 'warm comforting',
            ...SAN_JOSE,
            radiusMiles: r,
            cache: freshCache,
          });
          const confirmed = res.restaurants
            .filter((x) => x.matchTier === 'confirmed_menu')
            .map((x) => x.name);

          expect(confirmed.length).toBeGreaterThanOrEqual(prevCount);
          prevCount = confirmed.length;

          if (opts.expectedActiveRadii.includes(r)) {
            expect(confirmed.length).toBe(3);
            for (const name of semanticNames) {
              expect(confirmed).toContain(name);
            }
          } else {
            expect(confirmed.length).toBe(0);
          }
        }
        expect(observedModes.has('vibe')).toBe(true);
      } finally {
        index.close();
      }
    };

    // Case A (Probe 4A-2mi): semantic matches inside <= 2 mi across 2 -> 5 -> 10 -> 15 -> 25 mi
    await runVibeBandScenario({
      prefix: 'dishmap-issue6-r3-vibe-2mi-',
      bandDistances: [0.6, 1.1, 1.6],
      fpStartMiles: 0.4,
      fpSpanMiles: 1.4,
      expectedActiveRadii: [2, 5, 10, 15, 25],
    });

    // Case B (Probe 4A-5mi): semantic matches inside 2.5–4.5 mi across 5 -> 10 -> 15 -> 25 mi
    await runVibeBandScenario({
      prefix: 'dishmap-issue6-r3-vibe-5mi-',
      bandDistances: [2.7, 3.5, 4.3],
      fpStartMiles: 2.5,
      fpSpanMiles: 1.9,
      expectedActiveRadii: [5, 10, 15, 25],
    });
  });
});

