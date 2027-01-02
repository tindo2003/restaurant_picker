import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildMapPopupHtml,
  escapePopupHtml,
  hasUnverifiedPins,
} from '../../client/src/utils/mapPopup.js';
import type { EvidenceTier, VerifiedRestaurant } from '../../shared/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

function makeRestaurant(
  overrides: Partial<VerifiedRestaurant> = {},
  evidenceOverrides: Partial<VerifiedRestaurant['evidence']> = {},
): VerifiedRestaurant {
  return {
    placeId: 'place-1',
    name: 'Pho Ha Noi',
    address: '969 Story Rd, San Jose, CA 95122',
    city: 'San Jose',
    lat: 37.3318,
    lng: -121.8576,
    distanceMiles: 1.4,
    rating: 4.6,
    ratingCount: 1280,
    priceLevel: '$$',
    isOpenNow: true,
    todayHours: '9:00 AM – 9:00 PM',
    websiteUri: 'https://phohanoi.example.com',
    googleMapsUri: 'https://maps.google.com/?cid=123',
    cuisineLabel: 'Vietnamese',
    evidence: {
      tier: 'confirmed_menu',
      matchedItemName: 'Súp Cua (Crab & Asparagus Soup)',
      price: '$14.95',
      snippet: 'Rich crab and asparagus soup served hot.',
      sourceUrl: 'https://phohanoi.example.com/menu',
      sourceLabel: 'Official Menu',
      sourceType: 'official_menu',
      modifierMatch: false,
      verifiedAt: 1_700_000_000_000,
      fromCache: false,
      ...evidenceOverrides,
    },
    ...overrides,
  };
}

