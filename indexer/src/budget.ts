import { estimateBedrockCostUsd, estimateEmbedCostUsd } from './config.js';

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
  public haikuInputTokens = 0;
  public haikuOutputTokens = 0;
  public groundingCalls = 0;
  public embedTokens = 0;
  private readonly baseSpentUsd: number;

  constructor(
    private readonly maxBudgetUsd: number,
    priorSpentUsd = 0,
  ) {
    this.baseSpentUsd = priorSpentUsd;
  }

  public get sessionCostUsd(): number {
    return (
      estimateBedrockCostUsd(
        this.inputTokens,
        this.outputTokens,
        this.groundingCalls,
      ) +
      estimateHaikuCostUsd(this.haikuInputTokens, this.haikuOutputTokens) +
      estimateEmbedCostUsd(this.embedTokens)
    );
  }

  public get totalSpentUsd(): number {
    return this.baseSpentUsd + this.sessionCostUsd;
  }

  public assertWithinBudget(): void {
    if (this.totalSpentUsd >= this.maxBudgetUsd) {
      throw new BudgetCapError(this.totalSpentUsd, this.maxBudgetUsd);
    }
  }

  public recordUsage(
    inputTokens: number,
    outputTokens: number,
    groundingCalls = 0,
  ): void {
    this.inputTokens += Math.max(0, inputTokens);
    this.outputTokens += Math.max(0, outputTokens);
    this.groundingCalls += Math.max(0, groundingCalls);
  }

  public recordHaikuUsage(inputTokens: number, outputTokens: number): void {
    this.haikuInputTokens += Math.max(0, inputTokens);
    this.haikuOutputTokens += Math.max(0, outputTokens);
  }

  public recordEmbedUsage(tokens: number): void {
    this.embedTokens += Math.max(0, tokens);
  }
}
