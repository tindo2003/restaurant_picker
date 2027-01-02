import { Fragment, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, ExternalLink, MapPin, Star } from 'lucide-react';
import {
  cleanCardText,
  cleanDishTitleAndPrice,
  cleanProofSnippet,
  collectShownDishPrices,
  normalizeDishKey,
  reconcilePriceLevelWithShownPrices,
} from '../../../shared/cardFormat';
import { resolveRestaurantOpenState } from '../../../shared/hours';
import type { VerifiedRestaurant } from '../../../shared/types';
import {
  resolveCardMapsLink,
  resolveCardSourceLink,
} from '../../../shared/cardLinks';
import { trackClientEvent } from '../telemetry/telemetry';

interface RestaurantCardProps {
  restaurant: VerifiedRestaurant;
  rank?: number;
  searchId?: string | null;
  selected: boolean;
  modifiers: string[];
  activeDishChipId?: string | null;
  nowMs?: number;
  isHydrating?: boolean;
  cardRef?: (el: HTMLElement | null) => void;
  onSelect: (placeId: string) => void;
}

function sendClickBeacon(payload: {
  searchId: string;
  targetType: 'menu' | 'maps';
  placeId: string;
  restaurantName: string;
  dishName: string;
  tier: string;
}): void {
  try {
    const body = JSON.stringify(payload);
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      navigator.sendBeacon('/api/telemetry/click', blob);
      return;
    }
    void fetch('/api/telemetry/click', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // telemetry is strictly best-effort
  }
}

function formatDisplayAddress(address: string): string {
  return cleanCardText(address)
    .replace(/,\s*(?:USA|United States)\s*$/i, '')
    .trim();
}

function isBoilerplateIndexSnippet(snippet: string | null | undefined): boolean {
  if (!snippet) return true;
  const trimmed = snippet.trim();
  return (
    !trimmed ||
    /^Indexed menu match\b/i.test(trimmed) ||
    /^Verified on indexed restaurant menu$/i.test(trimmed)
  );
}

const LONG_PRICE_CHAR_THRESHOLD = 16;

function splitPriceTiers(price: string): string[] | null {
  if (!price.includes('/')) return null;
  const tiers = price
    .split(/\s*\/\s*/)
    .map((tier) => tier.trim())
    .filter(Boolean);
  return tiers.length >= 2 ? tiers : null;
}

function isLongPrice(price: string | null | undefined): boolean {
  if (!price) return false;
  const trimmed = price.trim();
  if (!trimmed) return false;
  if (trimmed.length > LONG_PRICE_CHAR_THRESHOLD) return true;
  const tiers = splitPriceTiers(trimmed);
  return tiers !== null && tiers.length >= 3;
}

function DishPrice({
  price,
  stacked,
  className,
}: {
  price: string;
  stacked: boolean;
  className: string;
}) {
  const trimmed = price.trim();
  const tiers = stacked ? splitPriceTiers(trimmed) : null;
  if (tiers) {
    return (
      <span className={`${className} price-tiers`}>
        {tiers.map((tier, idx) => (
          <span key={`${tier}-${idx}`} className="price-tier">
            <span>{tier}</span>
            {idx < tiers.length - 1 && (
              <span className="price-tier-sep" aria-hidden="true">
                /
              </span>
            )}
          </span>
        ))}
      </span>
    );
  }
  return <span className={className}>{trimmed}</span>;
}

