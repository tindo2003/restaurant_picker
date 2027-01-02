import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { LocalMatchedRestaurant } from '../services/localMenuIndex.js';
import {
  compareAgainstBaseline,
  loadLatestPassingBaselineFromHistory,
  PER_CASE_SOFT_WARNING_SUITES,
  resolveBaselineRecord,
  SUITE_GATE_RULES,
} from './compare.js';
import { runSearchEngineEvaluation } from './runSearchEngineEval.js';
import { SEARCH_ENGINE_EVAL_CASES } from './searchEngineDataset.js';
import {
  buildTier0EvalRunRecord,
  computeCaseNdcgAt5,
  createFixtureMenuIndexDb,
  createFixtureStageBClassifier,
  FIXTURE_CLOSED_WORLD_GROUND_TRUTH,
  makeFixtureDishKey,
  runTier0Evaluation,
  summarizeResults,
  type Tier0CaseEvalResult,
} from './runTier0Eval.js';
import { TIER0_EVAL_CASES } from './tier0Dataset.js';
import { appendHistoryJsonl, type EvalRunRecord } from './types.js';

function makeLocalRestaurant(
  name: string,
  dishName: string,
  canonicalName: string,
): LocalMatchedRestaurant {
  return {
    restaurantKey: `local:${name}`,
    restaurantId: 1,
    placeId: `local:bay-area:${name}`,
    name,
    address: '100 Main St',
    city: 'SAN JOSE',
    postalCode: '95112',
    lat: 37.33,
    lng: -121.88,
    phone: null,
    websiteUrl: 'https://example.com',
    sourceType: 'official_site',
    distanceMiles: 1.5,
    matchTier: 'confirmed_menu',
    bestRrfScore: 1,
    bestVectorScore: null,
    clusterLabels: new Map(),
    matchedDishes: [
      {
        dishId: 1,
        name: dishName,
        canonicalName,
        nativeName: null,
        category: 'Soups',
        description: 'Warm comforting broth soup',
        price: '$14.00',
        sourceUrl: 'https://example.com',
        clusterKey: canonicalName.toLowerCase(),
      },
    ],
  };
}

function makeEmptyCaseResult(caseId: string, query: string, category: Tier0CaseEvalResult['category']): Tier0CaseEvalResult {
  return {
    caseId,
    query,
    category,
    locationLabel: 'San Jose, CA',
    radiusMiles: 8,
    confirmedCount: 0,
    similarCount: 0,
    falsePositiveHits: [],
    falsePositiveRatePct: 0,
    expectedSignalHit: category === 'abstention',
    matchedSignals: [],
    expectedRestaurantHits: [],
    mrrAt5: category === 'abstention' ? 1 : 0,
    ndcgAt5: category === 'abstention' ? 1 : 0,
    tierOrderViolation: false,
    abstentionViolation: false,
    stageBOmissions: 0,
    coldLatencyMs: 5,
    warmLatencyMs: 3,
    coldStageBUsed: false,
    warmStageBUsed: false,
    coldUsedBedrock: false,
    warmUsedBedrock: false,
    coldStageBCacheHits: 0,
    warmStageBCacheHits: 0,
    hydeCacheHitWarm: false,
    topConfirmedDishes: [],
    sampleConfirmed: [],
    sampleSimilar: [],
  };
}

