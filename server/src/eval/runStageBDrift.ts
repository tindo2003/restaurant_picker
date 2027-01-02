import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import type { StageBVerdict } from '../db/cache.js';
import {
  classifyDishCandidatesListwise,
  runWithBedrockUsageScope,
  type StageBCandidateInput,
} from '../services/bedrock.js';
import {
  computeDishSignatureHash,
  type StageBClassifyFn,
} from '../services/localMenuIndex.js';
import {
  compareAgainstBaseline,
  formatComparisonMarkdown,
  resolveBaselineRecord,
  saveBaselineRecord,
} from './compare.js';
import { STAGE_B_DRIFT_PAIRS, type StageBDriftPair } from './stageBDriftDataset.js';
import {
  appendGithubStepSummary,
  appendHistoryJsonl,
  resolveGitInfo,
  type EvalCaseRecord,
  type EvalRunRecord,
} from './types.js';

export interface StageBDriftResultRow {
  pair: StageBDriftPair;
  actualVerdict: StageBVerdict | 'omitted';
  agreed: boolean;
  rejectFlippedToExact: boolean;
  modelId: string;
}

export async function runStageBDriftEval(options: {
  label?: string;
  maxBudgetUsd?: number;
  strict?: boolean;
  mock?: boolean;
  compareBaselinePath?: string | null;
  compareHistoryPath?: string | null;
  updateBaselinePath?: string | null;
  appendHistoryPath?: string | null;
  stepSummary?: boolean;
  classifyFn?: StageBClassifyFn;
} = {}): Promise<{
  record: EvalRunRecord;
  rows: StageBDriftResultRow[];
  markdown: string;
}> {
  const label = options.label ?? (options.mock ? 'stage-b-drift-mock' : 'stage-b-drift');
  const classifyFn: StageBClassifyFn =
    options.classifyFn ??
    (options.mock
      ? async (params) => {
          const verdicts = new Map<string, StageBVerdict>();
          for (const c of params.candidates) {
            const match = STAGE_B_DRIFT_PAIRS.find(
              (p) =>
                p.query === params.rawQuery &&
                p.mode === params.mode &&
                p.rawName === c.rawName &&
                (p.restaurantName ?? null) === (c.restaurantName ?? null),
            );
            verdicts.set(c.signatureHash, match?.expectedVerdict ?? 'reject');
          }
          return { verdicts, modelId: 'stage-b-drift-mock' };
        }
      : classifyDishCandidatesListwise);

  // Group canonical pairs by (query, mode) so each group runs in one realistic listwise call
  const groups = new Map<string, StageBDriftPair[]>();
  for (const pair of STAGE_B_DRIFT_PAIRS) {
    const key = `${pair.mode}::${pair.query}`;
    const list = groups.get(key) ?? [];
    list.push(pair);
    groups.set(key, list);
  }

  const { result: rows, usage } = await runWithBedrockUsageScope(
    async () => {
      const out: StageBDriftResultRow[] = [];
      for (const pairs of groups.values()) {
        const first = pairs[0];
        const candidates: StageBCandidateInput[] = pairs.map((p, idx) => ({
          id: String(idx + 1),
          signatureHash: computeDishSignatureHash({
            rawName: p.rawName,
            canonicalName: p.canonicalName,
            category: p.category,
            description: p.description,
            dietaryTags: p.dietaryTags,
            isVegetarianRestaurant: p.isVegetarianContext,
          }),
          rawName: p.rawName,
          canonicalName: p.canonicalName,
          nativeName: p.nativeName ?? null,
          category: p.category ?? null,
          description: p.description ?? null,
          restaurantName: p.restaurantName ?? null,
          dietaryTags: p.dietaryTags ?? null,
          isVegetarianContext: p.isVegetarianContext,
        }));

        const res = await classifyFn({
          rawQuery: first.query,
          baseQuery: first.baseQuery,
          modifiers: first.modifiers,
          mode: first.mode,
          candidates,
        });

        for (let i = 0; i < pairs.length; i++) {
          const pair = pairs[i];
          const sig = candidates[i].signatureHash;
          const actual = res?.verdicts.get(sig) ?? 'omitted';
          const agreed = actual === pair.expectedVerdict;
          const rejectFlippedToExact =
            pair.expectedVerdict === 'reject' && actual === 'exact';
          out.push({
            pair,
            actualVerdict: actual,
            agreed,
            rejectFlippedToExact,
            modelId: res?.modelId ?? 'failed',
          });
        }
      }
      return out;
    },
    { maxBudgetUsd: options.maxBudgetUsd },
  );

  const total = rows.length || 1;
  const agreedCount = rows.filter((r) => r.agreed).length;
  const agreementPct = Math.round((agreedCount / total) * 1000) / 10;
  const rejectFlippedToExact = rows.filter((r) => r.rejectFlippedToExact).length;
  const omittedCount = rows.filter((r) => r.actualVerdict === 'omitted').length;
  const { gitSha, gitBranch } = resolveGitInfo(config.repoRoot);

  const cases: EvalCaseRecord[] = rows.map((r) => ({
    id: r.pair.id,
    query: `${r.pair.query} -> ${r.pair.rawName}`,
    category: `${r.pair.mode}:${r.pair.expectedVerdict}`,
    passed: r.agreed,
    metrics: {
      agreed: r.agreed ? 1 : 0,
      rejectFlippedToExact: r.rejectFlippedToExact ? 1 : 0,
    },
    failures: r.agreed
      ? undefined
      : [`Expected "${r.pair.expectedVerdict}", got "${r.actualVerdict}" (${r.modelId})`],
  }));

  const record: EvalRunRecord = {
    schemaVersion: 1,
    suite: 'stage-b-drift',
    label,
    timestamp: new Date().toISOString(),
    gitSha,
    gitBranch,
    mode: options.mock ? 'fixture' : 'live',
    metrics: {
      totalPairs: rows.length,
      agreedCount,
      agreementPct,
      rejectFlippedToExact,
      omittedCount,
    },
    estimatedCostUsd: usage.estimatedCostUsd,
    passed: true,
    failures: [],
    warnings: [],
    cases,
  };

  const baseline = resolveBaselineRecord({
    suite: 'stage-b-drift',
    compareBaselinePath: options.compareBaselinePath,
    compareHistoryPath: options.compareHistoryPath,
  });
  const comparison = compareAgainstBaseline(record, baseline);
  record.passed = comparison.passed;
  record.failures = comparison.failures;
  record.warnings = comparison.warnings;

  if (options.updateBaselinePath) {
    saveBaselineRecord(options.updateBaselinePath, record);
  }
  if (options.appendHistoryPath) {
    appendHistoryJsonl(options.appendHistoryPath, record);
  }

  const lines: string[] = [];
  lines.push(`# Stage B Drift Monitor — ${label}`);
  lines.push(
    `- **Agreement:** **${agreementPct}%** (${agreedCount}/${rows.length}) | **Reject→Exact Flips:** **${rejectFlippedToExact}** | **Omitted:** ${omittedCount} | **Cost:** \`$${record.estimatedCostUsd.toFixed(4)}\``,
  );
  lines.push('');
  lines.push(formatComparisonMarkdown(record, comparison));

  const mismatches = rows.filter((r) => !r.agreed);
  if (mismatches.length > 0) {
    lines.push('## Mismatches');
    lines.push('| ID | Mode | Query | Dish | Expected | Actual | Model |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const m of mismatches) {
      lines.push(
        `| ${m.pair.id} | ${m.pair.mode} | \`${m.pair.query}\` | ${m.pair.rawName} | ${m.pair.expectedVerdict} | **${m.actualVerdict}** | \`${m.modelId}\` |`,
      );
    }
    lines.push('');
  }

  const markdown = lines.join('\n');
  if (options.stepSummary) {
    appendGithubStepSummary(markdown);
  }

  return { record, rows, markdown };
}

