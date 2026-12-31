import {
  config,
  getNycBoroughForPreset,
  isNycFiveBoroughZip,
  isNycRegionPreset,
  isPointInNycFiveBoroughs,
  isPointInPolygon,
  OVERTURE_REGION_POLYGONS,
  OVERTURE_REGION_PRESETS,
  type BboxSpec,
  type GeoPolygon,
  type NycBorough,
  type OvertureRegionPreset,
} from '../config.js';
import type { MenuStore } from '../db/store.js';
import {
  hostPriority,
  isCrawlableSourceType,
} from '../discover/hostPolicy.js';
import {
  isOvertureFoodCategory,
  loadOvertureFoodPlacesForSeed,
  pickBestUrlsFromCandidates,
  type OvertureSeedPlace,
} from '../discover/overture.js';
import type { HostSourceType, WebsiteSource } from '../types.js';
import { haversineMeters, normalizeText, tokenSimilarity } from '../utils/text.js';
import {
  cleanPostalCode,
  dedupeCleanRestaurants75m,
  isNationalFastFoodChain,
  isNonRestaurantName,
  isOrangeCountyZip,
  normalizeCityName,
  sampleStratifiedCanary,
  VALID_ORANGE_COUNTY_CITIES,
  type CleanSeedRestaurant,
} from './filters.js';
import {
  LA_COUNTY_GOLDEN_SEED_RESTAURANTS,
  NYC_GOLDEN_SEED_RESTAURANTS,
  ORANGE_COUNTY_GOLDEN_SEED_RESTAURANTS,
  SF_GOLDEN_SEED_RESTAURANTS,
  type GoldenSeedRestaurant,
} from './golden.js';

export interface CleanOvertureSeedRestaurant extends CleanSeedRestaurant {
  overture_id: string;
  basic_category: string | null;
  taxonomy_primary: string | null;
  confidence: number;
  website_url: string | null;
  website_source: WebsiteSource | null;
  source_type: HostSourceType | null;
  fallback_url: string | null;
}

export interface FilterOvertureOptions {
  /** Optional Overture region preset (enables county/borough polygon & city/ZIP boundary guards). */
  region?: OvertureRegionPreset | 'custom_bbox';
  /** Keep top ~30 national fast-food/coffee chains (default: false — exclude them). */
  includeNationalChains?: boolean;
  /** Minimum Overture place confidence score (default: 0.75). */
  minConfidence?: number;
  /** Optional city filter (normalized uppercase, e.g. SAN FRANCISCO). */
  city?: string;
  /** Optional 5-digit ZIP filter. */
  zip?: string;
  /** Optional explicit [lng, lat] boundary polygon to clip cross-county rectangular bbox bleed. */
  polygon?: GeoPolygon;
}

export interface FilterOvertureResult {
  accepted: CleanOvertureSeedRestaurant[];
  rawCount: number;
  filteredNonOpenOrLowConf: number;
  filteredNonFoodCategory: number;
  filteredOutOfPolygon: number;
  filteredBoundary: number;
  filteredGeoOrFilter: number;
  filteredNonRestaurantName: number;
  nationalChainsExcluded: number;
  dedupedCount: number;
  withCrawlableWebsiteCount: number;
  withMarketplaceFallbackOnlyCount: number;
  withoutAnyUrlCount: number;
  bySourceType: Record<string, number>;
  byBasicCategory: Record<string, number>;
  byCity: Record<string, number>;
}

export interface OvertureSeedSummary {
  source: 'overture';
  region: OvertureRegionPreset | 'custom_bbox';
  bbox: BboxSpec;
  minConfidence: number;
  rawFetched: number;
  filteredNonOpenOrLowConf: number;
  filteredNonFoodCategory: number;
  filteredOutOfPolygon: number;
  filteredBoundary: number;
  filteredGeoOrFilter: number;
  filteredNonRestaurantName: number;
  nationalChainsExcluded: number;
  deduped: number;
  eligiblePool: number;
  seeded: number;
  goldenMerged: number;
  goldenUpserted: number;
  withCrawlableWebsite: number;
  crawlableWebsitePct: number;
  withMarketplaceFallbackOnly: number;
  withoutAnyUrl: number;
  bySourceType: Record<string, number>;
  byBasicCategory: Record<string, number>;
  byCity: Record<string, number>;
}

