import {
  areSamePhysicalVenue,
  type VenueIdentity,
} from '../../../shared/cardFormat.js';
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
  createLocalWideningScanState,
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
import {
  verifyCandidateWave,
  type VerifyCandidateWaveResult,
  type VerifyWaveOptions,
} from './verifier.js';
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

export type VerifyCandidateWaveLikeFn = (
  params: VerifyWaveOptions,
) => Promise<VerifyCandidateWaveResult | VerifiedRestaurant[] | void>;

export interface SearchEngineDependencies {
  localIndex?: LocalMenuIndex | null;
  hydrateOptions?: Partial<HydrateLocalOptions>;
  discoverCandidatesFn?: typeof discoverCandidatesFromPlaces;
  verifyCandidateWaveFn?: VerifyCandidateWaveLikeFn;
  expandDishFn?: typeof expandDishQuery;
  expandMultipleDishesFn?: typeof expandMultipleDishes;
  onRegisterHydrateSession?: (allowedKeys: string[]) => void;
  onUpdateHydrateSessionCount?: (initialHydratedCount: number) => void;
}

const MIN_VERIFIED_BEFORE_WIDEN = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildTier0Expansion(params: {
  req: SearchEngineRequest;
  hasSelectedDishes: boolean;
  bestLocal: LocalSearchResult;
  tier0Modifiers: string[];
  openLateRequested: boolean;
  chipLabels?: string[];
}): DishExpansion {
  const {
    req,
    hasSelectedDishes,
    bestLocal,
    tier0Modifiers,
    openLateRequested,
    chipLabels,
  } = params;
  const resolvedLabels =
    chipLabels ?? bestLocal.chips.map((c) => c.label);
  return {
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
      resolvedLabels.length > 0
        ? resolvedLabels
        : bestLocal.restaurants
            .slice(0, 5)
            .map(
              (r) =>
                r.matchedDishes?.[0]?.canonicalName ??
                r.matchedDishes?.[0]?.name ??
                req.query,
            ),
    suggestedDishes: resolvedLabels,
    selectedDishes: req.dishes,
    modifiers: tier0Modifiers,
    inferredCuisine: bestLocal.indexLabel || 'Local Menu Index',
    relatedCousins: [],
    openLateRequested,
    searchQueries: [req.query],
  };
}

