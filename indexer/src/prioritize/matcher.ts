import type { BboxSpec } from '../config.js';
import type { RestaurantRecord } from '../types.js';
import { normalizeBrandKey, normalizeText } from '../utils/text.js';
import { SUBREDDIT_CORE_CITIES } from './presets.js';
import type { MentionThread } from './providers.js';

export interface RestaurantMatchHit {
  restaurantId: number;
  threadId: string;
  createdUtc: number;
  score: number;
  weight: number;
}

export interface UnmatchedCandidateHit {
  normalizedKey: string;
  displayName: string;
  threadId: string;
  subreddit: string;
  score: number;
}

export interface ThreadMatchResult {
  matchedHits: RestaurantMatchHit[];
  unmatchedHits: UnmatchedCandidateHit[];
}

export interface AggregatedUnmatchedCandidate {
  normalizedKey: string;
  candidateName: string;
  uniqueThreads: number;
  totalUpvotes: number;
  subreddits: string[];
}

interface TokenSpan {
  token: string;
  start: number;
  end: number;
}

const MAX_NGRAM_TOKENS = 6;

const TRAILING_SUFFIX_RE =
  /^(.*?)(?:\s+(?:restaurant|restaurants|kitchen|cafe|grill|bar|house|bakery|taqueria|noodle house|tea house|express|eatery))+$/;

const AMBIGUOUS_SINGLE_TOKENS = new Set<string>([
  'house',
  'kitchen',
  'garden',
  'gardens',
  'corner',
  'local',
  'golden',
  'fresh',
  'express',
  'palace',
  'dragon',
  'lotus',
  'royal',
  'pacific',
  'sunrise',
  'sunset',
  'bamboo',
  'orchid',
  'happy',
  'lucky',
  'fusion',
  'taste',
  'tasty',
  'bistro',
  'grill',
  'cafe',
  'bakery',
  'market',
  'deli',
  'place',
  'spot',
  'table',
  'spoon',
  'bowl',
  'plate',
  'cup',
  'tea',
  'coffee',
  'best',
  'good',
  'great',
  'new',
  'old',
  'first',
  'star',
  'king',
  'queen',
  'city',
  'town',
  'village',
  'bay',
  'valley',
  'oak',
  'pine',
  'creek',
  'river',
  'ocean',
  'coast',
  'park',
  'hill',
  'hills',
  'north',
  'south',
  'east',
  'west',
  'central',
  'downtown',
  'uptown',
  'midtown',
  'harbor',
  'station',
  'plaza',
  'square',
  'center',
  'craft',
  'union',
  'mission',
  'richmond',
  'eatery',
  'diner',
  'pub',
  'tavern',
  'lounge',
  'club',
  'corner',
  'factory',
  'company',
  'brothers',
  'sisters',
  'family',
  'famous',
  'original',
  'authentic',
  'classic',
  'modern',
  'urban',
  'street',
  'food',
  'foods',
  'eat',
  'eats',
  'dining',
  'order',
  'online',
  'menu',
  'home',
  'store',
  'shop',
  'california',
  'francisco',
  'jose',
  'oakland',
  'berkeley',
  'fremont',
  'sunnyvale',
  'cupertino',
  'clara',
  'mateo',
  'angeles',
  'irvine',
  'anaheim',
  'york',
  'brooklyn',
  'queens',
  'manhattan',
]);

