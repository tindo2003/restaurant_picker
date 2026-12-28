import { afterEach, describe, expect, it } from 'vitest';
import type { SearchSSEEvent } from '../../shared/types.js';
import { DishCacheDb } from './db/cache.js';
import { expandDishQuery } from './services/dishExpander.js';
import { rankCandidates, type CandidatePlace } from './services/places.js';
import { runDishSearchStream } from './services/searchEngine.js';
import { buildAutoWidenSteps, haversineMiles } from './utils/geo.js';
import { findVariantInText, normalizeText } from './utils/text.js';

describe('Vietnamese & Unicode diacritic normalization', () => {
  it('normalizes Vietnamese diacritics including đ/Đ cleanly', () => {
    expect(normalizeText('Súp Cua Măng Tây')).toBe('sup cua mang tay');
    expect(normalizeText('Bún Bò Huế Đặc Biệt')).toBe('bun bo hue dac biet');
    expect(normalizeText('Phở Đắk Lắk')).toBe('pho dak lak');
  });

  it('finds dish variants and prices in multi-line menu text regardless of accents', () => {
    const menu = [
      'APPETIZERS',
      'A12. Gỏi Cuốn (Spring Rolls) — $8.50',
      'A14. Súp Cua Măng Tây (Crab & Asparagus Soup w/ quail egg) $12.95',
      'A15. Chả Giò — $9.25',
    ].join('\n');

    const hit = findVariantInText(menu, ['sup cua', 'crab asparagus soup']);
    expect(hit).not.toBeNull();
    expect(hit?.price).toBe('$12.95');
    expect(hit?.snippet).toContain('Súp Cua Măng Tây');
  });
});

describe('Bay Area straight-line geo & 15-mile auto-widen ladder', () => {
  it('computes accurate straight-line Haversine distance between San Jose and Milpitas', () => {
    const miles = haversineMiles(37.3382, -121.8863, 37.4323, -121.8996);
    expect(miles).toBeGreaterThan(6);
    expect(miles).toBeLessThan(7);
  });

  it('caps auto-widening strictly at 15 miles', () => {
    const steps = buildAutoWidenSteps(2, 15);
    expect(steps[0]).toBe(2);
    expect(steps[steps.length - 1]).toBe(15);
    expect(steps.every((s) => s <= 15)).toBe(true);

    // If user already chose 20 miles, do not widen further
    expect(buildAutoWidenSteps(20, 15)).toEqual([20]);
  });
});

describe('Candidate wave prioritization', () => {
  it('ranks direct Places dish hits ahead of cuisine-only candidates', () => {
    const base: Omit<CandidatePlace, 'placeId' | 'name' | 'distanceMiles' | 'rating' | 'isDirectDishHit'> = {
      address: 'San Jose, CA',
      city: 'San Jose',
      lat: 37.33,
      lng: -121.88,
      ratingCount: 500,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '10 AM – 9 PM',
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    };

    const ranked = rankCandidates(
      [
        { ...base, placeId: 'c1', name: 'Closest Generic', distanceMiles: 0.5, rating: 4.9, isDirectDishHit: false },
        { ...base, placeId: 'c2', name: 'Direct Dish Hit', distanceMiles: 3.5, rating: 4.3, isDirectDishHit: true },
        { ...base, placeId: 'c3', name: 'Farther Generic', distanceMiles: 4.5, rating: 4.1, isDirectDishHit: false },
      ],
      5,
    );

    expect(ranked[0].placeId).toBe('c2');
    expect(ranked[1].placeId).toBe('c1');
  });
});

describe('Dish expansion, vibe cravings, SQLite cache, and SSE auto-widening', () => {
  let cache: DishCacheDb;

  afterEach(() => {
    cache?.close();
  });

  it('expands exact dishes, modifiers, broad cuisines, and descriptive vibes', async () => {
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
  });

  it('respects SQLite TTL and returns cached verification hits', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    await cache.setVerification('place-1', 'Súp Cua', {
      tier: 'confirmed_menu',
      matchedItemName: 'Súp Cua Măng Tây',
      price: '$12.95',
      snippet: 'Crab & asparagus soup',
      sourceUrl: 'https://example.com/menu',
      sourceLabel: 'Official Menu',
      sourceType: 'official_menu',
      modifierMatch: false,
      verifiedAt: Date.now(),
      fromCache: false,
    });

    const cached = await cache.getVerification('place-1', 'Súp Cua');
    expect(cached).not.toBeNull();
    expect(cached?.fromCache).toBe(true);
    expect(cached?.matchedItemName).toBe('Súp Cua Măng Tây');

    // Expired entry returns null
    await cache.setVerification('place-old', 'Súp Cua', {
      tier: 'confirmed_menu',
      matchedItemName: 'Old Item',
      price: null,
      snippet: null,
      sourceUrl: null,
      sourceLabel: null,
      sourceType: 'official_menu',
      modifierMatch: false,
      verifiedAt: Date.now() - 120_000,
      fromCache: false,
    });
    expect(await cache.getVerification('place-old', 'Súp Cua')).toBeNull();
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

  it('streams verified spicy noodle soup matches for a descriptive vibe query', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    const events: SearchSSEEvent[] = [];

    await runDishSearchStream(
      {
        query: 'something noodle soup and spicy',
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
