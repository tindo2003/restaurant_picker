import * as cheerio from 'cheerio';
import { config } from '../config.js';
import { getRegistrableHost } from '../net/guard.js';
import {
  classifyHostSourceType,
  isCrawlableSourceType,
  isFirstPartyOrderingUrl,
  isLinkHubUrl,
  isRejectedDomain,
} from './hostPolicy.js';

export interface CandidateMenuLink {
  url: string;
  label: string;
  score: number;
  kind: 'html' | 'pdf' | 'first_party_ordering' | 'link_hub';
}

const MENU_LINK_HINT =
  /\b(menu|menus|restaurantmenu|food|order|ordering|order[\s-]?online|order[\s-]?now|dishes|specials|lunch|dinner|brunch|breakfast|dim[\s-]?sum|noodles?|pho|ramen|sushi|tacos?|dessert|desserts|boba|tea|sweets?|bakery|takeout|take-out|pickup|pick-up|to-?go|beyondmenu|locations?|san[\s-]?jose)\b/i;

const FOOD_OR_DESSERT_BOOST =
  /\b(food[\s-]?menu|main[\s-]?menu|full[\s-]?menu|restaurantmenu|all[\s-]?day|dinner|lunch|brunch|breakfast|dim[\s-]?sum|entree|noodle|pho|sushi|dessert|boba|tea|bakery|sweet|order[\s-]?online|ordering)\b/i;

// Penalize alcohol-only, nutrition/allergen PDFs, and non-menu admin links (keep dessert/tea/boba!)
const ALCOHOL_OR_ADMIN_PENALTY =
  /\b(wine|wines|beer|beers|cocktail|cocktails|spirits|liquor|bar[\s-]?menu|bottle[\s-]?list|tap[\s-]?list|sake[\s-]?list|nutrition|nutritional|allergen|allergens|calories|caloric|facts[\s_-]?table|catering|gift[\s-]?card|e-?gift|press|news|media|career|careers|jobs|hiring|about[\s-]?us|our[\s-]?story|contact|privacy|terms|reservation|reservations|book[\s-]?a[\s-]?table|private[\s-]?dining|banquet|events|merch|merchandise|blog|gallery|faq|franchise|accessibility|account|login|sign[\s-]?in|checkout)\b/i;

const NUTRITION_HARD_SKIP =
  /\b(nutrition|nutritional|allergen|allergens|calories|facts[\s_-]?table)\b/i;

const VENDOR_MARKETING_OR_GIFTCARD_PATH =
  /\/(giftcards?|egiftcards?|gift|rewards?signup|loyalty|pos-systems|ecommerce|mobile-app-unified-link|apps\/developer|not-found)\b/i;

function isNonMenuVendorMarketingUrl(u: URL): boolean {
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.toLowerCase();
  // Powered-by marketing footer links on vendor root domains (e.g. getbento.com/?utm_source=footer, clover.com/)
  if (
    (host === 'getbento.com' ||
      host === 'bentobox.com' ||
      host === 'clover.com' ||
      host === 'squareup.com' ||
      host === 'popmenu.com' ||
      host === 'spoton.com' ||
      host === 'chownow.com' ||
      host === 'toasttab.com' ||
      host === 'order.online') &&
    (path === '/' || path === '')
  ) {
    return true;
  }
  if (VENDOR_MARKETING_OR_GIFTCARD_PATH.test(path)) {
    return true;
  }
  return false;
}

const IMAGE_MENU_HINT =
  /\b(menu[-_\s]?page|menu[-_\s]?scan|full[-_\s]?menu|lunch[-_\s]?menu|dinner[-_\s]?menu|food[-_\s]?menu|dessert[-_\s]?menu|drink[-_\s]?menu|menu[-_]?\d+|page[-_]?\d+[-_]?menu|menu\.(jpe?g|png|webp))\b/i;