function looksLikeLegalEntityName(name: string): boolean {
  const trimmed = name.trim();
  return (
    /(?:,|\s)\s*(?:llc\.?|l\.l\.c\.?|inc\.?|corp\.?|corporation|ltd\.?|l\.p\.?|lp|l\.l\.p\.?|llp\.?|pllc\.?|p\.c\.?|pc|holdings?|enterprises?|ventures?|investments?)\s*$/i.test(
      trimmed,
    ) ||
    /\b(?:d\/b\/a|d\.b\.a\.?|dba)\s+\S/i.test(trimmed) ||
    /\b(?:llc\.?|l\.l\.c\.?|inc\.?|corp\.?|corporation|ltd\.?)\s+(?:dba\b|d\.b\.a\.?(?=\s|$))/i.test(
      trimmed,
    )
  );
}

/**
 * Filters ticketed theme-park, airport airside, and stadium-interior dining POIs
 * whose names look like ordinary restaurants (e.g. Disneyland/DCA in-park stands,
 * Knott's Berry Farm in-park stands, SNA terminal concessions, Angel Stadium/Honda Center).
 * Preserves public-access promenades (Downtown Disney District, Mrs. Knott's).
 */
function isTicketedOrRestrictedVenuePlace(place: OvertureSeedPlace): boolean {
  const websites = place.websites ?? [];
  const address = (place.address ?? '').trim();
  const name = (place.name ?? '').trim();
  const cityUpper = (place.city ?? '').trim().toUpperCase();

  // Preserve free public Downtown Disney District promenade (1530-1590 S Disneyland Dr & Napolini)
  const isDowntownDisney =
    /\bdowntown\s+disney\b/i.test(name) ||
    /\bdowntown\s+disney\b/i.test(address) ||
    /\bnapolini\b/i.test(name) ||
    websites.some((raw) =>
      /(?:\/downtown-disney(?:-district)?(?:\/|$|\?)|(?:^|\/\/)(?:www\.)?naplesristorante\.com(?:\/|$|\?))/i.test(
        raw.trim(),
      ),
    );

  // 1. Disneyland Park / Disney California Adventure ticketed in-park dining
  if (!isDowntownDisney) {
    if (
      websites.some((raw) => {
        const trimmed = raw.trim();
        return (
          /(?:^|\/\/)(?:www\.)?disneyland\.disney\.go\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:dining|shops)\/(?:disneyland|disney-california-adventure)(?:\/|$|\?)|disneys?-california-adventure(?:\/|$|\?)|dining\/churros(?:\/|$|\?))/i.test(
            trimmed,
          ) ||
          /(?:^|\/\/)(?:www\.)?(?:disneyland\.com|disneyparks\.disney\.go\.com|disneylandclub33\.com|21royaldisneyland\.com|thewaltdisneycompany\.com)(?:\/|$|\?)/i.test(
            trimmed,
          )
        );
      })
    ) {
      return true;
    }

    if (
      /\b1313\s+(?:s\.?\s+)?(?:harbor\s+blvd\.?|disneyland\s+dr(?:ive)?\.?)\b/i.test(
        address,
      ) ||
      /\b(?:disney\s+california\s+adventure|disneyland\s+park|frontierland|tomorrowland|fantasyland|adventureland|new\s+orleans\s+square|cars\s+land|pixar\s+pier|critter\s+country|bayou\s+country|toontown|avengers\s+campus|galaxy'?s\s+edge|hollywood\s+land|grizzly\s+peak|san\s+fransokyo\s+square)\b/i.test(
        address,
      ) ||
      ((cityUpper === 'ANAHEIM' || cityUpper === '') &&
        /\b(?:buena\s+vista\s+street|carthay\s+circle)\b/i.test(address))
    ) {
      return true;
    }
  }

  // 2. Knott's Berry Farm ticketed in-park stands at 8039 Beach Blvd (preserves Mrs. Knott's outside the gate)
  if (
    !/\bmrs?\.?\s*knott/i.test(name) &&
    (/\bknott'?s\s+berry\s+farm\b/i.test(address) ||
      (/\b8039\s+beach\s+blvd\b/i.test(address) &&
        websites.some((raw) =>
          /(?:^|\/\/)(?:www\.)?(?:knotts\.com|statigr\.am\/knottsberryfarm)\b/i.test(
            raw.trim(),
          ),
        )))
  ) {
    return true;
  }

  // 3. John Wayne Airport (SNA) post-security terminal concessions (18601 Airport Way / JWA Roadway)
  if (
    /\b(?:18601\s+(?:n\.?\s+)?(?:airport\s+way|jwa\s+roadway)|john\s+wayne\s+airport|btwn\s+terminal\s+[a-z]|terminal\s+[abc]\s+food\s+court)\b/i.test(
      address,
    )
  ) {
    return true;
  }

  // 4. Angel Stadium (2000 E Gene Autry Way) & Honda Center (2695 E Katella Ave) ticketed in-venue concessions
  if (
    /\b2000\s+(?:e\.?\s+)?gene\s+autry\s+way\b/i.test(address) ||
    /\b2695\s+(?:e\.?\s+)?katella\s+ave(?:nue)?\.?\b/i.test(address) ||
    websites.some((raw) =>
      /(?:^|\/\/)(?:www\.)?angelsbaseball\.com(?:\/|$|\?)/i.test(raw.trim()),
    )
  ) {
    return true;
  }

  return false;
}

