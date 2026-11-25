import type {
  AssetManifestDocument,
  ReviewGateMode,
  RuntimeTaskHandler,
  RuntimeTasksDocument,
  SpecDocumentMetadata,
  TaskComplexity,
  TaskKind
} from "@game-factory/contracts";

export type TaskState =
  | "Created"
  | "Ready"
  | "Running"
  | "Static Check"
  | "Human Review"
  | "Completed"
  | "Failed"
  | "Blocked";

export type TaskRunStatus =
  | "created"
  | "ready"
  | "running"
  | "static_check"
  | "human_review"
  | "completed"
  | "failed"
  | "blocked";

export type StaticCheckStatus =
  | "pending"
  | "pass"
  | "fail"
  | "not_applicable"
  | "blocked";

export type FeatureStatus =
  | "spec_pending"
  | "spec_approved"
  | "in_progress"
  | "human_review"
  | "completed"
  | "blocked";

export type AttemptKind = "initial" | "compile_retry" | "rework";
export type SpecApprovalDecision = "approved" | "rejected";
export type ReviewDecision = "approve" | "rework" | "block";
export type CostCategory = "llm" | "asset_api" | "build_infra";
export type ToolExecutionStatus = "succeeded" | "failed" | "blocked";
export type LeaseResourceType = "worktree_slot" | "unity_editor" | "feature_branch";
export type LeaseStatus = "active" | "released" | "expired" | "recovery_blocked";

export interface SqlQueryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount: number;
}

export interface SqlExecutor {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<SqlQueryResult<TRow>>;
}

export interface TransactionExecutionOptions {
  /** Per-transaction PostgreSQL `SET LOCAL lock_timeout` in milliseconds (defaults to 5000ms). */
  readonly lockTimeoutMs?: number;
  /**
   * Enable bounded retries on SQLSTATE `40P01`/`55P03`. Defaults to `false` so callers with
   * external side effects are never retried implicitly; only pure DB-only transactions opt in.
   */
  readonly retryOnLockFailure?: boolean;
  /** Maximum retry attempts when `retryOnLockFailure` is true (0..2, defaults to 2). */
  readonly maxRetries?: number;
  readonly onLockRetry?: (event: {
    readonly attempt: number;
    readonly maxRetries: number;
    readonly sqlState: "40P01" | "55P03";
    readonly operation: string;
  }) => void;
}

export interface ReadOnlySnapshotOptions extends TransactionExecutionOptions {}

export interface TransactionalDatabase extends SqlExecutor {
  withTransaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    options?: TransactionExecutionOptions
  ): Promise<T>;
  /**
   * Executes a strictly read-only snapshot transaction (`REPEATABLE READ READ ONLY`) for
   * snapshot-consistent Model A reads (`ADR P3H-001 F05`). Optional on the interface to
   * preserve compatibility with legacy unit-test mocks; always implemented on `PostgresDatabase`.
   */
  withReadOnlySnapshotTransaction?<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    options?: ReadOnlySnapshotOptions
  ): Promise<T>;
  close(): Promise<void>;
}

export interface ProjectRecord {
  readonly id: string;
  readonly projectKey: string;
  readonly name: string;
  readonly repoRoot: string;
  readonly unityProjectPath: string;
  readonly unityEditorVersion: string | null;
  readonly defaultReviewGateMode: ReviewGateMode;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateProjectInput {
  readonly id?: string;
  readonly projectKey: string;
  readonly name: string;
  readonly repoRoot: string;
  readonly unityProjectPath: string;
  readonly unityEditorVersion?: string | null;
  readonly defaultReviewGateMode?: ReviewGateMode;
}

export interface FeatureRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureId: string;
  readonly title: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly gitBranch: string;
  readonly status: FeatureStatus;
  /** Currently active approved immutable spec revision ID (null until approved; FCT-P1-02). */
  readonly activeSpecRevisionId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateFeatureInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureId: string;
  readonly title: string;
  readonly reviewGateMode?: ReviewGateMode;
  readonly gitBranch?: string;
}

