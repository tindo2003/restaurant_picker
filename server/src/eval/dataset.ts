import type { QueryType } from '../../../shared/types.js';

export interface Layer1EvalCase {
  id: string;
  query: string;
  category: 'exact_curated' | 'exact_live' | 'typo_dish' | 'cuisine' | 'vibe';
  expectedQueryType: QueryType;
  /** At least one of these normalized substrings should appear in canonicalName/variants/suggestedDishes */
  expectedHints: string[];
  /** Dishes/phrases that indicate prompt-anchoring leakage or severe category error */
  forbiddenHits?: string[];
  expectedModifier?: string;
  expectOpenLate?: boolean;
  notes: string;
}

export interface Layer2AnchorCase {
  id: string;
  query: string;
  locationLabel: string;
  lat: number;
  lng: number;
  radiusMiles: number;
  /** Substrings in matchedItemName/snippet that represent known false-positive traps */
  falsePositiveTraps: string[];
  /** Optional substrings expected among verified results' dish names/snippets (for sanity check) */
  expectedDishSignals: string[];
  notes: string;
}

export const LAYER1_CASES: Layer1EvalCase[] = [
  // === Exact curated dishes (fast-path check + direct LLM comparison) ===
  {
    id: 'exact-sup-cua',
    query: 'súp cua',
    category: 'exact_curated',
    expectedQueryType: 'dish',
    expectedHints: ['sup cua', 'crab soup', 'crab asparagus', 'crab & asparagus'],
    forbiddenHits: ['bun rieu', 'banh canh cua'],
    notes: 'Core Vietnamese diacritic dish with Bay Area menu aliases',
  },
  {
    id: 'exact-sup-cua-quail-egg',
    query: 'sup cua with quail egg',
    category: 'exact_curated',
    expectedQueryType: 'dish',
    expectedHints: ['sup cua', 'crab soup', 'crab asparagus'],
    expectedModifier: 'quail egg',
    notes: 'ASCII Vietnamese dish + trailing "with ..." modifier',
  },
  {
    id: 'exact-bbh-open-late',
    query: 'bún bò huế open late',
    category: 'exact_curated',
    expectedQueryType: 'dish',
    expectedHints: ['bun bo hue', 'spicy beef noodle'],
    expectOpenLate: true,
    notes: 'Exact dish + open late modifier',
  },

  // === Exact non-curated dishes (forces live LLM) ===
  {
    id: 'live-banh-canh-cua',
    query: 'bánh canh cua',
    category: 'exact_live',
    expectedQueryType: 'dish',
    expectedHints: ['banh canh cua', 'crab tapioca', 'crab udon', 'thick noodle'],
    forbiddenHits: ['sup cua', 'laksa', 'khao soi'],
    notes: 'Non-curated Vietnamese crab tapioca noodle soup (must not confuse with súp cua)',
  },
  {
    id: 'live-luosifen',
    query: 'luosifen',
    category: 'exact_live',
    expectedQueryType: 'dish',
    expectedHints: ['luosifen', 'snail', 'liuzhou', '螺蛳粉', '螺螄粉'],
    forbiddenHits: ['laksa', 'khao soi', 'spicy miso ramen'],
    notes: 'Non-curated Guangxi river snail rice noodle soup (tests CJK/English aliases)',
  },
  {
    id: 'live-mi-quang',
    query: 'mì quảng',
    category: 'exact_live',
    expectedQueryType: 'dish',
    expectedHints: ['mi quang', 'turmeric', 'quang noodle'],
    forbiddenHits: ['pho', 'laksa', 'khao soi'],
    notes: 'Non-curated Central Vietnamese turmeric noodle dish',
  },

  // === Typos / phonetic spellings ===
  {
    id: 'typo-xlb',
    query: 'xiao long boa',
    category: 'typo_dish',
    expectedQueryType: 'dish',
    expectedHints: ['xiao long bao', 'soup dumpling', 'xlb'],
    forbiddenHits: ['laksa', 'khao soi'],
    notes: 'Common typo for xiao long bao',
  },
  {
    id: 'typo-khao-soi',
    query: 'kao soy',
    category: 'typo_dish',
    expectedQueryType: 'dish',
    expectedHints: ['khao soi', 'curry noodle', 'chiang mai'],
    notes: 'Phonetic spelling of khao soi',
  },

  // === Broad cuisines ===
  {
    id: 'cuisine-vietnamese',
    query: 'Vietnamese',
    category: 'cuisine',
    expectedQueryType: 'cuisine',
    expectedHints: ['vietnamese'],
    notes: 'Broad cuisine query',
  },
  {
    id: 'cuisine-burmese',
    query: 'Burmese',
    category: 'cuisine',
    expectedQueryType: 'cuisine',
    expectedHints: ['burmese', 'myanmar'],
    notes: 'Bay Area cuisine (tea leaf salad / mohinga spots)',
  },

  // === Descriptive & colloquial vibes (prompt-leakage & culinary reasoning stress test) ===
  {
    id: 'vibe-stinky',
    query: 'i want something stinky',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: [
      'stinky tofu',
      'chou doufu',
      'luosifen',
      'bun dau mam tom',
      'mam tom',
      'bun mam',
      'natto',
      'cheonggukjang',
      'durian',
      'fermented',
      'shrimp paste',
    ],
    forbiddenHits: ['laksa', 'khao soi', 'spicy miso ramen', 'bun bo hue'],
    notes: 'User bug report: must recommend genuinely pungent/fermented dishes, never spicy noodle soup examples',
  },
  {
    id: 'vibe-spicy-noodle-soup',
    query: 'something noodle soup and spicy',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: ['bun bo hue', 'khao soi', 'laksa', 'spicy', 'ramen', 'dan dan', 'tom yum', 'beef noodle'],
    notes: 'Classic spicy noodle soup craving',
  },
  {
    id: 'vibe-rainy-comfort-broth',
    query: 'warm rainy day comforting broth',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: ['pho', 'congee', 'jook', 'wonton', 'soup', 'ramen', 'seolleongtang', 'samgyetang', 'sup cua', 'broth'],
    notes: 'Comforting non-spicy broth craving',
  },
  {
    id: 'vibe-crispy-street-food',
    query: 'crispy savory street food',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: ['banh xeo', 'taco', 'birria', 'popcorn chicken', 'takoyaki', 'scallion pancake', 'empanada', 'fried', 'crispy', 'samosa', 'katsu'],
    forbiddenHits: ['laksa', 'khao soi', 'spicy miso ramen'],
    notes: 'Crispy savory street food craving',
  },
  {
    id: 'vibe-sweet-icy-tropical',
    query: 'something sweet, icy, and tropical for dessert',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: ['mango', 'che', 'halo', 'shaved ice', 'bingsu', 'sago', 'coconut', 'pandan', 'snow ice'],
    forbiddenHits: ['laksa', 'khao soi', 'spicy miso ramen', 'bun bo hue'],
    notes: 'Dessert vibe — zero savory soup leakage allowed',
  },
  {
    id: 'vibe-smoky-grilled-rice',
    query: 'smoky grilled meat over rice',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: ['com tam', 'suon nuong', 'galbi', 'kalbi', 'bulgogi', 'yakitori', 'kebab', 'kabob', 'char siu', 'bbq', 'teriyaki', 'shawarma', 'grilled'],
    forbiddenHits: ['laksa', 'khao soi', 'spicy miso ramen'],
    notes: 'Grilled rice plate vibe',
  },
  {
    id: 'vibe-sour-tangy-seafood-soup',
    query: 'sour and tangy seafood soup',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: ['canh chua', 'tom yum', 'sinigang', 'hot and sour', 'ceviche', 'aguachile', 'bouillabaisse', 'cioppino', 'seafood'],
    forbiddenHits: ['spicy miso ramen', 'khao soi'],
    notes: 'Sour/tangy seafood soup vibe',
  },
  {
    id: 'vibe-garlicky-buttery-noodles',
    query: 'something garlicky and buttery noodles',
    category: 'vibe',
    expectedQueryType: 'vibe',
    expectedHints: ['garlic noodle', 'scampi', 'butter', 'aglio', 'mazemen', 'cacio'],
    forbiddenHits: ['laksa', 'khao soi', 'spicy miso ramen', 'bun bo hue'],
    notes: 'Bay Area classic (Vietnamese-style garlic noodles, pasta, etc.)',
  },
];

