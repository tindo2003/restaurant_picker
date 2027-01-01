import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import type { MenuStore } from '../db/store.js';
import type { RestaurantRecord } from '../types.js';
import {
  RestaurantMatcher,
  UnmatchedCandidateAccumulator,
  type AggregatedUnmatchedCandidate,
} from './matcher.js';
import {
  resolvePrioritizeScope,
  type PrioritizeRegionPreset,
} from './presets.js';
import {
  BaseMentionProvider,
  createMentionProvider,
  type MentionProviderMode,
  type StreamSubredditStats,
} from './providers.js';
import {
  MentionScoreAccumulator,
  type ScoredRestaurantMention,
} from './scorer.js';

export interface PrioritizeRedditOptions {
  region?: string;
  subreddits?: string[];
  provider?: MentionProviderMode | BaseMentionProvider;
  lookbackMonths?: number;
  maxPostsPerSub?: number;
  skipComments?: boolean;
  maxCommentsPerSub?: number;
  minGapThreads?: number;
  dryRun?: boolean;
  resetScores?: boolean;
  outDir?: string;
  nowSec?: number;
  shouldStop?: () => boolean;
  onProgress?: (msg: string) => void;
}

export interface MatchedRestaurantReportRow {
  restaurantId: number;
  name: string;
  city: string;
  postalCode: string;
  websiteUrl: string | null;
  crawlStatus: string;
  priorityScore: number;
  redditThreadCount: number;
  effectiveThreads: number;
  totalUpvotes: number;
  dishCount: number;
  mainDishCount: number;
  snapshotCount: number;
}

export interface CoverageGapReportRow extends MatchedRestaurantReportRow {
  errorReason: string | null;
}

export interface PrioritizeRedditSummary {
  generatedAt: string;
  scopeLabel: string;
  region: PrioritizeRegionPreset | null;
  subreddits: string[];
  provider: 'arctic_shift' | 'reddit';
  lookbackMonths: number;
  maxPostsPerSub: number;
  skipComments: boolean;
  maxCommentsPerSub: number | null;
  minGapThreads: number;
  dryRun: boolean;
  resetScores: boolean;
  resetClearedRows: number;
  updatedRows: number;
  scopedRestaurantsCount: number;
  threadsScanned: number;
  postsScanned: number;
  commentsFetched: number;
  matchedRestaurantsCount: number;
  coverageGapsCount: number;
  unmatchedCandidatesCount: number;
  subredditStats: StreamSubredditStats[];
}

export interface PrioritizeRedditReport {
  summary: PrioritizeRedditSummary;
  topMatched: MatchedRestaurantReportRow[];
  highPriorityCoverageGaps: CoverageGapReportRow[];
  unmatchedSeedCandidates: AggregatedUnmatchedCandidate[];
}

export interface PrioritizeRedditResult {
  summary: PrioritizeRedditSummary;
  reportJsonPath: string;
  reportMdPath: string;
  matchedScores: ScoredRestaurantMention[];
  unmatchedCandidates: AggregatedUnmatchedCandidate[];
}

function formatFilenameTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

function sanitizeScopeSlug(scopeLabel: string): string {
  return (
    scopeLabel
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'custom'
  );
}

function escapeMdCell(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  return s.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim();
}