const BARE_DISH_OR_CUISINE_TERMS = new Set<string>([
  'pho',
  'banh mi',
  'dim sum',
  'pad thai',
  'pad see ew',
  'ramen',
  'udon',
  'soba',
  'sushi',
  'sashimi',
  'omakase',
  'izakaya',
  'taco',
  'tacos',
  'burrito',
  'burritos',
  'quesadilla',
  'enchilada',
  'tamales',
  'birria',
  'pizza',
  'boba',
  'bubble tea',
  'boba tea',
  'milk tea',
  'hot pot',
  'hotpot',
  'shabu',
  'shabu shabu',
  'sukiyaki',
  'fried chicken',
  'ice cream',
  'gelato',
  'frozen yogurt',
  'fried rice',
  'spring roll',
  'spring rolls',
  'egg roll',
  'egg rolls',
  'xiao long bao',
  'soup dumpling',
  'soup dumplings',
  'dumpling',
  'dumplings',
  'dan dan',
  'dan dan noodles',
  'bun bo hue',
  'com tam',
  'cha gio',
  'khao soi',
  'tikka masala',
  'chicken tikka masala',
  'butter chicken',
  'naan',
  'biryani',
  'dosa',
  'samosa',
  'tandoori',
  'beef noodle',
  'beef noodle soup',
  'poke',
  'poke bowl',
  'acai',
  'acai bowl',
  'korean bbq',
  'kbbq',
  'barbecue',
  'bbq',
  'curry',
  'green curry',
  'red curry',
  'massaman curry',
  'katsu',
  'tonkatsu',
  'teriyaki',
  'yakitori',
  'takoyaki',
  'okonomiyaki',
  'bibimbap',
  'bulgogi',
  'kimchi',
  'japchae',
  'tteokbokki',
  'sundubu',
  'noodle',
  'noodles',
  'pasta',
  'lasagna',
  'risotto',
  'sandwich',
  'sandwiches',
  'burger',
  'burgers',
  'cheeseburger',
  'steak',
  'steakhouse',
  'seafood',
  'oysters',
  'crab',
  'lobster',
  'salad',
  'soup',
  'rice',
  'bread',
  'bakery',
  'cake',
  'pastry',
  'pastries',
  'croissant',
  'donuts',
  'doughnuts',
  'dessert',
  'desserts',
  'shawarma',
  'falafel',
  'gyro',
  'hummus',
  'kebab',
  'wings',
  'chicken wings',
  'brunch',
  'breakfast',
  'lunch',
  'dinner',
  'thai',
  'thai food',
  'vietnamese',
  'vietnamese food',
  'chinese',
  'chinese food',
  'korean',
  'korean food',
  'japanese',
  'japanese food',
  'mexican',
  'mexican food',
  'indian',
  'indian food',
  'italian',
  'italian food',
  'american',
  'american food',
  'ethiopian',
  'ethiopian food',
  'peruvian',
  'peruvian food',
  'mediterranean',
  'mediterranean food',
  'filipino',
  'filipino food',
  'taiwanese',
  'taiwanese food',
  'cantonese',
  'sichuan',
  'szechuan',
  'hawaiian',
]);

const CITY_SHORTHAND_MAP: Record<string, string> = {
  sj: 'san jose',
  dtsj: 'downtown san jose',
  sf: 'san francisco',
  pa: 'palo alto',
  dtpa: 'downtown palo alto',
  mv: 'mountain view',
  dtmv: 'downtown mountain view',
  rwc: 'redwood city',
  sc: 'santa clara',
  wc: 'walnut creek',
  ssf: 'south san francisco',
  oak: 'oakland',
  la: 'los angeles',
  dtla: 'downtown los angeles',
  oc: 'orange county',
  nyc: 'new york',
  bk: 'brooklyn',
  lic: 'long island city',
};

const NEIGHBORHOOD_TO_CITY: Array<[RegExp, string]> = [
  [/\bwillow glen\b/, 'san jose'],
  [/\bjapantown\b/, 'san jose'],
  [/\bberryessa\b/, 'san jose'],
  [/\balmaden\b/, 'san jose'],
  [/\bevergreen\b/, 'san jose'],
  [/\bcambrian\b/, 'san jose'],
  [/\bsantana row\b/, 'san jose'],
  [/\bsoma\b/, 'san francisco'],
  [/\bmission district\b/, 'san francisco'],
  [/\binner sunset\b/, 'san francisco'],
  [/\bouter sunset\b/, 'san francisco'],
  [/\binner richmond\b/, 'san francisco'],
  [/\bouter richmond\b/, 'san francisco'],
  [/\bnorth beach\b/, 'san francisco'],
  [/\bhayes valley\b/, 'san francisco'],
  [/\bnoe valley\b/, 'san francisco'],
  [/\bdogpatch\b/, 'san francisco'],
  [/\bhaight\b/, 'san francisco'],
  [/\btemescal\b/, 'oakland'],
  [/\brockridge\b/, 'oakland'],
  [/\bpiedmont ave\b/, 'oakland'],
  [/\bjack london\b/, 'oakland'],
  [/\bkoreatown\b/, 'los angeles'],
  [/\blittle tokyo\b/, 'los angeles'],
  [/\bsawtelle\b/, 'los angeles'],
  [/\bsilver lake\b/, 'los angeles'],
  [/\becho park\b/, 'los angeles'],
  [/\bwilliamsburg\b/, 'brooklyn'],
  [/\bastoria\b/, 'queens'],
  [/\bflushing\b/, 'queens'],
  [/\beast village\b/, 'new york'],
  [/\bwest village\b/, 'new york'],
  [/\blower east side\b/, 'new york'],
];

