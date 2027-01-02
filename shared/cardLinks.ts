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

// Google Maps & Local host patterns with strict domain boundaries (rejects evilgoogle.com, google.com.evil.com, etc.)
const GOOGLE_MAPS_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:maps|local)\.google\.(?:com|co\.[a-z]{2,3}|com\.[a-z]{2,3}|[a-z]{2,3})$/;
const GOOGLE_WEB_HOST_RE =
  /^(?:www\.|m\.)?google\.(?:com|co\.[a-z]{2,3}|com\.[a-z]{2,3}|[a-z]{2,3})$/;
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

// Ordering platforms where a merchant tenant subdomain (e.g. `mypho.square.site/`) is itself an online storefront
const MERCHANT_SUBDOMAIN_ORDERING_PLATFORMS: readonly string[] = [
  'square.site',
  'popmenu.com',
];

// Shared-host / POS ordering platforms that require a real non-corporate storefront path
const SHARED_HOST_ORDERING_PLATFORMS: readonly string[] = [
  'toasttab.com',
  'squareup.com',
  'doordash.com',
  'ubereats.com',
  'grubhub.com',
  'order.online',
  'chownow.com',
  'menufy.com',
  'beyondmenu.com',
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

const ORDERING_CORPORATE_SUBDOMAINS = new Set([
  'pos',
  'help',
  'support',
  'blog',
  'careers',
  'about',
  'merchant',
  'merchants',
  'developers',
  'developer',
  'investors',
  'docs',
  'status',
]);

const ORDERING_CORPORATE_PATH_SEGMENTS = new Set([
  'about',
  'about-us',
  'careers',
  'jobs',
  'gift-card',
  'gift-cards',
  'giftcards',
  'point-of-sale',
  'pos',
  'pricing',
  'products',
  'features',
  'contact',
  'contact-us',
  'privacy',
  'privacy-policy',
  'terms',
  'terms-of-service',
  'terms-of-use',
  'legal',
  'help',
  'support',
  'blog',
  'press',
  'news',
  'login',
  'signin',
  'signup',
  'sign-in',
  'sign-up',
]);

const PDF_HOSTING_DOMAINS: readonly string[] = [
  'drive.google.com',
  'docs.google.com',
  'dropbox.com',
  'dl.dropboxusercontent.com',
  'box.com',
  'onedrive.live.com',
  '1drv.ms',
  's3.amazonaws.com',
  'storage.googleapis.com',
];

const PDF_ENDPOINT_TOKENS = new Set([
  'pdf',
  'pdfs',
  'download',
  'downloads',
  'file',
  'files',
  'document',
  'documents',
  'attachment',
  'attachments',
]);

const LOCALE_SEGMENT_RE = /^[a-z]{2}(?:-[a-z]{2})?$/i;
const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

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
  'food-blog',
]);

// Parent/ancestor sections that never host an official menu (note: `locations` and locale codes are intentionally excluded)
const NON_MENU_SECTION_SEGMENTS = new Set([
  'about',
  'about-us',
  'aboutus',
  'blog',
  'food-blog',
  'news',
  'press',
  'careers',
  'jobs',
  'events',
  'private-events',
  'private-dining',
  'faq',
  'faqs',
  'contact',
  'contact-us',
  'contactus',
  'privacy',
  'privacy-policy',
  'terms',
  'terms-of-service',
  'terms-of-use',
  'legal',
  'gift-card',
  'gift-cards',
  'giftcards',
  'gallery',
  'photos',
  'reservations',
  'reservation',
  'reserve',
  'team',
  'staff',
  'reviews',
  'testimonials',
  'merch',
]);

