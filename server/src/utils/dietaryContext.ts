import { normalizeText } from './text.js';

export interface VegetarianContextInput {
  dishName?: string | null;
  canonicalName?: string | null;
  nativeName?: string | null;
  category?: string | null;
  description?: string | null;
  dietaryTags?: string[] | string | null;
  restaurantName?: string | null;
}

export interface VegetarianContextResult {
  isVegetarian: boolean;
  isVegetarianDish: boolean;
  isVegetarianRestaurant: boolean;
  isMockMeat: boolean;
  reasons: string[];
}

export type DietaryAlignment =
  | 'veg_substitute_for_meat_query'
  | 'non_veg_for_veg_query'
  | 'veg_match_for_veg_query'
  | 'neutral';

export interface DietaryMismatchInput {
  rawQuery: string;
  canonicalQueryName?: string | null;
  queryVariants?: string[];
  modifiers?: string[];
  isVibe?: boolean;
  candidate: VegetarianContextInput;
}

export interface DietaryMismatchEvaluation {
  alignment: DietaryAlignment;
  queryWantsVegetarian: boolean;
  queryImpliesAnimalProtein: boolean;
  candidateContext: VegetarianContextResult;
}

/**
 * Safely parses `dishes.dietary_tags` stored as a JSON array string,
 * delimited string, or string array into clean tag strings.
 */
