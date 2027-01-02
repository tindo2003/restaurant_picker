import type { OpeningPeriod } from './hours.js';

export type QueryType = 'dish' | 'cuisine' | 'vibe' | 'non_food';

export type EvidenceTier =
  | 'confirmed_menu'
  | 'mentioned'
  | 'similar_dish'
  | 'cuisine_only';

export type VerificationSourceType =
  | 'official_menu'
  | 'pdf_menu'
  | 'ocr_menu'
  | 'delivery_menu'
  | 'google_review'
  | 'web_review'
  | 'reddit'
  | 'none';

export type PriceLevel = '$' | '$$' | '$$$' | '$$$$' | null;

export interface DishExpansion {
  rawQuery: string;
  queryType: QueryType;
  canonicalName: string;
  variants: string[];
  suggestedDishes?: string[];
  selectedDishes?: string[];
  modifiers: string[];
  inferredCuisine: string;
  relatedCousins: string[];
  openLateRequested: boolean;
  searchQueries: string[];
  rejectionReason?: string;
}

export interface ExpandResponse {
  expansion: DishExpansion;
  mockMode: boolean;
  fromCache: boolean;
  inIndexedCoverage?: boolean;
  searchId?: string;
}

export interface LocalIndexBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface LocalIndexShardStatus {
  id: string;
  label: string;
  enabled: boolean;
  bounds: LocalIndexBounds | null;
  restaurantCount: number;
  dishCount: number;
  embeddedDishCount: number;
  syncStatus?: 'disabled' | 'up_to_date' | 'downloaded' | 'missing' | 'failed';
  etag?: string | null;
  lastSyncedAt?: number | null;
  error?: string;
}

export interface LocalIndexStatus {
  enabled: boolean;
  bounds: LocalIndexBounds | null;
  restaurantCount: number;
  dishCount: number;
  embeddedDishCount: number;
  shards?: LocalIndexShardStatus[];
}

export interface MatchedMenuDish {
  dishId: number;
  name: string;
  canonicalName: string;
  nativeName: string | null;
  price: string | null;
  description: string | null;
  sourceUrl: string | null;
  clusterKey: string;
  category?: string | null;
  dietaryTags?: string[];
}

export interface GroundedDishChip {
  id: string;
  label: string;
  restaurantCount: number;
  dishIds: number[];
  placeIds: string[];
}

export interface BayAreaPreset {
  id: string;
  label: string;
  shortLabel: string;
  lat: number;
  lng: number;
}

export interface GeocodeResult {
  displayName: string;
  lat: number;
  lng: number;
  isBayArea: boolean;
}

export interface DishEvidence {
  tier: EvidenceTier;
  matchedItemName: string | null;
  price: string | null;
  snippet: string | null;
  sourceUrl: string | null;
  sourceLabel: string | null;
  sourceType: VerificationSourceType;
  modifierMatch: boolean;
  isVegetarian?: boolean;
  verifiedAt: number;
  fromCache: boolean;
}

export interface VerifiedRestaurant {
  placeId: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  distanceMiles: number;
  rating: number | null;
  ratingCount: number;
  priceLevel: PriceLevel;
  isOpenNow: boolean | null;
  todayHours: string | null;
  utcOffsetMinutes?: number | null;
  weekdayDescriptions?: string[] | null;
  openingPeriods?: OpeningPeriod[] | null;
  websiteUri: string | null;
  googleMapsUri: string;
  cuisineLabel: string;
  evidence: DishEvidence;
  matchedDishes?: MatchedMenuDish[];
  indexerRestaurantId?: number;
  indexerShardId?: string;
  indexerRestaurantKey?: string;
  placesHydrated?: boolean;
}

export interface PlacesHydrationPatch {
  indexerRestaurantKey: string;
  placeId: string;
  placesHydrated: boolean;
  name?: string;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  rating: number | null;
  ratingCount: number | null;
  priceLevel: PriceLevel | null;
  isOpenNow: boolean | null;
  todayHours: string | null;
  utcOffsetMinutes?: number | null;
  weekdayDescriptions?: string[] | null;
  openingPeriods?: OpeningPeriod[] | null;
  googleMapsUri?: string;
  websiteUri?: string | null;
  cuisineLabel?: string;
}

export interface PlacesHydrateRequest {
  searchId: string;
  keys: string[];
}

export interface PlacesHydrateResponse {
  patches: Record<string, PlacesHydrationPatch>;
  closedKeys: string[];
}

export interface SearchStats {
  totalCandidatesInRadius: number;
  checkedCount: number;
  remainingUnchecked: number;
  confirmedCount: number;
  mentionedCount: number;
  similarCount: number;
  cuisineOnlyCount: number;
  cacheHits: number;
  mockMode: boolean;
  placesApiCalls: number;
  bedrockCalls: number;
  geminiGroundingCalls: number;
  searchSource?: 'local_index' | 'live_pipeline' | 'mock';
  localIndexMs?: number;
  stageBUsed?: boolean;
  stageBCacheHits?: number;
  stageBOmissions?: number;
  hydeCacheHit?: boolean;
  usedVector?: boolean;
  estimatedBedrockCostUsd?: number;
}

export type SearchSSEEvent =
  | {
      type: 'expansion';
      expansion: DishExpansion;
      mockMode: boolean;
      searchSource?: 'local_index' | 'live_pipeline' | 'mock';
      searchId?: string;
    }
  | {
      type: 'chips';
      chips: GroundedDishChip[];
      totalRestaurants: number;
    }
  | {
      type: 'status';
      message: string;
      checked: number;
      total: number;
      currentRadiusMiles: number;
    }
  | {
      type: 'widened';
      fromMiles: number;
      toMiles: number;
      reason: string;
    }
  | {
      type: 'restaurant';
      restaurant: VerifiedRestaurant;
    }
  | {
      type: 'done';
      searchId?: string;
      effectiveRadiusMiles: number;
      requestedRadiusMiles: number;
      widened: boolean;
      stats: SearchStats;
      nextOffset: number;
      hasMore: boolean;
    }
  | {
      type: 'error';
      message: string;
    };

export const TELEMETRY_CLIENT_EVENT_TYPES = [
  'outbound_click',
  'card_select',
  'extra_dishes_expand',
  'dish_chip_click',
  'filter_change',
  'vibe_picker_shown',
  'vibe_picker_action',
  'refresh_live_click',
  'load_more_click',
  'unverified_toggle',
  'mobile_tab_switch',
  'location_method',
  'sse_client_error',
] as const;

export type TelemetryClientEventType =
  (typeof TELEMETRY_CLIENT_EVENT_TYPES)[number];

export interface TelemetryClientEventInput {
  eventType: TelemetryClientEventType;
  searchId?: string | null;
  payload?: Record<string, unknown>;
  createdAt?: number;
}

export interface TelemetryClientBatchRequest {
  sessionId: string;
  events: TelemetryClientEventInput[];
}
