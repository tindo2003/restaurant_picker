import type { DishExpansion } from '../../../shared/types.js';
import { config } from '../config.js';
import type { DishCacheStore } from '../db/cache.js';
import { queryRequestsVegetarianOrVegan } from '../utils/dietaryContext.js';
import { normalizeText } from '../utils/text.js';
import { invokeBedrockJson, isBedrockConfigured } from './bedrock.js';
import { invokeGeminiTextJson, isGeminiConfigured } from './gemini.js';

export const BROAD_CUISINES = new Set([
  'vietnamese',
  'chinese',
  'cantonese',
  'sichuan',
  'szechuan',
  'taiwanese',
  'japanese',
  'korean',
  'thai',
  'indian',
  'mexican',
  'italian',
  'french',
  'mediterranean',
  'ethiopian',
  'filipino',
  'burmese',
  'indonesian',
  'malaysian',
  'peruvian',
  'american',
  'seafood',
  'bbq',
  'bakery',
  'dim sum',
]);

interface CuratedDishProfile {
  canonicalName: string;
  variants: string[];
  inferredCuisine: string;
  relatedCousins: string[];
}

const CURATED_DISHES: Record<string, CuratedDishProfile> = {
  'sup cua': {
    canonicalName: 'Súp Cua',
    variants: [
      'súp cua',
      'sup cua',
      'soup cua',
      'súp cua măng tây',
      'sup cua mang tay',
      'súp măng cua',
      'sup mang cua',
      'soup mang cua',
      'súp cua óc heo',
      'crab soup',
      'crab asparagus soup',
      'crab & asparagus soup',
      'crab and asparagus soup',
      'vietnamese crab soup',
      'crab meat soup',
    ],
    inferredCuisine: 'Vietnamese',
    relatedCousins: [
      'crab and corn soup',
      'crab meat fish maw soup',
      'cantonese crab soup',
    ],
  },
  'bun bo hue': {
    canonicalName: 'Bún Bò Huế',
    variants: [
      'bún bò huế',
      'bun bo hue',
      'bbh',
      'spicy beef noodle soup',
      'hue style beef noodle soup',
      'hue beef noodle soup',
    ],
    inferredCuisine: 'Vietnamese',
    relatedCousins: ['pho bo', 'beef noodle soup'],
  },
  'bun rieu': {
    canonicalName: 'Bún Riêu',
    variants: [
      'bún riêu',
      'bun rieu',
      'bún riêu cua',
      'bun rieu cua',
      'crab paste vermicelli soup',
      'tomato crab noodle soup',
    ],
    inferredCuisine: 'Vietnamese',
    relatedCousins: ['canh bun', 'crab noodle soup'],
  },
  'banh cuon': {
    canonicalName: 'Bánh Cuốn',
    variants: [
      'bánh cuốn',
      'banh cuon',
      'steamed rice rolls',
      'vietnamese rice rolls',
      'bánh ướt',
    ],
    inferredCuisine: 'Vietnamese',
    relatedCousins: ['cheung fun', 'cantonese rice noodle roll'],
  },
  'xiao long bao': {
    canonicalName: 'Xiao Long Bao',
    variants: [
      'xiao long bao',
      'xiaolongbao',
      'xlb',
      'soup dumplings',
      'shanghai soup dumplings',
      'juicy pork buns',
      '小笼包',
      '小籠包',
    ],
    inferredCuisine: 'Taiwanese',
    relatedCousins: ['sheng jian bao', 'pan-fried soup buns'],
  },
  'khao soi': {
    canonicalName: 'Khao Soi',
    variants: [
      'khao soi',
      'khao soy',
      'kao soi',
      'chiang mai curry noodles',
      'northern thai curry noodle soup',
    ],
    inferredCuisine: 'Thai',
    relatedCousins: ['laksa', 'ohn no khao swe', 'burmese coconut noodle soup'],
  },
  'birria tacos': {
    canonicalName: 'Birria Tacos',
    variants: [
      'birria tacos',
      'quesabirria',
      'quesabirria tacos',
      'tacos de birria',
      'birria de res',
      'birria consome',
    ],
    inferredCuisine: 'Mexican',
    relatedCousins: ['barbacoa tacos', 'cabeza tacos'],
  },
  'hainanese chicken rice': {
    canonicalName: 'Hainanese Chicken Rice',
    variants: [
      'hainanese chicken rice',
      'hainanese chicken',
      'hainan chicken rice',
      'singapore chicken rice',
      'khao man gai',
      'cơm gà hải nam',
    ],
    inferredCuisine: 'Singaporean',
    relatedCousins: [
      'poached ginger scallion chicken',
      'cantonese white cut chicken',
    ],
  },
};

/**
 * Returns curated Bay Area menu variants for known exact dishes (zero-cost, no LLM).
 * Used by Tier 0 local index FTS5 strict-AND matching so spelling variants like
 * "Soup Măng Cua" or "Crab Asparagus Soup" match "súp cua" as exact hits.
 */
