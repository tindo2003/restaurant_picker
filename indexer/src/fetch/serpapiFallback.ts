import { config } from '../config.js';
import type { MenuStore } from '../db/store.js';
import type { BudgetTracker } from '../utils/budget.js';
import { normalizeText, sha256, tokenSimilarity } from '../utils/text.js';
import { DomainRateLimiter, RobotsCache, safeFetchBuffer } from './robots.js';
import { detectMediaKind, saveBinaryToCache } from './staticFetcher.js';
import { closeVisionOcrClient, ocrImageFile } from './visionOcr.js';
import type { RestaurantRecord } from '../types.js';

export type FetchLike = typeof fetch;

export interface SerpApiBackfillSummary {
  processed: number;
  recoveredStructured: number;
  recoveredPhotoOcr: number;
  missed: number;
  rateLimited: number;
  errors: number;
  serpApiCalls: number;
  ocrPhotosProcessed: number;
  stoppedAtCallCap: boolean;
}

interface SerpApiGoogleSearchPayload {
  error?: unknown;
  knowledge_graph?: {
    title?: unknown;
    address?: unknown;
    place_menu_token?: unknown;
    menu?: unknown;
    website?: unknown;
  };
}

interface SerpApiGooglePlaceMenuPayload {
  error?: unknown;
  place?: { name?: unknown };
  menu?: {
    link?: unknown;
    provider?: { name?: unknown };
    highlights?: Array<{
      title?: unknown;
      popular?: boolean;
      extracted_price?: number;
      price?: unknown;
    }>;
    categories?: Array<{
      title?: unknown;
      parent_title?: unknown;
      items?: Array<{
        title?: unknown;
        price?: unknown;
        extracted_price?: number;
        description?: unknown;
      }>;
    }>;
    other_items?: Array<{
      title?: unknown;
      description?: unknown;
    }>;
    images?: Array<{
      image?: unknown;
      thumbnail?: unknown;
    }>;
  };
}

function asTrimmedString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const t = val.trim();
  return t.length > 0 ? t : null;
}

