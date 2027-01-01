#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Command } from 'commander';
import {
  config,
  ensureRuntimeDirs,
  isOvertureRegionPreset,
  OVERTURE_REGION_PRESETS,
  parseBboxString,
  type OvertureRegionPreset,
} from './config.js';
import { MenuStore } from './db/store.js';
import { mergeCompactedMenuDbs } from './db/merge.js';
import { runSeedStage } from './seed/sccSocrata.js';
import { runOvertureSeedStage } from './seed/overtureSeed.js';
import {
  buildOvertureSpatialIndex,
  loadOverturePlaces,
  type OvertureSpatialIndex,
} from './discover/overture.js';
import { runResolveStage } from './discover/urlResolver.js';
import { runGeoAuditStage } from './discover/geoValidator.js';
import { runCrawlStage } from './fetch/crawlOrchestrator.js';
import { BrightDataBrowserProvider } from './fetch/brightDataBrowser.js';
import { runSerpApiBackfillStage } from './fetch/serpapiFallback.js';
import { type MentionProviderMode } from './prioritize/providers.js';
import { runPrioritizeReddit } from './prioritize/redditPrioritizer.js';
import { runExtractStage } from './extract/dishExtractor.js';
import { runEnrichStage } from './enrich/dishEnricher.js';
import { runEmbedStage } from './embed/dishEmbedder.js';
import {
  formatHybridQueryResultsTable,
  formatQueryResultsTable,
  queryIndex,
  queryIndexHybrid,
} from './query/search.js';
import { exportToJsonl, generatePilotReports } from './report/pilotReport.js';
import { BudgetCapError, BudgetTracker } from './budget.js';
import {
  formatIndexGateReport,
  parseIndexGateRegion,
  runIndexGate,
} from './eval/indexGate.js';
import { parseStrictNumericOpt } from './utils/cliOptions.js';

function openStore(dbPath?: string): MenuStore {
  ensureRuntimeDirs();
  return new MenuStore(dbPath ?? config.dbPath);
}

