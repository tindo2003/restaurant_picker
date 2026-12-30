import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import type { MenuStore } from '../db/store.js';
import type { DishRecord, RestaurantRecord } from '../types.js';

export interface ReportOutputPaths {
  reportMdPath: string;
  reviewCsvPath: string;
}

export interface ExportOutputPaths {
  restaurantsJsonlPath: string;
  dishesJsonlPath: string;
  restaurantCount: number;
  dishCount: number;
}

function csvEscape(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function generatePilotReports(
  store: MenuStore,
  outDir = config.reportsDir,
): ReportOutputPaths {
  fs.mkdirSync(outDir, { recursive: true });

  const restaurants = store.getAllRestaurants();
  const totalRestaurants = restaurants.length;
  const goldenList = restaurants.filter((r) => r.is_golden === 1);
  const pilotList = restaurants.filter((r) => r.is_golden === 0);

  const withWebsite = restaurants.filter((r) => Boolean(r.website_url));
  const crawled = restaurants.filter(
    (r) => r.crawl_status === 'crawled' || r.crawl_status === 'extracted',
  );
  const extracted = restaurants.filter((r) => r.crawl_status === 'extracted');

  const countBy = <T>(items: T[], fn: (item: T) => string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const item of items) {
      const k = fn(item);
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };

  const byWebsiteSource = countBy(restaurants, (r) => r.website_source ?? 'unresolved');
  const bySourceType = countBy(restaurants, (r) => r.source_type ?? 'none');
  const byStatus = countBy(restaurants, (r) => r.crawl_status);

  const byFailure: Record<string, number> = {};
  for (const r of restaurants) {
    if (r.error_reason) {
      const tax = r.error_reason.split(':')[0].trim() || 'unknown_error';
      byFailure[tax] = (byFailure[tax] ?? 0) + 1;
    }
  }

  const tierRows = store.db
    .prepare(
      `SELECT fetch_tier, COUNT(*) AS snap_count, COUNT(DISTINCT restaurant_id) AS rest_count
       FROM menu_snapshots
       GROUP BY fetch_tier
       ORDER BY rest_count DESC`,
    )
    .all() as Array<{
    fetch_tier: string;
    snap_count: number;
    rest_count: number;
  }>;

  const dishStats = store.db
    .prepare(
      `SELECT
         COUNT(*) AS total_dishes,
         SUM(CASE WHEN is_addon = 0 THEN 1 ELSE 0 END) AS main_dishes,
         SUM(CASE WHEN native_name IS NOT NULL AND native_name <> '' THEN 1 ELSE 0 END) AS with_native,
         SUM(CASE WHEN price_min_cents IS NOT NULL THEN 1 ELSE 0 END) AS with_price,
         COUNT(DISTINCT restaurant_id) AS restaurants_with_dishes
       FROM dishes`,
    )
    .get() as {
    total_dishes: number;
    main_dishes: number;
    with_native: number;
    with_price: number;
    restaurants_with_dishes: number;
  };

  const metricsRows = store.db
    .prepare(
      `SELECT stage,
              SUM(restaurants_processed) AS processed,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens,
              SUM(grounding_calls) AS grounding_calls,
              SUM(serpapi_calls) AS serpapi_calls,
              SUM(estimated_cost_usd) AS cost_usd,
              SUM(duration_ms) AS duration_ms
       FROM run_metrics
       GROUP BY stage`,
    )
    .all() as Array<{
    stage: string;
    processed: number;
    input_tokens: number;
    output_tokens: number;
    grounding_calls: number;
    serpapi_calls: number;
    cost_usd: number;
    duration_ms: number;
  }>;

  const totalCostUsd = metricsRows.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
  const totalInputTokens = metricsRows.reduce((s, r) => s + (r.input_tokens ?? 0), 0);
  const totalOutputTokens = metricsRows.reduce((s, r) => s + (r.output_tokens ?? 0), 0);
  const totalSerpApiCalls = metricsRows.reduce((s, r) => s + (r.serpapi_calls ?? 0), 0);
  const totalDurationMs = metricsRows.reduce((s, r) => s + (r.duration_ms ?? 0), 0);

  const denominator = Math.max(1, extracted.length || crawled.length || withWebsite.length);
  const costPerRestaurant = totalCostUsd / denominator;
  const projected30kUsd = costPerRestaurant * 30_000;

  const pct = (num: number, den: number) =>
    den > 0 ? `${((num / den) * 100).toFixed(1)}%` : '0.0%';

  const mdLines: string[] = [
    '# Bay Area Menu Indexer — Pilot Scorecard',
    '',
    `Generated: ${new Date().toISOString()}`,
    '',
    '## 1. Funnel Summary',
    '',
    '| Stage | Count | % of Seeded |',
    '|---|---:|---:|',
    `| Total Seeded Restaurants (${pilotList.length} seeded + ${goldenList.length} golden) | ${totalRestaurants} | 100.0% |`,
    `| Website / Menu URL Resolved | ${withWebsite.length} | ${pct(withWebsite.length, totalRestaurants)} |`,
    `| Menu Snapshot Captured (Tier 1–4) | ${crawled.length} | ${pct(crawled.length, totalRestaurants)} |`,
    `| Structured Dishes Extracted (>0 dishes) | ${extracted.length} | ${pct(extracted.length, totalRestaurants)} |`,
    `| Total Dishes Indexed (Main / All) | ${dishStats.main_dishes ?? 0} / ${dishStats.total_dishes ?? 0} | — |`,
    `| Dishes with Native Script / Diacritics | ${dishStats.with_native ?? 0} | ${pct(dishStats.with_native ?? 0, dishStats.total_dishes ?? 0)} |`,
    `| Dishes with Parsed Numeric Price | ${dishStats.with_price ?? 0} | ${pct(dishStats.with_price ?? 0, dishStats.total_dishes ?? 0)} |`,
    '',
    '## 2. Website Resolution & Host Source Breakdown',
    '',
    '| Resolver Source | Restaurants |',
    '|---|---:|',
    ...Object.entries(byWebsiteSource).map(([k, v]) => `| \`${k}\` | ${v} |`),
    '',
    '| Host Source Type | Restaurants |',
    '|---|---:|',
    ...Object.entries(bySourceType).map(([k, v]) => `| \`${k}\` | ${v} |`),
    '',
    '## 3. Acquisition Tier Breakdown',
    '',
    '| Fetch Tier | Restaurants | Snapshots |',
    '|---|---:|---:|',
    ...(tierRows.length > 0
      ? tierRows.map(
          (t) => `| \`${t.fetch_tier}\` | ${t.rest_count} | ${t.snap_count} |`,
        )
      : ['| *(none yet)* | 0 | 0 |']),
    '',
    '## 4. Crawl Status & Failure Taxonomy',
    '',
    '| Crawl Status | Count |',
    '|---|---:|',
    ...Object.entries(byStatus).map(([k, v]) => `| \`${k}\` | ${v} |`),
    '',
    '| Failure Taxonomy | Count |',
    '|---|---:|',
    ...(Object.keys(byFailure).length > 0
      ? Object.entries(byFailure)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `| \`${k}\` | ${v} |`)
      : ['| *(none)* | 0 |']),
    '',
    '## 5. Bedrock Usage, Cost & 30k Scale Projection',
    '',
    '| Stage | Processed | Input Tokens | Output Tokens | Grounding Calls | SerpApi Calls | Est. Cost (USD) | Duration (s) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...(metricsRows.length > 0
      ? metricsRows.map(
          (m) =>
            `| \`${m.stage}\` | ${m.processed} | ${m.input_tokens.toLocaleString()} | ${m.output_tokens.toLocaleString()} | ${m.grounding_calls} | ${m.serpapi_calls ?? 0} | \$${(m.cost_usd ?? 0).toFixed(4)} | ${((m.duration_ms ?? 0) / 1000).toFixed(1)} |`,
        )
      : ['| *(no LLM runs recorded yet)* | 0 | 0 | 0 | 0 | 0 | \$0.0000 | 0.0 |']),
    '',
    `- **Total Recorded Spend:** \$${totalCostUsd.toFixed(4)} (${totalInputTokens.toLocaleString()} in / ${totalOutputTokens.toLocaleString()} out, ${totalSerpApiCalls} SerpApi calls, ${(totalDurationMs / 1000).toFixed(1)} s)`,
    `- **Budget Cap Configured:** \$${config.maxBudgetUsd.toFixed(2)}`,
    `- **Implied Cost per Indexed Restaurant:** \$${costPerRestaurant.toFixed(4)}`,
    `- **Projected 30,000-Restaurant Bay Area Scale Cost:** ~\$${projected30kUsd.toFixed(2)}`,
    '',
    '## 6. Golden Edge-Case Restaurants',
    '',
    '| Name | ZIP | Source Type | Status | Dishes | Note |',
    '|---|---|---|---|---:|---|',
    ...goldenList.map((r) => {
      const dishes = store.getDishesForRestaurant(r.id);
      return `| ${r.name} | ${r.postal_code} | \`${r.source_type ?? 'none'}\` | \`${r.crawl_status}\` | ${dishes.length} | ${r.golden_note ?? ''} |`;
    }),
    '',
    '## 7. Post-Hoc Human Review Sheet',
    '',
    'A spreadsheet-friendly review sheet has been written to `reports/review-sheet.csv` covering all golden edge-case restaurants plus a stratified sample of 20 pilot restaurants.',
    '',
  ];

  const reportMdPath = path.join(outDir, 'pilot-report.md');
  fs.writeFileSync(reportMdPath, mdLines.join('\n'), 'utf8');

  // Build review-sheet.csv: all golden + up to 20 stratified pilot restaurants (5 per ZIP group)
  const stratifiedSample: RestaurantRecord[] = [];
  const byZipMap = new Map<string, RestaurantRecord[]>();
  for (const r of pilotList) {
    const arr = byZipMap.get(r.postal_code) ?? [];
    arr.push(r);
    byZipMap.set(r.postal_code, arr);
  }
  const zipKeys = Array.from(byZipMap.keys()).sort();
  let round = 0;
  while (stratifiedSample.length < 20) {
    let addedAny = false;
    for (const z of zipKeys) {
      const arr = byZipMap.get(z)!;
      if (round < arr.length && stratifiedSample.length < 20) {
        stratifiedSample.push(arr[round]);
        addedAny = true;
      }
    }
    if (!addedAny) break;
    round++;
  }

  const reviewTargets = [...goldenList, ...stratifiedSample];
  const csvHeader = [
    'restaurant_id',
    'external_id',
    'is_golden',
    'name',
    'postal_code',
    'website_source',
    'source_type',
    'website_url',
    'crawl_status',
    'tiers_used',
    'snapshot_count',
    'dish_count',
    'sample_dishes',
    'error_reason',
    'human_grade_1_to_5',
    'missing_signature_dishes',
    'hallucination_or_noise_notes',
  ];

  const csvRows: string[] = [csvHeader.join(',')];
  for (const r of reviewTargets) {
    const snaps = store.getSnapshotsForRestaurant(r.id);
    const dishes = store.getDishesForRestaurant(r.id);
    const tiers = Array.from(new Set(snaps.map((s) => s.fetch_tier))).join('|');
    const sampleDishes = dishes
      .filter((d) => d.is_addon === 0)
      .slice(0, 8)
      .map(
        (d) =>
          `${d.canonical_name}${d.native_name ? ` (${d.native_name})` : ''}${d.price_raw ? ` ${d.price_raw}` : ''}`,
      )
      .join(' ; ');

    csvRows.push(
      [
        r.id,
        r.external_id,
        r.is_golden,
        r.name,
        r.postal_code,
        r.website_source ?? '',
        r.source_type ?? '',
        r.website_url ?? '',
        r.crawl_status,
        tiers,
        snaps.length,
        dishes.length,
        sampleDishes,
        r.error_reason ?? '',
        '',
        '',
        '',
      ]
        .map(csvEscape)
        .join(','),
    );
  }

  const reviewCsvPath = path.join(outDir, 'review-sheet.csv');
  fs.writeFileSync(reviewCsvPath, csvRows.join('\n') + '\n', 'utf8');

  return { reportMdPath, reviewCsvPath };
}

