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
  /\bmarina\s+(?:harbor|yacht|boat|fuel|dock|slip|berth)\b/i,
  /\bfairgrounds?\b/i,
  /\bshell\s*station\b/i,
  /\bquick\s*stop\b/i,
  /\bquik\s*stop\b/i,
  // Retail stores, gyms, Stanford dorms/dining halls & stadium suites found in county profile
  /\bross\s*dress\s*for\s*less\b/i,
  /\bt\.?j\.?\s*maxx\b/i,
  /\bmarshalls\b/i,
  /\bhomegoods\b/i,
  /\b24\s*hour\s*fitness\b/i,
  /\bplanet\s*fitness\b/i,
  /\bla\s*fitness\b/i,
  /\bequinox\b/i,
  /\bbay\s*club\b/i,
  /\bhome\s*depot\b/i,
  /\blowe'?s\b/i,
  /\bbest\s*buy\b/i,
  /\bpetco\b/i,
  /\bpetsmart\b/i,
  /\bdining\s*hall\b/i,
  /^suites?\b/i,
  /\bconcessions?\b/i,
  /\bballpark\b/i,
  /\bclubhouse\b/i,
  /\bburlington\s*coat\b/i,
  /\blibrary\b/i,
  /\bclub\s*demonstration\b/i,
  /\b2go\s*mso\b/i,
  // Additional Wave 0 canary corporate/campus/stadium/hotel/retail leaks
  /\bbon\s*appetit\b/i,
  /^ba\s*@\s*/i,
  /\bmicro\s*k(?:it|ti)chen\b/i,
  /\b(?:1st|2nd|3rd|4th|5th|6th)\s*floor\s*mk\b/i,
  /\bserving\s*station\b/i,
  /\bprep\s*kitchen\b/i,
  /\bmoffett\s*place\b/i,
  /\bservery\b/i,
  /^c\d{3}\b/i,
  /^ga\s*-\s*/i,
  /\bshoreline\s*amphitheat/i,
  /\bholiday\s*inn\b/i,
  /\bcomfort\s*inn\b/i,
  /\balo?ft\s+(mountain\s*view|santa\s*clara|sunnyvale|cupertino|san\s*jose)\b/i,
  /\bhayes\s*mansion\b/i,
  /\bdick'?s\s*sporting\b/i,
  /\bstaples\s+the\s+office\b/i,
  /\bcentury\s*\d+\s*theat/i,
  /\bbasis\s*independent\b/i,
  /\bbaptist\s*college\b/i,
  /\bindependent\s*living\b/i,
  /\bhomefirst\b/i,
  /\bcongregation\b/i,
  /\bministries\b/i,
  /\blions\s*club\b/i,
  /\bwhole\s*foods\b/i,
  /\blucky\s*#\d+\b/i,
  /\bcardenas\s*#\d+\b/i,
  /\bsignature\s*flight\b/i,
  /\bpower\s*market\b/i,
  /\b76\b$/i,
  /\b(?:scu|stanford)\s*benson\b/i,
  /\barbuckle\s*dining\b/i,
  /\brv\s*park\b/i,
  // Overture corporate holding entities & supermarket grab-and-go kiosks caught in SF dry-run
  /\brestaurant\s*group\b/i,
  /\bhospitality\s*group\b/i,
  /\bzenshi\s+handcrafted\s+sushi\b/i,
];

/**
 * Top ~25 highest-frequency national fast-food & coffee chains excluded by default
 * so crawl/Bedrock budget focuses on local/independent & regional Bay Area spots.
 * Intentionally KEEPS California/Bay Area/Asian chains (In-N-Out, Togo's, Round Table,
 * Mountain Mike's, Pizza My Heart, 85°C, Paris Baguette, Din Tai Fung, Meet Fresh, L&L, boba chains).
 */
