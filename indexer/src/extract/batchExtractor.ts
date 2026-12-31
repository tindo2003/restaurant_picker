import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import {
  BedrockClient,
  CreateModelInvocationJobCommand,
  GetModelInvocationJobCommand,
} from '@aws-sdk/client-bedrock';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  config,
  estimateBedrockBatchCostUsd,
  type BedrockServiceTier,
} from '../config.js';
import type { BudgetTracker } from '../budget.js';
import type { MenuStore } from '../db/store.js';
import type { ExtractedDish, RestaurantRecord } from '../types.js';
import { normalizeBrandKey } from '../utils/text.js';
import {
  buildDishExtractionPrompt,
  computeSnapshotsCombinedHash,
  dedupeDishesAcrossSnapshots,
  parseDishExtractionResponse,
  prepareExtractionChunksForRestaurant,
  runExtractStage,
  type BedrockConverseClientLike,
} from './dishExtractor.js';

export interface BatchLeaderFollower {
  restaurantId: number;
  name: string;
  website_url: string | null;
  source_type: RestaurantRecord['source_type'];
  combinedHash: string;
  primarySnapshotId: number;
}

export interface BatchLeaderEntry {
  restaurantId: number;
  restaurantName: string;
  combinedHash: string;
  primarySnapshotId: number;
  chunkCount: number;
  followers: BatchLeaderFollower[];
}

export interface BatchRecordManifestEntry {
  recordId: string;
  restaurantId: number;
  restaurantName: string;
  chunkIndex: number;
  totalChunks: number;
  sourceUrl: string;
  combinedHash: string;
  primarySnapshotId: number;
}

export interface BatchJsonlRecord {
  recordId: string;
  modelInput: {
    messages: Array<{
      role: 'user';
      content: Array<{ text: string }>;
    }>;
    inferenceConfig: {
      maxTokens: number;
      temperature: number;
    };
  };
}

export interface PreparedExtractBatchPlan {
  processed: number;
  skippedUnchanged: number;
  clonedExisting: number;
  clonedExistingDishes: number;
  preExtractFailed: number;
  leaders: BatchLeaderEntry[];
  followersCount: number;
  records: BatchJsonlRecord[];
  recordMap: Record<string, BatchRecordManifestEntry>;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
  /** All restaurant IDs (leaders + followers) pending extraction (used for Flex fallback). */
  pendingRestaurantIds: number[];
}

export interface BatchShard {
  shardIndex: number;
  records: BatchJsonlRecord[];
  jsonlBody: string;
  byteLength: number;
}

export interface ExtractBatchStageSummary {
  executionMode: 'batch' | 'flex_fallback' | 'dry_run' | 'submit_only' | 'noop';
  fallbackReason?: string;
  processed: number;
  extracted: number;
  cloned: number;
  skippedUnchanged: number;
  failed: number;
  totalDishes: number;
  recordsPrepared: number;
  leadersCount: number;
  followersCount: number;
  shardsSubmitted: number;
  jobArns: string[];
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  stateFilePath?: string;
}

export interface PersistedBatchState {
  version: 1;
  createdAt: string;
  modelId: string;
  s3Bucket: string;
  s3Prefix: string;
  jobArns: string[];
  outputPrefixes: string[];
  leaders: BatchLeaderEntry[];
  recordMap: Record<string, BatchRecordManifestEntry>;
}

export interface BedrockControlClientLike {
  send: BedrockClient['send'];
  destroy?: () => void;
}

export interface S3ClientLike {
  send: S3Client['send'];
  destroy?: () => void;
}

export interface ExtractBatchStageOptions {
  limit?: number;
  onlyGolden?: boolean;
  onlyFailed?: boolean;
  force?: boolean;
  restaurantIds?: number[];
  modelId?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  roleArn?: string;
  jobNamePrefix?: string;
  minBatchRecords?: number;
  maxRecordsPerJob?: number;
  maxBytesPerFile?: number;
  timeoutDurationInHours?: number;
  pollIntervalSec?: number;
  concurrency?: number;
  fallbackFlexIfNoRole?: boolean;
  strictBatch?: boolean;
  dryRun?: boolean;
  submitOnly?: boolean;
  resumeJobArn?: string;
  ingestFromPath?: string;
  stateFilePath?: string;
  bedrockClient?: BedrockControlClientLike;
  s3Client?: S3ClientLike;
  bedrockRuntimeClient?: BedrockConverseClientLike;
  pacingDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
  onProgress?: (msg: string) => void;
}

const TERMINAL_JOB_STATUSES = new Set([
  'Completed',
  'PartiallyCompleted',
  'Failed',
  'Stopped',
  'Expired',
]);

/**
 * Sanitizes a Bedrock Batch job name to conform to AWS constraints:
 * 1..63 chars matching `[a-zA-Z0-9][a-zA-Z0-9+.-]*`.
 */
export function sanitizeBatchJobName(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = cleaned && /^[a-zA-Z0-9]/.test(cleaned) ? cleaned : `dishmap-${cleaned || 'job'}`;
  return base.slice(0, 63).replace(/-+$/g, '') || 'dishmap-batch';
}

/**
 * Builds deterministic strict-alphanumeric record IDs (`R000000001`, <= 11 chars)
 * compatible with all AWS Bedrock Batch validators.
 */
export function formatBatchRecordId(seq: number): string {
  return `R${String(seq).padStart(9, '0')}`;
}

/**
 * Stage 1 ($0 local): Runs pre-extract gates, DB sibling reuse, and intra-batch
 * leader/follower grouping by `(combinedHash, brandKey)` so multi-location chains
 * cloned during crawl only emit 1 leader into the Bedrock Batch JSONL.
 */
