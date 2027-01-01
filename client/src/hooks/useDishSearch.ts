import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DishExpansion,
  ExpandResponse,
  GroundedDishChip,
  LocalIndexStatus,
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types';
import {
  createClientSearchId,
  getTelemetrySessionId,
  trackClientEvent,
} from '../telemetry/telemetry';

export interface ActiveSearchParams {
  query: string;
  dishes?: string[];
  literal?: boolean;
  lat: number;
  lng: number;
  radiusMiles: number;
  presetId?: string | null;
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

export interface DishSearchState {
  searchId: string | null;
  expanding: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  expansion: DishExpansion | null;
  vibePicker: VibePickerState | null;
  mockMode: boolean;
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
}

const INITIAL_STATE: DishSearchState = {
  searchId: null,
  expanding: false,
  loading: false,
  loadingMore: false,
  error: null,
  expansion: null,
  vibePicker: null,
  mockMode: true,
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

export function useDishSearch(localIndexStatus?: LocalIndexStatus | null) {
  const [state, setState] = useState<DishSearchState>(INITIAL_STATE);
  const eventSourceRef = useRef<EventSource | null>(null);
  const expandAbortRef = useRef<AbortController | null>(null);
  const lastParamsRef = useRef<ActiveSearchParams | null>(null);
  const activeSearchIdRef = useRef<string | null>(null);
  const pendingVibeSearchIdRef = useRef<string | null>(null);
  const pendingChipIdRef = useRef<string | null>(null);
  const stateRef = useRef<DishSearchState>(INITIAL_STATE);
  stateRef.current = state;
  const localIndexStatusRef = useRef<LocalIndexStatus | null | undefined>(
    localIndexStatus,
  );
  localIndexStatusRef.current = localIndexStatus;

  const closeStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (expandAbortRef.current) {
      expandAbortRef.current.abort();
      expandAbortRef.current = null;
    }
  }, []);

  useEffect(() => closeStream, [closeStream]);

