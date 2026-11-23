import type {
  BudgetRetryCoordinator,
  CommitTaskChangesResult,
  DagScheduler,
  DependencyReleaseEligibility,
  FactoryConfig,
  FactoryRepositories,
  FixedWorktreeManager,
  GuardedCommitPolicy,
  HandleFailedAttemptResult,
  ResourceLeaseManager,
  ScheduledTaskClaim,
  ScopeDiffGuardrails,
  StaticCheckRunner,
  StaticCheckRunResult,
  StatelessTaskPacket,
  StatelessTaskPacketBuilder,
  TaskState,
  TrustedUnityOperationReceipt,
  WorkflowEngine
} from "@game-factory/core";
import type {
  AntigravityEditKind,
  AntigravityOperation,
  AntigravityTaskExecutionResult,
  AntigravityTaskExecutor
} from "../antigravity/index.js";
import type {
  CodexTaskExecutionResult,
  CodexTaskExecutor
} from "../codex/index.js";
import type {
  ModelTierOverrides,
  PromptCacheTelemetrySnapshot,
  ResolvedModelTierDecision
} from "../prompts/index.js";
import type { WorkerExecutorErrorCode } from "./errors.js";

/**
 * Optional authorized Unity Editor Builder hook invoked after C# provider edits when a task
 * also requires Unity Editor scene/prefab construction (ADR-08). Must return verifiable
 * Control-Plane `TrustedUnityOperationReceipt` records; never writes Unity YAML from TS.
 */
export interface AuthorizedUnityBuilderStepInput {
  readonly worktreePath: string;
  readonly unityProjectPath: string;
  readonly packet: StatelessTaskPacket;
  readonly claim: ScheduledTaskClaim;
  readonly actor: string;
  readonly abortSignal: AbortSignal;
}

export interface AuthorizedUnityBuilderStepResult {
  readonly status: "PASS" | "FAIL" | "BLOCKED";
  readonly summary: string;
  readonly receipts: readonly TrustedUnityOperationReceipt[];
  readonly errorSlice?: string | null;
}

export type AuthorizedUnityBuilderStep = (
  input: AuthorizedUnityBuilderStepInput
) => Promise<AuthorizedUnityBuilderStepResult>;

export interface StatelessWorkerDependencies {
  readonly factoryConfig: FactoryConfig;
  readonly repos: FactoryRepositories;
  readonly workflow: WorkflowEngine;
  readonly scheduler: DagScheduler;
  readonly leaseManager: ResourceLeaseManager;
  readonly worktreeManager: FixedWorktreeManager;
  readonly packetBuilder: StatelessTaskPacketBuilder;
  readonly budgetCoordinator: BudgetRetryCoordinator;
  readonly diffGuardrails: ScopeDiffGuardrails;
  readonly staticCheckRunner: StaticCheckRunner;
  readonly commitPolicy: GuardedCommitPolicy;
  readonly codexExecutor?: CodexTaskExecutor;
  readonly antigravityExecutor?: AntigravityTaskExecutor;
}

export interface ExecuteClaimedCodeSceneTaskInput {
  /** Authoritative P0-06 scheduled claim (Ready task + attempt + active slot lease). */
  readonly claim: ScheduledTaskClaim;
  readonly featureId: string;
  readonly actor: string;
  readonly policyVersion?: string;
  readonly unityEditorVersion: string;
  /** Required only for Antigravity `small_local` tasks to specify the single authorized target file & operation. */
  readonly antigravityRequest?: {
    readonly targetFiles: readonly string[];
    readonly operation: AntigravityOperation;
    readonly editKind?: AntigravityEditKind;
    readonly apply?: boolean;
    readonly expectedDiff?: string;
    readonly requireHardProviderTokenCap?: boolean;
  };
  /** Optional model-tier overrides (never hard-coded, never overrides handler). */
  readonly modelTierOverrides?: ModelTierOverrides;
  /** Optional task-lifetime token/turn caps. */
  readonly taskLifetimeMaxTokens?: number;
  readonly taskLifetimeMaxTurns?: number;
  /** Optional Unity Editor Builder step returning trusted P0-08 provenance receipts. */
  readonly unityBuilderStep?: AuthorizedUnityBuilderStep;
  /** Whether authoritative Unity batchmode compilation is required (defaults to true). */
  readonly requireUnityCompile?: boolean;
  /**
   * Whether guarded Git commit after Static Check PASS is authorized (defaults to true for
   * direct worker calls; CLI composition explicitly threads `--commit` so omission never
   * performs an implicit commit or advances a task without a committed SHA).
   */
  readonly commitChanges?: boolean;
  /** Lease renewal TTL in ms for heartbeat (defaults to 300_000). */
  readonly leaseHeartbeatTtlMs?: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly knownSecrets?: readonly string[];
}

export interface StatelessWorkerRunMetadata {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly taskRunId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly attemptKind: StatelessTaskPacket["attemptKind"];
  readonly slotId: string;
  readonly worktreePath: string | null;
  readonly unityProjectPath: string | null;
  readonly gitBranch: string | null;
  readonly beforeTaskRef: string | null;
  readonly startedAtUtc: string;
  readonly finishedAtUtc: string;
  readonly durationMs: number;
}

export type StatelessWorkerOutcomeStatus =
  | "HUMAN_REVIEW_PENDING"
  | "RETRY_SCHEDULED"
  | "BLOCKED"
  | "FAILED";

export interface StatelessWorkerRunResult {
  readonly status: StatelessWorkerOutcomeStatus;
  readonly finalTaskState: TaskState | null;
  readonly finalTaskStateConfirmed?: boolean;
  readonly summary: string;
  readonly errorCode: WorkerExecutorErrorCode | string | null;
  readonly metadata: StatelessWorkerRunMetadata;
  readonly modelTier: ResolvedModelTierDecision | null;
  readonly packetHash: string | null;
  readonly stablePrefixHash: string | null;
  readonly promptCacheTelemetry: PromptCacheTelemetrySnapshot | null;
  readonly codexResult: CodexTaskExecutionResult | null;
  readonly antigravityResult: AntigravityTaskExecutionResult | null;
  readonly staticCheckResult: StaticCheckRunResult | null;
  readonly commitRecord: CommitTaskChangesResult | null;
  readonly retryResolution: HandleFailedAttemptResult | null;
  readonly dependencyEligibility: DependencyReleaseEligibility | null;
  readonly leaseReleased: boolean;
  /** True when rollback/worktree uncertainty kept protected leases in `recovery_blocked` (P4-T04). */
  readonly leaseRetainedForRecovery?: boolean;
  /** Always false: runtime workers NEVER self-approve Human Review or features. */
  readonly humanReviewCompleted: false;
}
