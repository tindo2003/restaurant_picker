import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initSchema } from './schema.js';
import {
  computeGeoBoundingBox,
  containsCjk,
  DISHES_FTS_BM25_WEIGHTS,
  DISHES_FTS_CJK_CREATE_SQL,
  DISHES_FTS_CREATE_SQL,
  foldVietnameseD,
  formatDishFtsEntry,
  HYBRID_FTS_STOP_WORDS,
  rebuildDishFtsIndexes,
  safeParseStringArray,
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
  DishFormat,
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
  canonical_concept?: string | null;
  dish_format?: DishFormat | null;
  vibe_cues?: string | null;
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

export interface DedupeDishesSummary {
  dryRun: boolean;
  totalDishesBefore: number;
  totalDishesAfter: number;
  duplicateGroups: number;
  duplicatesRemoved: number;
  restaurantsAffected: number;
  ftsRebuiltRows: number;
  sampleDuplicates: Array<{
    restaurant_id: number;
    normalized_raw_name: string;
    kept_dish_id: number;
    kept_raw_name: string;
    removed_dish_ids: number[];
  }>;
}

export interface DishForEnrichmentRow {
  id: number;
  restaurant_id: number;
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  category: string | null;
  description: string | null;
  enriched_at: string | null;
}

export interface DishEnrichmentUpdate {
  dishIds: number[];
  canonical_concept: string | null;
  aliases: string[];
  dish_format: DishFormat | null;
  vibe_cues: string | null;
  repaired_canonical_name?: string | null;
}

export interface CompactDatabaseSummary {
  sourcePath: string;
  outputPath: string;
  sourceBytes: number;
  outputBytes: number;
  savedBytes: number;
  savedPercent: number;
  counts: {
    restaurants: number;
    dishes: number;
    mainDishes: number;
    dishEmbeddings: number;
    dishesFts: number;
    dishesFtsCjk: number;
  };
  omittedTables: string[];
  durationMs: number;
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
      onlyWaf?: boolean;
      wafMissTag?: string;
      minPriority?: number;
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

    if (options.minPriority !== undefined) {
      clauses.push('r.priority_score >= ?');
      params.push(options.minPriority);
    }

    let orderBySql = 'ORDER BY r.is_golden DESC, r.priority_score DESC, r.id ASC';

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
      if (options.onlyWaf) {
        clauses.push(`r.crawl_status = 'failed'`);
        clauses.push(`COALESCE(r.error_reason, '') LIKE 'blocked_waf%'`);
        if (options.wafMissTag && !options.force) {
          clauses.push(`COALESCE(r.error_reason, '') NOT LIKE ?`);
          params.push(`%${options.wafMissTag}%`);
        }
        orderBySql =
          'ORDER BY r.is_golden DESC, r.priority_score DESC, r.overture_id IS NOT NULL DESC, r.id ASC';
      } else if (!options.force) {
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
      ${orderBySql}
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
      minPriority?: number;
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
    if (options.minPriority !== undefined) {
      clauses.push('r.priority_score >= ?');
      params.push(options.minPriority);
    }
    if (options.verifiedOnly) {
      clauses.push(
        `(r.is_golden = 1
          OR r.overture_id IS NOT NULL
          OR COALESCE(r.error_reason, '') LIKE 'blocked_waf%'
          OR COALESCE(r.error_reason, '') LIKE 'probe_blocked%'
          OR COALESCE(r.error_reason, '') LIKE 'probe_timeout%'
          OR (r.website_url IS NOT NULL AND COALESCE(r.error_reason, '') LIKE 'timeout%')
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
        r.priority_score DESC,
        CASE
          WHEN COALESCE(r.error_reason, '') LIKE 'blocked_waf%'
            OR COALESCE(r.error_reason, '') LIKE 'probe_blocked%'
            OR COALESCE(r.error_reason, '') LIKE 'probe_timeout%'
            OR (r.website_url IS NOT NULL AND COALESCE(r.error_reason, '') LIKE 'timeout%') THEN 1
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

  public resetPriorityScores(): number {
    const res = this.db
      .prepare(
        `UPDATE restaurants
         SET priority_score = 0,
             reddit_thread_count = 0,
             priority_updated_at = NULL`,
      )
      .run();
    return Number(res.changes ?? 0);
  }

  public updateRestaurantPriorities(
    updates: Array<{
      restaurantId: number;
      priorityScore: number;
      redditThreadCount: number;
    }>,
  ): number {
    if (updates.length === 0) return 0;
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(`
        UPDATE restaurants
        SET priority_score = ?,
            reddit_thread_count = ?,
            priority_updated_at = datetime('now'),
            updated_at = datetime('now')
        WHERE id = ?
      `);
      let changed = 0;
      for (const u of updates) {
        const res = stmt.run(
          u.priorityScore,
          u.redditThreadCount,
          u.restaurantId,
        );
        changed += Number(res.changes ?? 0);
      }
      return changed;
    });
  }

  /**
   * Atomically resets all existing priority scores and writes the new sweep's
   * priority scores in a single SQLite transaction.
   */
  public replaceRestaurantPriorities(
    updates: Array<{
      restaurantId: number;
      priorityScore: number;
      redditThreadCount: number;
    }>,
  ): { clearedRows: number; updatedRows: number } {
    return this.runInTransaction(() => {
      const clearedRows = this.resetPriorityScores();
      let updatedRows = 0;
      if (updates.length > 0) {
        const stmt = this.db.prepare(`
          UPDATE restaurants
          SET priority_score = ?,
              reddit_thread_count = ?,
              priority_updated_at = datetime('now'),
              updated_at = datetime('now')
          WHERE id = ?
        `);
        for (const u of updates) {
          const res = stmt.run(
            u.priorityScore,
            u.redditThreadCount,
            u.restaurantId,
          );
          updatedRows += Number(res.changes ?? 0);
        }
      }
      return { clearedRows, updatedRows };
    });
  }

  public getRestaurantCoverageStats(
    restaurantIds: number[],
  ): Map<
    number,
    { dishCount: number; mainDishCount: number; snapshotCount: number }
  > {
    const result = new Map<
      number,
      { dishCount: number; mainDishCount: number; snapshotCount: number }
    >();
    const uniqueIds = Array.from(new Set(restaurantIds));
    if (uniqueIds.length === 0) return result;

    for (const id of uniqueIds) {
      result.set(id, { dishCount: 0, mainDishCount: 0, snapshotCount: 0 });
    }

    const chunkSize = 500;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');

      const dishRows = this.db
        .prepare(
          `SELECT restaurant_id,
                  COUNT(*) AS dish_count,
                  SUM(CASE WHEN is_addon = 0 THEN 1 ELSE 0 END) AS main_dish_count
           FROM dishes
           WHERE restaurant_id IN (${placeholders})
           GROUP BY restaurant_id`,
        )
        .all(...chunk) as Array<{
        restaurant_id: number;
        dish_count: number;
        main_dish_count: number | null;
      }>;

      for (const row of dishRows) {
        const entry = result.get(row.restaurant_id);
        if (entry) {
          entry.dishCount = Number(row.dish_count ?? 0);
          entry.mainDishCount = Number(row.main_dish_count ?? 0);
        }
      }

      const snapRows = this.db
        .prepare(
          `SELECT restaurant_id, COUNT(*) AS snapshot_count
           FROM menu_snapshots
           WHERE restaurant_id IN (${placeholders})
           GROUP BY restaurant_id`,
        )
        .all(...chunk) as Array<{
        restaurant_id: number;
        snapshot_count: number;
      }>;

      for (const row of snapRows) {
        const entry = result.get(row.restaurant_id);
        if (entry) {
          entry.snapshotCount = Number(row.snapshot_count ?? 0);
        }
      }
    }

    return result;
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
          `SELECT id, raw_name, canonical_name, native_name, description,
                  flavor_tags, dietary_tags, canonical_concept, aliases_json, dish_format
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
        canonical_concept: string | null;
        aliases_json: string;
        dish_format: string | null;
      }>;

      const deleteFts = this.db.prepare(
        `INSERT INTO dishes_fts (
           dishes_fts, rowid, raw_name, canonical_name, native_name, description,
           flavor_tags, dietary_tags, canonical_concept, aliases_json, dish_format
         ) VALUES ('delete', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const deleteCjk = this.db.prepare(
        `DELETE FROM dishes_fts_cjk WHERE rowid = ?`,
      );

      for (const row of existingRows) {
        const entry = formatDishFtsEntry(row);
        deleteFts.run(
          row.id,
          entry.raw_name,
          entry.canonical_name,
          entry.native_name,
          entry.description,
          entry.flavor_tags,
          entry.dietary_tags,
          entry.canonical_concept,
          entry.aliases_json,
          entry.dish_format,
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
          source_url, source_urls_json, extracted_at,
          canonical_concept, aliases_json, dish_format, vibe_cues, enriched_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, datetime('now'),
          ?, ?, ?, ?, ?
        )
        RETURNING id
      `);

      const insertFts = this.db.prepare(`
        INSERT INTO dishes_fts (
          rowid, raw_name, canonical_name, native_name, description,
          flavor_tags, dietary_tags, canonical_concept, aliases_json, dish_format
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertCjk = this.db.prepare(`
        INSERT INTO dishes_fts_cjk (rowid, cjk_tokens) VALUES (?, ?)
      `);

      for (const d of dishes) {
        const flavorJson = JSON.stringify(d.flavor_tags);
        const dietaryJson = JSON.stringify(d.dietary_tags);
        const variantsJson = JSON.stringify(d.variants ?? []);
        const aliasesJson = JSON.stringify(d.aliases ?? []);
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
          d.canonical_concept ?? null,
          aliasesJson,
          d.dish_format ?? null,
          d.vibe_cues ?? null,
          d.enriched_at ?? null,
        ) as { id: number };

        const entry = formatDishFtsEntry({
          id: inserted.id,
          raw_name: d.raw_name,
          canonical_name: d.canonical_name,
          native_name: d.native_name ?? null,
          description: d.description ?? null,
          flavor_tags: d.flavor_tags,
          dietary_tags: d.dietary_tags,
          canonical_concept: d.canonical_concept ?? null,
          aliases_json: d.aliases ?? [],
          dish_format: d.dish_format ?? null,
        });

        insertFts.run(
          inserted.id,
          entry.raw_name,
          entry.canonical_name,
          entry.native_name,
          entry.description,
          entry.flavor_tags,
          entry.dietary_tags,
          entry.canonical_concept,
          entry.aliases_json,
          entry.dish_format,
        );

        if (entry.cjk_tokens.length > 0) {
          insertCjk.run(inserted.id, entry.cjk_tokens);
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

  /**
   * Cleanly rebuilds both `dishes_fts` and `dishes_fts_cjk` from the `dishes` table.
   */
  public rebuildFts(): number {
    return rebuildDishFtsIndexes(this.db);
  }

  /**
   * Repeatable SQLite dish deduplication across `(restaurant_id, normalizeText(raw_name))`.
   * Preserves the richest row (longer description, has price, more flavor_tags, has native_name,
   * has enrichment), deletes duplicate rows (cascading `dish_embeddings`), updates
   * `extraction_state.dish_count`, and rebuilds FTS5 indexes.
   */
  public dedupeDishes(options: { dryRun?: boolean } = {}): DedupeDishesSummary {
    const dryRun = Boolean(options.dryRun);
    const rows = this.db
      .prepare(`SELECT * FROM dishes ORDER BY restaurant_id ASC, id ASC`)
      .all() as unknown as DishRecord[];

    const groups = new Map<string, DishRecord[]>();
    for (const row of rows) {
      const normRaw = normalizeText(row.raw_name) || row.raw_name.trim().toLowerCase();
      if (!normRaw) continue;
      const groupKey = `${row.restaurant_id}::${normRaw}`;
      const list = groups.get(groupKey);
      if (list) list.push(row);
      else groups.set(groupKey, [row]);
    }

    const idsToDelete: number[] = [];
    const affectedRestaurants = new Set<number>();
    const sampleDuplicates: DedupeDishesSummary['sampleDuplicates'] = [];
    let duplicateGroups = 0;

    for (const [groupKey, group] of groups.entries()) {
      if (group.length <= 1) continue;
      duplicateGroups++;

      const sorted = [...group].sort((a, b) => {
        const diff = scoreDishRecordRichness(b) - scoreDishRecordRichness(a);
        if (Math.abs(diff) > 1e-6) return diff;
        return a.id - b.id;
      });
      const keeper = sorted[0];
      const losers = sorted.slice(1);
      affectedRestaurants.add(keeper.restaurant_id);
      for (const loser of losers) {
        idsToDelete.push(loser.id);
      }

      if (sampleDuplicates.length < 20) {
        const sepIdx = groupKey.indexOf('::');
        sampleDuplicates.push({
          restaurant_id: keeper.restaurant_id,
          normalized_raw_name: sepIdx >= 0 ? groupKey.slice(sepIdx + 2) : groupKey,
          kept_dish_id: keeper.id,
          kept_raw_name: keeper.raw_name,
          removed_dish_ids: losers.map((l) => l.id),
        });
      }
    }

    let ftsRebuiltRows = 0;
    if (!dryRun && idsToDelete.length > 0) {
      this.runInTransaction(() => {
        const chunkSize = 500;
        for (let i = 0; i < idsToDelete.length; i += chunkSize) {
          const chunk = idsToDelete.slice(i, i + chunkSize);
          this.db
            .prepare(
              `DELETE FROM dishes WHERE id IN (${chunk.map(() => '?').join(',')})`,
            )
            .run(...chunk);
        }

        const updateState = this.db.prepare(`
          UPDATE extraction_state
          SET dish_count = (SELECT COUNT(*) FROM dishes WHERE restaurant_id = ?)
          WHERE restaurant_id = ?
        `);
        for (const rid of affectedRestaurants) {
          updateState.run(rid, rid);
        }

        ftsRebuiltRows = rebuildDishFtsIndexes(this.db, { inTransaction: true });
      });
    }

    return {
      dryRun,
      totalDishesBefore: rows.length,
      totalDishesAfter: rows.length - idsToDelete.length,
      duplicateGroups,
      duplicatesRemoved: idsToDelete.length,
      restaurantsAffected: affectedRestaurants.size,
      ftsRebuiltRows,
      sampleDuplicates,
    };
  }

  /**
   * Lists main dishes (`is_addon = 0`) eligible for offline unique-dish enrichment.
   */
  public getDishesForEnrichment(
    options: {
      force?: boolean;
      onlyGolden?: boolean;
      restaurantIds?: number[];
    } = {},
  ): DishForEnrichmentRow[] {
    const clauses: string[] = ['d.is_addon = 0'];
    const params: Array<string | number> = [];

    if (!options.force) {
      clauses.push('d.enriched_at IS NULL');
    }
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
        d.id,
        d.restaurant_id,
        d.raw_name,
        d.canonical_name,
        d.native_name,
        d.category,
        d.description,
        d.enriched_at
      FROM dishes d
      JOIN restaurants r ON r.id = d.restaurant_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY r.is_golden DESC, d.id ASC
    `;

    return this.db
      .prepare(sql)
      .all(...params) as unknown as DishForEnrichmentRow[];
  }

  /**
   * Applies validated enrichment updates to matching `dishes` rows atomically in one transaction.
   * Caller should invoke `rebuildFts()` once enrichment batches complete.
   */
  public applyDishEnrichmentsBatch(updates: DishEnrichmentUpdate[]): number {
    if (updates.length === 0) return 0;
    return this.runInTransaction(() => {
      const updateBase = this.db.prepare(`
        UPDATE dishes
        SET canonical_concept = ?,
            aliases_json = ?,
            dish_format = ?,
            vibe_cues = ?,
            enriched_at = datetime('now')
        WHERE id = ?
      `);
      const updateWithRepair = this.db.prepare(`
        UPDATE dishes
        SET canonical_name = ?,
            canonical_concept = ?,
            aliases_json = ?,
            dish_format = ?,
            vibe_cues = ?,
            enriched_at = datetime('now')
        WHERE id = ?
      `);

      let updated = 0;
      for (const u of updates) {
        const aliasesJson = JSON.stringify(u.aliases);
        const repaired = u.repaired_canonical_name?.trim() || null;
        for (const dishId of u.dishIds) {
          const res = repaired
            ? updateWithRepair.run(
                repaired,
                u.canonical_concept,
                aliasesJson,
                u.dish_format,
                u.vibe_cues,
                dishId,
              )
            : updateBase.run(
                u.canonical_concept,
                aliasesJson,
                u.dish_format,
                u.vibe_cues,
                dishId,
              );
          updated += Number(res.changes ?? 0);
        }
      }
      return updated;
    });
  }

  /**
   * Builds a clean, deployable read-only SQLite artifact containing ONLY runtime tables
   * (`restaurants`, `dishes`, `dish_embeddings`, `dishes_fts`, `dishes_fts_cjk`), omitting bulky
   * operational tables (`menu_snapshots`, `crawl_jobs`, `extraction_state`, `run_metrics`),
   * then runs `ANALYZE` and `VACUUM`.
   */
  public compactDatabase(outPath: string): CompactDatabaseSummary {
    const start = Date.now();
    const resolvedOut = path.resolve(outPath);
    if (this.dbPath !== ':memory:' && path.resolve(this.dbPath) === resolvedOut) {
      throw new Error(
        `Refusing to compact database in-place onto active source DB (${resolvedOut}); specify a different --out path.`,
      );
    }

    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    const tmpPath = `${resolvedOut}.tmp-${process.pid}-${Date.now()}`;

    const sourceBytes =
      this.dbPath !== ':memory:' && fs.existsSync(this.dbPath)
        ? fs.statSync(this.dbPath).size +
          (fs.existsSync(`${this.dbPath}-wal`)
            ? fs.statSync(`${this.dbPath}-wal`).size
            : 0)
        : 0;

    const targetDb = new DatabaseSync(tmpPath);
    let restaurantsCopied = 0;
    let dishesCopied = 0;
    let mainDishesCopied = 0;
    let embeddingsCopied = 0;
    let ftsRows = 0;
    let ftsCjkRows = 0;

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

      targetDb.exec('BEGIN');
      try {
        const insertRest = targetDb.prepare(`
          INSERT INTO restaurants (
            id, external_id, overture_id, source, name, normalized_name,
            address, city, postal_code, lat, lng, phone,
            website_url, website_source, source_type, fallback_url,
            is_golden, golden_note, crawl_status, last_crawled_at,
            error_reason, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const r of this.db
          .prepare(`SELECT * FROM restaurants ORDER BY id ASC`)
          .iterate() as IterableIterator<Record<string, unknown>>) {
          insertRest.run(
            r.id as number,
            r.external_id as string,
            (r.overture_id as string | null) ?? null,
            r.source as string,
            r.name as string,
            r.normalized_name as string,
            r.address as string,
            r.city as string,
            r.postal_code as string,
            (r.lat as number | null) ?? null,
            (r.lng as number | null) ?? null,
            (r.phone as string | null) ?? null,
            (r.website_url as string | null) ?? null,
            (r.website_source as string | null) ?? null,
            (r.source_type as string | null) ?? null,
            (r.fallback_url as string | null) ?? null,
            r.is_golden as number,
            (r.golden_note as string | null) ?? null,
            r.crawl_status as string,
            (r.last_crawled_at as string | null) ?? null,
            (r.error_reason as string | null) ?? null,
            r.created_at as string,
            r.updated_at as string,
          );
          restaurantsCopied++;
        }

        const insertDish = targetDb.prepare(`
          INSERT INTO dishes (
            id, restaurant_id, snapshot_id, raw_name, canonical_name, native_name,
            category, description, price_raw, price_min_cents, price_max_cents,
            variants_json, is_addon, flavor_tags, dietary_tags,
            source_url, source_urls_json, extracted_at,
            canonical_concept, aliases_json, dish_format, vibe_cues, enriched_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const d of this.db
          .prepare(`SELECT * FROM dishes ORDER BY id ASC`)
          .iterate() as IterableIterator<Record<string, unknown>>) {
          const isAddon = Number(d.is_addon ?? 0);
          insertDish.run(
            d.id as number,
            d.restaurant_id as number,
            d.snapshot_id as number,
            d.raw_name as string,
            d.canonical_name as string,
            (d.native_name as string | null) ?? null,
            (d.category as string | null) ?? null,
            (d.description as string | null) ?? null,
            (d.price_raw as string | null) ?? null,
            (d.price_min_cents as number | null) ?? null,
            (d.price_max_cents as number | null) ?? null,
            (d.variants_json as string) ?? '[]',
            isAddon,
            (d.flavor_tags as string) ?? '[]',
            (d.dietary_tags as string) ?? '[]',
            d.source_url as string,
            (d.source_urls_json as string) ?? '[]',
            d.extracted_at as string,
            (d.canonical_concept as string | null) ?? null,
            (d.aliases_json as string) ?? '[]',
            (d.dish_format as string | null) ?? null,
            (d.vibe_cues as string | null) ?? null,
            (d.enriched_at as string | null) ?? null,
          );
          dishesCopied++;
          if (isAddon === 0) mainDishesCopied++;
        }

        const insertEmb = targetDb.prepare(`
          INSERT INTO dish_embeddings (
            dish_id, model_id, dims, text_hash, vector_i8, l2_norm, vibe_cues, embedded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const e of this.db
          .prepare(`SELECT * FROM dish_embeddings ORDER BY dish_id ASC`)
          .iterate() as IterableIterator<Record<string, unknown>>) {
          insertEmb.run(
            e.dish_id as number,
            e.model_id as string,
            e.dims as number,
            e.text_hash as string,
            e.vector_i8 as Uint8Array,
            e.l2_norm as number,
            (e.vibe_cues as string | null) ?? null,
            e.embedded_at as string,
          );
          embeddingsCopied++;
        }

        ftsRows = rebuildDishFtsIndexes(targetDb, { inTransaction: true });
        targetDb.exec('COMMIT');
      } catch (err) {
        targetDb.exec('ROLLBACK');
        throw err;
      }

      ftsCjkRows = Number(
        (
          targetDb
            .prepare(`SELECT COUNT(*) AS cnt FROM dishes_fts_cjk`)
            .get() as { cnt: number }
        )?.cnt ?? 0,
      );

      targetDb.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = FULL;
        ANALYZE;
        VACUUM;
      `);
      targetDb.close();

      // Remove any stale WAL/SHM sidecars next to the target file before rename
      for (const suffix of ['-wal', '-shm']) {
        try {
          fs.unlinkSync(`${resolvedOut}${suffix}`);
        } catch {
          // ignore if absent
        }
      }
      fs.renameSync(tmpPath, resolvedOut);
    } catch (err) {
      try {
        targetDb.close();
      } catch {
        // ignore close failure
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }

    const outputBytes = fs.existsSync(resolvedOut)
      ? fs.statSync(resolvedOut).size
      : 0;
    const savedBytes = Math.max(0, sourceBytes - outputBytes);
    const savedPercent =
      sourceBytes > 0
        ? Math.round((savedBytes / sourceBytes) * 1000) / 10
        : 0;

    return {
      sourcePath: this.dbPath,
      outputPath: resolvedOut,
      sourceBytes,
      outputBytes,
      savedBytes,
      savedPercent,
      counts: {
        restaurants: restaurantsCopied,
        dishes: dishesCopied,
        mainDishes: mainDishesCopied,
        dishEmbeddings: embeddingsCopied,
        dishesFts: ftsRows,
        dishesFtsCjk: ftsCjkRows,
      },
      omittedTables: [
        'menu_snapshots',
        'crawl_jobs',
        'extraction_state',
        'run_metrics',
      ],
      durationMs: Date.now() - start,
    };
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
               d.canonical_concept, d.dish_format, d.vibe_cues,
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
        .split(/[^\p{L}\p{N}]+/u)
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
               d.canonical_concept, d.dish_format, d.vibe_cues,
               bm25(dishes_fts, ${DISHES_FTS_BM25_WEIGHTS}) AS rank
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
        d.canonical_concept,
        d.dish_format,
        d.vibe_cues,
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
        canonical_concept: row.canonical_concept ?? null,
        dish_format: row.dish_format ?? null,
        vibe_cues: row.vibe_cues ?? null,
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
                   r.source_type, d.canonical_concept, d.dish_format, d.vibe_cues,
                   bm25(dishes_fts_cjk) AS rank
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
          .split(/[^\p{L}\p{N}]+/u)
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
                   r.source_type, d.canonical_concept, d.dish_format, d.vibe_cues,
                   bm25(dishes_fts, ${DISHES_FTS_BM25_WEIGHTS}) AS rank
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
                 r.source_type, d.canonical_concept, d.dish_format, d.vibe_cues,
                 0 AS rank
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
           brightdata_sessions, estimated_cost_usd, duration_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.run_id,
        input.stage,
        input.restaurants_processed,
        input.input_tokens,
        input.output_tokens,
        input.grounding_calls ?? 0,
        input.serpapi_calls ?? 0,
        input.brightdata_sessions ?? 0,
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
      canonical_concept: d.canonical_concept ?? null,
      aliases: safeParseStringArray(d.aliases_json),
      dish_format: d.dish_format ?? null,
      vibe_cues: d.vibe_cues ?? null,
      enriched_at: d.enriched_at ?? null,
    }));

    return this.replaceDishesForRestaurant(
      targetRestaurantId,
      primarySnapshotId,
      combinedHash,
      extracted,
    );
  }
}

function scoreDishRecordRichness(row: DishRecord): number {
  let score = 0;
  const desc = row.description?.trim() ?? '';
  if (desc.length > 0) {
    score += 20 + Math.min(200, desc.length) * 0.1;
  }
  if (row.price_min_cents !== null) {
    score += 35;
  } else if (row.price_raw && row.price_raw.trim().length > 0) {
    score += 25;
  }
  const variants = safeParseVariants(row.variants_json);
  score += Math.min(20, variants.length * 3);

  const flavorTags = safeParseStringArray(row.flavor_tags);
  score += Math.min(50, flavorTags.length * 5);

  const dietaryTags = safeParseStringArray(row.dietary_tags);
  score += Math.min(20, dietaryTags.length * 2);

  if (row.native_name && row.native_name.trim().length > 0) {
    score += 15;
  }
  if (row.category && row.category.trim().length > 0) {
    score += 5;
  }
  if (row.is_addon === 0) {
    score += 10;
  }
  if (row.enriched_at) {
    score += 25;
  }
  if (row.canonical_concept && row.canonical_concept.trim().length > 0) {
    score += 10;
  }
  if (row.dish_format) {
    score += 5;
  }
  if (row.vibe_cues && row.vibe_cues.trim().length > 0) {
    score += 5;
  }
  return score;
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
