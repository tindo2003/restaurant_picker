import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { assessUrlGeoFit } from '../discover/geoValidator.js';
import { GOLDEN_SEED_RESTAURANTS, SF_GOLDEN_SEED_RESTAURANTS } from '../seed/golden.js';
import { normalizeText } from '../utils/text.js';

export type IndexGateRegion = 'scc' | 'sf' | 'bay_area';

export interface IndexStructuralMetrics {
  quickCheckOk: boolean;
  region: IndexGateRegion;
  restaurantCount: number;
  dishCount: number;
  mainDishCount: number;
  embeddedMainDishCount: number;
  embeddingCoveragePct: number;
  vibeCueCoveragePct: number;
  hasVibeCuesColumn: boolean;
  duplicateDishCount: number;
  duplicateDishRatePct: number;
  unquarantinedWrongCity: number;
  outOfBoundsCoords: number;
  ftsRowCount: number;
  ftsCjkRowCount: number;
  goldenPresentCount: number;
  goldenWithDishesCount: number;
  goldenTotal: number;
  missingGoldenNames: string[];
}

export interface Tier0EvalSubprocessRecord {
  suite: string;
  passed: boolean;
  estimatedCostUsd: number;
  metrics: Record<string, number>;
  failures: string[];
  warnings: string[];
}

export interface CounterfactualDiff {
  mode: 'offline' | 'live';
  candidate: Tier0EvalSubprocessRecord;
  prod: Tier0EvalSubprocessRecord | null;
  candidateNewTraps: number;
  recallDeltaPct: number | null;
  mrrDelta: number | null;
  ndcgDelta: number | null;
  failures: string[];
  warnings: string[];
}

export interface IndexGateReport {
  candidatePath: string;
  prodPath: string | null;
  timestamp: string;
  passed: boolean;
  structural: IndexStructuralMetrics;
  counterfactual: CounterfactualDiff | null;
  failures: string[];
  warnings: string[];
}

export interface RunIndexGateOptions {
  candidatePath: string;
  prodPath?: string | null;
  /** Geographic region preset for coordinate bounds and golden benchmark list (default 'scc') */
  region?: IndexGateRegion;
  /** When true, runs structural invariants + offline (--skip-llm) Tier 0 retrieval check ($0) */
  offline?: boolean;
  /** Skip subprocess Tier 0 retrieval check entirely (structural checks only) */
  structuralOnly?: boolean;
  /** Max allowed duplicate dish rate % (default 0.5) */
  maxDuplicateRatePct?: number;
  /** Min vibe_cues coverage % on main dishes (default 98) */
  minVibeCueCoveragePct?: number;
  /** Min embedding coverage % on main dishes (default 99) */
  minEmbeddingCoveragePct?: number;
  /** Min golden restaurants with >= 1 dish (defaults by region for full DBs with >= 100 spots, 0 for tiny synthetic fixtures) */
  minGoldenWithDishes?: number;
  /** Budget cap passed through to server Tier 0 eval in live counterfactual mode */
  maxBudgetUsd?: number;
  /** Optional override for repo root (defaults to parent of indexer/) */
  repoRoot?: string;
  /** Optional injectable Tier 0 subprocess runner for unit tests */
  runTier0Fn?: (dbPath: string, offline: boolean, maxBudgetUsd?: number) => Tier0EvalSubprocessRecord;
}

export const INDEX_GATE_REGIONS: Record<
  IndexGateRegion,
  {
    bounds: { minLat: number; maxLat: number; minLng: number; maxLng: number };
    golden: ReadonlyArray<{ name: string }>;
    defaultMinGolden: number;
  }
> = {
  scc: {
    bounds: {
      minLat: 36.85,
      maxLat: 37.55,
      minLng: -122.25,
      maxLng: -121.15,
    },
    golden: GOLDEN_SEED_RESTAURANTS,
    defaultMinGolden: 14,
  },
  sf: {
    bounds: {
      minLat: 37.68,
      maxLat: 37.84,
      minLng: -122.55,
      maxLng: -122.34,
    },
    golden: SF_GOLDEN_SEED_RESTAURANTS,
    defaultMinGolden: 10,
  },
  bay_area: {
    bounds: {
      minLat: 36.85,
      maxLat: 38.05,
      minLng: -122.55,
      maxLng: -121.15,
    },
    golden: [...GOLDEN_SEED_RESTAURANTS, ...SF_GOLDEN_SEED_RESTAURANTS],
    defaultMinGolden: 24,
  },
};

