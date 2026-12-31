import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { config } from '../config.js';
import { DishCacheDb, type SearchTelemetryRecord } from '../db/cache.js';
import {
  invokeBedrockJsonWithMeta,
  isBedrockConfigured,
  runWithBedrockUsageScope,
} from '../services/bedrock.js';
import { FRONTIER_JUDGE_MODEL_ORDER, type QrelGrade } from './qrelsJudge.js';
import {
  appendGithubStepSummary,
  appendHistoryJsonl,
  resolveGitInfo,
  type EvalCaseRecord,
  type EvalRunRecord,
} from './types.js';

export interface OnlineJudgeSampleResult {
  searchId: string;
  query: string;
  searchSource: string;
  confirmedCount: number;
  widened: boolean;
  isReformulation: boolean;
  clickCount: number;
  grade: QrelGrade | null;
  reason: string;
  judgeModel: string;
  topDishes: SearchTelemetryRecord['topDishes'];
}

export async function loadTelemetryFromS3(params: {
  bucket: string;
  prefix: string;
  days: number;
  region?: string;
  s3Client?: S3Client;
}): Promise<SearchTelemetryRecord[]> {
  const client = params.s3Client ?? new S3Client({ region: params.region ?? config.awsS3Region });
  const prefix = params.prefix.endsWith('/') ? params.prefix : `${params.prefix}/`;
  const cutoffIso = new Date(Date.now() - params.days * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const listRes = await client.send(
      new ListObjectsV2Command({
        Bucket: params.bucket,
        Prefix: prefix,
        StartAfter: `${prefix}${cutoffIso}`,
        ContinuationToken: continuationToken,
      }),
    );
    for (const obj of listRes.Contents ?? []) {
      const k = obj.Key;
      if (!k || !k.endsWith('.jsonl')) continue;
      const base = path.basename(k, '.jsonl');
      if (base >= cutoffIso) keys.push(k);
    }
    continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
  } while (continuationToken);

  keys.sort();

  const byId = new Map<string, SearchTelemetryRecord>();
  for (const key of keys) {
    const obj = await client.send(
      new GetObjectCommand({ Bucket: params.bucket, Key: key }),
    );
    const body = (await obj.Body?.transformToString('utf8')) ?? '';
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as SearchTelemetryRecord;
        if (parsed?.searchId) byId.set(parsed.searchId, parsed);
      } catch {
        // skip malformed line
      }
    }
  }
  return Array.from(byId.values());
}

export function loadTelemetryFromLocalSources(params: {
  cacheDbPath?: string | null;
  jsonlPath?: string | null;
  days: number;
}): SearchTelemetryRecord[] {
  const sinceMs = Date.now() - params.days * 24 * 60 * 60 * 1000;
  if (params.jsonlPath && fs.existsSync(params.jsonlPath)) {
    const out: SearchTelemetryRecord[] = [];
    for (const line of fs.readFileSync(params.jsonlPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as SearchTelemetryRecord;
        if (row?.searchId && row.createdAt >= sinceMs) out.push(row);
      } catch {
        // skip
      }
    }
    return out;
  }

  const dbPath = params.cacheDbPath ?? config.dbPath;
  if (!fs.existsSync(dbPath)) return [];
  const cache = new DishCacheDb(dbPath);
  try {
    return cache.getTelemetryRowsForExport(sinceMs, 10_000);
  } finally {
    cache.close();
  }
}

/**
 * Prioritizes high-signal real searches for weekly online LLM-as-judge auditing:
 * zero-click searches, 15s reformulations, widened radii, Stage B omissions,
 * and unique normalized queries (deduplicated so one repeated query doesn't dominate the 25-sample budget).
 */
