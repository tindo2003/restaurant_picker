import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { config, estimateBedrockCostUsd } from '../config.js';
import type {
  DishEnrichmentUpdate,
  DishForEnrichmentRow,
  MenuStore,
} from '../db/store.js';
import { estimateHaikuCostUsd, type BudgetTracker } from '../budget.js';
import {
  DISH_FORMATS,
  DISH_FORMAT_SET,
  type DishFormat,
} from '../types.js';
import { normalizeText } from '../utils/text.js';

export type EnrichTier = 'tier1_nova' | 'tier2_haiku';

export const DEFAULT_HAIKU_MODEL_ID =
  'us.anthropic.claude-haiku-4-5-20251001-v1:0';

export interface EnrichBatchInputItem {
  key: string;
  raw_name: string;
  canonical_name: string;
  native_name: string | null;
  category: string | null;
  description: string | null;
}

export interface EnrichBatchResultItem {
  key: string;
  canonical_concept?: string | null;
  aliases?: string[];
  dish_format?: string | null;
  vibe_cues?: string | null;
  repaired_canonical_name?: string | null;
}

export interface EnrichInvokeResult {
  items: EnrichBatchResultItem[];
  inputTokens: number;
  outputTokens: number;
}

export type EnrichInvokeBatchFn = (params: {
  tier: EnrichTier;
  modelId: string;
  items: EnrichBatchInputItem[];
}) => Promise<EnrichInvokeResult>;

export interface EnrichStageOptions {
  limit?: number;
  force?: boolean;
  onlyGolden?: boolean;
  dryRun?: boolean;
  batchSize?: number;
  concurrency?: number;
  novaModelId?: string;
  haikuModelId?: string;
  restaurantIds?: number[];
  shouldStop?: () => boolean;
  onProgress?: (msg: string) => void;
  invokeBatchFn?: EnrichInvokeBatchFn;
}

export interface EnrichStageSummary {
  dryRun: boolean;
  novaModelId: string;
  haikuModelId: string;
  candidateDishRows: number;
  uniqueDishKeys: number;
  selectedUniqueKeys: number;
  tier1NovaKeys: number;
  tier2HaikuKeys: number;
  tier1Batches: number;
  tier2Batches: number;
  enrichedKeys: number;
  rowsUpdated: number;
  repairedNames: number;
  invalidFormatCount: number;
  rejectedItems: number;
  failedBatches: number;
  ftsRebuiltRows: number;
  novaInputTokens: number;
  novaOutputTokens: number;
  haikuInputTokens: number;
  haikuOutputTokens: number;
  estimatedCostUsd: number;
}

interface UniqueDishGroup {
  key: string;
  tier: EnrichTier;
  representative: DishForEnrichmentRow;
  dishIds: number[];
}

// Typographic punctuation that does NOT indicate a non-English dish name
const BENIGN_NON_ASCII_PUNCT =
  /[\u00A0\u00AE\u00B7\u00BC-\u00BE\u2010-\u2027\u2030-\u203A\u2122]/g;

