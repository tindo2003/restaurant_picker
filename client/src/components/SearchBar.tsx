import { Crosshair, Loader2, MapPin, Search, Utensils } from 'lucide-react';
import type { FormEvent } from 'react';
import type { BayAreaPreset, DishExpansion } from '../../../shared/types';
import type { WidenNotice } from '../hooks/useDishSearch';
import { formatRadiusSliderLabel } from '../utils/radiusSync';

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
  onRadiusDragStart?: () => void;
  onRadiusCommit?: (miles: number) => void;
  onRadiusDragCancel?: () => void;
  widenNotice?: WidenNotice | null;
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
  onRadiusDragStart,
  onRadiusCommit,
  onRadiusDragCancel,
  widenNotice = null,
  onSubmit,
  loading,
  mockMode,
  searchSource,
  expansion,
  hasSearched,
}: SearchBarProps) {
  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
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
