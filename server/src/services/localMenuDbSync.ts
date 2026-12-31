import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { config, type LocalMenuShardConfig } from '../config.js';

const SQLITE_MAGIC_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const MIN_SQLITE_FILE_BYTES = 100;
const DEFAULT_HEAD_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180_000;

export interface ParsedS3Uri {
  bucket: string;
  key: string;
}

export interface S3ObjectHead {
  etag: string | null;
  contentLength: number | null;
}

export interface S3ObjectDownload {
  etag: string | null;
  contentLength: number | null;
  body:
    | Readable
    | ReadableStream<Uint8Array>
    | Uint8Array
    | { transformToWebStream(): ReadableStream<Uint8Array> };
}

export interface S3SyncAdapter {
  headObject(
    bucket: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<S3ObjectHead>;
  getObject(
    bucket: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<S3ObjectDownload>;
  destroy?(): void;
}

export type LocalMenuDbSyncStatus =
  | 'disabled'
  | 'up_to_date'
  | 'downloaded'
  | 'missing'
  | 'partial_failure'
  | 'failed';

export interface LocalMenuDbSyncResult {
  status: LocalMenuDbSyncStatus;
  shardId?: string;
  dbPath: string | null;
  etag: string | null;
  bytesDownloaded: number;
  elapsedMs: number;
  syncedAt?: number;
  error?: string;
}

export interface SyncLocalMenuDbOptions {
  s3Uri?: string | null;
  targetPath?: string | null;
  shardId?: string;
  optional?: boolean;
  region?: string;
  headTimeoutMs?: number;
  downloadTimeoutMs?: number;
  adapter?: S3SyncAdapter;
}

export interface MultiShardSyncResult {
  status: LocalMenuDbSyncStatus;
  etag: string | null;
  bytesDownloaded: number;
  elapsedMs: number;
  syncedAt: number;
  shards: Record<string, LocalMenuDbSyncResult>;
}

export interface SyncLocalMenuShardsOptions {
  shards?: LocalMenuShardConfig[];
  region?: string;
  headTimeoutMs?: number;
  downloadTimeoutMs?: number;
  adapter?: S3SyncAdapter;
  onShardSynced?: (
    shardId: string,
    result: LocalMenuDbSyncResult,
  ) => void | Promise<void>;
}

export interface PeriodicMenuDbSyncOptions extends SyncLocalMenuShardsOptions {
  intervalMs?: number;
  onCycleComplete?: (result: MultiShardSyncResult) => void;
}

export interface PeriodicMenuDbSyncHandle {
  stop: () => void;
  triggerNow: () => Promise<MultiShardSyncResult | null>;
}

interface EtagSidecarPayload {
  uri: string;
  etag: string;
  sizeBytes?: number;
  syncedAt?: number;
}

// Per-target-path single-flight guard so concurrent triggers never race on `.tmp`/`.etag` files
const inFlightSyncByPath = new Map<string, Promise<LocalMenuDbSyncResult>>();

export function parseS3Uri(uri: string): ParsedS3Uri {
  const trimmed = uri.trim();
  const match = /^s3:\/\/([^/\s]+)\/(.+)$/i.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid S3 URI "${uri}". Expected format: s3://<bucket>/<key>`,
    );
  }
  const bucket = match[1].trim();
  const key = match[2].replace(/^\/+/, '').trim();
  if (!bucket || !key) {
    throw new Error(
      `Invalid S3 URI "${uri}". Both bucket and object key must be non-empty.`,
    );
  }
  return { bucket, key };
}

export function normalizeEtag(etag: string | null | undefined): string | null {
  if (!etag) return null;
  const cleaned = etag
    .trim()
    .replace(/^W\//i, '')
    .replace(/^"+|"+$/g, '')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function getEtagSidecarPath(targetPath: string): string {
  return `${targetPath}.etag`;
}

export function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
    message?: string;
  };
  if (e.$metadata?.httpStatusCode === 404) return true;
  if (e.name === 'NotFound' || e.name === 'NoSuchKey') return true;
  if (
    e.Code === 'NoSuchKey' ||
    e.Code === 'NotFound' ||
    e.code === 'NoSuchKey' ||
    e.code === 'NotFound'
  ) {
    return true;
  }
  return false;
}

