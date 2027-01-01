import type {
  MatchedMenuDish,
  VerificationSourceType,
  VerifiedRestaurant,
} from './types.js';

export type CardLinkKind = 'menu' | 'ordering' | 'website' | 'review' | 'social';

export interface ResolvedCardLink {
  url: string;
  label: string;
  kind: CardLinkKind;
}

export interface ClassifyCardLinkOptions {
  sourceType?: VerificationSourceType | string | null;
  googleMapsUri?: string | null;
}

export interface SourceUrlCandidate {
  url: string | null | undefined;
  sourceType?: VerificationSourceType | string | null;
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

// Google Maps host patterns with strict domain boundaries (rejects evilgoogle.com, google.com.evil.com, etc.)
const GOOGLE_MAPS_HOST_RE =
  /^(?:[a-z0-9-]+\.)*maps\.google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;
const GOOGLE_WEB_HOST_RE =
  /^(?:www\.|m\.)?google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;
const YELP_HOST_RE =
  /^(?:[a-z0-9-]+\.)*yelp\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;
const TRIPADVISOR_HOST_RE =
  /^(?:[a-z0-9-]+\.)*tripadvisor\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;
const OPENTABLE_HOST_RE =
  /^(?:[a-z0-9-]+\.)*opentable\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;

const SOCIAL_DOMAINS: ReadonlyArray<{ domains: readonly string[]; label: string }> = [
  { domains: ['instagram.com'], label: 'Instagram' },
  { domains: ['facebook.com', 'fb.com', 'fb.me'], label: 'Facebook' },
  { domains: ['tiktok.com'], label: 'TikTok' },
  { domains: ['x.com', 'twitter.com'], label: 'X' },
  { domains: ['youtube.com', 'youtu.be'], label: 'YouTube' },
  { domains: ['linktr.ee'], label: 'Links' },
];

const ORDERING_PLATFORMS: readonly string[] = [
  'toasttab.com',
  'square.site',
  'squareup.com',
  'doordash.com',
  'ubereats.com',
  'grubhub.com',
  'order.online',
  'chownow.com',
  'menufy.com',
  'beyondmenu.com',
  'popmenu.com',
  'clover.com',
  'olo.com',
  'spoton.com',
  'fantuanorder.com',
  'hungrypanda.co',
  'singleplatform.com',
  'slicelife.com',
  'seamless.com',
  'trycaviar.com',
  'postmates.com',
  'allmenus.com',
  'menupages.com',
  'sirved.com',
];

const EXPLICIT_NON_MENU_SEGMENTS = new Set([
  'home',
  'index',
  'about',
  'about-us',
  'aboutus',
  'our-story',
  'story',
  'contact',
  'contact-us',
  'contactus',
  'location',
  'locations',
  'hours',
  'hours-location',
  'hours-locations',
  'hours-and-location',
  'careers',
  'jobs',
  'privacy',
  'privacy-policy',
  'terms',
  'terms-of-service',
  'terms-of-use',
  'legal',
  'accessibility',
  'sitemap',
  'gallery',
  'photos',
  'reservations',
  'reservation',
  'reserve',
  'book',
  'gift-card',
  'gift-cards',
  'giftcards',
  'press',
  'news',
  'blog',
  'events',
  'private-dining',
  'private-events',
  'faq',
  'faqs',
  'team',
  'staff',
  'reviews',
  'testimonials',
  'merch',
  'store-locator',
  'login',
  'signin',
  'signup',
  'account',
]);

const HOME_SEGMENTS = new Set(['home', 'index']);

const MENU_SUBDOMAIN_RE =
  /^(?:menu|menus|order|ordering|onlineorder|takeout|togo)\./i;

const MENU_EXACT_SEGMENTS = new Set([
  'dim-sum',
  'dimsum',
  'order-online',
  'orderonline',
  'online-order',
  'online-ordering',
  'take-out',
  'to-go',
  'pick-up',
  'e-menu',
  'emenu',
]);

const MENU_PATH_TOKENS = new Set([
  'menu',
  'menus',
  'food',
  'dishes',
  'lunch',
  'dinner',
  'brunch',
  'breakfast',
  'drinks',
  'beverages',
  'desserts',
  'takeout',
  'togo',
  'order',
  'orders',
  'ordering',
  'pickup',
  'delivery',
  'noodles',
  'soups',
  'appetizers',
  'starters',
  'entrees',
  'specials',
]);

const MENU_HASH_TOKENS = new Set([
  'menu',
  'menus',
  'food',
  'dishes',
  'lunch',
  'dinner',
  'brunch',
  'breakfast',
  'appetizers',
  'starters',
  'entrees',
  'noodles',
  'soups',
  'drinks',
  'desserts',
  'specials',
  'takeout',
  'order',
  'dimsum',
]);

const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|heic)$/i;
const PAGE_EXT_RE = /\.(?:html?|php|aspx?|jsp|cfm)$/i;
const IMAGE_MENU_SOURCE_TYPES = new Set(['ocr_menu', 'photo_ocr', 'menu_page']);

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

