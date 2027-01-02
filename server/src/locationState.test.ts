import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_COMMITTED_LOCATION,
  EMPTY_LOCATION_ERROR,
  buildGeocodeErrorMessage,
  buildHeroHeading,
  cleanLocationInput,
  committedLocationFromGps,
  committedLocationFromPreset,
  createAsyncRequestGuard,
  formatShortCityLabel,
  getCoverageNotice,
  getMockModeCoverageNotice,
  isAbortError,
  isCoordsInBayArea,
  isCurrentRequest,
  isDraftLocationDirty,
  isValidLatLng,
  nextRequestId,
  parseGeocodeLocation,
  requestGeocodeLocation,
  resolveEffectiveMockMode,
  validateLocationInput,
  type CommittedLocation,
  type GeocodeFetchFn,
  type GeocodeFetchResponse,
} from '../../client/src/utils/locationState.js';
import type { DishExpansion } from '../../shared/types.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 404): GeocodeFetchResponse {
  return {
    ok,
    status,
    json: async () => body,
  };
}

function makeExpansion(overrides: Partial<DishExpansion> = {}): DishExpansion {
  return {
    rawQuery: 'súp cua',
    queryType: 'dish',
    canonicalName: 'Súp Cua',
    variants: ['súp cua', 'crab soup'],
    modifiers: [],
    inferredCuisine: 'Vietnamese',
    relatedCousins: [],
    openLateRequested: false,
    searchQueries: ['sup cua'],
    ...overrides,
  };
}

const NYC_COMMITTED: CommittedLocation = {
  label: 'New York, NY',
  lat: 40.7128,
  lng: -74.006,
  presetId: null,
  isBayArea: false,
};

