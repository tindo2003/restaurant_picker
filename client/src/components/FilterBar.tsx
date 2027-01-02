import { Check, RefreshCw, RotateCcw, Share2 } from 'lucide-react';
import type { WidenNotice } from '../hooks/useDishSearch';
import {
  formatResultSummary,
  normalizeDishChipId,
  PRICE_TIERS,
  type FilterState,
  type GroundedDishChipWithCount,
  type SortMode,
} from '../utils/filterResults';
import { formatFilterRadiusLabel } from '../utils/radiusSync';

export type { FilterState, SortMode };

const PRICE_TIER_LABELS: Record<'$' | '$$' | '$$$' | '$$$$', string> = {
  $: 'Budget ($)',
  $$: 'Moderate ($$)',
  $$$: 'Upscale ($$$)',
  $$$$: 'Fine dining ($$$$)',
};

interface FilterBarProps {
  filters: FilterState;
  onChange: (next: FilterState) => void;
  onResetFilters: () => void;
  verifiedCount: number;
  similarCount: number;
  unfilteredVerifiedCount: number;
  unfilteredSimilarCount: number;
  activeFilterCount: number;
  effectiveRadiusMiles: number;
  widenNotice?: WidenNotice | null;
  onRefreshLive: () => void;
  loading: boolean;
  showRefresh: boolean;
  onShare?: () => void;
  linkCopied?: boolean;
  groundedChips?: GroundedDishChipWithCount[];
  activeDishChipId?: string | null;
  totalGroundedCount?: number;
  onSelectDishChip?: (
    chipId: string | null,
    options?: { filteredCount?: number },
  ) => void;
  isHydratingPlaces?: boolean;
}

export function FilterBar({
  filters,
  onChange,
  onResetFilters,
  verifiedCount,
  similarCount,
  unfilteredVerifiedCount,
  unfilteredSimilarCount,
  activeFilterCount,
  effectiveRadiusMiles,
  widenNotice = null,
  onRefreshLive,
  loading,
  showRefresh,
  onShare,
  linkCopied = false,
  groundedChips = [],
  activeDishChipId = null,
  totalGroundedCount = 0,
  onSelectDishChip,
  isHydratingPlaces = false,
}: FilterBarProps) {
  const hasActiveFilters = activeFilterCount > 0;
  const normalizedActiveDishChipId = normalizeDishChipId(activeDishChipId);
  const summaryText =
    loading && verifiedCount + similarCount === 0
      ? 'Searching…'
      : formatResultSummary({
          verifiedCount,
          similarCount,
          unfilteredVerifiedCount,
          unfilteredSimilarCount,
          hasActiveFilters,
        });

  return (
    <section className="filter-bar" aria-label="Result filters">
      <div className="filter-top-row">
        <h2 className="result-summary" aria-live="polite" aria-atomic="true">
          {summaryText}{' '}
          <span className="result-submeta">
            {formatFilterRadiusLabel(effectiveRadiusMiles, widenNotice)}
          </span>
          {isHydratingPlaces && (
            <span
              className="filter-hydrating-indicator"
              role="status"
              aria-live="polite"
            >
              Checking hours &amp; ratings…
            </span>
          )}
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

          {hasActiveFilters && (
            <button
              id="reset-filters-btn"
              type="button"
              className="filter-reset-btn"
              onClick={onResetFilters}
            >
              <RotateCcw size={13} aria-hidden="true" />
              Reset filters ({activeFilterCount})
            </button>
          )}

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
            aria-pressed={normalizedActiveDishChipId === null}
            className={`zine-chip grounded-dish-chip ${normalizedActiveDishChipId === null ? 'active' : ''}`}
            onClick={() =>
              onSelectDishChip(null, { filteredCount: totalGroundedCount })
            }
          >
            All <span className="grounded-chip-count">({totalGroundedCount})</span>
          </button>
          {groundedChips.map((chip) => {
            const isActive = normalizedActiveDishChipId === chip.id;
            const isZero = chip.filteredCount === 0;
            const isDisabled = isZero && !isActive;
            return (
              <button
                key={chip.id}
                type="button"
                aria-pressed={isActive}
                disabled={isDisabled}
                title={
                  isDisabled
                    ? 'No spots match this dish with your current filters'
                    : isZero && isActive
                      ? 'No spots match with current filters — click to clear dish filter'
                      : undefined
                }
                className={`zine-chip grounded-dish-chip ${isActive ? 'active' : ''} ${isZero ? 'is-zero' : ''}`}
                onClick={() =>
                  onSelectDishChip(chip.id, { filteredCount: chip.filteredCount })
                }
              >
                {chip.label}{' '}
                <span className="grounded-chip-count">({chip.filteredCount})</span>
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

        {PRICE_TIERS.map((tier) => (
          <button
            key={tier}
            type="button"
            aria-label={PRICE_TIER_LABELS[tier]}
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
