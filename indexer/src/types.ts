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
  | 'probe_blocked'
  | 'probe_timeout'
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
  | 'brightdata_browser'
  | 'brightdata_json'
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
  priority_score: number;
  reddit_thread_count: number;
  priority_updated_at: string | null;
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

export const DISH_FORMATS = [
  'broth_soup',
  'noodle_soup',
  'dry_noodle',
  'rice_plate',
  'congee',
  'dumpling',
  'taco',
  'burrito',
  'sandwich_banh_mi',
  'roll_wrap',
  'stir_fry',
  'curry',
  'hotpot',
  'grill_bbq',
  'fried_snack',
  'salad',
  'seafood_dish',
  'dim_sum',
  'bread_pastry',
  'dessert',
  'beverage',
  'other',
] as const;

export type DishFormat = (typeof DISH_FORMATS)[number];

export const DISH_FORMAT_SET: ReadonlySet<string> = new Set(DISH_FORMATS);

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
  canonical_concept?: string | null;
  aliases?: string[];
  dish_format?: DishFormat | null;
  vibe_cues?: string | null;
  enriched_at?: string | null;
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
  canonical_concept: string | null;
  aliases_json: string; // JSON string array
  dish_format: DishFormat | null;
  vibe_cues: string | null;
  enriched_at: string | null;
}

export interface RunMetricsInput {
  run_id: string;
  stage: string;
  restaurants_processed: number;
  input_tokens: number;
  output_tokens: number;
  grounding_calls?: number;
  serpapi_calls?: number;
  brightdata_sessions?: number;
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
  canonical_concept: string | null;
  dish_format: DishFormat | null;
  vibe_cues: string | null;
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
