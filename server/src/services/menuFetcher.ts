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
  /\b(menu|food|order|dishes|specials|lunch|dinner|toasttab|squareup|clover|chownow|beyondmenu|popmenu)\b/i;

const IMAGE_MENU_HINT = /\b(menu|food|dish|special|soup|noodle)\b/i;

const MAX_HTML_BYTES = 1_500_000;
const MAX_MEDIA_BYTES = 4_500_000;

async function fetchWithTimeout(
  url: string,
  maxBytes: number,
): Promise<{ contentType: string; buffer: Buffer; finalUrl: string } | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.fetchTimeoutMs);
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (compatible; BayAreaDishFinder/1.0; +http://localhost)',
        Accept: 'text/html,application/pdf,image/png,image/jpeg,image/webp,*/*;q=0.8',
      },
    });
    clearTimeout(timer);

    if (!res.ok) return null;

    const contentLength = Number.parseInt(
      res.headers.get('content-length') ?? '0',
      10,
    );
    if (contentLength > maxBytes) return null;

    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) return null;

    return {
      contentType: (res.headers.get('content-type') ?? '').toLowerCase(),
      buffer: Buffer.from(arrayBuffer),
      finalUrl: res.url || url,
    };
  } catch {
    return null;
  }
}

function htmlToCleanText(html: string): {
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
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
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
  const text = $('body')
    .text()
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text, menuLinks, menuImages };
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
    // WEBP: "RIFF" .... "WEBP"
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
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      return 'png';
    }
    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return 'jpeg';
    }
  }

  if (contentType.includes('image/webp')) return 'webp';
  if (contentType.includes('image/png')) return 'png';
  if (contentType.includes('image/jpeg') || contentType.includes('image/jpg')) return 'jpeg';
  if (/\.webp($|\?)/i.test(url)) return 'webp';
  if (/\.png($|\?)/i.test(url)) return 'png';
  if (/\.jpe?g($|\?)/i.test(url)) return 'jpeg';
  return null;
}

/**
 * Fetches a restaurant's website and up to 2 discovered menu pages (HTML or PDF).
 * Extracts text for free; if a PDF has negligible selectable text or a menu image is found,
 * captures raw bytes for AWS Bedrock Amazon Nova 2 Lite multimodal OCR.
 */
export async function fetchRestaurantMenu(
  websiteUri: string,
): Promise<FetchedMenuBundle | null> {
  const root = await fetchWithTimeout(websiteUri, MAX_HTML_BYTES);
  if (!root) return null;

  // Direct PDF website link
  if (root.contentType.includes('application/pdf') || root.finalUrl.toLowerCase().endsWith('.pdf')) {
    return handlePdfBuffer(root.buffer, root.finalUrl);
  }

  const html = root.buffer.toString('utf8');
  const { text: homeText, menuLinks, menuImages } = htmlToCleanText(html);

  const combinedTextParts: string[] = [];
  if (homeText) combinedTextParts.push(homeText.slice(0, 20000));

  let bestUrl = root.finalUrl;
  let sourceType: 'official_menu' | 'pdf_menu' = 'official_menu';
  let scannedMedia: DiscoveredMenuMedia | null = null;

  // Deduplicate and prioritize PDF / Toast / Square / /menu links
  const uniqueResolvedLinks = Array.from(
    new Set(
      menuLinks
        .map((l) => resolveUrl(root.finalUrl, l))
        .filter((u): u is string => Boolean(u) && u !== root.finalUrl),
    ),
  )
    .sort((a, b) => {
      const score = (u: string) =>
        (u.toLowerCase().endsWith('.pdf') ? 3 : 0) +
        (/toasttab|squareup|clover|chownow/i.test(u) ? 2 : 0) +
        (/\/menu/i.test(u) ? 2 : 0);
      return score(b) - score(a);
    })
    .slice(0, 2);

  for (const link of uniqueResolvedLinks) {
    const sub = await fetchWithTimeout(link, MAX_MEDIA_BYTES);
    if (!sub) continue;

    if (sub.contentType.includes('application/pdf') || sub.finalUrl.toLowerCase().endsWith('.pdf')) {
      const pdfBundle = await handlePdfBuffer(sub.buffer, sub.finalUrl);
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
    } else if (sub.contentType.includes('text/html')) {
      const parsed = htmlToCleanText(sub.buffer.toString('utf8'));
      if (parsed.text.length > 80) {
        combinedTextParts.push(parsed.text.slice(0, 25000));
        bestUrl = sub.finalUrl;
      }
      if (!scannedMedia && parsed.menuImages.length > 0) {
        scannedMedia = await tryFetchMenuImage(sub.finalUrl, parsed.menuImages[0]);
      }
    }
  }

  // Fallback: check if homepage itself had an obvious menu image
  if (!scannedMedia && menuImages.length > 0) {
    scannedMedia = await tryFetchMenuImage(root.finalUrl, menuImages[0]);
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
    // If pdf-parse fails, still hand raw PDF bytes to Bedrock Nova 2 Lite OCR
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
): Promise<DiscoveredMenuMedia | null> {
  const resolved = resolveUrl(baseUrl, imgSrc);
  if (!resolved) return null;
  const res = await fetchWithTimeout(resolved, MAX_MEDIA_BYTES);
  if (!res) return null;
  const kind = detectImageKindFromBytes(res.buffer, res.contentType, res.finalUrl);
  if (!kind) return null;
  // Ignore tiny icons/logos (< 25 KB)
  if (res.buffer.byteLength < 25_000) return null;
  return {
    url: res.finalUrl,
    bytes: new Uint8Array(res.buffer),
    mediaKind: kind,
  };
}
