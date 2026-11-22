import type { TaskAttemptRecord } from "../repositories/types.js";
import {
  findAssetApiPricingRate,
  resolveLlmRecordCostUsd,
  validateVersionedPricingTable
} from "./pricing.js";
import type {
  AggregateCostTelemetryInput,
  AssetApiCostSummary,
  BuildInfraCostSummary,
  ContextSizeAnalytics,
  CostMeasurementSource,
  CostTelemetryReport,
  DeterministicCostRecommendation,
  LlmCostSummary,
  PromptCacheAnalytics,
  RetryCostAnalytics
} from "./types.js";

const DEFAULT_THRESHOLDS = {
  maxRecommendedContextBytes: 64 * 1024,
  maxRecommendedDiagnosticBytes: 6 * 1024,
  maxRecommendedRetryTokenShare: 0.35,
  minRecommendedCacheHitRatio: 0.2,
  repeatedFailureThreshold: 3
} as const;

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

function resolveAggregateSource(sources: ReadonlySet<CostMeasurementSource>): CostMeasurementSource {
  if (sources.size === 0 || (sources.size === 1 && sources.has("unknown"))) {
    return "unknown";
  }
  if (sources.has("configured_estimate")) {
    return "configured_estimate";
  }
  if (sources.has("provider_reported")) {
    return "provider_reported";
  }
  if (sources.has("measured")) {
    return "measured";
  }
  return "unknown";
}

/**
 * Deterministic 0-LLM Cost, Cache, Retry & Context Telemetry Aggregator (FCT-P3-02).
 *
 * Strictly enforces:
 * - Separate LLM, Asset API, and Build Infrastructure reporting.
 * - Unknown telemetry NEVER converted to $0; incomplete totals are explicitly flagged.
 * - Prompt cache analytics based strictly on provider-reported telemetry.
 * - Deterministic threshold recommendations with 0 LLM tokens.
 */