async function readEtagSidecar(
  etagPath: string,
): Promise<{ uri: string | null; etag: string } | null> {
  try {
    const raw = (await fs.promises.readFile(etagPath, 'utf8')).trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Partial<EtagSidecarPayload>;
      const etag = normalizeEtag(parsed.etag);
      if (!etag) return null;
      return {
        uri: typeof parsed.uri === 'string' ? parsed.uri.trim() : null,
        etag,
      };
    }
    const etag = normalizeEtag(raw);
    return etag ? { uri: null, etag } : null;
  } catch {
    return null;
  }
}

async function writeEtagSidecarAtomic(
  etagPath: string,
  payload: EtagSidecarPayload,
): Promise<void> {
  const tmpPath = `${etagPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.writeFile(
      tmpPath,
      `${JSON.stringify(payload, null, 2)}\n`,
      'utf8',
    );
    await fs.promises.rename(tmpPath, etagPath);
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function isValidSqliteFile(filePath: string): Promise<{
  valid: boolean;
  sizeBytes: number;
}> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size < MIN_SQLITE_FILE_BYTES) {
      return { valid: false, sizeBytes: stat.size };
    }
    handle = await fs.promises.open(filePath, 'r');
    const header = Buffer.alloc(SQLITE_MAGIC_HEADER.length);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead < SQLITE_MAGIC_HEADER.length) {
      return { valid: false, sizeBytes: stat.size };
    }
    return {
      valid: header.equals(SQLITE_MAGIC_HEADER),
      sizeBytes: stat.size,
    };
  } catch {
    return { valid: false, sizeBytes: 0 };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Validates that a downloaded `.tmp` SQLite file actually contains the required
 * menu-index tables (`restaurants`, `dishes`, `dishes_fts`) and non-zero rows
 * BEFORE atomic `rename()` replaces a live shard DB.
 */
function validateSqliteMenuDbSchema(filePath: string, s3Uri: string): void {
  let db: DatabaseSync | null = null;
  try {
    // Open unpublished tmp download read-write so we can switch any WAL-mode DB
    // to rollback (DELETE) journal mode before atomic swap; immutable read-only
    // shards in DELETE mode never create -wal/-shm sidecars during live reads.
    db = new DatabaseSync(filePath);
    try {
      db.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // Non-fatal if SQLite refuses journal mode switch on an already-DELETE file
    }
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view')`)
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));

    for (const required of ['restaurants', 'dishes', 'dishes_fts']) {
      if (!tableSet.has(required)) {
        throw new Error(
          `Downloaded SQLite DB from ${s3Uri} is missing required table "${required}"`,
        );
      }
    }

    const restRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM restaurants
         WHERE lat IS NOT NULL AND lng IS NOT NULL
           AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = restaurants.id AND +d.is_addon = 0)`,
      )
      .get() as { cnt: number };
    const dishRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM dishes WHERE is_addon = 0`)
      .get() as { cnt: number };

    if ((restRow.cnt ?? 0) <= 0 || (dishRow.cnt ?? 0) <= 0) {
      throw new Error(
        `Downloaded SQLite DB from ${s3Uri} has empty menu index (${restRow.cnt ?? 0} restaurants, ${dishRow.cnt ?? 0} main dishes)`,
      );
    }
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors during validation cleanup
    }
  }
}

function toNodeReadable(body: S3ObjectDownload['body']): Readable {
  if (body instanceof Readable) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Readable.from([body]);
  }
  if (
    typeof body === 'object' &&
    body !== null &&
    'getReader' in body &&
    typeof body.getReader === 'function'
  ) {
    return Readable.fromWeb(body as unknown as NodeReadableStream);
  }
  if (
    typeof body === 'object' &&
    body !== null &&
    'transformToWebStream' in body &&
    typeof body.transformToWebStream === 'function'
  ) {
    return Readable.fromWeb(
      body.transformToWebStream() as unknown as NodeReadableStream,
    );
  }
  throw new Error('Unsupported S3 response body stream type');
}

