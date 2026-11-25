import type { ReviewGateMode } from "@game-factory/contracts";
import type {
  AuditEventRecord,
  LeaseResourceType,
  ReviewActionRecord,
  ReworkPersistenceResult,
  SpecApprovalRecord,
  SqlExecutor,
  StaticCheckStatus,
  TaskAttemptRecord,
  TaskRecord,
  TaskRunRecord,
  TaskState,
  Tier4bSourceBaselineLockHook
} from "../repositories/index.js";
import type { SourceBaselineGitInspector } from "./source-baseline.js";

export const TASK_STATES = [
  "Created",
  "Ready",
  "Running",
  "Static Check",
  "Human Review",
  "Completed",
  "Failed",
  "Blocked"
] as const;

export const ALLOWED_TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  Created: ["Ready"],
  Ready: ["Running"],
  Running: ["Static Check", "Failed"],
  "Static Check": ["Human Review", "Failed"],
  Failed: ["Ready", "Blocked"],
  "Human Review": ["Completed", "Ready", "Blocked"],
  Completed: [],
  Blocked: []
};

export interface RetryBudgetSnapshot {
  readonly handler: TaskRecord["handler"];
  readonly compileRetriesUsed: number;
  readonly maxCompileRetries: number;
  /** LLM tokens accumulated within the active initial/rework cycle. */
  readonly tokensUsed?: number;
  readonly maxTokens: number;
  /** LLM turns accumulated within the active initial/rework cycle. */
  readonly turnsUsed?: number;
  readonly maxTurns: number;
  /** Optional historical task-lifetime LLM tokens across all cycles (enforced when taskLifetimeMaxTokens is set). */
  readonly taskLifetimeTokensUsed?: number;
  /** Optional explicitly approved task-lifetime token limit across all cycles. */
  readonly taskLifetimeMaxTokens?: number;
  /** Optional historical task-lifetime LLM turns across all cycles (enforced when taskLifetimeMaxTurns is set). */
  readonly taskLifetimeTurnsUsed?: number;
  /** Optional explicitly approved task-lifetime turn limit across all cycles. */
  readonly taskLifetimeMaxTurns?: number;
  readonly recoverable?: boolean;
  /** When "blocked" (environment/verification/lease blocker), automatic compile retries are forbidden. */
  readonly staticCheckStatus?: StaticCheckStatus | null;
}

export interface RetryPolicyDecision {
  readonly canRetry: boolean;
  readonly targetState: "Ready" | "Blocked";
  readonly reason: string;
}

export interface DependencyReleaseEligibility {
  readonly taskId: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly isMilestoneGate: boolean;
  readonly currentState: TaskState;
  readonly staticCheckStatus: StaticCheckStatus | null;
  readonly dependencyReleasable: boolean;
  readonly requiresIndividualHumanReview: boolean;
  readonly reason: string;
}

export interface FeatureCompletionCheckInput {
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly specApproval: SpecApprovalRecord | undefined;
  readonly tasks: readonly TaskRecord[];
  readonly humanApprovedTaskIds: ReadonlySet<string>;
}

export interface FeatureCompletionEligibility {
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly specApproved: boolean;
  readonly eligibleForCompletion: boolean;
  readonly eligibleForRelease: boolean;
  readonly blockingReasons: readonly string[];
  readonly approvedMilestoneTaskIds: readonly string[];
  readonly pendingMilestoneTaskIds: readonly string[];
}

export interface MarkTaskReadyInput {
  readonly taskId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  readonly runIdempotencyKey: string;
  readonly attemptIdempotencyKey: string;
  readonly beforeTaskRef?: string | null;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
}

export interface MarkTaskReadyResult {
  readonly task: TaskRecord;
  readonly taskRun: TaskRunRecord;
  readonly attempt: TaskAttemptRecord;
  readonly auditEvent: AuditEventRecord;
}

export interface StartTaskAttemptInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  readonly beforeTaskRef?: string | null;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  /**
   * Optional Tier 7 hook executed strictly AFTER Tier 5/6 locks & updates and BEFORE Tier 9
   * audit_events INSERT (used by `DagScheduler.startClaimedTask` to enforce `T2..T6 -> T7 -> T9`).
   */
  readonly beforeAuditHook?: (tx: SqlExecutor) => Promise<void>;
}

export interface TransitionAttemptResult {
  readonly task: TaskRecord;
  readonly attempt: TaskAttemptRecord;
  readonly auditEvent: AuditEventRecord;
}

export interface EnterStaticCheckInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly actor: string;
}

export interface RecordStaticCheckPassInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly actor: string;
  readonly staticCheckStatus: StaticCheckStatus;
  readonly summary?: string;
}

export interface TaskOutputManifestEntryInput {
  readonly relativePath: string;
  readonly artifactType:
    | "source_ref"
    | "asset_ref"
    | "unity_scene"
    | "unity_prefab"
    | "apk"
    | "aab"
    | "ipa";
  readonly sha256: string;
  readonly byteLength: number;
  readonly storageRef?: string;
}

