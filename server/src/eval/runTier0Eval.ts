import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { DishCacheDb } from '../db/cache.js';
import {
  computeL2NormInt8,
  LocalMenuIndex,
  type LocalMatchedRestaurant,
  type LocalMenuIndexOptions,
  type LocalSearchResult,
  type StageBClassifyParams,
  type StageBClassifyResult,
  type StageBVerdict,
} from '../services/localMenuIndex.js';
import { normalizeText } from '../utils/text.js';
import {
  TIER0_EVAL_CASES,
  type Tier0EvalCase,
  type Tier0QueryCategory,
} from './tier0Dataset.js';

interface TrapHit {
  restaurant: string;
  dish: string;
  trap: string;
}

interface Tier0CaseEvalResult {
  caseId: string;
  query: string;
  category: Tier0QueryCategory;
  locationLabel: string;
  radiusMiles: number;
  confirmedCount: number;
  similarCount: number;
  falsePositiveHits: TrapHit[];
  falsePositiveRatePct: number;
  expectedSignalHit: boolean;
  matchedSignals: string[];
  expectedRestaurantHits: string[];
  coldLatencyMs: number;
  warmLatencyMs: number;
  coldStageBUsed: boolean;
  warmStageBUsed: boolean;
  coldUsedBedrock: boolean;
  warmUsedBedrock: boolean;
  coldStageBCacheHits: number;
  warmStageBCacheHits: number;
  hydeCacheHitWarm: boolean;
  sampleConfirmed: Array<{ restaurant: string; dishes: string[]; distanceMiles: number }>;
  sampleSimilar: Array<{ restaurant: string; dishes: string[]; distanceMiles: number }>;
}

interface Tier0AggregateSummary {
  mode: 'fixture' | 'db';
  dbPath: string;
  totalCases: number;
  casesByCategory: Record<Tier0QueryCategory, number>;
  totalConfirmedRestaurants: number;
  totalSimilarRestaurants: number;
  casesWithConfirmed: number;
  casesWithSimilar: number;
  totalConfirmedTrapHits: number;
  confirmedFalsePositiveRatePct: number;
  zeroTrapCasesPct: number;
  expectedSignalRecallPct: number;
  coldLatencyAvgMs: number;
  coldLatencyP50Ms: number;
  coldLatencyP95Ms: number;
  warmLatencyAvgMs: number;
  warmLatencyP50Ms: number;
  warmLatencyP95Ms: number;
  coldBedrockQueries: number;
  warmBedrockQueries: number;
  warmStageBCacheHitsTotal: number;
  warmStageBCacheHitRatePct: number;
}

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CJK_RUN_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

function foldVietnameseD(input: string): string {
  return input.replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

function tokenizeCjkBigrams(input: string): string {
  const runs = input.match(CJK_RUN_REGEX);
  if (!runs || runs.length === 0) return '';
  const tokens: string[] = [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      tokens.push(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.push(chars[i] + chars[i + 1]);
      }
    }
  }
  return Array.from(new Set(tokens)).join(' ');
}

function matchesSignalOrTrap(haystackRaw: string, needleRaw: string): boolean {
  if (!needleRaw.trim()) return false;
  if (CJK_REGEX.test(needleRaw)) {
    return haystackRaw.includes(needleRaw);
  }
  const normHay = normalizeText(haystackRaw);
  const normNeedle = normalizeText(needleRaw);
  if (!normHay || !normNeedle) return false;
  const escaped = normNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, 'i');
  return rx.test(normHay);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100;
}

function getMatchTier(r: LocalMatchedRestaurant): 'confirmed_menu' | 'similar_dish' {
  return r.matchTier ?? 'confirmed_menu';
}

// ============================================================================
// Synthetic Fixture Builder (for offline `--fixture` smoke-testing)
// ============================================================================

// 16 semantic dimensions for deterministic Int8 fixture embeddings:
// 0: crab_soup, 1: viet_noodle, 2: viet_cake, 3: dumpling,
// 4: mexican, 5: sichuan_tofu, 6: thai_curry, 7: stinky_fermented,
// 8: chicken_rice, 9: pho_comfort_broth, 10: crispy_street, 11: icy_tropical_dessert,
// 12: spicy, 13: seafood, 14: noodle_general, 15: soup_general
const EMB_DIMS = 16;

function makeVec(weights: Partial<Record<number, number>>): number[] {
  const v = new Array<number>(EMB_DIMS).fill(0);
  for (const [idxStr, val] of Object.entries(weights)) {
    const idx = Number(idxStr);
    if (idx >= 0 && idx < EMB_DIMS && typeof val === 'number') {
      v[idx] = Math.max(-127, Math.min(127, Math.round(val)));
    }
  }
  return v;
}

interface FixtureDishSeed {
  raw: string;
  canonical: string;
  native: string | null;
  category: string;
  desc: string;
  price: string;
  cents: number;
  flavors: string[];
  vec: number[];
}

interface FixtureRestaurantSeed {
  name: string;
  address: string;
  city: string;
  zip: string;
  lat: number;
  lng: number;
  phone: string;
  url: string;
  dishes: FixtureDishSeed[];
}

