import fs from 'node:fs';
import path from 'node:path';
import type { EvalRunRecord, EvalSuiteName } from './types.js';

export type MetricDirection = 'higher_better' | 'lower_better';

export interface MetricGateRule {
  metric: string;
  label: string;
  direction: MetricDirection;
  unit?: string;
  /** Absolute hard limit independent of baseline (e.g. max 0 for FP traps, min 100 for JSON %) */
  hardMin?: number;
  hardMax?: number;
  /** Soft warning absolute limit */
  warnMin?: number;
  warnMax?: number;
  /** Max allowed drop below baseline (for higher_better) or rise above baseline (for lower_better) */
  maxDropFromBaseline?: number;
  warnDropFromBaseline?: number;
  /** Max allowed ratio vs baseline (for latency, e.g. 2.0x hard, 1.35x warn) */
  maxRatioToBaseline?: number;
  warnRatioToBaseline?: number;
}

export interface MetricComparisonRow {
  metric: string;
  label: string;
  unit: string;
  current: number;
  baseline: number | null;
  delta: number | null;
  status: 'pass' | 'warn' | 'fail';
  note: string;
}

export interface CaseRegression {
  caseId: string;
  query: string;
  reason: string;
}

export interface BaselineComparisonResult {
  suite: EvalSuiteName;
  passed: boolean;
  failures: string[];
  warnings: string[];
  rows: MetricComparisonRow[];
  caseRegressions: CaseRegression[];
  baselineTimestamp?: string;
  baselineGitSha?: string;
}