function normalizePhone10(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  return digits.length === 10 ? digits : null;
}

/**
 * 3-layer NYC 5-borough boundary guard preventing NJ (Jersey City/Hoboken/Newark/Fort Lee/Weehawken),
 * Westchester County (Yonkers/Mount Vernon/New Rochelle), and Nassau County (Great Neck/Elmont/
 * Valley Stream/New Hyde Park) bleed while preserving all 40+ Queens neighborhood postal cities
 * (Flushing, Astoria, Jackson Heights, LIC, etc.):
 *   Layer 1: addresses[1].region must be 'NY' (or blank when missing).
 *   Layer 2: When a 5-digit ZIP is present, require an NYC 5-borough (or target borough) ZIP.
 *   Layer 3: When ZIP is missing/malformed, require the coordinate to lie inside the 5-borough polygon.
 */
export function passesNycThreeLayerBoundary(
  place: Pick<OvertureSeedPlace, 'region' | 'lat' | 'lng'>,
  postalCode: string,
  borough?: NycBorough,
): boolean {
  const normRegion = (place.region ?? '')
    .trim()
    .toUpperCase()
    .replace(/^US-/, '');
  if (normRegion && normRegion !== 'NY') {
    return false;
  }
  if (/^\d{5}$/.test(postalCode)) {
    return isNycFiveBoroughZip(postalCode, borough);
  }
  return isPointInNycFiveBoroughs(place.lat, place.lng, borough);
}

/**
 * Enforces county/borough boundary clipping for non-rectangular regional presets
 * (`nyc*`, `orange_county`, `la_county`, `la_core`, etc.) so neighboring metros do not bleed
 * into a regional shard.
 */
export function matchesOvertureRegionBoundary(
  place: Pick<OvertureSeedPlace, 'lat' | 'lng' | 'region'>,
  normalizedCity: string,
  postalCode: string,
  region?: OvertureRegionPreset | 'custom_bbox',
): boolean {
  if (!region || region === 'custom_bbox') return true;
  if (isNycRegionPreset(region)) {
    return passesNycThreeLayerBoundary(
      place,
      postalCode,
      getNycBoroughForPreset(region),
    );
  }
  if (region === 'orange_county') {
    const state = (place.region ?? '')
      .trim()
      .toUpperCase()
      .replace(/^US-/, '');
    if (state && state !== 'CA' && state !== 'CALIFORNIA') {
      return false;
    }
    const hasFiveDigitZip = /^\d{5}$/.test(postalCode);
    if (hasFiveDigitZip && !isOrangeCountyZip(postalCode)) {
      return false;
    }
    if (normalizedCity) {
      return VALID_ORANGE_COUNTY_CITIES.has(normalizedCity);
    }
    if (hasFiveDigitZip) {
      return true;
    }
    const polygon = OVERTURE_REGION_POLYGONS.orange_county;
    return polygon ? isPointInPolygon(place.lat, place.lng, polygon) : true;
  }
  const polygon = OVERTURE_REGION_POLYGONS[region];
  if (polygon) {
    return isPointInPolygon(place.lat, place.lng, polygon);
  }
  return true;
}

function websiteRank(r: CleanOvertureSeedRestaurant): number {
  if (r.website_url && r.source_type) {
    return 10 + hostPriority(r.source_type);
  }
  if (r.fallback_url) return 1;
  return 0;
}

