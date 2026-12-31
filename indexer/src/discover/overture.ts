import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { config, type BboxSpec } from '../config.js';
import {
  haversineMeters,
  normalizeText,
  tokenSimilarity,
} from '../utils/text.js';
import {
  classifyHostSourceType,
  hostPriority,
  isRejectedDomain,
  normalizeUrl,
} from './hostPolicy.js';
import type { HostSourceType, RestaurantRecord } from '../types.js';

function normalizePhone(phone: string | null | undefined): string {
  if (!phone) return '';
  const digits = phone.replace(/\D+/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  return digits;
}

export interface OverturePlace {
  id: string;
  name: string;
  normalized_name: string;
  lat: number;
  lng: number;
  websites: string[];
  socials: string[];
  phones: string[];
  category: string | null;
}

export interface OvertureSeedPlace extends OverturePlace {
  basic_category: string | null;
  taxonomy_primary: string | null;
  taxonomy_hierarchy: string[];
  operating_status: string | null;
  confidence: number;
  address: string;
  city: string;
  postal_code: string;
  region: string;
}

export interface OvertureMatch {
  overture_id: string;
  website_url: string | null;
  source_type: HostSourceType | null;
  fallback_url: string | null;
  distance_m: number;
  score: number;
}

export type OvertureScope = 'scc' | 'sj';

function getCacheFilePath(scope: OvertureScope): string {
  return path.join(
    config.cacheDir,
    `overture-${scope}-${config.overtureRelease}.json`,
  );
}

function getSeedCacheFilePath(cacheKey: string, minConfidence: number): string {
  const safeKey = cacheKey.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const confTag = Math.round(minConfidence * 100);
  return path.join(
    config.cacheDir,
    `overture-seed-${safeKey}-${config.overtureRelease}-c${confTag}.json`,
  );
}

function getOvertureS3Glob(): string {
  return `s3://overturemaps-us-west-2/release/${config.overtureRelease}/theme=places/type=place/*`;
}

async function withOvertureDuckDb<T>(
  fn: (conn: Awaited<ReturnType<DuckDBInstance['connect']>>, s3Glob: string) => Promise<T>,
): Promise<T> {
  const instance = await DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  try {
    await conn.run(`INSTALL httpfs; LOAD httpfs;`);
    // Force unsigned anonymous requests so Bedrock-only AWS_* env creds do not trigger S3 403
    await conn.run(`
      CREATE OR REPLACE SECRET overture_public (
        TYPE s3,
        REGION 'us-west-2',
        KEY_ID '',
        SECRET '',
        URL_STYLE 'path'
      );
    `);
    return await fn(conn, getOvertureS3Glob());
  } finally {
    conn.closeSync();
    instance.closeSync();
  }
}

/**
 * Loads Santa Clara County (default) or San Jose places from Overture Maps public S3 via DuckDB
 * (bounding-box pruned) and caches the JSON slice locally under data/cache/.
 */
export async function loadOverturePlaces(
  options: { scope?: OvertureScope; forceRefresh?: boolean } = {},
): Promise<OverturePlace[]> {
  const scope = options.scope ?? 'scc';
  const cachePath = getCacheFilePath(scope);
  if (!options.forceRefresh && fs.existsSync(cachePath)) {
    const raw = fs.readFileSync(cachePath, 'utf8');
    return JSON.parse(raw) as OverturePlace[];
  }

  fs.mkdirSync(config.cacheDir, { recursive: true });
  const { minLon, maxLon, minLat, maxLat } =
    scope === 'sj' ? config.sanJoseBbox : config.santaClaraBbox;

  return withOvertureDuckDb(async (conn, s3Glob) => {
    const query = `
      SELECT
        id,
        names.primary AS primary_name,
        COALESCE(basic_category, taxonomy.primary) AS primary_category,
        (bbox.ymin + bbox.ymax) / 2.0 AS lat,
        (bbox.xmin + bbox.xmax) / 2.0 AS lng,
        to_json(websites) AS websites_json,
        to_json(socials) AS socials_json,
        to_json(phones) AS phones_json
      FROM read_parquet('${s3Glob}', filename=false, hive_partitioning=1)
      WHERE bbox.xmin >= ${minLon}
        AND bbox.xmax <= ${maxLon}
        AND bbox.ymin >= ${minLat}
        AND bbox.ymax <= ${maxLat}
        AND names.primary IS NOT NULL
        AND COALESCE(operating_status, 'open') <> 'permanently_closed'
        AND (
          (websites IS NOT NULL AND len(websites) > 0)
          OR (socials IS NOT NULL AND len(socials) > 0)
        )
    `;

    const reader = await conn.runAndReadAll(query);
    const rows = reader.getRowObjects();

    const places: OverturePlace[] = [];
    for (const row of rows) {
      const name = String(row.primary_name ?? '').trim();
      if (!name) continue;
      const lat = Number(row.lat);
      const lng = Number(row.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      places.push({
        id: String(row.id ?? ''),
        name,
        normalized_name: normalizeText(name),
        lat,
        lng,
        category: row.primary_category ? String(row.primary_category) : null,
        websites: parseStringArray(row.websites_json),
        socials: parseStringArray(row.socials_json),
        phones: parseStringArray(row.phones_json).map(normalizePhone).filter(Boolean),
      });
    }

    fs.writeFileSync(cachePath, JSON.stringify(places), 'utf8');
    return places;
  });
}

/**
 * Loads food/dining Overture Maps Places for any bounding box directly from public S3 via DuckDB
 * for Universal Stage 1 Seeding (`operating_status = 'open'`, `confidence >= minConfidence`).
 * Includes places with or without `websites[]` so Stage 2 / Wave 3 can recover missing websites.
 */
export async function loadOvertureFoodPlacesForSeed(options: {
  bbox: BboxSpec;
  cacheKey: string;
  minConfidence?: number;
  forceRefresh?: boolean;
}): Promise<OvertureSeedPlace[]> {
  const minConfidence = options.minConfidence ?? config.overtureSeedMinConfidence;
  const cachePath = getSeedCacheFilePath(options.cacheKey, minConfidence);
  if (!options.forceRefresh && fs.existsSync(cachePath)) {
    const raw = fs.readFileSync(cachePath, 'utf8');
    return JSON.parse(raw) as OvertureSeedPlace[];
  }

  fs.mkdirSync(config.cacheDir, { recursive: true });
  const { minLon, maxLon, minLat, maxLat } = options.bbox;

  return withOvertureDuckDb(async (conn, s3Glob) => {
    const query = `
      SELECT
        id,
        names.primary AS primary_name,
        basic_category,
        taxonomy.primary AS taxonomy_primary,
        to_json(taxonomy.hierarchy) AS hierarchy_json,
        operating_status,
        COALESCE(confidence, 0.0) AS confidence,
        (bbox.ymin + bbox.ymax) / 2.0 AS lat,
        (bbox.xmin + bbox.xmax) / 2.0 AS lng,
        addresses[1].freeform AS address_freeform,
        addresses[1].locality AS address_locality,
        addresses[1].postcode AS address_postcode,
        addresses[1].region AS address_region,
        to_json(websites) AS websites_json,
        to_json(socials) AS socials_json,
        to_json(phones) AS phones_json
      FROM read_parquet('${s3Glob}', filename=false, hive_partitioning=1)
      WHERE bbox.xmin >= ${minLon}
        AND bbox.xmax <= ${maxLon}
        AND bbox.ymin >= ${minLat}
        AND bbox.ymax <= ${maxLat}
        AND names.primary IS NOT NULL
        AND operating_status = 'open'
        AND COALESCE(confidence, 0.0) >= ${minConfidence}
        AND (
          list_contains(taxonomy.hierarchy, 'food_and_drink')
          OR list_contains(taxonomy.hierarchy, 'eat_and_drink')
          OR basic_category IN (
            'restaurant', 'casual_eatery', 'fast_food_restaurant', 'cafe',
            'coffee_shop', 'bar', 'lounge', 'brewery', 'food_truck_stand',
            'food_court', 'smoothie_juice_bar', 'non_alcoholic_beverage_venue',
            'food_and_drink'
          )
        )
    `;

    const reader = await conn.runAndReadAll(query);
    const rows = reader.getRowObjects();

    const places: OvertureSeedPlace[] = [];
    for (const row of rows) {
      const id = String(row.id ?? '').trim();
      const name = String(row.primary_name ?? '').trim();
      if (!id || !name) continue;
      const lat = Number(row.lat);
      const lng = Number(row.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      const basicCategory = row.basic_category ? String(row.basic_category) : null;
      const taxonomyPrimary = row.taxonomy_primary ? String(row.taxonomy_primary) : null;
      places.push({
        id,
        name,
        normalized_name: normalizeText(name),
        lat,
        lng,
        category: taxonomyPrimary ?? basicCategory,
        basic_category: basicCategory,
        taxonomy_primary: taxonomyPrimary,
        taxonomy_hierarchy: parseStringArray(row.hierarchy_json),
        operating_status: row.operating_status ? String(row.operating_status) : null,
        confidence: Number(row.confidence ?? 0),
        address: String(row.address_freeform ?? '').trim(),
        city: String(row.address_locality ?? '').trim(),
        postal_code: String(row.address_postcode ?? '').trim(),
        region: String(row.address_region ?? '').trim(),
        websites: parseStringArray(row.websites_json),
        socials: parseStringArray(row.socials_json),
        phones: parseStringArray(row.phones_json).map(normalizePhone).filter(Boolean),
      });
    }

    fs.writeFileSync(cachePath, JSON.stringify(places), 'utf8');
    return places;
  });
}

function parseStringArray(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function pickBestUrlsFromCandidates(rawUrls: string[]): {
  primaryUrl: string | null;
  primaryType: HostSourceType | null;
  fallbackUrl: string | null;
} {
  const candidates: Array<{ url: string; type: HostSourceType; prio: number }> = [];
  const seen = new Set<string>();

  for (const raw of rawUrls) {
    const normalized = normalizeUrl(raw);
    if (!normalized || seen.has(normalized) || isRejectedDomain(normalized)) {
      continue;
    }
    seen.add(normalized);
    const type = classifyHostSourceType(normalized);
    const prio = hostPriority(type);
    if (prio > 0) {
      candidates.push({ url: normalized, type, prio });
    }
  }

  candidates.sort((a, b) => b.prio - a.prio);
  if (candidates.length === 0) {
    return { primaryUrl: null, primaryType: null, fallbackUrl: null };
  }

  const primary = candidates[0];
  const fallback =
    candidates.find(
      (c) =>
        c.url !== primary.url &&
        (c.type === 'first_party_ordering' ||
          c.type === 'third_party_marketplace'),
    )?.url ?? null;

  return {
    primaryUrl: primary.url,
    primaryType: primary.type,
    fallbackUrl: fallback,
  };
}

const NON_FOOD_OVERTURE_CATEGORIES = [
  'gas_station',
  'fuel',
  'automotive',
  'auto_',
  'car_',
  'hotel',
  'motel',
  'lodging',
  'resort',
  'bank',
  'atm',
  'financial',
  'pharmacy',
  'drugstore',
  'hospital',
  'clinic',
  'medical',
  'dentist',
  'doctor',
  'school',
  'university',
  'college',
  'church',
  'place_of_worship',
  'furniture',
  'home_goods',
  'hardware',
  'department_store',
  'clothing',
  'salon',
  'barber',
  'spa',
  'gym',
  'fitness',
  'real_estate',
  'insurance',
  'laundry',
  'dry_cleaning',
  'parking',
  'museum',
  'convenience_store',
  'supermarket',
  'grocery',
  'liquor_store',
  'warehouse',
  'storage',
  'community_center',
  'nursing_home',
];

export function isNonFoodOvertureCategory(category: string | null): boolean {
  if (!category) return false;
  const lower = category.toLowerCase();
  if (
    /(restaurant|cafe|coffee|tea|bakery|boba|bar|pub|grill|pizza|sushi|noodle|pho|ramen|taco|burger|deli|diner|bistro|eatery|fast_food|food_truck|food_court|dessert|ice_cream|donut|bagel|sandwich|poke|bbq|steakhouse|seafood|buffet|cater|juice|smoothie|eat_and_drink|food_and_drink|brewery|taproom|izakaya|taqueria|kitchen)/i.test(
      lower,
    )
  ) {
    return false;
  }
  return NON_FOOD_OVERTURE_CATEGORIES.some((bad) => lower.includes(bad));
}

const EXCLUDED_OVERTURE_SEED_CATEGORIES = new Set([
  'airport_lounge',
  'hookah_bar',
  'distillery',
  'nightclub',
  'strip_club',
  'adult_entertainment',
  'caterer',
  'food_delivery_service',
  'meal_delivery',
  'grocery_store',
  'supermarket',
  'convenience_store',
  'liquor_store',
  'gas_station',
  'hotel',
  'hotel_bar',
  'smoke_shop',
  'tobacco_shop',
  'vape_shop',
  'cannabis_dispensary',
  'wine_and_spirits',
  'butcher_shop',
  'fishmonger',
]);

const FOOD_OVERTURE_CATEGORY_RE =
  /(restaurant|cafe|coffee|tea|bakery|boba|bubble_tea|bar|pub|grill|pizza|pizzeria|sushi|noodle|pho|ramen|taco|burger|deli|delicatessen|diner|bistro|eatery|fast_food|food_truck|food_court|dessert|ice_cream|gelato|donut|bagel|sandwich|poke|bbq|barbecue|steakhouse|seafood|buffet|juice|smoothie|brewery|taproom|izakaya|taqueria|lounge|patisserie|creperie|chocolatier|winery|food_and_drink|eat_and_drink|beverage_venue|brunch|dim_sum|dumpling|hot_pot|tapas|gastropub|cantina|trattoria|osteria|brasserie|ramen|yakitori|korean_barbecue|poke_bar)/i;

/**
 * Positive food/dining allowlist for Universal Overture Stage 1 Seeding.
 * Accepts Overture `food_and_drink` / `eat_and_drink` hierarchy or food/dining
 * `basic_category` / `taxonomy.primary`, while stripping non-dining noise
 * (`airport_lounge`, `hookah_bar`, `distillery`, `caterer`, `grocery_store`, etc.).
 */
export function isOvertureFoodCategory(
  basicCategory: string | null | undefined,
  primaryCategory: string | null | undefined,
  hierarchy: string[] = [],
): boolean {
  const basic = (basicCategory ?? '').trim().toLowerCase();
  const primary = (primaryCategory ?? '').trim().toLowerCase();
  const normHier = hierarchy.map((h) => h.trim().toLowerCase());

  if (
    EXCLUDED_OVERTURE_SEED_CATEGORIES.has(primary) ||
    EXCLUDED_OVERTURE_SEED_CATEGORIES.has(basic)
  ) {
    return false;
  }

  if (
    (primary && isNonFoodOvertureCategory(primary)) ||
    (basic && isNonFoodOvertureCategory(basic))
  ) {
    return false;
  }

  if (
    normHier.includes('food_and_drink') ||
    normHier.includes('eat_and_drink')
  ) {
    return true;
  }

  return (
    (primary.length > 0 && FOOD_OVERTURE_CATEGORY_RE.test(primary)) ||
    (basic.length > 0 && FOOD_OVERTURE_CATEGORY_RE.test(basic))
  );
}

export async function loadOvertureSanJosePlaces(
  forceRefresh = false,
): Promise<OverturePlace[]> {
  return loadOverturePlaces({ scope: 'sj', forceRefresh });
}

const GRID_DEG = 0.01; // ~1.1km lat / ~0.88km lon at Bay Area latitude

function gridCellKey(latIdx: number, lngIdx: number): string {
  return `${latIdx}:${lngIdx}`;
}

export interface OvertureSpatialIndex {
  readonly totalPlaces: number;
  readonly grid: Map<string, OverturePlace[]>;
  readonly byPhone: Map<string, OverturePlace[]>;
  readonly all: OverturePlace[];
}

/**
 * Indexes Overture places into 0.01-degree lat/lng cells and by 10-digit phone
 * so matching thousands of restaurants against 50k+ county-wide places runs in O(1) per lookup.
 */
export function buildOvertureSpatialIndex(
  places: OverturePlace[],
): OvertureSpatialIndex {
  const grid = new Map<string, OverturePlace[]>();
  const byPhone = new Map<string, OverturePlace[]>();

  for (const place of places) {
    if (isNonFoodOvertureCategory(place.category)) continue;

    const latIdx = Math.floor(place.lat / GRID_DEG);
    const lngIdx = Math.floor(place.lng / GRID_DEG);
    const key = gridCellKey(latIdx, lngIdx);
    let cell = grid.get(key);
    if (!cell) {
      cell = [];
      grid.set(key, cell);
    }
    cell.push(place);

    for (const phone of place.phones) {
      if (phone.length === 10) {
        let list = byPhone.get(phone);
        if (!list) {
          list = [];
          byPhone.set(phone, list);
        }
        list.push(place);
      }
    }
  }

  return {
    totalPlaces: places.length,
    grid,
    byPhone,
    all: places,
  };
}

function getCandidatePlaces(
  restaurant: Pick<RestaurantRecord, 'lat' | 'lng' | 'phone'>,
  source: OverturePlace[] | OvertureSpatialIndex,
): OverturePlace[] {
  if (Array.isArray(source)) return source;

  const targetPhone = normalizePhone(restaurant.phone);
  const seen = new Set<string>();
  const out: OverturePlace[] = [];

  const pushUnique = (list?: OverturePlace[]) => {
    if (!list) return;
    for (const p of list) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        out.push(p);
      }
    }
  };

  if (targetPhone.length === 10) {
    pushUnique(source.byPhone.get(targetPhone));
  }

  if (restaurant.lat !== null && restaurant.lng !== null) {
    const baseLat = Math.floor(restaurant.lat / GRID_DEG);
    const baseLng = Math.floor(restaurant.lng / GRID_DEG);
    for (let dLat = -1; dLat <= 1; dLat++) {
      for (let dLng = -1; dLng <= 1; dLng++) {
        pushUnique(source.grid.get(gridCellKey(baseLat + dLat, baseLng + dLng)));
      }
    }
    return out;
  }

  // No coordinates available: fall back to phone hits only (or full scan if tiny dataset)
  return out.length > 0 ? out : source.all.length <= 2000 ? source.all : [];
}

export function matchRestaurantToOverture(
  restaurant: Pick<
    RestaurantRecord,
    'name' | 'normalized_name' | 'lat' | 'lng' | 'phone'
  >,
  placesOrIndex: OverturePlace[] | OvertureSpatialIndex,
): OvertureMatch | null {
  const targetPhone = normalizePhone(restaurant.phone);
  const targetNorm = restaurant.normalized_name || normalizeText(restaurant.name);
  const candidates = getCandidatePlaces(restaurant, placesOrIndex);

  let best: OvertureMatch | null = null;

  for (const place of candidates) {
    if (isNonFoodOvertureCategory(place.category)) continue;

    let dist = 9999;
    if (restaurant.lat !== null && restaurant.lng !== null) {
      if (
        Math.abs(restaurant.lat - place.lat) > 0.005 ||
        Math.abs(restaurant.lng - place.lng) > 0.006
      ) {
        continue;
      }
      dist = haversineMeters(
        restaurant.lat,
        restaurant.lng,
        place.lat,
        place.lng,
      );
      if (dist > 450) continue;
    }

    const phoneMatch =
      targetPhone.length === 10 && place.phones.includes(targetPhone);
    const sim = tokenSimilarity(restaurant.name, place.name);
    const substrMatch =
      targetNorm.length >= 5 &&
      place.normalized_name.length >= 5 &&
      (place.normalized_name.includes(targetNorm) ||
        targetNorm.includes(place.normalized_name));

    const nameScore = Math.max(sim, substrMatch ? 0.75 : 0);

    let qualified = false;
    if (phoneMatch && (dist <= 450 || nameScore >= 0.35)) {
      qualified = true;
    } else if (dist <= 130 && nameScore >= 0.55) {
      qualified = true;
    } else if (dist <= 350 && nameScore >= 0.78) {
      qualified = true;
    }

    if (!qualified) continue;

    const { primaryUrl, primaryType, fallbackUrl } = pickBestUrlsFromCandidates([
      ...place.websites,
      ...place.socials,
    ]);
    if (!primaryUrl) continue;

    const totalScore =
      (phoneMatch ? 2.0 : 0) +
      nameScore * 2.0 +
      hostPriority(primaryType ?? 'unknown') * 0.35 -
      dist / 1000;

    if (!best || totalScore > best.score) {
      best = {
        overture_id: place.id,
        website_url: primaryUrl,
        source_type: primaryType,
        fallback_url: fallbackUrl,
        distance_m: Math.round(dist),
        score: totalScore,
      };
    }
  }

  return best;
}
