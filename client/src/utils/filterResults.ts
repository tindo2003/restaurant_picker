import { resolveRestaurantOpenState } from '../../../shared/hours';
import type {
  GroundedDishChip,
  PriceLevel,
  VerifiedRestaurant,
} from '../../../shared/types';
import {
  compareRestaurants,
  type RestaurantSortBy,
  type SearchSource,
} from '../../../shared/sortRestaurants';
import { passesMinRatingWithPendingHydration } from './placesHydration';

export type SortMode = RestaurantSortBy;

export const PRICE_TIERS = ['$', '$$', '$$$', '$$$$'] as const;

export interface FilterState {
  openNow: boolean;
  confirmedOnly: boolean;
  price: PriceLevel | 'all';
  minRating: number;
  sortBy: SortMode;
}

export const DEFAULT_FILTERS: FilterState = {
  openNow: false,
  confirmedOnly: false,
  price: 'all',
  minRating: 0,
  sortBy: 'best',
};

export interface GroundedDishChipWithCount extends GroundedDishChip {
  filteredCount: number;
}

export interface CommonFilterOptions {
  nowMs?: number;
  strictOpenNow?: boolean;
  attemptedKeys?: ReadonlySet<string>;
  hydratingKeys?: ReadonlySet<string>;
}

export interface FilterRestaurantResultsInput extends CommonFilterOptions {
  restaurants: VerifiedRestaurant[];
  filters: FilterState;
  groundedChips?: GroundedDishChip[];
  activeDishChipId?: string | null;
  searchSource?: SearchSource;
  showUnverified?: boolean;
}

export interface FilteredRestaurantResults {
  verified: VerifiedRestaurant[];
  similar: VerifiedRestaurant[];
  unverified: VerifiedRestaurant[];
  mapRestaurants: VerifiedRestaurant[];
  verifiedBeforeChip: VerifiedRestaurant[];
  similarBeforeChip: VerifiedRestaurant[];
  groundedPool: VerifiedRestaurant[];
  groundedChipsWithCounts: GroundedDishChipWithCount[];
  totalGroundedCount: number;
  unfilteredVerifiedCount: number;
  unfilteredSimilarCount: number;
  unfilteredMatchCount: number;
  unfilteredUnverifiedCount: number;
  unfilteredTotalCount: number;
  shownMatchCount: number;
  hiddenMatchCount: number;
  hiddenUnverifiedCount: number;
  activeFilterCount: number;
  hasActiveFilters: boolean;
  activeFilterLabels: string[];
  isFilterEmpty: boolean;
}

export interface ResultSummaryInput {
  verifiedCount: number;
  similarCount: number;
  unfilteredVerifiedCount: number;
  unfilteredSimilarCount: number;
  hasActiveFilters: boolean;
}

/**
 * Resets all narrowing filters back to defaults while preserving the user's sort order.
 */
export function resetNarrowingFilters(filters: FilterState): FilterState {
  return {
    ...DEFAULT_FILTERS,
    sortBy: filters.sortBy,
  };
}

/**
 * Shared predicate for common narrowing filters (openNow, price, minRating).
 * Evaluates opening hours dynamically when `nowMs` / `strictOpenNow` is supplied,
 * and allows pending-hydration restaurants to remain visible during lazy rating hydration.
 */
export function matchesCommonFilters(
  restaurant: VerifiedRestaurant,
  filters: FilterState,
  options?: CommonFilterOptions,
): boolean {
  if (filters.openNow) {
    const resolvedOpen =
      options?.nowMs !== undefined || options?.strictOpenNow
        ? resolveRestaurantOpenState(restaurant, options?.nowMs).isOpenNow
        : restaurant.isOpenNow;
    if (options?.strictOpenNow) {
      if (resolvedOpen !== true) return false;
    } else if (resolvedOpen === false) {
      return false;
    }
  }
  if (
    filters.price !== 'all' &&
    filters.price !== null &&
    restaurant.priceLevel !== filters.price
  ) {
    return false;
  }
  if (options?.attemptedKeys && options?.hydratingKeys) {
    if (
      !passesMinRatingWithPendingHydration(
        restaurant,
        filters.minRating,
        options.attemptedKeys,
        options.hydratingKeys,
      )
    ) {
      return false;
    }
  } else if (filters.minRating > 0 && (restaurant.rating ?? 0) < filters.minRating) {
    return false;
  }
  return true;
}

/**
 * Single source of truth for matching a restaurant to a grounded dish chip.
 * Used for both live chip counts and displayed list filtering so chip counts
 * always match the exact number of displayed spots when selected.
 */