function hostMatches(hostname: string, domain: string): boolean {
  const h = normalizeHost(hostname);
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

function stripPageExt(segment: string): string {
  return segment.replace(PAGE_EXT_RE, '');
}

function segmentHasMenuIndicator(rawSegment: string): boolean {
  const clean = stripPageExt(rawSegment.toLowerCase());
  if (!clean) return false;
  if (MENU_EXACT_SEGMENTS.has(clean)) return true;
  const tokens = clean.split(/[-_]+/).filter(Boolean);
  return tokens.some((tok) => MENU_PATH_TOKENS.has(tok));
}

function hashHasMenuIndicator(rawHash: string): boolean {
  const clean = rawHash.replace(/^#/, '').trim().toLowerCase();
  if (!clean) return false;
  if (MENU_EXACT_SEGMENTS.has(clean)) return true;
  const tokens = clean.split(/[-_/]+/).filter(Boolean);
  return tokens.some((tok) => MENU_HASH_TOKENS.has(tok));
}

/**
 * Strictly parses an HTTP(S) URL with a valid public hostname.
 * Rejects empty/malformed strings, relative paths, control chars, credentials,
 * and non-HTTP(S) schemes (`chain-clone://`, `javascript:`, `data:`, `mailto:`, `tel:`, etc.).
 */
export function parseHttpUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }

  const host = normalizeHost(parsed.hostname);
  if (
    !host ||
    !host.includes('.') ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    return null;
  }

  return parsed;
}

/**
 * Detects Google Maps URLs across all standard host/path variants using strict
 * hostname boundary checks (no false positives on `evilgoogle.com`, `google.com.evil.com`,
 * `sites.google.com`, or `drive.google.com`).
 */
export function isGoogleMapsUrl(
  raw: string | URL | null | undefined,
): boolean {
  if (!raw) return false;
  const parsed = raw instanceof URL ? raw : parseHttpUrl(raw);
  if (!parsed) return false;

  const host = normalizeHost(parsed.hostname);
  const path = parsed.pathname.toLowerCase();

  if (host === 'maps.app.goo.gl') return true;
  if (host === 'g.page' || host.endsWith('.g.page')) return true;
  if (
    (host === 'goo.gl' || host === 'www.goo.gl') &&
    (path === '/maps' || path.startsWith('/maps/'))
  ) {
    return true;
  }
  if (GOOGLE_MAPS_HOST_RE.test(host)) return true;
  if (
    GOOGLE_WEB_HOST_RE.test(host) &&
    (path === '/maps' || path.startsWith('/maps/'))
  ) {
    return true;
  }

  return false;
}

function canonicalDestinationKey(parsed: URL): string {
  const host = normalizeHost(parsed.hostname).replace(/^www\./, '');
  const port = parsed.port ? `:${parsed.port}` : '';
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  const entries = Array.from(parsed.searchParams.entries()).sort(([ka, va], [kb, vb]) =>
    ka === kb ? va.localeCompare(vb) : ka.localeCompare(kb),
  );
  const query = new URLSearchParams(entries).toString();
  return `${host}${port}${path}${query ? `?${query}` : ''}`;
}

/**
 * Returns true when two HTTP(S) URLs point to the same destination (ignoring scheme,
 * leading `www.`, trailing slash, query parameter ordering, and fragment).
 */
export function urlsReferToSameDestination(
  rawA: string | null | undefined,
  rawB: string | null | undefined,
): boolean {
  const a = parseHttpUrl(rawA);
  const b = parseHttpUrl(rawB);
  if (!a || !b) return false;
  return canonicalDestinationKey(a) === canonicalDestinationKey(b);
}

/**
 * Validates and sanitizes an external non-Maps source URL.
 * Returns canonical HTTP(S) href or `null` if invalid, non-HTTP(S), Google Maps,
 * or equivalent to `googleMapsUri`.
 */
export function sanitizeSourceUrl(
  rawUrl: string | null | undefined,
  googleMapsUri?: string | null,
): string | null {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return null;
  if (isGoogleMapsUrl(parsed)) return null;
  if (googleMapsUri && urlsReferToSameDestination(parsed.href, googleMapsUri)) {
    return null;
  }
  return parsed.href;
}

/**
 * Classifies a card source URL into an honest label and kind.
 * Returns `null` for invalid, non-HTTP(S), Google Maps, or Maps-duplicate URLs.
 */
