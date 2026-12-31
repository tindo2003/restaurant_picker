import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import {
  CopyObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { config } from '../config.js';
import type { TelemetryBackupResult } from './types.js';

export interface ParsedS3Prefix {
  bucket: string;
  prefix: string;
}

export interface S3BackupAdapter {
  putObject(params: {
    bucket: string;
    key: string;
    body: Readable;
    contentLength: number;
    contentType: string;
    signal?: AbortSignal;
  }): Promise<void>;
  copyObject(params: {
    bucket: string;
    sourceKey: string;
    destinationKey: string;
    contentType: string;
    signal?: AbortSignal;
  }): Promise<void>;
  destroy?(): void;
}

export interface BackupTelemetryOptions {
  s3Uri?: string | null;
  region?: string;
  timeoutMs?: number;
  now?: Date;
  createSnapshot: (
    targetPath: string,
    signal?: AbortSignal,
  ) => void | Promise<void>;
  adapter?: S3BackupAdapter;
}

const DEFAULT_BACKUP_TIMEOUT_MS = 120_000;

function isAccessDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (e.$metadata?.httpStatusCode === 403) return true;
  const tag = `${e.name ?? ''} ${e.Code ?? ''} ${e.code ?? ''} ${e.message ?? ''}`;
  return /AccessDenied|Forbidden|403/i.test(tag);
}

export function parseS3BackupPrefix(uri: string): ParsedS3Prefix {
  const trimmed = uri.trim();
  const match = /^s3:\/\/([^/\s]+)(?:\/(.*))?$/i.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid TELEMETRY_S3_BACKUP_URI "${uri}". Expected format: s3://<bucket>/<prefix>`,
    );
  }
  const bucket = match[1].trim();
  const rawPrefix = (match[2] ?? '').replace(/^\/+/, '').replace(/\/+$/, '').trim();
  const prefix = rawPrefix ? `${rawPrefix}/` : 'telemetry/backups/';
  return { bucket, prefix };
}

function encodeCopySource(bucket: string, key: string): string {
  const encodedKey = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${encodeURIComponent(bucket)}/${encodedKey}`;
}

function createAwsS3BackupAdapter(region: string): S3BackupAdapter {
  const client = new S3Client({
    region,
    followRegionRedirects: true,
  });
  return {
    async putObject(params) {
      await client.send(
        new PutObjectCommand({
          Bucket: params.bucket,
          Key: params.key,
          Body: params.body,
          ContentLength: params.contentLength,
          ContentType: params.contentType,
        }),
        { abortSignal: params.signal },
      );
    },
    async copyObject(params) {
      await client.send(
        new CopyObjectCommand({
          Bucket: params.bucket,
          Key: params.destinationKey,
          CopySource: encodeCopySource(params.bucket, params.sourceKey),
          ContentType: params.contentType,
          MetadataDirective: 'REPLACE',
        }),
        { abortSignal: params.signal },
      );
    },
    destroy() {
      client.destroy();
    },
  };
}

function formatUtcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Creates a transactionally consistent SQLite snapshot via `VACUUM INTO`,
 * gzip-compresses it to a temporary file, streams the `.db.gz` directly from disk
 * (zero full-file RAM buffer) to S3 (`telemetry-YYYY-MM-DD.db.gz`), and updates
 * `telemetry-latest.db.gz` via server-side `CopyObjectCommand` (falling back to a
 * second streamed `PutObjectCommand` if the IAM role is write-only `s3:PutObject`).
 */
export async function backupTelemetryDbToS3(
  options: BackupTelemetryOptions,
): Promise<TelemetryBackupResult> {
  const startedAt = Date.now();
  const now = options.now ?? new Date();
  const s3Uri = (
    options.s3Uri !== undefined ? options.s3Uri : config.telemetryS3BackupUri
  )?.trim();

  if (!s3Uri) {
    return {
      status: 'disabled',
      bucket: null,
      key: null,
      latestKey: null,
      bytesUploaded: 0,
      elapsedMs: 0,
      timestamp: startedAt,
    };
  }

  const ownsAdapter = !options.adapter;
  let adapter: S3BackupAdapter | null = options.adapter ?? null;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS;

  let tmpDir: string | null = null;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`S3 backup timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );

  try {
    const { bucket, prefix } = parseS3BackupPrefix(s3Uri);
    if (!adapter) {
      adapter = createAwsS3BackupAdapter(options.region ?? config.awsS3Region);
    }
    tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'dishmap-telemetry-backup-'),
    );
    const rawSnapshotPath = path.join(tmpDir, 'telemetry.db');
    const gzSnapshotPath = path.join(tmpDir, 'telemetry.db.gz');

    await options.createSnapshot(rawSnapshotPath, controller.signal);

    await pipeline(
      fs.createReadStream(rawSnapshotPath),
      createGzip({ level: 6 }),
      fs.createWriteStream(gzSnapshotPath),
      { signal: controller.signal },
    );

    const gzStat = await fs.promises.stat(gzSnapshotPath);
    const datedKey = `${prefix}telemetry-${formatUtcDate(now)}.db.gz`;
    const latestKey = `${prefix}telemetry-latest.db.gz`;

    await adapter.putObject({
      bucket,
      key: datedKey,
      body: fs.createReadStream(gzSnapshotPath),
      contentLength: gzStat.size,
      contentType: 'application/gzip',
      signal: controller.signal,
    });

    try {
      await adapter.copyObject({
        bucket,
        sourceKey: datedKey,
        destinationKey: latestKey,
        contentType: 'application/gzip',
        signal: controller.signal,
      });
    } catch (copyErr) {
      if (!isAccessDeniedError(copyErr) || controller.signal.aborted) {
        throw copyErr;
      }
      // Write-only IAM roles (s3:PutObject without s3:GetObject) cannot CopyObject;
      // fall back cleanly to a second streamed PutObject for telemetry-latest.db.gz.
      console.warn(
        `[telemetry-backup] CopyObject denied for ${latestKey} (add s3:GetObject to avoid second upload) — falling back to streamed PutObject`,
      );
      await adapter.putObject({
        bucket,
        key: latestKey,
        body: fs.createReadStream(gzSnapshotPath),
        contentLength: gzStat.size,
        contentType: 'application/gzip',
        signal: controller.signal,
      });
    }

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[telemetry-backup] Streamed ${(gzStat.size / 1024).toFixed(1)} KB snapshot to s3://${bucket}/${datedKey} + updated latest (${elapsedMs} ms)`,
    );

    return {
      status: 'uploaded',
      bucket,
      key: datedKey,
      latestKey,
      bytesUploaded: gzStat.size,
      elapsedMs,
      timestamp: Date.now(),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const elapsedMs = Date.now() - startedAt;
    console.warn(`[telemetry-backup] S3 snapshot failed: ${message}`);
    return {
      status: 'failed',
      bucket: null,
      key: null,
      latestKey: null,
      bytesUploaded: 0,
      elapsedMs,
      timestamp: Date.now(),
      error: message,
    };
  } finally {
    clearTimeout(timer);
    if (ownsAdapter && adapter) {
      adapter.destroy?.();
    }
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
