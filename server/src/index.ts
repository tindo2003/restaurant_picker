import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { config } from './config.js';
import { getCacheDb } from './db/cache.js';
import { geocodeRouter } from './routes/geocode.js';
import { searchRouter } from './routes/search.js';
import { isBedrockConfigured } from './services/bedrock.js';
import { isGeminiConfigured } from './services/gemini.js';
import {
  startPeriodicMenuDbSync,
  syncLocalMenuShardsFromS3,
  type MultiShardSyncResult,
} from './services/localMenuDbSync.js';
import { getLocalMenuIndex } from './services/localMenuIndex.js';

async function startServer(): Promise<void> {
  const app = express();

  app.use(cors());
  app.use(express.json());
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

  // Opt-in periodic S3 ETag hot-reload (disabled by default when LOCAL_MENU_DB_SYNC_INTERVAL_MS=0)
  const periodicSync = startPeriodicMenuDbSync({
    shards: config.localMenuShards,
    intervalMs: config.localMenuDbSyncIntervalMs,
    onShardSynced: (shardId, result) => {
      if (result.status === 'downloaded' && result.dbPath) {
        localIndex.reloadShard(shardId, result.dbPath);
      }
    },
    onCycleComplete: (cycleResult) => {
      latestSync = cycleResult;
    },
  });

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
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[dish-finder] Received ${signal}, shutting down gracefully…`);
    periodicSync?.stop();
    server.close(() => {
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
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[dish-finder] Fatal startup error:', err);
  process.exit(1);
});
