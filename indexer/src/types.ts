export type WebsiteSource =
  | 'golden_seed'
  | 'overture'
  | 'nova_grounding'
  | 'none';

export type HostSourceType =
  | 'official_site'
  | 'first_party_ordering'
  | 'link_hub'
  | 'third_party_marketplace'
  | 'unknown';

export type CrawlStatus =
  | 'pending'
  | 'resolved'
  | 'no_website'
  | 'crawled'
  | 'extracted'
  | 'failed';

export type FailureTaxonomy =
  | 'no_website'
  | 'marketplace_only'
  | 'permanently_closed'
  | 'blocked_robots'
  | 'blocked_waf'
  | 'dead_domain'
  | 'timeout'
  | 'ssrf_blocked'
  | 'empty_menu'
  | 'ocr_error'
  | 'extract_error'
  | 'budget_cap_reached'
  | 'unknown_error';

export type FetchTier =
  | 'static_html'
  | 'static_pdf'
  | 'playwright'
  | 'playwright_json'
  | 'vision_ocr'
  | 'serpapi_google'
  | 'chain_clone';

export type JobStage = 'resolve' | 'crawl' | 'extract';
export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

export interface RestaurantRecord {
  id: number;
  external_id: string;
  overture_id: string | null;
  source: string;
  name: string;
  normalized_name: string;
  address: string;
  city: string;
  postal_code: string;
  lat: number | null;
  lng: number | null;
  phone: string | null;
  website_url: string | null;
  website_source: WebsiteSource | null;
  source_type: HostSourceType | null;
  fallback_url: string | null;
  is_golden: number;
  golden_note: string | null;
  crawl_status: CrawlStatus;
  last_crawled_at: string | null;
  error_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface MenuSnapshotRecord {
  id: number;
  restaurant_id: number;
  source_url: string;
  source_type: HostSourceType;
  fetch_tier: FetchTier;
  raw_text: string;
  content_hash: string;
  char_count: number;
  cache_path: string | null;
  page_count: number;
  fetched_at: string;
}

export interface DishVariant {
  label: string;
  price_raw: string | null;
  price_cents: number | null;
}

export interface ExtractedDish {
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  category: string | null;
  description: string | null;
  price_raw: string | null;
  price_min_cents: number | null;
  price_max_cents: number | null;
  variants: DishVariant[];
  is_addon: boolean;
  flavor_tags: string[];
  dietary_tags: string[];
  source_url: string;
  source_urls?: string[];
}

export interface DishRecord {
  id: number;
  restaurant_id: number;
  snapshot_id: number;
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  category: string | null;
  description: string | null;
  price_raw: string | null;
  price_min_cents: number | null;
  price_max_cents: number | null;
  variants_json: string;
  is_addon: number;
  flavor_tags: string; // JSON string array
  dietary_tags: string; // JSON string array
  source_url: string;
  source_urls_json: string;
  extracted_at: string;
}

export interface RunMetricsInput {
  run_id: string;
  stage: string;
  restaurants_processed: number;
  input_tokens: number;
  output_tokens: number;
  grounding_calls?: number;
  serpapi_calls?: number;
  estimated_cost_usd: number;
  duration_ms: number;
}

export interface DishForEmbeddingRow {
  dish_id: number;
  restaurant_id: number;
  restaurant_name: string;
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  category: string | null;
  description: string | null;
  flavor_tags: string;
  dietary_tags: string;
  existing_model_id: string | null;
  existing_text_hash: string | null;
  existing_vibe_cues: string | null;
}

export interface DishEmbeddingUpsert {
  dish_id: number;
  model_id: string;
  dims: number;
  text_hash: string;
  vector_i8: Uint8Array;
  l2_norm: number;
  vibe_cues?: string | null;
}

export interface EmbeddingStats {
  total_main_dishes: number;
  embedded_dishes: number;
  by_model: Record<string, number>;
}
