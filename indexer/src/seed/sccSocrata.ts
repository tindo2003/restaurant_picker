import { config } from '../config.js';
import type { MenuStore } from '../db/store.js';
import { haversineMeters, normalizeText, tokenSimilarity } from '../utils/text.js';
import {
  PILOT_ZIP_GROUPS,
  filterAndDedupeSccRecords,
  sampleStratifiedCanary,
  sampleStratifiedPilot,
  type RawSccBusiness,
} from './filters.js';
import { GOLDEN_SEED_RESTAURANTS } from './golden.js';

export interface SeedSummary {
  mode: 'pilot' | 'all' | 'canary';
  rawFetched: number;
  filteredOut: number;
  nationalChainsExcluded: number;
  deduped: number;
  eligiblePool: number;
  pilotSampled: number;
  goldenUpserted: number;
  byZip: Record<string, number>;
  byCity: Record<string, number>;
}

function escapeSoqlLiteral(val: string): string {
  return val.replace(/'/g, "''");
}

export async function fetchSccRows(options: {
  all?: boolean;
  city?: string;
  zip?: string;
} = {}): Promise<RawSccBusiness[]> {
  const clauses: string[] = [];

  if (options.all || options.city || options.zip) {
    if (options.city) {
      const cleanCity = escapeSoqlLiteral(options.city.trim().toUpperCase());
      clauses.push(`upper(city)='${cleanCity}'`);
    }
    if (options.zip) {
      const cleanZip = escapeSoqlLiteral(options.zip.trim().slice(0, 5));
      clauses.push(`postal_code like '${cleanZip}%'`);
    }
  } else {
    const allZips = PILOT_ZIP_GROUPS.flatMap((g) => g.zips);
    const zipClauses = allZips.map((z) => `postal_code like '${z}%'`).join(' OR ');
    clauses.push(`upper(city)='SAN JOSE' AND (${zipClauses})`);
  }

  const where = clauses.length > 0 ? clauses.join(' AND ') : null;
  const results: RawSccBusiness[] = [];
  const pageSize = 1000;
  let offset = 0;

  while (true) {
    const url = new URL(config.sccSocrataUrl);
    if (where) url.searchParams.set('$where', where);
    url.searchParams.set('$limit', String(pageSize));
    url.searchParams.set('$offset', String(offset));
    url.searchParams.set('$order', 'business_id ASC');

    const res = await fetch(url.toString(), {
      headers: {
        Accept: 'application/json',
        'User-Agent': config.userAgent,
      },
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      throw new Error(`SCC Socrata API error ${res.status}: ${await res.text()}`);
    }

    const batch = (await res.json()) as RawSccBusiness[];
    results.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }

  return results;
}

export async function fetchSccSanJosePilotRows(): Promise<RawSccBusiness[]> {
  return fetchSccRows({ all: false });
}

export async function runSeedStage(
  store: MenuStore,
  options: {
    skipScc?: boolean;
    all?: boolean;
    city?: string;
    zip?: string;
    canaryCount?: number;
    includeNationalChains?: boolean;
    seedSalt?: string;
  } = {},
): Promise<SeedSummary> {
  const isCanaryMode = Boolean(options.canaryCount && options.canaryCount > 0);
  const isAllMode = Boolean(options.all || options.city || options.zip || isCanaryMode);
  let rawFetched = 0;
  let filteredOut = 0;
  let nationalChainsExcluded = 0;
  let deduped = 0;
  let eligiblePool = 0;
  let pilotSampled = 0;
  const byZip: Record<string, number> = {};
  const byCity: Record<string, number> = {};

  if (!options.skipScc) {
    const rawRows = await fetchSccRows({
      all: options.all || isCanaryMode,
      city: options.city,
      zip: options.zip,
    });
    rawFetched = rawRows.length;

    const { accepted, filteredOutCount, nationalChainsExcluded: natExcluded, dedupedCount } =
      filterAndDedupeSccRecords(rawRows, {
        includeNationalChains: Boolean(options.includeNationalChains),
      });
    filteredOut = filteredOutCount;
    nationalChainsExcluded = natExcluded;
    deduped = dedupedCount;
    eligiblePool = accepted.length;

    const selected = isCanaryMode
      ? sampleStratifiedCanary(
          accepted,
          options.canaryCount!,
          options.seedSalt ?? 'scc-canary-v1',
        )
      : isAllMode
        ? accepted
        : sampleStratifiedPilot(
            accepted,
            PILOT_ZIP_GROUPS,
            options.seedSalt ?? 'sj-pilot-v1',
          );
    pilotSampled = selected.length;

    store.runInTransaction(() => {
      for (const r of selected) {
        store.upsertRestaurant({
          external_id: r.external_id,
          source: 'scc_deh',
          name: r.name,
          address: r.address,
          city: r.city,
          postal_code: r.postal_code,
          lat: r.lat,
          lng: r.lng,
          phone: r.phone,
          is_golden: false,
        });
        if (r.postal_code) {
          byZip[r.postal_code] = (byZip[r.postal_code] ?? 0) + 1;
        }
        if (r.city) {
          byCity[r.city] = (byCity[r.city] ?? 0) + 1;
        }
      }
    });
  }

  let goldenUpserted = 0;
  let goldenMergedIntoScc = 0;
  const existingRestaurants = store.getAllRestaurants();

  store.runInTransaction(() => {
    for (const g of GOLDEN_SEED_RESTAURANTS) {
      const gNorm = normalizeText(g.name);
      const matchedExisting = existingRestaurants.find((r) => {
        if (r.external_id === g.external_id) return false;
        const dist =
          r.lat !== null && r.lng !== null
            ? haversineMeters(r.lat, r.lng, g.lat, g.lng)
            : 9999;
        if (dist > 100) return false;
        const sim = tokenSimilarity(r.name, g.name);
        const prefix =
          r.normalized_name.startsWith(gNorm) ||
          gNorm.startsWith(r.normalized_name);
        return sim >= 0.6 || prefix;
      });

      if (matchedExisting) {
        store.upsertRestaurant({
          external_id: matchedExisting.external_id,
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
          is_golden: true,
          golden_note: g.golden_note,
        });
        goldenMergedIntoScc++;
        continue;
      }

      store.upsertRestaurant({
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
      });
      goldenUpserted++;
    }
  });

  return {
    mode: isCanaryMode ? 'canary' : isAllMode ? 'all' : 'pilot',
    rawFetched,
    filteredOut,
    nationalChainsExcluded,
    deduped: deduped + goldenMergedIntoScc,
    eligiblePool,
    pilotSampled,
    goldenUpserted: goldenUpserted + goldenMergedIntoScc,
    byZip,
    byCity,
  };
}