const ORDERING_STORE_QUERY_KEYS = new Set([
  'id',
  'rid',
  'sid',
  'bid',
  'guid',
  'slug',
  'loc',
  'location',
  'location_id',
  'locationid',
  'restaurant',
  'restaurant_id',
  'restaurantid',
  'store',
  'store_id',
  'storeid',
  'merchant',
  'merchant_id',
  'merchantid',
  'shop',
  'shop_id',
  'venue',
  'venue_id',
  'branch',
  'branch_id',
  'outlet',
]);

function normalizeOriginPathKey(
  url: string | null,
  preserveStoreQuery = false,
): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const cleanPath = u.pathname.replace(/\/+$/, '').toLowerCase();
    if (!preserveStoreQuery || !u.search) {
      return `${host}${cleanPath}`;
    }
    const storeParams: Array<[string, string]> = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lowerK = k.toLowerCase();
      if (ORDERING_STORE_QUERY_KEYS.has(lowerK) && v.trim()) {
        storeParams.push([lowerK, v.trim().toLowerCase()]);
      }
    }
    if (storeParams.length === 0) {
      return `${host}${cleanPath}`;
    }
    storeParams.sort(([aK, aV], [bK, bV]) =>
      aK === bK ? aV.localeCompare(bV) : aK.localeCompare(bK),
    );
    const qs = storeParams.map(([k, v]) => `${k}=${v}`).join('&');
    return `${host}${cleanPath}?${qs}`;
  } catch {
    return null;
  }
}

function normalizedHostAndPath(
  url: string | null,
): { host: string; path: string } | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return {
      host: u.hostname.toLowerCase().replace(/^www\./, ''),
      path: u.pathname.replace(/\/+$/, '').toLowerCase(),
    };
  } catch {
    return null;
  }
}

function isRootOrGenericSitePath(path: string): boolean {
  return (
    path === '' ||
    /^\/(?:home|index(?:\.html?)?|menu|menus|about|contact|order|ordering|dining|welcome|en|us)(?:\/|$)/i.test(
      path,
    )
  );
}

/**
 * Pure filtering, website extraction, and 75m deduplication for Overture Maps Places seed rows.
 * Carries usable crawlable URLs from Overture `websites[]` directly into `website_url` so
 * Stage 2 (`resolve`) skips unnecessary `nova_grounding` calls, while keeping social/marketplace
 * links strictly in passive `fallback_url`.
 */
