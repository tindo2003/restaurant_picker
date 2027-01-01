import dns from 'node:dns/promises';
import net from 'node:net';
import * as cheerio from 'cheerio';
import pdfParse from 'pdf-parse';
import { config } from '../config.js';

export interface DiscoveredMenuMedia {
  url: string;
  bytes: Uint8Array;
  mediaKind: 'pdf' | 'png' | 'jpeg' | 'webp';
}

export interface FetchedMenuBundle {
  sourceUrl: string;
  sourceType: 'official_menu' | 'pdf_menu';
  extractedText: string;
  scannedMedia: DiscoveredMenuMedia | null;
}

const MENU_LINK_HINT =
  /\b(menu|food|order|dishes|specials|lunch|dinner|beyondmenu)\b/i;

// Stricter menu-image heuristic so decorative food/hero photos don't waste OCR calls
const IMAGE_MENU_HINT =
  /\b(menu[-_\s]?page|menu[-_\s]?scan|full[-_\s]?menu|lunch[-_\s]?menu|dinner[-_\s]?menu|food[-_\s]?menu|menu[-_]?\d+|menu\.(jpe?g|png|webp))\b/i;

const MAX_HTML_BYTES = 1_500_000;
const MAX_MEDIA_BYTES = 4_500_000;
const MAX_REDIRECTS = 3;

/**
 * Known JS-only SPAs, social profiles, and walled-garden delivery aggregators
 * where static HTML scraping yields empty shells or blocks bots.
 * Skipping them saves seconds per restaurant and routes them straight to
 * free Places reviews + live web grounding.
 */
const SKIP_SCRAPE_HOSTS = [
  'instagram.com',
  'facebook.com',
  'fb.com',
  'yelp.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
  'linktr.ee',
  'doordash.com',
  'ubereats.com',
  'grubhub.com',
  'order.online',
  'toasttab.com',
  'squareup.com',
  'square.site',
  'clover.com',
  'popmenu.com',
  'wixsite.com',
  'google.com',
  'goo.gl',
  'maps.app.goo.gl',
];

export function shouldSkipStaticScrape(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return SKIP_SCRAPE_HOSTS.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    );
  } catch {
    return true;
  }
}

function isPrivateOrReservedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / AWS IMDS
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
    const v4Mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4Mapped) return isPrivateOrReservedIp(v4Mapped[1]);
    return false;
  }
  return true;
}

export async function isSafePublicUrl(rawUrl: string): Promise<boolean> {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !hostname ||
      hostname === 'localhost' ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal')
    ) {
      return false;
    }
    if (net.isIP(hostname) !== 0) {
      return !isPrivateOrReservedIp(hostname);
    }
    const records = await dns.lookup(hostname, { all: true });
    if (records.length === 0) return false;
    return records.every((rec) => !isPrivateOrReservedIp(rec.address));
  } catch {
    return false;
  }
}

async function readStreamCapped(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return null;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

async function fetchWithTimeout(
  url: string,
  maxBytes: number,
  externalSignal?: AbortSignal,
): Promise<{ contentType: string; buffer: Buffer; finalUrl: string } | null> {
  if (externalSignal?.aborted) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.fetchTimeoutMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener('abort', onAbort, { once: true });

  try {
    let currentUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (controller.signal.aborted) return null;
      if (!(await isSafePublicUrl(currentUrl))) return null;

      const res = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; BayAreaDishFinder/1.0; +https://dishmap.app)',
          Accept:
            'text/html,application/pdf,image/png,image/jpeg,image/webp,*/*;q=0.8',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location || hop === MAX_REDIRECTS) return null;
        const nextUrl = resolveUrl(currentUrl, location);
        if (!nextUrl || shouldSkipStaticScrape(nextUrl)) return null;
        currentUrl = nextUrl;
        continue;
      }

      if (!res.ok) return null;

      const contentLength = Number.parseInt(
        res.headers.get('content-length') ?? '0',
        10,
      );
      if (contentLength > maxBytes) {
        await res.body?.cancel().catch(() => {});
        return null;
      }

      // Timeout stays active throughout the entire stream read
      const buffer = await readStreamCapped(res, maxBytes, controller.signal);
      if (!buffer) return null;

      return {
        contentType: (res.headers.get('content-type') ?? '').toLowerCase(),
        buffer,
        finalUrl: currentUrl,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

export function htmlToCleanText(html: string): {
  text: string;
  menuLinks: string[];
  menuImages: string[];
} {
  const $ = cheerio.load(html);
  const menuLinks: string[] = [];
  const menuImages: string[] = [];

  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') ?? '').trim();
    const label = $(el).text().trim();
    if (
      !href ||
      href.startsWith('#') ||
      href.startsWith('mailto:') ||
      href.startsWith('tel:')
    ) {
      return;
    }
    if (
      href.toLowerCase().endsWith('.pdf') ||
      MENU_LINK_HINT.test(href) ||
      MENU_LINK_HINT.test(label)
    ) {
      menuLinks.push(href);
    }
  });

  $('img[src]').each((_, el) => {
    const src = ($(el).attr('src') ?? '').trim();
    const alt = ($(el).attr('alt') ?? '').trim();
    if (!src || src.startsWith('data:')) return;
    if (IMAGE_MENU_HINT.test(src) || IMAGE_MENU_HINT.test(alt)) {
      menuImages.push(src);
    }
  });

  $('script, style, noscript, svg, iframe, footer').remove();

  // Preserve whitespace/newlines between block & table elements so adjacent menu items/prices never glue together
  $('br').replaceWith('\n');
  $('p, div, li, tr, h1, h2, h3, h4, h5, h6, section, article, dt, dd').each(
    (_, el) => {
      $(el).append('\n');
    },
  );
  $('td, th, span').each((_, el) => {
    $(el).append(' ');
  });

  const text = $('body')
    .text()
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text, menuLinks, menuImages };
}