export function prepareExtractBatchPlan(
  store: MenuStore,
  options: {
    limit?: number;
    onlyGolden?: boolean;
    onlyFailed?: boolean;
    force?: boolean;
    restaurantIds?: number[];
    modelId?: string;
    onProgress?: (msg: string) => void;
  } = {},
): PreparedExtractBatchPlan {
  const recovered = store.recoverStuckRunningJobs('extract');
  if (recovered > 0) {
    options.onProgress?.(
      `Recovered ${recovered} interrupted extract job(s) back to pending.`,
    );
  }

  const targets = store.getRestaurantsForStage('extract', {
    limit: options.limit,
    onlyGolden: options.onlyGolden,
    onlyFailed: options.onlyFailed,
    force: options.force,
    restaurantIds: options.restaurantIds,
  });

  const modelId = options.modelId || config.bedrockBatchModelId;
  const leaders: BatchLeaderEntry[] = [];
  const leaderByHashBrand = new Map<string, BatchLeaderEntry>();
  const records: BatchJsonlRecord[] = [];
  const recordMap: Record<string, BatchRecordManifestEntry> = {};
  const pendingRestaurantIds: number[] = [];

  let processed = 0;
  let skippedUnchanged = 0;
  let clonedExisting = 0;
  let clonedExistingDishes = 0;
  let preExtractFailed = 0;
  let followersCount = 0;
  let estimatedInputTokens = 0;
  let estimatedOutputTokens = 0;
  let recordSeq = 0;

  for (const r of targets) {
    processed++;
    const snapshots = store.getSnapshotsForRestaurant(r.id);
    if (snapshots.length === 0) continue;

    const combinedHash = computeSnapshotsCombinedHash(snapshots);

    if (!options.force && store.isExtractionUnchanged(r.id, combinedHash)) {
      skippedUnchanged++;
      store.updateJob(r.id, 'extract', 'done');
      continue;
    }

    // $0 reuse from already-extracted restaurant in DB
    if (!options.force) {
      const reused = store.tryReuseSiblingMenu(r, {
        combinedHash,
        primarySnapshotId: snapshots[0].id,
        requireExtracted: true,
      });
      if (reused) {
        clonedExisting++;
        clonedExistingDishes += reused.count;
        options.onProgress?.(
          `[extract-batch:clone-db] ${r.name} -> ${reused.count} dishes ($0 reused from ${reused.sourceName})`,
        );
        continue;
      }
    }

    // Intra-batch leader/follower grouping by exact combinedHash + canonical brandKey
    // (mirrors store.findExtractedByCombinedHash safety check so distinct concepts never cross-clone)
    const brandKey = normalizeBrandKey(r.name);
    const dedupeKey = `${combinedHash}::${brandKey || `id:${r.id}`}`;
    const existingLeader = !options.force
      ? leaderByHashBrand.get(dedupeKey)
      : undefined;
    if (existingLeader) {
      existingLeader.followers.push({
        restaurantId: r.id,
        name: r.name,
        website_url: r.website_url,
        source_type: r.source_type,
        combinedHash,
        primarySnapshotId: snapshots[0].id,
      });
      followersCount++;
      pendingRestaurantIds.push(r.id);
      continue;
    }

    const prepared = prepareExtractionChunksForRestaurant(snapshots);
    if (!prepared.ok) {
      preExtractFailed++;
      store.updateRestaurantCrawlStatus(r.id, 'failed', prepared.reason);
      store.updateJob(r.id, 'extract', 'failed', prepared.reason);
      options.onProgress?.(`[extract-batch:skip-empty] ${r.name} -> ${prepared.reason}`);
      continue;
    }

    const leaderEntry: BatchLeaderEntry = {
      restaurantId: r.id,
      restaurantName: r.name,
      combinedHash: prepared.combinedHash,
      primarySnapshotId: prepared.primarySnapshotId,
      chunkCount: prepared.chunks.length,
      followers: [],
    };
    leaders.push(leaderEntry);
    if (!options.force) {
      leaderByHashBrand.set(dedupeKey, leaderEntry);
    }
    pendingRestaurantIds.push(r.id);

    for (let chunkIndex = 0; chunkIndex < prepared.chunks.length; chunkIndex++) {
      const chunk = prepared.chunks[chunkIndex];
      const prompt = buildDishExtractionPrompt(r.name, chunk.text);
      recordSeq++;
      const recordId = formatBatchRecordId(recordSeq);

      records.push({
        recordId,
        modelInput: {
          messages: [{ role: 'user', content: [{ text: prompt }] }],
          inferenceConfig: {
            maxTokens: 8192,
            temperature: 0,
          },
        },
      });

      recordMap[recordId] = {
        recordId,
        restaurantId: r.id,
        restaurantName: r.name,
        chunkIndex,
        totalChunks: prepared.chunks.length,
        sourceUrl: chunk.sourceUrl,
        combinedHash: prepared.combinedHash,
        primarySnapshotId: prepared.primarySnapshotId,
      };

      estimatedInputTokens += Math.ceil(prompt.length / 4);
      estimatedOutputTokens += Math.min(4096, Math.max(150, Math.ceil(chunk.text.length / 3)));
    }
  }

  const estimatedCostUsd = estimateBedrockBatchCostUsd(
    estimatedInputTokens,
    estimatedOutputTokens,
    modelId,
  );

  return {
    processed,
    skippedUnchanged,
    clonedExisting,
    clonedExistingDishes,
    preExtractFailed,
    leaders,
    followersCount,
    records,
    recordMap,
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedCostUsd,
    pendingRestaurantIds,
  };
}

/**
 * Splits JSONL batch records into shards obeying AWS Bedrock limits:
 * max records per job (default 50k, AWS max 100k) and max bytes per file (default 800MB, AWS max 1GB).
 * Also rebalances the final two shards if the tail shard would dip below `minRecords`.
 */