// Known non-English culinary tokens (diacritic-stripped lowercase) that require
// Tier 2 Claude Haiku 4.5 cultural/culinary accuracy even if written in ASCII.
const NON_ENGLISH_CULINARY_REGEX =
  /\b(pho|bun|banh|com tam|com chien|com ga|hu tieu|mi quang|sup cua|bo kho|bo luc lac|goi cuon|cha gio|cha ca|cao lau|chao|xoi|che ba mau|canh chua|thit kho|ca kho|nem nuong|ramen|tonkotsu|shoyu|shio|miso|udon|soba|katsu|tonkatsu|donburi|oyakodon|gyudon|katsudon|unadon|gyoza|takoyaki|okonomiyaki|yakitori|chirashi|omakase|sashimi|nigiri|maki|tempura|teriyaki|unagi|karaage|onigiri|matcha|bibimbap|bulgogi|jjigae|soondubu|sundubu|tteokbokki|japchae|kimchi|galbi|kalbi|samgyeopsal|naengmyeon|jajangmyeon|jjamppong|bossam|gamjatang|seolleongtang|gimbap|kimbap|dakgalbi|samgyetang|pajeon|haemul|xiaolongbao|xiao long bao|baozi|jiaozi|wonton|mapo|dandan|dan dan|char siu|siu mai|har gow|cheung fun|chow fun|hor fun|chow mein|lo mein|congee|jook|lu rou fan|niu rou mian|gua bao|zha jiang|mala|shabu|sukiyaki|dim sum|laksa|nasi|rendang|satay|pad thai|pad see ew|pad kra pao|tom yum|tom kha|som tum|khao soi|larb|massaman|panang|biryani|tikka|masala|dosa|idli|uttapam|samosa|chaat|paneer|palak|saag|vindaloo|korma|rogan josh|tandoori|naan|paratha|dal|makhani|momo|mohinga|laphet|pupusa|birria|carnitas|al pastor|carne asada|barbacoa|chilaquiles|pozole|menudo|mole|ceviche|aguachile|tamale|elote|huarache|sope|tlayuda|empanada|arepa|quesabirria|michelada|horchata|shawarma|falafel|kebab|kabob|tahdig|ghormeh|koobideh|manakeesh|kibbeh|shakshuka|khachapuri|pierogi|borscht|pelmeni|cioppino|paella|risotto|gnocchi|carbonara|cacio|arancini|bolognese|osso buco|tiramisu|cannoli|baklava|kunafa|knafeh|boba|taro)\b/i;

