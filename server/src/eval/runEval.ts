import fs from 'node:fs';
import path from 'node:path';
import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import type {
  DishExpansion,
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import { config } from '../config.js';
import { DishCacheDb } from '../db/cache.js';
import {
  assertWithinBedrockBudget,
  BedrockBudgetExceededError,
  recordBedrockUsage,
  runWithBedrockUsageScope,
} from '../services/bedrock.js';
import {
  buildExpansionPrompt,
  expandDishQuery,
} from '../services/dishExpander.js';
import { runDishSearchStream } from '../services/searchEngine.js';
import { extractJsonFromText, normalizeText } from '../utils/text.js';
import {
  compareAgainstBaseline,
  formatComparisonMarkdown,
  resolveBaselineRecord,
  saveBaselineRecord,
} from './compare.js';
import {
  LAYER1_CASES,
  LAYER2_ANCHORS,
  type Layer1EvalCase,
  type Layer2AnchorCase,
} from './dataset.js';
import {
  appendGithubStepSummary,
  appendHistoryJsonl,
  resolveGitInfo,
  type EvalCaseRecord,
  type EvalRunRecord,
} from './types.js';

interface CandidateModelSpec {
  key: string;
  label: string;
  modelId: string;
  additionalModelRequestFields?: Record<string, unknown>;
}

const CANDIDATE_MODELS: CandidateModelSpec[] = [
  { key: 'nova-micro', label: 'Amazon Nova Micro', modelId: 'us.amazon.nova-micro-v1:0' },
  { key: 'nova-2-lite', label: 'Amazon Nova 2 Lite', modelId: 'us.amazon.nova-2-lite-v1:0' },
  { key: 'nova-pro', label: 'Amazon Nova Pro', modelId: 'us.amazon.nova-pro-v1:0' },
  {
    key: 'claude-haiku-4.5',
    label: 'Claude Haiku 4.5',
    modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  },
  { key: 'gemma-3-27b', label: 'Gemma 3 27B IT', modelId: 'google.gemma-3-27b-it' },
  { key: 'deepseek-v3.2', label: 'DeepSeek V3.2', modelId: 'deepseek.v3.2' },
  {
    key: 'gpt-6-luna-low',
    label: 'GPT-6 Luna (low)',
    modelId: 'global.openai.gpt-6-luna',
    additionalModelRequestFields: { reasoning: { effort: 'low' } },
  },
  {
    key: 'claude-haiku-5.5',
    label: 'Claude Haiku 5.5',
    modelId: 'global.anthropic.claude-haiku-5-5',
  },
];

const JUDGE_MODEL_ORDER = [
  'deepseek.v3.2',
  'us.amazon.nova-pro-v1:0',
  'us.anthropic.claude-sonnet-4-6',
  'us.amazon.nova-2-lite-v1:0',
];

const bedrock = new BedrockRuntimeClient({ region: config.awsRegion });

interface ProbeResult {
  spec: CandidateModelSpec;
  accessible: boolean;
  latencyMs: number;
  error?: string;
}

async function probeModels(): Promise<ProbeResult[]> {
  return Promise.all(
    CANDIDATE_MODELS.map(async (spec) => {
      const t0 = Date.now();
      try {
        await bedrock.send(
          new ConverseCommand({
            modelId: spec.modelId,
            messages: [{ role: 'user', content: [{ text: 'Reply with OK' }] }],
            inferenceConfig: { maxTokens: 16, temperature: 0 },
            ...(spec.additionalModelRequestFields
              ? {
                  additionalModelRequestFields:
                    spec.additionalModelRequestFields as never,
                }
              : {}),
          }),
        );
        return { spec, accessible: true, latencyMs: Date.now() - t0 };
      } catch (err) {
        const e = err as Error;
        return {
          spec,
          accessible: false,
          latencyMs: Date.now() - t0,
          error: `${e.name}: ${e.message.slice(0, 140)}`,
        };
      }
    }),
  );
}

async function pickJudgeModel(): Promise<string | null> {
  for (const modelId of JUDGE_MODEL_ORDER) {
    try {
      await bedrock.send(
        new ConverseCommand({
          modelId,
          messages: [{ role: 'user', content: [{ text: 'OK' }] }],
          inferenceConfig: { maxTokens: 8, temperature: 0 },
        }),
      );
      return modelId;
    } catch {
      // try next
    }
  }
  return null;
}

async function sendWithThrottleRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 4,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      const msg = String((err as Error)?.message ?? '');
      const name = String((err as Error)?.name ?? '');
      const isThrottle =
        name.includes('Throttling') ||
        msg.includes('Too many requests') ||
        msg.includes('rate');
      if (!isThrottle || attempt >= maxAttempts) {
        throw err;
      }
      const delayMs = 900 * 2 ** (attempt - 1) + Math.floor(Math.random() * 350);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function invokeModelForExpansion(
  spec: CandidateModelSpec,
  query: string,
): Promise<{
  parsed: Partial<DishExpansion> | null;
  rawText: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
}> {
  const { systemPrompt, userPrompt } = buildExpansionPrompt(query);
  const t0 = Date.now();
  try {
    assertWithinBedrockBudget();
    const res = await sendWithThrottleRetry(() =>
      bedrock.send(
        new ConverseCommand({
          modelId: spec.modelId,
          system: [{ text: systemPrompt }],
          messages: [{ role: 'user', content: [{ text: userPrompt }] }],
          inferenceConfig: { maxTokens: 900, temperature: 0.1 },
          ...(spec.additionalModelRequestFields
            ? {
                additionalModelRequestFields:
                  spec.additionalModelRequestFields as never,
              }
            : {}),
        }),
      ),
    );
    const inputTokens = res.usage?.inputTokens ?? 0;
    const outputTokens = res.usage?.outputTokens ?? 0;
    recordBedrockUsage(spec.modelId, inputTokens, outputTokens);
    const rawText = (res.output?.message?.content ?? [])
      .map((b) => ('text' in b && b.text ? b.text : ''))
      .join('\n');
    const parsed = extractJsonFromText<Partial<DishExpansion>>(rawText);
    return {
      parsed,
      rawText,
      latencyMs: Date.now() - t0,
      inputTokens,
      outputTokens,
    };
  } catch (err) {
    if (err instanceof BedrockBudgetExceededError) throw err;
    return {
      parsed: null,
      rawText: '',
      latencyMs: Date.now() - t0,
      inputTokens: 0,
      outputTokens: 0,
      error: (err as Error).message,
    };
  }
}

interface JudgeVerdict {
  score: number; // 1..5
  reason: string;
}

async function judgeExpansion(
  judgeModelId: string,
  testCase: Layer1EvalCase,
  expansion: Partial<DishExpansion> | null,
): Promise<JudgeVerdict> {
  if (!expansion || !expansion.canonicalName) {
    return { score: 1, reason: 'Invalid or missing JSON output.' };
  }

  const prompt = [
    'You are grading a Bay Area restaurant dish-search query expander.',
    `User query: "${testCase.query}"`,
    `Expected queryType: "${testCase.expectedQueryType}"`,
    `Notes: ${testCase.notes}`,
    '',
    'Model output JSON:',
    JSON.stringify({
      queryType: expansion.queryType,
      canonicalName: expansion.canonicalName,
      suggestedDishes: expansion.suggestedDishes ?? [],
      variants: (expansion.variants ?? []).slice(0, 10),
      modifiers: expansion.modifiers ?? [],
      inferredCuisine: expansion.inferredCuisine,
      openLateRequested: expansion.openLateRequested,
      searchQueries: expansion.searchQueries ?? [],
    }),
    '',
    'Score 1 to 5:',
    '5 = Spot-on classification, genuinely accurate Bay Area dishes/aliases for the exact craving, zero off-topic/leaked dishes.',
    '4 = Good & usable, minor omissions or slightly generic variants.',
    '3 = Partially relevant but includes noticeably weak/off-target suggestions or misses key aliases/modifiers.',
    '2 = Mostly off-target or confused dish/vibe.',
    '1 = Nonsensical, wrong craving (e.g. spicy noodle soups for "stinky"), or invalid output.',
    '',
    'Return ONLY JSON: {"score": 1-5, "reason": "max 20 words"}',
  ].join('\n');

  try {
    assertWithinBedrockBudget();
    const res = await sendWithThrottleRetry(
      () =>
        bedrock.send(
          new ConverseCommand({
            modelId: judgeModelId,
            messages: [{ role: 'user', content: [{ text: prompt }] }],
            inferenceConfig: { maxTokens: 150, temperature: 0 },
          }),
        ),
      5,
    );
    recordBedrockUsage(
      judgeModelId,
      res.usage?.inputTokens ?? 0,
      res.usage?.outputTokens ?? 0,
    );
    const text = (res.output?.message?.content ?? [])
      .map((b) => ('text' in b && b.text ? b.text : ''))
      .join('\n');
    const parsed = extractJsonFromText<JudgeVerdict>(text);
    if (parsed && typeof parsed.score === 'number') {
      return {
        score: Math.max(1, Math.min(5, Math.round(parsed.score))),
        reason: String(parsed.reason ?? '').slice(0, 160),
      };
    }
  } catch (err) {
    if (err instanceof BedrockBudgetExceededError) throw err;
    // fallback below
  }
  return { score: 0, reason: 'Judge unavailable' };
}

interface Layer1CaseResult {
  caseId: string;
  query: string;
  category: Layer1EvalCase['category'];
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  validJson: boolean;
  queryTypeCorrect: boolean;
  expectedHintHit: boolean;
  promptLeaked: boolean;
  leakedTerms: string[];
  modifierOk: boolean;
  judgeScore: number;
  judgeReason: string;
  actualQueryType: string | null;
  canonicalName: string | null;
  suggestedDishes: string[];
  variantsSample: string[];
  error?: string;
}

function scoreLayer1Deterministic(
  testCase: Layer1EvalCase,
  parsed: Partial<DishExpansion> | null,
): {
  validJson: boolean;
  queryTypeCorrect: boolean;
  expectedHintHit: boolean;
  promptLeaked: boolean;
  leakedTerms: string[];
  modifierOk: boolean;
} {
  if (!parsed || !parsed.canonicalName) {
    return {
      validJson: false,
      queryTypeCorrect: false,
      expectedHintHit: false,
      promptLeaked: false,
      leakedTerms: [],
      modifierOk: false,
    };
  }

  const queryTypeCorrect = parsed.queryType === testCase.expectedQueryType;

  const rawBag = [
    parsed.canonicalName ?? '',
    parsed.inferredCuisine ?? '',
    ...(parsed.suggestedDishes ?? []),
    ...(parsed.variants ?? []),
  ].join(' | ');
  const normBag = normalizeText(rawBag);

  const expectedHintHit = testCase.expectedHints.some((hint) => {
    const normHint = normalizeText(hint);
    return normHint ? normBag.includes(normHint) : rawBag.includes(hint);
  });

  const leakedTerms: string[] = [];
  for (const bad of testCase.forbiddenHits ?? []) {
    const normBad = normalizeText(bad);
    if (normBad && normBag.includes(normBad)) {
      leakedTerms.push(bad);
    }
  }

  let modifierOk = true;
  if (testCase.expectedModifier) {
    const modBag = normalizeText((parsed.modifiers ?? []).join(' '));
    modifierOk = modBag.includes(normalizeText(testCase.expectedModifier));
  }
  if (testCase.expectOpenLate) {
    modifierOk = modifierOk && Boolean(parsed.openLateRequested);
  }

  return {
    validJson: true,
    queryTypeCorrect,
    expectedHintHit,
    promptLeaked: leakedTerms.length > 0,
    leakedTerms,
    modifierOk,
  };
}

interface ModelLayer1Summary {
  modelKey: string;
  modelLabel: string;
  modelId: string;
  totalCases: number;
  validJsonPct: number;
  queryTypeAccPct: number;
  hintHitPct: number;
  promptLeakCount: number;
  vibeLeakCount: number;
  modifierAccPct: number;
  avgJudgeScore: number;
  vibeAvgJudgeScore: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cases: Layer1CaseResult[];
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function summarizeLayer1(
  modelKey: string,
  modelLabel: string,
  modelId: string,
  cases: Layer1CaseResult[],
): ModelLayer1Summary {
  const n = cases.length || 1;
  const latencies = cases.map((c) => c.latencyMs);
  const vibeCases = cases.filter((c) => c.category === 'vibe');
  const judged = cases.filter((c) => c.judgeScore > 0);
  const vibeJudged = vibeCases.filter((c) => c.judgeScore > 0);

  return {
    modelKey,
    modelLabel,
    modelId,
    totalCases: cases.length,
    validJsonPct: Math.round((cases.filter((c) => c.validJson).length / n) * 100),
    queryTypeAccPct: Math.round(
      (cases.filter((c) => c.queryTypeCorrect).length / n) * 100,
    ),
    hintHitPct: Math.round(
      (cases.filter((c) => c.expectedHintHit).length / n) * 100,
    ),
    promptLeakCount: cases.filter((c) => c.promptLeaked).length,
    vibeLeakCount: vibeCases.filter((c) => c.promptLeaked).length,
    modifierAccPct: Math.round(
      (cases.filter((c) => c.modifierOk).length / n) * 100,
    ),
    avgJudgeScore: judged.length
      ? Number(
          (
            judged.reduce((acc, c) => acc + c.judgeScore, 0) / judged.length
          ).toFixed(2),
        )
      : 0,
    vibeAvgJudgeScore: vibeJudged.length
      ? Number(
          (
            vibeJudged.reduce((acc, c) => acc + c.judgeScore, 0) /
            vibeJudged.length
          ).toFixed(2),
        )
      : 0,
    avgLatencyMs: Math.round(
      latencies.reduce((acc, v) => acc + v, 0) / n,
    ),
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    totalInputTokens: cases.reduce((acc, c) => acc + c.inputTokens, 0),
    totalOutputTokens: cases.reduce((acc, c) => acc + c.outputTokens, 0),
    cases,
  };
}

async function runLayer1(
  accessibleSpecs: CandidateModelSpec[],
  judgeModelId: string | null,
): Promise<ModelLayer1Summary[]> {
  const summaries: ModelLayer1Summary[] = [];

  // 1. Evaluate current production expandDishQuery() (curated dict + Nova Micro)
  console.log('\n[Layer 1] Running current production expandDishQuery()...');
  const prodCache = new DishCacheDb(':memory:', 60_000);
  const prodResults: Layer1CaseResult[] = [];
  for (const tc of LAYER1_CASES) {
    const t0 = Date.now();
    const { expansion } = await expandDishQuery(tc.query, prodCache, {
      skipLlm: false,
    });
    const latencyMs = Date.now() - t0;
    const det = scoreLayer1Deterministic(tc, expansion);
    const verdict = judgeModelId
      ? await judgeExpansion(judgeModelId, tc, expansion)
      : { score: 0, reason: 'No judge' };
    prodResults.push({
      caseId: tc.id,
      query: tc.query,
      category: tc.category,
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
      ...det,
      judgeScore: verdict.score,
      judgeReason: verdict.reason,
      actualQueryType: expansion.queryType,
      canonicalName: expansion.canonicalName,
      suggestedDishes: expansion.suggestedDishes ?? [],
      variantsSample: (expansion.variants ?? []).slice(0, 6),
    });
  }
  prodCache.close();
  summaries.push(
    summarizeLayer1(
      'current-pipeline',
      'Production Pipeline (Dict + Haiku 4.5 → Nova 2 Lite)',
      `dict + ${config.bedrockExpandModelId}`,
      prodResults,
    ),
  );

  // 2. Compare each accessible Bedrock model directly on the current prompt
  for (const spec of accessibleSpecs) {
    console.log(`[Layer 1] Benchmarking ${spec.label} (${spec.modelId})...`);
    const caseResults: Layer1CaseResult[] = [];

    // Bounded concurrency of 4 per model to avoid Bedrock throttling
    let cursor = 0;
    const ordered = new Array<Layer1CaseResult>(LAYER1_CASES.length);
    async function worker() {
      while (cursor < LAYER1_CASES.length) {
        const idx = cursor++;
        const tc = LAYER1_CASES[idx];
        const inv = await invokeModelForExpansion(spec, tc.query);
        const det = scoreLayer1Deterministic(tc, inv.parsed);
        const verdict = judgeModelId
          ? await judgeExpansion(judgeModelId, tc, inv.parsed)
          : { score: 0, reason: 'No judge' };
        ordered[idx] = {
          caseId: tc.id,
          query: tc.query,
          category: tc.category,
          latencyMs: inv.latencyMs,
          inputTokens: inv.inputTokens,
          outputTokens: inv.outputTokens,
          ...det,
          judgeScore: verdict.score,
          judgeReason: verdict.reason,
          actualQueryType: inv.parsed?.queryType ?? null,
          canonicalName: inv.parsed?.canonicalName ?? null,
          suggestedDishes: inv.parsed?.suggestedDishes ?? [],
          variantsSample: (inv.parsed?.variants ?? []).slice(0, 6),
          error: inv.error,
        };
      }
    }
    const concurrency = spec.modelId.includes('anthropic') ? 1 : 4;
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    caseResults.push(...ordered);

    summaries.push(
      summarizeLayer1(spec.key, spec.label, spec.modelId, caseResults),
    );
  }

  return summaries;
}

interface Layer2AnchorResult {
  anchorId: string;
  query: string;
  locationLabel: string;
  requestedRadiusMiles: number;
  effectiveRadiusMiles: number;
  widened: boolean;
  timedOut: boolean;
  totalLatencyMs: number;
  timeToFirstVerifiedMs: number | null;
  expansion: {
    queryType: string;
    canonicalName: string;
    suggestedDishes: string[];
  } | null;
  stats: SearchStats | null;
  verifiedCount: number;
  confirmedCount: number;
  mentionedCount: number;
  similarCount: number;
  cuisineOnlyCount: number;
  nonMapsCitationPct: number;
  reachableCitationPct: number | null;
  falsePositiveHits: Array<{ restaurant: string; item: string; trap: string }>;
  sampleVerified: Array<{
    name: string;
    distanceMiles: number;
    tier: string;
    matchedItemName: string | null;
    price: string | null;
    sourceType: string;
    sourceUrl: string | null;
  }>;
  error?: string;
}

async function checkUrlReachable(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DishMapEval/1.0)' },
    });
    clearTimeout(timer);
    if (res.ok || res.status === 405 || res.status === 403) return true;
    return false;
  } catch {
    return false;
  }
}