export function selectPriorityTelemetrySample(
  rows: SearchTelemetryRecord[],
  sampleSize = 25,
): SearchTelemetryRecord[] {
  const eligible = rows.filter((r) => r.topDishes.length > 0 && r.query.trim().length > 0);
  const scored = eligible.map((r) => {
    let priority = 1;
    if (r.isReformulation) priority += 4;
    if (r.clickCount === 0) priority += 2;
    if (r.widened) priority += 2;
    if (r.stageBOmissions > 0) priority += 3;
    if (r.confirmedCount === 0) priority += 3;
    return { row: r, priority };
  });

  scored.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.row.createdAt - a.row.createdAt;
  });

  const selected: SearchTelemetryRecord[] = [];
  const seenQueries = new Set<string>();
  for (const item of scored) {
    if (selected.length >= sampleSize) break;
    if (seenQueries.has(item.row.normalizedQuery)) continue;
    seenQueries.add(item.row.normalizedQuery);
    selected.push(item.row);
  }
  return selected;
}

export type OnlineSearchJudgeFn = (row: SearchTelemetryRecord) => Promise<{
  grade: QrelGrade | null;
  reason: string;
  modelId: string;
}>;

interface RawOnlineJudgeJson {
  grade?: number;
  reason?: string;
}

export async function defaultOnlineSearchJudge(
  row: SearchTelemetryRecord,
): Promise<{ grade: QrelGrade | null; reason: string; modelId: string }> {
  if (!isBedrockConfigured()) {
    return { grade: null, reason: 'Bedrock unconfigured', modelId: 'unconfigured' };
  }

  const dishesText = row.topDishes
    .map((d, idx) => `${idx + 1}. [${d.tier}] ${d.restaurant} — "${d.dish}"`)
    .join('\n');

  const systemPrompt =
    'You are auditing live Bay Area restaurant dish search quality. Judge how well the top returned restaurant/dish matches satisfy the diner query. Return ONLY valid JSON.';
  const userPrompt = [
    `Diner query: "${row.query}"`,
    `Search source: ${row.searchSource} | Confirmed: ${row.confirmedCount} | Widened: ${row.widened}`,
    '',
    'Top returned matches:',
    dishesText,
    '',
    'Grade overall top-3 relevance on a 0-3 scale:',
    '- 3: Spot-on exact dish or bullseye vibe match',
    '- 2: Mostly good / acceptable close variant',
    '- 1: Weak / tangential cousin only',
    '- 0: Clearly irrelevant, wrong dish, or false positive',
    '',
    'Return ONLY JSON: {"grade": 0|1|2|3, "reason": "<= 16 words"}',
  ].join('\n');

  const res = await invokeBedrockJsonWithMeta<RawOnlineJudgeJson>(
    systemPrompt,
    userPrompt,
    180,
    {
      modelOrder: FRONTIER_JUDGE_MODEL_ORDER,
      temperature: 0.0,
      timeoutMs: 20_000,
    },
  );
  const rawGrade = Number(res?.data?.grade);
  const grade: QrelGrade | null = [0, 1, 2, 3].includes(rawGrade)
    ? (rawGrade as QrelGrade)
    : null;
  return {
    grade,
    reason: String(res?.data?.reason ?? 'Judge unavailable').slice(0, 140),
    modelId: res?.modelId ?? 'failed',
  };
}

