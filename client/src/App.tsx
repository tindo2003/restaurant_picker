import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BayAreaPreset,
  GeocodeResult,
  LocalIndexStatus,
} from '../../shared/types';
import { FilterBar } from './components/FilterBar';
import { MapView } from './components/MapView';
import { ProgressBanner } from './components/ProgressBanner';
import { ResultList } from './components/ResultList';
import { SearchBar } from './components/SearchBar';
import { useDishSearch } from './hooks/useDishSearch';
import { createClientSearchId, trackClientEvent } from './telemetry/telemetry';
import {
  DEFAULT_FILTERS,
  filterRestaurantResults,
  resetNarrowingFilters,
  type FilterState,
} from './utils/filterResults';
import {
  bindHealthRefreshLifecycle,
  createHealthRefresher,
} from './utils/healthRefresh';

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

  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);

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
  } = useDishSearch(localIndexStatus);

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

  const executeSearch = useCallback(
    async (
      overrideQuery?: string,
      overrideCoords?: { lat: number; lng: number },
      overridePresetId?: string | null,
      overrideSearchId?: string,
    ) => {
      const q = (overrideQuery ?? query).trim();
      if (!q) return;
      setGeoError(null);
      setSelectedPlaceId(null);
      setShowUnverified(false);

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

      setFilters((prev) => resetNarrowingFilters(prev));

      search(
        {
          query: q,
          lat: targetCoords.lat,
          lng: targetCoords.lng,
          radiusMiles,
          presetId: effectivePresetId,
        },
        { searchId: nextSearchId },
      );
    },
    [activePresetId, coords, locationText, query, radiusMiles, search],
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

  const filteredResults = useMemo(
    () =>
      filterRestaurantResults({
        restaurants: state.restaurants,
        filters,
        groundedChips: state.groundedChips,
        activeDishChipId: state.activeDishChipId,
        searchSource: state.searchSource,
        showUnverified,
      }),
    [
      filters,
      showUnverified,
      state.activeDishChipId,
      state.groundedChips,
      state.restaurants,
      state.searchSource,
    ],
  );

  const {
    verified,
    similar,
    unverified,
    mapRestaurants,
    groundedChipsWithCounts,
    totalGroundedCount,
    unfilteredVerifiedCount,
    unfilteredSimilarCount,
    unfilteredMatchCount,
    shownMatchCount,
    hiddenUnverifiedCount,
    activeFilterCount,
    activeFilterLabels,
    isFilterEmpty,
  } = filteredResults;

  const handleSelectPlaceFromSource = useCallback(
    (placeId: string, source: 'card' | 'map_pin') => {
      setSelectedPlaceId(placeId);
      const displayed = [...verified, ...similar, ...unverified];
      const idx = displayed.findIndex((r) => r.placeId === placeId);
      const target = idx >= 0 ? displayed[idx] : null;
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
    [similar, state.searchId, unverified, verified],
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

      const preview = filterRestaurantResults({
        restaurants: state.restaurants,
        filters: next,
        groundedChips: state.groundedChips,
        activeDishChipId: state.activeDishChipId,
        searchSource: state.searchSource,
        showUnverified,
      });

      trackClientEvent(
        'filter_change',
        {
          filter: changedKey,
          value: next[changedKey],
          remainingCount: preview.shownMatchCount,
        },
        state.searchId,
      );
      setFilters(next);
    },
    [
      filters,
      showUnverified,
      state.activeDishChipId,
      state.groundedChips,
      state.restaurants,
      state.searchId,
      state.searchSource,
    ],
  );

  const handleResetFilters = useCallback(() => {
    const nextFilters = resetNarrowingFilters(filters);
    const preview = filterRestaurantResults({
      restaurants: state.restaurants,
      filters: nextFilters,
      groundedChips: state.groundedChips,
      activeDishChipId: null,
      searchSource: state.searchSource,
      showUnverified,
    });

    trackClientEvent(
      'filter_change',
      {
        filter: 'reset_all',
        value: true,
        clearedCount: activeFilterCount,
        remainingCount: preview.shownMatchCount,
      },
      state.searchId,
    );

    setFilters(nextFilters);
    if (state.activeDishChipId !== null) {
      selectDishChip(null, { silent: true });
    }
  }, [
    activeFilterCount,
    filters,
    selectDishChip,
    showUnverified,
    state.activeDishChipId,
    state.groundedChips,
    state.restaurants,
    state.searchId,
    state.searchSource,
  ]);

  const handleConfirmVibeSelection = useCallback(() => {
    if (!state.vibePicker || state.vibePicker.selectedDishes.length === 0) return;
    setSelectedPlaceId(null);
    setShowUnverified(false);
    setFilters((prev) => resetNarrowingFilters(prev));
    confirmVibeSelection(radiusMiles);
  }, [confirmVibeSelection, radiusMiles, state.vibePicker]);

  const handleSearchVibeAsLiteral = useCallback(() => {
    if (!state.vibePicker) return;
    setSelectedPlaceId(null);
    setShowUnverified(false);
    setFilters((prev) => resetNarrowingFilters(prev));
    searchVibeAsLiteral(radiusMiles);
  }, [radiusMiles, searchVibeAsLiteral, state.vibePicker]);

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
        onRadiusChange={setRadiusMiles}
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
          Dishes ({shownMatchCount})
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
            onConfirmVibeSelection={handleConfirmVibeSelection}
            onSearchVibeAsLiteral={handleSearchVibeAsLiteral}
            onRefreshVibeIdeas={() => refreshVibeIdeas(radiusMiles)}
          />

          {state.hasSearched &&
            !state.expanding &&
            !state.vibePicker &&
            state.expansion?.queryType !== 'non_food' && (
            <FilterBar
              filters={filters}
              onChange={handleFiltersChange}
              onResetFilters={handleResetFilters}
              verifiedCount={verified.length}
              similarCount={similar.length}
              unfilteredVerifiedCount={unfilteredVerifiedCount}
              unfilteredSimilarCount={unfilteredSimilarCount}
              activeFilterCount={activeFilterCount}
              effectiveRadiusMiles={effectiveRadius}
              onRefreshLive={refreshLive}
              loading={state.loading || state.loadingMore}
              showRefresh={state.hasSearched}
              groundedChips={groundedChipsWithCounts}
              activeDishChipId={state.activeDishChipId}
              totalGroundedCount={totalGroundedCount}
              onSelectDishChip={selectDishChip}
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
              onLoadMore={loadMore}
              effectiveRadiusMiles={effectiveRadius}
              isFilterEmpty={isFilterEmpty}
              activeFilterLabels={activeFilterLabels}
              unfilteredMatchCount={unfilteredMatchCount}
              hiddenUnverifiedCount={hiddenUnverifiedCount}
              onResetFilters={handleResetFilters}
            />
          )}
        </section>
      </main>
    </div>
  );
}
