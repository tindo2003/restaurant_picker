import {
  areSamePhysicalVenue,
  cleanCardText,
  cleanDishTitleAndPrice,
  cleanProofSnippet,
  collectShownDishPrices,
  inferPriceLevelFromPrices,
  pickPreferredRestaurant,
  reconcilePriceLevelWithShownPrices,
} from '../../../shared/cardFormat.js';
import {
  evaluateOpeningHours,
  mergeGoogleOpeningHours,
  sanitizeUtcOffsetMinutes,
  type OpeningPeriod,
} from '../../../shared/hours.js';
import type {
  DishEvidence,
  GroundedDishChip,
  MatchedMenuDish,
  PlacesHydrationPatch,
  PriceLevel,
  VerificationSourceType,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import {
  classifyCardLink,
  resolveCardMapsLink,
  resolveFirstCardLink,
  sanitizeSourceUrl,
  urlsReferToSameDestination,
} from '../../../shared/cardLinks.js';
import { config } from '../config.js';
import {
  DEFAULT_MENU_SHARD_ID,
  formatPlaceLinkKey,
  type CachedPlace,
  type DishCacheStore,
  type RestaurantPlaceLink,
} from '../db/cache.js';
import {
  detectVegetarianContext,
  matchesQueryModifier,
  queryRequestsVegetarianOrVegan,
} from '../utils/dietaryContext.js';
import { circleToBoundingBox, haversineMiles } from '../utils/geo.js';
import { normalizeText } from '../utils/text.js';
import { extractCityFromAddress, isOpenLateHours } from './places.js';
import type { LocalMatchedRestaurant } from './localMenuIndex.js';
import type { HydratableLocalRestaurant } from './localHydrationTypes.js';
import {
  createTelemetryContext,
  getTelemetryContext,
  recordApiUsage,
  recordSpan,
  runWithTelemetryContext,
  type TelemetryRequestContext,
} from '../telemetry/context.js';
import { estimatePlacesCostUsd } from '../telemetry/pricing.js';
import { getTelemetrySink } from '../telemetry/sink.js';

interface LightGooglePlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude: number; longitude: number };
  rating?: number;
  userRatingCount?: number;
  priceLevel?: string;
  businessStatus?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text?: string };
  nationalPhoneNumber?: string;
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
}

// C1 Step 1: $0 unlimited IDs-Only Text Search FieldMask
export const RECONCILE_IDS_ONLY_FIELD_MASK = 'places.id';

// C1 Step 2: Enterprise Place Details FieldMask (includes nationalPhoneNumber and utcOffsetMinutes on the same $0.020 SKU;
// explicitly excludes `reviews` and `photos` to avoid extra SKU/photo billing).
export const PLACE_DETAILS_FIELD_MASK = [
  'id',
  'displayName',
  'formattedAddress',
  'location',
  'rating',
  'userRatingCount',
  'priceLevel',
  'businessStatus',
  'websiteUri',
  'googleMapsUri',
  'primaryTypeDisplayName',
  'utcOffsetMinutes',
  'nationalPhoneNumber',
  'currentOpeningHours',
  'regularOpeningHours',
].join(',');

export type HydratorFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface HydrateLocalOptions {
  refresh?: boolean;
  openLateRequested?: boolean;
  modifiers?: string[];
  signal?: AbortSignal;
  apiKey?: string;
  skipNetwork?: boolean;
  concurrency?: number;
  initialHydrateK?: number;
  fetchImpl?: HydratorFetchFn;
  onHydrated?: (restaurant: VerifiedRestaurant) => void;
  nowMs?: number;
}

export interface HydrateLocalResult {
  restaurants: VerifiedRestaurant[];
  placeIdRemap: Map<string, string>; // `local:<shard>:<id>` -> resolved placeId
  excludedLocalPlaceIds: Set<string>; // `local:<shard>:<id>` filtered out (e.g. CLOSED_PERMANENTLY)
  closedFilteredCount: number;
  placesApiCalls: number;
  cacheHits: number;
  initialNetworkHydratedCount: number;
  unhydratedKeys: string[];
  verifiedConfirmedCount: number;
}

export interface LightweightPlaceDetailsOutcome {
  place: CachedPlace | null;
  nationalPhoneNumber: string | null;
  transientError: boolean;
}

export interface HydrateByKeysOptions {
  apiKey?: string;
  cache: DishCacheStore;
  skipNetwork?: boolean;
  maxNetworkCalls?: number;
  signal?: AbortSignal;
  fetchImpl?: HydratorFetchFn;
  concurrency?: number;
}

export interface HydrateByKeysResult {
  patches: Record<string, PlacesHydrationPatch>;
  closedKeys: string[];
  networkAttemptedKeys: string[];
  placesApiCalls: number;
  cacheHits: number;
}

interface ReconcilableSpot {
  linkKey: string;
  placeId: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  phone: string | null;
}

interface NetworkHydrationOutcome {
  place: CachedPlace | null;
  knownPlaceId: string | null;
  isPermanentlyClosed: boolean;
  isUnmatched: boolean;
  transientError: boolean;
  paidApiCalls: number;
  cacheHits: number;
}

// Per-DishCacheStore in-flight promise coalescing map (shared across SSE search & POST /api/places/hydrate;
// bypassed when a custom fetchImpl is injected to preserve unit test isolation).
const inFlightByCache = new WeakMap<
  DishCacheStore,
  Map<string, Promise<NetworkHydrationOutcome>>
>();

function getInFlightMap(
  cache: DishCacheStore,
): Map<string, Promise<NetworkHydrationOutcome>> {
  let map = inFlightByCache.get(cache);
  if (!map) {
    map = new Map();
    inFlightByCache.set(cache, map);
  }
  return map;
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) {
    return promise.then((value) => ({ aborted: false as const, value }));
  }
  if (signal.aborted) {
    // Prevent unhandled rejection if caller already aborted
    promise.catch(() => undefined);
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      resolve({ aborted: true as const });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false as const, value });
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve({ aborted: true as const });
        } else {
          reject(err);
        }
      },
    );
  });
}

function getLocalLinkKey(r: LocalMatchedRestaurant): string {
  if (r.restaurantKey && r.restaurantKey.trim().length > 0) {
    return r.restaurantKey;
  }
  return formatPlaceLinkKey(
    r.shardId ?? DEFAULT_MENU_SHARD_ID,
    r.restaurantId,
  );
}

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


function normalizePhoneDigits(phone: string | null | undefined): string {
  if (!phone) return '';
  const digits = phone.replace(/\D+/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

function nameTokenOverlap(a: string, b: string): number {
  const toSet = (s: string) =>
    new Set(
      normalizeText(s)
        .split(' ')
        .filter((t) => t.length >= 2 || /^\d+$/.test(t)),
    );
  const sa = toSet(a);
  const sb = toSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;

  // Guard numbered branches/franchises (e.g. "Pho 1" vs "Pho 2", "Late Spot 1" vs "Late Spot 10")
  const numsA = Array.from(sa).filter((t) => /^\d+$/.test(t));
  const numsB = Array.from(sb).filter((t) => /^\d+$/.test(t));
  if (
    numsA.length > 0 &&
    numsB.length > 0 &&
    !numsA.some((n) => sb.has(n))
  ) {
    return 0;
  }

  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const denom = Math.min(sa.size, sb.size);
  return denom === 0 ? 0 : inter / denom;
}

function inferPriceLevelFromDishes(dishes: MatchedMenuDish[]): PriceLevel {
  return inferPriceLevelFromPrices(dishes.map((d) => d.price));
}

function lightPlaceToCached(
  item: LightGooglePlace,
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
    businessStatus: item.businessStatus ?? null,
    reviews: [],
    updatedAt: Date.now(),
  };
}

function buildTimedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    },
  };
}

export const UNMATCHED_PLACE_LINK_SENTINEL = '__UNMATCHED__';
export const CLOSED_PERMANENTLY_LINK_PREFIX = '__CLOSED_PERMANENTLY__';

export function isClosedPermanentlyLink(googlePlaceId: string): boolean {
  return (
    googlePlaceId === CLOSED_PERMANENTLY_LINK_PREFIX ||
    googlePlaceId.startsWith(`${CLOSED_PERMANENTLY_LINK_PREFIX}:`)
  );
}

