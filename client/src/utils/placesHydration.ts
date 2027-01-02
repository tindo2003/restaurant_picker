import {
  collectShownDishPrices,
  reconcilePriceLevelWithShownPrices,
} from '../../../shared/cardFormat';
import type {
  EvidenceTier,
  GroundedDishChip,
  PlacesHydrateResponse,
  PlacesHydrationPatch,
  VerifiedRestaurant,
} from '../../../shared/types';

export const SCROLL_HYDRATE_MAX_BATCH = 6;
export const SCROLL_HYDRATE_DEBOUNCE_MS = 150;
export const FILTER_HYDRATE_MAX_BATCH = 10;

const TIER_PRECEDENCE: Record<EvidenceTier, number> = {
  confirmed_menu: 0,
  mentioned: 1,
  similar_dish: 2,
  cuisine_only: 3,
};

function normalizeDishName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface PlacesFilterCriteria {
  openNow: boolean;
  minRating: number;
  sortBy: 'best' | 'distance' | 'rating';
}

export function needsPlacesFilterHydration(
  filters: PlacesFilterCriteria,
): boolean {
  return filters.openNow || filters.minRating > 0 || filters.sortBy === 'rating';
}

/**
 * Exempts unhydrated Tier 0 cards from `minRating` ONLY while hydration is still
 * pending or in-flight. Once a key has been attempted and settled (resolved, unmatched,
 * errored, or capped), the real `minRating` predicate applies.
 */
export function passesMinRatingWithPendingHydration(
  restaurant: VerifiedRestaurant,
  minRating: number,
  attemptedKeys: ReadonlySet<string>,
  hydratingKeys: ReadonlySet<string>,
): boolean {
  if (minRating <= 0) return true;
  if (restaurant.rating !== null) {
    return restaurant.rating >= minRating;
  }
  if (restaurant.placesHydrated === false && restaurant.indexerRestaurantKey) {
    const key = restaurant.indexerRestaurantKey;
    const isPending = !attemptedKeys.has(key);
    const isInFlight = hydratingKeys.has(key);
    if (isPending || isInFlight) {
      return true;
    }
  }
  return false;
}

/**
 * Selects unhydrated restaurant keys prioritized by evidence tier (`confirmed_menu`
 * ahead of `mentioned`, `similar_dish`, and `cuisine_only`), excluding keys already
 * attempted or currently in-flight for the active search.
 */
export function getPrioritizedUnhydratedKeys(
  restaurants: VerifiedRestaurant[],
  attemptedKeys: ReadonlySet<string>,
  hydratingKeys: ReadonlySet<string>,
): string[] {
  const candidates: Array<{ key: string; tierRank: number; idx: number }> = [];
  const seen = new Set<string>();

  for (let i = 0; i < restaurants.length; i++) {
    const r = restaurants[i];
    if (r.placesHydrated !== false) continue;
    const key = r.indexerRestaurantKey;
    if (!key || seen.has(key) || attemptedKeys.has(key) || hydratingKeys.has(key)) {
      continue;
    }
    seen.add(key);
    candidates.push({
      key,
      tierRank: TIER_PRECEDENCE[r.evidence.tier] ?? 3,
      idx: i,
    });
  }

  candidates.sort((a, b) => {
    if (a.tierRank !== b.tierRank) return a.tierRank - b.tierRank;
    return a.idx - b.idx;
  });

  return candidates.map((c) => c.key);
}

export function chunkHydrationKeys(
  keys: string[],
  maxBatchSize = FILTER_HYDRATE_MAX_BATCH,
): string[][] {
  const safeMax = Math.max(1, Math.floor(maxBatchSize));
  const chunks: string[][] = [];
  for (let i = 0; i < keys.length; i += safeMax) {
    chunks.push(keys.slice(i, i + safeMax));
  }
  return chunks;
}

