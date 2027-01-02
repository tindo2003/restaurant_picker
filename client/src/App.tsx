import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BayAreaPreset,
  GeocodeResult,
  LocalIndexStatus,
  VerifiedRestaurant,
} from '../../shared/types';
import { resolveRestaurantOpenState } from '../../shared/hours';
import { compareRestaurants } from '../../shared/sortRestaurants';
import { FilterBar, type FilterState } from './components/FilterBar';
import { MapView } from './components/MapView';
import { ProgressBanner } from './components/ProgressBanner';
import { ResultList } from './components/ResultList';
import { SearchBar } from './components/SearchBar';
import { useDishSearch } from './hooks/useDishSearch';
import { createClientSearchId, trackClientEvent } from './telemetry/telemetry';
import {
  bindHealthRefreshLifecycle,
  createHealthRefresher,
} from './utils/healthRefresh';
import {
  clampRadiusMiles,
  reconcileServerRadius,
  shouldAutoResearchOnRadiusCommit,
} from './utils/radiusSync';
import {
  getPrioritizedUnhydratedKeys,
  needsPlacesFilterHydration,
  passesMinRatingWithPendingHydration,
} from './utils/placesHydration';

const DEFAULT_PRESETS: BayAreaPreset[] = [
  { id: 'san-jose', label: 'San Jose, CA', shortLabel: 'San Jose', lat: 37.3382, lng: -121.8863 },
  { id: 'santa-clara', label: 'Santa Clara, CA', shortLabel: 'Santa Clara', lat: 37.3541, lng: -121.9552 },
  { id: 'milpitas', label: 'Milpitas, CA', shortLabel: 'Milpitas', lat: 37.4323, lng: -121.8996 },
  { id: 'sunnyvale', label: 'Sunnyvale, CA', shortLabel: 'Sunnyvale', lat: 37.3688, lng: -122.0363 },
  { id: 'mountain-view', label: 'Mountain View, CA', shortLabel: 'Mountain View', lat: 37.3861, lng: -122.0839 },
  { id: 'palo-alto', label: 'Palo Alto, CA', shortLabel: 'Palo Alto', lat: 37.4419, lng: -122.143 },
  { id: 'san-mateo', label: 'San Mateo, CA', shortLabel: 'San Mateo', lat: 37.563, lng: -122.3255 },
  { id: 'san-francisco', label: 'San Francisco, CA', shortLabel: 'San Francisco', lat: 37.7749, lng: -122.4194 },
  { id: 'oakland', label: 'Oakland, CA', shortLabel: 'Oakland', lat: 37.8044, lng: -122.2712 },
];

