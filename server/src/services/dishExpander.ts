import type { DishExpansion } from '../../../shared/types.js';
import type { DishCacheStore } from '../db/cache.js';
import { normalizeText } from '../utils/text.js';
import { invokeBedrockJson, isBedrockConfigured } from './bedrock.js';
import { invokeGeminiTextJson, isGeminiConfigured } from './gemini.js';

const BROAD_CUISINES = new Set([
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
    relatedCousins: ['poached ginger scallion chicken', 'cantonese white cut chicken'],
  },
};

interface CuratedVibeProfile {
  test: (norm: string) => boolean;
  canonicalName: string;
  suggestedDishes: string[];
  variants: string[];
  inferredCuisine: string;
  modifiers: string[];
  searchQueries: string[];
}

const CURATED_VIBES: CuratedVibeProfile[] = [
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
    /\b(something|vibe|craving|mood|feeling like|warm|comforting|hearty|light|refreshing|brothy|creamy|tangy|sour|savory|crispy|crunchy|rich)\b/.test(
      norm,
    ) ||
    (/\b(noodle|soup|broth|rice|dumpling|seafood|taco)\b/.test(norm) &&
      /\b(and|with|spicy|sweet|sour|crispy|creamy|hot|cold|rich|light)\b/.test(norm))
  );
}

