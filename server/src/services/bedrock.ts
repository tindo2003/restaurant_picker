import { AsyncLocalStorage } from 'node:async_hooks';
import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
  type ContentBlock,
  type Tool,
} from '@aws-sdk/client-bedrock-runtime';
import type { VerificationSourceType } from '../../../shared/types.js';
import { config } from '../config.js';
import type { StageBMode, StageBVerdict } from '../db/cache.js';
import { extractJsonFromText } from '../utils/text.js';
import {
  finalizeGroundedEvidence,
  type CitationCandidate,
} from './dishMatcher.js';
import { recordApiUsage } from '../telemetry/context.js';
import {
  estimateBedrockConverseCostUsd,
  estimateCohereEmbedCostUsd,
  estimateCohereEmbedTokens,
} from '../telemetry/pricing.js';

export type { StageBMode, StageBVerdict };

export interface BedrockModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

/**
 * Reference USD pricing per 1M tokens for AWS Bedrock models used by DishMap
 * (prod inference, embeddings, and evaluation judges).
 */
export const BEDROCK_MODEL_PRICING: Record<string, BedrockModelPricing> = {
  'us.anthropic.claude-haiku-4-5-20251001-v1:0': { inputPerMillionUsd: 1.0, outputPerMillionUsd: 5.0 },
  'us.anthropic.claude-sonnet-4-6': { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  'us.amazon.nova-2-lite-v1:0': { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 },
  'us.amazon.nova-pro-v1:0': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 3.2 },
  'us.amazon.nova-micro-v1:0': { inputPerMillionUsd: 0.035, outputPerMillionUsd: 0.14 },
  'deepseek.v3.2': { inputPerMillionUsd: 0.62, outputPerMillionUsd: 1.85 },
  'cohere.embed-multilingual-v3': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.0 },
};

const DEFAULT_MODEL_PRICING: BedrockModelPricing = {
  inputPerMillionUsd: 1.0,
  outputPerMillionUsd: 4.0,
};

export function estimateBedrockCostUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const exact = BEDROCK_MODEL_PRICING[modelId];
  let pricing = exact;
  if (!pricing) {
    const lower = modelId.toLowerCase();
    if (lower.includes('cohere.embed')) pricing = BEDROCK_MODEL_PRICING['cohere.embed-multilingual-v3'];
    else if (lower.includes('haiku')) pricing = BEDROCK_MODEL_PRICING['us.anthropic.claude-haiku-4-5-20251001-v1:0'];
    else if (lower.includes('sonnet')) pricing = BEDROCK_MODEL_PRICING['us.anthropic.claude-sonnet-4-6'];
    else if (lower.includes('deepseek')) pricing = BEDROCK_MODEL_PRICING['deepseek.v3.2'];
    else if (lower.includes('nova-micro')) pricing = BEDROCK_MODEL_PRICING['us.amazon.nova-micro-v1:0'];
    else if (lower.includes('nova-pro')) pricing = BEDROCK_MODEL_PRICING['us.amazon.nova-pro-v1:0'];
    else if (lower.includes('nova')) pricing = BEDROCK_MODEL_PRICING['us.amazon.nova-2-lite-v1:0'];
    else pricing = DEFAULT_MODEL_PRICING;
  }
  const usd =
    (Math.max(0, inputTokens) / 1_000_000) * pricing.inputPerMillionUsd +
    (Math.max(0, outputTokens) / 1_000_000) * pricing.outputPerMillionUsd;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

export interface BedrockUsageByModel {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface BedrockUsageSummary {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  byModel: Record<string, BedrockUsageByModel>;
}

interface BedrockUsageScopeState {
  summary: BedrockUsageSummary;
  maxBudgetUsd?: number;
}

export class BedrockBudgetExceededError extends Error {
  public readonly spentUsd: number;
  public readonly maxBudgetUsd: number;

  constructor(spentUsd: number, maxBudgetUsd: number) {
    super(
      `Bedrock budget cap exceeded: spent $${spentUsd.toFixed(4)} >= max $${maxBudgetUsd.toFixed(4)}`,
    );
    this.name = 'BedrockBudgetExceededError';
    this.spentUsd = spentUsd;
    this.maxBudgetUsd = maxBudgetUsd;
  }
}

const usageScopeStorage = new AsyncLocalStorage<BedrockUsageScopeState>();

function createEmptyUsageSummary(): BedrockUsageSummary {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    byModel: {},
  };
}

export function assertWithinBedrockBudget(): void {
  const scope = usageScopeStorage.getStore();
  if (
    scope &&
    scope.maxBudgetUsd !== undefined &&
    scope.maxBudgetUsd >= 0 &&
    scope.summary.estimatedCostUsd >= scope.maxBudgetUsd
  ) {
    throw new BedrockBudgetExceededError(
      scope.summary.estimatedCostUsd,
      scope.maxBudgetUsd,
    );
  }
}

const assertWithinBudget = assertWithinBedrockBudget;