export function splitBatchRecordsIntoShards(
  records: BatchJsonlRecord[],
  options: {
    maxRecordsPerJob?: number;
    maxBytesPerFile?: number;
    minRecordsPerJob?: number;
  } = {},
): BatchShard[] {
  if (records.length === 0) return [];
  const maxRecords = Math.min(
    100_000,
    Math.max(1, options.maxRecordsPerJob ?? config.bedrockBatchMaxRecordsPerJob),
  );
  const maxBytes = Math.min(
    1_000_000_000,
    Math.max(1024, options.maxBytesPerFile ?? config.bedrockBatchMaxBytesPerFile),
  );
  const minRecords = Math.max(1, options.minRecordsPerJob ?? config.bedrockBatchMinRecords);

  const rawBuckets: Array<{ records: BatchJsonlRecord[]; lines: string[]; bytes: number }> = [];
  let curRecords: BatchJsonlRecord[] = [];
  let curLines: string[] = [];
  let curBytes = 0;

  for (const rec of records) {
    const line = JSON.stringify(rec);
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (
      curRecords.length > 0 &&
      (curRecords.length >= maxRecords || curBytes + lineBytes > maxBytes)
    ) {
      rawBuckets.push({ records: curRecords, lines: curLines, bytes: curBytes });
      curRecords = [];
      curLines = [];
      curBytes = 0;
    }
    curRecords.push(rec);
    curLines.push(line);
    curBytes += lineBytes;
  }
  if (curRecords.length > 0) {
    rawBuckets.push({ records: curRecords, lines: curLines, bytes: curBytes });
  }

  // Rebalance tail shard if it has fewer than minRecords and the penultimate shard can lend records
  if (rawBuckets.length >= 2) {
    const last = rawBuckets[rawBuckets.length - 1];
    const prev = rawBuckets[rawBuckets.length - 2];
    if (last.records.length < minRecords && prev.records.length + last.records.length >= minRecords * 2) {
      const needed = minRecords - last.records.length;
      const movedRecords = prev.records.splice(prev.records.length - needed, needed);
      const movedLines = prev.lines.splice(prev.lines.length - needed, needed);
      last.records.unshift(...movedRecords);
      last.lines.unshift(...movedLines);
      prev.bytes = prev.lines.reduce((acc, l) => acc + Buffer.byteLength(l, 'utf8') + 1, 0);
      last.bytes = last.lines.reduce((acc, l) => acc + Buffer.byteLength(l, 'utf8') + 1, 0);
    }
  }

  return rawBuckets.map((b, idx) => ({
    shardIndex: idx + 1,
    records: b.records,
    jsonlBody: `${b.lines.join('\n')}\n`,
    byteLength: b.bytes,
  }));
}

interface ParsedBatchOutputLine {
  recordId: string;
  text: string | null;
  inputTokens: number;
  outputTokens: number;
  errorMessage: string | null;
}

