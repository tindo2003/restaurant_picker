import type { DatabaseSync } from 'node:sqlite';
import {
  DISHES_FTS_CJK_CREATE_SQL,
  DISHES_FTS_COLUMNS,
  DISHES_FTS_CREATE_SQL,
  rebuildDishFtsIndexes,
} from './fts.js';

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT NOT NULL UNIQUE,
      overture_id TEXT,
      source TEXT NOT NULL DEFAULT 'scc_deh',
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT 'SAN JOSE',
      postal_code TEXT NOT NULL DEFAULT '',
      lat REAL,
      lng REAL,
      phone TEXT,
      website_url TEXT,
      website_source TEXT,
      source_type TEXT,
      fallback_url TEXT,
      is_golden INTEGER NOT NULL DEFAULT 0,
      golden_note TEXT,
      crawl_status TEXT NOT NULL DEFAULT 'pending',
      last_crawled_at TEXT,
      error_reason TEXT,
      priority_score REAL NOT NULL DEFAULT 0,
      reddit_thread_count INTEGER NOT NULL DEFAULT 0,
      priority_updated_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_restaurants_zip ON restaurants(postal_code);
    CREATE INDEX IF NOT EXISTS idx_restaurants_status ON restaurants(crawl_status);
    CREATE INDEX IF NOT EXISTS idx_restaurants_golden ON restaurants(is_golden);
    CREATE INDEX IF NOT EXISTS idx_restaurants_lat_lng ON restaurants(lat, lng);

    CREATE TABLE IF NOT EXISTS crawl_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      stage TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_run_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(restaurant_id, stage)
    );

    CREATE INDEX IF NOT EXISTS idx_crawl_jobs_stage_status ON crawl_jobs(stage, status);

    CREATE TABLE IF NOT EXISTS menu_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      source_url TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'official_site',
      fetch_tier TEXT NOT NULL,
      raw_text TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      char_count INTEGER NOT NULL,
      cache_path TEXT,
      page_count INTEGER NOT NULL DEFAULT 1,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(restaurant_id, source_url)
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_restaurant ON menu_snapshots(restaurant_id);
    CREATE INDEX IF NOT EXISTS idx_snapshots_hash ON menu_snapshots(content_hash);

    CREATE TABLE IF NOT EXISTS extraction_state (
      restaurant_id INTEGER PRIMARY KEY REFERENCES restaurants(id) ON DELETE CASCADE,
      combined_hash TEXT NOT NULL,
      dish_count INTEGER NOT NULL DEFAULT 0,
      extracted_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS dishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
      snapshot_id INTEGER NOT NULL REFERENCES menu_snapshots(id) ON DELETE CASCADE,
      raw_name TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      native_name TEXT,
      category TEXT,
      description TEXT,
      price_raw TEXT,
      price_min_cents INTEGER,
      price_max_cents INTEGER,
      variants_json TEXT NOT NULL DEFAULT '[]',
      is_addon INTEGER NOT NULL DEFAULT 0,
      flavor_tags TEXT NOT NULL DEFAULT '[]',
      dietary_tags TEXT NOT NULL DEFAULT '[]',
      source_url TEXT NOT NULL,
      source_urls_json TEXT NOT NULL DEFAULT '[]',
      extracted_at TEXT NOT NULL DEFAULT (datetime('now')),
      canonical_concept TEXT,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      dish_format TEXT,
      vibe_cues TEXT,
      enriched_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
    CREATE INDEX IF NOT EXISTS idx_dishes_addon ON dishes(is_addon);

    ${DISHES_FTS_CJK_CREATE_SQL}

    CREATE TABLE IF NOT EXISTS dish_embeddings (
      dish_id INTEGER PRIMARY KEY REFERENCES dishes(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vector_i8 BLOB NOT NULL,
      l2_norm REAL NOT NULL,
      vibe_cues TEXT,
      embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_dish_embeddings_model ON dish_embeddings(model_id);

    CREATE TABLE IF NOT EXISTS run_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      restaurants_processed INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      grounding_calls INTEGER NOT NULL DEFAULT 0,
      serpapi_calls INTEGER NOT NULL DEFAULT 0,
      brightdata_sessions INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Non-destructive migration for existing menus.db files created before serpapi_calls / brightdata_sessions
  const metricCols = new Set(
    (
      db.prepare(`PRAGMA table_info(run_metrics)`).all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  if (!metricCols.has('serpapi_calls')) {
    db.exec(
      `ALTER TABLE run_metrics ADD COLUMN serpapi_calls INTEGER NOT NULL DEFAULT 0;`,
    );
  }
  if (!metricCols.has('brightdata_sessions')) {
    db.exec(
      `ALTER TABLE run_metrics ADD COLUMN brightdata_sessions INTEGER NOT NULL DEFAULT 0;`,
    );
  }

  // Non-destructive migration for existing menus.db files created before mention-priority columns
  const restaurantCols = new Set(
    (
      db.prepare(`PRAGMA table_info(restaurants)`).all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  const restaurantColumnMigrations: Array<{ name: string; ddl: string }> = [
    {
      name: 'priority_score',
      ddl: 'ALTER TABLE restaurants ADD COLUMN priority_score REAL NOT NULL DEFAULT 0;',
    },
    {
      name: 'reddit_thread_count',
      ddl: 'ALTER TABLE restaurants ADD COLUMN reddit_thread_count INTEGER NOT NULL DEFAULT 0;',
    },
    {
      name: 'priority_updated_at',
      ddl: 'ALTER TABLE restaurants ADD COLUMN priority_updated_at TEXT;',
    },
  ];
  for (const mig of restaurantColumnMigrations) {
    if (!restaurantCols.has(mig.name)) {
      db.exec(mig.ddl);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_restaurants_priority ON restaurants(is_golden DESC, priority_score DESC, id ASC);
  `);

  // Non-destructive migration for existing menus.db files created before Phase 2 dish enrichment columns
  const dishCols = new Set(
    (
      db.prepare(`PRAGMA table_info(dishes)`).all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  const dishColumnMigrations: Array<{ name: string; ddl: string }> = [
    { name: 'canonical_concept', ddl: 'ALTER TABLE dishes ADD COLUMN canonical_concept TEXT;' },
    { name: 'aliases_json', ddl: `ALTER TABLE dishes ADD COLUMN aliases_json TEXT NOT NULL DEFAULT '[]';` },
    { name: 'dish_format', ddl: 'ALTER TABLE dishes ADD COLUMN dish_format TEXT;' },
    { name: 'vibe_cues', ddl: 'ALTER TABLE dishes ADD COLUMN vibe_cues TEXT;' },
    { name: 'enriched_at', ddl: 'ALTER TABLE dishes ADD COLUMN enriched_at TEXT;' },
  ];
  for (const mig of dishColumnMigrations) {
    if (!dishCols.has(mig.name)) {
      db.exec(mig.ddl);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_dishes_enriched ON dishes(enriched_at);
    CREATE INDEX IF NOT EXISTS idx_dishes_format ON dishes(dish_format);
  `);

  // Create or migrate dishes_fts to the 9-column schema cleanly
  const ftsExists = Boolean(
    db
      .prepare(
        `SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'dishes_fts'`,
      )
      .get(),
  );

  if (!ftsExists) {
    db.exec(DISHES_FTS_CREATE_SQL);
    const dishCountRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM dishes`)
      .get() as { cnt: number };
    if ((dishCountRow?.cnt ?? 0) > 0) {
      rebuildDishFtsIndexes(db);
    }
  } else {
    const ftsCols = (
      db.prepare(`PRAGMA table_info(dishes_fts)`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    const expectedCols: readonly string[] = DISHES_FTS_COLUMNS;
    const schemaMatches =
      ftsCols.length === expectedCols.length &&
      ftsCols.every((col, idx) => col === expectedCols[idx]);
    if (!schemaMatches) {
      db.exec(`DROP TABLE IF EXISTS dishes_fts;`);
      db.exec(DISHES_FTS_CREATE_SQL);
      rebuildDishFtsIndexes(db);
    }
  }
}
