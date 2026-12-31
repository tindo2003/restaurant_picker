import type {
  DishEvidence,
  GroundedDishChip,
  MatchedMenuDish,
  PriceLevel,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import { config } from '../config.js';
import type { CachedPlace, DishCacheStore } from '../db/cache.js';
import { haversineMiles } from '../utils/geo.js';
import { normalizeText } from '../utils/text.js';
import { extractCityFromAddress, isOpenLateHours } from './places.js';
import type { LocalMatchedRestaurant } from './localMenuIndex.js';
import { recordApiUsage, recordSpan } from '../telemetry/context.js';
import { estimatePlacesCostUsd } from '../telemetry/pricing.js';

interface LightGooglePlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude: number; longitude: number };
  rating?: number;
  userRatingCount?: number;
  priceLevel?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text?: string };
  nationalPhoneNumber?: string;
  currentOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
  };
  regularOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
  };
}

// Lightweight FieldMasks — explicitly excludes `reviews` and `photos` to avoid extra SKU/photo billing
const RECONCILE_SEARCH_FIELD_MASK = [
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
  'places.nationalPhoneNumber',
  'places.currentOpeningHours',
  'places.regularOpeningHours',
].join(',');

const PLACE_DETAILS_FIELD_MASK = [
  'id',
  'displayName',
  'formattedAddress',
  'location',
  'rating',
  'userRatingCount',
  'priceLevel',
  'websiteUri',
  'googleMapsUri',
  'primaryTypeDisplayName',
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
  fetchImpl?: HydratorFetchFn;
  onHydrated?: (restaurant: VerifiedRestaurant) => void;
}

export interface HydrateLocalResult {
  restaurants: VerifiedRestaurant[];
  placeIdRemap: Map<string, string>; // `local:<id>` -> resolved placeId
  placesApiCalls: number;
  cacheHits: number;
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

function extractTodayHours(weekdayDescriptions?: string[]): string | null {
  if (!weekdayDescriptions || weekdayDescriptions.length === 0) return null;
  const jsDay = new Date().getDay();
  const googleIdx = jsDay === 0 ? 6 : jsDay - 1;
  const line = weekdayDescriptions[googleIdx];
  if (!line) return null;
  const colon = line.indexOf(':');
  return colon !== -1 ? line.slice(colon + 1).trim() : line;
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
        .filter((t) => t.length >= 2),
    );
  const sa = toSet(a);
  const sb = toSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const denom = Math.min(sa.size, sb.size);
  return denom === 0 ? 0 : inter / denom;
}

function inferPriceLevelFromDishes(dishes: MatchedMenuDish[]): PriceLevel {
  const prices: number[] = [];
  for (const d of dishes) {
    if (!d.price) continue;
    const m = d.price.match(/\d{1,3}(?:\.\d{2})?/);
    if (m) {
      const val = Number(m[0]);
      if (Number.isFinite(val) && val > 0 && val < 300) {
        prices.push(val);
      }
    }
  }
  if (prices.length === 0) return null;
  const avg = prices.reduce((acc, v) => acc + v, 0) / prices.length;
  if (avg <= 14) return '$';
  if (avg <= 28) return '$$';
  if (avg <= 55) return '$$$';
  return '$$$$';
}

