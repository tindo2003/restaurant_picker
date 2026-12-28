import { Compass, Sparkles } from 'lucide-react';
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

      {expansion && expansion.queryType === 'dish' && (
        <div className="expansion-strip">
          <strong>{expansion.canonicalName}</strong>
          {expansion.modifiers.length > 0 && (
            <> · preferences: <strong>{expansion.modifiers.join(', ')}</strong></>
          )}
          <div className="alias-list">
            Also checking menu aliases:{' '}
            {expansion.variants.slice(0, 6).join(' · ')}
          </div>
        </div>
      )}

      {expansion && expansion.queryType === 'vibe' && (
        <div className="expansion-strip">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <Sparkles size={14} style={{ color: 'var(--accent-primary)', flexShrink: 0 }} />
            <span>
              Vibe match: <strong>{expansion.canonicalName}</strong> — checking menus for:
            </span>
          </div>
          {expansion.suggestedDishes && expansion.suggestedDishes.length > 0 ? (
            <div className="chip-cluster">
              {expansion.suggestedDishes.map((dish) => (
                <button
                  key={dish}
                  type="button"
                  className="chip-btn"
                  onClick={() => onSelectSuggestedDish(dish)}
                  title={`Narrow search specifically to ${dish}`}
                >
                  {dish}
                </button>
              ))}
            </div>
          ) : (
            <div className="alias-list">
              Checking menus for: {expansion.variants.slice(0, 6).join(' · ')}
            </div>
          )}
        </div>
      )}

      {widenNotice && (
        <div className="widen-banner" role="status">
          <Compass size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            Auto-widened radius from <strong>{widenNotice.fromMiles} mi</strong> to{' '}
            <strong>{widenNotice.toMiles} mi</strong> to find at least 3 verified matches
            (capped at 15 mi).
          </span>
        </div>
      )}

      {(loading || loadingMore) && (
        <div className="progress-card" role="status" aria-live="polite">
          <div className="progress-row">
            <span>{statusMessage || 'Checking restaurant menus…'}</span>
            {total > 0 && (
              <span className="result-submeta">
                {checked}/{total} checked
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
