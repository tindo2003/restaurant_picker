import { resolveRestaurantState } from '../config.js';
import { foldVietnameseD, safeParseStringArray } from '../db/fts.js';
import type { MenuStore } from '../db/store.js';
import type { RestaurantRecord } from '../types.js';
import { normalizeText } from '../utils/text.js';

export interface GeoTarget {
  name: string;
  address?: string | null;
  city?: string | null;
  postal_code?: string | null;
  phone?: string | null;
  state?: string | null;
  lat?: number | null;
  lng?: number | null;
  source?: string | null;
}

export type GeoVerdict = 'pass' | 'suspicious' | 'reject';

export interface GeoAssessment {
  verdict: GeoVerdict;
  confidence: number;
  reasons: string[];
  detectedStates: string[];
  detectedCities: string[];
}

export interface GeoAuditOptions {
  quarantine?: boolean;
  limit?: number;
  onlyGolden?: boolean;
  restaurantIds?: number[];
  onProgress?: (msg: string) => void;
}

export interface GeoAuditFlaggedRestaurant {
  id: number;
  name: string;
  city: string;
  postal_code: string;
  website_url: string | null;
  fallback_url: string | null;
  website_source: string | null;
  verdict: 'suspicious' | 'reject';
  confidence: number;
  reasons: string[];
  detectedStates: string[];
  detectedCities: string[];
  dishCount: number;
  snapshotCount: number;
  quarantined: boolean;
}

export interface GeoAuditSummary {
  inspected: number;
  passed: number;
  suspicious: number;
  rejected: number;
  quarantined: number;
  dishesRemoved: number;
  snapshotsRemoved: number;
  dryRun: boolean;
  flagged: GeoAuditFlaggedRestaurant[];
}

/**
 * Valid 3-digit ZIP prefix ranges per US state / DC so `<STATE> <ZIP5>`
 * pattern matching has near-zero false positives on arbitrary text.
 */
const US_STATE_ZIP3_RANGES: Record<string, ReadonlyArray<readonly [number, number]>> = {
  AL: [[350, 369]],
  AK: [[995, 999]],
  AZ: [[850, 865]],
  AR: [[716, 729]],
  CA: [[900, 961]],
  CO: [[800, 816]],
  CT: [[60, 69]],
  DE: [[197, 199]],
  DC: [[200, 205], [569, 569]],
  FL: [[320, 349]],
  GA: [[300, 319], [398, 399]],
  HI: [[967, 968]],
  ID: [[832, 838]],
  IL: [[600, 629]],
  IN: [[460, 479]],
  IA: [[500, 528]],
  KS: [[660, 679]],
  KY: [[400, 427]],
  LA: [[700, 714]],
  ME: [[39, 49]],
  MD: [[206, 219]],
  MA: [[10, 27], [55, 55]],
  MI: [[480, 499]],
  MN: [[550, 567]],
  MS: [[386, 397]],
  MO: [[630, 658]],
  MT: [[590, 599]],
  NE: [[680, 693]],
  NV: [[889, 898]],
  NH: [[30, 38]],
  NJ: [[70, 89]],
  NM: [[870, 884]],
  NY: [[100, 149], [5, 5], [63, 63]],
  NC: [[270, 289]],
  ND: [[580, 588]],
  OH: [[430, 459]],
  OK: [[730, 749]],
  OR: [[970, 979]],
  PA: [[150, 196]],
  RI: [[28, 29]],
  SC: [[290, 299]],
  SD: [[570, 577]],
  TN: [[370, 385]],
  TX: [[750, 799], [733, 733], [885, 885]],
  UT: [[840, 847]],
  VT: [[50, 59]],
  VA: [[201, 201], [220, 246]],
  WA: [[980, 994]],
  WV: [[247, 268]],
  WI: [[530, 549]],
  WY: [[820, 831]],
};

const FULL_STATE_NAME_TO_CODE: Record<string, string> = {
  alabama: 'AL',
  alaska: 'AK',
  arizona: 'AZ',
  arkansas: 'AR',
  california: 'CA',
  colorado: 'CO',
  connecticut: 'CT',
  delaware: 'DE',
  'district of columbia': 'DC',
  florida: 'FL',
  georgia: 'GA',
  hawaii: 'HI',
  idaho: 'ID',
  illinois: 'IL',
  indiana: 'IN',
  iowa: 'IA',
  kansas: 'KS',
  kentucky: 'KY',
  louisiana: 'LA',
  maine: 'ME',
  maryland: 'MD',
  massachusetts: 'MA',
  michigan: 'MI',
  minnesota: 'MN',
  mississippi: 'MS',
  missouri: 'MO',
  montana: 'MT',
  nebraska: 'NE',
  nevada: 'NV',
  'new hampshire': 'NH',
  'new jersey': 'NJ',
  'new mexico': 'NM',
  'new york': 'NY',
  'north carolina': 'NC',
  'north dakota': 'ND',
  ohio: 'OH',
  oklahoma: 'OK',
  oregon: 'OR',
  pennsylvania: 'PA',
  'rhode island': 'RI',
  'south carolina': 'SC',
  'south dakota': 'SD',
  tennessee: 'TN',
  texas: 'TX',
  utah: 'UT',
  vermont: 'VT',
  virginia: 'VA',
  washington: 'WA',
  'west virginia': 'WV',
  wisconsin: 'WI',
  wyoming: 'WY',
};

const STATE_CODE_TO_FULL_NAME: Record<string, string> = Object.fromEntries(
  Object.entries(FULL_STATE_NAME_TO_CODE).map(([name, code]) => [code, name]),
);

const CANADIAN_PROVINCE_CODES = new Set([
  'ON',
  'BC',
  'QC',
  'AB',
  'MB',
  'SK',
  'NS',
  'NB',
  'NL',
  'PE',
]);

/**
 * Unambiguous city / borough / metro tokens mapped to their state or province.
 * Deliberately excludes cross-state city collisions (e.g. albany, ontario, newark,
 * richmond, fremont, saratoga, oakland, pasadena, glendale, san antonio, fairfax)
 * and international cuisine names (hanoi, saigon, hue, tokyo, seoul, taipei, etc.).
 */
const OUT_OF_STATE_CITY_TO_STATE: Record<string, string> = {
  // CA (used when targetState !== 'CA', e.g. NY targets catching CA websites)
  california: 'CA',
  'los-angeles': 'CA',
  losangeles: 'CA',
  'los angeles': 'CA',
  'san-francisco': 'CA',
  sanfrancisco: 'CA',
  'san francisco': 'CA',
  'san-jose': 'CA',
  sanjose: 'CA',
  'san jose': 'CA',
  'san-diego': 'CA',
  sandiego: 'CA',
  'san diego': 'CA',
  sacramento: 'CA',
  'beverly-hills': 'CA',
  beverlyhills: 'CA',
  'beverly hills': 'CA',
  'santa-monica': 'CA',
  santamonica: 'CA',
  'santa monica': 'CA',
  'silicon-valley': 'CA',
  siliconvalley: 'CA',
  'silicon valley': 'CA',
  'bay-area': 'CA',
  bayarea: 'CA',
  'bay area': 'CA',
  'orange-county': 'CA',
  orangecounty: 'CA',
  'orange county': 'CA',
  cupertino: 'CA',
  sunnyvale: 'CA',
  anaheim: 'CA',
  irvine: 'CA',
  socal: 'CA',
  norcal: 'CA',
  boston: 'MA',
  dorchester: 'MA',
  allston: 'MA',
  brookline: 'MA',
  massachusetts: 'MA',
  nyc: 'NY',
  newyork: 'NY',
  'new-york': 'NY',
  'new york': 'NY',
  brooklyn: 'NY',
  queens: 'NY',
  manhattan: 'NY',
  bronx: 'NY',
  flushing: 'NY',
  'staten-island': 'NY',
  statenisland: 'NY',
  'staten island': 'NY',
  'long-island': 'NY',
  longisland: 'NY',
  'long island': 'NY',
  hoboken: 'NJ',
  'jersey-city': 'NJ',
  jerseycity: 'NJ',
  'jersey city': 'NJ',
  'new-jersey': 'NJ',
  newjersey: 'NJ',
  'new jersey': 'NJ',
  chicago: 'IL',
  chicagoland: 'IL',
  evanston: 'IL',
  naperville: 'IL',
  skokie: 'IL',
  illinois: 'IL',
  seattle: 'WA',
  bellevue: 'WA',
  tacoma: 'WA',
  spokane: 'WA',
  redmond: 'WA',
  kirkland: 'WA',
  lynnwood: 'WA',
  renton: 'WA',
  portland: 'OR',
  beaverton: 'OR',
  oregon: 'OR',
  houston: 'TX',
  dallas: 'TX',
  austin: 'TX',
  'fort-worth': 'TX',
  fortworth: 'TX',
  'fort worth': 'TX',
  plano: 'TX',
  'el-paso': 'TX',
  elpaso: 'TX',
  'el paso': 'TX',
  'sugar-land': 'TX',
  sugarland: 'TX',
  'sugar land': 'TX',
  texas: 'TX',
  dfw: 'TX',
  miami: 'FL',
  orlando: 'FL',
  tampa: 'FL',
  jacksonville: 'FL',
  'fort-lauderdale': 'FL',
  fortlauderdale: 'FL',
  'fort lauderdale': 'FL',
  'boca-raton': 'FL',
  bocaraton: 'FL',
  'boca raton': 'FL',
  tallahassee: 'FL',
  hialeah: 'FL',
  florida: 'FL',
  atlanta: 'GA',
  savannah: 'GA',
  alpharetta: 'GA',
  marietta: 'GA',
  georgia: 'GA',
  denver: 'CO',
  boulder: 'CO',
  'colorado-springs': 'CO',
  coloradosprings: 'CO',
  'colorado springs': 'CO',
  colorado: 'CO',
  vegas: 'NV',
  'las-vegas': 'NV',
  lasvegas: 'NV',
  'las vegas': 'NV',
  reno: 'NV',
  nevada: 'NV',
  philly: 'PA',
  philadelphia: 'PA',
  pittsburgh: 'PA',
  pennsylvania: 'PA',
  phoenix: 'AZ',
  scottsdale: 'AZ',
  tucson: 'AZ',
  arizona: 'AZ',
  'washington-dc': 'DC',
  washingtondc: 'DC',
  'washington dc': 'DC',
  baltimore: 'MD',
  bethesda: 'MD',
  rockville: 'MD',
  'silver-spring': 'MD',
  silverspring: 'MD',
  'silver spring': 'MD',
  maryland: 'MD',
  'falls-church': 'VA',
  fallschurch: 'VA',
  'falls church': 'VA',
  annandale: 'VA',
  virginia: 'VA',
  charlotte: 'NC',
  raleigh: 'NC',
  'chapel-hill': 'NC',
  'chapel hill': 'NC',
  'north-carolina': 'NC',
  'north carolina': 'NC',
  'south-carolina': 'SC',
  'south carolina': 'SC',
  charleston: 'SC',
  cleveland: 'OH',
  cincinnati: 'OH',
  ohio: 'OH',
  detroit: 'MI',
  'ann-arbor': 'MI',
  annarbor: 'MI',
  'ann arbor': 'MI',
  michigan: 'MI',
  minneapolis: 'MN',
  'st-paul': 'MN',
  stpaul: 'MN',
  'st paul': 'MN',
  minnesota: 'MN',
  'st-louis': 'MO',
  stlouis: 'MO',
  'st louis': 'MO',
  'kansas-city': 'MO',
  kansascity: 'MO',
  'kansas city': 'MO',
  missouri: 'MO',
  nashville: 'TN',
  memphis: 'TN',
  knoxville: 'TN',
  tennessee: 'TN',
  'new-orleans': 'LA',
  neworleans: 'LA',
  'new orleans': 'LA',
  'baton-rouge': 'LA',
  'baton rouge': 'LA',
  louisiana: 'LA',
  honolulu: 'HI',
  waikiki: 'HI',
  oahu: 'HI',
  maui: 'HI',
  hawaii: 'HI',
  'salt-lake': 'UT',
  saltlake: 'UT',
  'salt lake': 'UT',
  utah: 'UT',
  hartford: 'CT',
  stamford: 'CT',
  connecticut: 'CT',
  providence: 'RI',
  'rhode-island': 'RI',
  'rhode island': 'RI',
  'new-hampshire': 'NH',
  'new hampshire': 'NH',
  vermont: 'VT',
  milwaukee: 'WI',
  wisconsin: 'WI',
  indianapolis: 'IN',
  indiana: 'IN',
  louisville: 'KY',
  kentucky: 'KY',
  oklahoma: 'OK',
  'oklahoma-city': 'OK',
  'oklahoma city': 'OK',
  omaha: 'NE',
  nebraska: 'NE',
  'des-moines': 'IA',
  'des moines': 'IA',
  iowa: 'IA',
  arkansas: 'AR',
  birmingham: 'AL',
  alabama: 'AL',
  mississippi: 'MS',
  albuquerque: 'NM',
  'new-mexico': 'NM',
  'new mexico': 'NM',
  boise: 'ID',
  idaho: 'ID',
  montana: 'MT',
  wyoming: 'WY',
  delaware: 'DE',
  anchorage: 'AK',
  alaska: 'AK',
  toronto: 'ON',
  vancouver: 'BC',
  montreal: 'QC',
  calgary: 'AB',
  ottawa: 'ON',
  edmonton: 'AB',
  mississauga: 'ON',
  markham: 'ON',
};

