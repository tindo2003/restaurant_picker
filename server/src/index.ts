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
import { syncLocalMenuDbFromS3 } from './services/localMenuDbSync.js';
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

  // Initialize built-in Node 22 SQLite cache store
  const cache = getCacheDb();

  // Optional Section 5 Step 3 startup S3 sync (atomic .tmp -> rename) before opening read-only SQLite DB
  const s3Sync = await syncLocalMenuDbFromS3();
  const localIndex = getLocalMenuIndex();

  // Initialize dedicated SQLite telemetry store (data/telemetry.db) & daily S3 snapshot timer
  initTelemetry();

  // In-process daily + startup catch-up telemetry JSONL exporter to S3 + 30-day rolling cache prune
  if (!config.useMockData) {
    startInProcessTelemetryExporter(cache);
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      mockMode: config.useMockData,
      cacheBackend: cache.backend,
      localIndex: localIndex.getStatus(),
      localIndexSync: {
        status: s3Sync.status,
        etag: s3Sync.etag,
        elapsedMs: s3Sync.elapsedMs,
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
  let telemetryClosed = false;
  const closeTelemetryOnce = () => {
    if (telemetryClosed) return;
    telemetryClosed = true;
    shutdownTelemetry();
  };

  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(
      `[dish-finder] Received ${signal} — draining active requests before closing telemetry…`,
    );

    const forceTimer = setTimeout(() => {
      closeTelemetryOnce();
      process.exit(0);
    }, 5000);
    forceTimer.unref();

    server.close(() => {
      void waitForInFlightBackup(2500).finally(() => {
        clearTimeout(forceTimer);
        closeTelemetryOnce();
        process.exit(0);
      });
    });
  };

  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('[dish-finder] Fatal startup error:', err);
  process.exit(1);
});
