import type {
  AccumulatedBudgetUsage,
  ProviderUsageMetrics,
  TokenMetricValue
} from "@game-factory/core";

/**
 * Exact raw usage shape emitted by `@openai/codex-sdk@0.171.0` `TurnCompletedEvent.usage`.
 */
export interface RawCodexTurnUsage {
  readonly input_tokens?: unknown;
  readonly cached_input_tokens?: unknown;
  readonly cache_write_input_tokens?: unknown;
  readonly output_tokens?: unknown;
  readonly reasoning_output_tokens?: unknown;
}

export interface NormalizedCodexTurnUsage {
  readonly inputTokens: TokenMetricValue;
  readonly cachedInputTokens: TokenMetricValue;
  readonly cacheWriteInputTokens: TokenMetricValue;
  readonly outputTokens: TokenMetricValue;
  readonly reasoningOutputTokens: TokenMetricValue;
  readonly hasUnknownMetrics: boolean;
}

function parseOptionalNonNegativeInt(value: unknown): TokenMetricValue {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return "unknown";
}

/**
 * Normalizes a single Codex SDK turn's usage payload into P0-10 `TokenMetricValue` entries.
 * NEVER fabricates `0` when the SDK did not report a metric (preserves `"unknown"`).
 */
export function normalizeCodexTurnUsage(
  raw: RawCodexTurnUsage | null | undefined
): NormalizedCodexTurnUsage {
  if (raw === null || raw === undefined) {
    return {
      inputTokens: "unknown",
      cachedInputTokens: "unknown",
      cacheWriteInputTokens: "unknown",
      outputTokens: "unknown",
      reasoningOutputTokens: "unknown",
      hasUnknownMetrics: true
    };
  }

  const inputTokens = parseOptionalNonNegativeInt(raw.input_tokens);
  const cachedInputTokens = parseOptionalNonNegativeInt(raw.cached_input_tokens);
  const cacheWriteInputTokens = parseOptionalNonNegativeInt(raw.cache_write_input_tokens);
  const outputTokens = parseOptionalNonNegativeInt(raw.output_tokens);
  const reasoningOutputTokens = parseOptionalNonNegativeInt(raw.reasoning_output_tokens);

  const hasUnknownMetrics =
    inputTokens === "unknown" ||
    outputTokens === "unknown" ||
    cachedInputTokens === "unknown";

  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    hasUnknownMetrics
  };
}

function sumMetric(values: readonly TokenMetricValue[]): TokenMetricValue {
  if (values.length === 0) {
    return "unknown";
  }
  let total = 0;
  for (const val of values) {
    if (val === "unknown") {
      return "unknown";
    }
    total += val;
  }
  return total;
}

/**
 * Aggregates usage across 1..N turns executed within a single Codex task attempt.
 * Preserves `"unknown"` whenever any executed turn lacked token usage telemetry.
 */
export function aggregateCodexAttemptUsage(params: {
  readonly turnUsages: readonly NormalizedCodexTurnUsage[];
  readonly turnsExecuted: number;
  readonly durationMs: number;
}): {
  readonly metrics: ProviderUsageMetrics;
  readonly providerReportedDetails: {
    readonly cacheWriteInputTokens: TokenMetricValue;
    readonly reasoningOutputTokens: TokenMetricValue;
  };
} {
  if (params.turnsExecuted === 0) {
    // Zero provider calls executed (e.g. blocked before SDK launch).
    return {
      metrics: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        turnsUsed: 0,
        durationMs: params.durationMs,
        providerEnforcedOutputCap: false
      },
      providerReportedDetails: {
        cacheWriteInputTokens: 0,
        reasoningOutputTokens: 0
      }
    };
  }

  const allUsages: NormalizedCodexTurnUsage[] = [...params.turnUsages];
  while (allUsages.length < params.turnsExecuted) {
    // An executed turn ended without reporting usage -> preserve "unknown", never fabricate 0.
    allUsages.push(normalizeCodexTurnUsage(null));
  }

  return {
    metrics: {
      inputTokens: sumMetric(allUsages.map((u) => u.inputTokens)),
      cachedInputTokens: sumMetric(allUsages.map((u) => u.cachedInputTokens)),
      outputTokens: sumMetric(allUsages.map((u) => u.outputTokens)),
      turnsUsed: params.turnsExecuted,
      durationMs: params.durationMs,
      providerEnforcedOutputCap: false
    },
    providerReportedDetails: {
      cacheWriteInputTokens: sumMetric(allUsages.map((u) => u.cacheWriteInputTokens)),
      reasoningOutputTokens: sumMetric(allUsages.map((u) => u.reasoningOutputTokens))
    }
  };
}

/**
 * Computes updated P0-10 `AccumulatedBudgetUsage` by adding observed turn usage to a baseline
 * cycle or task-lifetime usage snapshot.
 */
export function addCodexTurnUsageToAccumulated(
  base: AccumulatedBudgetUsage,
  turnUsage: NormalizedCodexTurnUsage
): AccumulatedBudgetUsage {
  const inputDelta = turnUsage.inputTokens === "unknown" ? 0 : turnUsage.inputTokens;
  const cachedDelta = turnUsage.cachedInputTokens === "unknown" ? 0 : turnUsage.cachedInputTokens;
  const outputDelta = turnUsage.outputTokens === "unknown" ? 0 : turnUsage.outputTokens;
  const nextInput = base.knownInputTokens + inputDelta;
  const nextCached = base.knownCachedInputTokens + cachedDelta;
  const nextOutput = base.knownOutputTokens + outputDelta;

  return {
    turnsUsed: base.turnsUsed + 1,
    knownInputTokens: nextInput,
    knownCachedInputTokens: nextCached,
    knownOutputTokens: nextOutput,
    knownTotalTokens: nextInput + nextOutput,
    hasUnknownTokenMetrics:
      base.hasUnknownTokenMetrics ||
      turnUsage.inputTokens === "unknown" ||
      turnUsage.outputTokens === "unknown"
  };
}
