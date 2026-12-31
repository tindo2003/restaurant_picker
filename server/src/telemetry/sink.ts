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

const noopSink: TelemetrySink = {
  recordSearchRun() {},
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
let backupTimer: NodeJS.Timeout | null = null;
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
    createSnapshot: (targetPath) => sinkRef.createConsistentSnapshot(targetPath),
  })
    .then((result) => {
      lastBackupResult = result;
      return result;
    })
    .finally(() => {
      backupInFlight = null;
    });

  return backupInFlight;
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

  sqliteSink = new SqliteTelemetrySink();
  activeSink = sqliteSink;

  // Record initial snapshot & schedule 15-minute runtime health snapshots
  recordCurrentSystemSnapshot();
  snapshotTimer = setInterval(() => {
    recordCurrentSystemSnapshot();
  }, SNAPSHOT_INTERVAL_MS);
  snapshotTimer.unref();

  // Schedule periodic S3 snapshot backups when TELEMETRY_S3_BACKUP_URI is configured
  if (config.telemetryS3BackupUri) {
    const intervalMs = config.telemetryS3BackupIntervalHours * 60 * 60 * 1000;
    backupTimer = setInterval(() => {
      void triggerTelemetryS3Backup();
    }, intervalMs);
    backupTimer.unref();
    console.log(
      `[telemetry] SQLite sink ready at ${sqliteSink.dbPath} | S3 backup enabled (${config.telemetryS3BackupUri}, every ${config.telemetryS3BackupIntervalHours}h)`,
    );
  } else {
    console.log(
      `[telemetry] SQLite sink ready at ${sqliteSink.dbPath} | S3 backup disabled (set TELEMETRY_S3_BACKUP_URI to enable)`,
    );
  }

  return activeSink;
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

export function shutdownTelemetry(): void {
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
  }
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
  if (sqliteSink) {
    sqliteSink.close();
    sqliteSink = null;
  }
  activeSink = noopSink;
}
