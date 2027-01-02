import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { areSamePhysicalVenue } from '../../../shared/cardFormat.js';
import type {
  DishExpansion,
  SearchSSEEvent,
  SearchStats,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import { config } from '../config.js';
import { DishCacheDb } from '../db/cache.js';
import type { GroundedBatchResult } from '../services/bedrock.js';
import {
  finalizeGroundedEvidence,
  type FinalizedGroundedMatch,
} from '../services/dishMatcher.js';
import {
  computeL2NormInt8,
  LocalMenuIndex,
} from '../services/localMenuIndex.js';
import type { HydratorFetchFn } from '../services/placesHydrator.js';
import { runDishSearchStream } from '../services/searchEngine.js';
import { verifyCandidateWave } from '../services/verifier.js';
import { normalizeText } from '../utils/text.js';
import {
  compareAgainstBaseline,
  formatComparisonMarkdown,
  resolveBaselineRecord,
  saveBaselineRecord,
  type BaselineComparisonResult,
} from './compare.js';
import {
  buildFixtureQueryVector,
  createFixtureMenuIndexDb,
  createFixtureStageBClassifier,
} from './runTier0Eval.js';
import {
  SEARCH_ENGINE_EVAL_CASES,
  type ReplayGroundingOutcome,
  type ReplayHydrationStub,
  type SearchEngineEvalCase,
  type SearchEngineEvalCategory,
} from './searchEngineDataset.js';
import {
  appendGithubStepSummary,
  appendHistoryJsonl,
  resolveGitInfo,
  type EvalCaseRecord,
  type EvalRunRecord,
} from './types.js';

export interface SearchEngineCaseEvalResult {
  caseId: string;
  query: string;
  category: SearchEngineEvalCategory;
  passed: boolean;
  failures: string[];
  widened: boolean;
  effectiveRadiusMiles: number;
  searchSource: string | null;
  queryType: string | null;
  confirmedNames: string[];
  mentionedNames: string[];
  similarNames: string[];
  duplicateVenueCount: number;
  uncitedConfirmedCount: number;
  falsePositiveLeakCount: number;
  nonFoodLeakCount: number;
  placesApiCalls: number;
  bedrockCalls: number;
  latencyMs: number;
}

export interface SearchEngineEvalSummary {
  totalCases: number;
  passedCases: number;
  casePassRatePct: number;
  falsePositiveLeakCount: number;
  uncitedConfirmedCount: number;
  duplicateVenueCount: number;
  nonFoodLeakCount: number;
  nonFoodAccuracyPct: number;
  wideningAccuracyPct: number;
  keepAndBackfillAccuracyPct: number;
  groundingAccuracyPct: number;
}

function buildReplayHydratorFetch(
  stubs: Record<string, ReplayHydrationStub>,
): HydratorFetchFn {
  const entries = Object.entries(stubs).map(([substr, stub]) => ({
    substr: normalizeText(substr),
    stub,
  }));
  const byPlaceId = new Map<string, { name: string; stub: ReplayHydrationStub }>();

  return async (input: string, init?: RequestInit): Promise<Response> => {
    if (input.includes('places:searchText')) {
      const body = init?.body ? JSON.parse(String(init.body)) as { textQuery?: string } : {};
      const normQuery = normalizeText(body.textQuery ?? '');
      const hit = entries.find((e) => normQuery.includes(e.substr));
      if (!hit) {
        return new Response(JSON.stringify({ places: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      byPlaceId.set(hit.stub.googlePlaceId, {
        name: body.textQuery ?? hit.substr,
        stub: hit.stub,
      });
      return new Response(
        JSON.stringify({ places: [{ id: hit.stub.googlePlaceId }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const detailsMatch = input.match(/\/places\/([^/?]+)/);
    const placeId = detailsMatch ? decodeURIComponent(detailsMatch[1]) : '';
    const record = byPlaceId.get(placeId);
    if (!record) {
      return new Response(JSON.stringify({ error: { message: 'Not found' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const payload = {
      id: record.stub.googlePlaceId,
      displayName: { text: record.stub.displayName },
      formattedAddress: record.stub.formattedAddress,
      location: { latitude: record.stub.lat, longitude: record.stub.lng },
      rating: record.stub.rating ?? 4.5,
      userRatingCount: record.stub.ratingCount ?? 250,
      businessStatus: record.stub.businessStatus,
      websiteUri: record.stub.websiteUri ?? 'https://example.com/menu',
      googleMapsUri: `https://maps.google.com/?cid=${record.stub.googlePlaceId}`,
      primaryTypeDisplayName: { text: 'Restaurant' },
      utcOffsetMinutes: -480,
    };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

function buildReplayGroundingBatchFn(
  outcomes: Record<string, ReplayGroundingOutcome>,
) {
  return async (params: {
    candidates: Array<{ placeId: string; name: string; city: string; address: string }>;
    canonicalDish: string;
    rawQuery?: string;
    variants: string[];
    modifiers: string[];
    relatedCousins: string[];
    isVibe?: boolean;
    isCuisine?: boolean;
  }): Promise<GroundedBatchResult> => {
    const matches = new Map<string, FinalizedGroundedMatch>();
    const respondedPlaceIds = new Set<string>();

    for (const c of params.candidates) {
      const outcome = outcomes[c.placeId];
      if (outcome?.omitFromResponse) {
        continue;
      }
      respondedPlaceIds.add(c.placeId);

      if (outcome?.rawBypassMatch) {
        matches.set(c.placeId, {
          placeId: c.placeId,
          ...outcome.rawBypassMatch,
        });
        continue;
      }

      if (outcome?.rawItem) {
        const finalized = finalizeGroundedEvidence({
          item: outcome.rawItem,
          candidateName: c.name,
          variants: params.variants,
          relatedCousins: params.relatedCousins,
          citations: outcome.citations ?? [],
          rawQuery: params.rawQuery,
          canonicalQueryName: params.canonicalDish,
          modifiers: params.modifiers,
          isVibe: params.isVibe,
          isCuisine: params.isCuisine,
        });
        matches.set(c.placeId, finalized);
      }
    }

    return {
      matches,
      respondedPlaceIds,
      succeeded: true,
    };
  };
}

async function runSingleStreamPass(params: {
  tc: SearchEngineEvalCase;
  cache: DishCacheDb;
  localIndex: LocalMenuIndex | null;
  groundingMap: Record<string, ReplayGroundingOutcome>;
}) {
  const { tc, cache, localIndex, groundingMap } = params;
  const events: SearchSSEEvent[] = [];
  const emitted: VerifiedRestaurant[] = [];
  let expansion: DishExpansion | null = null;
  let searchSource: string | null = null;
  let doneEvent: Extract<SearchSSEEvent, { type: 'done' }> | null = null;
  let errorMessage: string | null = null;

  const hasHydrationStubs =
    Boolean(tc.hydrationByNameSubstring) &&
    Object.keys(tc.hydrationByNameSubstring!).length > 0;

  await runDishSearchStream(
    {
      query: tc.request.query,
      lat: tc.request.lat,
      lng: tc.request.lng,
      radiusMiles: tc.request.radiusMiles,
      refresh: Boolean(tc.request.refresh),
      offset: 0,
      forceMock: false,
    },
    cache,
    (ev) => {
      events.push(ev);
      if (ev.type === 'expansion') {
        expansion = ev.expansion;
        searchSource = ev.searchSource ?? null;
      } else if (ev.type === 'restaurant') {
        emitted.push(ev.restaurant);
      } else if (ev.type === 'done') {
        doneEvent = ev;
      } else if (ev.type === 'error') {
        errorMessage = ev.message;
      }
    },
    () => false,
    undefined,
    {
      localIndex,
      hydrateOptions: hasHydrationStubs
        ? {
            apiKey: 'replay-places-key',
            skipNetwork: false,
            fetchImpl: buildReplayHydratorFetch(tc.hydrationByNameSubstring!),
          }
        : {
            skipNetwork: true,
          },
      expandDishFn: tc.expansion
        ? async () => ({
            expansion: tc.expansion!,
            usedBedrock: false,
            fromCache: false,
          })
        : undefined,
      discoverCandidatesFn: async ({ radiusMiles }) => {
        const candidates = tc.liveCandidates.filter(
          (c) => c.distanceMiles <= radiusMiles + 1e-6,
        );
        return {
          candidates,
          placesApiCalls: 1,
          fromPoolCache: false,
        };
      },
      verifyCandidateWaveFn: (waveOpts) =>
        verifyCandidateWave({
          ...waveOpts,
          fetchRestaurantMenuFn: async (url) => {
            const hit = tc.websiteMenus?.[url];
            if (!hit) {
              return null;
            }
            return {
              extractedText: hit.text,
              sourceUrl: hit.sourceUrl,
              sourceType: 'official_menu',
              scannedMedia: null,
            };
          },
          verifyGroundingBatchFn: buildReplayGroundingBatchFn(groundingMap),
          refineMenuSnippetFn: async () => ({ result: null, usedBedrock: false }),
        }),
    },
  );

  return {
    events,
    emitted,
    expansion: expansion as DishExpansion | null,
    searchSource,
    doneEvent: doneEvent as Extract<SearchSSEEvent, { type: 'done' }> | null,
    errorMessage,
  };
}

export async function evaluateSearchEngineCase(
  tc: SearchEngineEvalCase,
  fixtureIndex: LocalMenuIndex,
): Promise<SearchEngineCaseEvalResult> {
  const cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);
  const t0 = performance.now();
  try {
    const pass1 = await runSingleStreamPass({
      tc,
      cache,
      localIndex: tc.useLocalIndex ? fixtureIndex : null,
      groundingMap: tc.groundingByPlaceId ?? {},
    });
    const latencyMs = Math.round((performance.now() - t0) * 100) / 100;

    const failures: string[] = [];
    if (pass1.errorMessage) {
      failures.push(`Stream emitted error: ${pass1.errorMessage}`);
    }
    if (!pass1.doneEvent) {
      failures.push('Stream did not emit done event');
    }

    const doneStats: SearchStats | null = pass1.doneEvent?.stats ?? null;
    const effectiveRadiusMiles =
      pass1.doneEvent?.effectiveRadiusMiles ?? tc.request.radiusMiles;
    const widened = Boolean(pass1.doneEvent?.widened);
    const searchSource = doneStats?.searchSource ?? pass1.searchSource;
    const queryType = pass1.expansion?.queryType ?? null;

    // 1. Check duplicate venue emissions
    let duplicateVenueCount = 0;
    const seenPlaceIds = new Set<string>();
    const seenVenues: VerifiedRestaurant[] = [];
    for (const r of pass1.emitted) {
      const isDup =
        seenPlaceIds.has(r.placeId) ||
        seenVenues.some((v) => areSamePhysicalVenue(v, r));
      if (isDup) {
        duplicateVenueCount += 1;
        failures.push(`Duplicate venue emitted: "${r.name}" (${r.placeId})`);
      } else {
        seenPlaceIds.add(r.placeId);
        seenVenues.push(r);
      }
    }

    // 2. Check uncited confirmed_menu claims from live grounding
    let uncitedConfirmedCount = 0;
    for (const r of pass1.emitted) {
      if (
        r.evidence.tier === 'confirmed_menu' &&
        !r.placeId.startsWith('local:') &&
        !r.evidence.sourceUrl
      ) {
        uncitedConfirmedCount += 1;
        failures.push(`Uncited confirmed_menu claim emitted: "${r.name}"`);
      }
    }

    const confirmedNames = pass1.emitted
      .filter((r) => r.evidence.tier === 'confirmed_menu')
      .map((r) => r.name);
    const mentionedNames = pass1.emitted
      .filter((r) => r.evidence.tier === 'mentioned')
      .map((r) => r.name);
    const similarNames = pass1.emitted
      .filter((r) => r.evidence.tier === 'similar_dish')
      .map((r) => r.name);
    const emittedNames = pass1.emitted.map((r) => r.name);

    const exp = tc.expectations;
    if (exp.expectedQueryType && queryType !== exp.expectedQueryType) {
      failures.push(`Expected queryType="${exp.expectedQueryType}", got "${queryType}"`);
    }
    if (exp.expectedSearchSource && searchSource !== exp.expectedSearchSource) {
      failures.push(`Expected searchSource="${exp.expectedSearchSource}", got "${searchSource}"`);
    }
    if (widened !== exp.expectedWidened) {
      failures.push(`Expected widened=${exp.expectedWidened}, got ${widened}`);
    }
    if (effectiveRadiusMiles !== exp.expectedEffectiveRadiusMiles) {
      failures.push(
        `Expected effectiveRadiusMiles=${exp.expectedEffectiveRadiusMiles}, got ${effectiveRadiusMiles}`,
      );
    }

    const normSet = (items: string[]) => new Set(items.map((x) => normalizeText(x)));
    const confirmedSet = normSet(confirmedNames);
    const mentionedSet = normSet(mentionedNames);
    const similarSet = normSet(similarNames);
    const emittedSet = normSet(emittedNames);

    // Closed-world check on confirmed_menu: every expected name must be present AND no unexpected names!
    const expectedConfirmedSet = normSet(exp.expectedConfirmedNames);
    for (const name of exp.expectedConfirmedNames) {
      if (!confirmedSet.has(normalizeText(name))) {
        failures.push(`Missing expected confirmed_menu venue: "${name}"`);
      }
    }

    let falsePositiveLeakCount = 0;
    for (const name of confirmedNames) {
      if (!expectedConfirmedSet.has(normalizeText(name))) {
        falsePositiveLeakCount += 1;
        failures.push(`Unexpected confirmed_menu leak: "${name}"`);
      }
    }

    for (const name of exp.expectedMentionedNames ?? []) {
      if (!mentionedSet.has(normalizeText(name))) {
        failures.push(`Missing expected mentioned venue: "${name}"`);
      }
    }
    for (const name of exp.expectedSimilarNames ?? []) {
      if (!similarSet.has(normalizeText(name))) {
        failures.push(`Missing expected similar_dish venue: "${name}"`);
      }
    }
    for (const name of exp.forbiddenPositiveNames ?? []) {
      const n = normalizeText(name);
      if (confirmedSet.has(n) || mentionedSet.has(n)) {
        if (!confirmedSet.has(n)) falsePositiveLeakCount += 1;
        failures.push(`Forbidden positive venue leaked into verified results: "${name}"`);
      }
    }
    for (const name of exp.forbiddenEmittedNames ?? []) {
      if (emittedSet.has(normalizeText(name))) {
        falsePositiveLeakCount += 1;
        failures.push(`Forbidden venue was emitted: "${name}"`);
      }
    }

    const placesApiCalls = doneStats?.placesApiCalls ?? 0;
    const bedrockCalls = doneStats?.bedrockCalls ?? 0;
    if (exp.maxPlacesApiCalls !== undefined && placesApiCalls > exp.maxPlacesApiCalls) {
      failures.push(
        `placesApiCalls (${placesApiCalls}) exceeded max allowed ${exp.maxPlacesApiCalls}`,
      );
    }
    if (exp.maxBedrockCalls !== undefined && bedrockCalls > exp.maxBedrockCalls) {
      failures.push(
        `bedrockCalls (${bedrockCalls}) exceeded max allowed ${exp.maxBedrockCalls}`,
      );
    }

    let nonFoodLeakCount = 0;
    if (tc.category === 'non_food') {
      if (pass1.emitted.length > 0) {
        failures.push(
          `Non-food query leaked ${pass1.emitted.length} emitted restaurant(s)`,
        );
      }
      if (
        pass1.emitted.length > 0 ||
        widened ||
        queryType !== 'non_food' ||
        (exp.maxPlacesApiCalls === 0 && placesApiCalls > 0) ||
        (exp.maxBedrockCalls === 0 && bedrockCalls > 0)
      ) {
        nonFoodLeakCount += 1;
      }
    }

    // Optional warm retry pass (e.g., verify omitted grounding result was NOT cached as cuisine_only)
    if (
      tc.warmRetryGroundingByPlaceId &&
      exp.expectedWarmRetryConfirmedNames &&
      exp.expectedWarmRetryConfirmedNames.length > 0
    ) {
      const pass2 = await runSingleStreamPass({
        tc,
        cache,
        localIndex: tc.useLocalIndex ? fixtureIndex : null,
        groundingMap: {
          ...(tc.groundingByPlaceId ?? {}),
          ...tc.warmRetryGroundingByPlaceId,
        },
      });
      const retryConfirmedSet = normSet(
        pass2.emitted
          .filter((r) => r.evidence.tier === 'confirmed_menu')
          .map((r) => r.name),
      );
      for (const name of exp.expectedWarmRetryConfirmedNames) {
        if (!retryConfirmedSet.has(normalizeText(name))) {
          failures.push(
            `Warm retry failed to confirm "${name}" (likely poisoned cache on prior omission)`,
          );
        }
      }
    }

    return {
      caseId: tc.id,
      query: tc.request.query,
      category: tc.category,
      passed: failures.length === 0,
      failures,
      widened,
      effectiveRadiusMiles,
      searchSource,
      queryType,
      confirmedNames,
      mentionedNames,
      similarNames,
      duplicateVenueCount,
      uncitedConfirmedCount,
      falsePositiveLeakCount,
      nonFoodLeakCount,
      placesApiCalls,
      bedrockCalls,
      latencyMs,
    };
  } finally {
    cache.close();
  }
}

function categoryPassPct(
  results: SearchEngineCaseEvalResult[],
  category: SearchEngineEvalCategory,
): number {
  const subset = results.filter((r) => r.category === category);
  if (subset.length === 0) return 100;
  return Math.round((subset.filter((r) => r.passed).length / subset.length) * 1000) / 10;
}

export function summarizeSearchEngineResults(
  results: SearchEngineCaseEvalResult[],
): SearchEngineEvalSummary {
  const totalCases = results.length;
  const passedCases = results.filter((r) => r.passed).length;
  const casePassRatePct =
    totalCases > 0 ? Math.round((passedCases / totalCases) * 1000) / 10 : 0;

  return {
    totalCases,
    passedCases,
    casePassRatePct,
    falsePositiveLeakCount: results.reduce((s, r) => s + r.falsePositiveLeakCount, 0),
    uncitedConfirmedCount: results.reduce((s, r) => s + r.uncitedConfirmedCount, 0),
    duplicateVenueCount: results.reduce((s, r) => s + r.duplicateVenueCount, 0),
    nonFoodLeakCount: results.reduce((s, r) => s + r.nonFoodLeakCount, 0),
    nonFoodAccuracyPct: categoryPassPct(results, 'non_food'),
    wideningAccuracyPct: categoryPassPct(results, 'widening'),
    keepAndBackfillAccuracyPct: categoryPassPct(results, 'keep_and_backfill'),
    groundingAccuracyPct: categoryPassPct(results, 'grounding'),
  };
}

export interface SearchEngineEvalOptions {
  label?: string;
  strict?: boolean;
  jsonOnly?: boolean;
  onlyFilter?: string | null;
  compareBaselinePath?: string | null;
  compareHistoryPath?: string | null;
  updateBaselinePath?: string | null;
  appendHistoryPath?: string | null;
  stepSummary?: boolean;
  cases?: SearchEngineEvalCase[];
}

export async function runSearchEngineEvaluation(
  opts: SearchEngineEvalOptions = {},
): Promise<{
  summary: SearchEngineEvalSummary;
  results: SearchEngineCaseEvalResult[];
  record: EvalRunRecord;
  comparison: BaselineComparisonResult;
  markdown: string;
}> {
  const label = opts.label ?? 'search-engine-replay';
  const fixture = createFixtureMenuIndexDb();
  const fixtureIndex = new LocalMenuIndex({
    dbPath: fixture.dbPath,
    minCoverageRestaurants: 1,
    embedQueryFn: async (text) => {
      const vector = buildFixtureQueryVector(text);
      return { vector, l2Norm: computeL2NormInt8(vector) };
    },
    hydeFn: async (rawQuery) => ({
      hydeText: `Bay Area restaurant menu dish matching ${rawQuery}`,
      canonicalTitle: rawQuery,
      modelId: 'fixture-hyde-mock',
    }),
    stageBClassifyFn: createFixtureStageBClassifier(),
  });

  try {
    const allCases = opts.cases ?? SEARCH_ENGINE_EVAL_CASES;
    const selectedCases = opts.onlyFilter
      ? allCases.filter(
          (c) =>
            c.id.toLowerCase().includes(opts.onlyFilter!.toLowerCase()) ||
            c.request.query.toLowerCase().includes(opts.onlyFilter!.toLowerCase()) ||
            c.category.toLowerCase().includes(opts.onlyFilter!.toLowerCase()),
        )
      : allCases;

    if (selectedCases.length === 0) {
      throw new Error(`No searchEngine eval cases matched filter "${opts.onlyFilter}"`);
    }

    const results: SearchEngineCaseEvalResult[] = [];
    for (const tc of selectedCases) {
      results.push(await evaluateSearchEngineCase(tc, fixtureIndex));
    }

    const summary = summarizeSearchEngineResults(results);
    const { gitSha, gitBranch } = resolveGitInfo(config.repoRoot);
    const timestamp = new Date().toISOString();

    const caseRecords: EvalCaseRecord[] = results.map((r) => ({
      id: r.caseId,
      query: r.query,
      category: r.category,
      passed: r.passed,
      metrics: {
        confirmedCount: r.confirmedNames.length,
        mentionedCount: r.mentionedNames.length,
        similarCount: r.similarNames.length,
        duplicateVenueCount: r.duplicateVenueCount,
        uncitedConfirmedCount: r.uncitedConfirmedCount,
        falsePositiveLeakCount: r.falsePositiveLeakCount,
        effectiveRadiusMiles: r.effectiveRadiusMiles,
        latencyMs: r.latencyMs,
      },
      failures: r.failures.length > 0 ? r.failures : undefined,
    }));

    const record: EvalRunRecord = {
      schemaVersion: 1,
      suite: 'search-engine-replay',
      label,
      timestamp,
      gitSha,
      gitBranch,
      dbFingerprint: 'search-engine-replay-v1',
      mode: 'fixture',
      metrics: {
        totalCases: summary.totalCases,
        passedCases: summary.passedCases,
        casePassRatePct: summary.casePassRatePct,
        falsePositiveLeakCount: summary.falsePositiveLeakCount,
        uncitedConfirmedCount: summary.uncitedConfirmedCount,
        duplicateVenueCount: summary.duplicateVenueCount,
        nonFoodLeakCount: summary.nonFoodLeakCount,
        nonFoodAccuracyPct: summary.nonFoodAccuracyPct,
        wideningAccuracyPct: summary.wideningAccuracyPct,
        keepAndBackfillAccuracyPct: summary.keepAndBackfillAccuracyPct,
        groundingAccuracyPct: summary.groundingAccuracyPct,
      },
      estimatedCostUsd: 0,
      passed: results.every((r) => r.passed),
      failures: results.flatMap((r) =>
        r.failures.map((f) => `[${r.caseId}] ${f}`),
      ),
      warnings: [],
      cases: caseRecords,
      metadata: {
        ...(opts.onlyFilter ? { onlyFilter: opts.onlyFilter } : {}),
      },
    };

    const baseline = resolveBaselineRecord({
      suite: 'search-engine-replay',
      compareBaselinePath: opts.compareBaselinePath,
      compareHistoryPath: opts.compareHistoryPath,
    });
    const comparison = compareAgainstBaseline(record, baseline);
    record.passed = record.passed && comparison.passed;
    record.failures = Array.from(new Set([...record.failures, ...comparison.failures]));
    record.warnings = Array.from(new Set([...record.warnings, ...comparison.warnings]));

    if (opts.updateBaselinePath) {
      saveBaselineRecord(opts.updateBaselinePath, record);
    }
    if (opts.appendHistoryPath) {
      appendHistoryJsonl(opts.appendHistoryPath, record);
    }

    const lines: string[] = [];
    lines.push(`# DishMap End-to-End SearchEngine Replay Eval — ${label}`);
    lines.push(
      `- **Passed:** **${summary.passedCases}/${summary.totalCases}** (${summary.casePassRatePct}%) | **FP Leaks:** ${summary.falsePositiveLeakCount} | **Uncited Confirmed:** ${summary.uncitedConfirmedCount} | **Duplicates:** ${summary.duplicateVenueCount} | **Non-Food Leaks:** ${summary.nonFoodLeakCount}`,
    );
    lines.push('');
    lines.push(formatComparisonMarkdown(record, comparison));
    lines.push('## Per-Scenario Breakdown');
    lines.push(
      '| ID | Category | Query | Radius | Source | Confirmed | Similar | Status |',
    );
    lines.push('| :--- | :--- | :--- | ---: | :--- | ---: | ---: | :---: |');
    for (const r of results) {
      lines.push(
        `| ${r.caseId} | ${r.category} | \`${r.query}\` | ${r.effectiveRadiusMiles} mi${r.widened ? ' (widened)' : ''} | ${r.searchSource ?? 'n/a'} | ${r.confirmedNames.length} | ${r.similarNames.length} | ${r.passed ? 'PASS' : 'FAIL'} |`,
      );
    }
    lines.push('');
    const failed = results.filter((r) => !r.passed);
    if (failed.length > 0) {
      lines.push('## Failures');
      for (const f of failed) {
        lines.push(`- **${f.caseId}**: ${f.failures.join('; ')}`);
      }
      lines.push('');
    }
    const markdown = lines.join('\n');

    if (opts.stepSummary) {
      appendGithubStepSummary(formatComparisonMarkdown(record, comparison));
    }

    return { summary, results, record, comparison, markdown };
  } finally {
    fixtureIndex.close();
    fixture.cleanup();
  }
}

function parseArgs(argv: string[]): SearchEngineEvalOptions {
  const strict = argv.includes('--strict');
  const jsonOnly = argv.includes('--json');
  const stepSummary = argv.includes('--step-summary');
  let label: string | undefined;
  let onlyFilter: string | null = null;
  let compareBaselinePath: string | null = null;
  let compareHistoryPath: string | null = null;
  let updateBaselinePath: string | null = null;
  let appendHistoryPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--label' && argv[i + 1]) label = argv[++i];
    else if (arg.startsWith('--label=')) label = arg.slice('--label='.length);
    else if (arg === '--only' && argv[i + 1]) onlyFilter = argv[++i];
    else if (arg.startsWith('--only=')) onlyFilter = arg.slice('--only='.length);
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
    jsonOnly,
    onlyFilter,
    compareBaselinePath,
    compareHistoryPath,
    updateBaselinePath,
    appendHistoryPath,
    stepSummary,
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { record, markdown } = await runSearchEngineEvaluation(opts);

  if (opts.jsonOnly) {
    console.log(JSON.stringify(record, null, 2));
  } else {
    console.log('\n' + '='.repeat(80));
    console.log(markdown);
    console.log('='.repeat(80));
  }

  if (opts.strict && !record.passed) {
    console.error(
      `[eval:search] STRICT FAILURE:\n${record.failures.map((f) => `  - ${f}`).join('\n')}`,
    );
    process.exitCode = 1;
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error('[eval:search] Fatal error:', err);
    process.exit(1);
  });
}