export function matchesGroundedDishChip(
  restaurant: VerifiedRestaurant,
  chipId: string,
  chip: GroundedDishChip | null,
): boolean {
  if (restaurant.matchedDishes?.some((d) => d.clusterKey === chipId)) {
    return true;
  }
  return Boolean(chip?.placeIds.includes(restaurant.placeId));
}

/**
 * Normalizes an active dish chip ID so empty or whitespace-only strings are treated as inactive (`null`).
 */
export function normalizeDishChipId(
  activeDishChipId: string | null | undefined,
): string | null {
  if (typeof activeDishChipId !== 'string') return null;
  return activeDishChipId.trim().length > 0 ? activeDishChipId : null;
}

/**
 * Counts active narrowing filters (excludes `sortBy` since sorting does not hide results).
 */
export function countActiveFilters(
  filters: FilterState,
  activeDishChipId: string | null = null,
): number {
  let count = 0;
  if (filters.confirmedOnly) count += 1;
  if (filters.openNow) count += 1;
  if (filters.price !== 'all' && filters.price !== null) count += 1;
  if (filters.minRating > 0) count += 1;
  if (normalizeDishChipId(activeDishChipId) !== null) count += 1;
  return count;
}

/**
 * Human-readable labels for each currently active narrowing filter.
 */
export function getActiveFilterLabels(
  filters: FilterState,
  activeDishChipLabel?: string | null,
): string[] {
  const labels: string[] = [];
  if (activeDishChipLabel && activeDishChipLabel.trim()) {
    labels.push(`Dish: ${activeDishChipLabel.trim()}`);
  }
  if (filters.confirmedOnly) {
    labels.push('On menu only');
  }
  if (filters.openNow) {
    labels.push('Open now');
  }
  if (filters.price !== 'all' && filters.price !== null) {
    labels.push(filters.price);
  }
  if (filters.minRating > 0) {
    labels.push(`${filters.minRating.toFixed(1)}+ stars`);
  }
  return labels;
}

/**
 * Computes filtered & sorted result buckets, unfiltered baseline counts,
 * live filtered grounded chip counts, active filter metadata, and filter-empty state.
 */
