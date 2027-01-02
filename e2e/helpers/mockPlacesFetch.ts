export type MockCallKind =
  | 'search_ids_only'
  | 'search_enterprise'
  | 'search_atmosphere'
  | 'place_details'
  | 'website';

export interface RecordedFetchCall {
  kind: MockCallKind;
  url: string;
  method: string;
  fieldMask: string | null;
  body: Record<string, unknown> | null;
  startedAtMs: number;
  status: number;
  initSignal?: AbortSignal | null;
}

export interface MockGooglePlaceFixture {
  id: string;
  displayName: { text: string };
  formattedAddress: string;
  location: { latitude: number; longitude: number };
  rating?: number;
  userRatingCount?: number;
  priceLevel?: string;
  businessStatus?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text: string };
  nationalPhoneNumber?: string;
  currentOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
  };
  regularOpeningHours?: {
    openNow?: boolean;
    weekdayDescriptions?: string[];
  };
  reviews?: Array<{
    text?: { text?: string };
    rating?: number;
    relativePublishTimeDescription?: string;
  }>;
}

export interface MockPlacesControllerOptions {
  /** Place fixtures keyed by Google Place ID (`ChIJ...`). */
  placesById?: Record<string, MockGooglePlaceFixture>;
  /**
   * Optional ordered list of live Text Search candidates (used when a
   * `places:searchText` call is NOT `places.id` or when a custom matcher isn't matched).
   */
  liveSearchCandidates?: MockGooglePlaceFixture[];
  /** Custom handler for `places:searchText` (overrides default lookup when returned non-undefined). */
  onSearchText?: (ctx: {
    url: string;
    fieldMask: string | null;
    body: Record<string, unknown>;
    init?: RequestInit;
    callIndex: number;
  }) => Promise<Response | undefined> | Response | undefined;
  /** Custom handler for `places/:id` (overrides default lookup when returned non-undefined). */
  onPlaceDetails?: (ctx: {
    placeId: string;
    url: string;
    fieldMask: string | null;
    init?: RequestInit;
    callIndex: number;
  }) => Promise<Response | undefined> | Response | undefined;
  /** Fixture HTML responses for `https://fixture-menu.test/...`. */
  websitesByUrl?: Record<string, string>;
  /** Optional artificial latency for Places calls (ms). */
  latencyMs?: number;
}

