import type {
  EvidenceTier,
  VerificationSourceType,
} from '../../../shared/types.js';
import { evaluateDietaryMismatch } from '../utils/dietaryContext.js';
import { normalizeText } from '../utils/text.js';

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
  matchedLineIndices?: ReadonlySet<number>,
): TextVariantMatch {
  const nextLine = lines[idx + 1];
  const lineAfterNext = lines[idx + 2];
  const nextIsSeparateItem =
    Boolean(nextLine) &&
    (Boolean(matchedLineIndices?.has(idx + 1)) ||
      (PRICE_REGEX.test(lines[idx]) &&
        (PRICE_REGEX.test(nextLine) ||
          (Boolean(lineAfterNext) &&
            PRICE_REGEX.test(lineAfterNext) &&
            nextLine.trim().length < 60))));
  const combined =
    lines[idx].length < 90 && nextLine && !nextIsSeparateItem
      ? `${lines[idx]} ${nextLine}`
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
 * Finds up to `maxMatches` distinct line matches for the target variants inside raw text
 * (menu HTML, PDF text, or review) using diacritic-insensitive + CJK-aware matching,
 * followed by a flexible token-order pass for multi-word Latin dish names.
 * Prevents adjacent distinct menu items from bleeding into a matched item's snippet.
 */
export function findVariantMatchesInText(
  rawText: string,
  variants: string[],
  maxMatches = 8,
): TextVariantMatch[] {
  if (!rawText || variants.length === 0 || maxMatches <= 0) return [];

  const sortedVariants = [...variants]
    .map((v) => v.trim())
    .filter((v) => {
      const norm = normalizeText(v);
      // Allow 2+ char CJK dish names (e.g. 生煎) and 3+ char Latin terms
      return NON_LATIN_REGEX.test(norm) ? norm.length >= 2 : norm.length >= 3;
    })
    .sort((a, b) => b.length - a.length);

  if (sortedVariants.length === 0) return [];

  const lines = rawText
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);

  const normLines = lines.map((l) => normalizeText(l));
  const rawHits: Array<{ idx: number; variant: string }> = [];
  const seenLineIndices = new Set<number>();

  // Pass 1: exact contiguous phrase match (word-boundary for Latin, substring for CJK)
  for (const variant of sortedVariants) {
    if (rawHits.length >= maxMatches) break;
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
      if (seenLineIndices.has(i)) continue;
      const hit = isNonLatin
        ? normLines[i].includes(normVariant)
        : regex!.test(normLines[i]);
      if (hit) {
        seenLineIndices.add(i);
        rawHits.push({ idx: i, variant });
        if (rawHits.length >= maxMatches) break;
      }
    }
  }

  // Pass 2: flexible multi-token match on the same line ONLY for specific 3+ token variants
  // (e.g. "crab asparagus soup" matches "Crab, Corn & Asparagus Soup", while generic 2-word
  // "crab soup" will NOT falsely match "Vietnamese crab noodle soup" like Bún Riêu / Bánh Canh Cua).
  for (const variant of sortedVariants) {
    if (rawHits.length >= maxMatches) break;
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
      if (seenLineIndices.has(i)) continue;
      if (tokenRegexes.every((rx) => rx.test(normLines[i]))) {
        seenLineIndices.add(i);
        rawHits.push({ idx: i, variant });
        if (rawHits.length >= maxMatches) break;
      }
    }
  }

  return rawHits.map(({ idx, variant }) =>
    buildLineMatch(lines, idx, variant, seenLineIndices),
  );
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
  return findVariantMatchesInText(rawText, variants, 1)[0] ?? null;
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
  restaurantName?: string | null;
  rawQuery?: string | null;
  canonicalQueryName?: string | null;
  modifiers?: string[];
  isVibe?: boolean;
  isCuisine?: boolean;
  dietaryTags?: string[] | string | null;
  description?: string | null;
}): EvidenceTier {
  const { proposedTier, matchedItemName, snippet, variants, relatedCousins } =
    params;
  if (proposedTier === 'cuisine_only') return 'cuisine_only';

  const normItem = normalizeText(matchedItemName ?? '');
  const trimmedSnippet = (snippet ?? '').trim();
  if (!trimmedSnippet) return 'cuisine_only';

  const applyDietaryGuard = (tier: EvidenceTier): EvidenceTier => {
    if (tier === 'cuisine_only') return 'cuisine_only';
    const dietary = evaluateDietaryMismatch({
      rawQuery: params.rawQuery ?? params.canonicalQueryName ?? '',
      canonicalQueryName: params.canonicalQueryName ?? null,
      queryVariants: variants,
      modifiers: params.modifiers,
      isVibe: params.isVibe,
      candidate: {
        dishName: matchedItemName,
        description: params.description ?? trimmedSnippet,
        dietaryTags: params.dietaryTags,
        restaurantName: params.restaurantName,
      },
    });
    if (dietary.alignment === 'veg_substitute_for_meat_query') {
      return tier === 'confirmed_menu' || tier === 'mentioned'
        ? 'similar_dish'
        : tier;
    }
    if (
      dietary.alignment === 'non_veg_for_veg_query' ||
      (dietary.queryWantsVegetarian && !dietary.candidateContext.isVegetarian)
    ) {
      return 'cuisine_only';
    }
    return tier;
  };

  const targetAllowsNoodles =
    Boolean(params.isCuisine) ||
    variants.some((v) => NOODLE_DISH_MARKERS.test(normalizeText(v)));
  if (!targetAllowsNoodles && normItem && NOODLE_DISH_MARKERS.test(normItem)) {
    const matchesCousin =
      relatedCousins.length > 0 &&
      Boolean(findVariantInText(trimmedSnippet, relatedCousins));
    return matchesCousin ? applyDietaryGuard('similar_dish') : 'cuisine_only';
  }

  if (proposedTier === 'confirmed_menu' || proposedTier === 'mentioned') {
    const snippetMatchesExact = findVariantInText(trimmedSnippet, variants);
    if (snippetMatchesExact) {
      const normSnippet = normalizeText(trimmedSnippet);
      if (!targetAllowsNoodles && NOODLE_DISH_MARKERS.test(normSnippet)) {
        const primaryVariants = variants.slice(0, 3);
        const hitsPrimary = Boolean(
          findVariantInText(trimmedSnippet, primaryVariants),
        );
        if (!hitsPrimary) {
          return 'cuisine_only';
        }
      }
      return applyDietaryGuard(proposedTier);
    }

    const snippetMatchesCousin =
      relatedCousins.length > 0 &&
      Boolean(findVariantInText(trimmedSnippet, relatedCousins));
    return snippetMatchesCousin
      ? applyDietaryGuard('similar_dish')
      : 'cuisine_only';
  }

  if (proposedTier === 'similar_dish') {
    const snippetMatchesCousin =
      relatedCousins.length > 0 &&
      Boolean(findVariantInText(trimmedSnippet, relatedCousins));
    const snippetMatchesExact = Boolean(
      findVariantInText(trimmedSnippet, variants),
    );
    return snippetMatchesCousin || snippetMatchesExact
      ? applyDietaryGuard('similar_dish')
      : 'cuisine_only';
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

export interface RawGroundedCandidateItem {
  placeId: string;
  tier?: EvidenceTier | null;
  matchedItemName?: string | null;
  price?: string | null;
  snippet?: string | null;
  sourceUrl?: string | null;
  sourceLabel?: string | null;
  sourceType?: VerificationSourceType | null;
  modifierMatch?: boolean | null;
}

export interface FinalizedGroundedMatch {
  placeId: string;
  tier: EvidenceTier;
  matchedItemName: string | null;
  price: string | null;
  snippet: string | null;
  sourceUrl: string | null;
  sourceLabel: string | null;
  sourceType: VerificationSourceType;
  modifierMatch: boolean;
}

/**
 * Shared deterministic post-processor for Bedrock & Gemini live web grounding.
 * Verifies snippet-corroborated dish variants, whitelists citations strictly against
 * grounded provider URLs, and downgrades uncited `confirmed_menu` claims (`sourceUrl === null`)
 * to `cuisine_only` so unverified model outputs never surface as "Confirmed on menu".
 */
export function finalizeGroundedEvidence(params: {
  item: RawGroundedCandidateItem;
  candidateName: string;
  variants: string[];
  relatedCousins: string[];
  citations: CitationCandidate[];
  verifiedUrlSet?: ReadonlySet<string>;
  rawQuery?: string | null;
  canonicalQueryName?: string | null;
  modifiers?: string[];
  isVibe?: boolean;
  isCuisine?: boolean;
}): FinalizedGroundedMatch {
  const { item, candidateName, variants, relatedCousins, citations } = params;
  const validCitations = citations
    .map((c) => ({ ...c, url: c.url.trim() }))
    .filter((c) => c.url.length > 0);
  const verifiedUrlSet =
    params.verifiedUrlSet ?? new Set(validCitations.map((c) => c.url));

  const cuisineOnly: FinalizedGroundedMatch = {
    placeId: item.placeId,
    tier: 'cuisine_only',
    matchedItemName: null,
    price: null,
    snippet: null,
    sourceUrl: null,
    sourceLabel: null,
    sourceType: 'none',
    modifierMatch: false,
  };

  const tier = classifyGroundedDishMatch({
    proposedTier: item.tier ?? 'cuisine_only',
    matchedItemName: item.matchedItemName ?? null,
    snippet: item.snippet ?? null,
    variants,
    relatedCousins,
    restaurantName: candidateName,
    rawQuery: params.rawQuery,
    canonicalQueryName: params.canonicalQueryName,
    modifiers: params.modifiers,
    isVibe: params.isVibe,
    isCuisine: params.isCuisine,
  });

  if (tier === 'cuisine_only') {
    return cuisineOnly;
  }

  const trimmedUrl = item.sourceUrl?.trim() || null;
  let sourceUrl: string | null =
    trimmedUrl && verifiedUrlSet.has(trimmedUrl) ? trimmedUrl : null;
  let sourceLabel: string | null = item.sourceLabel ?? null;

  if (!sourceUrl && validCitations.length > 0) {
    const matchingCitation = findMatchingCitation(candidateName, validCitations);
    const matchedUrl = matchingCitation?.url.trim() || null;
    if (matchedUrl) {
      sourceUrl = matchedUrl;
      sourceLabel = sourceLabel ?? matchingCitation?.title ?? 'Web source';
    }
  }

  // Never promote an uncited web-grounding claim to confirmed_menu
  if (tier === 'confirmed_menu' && !sourceUrl) {
    return cuisineOnly;
  }

  return {
    placeId: item.placeId,
    tier,
    matchedItemName: item.matchedItemName ?? null,
    price: item.price ?? null,
    snippet: item.snippet ?? null,
    sourceUrl,
    sourceLabel: sourceUrl
      ? sourceLabel ?? 'Web Menu / Reviews'
      : 'Web Verification',
    sourceType: item.sourceType ?? 'none',
    modifierMatch: Boolean(item.modifierMatch),
  };
}
