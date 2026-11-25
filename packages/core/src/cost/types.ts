import type { RuntimeTaskHandler, TaskComplexity, TaskKind } from "@game-factory/contracts";
import type { BuildRecord } from "../artifacts/types.js";
import type {
  LeaseResourceType,
  TaskAttemptRecord,
  ToolUsageRecord
} from "../repositories/types.js";

export type CostMeasurementSource =
  | "measured"
  | "provider_reported"
  | "configured_estimate"
  | "unknown";

export interface LlmModelPricingRate {
  readonly provider: string;
  readonly model: string;
  readonly inputUsdPerMillionTokens: number;
  readonly cachedInputUsdPerMillionTokens: number | null;
  readonly outputUsdPerMillionTokens: number;
  /**
   * True when the provider reports `cachedInputTokens` as a SUBSET of `inputTokens`
   * (e.g., OpenAI/Codex SDK), preventing double-counting of cached tokens.
   */
  readonly cachedInputIsSubsetOfInput: boolean;
}

export interface AssetApiPricingRate {
  readonly provider: string;
  readonly unitLabel: string;
  readonly usdPerCall: number;
}

export interface BuildInfraPricingRate {
  readonly buildTarget: "android" | "ios";
  readonly runnerType: "local" | "hosted_ci";
  /** For local workstation builds this should remain null so cloud fees are never fabricated. */
  readonly usdPerMinute: number | null;
}

/**
 * Versioned external pricing table (NEVER hard-coded in Factory source code).
 */
export interface VersionedPricingTable {
  readonly schemaVersion: "1.0";
  readonly pricingVersion: string;
  readonly effectiveDate: string;
  readonly currency: string;
  readonly llmRates: readonly LlmModelPricingRate[];
  readonly assetApiRates: readonly AssetApiPricingRate[];
  readonly buildInfraRates: readonly BuildInfraPricingRate[];
}

export interface CategoryCostSummary {
  readonly recordCount: number;
  /** Sum of known USD amounts only; null when zero records have known/estimable cost. */
  readonly knownUsd: number | null;
  /** True ONLY when every record in this category had a measured/reported/estimable USD cost. */
  readonly complete: boolean;
  readonly measurementSource: CostMeasurementSource;
  readonly isEstimate: boolean;
  readonly unknownCostRecordCount: number;
}

export interface LlmCostSummary extends CategoryCostSummary {
  readonly knownInputTokens: number;
  readonly knownCachedInputTokens: number;
  readonly knownOutputTokens: number;
  readonly knownTotalTokens: number;
  readonly totalTurnsUsed: number;
  readonly recordsWithUnknownTokens: number;
  readonly byProviderModel: readonly {
    readonly provider: string;
    readonly model: string;
    readonly recordCount: number;
    readonly knownInputTokens: number;
    readonly knownCachedInputTokens: number;
    readonly knownOutputTokens: number;
    readonly knownUsd: number | null;
    readonly complete: boolean;
    readonly measurementSource: CostMeasurementSource;
  }[];
}

export interface AssetApiCostSummary extends CategoryCostSummary {
  readonly failedBillableCount: number;
  readonly byProvider: readonly {
    readonly provider: string;
    readonly callCount: number;
    readonly knownUsd: number | null;
    readonly complete: boolean;
  }[];
}

export interface BuildInfraCostSummary extends CategoryCostSummary {
  readonly totalMeasuredDurationMs: number;
  readonly androidBuildCount: number;
  readonly iosBuildCount: number;
  readonly localBuildNote: string;
}

export interface PromptCacheAnalytics {
  readonly observedInputTokens: number;
  readonly observedCachedInputTokens: number;
  /** Ratio in [0, 1] only when observedInputTokens > 0 from measured provider telemetry. */
  readonly observedCacheHitRatio: number | "unknown";
  readonly estimatedCacheSavingsUsd: number | "unknown";
  readonly recordsWithCacheTelemetry: number;
  readonly recordsWithoutCacheTelemetry: number;
  readonly note: string;
}

export interface RetryCostAnalytics {
  readonly initialAttemptRecords: number;
  readonly compileRetryRecords: number;
  readonly reworkAttemptRecords: number;
  readonly retryKnownTokens: number;
  readonly retryKnownUsd: number | null;
  readonly retryHasUnknownMetrics: boolean;
  readonly retryShareOfKnownTokens: number | "unknown";
}

export interface ContextSizeObservation {
  readonly taskId: string;
  readonly attemptId: string;
  readonly packetHash: string;
  readonly fileSliceCount: number;
  readonly interfaceSignatureCount: number;
  readonly contextBytes: number;
  readonly diagnosticBytes: number;
}

export interface ContextSizeAnalytics {
  readonly sampleCount: number;
  readonly averageContextBytes: number | null;
  readonly maxContextBytes: number | null;
  readonly averageDiagnosticBytes: number | null;
  readonly maxDiagnosticBytes: number | null;
}

