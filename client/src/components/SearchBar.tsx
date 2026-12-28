import { Crosshair, Loader2, MapPin, Search, Utensils } from 'lucide-react';
import type { FormEvent } from 'react';
import type { BayAreaPreset } from '../../../shared/types';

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
}: SearchBarProps) {
  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit();
  };

  return (
    <header className="top-header">
      <div className="header-inner">
        <div className="brand-row">
          <div className="brand-group">
            <h1 className="brand-title">DishMap</h1>
            <span className="brand-subtitle">
              Bay Area menu-verified dish &amp; craving finder
            </span>
          </div>
          <div
            className="mode-indicator"
            title={
              mockMode
                ? 'Running on built-in Bay Area demo data (zero API spend). Add keys in .env and set USE_MOCK_DATA=false for live lookups.'
                : 'Connected to live Places + Bedrock Nova 2 Lite + Gemini Search Grounding'
            }
          >
            <span className={`mode-dot ${mockMode ? 'mock' : ''}`} />
            {mockMode ? 'Demo Mode (Zero API Spend)' : 'Live Verification'}
          </div>
        </div>

        <form className="search-form" onSubmit={handleFormSubmit}>
          <label className="field-group" htmlFor="dish-query-input">
            <Utensils size={17} className="field-icon" aria-hidden="true" />
            <input
              id="dish-query-input"
              type="text"
              className="text-input"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Dish, cuisine, or vibe (e.g. súp cua, spicy noodle soup)"
              autoComplete="off"
            />
          </label>

          <label className="field-group" htmlFor="location-input">
            <MapPin size={17} className="field-icon" aria-hidden="true" />
            <input
              id="location-input"
              type="text"
              className="text-input"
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
                <Loader2 size={17} className="spin" />
              ) : (
                <Crosshair size={17} />
              )}
            </button>
          </label>

          <div className="radius-control">
            <div className="radius-header">
              <label htmlFor="radius-slider">Straight-line radius</label>
              <span className="radius-value">{radiusMiles} mi</span>
            </div>
            <input
              id="radius-slider"
              type="range"
              className="radius-slider"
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
            className="search-submit-btn"
            disabled={loading || !query.trim()}
          >
            {loading ? (
              <>
                <Loader2 size={17} className="spin" />
                Checking…
              </>
            ) : (
              <>
                <Search size={17} />
                Find Dish
              </>
            )}
          </button>
        </form>

        <div className="chips-bar">
          <div className="chip-cluster" role="group" aria-label="Example dishes">
            <span className="chip-label">Try</span>
            {EXAMPLE_DISHES.map((dish) => (
              <button
                key={dish}
                type="button"
                className={`chip-btn ${query.trim().toLowerCase() === dish.toLowerCase() ? 'active' : ''}`}
                onClick={() => {
                  onQueryChange(dish);
                  onSubmit(dish);
                }}
              >
                {dish}
              </button>
            ))}
          </div>

          <div className="chip-cluster" role="group" aria-label="Bay Area cities">
            <span className="chip-label">Bay Area</span>
            {presets.slice(0, 9).map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`chip-btn ${activePresetId === preset.id ? 'active' : ''}`}
                onClick={() => onSelectPreset(preset)}
              >
                {preset.shortLabel}
              </button>
            ))}
          </div>
        </div>
      </div>
    </header>
  );
}