function encodeClosedPermanentlyLink(placeId?: string | null): string {
  return placeId
    ? `${CLOSED_PERMANENTLY_LINK_PREFIX}:${placeId}`
    : CLOSED_PERMANENTLY_LINK_PREFIX;
}

function extractPlaceIdFromClosedLink(googlePlaceId: string): string | null {
  if (!googlePlaceId.startsWith(`${CLOSED_PERMANENTLY_LINK_PREFIX}:`)) {
    return null;
  }
  const id = googlePlaceId
    .slice(CLOSED_PERMANENTLY_LINK_PREFIX.length + 1)
    .trim();
  return id.length > 0 ? id : null;
}

function isPermanentlyClosedPlace(place: CachedPlace | null): boolean {
  return place?.businessStatus === 'CLOSED_PERMANENTLY';
}

export async function fetchLightweightPlaceDetails(
  googlePlaceId: string,
  apiKey: string,
  fetchImpl: HydratorFetchFn = fetch,
  externalSignal?: AbortSignal,
  nowMs?: number,
): Promise<LightweightPlaceDetailsOutcome> {
  const { signal, cleanup } = buildTimedSignal(
    config.placesTimeoutMs,
    externalSignal,
  );
  const startedAt = performance.now();
  try {
    const res = await fetchImpl(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(googlePlaceId)}`,
      {
        method: 'GET',
        signal,
        headers: {
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': PLACE_DETAILS_FIELD_MASK,
        },
      },
    );
    if (!res.ok) {
      recordApiUsage({
        provider: 'google_places',
        operation: 'place_details',
        modelOrSku: 'places_details_enterprise',
        requestUnits: 1,
        estCostUsd: 0,
        latencyMs: performance.now() - startedAt,
        status: 'error',
        httpStatus: res.status,
      });
      // 404 means the Place ID genuinely does not exist; 5xx / 429 / other errors are transient
      return {
        place: null,
        nationalPhoneNumber: null,
        transientError: res.status !== 404,
      };
    }
    recordApiUsage({
      provider: 'google_places',
      operation: 'place_details',
      modelOrSku: 'places_details_enterprise',
      requestUnits: 1,
      estCostUsd: estimatePlacesCostUsd('places_details_enterprise', 1),
      latencyMs: performance.now() - startedAt,
      status: 'ok',
      httpStatus: res.status,
    });
    const item = (await res.json()) as LightGooglePlace;
    return {
      place: lightPlaceToCached(item, nowMs),
      nationalPhoneNumber: item.nationalPhoneNumber ?? null,
      transientError: false,
    };
  } catch (err) {
    recordApiUsage({
      provider: 'google_places',
      operation: 'place_details',
      modelOrSku: 'places_details_enterprise',
      requestUnits: 0,
      estCostUsd: 0,
      latencyMs: performance.now() - startedAt,
      status: externalSignal?.aborted
        ? 'aborted'
        : signal.aborted
          ? 'timeout'
          : 'error',
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return {
      place: null,
      nationalPhoneNumber: null,
      transientError: true,
    };
  } finally {
    cleanup();
  }
}

interface ReconcilePlaceOutcome {
  place: CachedPlace | null;
  transientError: boolean;
  paidApiCalls: number;
  cacheHits: number;
}

/**
 * C1 Two-Step Reconciliation:
 * 1. `places:searchText` masked strictly to `places.id` ($0 unlimited SKU, maxResultCount: 2,
 *    bounded by `locationRestriction.rectangle` via `circleToBoundingBox(lat, lng, 0.35, 1.05, 0.1)`).
 * 2. For up to 2 candidate IDs (stopping on the first valid match): check `cache.getPlace` first ($0);
 *    on cache miss (or if phone validation is needed), call `fetchLightweightPlaceDetails` ($0.020 Enterprise SKU)
 *    which includes `nationalPhoneNumber` on the same SKU.
 */
async function reconcileRestaurantToPlace(
  r: ReconcilableSpot,
  cache: DishCacheStore,
  apiKey: string,
  fetchImpl: HydratorFetchFn,
  externalSignal?: AbortSignal,
  nowMs?: number,
): Promise<ReconcilePlaceOutcome> {
  if (!Number.isFinite(r.lat) || !Number.isFinite(r.lng)) {
    return { place: null, transientError: false, paidApiCalls: 0, cacheHits: 0 };
  }

  const { signal, cleanup } = buildTimedSignal(
    config.placesTimeoutMs,
    externalSignal,
  );
  const startedAt = performance.now();
  let candidateIds: string[] = [];

  try {
    const textQuery = `${r.name} ${r.address || r.city}`.trim();
    const rect = circleToBoundingBox(r.lat, r.lng, 0.35, 1.05, 0.1);
    const res = await fetchImpl(
      'https://places.googleapis.com/v1/places:searchText',
      {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': RECONCILE_IDS_ONLY_FIELD_MASK,
        },
        body: JSON.stringify({
          textQuery,
          maxResultCount: 2,
          locationRestriction: {
            rectangle: {
              low: {
                latitude: rect.low.latitude,
                longitude: rect.low.longitude,
              },
              high: {
                latitude: rect.high.latitude,
                longitude: rect.high.longitude,
              },
            },
          },
        }),
      },
    );
    if (!res.ok) {
      recordApiUsage({
        provider: 'google_places',
        operation: 'reconcile_search',
        modelOrSku: 'places_search_ids_only',
        requestUnits: 1,
        estCostUsd: 0,
        latencyMs: performance.now() - startedAt,
        status: 'error',
        httpStatus: res.status,
      });
      return { place: null, transientError: true, paidApiCalls: 0, cacheHits: 0 };
    }
    recordApiUsage({
      provider: 'google_places',
      operation: 'reconcile_search',
      modelOrSku: 'places_search_ids_only',
      requestUnits: 1,
      estCostUsd: estimatePlacesCostUsd('places_search_ids_only', 1),
      latencyMs: performance.now() - startedAt,
      status: 'ok',
      httpStatus: res.status,
    });
    const data = (await res.json()) as { places?: Array<{ id?: string }> };
    const seenIds = new Set<string>();
    for (const item of data.places ?? []) {
      const id = item.id?.trim();
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        candidateIds.push(id);
        if (candidateIds.length >= 2) break;
      }
    }
  } catch (err) {
    recordApiUsage({
      provider: 'google_places',
      operation: 'reconcile_search',
      modelOrSku: 'places_search_ids_only',
      requestUnits: 0,
      estCostUsd: 0,
      latencyMs: performance.now() - startedAt,
      status: externalSignal?.aborted
        ? 'aborted'
        : signal.aborted
          ? 'timeout'
          : 'error',
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { place: null, transientError: true, paidApiCalls: 0, cacheHits: 0 };
  } finally {
    cleanup();
  }

  if (candidateIds.length === 0) {
    return { place: null, transientError: false, paidApiCalls: 0, cacheHits: 0 };
  }

  const targetPhone = normalizePhoneDigits(r.phone);
  let paidApiCalls = 0;
  let cacheHits = 0;
  let sawTransientError = false;

  for (const candidateId of candidateIds) {
    if (externalSignal?.aborted) {
      return {
        place: null,
        transientError: true,
        paidApiCalls,
        cacheHits,
      };
    }

    // Step 2a: Try $0 warm places_cache first
    const cached = await cache.getPlace(
      candidateId,
      false,
      config.placesHydrationTtlMs,
    );
    if (cached) {
      const distMiles = haversineMiles(r.lat, r.lng, cached.lat, cached.lng);
      const overlap = nameTokenOverlap(r.name, cached.name);
      if (distMiles <= 0.35 && overlap >= 0.4) {
        cacheHits++;
        return {
          place: cached,
          transientError: false,
          paidApiCalls,
          cacheHits,
        };
      }
      // If distance is already too far or we don't have a phone to verify a DBA mismatch, skip Details
      if (distMiles > 0.35 || targetPhone.length < 10) {
        continue;
      }
    }

    // Step 2b: $0.020 Enterprise Place Details
    const details = await fetchLightweightPlaceDetails(
      candidateId,
      apiKey,
      fetchImpl,
      externalSignal,
      nowMs,
    );
    if (!details.transientError && details.place !== null) {
      paidApiCalls++;
    }
    if (details.transientError) {
      sawTransientError = true;
      continue;
    }
    if (!details.place) {
      continue;
    }

    const distMiles = haversineMiles(
      r.lat,
      r.lng,
      details.place.lat,
      details.place.lng,
    );
    if (distMiles > 0.35) continue;

    const phoneMatch =
      targetPhone.length >= 10 &&
      normalizePhoneDigits(details.nationalPhoneNumber) === targetPhone;
    const overlap = nameTokenOverlap(r.name, details.place.name);
    if (phoneMatch || overlap >= 0.4) {
      return {
        place: details.place,
        transientError: false,
        paidApiCalls,
        cacheHits,
      };
    }
  }

  return {
    place: null,
    transientError: sawTransientError,
    paidApiCalls,
    cacheHits,
  };
}

/**
 * Executes network hydration for a single cold/expired restaurant spot, using
 * per-`DishCacheStore` in-flight promise coalescing when the default `fetch` is used.
 */
async function executeNetworkHydrationCoalesced(params: {
  spot: ReconcilableSpot;
  link: RestaurantPlaceLink | null;
  refresh: boolean;
  cache: DishCacheStore;
  apiKey: string;
  fetchImpl: HydratorFetchFn;
  useCoalescing: boolean;
  signal?: AbortSignal;
  nowMs?: number;
}): Promise<{ outcome: NetworkHydrationOutcome; coalesced: boolean; aborted: boolean }> {
  const {
    spot,
    link,
    refresh,
    cache,
    apiKey,
    fetchImpl,
    useCoalescing,
    signal,
    nowMs,
  } = params;

  const runUpstream = async (
    upstreamSignal?: AbortSignal,
  ): Promise<NetworkHydrationOutcome> => {
    const isClosedSentinel = Boolean(
      link && isClosedPermanentlyLink(link.googlePlaceId),
    );
    const isNegativeMissSentinel =
      link?.googlePlaceId === UNMATCHED_PLACE_LINK_SENTINEL;

    let cachedPlace: CachedPlace | null = null;
    let isPermanentlyClosed = false;
    let isUnmatched = false;
    let transientError = false;
    let paidApiCalls = 0;
    let cacheHits = 0;
    let knownPlaceId: string | null =
      link && !isClosedSentinel && !isNegativeMissSentinel
        ? link.googlePlaceId
        : null;

    if (isClosedSentinel && refresh) {
      const priorPlaceId = extractPlaceIdFromClosedLink(link!.googlePlaceId);
      if (priorPlaceId) {
        const details = await fetchLightweightPlaceDetails(
          priorPlaceId,
          apiKey,
          fetchImpl,
          upstreamSignal,
          nowMs,
        );
        if (!details.transientError && details.place !== null) {
          paidApiCalls++;
        }
        if (details.place) {
          cachedPlace = details.place;
          knownPlaceId = cachedPlace.placeId;
          await cache.upsertPlace(cachedPlace);
          if (isPermanentlyClosedPlace(cachedPlace)) {
            await cache.setPlaceLink(
              spot.linkKey,
              encodeClosedPermanentlyLink(cachedPlace.placeId),
            );
            isPermanentlyClosed = true;
          } else {
            await cache.setPlaceLink(spot.linkKey, cachedPlace.placeId);
          }
        } else {
          isPermanentlyClosed = true;
          transientError = details.transientError;
        }
      } else {
        isPermanentlyClosed = true;
      }
    } else if (link && !isClosedSentinel && !isNegativeMissSentinel) {
      const details = await fetchLightweightPlaceDetails(
        link.googlePlaceId,
        apiKey,
        fetchImpl,
        upstreamSignal,
        nowMs,
      );
      if (!details.transientError && details.place !== null) {
        paidApiCalls++;
      }
      transientError = details.transientError;
      if (details.place) {
        cachedPlace = details.place;
        knownPlaceId = cachedPlace.placeId;
        await cache.upsertPlace(cachedPlace);
        if (isPermanentlyClosedPlace(cachedPlace)) {
          await cache.setPlaceLink(
            spot.linkKey,
            encodeClosedPermanentlyLink(cachedPlace.placeId),
          );
          isPermanentlyClosed = true;
        }
      }
    } else {
      const outcome = await reconcileRestaurantToPlace(
        spot,
        cache,
        apiKey,
        fetchImpl,
        upstreamSignal,
        nowMs,
      );
      paidApiCalls += outcome.paidApiCalls;
      cacheHits += outcome.cacheHits;
      transientError = outcome.transientError;
      if (outcome.place) {
        cachedPlace = outcome.place;
        knownPlaceId = cachedPlace.placeId;
        await cache.upsertPlace(cachedPlace);
        if (isPermanentlyClosedPlace(cachedPlace)) {
          await cache.setPlaceLink(
            spot.linkKey,
            encodeClosedPermanentlyLink(cachedPlace.placeId),
          );
          isPermanentlyClosed = true;
        } else {
          await cache.setPlaceLink(spot.linkKey, cachedPlace.placeId);
        }
      } else if (!outcome.transientError && !upstreamSignal?.aborted) {
        isUnmatched = true;
        await cache.setPlaceLink(spot.linkKey, UNMATCHED_PLACE_LINK_SENTINEL);
      }
    }

    return {
      place: cachedPlace,
      knownPlaceId,
      isPermanentlyClosed,
      isUnmatched,
      transientError,
      paidApiCalls,
      cacheHits,
    };
  };

  if (!useCoalescing) {
    const outcome = await runUpstream(signal);
    return { outcome, coalesced: false, aborted: Boolean(signal?.aborted) };
  }

  const inFlightMap = getInFlightMap(cache);
  const coalesceKey = refresh ? `refresh:${spot.linkKey}` : spot.linkKey;
  const existing = inFlightMap.get(coalesceKey);
  if (existing) {
    const raced = await raceWithAbort(existing, signal);
    if (raced.aborted) {
      return {
        outcome: {
          place: null,
          knownPlaceId:
            link &&
            !isClosedPermanentlyLink(link.googlePlaceId) &&
            link.googlePlaceId !== UNMATCHED_PLACE_LINK_SENTINEL
              ? link.googlePlaceId
              : null,
          isPermanentlyClosed: false,
          isUnmatched: false,
          transientError: true,
          paidApiCalls: 0,
          cacheHits: 0,
        },
        coalesced: true,
        aborted: true,
      };
    }
    return {
      outcome: { ...raced.value, paidApiCalls: 0 },
      coalesced: true,
      aborted: false,
    };
  }

  // Leading call: decouple upstream fetch from individual caller AbortSignal (rely on config.placesTimeoutMs).
  // Isolate telemetry in a child context so if the leader aborts before upstream completes, the late
  // $0.020 Place Details call is still flushed to the telemetry sink rather than dropped.
  const parentCtx = getTelemetryContext();
  const upstreamCtx = parentCtx
    ? createTelemetryContext({
        searchId: parentCtx.searchId,
        sessionId: parentCtx.sessionId,
        sourceApp: parentCtx.sourceApp,
      })
    : null;
  let leaderAborted = false;

  const mergeTelemetryIntoParent = (
    target: TelemetryRequestContext,
    source: TelemetryRequestContext,
  ) => {
    target.estCostUsd = Number((target.estCostUsd + source.estCostUsd).toFixed(6));
    target.placesTextSearchCalls += source.placesTextSearchCalls;
    target.placesReconcileCalls += source.placesReconcileCalls;
    target.placesDetailsCalls += source.placesDetailsCalls;
    target.cacheHits += source.cacheHits;
    target.cacheMisses += source.cacheMisses;
    for (const [table, counts] of Object.entries(source.cacheBreakdown)) {
      if (!counts) continue;
      const key = table as keyof typeof target.cacheBreakdown;
      const prev = target.cacheBreakdown[key] ?? { hits: 0, misses: 0 };
      target.cacheBreakdown[key] = {
        hits: prev.hits + counts.hits,
        misses: prev.misses + counts.misses,
      };
    }
    for (const usage of source.apiUsage) {
      target.apiUsage.push(usage);
    }
    for (const span of source.spans) {
      target.spans.push(span);
    }
  };

  const sharedPromise = (async () => {
    try {
      return upstreamCtx
        ? await runWithTelemetryContext(upstreamCtx, () =>
            runUpstream(undefined),
          )
        : await runUpstream(undefined);
    } finally {
      inFlightMap.delete(coalesceKey);
      if (upstreamCtx) {
        if (!leaderAborted && parentCtx) {
          mergeTelemetryIntoParent(parentCtx, upstreamCtx);
        } else if (leaderAborted) {
          const sink = getTelemetrySink();
          for (const usage of upstreamCtx.apiUsage) {
            sink.recordApiUsage(usage);
          }
          for (const span of upstreamCtx.spans) {
            sink.recordSpan(span);
          }
          if (
            upstreamCtx.estCostUsd > 0 ||
            upstreamCtx.placesReconcileCalls > 0 ||
            upstreamCtx.placesDetailsCalls > 0
          ) {
            sink.recordSearchRunHydrateDelta({
              searchId: upstreamCtx.searchId,
              estCostUsdDelta: upstreamCtx.estCostUsd,
              placesReconcileCallsDelta: upstreamCtx.placesReconcileCalls,
              placesDetailsCallsDelta: upstreamCtx.placesDetailsCalls,
            });
          }
        }
      }
    }
  })();
  inFlightMap.set(coalesceKey, sharedPromise);

  const raced = await raceWithAbort(sharedPromise, signal);
  if (raced.aborted) {
    leaderAborted = true;
    return {
      outcome: {
        place: null,
        knownPlaceId:
          link &&
          !isClosedPermanentlyLink(link.googlePlaceId) &&
          link.googlePlaceId !== UNMATCHED_PLACE_LINK_SENTINEL
            ? link.googlePlaceId
            : null,
        isPermanentlyClosed: false,
        isUnmatched: false,
        transientError: true,
        paidApiCalls: 0,
        cacheHits: 0,
      },
      coalesced: false,
      aborted: true,
    };
  }
  return { outcome: raced.value, coalesced: false, aborted: false };
}

function buildLocalEvidence(
  r: LocalMatchedRestaurant,
  sanitizedDishes: MatchedMenuDish[],
  websiteUri: string | null,
  googleMapsUri: string,
  modifiers: string[],
): DishEvidence {
  const top = sanitizedDishes[0];
  const combinedText = sanitizedDishes
    .map((d) => `${d.name} ${d.canonicalName} ${d.description ?? ''}`)
    .join(' ');
  const normCombined = normalizeText(combinedText);
  const isVegMatched = r.matchedDishes.some(
    (d) =>
      detectVegetarianContext({
        dishName: d.name,
        canonicalName: d.canonicalName,
        nativeName: d.nativeName,
        category: d.category,
        description: d.description,
        dietaryTags: d.dietaryTags,
        restaurantName: r.name,
      }).isVegetarian,
  );
  const modifierMatch = modifiers.some((m) => {
    const nm = normalizeText(m);
    if (
      !nm ||
      nm === 'open late' ||
      nm === 'late night' ||
      nm === 'after midnight' ||
      nm.startsWith('without ') ||
      nm.startsWith('no ')
    ) {
      return false;
    }
    if (queryRequestsVegetarianOrVegan(m)) {
      if (isVegMatched) return true;
      if (!/\bveggies?\b/i.test(nm)) return false;
    }
    return matchesQueryModifier(combinedText, m) || normCombined.includes(nm);
  });
  const isVegetarian = r.matchedDishes.some(
    (d) =>
      detectVegetarianContext({
        dishName: d.name,
        canonicalName: d.canonicalName,
        nativeName: d.nativeName,
        category: d.category,
        description: d.description,
        dietaryTags: d.dietaryTags,
        restaurantName: r.name,
      }).isVegetarian,
  ) || detectVegetarianContext({ restaurantName: r.name }).isVegetarianRestaurant;

  const cleanedTop = top
    ? cleanDishTitleAndPrice(top.name || top.canonicalName, top.price)
    : { title: '', price: null };
  const snippet = cleanProofSnippet(top?.description, 180);

  const resolvedSource = resolveFirstCardLink(
    [
      ...sanitizedDishes.map((d) => ({
        url: d.sourceUrl,
        sourceType: r.sourceType,
      })),
      { url: websiteUri },
    ],
    googleMapsUri,
  );

  const resolvedFromDish =
    resolvedSource !== null &&
    sanitizedDishes.some(
      (d) =>
        d.sourceUrl !== null &&
        urlsReferToSameDestination(d.sourceUrl, resolvedSource.url),
    );
  const isIndexedOcr =
    r.sourceType === 'photo_ocr' || r.sourceType === 'ocr_menu';

  const sourceType: VerificationSourceType =
    resolvedSource?.label === 'Menu (PDF)'
      ? 'pdf_menu'
      : resolvedSource?.kind === 'ordering'
        ? 'delivery_menu'
        : resolvedSource?.kind === 'review'
          ? resolvedSource.label === 'Reddit'
            ? 'reddit'
            : 'web_review'
          : isIndexedOcr &&
              resolvedFromDish &&
              resolvedSource?.kind === 'menu'
            ? 'ocr_menu'
            : 'official_menu';

  return {
    tier: r.matchTier,
    matchedItemName:
      cleanedTop.title || cleanCardText(top?.canonicalName) || null,
    price: cleanedTop.price,
    snippet,
    sourceUrl: resolvedSource?.url ?? null,
    sourceLabel: resolvedSource?.label ?? null,
    sourceType,
    modifierMatch,
    isVegetarian,
    verifiedAt: Date.now(),
    fromCache: true,
  };
}

function cleanMatchedDishes(dishes: MatchedMenuDish[]): MatchedMenuDish[] {
  return dishes.map((dish) => {
    const { title, price } = cleanDishTitleAndPrice(dish.name, dish.price);
    return {
      ...dish,
      name: title || dish.name,
      canonicalName: cleanCardText(dish.canonicalName) || title || dish.canonicalName,
      nativeName: dish.nativeName ? cleanCardText(dish.nativeName) || null : null,
      price,
      description: dish.description ? cleanCardText(dish.description) || null : null,
    };
  });
}

function toVerifiedFromLocal(
  r: LocalMatchedRestaurant,
  hydrated: CachedPlace | null,
  modifiers: string[],
  opts: {
    placesHydrated: boolean;
    overridePlaceId?: string | null;
    nowMs?: number;
  },
): VerifiedRestaurant {
  const nowMs = opts.nowMs ?? Date.now();
  const cleanedDishes = cleanMatchedDishes(r.matchedDishes);
  const cleanedLocal: LocalMatchedRestaurant = {
    ...r,
    name: cleanCardText(r.name) || r.name,
    address: cleanCardText(r.address),
    city: cleanCardText(r.city),
    matchedDishes: cleanedDishes,
  };
  const fallbackMapsUri = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    `${cleanedLocal.name} ${cleanedLocal.address} ${cleanedLocal.city}`.trim(),
  )}`;
  const googleMapsUri =
    resolveCardMapsLink({ googleMapsUri: hydrated?.googleMapsUri ?? '' }) ??
    fallbackMapsUri;
  const websiteUri =
    sanitizeSourceUrl(hydrated?.websiteUri, googleMapsUri) ??
    sanitizeSourceUrl(r.websiteUrl, googleMapsUri);
  const sanitizedDishes = cleanedDishes.map((dish) => ({
    ...dish,
    sourceUrl: sanitizeSourceUrl(dish.sourceUrl, googleMapsUri),
  }));
  const evidence = buildLocalEvidence(
    cleanedLocal,
    sanitizedDishes,
    websiteUri,
    googleMapsUri,
    modifiers,
  );
  const cityZip = [cleanedLocal.city, cleanedLocal.postalCode]
    .filter(Boolean)
    .join(' ')
    .trim();
  const fullLocalAddress = cleanedLocal.address
    ? cityZip
      ? `${cleanedLocal.address}, ${cityZip}`
      : cleanedLocal.address
    : cityZip;

  const hydratedUtcOffset = sanitizeUtcOffsetMinutes(
    hydrated?.utcOffsetMinutes,
  );
  const evaluatedHours = hydrated
    ? evaluateOpeningHours({
        periods: hydrated.openingPeriods,
        weekdayDescriptions: hydrated.weekdayDescriptions,
        utcOffsetMinutes: hydratedUtcOffset,
        lat: hydrated.lat,
        lng: hydrated.lng,
        fallbackOpenNow: hydrated.isOpenNow,
        fallbackTodayHours: hydrated.todayHours,
        nowMs,
      })
    : { isOpenNow: null, todayHours: null };

  const shardId = r.shardId ?? DEFAULT_MENU_SHARD_ID;
  const resolvedPlaceId =
    hydrated?.placeId ?? opts.overridePlaceId ?? r.placeId;
  return {
    placeId: resolvedPlaceId,
    name: cleanCardText(hydrated?.name ?? cleanedLocal.name) || cleanedLocal.name,
    address: cleanCardText(hydrated?.address || fullLocalAddress),
    city: cleanCardText(hydrated?.city || cleanedLocal.city),
    lat: hydrated?.lat ?? r.lat,
    lng: hydrated?.lng ?? r.lng,
    distanceMiles: r.distanceMiles,
    rating: hydrated?.rating ?? null,
    ratingCount: hydrated?.ratingCount ?? 0,
    priceLevel: reconcilePriceLevelWithShownPrices(
      hydrated?.priceLevel ?? inferPriceLevelFromDishes(sanitizedDishes),
      collectShownDishPrices({
        evidencePrice: evidence.price,
        matchedDishes: sanitizedDishes,
      }),
    ),
    isOpenNow: evaluatedHours.isOpenNow,
    todayHours: evaluatedHours.todayHours,
    utcOffsetMinutes: hydratedUtcOffset,
    weekdayDescriptions: hydrated?.weekdayDescriptions ?? null,
    openingPeriods: hydrated?.openingPeriods ?? null,
    websiteUri,
    googleMapsUri,
    cuisineLabel: cleanCardText(hydrated?.cuisineLabel) || 'Restaurant',
    evidence,
    matchedDishes: sanitizedDishes,
    indexerRestaurantId: r.restaurantId,
    indexerShardId: shardId,
    indexerRestaurantKey: getLocalLinkKey(r),
    placesHydrated: opts.placesHydrated,
  };
}

/**
 * Unified Two-Pass Top-K + L5 Ordered Streaming Places Hydrator:
 * - Pass 1 ($0 SQLite across all rows): filters CLOSED_PERMANENTLY sentinels, applies warm
 *   6h places_cache hits (including similar_dish) and fresh UNMATCHED sentinels (`placesHydrated: true`),
 *   and pre-populates known `ChIJ...` links on expired rows (`placesHydrated: false`) for $0 dedupe
 *   and Keep-and-Backfill `seenPlaceIds`. Leading warm hits stream immediately (< 5 ms TTFR).
 * - Pass 2 (Network via C1 IDs-Only + Place Details + Coalescing): hydrates only cold/expired
 *   `confirmed_menu` rows up to `effectiveK` (`openLateRequested` bypasses K; `K > 0` floors at
 *   `Math.max(K, minMatches)`), backfilling on `CLOSED_PERMANENTLY` or cross-shard dedupe collision.
 *   `similar_dish` rows skip initial network hydration.
 * - L5 Flusher streams settled slots strictly in rank order, deduping by resolved `placeId` and
 *   gating `similar_dish` until at least one `confirmed_menu` survives.
 */
export async function hydrateLocalRestaurants(
  localRestaurants: LocalMatchedRestaurant[],
  cache: DishCacheStore,
  options: HydrateLocalOptions = {},
): Promise<HydrateLocalResult> {
  const hydrateStartedAt = performance.now();
  const hydrateWallStart = Date.now();
  const apiKey = (options.apiKey ?? config.googlePlacesApiKey).trim();
  const canCallPlaces = !options.skipNetwork && apiKey.length > 0;
  const fetchImpl = options.fetchImpl ?? fetch;
  const useCoalescing = options.fetchImpl === undefined;
  const modifiers = options.modifiers ?? [];
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 5));
  const openLateRequested = Boolean(options.openLateRequested);
  const initialK =
    options.initialHydrateK !== undefined
      ? Math.max(0, Math.min(30, options.initialHydrateK))
      : config.localIndexInitialHydrateK;

  type SlotState =
    | { status: 'closed' }
    | {
        status: 'ready';
        restaurant: VerifiedRestaurant;
        fromPass1WarmOrSentinel?: boolean;
      }
    | {
        status: 'needs_network';
        link: RestaurantPlaceLink | null;
        knownPlaceId: string | null;
      };

  const slots: SlotState[] = new Array(localRestaurants.length);
  const placeIdRemap = new Map<string, string>();
  const excludedLocalPlaceIds = new Set<string>();
  let closedFilteredCount = 0;
  let placesApiCalls = 0;
  let cacheHits = 0;
  let initialNetworkHydratedCount = 0;

  const confirmedIndices: number[] = [];
  for (let i = 0; i < localRestaurants.length; i++) {
    if (localRestaurants[i].matchTier === 'confirmed_menu') {
      confirmedIndices.push(i);
    }
  }
  const hadAnyConfirmed = confirmedIndices.length > 0;

  // Determine Pass 2 network hydration target for `confirmed_menu` rows
  const targetConfirmedHydrated = !canCallPlaces
    ? 0
    : openLateRequested
      ? confirmedIndices.length
      : initialK <= 0
        ? 0
        : Math.min(
            confirmedIndices.length,
            Math.max(initialK, config.localIndexMinMatches),
          );

  // Pass 1: $0 SQLite checks across all localRestaurants
  for (let idx = 0; idx < localRestaurants.length; idx++) {
    if (options.signal?.aborted) {
      slots[idx] = { status: 'closed' };
      continue;
    }
    const local = localRestaurants[idx];
    const linkKey = getLocalLinkKey(local);

    try {
      const link = await cache.getPlaceLink(linkKey);
      const isClosedSentinel = Boolean(
        link && isClosedPermanentlyLink(link.googlePlaceId),
      );
      const isNegativeMissSentinel =
        link?.googlePlaceId === UNMATCHED_PLACE_LINK_SENTINEL;
      const isFreshNegativeMiss =
        isNegativeMissSentinel &&
        !options.refresh &&
        Date.now() - link!.matchedAt < config.negativeCacheTtlMs;

      if (isClosedSentinel && !options.refresh) {
        cacheHits++;
        closedFilteredCount++;
        excludedLocalPlaceIds.add(local.placeId);
        slots[idx] = { status: 'closed' };
      } else if (isClosedSentinel && options.refresh) {
        if (!canCallPlaces) {
          closedFilteredCount++;
          excludedLocalPlaceIds.add(local.placeId);
          slots[idx] = { status: 'closed' };
        } else {
          slots[idx] = { status: 'needs_network', link, knownPlaceId: null };
        }
      } else if (isFreshNegativeMiss) {
        cacheHits++;
        const verified = toVerifiedFromLocal(local, null, modifiers, {
          placesHydrated: true,
          nowMs: options.nowMs,
        });
        placeIdRemap.set(local.placeId, verified.placeId);
        slots[idx] = {
          status: 'ready',
          restaurant: verified,
          fromPass1WarmOrSentinel: true,
        };
      } else if (link && !isNegativeMissSentinel) {
        let cachedPlace: CachedPlace | null = null;
        if (!options.refresh) {
          cachedPlace = await cache.getPlace(
            link.googlePlaceId,
            false,
            config.placesHydrationTtlMs,
          );
          if (cachedPlace) cacheHits++;
        }

        if (cachedPlace) {
          if (isPermanentlyClosedPlace(cachedPlace)) {
            await cache.setPlaceLink(
              linkKey,
              encodeClosedPermanentlyLink(cachedPlace.placeId),
            );
            closedFilteredCount++;
            excludedLocalPlaceIds.add(local.placeId);
            slots[idx] = { status: 'closed' };
          } else {
            const verified = toVerifiedFromLocal(local, cachedPlace, modifiers, {
              placesHydrated: true,
              nowMs: options.nowMs,
            });
            placeIdRemap.set(local.placeId, verified.placeId);
            slots[idx] = {
              status: 'ready',
              restaurant: verified,
              fromPass1WarmOrSentinel: true,
            };
          }
        } else if (!canCallPlaces) {
          const verified = toVerifiedFromLocal(local, null, modifiers, {
            placesHydrated: true,
            overridePlaceId: link.googlePlaceId,
            nowMs: options.nowMs,
          });
          placeIdRemap.set(local.placeId, verified.placeId);
          slots[idx] = { status: 'ready', restaurant: verified };
        } else {
          // Known ChIJ... with expired 6h cache: pre-populate remap upfront for $0 dedupe
          placeIdRemap.set(local.placeId, link.googlePlaceId);
          slots[idx] = {
            status: 'needs_network',
            link,
            knownPlaceId: link.googlePlaceId,
          };
        }
      } else if (!canCallPlaces) {
        const verified = toVerifiedFromLocal(local, null, modifiers, {
          placesHydrated: true,
          nowMs: options.nowMs,
        });
        placeIdRemap.set(local.placeId, verified.placeId);
        slots[idx] = { status: 'ready', restaurant: verified };
      } else {
        slots[idx] = { status: 'needs_network', link: null, knownPlaceId: null };
      }
    } catch {
      const verified = toVerifiedFromLocal(local, null, modifiers, {
        placesHydrated: !canCallPlaces,
        nowMs: options.nowMs,
      });
      placeIdRemap.set(local.placeId, verified.placeId);
      slots[idx] = { status: 'ready', restaurant: verified };
    }
  }

  // Similar-dish rows skip initial network hydration (only Pass 1 warm cache hits apply)
  for (let idx = 0; idx < localRestaurants.length; idx++) {
    const slot = slots[idx];
    if (
      slot.status === 'needs_network' &&
      localRestaurants[idx].matchTier !== 'confirmed_menu'
    ) {
      const local = localRestaurants[idx];
      const verified = toVerifiedFromLocal(local, null, modifiers, {
        placesHydrated: false,
        overridePlaceId: slot.knownPlaceId,
        nowMs: options.nowMs,
      });
      placeIdRemap.set(local.placeId, verified.placeId);
      slots[idx] = { status: 'ready', restaurant: verified };
    }
  }

  // L5 Ordered Streaming Flusher (buffered when openLateRequested so late-night sort runs first)
  let nextEmitIdx = 0;
  const emittedPlaceIds = new Set<string>();
  let emittedConfirmedCount = 0;

  const flushOrdered = (pass2Complete: boolean) => {
    if (openLateRequested || !options.onHydrated) return;
    while (nextEmitIdx < localRestaurants.length && !options.signal?.aborted) {
      const slot = slots[nextEmitIdx];
      if (!slot || slot.status === 'needs_network') {
        break;
      }
      if (slot.status === 'closed') {
        nextEmitIdx++;
        continue;
      }
      const r = slot.restaurant;
      // Never prematurely stream similar_dish cards if confirmed_menu existed and none survived yet
      if (
        hadAnyConfirmed &&
        r.evidence.tier !== 'confirmed_menu' &&
        emittedConfirmedCount === 0
      ) {
        if (!pass2Complete) break;
        // All confirmed_menu rows turned out CLOSED_PERMANENTLY -> do not stream similar_dish
        break;
      }
      const emitIdx = nextEmitIdx++;
      if (emittedPlaceIds.has(r.placeId)) continue;
      emittedPlaceIds.add(r.placeId);

      // Merge matchedDishes from any already-settled same-placeId cross-shard duplicate slots
      // so streamed SSE cards match the final deduplicated dish list.
      let toEmit = r;
      const baseDishes = r.matchedDishes ?? [];
      if (baseDishes.length < 3) {
        const merged = [...baseDishes];
        const seenNames = new Set(
          merged.map((d) => normalizeText(d.canonicalName || d.name || '')),
        );
        for (let j = nextEmitIdx; j < localRestaurants.length && merged.length < 3; j++) {
          const later = slots[j];
          if (
            !later ||
            later.status !== 'ready' ||
            later.restaurant.placeId !== r.placeId ||
            later.restaurant.evidence.tier !== r.evidence.tier
          ) {
            continue;
          }
          for (const dish of later.restaurant.matchedDishes ?? []) {
            if (merged.length >= 3) break;
            const norm = normalizeText(dish.canonicalName || dish.name || '');
            if (norm && !seenNames.has(norm)) {
              seenNames.add(norm);
              merged.push(dish);
            }
          }
        }
        if (merged.length !== baseDishes.length) {
          toEmit = { ...r, matchedDishes: merged };
          slots[emitIdx] = { status: 'ready', restaurant: toEmit };
        }
      }

      if (toEmit.evidence.tier === 'confirmed_menu') {
        emittedConfirmedCount++;
      }
      options.onHydrated(toEmit);
    }
  };

  // Immediately flush any leading Pass 1 warm cache hits (< 5 ms TTFR)
  flushOrdered(false);

  // Pass 2: Dynamic Top-K network hydration with CLOSED_PERMANENTLY & dedupe backfill
  if (targetConfirmedHydrated > 0 && canCallPlaces && !options.signal?.aborted) {
    let frontierPos = 0;
    const satisfiedConfirmedPlaceIds = new Set<string>();
    let transientErrorsCounted = 0;
    let inFlightWorkers = 0;
    const pendingQueue: number[] = [];

    const pullToFrontier = () => {
      while (
        !options.signal?.aborted &&
        satisfiedConfirmedPlaceIds.size +
          transientErrorsCounted +
          pendingQueue.length +
          inFlightWorkers <
          targetConfirmedHydrated &&
        frontierPos < confirmedIndices.length
      ) {
        const idx = confirmedIndices[frontierPos++];
        const slot = slots[idx];
        if (!slot || slot.status === 'closed') {
          // Closed spot in Pass 1 automatically backfills from next confirmed_menu row
          continue;
        }
        if (slot.status === 'ready') {
          // Pass 1 warm hit or fresh UNMATCHED sentinel within top-K counts once per unique placeId
          if (!satisfiedConfirmedPlaceIds.has(slot.restaurant.placeId)) {
            satisfiedConfirmedPlaceIds.add(slot.restaurant.placeId);
          }
          continue;
        }
        pendingQueue.push(idx);
      }
    };

    pullToFrontier();

    if (pendingQueue.length > 0) {
      await new Promise<void>((resolveAll) => {
        let settled = false;
        const maybeDone = () => {
          if (settled) return;
          if (pendingQueue.length === 0 && inFlightWorkers === 0) {
            settled = true;
            resolveAll();
          }
        };

        const runOne = async (idx: number) => {
          const local = localRestaurants[idx];
          const slot = slots[idx];
          if (slot.status !== 'needs_network') return;

          const linkKey = getLocalLinkKey(local);
          const spot: ReconcilableSpot = {
            linkKey,
            placeId: local.placeId,
            name: local.name,
            address: local.address,
            city: local.city,
            lat: local.lat,
            lng: local.lng,
            phone: local.phone,
          };

          try {
            const { outcome, aborted } = await executeNetworkHydrationCoalesced({
              spot,
              link: slot.link,
              refresh: Boolean(options.refresh),
              cache,
              apiKey,
              fetchImpl,
              useCoalescing,
              signal: options.signal,
              nowMs: options.nowMs,
            });

            placesApiCalls += outcome.paidApiCalls;
            cacheHits += outcome.cacheHits;

            if (aborted) {
              const verified = toVerifiedFromLocal(local, null, modifiers, {
                placesHydrated: false,
                overridePlaceId: slot.knownPlaceId,
                nowMs: options.nowMs,
              });
              placeIdRemap.set(local.placeId, verified.placeId);
              slots[idx] = { status: 'ready', restaurant: verified };
              return;
            }

            if (!outcome.transientError && outcome.paidApiCalls > 0) {
              initialNetworkHydratedCount++;
            }

            if (outcome.isPermanentlyClosed) {
              closedFilteredCount++;
              excludedLocalPlaceIds.add(local.placeId);
              slots[idx] = { status: 'closed' };
              // Backfill next confirmed_menu row
              return;
            }

            const verified = toVerifiedFromLocal(
              local,
              outcome.place,
              modifiers,
              {
                placesHydrated: !outcome.transientError,
                overridePlaceId: outcome.place ? undefined : outcome.knownPlaceId,
                nowMs: options.nowMs,
              },
            );
            placeIdRemap.set(local.placeId, verified.placeId);
            slots[idx] = { status: 'ready', restaurant: verified };

            if (outcome.transientError) {
              transientErrorsCounted++;
            } else if (!satisfiedConfirmedPlaceIds.has(verified.placeId)) {
              satisfiedConfirmedPlaceIds.add(verified.placeId);
            }
            // Note: if verified.placeId was already in satisfiedConfirmedPlaceIds (cross-shard dedupe),
            // satisfiedConfirmedPlaceIds.size does NOT increase, triggering automatic backfill!
          } catch {
            transientErrorsCounted++;
            const verified = toVerifiedFromLocal(local, null, modifiers, {
              placesHydrated: false,
              overridePlaceId: slot.knownPlaceId,
              nowMs: options.nowMs,
            });
            placeIdRemap.set(local.placeId, verified.placeId);
            slots[idx] = { status: 'ready', restaurant: verified };
          }
        };

        const pump = () => {
          pullToFrontier();
          while (
            !options.signal?.aborted &&
            inFlightWorkers < concurrency &&
            pendingQueue.length > 0
          ) {
            const idx = pendingQueue.shift()!;
            inFlightWorkers++;
            void runOne(idx).finally(() => {
              inFlightWorkers--;
              flushOrdered(false);
              if (options.signal?.aborted) {
                pendingQueue.length = 0;
              } else {
                pullToFrontier();
                pump();
              }
              maybeDone();
            });
          }
          maybeDone();
        };

        pump();
      });
    }
  }

  // Finalize any remaining deferred `confirmed_menu` slots past top-K (`placesHydrated: false`)
  for (let idx = 0; idx < localRestaurants.length; idx++) {
    const slot = slots[idx];
    if (slot && slot.status === 'needs_network') {
      const local = localRestaurants[idx];
      const verified = toVerifiedFromLocal(local, null, modifiers, {
        placesHydrated: false,
        overridePlaceId: slot.knownPlaceId,
        nowMs: options.nowMs,
      });
      placeIdRemap.set(local.placeId, verified.placeId);
      slots[idx] = { status: 'ready', restaurant: verified };
    }
  }

  // Flush remaining deferred rows in rank order now that Pass 2 has settled
  flushOrdered(true);

  // Deduplicate hydrated results by resolved placeId AND physical-venue identity
  // (merging e.g. `local:*` vs `ChIJ...` or dual Google Place IDs), keeping the
  // hydrated/higher-tier record, merging up to 3 unique matchedDishes, and updating
  // `placeIdRemap` so grounded C3 chips never reference a dropped duplicate ID.
  interface DedupedHydratedEntry {
    restaurant: VerifiedRestaurant;
    localSourceIds: string[];
    phone: string | null;
    externalId: string | null;
  }
  const dedupedEntries: DedupedHydratedEntry[] = [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (!slot || slot.status !== 'ready') continue;
    const r = slot.restaurant;
    const local = localRestaurants[i];
    const candidateIdentity = {
      placeId: r.placeId,
      externalId: local.externalId ?? null,
      name: r.name,
      address: r.address,
      city: r.city,
      phone: local.phone ?? null,
      lat: r.lat,
      lng: r.lng,
    };

    const existing = dedupedEntries.find((entry) =>
      areSamePhysicalVenue(
        {
          placeId: entry.restaurant.placeId,
          externalId: entry.externalId,
          name: entry.restaurant.name,
          address: entry.restaurant.address,
          city: entry.restaurant.city,
          phone: entry.phone,
          lat: entry.restaurant.lat,
          lng: entry.restaurant.lng,
        },
        candidateIdentity,
      ),
    );
    if (!existing) {
      dedupedEntries.push({
        restaurant: r,
        localSourceIds: [local.placeId],
        phone: local.phone ?? null,
        externalId: local.externalId ?? null,
      });
      continue;
    }

    const { merged } = pickPreferredRestaurant(existing.restaurant, r);
    const other = merged.placeId === r.placeId ? existing.restaurant : r;
    const nextWebsiteUri =
      sanitizeSourceUrl(merged.websiteUri, merged.googleMapsUri) ??
      sanitizeSourceUrl(other.websiteUri, merged.googleMapsUri);

    let nextDishes = merged.matchedDishes;
    if (nextDishes && other.matchedDishes) {
      const otherUrlsByNorm = new Map<string, string>();
      for (const d of other.matchedDishes) {
        const cleanUrl = sanitizeSourceUrl(d.sourceUrl, merged.googleMapsUri);
        const norm = normalizeText(d.canonicalName || d.name || '');
        if (norm && cleanUrl && !otherUrlsByNorm.has(norm)) {
          otherUrlsByNorm.set(norm, cleanUrl);
        }
      }
      if (otherUrlsByNorm.size > 0) {
        let changed = false;
        const backfilled = nextDishes.map((d) => {
          if (d.sourceUrl) return d;
          const norm = normalizeText(d.canonicalName || d.name || '');
          const fill = norm ? otherUrlsByNorm.get(norm) : undefined;
          if (!fill) return d;
          changed = true;
          return { ...d, sourceUrl: fill };
        });
        if (changed) nextDishes = backfilled;
      }
    }

    const mergedValidSource = merged.evidence.sourceUrl
      ? classifyCardLink(merged.evidence.sourceUrl, {
          sourceType: merged.evidence.sourceType,
          googleMapsUri: merged.googleMapsUri,
        })
      : null;
    const otherValidSource =
      merged.evidence.tier === other.evidence.tier && other.evidence.sourceUrl
        ? classifyCardLink(other.evidence.sourceUrl, {
            sourceType: other.evidence.sourceType,
            googleMapsUri: merged.googleMapsUri,
          })
        : null;
    const nextEvidence =
      mergedValidSource === null && otherValidSource !== null
        ? {
            ...merged.evidence,
            sourceUrl: otherValidSource.url,
            sourceLabel: otherValidSource.label,
            sourceType: other.evidence.sourceType,
          }
        : merged.evidence;

    existing.restaurant = {
      ...merged,
      websiteUri: nextWebsiteUri,
      matchedDishes: nextDishes,
      evidence: nextEvidence,
    };
    if (!existing.phone && local.phone) existing.phone = local.phone;
    if (!existing.externalId && local.externalId) {
      existing.externalId = local.externalId;
    }
    if (!existing.localSourceIds.includes(local.placeId)) {
      existing.localSourceIds.push(local.placeId);
    }
    for (const srcLocalId of existing.localSourceIds) {
      placeIdRemap.set(srcLocalId, merged.placeId);
    }
  }
  const finalList = dedupedEntries.map((e) => e.restaurant);

  // Honor open-late requests by promoting verified late-night spots within each match tier
  if (openLateRequested) {
    finalList.sort((a, b) => {
      const tierA = a.evidence.tier === 'confirmed_menu' ? 0 : 1;
      const tierB = b.evidence.tier === 'confirmed_menu' ? 0 : 1;
      if (tierA !== tierB) return tierA - tierB;
      const lateA = isOpenLateHours(a.todayHours) ? 1 : 0;
      const lateB = isOpenLateHours(b.todayHours) ? 1 : 0;
      if (lateA !== lateB) return lateB - lateA;
      return 0;
    });
    const finalConfirmedCount = finalList.filter(
      (r) => r.evidence.tier === 'confirmed_menu',
    ).length;
    for (const r of finalList) {
      if (options.signal?.aborted) break;
      if (
        hadAnyConfirmed &&
        finalConfirmedCount === 0 &&
        r.evidence.tier !== 'confirmed_menu'
      ) {
        continue;
      }
      options.onHydrated?.(r);
    }
  }

  const unhydratedKeys: string[] = [];
  let verifiedConfirmedCount = 0;
  for (const r of finalList) {
    if (r.placesHydrated === false && r.indexerRestaurantKey) {
      unhydratedKeys.push(r.indexerRestaurantKey);
    }
    if (r.evidence.tier === 'confirmed_menu' && r.placesHydrated === true) {
      verifiedConfirmedCount++;
    }
  }

  recordSpan(
    'tier0.hydrate',
    performance.now() - hydrateStartedAt,
    options.signal?.aborted
      ? 'aborted'
      : placesApiCalls === 0 && cacheHits > 0
        ? 'cache_hit'
        : 'ok',
    {
      restaurants: finalList.length,
      placesApiCalls,
      cacheHits,
      initialNetworkHydratedCount,
      unhydratedCount: unhydratedKeys.length,
    },
    hydrateWallStart,
  );

  return {
    restaurants: finalList,
    placeIdRemap,
    excludedLocalPlaceIds,
    closedFilteredCount,
    placesApiCalls,
    cacheHits,
    initialNetworkHydratedCount,
    unhydratedKeys,
    verifiedConfirmedCount,
  };
}

