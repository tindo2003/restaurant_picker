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
  filterRestaurantResults,
  resetNarrowingFilters,
  type FilterState,
} from './utils/filterResults';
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
import {
  DEFAULT_COMMITTED_LOCATION,
  cleanLocationInput,
  committedLocationFromGps,
  committedLocationFromPreset,
  createAsyncRequestGuard,
  formatShortCityLabel,
  getCoverageNotice,
  isCoordsInBayArea,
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

const DEFAULT_QUERY = 'súp cua';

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
  locationInput?: string;
  location?: CommittedLocation | null;
  radiusMiles?: number;
  searchId?: string;
  filters?: FilterState;
  preserveFilters?: boolean;
  initialChipId?: string | null;
  historyMode?: 'push' | 'replace' | 'none';
  isInitialAutoSearch?: boolean;
}

function resolveLocationStateFromParsed(parsed: ParsedSearchUrl): {
  locationInput: string;
  committedLocation: CommittedLocation;
  activePresetId: string | null;
  hasResolvedCoords: boolean;
} {
  if (parsed.preset) {
    const hasCoords = parsed.lat !== null && parsed.lng !== null;
    const lat = hasCoords ? parsed.lat! : DEFAULT_COMMITTED_LOCATION.lat;
    const lng = hasCoords ? parsed.lng! : DEFAULT_COMMITTED_LOCATION.lng;
    const label = parsed.loc ?? DEFAULT_COMMITTED_LOCATION.label;
    return {
      locationInput: label,
      committedLocation: {
        label,
        lat,
        lng,
        presetId: parsed.preset,
        isBayArea: isCoordsInBayArea(lat, lng),
      },
      activePresetId: parsed.preset,
      hasResolvedCoords: hasCoords,
    };
  }
  if (parsed.lat !== null && parsed.lng !== null) {
    const label =
      parsed.loc ?? `${parsed.lat.toFixed(4)}, ${parsed.lng.toFixed(4)}`;
    return {
      locationInput: label,
      committedLocation: {
        label,
        lat: parsed.lat,
        lng: parsed.lng,
        presetId: null,
        isBayArea: isCoordsInBayArea(parsed.lat, parsed.lng),
      },
      activePresetId: null,
      hasResolvedCoords: true,
    };
  }
  if (parsed.loc) {
    return {
      locationInput: parsed.loc,
      committedLocation: DEFAULT_COMMITTED_LOCATION,
      activePresetId: null,
      hasResolvedCoords: false,
    };
  }
  return {
    locationInput: DEFAULT_COMMITTED_LOCATION.label,
    committedLocation: DEFAULT_COMMITTED_LOCATION,
    activePresetId: DEFAULT_COMMITTED_LOCATION.presetId,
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
  const [locationInput, setLocationInput] = useState(
    initialHydration.locState.locationInput,
  );
  const [committedLocation, setCommittedLocation] = useState<CommittedLocation>(
    initialHydration.locState.committedLocation,
  );
  const [activePresetId, setActivePresetId] = useState<string | null>(
    initialHydration.locState.activePresetId,
  );
  const [radiusMiles, setRadiusMiles] = useState(initialHydration.parsed.r);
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
  const [linkCopied, setLinkCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const locationInputRef = useRef<HTMLInputElement | null>(null);
  const geocodeGuardRef = useRef(createAsyncRequestGuard());

  const [filters, setFilters] = useState<FilterState>(() =>
    filtersFromParsed(initialHydration.parsed),
  );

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
    cancelSearch,
    resetSearch,
    clearResults,
    selectDishChip,
    setDishChip,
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

  const presetsRef = useRef<BayAreaPreset[]>(presets);
  presetsRef.current = presets;
  const committedSearchRef = useRef<CommittedSearchSnapshot | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const initialAutoSearchPendingRef = useRef<boolean>(
    initialHydration.parsed.hasSearchParams,
  );
  const hasSearchedRef = useRef<boolean>(state.hasSearched);
  hasSearchedRef.current = state.hasSearched;

  const cancelGeocode = useCallback(() => {
    geocodeGuardRef.current.invalidate();
    setGeocoding(false);
    setGeocodingTarget('');
    setLocatingGps(false);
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
        loc: committedLocation.label.trim(),
        preset:
          committedLocation.presetId && committedLocation.presetId !== 'gps'
            ? committedLocation.presetId
            : null,
        lat: committedLocation.lat,
        lng: committedLocation.lng,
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
    [
      committedLocation.label,
      committedLocation.lat,
      committedLocation.lng,
      committedLocation.presetId,
      query,
      radiusMiles,
    ],
  );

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
    async (overrides: ExecuteSearchOverrides = {}) => {
      const q = (overrides.query ?? query).trim();
      if (!q) return;

      if (!overrides.isInitialAutoSearch) {
        initialAutoSearchPendingRef.current = false;
      }

      if (radiusDebounceRef.current) {
        clearTimeout(radiusDebounceRef.current);
        radiusDebounceRef.current = null;
      }
      syncedAutoWidenRadiusRef.current = null;

      const guard = geocodeGuardRef.current;
      if (!overrides.location) {
        cancelGeocode();
      }

      setGeoError(null);

      const targetRadius =
        overrides.radiusMiles !== undefined
          ? clampRadiusMiles(overrides.radiusMiles)
          : radiusMiles;
      const nextSearchId = overrides.searchId ?? createClientSearchId();
      const historyMode = overrides.historyMode ?? 'push';
      let targetLocation: CommittedLocation =
        overrides.location ?? committedLocation;

      if (!overrides.location) {
        const effectiveLocationInput =
          overrides.locationInput !== undefined
            ? overrides.locationInput
            : locationInput;
        const validation = validateLocationInput(effectiveLocationInput, {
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

      const baseFilters = overrides.filters ?? filters;
      const effectiveFilters = overrides.preserveFilters
        ? baseFilters
        : resetNarrowingFilters(baseFilters);
      if (!overrides.preserveFilters) {
        setFilters(effectiveFilters);
      }

      const canonicalPreset =
        targetLocation.presetId && targetLocation.presetId !== 'gps'
          ? targetLocation.presetId
          : null;

      committedSearchRef.current = {
        q,
        loc: targetLocation.label,
        preset: canonicalPreset,
        lat: targetLocation.lat,
        lng: targetLocation.lng,
        r: targetRadius,
      };

      if (historyMode !== 'none') {
        const nextSearch = buildSearchUrl({
          q,
          loc: targetLocation.label,
          preset: canonicalPreset,
          lat: targetLocation.lat,
          lng: targetLocation.lng,
          r: targetRadius,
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
          lat: targetLocation.lat,
          lng: targetLocation.lng,
          radiusMiles: targetRadius,
          presetId: targetLocation.presetId,
          locationLabel: targetLocation.label,
          isBayArea: targetLocation.isBayArea,
        },
        {
          searchId: nextSearchId,
          initialChipId: overrides.initialChipId ?? null,
        },
      );
    },
    [
      cancelGeocode,
      clearResults,
      committedLocation,
      filters,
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
        void executeSearch({ radiusMiles: clamped });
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
          void executeSearch({ radiusMiles: clamped });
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
    setLocationInput(locState.locationInput);
    setCommittedLocation(locState.committedLocation);
    setActivePresetId(locState.activePresetId);
    setRadiusMiles(parsed.r);
    setFilters(nextFilters);

    void executeSearchRef
      .current({
        query: parsed.q,
        locationInput: locState.locationInput,
        location: locState.hasResolvedCoords ? locState.committedLocation : null,
        radiusMiles: parsed.r,
        filters: nextFilters,
        preserveFilters: true,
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
        setLocationInput(fallbackLoc.locationInput);
        setCommittedLocation(fallbackLoc.committedLocation);
        setActivePresetId(fallbackLoc.activePresetId);
        setRadiusMiles(parsed.r || DEFAULT_RADIUS_MILES);
        return;
      }

      const locState = resolveLocationStateFromParsed(parsed);
      setQuery(parsed.q);
      setLocationInput(locState.locationInput);
      setCommittedLocation(locState.committedLocation);
      setActivePresetId(locState.activePresetId);
      setRadiusMiles(parsed.r);

      const prev = committedSearchRef.current;
      const sameCoreSearch =
        Boolean(prev) &&
        hasSearchedRef.current &&
        prev!.q === parsed.q &&
        prev!.r === parsed.r &&
        prev!.preset === (locState.activePresetId ?? null) &&
        prev!.loc === locState.locationInput &&
        Math.abs(prev!.lat - locState.committedLocation.lat) < 1e-5 &&
        Math.abs(prev!.lng - locState.committedLocation.lng) < 1e-5;

      if (sameCoreSearch) {
        setDishChip(parsed.chip);
        return;
      }

      void executeSearchRef.current({
        query: parsed.q,
        locationInput: locState.locationInput,
        location: locState.hasResolvedCoords ? locState.committedLocation : null,
        radiusMiles: parsed.r,
        filters: nextFilters,
        preserveFilters: true,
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
        void executeSearch({
          query,
          location: nextCommitted,
          searchId: nextSearchId,
        });
      } else {
        clearResults();
        setSelectedPlaceId(null);
      }
    },
    [cancelGeocode, clearResults, executeSearch, query],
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

    initialAutoSearchPendingRef.current = false;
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
          void executeSearch({
            query,
            location: nextCommitted,
            searchId: nextSearchId,
          });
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
      syncUrlForFilters(next, state.activeDishChipId);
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
      syncUrlForFilters,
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
      nowMs,
      strictOpenNow: true,
      attemptedKeys: state.attemptedKeys,
      hydratingKeys: state.hydratingKeys,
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
    syncUrlForFilters(nextFilters, null);
  }, [
    activeFilterCount,
    filters,
    nowMs,
    selectDishChip,
    showUnverified,
    state.activeDishChipId,
    state.attemptedKeys,
    state.groundedChips,
    state.hydratingKeys,
    state.restaurants,
    state.searchId,
    state.searchSource,
    syncUrlForFilters,
  ]);

  const handleSelectDishChip = useCallback(
    (chipId: string | null) => {
      const nextChipId = state.activeDishChipId === chipId ? null : chipId;
      selectDishChip(chipId);
      syncUrlForFilters(filters, nextChipId);
    },
    [filters, selectDishChip, state.activeDishChipId, syncUrlForFilters],
  );

  const handleRefreshLive = useCallback(() => {
    syncDraftToCommittedLocation();
    refreshLive(radiusMiles);
    syncUrlForFilters(filters, null);
  }, [filters, radiusMiles, refreshLive, syncDraftToCommittedLocation, syncUrlForFilters]);

  const syncCommittedRadius = useCallback(
    (nextRadius: number, nextFilters: FilterState = filters) => {
      if (committedSearchRef.current) {
        committedSearchRef.current = {
          ...committedSearchRef.current,
          r: nextRadius,
        };
        syncUrlForFilters(nextFilters, null);
      }
    },
    [filters, syncUrlForFilters],
  );

  const handleConfirmVibeSelection = useCallback(() => {
    if (!state.vibePicker || state.vibePicker.selectedDishes.length === 0) return;
    setSelectedPlaceId(null);
    setShowUnverified(false);
    const nextFilters = resetNarrowingFilters(filters);
    setFilters(nextFilters);
    syncCommittedRadius(radiusMiles, nextFilters);
    confirmVibeSelection(radiusMiles);
  }, [confirmVibeSelection, filters, radiusMiles, state.vibePicker, syncCommittedRadius]);

  const handleSearchVibeAsLiteral = useCallback(() => {
    if (!state.vibePicker) return;
    setSelectedPlaceId(null);
    setShowUnverified(false);
    const nextFilters = resetNarrowingFilters(filters);
    setFilters(nextFilters);
    syncCommittedRadius(radiusMiles, nextFilters);
    searchVibeAsLiteral(radiusMiles);
  }, [filters, radiusMiles, searchVibeAsLiteral, state.vibePicker, syncCommittedRadius]);

  const handleShareLink = useCallback(async () => {
    const base = committedSearchRef.current;
    const shareUrl = buildAbsoluteShareUrl({
      q: base?.q ?? query.trim(),
      loc: base?.loc ?? committedLocation.label.trim(),
      preset:
        base !== null
          ? base.preset
          : committedLocation.presetId && committedLocation.presetId !== 'gps'
            ? committedLocation.presetId
            : null,
      lat: base?.lat ?? committedLocation.lat,
      lng: base?.lng ?? committedLocation.lng,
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
    committedLocation.label,
    committedLocation.lat,
    committedLocation.lng,
    committedLocation.presetId,
    filters,
    query,
    radiusMiles,
    state.activeDishChipId,
  ]);

  const effectiveRadius =
    state.hasSearched && !state.vibePicker
      ? state.effectiveRadiusMiles
      : radiusMiles;

  const progressStatusMessage = geocoding
    ? `Locating "${geocodingTarget || locationInput.trim()}"…`
    : state.statusMessage;

  const effectiveMockMode = resolveEffectiveMockMode(
    state.mockMode,
    serverMockMode,
  );

  const mockModeCoverageNotice = getCoverageNotice({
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
      <a
        href="#results-section"
        className="skip-link"
        onClick={() => {
          setMobileView('list');
          requestAnimationFrame(() => {
            document.getElementById('results-section')?.focus();
          });
        }}
      >
        Skip to results
      </a>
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
          void executeSearch({ query: overrideQ });
        }}
        loading={geocoding || state.expanding || state.loading}
        activeQuery={state.activeQuery}
        mockMode={effectiveMockMode}
        searchSource={state.hasSearched && !state.vibePicker ? state.searchSource : null}
        expansion={state.expansion}
        hasSearched={state.hasSearched}
      />

      <div className="mobile-toggle-bar" role="tablist" aria-label="View mode">
        <button
          type="button"
          role="tab"
          id="mobile-tab-dishes"
          aria-selected={mobileView === 'list'}
          aria-controls="results-section"
          tabIndex={mobileView === 'list' ? 0 : -1}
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
          role="tab"
          id="mobile-tab-map"
          aria-selected={mobileView === 'map'}
          aria-controls="bay-area-map"
          tabIndex={mobileView === 'map' ? 0 : -1}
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
        <aside
          className="map-side"
          aria-label="Restaurant map"
          role="tabpanel"
          id="mobile-panel-map"
          aria-labelledby="mobile-tab-map"
        >
          <MapView
            centerLat={committedLocation.lat}
            centerLng={committedLocation.lng}
            locationLabel={mapLocationLabel}
            radiusMiles={effectiveRadius}
            restaurants={mapRestaurants}
            selectedPlaceId={selectedPlaceId}
            onSelectPlace={(placeId) => handleSelectPlaceFromSource(placeId, 'map_pin')}
            onDismissPopup={() => setSelectedPlaceId(null)}
            mobileView={mobileView}
          />
        </aside>

        <section
          id="results-section"
          tabIndex={-1}
          className="clippings-side"
          aria-label="Verified dish matches"
          role="tabpanel"
          aria-labelledby="mobile-tab-dishes"
        >
          <ProgressBanner
            expansion={state.expansion}
            vibePicker={state.vibePicker}
            widenNotice={state.widenNotice}
            geocoding={geocoding}
            geocodingTarget={geocodingTarget}
            expanding={state.expanding}
            loading={state.loading}
            loadingMore={state.loadingMore}
            statusMessage={progressStatusMessage}
            checked={state.checked}
            total={state.total}
            error={geoError || state.error}
            onCancel={handleCancelSearch}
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
              onRefreshLive={handleRefreshLive}
              loading={state.loading || state.loadingMore}
              showRefresh={state.hasSearched}
              onShare={() => {
                void handleShareLink();
              }}
              linkCopied={linkCopied}
              groundedChips={groundedChipsWithCounts}
              activeDishChipId={state.activeDishChipId}
              totalGroundedCount={totalGroundedCount}
              onSelectDishChip={handleSelectDishChip}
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
              geocoding={geocoding}
              expanding={state.expanding}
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