export const LAYER2_ANCHORS: Layer2AnchorCase[] = [
  {
    id: 'e2e-sup-cua-sj',
    query: 'súp cua',
    locationLabel: 'San Jose, CA',
    lat: 37.3382,
    lng: -121.8863,
    radiusMiles: 5,
    falsePositiveTraps: ['bun rieu', 'banh canh cua', 'mi tom cua', 'nem cua be', 'cha cua'],
    expectedDishSignals: ['sup cua', 'soup cua', 'mang cua', 'crab', 'asparagus'],
    notes: 'Primary anchor: Vietnamese crab soup in San Jose; tests diacritics, auto-widen, and crab-noodle false-positive traps',
  },
  {
    id: 'e2e-khao-soi-mtv',
    query: 'khao soi',
    locationLabel: 'Mountain View, CA',
    lat: 37.3861,
    lng: -122.0839,
    radiusMiles: 5,
    falsePositiveTraps: ['pad thai', 'pad see ew', 'green curry', 'panang'],
    expectedDishSignals: ['khao soi', 'khao soy', 'kao soi', 'chiang mai'],
    notes: 'Thai regional dish in Mountain View / Sunnyvale',
  },
  {
    id: 'e2e-xlb-cupertino',
    query: 'xiao long bao',
    locationLabel: 'Cupertino, CA',
    lat: 37.323,
    lng: -122.0322,
    radiusMiles: 5,
    falsePositiveTraps: ['potsticker', 'gyoza', 'wonton'],
    expectedDishSignals: ['xiao long bao', 'xiaolongbao', 'xlb', 'soup dumpling'],
    notes: 'High-density Cupertino/Santa Clara soup dumpling anchor',
  },
  {
    id: 'e2e-stinky-sj',
    query: 'i want something stinky',
    locationLabel: 'San Jose, CA',
    lat: 37.3382,
    lng: -121.8863,
    radiusMiles: 5,
    falsePositiveTraps: ['laksa', 'khao soi', 'spicy miso ramen', 'pho'],
    expectedDishSignals: ['stinky tofu', 'luosifen', 'mam tom', 'bun mam', 'natto', 'cheonggukjang', 'durian', 'fermented'],
    notes: 'Baseline reproduction of the user screenshot vibe failure',
  },
];
