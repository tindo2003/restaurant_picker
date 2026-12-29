import { Router } from 'express';
import type { ExpandResponse, SearchSSEEvent } from '../../../shared/types.js';
import { config } from '../config.js';
import { getCacheDb } from '../db/cache.js';
import { expandDishQuery } from '../services/dishExpander.js';
import { getLocalMenuIndex } from '../services/localMenuIndex.js';
import { runDishSearchStream } from '../services/searchEngine.js';

export const searchRouter = Router();

function parseDishesParam(raw: unknown): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return Array.from(
    new Set(
      list
        .flatMap((item) => String(item).split('|'))
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ).slice(0, 3);
}

/**
 * Fast Stage 1 query expansion endpoint for the two-step vibe picker.
 * Client calls this first (~1-2s): if `dish`, `cuisine`, or inside local indexed coverage,
 * it proceeds straight to `/api/search`; if `vibe` outside indexed coverage, it pauses on
 * the 4-6 suggested dishes until the user confirms 1-3 dishes.
 */
searchRouter.get('/expand', async (req, res) => {
  const query = String(req.query.q ?? '').trim().slice(0, 200);
  const refresh = String(req.query.refresh ?? 'false') === 'true';
  const literal = String(req.query.literal ?? 'false') === 'true';
  const lat = Number.parseFloat(String(req.query.lat ?? ''));
  const lng = Number.parseFloat(String(req.query.lng ?? ''));
  const radius = Number.parseFloat(String(req.query.radius ?? '5'));

  if (!query) {
    res.status(400).json({ error: 'Missing dish or craving query (`q`).' });
    return;
  }

  const abortController = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  try {
    const { expansion, fromCache } = await expandDishQuery(query, getCacheDb(), {
      skipLlm: config.useMockData,
      skipCache: refresh,
      forceLiteral: literal,
      signal: abortController.signal,
    });

    if (abortController.signal.aborted) return;

    const inIndexedCoverage =
      !config.useMockData &&
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      getLocalMenuIndex().isInIndexedCoverage(
        lat,
        lng,
        Number.isFinite(radius) ? radius : 5,
      );

    const payload: ExpandResponse = {
      expansion,
      mockMode: config.useMockData,
      fromCache,
      inIndexedCoverage,
    };
    res.json(payload);
  } catch (error) {
    if (abortController.signal.aborted) return;
    console.error('[expand] Error:', error);
    res.status(500).json({
      error:
        error instanceof Error
          ? error.message
          : 'Unexpected error while analyzing your dish query.',
    });
  }
});

searchRouter.get('/search', async (req, res) => {
  const query = String(req.query.q ?? '').trim().slice(0, 200);
  const dishes = parseDishesParam(req.query.dishes);
  const literal = String(req.query.literal ?? 'false') === 'true';
  const lat = Number.parseFloat(String(req.query.lat ?? ''));
  const lng = Number.parseFloat(String(req.query.lng ?? ''));
  const radiusMiles = Number.parseFloat(String(req.query.radius ?? '5'));
  const refresh = String(req.query.refresh ?? 'false') === 'true';
  const offset = Math.max(
    0,
    Number.parseInt(String(req.query.offset ?? '0'), 10) || 0,
  );

  if (!query && dishes.length === 0) {
    res.status(400).json({ error: 'Missing dish or cuisine query (`q`).' });
    return;
  }
  if (
    Number.isNaN(lat) ||
    Number.isNaN(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    res
      .status(400)
      .json({ error: 'Valid `lat` and `lng` coordinates are required.' });
    return;
  }

  // Configure Server-Sent Events headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const abortController = new AbortController();
  let aborted = false;
  req.on('close', () => {
    aborted = true;
    abortController.abort();
  });

  const emit = (event: SearchSSEEvent) => {
    if (aborted) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    await runDishSearchStream(
      {
        query: query || dishes.join(', '),
        dishes: dishes.length > 0 ? dishes : undefined,
        literal,
        lat,
        lng,
        radiusMiles: Number.isNaN(radiusMiles) ? 5 : radiusMiles,
        refresh,
        offset,
      },
      getCacheDb(),
      emit,
      () => aborted,
      abortController.signal,
    );
  } catch (error) {
    if (!aborted) {
      console.error('[search] Stream error:', error);
      emit({
        type: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Unexpected error while searching restaurants.',
      });
    }
  } finally {
    if (!aborted) {
      res.end();
    }
  }
});