function parseIntOpt(val?: string): number | undefined {
  if (!val) return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function parseNonNegIntOpt(val?: string): number | undefined {
  if (val === undefined || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function parseFloatOpt(val?: string): number | undefined {
  if (!val) return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function createInterruptController(): {
  shouldStop: () => boolean;
  detach: () => void;
} {
  let stopping = false;
  const handler = (sig: NodeJS.Signals) => {
    if (stopping) {
      console.error(`\nReceived second ${sig}; exiting immediately.`);
      process.exit(130);
    }
    stopping = true;
    console.warn(
      `\nReceived ${sig} — finishing active items and checkpointing metrics before exit...`,
    );
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return {
    shouldStop: () => stopping,
    detach: () => {
      process.off('SIGINT', handler);
      process.off('SIGTERM', handler);
    },
  };
}

const program = new Command();
program
  .name('indexer')
  .description('Standalone Bay Area Menu Indexer CLI')
  .version('0.2.0')
  .option('--db <path>', 'Override SQLite database path');

const REGION_PRESET_NAMES = Object.keys(OVERTURE_REGION_PRESETS).join(', ');

program
  .command('seed')
  .description(
    'Stage 1: Seed restaurants from Santa Clara County DEH (--source scc, default) or Universal Overture Maps Places (--source overture --region <preset> | --bbox <minLng,minLat,maxLng,maxLat>)',
  )
  .option('--source <source>', 'Seed data source: scc (default) or overture', 'scc')
  .option(
    '--region <preset>',
    `Overture region preset (${REGION_PRESET_NAMES}) when using --source overture`,
  )
  .option(
    '--bbox <minLng,minLat,maxLng,maxLat>',
    'Custom bounding box (minLng,minLat,maxLng,maxLat) when using --source overture',
  )
  .option(
    '--min-confidence <n>',
    'Minimum Overture confidence threshold (0-1) when using --source overture',
    String(config.overtureSeedMinConfidence),
  )
  .option('--force-refresh', 'Bypass local Overture S3 JSON cache when using --source overture')
  .option('--skip-golden', 'Skip merging regional golden benchmark spots when using --source overture')
  .option('--all', 'Seed all eligible Santa Clara County DEH restaurants (no 150-row pilot cap)')
  .option('--canary <n>', 'Seed a deterministic proportional stratified canary sample of <n> restaurants')
  .option('--city <city>', 'Filter seed to a specific city (e.g. SUNNYVALE, SAN FRANCISCO)')
  .option('--zip <zip>', 'Filter seed to a specific 5-digit ZIP code')
  .option('--include-national-chains', 'Include top ~25 national fast-food/coffee chains (excluded by default)')
  .option('--skip-scc', 'Only seed the golden edge-case restaurants (scc source only)')
  .option('--salt <seed>', 'Deterministic sampling salt (pilot/canary mode)', 'sj-pilot-v1')
  .action(async (opts) => {
    const source = String(opts.source ?? 'scc').trim().toLowerCase();
    if (source !== 'scc' && source !== 'overture') {
      throw new Error(`Invalid --source "${opts.source}". Expected "scc" or "overture".`);
    }

    const store = openStore(program.opts().db);
    const start = Date.now();
    try {
      if (source === 'overture') {
        if (!opts.region && !opts.bbox) {
          throw new Error(
            `--source overture requires either --region <${REGION_PRESET_NAMES}> or --bbox <minLng,minLat,maxLng,maxLat>.`,
          );
        }
        let region: OvertureRegionPreset | undefined;
        if (opts.region) {
          const normalizedRegion = String(opts.region).trim().toLowerCase();
          if (!isOvertureRegionPreset(normalizedRegion)) {
            throw new Error(
              `Unknown --region "${opts.region}". Supported presets: ${REGION_PRESET_NAMES}`,
            );
          }
          region = normalizedRegion;
        }
        const bbox = opts.bbox ? parseBboxString(String(opts.bbox)) : undefined;
        const minConfidence = parseFloatOpt(opts.minConfidence) ?? config.overtureSeedMinConfidence;

        const summary = await runOvertureSeedStage(store, {
          region,
          bbox,
          minConfidence,
          includeNationalChains: Boolean(opts.includeNationalChains),
          includeGolden: !opts.skipGolden,
          city: opts.city,
          zip: opts.zip,
          canaryCount: parseIntOpt(opts.canary),
          seedSalt: opts.salt,
          forceRefresh: Boolean(opts.forceRefresh),
        });
        console.log('Overture seed completed in', `${((Date.now() - start) / 1000).toFixed(1)}s`);
        console.log(JSON.stringify(summary, null, 2));
      } else {
        const summary = await runSeedStage(store, {
          skipScc: Boolean(opts.skipScc),
          all: Boolean(opts.all),
          canaryCount: parseIntOpt(opts.canary),
          city: opts.city,
          zip: opts.zip,
          includeNationalChains: Boolean(opts.includeNationalChains),
          seedSalt: opts.salt,
        });
        console.log('Seed completed in', `${((Date.now() - start) / 1000).toFixed(1)}s`);
        console.log(JSON.stringify(summary, null, 2));
      }
    } finally {
      store.close();
    }
  });

program
  .command('resolve')
  .description('Stage 2: Resolve website URLs via Overture Maps + Bedrock nova_grounding fallback')
  .option('--limit <n>', 'Limit number of restaurants to process')
  .option('--golden-only', 'Only process golden edge-case restaurants')
  .option('--only-failed', 'Only retry failed resolve jobs')
  .option('--force', 'Re-resolve even if a website is already stored')
  .option('--concurrency <n>', 'Parallel resolve workers', String(config.resolveConcurrency))
  .option('--skip-overture', 'Skip Overture Maps DuckDB S3 lookup')
  .option('--skip-grounding', 'Skip Bedrock nova_grounding fallback')
  .option('--min-priority <n>', 'Only process restaurants with priority_score >= <n>')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const minPriority = parseStrictNumericOpt(
      opts.minPriority,
      '--min-priority',
      'nonneg_float',
    );
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    const interrupt = createInterruptController();
    let processed = 0;

    try {
      const summary = await runResolveStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onlyFailed: Boolean(opts.onlyFailed),
        force: Boolean(opts.force),
        concurrency: parseIntOpt(opts.concurrency),
        skipOverture: Boolean(opts.skipOverture),
        skipGrounding: Boolean(opts.skipGrounding),
        minPriority,
        shouldStop: interrupt.shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = summary.processed;
      console.log('\nResolve summary:', JSON.stringify(summary, null, 2));
      console.log(
        `Session cost: $${budget.sessionCostUsd.toFixed(4)} | Cumulative spend: $${budget.totalSpentUsd.toFixed(4)} / $${capUsd.toFixed(2)}`,
      );
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      if (processed > 0 || budget.sessionCostUsd > 0 || budget.groundingCalls > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'resolve',
          restaurants_processed: processed,
          input_tokens: budget.inputTokens,
          output_tokens: budget.outputTokens,
          grounding_calls: budget.groundingCalls,
          estimated_cost_usd: budget.sessionCostUsd,
          duration_ms: Date.now() - start,
        });
      }
      interrupt.detach();
      store.close();
    }
  });

program
  .command('crawl')
  .description('Stage 3: Tiered menu acquisition (Static HTML/PDF -> Playwright -> Vision OCR -> optional Tier 4 SerpApi)')
  .option('--limit <n>', 'Limit number of restaurants to crawl')
  .option('--golden-only', 'Only crawl golden edge-case restaurants')
  .option('--only-failed', 'Only retry failed crawl jobs')
  .option('--force', 'Re-crawl even if already crawled')
  .option('--concurrency <n>', 'Parallel restaurant workers')
  .option('--keep-media', 'Keep raw PDF/image cache binaries after OCR transcript is saved')
  .option('--only-waf', 'Only retry failed blocked_waf restaurants (respecting priority_score)')
  .option('--use-brightdata', 'Enable opt-in quota-capped Tier 2.5 Bright Data Cloud Browser retry on blocked_waf URLs')
  .option('--max-brightdata-sessions <n>', 'Hard cap on Bright Data Cloud Browser sessions', String(config.brightDataMaxSessions))
  .option('--min-priority <n>', 'Only process restaurants with priority_score >= <n>')
  .option('--use-serpapi', 'Run quota-capped Tier 4 SerpApi backfill for failed/missed restaurants after crawl')
  .option('--max-serpapi-calls <n>', 'Hard cap on SerpApi API calls when --use-serpapi is enabled')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const minPriority = parseStrictNumericOpt(
      opts.minPriority,
      '--min-priority',
      'nonneg_float',
    );
    const maxBdSessions =
      parseStrictNumericOpt(
        opts.maxBrightdataSessions,
        '--max-brightdata-sessions',
        'nonneg_int',
      ) ?? config.brightDataMaxSessions;
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    const interrupt = createInterruptController();
    let processed = 0;
    let cloudBrowserProvider: BrightDataBrowserProvider | undefined;

    try {
      if (opts.useBrightdata || config.brightDataBrowserEnabled) {
        cloudBrowserProvider = new BrightDataBrowserProvider({
          maxSessions: maxBdSessions,
          onProgress: (m) => console.log(m),
        });
      }

      const summary = await runCrawlStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onlyFailed: Boolean(opts.onlyFailed),
        force: Boolean(opts.force),
        concurrency: parseIntOpt(opts.concurrency),
        keepMedia: opts.keepMedia ? true : undefined,
        onlyWaf: Boolean(opts.onlyWaf),
        minPriority,
        cloudBrowserProvider,
        shouldStop: interrupt.shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = summary.processed;
      console.log('\nCrawl summary:', JSON.stringify(summary, null, 2));
      if (cloudBrowserProvider || summary.brightDataSessionsUsed > 0) {
        console.log(
          `Cloud browser (${cloudBrowserProvider?.name ?? 'brightdata'}): sessionsUsed=${summary.brightDataSessionsUsed}, recovered=${summary.brightDataRecovered}, stoppedAtBrightDataCap=${summary.stoppedAtBrightDataCap}`,
        );
      }

      if (opts.useSerpapi && !interrupt.shouldStop()) {
        const serpStart = Date.now();
        const serpBudget = new BudgetTracker(capUsd, budget.totalSpentUsd);
        let serpProcessed = 0;
        let serpCalls = 0;
        try {
          const serpRes = await runSerpApiBackfillStage(store, serpBudget, {
            limit: parseIntOpt(opts.limit),
            onlyGolden: Boolean(opts.goldenOnly),
            minPriority,
            maxCalls: parseNonNegIntOpt(opts.maxSerpapiCalls) ?? config.maxSerpApiCalls,
            keepMedia: opts.keepMedia ? true : undefined,
            shouldStop: interrupt.shouldStop,
            onProgress: (m) => console.log(m),
          });
          serpProcessed = serpRes.processed;
          serpCalls = serpRes.serpApiCalls;
          console.log('\nSerpApi backfill summary:', JSON.stringify(serpRes, null, 2));
        } finally {
          if (serpProcessed > 0 || serpCalls > 0 || serpBudget.sessionCostUsd > 0) {
            store.recordRunMetrics({
              run_id: runId,
              stage: 'backfill_serpapi',
              restaurants_processed: serpProcessed,
              input_tokens: serpBudget.inputTokens,
              output_tokens: serpBudget.outputTokens,
              grounding_calls: 0,
              serpapi_calls: serpCalls,
              estimated_cost_usd: serpBudget.sessionCostUsd,
              duration_ms: Date.now() - serpStart,
            });
          }
        }
      }

      console.log(
        `Session crawl cost: $${budget.sessionCostUsd.toFixed(4)} | Cumulative spend: $${budget.totalSpentUsd.toFixed(4)} / $${capUsd.toFixed(2)}`,
      );
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      const brightDataSessions = cloudBrowserProvider?.sessionsUsed ?? 0;
      if (processed > 0 || budget.sessionCostUsd > 0 || brightDataSessions > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'crawl',
          restaurants_processed: processed,
          input_tokens: budget.inputTokens,
          output_tokens: budget.outputTokens,
          grounding_calls: 0,
          brightdata_sessions: brightDataSessions,
          estimated_cost_usd: budget.sessionCostUsd,
          duration_ms: Date.now() - start,
        });
      }
      interrupt.detach();
      store.close();
    }
  });