export function parseBatchOutputLine(rawLine: string): ParsedBatchOutputLine | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const recordId = typeof obj.recordId === 'string' ? obj.recordId.trim() : '';
  if (!recordId) return null;

  if (obj.error && typeof obj.error === 'object') {
    const errObj = obj.error as Record<string, unknown>;
    const code = errObj.errorCode ?? '';
    const msg =
      typeof errObj.errorMessage === 'string'
        ? errObj.errorMessage
        : JSON.stringify(errObj);
    return {
      recordId,
      text: null,
      inputTokens: 0,
      outputTokens: 0,
      errorMessage: `${code ? `${code}: ` : ''}${msg}`.slice(0, 200),
    };
  }

  const modelOutput = obj.modelOutput as Record<string, unknown> | undefined;
  const output = modelOutput?.output as Record<string, unknown> | undefined;
  const message = output?.message as Record<string, unknown> | undefined;
  const content = Array.isArray(message?.content) ? message.content : [];
  const text = content
    .map((block) => {
      if (block && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string') {
        return (block as Record<string, unknown>).text as string;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');

  const usage = modelOutput?.usage as Record<string, unknown> | undefined;
  const inputTokens =
    typeof usage?.inputTokens === 'number' && Number.isFinite(usage.inputTokens)
      ? Math.max(0, usage.inputTokens)
      : 0;
  const outputTokens =
    typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
      ? Math.max(0, usage.outputTokens)
      : 0;

  return {
    recordId,
    text,
    inputTokens,
    outputTokens,
    errorMessage: null,
  };
}

export interface IngestBatchResult {
  extracted: number;
  cloned: number;
  failed: number;
  totalDishes: number;
  inputTokens: number;
  outputTokens: number;
  recordsSucceeded: number;
  recordsErrored: number;
  recordsMissing: number;
}

/**
 * Streams one or more `.jsonl.out` sources (async line iterables), joins records
 * order-independently by `recordId`, parses dishes via `parseDishExtractionResponse`,
 * commits leaders to SQLite + FTS5, clones dishes to all intra-batch followers at $0,
 * and records 50%-discounted token spend into `BudgetTracker`.
 */
export async function ingestExtractBatchOutputs(
  store: MenuStore,
  budget: BudgetTracker,
  manifest: {
    leaders: BatchLeaderEntry[];
    recordMap: Record<string, BatchRecordManifestEntry>;
    modelId?: string;
  },
  lineSources: Array<AsyncIterable<string> | Iterable<string>>,
  options: {
    manifestTokenCounts?: { inputTokens: number; outputTokens: number } | null;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<IngestBatchResult> {
  const byRestaurant = new Map<
    number,
    {
      dishes: ExtractedDish[];
      completedChunks: Set<number>;
      errors: string[];
    }
  >();

  let lineInputTokens = 0;
  let lineOutputTokens = 0;
  let recordsSucceeded = 0;
  let recordsErrored = 0;

  for (const source of lineSources) {
    for await (const rawLine of source) {
      const parsed = parseBatchOutputLine(rawLine);
      if (!parsed) continue;
      const meta = manifest.recordMap[parsed.recordId];
      if (!meta) continue;

      let state = byRestaurant.get(meta.restaurantId);
      if (!state) {
        state = { dishes: [], completedChunks: new Set<number>(), errors: [] };
        byRestaurant.set(meta.restaurantId, state);
      }

      if (parsed.errorMessage) {
        recordsErrored++;
        state.errors.push(`chunk_${meta.chunkIndex}: ${parsed.errorMessage}`);
        continue;
      }

      recordsSucceeded++;
      lineInputTokens += parsed.inputTokens;
      lineOutputTokens += parsed.outputTokens;
      const dishes = parseDishExtractionResponse(parsed.text ?? '', meta.sourceUrl);
      state.dishes.push(...dishes);
      state.completedChunks.add(meta.chunkIndex);
    }
  }

  // Prefer manifest.json.out totals when present and non-zero; otherwise use summed per-line usage
  const finalInputTokens =
    options.manifestTokenCounts && options.manifestTokenCounts.inputTokens > 0
      ? options.manifestTokenCounts.inputTokens
      : lineInputTokens;
  const finalOutputTokens =
    options.manifestTokenCounts && options.manifestTokenCounts.outputTokens > 0
      ? options.manifestTokenCounts.outputTokens
      : lineOutputTokens;

  if (finalInputTokens > 0 || finalOutputTokens > 0) {
    budget.recordBatchUsage(finalInputTokens, finalOutputTokens, manifest.modelId);
  }

  let extracted = 0;
  let cloned = 0;
  let failed = 0;
  let totalDishes = 0;
  let recordsMissing = 0;

  for (const leader of manifest.leaders) {
    const state = byRestaurant.get(leader.restaurantId);
    const missingChunks =
      leader.chunkCount - (state?.completedChunks.size ?? 0);

    if (!state || state.errors.length > 0 || missingChunks > 0) {
      if (missingChunks > 0) {
        recordsMissing += Math.max(0, missingChunks - (state?.errors.length ?? 0));
      }
      const reason =
        state && state.errors.length > 0
          ? `batch_extract_error: ${state.errors[0].slice(0, 160)}`
          : `batch_extract_error: missing ${missingChunks}/${leader.chunkCount} output chunk(s)`;

      failed++;
      store.updateRestaurantCrawlStatus(leader.restaurantId, 'failed', reason);
      store.updateJob(leader.restaurantId, 'extract', 'failed', reason);
      options.onProgress?.(`[extract-batch:error] ${leader.restaurantName} -> ${reason}`);

      for (const follower of leader.followers) {
        failed++;
        store.updateRestaurantCrawlStatus(follower.restaurantId, 'failed', reason);
        store.updateJob(follower.restaurantId, 'extract', 'failed', reason);
      }
      continue;
    }

    const deduped = dedupeDishesAcrossSnapshots(state.dishes);
    if (deduped.length === 0) {
      const reason = 'empty_menu: 0 dishes extracted from captured snapshots';
      failed++;
      store.updateRestaurantCrawlStatus(leader.restaurantId, 'failed', reason);
      store.updateJob(leader.restaurantId, 'extract', 'failed', reason);
      options.onProgress?.(
        `[extract-batch:empty] ${leader.restaurantName} -> 0 dishes (marked failed/empty_menu)`,
      );

      for (const follower of leader.followers) {
        failed++;
        store.updateRestaurantCrawlStatus(follower.restaurantId, 'failed', reason);
        store.updateJob(follower.restaurantId, 'extract', 'failed', reason);
      }
      continue;
    }

    const savedCount = store.replaceDishesForRestaurant(
      leader.restaurantId,
      leader.primarySnapshotId,
      leader.combinedHash,
      deduped,
    );
    store.updateRestaurantCrawlStatus(leader.restaurantId, 'extracted', null);
    store.updateJob(leader.restaurantId, 'extract', 'done');
    extracted++;
    totalDishes += savedCount;
    options.onProgress?.(
      `[extract-batch:ok] ${leader.restaurantName} -> ${savedCount} dishes`,
    );

    for (const follower of leader.followers) {
      const reused = store.tryReuseSiblingMenu(
        {
          id: follower.restaurantId,
          name: follower.name,
          website_url: follower.website_url,
          source_type: follower.source_type,
        },
        {
          combinedHash: follower.combinedHash,
          primarySnapshotId: follower.primarySnapshotId,
          requireExtracted: true,
        },
      );
      if (reused) {
        extracted++;
        cloned++;
        totalDishes += reused.count;
        options.onProgress?.(
          `[extract-batch:clone] ${follower.name} -> ${reused.count} dishes ($0 cloned from ${leader.restaurantName})`,
        );
      } else {
        const directCount = store.replaceDishesForRestaurant(
          follower.restaurantId,
          follower.primarySnapshotId,
          follower.combinedHash,
          deduped,
        );
        store.updateRestaurantCrawlStatus(follower.restaurantId, 'extracted', null);
        store.updateJob(follower.restaurantId, 'extract', 'done');
        extracted++;
        cloned++;
        totalDishes += directCount;
      }
    }
  }

  return {
    extracted,
    cloned,
    failed,
    totalDishes,
    inputTokens: finalInputTokens,
    outputTokens: finalOutputTokens,
    recordsSucceeded,
    recordsErrored,
    recordsMissing,
  };
}

async function* streamS3BodyLines(body: unknown): AsyncGenerator<string> {
  if (!body) return;
  if (typeof body === 'string') {
    for (const line of body.split(/\r?\n/)) {
      yield line;
    }
    return;
  }
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    const text = Buffer.from(body).toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      yield line;
    }
    return;
  }
  if (body instanceof Readable) {
    const rl = readline.createInterface({ input: body, crlfDelay: Infinity });
    for await (const line of rl) {
      yield line;
    }
    return;
  }
  const maybeTransform = body as { transformToString?: (encoding?: string) => Promise<string> };
  if (typeof maybeTransform.transformToString === 'function') {
    const text = await maybeTransform.transformToString('utf-8');
    for (const line of text.split(/\r?\n/)) {
      yield line;
    }
    return;
  }
  const maybeAsyncIter = body as AsyncIterable<Uint8Array | string>;
  if (Symbol.asyncIterator in maybeAsyncIter) {
    const readable = Readable.from(maybeAsyncIter);
    const rl = readline.createInterface({ input: readable, crlfDelay: Infinity });
    for await (const line of rl) {
      yield line;
    }
  }
}

async function readS3BodyAsString(body: unknown): Promise<string> {
  const lines: string[] = [];
  for await (const line of streamS3BodyLines(body)) {
    lines.push(line);
  }
  return lines.join('\n');
}

function parseS3Uri(uri: string): { bucket: string; prefix: string } | null {
  const m = uri.trim().match(/^s3:\/\/([^/]+)\/?(.*)$/i);
  if (!m) return null;
  return { bucket: m[1], prefix: m[2] };
}

function readLocalFileLines(filePath: string): AsyncIterable<string> {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  return readline.createInterface({ input: stream, crlfDelay: Infinity });
}

function collectLocalJsonlOutFiles(targetPath: string): string[] {
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return [targetPath];
  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = path.join(targetPath, e.name);
    if (e.isDirectory()) {
      files.push(...collectLocalJsonlOutFiles(full));
    } else if (e.isFile() && /\.jsonl(?:\.out)?$/i.test(e.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

/**
 * End-to-end AWS Bedrock Batch Inference orchestrator for Stage 4 dish extraction:
 * 1. Runs `$0` pre-extract gates, DB sibling reuse, and intra-batch leader/follower dedupe.
 * 2. Gracefully falls back to `runExtractStage` with `serviceTier: 'flex'` (same 50% discount,
 *    zero 100-record floor, zero IAM prerequisite) when record count `< minBatchRecords`
 *    OR when `fallbackFlexIfNoRole` is enabled and `roleArn` is unset.
 * 3. Otherwise uploads Converse-schema JSONL to `s3://<bucket>/<prefix>/<jobName>/input.jsonl`,
 *    submits `CreateModelInvocationJob` (`modelInvocationType: 'Converse'`), polls until
 *    terminal state, streams `.jsonl.out`, ingests order-independently by `recordId`,
 *    clones intra-batch followers, and records 50%-discounted spend in `BudgetTracker`.
 */
export async function runExtractBatchStage(
  store: MenuStore,
  budget: BudgetTracker,
  options: ExtractBatchStageOptions = {},
): Promise<ExtractBatchStageSummary> {
  const modelId = options.modelId || config.bedrockBatchModelId;
  const s3Bucket = options.s3Bucket || config.bedrockBatchS3Bucket;
  const s3Prefix = (options.s3Prefix ?? config.bedrockBatchS3Prefix).replace(
    /^\/+|\/+$/g,
    '',
  );
  const roleArn = (options.roleArn ?? config.bedrockBatchRoleArn).trim();
  const minBatchRecords = options.minBatchRecords ?? config.bedrockBatchMinRecords;
  const pollIntervalMs =
    Math.max(1, options.pollIntervalSec ?? config.bedrockBatchPollIntervalSec) *
    1000;
  const sleep =
    options.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // Mode A: Resume / ingest from a local `.jsonl.out` file or directory with persisted state
  if (options.ingestFromPath) {
    const statePath = options.stateFilePath;
    if (!statePath || !fs.existsSync(statePath)) {
      throw new Error(
        `--ingest-from requires an existing batch state manifest (--state-file <path>).`,
      );
    }
    const persisted = JSON.parse(
      fs.readFileSync(statePath, 'utf8'),
    ) as PersistedBatchState;
    const files = collectLocalJsonlOutFiles(options.ingestFromPath);
    const sources = files.map((f) => readLocalFileLines(f));
    const ingestRes = await ingestExtractBatchOutputs(
      store,
      budget,
      {
        leaders: persisted.leaders,
        recordMap: persisted.recordMap,
        modelId: persisted.modelId || modelId,
      },
      sources,
      { onProgress: options.onProgress },
    );
    return {
      executionMode: 'batch',
      processed: persisted.leaders.length + persisted.leaders.reduce((s, l) => s + l.followers.length, 0),
      extracted: ingestRes.extracted,
      cloned: ingestRes.cloned,
      skippedUnchanged: 0,
      failed: ingestRes.failed,
      totalDishes: ingestRes.totalDishes,
      recordsPrepared: Object.keys(persisted.recordMap).length,
      leadersCount: persisted.leaders.length,
      followersCount: persisted.leaders.reduce((s, l) => s + l.followers.length, 0),
      shardsSubmitted: persisted.jobArns.length,
      jobArns: persisted.jobArns,
      inputTokens: ingestRes.inputTokens,
      outputTokens: ingestRes.outputTokens,
      estimatedCostUsd: budget.sessionCostUsd,
      stateFilePath: statePath,
    };
  }

  // Mode B: Resume an already-submitted Bedrock Batch job from state manifest
  if (options.resumeJobArn) {
    const statePath = options.stateFilePath;
    if (!statePath || !fs.existsSync(statePath)) {
      throw new Error(
        `--resume requires an existing batch state manifest (--state-file <path>).`,
      );
    }
    const persisted = JSON.parse(
      fs.readFileSync(statePath, 'utf8'),
    ) as PersistedBatchState;
    const ownsBedrock = !options.bedrockClient;
    const ownsS3 = !options.s3Client;
    const bedrockClient: BedrockControlClientLike =
      options.bedrockClient ?? new BedrockClient({ region: config.awsRegion });
    const s3Client: S3ClientLike =
      options.s3Client ?? new S3Client({ region: config.awsRegion });
    try {
      const jobArns = persisted.jobArns.includes(options.resumeJobArn)
        ? persisted.jobArns
        : [options.resumeJobArn];
      return await pollAndIngestSubmittedJobs({
        store,
        budget,
        bedrockClient,
        s3Client,
        persisted: { ...persisted, jobArns },
        stateFilePath: statePath,
        pollIntervalMs,
        sleep,
        shouldStop: options.shouldStop,
        onProgress: options.onProgress,
      });
    } finally {
      if (ownsBedrock) bedrockClient.destroy?.();
      if (ownsS3) s3Client.destroy?.();
    }
  }

  // Stage 1: Prepare $0 local plan
  const plan = prepareExtractBatchPlan(store, {
    limit: options.limit,
    onlyGolden: options.onlyGolden,
    onlyFailed: options.onlyFailed,
    force: options.force,
    restaurantIds: options.restaurantIds,
    modelId,
    onProgress: options.onProgress,
  });

  if (plan.records.length === 0) {
    return {
      executionMode: 'noop',
      processed: plan.processed,
      extracted: plan.clonedExisting,
      cloned: plan.clonedExisting,
      skippedUnchanged: plan.skippedUnchanged,
      failed: plan.preExtractFailed,
      totalDishes: plan.clonedExistingDishes,
      recordsPrepared: 0,
      leadersCount: 0,
      followersCount: 0,
      shardsSubmitted: 0,
      jobArns: [],
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    };
  }

  // Dry-run mode: report exact $0 plan and shard breakdown without calling AWS
  if (options.dryRun) {
    const shards = splitBatchRecordsIntoShards(plan.records, {
      maxRecordsPerJob: options.maxRecordsPerJob,
      maxBytesPerFile: options.maxBytesPerFile,
      minRecordsPerJob: minBatchRecords,
    });
    options.onProgress?.(
      `[extract-batch:dry-run] Prepared ${plan.records.length} record(s) across ${plan.leaders.length} leader(s) + ${plan.followersCount} intra-batch follower(s) (${shards.length} shard(s), est. $${plan.estimatedCostUsd.toFixed(4)} at 50% batch discount).`,
    );
    return {
      executionMode: 'dry_run',
      processed: plan.processed,
      extracted: plan.clonedExisting,
      cloned: plan.clonedExisting,
      skippedUnchanged: plan.skippedUnchanged,
      failed: plan.preExtractFailed,
      totalDishes: plan.clonedExistingDishes,
      recordsPrepared: plan.records.length,
      leadersCount: plan.leaders.length,
      followersCount: plan.followersCount,
      shardsSubmitted: 0,
      jobArns: [],
      inputTokens: plan.estimatedInputTokens,
      outputTokens: plan.estimatedOutputTokens,
      estimatedCostUsd: plan.estimatedCostUsd,
    };
  }

  // Check graceful fallback to Bedrock Flex service tier (same 50% discount, no 100-record floor / IAM role)
  const belowMinRecords = plan.records.length < minBatchRecords;
  const missingRoleWithFallback = !roleArn && Boolean(options.fallbackFlexIfNoRole);
  if ((belowMinRecords || missingRoleWithFallback) && !options.strictBatch) {
    const fallbackReason = belowMinRecords
      ? `prepared_records_below_min (${plan.records.length} < ${minBatchRecords})`
      : 'batch_role_arn_unset_fallback_flex';
    options.onProgress?.(
      `[extract-batch:fallback-flex] Falling back to online Converse with serviceTier='flex' (50% off): ${fallbackReason}.`,
    );
    const flexSummary = await runExtractStage(store, budget, {
      restaurantIds: plan.pendingRestaurantIds,
      force: options.force,
      concurrency: options.concurrency,
      modelId,
      serviceTier: 'flex' as BedrockServiceTier,
      bedrockClient: options.bedrockRuntimeClient,
      pacingDelayMs: options.pacingDelayMs,
      shouldStop: options.shouldStop,
      onProgress: options.onProgress,
    });
    return {
      executionMode: 'flex_fallback',
      fallbackReason,
      processed: plan.processed,
      extracted: plan.clonedExisting + flexSummary.extracted,
      cloned: plan.clonedExisting + flexSummary.cloned,
      skippedUnchanged: plan.skippedUnchanged + flexSummary.skippedUnchanged,
      failed: plan.preExtractFailed + flexSummary.failed,
      totalDishes: plan.clonedExistingDishes + flexSummary.totalDishes,
      recordsPrepared: plan.records.length,
      leadersCount: plan.leaders.length,
      followersCount: plan.followersCount,
      shardsSubmitted: 0,
      jobArns: [],
      inputTokens: budget.inputTokens,
      outputTokens: budget.outputTokens,
      estimatedCostUsd: budget.sessionCostUsd,
    };
  }

  if (belowMinRecords) {
    throw new Error(
      `Bedrock Batch requires at least ${minBatchRecords} records per job (prepared ${plan.records.length}). Remove --strict-batch to auto-fallback to --service-tier flex (50% off).`,
    );
  }
  if (!roleArn) {
    throw new Error(
      `Bedrock Batch requires --batch-role-arn or BEDROCK_BATCH_ROLE_ARN. Pass --fallback-flex-if-no-role (or use 'extract --service-tier flex') for immediate 50% off without an IAM batch role.`,
    );
  }

  // Hard pre-submit budget check before uploading/submitting AWS jobs
  budget.assertWithinBudget();
  budget.assertCanAfford(plan.estimatedCostUsd);

  const shards = splitBatchRecordsIntoShards(plan.records, {
    maxRecordsPerJob: options.maxRecordsPerJob,
    maxBytesPerFile: options.maxBytesPerFile,
    minRecordsPerJob: minBatchRecords,
  });

  const ownsBedrock = !options.bedrockClient;
  const ownsS3 = !options.s3Client;
  const bedrockClient: BedrockControlClientLike =
    options.bedrockClient ?? new BedrockClient({ region: config.awsRegion });
  const s3Client: S3ClientLike =
    options.s3Client ?? new S3Client({ region: config.awsRegion });

  const runStamp = `${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}-${crypto.randomUUID().slice(0, 6)}`;
  const prefixLabel = options.jobNamePrefix || 'dishmap';

  try {
    const jobArns: string[] = [];
    const outputPrefixes: string[] = [];

    // Mark leaders & followers as running before submission
    for (const leader of plan.leaders) {
      store.updateJob(leader.restaurantId, 'extract', 'running');
      for (const f of leader.followers) {
        store.updateJob(f.restaurantId, 'extract', 'running');
      }
    }

    for (const shard of shards) {
      const jobName = sanitizeBatchJobName(
        `${prefixLabel}-${runStamp}-s${shard.shardIndex}`,
      );
      const inputKey = `${s3Prefix}/${jobName}/input.jsonl`;
      const outputPrefix = `${s3Prefix}/${jobName}/output/`;
      const inputUri = `s3://${s3Bucket}/${inputKey}`;
      const outputUri = `s3://${s3Bucket}/${outputPrefix}`;

      options.onProgress?.(
        `[extract-batch:upload] Uploading shard ${shard.shardIndex}/${shards.length} (${shard.records.length} records, ${(shard.byteLength / 1024).toFixed(1)} KiB) -> ${inputUri}`,
      );

      await s3Client.send(
        new PutObjectCommand({
          Bucket: s3Bucket,
          Key: inputKey,
          Body: shard.jsonlBody,
          ContentType: 'application/x-ndjson',
        }),
      );

      const createRes = await bedrockClient.send(
        new CreateModelInvocationJobCommand({
          jobName,
          roleArn,
          modelId,
          modelInvocationType: 'Converse',
          inputDataConfig: {
            s3InputDataConfig: {
              s3Uri: inputUri,
              s3InputFormat: 'JSONL',
            },
          },
          outputDataConfig: {
            s3OutputDataConfig: {
              s3Uri: outputUri,
            },
          },
          timeoutDurationInHours:
            options.timeoutDurationInHours ?? config.bedrockBatchTimeoutHours,
        }),
      );

      const jobArn = createRes.jobArn;
      if (!jobArn) {
        throw new Error(`CreateModelInvocationJob returned empty jobArn for ${jobName}`);
      }
      jobArns.push(jobArn);
      outputPrefixes.push(outputPrefix);
      options.onProgress?.(
        `[extract-batch:submitted] Shard ${shard.shardIndex}/${shards.length} -> ${jobArn}`,
      );
    }

    const persisted: PersistedBatchState = {
      version: 1,
      createdAt: new Date().toISOString(),
      modelId,
      s3Bucket,
      s3Prefix,
      jobArns,
      outputPrefixes,
      leaders: plan.leaders,
      recordMap: plan.recordMap,
    };

    if (options.stateFilePath) {
      fs.mkdirSync(path.dirname(options.stateFilePath), { recursive: true });
      fs.writeFileSync(options.stateFilePath, JSON.stringify(persisted, null, 2), 'utf8');
    }

    if (options.submitOnly) {
      return {
        executionMode: 'submit_only',
        processed: plan.processed,
        extracted: plan.clonedExisting,
        cloned: plan.clonedExisting,
        skippedUnchanged: plan.skippedUnchanged,
        failed: plan.preExtractFailed,
        totalDishes: plan.clonedExistingDishes,
        recordsPrepared: plan.records.length,
        leadersCount: plan.leaders.length,
        followersCount: plan.followersCount,
        shardsSubmitted: jobArns.length,
        jobArns,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: plan.estimatedCostUsd,
        stateFilePath: options.stateFilePath,
      };
    }

    const polled = await pollAndIngestSubmittedJobs({
      store,
      budget,
      bedrockClient,
      s3Client,
      persisted,
      stateFilePath: options.stateFilePath,
      pollIntervalMs,
      sleep,
      shouldStop: options.shouldStop,
      onProgress: options.onProgress,
    });

    return {
      ...polled,
      processed: plan.processed,
      extracted: plan.clonedExisting + polled.extracted,
      cloned: plan.clonedExisting + polled.cloned,
      skippedUnchanged: plan.skippedUnchanged,
      failed: plan.preExtractFailed + polled.failed,
      totalDishes: plan.clonedExistingDishes + polled.totalDishes,
    };
  } finally {
    if (ownsBedrock) bedrockClient.destroy?.();
    if (ownsS3) s3Client.destroy?.();
  }
}

async function pollAndIngestSubmittedJobs(params: {
  store: MenuStore;
  budget: BudgetTracker;
  bedrockClient: BedrockControlClientLike;
  s3Client: S3ClientLike;
  persisted: PersistedBatchState;
  stateFilePath?: string;
  pollIntervalMs: number;
  sleep: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
  onProgress?: (msg: string) => void;
}): Promise<ExtractBatchStageSummary> {
  const {
    store,
    budget,
    bedrockClient,
    s3Client,
    persisted,
    stateFilePath,
    pollIntervalMs,
    sleep,
    shouldStop,
    onProgress,
  } = params;

  const finalOutputLocations: Array<{ bucket: string; prefix: string }> = [];
  const failedJobs: string[] = [];

  for (let i = 0; i < persisted.jobArns.length; i++) {
    const jobArn = persisted.jobArns[i];
    const fallbackPrefix = persisted.outputPrefixes[i] ?? `${persisted.s3Prefix}/`;

    while (true) {
      if (shouldStop?.()) {
        onProgress?.(
          `[extract-batch:interrupted] Stopping poll cleanly (remote job ${jobArn} continues running; re-attach with --resume ${jobArn}).`,
        );
        return {
          executionMode: 'submit_only',
          processed: persisted.leaders.length,
          extracted: 0,
          cloned: 0,
          skippedUnchanged: 0,
          failed: 0,
          totalDishes: 0,
          recordsPrepared: Object.keys(persisted.recordMap).length,
          leadersCount: persisted.leaders.length,
          followersCount: persisted.leaders.reduce((s, l) => s + l.followers.length, 0),
          shardsSubmitted: persisted.jobArns.length,
          jobArns: persisted.jobArns,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0,
          stateFilePath,
        };
      }

      const statusRes = await bedrockClient.send(
        new GetModelInvocationJobCommand({ jobIdentifier: jobArn }),
      );
      const status = statusRes.status ?? 'InProgress';
      const totalRec = statusRes.totalRecordCount ?? 0;
      const procRec = statusRes.processedRecordCount ?? 0;
      const okRec = statusRes.successRecordCount ?? 0;
      const errRec = statusRes.errorRecordCount ?? 0;

      onProgress?.(
        `[extract-batch:poll] ${jobArn} status=${status} (${procRec}/${totalRec}, ok=${okRec}, err=${errRec})`,
      );

      if (TERMINAL_JOB_STATUSES.has(status)) {
        if (status === 'Completed' || status === 'PartiallyCompleted') {
          const outUri = statusRes.outputDataConfig?.s3OutputDataConfig?.s3Uri;
          const parsedOut = outUri ? parseS3Uri(outUri) : null;
          finalOutputLocations.push({
            bucket: parsedOut?.bucket || persisted.s3Bucket,
            prefix: parsedOut?.prefix || fallbackPrefix,
          });
        } else {
          failedJobs.push(`${jobArn} (${status}: ${statusRes.message ?? 'no message'})`);
        }
        break;
      }

      await sleep(pollIntervalMs);
    }
  }

  if (finalOutputLocations.length === 0 && failedJobs.length > 0) {
    const errMsg = `Bedrock Batch job failed: ${failedJobs.join('; ')}`;
    for (const leader of persisted.leaders) {
      store.updateRestaurantCrawlStatus(leader.restaurantId, 'failed', errMsg.slice(0, 180));
      store.updateJob(leader.restaurantId, 'extract', 'failed', errMsg.slice(0, 200));
      for (const f of leader.followers) {
        store.updateRestaurantCrawlStatus(f.restaurantId, 'failed', errMsg.slice(0, 180));
        store.updateJob(f.restaurantId, 'extract', 'failed', errMsg.slice(0, 200));
      }
    }
    throw new Error(errMsg);
  }

  // List & download all `.jsonl.out` and `manifest.json.out` objects
  const lineSources: Array<AsyncIterable<string>> = [];
  let manifestInputTokens = 0;
  let manifestOutputTokens = 0;
  let hasManifest = false;

  for (const loc of finalOutputLocations) {
    let continuationToken: string | undefined;
    do {
      const listRes = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: loc.bucket,
          Prefix: loc.prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const item of listRes.Contents ?? []) {
        const key = item.Key;
        if (!key) continue;
        if (key.endsWith('.jsonl.out')) {
          const objRes = await s3Client.send(
            new GetObjectCommand({ Bucket: loc.bucket, Key: key }),
          );
          lineSources.push(streamS3BodyLines(objRes.Body));
        } else if (key.endsWith('manifest.json.out')) {
          const objRes = await s3Client.send(
            new GetObjectCommand({ Bucket: loc.bucket, Key: key }),
          );
          const rawManifest = await readS3BodyAsString(objRes.Body);
          try {
            const parsed = JSON.parse(rawManifest) as Record<string, unknown>;
            if (typeof parsed.inputTokenCount === 'number') {
              manifestInputTokens += Math.max(0, parsed.inputTokenCount);
              hasManifest = true;
            }
            if (typeof parsed.outputTokenCount === 'number') {
              manifestOutputTokens += Math.max(0, parsed.outputTokenCount);
              hasManifest = true;
            }
          } catch {
            // Ignore malformed manifest; fall back to summing line-level usage
          }
        }
      }
      continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  const ingestRes = await ingestExtractBatchOutputs(
    store,
    budget,
    {
      leaders: persisted.leaders,
      recordMap: persisted.recordMap,
      modelId: persisted.modelId,
    },
    lineSources,
    {
      manifestTokenCounts: hasManifest
        ? { inputTokens: manifestInputTokens, outputTokens: manifestOutputTokens }
        : null,
      onProgress,
    },
  );

  return {
    executionMode: 'batch',
    processed:
      persisted.leaders.length +
      persisted.leaders.reduce((s, l) => s + l.followers.length, 0),
    extracted: ingestRes.extracted,
    cloned: ingestRes.cloned,
    skippedUnchanged: 0,
    failed: ingestRes.failed,
    totalDishes: ingestRes.totalDishes,
    recordsPrepared: Object.keys(persisted.recordMap).length,
    leadersCount: persisted.leaders.length,
    followersCount: persisted.leaders.reduce((s, l) => s + l.followers.length, 0),
    shardsSubmitted: persisted.jobArns.length,
    jobArns: persisted.jobArns,
    inputTokens: ingestRes.inputTokens,
    outputTokens: ingestRes.outputTokens,
    estimatedCostUsd: budget.sessionCostUsd,
    stateFilePath,
  };
}
