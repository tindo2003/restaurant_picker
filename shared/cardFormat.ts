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
  oacute: 'ó',
  ograve: 'ò',
  ocirc: 'ô',
  uacute: 'ú',
  ugrave: 'ù',
  uuml: 'ü',
  ntilde: 'ñ',
  ccedil: 'ç',
  Eacute: 'É',
  Agrave: 'À',
  Ocirc: 'Ô',
  Ntilde: 'Ñ',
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
  [/Ã©/g, 'é'],
  [/Ã¨/g, 'è'],
  [/Ã[\u00a0 ]/g, 'à'],
  [/Ã¡/g, 'á'],
  [/Ã¢/g, 'â'],
  [/Ã£/g, 'ã'],
  [/Ã¤/g, 'ä'],
  [/Ãª/g, 'ê'],
  [/Ã«/g, 'ë'],
  [/Ã­/g, 'í'],
  [/Ã®/g, 'î'],
  [/Ã¯/g, 'ï'],
  [/Ã´/g, 'ô'],
  [/Ã³/g, 'ó'],
  [/Ã¶/g, 'ö'],
  [/Ãº/g, 'ú'],
  [/Ã¹/g, 'ù'],
  [/Ã»/g, 'û'],
  [/Ã¼/g, 'ü'],
  [/Ã±/g, 'ñ'],
  [/Ã§/g, 'ç'],
  [/Ã‰/g, 'É'],
  [/Ã€/g, 'À'],
  [/Â[\u00a0 ]/g, ' '],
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
    /&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z][a-zA-Z0-9]{1,12}));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (named) {
        return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, named)
          ? NAMED_HTML_ENTITIES[named]
          : match;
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
 * Decodes HTML entities (up to 2 passes for double-encoded `&amp;amp;`), repairs
 * verified Vietnamese/PDF/Windows-1252 mojibake & typographic ligatures, strips
 * replacement/zero-width/control characters, collapses broken whitespace, and
 * trims dangling edge separators.
 */
