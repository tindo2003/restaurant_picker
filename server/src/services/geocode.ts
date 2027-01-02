import type {
  BayAreaPreset,
  GeocodeResult,
  LocalIndexBounds,
} from '../../../shared/types.js';
import type { DishCacheStore } from '../db/cache.js';
import { getLocalMenuIndex } from './localMenuIndex.js';
import { normalizeText } from '../utils/text.js';

const BAY_AREA_BOUNDS: LocalIndexBounds = {
  minLat: 36.98,
  maxLat: 38.55,
  minLng: -122.65,
  maxLng: -121.45,
};

const SUPPORTED_METRO_BOUNDS: LocalIndexBounds[] = [
  BAY_AREA_BOUNDS,
  // Greater Los Angeles & Orange County
  { minLat: 33.35, maxLat: 34.85, minLng: -119.0, maxLng: -117.45 },
  // New York City 5 Boroughs
  { minLat: 40.48, maxLat: 40.93, minLng: -74.27, maxLng: -73.68 },
];

function isWithinBounds(
  lat: number,
  lng: number,
  bounds: LocalIndexBounds,
): boolean {
  return (
    lat >= bounds.minLat &&
    lat <= bounds.maxLat &&
    lng >= bounds.minLng &&
    lng <= bounds.maxLng
  );
}

function isWithinBayArea(lat: number, lng: number): boolean {
  return isWithinBounds(lat, lng, BAY_AREA_BOUNDS);
}

export const BAY_AREA_PRESETS: BayAreaPreset[] = [
  { id: 'san-jose', label: 'San Jose, CA', shortLabel: 'San Jose', lat: 37.3382, lng: -121.8863 },
  { id: 'santa-clara', label: 'Santa Clara, CA', shortLabel: 'Santa Clara', lat: 37.3541, lng: -121.9552 },
  { id: 'milpitas', label: 'Milpitas, CA', shortLabel: 'Milpitas', lat: 37.4323, lng: -121.8996 },
  { id: 'sunnyvale', label: 'Sunnyvale, CA', shortLabel: 'Sunnyvale', lat: 37.3688, lng: -122.0363 },
  { id: 'mountain-view', label: 'Mountain View, CA', shortLabel: 'Mountain View', lat: 37.3861, lng: -122.0839 },
  { id: 'palo-alto', label: 'Palo Alto, CA', shortLabel: 'Palo Alto', lat: 37.4419, lng: -122.143 },
  { id: 'san-mateo', label: 'San Mateo, CA', shortLabel: 'San Mateo', lat: 37.563, lng: -122.3255 },
  { id: 'san-francisco', label: 'San Francisco, CA', shortLabel: 'San Francisco', lat: 37.7749, lng: -122.4194 },
  { id: 'oakland', label: 'Oakland, CA', shortLabel: 'Oakland', lat: 37.8044, lng: -122.2712 },
  { id: 'cupertino', label: 'Cupertino, CA', shortLabel: 'Cupertino', lat: 37.323, lng: -122.0322 },
  { id: 'fremont', label: 'Fremont, CA', shortLabel: 'Fremont', lat: 37.5485, lng: -121.9886 },
  { id: 'daly-city', label: 'Daly City, CA', shortLabel: 'Daly City', lat: 37.6879, lng: -122.4702 },
];

export const MULTI_REGION_LOOKUP_PRESETS: Array<
  BayAreaPreset & { aliases?: string[] }
