import { describe, expect, it } from 'vitest';
import { DishCacheDb } from './db/cache.js';
import { geocodeLocation } from './services/geocode.js';
import { resolveRestaurantOpenState } from '../../shared/hours.js';

describe('issue #69 location and hours leftovers', () => {
  it('resolves Hanoi to the city instead of a New York business', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const mockFetch = (async () =>
        new Response(
          JSON.stringify([
            {
              display_name:
                'Hanoi House, 119, Saint Marks Place, New York, United States',
              lat: '40.7269632',
              lon: '-73.9835719',
              class: 'amenity',
              type: 'restaurant',
              name: 'Hanoi House',
            },
            {
              display_name: 'Hanoi, Hoàn Kiếm, Hanoi, Vietnam',
              lat: '21.028511',
              lon: '105.804817',
              class: 'place',
              type: 'city',
              name: 'Hanoi',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const result = await geocodeLocation('Hanoi', cache, {
        fetchFn: mockFetch,
        activeBounds: [
          { minLat: 40.48, maxLat: 40.93, minLng: -74.27, maxLng: -73.68 },
        ],
      });
      expect(result).not.toBeNull();
      expect(result!.displayName.toLowerCase()).toContain('hanoi');
      expect(result!.displayName.toLowerCase()).not.toContain('hanoi house');
      expect(result!.lat).toBeGreaterThan(20);
      expect(result!.lat).toBeLessThan(22);
    } finally {
      cache.close();
    }
  });

  it('does not silently resolve a bare place name to a business-only match', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const mockFetch = (async () =>
        new Response(
          JSON.stringify([
            {
              display_name:
                'Hanoi House, 119, Saint Marks Place, New York, United States',
              lat: '40.7269632',
              lon: '-73.9835719',
              class: 'amenity',
              type: 'restaurant',
              name: 'Hanoi House',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const result = await geocodeLocation('Hanoi', cache, {
        fetchFn: mockFetch,
      });
      expect(result).toBeNull();
    } finally {
      cache.close();
    }
  });

  it('keeps New York as a city preset', async () => {
    const cache = new DishCacheDb(':memory:', 60_000);
    try {
      const result = await geocodeLocation('New York', cache);
      expect(result?.displayName).toBe('New York, NY');
      expect(result?.isBayArea).toBe(false);
    } finally {
      cache.close();
    }
  });

  it('does not render Closed today next to a Closed hours string', () => {
    const state = resolveRestaurantOpenState({
      isOpenNow: false,
      todayHours: 'Closed',
      lat: 40.7128,
      lng: -74.006,
    });
    expect(state.statusLabel).toBe('Closed today');
    expect(state.hoursText).toBeNull();
  });
});