export function parseIndexGateRegion(raw?: string | null): IndexGateRegion {
  const normalized = (raw ?? 'scc').trim().toLowerCase().replace(/-/g, '_');
  if (normalized === 'scc' || normalized === 'sf' || normalized === 'bay_area') {
    return normalized;
  }
  throw new Error(
    `Invalid gate region "${raw}". Expected one of: scc, sf, bay_area.`,
  );
}

function resolveDefaultRepoRoot(): string {
  // Works from both indexer/src/eval/indexGate.ts and indexer/dist/eval/indexGate.js
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
}

function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return new Set(rows.map((r) => r.name));
  } catch {
    return new Set();
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE name = ? LIMIT 1`)
    .get(table) as { name?: string } | undefined;
  return Boolean(row?.name);
}

/**
 * Inspects a candidate SQLite menu index DB for all structural quality invariants
 * ($0, < 5s on a 250 MB compacted DB).
 */
export function evaluateIndexStructuralInvariants(
  dbPath: string,
  options: { region?: IndexGateRegion } = {},
): IndexStructuralMetrics {
  const region: IndexGateRegion = options.region ?? 'scc';
  const regionConfig = INDEX_GATE_REGIONS[region];
  const bounds = regionConfig.bounds;

  if (!fs.existsSync(dbPath)) {
    throw new Error(`Candidate index DB not found: ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const qcRow = db.prepare('PRAGMA quick_check(1)').get() as Record<string, string> | undefined;
    const qcVal = qcRow ? Object.values(qcRow)[0] : '';
    const quickCheckOk = String(qcVal).toLowerCase() === 'ok';

    const restaurantCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM restaurants').get() as { c: number }).c,
    );
    const dishCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM dishes').get() as { c: number }).c,
    );
    const mainDishCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM dishes WHERE COALESCE(is_addon, 0) = 0').get() as {
        c: number;
      }).c,
    );

    const hasEmbeddings = tableExists(db, 'dish_embeddings');
    const embeddedMainDishCount = hasEmbeddings
      ? Number(
          (
            db
              .prepare(
                `SELECT COUNT(*) AS c
                 FROM dishes d
                 JOIN dish_embeddings e ON e.dish_id = d.id
                 WHERE COALESCE(d.is_addon, 0) = 0`,
              )
              .get() as { c: number }
          ).c,
        )
      : 0;
    const embeddingCoveragePct =
      mainDishCount > 0
        ? Math.round((embeddedMainDishCount / mainDishCount) * 10000) / 100
        : 0;

    // vibe_cues may live on dishes (enriched schema) or dish_embeddings
    const dishCols = getTableColumns(db, 'dishes');
    const embCols = hasEmbeddings ? getTableColumns(db, 'dish_embeddings') : new Set<string>();
    let hasVibeCuesColumn = false;
    let vibeCuesCount = 0;
    if (dishCols.has('vibe_cues')) {
      hasVibeCuesColumn = true;
      vibeCuesCount = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS c FROM dishes
               WHERE COALESCE(is_addon, 0) = 0
                 AND vibe_cues IS NOT NULL
                 AND TRIM(vibe_cues) <> ''`,
            )
            .get() as { c: number }
        ).c,
      );
    } else if (embCols.has('vibe_cues')) {
      hasVibeCuesColumn = true;
      vibeCuesCount = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS c
               FROM dishes d
               JOIN dish_embeddings e ON e.dish_id = d.id
               WHERE COALESCE(d.is_addon, 0) = 0
                 AND e.vibe_cues IS NOT NULL
                 AND TRIM(e.vibe_cues) <> ''`,
            )
            .get() as { c: number }
        ).c,
      );
    }
    const vibeCueCoveragePct =
      mainDishCount > 0 && hasVibeCuesColumn
        ? Math.round((vibeCuesCount / mainDishCount) * 10000) / 100
        : 0;

    // Duplicate (restaurant_id, normalizeText(raw_name)) detection
    const dishRows = db
      .prepare('SELECT restaurant_id, raw_name FROM dishes')
      .all() as Array<{ restaurant_id: number; raw_name: string }>;
    const seenPairs = new Set<string>();
    let duplicateDishCount = 0;
    for (const row of dishRows) {
      const key = `${row.restaurant_id}::${normalizeText(row.raw_name || '')}`;
      if (seenPairs.has(key)) {
        duplicateDishCount += 1;
      } else {
        seenPairs.add(key);
      }
    }
    const duplicateDishRatePct =
      dishCount > 0 ? Math.round((duplicateDishCount / dishCount) * 10000) / 100 : 0;

    // Wrong-city / out-of-bounds geo hygiene check on restaurants that have dishes
    const restCols = getTableColumns(db, 'restaurants');
    const addressExpr = restCols.has('address') ? 'r.address' : `'' AS address`;
    const postalExpr = restCols.has('postal_code') ? 'r.postal_code' : `'' AS postal_code`;
    const phoneExpr = restCols.has('phone') ? 'r.phone' : `NULL AS phone`;
    const restRows = db
      .prepare(
        `SELECT r.id, r.name, ${addressExpr}, r.city, ${postalExpr}, ${phoneExpr}, r.lat, r.lng, r.website_url,
                (SELECT COUNT(*) FROM dishes d WHERE d.restaurant_id = r.id) AS dish_count
         FROM restaurants r`,
      )
      .all() as Array<{
      id: number;
      name: string;
      address: string | null;
      city: string;
      postal_code: string | null;
      phone: string | null;
      lat: number | null;
      lng: number | null;
      website_url: string | null;
      dish_count: number;
    }>;

    let outOfBoundsCoords = 0;
    let unquarantinedWrongCity = 0;
    for (const r of restRows) {
      if (r.dish_count <= 0) continue;
      if (
        r.lat !== null &&
        r.lng !== null &&
        (r.lat < bounds.minLat ||
          r.lat > bounds.maxLat ||
          r.lng < bounds.minLng ||
          r.lng > bounds.maxLng)
      ) {
        outOfBoundsCoords += 1;
        unquarantinedWrongCity += 1;
        continue;
      }
      if (r.website_url) {
        const assessment = assessUrlGeoFit(r.website_url, {
          name: r.name,
          address: r.address,
          city: r.city,
          postal_code: r.postal_code,
          phone: r.phone,
          state: 'CA',
        });
        if (assessment.verdict === 'reject') {
          unquarantinedWrongCity += 1;
        }
      }
    }

    const ftsRowCount = tableExists(db, 'dishes_fts')
      ? Number((db.prepare('SELECT COUNT(*) AS c FROM dishes_fts').get() as { c: number }).c)
      : 0;
    const ftsCjkRowCount = tableExists(db, 'dishes_fts_cjk')
      ? Number((db.prepare('SELECT COUNT(*) AS c FROM dishes_fts_cjk').get() as { c: number }).c)
      : 0;

    // Regional golden coverage check (by normalized name match)
    const restDishByNormName = new Map<string, number>();
    for (const r of restRows) {
      const k = normalizeText(r.name);
      restDishByNormName.set(k, Math.max(restDishByNormName.get(k) ?? 0, r.dish_count));
    }

    let goldenPresentCount = 0;
    let goldenWithDishesCount = 0;
    const missingGoldenNames: string[] = [];
    for (const g of regionConfig.golden) {
      const normGolden = normalizeText(g.name);
      let matchedDishes: number | undefined = restDishByNormName.get(normGolden);
      if (matchedDishes === undefined) {
        for (const [normName, count] of restDishByNormName.entries()) {
          if (
            normName.includes(normGolden) ||
            (normName.length >= 4 && normGolden.includes(normName))
          ) {
            matchedDishes = Math.max(matchedDishes ?? 0, count);
          }
        }
      }
      if (matchedDishes !== undefined) {
        goldenPresentCount += 1;
        if (matchedDishes > 0) goldenWithDishesCount += 1;
        else missingGoldenNames.push(`${g.name} (0 dishes)`);
      } else {
        missingGoldenNames.push(g.name);
      }
    }

    return {
      quickCheckOk,
      region,
      restaurantCount,
      dishCount,
      mainDishCount,
      embeddedMainDishCount,
      embeddingCoveragePct,
      vibeCueCoveragePct,
      hasVibeCuesColumn,
      duplicateDishCount,
      duplicateDishRatePct,
      unquarantinedWrongCity,
      outOfBoundsCoords,
      ftsRowCount,
      ftsCjkRowCount,
      goldenPresentCount,
      goldenWithDishesCount,
      goldenTotal: regionConfig.golden.length,
      missingGoldenNames,
    };
  } finally {
    db.close();
  }
}

