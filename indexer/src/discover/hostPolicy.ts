import type { HostSourceType } from '../types.js';

export const FIRST_PARTY_ORDERING_DOMAINS = [
  'toasttab.com',
  'square.site',
  'squareup.com',
  'menufy.com',
  'clover.com',
  'chownow.com',
  'getbento.com',
  'bentobox.com',
  'slicelife.com',
  'popmenu.com',
  'beyondmenu.com',
  'spoton.com',
  'orderspoon.com',
  'smartonlineorder.com',
  'skytab.com',
  'olo.com',
  'order.online',
  'eatstreet.com',
  'toast.site',
  'orderonline.com',
  'chownow.app',
  'hungerrush.com',
  'fantuanorder.com',
  'mealkeyway.com',
  'zmenu.com',
  'gloriafood.com',
  'ezcater.com',
  'dine.online',
  'mybistro.online',
  'direct.chownow.com',
];

export const LINK_HUB_DOMAINS = [
  'linktr.ee',
  'beacons.ai',
  'bio.site',
  'taplink.cc',
  'campsite.bio',
  'solo.to',
];

export const THIRD_PARTY_MARKETPLACE_DOMAINS = [
  'doordash.com',
  'ubereats.com',
  'grubhub.com',
  'seamless.com',
  'postmates.com',
  'yelp.com',
  'yelp.to',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'tripadvisor.com',
  'singleplatform.com',
  'sirved.com',
  'restaurantji.com',
  'restaurantguru.com',
  'menupix.com',
  'allmenus.com',
];

export const REJECTED_JUNK_DOMAINS = [
  'newsbreak.com',
  'wikipedia.org',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'youtube.com',
  'youtu.be',
  'mapquest.com',
  'yellowpages.com',
  'bbb.org',
  'reddit.com',
  'google.com',
  'goo.gl',
  'maps.app.goo.gl',
  'apple.com',
  'bing.com',
  'foursquare.com',
  'nextdoor.com',
  'pinterest.com',
  'chamberofcommerce.com',
  'dnb.com',
  'opencorporates.com',
  'indeed.com',
  'glassdoor.com',
  'hub.biz',
  // Non-food strip-mall / corporate / gas / retail domains caught in pilot
  'exxon.com',
  'shell.us',
  'shell.com',
  'chevron.com',
  'valero.com',
  'westernunion.com',
  'marriott.com',
  'hilton.com',
  'hyatt.com',
  'crateandbarrel.com',
  'sprouts.com',
  'target.com',
  'walmart.com',
  'safeway.com',
  'walgreens.com',
  'cvs.com',
  // Travel guides & directory aggregators that list unrelated restaurants
  'wanderlog.com',
  'wheree.com',
  'menuwithprice.com',
  'menuswithprice.com',
  'zomato.com',
  'sluurpy.com',
  'eater.com',
  'theinfatuation.com',
  'timeout.com',
  'michelin.com',
  'findglocal.com',
  'cybo.com',
  'birdeye.com',
  'mapcarta.com',
  'groupon.com',
  'rossstores.com',
  '24hourfitness.com',
  'speedway.com',
  'city-data.com',
  'compass-usa.com',
  'cafebonappetit.com',
  'patch.com',
  'sevenrooms.com',
  'atly.com',
  '76.com',
  'uber.com',
  'clubdemo.com',
];

export const SPA_LIKELY_DOMAINS = [
  ...FIRST_PARTY_ORDERING_DOMAINS,
  ...LINK_HUB_DOMAINS,
  ...THIRD_PARTY_MARKETPLACE_DOMAINS,
  'wixsite.com',
  'squarespace.com',
  'weebly.com',
  'godaddysites.com',
  'shopify.com',
];

function hostMatchesList(hostname: string, domains: string[]): boolean {
  const lower = hostname.toLowerCase().replace(/^www\./, '');
  return domains.some((d) => lower === d || lower.endsWith(`.${d}`));
}

export function getRegistrableHost(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const parts = clean.split('.');
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join('.');
  if (['co.uk', 'com.au', 'co.jp', 'com.tw', 'com.vn'].includes(lastTwo)) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function normalizeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || !u.hostname.includes('.')) return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

export function isRejectedDomain(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host.endsWith('.gov') || host.endsWith('.edu')) return true;
    if (/(?:^|[.-])school\.(org|net|com)$/i.test(host)) return true;
    // Bare POS vendor root homepages (e.g. https://www.clover.com/) are never a restaurant menu
    if (
      (u.pathname === '/' || u.pathname === '') &&
      (host === 'clover.com' ||
        host === 'getbento.com' ||
        host === 'bentobox.com' ||
        host === 'toasttab.com' ||
        host === 'squareup.com' ||
        host === 'chownow.com' ||
        host === 'order.online')
    ) {
      return true;
    }
    return hostMatchesList(host, REJECTED_JUNK_DOMAINS);
  } catch {
    return true;
  }
}

export function classifyHostSourceType(url: string): HostSourceType {
  try {
    const u = new URL(url);
    if (isRejectedDomain(url)) return 'unknown';
    if (hostMatchesList(u.hostname, FIRST_PARTY_ORDERING_DOMAINS)) {
      return 'first_party_ordering';
    }
    if (hostMatchesList(u.hostname, LINK_HUB_DOMAINS)) {
      return 'link_hub';
    }
    if (hostMatchesList(u.hostname, THIRD_PARTY_MARKETPLACE_DOMAINS)) {
      return 'third_party_marketplace';
    }
    return 'official_site';
  } catch {
    return 'unknown';
  }
}

export function isFirstPartyOrderingUrl(url: string): boolean {
  return classifyHostSourceType(url) === 'first_party_ordering';
}

export function isLinkHubUrl(url: string): boolean {
  return classifyHostSourceType(url) === 'link_hub';
}

/**
 * Only crawl official sites, first-party ordering platforms, and Linktree-style hubs.
 * Third-party marketplaces (DoorDash/UberEats/Grubhub/Yelp/Facebook) are stored
 * as passive fallback_url metadata only (0% yield due to WAF & robots.txt).
 */
export function isCrawlableSourceType(sourceType: HostSourceType | null): boolean {
  return (
    sourceType === 'official_site' ||
    sourceType === 'first_party_ordering' ||
    sourceType === 'link_hub'
  );
}

export function isSpaLikelyUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (/\.(pdf|png|jpe?g|webp|gif|svg)$/i.test(u.pathname)) return false;
    if (hostMatchesList(u.hostname, SPA_LIKELY_DOMAINS)) return true;
    if (/\/(order|online-order|order-online|ordering)\b/i.test(u.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function hostPriority(sourceType: HostSourceType): number {
  switch (sourceType) {
    case 'official_site':
      return 4;
    case 'first_party_ordering':
      return 3;
    case 'link_hub':
      return 2;
    case 'third_party_marketplace':
      return 1;
    default:
      return 0;
  }
}