function extractCharsetFromHeader(contentType?: string | null): string | null {
  if (!contentType) return null;
  const m = contentType.match(/charset\s*=\s*["']?([^"';\s]+)/i);
  return m?.[1]?.trim() || null;
}

function extractCharsetsFromHtmlMeta(bytes: Uint8Array): string[] {
  const headLen = Math.min(bytes.byteLength, 2048);
  let head = '';
  for (let i = 0; i < headLen; i++) {
    head += String.fromCharCode(bytes[i]);
  }

  const charsets: string[] = [];
  const metaTagRegex = /<meta\b([^>]*)>/gi;
  const attrRegex =
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

  for (const tagMatch of head.matchAll(metaTagRegex)) {
    const attrSource = tagMatch[1] ?? '';
    const attrs: Record<string, string> = {};
    for (const attrMatch of attrSource.matchAll(attrRegex)) {
      const key = attrMatch[1].toLowerCase();
      const val = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      if (!(key in attrs)) {
        attrs[key] = val;
      }
    }

    if (attrs['charset']) {
      const m = attrs['charset'].trim().match(/^([a-zA-Z0-9._-]+)/);
      if (m?.[1]) {
        charsets.push(m[1]);
        continue;
      }
    }

    if (
      attrs['http-equiv']?.trim().toLowerCase() === 'content-type' &&
      attrs['content']
    ) {
      const m = attrs['content'].match(/charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i);
      if (m?.[1]) {
        charsets.push(m[1]);
      }
    }
  }

  return charsets;
}

function detectBomCharset(bytes: Uint8Array): string | null {
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return 'utf-8';
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'utf-16le';
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'utf-16be';
  }
  return null;
}

/**
 * Decodes an HTML byte buffer using the byte-order mark, HTTP `Content-Type`
 * header, or `<meta charset>` / `<meta http-equiv="Content-Type">` tag in
 * priority order, falling through invalid/unsupported labels and defaulting
 * gracefully to UTF-8.
 */
export function decodeHtmlBuffer(
  buffer: Buffer | Uint8Array,
  contentType?: string | null,
): string {
  const bytes =
    buffer instanceof Uint8Array
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : new Uint8Array(buffer);

  const tryDecode = (label: string | null | undefined): string | null => {
    const normalized = label?.trim().toLowerCase();
    if (!normalized) return null;
    try {
      return new TextDecoder(normalized, { fatal: false }).decode(bytes);
    } catch {
      return null;
    }
  };

  const byBom = tryDecode(detectBomCharset(bytes));
  if (byBom !== null) return byBom;

  const byHeader = tryDecode(extractCharsetFromHeader(contentType));
  if (byHeader !== null) return byHeader;

  for (const metaCharset of extractCharsetsFromHtmlMeta(bytes)) {
    const byMeta = tryDecode(metaCharset);
    if (byMeta !== null) return byMeta;
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function resolveUrl(base: string, candidate: string): string | null {
  try {
    const u = new URL(candidate, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function detectImageKindFromBytes(
  buffer: Buffer,
  contentType: string,
  url: string,
): 'png' | 'jpeg' | 'webp' | null {
  // Sniff actual file magic bytes first (CDNs frequently serve WebP at .png/.jpg URLs)
  if (buffer.length >= 12) {
    if (
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50
    ) {
      return 'webp';
    }
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      return 'png';
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return 'jpeg';
    }
  }

  if (contentType.includes('image/webp')) return 'webp';
  if (contentType.includes('image/png')) return 'png';
  if (contentType.includes('image/jpeg') || contentType.includes('image/jpg'))
    return 'jpeg';
  if (/\.webp($|\?)/i.test(url)) return 'webp';
  if (/\.png($|\?)/i.test(url)) return 'png';
  if (/\.jpe?g($|\?)/i.test(url)) return 'jpeg';
  return null;
}

const SECONDARY_MENU_PENALTY =
  /\b(drink|drinks|beverage|beverages|cocktail|cocktails|wine|beer|bar[-_]?menu|dessert|desserts|catering|gift[-_]?card)\b/i;

const FOOD_MENU_BOOST =
  /\b(food[-_]?menu|main[-_]?menu|dinner[-_]?menu|lunch[-_]?menu|full[-_]?menu)\b/i;

function isPdfUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return url.toLowerCase().split('?')[0].endsWith('.pdf');
  }
}

function getRegistrableHost(rawUrl: string): string {
  try {
    const parts = new URL(rawUrl).hostname.toLowerCase().split('.').filter(Boolean);
    if (parts.length <= 2) return parts.join('.');
    return parts.slice(-2).join('.');
  } catch {
    return '';
  }
}

/**
 * Selects up to 2 highest-value menu sub-links from a restaurant homepage:
 * - Restricts HTML links to the same site so external press articles (e.g. NewsBreak) never hijack crawling
 * - Allows external CDN-hosted `.pdf` menu links
 * - Boosts food/PDF menus and deprioritizes drink/wine/dessert/catering pages
 */
export function selectMenuSubLinks(
  rootUrl: string,
  rawLinks: string[],
): string[] {
  const rootSite = getRegistrableHost(rootUrl);

  const score = (u: string): number => {
    let s = 0;
    if (isPdfUrl(u)) s += 4;
    if (FOOD_MENU_BOOST.test(u)) s += 3;
    if (/\/menu\b/i.test(u)) s += 2;
    else if (/menu/i.test(u)) s += 1;
    if (SECONDARY_MENU_PENALTY.test(u)) s -= 4;
    return s;
  };

  return Array.from(
    new Set(
      rawLinks
        .map((l) => resolveUrl(rootUrl, l))
        .filter((u): u is string => {
          if (u === null || u === rootUrl || shouldSkipStaticScrape(u)) {
            return false;
          }
          if (isPdfUrl(u)) return true;
          return rootSite.length > 0 && getRegistrableHost(u) === rootSite;
        }),
    ),
  )
    .sort((a, b) => score(b) - score(a))
    .slice(0, 2);
}

/**
 * Fetches a restaurant's website, up to 2 discovered menu pages (HTML or PDF) in parallel,
 * and up to 1 hop-2 PDF link discovered inside a `/Menu` sub-page.
 * Skips known JS-SPA/social domains, enforces SSRF IP validation and stream-capped reads,
 * and captures scanned PDF/image bytes for Bedrock Nova 2 Lite multimodal OCR.
 */
export async function fetchRestaurantMenu(
  websiteUri: string,
  signal?: AbortSignal,
): Promise<FetchedMenuBundle | null> {
  if (signal?.aborted || shouldSkipStaticScrape(websiteUri)) return null;

  const root = await fetchWithTimeout(websiteUri, MAX_HTML_BYTES, signal);
  if (!root || signal?.aborted) return null;

  if (root.contentType.includes('application/pdf') || isPdfUrl(root.finalUrl)) {
    return handlePdfBuffer(root.buffer, root.finalUrl);
  }

  const html = decodeHtmlBuffer(root.buffer, root.contentType);
  const { text: homeText, menuLinks, menuImages } = htmlToCleanText(html);

  const combinedTextParts: string[] = [];
  if (homeText) combinedTextParts.push(homeText.slice(0, 20000));

  let bestUrl = root.finalUrl;
  let hasSubPageUrl = false;
  let sourceType: 'official_menu' | 'pdf_menu' = 'official_menu';
  let scannedMedia: DiscoveredMenuMedia | null = null;
  const hop2PdfLinks: string[] = [];

  const uniqueResolvedLinks = selectMenuSubLinks(root.finalUrl, menuLinks);

  // Fetch discovered menu sub-links in parallel
  const subResponses = await Promise.all(
    uniqueResolvedLinks.map((link) =>
      fetchWithTimeout(link, MAX_MEDIA_BYTES, signal),
    ),
  );

  for (const sub of subResponses) {
    if (!sub || signal?.aborted) continue;

    if (sub.contentType.includes('application/pdf') || isPdfUrl(sub.finalUrl)) {
      const pdfBundle = await handlePdfBuffer(sub.buffer, sub.finalUrl);
      if (pdfBundle) {
        if (pdfBundle.extractedText.length > 100) {
          combinedTextParts.push(pdfBundle.extractedText.slice(0, 25000));
          bestUrl = pdfBundle.sourceUrl;
          hasSubPageUrl = true;
          sourceType = 'pdf_menu';
        }
        if (pdfBundle.scannedMedia && !scannedMedia) {
          scannedMedia = pdfBundle.scannedMedia;
        }
      }
    } else if (sub.contentType.includes('text/html')) {
      const parsed = htmlToCleanText(
        decodeHtmlBuffer(sub.buffer, sub.contentType),
      );
      if (parsed.text.length > 80) {
        combinedTextParts.push(parsed.text.slice(0, 25000));
        if (!hasSubPageUrl) {
          bestUrl = sub.finalUrl;
          hasSubPageUrl = true;
        }
      }
      // Collect hop-2 PDF links discovered inside a /Menu page (e.g. CDN-hosted menu PDFs)
      for (const link of parsed.menuLinks) {
        const resolved = resolveUrl(sub.finalUrl, link);
        if (
          resolved &&
          isPdfUrl(resolved) &&
          !uniqueResolvedLinks.includes(resolved) &&
          !hop2PdfLinks.includes(resolved)
        ) {
          hop2PdfLinks.push(resolved);
        }
      }
      if (!scannedMedia && parsed.menuImages.length > 0) {
        scannedMedia = await tryFetchMenuImage(
          sub.finalUrl,
          parsed.menuImages[0],
          signal,
        );
      }
    }
  }

  // Hop 2: follow at most 1 PDF menu discovered inside a /Menu HTML sub-page
  if (
    hop2PdfLinks.length > 0 &&
    sourceType !== 'pdf_menu' &&
    !signal?.aborted
  ) {
    const hop2Pdf = await fetchWithTimeout(
      hop2PdfLinks[0],
      MAX_MEDIA_BYTES,
      signal,
    );
    if (hop2Pdf && !signal?.aborted) {
      const pdfBundle = await handlePdfBuffer(hop2Pdf.buffer, hop2Pdf.finalUrl);
      if (pdfBundle) {
        if (pdfBundle.extractedText.length > 100) {
          combinedTextParts.push(pdfBundle.extractedText.slice(0, 25000));
          bestUrl = pdfBundle.sourceUrl;
          sourceType = 'pdf_menu';
        }
        if (pdfBundle.scannedMedia && !scannedMedia) {
          scannedMedia = pdfBundle.scannedMedia;
        }
      }
    }
  }

  if (!scannedMedia && menuImages.length > 0 && !signal?.aborted) {
    scannedMedia = await tryFetchMenuImage(
      root.finalUrl,
      menuImages[0],
      signal,
    );
  }

  return {
    sourceUrl: bestUrl,
    sourceType,
    extractedText: combinedTextParts.join('\n\n'),
    scannedMedia,
  };
}

async function handlePdfBuffer(
  buffer: Buffer,
  url: string,
): Promise<FetchedMenuBundle | null> {
  try {
    const parsed = await pdfParse(buffer);
    const extracted = (parsed.text ?? '').replace(/\s+/g, ' ').trim();
    const isScanned = extracted.length < 120;
    return {
      sourceUrl: url,
      sourceType: 'pdf_menu',
      extractedText: extracted,
      scannedMedia: isScanned
        ? { url, bytes: new Uint8Array(buffer), mediaKind: 'pdf' }
        : null,
    };
  } catch {
    return {
      sourceUrl: url,
      sourceType: 'pdf_menu',
      extractedText: '',
      scannedMedia: { url, bytes: new Uint8Array(buffer), mediaKind: 'pdf' },
    };
  }
}

async function tryFetchMenuImage(
  baseUrl: string,
  imgSrc: string,
  signal?: AbortSignal,
): Promise<DiscoveredMenuMedia | null> {
  const resolved = resolveUrl(baseUrl, imgSrc);
  if (!resolved) return null;
  const res = await fetchWithTimeout(resolved, MAX_MEDIA_BYTES, signal);
  if (!res) return null;
  const kind = detectImageKindFromBytes(
    res.buffer,
    res.contentType,
    res.finalUrl,
  );
  if (!kind) return null;
  // Ignore tiny icons/logos (< 35 KB)
  if (res.buffer.byteLength < 35_000) return null;
  return {
    url: res.finalUrl,
    bytes: new Uint8Array(res.buffer),
    mediaKind: kind,
  };
}
