import { GoogleGenAI } from '@google/genai';
import type { VerificationSourceType } from '../../../shared/types.js';
import { config } from '../config.js';
import { extractJsonFromText } from '../utils/text.js';
import {
  classifyGroundedDishMatch,
  findMatchingCitation,
  type CitationCandidate,
} from './dishMatcher.js';
import type {
  GroundedBatchResult,
  GroundedCandidateInput,
  GroundedVerificationMatch,
} from './bedrock.js';
import { recordApiUsage } from '../telemetry/context.js';
import { estimateGeminiCostUsd } from '../telemetry/pricing.js';

let geminiClient: GoogleGenAI | null = null;

function getClient(): GoogleGenAI | null {
  if (!config.geminiApiKey) return null;
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({ apiKey: config.geminiApiKey });
  }
  return geminiClient;
}

export function isGeminiConfigured(): boolean {
  return config.geminiApiKey.length > 0;
}

export async function invokeGeminiTextJson<T>(
  systemPrompt: string,
  userPrompt: string,
): Promise<T | null> {
  const client = getClient();
  if (!client) return null;
  const startedAt = performance.now();

  try {
    const response = await client.models.generateContent({
      model: config.geminiModelId,
      contents: userPrompt,
      config: {
        systemInstruction: systemPrompt,
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    });
    const text = response.text ?? '';
    const parsed = extractJsonFromText<T>(text);
    recordApiUsage({
      provider: 'gemini',
      operation: 'text_json',
      modelOrSku: config.geminiModelId,
      inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
      requestUnits: 1,
      estCostUsd: estimateGeminiCostUsd(false, 1),
      latencyMs: performance.now() - startedAt,
      status: parsed !== null ? 'ok' : 'error',
      errorMessage: parsed !== null ? null : 'invalid_json_output',
    });
    return parsed;
  } catch (error) {
    recordApiUsage({
      provider: 'gemini',
      operation: 'text_json',
      modelOrSku: config.geminiModelId,
      requestUnits: 0,
      estCostUsd: 0,
      latencyMs: performance.now() - startedAt,
      status: 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    console.warn('[gemini] Text invocation failed:', (error as Error).message);
    return null;
  }
}

interface RawGroundingResponse {
  results: Array<{
    placeId: string;
    tier: 'confirmed_menu' | 'mentioned' | 'similar_dish' | 'cuisine_only';
    matchedItemName: string | null;
    price: string | null;
    snippet: string | null;
    sourceUrl: string | null;
    sourceLabel: string | null;
    sourceType: VerificationSourceType;
    modifierMatch: boolean;
  }>;
}

/**
 * Live Google Search Grounding verification via Gemini API (optional fallback).
 * Mirrors Bedrock's deterministic anti-hallucination filter, strict grounded-URL
 * whitelisting, stop-word-filtered citation matching, and respondedPlaceIds tracking.
 */
export async function verifyBatchWithGeminiGrounding(params: {
  candidates: GroundedCandidateInput[];
  canonicalDish: string;
  variants: string[];
  modifiers: string[];
  relatedCousins: string[];
  signal?: AbortSignal;
}): Promise<GroundedBatchResult> {
  const matches = new Map<string, GroundedVerificationMatch>();
  const respondedPlaceIds = new Set<string>();
  const client = getClient();
  if (!client || params.candidates.length === 0 || params.signal?.aborted) {
    return { matches, respondedPlaceIds, succeeded: false };
  }

  const listText = params.candidates
    .map(
      (c, i) =>
        `${i + 1}. placeId="${c.placeId}" | Name="${c.name}" | City="${c.city}" | Address="${c.address}"`,
    )
    .join('\n');

  const prompt = [
    `You are verifying whether ${params.candidates.length === 1 ? 'this Bay Area restaurant serves' : 'these Bay Area restaurants serve'} "${params.canonicalDish}".`,
    `Accepted exact dish names/translations: ${params.variants.join(', ')}.`,
    params.modifiers.length > 0
      ? `User modifiers to check if mentioned: ${params.modifiers.join(', ')}.`
      : '',
    params.relatedCousins.length > 0
      ? `Close cousins from other traditions (classify ONLY as "similar_dish", never "confirmed_menu"): ${params.relatedCousins.join(', ')}.`
      : '',
    '',
    'Search menus (official sites, Toast, Square, Yelp menu, DoorDash, Uber Eats, Fantuan) AND customer mentions (Yelp reviews, Google reviews, r/bayarea, r/SanJose, r/FoodSanFrancisco, food blogs):',
    listText,
    '',
    'Return ONLY a JSON object with shape:',
    '{"results":[{"placeId":"...","tier":"confirmed_menu"|"mentioned"|"similar_dish"|"cuisine_only","matchedItemName":string|null,"price":string|null,"snippet":string|null,"sourceUrl":string|null,"sourceLabel":string|null,"sourceType":"official_menu"|"delivery_menu"|"web_review"|"reddit"|"none","modifierMatch":boolean}]}',
    '',
    'Strict anti-hallucination rules:',
    '- Include one entry in "results" for every listed placeId.',
    '- Use "confirmed_menu" ONLY if you found an actual menu listing for an accepted exact dish (include exact menu item name & price if shown).',
    '- Use "mentioned" ONLY if diners, reviews, Reddit posts, or food articles specifically mention this restaurant serving an accepted exact dish.',
    '- Use "similar_dish" ONLY if it serves one of the listed close cousins rather than an exact dish.',
    '- Otherwise use "cuisine_only" with nulls.',
    '- NEVER guess or invent menu items, prices, or URLs. Keep snippets factual and <= 180 chars.',
  ]
    .filter(Boolean)
    .join('\n');

  const startedAt = performance.now();
  try {
    const response = await client.models.generateContent({
      model: config.geminiModelId,
      contents: prompt,
      config: {
        temperature: 0.1,
        tools: [{ googleSearch: {} }],
      },
    });

    recordApiUsage({
      provider: 'gemini',
      operation: 'google_search_grounding',
      modelOrSku: config.geminiModelId,
      inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
      requestUnits: 1,
      estCostUsd: estimateGeminiCostUsd(true, 1),
      latencyMs: performance.now() - startedAt,
      status: params.signal?.aborted ? 'aborted' : 'ok',
    });

    if (params.signal?.aborted) {
      return { matches, respondedPlaceIds, succeeded: false };
    }

    const groundingChunks =
      response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const groundedCitations: CitationCandidate[] = groundingChunks
      .map((chunk) => ({
        url: chunk.web?.uri?.trim() ?? '',
        title: chunk.web?.title ?? null,
      }))
      .filter((u) => u.url.length > 0);
    const verifiedUrlSet = new Set(groundedCitations.map((c) => c.url));

    const parsed = extractJsonFromText<RawGroundingResponse>(
      response.text ?? '',
    );

    if (!parsed?.results || !Array.isArray(parsed.results)) {
      return { matches, respondedPlaceIds, succeeded: false };
    }

    for (const item of parsed.results) {
      if (!item.placeId) continue;
      respondedPlaceIds.add(item.placeId);

      const tier = classifyGroundedDishMatch({
        proposedTier: item.tier ?? 'cuisine_only',
        matchedItemName: item.matchedItemName ?? null,
        snippet: item.snippet ?? null,
        variants: params.variants,
        relatedCousins: params.relatedCousins,
      });

      if (tier === 'cuisine_only') {
        matches.set(item.placeId, {
          placeId: item.placeId,
          tier: 'cuisine_only',
          matchedItemName: null,
          price: null,
          snippet: null,
          sourceUrl: null,
          sourceLabel: null,
          sourceType: 'none',
          modifierMatch: false,
        });
        continue;
      }

      // Strictly whitelist URLs against groundingMetadata chunks
      let sourceUrl: string | null =
        item.sourceUrl && verifiedUrlSet.has(item.sourceUrl)
          ? item.sourceUrl
          : null;
      let sourceLabel = item.sourceLabel;

      if (!sourceUrl && groundedCitations.length > 0) {
        const candidateName =
          params.candidates.find((c) => c.placeId === item.placeId)?.name ?? '';
        const matchingChunk = findMatchingCitation(
          candidateName,
          groundedCitations,
        );
        if (matchingChunk) {
          sourceUrl = matchingChunk.url;
          sourceLabel = sourceLabel ?? matchingChunk.title ?? 'Web source';
        }
      }

      matches.set(item.placeId, {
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
      });
    }

    return { matches, respondedPlaceIds, succeeded: true };
  } catch (error) {
    recordApiUsage({
      provider: 'gemini',
      operation: 'google_search_grounding',
      modelOrSku: config.geminiModelId,
      requestUnits: 0,
      estCostUsd: 0,
      latencyMs: performance.now() - startedAt,
      status: params.signal?.aborted ? 'aborted' : 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    if (!params.signal?.aborted) {
      console.warn(
        '[gemini] Search grounding batch failed:',
        (error as Error).message,
      );
    }
    return { matches, respondedPlaceIds, succeeded: false };
  }
}