program
  .command('backfill-serpapi')
  .description(
    'Stage 3B (Opt-in): Quota-capped Tier 4 SerpApi Google Place Menu / Maps Menu Photos backfill for golden/blocked/marketplace/no_website/empty restaurants',
  )
  .option('--limit <n>', 'Max restaurants to inspect')
  .option('--golden-only', 'Only backfill golden edge-case restaurants')
  .option('--verified-only', 'Only backfill golden, blocked_waf/robots, marketplace_only, or Overture-verified restaurants (skip unverified DEH junk)')
  .option('--maps-first', 'Start directly with engine=google_maps -> google_maps_photos (1-2 calls/spot, skips closed & non-food after 1 call)')
  .option('--force', 'Re-attempt even if previously missed or already has a SerpApi snapshot')
  .option('--max-serpapi-calls <n>', 'Hard cap on SerpApi API calls for this run', String(config.maxSerpApiCalls))
  .option('--keep-media', 'Keep raw downloaded Google menu photos after OCR')
  .option('--min-priority <n>', 'Only process restaurants with priority_score >= <n>')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD (for Google menu photo OCR)')
  .action(async (opts) => {
    const minPriority = parseStrictNumericOpt(
      opts.minPriority,
      '--min-priority',
      'nonneg_float',
    );
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    const interrupt = createInterruptController();
    let processed = 0;
    let serpCalls = 0;

    try {
      const summary = await runSerpApiBackfillStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        verifiedOnly: Boolean(opts.verifiedOnly),
        strategy: opts.mapsFirst ? 'maps_first' : 'google_first',
        force: Boolean(opts.force),
        maxCalls: parseNonNegIntOpt(opts.maxSerpapiCalls) ?? config.maxSerpApiCalls,
        keepMedia: opts.keepMedia ? true : undefined,
        minPriority,
        shouldStop: interrupt.shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = summary.processed;
      serpCalls = summary.serpApiCalls;
      console.log('\nSerpApi backfill summary:', JSON.stringify(summary, null, 2));
      console.log(
        `SerpApi calls: ${serpCalls} | Bedrock OCR cost: $${budget.sessionCostUsd.toFixed(4)} | Cumulative spend: $${budget.totalSpentUsd.toFixed(4)} / $${capUsd.toFixed(2)}`,
      );
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      if (processed > 0 || serpCalls > 0 || budget.sessionCostUsd > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'backfill_serpapi',
          restaurants_processed: processed,
          input_tokens: budget.inputTokens,
          output_tokens: budget.outputTokens,
          grounding_calls: 0,
          serpapi_calls: serpCalls,
          estimated_cost_usd: budget.sessionCostUsd,
          duration_ms: Date.now() - start,
        });
      }
      interrupt.detach();
      store.close();
    }
  });

program
  .command('extract')
  .description('Stage 4: Structured dish extraction via Nova 2 Lite + cross-page deduplication + FTS5 sync')
  .option('--limit <n>', 'Limit number of restaurants to extract')
  .option('--golden-only', 'Only extract golden edge-case restaurants')
  .option('--only-failed', 'Only retry failed extract jobs')
  .option('--force', 'Re-extract even if snapshot hash is unchanged')
  .option('--concurrency <n>', 'Parallel extraction workers', String(config.extractConcurrency))
  .option('--min-priority <n>', 'Only process restaurants with priority_score >= <n>')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const minPriority = parseStrictNumericOpt(
      opts.minPriority,
      '--min-priority',
      'nonneg_float',
    );
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    const interrupt = createInterruptController();
    let processed = 0;

    try {
      const summary = await runExtractStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onlyFailed: Boolean(opts.onlyFailed),
        force: Boolean(opts.force),
        concurrency: parseIntOpt(opts.concurrency),
        minPriority,
        shouldStop: interrupt.shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = summary.processed;
      console.log('\nExtract summary:', JSON.stringify(summary, null, 2));
      console.log(
        `Session cost: $${budget.sessionCostUsd.toFixed(4)} | Cumulative spend: $${budget.totalSpentUsd.toFixed(4)} / $${capUsd.toFixed(2)}`,
      );
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      if (processed > 0 || budget.sessionCostUsd > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'extract',
          restaurants_processed: processed,
          input_tokens: budget.inputTokens,
          output_tokens: budget.outputTokens,
          grounding_calls: 0,
          estimated_cost_usd: budget.sessionCostUsd,
          duration_ms: Date.now() - start,
        });
      }
      interrupt.detach();
      store.close();
    }
  });

async function runSinglePipelineBatch(params: {
  store: MenuStore;
  runId: string;
  capUsd: number;
  limit?: number;
  onlyGolden?: boolean;
  resolveConcurrency?: number;
  crawlConcurrency?: number;
  extractConcurrency?: number;
  preloadedOvertureIndex?: OvertureSpatialIndex | null;
  keepMedia?: boolean;
  useSerpApi?: boolean;
  serpApiRemaining?: { value: number };
  shouldStop: () => boolean;
}): Promise<{ workDone: number; crawlClones: number; extractClones: number }> {
  const {
    store,
    runId,
    capUsd,
    limit,
    onlyGolden,
    resolveConcurrency,
    crawlConcurrency,
    extractConcurrency,
    preloadedOvertureIndex,
    keepMedia,
    useSerpApi,
    serpApiRemaining,
    shouldStop,
  } = params;
  let workDone = 0;
  let crawlClones = 0;
  let extractClones = 0;

  if (!shouldStop()) {
    console.log('\n=== Stage 2: Resolve ===');
    const resolveStart = Date.now();
    const resolveBudget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    let processed = 0;
    try {
      const resolveRes = await runResolveStage(store, resolveBudget, {
        limit,
        onlyGolden,
        concurrency: resolveConcurrency,
        preloadedOvertureIndex,
        shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = resolveRes.processed;
      workDone += processed;
    } finally {
      if (processed > 0 || resolveBudget.sessionCostUsd > 0 || resolveBudget.groundingCalls > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'resolve',
          restaurants_processed: processed,
          input_tokens: resolveBudget.inputTokens,
          output_tokens: resolveBudget.outputTokens,
          grounding_calls: resolveBudget.groundingCalls,
          estimated_cost_usd: resolveBudget.sessionCostUsd,
          duration_ms: Date.now() - resolveStart,
        });
      }
    }
  }

  if (!shouldStop()) {
    console.log('\n=== Stage 3: Crawl ===');
    const crawlStart = Date.now();
    const crawlBudget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    let processed = 0;
    try {
      const crawlRes = await runCrawlStage(store, crawlBudget, {
        limit,
        onlyGolden,
        concurrency: crawlConcurrency,
        keepMedia,
        shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = crawlRes.processed;
      crawlClones = crawlRes.clonedFromSibling;
      workDone += processed;
    } finally {
      if (processed > 0 || crawlBudget.sessionCostUsd > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'crawl',
          restaurants_processed: processed,
          input_tokens: crawlBudget.inputTokens,
          output_tokens: crawlBudget.outputTokens,
          grounding_calls: 0,
          estimated_cost_usd: crawlBudget.sessionCostUsd,
          duration_ms: Date.now() - crawlStart,
        });
      }
    }
  }

  if (useSerpApi && serpApiRemaining && serpApiRemaining.value >= 2 && !shouldStop()) {
    console.log('\n=== Stage 3B: SerpApi Tier 4 Backfill ===');
    const serpStart = Date.now();
    const serpBudget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    let processed = 0;
    let calls = 0;
    try {
      const serpRes = await runSerpApiBackfillStage(store, serpBudget, {
        limit,
        onlyGolden,
        maxCalls: serpApiRemaining.value,
        keepMedia,
        shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = serpRes.processed;
      calls = serpRes.serpApiCalls;
      serpApiRemaining.value = Math.max(0, serpApiRemaining.value - calls);
      workDone +=
        serpRes.recoveredStructured +
        serpRes.recoveredPhotoOcr +
        serpRes.recoveredMapsPhotosOcr;
    } finally {
      if (processed > 0 || calls > 0 || serpBudget.sessionCostUsd > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'backfill_serpapi',
          restaurants_processed: processed,
          input_tokens: serpBudget.inputTokens,
          output_tokens: serpBudget.outputTokens,
          grounding_calls: 0,
          serpapi_calls: calls,
          estimated_cost_usd: serpBudget.sessionCostUsd,
          duration_ms: Date.now() - serpStart,
        });
      }
    }
  }

  if (!shouldStop()) {
    console.log('\n=== Stage 4: Extract ===');
    const extractStart = Date.now();
    const extractBudget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    let processed = 0;
    try {
      const extractRes = await runExtractStage(store, extractBudget, {
        limit,
        onlyGolden,
        concurrency: extractConcurrency,
        shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = extractRes.processed;
      extractClones = extractRes.cloned;
      workDone += processed;
    } finally {
      if (processed > 0 || extractBudget.sessionCostUsd > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'extract',
          restaurants_processed: processed,
          input_tokens: extractBudget.inputTokens,
          output_tokens: extractBudget.outputTokens,
          grounding_calls: 0,
          estimated_cost_usd: extractBudget.sessionCostUsd,
          duration_ms: Date.now() - extractStart,
        });
      }
    }
  }

  return { workDone, crawlClones, extractClones };
}