const NATIONAL_CHAIN_PATTERNS: RegExp[] = [
  /\bstarbuck'?s\b/i,
  /\bsubway\b/i,
  /\bmcdonald'?s\b/i,
  /\btaco\s*bell\b/i,
  /\bjack\s*in\s*the\s*box\b/i,
  /\bburger\s*king\b/i,
  /\bwendy'?s\b/i,
  /\b(kfc|kentucky\s*fried\s*chicken)\b/i,
  /\bcarl'?s\s*jr\b/i,
  /\bpanda\s*express\b/i,
  /\bchipotle\b/i,
  /\bdomino'?s\b/i,
  /\bpizza\s*hut\b/i,
  /\bpapa\s*john'?s\b/i,
  /\blittle\s*caesars?\b/i,
  /\bwingstop\b/i,
  /\bdunkin'?\b/i,
  /\bpeet'?s\s*coffee\b/i,
  /\bjamba(\s*juice)?\b/i,
  /\bbaskin[\s-]*robbins\b/i,
  /\bdairy\s*queen\b/i,
  /\bpopeyes\b/i,
  /\bchick[\s-]*fil[\s-]*a\b/i,
  /\bpanera\s*bread\b/i,
  /\bdenny'?s\b/i,
  /\bihop\b/i,
  /\barby'?s\b/i,
  /\bdel\s*taco\b/i,
  /\bfive\s*guys\b/i,
  /\bjersey\s*mike'?s\b/i,
  /\bjimmy\s*john'?s\b/i,
  /\bkrispy\s*kreme\b/i,
  /\bcold\s*stone\b/i,
  /\bsee'?s\s*candies\b/i,
];

const STANFORD_GREEK_OR_DORM_RE =
  /\b(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|omicron|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega|muwekma|slavianski|storey|lomita|jerry|zap|branner|wilbur|stern|florence\s*moore|lagunita|robles?|toyon|mirrielees|escondido\s*village)\b/i;

const VALID_SCC_CITIES = new Set([
  'ALVISO',
  'CAMPBELL',
  'COYOTE',
  'CUPERTINO',
  'GILROY',
  'LOS ALTOS',
  'LOS ALTOS HILLS',
  'LOS GATOS',
  'MILPITAS',
  'MONTE SERENO',
  'MORGAN HILL',
  'MOUNTAIN VIEW',
  'PALO ALTO',
  'SAN JOSE',
  'SAN MARTIN',
  'SANTA CLARA',
  'SARATOGA',
  'STANFORD',
  'SUNNYVALE',
]);

export function normalizeCityName(
  raw: string | undefined,
  defaultCity = 'SAN JOSE',
): string {
  const trimmed = (raw ?? '').trim();
  const upper = (trimmed || defaultCity).toUpperCase().replace(/\s+/g, ' ');
  if (upper === 'MOUNTIAN VIEW' || upper === 'MTN VIEW' || upper === 'MT VIEW') {
    return 'MOUNTAIN VIEW';
  }
  if (upper === 'SAN JOSE CA') return 'SAN JOSE';
  if (
    upper === 'SF' ||
    upper === 'SAN FRANCSICO' ||
    upper === 'SAN FRANCISO' ||
    upper === 'SAN FRANCISCO CA'
  ) {
    return 'SAN FRANCISCO';
  }
  return upper;
}

/**
 * Checks whether a 5-digit ZIP belongs to Santa Clara County (filters out-of-county
 * commissaries/caterers registered in NYC/LA/Livermore/Hollister or 4-digit typos).
 */
export function isSantaClaraCountyZip(zip: string): boolean {
  if (!/^\d{5}$/.test(zip)) return false;
  const n = Number(zip);
  if (n === 94022 || n === 94024 || n === 94028 || n === 94035) return true;
  if (n >= 94039 && n <= 94043) return true;
  if (n >= 94085 && n <= 94089) return true;
  if (n >= 94301 && n <= 94309) return true;
  if (n === 95002 || n === 95008 || n === 95009 || n === 95011) return true;
  if (n >= 95013 && n <= 95015) return true;
  if (n === 95020 || n === 95021 || n === 95026) return true;
  if (n >= 95030 && n <= 95038) return true;
  if (n === 95042 || n === 95044 || n === 95046) return true;
  if (n >= 95050 && n <= 95056) return true;
  if (n === 95070 || n === 95071) return true;
  if (n >= 95101 && n <= 95196) return true;
  return false;
}

/**
 * Returns true if the facility matches one of the top ~25 national QSR/coffee chains
 * excluded by default to preserve crawl/Bedrock budget for independent & regional spots.
 */
export function isNationalFastFoodChain(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return NATIONAL_CHAIN_PATTERNS.some((p) => p.test(trimmed));
}

/**
 * Returns true if the facility name looks like a non-restaurant
 * (convenience store, liquor store, school, hospital, storage/commissary, corporate cafe,
 * retail store, gym, Stanford dorm/frat, stadium suite, etc.).
 */
