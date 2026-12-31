import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertWithinBedrockBudget,
  BedrockBudgetExceededError,
  estimateBedrockCostUsd,
  getActiveBedrockUsage,
  isBedrockThrottlingError,
  recordBedrockUsage,
  runWithBedrockUsageScope,
  withBedrockThrottleRetry,
} from '../services/bedrock.js';
import { generateDashboardHtml } from './buildDashboard.js';
import { compareAgainstBaseline, formatComparisonMarkdown } from './compare.js';
import { appendHistoryJsonl, loadHistoryJsonl, type EvalRunRecord } from './types.js';

function makeRecord(overrides: Partial<EvalRunRecord> = {}): EvalRunRecord {
  return {
    schemaVersion: 1,
    suite: 'tier0-fixture',
    label: 'test',
    timestamp: '2026-12-30T12:00:00.000Z',
    gitSha: 'abc1234',
    mode: 'fixture',
    metrics: {
      confirmedFalsePositiveRatePct: 0,
      expectedSignalRecallPct: 100,
      mrrAt5: 0.96,
      ndcgAt5: 0.95,
      tierOrderViolations: 0,
      abstentionViolations: 0,
      warmStageBCacheHitRatePct: 100,
      stageBOmissionRatePct: 0,
      warmLatencyP95Ms: 12,
    },
    estimatedCostUsd: 0,
    passed: true,
    failures: [],
    warnings: [],
    cases: [
      { id: 'tier0-sup-cua', query: 'súp cua', category: 'exact_dish', passed: true, metrics: { mrrAt5: 1 } },
      { id: 'tier0-pho', query: 'pho', category: 'exact_dish', passed: true, metrics: { mrrAt5: 1 } },
    ],
    ...overrides,
  };
}

