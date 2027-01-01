import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  evaluateIndexStructuralInvariants,
  formatIndexGateReport,
  runIndexGate,
  runServerTier0Subprocess,
  type Tier0EvalSubprocessRecord,
} from './eval/indexGate.js';

function createTempIndexDb(options: {
  withDuplicates?: boolean;
  withWrongCity?: boolean;
  withLegitCityNameBrand?: boolean;
  missingEmbeddings?: boolean;
  missingVibeCues?: boolean;
} = {}): { dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-index-gate-test-'));
  const dbPath = path.join(dir, 'candidate.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT 'SAN JOSE',
      postal_code TEXT NOT NULL DEFAULT '95122',
      lat REAL,
      lng REAL,
      phone TEXT,
      website_url TEXT,
      source_type TEXT
    );
    CREATE TABLE dishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL,
      raw_name TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      native_name TEXT,
      category TEXT,
      description TEXT,
      price_raw TEXT,
      price_min_cents INTEGER,
      is_addon INTEGER NOT NULL DEFAULT 0,
      flavor_tags TEXT NOT NULL DEFAULT '[]',
      dietary_tags TEXT NOT NULL DEFAULT '[]',
      vibe_cues TEXT,
      source_url TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE dishes_fts USING fts5(
      raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
      content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
    );
    CREATE VIRTUAL TABLE dishes_fts_cjk USING fts5(cjk_tokens, tokenize='unicode61');
    CREATE TABLE dish_embeddings (
      dish_id INTEGER PRIMARY KEY,
      model_id TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vector_i8 BLOB NOT NULL,
      l2_norm REAL NOT NULL,
      vibe_cues TEXT
    );
  `);

  const r1 = db
    .prepare(
      `INSERT INTO restaurants (name, city, lat, lng, website_url)
       VALUES (?, 'SAN JOSE', ?, ?, ?) RETURNING id`,
    )
    .get(
      options.withLegitCityNameBrand ? 'NEW YORK STYLE PIZZA' : 'Bui Vien',
      37.3316,
      -121.8568,
      options.withWrongCity
        ? 'https://www.phopasteurboston.net/menu-boston.html'
        : options.withLegitCityNameBrand
          ? 'https://www.newyorkstylepizza.com/menu'
          : 'https://eatbuivien.com/menu',
    ) as { id: number };

  const dishes = [
    { name: 'Súp Măng Cua', canon: 'Súp Cua' },
    { name: 'Bún Bò Huế', canon: 'Bún Bò Huế' },
    ...(options.withDuplicates ? [{ name: 'Súp Măng Cua', canon: 'Súp Cua' }] : []),
  ];

  const vec = new Uint8Array(new Int8Array([10, 20, 30, 40]).buffer);
  for (let i = 0; i < dishes.length; i++) {
    const d = dishes[i];
    const vibe = options.missingVibeCues && i === 0 ? null : 'warm savory comforting broth';
    const dRow = db
      .prepare(
        `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, vibe_cues, source_url)
         VALUES (?, ?, ?, 'Tasty dish', 0, ?, 'https://eatbuivien.com/menu') RETURNING id`,
      )
      .get(r1.id, d.name, d.canon, vibe) as { id: number };

    db.prepare(
      `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
       VALUES (?, ?, ?, '', 'Tasty dish', '', '')`,
    ).run(dRow.id, d.name, d.canon);

    if (!(options.missingEmbeddings && i === 0)) {
      db.prepare(
        `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm, vibe_cues)
         VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, 54.77, ?)`,
      ).run(dRow.id, `hash-${dRow.id}`, vec, vibe);
    }
  }

  db.close();
  return {
    dbPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function mockTier0(overrides: Partial<Tier0EvalSubprocessRecord['metrics']> = {}): Tier0EvalSubprocessRecord {
  return {
    suite: 'tier0-real-db',
    passed: true,
    estimatedCostUsd: 0.04,
    metrics: {
      totalCases: 20,
      totalConfirmedTrapHits: 0,
      expectedSignalRecallPct: 95,
      mrrAt5: 0.92,
      ndcgAt5: 0.91,
      tierOrderViolations: 0,
      abstentionViolations: 0,
      ...overrides,
    },
    failures: [],
    warnings: [],
  };
}

describe('Indexer Counterfactual Release Gate (3B)', () => {
  it('passes structural + counterfactual gate on a clean DB with matching prod metrics', () => {
    const clean = createTempIndexDb();
    try {
      const s = evaluateIndexStructuralInvariants(clean.dbPath);
      assert.equal(s.quickCheckOk, true);
      assert.equal(s.duplicateDishCount, 0);
      assert.equal(s.embeddingCoveragePct, 100);
      assert.equal(s.vibeCueCoveragePct, 100);
      assert.equal(s.unquarantinedWrongCity, 0);

      const report = runIndexGate({
        candidatePath: clean.dbPath,
        prodPath: clean.dbPath,
        offline: true,
        runTier0Fn: () => mockTier0(),
      });
      assert.equal(report.passed, true);
      assert.equal(report.failures.length, 0);
      assert.match(formatIndexGateReport(report), /PASS/);
    } finally {
      clean.cleanup();
    }
  });

  it('blocks corrupt/dirty candidate DBs (duplicates, wrong-city URLs, missing embeddings/vibe_cues)', () => {
    const dirty = createTempIndexDb({
      withDuplicates: true,
      withWrongCity: true,
      missingEmbeddings: true,
      missingVibeCues: true,
    });
    try {
      const report = runIndexGate({
        candidatePath: dirty.dbPath,
        structuralOnly: true,
      });
      assert.equal(report.passed, false);
      assert.ok(report.failures.some((f) => f.includes('Duplicate dish rate')));
      assert.ok(report.failures.some((f) => f.includes('wrong-city')));
      assert.ok(report.failures.some((f) => f.includes('Embedding coverage')));
      assert.ok(report.failures.some((f) => f.includes('vibe_cues coverage')));
    } finally {
      dirty.cleanup();
    }
  });

  it('does not false-positive on legitimate Bay Area brands whose name contains a US city (e.g. New York Style Pizza)', () => {
    const legit = createTempIndexDb({ withLegitCityNameBrand: true });
    try {
      const s = evaluateIndexStructuralInvariants(legit.dbPath);
      assert.equal(s.unquarantinedWrongCity, 0);
      const report = runIndexGate({
        candidatePath: legit.dbPath,
        structuralOnly: true,
      });
      assert.equal(report.passed, true);
    } finally {
      legit.cleanup();
    }
  });

  it('blocks counterfactual promotion when candidate introduces FP traps, drops recall > 1 query, and deducts candidate spend from prod budget', () => {
    const cand = createTempIndexDb();
    const prod = createTempIndexDb();
    const budgetsSeen: Array<number | undefined> = [];
    try {
      const report = runIndexGate({
        candidatePath: cand.dbPath,
        prodPath: prod.dbPath,
        offline: false,
        maxBudgetUsd: 0.5,
        runTier0Fn: (dbPath, _offline, budget) => {
          budgetsSeen.push(budget);
          return dbPath === cand.dbPath
            ? mockTier0({ totalConfirmedTrapHits: 2, expectedSignalRecallPct: 80, mrrAt5: 0.85 })
            : mockTier0({ totalConfirmedTrapHits: 0, expectedSignalRecallPct: 95, mrrAt5: 0.92 });
        },
      });
      assert.equal(report.passed, false);
      assert.ok(report.failures.some((f) => f.includes('false-positive trap')));
      assert.ok(report.failures.some((f) => f.includes('recall dropped')));
      assert.ok(report.warnings.some((w) => w.includes('MRR@5 dropped')));
      assert.deepEqual(budgetsSeen, [0.5, 0.46]);
    } finally {
      cand.cleanup();
      prod.cleanup();
    }
  });

  it('runServerTier0Subprocess parses EvalRunRecord JSON cleanly via --record-out despite stdout logs', () => {
    const clean = createTempIndexDb();
    try {
      const rec = runServerTier0Subprocess(clean.dbPath, true);
      assert.equal(rec.suite, 'tier0-real-db');
      assert.equal(typeof rec.metrics.totalCases, 'number');
      assert.ok(rec.metrics.totalCases > 0);
    } finally {
      clean.cleanup();
    }
  });

  it('supports sf and bay_area coordinate bounds and regional golden lists without false OOB flags', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-index-gate-sf-'));
    const dbPath = path.join(dir, 'bay-area.db');
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE restaurants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          address TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT 'SAN FRANCISCO',
          postal_code TEXT NOT NULL DEFAULT '94110',
          lat REAL,
          lng REAL,
          phone TEXT,
          website_url TEXT,
          source_type TEXT
        );
        CREATE TABLE dishes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          restaurant_id INTEGER NOT NULL,
          raw_name TEXT NOT NULL,
          canonical_name TEXT NOT NULL,
          native_name TEXT,
          category TEXT,
          description TEXT,
          price_raw TEXT,
          price_min_cents INTEGER,
          is_addon INTEGER NOT NULL DEFAULT 0,
          flavor_tags TEXT NOT NULL DEFAULT '[]',
          dietary_tags TEXT NOT NULL DEFAULT '[]',
          vibe_cues TEXT,
          source_url TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE dishes_fts USING fts5(
          raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
          content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
        );
        CREATE VIRTUAL TABLE dishes_fts_cjk USING fts5(cjk_tokens, tokenize='unicode61');
        CREATE TABLE dish_embeddings (
          dish_id INTEGER PRIMARY KEY,
          model_id TEXT NOT NULL,
          dims INTEGER NOT NULL,
          text_hash TEXT NOT NULL,
          vector_i8 BLOB NOT NULL,
          l2_norm REAL NOT NULL,
          vibe_cues TEXT
        );
      `);
      const vec = new Uint8Array(new Int8Array([10, 20, 30, 40]).buffer);
      const rScc = db
        .prepare(
          `INSERT INTO restaurants (name, city, postal_code, lat, lng, website_url)
           VALUES ('Bui Vien', 'SAN JOSE', '95122', 37.3316, -121.8568, 'https://eatbuivien.com/menu') RETURNING id`,
        )
        .get() as { id: number };
      const rSf = db
        .prepare(
          `INSERT INTO restaurants (name, city, postal_code, lat, lng, website_url)
           VALUES ('Tartine Bakery', 'SAN FRANCISCO', '94110', 37.7614, -122.4241, 'https://tartinebakery.com/') RETURNING id`,
        )
        .get() as { id: number };
      for (const [rid, rawName, url] of [
        [rScc.id, 'Súp Măng Cua', 'https://eatbuivien.com/menu'],
        [rSf.id, 'Morning Bun', 'https://tartinebakery.com/'],
      ] as const) {
        const d = db
          .prepare(
            `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, is_addon, vibe_cues, source_url)
             VALUES (?, ?, ?, 'Signature dish', 0, 'warm comforting', ?) RETURNING id`,
          )
          .get(rid, rawName, rawName, url) as { id: number };
        db.prepare(
          `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
           VALUES (?, ?, ?, '', 'Signature dish', '', '')`,
        ).run(d.id, rawName, rawName);
        db.prepare(
          `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm, vibe_cues)
           VALUES (?, 'cohere.embed-multilingual-v3', 4, ?, ?, 54.77, 'warm comforting')`,
        ).run(d.id, `h-${d.id}`, vec);
      }
      db.close();

      // Default scc bounds flag Tartine Bakery (lat 37.7614) as out-of-bounds
      const sccReport = runIndexGate({ candidatePath: dbPath, structuralOnly: true, region: 'scc' });
      assert.equal(sccReport.passed, false);
      assert.equal(sccReport.structural.outOfBoundsCoords, 1);

      // bay_area bounds accept both SCC and SF and count both golden lists (36 total)
      const bayReport = runIndexGate({ candidatePath: dbPath, structuralOnly: true, region: 'bay_area' });
      assert.equal(bayReport.passed, true);
      assert.equal(bayReport.structural.outOfBoundsCoords, 0);
      assert.equal(bayReport.structural.goldenTotal, 36);
      assert.equal(bayReport.structural.goldenWithDishesCount, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
