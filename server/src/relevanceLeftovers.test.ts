import { describe, expect, it } from 'vitest';
import {
  buildHeroHeading,
  formatExpansionHeadingTitle,
  DEFAULT_COMMITTED_LOCATION,
} from '../../client/src/utils/locationState.js';
import type { DishExpansion } from '../../shared/types.js';
import {
  countMatchingContentModifiers,
  detectVegetarianContext,
  evaluateDietaryMismatch,
  isVegetarianTofuDeliName,
  matchesQueryModifier,
} from './utils/dietaryContext.js';

function makeExpansion(
  overrides: Partial<DishExpansion> = {},
): DishExpansion {
  return {
    rawQuery: 'súp cua with quail egg',
    queryType: 'dish',
    canonicalName: 'Súp Cua',
    inferredCuisine: 'vietnamese',
    variants: ['súp cua', 'sup cua'],
    modifiers: ['quail egg'],
    ...overrides,
  };
}

describe('issue #69 relevance leftovers', () => {
  it('keeps the quail-egg modifier in the hero heading', () => {
    expect(formatExpansionHeadingTitle(makeExpansion())).toMatch(/quail egg/i);
    expect(
      buildHeroHeading({
        query: 'súp cua with quail egg',
        committedLocation: DEFAULT_COMMITTED_LOCATION,
        expansion: makeExpansion(),
        hasSearched: true,
      }),
    ).toMatch(/quail egg/i);
  });

  it('matches quail egg modifiers across English and Vietnamese menu text', () => {
    expect(matchesQueryModifier('Súp cua trứng cút', 'quail egg')).toBe(true);
    expect(matchesQueryModifier('Crab soup with quail eggs', 'quail egg')).toBe(
      true,
    );
    expect(
      matchesQueryModifier('Soup Măng Cua – Crab Meat w/ Asparagus Soup', 'quail egg'),
    ).toBe(false);
    expect(
      countMatchingContentModifiers('Súp cua with trứng cút', ['quail egg']),
    ).toBe(1);
  });

  it('treats Dong Phuong Tofu as vegetarian and leaves Korean tofu houses unlabeled', () => {
    expect(isVegetarianTofuDeliName('Dong Phuong Tofu')).toBe(true);
    expect(isVegetarianTofuDeliName('SGD Tofu House')).toBe(false);
    expect(isVegetarianTofuDeliName('BCD Tofu House')).toBe(false);

    const dongPhuong = detectVegetarianContext({
      dishName: 'Beef Noodle Soup Hue Style (Spicy)',
      restaurantName: 'Dong Phuong Tofu',
    });
    expect(dongPhuong.isVegetarianRestaurant).toBe(true);
    expect(dongPhuong.isVegetarian).toBe(true);

    const koreanHouse = detectVegetarianContext({
      dishName: 'Beef Noodle Soup Hue Style (Spicy)',
      restaurantName: 'SGD Tofu House',
    });
    expect(koreanHouse.isVegetarianRestaurant).toBe(false);
  });

  it('demotes a vegetarian tofu deli for a meat bún bò huế query', () => {
    const evaluation = evaluateDietaryMismatch({
      rawQuery: 'bún bò huế',
      canonicalQueryName: 'Bún Bò Huế',
      queryVariants: ['bun bo hue', 'spicy beef noodle soup'],
      candidate: {
        dishName: 'Beef Noodle Soup Hue Style (Spicy)',
        restaurantName: 'Dong Phuong Tofu',
      },
    });
    expect(evaluation.queryImpliesAnimalProtein).toBe(true);
    expect(evaluation.alignment).toBe('veg_substitute_for_meat_query');
  });
});
