import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
  type Tool,
} from '@aws-sdk/client-bedrock-runtime';
import type { VerificationSourceType } from '../../../shared/types.js';
import { config } from '../config.js';
import { extractJsonFromText, findVariantInText } from '../utils/text.js';

let bedrockClient: BedrockRuntimeClient | null = null;

function getClient(): BedrockRuntimeClient {
  if (!bedrockClient) {
    bedrockClient = new BedrockRuntimeClient({ region: config.awsRegion });
  }
  return bedrockClient;
}

export function isBedrockConfigured(): boolean {
  return config.hasAwsCredentials;
}

/**
 * Fast text JSON invocation using Amazon Nova Micro by default (~400-600ms),
 * automatically falling back to Nova 2 Lite if the fast model fails.
 */
export async function invokeBedrockJson<T>(
  systemPrompt: string,
  userPrompt: string,
  maxTokens = 900,
): Promise<T | null> {
  if (!isBedrockConfigured()) return null;

  const modelOrder = Array.from(
    new Set([config.bedrockFastModelId, config.bedrockModelId]),
  );

  for (const modelId of modelOrder) {
    try {
      const command = new ConverseCommand({
        modelId,
        system: [{ text: systemPrompt }],
        messages: [
          {
            role: 'user',
            content: [{ text: userPrompt }],
          },
        ],
        inferenceConfig: {
          maxTokens,
          temperature: 0.1,
        },
      });

      const response = await getClient().send(command);
      const text = (response.output?.message?.content ?? [])
        .map((block) => ('text' in block && block.text ? block.text : ''))
        .join('\n');

      const parsed = extractJsonFromText<T>(text);
      if (parsed !== null) return parsed;
    } catch (error) {
      console.warn(
        `[bedrock] Text invocation failed (${modelId}):`,
        (error as Error).message,
      );
    }
  }

  return null;
}

export interface BedrockMenuOcrResult {
  found: boolean;
  isSimilarCousin: boolean;
  matchedItemName: string | null;
  price: string | null;
  snippet: string | null;
  modifierMatch: boolean;
}

/**
 * Uses AWS Bedrock Amazon Nova 2 Lite multimodal vision to inspect a scanned PDF
 * or menu photo directly for a specific dish (supports Vietnamese diacritics, CJK, multi-column menus).
 */