export function isPdfUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /\.pdf$/i.test(u.pathname) || /\.pdf\b/i.test(u.search);
  } catch {
    return false;
  }
}

/**
 * Extracts and ranks menu links from an HTML page (including <iframe> ordering embeds):
 * - Same-registrable-host HTML links
 * - Off-domain CDN .pdf links (excluding nutrition/allergen tables)
 * - Off-domain first-party ordering links (Toast/Square/Menufy/Clover/ChowNow/EzCater/etc.)
 * - Off-domain Linktree / link-hub outbound links
 */
export function selectMenuSubLinks(
  baseUrl: string,
  html: string,
  maxLinks = config.maxMenuPagesPerRestaurant,
): CandidateMenuLink[] {
  const $ = cheerio.load(html);
  const base = new URL(baseUrl);
  const baseRegHost = getRegistrableHost(base.hostname);
  const onLinkHub = isLinkHubUrl(baseUrl);

  const byUrl = new Map<string, CandidateMenuLink>();

  const consider = (rawHref: string, label: string, aria: string, title: string) => {
    if (
      !rawHref ||
      rawHref.startsWith('#') ||
      rawHref.startsWith('mailto:') ||
      rawHref.startsWith('tel:') ||
      rawHref.startsWith('javascript:')
    ) {
      return;
    }

    let resolved: URL;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      return;
    }

    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
    resolved.hash = '';
    const href = resolved.toString();
    if (href === baseUrl) return;
    if (isRejectedDomain(href)) return;
    if (isNonMenuVendorMarketingUrl(resolved)) return;

    const combinedText = `${label} ${aria} ${title} ${resolved.pathname}`.trim();

    // Never crawl nutrition/allergen facts tables as menus (e.g. Teaspoon PDF)
    if (NUTRITION_HARD_SKIP.test(combinedText)) return;

    const hostType = classifyHostSourceType(href);
    // Never jump into DoorDash/UberEats/Grubhub/Yelp/Facebook
    if (hostType === 'third_party_marketplace' || hostType === 'unknown') return;

    const pdf = isPdfUrl(href);
    const sameHost = getRegistrableHost(resolved.hostname) === baseRegHost;
    const firstPartyOrder = !sameHost && isFirstPartyOrderingUrl(href);
    const linkHubTarget = !sameHost && isLinkHubUrl(href);

    if (!sameHost && !pdf && !firstPartyOrder && !linkHubTarget) {
      // On a Linktree/Beacons hub, follow any crawlable external restaurant link
      if (!(onLinkHub && isCrawlableSourceType(hostType))) {
        return;
      }
    }

    if (
      !pdf &&
      !firstPartyOrder &&
      !linkHubTarget &&
      !onLinkHub &&
      !MENU_LINK_HINT.test(combinedText)
    ) {
      return;
    }

    let score = 0;
    let kind: CandidateMenuLink['kind'] = 'html';

    if (pdf) {
      score += 6;
      kind = 'pdf';
    } else if (firstPartyOrder) {
      score += 5;
      kind = 'first_party_ordering';
    } else if (linkHubTarget) {
      score += 3;
      kind = 'link_hub';
    } else if (onLinkHub) {
      score += 4;
    }

    if (FOOD_OR_DESSERT_BOOST.test(combinedText)) {
      score += 3;
    }

    if (/\/(menu|menus|restaurantmenu)(\/|$)/i.test(resolved.pathname)) {
      score += 4;
    } else if (/\bmenu\b/i.test(combinedText)) {
      score += 2;
    } else if (
      /\/(order|ordering)/i.test(resolved.pathname) ||
      /\border(ing)?\b/i.test(label)
    ) {
      score += 3;
    } else if (/\/(locations?|san-jose)/i.test(resolved.pathname)) {
      score += 2;
    }

    if (ALCOHOL_OR_ADMIN_PENALTY.test(combinedText)) {
      // Allow EzCater first-party ordering even if URL path contains "/catering/"
      const isEzCater = /ezcater\.com/i.test(resolved.hostname);
      if (!isEzCater) {
        score -= 6;
      }
    }

    if (score <= 0) return;

    const prev = byUrl.get(href);
    if (!prev || score > prev.score) {
      byUrl.set(href, {
        url: href,
        label: label || resolved.pathname,
        score,
        kind,
      });
    }
  };

  $('a[href]').each((_idx, el) => {
    consider(
      ($(el).attr('href') ?? '').trim(),
      $(el).text().replace(/\s+/g, ' ').trim(),
      ($(el).attr('aria-label') ?? '').trim(),
      ($(el).attr('title') ?? '').trim(),
    );
  });

  // Also capture embedded first-party ordering iframes (Toast, Square, Menufy, ChowNow)
  $('iframe[src]').each((_idx, el) => {
    const src = ($(el).attr('src') ?? '').trim();
    if (!src) return;
    try {
      const u = new URL(src, baseUrl).toString();
      if (isFirstPartyOrderingUrl(u) || isPdfUrl(u)) {
        consider(u, 'embedded menu iframe', '', '');
      }
    } catch {
      // ignore
    }
  });

  return Array.from(byUrl.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, maxLinks);
}

