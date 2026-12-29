import { ExternalLink, MapPin, Star } from 'lucide-react';
import type { VerifiedRestaurant } from '../../../shared/types';

interface RestaurantCardProps {
  restaurant: VerifiedRestaurant;
  selected: boolean;
  modifiers: string[];
  activeDishChipId?: string | null;
  onSelect: (placeId: string) => void;
}

export function RestaurantCard({
  restaurant,
  selected,
  modifiers,
  activeDishChipId = null,
  onSelect,
}: RestaurantCardProps) {
  const { evidence } = restaurant;
  const matchedDishes = restaurant.matchedDishes ?? [];

  // When a Choice C3 dish chip is active, surface that restaurant's matching item in the top dish band
  const primaryDish =
    matchedDishes.length > 0
      ? (activeDishChipId
          ? matchedDishes.find((d) => d.clusterKey === activeDishChipId)
          : undefined) ?? matchedDishes[0]
      : null;

  const extraDishes = primaryDish
    ? matchedDishes.filter((d) => d.dishId !== primaryDish.dishId).slice(0, 2)
    : [];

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

  const bandPrice = primaryDish?.price ?? evidence.price;

  return (
    <article
      id={`card-${restaurant.placeId}`}
      className={`clipping ${selected ? 'selected' : ''}`}
      onClick={() => onSelect(restaurant.placeId)}
    >
      <div className={`dish-band ${evidence.tier}`}>
        <h3 className="dish-band-title">{bandTitle}</h3>
        {bandPrice && <span className="dish-band-price">{bandPrice}</span>}
      </div>

      <div className="clipping-body">
        <div className="place-row">
          <h4 className="place-title">{restaurant.name}</h4>
          <span className="dist-badge">{restaurant.distanceMiles.toFixed(1)} mi</span>
        </div>

        <div className="place-meta">
          {restaurant.rating !== null && (
            <span className="rating-inline">
              <Star size={12} fill="#000000" stroke="#000000" />
              {restaurant.rating.toFixed(1)} ({restaurant.ratingCount.toLocaleString()})
            </span>
          )}
          {restaurant.priceLevel && <span>{restaurant.priceLevel}</span>}
          {restaurant.isOpenNow !== null && (
            <span className={restaurant.isOpenNow ? 'open-text' : 'closed-text'}>
              {restaurant.isOpenNow ? 'Open now' : 'Closed'}
            </span>
          )}
          {restaurant.todayHours && <span>{restaurant.todayHours}</span>}
        </div>

        <p className="place-address">{restaurant.address}</p>

        {evidence.modifierMatch && modifiers.length > 0 && (
          <span className="modifier-chip">Matches {modifiers[0]}</span>
        )}

        {(primaryDish?.description || (evidence.snippet && evidence.tier !== 'cuisine_only')) && (
          <p className="proof-line">{primaryDish?.description || evidence.snippet}</p>
        )}

        {extraDishes.length > 0 && (
          <ul className="matched-dishes-list" aria-label="Also matched on menu">
            {extraDishes.map((dish) => (
              <li key={dish.dishId} className="matched-dish-item">
                <span className="matched-dish-name">{dish.name}</span>
                {dish.price && (
                  <span className="matched-dish-price">{dish.price}</span>
                )}
              </li>
            ))}
          </ul>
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
                  onClick={(e) => e.stopPropagation()}
                >
                  <ExternalLink size={12} />
                  {evidence.sourceLabel || 'Open menu'}
                </a>
              )}
            <a
              href={restaurant.googleMapsUri}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
            >
              <MapPin size={12} />
              Google Maps
            </a>
          </div>
        </div>
      </div>
    </article>
  );
}