/**
 * Single-word city slugs safe to match as hostname prefix/suffix (e.g.
 * `phopasteurboston.net` -> endsWith `boston`, `seattlepho.com` -> startsWith `seattle`).
 */
const HOSTNAME_AFFIX_CITY_SLUGS = Object.keys(OUT_OF_STATE_CITY_TO_STATE).filter(
  (slug) => !slug.includes('-') && !slug.includes(' ') && (slug.length >= 5 || slug === 'nyc'),
);

/**
 * 2-letter US state codes safe to detect in explicit URL location slugs
 * (e.g. `-ma`, `-ny`, `-tx`, `/ma/`, `/locations/tx`).
 * Deliberately excludes codes that collide with English/Spanish/Vietnamese menu words:
 * `in` (dine-in), `or` (eat-or), `me` (near-me / me=tamarind), `de` (tacos-de),
 * `la` (la-plaza / Los Angeles), `co` (coffee-co), `ga` (pho-ga=chicken),
 * `mi` (banh-mi=sandwich/noodles), `pa` (sopa/pa-thai), `mo` (mo-mo), `ne` (bo-ne),
 * `hi`, `ok`, `id`, `al`, `ar`, `ms`, `mt`.
 */
const SAFE_URL_STATE_SLUGS = new Set([
  'ma',
  'ny',
  'tx',
  'nj',
  'il',
  'wa',
  'fl',
  'nv',
  'az',
  'va',
  'md',
  'nc',
  'sc',
  'oh',
  'mn',
  'tn',
  'ct',
  'wi',
  'ut',
  'ky',
  'ks',
  'ia',
  'nm',
  'wy',
  'vt',
  'nh',
  'ri',
  'wv',
  'ak',
  'nd',
  'sd',
  'dc',
]);

/**
 * Bay Area + Santa Clara County cities that serve as positive CA locality confirmation.
 */
const BAY_AREA_CITIES = [
  'san jose',
  'santa clara',
  'sunnyvale',
  'cupertino',
  'mountain view',
  'palo alto',
  'east palo alto',
  'los altos',
  'los altos hills',
  'milpitas',
  'campbell',
  'los gatos',
  'monte sereno',
  'saratoga',
  'morgan hill',
  'gilroy',
  'san martin',
  'stanford',
  'menlo park',
  'redwood city',
  'san mateo',
  'san carlos',
  'burlingame',
  'foster city',
  'fremont',
  'union city',
  'hayward',
  'oakland',
  'berkeley',
  'san francisco',
  'daly city',
  'south san francisco',
  'san bruno',
  'millbrae',
  'half moon bay',
  'santa cruz',
  'scotts valley',
  'capitola',
  'watsonville',
  'livermore',
  'pleasanton',
  'dublin',
  'walnut creek',
  'concord',
  'san ramon',
  'danville',
  'bay area',
  'silicon valley',
  'south bay',
  'santa clara county',
];

const SOCAL_CITIES = [
  'los angeles',
  'los angeles county',
  'koreatown',
  'sawtelle',
  'santa monica',
  'beverly hills',
  'west hollywood',
  'hollywood',
  'silver lake',
  'echo park',
  'dtla',
  'arts district',
  'fairfax',
  'manhattan beach',
  'hermosa beach',
  'redondo beach',
  'torrance',
  'gardena',
  'culver city',
  'venice',
  'marina del rey',
  'pasadena',
  'glendale',
  'burbank',
  'sherman oaks',
  'studio city',
  'north hollywood',
  'encino',
  'woodland hills',
  'alhambra',
  'san gabriel',
  'arcadia',
  'monterey park',
  'rosemead',
  'temple city',
  'rowland heights',
  'hacienda heights',
  'long beach',
  'inglewood',
  'el segundo',
  'hawthorne',
  'downey',
  'whittier',
  'cerritos',
  'pomona',
  'claremont',
  'malibu',
  'anaheim',
  'irvine',
  'santa ana',
  'costa mesa',
  'huntington beach',
  'newport beach',
  'laguna beach',
  'fullerton',
  'garden grove',
  'westminster',
  'little saigon',
  'orange',
  'tustin',
  'buena park',
  'fountain valley',
  'brea',
  'mission viejo',
  'lake forest',
  'laguna niguel',
  'san clemente',
  'dana point',
  'seal beach',
  'yorba linda',
  'placentia',
  'aliso viejo',
  'orange county',
  'socal',
];

const NYC_LOCALITIES = [
  'new york',
  'new york city',
  'nyc',
  'manhattan',
  'brooklyn',
  'queens',
  'bronx',
  'the bronx',
  'staten island',
  'flushing',
  'astoria',
  'jackson heights',
  'long island city',
  'elmhurst',
  'forest hills',
  'sunnyside',
  'woodside',
  'ridgewood',
  'bayside',
  'jamaica',
  'williamsburg',
  'greenpoint',
  'bushwick',
  'park slope',
  'carroll gardens',
  'cobble hill',
  'brooklyn heights',
  'dumbo',
  'sunset park',
  'bay ridge',
  'flatbush',
  'crown heights',
  'fort greene',
  'red hook',
  'harlem',
  'east harlem',
  'washington heights',
  'inwood',
  'soho',
  'tribeca',
  'east village',
  'west village',
  'greenwich village',
  'lower east side',
  'upper east side',
  'upper west side',
  'chelsea',
  'midtown',
  "hell's kitchen",
  'hells kitchen',
  'financial district',
  'flatiron',
  'gramercy',
  'murray hill',
  'kips bay',
  'arthur ave',
  'port richmond',
];

const POSITIVE_CITIES_BY_STATE: Record<string, string[]> = {
  CA: [...BAY_AREA_CITIES, ...SOCAL_CITIES],
  NY: NYC_LOCALITIES,
};

const CA_URL_TOKENS = new Set([
  'sanjose',
  'san-jose',
  'santaclara',
  'santa-clara',
  'sunnyvale',
  'cupertino',
  'mountainview',
  'mountain-view',
  'paloalto',
  'palo-alto',
  'losaltos',
  'los-altos',
  'milpitas',
  'campbell',
  'losgatos',
  'los-gatos',
  'saratoga',
  'morganhill',
  'morgan-hill',
  'gilroy',
  'sanfrancisco',
  'san-francisco',
  'bayarea',
  'bay-area',
  'siliconvalley',
  'silicon-valley',
  'southbay',
  'south-bay',
  'california',
  'norcal',
  // LA County & Orange County
  'losangeles',
  'los-angeles',
  'santamonica',
  'santa-monica',
  'beverlyhills',
  'beverly-hills',
  'westhollywood',
  'west-hollywood',
  'hollywood',
  'silverlake',
  'silver-lake',
  'koreatown',
  'ktown',
  'sawtelle',
  'dtla',
  'fairfax',
  'manhattanbeach',
  'manhattan-beach',
  'pasadena',
  'burbank',
  'glendale',
  'alhambra',
  'sangabriel',
  'san-gabriel',
  'arcadia',
  'gardena',
  'torrance',
  'culvercity',
  'culver-city',
  'longbeach',
  'long-beach',
  'shermanoaks',
  'sherman-oaks',
  'anaheim',
  'irvine',
  'costamesa',
  'costa-mesa',
  'santaana',
  'santa-ana',
  'huntingtonbeach',
  'huntington-beach',
  'newportbeach',
  'newport-beach',
  'lagunabeach',
  'laguna-beach',
  'fullerton',
  'gardengrove',
  'garden-grove',
  'westminster',
  'tustin',
  'buenapark',
  'buena-park',
  'orangecounty',
  'orange-county',
  'socal',
]);

const NY_URL_TOKENS = new Set([
  'nyc',
  'newyork',
  'new-york',
  'newyorkcity',
  'new-york-city',
  'manhattan',
  'brooklyn',
  'bklyn',
  'queens',
  'bronx',
  'statenisland',
  'staten-island',
  'flushing',
  'astoria',
  'jacksonheights',
  'jackson-heights',
  'longislandcity',
  'long-island-city',
  'elmhurst',
  'foresthills',
  'forest-hills',
  'williamsburg',
  'greenpoint',
  'bushwick',
  'parkslope',
  'park-slope',
  'sunsetpark',
  'sunset-park',
  'bayridge',
  'bay-ridge',
  'flatbush',
  'harlem',
  'soho',
  'tribeca',
  'eastvillage',
  'east-village',
  'westvillage',
  'west-village',
  'chelsea',
  'midtown',
  'hellskitchen',
  'hells-kitchen',
  'lowereastside',
  'lower-east-side',
  'uppereastside',
  'upper-east-side',
  'upperwestside',
  'upper-west-side',
]);

const POSITIVE_URL_TOKENS_BY_STATE: Record<string, Set<string>> = {
  CA: CA_URL_TOKENS,
  NY: NY_URL_TOKENS,
};

const BAY_AREA_CODES = new Set([
  '408',
  '669',
  '650',
  '415',
  '628',
  '510',
  '341',
  '925',
  '831',
  '707',
]);

const LA_OC_AREA_CODES = new Set([
  '213',
  '310',
  '323',
  '424',
  '562',
  '626',
  '657',
  '661',
  '714',
  '738',
  '747',
  '818',
  '909',
  '949',
  '951',
]);

const ALL_CA_AREA_CODES = new Set([
  ...BAY_AREA_CODES,
  ...LA_OC_AREA_CODES,
  '209',
  '279',
  '350',
  '369',
  '442',
  '530',
  '559',
  '619',
  '760',
  '805',
  '820',
  '837',
  '858',
  '916',
]);

const NYC_METRO_AREA_CODES = new Set([
  '212',
  '646',
  '332',
  '917',
  '718',
  '347',
  '929',
]);

const ALL_NY_AREA_CODES = new Set([
  ...NYC_METRO_AREA_CODES,
  '516',
  '631',
  '914',
  '845',
  '518',
  '716',
  '585',
  '315',
  '607',
  '934',
  '838',
  '363',
  '624',
]);

