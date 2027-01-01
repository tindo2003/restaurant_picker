import {
  ChevronDown,
  Crosshair,
  Loader2,
  MapPin,
  Search,
  Utensils,
  X,
} from 'lucide-react';
import { useEffect, useReducer, useRef, type FormEvent } from 'react';
import type { BayAreaPreset, DishExpansion } from '../../../shared/types';
import {
  formatMobileHeaderSummary,
  getInitialMobileFormExpanded,
  reduceMobileFormExpanded,
  shouldShowCompactMobileBar,
} from '../utils/mobileHeader';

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
  locationText: string;
  onLocationTextChange: (v: string) => void;
  activePresetId: string | null;
  presets: BayAreaPreset[];
  onSelectPreset: (preset: BayAreaPreset) => void;
  onUseMyLocation: () => void;
  locatingGps: boolean;
  radiusMiles: number;
  onRadiusChange: (miles: number) => void;
  onSubmit: (overrideQuery?: string) => void;
  loading: boolean;
  mockMode: boolean;
  searchSource?: 'local_index' | 'live_pipeline' | 'mock' | null;
  expansion: DishExpansion | null;
  hasSearched: boolean;
}

export function SearchBar({
  query,
  onQueryChange,
  locationText,
  onLocationTextChange,
  activePresetId,
  presets,
  onSelectPreset,
  onUseMyLocation,
  locatingGps,
  radiusMiles,
  onRadiusChange,
  onSubmit,
  loading,
  mockMode,
  searchSource,
  expansion,
  hasSearched,
}: SearchBarProps) {
  const [mobileFormExpanded, dispatchMobileForm] = useReducer(
    reduceMobileFormExpanded,
    hasSearched,
    getInitialMobileFormExpanded,
  );
  const prevHasSearchedRef = useRef(hasSearched);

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
  const mobileSummary = formatMobileHeaderSummary({
    query,
    locationLabel: locationText,
    radiusMiles,
  });

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (loading || !query.trim()) return;
    dispatchMobileForm({ type: 'search_submitted' });
    onSubmit();
  };

  const cityShort = locationText.split(',')[0]?.trim() || 'Bay Area';
  const heroHeading =
    hasSearched && expansion
      ? expansion.queryType === 'non_food'
        ? `"${expansion.rawQuery || expansion.canonicalName}" doesn't look like food`
        : `${expansion.canonicalName} near ${cityShort}`
      : `${query.trim() || 'Bay Area dishes'} near ${cityShort}`;

  const heroSubtitle =
    hasSearched && expansion
      ? expansion.queryType === 'non_food'
        ? expansion.rejectionReason ||
          `"${expansion.rawQuery || expansion.canonicalName}" doesn't look like a dish, cuisine, or food craving. Try a dish name, cuisine, or flavor craving.`
        : expansion.selectedDishes && expansion.selectedDishes.length > 1
          ? `Checking real menus and diner mentions across ${expansion.selectedDishes.join(', ')}.`
          : expansion.queryType === 'vibe'
            ? `Matched your craving to ${expansion.suggestedDishes?.slice(0, 4).join(', ') || expansion.canonicalName} across Bay Area menus.`
            : expansion.queryType === 'cuisine'
              ? `Showing nearby ${expansion.canonicalName} restaurants within your straight-line radius.`
              : `Checking real menus and diner mentions for ${expansion.variants.slice(0, 5).join(', ')}.`
      : 'Type an exact dish, a cuisine, or a flavor craving to check real Bay Area menus inside your radius.';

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
            <div className="zine-mark">DishMap</div>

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
            <label className="zine-field" htmlFor="dish-query-input">
              <Utensils size={16} className="zine-field-icon" aria-hidden="true" />
              <input
                id="dish-query-input"
                type="text"
                className="zine-input"
                value={query}
                onChange={(e) => onQueryChange(e.target.value)}
                placeholder="Dish, cuisine, or craving (e.g. súp cua, spicy noodle soup)"
                autoComplete="off"
              />
            </label>

            <label className="zine-field" htmlFor="location-input">
              <MapPin size={16} className="zine-field-icon" aria-hidden="true" />
              <input
                id="location-input"
                type="text"
                className="zine-input"
                value={locationText}
                onChange={(e) => onLocationTextChange(e.target.value)}
                placeholder="Bay Area city, ZIP, or street address"
                autoComplete="off"
              />
              <button
                id="gps-location-btn"
                type="button"
                className="gps-btn"
                onClick={onUseMyLocation}
                disabled={locatingGps}
                title="Use my current location"
                aria-label="Use my current location"
              >
                {locatingGps ? (
                  <Loader2 size={16} className="spin" />
                ) : (
                  <Crosshair size={16} />
                )}
              </button>
            </label>

            <div className="zine-radius">
              <div className="zine-radius-top">
                <label htmlFor="radius-slider">Radius</label>
                <span>{radiusMiles} mi</span>
              </div>
              <input
                id="radius-slider"
                type="range"
                min={1}
                max={25}
                step={1}
                value={radiusMiles}
                onChange={(e) => onRadiusChange(Number(e.target.value))}
              />
            </div>

            <button
              id="search-submit-btn"
              type="submit"
              className="zine-go"
              disabled={loading || !query.trim()}
            >
              {loading ? (
                <>
                  <Loader2 size={16} className="spin" />
                  Checking
                </>
              ) : (
                <>
                  <Search size={16} />
                  Find dish
                </>
              )}
            </button>
          </form>
        </div>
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
            </div>
            <span className="mode-tag">{modeTagLabel}</span>
          </div>

          <div className="chip-strip">
            <div className="chip-set" role="group" aria-label="Example dishes and cravings">
              <span className="chip-caption">Try</span>
              {EXAMPLE_DISHES.map((dish) => (
                <button
                  key={dish}
                  type="button"
                  className={`zine-chip ${query.trim().toLowerCase() === dish.toLowerCase() ? 'active' : ''}`}
                  onClick={() => {
                    dispatchMobileForm({ type: 'example_chip_selected' });
                    onQueryChange(dish);
                    onSubmit(dish);
                  }}
                >
                  {dish}
                </button>
              ))}
            </div>

            <div className="chip-set" role="group" aria-label="Bay Area cities">
              <span className="chip-caption">Bay Area</span>
              {presets.slice(0, 9).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`zine-chip ${activePresetId === preset.id ? 'active' : ''}`}
                  onClick={() => {
                    if (query.trim().length > 0) {
                      dispatchMobileForm({ type: 'preset_selected' });
                    }
                    onSelectPreset(preset);
                  }}
                >
                  {preset.shortLabel}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
