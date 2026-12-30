import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { config } from '../config.js';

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
  | 'failed';

export interface LocalMenuDbSyncResult {
  status: LocalMenuDbSyncStatus;
  dbPath: string | null;
  etag: string | null;
  bytesDownloaded: number;
  elapsedMs: number;
  error?: string;
}

export interface SyncLocalMenuDbOptions {
  s3Uri?: string | null;
  targetPath?: string | null;
  region?: string;
  headTimeoutMs?: number;
  downloadTimeoutMs?: number;
  adapter?: S3SyncAdapter;
}

interface EtagSidecarPayload {
  uri: string;
  etag: string;
  sizeBytes?: number;
  syncedAt?: number;
}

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

/**
 * Optional startup S3 sync for the Tier 0 compacted SQLite menu index DB.
 * Uses existing AWS credentials (env vars, ~/.aws profile, or EC2 IAM role),
 * skips re-downloading unchanged files via `.etag` sidecar comparison, streams
 * directly to disk without buffering in RAM, validates the SQLite header + size,
 * and swaps atomically via same-directory `.tmp` -> `rename` before LocalMenuIndex
 * opens the database in read-only mode.
 */
export async function syncLocalMenuDbFromS3(
  options: SyncLocalMenuDbOptions = {},
): Promise<LocalMenuDbSyncResult> {
  const startedAt = Date.now();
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
      dbPath: targetPath ?? null,
      etag: null,
      bytesDownloaded: 0,
      elapsedMs: 0,
    };
  }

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
        `[local-menu-sync] Up to date (${formatMb(localCheck.sizeBytes)}, ETag ${remoteEtag}) — skipping S3 download (${elapsedMs} ms)`,
      );
      return {
        status: 'up_to_date',
        dbPath: targetPath,
        etag: remoteEtag,
        bytesDownloaded: 0,
        elapsedMs,
      };
    }

    console.log(
      `[local-menu-sync] Downloading ${s3Uri} -> ${targetPath}${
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

    // Atomic same-directory rename so readers never observe a partial DB file
    await fs.promises.rename(tmpPath, targetPath);
    tmpPath = null;

    const finalEtag = normalizeEtag(download.etag) ?? remoteEtag;
    if (finalEtag) {
      await writeEtagSidecarAtomic(etagPath, {
        uri: s3Uri,
        etag: finalEtag,
        sizeBytes: downloadedCheck.sizeBytes,
        syncedAt: Date.now(),
      });
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[local-menu-sync] Synced ${s3Uri} (${formatMb(downloadedCheck.sizeBytes)}, ETag ${finalEtag ?? 'none'}) in ${elapsedMs} ms`,
    );

    return {
      status: 'downloaded',
      dbPath: targetPath,
      etag: finalEtag,
      bytesDownloaded: downloadedCheck.sizeBytes,
      elapsedMs,
    };
  } catch (err) {
    if (tmpPath) {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    }
    const message = err instanceof Error ? err.message : String(err);
    const elapsedMs = Date.now() - startedAt;
    const hasExisting = fs.existsSync(targetPath);
    console.warn(
      `[local-menu-sync] Failed to sync ${s3Uri}: ${message} — continuing with ${
        hasExisting ? 'existing local DB' : 'live pipeline fallback'
      }`,
    );
    return {
      status: 'failed',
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