> = [
  ...BAY_AREA_PRESETS.map((p) => ({
    ...p,
    aliases:
      p.id === 'san-francisco'
        ? ['sf']
        : p.id === 'san-jose'
          ? ['sj']
          : p.id === 'mountain-view'
            ? ['mtv']
            : undefined,
  })),
  // Greater Los Angeles
  { id: 'los-angeles', label: 'Los Angeles, CA', shortLabel: 'Los Angeles', lat: 34.0522, lng: -118.2437, aliases: ['la', 'dtla', 'downtown la'] },
  { id: 'santa-monica', label: 'Santa Monica, CA', shortLabel: 'Santa Monica', lat: 34.0195, lng: -118.4912 },
  { id: 'pasadena', label: 'Pasadena, CA', shortLabel: 'Pasadena', lat: 34.1478, lng: -118.1445 },
  { id: 'alhambra', label: 'Alhambra, CA', shortLabel: 'Alhambra', lat: 34.0953, lng: -118.127, aliases: ['sgv', 'san gabriel valley'] },
  { id: 'long-beach', label: 'Long Beach, CA', shortLabel: 'Long Beach', lat: 33.7701, lng: -118.1937 },
  // Orange County
  { id: 'irvine', label: 'Irvine, CA', shortLabel: 'Irvine', lat: 33.6846, lng: -117.8265, aliases: ['oc', 'orange county'] },
  { id: 'anaheim', label: 'Anaheim, CA', shortLabel: 'Anaheim', lat: 33.8366, lng: -117.9143 },
  { id: 'westminster', label: 'Westminster, CA', shortLabel: 'Westminster', lat: 33.7592, lng: -117.9897, aliases: ['little saigon', 'garden grove'] },
  { id: 'costa-mesa', label: 'Costa Mesa, CA', shortLabel: 'Costa Mesa', lat: 33.6411, lng: -117.9187 },
  // New York City
  { id: 'new-york', label: 'New York, NY', shortLabel: 'New York', lat: 40.7128, lng: -74.006, aliases: ['nyc', 'new york city'] },
  { id: 'manhattan', label: 'Manhattan, NY', shortLabel: 'Manhattan', lat: 40.758, lng: -73.9855, aliases: ['midtown', 'midtown manhattan'] },
  { id: 'brooklyn', label: 'Brooklyn, NY', shortLabel: 'Brooklyn', lat: 40.6782, lng: -73.9442, aliases: ['bk', 'williamsburg'] },
  { id: 'queens', label: 'Queens, NY', shortLabel: 'Queens', lat: 40.7282, lng: -73.7949 },
  { id: 'flushing', label: 'Flushing, Queens, NY', shortLabel: 'Flushing', lat: 40.7654, lng: -73.8318, aliases: ['flushing ny', 'flushing queens'] },
  { id: 'astoria', label: 'Astoria, Queens, NY', shortLabel: 'Astoria', lat: 40.7644, lng: -73.9235, aliases: ['astoria ny', 'astoria queens'] },
  { id: 'bronx', label: 'Bronx, NY', shortLabel: 'Bronx', lat: 40.8448, lng: -73.8648, aliases: ['the bronx'] },
  { id: 'staten-island', label: 'Staten Island, NY', shortLabel: 'Staten Island', lat: 40.5795, lng: -74.1502 },
];

interface NominatimItem {
  display_name: string;
  lat: string;
  lon: string;
  class?: string;
  type?: string;
  addresstype?: string;
  name?: string;
}

const PLACE_CLASSES = new Set(['place', 'boundary']);
const PLACE_TYPES = new Set([
  'city',
  'town',
  'village',
  'hamlet',
  'municipality',
  'administrative',
  'state',
  'country',
  'suburb',
  'neighbourhood',
  'neighborhood',
  'quarter',
  'borough',
  'county',
  'province',
  'region',
]);
const POI_CLASSES = new Set([
  'amenity',
  'shop',
  'tourism',
  'leisure',
  'building',
  'office',
  'craft',
  'healthcare',
  'highway',
]);

function looksLikePlaceQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || /\d/.test(trimmed)) return false;
  return trimmed.split(/\s+/).length <= 4;
}

function nominatimKind(item: NominatimItem): 'place' | 'poi' | 'other' {
  const cls = (item.class ?? '').toLowerCase();
  const type = (item.type ?? item.addresstype ?? '').toLowerCase();
  if (PLACE_CLASSES.has(cls) || PLACE_TYPES.has(type)) return 'place';
  if (POI_CLASSES.has(cls)) return 'poi';
  return 'other';
}

function nominatimPrimaryName(item: NominatimItem): string {
  return (item.name || item.display_name.split(',')[0] || '').trim();
}

