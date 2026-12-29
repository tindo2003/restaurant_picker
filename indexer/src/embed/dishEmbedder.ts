import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { config } from '../config.js';
import type { MenuStore } from '../db/store.js';
import type { DishEmbeddingUpsert, DishForEmbeddingRow } from '../types.js';
import type { BudgetTracker } from '../utils/budget.js';
import { normalizeText, sha256 } from '../utils/text.js';

export interface DishEmbeddingTextInput {
  raw_name: string;
  canonical_name: string;
  native_name?: string | null;
  category?: string | null;
  description?: string | null;
  flavor_tags?: string[] | string | null;
  dietary_tags?: string[] | string | null;
  vibe_cues?: string | null;
  restaurant_name: string;
}

export interface CohereEmbedBatchResult {
  vectors: Int8Array[];
  dims: number;
  estimatedTokens: number;
}

export type EmbedBatchFn = (
  texts: string[],
  inputType: 'search_document' | 'search_query',
  modelId: string,
) => Promise<CohereEmbedBatchResult>;

export interface EmbedStageOptions {
  limit?: number;
  onlyGolden?: boolean;
  force?: boolean;
  modelId?: string;
  batchSize?: number;
  batchDelayMs?: number;
  restaurantIds?: number[];
  shouldStop?: () => boolean;
  onProgress?: (msg: string) => void;
  embedBatchFn?: EmbedBatchFn;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface EmbedStageSummary {
  modelId: string;
  dims: number;
  totalMainDishes: number;
  skippedUnchanged: number;
  embedded: number;
  batchesProcessed: number;
  failedBatches: number;
  estimatedTokens: number;
}

const MAX_EMBED_TEXT_CHARS = 1800;

function parseStringTags(raw: string[] | string | null | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t).trim()).filter(Boolean);
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((t) => String(t).trim()).filter(Boolean);
    }
  } catch {
    // Fall back to comma-separated text if non-JSON
    return raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Builds deterministic text for Cohere Multilingual v3 embedding of a main dish (`is_addon = 0`).
 * Includes `canonical_name` whenever distinct from `raw_name` so extracted English dish names
 * enrich sparse native-script menu items without needing re-extraction.
 */
export function buildDishEmbeddingText(dish: DishEmbeddingTextInput): string {
  const parts: string[] = [];

  const rawName = dish.raw_name.trim();
  const canonicalName = dish.canonical_name.trim();
  const nativeName = dish.native_name?.trim() || '';

  if (rawName) parts.push(rawName);

  const normRaw = normalizeText(rawName);
  const normCanonical = normalizeText(canonicalName);
  if (canonicalName && normCanonical && normCanonical !== normRaw) {
    parts.push(`(${canonicalName})`);
  }

  const normNative = normalizeText(nativeName);
  if (
    nativeName &&
    normNative &&
    normNative !== normRaw &&
    normNative !== normCanonical
  ) {
    parts.push(nativeName);
  }

  const category = dish.category?.trim();
  if (category) {
    parts.push(`[${category}]`);
  }

  const description = dish.description?.trim();
  if (description) {
    parts.push(`— ${description}`);
  }

  const flavorTags = parseStringTags(dish.flavor_tags);
  if (flavorTags.length > 0) {
    parts.push(`flavors: ${flavorTags.join(', ')}`);
  }

  const dietaryTags = parseStringTags(dish.dietary_tags);
  if (dietaryTags.length > 0) {
    parts.push(`dietary: ${dietaryTags.join(', ')}`);
  }

  const vibeCues = dish.vibe_cues?.trim();
  if (vibeCues) {
    parts.push(`vibe: ${vibeCues}`);
  }

  const restaurantName = dish.restaurant_name.trim();
  if (restaurantName) {
    parts.push(`@ ${restaurantName}`);
  }

  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  return joined.length > MAX_EMBED_TEXT_CHARS
    ? joined.slice(0, MAX_EMBED_TEXT_CHARS).trim()
    : joined;
}

export function hashEmbeddingText(text: string): string {
  return sha256(text);
}

/**
 * Clamps numeric values to signed 8-bit integer range [-128, 127].
 */
export function quantizeToInt8(values: ArrayLike<number>): Int8Array {
  const out = new Int8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = Math.round(Number(values[i]) || 0);
    out[i] = v < -128 ? -128 : v > 127 ? 127 : v;
  }
  return out;
}

/**
 * Converts an Int8Array into a Uint8Array view over the exact same bytes for SQLite BLOB storage.
 */
