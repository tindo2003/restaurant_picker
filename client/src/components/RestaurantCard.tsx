import { Fragment, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp, ExternalLink, MapPin, Star } from 'lucide-react';
import type { VerifiedRestaurant } from '../../../shared/types';
import { trackClientEvent } from '../telemetry/telemetry';

interface RestaurantCardProps {
  restaurant: VerifiedRestaurant;
  rank?: number;
  searchId?: string | null;
  selected: boolean;
  modifiers: string[];
  activeDishChipId?: string | null;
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

function normalizeDishLabel(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDisplayAddress(address: string): string {
  return address.replace(/,\s*(?:USA|United States)\s*$/i, '').trim();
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
  onSelect,
}: RestaurantCardProps) {
  const [showExtraDishes, setShowExtraDishes] = useState(false);
  const { evidence } = restaurant;
  const matchedDishes = restaurant.matchedDishes ?? [];

  // When a Choice C3 dish chip is active, surface that restaurant's matching item in the top dish band
  const primaryDish =
    matchedDishes.length > 0
      ? (activeDishChipId
          ? matchedDishes.find((d) => d.clusterKey === activeDishChipId)
          : undefined) ?? matchedDishes[0]
      : null;

  // Deduplicate extra dishes against the primary dish and each other by normalized display name
  const extraDishes = (() => {
    if (!primaryDish) return [];
    const seenNames = new Set<string>([normalizeDishLabel(primaryDish.name)]);
    const deduped: typeof matchedDishes = [];
    for (const dish of matchedDishes) {
      if (dish.dishId === primaryDish.dishId) continue;
      const key = normalizeDishLabel(dish.name);
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      deduped.push(dish);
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

  const bandTitle =
    evidence.tier === 'cuisine_only'
      ? restaurant.cuisineLabel
      : primaryDish?.name || evidence.matchedItemName || restaurant.cuisineLabel;

  const bandPrice = (primaryDish?.price ?? evidence.price)?.trim() || null;
  const stackBandPrice = isLongPrice(bandPrice);

  const displayAddress = formatDisplayAddress(restaurant.address);

  const proofText =
    primaryDish?.description?.trim() ||
    (evidence.tier !== 'cuisine_only' && !isBoilerplateIndexSnippet(evidence.snippet)
      ? evidence.snippet
      : null);

  const sourceLinkLabel =
    evidence.sourceLabel === 'Menu Index'
      ? 'Menu'
      : evidence.sourceLabel || 'Menu';

  const emitOutboundClick = (target: 'maps' | 'menu') => {
    trackClientEvent(
      'outbound_click',
      {
        target,
        rank: rank ?? null,
        tier: evidence.tier,
        placeId: restaurant.placeId,
        sourceType: evidence.sourceType,
      },
      searchId,
    );
    if (searchId) {
      sendClickBeacon({
        searchId,
        targetType: target,
        placeId: restaurant.placeId,
        restaurantName: restaurant.name,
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
  if (restaurant.priceLevel) {
    metaItems.push({
      key: 'price',
      node: <span className="place-price">{restaurant.priceLevel}</span>,
    });
  }
  if (restaurant.isOpenNow !== null) {
    metaItems.push({
      key: 'open',
      node: (
        <span className={restaurant.isOpenNow ? 'open-text' : 'closed-text'}>
          {restaurant.isOpenNow ? 'Open now' : 'Closed'}
        </span>
      ),
    });
  }
  const todayHours = restaurant.todayHours?.trim();
  if (todayHours) {
    metaItems.push({
      key: 'hours',
      node: <span className="place-hours">{todayHours}</span>,
    });
  }

  return (
    <article
      id={`card-${restaurant.placeId}`}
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
          <h4 className="place-title">{restaurant.name}</h4>
          <span className="dist-badge">{restaurant.distanceMiles.toFixed(1)} mi</span>
        </div>

        {metaItems.length > 0 && (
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
          </div>
        )}

        <p className="place-address">{displayAddress}</p>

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
                +{extraDishes.length} more matching{' '}
                {extraDishes.length === 1 ? 'dish' : 'dishes'}
              </span>
              {showExtraDishes ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>

            {showExtraDishes && (
              <ul className="matched-dishes-list" aria-label="More matching dishes">
                {extraDishes.map((dish) => {
                  const extraPrice = dish.price?.trim() || null;
                  const stackExtraPrice = isLongPrice(extraPrice);
                  return (
                    <li
                      key={dish.dishId}
                      className={`matched-dish-item${stackExtraPrice ? ' matched-dish-item--stacked' : ''}`}
                    >
                      <span className="matched-dish-name">{dish.name}</span>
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
            {(primaryDish?.sourceUrl || evidence.sourceUrl) &&
              evidence.tier !== 'cuisine_only' && (
                <a
                  href={primaryDish?.sourceUrl || evidence.sourceUrl || '#'}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    e.stopPropagation();
                    emitOutboundClick('menu');
                  }}
                >
                  <ExternalLink size={12} />
                  {sourceLinkLabel}
                </a>
              )}
            <a
              href={restaurant.googleMapsUri}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.stopPropagation();
                emitOutboundClick('maps');
              }}
            >
              <MapPin size={12} />
              Maps
            </a>
          </div>
        </div>
      </div>
    </article>
  );
}
