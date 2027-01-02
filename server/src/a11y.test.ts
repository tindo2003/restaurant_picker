import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');
const CLIENT_SRC = join(REPO_ROOT, 'client', 'src');

function readClientFile(relPath: string): string {
  return readFileSync(join(CLIENT_SRC, relPath), 'utf8');
}

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results;
}

/**
 * WCAG 2.1 relative luminance for a 6-digit hex color (e.g. "#c83208").
 * https://www.w3.org/TR/WCAG21/#dfn-relative-luminance
 */
function relativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid 6-digit hex color: ${hex}`);
  }
  const channels = [0, 2, 4].map((offset) => {
    const srgb = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.03928
      ? srgb / 12.92
      : Math.pow((srgb + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/**
 * WCAG 2.1 contrast ratio between two 6-digit hex colors.
 * https://www.w3.org/TR/WCAG21/#dfn-contrast-ratio
 */
function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssRootVars(css: string): Map<string, string> {
  const rootMatch = css.match(/:root\s*\{([\s\S]*?)\}/);
  expect(rootMatch).not.toBeNull();
  const vars = new Map<string, string>();
  for (const m of rootMatch![1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars.set(m[1].trim(), m[2].trim());
  }
  return vars;
}

function resolveCssColor(value: string, vars: Map<string, string>): string {
  const trimmed = value.trim();
  const varMatch = trimmed.match(/^var\((--[a-z0-9-]+)\)$/i);
  if (varMatch) {
    const resolved = vars.get(varMatch[1]);
    if (!resolved) {
      throw new Error(`Unresolved CSS variable: ${varMatch[1]}`);
    }
    return resolved;
  }
  return trimmed;
}

function extractCssRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([\\s\\S]*?)\\}`, 'm');
  const match = css.match(re);
  if (!match) {
    throw new Error(`CSS rule not found for selector: ${selector}`);
  }
  return match[1];
}

function extractCssProperty(block: string, prop: string): string {
  const re = new RegExp(`(?:^|;|\\n)\\s*${prop}\\s*:\\s*([^;]+);`, 'i');
  const match = block.match(re);
  if (!match) {
    throw new Error(`Property "${prop}" not found in CSS block:\n${block}`);
  }
  return match[1].trim();
}

describe('Accessibility: WCAG 2.1 color contrast in client/src/index.css', () => {
  const css = readClientFile('index.css');
  const vars = extractCssRootVars(css);

  it('computes accurate WCAG 2.1 contrast ratios on reference colors', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 2);
    expect(contrastRatio('#ffffff', '#ff4d1c')).toBeLessThan(4.5);
  });

  it('ensures .zine-go default, hover, and disabled states meet WCAG AA >= 4.5:1', () => {
    const defaultBlock = extractCssRuleBlock(css, '.zine-go');
    const defaultBg = resolveCssColor(extractCssProperty(defaultBlock, 'background'), vars);
    const defaultFg = resolveCssColor(extractCssProperty(defaultBlock, 'color'), vars);
    expect(contrastRatio(defaultFg, defaultBg)).toBeGreaterThanOrEqual(4.5);

    const hoverBlock = extractCssRuleBlock(css, '.zine-go:hover:not(:disabled)');
    const hoverBg = resolveCssColor(extractCssProperty(hoverBlock, 'background'), vars);
    expect(contrastRatio(defaultFg, hoverBg)).toBeGreaterThanOrEqual(4.5);

    const disabledBlock = extractCssRuleBlock(css, '.zine-go:disabled');
    const disabledBg = resolveCssColor(extractCssProperty(disabledBlock, 'background'), vars);
    const disabledFg = resolveCssColor(extractCssProperty(disabledBlock, 'color'), vars);
    const disabledOpacity = extractCssProperty(disabledBlock, 'opacity');
    expect(Number(disabledOpacity)).toBe(1);
    expect(contrastRatio(disabledFg, disabledBg)).toBeGreaterThanOrEqual(4.5);
  });

  it('ensures interactive hover link/icon text colors pass WCAG AA >= 4.5:1 on --chalk', () => {
    const chalk = vars.get('--chalk')!;
    for (const selector of ['.gps-btn:hover', '.vibe-text-btn:hover', '.links-set a:hover']) {
      const block = extractCssRuleBlock(css, selector);
      const fg = resolveCssColor(extractCssProperty(block, 'color'), vars);
      expect(
        contrastRatio(fg, chalk),
        `${selector} (${fg} on ${chalk})`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('ensures key zine palette text/background combinations meet WCAG AA >= 4.5:1', () => {
    const chalk = vars.get('--chalk')!;
    const ink = vars.get('--ink')!;
    const cab = vars.get('--cab')!;
    const jade = vars.get('--jade')!;
    const jadeBg = vars.get('--jade-bg')!;
    const amberInk = vars.get('--amber-ink')!;
    const amberBg = vars.get('--amber-bg')!;
    const muted = vars.get('--muted')!;
    const paperTint = vars.get('--paper-tint')!;

    expect(contrastRatio(jade, jadeBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(jade, chalk)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(amberInk, amberBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, chalk)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, paperTint)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(cab, ink)).toBeGreaterThanOrEqual(4.5);

    const closedBlock = extractCssRuleBlock(css, '.closed-text');
    const closedFg = resolveCssColor(extractCssProperty(closedBlock, 'color'), vars);
    expect(contrastRatio(closedFg, chalk)).toBeGreaterThanOrEqual(4.5);

    const errorBlock = extractCssRuleBlock(css, '.error-banner');
    const errorFg = resolveCssColor(extractCssProperty(errorBlock, 'color'), vars);
    const errorBg = resolveCssColor(extractCssProperty(errorBlock, 'background'), vars);
    expect(contrastRatio(errorFg, errorBg)).toBeGreaterThanOrEqual(4.5);
  });
});

function extractAllJsxTags(src: string, tagName: string): string[] {
  const tags: string[] = [];
  const openRe = new RegExp(`<${tagName}\\b`, 'g');
  for (const m of src.matchAll(openRe)) {
    const start = m.index!;
    let i = start + m[0].length;
    let braceDepth = 0;
    let quote: string | null = null;
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        tags.push(src.slice(start, i + 1));
        break;
      }
      i += 1;
    }
  }
  return tags;
}

