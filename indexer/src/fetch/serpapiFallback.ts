import { config, getNycBoroughFromZip, resolveRestaurantState } from '../config.js';
import type { MenuStore } from '../db/store.js';
import type { BudgetTracker } from '../budget.js';
import { isSantaClaraCountyZip } from '../seed/filters.js';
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
  recoveredMapsPhotosOcr: number;
  skippedClosed: number;
  skippedNonFood: number;
  missed: number;
  rateLimited: number;
  errors: number;
  serpApiCalls: number;
  ocrPhotosProcessed: number;
  stoppedAtCallCap: boolean;
}

export const GOOGLE_MAPS_MENU_PHOTO_CATEGORY_ID = 'CgIYIQ';

interface SerpApiGoogleSearchPayload {
  error?: unknown;
  knowledge_graph?: {
    title?: unknown;
    address?: unknown;
    place_menu_token?: unknown;
    data_id?: unknown;
    menu?: unknown;
    website?: unknown;
  };
  local_results?: {
    places?: Array<{
      title?: unknown;
      address?: unknown;
      data_id?: unknown;
    }>;
  };
}

interface SerpApiGoogleMapsCandidate {
  title?: unknown;
  address?: unknown;
  data_id?: unknown;
  website?: unknown;
  type?: unknown;
  types?: unknown;
  open_state?: unknown;
  business_status?: unknown;
}

interface SerpApiGoogleMapsPayload {
  error?: unknown;
  place_results?: SerpApiGoogleMapsCandidate;
  local_results?: SerpApiGoogleMapsCandidate[];
}

interface SerpApiGoogleMapsPhotosPayload {
  error?: unknown;
  photos?: Array<{
    image?: unknown;
    thumbnail?: unknown;
  }>;
  categories?: Array<{
    id?: unknown;
    title?: unknown;
  }>;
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
  restaurant: Pick<RestaurantRecord, 'name' | 'city' | 'postal_code'> &
    Partial<Pick<RestaurantRecord, 'lat' | 'lng' | 'source'>>,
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

