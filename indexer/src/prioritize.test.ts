import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MenuStore } from './db/store.js';
import { mergeCompactedMenuDbs } from './db/merge.js';
import { DISHES_FTS_CREATE_SQL, DISHES_FTS_CJK_CREATE_SQL } from './db/fts.js';
import { computeL2NormInt8 } from './db/vector.js';
import { sha256 } from './utils/text.js';
import {
  PRIORITIZE_REGION_PRESETS,
  SUBREDDIT_CORE_CITIES,
  isFoodRelevantThread,
  resolvePrioritizeScope,
} from './prioritize/presets.js';
import {
  ArcticShiftProvider,
  BaseMentionProvider,
  RedditOAuthProvider,
  createMentionProvider,
  type MentionComment,
  type MentionThread,
} from './prioritize/providers.js';
import {
  RestaurantMatcher,
  UnmatchedCandidateAccumulator,
  buildRestaurantMatchAliases,
} from './prioritize/matcher.js';
import {
  HALF_LIFE_DAYS,
  UPVOTE_LOG_FACTOR,
  computeRecencyDecay,
  scoreRestaurantMentions,
} from './prioritize/scorer.js';
import { runPrioritizeReddit } from './prioritize/redditPrioritizer.js';
import type { RestaurantRecord } from './types.js';

function makeRestaurant(
  overrides: Partial<RestaurantRecord> & { id: number; name: string },
): RestaurantRecord {
  const { id, name, ...rest } = overrides;
  return {
    id,
    external_id: `ext-${id}`,
    overture_id: null,
    source: 'overture',
    name,
    normalized_name: name.toLowerCase(),
    address: '',
    city: 'SAN JOSE',
    postal_code: '95112',
    lat: 37.3382,
    lng: -121.8863,
    phone: null,
    website_url: null,
    website_source: null,
    source_type: null,
    fallback_url: null,
    is_golden: 0,
    golden_note: null,
    crawl_status: 'pending',
    last_crawled_at: null,
    error_reason: null,
    priority_score: 0,
    reddit_thread_count: 0,
    priority_updated_at: null,
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
    ...rest,
  };
}