describe('mapPopup utility (Issue 12)', () => {
  describe('escapePopupHtml', () => {
    it('escapes HTML tags, quotes, apostrophes, and ampersands', () => {
      const payload = `<script>alert("xss" & 'pwnd')</script>`;
      const escaped = escapePopupHtml(payload);
      expect(escaped).toBe(
        '&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;pwnd&#39;)&lt;/script&gt;',
      );
      expect(escaped).not.toContain('<script>');
      expect(escaped).not.toContain('"');
      expect(escaped).not.toContain("'");
    });

    it('leaves safe unicode text intact', () => {
      expect(escapePopupHtml('Bún Bò Huế — Đặc Biệt')).toBe(
        'Bún Bò Huế — Đặc Biệt',
      );
    });
  });

  describe('buildMapPopupHtml', () => {
    it('renders dish, price, title, distance, rating, and open status with zero inline styles', () => {
      const html = buildMapPopupHtml(makeRestaurant());

      expect(html).toContain('class="map-popup"');
      expect(html).toContain('class="map-popup-dish confirmed_menu"');
      expect(html).toContain('Súp Cua (Crab &amp; Asparagus Soup)');
      expect(html).toContain('<span class="map-popup-price">$14.95</span>');
      expect(html).toContain('<div class="map-popup-title">Pho Ha Noi</div>');
      expect(html).toContain('class="map-popup-meta"');
      expect(html).toContain('<span class="map-popup-distance">1.4 mi</span>');
      expect(html).toContain('<span class="map-popup-rating">4.6 ★</span>');
      expect(html).toContain(
        '<span class="map-popup-status map-popup-open">Open now</span>',
      );
      expect(html).not.toMatch(/\bstyle\s*=/i);
    });

    it('renders closed status with map-popup-closed class', () => {
      const html = buildMapPopupHtml(makeRestaurant({ isOpenNow: false }));

      expect(html).toContain(
        '<span class="map-popup-status map-popup-closed">Closed</span>',
      );
      expect(html).not.toContain('map-popup-open');
      expect(html).not.toMatch(/\bstyle\s*=/i);
    });

    it('omits status badge when isOpenNow is null', () => {
      const html = buildMapPopupHtml(makeRestaurant({ isOpenNow: null }));

      expect(html).not.toContain('map-popup-status');
      expect(html).not.toContain('Open now');
      expect(html).not.toContain('Closed');
    });

    it('omits rating when rating is null', () => {
      const html = buildMapPopupHtml(makeRestaurant({ rating: null }));

      expect(html).not.toContain('map-popup-rating');
      expect(html).toContain('<span class="map-popup-distance">1.4 mi</span>');
    });

    it('renders dish without price span when price is missing or blank', () => {
      const htmlNull = buildMapPopupHtml(
        makeRestaurant({}, { price: null }),
      );
      expect(htmlNull).toContain('class="map-popup-dish confirmed_menu"');
      expect(htmlNull).not.toContain('map-popup-price');

      const htmlBlank = buildMapPopupHtml(
        makeRestaurant({}, { price: '   ' }),
      );
      expect(htmlBlank).not.toContain('map-popup-price');
    });

    it('omits dish band when matchedItemName is null or blank', () => {
      const htmlNull = buildMapPopupHtml(
        makeRestaurant({}, { matchedItemName: null }),
      );
      expect(htmlNull).not.toContain('map-popup-dish');
      expect(htmlNull).toContain('<div class="map-popup-title">Pho Ha Noi</div>');

      const htmlBlank = buildMapPopupHtml(
        makeRestaurant({}, { matchedItemName: '   ' }),
      );
      expect(htmlBlank).not.toContain('map-popup-dish');
    });

    it('reflects the evidence tier modifier class on .map-popup-dish', () => {
      const tiers: EvidenceTier[] = [
        'confirmed_menu',
        'mentioned',
        'similar_dish',
        'cuisine_only',
      ];
      for (const tier of tiers) {
        const html = buildMapPopupHtml(makeRestaurant({}, { tier }));
        expect(html).toContain(`class="map-popup-dish ${tier}"`);
      }
    });

    it('escapes untrusted HTML across restaurant name, dish name, and price', () => {
      const html = buildMapPopupHtml(
        makeRestaurant(
          { name: `Joe's <img src=x onerror=alert(1)>` },
          {
            matchedItemName: `<b>Crab & Shrimp</b>`,
            price: `"$15"`,
          },
        ),
      );

      expect(html).not.toContain('<img');
      expect(html).not.toContain('<b>');
      expect(html).toContain('Joe&#39;s &lt;img src=x onerror=alert(1)&gt;');
      expect(html).toContain('&lt;b&gt;Crab &amp; Shrimp&lt;/b&gt;');
      expect(html).toContain('&quot;$15&quot;');
      expect(html).not.toMatch(/\bstyle\s*=/i);
    });

    it('guards non-finite and runtime-undefined distanceMiles, rating, and isOpenNow', () => {
      const nanHtml = buildMapPopupHtml(
        makeRestaurant({
          distanceMiles: Number.NaN,
          rating: Number.NaN,
          isOpenNow: undefined as unknown as null,
        }),
      );
      expect(nanHtml).not.toContain('NaN');
      expect(nanHtml).not.toContain('map-popup-distance');
      expect(nanHtml).not.toContain('map-popup-rating');
      expect(nanHtml).not.toContain('map-popup-status');
      expect(nanHtml).not.toContain('Closed');
      expect(nanHtml).not.toContain('map-popup-meta');

      const infAndUndefHtml = buildMapPopupHtml(
        makeRestaurant({
          distanceMiles: Number.POSITIVE_INFINITY,
          rating: undefined as unknown as null,
          isOpenNow: null,
        }),
      );
      expect(infAndUndefHtml).not.toContain('Infinity');
      expect(infAndUndefHtml).not.toContain('map-popup-distance');
      expect(infAndUndefHtml).not.toContain('map-popup-rating');

      const negZeroHtml = buildMapPopupHtml(
        makeRestaurant({ distanceMiles: -0, rating: -0 }),
      );
      expect(negZeroHtml).toContain('<span class="map-popup-distance">0.0 mi</span>');
      expect(negZeroHtml).toContain('<span class="map-popup-rating">0.0 ★</span>');
    });

    it('falls back safely to confirmed_menu for Object.prototype tier keys', () => {
      for (const protoKey of ['toString', 'constructor', '__proto__']) {
        const html = buildMapPopupHtml(
          makeRestaurant({}, { tier: protoKey as EvidenceTier }),
        );
        expect(html).toContain('class="map-popup-dish confirmed_menu"');
        expect(html).not.toContain('native code');
        expect(html).not.toContain('[object');
      }
    });
  });

  describe('hasUnverifiedPins', () => {
    it('returns false for empty lists', () => {
      expect(hasUnverifiedPins([])).toBe(false);
    });

    it('returns false when only verified, mentioned, and similar pins exist', () => {
      const list = [
        makeRestaurant({ placeId: '1' }, { tier: 'confirmed_menu' }),
        makeRestaurant({ placeId: '2' }, { tier: 'mentioned' }),
        makeRestaurant({ placeId: '3' }, { tier: 'similar_dish' }),
      ];
      expect(hasUnverifiedPins(list)).toBe(false);
    });

    it('returns true when any restaurant has cuisine_only tier', () => {
      const list = [
        makeRestaurant({ placeId: '1' }, { tier: 'confirmed_menu' }),
        makeRestaurant({ placeId: '2' }, { tier: 'cuisine_only' }),
      ];
      expect(hasUnverifiedPins(list)).toBe(true);
    });
  });
});

