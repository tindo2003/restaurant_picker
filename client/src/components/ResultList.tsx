import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import type { DishExpansion, VerifiedRestaurant } from '../../../shared/types';
import { RestaurantCard } from './RestaurantCard';

interface ResultListProps {
  verified: VerifiedRestaurant[];
  similar: VerifiedRestaurant[];
  unverified: VerifiedRestaurant[];
  expansion: DishExpansion | null;
  selectedPlaceId: string | null;
  onSelectPlace: (placeId: string) => void;
  showUnverified: boolean;
  onToggleUnverified: () => void;
  hasMore: boolean;
  remainingUnchecked: number;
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
  onSelectPlace,
  showUnverified,
  onToggleUnverified,
  hasMore,
  remainingUnchecked,
  loading,
  loadingMore,
  hasSearched,
  onLoadMore,
}: ResultListProps) {
  const modifiers = expansion?.modifiers ?? [];
  const showSimilarSection = similar.length > 0 && verified.length < 3;

  if (!hasSearched) {
    return (
      <div className="empty-state">
        <h2>Craving a specific dish in the Bay Area?</h2>
        <p>
          Type an exact dish like <strong>súp cua</strong>, a cuisine, or a vibe like{' '}
          <strong>something noodle soup and spicy</strong>, pick your Bay Area spot and
          straight-line radius, and DishMap will verify real menus and reviews instead
          of dumping generic restaurant lists.
        </p>
      </div>
    );
  }

  if (!loading && verified.length === 0 && similar.length === 0) {
    return (
      <div className="cards-list">
        <div className="empty-state">
          <h2>No verified matches found in this radius</h2>
          <p>
            Try adjusting your filters (like turning off “Confirmed on menu only” or “Open
            now”), widening your radius, or checking the nearby spots below.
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
            {showUnverified &&
              unverified.map((r) => (
                <RestaurantCard
                  key={r.placeId}
                  restaurant={r}
                  selected={selectedPlaceId === r.placeId}
                  modifiers={modifiers}
                  onSelect={onSelectPlace}
                />
              ))}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="cards-list">
      {verified.map((r) => (
        <RestaurantCard
          key={r.placeId}
          restaurant={r}
          selected={selectedPlaceId === r.placeId}
          modifiers={modifiers}
          onSelect={onSelectPlace}
        />
      ))}

      {showSimilarSection && (
        <>
          <div className="section-heading">
            <h2>Similar dishes nearby</h2>
            <span>Close culinary cousins</span>
          </div>
          {similar.map((r) => (
            <RestaurantCard
              key={r.placeId}
              restaurant={r}
              selected={selectedPlaceId === r.placeId}
              modifiers={modifiers}
              onSelect={onSelectPlace}
            />
          ))}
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
              Checking more nearby spots…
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

          {showUnverified &&
            unverified.map((r) => (
              <RestaurantCard
                key={r.placeId}
                restaurant={r}
                selected={selectedPlaceId === r.placeId}
                modifiers={modifiers}
                onSelect={onSelectPlace}
              />
            ))}
        </>
      )}
    </div>
  );
}
