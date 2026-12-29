import { estimateBedrockCostUsd, estimateEmbedCostUsd } from '../config.js';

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
      ) + estimateEmbedCostUsd(this.embedTokens)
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

  public recordEmbedUsage(tokens: number): void {
    this.embedTokens += Math.max(0, tokens);
  }
}