describe('Issue 12 visual polish CSS & component contracts', () => {
  const css = readRepoFile('client/src/index.css');
  const restaurantCard = readRepoFile('client/src/components/RestaurantCard.tsx');
  const mapView = readRepoFile('client/src/components/MapView.tsx');
  const resultList = readRepoFile('client/src/components/ResultList.tsx');

  it('defines standardized zine design tokens while preserving original palette', () => {
    for (const token of [
      '--chalk:',
      '--ink:',
      '--awning:',
      '--awning-hover:',
      '--cab:',
      '--mention-band:',
      '--jade:',
      '--jade-bg:',
      '--amber-ink:',
      '--amber-bg:',
      '--muted:',
      '--paper-tint:',
      '--hairline:',
      '--font-sans:',
      '--border-strong: 2px solid var(--ink);',
      '--border-subtle: 1.5px solid var(--ink);',
      '--shadow-sm: 2px 2px 0 var(--ink);',
      '--shadow-md: 4px 4px 0 var(--ink);',
      '--zine-top-height: 76px;',
      '--transition-fast: 120ms ease;',
    ]) {
      expect(css).toContain(token);
    }
  });

  it('fixes the double orange focus ring on .zine-input without removing global :focus-visible', () => {
    expect(css).toMatch(/button:focus-visible[\s\S]*?input:focus-visible/);
    expect(css).toMatch(/\.zine-input:focus-visible\s*\{\s*outline:\s*none;\s*\}/);
    expect(css).toMatch(
      /\.zine-field:focus-within\s*\{[\s\S]*?border-color:\s*var\(--awning\);[\s\S]*?box-shadow:\s*0 0 0 2px var\(--awning\);/,
    );
  });

  it('styles custom cross-browser range slider tracks and thumbs for WebKit and Firefox', () => {
    expect(css).toContain('::-webkit-slider-runnable-track');
    expect(css).toContain('::-moz-range-track');
    expect(css).toContain('::-webkit-slider-thumb');
    expect(css).toContain('::-moz-range-thumb');
  });

  it('polishes card hover elevation, .place-hours, .place-meta separators, and 3-line .proof-line clamp', () => {
    expect(css).toMatch(/\.clipping:hover\s*\{[\s\S]*?box-shadow:[\s\S]*?transform:\s*translate\(-1px,\s*-1px\);/);
    expect(css).toMatch(/\.place-hours\s*\{/);
    expect(css).toMatch(/\.place-meta-sep\s*\{/);
    expect(css).toMatch(
      /\.proof-line\s*\{[\s\S]*?display:\s*-webkit-box;[\s\S]*?-webkit-line-clamp:\s*3;[\s\S]*?-webkit-box-orient:\s*vertical;[\s\S]*?overflow:\s*hidden;/,
    );
    expect(css).toMatch(/\.empty-state\s*\{[\s\S]*?border:\s*var\(--border-strong\);[\s\S]*?box-shadow:\s*var\(--shadow-sm\);/);

    expect(restaurantCard).toContain('place-meta-sep');
    expect(restaurantCard).toContain('aria-hidden="true"');
    expect(restaurantCard).toMatch(/idx\s*>\s*0/);
    expect(restaurantCard).toContain('openState.hoursText');
    expect(restaurantCard).not.toContain('restaurant.todayHours?.trim()');
  });

  it('applies zine styling to Leaflet popups, controls, and unverified legend dots with zero inline popup styles in MapView', () => {
    expect(css).toMatch(/\.leaflet-popup-content-wrapper\s*\{[\s\S]*?border-radius:\s*0;/);
    expect(css).toMatch(/\.leaflet-popup-tip-container\s*\{\s*margin-top:\s*-2px;\s*\}/);
    expect(css).toMatch(/\.leaflet-popup-tip\s*\{[\s\S]*?border:\s*var\(--border-strong\);/);
    expect(css).toMatch(/\.leaflet-popup-close-button\s*\{/);
    expect(css).toMatch(/\.leaflet-bar[\s\S]*?border-radius:\s*0;[\s\S]*?box-shadow:\s*var\(--shadow-md\);/);
    expect(css).toMatch(/\.leaflet-bar a:focus-visible:not\(\.leaflet-disabled\)/);
    expect(css).toMatch(/\.map-popup-dish\s*\{[\s\S]*?flex-wrap:\s*wrap;/);

    const popupDishSpanMatch = css.match(/\.map-popup-dish\s*>\s*span\s*\{([^}]+)\}/);
    expect(popupDishSpanMatch).not.toBeNull();
    expect(popupDishSpanMatch![1]).toContain('min-width: 0;');
    expect(popupDishSpanMatch![1]).toContain('max-width: 100%;');
    expect(popupDishSpanMatch![1]).toContain('overflow-wrap: break-word;');

    const popupPriceMatch = css.match(/\.map-popup-price\s*\{([^}]+)\}/);
    expect(popupPriceMatch).not.toBeNull();
    expect(popupPriceMatch![1]).toContain('flex: 0 1 auto;');
    expect(popupPriceMatch![1]).toContain('min-width: 0;');
    expect(popupPriceMatch![1]).toContain('max-width: 100%;');
    expect(popupPriceMatch![1]).toContain('white-space: normal;');
    expect(popupPriceMatch![1]).toContain('overflow-wrap: break-word;');
    expect(popupPriceMatch![1]).not.toMatch(/white-space:\s*nowrap/);
    expect(popupPriceMatch![1]).not.toMatch(/flex-shrink:\s*0/);

    const popupTitleMatch = css.match(/\.map-popup-title\s*\{([^}]+)\}/);
    expect(popupTitleMatch).not.toBeNull();
    expect(popupTitleMatch![1]).toContain('overflow-wrap: break-word;');

    expect(css).toMatch(/\.dot\.unverified\s*\{/);

    expect(mapView).toContain('buildMapPopupHtml(r)');
    expect(mapView).toContain('hasUnverifiedPins(restaurants)');
    expect(mapView).toContain('dot unverified');
    expect(mapView).not.toMatch(/bindPopup\(\s*`/);
  });

  it('renders 4 accessible loading skeletons with .dish-band.skeleton-band override and valid reduced-motion rules', () => {
    const skeletonIdx = resultList.indexOf('clipping-skeleton');
    const hasSearchedIdx = resultList.indexOf('if (!hasSearched)');
    expect(skeletonIdx).toBeGreaterThan(-1);
    expect(hasSearchedIdx).toBeGreaterThan(skeletonIdx);
    expect(resultList).toContain('role="status"');
    expect(resultList).toContain('aria-busy="true"');
    expect(resultList).toContain('aria-label="Loading matching restaurants"');
    expect(resultList).toContain('[0, 1, 2, 3]');

    expect(css).toMatch(/\.clipping-skeleton\s*\{/);
    expect(css).toMatch(
      /\.dish-band\.skeleton-band\s*\{[\s\S]*?background:\s*var\(--paper-tint\);[\s\S]*?align-items:\s*center;/,
    );
    expect(css).toMatch(/\.skeleton-bar\s*\{/);

    const reducedMotionMatch = css.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*)\}\s*$/,
    );
    expect(reducedMotionMatch).not.toBeNull();
    const reducedMotionBody = reducedMotionMatch![1];

    expect(reducedMotionBody).toMatch(/\.skeleton-bar[\s\S]*?animation:\s*none;/);
    expect(reducedMotionBody).toMatch(/\.clipping:hover[\s\S]*?transform:\s*none;/);

    const ruleMatches = [...reducedMotionBody.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
    expect(ruleMatches.length).toBeGreaterThanOrEqual(5);

    const webkitRules = ruleMatches.filter(([_, sel]) =>
      sel.includes('::-webkit-slider-thumb'),
    );
    const mozRules = ruleMatches.filter(([_, sel]) =>
      sel.includes('::-moz-range-thumb'),
    );
    expect(webkitRules).toHaveLength(1);
    expect(mozRules).toHaveLength(1);
    expect(webkitRules[0][1]).not.toContain(',');
    expect(webkitRules[0][1]).not.toContain('::-moz-range-thumb');
    expect(webkitRules[0][2]).toContain('transition: none;');
    expect(mozRules[0][1]).not.toContain(',');
    expect(mozRules[0][1]).not.toContain('::-webkit-slider-thumb');
    expect(mozRules[0][2]).toContain('transition: none;');

    const standardTransitionRule = ruleMatches.find(
      ([_, sel, body]) =>
        body.includes('transition: none;') &&
        sel.includes('.progress-fill') &&
        sel.includes('.clipping') &&
        sel.includes('.leaflet-touch .leaflet-bar a'),
    );
    expect(standardTransitionRule).toBeDefined();
    expect(standardTransitionRule![1]).not.toContain('::-webkit-');
    expect(standardTransitionRule![1]).not.toContain('::-moz-');
  });

  it('uses --zine-top-height (76px) for desktop .map-side sticky offset and prevents desktop header wrapping', () => {
    expect(css).toMatch(
      /\.map-side\s*\{[\s\S]*?top:\s*var\(--zine-top-height,\s*76px\);[\s\S]*?height:\s*calc\(100vh\s*-\s*var\(--zine-top-height,\s*76px\)\);/,
    );
    expect(css).toMatch(/\.zine-top-inner\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);
  });
});
