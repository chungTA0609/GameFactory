import type { ToolUsageRecord } from "../repositories/types.js";
import { CostOptimizationError } from "./errors.js";
import type {
  AssetApiPricingRate,
  CostMeasurementSource,
  LlmModelPricingRate,
  VersionedPricingTable
} from "./types.js";

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function validateVersionedPricingTable(table: VersionedPricingTable): void {
  if (table.schemaVersion !== "1.0") {
    throw new CostOptimizationError(
      "COST_INVALID_PRICING_TABLE",
      `Unsupported pricing table schemaVersion "${String(table.schemaVersion)}".`
    );
  }
  if (table.pricingVersion.trim().length === 0 || table.effectiveDate.trim().length === 0) {
    throw new CostOptimizationError(
      "COST_INVALID_PRICING_TABLE",
      "Pricing table must specify non-empty pricingVersion and effectiveDate."
    );
  }
  if (table.currency.trim().length === 0) {
    throw new CostOptimizationError(
      "COST_INVALID_PRICING_TABLE",
      "Pricing table must specify a non-empty currency."
    );
  }

  const seenLlm = new Set<string>();
  for (const rate of table.llmRates) {
    const key = `${rate.provider.trim().toLowerCase()}::${rate.model.trim().toLowerCase()}`;
    if (seenLlm.has(key)) {
      throw new CostOptimizationError(
        "COST_INVALID_PRICING_TABLE",
        `Duplicate LLM pricing entry for "${rate.provider}/${rate.model}".`
      );
    }
    seenLlm.add(key);
    if (
      !isNonNegativeFinite(rate.inputUsdPerMillionTokens) ||
      !isNonNegativeFinite(rate.outputUsdPerMillionTokens) ||
      (rate.cachedInputUsdPerMillionTokens !== null &&
        !isNonNegativeFinite(rate.cachedInputUsdPerMillionTokens))
    ) {
      throw new CostOptimizationError(
        "COST_INVALID_PRICING_TABLE",
        `Invalid negative or non-finite rate for "${rate.provider}/${rate.model}".`
      );
    }
  }

  for (const rate of table.assetApiRates) {
    if (!isNonNegativeFinite(rate.usdPerCall)) {
      throw new CostOptimizationError(
        "COST_INVALID_PRICING_TABLE",
        `Invalid negative or non-finite Asset API rate for "${rate.provider}".`
      );
    }
  }

  for (const rate of table.buildInfraRates) {
    if (rate.usdPerMinute !== null && !isNonNegativeFinite(rate.usdPerMinute)) {
      throw new CostOptimizationError(
        "COST_INVALID_PRICING_TABLE",
        `Invalid negative or non-finite Build Infra rate for "${rate.buildTarget}/${rate.runnerType}".`
      );
    }
  }
}

export function findLlmPricingRate(
  table: VersionedPricingTable | undefined,
  provider: string | null,
  model: string | null
): LlmModelPricingRate | undefined {
  if (table === undefined || provider === null || model === null) {
    return undefined;
  }
  const pNorm = provider.trim().toLowerCase();
  const mNorm = model.trim().toLowerCase();
  return table.llmRates.find(
    (r) => r.provider.trim().toLowerCase() === pNorm && r.model.trim().toLowerCase() === mNorm
  );
}

export function findAssetApiPricingRate(
  table: VersionedPricingTable | undefined,
  provider: string | null
): AssetApiPricingRate | undefined {
  if (table === undefined || provider === null) {
    return undefined;
  }
  const pNorm = provider.trim().toLowerCase();
  return table.assetApiRates.find((r) => r.provider.trim().toLowerCase() === pNorm);
}

/**
 * Computes USD cost for ONE LLM usage record without ever converting unknown tokens to $0
 * and without double-counting cached input tokens when `cachedInputIsSubsetOfInput === true`.
 */
export function resolveLlmRecordCostUsd(
  record: ToolUsageRecord,
  pricingTable?: VersionedPricingTable
): {
  readonly usd: number | null;
  readonly source: CostMeasurementSource;
  readonly estimatedCacheSavingsUsd: number | null;
} {
  if (record.estimatedCostUsd !== null) {
    const parsed = Number(record.estimatedCostUsd);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return {
        usd: Number(parsed.toFixed(6)),
        source: "provider_reported",
        estimatedCacheSavingsUsd: null
      };
    }
  }

  // If token counts are unknown, NEVER fabricate $0.
  if (record.inputTokens === null || record.outputTokens === null) {
    return { usd: null, source: "unknown", estimatedCacheSavingsUsd: null };
  }

  const rate = findLlmPricingRate(pricingTable, record.provider, record.model);
  if (rate === undefined) {
    return { usd: null, source: "unknown", estimatedCacheSavingsUsd: null };
  }

  const cachedTokens = record.cachedInputTokens ?? 0;
  const cachedRate = rate.cachedInputUsdPerMillionTokens ?? rate.inputUsdPerMillionTokens;
  const nonCachedInputTokens = rate.cachedInputIsSubsetOfInput
    ? Math.max(0, record.inputTokens - cachedTokens)
    : record.inputTokens;

  const usd =
    (nonCachedInputTokens * rate.inputUsdPerMillionTokens +
      cachedTokens * cachedRate +
      record.outputTokens * rate.outputUsdPerMillionTokens) /
    1_000_000;

  let estimatedCacheSavingsUsd: number | null = null;
  if (
    record.cachedInputTokens !== null &&
    record.cachedInputTokens > 0 &&
    rate.cachedInputUsdPerMillionTokens !== null &&
    rate.cachedInputUsdPerMillionTokens < rate.inputUsdPerMillionTokens
  ) {
    estimatedCacheSavingsUsd = Number(
      (
        (record.cachedInputTokens *
          (rate.inputUsdPerMillionTokens - rate.cachedInputUsdPerMillionTokens)) /
        1_000_000
      ).toFixed(6)
    );
  }

  return {
    usd: Number(usd.toFixed(6)),
    source: "configured_estimate",
    estimatedCacheSavingsUsd
  };
}
