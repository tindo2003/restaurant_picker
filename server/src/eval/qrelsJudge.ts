import fs from 'node:fs';
import path from 'node:path';
import {
  invokeBedrockJsonWithMeta,
  isBedrockConfigured,
  runWithBedrockUsageScope,
} from '../services/bedrock.js';
import { normalizeText } from '../utils/text.js';

export type QrelGrade = 0 | 1 | 2 | 3;

export interface QrelEntry {
  grade: QrelGrade;
  reason: string;
  judgeModel: string;
  rubricVersion: string;
  dishName: string;
  judgedAt: string;
}

export interface QrelsStoreFile {
  schemaVersion: 1;
  rubricVersion: string;
  updatedAt: string;
  /** Key format: `${normalizedQuery}::${dishSignatureHash}` (sorted deterministically on save) */
  entries: Record<string, QrelEntry>;
}

export const QRELS_RUBRIC_VERSION = 'v1';

/**
 * Distinct frontier judge model order to avoid self-judging production Haiku 4.5 / Nova 2 Lite.
 */
export const FRONTIER_JUDGE_MODEL_ORDER = [
  'deepseek.v3.2',
  'us.anthropic.claude-sonnet-4-6',
];

export function makeQrelKey(query: string, dishSignatureHash: string): string {
  return `${normalizeText(query)}::${dishSignatureHash}`;
}