export async function runOnlineJudgeAudit(options: {
  rows: SearchTelemetryRecord[];
  sampleSize?: number;
  maxBudgetUsd?: number;
  appendHistoryPath?: string | null;
  stepSummary?: boolean;
  judgeFn?: OnlineSearchJudgeFn;
}): Promise<{
  samples: OnlineJudgeSampleResult[];
  record: EvalRunRecord;
  markdown: string;
}> {
  const sampledRows = selectPriorityTelemetrySample(
    options.rows,
    options.sampleSize ?? 25,
  );
  const judgeFn = options.judgeFn ?? defaultOnlineSearchJudge;

  const { result: samples, usage } = await runWithBedrockUsageScope(
    async () => {
      const out: OnlineJudgeSampleResult[] = [];
      for (const row of sampledRows) {
        const res = await judgeFn(row);
        out.push({
          searchId: row.searchId,
          query: row.query,
          searchSource: row.searchSource,
          confirmedCount: row.confirmedCount,
          widened: row.widened,
          isReformulation: row.isReformulation,
          clickCount: row.clickCount,
          grade: res.grade,
          reason: res.reason,
          judgeModel: res.modelId,
          topDishes: row.topDishes,
        });
      }
      return out;
    },
    { maxBudgetUsd: options.maxBudgetUsd },
  );

  const count = samples.length;
  const judgedSamples = samples.filter(
    (s): s is OnlineJudgeSampleResult & { grade: QrelGrade } => s.grade !== null,
  );
  const judgedCount = judgedSamples.length;
  const unjudgedCount = count - judgedCount;
  const avgRelevanceGrade =
    judgedCount > 0
      ? Math.round(
          (judgedSamples.reduce((s, x) => s + x.grade, 0) / judgedCount) * 100,
        ) / 100
      : 3;
  const irrelevantCount = judgedSamples.filter((s) => s.grade === 0).length;
  const irrelevantRatePct =
    judgedCount > 0 ? Math.round((irrelevantCount / judgedCount) * 1000) / 10 : 0;

  const warnings: string[] = [];
  if (judgedCount > 0 && avgRelevanceGrade < 2.0) {
    warnings.push(`Online judge avg grade ${avgRelevanceGrade}/3 < 2.0`);
  }
  if (judgedCount > 0 && irrelevantRatePct > 15) {
    warnings.push(`Online judge irrelevant rate ${irrelevantRatePct}% > 15%`);
  }
  if (unjudgedCount > 0) {
    warnings.push(`${unjudgedCount}/${count} sampled search(es) could not be graded by judge`);
  }

  const { gitSha, gitBranch } = resolveGitInfo(config.repoRoot);
  const cases: EvalCaseRecord[] = samples.map((s) => ({
    id: `online-${s.searchId.slice(0, 8)}`,
    query: s.query,
    category: s.searchSource,
    passed: s.grade === null ? true : s.grade >= 2,
    metrics: {
      ...(s.grade !== null ? { grade: s.grade } : {}),
      judged: s.grade !== null ? 1 : 0,
      confirmedCount: s.confirmedCount,
      clickCount: s.clickCount,
    },
    failures:
      s.grade !== null && s.grade < 2 ? [`Grade ${s.grade}/3: ${s.reason}`] : undefined,
    warnings: s.grade === null ? [`Unjudged: ${s.reason}`] : undefined,
  }));

  const record: EvalRunRecord = {
    schemaVersion: 1,
    suite: 'online-judge',
    label: `online-sample-${count}`,
    timestamp: new Date().toISOString(),
    gitSha,
    gitBranch,
    mode: 'live',
    metrics: {
      totalTelemetryRows: options.rows.length,
      sampledCount: count,
      judgedCount,
      unjudgedCount,
      avgRelevanceGrade,
      irrelevantCount,
      irrelevantRatePct,
    },
    estimatedCostUsd: usage.estimatedCostUsd,
    passed: true,
    failures: [],
    warnings,
    cases,
  };

  if (options.appendHistoryPath && judgedCount > 0) {
    appendHistoryJsonl(options.appendHistoryPath, record);
  }

  const lowest = [...judgedSamples].sort((a, b) => a.grade - b.grade).slice(0, 10);
  const lines: string[] = [];
  lines.push('### Online LLM-as-Judge Audit (4C)');
  lines.push(
    `- **Telemetry Pool:** ${options.rows.length} rows | **Sampled:** ${count} (${judgedCount} judged${unjudgedCount > 0 ? `, ${unjudgedCount} unjudged` : ''}) | **Avg Grade:** **${judgedCount > 0 ? `${avgRelevanceGrade}/3` : 'n/a'}** | **Irrelevant (0/3):** ${irrelevantCount} (${irrelevantRatePct}%) | **Cost:** \`$${usage.estimatedCostUsd.toFixed(4)}\``,
  );
  lines.push('');

  if (lowest.length > 0) {
    lines.push('#### Lowest-Scoring Real Searches');
    lines.push('| Query | Grade | Confirmed | Clicks | Reform | Top Returned Dish | Judge Reason |');
    lines.push('| :--- | :---: | ---: | ---: | :---: | :--- | :--- |');
    for (const s of lowest) {
      const top = s.topDishes[0] ? `${s.topDishes[0].restaurant}: ${s.topDishes[0].dish}` : '(none)';
      lines.push(
        `| \`${s.query}\` | **${s.grade}/3** | ${s.confirmedCount} | ${s.clickCount} | ${s.isReformulation ? 'yes' : 'no'} | ${top.replace(/\|/g, '/')} | ${s.reason.replace(/\|/g, '/')} |`,
      );
    }
    lines.push('');
  } else {
    lines.push('_No production telemetry rows available in lookback window yet._\n');
  }

  const markdown = lines.join('\n');
  if (options.stepSummary) {
    appendGithubStepSummary(markdown);
  }

  return { samples, record, markdown };
}

