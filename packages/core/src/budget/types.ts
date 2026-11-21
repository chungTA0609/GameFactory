import type { TaskHandler } from "@game-factory/contracts";
import type { CostCategory, ToolExecutionStatus } from "../repositories/types.js";
import type { ResolveFailedTaskResult } from "../workflow/types.js";

/**
 * Explicit distinction between measured token count and unavailable provider metrics.
 * Never fabricate 0 for an LLM provider that did not expose token usage.
 */
export type TokenMetricValue = number | "unknown";

export const PROVIDER_USAGE_CAP_NUANCE =
  "Providers may report actual token usage only after an LLM call finishes. The Control Plane enforces stop-before-next-call decisions using cumulative recorded usage and pre-call estimates (plus provider output caps where supported), and never claims an absolute hard spending ceiling without a provider-enforced cap." as const;

export interface AttemptBudgetPolicy {
  readonly handler: TaskHandler;
  readonly maxTokens: number;
  readonly maxTurns: number;
  readonly maxCompileRetries: number;
}

export interface ProviderUsageMetrics {
  readonly inputTokens: TokenMetricValue;
  readonly cachedInputTokens: TokenMetricValue;
  readonly outputTokens: TokenMetricValue;
  readonly turnsUsed: number;
  readonly estimatedCostUsd?: number | null;
  readonly durationMs?: number | null;
  readonly providerEnforcedOutputCap?: boolean;
}

export interface AccumulatedBudgetUsage {
  readonly turnsUsed: number;
  readonly knownInputTokens: number;
  readonly knownCachedInputTokens: number;
  readonly knownOutputTokens: number;
  readonly knownTotalTokens: number;
  readonly hasUnknownTokenMetrics: boolean;
}

export interface PreCallBudgetCheckInput {
  readonly policy: AttemptBudgetPolicy;
  readonly accumulated: AccumulatedBudgetUsage;
  readonly estimatedNextCallTokens?: number;
  /** False if lease, budget accounting, or prior recovery state is unknown/corrupted (fail-closed). */
  readonly stateHealthy?: boolean;
}

export interface PreCallBudgetDecision {
  readonly allowed: boolean;
  readonly action: "proceed" | "stop_and_block";
  readonly reason: string;
  readonly remainingTurns: number;
  readonly remainingTokens: number | "unknown";
  readonly providerNuance: typeof PROVIDER_USAGE_CAP_NUANCE;
}

export type FailureClassCategory =
  | "compile_error"
  | "static_check_error"
  | "budget_exceeded"
  | "guardrail_violation"
  | "lease_or_recovery_error"
  | "spec_unapproved"
  | "provider_auth_error"
  | "unknown_fatal";

export interface FailureClassification {
  readonly category: FailureClassCategory;
  readonly retryable: boolean;
  readonly reason: string;
}

export interface RecordUsageForAttemptInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly costCategory: CostCategory;
  readonly handler: TaskHandler;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly toolName?: string | null;
  readonly metrics: ProviderUsageMetrics;
  readonly executionStatus: ToolExecutionStatus;
  readonly idempotencyKey: string;
}

export interface HandleFailedAttemptInput {
  readonly taskId: string;
  readonly failedAttemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  readonly failureCategory: FailureClassCategory;
  readonly failureReason: string;
  readonly retryAttemptIdempotencyKey?: string;
  readonly beforeTaskRef?: string | null;
  /** Set false if lease/budget/worktree recovery state is uncertain -> forces Blocked. */
  readonly stateHealthy?: boolean;
}

export interface HandleFailedAttemptResult {
  readonly classification: FailureClassification;
  readonly usage: AccumulatedBudgetUsage;
  readonly workflowResult: ResolveFailedTaskResult;
}
