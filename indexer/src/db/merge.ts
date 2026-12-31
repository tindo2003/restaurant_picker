import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DISHES_FTS_CJK_CREATE_SQL,
  DISHES_FTS_CREATE_SQL,
  rebuildDishFtsIndexes,
} from './fts.js';

export interface MergeCompactedDbsOptions {
  /** Base compacted DB whose restaurant/dish IDs MUST be preserved verbatim (e.g. scc-menus-compact.db). */
  basePath: string;
  /** Secondary compacted DB to append at strictly higher IDs (e.g. sf-menus-compact.db). */
  appendPath: string;
  /** Destination path for the merged, compacted, VACUUMed SQLite artifact. */
  outPath: string;
}

export interface MergeCompactedDbsSummary {
  basePath: string;
  appendPath: string;
  outputPath: string;
  outputBytes: number;
  durationMs: number;
  quickCheckOk: boolean;
  foreignKeyErrors: number;
  baseAnchorsVerified: number;
  baseCounts: {
    restaurants: number;
    dishes: number;
    dishEmbeddings: number;
    maxRestaurantId: number;
    maxDishId: number;
  };
  appendedCounts: {
    restaurants: number;
    skippedDuplicateRestaurants: number;
    dishes: number;
    dishEmbeddings: number;
  };
  mergedCounts: {
    restaurants: number;
    dishes: number;
    mainDishes: number;
    dishEmbeddings: number;
    dishesFts: number;
    dishesFtsCjk: number;
  };
}

/**
 * Append-merges `appendPath` (e.g. SF) onto `basePath` (e.g. SCC) into a fresh
 * deployable compacted SQLite artifact while strictly preserving EVERY existing
 * `basePath` `restaurants.id`, `dishes.id`, and `dish_embeddings.dish_id`.
 *
 * Preserving base IDs keeps production `restaurant_place_links` (`<shard>:<id>`)
 * warm and ensures `LocalMenuIndex`'s 50-anchor ID-generation check passes with
 * zero cache invalidations.
 */
