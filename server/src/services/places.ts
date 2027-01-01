import type { DishExpansion, PriceLevel } from '../../../shared/types.js';
import { config } from '../config.js';
import type {
  CachedPlace,
  CachedPlaceReview,
  DishCacheStore,
} from '../db/cache.js';
import { circleToBoundingBox, haversineMiles } from '../utils/geo.js';
import { normalizeText } from '../utils/text.js';
import { recordApiUsage } from '../telemetry/context.js';
import { estimatePlacesCostUsd } from '../telemetry/pricing.js';

/**
 * Checks whether a Google Places `todayHours` string indicates late-night service
 * (open 24 hours, closing >= 10:00 PM, or closing past midnight between 12:00 AM and 5:00 AM).
 */
export function isOpenLateHours(todayHours: string | null): boolean {
  if (!todayHours) return false;
  const lower = todayHours.toLowerCase();
  if (lower.includes('24 hours') || lower.includes('24/7')) return true;

  const rangeRegex =
    /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*[–—-]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi;
  let match: RegExpExecArray | null;
  while ((match = rangeRegex.exec(lower)) !== null) {
    const closeHourRaw = Number.parseInt(match[4], 10);
    const closeMin = Number.parseInt(match[5] ?? '0', 10);
    const closePeriod = match[6].toLowerCase();

    if (Number.isNaN(closeHourRaw)) continue;
    let close24 = closeHourRaw % 12;
    if (closePeriod === 'pm') close24 += 12;

    const closeMinutes = close24 * 60 + closeMin;
    if (closeMinutes >= 22 * 60 || closeMinutes <= 5 * 60) {
      return true;
    }
  }

  return false;
}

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