export function getCuratedDishVariants(rawQuery: string): string[] {
  const { baseQuery } = extractModifiersFromQuery(rawQuery);
  const normBase = normalizeText(baseQuery);
  if (!normBase) return [];

  for (const [key, profile] of Object.entries(CURATED_DISHES)) {
    const normVariants = profile.variants.map((v) => normalizeText(v));
    if (normBase === key || normVariants.includes(normBase)) {
      return profile.variants;
    }
  }
  return [];
}

/**
 * Offline/mock-only vibe profiles (used ONLY when `skipLlm: true`).
 * Live queries always use the LLM expander so vibes receive full culinary reasoning.
 */
interface OfflineVibeProfile {
  test: (norm: string) => boolean;
  canonicalName: string;
  suggestedDishes: string[];
  variants: string[];
  inferredCuisine: string;
  modifiers: string[];
  searchQueries: string[];
}

const OFFLINE_VIBES: OfflineVibeProfile[] = [
  {
    test: (norm) =>
      (norm.includes('noodle') || norm.includes('soup') || norm.includes('broth')) &&
      (norm.includes('spicy') || norm.includes('hot') || norm.includes('curry') || norm.includes('fiery')),
    canonicalName: 'Spicy Noodle Soup',
    suggestedDishes: [
      'Bún Bò Huế',
      'Khao Soi',
      'Spicy Beef Noodle Soup',
      'Laksa',
      'Tom Yum Noodle Soup',
      'Spicy Miso Ramen',
    ],
    variants: [
      'bún bò huế',
      'bun bo hue',
      'khao soi',
      'chiang mai curry noodles',
      'spicy beef noodle soup',
      'spicy miso ramen',
      'laksa',
      'tom yum noodle soup',
      'dan dan noodle soup',
      'sichuan beef noodle soup',
    ],
    inferredCuisine: 'Asian Noodle Soup',
    modifiers: ['spicy', 'noodle soup'],
    searchQueries: [
      'spicy noodle soup restaurant',
      'bun bo hue khao soi ramen restaurant',
    ],
  },
  {
    test: (norm) =>
      (norm.includes('comfort') || norm.includes('warm') || norm.includes('rainy') || norm.includes('cozy')) &&
      (norm.includes('soup') || norm.includes('broth') || norm.includes('seafood') || norm.includes('crab')),
    canonicalName: 'Warm Comforting Soup',
    suggestedDishes: ['Súp Cua', 'Bún Bò Huế', 'Khao Soi', 'Xiao Long Bao'],
    variants: [
      'súp cua',
      'sup cua',
      'crab asparagus soup',
      'crab soup',
      'bún bò huế',
      'khao soi',
      'xiao long bao',
      'soup dumplings',
    ],
    inferredCuisine: 'Vietnamese & Asian Comfort',
    modifiers: ['warm', 'comforting'],
    searchQueries: ['comforting soup restaurant', 'vietnamese thai soup restaurant'],
  },
  {
    test: (norm) =>
      (norm.includes('crispy') || norm.includes('crunchy') || norm.includes('cheesy') || norm.includes('street food')) &&
      (norm.includes('taco') || norm.includes('savory') || norm.includes('dip') || norm.includes('street')),
    canonicalName: 'Crispy Savory Street Food',
    suggestedDishes: ['Birria Tacos', 'Quesabirria', 'Bánh Cuốn', 'Xiao Long Bao'],
    variants: [
      'birria tacos',
      'quesabirria',
      'tacos de birria',
      'bánh cuốn',
      'banh cuon',
      'xiao long bao',
    ],
    inferredCuisine: 'Street Food',
    modifiers: ['crispy', 'savory'],
    searchQueries: ['birria tacos street food', 'crispy savory street food restaurant'],
  },
];

function looksLikeVibeQuery(norm: string): boolean {
  return (
    /\b(something|vibe|craving|mood|feeling like|i want|warm|comforting|hearty|light|refreshing|brothy|creamy|tangy|sour|savory|crispy|crunchy|rich|stinky|funky|garlicky|buttery|smoky|icy|sweet)\b/.test(
      norm,
    ) ||
    (/\b(noodle|soup|broth|rice|dumpling|seafood|taco|dessert)\b/.test(norm) &&
      /\b(and|with|spicy|sweet|sour|crispy|creamy|hot|cold|rich|light)\b/.test(norm))
  );
}

const HOURS_MODIFIER_REGEX = /\b(open late|late night|after midnight)\b/gi;

export function stripHoursModifiers(rawQuery: string): {
  strippedQuery: string;
  openLateRequested: boolean;
} {
  let working = rawQuery.trim();
  const openLateRequested = HOURS_MODIFIER_REGEX.test(working);
  HOURS_MODIFIER_REGEX.lastIndex = 0;
  if (openLateRequested) {
    working = working.replace(HOURS_MODIFIER_REGEX, ' ').replace(/\s+/g, ' ').trim();
  }
  return {
    strippedQuery: working || rawQuery.trim(),
    openLateRequested,
  };
}

