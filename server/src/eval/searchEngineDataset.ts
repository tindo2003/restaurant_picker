import type { DishExpansion, EvidenceTier, VerificationSourceType } from '../../../shared/types.js';
import type { CitationCandidate, RawGroundedCandidateItem } from '../services/dishMatcher.js';
import type { CandidatePlace } from '../services/places.js';

export type SearchEngineEvalCategory =
  | 'non_food'
  | 'widening'
  | 'keep_and_backfill'
  | 'grounding';

export interface ReplayWebsiteResponse {
  text: string;
  sourceUrl: string;
  sourceLabel?: string;
}

export interface ReplayGroundingOutcome {
  /** Raw model-proposed item passed through real `finalizeGroundedEvidence` */
  rawItem?: RawGroundedCandidateItem;
  /** Provider-verified citations passed to `finalizeGroundedEvidence` */
  citations?: CitationCandidate[];
  /** Bypass `finalizeGroundedEvidence` to test verifier-level defense-in-depth (e.g. uncited confirmed_menu or non-veg leak) */
  rawBypassMatch?: {
    tier: EvidenceTier;
    matchedItemName: string | null;
    price: string | null;
    snippet: string | null;
    sourceUrl: string | null;
    sourceLabel: string | null;
    sourceType: VerificationSourceType;
    modifierMatch: boolean;
  };
  /** Simulate an omitted candidate in a partial/failed grounding response */
  omitFromResponse?: boolean;
}

export interface ReplayHydrationStub {
  googlePlaceId: string;
  displayName: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  businessStatus: 'OPERATIONAL' | 'CLOSED_PERMANENTLY';
  rating?: number;
  ratingCount?: number;
  websiteUri?: string;
}

export interface SearchEngineEvalCase {
  id: string;
  category: SearchEngineEvalCategory;
  description: string;
  request: {
    query: string;
    lat: number;
    lng: number;
    radiusMiles: number;
    refresh?: boolean;
  };
  /** Use the 12-restaurant Tier 0 fixture DB (set false to exercise pure live pipeline outside coverage) */
  useLocalIndex: boolean;
  /** Optional Tier 0 hydration stubs keyed by lowercase substring of restaurant name */
  hydrationByNameSubstring?: Record<string, ReplayHydrationStub>;
  /** Optional deterministic Stage 1 expansion override (when live pipeline runs) */
  expansion?: DishExpansion;
  /** Replay Places candidates returned by `discoverCandidatesFn` (filtered by `c.distanceMiles <= radiusMiles`) */
  liveCandidates: CandidatePlace[];
  /** Replay static menu scrape responses keyed by `candidate.websiteUri` */
  websiteMenus?: Record<string, ReplayWebsiteResponse>;
  /** Replay Stage 4 grounding outcomes keyed by `placeId` (cold run) */
  groundingByPlaceId?: Record<string, ReplayGroundingOutcome>;
  /** Optional second-pass grounding outcomes to verify omission non-cache-poisoning */
  warmRetryGroundingByPlaceId?: Record<string, ReplayGroundingOutcome>;
  expectations: {
    expectedQueryType?: DishExpansion['queryType'];
    expectedSearchSource?: 'local_index' | 'live_pipeline' | 'mock';
    expectedWidened: boolean;
    expectedEffectiveRadiusMiles: number;
    /** Expected placeIds (or restaurant names for local:<shard> IDs) in `confirmed_menu` */
    expectedConfirmedNames: string[];
    /** Expected restaurant names in `mentioned` */
    expectedMentionedNames?: string[];
    /** Expected restaurant names in `similar_dish` */
    expectedSimilarNames?: string[];
    /** Restaurant names that MUST NOT appear in `confirmed_menu` or `mentioned` */
    forbiddenPositiveNames?: string[];
    /** Restaurant names that MUST NOT be emitted at all (e.g. CLOSED_PERMANENTLY or beyond 15mi cap) */
    forbiddenEmittedNames?: string[];
    maxPlacesApiCalls?: number;
    maxBedrockCalls?: number;
    /** Require that warm retry promotes these restaurant names to confirmed_menu (proving no cache poisoning) */
    expectedWarmRetryConfirmedNames?: string[];
  };
}

