import {
  cleanCardText,
  cleanDishTitleAndPrice,
  cleanProofSnippet,
  inferPriceLevelFromPrices,
} from '../../../shared/cardFormat.js';
import { sanitizeUtcOffsetMinutes } from '../../../shared/hours.js';
import type {
  DishEvidence,
  DishExpansion,
  VerificationSourceType,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import {
  classifyCardLink,
  sanitizeSourceUrl,
} from '../../../shared/cardLinks.js';
import { config } from '../config.js';
import type { DishCacheStore } from '../db/cache.js';
import { normalizeText } from '../utils/text.js';
import {
  classifyGroundedDishMatch,
  findVariantInText,
} from './dishMatcher.js';
import {
  extractDishFromMenuMedia,
  invokeBedrockJson,
  isBedrockConfigured,
  verifyBatchWithBedrockGrounding,
  type GroundedBatchResult,
} from './bedrock.js';
import {
  invokeGeminiTextJson,
  isGeminiConfigured,
  verifyBatchWithGeminiGrounding,
} from './gemini.js';
import { fetchRestaurantMenu } from './menuFetcher.js';
import type { CandidatePlace } from './places.js';
import { recordSpan } from '../telemetry/context.js';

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
    return (
      nm.length > 0 &&
      nm !== 'open late' &&
      nm !== 'late night' &&
      nm !== 'after midnight' &&
      norm.includes(nm)
    );
  });
}

function sanitizeCachedEvidence(
  evidence: DishEvidence,
  googleMapsUri: string,
): DishEvidence {
  if (evidence.tier === 'cuisine_only') {
    return {
      ...evidence,
      sourceUrl: null,
      sourceLabel: null,
    };
  }
  const resolved = classifyCardLink(evidence.sourceUrl, {
    sourceType: evidence.sourceType,
    googleMapsUri,
  });
  return {
    ...evidence,
    sourceUrl: resolved?.url ?? null,
    sourceLabel: resolved?.label ?? null,
  };
}

function sanitizeEvidence(evidence: DishEvidence): DishEvidence {
  if (evidence.tier === 'cuisine_only') return evidence;
  const { title, price } = cleanDishTitleAndPrice(
    evidence.matchedItemName,
    evidence.price,
  );
  const matchedItemName =
    title || cleanCardText(evidence.matchedItemName) || null;
  const snippet = cleanProofSnippet(evidence.snippet, 190);
  return {
    ...evidence,
    matchedItemName,
    price,
    snippet,
  };
}

function toVerifiedRestaurant(
  candidate: CandidatePlace,
  evidence: DishEvidence,
): VerifiedRestaurant {
  const cleanEvidence = sanitizeEvidence(evidence);
  return {
    placeId: candidate.placeId,
    name: cleanCardText(candidate.name) || candidate.name,
    address: cleanCardText(candidate.address),
    city: cleanCardText(candidate.city),
    lat: candidate.lat,
    lng: candidate.lng,
    distanceMiles: candidate.distanceMiles,
    rating: candidate.rating,
    ratingCount: candidate.ratingCount,
    priceLevel:
      candidate.priceLevel ??
      inferPriceLevelFromPrices([cleanEvidence.price]),
    isOpenNow: candidate.isOpenNow,
    todayHours: candidate.todayHours,
    utcOffsetMinutes: sanitizeUtcOffsetMinutes(candidate.utcOffsetMinutes),
    weekdayDescriptions: candidate.weekdayDescriptions ?? null,
    openingPeriods: candidate.openingPeriods ?? null,
    websiteUri: sanitizeSourceUrl(
      candidate.websiteUri,
      candidate.googleMapsUri,
    ),
    googleMapsUri: candidate.googleMapsUri,
    cuisineLabel: cleanCardText(candidate.cuisineLabel) || 'Restaurant',
    placesHydrated: true,
    evidence: cleanEvidence,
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
  signal?: AbortSignal;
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
      {
        modelOrder: [config.bedrockFastModelId, config.bedrockModelId],
        signal: params.signal,
        timeoutMs: 8_000,
      },
    );
    if (res) return { result: res, usedBedrock: true };
  }
  if (!params.signal?.aborted && isGeminiConfigured()) {
    const res = await invokeGeminiTextJson<ExtractedMenuSnippet>(
      systemPrompt,
      userPrompt,
    );
    if (res) return { result: res, usedBedrock: false };
  }
  return { result: null, usedBedrock: false };
}