export function extractModifiersFromQuery(rawQuery: string): {
  baseQuery: string;
  modifiers: string[];
  openLateRequested: boolean;
} {
  const { strippedQuery, openLateRequested } = stripHoursModifiers(rawQuery);
  let working = strippedQuery;
  const modifiers: string[] = [];

  if (openLateRequested) {
    modifiers.push('open late');
  }

  // Strip trailing ingredient / exclusion modifiers (e.g. "with quail egg", "w/ crab",
  // "without pork blood", "no cilantro") in up to 3 passes so chained modifiers strip cleanly.
  for (let pass = 0; pass < 3; pass++) {
    const withoutMatch = working.match(/\bwithout\s+([a-zA-ZÀ-ỹ0-9\s,&-]+)$/i);
    if (withoutMatch && withoutMatch[1] && (withoutMatch.index ?? 0) > 0) {
      modifiers.push(`without ${withoutMatch[1].trim()}`);
      working = working.slice(0, withoutMatch.index).trim();
      continue;
    }

    const withMatch = working.match(/\b(?:with|w\/)\s+([a-zA-ZÀ-ỹ0-9\s,&-]+)$/i);
    if (withMatch && withMatch[1] && (withMatch.index ?? 0) > 0) {
      const prefix = working.slice(0, withMatch.index).trim();
      if (
        prefix &&
        !/^(?:(?:spicy|crispy|fresh|mixed|steamed|sauteed|sautéed|stir[\s-]?fried|seasonal|grilled|roasted|assorted|garden)\s+)*veggies?$/i.test(
          prefix,
        )
      ) {
        modifiers.push(withMatch[1].trim());
        working = prefix;
        continue;
      }
    }

    const noMatch = working.match(/\bno\s+([a-zA-ZÀ-ỹ0-9\s,&-]+)$/i);
    if (noMatch && noMatch[1] && (noMatch.index ?? 0) > 0) {
      const prefix = working.slice(0, noMatch.index).trim();
      // Guard Burmese "ohn no khao swe" (coconut noodle soup) from false "no ..." stripping
      if (prefix && !/^ohn$/i.test(prefix)) {
        modifiers.push(`no ${noMatch[1].trim()}`);
        working = prefix;
        continue;
      }
    }

    break;
  }

  const leadingModRegex =
    /^(spicy|crispy|vegetarian|vegan|veggie(?!\s*(?:&|\+|\/|,|\b(?:and|with|w)\b|\bw\/))|plant[\s-]based|meatless|meat[\s-]free|gluten[\s-]free|halal|authentic)\s+/i;
  for (let pass = 0; pass < 2; pass++) {
    const leadingMatch = working.match(leadingModRegex);
    if (leadingMatch && leadingMatch[1]) {
      modifiers.push(leadingMatch[1].toLowerCase().replace(/\s+/g, '-'));
      working = working.slice(leadingMatch[0].length).trim();
    } else {
      break;
    }
  }

  // Strip trailing dietary modifiers (e.g. "crab soup vegetarian", "pho vegan", "súp cua chay")
  // while keeping standalone generic prefixes like "cơm chay" intact and avoiding tonal words like "cơm cháy".
  const CHAY_PROTECTED_PREFIXES = new Set(['com', 'do', 'mon', 'an', 'tiem', 'quan']);
  for (let pass = 0; pass < 2; pass++) {
    const trailingEngMatch = working.match(
      /\s+(vegetarian|vegan|plant[\s-]based|meatless|meat[\s-]free)$/i,
    );
    if (trailingEngMatch && trailingEngMatch[1] && (trailingEngMatch.index ?? 0) > 0) {
      const prefix = working.slice(0, trailingEngMatch.index).trim();
      if (prefix && !/\b(?:non|not)(?:\s+(?:a|an))?$/i.test(prefix)) {
        modifiers.push(trailingEngMatch[1].toLowerCase().replace(/\s+/g, '-'));
        working = prefix;
        continue;
      }
    }

    const nfcWorking = working.normalize('NFC');
    const trailingChayMatch = nfcWorking.match(/\s+(chay)$/iu);
    if (
      trailingChayMatch &&
      trailingChayMatch[1] &&
      trailingChayMatch[1].toLowerCase() === 'chay' &&
      (trailingChayMatch.index ?? 0) > 0
    ) {
      const prefix = nfcWorking.slice(0, trailingChayMatch.index).trim();
      const normPrefix = normalizeText(prefix);
      if (
        prefix &&
        normPrefix &&
        !CHAY_PROTECTED_PREFIXES.has(normPrefix) &&
        !/\b(?:(?:non|not)(?:\s+(?:a|an))?|khong(?:\s+phai)?)$/i.test(normPrefix)
      ) {
        modifiers.push('chay');
        working = prefix;
        continue;
      }
    }

    break;
  }

  // Detect mid-query dietary modifiers (e.g. "vietnamese vegetarian crab soup")
  // while ignoring negated phrases like "non vegetarian crab soup" or "not vegan ramen".
  const midDietaryRegex =
    /\s+(vegetarian|vegan|plant[\s-]based|meatless|meat[\s-]free)\s+/i;
  const midMatch = working.match(midDietaryRegex);
  if (midMatch && midMatch[1] && midMatch.index !== undefined) {
    const midPrefix = working.slice(0, midMatch.index).trim();
    if (!/\b(?:non|not)(?:\s+(?:a|an))?$/i.test(midPrefix)) {
      modifiers.push(midMatch[1].toLowerCase().replace(/\s+/g, '-'));
      working = working.replace(midDietaryRegex, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  const uniqueModifiers = Array.from(new Set(modifiers));

  return {
    baseQuery: working.replace(/\s+/g, ' ').trim() || rawQuery.trim(),
    modifiers: uniqueModifiers,
    openLateRequested,
  };
}

/**
 * Returns true if the query (after stripping modifiers like "open late") names a
 * broad cuisine/category rather than a specific dish (e.g. "Vietnamese", "Burmese").
 */
export function isBroadCuisineQuery(rawQuery: string): boolean {
  const { baseQuery } = extractModifiersFromQuery(rawQuery);
  const normBase = normalizeText(baseQuery);
  if (!normBase) return false;
  if (BROAD_CUISINES.has(normBase)) return true;
  const withoutSuffix = normBase
    .replace(/\s+(?:food|cuisine|restaurants?)$/, '')
    .trim();
  return withoutSuffix.length > 0 && BROAD_CUISINES.has(withoutSuffix);
}

const NON_LATIN_LETTER_REGEX = /(?!\p{Script=Latin})\p{L}/u;

const KEYBOARD_ROWS = [
  'qwertyuiop',
  'poiuytrewq',
  'asdfghjkl',
  'lkjhgfdsa',
  'zxcvbnm',
  'mnbvcxz',
];

const VOWELLESS_CULINARY_ALLOWLIST = new Set([
  'bbq',
  'kbbq',
  'jbbq',
  'tbbq',
  'xlb',
  'bbh',
  'blt',
  'pbj',
  'msg',
  'chkn',
  'brgr',
  'szchwn',
  'shrmp',
  'sndwch',
  'cwrw',
]);

const NON_FOOD_CONNECTORS = new Set(['a', 'an', 'the', 'my', 'and', '&']);

/**
 * Conservative vocabulary of unambiguous non-culinary everyday objects, tools,
 * electronics, stationery, furniture, vehicles, clothing, and household items.
 * Strictly excludes any term that overlaps with a food, drink, kitchenware,
 * or restaurant concept.
 */
const NON_FOOD_NOUNS = new Set([
  // Stationery & office
  'pencil',
  'pencils',
  'pen',
  'pens',
  'eraser',
  'erasers',
  'stapler',
  'staplers',
  'paperclip',
  'paperclips',
  'notebook',
  'notebooks',
  'scissors',
  'ruler',
  'rulers',
  'calculator',
  'calculators',
  // Hardware & tools
  'screwdriver',
  'screwdrivers',
  'hammer',
  'hammers',
  'wrench',
  'wrenches',
  'pliers',
  'drill',
  'drills',
  'saw',
  'nail',
  'nails',
  'bolt',
  'bolts',
  // Electronics
  'laptop',
  'laptops',
  'computer',
  'computers',
  'keyboard',
  'keyboards',
  'monitor',
  'monitors',
  'printer',
  'printers',
  'router',
  'routers',
  'charger',
  'chargers',
  'headphone',
  'headphones',
  'earbud',
  'earbuds',
  'smartphone',
  'smartphones',
  'iphone',
  'iphones',
  'television',
  'televisions',
  'camera',
  'cameras',
  'battery',
  'batteries',
  'cable',
  'cables',
  // Furniture & household
  'chair',
  'chairs',
  'couch',
  'couches',
  'sofa',
  'sofas',
  'desk',
  'desks',
  'mattress',
  'mattresses',
  'pillow',
  'pillows',
  'blanket',
  'blankets',
  'lamp',
  'lamps',
  'mirror',
  'mirrors',
  'backpack',
  'backpacks',
  'suitcase',
  'suitcases',
  'umbrella',
  'umbrellas',
  'toothbrush',
  'toothbrushes',
  'toothpaste',
  'shampoo',
  'detergent',
  'soap',
  'toilet',
  'toilets',
  'broom',
  'brooms',
  'vacuum',
  'vacuums',
  // Vehicles & accessories
  'bicycle',
  'bicycles',
  'car',
  'cars',
  'truck',
  'trucks',
  'airplane',
  'airplanes',
  'motorcycle',
  'motorcycles',
  'tire',
  'tires',
  // Clothing & personal items
  'shirt',
  'shirts',
  'pants',
  'jeans',
  'jacket',
  'jackets',
  'sweater',
  'sweaters',
  'shoe',
  'shoes',
  'sneaker',
  'sneakers',
  'sock',
  'socks',
  'watch',
  'watches',
  'wallet',
  'wallets',
  'key',
  'keys',
]);

function hasKeyboardRowMash(token: string): boolean {
  if (token.length < 5) return false;
  for (let i = 0; i <= token.length - 5; i++) {
    const slice = token.slice(i, i + 5);
    if (KEYBOARD_ROWS.some((row) => row.includes(slice))) {
      return true;
    }
  }
  return false;
}

export function buildNonFoodMessage(rawQuery: string): string {
  const cleaned = rawQuery.trim() || 'That query';
  return `"${cleaned}" doesn't look like a dish, cuisine, or food craving. Try a dish name, cuisine, or flavor craving.`;
}

export function buildNonFoodExpansion(cleanedRaw: string): DishExpansion {
  const cleaned = cleanedRaw.trim();
  return {
    rawQuery: cleaned,
    queryType: 'non_food',
    canonicalName: cleaned,
    variants: [],
    suggestedDishes: [],
    modifiers: [],
    inferredCuisine: '',
    relatedCousins: [],
    openLateRequested: false,
    searchQueries: [],
    rejectionReason: buildNonFoodMessage(cleaned),
  };
}

/**
 * Conservative, zero-cost pre-flight filter for obvious gibberish and unambiguous
 * non-culinary objects. Designed for zero false positives on obscure, regional,
 * misspelled, or multilingual dishes.
 */
export function isDeterministicNonFoodQuery(rawQuery: string): boolean {
  const cleaned = rawQuery.trim();
  if (!cleaned) return true;

  // Never deterministically reject queries containing CJK or other non-Latin scripts
  if (NON_LATIN_LETTER_REGEX.test(cleaned)) {
    return false;
  }

  const normRaw = normalizeText(cleaned);
  if (!normRaw) return true;

  // Never reject known cuisines, curated dishes, or vibe cravings
  if (isBroadCuisineQuery(cleaned)) return false;
  if (getCuratedDishVariants(cleaned).length > 0) return false;
  if (looksLikeVibeQuery(normRaw)) return false;

  const { strippedQuery } = stripHoursModifiers(cleaned);
  const normStripped = normalizeText(strippedQuery) || normRaw;

  // Digits / symbols only (zero Latin letters)
  if (!/[a-z]/.test(normStripped)) return true;

  const tokens = normStripped.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;

  // Single ASCII letter (e.g. "a", "x")
  if (tokens.length === 1 && tokens[0].length === 1) return true;

  // Repeated-character spam (e.g. "aaaaa", "zzzzz")
  if (tokens.every((tok) => /^([a-z])\1{3,}$/.test(tok))) return true;

  // Contiguous 5+ char QWERTY keyboard-row mash (e.g. "asdfgh", "asdfghjkl", "qwerty")
  if (tokens.some((tok) => hasKeyboardRowMash(tok))) return true;

  // Vowelless Latin gibberish: single Latin-only token of length >= 4 with zero vowels
  if (tokens.length === 1) {
    const single = tokens[0];
    const inAllowlist =
      VOWELLESS_CULINARY_ALLOWLIST.has(single) ||
      (single.endsWith('s') &&
        VOWELLESS_CULINARY_ALLOWLIST.has(single.slice(0, -1)));
    if (/^[a-z]{4,}$/.test(single) && !/[aeiouy]/.test(single) && !inAllowlist) {
      return true;
    }
  }

  // Unambiguous non-culinary everyday-object guard:
  // ALL meaningful tokens must belong to NON_FOOD_NOUNS (so "pencil asparagus",
  // "screwdriver cocktail", and "mac and cheese" are NOT rejected, and standalone
  // Vietnamese "mỳ" -> "my" is preserved).
  const contentTokens =
    tokens.length > 1
      ? tokens.filter((tok) => !NON_FOOD_CONNECTORS.has(tok))
      : tokens;
  if (
    contentTokens.length > 0 &&
    contentTokens.every((tok) => NON_FOOD_NOUNS.has(tok))
  ) {
    return true;
  }

  return false;
}

/**
 * Unanchored, Bay Area menu-grounded Stage 1 expansion prompt.
 * Exported so the eval harness benchmarks the exact production prompt.
 */
export function buildExpansionPrompt(
  cleanedRaw: string,
  options: { forceLiteral?: boolean } = {},
): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    'You are a San Francisco Bay Area culinary and restaurant-menu expert.',
    'You specialize in multilingual dish names, diacritics, CJK/Vietnamese/Thai/Korean/Mexican/European menu aliases, spelling-typo recovery, and mapping descriptive food cravings to real dishes served at Bay Area restaurants.',
    'Return ONLY a single valid JSON object with no markdown prose.',
  ].join(' ');

  const userPrompt = [
    `Analyze this Bay Area restaurant search query: "${cleanedRaw}"`,
    '',
    options.forceLiteral
      ? 'The user explicitly asked to search this as a literal dish ("queryType": "dish").'
      : 'Classify queryType accurately:',
    options.forceLiteral
      ? ''
      : '- "dish": user named a specific dish (even with a typo, phonetic spelling, or modifiers like toppings / "open late").',
    options.forceLiteral
      ? ''
      : '- "cuisine": user named a broad cuisine or restaurant category without a specific dish.',
    options.forceLiteral
      ? ''
      : '- "vibe": user described an aroma, flavor, texture, temperature, or mood craving rather than a single named dish.',
    options.forceLiteral
      ? ''
      : '- "non_food": query is clearly NOT a food, dish, drink, cuisine, or food craving (e.g. everyday objects, tools, electronics, non-food topics, or random gibberish).',
    '',
    'Return JSON matching this exact schema (replace every placeholder with values derived strictly from the user query):',
    '{',
    options.forceLiteral
      ? '  "queryType": "dish",'
      : '  "queryType": "dish" | "cuisine" | "vibe" | "non_food",',
    '  "canonicalName": "<properly capitalized canonical dish, cuisine, or short craving title>",',
    '  "suggestedDishes": ["<ONLY if queryType is vibe: 4-6 distinct, concrete dishes genuinely served at Bay Area restaurants that directly satisfy this exact craving. Otherwise []>"],',
    '  "variants": ["<For dish: 4-8 exact spellings, diacritic/ASCII forms, native script (e.g. CJK/Vietnamese if applicable), and English menu aliases of ONLY this exact dish. For vibe: 6-12 concrete menu names/aliases across suggestedDishes. For cuisine: [canonicalName]. For non_food: []>"],',
    '  "modifiers": ["<only modifiers explicitly requested by the user, e.g. toppings, spice level, dietary needs, or open late>"],',
    '  "inferredCuisine": "<primary cuisine or culinary category, or empty string for non_food>",',
    '  "relatedCousins": ["<ONLY for dish: 2-4 close cousin dishes from adjacent traditions to label as similar_dish rather than exact match. For vibe/cuisine/non_food: []>"],',
    '  "openLateRequested": false,',
    '  "searchQueries": ["<1-2 concise Google Places Text Search queries that best surface Bay Area restaurants serving this, or [] for non_food>"]',
    '}',
    '',
    'Strict quality rules:',
    '- NEVER suggest dishes unrelated to the user query.',
    options.forceLiteral
      ? ''
      : '- For "non_food" queries: set variants to [], suggestedDishes to [], relatedCousins to [], searchQueries to [], inferredCuisine to "", and openLateRequested to false.',
    options.forceLiteral
      ? ''
      : '- NEVER rationalize a non-food word or gibberish into a fabricated dish (e.g., do NOT invent "Pencil Asparagus" for "pencil"). When in doubt about an unfamiliar word that could be an obscure, regional, or misspelled dish, prefer "dish".',
    '- For "dish" queries: fix obvious typos/phonetic spellings; do NOT pollute variants with different dishes from the same cuisine; set suggestedDishes to [].',
    '- For "vibe" queries: every suggestedDish MUST directly fit the user\'s exact craving AND be realistically orderable at Bay Area restaurants (do NOT include obscure foreign novelties unavailable on Bay Area menus such as surströmming or hákarl).',
    '- Set openLateRequested to true ONLY if the user mentioned late-night / open late / after midnight.',
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  return { systemPrompt, userPrompt };
}

export interface ExpandDishResult {
  expansion: DishExpansion;
  usedBedrock: boolean;
  fromCache: boolean;
}

export interface ExpandDishOptions {
  skipLlm?: boolean;
  skipCache?: boolean;
  forceLiteral?: boolean;
  signal?: AbortSignal;
}

/**
 * Expands a user's dish, cuisine, or descriptive vibe query into canonical dish names,
 * multilingual/CJK/diacritic variants, modifiers, inferred cuisine, and close cousins.
 * Order: SQLite TTL cache (unless skipCache) -> Broad cuisines -> Curated exact dishes ->
 * Offline vibes (only when skipLlm) -> AWS Bedrock (Claude Haiku 4.5 -> Nova 2 Lite) -> Gemini fallback.
 */
export async function expandDishQuery(
  rawQuery: string,
  cache: DishCacheStore,
  options: ExpandDishOptions = {},
): Promise<ExpandDishResult> {
  const cleanedRaw = rawQuery.trim();
  const normRaw = normalizeText(cleanedRaw);
  const { baseQuery, modifiers, openLateRequested } =
    extractModifiersFromQuery(cleanedRaw);
  const normBase = normalizeText(baseQuery);
  const queryWantsVeg = queryRequestsVegetarianOrVegan(cleanedRaw, modifiers);
  const baseCacheKey = options.forceLiteral
    ? `literal::${cleanedRaw}`
    : cleanedRaw;
  const cacheKey = queryWantsVeg ? `${baseCacheKey} vegintent1` : baseCacheKey;

  if (!options.skipCache) {
    const cached = await cache.getDishExpansion(cacheKey);
    if (cached) {
      return { expansion: cached, usedBedrock: false, fromCache: true };
    }
  }

  // 1. Broad cuisine check (unless user forced literal dish)
  if (!options.forceLiteral && BROAD_CUISINES.has(normBase)) {
    const title = baseQuery
      .split(' ')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ''))
      .join(' ');
    const expansion: DishExpansion = {
      rawQuery: cleanedRaw,
      queryType: 'cuisine',
      canonicalName: title,
      variants: queryWantsVeg
        ? [
            `vegetarian ${title}`,
            `vegan ${title}`,
            'vegetarian',
            'vegan',
            'chay',
            'plant-based',
          ]
        : [title],
      suggestedDishes: [],
      modifiers,
      inferredCuisine: title,
      relatedCousins: [],
      openLateRequested,
      searchQueries: queryWantsVeg
        ? [`vegetarian ${title} restaurant`, `vegan ${title} restaurant`]
        : [`${title} restaurant`],
    };
    await cache.setDishExpansion(cacheKey, expansion);
    return { expansion, usedBedrock: false, fromCache: false };
  }

  // 2. Curated Bay Area exact dish dictionary (instant zero-cost fast path)
  for (const [key, profile] of Object.entries(CURATED_DISHES)) {
    const normVariants = profile.variants.map((v) => normalizeText(v));
    if (normBase === key || normVariants.includes(normBase)) {
      const wantsVeg = queryRequestsVegetarianOrVegan(cleanedRaw, modifiers);
      const expansion: DishExpansion = {
        rawQuery: cleanedRaw,
        queryType: 'dish',
        canonicalName: profile.canonicalName,
        variants: profile.variants,
        suggestedDishes: [],
        modifiers,
        inferredCuisine: profile.inferredCuisine,
        relatedCousins: profile.relatedCousins,
        openLateRequested,
        searchQueries: wantsVeg
          ? [
              `vegetarian ${profile.canonicalName} restaurant`,
              `vegetarian ${profile.inferredCuisine} restaurant`,
            ]
          : [
              `${profile.canonicalName} restaurant`,
              `${profile.inferredCuisine} restaurant`,
            ],
      };
      await cache.setDishExpansion(cacheKey, expansion);
      return { expansion, usedBedrock: false, fromCache: false };
    }
  }

  // 2.5. Deterministic non-food / gibberish guard (zero-cost pre-flight)
  if (!options.forceLiteral && isDeterministicNonFoodQuery(cleanedRaw)) {
    const expansion = buildNonFoodExpansion(cleanedRaw);
    await cache.setDishExpansion(cacheKey, expansion);
    return { expansion, usedBedrock: false, fromCache: false };
  }

  // 3. Offline/mock-only vibe shortcut (never intercepts live LLM mode)
  if (options.skipLlm && !options.forceLiteral) {
    for (const vibe of OFFLINE_VIBES) {
      if (vibe.test(normRaw)) {
        const expansion: DishExpansion = {
          rawQuery: cleanedRaw,
          queryType: 'vibe',
          canonicalName: vibe.canonicalName,
          suggestedDishes: vibe.suggestedDishes,
          variants: vibe.variants,
          modifiers: Array.from(new Set([...vibe.modifiers, ...modifiers])),
          inferredCuisine: vibe.inferredCuisine,
          relatedCousins: [],
          openLateRequested,
          searchQueries: vibe.searchQueries,
        };
        await cache.setDishExpansion(cacheKey, expansion);
        return { expansion, usedBedrock: false, fromCache: false };
      }
    }
  }

  // 4. LLM expansion (Claude Haiku 4.5 primary -> Nova 2 Lite fallback -> Gemini fallback)
  let llmFailed = false;
  if (!options.skipLlm && (isBedrockConfigured() || isGeminiConfigured())) {
    const { systemPrompt, userPrompt } = buildExpansionPrompt(cleanedRaw, {
      forceLiteral: options.forceLiteral,
    });

    let llmResult: Partial<DishExpansion> | null = null;
    let usedBedrock = false;

    if (isBedrockConfigured()) {
      llmResult = await invokeBedrockJson(systemPrompt, userPrompt, 950, {
        modelOrder: [config.bedrockExpandModelId, config.bedrockModelId],
        signal: options.signal,
        timeoutMs: 12_000,
      });
      if (llmResult) usedBedrock = true;
    }
    if (!llmResult && !options.signal?.aborted && isGeminiConfigured()) {
      llmResult = await invokeGeminiTextJson(systemPrompt, userPrompt);
    }

    if (
      llmResult &&
      !options.forceLiteral &&
      llmResult.queryType === 'non_food'
    ) {
      const expansion = buildNonFoodExpansion(cleanedRaw);
      await cache.setDishExpansion(cacheKey, expansion);
      return { expansion, usedBedrock, fromCache: false };
    }

    if (llmResult && llmResult.canonicalName) {
      const qType = options.forceLiteral
        ? 'dish'
        : llmResult.queryType === 'cuisine' || llmResult.queryType === 'vibe'
          ? llmResult.queryType
          : 'dish';

      const suggestedDishes =
        qType === 'vibe'
          ? Array.from(
              new Set(
                (llmResult.suggestedDishes ?? [])
                  .map((s) => s.trim())
                  .filter(Boolean),
              ),
            ).slice(0, 6)
          : [];

      const uniqueVariants = Array.from(
        new Set([
          ...(llmResult.variants ?? []),
          ...suggestedDishes,
          ...(qType === 'dish'
            ? [llmResult.canonicalName, baseQuery, normalizeText(baseQuery)]
            : []),
        ]),
      ).filter((v) => v.trim().length > 0);

      const cuisine = llmResult.inferredCuisine || 'Restaurant';
      const defaultQueries =
        qType === 'cuisine'
          ? [`${cuisine} restaurant`]
          : qType === 'vibe'
            ? [
                `${suggestedDishes.slice(0, 2).join(' ')} restaurant`.trim() ||
                  `${llmResult.canonicalName} restaurant`,
              ]
            : [`${llmResult.canonicalName} restaurant`, `${cuisine} restaurant`];

      const expansion: DishExpansion = {
        rawQuery: cleanedRaw,
        queryType: qType,
        canonicalName: llmResult.canonicalName,
        suggestedDishes,
        variants: uniqueVariants,
        modifiers: Array.from(
          new Set([...modifiers, ...(llmResult.modifiers ?? [])]),
        ),
        inferredCuisine: cuisine,
        relatedCousins: qType === 'dish' ? llmResult.relatedCousins ?? [] : [],
        openLateRequested:
          openLateRequested || Boolean(llmResult.openLateRequested),
        searchQueries:
          llmResult.searchQueries && llmResult.searchQueries.length > 0
            ? llmResult.searchQueries.slice(0, 2)
            : defaultQueries,
      };

      await cache.setDishExpansion(cacheKey, expansion);
      return { expansion, usedBedrock, fromCache: false };
    }

    llmFailed = true;
  }

  // 5. Deterministic fallback (works offline; NEVER cached if caused by a live LLM failure)
  const isVibe = !options.forceLiteral && looksLikeVibeQuery(normRaw);
  const fallbackVariants = Array.from(
    new Set([baseQuery, normalizeText(baseQuery)]),
  ).filter(Boolean);

  const fallback: DishExpansion = {
    rawQuery: cleanedRaw,
    queryType: isVibe ? 'vibe' : 'dish',
    canonicalName: isVibe ? cleanedRaw : baseQuery,
    suggestedDishes: [],
    variants: fallbackVariants,
    modifiers,
    inferredCuisine: 'Restaurant',
    relatedCousins: [],
    openLateRequested,
    searchQueries: [`${cleanedRaw} restaurant`],
  };

  if (!llmFailed) {
    await cache.setDishExpansion(cacheKey, fallback);
  }
  return { expansion: fallback, usedBedrock: false, fromCache: false };
}

