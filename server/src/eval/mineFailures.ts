import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SearchTelemetryRecord } from '../db/cache.js';
import { loadTelemetryFromLocalSources, loadTelemetryFromS3 } from './onlineJudge.js';

export interface MinedQueryCluster {
  normalizedQuery: string;
  sampleQuery: string;
  count: number;
  zeroConfirmedCount: number;
  widenedCount: number;
  reformulationCount: number;
  zeroClickCount: number;
  stageBOmissionCount: number;
  p95ElapsedMs: number;
  avgLat: number;
  avgLng: number;
  priorityScore: number;
  reasons: string[];
  sampleTopDishes: Array<{ restaurant: string; dish: string; tier: string }>;
}

export interface DraftTier0CaseSuggestion {
  id: string;
  query: string;
  category: 'exact_dish' | 'vibe';
  locationLabel: string;
  lat: number;
  lng: number;
  radiusMiles: number;
  expectedDishSignals: string[];
  falsePositiveTraps: string[];
  notes: string;
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]);
}

export function mineFailureClusters(
  rows: SearchTelemetryRecord[],
  topN = 20,
): {
  totalSearches: number;
  clusters: MinedQueryCluster[];
  draftCases: DraftTier0CaseSuggestion[];
} {
  const byNorm = new Map<string, SearchTelemetryRecord[]>();
  for (const row of rows) {
    const key = row.normalizedQuery || row.query.toLowerCase().trim();
    if (!key) continue;
    const list = byNorm.get(key) ?? [];
    list.push(row);
    byNorm.set(key, list);
  }

  const clusters: MinedQueryCluster[] = [];
  for (const [normalizedQuery, group] of byNorm.entries()) {
    const count = group.length;
    const zeroConfirmedCount = group.filter((r) => r.confirmedCount === 0).length;
    const widenedCount = group.filter((r) => r.widened).length;
    const reformulationCount = group.filter((r) => r.isReformulation).length;
    const zeroClickCount = group.filter((r) => r.clickCount === 0).length;
    const stageBOmissionCount = group.filter((r) => r.stageBOmissions > 0).length;
    const p95ElapsedMs = p95(group.map((r) => r.elapsedMs));

    const avgLat =
      Math.round((group.reduce((s, r) => s + r.latRounded, 0) / count) * 100) / 100;
    const avgLng =
      Math.round((group.reduce((s, r) => s + r.lngRounded, 0) / count) * 100) / 100;

    const reasons: string[] = [];
    if (zeroConfirmedCount > 0) reasons.push(`zero-confirmed (${zeroConfirmedCount}/${count})`);
    if (reformulationCount > 0) reasons.push(`15s-reformulated (${reformulationCount}/${count})`);
    if (stageBOmissionCount > 0) reasons.push(`stage-b-omissions (${stageBOmissionCount}/${count})`);
    if (widenedCount > 0) reasons.push(`widened (${widenedCount}/${count})`);
    if (p95ElapsedMs > 4000) reasons.push(`slow-p95 (${p95ElapsedMs}ms)`);
    if (zeroClickCount === count && count >= 2) reasons.push(`zero-clicks (${zeroClickCount}/${count})`);

    if (reasons.length === 0) continue;

    const priorityScore =
      zeroConfirmedCount * 5 +
      reformulationCount * 4 +
      stageBOmissionCount * 4 +
      widenedCount * 2 +
      zeroClickCount * 1 +
      (p95ElapsedMs > 4000 ? 2 : 0);

    const sampleTopDishes = group.find((r) => r.topDishes.length > 0)?.topDishes ?? [];

    clusters.push({
      normalizedQuery,
      sampleQuery: group[group.length - 1].query,
      count,
      zeroConfirmedCount,
      widenedCount,
      reformulationCount,
      zeroClickCount,
      stageBOmissionCount,
      p95ElapsedMs,
      avgLat,
      avgLng,
      priorityScore,
      reasons,
      sampleTopDishes,
    });
  }

  clusters.sort((a, b) => b.priorityScore - a.priorityScore || b.count - a.count);
  const topClusters = clusters.slice(0, topN);

  const draftCases: DraftTier0CaseSuggestion[] = topClusters.slice(0, 10).map((c) => {
    const slug = c.normalizedQuery.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
    const isVibe = c.normalizedQuery.split(/\s+/).length >= 4;
    return {
      id: `mined-${slug || 'query'}`,
      query: c.sampleQuery,
      category: isVibe ? 'vibe' : 'exact_dish',
      locationLabel: 'South Bay (mined)',
      lat: c.avgLat,
      lng: c.avgLng,
      radiusMiles: 10,
      expectedDishSignals: [c.normalizedQuery],
      falsePositiveTraps: [],
      notes: `Mined from prod telemetry (${c.reasons.join(', ')}); review signals & traps before committing.`,
    };
  });

  return { totalSearches: rows.length, clusters: topClusters, draftCases };
}

