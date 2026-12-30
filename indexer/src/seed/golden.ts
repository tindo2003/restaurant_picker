import type { HostSourceType, WebsiteSource } from '../types.js';

export interface GoldenSeedRestaurant {
  external_id: string;
  name: string;
  address: string;
  city: string;
  postal_code: string;
  lat: number;
  lng: number;
  phone?: string;
  website_url: string | null;
  website_source?: WebsiteSource;
  source_type?: HostSourceType;
  golden_note: string;
}

/**
 * 18 San Jose edge-case benchmark restaurants spanning all 4 pilot ZIP groups:
 * - The 5 explicit edge cases from the pilot plan
 * - 13 diverse real San Jose spots testing Toast/Square/Menufy/Clover/Wix,
 *   multi-page PDFs, CJK menus, Taiwanese dessert/boba, and URL resolution.
 */
export const GOLDEN_SEED_RESTAURANTS: GoldenSeedRestaurant[] = [
  // --- 5 Named Plan Edge Cases (Little Saigon / 95122) ---
  {
    external_id: 'golden-bui-vien',
    name: 'Bui Vien',
    address: '969 Story Rd Ste 6048',
    city: 'SAN JOSE',
    postal_code: '95122',
    lat: 37.3316,
    lng: -121.8568,
    website_url: 'https://eatbuivien.com/order',
    website_source: 'golden_seed',
    source_type: 'official_site',
    golden_note: 'Plan edge case: Menufy JS ordering SPA (Tier 2 Playwright + JSON)',
  },
  {
    external_id: 'golden-oc-cay-dua',
    name: 'Oc Cay Dua',
    address: '1698 Story Rd',
    city: 'SAN JOSE',
    postal_code: '95122',
    lat: 37.3358,
    lng: -121.8384,
    website_url: 'https://occayduasjc.com/Menu',
    website_source: 'golden_seed',
    source_type: 'official_site',
    golden_note: 'Plan edge case: large multi-page >4.5MB PDF menu (Tier 3 pdftoppm + Vision OCR)',
  },
  {
    external_id: 'golden-banh-cuon-tay-ho',
    name: 'Banh Cuon Tay Ho',
    address: '2895 Senter Rd Ste 110',
    city: 'SAN JOSE',
    postal_code: '95111',
    lat: 37.3005,
    lng: -121.8398,
    website_url: 'https://banhcuontay.com/menu/',
    website_source: 'golden_seed',
    source_type: 'official_site',
    golden_note: 'Plan edge case: Vietnamese diacritics & sub-page menu',
  },
  {
    external_id: 'golden-com-tam-thien-huong',
    name: 'Com Tam Thien Huong',
    address: '1111 Story Rd Ste 1086',
    city: 'SAN JOSE',
    postal_code: '95122',
    lat: 37.3324,
    lng: -121.8551,
    website_url: 'https://comtamthienhuong.net',
    website_source: 'golden_seed',
    source_type: 'official_site',
    golden_note: 'Plan edge case: CDN PDF + food-menu vs drink-menu + press-link noise',
  },
  {
    external_id: 'golden-nam-giao-kitchen',
    name: 'Nam Giao Kitchen',
    address: '979 Story Rd Unit 7020',
    city: 'SAN JOSE',
    postal_code: '95122',
    lat: 37.3318,
    lng: -121.8565,
    website_url: null,
    golden_note: 'Plan edge case: scanned image menu / missing official website URL resolution',
  },

  // --- Additional 95122 Vietnamese / Little Saigon ---
  {
    external_id: 'golden-pho-ha-noi-story',
    name: 'Pho Ha Noi',
    address: '969 Story Rd Ste 6048',
    city: 'SAN JOSE',
    postal_code: '95122',
    lat: 37.3316,
    lng: -121.8568,
    website_url: null,
    golden_note: 'Little Saigon flagship Vietnamese noodle house (URL resolver + ordering platform)',
  },
  {
    external_id: 'golden-bun-bo-hue-an-nam',
    name: 'Bun Bo Hue An Nam',
    address: '740 Story Rd Ste 3',
    city: 'SAN JOSE',
    postal_code: '95122',
    lat: 37.3302,
    lng: -121.8609,
    website_url: null,
    golden_note: 'Little Saigon regional specialty / potential missing-website or image menu',
  },

  // --- 95112 / 95113 Downtown San Jose (Toast / Square / Clover / modern HTML) ---
  {
    external_id: 'golden-la-victoria-taqueria',
    name: 'La Victoria Taqueria',
    address: '140 E San Carlos St',
    city: 'SAN JOSE',
    postal_code: '95112',
    lat: 37.3318,
    lng: -121.8842,
    website_url: null,
    golden_note: 'Downtown SJ Mexican classic (HTML/ordering menu + modifiers)',
  },
  {
    external_id: 'golden-back-a-yard-sj',
    name: 'Back A Yard Caribbean Grill',
    address: '80 N Market St',
    city: 'SAN JOSE',
    postal_code: '95113',
    lat: 37.3367,
    lng: -121.8935,
    website_url: null,
    golden_note: 'Downtown SJ Caribbean (off-domain ordering link test)',
  },
  {
    external_id: 'golden-olla-cocina',
    name: 'Olla Cocina',
    address: '17 N San Pedro St',
    city: 'SAN JOSE',
    postal_code: '95110',
    lat: 37.3358,
    lng: -121.8942,
    website_url: null,
    golden_note: 'San Pedro Square modern HTML/PDF multi-menu (lunch/dinner/brunch overlap)',
  },
  {
    external_id: 'golden-jackies-place',
    name: "Jackie's Place",
    address: '840 N 1st St',
    city: 'SAN JOSE',
    postal_code: '95112',
    lat: 37.3506,
    lng: -121.9012,
    website_url: null,
    golden_note: 'Downtown SJ soul food (Toast/Square/Clover SPA test)',
  },
  {
    external_id: 'golden-good-karma',
    name: 'Good Karma Artisan Ales & Cafe',
    address: '37 S 1st St',
    city: 'SAN JOSE',
    postal_code: '95113',
    lat: 37.3355,
    lng: -121.8898,
    website_url: null,
    golden_note: 'Downtown SJ vegan cafe + beer list (alcohol penalty vs food keep test)',
  },

  // --- 95128 West SJ / Santana Row / Stevens Creek (Wix / Squarespace / PDF) ---
  {
    external_id: 'golden-falafels-drive-in',
    name: "Falafel's Drive-In",
    address: '2301 Stevens Creek Blvd',
    city: 'SAN JOSE',
    postal_code: '95128',
    lat: 37.3237,
    lng: -121.9351,
    website_url: null,
    golden_note: 'West SJ iconic static HTML/PDF menu',
  },
  {
    external_id: 'golden-straits-santana-row',
    name: 'Straits Restaurant',
    address: '333 Santana Row Ste 1100',
    city: 'SAN JOSE',
    postal_code: '95128',
    lat: 37.3209,
    lng: -121.9479,
    website_url: null,
    golden_note: 'Santana Row Singaporean multi-page menu + cocktail/wine filtering',
  },
  {
    external_id: 'golden-bills-cafe-the-alameda',
    name: "Bill's Cafe",
    address: '302 N Bascom Ave',
    city: 'SAN JOSE',
    postal_code: '95128',
    lat: 37.3304,
    lng: -121.9317,
    website_url: null,
    golden_note: 'West SJ large breakfast/lunch menu with size/side variants',
  },

  // --- 95129 Westgate / Saratoga Ave (CJK Chinese / Taiwanese / Japanese / Korean / Dessert) ---
  {
    external_id: 'golden-taiwan-porridge-kingdom',
    name: 'Taiwan Porridge Kingdom',
    address: '1095 S De Anza Blvd',
    city: 'SAN JOSE',
    postal_code: '95129',
    lat: 37.3056,
    lng: -122.0324,
    website_url: null,
    golden_note: '95129 Taiwanese CJK menu (stinky tofu / CJK bigram FTS5 test)',
  },
  {
    external_id: 'golden-dan-izakaya',
    name: 'Dan Izakaya Restaurant',
    address: '1306 Saratoga Ave',
    city: 'SAN JOSE',
    postal_code: '95129',
    lat: 37.3001,
    lng: -121.9774,
    website_url: null,
    golden_note: '95129 Japanese izakaya (sake/drink vs food menu + Japanese script)',
  },
  {
    external_id: 'golden-meet-fresh-sj',
    name: 'Meet Fresh',
    address: '1080 Saratoga Ave Ste 8',
    city: 'SAN JOSE',
    postal_code: '95129',
    lat: 37.3055,
    lng: -121.9777,
    website_url: null,
    golden_note: '95129 Taiwanese dessert/boba/taro balls (dessert/tea keep policy test)',
  },
];
