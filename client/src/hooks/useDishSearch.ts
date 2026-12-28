import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DishExpansion,
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types';

export interface ActiveSearchParams {
  query: string;
  lat: number;
  lng: number;
  radiusMiles: number;
}

export interface WidenNotice {
  fromMiles: number;
  toMiles: number;
  reason: string;
}

export interface DishSearchState {
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  expansion: DishExpansion | null;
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
  loading: false,
  loadingMore: false,
  error: null,
  expansion: null,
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

export function useDishSearch() {
  const [state, setState] = useState<DishSearchState>(INITIAL_STATE);
  const eventSourceRef = useRef<EventSource | null>(null);
  const lastParamsRef = useRef<ActiveSearchParams | null>(null);

  const closeStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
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

      setState((prev) => ({
        ...prev,
        loading: !append,
        loadingMore: append,
        error: null,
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
              statusMessage: `Searching for "${params.query}" within ${params.radiusMiles} mi…`,
            }),
      }));

      const url = new URL('/api/search', window.location.origin);
      url.searchParams.set('q', params.query);
      url.searchParams.set('lat', String(params.lat));
      url.searchParams.set('lng', String(params.lng));
      url.searchParams.set('radius', String(params.radiusMiles));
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
            error: 'Connection to local search server was interrupted. Make sure the backend is running.',
          };
        });
      };
    },
    [closeStream],
  );

  const search = useCallback(
    (params: ActiveSearchParams) => {
      startStream(params, { refresh: false, offset: 0, append: false });
    },
    [startStream],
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
  }, [startStream, state.effectiveRadiusMiles, state.hasMore, state.loadingMore, state.nextOffset]);

  return {
    state,
    search,
    refreshLive,
    loadMore,
  };
}
