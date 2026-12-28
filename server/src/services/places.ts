import type { DishExpansion, PriceLevel } from '../../../shared/types.js';
import { config } from '../config.js';
import type { CachedPlace, CachedPlaceReview, DishCacheStore } from '../db/cache.js';
import { haversineMiles, milesToMeters } from '../utils/geo.js';

export interface CandidatePlace extends CachedPlace {
  distanceMiles: number;
  isDirectDishHit: boolean;
}

interface GooglePlaceApiItem {
  id: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude: number; longitude: number };
  rating?: number;
  userRatingCount?: number;
  priceLevel?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text?: string };
  currentOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
  };
  regularOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
  };
  reviews?: Array<{
    text?: { text?: string };
    publishTime?: string;
    authorAttribution?: { displayName?: string };
  }>;
}

// Strict FieldMask: Enterprise + Atmosphere (1,000 free calls/mo).
// Explicitly excludes `places.photos` so we never trigger per-photo billing.
const PLACES_FIELD_MASK = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.location',
  'places.rating',
  'places.userRatingCount',
  'places.priceLevel',
  'places.websiteUri',
  'places.googleMapsUri',
  'places.primaryTypeDisplayName',
  'places.currentOpeningHours',
  'places.regularOpeningHours',
  'places.reviews',
].join(',');

function mapPriceLevel(raw?: string): PriceLevel {
  switch (raw) {
    case 'PRICE_LEVEL_INEXPENSIVE':
      return '$';
    case 'PRICE_LEVEL_MODERATE':
      return '$$';
    case 'PRICE_LEVEL_EXPENSIVE':
      return '$$$';
    case 'PRICE_LEVEL_VERY_EXPENSIVE':
      return '$$$$';
    default:
      return null;
  }
}

function extractCityFromAddress(address: string): string {
  const parts = address.split(',').map((p) => p.trim());
  if (parts.length >= 3) return parts[parts.length - 3];
  if (parts.length === 2) return parts[0];
  return 'Bay Area';
}

function extractTodayHours(
  weekdayDescriptions?: string[],
): string | null {
  if (!weekdayDescriptions || weekdayDescriptions.length === 0) return null;
  // JS getDay(): 0 = Sunday, 1 = Monday ... Google weekdayDescriptions starts on Monday (index 0)
  const jsDay = new Date().getDay();
  const googleIdx = jsDay === 0 ? 6 : jsDay - 1;
  const line = weekdayDescriptions[googleIdx];
  if (!line) return null;
  const colon = line.indexOf(':');
  return colon !== -1 ? line.slice(colon + 1).trim() : line;
}

function toCachedPlace(item: GooglePlaceApiItem): CachedPlace | null {
  if (!item.id || !item.displayName?.text || !item.location) return null;

  const hours = item.currentOpeningHours ?? item.regularOpeningHours;
  const reviews: CachedPlaceReview[] = (item.reviews ?? [])
    .filter((r) => Boolean(r.text?.text))
    .map((r) => ({
      text: r.text!.text!,
      publishTime: r.publishTime ?? null,
      authorName: r.authorAttribution?.displayName ?? null,
    }));

  const address = item.formattedAddress ?? '';
  return {
    placeId: item.id,
    name: item.displayName.text,
    address,
    city: extractCityFromAddress(address),
    lat: item.location.latitude,
    lng: item.location.longitude,
    rating: typeof item.rating === 'number' ? item.rating : null,
    ratingCount: item.userRatingCount ?? 0,
    priceLevel: mapPriceLevel(item.priceLevel),
    isOpenNow: typeof hours?.openNow === 'boolean' ? hours.openNow : null,
    todayHours: extractTodayHours(hours?.weekdayDescriptions),
    websiteUri: item.websiteUri ?? null,
    googleMapsUri:
      item.googleMapsUri ??
      `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(item.id)}`,
    cuisineLabel: item.primaryTypeDisplayName?.text ?? 'Restaurant',
    reviews,
    updatedAt: Date.now(),
  };
}

