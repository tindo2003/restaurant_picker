import type { EvidenceTier, VerifiedRestaurant } from '../../../shared/types';

const DISH_TIER_CLASS: ReadonlyMap<string, string> = new Map<EvidenceTier, string>([
  ['confirmed_menu', 'confirmed_menu'],
  ['mentioned', 'mentioned'],
  ['similar_dish', 'similar_dish'],
  ['cuisine_only', 'cuisine_only'],
]);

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
  const tierClass =
    DISH_TIER_CLASS.get(restaurant.evidence.tier) ?? 'confirmed_menu';

  const dishHtml = dishName
    ? `<div class="map-popup-dish ${tierClass}"><span>${escapePopupHtml(dishName)}</span>${
        dishPrice
          ? `<span class="map-popup-price">${escapePopupHtml(dishPrice)}</span>`
          : ''
      }</div>`
    : '';

  const metaParts: string[] = [];

  if (
    typeof restaurant.distanceMiles === 'number' &&
    Number.isFinite(restaurant.distanceMiles)
  ) {
    const safeDistance = Object.is(restaurant.distanceMiles, -0)
      ? 0
      : restaurant.distanceMiles;
    metaParts.push(
      `<span class="map-popup-distance">${safeDistance.toFixed(1)} mi</span>`,
    );
  }

  if (
    typeof restaurant.rating === 'number' &&
    Number.isFinite(restaurant.rating)
  ) {
    const safeRating = Object.is(restaurant.rating, -0) ? 0 : restaurant.rating;
    metaParts.push(
      `<span class="map-popup-rating">${safeRating.toFixed(1)} ★</span>`,
    );
  }

  if (typeof restaurant.isOpenNow === 'boolean') {
    const statusClass = restaurant.isOpenNow
      ? 'map-popup-open'
      : 'map-popup-closed';
    const statusText = restaurant.isOpenNow ? 'Open now' : 'Closed';
    metaParts.push(
      `<span class="map-popup-status ${statusClass}">${statusText}</span>`,
    );
  }

  const metaHtml =
    metaParts.length > 0
      ? `<div class="map-popup-meta">${metaParts.join('')}</div>`
      : '';

  return [
    '<div class="map-popup">',
    dishHtml,
    '<div class="map-popup-body">',
    `<div class="map-popup-title">${escapePopupHtml(restaurant.name)}</div>`,
    metaHtml,
    '</div>',
    '</div>',
  ].join('');
}

export function hasUnverifiedPins(
  restaurants: readonly VerifiedRestaurant[],
): boolean {
  return restaurants.some((r) => r.evidence.tier === 'cuisine_only');
}