interface GroundingQueueItem {
  index: number;
  candidate: CandidatePlace;
  fallbackEvidence: DishEvidence | null;
}

export interface VerifyWaveOptions {
  candidates: CandidatePlace[];
  expansion: DishExpansion;
  cache: DishCacheStore;
  refresh: boolean;
  counters: VerificationRunCounters;
  signal?: AbortSignal;
  onResult: (restaurant: VerifiedRestaurant) => void;
  onProgress: (checkedDelta: number, message: string) => void;
  verifyGroundingBatchFn?: typeof verifyBatchWithBedrockGrounding;
  fetchRestaurantMenuFn?: typeof fetchRestaurantMenu;
  extractDishFromMenuMediaFn?: typeof extractDishFromMenuMedia;
  earlyStopMinVerified?: number;
}

export interface VerifyCandidateWaveResult {
  results: VerifiedRestaurant[];
  verifiedPlaceIds: string[];
  nextOffset: number;
  earlyStopped: boolean;
}

/**
 * Verifies a wave of candidate restaurants against the expanded dish query with
 * NO global waterfall barrier between Stage 3 and Stage 4:
 * 1. SQLite cache (unless refresh=true)
 * 2. Smart website check (skips JS-SPAs/social; parallel HTML/PDF scrape + Nova 2 Lite OCR)
 * 3. Free Places API review snippets (always checked even if website found similar_dish)
 * 4. Streaming live Web Grounding queue (batch size = config.groundingBatchSize, concurrency = config.groundingConcurrency)
 *    that fires immediately as candidates finish Stage 3, preserves verified similar_dish fallbacks,
 *    supports early-stop once enough confirmed/mentioned results are found,
 *    and never caches grounding failures/omissions as cuisine_only.
 */