// Leading menu item number prefixes: "A1. ", "B12) ", "#14 ", "12. ", "No. 5 - ", "S-3: "
const MENU_PREFIX_REGEX =
  /^\s*(?:(?:no\.?\s*)?#?[a-z]{0,2}\d{1,3}[a-z]?\s*[.):\-–—]+\s*|(?:no\.?\s*|#)[a-z]{0,2}\d{1,3}[a-z]?\s+|[a-z]\d{1,3}\s+)/i;

// Trailing parenthesized or bare size/portion suffixes
const PAREN_SIZE_SUFFIX_REGEX =
  /\s*\(\s*(?:small|sm|s|medium|med|m|large|lg|l|x-?large|xl|xxl|regular|reg|mini|half|full|solo|individual|share|family|s\/l|s\/m\/l|small\s*\/\s*large|nho|nhỏ|lon|lớn|vua|vừa|\d+\s*(?:pcs?|pieces?|oz))\s*\)\s*$/i;

const BARE_SIZE_SUFFIX_REGEX =
  /\s*(?:[-/|,]+\s*|\s+)(?:small|sm|medium|med|large|lg|x-?large|xl|xxl|regular|reg|mini|half\s+order|full\s+order|s\/l|s\/m\/l)\s*$/i;

/**
 * Strips menu numbering prefixes (e.g., `A1. `, `#12 `) and size suffixes
 * (e.g., `(Large)`, `Small`) and normalizes to a cross-restaurant dish key.
 */
export function buildEnrichDishKey(dish: {
  raw_name: string;
  canonical_name: string;
}): string {
  const stripDecorations = (input: string): string => {
    let s = input.trim();
    // Strip up to 2 nested menu prefixes (e.g., "#12 A1. ...")
    for (let i = 0; i < 2; i++) {
      const next = s.replace(MENU_PREFIX_REGEX, '').trim();
      if (next === s || next.length === 0) break;
      s = next;
    }
    // Strip trailing size suffixes iteratively
    for (let i = 0; i < 3; i++) {
      const withoutParen = s.replace(PAREN_SIZE_SUFFIX_REGEX, '').trim();
      const withoutBare = withoutParen.replace(BARE_SIZE_SUFFIX_REGEX, '').trim();
      if (withoutBare === s || withoutBare.length === 0) break;
      s = withoutBare;
    }
    return normalizeText(s);
  };

  const fromRaw = stripDecorations(dish.raw_name);
  if (fromRaw && !/^\d+$/.test(fromRaw) && fromRaw.length >= 2) {
    return fromRaw;
  }
  const fromCanon = stripDecorations(dish.canonical_name);
  if (fromCanon) return fromCanon;
  return normalizeText(dish.raw_name) || normalizeText(dish.canonical_name);
}

function isNonEnglishDishName(dish: {
  raw_name: string;
  canonical_name: string;
  native_name?: string | null;
}): boolean {
  const combinedNames = `${dish.raw_name} ${dish.canonical_name} ${dish.native_name ?? ''}`;
  const withoutBenign = combinedNames.replace(BENIGN_NON_ASCII_PUNCT, '');
  if (/[^\x00-\x7F]/.test(withoutBenign)) {
    return true;
  }

  const nativeName = dish.native_name?.trim() ?? '';
  if (
    nativeName.length > 0 &&
    normalizeText(nativeName) !== normalizeText(dish.canonical_name)
  ) {
    return true;
  }

  const normNames = normalizeText(`${dish.raw_name} ${dish.canonical_name}`);
  return NON_ENGLISH_CULINARY_REGEX.test(normNames);
}

/**
 * Two-tier enrichment router:
 * - `tier2_haiku` (Claude Haiku 4.5): Non-English dish names (diacritics, CJK, non-ASCII letters,
 *   distinct native_name, or known non-English culinary tokens) OR any dish missing a description.
 * - `tier1_nova` (Nova 2 Lite): English dish names that already have a non-empty description.
 */
export function classifyEnrichTier(dish: {
  raw_name: string;
  canonical_name: string;
  native_name?: string | null;
  description?: string | null;
}): EnrichTier {
  const desc = dish.description?.trim() ?? '';
  if (desc.length === 0) {
    return 'tier2_haiku';
  }
  if (isNonEnglishDishName(dish)) {
    return 'tier2_haiku';
  }
  return 'tier1_nova';
}

function getConfiguredHaikuModelId(override?: string): string {
  if (override && override.trim()) return override.trim();
  const fromConfig = (config as { enrichHaikuModelId?: string }).enrichHaikuModelId;
  if (fromConfig && fromConfig.trim()) return fromConfig.trim();
  const fromEnv = process.env.ENRICH_HAIKU_MODEL_ID;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return DEFAULT_HAIKU_MODEL_ID;
}

function estimateTierCostUsd(
  tier: EnrichTier,
  inputTokens: number,
  outputTokens: number,
): number {
  if (tier === 'tier1_nova') {
    return estimateBedrockCostUsd(inputTokens, outputTokens, 0);
  }
  return estimateHaikuCostUsd(inputTokens, outputTokens);
}

function scoreRepresentative(row: DishForEnrichmentRow): number {
  let score = 0;
  const desc = row.description?.trim() ?? '';
  if (desc.length > 0) score += 20 + Math.min(200, desc.length) * 0.1;
  if (row.native_name?.trim()) score += 15;
  if (row.category?.trim()) score += 5;
  return score;
}

function groupDishesByKey(rows: DishForEnrichmentRow[]): UniqueDishGroup[] {
  const byKey = new Map<string, UniqueDishGroup & { hasNonEnglish: boolean }>();

  for (const row of rows) {
    const key = buildEnrichDishKey(row);
    if (!key) continue;

    const nonEnglish = isNonEnglishDishName(row);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        tier: classifyEnrichTier(row),
        representative: row,
        dishIds: [row.id],
        hasNonEnglish: nonEnglish,
      });
      continue;
    }

    existing.dishIds.push(row.id);
    if (nonEnglish) existing.hasNonEnglish = true;
    if (scoreRepresentative(row) > scoreRepresentative(existing.representative)) {
      existing.representative = row;
    }
  }

  const out: UniqueDishGroup[] = [];
  for (const group of byKey.values()) {
    const finalTier: EnrichTier =
      group.hasNonEnglish || !group.representative.description?.trim()
        ? 'tier2_haiku'
        : 'tier1_nova';
    out.push({
      key: group.key,
      tier: finalTier,
      representative: group.representative,
      dishIds: group.dishIds,
    });
  }

  return out;
}