export function filterAndDedupeOverturePlaces(
  places: OvertureSeedPlace[],
  options: FilterOvertureOptions = {},
): FilterOvertureResult {
  const includeNationalChains = options.includeNationalChains ?? false;
  const minConfidence = options.minConfidence ?? config.overtureSeedMinConfidence;
  const filterCity = options.city ? normalizeCityName(options.city, '') : '';
  const filterZip = options.zip ? cleanPostalCode(options.zip) : '';
  const explicitPolygon =
    options.polygon && options.polygon.length >= 3 ? options.polygon : undefined;
  const region =
    options.region && options.region !== 'custom_bbox'
      ? options.region
      : undefined;
  const enforceNycBoundary = isNycRegionPreset(region);
  const nycBorough = getNycBoroughForPreset(region);

  let filteredNonOpenOrLowConf = 0;
  let filteredNonFoodCategory = 0;
  let filteredOutOfPolygon = 0;
  let filteredBoundary = 0;
  let filteredGeoOrFilter = 0;
  let filteredNonRestaurantName = 0;
  let nationalChainsExcluded = 0;

  const candidates: CleanOvertureSeedRestaurant[] = [];

  for (const place of places) {
    const id = place.id?.trim();
    const name = place.name?.trim();
    if (!id || !name || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) {
      filteredGeoOrFilter++;
      continue;
    }

    if (place.operating_status !== 'open' || (place.confidence ?? 0) < minConfidence) {
      filteredNonOpenOrLowConf++;
      continue;
    }

    if (
      !isOvertureFoodCategory(
        place.basic_category,
        place.taxonomy_primary ?? place.category,
        place.taxonomy_hierarchy,
      )
    ) {
      filteredNonFoodCategory++;
      continue;
    }

    const city = normalizeCityName(place.city, '');
    const postalCode = cleanPostalCode(place.postal_code);

    if (explicitPolygon && !isPointInPolygon(place.lat, place.lng, explicitPolygon)) {
      filteredOutOfPolygon++;
      filteredBoundary++;
      filteredGeoOrFilter++;
      continue;
    }

    if (
      enforceNycBoundary &&
      !passesNycThreeLayerBoundary(place, postalCode, nycBorough)
    ) {
      filteredBoundary++;
      filteredGeoOrFilter++;
      continue;
    }

    if (
      region &&
      !enforceNycBoundary &&
      !matchesOvertureRegionBoundary(place, city, postalCode, region)
    ) {
      filteredBoundary++;
      filteredGeoOrFilter++;
      if (region !== 'orange_county' || (!postalCode && !city)) {
        filteredOutOfPolygon++;
      }
      continue;
    }

    if (filterCity && city !== filterCity) {
      filteredGeoOrFilter++;
      continue;
    }
    if (filterZip && postalCode !== filterZip) {
      filteredGeoOrFilter++;
      continue;
    }

    if (
      isTicketedOrRestrictedVenuePlace(place) ||
      isNonRestaurantName(name, city || undefined)
    ) {
      filteredNonRestaurantName++;
      continue;
    }

    if (!includeNationalChains && isNationalFastFoodChain(name)) {
      nationalChainsExcluded++;
      continue;
    }

    // Extract crawlable primary URL strictly from `websites[]` (never crawl socials/marketplaces)
    const fromWebsites = pickBestUrlsFromCandidates(place.websites ?? []);
    const hasCrawlableWebsite =
      fromWebsites.primaryUrl !== null &&
      isCrawlableSourceType(fromWebsites.primaryType);

    let websiteUrl: string | null = null;
    let websiteSource: WebsiteSource | null = null;
    let sourceType: HostSourceType | null = null;
    let fallbackUrl: string | null = null;

    if (hasCrawlableWebsite) {
      websiteUrl = fromWebsites.primaryUrl;
      websiteSource = 'overture';
      sourceType = fromWebsites.primaryType;
      fallbackUrl = fromWebsites.fallbackUrl;
    } else {
      const fromSocials = pickBestUrlsFromCandidates(place.socials ?? []);
      fallbackUrl =
        fromWebsites.primaryUrl ??
        fromWebsites.fallbackUrl ??
        fromSocials.primaryUrl ??
        null;
    }

    candidates.push({
      external_id: `overture:${id}`,
      overture_id: id,
      name,
      normalized_name: normalizeText(name),
      address: (place.address ?? '').trim(),
      city,
      postal_code: postalCode,
      lat: place.lat,
      lng: place.lng,
      phone: place.phones?.[0] ?? null,
      basic_category: place.basic_category ?? null,
      taxonomy_primary: place.taxonomy_primary ?? place.category ?? null,
      confidence: place.confidence ?? 0,
      website_url: websiteUrl,
      website_source: websiteSource,
      source_type: sourceType,
      fallback_url: fallbackUrl,
    });
  }

  // Prefer DBA names over raw LLC/Inc/Corp legal names, then usable website -> higher confidence -> address/phone
  const { accepted, dedupedCount } = dedupeCleanRestaurants75m(candidates, {
    sortBeforeDedupe: (a, b) => {
      const legalDiff =
        (looksLikeLegalEntityName(a.name) ? 1 : 0) -
        (looksLikeLegalEntityName(b.name) ? 1 : 0);
      if (legalDiff !== 0) return legalDiff;
      const webDiff = websiteRank(b) - websiteRank(a);
      if (webDiff !== 0) return webDiff;
      const confDiff = b.confidence - a.confidence;
      if (Math.abs(confDiff) > 1e-6) return confDiff;
      const metaA = (a.address ? 1 : 0) + (a.phone ? 1 : 0);
      const metaB = (b.address ? 1 : 0) + (b.phone ? 1 : 0);
      if (metaB !== metaA) return metaB - metaA;
      return a.external_id.localeCompare(b.external_id);
    },
    isExtraDuplicate: (existing, cand) => {
      const anyIsLegal =
        looksLikeLegalEntityName(existing.name) ||
        looksLikeLegalEntityName(cand.name);
      // 1. Exact origin+path match on official_site or first_party_ordering (preserving store-ID
      //    query keys on ordering portals), guarded by legal-entity OR name similarity (>= 0.45)
      //    so distinct multi-concept / food-hall restaurants sharing a venue URL never collapse.
      if (
        (existing.source_type === 'official_site' ||
          existing.source_type === 'first_party_ordering') &&
        cand.source_type === existing.source_type
      ) {
        const preserveStoreQuery = existing.source_type === 'first_party_ordering';
        const keyA = normalizeOriginPathKey(existing.website_url, preserveStoreQuery);
        const keyB = normalizeOriginPathKey(cand.website_url, preserveStoreQuery);
        if (
          keyA &&
          keyA === keyB &&
          (anyIsLegal || tokenSimilarity(existing.name, cand.name) >= 0.45)
        ) {
          return true;
        }
      }
      // 2. When at least one pin is a legal entity (LLC/Corp/Inc/DBA), allow same official host
      //    (ignoring /menu vs /, NOT distinct food-hall merchant subpaths like /merchants/adya vs
      //    /merchants/the-kroft) or same 10-digit phone (guarded against distinct official hosts).
      if (anyIsLegal) {
        const hpA =
          existing.source_type === 'official_site'
            ? normalizedHostAndPath(existing.website_url)
            : null;
        const hpB =
          cand.source_type === 'official_site'
            ? normalizedHostAndPath(cand.website_url)
            : null;
        if (
          hpA &&
          hpB &&
          hpA.host &&
          hpA.host === hpB.host &&
          (hpA.path === hpB.path ||
            isRootOrGenericSitePath(hpA.path) ||
            isRootOrGenericSitePath(hpB.path))
        ) {
          return true;
        }
        if (!(hpA && hpB && hpA.host && hpB.host && hpA.host !== hpB.host)) {
          const phoneA = normalizePhone10(existing.phone);
          const phoneB = normalizePhone10(cand.phone);
          if (phoneA && phoneB && phoneA === phoneB) {
            return true;
          }
        }
      }
      return false;
    },
    mergeIntoExisting: (existing, dup) => {
      if (!existing.website_url && dup.website_url) {
        existing.website_url = dup.website_url;
        existing.website_source = dup.website_source;
        existing.source_type = dup.source_type;
      }
      if (!existing.fallback_url && dup.fallback_url) {
        existing.fallback_url = dup.fallback_url;
      }
    },
  });

  let withCrawlableWebsiteCount = 0;
  let withMarketplaceFallbackOnlyCount = 0;
  let withoutAnyUrlCount = 0;
  const bySourceType: Record<string, number> = {};
  const byBasicCategory: Record<string, number> = {};
  const byCity: Record<string, number> = {};

  for (const r of accepted) {
    if (r.website_url) {
      withCrawlableWebsiteCount++;
      const st = r.source_type ?? 'official_site';
      bySourceType[st] = (bySourceType[st] ?? 0) + 1;
    } else if (r.fallback_url) {
      withMarketplaceFallbackOnlyCount++;
      bySourceType.marketplace_or_social_only =
        (bySourceType.marketplace_or_social_only ?? 0) + 1;
    } else {
      withoutAnyUrlCount++;
      bySourceType.none = (bySourceType.none ?? 0) + 1;
    }

    const cat = r.basic_category || r.taxonomy_primary || 'unknown';
    byBasicCategory[cat] = (byBasicCategory[cat] ?? 0) + 1;

    const cityKey = r.city || 'UNKNOWN';
    byCity[cityKey] = (byCity[cityKey] ?? 0) + 1;
  }

  return {
    accepted,
    rawCount: places.length,
    filteredNonOpenOrLowConf,
    filteredNonFoodCategory,
    filteredOutOfPolygon,
    filteredBoundary,
    filteredGeoOrFilter,
    filteredNonRestaurantName,
    nationalChainsExcluded,
    dedupedCount,
    withCrawlableWebsiteCount,
    withMarketplaceFallbackOnlyCount,
    withoutAnyUrlCount,
    bySourceType,
    byBasicCategory,
    byCity,
  };
}