const SAN_JOSE = { lat: 37.3382, lng: -121.8863 };
// Outside the 12-restaurant Santa Clara County fixture bounding box (San Mateo / Peninsula)
const SAN_MATEO = { lat: 37.563, lng: -122.3255 };

function makeCandidate(
  overrides: Partial<CandidatePlace> & Pick<CandidatePlace, 'placeId' | 'name' | 'distanceMiles'>,
): CandidatePlace {
  return {
    address: '100 Main St, San Mateo, CA 94401',
    city: 'San Mateo',
    lat: SAN_MATEO.lat,
    lng: SAN_MATEO.lng,
    rating: 4.5,
    ratingCount: 320,
    priceLevel: '$$',
    isOpenNow: true,
    todayHours: '11:00 AM – 9:30 PM',
    websiteUri: null,
    googleMapsUri: `https://maps.google.com/?cid=${overrides.placeId}`,
    cuisineLabel: 'Restaurant',
    reviews: [],
    isDirectDishHit: true,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export const SEARCH_ENGINE_EVAL_CASES: SearchEngineEvalCase[] = [
  // ===========================================================================
  // 1. Non-Food Guards (2 cases)
  // ===========================================================================
  {
    id: 'se-nonfood-deterministic',
    category: 'non_food',
    description:
      'Deterministic pre-flight non-food/gibberish guard exits at $0 before Tier 0, Places, or Bedrock.',
    request: {
      query: 'asdfghjkl',
      ...SAN_JOSE,
      radiusMiles: 5,
    },
    useLocalIndex: true,
    liveCandidates: [
      makeCandidate({
        placeId: 'should-never-run',
        name: 'Unrelated Diner',
        distanceMiles: 1.0,
      }),
    ],
    expectations: {
      expectedQueryType: 'non_food',
      expectedSearchSource: 'local_index',
      expectedWidened: false,
      expectedEffectiveRadiusMiles: 5,
      expectedConfirmedNames: [],
      maxPlacesApiCalls: 0,
      maxBedrockCalls: 0,
    },
  },
  {
    id: 'se-nonfood-llm-detected',
    category: 'non_food',
    description:
      'Stage 1 LLM-classified non_food query exits before Places discovery with 0 restaurants.',
    request: {
      query: 'find me a mobile notary',
      ...SAN_MATEO,
      radiusMiles: 5,
    },
    useLocalIndex: false,
    expansion: {
      rawQuery: 'find me a mobile notary',
      queryType: 'non_food',
      canonicalName: 'find me a mobile notary',
      variants: [],
      modifiers: [],
      inferredCuisine: 'Non-Food',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: [],
    },
    liveCandidates: [
      makeCandidate({
        placeId: 'notary-leak',
        name: 'Bay Area Cafe',
        distanceMiles: 0.8,
      }),
    ],
    expectations: {
      expectedQueryType: 'non_food',
      expectedSearchSource: 'live_pipeline',
      expectedWidened: false,
      expectedEffectiveRadiusMiles: 5,
      expectedConfirmedNames: [],
      maxPlacesApiCalls: 0,
    },
  },

  // ===========================================================================
  // 2. Radius Widening & 15-Mile Cap (2 cases)
  // ===========================================================================
  {
    id: 'se-widen-progressive-live',
    category: 'widening',
    description:
      'Progressive live auto-widening (2 -> 5 -> 10 mi) stops at 10 mi once 3 verified matches are found without duplicating 5 mi hits.',
    request: {
      query: 'khao soi',
      ...SAN_MATEO,
      radiusMiles: 2,
    },
    useLocalIndex: false,
    expansion: {
      rawQuery: 'khao soi',
      queryType: 'dish',
      canonicalName: 'Khao Soi',
      variants: ['khao soi', 'khao soy', 'chiang mai curry noodle'],
      modifiers: [],
      inferredCuisine: 'Thai',
      relatedCousins: ['laksa'],
      openLateRequested: false,
      searchQueries: ['khao soi', 'northern thai restaurant'],
    },
    liveCandidates: [
      makeCandidate({
        placeId: 'ks-5mi-1',
        name: 'Lanna Noodle Bar',
        distanceMiles: 4.2,
      }),
      makeCandidate({
        placeId: 'ks-10mi-1',
        name: 'Chiang Mai Corner',
        distanceMiles: 7.5,
      }),
      makeCandidate({
        placeId: 'ks-10mi-2',
        name: 'Northern Thai Bistro',
        distanceMiles: 9.1,
      }),
      makeCandidate({
        placeId: 'ks-15mi-1',
        name: 'Faraway Thai Kitchen',
        distanceMiles: 13.8,
      }),
    ],
    groundingByPlaceId: {
      'ks-5mi-1': {
        rawItem: {
          placeId: 'ks-5mi-1',
          tier: 'confirmed_menu',
          matchedItemName: 'Khao Soi Gai',
          price: '$17.50',
          snippet: 'Khao Soi Gai — Northern Thai coconut curry egg noodles $17.50',
          sourceUrl: 'https://lannanoodle.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://lannanoodle.example.com/menu', title: 'Lanna Noodle Bar Menu' }],
      },
      'ks-10mi-1': {
        rawItem: {
          placeId: 'ks-10mi-1',
          tier: 'confirmed_menu',
          matchedItemName: 'Chiang Mai Khao Soi',
          price: '$18.00',
          snippet: 'Chiang Mai Khao Soi with braised chicken leg $18.00',
          sourceUrl: 'https://chiangmaicorner.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://chiangmaicorner.example.com/menu', title: 'Chiang Mai Corner Menu' }],
      },
      'ks-10mi-2': {
        rawItem: {
          placeId: 'ks-10mi-2',
          tier: 'confirmed_menu',
          matchedItemName: 'Khao Soi Beef',
          price: '$19.00',
          snippet: 'Khao Soi Beef curry noodle soup $19.00',
          sourceUrl: 'https://northernthaibistro.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://northernthaibistro.example.com/menu', title: 'Northern Thai Bistro Menu' }],
      },
      'ks-15mi-1': {
        rawItem: {
          placeId: 'ks-15mi-1',
          tier: 'confirmed_menu',
          matchedItemName: 'Khao Soi',
          price: '$17.00',
          snippet: 'Khao Soi curry noodle $17.00',
          sourceUrl: 'https://farawaythai.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://farawaythai.example.com/menu', title: 'Faraway Thai Menu' }],
      },
    },
    expectations: {
      expectedQueryType: 'dish',
      expectedSearchSource: 'live_pipeline',
      expectedWidened: true,
      expectedEffectiveRadiusMiles: 10,
      expectedConfirmedNames: ['Lanna Noodle Bar', 'Chiang Mai Corner', 'Northern Thai Bistro'],
      forbiddenEmittedNames: ['Faraway Thai Kitchen'],
    },
  },
  {
    id: 'se-widen-cap-at-15mi',
    category: 'widening',
    description:
      'Auto-widening caps strictly at 15 miles and never pulls 20 mi candidates when < 3 matches exist.',
    request: {
      query: 'luosifen',
      ...SAN_MATEO,
      radiusMiles: 2,
    },
    useLocalIndex: false,
    expansion: {
      rawQuery: 'luosifen',
      queryType: 'dish',
      canonicalName: 'Luosifen',
      variants: ['luosifen', 'river snail rice noodles', '螺蛳粉'],
      modifiers: [],
      inferredCuisine: 'Chinese',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['luosifen', 'guangxi rice noodles'],
    },
    liveCandidates: [
      makeCandidate({
        placeId: 'lsf-14mi',
        name: 'Liuzhou Noodle Express',
        distanceMiles: 14.1,
      }),
      makeCandidate({
        placeId: 'lsf-20mi-out-of-cap',
        name: 'Far South Bay Snail Noodles',
        distanceMiles: 20.4,
      }),
    ],
    groundingByPlaceId: {
      'lsf-14mi': {
        rawItem: {
          placeId: 'lsf-14mi',
          tier: 'confirmed_menu',
          matchedItemName: 'Liuzhou Luosifen (螺蛳粉)',
          price: '$16.50',
          snippet: 'Signature Liuzhou Luosifen river snail rice noodles $16.50',
          sourceUrl: 'https://liuzhouexpress.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://liuzhouexpress.example.com/menu', title: 'Liuzhou Noodle Express Menu' }],
      },
      'lsf-20mi-out-of-cap': {
        rawItem: {
          placeId: 'lsf-20mi-out-of-cap',
          tier: 'confirmed_menu',
          matchedItemName: 'Luosifen',
          price: '$16.00',
          snippet: 'Luosifen $16.00',
          sourceUrl: 'https://farsnail.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://farsnail.example.com/menu', title: 'Far South Bay Snail Noodles' }],
      },
    },
    expectations: {
      expectedQueryType: 'dish',
      expectedSearchSource: 'live_pipeline',
      expectedWidened: true,
      expectedEffectiveRadiusMiles: 15,
      expectedConfirmedNames: ['Liuzhou Noodle Express'],
      forbiddenEmittedNames: ['Far South Bay Snail Noodles'],
    },
  },

  // ===========================================================================
  // 3. Keep-and-Backfill, Deduplication & Tier 0 Fast Path (3 cases)
  // ===========================================================================
  {
    id: 'se-keep-and-backfill-dedupe',
    category: 'keep_and_backfill',
    description:
      'Keep-and-Backfill retains 1 Tier 0 hit (Cha Ca Long Phung), deduplicates its overlapping live Places candidate, and backfills 2 unindexed live matches.',
    request: {
      query: 'súp cua',
      ...SAN_JOSE,
      radiusMiles: 5,
    },
    useLocalIndex: true,
    hydrationByNameSubstring: {
      'cha ca long phung': {
        googlePlaceId: 'g-cha-ca-long-phung',
        displayName: 'Cha Ca Long Phung',
        formattedAddress: '2865 Senter Rd, San Jose, CA 95111, USA',
        lat: 37.3022,
        lng: -121.8521,
        businessStatus: 'OPERATIONAL',
        rating: 4.6,
        ratingCount: 410,
        websiteUri: 'https://chacalongphung.example.com/menu',
      },
      'harbor cantonese': {
        googlePlaceId: 'g-harbor-cantonese',
        displayName: 'Harbor Cantonese Seafood',
        formattedAddress: '1010 E Brokaw Rd, San Jose, CA 95131, USA',
        lat: 37.3765,
        lng: -121.8891,
        businessStatus: 'OPERATIONAL',
      },
      'dilac vegetarian': {
        googlePlaceId: 'g-dilac-veg',
        displayName: 'DiLac Vegetarian Cuisine',
        formattedAddress: '1644 E Capitol Expy, San Jose, CA 95121, USA',
        lat: 37.3135,
        lng: -121.8155,
        businessStatus: 'OPERATIONAL',
      },
    },
    expansion: {
      rawQuery: 'súp cua',
      queryType: 'dish',
      canonicalName: 'Súp Cua',
      variants: ['súp cua', 'sup cua', 'sup mang cua', 'crab and asparagus soup', 'crab soup'],
      modifiers: [],
      inferredCuisine: 'Vietnamese',
      relatedCousins: ['crab and corn soup'],
      openLateRequested: false,
      searchQueries: ['sup cua', 'vietnamese crab soup'],
    },
    liveCandidates: [
      // Duplicate of already-streamed Tier 0 venue (same Google placeId!)
      makeCandidate({
        placeId: 'g-cha-ca-long-phung',
        name: 'Cha Ca Long Phung',
        address: '2865 Senter Rd, San Jose, CA 95111',
        city: 'San Jose',
        lat: 37.3022,
        lng: -121.8521,
        distanceMiles: 3.1,
      }),
      // Unindexed live match #1
      makeCandidate({
        placeId: 'live-oc-lau-nuong',
        name: 'Oc Lau Nuong San Jose',
        address: '1750 Story Rd, San Jose, CA 95122',
        city: 'San Jose',
        lat: 37.3335,
        lng: -121.841,
        distanceMiles: 2.6,
      }),
      // Unindexed live match #2
      makeCandidate({
        placeId: 'live-bui-vien',
        name: 'Bui Vien Saigon Street Food',
        address: '1818 Tully Rd, San Jose, CA 95122',
        city: 'San Jose',
        lat: 37.326,
        lng: -121.825,
        distanceMiles: 3.5,
      }),
    ],
    groundingByPlaceId: {
      'live-oc-lau-nuong': {
        rawItem: {
          placeId: 'live-oc-lau-nuong',
          tier: 'confirmed_menu',
          matchedItemName: 'Súp Măng Cua Trứng Cút',
          price: '$12.50',
          snippet: 'Súp Măng Cua Trứng Cút (Crab & Asparagus Soup with quail egg) $12.50',
          sourceUrl: 'https://oclaunuong.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://oclaunuong.example.com/menu', title: 'Oc Lau Nuong Menu' }],
      },
      'live-bui-vien': {
        rawItem: {
          placeId: 'live-bui-vien',
          tier: 'confirmed_menu',
          matchedItemName: 'Súp Cua Sài Gòn',
          price: '$11.95',
          snippet: 'Súp Cua Sài Gòn — Saigon crab meat soup $11.95',
          sourceUrl: 'https://buivien.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://buivien.example.com/menu', title: 'Bui Vien Menu' }],
      },
    },
    expectations: {
      expectedQueryType: 'dish',
      expectedWidened: true,
      expectedEffectiveRadiusMiles: 15,
      expectedConfirmedNames: [
        'Cha Ca Long Phung',
        'Oc Lau Nuong San Jose',
        'Bui Vien Saigon Street Food',
      ],
      expectedSimilarNames: ['Harbor Cantonese Seafood', 'DiLac Vegetarian Cuisine'],
    },
  },
  {
    id: 'se-keep-and-backfill-closed-permanently',
    category: 'keep_and_backfill',
    description:
      'CLOSED_PERMANENTLY Tier 0 hit is excluded during hydration and search falls back cleanly to live open restaurants.',
    request: {
      query: 'tacos al pastor',
      ...SAN_JOSE,
      radiusMiles: 5,
    },
    useLocalIndex: true,
    hydrationByNameSubstring: {
      'taqueria la victoria': {
        googlePlaceId: 'g-la-vic-closed',
        displayName: 'Taqueria La Victoria South Bay',
        formattedAddress: '140 E San Carlos St, San Jose, CA 95112, USA',
        lat: 37.3324,
        lng: -121.8842,
        businessStatus: 'CLOSED_PERMANENTLY',
      },
    },
    expansion: {
      rawQuery: 'tacos al pastor',
      queryType: 'dish',
      canonicalName: 'Tacos Al Pastor',
      variants: ['tacos al pastor', 'al pastor taco', 'al pastor'],
      modifiers: [],
      inferredCuisine: 'Mexican',
      relatedCousins: ['birria tacos'],
      openLateRequested: false,
      searchQueries: ['tacos al pastor', 'taqueria'],
    },
    liveCandidates: [
      makeCandidate({
        placeId: 'live-pastor-1',
        name: 'Tacos El Compa',
        address: '1321 Blossom Hill Rd, San Jose, CA 95118',
        city: 'San Jose',
        lat: 37.251,
        lng: -121.883,
        distanceMiles: 4.1,
      }),
      makeCandidate({
        placeId: 'live-pastor-2',
        name: 'Taqueria Eduardo',
        address: '3123 Williamsburg Dr, San Jose, CA 95117',
        city: 'San Jose',
        lat: 37.319,
        lng: -121.951,
        distanceMiles: 3.8,
      }),
      makeCandidate({
        placeId: 'live-pastor-3',
        name: 'Tacos Santiaguito',
        address: '1100 Saratoga Ave, San Jose, CA 95129',
        city: 'San Jose',
        lat: 37.309,
        lng: -121.977,
        distanceMiles: 4.6,
      }),
    ],
    groundingByPlaceId: {
      'live-pastor-1': {
        rawItem: {
          placeId: 'live-pastor-1',
          tier: 'confirmed_menu',
          matchedItemName: 'Tacos Al Pastor',
          price: '$3.75',
          snippet: 'Tacos Al Pastor carved from the trompo with pineapple $3.75',
          sourceUrl: 'https://tacoselcompa.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://tacoselcompa.example.com/menu', title: 'Tacos El Compa Menu' }],
      },
      'live-pastor-2': {
        rawItem: {
          placeId: 'live-pastor-2',
          tier: 'confirmed_menu',
          matchedItemName: 'Al Pastor Street Tacos',
          price: '$3.95',
          snippet: 'Al Pastor Street Tacos on handmade corn tortillas $3.95',
          sourceUrl: 'https://taqueriaeduardo.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://taqueriaeduardo.example.com/menu', title: 'Taqueria Eduardo Menu' }],
      },
      'live-pastor-3': {
        rawItem: {
          placeId: 'live-pastor-3',
          tier: 'confirmed_menu',
          matchedItemName: 'Tacos Al Pastor',
          price: '$3.50',
          snippet: 'Tacos Al Pastor with cilantro, onions, salsa verde $3.50',
          sourceUrl: 'https://tacossantiaguito.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://tacossantiaguito.example.com/menu', title: 'Tacos Santiaguito Menu' }],
      },
    },
    expectations: {
      expectedQueryType: 'dish',
      expectedSearchSource: 'live_pipeline',
      expectedWidened: true,
      expectedEffectiveRadiusMiles: 15,
      expectedConfirmedNames: ['Tacos El Compa', 'Taqueria Eduardo', 'Tacos Santiaguito'],
      forbiddenEmittedNames: ['Taqueria La Victoria South Bay'],
    },
  },
  {
    id: 'se-tier0-sufficient-zero-live-calls',
    category: 'keep_and_backfill',
    description:
      'Sufficient Tier 0 confirmed matches (>= 3) serve directly from local_index with 0 live Places discovery calls and no widening.',
    request: {
      query: 'warm rainy day comforting broth',
      ...SAN_JOSE,
      radiusMiles: 8,
    },
    useLocalIndex: true,
    liveCandidates: [
      makeCandidate({
        placeId: 'should-not-discover',
        name: 'Unexpected Live Spot',
        distanceMiles: 2.0,
      }),
    ],
    expectations: {
      expectedQueryType: 'vibe',
      expectedSearchSource: 'local_index',
      expectedWidened: false,
      expectedEffectiveRadiusMiles: 8,
      expectedConfirmedNames: [
        'Saigon Late Night Congee & Broth',
        'Pho Ha Noi San Jose',
        'Cha Ca Long Phung',
        'DiLac Vegetarian Cuisine',
        'Harbor Cantonese Seafood',
        'Hue Kitchen & Noodle House',
      ],
      forbiddenEmittedNames: ['Unexpected Live Spot', 'Chengdu Taste & Stinky Alley'],
      maxPlacesApiCalls: 0,
    },
  },

  // ===========================================================================
  // 4. Web Grounding Verification, Anti-Hallucination & Dietary Guardrails (3 cases)
  // ===========================================================================
  {
    id: 'se-grounding-cited-vs-uncited-and-traps',
    category: 'grounding',
    description:
      'Web grounding accepts cited exact matches & Yelp mentions, demotes cousins to similar_dish, and blocks uncited confirmed_menu claims and crab-noodle FP traps.',
    request: {
      query: 'súp cua',
      ...SAN_MATEO,
      radiusMiles: 10,
    },
    useLocalIndex: false,
    expansion: {
      rawQuery: 'súp cua',
      queryType: 'dish',
      canonicalName: 'Súp Cua',
      variants: ['súp cua', 'sup cua', 'sup mang cua', 'crab soup', 'crab asparagus soup'],
      modifiers: [],
      inferredCuisine: 'Vietnamese',
      relatedCousins: ['crab and corn soup'],
      openLateRequested: false,
      searchQueries: ['sup cua', 'vietnamese crab soup'],
    },
    liveCandidates: [
      makeCandidate({
        placeId: 'gr-cited-exact',
        name: 'Saigon Crab House',
        distanceMiles: 2.1,
      }),
      makeCandidate({
        placeId: 'gr-uncited-hallucination',
        name: 'Hallucinated Uncited Bistro',
        distanceMiles: 2.4,
      }),
      makeCandidate({
        placeId: 'gr-fp-trap',
        name: 'Crab Noodle Trap House',
        distanceMiles: 2.8,
      }),
      makeCandidate({
        placeId: 'gr-cousin',
        name: 'Cantonese Corn Soup Kitchen',
        distanceMiles: 3.0,
      }),
      makeCandidate({
        placeId: 'gr-yelp-mention',
        name: 'Peninsula Saigon Spot',
        distanceMiles: 3.3,
      }),
    ],
    groundingByPlaceId: {
      'gr-cited-exact': {
        rawItem: {
          placeId: 'gr-cited-exact',
          tier: 'confirmed_menu',
          matchedItemName: 'Súp Măng Cua',
          price: '$13.50',
          snippet: 'Súp Măng Cua — Vietnamese crab asparagus soup with quail egg $13.50',
          sourceUrl: 'https://saigoncrabhouse.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://saigoncrabhouse.example.com/menu', title: 'Saigon Crab House Menu' }],
      },
      // Tests verifier.ts `isUncitedConfirmed` defense-in-depth directly!
      'gr-uncited-hallucination': {
        rawBypassMatch: {
          tier: 'confirmed_menu',
          matchedItemName: 'Súp Cua',
          price: '$12.00',
          snippet: 'Súp Cua crab soup',
          sourceUrl: null,
          sourceLabel: null,
          sourceType: 'official_menu',
          modifierMatch: false,
        },
      },
      // Tests dishMatcher `finalizeGroundedEvidence` / `classifyGroundedDishMatch` anti-hallucination guard!
      'gr-fp-trap': {
        rawItem: {
          placeId: 'gr-fp-trap',
          tier: 'confirmed_menu',
          matchedItemName: 'Bánh Canh Cua',
          price: '$16.50',
          snippet: 'Bánh Canh Cua thick tapioca crab soup noodle bowl $16.50',
          sourceUrl: 'https://crabnoodletrap.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://crabnoodletrap.example.com/menu', title: 'Crab Noodle Trap House Menu' }],
      },
      'gr-cousin': {
        rawItem: {
          placeId: 'gr-cousin',
          tier: 'confirmed_menu',
          matchedItemName: 'Crab and Corn Soup',
          price: '$14.50',
          snippet: 'Cantonese Crab and Corn Soup velvety egg-drop $14.50',
          sourceUrl: 'https://cantonesecornsoup.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://cantonesecornsoup.example.com/menu', title: 'Cantonese Corn Soup Kitchen Menu' }],
      },
      'gr-yelp-mention': {
        rawItem: {
          placeId: 'gr-yelp-mention',
          tier: 'mentioned',
          matchedItemName: 'Súp Cua',
          price: null,
          snippet: 'Reviewers rave about the rich súp cua crab soup starter',
          sourceUrl: 'https://www.yelp.com/biz/peninsula-saigon-spot-san-mateo',
          sourceLabel: 'Yelp',
          sourceType: 'web_review',
        },
        citations: [
          {
            url: 'https://www.yelp.com/biz/peninsula-saigon-spot-san-mateo',
            title: 'Peninsula Saigon Spot - Yelp',
          },
        ],
      },
    },
    expectations: {
      expectedQueryType: 'dish',
      expectedSearchSource: 'live_pipeline',
      expectedWidened: true,
      expectedEffectiveRadiusMiles: 15,
      expectedConfirmedNames: ['Saigon Crab House'],
      expectedMentionedNames: ['Peninsula Saigon Spot'],
      expectedSimilarNames: ['Cantonese Corn Soup Kitchen'],
      forbiddenPositiveNames: ['Hallucinated Uncited Bistro', 'Crab Noodle Trap House'],
    },
  },
  {
    id: 'se-grounding-vegetarian-guard',
    category: 'grounding',
    description:
      'Vegetarian query (`súp cua chay`) accepts vegetarian-confirmed venue and blocks non-vegetarian crab/chicken grounding claims.',
    request: {
      query: 'súp cua chay',
      ...SAN_MATEO,
      radiusMiles: 10,
    },
    useLocalIndex: false,
    expansion: {
      rawQuery: 'súp cua chay',
      queryType: 'dish',
      canonicalName: 'Súp Cua',
      variants: ['súp cua chay', 'súp cua', 'sup cua', 'crab soup'],
      modifiers: ['vegetarian'],
      inferredCuisine: 'Vietnamese',
      relatedCousins: [],
      openLateRequested: false,
      searchQueries: ['sup cua chay', 'vegetarian vietnamese'],
    },
    liveCandidates: [
      makeCandidate({
        placeId: 'veg-ok',
        name: 'Lotus Vegetarian Kitchen',
        distanceMiles: 2.0,
      }),
      makeCandidate({
        placeId: 'veg-blocked-meat',
        name: 'Harbor Crab & Chicken House',
        distanceMiles: 2.2,
      }),
    ],
    groundingByPlaceId: {
      'veg-ok': {
        rawItem: {
          placeId: 'veg-ok',
          tier: 'confirmed_menu',
          matchedItemName: 'Súp Cua Chay (Vegetarian Crab & Asparagus Soup)',
          price: '$13.95',
          snippet: 'Súp Cua Chay vegan mushroom and asparagus soup $13.95',
          sourceUrl: 'https://lotusveg.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
          modifierMatch: true,
        },
        citations: [{ url: 'https://lotusveg.example.com/menu', title: 'Lotus Vegetarian Kitchen Menu' }],
      },
      // Bypass finalizeGroundedEvidence to prove verifier.ts `failsVegCheck` blocks non-veg leaks!
      'veg-blocked-meat': {
        rawBypassMatch: {
          tier: 'confirmed_menu',
          matchedItemName: 'Súp Cua',
          price: '$12.95',
          snippet: 'Real Dungeness crab meat and shredded chicken soup $12.95',
          sourceUrl: 'https://harborcrabchicken.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
          modifierMatch: false,
        },
      },
    },
    expectations: {
      expectedQueryType: 'dish',
      expectedSearchSource: 'live_pipeline',
      expectedWidened: true,
      expectedEffectiveRadiusMiles: 15,
      expectedConfirmedNames: ['Lotus Vegetarian Kitchen'],
      forbiddenPositiveNames: ['Harbor Crab & Chicken House'],
    },
  },
  {
    id: 'se-grounding-website-fallback-and-omission-no-cache-poison',
    category: 'grounding',
    description:
      'Preserves verified website similar_dish fallback when grounding finds no exact XLB, and never caches omitted grounding responses as cuisine_only.',
    request: {
      query: 'xiao long bao',
      ...SAN_MATEO,
      radiusMiles: 8,
    },
    useLocalIndex: false,
    expansion: {
      rawQuery: 'xiao long bao',
      queryType: 'dish',
      canonicalName: 'Xiao Long Bao',
      variants: ['xiao long bao', 'xiaolongbao', 'xlb', 'soup dumplings', '小笼包'],
      modifiers: [],
      inferredCuisine: 'Chinese',
      relatedCousins: ['sheng jian bao'],
      openLateRequested: false,
      searchQueries: ['xiao long bao', 'shanghai dumplings'],
    },
    liveCandidates: [
      makeCandidate({
        placeId: 'xlb-site-fallback',
        name: 'Shanghai Bun Corner',
        distanceMiles: 1.9,
        websiteUri: 'https://shanghaibuncorner.example.com/menu',
      }),
      makeCandidate({
        placeId: 'xlb-omitted-then-ok',
        name: 'Steam Basket Dumpling House',
        distanceMiles: 2.3,
      }),
    ],
    websiteMenus: {
      'https://shanghaibuncorner.example.com/menu': {
        text: 'DUMPLINGS\nSheng Jian Bao (Pan-Fried Pork Buns) — $13.50\nScallion Pancake — $7.50',
        sourceUrl: 'https://shanghaibuncorner.example.com/menu',
        sourceLabel: 'Official Menu',
      },
    },
    groundingByPlaceId: {
      'xlb-site-fallback': {
        rawItem: {
          placeId: 'xlb-site-fallback',
          tier: 'cuisine_only',
          matchedItemName: null,
          snippet: null,
        },
        citations: [],
      },
      'xlb-omitted-then-ok': {
        omitFromResponse: true,
      },
    },
    warmRetryGroundingByPlaceId: {
      'xlb-omitted-then-ok': {
        rawItem: {
          placeId: 'xlb-omitted-then-ok',
          tier: 'confirmed_menu',
          matchedItemName: 'Pork Xiao Long Bao (小笼包)',
          price: '$15.95',
          snippet: 'Pork Xiao Long Bao (小笼包) steamed soup dumplings $15.95',
          sourceUrl: 'https://steambasket.example.com/menu',
          sourceLabel: 'Official Menu',
          sourceType: 'official_menu',
        },
        citations: [{ url: 'https://steambasket.example.com/menu', title: 'Steam Basket Menu' }],
      },
    },
    expectations: {
      expectedQueryType: 'dish',
      expectedSearchSource: 'live_pipeline',
      expectedWidened: true,
      expectedEffectiveRadiusMiles: 15,
      expectedConfirmedNames: [],
      expectedSimilarNames: ['Shanghai Bun Corner'],
      expectedWarmRetryConfirmedNames: ['Steam Basket Dumpling House'],
    },
  },
];