/**
 * Extracts hop-2 PDF links from a secondary HTML menu page (excluding nutrition/allergen tables).
 */
export function extractPdfLinks(baseUrl: string, html: string): string[] {
  const $ = cheerio.load(html);
  const found = new Map<string, number>();

  $('a[href], iframe[src], embed[src], object[data]').each((_idx, el) => {
    const raw =
      $(el).attr('href') || $(el).attr('src') || $(el).attr('data') || '';
    const trimmed = raw.trim();
    if (!trimmed) return;

    let resolved: URL;
    try {
      resolved = new URL(trimmed, baseUrl);
    } catch {
      return;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
    resolved.hash = '';
    const href = resolved.toString();
    if (!isPdfUrl(href)) return;

    const text = `${$(el).text()} ${resolved.pathname}`.trim();
    if (NUTRITION_HARD_SKIP.test(text)) return;

    let score = 5;
    if (FOOD_OR_DESSERT_BOOST.test(text)) score += 3;
    if (ALCOHOL_OR_ADMIN_PENALTY.test(text)) score -= 6;
    if (score > 0) {
      found.set(href, Math.max(found.get(href) ?? 0, score));
    }
  });

  return Array.from(found.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([u]) => u);
}

/**
 * Extracts candidate scanned-menu image URLs from an HTML menu page.
 */
export function extractMenuImageUrls(
  baseUrl: string,
  html: string,
  isDedicatedMenuPage: boolean,
): string[] {
  const $ = cheerio.load(html);
  const urls = new Set<string>();
  const skipImgPattern =
    /(logo|icon|favicon|avatar|badge|social|yelp|facebook|instagram|twitter|arrow|spinner|placeholder|banner-bg|hero-bg)/i;

  $('img[src], img[data-src], img[data-lazy-src]').each((_idx, el) => {
    const raw =
      $(el).attr('src') ||
      $(el).attr('data-src') ||
      $(el).attr('data-lazy-src') ||
      '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('data:')) return;

    let resolved: URL;
    try {
      resolved = new URL(trimmed, baseUrl);
    } catch {
      return;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
    const href = resolved.toString();
    const alt = ($(el).attr('alt') ?? '').trim();
    const combined = `${href} ${alt}`;

    if (skipImgPattern.test(combined)) return;

    if (IMAGE_MENU_HINT.test(combined)) {
      urls.add(href);
      return;
    }

    if (
      isDedicatedMenuPage &&
      /\.(jpe?g|png|webp)(\?|$)/i.test(resolved.pathname)
    ) {
      urls.add(href);
    }
  });

  return Array.from(urls);
}