const STREET_SUFFIX_RE =
  /\b(rd|road|st|street|ave|avenue|blvd|boulevard|dr|drive|ln|lane|ct|court|way|pkwy|parkway|pl|plaza|cir|circle)\b/g;

const STREET_SUFFIX_SYNONYMS: Record<string, string> = {
  rd: 'road',
  road: 'rd',
  st: 'street',
  street: 'st',
  ave: 'avenue',
  avenue: 'ave',
  blvd: 'boulevard',
  boulevard: 'blvd',
  dr: 'drive',
  drive: 'dr',
  ln: 'lane',
  lane: 'ln',
  ct: 'court',
  court: 'ct',
  pkwy: 'parkway',
  parkway: 'pkwy',
  pl: 'plaza',
  plaza: 'pl',
  cir: 'circle',
  circle: 'cir',
};

const RECOMMENDATION_CUE_RE =
  /\b(?:best|favorite|favourite|fav|recommend|recommended|recommendations|recs|try|tried|spot|spots|place|places|restaurant|restaurants|eat|eats|dinner|lunch|brunch|breakfast|ordered|went to|love|loving|check out|go to|hit up|craving|underrated|hidden gem|worth|visit)\b/i;

const NON_CANDIDATE_PHRASES = new Set<string>([
  'bay area',
  'south bay',
  'east bay',
  'north bay',
  'peninsula',
  'silicon valley',
  'orange county',
  'los angeles',
  'new york',
  'new york city',
  'san jose',
  'san francisco',
  'palo alto',
  'mountain view',
  'santa clara',
  'sunnyvale',
  'cupertino',
  'milpitas',
  'campbell',
  'los gatos',
  'oakland',
  'berkeley',
  'fremont',
  'san mateo',
  'redwood city',
  'daly city',
  'walnut creek',
  'concord',
  'irvine',
  'anaheim',
  'santa ana',
  'costa mesa',
  'brooklyn',
  'queens',
  'manhattan',
  'happy hour',
  'date night',
  'late night',
  'hidden gem',
  'hidden gems',
  'best spot',
  'great spot',
  'great place',
  'good place',
  'favorite place',
  'customer service',
  'wait time',
  'parking lot',
  'food truck',
  'food trucks',
  'food court',
  'thank you',
  'no problem',
  'good luck',
  'pretty good',
  'really good',
  'so good',
  'super good',
  'uber eats',
  'door dash',
  'doordash',
  'grubhub',
  'postmates',
  'google maps',
  'google reviews',
  'yelp reviews',
  'reddit',
  'tldr',
  'imho',
  'iirc',
  'edit',
  'update',
  'op',
  'this place',
  'that place',
  'my favorite',
  'michelin star',
  'michelin guide',
  'price range',
  'portion size',
  'portion sizes',
]);

const WORD_RUN_RE =
  /[a-zA-Z0-9\u00C0-\u024F\u0300-\u036f\u1E00-\u1EFF\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+(?:['’][a-zA-Z0-9\u00C0-\u024F\u0300-\u036f\u1E00-\u1EFF]+)*/g;

const BOLD_CANDIDATE_RE = /\*\*([^*\n]{3,60})\*\*/g;
const QUOTED_CANDIDATE_RE = /"([^"\n]{3,60})"/g;
const TITLE_CASE_PHRASE_RE =
  /\b([A-Z][a-zA-Z0-9'’&-]{1,20}(?:\s+(?:(?:of|and|the|de|la|el|&)\s+)?[A-Z][a-zA-Z0-9'’&-]{1,20}){1,3})\b/g;