export function mergePlacesPatchIntoRestaurant(
  existing: VerifiedRestaurant,
  patch: PlacesHydrationPatch,
): VerifiedRestaurant {
  return {
    ...existing,
    placeId: patch.placeId || existing.placeId,
    placesHydrated: patch.placesHydrated,
    name: patch.name ?? existing.name,
    address: patch.address ?? existing.address,
    city: patch.city ?? existing.city,
    lat: patch.lat ?? existing.lat,
    lng: patch.lng ?? existing.lng,
    rating: patch.rating,
    ratingCount: patch.ratingCount ?? existing.ratingCount,
    priceLevel: reconcilePriceLevelWithShownPrices(
      patch.priceLevel ?? existing.priceLevel,
      collectShownDishPrices({
        evidencePrice: existing.evidence.price,
        matchedDishes: existing.matchedDishes,
      }),
    ),
    isOpenNow: patch.isOpenNow,
    todayHours: patch.todayHours,
    utcOffsetMinutes:
      patch.utcOffsetMinutes !== undefined
        ? patch.utcOffsetMinutes
        : existing.utcOffsetMinutes,
    weekdayDescriptions:
      patch.weekdayDescriptions !== undefined
        ? patch.weekdayDescriptions
        : existing.weekdayDescriptions,
    openingPeriods:
      patch.openingPeriods !== undefined
        ? patch.openingPeriods
        : existing.openingPeriods,
    googleMapsUri: patch.googleMapsUri ?? existing.googleMapsUri,
    websiteUri:
      patch.websiteUri !== undefined ? patch.websiteUri : existing.websiteUri,
    cuisineLabel: patch.cuisineLabel ?? existing.cuisineLabel,
  };
}

export interface ApplyHydrationInput {
  restaurants: VerifiedRestaurant[];
  groundedChips: GroundedDishChip[];
  activeDishChipId: string | null;
  selectedPlaceId: string | null;
  response: PlacesHydrateResponse;
}

export interface ApplyHydrationOutput {
  restaurants: VerifiedRestaurant[];
  groundedChips: GroundedDishChip[];
  activeDishChipId: string | null;
  selectedPlaceId: string | null;
  placeIdRemap: Map<string, string>;
  removedPlaceIds: Set<string>;
}

/**
 * Pure client-side reconciliation for `POST /api/places/hydrate` responses:
 * - Removes `CLOSED_PERMANENTLY` restaurants (tracking their current `placeId`s)
 * - Merges Places-only patches while preserving inferred `priceLevel`
 * - Deduplicates `ChIJ...` collisions (4-tier precedence; merges up to 3 unique same-tier `matchedDishes`)
 * - Remaps and deduplicates `groundedChips[].placeIds`, enforces `>= 2` chips invariant,
 *   and resets `activeDishChipId` if pruned
 * - Updates `selectedPlaceId` in lockstep (or clears it if removed)
 */