export function extractCityFromAddress(address: string): string {
  const parts = address
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return 'Bay Area';

  // Find segment right before state/ZIP (e.g. "CA 95122" or "CA")
  const stateIdx = parts.findIndex((p) => /^[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/.test(p));
  if (stateIdx > 0) {
    return parts[stateIdx - 1];
  }
  if (parts.length >= 3) return parts[parts.length - 3];
  if (parts.length === 2) return parts[0];
  return 'Bay Area';
}

function extractTodayHours(weekdayDescriptions?: string[]): string | null {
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

export interface PlacesTextSearchOptions {
  useCircularBias?: boolean;
}

export type PlacesTextSearchFn = (
  textQuery: string,
  lat: number,
  lng: number,
  radiusMiles: number,
  externalSignal?: AbortSignal,
  options?: PlacesTextSearchOptions,
) => Promise<GooglePlaceApiItem[]>;

/**
 * Builds concentric discovery radii so wide searches (> 10 mi) always capture inner-core
 * matches in addition to outer-ring spots rather than relying on a single 20-place box.
 */
export function buildDiscoveryRings(radiusMiles: number): number[] {
  const safeRadius =
    Number.isFinite(radiusMiles) && radiusMiles > 0 ? radiusMiles : 5;
  const clamped = Math.max(1, Math.min(25, Math.round(safeRadius)));
  if (clamped <= 10) return [clamped];
  if (clamped <= 15) return [5, clamped];
  return [5, 12, clamped];
}

/**
 * Builds the Google Places Text Search request body.
 * - Tight radii (<= 10 mi): uses `locationRestriction.rectangle`.
 * - Wide outer rings (> 10 mi, `useCircularBias: true`): uses `locationBias.circle`
 *   (up to Google's 50,000m cap = 31.07 mi) combined with strict Haversine post-filtering
 *   so 37-mi square corners never starve the 20-result budget.
 */
export function buildPlacesSearchRequestBody(params: {
  textQuery: string;
  lat: number;
  lng: number;
  radiusMiles: number;
  useCircularBias?: boolean;
}): Record<string, unknown> {
  const safeRadius =
    Number.isFinite(params.radiusMiles) && params.radiusMiles > 0
      ? params.radiusMiles
      : 5;

  if (params.useCircularBias) {
    return {
      textQuery: params.textQuery,
      maxResultCount: 20,
      locationBias: {
        circle: {
          center: {
            latitude: params.lat,
            longitude: params.lng,
          },
          radius: Math.min(
            50_000,
            Math.max(500, Math.round(safeRadius * 1609.344)),
          ),
        },
      },
    };
  }

  return {
    textQuery: params.textQuery,
    maxResultCount: 20,
    locationRestriction: {
      rectangle: circleToBoundingBox(params.lat, params.lng, safeRadius),
    },
  };
}

async function runTextSearch(
  textQuery: string,
  lat: number,
  lng: number,
  radiusMiles: number,
  externalSignal?: AbortSignal,
  options?: PlacesTextSearchOptions,
): Promise<GooglePlaceApiItem[]> {
  if (!config.googlePlacesApiKey || externalSignal?.aborted) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.placesTimeoutMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener('abort', onAbort, { once: true });

  const requestBody = buildPlacesSearchRequestBody({
    textQuery,
    lat,
    lng,
    radiusMiles,
    useCircularBias: options?.useCircularBias,
  });
  const startedAt = performance.now();

  try {
    const response = await fetch(
      'https://places.googleapis.com/v1/places:searchText',
      {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': config.googlePlacesApiKey,
          'X-Goog-FieldMask': PLACES_FIELD_MASK,
        },
        body: JSON.stringify(requestBody),
      },
    );

    if (!response.ok) {
      const body = await response.text();
      recordApiUsage({
        provider: 'google_places',
        operation: 'text_search',
        modelOrSku: 'places_search_atmosphere',
        requestUnits: 1,
        estCostUsd: 0,
        latencyMs: performance.now() - startedAt,
        status: 'error',
        httpStatus: response.status,
        errorMessage: body.slice(0, 180),
      });
      throw new Error(
        `Google Places Text Search failed (${response.status}): ${body.slice(0, 200)}`,
      );
    }

    recordApiUsage({
      provider: 'google_places',
      operation: 'text_search',
      modelOrSku: 'places_search_atmosphere',
      requestUnits: 1,
      estCostUsd: estimatePlacesCostUsd('places_search_atmosphere', 1),
      latencyMs: performance.now() - startedAt,
      status: 'ok',
      httpStatus: response.status,
    });

    const data = (await response.json()) as { places?: GooglePlaceApiItem[] };
    return data.places ?? [];
  } catch (error) {
    if (externalSignal?.aborted) {
      recordApiUsage({
        provider: 'google_places',
        operation: 'text_search',
        modelOrSku: 'places_search_atmosphere',
        requestUnits: 0,
        estCostUsd: 0,
        latencyMs: performance.now() - startedAt,
        status: 'aborted',
      });
      return [];
    }
    if (!(error instanceof Error && error.message.startsWith('Google Places Text Search failed'))) {
      recordApiUsage({
        provider: 'google_places',
        operation: 'text_search',
        modelOrSku: 'places_search_atmosphere',
        requestUnits: 0,
        estCostUsd: 0,
        latencyMs: performance.now() - startedAt,
        status: controller.signal.aborted ? 'timeout' : 'error',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Ranks candidates:
 * 1. Direct Places dish hits first (sorted by distance + rating + optional open-late boost)
 * 2. Remaining nearby cuisine candidates ranked by balanced distance + rating score
 */
export function rankCandidates(
  candidates: CandidatePlace[],
  radiusMiles: number,
  options: { openLateRequested?: boolean } = {},
): CandidatePlace[] {
  const maxDist = Math.max(radiusMiles, 1);

  const score = (c: CandidatePlace): number => {
    const proximityScore = 1 - Math.min(c.distanceMiles / maxDist, 1); // 0..1
    const ratingScore = c.rating ? (c.rating - 3.0) / 2.0 : 0.4; // ~0..1
    const confidenceBoost = Math.min(Math.log10(c.ratingCount + 1) / 3, 0.25);
    const lateBoost =
      options.openLateRequested && isOpenLateHours(c.todayHours) ? 0.35 : 0;
    return (
      proximityScore * 0.55 +
      Math.max(0, ratingScore) * 0.35 +
      confidenceBoost +
      lateBoost
    );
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
  fromPoolCache: boolean;
}

function buildCandidatePoolKey(params: {
  queries: string[];
  lat: number;
  lng: number;
  radiusMiles: number;
  openLateRequested: boolean;
}): string {
  const latR = params.lat.toFixed(3); // ~110m grid
  const lngR = params.lng.toFixed(3);
  const qKey = params.queries.map((q) => normalizeText(q)).join('|');
  return `${qKey}::${latR},${lngR}::${params.radiusMiles}::${params.openLateRequested ? 'late' : 'std'}`;
}

/**
 * Discovers candidate restaurants strictly within straight-line `radiusMiles`
 * using parallel Google Places Text Search calls with concentric inner-ring + circular-bias
 * outer-ring discovery for wide radii (> 10 mi) and short-TTL candidate-pool caching
 * for stable `loadMore`.
 */
export async function discoverCandidatesFromPlaces(params: {
  expansion: DishExpansion;
  lat: number;
  lng: number;
  radiusMiles: number;
  cache: DishCacheStore;
  refresh?: boolean;
  signal?: AbortSignal;
  searchTextFn?: PlacesTextSearchFn;
}): Promise<DiscoverCandidatesResult> {
  const { expansion, lat, lng, radiusMiles, cache, refresh, signal } = params;
  const safeRadius =
    Number.isFinite(radiusMiles) && radiusMiles > 0 ? radiusMiles : 5;
  const searchTextFn = params.searchTextFn ?? runTextSearch;
  const maxQueries =
    expansion.selectedDishes && expansion.selectedDishes.length > 1 ? 3 : 2;
  const queries = expansion.searchQueries.slice(0, maxQueries);

  const poolKey = buildCandidatePoolKey({
    queries,
    lat,
    lng,
    radiusMiles: safeRadius,
    openLateRequested: expansion.openLateRequested,
  });

  if (!refresh) {
    const cachedPool = await cache.getCandidatePool<CandidatePlace>(poolKey);
    if (cachedPool) {
      return {
        candidates: cachedPool,
        placesApiCalls: 0,
        fromPoolCache: true,
      };
    }
  }

  if (signal?.aborted) {
    return { candidates: [], placesApiCalls: 0, fromPoolCache: false };
  }

  const isMultiDish = Boolean(
    expansion.selectedDishes && expansion.selectedDishes.length > 1,
  );

  const rings = buildDiscoveryRings(safeRadius);
  const callSpecs: Array<{
    query: string;
    ringRadius: number;
    isDishQuery: boolean;
    useCircularBias: boolean;
  }> = [];

  for (const ringRadius of rings) {
    const isOuterRing = ringRadius === rings[rings.length - 1];
    const ringQueries =
      isOuterRing || isMultiDish ? queries : queries.slice(0, 1);
    for (let idx = 0; idx < ringQueries.length; idx++) {
      const isDishQuery =
        isMultiDish ||
        ((expansion.queryType === 'dish' || expansion.queryType === 'vibe') &&
          idx === 0);
      callSpecs.push({
        query: ringQueries[idx],
        ringRadius,
        isDishQuery,
        useCircularBias: ringRadius > 10,
      });
    }
  }

  // Execute all concentric Places Text Search calls in parallel.
  // Use Promise.allSettled so a transient failure on one outer/mid ring never discards
  // inner-ring winners (skipping candidate-pool caching when any ring fails).
  const settledResults = await Promise.allSettled(
    callSpecs.map((spec) =>
      searchTextFn(spec.query, lat, lng, spec.ringRadius, signal, {
        useCircularBias: spec.useCircularBias,
      }),
    ),
  );
  const placesApiCalls = callSpecs.length;

  let succeededCalls = 0;
  let hadFailure = false;
  let firstError: unknown = null;
  const byId = new Map<string, CandidatePlace>();

  for (let idx = 0; idx < settledResults.length; idx++) {
    const settled = settledResults[idx];
    if (settled.status === 'rejected') {
      hadFailure = true;
      if (firstError === null) {
        firstError = settled.reason;
      }
      continue;
    }

    succeededCalls += 1;
    const rawPlaces = settled.value;
    const isDishQuery = callSpecs[idx].isDishQuery;

    for (const item of rawPlaces) {
      const place = toCachedPlace(item);
      if (!place) continue;

      const distanceMiles = haversineMiles(lat, lng, place.lat, place.lng);
      if (distanceMiles > safeRadius) continue;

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

  if (succeededCalls === 0 && firstError !== null && !signal?.aborted) {
    throw firstError;
  }

  const ranked = rankCandidates(Array.from(byId.values()), safeRadius, {
    openLateRequested: expansion.openLateRequested,
  });

  if (!signal?.aborted && !hadFailure) {
    await cache.setCandidatePool(poolKey, ranked);
  }

  return {
    candidates: ranked,
    placesApiCalls,
    fromPoolCache: false,
  };
}
