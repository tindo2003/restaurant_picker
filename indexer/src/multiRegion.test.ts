import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MenuStore } from './db/store.js';
import {
  dedupeCleanRestaurants75m,
  isNationalFastFoodChain,
  isNonRestaurantName,
  isOrangeCountyZip,
  normalizeCityName,
} from './seed/filters.js';
import {
  classifyHostSourceType,
  isCrawlableSourceType,
  isRejectedDomain,
} from './discover/hostPolicy.js';
import { buildNovaGroundingPrompt } from './discover/urlResolver.js';
import {
  getNycBoroughFromZip,
  inferUsStateFromPostalCode,
  isNycFiveBoroughZip,
  isOvertureRegionPreset,
  isPointInNycFiveBoroughs,
  isPointInPolygon,
  OVERTURE_REGION_POLYGONS,
  OVERTURE_REGION_PRESETS,
  OVERTURE_REGION_STATES,
  parseBboxString,
  resolveRestaurantState,
} from './config.js';
import {
  filterAndDedupeOverturePlaces,
  getGoldenForOvertureRegion,
  matchesOvertureRegionBoundary,
  passesNycThreeLayerBoundary,
  runOvertureSeedStage,
} from './seed/overtureSeed.js';
import {
  LA_COUNTY_GOLDEN_SEED_RESTAURANTS,
  NYC_GOLDEN_SEED_RESTAURANTS,
} from './seed/golden.js';
import {
  isOvertureFoodCategory,
  type OvertureSeedPlace,
} from './discover/overture.js';
import {
  extractMatchingMapsPlace,
  parseSerpApiMenuPayload,
} from './fetch/serpapiFallback.js';
import {
  dedupeDishesAcrossSnapshots,
  normalizeRawExtractedItem,
} from './extract/dishExtractor.js';
import { buildDishEmbeddingText } from './embed/dishEmbedder.js';
import {
  normalizeBrandKey,
  normalizeText,
  tokenSimilarity,
} from './utils/text.js';

describe('Phase 2a — Universal Overture Maps Places Seed & Region Presets', () => {
  it('validates Bay Area region presets and parses custom --bbox strings', () => {
    for (const key of ['sf', 'san_mateo', 'alameda', 'contra_costa', 'scc', 'bay_area_core5'] as const) {
      const box = OVERTURE_REGION_PRESETS[key];
      assert.ok(box.minLon < box.maxLon, `${key} minLon < maxLon`);
      assert.ok(box.minLat < box.maxLat, `${key} minLat < maxLat`);
    }
    const parsed = parseBboxString('-122.52,37.708,-122.355,37.815');
    assert.deepEqual(parsed, {
      minLon: -122.52,
      minLat: 37.708,
      maxLon: -122.355,
      maxLat: 37.815,
    });
    assert.throws(() => parseBboxString('-122.3,37.7,-122.5,37.8'));
    assert.throws(() => parseBboxString('bad,bbox'));
  });

  it('filters Overture places by status/confidence/food category/chains, preserves SF locals, carries crawlable websites, and dedupes 75m keeping richer record', async () => {
    assert.equal(isOvertureFoodCategory('restaurant', 'vietnamese_restaurant', ['food_and_drink', 'restaurant']), true);
    assert.equal(isOvertureFoodCategory('casual_eatery', 'bakery', ['food_and_drink', 'bakery']), true);
    assert.equal(isOvertureFoodCategory('bar', 'cocktail_bar', ['food_and_drink', 'bar']), true);
    assert.equal(isOvertureFoodCategory('lounge', 'airport_lounge', ['food_and_drink', 'lounge']), false);
    assert.equal(isOvertureFoodCategory('distillery', 'distillery', ['food_and_drink', 'distillery']), false);
    assert.equal(isOvertureFoodCategory('grocery_store', 'grocery_store', ['shopping', 'grocery_store']), false);

    // Legacy directory/reservation junk domains caught in SF dry-run must be rejected
    assert.equal(isRejectedDomain('https://sanfrancisco.menupages.com/restaurants/demo'), true);
    assert.equal(isRejectedDomain('http://www.citysearch.com/profile/889381/yamo.html'), true);
    assert.equal(isRejectedDomain('https://www.opentable.com/r/son-and-garden'), true);

    // SF neighborhood/saint names must NOT be falsely filtered by SCC-specific rules
    assert.equal(isNonRestaurantName('St Francis Fountain', 'SAN FRANCISCO'), false);
    assert.equal(isNonRestaurantName('Marina Submarine', 'SAN FRANCISCO'), false);
    assert.equal(isNonRestaurantName('ST-WILBUR HALL', 'STANFORD'), true);
    assert.equal(isNonRestaurantName('Tartine Restaurant Group, Llc', 'SAN FRANCISCO'), true);

    const samplePlaces: OvertureSeedPlace[] = [
      // 1. Valid SF spot with official site + DoorDash fallback
      {
        id: 'ov-tartine',
        name: 'Tartine Bakery',
        normalized_name: normalizeText('Tartine Bakery'),
        lat: 37.7614,
        lng: -122.4241,
        category: 'bakery',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'bakery',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'bakery'],
        operating_status: 'open',
        confidence: 0.99,
        address: '600 Guerrero St',
        city: 'San Francisco',
        postal_code: '94110-1501',
        region: 'CA',
        websites: ['https://www.doordash.com/store/tartine', 'https://tartinebakery.com/'],
        socials: ['https://www.instagram.com/tartinebakery'],
        phones: ['4154872600'],
      },
      // 2. Duplicate within 75m (missing ZIP, lower confidence, no website) -> must collapse into Tartine Bakery
      {
        id: 'ov-tartine-dup',
        name: 'Tartine Bakery SF',
        normalized_name: normalizeText('Tartine Bakery SF'),
        lat: 37.76145,
        lng: -122.42415,
        category: 'bakery',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'bakery',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'bakery'],
        operating_status: 'open',
        confidence: 0.82,
        address: '600 Guerrero St',
        city: 'SF',
        postal_code: '',
        region: 'CA',
        websites: [],
        socials: [],
        phones: [],
      },
      // 2b. Legal-entity LLC duplicate sharing same official URL at same storefront -> must collapse into DBA Tartine Bakery
      {
        id: 'ov-tartine-llc',
        name: '600 Guerrero Holdings Llc',
        normalized_name: normalizeText('600 Guerrero Holdings Llc'),
        lat: 37.76142,
        lng: -122.42412,
        category: 'bakery',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'bakery',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'bakery'],
        operating_status: 'open',
        confidence: 0.99,
        address: '600 Guerrero St',
        city: 'San Francisco',
        postal_code: '94110',
        region: 'CA',
        websites: ['https://tartinebakery.com/'],
        socials: [],
        phones: [],
      },
      // 3. Valid SF spot whose `websites[]` only has Instagram -> website_url MUST remain null (resolve pending), Instagram saved in fallback_url
      {
        id: 'ov-swan',
        name: 'Swan Oyster Depot',
        normalized_name: normalizeText('Swan Oyster Depot'),
        lat: 37.7897,
        lng: -122.4206,
        category: 'seafood_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'seafood_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'seafood_restaurant'],
        operating_status: 'open',
        confidence: 0.98,
        address: '1517 Polk St',
        city: 'San Francisco',
        postal_code: '94109',
        region: 'CA',
        websites: ['https://www.instagram.com/swanoysterdepotsf/'],
        socials: [],
        phones: ['4156731101'],
      },
      // 4. Valid SF local with "St " and "Marina" names -> must NOT be dropped
      {
        id: 'ov-st-francis',
        name: 'St Francis Fountain',
        normalized_name: normalizeText('St Francis Fountain'),
        lat: 37.7525,
        lng: -122.4095,
        category: 'diner',
        basic_category: 'casual_eatery',
        taxonomy_primary: 'diner',
        taxonomy_hierarchy: ['food_and_drink', 'casual_eatery', 'diner'],
        operating_status: 'open',
        confidence: 0.95,
        address: '2801 24th St',
        city: 'San Francisco',
        postal_code: '94110',
        region: 'CA',
        websites: ['https://order.toasttab.com/online/st-francis-fountain'],
        socials: [],
        phones: [],
      },
      // 5. Filtered out: national chain
      {
        id: 'ov-starbucks',
        name: 'Starbucks',
        normalized_name: normalizeText('Starbucks'),
        lat: 37.78,
        lng: -122.41,
        category: 'coffee_shop',
        basic_category: 'coffee_shop',
        taxonomy_primary: 'coffee_shop',
        taxonomy_hierarchy: ['food_and_drink', 'coffee_shop'],
        operating_status: 'open',
        confidence: 0.99,
        address: '100 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: ['https://starbucks.com'],
        socials: [],
        phones: [],
      },
      // 6. Filtered out: low confidence (< 0.75)
      {
        id: 'ov-low-conf',
        name: 'Ghost Noodle Shop',
        normalized_name: normalizeText('Ghost Noodle Shop'),
        lat: 37.781,
        lng: -122.412,
        category: 'restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'chinese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.62,
        address: '200 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: [],
        socials: [],
        phones: [],
      },
      // 7. Filtered out: operating_status != 'open'
      {
        id: 'ov-closed',
        name: 'Closed Bistro',
        normalized_name: normalizeText('Closed Bistro'),
        lat: 37.782,
        lng: -122.413,
        category: 'restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'french_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'permanently_closed',
        confidence: 0.95,
        address: '300 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: ['https://closedbistro.example.com'],
        socials: [],
        phones: [],
      },
      // 8. Filtered out: non-food category
      {
        id: 'ov-grocery',
        name: 'Corner Fresh Market',
        normalized_name: normalizeText('Corner Fresh Market'),
        lat: 37.783,
        lng: -122.414,
        category: 'grocery_store',
        basic_category: 'grocery_store',
        taxonomy_primary: 'grocery_store',
        taxonomy_hierarchy: ['shopping', 'grocery_store'],
        operating_status: 'open',
        confidence: 0.96,
        address: '400 Market St',
        city: 'San Francisco',
        postal_code: '94105',
        region: 'CA',
        websites: [],
        socials: [],
        phones: [],
      },
    ];

    const filtered = filterAndDedupeOverturePlaces(samplePlaces, { minConfidence: 0.75 });
    assert.equal(filtered.accepted.length, 3);
    assert.equal(filtered.dedupedCount, 2);
    assert.equal(filtered.nationalChainsExcluded, 1);
    assert.equal(filtered.filteredNonOpenOrLowConf, 2);
    assert.equal(filtered.filteredNonFoodCategory, 1);
    assert.equal(filtered.withCrawlableWebsiteCount, 2);
    assert.equal(filtered.withMarketplaceFallbackOnlyCount, 1);

    const tartine = filtered.accepted.find((r) => r.overture_id === 'ov-tartine')!;
    assert.equal(tartine.website_url, 'https://tartinebakery.com/');
    assert.equal(tartine.website_source, 'overture');
    assert.equal(tartine.source_type, 'official_site');
    assert.equal(tartine.fallback_url, 'https://www.doordash.com/store/tartine');
    assert.equal(tartine.postal_code, '94110');

    const swan = filtered.accepted.find((r) => r.overture_id === 'ov-swan')!;
    assert.equal(swan.website_url, null);
    assert.equal(swan.website_source, null);
    assert.equal(swan.fallback_url, 'https://www.instagram.com/swanoysterdepotsf/');

    // Verify runOvertureSeedStage marks pre-populated official sites as resolved/done (skipping Stage 2 nova_grounding)
    // while leaving social-only spots pending for Stage 2 resolve, and merges SF golden benchmark spots without duplication.
    const store = new MenuStore(':memory:');
    try {
      const summary = await runOvertureSeedStage(store, {
        region: 'sf',
        includeGolden: false,
        loadPlacesFn: async () => samplePlaces,
      });
      assert.equal(summary.seeded, 3);
      assert.equal(summary.goldenUpserted, 0);
      assert.equal(summary.withCrawlableWebsite, 2);
      assert.equal(summary.withMarketplaceFallbackOnly, 1);

      const pendingResolve = store.getRestaurantsForStage('resolve');
      assert.deepEqual(
        pendingResolve.map((r) => r.name),
        ['Swan Oyster Depot'],
      );

      const pendingCrawl = store.getRestaurantsForStage('crawl');
      assert.deepEqual(
        pendingCrawl.map((r) => r.name).sort(),
        ['St Francis Fountain', 'Tartine Bakery'],
      );

      // Now run with includeGolden: true -> Tartine Bakery & Swan Oyster Depot merge in-place (is_golden = 1)
      const goldenSummary = await runOvertureSeedStage(store, {
        region: 'sf',
        includeGolden: true,
        loadPlacesFn: async () => samplePlaces,
      });
      assert.equal(goldenSummary.goldenUpserted, 18);
      const allGolden = store.getAllRestaurants().filter((r) => r.is_golden === 1);
      assert.equal(allGolden.length, 18);
      const goldenTartines = store
        .getAllRestaurants()
        .filter((r) => r.name === 'Tartine Bakery');
      assert.equal(goldenTartines.length, 1);
      assert.equal(goldenTartines[0].is_golden, 1);
      assert.equal(goldenTartines[0].website_url, 'https://tartinebakery.com/');
    } finally {
      store.close();
    }
  });
});