export function applyPlacesHydrationResult(
  input: ApplyHydrationInput,
): ApplyHydrationOutput {
  const closedKeySet = new Set(input.response.closedKeys ?? []);
  const patches = input.response.patches ?? {};
  const placeIdRemap = new Map<string, string>();
  const removedPlaceIds = new Set<string>();
  let nextSelectedPlaceId = input.selectedPlaceId;

  // Step 1: Drop closed keys and merge patches
  const patchedList: VerifiedRestaurant[] = [];
  for (const r of input.restaurants) {
    const key = r.indexerRestaurantKey;
    if (key && closedKeySet.has(key)) {
      removedPlaceIds.add(r.placeId);
      if (nextSelectedPlaceId === r.placeId) {
        nextSelectedPlaceId = null;
      }
      continue;
    }

    if (key && patches[key]) {
      const patch = patches[key];
      const merged = mergePlacesPatchIntoRestaurant(r, patch);
      if (merged.placeId !== r.placeId) {
        placeIdRemap.set(r.placeId, merged.placeId);
        if (nextSelectedPlaceId === r.placeId) {
          nextSelectedPlaceId = merged.placeId;
        }
      }
      patchedList.push(merged);
    } else {
      patchedList.push(r);
    }
  }

  // Step 2: Deduplicate by resolved `placeId` (4-tier precedence + up to 3 same-tier matchedDishes)
  const dedupedByPlaceId = new Map<string, VerifiedRestaurant>();
  for (const candidate of patchedList) {
    const existing = dedupedByPlaceId.get(candidate.placeId);
    if (!existing) {
      dedupedByPlaceId.set(candidate.placeId, candidate);
      continue;
    }

    const existingRank = TIER_PRECEDENCE[existing.evidence.tier] ?? 3;
    const candidateRank = TIER_PRECEDENCE[candidate.evidence.tier] ?? 3;

    if (candidateRank < existingRank) {
      // Candidate has strictly stronger evidence tier (e.g. confirmed_menu beats similar_dish)
      const hydratedFallback =
        candidate.placesHydrated === false && existing.placesHydrated === true
          ? {
              ...candidate,
              placesHydrated: true,
              rating: existing.rating,
              ratingCount: existing.ratingCount,
              priceLevel: reconcilePriceLevelWithShownPrices(
                existing.priceLevel ?? candidate.priceLevel,
                collectShownDishPrices({
                  evidencePrice: candidate.evidence.price,
                  matchedDishes: candidate.matchedDishes,
                }),
              ),
              isOpenNow: existing.isOpenNow,
              todayHours: existing.todayHours,
              googleMapsUri: existing.googleMapsUri,
              websiteUri: existing.websiteUri ?? candidate.websiteUri,
              cuisineLabel: existing.cuisineLabel,
            }
          : candidate;
      dedupedByPlaceId.set(candidate.placeId, hydratedFallback);
    } else if (existingRank === candidateRank) {
      const existingDishes = existing.matchedDishes ?? [];
      const candidateDishes = candidate.matchedDishes ?? [];
      const mergedDishes = [...existingDishes];
      const seenNames = new Set(
        mergedDishes.map((d) => normalizeDishName(d.canonicalName || d.name || '')),
      );
      for (const dish of candidateDishes) {
        if (mergedDishes.length >= 3) break;
        const norm = normalizeDishName(dish.canonicalName || dish.name || '');
        if (norm && !seenNames.has(norm)) {
          seenNames.add(norm);
          mergedDishes.push(dish);
        }
      }

      const adoptHydration =
        existing.placesHydrated === false && candidate.placesHydrated === true;
      if (mergedDishes.length !== existingDishes.length || adoptHydration) {
        dedupedByPlaceId.set(candidate.placeId, {
          ...existing,
          ...(adoptHydration
            ? {
                placesHydrated: true,
                rating: candidate.rating,
                ratingCount: candidate.ratingCount,
                priceLevel: reconcilePriceLevelWithShownPrices(
                  candidate.priceLevel ?? existing.priceLevel,
                  collectShownDishPrices({
                    evidencePrice: existing.evidence.price,
                    matchedDishes: mergedDishes,
                  }),
                ),
                isOpenNow: candidate.isOpenNow,
                todayHours: candidate.todayHours,
                googleMapsUri: candidate.googleMapsUri,
                websiteUri: candidate.websiteUri ?? existing.websiteUri,
                cuisineLabel: candidate.cuisineLabel,
              }
            : {}),
          matchedDishes: mergedDishes,
        });
      }
    } else if (
      existing.placesHydrated === false &&
      candidate.placesHydrated === true
    ) {
      // Existing has stronger tier, but candidate carries newly hydrated metadata
      dedupedByPlaceId.set(candidate.placeId, {
        ...existing,
        placesHydrated: true,
        rating: candidate.rating,
        ratingCount: candidate.ratingCount,
        priceLevel: reconcilePriceLevelWithShownPrices(
          candidate.priceLevel ?? existing.priceLevel,
          collectShownDishPrices({
            evidencePrice: existing.evidence.price,
            matchedDishes: existing.matchedDishes,
          }),
        ),
        isOpenNow: candidate.isOpenNow,
        todayHours: candidate.todayHours,
        googleMapsUri: candidate.googleMapsUri,
        websiteUri: candidate.websiteUri ?? existing.websiteUri,
        cuisineLabel: candidate.cuisineLabel,
      });
    }
  }

  const finalRestaurants = Array.from(dedupedByPlaceId.values());
  const survivingPlaceIds = new Set(finalRestaurants.map((r) => r.placeId));

  if (nextSelectedPlaceId && !survivingPlaceIds.has(nextSelectedPlaceId)) {
    nextSelectedPlaceId = null;
  }

  // Step 3: Remap & deduplicate groundedChips, enforce >= 2 chips invariant
  const remappedChips = input.groundedChips
    .map((chip) => {
      const placeIds = Array.from(
        new Set(
          chip.placeIds
            .filter((pid) => !removedPlaceIds.has(pid))
            .map((pid) => placeIdRemap.get(pid) ?? pid)
            .filter((pid) => survivingPlaceIds.has(pid)),
        ),
      );
      return {
        ...chip,
        placeIds,
        restaurantCount: placeIds.length,
      };
    })
    .filter((chip) => chip.restaurantCount > 0);

  const finalChips = remappedChips.length >= 2 ? remappedChips : [];
  const nextActiveDishChipId =
    input.activeDishChipId &&
    finalChips.some((c) => c.id === input.activeDishChipId)
      ? input.activeDishChipId
      : null;

  return {
    restaurants: finalRestaurants,
    groundedChips: finalChips,
    activeDishChipId: nextActiveDishChipId,
    selectedPlaceId: nextSelectedPlaceId,
    placeIdRemap,
    removedPlaceIds,
  };
}