export function parseDietaryTags(
  raw: string[] | string | null | undefined,
): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t ?? '').trim()).filter(Boolean);
  }
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '[]') return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((t) => String(t ?? '').trim()).filter(Boolean);
      }
    } catch {
      // Fall through to delimiter split
    }
  }
  return trimmed
    .split(/[,;|]+/)
    .map((t) => t.replace(/^["'\[\]]+|["'\[\]]+$/g, '').trim())
    .filter(Boolean);
}

/**
 * Diacritic-aware Vietnamese `chay` (vegetarian/meatless) detector.
 * Operates on NFC-lowercased text BEFORE stripping diacritics so tonal words
 * like `cháy` (burnt/crispy rice: "cơm cháy") or `chảy` (lava/melting) are NOT matched.
 */
const VIETNAMESE_CHAY_NFC_REGEX =
  /(?:^|[^\p{L}\p{N}])chay(?:$|[^\p{L}\p{N}])/iu;

const CJK_VEG_REGEX =
  /(?:素食|全素|蛋奶素|纯素|純素|蔬食|斋菜|齋菜|素菜|素(?:蟹|肉|鸡|雞|鸭|鴨|牛|猪|豬|鱼|魚|虾|蝦|汤|湯|面|麵|粉|羹|饺|餃|包|烧|燒))|(?:^|[\s,(（·•\-/])素(?:$|[\s,)）·•\-/])/u;

const CJK_RESTAURANT_VEG_REGEX =
  /(?:素食|全素|纯素|純素|素菜|蔬食|斋菜|齋菜|素斋|素齋)/u;

const VIETNAMESE_RESTAURANT_VEG_NFC_REGEX =
  /(?:^|[^\p{L}\p{N}])bồ\s+đề(?:$|[^\p{L}\p{N}])/iu;

const UNAMBIGUOUS_VEG_QUERY_ASCII_REGEX =
  /\b(?:vegetarian|vegetarians|vegan|vegans|meatless|plant[\s-]?based|no[\s-]+meat|without[\s-]+meat)\b/i;

const EXPLICIT_VEG_QUERY_ASCII_REGEX =
  /\b(?:vegetarian|vegetarians|vegan|vegans|veggie|meatless|plant[\s-]?based|no[\s-]+meat|without[\s-]+meat)\b/i;

const MOCK_MEAT_PROTEIN_TERMS =
  'crab|beef|pork|chicken|duck|shrimp|prawn|fish|seafood|meat|ham|bacon|sausage|lamb|ribs|brisket|steak|calamari|squid|lobster|tuna|salmon|char\\s+siu|bbq\\s+pork';

const MOCK_MEAT_ASCII_REGEX = new RegExp(
  `\\b(?:(?:mock|faux|fake|vegan|vegetarian|veggie|plant[\\s-]?based|meatless|seitan|konjac|soy[\\s-]+protein|textured[\\s-]+soy)[\\s-]+(?:${MOCK_MEAT_PROTEIN_TERMS})|tofu[\\s-]+(?:crab|mock\\s+\\w+|duck|ham|bacon|sausage|turkey|wings|nuggets)|mock[\\s-]+meat)\\b`,
  'i',
);

const DISH_EXPLICIT_VEG_ASCII_REGEX =
  /\b(?:vegetarian|vegetarians|vegan|vegans|meatless|plant[\s-]?based|100%?\s+plant)\b/i;

const VEGGIE_ADJECTIVE_CHAIN =
  '(?:(?:fresh|mixed|steamed|sauteed|sautéed|stir[\\s-]?fried|seasonal|grilled|roasted|extra|more|assorted|garden|crispy|chopped|diced)\\s+)*';

// Strips accompaniment "veggie(s)" after explicit prepositions ("with veggies", "w/ veggie",
// "w/veggie", "over mixed veggies") unconditionally while preserving mock-meat compounds.
const VEGGIE_ACCOMPANIMENT_PREP_REGEX = new RegExp(
  `(?:(?:^|[\\s,(（])(?:(?:with|over|on|in|side\\s+of|extra|more|loaded\\s+with|w)\\s+|w\\/\\s*))${VEGGIE_ADJECTIVE_CHAIN}veggies?\\b(?!\\s+(?:${MOCK_MEAT_PROTEIN_TERMS})\\b)`,
  'gi',
);

// Strips coordinating conjunction "veggie(s)" ("Crab & Veggie Soup", "Crab/Veggie Soup",
// "Chicken and Veggie Soup") ONLY when text implies animal protein so meatless dishes
// like "Tofu & Veggie Pho" and "Mushroom & Veggie Soup" stay vegetarian.
const VEGGIE_ACCOMPANIMENT_CONJ_REGEX = new RegExp(
  `(?:(?:^|[\\s,(（])and\\s+|(?:^|[\\s,(（]|\\b)(?:&|\\+|\\/)\\s*)${VEGGIE_ADJECTIVE_CHAIN}veggies?\\b(?!\\s+(?:${MOCK_MEAT_PROTEIN_TERMS})\\b)`,
  'gi',
);

const VEGGIE_STANDALONE_REGEX = /\bveggie\b/i;

const VEGGIE_SUBSTITUTE_DISH_REGEX =
  /\bveggie[\s-]+(?:crab|beef|pork|chicken|duck|shrimp|prawn|fish|seafood|meat|ham|bacon|sausage|bbq|lamb|mutton|steak|ribs|pho|bun|sup|soup)\b/i;

const VEGGIE_DISH_HEAD_REGEX =
  /\bveggie[\s-]+(?:ramen|udon|soba|noodles?|pad\s+thai|curry|burger|dumplings?|gyoza|banh\s+mi|tacos?|burrito|pizza|fried\s+rice|chow\s+mein|lo\s+mein|bibimbap|spring\s+rolls?|egg\s+rolls?|potstickers?)\b/i;

const VEG_LABEL_TERM =
  '(?:vegetarian|vegan|veggie|meatless|plant[\\s-]?based)';
const CHAINED_VEG_TERMS = `${VEG_LABEL_TERM}(?:\\s*(?:\\/|\\bor\\b|\\band\\b|&)\\s*${VEG_LABEL_TERM})*`;

const OPTIONAL_VEG_PHRASES: RegExp[] = [
  new RegExp(
    `\\b${CHAINED_VEG_TERMS}\\s+(?:option|options|version|versions|choice|choices|alternative|alternatives|upon\\s+request|on\\s+request|by\\s+request|available|modifiable|adaptable)\\b`,
    'gi',
  ),
  new RegExp(
    `\\b(?:can\\s+be\\s+made|available|ask\\s+for|make\\s+it|substitute|sub|also\\s+available(?:\\s+as)?)\\s+(?:as\\s+|in\\s+)?(?:a\\s+)?${CHAINED_VEG_TERMS}\\b`,
    'gi',
  ),
  new RegExp(
    `(?:\\bor\\b|\\/)\\s*${CHAINED_VEG_TERMS}(?:\\s+(?:option|options|style))?(?=$|[,.)）\\]\\/;!]|(?:\\s+(?:for|with|only|extra|\\$|\\+)))`,
    'gi',
  ),
];

const RESTAURANT_VEG_ASCII_REGEX =
  /\b(?:vegetarian|vegetarians|vegan|vegans|veggie|plant[\s-]?based|meatless|herbivore|herbivorous|loving\s+hut|bodhi|tofoo)\b/i;

const DIETARY_TAG_VEG_REGEX =
  /\b(?:vegetarian|vegan|plant[\s-]?based|meatless|chay|veggie)\b/i;

const DIETARY_TAG_OPTIONAL_REGEX =
  /\b(?:option|options|available|request|optional|adaptable|modifiable)\b/i;

// Unambiguous English / international animal-protein words (matched on ASCII normalized text)
const ANIMAL_PROTEIN_TERMS =
  'crab|crabs|shrimp|shrimps|prawn|prawns|fish|salmon|tuna|cod|halibut|snapper|catfish|tilapia|mackerel|sardine|anchovy|eel|unagi|squid|calamari|octopus|clam|clams|oyster|oysters|mussel|mussels|scallop|scallops|lobster|crawfish|crayfish|snail|snails|abalone|seafood|shellfish|caviar|roe|uni|ikura|tobiko|beef|pork|chicken|duck|lamb|mutton|goat|veal|venison|turkey|quail|goose|meat|steak|brisket|oxtail|ribs|rib|tripe|tendon|bacon|ham|sausage|chorizo|carnitas|carne|asada|al\\s+pastor|birria|barbacoa|chicharron|suadero|lengua|cabeza|pollo|cerdo|camaron|pescado|mariscos|char\\s+siu|charsiu|chasu|chashu|tonkotsu|gyudon|katsudon|oyakodon|bulgogi|galbi|kalbi|samgyeopsal|wings|drumstick|meatball|meatballs|pepperoni|prosciutto|salami|pastrami|corned\\s+beef|pork\\s+belly|short\\s+rib|flank|sirloin|ribeye|filet|liver|gizzard|tongue|hock|knuckle|shank|marrow|blood(?!\\s+orange)|cua|heo|thit|luon|muc|suon|xa\\s+xiu|mam\\s+tom|bun\\s+mam|bun\\s+rieu|cha\\s+ca|cha\\s+cua|cha\\s+lua|luosifen';

const ANIMAL_PROTEIN_ASCII_REGEX = new RegExp(
  `\\b(?:${ANIMAL_PROTEIN_TERMS})\\b`,
  'i',
);

// Strips leading "veggie(s) & / + / / / and / with / w/ <animal-protein>" (e.g. "Veggie & Crab Soup", "Veggie/Crab Soup", "Veggie and Shrimp Stir Fry")
const VEGGIE_BEFORE_PROTEIN_REGEX = new RegExp(
  `\\b${VEGGIE_ADJECTIVE_CHAIN}veggies?\\s*(?:&|\\+|\\/|\\b(?:and|with|w\\/?)\\b)\\s*(?=(?:(?:fresh|grilled|roasted|shredded|sliced|braised|crispy|spicy|marinated|steamed|fried|real)\\s+)*(?:${ANIMAL_PROTEIN_TERMS}|bò|gà|tôm|cá|vịt|ốc|lươn|mực|sườn|thịt)(?:$|[^\\p{L}\\p{N}]))`,
  'giu',
);

// Diacritic-preserved Vietnamese animal-protein words (prevents ASCII collisions like "ca phe", "ca rot", "ca ri", "bo ba")
const VIETNAMESE_ANIMAL_PROTEIN_NFC_REGEX =
  /(?:^|[^\p{L}\p{N}])(?:bò|gà|tôm|cá|vịt|ốc|lươn|mực|sườn|thịt|chả\s+cá|chả\s+cua|chả\s+lụa|xá\s+xíu|mắm\s+tôm|bún\s+mắm|bún\s+riêu|tái\s+nạm|phở\s+tái)(?:$|[^\p{L}\p{N}])/iu;

// Contextual ASCII Vietnamese / Thai animal-protein dish compounds (for unaccented user queries like "bun bo hue", "pho bo", "pho ga", "cha ca", "tom yum goong")
const CONTEXTUAL_ANIMAL_PROTEIN_ASCII_REGEX =
  /\b(?:(?:bun|pho|mi|hu\s+tieu|banh\s+mi|com|lau|chao|goi|nem)\s+bo|bo\s+(?:hue|kho|luc\s+lac|ne|la\s+lot|tai|vien|nuong|xao|bit\s+tet|bop\s+thau|nhung\s+dam)|(?:pho|com|chao|bun|mi|hu\s+tieu|goi|banh\s+mi|lau|canh|xoi|ca\s+ri|curry)\s+ga|ga\s+(?:nuong|quay|chien|luoc|xe\s+phay|hai\s+nam|ro\s+ti|kho|xao|ta|ac|ham)|(?:bun|mi|hu\s+tieu|banh|goi|chao|sup|com|lau|cha|mam|canh|cuon)\s+tom|tom\s+(?:hum|cang|nuong|chien|rim|xao|kho|thit|cua|su)|(?:cha|bun|canh|canh\s+chua|banh\s+canh|chao|lau|kho|com|banh\s+mi)\s+ca|ca\s+(?:kho|chien|nuong|hap|hoi|loc|basa|thu|trich|nuc|ro|keo|bong|dieu\s+hong|vien|trung)|(?:mi|bun|chao|com|banh|lau|goi)\s+vit|vit\s+(?:quay|tiem|nuong|kho|nau\s+chao|lon)|(?:bun|banh|chao|lau|nem)\s+oc|oc\s+(?:len|huong|mong\s+tay|buou|nhoi|xao|luoc|nuong|heo)|(?:tom\s+yum|pad\s+thai|khao\s+soi)\s+(?:goong|kung|gai|kai|moo|neua)|pho\s+(?:tai|nam|gau|gan|sach|dac\s+biet))\b/i;

const CJK_ANIMAL_PROTEIN_REGEX =
  /(?:蟹|虾|蝦|鱼|魚|牛|猪|豬|鸡|雞|鸭|鴨|羊|肉|螺蛳|螺螄|海鲜|海鮮|鳗|鰻|贝|貝|蚝|蠔|叉烧|叉燒)/u;

function hasVietnameseChay(text: string): boolean {
  if (!text) return false;
  return VIETNAMESE_CHAY_NFC_REGEX.test(text.normalize('NFC').toLowerCase());
}

function stripVeggieAccompaniment(text: string): string {
  if (!text) return '';
  const nfc = text.normalize('NFC');
  VEGGIE_ACCOMPANIMENT_PREP_REGEX.lastIndex = 0;
  VEGGIE_BEFORE_PROTEIN_REGEX.lastIndex = 0;
  let cleaned = nfc
    .replace(VEGGIE_ACCOMPANIMENT_PREP_REGEX, ' ')
    .replace(VEGGIE_BEFORE_PROTEIN_REGEX, ' ');
  if (textImpliesAnimalProtein(nfc)) {
    VEGGIE_ACCOMPANIMENT_CONJ_REGEX.lastIndex = 0;
    cleaned = cleaned.replace(VEGGIE_ACCOMPANIMENT_CONJ_REGEX, ' ');
  }
  return cleaned;
}

function textImpliesAnimalProtein(text: string): boolean {
  if (!text || !text.trim()) return false;
  const nfc = text.normalize('NFC').toLowerCase();
  if (VIETNAMESE_ANIMAL_PROTEIN_NFC_REGEX.test(nfc)) return true;
  if (CJK_ANIMAL_PROTEIN_REGEX.test(nfc)) return true;
  const norm = normalizeText(text);
  if (!norm) return false;
  if (ANIMAL_PROTEIN_ASCII_REGEX.test(norm)) return true;
  if (CONTEXTUAL_ANIMAL_PROTEIN_ASCII_REGEX.test(norm)) return true;
  return false;
}

/**
 * Returns true if the user's raw query or extracted modifiers explicitly request
 * vegetarian, vegan, `chay`, meatless, plant-based, or mock-meat preparation.
 * Intentionally does NOT treat dishes where tofu is a standard ingredient
 * (e.g. "mapo tofu", "stinky tofu") or meat-with-veggies accompaniments
 * (e.g. "beef with veggies", "beef w/ veggie", "crab & veggie soup") as vegetarian queries.
 */
export function queryRequestsVegetarianOrVegan(
  rawQuery: string,
  modifiers?: string[],
): boolean {
  const trimmedRaw = (rawQuery ?? '').trim();
  if (trimmedRaw) {
    if (hasVietnameseChay(trimmedRaw)) return true;
    const rawNfc = trimmedRaw.normalize('NFC');
    if (CJK_VEG_REGEX.test(rawNfc)) return true;
    const strippedRaw = stripVeggieAccompaniment(rawNfc);
    const normRaw = normalizeText(strippedRaw);
    if (normRaw) {
      if (EXPLICIT_VEG_QUERY_ASCII_REGEX.test(normRaw)) return true;
      if (MOCK_MEAT_ASCII_REGEX.test(normRaw)) return true;
    }
  }

  for (const mod of modifiers ?? []) {
    if (!mod || !mod.trim()) continue;
    if (hasVietnameseChay(mod)) return true;
    const modNfc = mod.normalize('NFC');
    if (CJK_VEG_REGEX.test(modNfc)) return true;
    const strippedMod = stripVeggieAccompaniment(modNfc);
    const normMod = normalizeText(strippedMod);
    if (!normMod) continue;
    if (UNAMBIGUOUS_VEG_QUERY_ASCII_REGEX.test(normMod)) return true;
    if (MOCK_MEAT_ASCII_REGEX.test(normMod)) return true;
    if (!trimmedRaw && VEGGIE_STANDALONE_REGEX.test(normMod)) return true;
  }
  return false;
}

/**
 * Returns true if a dish query implies an animal protein (seafood, beef, pork,
 * chicken, duck, snail, etc.) while avoiding false positives on inherently
 * meatless or protein-unspecified queries ("ca phe", "ca rot", "banh mi",
 * "banh beo", "pad thai", "tom yum", "cheese pizza", "mango sticky rice").
 */
export function queryImpliesAnimalProtein(
  rawQuery: string,
  canonicalName?: string | null,
  variants?: string[],
): boolean {
  if (textImpliesAnimalProtein(rawQuery)) return true;
  if (canonicalName && textImpliesAnimalProtein(canonicalName)) return true;

  const cleanVariants = (variants ?? []).map((v) => v.trim()).filter(Boolean);
  if (cleanVariants.length > 0) {
    const hits = cleanVariants.filter((v) => textImpliesAnimalProtein(v)).length;
    // Require >= 50% of variants to imply animal protein so a dish like
    // "xiao long bao" (whose variant list happens to contain one "juicy pork buns"
    // alias) is not misclassified, while legacy callers passing only crab-soup
    // variants without rawQuery are accurately detected.
    if (hits > 0 && hits * 2 >= cleanVariants.length) {
      return true;
    }
  }

  return false;
}

function stripOptionalVegPhrases(text: string): string {
  let cleaned = text;
  for (const rx of OPTIONAL_VEG_PHRASES) {
    rx.lastIndex = 0;
    cleaned = cleaned.replace(rx, ' ');
  }
  return cleaned;
}

/**
 * Detects whether a candidate menu dish or its restaurant represents vegetarian,
 * vegan, `chay`, or mock-meat context. Avoids false positives on non-vegetarian
 * dishes mentioning "served with mixed veggies", "crab & veggie soup", or
 * "vegetarian/vegan option available".
 */
export function detectVegetarianContext(
  input: VegetarianContextInput,
): VegetarianContextResult {
  const reasons: string[] = [];
  let isVegetarianDish = false;
  let isVegetarianRestaurant = false;
  let isMockMeat = false;

  // 1. Check dish title / canonical / native / category
  const titleFields = [
    input.dishName,
    input.canonicalName,
    input.nativeName,
    input.category,
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const field of titleFields) {
    const cleanedField = stripVeggieAccompaniment(
      stripOptionalVegPhrases(field),
    );
    const nfc = cleanedField.normalize('NFC');
    const norm = normalizeText(cleanedField);

    if (hasVietnameseChay(nfc)) {
      isVegetarianDish = true;
      reasons.push('dish_chay');
    }
    if (CJK_VEG_REGEX.test(nfc)) {
      isVegetarianDish = true;
      reasons.push('dish_cjk_veg');
    }
    if (norm && MOCK_MEAT_ASCII_REGEX.test(norm)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('dish_mock_meat');
    }
    if (norm && VEGGIE_SUBSTITUTE_DISH_REGEX.test(norm)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('dish_veggie_substitute');
    }
    if (norm && DISH_EXPLICIT_VEG_ASCII_REGEX.test(norm)) {
      isVegetarianDish = true;
      reasons.push('dish_explicit_veg');
    }
    if (norm && VEGGIE_STANDALONE_REGEX.test(norm)) {
      isVegetarianDish = true;
      reasons.push('dish_veggie');
    }
  }

  // 2. Check structured dietary_tags (ignoring optional/customizable tags)
  const tags = parseDietaryTags(input.dietaryTags);
  for (const tag of tags) {
    const nfcTag = tag.normalize('NFC');
    const normTag = normalizeText(tag);
    if (!normTag) continue;
    if (DIETARY_TAG_OPTIONAL_REGEX.test(normTag)) continue;
    if (
      hasVietnameseChay(nfcTag) ||
      CJK_VEG_REGEX.test(nfcTag) ||
      DIETARY_TAG_VEG_REGEX.test(normTag)
    ) {
      isVegetarianDish = true;
      reasons.push(`dietary_tag:${normTag}`);
    }
  }

  // 3. Check description (stripping conditional "vegetarian/vegan option available" & veggie accompaniment phrases)
  if (input.description && input.description.trim()) {
    const cleanedDesc = stripVeggieAccompaniment(
      stripOptionalVegPhrases(input.description),
    );
    const nfcDesc = cleanedDesc.normalize('NFC');
    const normDesc = normalizeText(cleanedDesc);

    if (hasVietnameseChay(nfcDesc)) {
      isVegetarianDish = true;
      reasons.push('desc_chay');
    }
    if (CJK_VEG_REGEX.test(nfcDesc)) {
      isVegetarianDish = true;
      reasons.push('desc_cjk_veg');
    }
    if (normDesc && MOCK_MEAT_ASCII_REGEX.test(normDesc)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('desc_mock_meat');
    }
    if (normDesc && VEGGIE_SUBSTITUTE_DISH_REGEX.test(normDesc)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('desc_veggie_substitute');
    }
    if (normDesc && VEGGIE_DISH_HEAD_REGEX.test(normDesc)) {
      isVegetarianDish = true;
      reasons.push('desc_veggie_dish');
    }
    if (normDesc && DISH_EXPLICIT_VEG_ASCII_REGEX.test(normDesc)) {
      isVegetarianDish = true;
      reasons.push('desc_explicit_veg');
    }
  }

  // 4. Check restaurantName for vegetarian / vegan / chay venues
  if (input.restaurantName && input.restaurantName.trim()) {
    const nfcRest = input.restaurantName.normalize('NFC');
    const normRest = normalizeText(input.restaurantName);

    if (
      hasVietnameseChay(nfcRest) ||
      VIETNAMESE_RESTAURANT_VEG_NFC_REGEX.test(nfcRest) ||
      CJK_RESTAURANT_VEG_REGEX.test(nfcRest) ||
      (normRest && RESTAURANT_VEG_ASCII_REGEX.test(normRest))
    ) {
      isVegetarianRestaurant = true;
      reasons.push('vegetarian_restaurant');
    }
  }

  return {
    isVegetarian: isVegetarianDish || isVegetarianRestaurant || isMockMeat,
    isVegetarianDish,
    isVegetarianRestaurant,
    isMockMeat,
    reasons: Array.from(new Set(reasons)),
  };
}

function candidateHasExplicitAnimalProtein(
  candidate: VegetarianContextInput,
): boolean {
  const fields = [
    candidate.dishName,
    candidate.canonicalName,
    candidate.nativeName,
    candidate.description,
  ].filter((v): v is string => Boolean(v && v.trim()));
  return fields.some((f) => textImpliesAnimalProtein(f));
}

/**
 * Single source of truth evaluating dietary alignment between a user query and a
 * candidate menu item / restaurant across Stage B post-processing, strict-AND
 * fallback rescue, ranking, and live grounding (`dishMatcher.ts`).
 */
export function evaluateDietaryMismatch(
  input: DietaryMismatchInput,
): DietaryMismatchEvaluation {
  const queryWantsVegetarian = queryRequestsVegetarianOrVegan(
    input.rawQuery,
    input.modifiers,
  );
  const queryAnimalProtein = input.isVibe
    ? false
    : queryImpliesAnimalProtein(
        input.rawQuery,
        input.canonicalQueryName,
        input.queryVariants,
      );
  const candidateContext = detectVegetarianContext(input.candidate);

  let alignment: DietaryAlignment = 'neutral';

  if (queryWantsVegetarian) {
    if (candidateContext.isVegetarian) {
      alignment = 'veg_match_for_veg_query';
    } else if (
      queryAnimalProtein ||
      candidateHasExplicitAnimalProtein(input.candidate)
    ) {
      alignment = 'non_veg_for_veg_query';
    }
  } else if (queryAnimalProtein && candidateContext.isVegetarian) {
    alignment = 'veg_substitute_for_meat_query';
  }

  return {
    alignment,
    queryWantsVegetarian,
    queryImpliesAnimalProtein: queryAnimalProtein,
    candidateContext,
  };
}