  // If KG address has a 5-digit ZIP and restaurant has a ZIP, reject out-of-county mismatches
  // while allowing adjacent Santa Clara County border ZIPs (e.g. San Jose 95129 vs Cupertino 95014)
  // and same-borough NYC ZIPs (e.g. Queens neighborhood border ZIPs).
  if (kgAddress && restaurant.city) {
    const kgNormAddr = normalizeText(kgAddress);
    const cityNorm = normalizeText(restaurant.city);
    const stateZipMatch = kgAddress.match(/\b[A-Z]{2}\s+(\d{5})(?:-\d{4})?\b/);
    const trailingZipMatch = kgAddress.match(
      /(?:,\s*|\s)(\d{5})(?:-\d{4})?(?:,?\s*(?:USA|US|United States))?\s*$/i,
    );
    const kgZip5 = stateZipMatch?.[1] ?? trailingZipMatch?.[1] ?? null;
    const restaurantZip5 = restaurant.postal_code?.trim().match(/^(\d{5})/)?.[1] ?? '';
    const sameZip = Boolean(
      kgZip5 && restaurantZip5 && kgZip5 === restaurantZip5,
    );
    const sameCity = cityNorm.length >= 3 && kgNormAddr.includes(cityNorm);
    const bothInScc = Boolean(
      kgZip5 &&
        isSantaClaraCountyZip(kgZip5) &&
        (!restaurant.postal_code || isSantaClaraCountyZip(restaurant.postal_code.slice(0, 5))),
    );
    const kgNycBorough = kgZip5 ? getNycBoroughFromZip(kgZip5) : null;
    const restaurantNycBorough = restaurantZip5 ? getNycBoroughFromZip(restaurantZip5) : null;
    const bothInNyc = Boolean(
      kgNycBorough &&
        (restaurantZip5
          ? restaurantNycBorough !== null && restaurantNycBorough === kgNycBorough
          : resolveRestaurantState(restaurant) === 'NY'),
    );
    if (kgZip5 && !sameZip && !sameCity && !bothInScc && !bothInNyc) {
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
  restaurant: Pick<RestaurantRecord, 'name' | 'address' | 'city' | 'postal_code'> &
    Partial<Pick<RestaurantRecord, 'lat' | 'lng' | 'source'>>,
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
  const stateCode = resolveRestaurantState(restaurant);
  const fallbackQuery = [
    restaurant.name,
    restaurant.address,
    restaurant.city,
    stateCode,
    restaurant.postal_code,
  ]
    .filter(Boolean)
    .join(' ');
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

export interface MatchedMapsPlace {
  dataId: string;
  title: string | null;
  address: string | null;
  website: string | null;
  primaryType: string | null;
  types: string[];
  permanentlyClosed: boolean;
  nonFood: boolean;
}

const FOOD_TYPE_ALLOW_RE =
  /\b(restaurant|cafe|coffee|bakery|bar|pub|grill|bistro|diner|taqueria|pizzeria|pizza|sushi|ramen|noodle|pho|bbq|barbecue|steakhouse|seafood|taco|burger|sandwich|deli|donut|doughnut|ice cream|gelato|dessert|boba|bubble tea|tea house|juice|smoothie|fast food|food court|food truck|caterer|buffet|izakaya|dim sum|dumpling|curry|kitchen|eatery|brewery|taproom|winery|patisserie|creperie|poke|wing|chicken|hot pot|shabu)\b/i;

const NON_FOOD_TYPE_BLOCK_RE =
  /\b(hardware store|department store|grocery store|supermarket|convenience store|movie theater|cinema|school|college|university|hospital|medical|clinic|pharmacy|drug store|gas station|fuel|gym|fitness|hotel|motel|lodging|liquor store|wine store|herbal|herb shop|church|temple|golf|stadium|bowling|car wash|auto|bank|office|apartment|community center|assisted living|nursing home|airport lounge)\b/i;

function isPermanentlyClosedMapsPlace(c: SerpApiGoogleMapsCandidate): boolean {
  const openState = asTrimmedString(c.open_state) ?? '';
  const bizStatus = asTrimmedString(c.business_status) ?? '';
  return (
    /permanently closed/i.test(openState) ||
    /CLOSED_PERMANENTLY/i.test(bizStatus)
  );
}

function isNonFoodMapsPlace(primaryType: string | null, types: string[]): boolean {
  const combined = [primaryType ?? '', ...types].join(' ').trim();
  if (!combined) return false;
  if (FOOD_TYPE_ALLOW_RE.test(combined)) return false;
  return NON_FOOD_TYPE_BLOCK_RE.test(combined);
}

/**
 * Extracts a matching Google Maps place (including data_id, closed status, and non-food classification).
 */
export function extractMatchingMapsPlace(
  restaurant: Pick<RestaurantRecord, 'name' | 'city' | 'postal_code'> &
    Partial<Pick<RestaurantRecord, 'lat' | 'lng' | 'source'>>,
  payload: SerpApiGoogleMapsPayload,
): MatchedMapsPlace | null {
  const candidates: SerpApiGoogleMapsCandidate[] = [];
  if (payload.place_results) candidates.push(payload.place_results);
  if (Array.isArray(payload.local_results)) candidates.push(...payload.local_results);

  for (const c of candidates) {
    const dataId = asTrimmedString(c.data_id);
    if (!dataId) continue;
    const title = asTrimmedString(c.title);
    const address = asTrimmedString(c.address);
    if (!isMatchingKnowledgeGraph(restaurant, title, address)) continue;
    const primaryType = asTrimmedString(c.type);
    const types = Array.isArray(c.types)
      ? c.types.map((t) => asTrimmedString(t)).filter((t): t is string => t !== null)
      : [];
    return {
      dataId,
      title,
      address,
      website: asHttpUrl(c.website),
      primaryType,
      types,
      permanentlyClosed: isPermanentlyClosedMapsPlace(c),
      nonFood: isNonFoodMapsPlace(primaryType, types),
    };
  }
  return null;
}

/**
 * Extracts a matching Google Maps data_id from a google_maps search payload.
 */
export function extractMatchingMapsDataId(
  restaurant: Pick<RestaurantRecord, 'name' | 'city' | 'postal_code'> &
    Partial<Pick<RestaurantRecord, 'lat' | 'lng' | 'source'>>,
  payload: SerpApiGoogleMapsPayload,
): string | null {
  const place = extractMatchingMapsPlace(restaurant, payload);
  if (!place || place.permanentlyClosed || place.nonFood) return null;
  return place.dataId;
}

/**
 * Opt-in, quota-capped Tier 4A + 4B SerpApi backfill for restaurants that had no crawlable
 * website, WAF blocks, robots blocks, or empty extractions:
 *  - `google_first` (default): Tier 4A Google Search (`place_menu_token`) -> Google Place Menu,
 *    then Tier 4B Google Maps (`data_id`) -> Google Maps Photos (`category_id=CgIYIQ`) -> Vision OCR.
 *  - `maps_first` (recommended at county scale): starts directly with Google Maps (1 call) to
 *    skip permanently closed / non-food places after 1 call, then fetches Google Maps Menu Photos
 *    (Call #2) -> Bedrock Vision OCR (max 2 SerpApi calls/restaurant).
 *
 * Saves recovered menus into `menu_snapshots` and queues the restaurant for `extract`
 * so FTS5 and dish schema stay completely unified.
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
    verifiedOnly?: boolean;
    strategy?: 'google_first' | 'maps_first';
    keepMedia?: boolean;
    enableMapsPhotosFallback?: boolean;
    restaurantIds?: number[];
    fetchImpl?: FetchLike;
    ocrPhotoImpl?: (
      restaurantId: number,
      photoUrls: string[],
      budget: BudgetTracker,
    ) => Promise<{ combinedText: string; photosOcrd: number }>;
    shouldStop?: () => boolean;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<SerpApiBackfillSummary> {
  const apiKey = (options.apiKey ?? config.serpApiKey).trim();
  const maxCalls = options.maxCalls ?? config.maxSerpApiCalls;
  const fetchImpl = options.fetchImpl ?? fetch;
  const keepMedia = options.keepMedia ?? config.keepMediaCache;
  const enableMapsPhotos = options.enableMapsPhotosFallback ?? true;
  const strategy = options.strategy ?? 'google_first';

  const summary: SerpApiBackfillSummary = {
    processed: 0,
    recoveredStructured: 0,
    recoveredPhotoOcr: 0,
    recoveredMapsPhotosOcr: 0,
    skippedClosed: 0,
    skippedNonFood: 0,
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

  const targets = store.getRestaurantsForStage('serpapi_backfill', {
    limit: options.limit,
    onlyGolden: options.onlyGolden,
    force: options.force,
    verifiedOnly: options.verifiedOnly,
    restaurantIds: options.restaurantIds,
  });

  if (targets.length === 0) return summary;

  const rateLimiter = new DomainRateLimiter(500);
  const robots = new RobotsCache();

  const ocrPhotosDefault = async (
    restaurantId: number,
    photoUrls: string[],
    tracker: BudgetTracker,
  ): Promise<{ combinedText: string; photosOcrd: number }> => {
    const transcripts: string[] = [];
    let photosOcrd = 0;

    for (const photoUrl of photoUrls.slice(0, 4)) {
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
          restaurantId,
          photoUrl,
          kind === 'jpeg' ? 'jpg' : kind,
          imgRes.buffer,
        );
        const ocr = await ocrImageFile(restaurantId, cachePath, kind, tracker, {
          keepMedia,
        });
        if (ocr.transcript.length >= 60) {
          photosOcrd++;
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

    return {
      combinedText: transcripts.join('\n\n').trim(),
      photosOcrd,
    };
  };

  const runPhotoOcr = options.ocrPhotoImpl ?? ocrPhotosDefault;

  const tryTier4BMapsMenuPhotos = async (
    r: RestaurantRecord,
    query: string,
    knownDataId: string | null,
    fallbackMapsUrl: string,
  ): Promise<'recovered' | 'rate_limited' | 'closed' | 'non_food' | 'missed'> => {
    if (!enableMapsPhotos) return 'missed';

    let dataId = knownDataId;
    if (!dataId) {
      // Need 2 remaining calls: google_maps + google_maps_photos
      if (summary.serpApiCalls + 2 > maxCalls) {
        return 'missed';
      }
      const mapsParams = new URLSearchParams({
        engine: 'google_maps',
        type: 'search',
        q: query,
        hl: 'en',
        gl: 'us',
        api_key: apiKey,
      });
      if (r.lat !== null && r.lng !== null) {
        mapsParams.set('ll', `@${r.lat.toFixed(5)},${r.lng.toFixed(5)},15z`);
      }
      const mapsUrl = `https://serpapi.com/search.json?${mapsParams.toString()}`;
      summary.serpApiCalls++;
      const mapsRes = await fetchJson<SerpApiGoogleMapsPayload>(mapsUrl, fetchImpl);
      if (mapsRes.status === 429 || mapsRes.status === 402) {
        summary.rateLimited++;
        return 'rate_limited';
      }
      if (mapsRes.status === 0 || !mapsRes.data) {
        return 'missed';
      }
      const mapsErr = asTrimmedString(mapsRes.data.error);
      if (mapsErr && /limit|credit|quota/i.test(mapsErr)) {
        summary.rateLimited++;
        return 'rate_limited';
      }
      const place = extractMatchingMapsPlace(r, mapsRes.data);
      if (!place) return 'missed';
      if (place.permanentlyClosed) {
        summary.skippedClosed++;
        store.updateRestaurantCrawlStatus(r.id, 'failed', 'permanently_closed');
        options.onProgress?.(
          `[serpapi:skip-closed] ${r.name} -> permanently closed on Google Maps (saved Call #2)`,
        );
        return 'closed';
      }
      if (place.nonFood) {
        summary.skippedNonFood++;
        store.updateRestaurantCrawlStatus(
          r.id,
          'failed',
          `non_restaurant_maps: ${place.primaryType ?? place.types[0] ?? 'non_food'}`,
        );
        options.onProgress?.(
          `[serpapi:skip-nonfood] ${r.name} -> ${place.primaryType ?? place.types[0]} (saved Call #2)`,
        );
        return 'non_food';
      }
      dataId = place.dataId;
    }

    if (summary.serpApiCalls + 1 > maxCalls) {
      return 'missed';
    }

    const photosUrl = `https://serpapi.com/search.json?${new URLSearchParams({
      engine: 'google_maps_photos',
      data_id: dataId,
      category_id: GOOGLE_MAPS_MENU_PHOTO_CATEGORY_ID,
      hl: 'en',
      api_key: apiKey,
    }).toString()}`;

    summary.serpApiCalls++;
    const photosRes = await fetchJson<SerpApiGoogleMapsPhotosPayload>(
      photosUrl,
      fetchImpl,
    );
    if (photosRes.status === 429 || photosRes.status === 402) {
      summary.rateLimited++;
      return 'rate_limited';
    }
    if (photosRes.status === 0 || !photosRes.data) {
      return 'missed';
    }
    const photosErr = asTrimmedString(photosRes.data.error);
    if (photosErr && /limit|credit|quota/i.test(photosErr)) {
      summary.rateLimited++;
      return 'rate_limited';
    }

    const photoUrls = (photosRes.data.photos ?? [])
      .map((p) => asHttpUrl(p.image) || asHttpUrl(p.thumbnail))
      .filter((u): u is string => u !== null)
      .slice(0, 4);

    if (photoUrls.length === 0) return 'missed';

    const ocrResult = await runPhotoOcr(r.id, photoUrls, budget);
    summary.ocrPhotosProcessed += ocrResult.photosOcrd;
    if (ocrResult.combinedText.length >= 80) {
      store.upsertSnapshot({
        restaurant_id: r.id,
        source_url: fallbackMapsUrl,
        source_type: r.source_type ?? 'official_site',
        fetch_tier: 'vision_ocr',
        raw_text: ocrResult.combinedText,
        content_hash: sha256(ocrResult.combinedText),
        page_count: ocrResult.photosOcrd,
      });
      store.updateRestaurantCrawlStatus(r.id, 'crawled', null);
      store.updateJob(r.id, 'crawl', 'done');
      store.updateJob(r.id, 'extract', 'pending');
      summary.recoveredMapsPhotosOcr++;
      options.onProgress?.(
        `[serpapi:tier4b-photos] ${r.name} -> ${ocrResult.photosOcrd} Google Maps Menu photo(s) transcribed`,
      );
      return 'recovered';
    }

    return 'missed';
  };

  try {
    for (const r of targets) {
      if (options.shouldStop?.()) break;
      // Each restaurant lookup needs at least 2 remaining SerpApi calls
      if (summary.serpApiCalls + 2 > maxCalls) {
        summary.stoppedAtCallCap = true;
        options.onProgress?.(
          `[serpapi:cap] Reached SerpApi call cap (${summary.serpApiCalls}/${maxCalls}).`,
        );
        break;
      }

      summary.processed++;
      const stateCode = resolveRestaurantState(r);
      const query = [r.name, r.address, r.city, stateCode, r.postal_code]
        .filter(Boolean)
        .join(' ');
      const fallbackMapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;

      if (strategy === 'maps_first') {
        const mapsOutcome = await tryTier4BMapsMenuPhotos(
          r,
          query,
          null,
          fallbackMapsUrl,
        );
        if (mapsOutcome === 'recovered' || mapsOutcome === 'closed' || mapsOutcome === 'non_food') {
          continue;
        }
        if (mapsOutcome === 'rate_limited') {
          options.onProgress?.(`[serpapi:rate-limited] Stopping SerpApi backfill (maps_first).`);
          break;
        }
        summary.missed++;
        store.updateRestaurantCrawlStatus(
          r.id,
          r.crawl_status === 'no_website' ? 'no_website' : 'failed',
          'serpapi_miss: no_maps_menu_photos',
        );
        options.onProgress?.(`[serpapi:miss] ${r.name} (no_maps_menu_photos)`);
        continue;
      }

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
      const kgDataId =
        asTrimmedString(kg?.data_id) ??
        asTrimmedString(
          searchRes.data.local_results?.places?.find((p) =>
            isMatchingKnowledgeGraph(
              r,
              asTrimmedString(p.title),
              asTrimmedString(p.address),
            ),
          )?.data_id,
        );

      const kgMatches = isMatchingKnowledgeGraph(r, kgTitle, kgAddress);

      // Tier 4A: Google Place Menu (when place_menu_token is available & KG matches)
      if (token && kgMatches) {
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

        if (menuRes.status > 0 && menuRes.data) {
          const parsed = parseSerpApiMenuPayload(r, kg, menuRes.data);
          if (parsed && parsed.itemCount > 0 && parsed.markdownText.length >= 80) {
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

          // Tier 4A photo-only fallback (menu.images attached to Google Place Menu)
          if (parsed && parsed.photoUrls.length > 0) {
            const ocrResult = await runPhotoOcr(r.id, parsed.photoUrls, budget);
            summary.ocrPhotosProcessed += ocrResult.photosOcrd;
            if (ocrResult.combinedText.length >= 80) {
              store.upsertSnapshot({
                restaurant_id: r.id,
                source_url: parsed.sourceUrl,
                source_type: r.source_type ?? 'official_site',
                fetch_tier: 'vision_ocr',
                raw_text: ocrResult.combinedText,
                content_hash: sha256(ocrResult.combinedText),
                page_count: ocrResult.photosOcrd,
              });
              store.updateRestaurantCrawlStatus(r.id, 'crawled', null);
              store.updateJob(r.id, 'crawl', 'done');
              store.updateJob(r.id, 'extract', 'pending');
              summary.recoveredPhotoOcr++;
              options.onProgress?.(
                `[serpapi:ocr-ok] ${r.name} -> ${ocrResult.photosOcrd} Google menu photo(s) transcribed`,
              );
              continue;
            }
          }
        }
      }

      // Tier 4B: Google Maps Menu Photos OCR (`category_id=CgIYIQ`) when Tier 4A missed/empty
      const tier4b = await tryTier4BMapsMenuPhotos(
        r,
        query,
        kgMatches ? kgDataId : null,
        fallbackMapsUrl,
      );
      if (tier4b === 'recovered' || tier4b === 'closed' || tier4b === 'non_food') {
        continue;
      }
      if (tier4b === 'rate_limited') {
        options.onProgress?.(`[serpapi:rate-limited] Stopping SerpApi backfill on Tier 4B.`);
        break;
      }

      summary.missed++;
      const missDetail = !token
        ? 'no_place_menu_token_or_maps_photos'
        : !kgMatches
          ? `kg_mismatch(${kgTitle})`
          : 'empty_google_place_menu_and_maps_photos';
      store.updateRestaurantCrawlStatus(
        r.id,
        r.crawl_status === 'no_website' ? 'no_website' : 'failed',
        `serpapi_miss: ${missDetail}`,
      );
      options.onProgress?.(`[serpapi:miss] ${r.name} (${missDetail})`);
    }
  } finally {
    closeVisionOcrClient();
  }

  return summary;
}