export interface SpecRevisionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly gddSha256: string;
  readonly techSpecSha256: string;
  readonly assetManifestSha256: string;
  readonly tasksJsonSha256: string;
  readonly gddMetadata: SpecDocumentMetadata;
  readonly techSpecMetadata: SpecDocumentMetadata;
  readonly assetManifest: AssetManifestDocument;
  readonly tasksDocument: RuntimeTasksDocument;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface CreateSpecRevisionInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  /**
   * Optional expected feature_id key; when supplied, validated against all four spec
   * documents before touching PostgreSQL (in addition to verifying features.feature_id).
   */
  readonly expectedFeatureId?: string;
  readonly gddContent: string;
  readonly techSpecContent: string;
  readonly assetManifest: unknown;
  readonly tasksDocument: unknown;
  readonly reviewGateMode?: ReviewGateMode;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
  readonly createdBy: string;
}

export interface ImportFeatureSpecRevisionInput {
  readonly featureRecordId?: string;
  readonly specRevisionId?: string;
  readonly projectId: string;
  readonly featureId: string;
  readonly title: string;
  readonly gitBranch?: string;
  /**
   * Explicitly requested review_gate_mode (e.g. CLI --review-gate-mode).
   * Used when creating a new feature; for an existing feature it must match
   * the feature's stored review_gate_mode or the import is rejected.
   */
  readonly requestedReviewGateMode?: ReviewGateMode;
  /**
   * Fallback review_gate_mode used ONLY when creating a new feature and
   * requestedReviewGateMode is omitted (e.g. project.defaultReviewGateMode).
   * Never overwrites or weakens an existing feature's review_gate_mode.
   */
  readonly defaultReviewGateMode?: ReviewGateMode;
  readonly gddContent: string;
  readonly techSpecContent: string;
  readonly assetManifest: unknown;
  readonly tasksDocument: unknown;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
  readonly createdBy: string;
}

export interface ImportFeatureSpecRevisionResult {
  readonly feature: FeatureRecord;
  readonly featureCreated: boolean;
  readonly revision: SpecRevisionRecord;
  readonly taskCount: number;
}

export interface SpecApprovalRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly decision: SpecApprovalDecision;
  readonly actor: string;
  readonly note: string | null;
  readonly idempotencyKey: string;
  readonly decidedAt: string;
}

export interface RecordSpecApprovalInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly decision: SpecApprovalDecision;
  readonly actor: string;
  readonly note?: string | null;
  readonly idempotencyKey: string;
  /**
   * When true (default), updates `features.active_spec_revision_id` / `features.status`
   * when activating an initial approval. Set false when `SpecRevisionGovernanceService`
   * manages feature activation and revision invalidation inside the same transaction.
   */
  readonly manageFeatureState?: boolean;
}

export interface TaskRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskKey: string;
  readonly title: string | null;
  readonly kind: TaskKind;
  readonly complexity: TaskComplexity;
  readonly handler: RuntimeTaskHandler;
  readonly scope: readonly string[];
  readonly acceptance: readonly string[];
  readonly outputs: readonly string[] | null;
  readonly maxTokens: number;
  readonly maxTurns: number;
  readonly compileRetries: number;
  readonly priority: number;
  readonly isMilestone: boolean;
  readonly isEndOfFeature: boolean;
  readonly requiresHumanReview: boolean;
  readonly currentState: TaskState;
  readonly staticCheckStatus: StaticCheckStatus | null;
  readonly latestCommitSha: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskDependencyRecord {
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly dependsOnTaskId: string;
  readonly createdAt: string;
}