export interface ScrollArmedHydrationController {
  observe(key: string, el: HTMLElement): void;
  unobserve(key: string): void;
  arm(): void;
  destroy(): void;
}

/**
 * StrictMode-safe scroll-armed IntersectionObserver (`rootMargin: '0px'`, 150ms debounce,
 * max 6 keys/batch) that stays disarmed until the first user scroll event so tall desktop
 * viewports do not immediately auto-hydrate below-the-fold cards on initial render.
 */
export function createScrollArmedHydrationObserver(options: {
  onHydrateKeys: (keys: string[]) => void;
  scrollHost?: HTMLElement | null;
  maxBatchSize?: number;
  debounceMs?: number;
}): ScrollArmedHydrationController {
  const maxBatchSize = options.maxBatchSize ?? SCROLL_HYDRATE_MAX_BATCH;
  const debounceMs = options.debounceMs ?? SCROLL_HYDRATE_DEBOUNCE_MS;
  const observedEls = new Map<string, HTMLElement>();
  const visibleKeys = new Set<string>();
  let scrollArmed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const scheduleFlush = () => {
    if (destroyed || !scrollArmed || visibleKeys.size === 0) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (destroyed || !scrollArmed) return;
      const batch = Array.from(visibleKeys).slice(0, maxBatchSize);
      if (batch.length > 0) {
        for (const k of batch) {
          visibleKeys.delete(k);
        }
        options.onHydrateKeys(batch);
      }
      if (visibleKeys.size > 0) {
        scheduleFlush();
      }
    }, debounceMs);
  };

  const observer =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(
          (entries) => {
            if (destroyed) return;
            let added = false;
            for (const entry of entries) {
              const key = (entry.target as HTMLElement).dataset.hydrateKey;
              if (!key) continue;
              if (entry.isIntersecting) {
                visibleKeys.add(key);
                added = true;
              } else {
                visibleKeys.delete(key);
              }
            }
            if (added) {
              scheduleFlush();
            }
          },
          { root: null, rootMargin: '0px', threshold: 0.1 },
        )
      : null;

  const arm = () => {
    if (destroyed || scrollArmed) return;
    scrollArmed = true;
    scheduleFlush();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('scroll', arm, { passive: true });
  }
  options.scrollHost?.addEventListener('scroll', arm, { passive: true });

  return {
    observe(key: string, el: HTMLElement) {
      if (destroyed) return;
      const prev = observedEls.get(key);
      if (prev && prev !== el) {
        observer?.unobserve(prev);
        visibleKeys.delete(key);
      }
      observedEls.set(key, el);
      observer?.observe(el);
    },
    unobserve(key: string) {
      const prev = observedEls.get(key);
      if (prev) {
        observer?.unobserve(prev);
        observedEls.delete(key);
      }
      visibleKeys.delete(key);
    },
    arm,
    destroy() {
      destroyed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('scroll', arm);
      }
      options.scrollHost?.removeEventListener('scroll', arm);
      observer?.disconnect();
      observedEls.clear();
      visibleKeys.clear();
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    },
  };
}
