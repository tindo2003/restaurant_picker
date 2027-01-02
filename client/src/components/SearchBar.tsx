import {
  ChevronDown,
  Crosshair,
  Loader2,
  MapPin,
  Mic,
  MicOff,
  Search,
  Utensils,
  X,
} from 'lucide-react';
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import type { BayAreaPreset, DishExpansion } from '../../../shared/types';
import type { WidenNotice } from '../hooks/useDishSearch';
import {
  buildHeroHeading,
  cleanLocationInput,
  formatShortCityLabel,
  isDraftLocationDirty,
  type CommittedLocation,
} from '../utils/locationState';
import {
  formatMobileHeaderSummary,
  getInitialMobileFormExpanded,
  reduceMobileFormExpanded,
  shouldShowCompactMobileBar,
} from '../utils/mobileHeader';
import { formatRadiusSliderLabel } from '../utils/radiusSync';
import {
  currentRelativeUrl,
  ORIGINAL_HOME_PATH,
  resolveHomeRefreshAction,
} from '../utils/homeRefresh';
import {
  draftQueryDiffersFromActive,
  resolveDisplayedSearchQuery,
  shouldAcceptSearchSubmit,
} from '../utils/searchSession';
import { isVoicePickerValue, LANGUAGE_PACKS } from '../voice/languagePacks';
import { formatProgress } from '../voice/modelCache';
import { useVoiceSearch } from '../voice/useVoiceSearch';

function refreshToOriginalUrl(event: ReactMouseEvent<HTMLAnchorElement>) {
  const action = resolveHomeRefreshAction(
    event,
    currentRelativeUrl(window.location),
  );
  if (action === 'ignore') return;
  event.preventDefault();
  if (action === 'reload') {
    window.location.reload();
    return;
  }
  window.location.assign(ORIGINAL_HOME_PATH);
}

const EXAMPLE_DISHES = [
  'súp cua',
  'something noodle soup and spicy',
  'súp cua with quail egg',
  'bún bò huế',
  'xiao long bao',
  'khao soi',
  'birria tacos',
  'Vietnamese',
];

interface SearchBarProps {
  query: string;
  onQueryChange: (v: string) => void;
  locationInput: string;
  onLocationInputChange: (v: string) => void;
  committedLocation: CommittedLocation;
  locationInputRef?: RefObject<HTMLInputElement | null>;
  locationInvalid?: boolean;
  activePresetId: string | null;
  presets: BayAreaPreset[];
  onSelectPreset: (preset: BayAreaPreset) => void;
  onUseMyLocation: () => void;
  locatingGps: boolean;
  geocoding?: boolean;
  radiusMiles: number;
  onRadiusChange: (miles: number) => void;
  onRadiusDragStart?: () => void;
  onRadiusCommit?: (miles: number) => void;
  onRadiusDragCancel?: () => void;
  widenNotice?: WidenNotice | null;
  onSubmit: (overrideQuery?: string) => void;
  loading: boolean;
  activeQuery?: string | null;
  mockMode: boolean;
  searchSource?: 'local_index' | 'live_pipeline' | 'mock' | null;
  expansion: DishExpansion | null;
  hasSearched: boolean;
}

