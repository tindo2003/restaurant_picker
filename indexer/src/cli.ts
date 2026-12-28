#!/usr/bin/env node
import crypto from 'node:crypto';
import { Command } from 'commander';
import { config, ensureRuntimeDirs } from './config.js';
import { MenuStore } from './db/store.js';
import { runSeedStage } from './seed/sccSocrata.js';
import { runResolveStage } from './discover/urlResolver.js';
import { runCrawlStage } from './fetch/crawlOrchestrator.js';
import { runExtractStage } from './extract/dishExtractor.js';
import { formatQueryResultsTable, queryIndex } from './query/search.js';
import { exportToJsonl, generatePilotReports } from './report/pilotReport.js';
import { BudgetCapError, BudgetTracker } from './utils/budget.js';

function openStore(dbPath?: string): MenuStore {
  ensureRuntimeDirs();
  return new MenuStore(dbPath ?? config.dbPath);
}

function parseIntOpt(val?: string): number | undefined {
  if (!val) return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function parseFloatOpt(val?: string): number | undefined {
  if (!val) return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const program = new Command();
program
  .name('indexer')
  .description('Standalone Bay Area Menu Indexer CLI')
  .version('0.1.0')
  .option('--db <path>', 'Override SQLite database path');

program
  .command('seed')
  .description('Stage 1: Seed 150 stratified San Jose restaurants from SCC DEH + 18 golden edge cases')
  .option('--skip-scc', 'Only seed the golden edge-case restaurants')
  .option('--salt <seed>', 'Deterministic sampling salt', 'sj-pilot-v1')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const start = Date.now();
    try {
      const summary = await runSeedStage(store, {
        skipScc: Boolean(opts.skipScc),
        seedSalt: opts.salt,
      });
      console.log('Seed completed in', `${((Date.now() - start) / 1000).toFixed(1)}s`);
      console.log(JSON.stringify(summary, null, 2));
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
  .option('--skip-overture', 'Skip Overture Maps DuckDB S3 lookup')
  .option('--skip-grounding', 'Skip Bedrock nova_grounding fallback')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getTotalSpendUsd());

    try {
      const summary = await runResolveStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onlyFailed: Boolean(opts.onlyFailed),
        force: Boolean(opts.force),
        skipOverture: Boolean(opts.skipOverture),
        skipGrounding: Boolean(opts.skipGrounding),
        onProgress: (m) => console.log(m),
      });
      store.recordRunMetrics({
        run_id: runId,
        stage: 'resolve',
        restaurants_processed: summary.processed,
        input_tokens: budget.inputTokens,
        output_tokens: budget.outputTokens,
        grounding_calls: budget.groundingCalls,
        estimated_cost_usd: budget.sessionCostUsd,
        duration_ms: Date.now() - start,
      });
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
      store.close();
    }
  });

program
  .command('crawl')
  .description('Stage 3: Tiered menu acquisition (Static HTML/PDF -> Playwright -> Vision OCR)')
  .option('--limit <n>', 'Limit number of restaurants to crawl')
  .option('--golden-only', 'Only crawl golden edge-case restaurants')
  .option('--only-failed', 'Only retry failed crawl jobs')
  .option('--force', 'Re-crawl even if already crawled')
  .option('--concurrency <n>', 'Parallel restaurant workers')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getTotalSpendUsd());

    try {
      const summary = await runCrawlStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onlyFailed: Boolean(opts.onlyFailed),
        force: Boolean(opts.force),
        concurrency: parseIntOpt(opts.concurrency),
        onProgress: (m) => console.log(m),
      });
      store.recordRunMetrics({
        run_id: runId,
        stage: 'crawl',
        restaurants_processed: summary.processed,
        input_tokens: budget.inputTokens,
        output_tokens: budget.outputTokens,
        grounding_calls: 0,
        estimated_cost_usd: budget.sessionCostUsd,
        duration_ms: Date.now() - start,
      });
      console.log('\nCrawl summary:', JSON.stringify(summary, null, 2));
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
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const budget = new BudgetTracker(capUsd, store.getTotalSpendUsd());

    try {
      const summary = await runExtractStage(store, budget, {
        limit: parseIntOpt(opts.limit),
        onlyGolden: Boolean(opts.goldenOnly),
        onlyFailed: Boolean(opts.onlyFailed),
        force: Boolean(opts.force),
        onProgress: (m) => console.log(m),
      });
      store.recordRunMetrics({
        run_id: runId,
        stage: 'extract',
        restaurants_processed: summary.processed,
        input_tokens: budget.inputTokens,
        output_tokens: budget.outputTokens,
        grounding_calls: 0,
        estimated_cost_usd: budget.sessionCostUsd,
        duration_ms: Date.now() - start,
      });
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
      store.close();
    }
  });