program
  .command('run-pilot')
  .description('Run end-to-end pilot pipeline: seed (150 + 18 golden) -> resolve -> crawl -> extract -> report -> export')
  .option('--limit <n>', 'Limit restaurants processed in resolve/crawl/extract (great for smoke tests)')
  .option('--golden-only', 'Run only on golden edge-case restaurants')
  .option('--concurrency <n>', 'Parallel crawl workers')
  .option('--extract-concurrency <n>', 'Parallel extraction workers', String(config.extractConcurrency))
  .option('--keep-media', 'Keep raw PDF/image cache binaries after OCR')
  .option('--use-serpapi', 'Enable quota-capped Tier 4 SerpApi backfill for failed/missed spots')
  .option('--max-serpapi-calls <n>', 'Hard cap on SerpApi API calls', String(config.maxSerpApiCalls))
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const interrupt = createInterruptController();

    try {
      console.log('=== Stage 1: Seed (Pilot) ===');
      const seedRes = await runSeedStage(store);
      console.log(JSON.stringify(seedRes, null, 2));

      await runSinglePipelineBatch({
        store,
        runId,
        capUsd,
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        crawlConcurrency: parseIntOpt(opts.concurrency),
        extractConcurrency: parseIntOpt(opts.extractConcurrency),
        keepMedia: opts.keepMedia ? true : undefined,
        useSerpApi: Boolean(opts.useSerpapi),
        serpApiRemaining: {
          value: parseNonNegIntOpt(opts.maxSerpapiCalls) ?? config.maxSerpApiCalls,
        },
        shouldStop: interrupt.shouldStop,
      });

      console.log('\n=== Stage 5: Report & Export ===');
      const reportPaths = generatePilotReports(store);
      const exportPaths = exportToJsonl(store);
      console.log('Reports:', reportPaths);
      console.log('Exports:', exportPaths);
      console.log(
        `Total cumulative spend: $${store.getRunTotals().spendUsd.toFixed(4)} / $${capUsd.toFixed(2)} | SerpApi calls: ${store.getRunTotals().serpApiCalls}`,
      );
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      interrupt.detach();
      store.close();
    }
  });