export function filterRestaurantResults({
  restaurants,
  filters,
  groundedChips = [],
  activeDishChipId = null,
  searchSource = null,
  showUnverified = false,
  nowMs,
  strictOpenNow,
  attemptedKeys,
  hydratingKeys,
}: FilterRestaurantResultsInput): FilteredRestaurantResults {
  const commonOptions: CommonFilterOptions = {
    nowMs,
    strictOpenNow,
    attemptedKeys,
    hydratingKeys,
  };
  let unfilteredVerifiedCount = 0;
  let unfilteredSimilarCount = 0;
  let unfilteredUnverifiedCount = 0;

  for (const r of restaurants) {
    if (
      r.evidence.tier === 'confirmed_menu' ||
      r.evidence.tier === 'mentioned'
    ) {
      unfilteredVerifiedCount += 1;
    } else if (r.evidence.tier === 'similar_dish') {
      unfilteredSimilarCount += 1;
    } else if (r.evidence.tier === 'cuisine_only') {
      unfilteredUnverifiedCount += 1;
    }
  }

  const unfilteredMatchCount = unfilteredVerifiedCount + unfilteredSimilarCount;
  const unfilteredTotalCount = restaurants.length;

  const verifiedBeforeChip = restaurants
    .filter((r) => {
      if (filters.confirmedOnly) return r.evidence.tier === 'confirmed_menu';
      return (
        r.evidence.tier === 'confirmed_menu' ||
        r.evidence.tier === 'mentioned'
      );
    })
    .filter((r) => matchesCommonFilters(r, filters, commonOptions));

  const similarBeforeChip = restaurants
    .filter((r) => r.evidence.tier === 'similar_dish')
    .filter((r) => matchesCommonFilters(r, filters, commonOptions));

  const groundedPool = [...verifiedBeforeChip, ...similarBeforeChip];
  const totalGroundedCount = groundedPool.length;

  const groundedChipsWithCounts: GroundedDishChipWithCount[] =
    groundedChips.map((chip) => ({
      ...chip,
      filteredCount: groundedPool.filter((r) =>
        matchesGroundedDishChip(r, chip.id, chip),
      ).length,
    }));

  const normalizedDishChipId = normalizeDishChipId(activeDishChipId);
  const activeChip = normalizedDishChipId
    ? groundedChips.find((c) => c.id === normalizedDishChipId) ?? null
    : null;
  const activeDishChipLabel = normalizedDishChipId
    ? activeChip?.label?.trim() || normalizedDishChipId.trim()
    : null;

  const passesDishChip = (r: VerifiedRestaurant) => {
    if (!normalizedDishChipId) return true;
    return matchesGroundedDishChip(r, normalizedDishChipId, activeChip);
  };

  const sortFn = (a: VerifiedRestaurant, b: VerifiedRestaurant) =>
    compareRestaurants(a, b, filters.sortBy, searchSource);

  const verified = verifiedBeforeChip.filter(passesDishChip).sort(sortFn);
  const similar = similarBeforeChip.filter(passesDishChip).sort(sortFn);
  const unverified = restaurants
    .filter((r) => r.evidence.tier === 'cuisine_only')
    .filter((r) => matchesCommonFilters(r, filters, commonOptions))
    .sort((a, b) => a.distanceMiles - b.distanceMiles);

  const mapRestaurants: VerifiedRestaurant[] = [
    ...verified,
    ...similar,
    ...(showUnverified ? unverified : []),
  ];

  const shownMatchCount = verified.length + similar.length;
  const hiddenMatchCount = Math.max(0, unfilteredMatchCount - shownMatchCount);
  const hiddenUnverifiedCount = Math.max(
    0,
    unfilteredUnverifiedCount - unverified.length,
  );

  const activeFilterCount = countActiveFilters(filters, normalizedDishChipId);
  const hasActiveFilters = activeFilterCount > 0;
  const activeFilterLabels = getActiveFilterLabels(filters, activeDishChipLabel);

  const isFilterEmpty =
    verified.length === 0 &&
    similar.length === 0 &&
    hasActiveFilters &&
    (unfilteredMatchCount > 0 ||
      (unfilteredUnverifiedCount > 0 && unverified.length === 0));

  return {
    verified,
    similar,
    unverified,
    mapRestaurants,
    verifiedBeforeChip,
    similarBeforeChip,
    groundedPool,
    groundedChipsWithCounts,
    totalGroundedCount,
    unfilteredVerifiedCount,
    unfilteredSimilarCount,
    unfilteredMatchCount,
    unfilteredUnverifiedCount,
    unfilteredTotalCount,
    shownMatchCount,
    hiddenMatchCount,
    hiddenUnverifiedCount,
    activeFilterCount,
    hasActiveFilters,
    activeFilterLabels,
    isFilterEmpty,
  };
}

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

/**
 * Formats the FilterBar summary heading consistently across filtered, unfiltered,
 * similar-only, and empty states.
 */
export function formatResultSummary({
  verifiedCount,
  similarCount,
  unfilteredVerifiedCount,
  unfilteredSimilarCount,
  hasActiveFilters,
}: ResultSummaryInput): string {
  const unfilteredMatchCount = unfilteredVerifiedCount + unfilteredSimilarCount;
  const shownMatchCount = verifiedCount + similarCount;

  if (!hasActiveFilters) {
    if (verifiedCount > 0 && similarCount > 0) {
      return `${verifiedCount} ${pluralize(verifiedCount, 'verified spot', 'verified spots')} + ${similarCount} similar`;
    }
    if (verifiedCount > 0) {
      return `${verifiedCount} ${pluralize(verifiedCount, 'verified spot', 'verified spots')}`;
    }
    if (similarCount > 0) {
      return `${similarCount} ${pluralize(similarCount, 'similar spot', 'similar spots')}`;
    }
    return '0 verified spots';
  }

  if (unfilteredMatchCount === 0) {
    return '0 verified spots';
  }

  if (shownMatchCount === 0) {
    return `0 of ${unfilteredMatchCount} ${pluralize(unfilteredMatchCount, 'spot', 'spots')} shown`;
  }

  if (unfilteredVerifiedCount > 0) {
    const base = `${verifiedCount} of ${unfilteredVerifiedCount} verified ${pluralize(unfilteredVerifiedCount, 'spot', 'spots')}`;
    if (unfilteredSimilarCount > 0) {
      if (similarCount < unfilteredSimilarCount) {
        return `${base} + ${similarCount} of ${unfilteredSimilarCount} similar`;
      }
      if (similarCount > 0) {
        return `${base} + ${similarCount} similar`;
      }
    }
    return base;
  }

  return `${similarCount} of ${unfilteredSimilarCount} similar ${pluralize(unfilteredSimilarCount, 'spot', 'spots')}`;
}
