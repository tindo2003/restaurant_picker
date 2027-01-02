import type {
  EvidenceTier,
  MatchedMenuDish,
  PriceLevel,
  VerifiedRestaurant,
} from './types.js';

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  atilde: 'ã',
  iacute: 'í',
  igrave: 'ì',
  icirc: 'î',
  iuml: 'ï',
  oacute: 'ó',
  ograve: 'ò',
  ocirc: 'ô',
  otilde: 'õ',
  ouml: 'ö',
  uacute: 'ú',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  auml: 'ä',
  euml: 'ë',
  yacute: 'ý',
  ntilde: 'ñ',
  ccedil: 'ç',
  Aacute: 'Á',
  Agrave: 'À',
  Acirc: 'Â',
  Eacute: 'É',
  Egrave: 'È',
  Ecirc: 'Ê',
  Iacute: 'Í',
  Icirc: 'Î',
  Oacute: 'Ó',
  Ocirc: 'Ô',
  Uacute: 'Ú',
  Ucirc: 'Û',
  Ntilde: 'Ñ',
  Ccedil: 'Ç',
};

const CASE_INSENSITIVE_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
};

// Windows-1252 C1 byte values (0x80..0x9F) sometimes emitted as numeric entities (e.g., &#146;)
const CP1252_C1_MAP: Record<number, string> = {
  128: '€',
  130: '‚',
  131: 'ƒ',
  132: '„',
  133: '…',
  134: '†',
  135: '‡',
  136: 'ˆ',
  137: '‰',
  138: 'Š',
  139: '‹',
  140: 'Œ',
  142: 'Ž',
  145: "'",
  146: "'",
  147: '"',
  148: '"',
  149: '•',
  150: '–',
  151: '—',
  152: '˜',
  153: '™',
  154: 'š',
  155: '›',
  156: 'œ',
  158: 'ž',
  159: 'Ÿ',
};

// Reverse CP1252 byte mapping for UTF-8 continuation bytes (0x80..0x9F)
const CP1252_CONT_BYTE_MAP: Record<string, number> = {
  '\u20AC': 0x80,
  '\u201A': 0x82,
  '\u0192': 0x83,
  '\u201E': 0x84,
  '\u2026': 0x85,
  '\u2020': 0x86,
  '\u2021': 0x87,
  '\u02C6': 0x88,
  '\u2030': 0x89,
  '\u0160': 0x8a,
  '\u2039': 0x8b,
  '\u0152': 0x8c,
  '\u017D': 0x8e,
  '\u2018': 0x91,
  '\u2019': 0x92,
  '\u201C': 0x93,
  '\u201D': 0x94,
  '\u2022': 0x95,
  '\u2013': 0x96,
  '\u2014': 0x97,
  '\u02DC': 0x98,
  '\u2122': 0x99,
  '\u0161': 0x9a,
  '\u203A': 0x9b,
  '\u0153': 0x9c,
  '\u017E': 0x9e,
  '\u0178': 0x9f,
};

function toUtf8ContinuationByte(ch: string): number | null {
  const mapped = CP1252_CONT_BYTE_MAP[ch];
  if (mapped !== undefined) return mapped;
  const cp = ch.charCodeAt(0);
  if (cp >= 0x80 && cp <= 0xbf) return cp;
  return null;
}

/**
 * Repairs 3-byte UTF-8 Vietnamese vowels (U+1EA0..U+1EF9) that were misdecoded as
 * Windows-1252/Latin-1 (e.g., `Huáº¿` -> `Huế`, `Phá»Ÿ` -> `Phở`, `á»™` -> `ộ`).
 */
function repairVietnamese3ByteMojibake(input: string): string {
  if (!input.includes('á')) return input;
  return input.replace(/á([º»])(.)/g, (match, b2Char: string, b3Char: string) => {
    const b2 = b2Char.charCodeAt(0); // 0xBA or 0xBB
    const b3 = toUtf8ContinuationByte(b3Char);
    if (b3 === null) return match;
    const cp = ((0xe1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    if (cp >= 0x1ea0 && cp <= 0x1ef9) {
      return String.fromCodePoint(cp);
    }
    return match;
  });
}

// Ordered longest/3-byte sequences first before 2-byte prefixes
const MOJIBAKE_REPLACEMENTS: Array<[RegExp, string]> = [
  [/â€™/g, "'"],
  [/â€˜/g, "'"],
  [/â€œ/g, '"'],
  [/â€\u009d/g, '"'],
  [/â€\u009c/g, '"'],
  [/â€“/g, '–'],
  [/â€”/g, '—'],
  [/â€¢/g, '•'],
  [/â€¦/g, '…'],
  [/â€(?![\u0080-\u009f])/g, '"'],
  // 2-byte UTF-8-as-CP1252 Vietnamese Latin Extended-A/B characters (ă/đ/ơ/ư/ĩ/ũ)
  [/Ä‚/g, 'Ă'],
  [/Äƒ/g, 'ă'],
  [/Ä\u0090/g, 'Đ'],
  [/Ä‘/g, 'đ'],
  [/Ä¨/g, 'Ĩ'],
  [/Ä©/g, 'ĩ'],
  [/Å¨/g, 'Ũ'],
  [/Å©/g, 'ũ'],
  [/Æ\u00a0/g, 'Ơ'],
  [/Æ¡/g, 'ơ'],
  [/Æ¯/g, 'Ư'],
  [/Æ°/g, 'ư'],
  // 2-byte UTF-8-as-CP1252 Latin-1 accented characters
  [/Ã©/g, 'é'],
  [/Ã¨/g, 'è'],
  // Genuine UTF-8 `à` (0xC3 0xA0) decoded as CP1252 is `Ã\u00a0` (NBSP).
  // Only repair ASCII-space `Ã ` when NOT preceded by an uppercase letter and followed
  // by whitespace, end-of-string, or lowercase, so valid ALL-CAPS Vietnamese/Portuguese
  // words ending in `Ã` (e.g. "BÁNH ĐÃ NƯỚNG", "CHẢ CÁ LÃ VỌNG", "MANHÃ DE SOL") stay intact.
  [/Ã\u00a0/g, 'à'],
  [/(?<!\p{Lu})Ã (?=\s|$|[a-z])/gu, 'à'],
  [/Ã¡/g, 'á'],
  [/Ã¢/g, 'â'],
  [/Ã£/g, 'ã'],
  [/Ã¤/g, 'ä'],
  [/Ãª/g, 'ê'],
  [/Ã«/g, 'ë'],
  [/Ã­/g, 'í'],
  [/Ã¬/g, 'ì'],
  [/Ã®/g, 'î'],
  [/Ã¯/g, 'ï'],
  [/Ã´/g, 'ô'],
  [/Ã³/g, 'ó'],
  [/Ã²/g, 'ò'],
  [/Ãµ/g, 'õ'],
  [/Ã¶/g, 'ö'],
  [/Ãº/g, 'ú'],
  [/Ã¹/g, 'ù'],
  [/Ã»/g, 'û'],
  [/Ã¼/g, 'ü'],
  [/Ã½/g, 'ý'],
  [/Ã±/g, 'ñ'],
  [/Ã§/g, 'ç'],
  [/Ã‰/g, 'É'],
  [/Ãˆ/g, 'È'],
  [/ÃŠ/g, 'Ê'],
  [/Ã€/g, 'À'],
  [/Ã\u0081/g, 'Á'],
  [/Ã‚/g, 'Â'],
  [/Ãƒ/g, 'Ã'],
  [/Ã„/g, 'Ä'],
  [/Ã‡/g, 'Ç'],
  [/ÃŒ/g, 'Ì'],
  [/Ã\u008d/g, 'Í'],
  [/ÃŽ/g, 'Î'],
  [/Ã‘/g, 'Ñ'],
  [/Ã’/g, 'Ò'],
  [/Ã“/g, 'Ó'],
  [/Ã”/g, 'Ô'],
  [/Ã•/g, 'Õ'],
  [/Ã–/g, 'Ö'],
  [/Ã™/g, 'Ù'],
  [/Ãš/g, 'Ú'],
  [/Ã›/g, 'Û'],
  [/Ãœ/g, 'Ü'],
  [/Ã\u009d/g, 'Ý'],
  [/Â\u00a0/g, ' '],
  [/(?<!\p{Lu})Â /gu, ' '],
  [/Â®/g, '®'],
  [/Â°/g, '°'],
  [/Â½/g, '½'],
  [/Â¼/g, '¼'],
  [/Â¾/g, '¾'],
  [/ﬁ/g, 'fi'],
  [/ﬂ/g, 'fl'],
  [/ﬀ/g, 'ff'],
  [/ﬃ/g, 'ffi'],
  [/ﬄ/g, 'ffl'],
  [/ﬅ/g, 'st'],
  [/ﬆ/g, 'st'],
];

function decodeHtmlEntitiesOnce(input: string): string {
  return input.replace(
    /&(?:#[xX]([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z][a-zA-Z0-9]{1,12}));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named) {
        if (Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, named)) {
          return NAMED_HTML_ENTITIES[named];
        }
        const lower = named.toLowerCase();
        if (Object.prototype.hasOwnProperty.call(CASE_INSENSITIVE_HTML_ENTITIES, lower)) {
          return CASE_INSENSITIVE_HTML_ENTITIES[lower];
        }
        return match;
      }
      const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? '', 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      if (code >= 0xd800 && code <= 0xdfff) return '';
      if (code === 160) return ' ';
      if (code >= 128 && code <= 159) {
        return CP1252_C1_MAP[code] ?? '';
      }
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    },
  );
}

