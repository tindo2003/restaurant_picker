/**
 * Internal FTS5 text normalization and CJK bigram tokenization helpers
 * owned exclusively by `db/` (`MenuStore`).
 */

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CJK_RUN_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

/**
 * Fold Vietnamese Đ/đ (U+0110/U+0111) to D/d for SQLite FTS5 indexing and
 * querying, since SQLite's `unicode61 remove_diacritics 2` strips combining
 * marks but treats Đ/đ as a distinct base character.
 */
export function foldVietnameseD(input: string): string {
  return input.replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

export function containsCjk(input: string): boolean {
  return CJK_REGEX.test(input);
}

/**
 * Produces space-separated CJK bigrams (plus unigrams for 1-char runs) so
 * SQLite FTS5 matches 2-character food words like "豆腐", "牛肉", "拉麵", "김치"
 * without the 3-char minimum limitation of FTS5 trigram.
 */
export function tokenizeCjkForIndex(input: string): string {
  const runs = input.match(CJK_RUN_REGEX);
  if (!runs || runs.length === 0) return '';
  const tokens = new Set<string>();
  for (const run of runs) {
    const chars = Array.from(run);
    for (const ch of chars) {
      tokens.add(ch);
    }
    for (let i = 0; i < chars.length - 1; i++) {
      tokens.add(chars[i] + chars[i + 1]);
    }
  }
  return Array.from(tokens).join(' ');
}

export function tokenizeCjkForQuery(input: string): string[] {
  const runs = input.match(CJK_RUN_REGEX);
  if (!runs || runs.length === 0) return [];
  const terms: string[] = [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      terms.push(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        terms.push(chars[i] + chars[i + 1]);
      }
    }
  }
  return Array.from(new Set(terms));
}

export function computeGeoBoundingBox(
  lat: number,
  lng: number,
  radiusMiles: number,
): { minLat: number; maxLat: number; minLng: number; maxLng: number } {
  const paddedMiles = Math.max(0.1, radiusMiles) * 1.02;
  const latDelta = paddedMiles / 69.0548;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const lngDelta = paddedMiles / (69.172 * cosLat);
  return {
    minLat: lat - latDelta,
    maxLat: lat + latDelta,
    minLng: lng - lngDelta,
    maxLng: lng + lngDelta,
  };
}

export function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export const HYBRID_FTS_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'with',
  'without',
  'for',
  'of',
  'in',
  'on',
  'to',
  'at',
  'near',
  'me',
  'my',
  'something',
  'craving',
  'want',
  'like',
  'best',
  'good',
  'great',
  'food',
  'dish',
  'day',
]);