function cleanOptionalText(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null;
  const cleaned = val.replace(/\s+/g, ' ').trim();
  if (
    cleaned.length < 2 ||
    cleaned.length > maxLen ||
    cleaned.toLowerCase() === 'null' ||
    cleaned.toLowerCase() === 'none'
  ) {
    return null;
  }
  return cleaned;
}

function cleanAliases(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of val) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 2 || cleaned.length > 80) continue;
    const dedupeKey = cleaned.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(cleaned);
    if (out.length >= 12) break;
  }
  return out;
}

export interface ValidatedEnrichItem {
  valid: boolean;
  invalidFormat: boolean;
  canonical_concept: string | null;
  aliases: string[];
  dish_format: DishFormat | null;
  vibe_cues: string | null;
  repaired_canonical_name: string | null;
}

export function validateEnrichResultItem(
  item: EnrichBatchResultItem,
  existingCanonicalName?: string,
): ValidatedEnrichItem {
  const canonical_concept = cleanOptionalText(item.canonical_concept, 100);
  const aliases = cleanAliases(item.aliases);
  const vibe_cues = cleanOptionalText(item.vibe_cues, 240);

  let dish_format: DishFormat | null = null;
  let invalidFormat = false;
  if (item.dish_format !== undefined && item.dish_format !== null && item.dish_format !== '') {
    if (typeof item.dish_format === 'string') {
      const normalized = item.dish_format.trim().toLowerCase();
      if (DISH_FORMAT_SET.has(normalized)) {
        dish_format = normalized as DishFormat;
      } else {
        invalidFormat = true;
      }
    } else {
      invalidFormat = true;
    }
  }

  let repaired_canonical_name = cleanOptionalText(
    item.repaired_canonical_name,
    140,
  );
  if (
    repaired_canonical_name &&
    existingCanonicalName &&
    normalizeText(repaired_canonical_name) === normalizeText(existingCanonicalName)
  ) {
    repaired_canonical_name = null;
  }

  const hasUsefulContent = Boolean(
    canonical_concept ||
      dish_format ||
      vibe_cues ||
      aliases.length > 0 ||
      repaired_canonical_name,
  );

  return {
    valid: hasUsefulContent,
    invalidFormat,
    canonical_concept,
    aliases,
    dish_format,
    vibe_cues,
    repaired_canonical_name,
  };
}

function buildEnrichPrompt(items: EnrichBatchInputItem[]): string {
  const formatList = DISH_FORMATS.join(', ');
  return [
    'You are a culinary taxonomy and multilingual menu specialist for Bay Area restaurants.',
    'Enrich each unique dish below with normalized search metadata.',
    'Return ONLY valid JSON of the form {"items":[...]} with NO markdown fences and NO extra prose.',
    '',
    'For EACH input dish, output one object with this exact schema:',
    '{"key":"<exact input key>","canonical_concept":"<short unified dish concept>","aliases":["<2-8 concise multilingual/transliterated/English search aliases>"],"dish_format":"<one value from allowed list>","vibe_cues":"<5-18 word sensory/texture/broth/mood phrase>","repaired_canonical_name":null}',
    '',
    `Allowed dish_format enum values (MUST be one of these exact strings): ${formatList}`,
    '',
    'Rules:',
    '- canonical_concept: unify spelling/diacritic/size variants across restaurants (e.g., "Súp Cua" for "Soup Măng Cua" and "Súp Măng Cua Chay"; "Bún Bò Huế" for "Spicy Hue Beef Noodle Soup"; "Xiao Long Bao" for "Pork Soup Dumplings").',
    '- aliases: include common English names, native script, and diacritic-free transliterations people search for (e.g., ["sup cua", "crab asparagus soup", "vietnamese crab soup"] or ["stinky tofu", "chou doufu", "臭豆腐"]). Exclude prices, menu numbers, and restaurant names.',
    '- vibe_cues: describe flavor, texture, broth/temperature, and craving vibe (e.g., "silky rich umami crab egg-drop broth, warm comforting starter"). Never mention restaurant names.',
    '- repaired_canonical_name: MUST be null UNLESS canonical_name is a blatant mistranslation or garbled extraction error (e.g., "Snail Claypot" for "Bánh Canh"); if blatant error, provide the accurate standard English dish name.',
    '- Never hallucinate ingredients contradicted by the dish name or description.',
    '',
    'INPUT DISHES:',
    JSON.stringify(items),
  ].join('\n');
}