export interface DeterministicCostRecommendation {
  readonly ruleId:
    | "REC_OVERSIZED_CONTEXT_PACKET"
    | "REC_HIGH_RETRY_TOKEN_SHARE"
    | "REC_LOW_OBSERVED_CACHE_HIT"
    | "REC_LARGE_DIAGNOSTIC_SLICE"
    | "REC_REPEATED_PROVIDER_FAILURES"
    | "REC_UNKNOWN_BILLING_TELEMETRY";
  readonly severity: "info" | "warn";
  readonly summary: string;
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface CostPolicyThresholds {
  readonly maxRecommendedContextBytes?: number;
  readonly maxRecommendedDiagnosticBytes?: number;
  readonly maxRecommendedRetryTokenShare?: number;
  readonly minRecommendedCacheHitRatio?: number;
  readonly repeatedFailureThreshold?: number;
}

export interface AggregateCostTelemetryInput {
  readonly scopeLabel: string;
  readonly projectId: string;
  readonly featureRecordId?: string;
  readonly usageRecords: readonly ToolUsageRecord[];
  readonly attempts?: readonly TaskAttemptRecord[];
  readonly builds?: readonly BuildRecord[];
  readonly contextObservations?: readonly ContextSizeObservation[];
  readonly pricingTable?: VersionedPricingTable;
  readonly thresholds?: CostPolicyThresholds;
}

export interface CostTelemetryReport {
  readonly generatedAtUtc: string;
  readonly scopeLabel: string;
  readonly projectId: string;
  readonly featureRecordId: string | null;
  readonly pricingVersion: string | null;
  readonly currency: string;
  readonly llmTokensUsedForAnalysis: 0;
  readonly llm: LlmCostSummary;
  readonly assetApi: AssetApiCostSummary;
  readonly buildInfra: BuildInfraCostSummary;
  /** Sum of known subtotals only; NEVER presented as complete when `overallComplete === false`. */
  readonly knownSubtotalUsd: number | null;
  readonly overallComplete: boolean;
  readonly missingCategories: readonly ("llm" | "asset_api" | "build_infra")[];
  readonly integrityNote: string;
  readonly promptCache: PromptCacheAnalytics;
  readonly retryCost: RetryCostAnalytics;
  readonly contextObservability: ContextSizeAnalytics;
  readonly recommendations: readonly DeterministicCostRecommendation[];
}

export interface ResourceAwareTaskCandidate {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specApproved: boolean;
  readonly taskId: string;
  readonly taskKey: string;
  readonly kind: TaskKind;
  readonly complexity: TaskComplexity;
  readonly handler: RuntimeTaskHandler;
  readonly dependenciesSatisfied: boolean;
  readonly hasUncommittedPredecessor: boolean;
  readonly budgetAvailable: boolean;
  readonly reviewGateBlocked: boolean;
  readonly scopePaths: readonly string[];
  readonly assignedSlotId: string;
  readonly canonicalWorktreePath: string;
  readonly canonicalUnityLibraryPath: string;
  readonly requiresUnityProcess: boolean;
  readonly priority: number;
  /** Optional canonical feature-branch ownership key (defaults to `${projectId}:${featureRecordId}`). */
  readonly featureBranchKey?: string;
  /** Optional sticky-slot worktree affinity preference for the feature branch (P4-T03/P4-T13). */
  readonly stickySlotId?: string | null;
  /** Optional resource type for per-resource-type concurrency accounting (defaults to "unity_editor"). */
  readonly resourceType?: LeaseResourceType;
}

export interface ResourceAwareScheduleInput {
  /** Approved MVP default: 1. Never auto-raised without explicit operator configuration. */
  readonly globalMaxConcurrency?: number;
  readonly availableLeaseSlots: number;
  readonly candidates: readonly ResourceAwareTaskCandidate[];
  /** Currently active `feature_branch` lease keys (`${projectId}:${featureRecordId}`). */
  readonly activeFeatureBranchKeys?: readonly string[];
  /** Currently `recovery_blocked` `feature_branch` lease keys. */
  readonly recoveryBlockedFeatureBranchKeys?: readonly string[];
  /** Currently active scoped slot lease keys (`${projectId}:${slotId}`). */
  readonly activeSlotKeys?: readonly string[];
  /** Currently `recovery_blocked` scoped slot lease keys (`${projectId}:${slotId}`). */
  readonly recoveryBlockedSlotKeys?: readonly string[];
  /** Total active + `recovery_blocked` slot leases counted against `globalMaxConcurrency`. */
  readonly holdingSlotLeaseCount?: number;
  /** Total active + `recovery_blocked` `feature_branch` leases counted against `globalMaxConcurrency`. */
  readonly holdingBranchLeaseCount?: number;
}

export interface ResourceAwareScheduleDecision {
  readonly llmTokensUsedForScheduling: 0;
  /** Explicit boundary marker: planning is pure/read-only and strictly distinct from authoritative DB lease acquisition. */
  readonly planningOnly: true;
  readonly effectiveConcurrencyLimit: number;
  readonly executionMode: "sequential" | "parallel_isolated";
  readonly stickyAffinityHonored: boolean;
  readonly globalHoldingSlotLeasesAccounted: number;
  readonly globalHoldingBranchLeasesAccounted: number;
  readonly selected: readonly ResourceAwareTaskCandidate[];
  readonly deferred: readonly {
    readonly taskId: string;
    readonly taskKey: string;
    readonly reason: string;
  }[];
}
