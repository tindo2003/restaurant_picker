import { Check, Compass, Moon, RefreshCw, Search, X } from 'lucide-react';
import type { DishExpansion } from '../../../shared/types';
import type { VibePickerState, WidenNotice } from '../hooks/useDishSearch';

interface ProgressBannerProps {
  expansion: DishExpansion | null;
  vibePicker: VibePickerState | null;
  widenNotice: WidenNotice | null;
  geocoding?: boolean;
  expanding: boolean;
  loading: boolean;
  loadingMore: boolean;
  statusMessage: string;
  checked: number;
  total: number;
  error: string | null;
  onCancel?: () => void;
  onToggleVibeDish: (dish: string) => void;
  onConfirmVibeSelection: () => void;
  onSearchVibeAsLiteral: () => void;
  onRefreshVibeIdeas: () => void;
}

export function ProgressBanner({
  expansion,
  vibePicker,
  widenNotice,
  geocoding = false,
  expanding,
  loading,
  loadingMore,
  statusMessage,
  checked,
  total,
  error,
  onCancel,
  onToggleVibeDish,
  onConfirmVibeSelection,
  onSearchVibeAsLiteral,
  onRefreshVibeIdeas,
}: ProgressBannerProps) {
  const isBusy = geocoding || expanding || loading || loadingMore;
  const pct =
    total > 0
      ? Math.min(100, Math.round((checked / total) * 100))
      : geocoding
        ? 12
        : expanding || loading
          ? 18
          : 0;

  return (
    <div className="status-stack">
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {vibePicker && (
        <section
          className="vibe-picker-box"
          aria-label="Pick dishes matching your craving"
        >
          <div className="vibe-picker-head">
            <div>
              <h2 className="vibe-picker-title">
                Pick 1–3 dishes for &ldquo;{vibePicker.expansion.rawQuery}&rdquo;
              </h2>
              <p className="vibe-picker-sub">
                Choose the specific Bay Area dishes you want DishMap to verify on
                menus before spending live search checks.
              </p>
            </div>
            <button
              type="button"
              className="vibe-text-btn"
              onClick={onRefreshVibeIdeas}
              title="Ask for fresh dish suggestions"
            >
              <RefreshCw size={13} />
              Refresh ideas
            </button>
          </div>

          <div
            className="chip-set"
            role="group"
            aria-label="Suggested Bay Area dishes"
          >
            {(vibePicker.expansion.suggestedDishes ?? []).map((dish) => {
              const selected = vibePicker.selectedDishes.includes(dish);
              const atCap =
                !selected && vibePicker.selectedDishes.length >= 3;
              return (
                <button
                  key={dish}
                  type="button"
                  aria-pressed={selected}
                  disabled={atCap}
                  className={`zine-chip vibe-dish-chip ${selected ? 'selected' : ''}`}
                  onClick={() => onToggleVibeDish(dish)}
                >
                  {selected && <Check size={13} strokeWidth={3} />}
                  {dish}
                </button>
              );
            })}
          </div>

          <div className="vibe-picker-actions">
            <button
              id="vibe-confirm-search-btn"
              type="button"
              className="zine-go vibe-confirm-btn"
              disabled={vibePicker.selectedDishes.length === 0}
              onClick={onConfirmVibeSelection}
            >
              <Search size={15} />
              {vibePicker.selectedDishes.length === 0
                ? 'Select at least 1 dish'
                : vibePicker.selectedDishes.length === 1
                  ? `Find ${vibePicker.selectedDishes[0]}`
                  : `Find selected dishes (${vibePicker.selectedDishes.length})`}
            </button>

            <button
              id="vibe-literal-search-btn"
              type="button"
              className="vibe-text-btn"
              onClick={onSearchVibeAsLiteral}
            >
              Search &ldquo;{vibePicker.expansion.rawQuery}&rdquo; as a literal dish
            </button>
          </div>
        </section>
      )}

      {!vibePicker && expansion?.openLateRequested && (
        <div className="late-strip" role="status">
          <Moon size={15} style={{ flexShrink: 0 }} />
          <span>Prioritizing restaurants open late (closing 10 PM or later).</span>
        </div>
      )}

      {widenNotice && (
        <div className="widen-strip" role="status">
          <Compass size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            Widened straight-line radius from {widenNotice.fromMiles} mi to{' '}
            {widenNotice.toMiles} mi to find at least 3 verified matches (15 mi
            cap).
          </span>
        </div>
      )}

      {isBusy && (
        <div className="progress-box" role="status" aria-live="polite">
          <div className="progress-row">
            <span>
              {statusMessage ||
                (geocoding
                  ? 'Locating address…'
                  : expanding
                    ? 'Matching your craving to Bay Area dishes…'
                    : 'Checking nearby restaurant menus')}
            </span>
            <div className="progress-row-right">
              {!geocoding && !expanding && total > 0 && (
                <span>
                  {checked} of {total} checked
                </span>
              )}
              {onCancel && (
                <button
                  id="cancel-search-btn"
                  type="button"
                  className="progress-cancel-btn"
                  onClick={onCancel}
                >
                  <X size={13} aria-hidden="true" />
                  Cancel
                </button>
              )}
            </div>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}
    </div>
  );
}
