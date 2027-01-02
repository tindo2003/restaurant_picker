import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatMobileHeaderSummary,
  getInitialMobileFormExpanded,
  reduceMobileFormExpanded,
  shouldShowCompactMobileBar,
  shortenMobileLocation,
  type MobileHeaderAction,
} from '../../client/src/utils/mobileHeader.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

function extractMediaBlock(css: string, mediaQuery: string): string {
  const startIndex = css.indexOf(mediaQuery);
  if (startIndex === -1) return '';
  const openBrace = css.indexOf('{', startIndex);
  if (openBrace === -1) return '';
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return css.slice(openBrace + 1, i);
      }
    }
  }
  return '';
}

function extractRuleBody(cssSection: string, selectorRegex: RegExp): string {
  const match = cssSection.match(selectorRegex);
  return match ? match[1] : '';
}

describe('shortenMobileLocation', () => {
  it('keeps clean Bay Area city names as-is', () => {
    expect(shortenMobileLocation('San Jose')).toBe('San Jose');
    expect(shortenMobileLocation('Mountain View')).toBe('Mountain View');
  });

  it('strips state, ZIP, and country suffixes from city strings', () => {
    expect(shortenMobileLocation('San Jose, CA')).toBe('San Jose');
    expect(shortenMobileLocation('San Jose, CA 95122')).toBe('San Jose');
    expect(shortenMobileLocation('San Jose, CA 95122-1234')).toBe('San Jose');
    expect(shortenMobileLocation('San Francisco, CA, USA')).toBe('San Francisco');
    expect(shortenMobileLocation('Oakland, California, United States')).toBe('Oakland');
    expect(shortenMobileLocation('San Jose CA 95122')).toBe('San Jose');
  });

  it('extracts the city from full street addresses', () => {
    expect(shortenMobileLocation('123 Main St, San Jose, CA 95112')).toBe('San Jose');
    expect(
      shortenMobileLocation('123 Main St, Suite 200, Mountain View, CA 94041, USA'),
    ).toBe('Mountain View');
  });

  it('normalizes GPS and current location labels', () => {
    expect(shortenMobileLocation('Current location')).toBe('Near you');
    expect(shortenMobileLocation('current location')).toBe('Near you');
    expect(shortenMobileLocation('My Location (37.3382, -121.8863)')).toBe('Near you');
  });

  it('preserves bare ZIP codes', () => {
    expect(shortenMobileLocation('95122')).toBe('95122');
    expect(shortenMobileLocation('95122-1234')).toBe('95122-1234');
  });

  it('falls back to Bay Area for empty or whitespace inputs', () => {
    expect(shortenMobileLocation('')).toBe('Bay Area');
    expect(shortenMobileLocation('   \t\n  ')).toBe('Bay Area');
    expect(shortenMobileLocation(' , , ')).toBe('Bay Area');
  });

  it('truncates very long single-segment inputs cleanly with ellipsis', () => {
    const longInput = 'Supercalifragilisticexpialidocious Neighborhood';
    const shortened = shortenMobileLocation(longInput);
    expect(shortened.length).toBeLessThanOrEqual(24);
    expect(shortened.endsWith('…')).toBe(true);
    expect(shortened).toBe('Supercalifragilisticexp…');

    const customShort = shortenMobileLocation('South San Francisco Waterfront', 14);
    expect(customShort.length).toBeLessThanOrEqual(14);
    expect(customShort.endsWith('…')).toBe(true);
  });

  it('falls back to default maxLength when maxLength is non-finite and truncates astral emojis without lone surrogates', () => {
    expect(shortenMobileLocation('San Jose, CA', Number.NaN)).toBe('San Jose');
    expect(shortenMobileLocation('San Jose, CA', Number.POSITIVE_INFINITY)).toBe(
      'San Jose',
    );

    const loneSurrogatePattern =
      /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:$|[^\uDC00-\uDFFF])/;

    const emojis = '🍜🦀🔥🥢🍲🍤🥟🍱🍣';
    const truncated4 = shortenMobileLocation(emojis, 4);
    expect(truncated4).toBe('🍜🦀🔥…');
    expect(Array.from(truncated4)).toHaveLength(4);
    expect(loneSurrogatePattern.test(truncated4)).toBe(false);

    const truncated5 = shortenMobileLocation(emojis, 5);
    expect(truncated5).toBe('🍜🦀🔥🥢…');
    expect(Array.from(truncated5)).toHaveLength(5);
    expect(loneSurrogatePattern.test(truncated5)).toBe(false);
  });
});

