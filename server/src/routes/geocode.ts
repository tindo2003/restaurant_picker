import { Router } from 'express';
import { getCacheDb } from '../db/cache.js';
import { BAY_AREA_PRESETS, geocodeLocation } from '../services/geocode.js';
import { getLocalMenuIndex } from '../services/localMenuIndex.js';

export const geocodeRouter = Router();

geocodeRouter.get('/presets', (_req, res) => {
  res.json({ presets: BAY_AREA_PRESETS });
});

geocodeRouter.get('/geocode', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) {
    res.status(400).json({ error: 'Missing location query (`q`).' });
    return;
  }

  const indexStatus = getLocalMenuIndex().getStatus();
  const activeBounds = (indexStatus.shards ?? [])
    .filter((s) => s.enabled && s.bounds !== null)
    .map((s) => s.bounds!);
  const result = await geocodeLocation(q, getCacheDb(), { activeBounds });
  if (!result) {
    res.status(404).json({
      error: `Could not locate "${q}". Try a city, neighborhood, ZIP code, or street address.`,
    });
    return;
  }

  res.json(result);
});