/**
 * On-demand Places hydration for `POST /api/places/hydrate` using authoritative
 * local index rows, shared C1 two-step lookup, and per-`linkKey` in-flight coalescing.
 */
export async function hydrateLocalRestaurantsByKeys(
  restaurants: HydratableLocalRestaurant[],
  options: HydrateByKeysOptions,
): Promise<HydrateByKeysResult> {
  const apiKey = (options.apiKey ?? config.googlePlacesApiKey).trim();
  const canCallPlaces = !options.skipNetwork && apiKey.length > 0;
  const fetchImpl = options.fetchImpl ?? fetch;
  const useCoalescing = options.fetchImpl === undefined;
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 5));
  const cache = options.cache;

  const patches: Record<string, PlacesHydrationPatch> = {};
  const closedKeys: string[] = [];
  const networkAttemptedKeys: string[] = [];
  let placesApiCalls = 0;
  let cacheHits = 0;

  // Pass 1 ($0 SQLite checks across all requested spots):
  // Warm cache hits, CLOSED_PERMANENTLY, and fresh UNMATCHED sentinels resolve immediately
  // without consuming `maxNetworkCalls` needed by trailing cold keys.
  interface ColdHydrateItem {
    restaurant: HydratableLocalRestaurant;
    link: RestaurantPlaceLink | null;
    knownPlaceId: string | null;
  }
  const coldItems: ColdHydrateItem[] = [];

  for (const r of restaurants) {
    if (options.signal?.aborted) break;
    const linkKey = r.restaurantKey;
    try {
      const link = await cache.getPlaceLink(linkKey);
      const isClosedSentinel = Boolean(
        link && isClosedPermanentlyLink(link.googlePlaceId),
      );
      const isNegativeMissSentinel =
        link?.googlePlaceId === UNMATCHED_PLACE_LINK_SENTINEL;
      const isFreshNegativeMiss =
        isNegativeMissSentinel &&
        Date.now() - link!.matchedAt < config.negativeCacheTtlMs;

      if (isClosedSentinel) {
        cacheHits++;
        closedKeys.push(linkKey);
        continue;
      }

      if (isFreshNegativeMiss) {
        cacheHits++;
        patches[linkKey] = {
          indexerRestaurantKey: linkKey,
          placeId: r.placeId,
          placesHydrated: true,
          rating: null,
          ratingCount: null,
          priceLevel: null,
          isOpenNow: null,
          todayHours: null,
        };
        continue;
      }

      let knownPlaceId: string | null = null;
      if (link && !isNegativeMissSentinel) {
        knownPlaceId = link.googlePlaceId;
        const cachedPlace = await cache.getPlace(
          link.googlePlaceId,
          false,
          config.placesHydrationTtlMs,
        );
        if (cachedPlace) {
          cacheHits++;
          if (isPermanentlyClosedPlace(cachedPlace)) {
            await cache.setPlaceLink(
              linkKey,
              encodeClosedPermanentlyLink(cachedPlace.placeId),
            );
            closedKeys.push(linkKey);
            continue;
          }
          patches[linkKey] = cachedPlaceToPatch(linkKey, cachedPlace);
          continue;
        }
      }

      coldItems.push({ restaurant: r, link, knownPlaceId });
    } catch {
      patches[linkKey] = {
        indexerRestaurantKey: linkKey,
        placeId: r.placeId,
        placesHydrated: false,
        rating: null,
        ratingCount: null,
        priceLevel: null,
        isOpenNow: null,
        todayHours: null,
      };
    }
  }

  // Pass 2: Network hydration strictly up to `maxNetworkCalls` on cold items only
  const allowedColdCount = !canCallPlaces
    ? 0
    : options.maxNetworkCalls !== undefined
      ? Math.max(0, Math.min(coldItems.length, Math.floor(options.maxNetworkCalls)))
      : coldItems.length;

  const networkItems = coldItems.slice(0, allowedColdCount);
  const cappedItems = coldItems.slice(allowedColdCount);

  for (const item of cappedItems) {
    const r = item.restaurant;
    patches[r.restaurantKey] = {
      indexerRestaurantKey: r.restaurantKey,
      placeId: item.knownPlaceId ?? r.placeId,
      placesHydrated: apiKey.length === 0,
      rating: null,
      ratingCount: null,
      priceLevel: null,
      isOpenNow: null,
      todayHours: null,
    };
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < networkItems.length && !options.signal?.aborted) {
      const idx = cursor++;
      const { restaurant: r, link, knownPlaceId } = networkItems[idx];
      const linkKey = r.restaurantKey;

      try {
        const spot: ReconcilableSpot = {
          linkKey,
          placeId: r.placeId,
          name: r.name,
          address: r.address,
          city: r.city,
          lat: r.lat,
          lng: r.lng,
          phone: r.phone,
        };
        const { outcome, aborted } = await executeNetworkHydrationCoalesced({
          spot,
          link,
          refresh: false,
          cache,
          apiKey,
          fetchImpl,
          useCoalescing,
          signal: options.signal,
        });

        placesApiCalls += outcome.paidApiCalls;
        cacheHits += outcome.cacheHits;

        if (aborted) continue;

        if (!outcome.transientError && outcome.paidApiCalls > 0) {
          networkAttemptedKeys.push(linkKey);
        }

        if (outcome.isPermanentlyClosed) {
          closedKeys.push(linkKey);
          continue;
        }

        if (outcome.place) {
          patches[linkKey] = cachedPlaceToPatch(linkKey, outcome.place);
        } else {
          patches[linkKey] = {
            indexerRestaurantKey: linkKey,
            placeId: outcome.knownPlaceId ?? knownPlaceId ?? r.placeId,
            placesHydrated: !outcome.transientError,
            rating: null,
            ratingCount: null,
            priceLevel: null,
            isOpenNow: null,
            todayHours: null,
          };
        }
      } catch {
        patches[linkKey] = {
          indexerRestaurantKey: linkKey,
          placeId: r.placeId,
          placesHydrated: false,
          rating: null,
          ratingCount: null,
          priceLevel: null,
          isOpenNow: null,
          todayHours: null,
        };
      }
    }
  };

  if (networkItems.length > 0) {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, networkItems.length) }, () =>
        worker(),
      ),
    );
  }

  return {
    patches,
    closedKeys,
    networkAttemptedKeys,
    placesApiCalls,
    cacheHits,
  };
}

