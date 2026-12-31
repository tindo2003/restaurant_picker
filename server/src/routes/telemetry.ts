import crypto from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import {
  TELEMETRY_CLIENT_EVENT_TYPES,
  type TelemetryClientEventType,
} from '../../../shared/types.js';
import { config } from '../config.js';
import { renderTelemetryAdminHtml } from '../telemetry/adminUi.js';
import { sanitizeId } from '../telemetry/context.js';
import {
  getLastBackupResult,
  getSqliteTelemetrySink,
  getTelemetrySink,
  triggerTelemetryS3Backup,
} from '../telemetry/sink.js';
import type { SearchFilterOptions } from '../telemetry/sqliteSink.js';

const ALLOWLISTED_CLIENT_EVENTS = new Set<string>(TELEMETRY_CLIENT_EVENT_TYPES);
const MAX_BEACON_BYTES = 16 * 1024; // 16 KB
const MAX_EVENTS_PER_BATCH = 25;
const MAX_EVENT_PAYLOAD_BYTES = 1024; // 1 KB

// Ephemeral in-memory rate limiter (never persisted to SQLite or logs)
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQS = 120;
const MAX_BUCKETS = 5_000;

export interface RateLimiter {
  allow(key: string, nowMs?: number): boolean;
  reset(): void;
}

export function createMemoryRateLimiter(
  maxReqs = RATE_LIMIT_MAX_REQS,
  windowMs = RATE_LIMIT_WINDOW_MS,
): RateLimiter {
  const buckets = new Map<string, number[]>();
  let lastSweepMs = -Infinity;

  return {
    allow(key: string, nowMs = Date.now()): boolean {
      const cutoff = nowMs - windowMs;
      const existing = buckets.get(key);
      if (existing) {
        const recent = existing.filter((ts) => ts > cutoff);
        if (recent.length >= maxReqs) {
          buckets.set(key, recent);
          return false;
        }
        recent.push(nowMs);
        buckets.set(key, recent);
        return true;
      }

      if (maxReqs <= 0) {
        return false;
      }

      if (buckets.size >= MAX_BUCKETS) {
        if (nowMs - lastSweepMs >= windowMs) {
          lastSweepMs = nowMs;
          for (const [k, v] of buckets.entries()) {
            if (v.length === 0 || v[v.length - 1] <= cutoff) {
              buckets.delete(k);
            }
          }
        }
        if (buckets.size >= MAX_BUCKETS) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            buckets.delete(oldestKey);
          }
        }
      }

      buckets.set(key, [nowMs]);
      return true;
    },
    reset(): void {
      buckets.clear();
      lastSweepMs = -Infinity;
    },
  };
}

