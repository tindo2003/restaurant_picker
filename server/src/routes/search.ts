import { Router } from 'express';
import type { SearchSSEEvent } from '../../../shared/types.js';
import { getCacheDb } from '../db/cache.js';
import { runDishSearchStream } from '../services/searchEngine.js';

export const searchRouter = Router();

searchRouter.get('/search', async (req, res) => {
  const query = String(req.query.q ?? '').trim();
  const lat = Number.parseFloat(String(req.query.lat ?? ''));
  const lng = Number.parseFloat(String(req.query.lng ?? ''));
  const radiusMiles = Number.parseFloat(String(req.query.radius ?? '5'));
  const refresh = String(req.query.refresh ?? 'false') === 'true';
  const offset = Math.max(0, Number.parseInt(String(req.query.offset ?? '0'), 10) || 0);

  if (!query) {
    res.status(400).json({ error: 'Missing dish or cuisine query (`q`).' });
    return;
  }
  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    res.status(400).json({ error: 'Valid `lat` and `lng` coordinates are required.' });
    return;
  }

  // Configure Server-Sent Events headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let aborted = false;
  req.on('close', () => {
    aborted = true;
  });

  const emit = (event: SearchSSEEvent) => {
    if (aborted) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    await runDishSearchStream(
      {
        query,
        lat,
        lng,
        radiusMiles: Number.isNaN(radiusMiles) ? 5 : radiusMiles,
        refresh,
        offset,
      },
      getCacheDb(),
      emit,
      () => aborted,
    );
  } catch (error) {
    console.error('[search] Stream error:', error);
    emit({
      type: 'error',
      message:
        error instanceof Error
          ? error.message
          : 'Unexpected error while searching restaurants.',
    });
  } finally {
    if (!aborted) {
      res.end();
    }
  }
});
