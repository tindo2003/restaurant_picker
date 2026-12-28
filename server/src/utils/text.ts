import type { EvidenceTier } from '../../../shared/types.js';

/**
 * Unicode, CJK & Vietnamese diacritic normalization helpers.
 * Ensures "Súp Cua Măng Tây", "sup cua mang tay", "súp cua", and CJK like "小笼包" / "螺蛳粉" match reliably.
 */
export function normalizeText(input: string): string {
  return input
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}\s&$]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function canonicalKey(input: string): string {
  return normalizeText(input).replace(/\s+/g, '_');
}

export interface TextVariantMatch {
  variant: string;
  snippet: string;
  price: string | null;
}

const PRICE_REGEX = /\$\s?\d{1,3}(?:\.\d{2})?/;
const NON_LATIN_REGEX = /[^\u0000-\u024f\s&$0-9]/;
const VARIANT_STOP_WORDS = new Set([
  'and',
  'the',
  'with',
  'style',
  'in',
  'of',
  'for',
  'a',
  'an',
  '&',
]);

function extractSignificantTokens(normVariant: string): string[] {
  return normVariant
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !VARIANT_STOP_WORDS.has(tok));
}

function buildLineMatch(
  lines: string[],
  idx: number,
  variant: string,
): TextVariantMatch {
  const combined =
    lines[idx].length < 90 && lines[idx + 1]
      ? `${lines[idx]} ${lines[idx + 1]}`
      : lines[idx];
  const priceMatch = combined.match(PRICE_REGEX);
  const snippet =
    combined.length > 220 ? `${combined.slice(0, 217).trim()}…` : combined;
  return {
    variant,
    snippet,
    price: priceMatch ? priceMatch[0].replace(/\s+/g, '') : null,
  };
}

/**
 * Finds the best matching variant inside raw text (menu HTML, PDF text, or review)
 * using diacritic-insensitive + CJK-aware matching, followed by a flexible token-order
 * pass for multi-word Latin dish names (e.g. "Crab, Corn & Asparagus Soup" matches "crab asparagus soup").
 */
export function findVariantInText(
  rawText: string,
  variants: string[],
): TextVariantMatch | null {
  if (!rawText || variants.length === 0) return null;

  const sortedVariants = [...variants]
    .map((v) => v.trim())
    .filter((v) => {
      const norm = normalizeText(v);
      // Allow 2+ char CJK dish names (e.g. 生煎) and 3+ char Latin terms
      return NON_LATIN_REGEX.test(norm) ? norm.length >= 2 : norm.length >= 3;
    })
    .sort((a, b) => b.length - a.length);

  const lines = rawText
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);

  const normLines = lines.map((l) => normalizeText(l));

  // Pass 1: exact contiguous phrase match (word-boundary for Latin, substring for CJK)
  for (const variant of sortedVariants) {
    const normVariant = normalizeText(variant);
    if (!normVariant) continue;

    const isNonLatin = NON_LATIN_REGEX.test(normVariant);
    const regex = isNonLatin
      ? null
      : new RegExp(
          `(?:^|\\b)${normVariant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\b|$)`,
          'i',
        );

    for (let i = 0; i < normLines.length; i++) {
      const hit = isNonLatin
        ? normLines[i].includes(normVariant)
        : regex!.test(normLines[i]);
      if (hit) {
        return buildLineMatch(lines, i, variant);
      }
    }
  }

  // Pass 2: flexible multi-token match on the same line ONLY for specific 3+ token variants
  // (e.g. "crab asparagus soup" matches "Crab, Corn & Asparagus Soup", while generic 2-word
  // "crab soup" will NOT falsely match "Vietnamese crab noodle soup" like Bún Riêu / Bánh Canh Cua).
  for (const variant of sortedVariants) {
    const normVariant = normalizeText(variant);
    if (!normVariant || NON_LATIN_REGEX.test(normVariant)) continue;

    const tokens = extractSignificantTokens(normVariant);
    if (tokens.length < 3) continue;

    const tokenRegexes = tokens.map(
      (tok) =>
        new RegExp(
          `(?:^|\\b)${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\b|$)`,
          'i',
        ),
    );

    for (let i = 0; i < normLines.length; i++) {
      if (tokenRegexes.every((rx) => rx.test(normLines[i]))) {
        return buildLineMatch(lines, i, variant);
      }
    }
  }

  return null;
}

