import { Crosshair, Loader2, MapPin, Mic, MicOff, Search, Utensils } from 'lucide-react';
import type { FormEvent } from 'react';
import type { BayAreaPreset, DishExpansion } from '../../../shared/types';
import { isVoicePickerValue, LANGUAGE_PACKS } from '../voice/languagePacks';
import { formatProgress } from '../voice/modelCache';
import { useVoiceSearch } from '../voice/useVoiceSearch';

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
  const voice = useVoiceSearch({
    query,
    onQueryChange,
    context: EXAMPLE_DISHES.join('\n'),
    onFinal: (text) => {
      onSubmit(text);
    },
  });

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    voice.cancel(false);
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
              <label className="zine-field-icon-label" htmlFor="dish-query-input">
                <Utensils size={16} className="zine-field-icon" aria-hidden="true" />
              </label>
              <input
                id="dish-query-input"
                type="text"
                className="zine-input"
                value={query}
                onChange={(e) => {
                  voice.cancel(false);
                  onQueryChange(e.target.value);
                }}
                placeholder="Dish, cuisine, or craving (e.g. súp cua, spicy noodle soup)"
                autoComplete="off"
                aria-label="Dish, cuisine, or craving"
              />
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
                  <Loader2 size={16} className="spin" />
                ) : voiceListening ? (
                  <MicOff size={16} />
                ) : (
                  <Mic size={16} />
                )}
              </button>
            </div>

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
                    voice.cancel(false);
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