const FIXTURE_RESTAURANTS: FixtureRestaurantSeed[] = [
  {
    name: 'DiLac Vegetarian Cuisine',
    address: '1644 E Capitol Expy',
    city: 'SAN JOSE',
    zip: '95121',
    lat: 37.3135,
    lng: -121.8155,
    phone: '(408) 555-0101',
    url: 'https://dilac.example.com/menu',
    dishes: [
      {
        raw: 'Súp Măng Cua (Crab & Asparagus Soup w/ Quail Egg)',
        canonical: 'Súp Cua',
        native: 'Súp Măng Cua',
        category: 'Soups',
        desc: 'Silky thickened crab and asparagus soup topped with quail egg and cilantro',
        price: '$13.95',
        cents: 1395,
        flavors: ['savory', 'comforting', 'brothy'],
        vec: makeVec({ 0: 115, 9: 35, 13: 50, 15: 60 }),
      },
      {
        raw: 'Bánh Bèo Chén',
        canonical: 'Bánh Bèo',
        native: 'Bánh Bèo',
        category: 'Appetizers',
        desc: 'Steamed Hue rice cakes topped with crispy shallots and mung bean',
        price: '$10.50',
        cents: 1050,
        flavors: ['savory', 'soft'],
        vec: makeVec({ 2: 115, 10: 25 }),
      },
    ],
  },
  {
    name: 'Cha Ca Long Phung',
    address: '2865 Senter Rd',
    city: 'SAN JOSE',
    zip: '95111',
    lat: 37.3022,
    lng: -121.8521,
    phone: '(408) 555-0102',
    url: 'https://chacalongphung.example.com/menu',
    dishes: [
      {
        raw: 'Súp Cua Trứng Cút',
        canonical: 'Súp Cua',
        native: 'Súp Cua',
        category: 'Appetizers',
        desc: 'Traditional Saigon crab meat soup with quail egg, shredded chicken, and cornstarch broth',
        price: '$11.95',
        cents: 1195,
        flavors: ['savory', 'comforting'],
        vec: makeVec({ 0: 120, 9: 40, 13: 55, 15: 65 }),
      },
      {
        raw: 'Bánh Canh Cua Đặc Biệt',
        canonical: 'Bánh Canh Cua',
        native: 'Bánh Canh Cua',
        category: 'Noodle Soups',
        desc: 'Thick chewy tapioca udon noodles in rich crab broth with pork and shrimp',
        price: '$16.50',
        cents: 1650,
        flavors: ['savory', 'brothy'],
        vec: makeVec({ 0: 55, 1: 105, 13: 50, 14: 60, 15: 55 }),
      },
    ],
  },
  {
    name: 'Harbor Cantonese Seafood',
    address: '1010 E Brokaw Rd',
    city: 'SAN JOSE',
    zip: '95131',
    lat: 37.3765,
    lng: -121.8891,
    phone: '(408) 555-0103',
    url: 'https://harborcantonese.example.com/menu',
    dishes: [
      {
        raw: 'Crab & Sweet Corn Soup',
        canonical: 'Crab and Corn Soup',
        native: '蟹肉粟米羹',
        category: 'Soups',
        desc: 'Cantonese velvet sweet corn egg-drop soup with shredded crab meat',
        price: '$15.00',
        cents: 1500,
        flavors: ['comforting', 'savory'],
        vec: makeVec({ 0: 95, 9: 40, 13: 45, 15: 70 }),
      },
      {
        raw: 'Hainanese Poached Chicken Rice (海南鸡饭)',
        canonical: 'Hainanese Chicken Rice',
        native: '海南鸡饭',
        category: 'Rice Plates',
        desc: 'Silky poached chicken served with ginger-scallion sauce and chicken-fat jasmine rice',
        price: '$16.25',
        cents: 1625,
        flavors: ['savory', 'aromatic'],
        vec: makeVec({ 8: 120 }),
      },
      {
        raw: 'Orange Chicken',
        canonical: 'Orange Chicken',
        native: null,
        category: 'Entrees',
        desc: 'Crispy battered chicken tossed in sweet tangy citrus glaze',
        price: '$15.50',
        cents: 1550,
        flavors: ['sweet', 'crispy'],
        vec: makeVec({ 8: 45, 10: 35 }),
      },
    ],
  },
  {
    name: 'Hue Kitchen & Noodle House',
    address: '969 Story Rd',
    city: 'SAN JOSE',
    zip: '95122',
    lat: 37.3316,
    lng: -121.8568,
    phone: '(408) 555-0104',
    url: 'https://huekitchen.example.com/menu',
    dishes: [
      {
        raw: 'Bún Bò Huế Đặc Biệt',
        canonical: 'Bún Bò Huế',
        native: 'Bún Bò Huế',
        category: 'Noodle Soups',
        desc: 'Spicy Hue lemongrass beef shank and pork hock noodle soup',
        price: '$16.95',
        cents: 1695,
        flavors: ['spicy', 'brothy'],
        vec: makeVec({ 1: 110, 9: 45, 12: 80, 14: 75, 15: 60 }),
      },
      {
        raw: 'Bún Riêu Cua',
        canonical: 'Bún Riêu',
        native: 'Bún Riêu Cua',
        category: 'Noodle Soups',
        desc: 'Tomato crab-paste vermicelli noodle soup with tofu and pork',
        price: '$16.25',
        cents: 1625,
        flavors: ['tangy', 'brothy'],
        vec: makeVec({ 0: 55, 1: 105, 13: 55, 14: 70, 15: 60 }),
      },
      {
        raw: 'Mì Quảng Tôm Thịt',
        canonical: 'Mì Quảng',
        native: 'Mì Quảng',
        category: 'Noodles',
        desc: 'Central Vietnamese turmeric rice noodles with shrimp, pork, peanuts, and sesame rice cracker',
        price: '$16.50',
        cents: 1650,
        flavors: ['savory', 'herbal'],
        vec: makeVec({ 1: 100, 14: 80 }),
      },
      {
        raw: 'Bánh Bèo & Bánh Nậm Platter',
        canonical: 'Bánh Bèo',
        native: 'Bánh Bèo',
        category: 'Appetizers',
        desc: 'Delicate Hue steamed rice cakes with dried shrimp floss and fish sauce',
        price: '$12.50',
        cents: 1250,
        flavors: ['savory'],
        vec: makeVec({ 2: 120 }),
      },
      {
        raw: 'Bánh Xèo Crispy Crepe',
        canonical: 'Bánh Xèo',
        native: 'Bánh Xèo',
        category: 'Street Food',
        desc: 'Sizzling crispy turmeric rice flour crepe filled with shrimp, pork, and bean sprouts',
        price: '$15.95',
        cents: 1595,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 2: 40, 10: 120 }),
      },
    ],
  },
  {
    name: 'Pho Ha Noi San Jose',
    address: '975 Story Rd',
    city: 'SAN JOSE',
    zip: '95122',
    lat: 37.3321,
    lng: -121.8575,
    phone: '(408) 555-0105',
    url: 'https://phohanoi.example.com/menu',
    dishes: [
      {
        raw: 'Phở Tái Nạm Đặc Biệt',
        canonical: 'Phở',
        native: 'Phở Bò',
        category: 'Noodle Soups',
        desc: 'Slow-simmered comforting beef bone broth with fresh rice noodles and rare steak',
        price: '$17.50',
        cents: 1750,
        flavors: ['brothy', 'comforting'],
        vec: makeVec({ 1: 85, 9: 120, 14: 70, 15: 80 }),
      },
      {
        raw: 'Phở Gà Ta',
        canonical: 'Phở Gà',
        native: 'Phở Gà',
        category: 'Noodle Soups',
        desc: 'Warm ginger free-range chicken broth with silky rice noodles',
        price: '$16.50',
        cents: 1650,
        flavors: ['brothy', 'comforting'],
        vec: makeVec({ 1: 80, 9: 118, 14: 65, 15: 80 }),
      },
      {
        raw: 'Bún Đậu Mắm Tôm',
        canonical: 'Bún Đậu Mắm Tôm',
        native: 'Bún Đậu Mắm Tôm',
        category: 'Specialties',
        desc: 'Crispy fried tofu, vermicelli, pork, and pungent fermented shrimp paste dipping sauce',
        price: '$18.95',
        cents: 1895,
        flavors: ['pungent', 'fermented', 'crispy'],
        vec: makeVec({ 7: 110, 10: 45 }),
      },
      {
        raw: 'Bánh Mì Thịt Nướng',
        canonical: 'Bánh Mì',
        native: 'Bánh Mì',
        category: 'Sandwiches',
        desc: 'Crusty Vietnamese baguette with grilled pork and pickled daikon',
        price: '$9.50',
        cents: 950,
        flavors: ['savory', 'crispy'],
        vec: makeVec({ 2: 35, 10: 70 }),
      },
    ],
  },
  {
    name: 'Taqueria La Victoria South Bay',
    address: '140 E San Carlos St',
    city: 'SAN JOSE',
    zip: '95112',
    lat: 37.3324,
    lng: -121.8842,
    phone: '(408) 555-0106',
    url: 'https://lavic.example.com/menu',
    dishes: [
      {
        raw: 'Tacos Al Pastor (3 pcs)',
        canonical: 'Tacos Al Pastor',
        native: 'Tacos al Pastor',
        category: 'Tacos',
        desc: 'Spit-roasted achiote marinated pork with charred pineapple, cilantro, and onion on corn tortillas',
        price: '$12.50',
        cents: 1250,
        flavors: ['savory', 'smoky'],
        vec: makeVec({ 4: 120, 10: 65 }),
      },
      {
        raw: 'Quesadilla Cuatro Quesos',
        canonical: 'Cuatro Quesos Quesadilla',
        native: 'Quesadilla Cuatro Quesos',
        category: 'Quesadillas',
        desc: 'Four-cheese melted flour tortilla quesadilla',
        price: '$11.00',
        cents: 1100,
        flavors: ['cheesy', 'rich'],
        vec: makeVec({ 4: 75 }),
      },
      {
        raw: 'Chicken Sopes',
        canonical: 'Sopes',
        native: 'Sopes',
        category: 'Antojitos',
        desc: 'Thick fried masa cakes topped with shredded chicken, beans, and crema',
        price: '$11.95',
        cents: 1195,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 4: 80, 10: 90 }),
      },
      {
        raw: 'Cheese Enchilada Plate',
        canonical: 'Enchilada',
        native: 'Enchiladas',
        category: 'Plates',
        desc: 'Rolled tortillas baked in red chili sauce with melted cheese',
        price: '$13.50',
        cents: 1350,
        flavors: ['savory'],
        vec: makeVec({ 4: 70 }),
      },
      {
        raw: 'Crispy Birria Tacos',
        canonical: 'Birria Tacos',
        native: 'Quesabirria',
        category: 'Tacos',
        desc: 'Crunchy griddled beef birria street tacos dipped in rich consomme',
        price: '$14.50',
        cents: 1450,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 4: 105, 10: 110 }),
      },
    ],
  },
  {
    name: 'Din Tai Dumpling House',
    address: '10883 S Blaney Ave',
    city: 'CUPERTINO',
    zip: '95014',
    lat: 37.3239,
    lng: -122.0235,
    phone: '(408) 555-0107',
    url: 'https://dintai.example.com/menu',
    dishes: [
      {
        raw: 'Kurobuta Pork Xiao Long Bao (小笼包)',
        canonical: 'Xiao Long Bao',
        native: '小笼包',
        category: 'Dumplings',
        desc: 'Delicate pleated Shanghai soup dumplings filled with juicy pork and rich broth',
        price: '$16.50',
        cents: 1650,
        flavors: ['savory', 'brothy'],
        vec: makeVec({ 3: 120, 9: 35 }),
      },
      {
        raw: 'Pan-Fried Pork Potstickers',
        canonical: 'Potstickers',
        native: '锅贴',
        category: 'Dumplings',
        desc: 'Crispy bottom pan-seared pork dumplings',
        price: '$13.50',
        cents: 1350,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 3: 80, 10: 85 }),
      },
      {
        raw: 'Sheng Jian Bao (Pan-Fried Soup Buns)',
        canonical: 'Sheng Jian Bao',
        native: '生煎包',
        category: 'Dumplings',
        desc: 'Golden crispy-bottom Shanghai pan-fried juicy soup buns with sesame',
        price: '$14.50',
        cents: 1450,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 3: 100, 10: 90 }),
      },
    ],
  },
  {
    name: 'Chengdu Taste & Stinky Alley',
    address: '3585 El Camino Real',
    city: 'SANTA CLARA',
    zip: '95051',
    lat: 37.3526,
    lng: -121.9942,
    phone: '(408) 555-0108',
    url: 'https://chengdutaste.example.com/menu',
    dishes: [
      {
        raw: 'Authentic Sichuan Mapo Tofu (麻婆豆腐)',
        canonical: 'Mapo Tofu',
        native: '麻婆豆腐',
        category: 'Sichuan Classics',
        desc: 'Silken tofu simmered in numbing Sichuan peppercorn, doubanjiang chili bean paste, and minced pork',
        price: '$16.95',
        cents: 1695,
        flavors: ['spicy', 'numbing', 'savory'],
        vec: makeVec({ 5: 120, 12: 90 }),
      },
      {
        raw: 'Liuzhou Luosifen River Snail Rice Noodles (螺蛳粉)',
        canonical: 'Luosifen',
        native: '螺蛳粉',
        category: 'Noodles',
        desc: 'Pungent Guangxi fermented bamboo shoot and river snail broth rice noodle soup with crispy tofu skin',
        price: '$16.50',
        cents: 1650,
        flavors: ['stinky', 'fermented', 'spicy'],
        vec: makeVec({ 7: 120, 12: 70, 14: 80, 15: 55 }),
      },
      {
        raw: 'Taiwanese Crispy Stinky Tofu (臭豆腐)',
        canonical: 'Stinky Tofu',
        native: '臭豆腐',
        category: 'Street Food',
        desc: 'Deep-fried pungent fermented tofu served with tangy pickled cabbage and garlic chili sauce',
        price: '$12.95',
        cents: 1295,
        flavors: ['stinky', 'fermented', 'crispy'],
        vec: makeVec({ 5: 55, 7: 125, 10: 95 }),
      },
      {
        raw: 'Salt and Pepper Crispy Tofu',
        canonical: 'Salt and Pepper Tofu',
        native: '椒盐豆腐',
        category: 'Appetizers',
        desc: 'Lightly battered fried tofu tossed with jalapeno and garlic',
        price: '$12.00',
        cents: 1200,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 5: 70, 10: 80 }),
      },
      {
        raw: 'Spicy Sundubu Jjigae',
        canonical: 'Sundubu',
        native: '순두부찌개',
        category: 'Soups',
        desc: 'Korean bubbling soft tofu stew with kimchi and egg',
        price: '$17.00',
        cents: 1700,
        flavors: ['spicy', 'comforting'],
        vec: makeVec({ 5: 75, 9: 85, 12: 70, 15: 75 }),
      },
    ],
  },
  {
    name: 'Chiang Mai Street Kitchen',
    address: '215 Castro St',
    city: 'MOUNTAIN VIEW',
    zip: '94041',
    lat: 37.3932,
    lng: -122.0789,
    phone: '(650) 555-0109',
    url: 'https://chiangmai.example.com/menu',
    dishes: [
      {
        raw: 'Khao Soi Gai (Northern Thai Curry Noodle)',
        canonical: 'Khao Soi',
        native: 'ข้าวซอยไก่',
        category: 'Noodle Soups',
        desc: 'Rich Chiang Mai coconut curry broth with egg noodles, braised chicken leg, and crispy fried noodle crown',
        price: '$17.95',
        cents: 1795,
        flavors: ['spicy', 'creamy', 'brothy'],
        vec: makeVec({ 6: 120, 12: 75, 14: 75, 15: 65 }),
      },
      {
        raw: 'Pad Thai',
        canonical: 'Pad Thai',
        native: 'ผัดไทย',
        category: 'Noodles',
        desc: 'Stir-fried rice noodles with tamarind, peanuts, egg, and bean sprouts',
        price: '$15.95',
        cents: 1595,
        flavors: ['sweet', 'tangy'],
        vec: makeVec({ 6: 65, 14: 70 }),
      },
      {
        raw: 'Green Curry Chicken',
        canonical: 'Green Curry',
        native: 'แกงเขียวหวาน',
        category: 'Curries',
        desc: 'Spicy Thai green coconut curry with bamboo shoots and Thai basil',
        price: '$16.95',
        cents: 1695,
        flavors: ['spicy', 'creamy'],
        vec: makeVec({ 6: 85, 12: 75 }),
      },
      {
        raw: 'Malaysian Curry Laksa',
        canonical: 'Laksa',
        native: null,
        category: 'Noodle Soups',
        desc: 'Creamy spicy coconut curry noodle soup with tofu puffs and prawns',
        price: '$17.50',
        cents: 1750,
        flavors: ['spicy', 'creamy', 'brothy'],
        vec: makeVec({ 6: 95, 12: 75, 14: 75, 15: 70 }),
      },
    ],
  },
  {
    name: 'Singapore Kopitiam & Dessert Bar',
    address: '1072 S De Anza Blvd',
    city: 'SAN JOSE',
    zip: '95129',
    lat: 37.3065,
    lng: -122.0318,
    phone: '(408) 555-0110',
    url: 'https://kopitiam.example.com/menu',
    dishes: [
      {
        raw: 'Hainanese Chicken Rice',
        canonical: 'Hainanese Chicken Rice',
        native: '海南鸡饭',
        category: 'House Specials',
        desc: 'Tender poached chicken over pandan-ginger rice with chili garlic sauce and clear soup',
        price: '$16.95',
        cents: 1695,
        flavors: ['savory', 'comforting'],
        vec: makeVec({ 8: 122, 9: 30 }),
      },
      {
        raw: 'Taiwanese Popcorn Chicken (鹽酥雞)',
        canonical: 'Popcorn Chicken',
        native: '鹽酥雞',
        category: 'Street Snacks',
        desc: 'Crunchy five-spice fried chicken bites with crispy Thai basil leaves',
        price: '$11.50',
        cents: 1150,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 10: 122 }),
      },
      {
        raw: 'Mango Pomelo Sago Snow Ice',
        canonical: 'Mango Shaved Ice',
        native: '杨枝甘露雪花冰',
        category: 'Desserts',
        desc: 'Fluffy sweet icy tropical mango shaved snow ice with coconut cream, pomelo, and sago pearls',
        price: '$12.50',
        cents: 1250,
        flavors: ['sweet', 'icy', 'tropical'],
        vec: makeVec({ 11: 125 }),
      },
      {
        raw: 'Chè Thái Tropical Fruit Cocktail',
        canonical: 'Chè Thái',
        native: 'Chè Thái',
        category: 'Desserts',
        desc: 'Icy sweet Vietnamese tropical dessert with jackfruit, lychee, pandan jelly, and coconut milk',
        price: '$8.95',
        cents: 895,
        flavors: ['sweet', 'icy', 'tropical'],
        vec: makeVec({ 11: 120 }),
      },
      {
        raw: 'Classic Caesar Salad',
        canonical: 'Caesar Salad',
        native: null,
        category: 'Salads',
        desc: 'Romaine lettuce with parmesan and croutons',
        price: '$11.00',
        cents: 1100,
        flavors: ['fresh'],
        vec: makeVec({ 10: 10 }),
      },
    ],
  },
  {
    name: 'Saigon Late Night Congee & Broth',
    address: '1155 S King Rd',
    city: 'SAN JOSE',
    zip: '95122',
    lat: 37.3398,
    lng: -121.8492,
    phone: '(408) 555-0111',
    url: 'https://saigoncongee.example.com/menu',
    dishes: [
      {
        raw: 'Pork & Century Egg Congee (Jook)',
        canonical: 'Congee',
        native: '皮蛋瘦肉粥',
        category: 'Congee & Soups',
        desc: 'Warm soothing Cantonese rice porridge slow-simmered in comforting ginger broth',
        price: '$13.50',
        cents: 1350,
        flavors: ['comforting', 'warm', 'brothy'],
        vec: makeVec({ 9: 118, 15: 90 }),
      },
      {
        raw: 'Wonton Noodle Soup',
        canonical: 'Wonton Soup',
        native: '云吞面',
        category: 'Noodle Soups',
        desc: 'Clear comforting roasted-flounder broth with plump shrimp wontons',
        price: '$14.95',
        cents: 1495,
        flavors: ['comforting', 'brothy'],
        vec: makeVec({ 3: 45, 9: 112, 14: 65, 15: 85 }),
      },
    ],
  },
  {
    name: 'South Bay Pan-Asian & Tacos Cousin Kitchen',
    address: '2800 El Camino Real',
    city: 'SANTA CLARA',
    zip: '95051',
    lat: 37.352,
    lng: -121.978,
    phone: '(408) 555-0112',
    url: 'https://cousinskitchen.example.com/menu',
    dishes: [
      {
        raw: 'Sheng Jian Bao (Pan-Fried Soup Buns)',
        canonical: 'Sheng Jian Bao',
        native: '生煎包',
        category: 'Dumplings',
        desc: 'Golden crispy-bottom Shanghai pan-fried juicy soup buns with sesame',
        price: '$14.50',
        cents: 1450,
        flavors: ['crispy', 'savory'],
        vec: makeVec({ 3: 105, 10: 90 }),
      },
      {
        raw: 'Malaysian Curry Laksa',
        canonical: 'Laksa',
        native: null,
        category: 'Noodle Soups',
        desc: 'Creamy spicy coconut curry noodle soup with tofu puffs and prawns',
        price: '$17.50',
        cents: 1750,
        flavors: ['spicy', 'creamy', 'brothy'],
        vec: makeVec({ 6: 100, 12: 75, 14: 75, 15: 70 }),
      },
      {
        raw: 'Spicy Sundubu Jjigae',
        canonical: 'Sundubu',
        native: '순두부찌개',
        category: 'Soups',
        desc: 'Korean bubbling soft tofu stew with kimchi and egg',
        price: '$17.00',
        cents: 1700,
        flavors: ['spicy', 'comforting'],
        vec: makeVec({ 5: 85, 9: 80, 12: 75, 15: 75 }),
      },
    ],
  },
];

