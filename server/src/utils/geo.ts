import type { BayAreaPreset } from '../../../shared/types.js';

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

export function milesToMeters(miles: number): number {
  return Math.round(miles * 1609.344);
}

export interface GeoBoundingBox {
  low: { latitude: number; longitude: number };
  high: { latitude: number; longitude: number };
}

/**
 * Converts a center point and straight-line radius (miles) into a tight
 * rectangular bounding box for Google Places API (New) `locationRestriction`.
 * Includes a small safety pad (default 5%) so exact Haversine post-filtering
 * never clips restaurants right on the circle boundary.
 */
export function circleToBoundingBox(
  lat: number,
  lng: number,
  radiusMiles: number,
  padFactor = 1.05,
): GeoBoundingBox {
  const paddedMiles = Math.max(0.5, radiusMiles) * padFactor;
  const latDelta = paddedMiles / 69.0548;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const lngDelta = paddedMiles / (69.172 * cosLat);

  return {
    low: {
      latitude: Math.max(-89.9, Number((lat - latDelta).toFixed(6))),
      longitude: Math.max(-179.9, Number((lng - lngDelta).toFixed(6))),
    },
    high: {
      latitude: Math.min(89.9, Number((lat + latDelta).toFixed(6))),
      longitude: Math.min(179.9, Number((lng + lngDelta).toFixed(6))),
    },
  };
}

/**
 * Rough SF Bay Area bounding box (South Bay through North Bay / East Bay).
 */
export const BAY_AREA_BOUNDS = {
  minLat: 36.98,
  maxLat: 38.55,
  minLng: -122.65,
  maxLng: -121.45,
};

export function isWithinBayArea(lat: number, lng: number): boolean {
  return (
    lat >= BAY_AREA_BOUNDS.minLat &&
    lat <= BAY_AREA_BOUNDS.maxLat &&
    lng >= BAY_AREA_BOUNDS.minLng &&
    lng <= BAY_AREA_BOUNDS.maxLng
  );
}

export const BAY_AREA_PRESETS: BayAreaPreset[] = [
  { id: 'san-jose', label: 'San Jose, CA', shortLabel: 'San Jose', lat: 37.3382, lng: -121.8863 },
  { id: 'santa-clara', label: 'Santa Clara, CA', shortLabel: 'Santa Clara', lat: 37.3541, lng: -121.9552 },
  { id: 'milpitas', label: 'Milpitas, CA', shortLabel: 'Milpitas', lat: 37.4323, lng: -121.8996 },
  { id: 'sunnyvale', label: 'Sunnyvale, CA', shortLabel: 'Sunnyvale', lat: 37.3688, lng: -122.0363 },
  { id: 'mountain-view', label: 'Mountain View, CA', shortLabel: 'Mountain View', lat: 37.3861, lng: -122.0839 },
  { id: 'palo-alto', label: 'Palo Alto, CA', shortLabel: 'Palo Alto', lat: 37.4419, lng: -122.143 },
  { id: 'san-mateo', label: 'San Mateo, CA', shortLabel: 'San Mateo', lat: 37.563, lng: -122.3255 },
  { id: 'san-francisco', label: 'San Francisco, CA', shortLabel: 'San Francisco', lat: 37.7749, lng: -122.4194 },
  { id: 'oakland', label: 'Oakland, CA', shortLabel: 'Oakland', lat: 37.8044, lng: -122.2712 },
  { id: 'cupertino', label: 'Cupertino, CA', shortLabel: 'Cupertino', lat: 37.323, lng: -122.0322 },
  { id: 'fremont', label: 'Fremont, CA', shortLabel: 'Fremont', lat: 37.5485, lng: -121.9886 },
  { id: 'daly-city', label: 'Daly City, CA', shortLabel: 'Daly City', lat: 37.6879, lng: -122.4702 },
];

/**
 * Generates progressive radius steps starting from `requestedMiles` up to `maxAutoWidenMiles` (default 15 mi).
 * If requestedMiles is already >= maxAutoWidenMiles, returns only [requestedMiles].
 */
export function buildAutoWidenSteps(
  requestedMiles: number,
  maxAutoWidenMiles = 15,
): number[] {
  const clampedStart = Math.max(1, Math.min(25, Math.round(requestedMiles)));
  if (clampedStart >= maxAutoWidenMiles) {
    return [clampedStart];
  }

  const ladder = [5, 10, maxAutoWidenMiles];
  const steps = [clampedStart];
  for (const step of ladder) {
    if (step > steps[steps.length - 1] && step <= maxAutoWidenMiles) {
      steps.push(step);
    }
  }
  if (steps[steps.length - 1] < maxAutoWidenMiles) {
    steps.push(maxAutoWidenMiles);
  }
  return steps;
}