export function cleanCardText(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = String(raw);

  // Decode HTML entities safely up to 2 passes (handles &amp;amp;, &amp;#39;, etc.)
  for (let pass = 0; pass < 2; pass++) {
    const decoded = decodeHtmlEntitiesOnce(text);
    if (decoded === text) break;
    text = decoded;
  }

  // Repair Vietnamese PDF font corruption where word-internal `‰` (U+2030) replaced `ă`/`Ă`
  // (e.g., "súp m‰ng tây" -> "súp măng tây"), while leaving numeric per-mille ("5‰") untouched.
  text = text
    .replace(/(?<=\p{Lu})‰(?=\p{Lu})/gu, 'Ă')
    .replace(/(?<=\p{L})‰(?=\p{L})/gu, 'ă');

  // Repair verified Windows-1252 UTF-8 mojibake & typographic ligatures
  for (const [pattern, replacement] of MOJIBAKE_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }

  // Strip replacement char, zero-width chars, soft hyphens, and C0/C1 control chars
  text = text
    .replace(/\uFFFD/g, '')
    .replace(/[\u200B-\u200D\uFEFF\u2060\u00AD]/g, '')
    .replace(/[\r\n\t\u00A0\u2009\u202F]+/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');

  // Collapse whitespace & repeated bullet/pipe separators
  text = text
    .replace(/\s+/g, ' ')
    .replace(/(?:\s*[•·]\s*){2,}/g, ' • ')
    .trim();

  // Trim dangling leading/trailing separators without disturbing valid titles or #numbers
  text = text
    .replace(/^(?:[•·|:]\s*|[-–—]\s+)+/, '')
    .replace(/(?:\s*[•·|:]|\s+[-–—])+$/, '')
    .trim();

  return text;
}

const NON_PRICE_LABELS_REGEX =
  /^(?:m\.?\s*\/?\s*p\.?|market\s*price|seasonal(?:\s*price)?|varies|ask\s*server|call\s*for\s*price|tbd|n\/a)$/i;

const NON_PRICE_UNIT_FOLLOW_REGEX =
  /^(?:\s*(?:pcs?|pieces?|oz|fl\.?\s*oz|lbs?|pounds?|g|grams?|kg|ml|l|liters?|people|persons?|pax|guests?|servings?|hrs?|hours?|mins?|minutes?|days?|wks?|weeks?|inch(?:es)?|in\b|"|%|‰|ct|count|packs?|pk|dozen|dz|slices?|rolls?|wings?|dumplings?|skewers?|tacos?|baos?|cups?|bowls?|plates?|shots?|cans?|bottles?|oz\.?)\b|[%‰]|(?:st|nd|rd|th)\b)/i;

const NON_PRICE_PREFIX_REGEX =
  /(?:serves?|for|feeds|party\s*of|#|no\.?|num(?:ber)?|item|table|combo\s*#?)\s*$/i;

function isPlausiblePriceNumber(rawNum: string): boolean {
  const val = Number.parseFloat(rawNum);
  return Number.isFinite(val) && val > 0 && val <= 500;
}

function formatPriceSegment(segment: string): string {
  let s = segment.trim();
  if (!s) return '';

  // Normalize explicit currency markers: US$12.95 / USD 12.95 / $ 12.95 / 12.95 USD
  s = s
    .replace(/(?:\bUSD\s*\$?|\bUS\$)\s*(\d{1,3}(?:\.\d{1,2})?)/gi, '$$$1')
    .replace(/(\d{1,3}(?:\.\d{1,2})?)\s*USD\b/gi, '$$$1')
    .replace(/\$\s+(\d)/g, '$$$1');

  if (NON_PRICE_LABELS_REGEX.test(s)) {
    return s;
  }

  // Handle pure price range segment: "12.95 - 15.95", "$12.95 - $15.95", "12 - 16"
  const pureRange = s.match(
    /^(\$?)(\d{1,3}(?:\.\d{2})?)\s*[-–—]\s*(\$?)(\d{1,3}(?:\.\d{2})?)(\+?)$/,
  );
  if (
    pureRange &&
    isPlausiblePriceNumber(pureRange[2]) &&
    isPlausiblePriceNumber(pureRange[4])
  ) {
    return `$${pureRange[2]} – $${pureRange[4]}${pureRange[5]}`;
  }

  // Handle labeled price range at end of segment: "Small 10.50 - 12.50"
  // Guard against "Serves 2-4" / "For 2-3" / "2-3 people"
  const labeledRange = s.match(
    /^(.*?)(\b|\s)(\$?)(\d{1,3}(?:\.\d{2})?)\s*[-–—]\s*(\$?)(\d{1,3}(?:\.\d{2})?)(\+?)(.*)$/,
  );
  if (labeledRange) {
    const before = `${labeledRange[1]}${labeledRange[2]}`;
    const hasDollar = Boolean(labeledRange[3] || labeledRange[5]);
    const n1 = labeledRange[4];
    const n2 = labeledRange[6];
    const plus = labeledRange[7];
    const after = labeledRange[8];
    const blockedByPrefix = !hasDollar && NON_PRICE_PREFIX_REGEX.test(before);
    const blockedBySuffix =
      !hasDollar &&
      (NON_PRICE_UNIT_FOLLOW_REGEX.test(after) || /^[a-zA-Z]/.test(after));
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

  // Normalize standalone or labeled numeric prices while strictly protecting quantities/units/counts
  return s.replace(
    /(?<![\p{L}\p{N}.$#])(\d{1,3}(?:\.\d{2})?)(\+?)/gu,
    (match, num: string, plus: string, offset: number, full: string) => {
      const before = full.slice(0, offset);
      const after = full.slice(offset + match.length);

      // Immediately adjacent letters (e.g., "3pc", "12oz", "500ml", "1st") -> never a price
      if (/^[a-zA-Z%‰]/.test(after)) return match;
      // Followed by a non-price unit word ("6 pcs", "12 oz", "24 hr", "2-3 people")
      if (NON_PRICE_UNIT_FOLLOW_REGEX.test(after)) return match;
      // Part of a non-price numeric range ("2-3 people", "Serves 2-4")
      if (/^\s*[-–—]\s*\d/.test(after)) return match;
      if (/\d\s*[-–—]\s*$/.test(before)) return match;
      // Preceded by serving/item markers ("Serves 2", "#12", "No. 4", "For 3")
      if (NON_PRICE_PREFIX_REGEX.test(before)) return match;
      // Guard against decimal-only / non-price values (0 or > $500)
      if (!isPlausiblePriceNumber(num)) return match;

      return `$${num}${plus}`;
    },
  );
}

/**
 * Formats a dish price string to guarantee `$` prefixes on bare numeric and
 * multi-tier prices (`"12.95"` -> `"$12.95"`, `"S 11.50 / L 14.50"` -> `"S $11.50 / L $14.50"`,
 * `"12.95 - 15.95"` -> `"$12.95 – $15.95"`), falls back to `priceMinCents` when
 * `priceRaw` is missing/empty, and protects non-price quantities/labels
 * (`"6 pcs"`, `"12 oz"`, `"2-3 people"`, `"#12"`, `"10%"`, `"24 hr"`, `"Market Price"`, `"MP"`).
 */
export function formatDishPrice(
  priceRaw: string | null | undefined,
  priceMinCents?: number | null,
): string | null {
  const cleaned = cleanCardText(priceRaw);

  if (cleaned) {
    // Reject obvious zero placeholders like "0" or "$0.00" (fall back to priceMinCents if valid)
    if (!/^\$?\s*0(?:\.00)?$/.test(cleaned)) {
      if (NON_PRICE_LABELS_REGEX.test(cleaned)) {
        return cleaned;
      }

      // Split multi-tier prices on `/` ONLY when at least one side contains a digit
      // (so "M/P" or "N/A" is preserved untouched).
      if (cleaned.includes('/') && /\d/.test(cleaned)) {
        const parts = cleaned
          .split(/\s*\/\s*/)
          .map((part) => formatPriceSegment(part))
          .filter(Boolean);
        if (parts.length > 0) {
          return parts.join(' / ');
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
    const formatted = formatDishPrice(raw) ?? raw;
    const matches = formatted.matchAll(/\$(\d{1,3}(?:\.\d{2})?)/g);
    for (const m of matches) {
      const val = Number.parseFloat(m[1]);
      if (Number.isFinite(val) && val > 0 && val < 300) {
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

function isStandalonePriceSegment(segment: string): boolean {
  const s = segment.trim();
  if (!s || NON_PRICE_LABELS_REGEX.test(s)) return false;
  // Pure bare/dollar number or range or S/L tier price
  if (
    /^(?:US\$|USD\s*|\$)?\s*\d{1,3}(?:\.\d{2})?\+?(?:\s*[-–—/]\s*(?:US\$|USD\s*|\$)?\s*\d{1,3}(?:\.\d{2})?\+?)*$/i.test(
      s,
    )
  ) {
    const firstNum = s.match(/\d{1,3}(?:\.\d{2})?/);
    return Boolean(firstNum && isPlausiblePriceNumber(firstNum[0]));
  }
  if (
    /^(?:(?:S|M|L|Sm|Md|Lg|Small|Medium|Large|Reg|Regular|Half|Full)\s*:?\s*(?:\$?\d{1,3}(?:\.\d{2})?)(?:\s*\/\s*)?){2,}$/i.test(
      s,
    )
  ) {
    return true;
  }
  return false;
}

function stripLeadingMenuCode(title: string): string {
  // Strips OCR/menu item codes like "#32 ", "#38. ", "#40) ", "A14. ", "B12 - "
  // while NEVER touching dish names like "3 Cup Chicken" or "1000 Year Egg".
  const stripped = title.replace(
    /^\s*(?:#\s*[A-Za-z]?\d{1,3}[A-Za-z]?(?:\s*[.)\-:]|\s+)|[A-Za-z]\d{1,3}[A-Za-z]?\s*[.)\-:]\s+|\d{1,3}\s*[.)]\s+)/,
    '',
  ).trim();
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

  // 1. Repair pipe-delimited OCR table rows (e.g. "#32 Hũ Tiêu Tôm | Hue-style Spicy Beef Noodle Soup | 18")
  if (working.includes('|')) {
    const rawParts = working
      .split('|')
      .map((p) => cleanCardText(p))
      .filter(Boolean);

    // Strip trailing pure price pipe column(s)
    while (rawParts.length > 1 && isStandalonePriceSegment(rawParts[rawParts.length - 1])) {
      const priceCol = rawParts.pop()!;
      if (!extractedPrice) {
        extractedPrice = formatDishPrice(priceCol);
      }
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

  // 2. Strip trailing inline parenthesized price: "Phở Đặc Biệt ($15.95)" or "(S $11.50 / L $14.50)"
  const parenPriceMatch = working.match(
    /\s*\(((?:(?:S|M|L|Sm|Md|Lg|Small|Medium|Large|Reg|Regular)\s+)?(?:US\$|USD\s*|\$)\s*\d{1,3}(?:\.\d{2})?\+?(?:\s*[-–—/]\s*(?:(?:S|M|L|Sm|Md|Lg|Small|Medium|Large|Reg|Regular)\s+)?(?:US\$|USD\s*|\$)?\s*\d{1,3}(?:\.\d{2})?\+?)*)\)\s*$/i,
  );
  if (parenPriceMatch) {
    const candidateTitle = working.slice(0, parenPriceMatch.index).trim();
    if (candidateTitle.length >= 2) {
      working = candidateTitle;
      if (!extractedPrice) {
        extractedPrice = formatDishPrice(parenPriceMatch[1]);
      }
    }
  }

  // 3. Strip trailing inline `$` price or multi-tier price:
  //    "Bún Bò Huế - $10.00", "Phở Đặc Biệt $15.95", "Pho Tai - $12.95 / $15.95"
  const inlineDollarMatch = working.match(
    /(?:\s*[-–—:•]\s*|\s+)((?:(?:S|M|L|Sm|Md|Lg|Small|Medium|Large|Reg|Regular)\s+)?(?:US\$|USD\s*|\$)\s*\d{1,3}(?:\.\d{2})?\+?(?:\s*[-–—/]\s*(?:(?:S|M|L|Sm|Md|Lg|Small|Medium|Large|Reg|Regular)\s+)?(?:US\$|USD\s*|\$)?\s*\d{1,3}(?:\.\d{2})?\+?)*)\s*$/i,
  );
  if (inlineDollarMatch) {
    const candidateTitle = working.slice(0, inlineDollarMatch.index).trim();
    if (candidateTitle.length >= 2) {
      working = candidateTitle;
      if (!extractedPrice) {
        extractedPrice = formatDishPrice(inlineDollarMatch[1]);
      }
    }
  }

  // 4. Strip trailing separator + decimal price without `$`: "Bún Bò Huế - 10.00"
  const inlineDecimalMatch = working.match(
    /\s*[-–—:•]\s*(\d{1,3}\.\d{2}(?:\s*[-–—/]\s*\d{1,3}\.\d{2})?)\s*$/,
  );
  if (inlineDecimalMatch) {
    const candidateTitle = working.slice(0, inlineDecimalMatch.index).trim();
    if (candidateTitle.length >= 2) {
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
  const price =
    formatDishPrice(existingPrice, null) ??
    extractedPrice ??
    formatDishPrice(null, priceMinCents);
  const title = cleanDishTitle(rawName, price) || extractedTitle;
  return { title, price };
}

/**
 * Sanitizes a menu description or proof snippet and truncates cleanly at a word
 * boundary with `…` when longer than `maxLen` (default 190 chars).
 */
export function cleanProofSnippet(
  text: string | null | undefined,
  maxLen = 190,
): string | null {
  const cleaned = cleanCardText(text);
  if (!cleaned) return null;
  if (maxLen <= 1 || cleaned.length <= maxLen) return cleaned;

  const limit = maxLen - 1;
  const slice = cleaned.slice(0, limit);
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
      conflictingNumbers: false,
      minTokenCount: 0,
      hasDistinctiveSharedToken: false,
    };
  }
  if (a.norm === b.norm) {
    return {
      exact: true,
      overlap: 1,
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
  let hasDistinctiveSharedToken = false;
  for (const t of a.tokens) {
    if (b.tokens.has(t)) {
      inter++;
      if (!GENERIC_VENUE_TOKENS.has(t)) {
        hasDistinctiveSharedToken = true;
      }
    }
  }
  const union = a.tokens.size + b.tokens.size - inter;
  const overlap = union === 0 ? 0 : inter / union;

  return {
    exact: false,
    overlap,
    conflictingNumbers,
    minTokenCount: Math.min(a.tokens.size, b.tokens.size),
    hasDistinctiveSharedToken,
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

function extractNormalizedStreetKey(address: string | null | undefined): string | null {
  if (!address) return null;
  const cleaned = cleanCardText(address)
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // First street segment before city/state comma
  const firstSegment = cleaned.split(',')[0]?.trim() ?? '';
  if (!firstSegment) return null;

  // Strip suite / unit / apt / # designators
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

  return `${streetNum} ${rest.join(' ')}`;
}

/**
 * Determines whether two restaurant entries represent the same physical venue:
 * 1. Exact non-empty `placeId`, OR
 * 2. Exact non-empty `externalId`, OR
 * 3. Same normalized 10-digit phone within 0.25 mi (or if coordinates missing), OR
 * 4. Tight proximity (<= 0.08 mi) AND (exact/high normalized name overlap >= 0.65,
 *    OR same normalized street number + street name with distinctive name token overlap >= 0.45),
 *    while guarding against strip-mall false positives and distinct numbered branches.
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

  const streetA = extractNormalizedStreetKey(a.address);
  const streetB = extractNormalizedStreetKey(b.address);
  const sameStreet = Boolean(streetA && streetB && streetA === streetB);

  // Guard short generic names (<= 2 tokens, e.g. "Sushi Bar" vs "Kura Revolving Sushi Bar")
  // even when they share a strip-mall street address.
  if (nameMatch.minTokenCount <= 2) {
    if (nameMatch.overlap >= 0.75) {
      return true;
    }
    return (
      sameStreet &&
      nameMatch.overlap >= 0.5 &&
      nameMatch.hasDistinctiveSharedToken
    );
  }

  if (
    sameStreet &&
    nameMatch.overlap >= 0.45 &&
    nameMatch.hasDistinctiveSharedToken
  ) {
    return true;
  }

  return nameMatch.overlap >= 0.65;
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
  const seen = new Set<string>();

  for (const dish of [...listA, ...listB]) {
    if (merged.length >= maxDishes) break;
    const key =
      normalizeDishKey(dish.name) ||
      normalizeDishKey(dish.canonicalName) ||
      dish.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(dish);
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
      ? winner.matchedDishes
      : undefined;

  const mergedEvidence = {
    ...winner.evidence,
    price: winner.evidence.price ?? (sameTier ? loser.evidence.price : null),
    snippet: winner.evidence.snippet ?? (sameTier ? loser.evidence.snippet : null),
    modifierMatch:
      winner.evidence.modifierMatch || (sameTier && loser.evidence.modifierMatch),
  };

  const merged: VerifiedRestaurant = {
    ...winner,
    address: winner.address || loser.address,
    city: winner.city || loser.city,
    rating: winner.rating ?? loser.rating,
    ratingCount: winner.rating !== null ? winner.ratingCount : loser.ratingCount,
    priceLevel: winner.priceLevel ?? loser.priceLevel,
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
