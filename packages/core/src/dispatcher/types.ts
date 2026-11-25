import type { ReviewGateMode } from "@game-factory/contracts";
import type {
  FactoryRepositories,
  ResourceLeaseRecord,
  TaskRecord,
  TaskState
} from "../repositories/index.js";
import type {
  DagScheduleEvaluation,
  DagScheduler,
  ResourceLeaseManager,
  ScheduledTaskClaim,
  ScheduleFeatureInput
} from "../scheduler/index.js";
import type {
  FeatureCompletionEligibility,
  WorkflowEngine
} from "../workflow/index.js";

export type DispatchRoutingRuleId =
  | "ROUTE_ASSET_SCRIPT"
  | "ROUTE_CI_BUILD"
  | "ROUTE_SMALL_LOCAL_ANTIGRAVITY"
  | "ROUTE_CORE_COMPLEX_CODEX"
  | "ROUTE_UNKNOWN_HANDLER_BLOCKED"
  | "ROUTE_INVALID_CLASSIFICATION_BLOCKED"
  | "ROUTE_INVALID_BUDGET_BLOCKED"
  | "ROUTE_EMPTY_SCOPE_BLOCKED"
  | "ROUTE_HANDLER_PORT_UNCONFIGURED_BLOCKED";

export type DispatchTargetRoute =
  | "asset_pipeline"
  | "antigravity_mcp"
  | "codex_sdk"
  | "ci_build"
  | "blocked";

/**
 * Auditable, 100% deterministic Control Plane routing decision (ADR-01, ADR-06, FCT-P1-09).
 * Uses strictly 0 LLM tokens and never falls back silently between handlers.
 */
export interface RoutingDecisionRecord {
  readonly ruleId: DispatchRoutingRuleId;
  readonly allowed: boolean;
  readonly targetRoute: DispatchTargetRoute;
  readonly usesLlm: boolean;
  /** Compile-time & runtime proof that Control Plane routing uses 0 LLM tokens. */
  readonly llmTokensUsedForRouting: 0;
  readonly taskId: string;
  readonly taskKey: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly kind: string;
  readonly complexity: string;
  readonly handler: string;
  readonly decidedAtUtc: string;
  readonly reason: string;
}

export interface EvaluateTaskRouteInput {
  readonly task: Pick<
    TaskRecord,
    | "id"
    | "taskKey"
    | "featureRecordId"
    | "specRevisionId"
    | "kind"
    | "complexity"
    | "handler"
    | "scope"
    | "maxTokens"
    | "maxTurns"
    | "compileRetries"
  >;
  readonly specRevision: string;
  readonly nowUtc?: string;
}

export interface DispatchPortContext {
  readonly claim: ScheduledTaskClaim;
  readonly featureId: string;
  readonly actor: string;
  readonly routingDecision: RoutingDecisionRecord;
}

export type DispatchedHandlerStatus =
  | "HUMAN_REVIEW_PENDING"
  | "RETRY_SCHEDULED"
  | "BLOCKED"
  | "FAILED";

export interface DispatchedHandlerOutcome {
  readonly status: DispatchedHandlerStatus;
  readonly finalTaskState: TaskState | null;
  readonly finalTaskStateConfirmed?: boolean;
  readonly summary: string;
  readonly errorCode?: string | null;
  readonly commitSha?: string | null;
  /** True when the handler port already released the claimed slot lease. */
  readonly leaseAlreadyReleased?: boolean;
  /**
   * True when the handler intentionally retained protected lease(s) as `recovery_blocked`
   * due to uncertain rollback/worktree state (P4-T04). Dispatcher MUST NOT release them.
   */
  readonly leaseRetainedForRecovery?: boolean;
  /** Always false: runtime workers/dispatchers NEVER auto-complete Human Review. */
  readonly humanReviewCompleted: false;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Narrow handler execution ports bound at the CLI/Worker composition boundary so
 * `@game-factory/core` remains 100% zero-LLM with zero dependency on `@game-factory/worker`.
 */
export interface AssetPipelineDispatchPort {
  executeAssetTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome>;
}

export interface AntigravityWorkerDispatchPort {
  executeSmallLocalTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome>;
}

export interface CodexWorkerDispatchPort {
  executeCoreComplexTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome>;
}

export interface CiBuildDispatchPort {
  executeCiBuildTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome>;
}

export interface DispatcherHandlerPorts {
  readonly assetPipeline?: AssetPipelineDispatchPort;
  readonly antigravityWorker?: AntigravityWorkerDispatchPort;
  readonly codexWorker?: CodexWorkerDispatchPort;
  readonly ciBuild?: CiBuildDispatchPort;
}

export type ProviderPreflightFailureKind =
  | "outage"
  | "timeout"
  | "initialization_failed"
  | "invalid_configuration"
  | "unavailable";

export interface ProviderPreflightCheckInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly task: TaskRecord;
  readonly routingDecision: RoutingDecisionRecord;
  readonly actor: string;
  readonly signal?: AbortSignal;
}