export interface RunOvertureSeedOptions {
  region?: OvertureRegionPreset;
  bbox?: BboxSpec;
  minConfidence?: number;
  includeNationalChains?: boolean;
  includeGolden?: boolean;
  city?: string;
  zip?: string;
  canaryCount?: number;
  seedSalt?: string;
  forceRefresh?: boolean;
  loadPlacesFn?: typeof loadOvertureFoodPlacesForSeed;
}

export function getGoldenForOvertureRegion(
  region: OvertureRegionPreset | 'custom_bbox',
): GoldenSeedRestaurant[] {
  if (region === 'sf' || region === 'bay_area_core5') {
    return SF_GOLDEN_SEED_RESTAURANTS;
  }
  if (region === 'la_county') {
    return LA_COUNTY_GOLDEN_SEED_RESTAURANTS;
  }
  if (region === 'la_core') {
    const core = OVERTURE_REGION_PRESETS.la_core;
    return LA_COUNTY_GOLDEN_SEED_RESTAURANTS.filter(
      (g) =>
        g.lng >= core.minLon &&
        g.lng <= core.maxLon &&
        g.lat >= core.minLat &&
        g.lat <= core.maxLat,
    );
  }
  if (region === 'orange_county') {
    return ORANGE_COUNTY_GOLDEN_SEED_RESTAURANTS;
  }
  if (region === 'nyc') {
    return NYC_GOLDEN_SEED_RESTAURANTS;
  }
  const nycBorough = getNycBoroughForPreset(region);
  if (nycBorough) {
    return NYC_GOLDEN_SEED_RESTAURANTS.filter((g) =>
      isNycFiveBoroughZip(g.postal_code, nycBorough),
    );
  }
  return [];
}

