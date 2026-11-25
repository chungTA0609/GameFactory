import { randomUUID } from "node:crypto";
import type { RuntimeTaskHandler, TaskComplexity, TaskKind } from "@game-factory/contracts";
import { RepositoryError } from "./errors.js";
import type {
  AttemptKind,
  AuditEventRecord,
  CreateTaskAttemptInput,
  CreateTaskRunInput,
  RecordReviewActionInput,
  RecordReworkReviewAndAttemptInput,
  ReviewActionRecord,
  ReviewDecision,
  ReworkPersistenceResult,
  SqlExecutor,
  StaticCheckStatus,
  TaskAttemptRecord,
  TaskDependencyRecord,
  TaskRecord,
  TaskRunRecord,
  TaskRunStatus,
  TaskState,
  TransactionalDatabase
} from "./types.js";

const FORBIDDEN_AI_ACTORS = new Set([
  "ai",
  "llm",
  "bot",
  "agent",
  "codex",
  "antigravity",
  "system",
  "auto"
]);

interface TaskRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly task_key: string;
  readonly title: string | null;
  readonly kind: TaskKind;
  readonly complexity: TaskComplexity;
  readonly handler: RuntimeTaskHandler;
  readonly scope_json: readonly string[];
  readonly acceptance_json: readonly string[];
  readonly outputs_json: readonly string[] | null;
  readonly max_tokens: number;
  readonly max_turns: number;
  readonly compile_retries: number;
  readonly priority: number;
  readonly is_milestone: boolean;
  readonly is_end_of_feature: boolean;
  readonly requires_human_review: boolean;
  readonly current_state: TaskState;
  readonly static_check_status: StaticCheckStatus | null;
  readonly latest_commit_sha: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface TaskDependencyRow {
  readonly spec_revision_id: string;
  readonly task_id: string;
  readonly depends_on_task_id: string;
  readonly created_at: Date | string;
}

interface TaskRunRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly task_id: string;
  readonly run_number: number;
  readonly idempotency_key: string;
  readonly status: TaskRunStatus;
  readonly before_task_ref: string | null;
  readonly commit_sha: string | null;
  readonly started_at: Date | string | null;
  readonly finished_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface TaskAttemptRow {
  readonly id: string;
  readonly task_run_id: string;
  readonly task_id: string;
  readonly spec_revision_id: string;
  readonly attempt_number: number;
  readonly attempt_kind: AttemptKind;
  readonly state: TaskState;
  readonly idempotency_key: string;
  readonly human_feedback: string | null;
  readonly source_review_action_id: string | null;
  readonly error_slice: string | null;
  readonly before_task_ref: string | null;
  readonly commit_sha: string | null;
  readonly started_at: Date | string | null;
  readonly finished_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface ReviewActionRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly spec_revision: string;
  readonly task_id: string;
  readonly attempt_id: string;
  readonly actor: string;
  readonly decision: ReviewDecision;
  readonly human_feedback: string | null;
  readonly idempotency_key: string;
  readonly created_at: Date | string;
}

interface AuditEventRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string | null;
  readonly spec_revision_id: string | null;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly review_action_id: string | null;
  readonly event_type: string;
  readonly actor: string;
  readonly payload_json: Readonly<Record<string, unknown>>;
  readonly created_at: Date | string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toNullableIsoString(value: Date | string | null): string | null {
  return value === null ? null : toIsoString(value);
}

