import {
  config,
  OVERTURE_REGION_PRESETS,
  type BboxSpec,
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
  normalizeCityName,
  sampleStratifiedCanary,
  type CleanSeedRestaurant,
} from './filters.js';
import {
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
  /** Keep top ~25 national fast-food/coffee chains (default: false — exclude them). */
  includeNationalChains?: boolean;
  /** Minimum Overture place confidence score (default: 0.75). */
  minConfidence?: number;
  /** Optional city filter (normalized uppercase, e.g. SAN FRANCISCO). */
  city?: string;
  /** Optional 5-digit ZIP filter. */
  zip?: string;
}

export interface FilterOvertureResult {
  accepted: CleanOvertureSeedRestaurant[];
  rawCount: number;
  filteredNonOpenOrLowConf: number;
  filteredNonFoodCategory: number;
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
  filteredNonRestaurantName: number;
  nationalChainsExcluded: number;
  deduped: number;
  eligiblePool: number;
  seeded: number;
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
  return /(?:,|\s)\s*(?:llc|l\.l\.c\.|inc\.?|corp\.?|corporation|ltd\.?|l\.p\.)\s*$/i.test(
    name.trim(),
  );
}

function websiteRank(r: CleanOvertureSeedRestaurant): number {
  if (r.website_url && r.source_type) {
    return 10 + hostPriority(r.source_type);
  }
  if (r.fallback_url) return 1;
  return 0;
}

function normalizeOriginPathKey(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const cleanPath = u.pathname.replace(/\/+$/, '').toLowerCase();
    return `${host}${cleanPath}`;
  } catch {
    return null;
  }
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

  let filteredNonOpenOrLowConf = 0;
  let filteredNonFoodCategory = 0;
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

    if (filterCity && city !== filterCity) {
      filteredGeoOrFilter++;
      continue;
    }
    if (filterZip && postalCode !== filterZip) {
      filteredGeoOrFilter++;
      continue;
    }

    if (isNonRestaurantName(name, city || undefined)) {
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
      // Collapse DBA vs LLC duplicate Overture pins at the same storefront sharing an identical official website
      if (
        existing.source_type === 'official_site' &&
        cand.source_type === 'official_site'
      ) {
        const keyA = normalizeOriginPathKey(existing.website_url);
        const keyB = normalizeOriginPathKey(cand.website_url);
        if (keyA && keyA === keyB) return true;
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

function getGoldenForOvertureRegion(
  region: OvertureRegionPreset | 'custom_bbox',
): GoldenSeedRestaurant[] {
  if (region === 'sf' || region === 'bay_area_core5') {
    return SF_GOLDEN_SEED_RESTAURANTS;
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
      const matchedExisting = existingRestaurants.find((r) => {
        if (r.external_id === g.external_id) return false;
        const dist =
          r.lat !== null && r.lng !== null
            ? haversineMeters(r.lat, r.lng, g.lat, g.lng)
            : 9999;
        if (dist > 150) return false;
        const sim = tokenSimilarity(r.name, g.name);
        const prefix =
          r.normalized_name.startsWith(gNorm) ||
          gNorm.startsWith(r.normalized_name);
        return sim >= 0.6 || prefix;
      });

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
    filteredNonRestaurantName: filtered.filteredNonRestaurantName,
    nationalChainsExcluded: filtered.nationalChainsExcluded,
    deduped: filtered.dedupedCount + goldenMerged,
    eligiblePool: filtered.accepted.length,
    seeded: selected.length,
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