function lightPlaceToCached(item: LightGooglePlace): CachedPlace | null {
  if (!item.id || !item.displayName?.text || !item.location) return null;
  const hours = item.currentOpeningHours ?? item.regularOpeningHours;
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

interface ReconcilePlaceOutcome {
  place: CachedPlace | null;
  transientError: boolean;
}

async function reconcileRestaurantToPlace(
  r: LocalMatchedRestaurant,
  apiKey: string,
  fetchImpl: HydratorFetchFn,
  externalSignal?: AbortSignal,
): Promise<ReconcilePlaceOutcome> {
  const { signal, cleanup } = buildTimedSignal(
    config.placesTimeoutMs,
    externalSignal,
  );
  const startedAt = performance.now();
  try {
    const textQuery = `${r.name} ${r.address || r.city}`.trim();
    const res = await fetchImpl(
      'https://places.googleapis.com/v1/places:searchText',
      {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': RECONCILE_SEARCH_FIELD_MASK,
        },
        body: JSON.stringify({
          textQuery,
          maxResultCount: 3,
          locationBias: {
            circle: {
              center: { latitude: r.lat, longitude: r.lng },
              radius: 250,
            },
          },
        }),
      },
    );
    if (!res.ok) {
      recordApiUsage({
        provider: 'google_places',
        operation: 'reconcile_search',
        modelOrSku: 'places_search_enterprise',
        requestUnits: 1,
        estCostUsd: 0,
        latencyMs: performance.now() - startedAt,
        status: 'error',
        httpStatus: res.status,
      });
      return { place: null, transientError: true };
    }
    recordApiUsage({
      provider: 'google_places',
      operation: 'reconcile_search',
      modelOrSku: 'places_search_enterprise',
      requestUnits: 1,
      estCostUsd: estimatePlacesCostUsd('places_search_enterprise', 1),
      latencyMs: performance.now() - startedAt,
      status: 'ok',
      httpStatus: res.status,
    });
    const data = (await res.json()) as { places?: LightGooglePlace[] };
    const candidates = data.places ?? [];
    const targetPhone = normalizePhoneDigits(r.phone);

    let best: LightGooglePlace | null = null;
    let bestScore = -1;

    for (const c of candidates) {
      if (!c.id || !c.displayName?.text || !c.location) continue;
      const distMiles = haversineMiles(
        r.lat,
        r.lng,
        c.location.latitude,
        c.location.longitude,
      );
      if (distMiles > 0.35) continue;

      const phoneMatch =
        targetPhone.length >= 10 &&
        normalizePhoneDigits(c.nationalPhoneNumber) === targetPhone;
      const overlap = nameTokenOverlap(r.name, c.displayName.text);

      if (!phoneMatch && overlap < 0.4) continue;
      const score = (phoneMatch ? 2 : 0) + overlap - distMiles;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    return {
      place: best ? lightPlaceToCached(best) : null,
      transientError: false,
    };
  } catch (err) {
    recordApiUsage({
      provider: 'google_places',
      operation: 'reconcile_search',
      modelOrSku: 'places_search_enterprise',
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
    return { place: null, transientError: true };
  } finally {
    cleanup();
  }
}

async function fetchLightweightPlaceDetails(
  googlePlaceId: string,
  apiKey: string,
  fetchImpl: HydratorFetchFn,
  externalSignal?: AbortSignal,
): Promise<CachedPlace | null> {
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
      return null;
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
    return lightPlaceToCached(item);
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
    return null;
  } finally {
    cleanup();
  }
}

function buildLocalEvidence(
  r: LocalMatchedRestaurant,
  modifiers: string[],
): DishEvidence {
  const top = r.matchedDishes[0];
  const combinedText = r.matchedDishes
    .map((d) => `${d.name} ${d.canonicalName} ${d.description ?? ''}`)
    .join(' ');
  const normCombined = normalizeText(combinedText);
  const modifierMatch = modifiers.some((m) => {
    const nm = normalizeText(m);
    return (
      nm.length > 0 &&
      nm !== 'open late' &&
      nm !== 'late night' &&
      nm !== 'after midnight' &&
      !nm.startsWith('without ') &&
      !nm.startsWith('no ') &&
      normCombined.includes(nm)
    );
  });

  const rawDescription = top?.description?.trim() || null;
  const snippet =
    rawDescription && rawDescription.length > 180
      ? `${rawDescription.slice(0, 177).trim()}…`
      : rawDescription;

  return {
    tier: r.matchTier,
    matchedItemName: top?.name || top?.canonicalName || null,
    price: top?.price ?? null,
    snippet,
    sourceUrl: top?.sourceUrl ?? r.websiteUrl ?? null,
    sourceLabel: 'Menu Index',
    sourceType: 'official_menu',
    modifierMatch,
    verifiedAt: Date.now(),
    fromCache: true,
  };
}

function toVerifiedFromLocal(
  r: LocalMatchedRestaurant,
  hydrated: CachedPlace | null,
  modifiers: string[],
): VerifiedRestaurant {
  const evidence = buildLocalEvidence(r, modifiers);
  const fallbackMapsUri = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    `${r.name} ${r.address} ${r.city} CA`.trim(),
  )}`;
  const fullLocalAddress = r.address
    ? `${r.address}, ${r.city}, CA ${r.postalCode}`.trim()
    : `${r.city}, CA ${r.postalCode}`.trim();

  return {
    placeId: hydrated?.placeId ?? r.placeId,
    name: hydrated?.name ?? r.name,
    address: hydrated?.address || fullLocalAddress,
    city: hydrated?.city || r.city,
    lat: hydrated?.lat ?? r.lat,
    lng: hydrated?.lng ?? r.lng,
    distanceMiles: r.distanceMiles,
    rating: hydrated?.rating ?? null,
    ratingCount: hydrated?.ratingCount ?? 0,
    priceLevel:
      hydrated?.priceLevel ?? inferPriceLevelFromDishes(r.matchedDishes),
    isOpenNow: hydrated?.isOpenNow ?? null,
    todayHours: hydrated?.todayHours ?? null,
    websiteUri: hydrated?.websiteUri ?? r.websiteUrl,
    googleMapsUri: hydrated?.googleMapsUri ?? fallbackMapsUri,
    cuisineLabel: hydrated?.cuisineLabel ?? 'Restaurant',
    evidence,
    matchedDishes: r.matchedDishes,
    indexerRestaurantId: r.restaurantId,
  };
}

/**
 * Hydrates top Tier 0 winning local restaurants with lightweight live Google Places
 * metadata (`rating`, `userRatingCount`, `currentOpeningHours` / `openNow`, `priceLevel`),
 * persisting 1-to-1 `restaurant_place_links` so each indexed restaurant is reconciled once.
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
  const modifiers = options.modifiers ?? [];
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 5));

  const results: Array<VerifiedRestaurant | null> = new Array(
    localRestaurants.length,
  ).fill(null);
  const placeIdRemap = new Map<string, string>();
  let placesApiCalls = 0;
  let cacheHits = 0;
  let cursor = 0;

  const worker = async () => {
    while (cursor < localRestaurants.length) {
      if (options.signal?.aborted) return;
      const idx = cursor++;
      const local = localRestaurants[idx];
      let cachedPlace: CachedPlace | null = null;

      try {
        const link = await cache.getPlaceLink(local.restaurantId);
        const isNegativeMissSentinel =
          link?.googlePlaceId === UNMATCHED_PLACE_LINK_SENTINEL;
        const isFreshNegativeMiss =
          isNegativeMissSentinel &&
          !options.refresh &&
          Date.now() - link!.matchedAt < config.negativeCacheTtlMs;

        if (isFreshNegativeMiss) {
          cacheHits++;
        } else if (link && !isNegativeMissSentinel) {
          if (!options.refresh) {
            cachedPlace = await cache.getPlace(
              link.googlePlaceId,
              false,
              config.placesHydrationTtlMs,
            );
            if (cachedPlace) cacheHits++;
          }
          if (!cachedPlace && canCallPlaces && !options.signal?.aborted) {
            placesApiCalls++;
            cachedPlace = await fetchLightweightPlaceDetails(
              link.googlePlaceId,
              apiKey,
              fetchImpl,
              options.signal,
            );
            if (cachedPlace) {
              await cache.upsertPlace(cachedPlace);
            }
          }
        } else if (canCallPlaces && !options.signal?.aborted) {
          placesApiCalls++;
          const outcome = await reconcileRestaurantToPlace(
            local,
            apiKey,
            fetchImpl,
            options.signal,
          );
          if (outcome.place) {
            cachedPlace = outcome.place;
            await cache.setPlaceLink(local.restaurantId, cachedPlace.placeId);
            await cache.upsertPlace(cachedPlace);
          } else if (!outcome.transientError && !options.signal?.aborted) {
            // Cache genuine no-match for 24h (`negativeCacheTtlMs`) to avoid repeat wasted Places searches
            await cache.setPlaceLink(
              local.restaurantId,
              UNMATCHED_PLACE_LINK_SENTINEL,
            );
          }
        }
      } catch {
        // Non-fatal: fall back cleanly to local metadata
      }

      const verified = toVerifiedFromLocal(local, cachedPlace, modifiers);
      placeIdRemap.set(local.placeId, verified.placeId);
      results[idx] = verified;
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, localRestaurants.length) }, () =>
      worker(),
    ),
  );

  const finalList = results.filter(
    (r): r is VerifiedRestaurant => r !== null,
  );

  // Honor open-late requests by promoting verified late-night spots within each match tier
  if (options.openLateRequested) {
    finalList.sort((a, b) => {
      const tierA = a.evidence.tier === 'confirmed_menu' ? 0 : 1;
      const tierB = b.evidence.tier === 'confirmed_menu' ? 0 : 1;
      if (tierA !== tierB) return tierA - tierB;
      const lateA = isOpenLateHours(a.todayHours) ? 1 : 0;
      const lateB = isOpenLateHours(b.todayHours) ? 1 : 0;
      if (lateA !== lateB) return lateB - lateA;
      return 0;
    });
  }

  for (const r of finalList) {
    if (options.signal?.aborted) break;
    options.onHydrated?.(r);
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
    },
    hydrateWallStart,
  );

  return {
    restaurants: finalList,
    placeIdRemap,
    placesApiCalls,
    cacheHits,
  };
}

/**
 * Remaps temporary `local:<id>` placeIds inside Choice C3 chips to hydrated Google Place IDs.
 */
export function remapGroundedChipPlaceIds(
  chips: GroundedDishChip[],
  placeIdRemap: Map<string, string>,
): GroundedDishChip[] {
  return chips.map((chip) => ({
    ...chip,
    placeIds: chip.placeIds.map((pid) => placeIdRemap.get(pid) ?? pid),
  }));
}