export function recordBedrockUsage(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const cost = estimateBedrockCostUsd(modelId, inputTokens, outputTokens);
  const scope = usageScopeStorage.getStore();
  if (scope) {
    scope.summary.calls += 1;
    scope.summary.inputTokens += Math.max(0, inputTokens);
    scope.summary.outputTokens += Math.max(0, outputTokens);
    scope.summary.estimatedCostUsd =
      Math.round((scope.summary.estimatedCostUsd + cost) * 1_000_000) / 1_000_000;

    const cur = scope.summary.byModel[modelId] ?? {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    };
    cur.calls += 1;
    cur.inputTokens += Math.max(0, inputTokens);
    cur.outputTokens += Math.max(0, outputTokens);
    cur.estimatedCostUsd =
      Math.round((cur.estimatedCostUsd + cost) * 1_000_000) / 1_000_000;
    scope.summary.byModel[modelId] = cur;
  }
  return cost;
}

export function getActiveBedrockUsage(): BedrockUsageSummary | null {
  const scope = usageScopeStorage.getStore();
  if (!scope) return null;
  const byModelCopy: Record<string, BedrockUsageByModel> = {};
  for (const [modelId, stats] of Object.entries(scope.summary.byModel)) {
    byModelCopy[modelId] = { ...stats };
  }
  return {
    ...scope.summary,
    byModel: byModelCopy,
  };
}

export async function runWithBedrockUsageScope<T>(
  fn: () => Promise<T>,
  options: { maxBudgetUsd?: number } = {},
): Promise<{ result: T; usage: BedrockUsageSummary }> {
  const state: BedrockUsageScopeState = {
    summary: createEmptyUsageSummary(),
    maxBudgetUsd: options.maxBudgetUsd,
  };
  const result = await usageScopeStorage.run(state, fn);
  return { result, usage: state.summary };
}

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

function createTimedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Bedrock request timed out')), timeoutMs);

  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export function isBedrockThrottlingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof BedrockBudgetExceededError) return false;
  const err = error as {
    name?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = err.$metadata?.httpStatusCode;
  if (status === 429 || status === 503) return true;
  const name = err.name ?? '';
  if (
    name === 'ThrottlingException' ||
    name === 'TooManyRequestsException' ||
    name === 'ServiceUnavailableException' ||
    name === 'ModelNotReadyException'
  ) {
    return true;
  }
  const msg = err.message ?? '';
  return /too many requests|throttl|rate exceeded|service unavailable/i.test(msg);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface BedrockRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (attempt: number, delayMs: number, error: Error) => void;
}

/**
 * Retries transient AWS Bedrock throttling/503 responses with bounded exponential
 * backoff + jitter while respecting AbortSignal and budget caps.
 */
export async function withBedrockThrottleRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: BedrockRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 600);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 4_000);
  const sleep = options.sleepFn ?? sleepWithAbort;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('Aborted');
    }
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (
        attempt >= maxAttempts ||
        options.signal?.aborted ||
        !isBedrockThrottlingError(error)
      ) {
        throw error;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * Math.min(250, Math.max(1, expDelay * 0.25)));
      const delayMs = expDelay + jitter;
      options.onRetry?.(attempt, delayMs, error as Error);
      await sleep(delayMs, options.signal);
    }
  }

  throw lastError;
}

export interface InvokeBedrockJsonOptions {
  modelOrder?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  temperature?: number;
  operation?: string;
}

export interface InvokeBedrockJsonMetaResult<T> {
  data: T;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
}

/**
 * Structured JSON invocation via AWS Bedrock Converse API returning both parsed
 * payload and measured token/cost/latency metadata.
 */