function parseArgs(argv: string[]) {
  const strict = argv.includes('--strict');
  const mock = argv.includes('--mock');
  const jsonOnly = argv.includes('--json');
  const stepSummary = argv.includes('--step-summary');
  let label: string | undefined;
  let maxBudgetUsd: number | undefined;
  let compareBaselinePath: string | null = null;
  let compareHistoryPath: string | null = null;
  let updateBaselinePath: string | null = null;
  let appendHistoryPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--label' && argv[i + 1]) label = argv[++i];
    else if (arg.startsWith('--label=')) label = arg.slice('--label='.length);
    else if (arg === '--max-budget-usd' && argv[i + 1]) maxBudgetUsd = Number(argv[++i]);
    else if (arg.startsWith('--max-budget-usd=')) maxBudgetUsd = Number(arg.slice('--max-budget-usd='.length));
    else if (arg === '--compare-baseline' && argv[i + 1]) compareBaselinePath = argv[++i];
    else if (arg.startsWith('--compare-baseline=')) compareBaselinePath = arg.slice('--compare-baseline='.length);
    else if (arg === '--compare-history' && argv[i + 1]) compareHistoryPath = argv[++i];
    else if (arg.startsWith('--compare-history=')) compareHistoryPath = arg.slice('--compare-history='.length);
    else if (arg === '--update-baseline' && argv[i + 1]) updateBaselinePath = argv[++i];
    else if (arg.startsWith('--update-baseline=')) updateBaselinePath = arg.slice('--update-baseline='.length);
    else if (arg === '--append-history' && argv[i + 1]) appendHistoryPath = argv[++i];
    else if (arg.startsWith('--append-history=')) appendHistoryPath = arg.slice('--append-history='.length);
  }

  return {
    label,
    strict,
    mock,
    jsonOnly,
    stepSummary,
    maxBudgetUsd: Number.isFinite(maxBudgetUsd) ? maxBudgetUsd : undefined,
    compareBaselinePath,
    compareHistoryPath,
    updateBaselinePath,
    appendHistoryPath,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { record, markdown } = await runStageBDriftEval(opts);

  if (opts.jsonOnly) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    console.log('\n' + '='.repeat(80));
    console.log(markdown);
    console.log('='.repeat(80));
  }

  const outDir = path.join(config.repoRoot, 'eval-results');
  fs.mkdirSync(outDir, { recursive: true });
  const ts = record.timestamp.replace(/[:.]/g, '-');
  fs.writeFileSync(
    path.join(outDir, `stage-b-drift-${ts}.json`),
    JSON.stringify(record, null, 2),
    'utf8',
  );

  if (opts.strict && !record.passed) {
    console.error(
      `[eval:drift] STRICT FAILURE:\n${record.failures.map((f) => `  - ${f}`).join('\n')}`,
    );
    process.exitCode = 1;
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error('[eval:drift] Fatal error:', err);
    process.exit(1);
  });
}