describe('formatMobileHeaderSummary', () => {
  it('formats normal dish query, shortened city, and plural radius', () => {
    const summary = formatMobileHeaderSummary({
      query: 'súp cua',
      locationLabel: 'San Jose, CA',
      radiusMiles: 5,
    });
    expect(summary).toEqual({
      queryText: 'súp cua',
      locationShort: 'San Jose',
      radiusText: '5 mi',
      metaText: 'San Jose · 5 mi',
      fullSummary: 'súp cua · San Jose · 5 mi',
      ariaLabel: 'Edit search: súp cua, San Jose, 5 miles',
    });
  });

  it('handles empty or whitespace query gracefully', () => {
    const summary = formatMobileHeaderSummary({
      query: '   ',
      locationLabel: 'San Francisco, CA, USA',
      radiusMiles: 10,
    });
    expect(summary.queryText).toBe('Search dishes');
    expect(summary.locationShort).toBe('San Francisco');
    expect(summary.radiusText).toBe('10 mi');
    expect(summary.metaText).toBe('San Francisco · 10 mi');
    expect(summary.fullSummary).toBe('Search dishes · San Francisco · 10 mi');
    expect(summary.ariaLabel).toBe(
      'Edit search: Search dishes, San Francisco, 10 miles',
    );
  });

  it('uses singular mile in ariaLabel when radiusMiles is 1', () => {
    const summary = formatMobileHeaderSummary({
      query: 'bún bò huế',
      locationLabel: '123 Main St, Santa Clara, CA 95050',
      radiusMiles: 1,
    });
    expect(summary.radiusText).toBe('1 mi');
    expect(summary.metaText).toBe('Santa Clara · 1 mi');
    expect(summary.ariaLabel).toBe('Edit search: bún bò huế, Santa Clara, 1 mile');
  });

  it('normalizes extra whitespace in query and truncates long locations', () => {
    const summary = formatMobileHeaderSummary({
      query: '  spicy   noodle   soup  ',
      locationLabel: 'Very Long Bay Area District Name Without Commas',
      radiusMiles: 15,
    });
    expect(summary.queryText).toBe('spicy noodle soup');
    expect(summary.locationShort.length).toBeLessThanOrEqual(24);
    expect(summary.locationShort.endsWith('…')).toBe(true);
    expect(summary.metaText).toBe(`${summary.locationShort} · 15 mi`);
  });
});

describe('mobile header expand/collapse state helpers', () => {
  it('sets initial expanded state to !hasSearched', () => {
    expect(getInitialMobileFormExpanded(false)).toBe(true);
    expect(getInitialMobileFormExpanded(true)).toBe(false);
  });

  it('only shows compact mobile bar when searched and collapsed', () => {
    expect(shouldShowCompactMobileBar(false, true)).toBe(false);
    expect(shouldShowCompactMobileBar(false, false)).toBe(false);
    expect(shouldShowCompactMobileBar(true, true)).toBe(false);
    expect(shouldShowCompactMobileBar(true, false)).toBe(true);
  });

  it('handles all reducer actions cleanly', () => {
    expect(reduceMobileFormExpanded(false, { type: 'toggle' })).toBe(true);
    expect(reduceMobileFormExpanded(true, { type: 'toggle' })).toBe(false);

    expect(reduceMobileFormExpanded(false, { type: 'expand' })).toBe(true);
    expect(reduceMobileFormExpanded(true, { type: 'expand' })).toBe(true);

    const collapseActions: MobileHeaderAction[] = [
      { type: 'collapse' },
      { type: 'search_submitted' },
      { type: 'preset_selected' },
      { type: 'example_chip_selected' },
    ];
    for (const action of collapseActions) {
      expect(reduceMobileFormExpanded(true, action)).toBe(false);
      expect(reduceMobileFormExpanded(false, action)).toBe(false);
    }

    expect(
      reduceMobileFormExpanded(true, {
        type: 'sync_has_searched',
        hasSearched: true,
      }),
    ).toBe(false);
    expect(
      reduceMobileFormExpanded(false, {
        type: 'sync_has_searched',
        hasSearched: false,
      }),
    ).toBe(true);
  });
});

