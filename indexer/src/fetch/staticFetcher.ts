import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import pdfParse from 'pdf-parse';
import { config } from '../config.js';
import { sha256 } from '../utils/text.js';
import {
  DomainRateLimiter,
  RobotsCache,
  safeFetchBuffer,
} from './robots.js';

export type MediaKind = 'pdf' | 'jpeg' | 'png' | 'webp' | 'html' | 'unknown';

export interface StaticFetchOutcome {
  finalUrl: string;
  kind: MediaKind;
  html?: string;
  text: string;
  jsonLdMenuText?: string;
  needsPlaywright: boolean;
  needsVisionOcr: boolean;
  cachePath?: string;
  buffer?: Buffer;
  pageCount?: number;
}

/**
 * Magic-byte detection so CDNs serving WebP at .jpg/.png URLs or PDFs with
 * generic octet-stream headers are classified accurately.
 */
export function detectMediaKind(buffer: Buffer, contentType: string): MediaKind {
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'pdf';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'png';
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'jpeg';
  }
  if (contentType.includes('application/pdf')) return 'pdf';
  if (contentType.includes('image/webp')) return 'webp';
  if (contentType.includes('image/png')) return 'png';
  if (contentType.includes('image/jpeg') || contentType.includes('image/jpg')) {
    return 'jpeg';
  }
  if (
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml') ||
    contentType.includes('text/plain')
  ) {
    return 'html';
  }
  const head = buffer.subarray(0, 512).toString('utf8').trimStart();
  if (/^<!doctype\s+html|^<html/i.test(head)) return 'html';
  return 'unknown';
}

export function extractTextFromHtml(html: string): {
  text: string;
  jsonLdMenuText: string;
} {
  const $ = cheerio.load(html);

  // Harvest Schema.org Menu / MenuSection / MenuItem JSON-LD if present
  const jsonLdParts: string[] = [];
  $('script[type="application/ld+json"]').each((_i, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      collectJsonLdMenu(parsed, jsonLdParts);
    } catch {
      // Ignore malformed JSON-LD
    }
  });

  $('script, style, noscript, svg, iframe').remove();

  // Preserve visual boundaries between dish names, descriptions, and prices
  $('br, p, div, li, tr, h1, h2, h3, h4, h5, h6, section, article').each(
    (_i, el) => {
      $(el).append('\n');
    },
  );
  $('td, th, span, strong, b').each((_i, el) => {
    $(el).append(' ');
  });

  const rawText = ($('body').text() || $.root().text())
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text: rawText,
    jsonLdMenuText: jsonLdParts.join('\n').trim(),
  };
}

function collectJsonLdMenu(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdMenu(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  const typeVal = String(obj['@type'] ?? '').toLowerCase();
  if (typeVal.includes('menuitem')) {
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const desc =
      typeof obj.description === 'string' ? obj.description.trim() : '';
    const offers = obj.offers as Record<string, unknown> | undefined;
    const price = offers?.price ? `$${offers.price}` : '';
    if (name) {
      out.push([name, price, desc].filter(Boolean).join(' — '));
    }
  } else if (typeVal.includes('menusection') && typeof obj.name === 'string') {
    out.push(`\n## ${obj.name.trim()}`);
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      collectJsonLdMenu(val, out);
    }
  }
}