// Strong non-menu intent tokens inside compound slugs (e.g. /about-our-menu, /order-gift-cards, /dinner-reservations)
const NON_MENU_INTENT_TOKENS = new Set([
  'about',
  'gift',
  'giftcard',
  'giftcards',
  'card',
  'cards',
  'career',
  'careers',
  'job',
  'jobs',
  'privacy',
  'terms',
  'policy',
  'story',
  'contact',
  'faq',
  'faqs',
  'blog',
  'news',
  'press',
  'event',
  'events',
  'reservation',
  'reservations',
  'reserve',
  'hours',
  'driver',
  'safety',
  'merch',
  'award',
  'awards',
  'review',
  'reviews',
  'private',
  'team',
  'staff',
  'gallery',
  'photo',
  'photos',
  'hero',
  'banner',
  'logo',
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

const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|heic|avif|svg)$/i;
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

function isDisallowedPrivateHost(host: string): boolean {
  if (
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host.endsWith('.localhost') ||
    host.endsWith('.localhost.localdomain') ||
    host.endsWith('.local')
  ) {
    return true;
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    return true;
  }
  const ipv4Match = IPV4_LITERAL_RE.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 127 || a === 0 || a === 10) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

function safeDecodeSegment(rawSegment: string): string {
  try {
    return decodeURIComponent(rawSegment);
  } catch {
    return rawSegment;
  }
}

function stripPageExt(segment: string): string {
  return segment.replace(PAGE_EXT_RE, '');
}

function normalizeSegment(rawSegment: string): string {
  return stripPageExt(safeDecodeSegment(rawSegment).toLowerCase()).trim();
}

function tokenizeSegment(rawSegment: string): string[] {
  const clean = normalizeSegment(rawSegment);
  if (!clean) return [];
  return clean.split(/[\s-_]+/).filter(Boolean);
}

function segmentHasNonMenuIntent(rawSegment: string): boolean {
  const tokens = tokenizeSegment(rawSegment);
  return tokens.some((tok) => NON_MENU_INTENT_TOKENS.has(tok));
}

function segmentHasMenuIndicator(rawSegment: string): boolean {
  const clean = normalizeSegment(rawSegment);
  if (!clean) return false;
  const tokens = clean.split(/[\s-_]+/).filter(Boolean);
  if (tokens.some((tok) => NON_MENU_INTENT_TOKENS.has(tok))) {
    return false;
  }
  if (MENU_EXACT_SEGMENTS.has(clean)) return true;
  return tokens.some((tok) => MENU_PATH_TOKENS.has(tok));
}

function hashHasMenuIndicator(rawHash: string): boolean {
  const clean = safeDecodeSegment(rawHash.replace(/^#/, '')).trim().toLowerCase();
  if (!clean) return false;
  const tokens = clean.split(/[\s-_/]+/).filter(Boolean);
  if (tokens.some((tok) => NON_MENU_INTENT_TOKENS.has(tok))) {
    return false;
  }
  if (MENU_EXACT_SEGMENTS.has(clean)) return true;
  return tokens.some((tok) => MENU_HASH_TOKENS.has(tok));
}

function classifyOrderingPlatformUrl(
  host: string,
  normalizedSegments: readonly string[],
  url: string,
): ResolvedCardLink | null {
  for (const domain of MERCHANT_SUBDOMAIN_ORDERING_PLATFORMS) {
    if (!hostMatches(host, domain)) continue;
    const sub = host === domain ? '' : host.slice(0, host.length - domain.length - 1);
    const subLabels = sub ? sub.split('.') : [];
    if (subLabels.some((label) => ORDERING_CORPORATE_SUBDOMAINS.has(label))) {
      return { url, label: 'Website', kind: 'website' };
    }
    if (
      normalizedSegments.some((seg) => ORDERING_CORPORATE_PATH_SEGMENTS.has(seg))
    ) {
      return { url, label: 'Website', kind: 'website' };
    }
    const isMerchantSubdomain = sub.length > 0 && sub !== 'www';
    if (isMerchantSubdomain) {
      return { url, label: 'Online Menu', kind: 'ordering' };
    }
    const hasRealStorefrontPath =
      normalizedSegments.length > 0 &&
      !normalizedSegments.every((seg) => LOCALE_SEGMENT_RE.test(seg));
    return hasRealStorefrontPath
      ? { url, label: 'Online Menu', kind: 'ordering' }
      : { url, label: 'Website', kind: 'website' };
  }

  for (const domain of SHARED_HOST_ORDERING_PLATFORMS) {
    if (!hostMatches(host, domain)) continue;
    const sub = host === domain ? '' : host.slice(0, host.length - domain.length - 1);
    const subLabels = sub ? sub.split('.') : [];
    if (subLabels.some((label) => ORDERING_CORPORATE_SUBDOMAINS.has(label))) {
      return { url, label: 'Website', kind: 'website' };
    }
    const hasRealStorefrontPath =
      normalizedSegments.length > 0 &&
      !normalizedSegments.every((seg) => LOCALE_SEGMENT_RE.test(seg));
    if (!hasRealStorefrontPath) {
      return { url, label: 'Website', kind: 'website' };
    }
    if (
      normalizedSegments.some((seg) => ORDERING_CORPORATE_PATH_SEGMENTS.has(seg))
    ) {
      return { url, label: 'Website', kind: 'website' };
    }
    return { url, label: 'Online Menu', kind: 'ordering' };
  }

  return null;
}

function isPlausibleExtensionlessPdfUrl(
  parsed: URL,
  host: string,
  pathname: string,
  rawSegments: readonly string[],
  normalizedSegments: readonly string[],
  leaf: string,
): boolean {
  if (rawSegments.length === 0) return false;
  // Reject explicit HTML/server-page or image file extensions
  if (PAGE_EXT_RE.test(pathname) || IMAGE_EXT_RE.test(pathname)) {
    return false;
  }
  // Reject bare locale roots (/en, /en/, /vi, /es, /zh, /en-us, etc.)
  if (
    normalizedSegments.length === 1 &&
    LOCALE_SEGMENT_RE.test(normalizedSegments[0])
  ) {
    return false;
  }
  // Reject non-menu parent sections, explicit non-menu leaves, and compound non-menu leaves
  if (
    normalizedSegments.some((seg) => NON_MENU_SECTION_SEGMENTS.has(seg)) ||
    EXPLICIT_NON_MENU_SEGMENTS.has(leaf) ||
    segmentHasNonMenuIntent(leaf)
  ) {
    return false;
  }
  // Document-hosting domains with a non-root path (e.g. drive.google.com/file/d/123/view)
  if (PDF_HOSTING_DOMAINS.some((domain) => hostMatches(host, domain))) {
    return true;
  }
  // Query hints indicating PDF download/format (e.g. ?format=pdf, ?type=pdf, ?file=menu.pdf)
  for (const [key, val] of parsed.searchParams.entries()) {
    const k = key.toLowerCase();
    const v = val.toLowerCase();
    if (
      v === 'pdf' ||
      v.endsWith('.pdf') ||
      (k === 'pdf' && v !== '0' && v !== 'false')
    ) {
      return true;
    }
  }
  // Path segment indicating a PDF/file/download/document endpoint or genuine extensionless menu slug
  const hasPdfEndpointToken = rawSegments.some((seg) =>
    tokenizeSegment(seg).some((tok) => PDF_ENDPOINT_TOKENS.has(tok)),
  );
  if (hasPdfEndpointToken) return true;
  return rawSegments.some((seg) => segmentHasMenuIndicator(seg));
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
    host.includes('..') ||
    isDisallowedPrivateHost(host)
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
    (path === '/maps' ||
      path.startsWith('/maps/') ||
      path === '/local/place' ||
      path.startsWith('/local/place/') ||
      path === '/local/places' ||
      path.startsWith('/local/places/'))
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

  const rawSegments = pathname.split('/').filter(Boolean);
  const normalizedSegments = rawSegments.map((seg) => normalizeSegment(seg));
  const leaf =
    normalizedSegments.length > 0
      ? normalizedSegments[normalizedSegments.length - 1]
      : '';

  // 3. Explicit `.pdf` pathname (always a PDF menu outside social/review hosts)
  const isPdfPath = /\.pdf$/i.test(pathname);
  if (isPdfPath) {
    return { url, label: 'Menu (PDF)', kind: 'menu' };
  }

  // 4. Known online ordering / delivery / digital menu platforms (checked BEFORE extensionless `pdf_menu` heuristic)
  const orderingClassification = classifyOrderingPlatformUrl(
    host,
    normalizedSegments,
    url,
  );
  if (orderingClassification) {
    return orderingClassification;
  }

  // 5. Extensionless `sourceType === 'pdf_menu'` heuristic (only on plausible PDF-serving endpoints)
  if (
    sourceType === 'pdf_menu' &&
    isPlausibleExtensionlessPdfUrl(
      parsed,
      host,
      pathname,
      rawSegments,
      normalizedSegments,
      leaf,
    )
  ) {
    return { url, label: 'Menu (PDF)', kind: 'menu' };
  }

  // 6. General / official restaurant URLs
  // Gate image URLs strictly behind OCR / menu_page sourceTypes BEFORE path-token matching
  if (IMAGE_EXT_RE.test(pathname)) {
    const imageLeaf = (pathname.split('/').pop() ?? '')
      .replace(IMAGE_EXT_RE, '')
      .toLowerCase();
    const imageLooksLikeMenu =
      /(?:^|[^a-z])menus?(?:$|[^a-z0-9])/.test(imageLeaf) ||
      /^menus?\d+$/.test(imageLeaf);
    if (
      imageLooksLikeMenu ||
      (sourceType !== null && IMAGE_MENU_SOURCE_TYPES.has(sourceType))
    ) {
      return { url, label: 'Menu', kind: 'menu' };
    }
    return { url, label: 'Website', kind: 'website' };
  }

  const hasMenuHash = hashHasMenuIndicator(hash);

  // Reject non-menu parent/ancestor sections anywhere in path (e.g. /blog/our-new-menu, /private-dining/dinner)
  if (normalizedSegments.some((seg) => NON_MENU_SECTION_SEGMENTS.has(seg))) {
    return { url, label: 'Website', kind: 'website' };
  }

  // Explicit non-menu leaf pages (e.g. /about, /contact, /locations, /privacy, /home)
  if (normalizedSegments.length > 0 && EXPLICIT_NON_MENU_SEGMENTS.has(leaf)) {
    if (HOME_SEGMENTS.has(leaf) && hasMenuHash) {
      return { url, label: 'Menu', kind: 'menu' };
    }
    return { url, label: 'Website', kind: 'website' };
  }

  // Compound non-menu leaf slugs (e.g. /about-our-menu, /order-gift-cards, /dinner-reservations)
  if (
    rawSegments.length > 0 &&
    segmentHasNonMenuIntent(rawSegments[rawSegments.length - 1])
  ) {
    return { url, label: 'Website', kind: 'website' };
  }

  // Root homepage without menu subdomain or menu hash -> always 'Website'
  if (rawSegments.length === 0) {
    if (MENU_SUBDOMAIN_RE.test(host) || hasMenuHash) {
      return { url, label: 'Menu', kind: 'menu' };
    }
    return { url, label: 'Website', kind: 'website' };
  }

  // Genuine menu indicators on official restaurant URLs
  if (
    MENU_SUBDOMAIN_RE.test(host) ||
    rawSegments.some((seg) => segmentHasMenuIndicator(seg)) ||
    hasMenuHash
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

  const primaryDishInheritsEvidenceSourceType =
    Boolean(primaryDish?.sourceUrl) &&
    (!restaurant.evidence.sourceUrl ||
      urlsReferToSameDestination(
        primaryDish?.sourceUrl,
        restaurant.evidence.sourceUrl,
      ));

  return resolveFirstCardLink(
    [
      {
        url: primaryDish?.sourceUrl,
        sourceType: primaryDishInheritsEvidenceSourceType
          ? restaurant.evidence.sourceType
          : undefined,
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
