import type { ReviewGateMode, TaskHandler } from "@game-factory/contracts";
import type { Tier4bSourceBaselineLockHook } from "../repositories/lock-order.js";
import type {
  AuditEventRecord,
  LeaseResourceType,
  ResourceLeaseRecord,
  TaskAttemptRecord,
  TaskDependencyRecord,
  TaskRecord
} from "../repositories/types.js";
import type {
  DependencyReleaseEligibility,
  FeatureCompletionEligibility,
  TransitionAttemptResult
} from "../workflow/types.js";

export const MVP_DEFAULT_CONCURRENCY = 1 as const;
export const MAX_ALLOWED_SLOTS = 2 as const;
export const MVP_DEFAULT_SLOT_ID = "slot-1" as const;
export const DEFAULT_SLOT_RESOURCE_TYPE: LeaseResourceType = "unity_editor";

/**
 * General fenced resource lease token supporting nullable `taskId` / `attemptId`
 * (e.g., pre-execution feature branch bootstrap and worktree handoff leases).
 */
export interface ResourceLeaseToken {
  readonly leaseId: string;
  readonly projectId: string;
  readonly resourceType: LeaseResourceType;
  readonly resourceKey: string;
  readonly slotId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly expiresAt: string;
}

export interface LeaseClaimToken extends ResourceLeaseToken {
  readonly taskId: string;
  readonly attemptId: string;
}

/**
 * Narrow internal contract for upcoming FCT-P0-07 (fixed Git worktree manager)
 * and FCT-P1-03 / FCT-P1-08 (Unity CLI & Stateless Worker):
 * Every mutating Git/worktree or Unity.exe step MUST verify this lease token
 * via LeaseFencingGuard.assertLeaseFencingValid before executing.
 */
export interface WorktreeSlotBinding {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly gitBranch: string;
  readonly slotId: string;
  readonly lease: LeaseClaimToken;
  /** Optional continuous `feature_branch` lease held alongside the slot lease (P4-T03). */
  readonly branchLease?: ResourceLeaseToken;
}

export interface LeaseFencingGuard {
  assertLeaseFencingValid(claim: LeaseClaimToken): Promise<ResourceLeaseRecord>;
  renewClaimedLease(claim: LeaseClaimToken, ttlMs: number): Promise<ResourceLeaseRecord>;
  releaseClaimedLease(
    claim: LeaseClaimToken,
    actor?: string
  ): Promise<{ readonly lease: ResourceLeaseRecord; readonly alreadyReleased: boolean }>;
}

export interface StartLeaseHeartbeatOptions {
  /** Lease TTL in milliseconds requested on each renewal (must be positive integer). */
  readonly ttlMs: number;
  /** Optional renewal interval in milliseconds (must be strictly less than ttlMs). */
  readonly intervalMs?: number;
  /** Optional callback invoked immediately if renewal fails or fencing is lost. */
  readonly onRenewalFailure?: (error: Error, claim: LeaseClaimToken) => void;
}

export interface LeaseHeartbeatHandle {
  /** Aborts immediately when lease renewal fails or fencing is lost so active work (e.g. Unity) can stop/isolate. */
  readonly signal: AbortSignal;
  readonly ttlMs: number;
  readonly intervalMs: number;
  readonly currentClaim: LeaseClaimToken;
  readonly renewalCount: number;
  readonly failed: boolean;
  readonly failureError: Error | null;
  /** Throws `failureError` if lease renewal has failed; no-op while healthy. */
  assertHealthy(): void;
  /** Stops future renewals and awaits any in-flight renewal so release never races renewal. */
  stop(): Promise<void>;
}

/**
 * Pluggable safety probe used by FCT-P0-07 / FCT-P1-03 to prove that an expired
 * lease's previous owner process and Unity.exe are no longer alive before clearing
 * a recovery_blocked slot. If uncertain, return { safeToRecover: false, reason }.
 */
export interface SlotLivenessVerifier {
  verifyOwnerTerminated(
    lease: ResourceLeaseRecord
  ): Promise<{ readonly safeToRecover: boolean; readonly reason: string }>;
}

export interface TaskScheduleStatus {
  readonly task: TaskRecord;
  readonly dependencyEligibility: DependencyReleaseEligibility;
  readonly unmetDependencyTaskIds: readonly string[];
  readonly unmetDependencyTaskKeys: readonly string[];
  readonly allDependenciesSatisfied: boolean;
  readonly topologicalIndex: number;
}

export interface DagScheduleEvaluation {
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly specApproved: boolean;
  readonly topologicalOrder: readonly string[];
  readonly statuses: readonly TaskScheduleStatus[];
  readonly promotableToReady: readonly TaskRecord[];
  readonly claimableReady: readonly TaskRecord[];
  readonly waitingOnDependencies: readonly TaskRecord[];
  readonly waitingForHumanReview: readonly TaskRecord[];
  readonly activeInFlight: readonly TaskRecord[];
  readonly failedTasks: readonly TaskRecord[];
  readonly blockedTasks: readonly TaskRecord[];
  readonly completedTasks: readonly TaskRecord[];
}