function cachedPlaceToPatch(
  indexerRestaurantKey: string,
  place: CachedPlace,
  nowMs: number = Date.now(),
): PlacesHydrationPatch {
  const utcOffsetMinutes = sanitizeUtcOffsetMinutes(place.utcOffsetMinutes);
  const evaluated = evaluateOpeningHours({
    periods: place.openingPeriods,
    weekdayDescriptions: place.weekdayDescriptions,
    utcOffsetMinutes,
    lat: place.lat,
    lng: place.lng,
    fallbackOpenNow: place.isOpenNow,
    fallbackTodayHours: place.todayHours,
    nowMs,
  });
  return {
    indexerRestaurantKey,
    placeId: place.placeId,
    placesHydrated: true,
    name: place.name,
    address: place.address || undefined,
    city: place.city || undefined,
    lat: place.lat,
    lng: place.lng,
    rating: place.rating,
    ratingCount: place.ratingCount,
    priceLevel: place.priceLevel,
    isOpenNow: evaluated.isOpenNow,
    todayHours: evaluated.todayHours,
    utcOffsetMinutes,
    weekdayDescriptions: place.weekdayDescriptions ?? null,
    openingPeriods: place.openingPeriods ?? null,
    googleMapsUri: place.googleMapsUri,
    websiteUri: place.websiteUri,
    cuisineLabel: place.cuisineLabel,
  };
}

/**
 * Remaps temporary `local:<shard>:<id>` placeIds inside Choice C3 chips to hydrated Google Place IDs,
 * dropping any excluded (e.g. `CLOSED_PERMANENTLY`) spots, deduplicating resolved placeIds, and pruning empty chips.
 */
export function remapGroundedChipPlaceIds(
  chips: GroundedDishChip[],
  placeIdRemap: Map<string, string>,
  excludedLocalPlaceIds?: Set<string>,
): GroundedDishChip[] {
  const updated = chips
    .map((chip) => {
      const placeIds = Array.from(
        new Set(
          chip.placeIds
            .filter((pid) => !excludedLocalPlaceIds?.has(pid))
            .map((pid) => placeIdRemap.get(pid) ?? pid),
        ),
      );
      return {
        ...chip,
        placeIds,
        restaurantCount: placeIds.length,
      };
    })
    .filter((chip) => chip.restaurantCount > 0);

  return updated.length >= 2 ? updated : [];
}