/**
 * Expands 1–3 user-selected dishes from the two-step vibe picker in parallel
 * into a unified multi-dish DishExpansion (up to 3 focused Google Places queries).
 */
export async function expandMultipleDishes(
  rawQuery: string,
  dishes: string[],
  cache: DishCacheStore,
  options: ExpandDishOptions = {},
): Promise<ExpandDishResult> {
  const cleanedDishes = Array.from(
    new Set(dishes.map((d) => d.trim()).filter(Boolean)),
  ).slice(0, 3);

  if (cleanedDishes.length === 0) {
    return expandDishQuery(rawQuery, cache, { ...options, forceLiteral: true });
  }

  if (cleanedDishes.length === 1) {
    const single = await expandDishQuery(cleanedDishes[0], cache, {
      ...options,
      forceLiteral: true,
    });
    return {
      ...single,
      expansion: {
        ...single.expansion,
        rawQuery: rawQuery.trim() || cleanedDishes[0],
        selectedDishes: cleanedDishes,
      },
    };
  }

  const expandedList = await Promise.all(
    cleanedDishes.map((dish) =>
      expandDishQuery(dish, cache, { ...options, forceLiteral: true }),
    ),
  );

  const usedBedrock = expandedList.some((r) => r.usedBedrock);
  const fromCache = expandedList.every((r) => r.fromCache);
  const canonicalNames = expandedList.map((r) => r.expansion.canonicalName);

  const variants = Array.from(
    new Set(expandedList.flatMap((r) => r.expansion.variants)),
  );
  const modifiers = Array.from(
    new Set(expandedList.flatMap((r) => r.expansion.modifiers)),
  );
  const relatedCousins = Array.from(
    new Set(expandedList.flatMap((r) => r.expansion.relatedCousins)),
  );
  const cuisines = Array.from(
    new Set(
      expandedList
        .map((r) => r.expansion.inferredCuisine)
        .filter((c) => c && c !== 'Restaurant'),
    ),
  );
  // One focused Places query per selected dish (up to 3 parallel calls)
  const searchQueries = expandedList
    .map((r) => r.expansion.searchQueries[0] || `${r.expansion.canonicalName} restaurant`)
    .slice(0, 3);

  const merged: DishExpansion = {
    rawQuery: rawQuery.trim() || canonicalNames.join(', '),
    queryType: 'dish',
    canonicalName: canonicalNames.join(' · '),
    selectedDishes: canonicalNames,
    suggestedDishes: [],
    variants,
    modifiers,
    inferredCuisine: cuisines.slice(0, 2).join(' & ') || 'Bay Area',
    relatedCousins,
    openLateRequested: expandedList.some((r) => r.expansion.openLateRequested),
    searchQueries,
  };

  return { expansion: merged, usedBedrock, fromCache };
}