function buildMarkdownReport(report: PrioritizeRedditReport): string {
  const { summary, topMatched, highPriorityCoverageGaps, unmatchedSeedCandidates } =
    report;

  const lines: string[] = [
    `# Reddit Mention Prioritization & Seed-Gap Report (${summary.scopeLabel})`,
    '',
    `- Generated: ${summary.generatedAt}`,
    `- Scope: \`${summary.scopeLabel}\` (${summary.region ?? 'custom subreddits'})`,
    `- Subreddits: ${summary.subreddits.map((s) => `\`r/${s}\``).join(', ')}`,
    `- Provider: \`${summary.provider}\` | Lookback: ${summary.lookbackMonths} months | Max posts/sub: ${summary.maxPostsPerSub}`,
    `- Comments: ${summary.skipComments ? 'skipped (`--skip-comments`)' : summary.maxCommentsPerSub !== null ? `capped at ${summary.maxCommentsPerSub}/sub` : 'enabled'}`,
    `- Mode: ${summary.dryRun ? 'dry-run (no DB writes)' : 'live DB update'}${summary.resetScores ? ' (`--reset-scores`)' : ''}`,
    '',
    '## 1. Run Summary',
    '',
    '| Metric | Value |',
    '|---|---:|',
    `| Scoped Restaurants | ${summary.scopedRestaurantsCount} |`,
    `| Posts Scanned | ${summary.postsScanned} |`,
    `| Food-Relevant Threads Processed | ${summary.threadsScanned} |`,
    `| Comments Streamed | ${summary.commentsFetched} |`,
    `| Matched Restaurants | ${summary.matchedRestaurantsCount} |`,
    `| DB Rows Updated | ${summary.updatedRows} |`,
    `| Reset Cleared Rows | ${summary.resetClearedRows} |`,
    `| High-Priority Coverage Gaps | ${summary.coverageGapsCount} |`,
    `| Unmatched Seed Candidates (>= ${summary.minGapThreads} threads) | ${summary.unmatchedCandidatesCount} |`,
    '',
    '## 2. Subreddit Stream Stats',
    '',
    '| Subreddit | Type | Pages | Posts Scanned | Threads Used | Comments Fetched |',
    '|---|---|---:|---:|---:|---:|',
    ...summary.subredditStats.map(
      (s) =>
        `| \`r/${escapeMdCell(s.subreddit)}\` | ${s.isGeneralSub ? 'general' : 'food'} | ${s.pagesScanned} | ${s.postsScanned} | ${s.threadsYielded} | ${s.commentsFetched} |`,
    ),
    '',
    '## 3. Top Matched Restaurants',
    '',
    '| ID | Name | City | Status | Priority | Threads | Main Dishes | Snapshots |',
    '|---:|---|---|---|---:|---:|---:|---:|',
    ...(topMatched.length > 0
      ? topMatched.map(
          (m) =>
            `| ${m.restaurantId} | ${escapeMdCell(m.name)} | ${escapeMdCell(m.city)} | \`${escapeMdCell(m.crawlStatus)}\` | ${m.priorityScore.toFixed(4)} | ${m.redditThreadCount} | ${m.mainDishCount} | ${m.snapshotCount} |`,
        )
      : ['| — | *(none)* | — | — | 0 | 0 | 0 | 0 |']),
    '',
    '## 4. High-Priority Coverage Gaps',
    '',
    '| ID | Name | City | Status | Error Reason | Priority | Threads | Main Dishes |',
    '|---:|---|---|---|---|---:|---:|---:|',
    ...(highPriorityCoverageGaps.length > 0
      ? highPriorityCoverageGaps.map(
          (g) =>
            `| ${g.restaurantId} | ${escapeMdCell(g.name)} | ${escapeMdCell(g.city)} | \`${escapeMdCell(g.crawlStatus)}\` | ${escapeMdCell(g.errorReason ?? '')} | ${g.priorityScore.toFixed(4)} | ${g.redditThreadCount} | ${g.mainDishCount} |`,
        )
      : ['| — | *(none)* | — | — | — | 0 | 0 | 0 |']),
    '',
    '## 5. Unmatched Seed-Gap Candidates',
    '',
    '| Candidate Name | Unique Threads | Total Upvotes | Subreddits |',
    '|---|---:|---:|---|',
    ...(unmatchedSeedCandidates.length > 0
      ? unmatchedSeedCandidates.map(
          (c) =>
            `| ${escapeMdCell(c.candidateName)} | ${c.uniqueThreads} | ${c.totalUpvotes} | ${c.subreddits.map((s) => `\`r/${escapeMdCell(s)}\``).join(', ')} |`,
        )
      : ['| *(none)* | 0 | 0 | — |']),
    '',
  ];

  return lines.join('\n');
}

export async function runPrioritizeReddit(
  store: MenuStore,
  options: PrioritizeRedditOptions,
): Promise<PrioritizeRedditResult> {
  const scope = resolvePrioritizeScope({
    region: options.region,
    subreddits: options.subreddits,
  });

  const provider =
    options.provider instanceof BaseMentionProvider
      ? options.provider
      : createMentionProvider(options.provider ?? 'auto', {
          onProgress: options.onProgress,
        });

  const lookbackMonths = Math.max(
    1,
    options.lookbackMonths ?? config.redditLookbackMonths,
  );
  const maxPostsPerSub = Math.max(
    1,
    options.maxPostsPerSub ?? config.redditMaxPostsPerSub,
  );
  const skipComments = Boolean(options.skipComments);
  const maxCommentsPerSub =
    options.maxCommentsPerSub !== undefined
      ? Math.max(0, options.maxCommentsPerSub)
      : undefined;
  const minGapThreads = Math.max(1, options.minGapThreads ?? 3);
  const dryRun = Boolean(options.dryRun);
  const resetScores = Boolean(options.resetScores);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const outDir = options.outDir ?? config.reportsDir;

  const allRestaurants = store.getAllRestaurants();
  const restaurantById = new Map<number, RestaurantRecord>();
  for (const r of allRestaurants) {
    restaurantById.set(r.id, r);
  }

  const matcher = new RestaurantMatcher(
    allRestaurants,
    scope.bbox,
    scope.cities,
  );
  const scoreAccumulator = new MentionScoreAccumulator();
  const candidateAccumulator = new UnmatchedCandidateAccumulator();
  const subredditStats: StreamSubredditStats[] = [];
  let abortedEarly = false;

  for (const target of scope.targets) {
    if (options.shouldStop?.()) {
      abortedEarly = true;
      break;
    }
    options.onProgress?.(
      `Scanning r/${target.name} (${target.isGeneralSub ? 'general, 4x scan cap' : 'food, 1x scan cap'})...`,
    );

    const stats = await provider.streamSubredditThreads(
      {
        subreddit: target.name,
        isGeneralSub: target.isGeneralSub,
        foodFlairs: target.foodFlairs,
        lookbackMonths,
        maxPostsPerSub,
        skipComments,
        maxCommentsPerSub,
        nowSec,
        shouldStop: options.shouldStop,
      },
      (thread) => {
        // Stream-and-discard: match immediately in memory, retain zero raw text.
        const result = matcher.matchThread(thread, target.isGeneralSub);
        if (result.matchedHits.length > 0) {
          scoreAccumulator.addHits(result.matchedHits);
        }
        if (result.unmatchedHits.length > 0) {
          candidateAccumulator.addHits(result.unmatchedHits);
        }
      },
    );
    subredditStats.push(stats);
    if (options.shouldStop?.()) {
      abortedEarly = true;
      break;
    }
  }

  const matchedScores = scoreAccumulator.computeScores(nowSec);
  const unmatchedCandidates = candidateAccumulator.getCandidates(minGapThreads);

  let resetClearedRows = 0;
  let updatedRows = 0;

  if (!dryRun) {
    const priorityUpdates = matchedScores.map((s) => ({
      restaurantId: s.restaurantId,
      priorityScore: s.priorityScore,
      redditThreadCount: s.redditThreadCount,
    }));

    if (resetScores && abortedEarly) {
      options.onProgress?.(
        '[prioritize-reddit] Sweep interrupted early; skipping --reset-scores to preserve existing DB priority scores.',
      );
      if (priorityUpdates.length > 0) {
        updatedRows =
          store.updateRestaurantPriorities(priorityUpdates).updatedRows;
      }
    } else if (resetScores) {
      const replaced = store.updateRestaurantPriorities(priorityUpdates, {
        resetFirst: true,
      });
      resetClearedRows = replaced.clearedRows;
      updatedRows = replaced.updatedRows;
    } else if (priorityUpdates.length > 0) {
      updatedRows =
        store.updateRestaurantPriorities(priorityUpdates).updatedRows;
    }
  }

  const coverageMap = store.getRestaurantCoverageStats(
    matchedScores.map((s) => s.restaurantId),
  );

  const matchedRows: CoverageGapReportRow[] = matchedScores.map((s) => {
    const r = restaurantById.get(s.restaurantId);
    const cov = coverageMap.get(s.restaurantId) ?? {
      dishCount: 0,
      mainDishCount: 0,
      snapshotCount: 0,
    };
    return {
      restaurantId: s.restaurantId,
      name: r?.name ?? `Restaurant #${s.restaurantId}`,
      city: r?.city ?? '',
      postalCode: r?.postal_code ?? '',
      websiteUrl: r?.website_url ?? null,
      crawlStatus: r?.crawl_status ?? 'pending',
      errorReason: r?.error_reason ?? null,
      priorityScore: s.priorityScore,
      redditThreadCount: s.redditThreadCount,
      effectiveThreads: s.effectiveThreads,
      totalUpvotes: s.totalUpvotes,
      dishCount: cov.dishCount,
      mainDishCount: cov.mainDishCount,
      snapshotCount: cov.snapshotCount,
    };
  });

  const topMatched: MatchedRestaurantReportRow[] = matchedRows
    .slice(0, 50)
    .map(({ errorReason: _err, ...rest }) => rest);

  const highPriorityCoverageGaps: CoverageGapReportRow[] = matchedRows
    .filter(
      (row) =>
        row.priorityScore > 0 &&
        (row.crawlStatus !== 'extracted' || row.mainDishCount === 0),
    )
    .slice(0, 100);

  const summary: PrioritizeRedditSummary = {
    generatedAt: new Date(nowSec * 1000).toISOString(),
    scopeLabel: scope.scopeLabel,
    region: scope.region,
    subreddits: scope.targets.map((t) => t.name),
    provider: provider.name,
    lookbackMonths,
    maxPostsPerSub,
    skipComments,
    maxCommentsPerSub: maxCommentsPerSub ?? null,
    minGapThreads,
    dryRun,
    resetScores,
    resetClearedRows,
    updatedRows,
    scopedRestaurantsCount: matcher.scopedCount,
    threadsScanned: subredditStats.reduce((sum, s) => sum + s.threadsYielded, 0),
    postsScanned: subredditStats.reduce((sum, s) => sum + s.postsScanned, 0),
    commentsFetched: subredditStats.reduce(
      (sum, s) => sum + s.commentsFetched,
      0,
    ),
    matchedRestaurantsCount: matchedScores.length,
    coverageGapsCount: highPriorityCoverageGaps.length,
    unmatchedCandidatesCount: unmatchedCandidates.length,
    subredditStats,
  };

  const report: PrioritizeRedditReport = {
    summary,
    topMatched,
    highPriorityCoverageGaps,
    unmatchedSeedCandidates: unmatchedCandidates,
  };

  fs.mkdirSync(outDir, { recursive: true });
  const scopeSlug = sanitizeScopeSlug(scope.scopeLabel);
  const stamp = formatFilenameTimestamp();
  const baseName = `reddit-priority-${scopeSlug}-${stamp}`;
  const reportJsonPath = path.join(outDir, `${baseName}.json`);
  const reportMdPath = path.join(outDir, `${baseName}.md`);

  fs.writeFileSync(reportJsonPath, JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(reportMdPath, buildMarkdownReport(report), 'utf8');

  return {
    summary,
    reportJsonPath,
    reportMdPath,
    matchedScores,
    unmatchedCandidates,
  };
}