export interface EvaluateDagScheduleInput {
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly specApproved: boolean;
  readonly tasks: readonly TaskRecord[];
  readonly dependencies: readonly TaskDependencyRecord[];
  /** Optional validated topological taskKey order from P0-03 validateTasksDocument. */
  readonly validatedTaskKeyOrder?: readonly string[];
}

export interface SchedulerOptions {
  /** Number of fixed Unity/worktree slots. MVP working default is 1 (max 2 per ADR-07). */
  readonly maxConcurrency?: number;
  /**
   * Optional global active/holding lease ceiling across ALL projects in PostgreSQL (FCR-004).
   * Enforced atomically via transaction-scoped `pg_advisory_xact_lock` inside the claim transaction.
   */
  readonly globalMaxConcurrency?: number;
  /** Explicit slot IDs (defaults to ["slot-1"] for concurrency=1). */
  readonly slotIds?: readonly string[];
  /** Resource type locked per slot (defaults to "unity_editor"). */
  readonly slotResourceType?: LeaseResourceType;
  /** Default lease TTL in milliseconds (defaults to 300_000 ms = 5 minutes). */
  readonly defaultLeaseTtlMs?: number;
}

export interface ScheduleFeatureInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly holderId: string;
  readonly actor: string;
  readonly leaseTtlMs?: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
  /**
   * Optional allowlist of execution handlers eligible for promotion and claiming in this
   * scheduling cycle (e.g. `["asset_script", "ci_build"]` for `factory run deterministic`).
   * Omit to preserve unfiltered scheduling across all handlers; empty arrays are rejected.
   */
  readonly allowedHandlers?: readonly TaskHandler[];
  readonly beforeTaskRef?: string | null;
  /** Optional sticky-affinity slot preference verified against live Git worktree state (P4-T03). */
  readonly preferredSlotId?: string;
  /** Optional Tier 4b source-baseline lock hook (P4-T02/P4-T05 compatibility). */
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  /**
   * When true, atomically acquires a fenced `feature_branch` lease alongside the slot lease
   * inside the claim transaction, honoring per-`resource_type` `globalMaxConcurrency` (P4-T03).
   */
  readonly acquireFeatureBranchLease?: boolean;
}

export interface PromoteEligibleTasksResult {
  readonly evaluation: DagScheduleEvaluation;
  readonly promotedTaskIds: readonly string[];
  readonly alreadyPromotedTaskIds: readonly string[];
  readonly skippedUnmetDependencyTaskIds?: readonly string[];
}

export interface ScheduledTaskClaim {
  readonly status: "claimed";
  readonly task: TaskRecord;
  readonly attempt: TaskAttemptRecord;
  readonly lease: ResourceLeaseRecord;
  /** Present when a `feature_branch` lease was atomically acquired with the claim. */
  readonly branchLeaseRecord?: ResourceLeaseRecord;
  readonly slot: WorktreeSlotBinding;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly promotedTaskIds: readonly string[];
  readonly evaluation: DagScheduleEvaluation;
}

export interface SchedulerIdleResult {
  readonly status: "idle";
  readonly reason: string;
  readonly promotedTaskIds: readonly string[];
  readonly evaluation: DagScheduleEvaluation;
  readonly featureCompletion: FeatureCompletionEligibility;
}

export interface SchedulerSlotsBusyResult {
  readonly status: "slots_busy";
  readonly reason: string;
  readonly activeLeases: readonly ResourceLeaseRecord[];
  readonly promotedTaskIds: readonly string[];
  readonly evaluation: DagScheduleEvaluation;
}

export interface SchedulerRecoveryBlockedResult {
  readonly status: "blocked_for_recovery";
  readonly reason: string;
  readonly blockedLeases: readonly ResourceLeaseRecord[];
  readonly activeLeases: readonly ResourceLeaseRecord[];
  readonly evaluation: DagScheduleEvaluation;
}

export type ScheduleCycleResult =
  | ScheduledTaskClaim
  | SchedulerIdleResult
  | SchedulerSlotsBusyResult
  | SchedulerRecoveryBlockedResult;

export interface StartClaimedTaskInput {
  readonly claim: ScheduledTaskClaim;
  readonly actor: string;
  readonly beforeTaskRef?: string | null;
}

export interface StartClaimedTaskResult extends TransitionAttemptResult {
  readonly lease: ResourceLeaseRecord;
  readonly branchLease?: ResourceLeaseRecord;
}

export interface LeaseRecoveryResult {
  readonly lease: ResourceLeaseRecord;
  readonly auditEvent: AuditEventRecord;
}