program
  .command('run-all')
  .description(
    'Resumable chunked regional pipeline: seed (SCC DEH or --source overture --region/--bbox) -> batched resolve/crawl/extract with SIGINT checkpointing & rotating SQLite backups -> report & export',
  )
  .option('--source <source>', 'Seed data source: scc (default) or overture', 'scc')
  .option(
    '--region <preset>',
    `Overture region preset (${REGION_PRESET_NAMES}) when using --source overture`,
  )
  .option(
    '--bbox <minLng,minLat,maxLng,maxLat>',
    'Custom bounding box (minLng,minLat,maxLng,maxLat) when using --source overture',
  )
  .option(
    '--min-confidence <n>',
    'Minimum Overture confidence threshold (0-1) when using --source overture',
    String(config.overtureSeedMinConfidence),
  )
  .option('--skip-golden', 'Skip merging regional golden benchmark spots during Overture seed')
  .option('--batch-size <n>', 'Restaurants processed per resumable batch', '500')
  .option('--max-batches <n>', 'Optional max batches to execute in this invocation')
  .option('--canary <n>', 'Seed a deterministic proportional stratified canary sample of <n> restaurants')
  .option('--city <city>', 'Optional single-city filter for seed')
  .option('--zip <zip>', 'Optional single-ZIP filter for seed')
  .option('--include-national-chains', 'Include top ~25 national fast-food/coffee chains (excluded by default)')
  .option('--skip-seed', 'Skip re-fetching seed (resume existing DB directly)')
  .option('--resolve-concurrency <n>', 'Parallel URL resolve workers', String(config.resolveConcurrency))
  .option('--crawl-concurrency <n>', 'Parallel crawl workers', String(config.crawlConcurrency))
  .option('--extract-concurrency <n>', 'Parallel extraction workers', String(config.extractConcurrency))
  .option('--keep-media', 'Keep raw PDF/image cache binaries after OCR')
  .option('--no-backup', 'Skip rotating WAL-safe SQLite backup after each batch')
  .option('--use-serpapi', 'Enable quota-capped Tier 4 SerpApi backfill for failed/missed spots')
  .option('--max-serpapi-calls <n>', 'Hard cap on total SerpApi API calls across batches', String(config.maxSerpApiCalls))
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const source = String(opts.source ?? 'scc').trim().toLowerCase();
    if (source !== 'scc' && source !== 'overture') {
      throw new Error(`Invalid --source "${opts.source}". Expected "scc" or "overture".`);
    }

    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const runStart = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const batchSize = parseIntOpt(opts.batchSize) ?? 500;
    const maxBatches = parseIntOpt(opts.maxBatches);
    const canaryCount = parseIntOpt(opts.canary);
    const serpApiRemaining = {
      value: parseNonNegIntOpt(opts.maxSerpapiCalls) ?? config.maxSerpApiCalls,
    };
    const interrupt = createInterruptController();
    const backupPrefix =
      source === 'overture'
        ? `${String(opts.region || 'overture').toLowerCase()}-batch`
        : 'scc-batch';

    try {
      const recovered = store.recoverStuckRunningJobs();
      if (recovered > 0) {
        console.log(`Recovered ${recovered} stuck running job(s) from prior run.`);
      }

      if (!opts.skipSeed) {
        if (source === 'overture') {
          if (!opts.region && !opts.bbox) {
            throw new Error(
              `--source overture requires either --region <${REGION_PRESET_NAMES}> or --bbox <minLng,minLat,maxLng,maxLat>.`,
            );
          }
          let region: OvertureRegionPreset | undefined;
          if (opts.region) {
            const normalizedRegion = String(opts.region).trim().toLowerCase();
            if (!isOvertureRegionPreset(normalizedRegion)) {
              throw new Error(
                `Unknown --region "${opts.region}". Supported presets: ${REGION_PRESET_NAMES}`,
              );
            }
            region = normalizedRegion;
          }
          const bbox = opts.bbox ? parseBboxString(String(opts.bbox)) : undefined;
          const minConfidence =
            parseFloatOpt(opts.minConfidence) ?? config.overtureSeedMinConfidence;

          console.log(
            `=== Stage 1: Seed (Overture Maps: ${region ?? 'custom_bbox'}) ===`,
          );
          const seedRes = await runOvertureSeedStage(store, {
            region,
            bbox,
            minConfidence,
            includeNationalChains: Boolean(opts.includeNationalChains),
            includeGolden: !opts.skipGolden,
            city: opts.city,
            zip: opts.zip,
            canaryCount,
          });
          console.log(JSON.stringify(seedRes, null, 2));
        } else {
          console.log(
            canaryCount
              ? `=== Stage 1: Seed (Santa Clara County Stratified Canary: ${canaryCount} + 18 golden) ===`
              : '=== Stage 1: Seed (Santa Clara County All) ===',
          );
          const seedRes = await runSeedStage(store, {
            all: !canaryCount,
            canaryCount,
            city: opts.city,
            zip: opts.zip,
            includeNationalChains: Boolean(opts.includeNationalChains),
          });
          console.log(
            JSON.stringify(
              {
                mode: seedRes.mode,
                rawFetched: seedRes.rawFetched,
                filteredOut: seedRes.filteredOut,
                nationalChainsExcluded: seedRes.nationalChainsExcluded,
                deduped: seedRes.deduped,
                eligiblePool: seedRes.eligiblePool,
                seeded: seedRes.pilotSampled,
                goldenUpserted: seedRes.goldenUpserted,
                citiesCount: Object.keys(seedRes.byCity).length,
              },
              null,
              2,
            ),
          );
        }
      }

      // Preload Overture spatial index ONCE across all batches (only needed for non-Overture seeds like SCC DEH)
      let preloadedOvertureIndex: OvertureSpatialIndex | null = null;
      const pendingResolveTargets = store.getRestaurantsForStage('resolve', { limit: 25 });
      if (pendingResolveTargets.some((r) => r.source !== 'overture')) {
        try {
          console.log(
            `Preloading Overture Maps Places (${config.overtureRelease}) for Santa Clara County once for all batches...`,
          );
          const places = await loadOverturePlaces({ scope: 'scc' });
          preloadedOvertureIndex = buildOvertureSpatialIndex(places);
          console.log(
            `Preloaded & spatially indexed ${places.length} Overture Santa Clara County places.`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`Warning: Overture preload failed (${msg}); resolve stage will use fallback.`);
        }
      }

      let batchNum = 0;
      while (!interrupt.shouldStop()) {
        if (maxBatches && batchNum >= maxBatches) {
          console.log(`Reached --max-batches (${maxBatches}); checkpointing and exiting cleanly.`);
          break;
        }
        batchNum++;
        const batchStart = Date.now();
        console.log(
          `\n================ Batch ${batchNum} (size=${batchSize}, spend=$${store.getRunTotals().spendUsd.toFixed(4)}/$${capUsd.toFixed(2)}) ================`,
        );

        const { workDone, crawlClones, extractClones } = await runSinglePipelineBatch({
          store,
          runId: `${runId}-b${batchNum}`,
          capUsd,
          limit: batchSize,
          resolveConcurrency: parseIntOpt(opts.resolveConcurrency),
          crawlConcurrency: parseIntOpt(opts.crawlConcurrency),
          extractConcurrency: parseIntOpt(opts.extractConcurrency),
          preloadedOvertureIndex,
          keepMedia: opts.keepMedia ? true : undefined,
          useSerpApi: Boolean(opts.useSerpapi),
          serpApiRemaining,
          shouldStop: interrupt.shouldStop,
        });

        generatePilotReports(store);

        if (workDone > 0) {
          const totalRows = store.getAllRestaurants();
          const extractedRows = totalRows.filter((r) => r.crawl_status === 'extracted').length;
          const totalSpend = store.getRunTotals().spendUsd;
          const batchMin = ((Date.now() - batchStart) / 60_000).toFixed(1);
          const totalMin = ((Date.now() - runStart) / 60_000).toFixed(1);
          const costPerIndexed = extractedRows > 0 ? totalSpend / extractedRows : 0;
          console.log(
            `[heartbeat] Batch ${batchNum} finished in ${batchMin}m (total ${totalMin}m) | Indexed: ${extractedRows}/${totalRows.length} (${((extractedRows / Math.max(1, totalRows.length)) * 100).toFixed(1)}%) | Clones saved: crawl=${crawlClones}, extract=${extractClones} | Spend: $${totalSpend.toFixed(4)} ($${costPerIndexed.toFixed(4)}/indexed)`,
          );

          if (opts.backup !== false) {
            const backupPath = store.createRotatingBackup(
              config.backupsDir,
              backupPrefix,
              config.maxRollingBackups,
            );
            if (backupPath) {
              console.log(`[backup] WAL-safe snapshot saved: ${backupPath}`);
            }
          }
        } else {
          console.log('No remaining pending jobs — full regional run complete.');
          break;
        }
      }

      console.log('\n=== Final Report & Export ===');
      const reportPaths = generatePilotReports(store);
      const exportPaths = exportToJsonl(store);
      console.log('Reports:', reportPaths);
      console.log('Exports:', exportPaths);
      console.log(
        `Total cumulative spend: $${store.getRunTotals().spendUsd.toFixed(4)} / $${capUsd.toFixed(2)} | SerpApi calls: ${store.getRunTotals().serpApiCalls}`,
      );
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        generatePilotReports(store);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      interrupt.detach();
      store.close();
    }
  });

program
  .command('embed')
  .description(
    'Track 2: Embed main dishes (is_addon = 0) into dish_embeddings using Bedrock Cohere Multilingual v3 int8 (incremental by text_hash)',
  )
  .option('--limit <n>', 'Limit number of pending dishes to embed')
  .option('--golden-only', 'Only embed dishes from golden edge-case restaurants')
  .option('--force', 'Re-embed even when text_hash and model_id are unchanged')
  .option('--model <id>', 'Override Bedrock Cohere embedding model ID', config.cohereEmbedModelId)
  .option('--batch-size <n>', 'Dishes per Bedrock batch (max 96)', String(config.embedBatchSize))
  .option('--delay-ms <ms>', 'Inter-batch pacing delay in milliseconds', String(config.embedBatchDelayMs))
  .option('--concurrency <n>', 'Parallel Cohere embed workers', '1')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    const interrupt = createInterruptController();
    let embedded = 0;

    try {
      const summary = await runEmbedStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        force: Boolean(opts.force),
        modelId: opts.model,
        batchSize: parseIntOpt(opts.batchSize),
        batchDelayMs: parseNonNegIntOpt(opts.delayMs),
        concurrency: parseIntOpt(opts.concurrency),
        shouldStop: interrupt.shouldStop,
        onProgress: (m) => console.log(m),
      });
      embedded = summary.embedded;
      console.log('\nEmbed summary:', JSON.stringify(summary, null, 2));
      console.log(
        `Session embed cost: $${budget.sessionCostUsd.toFixed(4)} | Cumulative spend: $${budget.totalSpentUsd.toFixed(4)} / $${capUsd.toFixed(2)}`,
      );
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      if (embedded > 0 || budget.sessionCostUsd > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'embed',
          restaurants_processed: embedded,
          input_tokens: budget.embedTokens,
          output_tokens: 0,
          grounding_calls: 0,
          estimated_cost_usd: budget.sessionCostUsd,
          duration_ms: Date.now() - start,
        });
      }
      interrupt.detach();
      store.close();
    }
  });

