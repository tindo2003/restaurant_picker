import type {
  DishEvidence,
  GroundedDishChip,
  MatchedMenuDish,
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
} from '../db/cache.js';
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
  businessStatus?: string;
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
  'places.businessStatus',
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
  'businessStatus',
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
  placeIdRemap: Map<string, string>; // `local:<shard>:<id>` -> resolved placeId
  excludedLocalPlaceIds: Set<string>; // `local:<shard>:<id>` filtered out (e.g. CLOSED_PERMANENTLY)
  closedFilteredCount: number;
  placesApiCalls: number;
  cacheHits: number;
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
    matchedItemName: top?.name || top?.canonicalName || null,
    price: top?.price ?? null,
    snippet,
    sourceUrl: resolvedSource?.url ?? null,
    sourceLabel: resolvedSource?.label ?? null,
    sourceType,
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
  const fallbackMapsUri = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    `${r.name} ${r.address} ${r.city}`.trim(),
  )}`;
  const googleMapsUri =
    resolveCardMapsLink({ googleMapsUri: hydrated?.googleMapsUri ?? '' }) ??
    fallbackMapsUri;
  const websiteUri =
    sanitizeSourceUrl(hydrated?.websiteUri, googleMapsUri) ??
    sanitizeSourceUrl(r.websiteUrl, googleMapsUri);
  const sanitizedDishes = r.matchedDishes.map((dish) => ({
    ...dish,
    sourceUrl: sanitizeSourceUrl(dish.sourceUrl, googleMapsUri),
  }));
  const evidence = buildLocalEvidence(
    r,
    sanitizedDishes,
    websiteUri,
    googleMapsUri,
    modifiers,
  );
  const cityZip = [r.city, r.postalCode].filter(Boolean).join(' ').trim();
  const fullLocalAddress = r.address
    ? cityZip
      ? `${r.address}, ${cityZip}`
      : r.address
    : cityZip;

  const shardId = r.shardId ?? DEFAULT_MENU_SHARD_ID;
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
      hydrated?.priceLevel ?? inferPriceLevelFromDishes(sanitizedDishes),
    isOpenNow: hydrated?.isOpenNow ?? null,
    todayHours: hydrated?.todayHours ?? null,
    websiteUri,
    googleMapsUri,
    cuisineLabel: hydrated?.cuisineLabel ?? 'Restaurant',
    evidence,
    matchedDishes: sanitizedDishes,
    indexerRestaurantId: r.restaurantId,
    indexerShardId: shardId,
    indexerRestaurantKey: getLocalLinkKey(r),
  };
}

/**
 * Hydrates top Tier 0 winning local restaurants with lightweight live Google Places
 * metadata (`rating`, `userRatingCount`, `currentOpeningHours` / `openNow`, `priceLevel`,
 * `businessStatus`), persisting 1-to-1 shard-safe `restaurant_place_links` (`<shard>:<id>`)
 * so each indexed restaurant is reconciled once, any `CLOSED_PERMANENTLY` spot is cached
 * and filtered out, and cross-shard border duplicates resolving to the same Google Place ID
 * are deduplicated before streaming.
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
  const excludedLocalPlaceIds = new Set<string>();
  let closedFilteredCount = 0;
  let placesApiCalls = 0;
  let cacheHits = 0;
  let cursor = 0;

  const worker = async () => {
    while (cursor < localRestaurants.length) {
      if (options.signal?.aborted) return;
      const idx = cursor++;
      const local = localRestaurants[idx];
      const linkKey = getLocalLinkKey(local);
      let cachedPlace: CachedPlace | null = null;
      let isPermanentlyClosed = false;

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
          isPermanentlyClosed = true;
        } else if (isClosedSentinel && options.refresh) {
          const priorPlaceId = extractPlaceIdFromClosedLink(link!.googlePlaceId);
          if (priorPlaceId && canCallPlaces && !options.signal?.aborted) {
            placesApiCalls++;
            cachedPlace = await fetchLightweightPlaceDetails(
              priorPlaceId,
              apiKey,
              fetchImpl,
              options.signal,
            );
            if (cachedPlace) {
              await cache.upsertPlace(cachedPlace);
              if (isPermanentlyClosedPlace(cachedPlace)) {
                await cache.setPlaceLink(
                  linkKey,
                  encodeClosedPermanentlyLink(cachedPlace.placeId),
                );
                isPermanentlyClosed = true;
              } else {
                // Reopened / operational again: restore active link
                await cache.setPlaceLink(linkKey, cachedPlace.placeId);
              }
            } else {
              isPermanentlyClosed = true;
            }
          } else {
            isPermanentlyClosed = true;
          }
        } else if (isFreshNegativeMiss) {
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
          if (isPermanentlyClosedPlace(cachedPlace)) {
            await cache.setPlaceLink(
              linkKey,
              encodeClosedPermanentlyLink(cachedPlace!.placeId),
            );
            isPermanentlyClosed = true;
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
            await cache.upsertPlace(cachedPlace);
            if (isPermanentlyClosedPlace(cachedPlace)) {
              await cache.setPlaceLink(
                linkKey,
                encodeClosedPermanentlyLink(cachedPlace.placeId),
              );
              isPermanentlyClosed = true;
            } else {
              await cache.setPlaceLink(linkKey, cachedPlace.placeId);
            }
          } else if (!outcome.transientError && !options.signal?.aborted) {
            // Cache genuine no-match for 24h (`negativeCacheTtlMs`) to avoid repeat wasted Places searches
            await cache.setPlaceLink(linkKey, UNMATCHED_PLACE_LINK_SENTINEL);
          }
        }
      } catch {
        // Non-fatal: fall back cleanly to local metadata
      }

      if (isPermanentlyClosed) {
        closedFilteredCount++;
        excludedLocalPlaceIds.add(local.placeId);
        continue;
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

  // Deduplicate hydrated results by resolved Google placeId (keeping higher-tier / better-ranked entry)
  // and merging up to 3 unique same-tier matchedDishes so remapped C3 chips and cards stay consistent.
  const dedupedByPlaceId = new Map<string, VerifiedRestaurant>();
  for (const r of results) {
    if (!r) continue;
    const existing = dedupedByPlaceId.get(r.placeId);
    if (!existing) {
      dedupedByPlaceId.set(r.placeId, r);
      continue;
    }
    const existingIsConfirmed = existing.evidence.tier === 'confirmed_menu';
    const candidateIsConfirmed = r.evidence.tier === 'confirmed_menu';
    if (!existingIsConfirmed && candidateIsConfirmed) {
      dedupedByPlaceId.set(r.placeId, r);
    } else if (existing.evidence.tier === r.evidence.tier) {
      const existingDishes = existing.matchedDishes ?? [];
      const candidateDishes = r.matchedDishes ?? [];
      const merged = [...existingDishes];
      const seenNames = new Map<string, number>();
      merged.forEach((d, idx) => {
        const norm = normalizeText(d.canonicalName || d.name || '');
        if (norm && !seenNames.has(norm)) seenNames.set(norm, idx);
      });
      let dishesChanged = false;
      for (const dish of candidateDishes) {
        const norm = normalizeText(dish.canonicalName || dish.name || '');
        if (!norm) continue;
        const existingIdx = seenNames.get(norm);
        if (existingIdx !== undefined) {
          if (!merged[existingIdx].sourceUrl && dish.sourceUrl) {
            merged[existingIdx] = {
              ...merged[existingIdx],
              sourceUrl: sanitizeSourceUrl(
                dish.sourceUrl,
                existing.googleMapsUri,
              ),
            };
            dishesChanged = true;
          }
          continue;
        }
        if (merged.length >= 3) continue;
        seenNames.set(norm, merged.length);
        merged.push(dish);
        dishesChanged = true;
      }

      const nextWebsiteUri =
        existing.websiteUri ??
        sanitizeSourceUrl(r.websiteUri, existing.googleMapsUri);
      const existingValidSource = existing.evidence.sourceUrl
        ? classifyCardLink(existing.evidence.sourceUrl, {
            sourceType: existing.evidence.sourceType,
            googleMapsUri: existing.googleMapsUri,
          })
        : null;
      const candidateValidSource = r.evidence.sourceUrl
        ? classifyCardLink(r.evidence.sourceUrl, {
            sourceType: r.evidence.sourceType,
            googleMapsUri: existing.googleMapsUri,
          })
        : null;
      const shouldBackfillEvidence =
        existingValidSource === null && candidateValidSource !== null;
      const nextEvidence = shouldBackfillEvidence
        ? {
            ...existing.evidence,
            sourceUrl: candidateValidSource.url,
            sourceLabel: candidateValidSource.label,
            sourceType: r.evidence.sourceType,
          }
        : existing.evidence;

      if (
        dishesChanged ||
        nextWebsiteUri !== existing.websiteUri ||
        shouldBackfillEvidence
      ) {
        dedupedByPlaceId.set(r.placeId, {
          ...existing,
          websiteUri: nextWebsiteUri,
          evidence: nextEvidence,
          matchedDishes: merged,
        });
      }
    }
  }
  const finalList = Array.from(dedupedByPlaceId.values());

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
    excludedLocalPlaceIds,
    closedFilteredCount,
    placesApiCalls,
    cacheHits,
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

  // Preserve Choice C3 invariant: only show chips when >= 2 distinct clusters remain
  return updated.length >= 2 ? updated : [];
}
