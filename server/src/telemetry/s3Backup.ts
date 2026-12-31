import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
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
    body: Buffer;
    contentType: string;
    contentEncoding?: string;
    signal?: AbortSignal;
  }): Promise<void>;
  destroy?(): void;
}

export interface BackupTelemetryOptions {
  s3Uri?: string | null;
  region?: string;
  timeoutMs?: number;
  now?: Date;
  createSnapshot: (targetPath: string) => void | Promise<void>;
  adapter?: S3BackupAdapter;
}

const DEFAULT_BACKUP_TIMEOUT_MS = 120_000;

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
          ContentType: params.contentType,
          ContentEncoding: params.contentEncoding,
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
 * gzip-compresses it to a temporary file, and uploads both a dated daily snapshot
 * (`telemetry-YYYY-MM-DD.db.gz`) and a rolling pointer (`telemetry-latest.db.gz`)
 * to S3. Always fail-open and cleans up temp files.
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
  const adapter =
    options.adapter ?? createAwsS3BackupAdapter(options.region ?? config.awsS3Region);
  const timeoutMs = options.timeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS;

  const tmpDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'dishmap-telemetry-backup-'),
  );
  const rawSnapshotPath = path.join(tmpDir, 'telemetry.db');
  const gzSnapshotPath = path.join(tmpDir, 'telemetry.db.gz');

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`S3 backup timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );

  try {
    const { bucket, prefix } = parseS3BackupPrefix(s3Uri);
    await options.createSnapshot(rawSnapshotPath);

    await pipeline(
      fs.createReadStream(rawSnapshotPath),
      createGzip({ level: 6 }),
      fs.createWriteStream(gzSnapshotPath),
      { signal: controller.signal },
    );

    const gzBody = await fs.promises.readFile(gzSnapshotPath);
    const datedKey = `${prefix}telemetry-${formatUtcDate(now)}.db.gz`;
    const latestKey = `${prefix}telemetry-latest.db.gz`;

    await adapter.putObject({
      bucket,
      key: datedKey,
      body: gzBody,
      contentType: 'application/gzip',
      signal: controller.signal,
    });
    await adapter.putObject({
      bucket,
      key: latestKey,
      body: gzBody,
      contentType: 'application/gzip',
      signal: controller.signal,
    });

    const elapsedMs = Date.now() - startedAt;
    console.log(
      `[telemetry-backup] Uploaded ${(gzBody.length / 1024).toFixed(1)} KB snapshot to s3://${bucket}/${datedKey} (${elapsedMs} ms)`,
    );

    return {
      status: 'uploaded',
      bucket,
      key: datedKey,
      latestKey,
      bytesUploaded: gzBody.length,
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
    if (ownsAdapter) {
      adapter.destroy?.();
    }
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
