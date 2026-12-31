import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { config, type BedrockServiceTier } from '../config.js';
import type { MenuStore } from '../db/store.js';
import type { BudgetTracker } from '../budget.js';
import {
  normalizeText,
  sha256,
} from '../utils/text.js';
import type {
  DishVariant,
  ExtractedDish,
  MenuSnapshotRecord,
} from '../types.js';

function parsePriceCentsList(priceRaw: string | null | undefined): number[] {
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

export interface ExtractStageSummary {
  processed: number;
  extracted: number;
  cloned: number;
  skippedUnchanged: number;
  failed: number;
  totalDishes: number;
}

const MAX_CHUNK_CHARS = 9_000;
const MAX_CHUNK_LINES = 140;
const MAX_CHUNKS_PER_RESTAURANT = 4;

/**
 * Scores a snapshot by menu-likeness so actual menu pages / structured JSON / OCR transcripts
 * are always prioritized ahead of marketing/about/locations pages during extraction.
 */
function scoreSnapshotForExtraction(snap: MenuSnapshotRecord): number {
  let score = 0;
  if (snap.fetch_tier === 'serpapi_google') score += 100;
  else if (snap.fetch_tier === 'playwright_json') score += 60;
  else if (snap.fetch_tier === 'vision_ocr' || snap.fetch_tier === 'static_pdf') score += 45;
  else if (snap.fetch_tier === 'chain_clone') score += 40;

  if (/\/(menu|menus|restaurantmenu|food|order|ordering|dishes)\b|\.pdf/i.test(snap.source_url)) {
    score += 30;
  }
  if (/\/(about|story|contact|locations?|catering|events|press|careers|gift|privacy|terms)\b/i.test(snap.source_url)) {
    score -= 25;
  }
  const priceHits = (snap.raw_text.match(/\$\s*\d{1,3}(?:\.\d{2})?/g) ?? []).length;
  score += Math.min(50, priceHits * 2);
  return score;
}

export function chunkMenuText(
  text: string,
  maxChars = MAX_CHUNK_CHARS,
  maxLines = MAX_CHUNK_LINES,
): string[] {
  const cleaned = text.trim();
  if (
    cleaned.length <= maxChars &&
    cleaned.split('\n').filter((l) => l.trim().length > 0).length <= maxLines
  ) {
    return [cleaned];
  }

  const lines = cleaned.split('\n');
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let nonEmptyLines = 0;
  let lastHeading = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (
      /^#{1,3}\s+/.test(trimmed) ||
      /^---\s*(PAGE|TAB)/i.test(trimmed) ||
      /^\*\*[^*]{3,60}\*\*$/.test(trimmed) ||
      (trimmed.length >= 3 &&
        trimmed.length <= 45 &&
        trimmed === trimmed.toUpperCase() &&
        /[A-Z]/.test(trimmed) &&
        !/\$/.test(trimmed))
    ) {
      lastHeading = trimmed;
    }

    if (
      (currentLen + line.length + 1 > maxChars || nonEmptyLines >= maxLines) &&
      current.length > 0
    ) {
      chunks.push(current.join('\n').trim());
      current = lastHeading ? [`[Continued section: ${lastHeading}]`] : [];
      currentLen = current.join('\n').length;
      nonEmptyLines = current.length;
    }

    current.push(line);
    currentLen += line.length + 1;
    if (trimmed.length > 0) nonEmptyLines++;
  }

  if (current.length > 0) {
    const tail = current.join('\n').trim();
    if (tail.length > 20) chunks.push(tail);
  }

  return chunks;
}

/**
 * Salvages complete dish objects from a truncated JSON response such as
 * {"dishes":[{"raw_name":"A",...},{"raw_name":"B",... (cut off mid-object)
 */
