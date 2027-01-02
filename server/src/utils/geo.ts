const EARTH_RADIUS_MILES = 3958.7613;

export function haversineMiles(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_MILES * c * 100) / 100;
}

export interface GeoBoundingBox {
  low: { latitude: number; longitude: number };
  high: { latitude: number; longitude: number };
}

/**
 * Converts a center point and straight-line radius (miles) into a tight
 * rectangular bounding box for Google Places API (New) `locationRestriction`
 * and SQLite geo pre-filtering. Includes a small safety pad (default 5%) so
 * exact Haversine post-filtering never clips restaurants on the boundary.
 */
export function circleToBoundingBox(
  lat: number,
  lng: number,
  radiusMiles: number,
  padFactor = 1.05,
  minRadiusMiles = 0.5,
): GeoBoundingBox {
  const safeLat = Number.isFinite(lat) ? Math.max(-89.9, Math.min(89.9, lat)) : 0;
  const safeLng = Number.isFinite(lng) ? Math.max(-179.9, Math.min(179.9, lng)) : 0;
  const effectiveMin = Number.isFinite(minRadiusMiles)
    ? Math.max(0, minRadiusMiles)
    : 0.5;
  const safeRadius =
    Number.isFinite(radiusMiles) && radiusMiles > 0 ? radiusMiles : 5;
  const safePad =
    Number.isFinite(padFactor) && padFactor > 0 ? padFactor : 1.05;
  const paddedMiles = Math.max(effectiveMin, safeRadius) * safePad;
  const latDelta = paddedMiles / 69.0548;
  const cosLat = Math.max(0.1, Math.cos((safeLat * Math.PI) / 180));
  const lngDelta = paddedMiles / (69.172 * cosLat);

  const clampLat = (v: number): number =>
    Math.max(-89.9, Math.min(89.9, Number(v.toFixed(6)))) || 0;
  const clampLng = (v: number): number =>
    Math.max(-179.9, Math.min(179.9, Number(v.toFixed(6)))) || 0;

  return {
    low: {
      latitude: clampLat(safeLat - latDelta),
      longitude: clampLng(safeLng - lngDelta),
    },
    high: {
      latitude: clampLat(safeLat + latDelta),
      longitude: clampLng(safeLng + lngDelta),
    },
  };
}
