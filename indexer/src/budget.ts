import {
  estimateBedrockBatchCostUsd,
  estimateBedrockCostUsd,
  estimateEmbedCostUsd,
  type BedrockCostOptions,
} from './config.js';

function envRate(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const HAIKU_INPUT_USD_PER_1M = envRate('HAIKU_INPUT_USD_PER_1M', 1.0);
export const HAIKU_OUTPUT_USD_PER_1M = envRate('HAIKU_OUTPUT_USD_PER_1M', 5.0);

export function estimateHaikuCostUsd(
  inputTokens: number,
  outputTokens: number,
): number {
  return (
    (Math.max(0, inputTokens) / 1_000_000) * HAIKU_INPUT_USD_PER_1M +
    (Math.max(0, outputTokens) / 1_000_000) * HAIKU_OUTPUT_USD_PER_1M
  );
}

export class BudgetCapError extends Error {
  constructor(
    public readonly spentUsd: number,
    public readonly capUsd: number,
  ) {
    super(
      `Bedrock budget cap reached: spent $${spentUsd.toFixed(4)} >= cap $${capUsd.toFixed(2)}`,
    );
    this.name = 'BudgetCapError';
  }
}

export class BudgetTracker {
  public inputTokens = 0;
  public outputTokens = 0;
  public batchInputTokens = 0;
  public batchOutputTokens = 0;
  public haikuInputTokens = 0;
  public haikuOutputTokens = 0;
  public groundingCalls = 0;
  public embedTokens = 0;
  private novaTokenCostUsd = 0;
  private readonly baseSpentUsd: number;

  constructor(
    public readonly maxBudgetUsd: number,
    priorSpentUsd = 0,
  ) {
    this.baseSpentUsd = priorSpentUsd;
  }

  public get sessionCostUsd(): number {
    return (
      this.novaTokenCostUsd +
      estimateBedrockCostUsd(0, 0, this.groundingCalls) +
      estimateHaikuCostUsd(this.haikuInputTokens, this.haikuOutputTokens) +
      estimateEmbedCostUsd(this.embedTokens)
    );
  }

  public get totalSpentUsd(): number {
    return this.baseSpentUsd + this.sessionCostUsd;
  }

  public get remainingBudgetUsd(): number {
    return Math.max(0, this.maxBudgetUsd - this.totalSpentUsd);
  }

  public assertWithinBudget(): void {
    if (this.totalSpentUsd >= this.maxBudgetUsd) {
      throw new BudgetCapError(this.totalSpentUsd, this.maxBudgetUsd);
    }
  }

  public assertCanAfford(additionalUsd: number): void {
    const projected = this.totalSpentUsd + Math.max(0, additionalUsd);
    if (projected > this.maxBudgetUsd) {
      throw new BudgetCapError(projected, this.maxBudgetUsd);
    }
  }

  public recordUsage(
    inputTokens: number,
    outputTokens: number,
    groundingCalls = 0,
    options?: BedrockCostOptions,
  ): void {
    const inTok = Math.max(0, inputTokens);
    const outTok = Math.max(0, outputTokens);
    this.inputTokens += inTok;
    this.outputTokens += outTok;
    this.groundingCalls += Math.max(0, groundingCalls);
    this.novaTokenCostUsd += estimateBedrockCostUsd(inTok, outTok, 0, options);
  }

  public recordBatchUsage(
    inputTokens: number,
    outputTokens: number,
    modelId?: string,
  ): void {
    const inTok = Math.max(0, inputTokens);
    const outTok = Math.max(0, outputTokens);
    this.inputTokens += inTok;
    this.outputTokens += outTok;
    this.batchInputTokens += inTok;
    this.batchOutputTokens += outTok;
    this.novaTokenCostUsd += estimateBedrockBatchCostUsd(
      inTok,
      outTok,
      modelId,
    );
  }

  public recordHaikuUsage(inputTokens: number, outputTokens: number): void {
    this.haikuInputTokens += Math.max(0, inputTokens);
    this.haikuOutputTokens += Math.max(0, outputTokens);
  }

  public recordEmbedUsage(tokens: number): void {
    this.embedTokens += Math.max(0, tokens);
  }
}