describe('Eval Gate Hardening (Issue #36)', () => {
  it('1A. Returning 0 restaurants on tier0-real-db with NO baseline fails closed on hardMin floors and warm Stage B check', () => {
    const emptyResults = TIER0_EVAL_CASES.map((tc) =>
      makeEmptyCaseResult(tc.id, tc.query, tc.category),
    );
    const summary = summarizeResults('db', '/tmp/fake.db', emptyResults, { skipLlm: false });
    expect(summary.warmCasesWithStageBCount).toBe(0);
    expect(summary.warmStageBCacheHitRatePct).toBe(0);

    const record = buildTier0EvalRunRecord({
      label: 'zero-collapse',
      timestamp: new Date().toISOString(),
      summary,
      results: emptyResults,
      estimatedCostUsd: 0,
      skipLlm: false,
    });
    expect(record.passed).toBe(false);
    expect(record.failures.some((f) => f.includes('0 non-abstention queries exercised Stage B'))).toBe(true);

    const comparison = compareAgainstBaseline(record, null);
    expect(comparison.passed).toBe(false);
    expect(comparison.failures.some((f) => f.includes('Expected-Signal Recall'))).toBe(true);
    expect(comparison.failures.some((f) => f.includes('Total Confirmed Restaurants'))).toBe(true);
    expect(comparison.failures.some((f) => f.includes('MRR@5'))).toBe(true);
    expect(comparison.failures.some((f) => f.includes('NDCG@5'))).toBe(true);
    expect(comparison.failures.some((f) => f.includes('Warm Stage B Cache Hit Rate'))).toBe(true);
  });

  it('1B. tier0-real-db qrels and layer1-expander queryTypeAccPct enforce absolute hardMin floors without a baseline', () => {
    const weakQrelsRecord: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'tier0-real-db',
      label: 'weak-qrels',
      timestamp: '2027-01-01T00:00:00.000Z',
      gitSha: 'abc1234',
      metrics: {
        confirmedFalsePositiveRatePct: 0,
        expectedSignalRecallPct: 91,
        totalConfirmedRestaurants: 200,
        mrrAt5: 0.88,
        ndcgAt5: 0.82,
        qrelsPrecisionAt5: 0.55,
        qrelsNdcgAt10: 0.45,
        tierOrderViolations: 0,
        abstentionViolations: 0,
        warmStageBCacheHitRatePct: 100,
        stageBOmissionRatePct: 0,
      },
      estimatedCostUsd: 0.05,
      passed: true,
      failures: [],
      warnings: [],
      cases: [],
    };
    const qrelsCmp = compareAgainstBaseline(weakQrelsRecord, null);
    expect(qrelsCmp.passed).toBe(false);
    expect(qrelsCmp.failures.some((f) => f.includes('Pooled qrels Precision@5'))).toBe(true);
    expect(qrelsCmp.failures.some((f) => f.includes('Pooled qrels NDCG@10'))).toBe(true);

    const weakLayer1: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'layer1-expander',
      label: 'weak-layer1',
      timestamp: '2027-01-01T00:00:00.000Z',
      gitSha: 'abc1234',
      metrics: {
        validJsonPct: 100,
        queryTypeAccPct: 65,
        vibePromptLeaks: 0,
        judgeAvg: 4.5,
      },
      estimatedCostUsd: 0.02,
      passed: true,
      failures: [],
      warnings: [],
      cases: [],
    };
    const l1Cmp = compareAgainstBaseline(weakLayer1, null);
    expect(l1Cmp.passed).toBe(false);
    expect(l1Cmp.failures.some((f) => f.includes('QueryType Accuracy'))).toBe(true);
  });

  it('1C. loadLatestPassingBaselineFromHistory selects latest passing record for the target suite and ignores failed runs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-hist-base-'));
    try {
      const histPath = path.join(dir, 'eval-history.jsonl');
      const makeRec = (
        suite: EvalRunRecord['suite'],
        timestamp: string,
        passed: boolean,
        gitSha: string,
      ): EvalRunRecord => ({
        schemaVersion: 1,
        suite,
        label: suite,
        timestamp,
        gitSha,
        metrics: { expectedSignalRecallPct: 92 },
        estimatedCostUsd: 0.01,
        passed,
        failures: passed ? [] : ['regression'],
        warnings: [],
        cases: [],
      });

      appendHistoryJsonl(histPath, makeRec('tier0-real-db', '2026-12-20T00:00:00.000Z', true, 'sha-old'));
      appendHistoryJsonl(histPath, makeRec('layer1-expander', '2026-12-25T00:00:00.000Z', true, 'sha-l1'));
      appendHistoryJsonl(histPath, makeRec('tier0-real-db', '2026-12-28T00:00:00.000Z', true, 'sha-good'));
      appendHistoryJsonl(histPath, makeRec('tier0-real-db', '2026-12-30T00:00:00.000Z', false, 'sha-bad'));

      const latest = loadLatestPassingBaselineFromHistory(histPath, 'tier0-real-db');
      expect(latest?.gitSha).toBe('sha-good');

      const resolved = resolveBaselineRecord({
        suite: 'layer1-expander',
        compareHistoryPath: histPath,
      });
      expect(resolved?.gitSha).toBe('sha-l1');
      expect(loadLatestPassingBaselineFromHistory(histPath, 'stage-b-drift')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2A. computeCaseNdcgAt5 penalizes recall collapse when expectedRelevantCount > returned count', () => {
    const rainyCase = TIER0_EVAL_CASES.find((c) => c.id === 'tier0-vibe-rainy-comfort-broth')!;
    const singleHit = [
      makeLocalRestaurant(
        'Saigon Late Night Congee & Broth',
        'Pork & Century Egg Congee (Jook)',
        'Congee',
      ),
    ];

    // Dropping 8 of 9 relevant results must collapse NDCG@5 from 1.0 to ~0.3392
    const collapsedNdcg = computeCaseNdcgAt5(rainyCase, singleHit, {
      expectedRelevantCount: 9,
    });
    expect(collapsedNdcg).toBeLessThan(0.4);
    expect(collapsedNdcg).toBeCloseTo(0.3392, 3);

    // Returning 1/1 when only 1 relevant restaurant exists still scores 1.0
    const singleKnownNdcg = computeCaseNdcgAt5(rainyCase, singleHit, {
      expectedRelevantCount: 1,
    });
    expect(singleKnownNdcg).toBe(1);
  });

  it('2B. compareAgainstBaseline fails on totalConfirmedRestaurants and per-case confirmedCount drops', () => {
    const baseFixture: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'tier0-fixture',
      label: 'base',
      timestamp: '2026-12-30T00:00:00.000Z',
      gitSha: 'base123',
      metrics: {
        confirmedFalsePositiveRatePct: 0,
        expectedSignalRecallPct: 100,
        totalConfirmedRestaurants: 35,
        mrrAt5: 1,
        ndcgAt5: 1,
        tierOrderViolations: 0,
        abstentionViolations: 0,
        warmStageBCacheHitRatePct: 100,
        stageBOmissionRatePct: 0,
      },
      estimatedCostUsd: 0,
      passed: true,
      failures: [],
      warnings: [],
      cases: [
        {
          id: 'tier0-vibe-rainy-comfort-broth',
          query: 'warm rainy day comforting broth',
          category: 'vibe',
          passed: true,
          metrics: { confirmedCount: 6, mrrAt5: 1, ndcgAt5: 1 },
        },
      ],
    };

    const droppedFixture: EvalRunRecord = {
      ...baseFixture,
      metrics: { ...baseFixture.metrics, totalConfirmedRestaurants: 31 },
      cases: [
        {
          id: 'tier0-vibe-rainy-comfort-broth',
          query: 'warm rainy day comforting broth',
          category: 'vibe',
          passed: true,
          metrics: { confirmedCount: 2, mrrAt5: 1, ndcgAt5: 0.55 },
        },
      ],
    };
    const fixtureCmp = compareAgainstBaseline(droppedFixture, baseFixture);
    expect(fixtureCmp.passed).toBe(false);
    expect(fixtureCmp.failures.some((f) => f.includes('Total Confirmed Restaurants'))).toBe(true);
    expect(fixtureCmp.failures.some((f) => f.includes('Per-case confirmedCount drop'))).toBe(true);

    // Real-DB ratio drop (< 75% aggregate or < 50% per-case when base >= 3)
    const baseReal: EvalRunRecord = {
      ...baseFixture,
      suite: 'tier0-real-db',
      metrics: {
        ...baseFixture.metrics,
        expectedSignalRecallPct: 91.3,
        totalConfirmedRestaurants: 240,
        mrrAt5: 0.89,
        ndcgAt5: 0.82,
      },
      cases: [
        {
          id: 'tier0-vibe-rainy-comfort-broth',
          query: 'warm rainy day comforting broth',
          category: 'vibe',
          passed: true,
          metrics: { confirmedCount: 18, mrrAt5: 1, ndcgAt5: 1 },
        },
      ],
    };
    const collapsedReal: EvalRunRecord = {
      ...baseReal,
      metrics: { ...baseReal.metrics, totalConfirmedRestaurants: 150 },
      cases: [
        {
          id: 'tier0-vibe-rainy-comfort-broth',
          query: 'warm rainy day comforting broth',
          category: 'vibe',
          passed: true,
          metrics: { confirmedCount: 5, mrrAt5: 1, ndcgAt5: 1 },
        },
      ],
    };
    const realCmp = compareAgainstBaseline(collapsedReal, baseReal);
    expect(realCmp.passed).toBe(false);
    expect(realCmp.failures.some((f) => f.includes('Total Confirmed Restaurants'))).toBe(true);
    expect(realCmp.failures.some((f) => f.includes('Per-case confirmedCount collapse'))).toBe(true);
  });

  it('3A. Closed-world ground truth covers every TIER0_EVAL_CASES entry and every referenced dish exists in the fixture DB', () => {
    const fixture = createFixtureMenuIndexDb();
    try {
      const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT r.name AS restaurant, d.raw_name AS dish
           FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id`,
        )
        .all() as Array<{ restaurant: string; dish: string }>;
      db.close();

      const validKeys = new Set(rows.map((r) => makeFixtureDishKey(r.restaurant, r.dish)));
      expect(validKeys.size).toBe(45);

      for (const tc of TIER0_EVAL_CASES) {
        const gt = FIXTURE_CLOSED_WORLD_GROUND_TRUTH[tc.id];
        expect(gt, `Missing closed-world ground truth for ${tc.id}`).toBeDefined();
        for (const ref of [...gt.exact, ...(gt.similar ?? [])]) {
          expect(
            validKeys.has(makeFixtureDishKey(ref.restaurant, ref.dish)),
            `Ground-truth ref not found in fixture DB: ${ref.restaurant} :: ${ref.dish}`,
          ).toBe(true);
        }
      }
    } finally {
      fixture.cleanup();
    }
  }, 15_000);

  it('3B. Closed-world fixture scoring catches unlisted PR #35 FP leaks (Sundubu / Luosifen in rainy comfort broth) AND recall collapse', async () => {
    const baseClassifier = createFixtureStageBClassifier();

    // Simulate PR #35 leak: approve Chengdu Taste's Sundubu & Luosifen on rainy comfort broth
    const leakyEval = await runTier0Evaluation({
      fixture: true,
      skipLlm: false,
      strict: true,
      save: false,
      jsonOnly: false,
      recordJson: false,
      recordOutPath: null,
      dbPath: null,
      onlyFilter: 'tier0-vibe-rainy-comfort-broth',
      label: 'pr35-unlisted-fp-sim',
      compareBaselinePath: null,
      updateBaselinePath: null,
      appendHistoryPath: null,
      stepSummary: false,
      maxBudgetUsd: undefined,
      qrelsPath: null,
      judgeQrels: false,
      fixtureIndexOverrides: {
        stageBClassifyFn: async (params) => {
          const base = await baseClassifier(params);
          for (const c of params.candidates) {
            if (
              c.rawName.includes('Sundubu') ||
              c.rawName.includes('Luosifen')
            ) {
              base.verdicts.set(c.signatureHash, 'exact');
            }
          }
          return base;
        },
      },
    });
    expect(leakyEval.record.passed).toBe(false);
    expect(leakyEval.results[0].falsePositiveHits.length).toBeGreaterThan(0);
    expect(
      leakyEval.results[0].falsePositiveHits.some(
        (h) => h.trap === 'closed-world:unexpected-dish',
      ),
    ).toBe(true);

    // Simulate severe recall collapse: only keep Congee (1 of 6 comforting broth restaurants)
    const collapsedEval = await runTier0Evaluation({
      fixture: true,
      skipLlm: false,
      strict: true,
      save: false,
      jsonOnly: false,
      recordJson: false,
      recordOutPath: null,
      dbPath: null,
      onlyFilter: 'tier0-vibe-rainy-comfort-broth',
      label: 'recall-collapse-sim',
      compareBaselinePath: null,
      updateBaselinePath: null,
      appendHistoryPath: null,
      stepSummary: false,
      maxBudgetUsd: undefined,
      qrelsPath: null,
      judgeQrels: false,
      fixtureIndexOverrides: {
        stageBClassifyFn: async (params) => {
          const verdicts = new Map<string, 'exact' | 'similar' | 'reject'>();
          for (const c of params.candidates) {
            verdicts.set(
              c.signatureHash,
              c.canonicalName === 'Congee' ? 'exact' : 'reject',
            );
          }
          return { verdicts, modelId: 'collapsed-mock' };
        },
      },
    });
    expect(collapsedEval.record.passed).toBe(false);
    expect(collapsedEval.results[0].confirmedCount).toBe(1);
    expect(collapsedEval.results[0].expectedSignalHit).toBe(false);
    expect(collapsedEval.results[0].ndcgAt5).toBeLessThan(0.4);
  }, 15_000);

  it('5. End-to-end searchEngine.ts replay suite passes all 10 scenarios and fails closed when a scenario regresses', async () => {
    const passRun = await runSearchEngineEvaluation();
    expect(passRun.record.passed).toBe(true);
    expect(passRun.summary.totalCases).toBe(10);
    expect(passRun.summary.casePassRatePct).toBe(100);
    expect(passRun.summary.falsePositiveLeakCount).toBe(0);
    expect(passRun.summary.uncitedConfirmedCount).toBe(0);
    expect(passRun.summary.duplicateVenueCount).toBe(0);
    expect(passRun.summary.nonFoodLeakCount).toBe(0);

    // Inject a regression into one grounding scenario: leak a forbidden positive via cited match
    const groundingCase = SEARCH_ENGINE_EVAL_CASES.find(
      (c) => c.id === 'se-grounding-cited-vs-uncited-and-traps',
    )!;
    const tamperedCase = {
      ...groundingCase,
      groundingByPlaceId: {
        ...groundingCase.groundingByPlaceId,
        'gr-fp-trap': {
          rawBypassMatch: {
            tier: 'confirmed_menu' as const,
            matchedItemName: 'Bánh Canh Cua',
            price: '$16.50',
            snippet: 'Leaked crab noodle trap',
            sourceUrl: 'https://crabnoodletrap.example.com/menu',
            sourceLabel: 'Official Menu',
            sourceType: 'official_menu' as const,
            modifierMatch: false,
          },
        },
      },
    };
    const failRun = await runSearchEngineEvaluation({ cases: [tamperedCase] });
    expect(failRun.record.passed).toBe(false);
    expect(failRun.summary.falsePositiveLeakCount).toBeGreaterThan(0);
  }, 15_000);

  it('6A. Per-case pass -> fail flips are soft warnings for stochastic live-LLM suites and hard failures for deterministic suites', () => {
    expect(PER_CASE_SOFT_WARNING_SUITES.has('stage-b-drift')).toBe(true);
    expect(PER_CASE_SOFT_WARNING_SUITES.has('layer1-expander')).toBe(true);
    expect(PER_CASE_SOFT_WARNING_SUITES.has('tier0-fixture')).toBe(false);
    expect(PER_CASE_SOFT_WARNING_SUITES.has('tier0-real-db')).toBe(false);
    expect(PER_CASE_SOFT_WARNING_SUITES.has('search-engine-replay')).toBe(false);

    // 1) stage-b-drift: aggregate metrics still within tolerance (96.7% >= 90%, 0 reject->exact),
    //    one case flipped from pass -> fail -> must warn, NOT hard-fail.
    const driftBase: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'stage-b-drift',
      label: 'drift-base',
      timestamp: '2026-12-30T00:00:00.000Z',
      gitSha: 'base123',
      metrics: { agreementPct: 100, rejectFlippedToExact: 0 },
      estimatedCostUsd: 0.01,
      passed: true,
      failures: [],
      warnings: [],
      cases: [
        {
          id: 'drift-1',
          query: 'spicy beef noodle soup',
          category: 'exact',
          passed: true,
          metrics: {},
        },
      ],
    };
    const driftCurrent: EvalRunRecord = {
      ...driftBase,
      metrics: { agreementPct: 96.7, rejectFlippedToExact: 0 },
      cases: [
        {
          id: 'drift-1',
          query: 'spicy beef noodle soup',
          category: 'exact',
          passed: false,
          metrics: {},
          failures: ['Expected exact, got similar'],
        },
      ],
    };
    const driftCmp = compareAgainstBaseline(driftCurrent, driftBase);
    expect(driftCmp.passed).toBe(true);
    expect(driftCmp.failures).toEqual([]);
    expect(driftCmp.warnings.some((w) => w.includes('Per-case regression on "drift-1"'))).toBe(true);
    expect(driftCmp.caseRegressions).toHaveLength(1);

    // 2) layer1-expander: aggregate metrics pass, one case flipped -> must warn, NOT hard-fail.
    const l1Base: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'layer1-expander',
      label: 'l1-base',
      timestamp: '2026-12-30T00:00:00.000Z',
      gitSha: 'base123',
      metrics: { validJsonPct: 100, queryTypeAccPct: 95, vibePromptLeaks: 0, judgeAvg: 4.6 },
      estimatedCostUsd: 0.02,
      passed: true,
      failures: [],
      warnings: [],
      cases: [
        {
          id: 'l1-case-1',
          query: 'comforting broth',
          category: 'vibe',
          passed: true,
          metrics: {},
        },
      ],
    };
    const l1Current: EvalRunRecord = {
      ...l1Base,
      metrics: { validJsonPct: 100, queryTypeAccPct: 92, vibePromptLeaks: 0, judgeAvg: 4.5 },
      cases: [
        {
          id: 'l1-case-1',
          query: 'comforting broth',
          category: 'vibe',
          passed: false,
          metrics: {},
          failures: ['Judge score 3.5'],
        },
      ],
    };
    const l1Cmp = compareAgainstBaseline(l1Current, l1Base);
    expect(l1Cmp.passed).toBe(true);
    expect(l1Cmp.failures).toEqual([]);
    expect(l1Cmp.warnings.some((w) => w.includes('Per-case regression on "l1-case-1"'))).toBe(true);

    // 3) Deterministic suite (tier0-fixture): per-case pass -> fail MUST remain a hard failure.
    const detBase: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'tier0-fixture',
      label: 'det-base',
      timestamp: '2026-12-30T00:00:00.000Z',
      gitSha: 'base123',
      metrics: {
        confirmedFalsePositiveRatePct: 0,
        expectedSignalRecallPct: 100,
        totalConfirmedRestaurants: 35,
        mrrAt5: 1,
        ndcgAt5: 1,
        tierOrderViolations: 0,
        abstentionViolations: 0,
        warmStageBCacheHitRatePct: 100,
        stageBOmissionRatePct: 0,
      },
      estimatedCostUsd: 0,
      passed: true,
      failures: [],
      warnings: [],
      cases: [
        {
          id: 'tier0-sup-cua',
          query: 'sup cua',
          category: 'exact_dish',
          passed: true,
          metrics: { confirmedCount: 2 },
        },
      ],
    };
    const detCurrent: EvalRunRecord = {
      ...detBase,
      cases: [
        {
          id: 'tier0-sup-cua',
          query: 'sup cua',
          category: 'exact_dish',
          passed: false,
          metrics: { confirmedCount: 2 },
          failures: ['Ordering regression'],
        },
      ],
    };
    const detCmp = compareAgainstBaseline(detCurrent, detBase);
    expect(detCmp.passed).toBe(false);
    expect(detCmp.failures.some((f) => f.includes('Per-case regression on "tier0-sup-cua"'))).toBe(true);
  });

  it('6B. Non-food query leaking emitted restaurants records a per-case failure and drops nonFoodAccuracyPct', async () => {
    const baseNonFood = SEARCH_ENGINE_EVAL_CASES.find((c) => c.id === 'se-nonfood-llm-detected')!;
    // Tamper so the non-food query slips through and emits a cuisine_only venue (not confirmed_menu),
    // with relaxed queryType/call expectations so ONLY the emitted-restaurant non_food guard catches it.
    const leakingNonFood = {
      ...baseNonFood,
      id: 'se-nonfood-leak-test',
      request: {
        ...baseNonFood.request,
        radiusMiles: 15,
      },
      expansion: {
        ...baseNonFood.expansion!,
        queryType: 'dish' as const,
        searchQueries: ['mobile notary'],
      },
      expectations: {
        expectedWidened: false,
        expectedEffectiveRadiusMiles: 15,
        expectedConfirmedNames: [],
      },
    };
    const leakRun = await runSearchEngineEvaluation({ cases: [leakingNonFood] });
    expect(leakRun.results).toHaveLength(1);
    expect(leakRun.results[0].passed).toBe(false);
    expect(leakRun.results[0].failures).toEqual([
      'Non-food query leaked 1 emitted restaurant(s)',
    ]);
    expect(leakRun.summary.nonFoodLeakCount).toBe(1);
    expect(leakRun.summary.nonFoodAccuracyPct).toBe(0);
    expect(leakRun.record.passed).toBe(false);
  }, 15_000);

  it('6C. loadLatestPassingBaselineFromHistory skips filtered --only runs and malformed JSONL records, and compareAgainstBaseline guards non-array cases', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-hist-guard-'));
    try {
      const histPath = path.join(dir, 'eval-history.jsonl');
      const fullPassing: EvalRunRecord = {
        schemaVersion: 1,
        suite: 'tier0-real-db',
        label: 'full-pass',
        timestamp: '2026-12-28T00:00:00.000Z',
        gitSha: 'sha-full',
        metrics: { expectedSignalRecallPct: 92 },
        estimatedCostUsd: 0.01,
        passed: true,
        failures: [],
        warnings: [],
        cases: [],
      };
      const filteredPassing: EvalRunRecord = {
        ...fullPassing,
        label: 'filtered-pass',
        timestamp: '2026-12-29T00:00:00.000Z',
        gitSha: 'sha-filtered',
        metadata: { onlyFilter: 'tier0-sup-cua' },
      };

      appendHistoryJsonl(histPath, fullPassing);
      appendHistoryJsonl(histPath, filteredPassing);
      // Append malformed lines: missing timestamp, non-string timestamp, non-array cases
      fs.appendFileSync(
        histPath,
        [
          JSON.stringify({ schemaVersion: 1, suite: 'tier0-real-db', passed: true, metrics: {}, cases: [] }),
          JSON.stringify({ schemaVersion: 1, suite: 'tier0-real-db', timestamp: 12345, passed: true, metrics: {}, cases: [] }),
          JSON.stringify({ schemaVersion: 1, suite: 'tier0-real-db', timestamp: '2026-12-30T00:00:00.000Z', passed: true, metrics: {}, cases: null }),
        ].join('\n') + '\n',
        'utf8',
      );

      const latest = loadLatestPassingBaselineFromHistory(histPath, 'tier0-real-db');
      expect(latest?.gitSha).toBe('sha-full');

      // Guard compareAgainstBaseline when legacy/malformed record has non-array cases
      const malformedBaseline = { ...fullPassing, cases: undefined } as unknown as EvalRunRecord;
      const malformedCurrent = { ...fullPassing, cases: null } as unknown as EvalRunRecord;
      expect(() => compareAgainstBaseline(malformedCurrent, malformedBaseline)).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('6D. SUITE_GATE_RULES["search-engine-replay"] enforces nonFoodAccuracyPct hardMin 100 and maxDropFromBaseline 0', () => {
    const rule = SUITE_GATE_RULES['search-engine-replay'].find(
      (r) => r.metric === 'nonFoodAccuracyPct',
    );
    expect(rule).toBeDefined();
    expect(rule?.hardMin).toBe(100);
    expect(rule?.maxDropFromBaseline).toBe(0);
    expect(rule?.direction).toBe('higher_better');

    const badNonFoodRecord: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'search-engine-replay',
      label: 'nonfood-acc-drop',
      timestamp: '2027-01-01T00:00:00.000Z',
      gitSha: 'abc1234',
      metrics: {
        casePassRatePct: 100,
        falsePositiveLeakCount: 0,
        uncitedConfirmedCount: 0,
        duplicateVenueCount: 0,
        nonFoodLeakCount: 0,
        nonFoodAccuracyPct: 50,
        wideningAccuracyPct: 100,
        keepAndBackfillAccuracyPct: 100,
        groundingAccuracyPct: 100,
      },
      estimatedCostUsd: 0,
      passed: true,
      failures: [],
      warnings: [],
      cases: [],
    };
    const cmp = compareAgainstBaseline(badNonFoodRecord, null);
    expect(cmp.passed).toBe(false);
    expect(cmp.failures.some((f) => f.includes('Non-Food Guard Accuracy'))).toBe(true);
  });
});
