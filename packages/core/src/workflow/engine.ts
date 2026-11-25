import {
  aggregateToolUsageRecords,
  resolveBudgetCycleAttempts
} from "../budget/enforcer.js";
import { validateTaskBudgetForReady } from "../config/policy.js";
import {
  boundDiagnosticErrorSlice,
  DEFAULT_ERROR_SLICE_MAX_BYTES
} from "../diagnostics/slicer.js";
import {
  runPureDbTransaction,
  runReadOnlySnapshotOrFallback,
  type AuditEventRecord,
  type FactoryRepositories,
  type SpecApprovalRecord,
  type SpecRevisionRecord,
  type SqlExecutor,
  type StaticCheckStatus,
  type TaskAttemptRecord,
  type TaskRecord,
  type TaskRunStatus,
  type TaskState,
  type Tier4bSourceBaselineLockHook,
  type TransactionalDatabase
} from "../repositories/index.js";
import { RepositoryError } from "../repositories/errors.js";
import {
  buildTaskOutputManifestAuditPayload,
  canonicalizeTaskOutputManifestAuditPayload,
  normalizeTaskOutputManifestEntries,
  TASK_OUTPUT_MANIFEST_EVENT_TYPE,
  verifyManifestOutputsOnDisk,
  type TaskOutputManifestEntry
} from "../release/provenance.js";
import {
  buildCascadeImpactPreview,
  inspectGitCommitAncestryPreTx
} from "./cascade-rework.js";
import { WorkflowError } from "./errors.js";
import {
  assertHumanReviewActor,
  assertImmutableRevisionValue,
  assertTransitionAllowed,
  assertValidReviewGateMode,
  evaluateDependencyReleaseEligibility,
  evaluateFailedRetryPolicy,
  evaluateFeatureCompletionEligibility,
  isStaticCheckPass
} from "./state-machine.js";
import type {
  ApproveTaskReviewInput,
  BlockTaskInHumanReviewInput,
  CascadeImpactPreview,
  CascadeInvalidatedTaskResult,
  CheckFeatureCompletionOptions,
  CompleteStaticCheckPassInput,
  CompleteStaticCheckPassResult,
  EnterStaticCheckInput,
  FeatureCompletionEligibility,
  HumanReviewDecisionResult,
  MarkTaskReadyInput,
  MarkTaskReadyResult,
  PreviewCascadeReworkImpactInput,
  RecordStaticCheckPassInput,
  RecordTaskFailureInput,
  RejectTaskForReworkInput,
  RejectTaskForReworkResult,
  ResolveFailedTaskInTxResult,
  ResolveFailedTaskInput,
  ResolveFailedTaskResult,
  RetryPolicyDecision,
  StartTaskAttemptInput,
  TransitionAttemptResult
} from "./types.js";

function mapDuplicateConflict(error: unknown, context: string): never {
  if (error instanceof RepositoryError && error.code === "DB_DUPLICATE_CONFLICT") {
    throw new WorkflowError(
      "WF_DUPLICATE_IDEMPOTENCY_KEY",
      `${context}: duplicate request or conflicting active state (${error.constraint ?? "unique constraint"}).`
    );
  }
  throw error;
}

export class WorkflowEngine {
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;

  public constructor(db: TransactionalDatabase, repos: FactoryRepositories) {
    this.#db = db;
    this.#repos = repos;
  }