export async function verifyCandidateWave(
  params: VerifyWaveOptions,
): Promise<VerifyCandidateWaveResult> {
  const {
    candidates,
    expansion,
    cache,
    refresh,
    counters,
    signal,
    onResult,
    onProgress,
    verifyGroundingBatchFn,
    fetchRestaurantMenuFn = fetchRestaurantMenu,
    extractDishFromMenuMediaFn,
  } = params;

  const earlyStopThreshold =
    params.earlyStopMinVerified ?? config.liveEarlyStopMinVerified;

  if (expansion.queryType === 'non_food') {
    return {
      results: [],
      verifiedPlaceIds: [],
      nextOffset: 0,
      earlyStopped: false,
    };
  }

  // Broad cuisine search skips dish-level verification completely
  if (expansion.queryType === 'cuisine') {
    const results: VerifiedRestaurant[] = [];
    const verifiedPlaceIds: string[] = [];
    for (const c of candidates) {
      if (signal?.aborted) break;
      const resolvedWebsite = classifyCardLink(c.websiteUri, {
        googleMapsUri: c.googleMapsUri,
      });
      const restaurant = toVerifiedRestaurant(c, {
        tier: 'confirmed_menu',
        matchedItemName: `${expansion.canonicalName} Cuisine`,
        price: null,
        snippet: `Matched nearby ${expansion.canonicalName} restaurant within your radius.`,
        sourceUrl: resolvedWebsite?.url ?? null,
        sourceLabel: resolvedWebsite?.label ?? null,
        sourceType: 'official_menu',
        modifierMatch: false,
        verifiedAt: Date.now(),
        fromCache: false,
      });
      results.push(restaurant);
      verifiedPlaceIds.push(c.placeId);
      onResult(restaurant);
      onProgress(1, `Found ${c.name}`);
    }
    return {
      results,
      verifiedPlaceIds,
      nextOffset: results.length,
      earlyStopped: false,
    };
  }

  const emitted: VerifiedRestaurant[] = [];
  const verifiedIndices = new Set<number>();
  const verifiedPlaceIds: string[] = [];
  let verifiedPositiveCount = 0;
  let earlyStopTriggered = false;

  const hasGroundingProvider =
    Boolean(verifyGroundingBatchFn) ||
    isBedrockConfigured() ||
    isGeminiConfigured();

  // Streaming Stage 4 grounding queue (dispatches immediately without waiting for slow websites)
  const BATCH_SIZE = config.groundingBatchSize;
  const GROUNDING_CONCURRENCY = config.groundingConcurrency;
  const pendingItems: GroundingQueueItem[] = [];
  const readyBatches: GroundingQueueItem[][] = [];
  let activeGroundingWorkers = 0;
  let stage3Done = false;
  let bedrockGroundingHealthy = isBedrockConfigured();
  let resolveAllGrounding: (() => void) | null = null;
  const allGroundingDone = new Promise<void>((resolve) => {
    resolveAllGrounding = resolve;
  });

  function maybeFinishGrounding() {
    if (
      stage3Done &&
      pendingItems.length === 0 &&
      readyBatches.length === 0 &&
      activeGroundingWorkers === 0
    ) {
      resolveAllGrounding?.();
    }
  }

  function recordEmittedCandidate(
    idx: number,
    restaurant: VerifiedRestaurant,
    progressMsg: string,
  ) {
    if (verifiedIndices.has(idx)) return;
    verifiedIndices.add(idx);
    verifiedPlaceIds.push(restaurant.placeId);
    emitted.push(restaurant);
    onResult(restaurant);
    onProgress(1, progressMsg);

    if (
      restaurant.evidence.tier === 'confirmed_menu' ||
      restaurant.evidence.tier === 'mentioned'
    ) {
      verifiedPositiveCount += 1;
      if (
        earlyStopThreshold > 0 &&
        verifiedPositiveCount >= earlyStopThreshold &&
        !earlyStopTriggered
      ) {
        earlyStopTriggered = true;
        // Stop queuing new grounding batches, but retain candidate index 0 if still unverified
        // so nextOffset is strictly >= 1 and never stalls or re-runs offset 0 on Load More.
        const keepPending = verifiedIndices.has(0)
          ? []
          : pendingItems.filter((item) => item.index === 0);
        pendingItems.length = 0;
        pendingItems.push(...keepPending);
        const zeroInReady = verifiedIndices.has(0)
          ? undefined
          : readyBatches.flat().find((item) => item.index === 0);
        readyBatches.length = 0;
        if (zeroInReady) {
          readyBatches.push([zeroInReady]);
        }
        maybeFinishGrounding();
      }
    }
  }

  async function processGroundingBatch(slice: GroundingQueueItem[]): Promise<void> {
    if (signal?.aborted || slice.length === 0) return;
    const groundingStart = performance.now();
    const groundingWallStart = Date.now();

    const batchInput = {
      candidates: slice.map((item) => ({
        placeId: item.candidate.placeId,
        name: item.candidate.name,
        city: item.candidate.city,
        address: item.candidate.address,
      })),
      canonicalDish: expansion.canonicalName,
      variants: expansion.variants,
      modifiers: expansion.modifiers,
      relatedCousins: expansion.relatedCousins,
      signal,
    };

    let batchResult: GroundedBatchResult = {
      matches: new Map(),
      respondedPlaceIds: new Set(),
      succeeded: false,
    };

    if (verifyGroundingBatchFn && !signal?.aborted) {
      counters.bedrockCalls += 1;
      batchResult = await verifyGroundingBatchFn(batchInput);
    } else {
      if (bedrockGroundingHealthy && !signal?.aborted) {
        counters.bedrockCalls += 1;
        const bedrockRes = await verifyBatchWithBedrockGrounding(batchInput);
        if (bedrockRes.succeeded) {
          batchResult = bedrockRes;
        } else if (!signal?.aborted && isGeminiConfigured()) {
          // Fall back to Gemini for this batch; keep Bedrock enabled for transient timeouts unless Gemini is configured
          bedrockGroundingHealthy = false;
        }
      }

      if (!batchResult.succeeded && !signal?.aborted && isGeminiConfigured()) {
        counters.geminiGroundingCalls += 1;
        batchResult = await verifyBatchWithGeminiGrounding(batchInput);
      }
    }

    recordSpan(
      'live.grounding',
      performance.now() - groundingStart,
      signal?.aborted ? 'aborted' : batchResult.succeeded ? 'ok' : 'error',
      {
        batchSize: slice.length,
        responded: batchResult.respondedPlaceIds.size,
      },
      groundingWallStart,
    );

    if (signal?.aborted) return;

    for (const { index, candidate, fallbackEvidence } of slice) {
      if (signal?.aborted) break;

      const hit = batchResult.matches.get(candidate.placeId);
      const gotExplicitResponse =
        batchResult.succeeded &&
        batchResult.respondedPlaceIds.has(candidate.placeId);

      let finalEvidence: DishEvidence;
      let shouldCache = true;

      const resolvedGroundedSource = hit
        ? classifyCardLink(hit.sourceUrl, {
            sourceType: hit.sourceType,
            googleMapsUri: candidate.googleMapsUri,
          })
        : null;

      // Defense-in-depth: never emit an uncited live web-grounding claim as confirmed_menu
      const isUncitedConfirmed =
        hit?.tier === 'confirmed_menu' && !resolvedGroundedSource;

      if (hit && hit.tier !== 'cuisine_only' && !isUncitedConfirmed) {
        finalEvidence = sanitizeEvidence({
          tier: hit.tier,
          matchedItemName: hit.matchedItemName ?? expansion.canonicalName,
          price: hit.price,
          snippet: hit.snippet,
          sourceUrl: resolvedGroundedSource?.url ?? null,
          sourceLabel: resolvedGroundedSource?.label ?? null,
          sourceType: hit.sourceType,
          modifierMatch: hit.modifierMatch,
          verifiedAt: Date.now(),
          fromCache: false,
        });
      } else if (fallbackEvidence) {
        // Preserve verified similar_dish evidence from website/OCR instead of losing it
        finalEvidence = sanitizeEvidence(fallbackEvidence);
      } else {
        finalEvidence = makeCuisineOnlyEvidence(false);
        // Never poison SQLite cache if grounding failed, timed out, or omitted this placeId
        shouldCache = gotExplicitResponse;
      }

      if (shouldCache) {
        await cache.setVerification(
          candidate.placeId,
          expansion.canonicalName,
          finalEvidence,
          expansion.modifiers,
        );
      }

      const verified = toVerifiedRestaurant(candidate, finalEvidence);
      recordEmittedCandidate(
        index,
        verified,
        `Checked web menus & reviews for ${candidate.name}`,
      );
    }
  }

  function pumpGroundingWorkers() {
    while (
      !signal?.aborted &&
      activeGroundingWorkers < GROUNDING_CONCURRENCY &&
      readyBatches.length > 0
    ) {
      const nextBatch = readyBatches.shift()!;
      activeGroundingWorkers += 1;
      void processGroundingBatch(nextBatch).finally(() => {
        activeGroundingWorkers -= 1;
        pumpGroundingWorkers();
        maybeFinishGrounding();
      });
    }
  }

  function enqueueForGrounding(item: GroundingQueueItem) {
    if (signal?.aborted) return;
    if (earlyStopTriggered) {
      if (item.index === 0 && !verifiedIndices.has(0)) {
        readyBatches.push([item]);
        pumpGroundingWorkers();
      }
      return;
    }
    pendingItems.push(item);
    while (pendingItems.length >= BATCH_SIZE) {
      readyBatches.push(pendingItems.splice(0, BATCH_SIZE));
    }
    pumpGroundingWorkers();
  }

  // Stage 3: Cache + Smart Website Scrape/OCR + Free Reviews (Concurrency = 5)
  const CONCURRENCY = 5;
  let cursor = 0;

  async function stage3Worker(): Promise<void> {
    while (cursor < candidates.length && !signal?.aborted && !earlyStopTriggered) {
      const idx = cursor++;
      const candidate = candidates[idx];

      // 1. Check silent SQLite cache
      if (!refresh) {
        const cachedEvidence = await cache.getVerification(
          candidate.placeId,
          expansion.canonicalName,
          expansion.modifiers,
        );
        if (signal?.aborted || (earlyStopTriggered && idx > 0)) break;
        if (cachedEvidence) {
          counters.cacheHits += 1;
          const sanitizedEvidence = sanitizeCachedEvidence(
            cachedEvidence,
            candidate.googleMapsUri,
          );
          const verified = toVerifiedRestaurant(candidate, sanitizedEvidence);
          recordEmittedCandidate(
            idx,
            verified,
            `Loaded cached verification for ${candidate.name}`,
          );
          continue;
        }
      }

      if (signal?.aborted || (earlyStopTriggered && idx > 0)) break;

      let exactEvidence: DishEvidence | null = null;
      let similarFallback: DishEvidence | null = null;

      // 2. Check direct restaurant website (skips JS-SPAs/social; parallel sub-links; OCR for scanned PDFs/images)
      if (
        candidate.websiteUri &&
        !signal?.aborted &&
        !(earlyStopTriggered && idx > 0)
      ) {
        const menuStart = performance.now();
        const menuWallStart = Date.now();
        const menuBundle = await fetchRestaurantMenuFn(
          candidate.websiteUri,
          signal,
        );
        recordSpan(
          'live.menu_fetch',
          performance.now() - menuStart,
          signal?.aborted ? 'aborted' : menuBundle ? 'ok' : 'error',
          { found: Boolean(menuBundle) },
          menuWallStart,
        );
        if (menuBundle && !signal?.aborted) {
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

            // Only run LLM snippet cleanup if price is missing or excerpt is noisy/long
            const needsCleanup =
              price === null || snippet.length > 140 || expansion.modifiers.length > 0;
            if (needsCleanup && !signal?.aborted) {
              const refined = await refineMenuSnippetWithLlm({
                restaurantName: candidate.name,
                canonicalDish: expansion.canonicalName,
                modifiers: expansion.modifiers,
                rawSnippet: exactHit.snippet,
                signal,
              });
              if (refined.usedBedrock) counters.bedrockCalls += 1;
              if (refined.result) {
                matchedItemName =
                  refined.result.matchedItemName || matchedItemName;
                price = refined.result.price || price;
                if (
                  refined.result.snippet &&
                  findVariantInText(refined.result.snippet, expansion.variants)
                ) {
                  snippet = refined.result.snippet;
                }
                modifierMatch = modifierMatch || refined.result.modifierMatch;
              }
            }

            // Guard against false-positive category mismatches (e.g. "Bánh Canh Cua — crab meat soup" for "Súp Cua")
            const validatedTier = classifyGroundedDishMatch({
              proposedTier: 'confirmed_menu',
              matchedItemName,
              snippet,
              variants: expansion.variants,
              relatedCousins: expansion.relatedCousins,
            });
            if (validatedTier === 'confirmed_menu') {
              const resolvedMenuSource = classifyCardLink(menuBundle.sourceUrl, {
                sourceType: menuBundle.sourceType,
                googleMapsUri: candidate.googleMapsUri,
              });
              exactEvidence = {
                tier: 'confirmed_menu',
                matchedItemName,
                price,
                snippet,
                sourceUrl: resolvedMenuSource?.url ?? null,
                sourceLabel: resolvedMenuSource?.label ?? null,
                sourceType: menuBundle.sourceType,
                modifierMatch,
                verifiedAt: Date.now(),
                fromCache: false,
              };
            }
          }

          if (
            !exactEvidence &&
            menuBundle.scannedMedia &&
            (Boolean(extractDishFromMenuMediaFn) || isBedrockConfigured()) &&
            !signal?.aborted
          ) {
            // 2B. Scanned PDF or menu photo -> AWS Bedrock Amazon Nova 2 Lite multimodal OCR
            counters.bedrockCalls += 1;
            const ocrStart = performance.now();
            const ocrWallStart = Date.now();
            const ocr = await (
              extractDishFromMenuMediaFn ?? extractDishFromMenuMedia
            )({
              restaurantName: candidate.name,
              canonicalDish: expansion.canonicalName,
              variants: expansion.variants,
              modifiers: expansion.modifiers,
              relatedCousins: expansion.relatedCousins,
              bytes: menuBundle.scannedMedia.bytes,
              mediaKind: menuBundle.scannedMedia.mediaKind,
              signal,
            });
            recordSpan(
              'live.ocr',
              performance.now() - ocrStart,
              signal?.aborted ? 'aborted' : ocr ? 'ok' : 'error',
              { mediaKind: menuBundle.scannedMedia.mediaKind, found: Boolean(ocr?.found) },
              ocrWallStart,
            );
            if (ocr?.found) {
              const ocrInputSourceType: VerificationSourceType =
                menuBundle.scannedMedia.mediaKind === 'pdf'
                  ? 'pdf_menu'
                  : 'ocr_menu';
              const resolvedOcrSource = classifyCardLink(
                menuBundle.scannedMedia.url,
                {
                  sourceType: ocrInputSourceType,
                  googleMapsUri: candidate.googleMapsUri,
                },
              );
              const ocrEvidence: DishEvidence = {
                tier: ocr.isSimilarCousin ? 'similar_dish' : 'confirmed_menu',
                matchedItemName:
                  ocr.matchedItemName ?? expansion.canonicalName,
                price: ocr.price,
                snippet: ocr.snippet,
                sourceUrl: resolvedOcrSource?.url ?? null,
                sourceLabel: resolvedOcrSource?.label ?? null,
                sourceType:
                  resolvedOcrSource?.label === 'Menu (PDF)'
                    ? 'pdf_menu'
                    : 'ocr_menu',
                modifierMatch: ocr.modifierMatch,
                verifiedAt: Date.now(),
                fromCache: false,
              };
              if (ocrEvidence.tier === 'confirmed_menu') {
                exactEvidence = ocrEvidence;
              } else {
                similarFallback = ocrEvidence;
              }
            }
          }

          // 2C. Close cousin match in text if no exact match yet
          if (
            !exactEvidence &&
            !similarFallback &&
            expansion.relatedCousins.length > 0
          ) {
            const cousinHit = findVariantInText(
              menuBundle.extractedText,
              expansion.relatedCousins,
            );
            if (cousinHit) {
              const resolvedCousinSource = classifyCardLink(
                menuBundle.sourceUrl,
                {
                  sourceType: menuBundle.sourceType,
                  googleMapsUri: candidate.googleMapsUri,
                },
              );
              similarFallback = {
                tier: 'similar_dish',
                matchedItemName: cousinHit.variant,
                price: cousinHit.price,
                snippet: cousinHit.snippet,
                sourceUrl: resolvedCousinSource?.url ?? null,
                sourceLabel: resolvedCousinSource?.label ?? null,
                sourceType: menuBundle.sourceType,
                modifierMatch: false,
                verifiedAt: Date.now(),
                fromCache: false,
              };
            }
          }
        }
      }

      if (signal?.aborted) break;

      // 3. Always scan free Places API review snippets if no exact menu confirmation yet
      // (even if 2B/2C found a similar_dish!)
      if (!exactEvidence && candidate.reviews.length > 0) {
        const allReviews = candidate.reviews.map((r) => r.text).join('\n');
        const reviewHit = findVariantInText(allReviews, expansion.variants);
        if (reviewHit) {
          const isMultiDish = Boolean(
            expansion.selectedDishes && expansion.selectedDishes.length > 1,
          );
          const candidateItemName =
            expansion.queryType === 'vibe' || isMultiDish
              ? reviewHit.variant
              : expansion.canonicalName;
          const validatedReviewTier = classifyGroundedDishMatch({
            proposedTier: 'mentioned',
            matchedItemName: reviewHit.variant,
            snippet: reviewHit.snippet,
            variants: expansion.variants,
            relatedCousins: expansion.relatedCousins,
          });
          if (validatedReviewTier === 'mentioned') {
            exactEvidence = {
              tier: 'mentioned',
              matchedItemName: candidateItemName,
              price: reviewHit.price,
              snippet: reviewHit.snippet,
              sourceUrl: null,
              sourceLabel: null,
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
      }

      if (signal?.aborted) break;

      if (exactEvidence) {
        const cleanExact = sanitizeEvidence(exactEvidence);
        await cache.setVerification(
          candidate.placeId,
          expansion.canonicalName,
          cleanExact,
          expansion.modifiers,
        );
        const verified = toVerifiedRestaurant(candidate, cleanExact);
        recordEmittedCandidate(idx, verified, `Verified ${candidate.name}`);
      } else if (earlyStopTriggered && idx > 0) {
        break;
      } else if (hasGroundingProvider) {
        // Push immediately into streaming Stage 4 grounding queue (carrying any similarFallback)
        enqueueForGrounding({
          index: idx,
          candidate,
          fallbackEvidence: similarFallback,
        });
      } else {
        const finalEvidence = sanitizeEvidence(
          similarFallback ?? makeCuisineOnlyEvidence(false),
        );
        await cache.setVerification(
          candidate.placeId,
          expansion.canonicalName,
          finalEvidence,
          expansion.modifiers,
        );
        const verified = toVerifiedRestaurant(candidate, finalEvidence);
        recordEmittedCandidate(idx, verified, `Checked ${candidate.name}`);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () =>
      stage3Worker(),
    ),
  );

  // Flush any remaining partial grounding batch and wait for active grounding workers
  stage3Done = true;
  if (!signal?.aborted && pendingItems.length > 0) {
    const flushItems = earlyStopTriggered
      ? pendingItems.filter((item) => item.index === 0 && !verifiedIndices.has(0))
      : pendingItems.slice();
    pendingItems.length = 0;
    if (flushItems.length > 0) {
      readyBatches.push(flushItems);
      pumpGroundingWorkers();
    }
  }
  maybeFinishGrounding();

  if (!signal?.aborted) {
    await allGroundingDone;
  }

  let nextOffset = candidates.length;
  for (let i = 0; i < candidates.length; i++) {
    if (!verifiedIndices.has(i)) {
      nextOffset = i;
      break;
    }
  }

  return {
    results: emitted,
    verifiedPlaceIds,
    nextOffset,
    earlyStopped: earlyStopTriggered,
  };
}
