import type { DishSearchResult, MenuStore } from '../db/store.js';

export interface QueryOptions {
  zip?: string;
  maxPriceDollars?: number;
  includeAddons?: boolean;
  limit?: number;
}

export function queryIndex(
  store: MenuStore,
  query: string,
  options: QueryOptions = {},
): { results: DishSearchResult[]; elapsedMs: number } {
  const start = performance.now();
  const maxPriceCents =
    options.maxPriceDollars !== undefined &&
    Number.isFinite(options.maxPriceDollars)
      ? Math.round(options.maxPriceDollars * 100)
      : undefined;

  const results = store.searchDishes(query, {
    zip: options.zip,
    maxPriceCents,
    includeAddons: options.includeAddons,
    limit: options.limit ?? 20,
  });

  return {
    results,
    elapsedMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

export function formatQueryResultsTable(
  query: string,
  results: DishSearchResult[],
  elapsedMs: number,
): string {
  if (results.length === 0) {
    return `No dishes matched "${query}" (${elapsedMs} ms).`;
  }

  const lines: string[] = [
    `Found ${results.length} dish(es) for "${query}" in ${elapsedMs} ms:\n`,
  ];

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const native = r.native_name ? ` (${r.native_name})` : '';
    const price = r.price_raw ? ` — ${r.price_raw}` : '';
    const tags =
      r.flavor_tags.length > 0 ? ` [${r.flavor_tags.slice(0, 4).join(', ')}]` : '';
    lines.push(
      `${i + 1}. ${r.canonical_name}${native}${price}${tags}`,
      `   @ ${r.restaurant_name} (${r.address}, ${r.postal_code})`,
      `   ${r.source_url}`,
    );
    if (r.description) {
      lines.push(`   "${r.description.slice(0, 140)}"`);
    }
  }

  return lines.join('\n');
}