export interface ProviderPreflightCheckResult {
  readonly available: boolean;
  readonly provider: string;
  readonly failureKind?: ProviderPreflightFailureKind;
  readonly reason: string;
  readonly checkedAtUtc?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Deterministic pre-claim provider availability preflight port (P4-T12).
 * Invoked strictly BEFORE acquiring any execution lease, creating attempts, or
 * consuming task retry budgets. Must never perform silent provider fallback (ADR-06)
 * or invoke LLM orchestration.
 */
export interface ProviderAvailabilityPreflightPort {
  checkProviderAvailability(
    input: ProviderPreflightCheckInput
  ): Promise<ProviderPreflightCheckResult>;
}

export interface RuleBasedDispatcherDependencies {
  readonly repos: FactoryRepositories;
  readonly workflow: WorkflowEngine;
  readonly scheduler: DagScheduler;
  readonly leaseManager: ResourceLeaseManager;
  readonly ports: DispatcherHandlerPorts;
  /**
   * Optional P4-T12 pre-claim provider availability preflight port. When wired,
   * verifies availability of the selected deterministic route strictly BEFORE
   * `prepareExecutionSlots` and `scheduler.scheduleNextTask` acquire any lease.
   */
  readonly providerPreflight?: ProviderAvailabilityPreflightPort;
  /** Bounded timeout in milliseconds for provider availability preflight (defaults to 10000). */
  readonly providerPreflightTimeoutMs?: number;
  /**
   * Optional pre-dispatch hook executed AFTER spec approval verification and strictly
   * BEFORE `scheduler.scheduleNextTask` acquires an active execution lease (FRR-002).
   * Ensures persistent worktree slots are safely initialized across all four routes
   * without deadlocking on `WT_ACTIVE_LEASE_BLOCKS_OP`.
   */
  readonly prepareExecutionSlots?: (input: {
    readonly projectId: string;
    readonly actor: string;
  }) => Promise<void>;
}

export interface DispatchFeatureCycleInput extends ScheduleFeatureInput {
  readonly featureId: string;
}

export interface DispatchExecutedResult {
  readonly status: "dispatched";
  readonly llmTokensUsedForRouting: 0;
  readonly reviewGateMode: ReviewGateMode;
  readonly routingDecision: RoutingDecisionRecord;
  readonly claim: ScheduledTaskClaim;
  readonly outcome: DispatchedHandlerOutcome;
  readonly leaseReleased: boolean;
  readonly leaseQuarantineConfirmed?: boolean;
  readonly leaseDispositions?: readonly {
    readonly leaseId: string;
    readonly observedStatus: string;
    readonly confirmedQuarantined: boolean;
    readonly detail: string;
  }[];
  readonly humanReviewCompleted: false;
}

export interface DispatchBlockedResult {
  readonly status: "blocked";
  readonly llmTokensUsedForRouting: 0;
  readonly reviewGateMode: ReviewGateMode;
  readonly routingDecision: RoutingDecisionRecord;
  readonly claim: ScheduledTaskClaim;
  readonly finalTaskState: TaskState | null;
  readonly finalTaskStateConfirmed?: boolean;
  readonly taskTransitionAttempted?: boolean;
  readonly leaseQuarantineConfirmed?: boolean;
  readonly leaseDispositions?: readonly {
    readonly leaseId: string;
    readonly observedStatus: string;
    readonly confirmedQuarantined: boolean;
    readonly detail: string;
  }[];
  readonly reason: string;
  readonly leaseReleased: boolean;
  readonly humanReviewCompleted: false;
}

export interface DispatchIdleResult {
  readonly status: "idle";
  readonly llmTokensUsedForRouting: 0;
  readonly reason: string;
  readonly promotedTaskIds: readonly string[];
  readonly evaluation: DagScheduleEvaluation;
  readonly featureCompletion: FeatureCompletionEligibility;
  readonly humanReviewCompleted: false;
}

export interface DispatchSlotsBusyResult {
  readonly status: "slots_busy";
  readonly llmTokensUsedForRouting: 0;
  readonly reason: string;
  readonly activeLeases: readonly ResourceLeaseRecord[];
  readonly promotedTaskIds: readonly string[];
  readonly evaluation: DagScheduleEvaluation;
  readonly humanReviewCompleted: false;
}

export interface DispatchRecoveryBlockedResult {
  readonly status: "blocked_for_recovery";
  readonly llmTokensUsedForRouting: 0;
  readonly reason: string;
  readonly blockedLeases: readonly ResourceLeaseRecord[];
  readonly humanReviewCompleted: false;
}

export interface DispatchProviderUnavailableResult {
  readonly status: "provider_unavailable";
  readonly llmTokensUsedForRouting: 0;
  readonly provider: string;
  readonly failureKind: ProviderPreflightFailureKind;
  readonly reason: string;
  readonly task: TaskRecord;
  readonly routingDecision: RoutingDecisionRecord;
  readonly leaseAcquired: false;
  readonly taskRemainsReady: boolean;
  readonly retryBudgetConsumed: 0;
  readonly fallbackAttempted: false;
  readonly humanReviewCompleted: false;
  readonly checkedAtUtc: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type DispatchCycleResult =
  | DispatchExecutedResult
  | DispatchBlockedResult
  | DispatchIdleResult
  | DispatchSlotsBusyResult
  | DispatchRecoveryBlockedResult
  | DispatchProviderUnavailableResult;
