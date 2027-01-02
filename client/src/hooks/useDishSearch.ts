import { useCallback, useEffect, useRef, useState } from 'react';
import { deduplicateRestaurants } from '../../../shared/cardFormat';
import type {
  DishExpansion,
  ExpandResponse,
  GroundedDishChip,
  LocalIndexStatus,
  PlacesHydrateResponse,
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types';
import {
  createClientSearchId,
  getTelemetrySessionId,
  trackClientEvent,
} from '../telemetry/telemetry';
import { resolveRefreshLiveParams } from '../utils/radiusSync';
import {
  applyPlacesHydrationResult,
  chunkHydrationKeys,
  FILTER_HYDRATE_MAX_BATCH,
} from '../utils/placesHydration';
import {
  createSearchRequestCoordinator,
  type SearchRequestToken,
} from '../utils/searchRace';

export interface ActiveSearchParams {
  query: string;
  dishes?: string[];
  literal?: boolean;
  lat: number;
  lng: number;
  radiusMiles: number;
  presetId?: string | null;
  locationLabel?: string;
  isBayArea?: boolean;
}

export interface WidenNotice {
  fromMiles: number;
  toMiles: number;
  reason: string;
}

export interface VibePickerState {
  expansion: DishExpansion;
  selectedDishes: string[];
  pendingParams: ActiveSearchParams;
  searchId: string;
}

export interface HydrationSelectionSync {
  rev: number;
  placeIdRemap: Map<string, string>;
  removedPlaceIds: Set<string>;
}

export interface DishSearchState {
  searchId: string | null;
  activeQuery: string | null;
  requestSeq: number;
  expanding: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  expansion: DishExpansion | null;
  vibePicker: VibePickerState | null;
  mockMode: boolean | null;
  searchSource: 'local_index' | 'live_pipeline' | 'mock' | null;
  groundedChips: GroundedDishChip[];
  activeDishChipId: string | null;
  statusMessage: string;
  checked: number;
  total: number;
  effectiveRadiusMiles: number;
  requestedRadiusMiles: number;
  widenNotice: WidenNotice | null;
  restaurants: VerifiedRestaurant[];
  stats: SearchStats | null;
  hasMore: boolean;
  nextOffset: number;
  hasSearched: boolean;
  locationLabel: string | null;
  isBayArea: boolean | null;
  hydratingKeys: ReadonlySet<string>;
  attemptedKeys: ReadonlySet<string>;
  lastHydrationSync: HydrationSelectionSync | null;
}

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();

const INITIAL_STATE: DishSearchState = {
  searchId: null,
  activeQuery: null,
  requestSeq: 0,
  expanding: false,
  loading: false,
  loadingMore: false,
  error: null,
  expansion: null,
  vibePicker: null,
  mockMode: null,
  searchSource: null,
  groundedChips: [],
  activeDishChipId: null,
  statusMessage: '',
  checked: 0,
  total: 0,
  effectiveRadiusMiles: 5,
  requestedRadiusMiles: 5,
  widenNotice: null,
  restaurants: [],
  stats: null,
  hasMore: false,
  nextOffset: 0,
  hasSearched: false,
  locationLabel: null,
  isBayArea: null,
  hydratingKeys: EMPTY_KEY_SET,
  attemptedKeys: EMPTY_KEY_SET,
  lastHydrationSync: null,
};

export interface CancelSearchOptions {
  clearResults?: boolean;
}

export function applyCancelSearchState(
  prev: DishSearchState,
  options?: CancelSearchOptions,
): DishSearchState {
  if (options?.clearResults) {
    return {
      ...prev,
      searchId: null,
      activeQuery: null,
      expanding: false,
      loading: false,
      loadingMore: false,
      error: null,
      expansion: null,
      vibePicker: null,
      searchSource: null,
      groundedChips: [],
      activeDishChipId: null,
      statusMessage: '',
      checked: 0,
      total: 0,
      widenNotice: null,
      restaurants: [],
      stats: null,
      hasMore: false,
      nextOffset: 0,
    };
  }
  if (!prev.expanding && !prev.loading && !prev.loadingMore && !prev.statusMessage) {
    return prev;
  }
  return {
    ...prev,
    expanding: false,
    loading: false,
    loadingMore: false,
    statusMessage: '',
  };
}

const MAX_SELECTED_DISHES = 3;

function createEphemeralId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Ephemeral in-memory per-tab session ID for 15s reformulation detection (never stored in cookies/localStorage)
const EPHEMERAL_TAB_SESSION_ID = createEphemeralId();

export function isWithinLocalIndexBounds(
  lat: number,
  lng: number,
  status: LocalIndexStatus | null | undefined,
): boolean {
  if (!status?.enabled) return false;
  if (status.shards && status.shards.length > 0) {
    return status.shards.some((shard) => {
      if (!shard.enabled || !shard.bounds) return false;
      const { minLat, maxLat, minLng, maxLng } = shard.bounds;
      return lat >= minLat && lat <= maxLat && lng >= minLng && lng <= maxLng;
    });
  }
  if (!status.bounds) return false;
  const { minLat, maxLat, minLng, maxLng } = status.bounds;
  return lat >= minLat && lat <= maxLat && lng >= minLng && lng <= maxLng;
}

export interface UseDishSearchOptions {
  onHydrationSelectionSync?: (
    placeIdRemap: Map<string, string>,
    removedPlaceIds: Set<string>,
  ) => void;
}

export function useDishSearch(
  localIndexStatus?: LocalIndexStatus | null,
  options?: UseDishSearchOptions,
) {
  const [state, setState] = useState<DishSearchState>(INITIAL_STATE);
  const requestCoordinatorRef = useRef(createSearchRequestCoordinator());
  const eventSourceRef = useRef<EventSource | null>(null);
  const expandAbortRef = useRef<AbortController | null>(null);
  const hydrateControllersRef = useRef<Set<AbortController>>(new Set());
  const attemptedKeysRef = useRef<Set<string>>(new Set());
  const hydratingKeysRef = useRef<Set<string>>(new Set());
  const lastParamsRef = useRef<ActiveSearchParams | null>(null);
  const activeSearchIdRef = useRef<string | null>(null);
  const pendingVibeSearchIdRef = useRef<string | null>(null);
  const pendingChipIdRef = useRef<string | null>(null);
  const onHydrationSelectionSyncRef = useRef(options?.onHydrationSelectionSync);
  onHydrationSelectionSyncRef.current = options?.onHydrationSelectionSync;
  const lastConsumedSyncRevRef = useRef(0);
  const stateRef = useRef<DishSearchState>(INITIAL_STATE);
  stateRef.current = state;
  const localIndexStatusRef = useRef<LocalIndexStatus | null | undefined>(
    localIndexStatus,
  );
  localIndexStatusRef.current = localIndexStatus;

  useEffect(() => {
    const sync = state.lastHydrationSync;
    if (!sync || sync.rev <= lastConsumedSyncRevRef.current) return;
    lastConsumedSyncRevRef.current = sync.rev;
    onHydrationSelectionSyncRef.current?.(
      sync.placeIdRemap,
      sync.removedPlaceIds,
    );
  }, [state.lastHydrationSync]);

  const abortInFlightHydrations = useCallback(() => {
    for (const controller of hydrateControllersRef.current) {
      controller.abort();
    }
    hydrateControllersRef.current.clear();
  }, []);

  const resetHydrationTracking = useCallback(() => {
    abortInFlightHydrations();
    attemptedKeysRef.current = new Set();
    hydratingKeysRef.current = new Set();
    lastConsumedSyncRevRef.current = 0;
  }, [abortInFlightHydrations]);

  const closeStream = useCallback(() => {
    requestCoordinatorRef.current.cancel();
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (expandAbortRef.current) {
      expandAbortRef.current.abort();
      expandAbortRef.current = null;
    }
    abortInFlightHydrations();
  }, [abortInFlightHydrations]);

  const clearResults = useCallback(() => {
    closeStream();
    activeSearchIdRef.current = null;
    pendingVibeSearchIdRef.current = null;
    lastParamsRef.current = null;
    setState(INITIAL_STATE);
  }, [closeStream]);

  useEffect(() => closeStream, [closeStream]);

  const requestHydration = useCallback((rawKeys: string[]) => {
    const searchId = activeSearchIdRef.current;
    if (!searchId || rawKeys.length === 0) return;

    const freshKeys: string[] = [];
    const batchSeen = new Set<string>();
    for (const key of rawKeys) {
      if (
        !key ||
        batchSeen.has(key) ||
        attemptedKeysRef.current.has(key) ||
        hydratingKeysRef.current.has(key)
      ) {
        continue;
      }
      batchSeen.add(key);
      freshKeys.push(key);
    }

    if (freshKeys.length === 0) return;

    for (const key of freshKeys) {
      attemptedKeysRef.current.add(key);
      hydratingKeysRef.current.add(key);
    }
    setState((prev) => ({
      ...prev,
      attemptedKeys: new Set(attemptedKeysRef.current),
      hydratingKeys: new Set(hydratingKeysRef.current),
    }));

    const batches = chunkHydrationKeys(freshKeys, FILTER_HYDRATE_MAX_BATCH);
    for (const batch of batches) {
      const controller = new AbortController();
      hydrateControllersRef.current.add(controller);

      void (async () => {
        try {
          const res = await fetch('/api/places/hydrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ searchId, keys: batch }),
            signal: controller.signal,
          });
          if (!res.ok) return;
          const data = (await res.json()) as PlacesHydrateResponse;
          if (controller.signal.aborted || activeSearchIdRef.current !== searchId) {
            return;
          }

          setState((prev) => {
            if (prev.searchId !== searchId) return prev;
            const reconciled = applyPlacesHydrationResult({
              restaurants: prev.restaurants,
              groundedChips: prev.groundedChips,
              activeDishChipId: prev.activeDishChipId,
              selectedPlaceId: null,
              response: data,
            });
            let nextHydrationSync = prev.lastHydrationSync;
            if (
              reconciled.placeIdRemap.size > 0 ||
              reconciled.removedPlaceIds.size > 0
            ) {
              const carryUnconsumed =
                prev.lastHydrationSync &&
                prev.lastHydrationSync.rev > lastConsumedSyncRevRef.current
                  ? prev.lastHydrationSync
                  : null;
              const mergedRemap = new Map<string, string>(
                carryUnconsumed?.placeIdRemap ?? [],
              );
              for (const [oldId, newId] of reconciled.placeIdRemap.entries()) {
                mergedRemap.set(oldId, newId);
              }
              const mergedRemoved = new Set<string>(
                carryUnconsumed?.removedPlaceIds ?? [],
              );
              for (const removedId of reconciled.removedPlaceIds) {
                mergedRemoved.add(removedId);
              }
              nextHydrationSync = {
                rev: (prev.lastHydrationSync?.rev ?? 0) + 1,
                placeIdRemap: mergedRemap,
                removedPlaceIds: mergedRemoved,
              };
            }
            return {
              ...prev,
              restaurants: reconciled.restaurants,
              groundedChips: reconciled.groundedChips,
              activeDishChipId: reconciled.activeDishChipId,
              lastHydrationSync: nextHydrationSync,
            };
          });
        } catch {
          // Best-effort lazy hydration: failed keys remain in attemptedKeys for this search
        } finally {
          hydrateControllersRef.current.delete(controller);
          if (activeSearchIdRef.current === searchId) {
            for (const key of batch) {
              hydratingKeysRef.current.delete(key);
            }
            setState((prev) =>
              prev.searchId === searchId
                ? {
                    ...prev,
                    hydratingKeys: new Set(hydratingKeysRef.current),
                  }
                : prev,
            );
          }
        }
      })();
    }
  }, []);

  const startStream = useCallback(
    (
      params: ActiveSearchParams,
      options: {
        refresh?: boolean;
        offset?: number;
        append?: boolean;
        searchId?: string;
        initialChipId?: string | null;
        initialMockMode?: boolean | null;
        requestToken?: SearchRequestToken;
      } = {},
    ) => {
      let token = options.requestToken;
      if (token) {
        if (!requestCoordinatorRef.current.isCurrent(token.id)) {
          return;
        }
        if (eventSourceRef.current) {
          eventSourceRef.current.close();
          eventSourceRef.current = null;
        }
        if (!options.append) {
          abortInFlightHydrations();
        }
      } else {
        token = requestCoordinatorRef.current.begin(params.query, () => {
          if (eventSourceRef.current) {
            eventSourceRef.current.close();
            eventSourceRef.current = null;
          }
          if (expandAbortRef.current) {
            expandAbortRef.current.abort();
            expandAbortRef.current = null;
          }
          abortInFlightHydrations();
        });
      }
      const reqId = token.id;
      lastParamsRef.current = params;

      const refresh = Boolean(options.refresh);
      const offset = options.offset ?? 0;
      const append = Boolean(options.append);
      if (!append) {
        resetHydrationTracking();
      }
      const searchId =
        options.searchId ??
        (append
          ? activeSearchIdRef.current ?? createClientSearchId()
          : createClientSearchId());
      activeSearchIdRef.current = searchId;
      pendingVibeSearchIdRef.current = null;
      if (!append) {
        pendingChipIdRef.current = options.initialChipId ?? null;
      }

      const labelText =
        params.dishes && params.dishes.length > 0
          ? params.dishes.join(', ')
          : params.query.trim();

      setState((prev) => ({
        ...prev,
        searchId,
        activeQuery: params.query.trim(),
        requestSeq: reqId,
        expanding: false,
        loading: !append,
        loadingMore: append,
        error: null,
        vibePicker: null,
        hasSearched: true,
        locationLabel: params.locationLabel ?? prev.locationLabel,
        isBayArea: params.isBayArea ?? prev.isBayArea,
        ...(append
          ? {}
          : {
              expansion: null,
              mockMode: options.initialMockMode ?? null,
              restaurants: [],
              searchSource: null,
              groundedChips: [],
              activeDishChipId: null,
              widenNotice: null,
              stats: null,
              hasMore: false,
              nextOffset: 0,
              checked: 0,
              total: 0,
              requestedRadiusMiles: params.radiusMiles,
              effectiveRadiusMiles: params.radiusMiles,
              statusMessage: `Searching for "${labelText}" within ${params.radiusMiles} mi…`,
              hydratingKeys: EMPTY_KEY_SET,
              attemptedKeys: EMPTY_KEY_SET,
              lastHydrationSync: null,
            }),
      }));

      const url = new URL('/api/search', window.location.origin);
      url.searchParams.set('q', params.query);
      url.searchParams.set('lat', String(params.lat));
      url.searchParams.set('lng', String(params.lng));
      url.searchParams.set('radius', String(params.radiusMiles));
      url.searchParams.set('searchId', searchId);
      url.searchParams.set('sessionId', getTelemetrySessionId());
      url.searchParams.set('sid', searchId);
      url.searchParams.set('tsid', EPHEMERAL_TAB_SESSION_ID);
      if (params.presetId) url.searchParams.set('presetId', params.presetId);
      if (params.dishes && params.dishes.length > 0) {
        url.searchParams.set('dishes', params.dishes.join('|'));
      }
      if (params.literal) url.searchParams.set('literal', 'true');
      if (refresh) url.searchParams.set('refresh', 'true');
      if (offset > 0) url.searchParams.set('offset', String(offset));

      const es = new EventSource(url.toString());
      eventSourceRef.current = es;
      requestCoordinatorRef.current.attachCleanup(reqId, () => {
        es.close();
        if (eventSourceRef.current === es) {
          eventSourceRef.current = null;
        }
      });

      const isStaleStream = () =>
        !requestCoordinatorRef.current.isCurrent(reqId) ||
        eventSourceRef.current !== es;

      es.onmessage = (msg) => {
        if (isStaleStream()) {
          es.close();
          return;
        }
        try {
          const event = JSON.parse(msg.data) as SearchSSEEvent;
          switch (event.type) {
            case 'expansion':
              if (!append && event.searchId) {
                activeSearchIdRef.current = event.searchId;
              }
              setState((prev) => {
                if (prev.requestSeq !== reqId) return prev;
                return {
                  ...prev,
                  searchId: !append ? (event.searchId ?? prev.searchId) : prev.searchId,
                  expansion: event.expansion,
                  mockMode: event.mockMode,
                  searchSource: event.searchSource ?? prev.searchSource,
                };
              });
              break;
            case 'chips': {
              const desiredChipId = pendingChipIdRef.current;
              pendingChipIdRef.current = null;
              const matchedChip = desiredChipId
                ? event.chips.find((c) => c.id === desiredChipId) ?? null
                : null;
              setState((prev) => {
                if (prev.requestSeq !== reqId) return prev;
                return {
                  ...prev,
                  groundedChips: event.chips,
                  activeDishChipId: matchedChip ? matchedChip.id : null,
                };
              });
              break;
            }
            case 'status':
              setState((prev) => {
                if (prev.requestSeq !== reqId) return prev;
                return {
                  ...prev,
                  statusMessage: event.message,
                  checked: event.checked,
                  total: event.total,
                  effectiveRadiusMiles: event.currentRadiusMiles,
                };
              });
              break;
            case 'widened':
              setState((prev) => {
                if (prev.requestSeq !== reqId) return prev;
                return {
                  ...prev,
                  effectiveRadiusMiles: event.toMiles,
                  widenNotice: {
                    fromMiles: prev.widenNotice?.fromMiles ?? event.fromMiles,
                    toMiles: event.toMiles,
                    reason: event.reason,
                  },
                };
              });
              break;
            case 'restaurant':
              setState((prev) => {
                if (prev.requestSeq !== reqId) return prev;
                const exists = prev.restaurants.some(
                  (r) => r.placeId === event.restaurant.placeId,
                );
                const nextList = exists
                  ? prev.restaurants.map((r) =>
                      r.placeId === event.restaurant.placeId
                        ? event.restaurant
                        : r,
                    )
                  : [...prev.restaurants, event.restaurant];
                return {
                  ...prev,
                  restaurants: deduplicateRestaurants(nextList),
                };
              });
              break;
            case 'done':
              es.close();
              if (eventSourceRef.current === es) {
                eventSourceRef.current = null;
              }
              if (!append && event.searchId) {
                activeSearchIdRef.current = event.searchId;
              }
              setState((prev) => {
                if (prev.requestSeq !== reqId) return prev;
                return {
                  ...prev,
                  searchId: !append ? (event.searchId ?? prev.searchId) : prev.searchId,
                  loading: false,
                  loadingMore: false,
                  effectiveRadiusMiles: event.effectiveRadiusMiles,
                  requestedRadiusMiles: event.requestedRadiusMiles,
                  widenNotice: event.widened
                    ? prev.widenNotice
                      ? {
                          ...prev.widenNotice,
                          toMiles: event.effectiveRadiusMiles,
                        }
                      : {
                          fromMiles: event.requestedRadiusMiles,
                          toMiles: event.effectiveRadiusMiles,
                          reason: '',
                        }
                    : null,
                  stats: event.stats,
                  searchSource: event.stats.searchSource ?? prev.searchSource,
                  hasMore: event.hasMore,
                  nextOffset: event.nextOffset,
                  statusMessage: '',
                };
              });
              break;
            case 'error':
              es.close();
              if (eventSourceRef.current === es) {
                eventSourceRef.current = null;
              }
              setState((prev) => {
                if (prev.requestSeq !== reqId) return prev;
                return {
                  ...prev,
                  loading: false,
                  loadingMore: false,
                  error: event.message,
                };
              });
              break;
          }
        } catch {
          // ignore malformed heartbeat
        }
      };

      es.onerror = () => {
        es.close();
        if (isStaleStream()) return;
        eventSourceRef.current = null;
        const snapshot = stateRef.current;
        if (snapshot.requestSeq !== reqId) return;
        if (!snapshot.loading && !snapshot.loadingMore) return;
        trackClientEvent(
          'sse_client_error',
          {
            append,
            receivedCount: snapshot.restaurants.length,
          },
          activeSearchIdRef.current,
        );
        setState((prev) => {
          if (prev.requestSeq !== reqId) return prev;
          if (!prev.loading && !prev.loadingMore) return prev;
          return {
            ...prev,
            loading: false,
            loadingMore: false,
            error:
              'Connection to the search server was interrupted. Please try again.',
          };
        });
      };
    },
    [abortInFlightHydrations, resetHydrationTracking],
  );

  /**
   * Choice C3 hybrid entry point:
   * - Inside indexed counties (e.g. Santa Clara County when local menu index is active):
   *   streams directly to `/api/search` for instant vibe & dish results + grounded dish filter chips.
   * - Outside indexed counties (SF, Oakland, etc.) or when local index is unavailable:
   *   uses the existing two-step `/api/expand` -> interactive vibe dish picker flow.
   */
  const search = useCallback(
    async (
      params: ActiveSearchParams,
      options: {
        refreshExpand?: boolean;
        searchId?: string;
        initialChipId?: string | null;
      } = {},
    ) => {
      if (pendingVibeSearchIdRef.current && !options.refreshExpand) {
        trackClientEvent(
          'vibe_picker_action',
          { action: 'abandon', radiusChanged: false },
          pendingVibeSearchIdRef.current,
        );
        pendingVibeSearchIdRef.current = null;
      }

      const token = requestCoordinatorRef.current.begin(params.query, () => {
        if (eventSourceRef.current) {
          eventSourceRef.current.close();
          eventSourceRef.current = null;
        }
        if (expandAbortRef.current) {
          expandAbortRef.current.abort();
          expandAbortRef.current = null;
        }
        abortInFlightHydrations();
      });
      const reqId = token.id;
      lastParamsRef.current = params;
      const searchId = options.searchId ?? createClientSearchId();
      activeSearchIdRef.current = searchId;
      pendingChipIdRef.current = options.initialChipId ?? null;

      const inLocalBounds =
        !options.refreshExpand &&
        isWithinLocalIndexBounds(
          params.lat,
          params.lng,
          localIndexStatusRef.current,
        );

      if (
        params.literal ||
        (params.dishes && params.dishes.length > 0) ||
        inLocalBounds
      ) {
        startStream(params, {
          refresh: false,
          offset: 0,
          append: false,
          searchId,
          initialChipId: options.initialChipId ?? null,
          requestToken: token,
        });
        return;
      }

      const controller = new AbortController();
      expandAbortRef.current = controller;
      requestCoordinatorRef.current.attachCleanup(reqId, () => {
        controller.abort();
        if (expandAbortRef.current === controller) {
          expandAbortRef.current = null;
        }
      });

      setState((prev) => ({
        ...prev,
        searchId,
        activeQuery: params.query.trim(),
        requestSeq: reqId,
        expanding: true,
        loading: false,
        loadingMore: false,
        error: null,
        expansion: null,
        vibePicker: null,
        mockMode: null,
        searchSource: null,
        groundedChips: [],
        activeDishChipId: null,
        requestedRadiusMiles: params.radiusMiles,
        effectiveRadiusMiles: params.radiusMiles,
        widenNotice: null,
        restaurants: [],
        stats: null,
        hasMore: false,
        nextOffset: 0,
        checked: 0,
        total: 0,
        hasSearched: false,
        locationLabel: params.locationLabel ?? prev.locationLabel,
        isBayArea: params.isBayArea ?? prev.isBayArea,
        statusMessage: `Understanding "${params.query.trim()}"…`,
      }));

      try {
        const expandUrl = new URL('/api/expand', window.location.origin);
        expandUrl.searchParams.set('q', params.query);
        expandUrl.searchParams.set('lat', String(params.lat));
        expandUrl.searchParams.set('lng', String(params.lng));
        expandUrl.searchParams.set('radius', String(params.radiusMiles));
        expandUrl.searchParams.set('searchId', searchId);
        expandUrl.searchParams.set('sessionId', getTelemetrySessionId());
        if (options.refreshExpand) expandUrl.searchParams.set('refresh', 'true');

        const res = await fetch(expandUrl.toString(), {
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          !requestCoordinatorRef.current.isCurrent(reqId)
        ) {
          return;
        }
        if (!res.ok) {
          throw new Error('Could not analyze query; falling back to direct search.');
        }
        const data = (await res.json()) as ExpandResponse;
        if (
          controller.signal.aborted ||
          !requestCoordinatorRef.current.isCurrent(reqId)
        ) {
          return;
        }

        if (expandAbortRef.current === controller) {
          expandAbortRef.current = null;
        }
        const resolvedSearchId = data.searchId ?? searchId;
        activeSearchIdRef.current = resolvedSearchId;
        const suggested = data.expansion.suggestedDishes ?? [];

        if (data.expansion.queryType === 'non_food') {
          setState((prev) => {
            if (prev.requestSeq !== reqId) return prev;
            return {
              ...prev,
              searchId: resolvedSearchId,
              hasSearched: true,
              expanding: false,
              loading: false,
              loadingMore: false,
              expansion: data.expansion,
              restaurants: [],
              groundedChips: [],
              activeDishChipId: null,
              effectiveRadiusMiles: params.radiusMiles,
              requestedRadiusMiles: params.radiusMiles,
              widenNotice: null,
              vibePicker: null,
              stats: null,
              hasMore: false,
              nextOffset: 0,
              checked: 0,
              total: 0,
              mockMode: data.mockMode,
              searchSource: data.mockMode ? 'mock' : 'live_pipeline',
              locationLabel: params.locationLabel ?? prev.locationLabel,
              isBayArea: params.isBayArea ?? prev.isBayArea,
              statusMessage: '',
              error: null,
            };
          });
          return;
        }

        if (
          !data.inIndexedCoverage &&
          data.expansion.queryType === 'vibe' &&
          suggested.length > 0
        ) {
          pendingVibeSearchIdRef.current = resolvedSearchId;
          trackClientEvent(
            'vibe_picker_shown',
            {
              suggestedCount: suggested.length,
              fromCache: data.fromCache,
            },
            resolvedSearchId,
          );
          setState((prev) => {
            if (prev.requestSeq !== reqId) return prev;
            return {
              ...prev,
              searchId: resolvedSearchId,
              expanding: false,
              loading: false,
              loadingMore: false,
              hasSearched: false,
              expansion: data.expansion,
              restaurants: [],
              groundedChips: [],
              activeDishChipId: null,
              widenNotice: null,
              stats: null,
              hasMore: false,
              nextOffset: 0,
              checked: 0,
              total: 0,
              requestedRadiusMiles: params.radiusMiles,
              effectiveRadiusMiles: params.radiusMiles,
              mockMode: data.mockMode,
              searchSource: data.mockMode ? 'mock' : 'live_pipeline',
              locationLabel: params.locationLabel ?? prev.locationLabel,
              isBayArea: params.isBayArea ?? prev.isBayArea,
              statusMessage: '',
              error: null,
              vibePicker: {
                expansion: data.expansion,
                selectedDishes: [suggested[0]],
                pendingParams: params,
                searchId: resolvedSearchId,
              },
            };
          });
          return;
        }

        // Exact dish, broad cuisine, or inside indexed coverage -> immediately start SSE search
        startStream(params, {
          refresh: false,
          offset: 0,
          append: false,
          searchId: resolvedSearchId,
          initialChipId: options.initialChipId ?? null,
          initialMockMode: data.mockMode,
          requestToken: token,
        });
      } catch (err) {
        if (
          controller.signal.aborted ||
          !requestCoordinatorRef.current.isCurrent(reqId)
        ) {
          return;
        }
        if (expandAbortRef.current === controller) {
          expandAbortRef.current = null;
        }
        // Graceful fallback: start direct stream if /api/expand failed
        console.warn('[useDishSearch] Expand step failed, streaming directly:', err);
        startStream(params, {
          refresh: false,
          offset: 0,
          append: false,
          searchId,
          initialChipId: options.initialChipId ?? null,
          requestToken: token,
        });
      }
    },
    [abortInFlightHydrations, startStream],
  );

  const selectDishChip = useCallback(
    (
      chipId: string | null,
      options?: { silent?: boolean; filteredCount?: number },
    ) => {
      const snapshot = stateRef.current;
      const nextId = snapshot.activeDishChipId === chipId ? null : chipId;
      const chip = chipId
        ? snapshot.groundedChips.find((c) => c.id === chipId)
        : null;
      if (!options?.silent) {
        trackClientEvent(
          'dish_chip_click',
          {
            chipId: nextId,
            label: chip?.label ?? 'All',
            active: nextId !== null,
            restaurantCount:
              typeof options?.filteredCount === 'number'
                ? options.filteredCount
                : (chip?.restaurantCount ?? snapshot.restaurants.length),
          },
          snapshot.searchId,
        );
      }
      setState((prev) => ({
        ...prev,
        activeDishChipId: prev.activeDishChipId === chipId ? null : chipId,
      }));
      if (nextId !== null) {
        const chipKeys: string[] = [];
        for (const r of snapshot.restaurants) {
          if (r.placesHydrated !== false || !r.indexerRestaurantKey) continue;
          const matchesChip =
            r.matchedDishes?.some((d) => d.clusterKey === nextId) ||
            Boolean(chip?.placeIds.includes(r.placeId));
          if (matchesChip) {
            chipKeys.push(r.indexerRestaurantKey);
          }
        }
        if (chipKeys.length > 0) {
          requestHydration(chipKeys);
        }
      }
    },
    [requestHydration],
  );

  const setDishChip = useCallback((chipId: string | null) => {
    setState((prev) => {
      if (!chipId) {
        return prev.activeDishChipId === null ? prev : { ...prev, activeDishChipId: null };
      }
      const matched = prev.groundedChips.find((c) => c.id === chipId) ?? null;
      const nextId = matched ? matched.id : null;
      return prev.activeDishChipId === nextId ? prev : { ...prev, activeDishChipId: nextId };
    });
  }, []);

  const cancelSearch = useCallback(
    (options?: CancelSearchOptions) => {
      closeStream();
      pendingChipIdRef.current = null;
      if (options?.clearResults) {
        pendingVibeSearchIdRef.current = null;
      }
      setState((prev) => applyCancelSearchState(prev, options));
    },
    [closeStream],
  );

  const resetSearch = useCallback(() => {
    closeStream();
    pendingChipIdRef.current = null;
    pendingVibeSearchIdRef.current = null;
    lastParamsRef.current = null;
    activeSearchIdRef.current = null;
    setState((prev) => ({
      ...INITIAL_STATE,
      mockMode: prev.mockMode,
    }));
  }, [closeStream]);

  const toggleVibeDish = useCallback((dish: string) => {
    setState((prev) => {
      if (!prev.vibePicker) return prev;
      const current = prev.vibePicker.selectedDishes;
      const exists = current.includes(dish);
      let next: string[];
      if (exists) {
        next = current.filter((d) => d !== dish);
      } else if (current.length >= MAX_SELECTED_DISHES) {
        return prev;
      } else {
        next = [...current, dish];
      }
      return {
        ...prev,
        vibePicker: {
          ...prev.vibePicker,
          selectedDishes: next,
        },
      };
    });
  }, []);

  const confirmVibeSelection = useCallback(
    (radiusOverride?: number) => {
      if (!state.vibePicker || state.vibePicker.selectedDishes.length === 0) return;
      const { pendingParams, selectedDishes, searchId } = state.vibePicker;
      const nextRadius = radiusOverride ?? pendingParams.radiusMiles;
      pendingVibeSearchIdRef.current = null;
      trackClientEvent(
        'vibe_picker_action',
        {
          action: 'confirm',
          selectedCount: selectedDishes.length,
          radiusChanged: nextRadius !== pendingParams.radiusMiles,
        },
        searchId,
      );
      startStream(
        {
          ...pendingParams,
          radiusMiles: nextRadius,
          dishes: selectedDishes,
        },
        {
          refresh: false,
          offset: 0,
          append: false,
          searchId,
          initialMockMode: state.mockMode,
        },
      );
    },
    [startStream, state.mockMode, state.vibePicker],
  );

  const searchVibeAsLiteral = useCallback(
    (radiusOverride?: number) => {
      if (!state.vibePicker) return;
      const { pendingParams, searchId } = state.vibePicker;
      const nextRadius = radiusOverride ?? pendingParams.radiusMiles;
      pendingVibeSearchIdRef.current = null;
      trackClientEvent(
        'vibe_picker_action',
        {
          action: 'literal',
          radiusChanged: nextRadius !== pendingParams.radiusMiles,
        },
        searchId,
      );
      startStream(
        {
          ...pendingParams,
          radiusMiles: nextRadius,
          dishes: undefined,
          literal: true,
        },
        {
          refresh: false,
          offset: 0,
          append: false,
          searchId,
          initialMockMode: state.mockMode,
        },
      );
    },
    [startStream, state.mockMode, state.vibePicker],
  );

  const refreshVibeIdeas = useCallback(
    (radiusOverride?: number) => {
      if (!state.vibePicker) return;
      const { pendingParams, searchId } = state.vibePicker;
      const nextRadius = radiusOverride ?? pendingParams.radiusMiles;
      pendingVibeSearchIdRef.current = null;
      trackClientEvent(
        'vibe_picker_action',
        {
          action: 'refresh',
          radiusChanged: nextRadius !== pendingParams.radiusMiles,
        },
        searchId,
      );
      void search(
        {
          ...pendingParams,
          radiusMiles: nextRadius,
        },
        { refreshExpand: true },
      );
    },
    [search, state.vibePicker],
  );

  const refreshLive = useCallback(
    (radiusOverride?: number) => {
      if (!lastParamsRef.current) return;
      const nextParams = resolveRefreshLiveParams(
        lastParamsRef.current,
        radiusOverride,
      );
      trackClientEvent(
        'refresh_live_click',
        {
          priorSource: state.searchSource,
          priorCount: state.restaurants.length,
          radiusMiles: nextParams.radiusMiles,
        },
        activeSearchIdRef.current,
      );
      startStream(nextParams, {
        refresh: true,
        offset: 0,
        append: false,
      });
    },
    [startStream, state.restaurants.length, state.searchSource],
  );

  const loadMore = useCallback(() => {
    if (!lastParamsRef.current || state.loadingMore || !state.hasMore) return;
    trackClientEvent(
      'load_more_click',
      {
        offset: state.nextOffset,
        effectiveRadiusMiles: state.effectiveRadiusMiles,
      },
      activeSearchIdRef.current,
    );
    startStream(
      {
        ...lastParamsRef.current,
        radiusMiles: state.effectiveRadiusMiles,
      },
      {
        refresh: false,
        offset: state.nextOffset,
        append: true,
      },
    );
  }, [
    startStream,
    state.effectiveRadiusMiles,
    state.hasMore,
    state.loadingMore,
    state.nextOffset,
  ]);

  return {
    state,
    search,
    cancelSearch,
    resetSearch,
    clearResults,
    selectDishChip,
    setDishChip,
    toggleVibeDish,
    confirmVibeSelection,
    searchVibeAsLiteral,
    refreshVibeIdeas,
    refreshLive,
    loadMore,
    requestHydration,
  };
}
