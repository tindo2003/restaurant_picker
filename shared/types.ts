export type QueryType = 'dish' | 'cuisine' | 'vibe';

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
}

export interface ExpandResponse {
  expansion: DishExpansion;
  mockMode: boolean;
  fromCache: boolean;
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
  websiteUri: string | null;
  googleMapsUri: string;
  cuisineLabel: string;
  evidence: DishEvidence;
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
}

export type SearchSSEEvent =
  | {
      type: 'expansion';
      expansion: DishExpansion;
      mockMode: boolean;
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