function extractJsxTag(src: string, tagName: string, mustContain: string): string | null {
  for (const tag of extractAllJsxTags(src, tagName)) {
    if (tag.includes(mustContain)) {
      return tag;
    }
  }
  return null;
}

describe('Accessibility: Form labels, landmarks, ARIA & keyboard semantics', () => {
  it('SearchBar.tsx uses explicit sr-only labels, avoids nesting <button> in <label>, and sets slider/chip ARIA', () => {
    const src = readClientFile('components/SearchBar.tsx');

    // No <label> element may wrap a <button>
    const labelBlocks = [...src.matchAll(/<label\b[\s\S]*?<\/label>/g)].map((m) => m[0]);
    expect(labelBlocks.length).toBeGreaterThanOrEqual(3);
    for (const block of labelBlocks) {
      expect(block).not.toMatch(/<button\b/);
    }

    // Explicit non-empty sr-only labels for both text inputs
    const dishLabel = src.match(
      /<label\b[^>]*className="sr-only"[^>]*htmlFor="dish-query-input"[^>]*>([\s\S]*?)<\/label>/,
    );
    expect(dishLabel).not.toBeNull();
    expect(dishLabel![1].trim().length).toBeGreaterThan(0);

    const locLabel = src.match(
      /<label\b[^>]*className="sr-only"[^>]*htmlFor="location-input"[^>]*>([\s\S]*?)<\/label>/,
    );
    expect(locLabel).not.toBeNull();
    expect(locLabel![1].trim().length).toBeGreaterThan(0);

    // Slider exposes aria-valuetext
    const sliderTag = extractJsxTag(src, 'input', 'id="radius-slider"');
    expect(sliderTag).not.toBeNull();
    expect(sliderTag!).toMatch(/aria-valuetext=/);

    // Try and Bay Area chip groups both render aria-pressed on chip buttons
    const chipGroups = src.split(/role="group"/).slice(1);
    expect(chipGroups.length).toBe(2);
    for (const group of chipGroups) {
      expect(group).toMatch(/aria-pressed=/);
    }
  });

  it('App.tsx & index.css provide skip link, landmark names, and valid mobile toggle ARIA', () => {
    const appSrc = readClientFile('App.tsx');
    const css = readClientFile('index.css');

    // .sr-only and .skip-link styles present
    expect(css).toMatch(/\.sr-only\s*\{/);
    expect(css).toMatch(/\.skip-link\s*\{/);
    expect(css).toMatch(/\.skip-link:focus/);

    // Skip link points to #results-section and transfers focus after switching from mobile map view
    const skipLinkTag = extractJsxTag(appSrc, 'a', 'className="skip-link"');
    expect(skipLinkTag).not.toBeNull();
    expect(skipLinkTag!).toMatch(/href="#results-section"/);
    expect(skipLinkTag!).toMatch(/setMobileView\('list'\)/);
    expect(skipLinkTag!).toMatch(/requestAnimationFrame\([\s\S]*?getElementById\('results-section'\)\?\.focus\(\)/);

    // Results section has id="results-section" and tabIndex={-1}
    const resultsSection = extractJsxTag(appSrc, 'section', 'id="results-section"');
    expect(resultsSection).not.toBeNull();
    expect(resultsSection!).toMatch(/tabIndex=\{-1\}/);

    // Map aside has aria-label="Restaurant map"
    const mapAside = extractJsxTag(appSrc, 'aside', 'className="map-side"');
    expect(mapAside).not.toBeNull();
    expect(mapAside!).toMatch(/aria-label="Restaurant map"/);

    // Mobile toggle uses complete tab semantics
    const mobileBar = appSrc.match(
      /<div\s+className="mobile-toggle-bar"[\s\S]*?<\/div>/,
    );
    expect(mobileBar).not.toBeNull();
    expect(mobileBar![0]).toMatch(/role="tablist"/);
    expect(mobileBar![0]).toMatch(/aria-label="View mode"/);
    expect(mobileBar![0]).toMatch(/role="tab"/);
    expect(mobileBar![0]).toMatch(/aria-selected=\{mobileView === 'list'\}/);
    expect(mobileBar![0]).toMatch(/aria-selected=\{mobileView === 'map'\}/);
    expect(mobileBar![0]).toMatch(/aria-controls="results-section"/);
    expect(mobileBar![0]).toMatch(/aria-controls="bay-area-map"/);
  });

  it('RestaurantCard.tsx provides keyboard card trigger without nested buttons and descriptive outbound links', () => {
    const src = readClientFile('components/RestaurantCard.tsx');
    const css = readClientFile('index.css');

    // Card select trigger button with aria-pressed
    const triggerMatch = extractJsxTag(src, 'button', 'className="card-select-trigger"');
    expect(triggerMatch).not.toBeNull();
    expect(triggerMatch!).toMatch(/type="button"/);
    expect(triggerMatch!).toMatch(/aria-pressed=\{selected\}/);

    // No nested <button> inside <button>
    const buttonBlocks = [...src.matchAll(/<button\b[\s\S]*?<\/button>/g)].map((m) => m[0]);
    expect(buttonBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of buttonBlocks) {
      const openCount = (block.match(/<button\b/g) ?? []).length;
      expect(openCount).toBe(1);
    }

    // Focus-visible ring styles for keyboard focus on card
    expect(css).toMatch(/\.card-select-trigger:focus-visible\s*\{/);
    expect(css).toMatch(/\.clipping:has\(\.card-select-trigger:focus-visible\)\s*\{/);

    // Outbound links carry descriptive aria-labels with restaurant name and new-tab notice
    const sourceLinkTag = extractJsxTag(src, 'a', "emitOutboundClick('menu'");
    const mapsLinkTag = extractJsxTag(src, 'a', "emitOutboundClick('maps'");
    expect(sourceLinkTag).not.toBeNull();
    expect(mapsLinkTag).not.toBeNull();
    for (const tag of [sourceLinkTag!, mapsLinkTag!]) {
      expect(tag).toMatch(
        /aria-label=\{`[^`]*\$\{(?:cleanedRestaurantName|restaurant\.name)\}[^`]*\(opens in new tab\)`\}/,
      );
    }
  });

  it('FilterBar.tsx sets descriptive price chip aria-labels and polite live region on result summary', () => {
    const src = readClientFile('components/FilterBar.tsx');

    expect(src).toMatch(/Budget \(\$\)/);
    expect(src).toMatch(/Moderate \(\$\$\)/);
    expect(src).toMatch(/Upscale \(\$\$\$\)/);
    expect(src).toMatch(/aria-label=\{PRICE_TIER_LABELS\[tier\]\}/);

    const summaryTag = src.match(/<h2\b[^>]*className="result-summary"[^>]*>/);
    expect(summaryTag).not.toBeNull();
    expect(summaryTag![0]).toMatch(/aria-live="polite"/);
    expect(summaryTag![0]).toMatch(/aria-atomic="true"/);
  });

  it('ProgressBanner.tsx sets complete progressbar ARIA on .progress-track', () => {
    const src = readClientFile('components/ProgressBanner.tsx');

    const trackTag = src.match(/<div\b[^>]*className="progress-track"[^>]*>/);
    expect(trackTag).not.toBeNull();
    expect(trackTag![0]).toMatch(/role="progressbar"/);
    expect(trackTag![0]).toMatch(/aria-valuenow=\{pct\}/);
    expect(trackTag![0]).toMatch(/aria-valuemin=\{0\}/);
    expect(trackTag![0]).toMatch(/aria-valuemax=\{100\}/);
    expect(trackTag![0]).toMatch(/aria-label="Search verification progress"/);
  });

  it('ResultList.tsx pairs every unverified toggle button with aria-expanded, aria-controls, and matching grid ID', () => {
    const src = readClientFile('components/ResultList.tsx');

    const toggleButtons = [
      ...src.matchAll(/<button\b[^>]*id="toggle-unverified-btn"[^>]*>/g),
    ].map((m) => m[0]);
    expect(toggleButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of toggleButtons) {
      expect(btn).toMatch(/aria-expanded=\{showUnverified\}/);
      expect(btn).toMatch(/aria-controls="unverified-results-grid"/);
    }

    const gridTargets = src.match(/id="unverified-results-grid"/g) ?? [];
    expect(gridTargets).toHaveLength(toggleButtons.length);
  });

  it('MapView.tsx sets role="region", role="group" on legend, marker title/alt/aria-label with empty guard, and >= 44px centered pin hit target', async () => {
    const src = readClientFile('components/MapView.tsx');

    const mapDiv = extractJsxTag(src, 'div', 'id="bay-area-map"');
    expect(mapDiv).not.toBeNull();
    expect(mapDiv!).toMatch(/role="region"/);
    expect(mapDiv!).toMatch(/aria-label=/);

    const legendDiv = extractJsxTag(src, 'div', 'map-legend-inline');
    expect(legendDiv).not.toBeNull();
    expect(legendDiv!).toMatch(/role="group"/);
    expect(legendDiv!).toMatch(/aria-label="Map pin legend"/);

    const markerCalls = [...src.matchAll(/L\.marker\([\s\S]*?\}\)/g)].map((m) => m[0]);
    expect(markerCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of markerCalls) {
      expect(call).toMatch(/\btitle\s*:/);
      expect(call).toMatch(/\balt\s*:/);
    }

    // Leaflet 1.9.4 ignores options.alt on L.divIcon (<div>); verify aria-label is applied on the DOM element
    expect(src).toMatch(
      /originMarkerRef\.current\.getElement\(\)\?\.setAttribute\('aria-label',\s*'Search center'\)/,
    );
    expect(src).toMatch(/marker\.getElement\(\)\?\.setAttribute\('aria-label',\s*markerLabel\)/);
    // Guard against empty matchedLabel so markerLabel never ends with a trailing em-dash
    expect(src).toMatch(/matchedLabel\s*\?\s*`\$\{r\.name\}\s*—\s*\$\{matchedLabel\}`\s*:\s*r\.name/);

    const { getOriginIconMetrics, getPinIconMetrics } = await import(
      '../../client/src/utils/mapSizing'
    );
    for (const metrics of [
      getPinIconMetrics(false),
      getPinIconMetrics(true),
      getOriginIconMetrics(),
    ]) {
      expect(metrics.iconSize[0]).toBeGreaterThanOrEqual(44);
      expect(metrics.iconSize[1]).toBeGreaterThanOrEqual(44);
      expect(metrics.iconAnchor).toEqual([
        metrics.iconSize[0] / 2,
        metrics.iconSize[1] / 2,
      ]);
    }
  });

  it('never places aria-label on a plain <div> without an explicit valid role across client/src/', () => {
    const tsxFiles = collectTsxFiles(CLIENT_SRC);
    let checkedLabeledDivs = 0;

    for (const filePath of tsxFiles) {
      const src = readFileSync(filePath, 'utf8');
      for (const divTag of extractAllJsxTags(src, 'div')) {
        if (!/\baria-label(?:ledby)?\s*=/.test(divTag)) continue;
        checkedLabeledDivs += 1;
        const roleMatch = divTag.match(/\brole\s*=\s*"([^"]+)"/);
        expect(
          roleMatch,
          `${filePath} renders <div> with aria-label/aria-labelledby but no explicit role: ${divTag}`,
        ).not.toBeNull();
        expect(
          ['generic', 'presentation', 'none'],
          `${filePath} uses prohibited role on labeled <div>: ${divTag}`,
        ).not.toContain(roleMatch![1]);
      }
    }

    expect(checkedLabeledDivs).toBeGreaterThanOrEqual(5);
  });

  it('hides every rendered Lucide icon across client/src/ with aria-hidden="true"', () => {
    const tsxFiles = collectTsxFiles(CLIENT_SRC);
    let totalIconsChecked = 0;

    for (const filePath of tsxFiles) {
      const src = readFileSync(filePath, 'utf8');
      const importMatch = src.match(
        /import\s*\{([^}]+)\}\s*from\s*['"]lucide-react['"]/,
      );
      if (!importMatch) continue;

      const iconNames = importMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((spec) => {
          const alias = spec.match(/as\s+(\w+)/);
          return alias ? alias[1] : spec;
        });

      for (const icon of iconNames) {
        const tagRegex = new RegExp(`<${icon}\\b[^>]*>`, 'g');
        const matches = [...src.matchAll(tagRegex)].map((m) => m[0]);
        expect(matches.length, `${icon} imported in ${filePath} should be used`).toBeGreaterThan(0);
        for (const tag of matches) {
          totalIconsChecked += 1;
          expect(
            tag,
            `${filePath} renders <${icon}> without aria-hidden="true": ${tag}`,
          ).toMatch(/aria-hidden="true"/);
        }
      }
    }

    expect(totalIconsChecked).toBeGreaterThanOrEqual(15);
  });

  it('enforces >= 44px touch targets in client/src/index.css for mobile and coarse pointers', () => {
    const css = readClientFile('index.css');

    // Always >= 44px on GPS button, mobile tab button, and map pin wrappers
    const gpsBlock = extractCssRuleBlock(css, '.gps-btn');
    expect(parseInt(extractCssProperty(gpsBlock, 'min-width'), 10)).toBeGreaterThanOrEqual(44);
    expect(parseInt(extractCssProperty(gpsBlock, 'min-height'), 10)).toBeGreaterThanOrEqual(44);

    const mobileTabBlock = extractCssRuleBlock(css, '.mobile-tab-btn');
    expect(parseInt(extractCssProperty(mobileTabBlock, 'min-height'), 10)).toBeGreaterThanOrEqual(44);

    const pinWrapperBlock = extractCssRuleBlock(
      css,
      '.dishmap-pin-wrapper,\n.dishmap-origin-wrapper',
    );
    expect(parseInt(extractCssProperty(pinWrapperBlock, 'min-width'), 10)).toBeGreaterThanOrEqual(44);
    expect(parseInt(extractCssProperty(pinWrapperBlock, 'min-height'), 10)).toBeGreaterThanOrEqual(44);

    // Mobile / coarse pointer media query enforces >= 44px on all interactive controls
    const touchQueryMatch = css.match(
      /@media\s*\(max-width:\s*768px\),\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(touchQueryMatch).not.toBeNull();
    const touchCss = touchQueryMatch![1];

    const requiredTouchSelectors = [
      '.zine-field',
      '.gps-btn',
      '.mobile-tab-btn',
      '.zine-chip',
      '.grounded-dish-chip',
      '.zine-select',
      '.refresh-live-btn',
      '.extra-dishes-toggle',
      '.vibe-text-btn',
      '.links-set a',
      '.card-select-trigger',
    ];

    for (const selector of requiredTouchSelectors) {
      const ruleBlock = extractCssRuleBlock(touchCss, selector);
      const minHeight = parseInt(extractCssProperty(ruleBlock, 'min-height'), 10);
      expect(minHeight, `${selector} min-height in touch media query`).toBeGreaterThanOrEqual(44);
    }
  });
});
