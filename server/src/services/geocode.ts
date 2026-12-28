import type { BayAreaPreset, GeocodeResult } from '../../../shared/types.js';
import type { DishCacheStore } from '../db/cache.js';
import { normalizeText } from '../utils/text.js';

/**
 * Rough SF Bay Area bounding box (South Bay through North Bay / East Bay).
 */
const BAY_AREA_BOUNDS = {
  minLat: 36.98,
  maxLat: 38.55,
  minLng: -122.65,
  maxLng: -121.45,
};

function isWithinBayArea(lat: number, lng: number): boolean {
  return (
    lat >= BAY_AREA_BOUNDS.minLat &&
    lat <= BAY_AREA_BOUNDS.maxLat &&
    lng >= BAY_AREA_BOUNDS.minLng &&
    lng <= BAY_AREA_BOUNDS.maxLng
  );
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

interface NominatimItem {
  display_name: string;
  lat: string;
  lon: string;
}

/**
 * Resolves a Bay Area city, neighborhood, ZIP code, or street address to coordinates.
 * Checks Bay Area presets -> cache -> OpenStreetMap Nominatim (free, no key).
 */
export async function geocodeLocation(
  query: string,
  cache: DishCacheStore,
): Promise<GeocodeResult | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  const norm = normalizeText(trimmed);

  // 1. Instant match against Bay Area presets
  const preset = BAY_AREA_PRESETS.find((p) => {
    const shortNorm = normalizeText(p.shortLabel);
    const fullNorm = normalizeText(p.label);
    return (
      norm === shortNorm ||
      norm === fullNorm ||
      (norm === 'sf' && p.id === 'san-francisco') ||
      (norm === 'sj' && p.id === 'san-jose') ||
      (norm === 'mtv' && p.id === 'mountain-view')
    );
  });

  if (preset) {
    return {
      displayName: preset.label,
      lat: preset.lat,
      lng: preset.lng,
      isBayArea: true,
    };
  }

  // 2. Check cache
  const cached = await cache.getGeocode(trimmed);
  if (cached) return cached;

  // 3. Query OpenStreetMap Nominatim biased toward SF Bay Area
  const searchQuery = trimmed.toLowerCase().includes('ca')
    ? trimmed
    : `${trimmed}, California`;

  const viewbox = `${BAY_AREA_BOUNDS.minLng},${BAY_AREA_BOUNDS.maxLat},${BAY_AREA_BOUNDS.maxLng},${BAY_AREA_BOUNDS.minLat}`;
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', searchQuery);
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', '3');
  url.searchParams.set('countrycodes', 'us');
  url.searchParams.set('viewbox', viewbox);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'BayAreaDishFinder/1.0 (local-personal-app)',
        Accept: 'application/json',
      },
    });
    clearTimeout(timer);

    if (!res.ok) return null;
    const items = (await res.json()) as NominatimItem[];
    if (!items || items.length === 0) return null;

    // Prefer a match inside the Bay Area if multiple returned
    const chosen =
      items.find((item) =>
        isWithinBayArea(Number.parseFloat(item.lat), Number.parseFloat(item.lon)),
      ) ?? items[0];

    const lat = Number.parseFloat(chosen.lat);
    const lng = Number.parseFloat(chosen.lon);

    // Trim verbose Nominatim display names to readable "Street/Neighborhood, City, CA"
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