export function aggregateCostTelemetry(
  input: AggregateCostTelemetryInput
): CostTelemetryReport {
  if (input.pricingTable !== undefined) {
    validateVersionedPricingTable(input.pricingTable);
  }

  const thresholds = {
    ...DEFAULT_THRESHOLDS,
    ...(input.thresholds ?? {})
  };
  const attemptById = new Map<string, TaskAttemptRecord>();
  for (const a of input.attempts ?? []) {
    attemptById.set(a.id, a);
  }

  const llmRecords = input.usageRecords.filter((r) => r.costCategory === "llm");
  const assetRecords = input.usageRecords.filter((r) => r.costCategory === "asset_api");
  const infraRecords = input.usageRecords.filter((r) => r.costCategory === "build_infra");

  // 1. LLM Cost + Cache + Retry Analytics
  let llmKnownUsdSum = 0;
  let llmHasKnownUsd = false;
  let llmUnknownCostCount = 0;
  let llmKnownInput = 0;
  let llmKnownCached = 0;
  let llmKnownOutput = 0;
  let llmTotalTurns = 0;
  let llmUnknownTokenRecords = 0;
  const llmSources = new Set<CostMeasurementSource>();

  let cacheObsInput = 0;
  let cacheObsCached = 0;
  let cacheRecordsWithTelemetry = 0;
  let cacheRecordsWithoutTelemetry = 0;
  let cacheSavingsUsdSum = 0;
  let cacheHasSavingsEstimate = false;

  let initialAttemptRecords = 0;
  let compileRetryRecords = 0;
  let reworkAttemptRecords = 0;
  let retryKnownTokens = 0;
  let retryKnownUsdSum = 0;
  let retryHasKnownUsd = false;
  let retryHasUnknownMetrics = false;

  const llmByModelMap = new Map<
    string,
    {
      provider: string;
      model: string;
      recordCount: number;
      knownInputTokens: number;
      knownCachedInputTokens: number;
      knownOutputTokens: number;
      knownUsdSum: number;
      hasKnownUsd: boolean;
      unknownCostCount: number;
      sources: Set<CostMeasurementSource>;
    }
  >();

  let failedProviderCalls = 0;

  for (const rec of llmRecords) {
    if (rec.executionStatus === "failed") {
      failedProviderCalls += 1;
    }

    const costEval = resolveLlmRecordCostUsd(rec, input.pricingTable);
    llmSources.add(costEval.source);
    if (costEval.usd !== null) {
      llmKnownUsdSum += costEval.usd;
      llmHasKnownUsd = true;
    } else {
      llmUnknownCostCount += 1;
    }

    const hasUnknownTok = rec.inputTokens === null || rec.outputTokens === null;
    if (hasUnknownTok) {
      llmUnknownTokenRecords += 1;
    }
    const inTok = rec.inputTokens ?? 0;
    const cachedTok = rec.cachedInputTokens ?? 0;
    const outTok = rec.outputTokens ?? 0;
    llmKnownInput += inTok;
    llmKnownCached += cachedTok;
    llmKnownOutput += outTok;
    llmTotalTurns += rec.turnsUsed;

    if (rec.inputTokens !== null && rec.cachedInputTokens !== null) {
      cacheObsInput += rec.inputTokens;
      cacheObsCached += rec.cachedInputTokens;
      cacheRecordsWithTelemetry += 1;
      if (costEval.estimatedCacheSavingsUsd !== null) {
        cacheSavingsUsdSum += costEval.estimatedCacheSavingsUsd;
        cacheHasSavingsEstimate = true;
      }
    } else {
      cacheRecordsWithoutTelemetry += 1;
    }

    const attempt = rec.attemptId !== null ? attemptById.get(rec.attemptId) : undefined;
    if (attempt?.attemptKind === "compile_retry") {
      compileRetryRecords += 1;
      retryKnownTokens += inTok + outTok;
      if (hasUnknownTok || costEval.usd === null) {
        retryHasUnknownMetrics = true;
      }
      if (costEval.usd !== null) {
        retryKnownUsdSum += costEval.usd;
        retryHasKnownUsd = true;
      }
    } else if (attempt?.attemptKind === "rework") {
      reworkAttemptRecords += 1;
    } else {
      initialAttemptRecords += 1;
    }

    const provLabel = rec.provider ?? "unknown_provider";
    const modelLabel = rec.model ?? "unknown_model";
    const mapKey = `${provLabel}::${modelLabel}`;
    let bucket = llmByModelMap.get(mapKey);
    if (bucket === undefined) {
      bucket = {
        provider: provLabel,
        model: modelLabel,
        recordCount: 0,
        knownInputTokens: 0,
        knownCachedInputTokens: 0,
        knownOutputTokens: 0,
        knownUsdSum: 0,
        hasKnownUsd: false,
        unknownCostCount: 0,
        sources: new Set()
      };
      llmByModelMap.set(mapKey, bucket);
    }
    bucket.recordCount += 1;
    bucket.knownInputTokens += inTok;
    bucket.knownCachedInputTokens += cachedTok;
    bucket.knownOutputTokens += outTok;
    bucket.sources.add(costEval.source);
    if (costEval.usd !== null) {
      bucket.knownUsdSum += costEval.usd;
      bucket.hasKnownUsd = true;
    } else {
      bucket.unknownCostCount += 1;
    }
  }

  const llmKnownTotalTokens = llmKnownInput + llmKnownOutput;
  const llmSummary: LlmCostSummary = {
    recordCount: llmRecords.length,
    knownUsd: llmHasKnownUsd ? roundUsd(llmKnownUsdSum) : null,
    complete: llmUnknownCostCount === 0,
    measurementSource: resolveAggregateSource(llmSources),
    isEstimate: llmSources.has("configured_estimate"),
    unknownCostRecordCount: llmUnknownCostCount,
    knownInputTokens: llmKnownInput,
    knownCachedInputTokens: llmKnownCached,
    knownOutputTokens: llmKnownOutput,
    knownTotalTokens: llmKnownTotalTokens,
    totalTurnsUsed: llmTotalTurns,
    recordsWithUnknownTokens: llmUnknownTokenRecords,
    byProviderModel: [...llmByModelMap.values()].map((b) => ({
      provider: b.provider,
      model: b.model,
      recordCount: b.recordCount,
      knownInputTokens: b.knownInputTokens,
      knownCachedInputTokens: b.knownCachedInputTokens,
      knownOutputTokens: b.knownOutputTokens,
      knownUsd: b.hasKnownUsd ? roundUsd(b.knownUsdSum) : null,
      complete: b.unknownCostCount === 0,
      measurementSource: resolveAggregateSource(b.sources)
    }))
  };

  // 2. Asset API Cost (never counted as LLM calls)
  let assetKnownUsdSum = 0;
  let assetHasKnownUsd = false;
  let assetUnknownCostCount = 0;
  let assetFailedBillable = 0;
  const assetSources = new Set<CostMeasurementSource>();
  const assetByProvider = new Map<
    string,
    { provider: string; callCount: number; knownUsdSum: number; hasKnownUsd: boolean; unknownCount: number }
  >();

  for (const rec of assetRecords) {
    const isNonBillableBlock = rec.executionStatus === "blocked";
    const isUnknownBillingOutcome = (rec.toolName ?? "").endsWith(".unknown_billing");
    if (rec.executionStatus === "failed") {
      assetFailedBillable += 1;
    }
    let recUsd: number | null = null;
    if (rec.estimatedCostUsd !== null && Number.isFinite(Number(rec.estimatedCostUsd))) {
      recUsd = Number(rec.estimatedCostUsd);
      assetSources.add("provider_reported");
    } else if (isUnknownBillingOutcome) {
      // Post-send timeout/transport uncertainty: preserve unknown billing rather than fabricating an estimate.
      assetSources.add("unknown");
    } else if (!isNonBillableBlock) {
      const rate = findAssetApiPricingRate(input.pricingTable, rec.provider);
      if (rate !== undefined) {
        recUsd = rate.usdPerCall;
        assetSources.add("configured_estimate");
      } else {
        assetSources.add("unknown");
      }
    }

    if (recUsd !== null) {
      assetKnownUsdSum += recUsd;
      assetHasKnownUsd = true;
    } else if (!isNonBillableBlock) {
      assetUnknownCostCount += 1;
    }

    const pLabel = rec.provider ?? "unknown_asset_provider";
    let b = assetByProvider.get(pLabel);
    if (b === undefined) {
      b = { provider: pLabel, callCount: 0, knownUsdSum: 0, hasKnownUsd: false, unknownCount: 0 };
      assetByProvider.set(pLabel, b);
    }
    b.callCount += 1;
    if (recUsd !== null) {
      b.knownUsdSum += recUsd;
      b.hasKnownUsd = true;
    } else if (!isNonBillableBlock) {
      b.unknownCount += 1;
    }
  }

  const assetApiSummary: AssetApiCostSummary = {
    recordCount: assetRecords.length,
    knownUsd: assetHasKnownUsd ? roundUsd(assetKnownUsdSum) : null,
    complete: assetUnknownCostCount === 0,
    measurementSource: resolveAggregateSource(assetSources),
    isEstimate: assetSources.has("configured_estimate"),
    unknownCostRecordCount: assetUnknownCostCount,
    failedBillableCount: assetFailedBillable,
    byProvider: [...assetByProvider.values()].map((b) => ({
      provider: b.provider,
      callCount: b.callCount,
      knownUsd: b.hasKnownUsd ? roundUsd(b.knownUsdSum) : null,
      complete: b.unknownCount === 0
    }))
  };

  // 3. Build Infrastructure Cost (never fabricates cloud fees for local builds;
  //    primary deduplication correlates build_records and tool_usage_records[build_infra]
  //    by explicit build execution UUID. Legacy rows without a build UUID are deduplicated ONLY
  //    when the (attemptId, target, format) mapping is strictly 1-to-1 unambiguous — never
  //    arbitrarily dropping one of multiple builds in the same attempt — V2R-005).
  let infraKnownUsdSum = 0;
  let infraHasKnownUsd = false;
  let infraUnknownCount = 0;
  let totalDurationMs = 0;
  const infraSources = new Set<CostMeasurementSource>();
  const infraCoveredBuildIds = new Set<string>();
  const legacyInfraBySignature = new Map<string, number>();

  for (const rec of infraRecords) {
    const idemp = rec.idempotencyKey.trim();
    const buildIdMatch = /build(?:_infra|_record)?:([0-9a-f-]{36})/i.exec(idemp);
    if (buildIdMatch?.[1] !== undefined) {
      infraCoveredBuildIds.add(buildIdMatch[1].toLowerCase());
    } else if (rec.attemptId !== null) {
      const toolKey = (rec.toolName ?? "").trim().toLowerCase();
      const sig = `${rec.attemptId}:${toolKey}`;
      legacyInfraBySignature.set(sig, (legacyInfraBySignature.get(sig) ?? 0) + 1);
    }
    totalDurationMs += rec.durationMs ?? 0;
    if (rec.estimatedCostUsd !== null && Number.isFinite(Number(rec.estimatedCostUsd))) {
      infraKnownUsdSum += Number(rec.estimatedCostUsd);
      infraHasKnownUsd = true;
      infraSources.add("provider_reported");
    } else {
      infraUnknownCount += 1;
      infraSources.add("unknown");
    }
  }

  const builds = input.builds ?? [];
  const androidBuildCount = builds.filter((b) => b.buildTarget === "android").length;
  const iosBuildCount = builds.filter((b) => b.buildTarget === "ios").length;

  // Separate builds already correlated by explicit build UUID from remaining builds.
  const unmatchedByIdBuilds = builds.filter((b) => !infraCoveredBuildIds.has(b.id.toLowerCase()));

  // Pre-count unmatched builds per legacy signature level so fallback deduplication is ONLY
  // applied when strictly 1 legacy infra row corresponds to strictly 1 unmatched build row.
  const unmatchedExactCounts = new Map<string, number>();
  const unmatchedTargetCounts = new Map<string, number>();
  const unmatchedGenericCounts = new Map<string, number>();
  for (const b of unmatchedByIdBuilds) {
    if (b.attemptId === null) {
      continue;
    }
    const exactSig = `${b.attemptId}:${b.buildTarget}:${b.outputFormat}`;
    const targetSig = `${b.attemptId}:${b.buildTarget}`;
    const genericSig = `${b.attemptId}:`;
    unmatchedExactCounts.set(exactSig, (unmatchedExactCounts.get(exactSig) ?? 0) + 1);
    unmatchedTargetCounts.set(targetSig, (unmatchedTargetCounts.get(targetSig) ?? 0) + 1);
    unmatchedGenericCounts.set(genericSig, (unmatchedGenericCounts.get(genericSig) ?? 0) + 1);
  }

  let unbilledLocalBuildCount = 0;
  let ambiguousLegacyBuildCount = 0;
  for (const b of unmatchedByIdBuilds) {
    if (b.attemptId !== null) {
      const exactSig = `${b.attemptId}:${b.buildTarget}:${b.outputFormat}`;
      const targetSig = `${b.attemptId}:${b.buildTarget}`;
      const genericSig = `${b.attemptId}:`;

      const exactInfraCount = legacyInfraBySignature.get(exactSig) ?? 0;
      const targetInfraCount = legacyInfraBySignature.get(targetSig) ?? 0;
      const genericInfraCount = legacyInfraBySignature.get(genericSig) ?? 0;

      if (exactInfraCount === 1 && (unmatchedExactCounts.get(exactSig) ?? 0) === 1) {
        legacyInfraBySignature.set(exactSig, 0);
        continue;
      }
      if (
        exactInfraCount === 0 &&
        targetInfraCount === 1 &&
        (unmatchedTargetCounts.get(targetSig) ?? 0) === 1
      ) {
        legacyInfraBySignature.set(targetSig, 0);
        continue;
      }
      if (
        exactInfraCount === 0 &&
        targetInfraCount === 0 &&
        genericInfraCount === 1 &&
        (unmatchedGenericCounts.get(genericSig) ?? 0) === 1
      ) {
        legacyInfraBySignature.set(genericSig, 0);
        continue;
      }

      if (exactInfraCount > 0 || targetInfraCount > 0 || genericInfraCount > 0) {
        // Ambiguous legacy build_infra record without build UUID: do NOT arbitrarily drop a build.
        ambiguousLegacyBuildCount += 1;
        infraSources.add("unknown");
      }
    }
    unbilledLocalBuildCount += 1;
    totalDurationMs += b.durationMs ?? 0;
  }

  const localBuildNote =
    ambiguousLegacyBuildCount > 0
      ? `build_records is authoritative for local Unity build counts/durations; ${ambiguousLegacyBuildCount} build(s) could not be unambiguously correlated with legacy build_infra usage rows lacking explicit build execution IDs, so all distinct builds were retained and completeness is marked false. Use idempotencyKey "build_infra:<buildRecordId>" for exact correlation.`
      : "build_records is authoritative for local Unity build counts/durations and is correlated against build_infra tool_usage_records by explicit build execution UUID (with legacy fallback only for strictly 1-to-1 unambiguous signatures); monetary infra cost remains unknown unless CI runner billing is reported.";

  const buildInfraSummary: BuildInfraCostSummary = {
    recordCount: infraRecords.length + unbilledLocalBuildCount,
    knownUsd: infraHasKnownUsd ? roundUsd(infraKnownUsdSum) : null,
    complete:
      infraUnknownCount === 0 &&
      unbilledLocalBuildCount === 0 &&
      ambiguousLegacyBuildCount === 0,
    measurementSource: resolveAggregateSource(infraSources),
    isEstimate: false,
    unknownCostRecordCount: infraUnknownCount + unbilledLocalBuildCount,
    totalMeasuredDurationMs: totalDurationMs,
    androidBuildCount,
    iosBuildCount,
    localBuildNote
  };

  // 4. Overall subtotal & missing-category disclosure
  const missingCategories: ("llm" | "asset_api" | "build_infra")[] = [];
  if (llmRecords.length > 0 && !llmSummary.complete) {
    missingCategories.push("llm");
  }
  if (assetRecords.length > 0 && !assetApiSummary.complete) {
    missingCategories.push("asset_api");
  }
  if (buildInfraSummary.recordCount > 0 && !buildInfraSummary.complete) {
    missingCategories.push("build_infra");
  }

  const knownParts = [
    llmSummary.knownUsd,
    assetApiSummary.knownUsd,
    buildInfraSummary.knownUsd
  ].filter((v): v is number => v !== null);
  const knownSubtotalUsd =
    knownParts.length > 0 ? roundUsd(knownParts.reduce((a, b) => a + b, 0)) : null;
  const overallComplete = missingCategories.length === 0;

  // 5. Prompt Cache Analytics (strictly observed provider telemetry)
  const observedRatio: number | "unknown" =
    cacheObsInput > 0 ? Number((cacheObsCached / cacheObsInput).toFixed(4)) : "unknown";
  const promptCache: PromptCacheAnalytics = {
    observedInputTokens: cacheObsInput,
    observedCachedInputTokens: cacheObsCached,
    observedCacheHitRatio: observedRatio,
    estimatedCacheSavingsUsd: cacheHasSavingsEstimate ? roundUsd(cacheSavingsUsdSum) : "unknown",
    recordsWithCacheTelemetry: cacheRecordsWithTelemetry,
    recordsWithoutCacheTelemetry: cacheRecordsWithoutTelemetry,
    note:
      "Cache hit ratio and estimated savings reflect ONLY measured provider-reported cachedInputTokens; a stable local prefix alone never proves remote caching."
  };

  // 6. Retry Cost Analytics
  const retryShare: number | "unknown" =
    llmKnownTotalTokens > 0 && !retryHasUnknownMetrics
      ? Number((retryKnownTokens / llmKnownTotalTokens).toFixed(4))
      : "unknown";
  const retryCost: RetryCostAnalytics = {
    initialAttemptRecords,
    compileRetryRecords,
    reworkAttemptRecords,
    retryKnownTokens,
    retryKnownUsd: retryHasKnownUsd ? roundUsd(retryKnownUsdSum) : null,
    retryHasUnknownMetrics,
    retryShareOfKnownTokens: retryShare
  };

  // 7. Context Size Observability (hashes/counts/bytes only; zero raw prompts)
  const ctxObs = input.contextObservations ?? [];
  const contextObservability: ContextSizeAnalytics =
    ctxObs.length === 0
      ? {
          sampleCount: 0,
          averageContextBytes: null,
          maxContextBytes: null,
          averageDiagnosticBytes: null,
          maxDiagnosticBytes: null
        }
      : {
          sampleCount: ctxObs.length,
          averageContextBytes: Math.round(
            ctxObs.reduce((acc, c) => acc + c.contextBytes, 0) / ctxObs.length
          ),
          maxContextBytes: Math.max(...ctxObs.map((c) => c.contextBytes)),
          averageDiagnosticBytes: Math.round(
            ctxObs.reduce((acc, c) => acc + c.diagnosticBytes, 0) / ctxObs.length
          ),
          maxDiagnosticBytes: Math.max(...ctxObs.map((c) => c.diagnosticBytes))
        };

  // 8. Deterministic 0-LLM Cost Recommendations (never mutates approved classifications)
  const recommendations: DeterministicCostRecommendation[] = [];

  if (
    contextObservability.maxContextBytes !== null &&
    contextObservability.maxContextBytes > thresholds.maxRecommendedContextBytes
  ) {
    recommendations.push({
      ruleId: "REC_OVERSIZED_CONTEXT_PACKET",
      severity: "warn",
      summary: `Max scoped task packet context (${contextObservability.maxContextBytes} bytes) exceeded recommended ceiling (${thresholds.maxRecommendedContextBytes} bytes). Tighten task.scope in future revisions.`,
      evidence: {
        maxContextBytes: contextObservability.maxContextBytes,
        thresholdBytes: thresholds.maxRecommendedContextBytes
      }
    });
  }

  if (
    contextObservability.maxDiagnosticBytes !== null &&
    contextObservability.maxDiagnosticBytes > thresholds.maxRecommendedDiagnosticBytes
  ) {
    recommendations.push({
      ruleId: "REC_LARGE_DIAGNOSTIC_SLICE",
      severity: "info",
      summary: `Diagnostic slice reached ${contextObservability.maxDiagnosticBytes} bytes (recommended <= ${thresholds.maxRecommendedDiagnosticBytes} bytes).`,
      evidence: { maxDiagnosticBytes: contextObservability.maxDiagnosticBytes }
    });
  }

  if (
    typeof retryShare === "number" &&
    retryShare > thresholds.maxRecommendedRetryTokenShare
  ) {
    recommendations.push({
      ruleId: "REC_HIGH_RETRY_TOKEN_SHARE",
      severity: "warn",
      summary: `Compile retries consumed ${(retryShare * 100).toFixed(1)}% of known LLM tokens (threshold ${(thresholds.maxRecommendedRetryTokenShare * 100).toFixed(0)}%). Inspect Roslyn precheck coverage and task scope.`,
      evidence: { retryShare, compileRetryRecords }
    });
  }

  if (
    typeof observedRatio === "number" &&
    cacheRecordsWithTelemetry >= 3 &&
    observedRatio < thresholds.minRecommendedCacheHitRatio
  ) {
    recommendations.push({
      ruleId: "REC_LOW_OBSERVED_CACHE_HIT",
      severity: "info",
      summary: `Observed prompt cache hit ratio is ${(observedRatio * 100).toFixed(1)}% across ${cacheRecordsWithTelemetry} measured call(s). Verify stable prefix versioning without expanding file scope.`,
      evidence: { observedCacheHitRatio: observedRatio, cacheRecordsWithTelemetry }
    });
  }

  if (failedProviderCalls >= thresholds.repeatedFailureThreshold) {
    recommendations.push({
      ruleId: "REC_REPEATED_PROVIDER_FAILURES",
      severity: "warn",
      summary: `Detected ${failedProviderCalls} failed LLM provider call(s); review provider auth, timeouts, and budget caps before further runs.`,
      evidence: { failedProviderCalls }
    });
  }

  if (!overallComplete) {
    recommendations.push({
      ruleId: "REC_UNKNOWN_BILLING_TELEMETRY",
      severity: "info",
      summary: `Cost totals are incomplete for category(ies): [${missingCategories.join(", ")}]. Configure a versioned pricing table or provider telemetry; unknown costs are preserved as unknown (never $0).`,
      evidence: {
        missingCategories,
        llmUnknownCostCount,
        assetUnknownCostCount,
        infraUnknownCount
      }
    });
  }

  return {
    generatedAtUtc: new Date().toISOString(),
    scopeLabel: input.scopeLabel,
    projectId: input.projectId,
    featureRecordId: input.featureRecordId ?? null,
    pricingVersion: input.pricingTable?.pricingVersion ?? null,
    currency: input.pricingTable?.currency ?? "USD",
    llmTokensUsedForAnalysis: 0,
    llm: llmSummary,
    assetApi: assetApiSummary,
    buildInfra: buildInfraSummary,
    knownSubtotalUsd,
    overallComplete,
    missingCategories,
    integrityNote: overallComplete
      ? "All recorded billable categories had reported or versioned-pricing-estimated costs."
      : `Partial known subtotal only; missing cost telemetry in [${missingCategories.join(", ")}] (unknown values are never zero-filled).`,
    promptCache,
    retryCost,
    contextObservability,
    recommendations
  };
}