export function classifyCardLink(
  rawUrl: string | null | undefined,
  options: ClassifyCardLinkOptions = {},
): ResolvedCardLink | null {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return null;
  if (isGoogleMapsUrl(parsed)) return null;
  if (
    options.googleMapsUri &&
    urlsReferToSameDestination(parsed.href, options.googleMapsUri)
  ) {
    return null;
  }

  const url = parsed.href;
  const host = normalizeHost(parsed.hostname);
  const pathname = parsed.pathname.toLowerCase();
  const hash = parsed.hash.toLowerCase();
  const sourceType = options.sourceType ?? null;

  // 1. Social platforms (always labeled honestly, never 'Menu' or 'Menu (PDF)')
  for (const social of SOCIAL_DOMAINS) {
    if (social.domains.some((d) => hostMatches(host, d))) {
      return { url, label: social.label, kind: 'social' };
    }
  }

  // 2. Review & community platforms
  if (YELP_HOST_RE.test(host)) {
    if (/\/menus?(?:\/|$)/.test(pathname)) {
      return { url, label: 'Yelp Menu', kind: 'menu' };
    }
    return { url, label: 'Yelp', kind: 'review' };
  }
  if (hostMatches(host, 'reddit.com') || hostMatches(host, 'redd.it')) {
    return { url, label: 'Reddit', kind: 'review' };
  }
  if (TRIPADVISOR_HOST_RE.test(host)) {
    return { url, label: 'TripAdvisor', kind: 'review' };
  }
  if (hostMatches(host, 'foursquare.com')) {
    return { url, label: 'Foursquare', kind: 'review' };
  }
  if (OPENTABLE_HOST_RE.test(host)) {
    return { url, label: 'OpenTable', kind: 'review' };
  }

  // 3. PDF menus (by `.pdf` pathname or explicit `pdf_menu` sourceType on non-excluded paths)
  const segments = pathname.split('/').filter(Boolean);
  const leaf = segments.length > 0 ? stripPageExt(segments[segments.length - 1]) : '';
  const isPdfPath = /\.pdf$/i.test(pathname);
  if (
    isPdfPath ||
    (sourceType === 'pdf_menu' &&
      segments.length > 0 &&
      !EXPLICIT_NON_MENU_SEGMENTS.has(leaf))
  ) {
    return { url, label: 'Menu (PDF)', kind: 'menu' };
  }

  // 4. Known online ordering / delivery / digital menu platforms
  if (ORDERING_PLATFORMS.some((domain) => hostMatches(host, domain))) {
    return { url, label: 'Online Menu', kind: 'ordering' };
  }

  // 5. General / official restaurant URLs
  const hasMenuHash = hashHasMenuIndicator(hash);

  // Explicit non-menu leaf pages (e.g. /about, /contact, /locations, /privacy, /home)
  if (segments.length > 0 && EXPLICIT_NON_MENU_SEGMENTS.has(leaf)) {
    if (HOME_SEGMENTS.has(leaf) && hasMenuHash) {
      return { url, label: 'Menu', kind: 'menu' };
    }
    return { url, label: 'Website', kind: 'website' };
  }

  // Root homepage without menu subdomain or menu hash -> always 'Website'
  if (segments.length === 0) {
    if (MENU_SUBDOMAIN_RE.test(host) || hasMenuHash) {
      return { url, label: 'Menu', kind: 'menu' };
    }
    return { url, label: 'Website', kind: 'website' };
  }

  // Genuine menu indicators on official restaurant URLs
  if (
    MENU_SUBDOMAIN_RE.test(host) ||
    segments.some((seg) => segmentHasMenuIndicator(seg)) ||
    hasMenuHash ||
    (IMAGE_EXT_RE.test(pathname) &&
      sourceType !== null &&
      IMAGE_MENU_SOURCE_TYPES.has(sourceType))
  ) {
    return { url, label: 'Menu', kind: 'menu' };
  }

  return { url, label: 'Website', kind: 'website' };
}

/**
 * Resolves the first valid, non-Maps classified link from an ordered candidate list.
 */
export function resolveFirstCardLink(
  candidates: readonly SourceUrlCandidate[],
  googleMapsUri?: string | null,
): ResolvedCardLink | null {
  for (const candidate of candidates) {
    const resolved = classifyCardLink(candidate.url, {
      sourceType: candidate.sourceType,
      googleMapsUri,
    });
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Resolves the primary outbound source link for a restaurant card.
 * - Omits source link on `cuisine_only` (unverified nearby) cards so cards never imply menu verification.
 * - Evaluates `primaryDish?.sourceUrl`, `evidence.sourceUrl`, then `restaurant.websiteUri` fallback.
 * - Rejects invalid, non-HTTP(S), Google Maps, and Maps-duplicate URLs.
 */
export function resolveCardSourceLink(
  restaurant: Pick<VerifiedRestaurant, 'evidence' | 'websiteUri' | 'googleMapsUri'>,
  primaryDish?: Pick<MatchedMenuDish, 'sourceUrl'> | null,
): ResolvedCardLink | null {
  if (restaurant.evidence.tier === 'cuisine_only') {
    return null;
  }

  return resolveFirstCardLink(
    [
      {
        url: primaryDish?.sourceUrl,
        sourceType: restaurant.evidence.sourceType,
      },
      {
        url: restaurant.evidence.sourceUrl,
        sourceType: restaurant.evidence.sourceType,
      },
      {
        // Do not inherit evidence.sourceType (e.g. pdf_menu / ocr_menu) onto a general website fallback
        url: restaurant.websiteUri,
      },
    ],
    restaurant.googleMapsUri,
  );
}

/**
 * Validates the restaurant's Google Maps URI via strict HTTP(S) parsing.
 */
export function resolveCardMapsLink(
  restaurant: Pick<VerifiedRestaurant, 'googleMapsUri'>,
): string | null {
  const parsed = parseHttpUrl(restaurant.googleMapsUri);
  return parsed ? parsed.href : null;
}
