import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { vi } from 'vitest';
import type { DishCacheStore } from '../../server/src/db/cache.js';
import type { LocalMenuIndex } from '../../server/src/services/localMenuIndex.js';
import type { SqliteTelemetrySink } from '../../server/src/telemetry/sqliteSink.js';
import {
  cleanupTempDir,
  createTempDir,
  type ContractPlacesHydrateResponse,
} from './contracts.js';
import {
  createFixtureShardDb,
  type CreateFixtureShardOptions,
  type FixtureRestaurantInput,
} from './fixtureDb.js';
import {
  createMockPlacesController,
  type MockPlacesController,
  type MockPlacesControllerOptions,
} from './mockPlacesFetch.js';
import {
  consumeSseSearch,
  type ConsumeSseOptions,
  type ConsumedSseResult,
} from './sseClient.js';

export interface TestShardSpec {
  id: string;
  label?: string;
  restaurants: FixtureRestaurantInput[];
  options?: CreateFixtureShardOptions;
}

export interface MockBedrockOverrides {
  isBedrockConfigured?: () => boolean;
  generateHydeQueryExpansion?: (...args: unknown[]) => Promise<unknown>;
  embedQueryCohereInt8?: (...args: unknown[]) => Promise<unknown>;
  classifyDishCandidatesListwise?: (...args: unknown[]) => Promise<unknown>;
  verifyBatchWithBedrockGrounding?: (...args: unknown[]) => Promise<unknown>;
  invokeBedrockJson?: (...args: unknown[]) => Promise<unknown>;
}

export interface StartE2EServerOptions {
  shards?: TestShardSpec[];
  placesApiKey?: string;
  useMockData?: boolean;
  configOverrides?: Record<string, unknown>;
  mockPlaces?: MockPlacesControllerOptions;
  mockBedrock?: MockBedrockOverrides;
  telemetryNow?: () => number;
  adminToken?: string;
  telemetryRateLimitMax?: number;
}

export interface E2ETestServer {
  baseUrl: string;
  tmpDir: string;
  adminToken: string;
  config: Record<string, unknown>;
  cache: DishCacheStore;
  localIndex: LocalMenuIndex;
  telemetrySink: SqliteTelemetrySink;
  mockPlaces: MockPlacesController;
  getSearchSse: (
    params: Record<string, string | number | boolean | undefined>,
    options?: ConsumeSseOptions,
  ) => Promise<ConsumedSseResult>;
  postHydrate: (
    body: unknown,
    headers?: Record<string, string>,
    query?: string,
  ) => Promise<{
    status: number;
    body: ContractPlacesHydrateResponse | { error: string };
  }>;
  getAdminSearchTrace: (searchId: string) => Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
  getAdminOverview: () => Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
  flushTelemetry: () => void;
  close: () => Promise<void>;
}

/**
 * Boots an isolated real Express server on `127.0.0.1:0` mounting `searchRouter`
 * and `createTelemetryRouter` over fresh temp SQLite DBs via `vi.resetModules()`.
 * Zero production files are modified.
 */