function normalizeForMatch(raw: string): string {
  return normalizeText(raw.replace(/['’]/g, ''));
}

function isValidMatchAlias(alias: string): boolean {
  if (!alias) return false;
  const compact = alias.replace(/\s+/g, '');
  if (compact.length < 4 || alias.length < 4) return false;
  const tokens = alias.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > MAX_NGRAM_TOKENS) return false;
  if (tokens.length === 1) {
    const tok = tokens[0];
    if (tok.length < 4) return false;
    if (AMBIGUOUS_SINGLE_TOKENS.has(tok)) return false;
  }
  if (BARE_DISH_OR_CUISINE_TERMS.has(alias)) return false;
  return true;
}

export function buildRestaurantMatchAliases(name: string): string[] {
  const aliases = new Set<string>();
  const seeds = new Set<string>();

  const trimmed = name.trim();
  if (!trimmed) return [];

  seeds.add(normalizeForMatch(trimmed));
  seeds.add(normalizeText(trimmed));
  seeds.add(normalizeBrandKey(trimmed));
  seeds.add(normalizeForMatch(trimmed.replace(/&/g, ' and ')));
  seeds.add(normalizeForMatch(trimmed.replace(/\band\b/gi, ' & ')));
  seeds.add(normalizeBrandKey(trimmed.replace(/&/g, ' and ')));

  for (const seed of seeds) {
    if (!seed) continue;
    if (isValidMatchAlias(seed)) {
      aliases.add(seed);
    }

    // Trailing-only suffix stripping (never strips leading words like "House of ...")
    const match = seed.match(TRAILING_SUFFIX_RE);
    if (match && match[1]) {
      const stem = match[1].trim();
      const stemTokens = stem.split(' ').filter(Boolean);
      const allowSingleStem =
        stemTokens.length === 1 &&
        stemTokens[0].length >= 6 &&
        !AMBIGUOUS_SINGLE_TOKENS.has(stemTokens[0]) &&
        !BARE_DISH_OR_CUISINE_TERMS.has(stemTokens[0]);
      if ((stemTokens.length >= 2 || allowSingleStem) && isValidMatchAlias(stem)) {
        aliases.add(stem);
      }
    }
  }

  return Array.from(aliases);
}

function tokenizeWithSpans(rawText: string): TokenSpan[] {
  const spans: TokenSpan[] = [];
  WORD_RUN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD_RUN_RE.exec(rawText)) !== null) {
    const norm = normalizeForMatch(m[0]);
    if (!norm) continue;
    const parts = norm.split(' ').filter(Boolean);
    for (const part of parts) {
      spans.push({
        token: part,
        start: m.index,
        end: m.index + m[0].length,
      });
    }
  }
  return spans;
}

function isInsideBbox(
  lat: number | null,
  lng: number | null,
  bbox: BboxSpec,
): boolean {
  if (lat === null || lng === null) return false;
  return (
    lng >= bbox.minLon &&
    lng <= bbox.maxLon &&
    lat >= bbox.minLat &&
    lat <= bbox.maxLat
  );
}

interface StreetInfo {
  houseNumber: string | null;
  streetVariants: string[];
  streetStems: string[];
}

const LEADING_DIRECTIONAL_RE = /^(?:n|s|e|w|ne|nw|se|sw|north|south|east|west)\s+/;

