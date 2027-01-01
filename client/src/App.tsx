import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BayAreaPreset,
  LocalIndexStatus,
  VerifiedRestaurant,
} from '../../shared/types';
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

  const locationInputRef = useRef<HTMLInputElement | null>(null);
  const geocodeGuardRef = useRef(createAsyncRequestGuard());

  const [filters, setFilters] = useState<FilterState>({
    openNow: false,
    confirmedOnly: false,
    price: 'all',
    minRating: 0,
    sortBy: 'best',
  });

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
  } = useDishSearch(localIndexStatus);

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

  const executeSearch = useCallback(
    async (
      overrideQuery?: string,
      overrideLocation?: CommittedLocation,
      overrideSearchId?: string,
    ) => {
      const q = (overrideQuery ?? query).trim();
      if (!q) return;

      const guard = geocodeGuardRef.current;
      if (!overrideLocation) {
        guard.invalidate();
        setGeocoding(false);
        setGeocodingTarget('');
        setLocatingGps(false);
      }

      setGeoError(null);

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

      void search(
        {
          query: q,
          lat: targetLocation.lat,
          lng: targetLocation.lng,
          radiusMiles,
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
        if (filters.openNow && r.isOpenNow === false) return false;
        if (filters.price !== 'all' && r.priceLevel !== filters.price) return false;
        if (filters.minRating > 0 && (r.rating ?? 0) < filters.minRating) return false;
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
      showUnverified,
      state.activeDishChipId,
      state.groundedChips,
      state.restaurants,
      state.searchSource,
    ]);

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
      const remainingCount = state.restaurants.filter((r) => {
        if (next.confirmedOnly && r.evidence.tier !== 'confirmed_menu') return false;
        if (
          !next.confirmedOnly &&
          r.evidence.tier !== 'confirmed_menu' &&
          r.evidence.tier !== 'mentioned'
        ) {
          return false;
        }
        if (next.openNow && r.isOpenNow === false) return false;
        if (next.price !== 'all' && r.priceLevel !== next.price) return false;
        if (next.minRating > 0 && (r.rating ?? 0) < next.minRating) return false;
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
    [filters, state.restaurants, state.searchId],
  );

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
        onRadiusChange={setRadiusMiles}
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
            centerLat={committedLocation.lat}
            centerLng={committedLocation.lng}
            locationLabel={mapLocationLabel}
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
              confirmVibeSelection(radiusMiles);
            }}
            onSearchVibeAsLiteral={() => {
              syncDraftToCommittedLocation();
              searchVibeAsLiteral(radiusMiles);
            }}
            onRefreshVibeIdeas={() => {
              syncDraftToCommittedLocation();
              refreshVibeIdeas(radiusMiles);
            }}
          />

          {state.hasSearched &&
            !state.vibePicker &&
            state.expansion?.queryType !== 'non_food' && (
            <FilterBar
              filters={filters}
              onChange={handleFiltersChange}
              verifiedCount={verified.length}
              effectiveRadiusMiles={effectiveRadius}
              onRefreshLive={() => {
                syncDraftToCommittedLocation();
                refreshLive();
              }}
              loading={state.loading || state.loadingMore}
              showRefresh={state.hasSearched}
              groundedChips={state.groundedChips}
              activeDishChipId={state.activeDishChipId}
              totalGroundedCount={totalGroundedCount}
              onSelectDishChip={selectDishChip}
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
              onLoadMore={() => {
                syncDraftToCommittedLocation();
                loadMore();
              }}
            />
          )}
        </section>
      </main>
    </div>
  );
}
