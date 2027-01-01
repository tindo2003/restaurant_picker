import {
  OVERTURE_REGION_PRESETS,
  type BboxSpec,
} from '../config.js';

export type PrioritizeRegionPreset =
  | 'bay_area_core5'
  | 'scc'
  | 'sf'
  | 'alameda'
  | 'san_mateo'
  | 'contra_costa'
  | 'la'
  | 'oc'
  | 'nyc';

export interface SubredditTarget {
  name: string;
  isGeneralSub: boolean;
  foodFlairs?: string[];
}

export interface PrioritizePresetSpec {
  region: PrioritizeRegionPreset;
  label: string;
  bbox: BboxSpec;
  dedicatedFoodSubs: string[];
  generalSubs: string[];
  cities: string[];
  foodFlairs?: string[];
}

export interface ResolvedPrioritizeScope {
  scopeLabel: string;
  region: PrioritizeRegionPreset | null;
  bbox: BboxSpec | null;
  cities: string[];
  targets: SubredditTarget[];
}

function dedupeCaseInsensitive(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

const BAY_AREA_SHARED_FOOD_SUBS = ['BayAreaFood', 'BayAreaFoodies'];
const BAY_AREA_FOOD_FLAIRS = [
  'Food',
  'Food & Drink',
  'Food/Drink',
  'Restaurants',
  'Dining',
  'Eats',
];

const SF_SPEC: PrioritizePresetSpec = {
  region: 'sf',
  label: 'San Francisco',
  bbox: OVERTURE_REGION_PRESETS.sf,
  dedicatedFoodSubs: ['sffood', ...BAY_AREA_SHARED_FOOD_SUBS],
  generalSubs: ['AskSF', 'sanfrancisco'],
  cities: ['SAN FRANCISCO'],
  foodFlairs: BAY_AREA_FOOD_FLAIRS,
};

const SCC_SPEC: PrioritizePresetSpec = {
  region: 'scc',
  label: 'Santa Clara County',
  bbox: OVERTURE_REGION_PRESETS.scc,
  dedicatedFoodSubs: [...BAY_AREA_SHARED_FOOD_SUBS],
  generalSubs: [
    'SanJose',
    'Sunnyvale',
    'mountainview',
    'cupertino',
    'paloalto',
    'santaclara',
  ],
  cities: [
    'SAN JOSE',
    'PALO ALTO',
    'MOUNTAIN VIEW',
    'SUNNYVALE',
    'CUPERTINO',
    'SANTA CLARA',
    'MILPITAS',
    'CAMPBELL',
    'LOS GATOS',
    'SARATOGA',
    'MORGAN HILL',
    'GILROY',
    'LOS ALTOS',
  ],
  foodFlairs: BAY_AREA_FOOD_FLAIRS,
};

const ALAMEDA_SPEC: PrioritizePresetSpec = {
  region: 'alameda',
  label: 'Alameda County',
  bbox: OVERTURE_REGION_PRESETS.alameda,
  dedicatedFoodSubs: ['oaklandfood', ...BAY_AREA_SHARED_FOOD_SUBS],
  generalSubs: [
    'oakland',
    'berkeley',
    'Fremont',
    'eastbay',
    'alameda',
    'livermore',
    'pleasanton',
    'dublin',
  ],
  cities: [
    'OAKLAND',
    'BERKELEY',
    'FREMONT',
    'ALAMEDA',
    'SAN LEANDRO',
    'HAYWARD',
    'UNION CITY',
    'NEWARK',
    'PLEASANTON',
    'LIVERMORE',
    'DUBLIN',
    'EMERYVILLE',
    'ALBANY',
  ],
  foodFlairs: BAY_AREA_FOOD_FLAIRS,
};

const SAN_MATEO_SPEC: PrioritizePresetSpec = {
  region: 'san_mateo',
  label: 'San Mateo County',
  bbox: OVERTURE_REGION_PRESETS.san_mateo,
  dedicatedFoodSubs: [...BAY_AREA_SHARED_FOOD_SUBS],
  generalSubs: [
    'SanMateo',
    'RedwoodCity',
    'Peninsula',
    'DalyCity',
    'burlingame',
    'menlopark',
  ],
  cities: [
    'SAN MATEO',
    'REDWOOD CITY',
    'DALY CITY',
    'SOUTH SAN FRANCISCO',
    'MENLO PARK',
    'BURLINGAME',
    'SAN BRUNO',
    'MILLBRAE',
    'SAN CARLOS',
    'BELMONT',
    'FOSTER CITY',
    'HALF MOON BAY',
    'PACIFICA',
  ],
  foodFlairs: BAY_AREA_FOOD_FLAIRS,
};

const CONTRA_COSTA_SPEC: PrioritizePresetSpec = {
  region: 'contra_costa',
  label: 'Contra Costa County',
  bbox: OVERTURE_REGION_PRESETS.contra_costa,
  dedicatedFoodSubs: [...BAY_AREA_SHARED_FOOD_SUBS],
  generalSubs: [
    'walnutcreek',
    'concordca',
    'eastbay',
    'richmondca',
    'sanramon',
    'contracosta',
  ],
  cities: [
    'WALNUT CREEK',
    'CONCORD',
    'RICHMOND',
    'SAN RAMON',
    'ANTIOCH',
    'BRENTWOOD',
    'PLEASANT HILL',
    'MARTINEZ',
    'LAFAYETTE',
    'ORINDA',
    'DANVILLE',
    'PITTSBURG',
    'EL CERRITO',
  ],
  foodFlairs: BAY_AREA_FOOD_FLAIRS,
};

const CORE5_COUNTY_SPECS = [
  SF_SPEC,
  SAN_MATEO_SPEC,
  SCC_SPEC,
  ALAMEDA_SPEC,
  CONTRA_COSTA_SPEC,
];

const CORE5_DEDICATED = dedupeCaseInsensitive(
  CORE5_COUNTY_SPECS.flatMap((s) => s.dedicatedFoodSubs),
);
const CORE5_DEDICATED_SET = new Set(
  CORE5_DEDICATED.map((s) => s.toLowerCase()),
);
const CORE5_GENERAL = dedupeCaseInsensitive([
  ...CORE5_COUNTY_SPECS.flatMap((s) => s.generalSubs),
  'bayarea',
]).filter((s) => !CORE5_DEDICATED_SET.has(s.toLowerCase()));

export const PRIORITIZE_REGION_PRESETS: Record<
  PrioritizeRegionPreset,
  PrioritizePresetSpec
> = {
  bay_area_core5: {
    region: 'bay_area_core5',
    label: 'Bay Area Core 5 Counties',
    bbox: OVERTURE_REGION_PRESETS.bay_area_core5,
    dedicatedFoodSubs: CORE5_DEDICATED,
    generalSubs: CORE5_GENERAL,
    cities: dedupeCaseInsensitive(CORE5_COUNTY_SPECS.flatMap((s) => s.cities)),
    foodFlairs: BAY_AREA_FOOD_FLAIRS,
  },
  scc: SCC_SPEC,
  sf: SF_SPEC,
  alameda: ALAMEDA_SPEC,
  san_mateo: SAN_MATEO_SPEC,
  contra_costa: CONTRA_COSTA_SPEC,
  la: {
    region: 'la',
    label: 'Los Angeles Metro',
    bbox: {
      minLon: -118.67,
      minLat: 33.7,
      maxLon: -118.15,
      maxLat: 34.34,
    },
    dedicatedFoodSubs: ['FoodLosAngeles'],
    generalSubs: ['LosAngeles', 'AskLosAngeles'],
    cities: [
      'LOS ANGELES',
      'SANTA MONICA',
      'PASADENA',
      'GLENDALE',
      'BURBANK',
      'CULVER CITY',
      'BEVERLY HILLS',
      'WEST HOLLYWOOD',
      'KOREATOWN',
      'TORRANCE',
      'LONG BEACH',
      'ALHAMBRA',
      'MONTEREY PARK',
      'SAN GABRIEL',
    ],
    foodFlairs: ['Food', 'Food & Drink', 'Restaurants', 'Dining'],
  },
  oc: {
    region: 'oc',
    label: 'Orange County',
    bbox: {
      minLon: -118.13,
      minLat: 33.39,
      maxLon: -117.41,
      maxLat: 33.95,
    },
    dedicatedFoodSubs: ['orangecountyfood', 'OCFood'],
    generalSubs: ['orangecounty', 'irvine', 'anaheim'],
    cities: [
      'IRVINE',
      'ANAHEIM',
      'SANTA ANA',
      'COSTA MESA',
      'ORANGE',
      'FULLERTON',
      'HUNTINGTON BEACH',
      'GARDEN GROVE',
      'WESTMINSTER',
      'NEWPORT BEACH',
      'TUSTIN',
      'BUENA PARK',
      'FOUNTAIN VALLEY',
    ],
    foodFlairs: ['Food', 'Food & Drink', 'Restaurants', 'Dining'],
  },
  nyc: {
    region: 'nyc',
    label: 'New York City',
    bbox: {
      minLon: -74.26,
      minLat: 40.49,
      maxLon: -73.7,
      maxLat: 40.92,
    },
    dedicatedFoodSubs: ['FoodNYC', 'nyceats'],
    generalSubs: ['AskNYC', 'nyc', 'Brooklyn', 'queens'],
    cities: [
      'NEW YORK',
      'MANHATTAN',
      'BROOKLYN',
      'QUEENS',
      'BRONX',
      'STATEN ISLAND',
      'ASTORIA',
      'FLUSHING',
    ],
    foodFlairs: ['Food', 'Food & Drink', 'Restaurants', 'Dining'],
  },
};

/**
 * Maps lowercase local city/county subreddits to their core cities for
 * deterministic multi-branch disambiguation. Pan-regional subreddits
 * (e.g. BayAreaFood, BayAreaFoodies, bayarea) intentionally omit entries so
 * they fall back to the active preset's cities.
 */
export const SUBREDDIT_CORE_CITIES: Record<string, string[]> = {
  sffood: ['SAN FRANCISCO'],
  asksf: ['SAN FRANCISCO'],
  sanfrancisco: ['SAN FRANCISCO'],
  sanjose: ['SAN JOSE'],
  sunnyvale: ['SUNNYVALE'],
  mountainview: ['MOUNTAIN VIEW'],
  cupertino: ['CUPERTINO'],
  paloalto: ['PALO ALTO'],
  santaclara: ['SANTA CLARA'],
  oakland: ['OAKLAND'],
  oaklandfood: ['OAKLAND'],
  berkeley: ['BERKELEY'],
  fremont: ['FREMONT'],
  alameda: ['ALAMEDA'],
  livermore: ['LIVERMORE'],
  pleasanton: ['PLEASANTON'],
  dublin: ['DUBLIN'],
  eastbay: dedupeCaseInsensitive([
    ...ALAMEDA_SPEC.cities,
    ...CONTRA_COSTA_SPEC.cities,
  ]),
  sanmateo: ['SAN MATEO'],
  redwoodcity: ['REDWOOD CITY'],
  dalycity: ['DALY CITY'],
  burlingame: ['BURLINGAME'],
  menlopark: ['MENLO PARK'],
  peninsula: [...SAN_MATEO_SPEC.cities],
  walnutcreek: ['WALNUT CREEK'],
  concordca: ['CONCORD'],
  richmondca: ['RICHMOND'],
  sanramon: ['SAN RAMON'],
  contracosta: [...CONTRA_COSTA_SPEC.cities],
  losangeles: [...PRIORITIZE_REGION_PRESETS.la.cities],
  asklosangeles: [...PRIORITIZE_REGION_PRESETS.la.cities],
  foodlosangeles: [...PRIORITIZE_REGION_PRESETS.la.cities],
  orangecounty: [...PRIORITIZE_REGION_PRESETS.oc.cities],
  orangecountyfood: [...PRIORITIZE_REGION_PRESETS.oc.cities],
  ocfood: [...PRIORITIZE_REGION_PRESETS.oc.cities],
  irvine: ['IRVINE'],
  anaheim: ['ANAHEIM'],
  nyc: [...PRIORITIZE_REGION_PRESETS.nyc.cities],
  asknyc: [...PRIORITIZE_REGION_PRESETS.nyc.cities],
  foodnyc: [...PRIORITIZE_REGION_PRESETS.nyc.cities],
  nyceats: [...PRIORITIZE_REGION_PRESETS.nyc.cities],
  brooklyn: ['BROOKLYN'],
  queens: ['QUEENS'],
};

const KNOWN_GENERAL_SUBS = new Set<string>(
  Object.values(PRIORITIZE_REGION_PRESETS).flatMap((preset) =>
    preset.generalSubs.map((sub) => sub.toLowerCase()),
  ),
);

export function isPrioritizeRegionPreset(
  raw: string,
): raw is PrioritizeRegionPreset {
  return Object.prototype.hasOwnProperty.call(PRIORITIZE_REGION_PRESETS, raw);
}

function normalizeSubredditName(raw: string): string {
  return raw.trim().replace(/^\/?r\//i, '').replace(/\/+$/, '').trim();
}

export function resolvePrioritizeScope(opts: {
  region?: string;
  subreddits?: string[];
}): ResolvedPrioritizeScope {
  const regionRaw = opts.region?.trim().toLowerCase() || '';
  const cleanedSubs = dedupeCaseInsensitive(
    (opts.subreddits ?? []).map(normalizeSubredditName),
  );

  if (!regionRaw && cleanedSubs.length === 0) {
    throw new Error(
      `Either --region <preset> (${Object.keys(PRIORITIZE_REGION_PRESETS).join(', ')}) or --subreddits <list> is required.`,
    );
  }

  let preset: PrioritizePresetSpec | null = null;
  if (regionRaw) {
    if (!isPrioritizeRegionPreset(regionRaw)) {
      throw new Error(
        `Unknown --region preset "${opts.region}". Expected one of: ${Object.keys(PRIORITIZE_REGION_PRESETS).join(', ')}`,
      );
    }
    preset = PRIORITIZE_REGION_PRESETS[regionRaw];
  }

  if (cleanedSubs.length > 0) {
    const targets: SubredditTarget[] = cleanedSubs.map((name) => ({
      name,
      isGeneralSub: KNOWN_GENERAL_SUBS.has(name.toLowerCase()),
      foodFlairs: preset?.foodFlairs,
    }));
    const subTag =
      cleanedSubs.length <= 3
        ? cleanedSubs.join('-')
        : `${cleanedSubs.slice(0, 2).join('-')}-plus${cleanedSubs.length - 2}`;
    return {
      scopeLabel: preset ? `${preset.region}-${subTag}` : subTag,
      region: preset ? preset.region : null,
      bbox: preset ? preset.bbox : null,
      cities: preset ? [...preset.cities] : [],
      targets,
    };
  }

  const activePreset = preset!;
  const targets: SubredditTarget[] = [
    ...activePreset.dedicatedFoodSubs.map((name) => ({
      name,
      isGeneralSub: false,
      foodFlairs: activePreset.foodFlairs,
    })),
    ...activePreset.generalSubs.map((name) => ({
      name,
      isGeneralSub: true,
      foodFlairs: activePreset.foodFlairs,
    })),
  ];

  return {
    scopeLabel: activePreset.region,
    region: activePreset.region,
    bbox: activePreset.bbox,
    cities: [...activePreset.cities],
    targets,
  };
}

const FOOD_TITLE_RE =
  /\b(?:restaurant|restaurants|food|foodie|eat|eating|eats|eatery|eateries|dinner|lunch|brunch|breakfast|supper|takeout|take-out|delivery|menu|dish|dishes|spot|spots|cafe|cafes|coffee|boba|milk tea|bakery|bakeries|pastry|pastries|dessert|desserts|ice cream|gelato|donut|donuts|doughnut|doughnuts|ramen|pho|banh mi|taco|tacos|burrito|burritos|taqueria|sushi|sashimi|omakase|izakaya|dim sum|dumpling|dumplings|xiao long bao|noodle|noodles|udon|soba|pizza|pizzeria|burger|burgers|bbq|kbbq|barbecue|hotpot|hot pot|curry|biryani|shawarma|falafel|gyro|kebab|sandwich|sandwiches|deli|steakhouse|seafood|crab|oyster|oysters|wing|wings|fried chicken|poke|acai|thai|vietnamese|chinese|korean|japanese|mexican|indian|italian|ethiopian|peruvian|mediterranean|filipino|malaysian|burmese|taiwanese|sichuan|szechuan|cantonese|hungry|craving|cravings|happy hour|date night|late night|michelin|yelp)\b/i;

const FOOD_FLAIR_RE =
  /\b(?:food|drink|dining|restaurant|restaurants|eats|eat|cuisine|coffee|dessert|recommendation|recs)\b/i;

export function isFoodRelevantThread(
  title: string,
  linkFlairText: string | null,
  extraFlairs?: string[],
): boolean {
  if (linkFlairText) {
    const trimmedFlair = linkFlairText.trim();
    if (trimmedFlair) {
      if (FOOD_FLAIR_RE.test(trimmedFlair)) return true;
      if (
        extraFlairs?.some(
          (f) => f.trim().toLowerCase() === trimmedFlair.toLowerCase(),
        )
      ) {
        return true;
      }
    }
  }
  return FOOD_TITLE_RE.test(title);
}