function extractStreetInfo(address: string): StreetInfo | null {
  const raw = address.trim();
  if (!raw) return null;
  const numMatch = raw.match(/^\s*(\d{2,6})[a-zA-Z-]?\s+(.+)$/);
  const houseNumber = numMatch ? numMatch[1] : null;
  let rest = numMatch ? numMatch[2] : raw;
  rest = rest.replace(/\b(?:ste|suite|unit|apt|bldg|fl|floor)\b.*$/i, '');
  rest = rest.replace(/#.*$/, '');
  const streetCore = normalizeForMatch(rest);
  if (!streetCore) return null;

  const cores = new Set<string>([streetCore]);
  const noDirCore = streetCore.replace(LEADING_DIRECTIONAL_RE, '').trim();
  if (noDirCore && noDirCore.length >= 4) {
    cores.add(noDirCore);
  }

  const variants = new Set<string>();
  const stems = new Set<string>();

  for (const core of cores) {
    variants.add(core);
    const tokens = core.split(' ').filter(Boolean);
    const lastTok = tokens[tokens.length - 1];
    if (lastTok && STREET_SUFFIX_SYNONYMS[lastTok]) {
      variants.add(
        [...tokens.slice(0, -1), STREET_SUFFIX_SYNONYMS[lastTok]].join(' '),
      );
    }
    const stem = core.replace(STREET_SUFFIX_RE, '').replace(/\s+/g, ' ').trim();
    if (stem.length >= 4) {
      stems.add(stem);
    }
  }

  return {
    houseNumber,
    streetVariants: Array.from(variants),
    streetStems: Array.from(stems),
  };
}

function matchesStreetCue(
  contextNorm: string,
  info: StreetInfo | null,
): boolean {
  if (!info) return false;
  const padded = ` ${contextNorm} `;

  for (const variant of info.streetVariants) {
    if (variant.length >= 4 && padded.includes(` ${variant} `)) {
      return true;
    }
  }

  for (const stem of info.streetStems) {
    if (
      info.houseNumber &&
      padded.includes(` ${info.houseNumber} ${stem} `)
    ) {
      return true;
    }
    const stemTokens = stem.split(' ').filter(Boolean);
    if (stemTokens.length >= 2 && padded.includes(` ${stem} `)) {
      return true;
    }
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prepRe = new RegExp(
      `\\b(?:on|off|at|near|along)\\s+${escapedStem}\\b`,
    );
    if (prepRe.test(contextNorm)) {
      return true;
    }
  }

  return false;
}

function expandCityShorthand(contextNorm: string): string {
  const expanded = contextNorm
    .split(' ')
    .map((tok) => CITY_SHORTHAND_MAP[tok] ?? tok)
    .join(' ');
  const extraCities: string[] = [];
  for (const [re, city] of NEIGHBORHOOD_TO_CITY) {
    if (re.test(expanded)) {
      extraCities.push(city);
    }
  }
  return extraCities.length > 0
    ? `${expanded} ${extraCities.join(' ')}`
    : expanded;
}

const TRAILING_STREET_SUFFIX_CANDIDATE_RE =
  /\b(?:rd|road|st|street|ave|avenue|blvd|boulevard|dr|drive|ln|lane|ct|court|pkwy|parkway|expy|expressway)$/;

function isStopwordOrInvalidCandidate(
  rawPhrase: string,
  normPhrase: string,
): boolean {
  if (!normPhrase || normPhrase.length < 4 || rawPhrase.length > 55) {
    return true;
  }
  const tokens = normPhrase.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 5) return true;
  if (tokens.length === 1 && AMBIGUOUS_SINGLE_TOKENS.has(tokens[0])) {
    return true;
  }
  if (BARE_DISH_OR_CUISINE_TERMS.has(normPhrase)) return true;
  if (NON_CANDIDATE_PHRASES.has(normPhrase)) return true;
  if (tokens.length >= 2 && TRAILING_STREET_SUFFIX_CANDIDATE_RE.test(normPhrase)) {
    return true;
  }
  if (/^\d+(?:\s+\d+)*$/.test(normPhrase)) return true;
  return false;
}

export class RestaurantMatcher {
  private readonly scopedRestaurants: RestaurantRecord[];
  private readonly restaurantById = new Map<number, RestaurantRecord>();
  private readonly presetCities: string[];
  private readonly aliasIndex = new Map<string, RestaurantRecord[]>();
  private readonly streetInfoById = new Map<number, StreetInfo | null>();
  private readonly cityNormById = new Map<number, string>();
  private readonly knownBrandKeys = new Set<string>();