function parseEnrichJsonResponse(raw: string): EnrichBatchResultItem[] {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const text = (fenced ? fenced[1] : raw).trim();

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const objStart = text.indexOf('{');
    const objEnd = text.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        parsed = JSON.parse(text.slice(objStart, objEnd + 1));
      } catch {
        // continue
      }
    }
    if (!parsed) {
      const arrStart = text.indexOf('[');
      const arrEnd = text.lastIndexOf(']');
      if (arrStart !== -1 && arrEnd > arrStart) {
        try {
          parsed = JSON.parse(text.slice(arrStart, arrEnd + 1));
        } catch {
          // continue
        }
      }
    }
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? Array.isArray((parsed as Record<string, unknown>).items)
        ? ((parsed as Record<string, unknown>).items as unknown[])
        : Array.isArray((parsed as Record<string, unknown>).dishes)
          ? ((parsed as Record<string, unknown>).dishes as unknown[])
          : []
      : [];

  return rawList.filter(
    (x): x is EnrichBatchResultItem =>
      Boolean(x && typeof x === 'object' && typeof (x as Record<string, unknown>).key === 'string'),
  );
}

function createBedrockInvokeBatchFn(
  client: BedrockRuntimeClient,
): EnrichInvokeBatchFn {
  return async ({ modelId, items }) => {
    const shortIdToKey = new Map<string, string>();
    const promptItems = items.map((item, idx) => {
      const shortId = `k${idx}`;
      shortIdToKey.set(shortId, item.key);
      return { ...item, key: shortId };
    });
    const prompt = buildEnrichPrompt(promptItems);
    const cmd = new ConverseCommand({
      modelId,
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      inferenceConfig: {
        maxTokens: 6144,
        temperature: 0,
      },
    });

    let response;
    const maxRetries = 6;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        response = await client.send(cmd, {
          abortSignal: AbortSignal.timeout(config.bedrockTimeoutMs),
        });
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isThrottle =
          /throttl|too many requests|429|rate exceeded|service unavailable/i.test(
            msg,
          );
        if (isThrottle && attempt < maxRetries) {
          const delayMs =
            Math.min(60_000, 3_000 * 2 ** attempt) + Math.random() * 1_500;
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
    }

    if (!response) {
      throw new Error(`Bedrock enrich call failed after retries (${modelId})`);
    }

    // Gentle pacing to smooth burst rate
    await new Promise((r) => setTimeout(r, 200));

    const text = (response.output?.message?.content ?? [])
      .map((b) => ('text' in b && b.text ? b.text : ''))
      .filter(Boolean)
      .join('\n');

    const parsedItems = parseEnrichJsonResponse(text).map((entry) => {
      const rawKey = typeof entry.key === 'string' ? entry.key.trim() : '';
      const mappedKey = shortIdToKey.get(rawKey) ?? rawKey;
      return { ...entry, key: mappedKey };
    });

    return {
      items: parsedItems,
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
    };
  };
}

/**
 * Two-Tier Offline Unique-Dish Enrichment Stage:
 * 1. Deduplicates unenriched main dishes (`is_addon = 0`) across restaurants by stripped dish key.
 * 2. Routes English+description dishes to Tier 1 (Nova 2 Lite) and non-English or description-less
 *    dishes to Tier 2 (Claude Haiku 4.5).
 * 3. Batches ~20–25 unique dishes per LLM call, validates `dish_format` against `DISH_FORMATS`,
 *    writes updates transactionally per batch, tracks spend via `BudgetTracker`, and rebuilds FTS5.
 */