function pickNominatimMatch(
  items: NominatimItem[],
  query: string,
  activeBounds: LocalIndexBounds[],
): NominatimItem | null {
  const parsed = items
    .map((item) => ({
      item,
      lat: Number.parseFloat(item.lat),
      lng: Number.parseFloat(item.lon),
      kind: nominatimKind(item),
      name: nominatimPrimaryName(item),
    }))
    .filter((row) => Number.isFinite(row.lat) && Number.isFinite(row.lng));
  if (parsed.length === 0) return null;

  const queryNorm = normalizeText(query);
  const placeQuery = looksLikePlaceQuery(query);
  const places = parsed.filter((row) => row.kind === 'place');
  const nonPoi = parsed.filter((row) => row.kind !== 'poi');

  let pool = parsed;
  if (placeQuery && places.length > 0) {
    pool = places;
  } else if (placeQuery && nonPoi.length > 0) {
    pool = nonPoi;
  } else if (
    placeQuery &&
    parsed.every((row) => row.kind === 'poi') &&
    !/\b(?:house|restaurant|cafe|grill|pho|kitchen|bistro|bar)\b/i.test(query)
  ) {
    return null;
  }

  const ranked = [...pool].sort((a, b) => {
    const aExact = normalizeText(a.name) === queryNorm ? 1 : 0;
    const bExact = normalizeText(b.name) === queryNorm ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    const aActive = activeBounds.some((bounds) =>
      isWithinBounds(a.lat, a.lng, bounds),
    )
      ? 1
      : 0;
    const bActive = activeBounds.some((bounds) =>
      isWithinBounds(b.lat, b.lng, bounds),
    )
      ? 1
      : 0;
    if (aActive !== bActive) return bActive - aActive;
    const aMetro = SUPPORTED_METRO_BOUNDS.some((bounds) =>
      isWithinBounds(a.lat, a.lng, bounds),
    )
      ? 1
      : 0;
    const bMetro = SUPPORTED_METRO_BOUNDS.some((bounds) =>
      isWithinBounds(b.lat, b.lng, bounds),
    )
      ? 1
      : 0;
    return bMetro - aMetro;
  });

  return ranked[0]?.item ?? null;
}

export interface GeocodeLocationOptions {
  fetchFn?: typeof fetch;
  activeBounds?: LocalIndexBounds[];
}

/**
 * Resolves a US city, neighborhood, ZIP code, or street address to coordinates.
 * Checks multi-region presets -> cache -> OpenStreetMap Nominatim (free, no key),
 * preferring matches inside active loaded shards and supported metros without
 * hardcoding a California suffix.
 */
export async function geocodeLocation(
  query: string,
  cache: DishCacheStore,
  options: GeocodeLocationOptions = {},
): Promise<GeocodeResult | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  const norm = normalizeText(trimmed);

  // 1. Instant match against multi-region metro presets
  const preset = MULTI_REGION_LOOKUP_PRESETS.find((p) => {
    const shortNorm = normalizeText(p.shortLabel);
    const fullNorm = normalizeText(p.label);
    return (
      norm === shortNorm ||
      norm === fullNorm ||
      Boolean(p.aliases?.some((a) => normalizeText(a) === norm))
    );
  });

  if (preset) {
    return {
      displayName: preset.label,
      lat: preset.lat,
      lng: preset.lng,
      isBayArea: isWithinBayArea(preset.lat, preset.lng),
    };
  }

  // 2. Check cache
  const cached = await cache.getGeocode(trimmed);
  if (cached) return cached;

  // 3. Query OpenStreetMap Nominatim without forcing ", California" or US-only POIs.
  // Place names such as "Hanoi" must resolve to the city, not a US business.
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', trimmed);
  url.searchParams.set('format', 'json');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('limit', '8');

  const fetchImpl = options.fetchFn ?? fetch;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetchImpl(url.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'DishMapFinder/1.0 (local-personal-app)',
        Accept: 'application/json',
      },
    });
    clearTimeout(timer);

    if (!res.ok) return null;
    const items = (await res.json()) as NominatimItem[];
    if (!items || items.length === 0) return null;

    // Prefer a match inside any active loaded shard first, then supported metros (Bay Area / LA / OC / NYC)
    let activeBounds = options.activeBounds;
    if (!activeBounds) {
      try {
        activeBounds = (getLocalMenuIndex().getStatus().shards ?? [])
          .filter((s) => s.enabled && s.bounds)
          .map((s) => s.bounds!);
      } catch {
        activeBounds = [];
      }
    }

    const chosen = pickNominatimMatch(items, trimmed, activeBounds ?? []);
    if (!chosen) return null;

    const lat = Number.parseFloat(chosen.lat);
    const lng = Number.parseFloat(chosen.lon);

    // Trim verbose Nominatim display names to readable "Street/Neighborhood, City, State"
    const parts = chosen.display_name.split(',').map((s) => s.trim());
    const shortDisplay = parts.slice(0, Math.min(3, parts.length)).join(', ');

    const result: GeocodeResult = {
      displayName: shortDisplay,
      lat,
      lng,
      isBayArea: isWithinBayArea(lat, lng),
    };

    await cache.setGeocode(trimmed, result);
    return result;
  } catch (error) {
    console.warn('[geocode] Nominatim lookup failed:', (error as Error).message);
    return null;
  }
}