  constructor(
    allRestaurants: RestaurantRecord[],
    bbox: BboxSpec | null,
    presetCities: string[] = [],
  ) {
    this.presetCities = presetCities;
    const presetCitySet = new Set(
      presetCities.map((c) => normalizeForMatch(c)),
    );

    if (bbox === null) {
      this.scopedRestaurants = [...allRestaurants];
    } else {
      this.scopedRestaurants = allRestaurants.filter((r) => {
        if (r.lat !== null && r.lng !== null) {
          return isInsideBbox(r.lat, r.lng, bbox);
        }
        const cityNorm = normalizeForMatch(r.city);
        return presetCitySet.size === 0 || presetCitySet.has(cityNorm);
      });
    }

    for (const r of this.scopedRestaurants) {
      this.restaurantById.set(r.id, r);
      this.streetInfoById.set(r.id, extractStreetInfo(r.address));
      this.cityNormById.set(r.id, normalizeForMatch(r.city));

      const bk = normalizeBrandKey(r.name);
      if (bk) this.knownBrandKeys.add(bk);

      const aliases = buildRestaurantMatchAliases(r.name);
      for (const alias of aliases) {
        const list = this.aliasIndex.get(alias);
        if (list) {
          if (!list.some((existing) => existing.id === r.id)) {
            list.push(r);
          }
        } else {
          this.aliasIndex.set(alias, [r]);
        }
      }
    }
  }

  public get scopedCount(): number {
    return this.scopedRestaurants.length;
  }

  private disambiguate(
    candidates: RestaurantRecord[],
    threadTitle: string,
    snippet: string,
    subreddit: string,
  ): RestaurantRecord[] {
    if (candidates.length <= 1) return candidates;

    const contextNorm = normalizeForMatch(`${threadTitle} ${snippet}`);

    // 1. Street / address disambiguation
    const streetMatches = candidates.filter((c) =>
      matchesStreetCue(contextNorm, this.streetInfoById.get(c.id) ?? null),
    );
    let narrowed =
      streetMatches.length > 0 && streetMatches.length < candidates.length
        ? streetMatches
        : candidates;

    if (narrowed.length <= 1) return narrowed;

    // 2. City / neighborhood disambiguation
    const expanded = ` ${expandCityShorthand(contextNorm)} `;
    const cityMatches = narrowed.filter((c) => {
      const cityNorm = this.cityNormById.get(c.id);
      return Boolean(cityNorm && expanded.includes(` ${cityNorm} `));
    });
    if (cityMatches.length > 0 && cityMatches.length < narrowed.length) {
      narrowed = cityMatches;
    }

    if (narrowed.length <= 1) return narrowed;

    // 3. Deterministic top-3 ranking:
    // inSubCoreCities DESC -> website_url IS NOT NULL DESC -> overture_id IS NOT NULL DESC -> id ASC
    const subCoreList =
      SUBREDDIT_CORE_CITIES[subreddit.toLowerCase()] ?? this.presetCities;
    const subCoreSet = new Set(
      subCoreList.map((c) => normalizeForMatch(c)),
    );

    const sorted = [...narrowed].sort((a, b) => {
      const aInCore = subCoreSet.has(this.cityNormById.get(a.id) ?? '') ? 1 : 0;
      const bInCore = subCoreSet.has(this.cityNormById.get(b.id) ?? '') ? 1 : 0;
      if (bInCore !== aInCore) return bInCore - aInCore;

      const aHasSite = a.website_url ? 1 : 0;
      const bHasSite = b.website_url ? 1 : 0;
      if (bHasSite !== aHasSite) return bHasSite - aHasSite;

      const aHasOverture = a.overture_id ? 1 : 0;
      const bHasOverture = b.overture_id ? 1 : 0;
      if (bHasOverture !== aHasOverture) return bHasOverture - aHasOverture;

      return a.id - b.id;
    });

    return sorted.slice(0, 3);
  }

