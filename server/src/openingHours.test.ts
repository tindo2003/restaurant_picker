import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateOpeningHours,
  getVenueLocalClock,
  inferFallbackTimeZone,
  mergeGoogleOpeningHours,
  parseHoursDaySchedule,
  parseTodayHoursStatus,
  resolveRestaurantOpenState,
  sanitizeUtcOffsetMinutes,
  type OpeningPeriod,
} from '../../shared/hours.js';
import type { DishExpansion, VerifiedRestaurant } from '../../shared/types.js';
import { DishCacheDb, type CachedPlace } from './db/cache.js';
import type { LocalMatchedRestaurant } from './services/localMenuIndex.js';
import { getMockRestaurantsForQuery } from './services/mockData.js';
import {
  discoverCandidatesFromPlaces,
  isOpenLateHours,
  type CandidatePlace,
} from './services/places.js';
import {
  hydrateLocalRestaurants,
  type HydratorFetchFn,
} from './services/placesHydrator.js';
import { verifyCandidateWave } from './services/verifier.js';

// Helper for PDT (UTC-7) timestamps in May 2026:
// 2026-05-01 is a Friday, 2026-05-02 is Saturday, 2026-05-03 is Sunday, 2026-05-04 is Monday.
function pdt(dayOfMonthMay2026: number, hour24: number, minute = 0): number {
  return Date.UTC(2026, 4, dayOfMonthMay2026, hour24 + 7, minute, 0);
}

// Helper for EDT (UTC-4) timestamps in May 2026.
function edt(dayOfMonthMay2026: number, hour24: number, minute = 0): number {
  return Date.UTC(2026, 4, dayOfMonthMay2026, hour24 + 4, minute, 0);
}

const SAN_JOSE_COORDS = { lat: 37.3382, lng: -121.8863 };
const NYC_COORDS = { lat: 40.7128, lng: -74.006 };

