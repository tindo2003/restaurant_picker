import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { config } from '../config.js';
import type { DishCacheStore, SearchTelemetryRecord } from '../db/cache.js';

export interface TelemetryExportOptions {
  bucket?: string | null;
  prefix?: string;
  region?: string;
  intervalMs?: number;
  retentionDays?: number;
}

export function resolveTelemetryS3Config(options: TelemetryExportOptions = {}): {
  bucket: string | null;
  prefix: string;
  region: string;
} {
  let bucket = (options.bucket ?? process.env.TELEMETRY_S3_BUCKET ?? '').trim() || null;
  if (!bucket && config.localMenuDbS3Uri) {
    const m = /^s3:\/\/([^/]+)\//.exec(config.localMenuDbS3Uri);
    if (m) bucket = m[1];
  }
  const rawPrefix = (options.prefix ?? process.env.TELEMETRY_S3_PREFIX ?? 'telemetry/').trim();
  const prefix = rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;
  const region = (options.region ?? config.awsS3Region).trim();
  return { bucket, prefix, region };
}

export function groupTelemetryByUtcDay(
  rows: SearchTelemetryRecord[],
): Map<string, SearchTelemetryRecord[]> {
  const byDay = new Map<string, SearchTelemetryRecord[]>();
  for (const row of rows) {
    const day = new Date(row.createdAt).toISOString().slice(0, 10);
    const list = byDay.get(day) ?? [];
    list.push(row);
    byDay.set(day, list);
  }
  return byDay;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Returns the UTC midnight timestamp (`00:00:00.000Z`) `daysAgo` calendar days before `nowMs`.
 * Aligning exports to UTC day boundaries prevents partial-day S3 overwrites.
 */
export function getUtcDayStartMs(nowMs = Date.now(), daysAgo = 0): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysAgo);
}

export async function exportTelemetrySnapshotToS3(
  cache: DishCacheStore,
  options: TelemetryExportOptions & {
    lookbackDays?: number;
    nowMs?: number;
    s3Client?: S3Client;
  } = {},
): Promise<{
  status: 'exported' | 'skipped' | 'empty' | 'error';
  uploadedKeys: string[];
  rowCount: number;
  prunedRows: number;
  error?: string;
}> {
  const prunedRows = cache.pruneExpiredRows(options.retentionDays ?? 30);
  const { bucket, prefix, region } = resolveTelemetryS3Config(options);

  if (!bucket || (!options.s3Client && !config.hasAwsCredentials)) {
    return {
      status: 'skipped',
      uploadedKeys: [],
      rowCount: 0,
      prunedRows,
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  const lookbackDays = Math.max(0, Math.floor(options.lookbackDays ?? 2));
  const byDay = new Map<string, SearchTelemetryRecord[]>();
  let totalRows = 0;

  // Query each complete UTC day window [dayStart, dayEnd) separately so the oldest boundary day
  // is never truncated mid-day and no single-query LIMIT can drop newer days.
  for (let offset = lookbackDays; offset >= 0; offset -= 1) {
    const dayStartMs = getUtcDayStartMs(nowMs, offset);
    const dayEndMs = dayStartMs + MS_PER_DAY;
    const dayRows = cache.getTelemetryRowsForExport(dayStartMs, 20_000, dayEndMs);
    if (dayRows.length === 0) continue;
    const dayKey = new Date(dayStartMs).toISOString().slice(0, 10);
    byDay.set(dayKey, dayRows);
    totalRows += dayRows.length;
  }

  if (totalRows === 0) {
    return {
      status: 'empty',
      uploadedKeys: [],
      rowCount: 0,
      prunedRows,
    };
  }

  const client = options.s3Client ?? new S3Client({ region });
  const uploadedKeys: string[] = [];

  try {
    for (const [day, dayRows] of byDay.entries()) {
      const key = `${prefix}${day}.jsonl`;
      const body = dayRows.map((r) => JSON.stringify(r)).join('\n') + '\n';
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/x-ndjson',
        }),
      );
      uploadedKeys.push(key);
    }
    return {
      status: 'exported',
      uploadedKeys,
      rowCount: totalRows,
      prunedRows,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[telemetry-exporter] S3 export failed (${bucket}/${prefix}):`, msg);
    return {
      status: 'error',
      uploadedKeys,
      rowCount: totalRows,
      prunedRows,
      error: msg,
    };
  }
}

/**
 * Starts the in-process daily + startup catch-up telemetry exporter inside the Express server.
 * Deploys cleanly with zero new systemd units on EC2 and uses the existing EC2 IAM Instance Profile.
 */
export function startInProcessTelemetryExporter(
  cache: DishCacheStore,
  options: TelemetryExportOptions = {},
): { stop: () => void } {
  const intervalMs = options.intervalMs ?? 24 * 60 * 60 * 1000;
  const runOnce = async (trigger: 'startup' | 'daily') => {
    const res = await exportTelemetrySnapshotToS3(cache, {
      ...options,
      lookbackDays: trigger === 'startup' ? 3 : 2,
    });
    if (res.status === 'exported') {
      console.log(
        `[telemetry-exporter] ${trigger} exported ${res.rowCount} rows to ${res.uploadedKeys.join(', ')} (pruned ${res.prunedRows} expired rows)`,
      );
    }
  };

  // Defer startup catch-up by 20s so it never competes with server boot / S3 DB sync
  const startupTimer = setTimeout(() => {
    void runOnce('startup');
  }, 20_000);
  startupTimer.unref?.();

  const dailyTimer = setInterval(() => {
    void runOnce('daily');
  }, intervalMs);
  dailyTimer.unref?.();

  return {
    stop: () => {
      clearTimeout(startupTimer);
      clearInterval(dailyTimer);
    },
  };
}
