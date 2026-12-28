import { Compass } from 'lucide-react';
import type { DishExpansion } from '../../../shared/types';
import type { WidenNotice } from '../hooks/useDishSearch';

interface ProgressBannerProps {
  expansion: DishExpansion | null;
  widenNotice: WidenNotice | null;
  loading: boolean;
  loadingMore: boolean;
  statusMessage: string;
  checked: number;
  total: number;
  error: string | null;
  onSelectSuggestedDish: (dish: string) => void;
}

export function ProgressBanner({
  expansion,
  widenNotice,
  loading,
  loadingMore,
  statusMessage,
  checked,
  total,
  error,
  onSelectSuggestedDish,
}: ProgressBannerProps) {
  const pct =
    total > 0 ? Math.min(100, Math.round((checked / total) * 100)) : loading ? 18 : 0;

  return (
    <div className="status-stack">
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {expansion &&
        expansion.queryType === 'vibe' &&
        expansion.suggestedDishes &&
        expansion.suggestedDishes.length > 0 && (
          <div className="vibe-box">
            <span>Narrow to a specific dish for this craving:</span>
            <div className="chip-set">
              {expansion.suggestedDishes.map((dish) => (
                <button
                  key={dish}
                  type="button"
                  className="zine-chip"
                  onClick={() => onSelectSuggestedDish(dish)}
                >
                  {dish}
                </button>
              ))}
            </div>
          </div>
        )}

      {widenNotice && (
        <div className="widen-strip" role="status">
          <Compass size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            Widened straight-line radius from {widenNotice.fromMiles} mi to{' '}
            {widenNotice.toMiles} mi to find at least 3 verified matches (15 mi cap).
          </span>
        </div>
      )}

      {(loading || loadingMore) && (
        <div className="progress-box" role="status" aria-live="polite">
          <div className="progress-row">
            <span>{statusMessage || 'Checking nearby restaurant menus'}</span>
            {total > 0 && (
              <span>
                {checked} of {total} checked
              </span>
            )}
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}
    </div>
  );
}