async function runLayer2(): Promise<Layer2AnchorResult[]> {
  if (!config.googlePlacesApiKey) {
    console.warn('[Layer 2] Skipping: GOOGLE_PLACES_API_KEY / GOOGLE_PLACES_RAW_KEY not set.');
    return [];
  }

  const ANCHOR_TIMEOUT_MS = 45_000;
  const results: Layer2AnchorResult[] = [];
  for (const anchor of LAYER2_ANCHORS) {
    console.log(
      `\n[Layer 2] Running live E2E anchor: "${anchor.query}" near ${anchor.locationLabel} (${anchor.radiusMiles} mi)...`,
    );
    const cache = new DishCacheDb(':memory:', 60_000);
    const t0 = Date.now();
    let timeToFirstVerifiedMs: number | null = null;
    let expansion: DishExpansion | null = null;
    let doneStats: SearchStats | null = null;
    let effectiveRadiusMiles = anchor.radiusMiles;
    let widened = false;
    let timedOut = false;
    let aborted = false;
    let streamError: string | undefined;
    const restaurants: VerifiedRestaurant[] = [];

    const anchorAbort = new AbortController();
    let selectedDishes: string[] | undefined;

    // Exercise the real two-step vibe picker when Stage 1 classifies as a vibe
    const preExpand = await expandDishQuery(anchor.query, cache, {
      skipLlm: false,
      skipCache: true,
      signal: anchorAbort.signal,
    });
    if (
      preExpand.expansion.queryType === 'vibe' &&
      (preExpand.expansion.suggestedDishes?.length ?? 0) > 0
    ) {
      selectedDishes = preExpand.expansion.suggestedDishes!.slice(0, 2);
      console.log(
        `  [Layer 2] Two-step vibe picker suggested: [${preExpand.expansion.suggestedDishes!.join(', ')}] → selected [${selectedDishes.join(', ')}]`,
      );
    }

    const streamPromise = runDishSearchStream(
      {
        query: anchor.query,
        dishes: selectedDishes,
        lat: anchor.lat,
        lng: anchor.lng,
        radiusMiles: anchor.radiusMiles,
        refresh: true,
        offset: 0,
        forceMock: false,
      },
      cache,
      (ev: SearchSSEEvent) => {
        if (aborted) return;
        if (ev.type === 'expansion') {
          expansion = ev.expansion;
        } else if (ev.type === 'widened') {
          widened = true;
          effectiveRadiusMiles = ev.toMiles;
        } else if (ev.type === 'restaurant') {
          restaurants.push(ev.restaurant);
          if (
            timeToFirstVerifiedMs === null &&
            (ev.restaurant.evidence.tier === 'confirmed_menu' ||
              ev.restaurant.evidence.tier === 'mentioned')
          ) {
            timeToFirstVerifiedMs = Date.now() - t0;
          }
        } else if (ev.type === 'done') {
          doneStats = ev.stats;
          effectiveRadiusMiles = ev.effectiveRadiusMiles;
          widened = ev.widened;
        } else if (ev.type === 'error') {
          streamError = ev.message;
        }
      },
      () => aborted,
      anchorAbort.signal,
    );

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutTimer = setTimeout(() => resolve('timeout'), ANCHOR_TIMEOUT_MS);
    });

    try {
      const winner = await Promise.race([
        streamPromise.then(() => 'done' as const),
        timeoutPromise,
      ]);
      if (winner === 'timeout') {
        timedOut = true;
        aborted = true;
        anchorAbort.abort();
        streamError = `Timed out after ${ANCHOR_TIMEOUT_MS / 1000}s (hung downstream call; captured ${restaurants.length} streamed items)`;
        console.warn(`[Layer 2] ${anchor.id} ${streamError}`);
      }
    } catch (err) {
      streamError = (err as Error).message;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (!timedOut) {
        cache.close();
      }
    }

    const totalLatencyMs = Date.now() - t0;
    const verified = restaurants.filter(
      (r) =>
        r.evidence.tier === 'confirmed_menu' || r.evidence.tier === 'mentioned',
    );
    const confirmed = verified.filter((r) => r.evidence.tier === 'confirmed_menu');
    const mentioned = verified.filter((r) => r.evidence.tier === 'mentioned');
    const similar = restaurants.filter((r) => r.evidence.tier === 'similar_dish');
    const cuisineOnly = restaurants.filter(
      (r) => r.evidence.tier === 'cuisine_only',
    );

    const nonMapsUrls = verified
      .map((r) => r.evidence.sourceUrl)
      .filter(
        (u): u is string =>
          Boolean(u) && !u!.includes('google.com/maps') && !u!.includes('maps.google.com'),
      );

    let reachableCitationPct: number | null = null;
    if (nonMapsUrls.length > 0) {
      const checks = await Promise.all(
        nonMapsUrls.slice(0, 6).map((u) => checkUrlReachable(u)),
      );
      reachableCitationPct = Math.round(
        (checks.filter(Boolean).length / checks.length) * 100,
      );
    }

    const falsePositiveHits: Array<{
      restaurant: string;
      item: string;
      trap: string;
    }> = [];
    for (const r of verified) {
      const hay = normalizeText(
        `${r.evidence.matchedItemName ?? ''} ${r.evidence.snippet ?? ''}`,
      );
      for (const trap of anchor.falsePositiveTraps) {
        if (hay.includes(normalizeText(trap))) {
          falsePositiveHits.push({
            restaurant: r.name,
            item: r.evidence.matchedItemName ?? '(none)',
            trap,
          });
          break;
        }
      }
    }

    const exp = expansion as DishExpansion | null;
    results.push({
      anchorId: anchor.id,
      query: anchor.query,
      locationLabel: anchor.locationLabel,
      requestedRadiusMiles: anchor.radiusMiles,
      effectiveRadiusMiles,
      widened,
      timedOut,
      totalLatencyMs,
      timeToFirstVerifiedMs,
      expansion: exp
        ? {
            queryType: exp.queryType,
            canonicalName: exp.canonicalName,
            suggestedDishes: exp.suggestedDishes ?? [],
          }
        : null,
      stats: doneStats,
      verifiedCount: verified.length,
      confirmedCount: confirmed.length,
      mentionedCount: mentioned.length,
      similarCount: similar.length,
      cuisineOnlyCount: cuisineOnly.length,
      nonMapsCitationPct: verified.length
        ? Math.round((nonMapsUrls.length / verified.length) * 100)
        : 0,
      reachableCitationPct,
      falsePositiveHits,
      sampleVerified: verified.slice(0, 6).map((r) => ({
        name: r.name,
        distanceMiles: r.distanceMiles,
        tier: r.evidence.tier,
        matchedItemName: r.evidence.matchedItemName,
        price: r.evidence.price,
        sourceType: r.evidence.sourceType,
        sourceUrl: r.evidence.sourceUrl,
      })),
      error: streamError,
    });
  }

  return results;
}

