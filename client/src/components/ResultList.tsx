import { useCallback, useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, Loader2, RotateCcw } from 'lucide-react';
import type { DishExpansion, VerifiedRestaurant } from '../../../shared/types';
import {
  createScrollArmedHydrationObserver,
  type ScrollArmedHydrationController,
} from '../utils/placesHydration';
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
  hydratingKeys?: ReadonlySet<string>;
  onHydrateKeys?: (keys: string[]) => void;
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
  nowMs?: number;
  onLoadMore: () => void;
  effectiveRadiusMiles: number;
  isFilterEmpty: boolean;
  activeFilterLabels: string[];
  unfilteredMatchCount: number;
  hiddenUnverifiedCount: number;
  onResetFilters: () => void;
}

export function ResultList({
  verified,
  similar,
  unverified,
  expansion,
  selectedPlaceId,
  activeDishChipId = null,
  searchId = null,
  hydratingKeys,
  onHydrateKeys,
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
  nowMs,
  onLoadMore,
  effectiveRadiusMiles,
  isFilterEmpty,
  activeFilterLabels,
  unfilteredMatchCount,
  hiddenUnverifiedCount,
  onResetFilters,
}: ResultListProps) {
  const modifiers = expansion?.modifiers ?? [];
  const showSimilarSection = similar.length > 0;
  const isInitialLoading = geocoding || expanding || loading;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<ScrollArmedHydrationController | null>(null);
  const observedElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const refCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(
    new Map(),
  );
  const onHydrateKeysRef = useRef(onHydrateKeys);
  onHydrateKeysRef.current = onHydrateKeys;

  // StrictMode-safe scroll-armed IntersectionObserver (rootMargin: '0px', 150ms debounce, max 6 keys/batch)
  useEffect(() => {
    const scrollHost =
      (containerRef.current?.closest('.clippings-side') as HTMLElement | null) ??
      null;
    const controller = createScrollArmedHydrationObserver({
      onHydrateKeys: (keys) => onHydrateKeysRef.current?.(keys),
      scrollHost,
    });
    controllerRef.current = controller;

    for (const [key, el] of observedElsRef.current.entries()) {
      controller.observe(key, el);
    }

    return () => {
      controller.destroy();
      controllerRef.current = null;
      refCallbacksRef.current.clear();
    };
  }, [searchId]);

  // Stable per-key ref callback avoids detaching/re-observing cards on every render.
  // Passing `undefined` once `placesHydrated !== false` causes React to call the previous
  // callback once with `null`, cleanly unobserving the hydrated card.
  const getCardRef = useCallback((restaurant: VerifiedRestaurant) => {
    const key = restaurant.indexerRestaurantKey;
    if (!key || restaurant.placesHydrated !== false) {
      return undefined;
    }
    let cb = refCallbacksRef.current.get(key);
    if (!cb) {
      cb = (el: HTMLElement | null) => {
        if (el) {
          observedElsRef.current.set(key, el);
          controllerRef.current?.observe(key, el);
        } else {
          observedElsRef.current.delete(key);
          controllerRef.current?.unobserve(key);
        }
      };
      refCallbacksRef.current.set(key, cb);
    }
    return cb;
  }, []);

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
      <div className="status-stack" ref={containerRef}>
        {isFilterEmpty ? (
          <div className="empty-state empty-state--filtered" role="status">
            <h2>No spots match your current filters</h2>
            <p>
              {unfilteredMatchCount > 0 ? (
                <>
                  All <strong>{unfilteredMatchCount}</strong> matching{' '}
                  {unfilteredMatchCount === 1 ? 'spot' : 'spots'} within{' '}
                  {effectiveRadiusMiles} mi{' '}
                  {unfilteredMatchCount === 1 ? 'is' : 'are'} hidden by:{' '}
                  <strong>{activeFilterLabels.join(', ')}</strong>.
                </>
              ) : (
                <>
                  All <strong>{hiddenUnverifiedCount}</strong> unverified nearby{' '}
                  {hiddenUnverifiedCount === 1 ? 'spot' : 'spots'} within{' '}
                  {effectiveRadiusMiles} mi{' '}
                  {hiddenUnverifiedCount === 1 ? 'is' : 'are'} hidden by:{' '}
                  <strong>{activeFilterLabels.join(', ')}</strong>.
                </>
              )}
            </p>
            <div className="empty-state-actions">
              <button
                id="empty-reset-filters-btn"
                type="button"
                className="empty-reset-btn"
                onClick={onResetFilters}
              >
                <RotateCcw size={15} aria-hidden="true" />
                Reset all filters
              </button>
            </div>
          </div>
        ) : (
          <div className="empty-state" role="status">
            <h2>No verified matches within {effectiveRadiusMiles} mi</h2>
            <p>
              {unverified.length > 0
                ? `We couldn't confirm this dish inside ${effectiveRadiusMiles} mi. Try widening your radius slider, checking live menus, or inspecting the ${unverified.length} unverified nearby ${unverified.length === 1 ? 'spot' : 'spots'} below.`
                : `We couldn't find matching spots inside ${effectiveRadiusMiles} mi. Try widening your radius slider, picking a broader dish name, or running a live check.`}
            </p>
          </div>
        )}

        {unverified.length > 0 && (
          <>
            <button
              id="toggle-unverified-btn"
              type="button"
              className="secondary-btn"
              aria-expanded={showUnverified}
              aria-controls="unverified-results-grid"
              onClick={onToggleUnverified}
            >
              {showUnverified ? (
                <ChevronUp size={16} aria-hidden="true" />
              ) : (
                <ChevronDown size={16} aria-hidden="true" />
              )}
              {showUnverified ? 'Hide' : 'Show'} {unverified.length} unverified nearby{' '}
              {expansion?.inferredCuisine ? `${expansion.inferredCuisine} ` : ''}
              {unverified.length === 1 ? 'spot' : 'spots'}
            </button>
            <div
              id="unverified-results-grid"
              className="clippings-grid"
              hidden={!showUnverified}
            >
              {showUnverified &&
                unverified.map((r, idx) => (
                  <RestaurantCard
                    key={r.indexerRestaurantKey ?? r.placeId}
                    restaurant={r}
                    rank={idx + 1}
                    searchId={searchId}
                    selected={selectedPlaceId === r.placeId}
                    modifiers={modifiers}
                    activeDishChipId={activeDishChipId}
                    nowMs={nowMs}
                    isHydrating={Boolean(
                      r.indexerRestaurantKey &&
                        hydratingKeys?.has(r.indexerRestaurantKey),
                    )}
                    cardRef={getCardRef(r)}
                    onSelect={onSelectPlace}
                  />
                ))}
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="status-stack" ref={containerRef}>
      {verified.length > 0 && (
        <div className="clippings-grid">
          {verified.map((r, idx) => (
            <RestaurantCard
              key={r.indexerRestaurantKey ?? r.placeId}
              restaurant={r}
              rank={idx + 1}
              searchId={searchId}
              selected={selectedPlaceId === r.placeId}
              modifiers={modifiers}
              activeDishChipId={activeDishChipId}
              nowMs={nowMs}
              isHydrating={Boolean(
                r.indexerRestaurantKey &&
                  hydratingKeys?.has(r.indexerRestaurantKey),
              )}
              cardRef={getCardRef(r)}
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
                key={r.indexerRestaurantKey ?? r.placeId}
                restaurant={r}
                rank={verified.length + idx + 1}
                searchId={searchId}
                selected={selectedPlaceId === r.placeId}
                modifiers={modifiers}
                activeDishChipId={activeDishChipId}
                nowMs={nowMs}
                isHydrating={Boolean(
                  r.indexerRestaurantKey &&
                    hydratingKeys?.has(r.indexerRestaurantKey),
                )}
                cardRef={getCardRef(r)}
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
              <Loader2 size={15} className="spin" aria-hidden="true" />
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
            aria-expanded={showUnverified}
            aria-controls="unverified-results-grid"
            onClick={onToggleUnverified}
          >
            {showUnverified ? (
              <ChevronUp size={16} aria-hidden="true" />
            ) : (
              <ChevronDown size={16} aria-hidden="true" />
            )}
            {showUnverified ? 'Hide' : 'Show'} {unverified.length} unverified nearby{' '}
            {expansion?.inferredCuisine ? `${expansion.inferredCuisine} ` : ''}
            {unverified.length === 1 ? 'spot' : 'spots'}
          </button>

          <div
            id="unverified-results-grid"
            className="clippings-grid"
            hidden={!showUnverified}
          >
            {showUnverified &&
              unverified.map((r, idx) => (
                <RestaurantCard
                  key={r.indexerRestaurantKey ?? r.placeId}
                  restaurant={r}
                  rank={verified.length + similar.length + idx + 1}
                  searchId={searchId}
                  selected={selectedPlaceId === r.placeId}
                  modifiers={modifiers}
                  activeDishChipId={activeDishChipId}
                  nowMs={nowMs}
                  isHydrating={Boolean(
                    r.indexerRestaurantKey &&
                      hydratingKeys?.has(r.indexerRestaurantKey),
                  )}
                  cardRef={getCardRef(r)}
                  onSelect={onSelectPlace}
                />
              ))}
          </div>
        </>
      )}
    </div>
  );
}