function mapTaskRow(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    taskKey: row.task_key,
    title: row.title,
    kind: row.kind,
    complexity: row.complexity,
    handler: row.handler,
    scope: row.scope_json,
    acceptance: row.acceptance_json,
    outputs: row.outputs_json,
    maxTokens: row.max_tokens,
    maxTurns: row.max_turns,
    compileRetries: row.compile_retries,
    priority: row.priority,
    isMilestone: row.is_milestone,
    isEndOfFeature: row.is_end_of_feature,
    requiresHumanReview: row.requires_human_review,
    currentState: row.current_state,
    staticCheckStatus: row.static_check_status,
    latestCommitSha: row.latest_commit_sha,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

function mapTaskRunRow(row: TaskRunRow): TaskRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    taskId: row.task_id,
    runNumber: row.run_number,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    beforeTaskRef: row.before_task_ref,
    commitSha: row.commit_sha,
    startedAt: toNullableIsoString(row.started_at),
    finishedAt: toNullableIsoString(row.finished_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

function mapTaskAttemptRow(row: TaskAttemptRow): TaskAttemptRecord {
  return {
    id: row.id,
    taskRunId: row.task_run_id,
    taskId: row.task_id,
    specRevisionId: row.spec_revision_id,
    attemptNumber: row.attempt_number,
    attemptKind: row.attempt_kind,
    state: row.state,
    idempotencyKey: row.idempotency_key,
    humanFeedback: row.human_feedback,
    sourceReviewActionId: row.source_review_action_id,
    errorSlice: row.error_slice,
    beforeTaskRef: row.before_task_ref,
    commitSha: row.commit_sha,
    startedAt: toNullableIsoString(row.started_at),
    finishedAt: toNullableIsoString(row.finished_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

function mapReviewActionRow(row: ReviewActionRow): ReviewActionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    specRevision: row.spec_revision,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    actor: row.actor,
    decision: row.decision,
    humanFeedback: row.human_feedback,
    idempotencyKey: row.idempotency_key,
    createdAt: toIsoString(row.created_at)
  };
}

function mapAuditEventRow(row: AuditEventRow): AuditEventRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    reviewActionId: row.review_action_id,
    eventType: row.event_type,
    actor: row.actor,
    payload: row.payload_json,
    createdAt: toIsoString(row.created_at)
  };
}

function assertHumanActor(actor: string): string {
  const trimmed = actor.trim();
  if (trimmed.length === 0 || FORBIDDEN_AI_ACTORS.has(trimmed.toLowerCase())) {
    throw new RepositoryError(
      "DB_INVALID_INPUT",
      `Actor "${actor}" is not permitted for human review actions (ADR-11).`
    );
  }
  return trimmed;
}

export class TaskPersistenceRepository {
  readonly #db: TransactionalDatabase;

  public constructor(db: TransactionalDatabase) {
    this.#db = db;
  }

  #runInTx<T>(
    executor: SqlExecutor | undefined,
    fn: (tx: SqlExecutor) => Promise<T>
  ): Promise<T> {
    return executor !== undefined ? fn(executor) : this.#db.withTransaction(fn);
  }

  public async getTaskById(
    taskId: string,
    executor: SqlExecutor = this.#db
  ): Promise<TaskRecord | undefined> {
    const result = await executor.query<TaskRow>("SELECT * FROM tasks WHERE id = $1", [taskId]);
    return result.rows[0] !== undefined ? mapTaskRow(result.rows[0]) : undefined;
  }

  public async listTasksBySpecRevision(
    specRevisionId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly TaskRecord[]> {
    const result = await executor.query<TaskRow>(
      "SELECT * FROM tasks WHERE spec_revision_id = $1 ORDER BY priority ASC, task_key ASC",
      [specRevisionId]
    );
    return result.rows.map(mapTaskRow);
  }

  public async listDependenciesBySpecRevision(
    specRevisionId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly TaskDependencyRecord[]> {
    const result = await executor.query<TaskDependencyRow>(
      "SELECT * FROM task_dependencies WHERE spec_revision_id = $1",
      [specRevisionId]
    );
    return result.rows.map((row) => ({
      specRevisionId: row.spec_revision_id,
      taskId: row.task_id,
      dependsOnTaskId: row.depends_on_task_id,
      createdAt: toIsoString(row.created_at)
    }));
  }

  public async createTaskRun(
    input: CreateTaskRunInput,
    executor?: SqlExecutor
  ): Promise<TaskRunRecord> {
    const runId = input.id ?? randomUUID();

    return this.#runInTx(executor, async (tx) => {
      // Lock the parent task row to serialize run_number allocation cleanly unless already locked at T5.
      if (input.taskAlreadyLockedInTx !== true) {
        const taskCheck = await tx.query<{ id: string }>(
          "SELECT id FROM tasks WHERE id = $1 FOR UPDATE",
          [input.taskId]
        );
        if (taskCheck.rows[0] === undefined) {
          throw new RepositoryError("DB_NOT_FOUND", `Task "${input.taskId}" not found.`);
        }
      }

      const nextNumResult = await tx.query<{ next_num: number }>(
        "SELECT COALESCE(MAX(run_number), 0) + 1 AS next_num FROM task_runs WHERE task_id = $1",
        [input.taskId]
      );
      const runNumber = Number(nextNumResult.rows[0]?.next_num ?? 1);

      const inserted = await tx.query<TaskRunRow>(
        `
        INSERT INTO task_runs (
          id, project_id, feature_record_id, spec_revision_id, task_id,
          run_number, idempotency_key, status, before_task_ref
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *
        `,
        [
          runId,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.taskId,
          runNumber,
          input.idempotencyKey,
          input.status ?? "created",
          input.beforeTaskRef ?? null
        ]
      );

      const row = inserted.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to create task run.");
      }
      return mapTaskRunRow(row);
    });
  }

  public async createTaskAttempt(
    input: CreateTaskAttemptInput,
    executor?: SqlExecutor
  ): Promise<TaskAttemptRecord> {
    const attemptId = input.id ?? randomUUID();
    const normalizedErrorSlice =
      input.errorSlice !== undefined && input.errorSlice !== null && input.errorSlice.trim().length > 0
        ? input.errorSlice
        : null;

    if (input.attemptKind !== "compile_retry" && normalizedErrorSlice !== null) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        `errorSlice can only be seeded when creating a "compile_retry" attempt (received attemptKind="${input.attemptKind}").`
      );
    }

    return this.#runInTx(executor, async (tx) => {
      if (input.taskAlreadyLockedInTx !== true) {
        const taskCheck = await tx.query<{ id: string }>(
          "SELECT id FROM tasks WHERE id = $1 FOR UPDATE",
          [input.taskId]
        );
        if (taskCheck.rows[0] === undefined) {
          throw new RepositoryError("DB_NOT_FOUND", `Task "${input.taskId}" not found.`);
        }
      }

      const nextNumResult = await tx.query<{ next_num: number }>(
        "SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_num FROM task_attempts WHERE task_id = $1",
        [input.taskId]
      );
      const attemptNumber = Number(nextNumResult.rows[0]?.next_num ?? 1);

      const inserted = await tx.query<TaskAttemptRow>(
        `
        INSERT INTO task_attempts (
          id, task_run_id, task_id, spec_revision_id, attempt_number,
          attempt_kind, state, idempotency_key, human_feedback,
          source_review_action_id, error_slice, before_task_ref
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *
        `,
        [
          attemptId,
          input.taskRunId,
          input.taskId,
          input.specRevisionId,
          attemptNumber,
          input.attemptKind,
          input.state,
          input.idempotencyKey,
          input.humanFeedback ?? null,
          input.sourceReviewActionId ?? null,
          normalizedErrorSlice,
          input.beforeTaskRef ?? null
        ]
      );

      const row = inserted.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to create task attempt.");
      }
      return mapTaskAttemptRow(row);
    });
  }

  public async getAttemptById(
    attemptId: string,
    executor: SqlExecutor = this.#db
  ): Promise<TaskAttemptRecord | undefined> {
    const result = await executor.query<TaskAttemptRow>(
      "SELECT * FROM task_attempts WHERE id = $1",
      [attemptId]
    );
    return result.rows[0] !== undefined ? mapTaskAttemptRow(result.rows[0]) : undefined;
  }

  public async listAttemptsByTask(
    taskId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly TaskAttemptRecord[]> {
    const result = await executor.query<TaskAttemptRow>(
      "SELECT * FROM task_attempts WHERE task_id = $1 ORDER BY attempt_number ASC",
      [taskId]
    );
    return result.rows.map(mapTaskAttemptRow);
  }

  public async listAttemptsByFeature(
    projectId: string,
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly TaskAttemptRecord[]> {
    const result = await executor.query<TaskAttemptRow>(
      `
      SELECT ta.*
      FROM task_attempts ta
      JOIN tasks t ON t.id = ta.task_id
      WHERE t.project_id = $1 AND t.feature_record_id = $2
      ORDER BY ta.created_at ASC, ta.attempt_number ASC
      `,
      [projectId, featureRecordId]
    );
    return result.rows.map(mapTaskAttemptRow);
  }

  public async listAttemptsByProject(
    projectId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly TaskAttemptRecord[]> {
    const result = await executor.query<TaskAttemptRow>(
      `
      SELECT ta.*
      FROM task_attempts ta
      JOIN tasks t ON t.id = ta.task_id
      WHERE t.project_id = $1
      ORDER BY ta.created_at ASC, ta.attempt_number ASC
      `,
      [projectId]
    );
    return result.rows.map(mapTaskAttemptRow);
  }

  public async getLatestAttemptForTask(
    taskId: string,
    executor: SqlExecutor = this.#db
  ): Promise<TaskAttemptRecord | undefined> {
    const result = await executor.query<TaskAttemptRow>(
      "SELECT * FROM task_attempts WHERE task_id = $1 ORDER BY attempt_number DESC LIMIT 1",
      [taskId]
    );
    return result.rows[0] !== undefined ? mapTaskAttemptRow(result.rows[0]) : undefined;
  }

  /**
   * Append-only persistence for review_actions + corresponding audit_events entry.
   * Does not overwrite prior review actions.
   */
  public async recordReviewAction(
    input: RecordReviewActionInput,
    executor?: SqlExecutor
  ): Promise<ReviewActionRecord> {
    const actor = assertHumanActor(input.actor);
    const feedback = input.humanFeedback?.trim() ?? null;
    if (input.decision === "rework" && (feedback === null || feedback.length === 0)) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        'Decision "rework" requires non-empty human_feedback (review_note).'
      );
    }

    const reviewActionId = input.id ?? randomUUID();

    return this.#runInTx(executor, async (tx) => {
      const inserted = await tx.query<ReviewActionRow>(
        `
        INSERT INTO review_actions (
          id, project_id, feature_record_id, spec_revision_id, spec_revision,
          task_id, attempt_id, actor, decision, human_feedback, idempotency_key
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *
        `,
        [
          reviewActionId,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.specRevision,
          input.taskId,
          input.attemptId,
          actor,
          input.decision,
          feedback,
          input.idempotencyKey
        ]
      );

      const reviewRow = inserted.rows[0];
      if (reviewRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist review action.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id,
          task_id, attempt_id, review_action_id, event_type, actor, payload_json
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.taskId,
          input.attemptId,
          reviewActionId,
          `review.${input.decision}`,
          actor,
          JSON.stringify({
            spec_revision: input.specRevision,
            decision: input.decision,
            has_human_feedback: feedback !== null && feedback.length > 0
          })
        ]
      );

      return mapReviewActionRow(reviewRow);
    });
  }

  /**
   * Atomic Reject/Rework persistence boundary for FCT-P0-05 / FCT-P0-11 / FCT-P2-02:
   * Within ONE PostgreSQL transaction:
   * 1. Locks the task row and verifies the reviewed attempt belongs to the task/revision.
   * 2. Appends an immutable review_actions row preserving task_id, attempt_id, actor,
   *    spec_revision, timestamp, decision='rework', and canonical human_feedback.
   * 3. Creates a new rework task_attempts row carrying ONLY the latest human_feedback
   *    snapshot and source_review_action_id referencing the originating review action.
   * 4. Updates task/run persistence state as instructed by the caller and appends an
   *    immutable audit_events row without rewriting historical audit or review records.
   *
   * State-transition authorization rules belong to FCT-P0-05; this method enforces
   * relational integrity and transactional atomicity only.
   */
  public async recordReworkReviewAndCreateAttempt(
    input: RecordReworkReviewAndAttemptInput,
    executor?: SqlExecutor
  ): Promise<ReworkPersistenceResult> {
    const actor = assertHumanActor(input.actor);
    const feedback = input.humanFeedback.trim();
    if (feedback.length === 0) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        "Reject/Rework persistence requires non-empty human_feedback (review_note)."
      );
    }

    const reviewActionId = input.reviewActionId ?? randomUUID();
    const reworkAttemptId = input.reworkAttemptId ?? randomUUID();
    const auditEventId = randomUUID();
    const newAttemptState: TaskState = input.newAttemptState ?? "Ready";
    const nextTaskState: TaskState = input.nextTaskState ?? "Ready";
    const nextRunStatus: TaskRunStatus = input.nextRunStatus ?? "ready";

    return this.#runInTx(executor, async (tx) => {
      if (input.taskAlreadyLockedInTx !== true) {
        const taskLock = await tx.query<{ id: string; spec_revision_id: string }>(
          "SELECT id, spec_revision_id FROM tasks WHERE id = $1 FOR UPDATE",
          [input.taskId]
        );
        const lockedTask = taskLock.rows[0];
        if (lockedTask === undefined) {
          throw new RepositoryError("DB_NOT_FOUND", `Task "${input.taskId}" not found.`);
        }
        if (lockedTask.spec_revision_id !== input.specRevisionId) {
          throw new RepositoryError(
            "DB_INVALID_INPUT",
            `Task "${input.taskId}" does not belong to spec revision "${input.specRevisionId}".`
          );
        }
      }

      const reviewedAttemptCheck = await tx.query<{ id: string }>(
        `
        SELECT id FROM task_attempts
        WHERE id = $1 AND task_id = $2 AND spec_revision_id = $3
        `,
        [input.reviewedAttemptId, input.taskId, input.specRevisionId]
      );
      if (reviewedAttemptCheck.rows[0] === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Reviewed attempt "${input.reviewedAttemptId}" was not found for task "${input.taskId}" and revision "${input.specRevisionId}".`
        );
      }

      const reviewInsert = await tx.query<ReviewActionRow>(
        `
        INSERT INTO review_actions (
          id, project_id, feature_record_id, spec_revision_id, spec_revision,
          task_id, attempt_id, actor, decision, human_feedback, idempotency_key
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'rework', $9, $10)
        RETURNING *
        `,
        [
          reviewActionId,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.specRevision,
          input.taskId,
          input.reviewedAttemptId,
          actor,
          feedback,
          input.reviewIdempotencyKey
        ]
      );
      const reviewRow = reviewInsert.rows[0];
      if (reviewRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist rework review action.");
      }

      const nextNumResult = await tx.query<{ next_num: number }>(
        "SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_num FROM task_attempts WHERE task_id = $1",
        [input.taskId]
      );
      const attemptNumber = Number(nextNumResult.rows[0]?.next_num ?? 1);

      const attemptInsert = await tx.query<TaskAttemptRow>(
        `
        INSERT INTO task_attempts (
          id, task_run_id, task_id, spec_revision_id, attempt_number,
          attempt_kind, state, idempotency_key, human_feedback,
          source_review_action_id, before_task_ref
        )
        VALUES ($1, $2, $3, $4, $5, 'rework', $6, $7, $8, $9, $10)
        RETURNING *
        `,
        [
          reworkAttemptId,
          input.taskRunId,
          input.taskId,
          input.specRevisionId,
          attemptNumber,
          newAttemptState,
          input.attemptIdempotencyKey,
          feedback,
          reviewActionId,
          input.beforeTaskRef ?? null
        ]
      );
      const attemptRow = attemptInsert.rows[0];
      if (attemptRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to create rework task attempt.");
      }

      await tx.query(
        "UPDATE tasks SET current_state = $1, static_check_status = NULL, updated_at = NOW() WHERE id = $2",
        [nextTaskState, input.taskId]
      );

      await tx.query(
        "UPDATE task_runs SET status = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3",
        [nextRunStatus, input.taskRunId, input.taskId]
      );

      // Canonical Tier 6 -> Tier 7 -> Tier 9 boundary (P4-T02): run caller's Tier 7 lease
      // conflict check strictly AFTER Tier 6 writes and BEFORE Tier 9 audit_events INSERT.
      // Any thrown error rolls back all uncommitted Tier 6 writes atomically.
      if (input.beforeAuditHook !== undefined) {
        await input.beforeAuditHook(tx);
      }

      const auditInsert = await tx.query<AuditEventRow>(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id,
          task_id, attempt_id, review_action_id, event_type, actor, payload_json
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'review.rework_attempt_created', $8, $9::jsonb)
        RETURNING *
        `,
        [
          auditEventId,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.taskId,
          reworkAttemptId,
          reviewActionId,
          actor,
          JSON.stringify({
            spec_revision: input.specRevision,
            reviewed_attempt_id: input.reviewedAttemptId,
            rework_attempt_id: reworkAttemptId,
            rework_attempt_number: attemptNumber,
            source_review_action_id: reviewActionId,
            ...(input.auditPayloadExtra ?? {})
          })
        ]
      );
      const auditRow = auditInsert.rows[0];
      if (auditRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to append rework audit event.");
      }

      return {
        reviewAction: mapReviewActionRow(reviewRow),
        reworkAttempt: mapTaskAttemptRow(attemptRow),
        auditEvent: mapAuditEventRow(auditRow)
      };
    });
  }

  public async getReviewActionById(
    reviewActionId: string,
    executor: SqlExecutor = this.#db
  ): Promise<ReviewActionRecord | undefined> {
    const result = await executor.query<ReviewActionRow>(
      "SELECT * FROM review_actions WHERE id = $1",
      [reviewActionId]
    );
    return result.rows[0] !== undefined ? mapReviewActionRow(result.rows[0]) : undefined;
  }

  public async listReviewActionsByTask(
    taskId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ReviewActionRecord[]> {
    const result = await executor.query<ReviewActionRow>(
      "SELECT * FROM review_actions WHERE task_id = $1 ORDER BY created_at ASC",
      [taskId]
    );
    return result.rows.map(mapReviewActionRow);
  }

  public async listReviewActionsByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ReviewActionRecord[]> {
    const result = await executor.query<ReviewActionRow>(
      "SELECT * FROM review_actions WHERE feature_record_id = $1 ORDER BY created_at DESC",
      [featureRecordId]
    );
    return result.rows.map(mapReviewActionRow);
  }

  /**
   * Returns only the single latest review action for a task, ordered deterministically
   * by reviewed attempt_number DESC, created_at DESC, id DESC so callers can verify
   * that a rework attempt's source_review_action_id has not been superseded without
   * loading historical review threads.
   */
  public async getLatestReviewActionForTask(
    taskId: string,
    executor: SqlExecutor = this.#db
  ): Promise<ReviewActionRecord | undefined> {
    const result = await executor.query<ReviewActionRow>(
      `
      SELECT ra.*
      FROM review_actions ra
      JOIN task_attempts ta ON ta.id = ra.attempt_id
      WHERE ra.task_id = $1
      ORDER BY ta.attempt_number DESC, ra.created_at DESC, ra.id DESC
      LIMIT 1
      `,
      [taskId]
    );
    return result.rows[0] !== undefined ? mapReviewActionRow(result.rows[0]) : undefined;
  }
}
