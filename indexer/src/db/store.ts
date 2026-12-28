import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initSchema } from './schema.js';
import {
  containsCjk,
  normalizeText,
  tokenizeCjkForIndex,
  tokenizeCjkForQuery,
} from '../utils/text.js';
import type {
  CrawlStatus,
  DishRecord,
  ExtractedDish,
  FetchTier,
  HostSourceType,
  JobStage,
  JobStatus,
  MenuSnapshotRecord,
  RestaurantRecord,
  RunMetricsInput,
  WebsiteSource,
} from '../types.js';

export interface UpsertRestaurantInput {
  external_id: string;
  overture_id?: string | null;
  source?: string;
  name: string;
  address?: string;
  city?: string;
  postal_code?: string;
  lat?: number | null;
  lng?: number | null;
  phone?: string | null;
  website_url?: string | null;
  website_source?: WebsiteSource | null;
  source_type?: HostSourceType | null;
  fallback_url?: string | null;
  is_golden?: boolean;
  golden_note?: string | null;
}

export interface DishSearchResult {
  dish_id: number;
  restaurant_id: number;
  restaurant_name: string;
  address: string;
  postal_code: string;
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  category: string | null;
  description: string | null;
  price_raw: string | null;
  price_min_cents: number | null;
  price_max_cents: number | null;
  variants_json: string;
  flavor_tags: string[];
  dietary_tags: string[];
  source_url: string;
  source_type: string | null;
  rank: number;
}

