import crypto from 'node:crypto';

/**
 * Strip diacritics, normalize punctuation/whitespace, and lowercase for
 * deterministic matching across SCC DEH, Overture, and dish deduplication.
 */
export function normalizeText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Fold Vietnamese Đ/đ (U+0110/U+0111) to D/d for SQLite FTS5 indexing and
 * querying, since SQLite's `unicode61 remove_diacritics 2` strips combining
 * marks but treats Đ/đ as a distinct base character.
 */
export function foldVietnameseD(input: string): string {
  return input.replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

export function normalizePhone(phone: string | null | undefined): string {
  if (!phone) return '';
  const digits = phone.replace(/\D+/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  return digits;
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CJK_RUN_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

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

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Parse price text like "$13.95", "14.50", "$12 / $15" into cents.
 */
export function parsePriceCentsList(priceRaw: string | null | undefined): number[] {
  if (!priceRaw) return [];
  const matches = priceRaw.match(/\d{1,3}(?:\.\d{1,2})?/g);
  if (!matches) return [];
  const values: number[] = [];
  for (const m of matches) {
    const num = Number(m);
    if (Number.isFinite(num) && num > 0 && num <= 500) {
      values.push(Math.round(num * 100));
    }
  }
  return values;
}

/**
 * Token overlap Jaccard similarity for restaurant name matching.
 */
export function tokenSimilarity(a: string, b: string): number {
  const stop = new Set([
    'the',
    'and',
    'restaurant',
    'kitchen',
    'cafe',
    'grill',
    'bar',
    'house',
    'inc',
    'llc',
    'corp',
    'co',
    'food',
    'express',
    'san',
    'jose',
    'santa',
    'clara',
    'california',
    'ca',
    'bay',
    'area',
    'silicon',
    'valley',
    'sanjose',
    'store',
    'center',
    'plaza',
    'blvd',
    'ave',
    'rd',
    'st',
    'dr',
    'north',
    'south',
    'east',
    'west',
  ]);
  const toSet = (s: string) =>
    new Set(
      normalizeText(s)
        .split(' ')
        .filter((t) => t.length >= 2 && !stop.has(t)),
    );
  const sa = toSet(a);
  const sb = toSet(b);
  if (sa.size === 0 || sb.size === 0) {
    const na = normalizeText(a);
    const nb = normalizeText(b);
    return na && na === nb ? 1 : 0;
  }
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const union = new Set([...sa, ...sb]).size;
  return union === 0 ? 0 : inter / union;
}