program
  .command('run-pilot')
  .description('Run end-to-end pipeline: seed -> resolve -> crawl -> extract -> report -> export')
  .option('--limit <n>', 'Limit restaurants processed in resolve/crawl/extract (great for smoke tests)')
  .option('--golden-only', 'Run only on golden edge-case restaurants')
  .option('--concurrency <n>', 'Parallel crawl workers')
  .option('--max-budget <usd>', 'Override hard Bedrock budget cap in USD')
  .action(async (opts) => {
    const store = openStore(program.opts().db);
    const runId = crypto.randomUUID().slice(0, 8);
    const capUsd = parseFloatOpt(opts.maxBudget) ?? config.maxBudgetUsd;
    const limit = parseIntOpt(opts.limit);
    const onlyGolden = Boolean(opts.goldenOnly);

    try {
      console.log('=== Stage 1: Seed ===');
      const seedRes = await runSeedStage(store);
      console.log(JSON.stringify(seedRes, null, 2));

      console.log('\n=== Stage 2: Resolve ===');
      const resolveStart = Date.now();
      const resolveBudget = new BudgetTracker(capUsd, store.getTotalSpendUsd());
      const resolveRes = await runResolveStage(store, resolveBudget, {
        limit,
        onlyGolden,
        onProgress: (m) => console.log(m),
      });
      store.recordRunMetrics({
        run_id: runId,
        stage: 'resolve',
        restaurants_processed: resolveRes.processed,
        input_tokens: resolveBudget.inputTokens,
        output_tokens: resolveBudget.outputTokens,
        grounding_calls: resolveBudget.groundingCalls,
        estimated_cost_usd: resolveBudget.sessionCostUsd,
        duration_ms: Date.now() - resolveStart,
      });

      console.log('\n=== Stage 3: Crawl ===');
      const crawlStart = Date.now();
      const crawlBudget = new BudgetTracker(capUsd, store.getTotalSpendUsd());
      const crawlRes = await runCrawlStage(store, crawlBudget, {
        limit,
        onlyGolden,
        concurrency: parseIntOpt(opts.concurrency),
        onProgress: (m) => console.log(m),
      });
      store.recordRunMetrics({
        run_id: runId,
        stage: 'crawl',
        restaurants_processed: crawlRes.processed,
        input_tokens: crawlBudget.inputTokens,
        output_tokens: crawlBudget.outputTokens,
        grounding_calls: 0,
        estimated_cost_usd: crawlBudget.sessionCostUsd,
        duration_ms: Date.now() - crawlStart,
      });

      console.log('\n=== Stage 4: Extract ===');
      const extractStart = Date.now();
      const extractBudget = new BudgetTracker(capUsd, store.getTotalSpendUsd());
      const extractRes = await runExtractStage(store, extractBudget, {
        limit,
        onlyGolden,
        onProgress: (m) => console.log(m),
      });
      store.recordRunMetrics({
        run_id: runId,
        stage: 'extract',
        restaurants_processed: extractRes.processed,
        input_tokens: extractBudget.inputTokens,
        output_tokens: extractBudget.outputTokens,
        grounding_calls: 0,
        estimated_cost_usd: extractBudget.sessionCostUsd,
        duration_ms: Date.now() - extractStart,
      });

      console.log('\n=== Stage 5: Report & Export ===');
      const reportPaths = generatePilotReports(store);
      const exportPaths = exportToJsonl(store);
      console.log('Reports:', reportPaths);
      console.log('Exports:', exportPaths);
      console.log(
        `Total cumulative spend: $${store.getTotalSpendUsd().toFixed(4)} / $${capUsd.toFixed(2)}`,
      );
    } finally {
      store.close();
    }
  });

program
  .command('query <text>')
  .description('Search indexed dishes via dual FTS5 (English/Vietnamese diacritic-insensitive + CJK bigrams)')
  .option('--zip <zip>', 'Filter by 5-digit postal code')
  .option('--max-price <dollars>', 'Filter by max dish price in USD')
  .option('--include-addons', 'Include generic add-on items')
  .option('--limit <n>', 'Maximum results', '20')
  .option('--json', 'Output raw JSON')
  .action((text, opts) => {
    const store = openStore(program.opts().db);
    try {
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