export function exportToJsonl(
  store: MenuStore,
  outDir = config.exportsDir,
): ExportOutputPaths {
  fs.mkdirSync(outDir, { recursive: true });

  const restaurants = store.getAllRestaurants();
  const restById = new Map<number, RestaurantRecord>();
  for (const r of restaurants) restById.set(r.id, r);

  const restaurantsJsonlPath = path.join(outDir, 'restaurants.jsonl');
  const restLines = restaurants.map((r) =>
    JSON.stringify({
      id: r.id,
      external_id: r.external_id,
      overture_id: r.overture_id,
      source: r.source,
      name: r.name,
      normalized_name: r.normalized_name,
      address: r.address,
      city: r.city,
      postal_code: r.postal_code,
      lat: r.lat,
      lng: r.lng,
      phone: r.phone,
      website_url: r.website_url,
      website_source: r.website_source,
      source_type: r.source_type,
      fallback_url: r.fallback_url,
      is_golden: r.is_golden === 1,
      crawl_status: r.crawl_status,
      last_crawled_at: r.last_crawled_at,
      error_reason: r.error_reason,
    }),
  );
  fs.writeFileSync(
    restaurantsJsonlPath,
    restLines.join('\n') + (restLines.length > 0 ? '\n' : ''),
    'utf8',
  );

  const dishes = store.db
    .prepare(`SELECT * FROM dishes ORDER BY restaurant_id ASC, id ASC`)
    .all() as unknown as DishRecord[];

  const dishesJsonlPath = path.join(outDir, 'dishes.jsonl');
  const dishLines = dishes.map((d) => {
    const r = restById.get(d.restaurant_id);
    return JSON.stringify({
      id: d.id,
      restaurant_id: d.restaurant_id,
      restaurant_external_id: r?.external_id ?? null,
      overture_id: r?.overture_id ?? null,
      restaurant_name: r?.name ?? null,
      address: r?.address ?? null,
      postal_code: r?.postal_code ?? null,
      lat: r?.lat ?? null,
      lng: r?.lng ?? null,
      source_type: r?.source_type ?? null,
      raw_name: d.raw_name,
      canonical_name: d.canonical_name,
      native_name: d.native_name,
      category: d.category,
      description: d.description,
      price_raw: d.price_raw,
      price_min_cents: d.price_min_cents,
      price_max_cents: d.price_max_cents,
      variants: safeJsonParse(d.variants_json, []),
      is_addon: d.is_addon === 1,
      flavor_tags: safeJsonParse(d.flavor_tags, []),
      dietary_tags: safeJsonParse(d.dietary_tags, []),
      source_url: d.source_url,
      source_urls: safeJsonParse(d.source_urls_json, [d.source_url]),
      extracted_at: d.extracted_at,
    });
  });

  fs.writeFileSync(
    dishesJsonlPath,
    dishLines.join('\n') + (dishLines.length > 0 ? '\n' : ''),
    'utf8',
  );

  return {
    restaurantsJsonlPath,
    dishesJsonlPath,
    restaurantCount: restaurants.length,
    dishCount: dishes.length,
  };
}
