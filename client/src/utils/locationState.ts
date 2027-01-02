import type {
  BayAreaPreset,
  DishExpansion,
  GeocodeResult,
} from '../../../shared/types';

export interface CommittedLocation {
  label: string;
  lat: number;
  lng: number;
  presetId: string | null;
  isBayArea: boolean;
}

export const BAY_AREA_BOUNDS = {
  minLat: 36.98,
  maxLat: 38.55,
  minLng: -122.65,
  maxLng: -121.45,
} as const;

export const DEFAULT_COMMITTED_LOCATION: CommittedLocation = {
  label: 'San Jose, CA',
  lat: 37.3382,
  lng: -121.8863,
  presetId: 'san-jose',
  isBayArea: true,
};

export const EMPTY_LOCATION_ERROR =
  'Enter a city, ZIP code, or address — or pick a city below.';

const STATE_OR_COUNTRY_CODES = new Set([
  'US',
  'USA',
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
  'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
  'DC',
]);

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}

export function isCoordsInBayArea(lat: number, lng: number): boolean {
  if (!isValidLatLng(lat, lng)) return false;
  return (
    lat >= BAY_AREA_BOUNDS.minLat &&
    lat <= BAY_AREA_BOUNDS.maxLat &&
    lng >= BAY_AREA_BOUNDS.minLng &&
    lng <= BAY_AREA_BOUNDS.maxLng
  );
}

const INVISIBLE_LOCATION_CHARS_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
const RAW_COORD_PAIR_RE = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/;

export function cleanLocationInput(raw: string | null | undefined): string {
  return (raw ?? '').replace(INVISIBLE_LOCATION_CHARS_RE, '').trim();
}

export function formatShortCityLabel(
  label: string | null | undefined,
  fallback = 'Bay Area',
): string {
  const trimmed = cleanLocationInput(label);
  if (!trimmed) return fallback;

  if (/^(current location|my location)(\s*\(.*\))?$/i.test(trimmed)) {
    return 'Current location';
  }

  const coordMatch = trimmed.match(RAW_COORD_PAIR_RE);
  if (coordMatch) {
    const lat = Number(coordMatch[1]);
    const lng = Number(coordMatch[2]);
    if (isValidLatLng(lat, lng)) {
      return `${coordMatch[1]}, ${coordMatch[2]}`;
    }
  }

  const parts = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length === 0) return fallback;
  if (parts.length === 1) return parts[0];

  // Nominatim often splits street house numbers into part 0 (e.g. "1600, Amphitheatre Parkway, Mountain View").
  // Preserve 5-digit US ZIP codes (e.g. "95112, CA"), but skip bare street numbers when a city/street follows.
  const first = parts[0];
  const isZip = /^\d{5}(-\d{4})?$/.test(first);
  const isBareHouseNumber = /^\d+[a-z]?$/i.test(first) && !isZip;
  if (isBareHouseNumber) {
    if (parts.length >= 3) {
      const third = parts[2];
      if (third && !STATE_OR_COUNTRY_CODES.has(third.toUpperCase())) {
        return third;
      }
    }
    return parts[1];
  }

  return first;
}

export interface HeroHeadingInput {
  query: string;
  committedLocation: CommittedLocation;
  expansion: DishExpansion | null;
  hasSearched: boolean;
}

const HEADING_HOURS_MODIFIERS = new Set([
  'open late',
  'late night',
  'after midnight',
]);

export function formatExpansionHeadingTitle(
  expansion: Pick<DishExpansion, 'canonicalName' | 'rawQuery' | 'modifiers'>,
): string {
  const canonical = (expansion.canonicalName || expansion.rawQuery || '').trim();
  const raw = (expansion.rawQuery || '').trim();
  const modifiers = (expansion.modifiers ?? [])
    .map((m) => m.trim())
    .filter((m) => m && !HEADING_HOURS_MODIFIERS.has(m.toLowerCase()));
  if (modifiers.length === 0) return canonical;

  const rawLower = raw.toLowerCase();
  const canonicalLower = canonical.toLowerCase();
  const missing = modifiers.filter(
    (modifier) =>
      !canonicalLower.includes(modifier.toLowerCase()) &&
      rawLower.includes(modifier.toLowerCase()),
  );
  if (missing.length === 0) return canonical;

  if (raw && missing.every((modifier) => rawLower.includes(modifier.toLowerCase()))) {
    return raw;
  }

  const withMatch = raw.match(/\b(?:with|w\/)\s+(.+)$/i);
  if (withMatch?.[1]) {
    return `${canonical} with ${withMatch[1].trim()}`;
  }
  return `${canonical} with ${missing.join(', ')}`;
}

