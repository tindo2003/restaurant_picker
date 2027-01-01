import { Crosshair, Loader2, MapPin, Search, Utensils, X } from 'lucide-react';
import { useEffect, useRef, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { BayAreaPreset, DishExpansion } from '../../../shared/types';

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
  const dishInputRef = useRef<HTMLInputElement | null>(null);
  const locationInputRef = useRef<HTMLInputElement | null>(null);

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
      const input = dishInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, []);

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.currentTarget.blur();
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (loading) return;
    if (!query.trim()) {
      dishInputRef.current?.focus();
      return;
    }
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
      <header className="zine-top">
        <div className="zine-top-inner">
          <span className="zine-mark">DishMap</span>

          <form className="zine-form" onSubmit={handleFormSubmit}>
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
                onChange={(e) => onQueryChange(e.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder="Dish, cuisine, or craving (e.g. súp cua, spicy noodle soup)"
                autoComplete="off"
                enterKeyHint="search"
                spellCheck={false}
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="field-clear-btn"
                  aria-label="Clear dish search"
                  title="Clear dish search"
                  onClick={() => {
                    onQueryChange('');
                    dishInputRef.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="zine-field">
              <label className="sr-only" htmlFor="location-input">
                Location
              </label>
              <MapPin size={16} className="zine-field-icon" aria-hidden="true" />
              <input
                ref={locationInputRef}
                id="location-input"
                type="text"
                className="zine-input"
                value={locationText}
                onChange={(e) => onLocationTextChange(e.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder="Bay Area city, ZIP, or street address"
                autoComplete="off"
                enterKeyHint="search"
                spellCheck={false}
              />
              {locationText.length > 0 && (
                <button
                  type="button"
                  className="field-clear-btn"
                  aria-label="Clear location"
                  title="Clear location"
                  onClick={() => {
                    onLocationTextChange('');
                    locationInputRef.current?.focus();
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
                disabled={locatingGps}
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
      </header>

      <section className="dish-banner" aria-label="Active dish and Bay Area quick picks">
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
                  onClick={() => onSelectPreset(preset)}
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
