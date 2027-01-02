import { describe, expect, it } from 'vitest';
import {
  buildAbsoluteShareUrl,
  buildSearchUrl,
  DEFAULT_RADIUS_MILES,
  extractRawPresetSlug,
  MAX_RADIUS_MILES,
  MIN_RADIUS_MILES,
  parseSearchUrl,
} from '../../client/src/utils/urlState.js';
import {
  applyCancelSearchState,
  type DishSearchState,
} from '../../client/src/hooks/useDishSearch.js';
import type { BayAreaPreset } from '../../shared/types.js';

const PRESETS: BayAreaPreset[] = [
  {
    id: 'san-jose',
    label: 'San Jose, CA',
    shortLabel: 'San Jose',
    lat: 37.3382,
    lng: -121.8863,
  },
  {
    id: 'san-francisco',
    label: 'San Francisco, CA',
    shortLabel: 'San Francisco',
    lat: 37.7749,
    lng: -122.4194,
  },
  {
    id: 'cupertino',
    label: 'Cupertino, CA',
    shortLabel: 'Cupertino',
    lat: 37.323,
    lng: -122.0322,
  },
];

describe('urlState (Issue 11)', () => {
  describe('parseSearchUrl', () => {
    it('returns clean defaults for empty, bare ?, or whitespace-only queries', () => {
      for (const raw of ['', '?', '   ', '?q=%20%20%20', '?&=']) {
        expect(parseSearchUrl(raw, PRESETS)).toEqual({
          q: null,
          loc: null,
          preset: null,
          lat: null,
          lng: null,
          r: DEFAULT_RADIUS_MILES,
          open: false,
          menu: false,
          price: 'all',
          rating: 0,
          sort: 'best',
          chip: null,
          hasSearchParams: false,
        });
      }
    });

    it('resolves matching preset coordinates and label when explicit lat/lng and loc are absent', () => {
      const parsed = parseSearchUrl('?q=pho&preset=SAN-FRANCISCO&r=8', PRESETS);
      expect(parsed).toEqual({
        q: 'pho',
        loc: 'San Francisco, CA',
        preset: 'san-francisco',
        lat: 37.7749,
        lng: -122.4194,
        r: 8,
        open: false,
        menu: false,
        price: 'all',
        rating: 0,
        sort: 'best',
        chip: null,
        hasSearchParams: true,
      });
    });

    it('preserves explicit valid lat/lng and loc over preset defaults when both are present', () => {
      const parsed = parseSearchUrl(
        '?q=ramen&preset=san-jose&loc=Willow+Glen&lat=37.308&lng=-121.89',
        PRESETS,
      );
      expect(parsed.preset).toBe('san-jose');
      expect(parsed.loc).toBe('Willow Glen');
      expect(parsed.lat).toBe(37.308);
      expect(parsed.lng).toBe(-121.89);
    });

    it('preserves raw valid preset slug when presets list is empty at initial mount', () => {
      const parsed = parseSearchUrl('?q=boba&preset=Cupertino&r=4', []);
      expect(parsed.preset).toBe('cupertino');
      expect(parsed.lat).toBeNull();
      expect(parsed.lng).toBeNull();
      expect(parsed.loc).toBeNull();
      expect(parsed.hasSearchParams).toBe(true);
    });

    it('rejects unknown presets when presets list is populated and rejects invalid slugs or gps sentinel', () => {
      expect(parseSearchUrl('?q=tacos&preset=atlantis', PRESETS).preset).toBeNull();
      expect(parseSearchUrl('?q=tacos&preset=gps', PRESETS).preset).toBeNull();
      expect(parseSearchUrl('?q=tacos&preset=gps', []).preset).toBeNull();
      expect(parseSearchUrl('?q=tacos&preset=../bad/slug', []).preset).toBeNull();
      expect(parseSearchUrl('?q=tacos&preset=has+space', []).preset).toBeNull();
    });

    it('clamps and rounds radius r safely across edge cases', () => {
      expect(parseSearchUrl('?q=pho&r=0', PRESETS).r).toBe(MIN_RADIUS_MILES);
      expect(parseSearchUrl('?q=pho&r=-5', PRESETS).r).toBe(MIN_RADIUS_MILES);
      expect(parseSearchUrl('?q=pho&r=999', PRESETS).r).toBe(MAX_RADIUS_MILES);
      expect(parseSearchUrl('?q=pho&r=7.6', PRESETS).r).toBe(8);
      expect(parseSearchUrl('?q=pho&r=7.4', PRESETS).r).toBe(7);
      expect(parseSearchUrl('?q=pho&r=abc', PRESETS).r).toBe(DEFAULT_RADIUS_MILES);
      expect(parseSearchUrl('?q=pho&r=', PRESETS).r).toBe(DEFAULT_RADIUS_MILES);
      expect(parseSearchUrl('?q=pho&r=NaN', PRESETS).r).toBe(DEFAULT_RADIUS_MILES);
      expect(parseSearchUrl('?q=pho&r=Infinity', PRESETS).r).toBe(DEFAULT_RADIUS_MILES);
    });

    it('validates lat/lng bounds strictly and ignores both if either is missing or invalid', () => {
      // Valid boundary coordinates including (0, 0)
      const zero = parseSearchUrl('?q=fish&lat=0&lng=0', PRESETS);
      expect(zero.lat).toBe(0);
      expect(zero.lng).toBe(0);

      const poles = parseSearchUrl('?q=ice&lat=-90&lng=180', PRESETS);
      expect(poles.lat).toBe(-90);
      expect(poles.lng).toBe(180);

      // Invalid / out-of-range / partial coordinate pairs
      const invalidCases = [
        '?q=pho&lat=37.3382', // missing lng
        '?q=pho&lng=-121.8863', // missing lat
        '?q=pho&lat=&lng=', // empty strings (must not coerce to 0, 0)
        '?q=pho&lat=90.01&lng=-121.8', // lat > 90
        '?q=pho&lat=-91&lng=-121.8', // lat < -90
        '?q=pho&lat=37.3&lng=180.5', // lng > 180
        '?q=pho&lat=37.3&lng=-181', // lng < -180
        '?q=pho&lat=NaN&lng=-121.8',
        '?q=pho&lat=Infinity&lng=-121.8',
        '?q=pho&lat=abc&lng=-121.8',
      ];
      for (const query of invalidCases) {
        const parsed = parseSearchUrl(query, PRESETS);
        expect(parsed.lat).toBeNull();
        expect(parsed.lng).toBeNull();
      }

      // Invalid explicit lat/lng falls back cleanly to matched preset coords
      const fallbackToPreset = parseSearchUrl(
        '?q=pho&preset=san-jose&lat=999&lng=-121.88',
        PRESETS,
      );
      expect(fallbackToPreset.lat).toBe(37.3382);
      expect(fallbackToPreset.lng).toBe(-121.8863);
    });

    it('parses open, menu, price, rating, sort, and chip with safe fallbacks', () => {
      const full = parseSearchUrl(
        '?q=ramen&open=1&menu=true&price=$$$&rating=4.5&sort=distance&chip=tonkotsu-ramen',
        PRESETS,
      );
      expect(full.open).toBe(true);
      expect(full.menu).toBe(true);
      expect(full.price).toBe('$$$');
      expect(full.rating).toBe(4.5);
      expect(full.sort).toBe('distance');
      expect(full.chip).toBe('tonkotsu-ramen');

      expect(parseSearchUrl('?q=ramen&open=TRUE&menu=1', PRESETS)).toMatchObject({
        open: true,
        menu: true,
      });
      expect(parseSearchUrl('?q=ramen&open=0&menu=false', PRESETS)).toMatchObject({
        open: false,
        menu: false,
      });
      expect(parseSearchUrl('?q=ramen&open=yes&menu=on', PRESETS)).toMatchObject({
        open: false,
        menu: false,
      });

      // Price tiers & invalid price
      expect(parseSearchUrl('?q=ramen&price=$$$$', PRESETS).price).toBe('$$$$');
      expect(parseSearchUrl('?q=ramen&price=$$$$$', PRESETS).price).toBe('all');
      expect(parseSearchUrl('?q=ramen&price=cheap', PRESETS).price).toBe('all');

      // Rating clamping & invalid
      expect(parseSearchUrl('?q=ramen&rating=4', PRESETS).rating).toBe(4);
      expect(parseSearchUrl('?q=ramen&rating=6.5', PRESETS).rating).toBe(5);
      expect(parseSearchUrl('?q=ramen&rating=-2', PRESETS).rating).toBe(0);
      expect(parseSearchUrl('?q=ramen&rating=abc', PRESETS).rating).toBe(0);
      expect(parseSearchUrl('?q=ramen&rating=', PRESETS).rating).toBe(0);

      // Sort modes & invalid
      expect(parseSearchUrl('?q=ramen&sort=RATING', PRESETS).sort).toBe('rating');
      expect(parseSearchUrl('?q=ramen&sort=popularity', PRESETS).sort).toBe('best');

      // Blank chip
      expect(parseSearchUrl('?q=ramen&chip=%20%20', PRESETS).chip).toBeNull();
    });

    it('preserves Vietnamese diacritics and special characters cleanly', () => {
      const parsed = parseSearchUrl(
        `?q=${encodeURIComponent('bún bò huế & súp cua')}&loc=${encodeURIComponent('San José, CA')}&chip=${encodeURIComponent('bún-bò-huế')}`,
        PRESETS,
      );
      expect(parsed.q).toBe('bún bò huế & súp cua');
      expect(parsed.loc).toBe('San José, CA');
      expect(parsed.chip).toBe('bún-bò-huế');
      expect(parsed.hasSearchParams).toBe(true);
    });

    it('handles malformed percent-encoding without throwing', () => {
      expect(() => parseSearchUrl('?q=%E0%A4%A&r=5', PRESETS)).not.toThrow();
      const parsed = parseSearchUrl('?q=%E0%A4%A&r=5', PRESETS);
      expect(parsed.hasSearchParams).toBe(true);
      expect(parsed.r).toBe(5);
    });
  });

  describe('buildSearchUrl & round-trips', () => {
    it('returns empty string when query is empty or missing', () => {
      expect(buildSearchUrl({})).toBe('');
      expect(buildSearchUrl({ q: '' })).toBe('');
      expect(buildSearchUrl({ q: '   ', preset: 'san-jose', r: 10 })).toBe('');
    });

    it('emits compact canonical preset URLs omitting default filters', () => {
      const url = buildSearchUrl({
        q: 'súp cua',
        loc: 'San Jose, CA',
        preset: 'san-jose',
        lat: 37.3382,
        lng: -121.8863,
        r: 5,
        open: false,
        menu: false,
        price: 'all',
        rating: 0,
        sort: 'best',
        chip: null,
      });

      expect(url).toBe('?q=s%C3%BAp+cua&preset=san-jose&r=5');
      expect(url).not.toContain('open=');
      expect(url).not.toContain('menu=');
      expect(url).not.toContain('price=');
      expect(url).not.toContain('rating=');
      expect(url).not.toContain('sort=');
      expect(url).not.toContain('chip=');
      expect(url).not.toContain('lat=');
      expect(url).not.toContain('lng=');
      expect(url).not.toContain('loc=');
    });

    it('emits custom location & coords URL when preset is absent or synthetic gps', () => {
      const url = buildSearchUrl({
        q: 'birria tacos',
        loc: 'New York, NY',
        preset: 'gps',
        lat: 40.712800001,
        lng: -74.006,
        r: 10,
        open: true,
        menu: true,
        price: '$$',
        rating: 4.5,
        sort: 'distance',
        chip: 'birria-tacos',
      });

      expect(url).toBe(
        '?q=birria+tacos&loc=New+York%2C+NY&lat=40.7128&lng=-74.006&r=10&open=1&menu=1&price=%24%24&rating=4.5&sort=distance&chip=birria-tacos',
      );
    });

    it('round-trips losslessly across preset, custom coords, filters, chips, and diacritics', () => {
      const cases = [
        {
          q: 'súp cua',
          preset: 'san-jose',
          r: 5,
          open: false,
          menu: false,
          price: 'all' as const,
          rating: 0,
          sort: 'best' as const,
          chip: null,
        },
        {
          q: 'bún bò huế',
          preset: 'cupertino',
          r: 12,
          open: true,
          menu: true,
          price: '$$' as const,
          rating: 4.5,
          sort: 'rating' as const,
          chip: 'bun-bo-hue',
        },
        {
          q: 'khao soi + roti',
          loc: 'Mission District, San Francisco, CA',
          preset: null,
          lat: 37.7599,
          lng: -122.4148,
          r: 3,
          open: true,
          menu: false,
          price: '$$$$' as const,
          rating: 4,
          sort: 'distance' as const,
          chip: 'khao-soi',
        },
      ];

      for (const input of cases) {
        const encoded = buildSearchUrl(input);
        const parsed = parseSearchUrl(encoded, PRESETS);
        const reEncoded = buildSearchUrl(parsed);
        expect(reEncoded).toBe(encoded);
        expect(parsed.q).toBe(input.q);
        expect(parsed.r).toBe(input.r);
        expect(parsed.open).toBe(input.open);
        expect(parsed.menu).toBe(input.menu);
        expect(parsed.price).toBe(input.price);
        expect(parsed.rating).toBe(input.rating);
        expect(parsed.sort).toBe(input.sort);
        expect(parsed.chip).toBe(input.chip);
      }
    });

    it('clamps out-of-range radius and drops invalid coordinates when building URL', () => {
      const url = buildSearchUrl({
        q: 'pho',
        loc: 'Custom Spot',
        lat: 95,
        lng: -122,
        r: 40,
        rating: 9,
      });
      expect(url).toBe('?q=pho&loc=Custom+Spot&r=25&rating=5');
    });
  });

  describe('buildAbsoluteShareUrl & extractRawPresetSlug', () => {
    it('builds full absolute share URLs combining origin, pathname, and query string', () => {
      const full = buildAbsoluteShareUrl(
        { q: 'xiao long bao', preset: 'san-jose', r: 7, open: true },
        { origin: 'https://dishmap.example', pathname: '/' },
      );
      expect(full).toBe(
        'https://dishmap.example/?q=xiao+long+bao&preset=san-jose&r=7&open=1',
      );

      const empty = buildAbsoluteShareUrl(
        { q: '' },
        { origin: 'https://dishmap.example', pathname: '/search' },
      );
      expect(empty).toBe('https://dishmap.example/search');
    });

    it('extracts valid preset slugs and ignores invalid or gps values', () => {
      expect(extractRawPresetSlug('?q=pho&preset=Cupertino')).toBe('cupertino');
      expect(extractRawPresetSlug('?q=pho&preset=gps')).toBeNull();
      expect(extractRawPresetSlug('?q=pho&preset=bad/slug')).toBeNull();
      expect(extractRawPresetSlug('?q=pho')).toBeNull();
    });
  });

  describe('applyCancelSearchState', () => {
    const populatedStreamingState: DishSearchState = {
      searchId: 'search-pho-1',
      expanding: false,
      loading: true,
      loadingMore: false,
      error: 'Previous warning',
      expansion: {
        rawQuery: 'pho',
        canonicalName: 'pho',
        variants: ['pho', 'phở'],
        modifiers: [],
        inferredCuisine: 'Vietnamese',
        queryType: 'exact_dish',
        openLateRequested: true,
      },
      vibePicker: {
        expansion: {
          rawQuery: 'spicy soup',
          canonicalName: 'spicy soup',
          variants: ['bún bò huế'],
          modifiers: ['spicy'],
          inferredCuisine: 'Vietnamese',
          queryType: 'vibe',
          suggestedDishes: ['bún bò huế'],
        },
        selectedDishes: ['bún bò huế'],
        pendingParams: { query: 'spicy soup', lat: 37.3382, lng: -121.8863, radiusMiles: 5 },
        searchId: 'search-pho-1',
      },
      mockMode: false,
      searchSource: 'local_index',
      groundedChips: [
        {
          id: 'pho-tai',
          label: 'Phở Tái',
          restaurantCount: 2,
          placeIds: ['place-1'],
        },
      ],
      activeDishChipId: 'pho-tai',
      statusMessage: 'Checking menus…',
      checked: 4,
      total: 10,
      effectiveRadiusMiles: 8,
      requestedRadiusMiles: 5,
      widenNotice: { fromMiles: 5, toMiles: 8, reason: 'few_results' },
      restaurants: [
        {
          placeId: 'place-1',
          name: 'Pho House',
          address: '123 Main St, San Jose, CA',
          lat: 37.3382,
          lng: -121.8863,
          distanceMiles: 1.2,
          isOpenNow: true,
          evidence: {
            tier: 'confirmed_menu',
            matchedDishName: 'Pho Tai',
            proofSnippet: 'Pho Tai — $15',
            sourceType: 'menu_page',
          },
        },
      ],
      stats: {
        totalCandidates: 10,
        checkedCount: 4,
        confirmedCount: 1,
        mentionedCount: 0,
        similarCount: 0,
        unverifiedCount: 0,
        remainingUnchecked: 6,
      },
      hasMore: true,
      nextOffset: 10,
      hasSearched: true,
      activeQuery: 'pho',
    };

    it('stops in-flight flags without clearing current results on standard Cancel click', () => {
      const next = applyCancelSearchState(populatedStreamingState);
      expect(next.expanding).toBe(false);
      expect(next.loading).toBe(false);
      expect(next.loadingMore).toBe(false);
      expect(next.statusMessage).toBe('');
      // Preserves current search cards, chips, and expansion
      expect(next.restaurants).toHaveLength(1);
      expect(next.groundedChips).toHaveLength(1);
      expect(next.activeDishChipId).toBe('pho-tai');
      expect(next.expansion?.canonicalName).toBe('pho');
      expect(next.hasSearched).toBe(true);
    });

    it('returns previous reference when already idle on standard Cancel click', () => {
      const idle: DishSearchState = {
        ...populatedStreamingState,
        expanding: false,
        loading: false,
        loadingMore: false,
        statusMessage: '',
      };
      expect(applyCancelSearchState(idle)).toBe(idle);
    });

    it('clears stale results, expansion, chips, vibePicker, notices, and errors when clearResults is true (before geocode)', () => {
      const next = applyCancelSearchState(populatedStreamingState, { clearResults: true });
      expect(next.searchId).toBeNull();
      expect(next.expanding).toBe(false);
      expect(next.loading).toBe(false);
      expect(next.loadingMore).toBe(false);
      expect(next.statusMessage).toBe('');
      expect(next.error).toBeNull();
      expect(next.expansion).toBeNull();
      expect(next.vibePicker).toBeNull();
      expect(next.searchSource).toBeNull();
      expect(next.groundedChips).toEqual([]);
      expect(next.activeDishChipId).toBeNull();
      expect(next.widenNotice).toBeNull();
      expect(next.restaurants).toEqual([]);
      expect(next.stats).toBeNull();
      expect(next.hasMore).toBe(false);
      expect(next.nextOffset).toBe(0);
      expect(next.checked).toBe(0);
      expect(next.total).toBe(0);
      // Preserves mockMode and hasSearched
      expect(next.mockMode).toBe(false);
      expect(next.hasSearched).toBe(true);
    });
  });
});