const TOLL_FREE_AREA_CODES = new Set([
  '800',
  '833',
  '844',
  '855',
  '866',
  '877',
  '888',
  '900',
]);

const AREA_CODE_TO_STATE: Record<string, string> = {
  // CA
  ...Object.fromEntries(Array.from(ALL_CA_AREA_CODES).map((c) => [c, 'CA'])),
  // MA
  '617': 'MA',
  '857': 'MA',
  '508': 'MA',
  '774': 'MA',
  '781': 'MA',
  '339': 'MA',
  '978': 'MA',
  '351': 'MA',
  '413': 'MA',
  // NY
  '212': 'NY',
  '646': 'NY',
  '332': 'NY',
  '917': 'NY',
  '718': 'NY',
  '347': 'NY',
  '929': 'NY',
  '607': 'NY',
  '934': 'NY',
  '838': 'NY',
  '363': 'NY',
  '624': 'NY',
  '516': 'NY',
  '631': 'NY',
  '914': 'NY',
  '845': 'NY',
  '518': 'NY',
  '716': 'NY',
  '585': 'NY',
  '315': 'NY',
  // NJ
  '201': 'NJ',
  '551': 'NJ',
  '973': 'NJ',
  '862': 'NJ',
  '908': 'NJ',
  '732': 'NJ',
  '848': 'NJ',
  '609': 'NJ',
  '856': 'NJ',
  // IL
  '312': 'IL',
  '773': 'IL',
  '872': 'IL',
  '630': 'IL',
  '331': 'IL',
  '847': 'IL',
  '224': 'IL',
  '708': 'IL',
  // WA
  '206': 'WA',
  '425': 'WA',
  '253': 'WA',
  '360': 'WA',
  '509': 'WA',
  // OR
  '503': 'OR',
  '971': 'OR',
  '541': 'OR',
  '458': 'OR',
  // TX
  '713': 'TX',
  '281': 'TX',
  '832': 'TX',
  '346': 'TX',
  '214': 'TX',
  '469': 'TX',
  '972': 'TX',
  '817': 'TX',
  '682': 'TX',
  '512': 'TX',
  '737': 'TX',
  '210': 'TX',
  '726': 'TX',
  '915': 'TX',
  // FL
  '305': 'FL',
  '786': 'FL',
  '954': 'FL',
  '754': 'FL',
  '561': 'FL',
  '407': 'FL',
  '689': 'FL',
  '813': 'FL',
  '727': 'FL',
  '904': 'FL',
  // GA
  '404': 'GA',
  '678': 'GA',
  '470': 'GA',
  '770': 'GA',
  '912': 'GA',
  // CO
  '303': 'CO',
  '720': 'CO',
  '719': 'CO',
  '970': 'CO',
  // NV
  '702': 'NV',
  '725': 'NV',
  '775': 'NV',
  // PA
  '215': 'PA',
  '267': 'PA',
  '445': 'PA',
  '610': 'PA',
  '484': 'PA',
  '412': 'PA',
  // AZ
  '602': 'AZ',
  '480': 'AZ',
  '623': 'AZ',
  '520': 'AZ',
  '928': 'AZ',
  // DC / VA / MD
  '202': 'DC',
  '703': 'VA',
  '571': 'VA',
  '804': 'VA',
  '757': 'VA',
  '301': 'MD',
  '240': 'MD',
  '410': 'MD',
  '443': 'MD',
  // NC / OH / MI / MN / TN / LA / HI / UT / CT / WI / MO / IN
  '704': 'NC',
  '980': 'NC',
  '919': 'NC',
  '984': 'NC',
  '614': 'OH',
  '216': 'OH',
  '513': 'OH',
  '313': 'MI',
  '248': 'MI',
  '734': 'MI',
  '612': 'MN',
  '651': 'MN',
  '763': 'MN',
  '952': 'MN',
  '615': 'TN',
  '629': 'TN',
  '901': 'TN',
  '504': 'LA',
  '225': 'LA',
  '808': 'HI',
  '801': 'UT',
  '385': 'UT',
  '203': 'CT',
  '860': 'CT',
  '414': 'WI',
  '608': 'WI',
  '314': 'MO',
  '816': 'MO',
  '317': 'IN',
  // Canada
  '416': 'ON',
  '647': 'ON',
  '437': 'ON',
  '905': 'ON',
  '289': 'ON',
  '613': 'ON',
  '604': 'BC',
  '778': 'BC',
  '236': 'BC',
  '514': 'QC',
  '438': 'QC',
  '403': 'AB',
  '587': 'AB',
};

const FOREIGN_CCTLDS = ['.co.uk', '.uk', '.com.au', '.au', '.nz', '.ca', '.ie', '.de', '.fr', '.jp'];

/**
 * Culinary style phrases where a US city/state name describes a dish/style rather
 * than a restaurant location (masked out before scanning page titles/text for
 * out-of-state city mentions).
 */
const CULINARY_STYLE_REGEX =
  /\b(?:new\s+york(?:\s+style)?\s+(?:pizza|pizzeria|slice|deli|bagel|bagels|cheesecake|strip|steak)|brooklyn(?:\s+style)?\s+(?:pizza|pizzeria|bagel|bagels|deli|slice|thin\s+crust)|california(?:\s+style)?\s+(?:roll|rolls|maki|pizza|burger|burrito|club|wrap|salad|bowl|sandwich)|chicago(?:\s+style)?\s+(?:pizza|deep\s+dish|hot\s*dog|dog|beef|italian\s+beef)|(?:philly|philadelphia)\s+(?:cheese\s*steak|cheesesteak|roll|cream\s+cheese)|boston\s+(?:clam\s+chowder|cream\s+pie|baked\s+beans|roll|butt|lettuce|lager)|texas\s+(?:bbq|barbecue|toast|chili|style|brisket|rib|ribs)|detroit(?:\s+style)?\s+pizza|nashville(?:\s+hot)?\s+chicken|new\s+orleans(?:\s+style)?\s+(?:cajun|creole|beignet|beignets|gumbo|po\s*boy|shrimp|wings|chicken)|kansas\s+city(?:\s+style)?\s+(?:bbq|barbecue|ribs)|memphis(?:\s+style)?\s+(?:bbq|barbecue|ribs)|(?:north|south)?\s*carolina\s+(?:bbq|barbecue|gold|pulled\s+pork|reaper)|louisiana\s+(?:cajun|creole|style|hot\s+sauce|crawfish|fried)|(?:hawaiian|honolulu|maui)\s+(?:pizza|poke|bbq|roll|garlic|shrimp|style|onion)|seattle\s+(?:roll|teriyaki|dog)|alaska(?:n)?\s+(?:roll|crab|king\s+crab|salmon|cod|pollock)|maine\s+lobster|maryland\s+crab|florida\s+(?:orange|key\s+lime)|virginia\s+ham|kentucky\s+(?:bourbon|fried)|georgia\s+peach|vermont\s+(?:maple|cheddar)|wisconsin\s+(?:cheddar|cheese|curds)|idaho\s+(?:potato|potatoes|fries)|oregon\s+(?:chai|berry)|colorado\s+lamb|montreal\s+(?:smoked\s+meat|steak|spice|bagel))\b/gi;

function normalizePhone10(raw: string | null | undefined): string {
  if (!raw) return '';
  const digits = raw.replace(/\D+/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  return digits.length === 10 ? digits : '';
}

function normalizeZip5(raw: string | null | undefined): string {
  if (!raw) return '';
  const m = raw.match(/\b(\d{5})\b/);
  return m ? m[1] : '';
}

function isZipValidForState(stateCode: string, zip5: string): boolean {
  const ranges = US_STATE_ZIP3_RANGES[stateCode];
  if (!ranges || !/^\d{5}$/.test(zip5)) return false;
  const prefix3 = Number(zip5.slice(0, 3));
  return ranges.some(([lo, hi]) => prefix3 >= lo && prefix3 <= hi);
}

function normalizeStateCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (US_STATE_ZIP3_RANGES[upper] || CANADIAN_PROVINCE_CODES.has(upper)) {
    return upper;
  }
  const lower = trimmed.toLowerCase().replace(/\s+/g, ' ');
  return FULL_STATE_NAME_TO_CODE[lower] ?? null;
}

function buildTargetContext(target: GeoTarget) {
  const targetState =
    normalizeStateCode(target.state) ??
    (resolveRestaurantState(target) || 'CA');
  const targetStateFullName =
    STATE_CODE_TO_FULL_NAME[targetState] ?? targetState.toLowerCase();
  const targetCityNorm = normalizeText(target.city ?? '');
  const targetNameNorm = normalizeText(target.name ?? '');
  const targetAddressNorm = normalizeText(target.address ?? '');
  const targetZip5 = normalizeZip5(target.postal_code);
  const targetPhone10 = normalizePhone10(target.phone);

  // Determine metro-local area codes vs broader in-state area codes
  let localAreaCodeSet: Set<string>;
  let inStateAreaCodeSet: Set<string>;
  if (targetState === 'CA') {
    inStateAreaCodeSet = ALL_CA_AREA_CODES;
    const zip3 = targetZip5 ? Number(targetZip5.slice(0, 3)) : NaN;
    const isSoCal =
      (Number.isFinite(zip3) && zip3 >= 900 && zip3 <= 935) ||
      (typeof target.lat === 'number' && Number.isFinite(target.lat) && target.lat < 35.5) ||
      (targetCityNorm.length > 0 && SOCAL_CITIES.includes(targetCityNorm));
    const isNorCal =
      (Number.isFinite(zip3) && zip3 >= 940 && zip3 <= 955) ||
      (typeof target.lat === 'number' && Number.isFinite(target.lat) && target.lat >= 36.5) ||
      (targetCityNorm.length > 0 && BAY_AREA_CITIES.includes(targetCityNorm));
    localAreaCodeSet = isSoCal && !isNorCal
      ? LA_OC_AREA_CODES
      : isNorCal && !isSoCal
        ? BAY_AREA_CODES
        : new Set([...BAY_AREA_CODES, ...LA_OC_AREA_CODES]);
  } else if (targetState === 'NY') {
    inStateAreaCodeSet = ALL_NY_AREA_CODES;
    localAreaCodeSet = NYC_METRO_AREA_CODES;
  } else {
    const stateCodes = Object.entries(AREA_CODE_TO_STATE)
      .filter(([, st]) => st === targetState)
      .map(([code]) => code);
    inStateAreaCodeSet = new Set(stateCodes);
    localAreaCodeSet = inStateAreaCodeSet;
  }

  // Tokens present in restaurant's own name, city, or street address should NEVER
  // trigger an out-of-state name/URL false positive (e.g. "New York Style Pizza",
  // "Boston Market", "Texas Roadhouse", or a shop on "Boston Ave" in San Jose).
  const targetCombined = `${targetNameNorm} ${targetCityNorm} ${targetAddressNorm}`.trim();
  const targetCompact = targetCombined.replace(/\s+/g, '');

  // Extract leading street number + primary street word for strong local confirmation
  let streetNumber: string | null = null;
  let streetCoreToken: string | null = null;
  if (targetAddressNorm) {
    const addrParts = targetAddressNorm.split(' ').filter(Boolean);
    if (addrParts.length >= 2 && /^\d{1,6}$/.test(addrParts[0])) {
      streetNumber = addrParts[0];
      const skip = new Set([
        'n',
        's',
        'e',
        'w',
        'north',
        'south',
        'east',
        'west',
        'el',
        'la',
        'de',
        'st',
        'ave',
        'rd',
        'blvd',
        'dr',
        'ln',
        'ct',
        'way',
        'pkwy',
        'ste',
        'suite',
        'unit',
      ]);
      streetCoreToken =
        addrParts.slice(1).find((w) => w.length >= 3 && !skip.has(w) && !/^\d+$/.test(w)) ??
        null;
    }
  }

  return {
    targetState,
    targetStateFullName,
    targetCityNorm,
    targetNameNorm,
    targetAddressNorm,
    targetCombined,
    targetCompact,
    targetZip5,
    targetPhone10,
    streetNumber,
    streetCoreToken,
    localAreaCodeSet,
    inStateAreaCodeSet,
  };
}

