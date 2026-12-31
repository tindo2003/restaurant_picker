import type { DishExpansion } from '../../../shared/types.js';
import { config } from '../config.js';
import type { DishCacheStore } from '../db/cache.js';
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
      modifiers.push(withMatch[1].trim());
      working = working.slice(0, withMatch.index).trim();
      continue;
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
    /^(spicy|crispy|vegetarian|vegan|gluten[\s-]free|halal|authentic)\s+/i;
  const leadingMatch = working.match(leadingModRegex);
  if (leadingMatch && leadingMatch[1]) {
    modifiers.push(leadingMatch[1].toLowerCase());
    working = working.slice(leadingMatch[0].length).trim();
  }

  return {
    baseQuery: working.replace(/\s+/g, ' ').trim() || rawQuery.trim(),
    modifiers,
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
    '',
    'Return JSON matching this exact schema (replace every placeholder with values derived strictly from the user query):',
    '{',
    '  "queryType": "dish" | "cuisine" | "vibe",',
    '  "canonicalName": "<properly capitalized canonical dish, cuisine, or short craving title>",',
    '  "suggestedDishes": ["<ONLY if queryType is vibe: 4-6 distinct, concrete dishes genuinely served at Bay Area restaurants that directly satisfy this exact craving. Otherwise []>"],',
    '  "variants": ["<For dish: 4-8 exact spellings, diacritic/ASCII forms, native script (e.g. CJK/Vietnamese if applicable), and English menu aliases of ONLY this exact dish. For vibe: 6-12 concrete menu names/aliases across suggestedDishes. For cuisine: [canonicalName]>"],',
    '  "modifiers": ["<only modifiers explicitly requested by the user, e.g. toppings, spice level, dietary needs, or open late>"],',
    '  "inferredCuisine": "<primary cuisine or culinary category>",',
    '  "relatedCousins": ["<ONLY for dish: 2-4 close cousin dishes from adjacent traditions to label as similar_dish rather than exact match. For vibe/cuisine: []>"],',
    '  "openLateRequested": false,',
    '  "searchQueries": ["<1-2 concise Google Places Text Search queries that best surface Bay Area restaurants serving this>"]',
    '}',
    '',
    'Strict quality rules:',
    '- NEVER suggest dishes unrelated to the user query.',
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
  const cacheKey = options.forceLiteral ? `literal::${cleanedRaw}` : cleanedRaw;

  if (!options.skipCache) {
    const cached = await cache.getDishExpansion(cacheKey);
    if (cached) {
      return { expansion: cached, usedBedrock: false, fromCache: true };
    }
  }

  const normRaw = normalizeText(cleanedRaw);
  const { baseQuery, modifiers, openLateRequested } =
    extractModifiersFromQuery(cleanedRaw);
  const normBase = normalizeText(baseQuery);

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
      variants: [title],
      suggestedDishes: [],
      modifiers,
      inferredCuisine: title,
      relatedCousins: [],
      openLateRequested,
      searchQueries: [`${title} restaurant`],
    };
    await cache.setDishExpansion(cacheKey, expansion);
    return { expansion, usedBedrock: false, fromCache: false };
  }

  // 2. Curated Bay Area exact dish dictionary (instant zero-cost fast path)
  for (const [key, profile] of Object.entries(CURATED_DISHES)) {
    const normVariants = profile.variants.map((v) => normalizeText(v));
    if (normBase === key || normVariants.includes(normBase)) {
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
        searchQueries: [
          `${profile.canonicalName} restaurant`,
          `${profile.inferredCuisine} restaurant`,
        ],
      };
      await cache.setDishExpansion(cacheKey, expansion);
      return { expansion, usedBedrock: false, fromCache: false };
    }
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
