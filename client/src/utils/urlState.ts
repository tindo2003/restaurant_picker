import type { BayAreaPreset, PriceLevel } from '../../../shared/types';

export type UrlPriceFilter = Exclude<PriceLevel, null> | 'all';
export type UrlSortMode = 'best' | 'distance' | 'rating';

export const MIN_RADIUS_MILES = 1;
export const MAX_RADIUS_MILES = 25;
export const DEFAULT_RADIUS_MILES = 5;

const VALID_PRICES = new Set<string>(['$', '$$', '$$$', '$$$$']);
const VALID_SORTS = new Set<string>(['best', 'distance', 'rating']);
const PRESET_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export interface ParsedSearchUrl {
  q: string | null;
  loc: string | null;
  preset: string | null;
  lat: number | null;
  lng: number | null;
  r: number;
  open: boolean;
  menu: boolean;
  price: UrlPriceFilter;
  rating: number;
  sort: UrlSortMode;
  chip: string | null;
  hasSearchParams: boolean;
}

export interface SearchUrlBuildInput {
  q?: string | null;
  loc?: string | null;
  preset?: string | null;
  lat?: number | null;
  lng?: number | null;
  r?: number | null;
  open?: boolean;
  menu?: boolean;
  price?: PriceLevel | 'all';
  rating?: number | null;
  sort?: UrlSortMode;
  chip?: string | null;
}

export interface LocationOriginLike {
  origin: string;
  pathname: string;
}

function parseStrictFiniteNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function parseBooleanFlag(raw: string | null): boolean {
  if (raw === null) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function isValidLatLng(lat: number | null, lng: number | null): boolean {
  return (
    lat !== null &&
    lng !== null &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function clampRadius(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return DEFAULT_RADIUS_MILES;
  }
  return Math.min(MAX_RADIUS_MILES, Math.max(MIN_RADIUS_MILES, Math.round(value)));
}

function clampRating(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(5, Math.max(0, value));
}

function isValidPresetSlug(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === 'gps') return false;
  return PRESET_SLUG_RE.test(normalized);
}

function formatCoord(value: number): string {
  return String(Number(value.toFixed(5)));
}

/**
 * Extracts a normalized preset slug from a query string if syntactically valid
 * (excluding the synthetic 'gps' sentinel). Useful at initial mount to detect
 * presets that exist in `/api/presets` even before async presets finish loading.
 */
export function extractRawPresetSlug(search: string): string | null {
  const params = new URLSearchParams(search);
  const rawPreset = params.get('preset')?.trim() ?? '';
  if (!isValidPresetSlug(rawPreset)) return null;
  return rawPreset.toLowerCase();
}

/**
 * Safely parses and validates DishMap shareable URL search parameters.
 * Invalid, malformed, or out-of-range parameters are clamped or dropped cleanly.
 */
export function parseSearchUrl(
  search: string,
  presets: readonly BayAreaPreset[],
): ParsedSearchUrl {
  const params = new URLSearchParams(search);

  const rawQ = params.get('q')?.trim() ?? '';
  const q = rawQ.length > 0 ? rawQ : null;

  const rawLoc = params.get('loc')?.trim() ?? '';
  let loc: string | null = rawLoc.length > 0 ? rawLoc : null;

  const parsedLat = parseStrictFiniteNumber(params.get('lat'));
  const parsedLng = parseStrictFiniteNumber(params.get('lng'));
  const hasExplicitCoords = isValidLatLng(parsedLat, parsedLng);

  let lat: number | null = hasExplicitCoords ? parsedLat : null;
  let lng: number | null = hasExplicitCoords ? parsedLng : null;

  const rawPreset = params.get('preset')?.trim() ?? '';
  let preset: string | null = null;

  if (rawPreset && isValidPresetSlug(rawPreset)) {
    if (presets.length === 0) {
      preset = rawPreset.toLowerCase();
    } else {
      const matched =
        presets.find((p) => p.id.toLowerCase() === rawPreset.toLowerCase()) ?? null;
      if (matched) {
        preset = matched.id;
        if (!hasExplicitCoords) {
          lat = matched.lat;
          lng = matched.lng;
        }
        if (!loc) {
          loc = matched.label;
        }
      }
    }
  }

  const r = clampRadius(parseStrictFiniteNumber(params.get('r')));
  const open = parseBooleanFlag(params.get('open'));
  const menu = parseBooleanFlag(params.get('menu'));

  const rawPrice = params.get('price')?.trim() ?? '';
  const price: UrlPriceFilter = VALID_PRICES.has(rawPrice)
    ? (rawPrice as Exclude<PriceLevel, null>)
    : 'all';

  const rating = clampRating(parseStrictFiniteNumber(params.get('rating')));

  const rawSort = params.get('sort')?.trim().toLowerCase() ?? '';
  const sort: UrlSortMode = VALID_SORTS.has(rawSort)
    ? (rawSort as UrlSortMode)
    : 'best';

  const rawChip = params.get('chip')?.trim() ?? '';
  const chip = rawChip.length > 0 ? rawChip : null;

  return {
    q,
    loc,
    preset,
    lat,
    lng,
    r,
    open,
    menu,
    price,
    rating,
    sort,
    chip,
    hasSearchParams: q !== null,
  };
}

/**
 * Serializes DishMap search & filter state into a clean canonical query string
 * (leading `?` included, or `""` when query is empty). Default filter values are omitted.
 */
export function buildSearchUrl(input: SearchUrlBuildInput): string {
  const trimmedQ = input.q?.trim() ?? '';
  if (!trimmedQ) return '';

  const params = new URLSearchParams();
  params.set('q', trimmedQ);

  const rawPreset = input.preset?.trim() ?? '';
  if (rawPreset && isValidPresetSlug(rawPreset)) {
    params.set('preset', rawPreset.toLowerCase());
  } else {
    const trimmedLoc = input.loc?.trim() ?? '';
    if (trimmedLoc) {
      params.set('loc', trimmedLoc);
    }
    const lat = input.lat ?? null;
    const lng = input.lng ?? null;
    if (isValidLatLng(lat, lng)) {
      params.set('lat', formatCoord(lat!));
      params.set('lng', formatCoord(lng!));
    }
  }

  params.set('r', String(clampRadius(input.r)));

  if (input.open === true) {
    params.set('open', '1');
  }
  if (input.menu === true) {
    params.set('menu', '1');
  }
  if (input.price && VALID_PRICES.has(input.price)) {
    params.set('price', input.price);
  }
  const rating = clampRating(input.rating);
  if (rating > 0) {
    params.set('rating', String(rating));
  }
  if (input.sort && input.sort !== 'best' && VALID_SORTS.has(input.sort)) {
    params.set('sort', input.sort);
  }
  const trimmedChip = input.chip?.trim() ?? '';
  if (trimmedChip) {
    params.set('chip', trimmedChip);
  }

  return `?${params.toString()}`;
}

/**
 * Combines origin, pathname, and canonical search query string into a full shareable URL.
 */
export function buildAbsoluteShareUrl(
  input: SearchUrlBuildInput,
  locationLike?: LocationOriginLike,
): string {
  const search = buildSearchUrl(input);
  const origin =
    locationLike?.origin ??
    (typeof window !== 'undefined' ? window.location.origin : '');
  const pathname =
    locationLike?.pathname ??
    (typeof window !== 'undefined' ? window.location.pathname : '/');
  const normalizedPath = pathname || '/';
  return `${origin}${normalizedPath}${search}`;
}