function createFixtureMenuIndexDb(): { dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-tier0-eval-'));
  const dbPath = path.join(dir, 'scc-menus-compact.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT 'SAN JOSE',
      postal_code TEXT NOT NULL DEFAULT '',
      lat REAL,
      lng REAL,
      phone TEXT,
      website_url TEXT,
      source_type TEXT
    );

    CREATE TABLE dishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL,
      raw_name TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      native_name TEXT,
      category TEXT,
      description TEXT,
      price_raw TEXT,
      price_min_cents INTEGER,
      is_addon INTEGER NOT NULL DEFAULT 0,
      flavor_tags TEXT NOT NULL DEFAULT '[]',
      dietary_tags TEXT NOT NULL DEFAULT '[]',
      source_url TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE dishes_fts USING fts5(
      raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags,
      content='dishes', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
    );

    CREATE VIRTUAL TABLE dishes_fts_cjk USING fts5(
      cjk_tokens, tokenize='unicode61'
    );

    CREATE TABLE dish_embeddings (
      dish_id INTEGER PRIMARY KEY,
      model_id TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vector_i8 BLOB NOT NULL,
      l2_norm REAL NOT NULL,
      vibe_cues TEXT
    );
  `);

  const insertRest = db.prepare(
    `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, phone, website_url, source_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'official_site') RETURNING id`,
  );
  const insertDish = db.prepare(
    `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, native_name, category, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '[]', ?) RETURNING id`,
  );
  const insertFts = db.prepare(
    `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
     VALUES (?, ?, ?, ?, ?, ?, '')`,
  );
  const insertCjk = db.prepare(
    `INSERT INTO dishes_fts_cjk (rowid, cjk_tokens) VALUES (?, ?)`,
  );
  const insertEmb = db.prepare(
    `INSERT INTO dish_embeddings (dish_id, model_id, dims, text_hash, vector_i8, l2_norm)
     VALUES (?, 'cohere.embed-multilingual-v3', ?, ?, ?, ?)`,
  );

  for (const r of FIXTURE_RESTAURANTS) {
    const rRow = insertRest.get(
      r.name,
      r.address,
      r.city,
      r.zip,
      r.lat,
      r.lng,
      r.phone,
      r.url,
    ) as { id: number };

    for (const d of r.dishes) {
      const dRow = insertDish.get(
        rRow.id,
        d.raw,
        d.canonical,
        d.native,
        d.category,
        d.desc,
        d.price,
        d.cents,
        JSON.stringify(d.flavors),
        r.url,
      ) as { id: number };

      insertFts.run(
        dRow.id,
        foldVietnameseD(d.raw),
        foldVietnameseD(d.canonical),
        foldVietnameseD(d.native ?? ''),
        foldVietnameseD(d.desc),
        d.flavors.join(' '),
      );

      const cjkText = tokenizeCjkBigrams(
        `${d.raw} ${d.canonical} ${d.native ?? ''} ${d.desc}`,
      );
      if (cjkText) {
        insertCjk.run(dRow.id, cjkText);
      }

      const vec = new Int8Array(d.vec);
      insertEmb.run(
        dRow.id,
        EMB_DIMS,
        `fixture-hash-${dRow.id}`,
        new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
        computeL2NormInt8(vec),
      );
    }
  }

  db.close();

  return {
    dbPath,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    },
  };
}

function buildFixtureQueryVector(text: string): Int8Array {
  const norm = normalizeText(text);
  if (norm.includes('sup cua') || norm.includes('crab soup')) {
    return new Int8Array(makeVec({ 0: 120, 13: 50, 15: 65 }));
  }
  if (norm.includes('banh canh')) {
    return new Int8Array(makeVec({ 0: 50, 1: 115, 13: 45, 14: 65, 15: 55 }));
  }
  if (norm.includes('bun bo hue')) {
    return new Int8Array(makeVec({ 1: 115, 12: 85, 14: 75, 15: 60 }));
  }
  if (norm.includes('banh beo')) {
    return new Int8Array(makeVec({ 2: 120 }));
  }
  if (norm.includes('xiao long bao') || norm.includes('soup dumpling')) {
    return new Int8Array(makeVec({ 3: 120, 9: 30 }));
  }
  if (norm.includes('al pastor') || norm.includes('tacos')) {
    return new Int8Array(makeVec({ 4: 120, 10: 55 }));
  }
  if (norm.includes('mapo tofu')) {
    return new Int8Array(makeVec({ 5: 120, 12: 90 }));
  }
  if (norm.includes('khao soi')) {
    return new Int8Array(makeVec({ 6: 120, 12: 75, 14: 75, 15: 65 }));
  }
  if (norm.includes('luosifen') || norm.includes('stinky') || norm.includes('fermented')) {
    return new Int8Array(makeVec({ 7: 125, 12: 50 }));
  }
  if (norm.includes('mi quang')) {
    return new Int8Array(makeVec({ 1: 105, 14: 85 }));
  }
  if (norm.includes('hainanese') || norm.includes('chicken rice')) {
    return new Int8Array(makeVec({ 8: 120 }));
  }
  if (norm.includes('pho') || norm.includes('comforting broth') || norm.includes('rainy')) {
    return new Int8Array(makeVec({ 9: 120, 15: 85 }));
  }
  if (norm.includes('crispy') || norm.includes('street food')) {
    return new Int8Array(makeVec({ 10: 122 }));
  }
  if (norm.includes('icy') || norm.includes('tropical') || norm.includes('dessert')) {
    return new Int8Array(makeVec({ 11: 125 }));
  }
  return new Int8Array(makeVec({ 9: 60, 15: 60 }));
}

const FIXTURE_SIMILAR_SIGNALS_BY_CASE: Record<string, string[]> = {
  'tier0-sup-cua': ['crab and corn soup', 'crab & sweet corn soup'],
  'tier0-sup-cua-quail-egg': ['crab and corn soup', 'crab & sweet corn soup'],
  'tier0-xiao-long-bao': ['sheng jian bao'],
  'tier0-tacos-al-pastor': ['birria tacos'],
  'tier0-mapo-tofu': ['sundubu'],
  'tier0-khao-soi': ['laksa'],
  'tier0-vibe-crispy-street-food': ['banh mi'],
};

function createFixtureStageBClassifier(): (
  params: StageBClassifyParams,
) => Promise<StageBClassifyResult> {
  return async (params) => {
    const normQuery = normalizeText(params.rawQuery);
    const matchedCase =
      TIER0_EVAL_CASES.find((c) => normalizeText(c.query) === normQuery) ??
      TIER0_EVAL_CASES.find(
        (c) =>
          params.baseQuery &&
          normalizeText(c.query) === normalizeText(params.baseQuery),
      );

    const verdicts = new Map<string, StageBVerdict>();
    for (const cand of params.candidates) {
      const nameBag = `${cand.rawName} ${cand.canonicalName} ${cand.nativeName ?? ''}`;
      const fullBag = `${nameBag} ${cand.description ?? ''}`;

      if (!matchedCase) {
        verdicts.set(cand.signatureHash, 'similar');
        continue;
      }

      const similarSignals = FIXTURE_SIMILAR_SIGNALS_BY_CASE[matchedCase.id] ?? [];
      if (similarSignals.some((s) => matchesSignalOrTrap(nameBag, s))) {
        verdicts.set(cand.signatureHash, 'similar');
        continue;
      }

      const isTrap = matchedCase.falsePositiveTraps.some((trap) =>
        matchesSignalOrTrap(nameBag, trap),
      );
      if (isTrap) {
        verdicts.set(cand.signatureHash, 'reject');
        continue;
      }

      const isExact = matchedCase.expectedDishSignals.some((sig) =>
        matchesSignalOrTrap(matchedCase.category === 'vibe' ? fullBag : nameBag, sig),
      );
      verdicts.set(cand.signatureHash, isExact ? 'exact' : 'reject');
    }

    return { verdicts, modelId: 'fixture-stage-b-mock' };
  };
}

// ============================================================================
// Evaluation Core
// ============================================================================

function evaluateCaseOutput(
  tc: Tier0EvalCase,
  cold: LocalSearchResult,
  warm: LocalSearchResult,
  coldLatencyMs: number,
  warmLatencyMs: number,
): Tier0CaseEvalResult {
  const confirmed = cold.restaurants.filter((r) => getMatchTier(r) === 'confirmed_menu');
  const similar = cold.restaurants.filter((r) => getMatchTier(r) === 'similar_dish');

  const falsePositiveHits: TrapHit[] = [];
  for (const r of confirmed) {
    for (const d of r.matchedDishes) {
      const dishNameBag = `${d.name} ${d.canonicalName} ${d.nativeName ?? ''}`;
      // Skip trap if dish name explicitly matches an expected dish signal for exact queries
      const matchesExpectedName =
        tc.category !== 'vibe' &&
        tc.expectedDishSignals.some((sig) => matchesSignalOrTrap(dishNameBag, sig));
      if (matchesExpectedName) continue;

      const hitTrap = tc.falsePositiveTraps.find((trap) =>
        matchesSignalOrTrap(dishNameBag, trap),
      );
      if (hitTrap) {
        falsePositiveHits.push({
          restaurant: r.name,
          dish: d.name,
          trap: hitTrap,
        });
        break;
      }
    }
  }

  const matchedSignals = new Set<string>();
  const expectedRestaurantHits = new Set<string>();
  for (const r of confirmed) {
    const restNorm = normalizeText(r.name);
    for (const hint of tc.expectedRestaurantHints ?? []) {
      if (restNorm.includes(normalizeText(hint))) {
        expectedRestaurantHits.add(hint);
      }
    }
    for (const d of r.matchedDishes) {
      const bag = `${d.name} ${d.canonicalName} ${d.nativeName ?? ''} ${d.description ?? ''}`;
      for (const sig of tc.expectedDishSignals) {
        if (matchesSignalOrTrap(bag, sig)) {
          matchedSignals.add(sig);
        }
      }
    }
  }

  const confirmedCount = cold.confirmedRestaurantCount ?? confirmed.length;
  const similarCount = cold.similarRestaurantCount ?? similar.length;
  const falsePositiveRatePct =
    confirmed.length > 0
      ? Math.round((falsePositiveHits.length / confirmed.length) * 1000) / 10
      : 0;

  return {
    caseId: tc.id,
    query: tc.query,
    category: tc.category,
    locationLabel: tc.locationLabel,
    radiusMiles: tc.radiusMiles,
    confirmedCount,
    similarCount,
    falsePositiveHits,
    falsePositiveRatePct,
    expectedSignalHit: matchedSignals.size > 0,
    matchedSignals: Array.from(matchedSignals),
    expectedRestaurantHits: Array.from(expectedRestaurantHits),
    coldLatencyMs,
    warmLatencyMs,
    coldStageBUsed: Boolean(cold.stageBUsed),
    warmStageBUsed: Boolean(warm.stageBUsed),
    coldUsedBedrock: Boolean(cold.usedBedrock),
    warmUsedBedrock: Boolean(warm.usedBedrock),
    coldStageBCacheHits: cold.stageBCacheHits ?? 0,
    warmStageBCacheHits: warm.stageBCacheHits ?? 0,
    hydeCacheHitWarm: warm.hydeCacheHit,
    sampleConfirmed: confirmed.slice(0, 4).map((r) => ({
      restaurant: r.name,
      dishes: r.matchedDishes.map((d) => d.name),
      distanceMiles: Number(r.distanceMiles.toFixed(1)),
    })),
    sampleSimilar: similar.slice(0, 3).map((r) => ({
      restaurant: r.name,
      dishes: r.matchedDishes.map((d) => d.name),
      distanceMiles: Number(r.distanceMiles.toFixed(1)),
    })),
  };
}

function summarizeResults(
  mode: 'fixture' | 'db',
  dbPath: string,
  results: Tier0CaseEvalResult[],
): Tier0AggregateSummary {
  const n = results.length || 1;
  const casesByCategory: Record<Tier0QueryCategory, number> = {
    exact_dish: 0,
    modifier_dish: 0,
    vibe: 0,
  };
  for (const r of results) {
    casesByCategory[r.category] += 1;
  }

  const totalConfirmedRestaurants = results.reduce((s, r) => s + r.confirmedCount, 0);
  const totalSimilarRestaurants = results.reduce((s, r) => s + r.similarCount, 0);
  const totalConfirmedTrapHits = results.reduce(
    (s, r) => s + r.falsePositiveHits.length,
    0,
  );

  const confirmedFalsePositiveRatePct =
    totalConfirmedRestaurants > 0
      ? Math.round((totalConfirmedTrapHits / totalConfirmedRestaurants) * 1000) / 10
      : 0;
  const zeroTrapCasesPct =
    Math.round(
      (results.filter((r) => r.falsePositiveHits.length === 0).length / n) * 1000,
    ) / 10;
  const expectedSignalRecallPct =
    Math.round(
      (results.filter((r) => r.expectedSignalHit).length / n) * 1000,
    ) / 10;

  const coldLatencies = results.map((r) => r.coldLatencyMs);
  const warmLatencies = results.map((r) => r.warmLatencyMs);

  const coldBedrockQueries = results.filter((r) => r.coldUsedBedrock).length;
  const warmBedrockQueries = results.filter((r) => r.warmUsedBedrock).length;
  const warmStageBCacheHitsTotal = results.reduce(
    (s, r) => s + r.warmStageBCacheHits,
    0,
  );

  const warmCasesWithStageB = results.filter(
    (r) => r.warmStageBUsed || r.warmStageBCacheHits > 0,
  );
  const warmStageBCacheHitRatePct =
    warmCasesWithStageB.length > 0
      ? Math.round(
          (warmCasesWithStageB.filter(
            (r) => r.warmStageBCacheHits > 0 && !r.warmUsedBedrock,
          ).length /
            warmCasesWithStageB.length) *
            1000,
        ) / 10
      : 0;

  return {
    mode,
    dbPath,
    totalCases: results.length,
    casesByCategory,
    totalConfirmedRestaurants,
    totalSimilarRestaurants,
    casesWithConfirmed: results.filter((r) => r.confirmedCount > 0).length,
    casesWithSimilar: results.filter((r) => r.similarCount > 0).length,
    totalConfirmedTrapHits,
    confirmedFalsePositiveRatePct,
    zeroTrapCasesPct,
    expectedSignalRecallPct,
    coldLatencyAvgMs: average(coldLatencies),
    coldLatencyP50Ms: percentile(coldLatencies, 50),
    coldLatencyP95Ms: percentile(coldLatencies, 95),
    warmLatencyAvgMs: average(warmLatencies),
    warmLatencyP50Ms: percentile(warmLatencies, 50),
    warmLatencyP95Ms: percentile(warmLatencies, 95),
    coldBedrockQueries,
    warmBedrockQueries,
    warmStageBCacheHitsTotal,
    warmStageBCacheHitRatePct,
  };
}

function buildMarkdownReport(
  label: string,
  timestamp: string,
  summary: Tier0AggregateSummary,
  results: Tier0CaseEvalResult[],
): string {
  const lines: string[] = [];
  lines.push(`# DishMap Tier 0 Precision/Recall Eval — ${label}`);
  lines.push(`- **Timestamp:** ${timestamp}`);
  lines.push(`- **Mode:** \`${summary.mode}\``);
  lines.push(`- **SQLite DB:** \`${summary.dbPath}\``);
  lines.push(
    `- **Cases:** ${summary.totalCases} (exact=${summary.casesByCategory.exact_dish}, modifier=${summary.casesByCategory.modifier_dish}, vibe=${summary.casesByCategory.vibe})`,
  );
  lines.push('');

  lines.push('## Aggregate Metrics');
  lines.push('| Metric | Value | Target |');
  lines.push('| :--- | ---: | :--- |');
  lines.push(
    `| Confirmed FP Trap Rate | **${summary.confirmedFalsePositiveRatePct}%** (${summary.totalConfirmedTrapHits}/${summary.totalConfirmedRestaurants}) | 0% |`,
  );
  lines.push(
    `| Zero-Trap Queries | ${summary.zeroTrapCasesPct}% (${results.filter((r) => r.falsePositiveHits.length === 0).length}/${summary.totalCases}) | 100% |`,
  );
  lines.push(
    `| Expected-Signal Recall | **${summary.expectedSignalRecallPct}%** (${results.filter((r) => r.expectedSignalHit).length}/${summary.totalCases}) | >= 85% |`,
  );
  lines.push(
    `| Confirmed / Similar Total | ${summary.totalConfirmedRestaurants} confirmed (${summary.casesWithConfirmed} queries) / ${summary.totalSimilarRestaurants} similar (${summary.casesWithSimilar} queries) | — |`,
  );
  lines.push(
    `| Cold Latency (avg / p50 / p95) | ${summary.coldLatencyAvgMs}ms / ${summary.coldLatencyP50Ms}ms / ${summary.coldLatencyP95Ms}ms | — |`,
  );
  lines.push(
    `| Warm Latency (avg / p50 / p95) | ${summary.warmLatencyAvgMs}ms / ${summary.warmLatencyP50Ms}ms / ${summary.warmLatencyP95Ms}ms | — |`,
  );
  lines.push(
    `| Stage B Cache Hit Rate (warm) | **${summary.warmStageBCacheHitRatePct}%** (${summary.warmStageBCacheHitsTotal} cached verdicts; cold Bedrock=${summary.coldBedrockQueries}, warm Bedrock=${summary.warmBedrockQueries}) | 100% |`,
  );
  lines.push('');

  lines.push('## Per-Query Breakdown');
  lines.push(
    '| ID | Query | Cat | Confirmed | Similar | FP Traps | Recall | Cold / Warm ms | Stage B (cold→warm / cacheHits) |',
  );
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | :---: | ---: | :--- |');
  for (const r of results) {
    const coldTag = r.coldUsedBedrock ? 'LLM' : r.coldStageBUsed ? 'cache' : 'none';
    const warmTag = r.warmUsedBedrock ? 'LLM' : r.warmStageBUsed ? 'cache' : 'none';
    lines.push(
      `| ${r.caseId} | \`${r.query}\` | ${r.category} | ${r.confirmedCount} | ${r.similarCount} | ${r.falsePositiveHits.length} | ${r.expectedSignalHit ? 'PASS' : 'MISS'} | ${r.coldLatencyMs} / ${r.warmLatencyMs} | ${coldTag}→${warmTag} (${r.warmStageBCacheHits}) |`,
    );
  }
  lines.push('');

  const failures = results.filter(
    (r) => r.falsePositiveHits.length > 0 || !r.expectedSignalHit,
  );
  if (failures.length > 0) {
    lines.push('## Failures & Trap Details');
    for (const r of failures) {
      lines.push(`- **${r.caseId}** (\`${r.query}\`):`);
      if (!r.expectedSignalHit) {
        lines.push(`  - Missed expected dish signals (confirmed=${r.confirmedCount}, similar=${r.similarCount})`);
      }
      for (const hit of r.falsePositiveHits) {
        lines.push(
          `  - FP Trap in confirmed_menu: **${hit.restaurant}** — "${hit.dish}" (trap: \`${hit.trap}\`)`,
        );
      }
    }
    lines.push('');
  }

  lines.push('## Sample Confirmed & Similar Matches');
  for (const r of results) {
    const confStr =
      r.sampleConfirmed.length > 0
        ? r.sampleConfirmed
            .map((s) => `${s.restaurant} [${s.dishes.slice(0, 2).join(', ')}] (${s.distanceMiles} mi)`)
            .join('; ')
        : '(none)';
    const simStr =
      r.sampleSimilar.length > 0
        ? r.sampleSimilar
            .map((s) => `${s.restaurant} [${s.dishes.slice(0, 2).join(', ')}]`)
            .join('; ')
        : '(none)';
    lines.push(`- **\`${r.query}\`**: Confirmed: ${confStr} | Similar: ${simStr}`);
  }
  lines.push('');

  return lines.join('\n');
}