function isExemptByTarget(
  token: string,
  ctx: ReturnType<typeof buildTargetContext>,
): boolean {
  const clean = token.toLowerCase().replace(/[-_]+/g, ' ').trim();
  const compact = clean.replace(/\s+/g, '');
  if (!clean) return false;
  if (ctx.targetCombined.includes(clean)) return true;
  if (compact.length >= 4 && ctx.targetCompact.includes(compact)) return true;
  // Special aliases: if target name has "new york", also exempt "nyc" / "ny"
  if (
    (clean === 'nyc' || clean === 'ny') &&
    (ctx.targetCombined.includes('new york') || ctx.targetCompact.includes('newyork'))
  ) {
    return true;
  }
  // If target name has "philadelphia", exempt "philly" and vice versa
  if (
    (clean === 'philly' && ctx.targetCombined.includes('philadelphia')) ||
    (clean === 'philadelphia' && ctx.targetCombined.includes('philly'))
  ) {
    return true;
  }
  // If target name has "las vegas", exempt "vegas"
  if (clean === 'vegas' && ctx.targetCombined.includes('las vegas')) {
    return true;
  }
  return false;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function uniqueSorted(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort();
}

/**
 * Fast, zero-network URL-only heuristic that flags obvious out-of-state /
 * wrong-city URLs (e.g. `phopasteurboston.net/menu-boston.html`) while
 * avoiding false positives when the restaurant's own name/city/address
 * contains that place token (e.g. "New York Style Pizza" or "Boston Market").
 */
export function assessUrlGeoFit(url: string, target: GeoTarget): GeoAssessment {
  const ctx = buildTargetContext(target);
  const reasons: string[] = [];
  const detectedStates = new Set<string>();
  const detectedCities = new Set<string>();

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      verdict: 'pass',
      confidence: 0.5,
      reasons: [],
      detectedStates: [],
      detectedCities: [],
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const hostLabels = hostname.split('.').slice(0, -1); // exclude TLD
  const rawPathAndQuery = `${parsed.pathname} ${parsed.search}`.toLowerCase();
  let pathAndQuery = rawPathAndQuery;
  try {
    pathAndQuery = decodeURIComponent(rawPathAndQuery);
  } catch {
    // Keep raw string when crawled URLs contain malformed percent-encodings (e.g. %2 or 100%)
  }

  // Split hostname labels & path/query into normalized segments
  const hostSegments = hostLabels
    .flatMap((lbl) => lbl.split(/[^a-z0-9]+/))
    .filter(Boolean);
  const pathSegments = pathAndQuery.split(/[^a-z0-9]+/).filter(Boolean);
  const allSegments = [...hostSegments, ...pathSegments];

  // Check if URL itself has positive local cues for targetState (CA, NY, or any state)
  let hasUrlLocalPositive = false;
  const positiveUrlTokens = POSITIVE_URL_TOKENS_BY_STATE[ctx.targetState];
  const hostAndPath = `${hostname}${parsed.pathname.toLowerCase()}`;
  if (ctx.targetZip5 && pathAndQuery.includes(ctx.targetZip5)) {
    hasUrlLocalPositive = true;
  }
  const targetCitySlug = ctx.targetCityNorm.replace(/\s+/g, '');
  const targetCityHyphen = ctx.targetCityNorm.replace(/\s+/g, '-');
  if (!hasUrlLocalPositive) {
    for (const seg of allSegments) {
      if (
        (positiveUrlTokens && positiveUrlTokens.has(seg)) ||
        (targetCitySlug.length >= 4 && seg.includes(targetCitySlug))
      ) {
        hasUrlLocalPositive = true;
        break;
      }
    }
  }
  if (
    !hasUrlLocalPositive &&
    targetCityHyphen.length >= 4 &&
    (hostname.includes(targetCityHyphen) ||
      pathAndQuery.includes(targetCityHyphen))
  ) {
    hasUrlLocalPositive = true;
  }
  if (!hasUrlLocalPositive && positiveUrlTokens) {
    for (const tok of positiveUrlTokens) {
      if (!tok.includes('-')) continue;
      if (
        new RegExp(`(?:^|[-_/])${escapeRegex(tok)}(?:$|[-_/.?])`).test(
          hostAndPath,
        )
      ) {
        hasUrlLocalPositive = true;
        break;
      }
    }
  }
  if (!hasUrlLocalPositive) {
    const stLower = ctx.targetState.toLowerCase();
    const statePathRe = new RegExp(
      `/(?:locations?|stores?|states)/${escapeRegex(stLower)}(?:/|$)`,
    );
    if (statePathRe.test(hostAndPath)) {
      hasUrlLocalPositive = true;
    } else {
      const stateZipRe = new RegExp(
        `(?:^|[-_/])${escapeRegex(stLower)}[-_](\\d{5})(?:$|[-_/.?])`,
        'g',
      );
      let zm: RegExpExecArray | null;
      while ((zm = stateZipRe.exec(hostAndPath)) !== null) {
        if (isZipValidForState(ctx.targetState, zm[1])) {
          hasUrlLocalPositive = true;
          break;
        }
      }
    }
  }

  const strongNegatives: string[] = [];
  const softNegatives: string[] = [];

  // 1. Check foreign country-code TLDs (including `.ca` = Canada, NOT California!)
  const foreignTld = FOREIGN_CCTLDS.find((tld) => hostname.endsWith(tld));
  if (foreignTld) {
    softNegatives.push(`url_foreign_tld:${foreignTld}`);
    if (foreignTld === '.ca') {
      detectedStates.add('CA_CANADA');
    }
  }

  // Mask `manhattan-beach` / `manhattanbeach` (LA South Bay city in CA) before scanning
  // out-of-state city tokens so it never triggers `manhattan(NY)`.
  const fullSlugText = `${hostLabels.join('/')} ${parsed.pathname.toLowerCase()} ${parsed.search.toLowerCase()}`;
  const maskedSlugText = fullSlugText.replace(/manhattan[-_\s]*beach/gi, ' ');
  const maskedAllSegments = maskedSlugText.split(/[^a-z0-9]+/).filter(Boolean);

  // 2. Check compound hyphenated city slugs in hostname & path (e.g. `new-york`, `las-vegas`, `fort-worth`)
  for (const [slug, stateCode] of Object.entries(OUT_OF_STATE_CITY_TO_STATE)) {
    if (stateCode === ctx.targetState) continue;
    if (!slug.includes('-')) continue;
    if (isExemptByTarget(slug, ctx)) continue;
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(slug)}(?:$|[^a-z0-9])`, 'i');
    if (re.test(maskedSlugText)) {
      detectedCities.add(slug.replace(/-/g, ' '));
      detectedStates.add(stateCode);
      strongNegatives.push(`url_city:${slug}(${stateCode})`);
    }
  }

  // 3. Check exact segment matches in host & path (e.g. `/menu-boston.html`, `/online/pho-pasteur-boston`)
  for (const seg of maskedAllSegments) {
    const stateCode = OUT_OF_STATE_CITY_TO_STATE[seg];
    if (!stateCode || stateCode === ctx.targetState) continue;
    if (isExemptByTarget(seg, ctx)) continue;
    detectedCities.add(seg);
    detectedStates.add(stateCode);
    strongNegatives.push(`url_city:${seg}(${stateCode})`);
  }

  // 4. Check hostname prefix/suffix embedded city names (e.g. `phopasteurboston.net` -> endsWith `boston`)
  for (const label of hostLabels) {
    const maskedLabel = label.replace(/manhattan[-_]*beach/gi, ' ');
    const subParts = maskedLabel.split(/[^a-z0-9]+/).filter(Boolean);
    for (const part of subParts) {
      for (const citySlug of HOSTNAME_AFFIX_CITY_SLUGS) {
        const stateCode = OUT_OF_STATE_CITY_TO_STATE[citySlug];
        if (!stateCode || stateCode === ctx.targetState) continue;
        if (isExemptByTarget(citySlug, ctx)) continue;
        if (
          part.length >= citySlug.length + 2 &&
          (part.endsWith(citySlug) || part.startsWith(citySlug))
        ) {
          // Guard short token `nyc` against accidental interior collisions (already only prefix/suffix)
          detectedCities.add(citySlug);
          detectedStates.add(stateCode);
          strongNegatives.push(`url_host_city:${citySlug}(${stateCode})`);
        }
      }
    }
  }

  // 5. Check explicit out-of-state ZIP in URL (e.g. `-ma-02111`, `/ny-10013`)
  const urlStateZipRe = /(?:^|[-_/\s])([a-z]{2})[-_](\d{5})(?:$|[-_/.?\s])/gi;
  let m: RegExpExecArray | null;
  while ((m = urlStateZipRe.exec(fullSlugText)) !== null) {
    const st = m[1].toUpperCase();
    const zip5 = m[2];
    if (st !== ctx.targetState && isZipValidForState(st, zip5)) {
      detectedStates.add(st);
      strongNegatives.push(`url_state_zip:${st}-${zip5}`);
    }
  }

  // 6. Check unambiguous 2-letter state slugs in path or trailing slug (e.g. `/boston-ma`, `/locations/ny/`, `-tx`).
  //    Keep bare `-ca` out of SAFE_URL_STATE_SLUGS (protects Vietnamese `cha-ca` / `ca-phe`),
  //    while allowing explicit `/locations/ca/` (m[1]) to catch CA location paths for non-CA targets.
  const urlStatePathRe =
    /(?:\/(?:locations?|stores?|menus?|restaurants?|cities|states)\/([a-z]{2})(?:\/|$)|-([a-z]{2})(?:\/|\.html?|\?|$))/gi;
  while ((m = urlStatePathRe.exec(hostAndPath)) !== null) {
    const rawCode = (m[1] || m[2] || '').toLowerCase();
    if (
      !rawCode ||
      (!SAFE_URL_STATE_SLUGS.has(rawCode) && !(m[1] && rawCode === 'ca'))
    ) {
      continue;
    }
    const upper = rawCode.toUpperCase();
    if (upper === ctx.targetState) continue;
    if (isExemptByTarget(rawCode, ctx)) continue;
    // Extra guard for `-ma`: avoid menu words like `ma-po`, `ma-la`, `shawar-ma`
    if (rawCode === 'ma' && /(?:shawar|la|sha|da|cha|ma)-ma\b/.test(fullSlugText)) {
      continue;
    }
    detectedStates.add(upper);
    // Standalone 2-letter state code in `/locations/<st>/` or paired with city is strong;
    // bare trailing `-<st>` on a random path without city is strong for unambiguous states if no local signal.
    if (m[1] || strongNegatives.length > 0) {
      strongNegatives.push(`url_state_slug:${upper}`);
    } else {
      softNegatives.push(`url_state_slug:${upper}`);
    }
  }

  reasons.push(...uniqueSorted([...strongNegatives, ...softNegatives]));

  if (strongNegatives.length > 0 && !hasUrlLocalPositive) {
    const confidence = Math.min(
      0.98,
      0.86 + Math.min(0.12, (strongNegatives.length - 1) * 0.05),
    );
    return {
      verdict: 'reject',
      confidence,
      reasons,
      detectedStates: uniqueSorted(detectedStates),
      detectedCities: uniqueSorted(detectedCities),
    };
  }

  if (softNegatives.length > 0 && !hasUrlLocalPositive) {
    // Multiple soft signals (e.g. foreign TLD + state slug) or an unambiguous
    // trailing state slug (e.g. `-tx`, `-ny`) escalate to `reject`; a single
    // foreign ccTLD (e.g. `.ca`) stays `suspicious` until page content is inspected.
    const hasTrailingStateSlug = softNegatives.some((r) =>
      r.startsWith('url_state_slug:'),
    );
    if (softNegatives.length >= 2 || hasTrailingStateSlug) {
      return {
        verdict: 'reject',
        confidence: softNegatives.length >= 2 ? 0.88 : 0.82,
        reasons,
        detectedStates: uniqueSorted(detectedStates),
        detectedCities: uniqueSorted(detectedCities),
      };
    }
    return {
      verdict: 'suspicious',
      confidence: 0.6,
      reasons,
      detectedStates: uniqueSorted(detectedStates),
      detectedCities: uniqueSorted(detectedCities),
    };
  }

  return {
    verdict: 'pass',
    confidence: hasUrlLocalPositive ? 0.85 : 0.5,
    reasons: hasUrlLocalPositive ? ['url_local_positive'] : [],
    detectedStates: hasUrlLocalPositive ? [ctx.targetState] : uniqueSorted(detectedStates),
    detectedCities: uniqueSorted(detectedCities),
  };
}

interface JsonLdAddress {
  addressRegion?: string;
  addressLocality?: string;
  postalCode?: string;
  streetAddress?: string;
  telephone?: string;
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code >= 32 && code <= 126
        ? String.fromCharCode(code)
        : ' ';
    });
}

function extractHtmlSignals(htmlOrText: string): {
  title: string;
  metaText: string;
  jsonLdAddresses: JsonLdAddress[];
  telPhones: string[];
  visibleText: string;
} {
  const looksLikeHtml = /<(?:!doctype|html|head|body|title|meta|script|div|p|span|a|h1)\b/i.test(
    htmlOrText,
  );
  if (!looksLikeHtml) {
    return {
      title: '',
      metaText: '',
      jsonLdAddresses: [],
      telPhones: [],
      visibleText: htmlOrText,
    };
  }

  const titleMatch = htmlOrText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeBasicHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim()
    : '';

  // Extract useful meta tags (description, og:title, geo.region, geo.placename, og:locality, og:region)
  const metaChunks: string[] = [];
  const metaRe = /<meta\b[^>]*>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRe.exec(htmlOrText)) !== null) {
    const tag = metaMatch[0];
    const nameMatch = tag.match(/(?:name|property)\s*=\s*["']([^"']+)["']/i);
    const contentMatch = tag.match(/content\s*=\s*["']([^"']+)["']/i);
    if (!nameMatch || !contentMatch) continue;
    const key = nameMatch[1].toLowerCase();
    const val = decodeBasicHtmlEntities(contentMatch[1]).trim();
    if (!val) continue;
    if (
      key === 'description' ||
      key === 'og:title' ||
      key === 'og:description' ||
      key === 'og:locality' ||
      key === 'og:region' ||
      key === 'og:postal-code' ||
      key === 'geo.region' ||
      key === 'geo.placename'
    ) {
      metaChunks.push(`${key}=${val}`);
    }
  }

  // Extract tel: href phone numbers before stripping tags
  const telPhones: string[] = [];
  const telRe = /href\s*=\s*["']tel:([^"']+)["']/gi;
  let telMatch: RegExpExecArray | null;
  while ((telMatch = telRe.exec(htmlOrText)) !== null) {
    const p10 = normalizePhone10(telMatch[1]);
    if (p10) telPhones.push(p10);
  }

  // Extract JSON-LD PostalAddress blocks
  const jsonLdAddresses: JsonLdAddress[] = [];
  const ldRe =
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch: RegExpExecArray | null;
  while ((ldMatch = ldRe.exec(htmlOrText)) !== null) {
    const rawJson = ldMatch[1].trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      collectJsonLdAddresses(parsed, jsonLdAddresses, 0);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  // Strip non-visible blocks and tags for visible text scanning
  const stripped = htmlOrText
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  const visibleText = decodeBasicHtmlEntities(stripped).replace(/\s+/g, ' ').trim();

  return {
    title,
    metaText: metaChunks.join(' | '),
    jsonLdAddresses,
    telPhones,
    visibleText,
  };
}

function collectJsonLdAddresses(
  node: unknown,
  out: JsonLdAddress[],
  depth: number,
): void {
  if (!node || depth > 8) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectJsonLdAddresses(item, out, depth + 1);
    }
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;

  const typeVal = obj['@type'];
  const types = Array.isArray(typeVal)
    ? typeVal.map(String)
    : typeof typeVal === 'string'
      ? [typeVal]
      : [];

  const isPostalAddress =
    types.some((t) => /postaladdress/i.test(t)) ||
    typeof obj.addressRegion === 'string' ||
    typeof obj.postalCode === 'string';

  if (
    isPostalAddress &&
    (typeof obj.addressRegion === 'string' ||
      typeof obj.addressLocality === 'string' ||
      typeof obj.postalCode === 'string' ||
      typeof obj.streetAddress === 'string')
  ) {
    out.push({
      addressRegion:
        typeof obj.addressRegion === 'string' ? obj.addressRegion.trim() : undefined,
      addressLocality:
        typeof obj.addressLocality === 'string' ? obj.addressLocality.trim() : undefined,
      postalCode:
        typeof obj.postalCode === 'string'
          ? obj.postalCode.trim()
          : typeof obj.postalCode === 'number'
            ? String(obj.postalCode)
            : undefined,
      streetAddress:
        typeof obj.streetAddress === 'string' ? obj.streetAddress.trim() : undefined,
      telephone:
        typeof obj.telephone === 'string' ? obj.telephone.trim() : undefined,
    });
  }

  // Propagate parent telephone onto nested address if present
  const parentTel = typeof obj.telephone === 'string' ? obj.telephone.trim() : undefined;
  const beforeLen = out.length;
  for (const [key, value] of Object.entries(obj)) {
    if (key === '@context' || key === '@type') continue;
    if (value && typeof value === 'object') {
      collectJsonLdAddresses(value, out, depth + 1);
    }
  }
  if (parentTel && out.length > beforeLen) {
    for (let i = beforeLen; i < out.length; i++) {
      if (!out[i].telephone) out[i].telephone = parentTel;
    }
  }
}

function extractFormattedPhones(text: string): string[] {
  const phones = new Set<string>();
  // Pattern 1: (408) 295-8888 or +1 (408) 295-8888
  const parenRe = /(?:\+?1[-.\s]?)?\(([2-9]\d{2})\)[-.\s]*([2-9]\d{2})[-.\s]*(\d{4})(?!\d)/g;
  let m: RegExpExecArray | null;
  while ((m = parenRe.exec(text)) !== null) {
    phones.add(`${m[1]}${m[2]}${m[3]}`);
  }
  // Pattern 2: 408-295-8888 or 408.295.8888 or 408 295 8888
  const sepRe = /(?<!\d)(?:\+?1[-.\s])?([2-9]\d{2})[-.\s]([2-9]\d{2})[-.\s](\d{4})(?!\d)/g;
  while ((m = sepRe.exec(text)) !== null) {
    phones.add(`${m[1]}${m[2]}${m[3]}`);
  }
  return Array.from(phones);
}

/**
 * Evaluates geographic fit across a candidate URL and its HTML or extracted plain text:
 * parses URL, `<title>`, meta tags, JSON-LD `PostalAddress`, visible `<STATE> <ZIP5>`
 * and `<City>, <STATE>` addresses, and US phone area codes.
 */
export function assessPageGeoFit(params: {
  url: string;
  htmlOrText: string;
  target: GeoTarget;
}): GeoAssessment {
  const { url, htmlOrText, target } = params;
  const ctx = buildTargetContext(target);
  const urlAssessment = assessUrlGeoFit(url, target);

  const extracted = extractHtmlSignals(htmlOrText || '');
  const visibleText = extracted.visibleText;
  const visibleLower = visibleText.toLowerCase();
  const titleLower = extracted.title.toLowerCase();

  const reasons: string[] = [];
  const positiveReasons: string[] = [];
  const detectedStates = new Set<string>(
    urlAssessment.detectedStates.filter((s) => s !== 'CA_CANADA'),
  );
  const detectedCities = new Set<string>(urlAssessment.detectedCities);

  // --- 1. JSON-LD PostalAddress signals ---
  let jsonLdTargetStateCount = 0;
  let jsonLdOutOfStateCount = 0;
  const jsonLdOutStates = new Set<string>();
  const jsonLdPhones: string[] = [];

  for (const addr of extracted.jsonLdAddresses) {
    if (addr.telephone) {
      const p = normalizePhone10(addr.telephone);
      if (p) jsonLdPhones.push(p);
    }
    const regionCode = normalizeStateCode(addr.addressRegion);
    const zip5 = normalizeZip5(addr.postalCode);
    const localityNorm = normalizeText(addr.addressLocality ?? '');

    if (regionCode) {
      detectedStates.add(regionCode);
      if (regionCode === ctx.targetState) {
        jsonLdTargetStateCount++;
        positiveReasons.push(`jsonld_state:${regionCode}`);
      } else {
        jsonLdOutOfStateCount++;
        jsonLdOutStates.add(regionCode);
      }
    } else if (zip5) {
      if (isZipValidForState(ctx.targetState, zip5)) {
        jsonLdTargetStateCount++;
        positiveReasons.push(`jsonld_zip:${zip5}`);
      } else {
        for (const st of Object.keys(US_STATE_ZIP3_RANGES)) {
          if (st !== ctx.targetState && isZipValidForState(st, zip5)) {
            jsonLdOutOfStateCount++;
            jsonLdOutStates.add(st);
            detectedStates.add(st);
            break;
          }
        }
      }
    }

    if (ctx.targetZip5 && zip5 === ctx.targetZip5) {
      positiveReasons.push(`jsonld_target_zip:${zip5}`);
    }
    if (localityNorm) {
      if (ctx.targetCityNorm && localityNorm === ctx.targetCityNorm) {
        positiveReasons.push(`jsonld_target_city:${localityNorm}`);
      } else if (regionCode && regionCode !== ctx.targetState) {
        detectedCities.add(localityNorm);
      }
    }
  }

  // --- 2. Meta geo.region / og:region signals ---
  const geoRegionMatch = extracted.metaText.match(
    /(?:geo\.region|og:region)\s*=\s*(?:US-)?([A-Za-z]{2})\b/i,
  );
  if (geoRegionMatch) {
    const metaState = normalizeStateCode(geoRegionMatch[1]);
    if (metaState) {
      detectedStates.add(metaState);
      if (metaState === ctx.targetState) {
        positiveReasons.push(`meta_region:${metaState}`);
      } else {
        reasons.push(`meta_out_of_state:${metaState}`);
      }
    }
  }

  const hasUrlLocalPositive = urlAssessment.reasons.includes('url_local_positive');
  const isPopmenuHosted =
    /\bpopmenu\b/i.test(url) || /\bpopmenu\b/i.test(visibleText);
  const isMenufyHosted =
    /\bmenufy\.com\b/i.test(url) || /\bmenufy\b/i.test(visibleText);

  // --- 3. Visible `<STATE> <ZIP5>` and Canadian postal code patterns ---
  let visibleTargetStateZipCount = 0;
  let visibleOutOfStateZipCount = 0;
  const visibleOutStates = new Set<string>();

  const scanTextForAddresses = `${visibleText}\n${extracted.metaText}`;

  // Uppercase 2-letter US state + 5-digit ZIP (validated against state's real ZIP3 ranges)
  const stateCodeZipRe =
    /(?:^|[\s,;|(\[])([A-Z]{2})\s*,?\s*(\d{5})(?:-\d{4})?(?!\d)/g;
  let m: RegExpExecArray | null;
  while ((m = stateCodeZipRe.exec(scanTextForAddresses)) !== null) {
    const st = m[1];
    const zip5 = m[2];
    if (!isZipValidForState(st, zip5)) continue;
    // Ignore Popmenu SaaS platform HQ footer (Atlanta, GA 30339) on Popmenu-hosted restaurant sites
    if (isPopmenuHosted && st === 'GA' && zip5 === '30339') continue;
    detectedStates.add(st);
    if (st === ctx.targetState) {
      visibleTargetStateZipCount++;
      positiveReasons.push(`postal_zip:${st} ${zip5}`);
    } else {
      visibleOutOfStateZipCount++;
      visibleOutStates.add(st);
      reasons.push(`postal_out_of_state:${st} ${zip5}`);
    }
  }

  // Full state name + 5-digit ZIP (e.g. "Massachusetts 02111", "California 95122")
  const fullStateZipRe =
    /\b(California|Massachusetts|New York|Texas|Illinois|Florida|Washington|Oregon|Georgia|Colorado|Nevada|Arizona|Pennsylvania|Virginia|Maryland|New Jersey|North Carolina|South Carolina|Ohio|Michigan|Minnesota|Tennessee|Louisiana|Connecticut|Hawaii|Utah|Indiana|Missouri|Wisconsin|Kentucky|Oklahoma|Nebraska|Iowa|Arkansas|Alabama|Mississippi|New Mexico|Idaho|Montana|Wyoming|Delaware|Alaska|Vermont|New Hampshire|Rhode Island|Maine)\s*,?\s*(\d{5})(?:-\d{4})?\b/gi;
  while ((m = fullStateZipRe.exec(scanTextForAddresses)) !== null) {
    const st = normalizeStateCode(m[1]);
    const zip5 = m[2];
    if (!st || !isZipValidForState(st, zip5)) continue;
    if (isPopmenuHosted && st === 'GA' && zip5 === '30339') continue;
    detectedStates.add(st);
    if (st === ctx.targetState) {
      visibleTargetStateZipCount++;
      positiveReasons.push(`postal_zip:${st} ${zip5}`);
    } else {
      visibleOutOfStateZipCount++;
      visibleOutStates.add(st);
      reasons.push(`postal_out_of_state:${st} ${zip5}`);
    }
  }

  // Canadian postal code: e.g. `Toronto, ON M5V 2T6` or `BC V6B 1A1`
  const canadianPostalRe =
    /\b(ON|BC|QC|AB|MB|SK|NS|NB|NL|PE)\s+[A-Z]\d[A-Z]\s?\d[A-Z]\d\b/g;
  while ((m = canadianPostalRe.exec(scanTextForAddresses)) !== null) {
    const prov = m[1];
    detectedStates.add(prov);
    visibleOutOfStateZipCount++;
    visibleOutStates.add(prov);
    reasons.push(`postal_canada:${prov}`);
  }

  // --- 4. Explicit `<City>, <STATE>` patterns ---
  let hasTargetCityWithState = false;
  let hasRegionalCityWithState = false;
  let hasOutOfStateCityState = false;

  const targetStatePattern = `(?:${escapeRegex(ctx.targetState)}|${escapeRegex(ctx.targetStateFullName)})`;

  if (ctx.targetCityNorm) {
    const targetCityStateRe = new RegExp(
      `\\b${escapeRegex(ctx.targetCityNorm)}\\s*,\\s*${targetStatePattern}\\b`,
      'i',
    );
    if (targetCityStateRe.test(visibleText)) {
      hasTargetCityWithState = true;
      detectedStates.add(ctx.targetState);
      positiveReasons.push(`city_state:${ctx.targetCityNorm},${ctx.targetState}`);
    }
  }

  const regionalCities = POSITIVE_CITIES_BY_STATE[ctx.targetState] ?? [];
  if (regionalCities.length > 0) {
    for (const regCity of regionalCities) {
      const re = new RegExp(
        `\\b${escapeRegex(regCity)}\\s*,\\s*${targetStatePattern}\\b`,
        'i',
      );
      if (re.test(visibleText)) {
        hasRegionalCityWithState = true;
        detectedStates.add(ctx.targetState);
        positiveReasons.push(`regional_city_state:${regCity},${ctx.targetState}`);
        break;
      }
    }
  }

  // Out-of-state `<City>, <ST>` (e.g. `Boston, MA`, `Brooklyn, NY`, `Los Angeles, CA`, `Houston, TX`, `Toronto, ON`)
  const cityCommaStateRe =
    /\b([A-Za-z][A-Za-z.\s]{2,26}),\s*(AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|ON|BC|QC|AB|California|Massachusetts|New York|Texas|Illinois|Florida|Washington|Oregon|Georgia|Colorado|Nevada|Arizona|Pennsylvania|Virginia|Maryland|New Jersey|North Carolina|Ohio|Michigan|Minnesota|Tennessee|Louisiana|Connecticut|Hawaii|Utah|Wisconsin|Indiana|Missouri|Ontario|British Columbia|Quebec)\b/g;
  while ((m = cityCommaStateRe.exec(visibleText)) !== null) {
    const rawCity = m[1].trim().toLowerCase().replace(/\s+/g, ' ');
    const st = normalizeStateCode(m[2]) ?? (CANADIAN_PROVINCE_CODES.has(m[2]) ? m[2] : null);
    if (!st || st === ctx.targetState) continue;
    // Verify the left side actually ends with a plausible out-of-state city or capitalized place word
    const cityWords = rawCity.split(' ');
    const lastTwo = cityWords.slice(-2).join(' ');
    const lastOne = cityWords[cityWords.length - 1];
    const matchedCity =
      OUT_OF_STATE_CITY_TO_STATE[lastTwo] === st
        ? lastTwo
        : OUT_OF_STATE_CITY_TO_STATE[lastOne] === st
          ? lastOne
          : /^[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?$/.test(m[1].trim())
            ? m[1].trim().toLowerCase()
            : null;
    if (!matchedCity) continue;
    // Ignore Popmenu SaaS platform HQ footer (`Atlanta, GA`)
    if (isPopmenuHosted && matchedCity === 'atlanta' && st === 'GA') continue;
    // Guard against random words followed by `, OR` / `, IN` / `, ME` / `, DE` / `, LA` / `, NV` (wine Non-Vintage: "France, NV") unless the city is a known city in that state
    const noisyState = new Set(['OR', 'IN', 'ME', 'DE', 'LA', 'HI', 'OK', 'ID', 'PA', 'CO', 'NV']);
    if (noisyState.has(st) && OUT_OF_STATE_CITY_TO_STATE[matchedCity] !== st) {
      continue;
    }
    hasOutOfStateCityState = true;
    detectedStates.add(st);
    detectedCities.add(matchedCity);
    reasons.push(`city_state_out_of_state:${matchedCity},${st}`);
  }

  // --- 5. Direct target ZIP, street address, target city, and target state presence ---
  let hasTargetZip = false;
  if (ctx.targetZip5) {
    const zipRe = new RegExp(`(?<!\\d)${escapeRegex(ctx.targetZip5)}(?!\\d)`);
    if (zipRe.test(visibleText)) {
      hasTargetZip = true;
      detectedStates.add(ctx.targetState);
      positiveReasons.push(`target_zip:${ctx.targetZip5}`);
    }
  }

  let hasTargetStreet = false;
  if (ctx.streetNumber && ctx.streetCoreToken) {
    const streetRe = new RegExp(
      `\\b${escapeRegex(ctx.streetNumber)}\\b[\\s\\S]{0,40}\\b${escapeRegex(ctx.streetCoreToken)}\\b`,
      'i',
    );
    if (streetRe.test(visibleText)) {
      hasTargetStreet = true;
      positiveReasons.push(`target_street:${ctx.streetNumber} ${ctx.streetCoreToken}`);
    }
  }

  // Mask culinary style phrases (e.g. "New York Style Pizza", "Brooklyn Thin Crust", "California Roll")
  // and `manhattan beach` (CA South Bay) before both positive and negative body/title city scans
  // so culinary styles never grant false positives for NY/CA targets or false rejections for other states.
  const maskedBody = visibleLower
    .replace(CULINARY_STYLE_REGEX, ' ')
    .replace(/\bmanhattan\s+beach\b/gi, ctx.targetState === 'CA' ? 'manhattan beach' : ' ');

  const hasTargetCityMention =
    ctx.targetCityNorm.length >= 4 &&
    new RegExp(`\\b${escapeRegex(ctx.targetCityNorm)}\\b`, 'i').test(maskedBody);
  const hasRegionalCityMention =
    regionalCities.length > 0 &&
    regionalCities.some((c) =>
      new RegExp(`\\b${escapeRegex(c)}\\b`, 'i').test(maskedBody),
    );
  const hasTargetStateMention =
    new RegExp(`\\b${escapeRegex(ctx.targetStateFullName)}\\b`, 'i').test(maskedBody) ||
    new RegExp(`,\\s*${escapeRegex(ctx.targetState)}\\b`).test(visibleText) ||
    visibleTargetStateZipCount > 0;

  // --- 6. Phone numbers & US area codes ---
  const allPhones = uniqueSorted([
    ...extracted.telPhones,
    ...jsonLdPhones,
    ...extractFormattedPhones(visibleText),
  ]);

  let hasTargetPhoneMatch = false;
  const localAreaCodes = new Set<string>();
  const targetStateAreaCodes = new Set<string>();
  const outOfStateAreaCodes = new Set<string>();

  for (const phone10 of allPhones) {
    if (ctx.targetPhone10 && phone10 === ctx.targetPhone10) {
      hasTargetPhoneMatch = true;
      positiveReasons.push(`target_phone:${phone10}`);
    }
    const area = phone10.slice(0, 3);
    if (TOLL_FREE_AREA_CODES.has(area)) continue;
    // Ignore Menufy platform support phone (913 Leawood, KS) on Menufy-hosted restaurant pages
    if (isMenufyHosted && area === '913') continue;

    if (ctx.localAreaCodeSet.has(area)) {
      localAreaCodes.add(area);
      targetStateAreaCodes.add(area);
    } else if (ctx.inStateAreaCodeSet.has(area)) {
      targetStateAreaCodes.add(area);
    } else {
      const mappedState = AREA_CODE_TO_STATE[area];
      if (mappedState && mappedState === ctx.targetState) {
        targetStateAreaCodes.add(area);
      } else if (mappedState || ctx.inStateAreaCodeSet.size > 0) {
        outOfStateAreaCodes.add(area);
        if (mappedState) detectedStates.add(mappedState);
      }
    }
  }

  if (localAreaCodes.size > 0) {
    positiveReasons.push(`local_area_code:${Array.from(localAreaCodes).join(',')}`);
  }
  const hasOnlyOutOfStateAreaCodes =
    outOfStateAreaCodes.size > 0 &&
    targetStateAreaCodes.size === 0 &&
    !hasTargetPhoneMatch;
  if (hasOnlyOutOfStateAreaCodes) {
    reasons.push(
      `out_of_state_area_codes:${Array.from(outOfStateAreaCodes).join(',')}`,
    );
  }

  // --- 7. Title / heading out-of-state city scan (masking culinary style phrases & Manhattan Beach) ---
  const maskedTitle = titleLower
    .replace(CULINARY_STYLE_REGEX, ' ')
    .replace(/\bmanhattan\s+beach\b/gi, ' ');
  const titleOutCities: string[] = [];
  for (const [cityKey, stateCode] of Object.entries(OUT_OF_STATE_CITY_TO_STATE)) {
    if (stateCode === ctx.targetState) continue;
    if (cityKey.includes('-')) continue;
    if (isExemptByTarget(cityKey, ctx)) continue;
    const re = new RegExp(`\\b${escapeRegex(cityKey)}\\b`, 'i');
    if (re.test(maskedTitle)) {
      titleOutCities.push(`${cityKey}(${stateCode})`);
      detectedCities.add(cityKey);
      detectedStates.add(stateCode);
    }
  }
  if (titleOutCities.length > 0) {
    reasons.push(`title_out_of_state:${uniqueSorted(titleOutCities).join(',')}`);
  }

  // Also check body text (masked for culinary phrases & Manhattan Beach) for explicit out-of-state
  // location phrases like "located in Boston" / "Boston location" / "serving Boston"
  const maskedBodyForOutOfState = visibleLower
    .replace(CULINARY_STYLE_REGEX, ' ')
    .replace(/\bmanhattan\s+beach\b/gi, ' ');
  const bodyLocationPhrases: string[] = [];
  for (const [cityKey, stateCode] of Object.entries(OUT_OF_STATE_CITY_TO_STATE)) {
    if (stateCode === ctx.targetState) continue;
    if (cityKey.includes('-')) continue;
    if (cityKey.length < 4 && cityKey !== 'nyc') continue;
    if (isExemptByTarget(cityKey, ctx)) continue;
    if (isPopmenuHosted && cityKey === 'atlanta') continue;
    const locRe = new RegExp(
      `(?:\\b(?:in|serving|located\\s+in|visit\\s+us\\s+in|downtown|greater)\\s+${escapeRegex(cityKey)}\\b|\\b${escapeRegex(cityKey)}\\s+(?:location|locations|menu|restaurant|store|chinatown|downtown|area)\\b)`,
      'i',
    );
    if (locRe.test(maskedBodyForOutOfState)) {
      bodyLocationPhrases.push(`${cityKey}(${stateCode})`);
      detectedCities.add(cityKey);
      detectedStates.add(stateCode);
    }
  }
  if (bodyLocationPhrases.length > 0) {
    reasons.push(`body_location_out_of_state:${uniqueSorted(bodyLocationPhrases).join(',')}`);
  }

  // Merge URL negative reasons
  if (urlAssessment.verdict !== 'pass') {
    for (const r of urlAssessment.reasons) {
      reasons.push(r);
    }
  }

  if (hasUrlLocalPositive) {
    positiveReasons.push('url_local_positive');
  }

  // --- 8. Aggregate Positive vs Negative Signals into Final Verdict ---
  const hasExactTargetConfirmation =
    hasTargetPhoneMatch || hasTargetZip || hasTargetStreet;

  const hasStrongLocalPositive =
    hasExactTargetConfirmation ||
    hasUrlLocalPositive ||
    jsonLdTargetStateCount > 0 ||
    visibleTargetStateZipCount > 0 ||
    hasTargetCityWithState ||
    hasRegionalCityWithState ||
    (localAreaCodes.size > 0 &&
      (hasTargetStateMention || hasTargetCityMention || hasRegionalCityMention)) ||
    (localAreaCodes.size > 0 &&
      jsonLdOutOfStateCount === 0 &&
      visibleOutOfStateZipCount === 0 &&
      !hasOutOfStateCityState);

  const hasAnyLocalPositive =
    hasStrongLocalPositive ||
    hasTargetCityMention ||
    hasTargetStateMention ||
    targetStateAreaCodes.size > 0;

  const hasExclusiveOutOfStateJsonLd =
    jsonLdOutOfStateCount > 0 && jsonLdTargetStateCount === 0;
  if (hasExclusiveOutOfStateJsonLd) {
    reasons.push(
      `jsonld_out_of_state:${uniqueSorted(jsonLdOutStates).join(',')}`,
    );
  }

  const hasExclusiveOutOfStatePostalZip =
    visibleOutOfStateZipCount > 0 &&
    visibleTargetStateZipCount === 0 &&
    jsonLdTargetStateCount === 0;

  const finalReasons = uniqueSorted(reasons);
  const finalStates = uniqueSorted(detectedStates);
  const finalCities = uniqueSorted(detectedCities);

  // Case A: Exact target confirmation (phone, target ZIP, or target street address) -> always pass
  if (hasExactTargetConfirmation) {
    return {
      verdict: 'pass',
      confidence: 0.97,
      reasons: uniqueSorted(positiveReasons),
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  // Case B: Strong local state/metro confirmation on page
  if (hasStrongLocalPositive) {
    // Only still reject if the URL itself is explicitly pinned to a different city/state
    // (e.g. `/menu-boston.html`) AND there is no target-city/ZIP match on page.
    if (
      urlAssessment.verdict === 'reject' &&
      !hasTargetCityWithState &&
      !hasTargetCityMention
    ) {
      return {
        verdict: 'suspicious',
        confidence: 0.6,
        reasons: finalReasons,
        detectedStates: finalStates,
        detectedCities: finalCities,
      };
    }
    return {
      verdict: 'pass',
      confidence: 0.9,
      reasons: uniqueSorted(positiveReasons),
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  // Case C: No strong local confirmation -> evaluate explicit out-of-state signals
  if (hasExclusiveOutOfStateJsonLd) {
    return {
      verdict: 'reject',
      confidence: 0.96,
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  if (hasExclusiveOutOfStatePostalZip) {
    return {
      verdict: 'reject',
      confidence: 0.95,
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  if (urlAssessment.verdict === 'reject' && !hasAnyLocalPositive) {
    return {
      verdict: 'reject',
      confidence: Math.max(0.9, urlAssessment.confidence),
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  if (hasOutOfStateCityState && !hasAnyLocalPositive) {
    return {
      verdict: 'reject',
      confidence: 0.92,
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  if (
    (titleOutCities.length > 0 || bodyLocationPhrases.length > 0) &&
    !hasAnyLocalPositive
  ) {
    return {
      verdict: 'reject',
      confidence: hasOnlyOutOfStateAreaCodes ? 0.93 : 0.85,
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  if (hasOnlyOutOfStateAreaCodes && !hasAnyLocalPositive) {
    return {
      verdict: 'reject',
      confidence: 0.84,
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  // Foreign ccTLD (like `.ca` Canada) with no local confirmation on a non-empty page
  if (
    urlAssessment.verdict === 'suspicious' &&
    !hasAnyLocalPositive &&
    visibleText.length >= 80
  ) {
    const hasMetaOut = finalReasons.some((r) => r.startsWith('meta_out_of_state:'));
    return {
      verdict: hasMetaOut ? 'reject' : 'suspicious',
      confidence: hasMetaOut ? 0.88 : 0.65,
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  if (urlAssessment.verdict === 'reject' || urlAssessment.verdict === 'suspicious') {
    return {
      verdict: 'suspicious',
      confidence: 0.6,
      reasons: finalReasons,
      detectedStates: finalStates,
      detectedCities: finalCities,
    };
  }

  // Neutral / no geo conflicts (e.g. minimal menu page or JS SPA shell)
  return {
    verdict: 'pass',
    confidence: hasAnyLocalPositive ? 0.75 : 0.5,
    reasons: uniqueSorted(positiveReasons),
    detectedStates: finalStates,
    detectedCities: finalCities,
  };
}

/**
 * Evaluates a single restaurant row against its stored `website_url`, `fallback_url`,
 * `menu_snapshots` (`source_url` + `raw_text`), and distinct `dishes.source_url`s.
 */
function assessStoredRestaurantGeoFit(
  restaurant: RestaurantRecord,
  snapshots: Array<{ source_url: string; raw_text: string }>,
  dishSourceUrls: string[],
): GeoAssessment {
  const target: GeoTarget = {
    name: restaurant.name,
    address: restaurant.address,
    city: restaurant.city,
    postal_code: restaurant.postal_code,
    phone: restaurant.phone,
    lat: restaurant.lat,
    lng: restaurant.lng,
    source: restaurant.source,
    state: resolveRestaurantState(restaurant) || 'CA',
  };

  const primaryUrl =
    restaurant.website_url ||
    snapshots[0]?.source_url ||
    dishSourceUrls[0] ||
    restaurant.fallback_url ||
    '';

  const combinedSnapshotText = snapshots
    .map((s) => s.raw_text)
    .filter(Boolean)
    .join('\n\n');

  // Primary assessment combining primaryUrl + all snapshot text
  const baseAssessment = combinedSnapshotText
    ? assessPageGeoFit({
        url: primaryUrl,
        htmlOrText: combinedSnapshotText,
        target,
      })
    : primaryUrl
      ? assessUrlGeoFit(primaryUrl, target)
      : {
          verdict: 'pass' as GeoVerdict,
          confidence: 0.5,
          reasons: [],
          detectedStates: [],
          detectedCities: [],
        };

  if (baseAssessment.verdict === 'reject') {
    return baseAssessment;
  }

  // Also check all distinct stored URLs (website_url, snapshot source_urls, dish source_urls)
  // in case `website_url` was neutral (e.g. `phopasteur.com`) while a crawled menu page or
  // extracted dish came from an out-of-state URL (e.g. `phopasteurboston.net/menu-boston.html`).
  const allCrawlUrls = new Set<string>();
  if (restaurant.website_url) allCrawlUrls.add(restaurant.website_url);
  for (const snap of snapshots) {
    if (snap.source_url) allCrawlUrls.add(snap.source_url);
  }
  for (const u of dishSourceUrls) {
    if (u) allCrawlUrls.add(u);
  }

  const extraReasons = new Set<string>(baseAssessment.reasons);
  const extraStates = new Set<string>(baseAssessment.detectedStates);
  const extraCities = new Set<string>(baseAssessment.detectedCities);

  const hasStrongPageConfirmation =
    (combinedSnapshotText.length > 0 &&
      baseAssessment.verdict === 'pass' &&
      baseAssessment.confidence >= 0.85) ||
    baseAssessment.reasons.includes('url_local_positive');

  let rejectedSecondaryCount = 0;
  let checkedSecondaryCount = 0;
  let maxSecondaryConfidence = 0;

  for (const candidateUrl of allCrawlUrls) {
    if (candidateUrl === primaryUrl) continue;
    checkedSecondaryCount++;
    const urlFit = assessUrlGeoFit(candidateUrl, target);
    if (urlFit.verdict === 'reject' && !hasStrongPageConfirmation) {
      rejectedSecondaryCount++;
      maxSecondaryConfidence = Math.max(maxSecondaryConfidence, urlFit.confidence);
      for (const r of urlFit.reasons) extraReasons.add(r);
      for (const s of urlFit.detectedStates) extraStates.add(s);
      for (const c of urlFit.detectedCities) extraCities.add(c);
    } else if (
      urlFit.verdict !== 'pass' &&
      baseAssessment.verdict === 'pass' &&
      !hasStrongPageConfirmation
    ) {
      maxSecondaryConfidence = Math.max(maxSecondaryConfidence, urlFit.confidence);
      for (const r of urlFit.reasons) extraReasons.add(r);
      for (const s of urlFit.detectedStates) extraStates.add(s);
      for (const c of urlFit.detectedCities) extraCities.add(c);
    }
  }

  if (rejectedSecondaryCount > 0 && !hasStrongPageConfirmation) {
    // Only hard-reject when EVERY dish source URL is out-of-state (e.g. a neutral homepage
    // whose entire menu came from `phopasteurboston.net/menu-boston.html`). Multi-location
    // chains (e.g. Dough Zone, Eataly, Chili's) with one non-CA location link stay `suspicious`.
    const allDishUrlsRejected =
      dishSourceUrls.length > 0 &&
      dishSourceUrls.every((u) => assessUrlGeoFit(u, target).verdict === 'reject');
    return {
      verdict:
        allDishUrlsRejected ||
        (dishSourceUrls.length === 0 && rejectedSecondaryCount === checkedSecondaryCount)
          ? 'reject'
          : 'suspicious',
      confidence: maxSecondaryConfidence,
      reasons: uniqueSorted(extraReasons),
      detectedStates: uniqueSorted(extraStates),
      detectedCities: uniqueSorted(extraCities),
    };
  }

  if (extraReasons.size > baseAssessment.reasons.length && baseAssessment.verdict === 'pass') {
    return {
      verdict: 'suspicious',
      confidence: Math.max(baseAssessment.confidence, maxSecondaryConfidence),
      reasons: uniqueSorted(extraReasons),
      detectedStates: uniqueSorted(extraStates),
      detectedCities: uniqueSorted(extraCities),
    };
  }

  // Check fallback_url if there is no strong local confirmation on primary/snapshots
  if (
    restaurant.fallback_url &&
    restaurant.fallback_url !== primaryUrl &&
    !hasStrongPageConfirmation
  ) {
    const fbFit = assessUrlGeoFit(restaurant.fallback_url, target);
    if (fbFit.verdict === 'reject' && !restaurant.website_url && snapshots.length === 0) {
      return fbFit;
    }
    if (fbFit.verdict === 'reject' && baseAssessment.verdict === 'pass' && baseAssessment.confidence <= 0.55) {
      return {
        verdict: 'suspicious',
        confidence: 0.65,
        reasons: uniqueSorted([
          ...fbFit.reasons.map((r) => `fallback_${r}`),
        ]),
        detectedStates: uniqueSorted([...extraStates, ...fbFit.detectedStates]),
        detectedCities: uniqueSorted([...extraCities, ...fbFit.detectedCities]),
      };
    }
  }

  return baseAssessment;
}

/**
 * Deletes a quarantined restaurant's dishes from both `dishes_fts` and `dishes_fts_cjk`
 * prior to deleting from `dishes`. Compatible with both the 6-column legacy FTS5 table
 * and upgraded FTS5 schemas (where `store.rebuildFts()` is also invoked after commit).
 */
function deleteRestaurantDishesFromFts(
  store: MenuStore,
  restaurantId: number,
  hasRebuildFtsMethod: boolean,
): void {
  store.db
    .prepare(
      `DELETE FROM dishes_fts_cjk
       WHERE rowid IN (SELECT id FROM dishes WHERE restaurant_id = ?)`,
    )
    .run(restaurantId);

  // If store.rebuildFts() exists, we will rebuild dishes_fts cleanly after commit;
  // otherwise delete exact rows from the external-content FTS5 table now.
  if (hasRebuildFtsMethod) return;

  const ftsCols = (
    store.db.prepare(`PRAGMA table_info(dishes_fts)`).all() as Array<{ name: string }>
  ).map((c) => c.name);

  const isLegacy6Col =
    ftsCols.length === 6 &&
    ftsCols[0] === 'raw_name' &&
    ftsCols[1] === 'canonical_name' &&
    ftsCols[2] === 'native_name' &&
    ftsCols[3] === 'description' &&
    ftsCols[4] === 'flavor_tags' &&
    ftsCols[5] === 'dietary_tags';

  if (!isLegacy6Col) return;

  const existingRows = store.db
    .prepare(
      `SELECT id, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags
       FROM dishes WHERE restaurant_id = ?`,
    )
    .all(restaurantId) as Array<{
    id: number;
    raw_name: string;
    canonical_name: string;
    native_name: string | null;
    description: string | null;
    flavor_tags: string;
    dietary_tags: string;
  }>;

  if (existingRows.length === 0) return;

  const deleteFts = store.db.prepare(
    `INSERT INTO dishes_fts (dishes_fts, rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
     VALUES ('delete', ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const row of existingRows) {
    deleteFts.run(
      row.id,
      foldVietnameseD(row.raw_name),
      foldVietnameseD(row.canonical_name),
      foldVietnameseD(row.native_name ?? ''),
      foldVietnameseD(row.description ?? ''),
      foldVietnameseD(safeParseStringArray(row.flavor_tags).join(' ')),
      foldVietnameseD(safeParseStringArray(row.dietary_tags).join(' ')),
    );
  }
}

/**
 * Audits all restaurants in SQLite that have a `website_url` or `menu_snapshots`
 * for geographic / wrong-city mismatches.
 *
 * - Default (`quarantine: false`): dry-run report without modifying the DB.
 * - With `quarantine: true`: for `verdict === 'reject'` restaurants, atomically
 *   clears `website_url`, `website_source`, `source_type`, `fallback_url`, deletes
 *   `dishes` (cascading `dish_embeddings`), `menu_snapshots`, and `extraction_state`,
 *   resets `crawl_status = 'pending'` and `crawl_jobs`, sets `error_reason = 'geo_quarantined: ...'`,
 *   and keeps FTS5 indexes in sync.
 */
export function runGeoAuditStage(
  store: MenuStore,
  options: GeoAuditOptions = {},
): GeoAuditSummary {
  const quarantine = Boolean(options.quarantine);
  const clauses: string[] = [
    `(r.website_url IS NOT NULL OR EXISTS (SELECT 1 FROM menu_snapshots ms WHERE ms.restaurant_id = r.id))`,
  ];
  const params: Array<string | number> = [];

  if (options.onlyGolden) {
    clauses.push('r.is_golden = 1');
  }
  if (options.restaurantIds && options.restaurantIds.length > 0) {
    clauses.push(
      `r.id IN (${options.restaurantIds.map(() => '?').join(',')})`,
    );
    params.push(...options.restaurantIds);
  }

  const limitSql =
    typeof options.limit === 'number' && options.limit > 0 ? 'LIMIT ?' : '';
  if (limitSql) {
    params.push(Math.floor(options.limit!));
  }

  const restaurants = store.db
    .prepare(
      `SELECT r.*
       FROM restaurants r
       WHERE ${clauses.join(' AND ')}
       ORDER BY r.is_golden DESC, r.id ASC
       ${limitSql}`,
    )
    .all(...params) as unknown as RestaurantRecord[];

  const summary: GeoAuditSummary = {
    inspected: 0,
    passed: 0,
    suspicious: 0,
    rejected: 0,
    quarantined: 0,
    dishesRemoved: 0,
    snapshotsRemoved: 0,
    dryRun: !quarantine,
    flagged: [],
  };

  if (restaurants.length === 0) {
    return summary;
  }

  const dishCountStmt = store.db.prepare(
    `SELECT COUNT(*) AS cnt FROM dishes WHERE restaurant_id = ?`,
  );
  const dishSourceUrlsStmt = store.db.prepare(
    `SELECT DISTINCT source_url FROM dishes WHERE restaurant_id = ?`,
  );

  const toQuarantine: Array<{
    restaurant: RestaurantRecord;
    assessment: GeoAssessment;
    flaggedEntry: GeoAuditFlaggedRestaurant;
  }> = [];

  for (const r of restaurants) {
    summary.inspected++;
    const snapshots = store.getSnapshotsForRestaurant(r.id);
    const dishCountRow = dishCountStmt.get(r.id) as { cnt: number };
    const dishCount = Number(dishCountRow?.cnt ?? 0);
    const dishSourceUrls = (
      dishSourceUrlsStmt.all(r.id) as Array<{ source_url: string }>
    ).map((row) => row.source_url);

    const assessment = assessStoredRestaurantGeoFit(r, snapshots, dishSourceUrls);

    if (assessment.verdict === 'pass') {
      summary.passed++;
      continue;
    }

    const entry: GeoAuditFlaggedRestaurant = {
      id: r.id,
      name: r.name,
      city: r.city,
      postal_code: r.postal_code,
      website_url: r.website_url,
      fallback_url: r.fallback_url,
      website_source: r.website_source,
      verdict: assessment.verdict,
      confidence: assessment.confidence,
      reasons: assessment.reasons,
      detectedStates: assessment.detectedStates,
      detectedCities: assessment.detectedCities,
      dishCount,
      snapshotCount: snapshots.length,
      quarantined: false,
    };
    summary.flagged.push(entry);

    if (assessment.verdict === 'suspicious') {
      summary.suspicious++;
      options.onProgress?.(
        `[audit-geo:suspicious] #${r.id} ${r.name} (${r.city}) -> ${r.website_url ?? '(snapshot)'} [${assessment.reasons.join(', ')}]`,
      );
    } else {
      summary.rejected++;
      options.onProgress?.(
        `[audit-geo:reject] #${r.id} ${r.name} (${r.city}) -> ${r.website_url ?? '(snapshot)'} dishes=${dishCount} [${assessment.reasons.join(', ')}]`,
      );
      if (quarantine) {
        toQuarantine.push({ restaurant: r, assessment, flaggedEntry: entry });
      }
    }
  }

  if (quarantine && toQuarantine.length > 0) {
    const storeWithRebuild = store as MenuStore & { rebuildFts?: () => void };
    const hasRebuildFtsMethod = typeof storeWithRebuild.rebuildFts === 'function';

    const deleteDishesStmt = store.db.prepare(
      `DELETE FROM dishes WHERE restaurant_id = ?`,
    );
    const deleteSnapshotsStmt = store.db.prepare(
      `DELETE FROM menu_snapshots WHERE restaurant_id = ?`,
    );
    const deleteExtractionStateStmt = store.db.prepare(
      `DELETE FROM extraction_state WHERE restaurant_id = ?`,
    );
    const resetRestaurantStmt = store.db.prepare(
      `UPDATE restaurants
       SET website_url = NULL,
           website_source = NULL,
           source_type = NULL,
           fallback_url = NULL,
           crawl_status = 'pending',
           error_reason = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
    );
    const resetJobsStmt = store.db.prepare(
      `UPDATE crawl_jobs
       SET status = 'pending',
           last_error = ?,
           updated_at = datetime('now')
       WHERE restaurant_id = ?`,
    );

    let totalDishesDeleted = 0;

    store.db.exec('BEGIN');
    try {
      for (const item of toQuarantine) {
        const { restaurant, assessment, flaggedEntry } = item;
        const reasonSummary = assessment.reasons.slice(0, 3).join('; ').slice(0, 180);
        const errorReason = `geo_quarantined: ${reasonSummary || 'out_of_state_mismatch'}`;

        deleteRestaurantDishesFromFts(store, restaurant.id, hasRebuildFtsMethod);

        const dishRes = deleteDishesStmt.run(restaurant.id);
        const snapRes = deleteSnapshotsStmt.run(restaurant.id);
        deleteExtractionStateStmt.run(restaurant.id);
        resetRestaurantStmt.run(errorReason, restaurant.id);
        resetJobsStmt.run(errorReason, restaurant.id);

        const removedDishes = Number(dishRes.changes ?? 0);
        const removedSnaps = Number(snapRes.changes ?? 0);
        totalDishesDeleted += removedDishes;
        summary.dishesRemoved += removedDishes;
        summary.snapshotsRemoved += removedSnaps;
        summary.quarantined++;
        flaggedEntry.quarantined = true;
      }

      // If schema was upgraded beyond 6-column legacy FTS5 and store.rebuildFts()
      // is not present, trigger FTS5 external-content rebuild inside the transaction.
      if (!hasRebuildFtsMethod && totalDishesDeleted > 0) {
        const ftsCols = (
          store.db.prepare(`PRAGMA table_info(dishes_fts)`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        if (ftsCols.length !== 6) {
          try {
            store.db.exec(`INSERT INTO dishes_fts(dishes_fts) VALUES('rebuild')`);
          } catch {
            // Ignore if FTS5 table is non-standard; caller's rebuildFts handles it
          }
        }
      }

      store.db.exec('COMMIT');
    } catch (err) {
      store.db.exec('ROLLBACK');
      throw err;
    }

    if (hasRebuildFtsMethod && totalDishesDeleted > 0) {
      storeWithRebuild.rebuildFts!();
    }
  }

  return summary;
}