  const startStream = useCallback(
    (
      params: ActiveSearchParams,
      options: {
        refresh?: boolean;
        offset?: number;
        append?: boolean;
        searchId?: string;
        initialChipId?: string | null;
      } = {},
    ) => {
      closeStream();
      lastParamsRef.current = params;

      const refresh = Boolean(options.refresh);
      const offset = options.offset ?? 0;
      const append = Boolean(options.append);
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
          : params.query;

      setState((prev) => ({
        ...prev,
        searchId,
        expanding: false,
        loading: !append,
        loadingMore: append,
        error: null,
        vibePicker: null,
        hasSearched: true,
        ...(append
          ? {}
          : {
              expansion: null,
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

      es.onmessage = (msg) => {
        try {
          const event = JSON.parse(msg.data) as SearchSSEEvent;
          switch (event.type) {
            case 'expansion':
              if (!append && event.searchId) {
                activeSearchIdRef.current = event.searchId;
              }
              setState((prev) => ({
                ...prev,
                searchId: !append ? (event.searchId ?? prev.searchId) : prev.searchId,
                expansion: event.expansion,
                mockMode: event.mockMode,
                searchSource: event.searchSource ?? prev.searchSource,
              }));
              break;
            case 'chips': {
              const desiredChipId = pendingChipIdRef.current;
              pendingChipIdRef.current = null;
              const matchedChip = desiredChipId
                ? event.chips.find((c) => c.id === desiredChipId) ?? null
                : null;
              setState((prev) => ({
                ...prev,
                groundedChips: event.chips,
                activeDishChipId: matchedChip ? matchedChip.id : null,
              }));
              break;
            }
            case 'status':
              setState((prev) => ({
                ...prev,
                statusMessage: event.message,
                checked: event.checked,
                total: event.total,
                effectiveRadiusMiles: event.currentRadiusMiles,
              }));
              break;
            case 'widened':
              setState((prev) => ({
                ...prev,
                effectiveRadiusMiles: event.toMiles,
                widenNotice: {
                  fromMiles: prev.widenNotice?.fromMiles ?? event.fromMiles,
                  toMiles: event.toMiles,
                  reason: event.reason,
                },
              }));
              break;
            case 'restaurant':
              setState((prev) => {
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
                return { ...prev, restaurants: nextList };
              });
              break;
            case 'done':
              es.close();
              eventSourceRef.current = null;
              if (!append && event.searchId) {
                activeSearchIdRef.current = event.searchId;
              }
              setState((prev) => ({
                ...prev,
                searchId: !append ? (event.searchId ?? prev.searchId) : prev.searchId,
                loading: false,
                loadingMore: false,
                effectiveRadiusMiles: event.effectiveRadiusMiles,
                requestedRadiusMiles: event.requestedRadiusMiles,
                stats: event.stats,
                searchSource: event.stats.searchSource ?? prev.searchSource,
                hasMore: event.hasMore,
                nextOffset: event.nextOffset,
                statusMessage: '',
              }));
              break;
            case 'error':
              es.close();
              eventSourceRef.current = null;
              setState((prev) => ({
                ...prev,
                loading: false,
                loadingMore: false,
                error: event.message,
              }));
              break;
          }
        } catch {
          // ignore malformed heartbeat
        }
      };

      es.onerror = () => {
        es.close();
        eventSourceRef.current = null;
        const snapshot = stateRef.current;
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
    [closeStream],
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

      closeStream();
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
        });
        return;
      }

      const controller = new AbortController();
      expandAbortRef.current = controller;

      setState((prev) => ({
        ...prev,
        searchId,
        expanding: true,
        loading: false,
        loadingMore: false,
        error: null,
        expansion: null,
        vibePicker: null,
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
        statusMessage: `Understanding "${params.query}"…`,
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
        if (!res.ok) {
          throw new Error('Could not analyze query; falling back to direct search.');
        }
        const data = (await res.json()) as ExpandResponse;
        if (controller.signal.aborted) return;

        expandAbortRef.current = null;
        const resolvedSearchId = data.searchId ?? searchId;
        activeSearchIdRef.current = resolvedSearchId;
        const suggested = data.expansion.suggestedDishes ?? [];

        if (data.expansion.queryType === 'non_food') {
          setState((prev) => ({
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
            statusMessage: '',
            error: null,
          }));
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
          setState((prev) => ({
            ...prev,
            searchId: resolvedSearchId,
            expanding: false,
            loading: false,
            expansion: data.expansion,
            mockMode: data.mockMode,
            searchSource: data.mockMode ? 'mock' : 'live_pipeline',
            statusMessage: '',
            vibePicker: {
              expansion: data.expansion,
              selectedDishes: [suggested[0]],
              pendingParams: params,
              searchId: resolvedSearchId,
            },
          }));
          return;
        }

        // Exact dish, broad cuisine, or inside indexed coverage -> immediately start SSE search
        startStream(params, {
          refresh: false,
          offset: 0,
          append: false,
          searchId: resolvedSearchId,
          initialChipId: options.initialChipId ?? null,
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        expandAbortRef.current = null;
        // Graceful fallback: start direct stream if /api/expand failed
        console.warn('[useDishSearch] Expand step failed, streaming directly:', err);
        startStream(params, {
          refresh: false,
          offset: 0,
          append: false,
          searchId,
          initialChipId: options.initialChipId ?? null,
        });
      }
    },
    [closeStream, startStream],
  );

  const selectDishChip = useCallback((chipId: string | null) => {
    const snapshot = stateRef.current;
    const nextId = snapshot.activeDishChipId === chipId ? null : chipId;
    const chip = chipId
      ? snapshot.groundedChips.find((c) => c.id === chipId)
      : null;
    trackClientEvent(
      'dish_chip_click',
      {
        chipId: nextId,
        label: chip?.label ?? 'All',
        active: nextId !== null,
        restaurantCount: chip?.restaurantCount ?? snapshot.restaurants.length,
      },
      snapshot.searchId,
    );
    setState((prev) => ({
      ...prev,
      activeDishChipId: prev.activeDishChipId === chipId ? null : chipId,
    }));
  }, []);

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
        { refresh: false, offset: 0, append: false, searchId },
      );
    },
    [startStream, state.vibePicker],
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
        { refresh: false, offset: 0, append: false, searchId },
      );
    },
    [startStream, state.vibePicker],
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

  const refreshLive = useCallback(() => {
    if (!lastParamsRef.current) return;
    trackClientEvent(
      'refresh_live_click',
      {
        priorSource: state.searchSource,
        priorCount: state.restaurants.length,
      },
      activeSearchIdRef.current,
    );
    startStream(lastParamsRef.current, {
      refresh: true,
      offset: 0,
      append: false,
    });
  }, [startStream, state.restaurants.length, state.searchSource]);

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
    selectDishChip,
    setDishChip,
    toggleVibeDish,
    confirmVibeSelection,
    searchVibeAsLiteral,
    refreshVibeIdeas,
    refreshLive,
    loadMore,
  };
}