/**
 * Streams dish-verified Bay Area restaurants via SSE with:
 * - Track 3 Option 4 Tier 0: read-only local SQLite hybrid index (FTS5 + Cohere int8 cosine RRF
 *   + cached Stage B listwise LLM classifier) with #33 L1/L4/L5/L7a optimizations and #32 Top-K
 *   two-pass hydration + on-demand session registration.
 * - Broad cuisines bypass Tier 0 directly into the live pipeline.
 * - Keep-and-Backfill handoff when Tier 0 finds 1-2 `confirmed_menu` hits at 15 mi: streams
 *   hydrated Tier 0 hits immediately via L5 `onHydrated`, seeds `seenPlaceIds` inside `onHydrated`,
 *   and backfills from a collapsed single-wave live pipeline with L7b/L7c/L7d optimizations.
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
  const verifyWaveFn: VerifyCandidateWaveLikeFn =
    deps.verifyCandidateWaveFn ?? verifyCandidateWave;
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
  const seenVenues: VenueIdentity[] = [];
  const hasSeenVenue = (candidate: VenueIdentity): boolean =>
    Boolean(candidate.placeId && seenPlaceIds.has(candidate.placeId)) ||
    seenVenues.some((v) => areSamePhysicalVenue(v, candidate));
  const markVenueSeen = (candidate: VenueIdentity): void => {
    if (candidate.placeId) {
      seenPlaceIds.add(candidate.placeId);
    }
    seenVenues.push({
      placeId: candidate.placeId,
      externalId: candidate.externalId,
      name: candidate.name,
      address: candidate.address,
      city: candidate.city,
      phone: candidate.phone,
      lat: candidate.lat,
      lng: candidate.lng,
    });
  };
  let keptTier0Radius = requestedRadius;
  let emittedWidenedUpTo = requestedRadius;
  let tier0ExhaustedAtMaxRadius = false;
  let tier0VectorScanCapped = false;
  const tier0ScanState = createLocalWideningScanState();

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

    const recordLocalStepMetrics = (res: LocalSearchResult) => {
      totalLocalMs += res.elapsedMs;
      totalStageBOmissions += res.stageBOmissions ?? 0;
      totalStageBCacheHits += res.stageBCacheHits ?? 0;
      if (res.stageBUsed) anyStageBUsed = true;
      if (res.hydeCacheHit) anyHydeCacheHit = true;
      if (res.usedVector) anyUsedVector = true;
      if (res.usedBedrock) stats.bedrockCalls += 1;
      if (res.hydeCacheHit) stats.cacheHits += 1;
      if (res.stageBCacheHits > 0) stats.cacheHits += res.stageBCacheHits;
      if (res.vectorScanCapped) tier0VectorScanCapped = true;
    };

    const emitLocalNonFood = () => {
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
    };

    const tier0DisplayLimit = Math.max(18, config.localIndexMaxHydrate);

    for (let stepIdx = 0; stepIdx < localSteps.length; stepIdx++) {
      if (aborted()) return;
      const stepRadius = localSteps[stepIdx];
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
        maxRestaurants: tier0DisplayLimit,
        scanState: tier0ScanState,
      });
      recordLocalStepMetrics(res);

      if (res.isNonFood) {
        emitLocalNonFood();
        return;
      }

      if (stepRadius >= config.autoWidenMaxMiles) {
        tier0ExhaustedAtMaxRadius = true;
      }

      // Count ONLY confirmed_menu restaurants toward minMatches for auto-widening
      if (
        !bestLocal ||
        res.confirmedRestaurantCount > bestLocal.confirmedRestaurantCount ||
        (res.confirmedRestaurantCount === bestLocal.confirmedRestaurantCount &&
          res.restaurants.length > bestLocal.restaurants.length)
      ) {
        bestLocal = res;
        bestRadius = res.effectiveRadiusMiles ?? stepRadius;
      }
      if (res.confirmedRestaurantCount >= minMatches) {
        break;
      }

      // L7a: On initial step with 0 FTS hits for a non-vibe dish query (when requestedRadius < autoWidenMaxMiles),
      // jump straight to autoWidenMaxMiles (15 mi) with pre-slice radius bucketing across localSteps.
      if (
        stepIdx === 0 &&
        !res.isVibeQuery &&
        (res.rawFtsMatchCount ?? 0) === 0 &&
        requestedRadius < config.autoWidenMaxMiles &&
        localSteps.length > 1
      ) {
        const jumpRadius = localSteps[localSteps.length - 1];
        const jumpRes = await localIndex.searchLocalIndex({
          query: req.query,
          dishes: req.dishes,
          literal: req.literal,
          lat: req.lat,
          lng: req.lng,
          radiusMiles: jumpRadius,
          cache,
          refresh: req.refresh,
          signal,
          maxRestaurants: tier0DisplayLimit,
          scanState: tier0ScanState,
          radiusBucketSteps: localSteps,
          minMatchesForBucket: minMatches,
        });
        recordLocalStepMetrics(jumpRes);

        if (jumpRes.isNonFood) {
          emitLocalNonFood();
          return;
        }

        tier0ExhaustedAtMaxRadius = true;

        if (
          !bestLocal ||
          jumpRes.confirmedRestaurantCount > bestLocal.confirmedRestaurantCount ||
          (jumpRes.confirmedRestaurantCount === bestLocal.confirmedRestaurantCount &&
            jumpRes.restaurants.length > bestLocal.restaurants.length)
        ) {
          bestLocal = jumpRes;
          bestRadius = jumpRes.effectiveRadiusMiles ?? jumpRadius;
        }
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
      // Register ALL candidate Tier 0 keys into hydrateSessionRegistry BEFORE any
      // `placesHydrated: false` SSE restaurant frame can reach the client.
      const candidateKeys = bestLocal.restaurants
        .map((r) => r.restaurantKey)
        .filter((k): k is string => Boolean(k));
      if (candidateKeys.length > 0) {
        deps.onRegisterHydrateSession?.(candidateKeys);
      }

      // L5: Emit neutral pre-hydration status (never a misleading pre-hydration confirmed count)
      emit({
        type: 'status',
        message: 'Loading local menu matches…',
        checked: 0,
        total: bestLocal.restaurants.length,
        currentRadiusMiles: bestRadius,
      });

      const preliminaryExpansion = buildTier0Expansion({
        req,
        hasSelectedDishes,
        bestLocal,
        tier0Modifiers,
        openLateRequested,
      });

      let emittedTier0Header = false;
      const streamedTier0PlaceIds = new Set<string>();

      const handleStreamedLocalRestaurant = (restaurant: VerifiedRestaurant) => {
        if (aborted()) return;
        if (!emittedTier0Header) {
          emittedTier0Header = true;
          // Never emit a premature `local_index` expansion when `req.refresh === true`
          // because refresh always falls into Keep & Backfill + Stage 1 live expansion.
          if (!req.refresh) {
            emit({
              type: 'expansion',
              expansion: preliminaryExpansion,
              mockMode: false,
              searchSource: 'local_index',
            });
          }
          if (bestRadius > requestedRadius) {
            emit({
              type: 'widened',
              fromMiles: requestedRadius,
              toMiles: bestRadius,
              reason: req.refresh
                ? `Found local menu matches up to ${bestRadius} mi — searching live web & reviews for more.`
                : `Fewer than ${minMatches} confirmed local menu matches within ${requestedRadius} mi — widened straight-line radius to ${bestRadius} mi.`,
            });
            emittedWidenedUpTo = Math.max(emittedWidenedUpTo, bestRadius);
          }
        }
        // Seed seenPlaceIds & seenVenues inside onHydrated so Keep & Backfill never duplicates
        // already-streamed Tier 0 spots if CLOSED_PERMANENTLY drops confirmed count < minMatches.
        markVenueSeen(restaurant);
        streamedTier0PlaceIds.add(restaurant.placeId);
        tallyAndEmit(restaurant);
      };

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
          onHydrated: handleStreamedLocalRestaurant,
          ...deps.hydrateOptions,
        },
      );
      if (aborted()) return;

      deps.onUpdateHydrateSessionCount?.(hydrated.initialNetworkHydratedCount);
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

        if (!emittedTier0Header) {
          emittedTier0Header = true;
          const finalExpansion = buildTier0Expansion({
            req,
            hasSelectedDishes,
            bestLocal,
            tier0Modifiers,
            openLateRequested,
            chipLabels: remappedChips.map((c) => c.label),
          });
          emit({
            type: 'expansion',
            expansion: finalExpansion,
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
            emittedWidenedUpTo = Math.max(emittedWidenedUpTo, bestRadius);
          }
        }

        emit({
          type: 'status',
          message: `Matched ${hydratedConfirmedCount} confirmed local menu${hydratedConfirmedCount === 1 ? '' : 's'} (${stats.localIndexMs} ms).`,
          checked: hydrated.restaurants.length,
          total: hydrated.restaurants.length,
          currentRadiusMiles: bestRadius,
        });

        // Emit grounded chips ONCE post-hydration so activeDishChipId is never reset mid-interaction
        if (remappedChips.length > 0) {
          emit({
            type: 'chips',
            chips: remappedChips,
            totalRestaurants: hydrated.restaurants.length,
          });
        }

        for (const restaurant of hydrated.restaurants) {
          if (aborted()) return;
          if (!streamedTier0PlaceIds.has(restaurant.placeId)) {
            markVenueSeen(restaurant);
            streamedTier0PlaceIds.add(restaurant.placeId);
            tallyAndEmit(restaurant);
          }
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
      // user explicitly clicked "Check again live" (req.refresh === true), keep streamed Tier 0
      // hits and continue into bounded live Places + web-grounding discovery.
      if (hydratedConfirmedCount >= 1) {
        if (telemetryCtx) {
          telemetryCtx.usedHybridBackfill = true;
        }
        stats.localIndexMs = Math.round(totalLocalMs * 100) / 100;
        stats.checkedCount += hydrated.restaurants.length;
        keptTier0Radius = bestRadius;

        if (bestRadius > emittedWidenedUpTo) {
          emit({
            type: 'widened',
            fromMiles: emittedWidenedUpTo,
            toMiles: bestRadius,
            reason: `Found ${hydratedConfirmedCount} confirmed local menu match${hydratedConfirmedCount === 1 ? '' : 'es'} up to ${bestRadius} mi — searching live web & reviews for more.`,
          });
          emittedWidenedUpTo = bestRadius;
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
          if (!streamedTier0PlaceIds.has(restaurant.placeId)) {
            markVenueSeen(restaurant);
            streamedTier0PlaceIds.add(restaurant.placeId);
            tallyAndEmit(restaurant);
          }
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

  // L7b: Collapse live fallback to a single wave at autoWidenMaxMiles (15 mi) when Tier 0
  // already exhausted the indexed area up to 15 mi without reaching minMatches.
  const liveStartRadius = Math.max(requestedRadius, keptTier0Radius);
  const collapseToSingleMaxWave =
    req.offset === 0 &&
    !mockMode &&
    inIndexedCoverage &&
    !isBroadCuisine &&
    tier0ExhaustedAtMaxRadius &&
    liveStartRadius < config.autoWidenMaxMiles;

  const radiusSteps =
    req.offset === 0
      ? collapseToSingleMaxWave
        ? [config.autoWidenMaxMiles]
        : buildAutoWidenSteps(liveStartRadius, config.autoWidenMaxMiles)
      : [requestedRadius];

  const liveSeenPlaceIds = new Set<string>();
  let liveCheckedCount = 0;
  let effectiveRadius = liveStartRadius;
  let totalCandidatesAtEffectiveRadius = 0;
  let nextRawOffset = req.offset;

  // L7c eligibility: skip already-indexed spots with >= minDishes when Tier 0 actually ran (offset === 0)
  // (disabled on Load More offset > 0 so vectorScanCapped / refreshLive pagination never silently skips spots,
  // and disabled on explicit req.refresh, mock mode, broad cuisines, or outside coverage).
  const canApplyL7cSkip =
    !mockMode &&
    req.offset === 0 &&
    config.liveFallbackSkipIndexed &&
    !req.refresh &&
    inIndexedCoverage &&
    Boolean(localIndex) &&
    !isBroadCuisine &&
    expansion.queryType !== 'cuisine';

  const filterL7cCandidates = (candidates: CandidatePlace[]): Set<string> => {
    const skipIds = new Set<string>();
    if (!canApplyL7cSkip || !localIndex || candidates.length === 0) {
      return skipIds;
    }
    const minDishes = config.liveFallbackSkipIndexedMinDishes;
    const isScannedAllowed = (restKey: string) =>
      !tier0VectorScanCapped || tier0ScanState.scannedRestaurantKeys.has(restKey);

    const placeIds = candidates.map((c) => c.placeId);
    const linksByPlaceId = cache.getRestaurantKeysByGooglePlaceIds(placeIds);
    const allLinkedKeys: string[] = [];
    for (const keys of linksByPlaceId.values()) {
      for (const k of keys) allLinkedKeys.push(k);
    }
    const dishCountsByKey =
      allLinkedKeys.length > 0
        ? localIndex.getIndexedDishCountsByKeys(allLinkedKeys)
        : new Map<string, number>();

    for (const c of candidates) {
      const linkedKeys = linksByPlaceId.get(c.placeId);
      if (linkedKeys && linkedKeys.length > 0) {
        const shouldSkip = linkedKeys.some(
          (k) => (dishCountsByKey.get(k) ?? 0) >= minDishes && isScannedAllowed(k),
        );
        if (shouldSkip) {
          skipIds.add(c.placeId);
          continue;
        }
      }
      // Fallback geo + Jaccard name overlap within 0.05 mi (with 1-token generic stop-name guard)
      const nearKeys = localIndex.findIndexedRestaurantKeysNear(
        c.lat,
        c.lng,
        c.name,
        0.05,
        minDishes,
      );
      if (nearKeys.some((k) => isScannedAllowed(k))) {
        skipIds.add(c.placeId);
      }
    }

    return skipIds;
  };

  for (let stepIdx = 0; stepIdx < radiusSteps.length; stepIdx++) {
    if (aborted()) return;

    // L7b: Stop widening immediately if the strict waveSize (18) budget is exhausted
    if (req.offset === 0 && !mockMode && waveSize - liveCheckedCount <= 0) {
      break;
    }

    const currentRadius = radiusSteps[stepIdx];
    // L7b Adjustment #4: Emit `widened` whenever currentRadius exceeds emittedWidenedUpTo
    // (covers collapsed single-[15] waves where stepIdx === 0 as well as progressive steps).
    if (currentRadius > emittedWidenedUpTo) {
      emit({
        type: 'widened',
        fromMiles: emittedWidenedUpTo,
        toMiles: currentRadius,
        reason: `Fewer than ${MIN_VERIFIED_BEFORE_WIDEN} verified matches within ${emittedWidenedUpTo} mi — widening straight-line radius to ${currentRadius} mi (auto-widen cap: ${config.autoWidenMaxMiles} mi).`,
      });
      emittedWidenedUpTo = currentRadius;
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
              .filter((r) => !hasSeenVenue(r))
              .slice(0, waveSize);

      const stepTotal =
        req.offset > 0
          ? slice.length
          : Math.min(totalCandidatesAtEffectiveRadius, waveSize);

      for (const item of slice) {
        if (aborted()) return;
        markVenueSeen(item);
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
      nextRawOffset = req.offset + liveSeenPlaceIds.size;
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
      const remainingBudget =
        req.offset > 0
          ? waveSize
          : Math.max(0, stepWaveCap - liveCheckedCount);
      if (remainingBudget === 0) {
        break;
      }

      // L7b: Partition the strict wave cap across steps when running progressive multi-step widening
      // (e.g. non-indexed San Mateo [5, 10, 15]) so Step 0 never starves Steps 1 & 2.
      let stepCap = remainingBudget;
      if (req.offset === 0 && radiusSteps.length > 1) {
        const stepsRemainingAfterThis = radiusSteps.length - 1 - stepIdx;
        if (stepsRemainingAfterThis > 0) {
          const reservePerLaterStep = Math.min(
            4,
            Math.floor(waveSize / radiusSteps.length),
          );
          stepCap = Math.max(
            1,
            remainingBudget - stepsRemainingAfterThis * reservePerLaterStep,
          );
        }
      }

      // L7c: Filter out already-indexed spots BEFORE applying stepCap so skips never starve the wave.
      const l7cSkipIds = filterL7cCandidates(discovered.candidates);
      const indexedBatch: Array<{ candidate: CandidatePlace; rawIdx: number }> = [];
      let lastScannedRawIdx = req.offset - 1;

      const startRawIdx = req.offset > 0 ? req.offset : 0;
      for (
        let rawIdx = startRawIdx;
        rawIdx < discovered.candidates.length && indexedBatch.length < stepCap;
        rawIdx++
      ) {
        lastScannedRawIdx = rawIdx;
        const c = discovered.candidates[rawIdx];
        if (hasSeenVenue(c) || l7cSkipIds.has(c.placeId)) {
          continue;
        }
        indexedBatch.push({ candidate: c, rawIdx });
      }

      const batch = indexedBatch.map((item) => item.candidate);

      if (batch.length === 0) {
        nextRawOffset = Math.max(nextRawOffset, lastScannedRawIdx + 1);
      } else {
        const counters = {
          cacheHits: stats.cacheHits,
          bedrockCalls: stats.bedrockCalls,
          geminiGroundingCalls: stats.geminiGroundingCalls,
        };

        const targetTotal =
          req.offset > 0
            ? batch.length
            : Math.max(
                stats.checkedCount + batch.length,
                Math.min(
                  totalCandidatesAtEffectiveRadius,
                  seenPlaceIds.size + batch.length,
                ),
              );

        let stepProgressDelta = 0;
        const waveOutcome = await verifyWaveFn({
          candidates: batch,
          expansion,
          cache,
          refresh: req.refresh,
          counters,
          signal,
          // Disable early-stop on Load More (offset > 0) so cached hits never loop pagination
          earlyStopMinVerified:
            req.offset > 0 ? 0 : config.liveEarlyStopMinVerified,
          onResult: (restaurant) => {
            if (!aborted()) tallyAndEmit(restaurant);
          },
          onProgress: (delta, message) => {
            stepProgressDelta += delta;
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

        // L7d Adjustment #6: Only mark actually-verified candidates in seenPlaceIds/liveSeenPlaceIds
        // and advance nextRawOffset to the first unverified candidate so Load More skips zero spots.
        let verifiedInWave = batch.length;
        if (
          waveOutcome &&
          !Array.isArray(waveOutcome) &&
          typeof waveOutcome === 'object' &&
          'nextOffset' in waveOutcome
        ) {
          verifiedInWave = waveOutcome.verifiedPlaceIds.length;
          const verifiedSet = new Set(waveOutcome.verifiedPlaceIds);
          for (const c of batch) {
            if (verifiedSet.has(c.placeId)) {
              markVenueSeen(c);
              liveSeenPlaceIds.add(c.placeId);
            }
          }
          for (const pid of waveOutcome.verifiedPlaceIds) {
            seenPlaceIds.add(pid);
            liveSeenPlaceIds.add(pid);
          }
          const batchNextIdx = Math.max(
            0,
            Math.min(batch.length, waveOutcome.nextOffset),
          );
          if (batchNextIdx < indexedBatch.length) {
            nextRawOffset = indexedBatch[batchNextIdx].rawIdx;
          } else {
            nextRawOffset = lastScannedRawIdx + 1;
          }
        } else {
          // Backward compatibility for legacy test mocks returning VerifiedRestaurant[] | void
          for (const c of batch) {
            markVenueSeen(c);
            liveSeenPlaceIds.add(c.placeId);
          }
          nextRawOffset = lastScannedRawIdx + 1;
        }

        if (verifiedInWave > stepProgressDelta) {
          const missingDelta = verifiedInWave - stepProgressDelta;
          stats.checkedCount += missingDelta;
          liveCheckedCount += missingDelta;
        }

        // On wide single-step radii (> 10 mi), if the initial wave still yielded < 3 verified
        // matches and unchecked candidates remain from concentric ring discovery, run one
        // bounded follow-up pass so 25 mi matches the verification depth of 2 mi auto-widening.
        if (
          isWideSingleStep &&
          !aborted() &&
          expansion.queryType !== 'cuisine' &&
          stats.confirmedCount + stats.mentionedCount < MIN_VERIFIED_BEFORE_WIDEN
        ) {
          const extraIndexed: Array<{ candidate: CandidatePlace; rawIdx: number }> = [];
          let extraLastIdx = lastScannedRawIdx;
          for (
            let rawIdx = nextRawOffset;
            rawIdx < discovered.candidates.length && extraIndexed.length < 12;
            rawIdx++
          ) {
            extraLastIdx = rawIdx;
            const c = discovered.candidates[rawIdx];
            if (hasSeenVenue(c) || l7cSkipIds.has(c.placeId)) continue;
            extraIndexed.push({ candidate: c, rawIdx });
          }
          const extraBatch = extraIndexed.map((item) => item.candidate);
          if (extraBatch.length > 0) {
            const extraTargetTotal = Math.max(
              targetTotal,
              stats.checkedCount + extraBatch.length,
            );
            let extraProgressDelta = 0;
            const extraOutcome = await verifyWaveFn({
              candidates: extraBatch,
              expansion,
              cache,
              refresh: req.refresh,
              counters,
              signal,
              earlyStopMinVerified: config.liveEarlyStopMinVerified,
              onResult: (restaurant) => {
                if (!aborted()) tallyAndEmit(restaurant);
              },
              onProgress: (delta, message) => {
                extraProgressDelta += delta;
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
            let extraVerified = extraBatch.length;
            if (
              extraOutcome &&
              !Array.isArray(extraOutcome) &&
              typeof extraOutcome === 'object' &&
              'nextOffset' in extraOutcome
            ) {
              extraVerified = extraOutcome.verifiedPlaceIds.length;
              const extraSet = new Set(extraOutcome.verifiedPlaceIds);
              for (const c of extraBatch) {
                if (extraSet.has(c.placeId)) {
                  markVenueSeen(c);
                  liveSeenPlaceIds.add(c.placeId);
                }
              }
              for (const pid of extraOutcome.verifiedPlaceIds) {
                seenPlaceIds.add(pid);
                liveSeenPlaceIds.add(pid);
              }
              const extraNextIdx = Math.max(
                0,
                Math.min(extraBatch.length, extraOutcome.nextOffset),
              );
              nextRawOffset =
                extraNextIdx < extraIndexed.length
                  ? extraIndexed[extraNextIdx].rawIdx
                  : extraLastIdx + 1;
            } else {
              for (const c of extraBatch) {
                markVenueSeen(c);
                liveSeenPlaceIds.add(c.placeId);
              }
              nextRawOffset = extraLastIdx + 1;
            }
            if (extraVerified > extraProgressDelta) {
              const missingDelta = extraVerified - extraProgressDelta;
              stats.checkedCount += missingDelta;
              liveCheckedCount += missingDelta;
            }
          }
        }

        stats.cacheHits = counters.cacheHits;
        stats.bedrockCalls = counters.bedrockCalls;
        stats.geminiGroundingCalls = counters.geminiGroundingCalls;
      }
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
  const totalProcessed = Math.min(
    totalCandidatesAtEffectiveRadius,
    Math.max(req.offset, nextRawOffset),
  );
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