export function salvageTruncatedDishObjects(raw: string): Record<string, unknown>[] {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const text = (fenced ? fenced[1] : raw).trim();
  const dishesIdx = text.indexOf('"dishes"');
  const startArr = text.indexOf('[', dishesIdx >= 0 ? dishesIdx : 0);
  if (startArr === -1) return [];

  const recovered: Record<string, unknown>[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;

  for (let i = startArr + 1; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        const slice = text.slice(objStart, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            recovered.push(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore malformed individual object
        }
        objStart = -1;
      }
    }
  }

  return recovered;
}

function extractJsonArrayOrObject(raw: string): unknown {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const text = (fenced ? fenced[1] : raw).trim();
  try {
    return JSON.parse(text);
  } catch {
    // Fallback: slice outermost { ... } or [ ... ]
    const objStart = text.indexOf('{');
    const objEnd = text.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        return JSON.parse(text.slice(objStart, objEnd + 1));
      } catch {
        // continue
      }
    }
    const arrStart = text.indexOf('[');
    const arrEnd = text.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      try {
        return JSON.parse(text.slice(arrStart, arrEnd + 1));
      } catch {
        // continue
      }
    }
    const salvaged = salvageTruncatedDishObjects(text);
    return salvaged.length > 0 ? { dishes: salvaged } : null;
  }
}

function cleanString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || t.toLowerCase() === 'null' || t.toLowerCase() === 'none') {
    return null;
  }
  return t;
}

function cleanStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const item of v) {
    if (typeof item === 'string') {
      const cleaned = item.trim().toLowerCase();
      if (cleaned.length >= 2 && cleaned.length <= 40) {
        out.add(cleaned);
      }
    }
  }
  return Array.from(out);
}