export function loadQrelsStore(filePath: string): QrelsStoreFile {
  if (!fs.existsSync(filePath)) {
    return {
      schemaVersion: 1,
      rubricVersion: QRELS_RUBRIC_VERSION,
      updatedAt: new Date().toISOString(),
      entries: {},
    };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as QrelsStoreFile;
  return {
    schemaVersion: 1,
    rubricVersion: parsed.rubricVersion || QRELS_RUBRIC_VERSION,
    updatedAt: parsed.updatedAt || new Date().toISOString(),
    entries: parsed.entries ?? {},
  };
}

/**
 * Saves the pooled qrels JSON with deterministically sorted keys for clean git diffs.
 */
export function saveQrelsStore(filePath: string, store: QrelsStoreFile): void {
  const sortedEntries: Record<string, QrelEntry> = {};
  for (const key of Object.keys(store.entries).sort()) {
    sortedEntries[key] = store.entries[key];
  }
  const out: QrelsStoreFile = {
    schemaVersion: 1,
    rubricVersion: store.rubricVersion,
    updatedAt: new Date().toISOString(),
    entries: sortedEntries,
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(out, null, 2) + '\n', 'utf8');
}

export interface QrelsCandidateDish {
  restaurant: string;
  dishName: string;
  canonicalName: string;
  description: string | null;
  signatureHash: string;
}

export interface QrelsCaseInput {
  caseId: string;
  query: string;
  category: string;
  topDishes: QrelsCandidateDish[];
}

export interface QrelsScoreResult {
  precisionAt5: number;
  ndcgAt10: number;
  judgedPairs: number;
  newlyJudgedPairs: number;
  judgeCostUsd: number;
  perCase: Array<{
    caseId: string;
    query: string;
    precisionAt5: number;
    ndcgAt10: number;
    grades: Array<{ dishName: string; grade: QrelGrade | null }>;
  }>;
}

export type QrelBatchJudgeFn = (params: {
  query: string;
  category: string;
  dishes: QrelsCandidateDish[];
}) => Promise<{
  grades: Map<string, { grade: QrelGrade; reason: string }>;
  modelId: string;
  costUsd: number;
}>;

interface RawQrelJudgeResponse {
  grades?: Array<{
    id?: string | number;
    grade?: number;
    reason?: string;
  }>;
}

export async function defaultBedrockQrelJudge(params: {
  query: string;
  category: string;
  dishes: QrelsCandidateDish[];
}): Promise<{
  grades: Map<string, { grade: QrelGrade; reason: string }>;
  modelId: string;
  costUsd: number;
}> {
  const grades = new Map<string, { grade: QrelGrade; reason: string }>();
  if (!isBedrockConfigured() || params.dishes.length === 0) {
    return { grades, modelId: 'unconfigured', costUsd: 0 };
  }

  const lines = params.dishes
    .map(
      (d, idx) =>
        `${idx + 1}. "${d.dishName}" (canonical: ${d.canonicalName}${
          d.description ? ` | desc: ${d.description.slice(0, 120)}` : ''
        })`,
    )
    .join('\n');

  const systemPrompt =
    'You are a strict culinary search relevance evaluator for San Francisco Bay Area restaurant menus. Return ONLY valid JSON with no markdown prose.';
  const userPrompt = [
    `User query: "${params.query}" (category: ${params.category})`,
    '',
    'Grade each returned menu item on a 0-3 TREC relevance scale:',
    '- 3: Exact requested dish match OR bullseye vibe/craving match',
    '- 2: Acceptable close variant of the exact dish OR strong vibe match',
    '- 1: Related culinary cousin (worthy of similar_dish, NOT confirmed_menu)',
    '- 0: Irrelevant, wrong dish category, or false positive',
    '',
    'Items:',
    lines,
    '',
    'Return ONLY JSON: {"grades":[{"id":1,"grade":0|1|2|3,"reason":"<= 12 words"}]}',
  ].join('\n');

  const res = await invokeBedrockJsonWithMeta<RawQrelJudgeResponse>(
    systemPrompt,
    userPrompt,
    Math.min(1200, params.dishes.length * 45 + 180),
    {
      modelOrder: FRONTIER_JUDGE_MODEL_ORDER,
      temperature: 0.0,
      timeoutMs: 25_000,
    },
  );

  if (!res || !Array.isArray(res.data?.grades)) {
    return { grades, modelId: res?.modelId ?? 'failed', costUsd: res?.estimatedCostUsd ?? 0 };
  }

  for (const item of res.data.grades) {
    const idx = Number(item.id) - 1;
    const rawGrade = Number(item.grade);
    if (
      Number.isInteger(idx) &&
      idx >= 0 &&
      idx < params.dishes.length &&
      [0, 1, 2, 3].includes(rawGrade)
    ) {
      grades.set(params.dishes[idx].signatureHash, {
        grade: rawGrade as QrelGrade,
        reason: String(item.reason ?? '').trim().slice(0, 120),
      });
    }
  }

  return { grades, modelId: res.modelId, costUsd: res.estimatedCostUsd };
}

export function computeQrelsNdcgAt10(grades: ReadonlyArray<QrelGrade | null>): number {
  const top = grades.slice(0, 10);
  if (top.length === 0 || top.every((g) => g === null)) return 0;
  // Preserve actual ranked positions (unjudged slots contribute 0 gain rather than
  // shifting lower-ranked judged items up to rank 1).
  const dcg = top.reduce<number>(
    (sum, g, idx) => sum + (g !== null ? (Math.pow(2, g) - 1) / Math.log2(idx + 2) : 0),
    0,
  );
  const idealDcg = top.reduce<number>(
    (sum, _, idx) => sum + (Math.pow(2, 3) - 1) / Math.log2(idx + 2),
    0,
  );
  if (idealDcg <= 0) return 0;
  return Math.round((dcg / idealDcg) * 10000) / 10000;
}

export async function scoreTier0WithQrels(params: {
  qrelsPath: string;
  cases: QrelsCaseInput[];
  judgeMissing: boolean;
  maxBudgetUsd?: number;
  judgeFn?: QrelBatchJudgeFn;
}): Promise<QrelsScoreResult> {
  const store = loadQrelsStore(params.qrelsPath);
  const judgeFn = params.judgeFn ?? defaultBedrockQrelJudge;
  let newlyJudgedPairs = 0;
  let judgedPairs = 0;

  let perCase: QrelsScoreResult['perCase'];
  let usage: { estimatedCostUsd: number };
  try {
    const scoped = await runWithBedrockUsageScope(
      async () => {
        const out: QrelsScoreResult['perCase'] = [];

        for (const tc of params.cases) {
          const dishes = tc.topDishes.filter((d) => d.signatureHash).slice(0, 10);
          if (dishes.length === 0) {
            out.push({
              caseId: tc.caseId,
              query: tc.query,
              precisionAt5: tc.category === 'abstention' ? 1 : 0,
              ndcgAt10: tc.category === 'abstention' ? 1 : 0,
              grades: [],
            });
            continue;
          }

          const unseen: QrelsCandidateDish[] = [];
          const seenInBatch = new Set<string>();
          for (const d of dishes) {
            const key = makeQrelKey(tc.query, d.signatureHash);
            if (!store.entries[key] && !seenInBatch.has(d.signatureHash)) {
              seenInBatch.add(d.signatureHash);
              unseen.push(d);
            }
          }

          if (params.judgeMissing && unseen.length > 0) {
            const judged = await judgeFn({
              query: tc.query,
              category: tc.category,
              dishes: unseen,
            });
            const nowIso = new Date().toISOString();
            for (const d of unseen) {
              const verdict = judged.grades.get(d.signatureHash);
              if (verdict) {
                const key = makeQrelKey(tc.query, d.signatureHash);
                store.entries[key] = {
                  grade: verdict.grade,
                  reason: verdict.reason,
                  judgeModel: judged.modelId,
                  rubricVersion: QRELS_RUBRIC_VERSION,
                  dishName: d.dishName,
                  judgedAt: nowIso,
                };
                newlyJudgedPairs += 1;
              }
            }
          }

          const dishGrades: Array<{ dishName: string; grade: QrelGrade | null }> = dishes.map(
            (d) => {
              const entry = store.entries[makeQrelKey(tc.query, d.signatureHash)];
              if (entry) judgedPairs += 1;
              return { dishName: d.dishName, grade: entry ? entry.grade : null };
            },
          );

          const top5Judged = dishGrades.slice(0, 5).filter((g) => g.grade !== null);
          const precisionAt5 =
            top5Judged.length > 0
              ? Math.round(
                  (top5Judged.filter((g) => (g.grade ?? 0) >= 2).length / top5Judged.length) *
                    10000,
                ) / 10000
              : 0;
          const ndcgAt10 = computeQrelsNdcgAt10(dishGrades.map((g) => g.grade));

          out.push({
            caseId: tc.caseId,
            query: tc.query,
            precisionAt5,
            ndcgAt10,
            grades: dishGrades,
          });
        }

        return out;
      },
      { maxBudgetUsd: params.maxBudgetUsd },
    );
    perCase = scoped.result;
    usage = scoped.usage;
  } finally {
    // Persist any newly paid frontier-judge grades even if a later case hits the budget cap
    if (newlyJudgedPairs > 0) {
      saveQrelsStore(params.qrelsPath, store);
    }
  }

  const scoredCases = perCase.filter(
    (c) => c.grades.some((g) => g.grade !== null) || c.grades.length === 0,
  );
  const denom = scoredCases.length || 1;
  const precisionAt5 =
    Math.round(
      (scoredCases.reduce((s, c) => s + c.precisionAt5, 0) / denom) * 1000,
    ) / 1000;
  const ndcgAt10 =
    Math.round(
      (scoredCases.reduce((s, c) => s + c.ndcgAt10, 0) / denom) * 1000,
    ) / 1000;

  return {
    precisionAt5,
    ndcgAt10,
    judgedPairs,
    newlyJudgedPairs,
    judgeCostUsd: usage.estimatedCostUsd,
    perCase,
  };
}