export function timingSafeTokenMatch(expected: string, candidate: string): boolean {
  if (!expected || !candidate) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) {
    // Run dummy compare to keep timing uniform
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export interface CreateTelemetryRouterOptions {
  adminTokenProvider?: () => string;
  rateLimiter?: RateLimiter;
}

export function createTelemetryRouter(
  options: CreateTelemetryRouterOptions = {},
): Router {
  const router = Router();
  const getAdminToken =
    options.adminTokenProvider ?? (() => config.telemetryAdminToken);
  const limiter = options.rateLimiter ?? createMemoryRateLimiter();

  // Accept both application/json and text/plain (navigator.sendBeacon) with a strict 16 KB cap
  const rawBodyParser = express.text({
    type: ['application/json', 'text/plain', 'application/*+json'],
    limit: MAX_BEACON_BYTES,
  });

  // ===========================================================================
  // First-Party Client Event Beacon (`POST /api/telemetry/events`)
  // ===========================================================================
  router.post(
    '/telemetry/events',
    (req: Request, res: Response, next: NextFunction) => {
      // Pre-check Content-Length header when present
      const contentLen = Number.parseInt(
        String(req.headers['content-length'] ?? ''),
        10,
      );
      if (Number.isFinite(contentLen) && contentLen > MAX_BEACON_BYTES) {
        res.status(413).json({ error: 'Telemetry batch exceeds 16 KB limit.' });
        return;
      }

      // If express.json() already parsed req.body into an object, serialize size-check it;
      // otherwise parse raw text (sendBeacon text/plain).
      if (typeof req.body === 'object' && req.body !== null && Object.keys(req.body).length > 0) {
        const approxBytes = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
        if (approxBytes > MAX_BEACON_BYTES) {
          res.status(413).json({ error: 'Telemetry batch exceeds 16 KB limit.' });
          return;
        }
        next();
        return;
      }

      rawBodyParser(req, res, (err) => {
        if (err) {
          const status =
            typeof (err as { status?: number }).status === 'number'
              ? (err as { status: number }).status
              : 400;
          res.status(status === 413 ? 413 : 400).json({
            error:
              status === 413
                ? 'Telemetry batch exceeds 16 KB limit.'
                : 'Invalid telemetry payload.',
          });
          return;
        }
        next();
      });
    },
    (req: Request, res: Response) => {
      const rateKey = req.ip || req.socket?.remoteAddress || 'unknown';
      if (!limiter.allow(rateKey)) {
        res.status(429).json({ error: 'Too many telemetry requests.' });
        return;
      }

      let parsed: unknown = req.body;
      if (typeof parsed === 'string') {
        if (Buffer.byteLength(parsed, 'utf8') > MAX_BEACON_BYTES) {
          res.status(413).json({ error: 'Telemetry batch exceeds 16 KB limit.' });
          return;
        }
        try {
          parsed = JSON.parse(parsed);
        } catch {
          res.status(400).json({ error: 'Malformed JSON body.' });
          return;
        }
      }

      if (!parsed || typeof parsed !== 'object') {
        res.status(400).json({ error: 'Expected JSON object body.' });
        return;
      }

      const body = parsed as { sessionId?: unknown; events?: unknown };
      const sessionId = sanitizeId(body.sessionId, 64);
      if (!sessionId) {
        res.status(400).json({ error: 'Valid `sessionId` is required.' });
        return;
      }

      if (!Array.isArray(body.events) || body.events.length === 0) {
        res.status(400).json({ error: 'Non-empty `events` array is required.' });
        return;
      }

      if (body.events.length > MAX_EVENTS_PER_BATCH) {
        res.status(400).json({
          error: `Batch exceeds maximum of ${MAX_EVENTS_PER_BATCH} events.`,
        });
        return;
      }

      const sink = getTelemetrySink();
      const nowMs = Date.now();
      const validated: Array<{
        createdAt: number;
        sessionId: string;
        searchId: string | null;
        eventType: TelemetryClientEventType;
        payload: Record<string, unknown>;
      }> = [];

      for (const rawEv of body.events) {
        if (!rawEv || typeof rawEv !== 'object') {
          res.status(400).json({ error: 'Invalid event item.' });
          return;
        }
        const ev = rawEv as {
          eventType?: unknown;
          searchId?: unknown;
          payload?: unknown;
          createdAt?: unknown;
        };

        if (
          typeof ev.eventType !== 'string' ||
          !ALLOWLISTED_CLIENT_EVENTS.has(ev.eventType)
        ) {
          res.status(400).json({
            error: `Unsupported eventType "${String(ev.eventType ?? '')}".`,
          });
          return;
        }

        const payload =
          ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
            ? (ev.payload as Record<string, unknown>)
            : {};

        const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
        if (payloadBytes > MAX_EVENT_PAYLOAD_BYTES) {
          res.status(400).json({
            error: `Event payload exceeds ${MAX_EVENT_PAYLOAD_BYTES} byte limit.`,
          });
          return;
        }

        const searchId = sanitizeId(ev.searchId, 64);
        const rawTs =
          typeof ev.createdAt === 'number' && Number.isFinite(ev.createdAt)
            ? ev.createdAt
            : nowMs;
        // Clamp client timestamps within +/- 24h of server clock
        const clampedTs =
          Math.abs(rawTs - nowMs) <= 24 * 60 * 60 * 1000 ? rawTs : nowMs;

        validated.push({
          createdAt: clampedTs,
          sessionId,
          searchId,
          eventType: ev.eventType as TelemetryClientEventType,
          payload,
        });
      }

      // Only enqueue after every event in the batch has passed validation (atomic batch semantics)
      for (const record of validated) {
        sink.recordClientEvent(record);
      }

      res.status(202).json({ ok: true, accepted: validated.length });
    },
  );

  // ===========================================================================
  // Token-Gated Admin Telemetry UI & JSON API (`/api/admin/telemetry/*`)
  // ===========================================================================
  const requireAdminConfigured = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    const token = getAdminToken();
    if (!token) {
      res.status(503).json({
        error:
          'Telemetry admin endpoint is disabled (TELEMETRY_ADMIN_TOKEN is not configured).',
      });
      return;
    }
    next();
  };

  const requireAdminAuth = (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    const token = getAdminToken();
    if (!token) {
      res.status(503).json({
        error:
          'Telemetry admin endpoint is disabled (TELEMETRY_ADMIN_TOKEN is not configured).',
      });
      return;
    }
    const authHeader = String(req.headers.authorization ?? '');
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match || !timingSafeTokenMatch(token, match[1].trim())) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }
    next();
  };

  // Serves the zero-data HTML dashboard shell (fail-closed 503 when token is unset)
  router.get('/admin/telemetry/ui', requireAdminConfigured, (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.send(renderTelemetryAdminHtml());
  });

  const requireSqliteSink = (_req: Request, res: Response, next: NextFunction) => {
    if (!getSqliteTelemetrySink()) {
      res.status(503).json({ error: 'SQLite telemetry store is not active.' });
      return;
    }
    next();
  };

  router.get(
    '/admin/telemetry/overview',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const days = Number.parseInt(String(req.query.days ?? '7'), 10) || 7;
      const includeMock = String(req.query.includeMock ?? 'false') === 'true';
      res.json(getSqliteTelemetrySink()!.getOverview(days, includeMock));
    },
  );

  router.get(
    '/admin/telemetry/costs',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const days = Number.parseInt(String(req.query.days ?? '7'), 10) || 7;
      res.json(getSqliteTelemetrySink()!.getCosts(days));
    },
  );

  router.get(
    '/admin/telemetry/latency',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const days = Number.parseInt(String(req.query.days ?? '7'), 10) || 7;
      res.json(getSqliteTelemetrySink()!.getLatency(days));
    },
  );

  router.get(
    '/admin/telemetry/funnel',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const days = Number.parseInt(String(req.query.days ?? '7'), 10) || 7;
      res.json(getSqliteTelemetrySink()!.getFunnel(days));
    },
  );

  router.get(
    '/admin/telemetry/searches',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const days = Number.parseInt(String(req.query.days ?? '14'), 10) || 14;
      const limit = Number.parseInt(String(req.query.limit ?? '50'), 10) || 50;
      const offset = Number.parseInt(String(req.query.offset ?? '0'), 10) || 0;
      const problem = String(req.query.problem ?? 'all') as SearchFilterOptions['problem'];
      const query = String(req.query.q ?? '');
      const includeMock = String(req.query.includeMock ?? 'true') !== 'false';
      res.json(
        getSqliteTelemetrySink()!.getSearches({
          days,
          limit,
          offset,
          includeMock,
          problem,
          query,
        }),
      );
    },
  );

  router.get(
    '/admin/telemetry/searches/:searchId',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const searchId = sanitizeId(req.params.searchId, 64);
      if (!searchId) {
        res.status(400).json({ error: 'Invalid searchId.' });
        return;
      }
      const detail = getSqliteTelemetrySink()!.getSearchDetail(searchId);
      if (!detail) {
        res.status(404).json({ error: 'Search run not found.' });
        return;
      }
      res.json(detail);
    },
  );

  router.get(
    '/admin/telemetry/health',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const hours = Number.parseInt(String(req.query.hours ?? '24'), 10) || 24;
      const health = getSqliteTelemetrySink()!.getSystemHealth(hours);
      res.json({
        ...health,
        s3BackupUri: config.telemetryS3BackupUri,
        s3BackupIntervalHours: config.telemetryS3BackupIntervalHours,
        backup: getLastBackupResult(),
      });
    },
  );

  router.get(
    '/admin/telemetry/export/evals',
    requireAdminAuth,
    requireSqliteSink,
    (req, res) => {
      const days = Number.parseInt(String(req.query.days ?? '30'), 10) || 30;
      const limit = Number.parseInt(String(req.query.limit ?? '50'), 10) || 50;
      res.json(getSqliteTelemetrySink()!.exportEvalCandidates(days, limit));
    },
  );

  router.post(
    '/admin/telemetry/backup',
    requireAdminAuth,
    requireSqliteSink,
    async (_req, res) => {
      try {
        const result = await triggerTelemetryS3Backup();
        res.status(result.status === 'failed' ? 500 : 200).json(result);
      } catch (err) {
        res.status(500).json({
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  router.post(
    '/admin/telemetry/prune',
    requireAdminAuth,
    requireSqliteSink,
    (_req, res) => {
      getSqliteTelemetrySink()!.pruneAndRollup();
      res.json({ ok: true });
    },
  );

  return router;
}

export const telemetryRouter = createTelemetryRouter();