export interface CompleteStaticCheckPassOutputManifestInput {
  readonly baselineId: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly outputs: readonly TaskOutputManifestEntryInput[];
  readonly idempotencyKey: string;
  /**
   * Optional worktree root for pre-transaction on-disk SHA-256 and regular-file verification
   * (executes strictly outside the PostgreSQL transaction).
   */
  readonly worktreePath?: string;
  /**
   * Optional Git inspector for pre-transaction authoritative commit/tree & baseline-ancestry
   * verification (executes strictly outside the PostgreSQL transaction).
   */
  readonly gitInspector?: SourceBaselineGitInspector;
}

export interface CompleteStaticCheckPassInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly actor: string;
  readonly staticCheckStatus: StaticCheckStatus;
  readonly commitSha?: string | null;
  /**
   * When true, refuses transitioning from Static Check to Human Review unless a
   * non-empty Git commit SHA is supplied or already persisted on the attempt.
   */
  readonly requireCommittedSha?: boolean;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  /**
   * Optional P4-T09 A2 baseline-bound TaskOutputManifest recorded atomically in `audit_events`
   * (`event_type = 'task.output_manifest.recorded'`) alongside the Static Check -> Human Review
   * transition.
   */
  readonly outputManifest?: CompleteStaticCheckPassOutputManifestInput;
  /**
   * Optional Tier 7 active lease fencing verification (`FOR SHARE` + fresh `clock_timestamp()`)
   * executed strictly AFTER Tier 5/6 locks & updates and BEFORE Tier 9 audit_events INSERT.
   */
  readonly activeLease?: {
    readonly leaseId: string;
    readonly projectId: string;
    readonly resourceType: LeaseResourceType;
    readonly resourceKey: string;
    readonly slotId: string;
    readonly holderId: string;
    readonly fencingToken: number;
    readonly taskId: string;
    readonly attemptId: string;
  };
}

export interface CompleteStaticCheckPassResult extends TransitionAttemptResult {
  readonly dependencyEligibility: DependencyReleaseEligibility;
  readonly outputManifestEvent?: AuditEventRecord;
  readonly outputManifestIdempotentReplay?: boolean;
}

export interface RecordTaskFailureInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedFromState: "Running" | "Static Check";
  readonly actor: string;
  readonly failureReason: string;
  readonly errorSlice?: string | null;
  /** Optional max UTF-8 bytes for persisted bounded error_slice (defaults to 8192). */
  readonly errorSliceMaxBytes?: number;
  /**
   * Optional persisted Static Check status when recording failure:
   * - Defaults to "fail" when expectedFromState === "Static Check".
   * - Use "blocked" for environment/verification/lease blockers so they are never
   *   misclassified as compiler errors or auto-retried.
   */
  readonly staticCheckStatus?: Extract<StaticCheckStatus, "fail" | "blocked">;
}

export interface ResolveFailedTaskInput {
  readonly taskId: string;
  readonly failedAttemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  readonly retryAttemptIdempotencyKey?: string;
  /** Current-cycle LLM tokens used (merged conservatively with persisted cycle usage in transaction). */
  readonly tokensUsed?: number;
  /** Current-cycle LLM turns used (merged conservatively with persisted cycle usage in transaction). */
  readonly turnsUsed?: number;
  /** Optional historical task-lifetime LLM tokens used (enforced when taskLifetimeMaxTokens is set). */
  readonly taskLifetimeTokensUsed?: number;
  /** Optional explicitly approved task-lifetime token ceiling across all rework cycles. */
  readonly taskLifetimeMaxTokens?: number;
  /** Optional historical task-lifetime LLM turns used (enforced when taskLifetimeMaxTurns is set). */
  readonly taskLifetimeTurnsUsed?: number;
  /** Optional explicitly approved task-lifetime turn ceiling across all rework cycles. */
  readonly taskLifetimeMaxTurns?: number;
  readonly recoverable?: boolean;
  readonly forceBlockReason?: string;
  readonly beforeTaskRef?: string | null;
  /** Optional max UTF-8 bytes for copied compile_retry error_slice (defaults to 8192). */
  readonly errorSliceMaxBytes?: number;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
}

export interface ResolveFailedTaskResult {
  readonly decision: RetryPolicyDecision;
  readonly task: TaskRecord;
  readonly newAttempt?: TaskAttemptRecord;
  readonly auditEvent: AuditEventRecord;
}

export interface ResolveFailedTaskInTxResult {
  readonly decision: RetryPolicyDecision;
  readonly task: TaskRecord;
  readonly newAttempt?: TaskAttemptRecord;
  readonly deferredAuditEvent: import("../repositories/types.js").AppendAuditEventInput;
}

