import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BayAreaPreset,
  GeocodeResult,
  LocalIndexStatus,
  VerifiedRestaurant,
} from '../../shared/types';
import { FilterBar, type FilterState } from './components/FilterBar';
import { MapView } from './components/MapView';
import { ProgressBanner } from './components/ProgressBanner';
import { ResultList } from './components/ResultList';
import { SearchBar } from './components/SearchBar';
import { useDishSearch } from './hooks/useDishSearch';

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

    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : null))
      .then(
        (
          data: { mockMode?: boolean; localIndex?: LocalIndexStatus } | null,
        ) => {
          if (typeof data?.mockMode === 'boolean') setServerMockMode(data.mockMode);
          if (data?.localIndex) setLocalIndexStatus(data.localIndex);
        },
      )
      .catch(() => {});
  }, []);

  const executeSearch = useCallback(
    async (overrideQuery?: string, overrideCoords?: { lat: number; lng: number }) => {
      const q = (overrideQuery ?? query).trim();
      if (!q) return;
      setGeoError(null);
      setSelectedPlaceId(null);
      setShowUnverified(false);

      let targetCoords = overrideCoords ?? coords;

      if (!overrideCoords && !activePresetId && locationText.trim()) {
        try {
          const res = await fetch(
            `/api/geocode?q=${encodeURIComponent(locationText.trim())}`,
          );
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            setGeoError(
              err.error || `Could not locate "${locationText}". Pick a Bay Area city or enter a valid address.`,
            );
            return;
          }
          const geo = (await res.json()) as GeocodeResult;
          targetCoords = { lat: geo.lat, lng: geo.lng };
          setCoords(targetCoords);
          setLocationText(geo.displayName);
        } catch {
          setGeoError('Location lookup failed. Check your connection and try again.');
          return;
        }
      }

      search({
        query: q,
        lat: targetCoords.lat,
        lng: targetCoords.lng,
        radiusMiles,
      });
    },
    [activePresetId, coords, locationText, query, radiusMiles, search],
  );

  const handleSelectPreset = useCallback(
    (preset: BayAreaPreset) => {
      setActivePresetId(preset.id);
      setLocationText(preset.label);
      setCoords({ lat: preset.lat, lng: preset.lng });
      setGeoError(null);
      if (query.trim()) {
        executeSearch(query, { lat: preset.lat, lng: preset.lng });
      }
    },
    [executeSearch, query],
  );

  const handleUseMyLocation = useCallback(() => {
    if (!navigator.geolocation) {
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
        if (query.trim()) {
          executeSearch(query, nextCoords);
        }
      },
      () => {
        setLocatingGps(false);
        setGeoError('Could not access GPS location. Choose a Bay Area city or type your address.');
      },
      { enableHighAccuracy: false, timeout: 7000 },
    );
  }, [executeSearch, query]);

  const handleSelectPlace = useCallback((placeId: string) => {
    setSelectedPlaceId(placeId);
    const cardEl = document.getElementById(`card-${placeId}`);
    if (cardEl) {
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, []);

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

      const sortFn = (a: VerifiedRestaurant, b: VerifiedRestaurant) => {
        if (filters.sortBy === 'distance') {
          return a.distanceMiles - b.distanceMiles;
        }
        if (filters.sortBy === 'rating') {
          return (b.rating ?? 0) - (a.rating ?? 0) || a.distanceMiles - b.distanceMiles;
        }
        // Preserve Tier 0 semantic/RRF ranking from the local menu index
        if (state.searchSource === 'local_index') {
          if (a.evidence.modifierMatch !== b.evidence.modifierMatch) {
            return a.evidence.modifierMatch ? -1 : 1;
          }
          return 0;
        }
        const tierRank = {
          confirmed_menu: 0,
          mentioned: 1,
          similar_dish: 2,
          cuisine_only: 3,
        };
        const tDiff = tierRank[a.evidence.tier] - tierRank[b.evidence.tier];
        if (tDiff !== 0) return tDiff;
        if (a.evidence.modifierMatch !== b.evidence.modifierMatch) {
          return a.evidence.modifierMatch ? -1 : 1;
        }
        return a.distanceMiles - b.distanceMiles;
      };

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

      const similarList = state.restaurants
        .filter((r) => r.evidence.tier === 'similar_dish')
        .filter(passesCommonFilters)
        .filter(passesDishChip)
        .sort(sortFn);

      const unverifiedList = state.restaurants
        .filter((r) => r.evidence.tier === 'cuisine_only')
        .filter(passesCommonFilters)
        .sort((a, b) => a.distanceMiles - b.distanceMiles);

      const pins: VerifiedRestaurant[] = [
        ...verifiedList,
        ...(verifiedList.length < 3 ? similarList : []),
        ...(showUnverified ? unverifiedList : []),
      ];

      return {
        verified: verifiedList,
        similar: similarList,
        unverified: unverifiedList,
        mapRestaurants: pins,
        totalGroundedCount: verifiedBeforeChip.length,
      };
    }, [
      filters,
      showUnverified,
      state.activeDishChipId,
      state.groundedChips,
      state.restaurants,
      state.searchSource,
    ]);

  const effectiveRadius = state.hasSearched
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
          onClick={() => setMobileView('list')}
        >
          Dishes ({verified.length})
        </button>
        <button
          type="button"
          className={`mobile-tab-btn ${mobileView === 'map' ? 'active' : ''}`}
          onClick={() => setMobileView('map')}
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
            onSelectPlace={handleSelectPlace}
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
            onConfirmVibeSelection={confirmVibeSelection}
            onSearchVibeAsLiteral={searchVibeAsLiteral}
            onRefreshVibeIdeas={refreshVibeIdeas}
          />

          {state.hasSearched && !state.vibePicker && (
            <FilterBar
              filters={filters}
              onChange={setFilters}
              verifiedCount={verified.length}
              effectiveRadiusMiles={effectiveRadius}
              onRefreshLive={refreshLive}
              loading={state.loading || state.loadingMore}
              showRefresh={state.hasSearched}
              groundedChips={state.groundedChips}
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
              onSelectPlace={handleSelectPlace}
              showUnverified={showUnverified}
              onToggleUnverified={() => setShowUnverified((v) => !v)}
              hasMore={state.hasMore}
              remainingUnchecked={state.stats?.remainingUnchecked ?? 0}
              loading={state.loading}
              loadingMore={state.loadingMore}
              hasSearched={state.hasSearched}
              onLoadMore={loadMore}
            />
          )}
        </section>
      </main>
    </div>
  );
}