export const SUITE_GATE_RULES: Record<EvalSuiteName, MetricGateRule[]> = {
  'tier0-fixture': [
    {
      metric: 'confirmedFalsePositiveRatePct',
      label: 'Confirmed FP Trap Rate',
      direction: 'lower_better',
      unit: '%',
      hardMax: 0,
    },
    {
      metric: 'expectedSignalRecallPct',
      label: 'Expected-Signal Recall',
      direction: 'higher_better',
      unit: '%',
      maxDropFromBaseline: 0,
    },
    {
      metric: 'mrrAt5',
      label: 'MRR@5',
      direction: 'higher_better',
      maxDropFromBaseline: 0.05,
      warnDropFromBaseline: 0.02,
    },
    {
      metric: 'ndcgAt5',
      label: 'NDCG@5',
      direction: 'higher_better',
      maxDropFromBaseline: 0.05,
      warnDropFromBaseline: 0.02,
    },
    {
      metric: 'tierOrderViolations',
      label: 'Tier Ordering Violations',
      direction: 'lower_better',
      hardMax: 0,
    },
    {
      metric: 'abstentionViolations',
      label: 'Abstention Violations',
      direction: 'lower_better',
      hardMax: 0,
    },
    {
      metric: 'warmStageBCacheHitRatePct',
      label: 'Warm Stage B Cache Hit Rate',
      direction: 'higher_better',
      unit: '%',
      hardMin: 100,
    },
    {
      metric: 'stageBOmissionRatePct',
      label: 'Stage B Omission Rate',
      direction: 'lower_better',
      unit: '%',
      hardMax: 0,
    },
  ],
  'tier0-real-db': [
    {
      metric: 'confirmedFalsePositiveRatePct',
      label: 'Confirmed FP Trap Rate',
      direction: 'lower_better',
      unit: '%',
      hardMax: 0,
    },
    {
      metric: 'expectedSignalRecallPct',
      label: 'Expected-Signal Recall',
      direction: 'higher_better',
      unit: '%',
      maxDropFromBaseline: 3,
      warnDropFromBaseline: 1,
    },
    {
      metric: 'mrrAt5',
      label: 'MRR@5',
      direction: 'higher_better',
      maxDropFromBaseline: 0.05,
      warnDropFromBaseline: 0.02,
    },
    {
      metric: 'ndcgAt5',
      label: 'NDCG@5',
      direction: 'higher_better',
      maxDropFromBaseline: 0.05,
      warnDropFromBaseline: 0.02,
    },
    {
      metric: 'qrelsNdcgAt10',
      label: 'Pooled qrels NDCG@10',
      direction: 'higher_better',
      maxDropFromBaseline: 0.05,
      warnDropFromBaseline: 0.02,
    },
    {
      metric: 'qrelsPrecisionAt5',
      label: 'Pooled qrels Precision@5',
      direction: 'higher_better',
      maxDropFromBaseline: 0.05,
      warnDropFromBaseline: 0.02,
    },
    {
      metric: 'tierOrderViolations',
      label: 'Tier Ordering Violations',
      direction: 'lower_better',
      hardMax: 0,
    },
    {
      metric: 'abstentionViolations',
      label: 'Abstention Violations',
      direction: 'lower_better',
      hardMax: 0,
    },
    {
      metric: 'warmStageBCacheHitRatePct',
      label: 'Warm Stage B Cache Hit Rate',
      direction: 'higher_better',
      unit: '%',
      hardMin: 100,
    },
    {
      metric: 'stageBOmissionRatePct',
      label: 'Stage B Omission Rate',
      direction: 'lower_better',
      unit: '%',
      hardMax: 5,
      warnMax: 0,
    },
    {
      metric: 'warmLatencyP95Ms',
      label: 'Warm p95 Latency',
      direction: 'lower_better',
      unit: 'ms',
      maxRatioToBaseline: 2.0,
      warnRatioToBaseline: 1.35,
    },
  ],
  'layer1-expander': [
    {
      metric: 'validJsonPct',
      label: 'Valid JSON %',
      direction: 'higher_better',
      unit: '%',
      hardMin: 100,
    },
    {
      metric: 'queryTypeAccPct',
      label: 'QueryType Accuracy',
      direction: 'higher_better',
      unit: '%',
      maxDropFromBaseline: 5,
      warnDropFromBaseline: 0.1,
    },
    {
      metric: 'vibePromptLeaks',
      label: 'Vibe Prompt Leaks',
      direction: 'lower_better',
      hardMax: 0,
    },
    {
      metric: 'judgeAvg',
      label: 'Avg LLM Judge Score',
      direction: 'higher_better',
      hardMin: 4.0,
      maxDropFromBaseline: 0.3,
      warnDropFromBaseline: 0.15,
    },
  ],
  'layer2-live': [
    {
      metric: 'totalFalsePositiveTraps',
      label: 'Live FP Trap Hits',
      direction: 'lower_better',
      hardMax: 0,
    },
    {
      metric: 'timeouts',
      label: 'Search Timeouts',
      direction: 'lower_better',
      hardMax: 0,
    },
  ],
  'stage-b-drift': [
    {
      metric: 'agreementPct',
      label: 'Stage B Canonical Agreement',
      direction: 'higher_better',
      unit: '%',
      hardMin: 90,
      warnMin: 96,
    },
    {
      metric: 'rejectFlippedToExact',
      label: 'Reject -> Exact Flips',
      direction: 'lower_better',
      hardMax: 0,
    },
  ],
  'index-gate': [
    {
      metric: 'unquarantinedWrongCity',
      label: 'Unquarantined Wrong-City Rows',
      direction: 'lower_better',
      hardMax: 0,
    },
    {
      metric: 'duplicateDishRatePct',
      label: 'Duplicate Dish Rate',
      direction: 'lower_better',
      unit: '%',
      hardMax: 0.5,
      warnMax: 0.1,
    },
    {
      metric: 'vibeCueCoveragePct',
      label: 'vibe_cues Coverage',
      direction: 'higher_better',
      unit: '%',
      hardMin: 98,
    },
    {
      metric: 'embeddingCoveragePct',
      label: 'Embedding Coverage',
      direction: 'higher_better',
      unit: '%',
      hardMin: 99,
    },
  ],
  'online-judge': [
    {
      metric: 'avgRelevanceGrade',
      label: 'Online Sample Avg Grade (0-3)',
      direction: 'higher_better',
      warnMin: 2.0,
    },
    {
      metric: 'irrelevantRatePct',
      label: 'Irrelevant Result Rate',
      direction: 'lower_better',
      unit: '%',
      warnMax: 15,
    },
  ],
  canary: [
    {
      metric: 'healthOk',
      label: 'Health Endpoint OK',
      direction: 'higher_better',
      hardMin: 1,
    },
    {
      metric: 'probePassPct',
      label: 'SSE Probe Pass %',
      direction: 'higher_better',
      unit: '%',
      hardMin: 100,
    },
  ],
};

