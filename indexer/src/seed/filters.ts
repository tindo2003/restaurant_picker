import { haversineMeters, normalizeText, tokenSimilarity } from '../utils/text.js';

export interface RawSccBusiness {
  business_id?: string;
  name?: string;
  address?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  latitude?: string;
  longitude?: string;
  phone_number?: string;
}

export interface CleanSeedRestaurant {
  external_id: string;
  name: string;
  normalized_name: string;
  address: string;
  city: string;
  postal_code: string;
  lat: number | null;
  lng: number | null;
  phone: string | null;
}

const NON_RESTAURANT_PATTERNS: RegExp[] = [
  /\b7[\s-]?eleven\b/i,
  /\bliquors?\b/i,
  /\bshell\b/i,
  /\bchevron\b/i,
  /\bexxon\b/i,
  /\bmobil\b/i,
  /\bvalero\b/i,
  /\barco\b/i,
  /\bampm\b/i,
  /\bextra\s*mile\b/i,
  /\bcircle\s*k\b/i,
  /\bsafeway\b/i,
  /\blucky\s+supermarket\b/i,
  /\btrader\s*joe'?s\b/i,
  /\bwhole\s*foods\s*market\b/i,
  /\bsprouts\s*farmers\b/i,
  /\btarget\b/i,
  /\bwalmart\b/i,
  /\bcostco\b/i,
  /\bwalgreens\b/i,
  /\bcvs\b/i,
  /\brite\s*aid\b/i,
  /\bdollar\s*(tree|general)\b/i,
  /\bgrocery\b/i,
  /\bsupermarket\b/i,
  /\bfood\s*mart\b/i,
  /\bmini\s*mart\b/i,
  /\bconvenience\b/i,
  /\bmarket\s*&\s*liquor\b/i,
  /\bstorage\b/i,
  /\b#sfc[\s-]/i,
  /\bcommissary\b/i,
  /\belementary\s*school\b/i,
  /\bmiddle\s*school\b/i,
  /\bhigh\s*school\b/i,
  /\bunified\s*school\b/i,
  /\bschool\s*district\b/i,
  /\bchild\s*development\b/i,
  /\bday\s*care\b/i,
  /\bpreschool\b/i,
  /\bhospital\b/i,
  /\bmedical\s*center\b/i,
  /\bkaiser\s*permanente\b/i,
  /\bconvalescent\b/i,
  /\bsenior\s*living\b/i,
  /\bassisted\s*living\b/i,
  /\bhotel\s*pantry\b/i,
  /\bapple[\s-]/i,
  /\bgoogle[\s-]/i,
  /\bmeta[\s-]/i,
  /\bcisco[\s-]/i,
  /\badobe[\s-]/i,
  /\bpaypal[\s-]/i,
  /\bebay[\s-]/i,
  /\bcompass\s*group\b/i,
  /\bsodexo\b/i,
  /\baramark\b/i,
  /\bbon\s*appetit\s*at\b/i,
  /\bvending\b/i,
  /\bcar\s*wash\b/i,
  /\bmovie\s*theater\b/i,
  /\bamc\s+theat/i,
  /\bcinemark\b/i,
  /\bchurch\b/i,
  /\btemple\b/i,
  /\bknights\s*of\s*columbus\b/i,
  /\bamerican\s*legion\b/i,
  /\belks\s*lodge\b/i,
  /\bbutcher\s*shop\b/i,
  /\bmeat\s*market\b/i,
  /\bfish\s*market\b/i,
  /\bproduce\s*market\b/i,
  /\bcatering\s*only\b/i,
  /\bbanquet\s*hall\b/i,
  /\bwholesale\b/i,
  /\bdistributor\b/i,
  /\bwarehouse\b/i,
  /\bfood\s*bank\b/i,
  /\bsoup\s*kitchen\b/i,
  /\bconcession\b/i,
  /\bstadium\b/i,
  /\barena\b/i,
  /\bairport\s*lounge\b/i,
  /\bsap\s*center\b/i,
  // Pilot-discovered SCC DEH non-restaurant leakage
  /\blhcf\b/i,
  /\bcare\s*center\b/i,
  /\bhealthcare\b/i,
  /\bskilled\s*nursing\b/i,
  /\bcommunity\s*center\b/i,
  /\bconvention\s*center\b/i,
  /\bmarriott\b/i,
  /\btowne\s*place\s*suites\b/i,
  /\bextended\s*stay\b/i,
  /\bhilton\b/i,
  /\bhyatt\b/i,
  /\bsheraton\b/i,
  /\bhotel\b/i,
  /\bgas\b/i,
  /\brotten\s*robbie\b/i,
  /\bmart\b/i,
  /\bfood\s*maxx\b/i,
  /\bsprouts\b/i,
  /\bcrate\s*&\s*barrel\b/i,
  /\bschool\b/i,
  /\bacademy\b/i,
  /\bparish\b/i,
  /\bqueen\s+of\s+apostles\b/i,
  /\bkiosk\b/i,
  /\b6\s+to\s+late\b/i,
  // County-wide SCC tech campuses, universities, clubs & corporate foodservice
  /\bnvidia\b/i,
  /\bintel\b/i,
  /\blinkedin\b/i,
  /\bnetflix\b/i,
  /\bapplied\s*materials\b/i,
  /\blockheed\s*martin\b/i,
  /\bsalesforce\b/i,
  /\bstanford\s*(university|hospital|health|dining|athletics|faculty)\b/i,
  /\bsjsu\b/i,
  /\bsan\s*jose\s*state\b/i,
  /\bsanta\s*clara\s*univ/i,
  /\beurest\b/i,
  /\bguckenheimer\b/i,
  /\bflik\s*(international|hospitality)\b/i,
  /\bcanteen\s*(vending|dining)\b/i,
  /\bcountry\s*club\b/i,
  /\bgolf\s*(club|course|links)\b/i,
  /\bswim\s*club\b/i,
  /\bymca\b/i,
  /\bchild\s*care\b/i,
  /\bchildcare\b/i,
  /\bmontessori\b/i,
  /\bbowling\b/i,
  /\bmarina\b/i,
  /\bfairgrounds?\b/i,
  /\bshell\s*station\b/i,
  /\bquick\s*stop\b/i,
  /\bquik\s*stop\b/i,
];

