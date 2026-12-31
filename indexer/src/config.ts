import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });
// Fallback to repo root .env (without overriding indexer/.env or shell env vars)
dotenv.config({ path: path.resolve(PROJECT_ROOT, '..', '.env') });

function envNumber(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

export type BedrockServiceTier = 'default' | 'flex' | 'priority';

export function parseBedrockServiceTier(
  raw?: string | null,
): BedrockServiceTier | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'default' ||
    normalized === 'flex' ||
    normalized === 'priority'
  ) {
    return normalized;
  }
  return undefined;
}

function detectChromiumPath(): string | undefined {
  if (process.env.CHROMIUM_EXECUTABLE_PATH) {
    return process.env.CHROMIUM_EXECUTABLE_PATH;
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

export interface BboxSpec {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

/**
 * Polygon ring of `[lng, lat]` vertices (GeoJSON coordinate order).
 */
export type GeoPolygon = ReadonlyArray<readonly [number, number]>;

export type NycBorough =
  | 'manhattan'
  | 'brooklyn'
  | 'queens'
  | 'bronx'
  | 'staten_island';

export type OvertureRegionPreset =
  | 'sf'
  | 'san_mateo'
  | 'alameda'
  | 'contra_costa'
  | 'scc'
  | 'bay_area_core5'
  | 'la_county'
  | 'la_core'
  | 'orange_county'
  | 'nyc'
  | 'nyc_manhattan'
  | 'nyc_brooklyn'
  | 'nyc_queens'
  | 'nyc_bronx'
  | 'nyc_staten_island';

export const OVERTURE_REGION_PRESETS: Record<OvertureRegionPreset, BboxSpec> = {
  // San Francisco City & County (incl. Treasure Island; north of Daly City border ~37.708)
  sf: {
    minLon: -122.52,
    minLat: 37.708,
    maxLon: -122.355,
    maxLat: 37.815,
  },
  // San Mateo County (Daly City / SSF / San Bruno / Millbrae / San Mateo / Redwood City / Menlo Park / Coast)
  san_mateo: {
    minLon: -122.53,
    minLat: 37.1,
    maxLon: -122.08,
    maxLat: 37.708,
  },
  // Alameda County (Berkeley / Oakland / Alameda / San Leandro / Hayward / Fremont / Tri-Valley)
  alameda: {
    minLon: -122.36,
    minLat: 37.45,
    maxLon: -121.47,
    maxLat: 37.91,
  },
  // Contra Costa County (Richmond / Walnut Creek / Concord / San Ramon / Antioch / Brentwood)
  contra_costa: {
    minLon: -122.43,
    minLat: 37.72,
    maxLon: -121.53,
    maxLat: 38.1,
  },
  // Full Santa Clara County bounding box (Palo Alto / Mountain View / Sunnyvale / Cupertino / SJ / Milpitas / Morgan Hill / Gilroy)
  scc: {
    minLon: -122.21,
    minLat: 36.89,
    maxLon: -121.2,
    maxLat: 37.49,
  },
  // Union of Bay Area Core 5 counties (SF + San Mateo + Santa Clara + Alameda + Contra Costa)
  bay_area_core5: {
    minLon: -122.53,
    minLat: 36.89,
    maxLon: -121.2,
    maxLat: 38.1,
  },
  // Los Angeles County mainland (excludes Catalina & San Clemente islands via minLat 33.70;
  // polygon-clipped in overtureSeed.ts to exclude Orange, Ventura & San Bernardino county bleed)
  la_county: {
    minLon: -118.95,
    minLat: 33.7,
    maxLon: -117.65,
    maxLat: 34.82,
  },
  // High-density LA Basin + Westside + SGV + South Bay + Long Beach + southern SFV (polygon-clipped to LA County)
  la_core: {
    minLon: -118.55,
    minLat: 33.74,
    maxLon: -117.85,
    maxLat: 34.25,
  },
  // Orange County (all 34 cities + Rancho Mission Viejo; paired with OC county polygon + city/ZIP guard)
  orange_county: {
    minLon: -118.12, // Seal Beach / San Gabriel River (-118.1178)
    minLat: 33.385, // San Clemente south border (33.3869), north of Camp Pendleton
    maxLon: -117.49, // Covers all 34 OC cities + Rancho Mission Viejo (-117.4927); trims Lake Elsinore
    maxLat: 33.948, // Brea (33.9476) / La Habra (33.9461) north border
  },
  // New York City 5 Boroughs (Manhattan, Brooklyn, Queens, Bronx, Staten Island; paired with 3-layer NY/ZIP/polygon border filter)
  nyc: {
    minLon: -74.259,
    minLat: 40.495,
    maxLon: -73.7,
    maxLat: 40.918,
  },
  // NYC Borough Sub-Presets (paired with disjoint borough ZIP/polygon guard in overtureSeed.ts)
  nyc_manhattan: {
    minLon: -74.02,
    minLat: 40.685,
    maxLon: -73.907,
    maxLat: 40.882,
  },
  nyc_brooklyn: {
    minLon: -74.043,
    minLat: 40.57,
    maxLon: -73.855,
    maxLat: 40.74,
  },
  nyc_queens: {
    minLon: -73.963,
    minLat: 40.541,
    maxLon: -73.7,
    maxLat: 40.801,
  },
  nyc_bronx: {
    minLon: -73.934,
    minLat: 40.785,
    maxLon: -73.765,
    maxLat: 40.918,
  },
  nyc_staten_island: {
    minLon: -74.256,
    minLat: 40.496,
    maxLon: -74.052,
    maxLat: 40.651,
  },
};

export const OVERTURE_REGION_STATES: Record<OvertureRegionPreset, string> = {
  sf: 'CA',
  san_mateo: 'CA',
  alameda: 'CA',
  contra_costa: 'CA',
  scc: 'CA',
  bay_area_core5: 'CA',
  la_county: 'CA',
  la_core: 'CA',
  orange_county: 'CA',
  nyc: 'NY',
  nyc_manhattan: 'NY',
  nyc_brooklyn: 'NY',
  nyc_queens: 'NY',
  nyc_bronx: 'NY',
  nyc_staten_island: 'NY',
};

/**
 * Simplified mainland Los Angeles County boundary polygon ([lng, lat] clockwise)
 * used after rectangular DuckDB bbox pushdown to exclude adjacent Orange County
 * (Anaheim/Fullerton/Garden Grove/Buena Park/La Habra/Brea/Seal Beach/Los Alamitos),
 * Ventura County (Thousand Oaks/Simi Valley/Oak Park/Moorpark), and
 * San Bernardino County (Upland/Montclair/Chino/Chino Hills/Ontario) border bleed.
 */
const LA_COUNTY_MAINLAND_POLYGON: GeoPolygon = [
  // NW corner along Kern County line (Gorman / I-5 -> east past Lancaster / Lake LA)
  [-118.885, 34.823],
  [-117.667, 34.823],
  // East border along San Bernardino County (Angeles NF / Mt Baldy -> Claremont / Pomona)
  [-117.667, 34.33],
  [-117.646, 34.22],
  [-117.688, 34.13],
  [-117.69, 34.112],
  [-117.705, 34.104],
  [-117.708, 34.09],
  [-117.7178, 34.068],
  [-117.7178, 34.05],
  [-117.723, 34.044],
  [-117.728, 34.022],
  [-117.749, 34.018],
  [-117.768, 33.995],
  [-117.785, 33.946],
  // SE border along Orange County (Diamond Bar / Rowland Heights / La Habra Heights / La Mirada / Cerritos / Hawaiian Gardens / Long Beach)
  [-117.845, 33.944],
  [-117.915, 33.945],
  [-117.975, 33.945],
  [-117.975, 33.903],
  [-117.985, 33.8958],
  [-117.995, 33.896],
  [-118.005, 33.872],
  [-118.028, 33.868],
  [-118.042, 33.858],
  [-118.06, 33.857],
  [-118.06, 33.825],
  [-118.066, 33.824],
  [-118.066, 33.814],
  [-118.076, 33.814],
  [-118.076, 33.809],
  [-118.084, 33.809],
  [-118.095, 33.792],
  [-118.103, 33.755],
  [-118.117, 33.743],
  // South & West Pacific coastline (Long Beach -> San Pedro / Point Fermin -> Palos Verdes -> Santa Monica -> Malibu)
  [-118.21, 33.72],
  [-118.295, 33.698],
  [-118.425, 33.74],
  [-118.41, 33.88],
  [-118.52, 34.0],
  [-118.7, 34.0],
  [-118.85, 34.0],
  [-118.948, 34.044],
  // West/NW border along Ventura County (Malibu / Westlake Village LA side / Agoura Hills / Calabasas / Chatsworth / Santa Clarita / Castaic / Gorman)
  [-118.895, 34.11],
  [-118.818, 34.132],
  [-118.817, 34.158],
  [-118.807, 34.165],
  [-118.742, 34.166],
  [-118.732, 34.198],
  [-118.67, 34.198],
  [-118.658, 34.215],
  [-118.652, 34.275],
  [-118.688, 34.345],
  [-118.698, 34.435],
  [-118.765, 34.56],
  [-118.845, 34.71],
  [-118.885, 34.823],
];

/**
 * Optional county boundary polygons ([lon, lat] rings) used to clip non-rectangular
 * county bboxes so neighboring metros do not bleed into a regional shard even when
 * locality/postal_code metadata is blank.
 */
export const OVERTURE_REGION_POLYGONS: Partial<
  Record<OvertureRegionPreset, GeoPolygon>
> = {
  la_county: LA_COUNTY_MAINLAND_POLYGON,
  la_core: LA_COUNTY_MAINLAND_POLYGON,
  // Orange County perimeter clockwise from Seal Beach / San Gabriel River mouth
  orange_county: [
    [-118.12, 33.72], // Seal Beach coast SW
    [-118.118, 33.76], // Seal Beach NW (east of Long Beach)
    [-118.095, 33.78], // Rossmoor / Los Alamitos W
    [-118.093, 33.818], // Los Alamitos NW (south of Hawaiian Gardens)
    [-118.06, 33.82], // Cypress W
    [-118.059, 33.867], // La Palma NW (east of Artesia / Cerritos)
    [-118.028, 33.867], // La Palma NE / Buena Park W (south of Cerritos)
    [-118.028, 33.902], // Buena Park NW (south of Norwalk; covers Beach Blvd north to Malvern/Stage)
    [-117.978, 33.902], // Buena Park NE / Fullerton W (south of La Mirada)
    [-117.977, 33.947], // La Habra NW (east of Whittier)
    [-117.775, 33.948], // Brea NE (west of Chino Hills)
    [-117.78, 33.918], // Brea / Yorba Linda N (south of Chino Hills)
    [-117.68, 33.91], // Yorba Linda NE (west of Chino Hills / Corona)
    [-117.673, 33.868], // Santa Ana Canyon / OC-Riverside border (west of Corona)
    [-117.56, 33.74], // Santa Ana Mountains / Silverado E (west of Corona)
    [-117.49, 33.54], // Rancho Mission Viejo E
    [-117.57, 33.385], // San Clemente SE (north of Camp Pendleton)
    [-117.67, 33.385], // San Clemente coast SW
    [-117.85, 33.53], // Laguna Beach coast
    [-118.02, 33.63], // Huntington Beach coast
    [-118.12, 33.72], // Close ring
  ],
};

/**
 * Canonical ray-casting point-in-polygon check taking `(lat, lng)` against a `[lon, lat]` polygon ring.
 */
export function isPointInPolygon(
  lat: number,
  lng: number,
  polygon: GeoPolygon,
): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (polygon.length < 3) return true;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const yi = polygon[i][1];
    const xj = polygon[j][0];
    const yj = polygon[j][1];
    const intersects =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function isNycRegionPreset(
  region: OvertureRegionPreset | 'custom_bbox' | undefined,
): boolean {
  return (
    region === 'nyc' ||
    region === 'nyc_manhattan' ||
    region === 'nyc_brooklyn' ||
    region === 'nyc_queens' ||
    region === 'nyc_bronx' ||
    region === 'nyc_staten_island'
  );
}

export function getNycBoroughForPreset(
  region: OvertureRegionPreset | 'custom_bbox' | undefined,
): NycBorough | undefined {
  switch (region) {
    case 'nyc_manhattan':
      return 'manhattan';
    case 'nyc_brooklyn':
      return 'brooklyn';
    case 'nyc_queens':
      return 'queens';
    case 'nyc_bronx':
      return 'bronx';
    case 'nyc_staten_island':
      return 'staten_island';
    default:
      return undefined;
  }
}

/**
 * Checks whether a 5-digit USPS ZIP belongs to New York City's 5 boroughs
 * (or a specific borough when specified). Disjoint from New Jersey (07xxx-08xxx),
 * Westchester County (105xx-108xx), and Nassau County (11001-11003, 11010-11099, 115xx).
 */
export function isNycFiveBoroughZip(
  rawZip: string | null | undefined,
  borough?: NycBorough,
): boolean {
  if (!rawZip) return false;
  const match = rawZip.trim().match(/^(\d{5})/);
  if (!match) return false;
  const n = Number(match[1]);

  const inManhattan = n >= 10001 && n <= 10292;
  const inStatenIsland = n >= 10301 && n <= 10314;
  const inBronx = n >= 10451 && n <= 10475;
  const inBrooklyn = n >= 11201 && n <= 11256;
  const inQueens =
    (n >= 11101 && n <= 11109) ||
    (n >= 11351 && n <= 11386) ||
    (n >= 11411 && n <= 11499) ||
    (n >= 11691 && n <= 11697) ||
    n === 11004 ||
    n === 11005;

  if (!borough) {
    return inManhattan || inStatenIsland || inBronx || inBrooklyn || inQueens;
  }
  switch (borough) {
    case 'manhattan':
      return inManhattan;
    case 'staten_island':
      return inStatenIsland;
    case 'bronx':
      return inBronx;
    case 'brooklyn':
      return inBrooklyn;
    case 'queens':
      return inQueens;
  }
}

export function getNycBoroughFromZip(
  rawZip: string | null | undefined,
): NycBorough | null {
  if (isNycFiveBoroughZip(rawZip, 'manhattan')) return 'manhattan';
  if (isNycFiveBoroughZip(rawZip, 'brooklyn')) return 'brooklyn';
  if (isNycFiveBoroughZip(rawZip, 'queens')) return 'queens';
  if (isNycFiveBoroughZip(rawZip, 'bronx')) return 'bronx';
  if (isNycFiveBoroughZip(rawZip, 'staten_island')) return 'staten_island';
  return null;
}

// Simplified 5-borough polygons ([lng, lat]) traced along the Hudson River, Kill Van Kull,
// Arthur Kill, Bronx-Westchester city line, and Queens-Nassau border. Used as Layer 3 fallback
// when an Overture POI lacks a 5-digit ZIP code so NJ/Westchester/Nassau spillover cannot sneak in.
const NYC_BOROUGH_POLYGONS: Record<NycBorough, GeoPolygon> = {
  staten_island: [
    [-74.258, 40.505],
    [-74.249, 40.525],
    [-74.236, 40.553],
    [-74.205, 40.585],
    [-74.202, 40.625],
    [-74.188, 40.642],
    [-74.142, 40.645],
    [-74.088, 40.648],
    [-74.06, 40.646],
    [-74.05, 40.606],
    [-74.065, 40.578],
    [-74.115, 40.54],
    [-74.195, 40.51],
    [-74.248, 40.494],
  ],
  manhattan: [
    [-74.022, 40.686],
    [-74.022, 40.703],
    [-74.016, 40.725],
    [-74.012, 40.748],
    [-74.004, 40.768],
    [-73.991, 40.79],
    [-73.968, 40.825],
    [-73.952, 40.852],
    [-73.93, 40.878],
    [-73.908, 40.879],
    [-73.911, 40.872],
    [-73.931, 40.835],
    [-73.93, 40.808],
    [-73.916, 40.792],
    [-73.938, 40.774],
    [-73.946, 40.76],
    [-73.962, 40.745],
    [-73.97, 40.72],
    [-73.974, 40.708],
    [-73.995, 40.702],
    [-74.012, 40.686],
  ],
  brooklyn: [
    [-74.043, 40.608],
    [-74.022, 40.655],
    [-74.021, 40.675],
    [-74.015, 40.682],
    [-73.998, 40.703],
    [-73.966, 40.714],
    [-73.962, 40.737],
    [-73.922, 40.718],
    [-73.896, 40.692],
    [-73.86, 40.678],
    [-73.856, 40.65],
    [-73.88, 40.605],
    [-73.935, 40.576],
    [-74.01, 40.57],
    [-74.038, 40.595],
  ],
  queens: [
    [-73.962, 40.738],
    [-73.961, 40.747],
    [-73.946, 40.761],
    [-73.928, 40.785],
    [-73.885, 40.788],
    [-73.845, 40.798],
    [-73.79, 40.801],
    [-73.748, 40.782],
    [-73.735, 40.774],
    [-73.719, 40.768],
    [-73.7, 40.749],
    [-73.703, 40.735],
    [-73.721, 40.722],
    [-73.728, 40.712],
    [-73.728, 40.705],
    [-73.726, 40.68],
    [-73.727, 40.658],
    [-73.747, 40.642],
    [-73.755, 40.62],
    [-73.748, 40.606],
    [-73.742, 40.594],
    [-73.815, 40.578],
    [-73.94, 40.541],
    [-73.92, 40.568],
    [-73.856, 40.65],
    [-73.86, 40.678],
    [-73.896, 40.692],
    [-73.922, 40.718],
  ],
  bronx: [
    [-73.93, 40.808],
    [-73.931, 40.835],
    [-73.912, 40.873],
    [-73.928, 40.88],
    [-73.912, 40.914],
    [-73.865, 40.905],
    [-73.849, 40.9075],
    [-73.835, 40.892],
    [-73.816, 40.883],
    [-73.782, 40.882],
    [-73.765, 40.84],
    [-73.79, 40.806],
    [-73.875, 40.8],
    [-73.916, 40.793],
  ],
};

export function isPointInNycFiveBoroughs(
  lat: number,
  lng: number,
  borough?: NycBorough,
): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (borough) {
    return isPointInPolygon(lat, lng, NYC_BOROUGH_POLYGONS[borough]);
  }
  return (
    isPointInPolygon(lat, lng, NYC_BOROUGH_POLYGONS.manhattan) ||
    isPointInPolygon(lat, lng, NYC_BOROUGH_POLYGONS.brooklyn) ||
    isPointInPolygon(lat, lng, NYC_BOROUGH_POLYGONS.queens) ||
    isPointInPolygon(lat, lng, NYC_BOROUGH_POLYGONS.bronx) ||
    isPointInPolygon(lat, lng, NYC_BOROUGH_POLYGONS.staten_island)
  );
}

const US_ZIP3_STATE_RANGES: ReadonlyArray<readonly [number, number, string]> = [
  [10, 27, 'MA'],
  [28, 29, 'RI'],
  [30, 38, 'NH'],
  [39, 49, 'ME'],
  [50, 59, 'VT'],
  [60, 69, 'CT'],
  [70, 89, 'NJ'],
  [100, 149, 'NY'],
  [150, 196, 'PA'],
  [197, 199, 'DE'],
  [200, 205, 'DC'],
  [206, 219, 'MD'],
  [220, 246, 'VA'],
  [247, 268, 'WV'],
  [270, 289, 'NC'],
  [290, 299, 'SC'],
  [300, 319, 'GA'],
  [320, 349, 'FL'],
  [350, 369, 'AL'],
  [370, 385, 'TN'],
  [386, 397, 'MS'],
  [400, 427, 'KY'],
  [430, 459, 'OH'],
  [460, 479, 'IN'],
  [480, 499, 'MI'],
  [500, 528, 'IA'],
  [530, 549, 'WI'],
  [550, 567, 'MN'],
  [570, 577, 'SD'],
  [580, 588, 'ND'],
  [590, 599, 'MT'],
  [600, 629, 'IL'],
  [630, 658, 'MO'],
  [660, 679, 'KS'],
  [680, 693, 'NE'],
  [700, 714, 'LA'],
  [716, 729, 'AR'],
  [730, 749, 'OK'],
  [750, 799, 'TX'],
  [800, 816, 'CO'],
  [820, 831, 'WY'],
  [832, 838, 'ID'],
  [840, 847, 'UT'],
  [850, 865, 'AZ'],
  [870, 884, 'NM'],
  [889, 898, 'NV'],
  [900, 961, 'CA'],
  [967, 968, 'HI'],
  [970, 979, 'OR'],
  [980, 994, 'WA'],
  [995, 999, 'AK'],
];

// Unambiguous NYC borough/neighborhood postal cities safe for coordinate-less fallback
// (CA/other-state-overlapping names like WOODSIDE, GLENDALE, CORONA, ASTORIA, FLUSHING,
// HOLLIS, ROSEDALE are strictly gated on NY coordinates or ZIP).
const NYC_KNOWN_CITIES = new Set([
  'NEW YORK',
  'MANHATTAN',
  'BROOKLYN',
  'QUEENS',
  'BRONX',
  'THE BRONX',
  'STATEN ISLAND',
  'LONG ISLAND CITY',
  'JACKSON HEIGHTS',
  'ELMHURST',
  'FOREST HILLS',
  'JAMAICA',
  'SUNNYSIDE',
  'BAYSIDE',
  'RIDGEWOOD',
  'REGO PARK',
  'OZONE PARK',
  'RICHMOND HILL',
  'WOODHAVEN',
  'FRESH MEADOWS',
  'WHITESTONE',
  'COLLEGE POINT',
  'FAR ROCKAWAY',
  'ROCKAWAY PARK',
  'HOWARD BEACH',
  'KEW GARDENS',
  'MASPETH',
  'MIDDLE VILLAGE',
  'LITTLE NECK',
  'DOUGLASTON',
  'OAKLAND GARDENS',
  'QUEENS VILLAGE',
  'CAMBRIA HEIGHTS',
  'SOUTH OZONE PARK',
  'SOUTH RICHMOND HILL',
  'SPRINGFIELD GARDENS',
  'SAINT ALBANS',
  'ST ALBANS',
  'BELLEROSE',
  'GLEN OAKS',
]);

// Queens/NYC postal cities that overlap CA/other states or represent shoreline neighborhoods —
// only resolve to 'NY' when finite NY coordinates (or a NY ZIP) confirm NY.
const NYC_NY_COORDS_ONLY_CITIES = new Set([
  'WOODSIDE',
  'GLENDALE',
  'CORONA',
  'ASTORIA',
  'FLUSHING',
  'HOLLIS',
  'ROSEDALE',
  'EAST ELMHURST',
  'ARVERNE',
  'ROCKAWAY BEACH',
  'BREEZY POINT',
  'BROAD CHANNEL',
  'LAURELTON',
]);

/**
 * Infers a 2-letter US state code from a 5-digit ZIP code.
 */
export function inferUsStateFromPostalCode(
  postalCode: string | null | undefined,
): string | null {
  if (!postalCode) return null;
  const match = postalCode.trim().match(/^(\d{5})/);
  if (!match) return null;
  const zip5 = match[1];
  if (zip5 === '00501' || zip5 === '00544' || zip5 === '06390') return 'NY';
  const zip3 = Number(zip5.slice(0, 3));
  for (const [lo, hi, st] of US_ZIP3_STATE_RANGES) {
    if (zip3 >= lo && zip3 <= hi) return st;
  }
  return null;
}

/**
 * Resolves a 2-letter US state code for a restaurant record using:
 * 1. Valid 5-digit US postal code,
 * 2. Finite (lat, lng) coordinates (NYC 5-borough polygon / NY-coords city check -> 'NY', CA bounds -> 'CA'),
 * 3. Coordinate-less fallback to unambiguous NYC cities or legacy SCC DEH source.
 */
export function resolveRestaurantState(restaurant: {
  postal_code?: string | null;
  city?: string | null;
  lat?: number | null;
  lng?: number | null;
  source?: string | null;
}): string {
  const fromZip = inferUsStateFromPostalCode(restaurant.postal_code);
  if (fromZip) return fromZip;

  const cityUpper = (restaurant.city ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  const hasCoords =
    typeof restaurant.lat === 'number' &&
    Number.isFinite(restaurant.lat) &&
    typeof restaurant.lng === 'number' &&
    Number.isFinite(restaurant.lng);

  if (hasCoords) {
    const lat = restaurant.lat as number;
    const lng = restaurant.lng as number;
    if (isPointInNycFiveBoroughs(lat, lng)) {
      return 'NY';
    }
    const nycBox = OVERTURE_REGION_PRESETS.nyc;
    if (
      lat >= nycBox.minLat &&
      lat <= nycBox.maxLat &&
      lng >= nycBox.minLon &&
      lng <= nycBox.maxLon &&
      cityUpper &&
      (NYC_KNOWN_CITIES.has(cityUpper) || NYC_NY_COORDS_ONLY_CITIES.has(cityUpper))
    ) {
      return 'NY';
    }
    if (lat >= 32.5 && lat <= 42.1 && lng >= -124.5 && lng <= -114.1) {
      return 'CA';
    }
    if (restaurant.source === 'scc_deh') return 'CA';
    return '';
  }

  if (cityUpper && NYC_KNOWN_CITIES.has(cityUpper)) {
    return 'NY';
  }
  if (restaurant.source === 'scc_deh') return 'CA';
  return '';
}

export function isOvertureRegionPreset(raw: string): raw is OvertureRegionPreset {
  return Object.prototype.hasOwnProperty.call(OVERTURE_REGION_PRESETS, raw);
}

/**
 * Parses a `--bbox <minLng,minLat,maxLng,maxLat>` CLI value into a validated BboxSpec.
 */
export function parseBboxString(raw: string): BboxSpec {
  const parts = raw
    .split(',')
    .map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Invalid --bbox "${raw}". Expected 4 comma-separated numbers: minLng,minLat,maxLng,maxLat`,
    );
  }
  const [minLon, minLat, maxLon, maxLat] = parts;
  if (
    minLon < -180 ||
    maxLon > 180 ||
    minLat < -90 ||
    maxLat > 90 ||
    minLon >= maxLon ||
    minLat >= maxLat
  ) {
    throw new Error(
      `Invalid --bbox "${raw}". Require -180 <= minLng < maxLng <= 180 and -90 <= minLat < maxLat <= 90`,
    );
  }
  return { minLon, minLat, maxLon, maxLat };
}

export const config = {
  projectRoot: PROJECT_ROOT,
  dataDir: path.join(PROJECT_ROOT, 'data'),
  dbPath: process.env.INDEXER_DB_PATH
    ? path.resolve(process.env.INDEXER_DB_PATH)
    : path.join(PROJECT_ROOT, 'data', 'menus.db'),
  cacheDir: path.join(PROJECT_ROOT, 'data', 'cache'),
  reportsDir: path.join(PROJECT_ROOT, 'reports'),
  exportsDir: path.join(PROJECT_ROOT, 'exports'),

  // AWS Bedrock
  awsRegion: process.env.AWS_REGION || 'us-west-2',
  bedrockModelId: process.env.BEDROCK_MODEL_ID || 'us.amazon.nova-2-lite-v1:0',
  bedrockTimeoutMs: envNumber('BEDROCK_TIMEOUT_MS', 45_000, 5_000),
  bedrockServiceTier: (parseBedrockServiceTier(process.env.BEDROCK_SERVICE_TIER) ??
    'default') as BedrockServiceTier,

  // AWS Bedrock Batch Inference (50% off token pricing via S3 JSONL + Converse invocation)
  bedrockBatchModelId:
    process.env.BEDROCK_BATCH_MODEL_ID ||
    process.env.BEDROCK_MODEL_ID ||
    'us.amazon.nova-2-lite-v1:0',
  bedrockBatchS3Bucket:
    (process.env.BEDROCK_BATCH_S3_BUCKET || 'dishmap-menu-index-236553837104').trim(),
  bedrockBatchS3Prefix:
    (process.env.BEDROCK_BATCH_S3_PREFIX || 'batch-extract').trim().replace(/^\/+|\/+$/g, ''),
  bedrockBatchRoleArn: (process.env.BEDROCK_BATCH_ROLE_ARN || '').trim(),
  bedrockBatchMinRecords: envNumber('BEDROCK_BATCH_MIN_RECORDS', 100, 1),
  bedrockBatchMaxRecordsPerJob: envNumber(
    'BEDROCK_BATCH_MAX_RECORDS_PER_JOB',
    50_000,
    100,
  ),
  bedrockBatchMaxBytesPerFile: envNumber(
    'BEDROCK_BATCH_MAX_BYTES_PER_FILE',
    800_000_000,
    1_000_000,
  ),
  bedrockBatchTimeoutHours: envNumber('BEDROCK_BATCH_TIMEOUT_HOURS', 24, 24),
  bedrockBatchPollIntervalSec: envNumber(
    'BEDROCK_BATCH_POLL_INTERVAL_SEC',
    30,
    1,
  ),

  // Cohere Multilingual v3 int8 embeddings (Track 2)
  cohereEmbedModelId:
    process.env.COHERE_EMBED_MODEL_ID || 'cohere.embed-multilingual-v3',
  cohereEmbedUsdPer1M: envNumber('COHERE_EMBED_USD_PER_1M', 0.10, 0),
  embedBatchSize: Math.min(96, envNumber('EMBED_BATCH_SIZE', 96, 1)),
  embedBatchDelayMs: envNumber('EMBED_BATCH_DELAY_MS', 3000, 0),
  // Amazon Nova 2 Lite approximate on-demand pricing (USD per 1M tokens)
  // Used for run_metrics tracking & hard budget cap enforcement.
  novaInputUsdPer1M: envNumber('NOVA_INPUT_USD_PER_1M', 0.30, 0),
  novaOutputUsdPer1M: envNumber('NOVA_OUTPUT_USD_PER_1M', 2.50, 0),
  novaBatchDiscount: envNumber('NOVA_BATCH_DISCOUNT', 0.5, 0),
  novaFlexDiscount: envNumber('NOVA_FLEX_DISCOUNT', 0.5, 0),
  novaGlobalModelDiscount: envNumber('NOVA_GLOBAL_MODEL_DISCOUNT', 0.9, 0),
  novaGroundingUsdPerRequest: envNumber('NOVA_GROUNDING_USD_PER_REQ', 0.005, 0),
  maxBudgetUsd: envNumber('MAX_BUDGET_USD', 150, 0.1),

  // Optional Tier 4 SerpApi Google Place Menu + Google Maps Photos backfill (opt-in, quota-capped)
  serpApiKey: (process.env.SERPAPI_API_KEY || '').trim(),
  serpApiTimeoutMs: envNumber('SERPAPI_TIMEOUT_MS', 15_000, 3_000),
  maxSerpApiCalls: envNumber('MAX_SERPAPI_CALLS', 50, 0),

  // Seed & Overture Maps
  sccSocrataUrl: 'https://data.sccgov.org/resource/vuw7-jmjk.json',
  overtureRelease: process.env.OVERTURE_RELEASE || '2026-12-16.0',
  overtureSeedMinConfidence: envNumber('OVERTURE_SEED_MIN_CONFIDENCE', 0.75, 0),
  // San Jose pilot bounding box
  sanJoseBbox: {
    minLon: -122.06,
    maxLon: -121.65,
    minLat: 37.18,
    maxLat: 37.47,
  },
  // Full Santa Clara County bounding box (Palo Alto / Mountain View / Sunnyvale / Cupertino / SJ / Milpitas / Morgan Hill / Gilroy)
  santaClaraBbox: OVERTURE_REGION_PRESETS.scc,

  // Crawl & politeness guardrails
  userAgent:
    process.env.CRAWLER_USER_AGENT ||
    'BayAreaMenuIndexer/0.1 (+https://local-pilot.invalid; polite menu indexer)',
  browserUserAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  fetchTimeoutMs: envNumber('FETCH_TIMEOUT_MS', 12_000, 2_000),
  playwrightTimeoutMs: envNumber('PLAYWRIGHT_TIMEOUT_MS', 22_000, 5_000),
  crawlRestaurantDeadlineMs: envNumber('CRAWL_RESTAURANT_DEADLINE_MS', 90_000, 15_000),
  resolveConcurrency: envNumber('RESOLVE_CONCURRENCY', 6, 1),
  groundingConcurrency: envNumber('GROUNDING_CONCURRENCY', 3, 1),
  groundingMinDelayMs: envNumber('GROUNDING_MIN_DELAY_MS', 0, 0),
  groundingMaxRetries: envNumber('GROUNDING_MAX_RETRIES', 6, 0),
  crawlConcurrency: envNumber('CRAWL_CONCURRENCY', 8, 1),
  playwrightConcurrency: envNumber('PLAYWRIGHT_CONCURRENCY', 3, 1),
  playwrightRecycleEveryPages: envNumber('PLAYWRIGHT_RECYCLE_EVERY', 100, 10),
  extractConcurrency: envNumber('EXTRACT_CONCURRENCY', 4, 1),
  domainMinDelayMs: envNumber('DOMAIN_MIN_DELAY_MS', 1500, 0),
  maxHtmlBytes: envNumber('MAX_HTML_BYTES', 2_500_000, 100_000),
  maxMediaBytes: envNumber('MAX_MEDIA_BYTES', 25_000_000, 500_000),
  bedrockInlineMediaCapBytes: 4_200_000, // Stay safely below 4.5MB Bedrock inline limit
  minMenuImageBytes: 35_000,
  keepMediaCache: envBool('KEEP_MEDIA_CACHE', false),
  backupsDir: path.join(PROJECT_ROOT, 'data', 'backups'),
  maxRollingBackups: envNumber('MAX_ROLLING_BACKUPS', 3, 1),

  // Exhaustive multi-page & OCR caps (per settled spec)
  maxMenuPagesPerRestaurant: envNumber('MAX_MENU_PAGES_PER_RESTAURANT', 10, 1),
  maxOcrPagesPerRestaurant: envNumber('MAX_OCR_PAGES_PER_RESTAURANT', 25, 1),
  chromiumExecutablePath: detectChromiumPath(),
} as const;

export function ensureRuntimeDirs(): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.cacheDir, { recursive: true });
  fs.mkdirSync(config.backupsDir, { recursive: true });
  fs.mkdirSync(config.reportsDir, { recursive: true });
  fs.mkdirSync(config.exportsDir, { recursive: true });
}

export interface BedrockCostOptions {
  serviceTier?: BedrockServiceTier;
  batch?: boolean;
  modelId?: string;
}

export function getNovaPricingMultiplier(options?: BedrockCostOptions): number {
  let multiplier = 1.0;
  if (options?.batch) {
    multiplier *= config.novaBatchDiscount;
  } else if (options?.serviceTier === 'flex') {
    multiplier *= config.novaFlexDiscount;
  }
  const modelId = options?.modelId?.trim().toLowerCase() ?? '';
  if (modelId.startsWith('global.')) {
    multiplier *= config.novaGlobalModelDiscount;
  }
  return multiplier;
}

export function estimateBedrockCostUsd(
  inputTokens: number,
  outputTokens: number,
  groundingCalls = 0,
  options?: BedrockCostOptions,
): number {
  const multiplier = getNovaPricingMultiplier(options);
  const tokenCost =
    ((Math.max(0, inputTokens) / 1_000_000) * config.novaInputUsdPer1M +
      (Math.max(0, outputTokens) / 1_000_000) * config.novaOutputUsdPer1M) *
    multiplier;
  return tokenCost + Math.max(0, groundingCalls) * config.novaGroundingUsdPerRequest;
}

export function estimateBedrockBatchCostUsd(
  inputTokens: number,
  outputTokens: number,
  modelId?: string,
): number {
  return estimateBedrockCostUsd(inputTokens, outputTokens, 0, {
    batch: true,
    modelId,
  });
}

export function estimateEmbedCostUsd(embedTokens: number): number {
  return (Math.max(0, embedTokens) / 1_000_000) * config.cohereEmbedUsdPer1M;
}