program
  .command('query <text>')
  .description('Search indexed dishes via dual FTS5 or geo-filtered Vector + FTS5 RRF (--hybrid)')
  .option('--zip <zip>', 'Filter by 5-digit postal code')
  .option('--max-price <dollars>', 'Filter by max dish price in USD')
  .option('--include-addons', 'Include generic add-on items')
  .option('--limit <n>', 'Maximum results', '20')
  .option('--hybrid', 'Run geo-filtered Cohere int8 vector + FTS5 Reciprocal Rank Fusion search')
  .option('--lat <lat>', 'Center latitude for geo-filtered hybrid search')
  .option('--lng <lng>', 'Center longitude for geo-filtered hybrid search')
  .option('--radius <miles>', 'Straight-line radius in miles for geo-filtered hybrid search')
  .option('--hyde <text>', 'Optional HyDE sensory expansion text to embed for vector search')
  .option('--json', 'Output raw JSON')
  .action(async (text, opts) => {
    const store = openStore(program.opts().db);
    try {
      const lat = opts.lat !== undefined ? Number(opts.lat) : undefined;
      const lng = opts.lng !== undefined ? Number(opts.lng) : undefined;
      const radiusMiles = parseFloatOpt(opts.radius);
      const useHybrid =
        Boolean(opts.hybrid) ||
        Boolean(opts.hyde) ||
        (Number.isFinite(lat) && Number.isFinite(lng) && radiusMiles !== undefined);

      if (useHybrid) {
        const { results, elapsedMs, usedVector } = await queryIndexHybrid(store, text, {
          lat: Number.isFinite(lat) ? lat : undefined,
          lng: Number.isFinite(lng) ? lng : undefined,
          radiusMiles,
          zip: opts.zip,
          maxPriceDollars: parseFloatOpt(opts.maxPrice),
          includeAddons: Boolean(opts.includeAddons),
          hydeText: opts.hyde,
          limit: parseIntOpt(opts.limit) ?? 20,
        });
        if (opts.json) {
          console.log(
            JSON.stringify({ query: text, elapsedMs, usedVector, results }, null, 2),
          );
        } else {
          console.log(formatHybridQueryResultsTable(text, results, elapsedMs));
        }
      } else {
        const { results, elapsedMs } = queryIndex(store, text, {
          zip: opts.zip,
          maxPriceDollars: parseFloatOpt(opts.maxPrice),
          includeAddons: Boolean(opts.includeAddons),
          limit: parseIntOpt(opts.limit) ?? 20,
        });
        if (opts.json) {
          console.log(JSON.stringify({ query: text, elapsedMs, results }, null, 2));
        } else {
          console.log(formatQueryResultsTable(text, results, elapsedMs));
        }
      }
    } finally {
      store.close();
    }
  });

program
  .command('dedupe')
  .description(
    'Phase 2: Deduplicate (restaurant_id, normalize(raw_name)) duplicate dish rows, preserve richest record, cascade embeddings, and rebuild FTS5',
  )
  .option('--dry-run', 'Report duplicate counts and sample groups without modifying SQLite')
  .option('--json', 'Output raw JSON summary')
  .action((opts) => {
    const store = openStore(program.opts().db);
    try {
      const summary = store.dedupeDishes({ dryRun: Boolean(opts.dryRun) });
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        const mode = summary.dryRun ? 'DRY RUN' : 'APPLIED';
        console.log(
          `[dedupe:${mode}] Dishes: ${summary.totalDishesBefore} -> ${summary.totalDishesAfter} | Duplicate groups: ${summary.duplicateGroups} | Removed: ${summary.duplicatesRemoved} across ${summary.restaurantsAffected} restaurant(s)` +
            (summary.dryRun ? '' : ` | FTS5 rebuilt: ${summary.ftsRebuiltRows} rows`),
        );
        if (summary.sampleDuplicates.length > 0) {
          console.log('Sample duplicate groups:');
          for (const s of summary.sampleDuplicates.slice(0, 10)) {
            console.log(
              `  rest#${s.restaurant_id} "${s.kept_raw_name}" (kept #${s.kept_dish_id}, removed [${s.removed_dish_ids.join(', ')}])`,
            );
          }
        }
      }
    } finally {
      store.close();
    }
  });

program
  .command('enrich')
  .description(
    'Phase 2: Two-tier offline unique-dish enrichment (Tier 1 Nova 2 Lite for English+description, Tier 2 Claude Haiku 4.5 for non-English/sparse) + FTS5 rebuild',
  )
  .option('--limit <n>', 'Limit number of unique dish keys to enrich')
  .option('--golden-only', 'Only enrich dishes from golden edge-case restaurants')
  .option('--only-golden', 'Alias for --golden-only')
  .option('--force', 'Re-enrich dishes even if enriched_at is already set')
  .option('--dry-run', 'Compute unique dish grouping and Tier 1/Tier 2 split without calling Bedrock or mutating SQLite')
  .option('--batch-size <n>', 'Unique dishes per LLM batch (1-30)', '22')
  .option('--concurrency <n>', 'Parallel LLM enrichment workers', '2')
  .option('--nova-model <id>', 'Override Tier 1 Nova model ID')
  .option('--haiku-model <id>', 'Override Tier 2 Claude Haiku model ID')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .option('--json', 'Output raw JSON summary')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    const interrupt = createInterruptController();
    let enrichedKeys = 0;
    let estimatedCostUsd = 0;
    let inputTokens = 0;
    let outputTokens = 0;

    try {
      const summary = await runEnrichStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly || opts.onlyGolden),
        force: Boolean(opts.force),
        dryRun: Boolean(opts.dryRun),
        batchSize: parseIntOpt(opts.batchSize),
        concurrency: parseIntOpt(opts.concurrency),
        novaModelId: opts.novaModel,
        haikuModelId: opts.haikuModel,
        shouldStop: interrupt.shouldStop,
        onProgress: opts.json ? undefined : (m) => console.log(m),
      });
      enrichedKeys = summary.enrichedKeys;
      estimatedCostUsd = summary.estimatedCostUsd;
      inputTokens = summary.novaInputTokens + summary.haikuInputTokens;
      outputTokens = summary.novaOutputTokens + summary.haikuOutputTokens;

      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log('\nEnrich summary:', JSON.stringify(summary, null, 2));
        console.log(
          `Session enrich cost: $${estimatedCostUsd.toFixed(4)} | Cumulative spend: $${(store.getRunTotals().spendUsd + estimatedCostUsd).toFixed(4)} / $${capUsd.toFixed(2)}`,
        );
      }
    } catch (err) {
      if (err instanceof BudgetCapError) {
        console.error(err.message);
        process.exitCode = 2;
      } else {
        throw err;
      }
    } finally {
      const recordedIn =
        inputTokens > 0
          ? inputTokens
          : budget.inputTokens + budget.haikuInputTokens;
      const recordedOut =
        outputTokens > 0
          ? outputTokens
          : budget.outputTokens + budget.haikuOutputTokens;
      const recordedCost =
        estimatedCostUsd > 0 ? estimatedCostUsd : budget.sessionCostUsd;
      if (!opts.dryRun && (enrichedKeys > 0 || recordedCost > 0 || recordedIn > 0)) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'enrich',
          restaurants_processed: enrichedKeys,
          input_tokens: recordedIn,
          output_tokens: recordedOut,
          grounding_calls: 0,
          estimated_cost_usd: recordedCost,
          duration_ms: Date.now() - start,
        });
      }
      interrupt.detach();
      store.close();
    }
  });

