import { Check, RefreshCw, Share2 } from 'lucide-react';
import type { GroundedDishChip, PriceLevel } from '../../../shared/types';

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
  onShare?: () => void;
  linkCopied?: boolean;
  groundedChips?: GroundedDishChip[];
  activeDishChipId?: string | null;
  totalGroundedCount?: number;
  onSelectDishChip?: (chipId: string | null) => void;
}

export function FilterBar({
  filters,
  onChange,
  verifiedCount,
  effectiveRadiusMiles,
  onRefreshLive,
  loading,
  showRefresh,
  onShare,
  linkCopied = false,
  groundedChips = [],
  activeDishChipId = null,
  totalGroundedCount = 0,
  onSelectDishChip,
}: FilterBarProps) {
  return (
    <section className="filter-bar" aria-label="Result filters">
      <div className="filter-top-row">
        <h2 className="result-summary">
          {verifiedCount} {verifiedCount === 1 ? 'verified spot' : 'verified spots'}
          <span className="result-submeta">within {effectiveRadiusMiles} mi</span>
        </h2>

        <div className="filter-top-actions">
          {onShare && (
            <button
              id="share-search-btn"
              type="button"
              className={`share-link-btn ${linkCopied ? 'copied' : ''}`}
              onClick={onShare}
              title="Copy shareable link to this search"
            >
              {linkCopied ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Share2 size={13} aria-hidden="true" />
              )}
              {linkCopied ? 'Link copied!' : 'Copy link'}
            </button>
          )}
          <span className="sr-only" role="status" aria-live="polite">
            {linkCopied ? 'Link copied to clipboard.' : ''}
          </span>

          {showRefresh && (
            <button
              id="refresh-live-btn"
              type="button"
              className="refresh-live-btn"
              onClick={onRefreshLive}
              disabled={loading}
              title="Search live web & Google Maps for additional spots and fresh menu checks"
            >
              <RefreshCw size={13} className={loading ? 'spin' : ''} aria-hidden="true" />
              Check again live
            </button>
          )}
        </div>
      </div>

      {groundedChips.length > 0 && onSelectDishChip && (
        <div
          className="grounded-chips-bar"
          role="group"
          aria-label="Filter by grounded matched dish"
        >
          <span className="chip-caption">Dishes</span>
          <button
            type="button"
            aria-pressed={activeDishChipId === null}
            className={`zine-chip grounded-dish-chip ${activeDishChipId === null ? 'active' : ''}`}
            onClick={() => onSelectDishChip(null)}
          >
            All <span className="grounded-chip-count">({totalGroundedCount})</span>
          </button>
          {groundedChips.map((chip) => {
            const isActive = activeDishChipId === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                aria-pressed={isActive}
                className={`zine-chip grounded-dish-chip ${isActive ? 'active' : ''}`}
                onClick={() => onSelectDishChip(chip.id)}
              >
                {chip.label}{' '}
                <span className="grounded-chip-count">({chip.restaurantCount})</span>
              </button>
            );
          })}
        </div>
      )}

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
