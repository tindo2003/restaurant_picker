import type {
  DishEvidence,
  DishExpansion,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import type { DishCacheStore } from '../db/cache.js';
import { findVariantInText, normalizeText } from '../utils/text.js';
import {
  extractDishFromMenuMedia,
  invokeBedrockJson,
  isBedrockConfigured,
  verifyBatchWithBedrockGrounding,
} from './bedrock.js';
import {
  invokeGeminiTextJson,
  isGeminiConfigured,
  verifyBatchWithGeminiGrounding,
} from './gemini.js';
import { fetchRestaurantMenu } from './menuFetcher.js';
import type { CandidatePlace } from './places.js';

export interface VerificationRunCounters {
  cacheHits: number;
  bedrockCalls: number;
  geminiGroundingCalls: number;
}

function hasModifierInText(text: string, modifiers: string[]): boolean {
  if (modifiers.length === 0) return false;
  const norm = normalizeText(text);
  return modifiers.some((m) => {
    const nm = normalizeText(m);
    return nm.length > 0 && nm !== 'open late' && norm.includes(nm);
  });
}

function toVerifiedRestaurant(
  candidate: CandidatePlace,
  evidence: DishEvidence,
): VerifiedRestaurant {
  return {
    placeId: candidate.placeId,
    name: candidate.name,
    address: candidate.address,
    city: candidate.city,
    lat: candidate.lat,
    lng: candidate.lng,
    distanceMiles: candidate.distanceMiles,
    rating: candidate.rating,
    ratingCount: candidate.ratingCount,
    priceLevel: candidate.priceLevel,
    isOpenNow: candidate.isOpenNow,
    todayHours: candidate.todayHours,
    websiteUri: candidate.websiteUri,
    googleMapsUri: candidate.googleMapsUri,
    cuisineLabel: candidate.cuisineLabel,
    evidence,
  };
}

function makeCuisineOnlyEvidence(fromCache = false): DishEvidence {
  return {
    tier: 'cuisine_only',
    matchedItemName: null,
    price: null,
    snippet: null,
    sourceUrl: null,
    sourceLabel: null,
    sourceType: 'none',
    modifierMatch: false,
    verifiedAt: Date.now(),
    fromCache,
  };
}

interface ExtractedMenuSnippet {
  matchedItemName: string | null;
  price: string | null;
  snippet: string | null;
  modifierMatch: boolean;
}

async function refineMenuSnippetWithLlm(params: {
  restaurantName: string;
  canonicalDish: string;
  modifiers: string[];
  rawSnippet: string;
}): Promise<{ result: ExtractedMenuSnippet | null; usedBedrock: boolean }> {
  const systemPrompt =
    'Extract exact menu dish name and price from a restaurant menu excerpt. Return valid JSON only.';
  const userPrompt = [
    `Restaurant: ${params.restaurantName}`,
    `Target dish: ${params.canonicalDish}`,
    params.modifiers.length > 0 ? `Modifiers: ${params.modifiers.join(', ')}` : '',
    `Menu excerpt: """${params.rawSnippet}"""`,
    'Return JSON: {"matchedItemName": string|null, "price": string|null, "snippet": string|null, "modifierMatch": boolean}',
  ]
    .filter(Boolean)
    .join('\n');

  if (isBedrockConfigured()) {
    const res = await invokeBedrockJson<ExtractedMenuSnippet>(
      systemPrompt,
      userPrompt,
      250,
    );
    if (res) return { result: res, usedBedrock: true };
  }
  if (isGeminiConfigured()) {
    const res = await invokeGeminiTextJson<ExtractedMenuSnippet>(
      systemPrompt,
      userPrompt,
    );
    if (res) return { result: res, usedBedrock: false };
  }
  return { result: null, usedBedrock: false };
}

/**
 * Verifies a wave of candidate restaurants against the expanded dish query:
 * 1. SQLite cache (unless refresh=true)
 * 2. Free checks: Places API review snippets + Direct website HTML/text-PDF scrape
 * 3. AWS Bedrock Amazon Nova 2 Lite multimodal OCR for scanned PDFs / menu photos
 * 4. Batched Gemini Google Search Grounding for remaining unconfirmed candidates
 */
export async function verifyCandidateWave(params: {
  candidates: CandidatePlace[];
  expansion: DishExpansion;
  cache: DishCacheStore;
  refresh: boolean;
  counters: VerificationRunCounters;
  onResult: (restaurant: VerifiedRestaurant) => void;
  onProgress: (checkedDelta: number, message: string) => void;
}): Promise<VerifiedRestaurant[]> {
  const { candidates, expansion, cache, refresh, counters, onResult, onProgress } =
    params;

  // Broad cuisine search skips dish-level verification completely
  if (expansion.queryType === 'cuisine') {
    const results: VerifiedRestaurant[] = [];
    for (const c of candidates) {
      const restaurant = toVerifiedRestaurant(c, {
        tier: 'confirmed_menu',
        matchedItemName: `${expansion.canonicalName} Cuisine`,
        price: null,
        snippet: `Matched nearby ${expansion.canonicalName} restaurant within your radius.`,
        sourceUrl: c.websiteUri ?? c.googleMapsUri,
        sourceLabel: c.websiteUri ? 'Restaurant website' : 'Google Maps',
        sourceType: 'official_menu',
        modifierMatch: false,
        verifiedAt: Date.now(),
        fromCache: false,
      });
      results.push(restaurant);
      onResult(restaurant);
      onProgress(1, `Found ${c.name}`);
    }
    return results;
  }

  const emitted: VerifiedRestaurant[] = [];
  const needsGrounding: CandidatePlace[] = [];

  // Run Tier 1 (Cache) + Tier 2 (Free review & website fetch + Bedrock OCR) with bounded concurrency
  const CONCURRENCY = 5;
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const candidate = candidates[idx];

      // 1. Check silent cache
      if (!refresh) {
        const cachedEvidence = await cache.getVerification(
          candidate.placeId,
          expansion.canonicalName,
          expansion.modifiers,
        );
        if (cachedEvidence) {
          counters.cacheHits += 1;
          const verified = toVerifiedRestaurant(candidate, cachedEvidence);
          emitted.push(verified);
          onResult(verified);
          onProgress(1, `Loaded cached verification for ${candidate.name}`);
          continue;
        }
      }

      // 2. Check direct restaurant website (HTML + text PDF + Bedrock OCR for scanned PDFs/images)
      let evidence: DishEvidence | null = null;

      if (candidate.websiteUri) {
        const menuBundle = await fetchRestaurantMenu(candidate.websiteUri);
        if (menuBundle) {
          // 2A. Exact dish match in extracted HTML / PDF text
          const exactHit = findVariantInText(
            menuBundle.extractedText,
            expansion.variants,
          );
          if (exactHit) {
            let matchedItemName = exactHit.variant;
            let price = exactHit.price;
            let snippet = exactHit.snippet;
            let modifierMatch = hasModifierInText(
              exactHit.snippet,
              expansion.modifiers,
            );

            // Light LLM cleanup to pull exact title & price from surrounding line
            const refined = await refineMenuSnippetWithLlm({
              restaurantName: candidate.name,
              canonicalDish: expansion.canonicalName,
              modifiers: expansion.modifiers,
              rawSnippet: exactHit.snippet,
            });
            if (refined.usedBedrock) counters.bedrockCalls += 1;
            if (refined.result) {
              matchedItemName = refined.result.matchedItemName || matchedItemName;
              price = refined.result.price || price;
              snippet = refined.result.snippet || snippet;
              modifierMatch = modifierMatch || refined.result.modifierMatch;
            }

            evidence = {
              tier: 'confirmed_menu',
              matchedItemName,
              price,
              snippet,
              sourceUrl: menuBundle.sourceUrl,
              sourceLabel:
                menuBundle.sourceType === 'pdf_menu'
                  ? 'PDF Menu'
                  : 'Official Menu',
              sourceType: menuBundle.sourceType,
              modifierMatch,
              verifiedAt: Date.now(),
              fromCache: false,
            };
          } else if (menuBundle.scannedMedia && isBedrockConfigured()) {
            // 2B. Scanned PDF or menu photo -> AWS Bedrock Amazon Nova 2 Lite multimodal OCR
            counters.bedrockCalls += 1;
            const ocr = await extractDishFromMenuMedia({
              restaurantName: candidate.name,
              canonicalDish: expansion.canonicalName,
              variants: expansion.variants,
              modifiers: expansion.modifiers,
              relatedCousins: expansion.relatedCousins,
              bytes: menuBundle.scannedMedia.bytes,
              mediaKind: menuBundle.scannedMedia.mediaKind,
            });
            if (ocr?.found) {
              evidence = {
                tier: ocr.isSimilarCousin ? 'similar_dish' : 'confirmed_menu',
                matchedItemName:
                  ocr.matchedItemName ?? expansion.canonicalName,
                price: ocr.price,
                snippet: ocr.snippet,
                sourceUrl: menuBundle.scannedMedia.url,
                sourceLabel: 'Menu Scan (OCR)',
                sourceType: 'ocr_menu',
                modifierMatch: ocr.modifierMatch,
                verifiedAt: Date.now(),
                fromCache: false,
              };
            }
          }

          // 2C. Close cousin match in text if no exact match
          if (!evidence && expansion.relatedCousins.length > 0) {
            const cousinHit = findVariantInText(
              menuBundle.extractedText,
              expansion.relatedCousins,
            );
            if (cousinHit) {
              evidence = {
                tier: 'similar_dish',
                matchedItemName: cousinHit.variant,
                price: cousinHit.price,
                snippet: cousinHit.snippet,
                sourceUrl: menuBundle.sourceUrl,
                sourceLabel: 'Official Menu (Similar Dish)',
                sourceType: menuBundle.sourceType,
                modifierMatch: false,
                verifiedAt: Date.now(),
                fromCache: false,
              };
            }
          }
        }
      }

      // 3. Scan Places API review snippets (free — already returned by Text Search)
      if (!evidence && candidate.reviews.length > 0) {
        const allReviews = candidate.reviews.map((r) => r.text).join('\n');
        const reviewHit = findVariantInText(allReviews, expansion.variants);
        if (reviewHit) {
          evidence = {
            tier: 'mentioned',
            matchedItemName:
              expansion.queryType === 'vibe'
                ? reviewHit.variant
                : expansion.canonicalName,
            price: reviewHit.price,
            snippet: reviewHit.snippet,
            sourceUrl: candidate.googleMapsUri,
            sourceLabel: 'Google Reviews',
            sourceType: 'google_review',
            modifierMatch: hasModifierInText(
              reviewHit.snippet,
              expansion.modifiers,
            ),
            verifiedAt: Date.now(),
            fromCache: false,
          };
        }
      }

      if (evidence && evidence.tier !== 'similar_dish') {
        await cache.setVerification(
          candidate.placeId,
          expansion.canonicalName,
          evidence,
          expansion.modifiers,
        );
        const verified = toVerifiedRestaurant(candidate, evidence);
        emitted.push(verified);
        onResult(verified);
        onProgress(1, `Verified ${candidate.name}`);
      } else {
        // Queue for batched live web grounding (Bedrock Nova 2 Lite preferred, Gemini fallback)
        if (isBedrockConfigured() || isGeminiConfigured()) {
          needsGrounding.push(candidate);
        } else {
          const finalEvidence = evidence ?? makeCuisineOnlyEvidence(false);
          await cache.setVerification(
            candidate.placeId,
            expansion.canonicalName,
            finalEvidence,
            expansion.modifiers,
          );
          const verified = toVerifiedRestaurant(candidate, finalEvidence);
          emitted.push(verified);
          onResult(verified);
          onProgress(1, `Checked ${candidate.name}`);
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () =>
      worker(),
    ),
  );

  // 4. Batched live Web Grounding fallback (5 restaurants per call, up to 3 batches in parallel)
  // Prefers AWS Bedrock Nova 2 Lite (`nova_grounding`) on AWS credits; falls back to Gemini Search Grounding.
  if (needsGrounding.length > 0 && (isBedrockConfigured() || isGeminiConfigured())) {
    const BATCH_SIZE = 3;
    const GROUNDING_CONCURRENCY = 4;
    const batches: CandidatePlace[][] = [];
    for (let i = 0; i < needsGrounding.length; i += BATCH_SIZE) {
      batches.push(needsGrounding.slice(i, i + BATCH_SIZE));
    }

    let bedrockGroundingHealthy = isBedrockConfigured();
    let batchCursor = 0;

    async function groundingWorker(): Promise<void> {
      while (batchCursor < batches.length) {
        const slice = batches[batchCursor++];
        const batchInput = {
          candidates: slice.map((c) => ({
            placeId: c.placeId,
            name: c.name,
            city: c.city,
            address: c.address,
          })),
          canonicalDish: expansion.canonicalName,
          variants: expansion.variants,
          modifiers: expansion.modifiers,
          relatedCousins: expansion.relatedCousins,
        };

        let groundedMap = new Map<
          string,
          {
            placeId: string;
            tier: 'confirmed_menu' | 'mentioned' | 'similar_dish' | 'cuisine_only';
            matchedItemName: string | null;
            price: string | null;
            snippet: string | null;
            sourceUrl: string | null;
            sourceLabel: string | null;
            sourceType: DishEvidence['sourceType'];
            modifierMatch: boolean;
          }
        >();

        if (bedrockGroundingHealthy) {
          counters.bedrockCalls += 1;
          const bedrockRes = await verifyBatchWithBedrockGrounding(batchInput);
          if (bedrockRes.succeeded) {
            groundedMap = bedrockRes.matches;
          } else {
            bedrockGroundingHealthy = false;
          }
        }

        if (!bedrockGroundingHealthy && isGeminiConfigured()) {
          counters.geminiGroundingCalls += 1;
          groundedMap = await verifyBatchWithGeminiGrounding(batchInput);
        }

        for (const candidate of slice) {
          const hit = groundedMap.get(candidate.placeId);
          const evidence: DishEvidence =
            hit && hit.tier !== 'cuisine_only'
              ? {
                  tier: hit.tier,
                  matchedItemName: hit.matchedItemName ?? expansion.canonicalName,
                  price: hit.price,
                  snippet: hit.snippet,
                  sourceUrl: hit.sourceUrl ?? candidate.googleMapsUri,
                  sourceLabel: hit.sourceLabel ?? 'Web Menu / Reviews',
                  sourceType: hit.sourceType,
                  modifierMatch: hit.modifierMatch,
                  verifiedAt: Date.now(),
                  fromCache: false,
                }
              : makeCuisineOnlyEvidence(false);

          await cache.setVerification(
            candidate.placeId,
            expansion.canonicalName,
            evidence,
            expansion.modifiers,
          );
          const verified = toVerifiedRestaurant(candidate, evidence);
          emitted.push(verified);
          onResult(verified);
          onProgress(1, `Checked web menus & reviews for ${candidate.name}`);
        }
      }
    }

    await Promise.all(
      Array.from(
        { length: Math.min(GROUNDING_CONCURRENCY, batches.length) },
        () => groundingWorker(),
      ),
    );
  }

  return emitted;
}