export function saveBinaryToCache(
  restaurantId: number,
  url: string,
  ext: string,
  buffer: Buffer,
): string {
  const dir = path.join(config.cacheDir, `r-${restaurantId}`);
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${sha256(url).slice(0, 16)}.${ext}`;
  const fullPath = path.join(dir, filename);
  fs.writeFileSync(fullPath, buffer);
  return fullPath;
}

const SPA_SHELL_SIGNALS = [
  /id=["'](?:root|app|__next|__nuxt)["']/i,
  /window\.__INITIAL_STATE__/i,
  /menufy/i,
  /mealkeyway|menusifu/i,
  /toasttab/i,
  /squareup|square\.site/i,
  /clover\.com/i,
  /wix-thunderbolt|wixstatic/i,
  /squarespace/i,
  /bentobox/i,
  /chownow/i,
  /popmenu/i,
  /order\.online/i,
  /spoton|spothopper/i,
  /olo\.com/i,
  /gloriafood/i,
  /beyondmenu/i,
  /upserve|touchbistro/i,
  /enable javascript to run this app/i,
];

const UNHYDRATED_SPA_TEXT_SIGNALS = [
  /COUNTRY_STATES_PROVINCE_TERRITORY/,
  /ENABLE_ROUND_DISH_TAX/,
  /IS_CHARGE_TAX/,
  /enable javascript to run this app/i,
  /you need to enable javascript/i,
];

export function looksLikeUnhydratedSpaText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return UNHYDRATED_SPA_TEXT_SIGNALS.some((re) => re.test(trimmed));
}

export function htmlLooksLikeSpaShell(html: string, cleanText: string): boolean {
  if (cleanText.length < 300) return true;
  if (looksLikeUnhydratedSpaText(cleanText)) return true;
  // Detect pages that render only boilerplate navigation with SPA markers and no prices
  const hasPrices = /\$\s*\d{1,3}(?:\.\d{2})?/.test(cleanText);
  if (!hasPrices && cleanText.length < 1500) {
    if (SPA_SHELL_SIGNALS.some((re) => re.test(html))) {
      return true;
    }
  }
  return false;
}

export async function fetchStatic(
  restaurantId: number,
  url: string,
  rateLimiter: DomainRateLimiter,
  robots: RobotsCache,
): Promise<StaticFetchOutcome> {
  const res = await safeFetchBuffer(url, {
    rateLimiter,
    robots,
    maxBytes: config.maxMediaBytes,
  });

  const kind = detectMediaKind(res.buffer, res.contentType);

  if (kind === 'pdf') {
    const cachePath = saveBinaryToCache(
      restaurantId,
      res.finalUrl,
      'pdf',
      res.buffer,
    );
    try {
      const parsed = await pdfParse(res.buffer);
      const cleaned = (parsed.text ?? '')
        .replace(/\r/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      const pageCount = parsed.numpages ?? 1;
      const charsPerPage = cleaned.length / Math.max(1, pageCount);
      const isScannedOrSparse = cleaned.length < 250 || charsPerPage < 80;
      return {
        finalUrl: res.finalUrl,
        kind: 'pdf',
        text: isScannedOrSparse ? '' : cleaned,
        needsPlaywright: false,
        needsVisionOcr: isScannedOrSparse,
        cachePath,
        buffer: res.buffer,
        pageCount,
      };
    } catch {
      return {
        finalUrl: res.finalUrl,
        kind: 'pdf',
        text: '',
        needsPlaywright: false,
        needsVisionOcr: true,
        cachePath,
        buffer: res.buffer,
      };
    }
  }

  if (kind === 'jpeg' || kind === 'png' || kind === 'webp') {
    if (res.buffer.length < config.minMenuImageBytes) {
      return {
        finalUrl: res.finalUrl,
        kind,
        text: '',
        needsPlaywright: false,
        needsVisionOcr: false,
      };
    }
    const cachePath = saveBinaryToCache(
      restaurantId,
      res.finalUrl,
      kind === 'jpeg' ? 'jpg' : kind,
      res.buffer,
    );
    return {
      finalUrl: res.finalUrl,
      kind,
      text: '',
      needsPlaywright: false,
      needsVisionOcr: true,
      cachePath,
      buffer: res.buffer,
      pageCount: 1,
    };
  }

  // HTML / text
  const html = res.buffer.toString('utf8');
  const { text, jsonLdMenuText } = extractTextFromHtml(html);
  const combinedText =
    jsonLdMenuText.length > 200
      ? `${jsonLdMenuText}\n\n---\n\n${text}`
      : text;

  return {
    finalUrl: res.finalUrl,
    kind: 'html',
    html,
    text: combinedText,
    jsonLdMenuText,
    needsPlaywright: htmlLooksLikeSpaShell(html, combinedText),
    needsVisionOcr: false,
  };
}
