import {
  CheckCircle2,
  ExternalLink,
  MapPin,
  MessageSquareQuote,
  Sparkles,
  Star,
} from 'lucide-react';
import type { VerifiedRestaurant } from '../../../shared/types';

interface RestaurantCardProps {
  restaurant: VerifiedRestaurant;
  selected: boolean;
  modifiers: string[];
  onSelect: (placeId: string) => void;
}

export function RestaurantCard({
  restaurant,
  selected,
  modifiers,
  onSelect,
}: RestaurantCardProps) {
  const { evidence } = restaurant;

  const badgeText =
    evidence.tier === 'confirmed_menu'
      ? 'Confirmed on menu'
      : evidence.tier === 'mentioned'
        ? 'Mentioned in reviews / posts'
        : evidence.tier === 'similar_dish'
          ? 'Similar dish'
          : 'Unverified cuisine match';

  const BadgeIcon =
    evidence.tier === 'confirmed_menu'
      ? CheckCircle2
      : evidence.tier === 'mentioned'
        ? MessageSquareQuote
        : Sparkles;

  return (
    <article
      id={`card-${restaurant.placeId}`}
      className={`restaurant-card ${selected ? 'selected' : ''}`}
      onClick={() => onSelect(restaurant.placeId)}
    >
      <div className="card-header">
        <h3 className="card-title">{restaurant.name}</h3>
        <span className="distance-tag">{restaurant.distanceMiles.toFixed(1)} mi</span>
      </div>

      <div className="card-meta-row">
        {restaurant.rating !== null && (
          <span className="rating-inline">
            <Star size={13} fill="#D98A1C" stroke="#D98A1C" />
            {restaurant.rating.toFixed(1)}
            <span style={{ fontWeight: 400, color: 'var(--ink-muted)' }}>
              ({restaurant.ratingCount.toLocaleString()})
            </span>
          </span>
        )}
        {restaurant.priceLevel && <span>{restaurant.priceLevel}</span>}
        <span>{restaurant.cuisineLabel}</span>
        {restaurant.isOpenNow !== null && (
          <span className={restaurant.isOpenNow ? 'open-pill' : 'closed-pill'}>
            {restaurant.isOpenNow ? 'Open now' : 'Closed'}
          </span>
        )}
        {restaurant.todayHours && (
          <span style={{ color: 'var(--ink-muted)' }}>{restaurant.todayHours}</span>
        )}
      </div>

      <p className="card-address">{restaurant.address}</p>

      {evidence.tier !== 'cuisine_only' && (
        <div className={`evidence-box ${evidence.tier}`}>
          <div className="evidence-top">
            <span className="evidence-badge">
              <BadgeIcon size={13} />
              {badgeText}
            </span>
            {evidence.price && (
              <span className="evidence-price">{evidence.price}</span>
            )}
          </div>

          {evidence.matchedItemName && (
            <div className="evidence-dish-name">
              {evidence.matchedItemName}
              {evidence.modifierMatch && modifiers.length > 0 && (
                <span className="modifier-tag">
                  Matches {modifiers[0]}
                </span>
              )}
            </div>
          )}

          {evidence.snippet && (
            <p className="evidence-snippet">{evidence.snippet}</p>
          )}
        </div>
      )}

      <div className="card-actions">
        <div className="action-links">
          {evidence.sourceUrl && evidence.tier !== 'cuisine_only' && (
            <a
              href={evidence.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="action-link"
              onClick={(e) => e.stopPropagation()}
            >
              <ExternalLink size={13} />
              {evidence.sourceLabel || 'View menu source'}
            </a>
          )}
          <a
            href={restaurant.googleMapsUri}
            target="_blank"
            rel="noopener noreferrer"
            className="action-link"
            onClick={(e) => e.stopPropagation()}
          >
            <MapPin size={13} />
            Open in Google Maps
          </a>
        </div>

        {evidence.fromCache && (
          <span className="source-meta">Cached</span>
        )}
      </div>
    </article>
  );
}