export function isNonRestaurantName(name: string, city?: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < 2) return true;
  for (const pattern of NON_RESTAURANT_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  if (
    city &&
    normalizeCityName(city, '') === 'STANFORD' &&
    (STANFORD_GREEK_OR_DORM_RE.test(trimmed) || /^st[\s-]/i.test(trimmed))
  ) {
    return true;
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

const DEDUPE_GRID_DEG = 0.002; // ~220m lat / ~175m lon at Bay Area latitude

function dedupeCellKey(latIdx: number, lngIdx: number): string {
  return `${latIdx}:${lngIdx}`;
}

export interface DedupeOptions<T extends CleanSeedRestaurant> {
  /** Comparator applied before deduplicating; earlier entries win on collision. */
  sortBeforeDedupe?: (a: T, b: T) => number;
  /** Optional extra duplicate predicate for two records already within 75m / same address (e.g. matching official URL for DBA vs LLC). */
  isExtraDuplicate?: (existing: T, candidate: T) => boolean;
  /** Optional custom merge hook when a duplicate is collapsed into an existing winner. */
  mergeIntoExisting?: (existing: T, duplicate: T) => void;
}

/**
 * Universal O(N) spatial + address 75m deduplicator shared by SCC DEH and Overture seeds.
 * Uses a 0.002-degree spatial grid (checking 3x3 neighbor cells) so duplicates across ZIP
 * boundaries or with missing postal codes are still reliably merged.
 */
export function dedupeCleanRestaurants75m<T extends CleanSeedRestaurant>(
  candidates: T[],
  options: DedupeOptions<T> = {},
): {
  accepted: T[];
  dedupedCount: number;
} {
  const ordered = [...candidates].sort(
    options.sortBeforeDedupe ??
      ((a, b) => a.external_id.localeCompare(b.external_id)),
  );

  interface Entry {
    record: T;
    normAddr: string;
  }

  const accepted: T[] = [];
  const byGrid = new Map<string, Entry[]>();
  const byAddr = new Map<string, Entry[]>();
  let dedupedCount = 0;

  for (const cand of ordered) {
    const candAddr = normalizeText(cand.address);
    const nearby = new Set<Entry>();

    if (cand.lat !== null && cand.lng !== null) {
      const baseLat = Math.floor(cand.lat / DEDUPE_GRID_DEG);
      const baseLng = Math.floor(cand.lng / DEDUPE_GRID_DEG);
      for (let dLat = -1; dLat <= 1; dLat++) {
        for (let dLng = -1; dLng <= 1; dLng++) {
          const cell = byGrid.get(dedupeCellKey(baseLat + dLat, baseLng + dLng));
          if (cell) {
            for (const e of cell) nearby.add(e);
          }
        }
      }
    }

    if (candAddr.length > 0) {
      const addrBucket = byAddr.get(`${cand.postal_code || '__no_zip__'}::${candAddr}`);
      if (addrBucket) {
        for (const e of addrBucket) nearby.add(e);
      }
    }

    let isDuplicate = false;

    for (const entry of nearby) {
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

      if (
        sim >= 0.6 ||
        prefixOverlap ||
        Boolean(options.isExtraDuplicate?.(existing, cand))
      ) {
        isDuplicate = true;
        // Preserve phone/address/postal/coords on the kept record if missing
        if (!existing.phone && cand.phone) existing.phone = cand.phone;
        if (!existing.address && cand.address) existing.address = cand.address;
        if (!existing.postal_code && cand.postal_code) {
          existing.postal_code = cand.postal_code;
        }
        if (existing.lat === null && cand.lat !== null) {
          existing.lat = cand.lat;
          existing.lng = cand.lng;
        }
        options.mergeIntoExisting?.(existing, cand);
        break;
      }
    }

    if (isDuplicate) {
      dedupedCount++;
    } else {
      const entry: Entry = { record: cand, normAddr: candAddr };
      accepted.push(cand);
      if (cand.lat !== null && cand.lng !== null) {
        const key = dedupeCellKey(
          Math.floor(cand.lat / DEDUPE_GRID_DEG),
          Math.floor(cand.lng / DEDUPE_GRID_DEG),
        );
        let cell = byGrid.get(key);
        if (!cell) {
          cell = [];
          byGrid.set(key, cell);
        }
        cell.push(entry);
      }
      if (candAddr.length > 0) {
        const aKey = `${cand.postal_code || '__no_zip__'}::${candAddr}`;
        let bucket = byAddr.get(aKey);
        if (!bucket) {
          bucket = [];
          byAddr.set(aKey, bucket);
        }
        bucket.push(entry);
      }
    }
  }

  return { accepted, dedupedCount };
}

export interface FilterSccOptions {
  /** Keep top ~25 national fast-food/coffee chains (default: false — exclude them). */
  includeNationalChains?: boolean;
  /** Enforce Santa Clara County ZIP/city boundaries (default: true). */
  enforceSccGeography?: boolean;
}

/**
 * Normalize raw SCC DEH rows, remove non-restaurants (and by default top ~25 national
 * QSR/coffee chains + out-of-county ZIPs), and collapse duplicate permits at the same address
 * (normalized name overlap + <= 75m proximity).
 */
export function filterAndDedupeSccRecords(
  rows: RawSccBusiness[],
  options: FilterSccOptions = {},
): {
  accepted: CleanSeedRestaurant[];
  filteredOutCount: number;
  nationalChainsExcluded: number;
  dedupedCount: number;
} {
  const includeNationalChains = options.includeNationalChains ?? false;
  const enforceSccGeography = options.enforceSccGeography ?? true;
  let filteredOutCount = 0;
  let nationalChainsExcluded = 0;
  const candidates: CleanSeedRestaurant[] = [];

  for (const r of rows) {
    const id = r.business_id?.trim();
    const name = r.name?.trim();
    if (!id || !name) {
      filteredOutCount++;
      continue;
    }
    const city = normalizeCityName(r.city);
    const postalCode = cleanPostalCode(r.postal_code);

    if (enforceSccGeography) {
      if (postalCode) {
        if (!isSantaClaraCountyZip(postalCode)) {
          filteredOutCount++;
          continue;
        }
      } else if (!VALID_SCC_CITIES.has(city)) {
        filteredOutCount++;
        continue;
      }
      if (city && !VALID_SCC_CITIES.has(city)) {
        filteredOutCount++;
        continue;
      }
    }

    if (isNonRestaurantName(name, city)) {
      filteredOutCount++;
      continue;
    }

    if (!includeNationalChains && isNationalFastFoodChain(name)) {
      nationalChainsExcluded++;
      filteredOutCount++;
      continue;
    }

    candidates.push({
      external_id: id,
      name,
      normalized_name: normalizeText(name),
      address: (r.address ?? '').trim(),
      city,
      postal_code: postalCode,
      lat: parseCoord(r.latitude),
      lng: parseCoord(r.longitude),
      phone: r.phone_number?.trim() || null,
    });
  }

  const { accepted, dedupedCount } = dedupeCleanRestaurants75m(candidates);
  return { accepted, filteredOutCount, nationalChainsExcluded, dedupedCount };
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

/**
 * Deterministic proportional stratified sample across all Santa Clara County cities
 * (used for Wave 0 cross-county canary validation before launching full Waves 1-3).
 */
export function sampleStratifiedCanary<T extends CleanSeedRestaurant>(
  restaurants: T[],
  targetCount: number,
  seed = 'scc-canary-v1',
): T[] {
  if (targetCount <= 0 || restaurants.length <= targetCount) {
    return [...restaurants];
  }

  const byCity = new Map<string, T[]>();
  for (const r of restaurants) {
    const city = r.city || 'UNKNOWN';
    let arr = byCity.get(city);
    if (!arr) {
      arr = [];
      byCity.set(city, arr);
    }
    arr.push(r);
  }

  // Deterministic order inside each city bucket
  for (const arr of byCity.values()) {
    arr.sort(
      (a, b) =>
        deterministicHashScore(seed, a.external_id) -
        deterministicHashScore(seed, b.external_id),
    );
  }

  const total = restaurants.length;
  const picked: T[] = [];
  const pickedIds = new Set<string>();
  const cities = [...byCity.keys()].sort();

  // First pass: proportional quota per city (at least 1 for cities with >= 5 restaurants)
  for (const city of cities) {
    const arr = byCity.get(city)!;
    const rawQuota = Math.floor((arr.length / total) * targetCount);
    const quota = Math.min(arr.length, rawQuota > 0 ? rawQuota : arr.length >= 5 ? 1 : 0);
    for (let i = 0; i < quota && picked.length < targetCount; i++) {
      picked.push(arr[i]);
      pickedIds.add(arr[i].external_id);
    }
  }

  // Second pass: fill remainder deterministically across remaining restaurants
  if (picked.length < targetCount) {
    const remaining = restaurants
      .filter((r) => !pickedIds.has(r.external_id))
      .sort(
        (a, b) =>
          deterministicHashScore(`${seed}:rem`, a.external_id) -
          deterministicHashScore(`${seed}:rem`, b.external_id),
      );
    for (const r of remaining) {
      if (picked.length >= targetCount) break;
      picked.push(r);
    }
  }

  return picked;
}