describe('Issue 1 — Opening hours evaluation, caching, and zero-contradiction guarantees', () => {
  const cachesToClose: DishCacheDb[] = [];

  afterEach(() => {
    while (cachesToClose.length > 0) {
      cachesToClose.pop()?.close();
    }
  });

  it('prevents UTC evening rollover bug (5:00 PM – 11:59 PM PT uses venue weekday, not UTC tomorrow)', () => {
    // Friday May 1, 2026 at 7:00 PM PDT === Saturday May 2, 2026 at 02:00 UTC!
    const friday7pmPdt = pdt(1, 19, 0);
    expect(new Date(friday7pmPdt).getUTCDay()).toBe(6); // UTC thinks it's Saturday!

    const weekdayDescriptions = [
      'Monday: 11:00 AM – 9:00 PM',
      'Tuesday: 11:00 AM – 9:00 PM',
      'Wednesday: 11:00 AM – 9:00 PM',
      'Thursday: 11:00 AM – 9:00 PM',
      'Friday: 11:00 AM – 10:00 PM',
      'Saturday: Closed',
      'Sunday: 12:00 PM – 8:00 PM',
    ];

    // With utcOffsetMinutes (-420 = PDT)
    const withOffset = evaluateOpeningHours({
      weekdayDescriptions,
      utcOffsetMinutes: -420,
      nowMs: friday7pmPdt,
    });
    expect(withOffset.todayHours).toBe('11:00 AM – 10:00 PM');
    expect(withOffset.isOpenNow).toBe(true);

    // Without utcOffsetMinutes, coordinate fallback infers America/Los_Angeles
    const withCoords = evaluateOpeningHours({
      weekdayDescriptions,
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      nowMs: friday7pmPdt,
    });
    expect(withCoords.todayHours).toBe('11:00 AM – 10:00 PM');
    expect(withCoords.isOpenNow).toBe(true);

    // Also test 11:30 PM PDT Friday (06:30 UTC Saturday) — still Friday, now closed
    const friday1130pmPdt = pdt(1, 23, 30);
    const lateFriday = evaluateOpeningHours({
      weekdayDescriptions,
      utcOffsetMinutes: -420,
      nowMs: friday1130pmPdt,
    });
    expect(lateFriday.todayHours).toBe('11:00 AM – 10:00 PM');
    expect(lateFriday.isOpenNow).toBe(false);
  });

  it('re-evaluates 6-hour places_cache hits across open/close boundaries in hydrateLocalRestaurants', async () => {
    const cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);
    cachesToClose.push(cache);

    const localRestaurant: LocalMatchedRestaurant = {
      restaurantId: 101,
      shardId: 'bay-area',
      restaurantKey: 'bay-area:101',
      placeId: 'local:bay-area:101',
      name: 'Pho Ha Noi',
      address: '969 Story Rd, San Jose, CA',
      city: 'San Jose',
      postalCode: '95122',
      phone: '(408) 555-1234',
      websiteUrl: 'https://phohanoi.example.com/menu',
      lat: 37.3316,
      lng: -121.8568,
      distanceMiles: 1.2,
      matchTier: 'confirmed_menu',
      bestScore: 0.9,
      matchedDishes: [
        {
          dishId: 1,
          name: 'Súp Cua',
          canonicalName: 'sup cua',
          nativeName: 'Súp Cua',
          price: '$12.95',
          description: 'Crab and asparagus soup',
          sourceUrl: 'https://phohanoi.example.com/menu',
          clusterKey: 'sup cua',
        },
      ],
    };

    const periods: OpeningPeriod[] = [
      // Friday 11:00 AM – 9:00 PM
      {
        open: { day: 5, hour: 11, minute: 0 },
        close: { day: 5, hour: 21, minute: 0 },
      },
    ];
    const weekdayDescriptions = [
      'Monday: 11:00 AM – 9:00 PM',
      'Tuesday: 11:00 AM – 9:00 PM',
      'Wednesday: 11:00 AM – 9:00 PM',
      'Thursday: 11:00 AM – 9:00 PM',
      'Friday: 11:00 AM – 9:00 PM',
      'Saturday: 11:00 AM – 9:00 PM',
      'Sunday: 11:00 AM – 9:00 PM',
    ];

    let fetchCalls = 0;
    const mockFetch: HydratorFetchFn = async (url, init) => {
      fetchCalls++;
      const headers = init?.headers as Record<string, string> | undefined;
      if (url.includes('places:searchText')) {
        expect(headers?.['X-Goog-FieldMask']).toBe('places.id');
        return new Response(
          JSON.stringify({
            places: [{ id: 'ChIJ-pho-ha-noi' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/places/ChIJ-pho-ha-noi')) {
        // Verify utcOffsetMinutes is requested in Place Details FieldMask
        expect(headers?.['X-Goog-FieldMask']).toContain('utcOffsetMinutes');
        return new Response(
          JSON.stringify({
            id: 'ChIJ-pho-ha-noi',
            displayName: { text: 'Pho Ha Noi' },
            formattedAddress: '969 Story Rd, San Jose, CA 95122',
            location: { latitude: 37.3316, longitude: -121.8568 },
            rating: 4.5,
            userRatingCount: 1500,
            priceLevel: 'PRICE_LEVEL_MODERATE',
            nationalPhoneNumber: '(408) 555-1234',
            utcOffsetMinutes: -420,
            currentOpeningHours: {
              openNow: false,
              weekdayDescriptions,
              periods,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    // 1. Hydrated at 10:30 AM PDT Friday -> closed, stored in 6h places_cache
    const morning = await hydrateLocalRestaurants([localRestaurant], cache, {
      apiKey: 'test-key',
      fetchImpl: mockFetch,
      nowMs: pdt(1, 10, 30),
    });
    expect(morning.placesApiCalls).toBe(1);
    expect(morning.restaurants[0].isOpenNow).toBe(false);
    expect(morning.restaurants[0].todayHours).toBe('11:00 AM – 9:00 PM');

    // 2. Same 6h cache hit at 1:00 PM PDT Friday -> 0 Places API calls, dynamically OPEN!
    const lunch = await hydrateLocalRestaurants([localRestaurant], cache, {
      apiKey: 'test-key',
      fetchImpl: mockFetch,
      nowMs: pdt(1, 13, 0),
    });
    expect(lunch.placesApiCalls).toBe(0);
    expect(lunch.cacheHits).toBe(1);
    expect(lunch.restaurants[0].isOpenNow).toBe(true);
    expect(lunch.restaurants[0].todayHours).toBe('11:00 AM – 9:00 PM');

    // 3. Same 6h cache hit at 11:30 PM PDT Friday -> 0 Places API calls, dynamically CLOSED!
    const lateNight = await hydrateLocalRestaurants([localRestaurant], cache, {
      apiKey: 'test-key',
      fetchImpl: mockFetch,
      nowMs: pdt(1, 23, 30),
    });
    expect(lateNight.placesApiCalls).toBe(0);
    expect(lateNight.cacheHits).toBe(1);
    expect(lateNight.restaurants[0].isOpenNow).toBe(false);
    expect(fetchCalls).toBe(2);

    // 4. Legacy places_cache row without openingPeriods/weekdayDescriptions/utcOffsetMinutes
    const legacyPlace: CachedPlace = {
      placeId: 'ChIJ-legacy-row',
      name: 'Legacy Spot',
      address: '100 Main St, San Jose, CA 95113',
      city: 'San Jose',
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      rating: 4.3,
      ratingCount: 300,
      priceLevel: '$$',
      isOpenNow: false, // Stale morning boolean
      todayHours: '11:00 AM – 9:00 PM',
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?cid=1',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    };
    await cache.upsertPlace(legacyPlace);
    await cache.setPlaceLink('bay-area:102', legacyPlace.placeId);

    const legacyLocal: LocalMatchedRestaurant = {
      ...localRestaurant,
      restaurantId: 102,
      restaurantKey: 'bay-area:102',
      placeId: 'local:bay-area:102',
      name: 'Legacy Spot',
    };
    const legacyHydrated = await hydrateLocalRestaurants([legacyLocal], cache, {
      skipNetwork: true,
      nowMs: pdt(1, 13, 0), // 1:00 PM PDT -> open despite stale isOpenNow: false
    });
    expect(legacyHydrated.restaurants[0].isOpenNow).toBe(true);
    expect(legacyHydrated.restaurants[0].todayHours).toBe('11:00 AM – 9:00 PM');
  });

  it('re-evaluates candidate_pools cache hits across open/close boundary in discoverCandidatesFromPlaces', async () => {
    const cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);
    cachesToClose.push(cache);

    const expansion: DishExpansion = {
      rawQuery: 'sup cua',
      queryType: 'dish',
      canonicalName: 'sup cua',
      variants: ['sup cua'],
      modifiers: [],
      inferredCuisine: 'Vietnamese',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['sup cua vietnamese', 'vietnamese restaurant'],
    };

    const poolKey =
      'sup cua vietnamese|vietnamese restaurant::37.338,-121.886::5::std';
    const staleCandidate: CandidatePlace = {
      placeId: 'ChIJ-pool-spot',
      name: 'Pool Cached Spot',
      address: '500 Story Rd, San Jose, CA 95122',
      city: 'San Jose',
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      rating: 4.4,
      ratingCount: 500,
      priceLevel: '$$',
      isOpenNow: false, // Frozen at 10:55 AM
      todayHours: '11:00 AM – 9:00 PM',
      weekdayDescriptions: [
        'Monday: 11:00 AM – 9:00 PM',
        'Tuesday: 11:00 AM – 9:00 PM',
        'Wednesday: 11:00 AM – 9:00 PM',
        'Thursday: 11:00 AM – 9:00 PM',
        'Friday: 11:00 AM – 9:00 PM',
        'Saturday: 11:00 AM – 9:00 PM',
        'Sunday: 11:00 AM – 9:00 PM',
      ],
      openingPeriods: [
        {
          open: { day: 5, hour: 11, minute: 0 },
          close: { day: 5, hour: 21, minute: 0 },
        },
      ],
      utcOffsetMinutes: -420,
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?cid=2',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: Date.now(),
      distanceMiles: 0.8,
      isDirectDishHit: true,
    };

    await cache.setCandidatePool(poolKey, [staleCandidate]);

    // 11:05 AM PDT Friday (10 min later, still in 15-min candidate_pools TTL) -> now OPEN!
    const resOpen = await discoverCandidatesFromPlaces({
      expansion,
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      radiusMiles: 5,
      cache,
      nowMs: pdt(1, 11, 5),
    });
    expect(resOpen.fromPoolCache).toBe(true);
    expect(resOpen.placesApiCalls).toBe(0);
    expect(resOpen.candidates[0].isOpenNow).toBe(true);

    // 9:05 PM PDT Friday -> dynamically CLOSED!
    const resClosed = await discoverCandidatesFromPlaces({
      expansion,
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      radiusMiles: 5,
      cache,
      nowMs: pdt(1, 21, 5),
    });
    expect(resClosed.fromPoolCache).toBe(true);
    expect(resClosed.candidates[0].isOpenNow).toBe(false);
  });

  it('evaluates split shifts accurately in both weekdayDescriptions and structured periods', () => {
    const splitDesc = [
      'Monday: 11:00 AM – 2:30 PM, 5:00 PM – 9:30 PM',
      'Tuesday: 11:00 AM – 2:30 PM, 5:00 PM – 9:30 PM',
      'Wednesday: 11:00 AM – 2:30 PM, 5:00 PM – 9:30 PM',
      'Thursday: 11:00 AM – 2:30 PM, 5:00 PM – 9:30 PM',
      'Friday: 11:00 AM – 2:30 PM, 5:00 PM – 9:30 PM',
      'Saturday: 11:00 AM – 2:30 PM, 5:00 PM – 9:30 PM',
      'Sunday: 11:00 AM – 2:30 PM, 5:00 PM – 9:30 PM',
    ];
    const splitPeriods: OpeningPeriod[] = [
      { open: { day: 5, hour: 11, minute: 0 }, close: { day: 5, hour: 14, minute: 30 } },
      { open: { day: 5, hour: 17, minute: 0 }, close: { day: 5, hour: 21, minute: 30 } },
    ];

    for (const input of [
      { weekdayDescriptions: splitDesc, utcOffsetMinutes: -420 },
      { periods: splitPeriods, weekdayDescriptions: splitDesc, utcOffsetMinutes: -420 },
    ]) {
      expect(evaluateOpeningHours({ ...input, nowMs: pdt(1, 10, 45) }).isOpenNow).toBe(false);
      expect(evaluateOpeningHours({ ...input, nowMs: pdt(1, 12, 0) }).isOpenNow).toBe(true);
      expect(evaluateOpeningHours({ ...input, nowMs: pdt(1, 15, 30) }).isOpenNow).toBe(false);
      expect(evaluateOpeningHours({ ...input, nowMs: pdt(1, 19, 0) }).isOpenNow).toBe(true);
      expect(evaluateOpeningHours({ ...input, nowMs: pdt(1, 22, 0) }).isOpenNow).toBe(false);
    }
  });

  it('evaluates overnight shifts and Saturday -> Sunday wraparound cleanly without contradictions', () => {
    const overnightDesc = [
      'Monday: 5:00 PM – 10:00 PM',
      'Tuesday: 5:00 PM – 10:00 PM',
      'Wednesday: 5:00 PM – 10:00 PM',
      'Thursday: 5:00 PM – 10:00 PM',
      'Friday: 5:00 PM – 2:00 AM',
      'Saturday: 5:00 PM – 2:00 AM',
      'Sunday: Closed',
    ];
    const overnightPeriods: OpeningPeriod[] = [
      { open: { day: 5, hour: 17, minute: 0 }, close: { day: 6, hour: 2, minute: 0 } },
      // Saturday 5:00 PM -> Sunday 2:00 AM (wraps day 6 -> day 0!)
      { open: { day: 6, hour: 17, minute: 0 }, close: { day: 0, hour: 2, minute: 0 } },
    ];

    for (const input of [
      { weekdayDescriptions: overnightDesc, utcOffsetMinutes: -420 },
      { periods: overnightPeriods, weekdayDescriptions: overnightDesc, utcOffsetMinutes: -420 },
    ]) {
      // Saturday 11:30 PM -> open
      const satLate = evaluateOpeningHours({ ...input, nowMs: pdt(2, 23, 30) });
      expect(satLate.isOpenNow).toBe(true);
      expect(satLate.todayHours).toBe('5:00 PM – 2:00 AM');

      // Sunday 1:00 AM -> still open from Saturday's overnight shift, AND todayHours is NOT "Closed"!
      const sun1am = evaluateOpeningHours({ ...input, nowMs: pdt(3, 1, 0) });
      expect(sun1am.isOpenNow).toBe(true);
      expect(sun1am.todayHours).toBe('Until 2:00 AM');
      expect(sun1am.todayHours?.toLowerCase()).not.toContain('closed');

      // Sunday 2:30 AM -> closed, todayHours is "Closed"
      const sun230am = evaluateOpeningHours({ ...input, nowMs: pdt(3, 2, 30) });
      expect(sun230am.isOpenNow).toBe(false);
      expect(sun230am.todayHours).toBe('Closed');
    }

    // Friday 5:00 PM – 2:00 AM, Saturday 5:00 PM – 10:00 PM checked at Saturday 1:00 AM
    const mixedWeekendDesc = [
      'Monday: Closed',
      'Tuesday: Closed',
      'Wednesday: Closed',
      'Thursday: Closed',
      'Friday: 5:00 PM – 2:00 AM',
      'Saturday: 5:00 PM – 10:00 PM',
      'Sunday: Closed',
    ];
    const sat1am = evaluateOpeningHours({
      weekdayDescriptions: mixedWeekendDesc,
      utcOffsetMinutes: -420,
      nowMs: pdt(2, 1, 0),
    });
    expect(sat1am.isOpenNow).toBe(true);
    expect(sat1am.todayHours).toBe('Until 2:00 AM, 5:00 PM – 10:00 PM');

    // Saturday 3:00 PM -> closed until 5:00 PM
    const sat3pm = evaluateOpeningHours({
      weekdayDescriptions: mixedWeekendDesc,
      utcOffsetMinutes: -420,
      nowMs: pdt(2, 15, 0),
    });
    expect(sat3pm.isOpenNow).toBe(false);
    expect(sat3pm.todayHours).toBe('5:00 PM – 10:00 PM');
  });

  it('handles 24-hour places via Open 24 hours and single-open periods without close', () => {
    const periods247: OpeningPeriod[] = [{ open: { day: 0, hour: 0, minute: 0 } }];
    const desc247 = [
      'Monday: Open 24 hours',
      'Tuesday: Open 24 hours',
      'Wednesday: Open 24 hours',
      'Thursday: Open 24 hours',
      'Friday: Open 24 hours',
      'Saturday: Open 24 hours',
      'Sunday: Open 24 hours',
    ];

    const fromPeriodsOnly = evaluateOpeningHours({
      periods: periods247,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 3, 15),
    });
    expect(fromPeriodsOnly.isOpenNow).toBe(true);
    expect(fromPeriodsOnly.todayHours).toBe('Open 24 hours');

    const fromDescOnly = evaluateOpeningHours({
      weekdayDescriptions: desc247,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 3, 15),
    });
    expect(fromDescOnly.isOpenNow).toBe(true);
    expect(fromDescOnly.todayHours).toBe('Open 24 hours');
  });

  it('handles omitted start AM/PM, missing minutes, noon/midnight, and Unicode thin/narrow spaces', () => {
    // "5:00 – 9:30 PM" -> 5:00 PM – 9:30 PM
    expect(parseTodayHoursStatus('5:00 – 9:30 PM', pdt(1, 16, 30), { utcOffsetMinutes: -420 })).toBe(false);
    expect(parseTodayHoursStatus('5:00 – 9:30 PM', pdt(1, 19, 0), { utcOffsetMinutes: -420 })).toBe(true);
    expect(parseTodayHoursStatus('5:00 – 9:30 PM', pdt(1, 22, 0), { utcOffsetMinutes: -420 })).toBe(false);

    // "11:00 – 2:30 PM" -> 11:00 AM – 2:30 PM (12h wraparound)
    expect(parseTodayHoursStatus('11:00 – 2:30 PM', pdt(1, 10, 30), { utcOffsetMinutes: -420 })).toBe(false);
    expect(parseTodayHoursStatus('11:00 – 2:30 PM', pdt(1, 12, 30), { utcOffsetMinutes: -420 })).toBe(true);
    expect(parseTodayHoursStatus('11:00 – 2:30 PM', pdt(1, 15, 0), { utcOffsetMinutes: -420 })).toBe(false);

    // "11:00 – 2:00 AM" -> 11:00 PM – 2:00 AM (overnight)
    expect(parseTodayHoursStatus('11:00 – 2:00 AM', pdt(1, 22, 30), { utcOffsetMinutes: -420 })).toBe(false);
    expect(parseTodayHoursStatus('11:00 – 2:00 AM', pdt(1, 23, 30), { utcOffsetMinutes: -420 })).toBe(true);
    expect(parseTodayHoursStatus('11:00 – 2:00 AM', pdt(2, 1, 0), { utcOffsetMinutes: -420 })).toBe(true);
    expect(parseTodayHoursStatus('11:00 – 2:00 AM', pdt(2, 2, 30), { utcOffsetMinutes: -420 })).toBe(false);

    // Missing minutes ("9 AM – 5 PM")
    expect(parseTodayHoursStatus('9 AM – 5 PM', pdt(1, 12, 0), { utcOffsetMinutes: -420 })).toBe(true);
    expect(parseTodayHoursStatus('9 AM – 5 PM', pdt(1, 18, 0), { utcOffsetMinutes: -420 })).toBe(false);

    // Noon / midnight ("12:00 PM – 12:00 AM")
    expect(parseTodayHoursStatus('12:00 PM – 12:00 AM', pdt(1, 11, 59), { utcOffsetMinutes: -420 })).toBe(false);
    expect(parseTodayHoursStatus('12:00 PM – 12:00 AM', pdt(1, 12, 0), { utcOffsetMinutes: -420 })).toBe(true);
    expect(parseTodayHoursStatus('12:00 PM – 12:00 AM', pdt(1, 23, 59), { utcOffsetMinutes: -420 })).toBe(true);
    expect(parseTodayHoursStatus('12:00 PM – 12:00 AM', pdt(2, 0, 0), { utcOffsetMinutes: -420 })).toBe(false);

    // Unicode narrow no-break (\u202f) and thin (\u2009) spaces
    const googleNarrow = 'Friday: 11:00\u202fAM\u2009–\u20099:30\u202fPM';
    const evalNarrow = evaluateOpeningHours({
      weekdayDescriptions: [
        'Monday: Closed',
        'Tuesday: Closed',
        'Wednesday: Closed',
        'Thursday: Closed',
        googleNarrow,
        'Saturday: Closed',
        'Sunday: Closed',
      ],
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 13, 0),
    });
    expect(evalNarrow.isOpenNow).toBe(true);
    expect(evalNarrow.todayHours).toBe('11:00 AM – 9:30 PM');
  });

  it('distinguishes NYC (America/New_York) vs Bay Area (America/Los_Angeles) timezones', () => {
    expect(inferFallbackTimeZone(SAN_JOSE_COORDS.lat, SAN_JOSE_COORDS.lng)).toBe('America/Los_Angeles');
    expect(inferFallbackTimeZone(NYC_COORDS.lat, NYC_COORDS.lng)).toBe('America/New_York');
    expect(inferFallbackTimeZone(39.7392, -104.9903)).toBe('America/Denver');
    expect(inferFallbackTimeZone(41.8781, -87.6298)).toBe('America/Chicago');
    expect(inferFallbackTimeZone(21.3069, -157.8583)).toBe('Pacific/Honolulu');
    expect(inferFallbackTimeZone(61.2181, -149.9003)).toBe('America/Anchorage');
    expect(inferFallbackTimeZone(null, null)).toBe('America/Los_Angeles');

    // Same instant: Friday May 1, 2026 at 10:00 PM EDT === 7:00 PM PDT
    const instant = edt(1, 22, 0);
    const nyClock = getVenueLocalClock({ nowMs: instant, lat: NYC_COORDS.lat, lng: NYC_COORDS.lng });
    const sfClock = getVenueLocalClock({ nowMs: instant, lat: SAN_JOSE_COORDS.lat, lng: SAN_JOSE_COORDS.lng });
    expect(nyClock.hour).toBe(22);
    expect(sfClock.hour).toBe(19);

    const hours9pm = '11:00 AM – 9:00 PM';
    // At 10 PM EDT / 7 PM PDT: NYC spot is CLOSED, Bay Area spot is OPEN!
    expect(
      evaluateOpeningHours({
        fallbackTodayHours: hours9pm,
        lat: NYC_COORDS.lat,
        lng: NYC_COORDS.lng,
        nowMs: instant,
      }).isOpenNow,
    ).toBe(false);
    expect(
      evaluateOpeningHours({
        fallbackTodayHours: hours9pm,
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
        nowMs: instant,
      }).isOpenNow,
    ).toBe(true);

    // Explicit utcOffsetMinutes (-240 EDT vs -420 PDT) matches coordinate inference
    expect(
      evaluateOpeningHours({
        fallbackTodayHours: hours9pm,
        utcOffsetMinutes: -240,
        nowMs: instant,
      }).isOpenNow,
    ).toBe(false);
    expect(
      evaluateOpeningHours({
        fallbackTodayHours: hours9pm,
        utcOffsetMinutes: -420,
        nowMs: instant,
      }).isOpenNow,
    ).toBe(true);
  });

  it('performs field-level merge of partial currentOpeningHours + regularOpeningHours', () => {
    const regularPeriods: OpeningPeriod[] = [
      { open: { day: 5, hour: 11, minute: 0 }, close: { day: 5, hour: 21, minute: 0 } },
    ];
    const regularDescriptions = [
      'Monday: 11:00 AM – 9:00 PM',
      'Tuesday: 11:00 AM – 9:00 PM',
      'Wednesday: 11:00 AM – 9:00 PM',
      'Thursday: 11:00 AM – 9:00 PM',
      'Friday: 11:00 AM – 9:00 PM',
      'Saturday: 11:00 AM – 9:00 PM',
      'Sunday: 11:00 AM – 9:00 PM',
    ];

    // currentOpeningHours only provides openNow (missing periods & weekdayDescriptions)
    const merged = mergeGoogleOpeningHours(
      { openNow: true },
      { openNow: false, periods: regularPeriods, weekdayDescriptions: regularDescriptions },
    );
    expect(merged.openNow).toBe(true);
    expect(merged.periods).toEqual(regularPeriods);
    expect(merged.weekdayDescriptions).toEqual(regularDescriptions);

    // Holiday override: currentOpeningHours has weekdayDescriptions showing Friday: Closed,
    // regularOpeningHours has regular Friday periods -> zero-contradiction guard forces Closed!
    const holidayMerged = mergeGoogleOpeningHours(
      {
        weekdayDescriptions: [
          'Monday: 11:00 AM – 9:00 PM',
          'Tuesday: 11:00 AM – 9:00 PM',
          'Wednesday: 11:00 AM – 9:00 PM',
          'Thursday: 11:00 AM – 9:00 PM',
          'Friday: Closed',
          'Saturday: 11:00 AM – 9:00 PM',
          'Sunday: 11:00 AM – 9:00 PM',
        ],
      },
      { periods: regularPeriods },
    );
    const holidayEval = evaluateOpeningHours({
      periods: holidayMerged.periods,
      weekdayDescriptions: holidayMerged.weekdayDescriptions,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 13, 0),
    });
    expect(holidayEval.todayHours).toBe('Closed');
    expect(holidayEval.isOpenNow).toBe(false);
  });

  it('hardens isOpenLateHours for omitted start AM/PM, missing minutes, Unicode spaces, and overnight tails', () => {
    expect(isOpenLateHours('5:00 – 11:30 PM')).toBe(true);
    expect(isOpenLateHours('5:00\u202f–\u200911:30\u202fPM')).toBe(true);
    expect(isOpenLateHours('11 AM – 1 AM')).toBe(true);
    expect(isOpenLateHours('5:00\u202fPM\u2009–\u20092:00\u202fAM')).toBe(true);
    expect(isOpenLateHours('Until 2:00 AM')).toBe(true);
    expect(isOpenLateHours('Open 24 hours')).toBe(true);
    expect(isOpenLateHours('11:00 AM – 2:30 PM, 5:00 – 10:30 PM')).toBe(true);
    expect(isOpenLateHours('5:00 – 9:30 PM')).toBe(false);
    expect(isOpenLateHours('Closed')).toBe(false);
    expect(isOpenLateHours(null)).toBe(false);
  });

  it('guarantees zero contradiction across all mockData.ts entries at every time of day', () => {
    const broadExpansion: DishExpansion = {
      rawQuery: 'restaurant',
      queryType: 'cuisine',
      canonicalName: 'restaurant',
      variants: ['restaurant'],
      modifiers: [],
      inferredCuisine: 'restaurant',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['restaurant'],
    };

    // Test at 8:00 AM, 12:30 PM, 3:00 PM (dinner-only spots closed), 6:30 PM, 11:30 PM PDT
    const testTimes = [
      pdt(1, 8, 0),
      pdt(1, 12, 30),
      pdt(1, 15, 0),
      pdt(1, 18, 30),
      pdt(1, 23, 30),
    ];

    for (const nowMs of testTimes) {
      const mocks = getMockRestaurantsForQuery({
        expansion: broadExpansion,
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
        radiusMiles: 100, // include all mock Bay Area spots
        nowMs,
      });
      expect(mocks.length).toBeGreaterThan(10);

      for (const spot of mocks) {
        const expected = parseTodayHoursStatus(spot.todayHours, nowMs, {
          lat: spot.lat,
          lng: spot.lng,
        });
        expect(spot.isOpenNow).toBe(expected);
      }
    }

    // Specifically check previously contradictory entries:
    // Phở Kim Long ('9:00 AM – 8:00 PM') is OPEN at 12:30 PM PDT and CLOSED at 9:00 PM PDT
    const middayMocks = getMockRestaurantsForQuery({
      expansion: broadExpansion,
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      radiusMiles: 100,
      nowMs: pdt(1, 12, 30),
    });
    const phoKimLong = middayMocks.find((r) => r.placeId === 'mock-sj-pho-kim-long');
    const ppqDinnerOnly = middayMocks.find((r) => r.placeId === 'mock-sf-ppq-dungeness');
    expect(phoKimLong?.isOpenNow).toBe(true);
    expect(ppqDinnerOnly?.isOpenNow).toBe(false); // 4:30 PM – 9:30 PM is closed at 12:30 PM!
  });

  it('resolves frontend open state cleanly, eliminating "Closed Closed" and stale cached flags', () => {
    // 1. "Closed" -> "Closed today" with null hoursText (eliminates "Closed Closed")
    const closedSpot = resolveRestaurantOpenState(
      {
        isOpenNow: false,
        todayHours: 'Closed',
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
      },
      pdt(1, 13, 0),
    );
    expect(closedSpot).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed today',
      hoursText: null,
    });

    // Even if backend sent contradictory isOpenNow: true with todayHours: "Closed"
    const contradictoryClosed = resolveRestaurantOpenState(
      {
        isOpenNow: true,
        todayHours: 'Closed',
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
      },
      pdt(1, 13, 0),
    );
    expect(contradictoryClosed).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed today',
      hoursText: null,
    });

    // 2. "Open 24 hours" -> always Open now
    const open24h = resolveRestaurantOpenState(
      {
        isOpenNow: false,
        todayHours: 'Open 24 hours',
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
      },
      pdt(1, 3, 0),
    );
    expect(open24h).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: 'Open 24 hours',
    });

    // 3. Stale cached isOpenNow overridden live on open/close transitions
    const stalePayload = {
      isOpenNow: false,
      todayHours: '11:00 AM – 9:00 PM',
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
    };
    expect(resolveRestaurantOpenState(stalePayload, pdt(1, 13, 0))).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: '11:00 AM – 9:00 PM',
    });
    expect(resolveRestaurantOpenState({ ...stalePayload, isOpenNow: true }, pdt(1, 22, 30))).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed',
      hoursText: '11:00 AM – 9:00 PM',
    });

    // 4. Long-open tab crossing overnight tail ("Until 2:00 AM") strips expired Until prefix once closed
    const overnightTailPayload = {
      isOpenNow: true,
      todayHours: 'Until 2:00 AM',
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
    };
    expect(resolveRestaurantOpenState(overnightTailPayload, pdt(3, 1, 0))).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: 'Until 2:00 AM',
    });
    expect(resolveRestaurantOpenState(overnightTailPayload, pdt(3, 2, 5))).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed',
      hoursText: null,
    });

    // Combined "Until 2:00 AM, 5:00 PM – 10:00 PM" strips only the expired Until segment after 2:00 AM
    const combinedTailPayload = {
      isOpenNow: true,
      todayHours: 'Until 2:00 AM, 5:00 PM – 10:00 PM',
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
    };
    expect(resolveRestaurantOpenState(combinedTailPayload, pdt(2, 1, 30))).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: 'Until 2:00 AM, 5:00 PM – 10:00 PM',
    });
    expect(resolveRestaurantOpenState(combinedTailPayload, pdt(2, 2, 5))).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed',
      hoursText: '5:00 PM – 10:00 PM',
    });

    // 5. Unknown hours (both null) -> isOpenNow: null (excluded by strict openNow filter)
    const unknownSpot = resolveRestaurantOpenState(
      {
        isOpenNow: null,
        todayHours: null,
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
      },
      pdt(1, 13, 0),
    );
    expect(unknownSpot).toEqual({
      isOpenNow: null,
      statusLabel: null,
      hoursText: null,
    });
    expect(unknownSpot.isOpenNow === true).toBe(false);
  });

  it('never flips closed asymmetric-overnight venues to Open now on the client (structured & legacy payloads)', async () => {
    const cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);
    cachesToClose.push(cache);

    // Mon–Thu 5:00 PM – 10:00 PM, Fri–Sat 5:00 PM – 2:00 AM
    // At Friday May 1, 2026 1:00 AM PDT, Thursday closed 3 hours ago!
    const friday1amPdt = pdt(1, 1, 0);
    const friday6pmPdt = pdt(1, 18, 0);

    const asymDescriptions = [
      'Monday: 5:00 PM – 10:00 PM',
      'Tuesday: 5:00 PM – 10:00 PM',
      'Wednesday: 5:00 PM – 10:00 PM',
      'Thursday: 5:00 PM – 10:00 PM',
      'Friday: 5:00 PM – 2:00 AM',
      'Saturday: 5:00 PM – 2:00 AM',
      'Sunday: Closed',
    ];
    const asymPeriods: OpeningPeriod[] = [
      { open: { day: 4, hour: 17, minute: 0 }, close: { day: 4, hour: 22, minute: 0 } },
      { open: { day: 5, hour: 17, minute: 0 }, close: { day: 6, hour: 2, minute: 0 } },
      { open: { day: 6, hour: 17, minute: 0 }, close: { day: 0, hour: 2, minute: 0 } },
    ];

    // 1. Backend evaluateOpeningHours -> false at Fri 1:00 AM
    const backendEval = evaluateOpeningHours({
      periods: asymPeriods,
      weekdayDescriptions: asymDescriptions,
      utcOffsetMinutes: -420,
      nowMs: friday1amPdt,
    });
    expect(backendEval.isOpenNow).toBe(false);
    expect(backendEval.todayHours).toBe('5:00 PM – 2:00 AM');

    // 2. Full structured fields propagated through placesHydrator -> resolveRestaurantOpenState()
    const cachedAsym: CachedPlace = {
      placeId: 'ChIJ-asym-izakaya',
      name: 'Late Night Izakaya',
      address: '200 Jackson St, San Jose, CA 95112',
      city: 'San Jose',
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      rating: 4.6,
      ratingCount: 420,
      priceLevel: '$$',
      isOpenNow: false,
      todayHours: '5:00 PM – 2:00 AM',
      weekdayDescriptions: asymDescriptions,
      openingPeriods: asymPeriods,
      utcOffsetMinutes: -420,
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?cid=99',
      cuisineLabel: 'Izakaya',
      reviews: [],
      updatedAt: Date.now(),
    };
    await cache.upsertPlace(cachedAsym);
    await cache.setPlaceLink('bay-area:501', cachedAsym.placeId);

    const localAsym: LocalMatchedRestaurant = {
      restaurantId: 501,
      shardId: 'bay-area',
      restaurantKey: 'bay-area:501',
      placeId: 'local:bay-area:501',
      name: 'Late Night Izakaya',
      address: '200 Jackson St, San Jose, CA',
      city: 'San Jose',
      postalCode: '95112',
      phone: null,
      websiteUrl: null,
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
      distanceMiles: 0.7,
      matchTier: 'confirmed_menu',
      bestScore: 0.9,
      matchedDishes: [
        {
          dishId: 10,
          name: 'Yakitori',
          canonicalName: 'yakitori',
          nativeName: null,
          price: '$14.00',
          description: 'Charcoal grilled skewers',
          sourceUrl: null,
          clusterKey: 'yakitori',
        },
      ],
    };

    const hydrated = await hydrateLocalRestaurants([localAsym], cache, {
      skipNetwork: true,
      nowMs: friday1amPdt,
    });
    const verifiedFromHydrator = hydrated.restaurants[0];
    expect(verifiedFromHydrator.isOpenNow).toBe(false);
    expect(verifiedFromHydrator.utcOffsetMinutes).toBe(-420);
    expect(verifiedFromHydrator.weekdayDescriptions).toEqual(asymDescriptions);
    expect(verifiedFromHydrator.openingPeriods).toEqual(asymPeriods);
    expect(resolveRestaurantOpenState(verifiedFromHydrator, friday1amPdt)).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed',
      hoursText: '5:00 PM – 2:00 AM',
    });
    // Opens on time at Friday 6:00 PM in the same long-lived browser tab
    expect(resolveRestaurantOpenState(verifiedFromHydrator, friday6pmPdt)).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: '5:00 PM – 2:00 AM',
    });

    // 3. Legacy/minimal payload lacking openingPeriods & weekdayDescriptions:
    // explicit fallbackOpenNow: false MUST NOT flip to Open now at Friday 1:00 AM!
    const legacyPayload = {
      isOpenNow: false,
      todayHours: '5:00 PM – 2:00 AM',
      lat: SAN_JOSE_COORDS.lat,
      lng: SAN_JOSE_COORDS.lng,
    };
    expect(resolveRestaurantOpenState(legacyPayload, friday1amPdt)).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed',
      hoursText: '5:00 PM – 2:00 AM',
    });
    // Still opens normally once Friday's 5:00 PM shift begins
    expect(resolveRestaurantOpenState(legacyPayload, friday6pmPdt)).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: '5:00 PM – 2:00 AM',
    });

    // When backend explicitly returned isOpenNow: true at 1:00 AM (yesterday WAS open late),
    // legacy payload stays open until 2:00 AM and closes at 2:05 AM
    const openTailLegacy = { ...legacyPayload, isOpenNow: true };
    expect(resolveRestaurantOpenState(openTailLegacy, friday1amPdt).isOpenNow).toBe(true);
    expect(resolveRestaurantOpenState(openTailLegacy, pdt(1, 2, 5)).isOpenNow).toBe(false);
  });

  it('propagates utcOffsetMinutes onto VerifiedRestaurant for Phoenix AZ, Tokyo, and London through hydrator & verifier', async () => {
    const cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);
    cachesToClose.push(cache);

    // 1. Phoenix AZ (no DST: UTC-7 MST even in July!)
    // July 14, 2026 at 9:30 PM MST === July 15, 2026 at 04:30 UTC (Denver is 10:30 PM MDT!)
    const julyPhoenix930pm = Date.UTC(2026, 6, 15, 4, 30, 0);
    expect(inferFallbackTimeZone(33.4484, -112.074)).toBe('America/Phoenix');
    // Even legacy rows without utcOffsetMinutes resolve Phoenix accurately in summer
    expect(
      resolveRestaurantOpenState(
        {
          isOpenNow: true,
          todayHours: '11:00 AM – 10:00 PM',
          lat: 33.4484,
          lng: -112.074,
        },
        julyPhoenix930pm,
      ).isOpenNow,
    ).toBe(true);

    const phoenixCached: CachedPlace = {
      placeId: 'ChIJ-phoenix-tacos',
      name: 'Phoenix Tacos',
      address: '100 Central Ave, Phoenix, AZ 85004',
      city: 'Phoenix',
      lat: 33.4484,
      lng: -112.074,
      rating: 4.7,
      ratingCount: 800,
      priceLevel: '$',
      isOpenNow: true,
      todayHours: '11:00 AM – 10:00 PM',
      utcOffsetMinutes: -420,
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?cid=101',
      cuisineLabel: 'Mexican Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    };
    await cache.upsertPlace(phoenixCached);
    await cache.setPlaceLink('bay-area:601', phoenixCached.placeId);

    // 2. Tokyo (UTC+9 = +540): May 1, 2026 12:00 PM JST === 03:00 UTC (8:00 PM Thu PDT)
    const tokyoNoon = Date.UTC(2026, 4, 1, 3, 0, 0);
    const tokyoCached: CachedPlace = {
      placeId: 'ChIJ-tokyo-ramen',
      name: 'Shibuya Ramen',
      address: '1-1 Shibuya, Tokyo',
      city: 'Tokyo',
      lat: 35.6762,
      lng: 139.6503,
      rating: 4.8,
      ratingCount: 1200,
      priceLevel: '$',
      isOpenNow: true,
      todayHours: '11:00 AM – 2:00 PM',
      utcOffsetMinutes: 540,
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?cid=102',
      cuisineLabel: 'Ramen Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    };
    await cache.upsertPlace(tokyoCached);
    await cache.setPlaceLink('bay-area:602', tokyoCached.placeId);

    const makeLocal = (id: number, place: CachedPlace): LocalMatchedRestaurant => ({
      restaurantId: id,
      shardId: 'bay-area',
      restaurantKey: `bay-area:${id}`,
      placeId: `local:bay-area:${id}`,
      name: place.name,
      address: place.address,
      city: place.city,
      postalCode: null,
      phone: null,
      websiteUrl: null,
      lat: place.lat,
      lng: place.lng,
      distanceMiles: 1.0,
      matchTier: 'confirmed_menu',
      bestScore: 0.9,
      matchedDishes: [
        {
          dishId: id,
          name: 'House Special',
          canonicalName: 'house special',
          nativeName: null,
          price: '$12.00',
          description: null,
          sourceUrl: null,
          clusterKey: 'house special',
        },
      ],
    });

    const hydratedPhoenix = await hydrateLocalRestaurants(
      [makeLocal(601, phoenixCached)],
      cache,
      { skipNetwork: true, nowMs: julyPhoenix930pm },
    );
    expect(hydratedPhoenix.restaurants[0].utcOffsetMinutes).toBe(-420);
    expect(hydratedPhoenix.restaurants[0].isOpenNow).toBe(true);
    expect(
      resolveRestaurantOpenState(hydratedPhoenix.restaurants[0], julyPhoenix930pm),
    ).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: '11:00 AM – 10:00 PM',
    });

    const hydratedTokyo = await hydrateLocalRestaurants(
      [makeLocal(602, tokyoCached)],
      cache,
      { skipNetwork: true, nowMs: tokyoNoon },
    );
    expect(hydratedTokyo.restaurants[0].utcOffsetMinutes).toBe(540);
    expect(hydratedTokyo.restaurants[0].isOpenNow).toBe(true);
    expect(
      resolveRestaurantOpenState(hydratedTokyo.restaurants[0], tokyoNoon),
    ).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: '11:00 AM – 2:00 PM',
    });

    // 3. London (UTC+0 = 0) through verifier.ts verifyCandidateWave -> VerifiedRestaurant
    // May 1, 2026 12:00 PM UTC (5:00 AM PDT)
    const londonNoon = Date.UTC(2026, 4, 1, 12, 0, 0);
    const londonCandidate: CandidatePlace = {
      placeId: 'ChIJ-london-pub',
      name: 'Soho Noodle Bar',
      address: '10 Dean St, London',
      city: 'London',
      lat: 51.5074,
      lng: -0.1278,
      rating: 4.5,
      ratingCount: 650,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '11:00 AM – 10:00 PM',
      weekdayDescriptions: [
        'Monday: 11:00 AM – 10:00 PM',
        'Tuesday: 11:00 AM – 10:00 PM',
        'Wednesday: 11:00 AM – 10:00 PM',
        'Thursday: 11:00 AM – 10:00 PM',
        'Friday: 11:00 AM – 10:00 PM',
        'Saturday: 11:00 AM – 10:00 PM',
        'Sunday: 11:00 AM – 10:00 PM',
      ],
      openingPeriods: [
        { open: { day: 5, hour: 11, minute: 0 }, close: { day: 5, hour: 22, minute: 0 } },
      ],
      utcOffsetMinutes: 0,
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?cid=103',
      cuisineLabel: 'Noodle Bar',
      reviews: [],
      updatedAt: Date.now(),
      distanceMiles: 0.4,
      isDirectDishHit: true,
    };

    const emitted: VerifiedRestaurant[] = [];
    const cuisineExpansion: DishExpansion = {
      rawQuery: 'noodle',
      queryType: 'cuisine',
      canonicalName: 'Noodle',
      variants: ['noodle'],
      modifiers: [],
      inferredCuisine: 'Noodle',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['noodle'],
    };

    const { results: verified } = await verifyCandidateWave({
      candidates: [londonCandidate],
      expansion: cuisineExpansion,
      cache,
      refresh: false,
      counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
      onResult: (r) => emitted.push(r),
      onProgress: () => {},
    });

    expect(verified).toHaveLength(1);
    expect(emitted).toHaveLength(1);
    expect(verified[0].utcOffsetMinutes).toBe(0);
    expect(verified[0].openingPeriods).toEqual(londonCandidate.openingPeriods);
    expect(verified[0].weekdayDescriptions).toEqual(londonCandidate.weekdayDescriptions);
    expect(resolveRestaurantOpenState(verified[0], londonNoon)).toEqual({
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: '11:00 AM – 10:00 PM',
    });
  });

  it('prevents holiday schedule contradictions in mergeGoogleOpeningHours (Case A & Case B) and Priority 1', () => {
    const regularPeriods: OpeningPeriod[] = [
      { open: { day: 5, hour: 11, minute: 0 }, close: { day: 5, hour: 21, minute: 0 } },
    ];
    const regularDescriptions = [
      'Monday: 11:00 AM – 9:00 PM',
      'Tuesday: 11:00 AM – 9:00 PM',
      'Wednesday: 11:00 AM – 9:00 PM',
      'Thursday: 11:00 AM – 9:00 PM',
      'Friday: 11:00 AM – 9:00 PM',
      'Saturday: 11:00 AM – 9:00 PM',
      'Sunday: 11:00 AM – 9:00 PM',
    ];

    // Case A1: Shortened holiday weekdayDescriptions without periods + regular periods
    const shortenedHolidayDescriptions = [
      ...regularDescriptions.slice(0, 4),
      'Friday: 11:00 AM – 3:00 PM (Holiday)',
      ...regularDescriptions.slice(5),
    ];
    const mergedCaseA1 = mergeGoogleOpeningHours(
      { openNow: false, periods: [], weekdayDescriptions: shortenedHolidayDescriptions },
      { openNow: true, periods: regularPeriods, weekdayDescriptions: regularDescriptions },
    );
    expect(mergedCaseA1.periods).toBeUndefined();
    expect(mergedCaseA1.weekdayDescriptions).toEqual(shortenedHolidayDescriptions);

    const evalCaseA1 = evaluateOpeningHours({
      periods: mergedCaseA1.periods,
      weekdayDescriptions: mergedCaseA1.weekdayDescriptions,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 17, 0), // Friday 5:00 PM PDT -> after 3:00 PM holiday close
    });
    expect(evalCaseA1.isOpenNow).toBe(false);
    expect(evalCaseA1.todayHours).toBe('11:00 AM – 3:00 PM (Holiday)');

    // Case A2: Extended holiday weekdayDescriptions without periods + regular periods
    const extendedHolidayDescriptions = [
      ...regularDescriptions.slice(0, 4),
      'Friday: 11:00 AM – 11:00 PM',
      ...regularDescriptions.slice(5),
    ];
    const mergedCaseA2 = mergeGoogleOpeningHours(
      { openNow: true, weekdayDescriptions: extendedHolidayDescriptions },
      { openNow: false, periods: regularPeriods, weekdayDescriptions: regularDescriptions },
    );
    expect(mergedCaseA2.periods).toBeUndefined();
    const evalCaseA2 = evaluateOpeningHours({
      periods: mergedCaseA2.periods,
      weekdayDescriptions: mergedCaseA2.weekdayDescriptions,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 22, 0), // Friday 10:00 PM PDT -> open until 11:00 PM holiday hours
    });
    expect(evalCaseA2.isOpenNow).toBe(true);
    expect(evalCaseA2.todayHours).toBe('11:00 AM – 11:00 PM');

    // Case B: Holiday periods without weekdayDescriptions + regular weekdayDescriptions
    const holidayShortPeriods: OpeningPeriod[] = [
      { open: { day: 5, hour: 11, minute: 0 }, close: { day: 5, hour: 15, minute: 0 } },
    ];
    const mergedCaseB = mergeGoogleOpeningHours(
      { openNow: false, periods: holidayShortPeriods },
      { openNow: true, periods: regularPeriods, weekdayDescriptions: regularDescriptions },
    );
    expect(mergedCaseB.periods).toEqual(holidayShortPeriods);
    expect(mergedCaseB.weekdayDescriptions).toBeUndefined();

    const evalCaseB = evaluateOpeningHours({
      periods: mergedCaseB.periods,
      weekdayDescriptions: mergedCaseB.weekdayDescriptions,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 17, 0), // Friday 5:00 PM PDT -> closed per holiday periods, synthesized hours match!
    });
    expect(evalCaseB.isOpenNow).toBe(false);
    expect(evalCaseB.todayHours).toBe('11:00 AM – 3:00 PM');

    // Defense-in-depth Priority 1: even if mismatched periods & descriptions are passed directly,
    // evaluateOpeningHours never emits contradictory isOpenNow vs todayHours!
    const directMismatch = evaluateOpeningHours({
      periods: regularPeriods,
      weekdayDescriptions: shortenedHolidayDescriptions,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 17, 0),
    });
    expect(directMismatch.isOpenNow).toBe(false);
    expect(directMismatch.todayHours).toBe('11:00 AM – 3:00 PM (Holiday)');

    // Stale fallbackTodayHours: "Closed" from yesterday never overrides today's structured periods
    const staleFallbackWithPeriods = evaluateOpeningHours({
      periods: regularPeriods,
      fallbackTodayHours: 'Closed',
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 13, 0),
    });
    expect(staleFallbackWithPeriods.isOpenNow).toBe(true);
    expect(staleFallbackWithPeriods.todayHours).toBe('11:00 AM – 9:00 PM');
  });

  it('rejects out-of-bounds utcOffsetMinutes and falls back cleanly without NaN or weekday shift', () => {
    // Valid Earth bounds [-720, 840]
    expect(sanitizeUtcOffsetMinutes(-720)).toBe(-720);
    expect(sanitizeUtcOffsetMinutes(-420)).toBe(-420);
    expect(sanitizeUtcOffsetMinutes(0)).toBe(0);
    expect(sanitizeUtcOffsetMinutes(330)).toBe(330);
    expect(sanitizeUtcOffsetMinutes(840)).toBe(840);

    const invalidOffsets = [
      1e15,
      -1e15,
      99999,
      -99999,
      1440,
      -1440,
      -721,
      841,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    const friday1pmPdt = pdt(1, 13, 0);

    for (const badOffset of invalidOffsets) {
      expect(sanitizeUtcOffsetMinutes(badOffset)).toBeNull();

      const clock = getVenueLocalClock({
        nowMs: friday1pmPdt,
        utcOffsetMinutes: badOffset,
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
      });
      expect(Number.isInteger(clock.dayOfWeek)).toBe(true);
      expect(clock.dayOfWeek).toBe(5); // Friday
      expect(clock.hour).toBe(13);
      expect(clock.minute).toBe(0);

      const evaluated = evaluateOpeningHours({
        fallbackTodayHours: '11:00 AM – 9:00 PM',
        utcOffsetMinutes: badOffset,
        lat: SAN_JOSE_COORDS.lat,
        lng: SAN_JOSE_COORDS.lng,
        nowMs: friday1pmPdt,
      });
      expect(evaluated.isOpenNow).toBe(true);
      expect(evaluated.todayHours).toBe('11:00 AM – 9:00 PM');
    }
  });

  it('synthesizes Open 24 hours for the middle day of a multi-day continuous OpeningPeriod', () => {
    const multiDayPeriods: OpeningPeriod[] = [
      // Friday 5:00 PM -> Sunday 2:00 AM (continuously open all day Saturday)
      { open: { day: 5, hour: 17, minute: 0 }, close: { day: 0, hour: 2, minute: 0 } },
    ];

    // Saturday noon -> open 24 hours (NOT falsely overridden to Closed!)
    const satNoon = evaluateOpeningHours({
      periods: multiDayPeriods,
      utcOffsetMinutes: -420,
      nowMs: pdt(2, 12, 0),
    });
    expect(satNoon).toEqual({
      isOpenNow: true,
      todayHours: 'Open 24 hours',
      isOvernightTail: false,
    });

    // Sunday 1:00 AM -> overnight tail Until 2:00 AM
    const sun1am = evaluateOpeningHours({
      periods: multiDayPeriods,
      utcOffsetMinutes: -420,
      nowMs: pdt(3, 1, 0),
    });
    expect(sun1am).toEqual({
      isOpenNow: true,
      todayHours: 'Until 2:00 AM',
      isOvernightTail: true,
    });

    // Sunday 3:00 AM -> Closed
    const sun3am = evaluateOpeningHours({
      periods: multiDayPeriods,
      utcOffsetMinutes: -420,
      nowMs: pdt(3, 3, 0),
    });
    expect(sun3am).toEqual({
      isOpenNow: false,
      todayHours: 'Closed',
      isOvernightTail: false,
    });
  });

  it('handles polish edge cases: post-midnight isOpenLateHours, non-day0 no-close, invalid 24:30, Closed: Thanksgiving, and Unicode minus', () => {
    // 1. Post-midnight shift starting after 12:00 AM
    expect(isOpenLateHours('12:30 AM – 2:00 AM')).toBe(true);
    expect(isOpenLateHours('1:00 AM – 3:00 AM')).toBe(true);
    expect(isOpenLateHours('4:30 AM – 2:00 PM')).toBe(false);

    // 2. Single no-close period only short-circuits to 24/7 for day=0, hour=0, minute=0
    const nonDay0NoClose: OpeningPeriod[] = [{ open: { day: 5, hour: 17, minute: 0 } }];
    const monNoon = evaluateOpeningHours({
      periods: nonDay0NoClose,
      utcOffsetMinutes: -420,
      nowMs: pdt(4, 12, 0), // Monday May 4, 2026 noon
    });
    expect(monNoon.isOpenNow).toBe(false);
    expect(monNoon.todayHours).toBe('Closed');

    const fri6pm = evaluateOpeningHours({
      periods: nonDay0NoClose,
      utcOffsetMinutes: -420,
      nowMs: pdt(1, 18, 0), // Friday May 1, 2026 6:00 PM
    });
    expect(fri6pm.isOpenNow).toBe(true);

    // 3. Invalid 24-hour range 24:01–24:59 rejected; 24:00 still accepted
    expect(parseHoursDaySchedule('11:00 – 24:30')).toEqual({
      kind: 'unparseable',
      intervals: [],
    });
    expect(parseHoursDaySchedule('11:00 – 24:01')).toEqual({
      kind: 'unparseable',
      intervals: [],
    });
    expect(parseHoursDaySchedule('11:00 – 24:00')).toEqual({
      kind: 'intervals',
      intervals: [{ startMin: 660, endMin: 1440, overnight: false }],
    });

    // 4. "Closed: Thanksgiving" is recognized as Closed (never stripped to "Thanksgiving")
    expect(parseHoursDaySchedule('Closed: Thanksgiving')).toEqual({
      kind: 'closed',
      intervals: [],
    });
    expect(parseHoursDaySchedule('Thursday: Closed: Thanksgiving')).toEqual({
      kind: 'closed',
      intervals: [],
    });
    expect(
      resolveRestaurantOpenState(
        {
          isOpenNow: false,
          todayHours: 'Closed: Thanksgiving',
          lat: SAN_JOSE_COORDS.lat,
          lng: SAN_JOSE_COORDS.lng,
        },
        pdt(1, 13, 0),
      ),
    ).toEqual({
      isOpenNow: false,
      statusLabel: 'Closed today',
      hoursText: null,
    });

    // 5. Unicode minus sign U+2212 ('−') supported in both 12-hour and 24-hour ranges
    expect(parseHoursDaySchedule('11:00 AM \u2212 9:00 PM')).toEqual({
      kind: 'intervals',
      intervals: [{ startMin: 660, endMin: 1260, overnight: false }],
    });
    expect(parseHoursDaySchedule('11:00 \u2212 22:00')).toEqual({
      kind: 'intervals',
      intervals: [{ startMin: 660, endMin: 1320, overnight: false }],
    });
    expect(
      parseTodayHoursStatus('11:00 AM \u2212 9:00 PM', pdt(1, 13, 0), {
        utcOffsetMinutes: -420,
      }),
    ).toBe(true);
  });

  it('handles Google currentOpeningHours midnight-truncated overnight carryover periods (with and without truncated: true)', () => {
    const sat1amPdt = pdt(2, 1, 0); // Saturday May 2, 2026 1:00 AM PDT (dayOfWeek = 6)
    const sat230amPdt = pdt(2, 2, 30);
    const sat3pmPdt = pdt(2, 15, 0);
    const sun1amPdt = pdt(3, 1, 0); // Sunday May 3, 2026 1:00 AM PDT (dayOfWeek = 0)
    const sun230amPdt = pdt(3, 2, 30);

    const friSatOvernightDesc = [
      'Monday: 5:00 PM – 10:00 PM',
      'Tuesday: 5:00 PM – 10:00 PM',
      'Wednesday: 5:00 PM – 10:00 PM',
      'Thursday: 5:00 PM – 10:00 PM',
      'Friday: 5:00 PM – 2:00 AM',
      'Saturday: 5:00 PM – 2:00 AM',
      'Sunday: Closed',
    ];

    // 1. Fri/Sat "5:00 PM – 2:00 AM" at Saturday 1:00 AM PDT — both with AND without truncated: true
    for (const truncated of [true, undefined] as const) {
      const periods: OpeningPeriod[] = [
        {
          open: {
            day: 6,
            hour: 0,
            minute: 0,
            date: { year: 2026, month: 5, day: 2 },
            ...(truncated ? { truncated: true } : {}),
          },
          close: {
            day: 6,
            hour: 2,
            minute: 0,
            date: { year: 2026, month: 5, day: 2 },
          },
        },
        {
          open: { day: 6, hour: 17, minute: 0, date: { year: 2026, month: 5, day: 2 } },
          close: { day: 0, hour: 2, minute: 0, date: { year: 2026, month: 5, day: 3 } },
        },
      ];

      const sat1am = evaluateOpeningHours({
        periods,
        weekdayDescriptions: friSatOvernightDesc,
        utcOffsetMinutes: -420,
        nowMs: sat1amPdt,
      });
      expect(sat1am).toEqual({
        isOpenNow: true,
        todayHours: '5:00 PM – 2:00 AM',
        isOvernightTail: true,
      });

      const sat230am = evaluateOpeningHours({
        periods,
        weekdayDescriptions: friSatOvernightDesc,
        utcOffsetMinutes: -420,
        nowMs: sat230amPdt,
      });
      expect(sat230am).toEqual({
        isOpenNow: false,
        todayHours: '5:00 PM – 2:00 AM',
        isOvernightTail: false,
      });
    }

    // Periods-only (no weekdayDescriptions) with truncated: true excludes carryover from synthesized todayHours
    const truncatedPeriodsOnly: OpeningPeriod[] = [
      {
        open: { day: 6, hour: 0, minute: 0, truncated: true },
        close: { day: 6, hour: 2, minute: 0 },
      },
      {
        open: { day: 6, hour: 17, minute: 0 },
        close: { day: 0, hour: 2, minute: 0 },
      },
    ];
    expect(
      evaluateOpeningHours({
        periods: truncatedPeriodsOnly,
        utcOffsetMinutes: -420,
        nowMs: sat1amPdt,
      }),
    ).toEqual({
      isOpenNow: true,
      todayHours: '5:00 PM – 2:00 AM',
      isOvernightTail: true,
    });
    expect(
      evaluateOpeningHours({
        periods: truncatedPeriodsOnly,
        utcOffsetMinutes: -420,
        nowMs: sat3pmPdt,
      }),
    ).toEqual({
      isOpenNow: false,
      todayHours: '5:00 PM – 2:00 AM',
      isOvernightTail: false,
    });

    // 2. Sat "5:00 PM – 2:00 AM" + Sun "Closed" at Sunday 1:00 AM PDT (with and without truncated: true)
    for (const truncated of [true, undefined] as const) {
      const sunCarryoverPeriods: OpeningPeriod[] = [
        {
          open: {
            day: 0,
            hour: 0,
            minute: 0,
            date: { year: 2026, month: 5, day: 3 },
            ...(truncated ? { truncated: true } : {}),
          },
          close: {
            day: 0,
            hour: 2,
            minute: 0,
            date: { year: 2026, month: 5, day: 3 },
          },
        },
      ];

      const sun1am = evaluateOpeningHours({
        periods: sunCarryoverPeriods,
        weekdayDescriptions: friSatOvernightDesc,
        utcOffsetMinutes: -420,
        nowMs: sun1amPdt,
      });
      expect(sun1am).toEqual({
        isOpenNow: true,
        todayHours: 'Until 2:00 AM',
        isOvernightTail: true,
      });

      const sun230am = evaluateOpeningHours({
        periods: sunCarryoverPeriods,
        weekdayDescriptions: friSatOvernightDesc,
        utcOffsetMinutes: -420,
        nowMs: sun230amPdt,
      });
      expect(sun230am).toEqual({
        isOpenNow: false,
        todayHours: 'Closed',
        isOvernightTail: false,
      });
    }

    // 3. Sat "5:00 PM – 2:00 AM" + Sun "11:00 AM – 9:00 PM" at Sunday 1:00 AM PDT (with and without truncated: true)
    const sunDaytimeDesc = [
      ...friSatOvernightDesc.slice(0, 6),
      'Sunday: 11:00 AM – 9:00 PM',
    ];
    for (const truncated of [true, undefined] as const) {
      const sunCombinedPeriods: OpeningPeriod[] = [
        {
          open: {
            day: 0,
            hour: 0,
            minute: 0,
            ...(truncated ? { truncated: true } : {}),
          },
          close: { day: 0, hour: 2, minute: 0 },
        },
        {
          open: { day: 0, hour: 11, minute: 0 },
          close: { day: 0, hour: 21, minute: 0 },
        },
      ];

      const sun1am = evaluateOpeningHours({
        periods: sunCombinedPeriods,
        weekdayDescriptions: sunDaytimeDesc,
        utcOffsetMinutes: -420,
        nowMs: sun1amPdt,
      });
      expect(sun1am).toEqual({
        isOpenNow: true,
        todayHours: 'Until 2:00 AM, 11:00 AM – 9:00 PM',
        isOvernightTail: true,
      });
    }

    // 4. Full-day truncated 00:00 -> 23:59 still evaluates and synthesizes as Open 24 hours
    const fullDayTruncated: OpeningPeriod[] = [
      {
        open: { day: 6, hour: 0, minute: 0, truncated: true },
        close: { day: 6, hour: 23, minute: 59, truncated: true },
      },
    ];
    expect(
      evaluateOpeningHours({
        periods: fullDayTruncated,
        utcOffsetMinutes: -420,
        nowMs: sat1amPdt,
      }),
    ).toEqual({
      isOpenNow: true,
      todayHours: 'Open 24 hours',
      isOvernightTail: false,
    });
    expect(
      evaluateOpeningHours({
        periods: fullDayTruncated,
        utcOffsetMinutes: -420,
        nowMs: pdt(2, 23, 59),
      }),
    ).toEqual({
      isOpenNow: true,
      todayHours: 'Open 24 hours',
      isOvernightTail: false,
    });
  });

  it('rejects corrupted period close points consistently and reconciles 12:00 AM – 12:00 AM & multi-range separators', () => {
    const fri2pmPdt = pdt(1, 14, 0);

    // 1. Corrupted close.hour = 99 alone -> rejected cleanly without synthesizing contradictory hours
    const corruptedOnly: OpeningPeriod[] = [
      {
        open: { day: 5, hour: 11, minute: 0 },
        close: { day: 5, hour: 99, minute: 0 },
      },
    ];
    expect(
      evaluateOpeningHours({
        periods: corruptedOnly,
        utcOffsetMinutes: -420,
        nowMs: fri2pmPdt,
      }),
    ).toEqual({
      isOpenNow: null,
      todayHours: null,
      isOvernightTail: false,
    });

    // Corrupted close alongside valid evening period -> only valid period evaluated and synthesized
    const mixedCorruptedAndValid: OpeningPeriod[] = [
      {
        open: { day: 5, hour: 11, minute: 0 },
        close: { day: 5, hour: 99, minute: 0 },
      },
      {
        open: { day: 5, hour: 17, minute: 0 },
        close: { day: 5, hour: 21, minute: 0 },
      },
    ];
    expect(
      evaluateOpeningHours({
        periods: mixedCorruptedAndValid,
        utcOffsetMinutes: -420,
        nowMs: fri2pmPdt,
      }),
    ).toEqual({
      isOpenNow: false,
      todayHours: '5:00 PM – 9:00 PM',
      isOvernightTail: false,
    });

    // 2. Direct mismatched "12:00 AM – 12:00 AM" vs closed periods has zero contradiction
    const mondayOnlyPeriods: OpeningPeriod[] = [
      { open: { day: 1, hour: 11, minute: 0 }, close: { day: 1, hour: 21, minute: 0 } },
    ];
    const midnight24hDescriptions = [
      'Monday: 11:00 AM – 9:00 PM',
      'Tuesday: Closed',
      'Wednesday: Closed',
      'Thursday: Closed',
      'Friday: 12:00 AM – 12:00 AM',
      'Saturday: Closed',
      'Sunday: Closed',
    ];
    expect(
      evaluateOpeningHours({
        periods: mondayOnlyPeriods,
        weekdayDescriptions: midnight24hDescriptions,
        utcOffsetMinutes: -420,
        nowMs: fri2pmPdt,
      }),
    ).toEqual({
      isOpenNow: true,
      todayHours: 'Open 24 hours',
      isOvernightTail: false,
    });

    // 3. Multi-range segments joined by "&", "/", or "and" parse all ranges cleanly
    expect(
      parseHoursDaySchedule('11:00 AM – 2:30 PM & 5:00 PM – 9:30 PM'),
    ).toEqual({
      kind: 'intervals',
      intervals: [
        { startMin: 660, endMin: 870, overnight: false },
        { startMin: 1020, endMin: 1290, overnight: false },
      ],
    });
    expect(
      parseHoursDaySchedule('11:00 AM – 2:30 PM / 5:00 PM – 9:30 PM'),
    ).toEqual({
      kind: 'intervals',
      intervals: [
        { startMin: 660, endMin: 870, overnight: false },
        { startMin: 1020, endMin: 1290, overnight: false },
      ],
    });
    expect(
      parseHoursDaySchedule('11:00 AM – 2:30 PM and 5:00 PM – 9:30 PM'),
    ).toEqual({
      kind: 'intervals',
      intervals: [
        { startMin: 660, endMin: 870, overnight: false },
        { startMin: 1020, endMin: 1290, overnight: false },
      ],
    });

    // Space-separated second unparsed range does not falsely mark allSegmentsParsed=true
    // and therefore does not override accurate structured periods at dinner time
    const dinnerPeriods: OpeningPeriod[] = [
      { open: { day: 5, hour: 11, minute: 0 }, close: { day: 5, hour: 14, minute: 30 } },
      { open: { day: 5, hour: 17, minute: 0 }, close: { day: 5, hour: 21, minute: 30 } },
    ];
    const spaceJoinedDesc = [
      'Monday: Closed',
      'Tuesday: Closed',
      'Wednesday: Closed',
      'Thursday: Closed',
      'Friday: 11:00 AM – 2:30 PM 5:00 PM – 9:30 PM',
      'Saturday: Closed',
      'Sunday: Closed',
    ];
    expect(
      evaluateOpeningHours({
        periods: dinnerPeriods,
        weekdayDescriptions: spaceJoinedDesc,
        utcOffsetMinutes: -420,
        nowMs: pdt(1, 19, 0),
      }).isOpenNow,
    ).toBe(true);
  });
});