export function jsonResponse(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function makeGooglePlaceFixture(
  overrides: Partial<MockGooglePlaceFixture> & {
    id: string;
    name: string;
    lat: number;
    lng: number;
  },
): MockGooglePlaceFixture {
  const days = [
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
    'Sunday',
  ];
  const hoursRange = '11:00 AM – 9:30 PM';
  return {
    id: overrides.id,
    displayName: overrides.displayName ?? { text: overrides.name },
    formattedAddress:
      overrides.formattedAddress ?? '100 Main St, San Jose, CA 95113, USA',
    location: overrides.location ?? {
      latitude: overrides.lat,
      longitude: overrides.lng,
    },
    rating: overrides.rating === undefined ? 4.5 : overrides.rating,
    userRatingCount: overrides.userRatingCount ?? 250,
    priceLevel: overrides.priceLevel ?? 'PRICE_LEVEL_MODERATE',
    businessStatus: overrides.businessStatus ?? 'OPERATIONAL',
    websiteUri: overrides.websiteUri ?? 'https://fixture-menu.test/menu',
    googleMapsUri:
      overrides.googleMapsUri ??
      `https://www.google.com/maps/place/?q=place_id:${overrides.id}`,
    primaryTypeDisplayName: overrides.primaryTypeDisplayName ?? {
      text: 'Vietnamese Restaurant',
    },
    nationalPhoneNumber: overrides.nationalPhoneNumber ?? '(408) 555-0100',
    currentOpeningHours: overrides.currentOpeningHours ?? {
      openNow: true,
      weekdayDescriptions: days.map((d) => `${d}: ${hoursRange}`),
    },
    regularOpeningHours: overrides.regularOpeningHours ?? {
      openNow: true,
      weekdayDescriptions: days.map((d) => `${d}: ${hoursRange}`),
    },
    ...(overrides.reviews ? { reviews: overrides.reviews } : {}),
  };
}

export function weekdayHoursForAllDays(range: string): {
  openNow: boolean;
  weekdayDescriptions: string[];
} {
  const days = [
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
    'Sunday',
  ];
  return {
    openNow: true,
    weekdayDescriptions: days.map((d) => `${d}: ${range}`),
  };
}

function getHeaderCaseInsensitive(
  headers: HeadersInit | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === target);
    return found ? found[1] : null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return typeof v === 'string' ? v : String(v);
    }
  }
  return null;
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeForMatch(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface MockPlacesController {
  fetchFn: typeof fetch;
  calls: RecordedFetchCall[];
  placesById: Record<string, MockGooglePlaceFixture>;
  liveSearchCandidates: MockGooglePlaceFixture[];
  websitesByUrl: Record<string, string>;
  resetCalls: () => void;
  callsByKind: (kind: MockCallKind) => RecordedFetchCall[];
  install: () => void;
  restore: () => void;
}

/**
 * Routing `globalThis.fetch` controller for deterministic offline E2E tests.
 * Passes `127.0.0.1` / `localhost` directly to real fetch, mocks Google Places
 * & fixture websites, and throws loudly on any unexpected external host.
 */
export function createMockPlacesController(
  options: MockPlacesControllerOptions = {},
): MockPlacesController {
  const origFetch = globalThis.fetch.bind(globalThis);
  const calls: RecordedFetchCall[] = [];
  const placesById: Record<string, MockGooglePlaceFixture> = {
    ...(options.placesById ?? {}),
  };
  const liveSearchCandidates: MockGooglePlaceFixture[] = [
    ...(options.liveSearchCandidates ?? []),
  ];
  const websitesByUrl: Record<string, string> = {
    ...(options.websitesByUrl ?? {}),
  };

  let installed = false;
  let savedGlobalFetch: typeof fetch | null = null;

  const fetchFn: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    // Pass loopback Express HTTP / SSE traffic directly to Node's real fetch
    if (
      url.startsWith('http://127.0.0.1:') ||
      url.startsWith('http://localhost:')
    ) {
      return origFetch(input, init);
    }

    const method = (init?.method ?? 'GET').toUpperCase();
    const fieldMask = getHeaderCaseInsensitive(init?.headers, 'X-Goog-FieldMask');
    const startedAtMs = Date.now();

    // 1. Google Places Text Search
    if (url.startsWith('https://places.googleapis.com/v1/places:searchText')) {
      const parsedBody: Record<string, unknown> =
        typeof init?.body === 'string' && init.body.trim()
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};

      const kind: MockCallKind =
        fieldMask?.trim() === 'places.id'
          ? 'search_ids_only'
          : fieldMask?.includes('places.reviews')
            ? 'search_atmosphere'
            : 'search_enterprise';

      const callRecord: RecordedFetchCall = {
        kind,
        url,
        method,
        fieldMask,
        body: parsedBody,
        startedAtMs,
        status: 200,
        initSignal: init?.signal ?? null,
      };
      calls.push(callRecord);

      if (options.latencyMs && options.latencyMs > 0) {
        await sleepWithAbort(options.latencyMs, init?.signal);
      }

      if (options.onSearchText) {
        const custom = await options.onSearchText({
          url,
          fieldMask,
          body: parsedBody,
          init,
          callIndex: calls.length - 1,
        });
        if (custom) {
          callRecord.status = custom.status;
          return custom;
        }
      }

      // Default matching logic for places:searchText
      const textQuery =
        typeof parsedBody.textQuery === 'string' ? parsedBody.textQuery : '';
      const normQuery = normalizeForMatch(textQuery);
      const maxResults =
        typeof parsedBody.maxResultCount === 'number'
          ? parsedBody.maxResultCount
          : 10;

      if (kind === 'search_ids_only' || kind === 'search_enterprise') {
        const allFixtures = Object.values(placesById);
        // Prefer exact / token substring match on displayName inside query
        const matched = allFixtures.filter((p) => {
          const normName = normalizeForMatch(p.displayName.text);
          if (!normName) return false;
          return normQuery.includes(normName) || normName.includes(normQuery);
        });

        // Also check bounding box if locationRestriction.rectangle present
        const rect = (
          parsedBody.locationRestriction as
            | {
                rectangle?: {
                  low?: { latitude: number; longitude: number };
                  high?: { latitude: number; longitude: number };
                };
              }
            | undefined
        )?.rectangle;

        const inBox = (p: MockGooglePlaceFixture) => {
          if (!rect?.low || !rect?.high) return true;
          return (
            p.location.latitude >= rect.low.latitude &&
            p.location.latitude <= rect.high.latitude &&
            p.location.longitude >= rect.low.longitude &&
            p.location.longitude <= rect.high.longitude
          );
        };

        const filtered = matched.filter(inBox).slice(0, maxResults);
        if (kind === 'search_ids_only') {
          return jsonResponse({
            places: filtered.map((p) => ({ id: p.id })),
          });
        }
        return jsonResponse({ places: filtered });
      }

      // Live search (atmosphere / discovery)
      return jsonResponse({
        places: liveSearchCandidates.slice(0, maxResults),
      });
    }

    // 2. Google Places Place Details (`GET /v1/places/:id`)
    if (url.startsWith('https://places.googleapis.com/v1/places/')) {
      const placeId = decodeURIComponent(
        url
          .slice('https://places.googleapis.com/v1/places/'.length)
          .split('?')[0],
      );

      const callRecord: RecordedFetchCall = {
        kind: 'place_details',
        url,
        method,
        fieldMask,
        body: null,
        startedAtMs,
        status: 200,
        initSignal: init?.signal ?? null,
      };
      calls.push(callRecord);

      if (options.latencyMs && options.latencyMs > 0) {
        await sleepWithAbort(options.latencyMs, init?.signal);
      }

      if (options.onPlaceDetails) {
        const custom = await options.onPlaceDetails({
          placeId,
          url,
          fieldMask,
          init,
          callIndex: calls.length - 1,
        });
        if (custom) {
          callRecord.status = custom.status;
          return custom;
        }
      }

      const fixture = placesById[placeId];
      if (!fixture) {
        callRecord.status = 404;
        return jsonResponse({ error: { code: 404, message: 'Not Found' } }, 404);
      }
      return jsonResponse(fixture, 200);
    }

    // 3. Fixture menu HTML websites
    if (url.startsWith('https://fixture-menu.test/')) {
      const html = websitesByUrl[url] ?? '<html><body><p>Menu</p></body></html>';
      const callRecord: RecordedFetchCall = {
        kind: 'website',
        url,
        method,
        fieldMask: null,
        body: null,
        startedAtMs,
        status: 200,
        initSignal: init?.signal ?? null,
      };
      calls.push(callRecord);
      return new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    throw new Error(
      `Unexpected external network call in offline E2E test: ${method} ${url}`,
    );
  };

  return {
    fetchFn,
    calls,
    placesById,
    liveSearchCandidates,
    websitesByUrl,
    resetCalls: () => {
      calls.length = 0;
    },
    callsByKind: (kind: MockCallKind) => calls.filter((c) => c.kind === kind),
    install: () => {
      if (installed) return;
      savedGlobalFetch = globalThis.fetch;
      globalThis.fetch = fetchFn;
      installed = true;
    },
    restore: () => {
      if (!installed) return;
      if (savedGlobalFetch) {
        globalThis.fetch = savedGlobalFetch;
      }
      savedGlobalFetch = null;
      installed = false;
    },
  };
}