const NOODLE_DISH_MARKERS =
  /\b(bun rieu|banh canh|mi tom|mi quang|hu tieu|pho|ramen|udon|vermicelli|noodle|noodles)\b/i;

/**
 * Shared deterministic anti-hallucination guard for both Bedrock and Gemini grounding.
 * Verifies model claims against accepted variants and explicitly downgrades cousin dishes.
 */
export function classifyGroundedDishMatch(params: {
  proposedTier: EvidenceTier;
  matchedItemName: string | null;
  snippet: string | null;
  variants: string[];
  relatedCousins: string[];
}): EvidenceTier {
  const { proposedTier, matchedItemName, snippet, variants, relatedCousins } =
    params;
  if (proposedTier === 'cuisine_only') return 'cuisine_only';

  const normItem = normalizeText(matchedItemName ?? '');
  const combinedText = `${matchedItemName ?? ''} ${snippet ?? ''}`.trim();
  if (!combinedText) return 'cuisine_only';

  // Category-mismatch guard: if none of the accepted variants are noodle dishes,
  // reject a matchedItemName that explicitly names a noodle soup (e.g. Bún Riêu Cua, Bánh Canh Cua, Mì Tôm Cua for Súp Cua).
  const targetAllowsNoodles = variants.some((v) =>
    NOODLE_DISH_MARKERS.test(normalizeText(v)),
  );
  if (!targetAllowsNoodles && normItem && NOODLE_DISH_MARKERS.test(normItem)) {
    const matchesCousin =
      relatedCousins.length > 0 &&
      Boolean(findVariantInText(combinedText, relatedCousins));
    return matchesCousin ? 'similar_dish' : 'cuisine_only';
  }

  if (proposedTier === 'confirmed_menu' || proposedTier === 'mentioned') {
    // Check matchedItemName first if present, else combinedText
    const matchesExact =
      (matchedItemName ? findVariantInText(matchedItemName, variants) : null) ??
      findVariantInText(combinedText, variants);
    if (matchesExact) {
      // Reject when the matched menu line/snippet explicitly describes a noodle soup
      // (e.g. "Bánh Canh Cua — crab meat soup") while the target dish is not a noodle dish.
      const normSnippet = normalizeText(snippet ?? '');
      if (!targetAllowsNoodles && NOODLE_DISH_MARKERS.test(normSnippet)) {
        // Only allow if the matched line actually mentions a primary (first 3) dish variant, not a generic English phrase like "crab meat soup"
        const primaryVariants = variants.slice(0, 3);
        const hitsPrimary = Boolean(
          findVariantInText(snippet ?? '', primaryVariants),
        );
        if (!hitsPrimary) {
          return 'cuisine_only';
        }
      }
      return proposedTier;
    }

    const matchesCousin =
      relatedCousins.length > 0 &&
      Boolean(findVariantInText(combinedText, relatedCousins));
    return matchesCousin ? 'similar_dish' : 'cuisine_only';
  }

  if (proposedTier === 'similar_dish') {
    const matchesCousin =
      relatedCousins.length > 0 &&
      Boolean(findVariantInText(combinedText, relatedCousins));
    const matchesExact = Boolean(findVariantInText(combinedText, variants));
    return matchesCousin || matchesExact ? 'similar_dish' : 'cuisine_only';
  }

  return 'cuisine_only';
}