export function normalizeRawExtractedItem(
  item: Record<string, unknown>,
  sourceUrl: string,
): ExtractedDish | null {
  const rawName = cleanString(item.raw_name) ?? cleanString(item.name);
  if (!rawName || rawName.length < 2 || rawName.length > 180) return null;

  const canonicalName =
    cleanString(item.canonical_name) ??
    rawName.replace(/^\s*#?[A-Z]?\d{1,3}[.)\-\s]+/, '').trim();
  if (!canonicalName) return null;

  const nativeName = cleanString(item.native_name);
  const category = cleanString(item.category);
  const description = cleanString(item.description);
  const priceRaw = cleanString(item.price_raw) ?? cleanString(item.price);

  const variants: DishVariant[] = [];
  if (Array.isArray(item.variants)) {
    for (const v of item.variants) {
      if (!v || typeof v !== 'object') continue;
      const vo = v as Record<string, unknown>;
      const label = cleanString(vo.label) ?? cleanString(vo.name);
      if (!label) continue;
      const vPriceRaw = cleanString(vo.price_raw) ?? cleanString(vo.price);
      const parsed = parsePriceCentsList(vPriceRaw);
      variants.push({
        label,
        price_raw: vPriceRaw,
        price_cents: parsed[0] ?? null,
      });
    }
  }

  const allCents = [
    ...parsePriceCentsList(priceRaw),
    ...variants
      .map((v) => v.price_cents)
      .filter((c): c is number => c !== null),
  ];

  const priceMin = allCents.length > 0 ? Math.min(...allCents) : null;
  const priceMax = allCents.length > 0 ? Math.max(...allCents) : null;

  const isAddonFlag =
    Boolean(item.is_addon) ||
    /^(add|extra|side of|substitute|sub|upgrade|modifier)\b/i.test(
      canonicalName,
    );

  return {
    raw_name: rawName,
    canonical_name: canonicalName,
    native_name: nativeName,
    category,
    description,
    price_raw:
      priceRaw ??
      (variants.length > 0
        ? variants
            .map((v) => `${v.label}${v.price_raw ? ` ${v.price_raw}` : ''}`)
            .join(' / ')
        : null),
    price_min_cents: priceMin,
    price_max_cents: priceMax,
    variants,
    is_addon: isAddonFlag,
    flavor_tags: cleanStringList(item.flavor_tags),
    dietary_tags: cleanStringList(item.dietary_tags),
    source_url: sourceUrl,
    source_urls: [sourceUrl],
  };
}

function scoreExtractedDishRichness(dish: ExtractedDish): number {
  let score = 0;
  const desc = dish.description?.trim() ?? '';
  if (desc.length > 0) {
    score += 20 + Math.min(200, desc.length) * 0.1;
  }
  if (dish.price_min_cents !== null) {
    score += 35;
  } else if (dish.price_raw && dish.price_raw.trim().length > 0) {
    score += 25;
  }
  score += Math.min(20, dish.variants.length * 3);
  score += Math.min(50, dish.flavor_tags.length * 5);
  score += Math.min(20, dish.dietary_tags.length * 2);
  if (dish.native_name && dish.native_name.trim().length > 0) {
    score += 15;
  }
  if (dish.category && dish.category.trim().length > 0) {
    score += 5;
  }
  if (!dish.is_addon) {
    score += 10;
  }
  return score;
}

function mergeExtractedDishes(
  existing: ExtractedDish,
  incoming: ExtractedDish,
): ExtractedDish {
  const incomingRicher =
    scoreExtractedDishRichness(incoming) > scoreExtractedDishRichness(existing);
  const primary = incomingRicher ? incoming : existing;
  const secondary = incomingRicher ? existing : incoming;

  const description =
    primary.description && secondary.description
      ? primary.description.length >= secondary.description.length
        ? primary.description
        : secondary.description
      : primary.description ?? secondary.description;

  const varMap = new Map<string, DishVariant>();
  for (const v of [...existing.variants, ...incoming.variants]) {
    const vk = normalizeText(v.label);
    if (!vk) continue;
    if (!varMap.has(vk) || (!varMap.get(vk)!.price_cents && v.price_cents)) {
      varMap.set(vk, v);
    }
  }

  const mins = [existing.price_min_cents, incoming.price_min_cents].filter(
    (n): n is number => n !== null,
  );
  const maxs = [existing.price_max_cents, incoming.price_max_cents].filter(
    (n): n is number => n !== null,
  );

  return {
    ...primary,
    native_name: primary.native_name ?? secondary.native_name,
    category: primary.category ?? secondary.category,
    description,
    price_raw: primary.price_raw ?? secondary.price_raw,
    price_min_cents: mins.length > 0 ? Math.min(...mins) : null,
    price_max_cents: maxs.length > 0 ? Math.max(...maxs) : null,
    variants: Array.from(varMap.values()),
    is_addon: existing.is_addon && incoming.is_addon,
    flavor_tags: Array.from(
      new Set([...existing.flavor_tags, ...incoming.flavor_tags]),
    ),
    dietary_tags: Array.from(
      new Set([...existing.dietary_tags, ...incoming.dietary_tags]),
    ),
    source_urls: Array.from(
      new Set([
        ...(existing.source_urls ?? [existing.source_url]),
        ...(incoming.source_urls ?? [incoming.source_url]),
      ]),
    ),
  };
}

/**
 * Deduplicates overlapping dishes captured across multiple menu pages/PDFs
 * (e.g., Lunch + Dinner + All-Day Menu) for a single restaurant.
 * Collapses duplicates by BOTH normalized `raw_name` and normalized `canonical_name`
 * (preventing duplicate rows when LLM extraction varies `canonical_name` for the same `raw_name`)
 * while preserving the richer record and merging metadata.
 */
export function dedupeDishesAcrossSnapshots(
  dishes: ExtractedDish[],
): ExtractedDish[] {
  const records: Array<ExtractedDish | null> = [];
  const byRaw = new Map<string, number>();
  const byCanon = new Map<string, number>();

  const redirectIndex = (fromIdx: number, toIdx: number) => {
    for (const [k, v] of byRaw.entries()) {
      if (v === fromIdx) byRaw.set(k, toIdx);
    }
    for (const [k, v] of byCanon.entries()) {
      if (v === fromIdx) byCanon.set(k, toIdx);
    }
  };

  for (const dish of dishes) {
    const normCanon = normalizeText(dish.canonical_name);
    const normRaw = normalizeText(dish.raw_name);
    if (!normCanon && !normRaw) continue;

    const cloned: ExtractedDish = {
      ...dish,
      variants: [...dish.variants],
      flavor_tags: [...dish.flavor_tags],
      dietary_tags: [...dish.dietary_tags],
      source_urls: Array.from(
        new Set(dish.source_urls ?? [dish.source_url]),
      ),
    };

    const idxRaw = normRaw ? byRaw.get(normRaw) : undefined;
    const idxCanon = normCanon ? byCanon.get(normCanon) : undefined;

    if (idxRaw === undefined && idxCanon === undefined) {
      const idx = records.length;
      records.push(cloned);
      if (normRaw) byRaw.set(normRaw, idx);
      if (normCanon) byCanon.set(normCanon, idx);
      continue;
    }

    if (idxRaw !== undefined && idxCanon !== undefined && idxRaw !== idxCanon) {
      const keepIdx = Math.min(idxRaw, idxCanon);
      const dropIdx = Math.max(idxRaw, idxCanon);
      let merged = mergeExtractedDishes(records[keepIdx]!, records[dropIdx]!);
      merged = mergeExtractedDishes(merged, cloned);
      records[keepIdx] = merged;
      records[dropIdx] = null;
      redirectIndex(dropIdx, keepIdx);
      if (normRaw) byRaw.set(normRaw, keepIdx);
      if (normCanon) byCanon.set(normCanon, keepIdx);
      continue;
    }

    const targetIdx = idxRaw ?? idxCanon!;
    records[targetIdx] = mergeExtractedDishes(records[targetIdx]!, cloned);
    if (normRaw) byRaw.set(normRaw, targetIdx);
    if (normCanon) byCanon.set(normCanon, targetIdx);
  }

  return records.filter((r): r is ExtractedDish => r !== null);
}

export interface PreparedExtractionChunk {
  sourceUrl: string;
  text: string;
}

export type PreparedExtractionResult =
  | {
      ok: true;
      combinedHash: string;
      primarySnapshotId: number;
      chunks: PreparedExtractionChunk[];
    }
  | {
      ok: false;
      combinedHash: string;
      primarySnapshotId: number;
      reason: string;
    };

export const MAX_UNIQUE_CHARS_PER_RESTAURANT = 22_000;

export function buildDishExtractionPrompt(
  restaurantName: string,
  chunkText: string,
): string {
  return [
    `Extract all menu dishes and specialty non-alcoholic drinks/desserts for "${restaurantName}" from the menu text below.`,
    'Return ONLY minified/compact valid JSON of the form {"dishes":[...]} with no markdown fences or extra prose.',
    '',
    'Each object in "dishes" must follow this schema:',
    '{"raw_name":"exact printed dish","canonical_name":"clean English/standard name","native_name":"original script/diacritics or null","category":"section or null","description":"short menu description or null","price_raw":"printed price or null","variants":[{"label":"Small","price_raw":"$13.95"}],"is_addon":false,"flavor_tags":["2-4 factual tags"],"dietary_tags":["factual tags"]}',
    '',
    'Rules:',
    '- Represent multi-size (Small/Large) or multi-protein (Chicken/Beef/Shrimp) options as ONE base dish row with a "variants" array (not separate rows).',
    '- Mark tiny add-ons/extras (e.g., "Extra noodles +$3", "Add quail egg +$2") with "is_addon": true.',
    '- Skip page navigation, restaurant addresses, hours, copyright lines, and alcoholic beer/wine/cocktail lists.',
    '- Do NOT invent dishes or ingredients not present in the menu text.',
    '',
    'MENU TEXT:',
    chunkText,
  ].join('\n');
}

export function parseDishExtractionResponse(
  rawText: string,
  sourceUrl: string,
): ExtractedDish[] {
  const parsed = extractJsonArrayOrObject(rawText);
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as Record<string, unknown>).dishes)
      ? ((parsed as Record<string, unknown>).dishes as unknown[])
      : [];

  const results: ExtractedDish[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const normalized = normalizeRawExtractedItem(
      item as Record<string, unknown>,
      sourceUrl,
    );
    if (normalized) results.push(normalized);
  }
  return results;
}