export function mergeCompactedMenuDbs(
  options: MergeCompactedDbsOptions,
): MergeCompactedDbsSummary {
  const start = Date.now();
  const resolvedBase = path.resolve(options.basePath);
  const resolvedAppend = path.resolve(options.appendPath);
  const resolvedOut = path.resolve(options.outPath);

  if (!fs.existsSync(resolvedBase)) {
    throw new Error(`Base DB not found: ${resolvedBase}`);
  }
  if (!fs.existsSync(resolvedAppend)) {
    throw new Error(`Append DB not found: ${resolvedAppend}`);
  }
  if (resolvedOut === resolvedBase || resolvedOut === resolvedAppend) {
    throw new Error(
      `Refusing to overwrite input DB in-place (${resolvedOut}); specify a distinct --out path.`,
    );
  }

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const tmpPath = `${resolvedOut}.tmp-${process.pid}-${Date.now()}`;

  const baseDb = new DatabaseSync(resolvedBase, { readOnly: true });
  const appendDb = new DatabaseSync(resolvedAppend, { readOnly: true });
  const targetDb = new DatabaseSync(tmpPath);

  try {
    targetDb.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = OFF;
      PRAGMA foreign_keys = OFF;

      CREATE TABLE restaurants (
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
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX idx_restaurants_zip ON restaurants(postal_code);
      CREATE INDEX idx_restaurants_status ON restaurants(crawl_status);
      CREATE INDEX idx_restaurants_golden ON restaurants(is_golden);
      CREATE INDEX idx_restaurants_lat_lng ON restaurants(lat, lng);

      CREATE TABLE dishes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        snapshot_id INTEGER NOT NULL,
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

      CREATE INDEX idx_dishes_restaurant ON dishes(restaurant_id);
      CREATE INDEX idx_dishes_addon ON dishes(is_addon);
      CREATE INDEX idx_dishes_enriched ON dishes(enriched_at);
      CREATE INDEX idx_dishes_format ON dishes(dish_format);

      ${DISHES_FTS_CREATE_SQL}
      ${DISHES_FTS_CJK_CREATE_SQL}

      CREATE TABLE dish_embeddings (
        dish_id INTEGER PRIMARY KEY REFERENCES dishes(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        text_hash TEXT NOT NULL,
        vector_i8 BLOB NOT NULL,
        l2_norm REAL NOT NULL,
        vibe_cues TEXT,
        embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX idx_dish_embeddings_model ON dish_embeddings(model_id);
    `);

    const insertRest = targetDb.prepare(`
      INSERT INTO restaurants (
        id, external_id, overture_id, source, name, normalized_name,
        address, city, postal_code, lat, lng, phone,
        website_url, website_source, source_type, fallback_url,
        is_golden, golden_note, crawl_status, last_crawled_at,
        error_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertDish = targetDb.prepare(`
      INSERT INTO dishes (
        id, restaurant_id, snapshot_id, raw_name, canonical_name, native_name,
        category, description, price_raw, price_min_cents, price_max_cents,
        variants_json, is_addon, flavor_tags, dietary_tags,
        source_url, source_urls_json, extracted_at,
        canonical_concept, aliases_json, dish_format, vibe_cues, enriched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertEmb = targetDb.prepare(`
      INSERT INTO dish_embeddings (
        dish_id, model_id, dims, text_hash, vector_i8, l2_norm, vibe_cues, embedded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const existingExternalIds = new Set<string>();
    const existingOvertureIds = new Set<string>();
    const baseDishIds = new Set<number>();

    let baseRestaurants = 0;
    let baseDishes = 0;
    let baseEmbeddings = 0;
    let maxBaseRestaurantId = 0;
    let maxBaseDishId = 0;

    let appendedRestaurants = 0;
    let skippedDuplicateRestaurants = 0;
    let appendedDishes = 0;
    let appendedEmbeddings = 0;
    let mainDishesTotal = 0;
    let ftsRows = 0;

    const restIdMap = new Map<number, number>();
    const dishIdMap = new Map<number, number>();

    targetDb.exec('BEGIN');
    try {
      // 1. Copy base DB verbatim, strictly preserving every ID
      for (const r of baseDb
        .prepare(`SELECT * FROM restaurants ORDER BY id ASC`)
        .iterate() as IterableIterator<Record<string, unknown>>) {
        const id = Number(r.id);
        const externalId = String(r.external_id);
        const overtureId = (r.overture_id as string | null) ?? null;

        insertRest.run(
          id,
          externalId,
          overtureId,
          String(r.source ?? 'scc_deh'),
          String(r.name),
          String(r.normalized_name),
          String(r.address ?? ''),
          String(r.city ?? ''),
          String(r.postal_code ?? ''),
          (r.lat as number | null) ?? null,
          (r.lng as number | null) ?? null,
          (r.phone as string | null) ?? null,
          (r.website_url as string | null) ?? null,
          (r.website_source as string | null) ?? null,
          (r.source_type as string | null) ?? null,
          (r.fallback_url as string | null) ?? null,
          Number(r.is_golden ?? 0),
          (r.golden_note as string | null) ?? null,
          String(r.crawl_status ?? 'pending'),
          (r.last_crawled_at as string | null) ?? null,
          (r.error_reason as string | null) ?? null,
          String(r.created_at ?? new Date().toISOString()),
          String(r.updated_at ?? new Date().toISOString()),
        );
        existingExternalIds.add(externalId);
        if (overtureId) existingOvertureIds.add(overtureId);
        if (id > maxBaseRestaurantId) maxBaseRestaurantId = id;
        baseRestaurants++;
      }

      for (const d of baseDb
        .prepare(`SELECT * FROM dishes ORDER BY id ASC`)
        .iterate() as IterableIterator<Record<string, unknown>>) {
        const id = Number(d.id);
        const isAddon = Number(d.is_addon ?? 0);
        insertDish.run(
          id,
          Number(d.restaurant_id),
          Number(d.snapshot_id ?? 0),
          String(d.raw_name),
          String(d.canonical_name),
          (d.native_name as string | null) ?? null,
          (d.category as string | null) ?? null,
          (d.description as string | null) ?? null,
          (d.price_raw as string | null) ?? null,
          (d.price_min_cents as number | null) ?? null,
          (d.price_max_cents as number | null) ?? null,
          String(d.variants_json ?? '[]'),
          isAddon,
          String(d.flavor_tags ?? '[]'),
          String(d.dietary_tags ?? '[]'),
          String(d.source_url),
          String(d.source_urls_json ?? '[]'),
          String(d.extracted_at ?? new Date().toISOString()),
          (d.canonical_concept as string | null) ?? null,
          String(d.aliases_json ?? '[]'),
          (d.dish_format as string | null) ?? null,
          (d.vibe_cues as string | null) ?? null,
          (d.enriched_at as string | null) ?? null,
        );
        baseDishIds.add(id);
        if (id > maxBaseDishId) maxBaseDishId = id;
        baseDishes++;
        if (isAddon === 0) mainDishesTotal++;
      }

      for (const e of baseDb
        .prepare(`SELECT * FROM dish_embeddings ORDER BY dish_id ASC`)
        .iterate() as IterableIterator<Record<string, unknown>>) {
        const dishId = Number(e.dish_id);
        if (!baseDishIds.has(dishId)) continue;
        insertEmb.run(
          dishId,
          String(e.model_id),
          Number(e.dims),
          String(e.text_hash),
          e.vector_i8 as Uint8Array,
          Number(e.l2_norm),
          (e.vibe_cues as string | null) ?? null,
          String(e.embedded_at ?? new Date().toISOString()),
        );
        baseEmbeddings++;
      }

      // 2. Append secondary DB at strictly higher IDs, deduplicating border overlaps
      let nextRestaurantId = maxBaseRestaurantId + 1;
      let nextDishId = maxBaseDishId + 1;

      for (const r of appendDb
        .prepare(`SELECT * FROM restaurants ORDER BY id ASC`)
        .iterate() as IterableIterator<Record<string, unknown>>) {
        const oldRestId = Number(r.id);
        const externalId = String(r.external_id);
        const overtureId = (r.overture_id as string | null) ?? null;

        if (
          existingExternalIds.has(externalId) ||
          (overtureId && existingOvertureIds.has(overtureId))
        ) {
          skippedDuplicateRestaurants++;
          continue;
        }

        const newRestId = nextRestaurantId++;
        restIdMap.set(oldRestId, newRestId);
        existingExternalIds.add(externalId);
        if (overtureId) existingOvertureIds.add(overtureId);

        insertRest.run(
          newRestId,
          externalId,
          overtureId,
          String(r.source ?? 'overture'),
          String(r.name),
          String(r.normalized_name),
          String(r.address ?? ''),
          String(r.city ?? ''),
          String(r.postal_code ?? ''),
          (r.lat as number | null) ?? null,
          (r.lng as number | null) ?? null,
          (r.phone as string | null) ?? null,
          (r.website_url as string | null) ?? null,
          (r.website_source as string | null) ?? null,
          (r.source_type as string | null) ?? null,
          (r.fallback_url as string | null) ?? null,
          Number(r.is_golden ?? 0),
          (r.golden_note as string | null) ?? null,
          String(r.crawl_status ?? 'pending'),
          (r.last_crawled_at as string | null) ?? null,
          (r.error_reason as string | null) ?? null,
          String(r.created_at ?? new Date().toISOString()),
          String(r.updated_at ?? new Date().toISOString()),
        );
        appendedRestaurants++;
      }

      for (const d of appendDb
        .prepare(`SELECT * FROM dishes ORDER BY id ASC`)
        .iterate() as IterableIterator<Record<string, unknown>>) {
        const oldRestId = Number(d.restaurant_id);
        const mappedRestId = restIdMap.get(oldRestId);
        if (mappedRestId === undefined) continue;

        const oldDishId = Number(d.id);
        const newDishId = nextDishId++;
        dishIdMap.set(oldDishId, newDishId);
        const isAddon = Number(d.is_addon ?? 0);

        insertDish.run(
          newDishId,
          mappedRestId,
          Number(d.snapshot_id ?? 0),
          String(d.raw_name),
          String(d.canonical_name),
          (d.native_name as string | null) ?? null,
          (d.category as string | null) ?? null,
          (d.description as string | null) ?? null,
          (d.price_raw as string | null) ?? null,
          (d.price_min_cents as number | null) ?? null,
          (d.price_max_cents as number | null) ?? null,
          String(d.variants_json ?? '[]'),
          isAddon,
          String(d.flavor_tags ?? '[]'),
          String(d.dietary_tags ?? '[]'),
          String(d.source_url),
          String(d.source_urls_json ?? '[]'),
          String(d.extracted_at ?? new Date().toISOString()),
          (d.canonical_concept as string | null) ?? null,
          String(d.aliases_json ?? '[]'),
          (d.dish_format as string | null) ?? null,
          (d.vibe_cues as string | null) ?? null,
          (d.enriched_at as string | null) ?? null,
        );
        appendedDishes++;
        if (isAddon === 0) mainDishesTotal++;
      }

      for (const e of appendDb
        .prepare(`SELECT * FROM dish_embeddings ORDER BY dish_id ASC`)
        .iterate() as IterableIterator<Record<string, unknown>>) {
        const mappedDishId = dishIdMap.get(Number(e.dish_id));
        if (mappedDishId === undefined) continue;
        insertEmb.run(
          mappedDishId,
          String(e.model_id),
          Number(e.dims),
          String(e.text_hash),
          e.vector_i8 as Uint8Array,
          Number(e.l2_norm),
          (e.vibe_cues as string | null) ?? null,
          String(e.embedded_at ?? new Date().toISOString()),
        );
        appendedEmbeddings++;
      }

      // 3. Rebuild both dishes_fts (9-col) and dishes_fts_cjk cleanly from merged dishes
      ftsRows = rebuildDishFtsIndexes(targetDb, { inTransaction: true });
      targetDb.exec('COMMIT');
    } catch (err) {
      targetDb.exec('ROLLBACK');
      throw err;
    }

    // 4. Finalize storage layout and verify integrity
    targetDb.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = FULL;
      ANALYZE;
      VACUUM;
    `);

    const qcRow = targetDb.prepare('PRAGMA quick_check(1)').get() as
      | Record<string, string>
      | undefined;
    const quickCheckOk =
      String(qcRow ? Object.values(qcRow)[0] : '').toLowerCase() === 'ok';
    if (!quickCheckOk) {
      throw new Error('Merged DB failed PRAGMA quick_check');
    }

    const fkErrors = targetDb.prepare('PRAGMA foreign_key_check').all() as unknown[];
    if (fkErrors.length > 0) {
      throw new Error(
        `Merged DB failed PRAGMA foreign_key_check (${fkErrors.length} violations)`,
      );
    }

    // 5. Verify LocalMenuIndex's 50-anchor (id -> external_id) invariant against base DB
    const baseAnchors = baseDb
      .prepare(
        `SELECT id, external_id FROM (
           SELECT id, external_id FROM restaurants WHERE external_id IS NOT NULL ORDER BY id ASC LIMIT 25
         )
         UNION
         SELECT id, external_id FROM (
           SELECT id, external_id FROM restaurants WHERE external_id IS NOT NULL ORDER BY id DESC LIMIT 25
         )`,
      )
      .all() as Array<{ id: number; external_id: string }>;

    const checkAnchor = targetDb.prepare(
      `SELECT external_id FROM restaurants WHERE id = ?`,
    );
    for (const anchor of baseAnchors) {
      const mergedRow = checkAnchor.get(anchor.id) as
        | { external_id?: string }
        | undefined;
      if (!mergedRow || mergedRow.external_id !== anchor.external_id) {
        throw new Error(
          `Base ID preservation check failed for anchor id=${anchor.id} (expected external_id=${anchor.external_id}, got=${mergedRow?.external_id ?? 'missing'})`,
        );
      }
    }

    const ftsCjkRows = Number(
      (
        targetDb
          .prepare(`SELECT COUNT(*) AS cnt FROM dishes_fts_cjk`)
          .get() as { cnt: number }
      )?.cnt ?? 0,
    );

    targetDb.close();
    fs.renameSync(tmpPath, resolvedOut);

    const outputBytes = fs.statSync(resolvedOut).size;

    return {
      basePath: resolvedBase,
      appendPath: resolvedAppend,
      outputPath: resolvedOut,
      outputBytes,
      durationMs: Date.now() - start,
      quickCheckOk,
      foreignKeyErrors: fkErrors.length,
      baseAnchorsVerified: baseAnchors.length,
      baseCounts: {
        restaurants: baseRestaurants,
        dishes: baseDishes,
        dishEmbeddings: baseEmbeddings,
        maxRestaurantId: maxBaseRestaurantId,
        maxDishId: maxBaseDishId,
      },
      appendedCounts: {
        restaurants: appendedRestaurants,
        skippedDuplicateRestaurants,
        dishes: appendedDishes,
        dishEmbeddings: appendedEmbeddings,
      },
      mergedCounts: {
        restaurants: baseRestaurants + appendedRestaurants,
        dishes: baseDishes + appendedDishes,
        mainDishes: mainDishesTotal,
        dishEmbeddings: baseEmbeddings + appendedEmbeddings,
        dishesFts: ftsRows,
        dishesFtsCjk: ftsCjkRows,
      },
    };
  } catch (err) {
    try {
      targetDb.close();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    try {
      baseDb.close();
    } catch {
      // ignore
    }
    try {
      appendDb.close();
    } catch {
      // ignore
    }
  }
}
