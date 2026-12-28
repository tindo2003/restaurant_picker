import { afterEach, describe, expect, it } from 'vitest';
import type { SearchSSEEvent } from '../../shared/types.js';
import { buildDishKey, DishCacheDb } from './db/cache.js';
import { expandDishQuery, expandMultipleDishes } from './services/dishExpander.js';
import {
  htmlToCleanText,
  selectMenuSubLinks,
  shouldSkipStaticScrape,
} from './services/menuFetcher.js';
import {
  circleToBoundingBox,
  extractCityFromAddress,
  isOpenLateHours,
  rankCandidates,
  type CandidatePlace,
} from './services/places.js';
import {
  buildAutoWidenSteps,
  runDishSearchStream,
} from './services/searchEngine.js';
import { haversineMiles } from './utils/geo.js';
import {
  classifyGroundedDishMatch,
  findMatchingCitation,
  findVariantInText,
  normalizeText,
} from './utils/text.js';

describe('Vietnamese, CJK & Unicode text matching and citation guards', () => {
  it('normalizes Vietnamese diacritics including đ/Đ and preserves CJK characters', () => {
    expect(normalizeText('Súp Cua Măng Tây')).toBe('sup cua mang tay');
    expect(normalizeText('Bún Bò Huế Đặc Biệt')).toBe('bun bo hue dac biet');
    expect(normalizeText('Phở Đắk Lắk')).toBe('pho dak lak');
    expect(normalizeText('小笼包 (Xiao Long Bao)')).toBe('小笼包 xiao long bao');
    expect(normalizeText('螺蛳粉')).toBe('螺蛳粉');
  });

  it('finds exact, CJK, and flexible multi-token variants in multi-line menu text', () => {
    const menu = [
      'APPETIZERS',
      'A12. Gỏi Cuốn (Spring Rolls) — $8.50',
      'A14. Súp Cua Măng Tây (Crab & Asparagus Soup w/ quail egg) $12.95',
      'B2. 招牌小笼包 (Juicy Pork Dumplings) $16.00',
      'C5. Dungeness Crab, Corn & Asparagus Soup $15.50',
    ].join('\n');

    const hit = findVariantInText(menu, ['sup cua', 'crab asparagus soup']);
    expect(hit).not.toBeNull();
    expect(hit?.price).toBe('$12.95');
    expect(hit?.snippet).toContain('Súp Cua Măng Tây');

    const cjkHit = findVariantInText(menu, ['小笼包']);
    expect(cjkHit).not.toBeNull();
    expect(cjkHit?.price).toBe('$16.00');

    const flexHit = findVariantInText(
      'C5. Dungeness Crab, Corn & Asparagus Soup $15.50',
      ['crab asparagus soup'],
    );
    expect(flexHit).not.toBeNull();
    expect(flexHit?.price).toBe('$15.50');
  });

  it('enforces anti-hallucination dish classification and stop-word citation attribution', () => {
    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Bún Riêu Cua',
        snippet: 'Crab paste tomato noodle soup $16',
        variants: ['súp cua', 'crab soup', 'crab meat soup', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Bánh Canh Cua',
        snippet: 'Thick tapioca crab meat soup $12.95',
        variants: ['súp cua', 'crab soup', 'crab meat soup', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'MI Tôm Cua',
        snippet: 'Crab and shrimp egg noodle soup $19.95',
        variants: ['súp cua', 'crab soup', 'crab meat soup', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('cuisine_only');

    expect(
      classifyGroundedDishMatch({
        proposedTier: 'confirmed_menu',
        matchedItemName: 'Crab and Corn Soup',
        snippet: 'Cantonese crab meat & sweet corn soup',
        variants: ['súp cua', 'crab asparagus soup'],
        relatedCousins: ['crab and corn soup'],
      }),
    ).toBe('similar_dish');

    // Should NOT match another "Pho" restaurant's URL via generic token "pho"
    const citations = [
      { url: 'https://yelp.com/biz/pho-kim-long-san-jose', title: 'Pho Kim Long Menu' },
      { url: 'https://yelp.com/biz/oc-lau-nuong-san-jose', title: 'Oc Lau Nuong San Jose' },
    ];
    expect(findMatchingCitation('Phở Hà Nội', citations)).toBeNull();
    expect(findMatchingCitation('Oc Lau Nuong Restaurant', citations)?.url).toBe(
      'https://yelp.com/biz/oc-lau-nuong-san-jose',
    );
  });

  it('parses late-night closing hours accurately', () => {
    expect(isOpenLateHours('11:00 AM – 11:30 PM')).toBe(true);
    expect(isOpenLateHours('5:00 PM – 1:00 AM')).toBe(true);
    expect(isOpenLateHours('Open 24 hours')).toBe(true);
    expect(isOpenLateHours('10:00 AM – 8:30 PM')).toBe(false);
    expect(isOpenLateHours(null)).toBe(false);
  });
});

describe('Bay Area straight-line geo, bounding box & 15-mile auto-widen ladder', () => {
  it('computes accurate straight-line Haversine distance and bounding box', () => {
    const miles = haversineMiles(37.3382, -121.8863, 37.4323, -121.8996);
    expect(miles).toBeGreaterThan(6);
    expect(miles).toBeLessThan(7);

    const box = circleToBoundingBox(37.3382, -121.8863, 5);
    expect(box.low.latitude).toBeLessThan(37.3382);
    expect(box.high.latitude).toBeGreaterThan(37.3382);
    expect(box.low.longitude).toBeLessThan(-121.8863);
    expect(box.high.longitude).toBeGreaterThan(-121.8863);
    // Corner-to-center distance along latitude is slightly > 5 mi (5% safety pad)
    expect(haversineMiles(37.3382, -121.8863, box.high.latitude, -121.8863)).toBeGreaterThan(5);
  });

  it('caps auto-widening strictly at 15 miles', () => {
    const steps = buildAutoWidenSteps(2, 15);
    expect(steps[0]).toBe(2);
    expect(steps[steps.length - 1]).toBe(15);
    expect(steps.every((s) => s <= 15)).toBe(true);
    expect(buildAutoWidenSteps(20, 15)).toEqual([20]);
  });

  it('extracts city whether or not ", USA" is present', () => {
    expect(extractCityFromAddress('969 Story Rd, San Jose, CA 95122, USA')).toBe('San Jose');
    expect(extractCityFromAddress('969 Story Rd, San Jose, CA 95122')).toBe('San Jose');
    expect(extractCityFromAddress('174 Castro St, Mountain View, CA 94041')).toBe('Mountain View');
  });
});

describe('Menu fetcher domain routing & Cheerio spacing', () => {
  it('skips known JS-SPA and social domains while allowing regular restaurant sites', () => {
    expect(shouldSkipStaticScrape('https://www.instagram.com/phohanoi')).toBe(true);
    expect(shouldSkipStaticScrape('https://order.toasttab.com/online/test')).toBe(true);
    expect(shouldSkipStaticScrape('https://www.yelp.com/biz/test')).toBe(true);
    expect(shouldSkipStaticScrape('https://phohanoi.com/menu')).toBe(false);
  });

  it('preserves spacing between adjacent HTML block elements so prices do not glue together', () => {
    const { text } = htmlToCleanText(
      '<div>Súp Cua Măng Tây</div><div>$12.95</div><div>Gỏi Cuốn</div>',
    );
    const hit = findVariantInText(text, ['sup cua']);
    expect(hit).not.toBeNull();
    expect(hit?.price).toBe('$12.95');
  });

  it('filters out off-domain press links, prioritizes food/PDF menus over drink menus, and allows CDN PDFs', () => {
    const selected = selectMenuSubLinks('https://comtamthienhuong.net/', [
      'https://www.newsbreak.com/news/123-vietnamese-dishes',
      '/san-jose-com-tam-thien-huong-drink-menu',
      '/san-jose-com-tam-thien-huong-food-menu',
      'https://cdn.example-files.net/menus/full-menu.pdf',
    ]);
    expect(selected).not.toContain(
      'https://www.newsbreak.com/news/123-vietnamese-dishes',
    );
    expect(selected[0]).toBe('https://cdn.example-files.net/menus/full-menu.pdf');
    expect(selected[1]).toBe(
      'https://comtamthienhuong.net/san-jose-com-tam-thien-huong-food-menu',
    );
  });
});

describe('Candidate wave prioritization & open-late boost', () => {
  it('ranks direct Places dish hits ahead of cuisine-only candidates and boosts open-late spots', () => {
    const base: Omit<
      CandidatePlace,
      'placeId' | 'name' | 'distanceMiles' | 'rating' | 'isDirectDishHit' | 'todayHours'
    > = {
      address: 'San Jose, CA',
      city: 'San Jose',
      lat: 37.33,
      lng: -121.88,
      ratingCount: 500,
      priceLevel: '$$',
      isOpenNow: true,
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: 1_700_000_000_000,
    };

    const ranked = rankCandidates(
      [
        { ...base, placeId: 'c1', name: 'Closest Generic', distanceMiles: 0.5, rating: 4.9, isDirectDishHit: false, todayHours: '10:00 AM – 8:30 PM' },
        { ...base, placeId: 'c2', name: 'Direct Dish Hit', distanceMiles: 3.5, rating: 4.3, isDirectDishHit: true, todayHours: '10:00 AM – 8:30 PM' },
        { ...base, placeId: 'c3', name: 'Late Direct Hit', distanceMiles: 4.0, rating: 4.3, isDirectDishHit: true, todayHours: '11:00 AM – 1:00 AM' },
      ],
      5,
      { openLateRequested: true },
    );

    expect(ranked[0].placeId).toBe('c3');
    expect(ranked[1].placeId).toBe('c2');
    expect(ranked[2].placeId).toBe('c1');
  });
});

describe('Dish expansion, multi-dish selection, SQLite cache hygiene, and SSE auto-widening', () => {
  let cache: DishCacheDb;

  afterEach(() => {
    cache?.close();
  });

  it('expands exact dishes, modifiers, broad cuisines, descriptive vibes, and multi-dish selections', async () => {
    cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);

    const exact = await expandDishQuery('súp cua with quail egg', cache, { skipLlm: true });
    expect(exact.expansion.queryType).toBe('dish');
    expect(exact.expansion.canonicalName).toBe('Súp Cua');
    expect(exact.expansion.modifiers).toContain('quail egg');
    expect(exact.expansion.variants).toContain('crab asparagus soup');

    const cuisine = await expandDishQuery('Vietnamese', cache, { skipLlm: true });
    expect(cuisine.expansion.queryType).toBe('cuisine');

    const vibe = await expandDishQuery('something noodle soup and spicy', cache, { skipLlm: true });
    expect(vibe.expansion.queryType).toBe('vibe');
    expect(vibe.expansion.suggestedDishes).toContain('Bún Bò Huế');
    expect(vibe.expansion.suggestedDishes).toContain('Khao Soi');

    const multi = await expandMultipleDishes('spicy craving', ['Súp Cua', 'Khao Soi'], cache, {
      skipLlm: true,
    });
    expect(multi.expansion.queryType).toBe('dish');
    expect(multi.expansion.selectedDishes).toEqual(['Súp Cua', 'Khao Soi']);
    expect(multi.expansion.searchQueries.length).toBe(2);
  });

  it('strips open-late from menu cache keys, enforces shorter negative TTL, and caches candidate pools', async () => {
    expect(buildDishKey('Bún Bò Huế', ['open late'])).toBe(buildDishKey('Bún Bò Huế', []));
    expect(buildDishKey('Súp Cua', ['quail egg', 'open late'])).toBe(
      buildDishKey('Súp Cua', ['quail egg']),
    );

    // Deterministic clock: Positive TTL = 60s, Negative (cuisine_only) TTL = 5s
    let nowMs = 1_700_000_000_000;
    cache = new DishCacheDb(':memory:', 60_000, 5_000, 10_000, () => nowMs);

    await cache.setVerification('place-1', 'Súp Cua', {
      tier: 'confirmed_menu',
      matchedItemName: 'Súp Cua Măng Tây',
      price: '$12.95',
      snippet: 'Crab & asparagus soup',
      sourceUrl: 'https://example.com/menu',
      sourceLabel: 'Official Menu',
      sourceType: 'official_menu',
      modifierMatch: false,
      verifiedAt: nowMs,
      fromCache: false,
    });

    await cache.setVerification('place-miss', 'Súp Cua', {
      tier: 'cuisine_only',
      matchedItemName: null,
      price: null,
      snippet: null,
      sourceUrl: null,
      sourceLabel: null,
      sourceType: 'none',
      modifierMatch: false,
      verifiedAt: nowMs,
      fromCache: false,
    });

    // Advance 10s: positive entry (60s TTL) stays valid, negative entry (5s TTL) expires
    nowMs += 10_000;

    const pos = await cache.getVerification('place-1', 'Súp Cua', ['open late']);
    expect(pos?.fromCache).toBe(true);
    expect(pos?.matchedItemName).toBe('Súp Cua Măng Tây');
    expect(await cache.getVerification('place-miss', 'Súp Cua')).toBeNull();

    // Candidate pool round-trip
    await cache.setCandidatePool('pool-1', [{ placeId: 'p1' }, { placeId: 'p2' }]);
    const pool = await cache.getCandidatePool<{ placeId: string }>('pool-1');
    expect(pool?.map((p) => p.placeId)).toEqual(['p1', 'p2']);
  });

  it('auto-widens a tight 1-mile San Jose súp cua search up to <=15 mi until >=3 verified matches', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    const events: SearchSSEEvent[] = [];

    await runDishSearchStream(
      {
        query: 'súp cua',
        lat: 37.3382,
        lng: -121.8863,
        radiusMiles: 1,
        refresh: false,
        offset: 0,
        forceMock: true,
      },
      cache,
      (ev) => events.push(ev),
      () => false,
    );

    const widenedEvents = events.filter((e) => e.type === 'widened');
    const doneEvent = events.find((e) => e.type === 'done');

    expect(widenedEvents.length).toBeGreaterThan(0);
    expect(doneEvent?.type).toBe('done');
    if (doneEvent?.type === 'done') {
      expect(doneEvent.widened).toBe(true);
      expect(doneEvent.effectiveRadiusMiles).toBeGreaterThan(1);
      expect(doneEvent.effectiveRadiusMiles).toBeLessThanOrEqual(15);
      expect(doneEvent.stats.confirmedCount + doneEvent.stats.mentionedCount).toBeGreaterThanOrEqual(3);
    }
  });

  it('streams verified matches across selected dishes in a multi-dish search', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    const events: SearchSSEEvent[] = [];

    await runDishSearchStream(
      {
        query: 'something noodle soup and spicy',
        dishes: ['Bún Bò Huế', 'Khao Soi'],
        lat: 37.3541,
        lng: -121.9552,
        radiusMiles: 12,
        refresh: false,
        offset: 0,
        forceMock: true,
      },
      cache,
      (ev) => events.push(ev),
      () => false,
    );

    const restaurants = events
      .filter((e): e is Extract<SearchSSEEvent, { type: 'restaurant' }> => e.type === 'restaurant')
      .map((e) => e.restaurant);

    expect(restaurants.length).toBeGreaterThanOrEqual(3);
    const names = restaurants.map((r) => r.evidence.matchedItemName ?? '');
    expect(names.some((n) => n.toLowerCase().includes('bún bò huế'))).toBe(true);
    expect(names.some((n) => n.toLowerCase().includes('khao soi'))).toBe(true);
  });
});