export async function startE2ETestServer(
  options: StartE2EServerOptions = {},
): Promise<E2ETestServer> {
  const tmpDir = createTempDir('dishmap-e2e-srv-');
  const adminToken = options.adminToken ?? 'e2e-admin-secret-token';

  const builtShards: Array<{
    id: string;
    label: string;
    dbPath: string;
    enabled: boolean;
    s3Bucket: string;
    s3Key: string;
    s3Region: string;
    s3SyncEnabled: boolean;
    s3SyncTimeoutMs: number;
  }> = [];

  for (const shard of options.shards ?? []) {
    const dbPath = path.join(tmpDir, `shard-${shard.id}.db`);
    createFixtureShardDb(dbPath, shard.restaurants, shard.options);
    builtShards.push({
      id: shard.id,
      label: shard.label ?? shard.id,
      dbPath,
      enabled: true,
      s3Bucket: '',
      s3Key: '',
      s3Region: 'us-west-2',
      s3SyncEnabled: false,
      s3SyncTimeoutMs: 5000,
    });
  }

  vi.resetModules();

  if (options.mockBedrock) {
    const overrides = options.mockBedrock;
    vi.doMock('../../server/src/services/bedrock.js', async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        ...overrides,
      };
    });
  }

  const configMod = (await import('../../server/src/config.js')) as {
    config: Record<string, unknown>;
  };
  const { config } = configMod;

  config.dbPath = path.join(tmpDir, 'cache.db');
  config.localMenuShards = builtShards;
  config.localMenuDbPath = builtShards[0]?.dbPath ?? '';
  config.localMenuEnabled = builtShards.length > 0;
  config.useMockData = options.useMockData ?? false;
  config.googlePlacesApiKey =
    options.placesApiKey === undefined ? 'e2e-test-places-key' : options.placesApiKey;
  config.hasAwsCredentials = Boolean(options.mockBedrock);
  config.telemetryEnabled = true;

  if (options.configOverrides) {
    for (const [k, v] of Object.entries(options.configOverrides)) {
      config[k] = v;
    }
  }

  const cacheMod = (await import('../../server/src/db/cache.js')) as {
    getCacheDb: () => DishCacheStore;
  };
  const localIndexMod = (await import(
    '../../server/src/services/localMenuIndex.js'
  )) as {
    getLocalMenuIndex: () => LocalMenuIndex;
  };
  const sinkMod = (await import('../../server/src/telemetry/sink.js')) as {
    setTelemetrySink: (sink: SqliteTelemetrySink | null) => void;
  };
  const sqliteSinkMod = (await import(
    '../../server/src/telemetry/sqliteSink.js'
  )) as {
    SqliteTelemetrySink: new (opts: {
      dbPath: string;
      enableTimers: boolean;
      now?: () => number;
    }) => SqliteTelemetrySink;
  };
  const searchRouteMod = (await import(
    '../../server/src/routes/search.js'
  )) as {
    searchRouter: express.Router;
  };
  const telemetryRouteMod = (await import(
    '../../server/src/routes/telemetry.js'
  )) as {
    createTelemetryRouter: (opts?: {
      adminTokenProvider?: () => string;
      rateLimiter?: unknown;
    }) => express.Router;
    createMemoryRateLimiter: (maxReqs?: number, windowMs?: number) => unknown;
  };

  const cache = cacheMod.getCacheDb();
  const localIndex = localIndexMod.getLocalMenuIndex();
  const telemetrySink = new sqliteSinkMod.SqliteTelemetrySink({
    dbPath: path.join(tmpDir, 'telemetry.db'),
    enableTimers: false,
    ...(options.telemetryNow ? { now: options.telemetryNow } : {}),
  });
  sinkMod.setTelemetrySink(telemetrySink);

  const mockPlaces = createMockPlacesController(options.mockPlaces);
  mockPlaces.install();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));
  app.use('/api', searchRouteMod.searchRouter);
  app.use(
    '/api',
    telemetryRouteMod.createTelemetryRouter({
      adminTokenProvider: () => adminToken,
      rateLimiter: telemetryRouteMod.createMemoryRateLimiter(
        options.telemetryRateLimitMax ?? 1000,
        60_000,
      ),
    }),
  );

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    mockPlaces.restore();
    if (options.mockBedrock) {
      vi.doUnmock('../../server/src/services/bedrock.js');
    }
    try {
      server.closeAllConnections?.();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      localIndex.close();
    } catch {
      // ignore
    }
    try {
      cache.close();
    } catch {
      // ignore
    }
    try {
      sinkMod.setTelemetrySink(null);
      telemetrySink.close();
    } catch {
      // ignore
    }
    cleanupTempDir(tmpDir);
  };

  return {
    baseUrl,
    tmpDir,
    adminToken,
    config,
    cache,
    localIndex,
    telemetrySink,
    mockPlaces,
    getSearchSse: (params, sseOpts) => consumeSseSearch(baseUrl, params, sseOpts),
    postHydrate: async (body, headers = {}, query = '') => {
      const qs = query ? (query.startsWith('?') ? query : `?${query}`) : '';
      const res = await fetch(`${baseUrl}/api/places/hydrate${qs}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      let parsed: ContractPlacesHydrateResponse | { error: string };
      try {
        parsed = (await res.json()) as
          | ContractPlacesHydrateResponse
          | { error: string };
      } catch {
        parsed = { error: `Non-JSON response (HTTP ${res.status})` };
      }
      return { status: res.status, body: parsed };
    },
    getAdminSearchTrace: async (searchId: string) => {
      const res = await fetch(
        `${baseUrl}/api/admin/telemetry/searches/${encodeURIComponent(searchId)}`,
        {
          headers: { Authorization: `Bearer ${adminToken}` },
        },
      );
      const body = (await res.json()) as Record<string, unknown>;
      return { status: res.status, body };
    },
    getAdminOverview: async () => {
      const res = await fetch(`${baseUrl}/api/admin/telemetry/overview`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const body = (await res.json()) as Record<string, unknown>;
      return { status: res.status, body };
    },
    flushTelemetry: () => {
      telemetrySink.flush();
    },
    close,
  };
}