export interface BedrockConverseClientLike {
  send: BedrockRuntimeClient['send'];
  destroy?: () => void;
}

async function extractDishesFromChunk(
  client: BedrockConverseClientLike,
  restaurantName: string,
  sourceUrl: string,
  chunkText: string,
  budget: BudgetTracker,
  options: {
    modelId?: string;
    serviceTier?: BedrockServiceTier;
    pacingDelayMs?: number;
  } = {},
): Promise<ExtractedDish[]> {
  budget.assertWithinBudget();

  const modelId = options.modelId || config.bedrockModelId;
  let effectiveTier: BedrockServiceTier =
    options.serviceTier ?? config.bedrockServiceTier;
  const prompt = buildDishExtractionPrompt(restaurantName, chunkText);

  const buildCommand = (includeTier: boolean) =>
    new ConverseCommand({
      modelId,
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      inferenceConfig: {
        maxTokens: 8192,
        temperature: 0,
      },
      ...(includeTier && effectiveTier !== 'default'
        ? { serviceTier: { type: effectiveTier } }
        : {}),
    });

  let useServiceTier = effectiveTier !== 'default';
  const execute = () =>
    client.send(buildCommand(useServiceTier), {
      abortSignal: AbortSignal.timeout(config.bedrockTimeoutMs),
    });

  let response;
  const maxRetries = 6;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      response = await execute();
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        useServiceTier &&
        /serviceTier|service.?tier|validationexception/i.test(msg)
      ) {
        // Graceful fallback if a custom model override rejects serviceTier
        useServiceTier = false;
        effectiveTier = 'default';
        continue;
      }
      const isThrottle = /throttl|too many requests|429|rate exceeded|service unavailable/i.test(
        msg,
      );
      if (isThrottle && attempt < maxRetries) {
        const delayMs = Math.min(60_000, 3_000 * 2 ** attempt) + Math.random() * 1_500;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  if (!response) {
    throw new Error('Bedrock extract call failed after retries');
  }

  // Gentle pacing to smooth burst rate while relying on exponential backoff on 429
  const pacingDelayMs = options.pacingDelayMs ?? 250;
  if (pacingDelayMs > 0) {
    await new Promise((r) => setTimeout(r, pacingDelayMs));
  }

  budget.recordUsage(
    response.usage?.inputTokens ?? 0,
    response.usage?.outputTokens ?? 0,
    0,
    { serviceTier: effectiveTier, modelId },
  );

  const text = (response.output?.message?.content ?? [])
    .map((b) => ('text' in b && b.text ? b.text : ''))
    .filter(Boolean)
    .join('\n');

  return parseDishExtractionResponse(text, sourceUrl);
}

