import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BayAreaPreset,
  GeocodeResult,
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
  buildAbsoluteShareUrl,
  buildSearchUrl,
  DEFAULT_RADIUS_MILES,
  extractRawPresetSlug,
  parseSearchUrl,
  type ParsedSearchUrl,
} from './utils/urlState';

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

const DEFAULT_QUERY = 'súp cua';
const DEFAULT_PRESET_ID = 'san-jose';
const DEFAULT_LOCATION_TEXT = 'San Jose, CA';
const DEFAULT_COORDS = { lat: 37.3382, lng: -121.8863 };

interface CommittedSearchSnapshot {
  q: string;
  loc: string;
  preset: string | null;
  lat: number;
  lng: number;
  r: number;
}

interface ExecuteSearchOverrides {
  query?: string;
  locationText?: string;
  coords?: { lat: number; lng: number } | null;
  presetId?: string | null;
  radiusMiles?: number;
  searchId?: string;
  filters?: FilterState;
  initialChipId?: string | null;
  historyMode?: 'push' | 'replace' | 'none';
  isInitialAutoSearch?: boolean;
}

function resolveLocationStateFromParsed(parsed: ParsedSearchUrl): {
  locationText: string;
  coords: { lat: number; lng: number };
  activePresetId: string | null;
  hasResolvedCoords: boolean;
} {
  if (parsed.preset) {
    const hasCoords = parsed.lat !== null && parsed.lng !== null;
    return {
      locationText: parsed.loc ?? DEFAULT_LOCATION_TEXT,
      coords: hasCoords
        ? { lat: parsed.lat!, lng: parsed.lng! }
        : DEFAULT_COORDS,
      activePresetId: parsed.preset,
      hasResolvedCoords: hasCoords,
    };
  }
  if (parsed.lat !== null && parsed.lng !== null) {
    return {
      locationText:
        parsed.loc ?? `${parsed.lat.toFixed(4)}, ${parsed.lng.toFixed(4)}`,
      coords: { lat: parsed.lat, lng: parsed.lng },
      activePresetId: null,
      hasResolvedCoords: true,
    };
  }
  if (parsed.loc) {
    return {
      locationText: parsed.loc,
      coords: DEFAULT_COORDS,
      activePresetId: null,
      hasResolvedCoords: false,
    };
  }
  return {
    locationText: DEFAULT_LOCATION_TEXT,
    coords: DEFAULT_COORDS,
    activePresetId: DEFAULT_PRESET_ID,
    hasResolvedCoords: true,
  };
}