function createTimedAbort(timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`S3 request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

function createAwsSdkS3Adapter(region: string): S3SyncAdapter {
  const client = new S3Client({
    region,
    followRegionRedirects: true,
  });

  return {
    async headObject(bucket, key, signal) {
      const res = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: key }),
        { abortSignal: signal },
      );
      return {
        etag: normalizeEtag(res.ETag),
        contentLength:
          typeof res.ContentLength === 'number' ? res.ContentLength : null,
      };
    },
    async getObject(bucket, key, signal) {
      const res = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
        { abortSignal: signal },
      );
      if (!res.Body) {
        throw new Error(`S3 GetObject returned an empty body for s3://${bucket}/${key}`);
      }
      return {
        etag: normalizeEtag(res.ETag),
        contentLength:
          typeof res.ContentLength === 'number' ? res.ContentLength : null,
        body: res.Body as S3ObjectDownload['body'],
      };
    },
    destroy() {
      client.destroy();
    },
  };
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function runSingleShardSync(
  s3Uri: string,
  targetPath: string,
  options: SyncLocalMenuDbOptions,
): Promise<LocalMenuDbSyncResult> {
  const startedAt = Date.now();
  const shardId = options.shardId;
  const shardTag = shardId ? `[shard=${shardId}] ` : '';
  const ownsAdapter = !options.adapter;
  const adapter =
    options.adapter ?? createAwsSdkS3Adapter(options.region ?? config.awsS3Region);
  const headTimeoutMs = options.headTimeoutMs ?? DEFAULT_HEAD_TIMEOUT_MS;
  const downloadTimeoutMs =
    options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;

  let tmpPath: string | null = null;

  try {
    const { bucket, key } = parseS3Uri(s3Uri);
    const etagPath = getEtagSidecarPath(targetPath);

    const headTimer = createTimedAbort(headTimeoutMs);
    let head: S3ObjectHead;
    try {
      head = await adapter.headObject(bucket, key, headTimer.signal);
    } finally {
      headTimer.cleanup();
    }

    const remoteEtag = normalizeEtag(head.etag);
    const [cachedSidecar, localCheck] = await Promise.all([
      readEtagSidecar(etagPath),
      isValidSqliteFile(targetPath),
    ]);

    const uriMatches =
      cachedSidecar !== null &&
      (cachedSidecar.uri === null || cachedSidecar.uri === s3Uri);

    if (
      localCheck.valid &&
      remoteEtag &&
      cachedSidecar &&
      uriMatches &&
      cachedSidecar.etag === remoteEtag
    ) {
      const elapsedMs = Date.now() - startedAt;
      console.log(
        `[local-menu-sync] ${shardTag}Up to date (${formatMb(localCheck.sizeBytes)}, ETag ${remoteEtag}) — skipping S3 download (${elapsedMs} ms)`,
      );
      return {
        status: 'up_to_date',
        shardId,
        dbPath: targetPath,
        etag: remoteEtag,
        bytesDownloaded: 0,
        elapsedMs,
        syncedAt: Date.now(),
      };
    }

    console.log(
      `[local-menu-sync] ${shardTag}Downloading ${s3Uri} -> ${targetPath}${
        head.contentLength !== null ? ` (${formatMb(head.contentLength)})` : ''
      }…`,
    );

    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;

    const downloadTimer = createTimedAbort(downloadTimeoutMs);
    let download: S3ObjectDownload;
    try {
      download = await adapter.getObject(bucket, key, downloadTimer.signal);
      const readable = toNodeReadable(download.body);
      const writer = fs.createWriteStream(tmpPath);
      await pipeline(readable, writer, { signal: downloadTimer.signal });
    } finally {
      downloadTimer.cleanup();
    }

    const downloadedCheck = await isValidSqliteFile(tmpPath);
    const expectedLen = download.contentLength ?? head.contentLength;
    if (
      expectedLen !== null &&
      expectedLen > 0 &&
      downloadedCheck.sizeBytes !== expectedLen
    ) {
      throw new Error(
        `Incomplete S3 download for ${s3Uri}: expected ${expectedLen} bytes, got ${downloadedCheck.sizeBytes}`,
      );
    }
    if (!downloadedCheck.valid) {
      throw new Error(
        `Downloaded file from ${s3Uri} is not a valid SQLite database (${downloadedCheck.sizeBytes} bytes)`,
      );
    }

    // Verify required SQLite schema & non-zero row counts before atomic swap
    try {
      validateSqliteMenuDbSchema(tmpPath, s3Uri);
    } finally {
      await Promise.all([
        fs.promises.rm(`${tmpPath}-wal`, { force: true }).catch(() => {}),
        fs.promises.rm(`${tmpPath}-shm`, { force: true }).catch(() => {}),
      ]);
    }

    // Atomic same-directory rename so readers never observe a partial DB file
    await fs.promises.rename(tmpPath, targetPath);
    tmpPath = null;
    // Remove any legacy -wal/-shm sidecars left by an older WAL-mode DB at targetPath
    await Promise.all([
      fs.promises.rm(`${targetPath}-wal`, { force: true }).catch(() => {}),
      fs.promises.rm(`${targetPath}-shm`, { force: true }).catch(() => {}),
    ]);

    const syncedAt = Date.now();
    const finalEtag = normalizeEtag(download.etag) ?? remoteEtag;
    if (finalEtag) {
      await writeEtagSidecarAtomic(etagPath, {
        uri: s3Uri,
        etag: finalEtag,
        sizeBytes: downloadedCheck.sizeBytes,
        syncedAt,
      });
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[local-menu-sync] ${shardTag}Synced ${s3Uri} (${formatMb(downloadedCheck.sizeBytes)}, ETag ${finalEtag ?? 'none'}) in ${elapsedMs} ms`,
    );

    return {
      status: 'downloaded',
      shardId,
      dbPath: targetPath,
      etag: finalEtag,
      bytesDownloaded: downloadedCheck.sizeBytes,
      elapsedMs,
      syncedAt,
    };
  } catch (err) {
    if (tmpPath) {
      await Promise.all([
        fs.promises.rm(tmpPath, { force: true }).catch(() => {}),
        fs.promises.rm(`${tmpPath}-wal`, { force: true }).catch(() => {}),
        fs.promises.rm(`${tmpPath}-shm`, { force: true }).catch(() => {}),
      ]);
    }
    const elapsedMs = Date.now() - startedAt;
    if (options.optional && isS3NotFoundError(err)) {
      console.log(
        `[local-menu-sync] ${shardTag}Optional shard not found at ${s3Uri} (404/NoSuchKey) — skipping (${elapsedMs} ms)`,
      );
      return {
        status: 'missing',
        shardId,
        dbPath: targetPath,
        etag: null,
        bytesDownloaded: 0,
        elapsedMs,
        syncedAt: Date.now(),
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    const hasExisting = fs.existsSync(targetPath);
    console.warn(
      `[local-menu-sync] ${shardTag}Failed to sync ${s3Uri}: ${message} — continuing with ${
        hasExisting ? 'existing local DB' : 'live pipeline fallback'
      }`,
    );
    return {
      status: 'failed',
      shardId,
      dbPath: targetPath,
      etag: null,
      bytesDownloaded: 0,
      elapsedMs,
      error: message,
    };
  } finally {
    if (ownsAdapter) {
      adapter.destroy?.();
    }
  }
}

/**
 * Optional startup / hot-reload S3 sync for a single Tier 0 compacted SQLite menu index DB.
 * Uses existing AWS credentials (env vars, ~/.aws profile, or EC2 IAM role),
 * skips re-downloading unchanged files via `.etag` sidecar comparison, streams
 * directly to disk without buffering in RAM, validates SQLite header + schema + size,
 * and swaps atomically via same-directory `.tmp` -> `rename`.
 */
export async function syncLocalMenuDbFromS3(
  options: SyncLocalMenuDbOptions = {},
): Promise<LocalMenuDbSyncResult> {
  const s3Uri = (
    options.s3Uri !== undefined ? options.s3Uri : config.localMenuDbS3Uri
  )?.trim();
  const targetPath =
    options.targetPath !== undefined
      ? options.targetPath
      : config.localMenuDbPath;

  if (!s3Uri || !targetPath) {
    return {
      status: 'disabled',
      shardId: options.shardId,
      dbPath: targetPath ?? null,
      etag: null,
      bytesDownloaded: 0,
      elapsedMs: 0,
    };
  }

  const lockKey = path.resolve(targetPath);
  const existing = inFlightSyncByPath.get(lockKey);
  if (existing) {
    return existing;
  }

  const promise = runSingleShardSync(s3Uri, targetPath, options).finally(() => {
    if (inFlightSyncByPath.get(lockKey) === promise) {
      inFlightSyncByPath.delete(lockKey);
    }
  });
  inFlightSyncByPath.set(lockKey, promise);
  return promise;
}

/**
 * Sequentially syncs all configured Tier 0 regional SQLite shards from S3
 * (1 `.tmp` file on disk at a time to stay safe on `t4g.small` EBS/RAM).
 * Missing optional shards (404 / NoSuchKey) return `status: 'missing'` without
 * failing startup or touching any existing local DB.
 */
export async function syncLocalMenuShardsFromS3(
  options: SyncLocalMenuShardsOptions = {},
): Promise<MultiShardSyncResult> {
  const startedAt = Date.now();
  const shards = options.shards ?? config.localMenuShards;
  const s3Shards = shards.filter((s) => Boolean(s.s3Uri && s.dbPath));

  const shardResults: Record<string, LocalMenuDbSyncResult> = {};
  if (s3Shards.length === 0) {
    for (const shard of shards) {
      shardResults[shard.id] = {
        status: 'disabled',
        shardId: shard.id,
        dbPath: shard.dbPath,
        etag: null,
        bytesDownloaded: 0,
        elapsedMs: 0,
      };
    }
    return {
      status: 'disabled',
      etag: null,
      bytesDownloaded: 0,
      elapsedMs: 0,
      syncedAt: Date.now(),
      shards: shardResults,
    };
  }

  const ownsAdapter = !options.adapter;
  const sharedAdapter =
    options.adapter ??
    createAwsSdkS3Adapter(options.region ?? config.awsS3Region);

  let totalBytes = 0;
  try {
    for (const shard of shards) {
      if (!shard.s3Uri || !shard.dbPath) {
        shardResults[shard.id] = {
          status: 'disabled',
          shardId: shard.id,
          dbPath: shard.dbPath,
          etag: null,
          bytesDownloaded: 0,
          elapsedMs: 0,
        };
        continue;
      }

      const res = await syncLocalMenuDbFromS3({
        s3Uri: shard.s3Uri,
        targetPath: shard.dbPath,
        shardId: shard.id,
        optional: shard.optional,
        region: options.region,
        headTimeoutMs: options.headTimeoutMs,
        downloadTimeoutMs: options.downloadTimeoutMs,
        adapter: sharedAdapter,
      });
      shardResults[shard.id] = res;
      totalBytes += res.bytesDownloaded;

      if (options.onShardSynced) {
        try {
          await options.onShardSynced(shard.id, res);
        } catch (cbErr) {
          console.warn(
            `[local-menu-sync] onShardSynced callback failed for shard "${shard.id}":`,
            cbErr instanceof Error ? cbErr.message : String(cbErr),
          );
        }
      }
    }
  } finally {
    if (ownsAdapter) {
      sharedAdapter.destroy?.();
    }
  }

  const activeResults = s3Shards.map((s) => shardResults[s.id]);
  let aggStatus: LocalMenuDbSyncStatus = 'up_to_date';
  const failedCount = activeResults.filter((r) => r.status === 'failed').length;
  if (failedCount === activeResults.length && activeResults.length > 0) {
    aggStatus = 'failed';
  } else if (failedCount > 0) {
    aggStatus = 'partial_failure';
  } else if (activeResults.some((r) => r.status === 'downloaded')) {
    aggStatus = 'downloaded';
  } else if (activeResults.some((r) => r.status === 'up_to_date')) {
    aggStatus = 'up_to_date';
  } else if (activeResults.every((r) => r.status === 'missing')) {
    aggStatus = 'missing';
  }

  const firstEtag =
    activeResults.find((r) => r.etag !== null)?.etag ?? null;

  return {
    status: aggStatus,
    etag: firstEtag,
    bytesDownloaded: totalBytes,
    elapsedMs: Date.now() - startedAt,
    syncedAt: Date.now(),
    shards: shardResults,
  };
}

/**
 * Opt-in periodic S3 ETag hot-reload scheduler.
 * Disabled by default (`intervalMs <= 0`). Guards cycles with a single-flight mutex
 * and calls `timer.unref?.()` so process shutdown and tests never hang.
 */
export function startPeriodicMenuDbSync(
  options: PeriodicMenuDbSyncOptions = {},
): PeriodicMenuDbSyncHandle | null {
  const intervalMs = options.intervalMs ?? config.localMenuDbSyncIntervalMs;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return null;
  }

  let running = false;
  let stopped = false;

  const triggerNow = async (): Promise<MultiShardSyncResult | null> => {
    if (stopped || running) return null;
    running = true;
    try {
      const result = await syncLocalMenuShardsFromS3(options);
      if (!stopped) {
        options.onCycleComplete?.(result);
      }
      return result;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void triggerNow().catch((err) => {
      console.warn(
        '[local-menu-sync] Periodic sync cycle error:',
        err instanceof Error ? err.message : String(err),
      );
    });
  }, intervalMs);
  timer.unref?.();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    triggerNow,
  };
}