const NON_MENU_BOILERPLATE_LINE =
  /^(home|about|about us|contact|contact us|careers|jobs|privacy|privacy policy|terms|terms of service|cookies?|accept all|manage preferences|sign in|log in|login|register|cart|checkout|gift cards?|catering|reservations?|book a table|hours|location|locations|directions|instagram|facebook|twitter|tiktok|yelp|copyright|all rights reserved|skip to (main )?content|menu|order online|order now)$/i;

/**
 * $0 pre-extraction gate that skips obvious nav-only / cookie-banner / 404 stub
 * snapshots before burning Bedrock tokens. Deliberately conservative so real
 * menus without dollar signs (e.g., CJK or fine dining) still pass through.
 */
export function snapshotLooksExtractable(text: string): {
  ok: boolean;
  reason?: string;
} {
  const cleaned = text.trim();
  if (cleaned.length < 80) {
    return { ok: false, reason: 'text_too_short' };
  }

  // Price tokens ($12.95, $12, or standalone decimal menu prices like 14.50)
  const priceHits = (
    cleaned.match(/\$\s*\d{1,3}(?:\.\d{2})?|\b\d{1,3}\.\d{2}\b/g) ?? []
  ).length;
  if (priceHits >= 2) {
    return { ok: true };
  }

  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);

  const nonBoilerplate = lines.filter(
    (l) => !NON_MENU_BOILERPLATE_LINE.test(l) && !/^©/.test(l),
  );

  // Explicit menu-section or food vocabulary signal
  const hasFoodVocab =
    /\b(appetizer|appetizers|starter|starters|entree|entrees|noodle|soup|pho|ramen|rice|salad|taco|burger|sandwich|curry|dumpling|roll|rolls|sushi|sashimi|grill|bbq|chicken|beef|pork|shrimp|tofu|seafood|dessert|boba|tea|coffee|breakfast|lunch|dinner|combo|platter|specials?)\b/i.test(
      cleaned,
    );

  if (nonBoilerplate.length < 5) {
    return { ok: false, reason: 'nav_or_stub_only' };
  }
  if (priceHits === 0 && !hasFoodVocab && nonBoilerplate.length < 10) {
    return { ok: false, reason: 'no_menu_signals' };
  }

  return { ok: true };
}