describe('Continuous Eval Infrastructure (Phase 1)', () => {
  it('compareAgainstBaseline passes when metrics match or improve over baseline', () => {
    const baseline = makeRecord();
    const current = makeRecord({
      metrics: { ...baseline.metrics, mrrAt5: 0.98 },
    });
    const res = compareAgainstBaseline(current, baseline);
    expect(res.passed).toBe(true);
    expect(res.failures).toHaveLength(0);
    expect(res.warnings).toHaveLength(0);
    const md = formatComparisonMarkdown(current, res);
    expect(md).toContain('**PASS**');
    expect(md).toContain('MRR@5');
  });

  it('compareAgainstBaseline hard-fails on FP traps, MRR drops > 0.05, and per-case regressions', () => {
    const baseline = makeRecord();
    const current = makeRecord({
      metrics: {
        ...baseline.metrics,
        confirmedFalsePositiveRatePct: 2.5,
        mrrAt5: 0.85,
      },
      cases: [
        {
          id: 'tier0-sup-cua',
          query: 'súp cua',
          category: 'exact_dish',
          passed: false,
          metrics: { mrrAt5: 0 },
          failures: ['FP trap(s): Test ("Pho" -> pho)'],
        },
        { id: 'tier0-pho', query: 'pho', category: 'exact_dish', passed: true, metrics: { mrrAt5: 1 } },
      ],
    });
    const res = compareAgainstBaseline(current, baseline);
    expect(res.passed).toBe(false);
    expect(res.failures.some((f) => f.includes('Confirmed FP Trap Rate'))).toBe(true);
    expect(res.failures.some((f) => f.includes('MRR@5'))).toBe(true);
    expect(res.caseRegressions).toHaveLength(1);
    expect(res.caseRegressions[0].caseId).toBe('tier0-sup-cua');
  });

  it('compareAgainstBaseline emits soft warning on moderate MRR drop (0.02..0.05)', () => {
    const baseline = makeRecord();
    const current = makeRecord({
      metrics: { ...baseline.metrics, mrrAt5: 0.93 },
    });
    const res = compareAgainstBaseline(current, baseline);
    expect(res.passed).toBe(true);
    expect(res.warnings.some((w) => w.includes('MRR@5'))).toBe(true);
  });

  it('appendHistoryJsonl & loadHistoryJsonl round-trip and generateDashboardHtml outputs valid SVG HTML', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-eval-hist-'));
    try {
      const histFile = path.join(dir, 'eval-history.jsonl');
      appendHistoryJsonl(histFile, makeRecord({ timestamp: '2026-12-29T12:00:00.000Z', gitSha: '1111111' }));
      appendHistoryJsonl(histFile, makeRecord({ timestamp: '2026-12-30T12:00:00.000Z', gitSha: '2222222' }));

      const loaded = loadHistoryJsonl(histFile);
      expect(loaded).toHaveLength(2);
      expect(loaded[1].gitSha).toBe('2222222');

      const html = generateDashboardHtml(loaded);
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('<svg');
      expect(html).toContain('tier0-sup-cua');
      expect(html).toContain('Confirmed FP Trap Rate');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Bedrock usage scope tracks real tokens/cost, deep-copies active usage, and enforces budget ceiling', async () => {
    const singleCost = estimateBedrockCostUsd('us.anthropic.claude-haiku-4-5-20251001-v1:0', 1000, 500);
    expect(singleCost).toBeCloseTo(0.0035, 6);

    const { usage } = await runWithBedrockUsageScope(
      async () => {
        recordBedrockUsage('us.anthropic.claude-haiku-4-5-20251001-v1:0', 1000, 500);
        const snapshot = getActiveBedrockUsage();
        expect(snapshot).not.toBeNull();
        // Mutating snapshot must not corrupt live scope counters
        snapshot!.byModel['us.anthropic.claude-haiku-4-5-20251001-v1:0'].calls = 999;
        recordBedrockUsage('deepseek.v3.2', 2000, 400);
        assertWithinBedrockBudget();
        return true;
      },
      { maxBudgetUsd: 0.5 },
    );
    expect(usage.calls).toBe(2);
    expect(usage.byModel['us.anthropic.claude-haiku-4-5-20251001-v1:0'].calls).toBe(1);
    expect(usage.inputTokens).toBe(3000);
    expect(usage.outputTokens).toBe(900);
    expect(usage.estimatedCostUsd).toBeGreaterThan(0.005);

    await expect(
      runWithBedrockUsageScope(
        async () => {
          recordBedrockUsage('us.anthropic.claude-sonnet-4-6', 100_000, 20_000); // $0.60
          assertWithinBedrockBudget();
        },
        { maxBudgetUsd: 0.5 },
      ),
    ).rejects.toThrow(BedrockBudgetExceededError);
  });

  it('withBedrockThrottleRetry retries transient throttling errors and skips non-throttling/budget errors', async () => {
    const throttleErr = Object.assign(new Error('Too many requests, please wait before trying again.'), {
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 429 },
    });
    expect(isBedrockThrottlingError(throttleErr)).toBe(true);
    expect(isBedrockThrottlingError(new Error('ValidationException: bad schema'))).toBe(false);
    expect(isBedrockThrottlingError(new BedrockBudgetExceededError(0.5, 0.5))).toBe(false);

    const delays: number[] = [];
    let attempts = 0;
    const result = await withBedrockThrottleRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw throttleErr;
        return 'ok';
      },
      {
        maxAttempts: 4,
        baseDelayMs: 100,
        maxDelayMs: 500,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(100);
    expect(delays[1]).toBeGreaterThanOrEqual(200);

    let nonThrottleAttempts = 0;
    await expect(
      withBedrockThrottleRetry(
        async () => {
          nonThrottleAttempts += 1;
          throw new Error('Malformed request');
        },
        { sleepFn: async () => {} },
      ),
    ).rejects.toThrow('Malformed request');
    expect(nonThrottleAttempts).toBe(1);

    const ac = new AbortController();
    ac.abort(new Error('user cancelled'));
    await expect(
      withBedrockThrottleRetry(
        async () => {
          throw throttleErr;
        },
        { signal: ac.signal, sleepFn: async () => {} },
      ),
    ).rejects.toThrow('user cancelled');
  });
});