/**
 * Decodes HTML entities (up to 3 passes for double/triple-encoded `&amp;amp;amp;`),
 * repairs verified Vietnamese/PDF/Windows-1252 mojibake & typographic ligatures,
 * strips replacement/zero-width/control characters, collapses broken whitespace,
 * and trims dangling edge separators.
 */
export function cleanCardText(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = String(raw);

  // Decode HTML entities safely up to 3 passes (handles &amp;amp;amp;, &amp;amp;#39;, etc.)
  for (let pass = 0; pass < 3; pass++) {
    const decoded = decodeHtmlEntitiesOnce(text);
    if (decoded === text) break;
    text = decoded;
  }

  // Repair 3-byte UTF-8-as-CP1252 Vietnamese vowels BEFORE C1 control stripping
  text = repairVietnamese3ByteMojibake(text);

  // Repair verified Windows-1252 UTF-8 mojibake & typographic ligatures
  // (runs before PDF `‰` -> `Ă`/`ă` repair so UTF-8-as-CP1252 `Ã‰` -> `É` is not corrupted)
  for (const [pattern, replacement] of MOJIBAKE_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }

  // Repair Vietnamese PDF font corruption where word-internal `‰` (U+2030) replaced `ă`/`Ă`
  // (e.g., "súp m‰ng tây" -> "súp măng tây"), while leaving numeric per-mille ("5‰") untouched.
  text = text
    .replace(/(?<=\p{Lu})‰(?=\p{Lu})/gu, 'Ă')
    .replace(/(?<=\p{L})‰(?=\p{L})/gu, 'ă');

  // Strip replacement char, zero-width chars, soft hyphens, and C0/C1 control chars
  text = text
    .replace(/\uFFFD/g, '')
    .replace(/[\u200B-\u200D\uFEFF\u2060\u00AD]/g, '')
    .replace(/[\r\n\t\u00A0\u2009\u202F]+/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');

  // Collapse whitespace & repeated bullet separators (linear-time pattern)
  text = text
    .replace(/\s+/g, ' ')
    .replace(/\s*[•·](?:\s*[•·])+\s*/g, ' • ')
    .trim();

  // Trim dangling leading/trailing separators without disturbing valid titles or #numbers
  text = text
    .replace(/^(?:[•·|:]\s*|[-–—]\s+)+/, '')
    .replace(/(?:\s*[•·|:]|\s+[-–—])+$/, '')
    .trim();

  // Reject pure separator/dash debris (e.g., "---", "—", "|||")
  if (/^[-–—•·|:]+$/.test(text)) {
    return '';
  }

  return text;
}

const NON_PRICE_LABELS_REGEX =
  /^(?:m\.?\s*\/?\s*p\.?|market\s*price|seasonal(?:\s*price)?|varies|ask\s*server|call\s*for\s*price|tbd|n\/a)$/i;

const NON_PRICE_UNIT_FOLLOW_REGEX =
  /^(?:\s*(?:(?:pcs?|pieces?|fl\.?\s*oz|oz|lbs?|pounds?|g|grams?|kg|ml|l|liters?|cal|kcal|calories|people|persons?|pax|guests?|servings?|hrs?|hours?|mins?|minutes?|days?|wks?|weeks?|inch(?:es)?|in|ct|count|packs?|pk|doz|dozen|dz|slices?|rolls?|wings?|dumplings?|skewers?|tacos?|baos?|cups?|bowls?|plates?|shots?|cans?|bottles?|eur|gbp|cad|aud|jpy|vnd|krw|mxn|cny|hkd|twd|sgd|inr|chf)\.?\b|["%‰€£¥₹₩])|[%‰€£¥₹₩]|(?:st|nd|rd|th)\b)/i;

const NON_PRICE_PREFIX_REGEX =
  /(?:serves?|for|feeds|party\s*of|#|no\.?|num(?:ber)?|item|table|combo\s*#?|\b(?:eur|gbp|cad|aud|jpy|vnd|krw|mxn|cny|hkd|twd|sgd|inr|chf))\s*$/i;

const ZERO_OR_NEGATIVE_PRICE_REGEX =
  /^(?:(?:US\$|USD\s*|\$+)\s*0+(?:\.0+)?(?:\s*USD)?|0+(?:\.0+)?(?:\s*USD)?|(?:-\s*(?:US\$|USD\s*|\$+)?\s*\d+(?:\.\d+)?(?:\s*USD)?|(?:US\$|USD\s*|\$+)\s*-\s*\d+(?:\.\d+)?(?:\s*USD)?)(?:\s*[-–—]\s*(?:-\s*)?(?:US\$|USD\s*|\$+)?\s*(?:-\s*)?\d+(?:\.\d+)?(?:\s*USD)?)?)$/i;

function isPlausiblePriceNumber(rawNum: string): boolean {
  const val = Number.parseFloat(rawNum);
  return Number.isFinite(val) && val > 0 && val <= 500;
}

/**
 * Splits a price string on `/` tier dividers in O(N) time while preserving
 * culinary fractions like `1/2`, `1/4`, `3/4`, `1/3`, `2/3`, `1/8`.
 */
function splitTierSlash(input: string): string[] {
  if (!input.includes('/')) return [input];

  const parts: string[] = [];
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    if (input[i] !== '/') continue;

    // Preserve tight small culinary fractions (e.g. "1/2 lb", "1/4 lb", "1/2 Order 9.95")
    // where there is no whitespace around `/`, no `$` or `.` attached, and 1 <= num < den <= 16.
    if (
      i > 0 &&
      i + 1 < input.length &&
      input[i - 1] >= '0' &&
      input[i - 1] <= '9' &&
      input[i + 1] >= '0' &&
      input[i + 1] <= '9'
    ) {
      let numStart = i - 1;
      while (numStart > start && input[numStart - 1] >= '0' && input[numStart - 1] <= '9') {
        numStart--;
      }
      let denEnd = i + 1;
      while (denEnd + 1 < input.length && input[denEnd + 1] >= '0' && input[denEnd + 1] <= '9') {
        denEnd++;
      }
      const prevChar = numStart > 0 ? input[numStart - 1] : '';
      const nextChar = denEnd + 1 < input.length ? input[denEnd + 1] : '';
      const hasDollarOrDot =
        prevChar === '$' || prevChar === '.' || nextChar === '.';
      if (!hasDollarOrDot) {
        const num = Number.parseInt(input.slice(numStart, i), 10);
        const den = Number.parseInt(input.slice(i + 1, denEnd + 1), 10);
        if (num >= 1 && num <= 9 && den >= 2 && den <= 16 && num < den) {
          continue;
        }
      }
    }

    parts.push(input.slice(start, i).trim());
    start = i + 1;
  }

  parts.push(input.slice(start).trim());
  return parts;
}

function formatPriceSegment(segment: string): string {
  let s = segment.trim();
  if (!s) return '';

  // Collapse repeated `$` markers (e.g. "$$12.95" -> "$12.95") and normalize
  // explicit USD markers: US$12.95 / USD 12.95 / $ 12.95 / $12.95 USD / 12.95 USD
  s = s
    .replace(/\$+/g, '$')
    .replace(
      /(?:\bUSD\s*\$?|\bUS\$)\s*(\d{1,3}(?:\.\d{1,2})?)(?![\p{N}.])/giu,
      '$$$1',
    )
    .replace(
      /(?<![\p{L}\p{N}.€£¥₹₩:/])(?:\$\s*)?(\d{1,3}(?:\.\d{1,2})?)\s*USD\b/giu,
      '$$$1',
    )
    .replace(/\$+\s*(\d)/g, '$$$1');

  if (NON_PRICE_LABELS_REGEX.test(s)) {
    return s;
  }

  // Handle pure price range segment: "12.95 - 15.95", "$12.95 - $15.95", "12.5 - 15.5", "12 - 16"
  const pureRange = s.match(
    /^(\$?)(\d{1,3}(?:\.\d{1,2})?)\s*[-–—]\s*(\$?)(\d{1,3}(?:\.\d{1,2})?)(\+?)$/,
  );
  if (
    pureRange &&
    isPlausiblePriceNumber(pureRange[2]) &&
    isPlausiblePriceNumber(pureRange[4])
  ) {
    return `$${pureRange[2]} – $${pureRange[4]}${pureRange[5]}`;
  }

  // Handle labeled price range at end of segment: "Small 10.50 - 12.50", "Small 12.5 - 15.5"
  // Guard against "Serves 2-4" / "For 2-3" / "2-3 people" / non-USD currencies / 4+ digit numbers
  const rangeMatch = s.match(
    /(?<![\p{L}\p{N}.€£¥₹₩:/-])(\$?)(\d{1,3}(?:\.\d{1,2})?)\s*[-–—]\s*(\$?)(\d{1,3}(?:\.\d{1,2})?)(\+?)(?![\p{N}.:/])/u,
  );
  if (rangeMatch && rangeMatch.index !== undefined) {
    const before = s.slice(0, rangeMatch.index);
    const after = s.slice(rangeMatch.index + rangeMatch[0].length);
    const hasDollar = Boolean(rangeMatch[1] || rangeMatch[3]);
    const n1 = rangeMatch[2];
    const n2 = rangeMatch[4];
    const plus = rangeMatch[5];
    const blockedByPrefix = !hasDollar && NON_PRICE_PREFIX_REGEX.test(before);
    const blockedBySuffix =
      !hasDollar &&
      (NON_PRICE_UNIT_FOLLOW_REGEX.test(after) || /^[a-zA-Z%‰€£¥₹₩]/.test(after));
    const afterIsClean =
      after.trim().length === 0 || /^\s*\([^)]+\)\s*$/.test(after);
    if (
      !blockedByPrefix &&
      !blockedBySuffix &&
      afterIsClean &&
      isPlausiblePriceNumber(n1) &&
      isPlausiblePriceNumber(n2)
    ) {
      return `${before}$${n1} – $${n2}${plus}${after}`.trim();
    }
  }

  // Normalize standalone or labeled numeric prices using full-token boundaries so
  // decimal quantities ("12.5 oz", "1.5L", "3.5%"), 4-digit numbers ("1000", "1500ml",
  // "1200 cal", "2025"), 3-decimal numbers ("12.950"), non-USD currencies ("€12.50", "£15"),
  // clock times ("11:30"), and fractions ("1/2") are never corrupted.
  return s.replace(
    /(?<![\p{L}\p{N}.$#€£¥₹₩:/])(\d+(?:\.\d+)?)(\+?)(?![\p{N}.:/])/gu,
    (match, num: string, plus: string, offset: number, full: string) => {
      const before = full.slice(0, offset);
      const after = full.slice(offset + match.length);

      // Reject negative numbers like "-5.00"
      if (/(?:^|[\s(])-$/.test(before)) return match;
      // Only allow 1-3 integer digits and at most 2 decimal places
      if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(num)) return match;
      // Immediately adjacent letters/symbols (e.g., "3pc", "12oz", "500ml", "1.5L", "3.5%", "12.50€", "1st") -> never a price
      if (/^[a-zA-Z%‰€£¥₹₩]/.test(after)) return match;
      // Followed by a non-price unit word ("6 pcs", "12.5 oz", "16.9 fl oz", "1200 cal", "24 hr", "2-3 people")
      if (NON_PRICE_UNIT_FOLLOW_REGEX.test(after)) return match;
      // Part of a non-price numeric range ("2-3 people", "Serves 2-4")
      if (/^\s*[-–—]\s*\d/.test(after)) return match;
      if (/\d\s*[-–—]\s*$/.test(before)) return match;
      // Preceded by serving/item markers ("Serves 2", "#12", "No. 4", "For 3")
      if (NON_PRICE_PREFIX_REGEX.test(before)) return match;
      // Guard against zero or > $500 values
      if (!isPlausiblePriceNumber(num)) return match;

      return `$${num}${plus}`;
    },
  );
}

/**
 * Formats a dish price string to guarantee `$` prefixes on bare numeric and
 * multi-tier prices (`"12.95"` -> `"$12.95"`, `"S 11.50 / L 14.50"` -> `"S $11.50 / L $14.50"`,
 * `"12.95 - 15.95"` -> `"$12.95 – $15.95"`), falls back to `priceMinCents` when
 * `priceRaw` is missing/empty/zero/negative, and protects non-price quantities/labels
 * (`"6 pcs"`, `"12.5 oz"`, `"1/2 lb"`, `"2-3 people"`, `"#12"`, `"10%"`, `"24 hr"`, `"Market Price"`, `"MP"`).
 */
export function formatDishPrice(
  priceRaw: string | null | undefined,
  priceMinCents?: number | null,
): string | null {
  const cleaned = cleanCardText(priceRaw);

  if (cleaned) {
    // Reject obvious zero/negative placeholders ("0", "0.0", "$0.00", "-5.00", "-$5.00")
    // so they fall back to priceMinCents if valid.
    if (!ZERO_OR_NEGATIVE_PRICE_REGEX.test(cleaned)) {
      if (NON_PRICE_LABELS_REGEX.test(cleaned)) {
        return cleaned;
      }

      // Split multi-tier prices on `/` ONLY when it is a tier divider (NOT a fraction like "1/2")
      // and at least one side contains a digit.
      if (cleaned.includes('/') && /\d/.test(cleaned)) {
        const rawParts = splitTierSlash(cleaned);
        if (rawParts.length > 1) {
          const parts = rawParts
            .map((part) => formatPriceSegment(part))
            .filter(Boolean);
          if (parts.length > 0) {
            return parts.join(' / ');
          }
        }
      }

      const formatted = formatPriceSegment(cleaned);
      if (formatted) return formatted;
    }
  }

  if (
    typeof priceMinCents === 'number' &&
    Number.isFinite(priceMinCents) &&
    priceMinCents > 0 &&
    priceMinCents <= 50000
  ) {
    return `$${(priceMinCents / 100).toFixed(2)}`;
  }

  return null;
}

/**
 * Infers a `$`..`$$$$` price tier from one or more formatted/raw price strings.
 */
export function inferPriceLevelFromPrices(
  prices: Array<string | null | undefined>,
): PriceLevel {
  const values: number[] = [];
  for (const raw of prices) {
    if (!raw) continue;
    const formatted = formatDishPrice(raw);
    if (!formatted) continue;
    const matches = formatted.matchAll(
      /(?<!-)\$(\d{1,3}(?:\.\d{1,2})?)(?![\d.])/g,
    );
    for (const m of matches) {
      const val = Number.parseFloat(m[1]);
      if (Number.isFinite(val) && val > 0 && val <= 500) {
        values.push(val);
      }
    }
  }
  if (values.length === 0) return null;
  const avg = values.reduce((acc, v) => acc + v, 0) / values.length;
  if (avg <= 14) return '$';
  if (avg <= 28) return '$$';
  if (avg <= 55) return '$$$';
  return '$$$$';
}

const PRICE_LEVEL_RANK: Record<Exclude<PriceLevel, null>, number> = {
  $: 1,
  $$: 2,
  $$$: 3,
  $$$$: 4,
};

const SIDE_ADDON_OR_UNIT_PRICE_REGEX =
  /\b(?:add(?:-|\s)?on|extra|side(?:\s+of)?|topping|modifier|upgrade|sauce|dressing|drink|soda|coke|sprite|tea|coffee|juice|shake|beer|wine|egg\s*rolls?|spring\s*rolls?|dumplings?|gyoza|wings?|each|pcs?|pieces?|per\s*(?:lb|pound|piece|roll)|\/\s*(?:lb|pound|each|pc))\b/i;

const MAIN_ENTREE_REGEX =
  /\b(?:pho|bun|soup|sup|noodle(?:\s+soup)?|ramen|udon|hu\s*tieu|banh\s*canh|chow\s*(?:fun|mein)|pad\s*thai|khao\s*soi|curry|rice\s*plate|com(?:\s*(?:tam|dia|suon))?|biryani|steak|pasta|pizza|burger|burrito|bowl)\b/i;

const PARTY_OR_TRAY_REGEX =
  /\b(?:party|tray|platter|family(?:\s*size)?|catering|serves\s+\d+)\b/i;

const MAIN_ENTREE_MIN_USD = 6;

function foldDishNameForPriceCheck(name: string | null | undefined): string {
  return cleanCardText(name)
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Extracts USD amounts from a formatted or raw dish price string.
 */
export function extractUsdPriceAmounts(
  price: string | null | undefined,
): number[] {
  if (!price) return [];
  const formatted = formatDishPrice(price) ?? price;
  const values: number[] = [];
  const matches = formatted.matchAll(
    /(?<!-)\$(\d{1,3}(?:\.\d{1,2})?)(?![\d.])/g,
  );
  for (const m of matches) {
    const val = Number.parseFloat(m[1]);
    if (Number.isFinite(val) && val > 0 && val <= 500) {
      values.push(val);
    }
  }
  return values;
}

function isPlausibleAmountForDish(dishName: string, amount: number): boolean {
  if (!Number.isFinite(amount) || amount <= 0 || amount > 500) return false;
  const folded = foldDishNameForPriceCheck(dishName);
  if (!folded) return true;
  // Per-piece, add-on, drink, and unit-priced items can legitimately be $1–$3.
  if (SIDE_ADDON_OR_UNIT_PRICE_REGEX.test(folded)) return true;
  if (PARTY_OR_TRAY_REGEX.test(folded)) return amount >= 8;
  // A bowl of pho / bun / soup at $2 is almost always an add-on, size delta,
  // or menu-number parse — not the plated dish price.
  if (MAIN_ENTREE_REGEX.test(folded) && amount < MAIN_ENTREE_MIN_USD) {
    return false;
  }
  return true;
}

function formatUsdAmount(amount: number): string {
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

/**
 * Drops dish prices that are implausible for the named item (e.g. "Bun Rieu Soup"
 * at $2) while keeping genuine cheap sides, drinks, and unit prices.
 */
function sanitizeFormattedPriceForDish(
  dishName: string | null | undefined,
  formatted: string,
): string | null {
  const amounts = extractUsdPriceAmounts(formatted);
  if (amounts.length === 0) return formatted;
  const kept = amounts.filter((amount) =>
    isPlausibleAmountForDish(dishName ?? '', amount),
  );
  if (kept.length === 0) return null;
  if (kept.length === amounts.length) return formatted;
  return kept.map(formatUsdAmount).join(' / ');
}

export function sanitizeDishPrice(
  dishName: string | null | undefined,
  priceRaw: string | null | undefined,
  priceMinCents?: number | null,
): string | null {
  const fromRaw = formatDishPrice(priceRaw, null);
  if (fromRaw) {
    const sanitized = sanitizeFormattedPriceForDish(dishName, fromRaw);
    if (sanitized) return sanitized;
  }
  const fromCents = formatDishPrice(null, priceMinCents);
  if (!fromCents) return null;
  return sanitizeFormattedPriceForDish(dishName, fromCents);
}

/**
 * Raises a restaurant `$` tier when the dish prices shown on the card imply a
 * more expensive tier. Never lowers a Places/Google tier based on a cheap side.
 */
export function reconcilePriceLevelWithShownPrices(
  current: PriceLevel,
  prices: Array<string | null | undefined>,
): PriceLevel {
  const inferred = inferPriceLevelFromPrices(prices);
  if (!inferred) return current;
  if (!current) return inferred;
  return PRICE_LEVEL_RANK[inferred] > PRICE_LEVEL_RANK[current]
    ? inferred
    : current;
}

export function collectShownDishPrices(input: {
  evidencePrice?: string | null;
  matchedDishes?: Array<{ price?: string | null }> | null;
}): Array<string | null | undefined> {
  const prices: Array<string | null | undefined> = [input.evidencePrice];
  for (const dish of input.matchedDishes ?? []) {
    prices.push(dish.price);
  }
  return prices;
}

// Strictly linear single-tier price pattern (zero nested quantifiers, disjoint `:` vs space)
const SINGLE_PRICE_TIER_REGEX =
  /^(?:(?:S|M|L|XL|Sm|Md|Lg|Small|Medium|Large|Reg|Regular|Half|Full)(?:\s*:\s*|\s+))?(?:US\$\s*|USD\s*\$?\s*|\$+\s*)?(\d{1,3}(?:\.\d{1,2})?)\+?(?:\s*[-–—]\s*(?:US\$\s*|USD\s*\$?\s*|\$+\s*)?(\d{1,3}(?:\.\d{1,2})?)\+?)?(?:\s*USD)?$/i;

function isSinglePriceTier(tier: string): boolean {
  const m = tier.trim().match(SINGLE_PRICE_TIER_REGEX);
  if (!m) return false;
  if (!isPlausiblePriceNumber(m[1])) return false;
  if (m[2] !== undefined && !isPlausiblePriceNumber(m[2])) return false;
  return true;
}

function isStandalonePriceSegment(segment: string): boolean {
  const s = segment.trim();
  if (!s || NON_PRICE_LABELS_REGEX.test(s) || ZERO_OR_NEGATIVE_PRICE_REGEX.test(s)) {
    return false;
  }
  const tiers = splitTierSlash(s);
  if (tiers.length === 0) return false;
  for (const tier of tiers) {
    if (!tier || !isSinglePriceTier(tier)) {
      return false;
    }
  }
  return true;
}

const STANDALONE_MENU_CODE_REGEX =
  /^(?:#\s*[A-Za-z]?\d{1,3}[A-Za-z]?|[A-Za-z]\d{1,3}[A-Za-z]?)[.)\-:]?$/;

function stripLeadingMenuCode(title: string): string {
  // Strips OCR/menu item codes like "#32 ", "#38. ", "#40) ", "A14. ", "B12 - "
  // while NEVER touching dish names like "3 Cup Chicken" or "1000 Year Egg".
  const stripped = title
    .replace(
      /^\s*(?:#\s*[A-Za-z]?\d{1,3}[A-Za-z]?(?:\s*[.)\-:]|\s+)|[A-Za-z]\d{1,3}[A-Za-z]?\s*[.)\-:]\s+|\d{1,3}\s*[.)]\s+)/,
      '',
    )
    .trim();
  if (stripped.length >= 2 && /\p{L}/u.test(stripped)) {
    return stripped;
  }
  return title;
}

/**
 * Cleans a raw dish title (entities, mojibake, pipe-delimited OCR table rows,
 * leading menu item codes) and extracts any trailing inline or pipe-column price.
 */
export function extractTrailingPriceFromTitle(
  rawName: string | null | undefined,
): { title: string; extractedPrice: string | null } {
  const cleaned = cleanCardText(rawName);
  if (!cleaned) {
    return { title: '', extractedPrice: null };
  }

  let extractedPrice: string | null = null;
  let working = cleaned;

  // 1. Repair pipe-delimited OCR table rows (e.g. "#32 Hũ Tiêu Tôm | Hue-style Spicy Beef Noodle Soup | 18",
  //    "Phở Tái | 11.50 | 14.50", "Phở Tái | S 11.50 | L 14.50", "#12 | Bún Riêu | 16.95")
  if (working.includes('|')) {
    const rawParts = working
      .split('|')
      .map((p) => cleanCardText(p))
      .filter(Boolean);

    // Collect ALL trailing standalone price columns in left-to-right order
    const trailingPrices: string[] = [];
    while (rawParts.length > 1 && isStandalonePriceSegment(rawParts[rawParts.length - 1])) {
      const priceCol = rawParts.pop()!;
      const formatted = formatDishPrice(priceCol);
      if (formatted) {
        trailingPrices.unshift(formatted);
      }
    }
    if (trailingPrices.length > 0 && !extractedPrice) {
      extractedPrice = trailingPrices.join(' / ');
    }

    // Drop standalone leading menu-code column (e.g. "#12 | Bún Riêu | 16.95")
    if (rawParts.length > 1 && STANDALONE_MENU_CODE_REGEX.test(rawParts[0])) {
      rawParts.shift();
    }

    // Deduplicate identical pipe segments and strip leading menu code on the first segment
    const dedupedParts: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawParts.length; i++) {
      const part = i === 0 ? stripLeadingMenuCode(rawParts[i]) : rawParts[i];
      const key = normalizeDishKey(part);
      if (part && (!key || !seen.has(key))) {
        if (key) seen.add(key);
        dedupedParts.push(part);
      }
    }
    working = dedupedParts.join(' — ');
  } else {
    working = stripLeadingMenuCode(working);
  }

  // 2. Strip trailing inline parenthesized price:
  //    "Phở Đặc Biệt ($15.95)", "Bún Bò Huế (14.95)", "Bún Bò Huế ($14.5)", "Pho Tai (S 11.50 / L 14.50)"
  //    Guard bare integer counts & piece-count ranges like "Spring Rolls (2)" / "Spring Rolls (2-3)"
  //    by requiring `$`/`USD`/`.`/`/` inside parens.
  const parenMatch = working.match(/\s*\(([^()]+)\)\s*$/);
  if (parenMatch && parenMatch.index !== undefined) {
    const inner = parenMatch[1].trim();
    const hasPriceSignal = /\$|\bUSD\b|\.|\//i.test(inner);
    if (hasPriceSignal && isStandalonePriceSegment(inner)) {
      const candidateTitle = working.slice(0, parenMatch.index).trim();
      if (candidateTitle.length >= 2) {
        working = candidateTitle;
        if (!extractedPrice) {
          extractedPrice = formatDishPrice(inner);
        }
      }
    }
  }

  // 3. Strip trailing multi-tier slash price (linear O(N) scan):
  //    "Pho Tai S 11.50 / L 14.50", "Pho Tai $11.50 / $14.50", "Pho Tai S $11.50 / L $14.50"
  if (working.includes('/')) {
    const slashParts = splitTierSlash(working);
    if (slashParts.length >= 2) {
      const tailTiers: string[] = [];
      while (
        slashParts.length >= 2 &&
        isSinglePriceTier(slashParts[slashParts.length - 1])
      ) {
        tailTiers.unshift(slashParts.pop()!);
      }
      if (tailTiers.length > 0) {
        const head = slashParts.join(' / ');
        const headTierMatch = head.match(
          /(?:\s*[-–—:•]\s*|\s+)((?:(?:S|M|L|XL|Sm|Md|Lg|Small|Medium|Large|Reg|Regular|Half|Full)(?:\s*:\s*|\s+)(?:US\$\s*|USD\s*\$?\s*|\$+\s*)?\d{1,3}(?:\.\d{1,2})?\+?|(?:US\$\s*|USD\s*\$?\s*|\$+\s*)\d{1,3}(?:\.\d{1,2})?\+?|\d{1,3}\.\d{1,2}\+?))$/i,
        );
        if (
          headTierMatch &&
          headTierMatch.index !== undefined &&
          isSinglePriceTier(headTierMatch[1])
        ) {
          const candidateTitle = head.slice(0, headTierMatch.index).trim();
          if (candidateTitle.length >= 2) {
            working = candidateTitle;
            if (!extractedPrice) {
              extractedPrice = formatDishPrice(
                [headTierMatch[1], ...tailTiers].join(' / '),
              );
            }
          }
        }
      }
    }
  }

  // 4. Strip trailing inline `$` price or single-tier `$` range:
  //    "Bún Bò Huế - $10.00", "Phở Đặc Biệt $15.95", "Pho Tai $12.5", "Pho Tai $18+"
  const inlineDollarMatch = working.match(
    /(?:\s*[-–—:•]\s*|\s+)((?:(?:S|M|L|XL|Sm|Md|Lg|Small|Medium|Large|Reg|Regular|Half|Full)(?:\s*:\s*|\s+))?(?:US\$\s*|USD\s*\$?\s*|\$+\s*)\d{1,3}(?:\.\d{1,2})?\+?(?:\s*[-–—]\s*(?:US\$\s*|USD\s*\$?\s*|\$+\s*)?\d{1,3}(?:\.\d{1,2})?\+?)?(?:\s*USD)?)\s*$/i,
  );
  if (inlineDollarMatch && inlineDollarMatch.index !== undefined) {
    const candidateTitle = working.slice(0, inlineDollarMatch.index).trim();
    if (candidateTitle.length >= 2 && isSinglePriceTier(inlineDollarMatch[1])) {
      working = candidateTitle;
      if (!extractedPrice) {
        extractedPrice = formatDishPrice(inlineDollarMatch[1]);
      }
    }
  }

  // 5. Strip trailing separator + decimal price without `$`: "Bún Bò Huế - 10.00", "Bún Bò Huế - 14.5"
  const inlineDecimalMatch = working.match(
    /\s*[-–—:•]\s*(\d{1,3}\.\d{1,2}(?:\s*[-–—]\s*\d{1,3}\.\d{1,2})?)\s*$/,
  );
  if (inlineDecimalMatch && inlineDecimalMatch.index !== undefined) {
    const candidateTitle = working.slice(0, inlineDecimalMatch.index).trim();
    if (candidateTitle.length >= 2 && isSinglePriceTier(inlineDecimalMatch[1])) {
      working = candidateTitle;
      if (!extractedPrice) {
        extractedPrice = formatDishPrice(inlineDecimalMatch[1]);
      }
    }
  }

  working = cleanCardText(working);
  return { title: working || cleaned, extractedPrice };
}

/**
 * Cleans a raw dish title (entities, mojibake, pipe-table debris, leading menu
 * codes, and redundant trailing inline prices).
 */
export function cleanDishTitle(
  rawName: string | null | undefined,
  existingPrice?: string | null,
): string {
  const { title } = extractTrailingPriceFromTitle(rawName);
  if (!title) return '';

  // If a separate price already exists and matches a bare trailing integer after a separator
  // (e.g. "Pho Tai - 18" with existingPrice "$18"), strip that duplicate suffix too.
  if (existingPrice) {
    const formattedExisting = formatDishPrice(existingPrice);
    const numMatch = formattedExisting?.match(/^\$(\d{1,3})(?:\.00)?$/);
    if (numMatch) {
      const bareInt = numMatch[1];
      const dupSuffix = new RegExp(`\\s*[-–—:•]\\s*${bareInt}\\s*$`);
      const stripped = title.replace(dupSuffix, '').trim();
      if (stripped.length >= 2) return stripped;
    }
  }

  return title;
}

/**
 * Convenience helper that cleans both dish title and price together, recovering
 * a trailing inline/pipe price when `existingPrice` is missing and falling back
 * to `priceMinCents`.
 */
export function cleanDishTitleAndPrice(
  rawName: string | null | undefined,
  existingPrice?: string | null,
  priceMinCents?: number | null,
): { title: string; price: string | null } {
  const { title: extractedTitle, extractedPrice } =
    extractTrailingPriceFromTitle(rawName);
  const titleForCheck =
    extractedTitle || cleanCardText(rawName) || String(rawName ?? '');
  // Prefer the first plausible source so a parsed $2 add-on does not block a
  // real trailing/menu price or price_min_cents fallback.
  const price =
    sanitizeDishPrice(titleForCheck, existingPrice, null) ??
    sanitizeDishPrice(titleForCheck, extractedPrice, null) ??
    sanitizeDishPrice(titleForCheck, null, priceMinCents);
  const title = cleanDishTitle(rawName, price) || extractedTitle;
  return { title, price };
}

/**
 * Sanitizes a menu description or proof snippet and truncates cleanly at a word
 * boundary with `…` when longer than `maxLen` (default 190 chars), never
 * splitting UTF-16 surrogate pairs.
 */
export function cleanProofSnippet(
  text: string | null | undefined,
  maxLen = 190,
): string | null {
  const cleaned = cleanCardText(text);
  if (!cleaned) return null;
  if (maxLen <= 1 || cleaned.length <= maxLen) return cleaned;

  const limit = maxLen - 1;
  let slice = cleaned.slice(0, limit);
  if (slice.length > 0) {
    const lastCode = slice.charCodeAt(slice.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      slice = slice.slice(0, -1);
    }
  }
  const lastSpace = slice.lastIndexOf(' ');
  const cut =
    lastSpace >= Math.floor(limit * 0.6) ? slice.slice(0, lastSpace) : slice;
  const trimmed = cut.replace(/[,;:\-–—•|(\s]+$/, '').trim();
  return trimmed ? `${trimmed}…` : `${slice.trim()}…`;
}

/**
 * Normalizes a dish title to an accent-folded comparison key for deduplication
 * (strips menu numbers, trailing inline prices, diacritics, and punctuation).
 */
export function normalizeDishKey(text: string | null | undefined): string {
  const title = cleanDishTitle(text);
  if (!title) return '';
  return title
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ============================================================================
// Physical Venue Identity & Deduplication
// ============================================================================

export interface VenueIdentity {
  placeId?: string | null;
  externalId?: string | null;
  name: string;
  address?: string | null;
  city?: string | null;
  phone?: string | null;
  lat?: number | null;
  lng?: number | null;
}

const EARTH_RADIUS_MILES = 3958.7613;

function haversineMilesLocal(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_MILES * c;
}

function hasValidCoords(v: VenueIdentity): v is VenueIdentity & { lat: number; lng: number } {
  return (
    typeof v.lat === 'number' &&
    typeof v.lng === 'number' &&
    Number.isFinite(v.lat) &&
    Number.isFinite(v.lng) &&
    !(v.lat === 0 && v.lng === 0)
  );
}

function normalizePhone10(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    digits = digits.slice(1);
  }
  if (digits.length !== 10) return null;
  if (/^(\d)\1{9}$/.test(digits)) return null;
  return digits;
}

const LEGAL_STOP_TOKENS = new Set(['llc', 'inc', 'corp', 'co', 'ltd']);

const GENERIC_VENUE_TOKENS = new Set([
  'restaurant',
  'cafe',
  'kitchen',
  'grill',
  'bar',
  'house',
  'bistro',
  'diner',
  'eatery',
  'express',
  'palace',
  'garden',
  'spot',
  'place',
  'shop',
  'store',
  'market',
  'deli',
  'bakery',
  'buffet',
  'lounge',
  'pub',
  'tavern',
  'sushi',
  'ramen',
  'pho',
  'noodle',
  'noodles',
  'taco',
  'tacos',
  'taqueria',
  'pizza',
  'pizzeria',
  'burger',
  'burgers',
  'bbq',
  'seafood',
  'steakhouse',
  'tea',
  'coffee',
  'thai',
  'chinese',
  'japanese',
  'korean',
  'vietnamese',
  'mexican',
  'indian',
  'italian',
  'asian',
  'american',
  'vegetarian',
  'vegan',
  'food',
  'cuisine',
  'the',
  'and',
]);

function normalizeVenueNameTokens(name: string): {
  norm: string;
  tokens: Set<string>;
  numbers: Set<string>;
} {
  const folded = cleanCardText(name)
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]s\b/g, 's')
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!folded) {
    return { norm: '', tokens: new Set(), numbers: new Set() };
  }

  const rawTokens = folded.split(' ').filter(Boolean);
  const filtered = rawTokens.filter(
    (t) => (t.length >= 2 || /^\d+$/.test(t)) && !LEGAL_STOP_TOKENS.has(t),
  );
  const effectiveTokens = filtered.length > 0 ? filtered : rawTokens;
  const numbers = new Set(effectiveTokens.filter((t) => /^\d+$/.test(t)));

  return {
    norm: effectiveTokens.join(' '),
    tokens: new Set(effectiveTokens),
    numbers,
  };
}

function computeVenueNameOverlap(aName: string, bName: string): {
  exact: boolean;
  overlap: number;
  distinctiveOverlap: number;
  conflictingNumbers: boolean;
  minTokenCount: number;
  hasDistinctiveSharedToken: boolean;
} {
  const a = normalizeVenueNameTokens(aName);
  const b = normalizeVenueNameTokens(bName);
  if (!a.norm || !b.norm) {
    return {
      exact: false,
      overlap: 0,
      distinctiveOverlap: 0,
      conflictingNumbers: false,
      minTokenCount: 0,
      hasDistinctiveSharedToken: false,
    };
  }
  if (a.norm === b.norm) {
    return {
      exact: true,
      overlap: 1,
      distinctiveOverlap: 1,
      conflictingNumbers: false,
      minTokenCount: Math.min(a.tokens.size, b.tokens.size),
      hasDistinctiveSharedToken: true,
    };
  }

  // If both names contain explicit numeric identifiers (e.g. "Pho 90" vs "Pho 99",
  // "Closed Spot 1" vs "Closed Spot 2") with zero numeric overlap, they are distinct spots.
  let conflictingNumbers = false;
  if (a.numbers.size > 0 && b.numbers.size > 0) {
    let sharedNum = false;
    for (const n of a.numbers) {
      if (b.numbers.has(n)) {
        sharedNum = true;
        break;
      }
    }
    if (!sharedNum) {
      conflictingNumbers = true;
    }
  }

  let inter = 0;
  let distinctiveInter = 0;
  let distinctiveCountA = 0;
  let distinctiveCountB = 0;

  for (const t of a.tokens) {
    const isDistinctive = !GENERIC_VENUE_TOKENS.has(t);
    if (isDistinctive) distinctiveCountA++;
    if (b.tokens.has(t)) {
      inter++;
      if (isDistinctive) {
        distinctiveInter++;
      }
    }
  }
  for (const t of b.tokens) {
    if (!GENERIC_VENUE_TOKENS.has(t)) distinctiveCountB++;
  }

  const union = a.tokens.size + b.tokens.size - inter;
  const overlap = union === 0 ? 0 : inter / union;

  const distinctiveUnion =
    distinctiveCountA + distinctiveCountB - distinctiveInter;
  const distinctiveOverlap =
    distinctiveUnion === 0 ? 0 : distinctiveInter / distinctiveUnion;

  return {
    exact: false,
    overlap,
    distinctiveOverlap,
    conflictingNumbers,
    minTokenCount: Math.min(a.tokens.size, b.tokens.size),
    hasDistinctiveSharedToken: distinctiveInter > 0,
  };
}

const STREET_ABBREV: Record<string, string> = {
  road: 'rd',
  street: 'st',
  avenue: 'ave',
  boulevard: 'blvd',
  expressway: 'expy',
  drive: 'dr',
  lane: 'ln',
  court: 'ct',
  way: 'way',
  parkway: 'pkwy',
  place: 'pl',
  circle: 'cir',
  highway: 'hwy',
  terrace: 'ter',
  trail: 'trl',
  north: 'n',
  south: 's',
  east: 'e',
  west: 'w',
};

const STREET_SUFFIXES = new Set([
  'rd',
  'st',
  'ave',
  'blvd',
  'expy',
  'dr',
  'ln',
  'ct',
  'way',
  'pkwy',
  'pl',
  'cir',
  'hwy',
  'ter',
  'trl',
]);

function normalizeSuiteValue(raw: string | undefined): string | null {
  if (!raw) return null;
  const normalized = raw
    .toLowerCase()
    .replace(/^#/, '')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
  return normalized || null;
}

function extractNormalizedAddress(
  address: string | null | undefined,
): { streetKey: string; suite: string | null } | null {
  if (!address) return null;
  const cleaned = cleanCardText(address)
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const segments = cleaned.split(',').map((s) => s.trim());
  const firstSegment = segments[0] ?? '';
  if (!firstSegment) return null;

  // Extract explicit suite/unit/# designator from first segment or second comma segment
  const suiteDesignatorRegex =
    /\b(?:ste|suite|unit|apt|apartment|bldg|building|fl|floor|rm|room|space|spc)\.?\s*#?\s*([a-z0-9-]+)|#\s*([a-z0-9-]+)/i;
  let suiteMatch = firstSegment.match(suiteDesignatorRegex);
  if (!suiteMatch && segments[1]) {
    const secondMatch = segments[1].match(
      /^(?:(?:ste|suite|unit|apt|apartment|bldg|building|fl|floor|rm|room|space|spc)\.?\s*#?\s*([a-z0-9-]+)|#\s*([a-z0-9-]+))\b/i,
    );
    if (secondMatch) {
      suiteMatch = secondMatch;
    }
  }
  const suite = normalizeSuiteValue(suiteMatch?.[1] ?? suiteMatch?.[2]);

  // Strip suite / unit / apt / # designators for streetKey matching
  const withoutSuite = firstSegment
    .replace(
      /\b(?:ste|suite|unit|apt|apartment|bldg|building|fl|floor|rm|room|space|spc)\b.*$/i,
      '',
    )
    .replace(/#\s*[a-z0-9-]+.*$/i, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = withoutSuite
    .split(' ')
    .filter(Boolean)
    .map((t) => STREET_ABBREV[t] ?? t);

  if (tokens.length < 2 || !/^\d+[a-z]?$/.test(tokens[0])) {
    return null;
  }

  const streetNum = tokens[0].replace(/[a-z]+$/, '');
  // Drop trailing street type suffix so "Story Rd" and "Story" match consistently
  const rest = tokens.slice(1);
  if (rest.length > 1 && STREET_SUFFIXES.has(rest[rest.length - 1])) {
    rest.pop();
  }
  if (rest.length === 0) return null;

  return {
    streetKey: `${streetNum} ${rest.join(' ')}`,
    suite,
  };
}

/**
 * Determines whether two restaurant entries represent the same physical venue:
 * 1. Exact non-empty `placeId`, OR
 * 2. Exact non-empty `externalId`, OR
 * 3. Same normalized 10-digit phone within 0.25 mi (or if coordinates missing), OR
 * 4. Tight proximity (<= 0.08 mi) AND (exact normalized name, OR high full & distinctive
 *    name overlap >= 0.65, OR same normalized street without conflicting suite numbers
 *    and distinctive name overlap >= 0.5), while guarding against strip-mall neighbors,
 *    generic-token inflation, and distinct numbered branches.
 */
export function areSamePhysicalVenue(
  a: VenueIdentity,
  b: VenueIdentity,
): boolean {
  const pidA = a.placeId?.trim();
  const pidB = b.placeId?.trim();
  if (pidA && pidB && pidA === pidB) {
    return true;
  }

  const extA = a.externalId?.trim();
  const extB = b.externalId?.trim();
  if (extA && extB && extA === extB) {
    return true;
  }

  const bothHaveCoords = hasValidCoords(a) && hasValidCoords(b);
  const distMiles = bothHaveCoords
    ? haversineMilesLocal(a.lat, a.lng, b.lat, b.lng)
    : null;

  const phoneA = normalizePhone10(a.phone);
  const phoneB = normalizePhone10(b.phone);
  if (phoneA && phoneB && phoneA === phoneB) {
    if (distMiles === null || distMiles <= 0.25) {
      return true;
    }
  }

  if (distMiles === null || distMiles > 0.08) {
    return false;
  }

  const nameMatch = computeVenueNameOverlap(a.name, b.name);
  if (nameMatch.conflictingNumbers) {
    return false;
  }

  if (nameMatch.exact) {
    return true;
  }

  // Non-exact name matches must share at least one distinctive (non-generic) token
  // so generic filler words ("Chinese Seafood Restaurant", "Indian Vegetarian Cuisine")
  // never drive false-positive merges.
  if (!nameMatch.hasDistinctiveSharedToken) {
    return false;
  }

  const addrA = extractNormalizedAddress(a.address);
  const addrB = extractNormalizedAddress(b.address);
  const sameStreetKey = Boolean(
    addrA && addrB && addrA.streetKey === addrB.streetKey,
  );
  const suitesConflict = Boolean(
    sameStreetKey &&
      addrA?.suite &&
      addrB?.suite &&
      addrA.suite !== addrB.suite,
  );

  // Explicitly conflicting suite/unit numbers at the same strip-mall address
  // (e.g. Suite 100 vs Suite 200) must not merge on fuzzy name similarity.
  if (suitesConflict) {
    return false;
  }

  const sameStreet = sameStreetKey && !suitesConflict;

  // Guard short names (<= 2 tokens, e.g. "Sushi Bar" vs "Kura Revolving Sushi Bar")
  if (nameMatch.minTokenCount <= 2) {
    if (nameMatch.overlap >= 0.75 && nameMatch.distinctiveOverlap >= 0.65) {
      return true;
    }
    return (
      sameStreet &&
      nameMatch.overlap >= 0.5 &&
      nameMatch.distinctiveOverlap >= 0.5
    );
  }

  if (
    sameStreet &&
    nameMatch.overlap >= 0.45 &&
    nameMatch.distinctiveOverlap >= 0.5
  ) {
    return true;
  }

  return nameMatch.overlap >= 0.65 && nameMatch.distinctiveOverlap >= 0.65;
}

const TIER_RANK: Record<EvidenceTier, number> = {
  confirmed_menu: 0,
  mentioned: 1,
  similar_dish: 2,
  cuisine_only: 3,
};

function isLocalPlaceholderPlaceId(placeId: string): boolean {
  return placeId.startsWith('local:');
}

function hydrationRichnessScore(r: VerifiedRestaurant): number {
  let score = 0;
  if (!isLocalPlaceholderPlaceId(r.placeId)) score += 4;
  if (r.rating !== null) score += 2;
  if (r.ratingCount > 0) score += 1;
  if (r.isOpenNow !== null || r.todayHours !== null) score += 1;
  if (r.websiteUri) score += 1;
  if (r.priceLevel !== null) score += 1;
  if (r.evidence.price) score += 1;
  return score;
}

function mergeMatchedDishes(
  primary: MatchedMenuDish[] | undefined,
  secondary: MatchedMenuDish[] | undefined,
  maxDishes = 3,
): MatchedMenuDish[] | undefined {
  const listA = primary ?? [];
  const listB = secondary ?? [];
  if (listA.length === 0 && listB.length === 0) return primary;

  const merged: MatchedMenuDish[] = [];
  const seenIndex = new Map<string, number>();

  for (const dish of [...listA, ...listB]) {
    const cleaned = cleanDishTitleAndPrice(dish.name, dish.price);
    const cleanedName = cleaned.title || cleanCardText(dish.name) || dish.name;
    const cleanedCanonical =
      cleanCardText(dish.canonicalName) || cleanedName || dish.canonicalName;
    const key =
      normalizeDishKey(cleanedName) ||
      normalizeDishKey(cleanedCanonical) ||
      cleanedName.trim().toLowerCase();
    if (!key) continue;

    const existingIdx = seenIndex.get(key);
    if (existingIdx !== undefined) {
      const existing = merged[existingIdx];
      if (!existing.price && cleaned.price) {
        merged[existingIdx] = { ...existing, price: cleaned.price };
      }
      continue;
    }

    if (merged.length >= maxDishes) continue;

    seenIndex.set(key, merged.length);
    merged.push({
      ...dish,
      name: cleanedName,
      canonicalName: cleanedCanonical,
      price: cleaned.price,
    });
  }

  return merged;
}

/**
 * Selects the preferred record when two `VerifiedRestaurant` entries represent
 * the same physical venue, preferring higher evidence tier, then hydrated Google
 * Place IDs (`ChIJ...`) over `local:*`, then richer metadata, while merging up
 * to 3 unique `matchedDishes` and backfilling missing nullable fields.
 */
export function pickPreferredRestaurant(
  existing: VerifiedRestaurant,
  candidate: VerifiedRestaurant,
): {
  winner: VerifiedRestaurant;
  loser: VerifiedRestaurant;
  merged: VerifiedRestaurant;
} {
  const tierDiff =
    TIER_RANK[existing.evidence.tier] - TIER_RANK[candidate.evidence.tier];

  let candidateWins = false;
  if (tierDiff > 0) {
    candidateWins = true;
  } else if (tierDiff === 0) {
    const existingLocal = isLocalPlaceholderPlaceId(existing.placeId);
    const candidateLocal = isLocalPlaceholderPlaceId(candidate.placeId);
    if (existingLocal && !candidateLocal) {
      candidateWins = true;
    } else if (existingLocal === candidateLocal) {
      if (hydrationRichnessScore(candidate) > hydrationRichnessScore(existing)) {
        candidateWins = true;
      }
    }
  }

  const winner = candidateWins ? candidate : existing;
  const loser = candidateWins ? existing : candidate;

  const sameTier = winner.evidence.tier === loser.evidence.tier;
  const mergedDishes = sameTier
    ? mergeMatchedDishes(winner.matchedDishes, loser.matchedDishes, 3)
    : winner.matchedDishes && winner.matchedDishes.length > 0
      ? mergeMatchedDishes(winner.matchedDishes, undefined, 3)
      : undefined;

  const mergedEvidencePriceRaw =
    winner.evidence.price ?? (sameTier ? loser.evidence.price : null);
  const mergedEvidence = {
    ...winner.evidence,
    price: cleanDishTitleAndPrice(
      winner.evidence.matchedItemName,
      mergedEvidencePriceRaw,
    ).price,
    snippet: winner.evidence.snippet ?? (sameTier ? loser.evidence.snippet : null),
    modifierMatch:
      winner.evidence.modifierMatch || (sameTier && loser.evidence.modifierMatch),
  };

  const mergedPriceLevel = reconcilePriceLevelWithShownPrices(
    winner.priceLevel ?? loser.priceLevel,
    collectShownDishPrices({
      evidencePrice: mergedEvidence.price,
      matchedDishes: mergedDishes,
    }),
  );

  const merged: VerifiedRestaurant = {
    ...winner,
    address: winner.address || loser.address,
    city: winner.city || loser.city,
    rating: winner.rating ?? loser.rating,
    ratingCount: winner.rating !== null ? winner.ratingCount : loser.ratingCount,
    priceLevel: mergedPriceLevel,
    isOpenNow: winner.isOpenNow ?? loser.isOpenNow,
    todayHours: winner.todayHours ?? loser.todayHours,
    websiteUri: winner.websiteUri ?? loser.websiteUri,
    evidence: mergedEvidence,
    ...(mergedDishes ? { matchedDishes: mergedDishes } : {}),
  };

  return { winner, loser, merged };
}

/**
 * Deduplicates a list of `VerifiedRestaurant` records by physical venue identity,
 * preserving first-seen order while upgrading to the higher-tier / hydrated record
 * and merging up to 3 unique `matchedDishes`.
 */
export function deduplicateRestaurants(
  list: VerifiedRestaurant[],
): VerifiedRestaurant[] {
  const kept: VerifiedRestaurant[] = [];

  for (const candidate of list) {
    const matchIdx = kept.findIndex((existing) =>
      areSamePhysicalVenue(existing, candidate),
    );
    if (matchIdx === -1) {
      kept.push(candidate);
      continue;
    }
    const { merged } = pickPreferredRestaurant(kept[matchIdx], candidate);
    kept[matchIdx] = merged;
  }

  return kept;
}