export function computeSnapshotsCombinedHash(
  snapshots: MenuSnapshotRecord[],
): string {
  const sig = snapshots
    .map((s) => `${s.source_url}:${s.content_hash}`)
    .sort()
    .join('|');
  return sha256(sig);
}

/**
 * Pure $0 snapshot scoring, content-hash/line deduplication, 22,000-char cap,
 * pre-extraction extractability gate, and 4-chunk cap shared identically by
 * online `extract`, `--service-tier flex`, and Bedrock Batch `extract-batch`.
 */
export function prepareExtractionChunksForRestaurant(
  snapshots: MenuSnapshotRecord[],
): PreparedExtractionResult {
  const combinedHash = computeSnapshotsCombinedHash(snapshots);
  const primarySnapshotId = snapshots[0].id;

  const preparedSnapshots: Array<{ sourceUrl: string; text: string }> = [];
  const seenContentHashes = new Set<string>();
  const seenLines = new Set<string>();
  let restaurantCharsProcessed = 0;

  const prioritizedSnapshots = [...snapshots].sort(
    (a, b) => scoreSnapshotForExtraction(b) - scoreSnapshotForExtraction(a),
  );

  for (const snap of prioritizedSnapshots) {
    if (seenContentHashes.has(snap.content_hash)) continue;
    seenContentHashes.add(snap.content_hash);

    // Strip repeated lines (nav/footers or duplicate full-menu JSON payloads across tabs)
    const freshLines: string[] = [];
    for (const rawLine of snap.raw_text.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const isHeader =
        /^#{1,3}\s+/.test(trimmed) || /^---\s*(PAGE|TAB)/i.test(trimmed);
      const normLine = normalizeText(trimmed);
      if (!isHeader && normLine.length >= 6) {
        if (seenLines.has(normLine)) continue;
        seenLines.add(normLine);
      }
      freshLines.push(trimmed);
    }

    const uniqueText = freshLines.join('\n').trim();
    if (uniqueText.length < 40) continue;

    const remainingBudget =
      MAX_UNIQUE_CHARS_PER_RESTAURANT - restaurantCharsProcessed;
    if (remainingBudget <= 100) break;

    const boundedText =
      uniqueText.length > remainingBudget
        ? uniqueText.slice(0, remainingBudget)
        : uniqueText;
    restaurantCharsProcessed += boundedText.length;
    preparedSnapshots.push({ sourceUrl: snap.source_url, text: boundedText });
  }

  const combinedPreview = preparedSnapshots.map((p) => p.text).join('\n');
  const gate = snapshotLooksExtractable(combinedPreview);
  if (!gate.ok) {
    return {
      ok: false,
      combinedHash,
      primarySnapshotId,
      reason: `empty_menu: skipped pre-extract (${gate.reason ?? 'no_menu'})`,
    };
  }

  const chunks: PreparedExtractionChunk[] = [];
  for (const snap of preparedSnapshots) {
    if (chunks.length >= MAX_CHUNKS_PER_RESTAURANT) break;
    const splitChunks = chunkMenuText(snap.text);
    for (const chunk of splitChunks) {
      if (chunks.length >= MAX_CHUNKS_PER_RESTAURANT) break;
      chunks.push({ sourceUrl: snap.sourceUrl, text: chunk });
    }
  }

  if (chunks.length === 0) {
    return {
      ok: false,
      combinedHash,
      primarySnapshotId,
      reason: 'empty_menu: skipped pre-extract (no_chunks)',
    };
  }

  return {
    ok: true,
    combinedHash,
    primarySnapshotId,
    chunks,
  };
}

