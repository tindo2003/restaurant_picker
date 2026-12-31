import type { EvidenceTier, VerifiedRestaurant } from './types.js';

export type RestaurantSortBy = 'best' | 'distance' | 'rating';
export type SearchSource = 'local_index' | 'live_pipeline' | 'mock' | null;

const EVIDENCE_TIER_RANK: Record<EvidenceTier, number> = {
  confirmed_menu: 0,
  mentioned: 1,
  similar_dish: 2,
  cuisine_only: 3,
};

/**
 * Comparator for verified/similar restaurant lists.
 * - `distance`: ascending straight-line distance.
 * - `rating`: descending Google rating, tie-broken by distance.
 * - `best`:
 *   - Always ranks by evidence tier (`confirmed_menu` -> `mentioned` -> `similar_dish` -> `cuisine_only`)
 *     and then explicit modifier matches.
 *   - For Tier 0 (`local_index`), preserves the server's semantic/RRF arrival order within
 *     the same tier instead of re-sorting by distance.
 *   - For live/mock searches, tie-breaks by ascending straight-line distance.
 */
export function compareRestaurants(
  a: VerifiedRestaurant,
  b: VerifiedRestaurant,
  sortBy: RestaurantSortBy,
  searchSource: SearchSource,
): number {
  if (sortBy === 'distance') {
    return a.distanceMiles - b.distanceMiles;
  }
  if (sortBy === 'rating') {
    return (b.rating ?? 0) - (a.rating ?? 0) || a.distanceMiles - b.distanceMiles;
  }
  const tDiff =
    EVIDENCE_TIER_RANK[a.evidence.tier] - EVIDENCE_TIER_RANK[b.evidence.tier];
  if (tDiff !== 0) return tDiff;
  if (a.evidence.modifierMatch !== b.evidence.modifierMatch) {
    return a.evidence.modifierMatch ? -1 : 1;
  }
  if (searchSource === 'local_index') {
    return 0;
  }
  return a.distanceMiles - b.distanceMiles;
}