describe('Track 1 — Los Angeles County (la_county / la_core) Presets, Polygon Clipping, Golden Merge & Hygiene', () => {
  it('validates la_county and la_core presets and clips adjacent OC/Ventura/SB/Catalina POIs via mainland polygon', () => {
    assert.equal(isOvertureRegionPreset('la_county'), true);
    assert.equal(isOvertureRegionPreset('la_core'), true);

    for (const key of ['la_county', 'la_core'] as const) {
      const box = OVERTURE_REGION_PRESETS[key];
      assert.ok(box.minLon < box.maxLon, `${key} minLon < maxLon`);
      assert.ok(box.minLat < box.maxLat, `${key} minLat < maxLat`);
      assert.ok(
        (OVERTURE_REGION_POLYGONS[key]?.length ?? 0) >= 20,
        `${key} defines mainland boundary polygon`,
      );
    }

    const poly = OVERTURE_REGION_POLYGONS.la_county!;
    // Inside mainland LA County (including border cities & corridors)
    const insidePoints: Array<[string, number, number]> = [
      ['DTLA / Arts District', -118.23294, 34.04146],
      ['San Pedro / Point Fermin', -118.2936, 33.7054],
      ['Long Beach Marina Pacifica', -118.10841, 33.75199],
      ['Cerritos', -118.0648, 33.8583],
      ['La Mirada', -118.012, 33.9172],
      ['Claremont Baseline Rd', -117.69321, 34.1227],
      ['Pomona Reservoir St', -117.73156, 34.02366],
      ['Malibu', -118.7798, 34.0259],
      ['Westlake Village (LA side)', -118.8056, 34.1466],
      ['Agoura Hills', -118.7617, 34.1533],
      ['Lancaster', -118.1542, 34.6868],
      ['Palmdale', -118.1165, 34.5794],
    ];
    for (const [label, lng, lat] of insidePoints) {
      assert.equal(isPointInPolygon(lat, lng, poly), true, `Expected inside LA County: ${label}`);
    }

    // Outside mainland LA County (OC, Ventura, San Bernardino, Catalina Island)
    const outsidePoints: Array<[string, number, number]> = [
      ['Anaheim (OC)', -117.9145, 33.8366],
      ['Santa Ana (OC)', -117.8678, 33.7455],
      ['Garden Grove (OC)', -117.9603, 33.7789],
      ['Fullerton (OC)', -117.9243, 33.8704],
      ['Buena Park Beach Blvd (OC)', -117.98759, 33.89526],
      ['Seal Beach 1st St (OC)', -118.11452, 33.74215],
      ['Los Alamitos (OC)', -118.0726, 33.8031],
      ['Thousand Oaks Promenade (Ventura)', -118.82269, 34.15825],
      ['Simi Valley Kuehner Dr (Ventura)', -118.66274, 34.27792],
      ['Upland Arrow Rte (SB)', -117.70007, 34.09817],
      ['Montclair Holt Blvd (SB)', -117.71286, 34.06373],
      ['Chino (SB)', -117.6889, 34.0122],
      ['Chino Hills Peyton Dr (SB)', -117.74436, 34.01467],
      ['Avalon Catalina Island', -118.3278, 33.3408],
    ];
    for (const [label, lng, lat] of outsidePoints) {
      assert.equal(isPointInPolygon(lat, lng, poly), false, `Expected outside LA County: ${label}`);
    }
  });

  it('validates 18 LA golden benchmark spots, clips out-of-county bleed, dedupes LLC/DBA twins, and merges golden spots in-place', async () => {
    assert.equal(LA_COUNTY_GOLDEN_SEED_RESTAURANTS.length, 18);
    const poly = OVERTURE_REGION_POLYGONS.la_county!;
    const core = OVERTURE_REGION_PRESETS.la_core;
    const seenIds = new Set<string>();
    for (const g of LA_COUNTY_GOLDEN_SEED_RESTAURANTS) {
      assert.equal(seenIds.has(g.external_id), false, `Duplicate external_id: ${g.external_id}`);
      seenIds.add(g.external_id);
      assert.equal(g.website_url, null, `Golden spot ${g.name} should leave website_url null`);
      assert.equal(isPointInPolygon(g.lat, g.lng, poly), true, `${g.name} inside la_county polygon`);
      assert.ok(
        g.lng >= core.minLon && g.lng <= core.maxLon && g.lat >= core.minLat && g.lat <= core.maxLat,
        `${g.name} inside la_core bbox`,
      );
      assert.equal(isNonRestaurantName(g.name, g.city), false, `${g.name} passes non-restaurant filter`);
      assert.equal(isNationalFastFoodChain(g.name), false, `${g.name} passes chain filter`);
    }

    const mockPlaces: OvertureSeedPlace[] = [
      // 1. Inside LA County matching golden spot (Park's BBQ) with official URL
      {
        id: 'ov-la-parks',
        name: "Park's BBQ",
        normalized_name: normalizeText("Park's BBQ"),
        lat: 34.05395,
        lng: -118.29198,
        category: 'korean_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'korean_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'korean_restaurant'],
        operating_status: 'open',
        confidence: 0.99,
        address: '955 S Vermont Ave',
        city: 'Los Angeles',
        postal_code: '90006',
        region: 'CA',
        websites: ['http://www.parksbbq.com/'],
        socials: [],
        phones: ['+12133801717'],
      },
      // 2. LLC duplicate of Park's BBQ with /menu path and same phone -> must collapse into DBA
      {
        id: 'ov-la-parks-llc',
        name: 'Vermont Korean Dining LLC',
        normalized_name: normalizeText('Vermont Korean Dining LLC'),
        lat: 34.05396,
        lng: -118.29197,
        category: 'korean_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'korean_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'korean_restaurant'],
        operating_status: 'open',
        confidence: 0.95,
        address: '955 S Vermont Ave',
        city: 'LA',
        postal_code: '90006',
        region: 'CA',
        websites: ['https://parksbbq.com/menu'],
        socials: [],
        phones: ['(213) 380-1717'],
      },
      // 3. Inside LA County (Temple City) -> must survive narrowed temple regex
      {
        id: 'ov-la-temple-city',
        name: 'Golden Deli Temple City',
        normalized_name: normalizeText('Golden Deli Temple City'),
        lat: 34.10687,
        lng: -118.05868,
        category: 'vietnamese_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'vietnamese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'vietnamese_restaurant'],
        operating_status: 'open',
        confidence: 0.98,
        address: '9664 Las Tunas Dr',
        city: 'Temple City',
        postal_code: '91780',
        region: 'CA',
        websites: ['http://www.thegoldendeli.com'],
        socials: [],
        phones: [],
      },
      // 4. Outside LA County (Anaheim, OC) -> must be polygon-clipped
      {
        id: 'ov-oc-anaheim',
        name: 'Anaheim Tacos',
        normalized_name: normalizeText('Anaheim Tacos'),
        lat: 33.8366,
        lng: -117.9145,
        category: 'mexican_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'mexican_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'mexican_restaurant'],
        operating_status: 'open',
        confidence: 0.97,
        address: '100 W Center St',
        city: 'Anaheim',
        postal_code: '92805',
        region: 'CA',
        websites: ['https://anaheimtacos.example.com'],
        socials: [],
        phones: [],
      },
      // 5. Outside LA County (Thousand Oaks, Ventura) -> must be polygon-clipped
      {
        id: 'ov-ventura-to',
        name: 'Promenade Cafe',
        normalized_name: normalizeText('Promenade Cafe'),
        lat: 34.15825,
        lng: -118.82269,
        category: 'cafe',
        basic_category: 'cafe',
        taxonomy_primary: 'cafe',
        taxonomy_hierarchy: ['food_and_drink', 'cafe'],
        operating_status: 'open',
        confidence: 0.96,
        address: '180 Promenade Way',
        city: 'Thousand Oaks',
        postal_code: '91362',
        region: 'CA',
        websites: ['https://promenadecafe.example.com'],
        socials: [],
        phones: [],
      },
      // 6. Outside LA County (Upland, SB) -> must be polygon-clipped
      {
        id: 'ov-sb-upland',
        name: 'Arrow Bistro',
        normalized_name: normalizeText('Arrow Bistro'),
        lat: 34.09817,
        lng: -117.70007,
        category: 'restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'american_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.96,
        address: '2440 W Arrow Route',
        city: 'Upland',
        postal_code: '91786',
        region: 'CA',
        websites: ['https://arrowbistro.example.com'],
        socials: [],
        phones: [],
      },
    ];

    const store = new MenuStore(':memory:');
    try {
      const summary = await runOvertureSeedStage(store, {
        region: 'la_county',
        includeGolden: true,
        loadPlacesFn: async () => mockPlaces,
      });
      assert.equal(summary.filteredOutOfPolygon, 3);
      assert.equal(summary.filteredGeoOrFilter, 3);
      assert.equal(summary.seeded, 2);
      assert.equal(summary.goldenUpserted, 18);

      const allGolden = store.getAllRestaurants().filter((r) => r.is_golden === 1);
      assert.equal(allGolden.length, 18);

      const parks = store.getAllRestaurants().filter((r) => r.name === "Park's BBQ");
      assert.equal(parks.length, 1);
      assert.equal(parks[0].is_golden, 1);
      assert.equal(parks[0].source, 'overture');
      assert.equal(parks[0].website_url, 'http://www.parksbbq.com/');
      assert.equal(
        store.getAllRestaurants().some((r) => r.name === 'Vermont Korean Dining LLC'),
        false,
      );
      assert.equal(
        store.getAllRestaurants().some((r) => r.name === 'Anaheim Tacos'),
        false,
      );
    } finally {
      store.close();
    }

    // Verify la_core also wires all in-bbox LA golden spots
    const coreStore = new MenuStore(':memory:');
    try {
      const coreSummary = await runOvertureSeedStage(coreStore, {
        region: 'la_core',
        includeGolden: true,
        loadPlacesFn: async () => mockPlaces,
      });
      assert.equal(coreSummary.goldenUpserted, 18);
      assert.equal(coreSummary.filteredOutOfPolygon, 3);
    } finally {
      coreStore.close();
    }
  });

  it('preserves LA false-positive traps & neighborhoods while dropping LA noise and curly-apostrophe national chains', () => {
    const keepNames = [
      'The Apple Pan',
      'Big Apple Pizza',
      'El Arco Iris',
      'Taqueria El Arco',
      'El Adobe Cafe',
      'Adobe Grill',
      'Don Cisco Tacos',
      'Sea Shell Restaurant',
      'Shell Shack',
      'Temple City Dumpling House',
      'Bistro Na Temple City',
      'Taco Temple',
      'Temple Street Tacos',
      'Old School Pizza',
      'Old School Burgers',
      'The Library Alehouse',
      'Library Bar',
      'The Library Coffee House',
      'Ga-On Korean BBQ',
      'Pho 76',
      'Malibu Seafood Fresh Fish Market & Patio Cafe',
      'San Pedro Fish Market & Restaurant',
      'Studio City Pizza',
      'Sushi Studio',
      'Universal CityWalk Antojitos',
      'Din Tai Fung Century City',
      'Culver City Ramen',
      'Marina del Rey Cafe',
      'Paramount Burgers',
      'ABC Seafood Restaurant',
      'Fox & Hounds',
      'Buena Vista Cafe',
      'Snap Pizza',
      'Westfield Santa Anita Din Tai Fung',
      "Ralph's Italian Ices",
      'Pavilion Chinese Restaurant',
      'Kaiser Roll Bakery',
      'St Francis Fountain',
      'Marina Submarine',
      'Pho Ha Noi',
    ];
    for (const name of keepNames) {
      assert.equal(isNonRestaurantName(name, 'LOS ANGELES'), false, `Expected keep: ${name}`);
    }

    assert.equal(isNationalFastFoodChain('Taqueria El Chipotle'), false);
    assert.equal(isNationalFastFoodChain('CHIPOTLE MEXICAN GRILL'), true);
    assert.equal(isNationalFastFoodChain('Chipotle #2341'), true);
    // Unicode right single quote (U+2019) from Overture must still match national chain filters
    assert.equal(isNationalFastFoodChain('Carl\u2019s Jr.'), true);
    assert.equal(isNationalFastFoodChain('Peet\u2019s Coffee'), true);
    assert.equal(isNationalFastFoodChain('See\u2019s Candies'), true);

    const dropNames = [
      // SCC/SF regression checks
      'APPLE-CAFE 3',
      'APPLE PARK CAFE',
      'ADOBE SYSTEMS',
      'ADOBE-WEST TOWER',
      'CISCO-BLDG 10',
      'SHELL',
      'SHELL FOOD MART',
      'ARCO AMPM',
      'BUDDHIST TEMPLE',
      'TEMPLE EMANU-EL',
      'SAN JOSE HIGH SCHOOL',
      'SAN JOSE PUBLIC LIBRARY',
      'GA - STAND 104',
      'BASCOM 76',
      'SUNRISE FISH MARKET',
      // LA studios, aerospace, airports, theme parks, stadiums, universities, hospitals, supermarkets & shells
      'Warner Bros Studio Cafe',
      'Sony Pictures Plaza Cafe',
      'Paramount Pictures Lot Cafe',
      'Walt Disney Studios Cafeteria',
      'ABC Studios Cafe',
      'Fox Studio Lot Cafe',
      'Universal Studios Hollywood Krusty Burger',
      'The Culver Studios Cafe',
      'CBS Studio Center Cafe',
      'Radford Studio Center Cafe',
      'Sunset Bronson Studios Cafe',
      'SpaceX Cafe',
      'Northrop Grumman Cafeteria',
      'Raytheon Dining',
      'Boeing El Segundo Cafe',
      'NASA JPL Cafe',
      'Snap Inc. Kitchen',
      'Riot Games Cafe',
      'Urth Caffe - LAX',
      'Shake Shack LAX Terminal 4',
      'Tom Bradley International Terminal',
      'HMSHost LAX',
      'Delta Sky Club',
      'Hollywood Burbank Airport Cafe',
      'Six Flags Magic Mountain Food Stand',
      'Intuit Dome Club',
      'Kia Forum Bar',
      'Staples Center Suites',
      'Dodger Dogs Reserve Level',
      'Rose Bowl Concessions',
      'Hollywood Bowl Dining',
      'Santa Anita Park Turf Club',
      'Levy Restaurants LA',
      'UCLA Dining Commons',
      'Bruin Plate',
      'USC Village Dining',
      'Caltech Chandler Cafe',
      'CSUN Student Union',
      'CSULB Campus Dining',
      'Cedars-Sinai Plaza Cafe',
      'Kaiser Sunset Cafeteria',
      'Keck Medicine Cafe',
      'City of Hope Cafe',
      'Ralphs',
      'Vons',
      'Pavilions',
      'Albertsons',
      'Erewhon',
      'Mitsuwa Marketplace',
      'AFC Sushi',
      'Snowfox Sushi',
      'Gjelina Management LLC',
    ];
    for (const name of dropNames) {
      assert.equal(isNonRestaurantName(name, 'LOS ANGELES'), true, `Expected drop: ${name}`);
    }

    assert.equal(normalizeCityName('WeHo', ''), 'WEST HOLLYWOOD');
    assert.equal(normalizeCityName('NoHo', ''), 'NORTH HOLLYWOOD');
    assert.equal(normalizeCityName('Marina del Ray', ''), 'MARINA DEL REY');
    assert.equal(normalizeCityName('Los Angeles, CA', ''), 'LOS ANGELES');
    assert.equal(normalizeCityName('阿罕布拉', ''), 'ALHAMBRA');
    assert.equal(normalizeCityName('로스앤젤레스', ''), 'LOS ANGELES');
    assert.equal(normalizeCityName('SAN JOSE CA'), 'SAN JOSE');
  });

  it('classifies LA/Asian ordering & marketplace hosts and rejects LA directories, news venues, bare POS roots, and .top scrapers', () => {
    assert.equal(classifyHostSourceType('https://order.snackpass.co/sunright-tea'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://order.owner.com/guelaguetza'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://order.menusifu.com/sgv-noodle'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://qmenu.us/store/noodle-house'), 'first_party_ordering');

    // Bare POS roots rejected
    assert.equal(isRejectedDomain('https://www.popmenu.com/'), true);
    assert.equal(isRejectedDomain('https://www.spoton.com/'), true);
    assert.equal(isRejectedDomain('https://www.owner.com/'), true);
    assert.equal(isRejectedDomain('https://qmenu.us/'), true);

    // Marketplaces (passive fallback only)
    assert.equal(classifyHostSourceType('https://www.trycaviar.com/store/bavel'), 'third_party_marketplace');
    assert.equal(classifyHostSourceType('https://www.hungrypanda.co/store/123'), 'third_party_marketplace');
    assert.equal(classifyHostSourceType('https://www.chowbus.com/store/sgv'), 'third_party_marketplace');
    assert.equal(isRejectedDomain('https://www.goldbelly.com/restaurants/canters-deli'), true);
    assert.equal(classifyHostSourceType('https://www.goldbelly.com/restaurants/canters-deli'), 'unknown');

    // Rejected LA directories, reservations, news venues, hospitals, supermarkets, and scraper spam
    for (const url of [
      'https://resy.com/cities/la/bavel',
      'https://www.gayot.com/restaurants/best-los-angeles',
      'https://laist.com/news/food/best-tacos',
      'https://www.discoverlosangeles.com/eat-drink/guelaguetza',
      'https://www.happycow.net/reviews/cafe-gratitude-la',
      'https://untappd.com/v/arts-district-brewing/123',
      'https://www.eventbrite.com/e/supper-club-123',
      'https://www.flylax.com/lax-dining',
      'https://www.cedars-sinai.org/patients-visitors/dining.html',
      'https://www.ralphs.com/stores/grocery/ca/los-angeles',
      'https://riny.top/dim-sum-world-2',
      'http://linostacospanoramacity.cafesplanet.com/',
      'http://website.uniquemobileapps.com/free/rios12345/durango_burgers',
      'http://www.chow.com/profile/14859',
      'http://events.whittierdailynews.com/downey-ca/venues/show/120767',
      'http://events.dailybreeze.com/venues/123',
    ]) {
      assert.equal(isRejectedDomain(url), true, `Expected rejected: ${url}`);
    }
  });

  it('blocks discontinued GBP, scraper farms, MLM, intl google.*, food-hall roots, and missing bare POS vendor roots', () => {
    // Discontinued GBP, multi-subdomain scraper farms, MLM, directory & international Google Maps
    for (const url of [
      'https://rj-southern-home-cooking.business.site/',
      'https://la-cascada-mexican-restaurant.negocio.site/',
      'http://top-donuts-wilmington.edan.io/',
      'http://bixby-joe-coffee-tea.poi.place/',
      'http://carnitasloyafastfoodpacoima.restaurant-facilities.com/',
      'http://hindrycocktails.placeweb.site/',
      'http://jimsburgers-s.dinehere.us/',
      'http://stevensburgersgardena.goodbistros.com/',
      'http://ritasgateofindia.eat24hour.com/',
      'http://burbank.eat24hours.com/',
      'http://wikoreanbbqlosangeles.gastrobars.com/',
      'http://thevillagecafecanogapark.24cafes.com/',
      'http://manna-donuts-pomona.jany.io/',
      'http://texis.lany.io/',
      'http://pupuseria-salvadorena-long-beach.keeq.io/',
      'http://angeles-bakery.slue.io/',
      'http://chomaklosangeles.millionsofcafes.com/',
      'http://minuevomolcajetelosangeles.favorite-cafes.com/',
      'http://moms-teriyaki-bow.cafes-usa.com/',
      'http://omanas.cafe-inspector.com/',
      'http://elranchograndelosangeles.cafecityguide.website/',
      'http://phannys.menutoeat.com/',
      'http://rollandteriyaki.menu11.com/',
      'http://watts-burgers.food96.com/',
      'http://chengdutaste.food-ts.com/',
      'http://www.cortera.com/company/12345',
      'http://rococoramengranadahills.bestcafes.online/',
      'http://mitsuru.top-cafes.com/',
      'http://sushi-nishi-ya.cafes-nearby.com/',
      'http://don-lencho.cafes-world.com/',
      'http://chucks-coffee-shop.cafes-city.com/',
      'http://cafe-maji.local-cafes.com/',
      'http://awashrestaurantlosangeles.gastro-america.com/',
      'http://sushikinoya.food-places.com/',
      'http://footsieslosangeles.usdirectory.com/',
      'http://sushihon.site.mobi/',
      'http://5722.goherbalife.com/',
      'https://maps.google.com.mx/maps?cid=123',
      'https://www.google.co.uk/maps/place/foo',
    ]) {
      assert.equal(isRejectedDomain(url), true, `Expected rejected dead/scraper/MLM URL: ${url}`);
    }

    // HungryPanda .com marketplace fallback
    assert.equal(
      classifyHostSourceType('https://www.hungrypanda.com/store/123'),
      'third_party_marketplace',
    );

    // Missing bare POS vendor roots rejected on `/`, while store subpaths/subdomains stay first_party_ordering
    for (const rootUrl of [
      'https://www.fantuanorder.com/',
      'https://www.tryotter.com/',
      'https://www.odeko.com/',
      'https://joe.coffee/',
      'https://lunchbox.io/',
      'https://www.upserve.com/',
      'https://order.store/',
      'https://square.site/',
    ]) {
      assert.equal(isRejectedDomain(rootUrl), true, `Expected bare POS root rejected: ${rootUrl}`);
    }
    assert.equal(
      classifyHostSourceType('https://phoking.square.site/'),
      'first_party_ordering',
    );
    assert.equal(
      classifyHostSourceType('https://www.fantuanorder.com/store/sgv-dumpling'),
      'first_party_ordering',
    );

    // LA food-hall bare directory roots rejected on `/`, while stall-specific vendor subpaths stay official_site
    for (const hallRoot of [
      'http://www.farmersmarketla.com/',
      'https://farmersmarketla.com',
      'https://www.grandcentralmarket.com/',
      'http://www.grandcentralsquare.com/',
    ]) {
      assert.equal(isRejectedDomain(hallRoot), true, `Expected bare food-hall root rejected: ${hallRoot}`);
    }
    assert.equal(
      classifyHostSourceType('https://www.grandcentralmarket.com/vendors/36/tacos-tumbras-a-tomas'),
      'official_site',
    );
    assert.equal(
      classifyHostSourceType('http://www.farmersmarketla.com/directory/vendor/tbilisi_yerevan_bakery/index.html'),
      'official_site',
    );
  });

  it('fixes LA & SCC false-positive filter regressions and normalizes Unicode dashes', () => {
    // Must KEEP (LA & SCC restaurants previously false-positived)
    const keepCases: Array<[string, string]> = [
      ['Vons Chicken', 'SAN JOSE'],
      ['Vons Chicken', 'SUNNYVALE'],
      ['Vons Chicken', 'LOS ANGELES'],
      ['El Super Taco', 'LOS ANGELES'],
      ['El Super Burrito', 'PASADENA'],
      ['El Super Burrito Jr', 'TEMPLE CITY'],
      ['Birria El Super Pepe', 'LA PUENTE'],
      ['El Super Pollo', 'LOS ANGELES'],
      ['La Quinta Real Restaurant', 'COMPTON'],
      ['Taqueria La Quinta', 'LOS ANGELES'],
      ['Public School 213', 'LOS ANGELES'],
      ['Public School 310', 'CULVER CITY'],
      ['Public School 818', 'SHERMAN OAKS'],
      ['Old-School Pizza', 'LOS ANGELES'],
      ['Old\u2013School Pizza', 'LOS ANGELES'],
      ['The Library Cafe', 'LOS ANGELES'],
      ['Library Bar', 'LOS ANGELES'],
      ['Dc library cafe', 'LOS ANGELES'],
      ['The Cellar: A Wine Library', 'PASADENA'],
      ['Malibu Seafood Fish Market', 'MALIBU'],
      ['San Pedro Fish Market', 'LONG BEACH'],
      ['Tangaroa Fish Market', 'CULVER CITY'],
      ['Green Apple Cafe', 'LOS ANGELES'],
      ['super 8 pizza', 'INGLEWOOD'],
    ];
    for (const [name, city] of keepCases) {
      assert.equal(isNonRestaurantName(name, city), false, `Expected keep: ${name} (${city})`);
    }

    // Must DROP (supermarkets, hotels, SCC corporate/gas, public libraries, retail fish markets, Unicode en-dash noise)
    const dropCases: Array<[string, string]> = [
      ['Vons', 'LOS ANGELES'],
      ['Vons Sushi', 'PASADENA'],
      ['El Super', 'LA PUENTE'],
      ['El Super #23', 'LOS ANGELES'],
      ['El Super Market', 'LOS ANGELES'],
      ['La Quinta Inn & Suites', 'LOS ANGELES'],
      ['Super 8 Motel', 'LOS ANGELES'],
      ['Apple Cafe', 'CUPERTINO'],
      ['APPLE INC', 'CUPERTINO'],
      ['APPLE CUPERTINO CAMPUS', 'CUPERTINO'],
      ['ARCO - San Jose', 'SAN JOSE'],
      ['SAN JOSE PUBLIC LIBRARY', 'SAN JOSE'],
      ['SUNRISE FISH MARKET', 'SAN JOSE'],
      ['Urth Caffe \u2013 LAX', 'LOS ANGELES'],
      ['Cedars\u2013Sinai Cafeteria', 'LOS ANGELES'],
      ['UCLA Cafeteria', 'LOS ANGELES'],
      ['USC Cafeteria', 'LOS ANGELES'],
    ];
    for (const [name, city] of dropCases) {
      assert.equal(isNonRestaurantName(name, city), true, `Expected drop: ${name} (${city})`);
    }

    // National chains with Unicode en-dash and city suffix
    assert.equal(isNationalFastFoodChain('Chick\u2013fil\u2013A'), true);
    assert.equal(isNationalFastFoodChain('Chipotle Santa Monica'), true);
    assert.equal(isNationalFastFoodChain('Chipotle (Hollywood)'), true);
    assert.equal(isNationalFastFoodChain('Taqueria El Chipotle'), false);
  });

  it('captures LA border corridors (Pomona/Long Beach/La Mirada/Westlake LA) and preserves region polygon with custom --bbox', async () => {
    const poly = OVERTURE_REGION_POLYGONS.la_county!;
    const includedBorderPoints: Array<[string, number, number]> = [
      ['East Pomona Indian Hill (91767)', -117.71971, 34.06615],
      ['East Pomona E Holt Ave (91767)', -117.71896, 34.06203],
      ['East Pomona Kadota Ave (91766)', -117.71838, 34.05154],
      ['NE Long Beach Wardlow (90808)', -118.07152, 33.81792],
      ['NE Long Beach Wardlow & Norwalk (90808)', -118.0815, 33.8185],
      ['NE Long Beach Supper Thyme (90808)', -118.0681, 33.81777],
      ['NE Long Beach Brew Ha Ha (90808)', -118.07795, 33.81112],
      ['East La Mirada Beach Blvd (90638)', -117.98608, 33.89637],
      ['East La Mirada Oh Mama (90638)', -117.98615, 33.89627],
      ['Westlake Village Via Colinas LA', -118.8083, 34.16223],
      ['Westlake Village Lakeview Canyon LA', -118.81581, 34.15697],
    ];
    for (const [label, lng, lat] of includedBorderPoints) {
      assert.equal(isPointInPolygon(lat, lng, poly), true, `Expected inside LA polygon: ${label}`);
    }

    const excludedNeighborPoints: Array<[string, number, number]> = [
      ['Montclair Mills Ave (SB)', -117.71722, 34.06212],
      ['Montclair Holt Blvd (SB)', -117.71286, 34.06373],
      ['Chino Shasta St (SB)', -117.72569, 34.02838],
      ['Upland Arrow Rte (SB)', -117.70007, 34.09817],
      ['Buena Park Beach Blvd (OC)', -117.98759, 33.89526],
      ['Buena Park Jang Mo Jip (OC)', -117.98741, 33.89531],
      ['Los Alamitos Katella (OC)', -118.0726, 33.8031],
      ['Los Alamitos Cerritos Ave (OC)', -118.07364, 33.81141],
      ['Cypress Ball Rd (OC)', -118.06209, 33.81841],
      ['Anaheim (OC)', -117.9145, 33.8366],
      ['Thousand Oaks Promenade (Ventura)', -118.82269, 34.15825],
      ['Bell Canyon Rd (Ventura)', -118.685, 34.206],
      ['Avalon Catalina Island', -118.3278, 33.3408],
    ];
    for (const [label, lng, lat] of excludedNeighborPoints) {
      assert.equal(isPointInPolygon(lat, lng, poly), false, `Expected outside LA polygon: ${label}`);
    }

    // Passing BOTH region='la_county' AND a custom East sub-bbox MUST still apply LA mainland polygon
    const subBboxStore = new MenuStore(':memory:');
    try {
      const subSummary = await runOvertureSeedStage(subBboxStore, {
        region: 'la_county',
        bbox: { minLon: -118.17, minLat: 33.7, maxLon: -117.65, maxLat: 34.82 },
        includeGolden: false,
        loadPlacesFn: async () => [
          {
            id: 'ov-pomona-in',
            name: 'Pho Ha Vietnamese Restaurant',
            normalized_name: normalizeText('Pho Ha Vietnamese Restaurant'),
            lat: 34.06549,
            lng: -117.71992,
            category: 'vietnamese_restaurant',
            basic_category: 'restaurant',
            taxonomy_primary: 'vietnamese_restaurant',
            taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'vietnamese_restaurant'],
            operating_status: 'open',
            confidence: 0.98,
            address: '695 Indian Hill Blvd',
            city: 'Pomona',
            postal_code: '91767',
            region: 'CA',
            websites: ['https://phohapomona.example.com/'],
            socials: [],
            phones: [],
          },
          {
            id: 'ov-oc-bleed',
            name: 'Anaheim OC Bleed Tacos',
            normalized_name: normalizeText('Anaheim OC Bleed Tacos'),
            lat: 33.8366,
            lng: -117.9145,
            category: 'mexican_restaurant',
            basic_category: 'restaurant',
            taxonomy_primary: 'mexican_restaurant',
            taxonomy_hierarchy: ['food_and_drink', 'restaurant', 'mexican_restaurant'],
            operating_status: 'open',
            confidence: 0.98,
            address: '100 W Center St',
            city: 'Anaheim',
            postal_code: '92805',
            region: 'CA',
            websites: ['https://anaheimtacos.example.com/'],
            socials: [],
            phones: [],
          },
        ],
      });
      assert.equal(subSummary.filteredOutOfPolygon, 1);
      assert.equal(subSummary.seeded, 1);
      assert.deepEqual(
        subBboxStore.getAllRestaurants().map((r) => r.name),
        ['Pho Ha Vietnamese Restaurant'],
      );
    } finally {
      subBboxStore.close();
    }
  });

  it('prevents multi-concept and food-hall false collapse while stripping LP/LLP/PLLC/PC/Ltd legal suffixes', () => {
    assert.equal(normalizeBrandKey('Bavel LP'), 'bavel');
    assert.equal(normalizeBrandKey('Holbox LLP'), 'holbox');
    assert.equal(normalizeBrandKey('Anajak PLLC'), 'anajak');
    assert.equal(normalizeBrandKey('Kato PC'), 'kato');
    assert.equal(normalizeBrandKey('Guelaguetza Ltd'), 'guelaguetza');
    assert.equal(tokenSimilarity('The Bavel', 'Bavel LP'), 1);

    const mkPlace = (
      id: string,
      name: string,
      lat: number,
      lng: number,
      address: string,
      websites: string[] = [],
      phones: string[] = [],
    ): OvertureSeedPlace => ({
      id,
      name,
      normalized_name: normalizeText(name),
      lat,
      lng,
      category: 'restaurant',
      basic_category: 'restaurant',
      taxonomy_primary: 'restaurant',
      taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
      operating_status: 'open',
      confidence: 0.97,
      address,
      city: 'Los Angeles',
      postal_code: '90013',
      region: 'CA',
      websites,
      socials: [],
      phones,
    });

    const places: OvertureSeedPlace[] = [
      // Multi-concept pair 1: Perch + Bar Thirteen sharing perchla.com within 75m -> MUST NOT collapse
      mkPlace('ov-perch', 'Perch', 34.0489, -118.2514, '448 S Hill St', ['https://perchla.com/']),
      mkPlace('ov-bar13', 'Bar Thirteen', 34.04892, -118.25141, '448 S Hill St', ['https://perchla.com/']),
      // Multi-concept pair 2: Melisse + Citrin sharing citrinandmelisse.com -> MUST NOT collapse
      mkPlace('ov-melisse', 'Melisse Restaurant', 34.0273, -118.4922, '1104 Wilshire Blvd', ['http://citrinandmelisse.com/']),
      mkPlace('ov-citrin', 'Citrin', 34.02731, -118.49221, '1104 Wilshire Blvd', ['http://citrinandmelisse.com/']),
      // Multi-concept pair 3: Hatchet Hall + Old Man Bar sharing hatchethallla.com -> MUST NOT collapse
      mkPlace('ov-hatchet', 'Hatchet Hall', 34.0007, -118.4384, '12517 W Washington Blvd', ['http://www.hatchethallla.com/']),
      mkPlace('ov-oldman', 'Old Man Bar', 34.00071, -118.43841, '12517 W Washington Blvd', ['http://www.hatchethallla.com/']),
      // Food hall stalls sharing bare farmersmarketla.com root -> MUST NOT collapse (and root URL rejected)
      mkPlace('ov-fm-bobs', "Bob's Coffee & Doughnuts", 34.0721, -118.3604, '6333 W 3rd St', ['http://www.farmersmarketla.com/']),
      mkPlace('ov-fm-phils', "Phil's Deli & Grill", 34.07212, -118.36042, '6333 W 3rd St', ['http://www.farmersmarketla.com/']),
      // Pure name-only LP dupe: The Bavel vs Bavel LP (no URL/phone) -> MUST collapse into The Bavel
      mkPlace('ov-bavel-dba', 'The Bavel', 34.04146, -118.23294, '500 Mateo St', [], []),
      mkPlace('ov-bavel-lp', 'Bavel LP', 34.04147, -118.23295, '500 Mateo St', [], []),
      // Both-legal entities sharing phone within 75m -> MUST collapse into 1
      mkPlace('ov-both-llc', 'Mateo Dining LLC', 34.035, -118.232, '100 Mateo St', ['https://mateo.example.com/'], ['2135550199']),
      mkPlace('ov-both-lp', 'Arts District Hospitality LP', 34.03501, -118.23201, '100 Mateo St', ['https://mateo.example.com/menu'], ['(213) 555-0199']),
    ];

    const res = filterAndDedupeOverturePlaces(places, {
      polygon: OVERTURE_REGION_POLYGONS.la_county,
    });
    const names = new Set(res.accepted.map((r) => r.name));
    assert.equal(names.has('Perch'), true);
    assert.equal(names.has('Bar Thirteen'), true);
    assert.equal(names.has('Melisse Restaurant'), true);
    assert.equal(names.has('Citrin'), true);
    assert.equal(names.has('Hatchet Hall'), true);
    assert.equal(names.has('Old Man Bar'), true);
    assert.equal(names.has("Bob's Coffee & Doughnuts"), true);
    assert.equal(names.has("Phil's Deli & Grill"), true);
    assert.equal(
      res.accepted.find((r) => r.name === "Phil's Deli & Grill")?.website_url,
      null,
      'Bare farmersmarketla.com root should be rejected so Stage 2 resolves stall',
    );
    assert.equal(names.has('The Bavel'), true);
    assert.equal(names.has('Bavel LP'), false);
    assert.equal(res.dedupedCount, 2);
    assert.equal(res.accepted.length, 10);
  });
});