export async function invokeBedrockJsonWithMeta<T>(
  systemPrompt: string,
  userPrompt: string,
  maxTokens = 900,
  options: InvokeBedrockJsonOptions = {},
): Promise<InvokeBedrockJsonMetaResult<T> | null> {
  if (!isBedrockConfigured() || options.signal?.aborted) return null;

  const modelOrder = Array.from(
    new Set(
      options.modelOrder && options.modelOrder.length > 0
        ? options.modelOrder
        : [config.bedrockFastModelId, config.bedrockModelId],
    ),
  );
  const timeoutMs = options.timeoutMs ?? config.bedrockTimeoutMs;
  const temperature = options.temperature ?? 0.1;
  const operation = options.operation ?? 'converse_json';

  for (const modelId of modelOrder) {
    if (options.signal?.aborted) return null;
    const startedAt = performance.now();
    let timedOut = false;
    try {
      const response = await withBedrockThrottleRetry(
        async () => {
          assertWithinBudget();
          const { signal, cleanup } = createTimedSignal(timeoutMs, options.signal);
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
                temperature,
              },
            });
            return await getClient().send(command, { abortSignal: signal });
          } finally {
            if (signal.aborted && !options.signal?.aborted) {
              timedOut = true;
            }
            cleanup();
          }
        },
        {
          signal: options.signal,
          onRetry: (attempt, delayMs) => {
            console.warn(
              `[bedrock] Throttled (${modelId}), retrying (${attempt}/3) in ${delayMs}ms...`,
            );
          },
        },
      );

      const inputTokens = response.usage?.inputTokens ?? 0;
      const outputTokens = response.usage?.outputTokens ?? 0;
      const estimatedCostUsd = recordBedrockUsage(modelId, inputTokens, outputTokens);

      const text = (response.output?.message?.content ?? [])
        .map((block) => ('text' in block && block.text ? block.text : ''))
        .join('\n');

      const parsed = extractJsonFromText<T>(text);
      const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
      recordApiUsage({
        provider: 'bedrock',
        operation,
        modelOrSku: modelId,
        inputTokens,
        outputTokens,
        requestUnits: 1,
        estCostUsd: estimateBedrockConverseCostUsd({
          modelId,
          inputTokens,
          outputTokens,
        }),
        latencyMs,
        status: parsed !== null ? 'ok' : 'error',
        errorMessage: parsed !== null ? null : 'invalid_json_output',
      });
      if (parsed !== null) {
        return {
          data: parsed,
          modelId,
          inputTokens,
          outputTokens,
          estimatedCostUsd,
          latencyMs,
        };
      }
    } catch (error) {
      if (error instanceof BedrockBudgetExceededError) throw error;
      const isExternalAbort = Boolean(options.signal?.aborted);
      recordApiUsage({
        provider: 'bedrock',
        operation,
        modelOrSku: modelId,
        requestUnits: 1,
        estCostUsd: 0,
        latencyMs: performance.now() - startedAt,
        status: isExternalAbort
          ? 'aborted'
          : timedOut
            ? 'timeout'
            : 'error',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      if (isExternalAbort) return null;
      console.warn(
        `[bedrock] Text invocation failed (${modelId}):`,
        (error as Error).message,
      );
    }
  }

  return null;
}

/**
 * Structured JSON invocation via AWS Bedrock Converse API with hard timeout,
 * AbortSignal propagation, and ordered model fallback.
 */