export function App() {
  const [presets, setPresets] = useState<BayAreaPreset[]>(DEFAULT_PRESETS);
  const [query, setQuery] = useState('súp cua');
  const [locationText, setLocationText] = useState('San Jose, CA');
  const [coords, setCoords] = useState({ lat: 37.3382, lng: -121.8863 });
  const [activePresetId, setActivePresetId] = useState<string | null>('san-jose');
  const [radiusMiles, setRadiusMiles] = useState(5);
  const [locatingGps, setLocatingGps] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [showUnverified, setShowUnverified] = useState(false);
  const [mobileView, setMobileView] = useState<'list' | 'map'>('list');
  const [serverMockMode, setServerMockMode] = useState(true);
  const [localIndexStatus, setLocalIndexStatus] =
    useState<LocalIndexStatus | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [filters, setFilters] = useState<FilterState>({
    openNow: false,
    confirmedOnly: false,
    price: 'all',
    minRating: 0,
    sortBy: 'best',
  });

  const handleHydrationSelectionSync = useCallback(
    (placeIdRemap: Map<string, string>, removedPlaceIds: Set<string>) => {
      setSelectedPlaceId((prev) => {
        if (!prev) return null;
        if (removedPlaceIds.has(prev)) return null;
        return placeIdRemap.get(prev) ?? prev;
      });
    },
    [],
  );

  const {
    state,
    search,
    selectDishChip,
    toggleVibeDish,
    confirmVibeSelection,
    searchVibeAsLiteral,
    refreshVibeIdeas,
    refreshLive,
    loadMore,
    requestHydration,
  } = useDishSearch(localIndexStatus, {
    onHydrationSelectionSync: handleHydrationSelectionSync,
  });

  const isDraggingRadiusRef = useRef(false);
  const radiusDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncedAutoWidenRadiusRef = useRef<number | null>(null);
  const lastAppliedWidenKeyRef = useRef<string | null>(null);
  const latestRadiusMilesRef = useRef(radiusMiles);
  latestRadiusMilesRef.current = radiusMiles;

  useEffect(() => {
    return () => {
      if (radiusDebounceRef.current) {
        clearTimeout(radiusDebounceRef.current);
      }
    };
  }, []);

  useEffect(() => {
    fetch('/api/presets')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { presets?: BayAreaPreset[] } | null) => {
        if (data?.presets && data.presets.length > 0) setPresets(data.presets);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const refresher = createHealthRefresher({
      onUpdate: (update) => {
        if (typeof update.mockMode === 'boolean') {
          setServerMockMode(update.mockMode);
        }
        if (update.localIndex) {
          setLocalIndexStatus(update.localIndex);
        }
      },
    });
    return bindHealthRefreshLifecycle(refresher);
  }, []);

  useEffect(() => {
    const refreshNow = () => setNowMs(Date.now());
    const intervalId = window.setInterval(refreshNow, 60_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshNow();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const executeSearch = useCallback(
    async (
      overrideQuery?: string,
      overrideCoords?: { lat: number; lng: number },
      overridePresetId?: string | null,
      overrideSearchId?: string,
      overrideRadiusMiles?: number,
    ) => {
      const q = (overrideQuery ?? query).trim();
      if (!q) return;
      if (radiusDebounceRef.current) {
        clearTimeout(radiusDebounceRef.current);
        radiusDebounceRef.current = null;
      }
      syncedAutoWidenRadiusRef.current = null;
      setGeoError(null);
      setSelectedPlaceId(null);
      setShowUnverified(false);

      const targetRadius =
        overrideRadiusMiles !== undefined
          ? clampRadiusMiles(overrideRadiusMiles)
          : radiusMiles;
      const nextSearchId = overrideSearchId ?? createClientSearchId();
      let targetCoords = overrideCoords ?? coords;
      const effectivePresetId =
        overridePresetId !== undefined ? overridePresetId : activePresetId;

      if (!overrideCoords && !effectivePresetId && locationText.trim()) {
        try {
          const res = await fetch(
            `/api/geocode?q=${encodeURIComponent(locationText.trim())}`,
          );
          if (!res.ok) {
            trackClientEvent('location_method', { method: 'geocode', status: 'error' }, null);
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            setGeoError(
              err.error || `Could not locate "${locationText}". Pick a Bay Area city or enter a valid address.`,
            );
            return;
          }
          const geo = (await res.json()) as GeocodeResult;
          trackClientEvent('location_method', { method: 'geocode', status: 'ok', isBayArea: geo.isBayArea }, nextSearchId);
          targetCoords = { lat: geo.lat, lng: geo.lng };
          setCoords(targetCoords);
          setLocationText(geo.displayName);
        } catch {
          trackClientEvent('location_method', { method: 'geocode', status: 'error' }, null);
          setGeoError('Location lookup failed. Check your connection and try again.');
          return;
        }
      }

      search(
        {
          query: q,
          lat: targetCoords.lat,
          lng: targetCoords.lng,
          radiusMiles: targetRadius,
          presetId: effectivePresetId,
        },
        { searchId: nextSearchId },
      );
    },
    [activePresetId, coords, locationText, query, radiusMiles, search],
  );

  // Sync slider value at most once per server auto-widen transition so slider, map circle,
  // FilterBar, and mobile tab agree without ever snapping back subsequent user keyboard/drag edits.
  useEffect(() => {
    if (!state.hasSearched) {
      lastAppliedWidenKeyRef.current = null;
      return;
    }

    const reconciled = reconcileServerRadius({
      currentSliderMiles: latestRadiusMilesRef.current,
      hasSearched: state.hasSearched,
      hasVibePicker: Boolean(state.vibePicker),
      serverRequestedMiles: state.requestedRadiusMiles,
      serverEffectiveMiles: state.effectiveRadiusMiles,
      widenNotice: state.widenNotice,
      isDraggingSlider: isDraggingRadiusRef.current,
      searchId: state.searchId,
      lastAppliedWidenKey: lastAppliedWidenKeyRef.current,
    });

    if (reconciled.widenKey === null) {
      lastAppliedWidenKeyRef.current = null;
      return;
    }

    if (reconciled.syncedFromAutoWiden) {
      if (radiusDebounceRef.current) {
        clearTimeout(radiusDebounceRef.current);
        radiusDebounceRef.current = null;
      }
      lastAppliedWidenKeyRef.current = reconciled.widenKey;
      syncedAutoWidenRadiusRef.current = reconciled.nextSliderMiles;
      latestRadiusMilesRef.current = reconciled.nextSliderMiles;
      setRadiusMiles(reconciled.nextSliderMiles);
    } else if (!isDraggingRadiusRef.current) {
      lastAppliedWidenKeyRef.current = reconciled.widenKey;
    }
  }, [
    state.effectiveRadiusMiles,
    state.hasSearched,
    state.requestedRadiusMiles,
    state.searchId,
    state.vibePicker,
    state.widenNotice,
  ]);

  const handleRadiusDragStart = useCallback(() => {
    isDraggingRadiusRef.current = true;
    if (radiusDebounceRef.current) {
      clearTimeout(radiusDebounceRef.current);
      radiusDebounceRef.current = null;
    }
  }, []);

  const handleRadiusDragCancel = useCallback(() => {
    isDraggingRadiusRef.current = false;
  }, []);

  const handleRadiusCommit = useCallback(
    (nextMiles: number) => {
      if (!isDraggingRadiusRef.current) return;
      isDraggingRadiusRef.current = false;
      if (radiusDebounceRef.current) {
        clearTimeout(radiusDebounceRef.current);
        radiusDebounceRef.current = null;
      }
      const clamped = clampRadiusMiles(nextMiles);
      if (
        shouldAutoResearchOnRadiusCommit({
          hasSearched: state.hasSearched,
          hasVibePicker: Boolean(state.vibePicker),
          query,
          nextRadiusMiles: clamped,
          activeEffectiveRadiusMiles: state.effectiveRadiusMiles,
          syncedFromServerRadiusMiles: syncedAutoWidenRadiusRef.current,
        })
      ) {
        void executeSearch(undefined, undefined, undefined, undefined, clamped);
      }
    },
    [
      executeSearch,
      query,
      state.effectiveRadiusMiles,
      state.hasSearched,
      state.vibePicker,
    ],
  );

  const handleRadiusChange = useCallback(
    (nextMiles: number) => {
      const clamped = clampRadiusMiles(nextMiles);
      syncedAutoWidenRadiusRef.current = null;
      setRadiusMiles(clamped);

      if (isDraggingRadiusRef.current) {
        return;
      }
      if (radiusDebounceRef.current) {
        clearTimeout(radiusDebounceRef.current);
        radiusDebounceRef.current = null;
      }
      if (
        shouldAutoResearchOnRadiusCommit({
          hasSearched: state.hasSearched,
          hasVibePicker: Boolean(state.vibePicker),
          query,
          nextRadiusMiles: clamped,
          activeEffectiveRadiusMiles: state.effectiveRadiusMiles,
          syncedFromServerRadiusMiles: syncedAutoWidenRadiusRef.current,
        })
      ) {
        radiusDebounceRef.current = setTimeout(() => {
          radiusDebounceRef.current = null;
          void executeSearch(undefined, undefined, undefined, undefined, clamped);
        }, 320);
      }
    },
    [
      executeSearch,
      query,
      state.effectiveRadiusMiles,
      state.hasSearched,
      state.vibePicker,
    ],
  );

  const handleSelectPreset = useCallback(
    (preset: BayAreaPreset) => {
      setActivePresetId(preset.id);
      setLocationText(preset.label);
      setCoords({ lat: preset.lat, lng: preset.lng });
      setGeoError(null);
      const nextSearchId = query.trim() ? createClientSearchId() : null;
      trackClientEvent('location_method', { method: 'preset', presetId: preset.id, status: 'ok' }, nextSearchId);
      if (query.trim() && nextSearchId) {
        void executeSearch(query, { lat: preset.lat, lng: preset.lng }, preset.id, nextSearchId);
      }
    },
    [executeSearch, query],
  );

  const handleUseMyLocation = useCallback(() => {
    if (!navigator.geolocation) {
      trackClientEvent('location_method', { method: 'gps', status: 'unavailable' }, null);
      setGeoError('Browser geolocation is unavailable. Enter a Bay Area city or address.');
      return;
    }
    setLocatingGps(true);
    setGeoError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const nextCoords = {
          lat: Number(pos.coords.latitude.toFixed(5)),
          lng: Number(pos.coords.longitude.toFixed(5)),
        };
        setCoords(nextCoords);
        setActivePresetId('gps');
        setLocationText(`My Location (${nextCoords.lat}, ${nextCoords.lng})`);
        setLocatingGps(false);
        const nextSearchId = query.trim() ? createClientSearchId() : null;
        trackClientEvent('location_method', { method: 'gps', status: 'ok' }, nextSearchId);
        if (query.trim() && nextSearchId) {
          void executeSearch(query, nextCoords, 'gps', nextSearchId);
        }
      },
      () => {
        setLocatingGps(false);
        trackClientEvent('location_method', { method: 'gps', status: 'error' }, null);
        setGeoError('Could not access GPS location. Choose a Bay Area city or type your address.');
      },
      { enableHighAccuracy: false, timeout: 7000 },
    );
  }, [executeSearch, query]);

  const { verified, similar, unverified, mapRestaurants, totalGroundedCount } =
    useMemo(() => {
      const activeChip = state.activeDishChipId
        ? state.groundedChips.find((c) => c.id === state.activeDishChipId) ?? null
        : null;

      const passesDishChip = (r: VerifiedRestaurant) => {
        if (!state.activeDishChipId) return true;
        if (
          r.matchedDishes?.some((d) => d.clusterKey === state.activeDishChipId)
        ) {
          return true;
        }
        return Boolean(activeChip?.placeIds.includes(r.placeId));
      };

      const passesCommonFilters = (r: VerifiedRestaurant) => {
        if (filters.openNow && resolveRestaurantOpenState(r, nowMs).isOpenNow !== true) {
          return false;
        }
        if (filters.price !== 'all' && r.priceLevel !== filters.price) return false;
        if (
          !passesMinRatingWithPendingHydration(
            r,
            filters.minRating,
            state.attemptedKeys,
            state.hydratingKeys,
          )
        ) {
          return false;
        }
        return true;
      };

      const sortFn = (a: VerifiedRestaurant, b: VerifiedRestaurant) =>
        compareRestaurants(a, b, filters.sortBy, state.searchSource);

      const verifiedBeforeChip = state.restaurants
        .filter((r) => {
          if (filters.confirmedOnly) return r.evidence.tier === 'confirmed_menu';
          return (
            r.evidence.tier === 'confirmed_menu' ||
            r.evidence.tier === 'mentioned'
          );
        })
        .filter(passesCommonFilters);

      const verifiedList = verifiedBeforeChip
        .filter(passesDishChip)
        .sort(sortFn);

      const similarBeforeChip = state.restaurants
        .filter((r) => r.evidence.tier === 'similar_dish')
        .filter(passesCommonFilters);

      const similarList = similarBeforeChip
        .filter(passesDishChip)
        .sort(sortFn);

      const unverifiedList = state.restaurants
        .filter((r) => r.evidence.tier === 'cuisine_only')
        .filter(passesCommonFilters)
        .sort((a, b) => a.distanceMiles - b.distanceMiles);

      const pins: VerifiedRestaurant[] = [
        ...verifiedList,
        ...similarList,
        ...(showUnverified ? unverifiedList : []),
      ];

      return {
        verified: verifiedList,
        similar: similarList,
        unverified: unverifiedList,
        mapRestaurants: pins,
        totalGroundedCount:
          verifiedBeforeChip.length > 0
            ? verifiedBeforeChip.length
            : similarBeforeChip.length,
      };
    }, [
      filters,
      nowMs,
      showUnverified,
      state.activeDishChipId,
      state.attemptedKeys,
      state.groundedChips,
      state.hydratingKeys,
      state.restaurants,
      state.searchSource,
    ]);

  // Trigger (d): Hydrate unhydrated restaurants when Places-dependent filters/sort are active
  // (also handles filters carried over from a prior search once the new search finishes loading).
  useEffect(() => {
    if (state.loading || !state.searchId || state.restaurants.length === 0) return;
    if (!needsPlacesFilterHydration(filters)) return;
    const keysToHydrate = getPrioritizedUnhydratedKeys(
      state.restaurants,
      state.attemptedKeys,
      state.hydratingKeys,
    );
    if (keysToHydrate.length > 0) {
      requestHydration(keysToHydrate);
    }
  }, [
    filters,
    requestHydration,
    state.attemptedKeys,
    state.hydratingKeys,
    state.loading,
    state.restaurants,
    state.searchId,
  ]);

  const handleSelectPlaceFromSource = useCallback(
    (placeId: string, source: 'card' | 'map_pin') => {
      setSelectedPlaceId(placeId);
      const displayed = [...verified, ...similar, ...unverified];
      const idx = displayed.findIndex((r) => r.placeId === placeId);
      const target = idx >= 0 ? displayed[idx] : null;
      if (target?.placesHydrated === false && target.indexerRestaurantKey) {
        requestHydration([target.indexerRestaurantKey]);
      }
      trackClientEvent(
        'card_select',
        {
          source,
          placeId,
          rank: idx >= 0 ? idx + 1 : null,
          tier: target?.evidence.tier ?? null,
        },
        state.searchId,
      );
      const cardEl = document.getElementById(`card-${placeId}`);
      if (cardEl) {
        cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    },
    [requestHydration, similar, state.searchId, unverified, verified],
  );

  const handleFiltersChange = useCallback(
    (next: FilterState) => {
      let changedKey: keyof FilterState = 'sortBy';
      for (const k of [
        'openNow',
        'confirmedOnly',
        'price',
        'minRating',
        'sortBy',
      ] as const) {
        if (next[k] !== filters[k]) {
          changedKey = k;
          break;
        }
      }
      const remainingCount = state.restaurants.filter((r) => {
        if (next.confirmedOnly && r.evidence.tier !== 'confirmed_menu') return false;
        if (
          !next.confirmedOnly &&
          r.evidence.tier !== 'confirmed_menu' &&
          r.evidence.tier !== 'mentioned'
        ) {
          return false;
        }
        if (next.openNow && resolveRestaurantOpenState(r, nowMs).isOpenNow !== true) {
          return false;
        }
        if (next.price !== 'all' && r.priceLevel !== next.price) return false;
        if (
          !passesMinRatingWithPendingHydration(
            r,
            next.minRating,
            state.attemptedKeys,
            state.hydratingKeys,
          )
        ) {
          return false;
        }
        return true;
      }).length;

      trackClientEvent(
        'filter_change',
        {
          filter: changedKey,
          value: next[changedKey],
          remainingCount,
        },
        state.searchId,
      );
      setFilters(next);
    },
    [
      filters,
      nowMs,
      state.attemptedKeys,
      state.hydratingKeys,
      state.restaurants,
      state.searchId,
    ],
  );

  const effectiveRadius =
    state.hasSearched && !state.vibePicker
      ? state.effectiveRadiusMiles
      : radiusMiles;

  return (
    <div className="app-shell">
      <SearchBar
        query={query}
        onQueryChange={setQuery}
        locationText={locationText}
        onLocationTextChange={(val) => {
          setLocationText(val);
          setActivePresetId(null);
        }}
        activePresetId={activePresetId}
        presets={presets}
        onSelectPreset={handleSelectPreset}
        onUseMyLocation={handleUseMyLocation}
        locatingGps={locatingGps}
        radiusMiles={radiusMiles}
        onRadiusChange={handleRadiusChange}
        onRadiusDragStart={handleRadiusDragStart}
        onRadiusCommit={handleRadiusCommit}
        onRadiusDragCancel={handleRadiusDragCancel}
        widenNotice={state.hasSearched && !state.vibePicker ? state.widenNotice : null}
        onSubmit={(overrideQ) => {
          void executeSearch(overrideQ);
        }}
        loading={state.expanding || state.loading}
        mockMode={state.hasSearched || Boolean(state.vibePicker) ? state.mockMode : serverMockMode}
        searchSource={state.hasSearched && !state.vibePicker ? state.searchSource : null}
        expansion={state.expansion}
        hasSearched={state.hasSearched}
      />

      <div className="mobile-toggle-bar" role="tablist" aria-label="View mode">
        <button
          type="button"
          className={`mobile-tab-btn ${mobileView === 'list' ? 'active' : ''}`}
          onClick={() => {
            setMobileView('list');
            trackClientEvent('mobile_tab_switch', { tab: 'list' }, state.searchId);
          }}
        >
          Dishes ({verified.length})
        </button>
        <button
          type="button"
          className={`mobile-tab-btn ${mobileView === 'map' ? 'active' : ''}`}
          onClick={() => {
            setMobileView('map');
            trackClientEvent('mobile_tab_switch', { tab: 'map' }, state.searchId);
          }}
        >
          Map ({effectiveRadius} mi)
        </button>
      </div>

      <main className={`zine-ledger mobile-show-${mobileView}`}>
        <aside className="map-side">
          <MapView
            centerLat={coords.lat}
            centerLng={coords.lng}
            locationLabel={locationText}
            radiusMiles={effectiveRadius}
            restaurants={mapRestaurants}
            selectedPlaceId={selectedPlaceId}
            onSelectPlace={(placeId) => handleSelectPlaceFromSource(placeId, 'map_pin')}
            mobileView={mobileView}
          />
        </aside>

        <section className="clippings-side" aria-label="Verified dish matches">
          <ProgressBanner
            expansion={state.expansion}
            vibePicker={state.vibePicker}
            widenNotice={state.widenNotice}
            expanding={state.expanding}
            loading={state.loading}
            loadingMore={state.loadingMore}
            statusMessage={state.statusMessage}
            checked={state.checked}
            total={state.total}
            error={geoError || state.error}
            onToggleVibeDish={toggleVibeDish}
            onConfirmVibeSelection={() => confirmVibeSelection(radiusMiles)}
            onSearchVibeAsLiteral={() => searchVibeAsLiteral(radiusMiles)}
            onRefreshVibeIdeas={() => refreshVibeIdeas(radiusMiles)}
          />

          {state.hasSearched &&
            !state.vibePicker &&
            state.expansion?.queryType !== 'non_food' && (
            <FilterBar
              filters={filters}
              onChange={handleFiltersChange}
              verifiedCount={verified.length}
              effectiveRadiusMiles={effectiveRadius}
              widenNotice={state.widenNotice}
              onRefreshLive={() => refreshLive(radiusMiles)}
              loading={state.loading || state.loadingMore}
              showRefresh={state.hasSearched}
              groundedChips={state.groundedChips}
              activeDishChipId={state.activeDishChipId}
              totalGroundedCount={totalGroundedCount}
              onSelectDishChip={selectDishChip}
              isHydratingPlaces={state.hydratingKeys.size > 0}
            />
          )}

          {!state.vibePicker && (
            <ResultList
              verified={verified}
              similar={similar}
              unverified={unverified}
              expansion={state.expansion}
              selectedPlaceId={selectedPlaceId}
              activeDishChipId={state.activeDishChipId}
              searchId={state.searchId}
              hydratingKeys={state.hydratingKeys}
              onHydrateKeys={requestHydration}
              onSelectPlace={(placeId) => handleSelectPlaceFromSource(placeId, 'card')}
              showUnverified={showUnverified}
              onToggleUnverified={() => {
                const next = !showUnverified;
                setShowUnverified(next);
                trackClientEvent(
                  'unverified_toggle',
                  { expanded: next, unverifiedCount: unverified.length },
                  state.searchId,
                );
              }}
              hasMore={state.hasMore}
              remainingUnchecked={state.stats?.remainingUnchecked ?? 0}
              loading={state.loading}
              loadingMore={state.loadingMore}
              hasSearched={state.hasSearched}
              nowMs={nowMs}
              onLoadMore={loadMore}
            />
          )}
        </section>
      </main>
    </div>
  );
}
