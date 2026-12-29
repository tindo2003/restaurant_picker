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
import { getLocalMenuIndex } from './services/localMenuIndex.js';

const app = express();

app.use(cors());
app.use(express.json());
app.use((req, _res, next) => {
  console.log(`[dish-finder] ${req.method} ${req.url}`);
  next();
});

// Initialize built-in Node 22 SQLite cache store and optional Tier 0 local menu index
const cache = getCacheDb();
const localIndex = getLocalMenuIndex();

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    mockMode: config.useMockData,
    cacheBackend: cache.backend,
    localIndex: localIndex.getStatus(),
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

app.listen(config.port, config.host, () => {
  console.log(
    `[dish-finder] Server listening on http://${config.host}:${config.port} | mode=${config.useMockData ? 'MOCK' : 'LIVE'} | cache=${cache.backend}`,
  );
});