export async function invokeBedrockJson<T>(
  systemPrompt: string,
  userPrompt: string,
  maxTokens = 900,
  options: InvokeBedrockJsonOptions = {},
): Promise<T | null> {
  const res = await invokeBedrockJsonWithMeta<T>(
    systemPrompt,
    userPrompt,
    maxTokens,
    options,
  );
  return res ? res.data : null;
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
  signal?: AbortSignal;
}): Promise<BedrockMenuOcrResult | null> {
  if (!isBedrockConfigured() || params.signal?.aborted) return null;

  const { signal, cleanup } = createTimedSignal(
    config.bedrockTimeoutMs,
    params.signal,
  );
  const startedAt = performance.now();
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

    assertWithinBudget();
    const response = await getClient().send(command, { abortSignal: signal });
    const inputTokens = response.usage?.inputTokens ?? 0;
    const outputTokens = response.usage?.outputTokens ?? 0;
    recordBedrockUsage(config.bedrockModelId, inputTokens, outputTokens);
    const text = (response.output?.message?.content ?? [])
      .map((block) => ('text' in block && block.text ? block.text : ''))
      .join('\n');
    const parsed = extractJsonFromText<BedrockMenuOcrResult>(text);
    recordApiUsage({
      provider: 'bedrock',
      operation: 'menu_ocr',
      modelOrSku: config.bedrockModelId,
      inputTokens,
      outputTokens,
      requestUnits: 1,
      estCostUsd: estimateBedrockConverseCostUsd({
        modelId: config.bedrockModelId,
        inputTokens,
        outputTokens,
      }),
      latencyMs: performance.now() - startedAt,
      status: parsed !== null ? 'ok' : 'error',
      errorMessage: parsed !== null ? null : 'invalid_json_output',
    });

    return parsed;
  } catch (error) {
    if (error instanceof BedrockBudgetExceededError) throw error;
    recordApiUsage({
      provider: 'bedrock',
      operation: 'menu_ocr',
      modelOrSku: config.bedrockModelId,
      requestUnits: 1,
      estCostUsd: 0,
      latencyMs: performance.now() - startedAt,
      status: params.signal?.aborted
        ? 'aborted'
        : signal.aborted
          ? 'timeout'
          : 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    if (!params.signal?.aborted) {
      console.warn(
        `[bedrock] Multimodal OCR failed for ${params.restaurantName}:`,
        (error as Error).message,
      );
    }
    return null;
  } finally {
    cleanup();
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

export interface GroundedBatchResult {
  matches: Map<string, GroundedVerificationMatch>;
  respondedPlaceIds: Set<string>;
  succeeded: boolean;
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

function extractNovaCitations(blocks: unknown[]): CitationCandidate[] {
  const urls: CitationCandidate[] = [];
  const seen = new Set<string>();

  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const citationsContent = (
      rawBlock as { citationsContent?: { citations?: unknown[] } }
    ).citationsContent;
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
 * Live Web Grounding via AWS Bedrock Amazon Nova 2 Lite (`nova_grounding` systemTool).
 * Enforces hard per-call timeout, AbortSignal cancellation, deterministic variant/cousin
 * classification, and stop-word-filtered `citationsContent`-only URL attribution.
 */
export async function verifyBatchWithBedrockGrounding(params: {
  candidates: GroundedCandidateInput[];
  canonicalDish: string;
  rawQuery?: string;
  variants: string[];
  modifiers: string[];
  relatedCousins: string[];
  isVibe?: boolean;
  isCuisine?: boolean;
  signal?: AbortSignal;
}): Promise<GroundedBatchResult> {
  const matches = new Map<string, GroundedVerificationMatch>();
  const respondedPlaceIds = new Set<string>();

  if (
    !isBedrockConfigured() ||
    params.candidates.length === 0 ||
    params.signal?.aborted
  ) {
    return { matches, respondedPlaceIds, succeeded: false };
  }

  const listText = params.candidates
    .map(
      (c, i) =>
        `${i + 1}. placeId="${c.placeId}" | Name="${c.name}" | City="${c.city}" | Address="${c.address}"`,
    )
    .join('\n');

  const prompt = [
    `Use live web search to verify whether ${params.candidates.length === 1 ? 'this Bay Area restaurant serves' : 'these Bay Area restaurants serve'} "${params.canonicalDish}".`,
    `Accepted exact dish names/translations: ${params.variants.join(', ')}.`,
    params.modifiers.length > 0
      ? `User modifiers to check if mentioned: ${params.modifiers.join(', ')}.`
      : '',
    params.relatedCousins.length > 0
      ? `Close cousins from other traditions (classify ONLY as "similar_dish", never "confirmed_menu"): ${params.relatedCousins.join(', ')}.`
      : '',
    '',
    'Check online menus (official sites, Toast, Square, Yelp menu, DoorDash, Uber Eats, Fantuan) AND diner mentions (Yelp reviews, Google reviews, r/bayarea, r/SanJose, r/FoodSanFrancisco, food blogs):',
    listText,
    '',
    'Return ONLY a JSON object with shape:',
    '{"results":[{"placeId":"...","tier":"confirmed_menu"|"mentioned"|"similar_dish"|"cuisine_only","matchedItemName":string|null,"price":string|null,"snippet":string|null,"sourceUrl":string|null,"sourceLabel":string|null,"sourceType":"official_menu"|"delivery_menu"|"web_review"|"reddit"|"none","modifierMatch":boolean}]}',
    '',
    'Strict anti-hallucination rules:',
    '- Include one entry in "results" for every listed placeId.',
    '- Use "confirmed_menu" ONLY if you found an actual menu listing for an accepted exact dish (include exact menu item name & price if shown).',
    '- Use "mentioned" ONLY if diners, reviews, Reddit posts, or food articles specifically mention this restaurant serving an accepted exact dish.',
    '- Do NOT match a different dish category just because it shares an ingredient (for example, do NOT match crab noodle soups like "mì tôm cua", "bánh canh cua", or "bún riêu" as "súp cua").',
    '- For meat or seafood dishes when the user did NOT request vegetarian/vegan/chay: classify vegetarian, vegan, chay, or mock-meat substitutes (including dishes at vegetarian/vegan restaurants) as "similar_dish", NEVER "confirmed_menu" or "mentioned".',
    '- If the user explicitly requested vegetarian, vegan, or chay, classify non-vegetarian meat/seafood dishes AND unmarked dishes at non-vegetarian restaurants (not explicitly labeled vegetarian/vegan/chay/veggie) as "cuisine_only", NEVER "confirmed_menu", "mentioned", or "similar_dish".',
    '- Use "similar_dish" ONLY if it serves one of the listed close cousins or a vegetarian substitute for a meat/seafood dish rather than an exact dish.',
    '- Otherwise use "cuisine_only" with nulls.',
    '- Your "snippet" MUST quote the actual menu item line or review sentence mentioning the dish (never quote a different menu item or omit the dish name).',
    '- NEVER guess or invent menu items, prices, or URLs. Keep snippets factual and <= 180 chars.',
  ]
    .filter(Boolean)
    .join('\n');

  const { signal, cleanup } = createTimedSignal(
    config.bedrockTimeoutMs,
    params.signal,
  );
  const startedAt = performance.now();
  let retries = 0;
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
        maxTokens: 1400,
        temperature: 0.1,
      },
    });

    let response;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        assertWithinBudget();
        response = await getClient().send(command, { abortSignal: signal });
        recordBedrockUsage(
          config.bedrockModelId,
          response.usage?.inputTokens ?? 0,
          response.usage?.outputTokens ?? 0,
        );
        break;
      } catch (err) {
        if (err instanceof BedrockBudgetExceededError) throw err;
        const msg = String((err as Error)?.message ?? '');
        const isThrottle =
          msg.includes('Too many requests') ||
          String((err as Error)?.name ?? '').includes('Throttling');
        if (!isThrottle || attempt === 1 || signal.aborted) {
          throw err;
        }
        retries += 1;
        await new Promise((r) =>
          setTimeout(r, 900 + Math.floor(Math.random() * 500)),
        );
      }
    }
    if (!response) {
      return { matches, respondedPlaceIds, succeeded: false };
    }
    const inputTokens = response.usage?.inputTokens ?? 0;
    const outputTokens = response.usage?.outputTokens ?? 0;
    const blocks = (response.output?.message?.content ?? []) as unknown[];
    const text = blocks
      .map((block) =>
        block && typeof block === 'object' && 'text' in block
          ? String((block as { text?: string }).text ?? '')
          : '',
      )
      .join('\n');

    const citations = extractNovaCitations(blocks);
    const verifiedUrlSet = new Set(citations.map((c) => c.url));
    const parsed = extractJsonFromText<RawGroundingResponse>(text);
    const hasValidResults = Boolean(
      parsed?.results && Array.isArray(parsed.results),
    );

    recordApiUsage({
      provider: 'bedrock',
      operation: 'nova_grounding',
      modelOrSku: config.bedrockModelId,
      inputTokens,
      outputTokens,
      requestUnits: 1,
      estCostUsd: estimateBedrockConverseCostUsd({
        modelId: config.bedrockModelId,
        inputTokens,
        outputTokens,
        usedNovaGrounding: true,
      }),
      latencyMs: performance.now() - startedAt,
      status: hasValidResults ? 'ok' : 'error',
      retries,
      errorMessage: hasValidResults ? null : 'invalid_json_output',
      usedNovaGrounding: true,
    });

    if (!hasValidResults || !parsed) {
      return { matches, respondedPlaceIds, succeeded: false };
    }

    for (const item of parsed.results) {
      if (!item.placeId) continue;
      respondedPlaceIds.add(item.placeId);

      const candidateName =
        params.candidates.find((c) => c.placeId === item.placeId)?.name ?? '';

      matches.set(
        item.placeId,
        finalizeGroundedEvidence({
          item,
          candidateName,
          variants: params.variants,
          relatedCousins: params.relatedCousins,
          citations,
          verifiedUrlSet,
          rawQuery: params.rawQuery ?? params.canonicalDish,
          canonicalQueryName: params.canonicalDish,
          modifiers: params.modifiers,
          isVibe: params.isVibe,
          isCuisine: params.isCuisine,
        }),
      );
    }

    return { matches, respondedPlaceIds, succeeded: true };
  } catch (error) {
    if (error instanceof BedrockBudgetExceededError) throw error;
    recordApiUsage({
      provider: 'bedrock',
      operation: 'nova_grounding',
      modelOrSku: config.bedrockModelId,
      requestUnits: 1,
      estCostUsd: 0,
      latencyMs: performance.now() - startedAt,
      status: params.signal?.aborted
        ? 'aborted'
        : signal.aborted
          ? 'timeout'
          : 'error',
      retries,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    if (!params.signal?.aborted) {
      console.warn(
        '[bedrock] Nova Web Grounding batch failed:',
        (error as Error).message,
      );
    }
    return { matches, respondedPlaceIds, succeeded: false };
  } finally {
    cleanup();
  }
}

/**
 * Embeds a single search query via AWS Bedrock Cohere Multilingual v3 (`int8`, 1024-D)
 * with `input_type: "search_query"` for Track 3 Tier 0 hybrid vector search.
 */
export async function embedQueryCohereInt8(
  queryText: string,
  options: {
    modelId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<{ vector: Int8Array; l2Norm: number } | null> {
  const cleaned = queryText.trim();
  if (!cleaned || !isBedrockConfigured() || options.signal?.aborted) {
    return null;
  }

  const modelId = options.modelId ?? config.cohereEmbedModelId;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const startedAt = performance.now();
  const truncated = cleaned.slice(0, 1800);
  const estTokens = estimateCohereEmbedTokens(truncated);
  let timedOut = false;

  try {
    const body = JSON.stringify({
      texts: [truncated],
      input_type: 'search_query',
      embedding_types: ['int8'],
      truncate: 'END',
    });

    const response = await withBedrockThrottleRetry(
      async () => {
        assertWithinBudget();
        const { signal, cleanup } = createTimedSignal(timeoutMs, options.signal);
        try {
          const command = new InvokeModelCommand({
            modelId,
            contentType: 'application/json',
            accept: 'application/json',
            body: new TextEncoder().encode(body),
          });
          return await getClient().send(command, { abortSignal: signal });
        } finally {
          if (signal.aborted && !options.signal?.aborted) {
            timedOut = true;
          }
          cleanup();
        }
      },
      {
        signal: options.signal,
        onRetry: (attempt, delayMs) => {
          console.warn(
            `[bedrock] Cohere throttled (${modelId}), retrying (${attempt}/3) in ${delayMs}ms...`,
          );
        },
      },
    );
    recordBedrockUsage(modelId, Math.max(1, estTokens), 0);
    const rawJson = new TextDecoder().decode(response.body);
    const parsed = JSON.parse(rawJson) as {
      embeddings?: { int8?: number[][] } | number[][];
    };

    const rawVectors = Array.isArray(parsed.embeddings)
      ? parsed.embeddings
      : parsed.embeddings?.int8;

    if (!Array.isArray(rawVectors) || !Array.isArray(rawVectors[0])) {
      recordApiUsage({
        provider: 'bedrock',
        operation: 'cohere_embed',
        modelOrSku: modelId,
        inputTokens: estTokens,
        requestUnits: 1,
        estCostUsd: estimateCohereEmbedCostUsd(estTokens),
        latencyMs: performance.now() - startedAt,
        status: 'error',
        errorMessage: 'empty_embedding_response',
        isCohereEmbed: true,
      });
      return null;
    }

    recordApiUsage({
      provider: 'bedrock',
      operation: 'cohere_embed',
      modelOrSku: modelId,
      inputTokens: estTokens,
      requestUnits: 1,
      estCostUsd: estimateCohereEmbedCostUsd(estTokens),
      latencyMs: performance.now() - startedAt,
      status: 'ok',
      isCohereEmbed: true,
    });

    const raw = rawVectors[0];
    const vector = new Int8Array(raw.length);
    let sumSq = 0;
    for (let i = 0; i < raw.length; i++) {
      const clamped = Math.max(-128, Math.min(127, Math.round(Number(raw[i]) || 0)));
      vector[i] = clamped;
      sumSq += clamped * clamped;
    }

    return {
      vector,
      l2Norm: Math.sqrt(sumSq),
    };
  } catch (error) {
    if (error instanceof BedrockBudgetExceededError) throw error;
    recordApiUsage({
      provider: 'bedrock',
      operation: 'cohere_embed',
      modelOrSku: modelId,
      inputTokens: 0,
      requestUnits: 1,
      estCostUsd: 0,
      latencyMs: performance.now() - startedAt,
      status: options.signal?.aborted
        ? 'aborted'
        : timedOut
          ? 'timeout'
          : 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
      isCohereEmbed: true,
    });
    if (!options.signal?.aborted) {
      console.warn(
        `[bedrock] Cohere query embed failed (${modelId}):`,
        (error as Error).message,
      );
    }
    return null;
  }
}

interface RawHydeExpansion {
  isNonFood?: boolean;
  hydeText?: string | null;
  canonicalTitle?: string | null;
}

/**
 * Generates a concise 35-50 word HyDE sensory + concrete Bay Area dish expansion
 * for abstract vibe/craving queries before embedding with Cohere `search_query`.
 */
export async function generateHydeQueryExpansion(
  rawQuery: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{
  hydeText: string;
  canonicalTitle: string | null;
  modelId: string;
  isNonFood?: boolean;
} | null> {
  const cleaned = rawQuery.trim();
  if (!cleaned || !isBedrockConfigured() || options.signal?.aborted) {
    return null;
  }

  const systemPrompt =
    'You are a San Francisco Bay Area culinary search assistant. Expand food cravings into concrete menu language for multilingual semantic dish retrieval, and flag clearly non-food queries. Return ONLY valid JSON.';
  const userPrompt = [
    `User search query: "${cleaned}"`,
    'First decide whether this query is food/dish/drink/cuisine/craving related. If it is clearly NOT food (everyday objects, tools, electronics, non-food topics, or random gibberish), return ONLY JSON: {"isNonFood": true, "canonicalTitle": null, "hydeText": null} — never fabricate menu text for non-food queries. When in doubt about an unfamiliar word that could be an obscure, regional, or misspelled dish, treat it as food ("isNonFood": false).',
    'Otherwise write a 35-50 word hypothetical menu description combining key sensory cues (flavor, texture, temperature, broth/sauce) and 4-6 concrete dishes commonly found on Santa Clara County / Bay Area restaurant menus (including Vietnamese, Chinese, Taiwanese, Japanese, Korean, Thai, Mexican, Indian, or American names where relevant).',
    'Return ONLY JSON: {"isNonFood": false, "canonicalTitle": "<2-4 word clean title>", "hydeText": "<35-50 word menu-style sensory & dish text>"}',
  ].join('\n');

  const parsed = await invokeBedrockJson<RawHydeExpansion>(
    systemPrompt,
    userPrompt,
    240,
    {
      modelOrder: [config.bedrockExpandModelId, config.bedrockFastModelId],
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 8_000,
      temperature: 0.15,
      operation: 'hyde_expand',
    },
  );

  if (parsed?.isNonFood === true) {
    return {
      hydeText: '',
      canonicalTitle: null,
      modelId: config.bedrockExpandModelId,
      isNonFood: true,
    };
  }

  const hydeText = parsed?.hydeText?.trim();
  if (!hydeText) return null;

  return {
    hydeText,
    canonicalTitle: parsed?.canonicalTitle?.trim() || null,
    modelId: config.bedrockExpandModelId,
  };
}

export interface StageBCandidateInput {
  id: string;
  signatureHash: string;
  rawName: string;
  canonicalName: string;
  nativeName?: string | null;
  category?: string | null;
  description?: string | null;
  restaurantName?: string | null;
  dietaryTags?: string[] | null;
  isVegetarianContext?: boolean;
}

export interface StageBClassifyParams {
  rawQuery: string;
  baseQuery?: string;
  modifiers?: string[];
  mode: StageBMode;
  candidates: StageBCandidateInput[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface StageBClassifyResult {
  verdicts: Map<string, StageBVerdict>;
  modelId: string;
}

function normalizeStageBVerdict(raw: unknown): StageBVerdict | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'exact' || v === 'similar' || v === 'reject') return v;
  return null;
}

/**
 * Strictly validates a Stage B JSON payload against the candidate ID -> signatureHash map.
 * Returns null if malformed or truncated (< 50% of candidates answered) so callers fail closed
 * or fall back to the secondary Bedrock model.
 */
export function parseStageBVerdictsResponse(
  rawPayload: unknown,
  candidates: StageBCandidateInput[],
): Map<string, StageBVerdict> | null {
  if (!rawPayload || typeof rawPayload !== 'object' || candidates.length === 0) {
    return null;
  }

  const idToHash = new Map<string, string>();
  const validHashes = new Set<string>();
  for (const c of candidates) {
    idToHash.set(c.id, c.signatureHash);
    validHashes.add(c.signatureHash);
  }

  const verdictsNode = (rawPayload as { verdicts?: unknown }).verdicts;
  if (!verdictsNode || typeof verdictsNode !== 'object') {
    return null;
  }

  const out = new Map<string, StageBVerdict>();

  const record = (rawId: string, rawVerdict: unknown) => {
    const verdict = normalizeStageBVerdict(rawVerdict);
    if (!verdict) return;
    const key = rawId.trim();
    const sigHash = idToHash.get(key) ?? (validHashes.has(key) ? key : undefined);
    if (sigHash) {
      out.set(sigHash, verdict);
    }
  };

  if (Array.isArray(verdictsNode)) {
    for (const item of verdictsNode) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as { id?: unknown; verdict?: unknown };
      if (obj.id !== undefined && obj.id !== null) {
        record(String(obj.id), obj.verdict);
      }
    }
  } else {
    for (const [k, v] of Object.entries(verdictsNode as Record<string, unknown>)) {
      record(k, v);
    }
  }

  const minRequired = Math.max(1, Math.ceil(candidates.length * 0.5));
  if (out.size < minRequired) {
    return null;
  }

  return out;
}

export function formatStageBCandidateLine(c: StageBCandidateInput): string {
  const parts: string[] = [c.rawName.trim() || c.canonicalName.trim()];
  const canon = c.canonicalName.trim();
  if (canon && canon.toLowerCase() !== parts[0].toLowerCase()) {
    parts.push(`canon: ${canon}`);
  }
  const native = c.nativeName?.trim();
  if (
    native &&
    native.toLowerCase() !== parts[0].toLowerCase() &&
    native.toLowerCase() !== canon.toLowerCase()
  ) {
    parts.push(`native: ${native}`);
  }
  const cat = c.category?.trim();
  if (cat) {
    parts.push(`cat: ${cat.slice(0, 48)}`);
  }
  const rest = c.restaurantName?.trim();
  if (rest) {
    parts.push(`rest: ${rest.slice(0, 60)}`);
  }
  const cleanTags = (c.dietaryTags ?? [])
    .map((t) => t.trim())
    .filter(Boolean);
  if (cleanTags.length > 0) {
    parts.push(`tags: ${cleanTags.slice(0, 6).join(', ')}`);
  }
  if (c.isVegetarianContext) {
    parts.push('[VEGETARIAN/MOCK-MEAT]');
  }
  const desc = c.description?.trim().replace(/\s+/g, ' ');
  if (desc) {
    parts.push(`desc: ${desc.length > 120 ? `${desc.slice(0, 117)}…` : desc}`);
  }
  return `${c.id}. ${parts.join(' | ')}`;
}

export function buildStageBPrompt(params: StageBClassifyParams): {
  systemPrompt: string;
  userPrompt: string;
} {
  const candidateLines = params.candidates
    .map(formatStageBCandidateLine)
    .join('\n');

  const systemPrompt =
    'You are a San Francisco Bay Area multilingual culinary dish classifier. Judge candidate restaurant menu items strictly against the user query. Return ONLY a single valid JSON object with no markdown prose.';

  const modifiersLine =
    params.modifiers && params.modifiers.length > 0
      ? `User modifiers/preferences: ${params.modifiers.join(', ')}`
      : '';

  const criteriaLines =
    params.mode === 'dish'
      ? [
          `User dish query: "${params.rawQuery.trim()}"`,
          params.baseQuery &&
          params.baseQuery.trim().toLowerCase() !==
            params.rawQuery.trim().toLowerCase()
            ? `Core dish: "${params.baseQuery.trim()}"`
            : '',
          modifiersLine,
          '',
          'Classify EVERY candidate into strictly one of three verdicts:',
          '- "exact": The menu item IS the requested dish (allow spelling, diacritic, native/English translation, or size/combo variants of the same dish — e.g. for "súp cua", "Soup Măng Cua" and "Crab & Asparagus Soup" made with real crab are "exact"). If the query includes hours ("open late") or optional toppings ("with quail egg"), still mark the core dish "exact" even when the menu title omits toppings or hours. Dietary rules: (a) When the user searches for a meat or seafood dish (e.g. "súp cua", "crab soup", "bún bò huế", "phở bò", "hainanese chicken rice") WITHOUT requesting vegetarian/vegan/chay, vegetarian/vegan/chay/mock-meat substitutes (e.g. "Súp Măng Cua Chay", "Veggie Crab Soup", or items from a vegetarian/vegan restaurant marked [VEGETARIAN/MOCK-MEAT]) MUST be classified as "similar", NEVER "exact". (b) When the user explicitly requests "vegetarian", "vegan", "chay", "meatless", or "plant-based", mark matching vegetarian/vegan versions (or items marked [VEGETARIAN/MOCK-MEAT]) "exact", and mark BOTH non-vegetarian meat/seafood versions AND unmarked dishes at non-vegetarian restaurants (not explicitly labeled vegetarian/vegan/chay/veggie and without [VEGETARIAN/MOCK-MEAT], e.g. unmarked "House Pho" or "Original Ramen" which may use bone broth or fish sauce) "reject". (c) For inherently vegetarian-friendly dishes with no animal protein specified in the query (e.g. "bánh bèo", "bánh mì", "pad thai", "tom yum", "mapo tofu"), vegetarian variants may still be "exact". (d) If the user requested an exclusion constraint ("without pork", "no shrimp") and the item clearly contradicts it, do NOT mark "exact".',
          '- "similar": A close culinary cousin in the same dish neighborhood or adjacent tradition, OR a vegetarian/vegan/chay/mock-meat substitute for a non-vegetarian meat/seafood query (e.g. for "súp cua", "Súp Măng Cua Chay", vegetarian-restaurant crab soup, crab noodle soups like "Bún Riêu Cua" or "Bánh Canh Cua", or Cantonese "Crab & Corn Soup" are "similar").',
          '- "reject": A different dish, wrong category, unrelated cuisine, non-vegetarian or unmarked dish at a non-vegetarian restaurant when the user requested vegetarian/vegan/chay, or lexical/vector noise (e.g. for "súp cua", "Phở", "Bún Bò Huế", "Tarta de Queso de Cuatro Quesos", "Four Cheese Tart", "Sopes", "Gỏi Cuốn" are "reject").',
        ]
      : [
          `User craving/vibe query: "${params.rawQuery.trim()}"`,
          modifiersLine,
          '',
          'Classify EVERY candidate into strictly one of three verdicts for thematic & sensory culinary fit:',
          '- "exact": Strong culinary, flavor, texture, temperature, and mood match — a diner with this exact craving would be delighted to order it.',
          '- "similar": Partial or looser thematic fit — shares some sensory cues or mood, but not a bullseye match.',
          '- "reject": Unrelated dish, wrong mood/flavor/temperature, non-vegetarian or unmarked dish at a non-vegetarian restaurant when the user requested vegetarian/vegan/chay, or retrieval noise.',
        ];

  const userPrompt = [
    ...criteriaLines.filter(Boolean),
    '',
    'Candidates:',
    candidateLines,
    '',
    `Return ONLY valid JSON with an entry for every candidate ID listed above:`,
    `{"verdicts":{"${params.candidates[0]?.id ?? '1'}":"exact"|"similar"|"reject",...}}`,
  ].join('\n');

  return { systemPrompt, userPrompt };
}

/**
 * Stage B Listwise LLM Classifier for Tier 0 Local Menu Index.
 * Evaluates up to ~40 deduplicated dish candidates in a single compact Bedrock call
 * (Claude Haiku 4.5 primary -> Amazon Nova 2 Lite fallback) using mode-aware criteria
 * (`dish` strict culinary equivalence vs `vibe` thematic/sensory culinary fit).
 * Returns null on error, timeout, or invalid JSON so callers fail closed.
 */
export async function classifyDishCandidatesListwise(
  params: StageBClassifyParams,
): Promise<StageBClassifyResult | null> {
  if (
    !isBedrockConfigured() ||
    params.candidates.length === 0 ||
    params.signal?.aborted
  ) {
    return null;
  }

  const { systemPrompt, userPrompt } = buildStageBPrompt(params);

  const maxTokens = Math.max(
    420,
    Math.min(2600, params.candidates.length * 26 + 140),
  );
  const modelOrder = Array.from(
    new Set([config.bedrockExpandModelId, config.bedrockFastModelId]),
  );

  for (const modelId of modelOrder) {
    if (params.signal?.aborted) return null;
    const raw = await invokeBedrockJson<unknown>(
      systemPrompt,
      userPrompt,
      maxTokens,
      {
        modelOrder: [modelId],
        signal: params.signal,
        timeoutMs: params.timeoutMs ?? config.bedrockTimeoutMs,
        temperature: 0.0,
        operation: 'stage_b_classify',
      },
    );
    const verdicts = parseStageBVerdictsResponse(raw, params.candidates);
    if (verdicts) {
      return { verdicts, modelId };
    }
    if (!params.signal?.aborted) {
      console.warn(
        `[bedrock] Stage B classification returned invalid/incomplete verdicts (${modelId})`,
      );
    }
  }

  return null;
}
