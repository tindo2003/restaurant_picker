import { evaluateOpeningHours } from '../../../shared/hours.js';
import type {
  DishEvidence,
  DishExpansion,
  PriceLevel,
  VerifiedRestaurant,
} from '../../../shared/types.js';
import { classifyCardLink } from '../../../shared/cardLinks.js';
import {
  detectVegetarianContext,
  evaluateDietaryMismatch,
  queryRequestsVegetarianOrVegan,
} from '../utils/dietaryContext.js';
import { haversineMiles } from '../utils/geo.js';
import { normalizeText } from '../utils/text.js';

interface MockEntry {
  placeId: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  rating: number;
  ratingCount: number;
  priceLevel: PriceLevel;
  todayHours: string;
  websiteUri: string | null;
  googleMapsUri: string;
  cuisineLabel: string;
  cuisines: string[];
  dishes: Record<string, Omit<DishEvidence, 'verifiedAt' | 'fromCache'>>;
}

const MOCK_PLACES: MockEntry[] = [
  // === South Bay (San Jose / Santa Clara / Milpitas / Sunnyvale) ===
  {
    placeId: 'mock-sj-phoha-story',
    name: 'Phở Hà Nội — Story Rd',
    address: '969 Story Rd Ste 6048, San Jose, CA 95122',
    city: 'San Jose',
    lat: 37.3316,
    lng: -121.8565,
    rating: 4.5,
    ratingCount: 1842,
    priceLevel: '$$',
    todayHours: '9:00 AM – 9:30 PM',
    websiteUri: 'https://phohanoisj.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Pho+Ha+Noi+Story+Rd+San+Jose',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua Măng Tây (Crab & Asparagus Soup)',
        price: '$12.95',
        snippet:
          'Appetizers #A14 — Súp Cua Măng Tây: rich crab meat & white asparagus soup with quail egg and shiitake mushrooms ($12.95).',
        sourceUrl: 'https://phohanoisj.example.com/menu#appetizers',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
      'bun bo hue': {
        tier: 'confirmed_menu',
        matchedItemName: 'Bún Bò Huế Đặc Biệt',
        price: '$17.50',
        snippet:
          'Spicy Hue-style lemongrass beef shank, pork hock & Vietnamese ham noodle soup ($17.50).',
        sourceUrl: 'https://phohanoisj.example.com/menu#noodles',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
    },
  },
  {
    placeId: 'mock-sj-hue-restaurant',
    name: 'Huế Restaurant',
    address: '3005 Silver Creek Rd #138, San Jose, CA 95121',
    city: 'San Jose',
    lat: 37.3118,
    lng: -121.8124,
    rating: 4.4,
    ratingCount: 912,
    priceLevel: '$$',
    todayHours: '10:00 AM – 8:30 PM',
    websiteUri: 'https://huerestaurantsj.example.com/menu.pdf',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Hue+Restaurant+Silver+Creek+San+Jose',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua Trứng Cút (Crab & Quail Egg Soup)',
        price: '$11.50',
        snippet:
          'Extracted from scanned menu PDF: "12. Súp Cua Trứng Cút — Crab Meat Soup w/ Quail Eggs & Shredded Chicken $11.50".',
        sourceUrl: 'https://huerestaurantsj.example.com/menu.pdf',
        sourceLabel: 'Menu (PDF)',
        sourceType: 'ocr_menu',
        modifierMatch: true,
      },
      'bun bo hue': {
        tier: 'confirmed_menu',
        matchedItemName: 'Bún Bò Huế Chả Cua',
        price: '$16.95',
        snippet: 'Signature spicy Hue beef noodle soup topped with house crab cake ($16.95).',
        sourceUrl: 'https://huerestaurantsj.example.com/menu.pdf',
        sourceLabel: 'Menu (PDF)',
        sourceType: 'ocr_menu',
        modifierMatch: true,
      },
    },
  },
  {
    placeId: 'mock-sj-banh-cuon-ong-ta',
    name: 'Quán Ăn Vặt Sài Gòn (Saigon Street Eats)',
    address: '1715 Lundy Ave, San Jose, CA 95131',
    city: 'San Jose',
    lat: 37.3886,
    lng: -121.8832,
    rating: 4.6,
    ratingCount: 438,
    priceLevel: '$',
    todayHours: '11:00 AM – 10:30 PM',
    websiteUri: null,
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=1715+Lundy+Ave+San+Jose',
    cuisineLabel: 'Vietnamese Street Food',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'mentioned',
        matchedItemName: 'Súp Cua Óc Heo / Trứng Bắc Thảo',
        price: '$10.00',
        snippet:
          '"Best Saigon-style súp cua in North San Jose — ask for century egg & quail egg on top, thick broth with real lump crab." (r/SanJose)',
        sourceUrl: 'https://www.reddit.com/r/SanJose/',
        sourceLabel: 'Reddit',
        sourceType: 'reddit',
        modifierMatch: true,
      },
      'banh cuon': {
        tier: 'confirmed_menu',
        matchedItemName: 'Bánh Cuốn Thịt Nướng',
        price: '$13.50',
        snippet: 'Fresh steamed rice rolls filled with minced pork & wood ear mushrooms.',
        sourceUrl: 'https://saigonstreeteats.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-milpitas-bun-bo-hue-an-nam',
    name: 'Bún Bò Huế An Nam — Milpitas',
    address: '1535 Landess Ave, Milpitas, CA 95035',
    city: 'Milpitas',
    lat: 37.4162,
    lng: -121.8828,
    rating: 4.3,
    ratingCount: 1120,
    priceLevel: '$$',
    todayHours: '9:30 AM – 9:00 PM',
    websiteUri: 'https://bbhannam.example.com/order',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Bun+Bo+Hue+An+Nam+Milpitas',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'mentioned',
        matchedItemName: 'Súp Cua (Weekend Special)',
        price: '$11.95',
        snippet:
          '"They usually have Súp Cua on the weekend specials board near the register — super comforting when it rains." (Google Review)',
        sourceUrl: null,
        sourceLabel: null,
        sourceType: 'google_review',
        modifierMatch: false,
      },
      'bun bo hue': {
        tier: 'confirmed_menu',
        matchedItemName: 'Bún Bò Huế Đặc Biệt (Large)',
        price: '$16.50',
        snippet: 'House specialty spicy beef noodle soup with brisket, tendon, and pork blood.',
        sourceUrl: 'https://bbhannam.example.com/order',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
    },
  },
  {
    placeId: 'mock-milpitas-saigon-seafood',
    name: 'Saigon Seafood Harbor',
    address: '1855 N Milpitas Blvd, Milpitas, CA 95035',
    city: 'Milpitas',
    lat: 37.4545,
    lng: -121.9114,
    rating: 4.2,
    ratingCount: 1650,
    priceLevel: '$$$',
    todayHours: '10:30 AM – 9:30 PM',
    websiteUri: 'https://saigonseafood.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Saigon+Seafood+Harbor+Milpitas',
    cuisineLabel: 'Cantonese & Viet-Chinese Seafood',
    cuisines: ['chinese', 'cantonese', 'vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'similar_dish',
        matchedItemName: 'Crab Meat & Sweet Corn Soup (蟹肉粟米羹)',
        price: '$18.00',
        snippet:
          'Cantonese-style crab meat & sweet corn soup (family bowl). Close cousin to Vietnamese súp cua.',
        sourceUrl: 'https://saigonseafood.example.com/menu#soups',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-sc-com-tam-thien-huong',
    name: 'Cơm Tấm Thiên Hương — Santa Clara',
    address: '2855 El Camino Real, Santa Clara, CA 95051',
    city: 'Santa Clara',
    lat: 37.3526,
    lng: -121.9774,
    rating: 4.4,
    ratingCount: 790,
    priceLevel: '$$',
    todayHours: '10:00 AM – 9:00 PM',
    websiteUri: 'https://comtamth.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=2855+El+Camino+Real+Santa+Clara',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'confirmed_menu',
        matchedItemName: 'Crab & Asparagus Soup (Súp Cua Măng Tây)',
        price: '$13.25',
        snippet:
          'Listed on online Toast menu under Starters: "Crab & Asparagus Soup (Súp Cua Măng Tây) — $13.25".',
        sourceUrl: 'https://comtamth.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-sj-pho-kim-long',
    name: 'Phở Kim Long',
    address: '2082 N Capitol Ave, San Jose, CA 95132',
    city: 'San Jose',
    lat: 37.4052,
    lng: -121.8685,
    rating: 4.3,
    ratingCount: 1540,
    priceLevel: '$',
    todayHours: '9:00 AM – 8:00 PM',
    websiteUri: null,
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Pho+Kim+Long+San+Jose',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {},
  },
  {
    placeId: 'mock-sunnyvale-pho-nam',
    name: 'Phở Nam — Sunnyvale',
    address: '895 E El Camino Real, Sunnyvale, CA 94087',
    city: 'Sunnyvale',
    lat: 37.3585,
    lng: -122.0159,
    rating: 4.2,
    ratingCount: 685,
    priceLevel: '$$',
    todayHours: '10:30 AM – 9:00 PM',
    websiteUri: 'https://phonam.example.com',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Pho+Nam+Sunnyvale',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {},
  },
  {
    placeId: 'mock-cupertino-din-tai-fung',
    name: 'Din Tai Fung — Valley Fair',
    address: '2855 Stevens Creek Blvd, Santa Clara, CA 95050',
    city: 'Santa Clara',
    lat: 37.3257,
    lng: -121.9462,
    rating: 4.6,
    ratingCount: 5420,
    priceLevel: '$$$',
    todayHours: '11:00 AM – 9:30 PM',
    websiteUri: 'https://dintaifungusa.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Din+Tai+Fung+Santa+Clara',
    cuisineLabel: 'Taiwanese Restaurant',
    cuisines: ['taiwanese', 'chinese'],
    dishes: {
      'xiao long bao': {
        tier: 'confirmed_menu',
        matchedItemName: 'Kurobuta Pork Xiao Long Bao (10 pcs)',
        price: '$17.50',
        snippet: 'Signature 18-fold soup dumplings steamed to order with rich pork broth ($17.50).',
        sourceUrl: 'https://dintaifungusa.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-mtv-khao-kang',
    name: 'Amarin Thai — Mountain View',
    address: '174 Castro St, Mountain View, CA 94041',
    city: 'Mountain View',
    lat: 37.3935,
    lng: -122.0789,
    rating: 4.4,
    ratingCount: 1120,
    priceLevel: '$$',
    todayHours: '11:00 AM – 9:30 PM',
    websiteUri: 'https://amarinthai.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=174+Castro+St+Mountain+View',
    cuisineLabel: 'Thai Restaurant',
    cuisines: ['thai'],
    dishes: {
      'khao soi': {
        tier: 'confirmed_menu',
        matchedItemName: 'Chiang Mai Khao Soi (Chicken Curry Noodles)',
        price: '$18.95',
        snippet:
          'Northern Thai yellow coconut curry egg noodles topped with crispy fried noodles, pickled mustard greens & shallots ($18.95).',
        sourceUrl: 'https://amarinthai.example.com/menu#noodles',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
    },
  },
  // === Peninsula & San Francisco & Oakland ===
  {
    placeId: 'mock-san-mateo-saigon-city',
    name: 'Saigon City — San Mateo',
    address: '120 E 4th Ave, San Mateo, CA 94401',
    city: 'San Mateo',
    lat: 37.5642,
    lng: -122.3238,
    rating: 4.3,
    ratingCount: 530,
    priceLevel: '$$',
    todayHours: '11:00 AM – 9:00 PM',
    websiteUri: 'https://saigoncitysm.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=San+Mateo+CA+Vietnamese',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua Măng Tây (Crab Asparagus Soup)',
        price: '$14.50',
        snippet: 'Starters: Súp Cua Măng Tây — shredded Dungeness crab & tender asparagus soup ($14.50).',
        sourceUrl: 'https://saigoncitysm.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-sf-ppq-dungeness',
    name: 'PPQ Dungeness Island — Outer Sunset',
    address: '2332 Clement St, San Francisco, CA 94121',
    city: 'San Francisco',
    lat: 37.7824,
    lng: -122.4844,
    rating: 4.4,
    ratingCount: 2450,
    priceLevel: '$$$',
    todayHours: '4:30 PM – 9:30 PM',
    websiteUri: 'https://ppqdungeness.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=PPQ+Dungeness+Island+San+Francisco',
    cuisineLabel: 'Vietnamese Seafood Restaurant',
    cuisines: ['vietnamese', 'seafood'],
    dishes: {
      'sup cua': {
        tier: 'confirmed_menu',
        matchedItemName: 'Crab & Asparagus Soup (Súp Cua Măng Tây)',
        price: '$15.95',
        snippet: 'Soups: Dungeness crab meat and white asparagus soup, individual or family pot ($15.95).',
        sourceUrl: 'https://ppqdungeness.example.com/menu#soups',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-sf-thanh-long',
    name: 'Thanh Long — Outer Sunset',
    address: '4101 Judah St, San Francisco, CA 94122',
    city: 'San Francisco',
    lat: 37.7602,
    lng: -122.506,
    rating: 4.5,
    ratingCount: 3180,
    priceLevel: '$$$',
    todayHours: '5:00 PM – 9:30 PM',
    websiteUri: 'https://thanhlongsf.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Thanh+Long+San+Francisco',
    cuisineLabel: 'Vietnamese Seafood Restaurant',
    cuisines: ['vietnamese', 'seafood'],
    dishes: {
      'sup cua': {
        tier: 'confirmed_menu',
        matchedItemName: 'Crab & Asparagus Soup',
        price: '$16.00',
        snippet: 'Classic Vietnamese crab and asparagus soup starter ($16.00).',
        sourceUrl: 'https://thanhlongsf.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-sf-tu-lan',
    name: 'Bếp Việt — Tenderloin / Little Saigon',
    address: '712 Larkin St, San Francisco, CA 94109',
    city: 'San Francisco',
    lat: 37.7844,
    lng: -122.4182,
    rating: 4.5,
    ratingCount: 640,
    priceLevel: '$$',
    todayHours: '11:00 AM – 11:00 PM',
    websiteUri: null,
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Little+Saigon+San+Francisco',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'mentioned',
        matchedItemName: 'Súp Cua',
        price: '$12.50',
        snippet:
          '"Surprisingly authentic Súp Cua with quail eggs and cilantro oil — open late in Little Saigon!" (r/FoodSanFrancisco)',
        sourceUrl: 'https://www.reddit.com/r/FoodSanFrancisco/',
        sourceLabel: 'Reddit',
        sourceType: 'reddit',
        modifierMatch: true,
      },
      'bun bo hue': {
        tier: 'confirmed_menu',
        matchedItemName: 'Bún Bò Huế',
        price: '$17.95',
        snippet: 'Rich spicy lemongrass beef noodle soup served until 11 PM.',
        sourceUrl: 'https://bepvietsf.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
    },
  },
  {
    placeId: 'mock-oakland-tay-ho',
    name: 'Tây Hồ Oakland Restaurant',
    address: '344 12th St, Oakland, CA 94607',
    city: 'Oakland',
    lat: 37.8017,
    lng: -122.271,
    rating: 4.5,
    ratingCount: 1190,
    priceLevel: '$$',
    todayHours: '11:00 AM – 8:30 PM',
    websiteUri: 'https://tayhooakland.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Tay+Ho+Oakland',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'mentioned',
        matchedItemName: 'Súp Cua Măng Tây',
        price: '$13.50',
        snippet:
          '"Came for bánh cuốn and noticed Súp Cua on their specials — delicate crab broth, not overly thick." (Yelp review)',
        sourceUrl: 'https://www.yelp.com/biz/tay-ho-oakland-restaurant-oakland',
        sourceLabel: 'Yelp',
        sourceType: 'web_review',
        modifierMatch: false,
      },
      'banh cuon': {
        tier: 'confirmed_menu',
        matchedItemName: 'Bánh Cuốn Tây Hồ',
        price: '$15.50',
        snippet: 'House specialty handmade steamed rice rolls with pork, mushroom & cha lua.',
        sourceUrl: 'https://tayhooakland.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-oakland-pho-ao-sen',
    name: 'Phở Ao Sen — Oakland',
    address: '1139 E 12th St, Oakland, CA 94606',
    city: 'Oakland',
    lat: 37.7932,
    lng: -122.2506,
    rating: 4.4,
    ratingCount: 2100,
    priceLevel: '$$',
    todayHours: '10:00 AM – 9:00 PM',
    websiteUri: 'https://phoaosen.example.com/menu',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Pho+Ao+Sen+Oakland',
    cuisineLabel: 'Vietnamese Restaurant',
    cuisines: ['vietnamese'],
    dishes: {
      'sup cua': {
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua Măng Tây (Crab & Asparagus Soup)',
        price: '$13.95',
        snippet: 'Appetizers: Súp Cua Măng Tây — crab meat, egg ribbons, and white asparagus ($13.95).',
        sourceUrl: 'https://phoaosen.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
      'bun bo hue': {
        tier: 'confirmed_menu',
        matchedItemName: 'Bún Bò Huế',
        price: '$17.25',
        snippet: 'Spicy Hue-style beef and pork noodle soup ($17.25).',
        sourceUrl: 'https://phoaosen.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
      },
    },
  },
  {
    placeId: 'mock-sj-tacos-santiaguito',
    name: 'Birrieria Neza — San Jose',
    address: '1420 S King Rd, San Jose, CA 95122',
    city: 'San Jose',
    lat: 37.3391,
    lng: -121.8257,
    rating: 4.7,
    ratingCount: 870,
    priceLevel: '$',
    todayHours: '10:00 AM – 10:00 PM',
    websiteUri: null,
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=S+King+Rd+San+Jose+Birria',
    cuisineLabel: 'Mexican Birrieria',
    cuisines: ['mexican'],
    dishes: {
      'birria tacos': {
        tier: 'confirmed_menu',
        matchedItemName: 'Quesabirria Tacos w/ Consomé (3 pcs)',
        price: '$14.00',
        snippet: 'Crispy red-dipped beef birria tacos with melted Oaxaca cheese & rich consomé ($14.00).',
        sourceUrl: 'https://birrierianeza.example.com/menu',
        sourceLabel: 'Menu',
        sourceType: 'official_menu',
        modifierMatch: true,
      },
    },
  },
];

/**
 * Generates realistic Bay Area mock search results strictly within `radiusMiles`
 * so the full SPA, streaming, filters, Similar Dishes, and 15-mile auto-widening
 * work out of the box with zero API spend.
 */
export function getMockRestaurantsForQuery(params: {
  expansion: DishExpansion;
  lat: number;
  lng: number;
  radiusMiles: number;
  nowMs?: number;
}): VerifiedRestaurant[] {
  const { expansion, lat, lng, radiusMiles } = params;
  const evalNowMs = params.nowMs ?? Date.now();
  if (expansion.queryType === 'non_food') {
    return [];
  }
  const dishKey = normalizeText(expansion.canonicalName);
  const inferredCuisine = normalizeText(expansion.inferredCuisine);
  const queryWantsVeg = queryRequestsVegetarianOrVegan(
    expansion.rawQuery,
    expansion.modifiers,
  );
  const isVibe = expansion.queryType === 'vibe';

  const makeMockCuisineOnlyEvidence = (): DishEvidence => ({
    tier: 'cuisine_only',
    matchedItemName: null,
    price: null,
    snippet: null,
    sourceUrl: null,
    sourceLabel: null,
    sourceType: 'none',
    modifierMatch: false,
    verifiedAt: Date.now(),
    fromCache: false,
  });

  const guardMockDishEvidence = (
    placeName: string,
    dish: Omit<DishEvidence, 'verifiedAt' | 'fromCache'>,
  ): DishEvidence => {
    const dietary = evaluateDietaryMismatch({
      rawQuery: expansion.rawQuery,
      canonicalQueryName: expansion.canonicalName,
      queryVariants: expansion.variants,
      modifiers: expansion.modifiers,
      isVibe,
      candidate: {
        dishName: dish.matchedItemName,
        description: dish.snippet,
        restaurantName: placeName,
      },
    });
    if (
      dietary.alignment === 'non_veg_for_veg_query' ||
      (dietary.queryWantsVegetarian && !dietary.candidateContext.isVegetarian)
    ) {
      return makeMockCuisineOnlyEvidence();
    }
    const tier =
      dietary.alignment === 'veg_substitute_for_meat_query' &&
      (dish.tier === 'confirmed_menu' || dish.tier === 'mentioned')
        ? 'similar_dish'
        : dish.tier;
    return {
      ...dish,
      tier,
      modifierMatch:
        dish.modifierMatch || dietary.alignment === 'veg_match_for_veg_query',
      isVegetarian: dietary.candidateContext.isVegetarian,
      verifiedAt: Date.now(),
      fromCache: false,
    };
  };

  const results: VerifiedRestaurant[] = [];

  for (const place of MOCK_PLACES) {
    const distanceMiles = haversineMiles(lat, lng, place.lat, place.lng);
    if (distanceMiles > radiusMiles) continue;

    const evaluatedHours = evaluateOpeningHours({
      fallbackTodayHours: place.todayHours,
      lat: place.lat,
      lng: place.lng,
      nowMs: evalNowMs,
    });

    if (expansion.queryType === 'cuisine') {
      if (!place.cuisines.includes(inferredCuisine) && inferredCuisine !== 'restaurant') {
        continue;
      }
      const isVegPlace = detectVegetarianContext({
        restaurantName: place.name,
      }).isVegetarianRestaurant;
      const resolvedWebsite = classifyCardLink(place.websiteUri, {
        googleMapsUri: place.googleMapsUri,
      });
      results.push({
        placeId: place.placeId,
        name: place.name,
        address: place.address,
        city: place.city,
        lat: place.lat,
        lng: place.lng,
        distanceMiles,
        rating: place.rating,
        ratingCount: place.ratingCount,
        priceLevel: place.priceLevel,
        isOpenNow: evaluatedHours.isOpenNow,
        todayHours: evaluatedHours.todayHours,
        websiteUri: place.websiteUri,
        googleMapsUri: place.googleMapsUri,
        cuisineLabel: place.cuisineLabel,
        placesHydrated: true,
        evidence:
          queryWantsVeg && !isVegPlace
            ? makeMockCuisineOnlyEvidence()
            : {
                tier: 'confirmed_menu',
                matchedItemName: `${queryWantsVeg ? 'Vegetarian ' : ''}${expansion.canonicalName} Cuisine`,
                price: null,
                snippet: `Nearby ${place.cuisineLabel} within ${distanceMiles} mi.`,
                sourceUrl: resolvedWebsite?.url ?? null,
                sourceLabel: resolvedWebsite?.label ?? null,
                sourceType: 'official_menu',
                modifierMatch: queryWantsVeg && isVegPlace,
                verifiedAt: Date.now(),
                fromCache: false,
              },
      });
      continue;
    }

    // Vibe or multi-dish query: match any dish on the restaurant's mock menu matching selectedDishes/variants
    if (
      expansion.queryType === 'vibe' ||
      (expansion.selectedDishes && expansion.selectedDishes.length > 1)
    ) {
      const targetTokens = new Set(
        [
          ...expansion.variants,
          ...(expansion.suggestedDishes ?? []),
          ...(expansion.selectedDishes ?? []),
        ].map((v) => normalizeText(v)),
      );

      let matchedEntry: DishEvidence | null = null;
      for (const [mockDishKey, evidence] of Object.entries(place.dishes)) {
        if (
          evidence.tier === 'similar_dish' ||
          evidence.tier === 'cuisine_only'
        ) {
          continue;
        }
        const normItem = normalizeText(evidence.matchedItemName ?? '');
        const normSnippet = normalizeText(evidence.snippet ?? '');
        const matchesKey = targetTokens.has(mockDishKey);
        const matchesText = Array.from(targetTokens).some(
          (tok) =>
            tok.length >= 4 &&
            (normItem.includes(tok) || normSnippet.includes(tok)),
        );
        if (matchesKey || matchesText) {
          const guarded = guardMockDishEvidence(place.name, evidence);
          if (guarded.tier !== 'cuisine_only') {
            matchedEntry = guarded;
            break;
          }
        }
      }

      if (matchedEntry) {
        results.push({
          placeId: place.placeId,
          name: place.name,
          address: place.address,
          city: place.city,
          lat: place.lat,
          lng: place.lng,
          distanceMiles,
          rating: place.rating,
          ratingCount: place.ratingCount,
          priceLevel: place.priceLevel,
          isOpenNow: evaluatedHours.isOpenNow,
          todayHours: evaluatedHours.todayHours,
          websiteUri: place.websiteUri,
          googleMapsUri: place.googleMapsUri,
          cuisineLabel: place.cuisineLabel,
          placesHydrated: true,
          evidence: matchedEntry,
        });
      }
      continue;
    }

    // Exact dish search: check exact mock dish record first
    const dishMatch = place.dishes[dishKey];
    if (dishMatch) {
      const guarded = guardMockDishEvidence(place.name, dishMatch);
      results.push({
        placeId: place.placeId,
        name: place.name,
        address: place.address,
        city: place.city,
        lat: place.lat,
        lng: place.lng,
        distanceMiles,
        rating: place.rating,
        ratingCount: place.ratingCount,
        priceLevel: place.priceLevel,
        isOpenNow: evaluatedHours.isOpenNow,
        todayHours: evaluatedHours.todayHours,
        websiteUri: place.websiteUri,
        googleMapsUri: place.googleMapsUri,
        cuisineLabel: place.cuisineLabel,
        placesHydrated: true,
        evidence: guarded,
      });
    } else if (place.cuisines.includes(inferredCuisine)) {
      results.push({
        placeId: place.placeId,
        name: place.name,
        address: place.address,
        city: place.city,
        lat: place.lat,
        lng: place.lng,
        distanceMiles,
        rating: place.rating,
        ratingCount: place.ratingCount,
        priceLevel: place.priceLevel,
        isOpenNow: evaluatedHours.isOpenNow,
        todayHours: evaluatedHours.todayHours,
        websiteUri: place.websiteUri,
        googleMapsUri: place.googleMapsUri,
        cuisineLabel: place.cuisineLabel,
        placesHydrated: true,
        evidence: makeMockCuisineOnlyEvidence(),
      });
    }
  }

  // Sort: confirmed_menu -> mentioned -> similar_dish -> cuisine_only, then distance
  const tierOrder = {
    confirmed_menu: 0,
    mentioned: 1,
    similar_dish: 2,
    cuisine_only: 3,
  };

  return results.sort((a, b) => {
    const t = tierOrder[a.evidence.tier] - tierOrder[b.evidence.tier];
    if (t !== 0) return t;
    return a.distanceMiles - b.distanceMiles;
  });
}
