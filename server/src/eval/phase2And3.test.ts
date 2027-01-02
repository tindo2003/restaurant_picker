import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DishCacheDb,
  roundCoordForPrivacy,
  type SearchTelemetryRecord,
} from '../db/cache.js';
import {
  exportTelemetrySnapshotToS3,
  groupTelemetryByUtcDay,
} from '../services/telemetryExporter.js';
import { BedrockBudgetExceededError } from '../services/bedrock.js';
import { mineFailureClusters } from './mineFailures.js';
import { runOnlineJudgeAudit, selectPriorityTelemetrySample } from './onlineJudge.js';
import {
  computeQrelsNdcgAt10,
  loadQrelsStore,
  scoreTier0WithQrels,
} from './qrelsJudge.js';
import { runStageBDriftEval } from './runStageBDrift.js';
import { runTier0Evaluation } from './runTier0Eval.js';
import { STAGE_B_DRIFT_PAIRS } from './stageBDriftDataset.js';

describe('Continuous Eval Phase 2 & 3 Suites', () => {
  it('qrelsJudge caches grades incrementally, sorts keys deterministically, and avoids re-judging cached pairs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-qrels-test-'));
    try {
      const qrelsPath = path.join(dir, 'tier0-qrels.json');
      let judgeCalls = 0;

      const cases = [
        {
          caseId: 'tier0-sup-cua',
          query: 'súp cua',
          category: 'exact_dish',
          topDishes: [
            {
              restaurant: 'DiLac',
              dishName: 'Súp Măng Cua',
              canonicalName: 'Súp Cua',
              description: 'Crab and asparagus soup',
              signatureHash: 'sig-b',
            },
            {
              restaurant: 'Taqueria',
              dishName: 'Chicken Sopes',
              canonicalName: 'Sopes',
              description: 'Fried masa',
              signatureHash: 'sig-a',
            },
          ],
        },
      ];

      const run1 = await scoreTier0WithQrels({
        qrelsPath,
        cases,
        judgeMissing: true,
        judgeFn: async () => {
          judgeCalls += 1;
          return {
            grades: new Map([
              ['sig-b', { grade: 3, reason: 'Exact crab soup match' }],
              ['sig-a', { grade: 0, reason: 'False positive trap' }],
            ]),
            modelId: 'deepseek.v3.2',
            costUsd: 0.002,
          };
        },
      });

      expect(judgeCalls).toBe(1);
      expect(run1.newlyJudgedPairs).toBe(2);
      expect(run1.precisionAt5).toBe(0.5);
      expect(run1.ndcgAt10).toBeGreaterThan(0.5);

      const savedKeys = Object.keys(loadQrelsStore(qrelsPath).entries);
      expect(savedKeys).toEqual([...savedKeys].sort());

      // Second run must reuse cached grades with 0 judge calls
      const run2 = await scoreTier0WithQrels({
        qrelsPath,
        cases,
        judgeMissing: true,
        judgeFn: async () => {
          judgeCalls += 1;
          return { grades: new Map(), modelId: 'should-not-run', costUsd: 0 };
        },
      });
      expect(judgeCalls).toBe(1);
      expect(run2.newlyJudgedPairs).toBe(0);
      expect(run2.judgedPairs).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Stage B drift suite passes on exact agreement and hard-fails if any reject flips to exact', async () => {
    expect(STAGE_B_DRIFT_PAIRS).toHaveLength(36);

    const passRun = await runStageBDriftEval({ mock: true });
    expect(passRun.record.passed).toBe(true);
    expect(passRun.record.metrics.agreementPct).toBe(100);
    expect(passRun.record.metrics.rejectFlippedToExact).toBe(0);

    // Inject a single dangerous flip: Quesadilla Cuatro Quesos (reject) -> exact
    const failRun = await runStageBDriftEval({
      classifyFn: async (params) => {
        const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
        for (const c of params.candidates) {
          const match = STAGE_B_DRIFT_PAIRS.find(
            (p) =>
              p.query === params.rawQuery &&
              p.rawName === c.rawName &&
              (p.restaurantName ?? null) === (c.restaurantName ?? null),
          );
          if (c.rawName.includes('Cuatro Quesos')) {
            verdicts.set(c.signatureHash, 'exact');
          } else {
            verdicts.set(c.signatureHash, match?.expectedVerdict ?? 'reject');
          }
        }
        return { verdicts, modelId: 'drifted-mock' };
      },
    });
    expect(failRun.record.passed).toBe(false);
    expect(failRun.record.metrics.rejectFlippedToExact).toBe(1);
    expect(failRun.record.failures.some((f) => f.includes('Reject -> Exact'))).toBe(true);
  });

  it('cache.ts rounds coordinates to 0.01°, detects 15s reformulations without clicks, tracks clicks, and prunes old rows', () => {
    let fakeNow = Date.parse('2026-12-30T12:00:00.000Z');
    const cache = new DishCacheDb(':memory:', 7 * 86400_000, 86400_000, 900_000, () => fakeNow);

    try {
      expect(roundCoordForPrivacy(37.338245)).toBe(37.34);
      expect(roundCoordForPrivacy(-121.886312)).toBe(-121.89);

      const r1 = cache.recordSearchTelemetry({
        searchId: 'search-1',
        tabSessionHash: 'tab-abc',
        query: 'stinky noodles',
        lat: 37.338245,
        lng: -121.886312,
        requestedRadiusMiles: 5,
        effectiveRadiusMiles: 10,
        widened: true,
        searchSource: 'local_index',
        confirmedCount: 0,
        mentionedCount: 0,
        similarCount: 1,
        stageBOmissions: 1,
        elapsedMs: 1250,
        bedrockCalls: 1,
        placesCalls: 0,
        estimatedCostUsd: 0.0021,
        topDishes: [{ restaurant: 'Spot A', dish: 'Laksa', tier: 'similar_dish' }],
      });
      expect(r1.isReformulation).toBe(false);

      // 8 seconds later with 0 clicks and a different query -> flagged as reformulation
      fakeNow += 8_000;
      const r2 = cache.recordSearchTelemetry({
        searchId: 'search-2',
        tabSessionHash: 'tab-abc',
        query: 'luosifen',
        lat: 37.338245,
        lng: -121.886312,
        requestedRadiusMiles: 5,
        effectiveRadiusMiles: 5,
        widened: false,
        searchSource: 'local_index',
        confirmedCount: 2,
        mentionedCount: 0,
        similarCount: 0,
        stageBOmissions: 0,
        elapsedMs: 220,
        bedrockCalls: 1,
        placesCalls: 0,
        estimatedCostUsd: 0.0015,
        topDishes: [{ restaurant: 'Spot B', dish: 'Liuzhou Luosifen', tier: 'confirmed_menu' }],
      });
      expect(r2.isReformulation).toBe(true);

      cache.recordTelemetryClick({
        searchId: 'search-2',
        targetType: 'menu',
        placeId: 'place-b',
        restaurantName: 'Spot B',
        dishName: 'Liuzhou Luosifen',
        tier: 'confirmed_menu',
      });

      // Another search 5s after a clicked search -> NOT a reformulation
      fakeNow += 5_000;
      const r3 = cache.recordSearchTelemetry({
        searchId: 'search-3',
        tabSessionHash: 'tab-abc',
        query: 'mango shaved ice',
        lat: 37.34,
        lng: -121.89,
        requestedRadiusMiles: 5,
        effectiveRadiusMiles: 5,
        widened: false,
        searchSource: 'local_index',
        confirmedCount: 3,
        mentionedCount: 0,
        similarCount: 0,
        stageBOmissions: 0,
        elapsedMs: 180,
        bedrockCalls: 0,
        placesCalls: 0,
        estimatedCostUsd: 0,
        topDishes: [{ restaurant: 'Spot C', dish: 'Mango Snow Ice', tier: 'confirmed_menu' }],
      });
      expect(r3.isReformulation).toBe(false);

      const exported = cache.getTelemetryRowsForExport(0, 100);
      expect(exported).toHaveLength(3);
      expect(exported[0].latRounded).toBe(37.34);
      expect(exported[1].clickCount).toBe(1);
      expect(exported[1].isReformulation).toBe(true);

      const grouped = groupTelemetryByUtcDay(exported);
      expect(grouped.get('2026-12-30')).toHaveLength(3);

      // Advance 35 days -> 30-day rolling prune removes old telemetry & clicks
      fakeNow += 35 * 24 * 60 * 60 * 1000;
      const pruned = cache.pruneExpiredRows(30);
      expect(pruned).toBeGreaterThanOrEqual(4);
      expect(cache.getTelemetryRowsForExport(0, 100)).toHaveLength(0);
    } finally {
      cache.close();
    }
  });

  it('onlineJudge prioritizes troubled queries and mineFailures clusters zero-hit/reformulated searches', async () => {
    const sampleRows: SearchTelemetryRecord[] = [
      {
        searchId: 's-good',
        query: 'pho',
        normalizedQuery: 'pho',
        latRounded: 37.34,
        lngRounded: -121.89,
        requestedRadiusMiles: 5,
        effectiveRadiusMiles: 5,
        widened: false,
        searchSource: 'local_index',
        confirmedCount: 8,
        mentionedCount: 0,
        similarCount: 0,
        stageBOmissions: 0,
        elapsedMs: 150,
        bedrockCalls: 0,
        placesCalls: 0,
        estimatedCostUsd: 0,
        isReformulation: false,
        clickCount: 2,
        topDishes: [{ restaurant: 'Pho Ha Noi', dish: 'Pho Tai', tier: 'confirmed_menu' }],
        createdAt: Date.now() - 1000,
      },
      {
        searchId: 's-bad',
        query: 'stinky bamboo noodles',
        normalizedQuery: 'stinky bamboo noodles',
        latRounded: 37.34,
        lngRounded: -121.89,
        requestedRadiusMiles: 5,
        effectiveRadiusMiles: 15,
        widened: true,
        searchSource: 'local_index',
        confirmedCount: 0,
        mentionedCount: 0,
        similarCount: 1,
        stageBOmissions: 2,
        elapsedMs: 4500,
        bedrockCalls: 1,
        placesCalls: 1,
        estimatedCostUsd: 0.003,
        isReformulation: true,
        clickCount: 0,
        topDishes: [{ restaurant: 'Generic Spot', dish: 'Caesar Salad', tier: 'similar_dish' }],
        createdAt: Date.now(),
      },
    ];

    const prioritized = selectPriorityTelemetrySample(sampleRows, 1);
    expect(prioritized).toHaveLength(1);
    expect(prioritized[0].searchId).toBe('s-bad');

    const audit = await runOnlineJudgeAudit({
      rows: sampleRows,
      sampleSize: 2,
      judgeFn: async (row) => ({
        grade: row.searchId === 's-good' ? 3 : 0,
        reason: row.searchId === 's-good' ? 'Exact match' : 'Wrong dish',
        modelId: 'deepseek.v3.2',
      }),
    });
    expect(audit.samples).toHaveLength(2);
    expect(audit.record.metrics.avgRelevanceGrade).toBe(1.5);
    expect(audit.record.warnings.length).toBeGreaterThan(0);

    const mined = mineFailureClusters(sampleRows, 10);
    expect(mined.clusters).toHaveLength(1);
    expect(mined.clusters[0].normalizedQuery).toBe('stinky bamboo noodles');
    expect(mined.draftCases).toHaveLength(1);
    expect(mined.draftCases[0].id).toBe('mined-stinky-bamboo-noodles');

    // Failed judge responses (grade: null) are tracked as unjudged, not 0/3 irrelevant
    const unjudgedAudit = await runOnlineJudgeAudit({
      rows: sampleRows,
      sampleSize: 2,
      judgeFn: async (row) =>
        row.searchId === 's-good'
          ? { grade: 3, reason: 'Exact match', modelId: 'deepseek.v3.2' }
          : { grade: null, reason: 'Judge unavailable', modelId: 'failed' },
    });
    expect(unjudgedAudit.record.metrics.judgedCount).toBe(1);
    expect(unjudgedAudit.record.metrics.unjudgedCount).toBe(1);
    expect(unjudgedAudit.record.metrics.avgRelevanceGrade).toBe(3);
    expect(unjudgedAudit.record.metrics.irrelevantCount).toBe(0);
  });

  it('exportTelemetrySnapshotToS3 aligns to UTC midnight so boundary days are never truncated', async () => {
    let fakeNow = Date.parse('2026-12-28T01:00:00.000Z');
    const cache = new DishCacheDb(':memory:', 7 * 86400_000, 86400_000, 900_000, () => fakeNow);
    try {
      const makeInput = (searchId: string, query: string) => ({
        searchId,
        tabSessionHash: null,
        query,
        lat: 37.34,
        lng: -121.89,
        requestedRadiusMiles: 5,
        effectiveRadiusMiles: 5,
        widened: false,
        searchSource: 'local_index' as const,
        confirmedCount: 2,
        mentionedCount: 0,
        similarCount: 0,
        stageBOmissions: 0,
        elapsedMs: 120,
        bedrockCalls: 0,
        placesCalls: 0,
        estimatedCostUsd: 0,
        topDishes: [{ restaurant: 'DiLac', dish: 'Sup Cua', tier: 'confirmed_menu' }],
      });

      // Early morning on Dec 28 (01:00 UTC) and evening on Dec 28 (20:00 UTC)
      cache.recordSearchTelemetry(makeInput('s-early', 'pho'));
      fakeNow = Date.parse('2026-12-28T20:00:00.000Z');
      cache.recordSearchTelemetry(makeInput('s-late', 'sup cua'));

      const uploaded = new Map<string, string>();
      const mockS3 = {
        send: async (cmd: { input?: { Key?: string; Body?: string } }) => {
          if (cmd.input?.Key && typeof cmd.input.Body === 'string') {
            uploaded.set(cmd.input.Key, cmd.input.Body);
          }
          return {};
        },
      };

      // Export at 18:00 UTC on Dec 30 with lookbackDays=2 -> must include BOTH 01:00 and 20:00 rows from Dec 28
      const res = await exportTelemetrySnapshotToS3(cache, {
        bucket: 'test-bucket',
        prefix: 'telemetry/',
        lookbackDays: 2,
        nowMs: Date.parse('2026-12-30T18:00:00.000Z'),
        s3Client: mockS3 as never,
      });
      expect(res.status).toBe('exported');
      expect(res.rowCount).toBe(2);
      const dec28Lines = (uploaded.get('telemetry/2026-12-28.jsonl') ?? '')
        .trim()
        .split('\n');
      expect(dec28Lines).toHaveLength(2);
    } finally {
      cache.close();
    }
  });

  it('qrelsJudge persists earlier judgments on mid-run budget errors and preserves rank positions for unjudged slots', async () => {
    expect(computeQrelsNdcgAt10([null, 3])).toBeLessThan(0.5);
    expect(computeQrelsNdcgAt10([null, null])).toBe(0);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-qrels-budget-'));
    try {
      const qrelsPath = path.join(dir, 'tier0-qrels.json');
      let calls = 0;
      await expect(
        scoreTier0WithQrels({
          qrelsPath,
          judgeMissing: true,
          cases: [
            {
              caseId: 'case-1',
              query: 'sup cua',
              category: 'exact_dish',
              topDishes: [
                {
                  restaurant: 'DiLac',
                  dishName: 'Sup Mang Cua',
                  canonicalName: 'Sup Cua',
                  description: null,
                  signatureHash: 'sig-1',
                },
              ],
            },
            {
              caseId: 'case-2',
              query: 'pho',
              category: 'exact_dish',
              topDishes: [
                {
                  restaurant: 'Pho Ha Noi',
                  dishName: 'Pho Tai',
                  canonicalName: 'Pho',
                  description: null,
                  signatureHash: 'sig-2',
                },
              ],
            },
          ],
          judgeFn: async () => {
            calls += 1;
            if (calls === 2) {
              throw new BedrockBudgetExceededError(0.51, 0.5);
            }
            return {
              grades: new Map([['sig-1', { grade: 3, reason: 'Exact match' }]]),
              modelId: 'deepseek.v3.2',
              costUsd: 0.001,
            };
          },
        }),
      ).rejects.toThrow(BedrockBudgetExceededError);

      // Case 1's judgment must still have been saved to disk
      const saved = loadQrelsStore(qrelsPath);
      expect(Object.keys(saved.entries)).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runTier0Evaluation omits qrelsPrecisionAt5 and qrelsNdcgAt10 when qrels store has 0 judged pairs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-empty-qrels-'));
    try {
      const qrelsPath = path.join(dir, 'empty-qrels.json');
      fs.writeFileSync(
        qrelsPath,
        JSON.stringify({ schemaVersion: 1, rubricVersion: 'v1', updatedAt: '', entries: {} }),
        'utf8',
      );
      const { record } = await runTier0Evaluation({
        fixture: true,
        skipLlm: false,
        strict: false,
        save: false,
        jsonOnly: false,
        recordJson: false,
        recordOutPath: null,
        dbPath: null,
        onlyFilter: 'tier0-sup-cua',
        label: 'empty-qrels-check',
        compareBaselinePath: null,
        updateBaselinePath: null,
        appendHistoryPath: null,
        stepSummary: false,
        maxBudgetUsd: undefined,
        qrelsPath,
        judgeQrels: false,
      });
      expect(record.metrics.qrelsJudgedPairs).toBe(0);
      expect(record.metrics.qrelsPrecisionAt5).toBeUndefined();
      expect(record.metrics.qrelsNdcgAt10).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