export function asHttpUrl(val: unknown): string | null {
  const s = asTrimmedString(val);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function formatPrice(rawPrice: unknown, extractedPrice?: number): string | null {
  const str = asTrimmedString(rawPrice);
  if (str) return str;
  if (typeof extractedPrice === 'number' && Number.isFinite(extractedPrice) && extractedPrice > 0) {
    return `$${extractedPrice.toFixed(2)}`;
  }
  return null;
}

function isMatchingKnowledgeGraph(
  restaurant: Pick<RestaurantRecord, 'name' | 'city' | 'postal_code'>,
  kgTitle: string | null,
  kgAddress: string | null,
): boolean {
  if (!kgTitle) return true;
  const rNorm = normalizeText(restaurant.name);
  const kNorm = normalizeText(kgTitle);
  const sim = tokenSimilarity(restaurant.name, kgTitle);
  const substr =
    rNorm.length >= 4 &&
    kNorm.length >= 4 &&
    (kNorm.includes(rNorm) || rNorm.includes(kNorm));
  if (sim < 0.45 && !substr) {
    return false;
  }

  // If KG address has a 5-digit ZIP and restaurant has a ZIP, reject completely different cities
  if (kgAddress && restaurant.city) {
    const kgNormAddr = normalizeText(kgAddress);
    const cityNorm = normalizeText(restaurant.city);
    const zipMatch = kgAddress.match(/\b(\d{5})\b/);
    const sameZip = Boolean(
      zipMatch && restaurant.postal_code && zipMatch[1] === restaurant.postal_code.slice(0, 5),
    );
    const sameCity = cityNorm.length >= 3 && kgNormAddr.includes(cityNorm);
    if (zipMatch && !sameZip && !sameCity) {
      return false;
    }
  }
  return true;
}

export interface ParsedSerpApiMenu {
  sourceUrl: string;
  providerLabel: string;
  markdownText: string;
  itemCount: number;
  photoUrls: string[];
}

export function parseSerpApiMenuPayload(
  restaurant: Pick<RestaurantRecord, 'name' | 'address' | 'city' | 'postal_code'>,
  kg: SerpApiGoogleSearchPayload['knowledge_graph'],
  payload: SerpApiGooglePlaceMenuPayload,
): ParsedSerpApiMenu | null {
  const menuData = payload.menu;
  if (!menuData) return null;

  const lines: string[] = [];
  const seenNames = new Set<string>();
  let itemCount = 0;

  const formatLine = (
    name: string,
    price: string | null,
    desc: string | null,
  ): string => [name, price, desc].filter(Boolean).join(' — ');

  for (const cat of menuData.categories ?? []) {
    const catTitle =
      asTrimmedString(cat.title) || asTrimmedString(cat.parent_title);
    const catLines: string[] = [];
    for (const rawItem of cat.items ?? []) {
      const name = asTrimmedString(rawItem.title);
      if (!name) continue;
      const key = normalizeText(name);
      if (!key || seenNames.has(key)) continue;
      seenNames.add(key);
      const price = formatPrice(rawItem.price, rawItem.extracted_price);
      const desc = asTrimmedString(rawItem.description);
      catLines.push(formatLine(name, price, desc));
      itemCount++;
    }
    if (catLines.length > 0) {
      if (catTitle) lines.push(`\n## ${catTitle}`);
      lines.push(...catLines);
    }
  }

  const hlLines: string[] = [];
  for (const hl of menuData.highlights ?? []) {
    const name = asTrimmedString(hl.title);
    if (!name) continue;
    const key = normalizeText(name);
    if (!key || seenNames.has(key)) continue;
    seenNames.add(key);
    const price = formatPrice(hl.price, hl.extracted_price);
    hlLines.push(formatLine(name, price, null));
    itemCount++;
  }
  if (hlLines.length > 0) {
    lines.push('\n## Popular Highlights');
    lines.push(...hlLines);
  }

  const otherLines: string[] = [];
  for (const other of menuData.other_items ?? []) {
    const name = asTrimmedString(other.title);
    if (!name) continue;
    const key = normalizeText(name);
    if (!key || seenNames.has(key)) continue;
    seenNames.add(key);
    otherLines.push(formatLine(name, null, asTrimmedString(other.description)));
    itemCount++;
  }
  if (otherLines.length > 0) {
    lines.push('\n## Other Items');
    lines.push(...otherLines);
  }

  const photoUrls = (menuData.images ?? [])
    .map((img) => asHttpUrl(img.image) || asHttpUrl(img.thumbnail))
    .filter((u): u is string => u !== null)
    .slice(0, 4);

  if (itemCount === 0 && photoUrls.length === 0) {
    return null;
  }

  const providerOrg = asTrimmedString(menuData.provider?.name);
  const providerLabel = providerOrg
    ? `Google Menu (${providerOrg})`
    : 'Google Place Menu';

  const kgMenuObj =
    kg?.menu && typeof kg.menu === 'object'
      ? (kg.menu as Record<string, unknown>)
      : null;
  const kgMenuUrl =
    typeof kg?.menu === 'string'
      ? asHttpUrl(kg.menu)
      : asHttpUrl(kgMenuObj?.link);
  const fallbackQuery = `${restaurant.name} ${restaurant.address} ${restaurant.city} CA ${restaurant.postal_code}`.trim();
  const fallbackMapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fallbackQuery)}`;

  const sourceUrl =
    asHttpUrl(menuData.link) ||
    kgMenuUrl ||
    asHttpUrl(kg?.website) ||
    fallbackMapsUrl;

  return {
    sourceUrl,
    providerLabel,
    markdownText: lines.join('\n').trim(),
    itemCount,
    photoUrls,
  };
}

async function fetchJson<T>(
  url: string,
  fetchImpl: FetchLike,
): Promise<{ status: number; data: T | null }> {
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(config.serpApiTimeoutMs),
    });
    if (!res.ok) return { status: res.status, data: null };
    return { status: res.status, data: (await res.json()) as T };
  } catch {
    return { status: 0, data: null };
  }
}

/**
 * Opt-in, quota-capped Tier 4 SerpApi Google Place Menu backfill for restaurants
 * that had no crawlable website, WAF blocks, robots blocks, or empty extractions.
 *
 * Saves structured menu items as `fetch_tier = 'serpapi_google'` snapshots (or OCRs
 * Google menu photos as `'vision_ocr'` when structured items are absent) and queues
 * the restaurant for the standard `extract` stage so FTS5 and dish schema stay unified.
 */
export async function runSerpApiBackfillStage(
  store: MenuStore,
  budget: BudgetTracker,
  options: {
    apiKey?: string;
    maxCalls?: number;
    limit?: number;
    onlyGolden?: boolean;
    force?: boolean;
    keepMedia?: boolean;
    restaurantIds?: number[];
    fetchImpl?: FetchLike;
    shouldStop?: () => boolean;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<SerpApiBackfillSummary> {
  const apiKey = (options.apiKey ?? config.serpApiKey).trim();
  const maxCalls = options.maxCalls ?? config.maxSerpApiCalls;
  const fetchImpl = options.fetchImpl ?? fetch;
  const keepMedia = options.keepMedia ?? config.keepMediaCache;

  const summary: SerpApiBackfillSummary = {
    processed: 0,
    recoveredStructured: 0,
    recoveredPhotoOcr: 0,
    missed: 0,
    rateLimited: 0,
    errors: 0,
    serpApiCalls: 0,
    ocrPhotosProcessed: 0,
    stoppedAtCallCap: false,
  };

  if (!apiKey || maxCalls <= 0) {
    options.onProgress?.(
      !apiKey
        ? 'Skipping SerpApi backfill: SERPAPI_API_KEY is not configured.'
        : 'Skipping SerpApi backfill: maxSerpApiCalls is 0.',
    );
    return summary;
  }

  const targets = store.getRestaurantsForSerpApiBackfill({
    limit: options.limit,
    onlyGolden: options.onlyGolden,
    force: options.force,
    restaurantIds: options.restaurantIds,
  });

  if (targets.length === 0) return summary;

  const rateLimiter = new DomainRateLimiter(500);
  const robots = new RobotsCache();

  try {
    for (const r of targets) {
      if (options.shouldStop?.()) break;
      // Each restaurant lookup takes up to 2 SerpApi calls (google search + google_place_menu)
      if (summary.serpApiCalls + 2 > maxCalls) {
        summary.stoppedAtCallCap = true;
        options.onProgress?.(
          `[serpapi:cap] Reached SerpApi call cap (${summary.serpApiCalls}/${maxCalls}).`,
        );
        break;
      }

      summary.processed++;
      const query = [r.name, r.address, r.city, 'CA', r.postal_code]
        .filter(Boolean)
        .join(' ');
      const searchUrl = `https://serpapi.com/search.json?${new URLSearchParams({
        engine: 'google',
        q: query,
        hl: 'en',
        gl: 'us',
        api_key: apiKey,
      }).toString()}`;

      summary.serpApiCalls++;
      const searchRes = await fetchJson<SerpApiGoogleSearchPayload>(
        searchUrl,
        fetchImpl,
      );

      if (searchRes.status === 429 || searchRes.status === 402) {
        summary.rateLimited++;
        options.onProgress?.(
          `[serpapi:rate-limited] Stopping SerpApi backfill (HTTP ${searchRes.status}).`,
        );
        break;
      }
      if (searchRes.status === 0 || !searchRes.data) {
        summary.errors++;
        continue;
      }
      const searchErr = asTrimmedString(searchRes.data.error);
      if (searchErr && /limit|credit|quota/i.test(searchErr)) {
        summary.rateLimited++;
        options.onProgress?.(`[serpapi:quota] ${searchErr}`);
        break;
      }

      const kg = searchRes.data.knowledge_graph;
      const token = asTrimmedString(kg?.place_menu_token);
      const kgTitle = asTrimmedString(kg?.title);
      const kgAddress = asTrimmedString(kg?.address);

      if (!token || !isMatchingKnowledgeGraph(r, kgTitle, kgAddress)) {
        summary.missed++;
        store.updateRestaurantCrawlStatus(
          r.id,
          r.crawl_status === 'no_website' ? 'no_website' : 'failed',
          `serpapi_miss: ${!token ? 'no_place_menu_token' : `kg_mismatch(${kgTitle})`}`,
        );
        options.onProgress?.(`[serpapi:miss] ${r.name}`);
        continue;
      }

      const menuUrl = `https://serpapi.com/search.json?${new URLSearchParams({
        engine: 'google_place_menu',
        place_menu_token: token,
        hl: 'en',
        gl: 'us',
        api_key: apiKey,
      }).toString()}`;

      summary.serpApiCalls++;
      const menuRes = await fetchJson<SerpApiGooglePlaceMenuPayload>(
        menuUrl,
        fetchImpl,
      );

      if (menuRes.status === 429 || menuRes.status === 402) {
        summary.rateLimited++;
        break;
      }
      if (menuRes.status === 0 || !menuRes.data) {
        summary.errors++;
        continue;
      }

      const parsed = parseSerpApiMenuPayload(r, kg, menuRes.data);
      if (!parsed) {
        summary.missed++;
        store.updateRestaurantCrawlStatus(
          r.id,
          r.crawl_status === 'no_website' ? 'no_website' : 'failed',
          'serpapi_miss: empty_google_place_menu',
        );
        options.onProgress?.(`[serpapi:miss] ${r.name} (empty menu payload)`);
        continue;
      }

      if (parsed.itemCount > 0 && parsed.markdownText.length >= 80) {
        store.upsertSnapshot({
          restaurant_id: r.id,
          source_url: parsed.sourceUrl,
          source_type: r.source_type ?? 'official_site',
          fetch_tier: 'serpapi_google',
          raw_text: parsed.markdownText,
          content_hash: sha256(parsed.markdownText),
          page_count: 1,
        });
        store.updateRestaurantCrawlStatus(r.id, 'crawled', null);
        store.updateJob(r.id, 'crawl', 'done');
        store.updateJob(r.id, 'extract', 'pending');
        summary.recoveredStructured++;
        options.onProgress?.(
          `[serpapi:ok] ${r.name} -> ${parsed.itemCount} items (${parsed.providerLabel})`,
        );
        continue;
      }

      // Photo-only fallback: OCR up to 4 Google menu photos via Bedrock Nova 2 Lite
      if (parsed.photoUrls.length > 0) {
        const transcripts: string[] = [];
        let photosOcrd = 0;

        for (const photoUrl of parsed.photoUrls.slice(0, 4)) {
          if (options.shouldStop?.()) break;
          try {
            const imgRes = await safeFetchBuffer(photoUrl, {
              rateLimiter,
              robots,
              maxBytes: config.bedrockInlineMediaCapBytes,
              skipRobots: true,
            });
            const kind = detectMediaKind(imgRes.buffer, imgRes.contentType);
            if (kind !== 'jpeg' && kind !== 'png' && kind !== 'webp') continue;
            const cachePath = saveBinaryToCache(
              r.id,
              photoUrl,
              kind === 'jpeg' ? 'jpg' : kind,
              imgRes.buffer,
            );
            const ocr = await ocrImageFile(r.id, cachePath, kind, budget, {
              keepMedia,
            });
            if (ocr.transcript.length >= 60) {
              photosOcrd++;
              summary.ocrPhotosProcessed++;
              transcripts.push(
                `--- GOOGLE MENU PHOTO ${photosOcrd} ---\n${ocr.transcript}`,
              );
            }
          } catch (err) {
            if (err instanceof Error && err.name === 'BudgetCapError') {
              throw err;
            }
          }
        }

        const combinedOcr = transcripts.join('\n\n').trim();
        if (combinedOcr.length >= 80) {
          store.upsertSnapshot({
            restaurant_id: r.id,
            source_url: parsed.sourceUrl,
            source_type: r.source_type ?? 'official_site',
            fetch_tier: 'vision_ocr',
            raw_text: combinedOcr,
            content_hash: sha256(combinedOcr),
            page_count: photosOcrd,
          });
          store.updateRestaurantCrawlStatus(r.id, 'crawled', null);
          store.updateJob(r.id, 'crawl', 'done');
          store.updateJob(r.id, 'extract', 'pending');
          summary.recoveredPhotoOcr++;
          options.onProgress?.(
            `[serpapi:ocr-ok] ${r.name} -> ${photosOcrd} Google menu photo(s) transcribed`,
          );
          continue;
        }
      }

      summary.missed++;
      store.updateRestaurantCrawlStatus(
        r.id,
        r.crawl_status === 'no_website' ? 'no_website' : 'failed',
        'serpapi_miss: no_extractable_items_or_photos',
      );
      options.onProgress?.(`[serpapi:miss] ${r.name} (no items/OCR yield)`);
    }
  } finally {
    closeVisionOcrClient();
  }

  return summary;
}
