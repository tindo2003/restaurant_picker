import type {
  DishExpansion,
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import { config } from '../config.js';
import type { DishCacheStore } from '../db/cache.js';
import { expandDishQuery, expandMultipleDishes } from './dishExpander.js';
import {
  getLocalMenuIndex,
  type LocalMenuIndex,
  type LocalSearchResult,
} from './localMenuIndex.js';
import { getMockRestaurantsForQuery } from './mockData.js';
import {
  discoverCandidatesFromPlaces,
  type CandidatePlace,
} from './places.js';
import {
  hydrateLocalRestaurants,
  remapGroundedChipPlaceIds,
  type HydrateLocalOptions,
} from './placesHydrator.js';
import { verifyCandidateWave } from './verifier.js';

/**
 * Generates progressive radius steps starting from `requestedMiles` up to `maxAutoWidenMiles` (default 15 mi).
 * If requestedMiles is already >= maxAutoWidenMiles, returns only [requestedMiles].
 */
export function buildAutoWidenSteps(
  requestedMiles: number,
  maxAutoWidenMiles = 15,
): number[] {
  const clampedStart = Math.max(1, Math.min(25, Math.round(requestedMiles)));
  if (clampedStart >= maxAutoWidenMiles) {
    return [clampedStart];
  }

  const ladder = [5, 10, maxAutoWidenMiles];
  const steps = [clampedStart];
  for (const step of ladder) {
    if (step > steps[steps.length - 1] && step <= maxAutoWidenMiles) {
      steps.push(step);
    }
  }
  if (steps[steps.length - 1] < maxAutoWidenMiles) {
    steps.push(maxAutoWidenMiles);
  }
  return steps;
}

export interface SearchEngineRequest {
  query: string;
  dishes?: string[];
  literal?: boolean;
  lat: number;
  lng: number;
  radiusMiles: number;
  refresh: boolean;
  offset: number;
  forceMock?: boolean;
}

export interface SearchEngineDependencies {
  localIndex?: LocalMenuIndex | null;
  hydrateOptions?: Partial<HydrateLocalOptions>;
}

const MIN_VERIFIED_BEFORE_WIDEN = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function detectOpenLateRequested(rawQuery: string): boolean {
  return /\b(open late|late night|after midnight)\b/i.test(rawQuery);
}

/**
 * Streams dish-verified Bay Area restaurants via SSE with:
 * - Track 3 Option 4 Tier 0: read-only local SQLite hybrid index (FTS5 + Cohere int8 cosine RRF)
 *   for indexed counties (Santa Clara County), emitting grounded Choice C3 dish filter chips and
 *   hydrating live ratings/hours only for winning restaurants.
 * - Seamless fallback to the 4-stage live pipeline outside indexed counties or when local matches < 3.
 * - End-to-end AbortSignal cancellation, multi-dish selection, and 15-mile auto-widening.
 */
export async function runDishSearchStream(
  req: SearchEngineRequest,
  cache: DishCacheStore,
  emit: (event: SearchSSEEvent) => void,
  isAborted: () => boolean,
  signal?: AbortSignal,
  deps: SearchEngineDependencies = {},
): Promise<void> {
  const aborted = () => isAborted() || Boolean(signal?.aborted);
  const requestedRadius = Math.max(1, Math.min(25, Math.round(req.radiusMiles)));
  const waveSize = config.maxCandidatesPerWave;
  const mockMode = req.forceMock ?? config.useMockData;

  const stats: SearchStats = {
    totalCandidatesInRadius: 0,
    checkedCount: 0,
    remainingUnchecked: 0,
    confirmedCount: 0,
    mentionedCount: 0,
    similarCount: 0,
    cuisineOnlyCount: 0,
    cacheHits: 0,
    mockMode,
    placesApiCalls: 0,
    bedrockCalls: 0,
    geminiGroundingCalls: 0,
    searchSource: mockMode ? 'mock' : 'live_pipeline',
  };

  const tallyAndEmit = (r: VerifiedRestaurant) => {
    if (aborted()) return;
    if (r.evidence.tier === 'confirmed_menu') stats.confirmedCount += 1;
    else if (r.evidence.tier === 'mentioned') stats.mentionedCount += 1;
    else if (r.evidence.tier === 'similar_dish') stats.similarCount += 1;
    else stats.cuisineOnlyCount += 1;
    emit({ type: 'restaurant', restaurant: r });
  };

  // =========================================================================
  // Tier 0 (Option 4 Grounded Hybrid): Local SQLite menu index inside coverage
  // =========================================================================
  const localIndex = mockMode
    ? null
    : deps.localIndex !== undefined
      ? deps.localIndex
      : getLocalMenuIndex();
  const canUseTier0 =
    !mockMode &&
    req.offset === 0 &&
    Boolean(localIndex?.isInIndexedCoverage(req.lat, req.lng, requestedRadius));

  if (canUseTier0 && localIndex) {
    const localSteps = buildAutoWidenSteps(
      requestedRadius,
      config.autoWidenMaxMiles,
    );
    const minMatches = config.localIndexMinMatches;
    const openLateRequested = detectOpenLateRequested(req.query);

    let bestLocal: LocalSearchResult | null = null;
    let bestRadius = requestedRadius;
    let totalLocalMs = 0;

    for (const stepRadius of localSteps) {
      if (aborted()) return;
      const res = await localIndex.searchLocalIndex({
        query: req.query,
        dishes: req.dishes,
        lat: req.lat,
        lng: req.lng,
        radiusMiles: stepRadius,
        cache,
        refresh: req.refresh,
        signal,
        maxRestaurants: config.localIndexMaxHydrate,
      });
      totalLocalMs += res.elapsedMs;
      if (res.usedBedrock) stats.bedrockCalls += 1;
      if (res.hydeCacheHit) stats.cacheHits += 1;

      if (!bestLocal || res.restaurants.length > bestLocal.restaurants.length) {
        bestLocal = res;
        bestRadius = stepRadius;
      }
      if (res.restaurants.length >= minMatches) {
        break;
      }
    }

    if (aborted()) return;

    if (bestLocal && bestLocal.restaurants.length >= minMatches) {
      stats.searchSource = 'local_index';
      stats.localIndexMs = Math.round(totalLocalMs * 100) / 100;

      const chipLabels = bestLocal.chips.map((c) => c.label);
      const expansion: DishExpansion = {
        rawQuery: req.query,
        queryType:
          req.dishes && req.dishes.length > 0
            ? 'dish'
            : bestLocal.isVibeQuery
              ? 'vibe'
              : 'dish',
        canonicalName:
          req.dishes && req.dishes.length > 0
            ? req.dishes.join(' · ')
            : bestLocal.canonicalTitle || req.query.trim(),
        variants:
          chipLabels.length > 0
            ? chipLabels
            : bestLocal.restaurants
                .slice(0, 5)
                .map((r) => r.matchedDishes[0]?.canonicalName ?? req.query),
        suggestedDishes: chipLabels,
        selectedDishes: req.dishes,
        modifiers: openLateRequested ? ['open late'] : [],
        inferredCuisine: 'South Bay Menu Index',
        relatedCousins: [],
        openLateRequested,
        searchQueries: [req.query],
      };

      emit({
        type: 'expansion',
        expansion,
        mockMode: false,
        searchSource: 'local_index',
      });

      if (bestRadius > requestedRadius) {
        emit({
          type: 'widened',
          fromMiles: requestedRadius,
          toMiles: bestRadius,
          reason: `Fewer than ${minMatches} local menu matches within ${requestedRadius} mi — widened straight-line radius to ${bestRadius} mi.`,
        });
      }

      emit({
        type: 'status',
        message: `Matched ${bestLocal.restaurants.length} grounded South Bay menus (${stats.localIndexMs} ms) — hydrating live hours & ratings…`,
        checked: 0,
        total: bestLocal.restaurants.length,
        currentRadiusMiles: bestRadius,
      });

      const hydrated = await hydrateLocalRestaurants(
        bestLocal.restaurants,
        cache,
        {
          refresh: req.refresh,
          openLateRequested,
          modifiers: expansion.modifiers,
          signal,
          ...deps.hydrateOptions,
        },
      );
      if (aborted()) return;

      stats.placesApiCalls += hydrated.placesApiCalls;
      stats.cacheHits += hydrated.cacheHits;
      stats.totalCandidatesInRadius = hydrated.restaurants.length;
      stats.checkedCount = hydrated.restaurants.length;
      stats.remainingUnchecked = 0;

      // Remap C3 chip placeIds to hydrated Google Place IDs (dropping any CLOSED_PERMANENTLY filtered spots)
      const remappedChips = remapGroundedChipPlaceIds(
        bestLocal.chips,
        hydrated.placeIdRemap,
        hydrated.excludedLocalPlaceIds,
      );
      if (remappedChips.length > 0) {
        emit({
          type: 'chips',
          chips: remappedChips,
          totalRestaurants: hydrated.restaurants.length,
        });
      }

      for (const restaurant of hydrated.restaurants) {
        if (aborted()) return;
        tallyAndEmit(restaurant);
      }

      emit({
        type: 'done',
        effectiveRadiusMiles: bestRadius,
        requestedRadiusMiles: requestedRadius,
        widened: bestRadius > requestedRadius,
        stats,
        nextOffset: hydrated.restaurants.length,
        hasMore: false,
      });
      return;
    }
    // Fewer than `minMatches` local hits -> fall through seamlessly to existing 4-stage live pipeline
  }

  // =========================================================================
  // Existing 4-Stage Live Pipeline (and Mock Mode)
  // =========================================================================

  // Stage 1: Dish / Multi-Dish Query Expansion (honors refresh=true cache bypass)
  const expandResult =
    req.dishes && req.dishes.length > 0
      ? await expandMultipleDishes(req.query, req.dishes, cache, {
          skipLlm: mockMode,
          skipCache: req.refresh,
          signal,
        })
      : await expandDishQuery(req.query, cache, {
          skipLlm: mockMode,
          skipCache: req.refresh,
          forceLiteral: req.literal,
          signal,
        });

  const { expansion, usedBedrock } = expandResult;
  if (usedBedrock) stats.bedrockCalls += 1;

  if (aborted()) return;

  emit({
    type: 'expansion',
    expansion,
    mockMode,
    searchSource: mockMode ? 'mock' : 'live_pipeline',
  });

  // Auto-widen only applies on initial search (offset === 0)
  const radiusSteps =
    req.offset === 0
      ? buildAutoWidenSteps(requestedRadius, config.autoWidenMaxMiles)
      : [requestedRadius];

  const seenPlaceIds = new Set<string>();
  let effectiveRadius = requestedRadius;
  let totalCandidatesAtEffectiveRadius = 0;

  for (let stepIdx = 0; stepIdx < radiusSteps.length; stepIdx++) {
    if (aborted()) return;

    const currentRadius = radiusSteps[stepIdx];
    if (stepIdx > 0) {
      emit({
        type: 'widened',
        fromMiles: effectiveRadius,
        toMiles: currentRadius,
        reason: `Fewer than ${MIN_VERIFIED_BEFORE_WIDEN} verified matches within ${effectiveRadius} mi — widening straight-line radius to ${currentRadius} mi (auto-widen cap: ${config.autoWidenMaxMiles} mi).`,
      });
    }
    effectiveRadius = currentRadius;

    emit({
      type: 'status',
      message:
        expansion.queryType === 'dish'
          ? `Finding nearby ${expansion.inferredCuisine} & "${expansion.canonicalName}" spots within ${currentRadius} mi…`
          : `Finding ${expansion.canonicalName} restaurants within ${currentRadius} mi…`,
      checked: stats.checkedCount,
      total: Math.max(stats.checkedCount, waveSize),
      currentRadiusMiles: currentRadius,
    });

    if (mockMode) {
      const mockAll = getMockRestaurantsForQuery({
        expansion,
        lat: req.lat,
        lng: req.lng,
        radiusMiles: currentRadius,
      });
      totalCandidatesAtEffectiveRadius = mockAll.length;

      const slice =
        req.offset > 0
          ? mockAll.slice(req.offset, req.offset + waveSize)
          : mockAll
              .filter((r) => !seenPlaceIds.has(r.placeId))
              .slice(0, waveSize);

      const stepTotal = req.offset > 0 ? slice.length : Math.min(totalCandidatesAtEffectiveRadius, waveSize);

      for (const item of slice) {
        if (aborted()) return;
        seenPlaceIds.add(item.placeId);
        await sleep(85);
        stats.checkedCount += 1;
        tallyAndEmit(item);
        emit({
          type: 'status',
          message: `Checked ${item.name} (${item.distanceMiles} mi)`,
          checked: stats.checkedCount,
          total: Math.max(stepTotal, stats.checkedCount),
          currentRadiusMiles: currentRadius,
        });
      }
    } else {
      const discovered = await discoverCandidatesFromPlaces({
        expansion,
        lat: req.lat,
        lng: req.lng,
        radiusMiles: currentRadius,
        cache,
        // On loadMore (offset > 0), reuse the 15-min candidate pool for deterministic pagination
        refresh: req.refresh && req.offset === 0,
        signal,
      });
      if (aborted()) return;

      stats.placesApiCalls += discovered.placesApiCalls;
      totalCandidatesAtEffectiveRadius = discovered.candidates.length;

      const remainingBudget = Math.max(
        0,
        waveSize - (req.offset === 0 ? stats.checkedCount : 0),
      );
      const batch: CandidatePlace[] =
        req.offset > 0
          ? discovered.candidates.slice(req.offset, req.offset + waveSize)
          : discovered.candidates
              .filter((c) => !seenPlaceIds.has(c.placeId))
              .slice(0, Math.max(remainingBudget, 8));

      for (const c of batch) seenPlaceIds.add(c.placeId);

      const counters = {
        cacheHits: stats.cacheHits,
        bedrockCalls: stats.bedrockCalls,
        geminiGroundingCalls: stats.geminiGroundingCalls,
      };

      // Accurate progress total for both initial wave and loadMore (offset > 0)
      const targetTotal =
        req.offset > 0
          ? batch.length
          : Math.min(totalCandidatesAtEffectiveRadius, seenPlaceIds.size);

      await verifyCandidateWave({
        candidates: batch,
        expansion,
        cache,
        refresh: req.refresh,
        counters,
        signal,
        onResult: (restaurant) => {
          if (!aborted()) tallyAndEmit(restaurant);
        },
        onProgress: (delta, message) => {
          stats.checkedCount += delta;
          if (!aborted()) {
            emit({
              type: 'status',
              message,
              checked: stats.checkedCount,
              total: Math.max(targetTotal, stats.checkedCount),
              currentRadiusMiles: currentRadius,
            });
          }
        },
      });

      stats.cacheHits = counters.cacheHits;
      stats.bedrockCalls = counters.bedrockCalls;
      stats.geminiGroundingCalls = counters.geminiGroundingCalls;
    }

    if (aborted()) return;

    const verifiedCount = stats.confirmedCount + stats.mentionedCount;
    if (
      verifiedCount >= MIN_VERIFIED_BEFORE_WIDEN ||
      expansion.queryType === 'cuisine'
    ) {
      break;
    }
  }

  if (aborted()) return;

  stats.totalCandidatesInRadius = totalCandidatesAtEffectiveRadius;
  const totalProcessed = req.offset + seenPlaceIds.size;
  stats.remainingUnchecked = Math.max(
    0,
    totalCandidatesAtEffectiveRadius - totalProcessed,
  );

  emit({
    type: 'done',
    effectiveRadiusMiles: effectiveRadius,
    requestedRadiusMiles: requestedRadius,
    widened: effectiveRadius > requestedRadius,
    stats,
    nextOffset: totalProcessed,
    hasMore: stats.remainingUnchecked > 0,
  });
}