export function SearchBar({
  query,
  onQueryChange,
  locationInput,
  onLocationInputChange,
  committedLocation,
  locationInputRef,
  locationInvalid = false,
  activePresetId,
  presets,
  onSelectPreset,
  onUseMyLocation,
  locatingGps,
  geocoding = false,
  radiusMiles,
  onRadiusChange,
  onRadiusDragStart,
  onRadiusCommit,
  onRadiusDragCancel,
  widenNotice = null,
  onSubmit,
  loading,
  activeQuery = null,
  mockMode,
  searchSource,
  expansion,
  hasSearched,
}: SearchBarProps) {
  const [emptyQueryError, setEmptyQueryError] = useState<string | null>(null);
  const [mobileFormExpanded, dispatchMobileForm] = useReducer(
    reduceMobileFormExpanded,
    hasSearched,
    getInitialMobileFormExpanded,
  );
  const prevHasSearchedRef = useRef(hasSearched);
  const dishInputRef = useRef<HTMLInputElement | null>(null);
  const internalLocationInputRef = useRef<HTMLInputElement | null>(null);
  const resolvedLocationInputRef = locationInputRef ?? internalLocationInputRef;

  const voice = useVoiceSearch({
    query,
    onQueryChange,
    context: EXAMPLE_DISHES.join('\n'),
    onFinal: (text) => {
      dispatchMobileForm({ type: 'search_submitted' });
      onSubmit(text);
    },
  });

  useEffect(() => {
    if (prevHasSearchedRef.current !== hasSearched) {
      prevHasSearchedRef.current = hasSearched;
      dispatchMobileForm({ type: 'sync_has_searched', hasSearched });
    }
  }, [hasSearched]);

  useEffect(() => {
    if (!hasSearched || !mobileFormExpanded) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dispatchMobileForm({ type: 'collapse' });
        requestAnimationFrame(() =>
          document.getElementById('mobile-search-toggle')?.focus(),
        );
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasSearched, mobileFormExpanded]);

  const isMobileCompact = shouldShowCompactMobileBar(
    hasSearched,
    mobileFormExpanded,
  );
  const displayedQuery = resolveDisplayedSearchQuery({
    draftQuery: query,
    activeQuery,
    hasSearched,
    searchInFlight: loading,
  });
  const mobileSummary = formatMobileHeaderSummary({
    query: displayedQuery,
    locationLabel: committedLocation.label,
    radiusMiles,
  });

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== '/' ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.defaultPrevented
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
      }
      e.preventDefault();
      if (isMobileCompact) {
        dispatchMobileForm({ type: 'toggle' });
        requestAnimationFrame(() => {
          const input = dishInputRef.current;
          if (input) {
            input.focus();
            input.select();
          }
        });
        return;
      }
      const input = dishInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isMobileCompact]);

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.currentTarget.blur();
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    voice.cancel(false);
    if (!shouldAcceptSearchSubmit({ geocoding, query })) {
      if (!query.trim()) {
        setEmptyQueryError('Enter a dish, cuisine, or craving to search.');
        dishInputRef.current?.focus();
      }
      return;
    }
    setEmptyQueryError(null);
    dispatchMobileForm({ type: 'search_submitted' });
    onSubmit();
  };

  const voiceBusy = voice.status === 'loading' || voice.status === 'finishing';
  const voiceListening = voice.status === 'listening';
  const voiceMessage = voice.error
    ? voice.error
    : voice.progress
      ? formatProgress(voice.progress)
      : voiceListening
        ? 'Listening… click the mic again to stop.'
        : voice.status === 'finishing'
          ? 'Finishing transcription…'
          : null;

  const regionWord = committedLocation.isBayArea ? 'Bay Area' : 'nearby';
  const heroHeading = buildHeroHeading({
    query: displayedQuery,
    committedLocation,
    expansion,
    hasSearched,
  });
  const queryDraftDirty = draftQueryDiffersFromActive(query, displayedQuery);
  const showCheckingButton = loading && !queryDraftDirty;

  const heroSubtitle =
    hasSearched && expansion
      ? expansion.queryType === 'non_food'
        ? expansion.rejectionReason ||
          `"${expansion.rawQuery || expansion.canonicalName}" doesn't look like a dish, cuisine, or food craving. Try a dish name, cuisine, or flavor craving.`
        : expansion.selectedDishes && expansion.selectedDishes.length > 1
          ? loading
            ? `Checking real menus and diner mentions across ${expansion.selectedDishes.join(', ')}.`
            : `Checked real menus and diner mentions across ${expansion.selectedDishes.join(', ')}.`
          : expansion.queryType === 'vibe'
            ? `Matched your craving to ${expansion.suggestedDishes?.slice(0, 4).join(', ') || expansion.canonicalName} across ${regionWord} menus.`
            : expansion.queryType === 'cuisine'
              ? `Showing nearby ${expansion.canonicalName} restaurants within your straight-line radius.`
              : loading
                ? `Checking real menus and diner mentions for ${expansion.variants.slice(0, 5).join(', ')}.`
                : `Checked real menus and diner mentions for ${expansion.variants.slice(0, 5).join(', ')}.`
      : loading && displayedQuery.trim()
        ? `Checking real ${regionWord} menus for ${displayedQuery.trim()}.`
        : `Type an exact dish, a cuisine, or a flavor craving to check real ${regionWord} menus inside your radius.`;

  const draftDirty = isDraftLocationDirty(locationInput, committedLocation);
  const committedShort = formatShortCityLabel(
    committedLocation.label,
    committedLocation.isBayArea ? 'Bay Area' : 'selected area',
  );
  const trimmedDraft = cleanLocationInput(locationInput);

  const modeTagLabel =
    searchSource === 'local_index'
      ? 'Local Menu Index'
      : mockMode
        ? 'Sample Bay Area data'
        : 'Live menu check';

  return (
    <>
      <header
        className={`zine-top ${isMobileCompact ? 'mobile-compact' : 'mobile-expanded'}`}
      >
        <div className="zine-top-inner">
          <div className="zine-brand-row">
            <a
              className="zine-mark"
              href={ORIGINAL_HOME_PATH}
              aria-label="OnTheMenu home"
              onClick={refreshToOriginalUrl}
            >
              OnTheMenu
            </a>

            {hasSearched && isMobileCompact && (
              <button
                type="button"
                id="mobile-search-toggle"
                className="mobile-search-pill"
                aria-expanded={mobileFormExpanded}
                aria-controls="zine-search-form"
                aria-label={mobileSummary.ariaLabel}
                onClick={() => {
                  dispatchMobileForm({ type: 'toggle' });
                  requestAnimationFrame(() =>
                    document.getElementById('dish-query-input')?.focus(),
                  );
                }}
              >
                <Search
                  size={15}
                  className="mobile-pill-icon"
                  aria-hidden="true"
                />
                <span className="mobile-pill-text">
                  <span className="mobile-pill-query">
                    {mobileSummary.queryText}
                  </span>
                  <span className="mobile-pill-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="mobile-pill-meta">
                    {mobileSummary.metaText}
                  </span>
                </span>
                <ChevronDown
                  size={15}
                  className="mobile-pill-chevron"
                  aria-hidden="true"
                />
              </button>
            )}

            {hasSearched && mobileFormExpanded && (
              <button
                type="button"
                id="mobile-search-collapse"
                className="mobile-search-close"
                aria-expanded={true}
                aria-controls="zine-search-form"
                aria-label="Collapse search form"
                onClick={() => {
                  dispatchMobileForm({ type: 'collapse' });
                  requestAnimationFrame(() =>
                    document.getElementById('mobile-search-toggle')?.focus(),
                  );
                }}
              >
                <X size={16} aria-hidden="true" />
                <span>Close</span>
              </button>
            )}
          </div>

          <form
            id="zine-search-form"
            className={`zine-form ${isMobileCompact ? 'is-mobile-collapsed' : ''}`}
            onSubmit={handleFormSubmit}
          >
            <div className="zine-field">
              <label className="sr-only" htmlFor="dish-query-input">
                Dish, cuisine, or craving
              </label>
              <Utensils size={16} className="zine-field-icon" aria-hidden="true" />
              <input
                ref={dishInputRef}
                id="dish-query-input"
                type="text"
                className="zine-input"
                value={query}
                onChange={(e) => {
                  voice.cancel(false);
                  if (emptyQueryError) setEmptyQueryError(null);
                  onQueryChange(e.target.value);
                }}
                onKeyDown={handleInputKeyDown}
                placeholder="Dish, cuisine, or craving (e.g. súp cua, spicy noodle soup)"
                autoComplete="off"
                enterKeyHint="search"
                spellCheck={false}
                maxLength={120}
                aria-invalid={emptyQueryError ? 'true' : undefined}
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="field-clear-btn"
                  aria-label="Clear dish search"
                  title="Clear dish search"
                  onClick={() => {
                    voice.cancel(false);
                    onQueryChange('');
                    dishInputRef.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
              <select
                id="voice-lang-select"
                className="voice-lang"
                value={voice.picker}
                disabled={voiceListening || voiceBusy}
                aria-label="Voice search language"
                title="Voice search language"
                onChange={(e) => {
                  const value = e.target.value;
                  if (isVoicePickerValue(value)) voice.setPicker(value);
                }}
              >
                <option value="auto">Auto</option>
                {LANGUAGE_PACKS.map((pack) => (
                  <option key={pack.id} value={pack.id}>
                    {pack.shortLabel}
                  </option>
                ))}
              </select>
              <button
                id="voice-search-btn"
                type="button"
                className={`gps-btn voice-btn${voiceListening ? ' listening' : ''}`}
                onClick={voice.toggle}
                disabled={voiceBusy}
                title={voiceListening ? 'Stop voice search' : 'Search by voice'}
                aria-label={voiceListening ? 'Stop voice search' : 'Search by voice'}
                aria-pressed={voiceListening}
              >
                {voiceBusy ? (
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                ) : voiceListening ? (
                  <MicOff size={16} aria-hidden="true" />
                ) : (
                  <Mic size={16} aria-hidden="true" />
                )}
              </button>
            </div>

            <div className={`zine-field ${locationInvalid ? 'zine-field-invalid' : ''}`}>
              <label className="sr-only" htmlFor="location-input">
                City, ZIP code, or street address
              </label>
              <MapPin size={16} className="zine-field-icon" aria-hidden="true" />
              <input
                ref={resolvedLocationInputRef}
                id="location-input"
                type="text"
                className="zine-input"
                value={locationInput}
                onChange={(e) => onLocationInputChange(e.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder="City, ZIP code, or street address"
                autoComplete="off"
                enterKeyHint="search"
                spellCheck={false}
                aria-invalid={locationInvalid ? 'true' : undefined}
              />
              {locationInput.length > 0 && (
                <button
                  type="button"
                  className="field-clear-btn"
                  aria-label="Clear location"
                  title="Clear location"
                  onClick={() => {
                    onLocationInputChange('');
                    resolvedLocationInputRef.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
              <button
                id="gps-location-btn"
                type="button"
                className="gps-btn"
                onClick={onUseMyLocation}
                disabled={locatingGps || geocoding}
                title="Use my current location"
                aria-label="Use my current location"
              >
                {locatingGps ? (
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                ) : (
                  <Crosshair size={16} aria-hidden="true" />
                )}
              </button>
            </div>

            <div className="zine-radius">
              {(() => {
                const radiusLabel = formatRadiusSliderLabel({
                  sliderMiles: radiusMiles,
                  widenNotice,
                  hasSearched,
                });
                return (
                  <>
                    <div className="zine-radius-top">
                      <label htmlFor="radius-slider">Radius</label>
                      <span>{radiusLabel.valueText}</span>
                    </div>
                    <input
                      id="radius-slider"
                      type="range"
                      min={1}
                      max={25}
                      step={1}
                      value={radiusMiles}
                      aria-valuetext={radiusLabel.ariaValueText}
                      onPointerDown={(e) => {
                        try {
                          e.currentTarget.setPointerCapture?.(e.pointerId);
                        } catch {
                          // Ignore synthetic/unsupported pointer capture errors
                        }
                        onRadiusDragStart?.();
                      }}
                      onTouchStart={() => onRadiusDragStart?.()}
                      onChange={(e) => onRadiusChange(Number(e.target.value))}
                      onPointerUp={(e) => {
                        try {
                          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                            e.currentTarget.releasePointerCapture?.(e.pointerId);
                          }
                        } catch {
                          // Ignore synthetic/unsupported pointer capture errors
                        }
                        onRadiusCommit?.(Number(e.currentTarget.value));
                      }}
                      onTouchEnd={(e) =>
                        onRadiusCommit?.(Number(e.currentTarget.value))
                      }
                      onPointerCancel={(e) => {
                        try {
                          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                            e.currentTarget.releasePointerCapture?.(e.pointerId);
                          }
                        } catch {
                          // Ignore synthetic/unsupported pointer capture errors
                        }
                        onRadiusDragCancel?.();
                      }}
                      onTouchCancel={() => onRadiusDragCancel?.()}
                      onBlur={() => onRadiusDragCancel?.()}
                    />
                    {radiusLabel.badgeText && (
                      <span className="radius-widened-pill" role="status">
                        {radiusLabel.badgeText}
                      </span>
                    )}
                  </>
                );
              })()}
            </div>

            <button
              id="search-submit-btn"
              type="submit"
              className="zine-go"
              disabled={geocoding || !query.trim()}
            >
              {geocoding ? (
                <>
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                  Locating…
                </>
              ) : showCheckingButton ? (
                <>
                  <Loader2 size={16} className="spin" aria-hidden="true" />
                  Checking
                </>
              ) : (
                <>
                  <Search size={16} aria-hidden="true" />
                  Find dish
                </>
              )}
            </button>
          </form>
        </div>
        {emptyQueryError && (
          <p className="query-inline-error" role="alert">
            {emptyQueryError}
          </p>
        )}
        {voiceMessage && (
          <p
            className={`voice-inline${voice.error ? ' voice-inline-error' : ''}`}
            role={voice.error ? 'alert' : 'status'}
          >
            {voiceMessage}
            {voice.progress && voice.progress.total > 0 && (
              <span className="voice-progress-track" aria-hidden="true">
                <span
                  className="voice-progress-fill"
                  style={{
                    width: `${Math.min(100, Math.round((voice.progress.loaded / voice.progress.total) * 100))}%`,
                  }}
                />
              </span>
            )}
          </p>
        )}
      </header>

      <section
        className={`dish-banner${hasSearched ? ' is-searched' : ''}`}
        aria-label="Active dish and Bay Area quick picks"
      >
        <div className="banner-inner">
          <div className="banner-row">
            <div className="banner-copy">
              <h1 className="big-dish-title">{heroHeading}</h1>
              <p className="banner-sub">{heroSubtitle}</p>
              {hasSearched && draftDirty && !geocoding && !locationInvalid && (
                <p className="location-draft-hint" role="status">
                  {trimmedDraft
                    ? `Showing results for ${committedShort} — press Find dish to search "${trimmedDraft}".`
                    : `Showing results for ${committedShort} — enter a location and press Find dish.`}
                </p>
              )}
              {(hasSearched || loading) && queryDraftDirty && !geocoding && (
                <p className="location-draft-hint" role="status">
                  {query.trim()
                    ? `Showing results for "${displayedQuery.trim()}" — press Find dish to search "${query.trim()}".`
                    : `Showing results for "${displayedQuery.trim()}" — enter a dish and press Find dish.`}
                </p>
              )}
            </div>
            <span className="mode-tag">{modeTagLabel}</span>
          </div>

          <div className="chip-strip">
            <div className="chip-set" role="group" aria-label="Example dishes and cravings">
              <span className="chip-caption">Try</span>
              {EXAMPLE_DISHES.map((dish) => {
                const isActive = query.trim().toLowerCase() === dish.toLowerCase();
                return (
                  <button
                    key={dish}
                    type="button"
                    disabled={geocoding}
                    aria-pressed={isActive}
                    className={`zine-chip ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      voice.cancel(false);
                      dispatchMobileForm({ type: 'example_chip_selected' });
                      onQueryChange(dish);
                      onSubmit(dish);
                    }}
                  >
                    {dish}
                  </button>
                );
              })}
            </div>

            <div className="chip-set" role="group" aria-label="Bay Area cities">
              <span className="chip-caption">Bay Area</span>
              {presets.slice(0, 9).map((preset) => {
                const isActive = activePresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={isActive}
                    className={`zine-chip ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      if (query.trim().length > 0) {
                        dispatchMobileForm({ type: 'preset_selected' });
                      }
                      onSelectPreset(preset);
                    }}
                  >
                    {preset.shortLabel}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