export function buildHeroHeading({
  query,
  committedLocation,
  expansion,
  hasSearched,
}: HeroHeadingInput): string {
  const cityShort = formatShortCityLabel(
    committedLocation.label,
    committedLocation.isBayArea ? 'Bay Area' : 'selected area',
  );
  if (hasSearched && expansion) {
    if (expansion.queryType === 'non_food') {
      return `"${expansion.rawQuery || expansion.canonicalName}" doesn't look like food`;
    }
    return `${formatExpansionHeadingTitle(expansion)} near ${cityShort}`;
  }
  const dishLabel =
    query.trim() ||
    (committedLocation.isBayArea ? 'Bay Area dishes' : 'Nearby dishes');
  return `${dishLabel} near ${cityShort}`;
}

function normalizeLocationForCompare(value: string): string {
  return cleanLocationInput(value).replace(/\s+/g, ' ').toLowerCase();
}

export function isDraftLocationDirty(
  locationInput: string,
  committedLocation: CommittedLocation,
): boolean {
  return (
    normalizeLocationForCompare(locationInput) !==
    normalizeLocationForCompare(committedLocation.label)
  );
}

export type LocationValidationResult =
  | { valid: true; trimmedInput: string }
  | { valid: false; error: string };

export function validateLocationInput(
  locationInput: string,
  options: {
    hasOverrideCoords?: boolean;
    presetId?: string | null;
  } = {},
): LocationValidationResult {
  const trimmed = cleanLocationInput(locationInput);
  if (options.hasOverrideCoords || options.presetId) {
    return { valid: true, trimmedInput: trimmed };
  }
  if (!trimmed) {
    return { valid: false, error: EMPTY_LOCATION_ERROR };
  }
  return { valid: true, trimmedInput: trimmed };
}

export function parseGeocodeLocation(payload: unknown): CommittedLocation | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const raw = payload as Partial<GeocodeResult> & Record<string, unknown>;
  if (!isValidLatLng(raw.lat, raw.lng)) return null;
  if (typeof raw.displayName !== 'string') return null;

  const label = cleanLocationInput(raw.displayName).replace(/\s+/g, ' ');
  if (!label || label.replace(/[,\s]+/g, '').length === 0) return null;

  const lat = raw.lat as number;
  const lng = raw.lng as number;
  const isBayArea =
    typeof raw.isBayArea === 'boolean'
      ? raw.isBayArea
      : isCoordsInBayArea(lat, lng);

  return {
    label,
    lat,
    lng,
    presetId: null,
    isBayArea,
  };
}

export function committedLocationFromPreset(
  preset: BayAreaPreset,
): CommittedLocation {
  return {
    label: preset.label,
    lat: preset.lat,
    lng: preset.lng,
    presetId: preset.id,
    isBayArea: isCoordsInBayArea(preset.lat, preset.lng),
  };
}

export function committedLocationFromGps(
  lat: number,
  lng: number,
): CommittedLocation | null {
  if (!isValidLatLng(lat, lng)) return null;
  const roundedLat = Number(lat.toFixed(5));
  const roundedLng = Number(lng.toFixed(5));
  return {
    label: `Current location (${roundedLat}, ${roundedLng})`,
    lat: roundedLat,
    lng: roundedLng,
    presetId: 'gps',
    isBayArea: isCoordsInBayArea(roundedLat, roundedLng),
  };
}

export function buildGeocodeErrorMessage(
  rawQuery: string,
  serverError?: string | null,
): string {
  const trimmedServer = cleanLocationInput(serverError);
  if (trimmedServer) return trimmedServer;
  const cleaned = cleanLocationInput(rawQuery);
  if (cleaned) {
    return `Could not find "${cleaned}". Enter a valid US city, ZIP code, or address — or pick a Bay Area city above.`;
  }
  return EMPTY_LOCATION_ERROR;
}

export function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

export function nextRequestId(currentId: number): number {
  return Number.isSafeInteger(currentId) && currentId >= 0 ? currentId + 1 : 1;
}

export function isCurrentRequest(
  requestId: number,
  latestRequestId: number,
): boolean {
  return requestId > 0 && requestId === latestRequestId;
}

export interface AsyncRequestGuard {
  begin: () => { id: number; controller: AbortController };
  invalidate: () => number;
  isCurrent: (id: number, signal?: AbortSignal | null) => boolean;
  finish: (id: number) => void;
  currentId: () => number;
}