  private scanSegment(
    rawText: string,
    thread: MentionThread,
    bestWeightById: Map<number, number>,
  ): void {
    if (!rawText) return;
    const spans = tokenizeWithSpans(rawText);
    if (spans.length === 0) return;

    let i = 0;
    while (i < spans.length) {
      let matchedLen = 0;
      let matchedCandidates: RestaurantRecord[] | undefined;

      const maxLen = Math.min(MAX_NGRAM_TOKENS, spans.length - i);
      for (let len = maxLen; len >= 1; len--) {
        const ngram = spans
          .slice(i, i + len)
          .map((s) => s.token)
          .join(' ');
        const hits = this.aliasIndex.get(ngram);
        if (hits && hits.length > 0) {
          matchedLen = len;
          matchedCandidates = hits;
          break;
        }
      }

      if (matchedCandidates && matchedLen > 0) {
        const matchStart = spans[i].start;
        const matchEnd = spans[i + matchedLen - 1].end;
        const ctxStart = Math.max(0, matchStart - 120);
        const ctxEnd = Math.min(rawText.length, matchEnd + 120);
        const snippet = rawText.slice(ctxStart, ctxEnd);

        const resolved = this.disambiguate(
          matchedCandidates,
          thread.title,
          snippet,
          thread.subreddit,
        );
        const weight = 1 / resolved.length;
        for (const r of resolved) {
          const prev = bestWeightById.get(r.id) ?? 0;
          if (weight > prev) {
            bestWeightById.set(r.id, weight);
          }
        }
        i += matchedLen;
      } else {
        i++;
      }
    }
  }