export async function runExtractStage(
  store: MenuStore,
  budget: BudgetTracker,
  options: {
    limit?: number;
    onlyGolden?: boolean;
    onlyFailed?: boolean;
    force?: boolean;
    concurrency?: number;
    restaurantIds?: number[];
    modelId?: string;
    serviceTier?: BedrockServiceTier;
    bedrockClient?: BedrockConverseClientLike;
    pacingDelayMs?: number;
    shouldStop?: () => boolean;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<ExtractStageSummary> {
  const recovered = store.recoverStuckRunningJobs('extract');
  if (recovered > 0) {
    options.onProgress?.(
      `Recovered ${recovered} interrupted extract job(s) back to pending.`,
    );
  }

  const targets = store.getRestaurantsForStage('extract', {
    limit: options.limit,
    onlyGolden: options.onlyGolden,
    onlyFailed: options.onlyFailed,
    force: options.force,
    restaurantIds: options.restaurantIds,
  });

  const summary: ExtractStageSummary = {
    processed: 0,
    extracted: 0,
    cloned: 0,
    skippedUnchanged: 0,
    failed: 0,
    totalDishes: 0,
  };

  if (targets.length === 0) return summary;

  const ownsClient = !options.bedrockClient;
  const client: BedrockConverseClientLike =
    options.bedrockClient ?? new BedrockRuntimeClient({ region: config.awsRegion });
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? config.extractConcurrency, targets.length),
  );
  let cursor = 0;
  let budgetTripped: Error | null = null;
  const inFlightHashes = new Map<string, Promise<void>>();

  const worker = async () => {
    while (true) {
      if (budgetTripped || options.shouldStop?.()) return;
      const idx = cursor++;
      if (idx >= targets.length) return;
      const r = targets[idx];

      summary.processed++;
      const snapshots = store.getSnapshotsForRestaurant(r.id);
      if (snapshots.length === 0) continue;

      const combinedHash = computeSnapshotsCombinedHash(snapshots);

      if (!options.force && store.isExtractionUnchanged(r.id, combinedHash)) {
        summary.skippedUnchanged++;
        store.updateJob(r.id, 'extract', 'done');
        continue;
      }

      // If another concurrent worker is extracting the exact same combinedHash, wait for it
      // so we can clone its dishes at $0 Bedrock cost instead of running a duplicate LLM call.
      if (!options.force) {
        const pendingHash = inFlightHashes.get(combinedHash);
        if (pendingHash) {
          await pendingHash;
        }
      }

      // $0 cross-restaurant reuse: identical snapshot content hash (same brand) OR extracted regional sibling
      if (!options.force) {
        const reused = store.tryReuseSiblingMenu(r, {
          combinedHash,
          primarySnapshotId: snapshots[0].id,
          requireExtracted: true,
        });
        if (reused) {
          summary.extracted++;
          summary.cloned++;
          summary.totalDishes += reused.count;
          options.onProgress?.(
            `[extract:clone] ${r.name} -> ${reused.count} dishes ($0 reused from ${reused.sourceName})`,
          );
          continue;
        }
      }

      const hashLock: { release?: () => void } = {};
      if (!inFlightHashes.has(combinedHash)) {
        const lockPromise = new Promise<void>((resolve) => {
          hashLock.release = resolve;
        });
        inFlightHashes.set(combinedHash, lockPromise);
      }

      store.updateJob(r.id, 'extract', 'running');
      try {
        const prepared = prepareExtractionChunksForRestaurant(snapshots);
        if (!prepared.ok) {
          summary.failed++;
          store.updateRestaurantCrawlStatus(r.id, 'failed', prepared.reason);
          store.updateJob(r.id, 'extract', 'failed', prepared.reason);
          options.onProgress?.(`[extract:skip-empty] ${r.name} -> ${prepared.reason}`);
          continue;
        }

        const allExtracted: ExtractedDish[] = [];
        for (const chunk of prepared.chunks) {
          if (options.shouldStop?.()) break;
          const dishes = await extractDishesFromChunk(
            client,
            r.name,
            chunk.sourceUrl,
            chunk.text,
            budget,
            {
              modelId: options.modelId,
              serviceTier: options.serviceTier,
              pacingDelayMs: options.pacingDelayMs,
            },
          );
          allExtracted.push(...dishes);
        }

        const deduped = dedupeDishesAcrossSnapshots(allExtracted);
        if (deduped.length === 0) {
          // Never mark 0-dish extractions as 'extracted' — mark failed(empty_menu)
          // so they stay visible for --only-failed retries or SerpApi Tier 4 backfill.
          const reason = 'empty_menu: 0 dishes extracted from captured snapshots';
          summary.failed++;
          store.updateRestaurantCrawlStatus(r.id, 'failed', reason);
          store.updateJob(r.id, 'extract', 'failed', reason);
          options.onProgress?.(`[extract:empty] ${r.name} -> 0 dishes (marked failed/empty_menu)`);
          continue;
        }

        const savedCount = store.replaceDishesForRestaurant(
          r.id,
          prepared.primarySnapshotId,
          prepared.combinedHash,
          deduped,
        );

        summary.extracted++;
        summary.totalDishes += savedCount;
        store.updateRestaurantCrawlStatus(r.id, 'extracted', null);
        store.updateJob(r.id, 'extract', 'done');
        options.onProgress?.(
          `[extract:ok] ${r.name} -> ${savedCount} dishes (from ${snapshots.length} snapshot(s))`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof Error && err.name === 'BudgetCapError') {
          store.updateJob(r.id, 'extract', 'failed', 'budget_cap_reached');
          summary.failed++;
          budgetTripped = err;
          return;
        }
        summary.failed++;
        store.updateRestaurantCrawlStatus(
          r.id,
          'failed',
          `extract_error: ${msg.slice(0, 180)}`,
        );
        store.updateJob(r.id, 'extract', 'failed', msg.slice(0, 200));
        options.onProgress?.(`[extract:error] ${r.name} -> ${msg.slice(0, 140)}`);
      } finally {
        if (hashLock.release) {
          inFlightHashes.delete(combinedHash);
          hashLock.release();
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    if (ownsClient) {
      client.destroy?.();
    }
  }

  if (budgetTripped) {
    throw budgetTripped;
  }

  return summary;
}