export function createAsyncRequestGuard(): AsyncRequestGuard {
  let latestId = 0;
  let activeController: AbortController | null = null;

  const abortActive = () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };

  return {
    begin() {
      abortActive();
      latestId = nextRequestId(latestId);
      const controller = new AbortController();
      activeController = controller;
      return { id: latestId, controller };
    },
    invalidate() {
      abortActive();
      latestId = nextRequestId(latestId);
      return latestId;
    },
    isCurrent(id: number, signal?: AbortSignal | null) {
      if (signal?.aborted) return false;
      return isCurrentRequest(id, latestId);
    },
    finish(id: number) {
      if (isCurrentRequest(id, latestId)) {
        activeController = null;
      }
    },
    currentId() {
      return latestId;
    },
  };
}

export interface GeocodeFetchResponse {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
}

export type GeocodeFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<GeocodeFetchResponse>;

export type GeocodeOutcome =
  | { status: 'ok'; location: CommittedLocation }
  | { status: 'aborted' }
  | {
      status: 'error';
      error: string;
      reason: 'http_error' | 'invalid_payload' | 'network_error';
    };

export async function requestGeocodeLocation(
  rawQuery: string,
  guard: AsyncRequestGuard,
  fetchFn?: GeocodeFetchFn,
): Promise<GeocodeOutcome> {
  const trimmed = cleanLocationInput(rawQuery);
  if (!trimmed) {
    return {
      status: 'error',
      error: EMPTY_LOCATION_ERROR,
      reason: 'invalid_payload',
    };
  }

  const impl: GeocodeFetchFn = fetchFn ?? ((input, init) => fetch(input, init));
  const { id: seq, controller } = guard.begin();

  try {
    const res = await impl(`/api/geocode?q=${encodeURIComponent(trimmed)}`, {
      signal: controller.signal,
    });
    if (!guard.isCurrent(seq, controller.signal)) {
      return { status: 'aborted' };
    }

    if (!res.ok) {
      let serverError: string | null = null;
      try {
        const errBody = (await res.json()) as { error?: unknown } | null;
        if (errBody && typeof errBody.error === 'string') {
          serverError = errBody.error;
        }
      } catch {
        // ignore non-JSON error body
      }
      if (!guard.isCurrent(seq, controller.signal)) {
        return { status: 'aborted' };
      }
      guard.finish(seq);
      return {
        status: 'error',
        error: buildGeocodeErrorMessage(trimmed, serverError),
        reason: 'http_error',
      };
    }

    let rawPayload: unknown;
    try {
      rawPayload = await res.json();
    } catch {
      if (!guard.isCurrent(seq, controller.signal)) {
        return { status: 'aborted' };
      }
      guard.finish(seq);
      return {
        status: 'error',
        error: buildGeocodeErrorMessage(trimmed),
        reason: 'invalid_payload',
      };
    }

    if (!guard.isCurrent(seq, controller.signal)) {
      return { status: 'aborted' };
    }

    const parsed = parseGeocodeLocation(rawPayload);
    guard.finish(seq);
    if (!parsed) {
      return {
        status: 'error',
        error: buildGeocodeErrorMessage(trimmed),
        reason: 'invalid_payload',
      };
    }

    return { status: 'ok', location: parsed };
  } catch {
    if (!guard.isCurrent(seq, controller.signal)) {
      return { status: 'aborted' };
    }
    guard.finish(seq);
    return {
      status: 'error',
      error: 'Location lookup failed. Check your connection and try again.',
      reason: 'network_error',
    };
  }
}

export function resolveEffectiveMockMode(
  searchMockMode: boolean | null,
  serverMockMode: boolean,
): boolean {
  return searchMockMode ?? serverMockMode;
}

export interface MockModeCoverageNoticeInput {
  mockMode: boolean;
  committedLocation: CommittedLocation;
  hasSearched: boolean;
}

export function getMockModeCoverageNotice({
  mockMode,
  committedLocation,
  hasSearched,
}: MockModeCoverageNoticeInput): string | null {
  if (!mockMode || committedLocation.isBayArea) {
    return null;
  }
  const city = formatShortCityLabel(committedLocation.label, 'selected area');
  if (hasSearched) {
    return `Sample mode only covers Bay Area cities, so sample data does not include restaurants near ${city}. Pick a Bay Area city above to explore sample results.`;
  }
  return `Sample mode only covers Bay Area cities (${city} is outside sample coverage). Pick a Bay Area city above to explore sample results.`;
}

export function getCoverageNotice({
  mockMode,
  committedLocation,
  hasSearched,
}: MockModeCoverageNoticeInput): string | null {
  const mockNotice = getMockModeCoverageNotice({
    mockMode,
    committedLocation,
    hasSearched,
  });
  if (mockNotice) return mockNotice;
  if (!hasSearched || committedLocation.isBayArea) return null;
  const city = formatShortCityLabel(committedLocation.label, 'selected area');
  return `${city} is outside DishMap's Bay Area coverage. Results come from a live check and may be incomplete.`;
}
