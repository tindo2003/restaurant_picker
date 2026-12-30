import type { DatabaseSync } from 'node:sqlite';

/**
 * Internal FTS5 text normalization and CJK bigram tokenization helpers
 * owned exclusively by `db/` (`MenuStore`).
 */

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CJK_RUN_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

export const DISHES_FTS_COLUMNS = [
  'raw_name',
  'canonical_name',
  'native_name',
  'description',
  'flavor_tags',
  'dietary_tags',
  'canonical_concept',
  'aliases_json',
  'dish_format',
] as const;

export const DISHES_FTS_BM25_WEIGHTS =
  '3.0, 4.0, 3.0, 1.5, 2.0, 1.0, 4.5, 3.5, 1.5';

export const DISHES_FTS_CREATE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS dishes_fts USING fts5(
    raw_name,
    canonical_name,
    native_name,
    description,
    flavor_tags,
    dietary_tags,
    canonical_concept,
    aliases_json,
    dish_format,
    content='dishes',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
`;

export const DISHES_FTS_CJK_CREATE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS dishes_fts_cjk USING fts5(
    cjk_tokens,
    tokenize='unicode61'
  );
`;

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

export function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export interface DishFtsSourceRow {
  id: number;
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  description: string | null;
  flavor_tags: string | string[];
  dietary_tags: string | string[];
  canonical_concept?: string | null;
  aliases_json?: string | string[] | null;
  dish_format?: string | null;
}

export interface FormattedDishFtsEntry {
  raw_name: string;
  canonical_name: string;
  native_name: string;
  description: string;
  flavor_tags: string;
  dietary_tags: string;
  canonical_concept: string;
  aliases_json: string;
  dish_format: string;
  cjk_tokens: string;
}

function flattenListField(raw: string | string[] | null | undefined): string {
  if (!raw) return '';
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s).trim()).filter(Boolean).join(' ');
  }
  return safeParseStringArray(raw)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' ');
}

export function formatDishFtsEntry(row: DishFtsSourceRow): FormattedDishFtsEntry {
  const flavorText = flattenListField(row.flavor_tags);
  const dietaryText = flattenListField(row.dietary_tags);
  const aliasesText = flattenListField(row.aliases_json);
  const canonicalConcept = row.canonical_concept ?? '';
  const dishFormat = row.dish_format ?? '';

  const cjkTokens = tokenizeCjkForIndex(
    `${row.raw_name} ${row.canonical_name} ${row.native_name ?? ''} ${canonicalConcept} ${aliasesText} ${row.description ?? ''}`,
  );

  return {
    raw_name: foldVietnameseD(row.raw_name),
    canonical_name: foldVietnameseD(row.canonical_name),
    native_name: foldVietnameseD(row.native_name ?? ''),
    description: foldVietnameseD(row.description ?? ''),
    flavor_tags: foldVietnameseD(flavorText),
    dietary_tags: foldVietnameseD(dietaryText),
    canonical_concept: foldVietnameseD(canonicalConcept),
    aliases_json: foldVietnameseD(aliasesText),
    dish_format: foldVietnameseD(dishFormat),
    cjk_tokens: cjkTokens,
  };
}

/**
 * Rebuilds both `dishes_fts` and `dishes_fts_cjk` cleanly from the `dishes` table.
 * Uses FTS5 `delete-all` so external-content sync never suffers row-mismatch errors
 * even after bulk deletions, migrations, or enrichment updates.
 */
export function rebuildDishFtsIndexes(
  db: DatabaseSync,
  options: { inTransaction?: boolean } = {},
): number {
  const runBody = (): number => {
    db.exec(`INSERT INTO dishes_fts(dishes_fts) VALUES('delete-all');`);
    db.exec(`DELETE FROM dishes_fts_cjk;`);

    const insertFts = db.prepare(`
      INSERT INTO dishes_fts (
        rowid, raw_name, canonical_name, native_name, description,
        flavor_tags, dietary_tags, canonical_concept, aliases_json, dish_format
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertCjk = db.prepare(`
      INSERT INTO dishes_fts_cjk (rowid, cjk_tokens) VALUES (?, ?)
    `);

    const selectStmt = db.prepare(`
      SELECT
        id, raw_name, canonical_name, native_name, description,
        flavor_tags, dietary_tags, canonical_concept, aliases_json, dish_format
      FROM dishes
      ORDER BY id ASC
    `);

    let count = 0;
    for (const rawRow of selectStmt.iterate()) {
      const row = rawRow as unknown as DishFtsSourceRow;
      const entry = formatDishFtsEntry(row);
      insertFts.run(
        row.id,
        entry.raw_name,
        entry.canonical_name,
        entry.native_name,
        entry.description,
        entry.flavor_tags,
        entry.dietary_tags,
        entry.canonical_concept,
        entry.aliases_json,
        entry.dish_format,
      );
      if (entry.cjk_tokens.length > 0) {
        insertCjk.run(row.id, entry.cjk_tokens);
      }
      count++;
    }
    return count;
  };

  if (options.inTransaction) {
    return runBody();
  }

  db.exec('BEGIN');
  try {
    const count = runBody();
    db.exec('COMMIT');
    return count;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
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