export type CascadeContaminationReason =
  | "logical_dag_dependency"
  | "git_commit_ancestry";

export type CascadeTaskDisposition =
  | "will_block_terminal"
  | "already_blocked"
  | "blocking_active_state"
  | "blocking_completed_state";

export interface CascadeImpactedTaskSummary {
  readonly taskId: string;
  readonly taskKey: string;
  readonly currentState: TaskState;
  readonly latestAttemptId: string | null;
  readonly latestAttemptNumber: number | null;
  readonly latestCommitSha: string | null;
  readonly contaminatedAttemptIds: readonly string[];
  readonly reasons: readonly CascadeContaminationReason[];
  readonly disposition: CascadeTaskDisposition;
}

export interface CascadeImpactPreview {
  readonly schemaVersion: "1.0";
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly targetTaskId: string;
  readonly targetTaskKey: string;
  readonly reviewedAttemptId: string;
  readonly reviewedAttemptNumber: number;
  readonly rejectedCommitSha: string | null;
  readonly contaminatedTasks: readonly CascadeImpactedTaskSummary[];
  readonly contaminatedTaskIds: readonly string[];
  readonly contaminatedAttemptIds: readonly string[];
  readonly unaffectedTaskIds: readonly string[];
  readonly blockingActiveTaskIds: readonly string[];
  readonly blockingCompletedTaskIds: readonly string[];
  readonly requiresCascadeConfirmation: boolean;
  readonly canExecuteOptionACascade: boolean;
  readonly impactFingerprint: string;
}

export interface PreviewCascadeReworkImpactInput {
  readonly taskId: string;
  readonly reviewedAttemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly gitInspector?: SourceBaselineGitInspector;
}

export interface CascadeInvalidatedTaskResult {
  readonly taskId: string;
  readonly taskKey: string;
  readonly previousState: TaskState;
  readonly newState: "Blocked";
  readonly invalidatedAttemptId: string | null;
  readonly invalidatedCommitSha: string | null;
  readonly contaminationReasons: readonly CascadeContaminationReason[];
  readonly auditEventId: string;
}

export interface ApproveTaskReviewInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  readonly note?: string | null;
  readonly reviewIdempotencyKey: string;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  /** When true, also requires an accepted non-quarantined A2 source baseline row. */
  readonly requireVerifiedBaseline?: boolean;
}

export interface HumanReviewDecisionResult {
  readonly task: TaskRecord;
  readonly attempt: TaskAttemptRecord;
  readonly reviewAction: ReviewActionRecord;
  readonly auditEvent: AuditEventRecord;
  readonly dependencyEligibility: DependencyReleaseEligibility;
  readonly idempotentReplay?: boolean;
}

export interface RejectTaskForReworkInput {
  readonly taskId: string;
  readonly reviewedAttemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  /** Canonical non-empty feedback (CLI/UI may label this review_note). */
  readonly humanFeedback: string;
  readonly reviewIdempotencyKey: string;
  readonly attemptIdempotencyKey: string;
  readonly beforeTaskRef?: string | null;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  /**
   * Authoritative SHA-256 `impactFingerprint` from Stage 1 dry-run preview (`P4-DEC-003 Option A`).
   * Required whenever contaminated descendant tasks exist (or when `requireCascadeConfirmation` is true).
   */
  readonly confirmedImpactFingerprint?: string | null;
  /**
   * Canonical P4-T12 alias for `confirmedImpactFingerprint` validated during exact T6a review replay.
   * When both are supplied they must match identically or execution fails closed.
   */
  readonly authorizedImpactFingerprint?: string | null;
  /**
   * Optional read-only Git inspector used outside the DB transaction to discover DAG-independent
   * Git ancestry descendants of the rejected attempt's commit SHA.
   */
  readonly gitInspector?: SourceBaselineGitInspector;
  /**
   * When true, requires an explicit `confirmedImpactFingerprint` match even if the contaminated
   * descendant set is empty.
   */
  readonly requireCascadeConfirmation?: boolean;
  /**
   * When true, requires an accepted non-quarantined A2 source baseline row in `spec_revision_source_baselines`.
   */
  readonly requireVerifiedBaseline?: boolean;
}

export interface RejectTaskForReworkResult extends ReworkPersistenceResult {
  readonly task: TaskRecord;
  readonly idempotentReplay?: boolean;
  readonly impactFingerprint?: string;
  readonly impactPreview?: CascadeImpactPreview;
  readonly cascadeApplied?: boolean;
  readonly invalidatedTasks?: readonly CascadeInvalidatedTaskResult[];
}

export interface BlockTaskInHumanReviewInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  readonly reason: string;
  readonly reviewIdempotencyKey: string;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
}

export interface CheckFeatureCompletionOptions {
  /** Optional project ownership guard; when provided, rejects cross-project featureRecordId mismatches fail-closed. */
  readonly expectedProjectId?: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
}
