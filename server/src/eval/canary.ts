import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SearchSSEEvent } from '../../../shared/types.js';
import { config } from '../config.js';
import {
  appendGithubStepSummary,
  appendHistoryJsonl,
  resolveGitInfo,
  type EvalCaseRecord,
  type EvalRunRecord,
} from './types.js';

export interface CanaryProbeSpec {
  id: string;
  query: string;
  lat: number;
  lng: number;
  radiusMiles: number;
  minConfirmed: number;
}

export const DEFAULT_CANARY_PROBES: CanaryProbeSpec[] = [
  {
    id: 'canary-sup-cua',
    query: 'súp cua',
    lat: 37.3382,
    lng: -121.8863,
    radiusMiles: 10,
    minConfirmed: 1,
  },
  {
    id: 'canary-xlb',
    query: 'xiao long bao',
    lat: 37.323,
    lng: -122.0322,
    radiusMiles: 8,
    minConfirmed: 1,
  },
  {
    id: 'canary-vibe-comfort-broth',
    query: 'warm rainy day comforting broth',
    lat: 37.3382,
    lng: -121.8863,
    radiusMiles: 8,
    minConfirmed: 1,
  },
];

export interface CanaryProbeResult {
  probe: CanaryProbeSpec;
  passed: boolean;
  httpStatus: number;
  latencyMs: number;
  confirmedCount: number;
  similarCount: number;
  searchSource: string | null;
  error?: string;
}

export interface CanaryHealthResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  localIndexEnabled: boolean;
  restaurantCount: number;
  dishCount: number;
  error?: string;
}