describe('Phase 2b — Orange County boundary clipping, hygiene filters, hostPolicy, LLC/DBA dedupe & golden merge', () => {
  it('clips NW LA County and NE Inland Empire border bleed while keeping all 34 OC cities, unincorporated OC communities, OC ZIPs, and polygon interior points', () => {
    const ocPoly = OVERTURE_REGION_POLYGONS.orange_county!;
    assert.ok(ocPoly && ocPoly.length >= 10);

    // Polygon point checks (for blank city + blank ZIP fallback)
    assert.equal(isPointInPolygon(33.68815, -117.77141, ocPoly), true, 'Irvine inside OC polygon');
    assert.equal(isPointInPolygon(33.741, -118.105, ocPoly), true, 'Seal Beach inside OC polygon');
    assert.equal(isPointInPolygon(33.535, -117.6, ocPoly), true, 'Rancho Mission Viejo inside OC polygon');
    assert.equal(isPointInPolygon(33.858, -118.065, ocPoly), false, 'Cerritos outside OC polygon');
    assert.equal(isPointInPolygon(33.902, -118.082, ocPoly), false, 'Norwalk outside OC polygon');
    assert.equal(isPointInPolygon(33.875, -117.566, ocPoly), false, 'Corona outside OC polygon');
    assert.equal(isPointInPolygon(33.93, -117.73, ocPoly), false, 'Chino Hills outside OC polygon');

    // ZIP validation checks
    assert.equal(isOrangeCountyZip('92618'), true);
    assert.equal(isOrangeCountyZip('92844'), true);
    assert.equal(isOrangeCountyZip('90621'), true);
    assert.equal(isOrangeCountyZip('90740'), true);
    assert.equal(isOrangeCountyZip('90703'), false, 'Cerritos ZIP excluded');
    assert.equal(isOrangeCountyZip('90803'), false, 'Long Beach ZIP excluded');
    assert.equal(isOrangeCountyZip('92879'), false, 'Corona ZIP excluded');
    assert.equal(isOrangeCountyZip('92860'), false, 'Norco ZIP excluded');

    // OC city normalization checks
    assert.equal(normalizeCityName('Huntingtn Bch', ''), 'HUNTINGTON BEACH');
    assert.equal(normalizeCityName('San Juan Capo', ''), 'SAN JUAN CAPISTRANO');
    assert.equal(normalizeCityName('Corona Dl Mar', ''), 'CORONA DEL MAR');
    assert.equal(normalizeCityName('Irvine, CA', ''), 'IRVINE');
    assert.equal(normalizeCityName('어바인', ''), 'IRVINE');

    // Boundary checks with ISO 3166-2 US-CA region
    for (const ocCity of [
      'ANAHEIM',
      'IRVINE',
      'WESTMINSTER',
      'SEAL BEACH',
      'SAN CLEMENTE',
      'RANCHO MISSION VIEJO',
      'LADERA RANCH',
      'FOOTHILL RANCH',
      'CORONA DEL MAR',
      'TRABUCO CANYON',
    ]) {
      assert.equal(
        matchesOvertureRegionBoundary(
          { lat: 33.7, lng: -117.85, region: 'US-CA' },
          ocCity,
          '92618',
          'orange_county',
        ),
        true,
        `Expected OC city kept: ${ocCity}`,
      );
    }

    for (const nonOcCity of [
      'CERRITOS',
      'ARTESIA',
      'LONG BEACH',
      'LAKEWOOD',
      'NORWALK',
      'LA MIRADA',
      'WHITTIER',
      'SANTA FE SPRINGS',
      'HAWAIIAN GARDENS',
      'CORONA',
      'NORCO',
      'CHINO HILLS',
      'CAMP PENDLETON',
    ]) {
      assert.equal(
        matchesOvertureRegionBoundary(
          { lat: 33.86, lng: -118.06, region: 'US-CA' },
          nonOcCity,
          '',
          'orange_county',
        ),
        false,
        `Expected border bleed excluded: ${nonOcCity}`,
      );
    }

    // Blank city falls back to OC ZIP, then OC polygon
    assert.equal(
      matchesOvertureRegionBoundary({ lat: 33.68, lng: -117.82, region: 'US-CA' }, '', '92618', 'orange_county'),
      true,
    );
    assert.equal(
      matchesOvertureRegionBoundary({ lat: 33.875, lng: -117.566, region: 'US-CA' }, '', '92879', 'orange_county'),
      false,
    );
    assert.equal(
      matchesOvertureRegionBoundary({ lat: 33.68, lng: -117.82, region: 'US-CA' }, '', '', 'orange_county'),
      true,
    );
    assert.equal(
      matchesOvertureRegionBoundary({ lat: 33.875, lng: -117.566, region: 'US-CA' }, '', '', 'orange_county'),
      false,
    );
  });

  it('preserves OC landmarks & coastal seafood while filtering OC theme-park, SNA, venue, campus, hospital, corporate & supermarket noise', () => {
    for (const keep of [
      'El Adobe de Capistrano',
      'Pho 76',
      'Half Shell Oyster Bar',
      'Stadium Brewing Co.',
      'Stadium Tavern',
      'Mariscos Mar y Arena',
      'Sol y Arena',
      'Big Apple Bagels',
      'Old School Pizza',
      'Taco Temple',
      'Bear Flag Fish Co.',
      "Jon's Fish Market",
      'El Pescador Fish Market',
      "Mrs. Knott's Chicken Dinner Restaurant",
      'Din Tai Fung Downtown Disney',
      "Von's Chicken",
      'Mercado Gonzalez Northgate Market',
      'Chapman Crafted Beer',
      'Brewery X',
      'Lido Marina Bistro',
      'St. Honore Bakery',
      'Garden Grove Pho',
      'Fountain Valley Kitchen',
      'Rancho Santa Margarita Grill',
    ]) {
      assert.equal(isNonRestaurantName(keep), false, `False positive on ${keep}`);
    }

    for (const drop of [
      'Disneyland Churro Cart',
      'Bengal Barbecue - Adventureland',
      "Knott's Berry Farm Ghost Town Grill",
      "Knott's Soak City",
      "Ruby's Diner - John Wayne Airport",
      'Bambuza Vietnam Kitchen - SNA',
      "Javi's Terminal B",
      'Honda Center',
      'Angel Stadium Concessions',
      'Levy Restaurants Honda Center',
      'The Anteatery',
      'Brandywine Commons',
      'CSUF Gastronome',
      'Randall Dining Commons',
      'Chapman University Dining',
      'Hoag Cafe',
      'CHOC Cafe',
      'Kaiser Irvine Cafe',
      'MemorialCare Saddleback',
      'Blizzard Entertainment Cafe',
      'Broadcom Cafe',
      'Edwards Lifesciences Cafe',
      'Regal Edwards Irvine Spectrum',
      'Snowfox Sushi',
      'Ralphs #123',
      'Vons #2345',
      'Wholesale Fish Market',
    ]) {
      assert.equal(isNonRestaurantName(drop), true, `Noise leaked: ${drop}`);
    }
  });

  it('rejects OC mall/airport/hospital/legacy/defunct directory domains and bare POS apex roots while keeping subdomain ordering stores', () => {
    for (const bad of [
      'https://www.southcoastplaza.com/directory/din-tai-fung/',
      'https://www.irvinespectrumcenter.com/dining/javiers',
      'https://www.fashionisland.com/dining/red-o',
      'https://www.shopirvinecompany.com/centers/orange-county/woodbury-town-center',
      'https://www.gopacificcity.com/',
      'https://www.ocair.com/travelers/dining-shopping/',
      'https://www.yp.com/irvine-ca/mip/example',
      'https://resy.com/cities/oc/example',
      'https://www.popmenu.com/',
      'https://www.menufy.com/',
      'https://caffe-montage.business.site/',
      'https://manmi-bakery.cafes-usa.com/',
      'https://peach-dao-vien.edan.io/',
      'https://disneyland.disney.go.com/dining/downtown-disney-district/naples-ristorante/',
      'https://disneyland.disney.go.com/en-ca/dining/downtown-disney-district/seoul-sister',
    ]) {
      assert.equal(isRejectedDomain(bad), true, `Expected reject: ${bad}`);
    }
    assert.equal(classifyHostSourceType('https://phoking.square.site/'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://order.snackpass.co/sunright-irvine'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://www.hungrypanda.co/store/123'), 'third_party_marketplace');
  });

  it('drops ticketed Disneyland/Knott\'s/SNA POIs, collapses OC LLC/DBA dupes via ordering URL/host/phone, and merges OC golden spots', async () => {
    const ocPlaces: OvertureSeedPlace[] = [
      // 1. Ticketed Disneyland Park POI (ordinary name, /dining/disneyland/ URL) -> filtered
      {
        id: 'oc-blue-bayou',
        name: 'Blue Bayou Restaurant',
        normalized_name: normalizeText('Blue Bayou Restaurant'),
        lat: 33.8112,
        lng: -117.9219,
        category: 'cajun_creole_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'cajun_creole_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.98,
        address: '1313 Disneyland Dr',
        city: 'Anaheim',
        postal_code: '92802',
        region: 'US-CA',
        websites: ['https://disneyland.disney.go.com/dining/disneyland/blue-bayou-restaurant/'],
        socials: [],
        phones: [],
      },
      // 2. Downtown Disney POI (/dining/downtown-disney-district/ URL) -> kept with website_url=null (pending Stage 2)
      {
        id: 'oc-naples',
        name: 'Naples Ristorante e Bar',
        normalized_name: normalizeText('Naples Ristorante e Bar'),
        lat: 33.8091,
        lng: -117.9228,
        category: 'italian_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'italian_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.97,
        address: '1550 Disneyland Dr',
        city: 'Anaheim',
        postal_code: '92802',
        region: 'US-CA',
        websites: ['https://disneyland.disney.go.com/dining/downtown-disney-district/naples-ristorante/'],
        socials: [],
        phones: ['7147766200'],
      },
      // 3. Knott's in-park stand -> dropped; Mrs. Knott's outside gate -> kept
      {
        id: 'oc-knotts-stand',
        name: 'Boardwalk BBQ',
        normalized_name: normalizeText('Boardwalk BBQ'),
        lat: 33.8442,
        lng: -118.0005,
        category: 'barbecue_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'barbecue_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.95,
        address: '8039 Beach Blvd',
        city: 'Buena Park',
        postal_code: '90620',
        region: 'US-CA',
        websites: ['https://www.knotts.com/dining/boardwalk-dining'],
        socials: [],
        phones: [],
      },
      {
        id: 'oc-mrs-knotts',
        name: "Mrs. Knott's Chicken Dinner Restaurant",
        normalized_name: normalizeText("Mrs. Knott's Chicken Dinner Restaurant"),
        lat: 33.8449,
        lng: -118.0002,
        category: 'american_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'american_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.99,
        address: '8039 Beach Blvd',
        city: 'Buena Park',
        postal_code: '90620',
        region: 'US-CA',
        websites: ['https://www.knotts.com/dining/mrs-knotts-chicken-dinner-restaurant'],
        socials: [],
        phones: ['7142205080'],
      },
      // 4. SNA post-security terminal concession -> dropped
      {
        id: 'oc-sna-vino',
        name: 'Vino Volo',
        normalized_name: normalizeText('Vino Volo'),
        lat: 33.6757,
        lng: -117.8682,
        category: 'wine_bar',
        basic_category: 'bar',
        taxonomy_primary: 'wine_bar',
        taxonomy_hierarchy: ['food_and_drink', 'bar'],
        operating_status: 'open',
        confidence: 0.96,
        address: '18601 Airport Way',
        city: 'Santa Ana',
        postal_code: '92707',
        region: 'US-CA',
        websites: ['https://vinovolo.com'],
        socials: [],
        phones: [],
      },
      // 5. Border bleed (Cerritos + Corona) -> dropped by orange_county region guard
      {
        id: 'la-cerritos-spot',
        name: 'Cerritos Noodle House',
        normalized_name: normalizeText('Cerritos Noodle House'),
        lat: 33.858,
        lng: -118.065,
        category: 'noodle_house',
        basic_category: 'restaurant',
        taxonomy_primary: 'noodle_house',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.98,
        address: '11400 South St',
        city: 'Cerritos',
        postal_code: '90703',
        region: 'US-CA',
        websites: ['https://cerritosnoodle.example.com'],
        socials: [],
        phones: [],
      },
      {
        id: 'ie-corona-spot',
        name: 'Corona Grill',
        normalized_name: normalizeText('Corona Grill'),
        lat: 33.875,
        lng: -117.566,
        category: 'restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'american_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.98,
        address: '500 N Main St',
        city: 'Corona',
        postal_code: '92879',
        region: 'US-CA',
        websites: ['https://coronagrill.example.com'],
        socials: [],
        phones: [],
      },
      // 6. LLC/DBA dedupe: Toast ordering URL match + Holdings LP suffix
      {
        id: 'oc-brodard-dba',
        name: 'Brodard Restaurant',
        normalized_name: normalizeText('Brodard Restaurant'),
        lat: 33.7155,
        lng: -117.954,
        category: 'vietnamese_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'vietnamese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.98,
        address: '16105 Brookhurst St',
        city: 'Fountain Valley',
        postal_code: '92708',
        region: 'US-CA',
        websites: ['https://order.toasttab.com/online/brodard-fv'],
        socials: [],
        phones: ['7144180888'],
      },
      {
        id: 'oc-brodard-lp',
        name: 'Brodard Holdings LP',
        normalized_name: normalizeText('Brodard Holdings LP'),
        lat: 33.71555,
        lng: -117.95405,
        category: 'vietnamese_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'vietnamese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.99,
        address: '16105 Brookhurst St',
        city: 'Fountain Valley',
        postal_code: '92708',
        region: 'US-CA',
        websites: ['https://order.toasttab.com/online/brodard-fv'],
        socials: [],
        phones: [],
      },
      // 7. LLC/DBA dedupe: same official host (/menu vs /) + same 10-digit phone + Golden merge target (Phở 79)
      {
        id: 'oc-pho79-dba',
        name: 'Phở 79',
        normalized_name: normalizeText('Phở 79'),
        lat: 33.75242,
        lng: -117.95576,
        category: 'vietnamese_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'vietnamese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.99,
        address: '9941 Hazard Ave',
        city: 'Garden Grove',
        postal_code: '92844',
        region: 'US-CA',
        websites: ['https://www.pho79.com/menu'],
        socials: [],
        phones: ['(714) 531-2490'],
      },
      {
        id: 'oc-pho79-llc-host',
        name: 'Hazard Noodle LLC',
        normalized_name: normalizeText('Hazard Noodle LLC'),
        lat: 33.75244,
        lng: -117.95578,
        category: 'vietnamese_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'vietnamese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.99,
        address: '9941 Hazard Ave',
        city: 'Garden Grove',
        postal_code: '92844',
        region: 'US-CA',
        websites: ['https://pho79.com/'],
        socials: [],
        phones: [],
      },
      {
        id: 'oc-pho79-llc-phone',
        name: 'Saigon Kitchen Ventures',
        normalized_name: normalizeText('Saigon Kitchen Ventures'),
        lat: 33.75243,
        lng: -117.95577,
        category: 'vietnamese_restaurant',
        basic_category: 'restaurant',
        taxonomy_primary: 'vietnamese_restaurant',
        taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
        operating_status: 'open',
        confidence: 0.95,
        address: '9941 Hazard Ave',
        city: 'Garden Grove',
        postal_code: '92844',
        region: 'US-CA',
        websites: [],
        socials: [],
        phones: ['+17145312490'],
      },
    ];

    const res = filterAndDedupeOverturePlaces(ocPlaces, {
      region: 'orange_county',
      minConfidence: 0.75,
    });
    assert.equal(res.filteredGeoOrFilter, 2, 'Cerritos + Corona dropped by OC boundary');
    assert.equal(res.filteredNonRestaurantName, 3, 'Blue Bayou + Boardwalk BBQ + SNA Vino Volo dropped');
    assert.equal(res.dedupedCount, 3, 'All 3 LLC/LP/Ventures dupes collapsed into DBAs');
    assert.deepEqual(
      res.accepted.map((r) => r.name).sort(),
      [
        'Brodard Restaurant',
        "Mrs. Knott's Chicken Dinner Restaurant",
        'Naples Ristorante e Bar',
        'Phở 79',
      ],
    );
    const naples = res.accepted.find((r) => r.overture_id === 'oc-naples')!;
    assert.equal(naples.website_url, null, 'Downtown Disney resort blurb rejected so Stage 2 resolves brand site');

    const store = new MenuStore(':memory:');
    try {
      const summary = await runOvertureSeedStage(store, {
        region: 'orange_county',
        includeGolden: true,
        loadPlacesFn: async () => ocPlaces,
      });
      assert.equal(summary.region, 'orange_county');
      assert.equal(summary.seeded, 4);
      assert.equal(summary.goldenUpserted, 18);
      const allGolden = store.getAllRestaurants().filter((r) => r.is_golden === 1);
      assert.equal(allGolden.length, 18);
      const pho79Rows = store.getAllRestaurants().filter((r) => r.name === 'Phở 79');
      assert.equal(pho79Rows.length, 1, 'Phở 79 merged in-place without duplicating golden_seed row');
      assert.equal(pho79Rows[0].is_golden, 1);
      assert.equal(pho79Rows[0].website_url, 'https://www.pho79.com/menu');
    } finally {
      store.close();
    }
  });

  it('Iteration 2 regressions: Buena Park north polygon, non-OC ZIP rejection, SCC/OC filters, curly-apostrophe QSR, ticketed venues, food-hall non-collapse, LLC/DBA variants, and Nick\'s golden best-match', async () => {
    const ocPoly = OVERTURE_REGION_POLYGONS.orange_county!;

    // 1. Buena Park North (Beach Blvd @ 33.895, -117.987) inside polygon; Norwalk still outside
    assert.equal(isPointInPolygon(33.895, -117.987, ocPoly), true, 'Buena Park North Beach Blvd inside OC polygon');
    assert.equal(isPointInPolygon(33.902, -118.082, ocPoly), false, 'Norwalk still outside OC polygon');

    // 2. Non-OC / LA / foreign 5-digit ZIPs rejected even if normalizedCity is a valid OC city
    for (const [city, zip] of [
      ['COSTA MESA', '90015'],
      ['MISSION VIEJO', '90005'],
      ['LOS ALAMITOS', '90716'],
      ['IRVINE', '12256'],
      ['ORANGE', '79180'],
      ['CERRITOS', '90703'],
    ]) {
      assert.equal(
        matchesOvertureRegionBoundary({ lat: 33.68, lng: -117.82, region: 'US-CA' }, city, zip, 'orange_county'),
        false,
        `Expected non-OC ZIP ${zip} rejected even with city=${city}`,
      );
    }

    // 3. OC rescues & SCC corporate-campus regression checks + Edwards/Vons + curly-apostrophe QSR
    for (const keep of [
      'Stadium Brew Co.',
      'Stadium Pepz Pizza & Eatery',
      'Stadium Brewing Co.',
      'Stadium Tavern',
      'Phở 76',
      'Pho\u031B\u0309 76', // NFD diacritic form
      'Big Apple Bagels',
      'El Adobe de Capistrano',
      "Von's Chicken",
      'Vons Chicken',
      'Mercado Gonzalez',
      'Congregation Ale House Santa Ana Chapter',
      'Coffee Dose Clubhouse',
      'Clubhouse Grille and Spirits',
      'BallPark Pizza SC',
      'BallPark Pizza Team',
      'Grasslands Meat Market | BBQ & Churrasco',
    ]) {
      assert.equal(isNonRestaurantName(keep), false, `Expected keep: ${keep}`);
    }

    for (const drop of [
      'Caffe Macs - Apple Park',
      'Apple Inc - Caffe Macs',
      'Cafe at Apple Park',
      'Cafe at Meta Campus',
      'Cafe at Cisco Campus',
      'Cafe at Adobe Tower',
      'Shell - San Jose',
      'Vons Sushi',
      'Edwards 21 Cinemas',
      'Clubhouse 3',
      'Al-Karmel Meat Market',
    ]) {
      assert.equal(isNonRestaurantName(drop), true, `Expected drop: ${drop}`);
    }

    // Curly apostrophe (U+2019) QSR chain matching
    assert.equal(isNationalFastFoodChain('Carl\u2019s Jr.'), true, 'Curly apostrophe Carl’s Jr. dropped');
    assert.equal(isNationalFastFoodChain('Wendy\u2019s'), true, 'Curly apostrophe Wendy’s dropped');
    assert.equal(isNationalFastFoodChain('McDonald\u2019s'), true, 'Curly apostrophe McDonald’s dropped');

    // 4. HostPolicy: food-hall directories, Disney/stadium/reservation/grocery/spam domains & bare order.toasttab.com/
    for (const bad of [
      'https://www.anaheimpackingdistrict.com/',
      'https://www.rodeopublicmarket.com/',
      'https://thetrademarketplace.com/',
      'https://www.4thstreetmarket.com/',
      'https://www.steelcraftlb.com/',
      'https://www.disneyland.com/',
      'https://disneyparks.disney.go.com/blog/2012/05/club-1901/',
      'https://thewaltdisneycompany.com/',
      'https://www.disneylandclub33.com/Le',
      'https://www.21royaldisneyland.com/',
      'https://www.angelsbaseball.com/',
      'https://www.exploretock.com/example',
      'https://www.wholefoodsmarket.com/stores/irvine',
      'http://mjs-pinoy-fiesta.cafes-guide.com/',
      'https://example.cafe-inspector.com/',
      'https://www.usdirectory.com/listing/123',
      'https://www.bizyellow.com/listing/123',
      'https://www.magicyellow.com/listing/123',
      'https://order.toasttab.com/',
      'https://online.toasttab.com/',
    ]) {
      assert.equal(isRejectedDomain(bad), true, `Expected rejected host/URL: ${bad}`);
      assert.equal(classifyHostSourceType(bad), 'unknown', `Expected unknown sourceType: ${bad}`);
    }
    assert.equal(classifyHostSourceType('https://order.toasttab.com/online/brodard-fv'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://phoking.square.site/'), 'first_party_ordering');

    // 5. Ticketed Disneyland 1313 (null URL, disneyland.com, schemeless URL), Angel Stadium, Honda Center vs Downtown Disney & Resort Hotel
    const makePlace = (overrides: Partial<OvertureSeedPlace> & { id: string; name: string }): OvertureSeedPlace => ({
      normalized_name: normalizeText(overrides.name),
      lat: 33.8112,
      lng: -117.9219,
      category: 'restaurant',
      basic_category: 'restaurant',
      taxonomy_primary: 'restaurant',
      taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
      operating_status: 'open',
      confidence: 0.98,
      address: '100 Main St',
      city: 'Anaheim',
      postal_code: '92802',
      region: 'US-CA',
      websites: [],
      socials: [],
      phones: [],
      ...overrides,
    });

    const venueAndFoodHallPlaces: OvertureSeedPlace[] = [
      // Ticketed Disneyland null-URL @ 1313 S Harbor Blvd -> DROP
      makePlace({ id: 'dl-null', name: 'Blue Bayou Restaurant', address: '1313 S Harbor Blvd', websites: [] }),
      // Ticketed DCA @ disneyland.com -> DROP
      makePlace({ id: 'dl-dca', name: 'Cozy Cone Motel', address: 'Disney California Adventure Park, 1313 Disneyland Drive, Rte 66', websites: ['http://www.disneyland.com/'] }),
      // Ticketed Disneyland schemeless URL -> DROP
      makePlace({ id: 'dl-schemeless', name: 'Cafe Orleans', address: 'New Orleans Square', websites: ['disneyland.disney.go.com/dining/disneyland/cafe-orleans/'] }),
      // Ticketed Angel Stadium @ 2000 E Gene Autry Way -> DROP
      makePlace({ id: 'as-1', name: 'Saint Archer Brewing Co.', address: '2000 E Gene Autry Way', websites: ['http://www.saintarcherbrewery.com/'] }),
      makePlace({ id: 'as-2', name: 'Budweiser Patio', address: '2000 E Gene Autry Way', websites: ['http://www.angelsbaseball.com/'] }),
      // Ticketed Honda Center @ 2695 E Katella Ave -> DROP
      makePlace({ id: 'hc-1', name: 'Burger Bistro', address: '2695 E Katella Ave', websites: [] }),
      // Free Downtown Disney @ 1580 S Disneyland Dr -> KEEP
      makePlace({ id: 'dtd-paseo', name: 'Paseo', address: '1580 S Disneyland Dr', lat: 33.8095, lng: -117.9235, websites: ['https://www.paseoanaheim.com/'] }),
      // Free Downtown Disney Napolini mis-addressed at 1313 S Harbor Blvd -> KEEP
      makePlace({ id: 'dtd-napolini', name: 'Napolini Pizzeria', address: '1313 S Harbor Blvd', lat: 33.8092, lng: -117.9231, websites: ['https://www.naplesristorante.com/'] }),
      // Disneyland Hotel dining (/dining/disneyland-hotel/) -> KEEP (not ticketed in-park)
      makePlace({ id: 'dlh-goofy', name: "Goofy's Kitchen", address: '1150 Magic Way', lat: 33.8098, lng: -117.9275, websites: ['https://disneyland.disney.go.com/dining/disneyland-hotel/goofys-kitchen/'] }),
      // Rodeo 39 Food Hall stalls sharing rodeopublicmarket.com -> BOTH KEPT (no false collapse)
      makePlace({ id: 'r39-hall', name: 'Rodeo 39 Public Market', address: '12885 Beach Blvd', city: 'Stanton', postal_code: '90680', lat: 33.7764, lng: -117.9935, websites: ['http://www.rodeopublicmarket.com/'], phones: ['8007332767'] }),
      makePlace({ id: 'r39-fika', name: 'Fika Fika Creamery', address: '12885 Beach Blvd', city: 'Stanton', postal_code: '90680', lat: 33.77642, lng: -117.99352, websites: ['https://www.rodeopublicmarket.com/'], phones: ['7143797744'] }),
      // TRADE Food Hall stalls sharing thetrademarketplace.com & hall phone -> BOTH KEPT
      makePlace({ id: 'tr-london', name: 'London Chippy', address: '2222 Michelson Dr Ste 212', city: 'Irvine', postal_code: '92612', lat: 33.6766, lng: -117.8551, websites: ['https://thetrademarketplace.com/'], phones: ['9495365652'] }),
      makePlace({ id: 'tr-hub', name: 'Center Hub At Trade', address: '2222 Michelson Dr Ste 220', city: 'Irvine', postal_code: '92612', lat: 33.67662, lng: -117.85512, websites: ['https://thetrademarketplace.com/'], phones: ['9495365652'] }),
      // Query-string-differentiated first_party_ordering stalls -> BOTH KEPT
      makePlace({ id: 'fh-q1', name: "Georgia's Restaurant", address: '440 S Anaheim Blvd', lat: 33.83167, lng: -117.91187, websites: ['https://ordering.chownow.com/order?restaurant_id=101'] }),
      makePlace({ id: 'fh-q2', name: 'Popbar Anaheim', address: '440 S Anaheim Blvd', lat: 33.83168, lng: -117.91188, websites: ['https://ordering.chownow.com/order?restaurant_id=202'] }),
      // Distinct official_site hosts sharing a hall phone even when one is LLC -> BOTH KEPT
      makePlace({ id: 'fh-p1', name: 'Stall Alpha', address: '440 S Anaheim Blvd', lat: 33.8317, lng: -117.9119, websites: ['https://stallalpha.com/'], phones: ['7145337225'] }),
      makePlace({ id: 'fh-p2', name: 'Mini Monster LLC', address: '440 S Anaheim Blvd', lat: 33.83171, lng: -117.91191, websites: ['https://minimonster.net/'], phones: ['7145337225'] }),
      // Multi-tenant host with distinct non-generic subpaths -> BOTH KEPT
      makePlace({ id: 'fh-s1', name: 'Adya', address: '440 S Anaheim Blvd', lat: 33.83172, lng: -117.91192, websites: ['https://customhall.example.com/merchants/adya'] }),
      makePlace({ id: 'fh-s2', name: 'The Kroft LLC', address: '440 S Anaheim Blvd', lat: 33.83173, lng: -117.91193, websites: ['https://customhall.example.com/merchants/the-kroft'] }),
      // LLC/DBA variants: Corporation Dba, Inc. D.B.A., LLC. -> clean DBA wins and legal dupes collapse
      makePlace({ id: 'dba-corp', name: 'Worldwide Sales Management Corporation Dba Linegear Tacos', address: '23121 Antonio Pkwy', city: 'Rancho Santa Margarita', postal_code: '92688', lat: 33.635, lng: -117.606, confidence: 0.99, phones: ['9495550101'] }),
      makePlace({ id: 'dba-clean', name: 'Linegear Tacos', address: '23121 Antonio Pkwy', city: 'Rancho Santa Margarita', postal_code: '92688', lat: 33.63501, lng: -117.60601, confidence: 0.95, phones: ['9495550101'] }),
      makePlace({ id: 'dba-inc', name: 'Alpha Inc. D.B.A. Real Tacos', address: '500 Main St', city: 'Orange', postal_code: '92868', lat: 33.788, lng: -117.853, confidence: 0.99, phones: ['7145550202'] }),
      makePlace({ id: 'dba-llcdot', name: 'Beta LLC.', address: '500 Main St', city: 'Orange', postal_code: '92868', lat: 33.78801, lng: -117.85301, confidence: 0.98, phones: ['7145550202'] }),
      makePlace({ id: 'dba-real', name: 'Real Tacos Orange', address: '500 Main St', city: 'Orange', postal_code: '92868', lat: 33.78802, lng: -117.85302, confidence: 0.95, phones: ['7145550202'] }),
    ];

    const filtered = filterAndDedupeOverturePlaces(venueAndFoodHallPlaces, {
      region: 'orange_county',
      minConfidence: 0.75,
    });
    assert.equal(filtered.filteredNonRestaurantName, 6, 'All 6 ticketed Disneyland/DCA/Angel Stadium/Honda Center rows dropped');
    assert.equal(filtered.dedupedCount, 3, 'Only the 3 genuine Corporation Dba / Inc. D.B.A. / LLC. legal dupes collapsed');
    const keptNames = new Set(filtered.accepted.map((r) => r.name));
    assert.equal(keptNames.has('Paseo'), true);
    assert.equal(keptNames.has('Napolini Pizzeria'), true);
    assert.equal(keptNames.has("Goofy's Kitchen"), true);
    assert.equal(keptNames.has('Rodeo 39 Public Market'), true);
    assert.equal(keptNames.has('Fika Fika Creamery'), true);
    assert.equal(keptNames.has('London Chippy'), true);
    assert.equal(keptNames.has('Center Hub At Trade'), true);
    assert.equal(keptNames.has("Georgia's Restaurant"), true);
    assert.equal(keptNames.has('Popbar Anaheim'), true);
    assert.equal(keptNames.has('Stall Alpha'), true);
    assert.equal(keptNames.has('Mini Monster LLC'), true);
    assert.equal(keptNames.has('Adya'), true);
    assert.equal(keptNames.has('The Kroft LLC'), true);
    assert.equal(keptNames.has('Linegear Tacos'), true, 'Clean DBA beats Corporation Dba');
    assert.equal(keptNames.has('Real Tacos Orange'), true, 'Clean DBA beats Inc. D.B.A. and LLC.');

    // 6. Golden merge best-match selection: Nick's Laguna Beach (0.2m, sim=1.0) MUST beat South of Nick's (101.8m, sim=0.75) even when South of Nick's appears first
    const nicksPlaces: OvertureSeedPlace[] = [
      makePlace({
        id: 'south-of-nicks',
        name: "South of Nick's Laguna Beach",
        address: '540 S Coast Hwy',
        city: 'Laguna Beach',
        postal_code: '92651',
        lat: 33.54064,
        lng: -117.78172,
        websites: ['https://www.nicksrestaurants.com/south-of-nicks-laguna-beach/'],
      }),
      makePlace({
        id: 'exact-nicks',
        name: "Nick's Laguna Beach",
        address: '440 S Coast Hwy',
        city: 'Laguna Beach',
        postal_code: '92651',
        lat: 33.5413,
        lng: -117.78248,
        websites: ['https://www.nicksrestaurants.com/nicks-laguna-beach/'],
      }),
    ];
    const store = new MenuStore(':memory:');
    try {
      await runOvertureSeedStage(store, {
        region: 'orange_county',
        includeGolden: true,
        loadPlacesFn: async () => nicksPlaces,
      });
      const all = store.getAllRestaurants();
      const exactNicks = all.find((r) => r.external_id === 'overture:exact-nicks');
      const southNicks = all.find((r) => r.external_id === 'overture:south-of-nicks');
      assert.ok(exactNicks);
      assert.ok(southNicks);
      assert.equal(exactNicks.is_golden, 1, "Exact Nick's Laguna Beach must win is_golden = 1");
      assert.equal(southNicks.is_golden, 0, "South of Nick's Laguna Beach must stay is_golden = 0");
    } finally {
      store.close();
    }
  });
});





describe('Track 4 — NYC 5-Borough Phase A (presets, 3-layer boundary, filters, hostPolicy, food-hall/LLC dedupe, golden & non-CA state)', () => {
  const makeNycPlace = (
    overrides: Partial<OvertureSeedPlace> & { id: string; name: string },
  ): OvertureSeedPlace => ({
    normalized_name: normalizeText(overrides.name),
    lat: 40.72227,
    lng: -73.98741,
    category: 'restaurant',
    basic_category: 'restaurant',
    taxonomy_primary: 'restaurant',
    taxonomy_hierarchy: ['food_and_drink', 'restaurant'],
    operating_status: 'open',
    confidence: 0.96,
    address: '205 E Houston St',
    city: 'New York',
    postal_code: '10002',
    region: 'US-NY',
    websites: [],
    socials: [],
    phones: [],
    ...overrides,
  });

  it('validates NYC 5-borough & borough sub-presets, ZIP allowlist, polygon guard, and 3-layer NY/NJ/Nassau/Westchester border rejection', () => {
    for (const key of [
      'nyc',
      'nyc_manhattan',
      'nyc_brooklyn',
      'nyc_queens',
      'nyc_bronx',
      'nyc_staten_island',
    ] as const) {
      const box = OVERTURE_REGION_PRESETS[key];
      assert.ok(box.minLon < box.maxLon, `${key} minLon < maxLon`);
      assert.ok(box.minLat < box.maxLat, `${key} minLat < maxLat`);
      assert.equal(OVERTURE_REGION_STATES[key], 'NY');
    }

    // Disjoint 5-borough ZIPs accepted
    assert.equal(isNycFiveBoroughZip('10002', 'manhattan'), true);
    assert.equal(isNycFiveBoroughZip('11211', 'brooklyn'), true);
    assert.equal(isNycFiveBoroughZip('11354', 'queens'), true);
    assert.equal(isNycFiveBoroughZip('11105', 'queens'), true);
    assert.equal(isNycFiveBoroughZip('11004', 'queens'), true);
    assert.equal(isNycFiveBoroughZip('11005', 'queens'), true);
    assert.equal(isNycFiveBoroughZip('10458', 'bronx'), true);
    assert.equal(isNycFiveBoroughZip('10302', 'staten_island'), true);

    // NJ, Westchester, and Nassau ZIPs strictly excluded
    assert.equal(isNycFiveBoroughZip('07302'), false); // Jersey City, NJ
    assert.equal(isNycFiveBoroughZip('07030'), false); // Hoboken, NJ
    assert.equal(isNycFiveBoroughZip('07024'), false); // Fort Lee, NJ
    assert.equal(isNycFiveBoroughZip('10704'), false); // Yonkers, NY
    assert.equal(isNycFiveBoroughZip('10550'), false); // Mount Vernon, NY
    assert.equal(isNycFiveBoroughZip('10801'), false); // New Rochelle, NY
    assert.equal(isNycFiveBoroughZip('11021'), false); // Great Neck, NY
    assert.equal(isNycFiveBoroughZip('11003'), false); // Elmont, NY
    assert.equal(isNycFiveBoroughZip('11580'), false); // Valley Stream, NY

    // nyc_manhattan bbox includes Governors Island (40.6895, -74.0168)
    assert.ok(OVERTURE_REGION_PRESETS.nyc_manhattan.minLat <= 40.686);

    // Missing-ZIP polygon guard rejects NJ/Westchester/Nassau while keeping 5 boroughs & waterfront/edge spots
    assert.equal(isPointInNycFiveBoroughs(40.718, -74.043), false); // Jersey City
    assert.equal(isPointInNycFiveBoroughs(40.744, -74.032), false); // Hoboken
    assert.equal(isPointInNycFiveBoroughs(40.851, -73.970), false); // Fort Lee
    assert.equal(isPointInNycFiveBoroughs(40.920, -73.899), false); // Yonkers
    assert.equal(isPointInNycFiveBoroughs(40.916, -73.872), false); // Yonkers border
    assert.equal(isPointInNycFiveBoroughs(40.913, -73.837), false); // Mount Vernon
    assert.equal(isPointInNycFiveBoroughs(40.909, -73.849), false); // Mount Vernon South
    assert.equal(isPointInNycFiveBoroughs(40.801, -73.728), false); // Great Neck
    assert.equal(isPointInNycFiveBoroughs(40.701, -73.712), false); // Elmont
    assert.equal(isPointInNycFiveBoroughs(40.712, -73.726), false); // Elmont / UBS Arena (Nassau)
    assert.equal(isPointInNycFiveBoroughs(40.622, -73.749), false); // Inwood, Nassau County
    assert.equal(isPointInNycFiveBoroughs(40.6215, -73.7485), false); // Inwood, Nassau County
    assert.equal(isPointInNycFiveBoroughs(40.72227, -73.98741), true); // Manhattan LES
    assert.equal(isPointInNycFiveBoroughs(40.6895, -74.0168, 'manhattan'), true); // Governors Island
    assert.equal(isPointInNycFiveBoroughs(40.70984, -73.96257), true); // Brooklyn Williamsburg
    assert.equal(isPointInNycFiveBoroughs(40.6734, -74.0180, 'brooklyn'), true); // Red Hook Point
    assert.equal(isPointInNycFiveBoroughs(40.75957, -73.83246), true); // Queens Flushing
    assert.equal(isPointInNycFiveBoroughs(40.7453, -73.9584, 'queens'), true); // LIC Gantry Plaza
    assert.equal(isPointInNycFiveBoroughs(40.85473, -73.88841), true); // Bronx Arthur Ave
    assert.equal(isPointInNycFiveBoroughs(40.9060, -73.8505, 'bronx'), true); // Wakefield, Bronx
    assert.equal(isPointInNycFiveBoroughs(40.9035, -73.8505, 'bronx'), true); // Wakefield 241st St
    assert.equal(isPointInNycFiveBoroughs(40.63027, -74.14032), true); // Staten Island

    // ISO 3166-2 'US-NY' & legacy 'NY' accepted; 'US-NJ'/'NJ' rejected
    assert.equal(
      passesNycThreeLayerBoundary({ region: 'US-NY', lat: 40.75957, lng: -73.83246 }, '11354'),
      true,
    );
    assert.equal(
      passesNycThreeLayerBoundary({ region: 'NY', lat: 40.72227, lng: -73.98741 }, '10002'),
      true,
    );
    assert.equal(
      passesNycThreeLayerBoundary({ region: 'US-NJ', lat: 40.718, lng: -74.043 }, '07302'),
      false,
    );
    assert.equal(
      passesNycThreeLayerBoundary({ region: 'US-NY', lat: 40.801, lng: -73.728 }, '11021'),
      false,
    );

    const mixedBorderPlaces: OvertureSeedPlace[] = [
      makeNycPlace({ id: 'nj-jc', name: 'Razza Pizza Artigianale', city: 'Jersey City', postal_code: '07302', region: 'US-NJ', lat: 40.718, lng: -74.043 }),
      makeNycPlace({ id: 'nj-hoboken', name: 'Fiore Deli', city: 'Hoboken', postal_code: '07030', region: 'NJ', lat: 40.744, lng: -74.032 }),
      makeNycPlace({ id: 'westchester-yonkers', name: 'Yonkers Diner', city: 'Yonkers', postal_code: '10704', region: 'US-NY', lat: 40.916, lng: -73.872 }),
      makeNycPlace({ id: 'nassau-greatneck', name: 'Great Neck Bistro', city: 'Great Neck', postal_code: '11021', region: 'US-NY', lat: 40.793, lng: -73.727 }),
      makeNycPlace({ id: 'nj-no-zip', name: 'Hoboken Missing Zip', city: 'Hoboken', postal_code: '', region: '', lat: 40.744, lng: -74.032 }),
      makeNycPlace({ id: 'ny-flushing', name: 'Alley 41', city: 'Flushing', postal_code: '11355', region: 'US-NY', lat: 40.75903, lng: -73.82798 }),
      makeNycPlace({ id: 'ny-astoria', name: 'Taverna Kyclades Astoria', city: 'Astoria', postal_code: '11105', region: 'US-NY', lat: 40.77439, lng: -73.90793 }),
      makeNycPlace({ id: 'ny-bk', name: 'Peter Luger Steak House', city: 'Brooklyn', postal_code: '11211', region: 'US-NY', lat: 40.70984, lng: -73.96257 }),
      makeNycPlace({ id: 'ny-bx', name: 'Zero Otto Nove', city: 'Bronx', postal_code: '10458', region: 'US-NY', lat: 40.85473, lng: -73.88841 }),
      makeNycPlace({ id: 'ny-si', name: "Denino's Pizzeria & Tavern", city: 'Staten Island', postal_code: '10302', region: 'US-NY', lat: 40.63027, lng: -74.14032 }),
    ];

    const res = filterAndDedupeOverturePlaces(mixedBorderPlaces, { region: 'nyc' });
    assert.equal(res.filteredBoundary, 5);
    assert.deepEqual(
      res.accepted.map((r) => r.overture_id).sort(),
      ['ny-astoria', 'ny-bk', 'ny-bx', 'ny-flushing', 'ny-si'],
    );
    // Queens neighborhood postal cities preserved (never collapsed to NEW YORK)
    assert.equal(res.accepted.find((r) => r.overture_id === 'ny-flushing')?.city, 'FLUSHING');
    assert.equal(res.accepted.find((r) => r.overture_id === 'ny-astoria')?.city, 'ASTORIA');
  });

  it('protects all 14 verified NYC false-positive classes while blocking NYC airport, corporate, university, hospital, stadium & bodega-smoke noise', () => {
    const mustKeep = [
      'Big Apple Pizza',
      'Big Apple Bagels',
      'Arco Cafe',
      'Adobe Blues',
      'Church Street Tavern',
      'Church Ave Roti Shop',
      'Temple Court',
      'Temple Bar',
      'Ganesh Temple Canteen',
      'Hotel Chantelle',
      'Hotel Delmano',
      'Brandy Library',
      'The Library at The Public',
      'The Half Shell',
      'Old School Pizza',
      'Bowling Green Cafe',
      'Tavern 76',
      'Wild Sprouts Cafe',
      'Bon Appetit Bakery',
      'Subway Inn',
      "Katz's Delicatessen",
      'Russ & Daughters',
      '2nd Ave Deli',
      'Chelsea Market',
      'Bodega Negra',
      'St. Anselm',
      'Marina Cafe',
      'LaGuardia Cafe',
      'Grand Central Oyster Bar',
      'Terminal Bar',
    ];
    for (const name of mustKeep) {
      assert.equal(isNonRestaurantName(name, 'NEW YORK'), false, `must keep: ${name}`);
      assert.equal(isNationalFastFoodChain(name), false, `must not chain-block: ${name}`);
    }

    const mustFilterNonRestaurant = [
      'Delta Sky Club JFK',
      'Centurion Lounge JFK Terminal 4',
      'Hudson News JFK Terminal 8',
      'HMSHost JFK Terminal 1',
      'JFK Terminal 4 Gate B22 Grab & Go',
      'JFK - Terminal 4',
      'LGA - Concourse B',
      'Terminal 4 JFK',
      'Concourse B at LGA',
      'LaGuardia Airport Food Court',
      'JFK International Airport - Terminal 8',
      'Goldman Sachs Sky Lobby Cafe',
      'JPMorgan Chase Cafeteria',
      'Morgan Stanley Dining Room',
      'Amazon Go Hudson Yards',
      'Restaurant Associates at 1 WTC',
      'FLIK Dining at BlackRock',
      'NYU Palladium Dining',
      'Columbia University Dining',
      'CUNY Baruch College Cafeteria',
      'P.S. 123 Cafeteria',
      'NewYork-Presbyterian Cafeteria',
      'Mount Sinai Cafeteria',
      'NYU Langone Cafe',
      'Memorial Sloan Kettering Dining',
      'Madison Square Garden Section 104',
      'Pat LaFrieda at Citi Field',
      'Barclays Center Section 209',
      'Duane Reade #14223',
      'Exotic Smoke Shop & Deli',
      'Fulton Deli & Mini Market',
      'Key Food Fresh',
      'Gristedes',
      'HMart Flushing',
      'Sunoco Food Mart',
      'Major Food Group',
      'Tao Group Hospitality',
    ];
    for (const name of mustFilterNonRestaurant) {
      assert.equal(isNonRestaurantName(name, 'NEW YORK'), true, `must filter: ${name}`);
    }

    for (const chain of [
      'Subway #4412',
      "Popeye's Louisiana Kitchen",
      'Panera',
      "Auntie Anne's",
      'Cinnabon',
      'Tim Hortons',
    ]) {
      assert.equal(isNationalFastFoodChain(chain), true, `must chain-block: ${chain}`);
    }
  });

  it('classifies NYC ordering platforms, delivery marketplaces, reservation/editorial/corporate junk domains & bare POS roots accurately', () => {
    assert.equal(classifyHostSourceType('https://order.menusifu.com/store/flushing-noodles'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://order.owner.com/joes-nyc'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://order.lunchbox.io/nyc-tacos'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://pos.chowbus.com/online-ordering/store/123'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://www.order.store/store/obs-bakery/abc'), 'first_party_ordering');
    assert.equal(classifyHostSourceType('https://slicelife.com/restaurants/ny/new-york/10014/joes-pizza/menu'), 'first_party_ordering');

    assert.equal(classifyHostSourceType('https://www.delivery.com/cities/nyc/categories/restaurant/foo'), 'third_party_marketplace');
    assert.equal(classifyHostSourceType('https://www.trycaviar.com/store/nyc-spot'), 'third_party_marketplace');
    assert.equal(classifyHostSourceType('https://www.hungrypanda.co/store/flushing-123'), 'third_party_marketplace');

    const rejectedUrls = [
      'https://resy.com/cities/ny/via-carota',
      'https://www.exploretock.com/atomix',
      'https://www.goldbelly.com/katzs-delicatessen',
      'https://www.grubstreet.com/2026/01/best-pizza.html',
      'https://nymag.com/listings/restaurant/balthazar/',
      'https://www.nytimes.com/2012/10/10/dining/reviews/hungry-city-phayul.html',
      'http://events.nydailynews.com/',
      'https://www.bizapedia.com/ny/nicole-kelly-pub-inc.html',
      'https://start.cortera.com/company/research/12345',
      'https://whereyoueat.com/Smileys-Bagels-844.html',
      'https://slicelife.com/',
      'https://www.popmenu.com/',
      'https://qmenu.us/',
      'https://www.order.store/',
      'https://www.duanereade.com/',
    ];
    for (const u of rejectedUrls) {
      assert.equal(isRejectedDomain(u), true, `must reject: ${u}`);
      assert.equal(classifyHostSourceType(u), 'unknown', `must classify unknown: ${u}`);
    }
  });

  it('protects distinct Chelsea Market food-hall stalls sharing a root URL while collapsing LLC/DBA pairs and guarding short-name prefixOverlap', () => {
    const places: OvertureSeedPlace[] = [
      // Distinct food-hall stalls within 20m sharing https://www.chelseamarket.com/ -> MUST stay 2 rows
      makeNycPlace({
        id: 'cm-tacos',
        name: 'Los Tacos No. 1',
        address: '75 9th Ave',
        postal_code: '10011',
        lat: 40.74245,
        lng: -74.00612,
        websites: ['https://www.chelseamarket.com/'],
      }),
      makeNycPlace({
        id: 'cm-noodles',
        name: 'Very Fresh Noodles',
        address: '75 9th Ave',
        postal_code: '10011',
        lat: 40.74252,
        lng: -74.00608,
        websites: ['https://www.chelseamarket.com/'],
      }),
      // DBA + corporate shell pin at same address sharing phone (shell lacks website) -> MUST collapse into 1 DBA row
      makeNycPlace({
        id: 'joes-dba',
        name: "Joe's Pizza",
        address: '7 Carmine St',
        postal_code: '10014',
        lat: 40.73059,
        lng: -74.00213,
        websites: ['https://www.joespizzanyc.com/'],
        phones: ['2123661182'],
      }),
      makeNycPlace({
        id: 'joes-corp',
        name: '7 Carmine Pizza Corp',
        address: '7 Carmine St',
        postal_code: '10014',
        lat: 40.7306,
        lng: -74.00212,
        websites: [],
        phones: ['2123661182'],
      }),
      // Short-name guard: "Bar" within 30m of "Bar Pisellino" -> MUST remain 2 separate rows
      makeNycPlace({
        id: 'short-bar',
        name: 'Bar',
        address: '52 Grove St',
        postal_code: '10014',
        lat: 40.73318,
        lng: -74.00365,
      }),
      makeNycPlace({
        id: 'bar-pisellino',
        name: 'Bar Pisellino',
        address: '52 Grove St',
        postal_code: '10014',
        lat: 40.73322,
        lng: -74.0036,
      }),
    ];

    const res = filterAndDedupeOverturePlaces(places, { region: 'nyc' });
    assert.equal(res.dedupedCount, 1);
    assert.deepEqual(
      res.accepted.map((r) => r.name).sort(),
      ['Bar', 'Bar Pisellino', "Joe's Pizza", 'Los Tacos No. 1', 'Very Fresh Noodles'],
    );
  });

  it('validates all 18 5-borough NYC golden spots, merges in-place cleanly, normalizes NYC city aliases, and builds non-CA NY grounding prompts', async () => {
    assert.equal(NYC_GOLDEN_SEED_RESTAURANTS.length, 18);
    const boroughs = new Set<string>();
    const nycBox = OVERTURE_REGION_PRESETS.nyc;

    for (const g of NYC_GOLDEN_SEED_RESTAURANTS) {
      assert.equal(g.website_url, null, `${g.name} website_url must be null`);
      assert.equal(isNonRestaurantName(g.name, g.city), false, `${g.name} must not be filtered`);
      assert.equal(isNationalFastFoodChain(g.name), false, `${g.name} must not be chain-filtered`);
      assert.ok(g.lng >= nycBox.minLon && g.lng <= nycBox.maxLon, `${g.name} lng in NYC bbox`);
      assert.ok(g.lat >= nycBox.minLat && g.lat <= nycBox.maxLat, `${g.name} lat in NYC bbox`);
      assert.equal(isNycFiveBoroughZip(g.postal_code), true, `${g.name} ZIP ${g.postal_code} in NYC`);
      const b = getNycBoroughFromZip(g.postal_code);
      assert.ok(b, `${g.name} maps to a borough`);
      boroughs.add(b!);
    }
    assert.deepEqual(
      [...boroughs].sort(),
      ['bronx', 'brooklyn', 'manhattan', 'queens', 'staten_island'],
    );
    assert.equal(getGoldenForOvertureRegion('nyc').length, 18);
    assert.equal(getGoldenForOvertureRegion('nyc_queens').length, 4);
    assert.equal(getGoldenForOvertureRegion('nyc_bronx').length, 1);
    assert.equal(getGoldenForOvertureRegion('nyc_staten_island').length, 1);

    // City normalization aliases preserve Queens postal cities
    assert.equal(normalizeCityName('NYC'), 'NEW YORK');
    assert.equal(normalizeCityName('New York City'), 'NEW YORK');
    assert.equal(normalizeCityName('Manhattan'), 'NEW YORK');
    assert.equal(normalizeCityName('The Bronx'), 'BRONX');
    assert.equal(normalizeCityName('Bklyn'), 'BROOKLYN');
    assert.equal(normalizeCityName('LIC'), 'LONG ISLAND CITY');
    assert.equal(normalizeCityName('Flushing'), 'FLUSHING');
    assert.equal(normalizeCityName('Jackson Heights'), 'JACKSON HEIGHTS');

    // State inference & urlResolver non-CA prompt generation
    assert.equal(inferUsStateFromPostalCode('10002'), 'NY');
    assert.equal(inferUsStateFromPostalCode('11354'), 'NY');
    assert.equal(inferUsStateFromPostalCode('95122'), 'CA');
    assert.equal(resolveRestaurantState({ city: 'FLUSHING', postal_code: '11354' }), 'NY');
    assert.equal(resolveRestaurantState({ city: 'BROOKLYN', postal_code: '' }), 'NY');
    assert.equal(resolveRestaurantState({ city: 'SAN JOSE', postal_code: '', source: 'scc_deh' }), 'CA');

    // Missing-ZIP California cities (including CA/Queens overlapping names) MUST resolve to 'CA', NEVER 'NY'
    assert.equal(
      resolveRestaurantState({ city: 'WOODSIDE', postal_code: '', lat: 37.429, lng: -122.254, source: 'overture' }),
      'CA',
    );
    assert.equal(
      resolveRestaurantState({ city: 'GLENDALE', postal_code: '', lat: 34.142, lng: -118.255, source: 'overture' }),
      'CA',
    );
    assert.equal(
      resolveRestaurantState({ city: 'CORONA', postal_code: '', lat: 33.875, lng: -117.566, source: 'overture' }),
      'CA',
    );
    assert.equal(
      resolveRestaurantState({ city: 'SAN FRANCISCO', postal_code: '', lat: 37.774, lng: -122.419, source: 'overture' }),
      'CA',
    );
    // Coordinate-less ambiguous/CA-overlapping city names must NOT default to 'NY'
    for (const ambigCity of ['WOODSIDE', 'GLENDALE', 'CORONA', 'ASTORIA', 'FLUSHING', 'HOLLIS', 'ROSEDALE']) {
      assert.equal(
        resolveRestaurantState({ city: ambigCity, postal_code: '', source: 'overture' }),
        '',
        `coordinate-less ${ambigCity} must not default to NY`,
      );
    }
    // Missing-ZIP NY coordinates resolve to 'NY' (including East Elmhurst & Rockaway/Queens neighborhoods)
    assert.equal(
      resolveRestaurantState({ city: 'EAST ELMHURST', postal_code: '', lat: 40.764, lng: -73.868, source: 'overture' }),
      'NY',
    );
    assert.equal(
      resolveRestaurantState({ city: 'ASTORIA', postal_code: '', lat: 40.77439, lng: -73.90793, source: 'overture' }),
      'NY',
    );
    assert.equal(
      resolveRestaurantState({ city: 'ARVERNE', postal_code: '', lat: 40.592, lng: -73.796, source: 'overture' }),
      'NY',
    );
    assert.equal(
      resolveRestaurantState({ city: 'ROCKAWAY BEACH', postal_code: '', lat: 40.586, lng: -73.816, source: 'overture' }),
      'NY',
    );
    assert.equal(
      resolveRestaurantState({ city: 'BREEZY POINT', postal_code: '', lat: 40.5582, lng: -73.9188, source: 'overture' }),
      'NY',
    );
    assert.equal(
      resolveRestaurantState({ city: 'BROAD CHANNEL', postal_code: '', lat: 40.605, lng: -73.819, source: 'overture' }),
      'NY',
    );
    assert.equal(
      resolveRestaurantState({ city: 'LAURELTON', postal_code: '', lat: 40.674, lng: -73.745, source: 'overture' }),
      'NY',
    );

    const nyPrompt = buildNovaGroundingPrompt({
      name: 'Phayul',
      address: '37-65 74th St',
      city: 'JACKSON HEIGHTS',
      postal_code: '11372',
      phone: null,
    });
    assert.ok(nyPrompt.includes('JACKSON HEIGHTS, NY'), 'NY prompt includes NY state');
    assert.equal(nyPrompt.includes(', CA'), false, 'NY prompt must NEVER include ", CA"');
    assert.equal(nyPrompt.includes('Bay Area'), false, 'NY prompt must NEVER include "Bay Area"');

    const caPrompt = buildNovaGroundingPrompt({
      name: 'Pho Ha Noi',
      address: '969 Story Rd',
      city: 'SAN JOSE',
      postal_code: '95122',
      phone: null,
    });
    assert.ok(caPrompt.includes('SAN JOSE, CA'), 'CA prompt preserves CA state');

    const woodsideCaPrompt = buildNovaGroundingPrompt({
      name: "Buck's of Woodside",
      address: '3062 Woodside Rd',
      city: 'WOODSIDE',
      postal_code: '',
      lat: 37.429,
      lng: -122.254,
      phone: null,
    });
    assert.ok(woodsideCaPrompt.includes('WOODSIDE, CA'), 'missing-ZIP Woodside CA prompt uses CA');
    assert.equal(woodsideCaPrompt.includes('WOODSIDE, NY'), false, 'missing-ZIP Woodside CA must never emit NY');

    // SerpApi bothInNyc guard: missing-ZIP SF restaurant MUST reject a New York, NY 10014 Knowledge Graph
    const nycKgPayload = {
      place_results: {
        title: "Joe's Pizza",
        address: '7 Carmine St, New York, NY 10014',
        data_id: '0x123:0x456',
      },
    };
    assert.equal(
      extractMatchingMapsPlace(
        { name: "Joe's Pizza", city: 'SAN FRANCISCO', postal_code: '', lat: 37.774, lng: -122.419 },
        nycKgPayload,
      ),
      null,
      'missing-ZIP SF restaurant with CA coords must reject New York, NY 10014 KG',
    );
    assert.equal(
      extractMatchingMapsPlace(
        { name: "Joe's Pizza", city: 'SAN FRANCISCO', postal_code: '' },
        nycKgPayload,
      ),
      null,
      'coordinate-less missing-ZIP SF restaurant must reject New York, NY 10014 KG',
    );
    // Cross-borough mismatch (Staten Island 10302 vs Bronx 10458) MUST be rejected
    assert.equal(
      extractMatchingMapsPlace(
        { name: "Joe's Pizza", city: 'STATEN ISLAND', postal_code: '10302' },
        {
          place_results: {
            title: "Joe's Pizza",
            address: '500 Arthur Ave, Bronx, NY 10458',
            data_id: '0xbronx',
          },
        },
      ),
      null,
      'Staten Island restaurant must reject Bronx KG',
    );
    // Same-borough Queens neighborhood border ZIPs (Jackson Heights 11372 vs Elmhurst 11373) MUST still match
    assert.notEqual(
      extractMatchingMapsPlace(
        { name: 'Phayul', city: 'JACKSON HEIGHTS', postal_code: '11372' },
        {
          place_results: {
            title: 'Phayul',
            address: '37-65 74th St, Elmhurst, NY 11373',
            data_id: '0xqueens',
          },
        },
      ),
      null,
      'same-borough Queens border ZIPs must match',
    );
    // Missing-ZIP NYC restaurant confirmed by NY coords matches same-city/NYC KG
    assert.notEqual(
      extractMatchingMapsPlace(
        { name: 'East Elmhurst Bakery', city: 'EAST ELMHURST', postal_code: '', lat: 40.764, lng: -73.868 },
        {
          place_results: {
            title: 'East Elmhurst Bakery',
            address: '90-01 Astoria Blvd, Queens, NY 11369',
            data_id: '0xee',
          },
        },
      ),
      null,
      'missing-ZIP NYC restaurant with NY coords must match Queens KG',
    );

    // In-place golden merge via runOvertureSeedStage
    const store = new MenuStore(':memory:');
    try {
      const katzsPin = makeNycPlace({
        id: 'ov-katzs',
        name: "Katz's Delicatessen",
        address: '205 E Houston St',
        city: 'New York',
        postal_code: '10002',
        lat: 40.72227,
        lng: -73.98741,
        websites: ['http://katzsdelicatessen.com/'],
      });
      const phayulPin = makeNycPlace({
        id: 'ov-phayul',
        name: 'Phayul',
        address: '37-65 74th St',
        city: 'Jackson Heights',
        postal_code: '11372',
        lat: 40.7472,
        lng: -73.89137,
        websites: ['http://www.nytimes.com/2012/10/10/dining/reviews/hungry-city-phayul.html'],
        socials: ['https://www.facebook.com/118022644951501'],
      });
      const summary = await runOvertureSeedStage(store, {
        region: 'nyc',
        includeGolden: true,
        loadPlacesFn: async () => [katzsPin, phayulPin],
      });
      assert.equal(summary.goldenUpserted, 18);
      const allGolden = store.getAllRestaurants().filter((r) => r.is_golden === 1);
      assert.equal(allGolden.length, 18);
      const katzsRows = store.getAllRestaurants().filter((r) => r.name === "Katz's Delicatessen");
      assert.equal(katzsRows.length, 1);
      assert.equal(katzsRows[0].overture_id, 'ov-katzs');
      assert.equal(katzsRows[0].website_url, 'http://katzsdelicatessen.com/');
      // Phayul NYTimes URL rejected -> website_url is null, Facebook saved in fallback_url
      const phayulRows = store.getAllRestaurants().filter((r) => r.name === 'Phayul');
      assert.equal(phayulRows.length, 1);
      assert.equal(phayulRows[0].overture_id, 'ov-phayul');
      assert.equal(phayulRows[0].website_url, null);
      assert.equal(phayulRows[0].fallback_url, 'https://www.facebook.com/118022644951501');
    } finally {
      store.close();
    }
  });
});




describe('Multi-script Unicode normalization (Hangul NFD/NFC fix) & SerpApi ZIP tightening', () => {
  it('preserves Hangul, voiced Kana, CJK, Thai, Arabic, Cyrillic, Devanagari while folding Latin/Vietnamese diacritics', () => {
    assert.equal(normalizeText('정육점'), '정육점');
    assert.equal(normalizeText('김치찌개'), '김치찌개');
    assert.equal(normalizeText('순두부찌개 (Soondubu)'), '순두부찌개 soondubu');
    assert.equal(normalizeText('박대감네'), '박대감네');
    assert.equal(normalizeText('ラーメン ギョーザ パスタ'), 'ラーメン ギョーザ パスタ');
    assert.equal(normalizeText('小籠包 牛肉麵'), '小籠包 牛肉麵');
    assert.equal(normalizeText('ต้มยำกุ้ง'), 'ต้มยำกุ้ง');
    assert.equal(normalizeText('شاورما'), 'شاورما');
    assert.equal(normalizeText('Борщ'), 'борщ');
    assert.equal(normalizeText('समोसा'), 'समोसा');
    assert.equal(normalizeText('Phở Đắk Lắk'), 'pho dak lak');
    assert.equal(normalizeText('85°C Bakery Cafe'), '85 c bakery cafe');
    assert.equal(normalizeBrandKey('정육점 #2 LLC'), '정육점');
  });

  it('prevents distinct Korean food-court stalls within 75m from collapsing and protects golden merge from empty normalized_name', () => {
    const { accepted, dedupedCount } = dedupeCleanRestaurants75m([
      {
        external_id: 'ko-1',
        name: '정육점',
        normalized_name: normalizeText('정육점'),
        address: '3500 W 6th St',
        city: 'LOS ANGELES',
        postal_code: '90020',
        lat: 34.0637,
        lng: -118.2983,
        phone: null,
      },
      {
        external_id: 'ko-2',
        name: '박대감네',
        normalized_name: normalizeText('박대감네'),
        address: '3500 W 6th St',
        city: 'LOS ANGELES',
        postal_code: '90020',
        lat: 34.06371,
        lng: -118.29831,
        phone: null,
      },
      {
        external_id: 'punct-1',
        name: '!!!',
        normalized_name: normalizeText('!!!'),
        address: '3500 W 6th St',
        city: 'LOS ANGELES',
        postal_code: '90020',
        lat: 34.06372,
        lng: -118.29832,
        phone: null,
      },
    ]);
    assert.equal(dedupedCount, 0, 'Distinct Hangul & punctuation-only stalls must NOT collapse');
    assert.equal(accepted.length, 3);
  });

  it('preserves pure-Hangul dishes, Hangul size variants, and Hangul native_name in embedding text', () => {
    const dishA = normalizeRawExtractedItem(
      {
        raw_name: '김치찌개',
        canonical_name: '김치찌개',
        native_name: '김치찌개',
        category: '찌개',
        description: '돼지고기 김치찌개',
        variants: [
          { label: '소', price_raw: '$14.95' },
          { label: '대', price_raw: '$24.95' },
        ],
      },
      'https://ktown.example.com/menu',
    );
    const dishB = normalizeRawExtractedItem(
      {
        raw_name: '된장찌개',
        canonical_name: '된장찌개',
        native_name: '된장찌개',
        category: '찌개',
        price_raw: '$15.95',
      },
      'https://ktown.example.com/menu',
    );
    assert.ok(dishA && dishB);
    const deduped = dedupeDishesAcrossSnapshots([dishA, dishB]);
    assert.equal(deduped.length, 2, 'Pure-Hangul dishes must not be dropped or merged');
    const kimchi = deduped.find((d) => d.raw_name === '김치찌개')!;
    assert.equal(kimchi.variants.length, 2, 'Hangul variant labels 소/대 must survive dedupe');

    const embedText = buildDishEmbeddingText({
      raw_name: '김치찌개',
      canonical_name: 'Kimchi Jjigae',
      native_name: '김치찌개',
      category: 'Stews',
      description: 'Spicy fermented kimchi and pork belly stew',
      flavor_tags: ['spicy', 'umami'],
      dietary_tags: [],
    });
    assert.ok(embedText.includes('김치찌개'), 'Hangul native_name preserved in embedding text');
  });

  it('does not misread 5-digit street numbers (10100 N Wolfe Rd) as NYC ZIPs in SerpApi KG matching', () => {
    const parsed = parseSerpApiMenuPayload(
      {
        name: 'Wolfe Cafe',
        address: '10100 N Wolfe Rd',
        city: 'CUPERTINO',
        postal_code: '95014',
      },
      {
        title: 'Wolfe Cafe',
        // No trailing ZIP — leading street number 10100 overlaps Manhattan ZIP range 10001..10292!
        address: '10100 N Wolfe Rd, Cupertino',
      },
      {
        menu: {
          categories: [
            {
              title: 'Mains',
              items: [{ title: 'Beef Noodle Soup', price: '$15.95' }],
            },
          ],
        },
      },
    );
    assert.ok(parsed, 'Leading 5-digit street number must not trigger a false ZIP mismatch');
    assert.equal(parsed!.itemCount, 1);
  });
});
