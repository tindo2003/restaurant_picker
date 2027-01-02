import {
  areSamePhysicalVenue,
  cleanCardText,
} from '../../../shared/cardFormat.js';
import {
  evaluateOpeningHours,
  mergeGoogleOpeningHours,
  parseHoursDaySchedule,
  sanitizeUtcOffsetMinutes,
  type OpeningPeriod,
} from '../../../shared/hours.js';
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
  const schedule = parseHoursDaySchedule(todayHours);
  if (schedule.kind === 'open_24h') return true;
  if (schedule.kind !== 'intervals') return false;

  for (const iv of schedule.intervals) {
    if (iv.endMin >= 22 * 60) {
      return true;
    }
    if (iv.startMin < 5 * 60 && iv.endMin <= 5 * 60 && iv.endMin > iv.startMin) {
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
  utcOffsetMinutes?: number;
  currentOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
    periods?: OpeningPeriod[];
  };
  regularOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
    periods?: OpeningPeriod[];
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
  'places.utcOffsetMinutes',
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

function toCachedPlace(
  item: GooglePlaceApiItem,
  nowMs: number = Date.now(),
): CachedPlace | null {
  if (!item.id || !item.displayName?.text || !item.location) return null;

  const hours = mergeGoogleOpeningHours(
    item.currentOpeningHours,
    item.regularOpeningHours,
  );
  const utcOffsetMinutes = sanitizeUtcOffsetMinutes(item.utcOffsetMinutes);
  const evaluatedHours = evaluateOpeningHours({
    periods: hours.periods,
    weekdayDescriptions: hours.weekdayDescriptions,
    utcOffsetMinutes,
    lat: item.location.latitude,
    lng: item.location.longitude,
    fallbackOpenNow: typeof hours.openNow === 'boolean' ? hours.openNow : null,
    nowMs,
  });

  const reviews: CachedPlaceReview[] = (item.reviews ?? [])
    .filter((r) => Boolean(r.text?.text))
    .map((r) => ({
      text: r.text!.text!,
      publishTime: r.publishTime ?? null,
      authorName: r.authorAttribution?.displayName ?? null,
    }));

  const address = cleanCardText(item.formattedAddress ?? '');
  return {
    placeId: item.id,
    name: cleanCardText(item.displayName.text) || item.displayName.text,
    address,
    city: extractCityFromAddress(address),
    lat: item.location.latitude,
    lng: item.location.longitude,
    rating: typeof item.rating === 'number' ? item.rating : null,
    ratingCount: item.userRatingCount ?? 0,
    priceLevel: mapPriceLevel(item.priceLevel),
    isOpenNow: evaluatedHours.isOpenNow,
    todayHours: evaluatedHours.todayHours,
    weekdayDescriptions: hours.weekdayDescriptions ?? null,
    openingPeriods: hours.periods ?? null,
    utcOffsetMinutes,
    websiteUri: item.websiteUri ?? null,
    googleMapsUri:
      item.googleMapsUri ??
      `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(item.id)}`,
    cuisineLabel:
      cleanCardText(item.primaryTypeDisplayName?.text) || 'Restaurant',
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
  nowMs?: number;
}): Promise<DiscoverCandidatesResult> {
  const { expansion, lat, lng, radiusMiles, cache, refresh, signal } = params;
  const safeRadius =
    Number.isFinite(radiusMiles) && radiusMiles > 0 ? radiusMiles : 5;
  const searchTextFn = params.searchTextFn ?? runTextSearch;
  const evalNowMs = params.nowMs ?? Date.now();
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
      const refreshedCandidates = cachedPool.map((candidate) => {
        const utcOffsetMinutes = sanitizeUtcOffsetMinutes(
          candidate.utcOffsetMinutes,
        );
        const evaluatedHours = evaluateOpeningHours({
          periods: candidate.openingPeriods,
          weekdayDescriptions: candidate.weekdayDescriptions,
          utcOffsetMinutes,
          lat: candidate.lat,
          lng: candidate.lng,
          fallbackOpenNow: candidate.isOpenNow,
          fallbackTodayHours: candidate.todayHours,
          nowMs: evalNowMs,
        });
        return {
          ...candidate,
          utcOffsetMinutes,
          isOpenNow: evaluatedHours.isOpenNow,
          todayHours: evaluatedHours.todayHours,
        };
      });
      return {
        candidates: refreshedCandidates,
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
  const deduped: CandidatePlace[] = [];
  const byId = new Map<string, number>();

  const candidateRichness = (c: CandidatePlace): number =>
    (c.rating !== null ? 2 : 0) +
    (c.ratingCount > 0 ? 1 : 0) +
    (c.websiteUri ? 1 : 0) +
    (c.todayHours ? 1 : 0) +
    (c.reviews.length > 0 ? 1 : 0);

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
      const place = toCachedPlace(item, evalNowMs);
      if (!place) continue;

      const distanceMiles = haversineMiles(lat, lng, place.lat, place.lng);
      if (distanceMiles > safeRadius) continue;

      await cache.upsertPlace(place);

      const candidate: CandidatePlace = {
        ...place,
        distanceMiles,
        isDirectDishHit: isDishQuery,
      };

      const existingIdxById = byId.get(place.placeId);
      const existingIdx =
        existingIdxById !== undefined
          ? existingIdxById
          : deduped.findIndex((existing) =>
              areSamePhysicalVenue(existing, candidate),
            );

      if (existingIdx !== -1) {
        const existing = deduped[existingIdx];
        const mergedDirectHit = existing.isDirectDishHit || isDishQuery;
        const preferIncoming =
          candidateRichness(candidate) > candidateRichness(existing) ||
          (candidateRichness(candidate) === candidateRichness(existing) &&
            candidate.ratingCount > existing.ratingCount);
        if (preferIncoming) {
          deduped[existingIdx] = {
            ...candidate,
            isDirectDishHit: mergedDirectHit,
          };
          byId.set(candidate.placeId, existingIdx);
        } else {
          existing.isDirectDishHit = mergedDirectHit;
          byId.set(candidate.placeId, existingIdx);
        }
      } else {
        const nextIdx = deduped.length;
        deduped.push(candidate);
        byId.set(place.placeId, nextIdx);
      }
    }
  }

  if (succeededCalls === 0 && firstError !== null && !signal?.aborted) {
    throw firstError;
  }

  const ranked = rankCandidates(deduped, safeRadius, {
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
