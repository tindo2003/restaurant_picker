import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DishExpansion,
  ExpandResponse,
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
  expanding: false,
  loading: false,
  loadingMore: false,
  error: null,
  expansion: null,
  vibePicker: null,
  mockMode: true,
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

const MAX_SELECTED_DISHES = 3;

export function useDishSearch() {
  const [state, setState] = useState<DishSearchState>(INITIAL_STATE);
  const eventSourceRef = useRef<EventSource | null>(null);
  const expandAbortRef = useRef<AbortController | null>(null);
  const lastParamsRef = useRef<ActiveSearchParams | null>(null);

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
        ...(append
          ? {}
          : {
              restaurants: [],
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
   * Two-step entry point:
   * 1. Calls fast `GET /api/expand` (~1s).
   * 2. If `vibe` with suggested dishes, pauses on the interactive dish picker (zero Places/grounding spend).
   * 3. If `dish` or `cuisine` (or forced literal), immediately starts `/api/search` SSE.
   */
  const search = useCallback(
    async (
      params: ActiveSearchParams,
      options: { refreshExpand?: boolean } = {},
    ) => {
      closeStream();
      lastParamsRef.current = params;

      if (params.literal || (params.dishes && params.dishes.length > 0)) {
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
        widenNotice: null,
        statusMessage: `Understanding "${params.query}"…`,
      }));

      try {
        const expandUrl = new URL('/api/expand', window.location.origin);
        expandUrl.searchParams.set('q', params.query);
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

        if (data.expansion.queryType === 'vibe' && suggested.length > 0) {
          setState((prev) => ({
            ...prev,
            expanding: false,
            loading: false,
            expansion: data.expansion,
            mockMode: data.mockMode,
            statusMessage: '',
            vibePicker: {
              expansion: data.expansion,
              selectedDishes: [suggested[0]],
              pendingParams: params,
            },
          }));
          return;
        }

        // Exact dish or broad cuisine -> immediately start SSE search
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

  const confirmVibeSelection = useCallback(() => {
    if (!state.vibePicker || state.vibePicker.selectedDishes.length === 0) return;
    const { pendingParams, selectedDishes } = state.vibePicker;
    startStream(
      {
        ...pendingParams,
        dishes: selectedDishes,
      },
      { refresh: false, offset: 0, append: false },
    );
  }, [startStream, state.vibePicker]);

  const searchVibeAsLiteral = useCallback(() => {
    if (!state.vibePicker) return;
    const { pendingParams } = state.vibePicker;
    startStream(
      {
        ...pendingParams,
        dishes: undefined,
        literal: true,
      },
      { refresh: false, offset: 0, append: false },
    );
  }, [startStream, state.vibePicker]);

  const refreshVibeIdeas = useCallback(() => {
    if (!state.vibePicker) return;
    void search(state.vibePicker.pendingParams, { refreshExpand: true });
  }, [search, state.vibePicker]);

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
    toggleVibeDish,
    confirmVibeSelection,
    searchVibeAsLiteral,
    refreshVibeIdeas,
    refreshLive,
    loadMore,
  };
}