export async function runEnrichStage(
  store: MenuStore,
  budget: BudgetTracker,
  options: EnrichStageOptions = {},
): Promise<EnrichStageSummary> {
  const dryRun = Boolean(options.dryRun);
  const novaModelId = options.novaModelId ?? config.bedrockModelId;
  const haikuModelId = getConfiguredHaikuModelId(options.haikuModelId);
  const batchSize = Math.max(1, Math.min(30, options.batchSize ?? 22));

  const candidateRows = store.getDishesForEnrichment({
    force: options.force,
    onlyGolden: options.onlyGolden,
    restaurantIds: options.restaurantIds,
  });

  const allGroups = groupDishesByKey(candidateRows);
  const selectedGroups =
    options.limit && options.limit > 0
      ? allGroups.slice(0, options.limit)
      : allGroups;

  const tier1Groups = selectedGroups.filter((g) => g.tier === 'tier1_nova');
  const tier2Groups = selectedGroups.filter((g) => g.tier === 'tier2_haiku');

  const chunkGroups = (groups: UniqueDishGroup[]): UniqueDishGroup[][] => {
    const out: UniqueDishGroup[][] = [];
    for (let i = 0; i < groups.length; i += batchSize) {
      out.push(groups.slice(i, i + batchSize));
    }
    return out;
  };

  const tier1Batches = chunkGroups(tier1Groups);
  const tier2Batches = chunkGroups(tier2Groups);

  const summary: EnrichStageSummary = {
    dryRun,
    novaModelId,
    haikuModelId,
    candidateDishRows: candidateRows.length,
    uniqueDishKeys: allGroups.length,
    selectedUniqueKeys: selectedGroups.length,
    tier1NovaKeys: tier1Groups.length,
    tier2HaikuKeys: tier2Groups.length,
    tier1Batches: tier1Batches.length,
    tier2Batches: tier2Batches.length,
    enrichedKeys: 0,
    rowsUpdated: 0,
    repairedNames: 0,
    invalidFormatCount: 0,
    rejectedItems: 0,
    failedBatches: 0,
    ftsRebuiltRows: 0,
    novaInputTokens: 0,
    novaOutputTokens: 0,
    haikuInputTokens: 0,
    haikuOutputTokens: 0,
    estimatedCostUsd: 0,
  };

  options.onProgress?.(
    `[enrich] Candidate main dishes: ${candidateRows.length} -> ${allGroups.length} unique keys (selected=${selectedGroups.length} | Tier1 Nova=${tier1Groups.length} [${tier1Batches.length} batches] | Tier2 Haiku=${tier2Groups.length} [${tier2Batches.length} batches])`,
  );

  if (dryRun || selectedGroups.length === 0) {
    return summary;
  }

  const ownedClient = options.invokeBatchFn
    ? null
    : new BedrockRuntimeClient({ region: config.awsRegion });
  const invokeBatch =
    options.invokeBatchFn ?? createBedrockInvokeBatchFn(ownedClient!);

  interface BatchJob {
    tier: EnrichTier;
    modelId: string;
    groups: UniqueDishGroup[];
    batchIndex: number;
    totalForTier: number;
  }

  const tier1Jobs: BatchJob[] = tier1Batches.map((groups, idx) => ({
    tier: 'tier1_nova' as const,
    modelId: novaModelId,
    groups,
    batchIndex: idx + 1,
    totalForTier: tier1Batches.length,
  }));
  const tier2Jobs: BatchJob[] = tier2Batches.map((groups, idx) => ({
    tier: 'tier2_haiku' as const,
    modelId: haikuModelId,
    groups,
    batchIndex: idx + 1,
    totalForTier: tier2Batches.length,
  }));

  const perTierConcurrency = Math.max(1, options.concurrency ?? 2);
  let budgetTripped: Error | null = null;

  const runTierQueue = async (tierJobs: BatchJob[]) => {
    if (tierJobs.length === 0) return;
    let cursor = 0;
    const workers = Math.min(perTierConcurrency, tierJobs.length);

    const worker = async () => {
      while (true) {
        if (budgetTripped || options.shouldStop?.()) return;
        const idx = cursor++;
        if (idx >= tierJobs.length) return;
        const job = tierJobs[idx];

        try {
          budget.assertWithinBudget();
        } catch (err) {
          budgetTripped = err instanceof Error ? err : new Error(String(err));
          return;
        }

        const inputItems: EnrichBatchInputItem[] = job.groups.map((g) => ({
          key: g.key,
          raw_name: g.representative.raw_name,
          canonical_name: g.representative.canonical_name,
          native_name: g.representative.native_name,
          category: g.representative.category,
          description: g.representative.description,
        }));
        const groupByKey = new Map<string, UniqueDishGroup>();
        for (const g of job.groups) groupByKey.set(g.key, g);

        try {
          const res = await invokeBatch({
            tier: job.tier,
            modelId: job.modelId,
            items: inputItems,
          });

          if (job.tier === 'tier1_nova') {
            budget.recordUsage(res.inputTokens, res.outputTokens, 0);
            summary.novaInputTokens += Math.max(0, res.inputTokens);
            summary.novaOutputTokens += Math.max(0, res.outputTokens);
          } else {
            budget.recordHaikuUsage(res.inputTokens, res.outputTokens);
            summary.haikuInputTokens += Math.max(0, res.inputTokens);
            summary.haikuOutputTokens += Math.max(0, res.outputTokens);
          }
          summary.estimatedCostUsd =
            estimateTierCostUsd(
              'tier1_nova',
              summary.novaInputTokens,
              summary.novaOutputTokens,
            ) +
            estimateTierCostUsd(
              'tier2_haiku',
              summary.haikuInputTokens,
              summary.haikuOutputTokens,
            );

          const updates: DishEnrichmentUpdate[] = [];
          const seenKeys = new Set<string>();

          for (const item of res.items) {
            const itemKey = typeof item.key === 'string' ? item.key.trim() : '';
            const group = groupByKey.get(itemKey);
            if (!group || seenKeys.has(itemKey)) continue;
            seenKeys.add(itemKey);

            const validated = validateEnrichResultItem(
              item,
              group.representative.canonical_name,
            );
            if (validated.invalidFormat) {
              summary.invalidFormatCount++;
            }
            if (!validated.valid) {
              summary.rejectedItems++;
              continue;
            }

            if (validated.repaired_canonical_name) {
              summary.repairedNames++;
            }

            updates.push({
              dishIds: group.dishIds,
              canonical_concept: validated.canonical_concept,
              aliases: validated.aliases,
              dish_format: validated.dish_format,
              vibe_cues: validated.vibe_cues,
              repaired_canonical_name: validated.repaired_canonical_name,
            });
          }

          if (updates.length > 0) {
            const updatedCount = store.applyDishEnrichmentsBatch(updates);
            summary.enrichedKeys += updates.length;
            summary.rowsUpdated += updatedCount;
          }

          options.onProgress?.(
            `[enrich:${job.tier}] Batch ${job.batchIndex}/${job.totalForTier}: +${updates.length}/${job.groups.length} keys -> ${summary.rowsUpdated} rows updated (~$${summary.estimatedCostUsd.toFixed(4)})`,
          );
        } catch (err) {
          if (err instanceof Error && err.name === 'BudgetCapError') {
            budgetTripped = err;
            return;
          }
          summary.failedBatches++;
          const msg = err instanceof Error ? err.message : String(err);
          options.onProgress?.(
            `[enrich:${job.tier}] Batch ${job.batchIndex}/${job.totalForTier} FAILED: ${msg.slice(0, 160)}`,
          );
        }
      }
    };

    await Promise.all(Array.from({ length: workers }, () => worker()));
  };

  try {
    await Promise.all([runTierQueue(tier1Jobs), runTierQueue(tier2Jobs)]);
  } finally {
    ownedClient?.destroy();
    if (summary.rowsUpdated > 0) {
      summary.ftsRebuiltRows = store.rebuildFts();
      options.onProgress?.(
        `[enrich] Rebuilt FTS5 indexes for ${summary.ftsRebuiltRows} dish rows.`,
      );
    }
  }

  if (budgetTripped) {
    throw budgetTripped;
  }

  return summary;
}