function buildMarkdownReport(params: {
  label: string;
  timestamp: string;
  judgeModelId: string | null;
  probes: ProbeResult[];
  layer1: ModelLayer1Summary[];
  layer2: Layer2AnchorResult[];
}): string {
  const lines: string[] = [];
  lines.push(`# DishMap Eval Scorecard — ${params.label}`);
  lines.push(`- **Timestamp:** ${params.timestamp}`);
  lines.push(`- **AWS Region:** \`${config.awsRegion}\``);
  lines.push(`- **Judge Model:** \`${params.judgeModelId ?? 'none'}\``);
  lines.push('');

  lines.push('## 1. Bedrock Model Access Probe');
  lines.push('| Model | Model ID | Status | Ping | Notes |');
  lines.push('| :--- | :--- | :--- | ---: | :--- |');
  for (const p of params.probes) {
    lines.push(
      `| ${p.spec.label} | \`${p.spec.modelId}\` | ${p.accessible ? 'OK' : 'Denied/Unavailable'} | ${p.latencyMs}ms | ${p.error ? p.error.replace(/\|/g, '/') : 'Ready'} |`,
    );
  }
  lines.push('');

  if (params.layer1.length > 0) {
    lines.push('## 2. Layer 1 — Query & Vibe Expansion Benchmark (18 Cases)');
    lines.push(
      '| Model | Valid JSON | Type Acc | Hint Hit | Prompt Leaks (Vibes) | Mod Acc | Judge Avg (All) | Judge Avg (Vibes) | Avg / p95 Latency | Tokens (in/out) |',
    );
    lines.push(
      '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const s of params.layer1) {
      lines.push(
        `| ${s.modelLabel} | ${s.validJsonPct}% | ${s.queryTypeAccPct}% | ${s.hintHitPct}% | ${s.promptLeakCount} (${s.vibeLeakCount}) | ${s.modifierAccPct}% | ${s.avgJudgeScore}/5 | ${s.vibeAvgJudgeScore}/5 | ${s.avgLatencyMs}ms / ${s.p95LatencyMs}ms | ${s.totalInputTokens}/${s.totalOutputTokens} |`,
      );
    }
    lines.push('');

    // Spotlight on "i want something stinky" across every model
    lines.push('### Spotlight: `"i want something stinky"` Across Models');
    lines.push('| Model | Type | Canonical | Suggested Dishes | Leaked? | Judge | Latency |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | ---: | ---: |');
    for (const s of params.layer1) {
      const c = s.cases.find((x) => x.caseId === 'vibe-stinky');
      if (!c) continue;
      lines.push(
        `| ${s.modelLabel} | ${c.actualQueryType ?? '-'} | ${c.canonicalName ?? '-'} | ${c.suggestedDishes.join(', ') || '(none)'} | ${c.promptLeaked ? `YES (${c.leakedTerms.join(', ')})` : 'No'} | ${c.judgeScore}/5 | ${c.latencyMs}ms |`,
      );
    }
    lines.push('');

    // Any leaks or low-scoring cases (<4) on current-pipeline
    const prod = params.layer1.find((s) => s.modelKey === 'current-pipeline');
    if (prod) {
      const weak = prod.cases.filter((c) => c.promptLeaked || c.judgeScore <= 3 || !c.queryTypeCorrect);
      if (weak.length > 0) {
        lines.push('### Current Pipeline Weak/Failed Layer 1 Cases');
        for (const c of weak) {
          lines.push(
            `- **\`${c.query}\`** (${c.category}): type=\`${c.actualQueryType}\`, suggested=[${c.suggestedDishes.join(', ')}], leak=${c.promptLeaked ? c.leakedTerms.join(', ') : 'no'}, judge=${c.judgeScore}/5 (${c.judgeReason})`,
          );
        }
        lines.push('');
      }
    }
  }

  if (params.layer2.length > 0) {
    lines.push('## 3. Layer 2 — Live End-to-End Verification Anchors');
    lines.push(
      '| Anchor | Query | Status | Radius (Req→Eff) | Verified (Menu/Ment) | Similar / Unver | Non-Maps Citations | Reachable | FP Traps | Total / TTFV | API Calls (Places/Bedrock) |',
    );
    lines.push(
      '| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const r of params.layer2) {
      const statusStr = r.timedOut ? 'TIMED OUT' : r.error ? 'ERROR' : 'OK';
      lines.push(
        `| ${r.anchorId} | \`${r.query}\` | ${statusStr} | ${r.requestedRadiusMiles}→${r.effectiveRadiusMiles} mi | ${r.verifiedCount} (${r.confirmedCount}/${r.mentionedCount}) | ${r.similarCount} / ${r.cuisineOnlyCount} | ${r.nonMapsCitationPct}% | ${r.reachableCitationPct === null ? 'n/a' : `${r.reachableCitationPct}%`} | ${r.falsePositiveHits.length} | ${(r.totalLatencyMs / 1000).toFixed(1)}s / ${r.timeToFirstVerifiedMs === null ? 'n/a' : `${(r.timeToFirstVerifiedMs / 1000).toFixed(1)}s`} | ${r.stats?.placesApiCalls ?? 'n/a'} / ${r.stats?.bedrockCalls ?? 'n/a'} |`,
      );
    }
    lines.push('');

    for (const r of params.layer2) {
      lines.push(`### ${r.anchorId}: \`${r.query}\` (${r.locationLabel})`);
      if (r.expansion) {
        lines.push(
          `- **Expansion:** \`${r.expansion.queryType}\` → **${r.expansion.canonicalName}**${r.expansion.suggestedDishes.length ? ` (${r.expansion.suggestedDishes.join(', ')})` : ''}`,
        );
      }
      if (r.error) lines.push(`- **Error:** ${r.error}`);
      if (r.falsePositiveHits.length > 0) {
        lines.push(
          `- **False-positive traps hit:** ${r.falsePositiveHits.map((f) => `${f.restaurant} ("${f.item}", trap=${f.trap})`).join('; ')}`,
        );
      }
      if (r.sampleVerified.length > 0) {
        for (const v of r.sampleVerified) {
          lines.push(
            `  - [${v.tier}] **${v.name}** (${v.distanceMiles} mi) — ${v.matchedItemName ?? '(unnamed)'}${v.price ? ` (${v.price})` : ''} via \`${v.sourceType}\``,
          );
        }
      } else {
        lines.push('  - *(no verified restaurants returned)*');
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function buildLayer1EvalRunRecord(params: {
  label: string;
  timestamp: string;
  summary: ModelLayer1Summary;
  estimatedCostUsd: number;
}): EvalRunRecord {
  const { gitSha, gitBranch } = resolveGitInfo(config.repoRoot);
  const cases: EvalCaseRecord[] = params.summary.cases.map((c) => {
    const failures: string[] = [];
    if (!c.validJson) failures.push('Invalid JSON');
    if (!c.queryTypeCorrect) failures.push(`Expected queryType mismatch (got ${c.actualQueryType})`);
    if (c.promptLeaked) failures.push(`Prompt leak: ${c.leakedTerms.join(', ')}`);
    if (c.judgeScore > 0 && c.judgeScore < 4) failures.push(`Low judge score ${c.judgeScore}/5 (${c.judgeReason})`);
    return {
      id: c.caseId,
      query: c.query,
      category: c.category,
      passed: failures.length === 0,
      metrics: {
        validJson: c.validJson ? 1 : 0,
        queryTypeCorrect: c.queryTypeCorrect ? 1 : 0,
        promptLeaked: c.promptLeaked ? 1 : 0,
        judgeScore: c.judgeScore,
        latencyMs: c.latencyMs,
      },
      failures: failures.length > 0 ? failures : undefined,
    };
  });

  return {
    schemaVersion: 1,
    suite: 'layer1-expander',
    label: params.label,
    timestamp: params.timestamp,
    gitSha,
    gitBranch,
    mode: 'live',
    metrics: {
      validJsonPct: params.summary.validJsonPct,
      queryTypeAccPct: params.summary.queryTypeAccPct,
      hintHitPct: params.summary.hintHitPct,
      promptLeakCount: params.summary.promptLeakCount,
      vibePromptLeaks: params.summary.vibeLeakCount,
      modifierAccPct: params.summary.modifierAccPct,
      judgeAvg: params.summary.avgJudgeScore,
      vibeJudgeAvg: params.summary.vibeAvgJudgeScore,
      avgLatencyMs: params.summary.avgLatencyMs,
      p95LatencyMs: params.summary.p95LatencyMs,
    },
    estimatedCostUsd: Math.round(params.estimatedCostUsd * 1_000_000) / 1_000_000,
    passed: true,
    failures: [],
    warnings: [],
    cases,
  };
}

function readCliFlagValue(args: string[], flag: string): string | null {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const probeOnly = args.includes('--probe-only');
  const layer1Only = args.includes('--layer1-only');
  const layer2Only = args.includes('--layer2-only');
  const currentOnly = args.includes('--current-only');
  const strict = args.includes('--strict');
  const stepSummary = args.includes('--step-summary');
  const labelArg = readCliFlagValue(args, '--label') ?? (currentOnly ? 'layer1-current' : 'baseline');
  const modelsArg = readCliFlagValue(args, '--models')
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const maxBudgetRaw = readCliFlagValue(args, '--max-budget-usd');
  const maxBudgetUsd =
    maxBudgetRaw !== null && Number.isFinite(Number(maxBudgetRaw))
      ? Number(maxBudgetRaw)
      : undefined;
  const compareBaselinePath = readCliFlagValue(args, '--compare-baseline');
  const compareHistoryPath = readCliFlagValue(args, '--compare-history');
  const updateBaselinePath = readCliFlagValue(args, '--update-baseline');
  const appendHistoryPath = readCliFlagValue(args, '--append-history');

  let probes: ProbeResult[] = [];
  let accessibleSpecs: CandidateModelSpec[] = [];

  if (!currentOnly) {
    console.log(`[eval] Probing ${CANDIDATE_MODELS.length} Bedrock models in ${config.awsRegion}...`);
    probes = await probeModels();
    for (const p of probes) {
      console.log(
        `  ${p.accessible ? 'OK  ' : 'SKIP'} | ${p.spec.label.padEnd(22)} | ${p.spec.modelId.padEnd(44)} | ${p.latencyMs}ms${p.error ? ` | ${p.error}` : ''}`,
      );
    }

    if (probeOnly) return;

    accessibleSpecs = probes.filter((p) => p.accessible).map((p) => p.spec);
    if (modelsArg && modelsArg.length > 0) {
      accessibleSpecs = accessibleSpecs.filter(
        (s) => modelsArg.includes(s.key) || modelsArg.includes(s.modelId),
      );
    }
  } else {
    console.log('[eval] --current-only enabled: skipping candidate model sweep, running current-pipeline only.');
  }

  const { result: evalOutputs, usage } = await runWithBedrockUsageScope(
    async () => {
      const judgeModelId = await pickJudgeModel();
      console.log(`[eval] Judge model selected: ${judgeModelId ?? 'none'}`);

      const layer1 = layer2Only ? [] : await runLayer1(accessibleSpecs, judgeModelId);
      const layer2 = layer1Only || currentOnly ? [] : await runLayer2();
      return { judgeModelId, layer1, layer2 };
    },
    { maxBudgetUsd },
  );

  const { judgeModelId, layer1, layer2 } = evalOutputs;
  const isoTimestamp = new Date().toISOString();
  const fileTimestamp = isoTimestamp.replace(/[:.]/g, '-');
  const outDir = path.join(config.repoRoot, 'eval-results');
  fs.mkdirSync(outDir, { recursive: true });

  const prodSummary = layer1.find((s) => s.modelKey === 'current-pipeline');
  let layer1Record: EvalRunRecord | null = null;
  let comparisonMd = '';
  if (prodSummary) {
    layer1Record = buildLayer1EvalRunRecord({
      label: labelArg,
      timestamp: isoTimestamp,
      summary: prodSummary,
      estimatedCostUsd: usage.estimatedCostUsd,
    });
    const baseline = resolveBaselineRecord({
      suite: 'layer1-expander',
      compareBaselinePath,
      compareHistoryPath,
    });
    const comparison = compareAgainstBaseline(layer1Record, baseline);
    layer1Record.passed = comparison.passed;
    layer1Record.failures = comparison.failures;
    layer1Record.warnings = comparison.warnings;
    comparisonMd = formatComparisonMarkdown(layer1Record, comparison);

    if (updateBaselinePath) {
      saveBaselineRecord(updateBaselinePath, layer1Record);
    }
    if (appendHistoryPath) {
      appendHistoryJsonl(appendHistoryPath, layer1Record);
    }
    if (stepSummary) {
      appendGithubStepSummary(comparisonMd);
    }
  }

  const jsonPath = path.join(outDir, `${labelArg}-${fileTimestamp}.json`);
  const mdPath = path.join(outDir, `${labelArg}-${fileTimestamp}.md`);

  const payload = {
    label: labelArg,
    timestamp: isoTimestamp,
    awsRegion: config.awsRegion,
    judgeModelId,
    estimatedCostUsd: usage.estimatedCostUsd,
    probes,
    layer1,
    layer2,
    record: layer1Record,
  };
  let markdown = buildMarkdownReport({
    label: labelArg,
    timestamp: isoTimestamp,
    judgeModelId,
    probes,
    layer1,
    layer2,
  });
  if (comparisonMd) {
    markdown = `${markdown}\n${comparisonMd}`;
  }

  fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.writeFileSync(mdPath, markdown, 'utf8');

  console.log('\n' + '='.repeat(80));
  console.log(markdown);
  console.log('='.repeat(80));
  console.log(`[eval] Estimated Bedrock cost: $${usage.estimatedCostUsd.toFixed(4)}`);
  console.log(`[eval] Saved JSON: ${jsonPath}`);
  console.log(`[eval] Saved Markdown: ${mdPath}`);

  if (strict && layer1Record && !layer1Record.passed) {
    console.error(
      `[eval] STRICT FAILURE:\n${layer1Record.failures.map((f) => `  - ${f}`).join('\n')}`,
    );
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('[eval] Fatal error:', err);
  process.exit(1);
});
