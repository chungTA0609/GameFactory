import type { ReviewGateMode } from "@game-factory/contracts";
import type {
  AuditEventRecord,
  ReviewActionRecord,
  ReworkPersistenceResult,
  SpecApprovalRecord,
  StaticCheckStatus,
  TaskAttemptRecord,
  TaskRecord,
  TaskRunRecord,
  TaskState
} from "../repositories/types.js";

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
}

export interface CompleteStaticCheckPassResult extends TransitionAttemptResult {
  readonly dependencyEligibility: DependencyReleaseEligibility;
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
}

export interface ResolveFailedTaskResult {
  readonly decision: RetryPolicyDecision;
  readonly task: TaskRecord;
  readonly newAttempt?: TaskAttemptRecord;
  readonly auditEvent: AuditEventRecord;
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
}

export interface HumanReviewDecisionResult {
  readonly task: TaskRecord;
  readonly attempt: TaskAttemptRecord;
  readonly reviewAction: ReviewActionRecord;
  readonly auditEvent: AuditEventRecord;
  readonly dependencyEligibility: DependencyReleaseEligibility;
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
}

export interface RejectTaskForReworkResult extends ReworkPersistenceResult {
  readonly task: TaskRecord;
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
}

export interface CheckFeatureCompletionOptions {
  /** Optional project ownership guard; when provided, rejects cross-project featureRecordId mismatches fail-closed. */
  readonly expectedProjectId?: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
}