export interface TaskRunRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly runNumber: number;
  readonly idempotencyKey: string;
  readonly status: TaskRunStatus;
  readonly beforeTaskRef: string | null;
  readonly commitSha: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateTaskRunInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly status?: TaskRunStatus;
  readonly beforeTaskRef?: string | null;
  /** Caller already locked `tasks` row FOR UPDATE in the active tx (prevents T6 -> T5 re-lock). */
  readonly taskAlreadyLockedInTx?: boolean;
}

export interface TaskAttemptRecord {
  readonly id: string;
  readonly taskRunId: string;
  readonly taskId: string;
  readonly specRevisionId: string;
  readonly attemptNumber: number;
  readonly attemptKind: AttemptKind;
  readonly state: TaskState;
  readonly idempotencyKey: string;
  /** Canonical rework feedback snapshot copied from originating review_actions.human_feedback. */
  readonly humanFeedback: string | null;
  /** Links a rework attempt to its originating review_actions row. */
  readonly sourceReviewActionId: string | null;
  readonly errorSlice: string | null;
  readonly beforeTaskRef: string | null;
  readonly commitSha: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateTaskAttemptInput {
  readonly id?: string;
  readonly taskRunId: string;
  readonly taskId: string;
  readonly specRevisionId: string;
  readonly attemptKind: AttemptKind;
  readonly state: TaskState;
  readonly idempotencyKey: string;
  readonly humanFeedback?: string | null;
  readonly sourceReviewActionId?: string | null;
  /** Bounded diagnostic slice copied ONLY into compile_retry attempts from the immediately preceding failed attempt. */
  readonly errorSlice?: string | null;
  readonly beforeTaskRef?: string | null;
  /** Caller already locked `tasks` row FOR UPDATE in the active tx (prevents T6 -> T5 re-lock). */
  readonly taskAlreadyLockedInTx?: boolean;
}

export interface ReviewActionRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly actor: string;
  readonly decision: ReviewDecision;
  /** Canonical feedback column (CLI/UI may label this review_note). */
  readonly humanFeedback: string | null;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface RecordReviewActionInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly actor: string;
  readonly decision: ReviewDecision;
  /** Canonical feedback field (review_note in CLI/UI). Required non-empty for decision="rework". */
  readonly humanFeedback?: string | null;
  readonly idempotencyKey: string;
}

export interface RecordReworkReviewAndAttemptInput {
  readonly reviewActionId?: string;
  readonly reworkAttemptId?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly taskId: string;
  readonly taskRunId: string;
  readonly reviewedAttemptId: string;
  readonly actor: string;
  /** Canonical latest feedback text (review_note in CLI/UI); persisted on both review_actions and task_attempts. */
  readonly humanFeedback: string;
  readonly reviewIdempotencyKey: string;
  readonly attemptIdempotencyKey: string;
  /** Target state for the new rework attempt (caller/P0-05 decides transition; defaults to 'Ready'). */
  readonly newAttemptState?: TaskState;
  /** Target state for the task row (defaults to 'Ready'). */
  readonly nextTaskState?: TaskState;
  /** Target status for the task_runs row (defaults to 'ready'). */
  readonly nextRunStatus?: TaskRunStatus;
  readonly beforeTaskRef?: string | null;
  /**
   * Optional Tier 7 hook executed strictly AFTER Tier 6 `review_actions` / `task_attempts`
   * INSERTs and `tasks`/`task_runs` UPDATEs, and strictly BEFORE Tier 9 `audit_events` INSERT.
   * Throwing inside this hook rolls back all uncommitted Tier 6 writes atomically (P4-T02).
   */
  readonly beforeAuditHook?: (tx: SqlExecutor) => Promise<void>;
  /**
   * Set true ONLY when the calling transaction (`WorkflowEngine.rejectTaskForRework`) has
   * already locked the Tier 5 `tasks` row `FOR UPDATE` and verified its `spec_revision_id`,
   * avoiding a redundant Tier 5 re-lock after Tier 6 reads/locks (P4-T02).
   */
  readonly taskAlreadyLockedInTx?: boolean;
  /** Optional additive fields merged into the `review.rework_attempt_created` audit payload. */
  readonly auditPayloadExtra?: Readonly<Record<string, unknown>>;
}