function roundNum(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function loadBaselineRecord(baselinePath: string): EvalRunRecord | null {
  if (!fs.existsSync(baselinePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as EvalRunRecord;
  return parsed && parsed.metrics ? parsed : null;
}

export function saveBaselineRecord(baselinePath: string, record: EvalRunRecord): void {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, JSON.stringify(record, null, 2) + '\n', 'utf8');
}

/**
 * Compares a current EvalRunRecord against its suite rules and optional committed baseline.
 * Checks both aggregate metric ratchets and per-case pass -> fail regressions.
 */
export function compareAgainstBaseline(
  current: EvalRunRecord,
  baseline: EvalRunRecord | null,
  customRules?: MetricGateRule[],
): BaselineComparisonResult {
  const rules = customRules ?? SUITE_GATE_RULES[current.suite] ?? [];
  const failures: string[] = [];
  const warnings: string[] = [];
  const rows: MetricComparisonRow[] = [];

  for (const rule of rules) {
    const curVal = current.metrics[rule.metric];
    if (typeof curVal !== 'number' || Number.isNaN(curVal)) {
      continue;
    }
    const baseVal =
      baseline && typeof baseline.metrics[rule.metric] === 'number'
        ? baseline.metrics[rule.metric]
        : null;
    const delta = baseVal !== null ? roundNum(curVal - baseVal) : null;
    const unit = rule.unit ?? '';

    let status: 'pass' | 'warn' | 'fail' = 'pass';
    const notes: string[] = [];

    if (rule.hardMin !== undefined && curVal < rule.hardMin) {
      status = 'fail';
      const msg = `${rule.label} (${curVal}${unit}) < hard min ${rule.hardMin}${unit}`;
      notes.push(msg);
      failures.push(msg);
    }
    if (rule.hardMax !== undefined && curVal > rule.hardMax) {
      status = 'fail';
      const msg = `${rule.label} (${curVal}${unit}) > hard max ${rule.hardMax}${unit}`;
      notes.push(msg);
      failures.push(msg);
    }

    if (status === 'pass') {
      if (rule.warnMin !== undefined && curVal < rule.warnMin) {
        status = 'warn';
        const msg = `${rule.label} (${curVal}${unit}) < warn min ${rule.warnMin}${unit}`;
        notes.push(msg);
        warnings.push(msg);
      }
      if (rule.warnMax !== undefined && curVal > rule.warnMax) {
        status = 'warn';
        const msg = `${rule.label} (${curVal}${unit}) > warn max ${rule.warnMax}${unit}`;
        notes.push(msg);
        warnings.push(msg);
      }
    }

    if (baseVal !== null) {
      if (rule.direction === 'higher_better') {
        const drop = roundNum(baseVal - curVal);
        if (rule.maxDropFromBaseline !== undefined && drop > rule.maxDropFromBaseline + 1e-9) {
          status = 'fail';
          const msg = `${rule.label} dropped by ${drop}${unit} (${baseVal}${unit} -> ${curVal}${unit}, max allowed drop ${rule.maxDropFromBaseline}${unit})`;
          notes.push(msg);
          failures.push(msg);
        } else if (
          status === 'pass' &&
          rule.warnDropFromBaseline !== undefined &&
          drop > rule.warnDropFromBaseline + 1e-9
        ) {
          status = 'warn';
          const msg = `${rule.label} dropped by ${drop}${unit} (${baseVal}${unit} -> ${curVal}${unit})`;
          notes.push(msg);
          warnings.push(msg);
        }
      } else {
        const rise = roundNum(curVal - baseVal);
        if (rule.maxDropFromBaseline !== undefined && rise > rule.maxDropFromBaseline + 1e-9) {
          status = 'fail';
          const msg = `${rule.label} regressed by +${rise}${unit} (${baseVal}${unit} -> ${curVal}${unit}, max allowed +${rule.maxDropFromBaseline}${unit})`;
          notes.push(msg);
          failures.push(msg);
        } else if (
          status === 'pass' &&
          rule.warnDropFromBaseline !== undefined &&
          rise > rule.warnDropFromBaseline + 1e-9
        ) {
          status = 'warn';
          const msg = `${rule.label} increased by +${rise}${unit} (${baseVal}${unit} -> ${curVal}${unit})`;
          notes.push(msg);
          warnings.push(msg);
        }

        if (baseVal > 0 && rule.maxRatioToBaseline !== undefined) {
          const ratio = curVal / baseVal;
          if (ratio > rule.maxRatioToBaseline) {
            status = 'fail';
            const msg = `${rule.label} is ${ratio.toFixed(2)}x baseline (${baseVal}${unit} -> ${curVal}${unit}, max ${rule.maxRatioToBaseline}x)`;
            notes.push(msg);
            failures.push(msg);
          } else if (
            status === 'pass' &&
            rule.warnRatioToBaseline !== undefined &&
            ratio > rule.warnRatioToBaseline
          ) {
            status = 'warn';
            const msg = `${rule.label} is ${ratio.toFixed(2)}x baseline (${baseVal}${unit} -> ${curVal}${unit})`;
            notes.push(msg);
            warnings.push(msg);
          }
        }
      }
    }

    rows.push({
      metric: rule.metric,
      label: rule.label,
      unit,
      current: curVal,
      baseline: baseVal,
      delta,
      status,
      note: notes.join('; ') || 'OK',
    });
  }

  // Per-case pass -> fail regression ratchet
  const caseRegressions: CaseRegression[] = [];
  if (baseline && baseline.cases.length > 0 && current.cases.length > 0) {
    const baseById = new Map(baseline.cases.map((c) => [c.id, c]));
    for (const curCase of current.cases) {
      const baseCase = baseById.get(curCase.id);
      if (baseCase && baseCase.passed && !curCase.passed) {
        const detail =
          curCase.failures && curCase.failures.length > 0
            ? curCase.failures.join('; ')
            : 'Previously passed in baseline, now failed';
        caseRegressions.push({
          caseId: curCase.id,
          query: curCase.query,
          reason: detail,
        });
        failures.push(`Per-case regression on "${curCase.id}" (${curCase.query}): ${detail}`);
      }
    }
  }

  return {
    suite: current.suite,
    passed: failures.length === 0,
    failures,
    warnings,
    rows,
    caseRegressions,
    baselineTimestamp: baseline?.timestamp,
    baselineGitSha: baseline?.gitSha,
  };
}

export function formatComparisonMarkdown(
  current: EvalRunRecord,
  comparison: BaselineComparisonResult,
): string {
  const icon = comparison.passed ? 'PASS' : 'FAIL';
  const lines: string[] = [];
  lines.push(`### Eval Ratchet: \`${current.suite}\` — **${icon}**`);
  lines.push(
    `- **Commit:** \`${current.gitSha}\`${current.gitBranch ? ` (\`${current.gitBranch}\`)` : ''} | **Baseline:** ${comparison.baselineGitSha ? `\`${comparison.baselineGitSha}\`` : '_none_'} | **Cost:** \`$${current.estimatedCostUsd.toFixed(4)}\``,
  );
  lines.push('');
  lines.push('| Metric | Baseline | Current | Delta | Status |');
  lines.push('| :--- | ---: | ---: | ---: | :---: |');
  for (const row of comparison.rows) {
    const baseStr = row.baseline !== null ? `${row.baseline}${row.unit}` : '—';
    const curStr = `${row.current}${row.unit}`;
    const deltaStr =
      row.delta !== null
        ? `${row.delta > 0 ? '+' : ''}${row.delta}${row.unit}`
        : '—';
    const badge =
      row.status === 'pass' ? 'PASS' : row.status === 'warn' ? 'WARN' : 'FAIL';
    lines.push(`| ${row.label} | ${baseStr} | ${curStr} | ${deltaStr} | ${badge} |`);
  }
  lines.push('');

  if (comparison.failures.length > 0) {
    lines.push('**Hard Gate Failures:**');
    for (const f of comparison.failures) {
      lines.push(`- ${f}`);
    }
    lines.push('');
  }
  if (comparison.warnings.length > 0) {
    lines.push('**Soft Warnings:**');
    for (const w of comparison.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