  #runInTx<T>(
    executor: SqlExecutor | undefined,
    fn: (tx: SqlExecutor) => Promise<T>,
    operation = "workflow_tx"
  ): Promise<T> {
    return executor !== undefined
      ? fn(executor)
      : runPureDbTransaction(this.#db, fn, { operation, retryOnLockFailure: true });
  }

  /**
   * Acquires canonical ascending governance locks (`T2 features(S) -> T3 spec_revisions(S) ->
   * T4a spec_approvals(S, ORDER BY id ASC) -> [T4b hook(S)]`) before locking `T5 tasks`.
   */
  async #lockGovernanceRowsForShare(
    specRevisionId: string,
    tx: SqlExecutor,
    tier4bLockHook?: Tier4bSourceBaselineLockHook
  ): Promise<{ readonly featureRecordId?: string; readonly projectId?: string }> {
    const featureRes = await tx.query<{
      readonly id: string;
      readonly project_id?: string;
    }>(
      `
      SELECT f.id, f.project_id
      FROM features f
      JOIN spec_revisions sr ON sr.feature_record_id = f.id
      WHERE sr.id = $1
      FOR SHARE OF f
      `,
      [specRevisionId]
    );

    await tx.query("SELECT id FROM spec_revisions WHERE id = $1 FOR SHARE", [specRevisionId]);

    await tx.query(
      "SELECT id FROM spec_approvals WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
      [specRevisionId]
    );

    const featureRow = featureRes.rows[0];
    if (tier4bLockHook !== undefined && featureRow !== undefined) {
      await tier4bLockHook(tx, {
        ...(featureRow.project_id !== undefined ? { projectId: featureRow.project_id } : {}),
        featureRecordId: featureRow.id,
        specRevisionId,
        lockMode: "FOR SHARE"
      });
    }

    return {
      ...(featureRow?.id !== undefined ? { featureRecordId: featureRow.id } : {}),
      ...(featureRow?.project_id !== undefined ? { projectId: featureRow.project_id } : {})
    };
  }

  /**
   * Single-pass canonical governance lock + immutable spec approval evaluation (REAUDIT-F03-02).
   * Acquires `FOR SHARE` row locks strictly ONCE in ascending order:
   * `T2 (features) -> T3 (spec_revisions) -> T4a (spec_approvals) [-> T4b]`,
   * then evaluates all approval/rejection/supersession invariants without EVER re-locking T2..T4a!
   */
  async #lockAndEvaluateSpecRevisionApproval(
    specRevisionId: string,
    expectedSpecRevision: string,
    expectedSnapshotHash: string,
    executor: SqlExecutor,
    options?: {
      readonly expectedProjectId?: string;
      readonly expectedFeatureRecordId?: string;
      readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
      readonly readOnlySnapshot?: boolean;
    }
  ): Promise<
    | { readonly approved: true; readonly approval: SpecApprovalRecord }
    | { readonly approved: false; readonly error: WorkflowError }
  > {
    let inputValidationError: WorkflowError | null = null;
    try {
      assertImmutableRevisionValue(expectedSpecRevision, specRevisionId);
    } catch (err) {
      inputValidationError =
        err instanceof WorkflowError
          ? err
          : new WorkflowError(
              "WF_STALE_SPEC_REVISION",
              err instanceof Error ? err.message : String(err),
              { specRevisionId, specRevision: expectedSpecRevision }
            );
    }

    const normalizedHash = expectedSnapshotHash.trim();
    if (inputValidationError === null && !/^[a-f0-9]{64}$/.test(normalizedHash)) {
      inputValidationError = new WorkflowError(
        "WF_SPEC_HASH_MISMATCH",
        `Invalid snapshot hash "${expectedSnapshotHash}"; expected 64-character lowercase SHA-256 hex digest.`,
        { specRevisionId, specRevision: expectedSpecRevision, expectedSnapshotHash }
      );
    }

    let revision: SpecRevisionRecord | undefined;
    if (options?.readOnlySnapshot === true) {
      // Inside a PostgreSQL `REPEATABLE READ READ ONLY` snapshot transaction, `SELECT ... FOR SHARE`
      // is forbidden (SQLSTATE 25006); MVCC snapshot isolation already guarantees point-in-time consistency.
      revision = await this.#repos.specRevisions.getSpecRevisionById(specRevisionId, executor);
    } else {
      // Lock governance hierarchy ONCE strictly in T2 -> T3 -> T4a [-> T4b] ascending order.
      await executor.query(
        `
        SELECT f.id
        FROM features f
        JOIN spec_revisions sr ON sr.feature_record_id = f.id
        WHERE sr.id = $1
        FOR SHARE OF f
        `,
        [specRevisionId]
      );

      await executor.query("SELECT id FROM spec_revisions WHERE id = $1 FOR SHARE", [specRevisionId]);

      revision = await this.#repos.specRevisions.getSpecRevisionById(specRevisionId, executor);

      await executor.query(
        "SELECT id FROM spec_approvals WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
        [specRevisionId]
      );

      if (options?.tier4bLockHook !== undefined && revision !== undefined) {
        await options.tier4bLockHook(executor, {
          projectId: revision.projectId,
          featureRecordId: revision.featureRecordId,
          specRevisionId,
          lockMode: "FOR SHARE"
        });
      }
    }

    if (inputValidationError !== null) {
      return { approved: false, error: inputValidationError };
    }

    if (revision === undefined) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Spec revision "${specRevisionId}" does not exist.`,
          { specRevisionId }
        )
      };
    }

    if (
      (options?.expectedProjectId !== undefined &&
        revision.projectId !== options.expectedProjectId) ||
      (options?.expectedFeatureRecordId !== undefined &&
        revision.featureRecordId !== options.expectedFeatureRecordId)
    ) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_SPEC_FEATURE_MISMATCH",
          `Spec revision "${revision.specRevision}" (${revision.id}) does not belong to requested project/feature.`,
          {
            ...(options?.expectedProjectId !== undefined
              ? { projectId: options.expectedProjectId }
              : {}),
            ...(options?.expectedFeatureRecordId !== undefined
              ? { featureRecordId: options.expectedFeatureRecordId }
              : {}),
            specRevisionId,
            specRevision: revision.specRevision
          }
        )
      };
    }

    const feature = await this.#repos.projects.getFeatureById(revision.featureRecordId, executor);
    if (feature === undefined || feature.projectId !== revision.projectId) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Owning feature "${revision.featureRecordId}" for spec revision "${specRevisionId}" does not exist.`,
          { featureRecordId: revision.featureRecordId, specRevisionId }
        )
      };
    }

    if (revision.specRevision !== expectedSpecRevision) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_STALE_SPEC_REVISION",
          `Spec revision mismatch: expected "${expectedSpecRevision}", found "${revision.specRevision}".`,
          { specRevisionId, specRevision: revision.specRevision }
        )
      };
    }

    if (revision.snapshotHash !== normalizedHash) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_SPEC_HASH_MISMATCH",
          `Spec revision snapshot hash mismatch for "${revision.specRevision}": expected "${normalizedHash}", authoritative hash is "${revision.snapshotHash}".`,
          {
            specRevisionId,
            specRevision: revision.specRevision,
            expectedSnapshotHash: normalizedHash,
            actualSnapshotHash: revision.snapshotHash
          }
        )
      };
    }

    const decisions = await this.#repos.specRevisions.listSpecDecisionsByRevision(
      specRevisionId,
      executor
    );

    const rejected = decisions.find((d) => d.decision === "rejected");
    if (rejected !== undefined) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_SPEC_REVISION_REJECTED",
          `Immutable spec revision "${revision.specRevision}" (${revision.snapshotHash}) was REJECTED by "${rejected.actor}" (${rejected.note ?? "no reason"}); production is blocked.`,
          {
            projectId: revision.projectId,
            featureRecordId: revision.featureRecordId,
            specRevisionId,
            specRevision: revision.specRevision,
            existingDecision: "rejected"
          }
        )
      };
    }

    const approval = decisions.find((d) => d.decision === "approved");
    if (
      approval === undefined ||
      approval.decision !== "approved" ||
      approval.projectId !== revision.projectId ||
      approval.featureRecordId !== revision.featureRecordId ||
      approval.specRevision !== revision.specRevision ||
      approval.snapshotHash !== revision.snapshotHash
    ) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_SPEC_APPROVAL_REQUIRED",
          `Immutable spec revision "${revision.specRevision}" (${revision.snapshotHash}) has not been approved by a human; production cannot start.`,
          {
            projectId: revision.projectId,
            featureRecordId: revision.featureRecordId,
            specRevisionId,
            specRevision: revision.specRevision
          }
        )
      };
    }

    if (feature.activeSpecRevisionId === null) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_STALE_SPEC_REVISION",
          `Spec revision "${revision.specRevision}" (${revision.id}) has an approval record, but feature "${feature.featureId}" (${feature.id}) has no active spec revision (activeSpecRevisionId is null); unactivated revisions cannot execute.`,
          {
            projectId: revision.projectId,
            featureId: feature.featureId,
            featureRecordId: revision.featureRecordId,
            specRevisionId,
            specRevision: revision.specRevision
          }
        )
      };
    }

    if (feature.activeSpecRevisionId !== revision.id) {
      return {
        approved: false,
        error: new WorkflowError(
          "WF_SPEC_REVISION_SUPERSEDED",
          `Spec revision "${revision.specRevision}" (${revision.id}) has been superseded by active approved revision "${feature.activeSpecRevisionId}"; tasks on superseded revisions cannot execute.`,
          {
            projectId: revision.projectId,
            featureRecordId: revision.featureRecordId,
            specRevisionId,
            specRevision: revision.specRevision,
            activeSpecRevisionId: feature.activeSpecRevisionId
          }
        )
      };
    }

    return { approved: true, approval };
  }

  /**
   * Independent human spec-approval guard: verifies that the exact immutable
   * (spec_revision_id, spec_revision, snapshot_hash) has a valid human 'approved'
   * record in spec_approvals, has NO 'rejected' record, belongs to the expected
   * project/feature, and has NOT been superseded by a newer active approved revision.
   *
   * Acquires `FOR SHARE` row locks in canonical order (`features` -> `spec_revisions`
   * -> `spec_approvals` -> optional `T4b`) so concurrent approve/reject/revision-switch
   * transactions cannot race with task promotion, claiming, or execution start.
   */
  public async assertSpecRevisionApproved(
    specRevisionId: string,
    expectedSpecRevision: string,
    expectedSnapshotHash: string,
    executor: SqlExecutor = this.#db,
    options?: {
      readonly expectedProjectId?: string;
      readonly expectedFeatureRecordId?: string;
      readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
    }
  ): Promise<SpecApprovalRecord> {
    const evaluation = await this.#lockAndEvaluateSpecRevisionApproval(
      specRevisionId,
      expectedSpecRevision,
      expectedSnapshotHash,
      executor,
      options
    );
    if (!evaluation.approved) {
      throw evaluation.error;
    }
    return evaluation.approval;
  }

  async #lockTask(
    taskId: string,
    expectedSpecRevisionId: string,
    tx: SqlExecutor
  ): Promise<TaskRecord> {
    await tx.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [taskId]);
    const task = await this.#repos.tasks.getTaskById(taskId, tx);
    if (task === undefined) {
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${taskId}" not found.`, { taskId });
    }
    if (task.specRevisionId !== expectedSpecRevisionId) {
      throw new WorkflowError(
        "WF_STALE_SPEC_REVISION",
        `Task "${taskId}" belongs to spec revision "${task.specRevisionId}", not "${expectedSpecRevisionId}".`,
        { taskId, specRevisionId: expectedSpecRevisionId }
      );
    }
    return task;
  }

  async #assertLatestAttemptInState(
    taskId: string,
    attemptId: string,
    expectedState: TaskState,
    tx: SqlExecutor
  ): Promise<TaskAttemptRecord> {
    const latest = await this.#repos.tasks.getLatestAttemptForTask(taskId, tx);
    if (latest === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `No task attempt found for task "${taskId}".`,
        { taskId, attemptId }
      );
    }
    if (latest.id !== attemptId) {
      throw new WorkflowError(
        "WF_STALE_ATTEMPT",
        `Attempt "${attemptId}" is stale; latest attempt for task "${taskId}" is "${latest.id}" (#${latest.attemptNumber}).`,
        { taskId, attemptId }
      );
    }
    if (latest.state !== expectedState) {
      throw new WorkflowError(
        "WF_STALE_STATE",
        `Attempt "${attemptId}" is in state "${latest.state}", expected "${expectedState}".`,
        { taskId, attemptId, fromState: latest.state }
      );
    }
    return latest;
  }

  async #updateTaskAndAttemptStates(
    params: {
      readonly taskId: string;
      readonly attemptId: string;
      readonly taskRunId: string;
      readonly nextTaskState: TaskState;
      readonly nextRunStatus: TaskRunStatus;
      readonly staticCheckStatus?: StaticCheckStatus | null;
      readonly errorSlice?: string | null;
      readonly beforeTaskRef?: string | null;
      readonly commitSha?: string | null;
      readonly markStarted?: boolean;
      readonly markFinished?: boolean;
    },
    tx: SqlExecutor
  ): Promise<{ readonly task: TaskRecord; readonly attempt: TaskAttemptRecord }> {
    await tx.query(
      `
      UPDATE tasks
      SET
        current_state = $1,
        static_check_status = CASE WHEN $2::boolean THEN $3::text ELSE static_check_status END,
        latest_commit_sha = COALESCE($4, latest_commit_sha),
        updated_at = NOW()
      WHERE id = $5
      `,
      [
        params.nextTaskState,
        params.staticCheckStatus !== undefined,
        params.staticCheckStatus ?? null,
        params.commitSha ?? null,
        params.taskId
      ]
    );

    await tx.query(
      `
      UPDATE task_runs
      SET
        status = $1,
        before_task_ref = COALESCE($2, before_task_ref),
        commit_sha = COALESCE($3, commit_sha),
        started_at = CASE WHEN $4 THEN COALESCE(started_at, NOW()) ELSE started_at END,
        finished_at = CASE WHEN $5 THEN NOW() ELSE finished_at END,
        updated_at = NOW()
      WHERE id = $6 AND task_id = $7
      `,
      [
        params.nextRunStatus,
        params.beforeTaskRef ?? null,
        params.commitSha ?? null,
        params.markStarted === true,
        params.markFinished === true,
        params.taskRunId,
        params.taskId
      ]
    );

    await tx.query(
      `
      UPDATE task_attempts
      SET
        state = $1,
        error_slice = COALESCE($2, error_slice),
        before_task_ref = COALESCE($3, before_task_ref),
        commit_sha = COALESCE($4, commit_sha),
        started_at = CASE WHEN $5 THEN COALESCE(started_at, NOW()) ELSE started_at END,
        finished_at = CASE WHEN $6 THEN NOW() ELSE finished_at END,
        updated_at = NOW()
      WHERE id = $7 AND task_id = $8
      `,
      [
        params.nextTaskState,
        params.errorSlice ?? null,
        params.beforeTaskRef ?? null,
        params.commitSha ?? null,
        params.markStarted === true,
        params.markFinished === true,
        params.attemptId,
        params.taskId
      ]
    );

    const updatedTask = await this.#repos.tasks.getTaskById(params.taskId, tx);
    const updatedAttempt = await this.#repos.tasks.getAttemptById(params.attemptId, tx);
    if (updatedTask === undefined || updatedAttempt === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `Updated task "${params.taskId}" or attempt "${params.attemptId}" could not be reloaded.`,
        { taskId: params.taskId, attemptId: params.attemptId }
      );
    }

    return { task: updatedTask, attempt: updatedAttempt };
  }

  /**
   * Created -> Ready:
   * Enforces exact immutable spec approval (F03), locks the target task (`FOR UPDATE`) and
   * all direct upstream `task_dependencies` (`FOR SHARE`) in strict ascending `ORDER BY id ASC`
   * order inside the mutation transaction, rechecks upstream dependency release eligibility
   * against the authoritative `review_gate_mode` (preventing stale pre-tx promotion races),
   * verifies handler budget policy, and atomically creates the initial run, Ready attempt,
   * and audit event.
   */
  public async markTaskReady(input: MarkTaskReadyInput): Promise<MarkTaskReadyResult> {
    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          const approval = await this.assertSpecRevisionApproved(
            input.expectedSpecRevisionId,
            input.expectedSpecRevision,
            input.expectedSnapshotHash,
            tx,
            input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : undefined
          );

          const feature = await this.#repos.projects.getFeatureById(approval.featureRecordId, tx);
          if (feature === undefined || feature.projectId !== approval.projectId) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Owning feature "${approval.featureRecordId}" for spec revision "${input.expectedSpecRevisionId}" does not exist.`,
              { featureRecordId: approval.featureRecordId, specRevisionId: input.expectedSpecRevisionId }
            );
          }
          const reviewGateMode = assertValidReviewGateMode(feature.reviewGateMode);

          // Query direct upstream DAG dependencies for the target task inside the transaction
          // and lock [target, ...directUpstreams] in deterministic ascending ID order (Tier 5)
          // so concurrent promotions/claims/reworks can never deadlock or race on stale state.
          const depRowsRes = await tx.query<{ readonly depends_on_task_id: string }>(
            `
            SELECT depends_on_task_id
            FROM task_dependencies
            WHERE spec_revision_id = $1 AND task_id = $2
            ORDER BY depends_on_task_id ASC
            `,
            [input.expectedSpecRevisionId, input.taskId]
          );
          const directUpstreamIds = [
            ...new Set(
              depRowsRes.rows
                .map((row) => row.depends_on_task_id)
                .filter((depId): depId is string => typeof depId === "string" && depId.length > 0)
            )
          ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

          if (directUpstreamIds.includes(input.taskId)) {
            throw new WorkflowError(
              "WF_DEPENDENCY_NOT_READY",
              `Task "${input.taskId}" declares a forbidden self-dependency.`,
              {
                taskId: input.taskId,
                specRevisionId: input.expectedSpecRevisionId,
                blockingTaskIds: [input.taskId]
              }
            );
          }

          const upstreamsBefore = directUpstreamIds.filter((depId) => depId < input.taskId);
          const upstreamsAfter = directUpstreamIds.filter((depId) => depId > input.taskId);

          if (upstreamsBefore.length > 0) {
            await tx.query(
              "SELECT id FROM tasks WHERE spec_revision_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR SHARE",
              [input.expectedSpecRevisionId, upstreamsBefore]
            );
          }

          const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);

          if (upstreamsAfter.length > 0) {
            await tx.query(
              "SELECT id FROM tasks WHERE spec_revision_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR SHARE",
              [input.expectedSpecRevisionId, upstreamsAfter]
            );
          }

          if (
            task.projectId !== approval.projectId ||
            task.featureRecordId !== approval.featureRecordId
          ) {
            throw new WorkflowError(
              "WF_SPEC_FEATURE_MISMATCH",
              `Task "${task.id}" belongs to feature "${task.featureRecordId}", not approved revision's feature "${approval.featureRecordId}".`,
              { taskId: task.id, specRevisionId: input.expectedSpecRevisionId }
            );
          }

          if (directUpstreamIds.length > 0) {
            const unmetTaskIds: string[] = [];
            const unmetDetails: string[] = [];
            for (const depId of directUpstreamIds) {
              const upstreamTask = await this.#repos.tasks.getTaskById(depId, tx);
              if (
                upstreamTask === undefined ||
                upstreamTask.specRevisionId !== input.expectedSpecRevisionId
              ) {
                unmetTaskIds.push(depId);
                unmetDetails.push(`${depId}: missing or mismatched spec revision`);
                continue;
              }
              const depEligibility = evaluateDependencyReleaseEligibility(
                upstreamTask,
                reviewGateMode
              );
              if (!depEligibility.dependencyReleasable) {
                unmetTaskIds.push(depId);
                unmetDetails.push(
                  `${upstreamTask.taskKey}(${upstreamTask.currentState}): ${depEligibility.reason}`
                );
              }
            }
            if (unmetTaskIds.length > 0) {
              throw new WorkflowError(
                "WF_DEPENDENCY_NOT_READY",
                `Cannot promote task "${task.taskKey}" (${task.id}) to Ready: direct upstream dependency release eligibility not satisfied (${unmetDetails.join("; ")}).`,
                {
                  projectId: task.projectId,
                  featureRecordId: task.featureRecordId,
                  specRevisionId: input.expectedSpecRevisionId,
                  taskId: task.id,
                  fromState: task.currentState,
                  toState: "Ready",
                  blockingTaskIds: unmetTaskIds
                }
              );
            }
          }

          assertTransitionAllowed(task.currentState, "Ready", { taskId: task.id });
          if (task.currentState !== "Created") {
            throw new WorkflowError(
              "WF_STALE_STATE",
              `markTaskReady requires task in state "Created" (found "${task.currentState}").`,
              { taskId: task.id, fromState: task.currentState, toState: "Ready" }
            );
          }

          const budgetIssues = validateTaskBudgetForReady({
            handler: task.handler,
            maxTokens: task.maxTokens,
            maxTurns: task.maxTurns,
            compileRetries: task.compileRetries
          });
          if (budgetIssues.length > 0) {
            throw new WorkflowError(
              "WF_BUDGET_POLICY_VIOLATION",
              budgetIssues.map((i) => `${i.code}: ${i.message}`).join("; "),
              { taskId: task.id, fromState: "Created", toState: "Ready" }
            );
          }

          const taskRun = await this.#repos.tasks.createTaskRun(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              taskId: task.id,
              idempotencyKey: input.runIdempotencyKey,
              status: "ready",
              beforeTaskRef: input.beforeTaskRef ?? null,
              taskAlreadyLockedInTx: true
            },
            tx
          );

          const attempt = await this.#repos.tasks.createTaskAttempt(
            {
              taskRunId: taskRun.id,
              taskId: task.id,
              specRevisionId: task.specRevisionId,
              attemptKind: "initial",
              state: "Ready",
              idempotencyKey: input.attemptIdempotencyKey,
              beforeTaskRef: input.beforeTaskRef ?? null,
              taskAlreadyLockedInTx: true
            },
            tx
          );

          await tx.query("UPDATE tasks SET current_state = 'Ready', updated_at = NOW() WHERE id = $1", [
            task.id
          ]);
          const updatedTask = await this.#repos.tasks.getTaskById(task.id, tx);
          if (updatedTask === undefined) {
            throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${task.id}" vanished.`, {
              taskId: task.id
            });
          }

          const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              taskId: task.id,
              attemptId: attempt.id,
              eventType: "task.transition.ready",
              actor: input.actor,
              payload: {
                from_state: "Created",
                to_state: "Ready",
                spec_revision: input.expectedSpecRevision,
                snapshot_hash: input.expectedSnapshotHash,
                task_run_id: taskRun.id,
                verified_upstream_task_ids: directUpstreamIds
              }
            },
            tx
          );

          return { task: updatedTask, taskRun, attempt, auditEvent };
        },
        { operation: "markTaskReady", retryOnLockFailure: true }
      );
    } catch (error) {
      mapDuplicateConflict(error, "markTaskReady");
    }
  }

  /** Ready -> Running */
  public async startTaskAttempt(
    input: StartTaskAttemptInput,
    executor?: SqlExecutor
  ): Promise<TransitionAttemptResult> {
    return this.#runInTx(
      executor,
      async (tx) => {
        const approval = await this.assertSpecRevisionApproved(
          input.expectedSpecRevisionId,
          input.expectedSpecRevision,
          input.expectedSnapshotHash,
          tx,
          input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : undefined
        );

        const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
        if (
          task.projectId !== approval.projectId ||
          task.featureRecordId !== approval.featureRecordId
        ) {
          throw new WorkflowError(
            "WF_SPEC_FEATURE_MISMATCH",
            `Task "${task.id}" belongs to feature "${task.featureRecordId}", not approved revision's feature "${approval.featureRecordId}".`,
            { taskId: task.id, specRevisionId: input.expectedSpecRevisionId }
          );
        }
        assertTransitionAllowed(task.currentState, "Running", {
          taskId: task.id,
          attemptId: input.attemptId
        });

        const attempt = await this.#assertLatestAttemptInState(
          task.id,
          input.attemptId,
          "Ready",
          tx
        );

        const updated = await this.#updateTaskAndAttemptStates(
          {
            taskId: task.id,
            attemptId: attempt.id,
            taskRunId: attempt.taskRunId,
            nextTaskState: "Running",
            nextRunStatus: "running",
            staticCheckStatus: null,
            beforeTaskRef: input.beforeTaskRef ?? null,
            markStarted: true
          },
          tx
        );

        // Canonical Tier 7 slot (STRICTLY AFTER T5/T6 updates, STRICTLY BEFORE T9 audit_events).
        if (input.beforeAuditHook !== undefined) {
          await input.beforeAuditHook(tx);
        }

        const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: task.projectId,
            featureRecordId: task.featureRecordId,
            specRevisionId: task.specRevisionId,
            taskId: task.id,
            attemptId: attempt.id,
            eventType: "task.transition.running",
            actor: input.actor,
            payload: {
              from_state: "Ready",
              to_state: "Running",
              attempt_number: attempt.attemptNumber,
              attempt_kind: attempt.attemptKind
            }
          },
          tx
        );

        return { ...updated, auditEvent };
      },
      "startTaskAttempt"
    );
  }

  /** Running -> Static Check */
  public async enterStaticCheck(input: EnterStaticCheckInput): Promise<TransitionAttemptResult> {
    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        await this.#lockGovernanceRowsForShare(input.expectedSpecRevisionId, tx);
        const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
        assertTransitionAllowed(task.currentState, "Static Check", {
          taskId: task.id,
          attemptId: input.attemptId
        });

        const attempt = await this.#assertLatestAttemptInState(
          task.id,
          input.attemptId,
          "Running",
          tx
        );

        const updated = await this.#updateTaskAndAttemptStates(
          {
            taskId: task.id,
            attemptId: attempt.id,
            taskRunId: attempt.taskRunId,
            nextTaskState: "Static Check",
            nextRunStatus: "static_check",
            staticCheckStatus: "pending"
          },
          tx
        );

        const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: task.projectId,
            featureRecordId: task.featureRecordId,
            specRevisionId: task.specRevisionId,
            taskId: task.id,
            attemptId: attempt.id,
            eventType: "task.transition.static_check",
            actor: input.actor,
            payload: { from_state: "Running", to_state: "Static Check" }
          },
          tx
        );

        return { ...updated, auditEvent };
      },
      { operation: "enterStaticCheck", retryOnLockFailure: true }
    );
  }

  /**
   * Records persisted Static Check PASS (`static_check_status = 'pass'`) while keeping
   * the task and latest attempt in `"Static Check"` (NOT yet in `"Human Review"` and NOT
   * releasing downstream dependencies under `milestone_only`).
   *
   * This allows guarded Git commit (`GuardedCommitPolicy` / `FixedWorktreeManager`) to
   * execute strictly after verified Static Check PASS and strictly before transitioning
   * into `"Human Review"` via `completeStaticCheckPass`.
   */
  public async recordStaticCheckPass(
    input: RecordStaticCheckPassInput
  ): Promise<TransitionAttemptResult> {
    if (!isStaticCheckPass(input.staticCheckStatus)) {
      throw new WorkflowError(
        "WF_STATIC_CHECK_NOT_PASSED",
        `recordStaticCheckPass requires staticCheckStatus="pass" (received "${input.staticCheckStatus}").`,
        {
          taskId: input.taskId,
          attemptId: input.attemptId,
          fromState: "Static Check",
          toState: "Static Check"
        }
      );
    }

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        await this.#lockGovernanceRowsForShare(input.expectedSpecRevisionId, tx);
        const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
        if (task.currentState !== "Static Check") {
          throw new WorkflowError(
            "WF_STALE_STATE",
            `recordStaticCheckPass requires task in state "Static Check" (found "${task.currentState}").`,
            {
              taskId: task.id,
              attemptId: input.attemptId,
              fromState: task.currentState,
              toState: "Static Check"
            }
          );
        }

        if (task.staticCheckStatus === "fail" || task.staticCheckStatus === "blocked") {
          throw new WorkflowError(
            "WF_STALE_STATE",
            `Task "${task.id}" already has non-passing staticCheckStatus="${task.staticCheckStatus}"; cannot overwrite with "pass" on the same attempt.`,
            {
              taskId: task.id,
              attemptId: input.attemptId,
              fromState: task.currentState,
              toState: "Static Check"
            }
          );
        }

        const attempt = await this.#assertLatestAttemptInState(
          task.id,
          input.attemptId,
          "Static Check",
          tx
        );

        const updated = await this.#updateTaskAndAttemptStates(
          {
            taskId: task.id,
            attemptId: attempt.id,
            taskRunId: attempt.taskRunId,
            nextTaskState: "Static Check",
            nextRunStatus: "static_check",
            staticCheckStatus: "pass"
          },
          tx
        );

        const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: task.projectId,
            featureRecordId: task.featureRecordId,
            specRevisionId: task.specRevisionId,
            taskId: task.id,
            attemptId: attempt.id,
            eventType: "task.static_check.passed",
            actor: input.actor,
            payload: {
              state: "Static Check",
              static_check_status: "pass",
              summary: input.summary ?? null
            }
          },
          tx
        );

        return { ...updated, auditEvent };
      },
      { operation: "recordStaticCheckPass", retryOnLockFailure: true }
    );
  }

  /**
   * Static Check -> Human Review:
   * Requires staticCheckStatus === "pass". Never fabricates a human approval event.
   * Acquires canonical locks `T2(S) -> T3(S) -> T4a(S) -> [T4b(S)] -> T5(U) -> T6(U) -> [T7(S + clock_timestamp())] -> T9(I)`.
   */
  public async completeStaticCheckPass(
    input: CompleteStaticCheckPassInput
  ): Promise<CompleteStaticCheckPassResult> {
    if (!isStaticCheckPass(input.staticCheckStatus)) {
      throw new WorkflowError(
        "WF_STATIC_CHECK_NOT_PASSED",
        `Static Check -> Human Review requires staticCheckStatus="pass" (received "${input.staticCheckStatus}").`,
        { taskId: input.taskId, attemptId: input.attemptId, fromState: "Static Check", toState: "Human Review" }
      );
    }

    // P4-T09 3-phase external-I/O separation: validate manifest syntax, on-disk SHA-256 hashes,
    // and authoritative Git commit/tree/baseline-ancestry strictly OUTSIDE the PostgreSQL transaction.
    let prevalidatedManifest:
      | {
          readonly baselineId: string;
          readonly baselineCommitSha: string;
          readonly baselineTreeSha: string;
          readonly commitSha: string;
          readonly treeSha: string;
          readonly idempotencyKey: string;
          readonly outputs: readonly TaskOutputManifestEntry[];
        }
      | undefined;

    if (input.outputManifest !== undefined) {
      const m = input.outputManifest;
      const baselineId = m.baselineId.trim();
      const idempotencyKey = m.idempotencyKey.trim();
      const baselineCommitSha = m.baselineCommitSha.trim().toLowerCase();
      const baselineTreeSha = m.baselineTreeSha.trim().toLowerCase();
      const manifestCommitSha = m.commitSha.trim().toLowerCase();
      const manifestTreeSha = m.treeSha.trim().toLowerCase();
      const gitSha40 = /^[0-9a-f]{40}$/;

      if (baselineId.length === 0) {
        throw new WorkflowError(
          "WF_BASELINE_UNVERIFIED",
          "TaskOutputManifest requires a non-empty verified baselineId.",
          { taskId: input.taskId, attemptId: input.attemptId, specRevisionId: input.expectedSpecRevisionId }
        );
      }
      if (idempotencyKey.length === 0) {
        throw new WorkflowError(
          "WF_INVALID_INPUT",
          "TaskOutputManifest requires a non-empty idempotencyKey.",
          { taskId: input.taskId, attemptId: input.attemptId, specRevisionId: input.expectedSpecRevisionId }
        );
      }
      if (
        !gitSha40.test(baselineCommitSha) ||
        !gitSha40.test(baselineTreeSha) ||
        !gitSha40.test(manifestCommitSha) ||
        !gitSha40.test(manifestTreeSha)
      ) {
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          "TaskOutputManifest baseline/task commitSha and treeSha must be 40-character hexadecimal Git SHAs.",
          { taskId: input.taskId, attemptId: input.attemptId, specRevisionId: input.expectedSpecRevisionId }
        );
      }
      if (
        input.commitSha !== undefined &&
        input.commitSha !== null &&
        input.commitSha.trim().length > 0 &&
        input.commitSha.trim().toLowerCase() !== manifestCommitSha
      ) {
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          `TaskOutputManifest commitSha "${manifestCommitSha}" disagrees with input.commitSha "${input.commitSha}".`,
          { taskId: input.taskId, attemptId: input.attemptId, specRevisionId: input.expectedSpecRevisionId }
        );
      }

      const normalizedOutputs = normalizeTaskOutputManifestEntries(m.outputs);
      const verifiedOutputs =
        m.worktreePath !== undefined
          ? await verifyManifestOutputsOnDisk({
              worktreePath: m.worktreePath,
              outputs: normalizedOutputs
            })
          : normalizedOutputs;

      if (m.gitInspector !== undefined) {
        const resolvedCommit = await m.gitInspector.resolveCommitAndTree(manifestCommitSha);
        if (resolvedCommit === null) {
          throw new WorkflowError(
            "WF_SOURCE_IDENTITY_MISMATCH",
            `TaskOutputManifest commitSha "${manifestCommitSha}" does not exist in Git.`,
            { taskId: input.taskId, attemptId: input.attemptId, specRevisionId: input.expectedSpecRevisionId }
          );
        }
        if (resolvedCommit.treeSha.toLowerCase() !== manifestTreeSha) {
          throw new WorkflowError(
            "WF_SOURCE_IDENTITY_MISMATCH",
            `TaskOutputManifest treeSha "${manifestTreeSha}" disagrees with authoritative Git tree "${resolvedCommit.treeSha}" for commit "${manifestCommitSha}".`,
            { taskId: input.taskId, attemptId: input.attemptId, specRevisionId: input.expectedSpecRevisionId }
          );
        }
        const resolvedBaseline = await m.gitInspector.resolveCommitAndTree(baselineCommitSha);
        if (
          resolvedBaseline === null ||
          resolvedBaseline.treeSha.toLowerCase() !== baselineTreeSha
        ) {
          throw new WorkflowError(
            "WF_SOURCE_IDENTITY_MISMATCH",
            `TaskOutputManifest baseline (${baselineCommitSha}/${baselineTreeSha}) failed authoritative Git verification.`,
            {
              taskId: input.taskId,
              attemptId: input.attemptId,
              specRevisionId: input.expectedSpecRevisionId,
              baselineId,
              baselineCommitSha,
              baselineTreeSha
            }
          );
        }
        if (manifestCommitSha !== baselineCommitSha) {
          const descendsFromBaseline = await m.gitInspector.isAncestor(
            baselineCommitSha,
            manifestCommitSha
          );
          if (!descendsFromBaseline) {
            throw new WorkflowError(
              "WF_STALE_BASELINE",
              `TaskOutputManifest commit "${manifestCommitSha}" does not descend from verified baseline commit "${baselineCommitSha}".`,
              {
                taskId: input.taskId,
                attemptId: input.attemptId,
                specRevisionId: input.expectedSpecRevisionId,
                baselineId,
                baselineCommitSha
              }
            );
          }
        }
      }

      prevalidatedManifest = {
        baselineId,
        baselineCommitSha,
        baselineTreeSha,
        commitSha: manifestCommitSha,
        treeSha: manifestTreeSha,
        idempotencyKey,
        outputs: verifiedOutputs
      };
    }

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Build Tier 4b baseline/quarantine guard when outputManifest is requested
        const effectiveTier4bHook: Tier4bSourceBaselineLockHook | undefined =
          prevalidatedManifest !== undefined
            ? async (hookTx, context) => {
                if (input.tier4bLockHook !== undefined) {
                  await input.tier4bLockHook(hookTx, context);
                }
                const sourceBaselines = this.#repos.sourceBaselines;
                if (sourceBaselines === undefined) {
                  throw new WorkflowError(
                    "WF_BASELINE_UNVERIFIED",
                    "Cannot persist A2 baseline-bound TaskOutputManifest without SourceBaselineRepository.",
                    {
                      taskId: input.taskId,
                      attemptId: input.attemptId,
                      specRevisionId: input.expectedSpecRevisionId
                    }
                  );
                }
                const lockedBaseline = await sourceBaselines.lockSourceBaselineForShare(
                  hookTx,
                  input.expectedSpecRevisionId
                );
                if (lockedBaseline === undefined) {
                  throw new WorkflowError(
                    "WF_BASELINE_UNVERIFIED",
                    `Spec revision "${input.expectedSpecRevisionId}" has no human-verified A2 source baseline; refusing TaskOutputManifest persistence.`,
                    {
                      taskId: input.taskId,
                      attemptId: input.attemptId,
                      specRevisionId: input.expectedSpecRevisionId
                    }
                  );
                }
                if (
                  lockedBaseline.id !== prevalidatedManifest.baselineId ||
                  lockedBaseline.baselineCommitSha.toLowerCase() !==
                    prevalidatedManifest.baselineCommitSha ||
                  lockedBaseline.baselineTreeSha.toLowerCase() !==
                    prevalidatedManifest.baselineTreeSha
                ) {
                  throw new WorkflowError(
                    "WF_SOURCE_IDENTITY_MISMATCH",
                    `TaskOutputManifest baseline binding (${prevalidatedManifest.baselineId}/${prevalidatedManifest.baselineCommitSha}/${prevalidatedManifest.baselineTreeSha}) does not match verified A2 baseline (${lockedBaseline.id}/${lockedBaseline.baselineCommitSha}/${lockedBaseline.baselineTreeSha}).`,
                    {
                      taskId: input.taskId,
                      attemptId: input.attemptId,
                      specRevisionId: input.expectedSpecRevisionId,
                      baselineId: lockedBaseline.id,
                      baselineCommitSha: lockedBaseline.baselineCommitSha,
                      baselineTreeSha: lockedBaseline.baselineTreeSha
                    }
                  );
                }
                const quarantines = await sourceBaselines.listQuarantineEventsForRevision(
                  input.expectedSpecRevisionId,
                  hookTx
                );
                const activeQuarantine = quarantines.find(
                  (ev) => ev.baselineId === lockedBaseline.id
                );
                if (activeQuarantine !== undefined) {
                  throw new WorkflowError(
                    "WF_BASELINE_INVALIDATED",
                    `Verified source baseline "${lockedBaseline.id}" was quarantined/invalidated (${activeQuarantine.id}); refusing TaskOutputManifest persistence.`,
                    {
                      taskId: input.taskId,
                      attemptId: input.attemptId,
                      specRevisionId: input.expectedSpecRevisionId,
                      baselineId: lockedBaseline.id
                    }
                  );
                }
              }
            : input.tier4bLockHook;

        // Canonical Tier 2 -> Tier 3 -> Tier 4a -> [Tier 4b] BEFORE Tier 5 tasks (P4-T02).
        await this.#lockGovernanceRowsForShare(
          input.expectedSpecRevisionId,
          tx,
          effectiveTier4bHook
        );

        const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);

        // When outputManifest is supplied, verify active spec revision and check idempotency replay
        // before state transition validation so exact retries succeed cleanly without duplicates.
        let expectedManifestPayload: Readonly<Record<string, unknown>> | undefined;
        let existingManifestEvent: AuditEventRecord | undefined;

        if (prevalidatedManifest !== undefined) {
          const featureForManifest = await this.#repos.projects.getFeatureById(
            task.featureRecordId,
            tx
          );
          if (featureForManifest === undefined) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Feature "${task.featureRecordId}" not found.`,
              { taskId: task.id }
            );
          }
          if (
            featureForManifest.activeSpecRevisionId === null ||
            featureForManifest.activeSpecRevisionId !== task.specRevisionId
          ) {
            throw new WorkflowError(
              "WF_STALE_SUPERSEDED_REVISION",
              `Cannot persist TaskOutputManifest for superseded spec revision "${task.specRevisionId}" (active="${featureForManifest.activeSpecRevisionId ?? "none"}").`,
              {
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                activeSpecRevisionId: featureForManifest.activeSpecRevisionId ?? "none",
                taskId: task.id,
                attemptId: input.attemptId
              }
            );
          }
          const revisionRecord = await this.#repos.specRevisions.getSpecRevisionById(
            task.specRevisionId,
            tx
          );
          if (
            revisionRecord === undefined ||
            revisionRecord.projectId !== task.projectId ||
            revisionRecord.featureRecordId !== task.featureRecordId
          ) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Spec revision "${task.specRevisionId}" not found for feature "${task.featureRecordId}".`,
              { taskId: task.id, specRevisionId: task.specRevisionId }
            );
          }

          expectedManifestPayload = buildTaskOutputManifestAuditPayload({
            schemaVersion: "1.0",
            projectId: task.projectId,
            featureRecordId: task.featureRecordId,
            specRevisionId: task.specRevisionId,
            specRevision: revisionRecord.specRevision,
            snapshotHash: revisionRecord.snapshotHash,
            baselineId: prevalidatedManifest.baselineId,
            baselineCommitSha: prevalidatedManifest.baselineCommitSha,
            baselineTreeSha: prevalidatedManifest.baselineTreeSha,
            taskId: task.id,
            attemptId: input.attemptId,
            commitSha: prevalidatedManifest.commitSha,
            treeSha: prevalidatedManifest.treeSha,
            idempotencyKey: prevalidatedManifest.idempotencyKey,
            outputs: prevalidatedManifest.outputs
          });

          const existingManifestRes = await tx.query<{
            readonly id: string;
            readonly project_id: string;
            readonly feature_record_id: string | null;
            readonly spec_revision_id: string | null;
            readonly task_id: string | null;
            readonly attempt_id: string | null;
            readonly review_action_id: string | null;
            readonly event_type: string;
            readonly actor: string;
            readonly payload_json: Readonly<Record<string, unknown>> | string;
            readonly created_at: Date | string;
          }>(
            `
            SELECT
              id, project_id, feature_record_id, spec_revision_id, task_id,
              attempt_id, review_action_id, event_type, actor, payload_json, created_at
            FROM audit_events
            WHERE event_type = $1
              AND payload_json->>'idempotency_key' = $2
            LIMIT 1
            `,
            [TASK_OUTPUT_MANIFEST_EVENT_TYPE, prevalidatedManifest.idempotencyKey]
          );
          const existingRow = existingManifestRes.rows[0];
          if (
            existingRow !== undefined &&
            existingRow.event_type === TASK_OUTPUT_MANIFEST_EVENT_TYPE
          ) {
            const parsedPayload =
              typeof existingRow.payload_json === "string"
                ? (JSON.parse(existingRow.payload_json) as Readonly<Record<string, unknown>>)
                : existingRow.payload_json;
            const samePayload =
              canonicalizeTaskOutputManifestAuditPayload(parsedPayload) ===
                canonicalizeTaskOutputManifestAuditPayload(expectedManifestPayload) &&
              existingRow.project_id === task.projectId &&
              existingRow.feature_record_id === task.featureRecordId &&
              existingRow.spec_revision_id === task.specRevisionId &&
              existingRow.task_id === task.id &&
              existingRow.attempt_id === input.attemptId &&
              existingRow.actor === input.actor;

            if (!samePayload) {
              throw new WorkflowError(
                "WF_DUPLICATE_IDEMPOTENCY_KEY",
                `Conflicting TaskOutputManifest idempotencyKey "${prevalidatedManifest.idempotencyKey}" already exists on audit event "${existingRow.id}".`,
                {
                  taskId: task.id,
                  attemptId: input.attemptId,
                  specRevisionId: task.specRevisionId,
                  idempotencyKey: prevalidatedManifest.idempotencyKey
                }
              );
            }

            existingManifestEvent = {
              id: existingRow.id,
              projectId: existingRow.project_id,
              featureRecordId: existingRow.feature_record_id,
              specRevisionId: existingRow.spec_revision_id,
              taskId: existingRow.task_id,
              attemptId: existingRow.attempt_id,
              reviewActionId: existingRow.review_action_id,
              eventType: existingRow.event_type,
              actor: existingRow.actor,
              payload: parsedPayload,
              createdAt:
                existingRow.created_at instanceof Date
                  ? existingRow.created_at.toISOString()
                  : String(existingRow.created_at)
            };

            if (task.currentState === "Human Review") {
              const latestAttempt = await this.#assertLatestAttemptInState(
                task.id,
                input.attemptId,
                "Human Review",
                tx
              );
              const mode = assertValidReviewGateMode(featureForManifest.reviewGateMode);
              const dependencyEligibility = evaluateDependencyReleaseEligibility(task, mode);
              return {
                task,
                attempt: latestAttempt,
                auditEvent: existingManifestEvent,
                outputManifestEvent: existingManifestEvent,
                outputManifestIdempotentReplay: true,
                dependencyEligibility
              };
            }
          }
        }

        assertTransitionAllowed(task.currentState, "Human Review", {
          taskId: task.id,
          attemptId: input.attemptId
        });

        if (task.staticCheckStatus === "fail" || task.staticCheckStatus === "blocked") {
          throw new WorkflowError(
            "WF_STATIC_CHECK_NOT_PASSED",
            `Task "${task.id}" has staticCheckStatus="${task.staticCheckStatus}"; cannot transition to Human Review.`,
            { taskId: task.id, attemptId: input.attemptId, fromState: task.currentState, toState: "Human Review" }
          );
        }

        const attempt = await this.#assertLatestAttemptInState(
          task.id,
          input.attemptId,
          "Static Check",
          tx
        );

        const providedCommitSha =
          input.commitSha !== undefined && input.commitSha !== null && input.commitSha.trim().length > 0
            ? input.commitSha.trim()
            : prevalidatedManifest !== undefined
              ? prevalidatedManifest.commitSha
              : null;

        if (
          providedCommitSha !== null &&
          attempt.commitSha !== null &&
          attempt.commitSha.toLowerCase() !== providedCommitSha.toLowerCase()
        ) {
          throw new WorkflowError(
            "WF_STALE_STATE",
            `Provided commitSha "${providedCommitSha}" does not match persisted attempt commit_sha "${attempt.commitSha}".`,
            { taskId: task.id, attemptId: attempt.id, fromState: "Static Check", toState: "Human Review" }
          );
        }

        const effectiveCommitSha = providedCommitSha ?? attempt.commitSha ?? null;
        if (input.requireCommittedSha === true && effectiveCommitSha === null) {
          throw new WorkflowError(
            "WF_COMMIT_REQUIRED",
            `Cannot transition task "${task.id}" to Human Review without a persisted Git commit SHA.`,
            { taskId: task.id, attemptId: attempt.id, fromState: "Static Check", toState: "Human Review" }
          );
        }

        const feature = await this.#repos.projects.getFeatureById(task.featureRecordId, tx);
        if (feature === undefined) {
          throw new WorkflowError(
            "WF_ENTITY_NOT_FOUND",
            `Feature "${task.featureRecordId}" not found.`,
            { taskId: task.id }
          );
        }

        const mode = assertValidReviewGateMode(feature.reviewGateMode);

        const updated = await this.#updateTaskAndAttemptStates(
          {
            taskId: task.id,
            attemptId: attempt.id,
            taskRunId: attempt.taskRunId,
            nextTaskState: "Human Review",
            nextRunStatus: "human_review",
            staticCheckStatus: "pass",
            commitSha: effectiveCommitSha,
            markFinished: true
          },
          tx
        );

        // Optional Tier 7 lease fencing verification (`FOR SHARE` + fresh `clock_timestamp()`),
        // executed strictly AFTER Tier 5/6 updates and BEFORE Tier 9 audit_events INSERT.
        if (input.activeLease !== undefined) {
          const leaseRes = await tx.query<{
            readonly id: string;
            readonly project_id: string;
            readonly resource_type: string;
            readonly resource_key: string;
            readonly slot_id: string;
            readonly holder_id: string | null;
            readonly fencing_token: string | number;
            readonly task_id: string | null;
            readonly attempt_id: string | null;
            readonly status: string;
          }>(
            `
            SELECT id, project_id, resource_type, resource_key, slot_id, holder_id, fencing_token, task_id, attempt_id, status
            FROM resource_leases
            WHERE id = $1
            FOR SHARE
            `,
            [input.activeLease.leaseId]
          );
          const leaseRow = leaseRes.rows[0];
          const freshRes = await tx.query<{ readonly is_unexpired: boolean }>(
            `
            SELECT (status = 'active' AND expires_at IS NOT NULL AND expires_at > clock_timestamp()) AS is_unexpired
            FROM resource_leases
            WHERE id = $1
            `,
            [input.activeLease.leaseId]
          );
          const isUnexpired = freshRes.rows[0]?.is_unexpired === true;
          if (
            leaseRow === undefined ||
            leaseRow.status !== "active" ||
            !isUnexpired ||
            leaseRow.project_id !== input.activeLease.projectId ||
            leaseRow.resource_type !== input.activeLease.resourceType ||
            leaseRow.resource_key !== input.activeLease.resourceKey ||
            leaseRow.slot_id !== input.activeLease.slotId ||
            leaseRow.holder_id !== input.activeLease.holderId ||
            Number(leaseRow.fencing_token) !== input.activeLease.fencingToken ||
            leaseRow.task_id !== task.id ||
            leaseRow.attempt_id !== attempt.id
          ) {
            throw new WorkflowError(
              "WF_ACTIVE_LEASE_CONFLICT",
              `Active lease fencing check failed during completeStaticCheckPass for lease "${input.activeLease.leaseId}" (fencingToken=${input.activeLease.fencingToken}).`,
              {
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: attempt.id,
                blockingLeaseIds: [input.activeLease.leaseId]
              }
            );
          }
        }

        const dependencyEligibility = evaluateDependencyReleaseEligibility(updated.task, mode);

        const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: task.projectId,
            featureRecordId: task.featureRecordId,
            specRevisionId: task.specRevisionId,
            taskId: task.id,
            attemptId: attempt.id,
            eventType: "task.transition.human_review",
            actor: input.actor,
            payload: {
              from_state: "Static Check",
              to_state: "Human Review",
              static_check_status: "pass",
              commit_sha: effectiveCommitSha,
              review_gate_mode: mode,
              dependency_releasable: dependencyEligibility.dependencyReleasable,
              requires_individual_human_review: dependencyEligibility.requiresIndividualHumanReview
            }
          },
          tx
        );

        let outputManifestEvent: AuditEventRecord | undefined = existingManifestEvent;
        let outputManifestIdempotentReplay = existingManifestEvent !== undefined;
        if (expectedManifestPayload !== undefined && outputManifestEvent === undefined) {
          outputManifestEvent = await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              taskId: task.id,
              attemptId: attempt.id,
              eventType: TASK_OUTPUT_MANIFEST_EVENT_TYPE,
              actor: input.actor,
              payload: expectedManifestPayload
            },
            tx
          );
          outputManifestIdempotentReplay = false;
        }

        return {
          ...updated,
          auditEvent,
          dependencyEligibility,
          ...(outputManifestEvent !== undefined
            ? { outputManifestEvent, outputManifestIdempotentReplay }
            : {})
        };
      },
      { operation: "completeStaticCheckPass", retryOnLockFailure: true }
    );
  }

  /**
   * Running -> Failed OR Static Check -> Failed.
   * Explicitly forbids Created -> Failed or any other unlisted source state.
   */
  public async recordFailure(input: RecordTaskFailureInput): Promise<TransitionAttemptResult> {
    const reason = input.failureReason.trim();
    if (reason.length === 0) {
      throw new WorkflowError(
        "WF_FAILURE_RECORD_REQUIRED",
        "Transitioning to Failed requires a non-empty failureReason.",
        { taskId: input.taskId, attemptId: input.attemptId, toState: "Failed" }
      );
    }

    if (
      input.staticCheckStatus !== undefined &&
      input.staticCheckStatus !== "fail" &&
      input.staticCheckStatus !== "blocked"
    ) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        `recordFailure accepts staticCheckStatus "fail" or "blocked" only (received ${JSON.stringify(input.staticCheckStatus)}).`,
        { taskId: input.taskId, attemptId: input.attemptId, toState: "Failed" }
      );
    }

    if (input.expectedFromState === "Running" && input.staticCheckStatus === "fail") {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        'Cannot persist staticCheckStatus="fail" when failing from "Running" before Static Check.',
        { taskId: input.taskId, attemptId: input.attemptId, fromState: "Running", toState: "Failed" }
      );
    }

    const persistedStaticCheckStatus: Extract<StaticCheckStatus, "fail" | "blocked"> | undefined =
      input.expectedFromState === "Static Check"
        ? (input.staticCheckStatus ?? "fail")
        : input.staticCheckStatus;

    const rawErrorSlice =
      input.errorSlice !== undefined && input.errorSlice !== null && input.errorSlice.trim().length > 0
        ? input.errorSlice
        : reason;
    const boundedErrorSlice = boundDiagnosticErrorSlice(rawErrorSlice, {
      maxBytes: input.errorSliceMaxBytes ?? DEFAULT_ERROR_SLICE_MAX_BYTES
    });

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        await this.#lockGovernanceRowsForShare(input.expectedSpecRevisionId, tx);
        const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
      assertTransitionAllowed(task.currentState, "Failed", {
        taskId: task.id,
        attemptId: input.attemptId
      });

      if (task.currentState !== input.expectedFromState) {
        throw new WorkflowError(
          "WF_STALE_STATE",
          `Task "${task.id}" is in state "${task.currentState}", expected "${input.expectedFromState}".`,
          { taskId: task.id, attemptId: input.attemptId, fromState: task.currentState, toState: "Failed" }
        );
      }

      const attempt = await this.#assertLatestAttemptInState(
        task.id,
        input.attemptId,
        input.expectedFromState,
        tx
      );

      const updated = await this.#updateTaskAndAttemptStates(
        {
          taskId: task.id,
          attemptId: attempt.id,
          taskRunId: attempt.taskRunId,
          nextTaskState: "Failed",
          nextRunStatus: "failed",
          ...(persistedStaticCheckStatus !== undefined
            ? { staticCheckStatus: persistedStaticCheckStatus }
            : {}),
          errorSlice: boundedErrorSlice,
          markFinished: true
        },
        tx
      );

      const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: task.projectId,
          featureRecordId: task.featureRecordId,
          specRevisionId: task.specRevisionId,
          taskId: task.id,
          attemptId: attempt.id,
          eventType: "task.transition.failed",
          actor: input.actor,
          payload: {
            from_state: input.expectedFromState,
            to_state: "Failed",
            static_check_status: persistedStaticCheckStatus ?? null,
            failure_reason: reason
          }
        },
        tx
      );

      return { ...updated, auditEvent };
      },
      { operation: "recordFailure", retryOnLockFailure: true }
    );
  }

  /**
   * Executes `Failed -> Ready` or `Failed -> Blocked` strictly inside an existing caller-owned
   * pure-DB transaction (`T2 -> T3 -> T4a [-> T4b] -> T5 -> T6`) WITHOUT writing Tier 9
   * `audit_events`, returning `deferredAuditEvent` so callers such as atomic Phase C rollback
   * can verify/release Tier 7 `resource_leases` strictly BEFORE appending Tier 9 audit events!
   */
  public async resolveFailedTaskInTransaction(
    input: ResolveFailedTaskInput,
    tx: SqlExecutor
  ): Promise<ResolveFailedTaskInTxResult> {
    // Single-pass canonical Tier 2 -> Tier 3 -> Tier 4a [-> Tier 4b] BEFORE Tier 5 tasks (REAUDIT-F03-02).
    // Evaluates spec approval without EVER re-locking T2/T3 after T4a!
    const approvalEvaluation = await this.#lockAndEvaluateSpecRevisionApproval(
      input.expectedSpecRevisionId,
      input.expectedSpecRevision,
      input.expectedSnapshotHash,
      tx,
      input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : undefined
    );
    const specApprovalError: unknown = approvalEvaluation.approved ? null : approvalEvaluation.error;

    // Tier 5: lock task FOR UPDATE.
    const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
    if (task.currentState !== "Failed") {
      throw new WorkflowError(
        "WF_STALE_STATE",
        `resolveFailedTask requires task in state "Failed" (found "${task.currentState}").`,
        { taskId: task.id, attemptId: input.failedAttemptId, fromState: task.currentState }
      );
    }

    // Tier 6: verify failed attempt is latest attempt in Failed state.
    const failedAttempt = await this.#assertLatestAttemptInState(
      task.id,
      input.failedAttemptId,
      "Failed",
      tx
    );
    if (failedAttempt.specRevisionId !== task.specRevisionId) {
      throw new WorkflowError(
        "WF_STALE_SPEC_REVISION",
        `Failed attempt "${failedAttempt.id}" belongs to spec revision "${failedAttempt.specRevisionId}", not "${task.specRevisionId}".`,
        {
          taskId: task.id,
          attemptId: failedAttempt.id,
          specRevisionId: task.specRevisionId
        }
      );
    }

    let decision: RetryPolicyDecision;
    let cycleStartAttemptId: string | null = null;
    let compileRetriesUsedInCycle: number | null = null;
    let effectiveCycleTokensUsed: number | undefined = input.tokensUsed;
    let effectiveCycleTurnsUsed: number | undefined = input.turnsUsed;
    let cycleHasUnknownTokenMetrics = false;

    if (input.forceBlockReason !== undefined && input.forceBlockReason.trim().length > 0) {
      decision = {
        canRetry: false,
        targetState: "Blocked",
        reason: input.forceBlockReason.trim()
      };
    } else {
      const attempts = await this.#repos.tasks.listAttemptsByTask(task.id, tx);
      let cycle;
      try {
        cycle = resolveBudgetCycleAttempts({
          taskId: task.id,
          targetAttemptId: failedAttempt.id,
          expectedSpecRevisionId: task.specRevisionId,
          attempts
        });
      } catch (cycleError) {
        const detail =
          cycleError instanceof Error ? cycleError.message : "Unable to resolve budget cycle.";
        decision = {
          canRetry: false,
          targetState: "Blocked",
          reason: `Unhealthy attempt cycle history; failing closed to Blocked: ${detail}`
        };
        cycle = undefined;
      }

      if (cycle !== undefined) {
        cycleStartAttemptId = cycle.cycleStartAttemptId;
        compileRetriesUsedInCycle = cycle.compileRetriesUsedInCycle;

        const unattributedResult = await tx.query<{ unattributed_count: string | number }>(
          `
          SELECT COUNT(*) AS unattributed_count
          FROM tool_usage_records
          WHERE task_id = $1 AND cost_category = 'llm' AND attempt_id IS NULL
          `,
          [task.id]
        );
        const unattributedLlmCount = Number(
          unattributedResult.rows[0]?.unattributed_count ?? 0
        );

        if (unattributedLlmCount > 0) {
          decision = {
            canRetry: false,
            targetState: "Blocked",
            reason: `Found ${unattributedLlmCount} unattributed LLM tool_usage_records (attempt_id IS NULL) on task "${task.id}"; failing closed to Blocked.`
          };
        } else {
          const cycleUsageRecords =
            await this.#repos.telemetryLeases.listToolUsageByAttemptIds(
              cycle.cycleAttemptIds,
              tx
            );
          const hasPersistedCycleLlmUsage = cycleUsageRecords.some(
            (record) => record.costCategory === "llm"
          );
          const persistedCycleUsage = aggregateToolUsageRecords(cycleUsageRecords);
          cycleHasUnknownTokenMetrics = persistedCycleUsage.hasUnknownTokenMetrics;

          effectiveCycleTokensUsed =
            input.tokensUsed !== undefined
              ? Math.max(input.tokensUsed, persistedCycleUsage.knownTotalTokens)
              : hasPersistedCycleLlmUsage &&
                  (!persistedCycleUsage.hasUnknownTokenMetrics ||
                    persistedCycleUsage.knownTotalTokens > 0)
                ? persistedCycleUsage.knownTotalTokens
                : undefined;
          effectiveCycleTurnsUsed =
            input.turnsUsed !== undefined
              ? Math.max(input.turnsUsed, persistedCycleUsage.turnsUsed)
              : hasPersistedCycleLlmUsage
                ? persistedCycleUsage.turnsUsed
                : undefined;

          let effectiveLifetimeTokensUsed = input.taskLifetimeTokensUsed;
          let effectiveLifetimeTurnsUsed = input.taskLifetimeTurnsUsed;
          if (
            input.taskLifetimeMaxTokens !== undefined ||
            input.taskLifetimeMaxTurns !== undefined
          ) {
            const taskUsageRecords = await this.#repos.telemetryLeases.listToolUsageByTask(
              task.id,
              tx
            );
            const persistedLifetimeUsage = aggregateToolUsageRecords(taskUsageRecords);
            effectiveLifetimeTokensUsed =
              input.taskLifetimeTokensUsed !== undefined
                ? Math.max(input.taskLifetimeTokensUsed, persistedLifetimeUsage.knownTotalTokens)
                : persistedLifetimeUsage.knownTotalTokens;
            effectiveLifetimeTurnsUsed =
              input.taskLifetimeTurnsUsed !== undefined
                ? Math.max(input.taskLifetimeTurnsUsed, persistedLifetimeUsage.turnsUsed)
                : persistedLifetimeUsage.turnsUsed;
          }

          decision = evaluateFailedRetryPolicy({
            handler: task.handler,
            compileRetriesUsed: cycle.compileRetriesUsedInCycle,
            maxCompileRetries: task.compileRetries,
            maxTokens: task.maxTokens,
            maxTurns: task.maxTurns,
            staticCheckStatus: task.staticCheckStatus,
            ...(effectiveCycleTokensUsed !== undefined
              ? { tokensUsed: effectiveCycleTokensUsed }
              : {}),
            ...(effectiveCycleTurnsUsed !== undefined
              ? { turnsUsed: effectiveCycleTurnsUsed }
              : {}),
            ...(input.taskLifetimeMaxTokens !== undefined
              ? { taskLifetimeMaxTokens: input.taskLifetimeMaxTokens }
              : {}),
            ...(effectiveLifetimeTokensUsed !== undefined
              ? { taskLifetimeTokensUsed: effectiveLifetimeTokensUsed }
              : {}),
            ...(input.taskLifetimeMaxTurns !== undefined
              ? { taskLifetimeMaxTurns: input.taskLifetimeMaxTurns }
              : {}),
            ...(effectiveLifetimeTurnsUsed !== undefined
              ? { taskLifetimeTurnsUsed: effectiveLifetimeTurnsUsed }
              : {}),
            ...(input.recoverable !== undefined ? { recoverable: input.recoverable } : {})
          });
        }
      } else {
        decision = decision!;
      }
    }

    assertTransitionAllowed("Failed", decision.targetState, {
      taskId: task.id,
      attemptId: failedAttempt.id
    });

    if (decision.canRetry) {
      // Spec approval was already locked & validated strictly at T2..T4b before T5!
      if (specApprovalError !== null) {
        throw specApprovalError;
      }

      if (
        input.retryAttemptIdempotencyKey === undefined ||
        input.retryAttemptIdempotencyKey.trim().length === 0
      ) {
        throw new WorkflowError(
          "WF_INVALID_INPUT",
          "retryAttemptIdempotencyKey is required when scheduling a Failed -> Ready retry attempt.",
          { taskId: task.id, attemptId: failedAttempt.id, fromState: "Failed", toState: "Ready" }
        );
      }

      const inheritedErrorSlice =
        failedAttempt.errorSlice !== null && failedAttempt.errorSlice.trim().length > 0
          ? boundDiagnosticErrorSlice(failedAttempt.errorSlice, {
              maxBytes: input.errorSliceMaxBytes ?? DEFAULT_ERROR_SLICE_MAX_BYTES
            })
          : null;

      // Tier 5 write BEFORE Tier 6 writes (strictly monotonic T5 -> T6 -> T7 -> T9!).
      await tx.query(
        "UPDATE tasks SET current_state = 'Ready', static_check_status = NULL, updated_at = NOW() WHERE id = $1",
        [task.id]
      );

      const newAttempt = await this.#repos.tasks.createTaskAttempt(
        {
          taskRunId: failedAttempt.taskRunId,
          taskId: task.id,
          specRevisionId: task.specRevisionId,
          attemptKind: "compile_retry",
          state: "Ready",
          idempotencyKey: input.retryAttemptIdempotencyKey,
          errorSlice: inheritedErrorSlice,
          beforeTaskRef: input.beforeTaskRef ?? failedAttempt.beforeTaskRef,
          taskAlreadyLockedInTx: true
        },
        tx
      );

      await tx.query(
        "UPDATE task_runs SET status = 'ready', updated_at = NOW() WHERE id = $1 AND task_id = $2",
        [failedAttempt.taskRunId, task.id]
      );

      const updatedTask = await this.#repos.tasks.getTaskById(task.id, tx);
      if (updatedTask === undefined) {
        throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${task.id}" not found.`, {
          taskId: task.id
        });
      }

      return {
        decision,
        task: updatedTask,
        newAttempt,
        deferredAuditEvent: {
          projectId: task.projectId,
          featureRecordId: task.featureRecordId,
          specRevisionId: task.specRevisionId,
          taskId: task.id,
          attemptId: newAttempt.id,
          eventType: "task.transition.retry_ready",
          actor: input.actor,
          payload: {
            from_state: "Failed",
            to_state: "Ready",
            previous_attempt_id: failedAttempt.id,
            new_attempt_id: newAttempt.id,
            cycle_start_attempt_id: cycleStartAttemptId,
            compile_retries_used_in_cycle: compileRetriesUsedInCycle,
            cycle_tokens_used:
              cycleHasUnknownTokenMetrics && (effectiveCycleTokensUsed ?? 0) === 0
                ? "unknown"
                : (effectiveCycleTokensUsed ?? null),
            cycle_has_unknown_token_metrics: cycleHasUnknownTokenMetrics,
            cycle_turns_used: effectiveCycleTurnsUsed ?? null,
            has_error_slice: inheritedErrorSlice !== null,
            reason: decision.reason
          }
        }
      };
    }

    await tx.query(
      "UPDATE tasks SET current_state = 'Blocked', updated_at = NOW() WHERE id = $1",
      [task.id]
    );
    await tx.query(
      "UPDATE task_runs SET status = 'blocked', finished_at = NOW(), updated_at = NOW() WHERE id = $1 AND task_id = $2",
      [failedAttempt.taskRunId, task.id]
    );

    const updatedTask = await this.#repos.tasks.getTaskById(task.id, tx);
    if (updatedTask === undefined) {
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${task.id}" not found.`, {
        taskId: task.id
      });
    }

    return {
      decision,
      task: updatedTask,
      deferredAuditEvent: {
        projectId: task.projectId,
        featureRecordId: task.featureRecordId,
        specRevisionId: task.specRevisionId,
        taskId: task.id,
        attemptId: failedAttempt.id,
        eventType: "task.transition.blocked",
        actor: input.actor,
        payload: {
          from_state: "Failed",
          to_state: "Blocked",
          failed_attempt_id: failedAttempt.id,
          cycle_start_attempt_id: cycleStartAttemptId,
          compile_retries_used_in_cycle: compileRetriesUsedInCycle,
          cycle_tokens_used:
            cycleHasUnknownTokenMetrics && (effectiveCycleTokensUsed ?? 0) === 0
              ? "unknown"
              : (effectiveCycleTokensUsed ?? null),
          cycle_has_unknown_token_metrics: cycleHasUnknownTokenMetrics,
          cycle_turns_used: effectiveCycleTurnsUsed ?? null,
          static_check_status: task.staticCheckStatus,
          reason: decision.reason
        }
      }
    };
  }

  /**
   * Failed -> Ready (bounded compile retry) OR Failed -> Blocked (limits exceeded / non-recoverable).
   */
  public async resolveFailedTask(input: ResolveFailedTaskInput): Promise<ResolveFailedTaskResult> {
    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          const inTx = await this.resolveFailedTaskInTransaction(input, tx);
          const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
            inTx.deferredAuditEvent,
            tx
          );
          return {
            decision: inTx.decision,
            task: inTx.task,
            ...(inTx.newAttempt !== undefined ? { newAttempt: inTx.newAttempt } : {}),
            auditEvent
          };
        },
        { operation: "resolveFailedTask", retryOnLockFailure: true }
      );
    } catch (error) {
      mapDuplicateConflict(error, "resolveFailedTask");
    }
  }

  /**
   * Composes a Tier 4b source-baseline lock + quarantine enforcement hook strictly between
   * Tier 4a (`spec_approvals`) and Tier 5 (`tasks`) so `approveTaskInHumanReview` and
   * `rejectTaskForRework` always honor `P4-CLOSE-F02` emergency quarantine without lock inversion.
   */
  #buildTier4bBaselineGuardHook(options: {
    readonly callerHook?: Tier4bSourceBaselineLockHook;
    readonly rejectQuarantined: boolean;
    readonly requireVerifiedBaseline?: boolean;
  }): Tier4bSourceBaselineLockHook | undefined {
    const sourceBaselines = this.#repos.sourceBaselines;
    if (options.callerHook === undefined && sourceBaselines === undefined) {
      return undefined;
    }

    return async (tx, ctx) => {
      if (options.callerHook !== undefined) {
        await options.callerHook(tx, ctx);
      }
      if (sourceBaselines === undefined) {
        return;
      }

      if (options.callerHook === undefined) {
        await sourceBaselines.lockSourceBaselineForShare(tx, ctx.specRevisionId);
      }

      if (options.rejectQuarantined) {
        const quarantineEvents = await sourceBaselines.listQuarantineEventsForRevision(
          ctx.specRevisionId,
          tx
        );
        if (quarantineEvents.length > 0) {
          const latest = quarantineEvents[quarantineEvents.length - 1]!;
          throw new WorkflowError(
            "WF_BASELINE_INVALIDATED",
            `Spec revision "${ctx.specRevisionId}" source baseline "${latest.baselineId}" has been quarantined (${latest.reason}); human approval/rework on this quarantined revision is prohibited.`,
            {
              ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
              featureRecordId: ctx.featureRecordId,
              specRevisionId: ctx.specRevisionId,
              baselineId: latest.baselineId,
              verdict: "INVALIDATED_BASELINE"
            }
          );
        }
      }

      if (options.requireVerifiedBaseline === true) {
        const verifiedBaseline = await sourceBaselines.getVerifiedSourceBaselineByRevision(
          ctx.specRevisionId,
          tx
        );
        if (verifiedBaseline === undefined) {
          throw new WorkflowError(
            "WF_BASELINE_UNVERIFIED",
            `Spec revision "${ctx.specRevisionId}" lacks an accepted human-verified source baseline in spec_revision_source_baselines.`,
            {
              ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
              featureRecordId: ctx.featureRecordId,
              specRevisionId: ctx.specRevisionId,
              verdict: "UNVERIFIED_BASELINE"
            }
          );
        }
      }
    };
  }

  /**
   * Stage 1 Dry-Run Cascade Impact Preview (`P4-DEC-003 Option A`, Architecture v1.0 Section 10).
   *
   * Strictly READ-ONLY (zero DB mutations, zero Git mutations):
   * 1. Reads authoritative feature, active spec revision, approval, tasks, dependencies, and
   *    attempts inside a consistent read-only snapshot.
   * 2. Inspects authoritative Git commit ancestry strictly OUTSIDE any DB transaction so
   *    DAG-independent descendants committed on top of the rejected commit are detected.
   * 3. Computes and returns the canonical SHA-256 `impactFingerprint` and complete impact set.
   */
  public async previewCascadeReworkImpact(
    input: PreviewCascadeReworkImpactInput
  ): Promise<CascadeImpactPreview> {
    const snapshot = await runReadOnlySnapshotOrFallback(
      this.#db,
      async (readTx) => {
        const approvalEval = await this.#lockAndEvaluateSpecRevisionApproval(
          input.expectedSpecRevisionId,
          input.expectedSpecRevision,
          input.expectedSnapshotHash,
          readTx,
          { readOnlySnapshot: true }
        );
        if (!approvalEval.approved) {
          throw approvalEval.error;
        }
        const approval = approvalEval.approval;
        const feature = await this.#repos.projects.getFeatureById(
          approval.featureRecordId,
          readTx
        );
        if (feature === undefined || feature.projectId !== approval.projectId) {
          throw new WorkflowError(
            "WF_ENTITY_NOT_FOUND",
            `Owning feature "${approval.featureRecordId}" not found.`,
            { featureRecordId: approval.featureRecordId, specRevisionId: input.expectedSpecRevisionId }
          );
        }

        const targetTask = await this.#repos.tasks.getTaskById(input.taskId, readTx);
        if (targetTask === undefined) {
          throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${input.taskId}" not found.`, {
            taskId: input.taskId
          });
        }
        if (
          targetTask.specRevisionId !== input.expectedSpecRevisionId ||
          targetTask.projectId !== approval.projectId ||
          targetTask.featureRecordId !== approval.featureRecordId
        ) {
          throw new WorkflowError(
            "WF_SPEC_FEATURE_MISMATCH",
            `Task "${targetTask.id}" does not belong to active approved spec revision "${input.expectedSpecRevisionId}".`,
            { taskId: targetTask.id, specRevisionId: input.expectedSpecRevisionId }
          );
        }
        if (targetTask.currentState !== "Human Review") {
          throw new WorkflowError(
            "WF_STALE_STATE",
            `Cascade rework preview requires task "${targetTask.taskKey}" in state "Human Review" (found "${targetTask.currentState}").`,
            {
              taskId: targetTask.id,
              attemptId: input.reviewedAttemptId,
              fromState: targetTask.currentState,
              toState: "Ready"
            }
          );
        }

        const reviewedAttempt = await this.#assertLatestAttemptInState(
          targetTask.id,
          input.reviewedAttemptId,
          "Human Review",
          readTx
        );

        const listedTasks = await this.#repos.tasks.listTasksBySpecRevision(
          input.expectedSpecRevisionId,
          readTx
        );
        const revisionTasks = listedTasks.some((t) => t.id === targetTask.id)
          ? listedTasks
          : [targetTask, ...listedTasks];
        const dependencies = await this.#repos.tasks.listDependenciesBySpecRevision(
          input.expectedSpecRevisionId,
          readTx
        );

        const attemptsByTaskId = new Map<string, readonly TaskAttemptRecord[]>();
        for (const t of revisionTasks) {
          const attempts = await this.#repos.tasks.listAttemptsByTask(t.id, readTx);
          attemptsByTaskId.set(t.id, attempts);
        }

        return {
          approval,
          feature,
          targetTask,
          reviewedAttempt,
          revisionTasks,
          dependencies,
          attemptsByTaskId
        };
      },
      { operation: "previewCascadeReworkImpact" }
    );

    // Phase B (Outside DB tx): inspect authoritative Git commit ancestry across sibling commits.
    const candidateAttempts: {
      readonly taskId: string;
      readonly taskKey: string;
      readonly attemptId: string;
      readonly commitSha: string | null;
    }[] = [];
    for (const t of snapshot.revisionTasks) {
      if (t.id === snapshot.targetTask.id) {
        continue;
      }
      const attempts = snapshot.attemptsByTaskId.get(t.id) ?? [];
      for (const att of attempts) {
        if (att.commitSha !== null) {
          candidateAttempts.push({
            taskId: t.id,
            taskKey: t.taskKey,
            attemptId: att.id,
            commitSha: att.commitSha
          });
        }
      }
      if (
        t.latestCommitSha !== null &&
        !attempts.some((a) => a.commitSha?.toLowerCase() === t.latestCommitSha?.toLowerCase())
      ) {
        candidateAttempts.push({
          taskId: t.id,
          taskKey: t.taskKey,
          attemptId: attempts[attempts.length - 1]?.id ?? `${t.id}:latest`,
          commitSha: t.latestCommitSha
        });
      }
    }

    const gitDescendantByCommitSha = await inspectGitCommitAncestryPreTx({
      rejectedCommitSha: snapshot.reviewedAttempt.commitSha,
      candidateAttempts,
      ...(input.gitInspector !== undefined ? { gitInspector: input.gitInspector } : {})
    });

    return buildCascadeImpactPreview({
      projectId: snapshot.approval.projectId,
      featureRecordId: snapshot.approval.featureRecordId,
      featureId: snapshot.feature.featureId,
      specRevisionId: input.expectedSpecRevisionId,
      specRevision: input.expectedSpecRevision,
      snapshotHash: input.expectedSnapshotHash,
      targetTask: snapshot.targetTask,
      reviewedAttempt: snapshot.reviewedAttempt,
      revisionTasks: snapshot.revisionTasks,
      dependencies: snapshot.dependencies,
      attemptsByTaskId: snapshot.attemptsByTaskId,
      gitDescendantByCommitSha
    });
  }

  /**
   * Human Review -> Completed (explicit human approval required).
   * Enforces canonical `T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5(U) -> T6(U+I) -> T9(I)`:
   * - Refuses approval with `WF_BASELINE_INVALIDATED` if the active source baseline is quarantined (`P4-CLOSE-F02`).
   * - Enforces exact idempotent replay (`idempotentReplay: true`) and fails closed with
   *   `WF_REVIEW_CONFLICTING_DECISION` on conflicting payload reuse of `reviewIdempotencyKey`.
   */
  public async approveTaskInHumanReview(
    input: ApproveTaskReviewInput
  ): Promise<HumanReviewDecisionResult> {
    const actor = assertHumanReviewActor(input.actor);
    const normalizedNote = input.note?.trim() ?? null;

    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          const tier4bHook = this.#buildTier4bBaselineGuardHook({
            ...(input.tier4bLockHook !== undefined ? { callerHook: input.tier4bLockHook } : {}),
            rejectQuarantined: true,
            ...(input.requireVerifiedBaseline !== undefined
              ? { requireVerifiedBaseline: input.requireVerifiedBaseline }
              : {})
          });

          const approval = await this.assertSpecRevisionApproved(
            input.expectedSpecRevisionId,
            input.expectedSpecRevision,
            input.expectedSnapshotHash,
            tx,
            tier4bHook !== undefined ? { tier4bLockHook: tier4bHook } : undefined
          );

          const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
          if (
            task.projectId !== approval.projectId ||
            task.featureRecordId !== approval.featureRecordId
          ) {
            throw new WorkflowError(
              "WF_SPEC_FEATURE_MISMATCH",
              `Task "${task.id}" belongs to feature "${task.featureRecordId}", not approved revision's feature "${approval.featureRecordId}".`,
              { taskId: task.id, specRevisionId: input.expectedSpecRevisionId }
            );
          }

          // Tier 6a: Exact review idempotency replay check BEFORE mutating state.
          const existingReviewRes = await tx.query<{
            readonly id: string;
            readonly project_id: string;
            readonly feature_record_id: string;
            readonly spec_revision_id: string;
            readonly spec_revision: string;
            readonly task_id: string;
            readonly attempt_id: string;
            readonly actor: string;
            readonly decision: string;
            readonly human_feedback: string | null;
            readonly idempotency_key: string;
            readonly created_at: Date | string;
          }>(
            `
            SELECT id, project_id, feature_record_id, spec_revision_id, spec_revision,
                   task_id, attempt_id, actor, decision, human_feedback, idempotency_key, created_at
            FROM review_actions
            WHERE idempotency_key = $1
            FOR SHARE
            `,
            [input.reviewIdempotencyKey]
          );
          const rawExistingReview = existingReviewRes.rows[0];
          const existingReview =
            rawExistingReview !== undefined &&
            typeof rawExistingReview.decision === "string" &&
            typeof rawExistingReview.idempotency_key === "string"
              ? rawExistingReview
              : undefined;
          if (existingReview !== undefined) {
            const exactReplay =
              existingReview.project_id === task.projectId &&
              existingReview.feature_record_id === task.featureRecordId &&
              existingReview.spec_revision_id === task.specRevisionId &&
              existingReview.spec_revision === input.expectedSpecRevision &&
              existingReview.task_id === task.id &&
              existingReview.attempt_id === input.attemptId &&
              existingReview.actor === actor &&
              existingReview.decision === "approve" &&
              (existingReview.human_feedback?.trim() ?? null) ===
                (normalizedNote !== null && normalizedNote.length > 0 ? normalizedNote : null);

            if (!exactReplay) {
              throw new WorkflowError(
                "WF_REVIEW_CONFLICTING_DECISION",
                `Review idempotency key "${input.reviewIdempotencyKey}" already belongs to a different review decision.`,
                {
                  taskId: task.id,
                  attemptId: input.attemptId,
                  idempotencyKey: input.reviewIdempotencyKey
                }
              );
            }

            const feature = await this.#repos.projects.getFeatureById(task.featureRecordId, tx);
            const replayedAttempt = await this.#repos.tasks.getAttemptById(input.attemptId, tx);
            if (feature === undefined || replayedAttempt === undefined) {
              throw new WorkflowError(
                "WF_ENTITY_NOT_FOUND",
                `Unable to reload feature or attempt "${input.attemptId}" for idempotent approval replay.`,
                { taskId: task.id, attemptId: input.attemptId }
              );
            }

            const replayedReviewAction = {
              id: existingReview.id,
              projectId: existingReview.project_id,
              featureRecordId: existingReview.feature_record_id,
              specRevisionId: existingReview.spec_revision_id,
              specRevision: existingReview.spec_revision,
              taskId: existingReview.task_id,
              attemptId: existingReview.attempt_id,
              actor: existingReview.actor,
              decision: "approve" as const,
              humanFeedback: existingReview.human_feedback,
              idempotencyKey: existingReview.idempotency_key,
              createdAt:
                existingReview.created_at instanceof Date
                  ? existingReview.created_at.toISOString()
                  : String(existingReview.created_at)
            };

            return {
              task,
              attempt: replayedAttempt,
              reviewAction: replayedReviewAction,
              auditEvent: {
                id: `replay:${replayedReviewAction.id}`,
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: replayedAttempt.id,
                reviewActionId: replayedReviewAction.id,
                eventType: "task.transition.completed",
                actor,
                payload: { idempotent_replay: true },
                createdAt: replayedReviewAction.createdAt
              },
              dependencyEligibility: evaluateDependencyReleaseEligibility(
                task,
                assertValidReviewGateMode(feature.reviewGateMode)
              ),
              idempotentReplay: true
            };
          }

          assertTransitionAllowed(task.currentState, "Completed", {
            taskId: task.id,
            attemptId: input.attemptId
          });

          if (task.staticCheckStatus !== "pass") {
            throw new WorkflowError(
              "WF_STATIC_CHECK_NOT_PASSED",
              `Task "${task.id}" cannot be approved without staticCheckStatus="pass".`,
              { taskId: task.id, attemptId: input.attemptId, fromState: task.currentState, toState: "Completed" }
            );
          }

          const attempt = await this.#assertLatestAttemptInState(
            task.id,
            input.attemptId,
            "Human Review",
            tx
          );

          const feature = await this.#repos.projects.getFeatureById(task.featureRecordId, tx);
          if (feature === undefined) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Feature "${task.featureRecordId}" not found.`,
              { taskId: task.id }
            );
          }

          const reviewAction = await this.#repos.tasks.recordReviewAction(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              specRevision: input.expectedSpecRevision,
              taskId: task.id,
              attemptId: attempt.id,
              actor,
              decision: "approve",
              humanFeedback: input.note ?? null,
              idempotencyKey: input.reviewIdempotencyKey
            },
            tx
          );

          const updated = await this.#updateTaskAndAttemptStates(
            {
              taskId: task.id,
              attemptId: attempt.id,
              taskRunId: attempt.taskRunId,
              nextTaskState: "Completed",
              nextRunStatus: "completed",
              markFinished: true
            },
            tx
          );

          const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              taskId: task.id,
              attemptId: attempt.id,
              reviewActionId: reviewAction.id,
              eventType: "task.transition.completed",
              actor,
              payload: {
                from_state: "Human Review",
                to_state: "Completed",
                spec_revision: input.expectedSpecRevision,
                review_action_id: reviewAction.id
              }
            },
            tx
          );

          const dependencyEligibility = evaluateDependencyReleaseEligibility(
            updated.task,
            assertValidReviewGateMode(feature.reviewGateMode)
          );

          return {
            ...updated,
            reviewAction,
            auditEvent,
            dependencyEligibility,
            idempotentReplay: false
          };
        },
        { operation: "approveTaskInHumanReview", retryOnLockFailure: true }
      );
    } catch (error) {
      mapDuplicateConflict(error, "approveTaskInHumanReview");
    }
  }

  /**
   * Human Review -> Ready (Reject / Rework) with Strict `T6 -> T7` Option A Cascade Invalidation
   * (`P4-DEC-003 Option A`, `P4-CLOSE-F02`, Architecture v1.0 Sections 10 & 12.2):
   *
   * - Phase A (Pre-TX Read-Only): When `gitInspector` is provided, inspects Git ancestry strictly
   *   outside any PostgreSQL transaction (zero Git/FS I/O inside pure-DB transactions).
   * - Phase B (Single Atomic Pure-DB Tx — strictly ascending `T2 -> T3 -> T4a -> T4b -> T5 -> T6 -> T7 -> T9`):
   *   1. `T2(S) -> T3(S) -> T4a(S) -> T4b(S)`: Verifies active immutable spec approval and refuses
   *      quarantined baselines (`WF_BASELINE_INVALIDATED`).
   *   2. `T5[all rev tasks ORDER BY id ASC](U)`: Locks all revision tasks deterministically.
   *   3. `T6a`: Locks `task_runs`/`task_attempts` and checks exact idempotency replay
   *      (`idempotentReplay: true` on exact match; `WF_REVIEW_CONFLICTING_DECISION` on mismatch).
   *   4. Recomputes authoritative `CascadeImpactPreview` & canonical SHA-256 `impactFingerprint`
   *      from locked state BEFORE any Tier 6 writes:
   *      - Missing confirmation when contaminated descendants exist -> `WF_CASCADE_CONFIRMATION_REQUIRED`.
   *      - Stale/wrong/drifted `confirmedImpactFingerprint` -> `WF_CASCADE_FINGERPRINT_MISMATCH`.
   *      - Contaminated `Running`/`Static Check` tasks -> fail closed (`WF_ACTIVE_LEASE_CONFLICT`).
   *      - Contaminated `Completed` tasks -> fail closed (`WF_INVALID_TRANSITION`, preserving `Completed: []`).
   *   5. `T6b`: Persists strictly ONE human `review_actions(decision='rework')` on task U + new rework
   *      attempt on U + Option A terminal `Blocked` updates on contaminated descendants (zero
   *      fabricated descendant `review_actions`, zero `Blocked -> Ready`).
   *   6. `T7`: Locks holding (`active`/`recovery_blocked`) leases on U, contaminated descendants, and
   *      `feature_branch` (`ORDER BY id ASC FOR SHARE`); any conflict throws `WF_ACTIVE_LEASE_CONFLICT`
   *      and atomically rolls back ALL uncommitted Tier 6 writes!
   *   7. `T9`: Appends `review.rework_attempt_created` (U) and `task.invalidated_by_upstream_rework`
   *      audit events (each invalidated descendant).
   */
  public async rejectTaskForRework(
    input: RejectTaskForReworkInput
  ): Promise<RejectTaskForReworkResult> {
    const actor = assertHumanReviewActor(input.actor);
    const feedback = input.humanFeedback.trim();
    if (feedback.length === 0) {
      throw new WorkflowError(
        "WF_REVIEW_FEEDBACK_REQUIRED",
        "Reject / Rework requires a non-empty human_feedback (review_note).",
        { taskId: input.taskId, attemptId: input.reviewedAttemptId, fromState: "Human Review", toState: "Ready" }
      );
    }

    const normalizedExplicitConfirmed =
      input.confirmedImpactFingerprint !== undefined &&
      input.confirmedImpactFingerprint !== null &&
      input.confirmedImpactFingerprint.trim().length > 0
        ? input.confirmedImpactFingerprint.trim().toLowerCase()
        : null;
    const normalizedExplicitAuthorized =
      input.authorizedImpactFingerprint !== undefined &&
      input.authorizedImpactFingerprint !== null &&
      input.authorizedImpactFingerprint.trim().length > 0
        ? input.authorizedImpactFingerprint.trim().toLowerCase()
        : null;

    if (
      normalizedExplicitConfirmed !== null &&
      normalizedExplicitAuthorized !== null &&
      normalizedExplicitConfirmed !== normalizedExplicitAuthorized
    ) {
      throw new WorkflowError(
        "WF_CASCADE_FINGERPRINT_MISMATCH",
        `Conflicting cascade fingerprints supplied: confirmedImpactFingerprint="${normalizedExplicitConfirmed}" vs authorizedImpactFingerprint="${normalizedExplicitAuthorized}".`,
        {
          taskId: input.taskId,
          attemptId: input.reviewedAttemptId,
          expectedImpactFingerprint: normalizedExplicitConfirmed,
          actualImpactFingerprint: normalizedExplicitAuthorized
        }
      );
    }

    const normalizedConfirmedFingerprint =
      normalizedExplicitConfirmed ?? normalizedExplicitAuthorized;

    // Phase A (Pre-TX Read-Only Git Ancestry Resolution — strictly ZERO DB locks held!).
    let preTxGitDescendantByCommitSha: ReadonlyMap<string, boolean> = new Map();
    if (input.gitInspector !== undefined) {
      const preTxTargetAttempt = await this.#repos.tasks.getAttemptById(input.reviewedAttemptId);
      const preTxTasks = await this.#repos.tasks.listTasksBySpecRevision(input.expectedSpecRevisionId);
      const candidates: {
        readonly taskId: string;
        readonly taskKey: string;
        readonly attemptId: string;
        readonly commitSha: string | null;
      }[] = [];
      for (const t of preTxTasks) {
        if (t.id === input.taskId) {
          continue;
        }
        const attempts = await this.#repos.tasks.listAttemptsByTask(t.id);
        for (const att of attempts) {
          if (att.commitSha !== null) {
            candidates.push({
              taskId: t.id,
              taskKey: t.taskKey,
              attemptId: att.id,
              commitSha: att.commitSha
            });
          }
        }
        if (
          t.latestCommitSha !== null &&
          !attempts.some((a) => a.commitSha?.toLowerCase() === t.latestCommitSha?.toLowerCase())
        ) {
          candidates.push({
            taskId: t.id,
            taskKey: t.taskKey,
            attemptId: attempts[attempts.length - 1]?.id ?? `${t.id}:latest`,
            commitSha: t.latestCommitSha
          });
        }
      }
      preTxGitDescendantByCommitSha = await inspectGitCommitAncestryPreTx({
        rejectedCommitSha: preTxTargetAttempt?.commitSha ?? null,
        candidateAttempts: candidates,
        gitInspector: input.gitInspector
      });
    }

    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          // Tier 2 -> Tier 3 -> Tier 4a -> Tier 4b
          const tier4bHook = this.#buildTier4bBaselineGuardHook({
            ...(input.tier4bLockHook !== undefined ? { callerHook: input.tier4bLockHook } : {}),
            rejectQuarantined: true,
            ...(input.requireVerifiedBaseline !== undefined
              ? { requireVerifiedBaseline: input.requireVerifiedBaseline }
              : {})
          });
          const approval = await this.assertSpecRevisionApproved(
            input.expectedSpecRevisionId,
            input.expectedSpecRevision,
            input.expectedSnapshotHash,
            tx,
            tier4bHook !== undefined ? { tier4bLockHook: tier4bHook } : undefined
          );

          const feature = await this.#repos.projects.getFeatureById(approval.featureRecordId, tx);
          if (feature === undefined || feature.projectId !== approval.projectId) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Owning feature "${approval.featureRecordId}" not found.`,
              { featureRecordId: approval.featureRecordId, specRevisionId: input.expectedSpecRevisionId }
            );
          }

          // Tier 5: Lock ALL tasks for this spec revision in canonical `ORDER BY id ASC FOR UPDATE`.
          // Falls back cleanly to single-task lock when legacy single-task mocks return empty rows.
          const lockedRevTasksRes = await tx.query<{ readonly id: string }>(
            "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR UPDATE",
            [input.expectedSpecRevisionId]
          );
          let task: TaskRecord;
          if (lockedRevTasksRes.rows.length === 0) {
            task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
          } else {
            const loaded = await this.#repos.tasks.getTaskById(input.taskId, tx);
            if (loaded === undefined) {
              throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${input.taskId}" not found.`, {
                taskId: input.taskId
              });
            }
            if (loaded.specRevisionId !== input.expectedSpecRevisionId) {
              throw new WorkflowError(
                "WF_STALE_SPEC_REVISION",
                `Task "${input.taskId}" belongs to spec revision "${loaded.specRevisionId}", not "${input.expectedSpecRevisionId}".`,
                { taskId: input.taskId, specRevisionId: input.expectedSpecRevisionId }
              );
            }
            task = loaded;
          }

          if (
            task.projectId !== approval.projectId ||
            task.featureRecordId !== approval.featureRecordId
          ) {
            throw new WorkflowError(
              "WF_SPEC_FEATURE_MISMATCH",
              `Task "${task.id}" belongs to feature "${task.featureRecordId}", not approved revision's feature "${approval.featureRecordId}".`,
              { taskId: task.id, specRevisionId: input.expectedSpecRevisionId }
            );
          }

          const listedTasks = await this.#repos.tasks.listTasksBySpecRevision(
            input.expectedSpecRevisionId,
            tx
          );
          const revisionTasks = listedTasks.some((t) => t.id === task.id)
            ? listedTasks
            : [task, ...listedTasks];
          const allRevisionTaskIds = revisionTasks
            .map((t) => t.id)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

          // Tier 6a: Lock task_runs & task_attempts FOR UPDATE in deterministic ID order BEFORE Tier 7.
          if (allRevisionTaskIds.length <= 1) {
            await tx.query(
              "SELECT id FROM task_runs WHERE task_id = $1 ORDER BY id ASC FOR UPDATE",
              [task.id]
            );
            await tx.query(
              "SELECT id FROM task_attempts WHERE task_id = $1 ORDER BY id ASC FOR UPDATE",
              [task.id]
            );
          } else {
            await tx.query(
              "SELECT id FROM task_runs WHERE task_id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
              [allRevisionTaskIds]
            );
            await tx.query(
              "SELECT id FROM task_attempts WHERE task_id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
              [allRevisionTaskIds]
            );
          }

          // Tier 6a: Exact review idempotency replay check BEFORE mutating state.
          const existingReviewRes = await tx.query<{
            readonly id: string;
            readonly project_id: string;
            readonly feature_record_id: string;
            readonly spec_revision_id: string;
            readonly spec_revision: string;
            readonly task_id: string;
            readonly attempt_id: string;
            readonly actor: string;
            readonly decision: string;
            readonly human_feedback: string | null;
            readonly idempotency_key: string;
            readonly created_at: Date | string;
          }>(
            `
            SELECT id, project_id, feature_record_id, spec_revision_id, spec_revision,
                   task_id, attempt_id, actor, decision, human_feedback, idempotency_key, created_at
            FROM review_actions
            WHERE idempotency_key = $1
            FOR SHARE
            `,
            [input.reviewIdempotencyKey]
          );
          const rawExistingReview = existingReviewRes.rows[0];
          const existingReview =
            rawExistingReview !== undefined &&
            typeof rawExistingReview.decision === "string" &&
            typeof rawExistingReview.idempotency_key === "string"
              ? rawExistingReview
              : undefined;
          if (existingReview !== undefined) {
            const exactReviewMatch =
              existingReview.project_id === task.projectId &&
              existingReview.feature_record_id === task.featureRecordId &&
              existingReview.spec_revision_id === task.specRevisionId &&
              existingReview.spec_revision === input.expectedSpecRevision &&
              existingReview.task_id === task.id &&
              existingReview.attempt_id === input.reviewedAttemptId &&
              existingReview.actor === actor &&
              existingReview.decision === "rework" &&
              (existingReview.human_feedback ?? "") === feedback;

            if (!exactReviewMatch) {
              throw new WorkflowError(
                "WF_REVIEW_CONFLICTING_DECISION",
                `Review idempotency key "${input.reviewIdempotencyKey}" already belongs to a different review decision.`,
                {
                  taskId: task.id,
                  attemptId: input.reviewedAttemptId,
                  idempotencyKey: input.reviewIdempotencyKey
                }
              );
            }

            // P4-T12 T6a Exact Cascade Review Replay: validate all 10 canonical replay fields including
            // `authorizedImpactFingerprint` against the persisted review audit payload before returning
            // `idempotentReplay: true` with zero duplicate review/attempt/cascade mutations.
            const existingAuditRes = await tx.query<{
              readonly payload_json: Readonly<Record<string, unknown>> | string;
            }>(
              `
              SELECT payload_json
              FROM audit_events
              WHERE review_action_id = $1 AND event_type = 'review.rework_attempt_created'
              ORDER BY created_at ASC
              LIMIT 1
              `,
              [existingReview.id]
            );
            let persistedFingerprint: string | null = null;
            let persistedAuthorizedFingerprint: string | null = null;
            let hasPersistedAuthorizedField = false;
            let persistedCascadeApplied = false;
            const rawPayload = existingAuditRes.rows[0]?.payload_json;
            if (rawPayload !== undefined) {
              const parsed =
                typeof rawPayload === "string"
                  ? (JSON.parse(rawPayload) as Record<string, unknown>)
                  : rawPayload;
              if (typeof parsed["impact_fingerprint"] === "string") {
                persistedFingerprint = parsed["impact_fingerprint"].toLowerCase();
              }
              if (Object.prototype.hasOwnProperty.call(parsed, "authorized_impact_fingerprint")) {
                hasPersistedAuthorizedField = true;
                persistedAuthorizedFingerprint =
                  typeof parsed["authorized_impact_fingerprint"] === "string" &&
                  parsed["authorized_impact_fingerprint"].trim().length > 0
                    ? parsed["authorized_impact_fingerprint"].trim().toLowerCase()
                    : null;
              }
              persistedCascadeApplied = parsed["cascade_applied"] === true;
            }

            if (hasPersistedAuthorizedField) {
              if (normalizedConfirmedFingerprint !== persistedAuthorizedFingerprint) {
                throw new WorkflowError(
                  "WF_REVIEW_CONFLICTING_DECISION",
                  `Review idempotency key "${input.reviewIdempotencyKey}" was originally executed with authorizedImpactFingerprint="${persistedAuthorizedFingerprint ?? "null"}", conflicting with "${normalizedConfirmedFingerprint ?? "null"}".`,
                  {
                    taskId: task.id,
                    attemptId: input.reviewedAttemptId,
                    idempotencyKey: input.reviewIdempotencyKey,
                    ...(persistedAuthorizedFingerprint !== null
                      ? { expectedImpactFingerprint: persistedAuthorizedFingerprint }
                      : {}),
                    ...(normalizedConfirmedFingerprint !== null
                      ? { actualImpactFingerprint: normalizedConfirmedFingerprint }
                      : {})
                  }
                );
              }
            } else if (persistedCascadeApplied && persistedFingerprint !== null) {
              if (normalizedConfirmedFingerprint !== persistedFingerprint) {
                throw new WorkflowError(
                  "WF_REVIEW_CONFLICTING_DECISION",
                  `Review idempotency key "${input.reviewIdempotencyKey}" was originally executed with cascade impactFingerprint "${persistedFingerprint}", conflicting with "${normalizedConfirmedFingerprint ?? "null"}".`,
                  {
                    taskId: task.id,
                    attemptId: input.reviewedAttemptId,
                    idempotencyKey: input.reviewIdempotencyKey,
                    expectedImpactFingerprint: persistedFingerprint,
                    ...(normalizedConfirmedFingerprint !== null
                      ? { actualImpactFingerprint: normalizedConfirmedFingerprint }
                      : {})
                  }
                );
              }
            } else if (
              persistedFingerprint !== null &&
              normalizedConfirmedFingerprint !== null &&
              normalizedConfirmedFingerprint !== persistedFingerprint
            ) {
              throw new WorkflowError(
                "WF_REVIEW_CONFLICTING_DECISION",
                `Review idempotency key "${input.reviewIdempotencyKey}" was originally executed with impactFingerprint "${persistedFingerprint}", conflicting with "${normalizedConfirmedFingerprint}".`,
                {
                  taskId: task.id,
                  attemptId: input.reviewedAttemptId,
                  idempotencyKey: input.reviewIdempotencyKey,
                  expectedImpactFingerprint: persistedFingerprint,
                  actualImpactFingerprint: normalizedConfirmedFingerprint
                }
              );
            }

            const existingAttemptRes = await tx.query<{ readonly id: string }>(
              `
              SELECT id
              FROM task_attempts
              WHERE idempotency_key = $1 AND source_review_action_id = $2
              `,
              [input.attemptIdempotencyKey, existingReview.id]
            );
            const existingAttemptId = existingAttemptRes.rows[0]?.id;
            const replayedAttempt =
              existingAttemptId !== undefined
                ? await this.#repos.tasks.getAttemptById(existingAttemptId, tx)
                : undefined;
            const replayedReview = await this.#repos.tasks.getReviewActionById(
              existingReview.id,
              tx
            );
            if (replayedAttempt === undefined || replayedReview === undefined) {
              throw new WorkflowError(
                "WF_REVIEW_CONFLICTING_DECISION",
                `Review idempotency key "${input.reviewIdempotencyKey}" does not match attempt idempotency key "${input.attemptIdempotencyKey}".`,
                {
                  taskId: task.id,
                  attemptId: input.reviewedAttemptId,
                  idempotencyKey: input.reviewIdempotencyKey
                }
              );
            }

            return {
              reviewAction: replayedReview,
              reworkAttempt: replayedAttempt,
              auditEvent: {
                id: `replay:${replayedReview.id}`,
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: replayedAttempt.id,
                reviewActionId: replayedReview.id,
                eventType: "review.rework_attempt_created",
                actor,
                payload: {
                  idempotent_replay: true,
                  cascade_applied: persistedCascadeApplied,
                  authorized_impact_fingerprint: hasPersistedAuthorizedField
                    ? persistedAuthorizedFingerprint
                    : normalizedConfirmedFingerprint,
                  ...(persistedFingerprint !== null
                    ? { impact_fingerprint: persistedFingerprint }
                    : {})
                },
                createdAt: replayedReview.createdAt
              },
              task,
              idempotentReplay: true,
              cascadeApplied: persistedCascadeApplied,
              ...(persistedFingerprint !== null ? { impactFingerprint: persistedFingerprint } : {})
            };
          }

          assertTransitionAllowed(task.currentState, "Ready", {
            taskId: task.id,
            attemptId: input.reviewedAttemptId
          });
          if (task.currentState !== "Human Review") {
            throw new WorkflowError(
              "WF_STALE_STATE",
              `Reject / Rework requires task in state "Human Review" (found "${task.currentState}").`,
              { taskId: task.id, attemptId: input.reviewedAttemptId, fromState: task.currentState, toState: "Ready" }
            );
          }

          const reviewedAttempt = await this.#assertLatestAttemptInState(
            task.id,
            input.reviewedAttemptId,
            "Human Review",
            tx
          );

          // Recompute authoritative cascade impact set from locked Tier 5/6 rows strictly BEFORE any Tier 6 writes!
          const dependencies =
            revisionTasks.length > 1
              ? await this.#repos.tasks.listDependenciesBySpecRevision(
                  input.expectedSpecRevisionId,
                  tx
                )
              : [];
          const attemptsByTaskId = new Map<string, readonly TaskAttemptRecord[]>();
          attemptsByTaskId.set(task.id, [reviewedAttempt]);
          for (const otherTask of revisionTasks) {
            if (otherTask.id === task.id) {
              continue;
            }
            const otherAttempts = await this.#repos.tasks.listAttemptsByTask(otherTask.id, tx);
            attemptsByTaskId.set(otherTask.id, otherAttempts);
          }

          const impactPreview = buildCascadeImpactPreview({
            projectId: task.projectId,
            featureRecordId: task.featureRecordId,
            featureId: feature.featureId,
            specRevisionId: task.specRevisionId,
            specRevision: input.expectedSpecRevision,
            snapshotHash: input.expectedSnapshotHash,
            targetTask: task,
            reviewedAttempt,
            revisionTasks,
            dependencies,
            attemptsByTaskId,
            gitDescendantByCommitSha: preTxGitDescendantByCommitSha,
            failWithFingerprintMismatchOnUninspectedCommit:
              normalizedConfirmedFingerprint !== null
          });

          // Stage 1 / Stage 2 Confirmation Gate (strictly BEFORE any Tier 6 writes!).
          const confirmationRequired =
            impactPreview.requiresCascadeConfirmation ||
            input.requireCascadeConfirmation === true;

          if (confirmationRequired && normalizedConfirmedFingerprint === null) {
            throw new WorkflowError(
              "WF_CASCADE_CONFIRMATION_REQUIRED",
              `Rejecting task "${task.taskKey}" impacts ${impactPreview.contaminatedTasks.length} downstream/ancestry task(s) [${impactPreview.contaminatedTasks.map((t) => `${t.taskKey}(${t.currentState})`).join(", ")}]; explicit Option A confirmation with impactFingerprint="${impactPreview.impactFingerprint}" is required.`,
              {
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: reviewedAttempt.id,
                impactFingerprint: impactPreview.impactFingerprint,
                contaminatedTaskIds: impactPreview.contaminatedTaskIds,
                impactPreview
              }
            );
          }

          if (
            normalizedConfirmedFingerprint !== null &&
            normalizedConfirmedFingerprint !== impactPreview.impactFingerprint
          ) {
            throw new WorkflowError(
              "WF_CASCADE_FINGERPRINT_MISMATCH",
              `Confirmed cascade impactFingerprint "${normalizedConfirmedFingerprint}" does not match current authoritative impactFingerprint "${impactPreview.impactFingerprint}" (concurrent state/commit drift or wrong fingerprint); zero writes performed.`,
              {
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: reviewedAttempt.id,
                expectedImpactFingerprint: normalizedConfirmedFingerprint,
                actualImpactFingerprint: impactPreview.impactFingerprint,
                contaminatedTaskIds: impactPreview.contaminatedTaskIds,
                impactPreview
              }
            );
          }

          // Fail closed on contaminated tasks in Running / Static Check or Completed (Scenario #36).
          if (impactPreview.blockingActiveTaskIds.length > 0) {
            throw new WorkflowError(
              "WF_ACTIVE_LEASE_CONFLICT",
              `Cannot execute Option A cascade invalidation while contaminated task(s) are actively executing in Running/Static Check: [${impactPreview.blockingActiveTaskIds.join(", ")}].`,
              {
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: reviewedAttempt.id,
                blockingTaskIds: impactPreview.blockingActiveTaskIds,
                contaminatedTaskIds: impactPreview.contaminatedTaskIds,
                impactFingerprint: impactPreview.impactFingerprint,
                impactPreview
              }
            );
          }

          if (impactPreview.blockingCompletedTaskIds.length > 0) {
            throw new WorkflowError(
              "WF_INVALID_TRANSITION",
              `Cannot execute Option A cascade invalidation because contaminated task(s) are already in immutable terminal state "Completed" (Completed: []): [${impactPreview.blockingCompletedTaskIds.join(", ")}].`,
              {
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: reviewedAttempt.id,
                blockingTaskIds: impactPreview.blockingCompletedTaskIds,
                contaminatedTaskIds: impactPreview.contaminatedTaskIds,
                impactFingerprint: impactPreview.impactFingerprint,
                impactPreview
              }
            );
          }

          const tasksToBlock = impactPreview.contaminatedTasks.filter(
            (entry) => entry.disposition === "will_block_terminal"
          );
          const featureBranchLeaseKey = `${task.projectId}:${task.featureRecordId}`;
          const leaseCheckedTaskIds = [task.id, ...impactPreview.contaminatedTaskIds];

          // Tier 6b writes (target task U + Option A contaminated terminal Blocked updates) execute
          // strictly BEFORE Tier 7 lease conflict verification. Any Tier 7 conflict throws inside
          // `beforeAuditHook`, rolling back ALL uncommitted Tier 6 writes atomically!
          const reworkResult = await this.#repos.tasks.recordReworkReviewAndCreateAttempt(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              specRevision: input.expectedSpecRevision,
              taskId: task.id,
              taskRunId: reviewedAttempt.taskRunId,
              reviewedAttemptId: reviewedAttempt.id,
              actor,
              humanFeedback: feedback,
              reviewIdempotencyKey: input.reviewIdempotencyKey,
              attemptIdempotencyKey: input.attemptIdempotencyKey,
              newAttemptState: "Ready",
              nextTaskState: "Ready",
              nextRunStatus: "ready",
              beforeTaskRef: input.beforeTaskRef ?? reviewedAttempt.beforeTaskRef,
              taskAlreadyLockedInTx: true,
              auditPayloadExtra: {
                impact_fingerprint: impactPreview.impactFingerprint,
                authorized_impact_fingerprint: normalizedConfirmedFingerprint,
                contaminated_task_ids: impactPreview.contaminatedTaskIds,
                cascade_applied: tasksToBlock.length > 0,
                option: "P4-DEC-003-Option-A"
              },
              beforeAuditHook: async (hookTx) => {
                // Tier 6b (Option A): Transition contaminated non-terminal descendants to terminal
                // `Blocked` (strictly ZERO fabricated `review_actions` on descendants; preserve
                // immutable historical commit/attempt provenance!).
                for (const impacted of tasksToBlock) {
                  await hookTx.query(
                    "UPDATE tasks SET current_state = 'Blocked', updated_at = NOW() WHERE id = $1",
                    [impacted.taskId]
                  );
                  await hookTx.query(
                    "UPDATE task_runs SET status = 'blocked', finished_at = COALESCE(finished_at, NOW()), updated_at = NOW() WHERE task_id = $1 AND status NOT IN ('completed', 'blocked')",
                    [impacted.taskId]
                  );
                  if (impacted.currentState === "Ready" && impacted.latestAttemptId !== null) {
                    await hookTx.query(
                      "UPDATE task_attempts SET state = 'Blocked', finished_at = COALESCE(finished_at, NOW()), updated_at = NOW() WHERE id = $1 AND task_id = $2",
                      [impacted.latestAttemptId, impacted.taskId]
                    );
                  }
                }

                // Tier 7: Lock potentially conflicting active/recovery_blocked leases in deterministic ID order.
                // Throwing here atomically rolls back ALL uncommitted Tier 6 writes (review_actions + task_attempts + cascade Blocked updates).
                const holdingLeasesRes =
                  leaseCheckedTaskIds.length === 1
                    ? await hookTx.query<{
                        readonly id: string;
                        readonly resource_type: string;
                        readonly slot_id: string;
                        readonly status: string;
                        readonly task_id: string | null;
                      }>(
                        `
                        SELECT id, resource_type, slot_id, status, task_id
                        FROM resource_leases
                        WHERE project_id = $1
                          AND status IN ('active', 'recovery_blocked')
                          AND (
                            task_id = $2
                            OR (resource_type = 'feature_branch' AND resource_key = $3)
                          )
                        ORDER BY id ASC
                        FOR SHARE
                        `,
                        [task.projectId, task.id, featureBranchLeaseKey]
                      )
                    : await hookTx.query<{
                        readonly id: string;
                        readonly resource_type: string;
                        readonly slot_id: string;
                        readonly status: string;
                        readonly task_id: string | null;
                      }>(
                        `
                        SELECT id, resource_type, slot_id, status, task_id
                        FROM resource_leases
                        WHERE project_id = $1
                          AND status IN ('active', 'recovery_blocked')
                          AND (
                            task_id = ANY($2::uuid[])
                            OR (resource_type = 'feature_branch' AND resource_key = $3)
                          )
                        ORDER BY id ASC
                        FOR SHARE
                        `,
                        [task.projectId, leaseCheckedTaskIds, featureBranchLeaseKey]
                      );

                if (holdingLeasesRes.rows.length > 0) {
                  const summary = holdingLeasesRes.rows
                    .map((l) => `${l.resource_type}:${l.slot_id}:${l.status}(${l.id})`)
                    .join(", ");
                  throw new WorkflowError(
                    "WF_ACTIVE_LEASE_CONFLICT",
                    `Cannot persist rejectTaskForRework for task "${task.id}" while active or recovery-blocked leases exist [${summary}]; rolling back uncommitted rework review, attempt, and cascade writes.`,
                    {
                      projectId: task.projectId,
                      featureRecordId: task.featureRecordId,
                      specRevisionId: task.specRevisionId,
                      taskId: task.id,
                      attemptId: reviewedAttempt.id,
                      blockingLeaseIds: holdingLeasesRes.rows.map((l) => l.id),
                      contaminatedTaskIds: impactPreview.contaminatedTaskIds,
                      impactFingerprint: impactPreview.impactFingerprint
                    }
                  );
                }
              }
            },
            tx
          );

          // Tier 9: Append `task.invalidated_by_upstream_rework` audit events for every invalidated
          // contaminated descendant strictly AFTER Tier 7 passes (zero fabricated review_actions!).
          const invalidatedTasks: CascadeInvalidatedTaskResult[] = [];
          for (const impacted of tasksToBlock) {
            const invAudit = await this.#repos.telemetryLeases.appendAuditEvent(
              {
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: impacted.taskId,
                attemptId: impacted.latestAttemptId,
                reviewActionId: reworkResult.reviewAction.id,
                eventType: "task.invalidated_by_upstream_rework",
                actor,
                payload: {
                  option: "P4-DEC-003-Option-A",
                  source_task_id: task.id,
                  source_task_key: task.taskKey,
                  source_reviewed_attempt_id: reviewedAttempt.id,
                  source_review_action_id: reworkResult.reviewAction.id,
                  rejected_commit_sha: impactPreview.rejectedCommitSha,
                  invalidated_attempt_id: impacted.latestAttemptId,
                  invalidated_attempt_ids: impacted.contaminatedAttemptIds,
                  invalidated_commit_sha: impacted.latestCommitSha,
                  contamination_reasons: impacted.reasons,
                  impact_fingerprint: impactPreview.impactFingerprint,
                  previous_state: impacted.currentState,
                  to_state: "Blocked"
                }
              },
              tx
            );
            invalidatedTasks.push({
              taskId: impacted.taskId,
              taskKey: impacted.taskKey,
              previousState: impacted.currentState,
              newState: "Blocked",
              invalidatedAttemptId: impacted.latestAttemptId,
              invalidatedCommitSha: impacted.latestCommitSha,
              contaminationReasons: impacted.reasons,
              auditEventId: invAudit.id
            });
          }

          const updatedTask = await this.#repos.tasks.getTaskById(task.id, tx);
          if (updatedTask === undefined) {
            throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${task.id}" not found.`, {
              taskId: task.id
            });
          }

          return {
            ...reworkResult,
            task: updatedTask,
            idempotentReplay: false,
            impactFingerprint: impactPreview.impactFingerprint,
            impactPreview,
            cascadeApplied: invalidatedTasks.length > 0,
            invalidatedTasks
          };
        },
        { operation: "rejectTaskForRework", retryOnLockFailure: true }
      );
    } catch (error) {
      mapDuplicateConflict(error, "rejectTaskForRework");
    }
  }

  /**
   * Human Review -> Blocked (explicit human block decision).
   * Enforces exact idempotent replay (`idempotentReplay: true`) and fails closed with
   * `WF_REVIEW_CONFLICTING_DECISION` on conflicting payload reuse of `reviewIdempotencyKey`.
   */
  public async blockTaskInHumanReview(
    input: BlockTaskInHumanReviewInput
  ): Promise<HumanReviewDecisionResult> {
    const actor = assertHumanReviewActor(input.actor);
    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new WorkflowError(
        "WF_BLOCK_REASON_REQUIRED",
        "Explicitly blocking a task in Human Review requires a non-empty reason.",
        { taskId: input.taskId, attemptId: input.attemptId, fromState: "Human Review", toState: "Blocked" }
      );
    }

    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          const approval = await this.assertSpecRevisionApproved(
            input.expectedSpecRevisionId,
            input.expectedSpecRevision,
            input.expectedSnapshotHash,
            tx,
            input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : undefined
          );

          const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
          if (
            task.projectId !== approval.projectId ||
            task.featureRecordId !== approval.featureRecordId
          ) {
            throw new WorkflowError(
              "WF_SPEC_FEATURE_MISMATCH",
              `Task "${task.id}" belongs to feature "${task.featureRecordId}", not approved revision's feature "${approval.featureRecordId}".`,
              { taskId: task.id, specRevisionId: input.expectedSpecRevisionId }
            );
          }

          // Tier 6a: Exact review idempotency replay check BEFORE mutating state.
          const existingReviewRes = await tx.query<{
            readonly id: string;
            readonly project_id: string;
            readonly feature_record_id: string;
            readonly spec_revision_id: string;
            readonly spec_revision: string;
            readonly task_id: string;
            readonly attempt_id: string;
            readonly actor: string;
            readonly decision: string;
            readonly human_feedback: string | null;
            readonly idempotency_key: string;
            readonly created_at: Date | string;
          }>(
            `
            SELECT id, project_id, feature_record_id, spec_revision_id, spec_revision,
                   task_id, attempt_id, actor, decision, human_feedback, idempotency_key, created_at
            FROM review_actions
            WHERE idempotency_key = $1
            FOR SHARE
            `,
            [input.reviewIdempotencyKey]
          );
          const rawExistingReview = existingReviewRes.rows[0];
          const existingReview =
            rawExistingReview !== undefined &&
            typeof rawExistingReview.decision === "string" &&
            typeof rawExistingReview.idempotency_key === "string"
              ? rawExistingReview
              : undefined;
          if (existingReview !== undefined) {
            const exactReplay =
              existingReview.project_id === task.projectId &&
              existingReview.feature_record_id === task.featureRecordId &&
              existingReview.spec_revision_id === task.specRevisionId &&
              existingReview.spec_revision === input.expectedSpecRevision &&
              existingReview.task_id === task.id &&
              existingReview.attempt_id === input.attemptId &&
              existingReview.actor === actor &&
              existingReview.decision === "block" &&
              (existingReview.human_feedback?.trim() ?? "") === reason;

            if (!exactReplay) {
              throw new WorkflowError(
                "WF_REVIEW_CONFLICTING_DECISION",
                `Review idempotency key "${input.reviewIdempotencyKey}" already belongs to a different review decision.`,
                {
                  taskId: task.id,
                  attemptId: input.attemptId,
                  idempotencyKey: input.reviewIdempotencyKey
                }
              );
            }

            const feature = await this.#repos.projects.getFeatureById(task.featureRecordId, tx);
            const replayedAttempt = await this.#repos.tasks.getAttemptById(input.attemptId, tx);
            if (feature === undefined || replayedAttempt === undefined) {
              throw new WorkflowError(
                "WF_ENTITY_NOT_FOUND",
                `Unable to reload feature or attempt "${input.attemptId}" for idempotent block replay.`,
                { taskId: task.id, attemptId: input.attemptId }
              );
            }

            const replayedReviewAction = {
              id: existingReview.id,
              projectId: existingReview.project_id,
              featureRecordId: existingReview.feature_record_id,
              specRevisionId: existingReview.spec_revision_id,
              specRevision: existingReview.spec_revision,
              taskId: existingReview.task_id,
              attemptId: existingReview.attempt_id,
              actor: existingReview.actor,
              decision: "block" as const,
              humanFeedback: existingReview.human_feedback,
              idempotencyKey: existingReview.idempotency_key,
              createdAt:
                existingReview.created_at instanceof Date
                  ? existingReview.created_at.toISOString()
                  : String(existingReview.created_at)
            };

            return {
              task,
              attempt: replayedAttempt,
              reviewAction: replayedReviewAction,
              auditEvent: {
                id: `replay:${replayedReviewAction.id}`,
                projectId: task.projectId,
                featureRecordId: task.featureRecordId,
                specRevisionId: task.specRevisionId,
                taskId: task.id,
                attemptId: replayedAttempt.id,
                reviewActionId: replayedReviewAction.id,
                eventType: "task.transition.blocked_by_human",
                actor,
                payload: { idempotent_replay: true },
                createdAt: replayedReviewAction.createdAt
              },
              dependencyEligibility: evaluateDependencyReleaseEligibility(
                task,
                assertValidReviewGateMode(feature.reviewGateMode)
              ),
              idempotentReplay: true
            };
          }

          assertTransitionAllowed(task.currentState, "Blocked", {
            taskId: task.id,
            attemptId: input.attemptId
          });
          if (task.currentState !== "Human Review") {
            throw new WorkflowError(
              "WF_STALE_STATE",
              `Human Review block requires task in state "Human Review" (found "${task.currentState}").`,
              { taskId: task.id, attemptId: input.attemptId, fromState: task.currentState, toState: "Blocked" }
            );
          }

          const attempt = await this.#assertLatestAttemptInState(
            task.id,
            input.attemptId,
            "Human Review",
            tx
          );

          const feature = await this.#repos.projects.getFeatureById(task.featureRecordId, tx);
          if (feature === undefined) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Feature "${task.featureRecordId}" not found.`,
              { taskId: task.id }
            );
          }

          const reviewAction = await this.#repos.tasks.recordReviewAction(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              specRevision: input.expectedSpecRevision,
              taskId: task.id,
              attemptId: attempt.id,
              actor,
              decision: "block",
              humanFeedback: reason,
              idempotencyKey: input.reviewIdempotencyKey
            },
            tx
          );

          const updated = await this.#updateTaskAndAttemptStates(
            {
              taskId: task.id,
              attemptId: attempt.id,
              taskRunId: attempt.taskRunId,
              nextTaskState: "Blocked",
              nextRunStatus: "blocked",
              markFinished: true
            },
            tx
          );

          const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: task.projectId,
              featureRecordId: task.featureRecordId,
              specRevisionId: task.specRevisionId,
              taskId: task.id,
              attemptId: attempt.id,
              reviewActionId: reviewAction.id,
              eventType: "task.transition.blocked_by_human",
              actor,
              payload: {
                from_state: "Human Review",
                to_state: "Blocked",
                spec_revision: input.expectedSpecRevision,
                review_action_id: reviewAction.id,
                reason
              }
            },
            tx
          );

          const dependencyEligibility = evaluateDependencyReleaseEligibility(
            updated.task,
            assertValidReviewGateMode(feature.reviewGateMode)
          );

          return {
            ...updated,
            reviewAction,
            auditEvent,
            dependencyEligibility,
            idempotentReplay: false
          };
        },
        { operation: "blockTaskInHumanReview", retryOnLockFailure: true }
      );
    } catch (error) {
      mapDuplicateConflict(error, "blockTaskInHumanReview");
    }
  }

  /**
   * Checks persisted spec approval, tasks, and explicit human review_actions to determine
   * whether a feature is eligible for completion/release without ever treating Static Check
   * PASS alone as feature/release approval.
   *
   * Model A + F05 Snapshot Consistency (P4-T02):
   * - When no explicit `executor` is supplied, executes all 4 reads inside a single
   *   `REPEATABLE READ READ ONLY` snapshot transaction (`withReadOnlySnapshotTransaction`)
   *   when supported by the database, guaranteeing consistent point-in-time reads with zero writes.
   * - When an explicit `executor` IS supplied (e.g., an already-locked mutation boundary),
   *   reuses that executor directly without opening a nested transaction.
   */
  public async checkFeatureCompletionEligibility(
    options: CheckFeatureCompletionOptions,
    executor?: SqlExecutor
  ): Promise<FeatureCompletionEligibility> {
    assertImmutableRevisionValue(options.expectedSpecRevision, options.specRevisionId);

    const evaluate = async (readExecutor: SqlExecutor): Promise<FeatureCompletionEligibility> => {
      const feature = await this.#repos.projects.getFeatureById(
        options.featureRecordId,
        readExecutor
      );
      if (feature === undefined) {
        throw new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Feature "${options.featureRecordId}" not found.`
        );
      }

      if (
        options.expectedProjectId !== undefined &&
        feature.projectId !== options.expectedProjectId
      ) {
        throw new WorkflowError(
          "WF_SPEC_FEATURE_MISMATCH",
          `Feature "${feature.id}" belongs to project "${feature.projectId}", not expected project "${options.expectedProjectId}".`,
          {
            projectId: options.expectedProjectId,
            featureRecordId: feature.id,
            specRevisionId: options.specRevisionId
          }
        );
      }

      const rawSpecApproval = await this.#repos.specRevisions.getApprovedSpecRevision(
        options.specRevisionId,
        readExecutor
      );
      const approvalBelongsToFeature =
        rawSpecApproval !== undefined &&
        rawSpecApproval.projectId === feature.projectId &&
        rawSpecApproval.featureRecordId === feature.id;
      const isActiveRevision =
        feature.activeSpecRevisionId !== null &&
        feature.activeSpecRevisionId === options.specRevisionId;
      const isSuperseded =
        feature.activeSpecRevisionId !== null &&
        feature.activeSpecRevisionId !== options.specRevisionId;
      const isUnactivatedApproval =
        feature.activeSpecRevisionId === null && approvalBelongsToFeature;
      const specApproval =
        isActiveRevision && approvalBelongsToFeature ? rawSpecApproval : undefined;
      const rawTasks = await this.#repos.tasks.listTasksBySpecRevision(
        options.specRevisionId,
        readExecutor
      );
      const foreignTask = rawTasks.find(
        (task) => task.projectId !== feature.projectId || task.featureRecordId !== feature.id
      );
      if (foreignTask !== undefined) {
        throw new WorkflowError(
          "WF_SPEC_FEATURE_MISMATCH",
          `Task "${foreignTask.id}" on spec revision "${options.specRevisionId}" belongs to project/feature (${foreignTask.projectId}/${foreignTask.featureRecordId}), not (${feature.projectId}/${feature.id}).`,
          {
            projectId: feature.projectId,
            featureRecordId: feature.id,
            specRevisionId: options.specRevisionId,
            taskId: foreignTask.id
          }
        );
      }
      const tasks = rawTasks;

      const approvedTaskRows = await readExecutor.query<{ task_id: string }>(
        `
        SELECT DISTINCT task_id
        FROM review_actions
        WHERE feature_record_id = $1
          AND spec_revision_id = $2
          AND decision = 'approve'
        `,
        [options.featureRecordId, options.specRevisionId]
      );

      const humanApprovedTaskIds = new Set(approvedTaskRows.rows.map((row) => row.task_id));

      const eligibility = evaluateFeatureCompletionEligibility({
        featureRecordId: options.featureRecordId,
        specRevisionId: options.specRevisionId,
        specRevision: options.expectedSpecRevision,
        snapshotHash: options.expectedSnapshotHash,
        reviewGateMode: assertValidReviewGateMode(feature.reviewGateMode),
        specApproval,
        tasks,
        humanApprovedTaskIds
      });

      if (isSuperseded) {
        return {
          ...eligibility,
          specApproved: false,
          eligibleForCompletion: false,
          eligibleForRelease: false,
          blockingReasons: [
            `Spec revision "${options.expectedSpecRevision}" (${options.specRevisionId}) has been superseded by active revision "${feature.activeSpecRevisionId}".`,
            ...eligibility.blockingReasons
          ]
        };
      }

      if (isUnactivatedApproval) {
        const approvalMatchesExpectedSnapshot =
          rawSpecApproval.specRevisionId === options.specRevisionId &&
          rawSpecApproval.specRevision === options.expectedSpecRevision &&
          rawSpecApproval.snapshotHash === options.expectedSnapshotHash;
        const remainingReasons = approvalMatchesExpectedSnapshot
          ? eligibility.blockingReasons.filter(
              (reason) => !reason.includes("has no matching human approval record.")
            )
          : eligibility.blockingReasons;
        return {
          ...eligibility,
          specApproved: false,
          eligibleForCompletion: false,
          eligibleForRelease: false,
          blockingReasons: [
            `Feature "${feature.featureId}" (${feature.id}) has no active approved spec revision (activeSpecRevisionId is null); approved spec revision "${options.expectedSpecRevision}" (${options.specRevisionId}) is not active.`,
            ...remainingReasons
          ]
        };
      }

      return eligibility;
    };

    if (executor !== undefined) {
      return evaluate(executor);
    }

    return runReadOnlySnapshotOrFallback(this.#db, evaluate, {
      operation: "checkFeatureCompletionEligibility"
    });
  }
}