const CITATION_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'new',
  'old',
  'little',
  'golden',
  'royal',
  'king',
  'queen',
  'best',
  'real',
  'original',
  'authentic',
  'restaurant',
  'restaurants',
  'cafe',
  'coffee',
  'kitchen',
  'house',
  'bistro',
  'bar',
  'grill',
  'eatery',
  'diner',
  'spot',
  'place',
  'shop',
  'bakery',
  'market',
  'express',
  'palace',
  'garden',
  'street',
  'food',
  'eats',
  'cuisine',
  'pho',
  'thai',
  'vietnamese',
  'chinese',
  'taiwanese',
  'korean',
  'japanese',
  'mexican',
  'seafood',
  'noodle',
  'noodles',
  'ramen',
  'sushi',
  'taco',
  'tacos',
  'bbq',
  'dim',
  'sum',
  'san',
  'jose',
  'santa',
  'clara',
  'mountain',
  'view',
  'palo',
  'alto',
  'sunnyvale',
  'milpitas',
  'cupertino',
  'oakland',
  'francisco',
  'mateo',
  'fremont',
  'bay',
  'area',
  'california',
]);

export interface CitationCandidate {
  url: string;
  title: string | null;
}

/**
 * Matches a restaurant name to a verified grounding citation URL using distinctive
 * (stop-word-filtered) tokens so generic terms like "pho" or "thai" never cross-attribute URLs.
 */
export function findMatchingCitation(
  restaurantName: string,
  citations: CitationCandidate[],
): CitationCandidate | null {
  if (!restaurantName || citations.length === 0) return null;

  const distinctiveTokens = normalizeText(restaurantName)
    .split(/\s+/)
    .filter((tok) => {
      if (CITATION_STOP_WORDS.has(tok)) return false;
      return NON_LATIN_REGEX.test(tok) ? tok.length >= 2 : tok.length >= 3;
    });

  if (distinctiveTokens.length === 0) return null;

  // Prefer citations matching >= 2 distinctive tokens when multiple exist
  const minMatches =
    distinctiveTokens.length >= 2
      ? 2
      : distinctiveTokens[0].length >= 4 || NON_LATIN_REGEX.test(distinctiveTokens[0])
        ? 1
        : 2;

  let best: CitationCandidate | null = null;
  let bestHits = 0;

  for (const c of citations) {
    const hay = normalizeText(`${c.title ?? ''} ${c.url}`);
    const hits = distinctiveTokens.filter((tok) => hay.includes(tok)).length;
    if (hits >= minMatches && hits > bestHits) {
      bestHits = hits;
      best = c;
    }
  }

  return best;
}

/**
 * Checks whether a Google Places `todayHours` string indicates late-night service
 * (open 24 hours, closing >= 10:00 PM, or closing past midnight between 12:00 AM and 5:00 AM).
 */
export function isOpenLateHours(todayHours: string | null): boolean {
  if (!todayHours) return false;
  const lower = todayHours.toLowerCase();
  if (lower.includes('24 hours') || lower.includes('24/7')) return true;

  // Match intervals like "11:00 AM – 11:30 PM" or "5:00 PM - 1:00 AM"
  const rangeRegex =
    /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*[–—-]\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi;
  let match: RegExpExecArray | null;
  while ((match = rangeRegex.exec(lower)) !== null) {
    const closeHourRaw = Number.parseInt(match[4], 10);
    const closeMin = Number.parseInt(match[5] ?? '0', 10);
    const closePeriod = match[6].toLowerCase();

    if (Number.isNaN(closeHourRaw)) continue;
    let close24 = closeHourRaw % 12;
    if (closePeriod === 'pm') close24 += 12;

    const closeMinutes = close24 * 60 + closeMin;
    // Closing at/after 10:00 PM (1320 min) OR past midnight up to 5:00 AM (0..300 min)
    if (closeMinutes >= 22 * 60 || closeMinutes <= 5 * 60) {
      return true;
    }
  }

  return false;
}

/**
 * Safely extracts the first valid JSON object or array from an LLM response,
 * stripping optional markdown code fences.
 */
export function extractJsonFromText<T>(raw: string): T | null {
  const cleaned = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return JSON.parse(cleaned.slice(firstObj, lastObj + 1)) as T;
      } catch {
        // continue
      }
    }
    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      try {
        return JSON.parse(cleaned.slice(firstArr, lastArr + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}
