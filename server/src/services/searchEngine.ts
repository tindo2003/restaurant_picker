import type {
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import { config } from '../config.js';
import type { DishCacheStore } from '../db/cache.js';
import { expandDishQuery, expandMultipleDishes } from './dishExpander.js';
import { getMockRestaurantsForQuery } from './mockData.js';
import {
  discoverCandidatesFromPlaces,
  type CandidatePlace,
} from './places.js';
import { verifyCandidateWave } from './verifier.js';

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

const MIN_VERIFIED_BEFORE_WIDEN = 3;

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Streams dish-verified Bay Area restaurants via SSE with end-to-end AbortSignal
 * cancellation, multi-dish selection support, candidate-pool caching for stable loadMore,
 * and automatic radius widening up to `config.autoWidenMaxMiles` (15 mi).
 */
export async function runDishSearchStream(
  req: SearchEngineRequest,
  cache: DishCacheStore,
  emit: (event: SearchSSEEvent) => void,
  isAborted: () => boolean,
  signal?: AbortSignal,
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
  };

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
  });

  // Auto-widen only applies on initial search (offset === 0)
  const radiusSteps =
    req.offset === 0
      ? buildAutoWidenSteps(requestedRadius, config.autoWidenMaxMiles)
      : [requestedRadius];

  const seenPlaceIds = new Set<string>();
  let effectiveRadius = requestedRadius;
  let totalCandidatesAtEffectiveRadius = 0;

  const tallyAndEmit = (r: VerifiedRestaurant) => {
    if (aborted()) return;
    if (r.evidence.tier === 'confirmed_menu') stats.confirmedCount += 1;
    else if (r.evidence.tier === 'mentioned') stats.mentionedCount += 1;
    else if (r.evidence.tier === 'similar_dish') stats.similarCount += 1;
    else stats.cuisineOnlyCount += 1;
    emit({ type: 'restaurant', restaurant: r });
  };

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