export async function extractDishFromMenuMedia(params: {
  restaurantName: string;
  canonicalDish: string;
  variants: string[];
  modifiers: string[];
  relatedCousins: string[];
  bytes: Uint8Array;
  mediaKind: 'pdf' | 'png' | 'jpeg' | 'webp';
}): Promise<BedrockMenuOcrResult | null> {
  if (!isBedrockConfigured()) return null;

  try {
    const mediaBlock: ContentBlock =
      params.mediaKind === 'pdf'
        ? {
            document: {
              format: 'pdf',
              name: 'restaurant-menu',
              source: { bytes: params.bytes },
            },
          }
        : {
            image: {
              format: params.mediaKind,
              source: { bytes: params.bytes },
            },
          };

    const prompt = [
      `Inspect this restaurant menu for "${params.restaurantName}".`,
      `Target dish: "${params.canonicalDish}".`,
      `Accepted dish spellings/translations: ${params.variants.join(', ')}.`,
      params.modifiers.length > 0
        ? `User also prefers modifiers: ${params.modifiers.join(', ')}.`
        : '',
      params.relatedCousins.length > 0
        ? `Close cousin dishes (different tradition — mark isSimilarCousin=true instead of exact match): ${params.relatedCousins.join(', ')}.`
        : '',
      `Return ONLY valid JSON matching:`,
      `{"found": boolean, "isSimilarCousin": boolean, "matchedItemName": string|null, "price": string|null, "snippet": string|null, "modifierMatch": boolean}`,
      `Rules: Only set found=true if the menu literally lists the target dish (or a close cousin with isSimilarCousin=true). Preserve exact menu title & price verbatim. Keep snippet <= 160 chars.`,
    ]
      .filter(Boolean)
      .join('\n');

    const command = new ConverseCommand({
      modelId: config.bedrockModelId,
      messages: [
        {
          role: 'user',
          content: [mediaBlock, { text: prompt }],
        },
      ],
      inferenceConfig: {
        maxTokens: 450,
        temperature: 0.0,
      },
    });

    const response = await getClient().send(command);
    const text = (response.output?.message?.content ?? [])
      .map((block) => ('text' in block && block.text ? block.text : ''))
      .join('\n');

    return extractJsonFromText<BedrockMenuOcrResult>(text);
  } catch (error) {
    console.warn(
      `[bedrock] Multimodal OCR failed for ${params.restaurantName}:`,
      (error as Error).message,
    );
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

interface NovaCitationRef {
  url: string;
  title: string | null;
}

function extractNovaCitations(blocks: unknown[]): NovaCitationRef[] {
  const urls: NovaCitationRef[] = [];
  const seen = new Set<string>();

  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const citationsContent = (rawBlock as { citationsContent?: { citations?: unknown[] } })
      .citationsContent;
    const citations = citationsContent?.citations ?? [];
    for (const c of citations) {
      if (!c || typeof c !== 'object') continue;
      const loc = (
        c as {
          location?: {
            web?: { url?: string; domain?: string };
          };
          title?: string;
        }
      ).location?.web;
      const url = loc?.url?.trim();
      if (url && !seen.has(url)) {
        seen.add(url);
        urls.push({
          url,
          title: (c as { title?: string }).title ?? loc?.domain ?? null,
        });
      }
    }
  }

  return urls;
}

/**
 * Batched live Web Grounding via AWS Bedrock Amazon Nova 2 Lite (`nova_grounding` systemTool).
 * Searches Yelp menus, DoorDash/UberEats/Fantuan listings, reviews, and Bay Area Reddit threads
 * using AWS credits — removing the need for a separate Gemini API key.
 */
export async function verifyBatchWithBedrockGrounding(params: {
  candidates: GroundedCandidateInput[];
  canonicalDish: string;
  variants: string[];
  modifiers: string[];
  relatedCousins: string[];
}): Promise<{
  matches: Map<string, GroundedVerificationMatch>;
  succeeded: boolean;
}> {
  const matches = new Map<string, GroundedVerificationMatch>();
  if (!isBedrockConfigured() || params.candidates.length === 0) {
    return { matches, succeeded: false };
  }

  const listText = params.candidates
    .map(
      (c, i) =>
        `${i + 1}. placeId="${c.placeId}" | Name="${c.name}" | City="${c.city}" | Address="${c.address}"`,
    )
    .join('\n');

  const prompt = [
    `Use live web search to verify which of these Bay Area restaurants serve "${params.canonicalDish}".`,
    `Accepted exact dish names/translations: ${params.variants.join(', ')}.`,
    params.modifiers.length > 0
      ? `User modifiers to check if mentioned: ${params.modifiers.join(', ')}.`
      : '',
    params.relatedCousins.length > 0
      ? `Close cousins from other traditions (classify ONLY as "similar_dish", never "confirmed_menu"): ${params.relatedCousins.join(', ')}.`
      : '',
    '',
    'Check online menus (official sites, Toast, Square, Yelp menu, DoorDash, Uber Eats, Fantuan) AND diner mentions (Yelp reviews, Google reviews, r/bayarea, r/SanJose, r/FoodSanFrancisco, food blogs) for each restaurant:',
    listText,
    '',
    'Return ONLY a JSON object with shape:',
    '{"results":[{"placeId":"...","tier":"confirmed_menu"|"mentioned"|"similar_dish"|"cuisine_only","matchedItemName":string|null,"price":string|null,"snippet":string|null,"sourceUrl":string|null,"sourceLabel":string|null,"sourceType":"official_menu"|"delivery_menu"|"web_review"|"reddit"|"none","modifierMatch":boolean}]}',
    '',
    'Strict anti-hallucination rules:',
    '- Use "confirmed_menu" ONLY if you found an actual menu listing for the exact dish (include exact menu item name & price if shown).',
    '- Use "mentioned" ONLY if diners, reviews, Reddit posts, or food articles specifically mention this restaurant serving the exact dish.',
    '- Do NOT match a different dish category just because it shares an ingredient (for example, do NOT match crab noodle soups like "mì tôm cua", "bánh canh cua", or "bún riêu" as "súp cua").',
    '- Use "similar_dish" ONLY if it serves one of the listed close cousins rather than the exact dish.',
    '- Otherwise use "cuisine_only" with nulls.',
    '- NEVER guess or invent menu items, prices, or URLs. Keep snippets factual and <= 180 chars.',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const novaGroundingTool = {
      systemTool: { name: 'nova_grounding' },
    } as unknown as Tool;

    const command = new ConverseCommand({
      modelId: config.bedrockModelId,
      messages: [
        {
          role: 'user',
          content: [{ text: prompt }],
        },
      ],
      toolConfig: {
        tools: [novaGroundingTool],
      },
      inferenceConfig: {
        maxTokens: 1600,
        temperature: 0.1,
      },
    });

    const response = await getClient().send(command);
    const blocks = (response.output?.message?.content ?? []) as unknown[];
    const text = blocks
      .map((block) =>
        block && typeof block === 'object' && 'text' in block
          ? String((block as { text?: string }).text ?? '')
          : '',
      )
      .join('\n');

    const citations = extractNovaCitations(blocks);
    const parsed = extractJsonFromText<RawGroundingResponse>(text);

    if (!parsed?.results || !Array.isArray(parsed.results)) {
      return { matches, succeeded: true };
    }

    for (const item of parsed.results) {
      if (!item.placeId) continue;

      let tier = item.tier ?? 'cuisine_only';
      const combinedText = `${item.matchedItemName ?? ''} ${item.snippet ?? ''}`.trim();

      // Deterministic anti-hallucination guard: reject false positives like "Bún Riêu Cua" or "Nem Cua Bể"
      if (tier === 'confirmed_menu' || tier === 'mentioned') {
        const matchesExact = findVariantInText(combinedText, params.variants);
        if (!matchesExact) {
          const matchesCousin =
            params.relatedCousins.length > 0 &&
            findVariantInText(combinedText, params.relatedCousins);
          tier = matchesCousin ? 'similar_dish' : 'cuisine_only';
        }
      }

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

      // Only trust URLs actually returned in AWS Bedrock citationsContent (never model-invented URLs)
      const verifiedUrlSet = new Set(citations.map((c) => c.url));
      let sourceUrl: string | null =
        item.sourceUrl && verifiedUrlSet.has(item.sourceUrl)
          ? item.sourceUrl
          : null;
      let sourceLabel = item.sourceLabel;

      if (!sourceUrl && citations.length > 0) {
        const candidateName =
          params.candidates
            .find((c) => c.placeId === item.placeId)
            ?.name.toLowerCase() ?? '';
        const tokens = candidateName
          .split(/\s+/)
          .filter((t) => t.length >= 3);
        const matchingCitation = citations.find((g) => {
          const hay = `${g.title ?? ''} ${g.url}`.toLowerCase();
          return tokens.some((tok) => hay.includes(tok));
        });
        if (matchingCitation) {
          sourceUrl = matchingCitation.url;
          sourceLabel = sourceLabel ?? matchingCitation.title ?? 'Web source';
        }
      }

      matches.set(item.placeId, {
        placeId: item.placeId,
        tier,
        matchedItemName: item.matchedItemName ?? null,
        price: item.price ?? null,
        snippet: item.snippet ?? null,
        sourceUrl,
        sourceLabel: sourceUrl ? sourceLabel ?? 'Web Menu / Reviews' : 'Web Verification',
        sourceType: item.sourceType ?? 'none',
        modifierMatch: Boolean(item.modifierMatch),
      });
    }

    return { matches, succeeded: true };
  } catch (error) {
    console.warn(
      '[bedrock] Nova Web Grounding batch failed:',
      (error as Error).message,
    );
    return { matches, succeeded: false };
  }
}