async function runTextSearch(
  textQuery: string,
  lat: number,
  lng: number,
  radiusMiles: number,
): Promise<GooglePlaceApiItem[]> {
  if (!config.googlePlacesApiKey) return [];

  const radiusMeters = Math.min(50000, Math.max(500, milesToMeters(radiusMiles)));
  const response = await fetch(
    'https://places.googleapis.com/v1/places:searchText',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': config.googlePlacesApiKey,
        'X-Goog-FieldMask': PLACES_FIELD_MASK,
      },
      body: JSON.stringify({
        textQuery,
        maxResultCount: 20,
        locationBias: {
          circle: {
            center: { latitude: lat, longitude: lng },
            radius: radiusMeters,
          },
        },
      }),
    },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Google Places Text Search failed (${response.status}): ${body.slice(0, 200)}`,
    );
  }

  const data = (await response.json()) as { places?: GooglePlaceApiItem[] };
  return data.places ?? [];
}

/**
 * Ranks candidates per user spec:
 * 1. Direct Places dish hits first (sorted by distance + rating blend)
 * 2. Remaining nearby cuisine candidates ranked by balanced distance + rating score
 */
export function rankCandidates(
  candidates: CandidatePlace[],
  radiusMiles: number,
): CandidatePlace[] {
  const maxDist = Math.max(radiusMiles, 1);

  const score = (c: CandidatePlace): number => {
    const proximityScore = 1 - Math.min(c.distanceMiles / maxDist, 1); // 0..1 (closer is higher)
    const ratingScore = c.rating ? (c.rating - 3.0) / 2.0 : 0.4; // ~0..1
    const confidenceBoost = Math.min(Math.log10(c.ratingCount + 1) / 3, 0.25);
    return proximityScore * 0.55 + Math.max(0, ratingScore) * 0.35 + confidenceBoost;
  };

  return [...candidates].sort((a, b) => {
    if (a.isDirectDishHit !== b.isDirectDishHit) {
      return a.isDirectDishHit ? -1 : 1;
    }
    return score(b) - score(a);
  });
}

export interface DiscoverCandidatesResult {
  candidates: CandidatePlace[];
  placesApiCalls: number;
}

/**
 * Discovers candidate restaurants strictly within straight-line `radiusMiles`
 * using 1-2 Google Places Text Search calls.
 */
export async function discoverCandidatesFromPlaces(params: {
  expansion: DishExpansion;
  lat: number;
  lng: number;
  radiusMiles: number;
  cache: DishCacheStore;
}): Promise<DiscoverCandidatesResult> {
  const { expansion, lat, lng, radiusMiles, cache } = params;
  const queries = expansion.searchQueries.slice(0, 2);
  const byId = new Map<string, CandidatePlace>();
  let placesApiCalls = 0;

  for (let idx = 0; idx < queries.length; idx++) {
    const q = queries[idx];
    const isDishQuery =
      (expansion.queryType === 'dish' || expansion.queryType === 'vibe') &&
      idx === 0;
    const rawPlaces = await runTextSearch(q, lat, lng, radiusMiles);
    placesApiCalls += 1;

    for (const item of rawPlaces) {
      const place = toCachedPlace(item);
      if (!place) continue;

      const distanceMiles = haversineMiles(lat, lng, place.lat, place.lng);
      if (distanceMiles > radiusMiles) continue;

      await cache.upsertPlace(place);

      const existing = byId.get(place.placeId);
      if (existing) {
        existing.isDirectDishHit = existing.isDirectDishHit || isDishQuery;
      } else {
        byId.set(place.placeId, {
          ...place,
          distanceMiles,
          isDirectDishHit: isDishQuery,
        });
      }
    }
  }

  return {
    candidates: rankCandidates(Array.from(byId.values()), radiusMiles),
    placesApiCalls,
  };
}
