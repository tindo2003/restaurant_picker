import type {
  DishSearchResult,
  HybridDishSearchResult,
  MenuStore,
} from '../db/store.js';
import { embedQueryCohereInt8 } from '../embed/dishEmbedder.js';

export interface QueryOptions {
  zip?: string;
  maxPriceDollars?: number;
  includeAddons?: boolean;
  limit?: number;
}

export interface HybridQueryOptions extends QueryOptions {
  lat?: number;
  lng?: number;
  radiusMiles?: number;
  hydeText?: string;
  queryVector?: Int8Array;
  modelId?: string;
  ftsOnly?: boolean;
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

export async function queryIndexHybrid(
  store: MenuStore,
  query: string,
  options: HybridQueryOptions = {},
): Promise<{
  results: HybridDishSearchResult[];
  elapsedMs: number;
  usedVector: boolean;
}> {
  const start = performance.now();
  const maxPriceCents =
    options.maxPriceDollars !== undefined &&
    Number.isFinite(options.maxPriceDollars)
      ? Math.round(options.maxPriceDollars * 100)
      : undefined;

  let queryVector = options.queryVector;
  let usedVector = Boolean(queryVector && queryVector.length > 0);

  if (!queryVector && !options.ftsOnly) {
    const stats = store.getEmbeddingStats(options.modelId);
    if (stats.embedded_dishes > 0) {
      const textToEmbed = (options.hydeText || query).trim();
      if (textToEmbed) {
        const embedded = await embedQueryCohereInt8(textToEmbed, options.modelId);
        queryVector = embedded.vector;
        usedVector = true;
      }
    }
  }

  const results = store.searchDishesHybrid(query, {
    lat: options.lat,
    lng: options.lng,
    radiusMiles: options.radiusMiles,
    zip: options.zip,
    maxPriceCents,
    includeAddons: options.includeAddons,
    hydeText: options.hydeText,
    queryVector,
    modelId: options.modelId,
    limit: options.limit ?? 20,
  });

  return {
    results,
    elapsedMs: Math.round((performance.now() - start) * 100) / 100,
    usedVector,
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

export function formatHybridQueryResultsTable(
  query: string,
  results: HybridDishSearchResult[],
  elapsedMs: number,
): string {
  if (results.length === 0) {
    return `No dishes matched "${query}" (${elapsedMs} ms).`;
  }

  const lines: string[] = [
    `Found ${results.length} hybrid dish(es) for "${query}" in ${elapsedMs} ms:\n`,
  ];

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const native = r.native_name ? ` (${r.native_name})` : '';
    const price = r.price_raw ? ` — ${r.price_raw}` : '';
    const dist =
      r.distance_miles !== null ? ` · ${r.distance_miles.toFixed(1)} mi` : '';
    const vec =
      r.vector_score !== null ? ` cos=${r.vector_score.toFixed(3)}` : '';
    const meta = ` [${r.match_source} rrf=${r.rrf_score.toFixed(4)}${vec}]`;
    lines.push(
      `${i + 1}. ${r.canonical_name}${native}${price}${meta}`,
      `   @ ${r.restaurant_name} (${r.address}, ${r.postal_code}${dist})`,
      `   ${r.source_url}`,
    );
    if (r.description) {
      lines.push(`   "${r.description.slice(0, 140)}"`);
    }
  }

  return lines.join('\n');
}