function extractModifiersFromQuery(rawQuery: string): {
  baseQuery: string;
  modifiers: string[];
  openLateRequested: boolean;
} {
  let working = rawQuery.trim();
  const modifiers: string[] = [];
  let openLateRequested = false;

  const lateRegex = /\b(open late|late night|after midnight)\b/gi;
  if (lateRegex.test(working)) {
    openLateRequested = true;
    modifiers.push('open late');
    working = working.replace(lateRegex, ' ').trim();
  }

  const withRegex = /\bwith\s+([a-zA-ZÀ-ỹ0-9\s,&-]+)$/i;
  const withMatch = working.match(withRegex);
  if (withMatch && withMatch[1]) {
    modifiers.push(withMatch[1].trim());
    working = working.slice(0, withMatch.index).trim();
  }

  const leadingModRegex = /^(spicy|crispy|vegetarian|vegan|gluten[\s-]free|halal|authentic)\s+/i;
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

export interface ExpandDishResult {
  expansion: DishExpansion;
  usedBedrock: boolean;
}

/**
 * Expands a user's dish, cuisine, or descriptive vibe query (e.g., "something noodle soup and spicy")
 * into concrete dish names, multilingual/diacritic variants, modifiers, inferred cuisine, and close cousins.
 * Uses SQLite cache -> Curated Bay Area dictionary -> AWS Bedrock Nova 2 Lite -> Gemini fallback.
 */
export async function expandDishQuery(
  rawQuery: string,
  cache: DishCacheStore,
  options: { skipLlm?: boolean } = {},
): Promise<ExpandDishResult> {
  const cleanedRaw = rawQuery.trim();
  const cached = await cache.getDishExpansion(cleanedRaw);
  if (cached) {
    return { expansion: cached, usedBedrock: false };
  }

  const normRaw = normalizeText(cleanedRaw);
  const { baseQuery, modifiers, openLateRequested } =
    extractModifiersFromQuery(cleanedRaw);
  const normBase = normalizeText(baseQuery);

  // 1. Broad cuisine check
  if (BROAD_CUISINES.has(normBase)) {
    const title = baseQuery
      .split(' ')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ''))
      .join(' ');
    const expansion: DishExpansion = {
      rawQuery: cleanedRaw,
      queryType: 'cuisine',
      canonicalName: title,
      variants: [title],
      modifiers,
      inferredCuisine: title,
      relatedCousins: [],
      openLateRequested,
      searchQueries: [`${title} restaurant`],
    };
    await cache.setDishExpansion(cleanedRaw, expansion);
    return { expansion, usedBedrock: false };
  }

  // 2. Curated Bay Area exact dish dictionary check
  for (const [key, profile] of Object.entries(CURATED_DISHES)) {
    const normVariants = profile.variants.map((v) => normalizeText(v));
    if (normBase === key || normVariants.includes(normBase)) {
      const expansion: DishExpansion = {
        rawQuery: cleanedRaw,
        queryType: 'dish',
        canonicalName: profile.canonicalName,
        variants: profile.variants,
        modifiers,
        inferredCuisine: profile.inferredCuisine,
        relatedCousins: profile.relatedCousins,
        openLateRequested,
        searchQueries: [
          `${profile.canonicalName} restaurant`,
          `${profile.inferredCuisine} restaurant`,
        ],
      };
      await cache.setDishExpansion(cleanedRaw, expansion);
      return { expansion, usedBedrock: false };
    }
  }

  // 3. Curated descriptive dish-vibe check (works instantly in demo/offline mode and saves LLM calls)
  for (const vibe of CURATED_VIBES) {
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
      await cache.setDishExpansion(cleanedRaw, expansion);
      return { expansion, usedBedrock: false };
    }
  }

  // 4. LLM expansion (AWS Bedrock Amazon Nova 2 Lite preferred, Gemini fallback)
  // Handles arbitrary exact dishes AND free-form dish vibes ("something brothy, sour, with seafood")
  if (!options.skipLlm && (isBedrockConfigured() || isGeminiConfigured())) {
    const systemPrompt =
      'You are a Bay Area culinary menu expert specializing in multilingual dish names, diacritics, restaurant menu aliases, and matching descriptive dish vibes to concrete menu dishes. Return strictly valid JSON.';
    const userPrompt = [
      `Analyze this Bay Area restaurant search query: "${cleanedRaw}"`,
      'Classify queryType as:',
      '- "dish": user named a specific dish (e.g., "súp cua", "súp cua with quail egg", "khao soi")',
      '- "cuisine": user named a broad cuisine (e.g., "Vietnamese", "Thai")',
      '- "vibe": user described a flavor/texture/mood craving rather than one dish name (e.g., "something noodle soup and spicy", "warm comforting broth", "crispy savory street food")',
      '',
      'Return JSON with this exact schema:',
      '{',
      '  "queryType": "dish" | "cuisine" | "vibe",',
      '  "canonicalName": "Properly capitalized dish, cuisine, or vibe summary (e.g. Spicy Noodle Soup)",',
      '  "suggestedDishes": ["If queryType is vibe: 4-6 concrete Bay Area dishes matching that vibe (e.g. Bún Bò Huế, Khao Soi, Laksa, Spicy Miso Ramen). Otherwise empty array []"],',
      '  "variants": ["For dish: diacritic + ASCII + English menu aliases (4-8 items). For vibe: concrete menu item names/aliases across suggestedDishes (6-12 items)"],',
      '  "modifiers": ["any user modifiers/flavors like quail egg, spicy, noodle soup, vegetarian, open late"],',
      '  "inferredCuisine": "Primary cuisine or category (e.g. Vietnamese, Thai, Asian Noodle Soup)",',
      '  "relatedCousins": ["For dish: 2-4 close cousin dishes from other cuisines to label as similar_dish. For vibe/cuisine: []"],',
      '  "openLateRequested": boolean,',
      '  "searchQueries": ["1-2 concise Google Places text search queries to discover strong Bay Area candidates"]',
      '}',
    ].join('\n');

    let llmResult: Partial<DishExpansion> | null = null;
    let usedBedrock = false;

    if (isBedrockConfigured()) {
      llmResult = await invokeBedrockJson(systemPrompt, userPrompt);
      if (llmResult) usedBedrock = true;
    }
    if (!llmResult && isGeminiConfigured()) {
      llmResult = await invokeGeminiTextJson(systemPrompt, userPrompt);
    }

    if (llmResult && llmResult.canonicalName) {
      const qType =
        llmResult.queryType === 'cuisine' || llmResult.queryType === 'vibe'
          ? llmResult.queryType
          : 'dish';

      const uniqueVariants = Array.from(
        new Set([
          ...(llmResult.variants ?? []),
          ...(llmResult.suggestedDishes ?? []),
          ...(qType === 'dish' ? [llmResult.canonicalName, baseQuery, normalizeText(baseQuery)] : []),
        ]),
      ).filter((v) => v.trim().length > 0);

      const cuisine = llmResult.inferredCuisine || 'Restaurant';
      const defaultQueries =
        qType === 'cuisine'
          ? [`${cuisine} restaurant`]
          : qType === 'vibe'
            ? [
                `${llmResult.canonicalName} restaurant`,
                `${(llmResult.suggestedDishes ?? []).slice(0, 3).join(' ')} restaurant`.trim(),
              ]
            : [`${llmResult.canonicalName} restaurant`, `${cuisine} restaurant`];

      const expansion: DishExpansion = {
        rawQuery: cleanedRaw,
        queryType: qType,
        canonicalName: llmResult.canonicalName,
        suggestedDishes: llmResult.suggestedDishes ?? [],
        variants: uniqueVariants,
        modifiers: Array.from(new Set([...modifiers, ...(llmResult.modifiers ?? [])])),
        inferredCuisine: cuisine,
        relatedCousins: llmResult.relatedCousins ?? [],
        openLateRequested: openLateRequested || Boolean(llmResult.openLateRequested),
        searchQueries:
          llmResult.searchQueries && llmResult.searchQueries.length > 0
            ? llmResult.searchQueries.slice(0, 2)
            : defaultQueries,
      };

      await cache.setDishExpansion(cleanedRaw, expansion);
      return { expansion, usedBedrock };
    }
  }

  // 5. Deterministic fallback (works offline / without LLM keys)
  const isVibe = looksLikeVibeQuery(normRaw);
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

  await cache.setDishExpansion(cleanedRaw, fallback);
  return { expansion: fallback, usedBedrock: false };
}