program
  .command('compact')
  .description(
    'Phase 2: Build a clean deployable read-only SQLite artifact (runtime tables only, ANALYZE + VACUUM, omitting menu_snapshots/crawl_jobs/extraction_state/run_metrics)',
  )
  .requiredOption('--out <path>', 'Destination path for compacted SQLite database artifact')
  .option('--json', 'Output raw JSON summary')
  .action((opts) => {
    const store = openStore(program.opts().db);
    try {
      const summary = store.compactDatabase(opts.out);
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        const toMb = (b: number) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
        console.log(
          `[compact] ${summary.sourcePath} (${toMb(summary.sourceBytes)}) -> ${summary.outputPath} (${toMb(summary.outputBytes)}) | Saved ${toMb(summary.savedBytes)} (${summary.savedPercent.toFixed(1)}%) in ${(summary.durationMs / 1000).toFixed(2)}s`,
        );
        console.log(
          `  Rows: restaurants=${summary.counts.restaurants}, dishes=${summary.counts.dishes} (main=${summary.counts.mainDishes}), embeddings=${summary.counts.dishEmbeddings}, fts=${summary.counts.dishesFts}, fts_cjk=${summary.counts.dishesFtsCjk}`,
        );
        console.log(`  Omitted operational tables: ${summary.omittedTables.join(', ')}`);
      }
    } finally {
      store.close();
    }
  });

program
  .command('merge-db')
  .description(
    'Append-merge a secondary compacted menu DB (e.g. SF) onto a base compacted DB (e.g. SCC) while preserving every base restaurant/dish ID, rebuilding dishes_fts & dishes_fts_cjk, and verifying quick_check + FK + 50 base anchors',
  )
  .requiredOption('--base <path>', 'Base compacted SQLite DB whose IDs are strictly preserved (e.g. scc-menus-compact.db)')
  .requiredOption('--append <path>', 'Secondary compacted SQLite DB to append (e.g. sf-menus-compact.db)')
  .requiredOption('--out <path>', 'Destination path for merged compacted SQLite DB (e.g. bay-area-menus-compact.db)')
  .option('--json', 'Output raw JSON summary')
  .action((opts) => {
    const summary = mergeCompactedMenuDbs({
      basePath: opts.base,
      appendPath: opts.append,
      outPath: opts.out,
    });
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      const toMb = (b: number) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
      console.log(
        `[merge-db] ${summary.basePath} + ${summary.appendPath} -> ${summary.outputPath} (${toMb(summary.outputBytes)}) in ${(summary.durationMs / 1000).toFixed(2)}s`,
      );
      console.log(
        `  Base preserved: restaurants=${summary.baseCounts.restaurants} (maxId=${summary.baseCounts.maxRestaurantId}), dishes=${summary.baseCounts.dishes}, embeddings=${summary.baseCounts.dishEmbeddings}, anchorsVerified=${summary.baseAnchorsVerified}`,
      );
      console.log(
        `  Appended:       restaurants=${summary.appendedCounts.restaurants} (skippedDupes=${summary.appendedCounts.skippedDuplicateRestaurants}), dishes=${summary.appendedCounts.dishes}, embeddings=${summary.appendedCounts.dishEmbeddings}`,
      );
      console.log(
        `  Merged totals:  restaurants=${summary.mergedCounts.restaurants}, dishes=${summary.mergedCounts.dishes} (main=${summary.mergedCounts.mainDishes}), embeddings=${summary.mergedCounts.dishEmbeddings}, fts=${summary.mergedCounts.dishesFts}, fts_cjk=${summary.mergedCounts.dishesFtsCjk}`,
      );
      console.log(
        `  Integrity:      quick_check=${summary.quickCheckOk ? 'OK' : 'FAIL'}, foreign_key_errors=${summary.foreignKeyErrors}`,
      );
    }
  });

program
  .command('audit-geo')
  .description(
    'Phase 2: Audit indexed restaurants & snapshots for wrong-city/out-of-state website resolution (dry-run by default; pass --quarantine to purge rejected rows)',
  )
  .option('--quarantine', 'Purge website_url, dishes, and snapshots for rejected out-of-state restaurants and reset crawl_status=pending')
  .option('--limit <n>', 'Limit number of restaurants to inspect')
  .option('--golden-only', 'Only audit golden edge-case restaurants')
  .option('--json', 'Output raw JSON summary')
  .action((opts) => {
    const store = openStore(program.opts().db);
    try {
      const summary = runGeoAuditStage(store, {
        quarantine: Boolean(opts.quarantine),
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onProgress: opts.json ? undefined : (m) => console.log(m),
      });
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        const mode = summary.dryRun ? 'DRY RUN' : 'QUARANTINE';
        console.log(
          `[audit-geo:${mode}] Inspected=${summary.inspected} | Passed=${summary.passed} | Suspicious=${summary.suspicious} | Rejected=${summary.rejected} | Quarantined=${summary.quarantined} (dishesRemoved=${summary.dishesRemoved}, snapshotsRemoved=${summary.snapshotsRemoved})`,
        );
        if (summary.flagged.length > 0) {
          console.log('Flagged restaurants:');
          for (const f of summary.flagged) {
            console.log(
              `  [${f.verdict.toUpperCase()}] #${f.id} ${f.name} (${f.city}) -> ${f.website_url ?? '(none)'} | dishes=${f.dishCount} | reasons: ${f.reasons.join('; ')}`,
            );
          }
        }
      }
    } finally {
      store.close();
    }
  });

program
  .command('report')
  .description('Stage 5: Generate reports/pilot-report.md and reports/review-sheet.csv')
  .action(() => {
    const store = openStore(program.opts().db);
    try {
      const paths = generatePilotReports(store);
      console.log('Generated reports:', paths);
    } finally {
      store.close();
    }
  });

program
  .command('export')
  .description('Stage 5: Export portable exports/restaurants.jsonl and exports/dishes.jsonl')
  .action(() => {
    const store = openStore(program.opts().db);
    try {
      const paths = exportToJsonl(store);
      console.log('Generated exports:', paths);
    } finally {
      store.close();
    }
  });

program
  .command('gate')
  .description(
    '3B Counterfactual Index Release Gate: verify structural DB invariants and optionally run candidate vs prod Tier 0 retrieval A/B diff via server CLI subprocess',
  )
  .requiredOption('--candidate <path>', 'Path to candidate compacted SQLite index DB')
  .option('--prod <path>', 'Optional path to current production SQLite index DB for A/B counterfactual diff')
  .option('--region <region>', 'Geographic region bounds & golden list: scc (default), sf, bay_area', 'scc')
  .option('--offline', 'Run fast $0 offline structural + retrieval-candidate check (--skip-llm)')
  .option('--structural-only', 'Run structural DB invariants only (< 5s, $0)')
  .option('--max-duplicate-rate <pct>', 'Hard max duplicate dish rate %', '0.5')
  .option('--min-vibe-coverage <pct>', 'Hard min vibe_cues coverage % on main dishes', '98')
  .option('--min-embedding-coverage <pct>', 'Hard min embedding coverage % on main dishes', '99')
  .option('--min-golden <n>', 'Hard min golden restaurants with >= 1 dish')
  .option('--max-budget-usd <usd>', 'Bedrock budget cap passed to live counterfactual Tier 0 eval')
  .option('--json', 'Output raw JSON gate report')
  .action((opts) => {
    const report = runIndexGate({
      candidatePath: opts.candidate,
      prodPath: opts.prod ?? null,
      region: parseIndexGateRegion(opts.region),
      offline: Boolean(opts.offline),
      structuralOnly: Boolean(opts.structuralOnly),
      maxDuplicateRatePct: parseFloatOpt(opts.maxDuplicateRate),
      minVibeCueCoveragePct: parseFloatOpt(opts.minVibeCoverage),
      minEmbeddingCoveragePct: parseFloatOpt(opts.minEmbeddingCoverage),
      minGoldenWithDishes: parseNonNegIntOpt(opts.minGolden),
      maxBudgetUsd: parseFloatOpt(opts.maxBudgetUsd),
    });

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatIndexGateReport(report));
    }

    if (!report.passed) {
      process.exitCode = 1;
    }
  });

