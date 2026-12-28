import { GoogleGenAI } from '@google/genai';
import type { VerificationSourceType } from '../../../shared/types.js';
import { config } from '../config.js';
import { extractJsonFromText } from '../utils/text.js';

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
    return extractJsonFromText<T>(text);
  } catch (error) {
    console.warn('[gemini] Text invocation failed:', (error as Error).message);
    return null;
  }
}

export interface GroundedCandidateInput {
  placeId: string;
  name: string;
  city: string;
  address: string;
}

export interface GroundedVerificationMatch {
  placeId: string;
  tier: 'confirmed_menu' | 'mentioned' | 'similar_dish' | 'cuisine_only';
  matchedItemName: string | null;
  price: string | null;
  snippet: string | null;
  sourceUrl: string | null;
  sourceLabel: string | null;
  sourceType: VerificationSourceType;
  modifierMatch: boolean;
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
 * Batched Google Search Grounding verification via Gemini API.
 * Checks Yelp menus, DoorDash/UberEats/Fantuan listings, reviews, and Bay Area Reddit threads
 * for up to 5-6 restaurants per call to keep grounding quota minimal.
 */
export async function verifyBatchWithGeminiGrounding(params: {
  candidates: GroundedCandidateInput[];
  canonicalDish: string;
  variants: string[];
  modifiers: string[];
  relatedCousins: string[];
}): Promise<Map<string, GroundedVerificationMatch>> {
  const output = new Map<string, GroundedVerificationMatch>();
  const client = getClient();
  if (!client || params.candidates.length === 0) return output;

  const listText = params.candidates
    .map(
      (c, i) =>
        `${i + 1}. placeId="${c.placeId}" | Name="${c.name}" | City="${c.city}" | Address="${c.address}"`,
    )
    .join('\n');

  const prompt = [
    `You are verifying which specific Bay Area restaurants actually serve "${params.canonicalDish}".`,
    `Accepted exact dish names/translations: ${params.variants.join(', ')}.`,
    params.modifiers.length > 0
      ? `User modifiers to check if mentioned: ${params.modifiers.join(', ')}.`
      : '',
    params.relatedCousins.length > 0
      ? `Close cousins from other traditions (classify ONLY as "similar_dish", never "confirmed_menu"): ${params.relatedCousins.join(', ')}.`
      : '',
    '',
    'Search menus (official sites, Toast, Square, Yelp menu, DoorDash, Uber Eats, Fantuan) AND customer mentions (Yelp reviews, Google reviews, r/bayarea, r/SanJose, r/FoodSanFrancisco, food blogs) for each restaurant below:',
    listText,
    '',
    'Return ONLY a JSON object with shape:',
    '{"results":[{"placeId":"...","tier":"confirmed_menu"|"mentioned"|"similar_dish"|"cuisine_only","matchedItemName":string|null,"price":string|null,"snippet":string|null,"sourceUrl":string|null,"sourceLabel":string|null,"sourceType":"official_menu"|"delivery_menu"|"web_review"|"reddit"|"none","modifierMatch":boolean}]}',
    '',
    'Strict anti-hallucination rules:',
    '- Use "confirmed_menu" ONLY if you found an actual menu listing for the dish (include exact menu item name & price if shown).',
    '- Use "mentioned" ONLY if diners, reviews, Reddit posts, or food articles specifically mention this restaurant serving the dish.',
    '- Use "similar_dish" ONLY if it serves one of the listed close cousins rather than the exact dish.',
    '- Otherwise use "cuisine_only" with nulls.',
    '- NEVER guess or invent menu items, prices, or URLs. Keep snippets factual and <= 180 chars.',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const response = await client.models.generateContent({
      model: config.geminiModelId,
      contents: prompt,
      config: {
        temperature: 0.1,
        tools: [{ googleSearch: {} }],
      },
    });

    // Extract verified grounding URLs returned by Google Search tool
    const groundingChunks =
      response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const groundedUrls = groundingChunks
      .map((chunk) => ({
        uri: chunk.web?.uri ?? null,
        title: chunk.web?.title ?? null,
      }))
      .filter((u): u is { uri: string; title: string | null } => Boolean(u.uri));

    const parsed = extractJsonFromText<RawGroundingResponse>(
      response.text ?? '',
    );

    if (!parsed?.results || !Array.isArray(parsed.results)) {
      return output;
    }

    for (const item of parsed.results) {
      if (!item.placeId) continue;

      let sourceUrl = item.sourceUrl;
      let sourceLabel = item.sourceLabel;

      // Prefer a real URL from grounding metadata if the model omitted one
      if (!sourceUrl && groundedUrls.length > 0 && item.tier !== 'cuisine_only') {
        const nameLower =
          params.candidates
            .find((c) => c.placeId === item.placeId)
            ?.name.toLowerCase() ?? '';
        const matchingChunk = groundedUrls.find(
          (g) =>
            (g.title && g.title.toLowerCase().includes(nameLower.split(' ')[0])) ||
            g.uri.toLowerCase().includes(nameLower.split(' ')[0]),
        );
        if (matchingChunk) {
          sourceUrl = matchingChunk.uri;
          sourceLabel = sourceLabel ?? matchingChunk.title ?? 'Web source';
        }
      }

      output.set(item.placeId, {
        placeId: item.placeId,
        tier: item.tier ?? 'cuisine_only',
        matchedItemName: item.matchedItemName ?? null,
        price: item.price ?? null,
        snippet: item.snippet ?? null,
        sourceUrl: sourceUrl ?? null,
        sourceLabel: sourceLabel ?? null,
        sourceType: item.sourceType ?? 'none',
        modifierMatch: Boolean(item.modifierMatch),
      });
    }
  } catch (error) {
    console.warn(
      '[gemini] Search grounding batch failed:',
      (error as Error).message,
    );
  }

  return output;
}