export async function runOvertureSeedStage(
  store: MenuStore,
  options: RunOvertureSeedOptions,
): Promise<OvertureSeedSummary> {
  const regionLabel: OvertureRegionPreset | 'custom_bbox' = options.bbox
    ? 'custom_bbox'
    : (options.region ?? 'sf');
  const bbox: BboxSpec =
    options.bbox ?? OVERTURE_REGION_PRESETS[options.region ?? 'sf'];
  // Preserve region boundary enforcement when both --region and --bbox are passed (e.g. sub-bbox shards)
  const effectiveRegion: OvertureRegionPreset | undefined =
    options.region ?? (regionLabel === 'custom_bbox' ? undefined : regionLabel);
  const regionPolygon =
    effectiveRegion &&
    !isNycRegionPreset(effectiveRegion) &&
    effectiveRegion !== 'orange_county'
      ? OVERTURE_REGION_POLYGONS[effectiveRegion]
      : undefined;
  const minConfidence = options.minConfidence ?? config.overtureSeedMinConfidence;
  const cacheKey = options.bbox
    ? `bbox_${bbox.minLon.toFixed(3)}_${bbox.minLat.toFixed(3)}_${bbox.maxLon.toFixed(3)}_${bbox.maxLat.toFixed(3)}`
    : regionLabel;

  const loader = options.loadPlacesFn ?? loadOvertureFoodPlacesForSeed;
  const rawPlaces = await loader({
    bbox,
    cacheKey,
    minConfidence,
    forceRefresh: Boolean(options.forceRefresh),
  });

  const filtered = filterAndDedupeOverturePlaces(rawPlaces, {
    region: effectiveRegion,
    polygon: regionPolygon,
    includeNationalChains: Boolean(options.includeNationalChains),
    minConfidence,
    city: options.city,
    zip: options.zip,
  });

  const selected =
    options.canaryCount && options.canaryCount > 0
      ? sampleStratifiedCanary(
          filtered.accepted,
          options.canaryCount,
          options.seedSalt ?? `overture-${regionLabel}-canary-v1`,
        )
      : filtered.accepted;

  store.upsertRestaurants(
    selected.map((r) => ({
      external_id: r.external_id,
      overture_id: r.overture_id,
      source: 'overture',
      name: r.name,
      address: r.address,
      city: r.city,
      postal_code: r.postal_code,
      lat: r.lat,
      lng: r.lng,
      phone: r.phone,
      website_url: r.website_url,
      website_source: r.website_source,
      source_type: r.source_type,
      fallback_url: r.fallback_url,
      is_golden: false,
    })),
  );

  let goldenUpserted = 0;
  let goldenMerged = 0;
  const goldenList =
    options.includeGolden === false
      ? []
      : getGoldenForOvertureRegion(regionLabel);

  if (goldenList.length > 0) {
    const existingRestaurants = store.getAllRestaurants();
    const goldenBatch = goldenList.map((g) => {
      const gNorm = normalizeText(g.name);
      let matchedExisting: (typeof existingRestaurants)[number] | undefined;
      let bestExact = -1;
      let bestSim = -1;
      let bestDist = Infinity;

      for (const r of existingRestaurants) {
        if (r.external_id === g.external_id) continue;
        const dist =
          r.lat !== null && r.lng !== null
            ? haversineMeters(r.lat, r.lng, g.lat, g.lng)
            : 9999;
        if (dist > 150) continue;
        const sim = tokenSimilarity(r.name, g.name);
        const prefix =
          r.normalized_name.length > 0 &&
          gNorm.length > 0 &&
          (r.normalized_name.startsWith(gNorm) ||
            gNorm.startsWith(r.normalized_name));
        if (sim < 0.6 && !prefix) continue;

        const exactName = r.normalized_name === gNorm ? 1 : 0;
        const isBetter =
          !matchedExisting ||
          exactName > bestExact ||
          (exactName === bestExact && sim > bestSim + 1e-6) ||
          (exactName === bestExact &&
            Math.abs(sim - bestSim) <= 1e-6 &&
            dist < bestDist - 1e-6) ||
          (exactName === bestExact &&
            Math.abs(sim - bestSim) <= 1e-6 &&
            Math.abs(dist - bestDist) <= 1e-6 &&
            r.external_id.localeCompare(matchedExisting.external_id) < 0);

        if (isBetter) {
          matchedExisting = r;
          bestExact = exactName;
          bestSim = sim;
          bestDist = dist;
        }
      }

      if (matchedExisting) {
        goldenMerged++;
        return {
          external_id: matchedExisting.external_id,
          overture_id: matchedExisting.overture_id,
          source: matchedExisting.source,
          name: matchedExisting.name,
          address: matchedExisting.address || g.address,
          city: matchedExisting.city || g.city,
          postal_code: matchedExisting.postal_code || g.postal_code,
          lat: matchedExisting.lat ?? g.lat,
          lng: matchedExisting.lng ?? g.lng,
          phone: matchedExisting.phone ?? g.phone ?? null,
          website_url: g.website_url ?? matchedExisting.website_url,
          website_source: g.website_url
            ? (g.website_source ?? 'golden_seed')
            : matchedExisting.website_source,
          source_type: g.website_url
            ? (g.source_type ?? 'official_site')
            : matchedExisting.source_type,
          fallback_url: matchedExisting.fallback_url,
          is_golden: true,
          golden_note: g.golden_note,
        };
      }

      goldenUpserted++;
      return {
        external_id: g.external_id,
        source: 'golden_seed',
        name: g.name,
        address: g.address,
        city: g.city,
        postal_code: g.postal_code,
        lat: g.lat,
        lng: g.lng,
        phone: g.phone ?? null,
        website_url: g.website_url,
        website_source: g.website_source ?? null,
        source_type: g.source_type ?? null,
        is_golden: true,
        golden_note: g.golden_note,
      };
    });
    store.upsertRestaurants(goldenBatch);
  }

  let seededWithWeb = 0;
  let seededMarketplaceOnly = 0;
  let seededNoUrl = 0;
  for (const r of selected) {
    if (r.website_url) seededWithWeb++;
    else if (r.fallback_url) seededMarketplaceOnly++;
    else seededNoUrl++;
  }

  return {
    source: 'overture',
    region: regionLabel,
    bbox,
    minConfidence,
    rawFetched: filtered.rawCount,
    filteredNonOpenOrLowConf: filtered.filteredNonOpenOrLowConf,
    filteredNonFoodCategory: filtered.filteredNonFoodCategory,
    filteredOutOfPolygon: filtered.filteredOutOfPolygon,
    filteredBoundary: filtered.filteredBoundary,
    filteredGeoOrFilter: filtered.filteredGeoOrFilter,
    filteredNonRestaurantName: filtered.filteredNonRestaurantName,
    nationalChainsExcluded: filtered.nationalChainsExcluded,
    deduped: filtered.dedupedCount,
    eligiblePool: filtered.accepted.length,
    seeded: selected.length,
    goldenMerged,
    goldenUpserted: goldenUpserted + goldenMerged,
    withCrawlableWebsite: seededWithWeb,
    crawlableWebsitePct:
      selected.length > 0
        ? Math.round((seededWithWeb / selected.length) * 1000) / 10
        : 0,
    withMarketplaceFallbackOnly: seededMarketplaceOnly,
    withoutAnyUrl: seededNoUrl,
    bySourceType: filtered.bySourceType,
    byBasicCategory: filtered.byBasicCategory,
    byCity: filtered.byCity,
  };
}