describe('locationState (Issue 4)', () => {
  describe('draft vs committed location isolation', () => {
    it('keeps hero heading and map label on committed San Jose while user edits draft input to New York or invalid text', () => {
      const committed = DEFAULT_COMMITTED_LOCATION;
      const expansion = makeExpansion();

      // User edits draft input without submitting
      for (const draftInput of ['New York', 'zzzzinvalid', '', '   ']) {
        expect(isDraftLocationDirty(draftInput, committed)).toBe(true);

        const heading = buildHeroHeading({
          query: 'súp cua',
          committedLocation: committed,
          expansion,
          hasSearched: true,
        });
        const mapLabel = formatShortCityLabel(committed.label);

        expect(heading).toBe('Súp Cua near San Jose');
        expect(mapLabel).toBe('San Jose');
        expect(heading).not.toContain('New York');
        expect(heading).not.toContain('zzzzinvalid');
      }
    });

    it('treats case/whitespace-equivalent draft text as clean and detects genuine edits', () => {
      expect(isDraftLocationDirty('San Jose, CA', DEFAULT_COMMITTED_LOCATION)).toBe(false);
      expect(isDraftLocationDirty('  san jose,   ca  ', DEFAULT_COMMITTED_LOCATION)).toBe(false);
      expect(isDraftLocationDirty('San Jose', DEFAULT_COMMITTED_LOCATION)).toBe(true);
      expect(isDraftLocationDirty('San Francisco, CA', DEFAULT_COMMITTED_LOCATION)).toBe(true);
    });
  });

  describe('empty location validation', () => {
    it('rejects empty and whitespace-only location input when no preset or override coords are supplied', () => {
      for (const empty of ['', '   ', '\t\n  ']) {
        const result = validateLocationInput(empty);
        expect(result).toEqual({
          valid: false,
          error: EMPTY_LOCATION_ERROR,
        });
        expect(EMPTY_LOCATION_ERROR).toBe(
          'Enter a city, ZIP code, or address — or pick a city below.',
        );
      }
    });

    it('allows empty location input when a presetId or override GPS coordinates are supplied', () => {
      expect(validateLocationInput('', { presetId: 'san-jose' })).toEqual({
        valid: true,
        trimmedInput: '',
      });
      expect(validateLocationInput('   ', { hasOverrideCoords: true })).toEqual({
        valid: true,
        trimmedInput: '',
      });
    });

    it('rejects zero-width invisible characters in validateLocationInput and strips them via cleanLocationInput', () => {
      for (const invisible of [
        '\u200B',
        '\u200C',
        '\u200D',
        '\u2060',
        '\uFEFF',
        '  \u200B\u200C\u200D\u2060\uFEFF  ',
      ]) {
        expect(cleanLocationInput(invisible)).toBe('');
        expect(validateLocationInput(invisible)).toEqual({
          valid: false,
          error: EMPTY_LOCATION_ERROR,
        });
      }

      expect(cleanLocationInput(' \u200BNew York, NY\uFEFF ')).toBe('New York, NY');
      expect(validateLocationInput('  \u200BNew York, NY\u2060  ')).toEqual({
        valid: true,
        trimmedInput: 'New York, NY',
      });
    });

    it('accepts and trims non-empty draft location input', () => {
      expect(validateLocationInput('  New York, NY  ')).toEqual({
        valid: true,
        trimmedInput: 'New York, NY',
      });
    });
  });

  describe('coordinate & geocode payload validation', () => {
    it('validates lat/lng finiteness and range bounds', () => {
      expect(isValidLatLng(37.3382, -121.8863)).toBe(true);
      expect(isValidLatLng(90, 180)).toBe(true);
      expect(isValidLatLng(-90, -180)).toBe(true);

      expect(isValidLatLng(Number.NaN, -121.8863)).toBe(false);
      expect(isValidLatLng(37.3382, Number.POSITIVE_INFINITY)).toBe(false);
      expect(isValidLatLng(90.0001, 0)).toBe(false);
      expect(isValidLatLng(-91, 0)).toBe(false);
      expect(isValidLatLng(0, 180.0001)).toBe(false);
      expect(isValidLatLng(0, -181)).toBe(false);
      expect(isValidLatLng('37.3382', '-121.8863')).toBe(false);
      expect(isValidLatLng(null, undefined)).toBe(false);
    });

    it('parses valid geocode payloads and rejects invalid coords or empty displayName', () => {
      expect(
        parseGeocodeLocation({
          displayName: '  New York,   NY ',
          lat: 40.7128,
          lng: -74.006,
          isBayArea: false,
        }),
      ).toEqual({
        label: 'New York, NY',
        lat: 40.7128,
        lng: -74.006,
        presetId: null,
        isBayArea: false,
      });

      // Derives isBayArea from coordinates when omitted in payload
      expect(
        parseGeocodeLocation({
          displayName: 'San Francisco, CA',
          lat: 37.7749,
          lng: -122.4194,
        }),
      ).toEqual({
        label: 'San Francisco, CA',
        lat: 37.7749,
        lng: -122.4194,
        presetId: null,
        isBayArea: true,
      });

      // Rejects malformed payloads
      expect(parseGeocodeLocation(null)).toBeNull();
      expect(parseGeocodeLocation('New York')).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: '', lat: 40.7128, lng: -74.006, isBayArea: false }),
      ).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: '   ', lat: 40.7128, lng: -74.006, isBayArea: false }),
      ).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: 'Nowhere', lat: Number.NaN, lng: -74.006 }),
      ).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: 'Mars', lat: 95, lng: -74.006 }),
      ).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: 'Beyond', lat: 40, lng: -190 }),
      ).toBeNull();
      // Rejects comma-only and invisible zero-width displayName payloads
      expect(
        parseGeocodeLocation({ displayName: ', , ', lat: 40.7128, lng: -74.006, isBayArea: false }),
      ).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: ',', lat: 40.7128, lng: -74.006, isBayArea: false }),
      ).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: '\u200B', lat: 40.7128, lng: -74.006, isBayArea: false }),
      ).toBeNull();
      expect(
        parseGeocodeLocation({ displayName: ' , \u200B\uFEFF , ', lat: 40.7128, lng: -74.006, isBayArea: false }),
      ).toBeNull();
    });
  });

  describe('geocode failure handling & stale-result invalidation', () => {
    it('returns structured error on 404, network error, bad JSON, NaN/out-of-range coords, and empty displayName without mutating committed location', async () => {
      const guard = createAsyncRequestGuard();
      let committed: CommittedLocation = DEFAULT_COMMITTED_LOCATION;
      let staleResults = ['place-san-jose-1', 'place-san-jose-2'];

      const clearResults = () => {
        staleResults = [];
      };

      // 1. 404 with server message
      const res404 = await requestGeocodeLocation(
        'zzzzinvalid',
        guard,
        async () => jsonResponse({ error: 'Location "zzzzinvalid" not found.' }, false, 404),
      );
      expect(res404).toEqual({
        status: 'error',
        error: 'Location "zzzzinvalid" not found.',
        reason: 'http_error',
      });
      clearResults();
      expect(staleResults).toEqual([]);
      expect(committed).toEqual(DEFAULT_COMMITTED_LOCATION);
      expect(
        buildHeroHeading({
          query: 'súp cua',
          committedLocation: committed,
          expansion: null,
          hasSearched: false,
        }),
      ).toBe('súp cua near San Jose');

      // 2. 404 with non-JSON body falls back to accurate US-wide + Bay Area copy
      const res404NoJson = await requestGeocodeLocation(
        'zzzzinvalid',
        guard,
        async () => ({
          ok: false,
          status: 404,
          json: async () => {
            throw new SyntaxError('Unexpected token');
          },
        }),
      );
      expect(res404NoJson.status).toBe('error');
      if (res404NoJson.status === 'error') {
        expect(res404NoJson.reason).toBe('http_error');
        expect(res404NoJson.error).toContain('US city, ZIP code, or address');
      }

      // 3. Network error
      const resNet = await requestGeocodeLocation('New York', guard, async () => {
        throw new TypeError('Failed to fetch');
      });
      expect(resNet).toEqual({
        status: 'error',
        error: 'Location lookup failed. Check your connection and try again.',
        reason: 'network_error',
      });

      // 4. Out-of-range coords payload
      const resBadCoords = await requestGeocodeLocation(
        'BadCoords',
        guard,
        async () => jsonResponse({ displayName: 'BadCoords', lat: 120, lng: -74 }),
      );
      expect(resBadCoords.status).toBe('error');
      if (resBadCoords.status === 'error') {
        expect(resBadCoords.reason).toBe('invalid_payload');
      }

      // 5. Empty displayName payload
      const resEmptyName = await requestGeocodeLocation(
        'EmptyName',
        guard,
        async () => jsonResponse({ displayName: '   ', lat: 40.7128, lng: -74.006 }),
      );
      expect(resEmptyName.status).toBe('error');
      if (resEmptyName.status === 'error') {
        expect(resEmptyName.reason).toBe('invalid_payload');
      }

      // 6. Comma-only displayName payload
      const resCommaOnly = await requestGeocodeLocation(
        'CommaOnly',
        guard,
        async () => jsonResponse({ displayName: ', , ', lat: 40.7128, lng: -74.006, isBayArea: false }),
      );
      expect(resCommaOnly.status).toBe('error');
      if (resCommaOnly.status === 'error') {
        expect(resCommaOnly.reason).toBe('invalid_payload');
      }

      // 7. Zero-width-only input rejected before calling fetch
      const spyFetch = vi.fn<GeocodeFetchFn>();
      const resInvisible = await requestGeocodeLocation(' \u200B\u2060 ', guard, spyFetch);
      expect(spyFetch).not.toHaveBeenCalled();
      expect(resInvisible).toEqual({
        status: 'error',
        error: EMPTY_LOCATION_ERROR,
        reason: 'invalid_payload',
      });

      // Committed location remains untouched through all failures
      expect(committed).toEqual(DEFAULT_COMMITTED_LOCATION);
      expect(buildGeocodeErrorMessage('')).toBe(EMPTY_LOCATION_ERROR);
      expect(buildGeocodeErrorMessage('\u200B')).toBe(EMPTY_LOCATION_ERROR);
    });
  });

  describe('stale geocode cancellation & monotonic sequence guard', () => {
    it('increments monotonic sequence IDs and checks currency strictly', () => {
      expect(nextRequestId(0)).toBe(1);
      expect(nextRequestId(1)).toBe(2);
      expect(nextRequestId(-5)).toBe(1);
      expect(nextRequestId(Number.NaN)).toBe(1);

      expect(isCurrentRequest(0, 0)).toBe(false);
      expect(isCurrentRequest(1, 1)).toBe(true);
      expect(isCurrentRequest(1, 2)).toBe(false);
    });

    it('aborts and ignores a slow /api/geocode response when superseded by a preset click or newer submit', async () => {
      const guard = createAsyncRequestGuard();
      const slowNy = createDeferred<GeocodeFetchResponse>();
      const fastChicago = createDeferred<GeocodeFetchResponse>();
      const signals: Array<AbortSignal | undefined> = [];

      let call = 0;
      const fetchFn = vi.fn<GeocodeFetchFn>((_url, init) => {
        signals.push(init?.signal ?? undefined);
        call += 1;
        return call === 1 ? slowNy.promise : fastChicago.promise;
      });

      // Request 1: slow New York geocode
      const pNy = requestGeocodeLocation('New York', guard, fetchFn);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(false);

      // Request 2: user submits Chicago before New York resolves
      const pChicago = requestGeocodeLocation('Chicago', guard, fetchFn);
      expect(signals).toHaveLength(2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);

      // Chicago resolves first
      fastChicago.resolve(
        jsonResponse({
          displayName: 'Chicago, IL',
          lat: 41.8781,
          lng: -87.6298,
          isBayArea: false,
        }),
      );
      const chicagoOutcome = await pChicago;
      expect(chicagoOutcome).toEqual({
        status: 'ok',
        location: {
          label: 'Chicago, IL',
          lat: 41.8781,
          lng: -87.6298,
          presetId: null,
          isBayArea: false,
        },
      });

      // Slow New York resolves LATE (even ignoring AbortSignal) -> MUST be ignored as aborted!
      slowNy.resolve(
        jsonResponse({
          displayName: 'New York, NY',
          lat: 40.7128,
          lng: -74.006,
          isBayArea: false,
        }),
      );
      expect(await pNy).toEqual({ status: 'aborted' });
    });

    it('invalidates both an in-flight geocode (with AbortError) and a pending GPS callback when a preset is clicked', async () => {
      const guard = createAsyncRequestGuard();
      const slowFetch = createDeferred<GeocodeFetchResponse>();
      let capturedSignal: AbortSignal | undefined;

      const fetchFn: GeocodeFetchFn = (_url, init) => {
        capturedSignal = init?.signal ?? undefined;
        return slowFetch.promise;
      };

      // In-flight geocode
      const pGeo = requestGeocodeLocation('Seattle', guard, fetchFn);
      expect(capturedSignal?.aborted).toBe(false);

      // User clicks GPS -> aborts Seattle geocode and captures gpsSeq
      const gpsSeq = guard.invalidate();
      expect(capturedSignal?.aborted).toBe(true);
      expect(guard.isCurrent(gpsSeq)).toBe(true);

      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      expect(isAbortError(abortErr)).toBe(true);
      slowFetch.reject(abortErr);
      expect(await pGeo).toEqual({ status: 'aborted' });

      // User clicks Oakland preset BEFORE GPS callback fires -> invalidates gpsSeq
      const presetSeq = guard.invalidate();
      expect(presetSeq).toBeGreaterThan(gpsSeq);
      expect(guard.isCurrent(gpsSeq)).toBe(false);
      expect(guard.isCurrent(presetSeq)).toBe(true);
    });

    it('treats an external AbortError as network_error (not aborted) when signal is NOT aborted and request is still current', async () => {
      const guard = createAsyncRequestGuard();
      let observedSignal: AbortSignal | undefined;

      const outcome = await requestGeocodeLocation(
        'New York',
        guard,
        async (_url, init) => {
          observedSignal = init?.signal ?? undefined;
          const externalTimeout = new Error('The operation timed out');
          externalTimeout.name = 'AbortError';
          throw externalTimeout;
        },
      );

      expect(observedSignal?.aborted).toBe(false);
      expect(outcome).toEqual({
        status: 'error',
        reason: 'network_error',
        error: 'Location lookup failed. Check your connection and try again.',
      });

      // Guard finished cleanly and accepts a follow-up request
      const followUp = await requestGeocodeLocation(
        'Chicago',
        guard,
        async () =>
          jsonResponse({
            displayName: 'Chicago, IL',
            lat: 41.8781,
            lng: -87.6298,
            isBayArea: false,
          }),
      );
      expect(followUp.status).toBe('ok');
    });
  });

  describe('Bay Area coordinate bounds & mock-mode coverage notice', () => {
    it('accurately detects Bay Area vs non-Bay-Area coordinates for presets and GPS', () => {
      expect(isCoordsInBayArea(37.3382, -121.8863)).toBe(true); // San Jose
      expect(isCoordsInBayArea(37.7749, -122.4194)).toBe(true); // San Francisco
      expect(isCoordsInBayArea(37.8044, -122.2712)).toBe(true); // Oakland

      expect(isCoordsInBayArea(40.7128, -74.006)).toBe(false); // New York
      expect(isCoordsInBayArea(34.0522, -118.2437)).toBe(false); // Los Angeles
      expect(isCoordsInBayArea(Number.NaN, -121.8863)).toBe(false);

      const sfPreset = committedLocationFromPreset({
        id: 'san-francisco',
        label: 'San Francisco, CA',
        shortLabel: 'San Francisco',
        lat: 37.7749,
        lng: -122.4194,
      });
      expect(sfPreset.isBayArea).toBe(true);
      expect(sfPreset.presetId).toBe('san-francisco');

      const bayGps = committedLocationFromGps(37.3382123, -121.8863456);
      expect(bayGps).toEqual({
        label: 'Current location (37.33821, -121.88635)',
        lat: 37.33821,
        lng: -121.88635,
        presetId: 'gps',
        isBayArea: true,
      });

      const nycGps = committedLocationFromGps(40.7128, -74.006);
      expect(nycGps?.isBayArea).toBe(false);
      expect(nycGps?.presetId).toBe('gps');

      expect(committedLocationFromGps(Number.NaN, -74.006)).toBeNull();
      expect(committedLocationFromGps(95, 0)).toBeNull();
    });

    it('returns a clear mock-mode coverage notice only for non-Bay-Area committed locations in mock mode', () => {
      const noticeAfterSearch = getMockModeCoverageNotice({
        mockMode: true,
        committedLocation: NYC_COMMITTED,
        hasSearched: true,
      });
      expect(noticeAfterSearch).not.toBeNull();
      expect(noticeAfterSearch).toContain('Bay Area');
      expect(noticeAfterSearch).toContain('New York');

      const noticeBeforeSearch = getMockModeCoverageNotice({
        mockMode: true,
        committedLocation: NYC_COMMITTED,
        hasSearched: false,
      });
      expect(noticeBeforeSearch).not.toBeNull();
      expect(noticeBeforeSearch).toContain('New York');

      // Hidden in live mode even outside Bay Area
      expect(
        getMockModeCoverageNotice({
          mockMode: false,
          committedLocation: NYC_COMMITTED,
          hasSearched: true,
        }),
      ).toBeNull();

      const liveNotice = getCoverageNotice({
        mockMode: false,
        committedLocation: NYC_COMMITTED,
        hasSearched: true,
      });
      expect(liveNotice).toContain('New York');
      expect(liveNotice).toMatch(/outside/i);

      // Hidden for Bay Area locations even in mock mode
      expect(
        getMockModeCoverageNotice({
          mockMode: true,
          committedLocation: DEFAULT_COMMITTED_LOCATION,
          hasSearched: true,
        }),
      ).toBeNull();
    });

    it('resolves effectiveMockMode without flashing sample-mode notice during live-mode non-Bay-Area searches', () => {
      // Tri-state resolution: null defers to /api/health serverMockMode
      expect(resolveEffectiveMockMode(null, false)).toBe(false);
      expect(resolveEffectiveMockMode(null, true)).toBe(true);
      expect(resolveEffectiveMockMode(false, true)).toBe(false);
      expect(resolveEffectiveMockMode(true, false)).toBe(true);

      // Live mode (serverMockMode=false) before SSE expansion reports mockMode (searchMockMode=null):
      // searching New York must NOT trigger the sample-mode Bay Area coverage notice
      const liveEffective = resolveEffectiveMockMode(null, false);
      expect(liveEffective).toBe(false);
      expect(
        getMockModeCoverageNotice({
          mockMode: liveEffective,
          committedLocation: NYC_COMMITTED,
          hasSearched: true,
        }),
      ).toBeNull();

      // Mock mode (serverMockMode=true) before SSE expansion reports mockMode (searchMockMode=null):
      // searching New York still shows the helpful Bay Area sample coverage notice
      const mockEffective = resolveEffectiveMockMode(null, true);
      expect(mockEffective).toBe(true);
      expect(
        getMockModeCoverageNotice({
          mockMode: mockEffective,
          committedLocation: NYC_COMMITTED,
          hasSearched: true,
        }),
      ).toContain('New York');
    });
  });

  describe('formatShortCityLabel & buildHeroHeading formatting', () => {
    it('formats city/state, multi-comma Nominatim strings, ZIPs, Current location, and empty fallbacks cleanly', () => {
      expect(formatShortCityLabel('San Jose, CA')).toBe('San Jose');
      expect(formatShortCityLabel('New York, NY')).toBe('New York');
      expect(formatShortCityLabel('Flushing, Queens, NY')).toBe('Flushing');
      expect(formatShortCityLabel('1600, Amphitheatre Parkway, Mountain View')).toBe(
        'Mountain View',
      );
      expect(formatShortCityLabel('123, Main St, San Jose, CA')).toBe('San Jose');
      expect(formatShortCityLabel('100, Market Street, CA')).toBe('Market Street');
      expect(formatShortCityLabel('42, Market St')).toBe('Market St');
      expect(formatShortCityLabel('1600, Pennsylvania Ave')).toBe('Pennsylvania Ave');
      expect(formatShortCityLabel('10001')).toBe('10001');
      expect(formatShortCityLabel('95112')).toBe('95112');
      expect(formatShortCityLabel('95112, United States')).toBe('95112');
      expect(formatShortCityLabel('10001, NY')).toBe('10001');
      expect(formatShortCityLabel('37.3382, -121.8863')).toBe('37.3382, -121.8863');
      expect(formatShortCityLabel('40.7128,-74.006')).toBe('40.7128, -74.006');
      expect(formatShortCityLabel('Current location')).toBe('Current location');
      expect(formatShortCityLabel('Current location (37.3382, -121.8863)')).toBe(
        'Current location',
      );
      expect(formatShortCityLabel('My Location (37.3382, -121.8863)')).toBe(
        'Current location',
      );
      expect(formatShortCityLabel('')).toBe('Bay Area');
      expect(formatShortCityLabel('   ')).toBe('Bay Area');
      expect(formatShortCityLabel(null)).toBe('Bay Area');
      expect(formatShortCityLabel(undefined)).toBe('Bay Area');
      expect(formatShortCityLabel(', , ', 'selected area')).toBe('selected area');
      expect(formatShortCityLabel('\u200B', 'selected area')).toBe('selected area');
    });

    it('builds hero headings for pre-search, post-search, non_food, empty queries, and non-Bay-Area fallbacks', () => {
      expect(
        buildHeroHeading({
          query: 'súp cua',
          committedLocation: DEFAULT_COMMITTED_LOCATION,
          expansion: null,
          hasSearched: false,
        }),
      ).toBe('súp cua near San Jose');

      expect(
        buildHeroHeading({
          query: '',
          committedLocation: DEFAULT_COMMITTED_LOCATION,
          expansion: null,
          hasSearched: false,
        }),
      ).toBe('Bay Area dishes near San Jose');

      expect(
        buildHeroHeading({
          query: '',
          committedLocation: NYC_COMMITTED,
          expansion: null,
          hasSearched: false,
        }),
      ).toBe('Nearby dishes near New York');

      expect(
        buildHeroHeading({
          query: 'ramen',
          committedLocation: NYC_COMMITTED,
          expansion: makeExpansion({ canonicalName: 'Ramen', rawQuery: 'ramen' }),
          hasSearched: true,
        }),
      ).toBe('Ramen near New York');

      expect(
        buildHeroHeading({
          query: 'súp cua with quail egg',
          committedLocation: DEFAULT_COMMITTED_LOCATION,
          expansion: makeExpansion({
            rawQuery: 'súp cua with quail egg',
            canonicalName: 'Súp Cua',
            modifiers: ['quail egg'],
          }),
          hasSearched: true,
        }),
      ).toMatch(/quail egg/i);

      // Non-Bay-Area fallback must NEVER say "Bay Area"
      const malformedNonBay: CommittedLocation = {
        ...NYC_COMMITTED,
        label: ', , ',
      };
      const nonBayHeading = buildHeroHeading({
        query: 'ramen',
        committedLocation: malformedNonBay,
        expansion: null,
        hasSearched: false,
      });
      expect(nonBayHeading).toBe('ramen near selected area');
      expect(nonBayHeading).not.toContain('Bay Area');

      const nonBayNotice = getMockModeCoverageNotice({
        mockMode: true,
        committedLocation: malformedNonBay,
        hasSearched: true,
      });
      expect(nonBayNotice).toContain('selected area');
      expect(nonBayNotice).not.toContain('near Bay Area');

      expect(
        buildHeroHeading({
          query: 'lawnmower',
          committedLocation: DEFAULT_COMMITTED_LOCATION,
          expansion: makeExpansion({
            queryType: 'non_food',
            rawQuery: 'lawnmower',
            canonicalName: 'lawnmower',
          }),
          hasSearched: true,
        }),
      ).toBe('"lawnmower" doesn\'t look like food');
    });
  });
});
