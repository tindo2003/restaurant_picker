import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BayAreaPreset,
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
import {
  DEFAULT_COMMITTED_LOCATION,
  cleanLocationInput,
  committedLocationFromGps,
  committedLocationFromPreset,
  createAsyncRequestGuard,
  formatShortCityLabel,
  getMockModeCoverageNotice,
  isDraftLocationDirty,
  requestGeocodeLocation,
  resolveEffectiveMockMode,
  validateLocationInput,
  type CommittedLocation,
} from './utils/locationState';
import {
  clampRadiusMiles,
  reconcileServerRadius,
  shouldAutoResearchOnRadiusCommit,
} from './utils/radiusSync';
import {
  getPrioritizedUnhydratedKeys,
  needsPlacesFilterHydration,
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
  const [locationInput, setLocationInput] = useState(
    DEFAULT_COMMITTED_LOCATION.label,
  );
  const [committedLocation, setCommittedLocation] = useState<CommittedLocation>(
    DEFAULT_COMMITTED_LOCATION,
  );
  const [activePresetId, setActivePresetId] = useState<string | null>(
    DEFAULT_COMMITTED_LOCATION.presetId,
  );
  const [radiusMiles, setRadiusMiles] = useState(5);
  const [locatingGps, setLocatingGps] = useState(false);
  const [geocoding, setGeocoding] = useState(false);
  const [geocodingTarget, setGeocodingTarget] = useState('');
  const [geoError, setGeoError] = useState<string | null>(null);
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [showUnverified, setShowUnverified] = useState(false);
  const [mobileView, setMobileView] = useState<'list' | 'map'>('list');
  const [serverMockMode, setServerMockMode] = useState(true);
  const [localIndexStatus, setLocalIndexStatus] =
    useState<LocalIndexStatus | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const locationInputRef = useRef<HTMLInputElement | null>(null);
  const geocodeGuardRef = useRef(createAsyncRequestGuard());

  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);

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
    clearResults,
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
    const guard = geocodeGuardRef.current;
    return () => {
      guard.invalidate();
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

  const focusLocationInput = useCallback(() => {
    const el =
      locationInputRef.current ??
      (document.getElementById('location-input') as HTMLInputElement | null);
    if (el) {
      el.focus();
      el.select();
    }
  }, []);

  const syncDraftToCommittedLocation = useCallback(() => {
    geocodeGuardRef.current.invalidate();
    setGeocoding(false);
    setGeocodingTarget('');
    setLocatingGps(false);
    setGeoError(null);
    setLocationInput(committedLocation.label);
    setActivePresetId(committedLocation.presetId);
  }, [committedLocation.label, committedLocation.presetId]);

  const handleLocationInputChange = useCallback(
    (val: string) => {
      setLocationInput(val);
      setGeoError(null);
      if (activePresetId) {
        const matchedPreset = presets.find((p) => p.id === activePresetId);
        if (
          !matchedPreset ||
          cleanLocationInput(val).toLowerCase() !==
            cleanLocationInput(matchedPreset.label).toLowerCase()
        ) {
          setActivePresetId(null);
        }
      }
    },
    [activePresetId, presets],
  );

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
      overrideLocation?: CommittedLocation,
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

      const guard = geocodeGuardRef.current;
      if (!overrideLocation) {
        guard.invalidate();
        setGeocoding(false);
        setGeocodingTarget('');
        setLocatingGps(false);
      }

      setGeoError(null);

      const targetRadius =
        overrideRadiusMiles !== undefined
          ? clampRadiusMiles(overrideRadiusMiles)
          : radiusMiles;
      const nextSearchId = overrideSearchId ?? createClientSearchId();
      let targetLocation: CommittedLocation =
        overrideLocation ?? committedLocation;

      if (!overrideLocation) {
        const validation = validateLocationInput(locationInput, {
          hasOverrideCoords: false,
          presetId: null,
        });
        if (!validation.valid) {
          setGeoError(validation.error);
          focusLocationInput();
          return;
        }

        setSelectedPlaceId(null);
        setShowUnverified(false);

        const needsGeocode = isDraftLocationDirty(
          validation.trimmedInput,
          committedLocation,
        );

        if (needsGeocode) {
          clearResults();
          setSelectedPlaceId(null);
          setGeocoding(true);
          setGeocodingTarget(validation.trimmedInput);
          const outcome = await requestGeocodeLocation(
            validation.trimmedInput,
            guard,
          );
          if (outcome.status === 'aborted') {
            return;
          }
          setGeocoding(false);
          setGeocodingTarget('');

          if (outcome.status === 'error') {
            trackClientEvent(
              'location_method',
              { method: 'geocode', status: 'error' },
              null,
            );
            clearResults();
            setSelectedPlaceId(null);
            setGeoError(outcome.error);
            return;
          }

          const matchedPreset = presets.find(
            (p) =>
              p.label.trim().toLowerCase() ===
              outcome.location.label.trim().toLowerCase(),
          );
          const resolvedLocation: CommittedLocation = matchedPreset
            ? { ...outcome.location, presetId: matchedPreset.id }
            : outcome.location;

          trackClientEvent(
            'location_method',
            {
              method: 'geocode',
              status: 'ok',
              isBayArea: resolvedLocation.isBayArea,
            },
            nextSearchId,
          );
          targetLocation = resolvedLocation;
          setCommittedLocation(resolvedLocation);
          setLocationInput(resolvedLocation.label);
          setActivePresetId(resolvedLocation.presetId);
        } else {
          setLocationInput(committedLocation.label);
          setActivePresetId(committedLocation.presetId);
        }
      } else {
        setSelectedPlaceId(null);
        setShowUnverified(false);
      }

      setFilters((prev) => resetNarrowingFilters(prev));

      void search(
        {
          query: q,
          lat: targetLocation.lat,
          lng: targetLocation.lng,
          radiusMiles: targetRadius,
          presetId: targetLocation.presetId,
          locationLabel: targetLocation.label,
          isBayArea: targetLocation.isBayArea,
        },
        { searchId: nextSearchId },
      );
    },
    [
      clearResults,
      committedLocation,
      focusLocationInput,
      locationInput,
      presets,
      query,
      radiusMiles,
      search,
    ],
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
        void executeSearch(undefined, undefined, undefined, clamped);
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
          void executeSearch(undefined, undefined, undefined, clamped);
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
      geocodeGuardRef.current.invalidate();
      setGeocoding(false);
      setGeocodingTarget('');
      setLocatingGps(false);

      const nextCommitted = committedLocationFromPreset(preset);
      setActivePresetId(preset.id);
      setLocationInput(preset.label);
      setCommittedLocation(nextCommitted);
      setGeoError(null);

      const nextSearchId = query.trim() ? createClientSearchId() : null;
      trackClientEvent(
        'location_method',
        { method: 'preset', presetId: preset.id, status: 'ok' },
        nextSearchId,
      );
      if (query.trim() && nextSearchId) {
        void executeSearch(query, nextCommitted, nextSearchId);
      } else {
        clearResults();
        setSelectedPlaceId(null);
      }
    },
    [clearResults, executeSearch, query],
  );

  const handleUseMyLocation = useCallback(() => {
    if (!navigator.geolocation) {
      trackClientEvent(
        'location_method',
        { method: 'gps', status: 'unavailable' },
        null,
      );
      setGeoError(
        'Browser geolocation is unavailable. Enter a city, ZIP code, or address — or pick a Bay Area city above.',
      );
      return;
    }

    const gpsSeq = geocodeGuardRef.current.invalidate();
    setGeocoding(false);
    setGeocodingTarget('');
    setLocatingGps(true);
    setGeoError(null);

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!geocodeGuardRef.current.isCurrent(gpsSeq)) return;
        const nextCommitted = committedLocationFromGps(
          pos.coords.latitude,
          pos.coords.longitude,
        );
        setLocatingGps(false);
        if (!nextCommitted) {
          trackClientEvent(
            'location_method',
            { method: 'gps', status: 'error' },
            null,
          );
          setGeoError(
            'Could not read valid GPS coordinates. Enter a city, ZIP code, or address.',
          );
          return;
        }
        setCommittedLocation(nextCommitted);
        setActivePresetId('gps');
        setLocationInput(nextCommitted.label);
        const nextSearchId = query.trim() ? createClientSearchId() : null;
        trackClientEvent(
          'location_method',
          { method: 'gps', status: 'ok', isBayArea: nextCommitted.isBayArea },
          nextSearchId,
        );
        if (query.trim() && nextSearchId) {
          void executeSearch(query, nextCommitted, nextSearchId);
        } else {
          clearResults();
          setSelectedPlaceId(null);
        }
      },
      () => {
        if (!geocodeGuardRef.current.isCurrent(gpsSeq)) return;
        setLocatingGps(false);
        trackClientEvent(
          'location_method',
          { method: 'gps', status: 'error' },
          null,
        );
        setGeoError(
          'Could not access GPS location. Enter a city, ZIP code, or address — or pick a Bay Area city above.',
        );
      },
      { enableHighAccuracy: false, timeout: 7000 },
    );
  }, [clearResults, executeSearch, query]);

  const handleResetBayAreaLocation = useCallback(() => {
    const fallbackPreset =
      presets.find((p) => p.id === 'san-jose') ??
      presets[0] ??
      DEFAULT_PRESETS[0];
    handleSelectPreset(fallbackPreset);
  }, [handleSelectPreset, presets]);

  const filteredResults = useMemo(
    () =>
      filterRestaurantResults({
        restaurants: state.restaurants,
        filters,
        groundedChips: state.groundedChips,
        activeDishChipId: state.activeDishChipId,
        searchSource: state.searchSource,
        showUnverified,
        nowMs,
        strictOpenNow: true,
        attemptedKeys: state.attemptedKeys,
        hydratingKeys: state.hydratingKeys,
      }),
    [
      filters,
      nowMs,
      showUnverified,
      state.activeDishChipId,
      state.attemptedKeys,
      state.groundedChips,
      state.hydratingKeys,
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

      const preview = filterRestaurantResults({
        restaurants: state.restaurants,
        filters: next,
        groundedChips: state.groundedChips,
        activeDishChipId: state.activeDishChipId,
        searchSource: state.searchSource,
        showUnverified,
        nowMs,
        strictOpenNow: true,
        attemptedKeys: state.attemptedKeys,
        hydratingKeys: state.hydratingKeys,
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
      nowMs,
      showUnverified,
      state.activeDishChipId,
      state.attemptedKeys,
      state.groundedChips,
      state.hydratingKeys,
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

  const effectiveMockMode = resolveEffectiveMockMode(
    state.mockMode,
    serverMockMode,
  );

  const mockModeCoverageNotice = getMockModeCoverageNotice({
    mockMode: effectiveMockMode,
    committedLocation,
    hasSearched: state.hasSearched,
  });

  const mapLocationLabel = formatShortCityLabel(
    committedLocation.label,
    committedLocation.isBayArea ? 'Bay Area' : 'selected area',
  );

  return (
    <div className="app-shell">
      <SearchBar
        query={query}
        onQueryChange={setQuery}
        locationInput={locationInput}
        onLocationInputChange={handleLocationInputChange}
        committedLocation={committedLocation}
        locationInputRef={locationInputRef}
        locationInvalid={Boolean(geoError)}
        activePresetId={activePresetId}
        presets={presets}
        onSelectPreset={handleSelectPreset}
        onUseMyLocation={handleUseMyLocation}
        locatingGps={locatingGps}
        geocoding={geocoding}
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
        mockMode={effectiveMockMode}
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
            centerLat={committedLocation.lat}
            centerLng={committedLocation.lng}
            locationLabel={mapLocationLabel}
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
            geocoding={geocoding}
            geocodingTarget={geocodingTarget}
            expanding={state.expanding}
            loading={state.loading}
            loadingMore={state.loadingMore}
            statusMessage={state.statusMessage}
            checked={state.checked}
            total={state.total}
            error={geoError || state.error}
            isLocationError={Boolean(geoError)}
            onFocusLocation={focusLocationInput}
            onResetBayAreaLocation={handleResetBayAreaLocation}
            coverageNotice={mockModeCoverageNotice}
            onToggleVibeDish={toggleVibeDish}
            onConfirmVibeSelection={() => {
              syncDraftToCommittedLocation();
              handleConfirmVibeSelection();
            }}
            onSearchVibeAsLiteral={() => {
              syncDraftToCommittedLocation();
              handleSearchVibeAsLiteral();
            }}
            onRefreshVibeIdeas={() => {
              syncDraftToCommittedLocation();
              refreshVibeIdeas(radiusMiles);
            }}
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
              widenNotice={state.widenNotice}
              onRefreshLive={() => {
                syncDraftToCommittedLocation();
                refreshLive(radiusMiles);
              }}
              loading={state.loading || state.loadingMore}
              showRefresh={state.hasSearched}
              groundedChips={groundedChipsWithCounts}
              activeDishChipId={state.activeDishChipId}
              totalGroundedCount={totalGroundedCount}
              onSelectDishChip={selectDishChip}
              isHydratingPlaces={state.hydratingKeys.size > 0}
            />
          )}

          {!state.vibePicker && !geocoding && !state.expanding && (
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
              onLoadMore={() => {
                syncDraftToCommittedLocation();
                loadMore();
              }}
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
