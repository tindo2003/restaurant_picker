import { RefreshCw } from 'lucide-react';
import type { PriceLevel } from '../../../shared/types';

export type SortMode = 'best' | 'distance' | 'rating';

export interface FilterState {
  openNow: boolean;
  confirmedOnly: boolean;
  price: PriceLevel | 'all';
  minRating: number;
  sortBy: SortMode;
}

interface FilterBarProps {
  filters: FilterState;
  onChange: (next: FilterState) => void;
  verifiedCount: number;
  effectiveRadiusMiles: number;
  onRefreshLive: () => void;
  loading: boolean;
  showRefresh: boolean;
}

export function FilterBar({
  filters,
  onChange,
  verifiedCount,
  effectiveRadiusMiles,
  onRefreshLive,
  loading,
  showRefresh,
}: FilterBarProps) {
  return (
    <section className="filter-bar" aria-label="Result filters">
      <div className="filter-top-row">
        <h2 className="result-summary">
          {verifiedCount} {verifiedCount === 1 ? 'verified spot' : 'verified spots'}
          <span className="result-submeta">within {effectiveRadiusMiles} mi</span>
        </h2>

        {showRefresh && (
          <button
            id="refresh-live-btn"
            type="button"
            className="refresh-live-btn"
            onClick={onRefreshLive}
            disabled={loading}
            title="Bypass the 7-day cache and re-check menus live"
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            Check again live
          </button>
        )}
      </div>

      <div className="chip-set">
        <button
          id="filter-confirmed-only"
          type="button"
          aria-pressed={filters.confirmedOnly}
          className={`zine-chip yellow ${filters.confirmedOnly ? 'active' : ''}`}
          onClick={() =>
            onChange({ ...filters, confirmedOnly: !filters.confirmedOnly })
          }
        >
          On menu only
        </button>

        <button
          id="filter-open-now"
          type="button"
          aria-pressed={filters.openNow}
          className={`zine-chip yellow ${filters.openNow ? 'active' : ''}`}
          onClick={() => onChange({ ...filters, openNow: !filters.openNow })}
        >
          Open now
        </button>

        {(['$', '$$', '$$$'] as const).map((tier) => (
          <button
            key={tier}
            type="button"
            aria-pressed={filters.price === tier}
            className={`zine-chip yellow ${filters.price === tier ? 'active' : ''}`}
            onClick={() =>
              onChange({
                ...filters,
                price: filters.price === tier ? 'all' : tier,
              })
            }
          >
            {tier}
          </button>
        ))}

        <select
          id="filter-min-rating"
          className="zine-select"
          aria-label="Minimum rating"
          value={filters.minRating}
          onChange={(e) =>
            onChange({ ...filters, minRating: Number(e.target.value) })
          }
        >
          <option value={0}>Any rating</option>
          <option value={4}>4.0+ stars</option>
          <option value={4.5}>4.5+ stars</option>
        </select>

        <select
          id="filter-sort"
          className="zine-select"
          aria-label="Sort results"
          value={filters.sortBy}
          onChange={(e) =>
            onChange({ ...filters, sortBy: e.target.value as SortMode })
          }
        >
          <option value="best">Best match</option>
          <option value="distance">Closest first</option>
          <option value="rating">Highest rated</option>
        </select>
      </div>
    </section>
  );
}
