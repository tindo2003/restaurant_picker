import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
} from '@aws-sdk/client-bedrock-runtime';
import { config } from '../config.js';
import { extractJsonFromText } from '../utils/text.js';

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

export async function invokeBedrockJson<T>(
  systemPrompt: string,
  userPrompt: string,
  maxTokens = 900,
): Promise<T | null> {
  if (!isBedrockConfigured()) return null;
  try {
    const command = new ConverseCommand({
      modelId: config.bedrockModelId,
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

    return extractJsonFromText<T>(text);
  } catch (error) {
    console.warn('[bedrock] Text invocation failed:', (error as Error).message);
    return null;
  }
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