export function int8ToBlob(vec: Int8Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

/**
 * Views a SQLite BLOB (Uint8Array / Buffer) as a signed Int8Array without copying bytes.
 */
export function blobToInt8Array(blob: Uint8Array): Int8Array {
  return new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
}

export function computeL2NormInt8(vec: Int8Array): number {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

/**
 * Pure-Node Int8Array cosine similarity with precomputed L2 norms.
 */
export function cosineSimilarityInt8(
  queryVec: Int8Array,
  queryNorm: number,
  docVec: Int8Array,
  docNorm: number,
): number {
  if (
    queryNorm <= 0 ||
    docNorm <= 0 ||
    queryVec.length === 0 ||
    queryVec.length !== docVec.length
  ) {
    return 0;
  }
  let dot = 0;
  for (let i = 0; i < queryVec.length; i++) {
    dot += queryVec[i] * docVec[i];
  }
  return dot / (queryNorm * docNorm);
}

function estimateTokensFromTexts(texts: string[]): number {
  let totalChars = 0;
  for (const t of texts) {
    totalChars += t.length;
  }
  // Conservative multilingual token estimate (~3.5 chars/token for mixed Latin/Vietnamese/CJK)
  return Math.max(texts.length, Math.ceil(totalChars / 3.5));
}

function isRetryableBedrockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = e.$metadata?.httpStatusCode;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const name = e.name ?? '';
  const msg = e.message ?? '';
  return (
    name.includes('Throttling') ||
    name.includes('ServiceUnavailable') ||
    name.includes('ModelTimeout') ||
    /too many requests|throttl|rate exceeded|temporarily unavailable/i.test(msg)
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let sharedBedrockClient: BedrockRuntimeClient | null = null;
function getBedrockClient(): BedrockRuntimeClient {
  if (!sharedBedrockClient) {
    sharedBedrockClient = new BedrockRuntimeClient({
      region: config.awsRegion,
    });
  }
  return sharedBedrockClient;
}

/**
 * Invokes AWS Bedrock Cohere Multilingual v3 (`cohere.embed-multilingual-v3`)
 * with `embedding_types: ["int8"]` and exponential backoff on HTTP 429 / throttling.
 */
export async function embedTextsCohereInt8(
  texts: string[],
  inputType: 'search_document' | 'search_query',
  modelId = config.cohereEmbedModelId,
  options: {
    client?: BedrockRuntimeClient;
    sleepFn?: (ms: number) => Promise<void>;
    maxRetries?: number;
  } = {},
): Promise<CohereEmbedBatchResult> {
  if (texts.length === 0) {
    return { vectors: [], dims: 0, estimatedTokens: 0 };
  }
  if (texts.length > 96) {
    throw new Error(
      `Cohere embed batch size ${texts.length} exceeds Bedrock limit of 96 texts/request`,
    );
  }

  const client = options.client ?? getBedrockClient();
  const sleep = options.sleepFn ?? defaultSleep;
  const maxRetries = options.maxRetries ?? 5;

  const payload = JSON.stringify({
    texts,
    input_type: inputType,
    embedding_types: ['int8'],
    truncate: 'END',
  });

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const command = new InvokeModelCommand({
        modelId,
        contentType: 'application/json',
        accept: 'application/json',
        body: new TextEncoder().encode(payload),
      });
      const response = await client.send(command);
      const rawJson = new TextDecoder().decode(response.body);
      const parsed = JSON.parse(rawJson) as {
        embeddings?: { int8?: number[][] } | number[][];
      };

      const rawVectors: number[][] | undefined = Array.isArray(parsed.embeddings)
        ? parsed.embeddings
        : parsed.embeddings?.int8;

      if (!Array.isArray(rawVectors) || rawVectors.length !== texts.length) {
        throw new Error(
          `Unexpected Cohere embedding response: expected ${texts.length} int8 vectors, got ${Array.isArray(rawVectors) ? rawVectors.length : 0}`,
        );
      }

      const vectors = rawVectors.map((arr) => quantizeToInt8(arr));
      const dims = vectors[0]?.length ?? 0;

      return {
        vectors,
        dims,
        estimatedTokens: estimateTokensFromTexts(texts),
      };
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || !isRetryableBedrockError(err)) {
        throw err;
      }
      const backoffMs = Math.min(30_000, 2000 * 2 ** attempt) + Math.floor(Math.random() * 500);
      await sleep(backoffMs);
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function embedQueryCohereInt8(
  queryText: string,
  modelId = config.cohereEmbedModelId,
): Promise<{ vector: Int8Array; l2Norm: number; estimatedTokens: number }> {
  const cleaned = queryText.trim();
  if (!cleaned) {
    throw new Error('Cannot embed empty query text');
  }
  const res = await embedTextsCohereInt8([cleaned], 'search_query', modelId);
  const vector = res.vectors[0];
  return {
    vector,
    l2Norm: computeL2NormInt8(vector),
    estimatedTokens: res.estimatedTokens,
  };
}

/**
 * Decoupled, resumable embedding stage: computes deterministic dish text + SHA-256 hash,
 * skips unchanged dishes, embeds in batches of up to 96 via Cohere Multilingual v3 `int8`,
 * paces requests with configurable inter-batch delay, and commits each batch atomically.
 */
export async function runEmbedStage(
  store: MenuStore,
  budget: BudgetTracker,
  options: EmbedStageOptions = {},
): Promise<EmbedStageSummary> {
  const modelId = options.modelId ?? config.cohereEmbedModelId;
  const batchSize = Math.max(1, Math.min(96, options.batchSize ?? config.embedBatchSize));
  const batchDelayMs = Math.max(0, options.batchDelayMs ?? config.embedBatchDelayMs);
  const embedBatch = options.embedBatchFn ?? embedTextsCohereInt8;
  const sleep = options.sleepFn ?? defaultSleep;

  const candidates = store.getDishesForEmbedding({
    onlyGolden: options.onlyGolden,
    restaurantIds: options.restaurantIds,
  });

  const pending: Array<{
    row: DishForEmbeddingRow;
    text: string;
    textHash: string;
  }> = [];
  let skippedUnchanged = 0;

  for (const row of candidates) {
    const text = buildDishEmbeddingText({
      raw_name: row.raw_name,
      canonical_name: row.canonical_name,
      native_name: row.native_name,
      category: row.category,
      description: row.description,
      flavor_tags: row.flavor_tags,
      dietary_tags: row.dietary_tags,
      vibe_cues: row.existing_vibe_cues,
      restaurant_name: row.restaurant_name,
    });
    if (!text) {
      skippedUnchanged++;
      continue;
    }
    const textHash = hashEmbeddingText(text);
    if (
      !options.force &&
      row.existing_model_id === modelId &&
      row.existing_text_hash === textHash
    ) {
      skippedUnchanged++;
      continue;
    }
    pending.push({ row, text, textHash });
  }

  const toProcess =
    options.limit && options.limit > 0 ? pending.slice(0, options.limit) : pending;

  let embedded = 0;
  let batchesProcessed = 0;
  let failedBatches = 0;
  let estimatedTokens = 0;
  let dims = 0;

  const totalBatches = Math.ceil(toProcess.length / batchSize);
  options.onProgress?.(
    `[embed] Main dishes: ${candidates.length} | Skipped unchanged: ${skippedUnchanged} | To embed: ${toProcess.length} (${totalBatches} batch${totalBatches === 1 ? '' : 'es'} of <=${batchSize}, model=${modelId})`,
  );

  for (let offset = 0; offset < toProcess.length; offset += batchSize) {
    if (options.shouldStop?.()) {
      options.onProgress?.(
        `[embed] Stop requested — checkpointed ${embedded}/${toProcess.length} dishes.`,
      );
      break;
    }

    budget.assertWithinBudget();

    const batch = toProcess.slice(offset, offset + batchSize);
    const batchNum = Math.floor(offset / batchSize) + 1;

    try {
      const result = await embedBatch(
        batch.map((b) => b.text),
        'search_document',
        modelId,
      );

      if (result.dims > 0) dims = result.dims;
      estimatedTokens += result.estimatedTokens;
      budget.recordEmbedUsage(result.estimatedTokens);

      const upserts: DishEmbeddingUpsert[] = batch.map((item, idx) => {
        const vec = result.vectors[idx];
        return {
          dish_id: item.row.dish_id,
          model_id: modelId,
          dims: vec.length,
          text_hash: item.textHash,
          vector_i8: int8ToBlob(vec),
          l2_norm: computeL2NormInt8(vec),
          vibe_cues: item.row.existing_vibe_cues ?? null,
        };
      });

      store.upsertDishEmbeddingsBatch(upserts);
      embedded += upserts.length;
      batchesProcessed++;

      options.onProgress?.(
        `[embed] Batch ${batchNum}/${totalBatches}: +${upserts.length} dishes (total ${embedded}/${toProcess.length}, ~$${budget.sessionCostUsd.toFixed(4)})`,
      );
    } catch (err) {
      failedBatches++;
      const msg = err instanceof Error ? err.message : String(err);
      options.onProgress?.(
        `[embed] Batch ${batchNum}/${totalBatches} FAILED: ${msg}`,
      );
      throw err;
    }

    // Pace requests between batches to stay well below Bedrock Cohere throttling limits
    const hasMore = offset + batchSize < toProcess.length;
    if (hasMore && batchDelayMs > 0 && !options.shouldStop?.()) {
      await sleep(batchDelayMs);
    }
  }

  return {
    modelId,
    dims,
    totalMainDishes: candidates.length,
    skippedUnchanged,
    embedded,
    batchesProcessed,
    failedBatches,
    estimatedTokens,
  };
}
