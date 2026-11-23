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
  CheckFeatureCompletionOptions,
  CompleteStaticCheckPassInput,
  CompleteStaticCheckPassResult,
  EnterStaticCheckInput,
  FeatureCompletionEligibility,
  HumanReviewDecisionResult,
  MarkTaskReadyInput,
  MarkTaskReadyResult,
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

    const revision = await this.#repos.specRevisions.getSpecRevisionById(specRevisionId, executor);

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

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Canonical Tier 2 -> Tier 3 -> Tier 4a -> [Tier 4b] BEFORE Tier 5 tasks (P4-T02).
        await this.#lockGovernanceRowsForShare(
          input.expectedSpecRevisionId,
          tx,
          input.tier4bLockHook
        );

        const task = await this.#lockTask(input.taskId, input.expectedSpecRevisionId, tx);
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

        return { ...updated, auditEvent, dependencyEligibility };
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

  /** Human Review -> Completed (explicit human approval required) */
  public async approveTaskInHumanReview(
    input: ApproveTaskReviewInput
  ): Promise<HumanReviewDecisionResult> {
    const actor = assertHumanReviewActor(input.actor);

    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          const approval = await this.assertSpecRevisionApproved(
            input.expectedSpecRevisionId,
            input.expectedSpecRevision,
            input.expectedSnapshotHash,
            tx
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
          dependencyEligibility
        };
        },
        { operation: "approveTaskInHumanReview", retryOnLockFailure: true }
      );
    } catch (error) {
      mapDuplicateConflict(error, "approveTaskInHumanReview");
    }
  }

  /**
   * Human Review -> Ready (Reject / Rework):
   * Canonical lock order (Phase 4 Architecture v1.0 Section 12.2, P4-T02):
   *   `T2(S) -> T3(S) -> T4a(S) -> [T4b(S)] -> T5(U) -> T6[locks + exact replay + review_actions(I) + task_attempts(I) + updates] -> T7[resource_leases ORDER BY id ASC FOR SHARE] -> T9(I)`
   *
   * All Tier 6 writes execute strictly BEFORE Tier 7 lease conflict checks. If Tier 7 detects
   * any active or recovery_blocked lease on this task or feature branch, PostgreSQL rolls back
   * all uncommitted Tier 6 writes atomically. Never fabricates Human Review actions.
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

    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          // Tier 2 -> Tier 3 -> Tier 4a -> [Tier 4b]
          const approval = await this.assertSpecRevisionApproved(
            input.expectedSpecRevisionId,
            input.expectedSpecRevision,
            input.expectedSnapshotHash,
            tx,
            input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : undefined
          );

          // Tier 5: tasks FOR UPDATE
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

          // Tier 6a: Lock task_runs & task_attempts FOR UPDATE in deterministic ID order BEFORE Tier 7.
          await tx.query(
            "SELECT id FROM task_runs WHERE task_id = $1 ORDER BY id ASC FOR UPDATE",
            [task.id]
          );
          await tx.query(
            "SELECT id FROM task_attempts WHERE task_id = $1 ORDER BY id ASC FOR UPDATE",
            [task.id]
          );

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
          const existingReview = existingReviewRes.rows[0];
          if (existingReview !== undefined) {
            const exactReplay =
              existingReview.project_id === task.projectId &&
              existingReview.feature_record_id === task.featureRecordId &&
              existingReview.spec_revision_id === task.specRevisionId &&
              existingReview.spec_revision === input.expectedSpecRevision &&
              existingReview.task_id === task.id &&
              existingReview.attempt_id === input.reviewedAttemptId &&
              existingReview.actor === actor &&
              existingReview.decision === "rework" &&
              (existingReview.human_feedback ?? "") === feedback;

            if (!exactReplay) {
              throw new WorkflowError(
                "WF_DUPLICATE_IDEMPOTENCY_KEY",
                `Review idempotency key "${input.reviewIdempotencyKey}" already belongs to a different review decision.`,
                { taskId: task.id, attemptId: input.reviewedAttemptId }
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
                "WF_DUPLICATE_IDEMPOTENCY_KEY",
                `Review idempotency key "${input.reviewIdempotencyKey}" does not match attempt idempotency key "${input.attemptIdempotencyKey}".`,
                { taskId: task.id, attemptId: input.reviewedAttemptId }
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
                payload: { idempotent_replay: true },
                createdAt: replayedReview.createdAt
              },
              task,
              idempotentReplay: true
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

          const featureBranchLeaseKey = `${task.projectId}:${task.featureRecordId}`;

          // Tier 6b writes execute BEFORE Tier 7 lease conflict verification;
          // beforeAuditHook executes Tier 7 strictly AFTER Tier 6 writes and BEFORE Tier 9 audit_events.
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
              beforeAuditHook: async (hookTx) => {
                // Tier 7: Lock potentially conflicting active/recovery_blocked leases in deterministic ID order.
                // Throwing here atomically rolls back ALL uncommitted Tier 6 writes (review_actions + task_attempts + updates).
                const holdingLeasesRes = await hookTx.query<{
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
                );
                if (holdingLeasesRes.rows.length > 0) {
                  const summary = holdingLeasesRes.rows
                    .map((l) => `${l.resource_type}:${l.slot_id}:${l.status}(${l.id})`)
                    .join(", ");
                  throw new WorkflowError(
                    "WF_ACTIVE_LEASE_CONFLICT",
                    `Cannot persist rejectTaskForRework for task "${task.id}" while active or recovery-blocked leases exist [${summary}]; rolling back uncommitted rework review and attempt writes.`,
                    {
                      projectId: task.projectId,
                      featureRecordId: task.featureRecordId,
                      specRevisionId: task.specRevisionId,
                      taskId: task.id,
                      attemptId: reviewedAttempt.id,
                      blockingLeaseIds: holdingLeasesRes.rows.map((l) => l.id)
                    }
                  );
                }
              }
            },
            tx
          );

          const updatedTask = await this.#repos.tasks.getTaskById(task.id, tx);
          if (updatedTask === undefined) {
            throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Task "${task.id}" not found.`, {
              taskId: task.id
            });
          }

          return {
            ...reworkResult,
            task: updatedTask,
            idempotentReplay: false
          };
        },
        { operation: "rejectTaskForRework", retryOnLockFailure: true }
      );
    } catch (error) {
      mapDuplicateConflict(error, "rejectTaskForRework");
    }
  }

  /** Human Review -> Blocked (explicit human block decision) */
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
            tx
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
          dependencyEligibility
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