program
  .command('publish')
  .description(
    'Guarded S3 index release: runs `indexer gate` first and blocks upload to S3 on FAIL unless --force is explicitly passed',
  )
  .requiredOption('--candidate <path>', 'Path to candidate compacted SQLite index DB')
  .option('--prod <path>', 'Optional current production DB for counterfactual 2x2 A/B diff')
  .option('--gate-region <region>', 'Geographic region bounds & golden list for gate: scc (default), sf, bay_area', 'scc')
  .option('--bucket <name>', 'Target S3 bucket', process.env.DISHMAP_INDEX_BUCKET ?? 'dishmap-menu-index-236553837104')
  .option('--key <key>', 'Target S3 object key', 'scc-menus-compact.db')
  .option('--region <region>', 'AWS region', process.env.AWS_REGION ?? 'us-west-2')
  .option('--offline', 'Run offline ($0) gate instead of live Bedrock counterfactual diff')
  .option('--structural-only', 'Run structural gate only')
  .option('--max-budget-usd <usd>', 'Bedrock budget cap for live counterfactual gate', '0.50')
  .option('--force', 'Override gate failures and proceed with S3 upload')
  .option('--dry-run', 'Run gate and print S3 upload command without uploading')
  .action((opts) => {
    if (!fs.existsSync(opts.candidate)) {
      console.error(`[publish] Candidate DB not found: ${opts.candidate}`);
      process.exitCode = 1;
      return;
    }

    const report = runIndexGate({
      candidatePath: opts.candidate,
      prodPath: opts.prod ?? null,
      region: parseIndexGateRegion(opts.gateRegion),
      offline: Boolean(opts.offline),
      structuralOnly: Boolean(opts.structuralOnly),
      maxBudgetUsd: parseFloatOpt(opts.maxBudgetUsd),
    });
    console.log(formatIndexGateReport(report));

    if (!report.passed && !opts.force) {
      console.error(
        '\n[publish] BLOCKED: Candidate DB failed release gate. Fix regressions or re-run with --force to override.',
      );
      process.exitCode = 1;
      return;
    }

    if (!report.passed && opts.force) {
      console.warn('\n[publish] WARNING: Proceeding despite gate failures because --force was passed.');
    }

    const s3Uri = `s3://${opts.bucket}/${opts.key}`;
    if (opts.dryRun) {
      console.log(
        `\n[publish:dry-run] Gate passed. Would run: aws s3 cp ${opts.candidate} ${s3Uri} --region ${opts.region}`,
      );
      return;
    }

    console.log(`\n[publish] Uploading ${opts.candidate} -> ${s3Uri} (${opts.region})...`);
    execFileSync('aws', ['s3', 'cp', opts.candidate, s3Uri, '--region', opts.region], {
      stdio: 'inherit',
    });
    console.log(`[publish] Successfully promoted index artifact to ${s3Uri}`);
  });

program
  .command('prioritize-reddit')
  .description(
    'Stream-and-discard Reddit/Arctic Shift mention prioritization and zero-prose seed-gap reporting',
  )
  .option(
    '--region <preset>',
    'Region preset (bay_area_core5, scc, sf, alameda, san_mateo, contra_costa, la, oc, nyc)',
  )
  .option(
    '--subreddits <list>',
    'Comma-separated subreddits (overrides preset subreddit list when combined with --region)',
  )
  .option(
    '--provider <mode>',
    'Mention provider: auto | arctic_shift | reddit',
    'auto',
  )
  .option(
    '--lookback-months <n>',
    'Lookback window in months',
    String(config.redditLookbackMonths),
  )
  .option(
    '--max-posts-per-sub <n>',
    'Max posts (or food-filtered threads on general subs) per subreddit',
    String(config.redditMaxPostsPerSub),
  )
  .option('--skip-comments', 'Skip fetching thread comments (scan titles + selftext only)')
  .option(
    '--max-comments-per-sub <n>',
    'Hard cap on total comments fetched per subreddit',
  )
  .option(
    '--min-gap-threads <n>',
    'Minimum unique threads required for unmatched seed-gap candidates',
    '3',
  )
  .option('--dry-run', 'Compute scores and write reports without updating SQLite')
  .option('--reset-scores', 'Reset all existing restaurant priority scores before applying this sweep')
  .option('--json', 'Output raw JSON summary')
  .action(async (opts) => {
    const providerRaw = String(opts.provider ?? 'auto').trim().toLowerCase();
    if (
      providerRaw !== 'auto' &&
      providerRaw !== 'arctic_shift' &&
      providerRaw !== 'reddit'
    ) {
      throw new Error(
        `Invalid --provider "${opts.provider}". Expected "auto", "arctic_shift", or "reddit".`,
      );
    }

    const subreddits = opts.subreddits
      ? String(opts.subreddits)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const lookbackMonths = parseStrictNumericOpt(
      opts.lookbackMonths,
      '--lookback-months',
      'positive_int',
    );
    const maxPostsPerSub = parseStrictNumericOpt(
      opts.maxPostsPerSub,
      '--max-posts-per-sub',
      'positive_int',
    );
    const maxCommentsPerSub = parseStrictNumericOpt(
      opts.maxCommentsPerSub,
      '--max-comments-per-sub',
      'nonneg_int',
    );
    const minGapThreads = parseStrictNumericOpt(
      opts.minGapThreads,
      '--min-gap-threads',
      'positive_int',
    );

    const store = openStore(program.opts().db);
    const interrupt = createInterruptController();
    try {
      const result = await runPrioritizeReddit(store, {
        region: opts.region,
        subreddits,
        provider: providerRaw as MentionProviderMode,
        lookbackMonths,
        maxPostsPerSub,
        skipComments: Boolean(opts.skipComments),
        maxCommentsPerSub,
        minGapThreads,
        dryRun: Boolean(opts.dryRun),
        resetScores: Boolean(opts.resetScores),
        shouldStop: interrupt.shouldStop,
        onProgress: opts.json ? undefined : (m) => console.log(m),
      });

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              summary: result.summary,
              reportJsonPath: result.reportJsonPath,
              reportMdPath: result.reportMdPath,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          '\nPrioritize-reddit summary:',
          JSON.stringify(result.summary, null, 2),
        );
        console.log(`JSON report: ${result.reportJsonPath}`);
        console.log(`Markdown report: ${result.reportMdPath}`);
      }
    } finally {
      interrupt.detach();
      store.close();
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