export function formatMinedFailuresMarkdown(result: {
  totalSearches: number;
  clusters: MinedQueryCluster[];
}): string {
  const lines: string[] = [];
  lines.push('# DishMap Production Failure Mining Report');
  lines.push(
    `- **Total Telemetry Rows Analyzed:** ${result.totalSearches} | **Flagged Query Clusters:** ${result.clusters.length}`,
  );
  lines.push('');

  if (result.clusters.length === 0) {
    lines.push('_No failure clusters detected in the analyzed window._');
    return lines.join('\n');
  }

  lines.push('| Priority | Query | Count | 0-Conf | Reform | Widened | Omissions | p95 ms | Signals |');
  lines.push('| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
  for (const c of result.clusters) {
    lines.push(
      `| ${c.priorityScore} | \`${c.sampleQuery}\` | ${c.count} | ${c.zeroConfirmedCount} | ${c.reformulationCount} | ${c.widenedCount} | ${c.stageBOmissionCount} | ${c.p95ElapsedMs} | ${c.reasons.join(', ')} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function parseArgs(argv: string[]) {
  let s3Bucket: string | null = null;
  let s3Prefix = 'telemetry/';
  let cacheDbPath: string | null = null;
  let inputJsonlPath: string | null = null;
  let outDraftPath: string | null = null;
  let days = 14;
  let topN = 20;
  const jsonOnly = argv.includes('--json');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--s3-bucket' && argv[i + 1]) s3Bucket = argv[++i];
    else if (arg.startsWith('--s3-bucket=')) s3Bucket = arg.slice('--s3-bucket='.length);
    else if (arg === '--s3-prefix' && argv[i + 1]) s3Prefix = argv[++i];
    else if (arg.startsWith('--s3-prefix=')) s3Prefix = arg.slice('--s3-prefix='.length);
    else if (arg === '--cache-db' && argv[i + 1]) cacheDbPath = argv[++i];
    else if (arg.startsWith('--cache-db=')) cacheDbPath = arg.slice('--cache-db='.length);
    else if (arg === '--input' && argv[i + 1]) inputJsonlPath = argv[++i];
    else if (arg.startsWith('--input=')) inputJsonlPath = arg.slice('--input='.length);
    else if (arg === '--out' && argv[i + 1]) outDraftPath = argv[++i];
    else if (arg.startsWith('--out=')) outDraftPath = arg.slice('--out='.length);
    else if (arg === '--days' && argv[i + 1]) days = Number(argv[++i]) || 14;
    else if (arg === '--top' && argv[i + 1]) topN = Number(argv[++i]) || 20;
  }

  return {
    s3Bucket,
    s3Prefix,
    cacheDbPath,
    inputJsonlPath,
    outDraftPath,
    days,
    topN,
    jsonOnly,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rows = opts.s3Bucket
    ? await loadTelemetryFromS3({
        bucket: opts.s3Bucket,
        prefix: opts.s3Prefix,
        days: opts.days,
      })
    : loadTelemetryFromLocalSources({
        cacheDbPath: opts.cacheDbPath,
        jsonlPath: opts.inputJsonlPath,
        days: opts.days,
      });

  const mined = mineFailureClusters(rows, opts.topN);
  if (opts.outDraftPath) {
    fs.mkdirSync(path.dirname(opts.outDraftPath), { recursive: true });
    fs.writeFileSync(
      opts.outDraftPath,
      JSON.stringify(mined.draftCases, null, 2) + '\n',
      'utf8',
    );
    console.log(
      `[eval:mine] Wrote ${mined.draftCases.length} draft eval case(s) to ${opts.outDraftPath}`,
    );
  }

  if (opts.jsonOnly) {
    console.log(JSON.stringify(mined, null, 2));
  } else {
    console.log(formatMinedFailuresMarkdown(mined));
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error('[eval:mine] Fatal error:', err);
    process.exit(1);
  });
}