describe('R3 — Mention Prioritization & Seed-Gap Reporting', () => {
  it('migrates legacy schema non-destructively and excludes priority columns from compactDatabase() while staying merge-compatible', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioritize-legacy-'));
    const legacyDbPath = path.join(tmpDir, 'legacy.db');
    const compact1Path = path.join(tmpDir, 'compact-1.db');
    const compact2SrcPath = path.join(tmpDir, 'compact-2-src.db');
    const compact2Path = path.join(tmpDir, 'compact-2.db');
    const mergedPath = path.join(tmpDir, 'merged.db');

    try {
      // 1. Create an older SQLite DB missing priority_score, reddit_thread_count, priority_updated_at, and brightdata_sessions
      const rawDb = new DatabaseSync(legacyDbPath);
      try {
        rawDb.exec(`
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
          CREATE TABLE crawl_jobs (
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
          CREATE TABLE menu_snapshots (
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
          CREATE TABLE extraction_state (
            restaurant_id INTEGER PRIMARY KEY REFERENCES restaurants(id) ON DELETE CASCADE,
            combined_hash TEXT NOT NULL,
            dish_count INTEGER NOT NULL DEFAULT 0,
            extracted_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE TABLE dishes (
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
          CREATE TABLE run_metrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL,
            stage TEXT NOT NULL,
            restaurants_processed INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            grounding_calls INTEGER NOT NULL DEFAULT 0,
            serpapi_calls INTEGER NOT NULL DEFAULT 0,
            estimated_cost_usd REAL NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO restaurants (external_id, name, normalized_name, city, postal_code, lat, lng, crawl_status)
          VALUES ('legacy-1', 'Legacy Pho House', 'legacy pho house', 'SAN JOSE', '95122', 37.332, -121.856, 'crawled');
          INSERT INTO run_metrics (run_id, stage, restaurants_processed) VALUES ('r-old', 'crawl', 1);
        `);
      } finally {
        rawDb.close();
      }

      // 2. Open with MenuStore -> triggers non-destructive ALTER TABLE migrations
      const store = new MenuStore(legacyDbPath);
      const vec = new Int8Array([10, 20, 30, 40]);
      try {
        const legacyRow = store.getRestaurantById(1)!;
        assert.equal(legacyRow.name, 'Legacy Pho House');
        assert.equal(legacyRow.priority_score, 0);
        assert.equal(legacyRow.reddit_thread_count, 0);
        assert.equal(legacyRow.priority_updated_at, null);

        // Verify idx_restaurants_priority and brightdata_sessions column exist
        const idx = store.db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_restaurants_priority'`)
          .get() as { name: string } | undefined;
        assert.equal(idx?.name, 'idx_restaurants_priority');

        const metricCols = (
          store.db.prepare(`PRAGMA table_info(run_metrics)`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        assert.ok(metricCols.includes('brightdata_sessions'));

        store.recordRunMetrics({
          run_id: 'r-new',
          stage: 'crawl',
          restaurants_processed: 1,
          input_tokens: 0,
          output_tokens: 0,
          brightdata_sessions: 3,
          estimated_cost_usd: 0,
          duration_ms: 100,
        });
        const newMetric = store.db
          .prepare(`SELECT brightdata_sessions FROM run_metrics WHERE run_id = 'r-new'`)
          .get() as { brightdata_sessions: number };
        assert.equal(newMetric.brightdata_sessions, 3);

        // Set priority and add dish + embedding before compacting
        store.updateRestaurantPriorities([
          { restaurantId: 1, priorityScore: 14.25, redditThreadCount: 5 },
        ]);
        const sid = store.upsertSnapshot({
          restaurant_id: 1,
          source_url: 'https://legacypho.example.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: 'Pho Tai $15.00',
          content_hash: sha256('legacy-menu'),
        });
        store.replaceDishesForRestaurant(1, sid, sha256('legacy-v1'), [
          {
            raw_name: 'Pho Tai',
            canonical_name: 'Beef Pho',
            native_name: null,
            category: 'Noodle Soup',
            description: 'Beef broth with rare steak',
            price_raw: '$15.00',
            price_min_cents: 1500,
            price_max_cents: 1500,
            variants: [],
            is_addon: false,
            flavor_tags: ['savory'],
            dietary_tags: [],
            source_url: 'https://legacypho.example.com/menu',
          },
        ]);
        const dishId = store.getDishesForRestaurant(1)[0].id;
        store.upsertDishEmbeddingsBatch([
          {
            dish_id: dishId,
            model_id: 'cohere.embed-multilingual-v3',
            dims: 4,
            text_hash: sha256('legacy-dish-1'),
            vector_i8: new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
            l2_norm: computeL2NormInt8(vec),
            vibe_cues: 'savory broth',
          },
        ]);
        store.compactDatabase(compact1Path);
      } finally {
        store.close();
      }

      // 3. Verify compacted DB omits priority columns
      const compactDb = new DatabaseSync(compact1Path, { readOnly: true });
      try {
        const compactRestCols = (
          compactDb.prepare(`PRAGMA table_info(restaurants)`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        assert.equal(compactRestCols.includes('priority_score'), false);
        assert.equal(compactRestCols.includes('reddit_thread_count'), false);
        assert.equal(compactRestCols.includes('priority_updated_at'), false);
      } finally {
        compactDb.close();
      }

      // 4. Verify mergeCompactedMenuDbs still cleanly merges two compacted DBs
      const store2 = new MenuStore(compact2SrcPath);
      try {
        const r2Id = store2.upsertRestaurant({
          external_id: 'sf-append-1',
          name: 'SF Ramen House',
          city: 'SAN FRANCISCO',
          postal_code: '94103',
          lat: 37.775,
          lng: -122.418,
          website_url: 'https://sframen.example.com',
        });
        const sid2 = store2.upsertSnapshot({
          restaurant_id: r2Id,
          source_url: 'https://sframen.example.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: 'Tonkotsu Ramen $18.00',
          content_hash: sha256('sf-menu'),
        });
        store2.replaceDishesForRestaurant(r2Id, sid2, sha256('sf-v1'), [
          {
            raw_name: 'Tonkotsu Ramen',
            canonical_name: 'Tonkotsu Ramen',
            native_name: null,
            category: 'Ramen',
            description: 'Rich pork bone broth',
            price_raw: '$18.00',
            price_min_cents: 1800,
            price_max_cents: 1800,
            variants: [],
            is_addon: false,
            flavor_tags: ['rich'],
            dietary_tags: [],
            source_url: 'https://sframen.example.com/menu',
          },
        ]);
        const d2Id = store2.getDishesForRestaurant(r2Id)[0].id;
        store2.upsertDishEmbeddingsBatch([
          {
            dish_id: d2Id,
            model_id: 'cohere.embed-multilingual-v3',
            dims: 4,
            text_hash: sha256('sf-dish-1'),
            vector_i8: new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
            l2_norm: computeL2NormInt8(vec),
            vibe_cues: 'rich tonkotsu',
          },
        ]);
        store2.compactDatabase(compact2Path);
      } finally {
        store2.close();
      }

      const mergeSummary = mergeCompactedMenuDbs({
        basePath: compact1Path,
        appendPath: compact2Path,
        outPath: mergedPath,
      });
      assert.equal(mergeSummary.quickCheckOk, true);
      assert.equal(mergeSummary.mergedCounts.restaurants, 2);
      assert.equal(mergeSummary.mergedCounts.dishes, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('orders queues by priority_score and enforces minPriority across resolve, crawl, onlyWaf, extract, and serpapi_backfill', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioritize-queue-'));
    try {
      const store = new MenuStore(path.join(tmpDir, 'menus.db'));
      try {
        // Resolve candidates (no website_url)
        const resLow = store.upsertRestaurant({
          external_id: 'res-low',
          name: 'Resolve Low',
          city: 'SAN JOSE',
        });
        const resHigh = store.upsertRestaurant({
          external_id: 'res-high',
          name: 'Resolve High',
          city: 'SAN JOSE',
        });
        const resGolden = store.upsertRestaurant({
          external_id: 'res-golden',
          name: 'Resolve Golden',
          city: 'SAN JOSE',
          is_golden: true,
        });

        // Crawl candidates (pending crawl)
        const crawlLow = store.upsertRestaurant({
          external_id: 'crawl-low',
          name: 'Crawl Low',
          website_url: 'https://crawl-low.example.com',
          source_type: 'official_site',
        });
        const crawlHigh = store.upsertRestaurant({
          external_id: 'crawl-high',
          name: 'Crawl High',
          website_url: 'https://crawl-high.example.com',
          source_type: 'official_site',
        });

        // onlyWaf candidates (failed with blocked_waf)
        const wafOvertureLow = store.upsertRestaurant({
          external_id: 'waf-ov-low',
          overture_id: 'ov-1',
          name: 'WAF Overture Low',
          website_url: 'https://waf-low.example.com',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(wafOvertureLow, 'failed', 'blocked_waf: 403');
        store.updateJob(wafOvertureLow, 'crawl', 'failed', 'blocked_waf: 403');

        const wafNoOvertureHigh = store.upsertRestaurant({
          external_id: 'waf-no-ov-high',
          overture_id: null,
          name: 'WAF High Priority',
          website_url: 'https://waf-high.example.com',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(wafNoOvertureHigh, 'failed', 'blocked_waf: 403');
        store.updateJob(wafNoOvertureHigh, 'crawl', 'failed', 'blocked_waf: 403');

        // Extract candidates (with snapshots)
        const extLow = store.upsertRestaurant({
          external_id: 'ext-low',
          name: 'Extract Low',
          website_url: 'https://ext-low.example.com',
          source_type: 'official_site',
        });
        store.updateJob(extLow, 'crawl', 'done');
        store.upsertSnapshot({
          restaurant_id: extLow,
          source_url: 'https://ext-low.example.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: 'Dish A $10.00\nDish B $12.00',
          content_hash: sha256('ext-low'),
        });

        const extHigh = store.upsertRestaurant({
          external_id: 'ext-high',
          name: 'Extract High',
          website_url: 'https://ext-high.example.com',
          source_type: 'official_site',
        });
        store.updateJob(extHigh, 'crawl', 'done');
        store.upsertSnapshot({
          restaurant_id: extHigh,
          source_url: 'https://ext-high.example.com/menu',
          source_type: 'official_site',
          fetch_tier: 'static_html',
          raw_text: 'Dish C $14.00\nDish D $16.00',
          content_hash: sha256('ext-high'),
        });

        // SerpApi backfill candidates (no_website vs blocked_waf)
        const serpLowWaf = store.upsertRestaurant({
          external_id: 'serp-low-waf',
          name: 'Serp Low WAF',
          website_url: 'https://serp-low.example.com',
          source_type: 'official_site',
        });
        store.updateRestaurantCrawlStatus(serpLowWaf, 'failed', 'blocked_waf: 403');
        store.updateJob(serpLowWaf, 'crawl', 'failed', 'blocked_waf: 403');

        const serpHighNoSite = store.upsertRestaurant({
          external_id: 'serp-high-nosite',
          name: 'Serp High NoSite',
        });
        store.updateJob(serpHighNoSite, 'resolve', 'done');
        store.updateRestaurantCrawlStatus(serpHighNoSite, 'no_website', 'no_website');

        store.updateRestaurantPriorities([
          { restaurantId: resGolden, priorityScore: 0.5, redditThreadCount: 1 },
          { restaurantId: resHigh, priorityScore: 9.0, redditThreadCount: 3 },
          { restaurantId: resLow, priorityScore: 1.0, redditThreadCount: 1 },
          { restaurantId: crawlHigh, priorityScore: 12.0, redditThreadCount: 4 },
          { restaurantId: crawlLow, priorityScore: 2.0, redditThreadCount: 1 },
          { restaurantId: wafNoOvertureHigh, priorityScore: 15.0, redditThreadCount: 5 },
          { restaurantId: wafOvertureLow, priorityScore: 3.5, redditThreadCount: 2 },
          { restaurantId: extHigh, priorityScore: 11.0, redditThreadCount: 3 },
          { restaurantId: extLow, priorityScore: 1.5, redditThreadCount: 1 },
          { restaurantId: serpHighNoSite, priorityScore: 20.0, redditThreadCount: 6 },
          { restaurantId: serpLowWaf, priorityScore: 2.5, redditThreadCount: 1 },
        ]);

        // Resolve: golden first, then priority DESC; minPriority=5 excludes golden(0.5) and low(1.0)
        assert.deepEqual(
          store.getRestaurantsForStage('resolve').map((r) => r.id),
          [resGolden, resHigh, resLow],
        );
        assert.deepEqual(
          store.getRestaurantsForStage('resolve', { minPriority: 5 }).map((r) => r.id),
          [resHigh],
        );

        // Crawl (standard): priority DESC + minPriority=5
        assert.deepEqual(
          store.getRestaurantsForStage('crawl').map((r) => r.id),
          [crawlHigh, crawlLow],
        );
        assert.deepEqual(
          store.getRestaurantsForStage('crawl', { minPriority: 5 }).map((r) => r.id),
          [crawlHigh],
        );

        // Crawl (onlyWaf): priority_score beats overture_id IS NOT NULL + minPriority
        assert.deepEqual(
          store.getRestaurantsForStage('crawl', { onlyWaf: true }).map((r) => r.id),
          [wafNoOvertureHigh, wafOvertureLow, serpLowWaf],
        );
        assert.deepEqual(
          store.getRestaurantsForStage('crawl', { onlyWaf: true, minPriority: 4 }).map((r) => r.id),
          [wafNoOvertureHigh],
        );

        // Extract: priority DESC + minPriority=5
        assert.deepEqual(
          store.getRestaurantsForStage('extract').map((r) => r.id),
          [extHigh, extLow],
        );
        assert.deepEqual(
          store.getRestaurantsForStage('extract', { minPriority: 5 }).map((r) => r.id),
          [extHigh],
        );

        // SerpApi backfill: priority DESC ahead of error_reason bucket + minPriority
        const serpAll = store.getRestaurantsForStage('serpapi_backfill');
        assert.equal(serpAll[0].id, serpHighNoSite);
        const serpMin10 = store.getRestaurantsForStage('serpapi_backfill', {
          minPriority: 10,
        });
        assert.deepEqual(
          serpMin10.map((r) => r.id),
          [serpHighNoSite, wafNoOvertureHigh],
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes BayAreaFood/BayAreaFoodies in all 5 Bay Area county presets, dedupes bay_area_core5, and honors --region + --subreddits override', () => {
    const countyPresets = ['scc', 'sf', 'alameda', 'san_mateo', 'contra_costa'] as const;
    for (const region of countyPresets) {
      const spec = PRIORITIZE_REGION_PRESETS[region];
      assert.ok(spec.dedicatedFoodSubs.includes('BayAreaFood'), `${region} missing BayAreaFood`);
      assert.ok(spec.dedicatedFoodSubs.includes('BayAreaFoodies'), `${region} missing BayAreaFoodies`);

      const scope = resolvePrioritizeScope({ region });
      assert.deepEqual(scope.bbox, spec.bbox);
      assert.ok(scope.targets.some((t) => t.name === 'BayAreaFood' && !t.isGeneralSub));
      assert.ok(scope.targets.some((t) => t.name === 'BayAreaFoodies' && !t.isGeneralSub));
    }

    // bay_area_core5 deduplicates shared subreddits case-insensitively
    const core5Scope = resolvePrioritizeScope({ region: 'bay_area_core5' });
    const lowerSubs = core5Scope.targets.map((t) => t.name.toLowerCase());
    assert.equal(new Set(lowerSubs).size, lowerSubs.length);
    assert.equal(lowerSubs.filter((s) => s === 'bayareafood').length, 1);
    assert.equal(lowerSubs.filter((s) => s === 'eastbay').length, 1);

    // --region + --subreddits overrides ONLY the subreddit list while keeping --region bbox
    const overrideScope = resolvePrioritizeScope({
      region: 'scc',
      subreddits: ['r/AskSF', 'BayAreaFood'],
    });
    assert.deepEqual(overrideScope.bbox, PRIORITIZE_REGION_PRESETS.scc.bbox);
    assert.deepEqual(
      overrideScope.targets.map((t) => ({ name: t.name, isGeneralSub: t.isGeneralSub })),
      [
        { name: 'AskSF', isGeneralSub: true },
        { name: 'BayAreaFood', isGeneralSub: false },
      ],
    );

    // --subreddits alone has bbox=null (matches all DB restaurants)
    const subsOnly = resolvePrioritizeScope({ subreddits: ['SanJose', 'MyCustomFoodSub'] });
    assert.equal(subsOnly.bbox, null);
    assert.deepEqual(subsOnly.cities, []);
    assert.deepEqual(
      subsOnly.targets.map((t) => ({ name: t.name, isGeneralSub: t.isGeneralSub })),
      [
        { name: 'SanJose', isGeneralSub: true },
        { name: 'MyCustomFoodSub', isGeneralSub: false },
      ],
    );

    assert.throws(() => resolvePrioritizeScope({}), /Either --region/);
    assert.ok(SUBREDDIT_CORE_CITIES.asksf.includes('SAN FRANCISCO'));
    assert.equal(isFoodRelevantThread('Best ramen in South Bay?', null), true);
    assert.equal(isFoodRelevantThread('Traffic on I-280 this morning', null), false);
    assert.equal(isFoodRelevantThread('Question about downtown', 'Food & Drink'), true);
  });

  it('guards against generic/short/dish tokens and disambiguates multi-branch chains via street/city cues and deterministic top-3 split', () => {
    // Alias guard checks
    assert.deepEqual(buildRestaurantMatchAliases('Pho'), []);
    assert.deepEqual(buildRestaurantMatchAliases('Banh Mi'), []);
    assert.deepEqual(buildRestaurantMatchAliases('Kitchen'), []);
    const phoKimAliases = buildRestaurantMatchAliases('Pho Kim Long Restaurant');
    assert.ok(phoKimAliases.includes('pho kim long'));
    const houseOfPhoAliases = buildRestaurantMatchAliases('House of Pho');
    assert.equal(houseOfPhoAliases.includes('pho'), false);

    const restaurants: RestaurantRecord[] = [
      makeRestaurant({
        id: 1,
        name: 'Golden Kitchen',
        city: 'SAN JOSE',
        address: '100 Main St',
      }),
      makeRestaurant({
        id: 2,
        name: 'Pho Ha Noi',
        city: 'SAN JOSE',
        address: '969 Story Rd',
        website_url: 'https://phohanoi.com',
        overture_id: 'ov-phn-sj',
      }),
      makeRestaurant({
        id: 3,
        name: 'Pho Ha Noi',
        city: 'CUPERTINO',
        address: '10100 S De Anza Blvd',
        website_url: 'https://phohanoi.com',
      }),
      makeRestaurant({
        id: 4,
        name: 'Pho Ha Noi',
        city: 'PALO ALTO',
        address: '2600 El Camino Real',
      }),
      // 4 branches of Dumpling Time to verify top-3 deterministic tie-breaking inside bay_area_core5
      makeRestaurant({
        id: 10,
        name: 'Dumpling Time',
        city: 'OAKLAND',
        address: '2000 Broadway',
        website_url: 'https://dumplingtime.com',
        overture_id: null,
        lat: 37.808,
        lng: -122.268,
      }),
      makeRestaurant({
        id: 11,
        name: 'Dumpling Time',
        city: 'SAN FRANCISCO',
        address: '11 Division St',
        website_url: null,
        overture_id: 'ov-dt-sf2',
        lat: 37.769,
        lng: -122.406,
      }),
      makeRestaurant({
        id: 12,
        name: 'Dumpling Time',
        city: 'SAN FRANCISCO',
        address: '1910 Lombard St',
        website_url: 'https://dumplingtime.com',
        overture_id: null,
        lat: 37.800,
        lng: -122.433,
      }),
      makeRestaurant({
        id: 13,
        name: 'Dumpling Time',
        city: 'SAN JOSE',
        address: '378 Santana Row',
        website_url: 'https://dumplingtime.com',
        overture_id: 'ov-dt-sj',
        lat: 37.321,
        lng: -121.948,
      }),
    ];

    const matcher = new RestaurantMatcher(
      restaurants,
      PRIORITIZE_REGION_PRESETS.bay_area_core5.bbox,
      PRIORITIZE_REGION_PRESETS.bay_area_core5.cities,
    );

    const makeThread = (
      id: string,
      subreddit: string,
      title: string,
      commentBody: string,
    ): MentionThread => ({
      id,
      subreddit,
      title,
      selftext: '',
      createdUtc: 1_760_000_000,
      score: 10,
      numComments: 1,
      linkFlairText: null,
      permalink: `/r/${subreddit}/comments/${id}/`,
      comments: [{ id: `${id}-c1`, body: commentBody, score: 5, createdUtc: 1_760_000_100 }],
    });

    // 1. Generic single words ("Golden", "House", "Kitchen") and bare dishes ("pho", "banh mi", "dim sum") do NOT false-match
    const genericRes = matcher.matchThread(
      makeThread(
        't-gen',
        'SanJose',
        'Best pho and banh mi in town?',
        'This golden house serves great dim sum and ramen in the kitchen.',
      ),
      true,
    );
    assert.equal(genericRes.matchedHits.length, 0);

    // 2. Street cue isolates Story Rd SAN JOSE branch of Pho Ha Noi
    const streetRes = matcher.matchThread(
      makeThread(
        't-street',
        'SanJose',
        'Where to get bun dau mam tom?',
        'Definitely go to Pho Ha Noi on Story Rd!',
      ),
      true,
    );
    assert.deepEqual(
      streetRes.matchedHits.map((h) => ({ id: h.restaurantId, weight: h.weight })),
      [{ id: 2, weight: 1 }],
    );

    // 3. City shorthand ("PA" -> Palo Alto) isolates Palo Alto branch
    const cityRes = matcher.matchThread(
      makeThread(
        't-city',
        'BayAreaFood',
        'North Peninsula eats',
        'Pho Ha Noi in PA has the best broth.',
      ),
      false,
    );
    assert.deepEqual(
      cityRes.matchedHits.map((h) => ({ id: h.restaurantId, weight: h.weight })),
      [{ id: 4, weight: 1 }],
    );

    // 4. Uncued mention in r/AskSF picks top 3 deterministically:
    // SF w/ website (#12) -> SF w/o website (#11) -> SJ w/ website+overture (#13) [beating Oakland w/ website only (#10)]
    const tieRes = matcher.matchThread(
      makeThread(
        't-tie',
        'AskSF',
        'Favorite XLB spots?',
        'I love Dumpling Time for soup dumplings.',
      ),
      true,
    );
    assert.equal(tieRes.matchedHits.length, 3);
    assert.deepEqual(
      tieRes.matchedHits.map((h) => h.restaurantId),
      [12, 11, 13],
    );
    for (const h of tieRes.matchedHits) {
      assert.ok(Math.abs(h.weight - 1 / 3) < 1e-9);
    }

    // In r/SanJose inside bay_area_core5, SJ branch (#13) ranks #1 (inCore=1),
    // followed by website-bearing branches (#10, #12) ahead of #11 (no website)
    const sjTieRes = matcher.matchThread(
      makeThread(
        't-tie-sj',
        'SanJose',
        'Best dumplings?',
        'Try Dumpling Time this weekend.',
      ),
      true,
    );
    assert.deepEqual(
      sjTieRes.matchedHits.map((h) => h.restaurantId),
      [13, 10, 12],
    );
  });

  it('computes 12-month half-life recency decay, logarithmic upvote boost, and per-thread deduplication', () => {
    const nowSec = 1_760_000_000;
    const oneYearAgo = nowSec - HALF_LIFE_DAYS * 86_400;

    assert.equal(computeRecencyDecay(nowSec, nowSec), 1);
    assert.ok(Math.abs(computeRecencyDecay(oneYearAgo, nowSec) - 0.5) < 1e-9);

    const scored = scoreRestaurantMentions(
      [
        // Duplicate hits for same restaurant in thread t1 -> deduplicated (takes max weight=1)
        { restaurantId: 101, threadId: 't1', createdUtc: nowSec, score: 20, weight: 0.5 },
        { restaurantId: 101, threadId: 't1', createdUtc: nowSec, score: 20, weight: 1.0 },
        // Second thread 12 months old with score 10
        { restaurantId: 101, threadId: 't2', createdUtc: oneYearAgo, score: 10, weight: 1.0 },
      ],
      nowSec,
    );

    assert.equal(scored.length, 1);
    assert.equal(scored[0].redditThreadCount, 2);
    assert.equal(scored[0].totalUpvotes, 30);
    const expectedEffective = 1.0 + 0.5;
    const expectedPriority =
      Math.round(expectedEffective * (1 + UPVOTE_LOG_FACTOR * Math.log1p(30)) * 10_000) /
      10_000;
    assert.equal(scored[0].effectiveThreads, 1.5);
    assert.equal(scored[0].priorityScore, expectedPriority);
  });

  it('enforces BaseMentionProvider 4x general scan cap, stickied-post skipping, comment skip/cap controls, and ArcticShift/RedditOAuth paging + pacing', async () => {
    const nowSec = 1_760_000_000;
    const cutoffSec = nowSec - 6 * 30.4375 * 86_400;

    // 1. BaseMentionProvider behavior via ArcticShiftProvider mock fetch
    const fetchedUrls: string[] = [];
    const sleepCalls: number[] = [];
    let attemptNum = 0;

    const arcticFetch: typeof fetch = async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      attemptNum++;
      if (attemptNum === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '1' },
        });
      }
      if (url.includes('/api/posts/search')) {
        const u = new URL(url);
        const before = u.searchParams.get('before');
        if (!before) {
          // Page 1: 1 stickied old post (must NOT stop scan!), 2 non-food posts, 1 food post with 0 comments, 1 food post with comments
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'p_sticky',
                  title: 'Subreddit Rules Sticky',
                  selftext: '',
                  created_utc: cutoffSec - 10_000,
                  score: 50,
                  num_comments: 10,
                  stickied: true,
                },
                {
                  id: 'p_nonfood_1',
                  title: 'Lost cat near downtown',
                  selftext: '',
                  created_utc: nowSec - 100,
                  score: 5,
                  num_comments: 2,
                },
                {
                  id: 'p_food_zero',
                  title: 'Best ramen spot?',
                  selftext: '',
                  created_utc: nowSec - 200,
                  score: 12,
                  num_comments: 0,
                },
                {
                  id: 'p_food_1',
                  title: 'Dinner recommendation in SJ',
                  selftext: '',
                  created_utc: nowSec - 300,
                  score: 15,
                  num_comments: 5,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes('/api/comments/search')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'c1', body: 'Try Pho Ha Noi', score: 4, created_utc: nowSec - 250 },
              { id: 'c2', body: '[deleted]', score: 1, created_utc: nowSec - 240 },
              { id: 'c3', body: 'Or Com Tam Thien Huong', score: 3, created_utc: nowSec - 230 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('[]', { status: 200 });
    };

    const arctic = new ArcticShiftProvider({
      baseUrl: 'https://arctic.example.invalid',
      minDelayMs: 0,
      fetchImpl: arcticFetch,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      nowFn: () => nowSec * 1000,
    });

    const yielded: MentionThread[] = [];
    const stats = await arctic.streamSubredditThreads(
      {
        subreddit: 'SanJose',
        isGeneralSub: true,
        lookbackMonths: 6,
        maxPostsPerSub: 2,
        maxCommentsPerSub: 1,
        nowSec,
      },
      (t) => {
        yielded.push(t);
      },
    );

    assert.equal(sleepCalls.includes(1000), true); // 429 retry-after honored
    assert.equal(stats.stoppedAtCutoff, false); // old sticky did NOT stop pagination
    assert.equal(stats.threadsYielded, 2);
    assert.equal(stats.commentFetchesSkippedZero, 1); // p_food_zero skipped comment fetch
    assert.equal(stats.commentsFetched, 1); // maxCommentsPerSub=1 sliced 2 comments down to 1
    assert.equal(
      fetchedUrls.filter((u) => u.includes('/api/comments/search')).length,
      1,
    );

    // 2. General sub 4x scan cap vs dedicated 1x scan cap & --skip-comments
    class MockPagedProvider extends BaseMentionProvider {
      public readonly name = 'arctic_shift' as const;
      public commentCalls = 0;

      protected override async fetchPostsPage(
        subreddit: string,
        cursor: string | null,
      ): Promise<{ posts: MentionThread[]; nextCursor: string | null }> {
        const pageIdx = cursor ? Number(cursor) : 0;
        const posts: MentionThread[] = Array.from({ length: 4 }, (_, i) => ({
          id: `${subreddit}-${pageIdx}-${i}`,
          subreddit,
          title: 'Unrelated traffic update', // non-food
          selftext: '',
          createdUtc: nowSec - (pageIdx * 10 + i + 1),
          score: 1,
          numComments: 3,
          linkFlairText: null,
          permalink: `/r/${subreddit}/comments/${pageIdx}-${i}/`,
          comments: [],
        }));
        return { posts, nextCursor: pageIdx < 5 ? String(pageIdx + 1) : null };
      }

      protected override async fetchThreadComments(): Promise<MentionComment[]> {
        this.commentCalls++;
        return [{ id: 'c', body: 'hi', score: 1, createdUtc: nowSec }];
      }
    }

    const pagedMock = new MockPagedProvider({ minDelayMs: 0, sleepFn: async () => {} });
    const genStats = await pagedMock.streamSubredditThreads(
      {
        subreddit: 'SanJose',
        isGeneralSub: true,
        lookbackMonths: 12,
        maxPostsPerSub: 2, // scanCap = 2 * 4 = 8
        skipComments: true,
        nowSec,
      },
      () => {},
    );
    assert.equal(genStats.postsScanned, 8);
    assert.equal(genStats.hitScanCap, true);
    assert.equal(pagedMock.commentCalls, 0);

    const dedStats = await pagedMock.streamSubredditThreads(
      {
        subreddit: 'BayAreaFood',
        isGeneralSub: false,
        lookbackMonths: 12,
        maxPostsPerSub: 2, // scanCap = 2 * 1 = 2
        skipComments: true,
        nowSec,
      },
      () => {},
    );
    assert.equal(dedStats.postsScanned, 2);
    assert.equal(dedStats.threadsYielded, 2);
    assert.equal(dedStats.hitScanCap, false);
    assert.equal(dedStats.commentFetchesSkippedOption, 2);
    assert.equal(pagedMock.commentCalls, 0);

    // 3. RedditOAuthProvider client_credentials + User-Agent + X-Ratelimit pacing
    const oauthSleeps: number[] = [];
    const seenAuthHeaders: Array<{ url: string; auth: string; ua: string }> = [];
    let currentClockMs = nowSec * 1000;

    const redditFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push({
        url,
        auth: headers.Authorization ?? '',
        ua: headers['User-Agent'] ?? '',
      });
      if (url.includes('/api/v1/access_token')) {
        return new Response(
          JSON.stringify({ access_token: 'tok_oauth_123', expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (url.includes('/r/sffood/new.json')) {
        return new Response(
          JSON.stringify({
            data: {
              after: null,
              children: [
                {
                  data: {
                    id: 'rd1',
                    subreddit: 'sffood',
                    title: 'Best dim sum in SF',
                    selftext: 'Looking for spots',
                    created_utc: nowSec - 60,
                    score: 25,
                    num_comments: 2,
                    link_flair_text: 'Food',
                    permalink: '/r/sffood/comments/rd1/',
                  },
                },
              ],
            },
          }),
          {
            status: 200,
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': '2',
            },
          },
        );
      }
      if (url.includes('/r/sffood/comments/rd1.json')) {
        return new Response(
          JSON.stringify([
            {},
            {
              data: {
                children: [
                  {
                    kind: 't1',
                    data: {
                      id: 'rc1',
                      body: 'Try Yank Sing!',
                      score: 8,
                      created_utc: nowSec - 30,
                    },
                  },
                ],
              },
            },
          ]),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const redditProvider = new RedditOAuthProvider({
      clientId: 'cid_test',
      clientSecret: 'csec_test',
      userAgent: 'TestAgent/1.0',
      minDelayMs: 650,
      fetchImpl: redditFetch,
      sleepFn: async (ms) => {
        oauthSleeps.push(ms);
        currentClockMs += ms;
      },
      nowFn: () => currentClockMs,
    });

    const oauthThreads: MentionThread[] = [];
    await redditProvider.streamSubredditThreads(
      {
        subreddit: 'sffood',
        isGeneralSub: false,
        lookbackMonths: 12,
        maxPostsPerSub: 5,
        nowSec,
      },
      (t) => {
        oauthThreads.push(t);
      },
    );

    assert.equal(oauthThreads.length, 1);
    assert.equal(oauthThreads[0].comments.length, 1);
    assert.ok(seenAuthHeaders[0].auth.startsWith('Basic '));
    assert.equal(seenAuthHeaders[1].auth, 'Bearer tok_oauth_123');
    assert.equal(seenAuthHeaders[1].ua, 'TestAgent/1.0');
    // X-Ratelimit-Remaining=0, X-Ratelimit-Reset=2 triggers >= 2100ms sleep before comments fetch
    assert.ok(oauthSleeps.some((ms) => ms >= 2000));

    // createMentionProvider selection
    assert.equal(
      createMentionProvider('auto', { clientId: '', clientSecret: '' }).name,
      'arctic_shift',
    );
    assert.equal(
      createMentionProvider('auto', { clientId: 'id', clientSecret: 'sec' }).name,
      'reddit',
    );
    assert.throws(
      () => createMentionProvider('reddit', { clientId: '', clientSecret: '' }),
      /REDDIT_CLIENT_ID/,
    );
  });

  it('writes zero-prose JSON/MD seed-gap reports and honors non-reset overwrite vs --reset-scores vs --dry-run DB semantics', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioritize-e2e-'));
    const reportsDir = path.join(tmpDir, 'reports');
    const nowSec = 1_760_000_000;

    try {
      const store = new MenuStore(path.join(tmpDir, 'menus.db'));
      try {
        const idMatchedGap = store.upsertRestaurant({
          external_id: 'r-gap',
          name: 'Pho Ha Noi',
          city: 'SAN JOSE',
          postal_code: '95122',
          lat: 37.332,
          lng: -121.856,
          website_url: 'https://phohanoi.example.com',
        });
        store.updateRestaurantCrawlStatus(idMatchedGap, 'failed', 'blocked_waf: 403');

        const idUntouched = store.upsertRestaurant({
          external_id: 'r-untouched',
          name: 'Untouched Bistro',
          city: 'SAN JOSE',
          postal_code: '95112',
          lat: 37.335,
          lng: -121.889,
          website_url: 'https://untouched.example.com',
        });

        // Pre-populate both rows to test overwrite vs preserve-untouched semantics
        store.updateRestaurantPriorities([
          { restaurantId: idMatchedGap, priorityScore: 99.0, redditThreadCount: 20 },
          { restaurantId: idUntouched, priorityScore: 7.5, redditThreadCount: 2 },
        ]);

        const SENTINEL_TITLE = 'SENTINEL_TITLE_RAW_PROSE_NEVER_SAVED';
        const SENTINEL_BODY = 'SENTINEL_SELFTEXT_BODY_NEVER_SAVED';
        const SENTINEL_COMMENT = 'SENTINEL_COMMENT_TEXT_NEVER_SAVED';

        class FakeStreamProvider extends BaseMentionProvider {
          public readonly name = 'arctic_shift' as const;
          protected override async fetchPostsPage(
            subreddit: string,
            cursor: string | null,
          ): Promise<{ posts: MentionThread[]; nextCursor: string | null }> {
            if (cursor) return { posts: [], nextCursor: null };
            const posts: MentionThread[] = [1, 2, 3].map((idx) => ({
              id: `th-${idx}`,
              subreddit,
              title: `Best restaurant recommendation #${idx} ${SENTINEL_TITLE}`,
              selftext: `I really recommend Pho Ha Noi and "New Mystery Bakery" ${SENTINEL_BODY}`,
              createdUtc: nowSec - idx * 3600,
              score: 10,
              numComments: 1,
              linkFlairText: 'Food',
              permalink: `/r/${subreddit}/comments/th-${idx}/`,
              comments: [],
            }));
            return { posts, nextCursor: null };
          }
          protected override async fetchThreadComments(
            _sub: string,
            postId: string,
          ): Promise<MentionComment[]> {
            return [
              {
                id: `${postId}-c1`,
                body: `Also try **Hidden Gem Dumpling**! ${SENTINEL_COMMENT}`,
                score: 4,
                createdUtc: nowSec - 100,
              },
            ];
          }
        }

        // 1. --dry-run writes reports with zero prose and leaves DB untouched
        const dryRes = await runPrioritizeReddit(store, {
          region: 'scc',
          subreddits: ['BayAreaFood'],
          provider: new FakeStreamProvider({ minDelayMs: 0, sleepFn: async () => {} }),
          minGapThreads: 3,
          dryRun: true,
          outDir: reportsDir,
          nowSec,
        });
        assert.equal(dryRes.summary.updatedRows, 0);
        assert.equal(store.getRestaurantById(idMatchedGap)!.priority_score, 99.0);
        assert.equal(store.getRestaurantById(idUntouched)!.priority_score, 7.5);

        assert.ok(fs.existsSync(dryRes.reportJsonPath));
        assert.ok(fs.existsSync(dryRes.reportMdPath));
        const jsonRaw = fs.readFileSync(dryRes.reportJsonPath, 'utf8');
        const mdRaw = fs.readFileSync(dryRes.reportMdPath, 'utf8');
        for (const content of [jsonRaw, mdRaw]) {
          assert.equal(content.includes(SENTINEL_TITLE), false);
          assert.equal(content.includes(SENTINEL_BODY), false);
          assert.equal(content.includes(SENTINEL_COMMENT), false);
        }

        const parsedReport = JSON.parse(jsonRaw) as {
          highPriorityCoverageGaps: Array<{ restaurantId: number; crawlStatus: string }>;
          unmatchedSeedCandidates: Array<{ candidateName: string; uniqueThreads: number }>;
        };
        assert.equal(parsedReport.highPriorityCoverageGaps.length, 1);
        assert.equal(parsedReport.highPriorityCoverageGaps[0].restaurantId, idMatchedGap);
        assert.ok(
          parsedReport.unmatchedSeedCandidates.some(
            (c) => c.candidateName === 'New Mystery Bakery' && c.uniqueThreads === 3,
          ),
        );
        assert.ok(
          parsedReport.unmatchedSeedCandidates.some(
            (c) => c.candidateName === 'Hidden Gem Dumpling' && c.uniqueThreads === 3,
          ),
        );

        // 2. Non-reset live run overwrites matched row (not summed!) and preserves untouched row
        await runPrioritizeReddit(store, {
          region: 'scc',
          subreddits: ['BayAreaFood'],
          provider: new FakeStreamProvider({ minDelayMs: 0, sleepFn: async () => {} }),
          minGapThreads: 3,
          dryRun: false,
          resetScores: false,
          outDir: reportsDir,
          nowSec,
        });
        const overwritten = store.getRestaurantById(idMatchedGap)!;
        assert.ok(overwritten.priority_score > 0 && overwritten.priority_score < 20);
        assert.equal(overwritten.reddit_thread_count, 3);
        const preserved = store.getRestaurantById(idUntouched)!;
        assert.equal(preserved.priority_score, 7.5);
        assert.equal(preserved.reddit_thread_count, 2);

        // 3. --reset-scores zeroes untouched rows before applying new sweep
        await runPrioritizeReddit(store, {
          region: 'scc',
          subreddits: ['BayAreaFood'],
          provider: new FakeStreamProvider({ minDelayMs: 0, sleepFn: async () => {} }),
          minGapThreads: 3,
          dryRun: false,
          resetScores: true,
          outDir: reportsDir,
          nowSec,
        });
        const zeroed = store.getRestaurantById(idUntouched)!;
        assert.equal(zeroed.priority_score, 0);
        assert.equal(zeroed.reddit_thread_count, 0);
        assert.equal(zeroed.priority_updated_at, null);

        // Check UnmatchedCandidateAccumulator threshold filtering directly
        const acc = new UnmatchedCandidateAccumulator();
        acc.addHits([
          { normalizedKey: 'two threads', displayName: 'Two Threads', threadId: 'a', subreddit: 'SanJose', score: 5 },
          { normalizedKey: 'two threads', displayName: 'Two Threads', threadId: 'b', subreddit: 'SanJose', score: 5 },
        ]);
        assert.equal(acc.getCandidates(3).length, 0);
        assert.equal(acc.getCandidates(2).length, 1);
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('R1-B2: ArcticShiftProvider sends limit=auto for omitted or >100 maxComments and numeric limit <= 100 otherwise', async () => {
    const nowSec = 1_760_000_000;
    const commentQueryLimits: Array<string | null> = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/api/posts/search')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'post_1',
                title: 'Best pho in San Jose?',
                selftext: '',
                created_utc: nowSec - 100,
                score: 12,
                num_comments: 250,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.pathname.includes('/api/comments/search')) {
        commentQueryLimits.push(url.searchParams.get('limit'));
        return new Response(
          JSON.stringify({
            data: Array.from({ length: 120 }, (_, i) => ({
              id: `c_${i}`,
              body: `Comment #${i}`,
              score: 2,
              created_utc: nowSec - 50,
            })),
          }),
          { status: 200 },
        );
      }
      return new Response('[]', { status: 200 });
    };

    const provider = new ArcticShiftProvider({
      baseUrl: 'https://arctic.example.invalid',
      minDelayMs: 0,
      sleepFn: async () => {},
      fetchImpl: mockFetch,
      nowFn: () => nowSec * 1000,
    });

    // Case 1: maxCommentsPerSub omitted -> limit=auto
    const resOmitted: MentionThread[] = [];
    await provider.streamSubredditThreads(
      {
        subreddit: 'BayAreaFood',
        isGeneralSub: false,
        lookbackMonths: 6,
        maxPostsPerSub: 1,
        nowSec,
      },
      (t) => {
        resOmitted.push(t);
      },
    );
    assert.equal(commentQueryLimits[0], 'auto');
    assert.equal(resOmitted[0].comments.length, 120);

    // Case 2: maxCommentsPerSub > 100 (e.g. 110) -> limit=auto, sliced to 110
    const resOver100: MentionThread[] = [];
    await provider.streamSubredditThreads(
      {
        subreddit: 'BayAreaFood',
        isGeneralSub: false,
        lookbackMonths: 6,
        maxPostsPerSub: 1,
        maxCommentsPerSub: 110,
        nowSec,
      },
      (t) => {
        resOver100.push(t);
      },
    );
    assert.equal(commentQueryLimits[1], 'auto');
    assert.equal(resOver100[0].comments.length, 110);

    // Case 3: maxCommentsPerSub === 100 -> numeric limit=100
    const resEq100: MentionThread[] = [];
    await provider.streamSubredditThreads(
      {
        subreddit: 'BayAreaFood',
        isGeneralSub: false,
        lookbackMonths: 6,
        maxPostsPerSub: 1,
        maxCommentsPerSub: 100,
        nowSec,
      },
      (t) => {
        resEq100.push(t);
      },
    );
    assert.equal(commentQueryLimits[2], '100');
    assert.equal(resEq100[0].comments.length, 100);

    // Case 4: maxCommentsPerSub <= 100 (e.g. 25) -> numeric limit=25
    const resUnder100: MentionThread[] = [];
    await provider.streamSubredditThreads(
      {
        subreddit: 'BayAreaFood',
        isGeneralSub: false,
        lookbackMonths: 6,
        maxPostsPerSub: 1,
        maxCommentsPerSub: 25,
        nowSec,
      },
      (t) => {
        resUnder100.push(t);
      },
    );
    assert.equal(commentQueryLimits[3], '25');
    assert.equal(resUnder100[0].comments.length, 25);
  });

  it('R1-B3: BaseMentionProvider enforces per-request timeout with bounded retries and aborts retry backoff on shouldStop', async () => {
    const nowSec = 1_760_000_000;

    // 1. Per-request AbortSignal timeout + bounded retry count (maxRetries + 1 attempts), deterministic without timers
    const requestedTimeoutMs: number[] = [];
    let timeoutAttempts = 0;
    const timeoutSleepCalls: number[] = [];
    const controllers: AbortController[] = [];

    const createTimeoutSignal = (ms: number): AbortSignal => {
      requestedTimeoutMs.push(ms);
      const ac = new AbortController();
      controllers.push(ac);
      return ac.signal;
    };

    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        timeoutAttempts++;
        const sig = init?.signal;
        assert.ok(sig, 'fetchImpl must receive an AbortSignal');
        const onAbort = () => {
          reject(
            sig.reason ??
              Object.assign(new Error('Request timed out'), {
                name: 'TimeoutError',
              }),
          );
        };
        if (sig.aborted) {
          onAbort();
          return;
        }
        sig.addEventListener('abort', onAbort, { once: true });
        const activeController = controllers[controllers.length - 1];
        queueMicrotask(() => {
          activeController.abort(
            Object.assign(new Error('The operation was aborted due to timeout'), {
              name: 'TimeoutError',
            }),
          );
        });
      });

    const timeoutProvider = new ArcticShiftProvider({
      baseUrl: 'https://arctic.example.invalid',
      minDelayMs: 0,
      maxRetries: 2,
      retryBaseDelayMs: 100,
      requestTimeoutMs: 25,
      createTimeoutSignal,
      fetchImpl: hangingFetch,
      sleepFn: async (ms) => {
        timeoutSleepCalls.push(ms);
      },
      nowFn: () => nowSec * 1000,
    });

    await assert.rejects(
      () =>
        timeoutProvider.streamSubredditThreads(
          {
            subreddit: 'BayAreaFood',
            isGeneralSub: false,
            lookbackMonths: 6,
            maxPostsPerSub: 5,
            nowSec,
          },
          () => {},
        ),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    );
    assert.deepEqual(requestedTimeoutMs, [25, 25, 25]);
    assert.equal(timeoutAttempts, 3); // initial + 2 retries
    assert.deepEqual(timeoutSleepCalls, [100, 200]);

    // 2. shouldStop interrupts 30s retry-after backoff deterministically on first <=100ms chunk
    let stop = false;
    let backoffAttempts = 0;
    const backoffSleeps: number[] = [];
    const retry429Fetch: typeof fetch = async () => {
      backoffAttempts++;
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '30' },
      });
    };

    const stopProvider = new ArcticShiftProvider({
      baseUrl: 'https://arctic.example.invalid',
      minDelayMs: 0,
      maxRetries: 3,
      requestTimeoutMs: 5_000,
      fetchImpl: retry429Fetch,
      sleepFn: async (ms) => {
        backoffSleeps.push(ms);
        stop = true;
      },
      nowFn: () => nowSec * 1000,
    });

    const stats = await stopProvider.streamSubredditThreads(
      {
        subreddit: 'BayAreaFood',
        isGeneralSub: false,
        lookbackMonths: 6,
        maxPostsPerSub: 5,
        nowSec,
        shouldStop: () => stop,
      },
      () => {},
    );
    assert.equal(backoffAttempts, 1);
    assert.equal(backoffSleeps.length, 1);
    assert.ok(backoffSleeps[0] <= 100, `expected chunk <= 100ms, got ${backoffSleeps[0]}ms`);
    assert.equal(stats.pagesScanned, 0);
  });

  it('R1-I1: interrupted resetScores preserves existing DB priority scores and completed resetScores atomically clears & replaces scores', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioritize-r1-i1-'));
    const reportsDir = path.join(tmpDir, 'reports');
    const nowSec = 1_760_000_000;

    try {
      const store = new MenuStore(path.join(tmpDir, 'menus.db'));
      try {
        const idA = store.upsertRestaurant({
          external_id: 'r-a',
          name: 'Pho Ha Noi',
          city: 'SAN JOSE',
          postal_code: '95122',
          lat: 37.332,
          lng: -121.856,
        });
        const idB = store.upsertRestaurant({
          external_id: 'r-b',
          name: 'Com Tam Thien Huong',
          city: 'SAN JOSE',
          postal_code: '95122',
          lat: 37.333,
          lng: -121.855,
        });

        // Pre-populate existing priority scores
        store.updateRestaurantPriorities([
          { restaurantId: idA, priorityScore: 42.5, redditThreadCount: 10 },
          { restaurantId: idB, priorityScore: 18.25, redditThreadCount: 4 },
        ]);

        let stop = false;
        class MultiSubProvider extends BaseMentionProvider {
          public readonly name = 'arctic_shift' as const;
          constructor(private readonly stopOnFirstSub: boolean) {
            super({ minDelayMs: 0, sleepFn: async () => {} });
          }
          protected override async fetchPostsPage(
            subreddit: string,
            cursor: string | null,
          ): Promise<{ posts: MentionThread[]; nextCursor: string | null }> {
            if (cursor) return { posts: [], nextCursor: null };
            if (this.stopOnFirstSub && subreddit === 'BayAreaFood') {
              // Simulate SIGINT mid-sweep before completing all subreddits
              stop = true;
              return { posts: [], nextCursor: null };
            }
            if (subreddit === 'BayAreaFood') {
              return {
                posts: [
                  {
                    id: 'th-a-1',
                    subreddit,
                    title: 'Best pho?',
                    selftext: 'Go to Pho Ha Noi!',
                    createdUtc: nowSec - 100,
                    score: 15,
                    numComments: 0,
                    linkFlairText: null,
                    permalink: `/r/${subreddit}/comments/th-a-1/`,
                    comments: [],
                  },
                ],
                nextCursor: null,
              };
            }
            return { posts: [], nextCursor: null };
          }
          protected override async fetchThreadComments(): Promise<MentionComment[]> {
            return [];
          }
        }

        // 1. Interrupted sweep with resetScores: true MUST NOT wipe existing DB scores and emits warning
        const progressLogs: string[] = [];
        const interruptedRes = await runPrioritizeReddit(store, {
          region: 'scc',
          subreddits: ['BayAreaFood', 'SanJose'],
          provider: new MultiSubProvider(true),
          resetScores: true,
          outDir: reportsDir,
          nowSec,
          shouldStop: () => stop,
          onProgress: (m) => progressLogs.push(m),
        });

        assert.equal(interruptedRes.summary.resetClearedRows, 0);
        assert.ok(
          progressLogs.some((m) => /skipping --reset-scores/i.test(m)),
          'expected warning explaining --reset-scores was skipped due to early interruption',
        );
        // Existing DB priority scores remain completely intact
        assert.equal(store.getRestaurantById(idA)!.priority_score, 42.5);
        assert.equal(store.getRestaurantById(idB)!.priority_score, 18.25);

        // 2. Verify updateRestaurantPriorities({ resetFirst: true }) rolls back atomically on failure (neither reset nor update persists)
        assert.throws(() => {
          store.updateRestaurantPriorities(
            [
              {
                restaurantId: idA,
                // Invalid null violates NOT NULL constraint on priority_score -> triggers ROLLBACK
                priorityScore: null as unknown as number,
                redditThreadCount: 1,
              },
            ],
            { resetFirst: true },
          );
        });
        assert.equal(store.getRestaurantById(idA)!.priority_score, 42.5);
        assert.equal(store.getRestaurantById(idB)!.priority_score, 18.25);

        // 3. Completed sweep with resetScores: true atomically clears idB and replaces idA
        const completedRes = await runPrioritizeReddit(store, {
          region: 'scc',
          subreddits: ['BayAreaFood', 'SanJose'],
          provider: new MultiSubProvider(false),
          resetScores: true,
          outDir: reportsDir,
          nowSec,
        });
        assert.equal(completedRes.summary.resetClearedRows, 2);
        assert.equal(completedRes.summary.updatedRows, 1);
        assert.ok(store.getRestaurantById(idA)!.priority_score > 0);
        assert.equal(store.getRestaurantById(idA)!.reddit_thread_count, 1);
        assert.equal(store.getRestaurantById(idB)!.priority_score, 0);
        assert.equal(store.getRestaurantById(idB)!.reddit_thread_count, 0);
        assert.equal(store.getRestaurantById(idB)!.priority_updated_at, null);
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
