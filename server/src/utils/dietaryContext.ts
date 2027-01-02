import { normalizeText } from './text.js';

export interface VegetarianContextInput {
  dishName?: string | null;
  canonicalName?: string | null;
  nativeName?: string | null;
  category?: string | null;
  description?: string | null;
  dietaryTags?: string[] | string | null;
  restaurantName?: string | null;
  restaurantMostlyVegetarian?: boolean;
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

const NON_VEG_TONAL_CHAY_HOMOGRAPH_REGEX =
  /(?:^|[^\p{L}\p{N}])ch[áàảãạ]y(?:$|[^\p{L}\p{N}])/iu;

const VIETNAMESE_DIACRITIC_REGEX =
  /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/iu;

const TONAL_CHAY_WORD_REGEX = /^ch[áàảãạ]y$/iu;
const ASCII_CHAY_WORD_REGEX = /^chay$/i;
const WORD_OR_SEP_TOKEN_REGEX = /[\p{L}\p{N}]+|[^\p{L}\p{N}]+/gu;
const WORD_JOIN_SEP_REGEX = /^(?:[\p{Zs}\t]+|-)$/u;
const LETTER_WORD_REGEX = /^\p{L}+$/u;

const TONAL_NEXT_CONNECTOR_STOP_WORDS = new Set([
  'with',
  'and',
  'or',
  'in',
  'on',
  'of',
  'for',
  'to',
  'from',
  'at',
  'by',
  'the',
  'a',
  'an',
  'as',
  'is',
  'are',
  'served',
  'topped',
  'va',
]);

interface TonalChayContext {
  hasTonal: boolean;
  hasBareTonal: boolean;
  prevWords: Set<string>;
  leadingNextWords: Set<string>;
  anyNextWords: Set<string>;
}

const CJK_VEG_REGEX =
  /(?:素食|全素|蛋奶素|纯素|純素|蔬食|斋菜|齋菜|素菜|素(?:蟹|肉|鸡|雞|鸭|鴨|牛|猪|豬|鱼|魚|虾|蝦|汤|湯|面|麵|粉|羹|饺|餃|包|烧|燒))|(?:^|[\s,(（·•\-/])素(?:$|[\s,)）·•\-/])/u;

const CJK_RESTAURANT_VEG_REGEX =
  /(?:素食|全素|纯素|純素|素菜|蔬食|斋菜|齋菜|素斋|素齋)/u;

const VIETNAMESE_RESTAURANT_VEG_NFC_REGEX =
  /(?:^|[^\p{L}\p{N}])bồ\s+đề(?:$|[^\p{L}\p{N}])/iu;

const UNAMBIGUOUS_VEG_QUERY_ASCII_REGEX =
  /\b(?:vegetarian|vegetarians|vegan|vegans|meatless|meat[\s-]+free|plant[\s-]?based|no[\s-]+meat|without[\s-]+meat)\b/i;

const MOCK_MEAT_PROTEIN_TERMS =
  'crab|beef|pork(?:\\s+|-)belly|pork|chicken|duck|shrimp|prawn|fish|seafood|meat|ham|bacon|sausage|lamb|mutton|ribs|brisket|steak|calamari|squid|lobster|tuna|salmon|char(?:\\s+|-)siu|(?:bbq|barbecue)(?:\\s+|-)(?:pork|beef|chicken|duck|ribs|meat)|short(?:\\s+|-)ribs?|corned(?:\\s+|-)beef';

const MOCK_MEAT_ASCII_REGEX = new RegExp(
  `\\b(?:(?:mock|faux|fake|vegan|vegetarian|veggie|plant[\\s-]?based|meatless|seitan|konjac|soy(?:\\s+|-)protein|textured(?:\\s+|-)soy)(?:\\s+|-)(?:${MOCK_MEAT_PROTEIN_TERMS})|tofu(?:\\s+|-)(?:crab|mock(?:\\s+|-)\\w+|duck|ham|bacon|sausage|turkey|wings|nuggets)|mock(?:\\s+|-)meat)\\b`,
  'i',
);

const DISH_EXPLICIT_VEG_ASCII_REGEX =
  /\b(?:vegetarian|vegetarians|vegan|vegans|meatless|meat[\s-]+free|plant[\s-]?based|100%?\s+plant)\b/i;

const NON_VEG_NEGATION_TERM =
  '(?:vegetarian|vegetarians|vegan|vegans|veggie|veg|chay|meatless|meat[\\s-]+free|plant[\\s-]?based)';

const NON_VEG_NEGATION_REGEX = new RegExp(
  `\\b(?:(?:non|not)(?:[\\s-]+(?:a|an))?|kh[oô]ng(?:[\\s-]+ph[aả]i)?)[\\s-]+${NON_VEG_NEGATION_TERM}(?:\\s*(?:or|\\/|&)\\s*${NON_VEG_NEGATION_TERM})*(?=$|[^\\p{L}\\p{N}])`,
  'giu',
);

const VEGGIE_ADJECTIVE_CHAIN =
  '(?:(?:fresh|mixed|steamed|sauteed|sautéed|stir[\\s-]?fried|seasonal|grilled|roasted|extra|more|assorted|garden|crispy|crunchy|pickled|chopped|diced|shredded|sliced)\\s+)*';

const VEGGIE_PREP_DET_CHAIN =
  '(?:(?:a|an|the|our|your|house|side|some|one|two|\\d+)\\s+)*';

// Strips negated "veggie(s)" ("without veggie", "no veggie", "w/o veggie", "no veggie broth")
// unconditionally without broth/stock or mock-meat protection.
const VEGGIE_NEGATED_PREP_REGEX = new RegExp(
  `(?:^|[\\s,(（])(?:without|no|w\\/o)\\s+${VEGGIE_PREP_DET_CHAIN}${VEGGIE_ADJECTIVE_CHAIN}veggies?\\b`,
  'gi',
);

// Strips accompaniment "veggie(s)" after explicit prepositions ("with veggies", "w/ veggie",
// "w/veggie", "over mixed veggies", "served with a veggie platter", "includes a veggie roll")
// unconditionally while preserving mock-meat compounds and veggie broth/stock.
const VEGGIE_ACCOMPANIMENT_PREP_REGEX = new RegExp(
  `(?:(?:^|[\\s,(（])(?:(?:with|over|on|in|side\\s+of|extra|more|loaded\\s+with|includes|including|accompanied\\s+by|w)\\s+|w\\/\\s*))${VEGGIE_PREP_DET_CHAIN}${VEGGIE_ADJECTIVE_CHAIN}veggies?\\b(?![\\s-]+(?:${MOCK_MEAT_PROTEIN_TERMS}|broth|stock)\\b)`,
  'gi',
);

// Strips coordinating conjunction "veggie(s)" ("Crab & Veggie Soup", "Crab/Veggie Soup",
// "Chicken and Veggie Soup") ONLY when text implies animal protein so meatless dishes
// like "Tofu & Veggie Pho" and "Mushroom & Veggie Soup" stay vegetarian.
const VEGGIE_ACCOMPANIMENT_CONJ_REGEX = new RegExp(
  `(?:(?:^|[\\s,(（])and\\s+|(?:^|[\\s,(（]|\\b)(?:&|\\+|\\/)\\s*)${VEGGIE_ADJECTIVE_CHAIN}veggies?\\b(?![\\s-]+(?:${MOCK_MEAT_PROTEIN_TERMS})\\b)`,
  'gi',
);

const VEGGIE_STANDALONE_REGEX = /\bveggie\b(?!\s+(?:garnish|toppings?)\b)/i;

const VEGGIE_SUBSTITUTE_DISH_REGEX =
  /\bveggie(?:\s+|-)(?:(?:bbq|barbecue)(?:\s+|-))?(?:crab|beef|pork(?:\s+|-)belly|pork|chicken|duck|shrimp|prawn|fish|seafood|meat|ham|bacon|sausage|lamb|mutton|steak|ribs|char(?:\s+|-)siu|short(?:\s+|-)ribs?|corned(?:\s+|-)beef)\b/i;

const VEG_LABEL_TERM =
  '(?:vegetarian|vegan|veggie|meatless|meat[\\s-]+free|plant[\\s-]?based)';
const CHAINED_VEG_TERMS = `${VEG_LABEL_TERM}(?:\\s*(?:\\/|\\bor\\b|\\band\\b|&)\\s*${VEG_LABEL_TERM})*`;

const OPTIONAL_VEG_PHRASES: RegExp[] = [
  new RegExp(
    `\\b${CHAINED_VEG_TERMS}\\s+(?:option|options|version|versions|choice|choices|alternative|alternatives|(?:(?:style|broth|stock|base)\\s+)?(?:upon\\s+request|on\\s+request|by\\s+request|available|modifiable|adaptable))\\b`,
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
  new RegExp(
    `\\bchoice\\s+of\\s+${CHAINED_VEG_TERMS}(?=\\s*(?:,|\\/|\\bor\\b))`,
    'gi',
  ),
];

// Strips mid/trailing co-equal choice-list vegetarian labels (e.g. "Choice of chicken,
// vegetarian, or beef", "Choice of tofu, vegetarian, or chicken",
// "Optional: Chicken, Beef, or Vegetarian Stir Fry") ONLY when the preceding or trailing
// choice clause contains an animal protein so non-protein choices like
// "Choice of rice noodles or egg noodles, vegan broth" stay vegetarian.
const OPTIONAL_CHOICE_VEG_LIST_REGEX = new RegExp(
  `\\b(?:choice\\s+of|optional:)\\s+([^.;()\\[\\]\\n]{1,60})(?:,|\\/|\\bor\\b)\\s*${CHAINED_VEG_TERMS}\\b`,
  'gi',
);

const RESTAURANT_VEG_ASCII_REGEX =
  /\b(?:vegetarian|vegetarians|vegan|vegans|veggie|plant[\s-]?based|meatless|herbivore|herbivorous|loving\s+hut|bodhi|tofoo|au\s+lac|di\s*lac|merit\s+veg(?:etarian)?|golden\s+bamboo|thien\s+tam|tu\s+tam|an\s+lac)\b/i;

// Vietnamese Buddhist/vegetarian tofu shops & delis (e.g. "Dong Phuong Tofu", "Thanh Son Tofu")
// — explicitly guarded against Korean soondubu houses ("BCD Tofu House", "SGD Tofu House").
const VIETNAMESE_VEG_TOFU_RESTAURANT_REGEX =
  /\b(?:dong\s+phuong|thanh\s+son|thien\s+thanh|hoa\s+binh|tu\s+tam|an\s+lac|au\s+lac|van'?s|binh\s+minh|phuoc\s+loc\s+tho|tuan\s+anh|kim\s+lan|huong\s+lan)\s+tofu\b/i;

export const KOREAN_TOFU_HOUSE_REGEX =
  /\b(?:tofu\s+house|soondubu|sundubu|soon\s+tofu|sgd\s+tofu|bcd\s+tofu)\b/i;

const DIETARY_TAG_VEG_REGEX =
  /\b(?:vegetarian|vegan|plant[\s-]?based|meatless|meat[\s-]+free|veggie)\b/i;

const DIETARY_TAG_OPTIONAL_REGEX =
  /\b(?:option|options|available|request|optional|adaptable|modifiable)\b/i;

// Unambiguous English / international animal-protein words (matched on ASCII normalized text;
// longer plural/compound forms are listed before shorter prefixes so chained matchers do not stop early)
const ANIMAL_PROTEIN_TERMS =
  'crabs|crab|shrimps|shrimp|prawns|prawn|fish|salmon|tuna|cod|halibut|snapper|catfish|tilapia|mackerel|sardine|anchovy|eel|unagi|squid|calamari|octopus|clams|clam|oysters|oyster|mussels|mussel|scallops|scallop|lobster|crawfish|crayfish|snails|snail|abalone|seafood|shellfish|caviar|roe|uni|ikura|tobiko|beef|pork[\\s-]+belly|pork|chicken|duck|lamb|mutton|goat|veal|venison|turkey|quail|goose|meatballs|meatball|meat|steak|brisket|oxtail|ribeye|ribs|rib|tripe|tendon|bacon|ham|sausage|chorizo|carnitas|carne|asada|al[\\s-]+pastor|birria|barbacoa|chicharron|suadero|lengua|cabeza|pollo|cerdo|camaron|pescado|mariscos|char[\\s-]+siu|charsiu|chasu|chashu|tonkotsu|gyudon|katsudon|oyakodon|bulgogi|galbi|kalbi|samgyeopsal|wings|drumstick|pepperoni|prosciutto|salami|pastrami|corned[\\s-]+beef|short[\\s-]+ribs?|flank|sirloin|filet|liver|gizzard|tongue|hock|knuckle|shank|marrow|blood(?!\\s+orange)|cua|heo|thit|luon|muc|suon|xa[\\s-]+xiu|mam[\\s-]+tom|bun[\\s-]+mam|bun[\\s-]+rieu|cha[\\s-]+ca|cha[\\s-]+cua|cha[\\s-]+lua|luosifen';

const ANIMAL_PROTEIN_ASCII_REGEX = new RegExp(
  `\\b(?:${ANIMAL_PROTEIN_TERMS})\\b`,
  'i',
);

const OPTIONAL_ADDON_ITEM_TERMS = `${ANIMAL_PROTEIN_TERMS}|tofu|eggs|egg|cheese|avocado|mushrooms|mushroom|tempeh|seitan`;

const OPTIONAL_ADDON_ADJ =
  '(?:(?:grilled|crispy|shredded|sliced|braised|roasted|roast|bbq|barbecue|teriyaki|marinated|spiced|spicy|rare|smoked|poached|steamed|fried|extra|real|organic|soft[\\s-]?boiled)\\s+)*';

const OPTIONAL_ADDON_PRICE =
  '(?:\\s*(?:\\(\\s*(?:\\+\\s*\\$?|\\$\\s*)\\d+(?:\\.\\d{1,2})?\\s*\\)|(?:\\+\\s*\\$?|\\$\\s*)\\d+(?:\\.\\d{1,2})?))?';

const OPTIONAL_ADDON_SEP =
  '(?:\\s*,\\s*(?:(?:or|and)\\b\\s*)?|\\s*[\\/&]\\s*|\\s+(?:or|and)\\b\\s+)';

const OPTIONAL_ADDON_ITEM = `${OPTIONAL_ADDON_ADJ}(?:${OPTIONAL_ADDON_ITEM_TERMS})(?:\\s+(?:${OPTIONAL_ADDON_ITEM_TERMS}))?\\b${OPTIONAL_ADDON_PRICE}`;

const OPTIONAL_ADDON_CHAIN = `${OPTIONAL_ADDON_ITEM}(?:${OPTIONAL_ADDON_SEP}${OPTIONAL_ADDON_ITEM})*`;

const OPTIONAL_PROTEIN_ADDON_REGEX = new RegExp(
  `\\b(?:(?:optional[:\\s]+)?add|upgrade\\s+to)[:\\s]+${OPTIONAL_ADDON_CHAIN}|\\boptional[:\\s]+${OPTIONAL_ADDON_CHAIN}(?![^()\\[\\];.!\\n]{0,60}(?:,|\\/|\\bor\\b)\\s*(?:${VEG_LABEL_TERM}|chay)\\b)`,
  'gi',
);

const NEGATED_PROTEIN_TERMS = `${ANIMAL_PROTEIN_TERMS}|animal|eggs|egg|dairy|milk|cheese|msg|gluten|peanuts|peanut|nuts|nut|garlic|onions|onion`;

const NEGATED_PROTEIN_PREFIX = '(?:any\\s+)?(?:(?:real|added)\\s+)?';

const NEGATED_PROTEIN_ITEM = `${NEGATED_PROTEIN_PREFIX}(?:${NEGATED_PROTEIN_TERMS})(?:\\s+(?:${NEGATED_PROTEIN_TERMS}))?(?:\\s+(?:broth|stock|sauce|paste|fat|oil|base|extract|products?))?\\b`;

const NEGATED_PROTEIN_REGEX = new RegExp(
  `\\b(?:no|without|zero|free\\s+of|w\\/o)\\s+${NEGATED_PROTEIN_ITEM}(?:${OPTIONAL_ADDON_SEP}(?:(?:no|without|w\\/o)\\s+)?${NEGATED_PROTEIN_ITEM})*`,
  'gi',
);

function stripOptionalProteinAddonsAndNegations(text: string): string {
  if (!text) return '';
  OPTIONAL_PROTEIN_ADDON_REGEX.lastIndex = 0;
  NEGATED_PROTEIN_REGEX.lastIndex = 0;
  return text
    .normalize('NFC')
    .replace(OPTIONAL_PROTEIN_ADDON_REGEX, ' ')
    .replace(NEGATED_PROTEIN_REGEX, ' ');
}

// Strips leading "veggie(s) & / + / / / , / and / with / w/ <animal-protein>"
// (e.g. "Veggie & Crab Soup", "Veggie w/ Crab Soup", "Veggie, Crab & Corn Soup", "Veggie w/ BBQ Pork")
const VEGGIE_BEFORE_PROTEIN_REGEX = new RegExp(
  `\\b${VEGGIE_ADJECTIVE_CHAIN}veggies?\\s*(?:&|\\+|\\/|,(?=\\s)|\\b(?:and|with|w)\\b|\\bw\\/)\\s*(?=(?:(?:fresh|grilled|roasted|roast|bbq|barbecue|shredded|sliced|braised|crispy|spicy|marinated|steamed|fried|sauteed|sautéed|stir[\\s-]?fried|smoked|poached|baked|ground|minced|jumbo|mixed|garlic|ginger|honey|sesame|real)\\s+)*(?:${ANIMAL_PROTEIN_TERMS}|bò|gà|tôm|cá|vịt|ốc|lươn|mực|sườn|thịt)(?:$|[^\\p{L}\\p{N}]))`,
  'giu',
);

// Strips adjective-qualified vegetable-accompaniment "veggie(s)" immediately before an
// animal protein or BBQ meat (e.g. "Mixed Veggie Chicken Stir Fry", "Fresh Veggie Beef Bowl",
// "Mixed Veggie BBQ Pork Stir Fry", "Mixed-Veggie Chicken Stir Fry") while preserving genuine
// mock-meat names like "Veggie Chicken", "Crispy Veggie Chicken", "Grilled Veggie Beef",
// "BBQ Veggie Pork", and "Veggie BBQ Pork".
const VEGGIE_ADJ_BEFORE_PROTEIN_REGEX = new RegExp(
  `\\b(?:mixed|fresh|steamed|sauteed|sautéed|stir[\\s-]?fried|seasonal|extra|more|assorted|garden)[\\s-]+veggies?(?=[\\s-]+(?:(?:bbq|barbecue)[\\s-]+)?(?:${ANIMAL_PROTEIN_TERMS}|bò|gà|tôm|cá|vịt|ốc|lươn|mực|sườn|thịt)(?:$|[^\\p{L}\\p{N}]))`,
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

function hasNonVegTonalChayHomograph(text: string): boolean {
  if (!text) return false;
  return NON_VEG_TONAL_CHAY_HOMOGRAPH_REGEX.test(
    text.normalize('NFC').toLowerCase(),
  );
}

function foldAsciiWord(word: string): string {
  return word
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Folds Vietnamese `đ`/`Đ`, combining diacritics, case, and apostrophes while
 * preserving clause/list punctuation (`,`, `.`, `;`, `:`, `|`, `—`, `–`, `(`, `)`,
 * `/`, `&`) and converting line breaks to ` | ` so compound mock-meat /
 * veggie-substitute patterns do not bridge across ingredient delimiters or newlines
 * (e.g., "Silken Tofu, Crab & Corn Soup", "Silken Tofu\nCrab & Corn Soup", or
 * "Mixed Veggie — Chicken & Shrimp Stir Fry").
 */
function foldForCompoundMatch(text: string): string {
  return text
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[\r\n\u2028\u2029]+/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Dynamically extracts paired preceding/following folded ASCII words around
 * every tonal `ch[áàảãạ]y` occurrence across fields in a single O(n) pass.
 * Excludes `'chay'` itself so genuine vegetarian forms like
 * "Com Chay Chay / Cơm Cháy Chay" never strip their trailing literal `chay`,
 * and guards trailing words against generic connectors so `next`-only matches
 * cannot collide on common English/Vietnamese function words.
 */
function extractTonalChayContext(fields: string[]): TonalChayContext {
  const prevWords = new Set<string>();
  const leadingNextWords = new Set<string>();
  const anyNextWords = new Set<string>();
  let hasTonal = false;
  let hasBareTonal = false;

  for (const field of fields) {
    const nfc = field.normalize('NFC');
    const tokens = nfc.match(WORD_OR_SEP_TOKEN_REGEX);
    if (!tokens) continue;

    for (let i = 0; i < tokens.length; i++) {
      if (!TONAL_CHAY_WORD_REGEX.test(tokens[i])) continue;
      hasTonal = true;

      let matchedPrev = false;
      if (
        i >= 2 &&
        WORD_JOIN_SEP_REGEX.test(tokens[i - 1]) &&
        LETTER_WORD_REGEX.test(tokens[i - 2])
      ) {
        const foldedPrev = foldAsciiWord(tokens[i - 2]);
        if (/^[a-z]+$/.test(foldedPrev)) {
          matchedPrev = true;
          if (foldedPrev !== 'chay') {
            prevWords.add(foldedPrev);
          }
        }
      }

      let matchedNext = false;
      let pairNext: string | null = null;
      if (
        i + 2 < tokens.length &&
        WORD_JOIN_SEP_REGEX.test(tokens[i + 1]) &&
        LETTER_WORD_REGEX.test(tokens[i + 2])
      ) {
        const foldedNext = foldAsciiWord(tokens[i + 2]);
        if (/^[a-z]+$/.test(foldedNext)) {
          matchedNext = true;
          if (foldedNext !== 'chay') {
            pairNext = foldedNext;
          }
        }
      }

      if (pairNext !== null && !TONAL_NEXT_CONNECTOR_STOP_WORDS.has(pairNext)) {
        anyNextWords.add(pairNext);
        if (!matchedPrev) {
          leadingNextWords.add(pairNext);
        }
      }

      if (!matchedPrev && !matchedNext) {
        hasBareTonal = true;
      }
    }
  }

  return {
    hasTonal,
    hasBareTonal,
    prevWords,
    leadingNextWords,
    anyNextWords,
  };
}

/**
 * Strips ONLY unaccented ASCII `chay` tokens that match a tonal `cháy`/`chảy`
 * neighbor pair in O(n) time:
 * - When `candPrev` is present, requires an exact `prev` match (so a mismatching
 *   preceding word like `cua`/`mi`/`gio`/`xeo`/`bao` can never be overridden by
 *   a shared trailing word), or a leading-tonal (`prev === null`) non-connector `next` match.
 * - When `candPrev` is absent and `candNext` is present, matches non-connector `next`.
 * - When bare (`!hasPrevWord && !hasNextWord`), matches `hasBareTonal` only when
 *   the field contains no other Vietnamese diacritics (preserving accented titles
 *   like "Súp Măng Cua (Chay)" and "Phở - Chay").
 * Never strips `chay` immediately after an accented Vietnamese word (e.g. "Cơm Chay").
 */
function stripTonalChayAsciiEchoes(
  text: string,
  tonalCtx: TonalChayContext,
): string {
  if (
    !text ||
    (!tonalCtx.hasBareTonal &&
      tonalCtx.prevWords.size === 0 &&
      tonalCtx.anyNextWords.size === 0)
  ) {
    return text;
  }

  const nfc = text.normalize('NFC');
  const tokens = nfc.match(WORD_OR_SEP_TOKEN_REGEX);
  if (!tokens) return nfc;

  let fieldHasOtherDiacritic = false;
  if (tonalCtx.hasBareTonal) {
    for (const token of tokens) {
      if (
        !TONAL_CHAY_WORD_REGEX.test(token) &&
        VIETNAMESE_DIACRITIC_REGEX.test(token)
      ) {
        fieldHasOtherDiacritic = true;
        break;
      }
    }
  }

  const out = tokens.slice();
  for (let i = 0; i < tokens.length; i++) {
    if (!ASCII_CHAY_WORD_REGEX.test(tokens[i])) continue;

    const hasPrevWord =
      i >= 2 &&
      WORD_JOIN_SEP_REGEX.test(tokens[i - 1]) &&
      LETTER_WORD_REGEX.test(tokens[i - 2]);
    const hasNextWord =
      i + 2 < tokens.length &&
      WORD_JOIN_SEP_REGEX.test(tokens[i + 1]) &&
      LETTER_WORD_REGEX.test(tokens[i + 2]);

    const prevHasDiacritic =
      hasPrevWord && VIETNAMESE_DIACRITIC_REGEX.test(tokens[i - 2]);
    if (prevHasDiacritic) {
      continue;
    }
    const nextHasDiacritic =
      hasNextWord && VIETNAMESE_DIACRITIC_REGEX.test(tokens[i + 2]);

    const candPrev = hasPrevWord ? tokens[i - 2].toLowerCase() : null;
    const candNext =
      hasNextWord && !nextHasDiacritic ? tokens[i + 2].toLowerCase() : null;

    let isEcho = false;
    if (candPrev !== null) {
      isEcho =
        tonalCtx.prevWords.has(candPrev) ||
        (candNext !== null && tonalCtx.leadingNextWords.has(candNext));
    } else if (candNext !== null) {
      isEcho = tonalCtx.anyNextWords.has(candNext);
    } else if (!hasPrevWord && !hasNextWord) {
      isEcho = tonalCtx.hasBareTonal && !fieldHasOtherDiacritic;
    }

    if (isEcho) {
      out[i] = ' ';
    }
  }

  return out.join('');
}

function stripVeggieAccompaniment(text: string): string {
  if (!text) return '';
  const nfc = text.normalize('NFC');
  NON_VEG_NEGATION_REGEX.lastIndex = 0;
  VEGGIE_NEGATED_PREP_REGEX.lastIndex = 0;
  VEGGIE_ACCOMPANIMENT_PREP_REGEX.lastIndex = 0;
  VEGGIE_BEFORE_PROTEIN_REGEX.lastIndex = 0;
  VEGGIE_ADJ_BEFORE_PROTEIN_REGEX.lastIndex = 0;
  let cleaned = nfc
    .replace(NON_VEG_NEGATION_REGEX, ' , ')
    .replace(VEGGIE_NEGATED_PREP_REGEX, ' , ')
    .replace(VEGGIE_ACCOMPANIMENT_PREP_REGEX, ' , ')
    .replace(VEGGIE_BEFORE_PROTEIN_REGEX, ' , ')
    .replace(VEGGIE_ADJ_BEFORE_PROTEIN_REGEX, ' , ');
  if (textImpliesAnimalProtein(nfc)) {
    VEGGIE_ACCOMPANIMENT_CONJ_REGEX.lastIndex = 0;
    cleaned = cleaned.replace(VEGGIE_ACCOMPANIMENT_CONJ_REGEX, ' , ');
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
    const rawNfc = trimmedRaw.normalize('NFC');
    const strippedRaw = stripVeggieAccompaniment(rawNfc);
    if (hasVietnameseChay(strippedRaw)) return true;
    if (CJK_VEG_REGEX.test(strippedRaw)) return true;
    const normRaw = normalizeText(strippedRaw);
    const foldedRaw = foldForCompoundMatch(strippedRaw);
    if (normRaw) {
      if (UNAMBIGUOUS_VEG_QUERY_ASCII_REGEX.test(normRaw)) return true;
      if (foldedRaw && MOCK_MEAT_ASCII_REGEX.test(foldedRaw)) return true;
      if (foldedRaw && VEGGIE_SUBSTITUTE_DISH_REGEX.test(foldedRaw)) return true;
      if (
        VEGGIE_STANDALONE_REGEX.test(normRaw) &&
        !textImpliesAnimalProtein(stripOptionalProteinAddonsAndNegations(rawNfc))
      ) {
        return true;
      }
    }
  }

  for (const mod of modifiers ?? []) {
    if (!mod || !mod.trim()) continue;
    const modNfc = mod.normalize('NFC');
    const strippedMod = stripVeggieAccompaniment(modNfc);
    if (hasVietnameseChay(strippedMod)) return true;
    if (CJK_VEG_REGEX.test(strippedMod)) return true;
    const normMod = normalizeText(strippedMod);
    if (!normMod) continue;
    const foldedMod = foldForCompoundMatch(strippedMod);
    if (UNAMBIGUOUS_VEG_QUERY_ASCII_REGEX.test(normMod)) return true;
    if (foldedMod && MOCK_MEAT_ASCII_REGEX.test(foldedMod)) return true;
    if (foldedMod && VEGGIE_SUBSTITUTE_DISH_REGEX.test(foldedMod)) return true;
    if (
      !trimmedRaw &&
      VEGGIE_STANDALONE_REGEX.test(normMod) &&
      !textImpliesAnimalProtein(stripOptionalProteinAddonsAndNegations(modNfc))
    ) {
      return true;
    }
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
    cleaned = cleaned.replace(rx, ' , ');
  }
  OPTIONAL_CHOICE_VEG_LIST_REGEX.lastIndex = 0;
  cleaned = cleaned.replace(
    OPTIONAL_CHOICE_VEG_LIST_REGEX,
    (match, precedingSpan: string, offset: number, fullString: string) => {
      const afterMatch = fullString.slice(
        offset + match.length,
        offset + match.length + 40,
      );
      const clauseEnd = afterMatch.search(/[.;()\[\]\n]/);
      const followingSpan =
        clauseEnd === -1 ? afterMatch : afterMatch.slice(0, clauseEnd);
      const hasAnimalProtein =
        textImpliesAnimalProtein(
          stripOptionalProteinAddonsAndNegations(precedingSpan),
        ) ||
        textImpliesAnimalProtein(
          stripOptionalProteinAddonsAndNegations(followingSpan),
        );
      return hasAnimalProtein ? ' , ' : match;
    },
  );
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

  // When any Vietnamese context field (dishName / nativeName / description) contains a
  // tonal non-veg homograph like "cháy" ("Cơm Cháy Chà Bông", "Cua Cháy Tỏi", "Xôi Cháy",
  // "Bánh Xèo Cháy Cạnh") or "chảy" ("Trứng Muối Chảy", "Phô Mai Chảy"), extract its
  // dynamic neighbor pairs so unaccented ASCII transliteration echoes are stripped
  // per-field while preserving genuine accented Vietnamese vegetarian fields
  // (e.g. "Súp Măng Cua Chay", "Phở Chay", "Cơm Chay", "Đồ Ăn Chay") and unrelated
  // vegetarian titles (e.g. "Sup Mang Cua Chay" with "cơm cháy" in description).
  const vietnameseContextFields = [
    input.dishName,
    input.nativeName,
    input.description,
  ].filter((v): v is string => Boolean(v && v.trim()));
  const tonalHomographFields = vietnameseContextFields.filter((f) =>
    hasNonVegTonalChayHomograph(f),
  );
  const titleTonalHomographFields = [input.dishName, input.nativeName].filter(
    (v): v is string => Boolean(v && v.trim() && hasNonVegTonalChayHomograph(v)),
  );
  const tonalCtx = extractTonalChayContext(tonalHomographFields);

  const fieldHasGenuineVietnameseChay = (
    cleanedField: string,
    role: 'title' | 'canonical' | 'category' | 'description',
  ): boolean => {
    const nfc = cleanedField.normalize('NFC');
    if (!tonalCtx.hasTonal) {
      return hasVietnameseChay(nfc);
    }
    // Unaccented ASCII category or canonicalName under a tonal dish title
    // (e.g. "Bánh Bao Trứng Muối Chảy" with category "Banh Chay" or
    // "Cơm Cháy" with category "Com Chay") is a transliteration, whereas
    // accented Vietnamese section headers ("Món Chay", "Đồ Chay", "Đồ Ăn Chay",
    // "Món Ăn Chay", "Thức Ăn Chay") retain literal "chay".
    if (
      (role === 'category' || role === 'canonical') &&
      titleTonalHomographFields.length > 0 &&
      !VIETNAMESE_DIACRITIC_REGEX.test(nfc)
    ) {
      return false;
    }
    return hasVietnameseChay(stripTonalChayAsciiEchoes(nfc, tonalCtx));
  };

  // 1. Check dish title / canonical / native / category
  const rawTitleFieldEntries: Array<{
    value: string;
    role: 'title' | 'canonical' | 'category';
  }> = [
    { value: input.dishName ?? '', role: 'title' },
    { value: input.canonicalName ?? '', role: 'canonical' },
    { value: input.nativeName ?? '', role: 'title' },
    { value: input.category ?? '', role: 'category' },
  ];
  const titleFieldEntries = rawTitleFieldEntries.filter((entry) =>
    Boolean(entry.value.trim()),
  );
  const titleFields = titleFieldEntries.map((entry) => entry.value);

  let cachedHasCoreAnimalProtein: boolean | null = null;
  const candidateHasCoreAnimalProtein = (): boolean => {
    if (cachedHasCoreAnimalProtein !== null) {
      return cachedHasCoreAnimalProtein;
    }
    const fieldsToCheck = [...titleFields, input.description].filter(
      (v): v is string => Boolean(v && v.trim()),
    );
    cachedHasCoreAnimalProtein = fieldsToCheck.some((f) =>
      textImpliesAnimalProtein(stripOptionalProteinAddonsAndNegations(f)),
    );
    return cachedHasCoreAnimalProtein;
  };

  let hasGenuineChayInContext = false;

  for (const { value: field, role } of titleFieldEntries) {
    const cleanedField = stripVeggieAccompaniment(
      stripOptionalVegPhrases(field),
    );
    const nfc = cleanedField.normalize('NFC');
    const norm = normalizeText(cleanedField);
    const folded = foldForCompoundMatch(cleanedField);

    if (fieldHasGenuineVietnameseChay(cleanedField, role)) {
      hasGenuineChayInContext = true;
      isVegetarianDish = true;
      reasons.push('dish_chay');
    }
    if (CJK_VEG_REGEX.test(nfc)) {
      isVegetarianDish = true;
      reasons.push('dish_cjk_veg');
    }
    if (folded && MOCK_MEAT_ASCII_REGEX.test(folded)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('dish_mock_meat');
    }
    if (folded && VEGGIE_SUBSTITUTE_DISH_REGEX.test(folded)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('dish_veggie_substitute');
    }
    if (norm && DISH_EXPLICIT_VEG_ASCII_REGEX.test(norm)) {
      isVegetarianDish = true;
      reasons.push('dish_explicit_veg');
    }
    if (
      norm &&
      VEGGIE_STANDALONE_REGEX.test(norm) &&
      !candidateHasCoreAnimalProtein()
    ) {
      isVegetarianDish = true;
      reasons.push('dish_veggie');
    }
  }

  // Pre-evaluate cleaned description for genuine Vietnamese "chay" so bare
  // dietaryTags (e.g. ["chay"]) are preserved when any context field has real
  // non-echo "chay" and suppressed when tonal "cháy"/"chảy" is the only source.
  const cleanedDesc =
    input.description && input.description.trim()
      ? stripVeggieAccompaniment(stripOptionalVegPhrases(input.description))
      : '';
  const descHasGenuineChay = cleanedDesc
    ? fieldHasGenuineVietnameseChay(cleanedDesc, 'description')
    : false;
  if (descHasGenuineChay) {
    hasGenuineChayInContext = true;
  }

  // 2. Check structured dietary_tags (ignoring optional/customizable or negated tags)
  const tags = parseDietaryTags(input.dietaryTags);
  for (const tag of tags) {
    NON_VEG_NEGATION_REGEX.lastIndex = 0;
    const cleanedTag = tag.normalize('NFC').replace(NON_VEG_NEGATION_REGEX, ' ');
    const normTag = normalizeText(cleanedTag);
    if (!normTag) continue;
    if (DIETARY_TAG_OPTIONAL_REGEX.test(normTag)) continue;
    const allowChayTag =
      !tonalCtx.hasTonal ||
      hasGenuineChayInContext ||
      (VIETNAMESE_DIACRITIC_REGEX.test(cleanedTag) &&
        !hasNonVegTonalChayHomograph(cleanedTag));
    if (
      (allowChayTag && hasVietnameseChay(cleanedTag)) ||
      CJK_VEG_REGEX.test(cleanedTag) ||
      DIETARY_TAG_VEG_REGEX.test(normTag)
    ) {
      isVegetarianDish = true;
      reasons.push(`dietary_tag:${normTag}`);
    }
  }

  // 3. Check description (stripping conditional "vegetarian/vegan option available" & veggie accompaniment phrases)
  if (cleanedDesc) {
    const nfcDesc = cleanedDesc.normalize('NFC');
    const normDesc = normalizeText(cleanedDesc);
    const foldedDesc = foldForCompoundMatch(cleanedDesc);

    if (descHasGenuineChay) {
      isVegetarianDish = true;
      reasons.push('desc_chay');
    }
    if (CJK_VEG_REGEX.test(nfcDesc)) {
      isVegetarianDish = true;
      reasons.push('desc_cjk_veg');
    }
    if (foldedDesc && MOCK_MEAT_ASCII_REGEX.test(foldedDesc)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('desc_mock_meat');
    }
    if (foldedDesc && VEGGIE_SUBSTITUTE_DISH_REGEX.test(foldedDesc)) {
      isVegetarianDish = true;
      isMockMeat = true;
      reasons.push('desc_veggie_substitute');
    }
    if (normDesc && DISH_EXPLICIT_VEG_ASCII_REGEX.test(normDesc)) {
      isVegetarianDish = true;
      reasons.push('desc_explicit_veg');
    }
    if (
      normDesc &&
      VEGGIE_STANDALONE_REGEX.test(normDesc) &&
      !candidateHasCoreAnimalProtein()
    ) {
      isVegetarianDish = true;
      reasons.push('desc_veggie');
    }
  }

  // 4. Check restaurantName for vegetarian / vegan / chay venues
  if (input.restaurantName && input.restaurantName.trim()) {
    NON_VEG_NEGATION_REGEX.lastIndex = 0;
    const cleanedRest = input.restaurantName
      .normalize('NFC')
      .replace(NON_VEG_NEGATION_REGEX, ' ');
    const normRest = normalizeText(cleanedRest);
    const restHasChay = hasNonVegTonalChayHomograph(cleanedRest)
      ? hasVietnameseChay(
          stripTonalChayAsciiEchoes(
            cleanedRest,
            extractTonalChayContext([cleanedRest]),
          ),
        )
      : hasVietnameseChay(cleanedRest);

    if (
      restHasChay ||
      VIETNAMESE_RESTAURANT_VEG_NFC_REGEX.test(cleanedRest) ||
      CJK_RESTAURANT_VEG_REGEX.test(cleanedRest) ||
      (normRest &&
        (RESTAURANT_VEG_ASCII_REGEX.test(normRest) ||
          (VIETNAMESE_VEG_TOFU_RESTAURANT_REGEX.test(normRest) &&
            !KOREAN_TOFU_HOUSE_REGEX.test(normRest))))
    ) {
      isVegetarianRestaurant = true;
      reasons.push('vegetarian_restaurant');
    }
  }

  if (input.restaurantMostlyVegetarian) {
    isVegetarianRestaurant = true;
    reasons.push('vegetarian_restaurant_menu');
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

const MODIFIER_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ['quail egg', 'quail eggs', 'trung cut'],
  ['century egg', 'thousand year egg', 'preserved egg', 'trung bac thao', 'pi dan'],
  ['salted egg', 'salted duck egg', 'trung muoi'],
  ['pork blood', 'blood cake', 'blood cube', 'blood curd', 'huyet'],
  ['bone marrow', 'marrow', 'tuy'],
  ['pork belly', 'ba chi', 'ba roi'],
  ['crab', 'cua'],
  ['shrimp', 'prawn', 'prawns', 'tom'],
  ['tofu', 'bean curd', 'dau hu', 'tau hu'],
  ['crispy', 'crunchy', 'gion'],
  ['spicy', 'chili', 'sate', 'sa te', 'cay'],
  ['asparagus', 'mang tay'],
  ['bamboo shoot', 'bamboo shoots', 'mang'],
  ['tendon', 'gan'],
  ['tripe', 'sach'],
  ['brisket', 'nam'],
  ['meatball', 'meatballs', 'bo vien'],
  ['pig feet', 'pork hock', 'pork knuckle', 'gio heo', 'chan gio'],
];

const HOURS_OR_EXCLUSION_MODIFIER_RE =
  /^(?:open late|late night|after midnight|without .+|no .+)$/i;

function modifierTermAppearsInNormalized(
  normText: string,
  normTerm: string,
): boolean {
  if (!normTerm || !normText) return false;
  if (normTerm.includes(' ')) {
    return normText.includes(normTerm);
  }
  const escaped = normTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}s?\\b`, 'i').test(normText);
}

/**
 * Multilingual content-modifier matcher used consistently across LocalMenuIndex
 * ranking, Places hydration (`modifierMatch`), and live HTML/review verification.
 * Handles synonyms such as `"quail egg"` <-> `"trứng cút"` (`"trung cut"`).
 */
export function matchesQueryModifier(
  candidateText: string,
  modifier: string,
): boolean {
  const nm = normalizeText(modifier);
  if (!nm || HOURS_OR_EXCLUSION_MODIFIER_RE.test(nm)) {
    return false;
  }
  const normText = normalizeText(candidateText);
  if (!normText) return false;
  if (modifierTermAppearsInNormalized(normText, nm)) {
    return true;
  }
  const singular = nm.endsWith('s') && nm.length > 3 ? nm.slice(0, -1) : nm;
  for (const group of MODIFIER_SYNONYM_GROUPS) {
    if (group.includes(nm) || group.includes(singular)) {
      if (group.some((syn) => modifierTermAppearsInNormalized(normText, syn))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Counts how many requested non-dietary/non-hours content modifiers (e.g.
 * `"quail egg"`, `"crispy"`, `"bone marrow"`) are present in candidate text.
 */
export function countMatchingContentModifiers(
  candidateText: string,
  modifiers: string[],
): number {
  if (!modifiers || modifiers.length === 0) return 0;
  let matches = 0;
  for (const m of modifiers) {
    if (queryRequestsVegetarianOrVegan(m)) continue;
    if (matchesQueryModifier(candidateText, m)) {
      matches += 1;
    }
  }
  return matches;
}
