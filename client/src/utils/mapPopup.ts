import type { EvidenceTier, VerifiedRestaurant } from '../../../shared/types';

const DISH_TIER_CLASS: Record<EvidenceTier, string> = {
  confirmed_menu: 'confirmed_menu',
  mentioned: 'mentioned',
  similar_dish: 'similar_dish',
  cuisine_only: 'cuisine_only',
};

export function escapePopupHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildMapPopupHtml(restaurant: VerifiedRestaurant): string {
  const dishName = restaurant.evidence.matchedItemName?.trim() || '';
  const dishPrice = restaurant.evidence.price?.trim() || '';
  const tierClass = DISH_TIER_CLASS[restaurant.evidence.tier] ?? 'confirmed_menu';

  const dishHtml = dishName
    ? `<div class="map-popup-dish ${tierClass}"><span>${escapePopupHtml(dishName)}</span>${
        dishPrice
          ? `<span class="map-popup-price">${escapePopupHtml(dishPrice)}</span>`
          : ''
      }</div>`
    : '';

  const metaParts: string[] = [
    `<span class="map-popup-distance">${restaurant.distanceMiles.toFixed(1)} mi</span>`,
  ];

  if (restaurant.rating !== null) {
    metaParts.push(
      `<span class="map-popup-rating">${restaurant.rating.toFixed(1)} ★</span>`,
    );
  }

  if (restaurant.isOpenNow !== null) {
    const statusClass = restaurant.isOpenNow
      ? 'map-popup-open'
      : 'map-popup-closed';
    const statusText = restaurant.isOpenNow ? 'Open now' : 'Closed';
    metaParts.push(
      `<span class="map-popup-status ${statusClass}">${statusText}</span>`,
    );
  }

  return [
    '<div class="map-popup">',
    dishHtml,
    '<div class="map-popup-body">',
    `<div class="map-popup-title">${escapePopupHtml(restaurant.name)}</div>`,
    `<div class="map-popup-meta">${metaParts.join('')}</div>`,
    '</div>',
    '</div>',
  ].join('');
}

export function hasUnverifiedPins(
  restaurants: readonly VerifiedRestaurant[],
): boolean {
  return restaurants.some((r) => r.evidence.tier === 'cuisine_only');
}