  private extractCandidatesFromText(
    rawText: string,
    thread: MentionThread,
    isGeneralSub: boolean,
    matchedAliasKeysInThread: Set<string>,
    seenCandidatesInThread: Map<string, UnmatchedCandidateHit>,
  ): void {
    if (!rawText) return;
    const threadHasTitleCue = RECOMMENDATION_CUE_RE.test(thread.title);
    const isDedicated = !isGeneralSub;

    const considerCandidate = (
      rawCandidate: string,
      startIdx: number,
      endIdx: number,
      requireTwoTokens: boolean,
    ) => {
      const cleaned = rawCandidate
        .replace(/^[\s.,:;!?'"()[\]-]+|[\s.,:;!?'"()[\]-]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned || cleaned.length < 4 || cleaned.length > 55) return;

      const norm = normalizeForMatch(cleaned);
      if (!norm) return;
      const tokens = norm.split(' ').filter(Boolean);
      if (requireTwoTokens && tokens.length < 2) return;
      if (isStopwordOrInvalidCandidate(cleaned, norm)) return;

      // Skip if known in scoped dictionary or already matched in this thread
      if (this.aliasIndex.has(norm)) return;
      if (matchedAliasKeysInThread.has(norm)) return;
      const brandKey = normalizeBrandKey(cleaned);
      if (brandKey && (this.aliasIndex.has(brandKey) || this.knownBrandKeys.has(brandKey))) {
        return;
      }

      if (!isDedicated && !threadHasTitleCue) {
        const localStart = Math.max(0, startIdx - 150);
        const localEnd = Math.min(rawText.length, endIdx + 150);
        const localSlice = rawText.slice(localStart, localEnd);
        if (!RECOMMENDATION_CUE_RE.test(localSlice)) return;
      }

      if (!seenCandidatesInThread.has(norm)) {
        seenCandidatesInThread.set(norm, {
          normalizedKey: norm,
          displayName: cleaned,
          threadId: thread.id,
          subreddit: thread.subreddit,
          score: Math.max(0, thread.score),
        });
      }
    };

    let m: RegExpExecArray | null;

    BOLD_CANDIDATE_RE.lastIndex = 0;
    while ((m = BOLD_CANDIDATE_RE.exec(rawText)) !== null) {
      considerCandidate(m[1], m.index, m.index + m[0].length, false);
    }

    QUOTED_CANDIDATE_RE.lastIndex = 0;
    while ((m = QUOTED_CANDIDATE_RE.exec(rawText)) !== null) {
      considerCandidate(m[1], m.index, m.index + m[0].length, false);
    }

    TITLE_CASE_PHRASE_RE.lastIndex = 0;
    while ((m = TITLE_CASE_PHRASE_RE.exec(rawText)) !== null) {
      const phrase = m[1];
      const words = phrase.split(/\s+/);
      if (words.length < 2 || words.length > 4) continue;
      const capWords = words.filter((w) => /^[A-Z]/.test(w)).length;
      if (capWords < 2) continue;
      considerCandidate(phrase, m.index, m.index + m[0].length, true);
    }
  }

  public matchThread(
    thread: MentionThread,
    isGeneralSub = false,
  ): ThreadMatchResult {
    const bestWeightById = new Map<number, number>();
    const postBody = thread.selftext
      ? `${thread.title}\n${thread.selftext}`
      : thread.title;

    this.scanSegment(postBody, thread, bestWeightById);
    for (const c of thread.comments) {
      this.scanSegment(c.body, thread, bestWeightById);
    }

    const matchedAliasKeysInThread = new Set<string>();
    const matchedHits: RestaurantMatchHit[] = [];
    for (const [restaurantId, weight] of bestWeightById.entries()) {
      matchedHits.push({
        restaurantId,
        threadId: thread.id,
        createdUtc: thread.createdUtc,
        score: Math.max(0, thread.score),
        weight,
      });
      const r = this.restaurantById.get(restaurantId);
      if (r) {
        for (const a of buildRestaurantMatchAliases(r.name)) {
          matchedAliasKeysInThread.add(a);
        }
      }
    }

    const seenCandidates = new Map<string, UnmatchedCandidateHit>();
    this.extractCandidatesFromText(
      postBody,
      thread,
      isGeneralSub,
      matchedAliasKeysInThread,
      seenCandidates,
    );
    for (const c of thread.comments) {
      this.extractCandidatesFromText(
        c.body,
        thread,
        isGeneralSub,
        matchedAliasKeysInThread,
        seenCandidates,
      );
    }

    return {
      matchedHits,
      unmatchedHits: Array.from(seenCandidates.values()),
    };
  }
}

export class UnmatchedCandidateAccumulator {
  private readonly byKey = new Map<
    string,
    {
      displayCounts: Map<string, number>;
      threads: Map<string, number>;
      subreddits: Set<string>;
    }
  >();

  public addHits(hits: UnmatchedCandidateHit[]): void {
    for (const h of hits) {
      let bucket = this.byKey.get(h.normalizedKey);
      if (!bucket) {
        bucket = {
          displayCounts: new Map<string, number>(),
          threads: new Map<string, number>(),
          subreddits: new Set<string>(),
        };
        this.byKey.set(h.normalizedKey, bucket);
      }
      bucket.displayCounts.set(
        h.displayName,
        (bucket.displayCounts.get(h.displayName) ?? 0) + 1,
      );
      const prevScore = bucket.threads.get(h.threadId);
      if (prevScore === undefined || h.score > prevScore) {
        bucket.threads.set(h.threadId, Math.max(0, h.score));
      }
      bucket.subreddits.add(h.subreddit);
    }
  }

  public getCandidates(minGapThreads = 3): AggregatedUnmatchedCandidate[] {
    const out: AggregatedUnmatchedCandidate[] = [];
    for (const [normalizedKey, bucket] of this.byKey.entries()) {
      const uniqueThreads = bucket.threads.size;
      if (uniqueThreads < minGapThreads) continue;

      let candidateName = normalizedKey;
      let bestCount = -1;
      for (const [name, cnt] of bucket.displayCounts.entries()) {
        if (cnt > bestCount) {
          bestCount = cnt;
          candidateName = name;
        }
      }

      let totalUpvotes = 0;
      for (const s of bucket.threads.values()) {
        totalUpvotes += s;
      }

      out.push({
        normalizedKey,
        candidateName,
        uniqueThreads,
        totalUpvotes,
        subreddits: Array.from(bucket.subreddits).sort(),
      });
    }

    return out.sort((a, b) => {
      if (b.uniqueThreads !== a.uniqueThreads) {
        return b.uniqueThreads - a.uniqueThreads;
      }
      if (b.totalUpvotes !== a.totalUpvotes) {
        return b.totalUpvotes - a.totalUpvotes;
      }
      return a.normalizedKey.localeCompare(b.normalizedKey);
    });
  }
}
