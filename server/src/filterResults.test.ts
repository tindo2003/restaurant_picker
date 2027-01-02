import { describe, expect, it } from 'vitest';
import {
  countActiveFilters,
  DEFAULT_FILTERS,
  filterRestaurantResults,
  formatResultSummary,
  getActiveFilterLabels,
  matchesCommonFilters,
  matchesGroundedDishChip,
  normalizeDishChipId,
  PRICE_TIERS,
  resetNarrowingFilters,
  type FilterState,
} from '../../client/src/utils/filterResults.js';
import type {
  EvidenceTier,
  GroundedDishChip,
  MatchedMenuDish,
  PriceLevel,
  VerifiedRestaurant,
} from '../../shared/types.js';

function makeDish(clusterKey: string, name: string, dishId = 1): MatchedMenuDish {
  return {
    dishId,
    name,
    canonicalName: name,
    nativeName: null,
    price: '$15.95',
    description: null,
    sourceUrl: null,
    clusterKey,
  };
}

function makeRestaurant(
  overrides: Partial<VerifiedRestaurant> & {
    placeId: string;
    tier?: EvidenceTier;
    modifierMatch?: boolean;
  },
): VerifiedRestaurant {
  const { tier = 'confirmed_menu', modifierMatch = false, ...rest } = overrides;
  return {
    name: `Spot ${overrides.placeId}`,
    address: '123 Story Rd, San Jose, CA',
    city: 'San Jose',
    lat: 37.3382,
    lng: -121.8863,
    distanceMiles: 1.5,
    rating: 4.4,
    ratingCount: 120,
    priceLevel: '$$' as PriceLevel,
    isOpenNow: true,
    todayHours: '11:00 AM - 9:00 PM',
    websiteUri: 'https://example.com',
    googleMapsUri: 'https://maps.google.com/?cid=1',
    cuisineLabel: 'Vietnamese',
    evidence: {
      tier,
      matchedItemName: 'Súp Cua',
      price: '$15.95',
      snippet: 'On menu',
      sourceUrl: null,
      sourceLabel: 'Local Menu Index',
      sourceType: 'official_menu',
      modifierMatch,
      verifiedAt: 1_700_000_000_000,
      fromCache: true,
    },
    ...rest,
  };
}