/**
 * Clean CLI subprocess contract: invokes `server/src/eval/runTier0Eval.ts` against a
 * SQLite DB path and parses the normalized EvalRunRecord JSON from stdout.
 * Preserves the zero-source-coupling boundary between `indexer/` and `server/`.
 */
export function runServerTier0Subprocess(
  dbPath: string,
  offline: boolean,
  maxBudgetUsd?: number,
  repoRoot?: string,
): Tier0EvalSubprocessRecord {
  const root = repoRoot ?? resolveDefaultRepoRoot();
  const scriptPath = path.join(root, 'server', 'src', 'eval', 'runTier0Eval.ts');
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Server Tier 0 eval script not found at ${scriptPath}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-index-gate-record-'));
  const recordOutPath = path.join(tmpDir, 'record.json');
  try {
    const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
    const cmd = fs.existsSync(tsxBin) ? tsxBin : 'npx';
    const args = [
      ...(fs.existsSync(tsxBin) ? [] : ['tsx']),
      scriptPath,
      '--db',
      path.resolve(dbPath),
      '--record-out',
      recordOutPath,
      '--no-save',
      ...(offline ? ['--skip-llm'] : []),
      ...(maxBudgetUsd !== undefined ? ['--max-budget-usd', String(maxBudgetUsd)] : []),
    ];

    execFileSync(cmd, args, {
      cwd: path.join(root, 'server'),
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (!fs.existsSync(recordOutPath)) {
      throw new Error('Server Tier 0 eval subprocess did not write record JSON output');
    }
    const parsed = JSON.parse(fs.readFileSync(recordOutPath, 'utf8')) as Tier0EvalSubprocessRecord;
    if (!parsed || typeof parsed.metrics !== 'object') {
      throw new Error('Server Tier 0 eval subprocess returned invalid EvalRunRecord JSON');
    }
    return parsed;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function runIndexGate(options: RunIndexGateOptions): IndexGateReport {
  const region: IndexGateRegion = options.region ?? 'scc';
  const regionConfig = INDEX_GATE_REGIONS[region];
  const structural = evaluateIndexStructuralInvariants(options.candidatePath, { region });
  const failures: string[] = [];
  const warnings: string[] = [];

  const maxDupRate = options.maxDuplicateRatePct ?? 0.5;
  const minVibeCov = options.minVibeCueCoveragePct ?? 98;
  const minEmbCov = options.minEmbeddingCoveragePct ?? 99;
  const minGolden =
    options.minGoldenWithDishes ??
    (structural.restaurantCount >= 100 ? regionConfig.defaultMinGolden : 0);

  if (!structural.quickCheckOk) {
    failures.push('SQLite PRAGMA quick_check failed (corrupt database artifact)');
  }
  if (structural.restaurantCount === 0 || structural.dishCount === 0) {
    failures.push(
      `Empty index artifact (restaurants=${structural.restaurantCount}, dishes=${structural.dishCount})`,
    );
  }
  if (structural.ftsRowCount < structural.dishCount) {
    failures.push(
      `FTS5 index incomplete: dishes_fts has ${structural.ftsRowCount} rows vs ${structural.dishCount} dishes`,
    );
  }
  if (structural.unquarantinedWrongCity > 0) {
    failures.push(
      `${structural.unquarantinedWrongCity} unquarantined wrong-city / out-of-bounds restaurant(s) with dishes`,
    );
  }
  if (structural.duplicateDishRatePct > maxDupRate) {
    failures.push(
      `Duplicate dish rate ${structural.duplicateDishRatePct}% exceeds hard max ${maxDupRate}% (${structural.duplicateDishCount} duplicates)`,
    );
  } else if (structural.duplicateDishRatePct > 0.1) {
    warnings.push(
      `Duplicate dish rate ${structural.duplicateDishRatePct}% exceeds soft target 0.1%`,
    );
  }
  if (structural.embeddingCoveragePct < minEmbCov) {
    failures.push(
      `Embedding coverage ${structural.embeddingCoveragePct}% < hard min ${minEmbCov}% (${structural.embeddedMainDishCount}/${structural.mainDishCount} main dishes)`,
    );
  }
  if (structural.hasVibeCuesColumn && structural.vibeCueCoveragePct < minVibeCov) {
    failures.push(
      `vibe_cues coverage ${structural.vibeCueCoveragePct}% < hard min ${minVibeCov}%`,
    );
  } else if (!structural.hasVibeCuesColumn) {
    warnings.push('No vibe_cues column found on candidate DB; skipping vibe_cues coverage check');
  }
  if (minGolden > 0 && structural.goldenWithDishesCount < minGolden) {
    failures.push(
      `Golden coverage ${structural.goldenWithDishesCount}/${structural.goldenTotal} < required ${minGolden} (missing: ${structural.missingGoldenNames.slice(0, 6).join(', ')})`,
    );
  }

  let counterfactual: CounterfactualDiff | null = null;
  if (!options.structuralOnly) {
    const offline = Boolean(options.offline);
    const runner =
      options.runTier0Fn ??
      ((dbPath, isOff, budget) =>
        runServerTier0Subprocess(dbPath, isOff, budget, options.repoRoot));

    const candidateRec = runner(options.candidatePath, offline, options.maxBudgetUsd);
    const remainingBudgetUsd =
      options.maxBudgetUsd !== undefined
        ? Math.max(
            0,
            Math.round((options.maxBudgetUsd - (candidateRec.estimatedCostUsd ?? 0)) * 1_000_000) /
              1_000_000,
          )
        : undefined;
    const prodRec = options.prodPath
      ? runner(options.prodPath, offline, remainingBudgetUsd)
      : null;

    const cfFailures: string[] = [];
    const cfWarnings: string[] = [];

    const candTraps = candidateRec.metrics.totalConfirmedTrapHits ?? 0;
    const prodTraps = prodRec ? prodRec.metrics.totalConfirmedTrapHits ?? 0 : 0;
    const candidateNewTraps = Math.max(0, candTraps - prodTraps);

    if (candTraps > 0) {
      cfFailures.push(
        `Candidate DB triggered ${candTraps} confirmed false-positive trap(s) (prod=${prodTraps})`,
      );
    }
    if ((candidateRec.metrics.tierOrderViolations ?? 0) > 0) {
      cfFailures.push('Candidate DB produced tier ordering violation(s)');
    }
    if ((candidateRec.metrics.abstentionViolations ?? 0) > 0) {
      cfFailures.push('Candidate DB produced abstention violation(s)');
    }

    const candRecall = candidateRec.metrics.expectedSignalRecallPct ?? 0;
    const prodRecall = prodRec ? prodRec.metrics.expectedSignalRecallPct ?? 0 : null;
    const totalCases = Math.max(1, candidateRec.metrics.totalCases ?? 18);
    const oneQueryPct = Math.round((100 / totalCases) * 10) / 10;
    const recallDeltaPct =
      prodRecall !== null ? Math.round((candRecall - prodRecall) * 10) / 10 : null;

    if (recallDeltaPct !== null && recallDeltaPct < -(oneQueryPct + 0.1)) {
      cfFailures.push(
        `Candidate recall dropped by ${Math.abs(recallDeltaPct)}% vs prod (${prodRecall}% -> ${candRecall}%, > 1 query drop)`,
      );
    }

    const candMrr = candidateRec.metrics.mrrAt5 ?? 0;
    const prodMrr = prodRec ? prodRec.metrics.mrrAt5 ?? 0 : null;
    const mrrDelta = prodMrr !== null ? Math.round((candMrr - prodMrr) * 1000) / 1000 : null;
    if (mrrDelta !== null && mrrDelta < -0.03) {
      cfWarnings.push(
        `Candidate MRR@5 dropped by ${Math.abs(mrrDelta)} vs prod (${prodMrr} -> ${candMrr})`,
      );
    }

    const candNdcg = candidateRec.metrics.ndcgAt5 ?? 0;
    const prodNdcg = prodRec ? prodRec.metrics.ndcgAt5 ?? 0 : null;
    const ndcgDelta = prodNdcg !== null ? Math.round((candNdcg - prodNdcg) * 1000) / 1000 : null;

    counterfactual = {
      mode: offline ? 'offline' : 'live',
      candidate: candidateRec,
      prod: prodRec,
      candidateNewTraps,
      recallDeltaPct,
      mrrDelta,
      ndcgDelta,
      failures: cfFailures,
      warnings: cfWarnings,
    };

    failures.push(...cfFailures);
    warnings.push(...cfWarnings);
  }

  return {
    candidatePath: options.candidatePath,
    prodPath: options.prodPath ?? null,
    timestamp: new Date().toISOString(),
    passed: failures.length === 0,
    structural,
    counterfactual,
    failures,
    warnings,
  };
}

export function formatIndexGateReport(report: IndexGateReport): string {
  const s = report.structural;
  const lines: string[] = [];
  lines.push(`=== DishMap Index Release Gate: ${report.passed ? 'PASS' : 'FAIL'} ===`);
  lines.push(`Candidate: ${report.candidatePath}`);
  lines.push(`Region:    ${s.region}`);
  if (report.prodPath) lines.push(`Prod DB:   ${report.prodPath}`);
  lines.push('');
  lines.push('Structural Invariants:');
  lines.push(`  SQLite quick_check:  ${s.quickCheckOk ? 'OK' : 'FAIL'}`);
  lines.push(`  Restaurants/Dishes:  ${s.restaurantCount} restaurants | ${s.dishCount} dishes (${s.mainDishCount} main)`);
  lines.push(`  FTS5 / FTS5 CJK:     ${s.ftsRowCount} / ${s.ftsCjkRowCount}`);
  lines.push(`  Embedding coverage:  ${s.embeddingCoveragePct}% (${s.embeddedMainDishCount}/${s.mainDishCount})`);
  lines.push(`  vibe_cues coverage:  ${s.hasVibeCuesColumn ? `${s.vibeCueCoveragePct}%` : 'n/a'}`);
  lines.push(`  Duplicate dish rate: ${s.duplicateDishRatePct}% (${s.duplicateDishCount} rows)`);
  lines.push(`  Wrong-city / OOB:    ${s.unquarantinedWrongCity} (${s.outOfBoundsCoords} OOB coords)`);
  lines.push(`  Golden coverage:     ${s.goldenWithDishesCount}/${s.goldenTotal} with dishes`);

  if (report.counterfactual) {
    const cf = report.counterfactual;
    lines.push('');
    lines.push(`Counterfactual Retrieval Gate (${cf.mode}):`);
    lines.push(
      `  Candidate: FP traps=${cf.candidate.metrics.totalConfirmedTrapHits ?? 0}, Recall=${cf.candidate.metrics.expectedSignalRecallPct ?? 0}%, MRR@5=${cf.candidate.metrics.mrrAt5 ?? 0}, NDCG@5=${cf.candidate.metrics.ndcgAt5 ?? 0}, Cost=$${cf.candidate.estimatedCostUsd.toFixed(4)}`,
    );
    if (cf.prod) {
      lines.push(
        `  Prod DB:   FP traps=${cf.prod.metrics.totalConfirmedTrapHits ?? 0}, Recall=${cf.prod.metrics.expectedSignalRecallPct ?? 0}%, MRR@5=${cf.prod.metrics.mrrAt5 ?? 0}, NDCG@5=${cf.prod.metrics.ndcgAt5 ?? 0}`,
      );
      lines.push(
        `  Delta:     newTraps=${cf.candidateNewTraps}, recall=${cf.recallDeltaPct ?? 0}%, MRR@5=${cf.mrrDelta ?? 0}, NDCG@5=${cf.ndcgDelta ?? 0}`,
      );
    }
  }

  if (report.failures.length > 0) {
    lines.push('');
    lines.push('FAILURES:');
    for (const f of report.failures) lines.push(`  - ${f}`);
  }
  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('WARNINGS:');
    for (const w of report.warnings) lines.push(`  - ${w}`);
  }

  return lines.join('\n');
}
