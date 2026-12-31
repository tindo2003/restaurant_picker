import crypto from 'node:crypto';

/**
 * Strip diacritics, normalize punctuation/whitespace, and lowercase for
 * deterministic matching across SCC DEH, Overture, and dish deduplication.
 */
export function normalizeText(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Canonical brand key used for regional multi-location sibling matching:
 * strips trailing store numbers (#123, #045), legal suffixes (LLC, Inc), and punctuation.
 */
export function normalizeBrandKey(name: string): string {
  return normalizeText(name)
    .replace(/\b(llc|inc|corp|corporation|co|ltd|lp|llp|pllc|pc)\b/g, ' ')
    .replace(/\b(no|store|unit|ste|suite|loc)\s*\d+\b/g, ' ')
    .replace(/\s+#?\d+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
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
    'corporation',
    'co',
    'ltd',
    'lp',
    'llp',
    'pllc',
    'pc',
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
    'nyc',
    'ny',
    'newyork',
    'manhattan',
    'brooklyn',
    'queens',
    'bronx',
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