function filtersFromParsed(parsed: ParsedSearchUrl): FilterState {
  return {
    openNow: parsed.open,
    confirmedOnly: parsed.menu,
    price: parsed.price,
    minRating: parsed.rating,
    sortBy: parsed.sort,
  };
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export function App() {
  const initialHydration = useMemo(() => {
    const searchStr =
      typeof window !== 'undefined' ? window.location.search : '';
    const parsed = parseSearchUrl(searchStr, DEFAULT_PRESETS);
    const rawPresetSlug = extractRawPresetSlug(searchStr);
    const locState = resolveLocationStateFromParsed(parsed);
    const needsPresetsBeforeAutoSearch = Boolean(
      parsed.hasSearchParams &&
        rawPresetSlug &&
        !parsed.preset &&
        parsed.lat === null,
    );
    return {
      parsed,
      locState,
      needsPresetsBeforeAutoSearch,
    };
  }, []);

  const [presets, setPresets] = useState<BayAreaPreset[]>(DEFAULT_PRESETS);
  const [presetsLoaded, setPresetsLoaded] = useState(false);
  const [query, setQuery] = useState(
    initialHydration.parsed.hasSearchParams && initialHydration.parsed.q
      ? initialHydration.parsed.q
      : DEFAULT_QUERY,
  );
  const [locationText, setLocationText] = useState(
    initialHydration.locState.locationText,
  );
  const [coords, setCoords] = useState(initialHydration.locState.coords);
  const [activePresetId, setActivePresetId] = useState<string | null>(
    initialHydration.locState.activePresetId,
  );
  const [radiusMiles, setRadiusMiles] = useState(initialHydration.parsed.r);
  const [geocoding, setGeocoding] = useState(false);
  const [geocodingLocation, setGeocodingLocation] = useState('');
  const [locatingGps, setLocatingGps] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [showUnverified, setShowUnverified] = useState(false);
  const [mobileView, setMobileView] = useState<'list' | 'map'>('list');
  const [serverMockMode, setServerMockMode] = useState(true);
  const [localIndexStatus, setLocalIndexStatus] =
    useState<LocalIndexStatus | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);

  const [filters, setFilters] = useState<FilterState>(() =>
    filtersFromParsed(initialHydration.parsed),
  );

  const {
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
  } = useDishSearch(localIndexStatus);

  const presetsRef = useRef<BayAreaPreset[]>(presets);
  presetsRef.current = presets;
  const committedSearchRef = useRef<CommittedSearchSnapshot | null>(null);
  const geocodeAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const initialAutoSearchPendingRef = useRef<boolean>(
    initialHydration.parsed.hasSearchParams,
  );
  const hasSearchedRef = useRef<boolean>(state.hasSearched);
  hasSearchedRef.current = state.hasSearched;

  const cancelGeocode = useCallback(() => {
    if (geocodeAbortRef.current) {
      geocodeAbortRef.current.abort();
      geocodeAbortRef.current = null;
    }
    setGeocoding(false);
    setGeocodingLocation('');
  }, []);

  useEffect(() => cancelGeocode, [cancelGeocode]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/presets')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { presets?: BayAreaPreset[] } | null) => {
        if (active && data?.presets && data.presets.length > 0) {
          setPresets(data.presets);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setPresetsLoaded(true);
      });
    return () => {
      active = false;
    };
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

  const syncUrlForFilters = useCallback(
    (nextFilters: FilterState, nextChipId: string | null) => {
      const committed = committedSearchRef.current;
      const hasQueryInUrl = Boolean(
        new URLSearchParams(window.location.search).get('q')?.trim(),
      );
      if (!committed && !hasSearchedRef.current && !hasQueryInUrl) return;

      const base: CommittedSearchSnapshot = committed ?? {
        q: query.trim(),
        loc: locationText.trim(),
        preset: activePresetId && activePresetId !== 'gps' ? activePresetId : null,
        lat: coords.lat,
        lng: coords.lng,
        r: radiusMiles,
      };
      if (!base.q) return;

      const nextSearch = buildSearchUrl({
        q: base.q,
        loc: base.loc,
        preset: base.preset,
        lat: base.lat,
        lng: base.lng,
        r: base.r,
        open: nextFilters.openNow,
        menu: nextFilters.confirmedOnly,
        price: nextFilters.price,
        rating: nextFilters.minRating,
        sort: nextFilters.sortBy,
        chip: nextChipId,
      });
      const nextRelativeUrl = `${window.location.pathname}${nextSearch}`;
      const currentRelativeUrl = `${window.location.pathname}${window.location.search}`;
      if (nextRelativeUrl !== currentRelativeUrl) {
        window.history.replaceState(null, '', nextRelativeUrl);
      }
    },
    [activePresetId, coords.lat, coords.lng, locationText, query, radiusMiles],
  );

  const executeSearch = useCallback(
    async (overrides: ExecuteSearchOverrides = {}) => {
      const q = (overrides.query ?? query).trim();
      if (!q) return;

      if (!overrides.isInitialAutoSearch) {
        initialAutoSearchPendingRef.current = false;
      }

      cancelGeocode();
      setGeoError(null);
      setSelectedPlaceId(null);
      setShowUnverified(false);

      const nextSearchId = overrides.searchId ?? createClientSearchId();
      const effectiveLocationText =
        overrides.locationText !== undefined ? overrides.locationText : locationText;
      const effectivePresetId =
        overrides.presetId !== undefined ? overrides.presetId : activePresetId;
      const effectiveRadiusMiles = overrides.radiusMiles ?? radiusMiles;
      const effectiveFilters = overrides.filters ?? filters;
      const historyMode = overrides.historyMode ?? 'push';

      let targetCoords = overrides.coords ?? coords;
      let resolvedLocationText = effectiveLocationText.trim();

      if (!overrides.coords && !effectivePresetId && resolvedLocationText) {
        cancelSearch({ clearResults: true });
        const controller = new AbortController();
        geocodeAbortRef.current = controller;
        setGeocoding(true);
        setGeocodingLocation(resolvedLocationText);
        try {
          const res = await fetch(
            `/api/geocode?q=${encodeURIComponent(resolvedLocationText)}`,
            { signal: controller.signal },
          );
          if (controller.signal.aborted) return;
          if (!res.ok) {
            trackClientEvent('location_method', { method: 'geocode', status: 'error' }, null);
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            setGeoError(
              err.error ||
                `Could not locate "${resolvedLocationText}". Pick a Bay Area city or enter a valid address.`,
            );
            return;
          }
          const geo = (await res.json()) as GeocodeResult;
          if (controller.signal.aborted) return;
          trackClientEvent(
            'location_method',
            { method: 'geocode', status: 'ok', isBayArea: geo.isBayArea },
            nextSearchId,
          );
          targetCoords = { lat: geo.lat, lng: geo.lng };
          resolvedLocationText = geo.displayName;
          setCoords(targetCoords);
          setLocationText(geo.displayName);
        } catch {
          if (controller.signal.aborted) return;
          trackClientEvent('location_method', { method: 'geocode', status: 'error' }, null);
          setGeoError('Location lookup failed. Check your connection and try again.');
          return;
        } finally {
          if (geocodeAbortRef.current === controller) {
            geocodeAbortRef.current = null;
            setGeocoding(false);
            setGeocodingLocation('');
          }
        }
      }

      const canonicalPreset =
        effectivePresetId && effectivePresetId !== 'gps'
          ? effectivePresetId
          : null;

      committedSearchRef.current = {
        q,
        loc: resolvedLocationText,
        preset: canonicalPreset,
        lat: targetCoords.lat,
        lng: targetCoords.lng,
        r: effectiveRadiusMiles,
      };

      if (historyMode !== 'none') {
        const nextSearch = buildSearchUrl({
          q,
          loc: resolvedLocationText,
          preset: canonicalPreset,
          lat: targetCoords.lat,
          lng: targetCoords.lng,
          r: effectiveRadiusMiles,
          open: effectiveFilters.openNow,
          menu: effectiveFilters.confirmedOnly,
          price: effectiveFilters.price,
          rating: effectiveFilters.minRating,
          sort: effectiveFilters.sortBy,
          chip: overrides.initialChipId ?? null,
        });
        const nextRelativeUrl = `${window.location.pathname}${nextSearch}`;
        const currentRelativeUrl = `${window.location.pathname}${window.location.search}`;
        if (nextRelativeUrl !== currentRelativeUrl) {
          if (historyMode === 'push') {
            window.history.pushState(null, '', nextRelativeUrl);
          } else {
            window.history.replaceState(null, '', nextRelativeUrl);
          }
        }
      }

      void search(
        {
          query: q,
          lat: targetCoords.lat,
          lng: targetCoords.lng,
          radiusMiles: effectiveRadiusMiles,
          presetId: effectivePresetId,
        },
        {
          searchId: nextSearchId,
          initialChipId: overrides.initialChipId ?? null,
        },
      );
    },
    [
      activePresetId,
      cancelGeocode,
      cancelSearch,
      coords,
      filters,
      locationText,
      query,
      radiusMiles,
      search,
    ],
  );

  const executeSearchRef = useRef(executeSearch);
  executeSearchRef.current = executeSearch;

  const autoSearchReady =
    !initialHydration.needsPresetsBeforeAutoSearch || presetsLoaded;

  // StrictMode-safe auto-search when URL contains `?q=...` on initial mount
  useEffect(() => {
    if (!initialAutoSearchPendingRef.current || !autoSearchReady) return;

    let cancelled = false;
    const parsed = parseSearchUrl(window.location.search, presetsRef.current);
    if (!parsed.hasSearchParams || !parsed.q) {
      initialAutoSearchPendingRef.current = false;
      return;
    }

    const locState = resolveLocationStateFromParsed(parsed);
    const nextFilters = filtersFromParsed(parsed);

    setQuery(parsed.q);
    setLocationText(locState.locationText);
    setCoords(locState.coords);
    setActivePresetId(locState.activePresetId);
    setRadiusMiles(parsed.r);
    setFilters(nextFilters);

    void executeSearchRef
      .current({
        query: parsed.q,
        locationText: locState.locationText,
        coords: locState.hasResolvedCoords ? locState.coords : null,
        presetId: locState.activePresetId,
        radiusMiles: parsed.r,
        filters: nextFilters,
        initialChipId: parsed.chip,
        historyMode: 'none',
        isInitialAutoSearch: true,
      })
      .then(() => {
        if (!cancelled) {
          initialAutoSearchPendingRef.current = false;
        }
      });

    return () => {
      cancelled = true;
      cancelGeocode();
      cancelSearch();
    };
  }, [autoSearchReady, cancelGeocode, cancelSearch]);

  // Browser Back / Forward support via popstate
  useEffect(() => {
    const handlePopState = () => {
      initialAutoSearchPendingRef.current = false;
      cancelGeocode();

      const parsed = parseSearchUrl(window.location.search, presetsRef.current);
      const nextFilters = filtersFromParsed(parsed);
      setFilters(nextFilters);
      setGeoError(null);
      setSelectedPlaceId(null);
      setShowUnverified(false);

      if (!parsed.hasSearchParams || !parsed.q) {
        committedSearchRef.current = null;
        resetSearch();
        const fallbackLoc = resolveLocationStateFromParsed(parsed);
        setQuery(DEFAULT_QUERY);
        setLocationText(fallbackLoc.locationText);
        setCoords(fallbackLoc.coords);
        setActivePresetId(fallbackLoc.activePresetId);
        setRadiusMiles(parsed.r || DEFAULT_RADIUS_MILES);
        return;
      }

      const locState = resolveLocationStateFromParsed(parsed);
      setQuery(parsed.q);
      setLocationText(locState.locationText);
      setCoords(locState.coords);
      setActivePresetId(locState.activePresetId);
      setRadiusMiles(parsed.r);

      const prev = committedSearchRef.current;
      const sameCoreSearch =
        Boolean(prev) &&
        hasSearchedRef.current &&
        prev!.q === parsed.q &&
        prev!.r === parsed.r &&
        prev!.preset === (locState.activePresetId ?? null) &&
        prev!.loc === locState.locationText &&
        Math.abs(prev!.lat - locState.coords.lat) < 1e-5 &&
        Math.abs(prev!.lng - locState.coords.lng) < 1e-5;

      if (sameCoreSearch) {
        setDishChip(parsed.chip);
        return;
      }

      void executeSearchRef.current({
        query: parsed.q,
        locationText: locState.locationText,
        coords: locState.hasResolvedCoords ? locState.coords : null,
        presetId: locState.activePresetId,
        radiusMiles: parsed.r,
        filters: nextFilters,
        initialChipId: parsed.chip,
        historyMode: 'none',
      });
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [cancelGeocode, resetSearch, setDishChip]);

  const handleCancelSearch = useCallback(() => {
    cancelGeocode();
    cancelSearch();
  }, [cancelGeocode, cancelSearch]);

  const handleSelectPreset = useCallback(
    (preset: BayAreaPreset) => {
      initialAutoSearchPendingRef.current = false;
      cancelGeocode();
      setActivePresetId(preset.id);
      setLocationText(preset.label);
      setCoords({ lat: preset.lat, lng: preset.lng });
      setGeoError(null);
      const nextSearchId = query.trim() ? createClientSearchId() : null;
      trackClientEvent(
        'location_method',
        { method: 'preset', presetId: preset.id, status: 'ok' },
        nextSearchId,
      );
      if (query.trim() && nextSearchId) {
        void executeSearch({
          query,
          locationText: preset.label,
          coords: { lat: preset.lat, lng: preset.lng },
          presetId: preset.id,
          searchId: nextSearchId,
        });
      }
    },
    [cancelGeocode, executeSearch, query],
  );

  const handleUseMyLocation = useCallback(() => {
    if (!navigator.geolocation) {
      trackClientEvent('location_method', { method: 'gps', status: 'unavailable' }, null);
      setGeoError('Browser geolocation is unavailable. Enter a Bay Area city or address.');
      return;
    }
    initialAutoSearchPendingRef.current = false;
    cancelGeocode();
    setLocatingGps(true);
    setGeoError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const nextCoords = {
          lat: Number(pos.coords.latitude.toFixed(5)),
          lng: Number(pos.coords.longitude.toFixed(5)),
        };
        const nextLabel = `My Location (${nextCoords.lat}, ${nextCoords.lng})`;
        setCoords(nextCoords);
        setActivePresetId('gps');
        setLocationText(nextLabel);
        setLocatingGps(false);
        const nextSearchId = query.trim() ? createClientSearchId() : null;
        trackClientEvent('location_method', { method: 'gps', status: 'ok' }, nextSearchId);
        if (query.trim() && nextSearchId) {
          void executeSearch({
            query,
            locationText: nextLabel,
            coords: nextCoords,
            presetId: 'gps',
            searchId: nextSearchId,
          });
        }
      },
      () => {
        setLocatingGps(false);
        trackClientEvent('location_method', { method: 'gps', status: 'error' }, null);
        setGeoError('Could not access GPS location. Choose a Bay Area city or type your address.');
      },
      { enableHighAccuracy: false, timeout: 7000 },
    );
  }, [cancelGeocode, executeSearch, query]);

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
      syncUrlForFilters(next, state.activeDishChipId);
    },
    [filters, state.activeDishChipId, state.restaurants, state.searchId, syncUrlForFilters],
  );

  const handleSelectDishChip = useCallback(
    (chipId: string | null) => {
      const nextChipId = state.activeDishChipId === chipId ? null : chipId;
      selectDishChip(chipId);
      syncUrlForFilters(filters, nextChipId);
    },
    [filters, selectDishChip, state.activeDishChipId, syncUrlForFilters],
  );

  const handleRefreshLive = useCallback(() => {
    refreshLive();
    syncUrlForFilters(filters, null);
  }, [filters, refreshLive, syncUrlForFilters]);

  const syncCommittedRadius = useCallback(
    (nextRadius: number) => {
      if (committedSearchRef.current) {
        committedSearchRef.current = {
          ...committedSearchRef.current,
          r: nextRadius,
        };
        syncUrlForFilters(filters, null);
      }
    },
    [filters, syncUrlForFilters],
  );

  const handleConfirmVibeSelection = useCallback(() => {
    if (!state.vibePicker || state.vibePicker.selectedDishes.length === 0) return;
    syncCommittedRadius(radiusMiles);
    confirmVibeSelection(radiusMiles);
  }, [confirmVibeSelection, radiusMiles, state.vibePicker, syncCommittedRadius]);

  const handleSearchVibeAsLiteral = useCallback(() => {
    if (!state.vibePicker) return;
    syncCommittedRadius(radiusMiles);
    searchVibeAsLiteral(radiusMiles);
  }, [radiusMiles, searchVibeAsLiteral, state.vibePicker, syncCommittedRadius]);

  const handleShareLink = useCallback(async () => {
    const base = committedSearchRef.current;
    const shareUrl = buildAbsoluteShareUrl({
      q: base?.q ?? query.trim(),
      loc: base?.loc ?? locationText.trim(),
      preset:
        base !== null
          ? base.preset
          : activePresetId && activePresetId !== 'gps'
            ? activePresetId
            : null,
      lat: base?.lat ?? coords.lat,
      lng: base?.lng ?? coords.lng,
      r: base?.r ?? radiusMiles,
      open: filters.openNow,
      menu: filters.confirmedOnly,
      price: filters.price,
      rating: filters.minRating,
      sort: filters.sortBy,
      chip: state.activeDishChipId,
    });

    const copied = await copyTextToClipboard(shareUrl);
    if (copied) {
      setLinkCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setLinkCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    }
  }, [
    activePresetId,
    coords.lat,
    coords.lng,
    filters,
    locationText,
    query,
    radiusMiles,
    state.activeDishChipId,
  ]);

  const effectiveRadius =
    state.hasSearched && !state.vibePicker
      ? state.effectiveRadiusMiles
      : radiusMiles;

  const progressStatusMessage = geocoding
    ? `Locating "${geocodingLocation}"…`
    : state.statusMessage;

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
          void executeSearch({ query: overrideQ });
        }}
        loading={geocoding || state.expanding || state.loading}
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
          />
        </aside>

        <section className="clippings-side" aria-label="Verified dish matches">
          <ProgressBanner
            expansion={state.expansion}
            vibePicker={state.vibePicker}
            widenNotice={state.widenNotice}
            geocoding={geocoding}
            expanding={state.expanding}
            loading={state.loading}
            loadingMore={state.loadingMore}
            statusMessage={progressStatusMessage}
            checked={state.checked}
            total={state.total}
            error={geoError || state.error}
            onCancel={handleCancelSearch}
            onToggleVibeDish={toggleVibeDish}
            onConfirmVibeSelection={handleConfirmVibeSelection}
            onSearchVibeAsLiteral={handleSearchVibeAsLiteral}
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
              onRefreshLive={handleRefreshLive}
              loading={state.loading || state.loadingMore}
              showRefresh={state.hasSearched}
              onShare={() => {
                void handleShareLink();
              }}
              linkCopied={linkCopied}
              groundedChips={state.groundedChips}
              activeDishChipId={state.activeDishChipId}
              totalGroundedCount={totalGroundedCount}
              onSelectDishChip={handleSelectDishChip}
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
              geocoding={geocoding}
              expanding={state.expanding}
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