export interface ReworkPersistenceResult {
  readonly reviewAction: ReviewActionRecord;
  readonly reworkAttempt: TaskAttemptRecord;
  readonly auditEvent: AuditEventRecord;
}

export interface AuditEventRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string | null;
  readonly specRevisionId: string | null;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly reviewActionId: string | null;
  readonly eventType: string;
  readonly actor: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface AppendAuditEventInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId?: string | null;
  readonly specRevisionId?: string | null;
  readonly taskId?: string | null;
  readonly attemptId?: string | null;
  readonly reviewActionId?: string | null;
  readonly eventType: string;
  readonly actor: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ToolUsageRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly costCategory: CostCategory;
  readonly handler: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly toolName: string | null;
  /** Measured input tokens when exposed by provider, or null when unknown/unavailable. */
  readonly inputTokens: number | null;
  /** Measured cached input tokens when exposed by provider, or null when unknown/unavailable. */
  readonly cachedInputTokens: number | null;
  /** Measured output tokens when exposed by provider, or null when unknown/unavailable. */
  readonly outputTokens: number | null;
  readonly turnsUsed: number;
  readonly estimatedCostUsd: string | null;
  readonly executionStatus: ToolExecutionStatus;
  readonly durationMs: number | null;
  readonly idempotencyKey: string;
  readonly recordedAt: string;
}

export interface RecordToolUsageInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId?: string | null;
  readonly attemptId?: string | null;
  readonly costCategory: CostCategory;
  readonly handler: string;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly toolName?: string | null;
  /** Pass null (or omit for costCategory="llm") when provider does not report input tokens. */
  readonly inputTokens?: number | null;
  /** Pass null (or omit for costCategory="llm") when provider does not report cached input tokens. */
  readonly cachedInputTokens?: number | null;
  /** Pass null (or omit for costCategory="llm") when provider does not report output tokens. */
  readonly outputTokens?: number | null;
  readonly turnsUsed?: number;
  readonly estimatedCostUsd?: number | null;
  readonly executionStatus: ToolExecutionStatus;
  readonly durationMs?: number | null;
  readonly idempotencyKey: string;
}

export interface ResourceLeaseRecord {
  readonly id: string;
  readonly projectId: string;
  readonly resourceType: LeaseResourceType;
  readonly resourceKey: string;
  readonly slotId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly ownerPid: number | null;
  readonly ownerHostname: string | null;
  readonly status: LeaseStatus;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly expiresAt: string;
  readonly releasedAt: string | null;
  readonly recoveryReason: string | null;
  readonly recoveredBy: string | null;
  readonly recoveredAt: string | null;
}

export interface AcquireLeaseInput {
  readonly id?: string;
  readonly projectId: string;
  readonly resourceType: LeaseResourceType;
  readonly resourceKey: string;
  readonly slotId?: string;
  readonly holderId: string;
  readonly taskId?: string | null;
  readonly attemptId?: string | null;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly ttlMs: number;
}

export interface RenewLeaseInput {
  readonly leaseId: string;
  readonly projectId?: string;
  readonly resourceType?: LeaseResourceType;
  readonly resourceKey?: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly ttlMs: number;
  readonly slotId?: string;
  readonly taskId?: string | null;
  readonly attemptId?: string | null;
}

export interface VerifyLeaseInput {
  readonly leaseId: string;
  readonly projectId?: string;
  readonly resourceType?: LeaseResourceType;
  readonly resourceKey?: string;
  readonly slotId?: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly taskId?: string | null;
  readonly attemptId?: string | null;
}

export interface CompleteLeaseRecoveryInput {
  readonly leaseId: string;
  readonly expectedFencingToken: number;
  readonly recoveredBy: string;
  readonly recoveryReason: string;
}
