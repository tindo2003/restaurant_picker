import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { config } from './config.js';
import { getCacheDb } from './db/cache.js';
import { geocodeRouter } from './routes/geocode.js';
import { searchRouter } from './routes/search.js';
import { telemetryRouter } from './routes/telemetry.js';
import { isBedrockConfigured } from './services/bedrock.js';
import { isGeminiConfigured } from './services/gemini.js';
import {
  startPeriodicMenuDbSync,
  syncLocalMenuShardsFromS3,
  type MultiShardSyncResult,
} from './services/localMenuDbSync.js';
import { getLocalMenuIndex } from './services/localMenuIndex.js';
import { startInProcessTelemetryExporter } from './services/telemetryExporter.js';
import {
  getLastBackupResult,
  initTelemetry,
  shutdownTelemetry,
  waitForInFlightBackup,
} from './telemetry/sink.js';

async function startServer(): Promise<void> {
  const app = express();
  // Trust configured proxy hops (defaults to 1 for reverse proxy on EC2) so req.ip is per-client
  app.set('trust proxy', config.trustProxy);

  app.use(cors());
  app.use(express.json({ limit: '64kb' }));
  app.use((req, _res, next) => {
    console.log(`[dish-finder] ${req.method} ${req.url}`);
    next();
  });

  // Initialize built-in Node 22 SQLite cache store (runs idempotent shard-safe migrations)
  const cache = getCacheDb();

  // Startup S3 sync across all configured regional shards before opening read-only SQLite DBs
  let latestSync: MultiShardSyncResult = await syncLocalMenuShardsFromS3({
    shards: config.localMenuShards,
  });
  const localIndex = getLocalMenuIndex();

  // Track shards whose previous reloadShard() failed so subsequent 'up_to_date' sync cycles retry them
  const failedReloadShards = new Set<string>();

  // Opt-in periodic S3 ETag hot-reload (disabled by default when LOCAL_MENU_DB_SYNC_INTERVAL_MS=0)
  const periodicSync = startPeriodicMenuDbSync({
    shards: config.localMenuShards,
    intervalMs: config.localMenuDbSyncIntervalMs,
    onShardSynced: (shardId, result) => {
      const shouldReload =
        result.dbPath &&
        (result.status === 'downloaded' ||
          (result.status === 'up_to_date' &&
            (failedReloadShards.has(shardId) || !localIndex.isShardEnabled(shardId))));
      if (shouldReload && result.dbPath) {
        const ok = localIndex.reloadShard(shardId, result.dbPath, {
          onIdGenerationChanged: (changedShardId) => {
            console.warn(
              `[local-menu-sync] Shard "${changedShardId}" restaurant ID generation changed on rebuild; clearing stale restaurant_place_links.`,
            );
            void cache.deletePlaceLinksForShard(changedShardId);
          },
        });
        if (ok) {
          failedReloadShards.delete(shardId);
        } else {
          failedReloadShards.add(shardId);
        }
      }
    },
    onCycleComplete: (cycleResult) => {
      latestSync = cycleResult;
    },
  });

  // Initialize dedicated SQLite telemetry store (data/telemetry.db) & daily S3 snapshot timer
  initTelemetry();

  // In-process daily + startup catch-up telemetry JSONL exporter to S3 + 30-day rolling cache prune
  if (!config.useMockData) {
    startInProcessTelemetryExporter(cache);
  }

  app.get('/api/health', (_req, res) => {
    const liveIndexStatus = localIndex.getStatus();
    const enrichedShards = (liveIndexStatus.shards ?? []).map((shard) => {
      const syncInfo = latestSync.shards[shard.id];
      return {
        ...shard,
        syncStatus: syncInfo?.status,
        etag: syncInfo?.etag ?? null,
        lastSyncedAt: syncInfo?.syncedAt ?? null,
        ...(syncInfo?.error ? { error: syncInfo.error } : {}),
      };
    });

    res.json({
      ok: true,
      mockMode: config.useMockData,
      cacheBackend: cache.backend,
      localIndex: {
        ...liveIndexStatus,
        shards: enrichedShards,
      },
      localIndexSync: {
        status: latestSync.status,
        etag: latestSync.etag,
        elapsedMs: latestSync.elapsedMs,
        shards: latestSync.shards,
      },
      telemetry: {
        enabled: config.telemetryEnabled,
        adminUiEnabled: config.telemetryAdminToken.length > 0,
        s3BackupEnabled: Boolean(config.telemetryS3BackupUri),
        lastBackupStatus: getLastBackupResult()?.status ?? null,
      },
      providers: {
        googlePlaces: config.googlePlacesApiKey.length > 0,
        awsBedrock: isBedrockConfigured(),
        geminiGrounding: isGeminiConfigured(),
      },
      guardrails: {
        maxCandidatesPerWave: config.maxCandidatesPerWave,
        autoWidenMaxMiles: config.autoWidenMaxMiles,
        cacheTtlDays: config.cacheTtlDays,
      },
    });
  });

  app.use('/api', geocodeRouter);
  app.use('/api', searchRouter);
  app.use('/api', telemetryRouter);

  // Serve built React SPA when client/dist exists (production / EC2)
  if (fs.existsSync(config.clientDistDir)) {
    app.use(express.static(config.clientDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) {
        next();
        return;
      }
      res.sendFile(path.join(config.clientDistDir, 'index.html'));
    });
  }

  const server = app.listen(config.port, config.host, () => {
    console.log(
      `[dish-finder] Server listening on http://${config.host}:${config.port} | mode=${config.useMockData ? 'MOCK' : 'LIVE'} | cache=${cache.backend}`,
    );
  });

  let shuttingDown = false;
  let resourcesClosed = false;
  const closeResourcesOnce = () => {
    if (resourcesClosed) return;
    resourcesClosed = true;
    try {
      localIndex.close();
    } catch {
      // ignore close error
    }
    try {
      cache.close();
    } catch {
      // ignore close error
    }
    try {
      shutdownTelemetry();
    } catch {
      // ignore close error
    }
  };

  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(
      `[dish-finder] Received ${signal} — draining active requests before closing DBs and telemetry…`,
    );
    periodicSync?.stop();

    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      closeResourcesOnce();
      process.exit(0);
    }, 5000);
    forceTimer.unref();

    server.close(() => {
      void waitForInFlightBackup(2500).finally(() => {
        clearTimeout(forceTimer);
        closeResourcesOnce();
        process.exit(0);
      });
    });
    server.closeIdleConnections?.();
  };

  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('[dish-finder] Fatal startup error:', err);
  process.exit(1);
});
