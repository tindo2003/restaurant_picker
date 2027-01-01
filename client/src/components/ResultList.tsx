import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import type { DishExpansion, VerifiedRestaurant } from '../../../shared/types';
import { RestaurantCard } from './RestaurantCard';

const SKELETON_CARD_COUNT = 4;

interface ResultListProps {
  verified: VerifiedRestaurant[];
  similar: VerifiedRestaurant[];
  unverified: VerifiedRestaurant[];
  expansion: DishExpansion | null;
  selectedPlaceId: string | null;
  activeDishChipId?: string | null;
  searchId?: string | null;
  onSelectPlace: (placeId: string) => void;
  showUnverified: boolean;
  onToggleUnverified: () => void;
  hasMore: boolean;
  remainingUnchecked: number;
  geocoding?: boolean;
  expanding?: boolean;
  loading: boolean;
  loadingMore: boolean;
  hasSearched: boolean;
  onLoadMore: () => void;
}

export function ResultList({
  verified,
  similar,
  unverified,
  expansion,
  selectedPlaceId,
  activeDishChipId = null,
  searchId = null,
  onSelectPlace,
  showUnverified,
  onToggleUnverified,
  hasMore,
  remainingUnchecked,
  geocoding = false,
  expanding = false,
  loading,
  loadingMore,
  hasSearched,
  onLoadMore,
}: ResultListProps) {
  const modifiers = expansion?.modifiers ?? [];
  const showSimilarSection = similar.length > 0;
  const isInitialLoading = geocoding || expanding || loading;

  if (isInitialLoading && verified.length === 0 && similar.length === 0) {
    return (
      <div
        className="clippings-grid"
        role="status"
        aria-busy="true"
        aria-label="Loading restaurant matches"
      >
        {Array.from({ length: SKELETON_CARD_COUNT }, (_, idx) => (
          <article
            key={idx}
            className="clipping clipping-skeleton"
            aria-hidden="true"
          >
            <div className="skeleton-band">
              <span className="skeleton-bar skeleton-bar--title" />
              <span className="skeleton-bar skeleton-bar--price" />
            </div>
            <div className="clipping-body">
              <div className="place-row">
                <span className="skeleton-bar skeleton-bar--place" />
                <span className="skeleton-bar skeleton-bar--dist" />
              </div>
              <div className="skeleton-meta-row">
                <span className="skeleton-bar skeleton-bar--meta" />
                <span className="skeleton-bar skeleton-bar--meta-short" />
              </div>
              <span className="skeleton-bar skeleton-bar--line" />
              <span className="skeleton-bar skeleton-bar--line-short" />
              <div className="clipping-foot">
                <span className="skeleton-bar skeleton-bar--stamp" />
                <span className="skeleton-bar skeleton-bar--link" />
              </div>
            </div>
          </article>
        ))}
      </div>
    );
  }

  if (!hasSearched) {
    return (
      <div className="empty-state">
        <h2>Search by the exact dish you want</h2>
        <p>
          Pick a Bay Area city, set your straight-line radius, and enter a dish like{' '}
          <strong>súp cua</strong> or a craving like{' '}
          <strong>something noodle soup and spicy</strong>. DishMap checks real menus
          and diner mentions so you don&apos;t have to dig through dozens of listings.
        </p>
      </div>
    );
  }

  if (!isInitialLoading && expansion?.queryType === 'non_food') {
    return (
      <div className="empty-state">
        <h2>That doesn&apos;t look like a food search</h2>
        <p>
          {expansion.rejectionReason ||
            `"${expansion.rawQuery || expansion.canonicalName}" doesn't look like a dish, cuisine, or food craving. Try a dish name, cuisine, or flavor craving.`}
        </p>
      </div>
    );
  }

  if (!isInitialLoading && verified.length === 0 && similar.length === 0) {
    return (
      <div className="status-stack">
        <div className="empty-state">
          <h2>No verified matches inside this circle</h2>
          <p>
            Turn off &ldquo;On menu only&rdquo; or &ldquo;Open now&rdquo;, widen your
            radius slider, or inspect the unverified nearby spots below.
          </p>
        </div>

        {unverified.length > 0 && (
          <>
            <button
              id="toggle-unverified-btn"
              type="button"
              className="secondary-btn"
              onClick={onToggleUnverified}
            >
              {showUnverified ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              {showUnverified ? 'Hide' : 'Show'} {unverified.length} unverified nearby{' '}
              {expansion?.inferredCuisine || ''} spots
            </button>
            {showUnverified && (
              <div className="clippings-grid">
                {unverified.map((r, idx) => (
                  <RestaurantCard
                    key={r.placeId}
                    restaurant={r}
                    rank={idx + 1}
                    searchId={searchId}
                    selected={selectedPlaceId === r.placeId}
                    modifiers={modifiers}
                    activeDishChipId={activeDishChipId}
                    onSelect={onSelectPlace}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="status-stack">
      {verified.length > 0 && (
        <div className="clippings-grid">
          {verified.map((r, idx) => (
            <RestaurantCard
              key={r.placeId}
              restaurant={r}
              rank={idx + 1}
              searchId={searchId}
              selected={selectedPlaceId === r.placeId}
              modifiers={modifiers}
              activeDishChipId={activeDishChipId}
              onSelect={onSelectPlace}
            />
          ))}
        </div>
      )}

      {showSimilarSection && (
        <>
          <div className="section-heading">
            <h2>Similar dishes nearby</h2>
            <span>Close culinary cousins</span>
          </div>
          <div className="clippings-grid">
            {similar.map((r, idx) => (
              <RestaurantCard
                key={r.placeId}
                restaurant={r}
                rank={verified.length + idx + 1}
                searchId={searchId}
                selected={selectedPlaceId === r.placeId}
                modifiers={modifiers}
                activeDishChipId={activeDishChipId}
                onSelect={onSelectPlace}
              />
            ))}
          </div>
        </>
      )}

      {hasMore && (
        <button
          id="load-more-btn"
          type="button"
          className="secondary-btn"
          onClick={onLoadMore}
          disabled={loadingMore}
        >
          {loadingMore ? (
            <>
              <Loader2 size={15} className="spin" />
              Checking more nearby spots
            </>
          ) : (
            <>Check more nearby spots ({remainingUnchecked} remaining in radius)</>
          )}
        </button>
      )}

      {unverified.length > 0 && (
        <>
          <button
            id="toggle-unverified-btn"
            type="button"
            className="secondary-btn"
            onClick={onToggleUnverified}
          >
            {showUnverified ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            {showUnverified ? 'Hide' : 'Show'} {unverified.length} unverified nearby{' '}
            {expansion?.inferredCuisine || ''} spots
          </button>

          {showUnverified && (
            <div className="clippings-grid">
              {unverified.map((r, idx) => (
                <RestaurantCard
                  key={r.placeId}
                  restaurant={r}
                  rank={verified.length + similar.length + idx + 1}
                  searchId={searchId}
                  selected={selectedPlaceId === r.placeId}
                  modifiers={modifiers}
                  onSelect={onSelectPlace}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