export class MenuStore {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    initSchema(this.db);
  }

  public close(): void {
    this.db.close();
  }

  public upsertRestaurant(input: UpsertRestaurantInput): number {
    const normalized = normalizeText(input.name);
    const stmt = this.db.prepare(`
      INSERT INTO restaurants (
        external_id, overture_id, source, name, normalized_name,
        address, city, postal_code, lat, lng, phone,
        website_url, website_source, source_type, fallback_url,
        is_golden, golden_note, crawl_status
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?
      )
      ON CONFLICT(external_id) DO UPDATE SET
        overture_id = COALESCE(excluded.overture_id, restaurants.overture_id),
        name = excluded.name,
        normalized_name = excluded.normalized_name,
        address = CASE WHEN excluded.address <> '' THEN excluded.address ELSE restaurants.address END,
        city = CASE WHEN excluded.city <> '' THEN excluded.city ELSE restaurants.city END,
        postal_code = CASE WHEN excluded.postal_code <> '' THEN excluded.postal_code ELSE restaurants.postal_code END,
        lat = COALESCE(excluded.lat, restaurants.lat),
        lng = COALESCE(excluded.lng, restaurants.lng),
        phone = COALESCE(excluded.phone, restaurants.phone),
        website_url = COALESCE(excluded.website_url, restaurants.website_url),
        website_source = COALESCE(excluded.website_source, restaurants.website_source),
        source_type = COALESCE(excluded.source_type, restaurants.source_type),
        fallback_url = COALESCE(excluded.fallback_url, restaurants.fallback_url),
        is_golden = MAX(restaurants.is_golden, excluded.is_golden),
        golden_note = COALESCE(excluded.golden_note, restaurants.golden_note),
        updated_at = datetime('now')
      RETURNING id
    `);

    const initialStatus: CrawlStatus = input.website_url ? 'resolved' : 'pending';
    const row = stmt.get(
      input.external_id,
      input.overture_id ?? null,
      input.source ?? 'scc_deh',
      input.name,
      normalized,
      input.address ?? '',
      input.city ?? 'SAN JOSE',
      input.postal_code ?? '',
      input.lat ?? null,
      input.lng ?? null,
      input.phone ?? null,
      input.website_url ?? null,
      input.website_source ?? null,
      input.source_type ?? null,
      input.fallback_url ?? null,
      input.is_golden ? 1 : 0,
      input.golden_note ?? null,
      initialStatus,
    ) as { id: number };

    // Ensure stage jobs exist
    this.ensureJob(row.id, 'resolve', input.website_url ? 'done' : 'pending');
    this.ensureJob(row.id, 'crawl', 'pending');
    this.ensureJob(row.id, 'extract', 'pending');

    return row.id;
  }

  public ensureJob(
    restaurantId: number,
    stage: JobStage,
    status: JobStatus = 'pending',
  ): void {
    this.db
      .prepare(
        `INSERT INTO crawl_jobs (restaurant_id, stage, status)
         VALUES (?, ?, ?)
         ON CONFLICT(restaurant_id, stage) DO NOTHING`,
      )
      .run(restaurantId, stage, status);
  }

  public updateJob(
    restaurantId: number,
    stage: JobStage,
    status: JobStatus,
    lastError: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO crawl_jobs (restaurant_id, stage, status, attempts, last_error, updated_at)
         VALUES (?, ?, ?, 1, ?, datetime('now'))
         ON CONFLICT(restaurant_id, stage) DO UPDATE SET
           status = excluded.status,
           attempts = crawl_jobs.attempts + CASE WHEN excluded.status = 'running' THEN 1 ELSE 0 END,
           last_error = excluded.last_error,
           updated_at = datetime('now')`,
      )
      .run(restaurantId, stage, status, lastError);
  }

  public updateRestaurantResolution(
    restaurantId: number,
    fields: {
      overture_id?: string | null;
      website_url: string | null;
      website_source: WebsiteSource;
      source_type: HostSourceType | null;
      fallback_url?: string | null;
      crawl_status: CrawlStatus;
      error_reason?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE restaurants
         SET overture_id = COALESCE(?, overture_id),
             website_url = ?,
             website_source = ?,
             source_type = ?,
             fallback_url = COALESCE(?, fallback_url),
             crawl_status = ?,
             error_reason = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(
        fields.overture_id ?? null,
        fields.website_url,
        fields.website_source,
        fields.source_type,
        fields.fallback_url ?? null,
        fields.crawl_status,
        fields.error_reason ?? null,
        restaurantId,
      );
  }

  public updateRestaurantCrawlStatus(
    restaurantId: number,
    status: CrawlStatus,
    errorReason: string | null = null,
  ): void {
    this.db
      .prepare(
        `UPDATE restaurants
         SET crawl_status = ?,
             error_reason = ?,
             last_crawled_at = CASE WHEN ? IN ('crawled', 'extracted', 'failed') THEN datetime('now') ELSE last_crawled_at END,
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(status, errorReason, status, restaurantId);
  }

  public getRestaurantsForStage(
    stage: JobStage,
    options: {
      limit?: number;
      onlyGolden?: boolean;
      onlyFailed?: boolean;
      force?: boolean;
      restaurantIds?: number[];
    } = {},
  ): RestaurantRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.restaurantIds && options.restaurantIds.length > 0) {
      clauses.push(
        `r.id IN (${options.restaurantIds.map(() => '?').join(',')})`,
      );
      params.push(...options.restaurantIds);
    }

    if (options.onlyGolden) {
      clauses.push('r.is_golden = 1');
    }

    if (stage === 'resolve') {
      if (!options.force) {
        if (options.onlyFailed) {
          clauses.push(`j.status = 'failed'`);
        } else {
          clauses.push(`(r.website_url IS NULL AND COALESCE(j.status, 'pending') = 'pending')`);
        }
      }
    } else if (stage === 'crawl') {
      clauses.push(
        `(r.website_url IS NOT NULL AND COALESCE(r.source_type, 'official_site') <> 'third_party_marketplace')`,
      );
      if (!options.force) {
        if (options.onlyFailed) {
          clauses.push(`j.status = 'failed'`);
        } else {
          clauses.push(`COALESCE(j.status, 'pending') = 'pending'`);
        }
      }
    } else if (stage === 'extract') {
      clauses.push(
        `EXISTS (SELECT 1 FROM menu_snapshots ms WHERE ms.restaurant_id = r.id AND ms.char_count > 0)`,
      );
      if (!options.force) {
        if (options.onlyFailed) {
          clauses.push(`j.status = 'failed'`);
        } else {
          clauses.push(`COALESCE(j.status, 'pending') = 'pending'`);
        }
      }
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql = options.limit ? `LIMIT ?` : '';
    if (options.limit) params.push(options.limit);

    const sql = `
      SELECT r.*
      FROM restaurants r
      LEFT JOIN crawl_jobs j ON j.restaurant_id = r.id AND j.stage = ?
      ${whereSql}
      ORDER BY r.is_golden DESC, r.id ASC
      ${limitSql}
    `;

    return this.db
      .prepare(sql)
      .all(stage, ...params) as unknown as RestaurantRecord[];
  }

  /**
   * Resets any jobs left in `running` from a crashed/interrupted prior process
   * back to `pending` so resumable batch runs never silently skip in-flight rows.
   */
  public recoverStuckRunningJobs(stage?: JobStage): number {
    if (stage) {
      const res = this.db
        .prepare(
          `UPDATE crawl_jobs
           SET status = 'pending',
               last_error = COALESCE(last_error, 'recovered_from_interrupted_run'),
               updated_at = datetime('now')
           WHERE stage = ? AND status = 'running'`,
        )
        .run(stage);
      return Number(res.changes ?? 0);
    }
    const res = this.db
      .prepare(
        `UPDATE crawl_jobs
         SET status = 'pending',
             last_error = COALESCE(last_error, 'recovered_from_interrupted_run'),
             updated_at = datetime('now')
         WHERE status = 'running'`,
      )
      .run();
    return Number(res.changes ?? 0);
  }

  /**
   * Selects restaurants eligible for opt-in Tier 4 SerpApi Google Place Menu backfill:
   * prioritizes golden edge cases first, then no_website / marketplace_only / failed / empty_menu spots
   * that do not already have extracted dishes (or a prior serpapi_google snapshot).
   */
  public getRestaurantsForSerpApiBackfill(
    options: {
      limit?: number;
      onlyGolden?: boolean;
      force?: boolean;
      restaurantIds?: number[];
    } = {},
  ): RestaurantRecord[] {
    const clauses: string[] = [
      `COALESCE(r.error_reason, '') NOT LIKE 'permanently_closed%'`,
    ];
    const params: Array<string | number> = [];

    if (options.restaurantIds && options.restaurantIds.length > 0) {
      clauses.push(
        `r.id IN (${options.restaurantIds.map(() => '?').join(',')})`,
      );
      params.push(...options.restaurantIds);
    }
    if (options.onlyGolden) {
      clauses.push('r.is_golden = 1');
    }
    if (!options.force) {
      clauses.push(`r.crawl_status IN ('no_website', 'failed')`);
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id)`,
      );
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM menu_snapshots ms WHERE ms.restaurant_id = r.id AND ms.fetch_tier = 'serpapi_google')`,
      );
      clauses.push(
        `COALESCE(r.error_reason, '') NOT LIKE 'serpapi_miss%'`,
      );
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;
    const limitSql = options.limit ? `LIMIT ?` : '';
    if (options.limit) params.push(options.limit);

    const sql = `
      SELECT r.*
      FROM restaurants r
      ${whereSql}
      ORDER BY
        r.is_golden DESC,
        CASE
          WHEN r.crawl_status = 'no_website' THEN 1
          WHEN COALESCE(r.error_reason, '') LIKE 'blocked_waf%' THEN 2
          WHEN COALESCE(r.error_reason, '') LIKE 'blocked_robots%' THEN 3
          WHEN COALESCE(r.error_reason, '') LIKE 'empty_menu%' THEN 4
          ELSE 5
        END ASC,
        r.id ASC
      ${limitSql}
    `;

    return this.db
      .prepare(sql)
      .all(...params) as unknown as RestaurantRecord[];
  }

  public getAllRestaurants(): RestaurantRecord[] {
    return this.db
      .prepare('SELECT * FROM restaurants ORDER BY is_golden DESC, id ASC')
      .all() as unknown as RestaurantRecord[];
  }

  public getRestaurantById(id: number): RestaurantRecord | undefined {
    return this.db
      .prepare('SELECT * FROM restaurants WHERE id = ?')
      .get(id) as unknown as RestaurantRecord | undefined;
  }

  public upsertSnapshot(input: {
    restaurant_id: number;
    source_url: string;
    source_type: HostSourceType;
    fetch_tier: FetchTier;
    raw_text: string;
    content_hash: string;
    cache_path?: string | null;
    page_count?: number;
  }): number {
    const row = this.db
      .prepare(
        `INSERT INTO menu_snapshots (
           restaurant_id, source_url, source_type, fetch_tier,
           raw_text, content_hash, char_count, cache_path, page_count, fetched_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(restaurant_id, source_url) DO UPDATE SET
           source_type = excluded.source_type,
           fetch_tier = excluded.fetch_tier,
           raw_text = excluded.raw_text,
           content_hash = excluded.content_hash,
           char_count = excluded.char_count,
           cache_path = COALESCE(excluded.cache_path, menu_snapshots.cache_path),
           page_count = excluded.page_count,
           fetched_at = datetime('now')
         RETURNING id`,
      )
      .get(
        input.restaurant_id,
        input.source_url,
        input.source_type,
        input.fetch_tier,
        input.raw_text,
        input.content_hash,
        input.raw_text.length,
        input.cache_path ?? null,
        input.page_count ?? 1,
      ) as { id: number };
    return row.id;
  }

  public getSnapshotsForRestaurant(restaurantId: number): MenuSnapshotRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM menu_snapshots
         WHERE restaurant_id = ?
         ORDER BY id ASC`,
      )
      .all(restaurantId) as unknown as MenuSnapshotRecord[];
  }

  public getExtractionState(
    restaurantId: number,
  ): { combined_hash: string; dish_count: number } | undefined {
    return this.db
      .prepare(
        `SELECT combined_hash, dish_count FROM extraction_state WHERE restaurant_id = ?`,
      )
      .get(restaurantId) as
      | { combined_hash: string; dish_count: number }
      | undefined;
  }

  /**
   * Atomically replaces all dishes for a restaurant and syncs both FTS5 tables
   * (Latin/Vietnamese unicode61 + CJK bigram FTS5).
   */
  public replaceDishesForRestaurant(
    restaurantId: number,
    primarySnapshotId: number,
    combinedHash: string,
    dishes: ExtractedDish[],
  ): number {
    this.db.exec('BEGIN');
    try {
      const existingRows = this.db
        .prepare(
          `SELECT id, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags
           FROM dishes WHERE restaurant_id = ?`,
        )
        .all(restaurantId) as Array<{
        id: number;
        raw_name: string;
        canonical_name: string;
        native_name: string | null;
        description: string | null;
        flavor_tags: string;
        dietary_tags: string;
      }>;

      const deleteFts = this.db.prepare(
        `INSERT INTO dishes_fts (dishes_fts, rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES ('delete', ?, ?, ?, ?, ?, ?, ?)`,
      );
      const deleteCjk = this.db.prepare(
        `DELETE FROM dishes_fts_cjk WHERE rowid = ?`,
      );

      for (const row of existingRows) {
        deleteFts.run(
          row.id,
          row.raw_name,
          row.canonical_name,
          row.native_name ?? '',
          row.description ?? '',
          safeParseArray(row.flavor_tags).join(' '),
          safeParseArray(row.dietary_tags).join(' '),
        );
        deleteCjk.run(row.id);
      }

      this.db
        .prepare(`DELETE FROM dishes WHERE restaurant_id = ?`)
        .run(restaurantId);

      const insertDish = this.db.prepare(`
        INSERT INTO dishes (
          restaurant_id, snapshot_id, raw_name, canonical_name, native_name,
          category, description, price_raw, price_min_cents, price_max_cents,
          variants_json, is_addon, flavor_tags, dietary_tags,
          source_url, source_urls_json, extracted_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, datetime('now')
        )
        RETURNING id
      `);

      const insertFts = this.db.prepare(`
        INSERT INTO dishes_fts (
          rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const insertCjk = this.db.prepare(`
        INSERT INTO dishes_fts_cjk (rowid, cjk_tokens) VALUES (?, ?)
      `);

      for (const d of dishes) {
        const flavorJson = JSON.stringify(d.flavor_tags);
        const dietaryJson = JSON.stringify(d.dietary_tags);
        const variantsJson = JSON.stringify(d.variants ?? []);
        const sourceUrls =
          d.source_urls && d.source_urls.length > 0
            ? d.source_urls
            : [d.source_url];

        const inserted = insertDish.get(
          restaurantId,
          primarySnapshotId,
          d.raw_name,
          d.canonical_name,
          d.native_name ?? null,
          d.category ?? null,
          d.description ?? null,
          d.price_raw ?? null,
          d.price_min_cents ?? null,
          d.price_max_cents ?? null,
          variantsJson,
          d.is_addon ? 1 : 0,
          flavorJson,
          dietaryJson,
          d.source_url,
          JSON.stringify(sourceUrls),
        ) as { id: number };

        const ftsFlavor = d.flavor_tags.join(' ');
        const ftsDietary = d.dietary_tags.join(' ');
        insertFts.run(
          inserted.id,
          d.raw_name,
          d.canonical_name,
          d.native_name ?? '',
          d.description ?? '',
          ftsFlavor,
          ftsDietary,
        );

        const cjkBlob = tokenizeCjkForIndex(
          `${d.raw_name} ${d.canonical_name} ${d.native_name ?? ''} ${d.description ?? ''}`,
        );
        if (cjkBlob.length > 0) {
          insertCjk.run(inserted.id, cjkBlob);
        }
      }

      this.db
        .prepare(
          `INSERT INTO extraction_state (restaurant_id, combined_hash, dish_count, extracted_at)
           VALUES (?, ?, ?, datetime('now'))
           ON CONFLICT(restaurant_id) DO UPDATE SET
             combined_hash = excluded.combined_hash,
             dish_count = excluded.dish_count,
             extracted_at = datetime('now')`,
        )
        .run(restaurantId, combinedHash, dishes.length);

      this.db.exec('COMMIT');
      return dishes.length;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getDishesForRestaurant(restaurantId: number): DishRecord[] {
    return this.db
      .prepare(`SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id ASC`)
      .all(restaurantId) as unknown as DishRecord[];
  }

  public searchDishes(
    query: string,
    options: {
      zip?: string;
      maxPriceCents?: number;
      includeAddons?: boolean;
      limit?: number;
    } = {},
  ): DishSearchResult[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const limit = options.limit ?? 25;

    const filterClauses: string[] = [];
    const filterParams: Array<string | number> = [];
    if (options.zip) {
      filterClauses.push('r.postal_code = ?');
      filterParams.push(options.zip.trim());
    }
    if (options.maxPriceCents !== undefined) {
      filterClauses.push(
        '(d.price_min_cents IS NOT NULL AND d.price_min_cents <= ?)',
      );
      filterParams.push(options.maxPriceCents);
    }
    if (!options.includeAddons) {
      filterClauses.push('d.is_addon = 0');
    }

    const extraWhere =
      filterClauses.length > 0 ? `AND ${filterClauses.join(' AND ')}` : '';

    const resultsById = new Map<number, DishSearchResult>();

    // 1. CJK bigram FTS5 branch if query has CJK characters
    if (containsCjk(trimmed)) {
      const cjkTerms = tokenizeCjkForQuery(trimmed);
      if (cjkTerms.length > 0) {
        const ftsMatch = cjkTerms
          .map((t) => `"${t.replace(/"/g, '""')}"`)
          .join(' AND ');
        const rows = this.db
          .prepare(
            `SELECT
               d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
               r.address, r.postal_code, d.raw_name, d.canonical_name,
               d.native_name, d.category, d.description, d.price_raw,
               d.price_min_cents, d.price_max_cents, d.variants_json,
               d.flavor_tags, d.dietary_tags, d.source_url, r.source_type,
               bm25(dishes_fts_cjk) AS rank
             FROM dishes_fts_cjk
             JOIN dishes d ON d.id = dishes_fts_cjk.rowid
             JOIN restaurants r ON r.id = d.restaurant_id
             WHERE dishes_fts_cjk MATCH ?
             ${extraWhere}
             ORDER BY rank ASC
             LIMIT ?`,
          )
          .all(ftsMatch, ...filterParams, limit) as Array<
          Omit<DishSearchResult, 'flavor_tags' | 'dietary_tags'> & {
            flavor_tags: string;
            dietary_tags: string;
          }
        >;

        for (const row of rows) {
          resultsById.set(row.dish_id, {
            ...row,
            flavor_tags: safeParseArray(row.flavor_tags),
            dietary_tags: safeParseArray(row.dietary_tags),
          });
        }
      }
    }

    // 2. Latin / Vietnamese diacritic-insensitive FTS5 branch
    const latinPart = trimmed
      .replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
      .trim();
    if (latinPart.length > 0) {
      const terms = latinPart
        .split(/\s+/)
        .map((t) => t.replace(/[^\p{L}\p{N}]+/gu, ''))
        .filter((t) => t.length > 0);
      if (terms.length > 0) {
        const ftsMatch = terms.map((t) => `"${t}"*`).join(' AND ');
        const rows = this.db
          .prepare(
            `SELECT
               d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
               r.address, r.postal_code, d.raw_name, d.canonical_name,
               d.native_name, d.category, d.description, d.price_raw,
               d.price_min_cents, d.price_max_cents, d.variants_json,
               d.flavor_tags, d.dietary_tags, d.source_url, r.source_type,
               bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0) AS rank
             FROM dishes_fts
             JOIN dishes d ON d.id = dishes_fts.rowid
             JOIN restaurants r ON r.id = d.restaurant_id
             WHERE dishes_fts MATCH ?
             ${extraWhere}
             ORDER BY rank ASC
             LIMIT ?`,
          )
          .all(ftsMatch, ...filterParams, limit) as Array<
          Omit<DishSearchResult, 'flavor_tags' | 'dietary_tags'> & {
            flavor_tags: string;
            dietary_tags: string;
          }
        >;

        for (const row of rows) {
          const existing = resultsById.get(row.dish_id);
          if (!existing || row.rank < existing.rank) {
            resultsById.set(row.dish_id, {
              ...row,
              flavor_tags: safeParseArray(row.flavor_tags),
              dietary_tags: safeParseArray(row.dietary_tags),
            });
          }
        }
      }
    }

    return Array.from(resultsById.values())
      .sort((a, b) => a.rank - b.rank)
      .slice(0, limit);
  }

  public recordRunMetrics(input: RunMetricsInput): void {
    this.db
      .prepare(
        `INSERT INTO run_metrics (
           run_id, stage, restaurants_processed,
           input_tokens, output_tokens, grounding_calls, serpapi_calls,
           estimated_cost_usd, duration_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.run_id,
        input.stage,
        input.restaurants_processed,
        input.input_tokens,
        input.output_tokens,
        input.grounding_calls ?? 0,
        input.serpapi_calls ?? 0,
        input.estimated_cost_usd,
        input.duration_ms,
      );
  }

  public getTotalSpendUsd(): number {
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total FROM run_metrics`)
      .get() as { total: number };
    return row.total ?? 0;
  }

  public getTotalSerpApiCalls(): number {
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(serpapi_calls), 0) AS total FROM run_metrics`)
      .get() as { total: number };
    return row.total ?? 0;
  }
}

function safeParseArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
