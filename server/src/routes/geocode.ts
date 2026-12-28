import { Router } from 'express';
import { getCacheDb } from '../db/cache.js';
import { geocodeLocation } from '../services/geocode.js';
import { BAY_AREA_PRESETS } from '../utils/geo.js';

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

  const result = await geocodeLocation(q, getCacheDb());
  if (!result) {
    res.status(404).json({
      error: `Could not locate "${q}". Try a Bay Area city, ZIP code, or street address.`,
    });
    return;
  }

  res.json(result);
});