describe('filterResults (Issue 9)', () => {
  it('computes live filtered grounded dish chip counts that never exceed totalGroundedCount and match selection count exactly', () => {
    const restaurants: VerifiedRestaurant[] = [
      makeRestaurant({
        placeId: 'p1',
        tier: 'confirmed_menu',
        isOpenNow: true,
        priceLevel: '$$',
        rating: 4.6,
        distanceMiles: 1.0,
        matchedDishes: [
          makeDish('bun-bo-hue', 'Bún Bò Huế', 1),
          makeDish('pho-ga', 'Phở Gà', 2),
        ],
      }),
      makeRestaurant({
        placeId: 'p2',
        tier: 'confirmed_menu',
        isOpenNow: false,
        priceLevel: '$$',
        rating: 4.7,
        distanceMiles: 1.2,
        matchedDishes: [makeDish('bun-bo-hue', 'Bún Bò Huế', 3)],
      }),
      makeRestaurant({
        placeId: 'p3',
        tier: 'mentioned',
        isOpenNow: true,
        priceLevel: '$$$',
        rating: 4.2,
        distanceMiles: 1.8,
        // Matches chip via placeIds fallback (no matchedDishes array)
      }),
      makeRestaurant({
        placeId: 'p4',
        tier: 'confirmed_menu',
        isOpenNow: true,
        priceLevel: '$$$$',
        rating: 4.9,
        distanceMiles: 2.1,
        matchedDishes: [makeDish('crab-noodle', 'Crab Noodle Soup', 4)],
      }),
      makeRestaurant({
        placeId: 'p5',
        tier: 'similar_dish',
        isOpenNow: true,
        priceLevel: '$',
        rating: 4.5,
        distanceMiles: 2.4,
        matchedDishes: [makeDish('pho-ga', 'Phở Gà', 5)],
      }),
    ];

    // Static server counts reflect the unfiltered search (deliberately higher than filtered pools)
    const groundedChips: GroundedDishChip[] = [
      {
        id: 'bun-bo-hue',
        label: 'Bún Bò Huế',
        restaurantCount: 6,
        dishIds: [1, 3],
        placeIds: ['p1', 'p2', 'p3'],
      },
      {
        id: 'pho-ga',
        label: 'Phở Gà',
        restaurantCount: 4,
        dishIds: [2, 5],
        placeIds: ['p1', 'p5'],
      },
      {
        id: 'crab-noodle',
        label: 'Crab Noodle Soup',
        restaurantCount: 1,
        dishIds: [4],
        placeIds: ['p4'],
      },
    ];

    const filterScenarios: FilterState[] = [
      DEFAULT_FILTERS,
      { ...DEFAULT_FILTERS, openNow: true },
      { ...DEFAULT_FILTERS, confirmedOnly: true },
      { ...DEFAULT_FILTERS, openNow: true, confirmedOnly: true },
      { ...DEFAULT_FILTERS, price: '$$' },
      { ...DEFAULT_FILTERS, price: '$$$$' },
      { ...DEFAULT_FILTERS, minRating: 4.5 },
      { ...DEFAULT_FILTERS, openNow: true, price: '$$$', minRating: 4.5 },
    ];

    for (const filters of filterScenarios) {
      const base = filterRestaurantResults({
        restaurants,
        filters,
        groundedChips,
        activeDishChipId: null,
      });

      // All (totalGroundedCount) must ALWAYS match shownMatchCount when no chip is active
      expect(base.totalGroundedCount).toBe(base.shownMatchCount);

      for (const chip of base.groundedChipsWithCounts) {
        expect(chip.filteredCount).toBeGreaterThanOrEqual(0);
        expect(chip.filteredCount).toBeLessThanOrEqual(base.totalGroundedCount);

        // Selecting any chip must produce the EXACT displayed count advertised by chip.filteredCount
        const selected = filterRestaurantResults({
          restaurants,
          filters,
          groundedChips,
          activeDishChipId: chip.id,
        });
        expect(selected.shownMatchCount).toBe(chip.filteredCount);
      }
    }

    // Specific spot-check: DEFAULT_FILTERS includes BOTH verified (p1..p4) and similar (p5)
    const defaultResult = filterRestaurantResults({
      restaurants,
      filters: DEFAULT_FILTERS,
      groundedChips,
    });
    expect(defaultResult.totalGroundedCount).toBe(5);
    expect(defaultResult.shownMatchCount).toBe(5);
    expect(
      defaultResult.groundedChipsWithCounts.map((c) => [c.id, c.filteredCount]),
    ).toEqual([
      ['bun-bo-hue', 3],
      ['pho-ga', 2],
      ['crab-noodle', 1],
    ]);
    const phoGaSelected = filterRestaurantResults({
      restaurants,
      filters: DEFAULT_FILTERS,
      groundedChips,
      activeDishChipId: 'pho-ga',
    });
    expect(phoGaSelected.verified.map((r) => r.placeId)).toEqual(['p1']);
    expect(phoGaSelected.similar.map((r) => r.placeId)).toEqual(['p5']);
    expect(phoGaSelected.shownMatchCount).toBe(2);

    // Specific spot-check: Open now + confirmedOnly -> p1, p4 (verified) + p5 (similar_dish)
    const openConfirmed = filterRestaurantResults({
      restaurants,
      filters: { ...DEFAULT_FILTERS, openNow: true, confirmedOnly: true },
      groundedChips,
    });
    expect(openConfirmed.totalGroundedCount).toBe(3);
    expect(
      openConfirmed.groundedChipsWithCounts.map((c) => [c.id, c.filteredCount]),
    ).toEqual([
      ['bun-bo-hue', 1],
      ['pho-ga', 2],
      ['crab-noodle', 1],
    ]);

    // Specific spot-check: $$$$ price tier only matches p4
    const luxury = filterRestaurantResults({
      restaurants,
      filters: { ...DEFAULT_FILTERS, price: '$$$$' },
      groundedChips,
    });
    expect(luxury.verified.map((r) => r.placeId)).toEqual(['p4']);
    expect(
      luxury.groundedChipsWithCounts.map((c) => [c.id, c.filteredCount]),
    ).toEqual([
      ['bun-bo-hue', 0],
      ['pho-ga', 0],
      ['crab-noodle', 1],
    ]);
  });

  it('keeps chip counts in sync with similar_dish matches across confirmedOnly toggle transitions', () => {
    const restaurants: VerifiedRestaurant[] = [
      makeRestaurant({
        placeId: 'v1',
        tier: 'mentioned',
        matchedDishes: [makeDish('chip-a', 'Bún Riêu', 20)],
      }),
      makeRestaurant({
        placeId: 's1',
        tier: 'similar_dish',
        matchedDishes: [makeDish('chip-b', 'Canh Chua', 21)],
      }),
    ];

    const chips: GroundedDishChip[] = [
      {
        id: 'chip-a',
        label: 'Bún Riêu',
        restaurantCount: 1,
        dishIds: [20],
        placeIds: ['v1'],
      },
      {
        id: 'chip-b',
        label: 'Canh Chua',
        restaurantCount: 1,
        dishIds: [21],
        placeIds: ['s1'],
      },
    ];

    // Step 1: confirmedOnly=true hides v1 (mentioned), leaving only s1 (similar_dish); select chip-b
    const step1 = filterRestaurantResults({
      restaurants,
      filters: { ...DEFAULT_FILTERS, confirmedOnly: true },
      groundedChips: chips,
      activeDishChipId: 'chip-b',
    });
    expect(step1.totalGroundedCount).toBe(1);
    expect(step1.shownMatchCount).toBe(1);
    expect(step1.similar.map((r) => r.placeId)).toEqual(['s1']);
    expect(
      step1.groundedChipsWithCounts.find((c) => c.id === 'chip-b')?.filteredCount,
    ).toBe(1);

    // Step 2: Uncheck confirmedOnly while chip-b stays active — chip-b must NOT flip to 0 while rendering s1
    const step2 = filterRestaurantResults({
      restaurants,
      filters: { ...DEFAULT_FILTERS, confirmedOnly: false },
      groundedChips: chips,
      activeDishChipId: 'chip-b',
    });
    expect(step2.totalGroundedCount).toBe(2);
    expect(step2.shownMatchCount).toBe(1);
    expect(step2.isFilterEmpty).toBe(false);
    expect(step2.similar.map((r) => r.placeId)).toEqual(['s1']);
    expect(
      step2.groundedChipsWithCounts.map((c) => [c.id, c.filteredCount]),
    ).toEqual([
      ['chip-a', 1],
      ['chip-b', 1],
    ]);
  });

  it('falls back to similarBeforeChip pool for chip counts when verifiedBeforeChip is empty', () => {
    const restaurants: VerifiedRestaurant[] = [
      makeRestaurant({
        placeId: 'v1',
        tier: 'mentioned',
        isOpenNow: true,
        priceLevel: '$$',
        rating: 4.5,
      }),
      makeRestaurant({
        placeId: 's1',
        tier: 'similar_dish',
        isOpenNow: true,
        priceLevel: '$',
        rating: 4.6,
        matchedDishes: [makeDish('egg-drop', 'Egg Drop Soup', 10)],
      }),
      makeRestaurant({
        placeId: 's2',
        tier: 'similar_dish',
        isOpenNow: false,
        priceLevel: '$',
        rating: 4.4,
        matchedDishes: [makeDish('egg-drop', 'Egg Drop Soup', 11)],
      }),
      makeRestaurant({
        placeId: 's3',
        tier: 'similar_dish',
        isOpenNow: true,
        priceLevel: '$$',
        rating: 4.3,
        matchedDishes: [makeDish('hot-sour', 'Hot & Sour Soup', 12)],
      }),
    ];

    const chips: GroundedDishChip[] = [
      {
        id: 'egg-drop',
        label: 'Egg Drop Soup',
        restaurantCount: 2,
        dishIds: [10, 11],
        placeIds: ['s1', 's2'],
      },
      {
        id: 'hot-sour',
        label: 'Hot & Sour Soup',
        restaurantCount: 1,
        dishIds: [12],
        placeIds: ['s3'],
      },
    ];

    // confirmedOnly hides v1 (mentioned), openNow hides s2 -> verifiedBeforeChip is empty,
    // similarBeforeChip has [s1, s3]
    const res = filterRestaurantResults({
      restaurants,
      filters: { ...DEFAULT_FILTERS, confirmedOnly: true, openNow: true },
      groundedChips: chips,
    });

    expect(res.verifiedBeforeChip).toHaveLength(0);
    expect(res.similarBeforeChip.map((r) => r.placeId)).toEqual(['s1', 's3']);
    expect(res.totalGroundedCount).toBe(2);
    expect(
      res.groundedChipsWithCounts.map((c) => [c.id, c.filteredCount]),
    ).toEqual([
      ['egg-drop', 1],
      ['hot-sour', 1],
    ]);

    const chipSelected = filterRestaurantResults({
      restaurants,
      filters: { ...DEFAULT_FILTERS, confirmedOnly: true, openNow: true },
      groundedChips: chips,
      activeDishChipId: 'egg-drop',
    });
    expect(chipSelected.similar.map((r) => r.placeId)).toEqual(['s1']);
  });

  it('accurately detects isFilterEmpty across verified, similar, unverified-only, and truly-empty searches', () => {
    const verifiedOnly = [
      makeRestaurant({
        placeId: 'v1',
        tier: 'confirmed_menu',
        priceLevel: '$',
        rating: 4.1,
      }),
    ];

    // Filters hide all verified matches -> isFilterEmpty = true
    const hiddenVerified = filterRestaurantResults({
      restaurants: verifiedOnly,
      filters: { ...DEFAULT_FILTERS, price: '$$$' },
    });
    expect(hiddenVerified.isFilterEmpty).toBe(true);
    expect(hiddenVerified.unfilteredMatchCount).toBe(1);
    expect(hiddenVerified.hiddenMatchCount).toBe(1);
    expect(hiddenVerified.activeFilterLabels).toEqual(['$$$']);

    // Filters hide all similar matches -> isFilterEmpty = true
    const similarOnly = [
      makeRestaurant({
        placeId: 's1',
        tier: 'similar_dish',
        rating: 4.0,
      }),
    ];
    const hiddenSimilar = filterRestaurantResults({
      restaurants: similarOnly,
      filters: { ...DEFAULT_FILTERS, minRating: 4.5 },
    });
    expect(hiddenSimilar.isFilterEmpty).toBe(true);
    expect(hiddenSimilar.unfilteredSimilarCount).toBe(1);
    expect(hiddenSimilar.hiddenMatchCount).toBe(1);

    // Unverified-only search where filters hide all unverified spots -> isFilterEmpty = true
    const unverifiedOnly = [
      makeRestaurant({
        placeId: 'u1',
        tier: 'cuisine_only',
        priceLevel: '$',
      }),
      makeRestaurant({
        placeId: 'u2',
        tier: 'cuisine_only',
        priceLevel: '$$',
      }),
    ];
    const hiddenAllUnverified = filterRestaurantResults({
      restaurants: unverifiedOnly,
      filters: { ...DEFAULT_FILTERS, price: '$$$$' },
    });
    expect(hiddenAllUnverified.isFilterEmpty).toBe(true);
    expect(hiddenAllUnverified.unfilteredMatchCount).toBe(0);
    expect(hiddenAllUnverified.hiddenUnverifiedCount).toBe(2);

    // Unverified-only search where 1 unverified spot remains visible -> not a total filter dead-end
    const partialUnverified = filterRestaurantResults({
      restaurants: unverifiedOnly,
      filters: { ...DEFAULT_FILTERS, price: '$' },
    });
    expect(partialUnverified.isFilterEmpty).toBe(false);
    expect(partialUnverified.unverified).toHaveLength(1);
    expect(partialUnverified.hiddenUnverifiedCount).toBe(1);

    // Truly empty search (0 restaurants) -> isFilterEmpty MUST be false even if filters are active
    const trulyEmptyWithFilters = filterRestaurantResults({
      restaurants: [],
      filters: { ...DEFAULT_FILTERS, openNow: true, price: '$$' },
    });
    expect(trulyEmptyWithFilters.isFilterEmpty).toBe(false);
    expect(trulyEmptyWithFilters.unfilteredTotalCount).toBe(0);

    // Non-empty remaining matches -> isFilterEmpty = false
    const matchesRemain = filterRestaurantResults({
      restaurants: verifiedOnly,
      filters: { ...DEFAULT_FILTERS, price: '$' },
    });
    expect(matchesRemain.isFilterEmpty).toBe(false);
    expect(matchesRemain.shownMatchCount).toBe(1);
  });

  it('counts and labels all 5 narrowing filter dimensions while excluding sortBy', () => {
    // Changing sortBy alone must NOT count as an active narrowing filter
    const sortOnly: FilterState = { ...DEFAULT_FILTERS, sortBy: 'rating' };
    expect(countActiveFilters(sortOnly, null)).toBe(0);
    expect(getActiveFilterLabels(sortOnly, null)).toEqual([]);

    const allFive: FilterState = {
      openNow: true,
      confirmedOnly: true,
      price: '$$$$',
      minRating: 4.5,
      sortBy: 'distance',
    };
    expect(countActiveFilters(allFive, 'sup-cua')).toBe(5);
    expect(getActiveFilterLabels(allFive, 'Súp Cua')).toEqual([
      'Dish: Súp Cua',
      'On menu only',
      'Open now',
      '$$$$',
      '4.5+ stars',
    ]);

    // 4.0 rating formats cleanly with .0
    expect(
      getActiveFilterLabels({ ...DEFAULT_FILTERS, minRating: 4 }, null),
    ).toEqual(['4.0+ stars']);

    // Active chip without matching chip object falls back to chipId label
    const fallbackLabelResult = filterRestaurantResults({
      restaurants: [makeRestaurant({ placeId: 'p1' })],
      filters: DEFAULT_FILTERS,
      groundedChips: [],
      activeDishChipId: 'custom-chip',
    });
    expect(fallbackLabelResult.activeFilterCount).toBe(1);
    expect(fallbackLabelResult.activeFilterLabels).toEqual(['Dish: custom-chip']);
  });

  it('normalizes empty/whitespace activeDishChipId and blank chip.label so activeFilterCount always equals activeFilterLabels.length', () => {
    expect(normalizeDishChipId(null)).toBeNull();
    expect(normalizeDishChipId(undefined)).toBeNull();
    expect(normalizeDishChipId('')).toBeNull();
    expect(normalizeDishChipId('   ')).toBeNull();
    expect(normalizeDishChipId('pho-ga')).toBe('pho-ga');

    const restaurants = [makeRestaurant({ placeId: 'p1' })];

    // Empty and whitespace-only chip IDs must be treated as inactive (not filtering and not counted)
    for (const blankId of ['', '   ', '\t\n']) {
      expect(countActiveFilters(DEFAULT_FILTERS, blankId)).toBe(0);
      const res = filterRestaurantResults({
        restaurants,
        filters: DEFAULT_FILTERS,
        activeDishChipId: blankId,
      });
      expect(res.activeFilterCount).toBe(0);
      expect(res.hasActiveFilters).toBe(false);
      expect(res.activeFilterLabels).toEqual([]);
      expect(res.activeFilterCount).toBe(res.activeFilterLabels.length);
      expect(res.shownMatchCount).toBe(1);
      expect(res.isFilterEmpty).toBe(false);
    }

    // Blank/whitespace chip.label must fall back to trimmed chip.id so activeFilterLabels is never empty
    const blankLabelChip: GroundedDishChip = {
      id: 'chip-blank',
      label: '   ',
      restaurantCount: 1,
      dishIds: [1],
      placeIds: [],
    };
    const blankLabelRes = filterRestaurantResults({
      restaurants,
      filters: { ...DEFAULT_FILTERS, price: '$$$' },
      groundedChips: [blankLabelChip],
      activeDishChipId: 'chip-blank',
    });
    expect(blankLabelRes.activeFilterCount).toBe(2);
    expect(blankLabelRes.activeFilterLabels).toEqual(['Dish: chip-blank', '$$$']);
    expect(blankLabelRes.activeFilterCount).toBe(
      blankLabelRes.activeFilterLabels.length,
    );
    expect(blankLabelRes.isFilterEmpty).toBe(true);
  });

  it('resets narrowing filters while preserving sortBy and recovers cleanly from filter-empty dead end', () => {
    const narrowed: FilterState = {
      openNow: true,
      confirmedOnly: true,
      price: '$$$$',
      minRating: 4.5,
      sortBy: 'distance',
    };

    const reset = resetNarrowingFilters(narrowed);
    expect(reset).toEqual({
      openNow: false,
      confirmedOnly: false,
      price: 'all',
      minRating: 0,
      sortBy: 'distance',
    });

    const restaurants = [
      makeRestaurant({ placeId: 'p1', priceLevel: '$', rating: 4.2, distanceMiles: 3.0 }),
      makeRestaurant({ placeId: 'p2', priceLevel: '$$', rating: 4.3, distanceMiles: 1.0 }),
    ];

    const empty = filterRestaurantResults({
      restaurants,
      filters: narrowed,
      activeDishChipId: 'non-existent',
    });
    expect(empty.isFilterEmpty).toBe(true);
    expect(empty.shownMatchCount).toBe(0);

    const recovered = filterRestaurantResults({
      restaurants,
      filters: reset,
      activeDishChipId: null,
    });
    expect(recovered.isFilterEmpty).toBe(false);
    expect(recovered.hasActiveFilters).toBe(false);
    expect(recovered.shownMatchCount).toBe(2);
    // sortBy: 'distance' preserved!
    expect(recovered.verified.map((r) => r.placeId)).toEqual(['p2', 'p1']);
  });

  it('supports $$$$ price tier in PRICE_TIERS and common filtering', () => {
    expect(PRICE_TIERS).toEqual(['$', '$$', '$$$', '$$$$']);

    const fineDining = makeRestaurant({ placeId: 'fine', priceLevel: '$$$$' });
    const casual = makeRestaurant({ placeId: 'casual', priceLevel: '$$' });
    const unknownPrice = makeRestaurant({ placeId: 'unknown', priceLevel: null });

    const filters: FilterState = { ...DEFAULT_FILTERS, price: '$$$$' };
    expect(matchesCommonFilters(fineDining, filters)).toBe(true);
    expect(matchesCommonFilters(casual, filters)).toBe(false);
    expect(matchesCommonFilters(unknownPrice, filters)).toBe(false);
  });

  it('preserves unknown isOpenNow === null behavior under Open now filter while excluding closed places', () => {
    const openSpot = makeRestaurant({ placeId: 'open', isOpenNow: true });
    const closedSpot = makeRestaurant({ placeId: 'closed', isOpenNow: false });
    const unknownSpot = makeRestaurant({ placeId: 'unknown', isOpenNow: null });

    const openNowFilters: FilterState = { ...DEFAULT_FILTERS, openNow: true };
    expect(matchesCommonFilters(openSpot, openNowFilters)).toBe(true);
    expect(matchesCommonFilters(closedSpot, openNowFilters)).toBe(false);
    expect(matchesCommonFilters(unknownSpot, openNowFilters)).toBe(true);
  });

  it('matches grounded dish chips by either matchedDishes.clusterKey or chip.placeIds', () => {
    const chip: GroundedDishChip = {
      id: 'sup-cua',
      label: 'Súp Cua',
      restaurantCount: 2,
      dishIds: [1],
      placeIds: ['by-place-id'],
    };
    const byCluster = makeRestaurant({
      placeId: 'by-cluster',
      matchedDishes: [makeDish('sup-cua', 'Súp Cua', 1)],
    });
    const byPlaceId = makeRestaurant({
      placeId: 'by-place-id',
      matchedDishes: [],
    });
    const unrelated = makeRestaurant({
      placeId: 'other',
      matchedDishes: [makeDish('pho-bo', 'Phở Bò', 2)],
    });

    expect(matchesGroundedDishChip(byCluster, chip.id, chip)).toBe(true);
    expect(matchesGroundedDishChip(byPlaceId, chip.id, chip)).toBe(true);
    expect(matchesGroundedDishChip(unrelated, chip.id, chip)).toBe(false);
  });

  it('includes unverified spots in mapRestaurants only when showUnverified is true', () => {
    const restaurants = [
      makeRestaurant({ placeId: 'v1', tier: 'confirmed_menu' }),
      makeRestaurant({ placeId: 's1', tier: 'similar_dish' }),
      makeRestaurant({ placeId: 'u1', tier: 'cuisine_only' }),
    ];

    const hidden = filterRestaurantResults({
      restaurants,
      filters: DEFAULT_FILTERS,
      showUnverified: false,
    });
    expect(hidden.mapRestaurants.map((r) => r.placeId)).toEqual(['v1', 's1']);

    const shown = filterRestaurantResults({
      restaurants,
      filters: DEFAULT_FILTERS,
      showUnverified: true,
    });
    expect(shown.mapRestaurants.map((r) => r.placeId)).toEqual(['v1', 's1', 'u1']);
  });

  it('formats FilterBar summary text accurately across all combinations of verified, similar, filtered, and empty states', () => {
    // Unfiltered states
    expect(
      formatResultSummary({
        verifiedCount: 5,
        similarCount: 0,
        unfilteredVerifiedCount: 5,
        unfilteredSimilarCount: 0,
        hasActiveFilters: false,
      }),
    ).toBe('5 verified spots');

    expect(
      formatResultSummary({
        verifiedCount: 1,
        similarCount: 0,
        unfilteredVerifiedCount: 1,
        unfilteredSimilarCount: 0,
        hasActiveFilters: false,
      }),
    ).toBe('1 verified spot');

    expect(
      formatResultSummary({
        verifiedCount: 4,
        similarCount: 2,
        unfilteredVerifiedCount: 4,
        unfilteredSimilarCount: 2,
        hasActiveFilters: false,
      }),
    ).toBe('4 verified spots + 2 similar');

    // Similar-only unfiltered must NOT say "0 verified spots"
    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 3,
        unfilteredVerifiedCount: 0,
        unfilteredSimilarCount: 3,
        hasActiveFilters: false,
      }),
    ).toBe('3 similar spots');

    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 1,
        unfilteredVerifiedCount: 0,
        unfilteredSimilarCount: 1,
        hasActiveFilters: false,
      }),
    ).toBe('1 similar spot');

    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 0,
        unfilteredVerifiedCount: 0,
        unfilteredSimilarCount: 0,
        hasActiveFilters: false,
      }),
    ).toBe('0 verified spots');

    // Filtered states
    expect(
      formatResultSummary({
        verifiedCount: 2,
        similarCount: 0,
        unfilteredVerifiedCount: 6,
        unfilteredSimilarCount: 0,
        hasActiveFilters: true,
      }),
    ).toBe('2 of 6 verified spots');

    expect(
      formatResultSummary({
        verifiedCount: 1,
        similarCount: 2,
        unfilteredVerifiedCount: 5,
        unfilteredSimilarCount: 3,
        hasActiveFilters: true,
      }),
    ).toBe('1 of 5 verified spots + 2 of 3 similar');

    // Surfaces filtered-out similar spots even when all verified spots pass
    expect(
      formatResultSummary({
        verifiedCount: 2,
        similarCount: 0,
        unfilteredVerifiedCount: 2,
        unfilteredSimilarCount: 3,
        hasActiveFilters: true,
      }),
    ).toBe('2 of 2 verified spots + 0 of 3 similar');

    expect(
      formatResultSummary({
        verifiedCount: 2,
        similarCount: 1,
        unfilteredVerifiedCount: 2,
        unfilteredSimilarCount: 3,
        hasActiveFilters: true,
      }),
    ).toBe('2 of 2 verified spots + 1 of 3 similar');

    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 2,
        unfilteredVerifiedCount: 5,
        unfilteredSimilarCount: 2,
        hasActiveFilters: true,
      }),
    ).toBe('0 of 5 verified spots + 2 similar');

    expect(
      formatResultSummary({
        verifiedCount: 1,
        similarCount: 1,
        unfilteredVerifiedCount: 1,
        unfilteredSimilarCount: 1,
        hasActiveFilters: true,
      }),
    ).toBe('1 of 1 verified spot + 1 similar');

    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 0,
        unfilteredVerifiedCount: 5,
        unfilteredSimilarCount: 2,
        hasActiveFilters: true,
      }),
    ).toBe('0 of 7 spots shown');

    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 0,
        unfilteredVerifiedCount: 1,
        unfilteredSimilarCount: 0,
        hasActiveFilters: true,
      }),
    ).toBe('0 of 1 spot shown');

    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 2,
        unfilteredVerifiedCount: 0,
        unfilteredSimilarCount: 4,
        hasActiveFilters: true,
      }),
    ).toBe('2 of 4 similar spots');

    expect(
      formatResultSummary({
        verifiedCount: 0,
        similarCount: 0,
        unfilteredVerifiedCount: 0,
        unfilteredSimilarCount: 0,
        hasActiveFilters: true,
      }),
    ).toBe('0 verified spots');
  });
});
