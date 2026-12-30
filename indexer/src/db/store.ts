import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initSchema } from './schema.js';
import {
  computeGeoBoundingBox,
  containsCjk,
  foldVietnameseD,
  HYBRID_FTS_STOP_WORDS,
  safeParseStringArray,
  tokenizeCjkForIndex,
  tokenizeCjkForQuery,
} from './fts.js';
import { getRegistrableHost } from '../net/guard.js';
import {
  haversineMeters,
  normalizeBrandKey,
  normalizeText,
  sha256,
  tokenSimilarity,
} from '../utils/text.js';
import {
  blobToInt8Array,
  computeL2NormInt8,
  cosineSimilarityInt8,
} from './vector.js';
import type {
  CrawlStatus,
  DishEmbeddingUpsert,
  DishForEmbeddingRow,
  DishRecord,
  EmbeddingStats,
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

export interface HybridDishSearchOptions {
  lat?: number;
  lng?: number;
  radiusMiles?: number;
  zip?: string;
  maxPriceCents?: number;
  includeAddons?: boolean;
  hydeText?: string;
  queryVector?: Int8Array;
  modelId?: string;
  limit?: number;
  rrfK?: number;
  candidatePoolSize?: number;
}

export interface HybridDishSearchResult extends DishSearchResult {
  city: string;
  lat: number | null;
  lng: number | null;
  distance_miles: number | null;
  rrf_score: number;
  vector_score: number | null;
  fts_rank: number | null;
  match_source: 'hybrid' | 'vector' | 'fts';
}

export interface SiblingReuseResult {
  kind: 'dishes' | 'snapshots';
  count: number;
  sourceRestaurantId: number;
  sourceName: string;
}

export class MenuStore {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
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

  public upsertRestaurants(inputs: UpsertRestaurantInput[]): number[] {
    if (inputs.length === 0) return [];
    return this.runInTransaction(() =>
      inputs.map((input) => this.upsertRestaurant(input)),
    );
  }

  private ensureJob(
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
    stage: JobStage | 'serpapi_backfill',
    options: {
      limit?: number;
      onlyGolden?: boolean;
      onlyFailed?: boolean;
      force?: boolean;
      verifiedOnly?: boolean;
      restaurantIds?: number[];
    } = {},
  ): RestaurantRecord[] {
    if (stage === 'serpapi_backfill') {
      return this.selectForSerpApiBackfill(options);
    }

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
  private selectForSerpApiBackfill(
    options: {
      limit?: number;
      onlyGolden?: boolean;
      force?: boolean;
      verifiedOnly?: boolean;
      restaurantIds?: number[];
    } = {},
  ): RestaurantRecord[] {
    const clauses: string[] = [
      `COALESCE(r.error_reason, '') NOT LIKE 'permanently_closed%'`,
      `COALESCE(r.error_reason, '') NOT LIKE 'non_restaurant_maps%'`,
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
    if (options.verifiedOnly) {
      clauses.push(
        `(r.is_golden = 1
          OR r.overture_id IS NOT NULL
          OR COALESCE(r.error_reason, '') LIKE 'blocked_waf%'
          OR COALESCE(r.error_reason, '') LIKE 'blocked_robots%'
          OR COALESCE(r.error_reason, '') LIKE 'marketplace_only%')`,
      );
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
          WHEN COALESCE(r.error_reason, '') LIKE 'blocked_waf%' THEN 1
          WHEN COALESCE(r.error_reason, '') LIKE 'blocked_robots%' THEN 2
          WHEN COALESCE(r.error_reason, '') LIKE 'marketplace_only%' THEN 3
          WHEN r.crawl_status = 'no_website' AND r.overture_id IS NOT NULL THEN 4
          WHEN COALESCE(r.error_reason, '') LIKE 'empty_menu%' AND r.overture_id IS NOT NULL THEN 5
          WHEN r.crawl_status = 'no_website' THEN 6
          WHEN COALESCE(r.error_reason, '') LIKE 'empty_menu%' THEN 7
          ELSE 8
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

  public isExtractionUnchanged(
    restaurantId: number,
    combinedHash: string,
  ): boolean {
    const prev = this.getExtractionState(restaurantId);
    return Boolean(
      prev && prev.dish_count > 0 && prev.combined_hash === combinedHash,
    );
  }

  private getExtractionState(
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
          foldVietnameseD(row.raw_name),
          foldVietnameseD(row.canonical_name),
          foldVietnameseD(row.native_name ?? ''),
          foldVietnameseD(row.description ?? ''),
          foldVietnameseD(safeParseStringArray(row.flavor_tags).join(' ')),
          foldVietnameseD(safeParseStringArray(row.dietary_tags).join(' ')),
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
          foldVietnameseD(d.raw_name),
          foldVietnameseD(d.canonical_name),
          foldVietnameseD(d.native_name ?? ''),
          foldVietnameseD(d.description ?? ''),
          foldVietnameseD(ftsFlavor),
          foldVietnameseD(ftsDietary),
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
            flavor_tags: safeParseStringArray(row.flavor_tags),
            dietary_tags: safeParseStringArray(row.dietary_tags),
          });
        }
      }
    }

    // 2. Latin / Vietnamese diacritic-insensitive FTS5 branch
    const latinPart = foldVietnameseD(
      trimmed
        .replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
        .trim(),
    );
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
              flavor_tags: safeParseStringArray(row.flavor_tags),
              dietary_tags: safeParseStringArray(row.dietary_tags),
            });
          }
        }
      }
    }

    return Array.from(resultsById.values())
      .sort((a, b) => a.rank - b.rank)
      .slice(0, limit);
  }

  /**
   * Lists main dishes (`is_addon = 0`) joined with their restaurant name and any
   * existing `dish_embeddings` metadata so Track 2 `embed` can incrementally skip unchanged rows.
   */
  public getDishesForEmbedding(
    options: {
      restaurantIds?: number[];
      onlyGolden?: boolean;
    } = {},
  ): DishForEmbeddingRow[] {
    const clauses: string[] = ['d.is_addon = 0'];
    const params: Array<string | number> = [];

    if (options.onlyGolden) {
      clauses.push('r.is_golden = 1');
    }
    if (options.restaurantIds && options.restaurantIds.length > 0) {
      clauses.push(
        `d.restaurant_id IN (${options.restaurantIds.map(() => '?').join(',')})`,
      );
      params.push(...options.restaurantIds);
    }

    const sql = `
      SELECT
        d.id AS dish_id,
        d.restaurant_id,
        r.name AS restaurant_name,
        d.raw_name,
        d.canonical_name,
        d.native_name,
        d.category,
        d.description,
        d.flavor_tags,
        d.dietary_tags,
        de.model_id AS existing_model_id,
        de.text_hash AS existing_text_hash,
        de.vibe_cues AS existing_vibe_cues
      FROM dishes d
      JOIN restaurants r ON r.id = d.restaurant_id
      LEFT JOIN dish_embeddings de ON de.dish_id = d.id
      WHERE ${clauses.join(' AND ')}
      ORDER BY r.is_golden DESC, d.id ASC
    `;

    return this.db
      .prepare(sql)
      .all(...params) as unknown as DishForEmbeddingRow[];
  }

  /**
   * Atomically upserts a batch of quantized int8 dish embeddings into `dish_embeddings`.
   */
  public upsertDishEmbeddingsBatch(rows: DishEmbeddingUpsert[]): number {
    if (rows.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        INSERT INTO dish_embeddings (
          dish_id, model_id, dims, text_hash, vector_i8, l2_norm, vibe_cues, embedded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(dish_id) DO UPDATE SET
          model_id = excluded.model_id,
          dims = excluded.dims,
          text_hash = excluded.text_hash,
          vector_i8 = excluded.vector_i8,
          l2_norm = excluded.l2_norm,
          vibe_cues = COALESCE(excluded.vibe_cues, dish_embeddings.vibe_cues),
          embedded_at = datetime('now')
      `);

      for (const r of rows) {
        stmt.run(
          r.dish_id,
          r.model_id,
          r.dims,
          r.text_hash,
          r.vector_i8,
          r.l2_norm,
          r.vibe_cues ?? null,
        );
      }
      return rows.length;
    });
  }

  public getEmbeddingStats(modelId?: string): EmbeddingStats {
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dishes WHERE is_addon = 0`)
      .get() as { cnt: number };

    const modelRows = this.db
      .prepare(
        `SELECT model_id, COUNT(*) AS cnt FROM dish_embeddings GROUP BY model_id`,
      )
      .all() as Array<{ model_id: string; cnt: number }>;

    const byModel: Record<string, number> = {};
    let embeddedTotal = 0;
    for (const r of modelRows) {
      byModel[r.model_id] = r.cnt;
      if (!modelId || r.model_id === modelId) {
        embeddedTotal += r.cnt;
      }
    }

    return {
      total_main_dishes: totalRow.cnt ?? 0,
      embedded_dishes: embeddedTotal,
      by_model: byModel,
    };
  }

  /**
   * Geo-filtered Hybrid Search (Track 2):
   * 1. Pre-filters restaurants via SQLite `idx_restaurants_lat_lng` bounding box + exact Haversine.
   * 2. Runs dual FTS5 top-K (strict AND with relaxed OR fallback when strict hits < 5).
   * 3. Runs pure-Node Int8Array cosine similarity top-K over nearby `dish_embeddings` (if `queryVector` provided).
   * 4. Merges both rankings via Reciprocal Rank Fusion (`k = 60`).
   */
  public searchDishesHybrid(
    query: string,
    options: HybridDishSearchOptions = {},
  ): HybridDishSearchResult[] {
    const trimmed = query.trim();
    const hasQueryVector = Boolean(
      options.queryVector && options.queryVector.length > 0,
    );
    if (!trimmed && !hasQueryVector) return [];

    const limit = options.limit ?? 25;
    const rrfK = options.rrfK ?? 60;
    const poolSize = Math.max(options.candidatePoolSize ?? 50, limit);

    const hasGeo =
      typeof options.lat === 'number' &&
      Number.isFinite(options.lat) &&
      typeof options.lng === 'number' &&
      Number.isFinite(options.lng) &&
      typeof options.radiusMiles === 'number' &&
      Number.isFinite(options.radiusMiles) &&
      options.radiusMiles > 0;

    const filterClauses: string[] = [];
    const filterParams: Array<string | number> = [];

    if (hasGeo) {
      const box = computeGeoBoundingBox(
        options.lat!,
        options.lng!,
        options.radiusMiles!,
      );
      filterClauses.push(
        'r.lat IS NOT NULL AND r.lng IS NOT NULL AND r.lat BETWEEN ? AND ? AND r.lng BETWEEN ? AND ?',
      );
      filterParams.push(box.minLat, box.maxLat, box.minLng, box.maxLng);
    }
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
    const sqlFtsLimit = hasGeo ? poolSize * 3 : poolSize;

    type RawJoinedDishRow = Omit<
      DishSearchResult,
      'flavor_tags' | 'dietary_tags'
    > & {
      city: string;
      lat: number | null;
      lng: number | null;
      flavor_tags: string;
      dietary_tags: string;
    };

    const hydratedById = new Map<
      number,
      {
        row: Omit<HybridDishSearchResult, 'rrf_score' | 'vector_score' | 'fts_rank' | 'match_source'>;
      }
    >();

    const computeDistanceMiles = (
      lat: number | null,
      lng: number | null,
    ): number | null => {
      if (!hasGeo || lat === null || lng === null) return null;
      return haversineMeters(options.lat!, options.lng!, lat, lng) / 1609.344;
    };

    const hydrateRow = (
      row: RawJoinedDishRow,
      distanceMiles: number | null,
    ) => {
      const hydrated = {
        dish_id: row.dish_id,
        restaurant_id: row.restaurant_id,
        restaurant_name: row.restaurant_name,
        address: row.address,
        city: row.city,
        postal_code: row.postal_code,
        lat: row.lat,
        lng: row.lng,
        distance_miles:
          distanceMiles !== null ? Math.round(distanceMiles * 100) / 100 : null,
        raw_name: row.raw_name,
        canonical_name: row.canonical_name,
        native_name: row.native_name,
        category: row.category,
        description: row.description,
        price_raw: row.price_raw,
        price_min_cents: row.price_min_cents,
        price_max_cents: row.price_max_cents,
        variants_json: row.variants_json,
        flavor_tags: safeParseStringArray(row.flavor_tags),
        dietary_tags: safeParseStringArray(row.dietary_tags),
        source_url: row.source_url,
        source_type: row.source_type,
        rank: row.rank,
      };
      hydratedById.set(row.dish_id, { row: hydrated });
      return hydrated;
    };

    // 1. FTS5 Leg (strict AND first, relaxed OR fallback when strict returns < 5 hits)
    const ftsScoresById = new Map<number, number>(); // dish_id -> best bm25 (lower is better)

    const collectFtsRows = (rows: RawJoinedDishRow[]) => {
      for (const row of rows) {
        const dist = computeDistanceMiles(row.lat, row.lng);
        if (hasGeo && (dist === null || dist > options.radiusMiles!)) continue;
        const existingRank = ftsScoresById.get(row.dish_id);
        if (existingRank === undefined || row.rank < existingRank) {
          ftsScoresById.set(row.dish_id, row.rank);
        }
        if (!hydratedById.has(row.dish_id)) {
          hydrateRow(row, dist);
        }
      }
    };

    if (trimmed) {
      // 1a. CJK bigram FTS5 branch
      if (containsCjk(trimmed)) {
        const cjkTerms = tokenizeCjkForQuery(trimmed);
        if (cjkTerms.length > 0) {
          const runCjk = (joiner: ' AND ' | ' OR ') => {
            const ftsMatch = cjkTerms
              .map((t) => `"${t.replace(/"/g, '""')}"`)
              .join(joiner);
            return this.db
              .prepare(
                `SELECT
                   d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
                   r.address, r.city, r.postal_code, r.lat, r.lng,
                   d.raw_name, d.canonical_name, d.native_name, d.category,
                   d.description, d.price_raw, d.price_min_cents, d.price_max_cents,
                   d.variants_json, d.flavor_tags, d.dietary_tags, d.source_url,
                   r.source_type, bm25(dishes_fts_cjk) AS rank
                 FROM dishes_fts_cjk
                 JOIN dishes d ON d.id = dishes_fts_cjk.rowid
                 JOIN restaurants r ON r.id = d.restaurant_id
                 WHERE dishes_fts_cjk MATCH ?
                 ${extraWhere}
                 ORDER BY rank ASC
                 LIMIT ?`,
              )
              .all(ftsMatch, ...filterParams, sqlFtsLimit) as RawJoinedDishRow[];
          };

          collectFtsRows(runCjk(' AND '));
          if (ftsScoresById.size < 5 && cjkTerms.length >= 2) {
            collectFtsRows(runCjk(' OR '));
          }
        }
      }

      // 1b. Latin / Vietnamese diacritic-insensitive FTS5 branch
      const latinPart = foldVietnameseD(
        trimmed
          .replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
          .trim(),
      );
      if (latinPart.length > 0) {
        const terms = latinPart
          .split(/\s+/)
          .map((t) => t.replace(/[^\p{L}\p{N}]+/gu, ''))
          .filter((t) => t.length > 0);
        if (terms.length > 0) {
          const runLatin = (matchExpr: string) =>
            this.db
              .prepare(
                `SELECT
                   d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
                   r.address, r.city, r.postal_code, r.lat, r.lng,
                   d.raw_name, d.canonical_name, d.native_name, d.category,
                   d.description, d.price_raw, d.price_min_cents, d.price_max_cents,
                   d.variants_json, d.flavor_tags, d.dietary_tags, d.source_url,
                   r.source_type, bm25(dishes_fts, 3.0, 4.0, 3.0, 1.5, 2.0, 1.0) AS rank
                 FROM dishes_fts
                 JOIN dishes d ON d.id = dishes_fts.rowid
                 JOIN restaurants r ON r.id = d.restaurant_id
                 WHERE dishes_fts MATCH ?
                 ${extraWhere}
                 ORDER BY rank ASC
                 LIMIT ?`,
              )
              .all(matchExpr, ...filterParams, sqlFtsLimit) as RawJoinedDishRow[];

          const strictExpr = terms.map((t) => `"${t}"*`).join(' AND ');
          collectFtsRows(runLatin(strictExpr));

          if (ftsScoresById.size < 5 && terms.length >= 2) {
            const sigTerms = terms.filter(
              (t) => t.length >= 2 && !HYBRID_FTS_STOP_WORDS.has(t.toLowerCase()),
            );
            const relaxedTerms = sigTerms.length > 0 ? sigTerms : terms;
            if (relaxedTerms.length >= 1) {
              const relaxedExpr = relaxedTerms.map((t) => `"${t}"*`).join(' OR ');
              collectFtsRows(runLatin(relaxedExpr));
            }
          }
        }
      }
    }

    const ftsRankedIds = Array.from(ftsScoresById.entries())
      .sort((a, b) => a[1] - b[1])
      .slice(0, poolSize);

    // 2. Vector Leg (pure-Node Int8Array cosine similarity over geo-filtered dish_embeddings)
    const vectorRanked: Array<{ dish_id: number; score: number; dist: number | null }> = [];
    if (hasQueryVector) {
      const qVec = options.queryVector!;
      const qNorm = computeL2NormInt8(qVec);
      if (qNorm > 0) {
        const vecClauses = [...filterClauses];
        const vecParams = [...filterParams];
        if (options.modelId) {
          vecClauses.push('de.model_id = ?');
          vecParams.push(options.modelId);
        }
        const vecWhere =
          vecClauses.length > 0 ? `WHERE ${vecClauses.join(' AND ')}` : '';

        const embRows = this.db
          .prepare(
            `SELECT de.dish_id, de.vector_i8, de.l2_norm, r.lat, r.lng
             FROM dish_embeddings de
             JOIN dishes d ON d.id = de.dish_id
             JOIN restaurants r ON r.id = d.restaurant_id
             ${vecWhere}`,
          )
          .all(...vecParams) as Array<{
          dish_id: number;
          vector_i8: Uint8Array;
          l2_norm: number;
          lat: number | null;
          lng: number | null;
        }>;

        for (const row of embRows) {
          const dist = computeDistanceMiles(row.lat, row.lng);
          if (hasGeo && (dist === null || dist > options.radiusMiles!)) continue;
          const docVec = blobToInt8Array(row.vector_i8);
          const sim = cosineSimilarityInt8(qVec, qNorm, docVec, row.l2_norm);
          if (sim > 0) {
            vectorRanked.push({ dish_id: row.dish_id, score: sim, dist });
          }
        }

        vectorRanked.sort((a, b) => b.score - a.score);
        if (vectorRanked.length > poolSize) {
          vectorRanked.length = poolSize;
        }

        // Hydrate vector-only hits in one query
        const missingIds = vectorRanked
          .map((v) => v.dish_id)
          .filter((id) => !hydratedById.has(id));
        if (missingIds.length > 0) {
          const rows = this.db
            .prepare(
              `SELECT
                 d.id AS dish_id, d.restaurant_id, r.name AS restaurant_name,
                 r.address, r.city, r.postal_code, r.lat, r.lng,
                 d.raw_name, d.canonical_name, d.native_name, d.category,
                 d.description, d.price_raw, d.price_min_cents, d.price_max_cents,
                 d.variants_json, d.flavor_tags, d.dietary_tags, d.source_url,
                 r.source_type, 0 AS rank
               FROM dishes d
               JOIN restaurants r ON r.id = d.restaurant_id
               WHERE d.id IN (${missingIds.map(() => '?').join(',')})`,
            )
            .all(...missingIds) as RawJoinedDishRow[];

          for (const row of rows) {
            const dist = computeDistanceMiles(row.lat, row.lng);
            hydrateRow(row, dist);
          }
        }
      }
    }

    // 3. Reciprocal Rank Fusion (k = 60)
    const rrfMap = new Map<
      number,
      { rrf: number; ftsPos: number | null; vecPos: number | null; vecScore: number | null }
    >();

    for (let i = 0; i < ftsRankedIds.length; i++) {
      const [dishId] = ftsRankedIds[i];
      const rankPos = i + 1;
      rrfMap.set(dishId, {
        rrf: 1 / (rrfK + rankPos),
        ftsPos: rankPos,
        vecPos: null,
        vecScore: null,
      });
    }

    for (let i = 0; i < vectorRanked.length; i++) {
      const item = vectorRanked[i];
      const rankPos = i + 1;
      const contrib = 1 / (rrfK + rankPos);
      const existing = rrfMap.get(item.dish_id);
      if (existing) {
        existing.rrf += contrib;
        existing.vecPos = rankPos;
        existing.vecScore = item.score;
      } else {
        rrfMap.set(item.dish_id, {
          rrf: contrib,
          ftsPos: null,
          vecPos: rankPos,
          vecScore: item.score,
        });
      }
    }

    const fused: HybridDishSearchResult[] = [];
    for (const [dishId, scores] of rrfMap.entries()) {
      const entry = hydratedById.get(dishId);
      if (!entry) continue;
      const matchSource: 'hybrid' | 'vector' | 'fts' =
        scores.ftsPos !== null && scores.vecPos !== null
          ? 'hybrid'
          : scores.vecPos !== null
            ? 'vector'
            : 'fts';
      fused.push({
        ...entry.row,
        rank: scores.ftsPos !== null ? (ftsScoresById.get(dishId) ?? 0) : 0,
        rrf_score: scores.rrf,
        vector_score: scores.vecScore,
        fts_rank: scores.ftsPos,
        match_source: matchSource,
      });
    }

    fused.sort((a, b) => {
      if (Math.abs(b.rrf_score - a.rrf_score) > 1e-9) {
        return b.rrf_score - a.rrf_score;
      }
      const vecDiff = (b.vector_score ?? -1) - (a.vector_score ?? -1);
      if (Math.abs(vecDiff) > 1e-9) return vecDiff;
      const distDiff = (a.distance_miles ?? 9999) - (b.distance_miles ?? 9999);
      if (Math.abs(distDiff) > 1e-9) return distDiff;
      return a.dish_id - b.dish_id;
    });

    return fused.slice(0, limit);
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

  public getRunTotals(): { spendUsd: number; serpApiCalls: number } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS spend_usd,
                COALESCE(SUM(serpapi_calls), 0) AS serpapi_calls
         FROM run_metrics`,
      )
      .get() as { spend_usd: number; serpapi_calls: number };
    return {
      spendUsd: row.spend_usd ?? 0,
      serpApiCalls: row.serpapi_calls ?? 0,
    };
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Creates a WAL-consistent standalone SQLite snapshot using VACUUM INTO
   * and rotates older backups to keep disk usage bounded.
   */
  public createRotatingBackup(
    backupsDir: string,
    prefix: string,
    maxKeep = 3,
  ): string | null {
    if (this.dbPath === ':memory:') return null;
    fs.mkdirSync(backupsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const targetPath = path.join(backupsDir, `${prefix}-${stamp}.db`);
    const escaped = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);

    const existing = fs
      .readdirSync(backupsDir)
      .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith('.db'))
      .sort();
    while (existing.length > maxKeep) {
      const oldest = existing.shift()!;
      try {
        fs.unlinkSync(path.join(backupsDir, oldest));
      } catch {
        // ignore cleanup errors
      }
    }
    return targetPath;
  }

  /**
   * Attempts $0 menu reuse for a restaurant from either:
   *  1. An already-extracted same-brand restaurant with an identical snapshot `combinedHash` (when provided), or
   *  2. A sibling location sharing the exact same canonical brand key and official registrable domain.
   *
   * When a match is found, clones its extracted dishes (or crawled snapshots) and updates
   * `crawl_status` and stage job rows atomically so callers do not leak DB choreography.
   */
  public tryReuseSiblingMenu(
    restaurant: Pick<RestaurantRecord, 'id' | 'name' | 'website_url' | 'source_type'>,
    options: {
      combinedHash?: string;
      primarySnapshotId?: number;
      requireExtracted?: boolean;
      minDishes?: number;
    } = {},
  ): SiblingReuseResult | null {
    if (options.combinedHash) {
      const hashMatch = this.findExtractedByCombinedHash(
        options.combinedHash,
        restaurant.id,
        restaurant.name,
      );
      const siblingMatch = hashMatch
        ? null
        : this.findReusableSibling(restaurant, {
            requireExtracted: true,
            minDishes: options.minDishes,
          });
      const source = hashMatch ?? siblingMatch;
      if (!source) return null;

      const clonedDishes = this.cloneDishesFromRestaurant(
        restaurant.id,
        source.sourceRestaurantId,
        {
          combinedHash: options.combinedHash,
          primarySnapshotId: options.primarySnapshotId,
          ensureSnapshot: options.primarySnapshotId === undefined,
        },
      );
      if (clonedDishes <= 0) return null;

      this.updateRestaurantCrawlStatus(restaurant.id, 'extracted', null);
      this.updateJob(restaurant.id, 'extract', 'done');
      return {
        kind: 'dishes',
        count: clonedDishes,
        sourceRestaurantId: source.sourceRestaurantId,
        sourceName: source.sourceName,
      };
    }

    const sibling = this.findReusableSibling(restaurant, {
      requireExtracted: options.requireExtracted,
      minDishes: options.minDishes,
    });
    if (!sibling) return null;

    if (sibling.crawlStatus === 'extracted') {
      const clonedDishes = this.cloneDishesFromRestaurant(
        restaurant.id,
        sibling.sourceRestaurantId,
      );
      if (clonedDishes <= 0) return null;
      this.updateRestaurantCrawlStatus(restaurant.id, 'extracted', null);
      this.updateJob(restaurant.id, 'crawl', 'done');
      this.updateJob(restaurant.id, 'extract', 'done');
      return {
        kind: 'dishes',
        count: clonedDishes,
        sourceRestaurantId: sibling.sourceRestaurantId,
        sourceName: sibling.sourceName,
      };
    }

    const clonedSnaps = this.cloneSnapshotsFromSibling(
      restaurant.id,
      sibling.sourceRestaurantId,
    );
    if (clonedSnaps <= 0) return null;
    this.updateRestaurantCrawlStatus(restaurant.id, 'crawled', null);
    this.updateJob(restaurant.id, 'crawl', 'done');
    return {
      kind: 'snapshots',
      count: clonedSnaps,
      sourceRestaurantId: sibling.sourceRestaurantId,
      sourceName: sibling.sourceName,
    };
  }

  /**
   * Finds an already-extracted (or crawled) sibling location of a regional multi-location brand
   * sharing the exact same canonical brand name AND official registrable domain.
   * Deliberately skips first_party_ordering (e.g. distinct Toast/Square/Menufy store slugs)
   * and link_hub / third_party_marketplace URLs.
   */
  private findReusableSibling(
    restaurant: Pick<RestaurantRecord, 'id' | 'name' | 'website_url' | 'source_type'>,
    options: { requireExtracted?: boolean; minDishes?: number } = {},
  ): {
    sourceRestaurantId: number;
    sourceName: string;
    crawlStatus: 'crawled' | 'extracted';
    dishCount: number;
  } | null {
    if (!restaurant.website_url || restaurant.source_type !== 'official_site') {
      return null;
    }
    const targetBrand = normalizeBrandKey(restaurant.name);
    if (targetBrand.length < 4) return null;

    let targetHost: string;
    try {
      targetHost = getRegistrableHost(new URL(restaurant.website_url).hostname);
    } catch {
      return null;
    }
    if (!targetHost || !targetHost.includes('.')) return null;

    const minDishes = options.minDishes ?? 5;
    const statusClause = options.requireExtracted
      ? `r.crawl_status = 'extracted'`
      : `r.crawl_status IN ('extracted', 'crawled')`;

    const candidates = this.db
      .prepare(
        `SELECT r.id, r.name, r.website_url, r.crawl_status,
                (SELECT COUNT(*) FROM dishes d WHERE d.restaurant_id = r.id) AS dish_count,
                (SELECT COUNT(*) FROM menu_snapshots ms WHERE ms.restaurant_id = r.id AND ms.char_count > 0) AS snap_count
         FROM restaurants r
         WHERE r.id <> ?
           AND r.source_type = 'official_site'
           AND ${statusClause}
           AND r.website_url LIKE ?
         ORDER BY CASE WHEN r.crawl_status = 'extracted' THEN 0 ELSE 1 END ASC, dish_count DESC, r.id ASC
         LIMIT 50`,
      )
      .all(restaurant.id, `%${targetHost}%`) as Array<{
      id: number;
      name: string;
      website_url: string | null;
      crawl_status: string;
      dish_count: number;
      snap_count: number;
    }>;

    for (const c of candidates) {
      if (!c.website_url) continue;
      let candHost: string;
      try {
        candHost = getRegistrableHost(new URL(c.website_url).hostname);
      } catch {
        continue;
      }
      if (candHost !== targetHost) continue;
      if (normalizeBrandKey(c.name) !== targetBrand) continue;

      if (c.crawl_status === 'extracted' && c.dish_count >= minDishes) {
        return {
          sourceRestaurantId: c.id,
          sourceName: c.name,
          crawlStatus: 'extracted',
          dishCount: c.dish_count,
        };
      }
      if (!options.requireExtracted && c.crawl_status === 'crawled' && c.snap_count > 0) {
        return {
          sourceRestaurantId: c.id,
          sourceName: c.name,
          crawlStatus: 'crawled',
          dishCount: 0,
        };
      }
    }

    return null;
  }

  /**
   * Finds an already-extracted restaurant of the SAME brand with the exact same snapshots
   * combined_hash so Stage 4 can reuse extracted dishes at $0 Bedrock cost without cross-cloning
   * unrelated brands that happen to share a hospitality-group or mall directory URL.
   */
  private findExtractedByCombinedHash(
    combinedHash: string,
    excludeRestaurantId: number,
    targetRestaurantName?: string,
  ): { sourceRestaurantId: number; sourceName: string; dishCount: number } | null {
    const rows = this.db
      .prepare(
        `SELECT es.restaurant_id AS id, r.name, es.dish_count
         FROM extraction_state es
         JOIN restaurants r ON r.id = es.restaurant_id
         WHERE es.combined_hash = ?
           AND es.restaurant_id <> ?
           AND es.dish_count > 0
           AND r.crawl_status = 'extracted'
         ORDER BY es.dish_count DESC, es.restaurant_id ASC
         LIMIT 20`,
      )
      .all(combinedHash, excludeRestaurantId) as Array<{
      id: number;
      name: string;
      dish_count: number;
    }>;

    const targetBrand = targetRestaurantName
      ? normalizeBrandKey(targetRestaurantName)
      : null;

    for (const row of rows) {
      if (targetBrand) {
        const candBrand = normalizeBrandKey(row.name);
        const sameBrand =
          candBrand === targetBrand ||
          (candBrand.length >= 4 &&
            targetBrand.length >= 4 &&
            (candBrand.startsWith(targetBrand) || targetBrand.startsWith(candBrand))) ||
          tokenSimilarity(row.name, targetRestaurantName!) >= 0.5;
        if (!sameBrand) continue;
      }
      return {
        sourceRestaurantId: row.id,
        sourceName: row.name,
        dishCount: row.dish_count,
      };
    }

    return null;
  }

  /**
   * Copies menu snapshots from a sibling location (marked as fetch_tier = 'chain_clone')
   * so the target location skips redundant HTTP/Playwright/OCR fetching.
   */
  private cloneSnapshotsFromSibling(
    targetRestaurantId: number,
    sourceRestaurantId: number,
  ): number {
    const sourceSnaps = this.getSnapshotsForRestaurant(sourceRestaurantId);
    if (sourceSnaps.length === 0) return 0;

    return this.runInTransaction(() => {
      let count = 0;
      for (const snap of sourceSnaps) {
        this.upsertSnapshot({
          restaurant_id: targetRestaurantId,
          source_url: snap.source_url,
          source_type: snap.source_type,
          fetch_tier: 'chain_clone',
          raw_text: snap.raw_text,
          content_hash: snap.content_hash,
          cache_path: snap.cache_path,
          page_count: snap.page_count,
        });
        count++;
      }
      return count;
    });
  }

  /**
   * Clones extracted dishes from an already-extracted source restaurant into targetRestaurantId,
   * syncing both FTS5 indexes atomically at $0 Bedrock cost.
   */
  private cloneDishesFromRestaurant(
    targetRestaurantId: number,
    sourceRestaurantId: number,
    options: {
      combinedHash?: string;
      primarySnapshotId?: number;
      ensureSnapshot?: boolean;
    } = {},
  ): number {
    const sourceDishes = this.getDishesForRestaurant(sourceRestaurantId);
    if (sourceDishes.length === 0) return 0;

    let primarySnapshotId = options.primarySnapshotId;
    if (!primarySnapshotId) {
      const targetSnaps = this.getSnapshotsForRestaurant(targetRestaurantId);
      if (targetSnaps.length > 0) {
        primarySnapshotId = targetSnaps[0].id;
      } else if (options.ensureSnapshot !== false) {
        const sourceSnaps = this.getSnapshotsForRestaurant(sourceRestaurantId);
        if (sourceSnaps.length > 0) {
          primarySnapshotId = this.upsertSnapshot({
            restaurant_id: targetRestaurantId,
            source_url: sourceSnaps[0].source_url,
            source_type: sourceSnaps[0].source_type,
            fetch_tier: 'chain_clone',
            raw_text: sourceSnaps[0].raw_text,
            content_hash: sourceSnaps[0].content_hash,
            page_count: sourceSnaps[0].page_count,
          });
        } else {
          const fallbackUrl =
            this.getRestaurantById(sourceRestaurantId)?.website_url ??
            `chain-clone://restaurant/${sourceRestaurantId}`;
          const stub = `Cloned menu from sibling restaurant #${sourceRestaurantId}`;
          primarySnapshotId = this.upsertSnapshot({
            restaurant_id: targetRestaurantId,
            source_url: fallbackUrl,
            source_type: 'official_site',
            fetch_tier: 'chain_clone',
            raw_text: stub,
            content_hash: sha256(stub),
            page_count: 1,
          });
        }
      }
    }
    if (!primarySnapshotId) return 0;

    const sourceState = this.getExtractionState(sourceRestaurantId);
    const combinedHash =
      options.combinedHash ??
      sourceState?.combined_hash ??
      sha256(`clone:${sourceRestaurantId}:${sourceDishes.length}`);

    const extracted: ExtractedDish[] = sourceDishes.map((d) => ({
      raw_name: d.raw_name,
      canonical_name: d.canonical_name,
      native_name: d.native_name,
      category: d.category,
      description: d.description,
      price_raw: d.price_raw,
      price_min_cents: d.price_min_cents,
      price_max_cents: d.price_max_cents,
      variants: safeParseVariants(d.variants_json),
      is_addon: d.is_addon === 1,
      flavor_tags: safeParseStringArray(d.flavor_tags),
      dietary_tags: safeParseStringArray(d.dietary_tags),
      source_url: d.source_url,
      source_urls: safeParseStringArray(d.source_urls_json),
    }));

    return this.replaceDishesForRestaurant(
      targetRestaurantId,
      primarySnapshotId,
      combinedHash,
      extracted,
    );
  }
}

function safeParseVariants(raw: string): ExtractedDish['variants'] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
      .map((v) => ({
        label: typeof v.label === 'string' ? v.label : '',
        price_raw: typeof v.price_raw === 'string' ? v.price_raw : null,
        price_cents: typeof v.price_cents === 'number' ? v.price_cents : null,
      }))
      .filter((v) => v.label.length > 0);
  } catch {
    return [];
  }
}