function parseCliArgs(argv: string[]) {
  const fixture = argv.includes('--fixture');
  const skipLlm = argv.includes('--skip-llm');
  const strict = argv.includes('--strict');
  const noSave = argv.includes('--no-save') || fixture;
  const saveExplicit = argv.includes('--save');
  const jsonOnly = argv.includes('--json');

  let dbPath: string | null = null;
  let onlyFilter: string | null = null;
  let label = fixture ? 'tier0-fixture' : 'tier0-local-db';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i];
    } else if (arg.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length);
    } else if (arg === '--only' && argv[i + 1]) {
      onlyFilter = argv[++i];
    } else if (arg.startsWith('--only=')) {
      onlyFilter = arg.slice('--only='.length);
    } else if (arg === '--label' && argv[i + 1]) {
      label = argv[++i];
    } else if (arg.startsWith('--label=')) {
      label = arg.slice('--label='.length);
    }
  }

  return {
    fixture,
    skipLlm,
    strict,
    save: saveExplicit || !noSave,
    jsonOnly,
    dbPath: dbPath ?? process.env.LOCAL_MENU_DB_PATH ?? config.localMenuDbPath ?? null,
    onlyFilter,
    label,
  };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));

  let fixtureCleanup: (() => void) | null = null;
  let effectiveDbPath = opts.dbPath;
  let indexOptions: LocalMenuIndexOptions;

  if (opts.fixture) {
    const fixture = createFixtureMenuIndexDb();
    fixtureCleanup = fixture.cleanup;
    effectiveDbPath = fixture.dbPath;
    indexOptions = {
      dbPath: effectiveDbPath,
      minCoverageRestaurants: 1,
      embedQueryFn: async (text) => {
        const vector = buildFixtureQueryVector(text);
        return { vector, l2Norm: computeL2NormInt8(vector) };
      },
      hydeFn: async (rawQuery) => ({
        hydeText: `Bay Area restaurant menu dish matching ${rawQuery}`,
        canonicalTitle: rawQuery,
        modelId: 'fixture-hyde-mock',
      }),
      stageBClassifyFn: createFixtureStageBClassifier(),
    };
  } else {
    if (!effectiveDbPath || !fs.existsSync(effectiveDbPath)) {
      console.error(
        `[eval:tier0] Local menu SQLite DB not found at "${effectiveDbPath ?? '(unset)'}".`,
      );
      console.error(
        'Pass --db <path/to/scc-menus-compact.db>, set LOCAL_MENU_DB_PATH, or run with --fixture for offline smoke testing.',
      );
      process.exit(1);
    }
    indexOptions = {
      dbPath: effectiveDbPath,
      minCoverageRestaurants: 1,
    };
  }

  const index = new LocalMenuIndex(indexOptions);
  const cache = new DishCacheDb(':memory:', 7 * 24 * 60 * 60 * 1000);

  try {
    if (!index.isAvailable()) {
      throw new Error(`LocalMenuIndex failed to open DB at ${effectiveDbPath}`);
    }

    const cases = opts.onlyFilter
      ? TIER0_EVAL_CASES.filter(
          (c) =>
            c.id.toLowerCase().includes(opts.onlyFilter!.toLowerCase()) ||
            c.query.toLowerCase().includes(opts.onlyFilter!.toLowerCase()),
        )
      : TIER0_EVAL_CASES;

    if (cases.length === 0) {
      throw new Error(`No Tier 0 eval cases matched filter "${opts.onlyFilter}"`);
    }

    const results: Tier0CaseEvalResult[] = [];
    for (const tc of cases) {
      const tCold0 = performance.now();
      const coldRes = await index.searchLocalIndex({
        query: tc.query,
        lat: tc.lat,
        lng: tc.lng,
        radiusMiles: tc.radiusMiles,
        cache,
        refresh: false,
        skipLlm: opts.skipLlm,
      });
      const coldLatencyMs = Math.round((performance.now() - tCold0) * 100) / 100;

      const tWarm0 = performance.now();
      const warmRes = await index.searchLocalIndex({
        query: tc.query,
        lat: tc.lat,
        lng: tc.lng,
        radiusMiles: tc.radiusMiles,
        cache,
        refresh: false,
        skipLlm: opts.skipLlm,
      });
      const warmLatencyMs = Math.round((performance.now() - tWarm0) * 100) / 100;

      results.push(
        evaluateCaseOutput(tc, coldRes, warmRes, coldLatencyMs, warmLatencyMs),
      );
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const summary = summarizeResults(
      opts.fixture ? 'fixture' : 'db',
      effectiveDbPath ?? '(fixture)',
      results,
    );
    const markdown = buildMarkdownReport(opts.label, timestamp, summary, results);

    if (opts.jsonOnly) {
      console.log(JSON.stringify({ label: opts.label, timestamp, summary, results }, null, 2));
    } else {
      console.log('\n' + '='.repeat(80));
      console.log(markdown);
      console.log('='.repeat(80));
    }

    if (opts.save) {
      const outDir = path.join(config.repoRoot, 'eval-results');
      fs.mkdirSync(outDir, { recursive: true });
      const jsonPath = path.join(outDir, `${opts.label}-${timestamp}.json`);
      const mdPath = path.join(outDir, `${opts.label}-${timestamp}.md`);
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({ label: opts.label, timestamp, summary, results }, null, 2),
        'utf8',
      );
      fs.writeFileSync(mdPath, markdown, 'utf8');
      if (!opts.jsonOnly) {
        console.log(`[eval:tier0] Saved JSON: ${jsonPath}`);
        console.log(`[eval:tier0] Saved Markdown: ${mdPath}`);
      }
    }

    if (opts.strict && summary.totalConfirmedTrapHits > 0) {
      console.error(
        `[eval:tier0] STRICT FAILURE: ${summary.totalConfirmedTrapHits} false-positive trap(s) found in confirmed_menu.`,
      );
      process.exitCode = 1;
    }
  } finally {
    index.close();
    cache.close();
    fixtureCleanup?.();
  }
}

main().catch((err) => {
  console.error('[eval:tier0] Fatal error:', err);
  process.exit(1);
});