async function checkHealth(baseUrl: string, timeoutMs: number): Promise<CanaryHealthResult> {
  const t0 = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/health`, {
      signal: controller.signal,
    });
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
    if (!res.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        latencyMs,
        localIndexEnabled: false,
        restaurantCount: 0,
        dishCount: 0,
        error: `HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as {
      ok?: boolean;
      localIndex?: { enabled?: boolean; restaurantCount?: number; dishCount?: number };
    };
    const localIndexEnabled = Boolean(body.localIndex?.enabled);
    const restaurantCount = Number(body.localIndex?.restaurantCount ?? 0);
    const dishCount = Number(body.localIndex?.dishCount ?? 0);
    const ok = Boolean(body.ok) && localIndexEnabled && restaurantCount > 0;
    return {
      ok,
      httpStatus: res.status,
      latencyMs,
      localIndexEnabled,
      restaurantCount,
      dishCount,
      ...(ok ? {} : { error: 'Health payload ok=false or localIndex disabled/empty' }),
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 0,
      latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      localIndexEnabled: false,
      restaurantCount: 0,
      dishCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runSseProbe(
  baseUrl: string,
  probe: CanaryProbeSpec,
  timeoutMs: number,
): Promise<CanaryProbeResult> {
  const t0 = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = new URL('/api/search', baseUrl);
    url.searchParams.set('q', probe.query);
    url.searchParams.set('lat', String(probe.lat));
    url.searchParams.set('lng', String(probe.lng));
    url.searchParams.set('radius', String(probe.radiusMiles));

    const res = await fetch(url.toString(), {
      headers: {
        Accept: 'text/event-stream',
        'X-DishMap-Canary': '1',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        probe,
        passed: false,
        httpStatus: res.status,
        latencyMs: Math.round((performance.now() - t0) * 100) / 100,
        confirmedCount: 0,
        similarCount: 0,
        searchSource: null,
        error: `HTTP ${res.status}`,
      };
    }

    const text = await res.text();
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;

    let doneEvent: Extract<SearchSSEEvent, { type: 'done' }> | null = null;
    let streamError: string | null = null;
    let streamedConfirmed = 0;
    let streamedSimilar = 0;

    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice('data:'.length).trim();
      if (!payload) continue;
      try {
        const ev = JSON.parse(payload) as SearchSSEEvent;
        if (ev.type === 'done') doneEvent = ev;
        else if (ev.type === 'error') streamError = ev.message;
        else if (ev.type === 'restaurant') {
          if (ev.restaurant.evidence.tier === 'confirmed_menu') streamedConfirmed += 1;
          else if (ev.restaurant.evidence.tier === 'similar_dish') streamedSimilar += 1;
        }
      } catch {
        // ignore non-JSON line
      }
    }

    if (streamError) {
      return {
        probe,
        passed: false,
        httpStatus: res.status,
        latencyMs,
        confirmedCount: streamedConfirmed,
        similarCount: streamedSimilar,
        searchSource: doneEvent?.stats.searchSource ?? null,
        error: `SSE error: ${streamError}`,
      };
    }
    if (!doneEvent) {
      return {
        probe,
        passed: false,
        httpStatus: res.status,
        latencyMs,
        confirmedCount: streamedConfirmed,
        similarCount: streamedSimilar,
        searchSource: null,
        error: 'SSE stream ended without a `done` event',
      };
    }

    const confirmedCount = Math.max(doneEvent.stats.confirmedCount, streamedConfirmed);
    const similarCount = Math.max(doneEvent.stats.similarCount, streamedSimilar);
    const passed = confirmedCount >= probe.minConfirmed;

    return {
      probe,
      passed,
      httpStatus: res.status,
      latencyMs,
      confirmedCount,
      similarCount,
      searchSource: doneEvent.stats.searchSource ?? null,
      ...(passed
        ? {}
        : {
            error: `Expected >= ${probe.minConfirmed} confirmed_menu, got ${confirmedCount}`,
          }),
    };
  } catch (err) {
    return {
      probe,
      passed: false,
      httpStatus: 0,
      latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      confirmedCount: 0,
      similarCount: 0,
      searchSource: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runLiveCanary(options: {
  baseUrl: string;
  timeoutMs?: number;
  probes?: CanaryProbeSpec[];
  appendHistoryPath?: string | null;
  stepSummary?: boolean;
}): Promise<{
  health: CanaryHealthResult;
  probes: CanaryProbeResult[];
  record: EvalRunRecord;
  markdown: string;
}> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const probesToRun = options.probes ?? DEFAULT_CANARY_PROBES;

  const health = await checkHealth(options.baseUrl, timeoutMs);
  const probeResults: CanaryProbeResult[] = [];
  for (const probe of probesToRun) {
    probeResults.push(await runSseProbe(options.baseUrl, probe, timeoutMs));
  }

  const passedProbes = probeResults.filter((p) => p.passed).length;
  const probePassPct =
    probeResults.length > 0
      ? Math.round((passedProbes / probeResults.length) * 1000) / 10
      : 100;

  const failures: string[] = [];
  if (!health.ok) {
    failures.push(`Health check failed: ${health.error ?? `HTTP ${health.httpStatus}`}`);
  }
  for (const pr of probeResults) {
    if (!pr.passed) {
      failures.push(`Probe "${pr.probe.id}" (${pr.probe.query}) failed: ${pr.error}`);
    }
  }

  const { gitSha, gitBranch } = resolveGitInfo(config.repoRoot);
  const cases: EvalCaseRecord[] = probeResults.map((pr) => ({
    id: pr.probe.id,
    query: pr.probe.query,
    category: 'canary_sse',
    passed: pr.passed,
    metrics: {
      httpStatus: pr.httpStatus,
      latencyMs: pr.latencyMs,
      confirmedCount: pr.confirmedCount,
      similarCount: pr.similarCount,
    },
    failures: pr.error ? [pr.error] : undefined,
  }));

  const record: EvalRunRecord = {
    schemaVersion: 1,
    suite: 'canary',
    label: options.baseUrl,
    timestamp: new Date().toISOString(),
    gitSha,
    gitBranch,
    mode: 'live',
    metrics: {
      healthOk: health.ok ? 1 : 0,
      healthLatencyMs: health.latencyMs,
      indexedRestaurants: health.restaurantCount,
      indexedDishes: health.dishCount,
      probePassPct,
      maxProbeLatencyMs: Math.max(0, ...probeResults.map((p) => p.latencyMs)),
    },
    estimatedCostUsd: 0,
    passed: failures.length === 0,
    failures,
    warnings: [],
    cases,
    metadata: { baseUrl: options.baseUrl },
  };

  if (options.appendHistoryPath) {
    appendHistoryJsonl(options.appendHistoryPath, record);
  }

  const lines: string[] = [];
  lines.push(`### DishMap Live Canary — **${record.passed ? 'PASS' : 'FAIL'}**`);
  lines.push(`- **Target:** ${options.baseUrl}`);
  lines.push(
    `- **Health:** ${health.ok ? 'OK' : 'FAIL'} (HTTP ${health.httpStatus}, ${health.latencyMs}ms, ${health.restaurantCount} restaurants, ${health.dishCount} dishes)`,
  );
  lines.push('');
  lines.push('| Probe | Query | Status | Confirmed | Similar | Source | Latency | Notes |');
  lines.push('| :--- | :--- | :---: | ---: | ---: | :--- | ---: | :--- |');
  for (const pr of probeResults) {
    lines.push(
      `| ${pr.probe.id} | \`${pr.probe.query}\` | ${pr.passed ? 'PASS' : 'FAIL'} | ${pr.confirmedCount} | ${pr.similarCount} | ${pr.searchSource ?? '—'} | ${pr.latencyMs}ms | ${pr.error ?? 'OK'} |`,
    );
  }
  lines.push('');

  const markdown = lines.join('\n');
  if (options.stepSummary) {
    appendGithubStepSummary(markdown);
  }

  return { health, probes: probeResults, record, markdown };
}

function parseArgs(argv: string[]) {
  let baseUrl = process.env.DISHMAP_CANARY_URL ?? 'https://dishmap-50-112-93-136.sslip.io';
  let timeoutMs = 20_000;
  let appendHistoryPath: string | null = null;
  const stepSummary = argv.includes('--step-summary');
  const jsonOnly = argv.includes('--json');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base-url' && argv[i + 1]) baseUrl = argv[++i];
    else if (arg.startsWith('--base-url=')) baseUrl = arg.slice('--base-url='.length);
    else if (arg === '--timeout-ms' && argv[i + 1]) timeoutMs = Number(argv[++i]) || 20_000;
    else if (arg.startsWith('--timeout-ms=')) timeoutMs = Number(arg.slice('--timeout-ms='.length)) || 20_000;
    else if (arg === '--append-history' && argv[i + 1]) appendHistoryPath = argv[++i];
    else if (arg.startsWith('--append-history=')) appendHistoryPath = arg.slice('--append-history='.length);
  }

  return { baseUrl, timeoutMs, appendHistoryPath, stepSummary, jsonOnly };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { record, markdown } = await runLiveCanary(opts);

  if (opts.jsonOnly) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    console.log(markdown);
  }

  if (!record.passed) {
    process.exitCode = 1;
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error('[eval:canary] Fatal error:', err);
    process.exit(1);
  });
}