/**
 * Returns true if the facility name looks like a non-restaurant
 * (convenience store, liquor store, school, hospital, storage/commissary, corporate cafe, etc.).
 */
export function isNonRestaurantName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < 2) return true;
  for (const pattern of NON_RESTAURANT_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

export function cleanPostalCode(raw: string | undefined): string {
  if (!raw) return '';
  const match = raw.trim().match(/^(\d{5})/);
  return match ? match[1] : raw.trim();
}

export function parseCoord(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n !== 0 ? n : null;
}

/**
 * Normalize raw SCC DEH rows, remove non-restaurants, and collapse duplicate
 * permits at the same address (normalized name overlap + <= 75m proximity).
 * Uses postal_code buckets so full-county deduplication runs in O(N) instead of O(N^2).
 */
export function filterAndDedupeSccRecords(rows: RawSccBusiness[]): {
  accepted: CleanSeedRestaurant[];
  filteredOutCount: number;
  dedupedCount: number;
} {
  let filteredOutCount = 0;
  let dedupedCount = 0;
  const candidates: CleanSeedRestaurant[] = [];

  for (const r of rows) {
    const id = r.business_id?.trim();
    const name = r.name?.trim();
    if (!id || !name) {
      filteredOutCount++;
      continue;
    }
    if (isNonRestaurantName(name)) {
      filteredOutCount++;
      continue;
    }
    candidates.push({
      external_id: id,
      name,
      normalized_name: normalizeText(name),
      address: (r.address ?? '').trim(),
      city: (r.city ?? 'SAN JOSE').trim().toUpperCase(),
      postal_code: cleanPostalCode(r.postal_code),
      lat: parseCoord(r.latitude),
      lng: parseCoord(r.longitude),
      phone: r.phone_number?.trim() || null,
    });
  }

  // Deterministic ordering by external_id before deduplication
  candidates.sort((a, b) => a.external_id.localeCompare(b.external_id));

  const accepted: CleanSeedRestaurant[] = [];
  const byZip = new Map<string, Array<{ record: CleanSeedRestaurant; normAddr: string }>>();

  for (const cand of candidates) {
    const candAddr = normalizeText(cand.address);
    const zipKey = cand.postal_code || '__no_zip__';
    let bucket = byZip.get(zipKey);
    if (!bucket) {
      bucket = [];
      byZip.set(zipKey, bucket);
    }

    let isDuplicate = false;

    for (const entry of bucket) {
      const existing = entry.record;
      const closeByGeo =
        cand.lat !== null &&
        cand.lng !== null &&
        existing.lat !== null &&
        existing.lng !== null &&
        Math.abs(cand.lat - existing.lat) <= 0.001 &&
        Math.abs(cand.lng - existing.lng) <= 0.001 &&
        haversineMeters(cand.lat, cand.lng, existing.lat, existing.lng) <= 75;

      const sameAddress = candAddr.length > 0 && candAddr === entry.normAddr;

      if (!closeByGeo && !sameAddress) continue;

      const sim = tokenSimilarity(cand.name, existing.name);
      const prefixOverlap =
        existing.normalized_name.startsWith(cand.normalized_name) ||
        cand.normalized_name.startsWith(existing.normalized_name);

      if (sim >= 0.6 || prefixOverlap) {
        isDuplicate = true;
        // Preserve phone/coords on the kept record if missing
        if (!existing.phone && cand.phone) existing.phone = cand.phone;
        if (existing.lat === null && cand.lat !== null) {
          existing.lat = cand.lat;
          existing.lng = cand.lng;
        }
        break;
      }
    }

    if (isDuplicate) {
      dedupedCount++;
    } else {
      accepted.push(cand);
      bucket.push({ record: cand, normAddr: candAddr });
    }
  }

  return { accepted, filteredOutCount, dedupedCount };
}

/**
 * Deterministic hash-based shuffle + equal stratified sampling across ZIP groups.
 */
export function deterministicHashScore(seed: string, key: string): number {
  let h = 2166136261;
  const input = `${seed}:${key}`;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface ZipGroupSpec {
  label: string;
  zips: string[];
  targetCount: number;
}

export const PILOT_ZIP_GROUPS: ZipGroupSpec[] = [
  { label: '95122', zips: ['95122'], targetCount: 38 },
  { label: '95112/95113', zips: ['95112', '95113'], targetCount: 38 },
  { label: '95128', zips: ['95128'], targetCount: 37 },
  { label: '95129', zips: ['95129'], targetCount: 37 },
];

export function sampleStratifiedPilot(
  restaurants: CleanSeedRestaurant[],
  groups: ZipGroupSpec[] = PILOT_ZIP_GROUPS,
  seed = 'sj-pilot-v1',
): CleanSeedRestaurant[] {
  const picked: CleanSeedRestaurant[] = [];

  for (const group of groups) {
    const zipSet = new Set(group.zips);
    const inGroup = restaurants
      .filter((r) => zipSet.has(r.postal_code))
      .sort(
        (a, b) =>
          deterministicHashScore(seed, a.external_id) -
          deterministicHashScore(seed, b.external_id),
      );
    picked.push(...inGroup.slice(0, group.targetCount));
  }

  return picked;
}