describe('SearchBar.tsx and index.css mobile header contracts', () => {
  const searchBarTsx = readFileSync(
    resolve(REPO_ROOT, 'client/src/components/SearchBar.tsx'),
    'utf8',
  );
  const indexCss = readFileSync(
    resolve(REPO_ROOT, 'client/src/index.css'),
    'utf8',
  );

  it('wires mobileHeader.ts helpers and required ARIA/DOM hooks in SearchBar.tsx', () => {
    expect(searchBarTsx).toContain("from '../utils/mobileHeader'");
    expect(searchBarTsx).toContain('formatMobileHeaderSummary');
    expect(searchBarTsx).toContain('getInitialMobileFormExpanded');
    expect(searchBarTsx).toContain('reduceMobileFormExpanded');
    expect(searchBarTsx).toContain('shouldShowCompactMobileBar');

    expect(searchBarTsx).toContain('id="zine-search-form"');
    expect(searchBarTsx).toContain('id="mobile-search-toggle"');
    expect(searchBarTsx).toContain('aria-expanded={mobileFormExpanded}');
    expect(searchBarTsx).toContain('aria-controls="zine-search-form"');
    expect(searchBarTsx).toContain('aria-label={mobileSummary.ariaLabel}');
    expect(searchBarTsx).toContain('aria-label="Collapse search form"');
    expect(searchBarTsx).toContain('is-mobile-collapsed');
    expect(searchBarTsx).toContain('mobile-compact');
    expect(searchBarTsx).toContain('mobile-expanded');
    expect(searchBarTsx).toContain("event.key === 'Escape'");
    expect(searchBarTsx).toMatch(/dish-banner\$\{hasSearched \? ' is-searched' : ''\}/);
    expect(searchBarTsx).toMatch(
      /const handleFormSubmit\s*=\s*\(e:\s*FormEvent\)\s*=>\s*\{[\s\S]*?if\s*\(!shouldAcceptSearchSubmit\(\{\s*geocoding,\s*query\s*\}\)\)\s*\{[\s\S]*?if\s*\(!query\.trim\(\)\)\s*\{[\s\S]*?return;[\s\S]*?\}[\s\S]*?dispatchMobileForm\(\{\s*type:\s*'search_submitted'\s*\}\);/,
    );
    expect(searchBarTsx).toMatch(
      /if\s*\(query\.trim\(\)\.length\s*>\s*0\)\s*\{\s*dispatchMobileForm\(\{\s*type:\s*'preset_selected'\s*\}\);/,
    );
    expect(searchBarTsx).toContain("document.getElementById('dish-query-input')?.focus()");
    expect(searchBarTsx).toContain("document.getElementById('mobile-search-toggle')?.focus()");
  });

  it('keeps compact mobile .zine-top height strictly under 60px (<9% of 667px and 844px viewports)', () => {
    const mobile768 = extractMediaBlock(indexCss, '@media (max-width: 768px)');
    expect(mobile768).not.toBe('');

    const topRule = extractRuleBody(indexCss, /\.zine-top\s*\{([^}]*)\}/);
    const borderBottomMatch = topRule.match(/border-bottom:\s*(\d+)px/);
    expect(borderBottomMatch).not.toBeNull();
    const borderBottomPx = Number(borderBottomMatch![1]);

    const compactRule = extractRuleBody(
      mobile768,
      /\.zine-top\.mobile-compact\s*\{([^}]*)\}/,
    );
    const paddingMatch = compactRule.match(/padding:\s*(\d+)px\s+\d+px/);
    expect(paddingMatch).not.toBeNull();
    const verticalPaddingPx = Number(paddingMatch![1]) * 2;

    const pillRule = extractRuleBody(
      mobile768,
      /\.mobile-search-pill\s*\{([^}]*)\}/,
    );
    const pillHeightMatch = pillRule.match(/height:\s*(\d+)px/);
    expect(pillHeightMatch).not.toBeNull();
    const pillHeightPx = Number(pillHeightMatch![1]);

    const totalCompactHeaderHeightPx =
      pillHeightPx + verticalPaddingPx + borderBottomPx;
    expect(totalCompactHeaderHeightPx).toBeLessThan(60);
    expect(totalCompactHeaderHeightPx / 667).toBeLessThan(0.09);
    expect(totalCompactHeaderHeightPx / 844).toBeLessThan(0.09);

    expect(mobile768).toMatch(
      /\.zine-form\.is-mobile-collapsed\s*\{[^}]*display:\s*none;/,
    );
    const expandedRule = extractRuleBody(
      mobile768,
      /\.zine-top\.mobile-expanded\s*\{([^}]*)\}/,
    );
    expect(expandedRule).toContain('max-height: calc(100vh - 24px)');
    expect(expandedRule).toContain('max-height: calc(100dvh - 24px)');

    const pillQueryRule = extractRuleBody(
      mobile768,
      /\.mobile-pill-query\s*\{([^}]*)\}/,
    );
    expect(pillQueryRule).toContain('flex: 0 1 auto');
  });

  it('scopes single-line horizontal scroll chip strips strictly to .dish-banner, guards .clippings-side min-width, and hides .banner-sub after search on <= 640px', () => {
    const mobile640 = extractMediaBlock(indexCss, '@media (max-width: 640px)');
    expect(mobile640).not.toBe('');

    const scopedChipSetRule = extractRuleBody(
      mobile640,
      /\.dish-banner\s+\.chip-set\s*\{([^}]*)\}/,
    );
    expect(scopedChipSetRule).toContain('flex-wrap: nowrap');
    expect(scopedChipSetRule).toContain('overflow-x: auto');
    expect(scopedChipSetRule).toContain('scrollbar-width: none');

    // Bare unscoped .chip-set MUST NOT get flex-wrap: nowrap inside <= 640px
    // (FilterBar and ProgressBanner Vibe Picker reuse .chip-set inside .clippings-side)
    expect(mobile640).not.toMatch(/(?:^|[;},])\s*\.chip-set\s*\{/);

    expect(mobile640).toMatch(
      /\.dish-banner\s+\.chip-set\s+\.zine-chip,\s*\.dish-banner\s+\.chip-set\s+\.chip-caption\s*\{[^}]*flex-shrink:\s*0;/,
    );
    expect(mobile640).toMatch(
      /\.dish-banner\.is-searched\s+\.banner-sub\s*\{[^}]*display:\s*none;/,
    );

    const clippingsSideRule = extractRuleBody(
      indexCss,
      /\.clippings-side\s*\{([^}]*)\}/,
    );
    expect(clippingsSideRule).toContain('min-width: 0');
  });

  it('fixes desktop .map-side sticky offset and prevents .zine-top-inner wrapping on desktop', () => {
    expect(indexCss).toMatch(/--zine-top-height:\s*76px;/);

    const mapSideRule = extractRuleBody(indexCss, /\.map-side\s*\{([^}]*)\}/);
    expect(mapSideRule).toContain('top: var(--zine-top-height, 76px)');
    expect(mapSideRule).toContain(
      'height: calc(100vh - var(--zine-top-height, 76px))',
    );

    const topInnerRule = extractRuleBody(
      indexCss,
      /\.zine-top-inner\s*\{([^}]*)\}/,
    );
    expect(topInnerRule).toContain('flex-wrap: nowrap');
  });
});
