import type { GeocodeResult } from '../../../shared/types.js';
import type { DishCacheStore } from '../db/cache.js';
import {
  BAY_AREA_BOUNDS,
  BAY_AREA_PRESETS,
  isWithinBayArea,
} from '../utils/geo.js';
import { normalizeText } from '../utils/text.js';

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
