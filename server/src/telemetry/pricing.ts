export interface PricingRates {
  haikuInputPer1M: number;
  haikuOutputPer1M: number;
  novaInputPer1M: number;
  novaOutputPer1M: number;
  novaGroundingPerReq: number;
  cohereEmbedPer1M: number;
  placesSearchAtmospherePerReq: number;
  placesSearchEnterprisePerReq: number;
  placesDetailsEnterprisePerReq: number;
  geminiGroundingPerReq: number;
}

function parseRate(envValue: string | undefined, fallback: number): number {
  if (!envValue || envValue.trim() === '') return fallback;
  const parsed = Number.parseFloat(envValue);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Returns the active USD pricing rates, honoring environment overrides.
 * Defaults are aligned with `indexer/src/config.ts` and `indexer/src/budget.ts`.
 */
export function getPricingRates(
  env: Record<string, string | undefined> = process.env,
): PricingRates {
  return {
    haikuInputPer1M: parseRate(env.HAIKU_INPUT_USD_PER_1M, 1.0),
    haikuOutputPer1M: parseRate(env.HAIKU_OUTPUT_USD_PER_1M, 5.0),
    novaInputPer1M: parseRate(env.NOVA_INPUT_USD_PER_1M, 0.3),
    novaOutputPer1M: parseRate(env.NOVA_OUTPUT_USD_PER_1M, 2.5),
    novaGroundingPerReq: parseRate(env.NOVA_GROUNDING_USD_PER_REQ, 0.005),
    cohereEmbedPer1M: parseRate(env.COHERE_EMBED_USD_PER_1M, 0.1),
    placesSearchAtmospherePerReq: parseRate(
      env.PLACES_SEARCH_ATMOSPHERE_USD_PER_REQ,
      0.04,
    ),
    placesSearchEnterprisePerReq: parseRate(
      env.PLACES_SEARCH_ENTERPRISE_USD_PER_REQ,
      0.035,
    ),
    placesDetailsEnterprisePerReq: parseRate(
      env.PLACES_DETAILS_ENTERPRISE_USD_PER_REQ,
      0.02,
    ),
    geminiGroundingPerReq: parseRate(env.GEMINI_GROUNDING_USD_PER_REQ, 0.035),
  };
}

export type PlacesSku =
  | 'places_search_atmosphere'
  | 'places_search_enterprise'
  | 'places_search_ids_only'
  | 'places_details_enterprise';

export function estimateCohereEmbedTokens(text: string): number {
  const len = text.trim().length;
  if (len === 0) return 0;
  return Math.ceil(len / 4);
}

export function estimateBedrockConverseCostUsd(params: {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  usedNovaGrounding?: boolean;
  rates?: PricingRates;
}): number {
  const rates = params.rates ?? getPricingRates();
  const modelLower = params.modelId.toLowerCase();
  const isHaiku = modelLower.includes('haiku') || modelLower.includes('claude');
  const inRate = isHaiku ? rates.haikuInputPer1M : rates.novaInputPer1M;
  const outRate = isHaiku ? rates.haikuOutputPer1M : rates.novaOutputPer1M;

  const tokenUsd =
    (Math.max(0, params.inputTokens) / 1_000_000) * inRate +
    (Math.max(0, params.outputTokens) / 1_000_000) * outRate;
  const groundingUsd = params.usedNovaGrounding ? rates.novaGroundingPerReq : 0;
  return roundUsd(tokenUsd + groundingUsd);
}

export function estimateCohereEmbedCostUsd(
  tokens: number,
  rates: PricingRates = getPricingRates(),
): number {
  return roundUsd((Math.max(0, tokens) / 1_000_000) * rates.cohereEmbedPer1M);
}

export function estimatePlacesCostUsd(
  sku: PlacesSku,
  requestUnits = 1,
  rates: PricingRates = getPricingRates(),
): number {
  const units = Math.max(0, requestUnits);
  switch (sku) {
    case 'places_search_atmosphere':
      return roundUsd(units * rates.placesSearchAtmospherePerReq);
    case 'places_search_enterprise':
      return roundUsd(units * rates.placesSearchEnterprisePerReq);
    case 'places_search_ids_only':
      return 0;
    case 'places_details_enterprise':
      return roundUsd(units * rates.placesDetailsEnterprisePerReq);
  }
}

export function estimateGeminiCostUsd(
  usedGrounding: boolean,
  requestUnits = 1,
  rates: PricingRates = getPricingRates(),
): number {
  if (!usedGrounding) return 0;
  return roundUsd(Math.max(0, requestUnits) * rates.geminiGroundingPerReq);
}

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}