function parseArgs(argv: string[]) {
  let s3Bucket: string | null = null;
  let s3Prefix = 'telemetry/';
  let cacheDbPath: string | null = null;
  let inputJsonlPath: string | null = null;
  let days = 7;
  let sampleSize = 25;
  let maxBudgetUsd: number | undefined;
  let appendHistoryPath: string | null = null;
  const stepSummary = argv.includes('--step-summary');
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
    else if (arg === '--days' && argv[i + 1]) days = Number(argv[++i]) || 7;
    else if (arg === '--sample' && argv[i + 1]) sampleSize = Number(argv[++i]) || 25;
    else if (arg === '--max-budget-usd' && argv[i + 1]) maxBudgetUsd = Number(argv[++i]);
    else if (arg.startsWith('--max-budget-usd=')) maxBudgetUsd = Number(arg.slice('--max-budget-usd='.length));
    else if (arg === '--append-history' && argv[i + 1]) appendHistoryPath = argv[++i];
    else if (arg.startsWith('--append-history=')) appendHistoryPath = arg.slice('--append-history='.length);
  }

  return {
    s3Bucket,
    s3Prefix,
    cacheDbPath,
    inputJsonlPath,
    days,
    sampleSize,
    maxBudgetUsd: Number.isFinite(maxBudgetUsd) ? maxBudgetUsd : undefined,
    appendHistoryPath,
    stepSummary,
    jsonOnly,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let rows: SearchTelemetryRecord[] = [];
  if (opts.s3Bucket) {
    try {
      rows = await loadTelemetryFromS3({
        bucket: opts.s3Bucket,
        prefix: opts.s3Prefix,
        days: opts.days,
      });
    } catch (err) {
      console.warn(
        `[eval:online-judge] Unable to read S3 telemetry (s3://${opts.s3Bucket}/${opts.s3Prefix}):`,
        err instanceof Error ? err.message : String(err),
      );
      rows = [];
    }
  } else {
    rows = loadTelemetryFromLocalSources({
      cacheDbPath: opts.cacheDbPath,
      jsonlPath: opts.inputJsonlPath,
      days: opts.days,
    });
  }

  const { record, markdown } = await runOnlineJudgeAudit({
    rows,
    sampleSize: opts.sampleSize,
    maxBudgetUsd: opts.maxBudgetUsd,
    appendHistoryPath: opts.appendHistoryPath,
    stepSummary: opts.stepSummary,
  });

  if (opts.jsonOnly) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    console.log(markdown);
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error('[eval:online-judge] Fatal error:', err);
    process.exit(1);
  });
}
