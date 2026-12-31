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

export interface ActiveSearchParams {
  query: string;
  dishes?: string[];
  literal?: boolean;
  lat: number;
  lng: number;
  radiusMiles: number;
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
}

export interface DishSearchState {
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
  searchId: string | null;
}

const INITIAL_STATE: DishSearchState = {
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
  searchId: null,
};

const MAX_SELECTED_DISHES = 3;

function createEphemeralId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Ephemeral in-memory per-tab session ID for 15s reformulation detection (never stored in cookies/localStorage)
const EPHEMERAL_TAB_SESSION_ID = createEphemeralId();

function isWithinLocalIndexBounds(
  lat: number,
  lng: number,
  status: LocalIndexStatus | null | undefined,
): boolean {
  if (!status?.enabled || !status.bounds) return false;
  const { minLat, maxLat, minLng, maxLng } = status.bounds;
  return lat >= minLat && lat <= maxLat && lng >= minLng && lng <= maxLng;
}

export function useDishSearch(localIndexStatus?: LocalIndexStatus | null) {
  const [state, setState] = useState<DishSearchState>(INITIAL_STATE);
  const eventSourceRef = useRef<EventSource | null>(null);
  const expandAbortRef = useRef<AbortController | null>(null);
  const lastParamsRef = useRef<ActiveSearchParams | null>(null);
  const lastSearchIdRef = useRef<string | null>(null);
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
      options: { refresh?: boolean; offset?: number; append?: boolean } = {},
    ) => {
      closeStream();
      lastParamsRef.current = params;

      const refresh = Boolean(options.refresh);
      const offset = options.offset ?? 0;
      const append = Boolean(options.append);
      const searchId = append
        ? lastSearchIdRef.current ?? createEphemeralId()
        : createEphemeralId();
      lastSearchIdRef.current = searchId;

      const labelText =
        params.dishes && params.dishes.length > 0
          ? params.dishes.join(', ')
          : params.query;

      setState((prev) => ({
        ...prev,
        expanding: false,
        loading: !append,
        loadingMore: append,
        error: null,
        vibePicker: null,
        hasSearched: true,
        searchId,
        ...(append
          ? {}
          : {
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
      url.searchParams.set('sid', searchId);
      url.searchParams.set('tsid', EPHEMERAL_TAB_SESSION_ID);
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
              setState((prev) => ({
                ...prev,
                expansion: event.expansion,
                mockMode: event.mockMode,
                searchSource: event.searchSource ?? prev.searchSource,
              }));
              break;
            case 'chips':
              setState((prev) => ({
                ...prev,
                groundedChips: event.chips,
                activeDishChipId: null,
              }));
              break;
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
              setState((prev) => ({
                ...prev,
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
      options: { refreshExpand?: boolean } = {},
    ) => {
      closeStream();
      lastParamsRef.current = params;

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
        startStream(params, { refresh: false, offset: 0, append: false });
        return;
      }

      const controller = new AbortController();
      expandAbortRef.current = controller;

      setState((prev) => ({
        ...prev,
        expanding: true,
        loading: false,
        loadingMore: false,
        error: null,
        vibePicker: null,
        searchSource: null,
        groundedChips: [],
        activeDishChipId: null,
        widenNotice: null,
        statusMessage: `Understanding "${params.query}"…`,
      }));

      try {
        const expandUrl = new URL('/api/expand', window.location.origin);
        expandUrl.searchParams.set('q', params.query);
        expandUrl.searchParams.set('lat', String(params.lat));
        expandUrl.searchParams.set('lng', String(params.lng));
        expandUrl.searchParams.set('radius', String(params.radiusMiles));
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
        const suggested = data.expansion.suggestedDishes ?? [];

        if (
          !data.inIndexedCoverage &&
          data.expansion.queryType === 'vibe' &&
          suggested.length > 0
        ) {
          setState((prev) => ({
            ...prev,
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
            },
          }));
          return;
        }

        // Exact dish, broad cuisine, or inside indexed coverage -> immediately start SSE search
        startStream(params, { refresh: false, offset: 0, append: false });
      } catch (err) {
        if (controller.signal.aborted) return;
        expandAbortRef.current = null;
        // Graceful fallback: start direct stream if /api/expand failed
        console.warn('[useDishSearch] Expand step failed, streaming directly:', err);
        startStream(params, { refresh: false, offset: 0, append: false });
      }
    },
    [closeStream, startStream],
  );

  const selectDishChip = useCallback((chipId: string | null) => {
    setState((prev) => ({
      ...prev,
      activeDishChipId: prev.activeDishChipId === chipId ? null : chipId,
    }));
  }, []);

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
      const { pendingParams, selectedDishes } = state.vibePicker;
      startStream(
        {
          ...pendingParams,
          radiusMiles: radiusOverride ?? pendingParams.radiusMiles,
          dishes: selectedDishes,
        },
        { refresh: false, offset: 0, append: false },
      );
    },
    [startStream, state.vibePicker],
  );

  const searchVibeAsLiteral = useCallback(
    (radiusOverride?: number) => {
      if (!state.vibePicker) return;
      const { pendingParams } = state.vibePicker;
      startStream(
        {
          ...pendingParams,
          radiusMiles: radiusOverride ?? pendingParams.radiusMiles,
          dishes: undefined,
          literal: true,
        },
        { refresh: false, offset: 0, append: false },
      );
    },
    [startStream, state.vibePicker],
  );

  const refreshVibeIdeas = useCallback(
    (radiusOverride?: number) => {
      if (!state.vibePicker) return;
      const { pendingParams } = state.vibePicker;
      void search(
        {
          ...pendingParams,
          radiusMiles: radiusOverride ?? pendingParams.radiusMiles,
        },
        { refreshExpand: true },
      );
    },
    [search, state.vibePicker],
  );

  const refreshLive = useCallback(() => {
    if (!lastParamsRef.current) return;
    startStream(lastParamsRef.current, {
      refresh: true,
      offset: 0,
      append: false,
    });
  }, [startStream]);

  const loadMore = useCallback(() => {
    if (!lastParamsRef.current || state.loadingMore || !state.hasMore) return;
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
    selectDishChip,
    toggleVibeDish,
    confirmVibeSelection,
    searchVibeAsLiteral,
    refreshVibeIdeas,
    refreshLive,
    loadMore,
  };
}
