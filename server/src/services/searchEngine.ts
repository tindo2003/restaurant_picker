import type {
  DishExpansion,
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import { config } from '../config.js';
import type { DishCacheStore } from '../db/cache.js';
import {
  buildNonFoodExpansion,
  expandDishQuery,
  expandMultipleDishes,
  extractModifiersFromQuery,
  isBroadCuisineQuery,
  isDeterministicNonFoodQuery,
} from './dishExpander.js';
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
import {
  getTelemetryContext,
  markFirstResult,
  recordSpan,
} from '../telemetry/context.js';

/**
 * Generates progressive radius steps starting from `requestedMiles` up to `maxAutoWidenMiles` (default 15 mi).
 * If requestedMiles is already >= maxAutoWidenMiles, returns only [requestedMiles].
 */
export function buildAutoWidenSteps(
  requestedMiles: number,
  maxAutoWidenMiles = 15,
): number[] {
  const safeRequested =
    Number.isFinite(requestedMiles) && requestedMiles > 0 ? requestedMiles : 5;
  const safeMaxWiden =
    Number.isFinite(maxAutoWidenMiles) && maxAutoWidenMiles > 0
      ? maxAutoWidenMiles
      : 15;
  const clampedStart = Math.max(1, Math.min(25, Math.round(safeRequested)));
  if (clampedStart >= safeMaxWiden) {
    return [clampedStart];
  }

  const ladder = [5, 10, safeMaxWiden];
  const steps = [clampedStart];
  for (const step of ladder) {
    if (step > steps[steps.length - 1] && step <= safeMaxWiden) {
      steps.push(step);
    }
  }
  if (steps[steps.length - 1] < safeMaxWiden) {
    steps.push(safeMaxWiden);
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
  discoverCandidatesFn?: typeof discoverCandidatesFromPlaces;
  verifyCandidateWaveFn?: typeof verifyCandidateWave;
  expandDishFn?: typeof expandDishQuery;
  expandMultipleDishesFn?: typeof expandMultipleDishes;
}

const MIN_VERIFIED_BEFORE_WIDEN = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Streams dish-verified Bay Area restaurants via SSE with:
 * - Track 3 Option 4 Tier 0: read-only local SQLite hybrid index (FTS5 + Cohere int8 cosine RRF
 *   + cached Stage B listwise LLM classifier) for indexed counties (Santa Clara County), emitting
 *   grounded Choice C3 dish filter chips and hydrating live ratings/hours only for winning restaurants.
 * - Broad cuisines bypass Tier 0 directly into the live pipeline.
 * - Keep-and-Backfill handoff when Tier 0 finds 1-2 `confirmed_menu` hits at 15 mi: streams
 *   hydrated Tier 0 hits immediately, seeds `seenPlaceIds`, and backfills from the live pipeline
 *   without duplicating resolved Google Place IDs.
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
  const safeInputRadius =
    Number.isFinite(req.radiusMiles) && req.radiusMiles > 0
      ? req.radiusMiles
      : 5;
  const requestedRadius = Math.max(1, Math.min(25, Math.round(safeInputRadius)));
  const waveSize = config.maxCandidatesPerWave;
  const mockMode = req.forceMock ?? config.useMockData;

  const discoverFn = deps.discoverCandidatesFn ?? discoverCandidatesFromPlaces;
  const verifyWaveFn = deps.verifyCandidateWaveFn ?? verifyCandidateWave;
  const expandOneFn = deps.expandDishFn ?? expandDishQuery;
  const expandManyFn = deps.expandMultipleDishesFn ?? expandMultipleDishes;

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
    markFirstResult();
    if (r.evidence.tier === 'confirmed_menu') stats.confirmedCount += 1;
    else if (r.evidence.tier === 'mentioned') stats.mentionedCount += 1;
    else if (r.evidence.tier === 'similar_dish') stats.similarCount += 1;
    else stats.cuisineOnlyCount += 1;
    emit({ type: 'restaurant', restaurant: r });
  };

  const seenPlaceIds = new Set<string>();
  let keptTier0Radius = requestedRadius;

  // =========================================================================
  // Tier 0 (Option 4 Grounded Hybrid): Local SQLite menu index inside coverage
  // =========================================================================
  const localIndex = mockMode
    ? null
    : deps.localIndex !== undefined
      ? deps.localIndex
      : getLocalMenuIndex();

  const hasSelectedDishes = Boolean(req.dishes && req.dishes.length > 0);
  const isBroadCuisine =
    !req.literal && !hasSelectedDishes && isBroadCuisineQuery(req.query);

  const inIndexedCoverage = Boolean(
    localIndex?.isInIndexedCoverage(req.lat, req.lng, requestedRadius),
  );
  const telemetryCtx = getTelemetryContext();
  if (telemetryCtx) {
    telemetryCtx.inIndexedCoverage = inIndexedCoverage;
  }

  // Pre-flight deterministic non-food / gibberish guard: exits immediately at zero cost
  // before Tier 0 index scans, HyDE/Cohere calls, radius widening, or live Places/grounding.
  if (
    !req.literal &&
    !hasSelectedDishes &&
    isDeterministicNonFoodQuery(req.query)
  ) {
    const searchSource = mockMode
      ? 'mock'
      : inIndexedCoverage
        ? 'local_index'
        : 'live_pipeline';
    stats.searchSource = searchSource;
    emit({
      type: 'expansion',
      expansion: buildNonFoodExpansion(req.query),
      mockMode,
      searchSource,
    });
    emit({
      type: 'done',
      effectiveRadiusMiles: requestedRadius,
      requestedRadiusMiles: requestedRadius,
      widened: false,
      stats,
      nextOffset: 0,
      hasMore: false,
    });
    return;
  }

  const canUseTier0 =
    !mockMode &&
    !isBroadCuisine &&
    req.offset === 0 &&
    inIndexedCoverage;

  if (canUseTier0 && localIndex) {
    const localSteps = buildAutoWidenSteps(
      requestedRadius,
      config.autoWidenMaxMiles,
    );
    const minMatches = config.localIndexMinMatches;
    const extracted = extractModifiersFromQuery(req.query);
    const openLateRequested = extracted.openLateRequested;
    const tier0Modifiers = hasSelectedDishes
      ? Array.from(
          new Set([
            ...extracted.modifiers,
            ...req.dishes!.flatMap((d) => extractModifiersFromQuery(d).modifiers),
          ]),
        )
      : extracted.modifiers;

    let bestLocal: LocalSearchResult | null = null;
    let bestRadius = requestedRadius;
    let totalLocalMs = 0;
    let totalStageBOmissions = 0;
    let totalStageBCacheHits = 0;
    let anyStageBUsed = false;
    let anyHydeCacheHit = false;
    let anyUsedVector = false;

    for (const stepRadius of localSteps) {
      if (aborted()) return;
      const res = await localIndex.searchLocalIndex({
        query: req.query,
        dishes: req.dishes,
        literal: req.literal,
        lat: req.lat,
        lng: req.lng,
        radiusMiles: stepRadius,
        cache,
        refresh: req.refresh,
        signal,
        maxRestaurants: config.localIndexMaxHydrate,
      });
      totalLocalMs += res.elapsedMs;
      totalStageBOmissions += res.stageBOmissions ?? 0;
      totalStageBCacheHits += res.stageBCacheHits ?? 0;
      if (res.stageBUsed) anyStageBUsed = true;
      if (res.hydeCacheHit) anyHydeCacheHit = true;
      if (res.usedVector) anyUsedVector = true;
      if (res.usedBedrock) stats.bedrockCalls += 1;
      if (res.hydeCacheHit) stats.cacheHits += 1;
      if (res.stageBCacheHits > 0) stats.cacheHits += res.stageBCacheHits;

      if (res.isNonFood) {
        stats.searchSource = 'local_index';
        stats.localIndexMs = Math.round(totalLocalMs * 100) / 100;
        stats.hydeCacheHit = anyHydeCacheHit;
        stats.usedVector = anyUsedVector;
        stats.stageBUsed = false;
        emit({
          type: 'expansion',
          expansion: buildNonFoodExpansion(req.query),
          mockMode: false,
          searchSource: 'local_index',
        });
        emit({
          type: 'done',
          effectiveRadiusMiles: requestedRadius,
          requestedRadiusMiles: requestedRadius,
          widened: false,
          stats,
          nextOffset: 0,
          hasMore: false,
        });
        return;
      }

      // Count ONLY confirmed_menu restaurants toward minMatches for auto-widening
      if (
        !bestLocal ||
        res.confirmedRestaurantCount > bestLocal.confirmedRestaurantCount ||
        (res.confirmedRestaurantCount === bestLocal.confirmedRestaurantCount &&
          res.restaurants.length > bestLocal.restaurants.length)
      ) {
        bestLocal = res;
        bestRadius = stepRadius;
      }
      if (res.confirmedRestaurantCount >= minMatches) {
        break;
      }
    }

    if (aborted()) return;

    if (bestLocal) {
      stats.localIndexMs = Math.round(totalLocalMs * 100) / 100;
      stats.stageBUsed = anyStageBUsed;
      stats.stageBCacheHits = totalStageBCacheHits;
      stats.stageBOmissions = totalStageBOmissions;
      stats.hydeCacheHit = anyHydeCacheHit;
      stats.usedVector = anyUsedVector;
    }

    if (bestLocal && bestLocal.confirmedRestaurantCount >= 1) {
      const hydrated = await hydrateLocalRestaurants(
        bestLocal.restaurants,
        cache,
        {
          // When explicit live refresh augments a full Tier 0 result set (>= minMatches),
          // reuse fresh 6h-cached Places ratings/hours for Tier 0 rows so live Places budget
          // goes toward discovering unindexed spots rather than re-fetching up to 18 Place Details.
          refresh: req.refresh && bestLocal.confirmedRestaurantCount < minMatches,
          openLateRequested,
          modifiers: tier0Modifiers,
          signal,
          ...deps.hydrateOptions,
        },
      );
      if (aborted()) return;

      stats.placesApiCalls += hydrated.placesApiCalls;
      stats.cacheHits += hydrated.cacheHits;

      const hydratedConfirmedCount = hydrated.restaurants.filter(
        (r) => r.evidence.tier === 'confirmed_menu',
      ).length;
      const innerAutoWidenConfirmedCount = hydrated.restaurants.filter(
        (r) =>
          r.evidence.tier === 'confirmed_menu' &&
          r.distanceMiles <= config.autoWidenMaxMiles,
      ).length;

      const remappedChips = remapGroundedChipPlaceIds(
        bestLocal.chips,
        hydrated.placeIdRemap,
        hydrated.excludedLocalPlaceIds,
      );

      // Avoid a non-monotonic Keep-and-Backfill cliff on wide radii (> autoWidenMaxMiles):
      // whenever the inner auto-widen zone (<= 15 mi) had < minMatches local confirmed hits
      // (meaning a narrow search would have triggered live Keep-and-Backfill), keep live
      // backfill active up to localIndexMaxHydrate so 25 mi never returns fewer results
      // than an auto-widened 2 mi search.
      const shouldKeepAndBackfillForWideMonotonicity =
        requestedRadius > config.autoWidenMaxMiles &&
        innerAutoWidenConfirmedCount < minMatches &&
        hydratedConfirmedCount < config.localIndexMaxHydrate;

      if (
        hydratedConfirmedCount >= minMatches &&
        !req.refresh &&
        !shouldKeepAndBackfillForWideMonotonicity
      ) {
        stats.searchSource = 'local_index';
        stats.totalCandidatesInRadius = hydrated.restaurants.length;
        stats.checkedCount = hydrated.restaurants.length;
        stats.remainingUnchecked = 0;

        const chipLabels = remappedChips.map((c) => c.label);
        const expansion: DishExpansion = {
          rawQuery: req.query,
          queryType: hasSelectedDishes
            ? 'dish'
            : bestLocal.isVibeQuery
              ? 'vibe'
              : 'dish',
          canonicalName: hasSelectedDishes
            ? req.dishes!.join(' · ')
            : bestLocal.canonicalTitle || req.query.trim(),
          variants:
            chipLabels.length > 0
              ? chipLabels
              : hydrated.restaurants
                  .slice(0, 5)
                  .map(
                    (r) =>
                      r.matchedDishes?.[0]?.canonicalName ??
                      r.matchedDishes?.[0]?.name ??
                      req.query,
                  ),
          suggestedDishes: chipLabels,
          selectedDishes: req.dishes,
          modifiers: tier0Modifiers,
          inferredCuisine: bestLocal.indexLabel || 'Local Menu Index',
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
            reason: `Fewer than ${minMatches} confirmed local menu matches within ${requestedRadius} mi — widened straight-line radius to ${bestRadius} mi.`,
          });
        }

        emit({
          type: 'status',
          message: `Matched ${hydratedConfirmedCount} confirmed local menu${hydratedConfirmedCount === 1 ? '' : 's'} (${stats.localIndexMs} ms).`,
          checked: hydrated.restaurants.length,
          total: hydrated.restaurants.length,
          currentRadiusMiles: bestRadius,
        });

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

      // Keep & Backfill: when surviving post-hydration confirmed_menu hits are 1..(minMatches-1)
      // (either natively or after CLOSED_PERMANENTLY / cross-shard placeId dedupe), OR when the
      // user explicitly clicked "Check again live" (req.refresh === true), stream surviving Tier 0
      // hits immediately, seed seenPlaceIds to prevent duplicates, and continue into one bounded
      // live Places + web-grounding wave to discover unindexed spots.
      if (hydratedConfirmedCount >= 1) {
        if (telemetryCtx) {
          telemetryCtx.usedHybridBackfill = true;
        }
        stats.localIndexMs = Math.round(totalLocalMs * 100) / 100;
        stats.checkedCount += hydrated.restaurants.length;
        keptTier0Radius = bestRadius;

        if (bestRadius > requestedRadius) {
          emit({
            type: 'widened',
            fromMiles: requestedRadius,
            toMiles: bestRadius,
            reason: `Found ${hydratedConfirmedCount} confirmed local menu match${hydratedConfirmedCount === 1 ? '' : 'es'} up to ${bestRadius} mi — searching live web & reviews for more.`,
          });
        }

        const isExplicitLiveAugment =
          req.refresh && hydratedConfirmedCount >= minMatches;
        emit({
          type: 'status',
          message: isExplicitLiveAugment
            ? `Loaded ${hydratedConfirmedCount} local menu${hydratedConfirmedCount === 1 ? '' : 's'} — checking live web & reviews for more…`
            : `Matched ${hydratedConfirmedCount} confirmed local menu${hydratedConfirmedCount === 1 ? '' : 's'} — backfilling from live sources…`,
          checked: hydrated.restaurants.length,
          total: hydrated.restaurants.length,
          currentRadiusMiles: bestRadius,
        });

        if (remappedChips.length > 0) {
          emit({
            type: 'chips',
            chips: remappedChips,
            totalRestaurants: hydrated.restaurants.length,
          });
        }

        for (const restaurant of hydrated.restaurants) {
          if (aborted()) return;
          seenPlaceIds.add(restaurant.placeId);
          tallyAndEmit(restaurant);
        }
      }
      // If hydratedConfirmedCount === 0 (e.g. all local confirmed matches were CLOSED_PERMANENTLY),
      // emit no misleading pre-hydration confirmed count and fall cleanly into the 4-stage live pipeline.
    }
    // When confirmedRestaurantCount === 0, fall through cleanly to the 4-stage live pipeline.
  }

  // =========================================================================
  // Existing 4-Stage Live Pipeline (and Mock Mode / Backfill)
  // =========================================================================

  // Stage 1: Dish / Multi-Dish Query Expansion (honors refresh=true cache bypass)
  const expandStart = performance.now();
  const expandWallStart = Date.now();
  const expandResult =
    req.dishes && req.dishes.length > 0
      ? await expandManyFn(req.query, req.dishes, cache, {
          skipLlm: mockMode,
          skipCache: req.refresh,
          signal,
        })
      : await expandOneFn(req.query, cache, {
          skipLlm: mockMode,
          skipCache: req.refresh,
          forceLiteral: req.literal,
          signal,
        });
  recordSpan(
    'live.expand',
    performance.now() - expandStart,
    aborted() ? 'aborted' : expandResult.fromCache ? 'cache_hit' : 'ok',
    {
      queryType: expandResult.expansion.queryType,
      usedBedrock: expandResult.usedBedrock,
      fromCache: expandResult.fromCache,
    },
    expandWallStart,
  );

  const { expansion, usedBedrock } = expandResult;
  if (usedBedrock) stats.bedrockCalls += 1;

  if (aborted()) return;

  emit({
    type: 'expansion',
    expansion,
    mockMode,
    searchSource: mockMode ? 'mock' : 'live_pipeline',
  });

  if (expansion.queryType === 'non_food') {
    stats.searchSource = mockMode ? 'mock' : 'live_pipeline';
    emit({
      type: 'done',
      effectiveRadiusMiles: requestedRadius,
      requestedRadiusMiles: requestedRadius,
      widened: false,
      stats,
      nextOffset: 0,
      hasMore: false,
    });
    return;
  }

  // Auto-widen only applies on initial search (offset === 0).
  // When Keep-and-Backfill retained Tier 0 hits after widening, start live discovery at
  // keptTier0Radius so live coverage, status updates, done.effectiveRadiusMiles, and
  // loadMore pagination all operate on the same radius.
  const liveStartRadius = Math.max(requestedRadius, keptTier0Radius);
  const radiusSteps =
    req.offset === 0
      ? buildAutoWidenSteps(liveStartRadius, config.autoWidenMaxMiles)
      : [requestedRadius];

  const liveSeenPlaceIds = new Set<string>();
  let liveCheckedCount = 0;
  let effectiveRadius = liveStartRadius;
  let totalCandidatesAtEffectiveRadius = 0;

  for (let stepIdx = 0; stepIdx < radiusSteps.length; stepIdx++) {
    if (aborted()) return;

    const currentRadius = radiusSteps[stepIdx];
    if (stepIdx > 0 && currentRadius > keptTier0Radius) {
      emit({
        type: 'widened',
        fromMiles: Math.max(effectiveRadius, keptTier0Radius),
        toMiles: currentRadius,
        reason: `Fewer than ${MIN_VERIFIED_BEFORE_WIDEN} verified matches within ${Math.max(effectiveRadius, keptTier0Radius)} mi — widening straight-line radius to ${currentRadius} mi (auto-widen cap: ${config.autoWidenMaxMiles} mi).`,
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
        liveSeenPlaceIds.add(item.placeId);
        await sleep(85);
        stats.checkedCount += 1;
        liveCheckedCount += 1;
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
      const discoverStart = performance.now();
      const discoverWallStart = Date.now();
      const discovered = await discoverFn({
        expansion,
        lat: req.lat,
        lng: req.lng,
        radiusMiles: currentRadius,
        cache,
        // On loadMore (offset > 0), reuse the 15-min candidate pool for deterministic pagination
        refresh: req.refresh && req.offset === 0,
        signal,
      });
      recordSpan(
        'live.discover',
        performance.now() - discoverStart,
        aborted() ? 'aborted' : discovered.fromPoolCache ? 'cache_hit' : 'ok',
        {
          radiusMiles: currentRadius,
          candidates: discovered.candidates.length,
          placesApiCalls: discovered.placesApiCalls,
        },
        discoverWallStart,
      );
      if (aborted()) return;

      stats.placesApiCalls += discovered.placesApiCalls;
      totalCandidatesAtEffectiveRadius = discovered.candidates.length;

      const isWideSingleStep =
        req.offset === 0 && radiusSteps.length === 1 && currentRadius > 10;
      const stepWaveCap = isWideSingleStep
        ? currentRadius > 15
          ? Math.round(waveSize * 1.5)
          : Math.round(waveSize * 1.25)
        : waveSize;
      const remainingBudget = Math.max(
        0,
        stepWaveCap - (req.offset === 0 ? liveCheckedCount : 0),
      );
      const batch: CandidatePlace[] =
        req.offset > 0
          ? discovered.candidates
              .slice(req.offset, req.offset + waveSize)
              .filter((c) => !seenPlaceIds.has(c.placeId))
          : discovered.candidates
              .filter((c) => !seenPlaceIds.has(c.placeId))
              .slice(0, Math.max(remainingBudget, 8));

      for (const c of batch) {
        seenPlaceIds.add(c.placeId);
        liveSeenPlaceIds.add(c.placeId);
      }

      const counters = {
        cacheHits: stats.cacheHits,
        bedrockCalls: stats.bedrockCalls,
        geminiGroundingCalls: stats.geminiGroundingCalls,
      };

      // Accurate progress total for both initial wave and loadMore (offset > 0)
      const targetTotal =
        req.offset > 0
          ? batch.length
          : Math.max(
              stats.checkedCount + batch.length,
              Math.min(totalCandidatesAtEffectiveRadius, seenPlaceIds.size),
            );

      await verifyWaveFn({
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
          liveCheckedCount += delta;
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

      // On wide single-step radii (> 10 mi), if the initial wave still yielded < 3 verified
      // matches and unchecked candidates remain from concentric ring discovery, run one
      // bounded follow-up pass so 25 mi matches the verification depth of 2 mi auto-widening.
      if (
        isWideSingleStep &&
        !aborted() &&
        expansion.queryType !== 'cuisine' &&
        stats.confirmedCount + stats.mentionedCount < MIN_VERIFIED_BEFORE_WIDEN
      ) {
        const extraBatch = discovered.candidates
          .filter((c) => !seenPlaceIds.has(c.placeId))
          .slice(0, 12);
        if (extraBatch.length > 0) {
          for (const c of extraBatch) {
            seenPlaceIds.add(c.placeId);
            liveSeenPlaceIds.add(c.placeId);
          }
          const extraTargetTotal = Math.max(
            targetTotal,
            stats.checkedCount + extraBatch.length,
          );
          await verifyWaveFn({
            candidates: extraBatch,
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
              liveCheckedCount += delta;
              if (!aborted()) {
                emit({
                  type: 'status',
                  message,
                  checked: stats.checkedCount,
                  total: Math.max(extraTargetTotal, stats.checkedCount),
                  currentRadiusMiles: currentRadius,
                });
              }
            },
          });
        }
      }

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

  const finalEffectiveRadius = Math.max(effectiveRadius, keptTier0Radius);
  stats.totalCandidatesInRadius = Math.max(
    totalCandidatesAtEffectiveRadius,
    seenPlaceIds.size,
  );
  const totalProcessed = req.offset + liveSeenPlaceIds.size;
  stats.remainingUnchecked = Math.max(
    0,
    totalCandidatesAtEffectiveRadius - totalProcessed,
  );

  emit({
    type: 'done',
    effectiveRadiusMiles: finalEffectiveRadius,
    requestedRadiusMiles: requestedRadius,
    widened: finalEffectiveRadius > requestedRadius,
    stats,
    nextOffset: totalProcessed,
    hasMore: stats.remainingUnchecked > 0,
  });
}
