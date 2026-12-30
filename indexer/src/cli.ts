#!/usr/bin/env node
import crypto from 'node:crypto';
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
import { runSeedStage } from './seed/sccSocrata.js';
import { runOvertureSeedStage } from './seed/overtureSeed.js';
import {
  buildOvertureSpatialIndex,
  loadOverturePlaces,
  type OvertureSpatialIndex,
} from './discover/overture.js';
import { runResolveStage } from './discover/urlResolver.js';
import { runCrawlStage } from './fetch/crawlOrchestrator.js';
import { runSerpApiBackfillStage } from './fetch/serpapiFallback.js';
import { runExtractStage } from './extract/dishExtractor.js';
import { runEmbedStage } from './embed/dishEmbedder.js';
import {
  formatHybridQueryResultsTable,
  formatQueryResultsTable,
  queryIndex,
  queryIndexHybrid,
} from './query/search.js';
import { exportToJsonl, generatePilotReports } from './report/pilotReport.js';
import { BudgetCapError, BudgetTracker } from './budget.js';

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
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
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
  .option('--use-serpapi', 'Run quota-capped Tier 4 SerpApi backfill for failed/missed restaurants after crawl')
  .option('--max-serpapi-calls <n>', 'Hard cap on SerpApi API calls when --use-serpapi is enabled')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getRunTotals().spendUsd);
    const interrupt = createInterruptController();
    let processed = 0;

    try {
      const summary = await runCrawlStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onlyFailed: Boolean(opts.onlyFailed),
        force: Boolean(opts.force),
        concurrency: parseIntOpt(opts.concurrency),
        keepMedia: opts.keepMedia ? true : undefined,
        shouldStop: interrupt.shouldStop,
        onProgress: (m) => console.log(m),
      });
      processed = summary.processed;
      console.log('\nCrawl summary:', JSON.stringify(summary, null, 2));

      if (opts.useSerpapi && !interrupt.shouldStop()) {
        const serpStart = Date.now();
        const serpBudget = new BudgetTracker(capUsd, budget.totalSpentUsd);
        let serpProcessed = 0;
        let serpCalls = 0;
        try {
          const serpRes = await runSerpApiBackfillStage(store, serpBudget, {
            limit: parseIntOpt(opts.limit),
            onlyGolden: Boolean(opts.goldenOnly),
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
      if (processed > 0 || budget.sessionCostUsd > 0) {
        store.recordRunMetrics({
          run_id: runId,
          stage: 'crawl',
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
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD (for Google menu photo OCR)')
  .action(async (opts) => {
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
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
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

program.parseAsync(process.argv).catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
