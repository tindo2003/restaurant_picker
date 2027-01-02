import fs from 'node:fs';
import { config } from '../config.js';
import { backupTelemetryDbToS3 } from './s3Backup.js';
import { SqliteTelemetrySink } from './sqliteSink.js';
import type {
  SystemSnapshotEvent,
  TelemetryBackupResult,
  TelemetrySink,
} from './types.js';

const SNAPSHOT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const BACKUP_CHECK_INTERVAL_MS = 60 * 60 * 1000; // Check hourly against persisted last_backup_at
const STARTUP_BACKUP_CHECK_DELAY_MS = 2 * 60 * 1000; // Check 2m after startup so restarts don't skip backups
const LAST_BACKUP_META_KEY = 'last_backup_at';

const noopSink: TelemetrySink = {
  recordSearchRun() {},
  recordSearchRunHydrateDelta() {},
  recordSpan() {},
  recordApiUsage() {},
  recordClientEvent() {},
  recordSystemSnapshot() {},
  flush() {},
  getDroppedEventsTotal() {
    return 0;
  },
  close() {},
};

let activeSink: TelemetrySink = noopSink;
let sqliteSink: SqliteTelemetrySink | null = null;
let snapshotTimer: NodeJS.Timeout | null = null;
let backupCheckTimer: NodeJS.Timeout | null = null;
let startupBackupTimer: NodeJS.Timeout | null = null;
let activeSseStreams = 0;
let lastBackupResult: TelemetryBackupResult | null = null;
let backupInFlight: Promise<TelemetryBackupResult> | null = null;

function fileSizeMb(filePath: string | null): number {
  if (!filePath || filePath === ':memory:') return 0;
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += fs.statSync(`${filePath}${suffix}`).size;
    } catch {
      // ignore missing file
    }
  }
  return Math.round((total / (1024 * 1024)) * 100) / 100;
}

export function incrementActiveSseStreams(): void {
  activeSseStreams += 1;
}

export function decrementActiveSseStreams(): void {
  activeSseStreams = Math.max(0, activeSseStreams - 1);
}

export function getActiveSseStreams(): number {
  return activeSseStreams;
}

export function buildSystemSnapshot(): SystemSnapshotEvent {
  const mem = process.memoryUsage();
  return {
    createdAt: Date.now(),
    rssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
    heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
    cacheDbMb: fileSizeMb(config.dbPath),
    menuDbMb: fileSizeMb(config.localMenuDbPath),
    telemetryStorageMb: sqliteSink ? sqliteSink.getStorageSizeMb() : 0,
    activeSseStreams,
    droppedEventsTotal: activeSink.getDroppedEventsTotal(),
    uptimeSec: Math.round(process.uptime()),
  };
}

export function recordCurrentSystemSnapshot(): SystemSnapshotEvent {
  const snap = buildSystemSnapshot();
  activeSink.recordSystemSnapshot(snap);
  return snap;
}

export function getLastBackupResult(): TelemetryBackupResult | null {
  return lastBackupResult;
}

export function isBackupDue(
  sink: SqliteTelemetrySink,
  intervalHours = config.telemetryS3BackupIntervalHours,
  nowMs = Date.now(),
): boolean {
  const raw = sink.getMeta(LAST_BACKUP_META_KEY);
  if (!raw) return true;
  const lastAt = Number(raw);
  if (!Number.isFinite(lastAt)) return true;
  return nowMs - lastAt >= intervalHours * 60 * 60 * 1000;
}

export async function triggerTelemetryS3Backup(): Promise<TelemetryBackupResult> {
  if (!sqliteSink) {
    return {
      status: 'disabled',
      bucket: null,
      key: null,
      latestKey: null,
      bytesUploaded: 0,
      elapsedMs: 0,
      timestamp: Date.now(),
      error: 'SQLite telemetry sink is not initialized',
    };
  }
  if (backupInFlight) return backupInFlight;

  const sinkRef = sqliteSink;
  backupInFlight = backupTelemetryDbToS3({
    createSnapshot: (targetPath, signal) =>
      sinkRef.createConsistentSnapshot(targetPath, signal),
  })
    .then((result) => {
      lastBackupResult = result;
      if (result.status === 'uploaded') {
        sinkRef.setMeta(LAST_BACKUP_META_KEY, String(result.timestamp));
      }
      return result;
    })
    .finally(() => {
      backupInFlight = null;
    });

  return backupInFlight;
}

async function runScheduledBackupIfDue(): Promise<void> {
  if (!sqliteSink || !config.telemetryS3BackupUri) return;
  try {
    if (isBackupDue(sqliteSink)) {
      await triggerTelemetryS3Backup();
    }
  } catch (err) {
    console.warn(
      '[telemetry] Scheduled S3 backup failed (fail-open):',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export function initTelemetry(): TelemetrySink {
  if (!config.telemetryEnabled) {
    activeSink = noopSink;
    sqliteSink = null;
    return activeSink;
  }

  if (sqliteSink) {
    return sqliteSink;
  }

  try {
    sqliteSink = new SqliteTelemetrySink();
    activeSink = sqliteSink;

    // Record initial snapshot & schedule 15-minute runtime health snapshots
    recordCurrentSystemSnapshot();
    snapshotTimer = setInterval(() => {
      recordCurrentSystemSnapshot();
    }, SNAPSHOT_INTERVAL_MS);
    snapshotTimer.unref();

    // Check hourly (plus shortly after startup) against persisted `last_backup_at` so
    // frequent server restarts/deploys never starve scheduled S3 backups.
    if (config.telemetryS3BackupUri) {
      startupBackupTimer = setTimeout(() => {
        void runScheduledBackupIfDue();
      }, STARTUP_BACKUP_CHECK_DELAY_MS);
      startupBackupTimer.unref();

      backupCheckTimer = setInterval(() => {
        void runScheduledBackupIfDue();
      }, BACKUP_CHECK_INTERVAL_MS);
      backupCheckTimer.unref();

      console.log(
        `[telemetry] SQLite sink ready at ${sqliteSink.dbPath} | S3 backup enabled (${config.telemetryS3BackupUri}, every ${config.telemetryS3BackupIntervalHours}h)`,
      );
    } else {
      console.log(
        `[telemetry] SQLite sink ready at ${sqliteSink.dbPath} | S3 backup disabled (set TELEMETRY_S3_BACKUP_URI to enable)`,
      );
    }

    return activeSink;
  } catch (err) {
    console.warn(
      '[telemetry] Failed to initialize SQLite telemetry sink (falling back to noopSink):',
      err instanceof Error ? err.message : String(err),
    );
    shutdownTelemetry();
    return noopSink;
  }
}

export function getTelemetrySink(): TelemetrySink {
  return activeSink;
}

export function getSqliteTelemetrySink(): SqliteTelemetrySink | null {
  return sqliteSink;
}

export function setTelemetrySink(sink: TelemetrySink | null): void {
  activeSink = sink ?? noopSink;
  sqliteSink = sink instanceof SqliteTelemetrySink ? sink : null;
}

export async function waitForInFlightBackup(timeoutMs = 3000): Promise<void> {
  if (!backupInFlight) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      backupInFlight.then(() => undefined).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function shutdownTelemetry(): void {
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
  }
  if (backupCheckTimer) {
    clearInterval(backupCheckTimer);
    backupCheckTimer = null;
  }
  if (startupBackupTimer) {
    clearTimeout(startupBackupTimer);
    startupBackupTimer = null;
  }
  if (sqliteSink) {
    sqliteSink.close();
    sqliteSink = null;
  }
  activeSink = noopSink;
}