export function RestaurantCard({
  restaurant,
  rank,
  searchId = null,
  selected,
  modifiers,
  activeDishChipId = null,
  nowMs,
  isHydrating = false,
  cardRef,
  onSelect,
}: RestaurantCardProps) {
  const [showExtraDishes, setShowExtraDishes] = useState(false);
  const { evidence } = restaurant;
  const openState = resolveRestaurantOpenState(restaurant, nowMs);
  const matchedDishes = restaurant.matchedDishes ?? [];

  // When a Choice C3 dish chip is active, surface that restaurant's matching item in the top dish band
  const primaryDish =
    matchedDishes.length > 0
      ? (activeDishChipId
          ? matchedDishes.find((d) => d.clusterKey === activeDishChipId)
          : undefined) ?? matchedDishes[0]
      : null;

  const cleanedCuisineLabel =
    cleanCardText(restaurant.cuisineLabel) || restaurant.cuisineLabel;
  const cleanedRestaurantName =
    cleanCardText(restaurant.name) || restaurant.name;

  const cleanedPrimary = primaryDish
    ? cleanDishTitleAndPrice(primaryDish.name, primaryDish.price)
    : null;

  // Deduplicate extra dishes against the primary dish and each other by cleaned normalized display name
  const extraDishes = (() => {
    if (!primaryDish || !cleanedPrimary) return [];
    const seenNames = new Set<string>(
      [normalizeDishKey(cleanedPrimary.title)].filter(Boolean),
    );
    const deduped: Array<{
      dishId: number;
      title: string;
      price: string | null;
    }> = [];
    for (const dish of matchedDishes) {
      if (dish.dishId === primaryDish.dishId) continue;
      const cleaned = cleanDishTitleAndPrice(dish.name, dish.price);
      const title = cleaned.title || cleanCardText(dish.name) || dish.name;
      const key = normalizeDishKey(title);
      if (key && seenNames.has(key)) continue;
      if (key) seenNames.add(key);
      deduped.push({
        dishId: dish.dishId,
        title,
        price: cleaned.price,
      });
      if (deduped.length >= 2) break;
    }
    return deduped;
  })();

  const stampText =
    evidence.tier === 'confirmed_menu'
      ? 'Confirmed on menu'
      : evidence.tier === 'mentioned'
        ? 'Diner mention'
        : evidence.tier === 'similar_dish'
          ? 'Similar dish'
          : 'Unverified nearby';

  const cleanedBand =
    evidence.tier === 'cuisine_only'
      ? { title: cleanedCuisineLabel, price: null }
      : cleanDishTitleAndPrice(
          primaryDish?.name || evidence.matchedItemName || cleanedCuisineLabel,
          primaryDish?.price ?? evidence.price,
        );

  const bandTitle = cleanedBand.title || cleanedCuisineLabel;
  const bandPrice = cleanedBand.price;
  const stackBandPrice = isLongPrice(bandPrice);

  const displayAddress = formatDisplayAddress(restaurant.address);

  const rawProofText =
    primaryDish?.description?.trim() ||
    (evidence.tier !== 'cuisine_only' && !isBoilerplateIndexSnippet(evidence.snippet)
      ? evidence.snippet
      : null);
  const proofText = cleanProofSnippet(rawProofText, 190);

  const sourceLink = resolveCardSourceLink(restaurant, primaryDish);
  const mapsUrl = resolveCardMapsLink(restaurant);

  const emitOutboundClick = (
    target: 'maps' | 'menu',
    meta?: { linkKind: string; linkLabel: string },
  ) => {
    trackClientEvent(
      'outbound_click',
      {
        target,
        rank: rank ?? null,
        tier: evidence.tier,
        placeId: restaurant.placeId,
        sourceType: evidence.sourceType,
        ...(meta ? { linkKind: meta.linkKind, linkLabel: meta.linkLabel } : {}),
      },
      searchId,
    );
    if (searchId) {
      sendClickBeacon({
        searchId,
        targetType: target,
        placeId: restaurant.placeId,
        restaurantName: cleanedRestaurantName,
        dishName: bandTitle,
        tier: evidence.tier,
      });
    }
  };

  const metaItems: Array<{ key: string; node: ReactNode }> = [];
  if (restaurant.rating !== null) {
    metaItems.push({
      key: 'rating',
      node: (
        <span className="rating-inline">
          <Star size={12} fill="#000000" stroke="#000000" aria-hidden="true" />
          {restaurant.rating.toFixed(1)} ({restaurant.ratingCount.toLocaleString()})
        </span>
      ),
    });
  }
  const displayPriceLevel = reconcilePriceLevelWithShownPrices(
    restaurant.priceLevel,
    collectShownDishPrices({
      evidencePrice: bandPrice,
      matchedDishes: [
        { price: cleanedPrimary?.price ?? null },
        ...extraDishes.map((d) => ({ price: d.price })),
      ],
    }),
  );
  if (displayPriceLevel) {
    metaItems.push({
      key: 'price',
      node: <span className="place-price">{displayPriceLevel}</span>,
    });
  }
  if (openState.statusLabel) {
    metaItems.push({
      key: 'open',
      node: (
        <span className={openState.isOpenNow ? 'open-text' : 'closed-text'}>
          {openState.statusLabel}
        </span>
      ),
    });
  }
  const todayHours = openState.hoursText;
  if (todayHours) {
    metaItems.push({
      key: 'hours',
      node: <span className="place-hours">{todayHours}</span>,
    });
  }
  const showMetaShimmer = isHydrating && restaurant.placesHydrated === false;

  return (
    <article
      ref={cardRef}
      id={`card-${restaurant.placeId}`}
      data-hydrate-key={
        restaurant.placesHydrated === false
          ? restaurant.indexerRestaurantKey
          : undefined
      }
      className={`clipping ${selected ? 'selected' : ''}`}
      onClick={() => onSelect(restaurant.placeId)}
    >
      <div
        className={`dish-band ${evidence.tier}${stackBandPrice ? ' dish-band--stacked' : ''}`}
      >
        <h3 className="dish-band-title">{bandTitle}</h3>
        {bandPrice && (
          <DishPrice
            price={bandPrice}
            stacked={stackBandPrice}
            className="dish-band-price"
          />
        )}
      </div>

      <div className="clipping-body">
        <div className="place-row">
          <h4 className="place-title">
            <button
              type="button"
              className="card-select-trigger"
              aria-pressed={selected}
              onClick={(e) => {
                e.stopPropagation();
                onSelect(restaurant.placeId);
              }}
            >
              {cleanedRestaurantName}
            </button>
          </h4>
          <span className="dist-badge">{restaurant.distanceMiles.toFixed(1)} mi</span>
        </div>

        {(metaItems.length > 0 || showMetaShimmer) && (
          <div className="place-meta">
            {metaItems.map((item, idx) => (
              <Fragment key={item.key}>
                {idx > 0 && (
                  <span className="place-meta-sep" aria-hidden="true">
                    &middot;
                  </span>
                )}
                {item.node}
              </Fragment>
            ))}
            {showMetaShimmer && (
              <span
                className="meta-shimmer"
                aria-label="Loading rating and hours"
              />
            )}
          </div>
        )}

        <p className="place-address">{displayAddress}</p>

        {evidence.isVegetarian && (
          <span className="veg-chip">Vegetarian</span>
        )}

        {evidence.modifierMatch && modifiers.length > 0 && (
          <span className="modifier-chip">Matches {modifiers[0]}</span>
        )}

        {proofText && <p className="proof-line">{proofText}</p>}

        {extraDishes.length > 0 && (
          <div className="extra-dishes-wrap">
            <button
              type="button"
              className="extra-dishes-toggle"
              aria-expanded={showExtraDishes}
              onClick={(e) => {
                e.stopPropagation();
                const next = !showExtraDishes;
                setShowExtraDishes(next);
                trackClientEvent(
                  'extra_dishes_expand',
                  {
                    expanded: next,
                    extraCount: extraDishes.length,
                    placeId: restaurant.placeId,
                    rank: rank ?? null,
                  },
                  searchId,
                );
              }}
            >
              <span>
                {showExtraDishes
                  ? extraDishes.length === 1
                    ? 'Hide matching dish'
                    : 'Hide matching dishes'
                  : `+${extraDishes.length} more matching ${
                      extraDishes.length === 1 ? 'dish' : 'dishes'
                    }`}
              </span>
              {showExtraDishes ? (
                <ChevronUp size={13} aria-hidden="true" />
              ) : (
                <ChevronDown size={13} aria-hidden="true" />
              )}
            </button>

            {showExtraDishes && (
              <ul className="matched-dishes-list" aria-label="More matching dishes">
                {extraDishes.map((dish, idx) => {
                  const extraPrice = dish.price;
                  const stackExtraPrice = isLongPrice(extraPrice);
                  return (
                    <li
                      key={`${dish.dishId}-${idx}`}
                      className={`matched-dish-item${stackExtraPrice ? ' matched-dish-item--stacked' : ''}`}
                    >
                      <span className="matched-dish-name">{dish.title}</span>
                      {extraPrice && (
                        <DishPrice
                          price={extraPrice}
                          stacked={stackExtraPrice}
                          className="matched-dish-price"
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        <div className="clipping-foot">
          <span className={`stamp ${evidence.tier}`}>{stampText}</span>

          <div className="links-set">
            {sourceLink && (
              <a
                href={sourceLink.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${sourceLink.label} for ${cleanedRestaurantName} (opens in new tab)`}
                onClick={(e) => {
                  e.stopPropagation();
                  emitOutboundClick('menu', {
                    linkKind: sourceLink.kind,
                    linkLabel: sourceLink.label,
                  });
                }}
              >
                <ExternalLink size={12} aria-hidden="true" />
                {sourceLink.label}
              </a>
            )}
            {mapsUrl && (
              <a
                href={mapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Google Maps for ${cleanedRestaurantName} (opens in new tab)`}
                onClick={(e) => {
                  e.stopPropagation();
                  emitOutboundClick('maps', {
                    linkKind: 'maps',
                    linkLabel: 'Maps',
                  });
                }}
              >
                <MapPin size={12} aria-hidden="true" />
                Maps
              </a>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
