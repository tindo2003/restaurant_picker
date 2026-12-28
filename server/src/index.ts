import cors from 'cors';
import express from 'express';
import { config } from './config.js';
import { getCacheDb } from './db/cache.js';
import { geocodeRouter } from './routes/geocode.js';
import { searchRouter } from './routes/search.js';
import { isBedrockConfigured } from './services/bedrock.js';
import { isGeminiConfigured } from './services/gemini.js';

const app = express();

app.use(cors());
app.use(express.json());
app.use((req, _res, next) => {
  console.log(`[dish-finder] ${req.method} ${req.url}`);
  next();
});

// Initialize SQLite cache on startup
getCacheDb();

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    mockMode: config.useMockData,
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

app.listen(config.port, '127.0.0.1', () => {
  console.log(
    `[dish-finder] API listening on http://127.0.0.1:${config.port} | mode=${config.useMockData ? 'MOCK (zero API spend)' : 'LIVE'} | bedrock=${isBedrockConfigured() ? config.bedrockModelId : 'off'} | gemini=${isGeminiConfigured() ? config.geminiModelId : 'off'}`,
  );
});
