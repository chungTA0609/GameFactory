import {
  DETERMINISTIC_HANDLERS,
  LLM_HANDLERS,
  validateTasksDocument,
  type TaskHandler
} from "@game-factory/contracts";
import {
  runPureDbTransaction,
  type FactoryRepositories,
  type LeaseResourceType,
  type TaskState,
  type TransactionalDatabase
} from "../repositories/index.js";
import { WorkflowError } from "../workflow/errors.js";
import { WorkflowEngine } from "../workflow/engine.js";
import { assertValidReviewGateMode } from "../workflow/state-machine.js";
import { evaluateDagSchedule } from "./dag-evaluator.js";
import { SchedulerError } from "./errors.js";
import {
  globalConcurrencyAdvisoryLockKey,
  ResourceLeaseManager,
  toLeaseClaimToken
} from "./leases.js";
import {
  DEFAULT_SLOT_RESOURCE_TYPE,
  MAX_ALLOWED_SLOTS,
  MVP_DEFAULT_CONCURRENCY,
  MVP_DEFAULT_SLOT_ID,
  type DagScheduleEvaluation,
  type PromoteEligibleTasksResult,
  type ScheduleCycleResult,
  type ScheduleFeatureInput,
  type SchedulerOptions,
  type StartClaimedTaskInput,
  type StartClaimedTaskResult
} from "./types.js";

const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000;
const ALL_KNOWN_TASK_HANDLERS: ReadonlySet<string> = new Set([
  ...DETERMINISTIC_HANDLERS,
  ...LLM_HANDLERS
]);

interface NormalizedHandlerFilter {
  readonly list: readonly TaskHandler[];
  readonly set: ReadonlySet<string>;
}

function isKnownTaskHandler(value: unknown): value is TaskHandler {
  return typeof value === "string" && ALL_KNOWN_TASK_HANDLERS.has(value);
}

function normalizeAllowedHandlers(
  allowedHandlers: readonly TaskHandler[] | undefined
): NormalizedHandlerFilter | undefined {
  if (allowedHandlers === undefined) {
    return undefined;
  }
  if (!Array.isArray(allowedHandlers) || allowedHandlers.length === 0) {
    throw new SchedulerError(
      "SCH_INVALID_INPUT",
      "allowedHandlers must be a non-empty array of valid task handlers when provided."
    );
  }
  const deduped: TaskHandler[] = [];
  const seen = new Set<string>();
  for (const raw of allowedHandlers as readonly unknown[]) {
    if (!isKnownTaskHandler(raw)) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `Invalid task handler ${JSON.stringify(raw)} in allowedHandlers filter.`
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      deduped.push(raw);
    }
  }
  return { list: deduped, set: seen };
}

function resolveSlotIds(options: SchedulerOptions): readonly string[] {
  const maxConcurrency = options.maxConcurrency ?? MVP_DEFAULT_CONCURRENCY;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > MAX_ALLOWED_SLOTS) {
    throw new SchedulerError(
      "SCH_INVALID_CONCURRENCY",
      `Scheduler maxConcurrency must be 1 (MVP working default) or 2 (ADR-07 max fixed slots); received ${String(maxConcurrency)}.`
    );
  }

  if (options.slotIds !== undefined) {
    if (options.slotIds.length !== maxConcurrency) {
      throw new SchedulerError(
        "SCH_INVALID_CONCURRENCY",
        `slotIds length (${options.slotIds.length}) must match maxConcurrency (${maxConcurrency}).`
      );
    }
    const unique = new Set(options.slotIds.map((id) => id.trim()).filter((id) => id.length > 0));
    if (unique.size !== maxConcurrency) {
      throw new SchedulerError(
        "SCH_INVALID_CONCURRENCY",
        "slotIds must contain distinct non-empty slot identifiers."
      );
    }
    return [...unique];
  }

  return maxConcurrency === 1 ? [MVP_DEFAULT_SLOT_ID] : [MVP_DEFAULT_SLOT_ID, "slot-2"];
}

/**
 * Deterministic, 0-LLM Control Plane DAG scheduler (FCT-P0-06).
 *
 * Reuses:
 * - FCT-P0-03 validateTasksDocument (runtime feature TASKS.json contract)
 * - FCT-P0-04 PostgreSQL repositories & transactions
 * - FCT-P0-05 WorkflowEngine & review_gate_mode eligibility predicates
 *
 * Never invokes an LLM, never writes task states outside P0-05 guards, and never
 * grants two active leases on the same Unity Editor/worktree slot.
 */
export class DagScheduler {
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;
  readonly #workflow: WorkflowEngine;
  readonly #leaseManager: ResourceLeaseManager;
  readonly #slotIds: readonly string[];
  readonly #globalMaxConcurrency: number;
  readonly #slotResourceType: LeaseResourceType;
  readonly #defaultLeaseTtlMs: number;

  public constructor(
    db: TransactionalDatabase,
    repos: FactoryRepositories,
    workflow: WorkflowEngine = new WorkflowEngine(db, repos),
    options: SchedulerOptions = {}
  ) {
    this.#db = db;
    this.#repos = repos;
    this.#workflow = workflow;
    this.#slotIds = resolveSlotIds(options);
    const resolvedGlobalMax = options.globalMaxConcurrency ?? MVP_DEFAULT_CONCURRENCY;
    if (!Number.isInteger(resolvedGlobalMax) || resolvedGlobalMax < 1) {
      throw new SchedulerError(
        "SCH_INVALID_CONCURRENCY",
        `Scheduler globalMaxConcurrency must be a positive integer (received ${String(resolvedGlobalMax)}).`
      );
    }
    this.#globalMaxConcurrency = resolvedGlobalMax;
    this.#leaseManager = new ResourceLeaseManager(db, repos, {
      defaultGlobalMaxConcurrency: this.#globalMaxConcurrency
    });
    this.#slotResourceType = options.slotResourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;

    const ttl = options.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    if (!Number.isInteger(ttl) || ttl <= 0) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        "defaultLeaseTtlMs must be a positive integer."
      );
    }
    this.#defaultLeaseTtlMs = ttl;
  }

  public get leases(): ResourceLeaseManager {
    return this.#leaseManager;
  }

  public get slotIds(): readonly string[] {
    return this.#slotIds;
  }

  public get defaultLeaseTtlMs(): number {
    return this.#defaultLeaseTtlMs;
  }

  async #loadAndValidateApprovedRevision(input: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly expectedSpecRevision: string;
    readonly expectedSnapshotHash: string;
    readonly allowedScopePrefixes?: readonly string[];
    readonly deniedScopePrefixes?: readonly string[];
  }): Promise<{
    readonly featureGitBranch: string;
    readonly reviewGateMode: "per_task" | "milestone_only";
    readonly validatedTaskKeyOrder: readonly string[];
  }> {
    const feature = await this.#repos.projects.getFeatureById(input.featureRecordId);
    if (feature === undefined || feature.projectId !== input.projectId) {
      throw new SchedulerError(
        "SCH_ENTITY_NOT_FOUND",
        `Feature "${input.featureRecordId}" not found under project "${input.projectId}".`,
        { projectId: input.projectId, featureRecordId: input.featureRecordId }
      );
    }

    const reviewGateMode = assertValidReviewGateMode(feature.reviewGateMode);

    // Mandatory human spec-revision approval gate via P0-05 (both per_task and milestone_only).
    await this.#workflow.assertSpecRevisionApproved(
      input.specRevisionId,
      input.expectedSpecRevision,
      input.expectedSnapshotHash,
      undefined,
      {
        expectedProjectId: input.projectId,
        expectedFeatureRecordId: input.featureRecordId
      }
    );

    const revision = await this.#repos.specRevisions.getSpecRevisionById(input.specRevisionId);
    if (revision === undefined || revision.featureRecordId !== input.featureRecordId) {
      throw new SchedulerError(
        "SCH_ENTITY_NOT_FOUND",
        `Spec revision "${input.specRevisionId}" not found for feature "${input.featureRecordId}".`,
        {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId
        }
      );
    }

    // Re-validate the approved runtime feature TASKS.json with P0-03 contracts (0 LLM).
    const contractResult = validateTasksDocument(revision.tasksDocument, {
      reviewGateMode,
      approvedSpecRevision: revision.specRevision,
      requireApprovedSpecRevision: true,
      ...(input.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: input.allowedScopePrefixes }
        : {}),
      ...(input.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: input.deniedScopePrefixes }
        : {})
    });

    if (!contractResult.ok) {
      const summary = contractResult.diagnostics
        .map((d) => `[${d.code}] ${d.path}: ${d.message}`)
        .join("; ");
      throw new SchedulerError(
        "SCH_TASKS_CONTRACT_INVALID",
        `Approved runtime TASKS.json failed P0-03 contract validation: ${summary}`,
        {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId
        }
      );
    }

    return {
      featureGitBranch: feature.gitBranch,
      reviewGateMode,
      validatedTaskKeyOrder: contractResult.value.topologicalOrder
    };
  }

  /**
   * Read-only evaluation of current persisted task states and dependency unlock status
   * for an approved feature spec revision. When `allowedHandlers` is supplied, filters
   * `promotableToReady` and `claimableReady` to matching handlers without hiding DAG state.
   */
  public async evaluateFeatureSchedule(
    input: Pick<
      ScheduleFeatureInput,
      | "projectId"
      | "featureRecordId"
      | "specRevisionId"
      | "expectedSpecRevision"
      | "expectedSnapshotHash"
      | "allowedScopePrefixes"
      | "deniedScopePrefixes"
      | "allowedHandlers"
    >
  ): Promise<DagScheduleEvaluation> {
    const handlerFilter = normalizeAllowedHandlers(input.allowedHandlers);
    const validated = await this.#loadAndValidateApprovedRevision(input);
    const tasks = await this.#repos.tasks.listTasksBySpecRevision(input.specRevisionId);
    const dependencies = await this.#repos.tasks.listDependenciesBySpecRevision(
      input.specRevisionId
    );

    const evaluation = evaluateDagSchedule({
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      reviewGateMode: validated.reviewGateMode,
      specApproved: true,
      tasks,
      dependencies,
      validatedTaskKeyOrder: validated.validatedTaskKeyOrder
    });

    if (handlerFilter === undefined) {
      return evaluation;
    }

    return {
      ...evaluation,
      promotableToReady: evaluation.promotableToReady.filter((task) =>
        handlerFilter.set.has(task.handler)
      ),
      claimableReady: evaluation.claimableReady.filter((task) =>
        handlerFilter.set.has(task.handler)
      )
    };
  }

  /**
   * Idempotently promotes every eligible Created task (whose exact spec revision is
   * approved, all upstream dependencies are releasable under review_gate_mode, and whose
   * handler matches `allowedHandlers` when specified) to Ready using P0-05 WorkflowEngine.markTaskReady.
   */
  public async promoteEligibleTasks(
    input: Pick<
      ScheduleFeatureInput,
      | "projectId"
      | "featureRecordId"
      | "specRevisionId"
      | "expectedSpecRevision"
      | "expectedSnapshotHash"
      | "actor"
      | "allowedScopePrefixes"
      | "deniedScopePrefixes"
      | "allowedHandlers"
      | "beforeTaskRef"
    >
  ): Promise<PromoteEligibleTasksResult> {
    const handlerFilter = normalizeAllowedHandlers(input.allowedHandlers);
    const validated = await this.#loadAndValidateApprovedRevision(input);
    const initialTasks = await this.#repos.tasks.listTasksBySpecRevision(input.specRevisionId);
    const dependencies = await this.#repos.tasks.listDependenciesBySpecRevision(
      input.specRevisionId
    );

    const initialEval = evaluateDagSchedule({
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      reviewGateMode: validated.reviewGateMode,
      specApproved: true,
      tasks: initialTasks,
      dependencies,
      validatedTaskKeyOrder: validated.validatedTaskKeyOrder
    });

    const promotableCandidates =
      handlerFilter !== undefined
        ? initialEval.promotableToReady.filter((task) => handlerFilter.set.has(task.handler))
        : initialEval.promotableToReady;

    const promotedTaskIds: string[] = [];
    const alreadyPromotedTaskIds: string[] = [];

    for (const task of promotableCandidates) {
      const runIdempotencyKey = `sched:${input.specRevisionId}:${task.taskKey}:run:1`;
      const attemptIdempotencyKey = `sched:${input.specRevisionId}:${task.taskKey}:attempt:1`;
      try {
        await this.#workflow.markTaskReady({
          taskId: task.id,
          expectedSpecRevisionId: input.specRevisionId,
          expectedSpecRevision: input.expectedSpecRevision,
          expectedSnapshotHash: input.expectedSnapshotHash,
          actor: input.actor,
          runIdempotencyKey,
          attemptIdempotencyKey,
          beforeTaskRef: input.beforeTaskRef ?? null
        });
        promotedTaskIds.push(task.id);
      } catch (error) {
        if (
          error instanceof WorkflowError &&
          (error.code === "WF_STALE_STATE" ||
            error.code === "WF_INVALID_TRANSITION" ||
            error.code === "WF_DUPLICATE_IDEMPOTENCY_KEY")
        ) {
          // Concurrent poll already promoted this task; stay idempotent.
          alreadyPromotedTaskIds.push(task.id);
          continue;
        }
        throw error;
      }
    }

    const refreshedTasks =
      promotedTaskIds.length > 0 || alreadyPromotedTaskIds.length > 0
        ? await this.#repos.tasks.listTasksBySpecRevision(input.specRevisionId)
        : initialTasks;

    const evaluation = evaluateDagSchedule({
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      reviewGateMode: validated.reviewGateMode,
      specApproved: true,
      tasks: refreshedTasks,
      dependencies,
      validatedTaskKeyOrder: validated.validatedTaskKeyOrder
    });

    return { evaluation, promotedTaskIds, alreadyPromotedTaskIds };
  }

  /**
   * Executes one deterministic, idempotent scheduling cycle for a feature:
   * 1. Validates optional `allowedHandlers` filter, exact immutable spec approval (P0-05),
   *    and runtime TASKS.json contract (P0-03).
   * 2. Sweeps expired leases to 'recovery_blocked' (never freeing stale slots unsafely).
   * 3. Promotes newly dependency-satisfied Created tasks (matching `allowedHandlers` when
   *    provided) to Ready via P0-05 markTaskReady.
   * 4. Checks MVP concurrency / slot availability (default concurrency=1 -> slot-1).
   * 5. Filters claimable Ready tasks by `allowedHandlers` BEFORE acquiring a slot lease,
   *    locks the selected task row (`FOR SHARE`) and verifies latest attempt state + handler
   *    inside one transaction, and atomically acquires the exclusive slot lease with a
   *    monotonic fencing_token.
   */
  public async scheduleNextTask(input: ScheduleFeatureInput): Promise<ScheduleCycleResult> {
    const handlerFilter = normalizeAllowedHandlers(input.allowedHandlers);
    const validated = await this.#loadAndValidateApprovedRevision(input);

    // 1. Fail-safe expiry sweep: expired active leases become recovery_blocked.
    await this.#leaseManager.sweepExpiredLeases(input.projectId, input.actor);

    // 2. Promote newly eligible Created tasks (matching allowedHandlers if set) to Ready.
    const promotion = await this.promoteEligibleTasks(input);
    const evaluation = promotion.evaluation;

    // 3. Inspect holding leases (both active and recovery_blocked) across configured slots
    //    and enforce global cross-project concurrency ceiling when configured (FCR-004).
    const holdingLeases = await this.#repos.telemetryLeases.listHoldingLeases(
      input.projectId,
      this.#slotResourceType
    );
    const activeLeases = holdingLeases.filter((lease) => lease.status === "active");
    const blockedLeases = holdingLeases.filter((lease) => lease.status === "recovery_blocked");

    const globalHolding = await this.#repos.telemetryLeases.listAllHoldingLeases(
      this.#slotResourceType
    );
    if (globalHolding.length >= this.#globalMaxConcurrency) {
      return {
        status: "slots_busy",
        reason: `Global concurrency ceiling reached across projects (${globalHolding.length}/${this.#globalMaxConcurrency} holding ${this.#slotResourceType} leases).`,
        activeLeases: globalHolding.filter((lease) => lease.status === "active"),
        promotedTaskIds: promotion.promotedTaskIds,
        evaluation
      };
    }

    const heldSlotIds = new Set(holdingLeases.map((lease) => lease.slotId));
    const hasInitialFreeSlot = this.#slotIds.some((slotId) => !heldSlotIds.has(slotId));

    if (!hasInitialFreeSlot) {
      if (blockedLeases.length > 0) {
        return {
          status: "blocked_for_recovery",
          reason:
            "All configured Unity Editor/worktree slots are blocked pending crash/expiry recovery or operator clearance.",
          blockedLeases,
          activeLeases,
          evaluation
        };
      }
      return {
        status: "slots_busy",
        reason: `All configured Unity Editor/worktree slots (${this.#slotIds.join(", ")}) currently hold active leases.`,
        activeLeases,
        promotedTaskIds: promotion.promotedTaskIds,
        evaluation
      };
    }

    // Extra concurrency guard: never claim beyond maxConcurrency even if an in-flight task
    // lost its lease record externally (evaluated across all handlers).
    if (evaluation.activeInFlight.length >= this.#slotIds.length) {
      return {
        status: "slots_busy",
        reason: `Active in-flight tasks (${evaluation.activeInFlight.length}) already meet configured concurrency limit (${this.#slotIds.length}).`,
        activeLeases,
        promotedTaskIds: promotion.promotedTaskIds,
        evaluation
      };
    }

    // 4. Filter claimable Ready tasks by active leases and optional handler allowlist
    //    BEFORE claiming or acquiring any slot lease (preserving deterministic priority order).
    const activeLeaseTaskIds = new Set(
      holdingLeases
        .map((lease) => lease.taskId)
        .filter((taskId): taskId is string => taskId !== null)
    );
    const eligibleReadyTasks = evaluation.claimableReady.filter(
      (task) =>
        !activeLeaseTaskIds.has(task.id) &&
        (handlerFilter === undefined || handlerFilter.set.has(task.handler))
    );

    if (eligibleReadyTasks.length === 0) {
      const featureCompletion = await this.#workflow.checkFeatureCompletionEligibility({
        expectedProjectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash
      });

      const skippedByHandler =
        handlerFilter !== undefined
          ? [
              ...evaluation.claimableReady.filter(
                (task) => !activeLeaseTaskIds.has(task.id) && !handlerFilter.set.has(task.handler)
              ),
              ...evaluation.promotableToReady.filter((task) => !handlerFilter.set.has(task.handler))
            ]
          : [];
      const skippedHandlerNames = [...new Set(skippedByHandler.map((task) => task.handler))].sort(
        (a, b) => a.localeCompare(b)
      );

      const reason = featureCompletion.eligibleForCompletion
        ? "No runnable tasks remain; feature has satisfied all review and completion gates."
        : handlerFilter !== undefined && skippedByHandler.length > 0
          ? `No runnable tasks match allowed handler(s) [${handlerFilter.list.join(", ")}]; ${skippedByHandler.length} eligible task(s) with non-matching handler(s) [${skippedHandlerNames.join(", ")}] remain untouched.`
          : evaluation.waitingForHumanReview.length > 0
            ? "No runnable tasks remain; waiting for explicit Human Review decisions."
            : evaluation.failedTasks.length > 0
              ? "No runnable tasks remain; failed task(s) awaiting P0-05 retry/block resolution."
              : evaluation.blockedTasks.length > 0
                ? "No runnable tasks remain; task(s) are Blocked pending human intervention."
                : handlerFilter !== undefined
                  ? `No runnable tasks matching allowed handler(s) [${handlerFilter.list.join(", ")}] are currently eligible.`
                  : "No runnable tasks are currently eligible.";

      return {
        status: "idle",
        reason,
        promotedTaskIds: promotion.promotedTaskIds,
        evaluation,
        featureCompletion
      };
    }

    // 5. Atomically lock candidate task row (FOR SHARE), verify Ready state + handler +
    //    latest Ready attempt inside the transaction, and claim the free slot lease.
    const leaseTtlMs = input.leaseTtlMs ?? this.#defaultLeaseTtlMs;

    try {
      let globalCeilingBlocked: {
        readonly activeLeases: readonly import("../repositories/index.js").ResourceLeaseRecord[];
        readonly count: number;
      } | null = null;
      let projectSlotsExhausted: {
        readonly activeLeases: readonly import("../repositories/index.js").ResourceLeaseRecord[];
        readonly blockedLeases: readonly import("../repositories/index.js").ResourceLeaseRecord[];
      } | null = null;

      for (const candidateTask of eligibleReadyTasks) {
        const claimed = await runPureDbTransaction(
          this.#db,
          async (tx) => {
          // Enforce mandatory atomic cross-project global concurrency admission via
          // pg_advisory_xact_lock regardless of caller options (FRR-006).
          await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
            globalConcurrencyAdvisoryLockKey(this.#slotResourceType)
          ]);
          const globalHoldingInTx = await this.#repos.telemetryLeases.listAllHoldingLeases(
            this.#slotResourceType,
            tx
          );
          if (globalHoldingInTx.length >= this.#globalMaxConcurrency) {
            globalCeilingBlocked = {
              activeLeases: globalHoldingInTx.filter((lease) => lease.status === "active"),
              count: globalHoldingInTx.length
            };
            return undefined;
          }

          // Re-compute and deterministically select the first available slot INSIDE the
          // protected transaction so two concurrent schedulers on a 2-slot project claim
          // slot-1 and slot-2 cleanly without colliding on slot-1 (FRR-006).
          const projectHoldingInTx = await this.#repos.telemetryLeases.listHoldingLeases(
            input.projectId,
            this.#slotResourceType,
            tx
          );
          const heldInTx = new Set(projectHoldingInTx.map((lease) => lease.slotId));
          const chosenSlotId = this.#slotIds.find((slotId) => !heldInTx.has(slotId));
          if (chosenSlotId === undefined) {
            projectSlotsExhausted = {
              activeLeases: projectHoldingInTx.filter((lease) => lease.status === "active"),
              blockedLeases: projectHoldingInTx.filter((lease) => lease.status === "recovery_blocked")
            };
            return undefined;
          }

          // Re-verify exact human approval, non-rejection, and active revision inside the
          // claim transaction (FOR SHARE) before locking the task and acquiring a slot lease,
          // closing the TOCTOU window against concurrent rejection or revision superseding.
          await this.#workflow.assertSpecRevisionApproved(
            input.specRevisionId,
            input.expectedSpecRevision,
            input.expectedSnapshotHash,
            tx,
            {
              expectedProjectId: input.projectId,
              expectedFeatureRecordId: input.featureRecordId
            }
          );

          const lockedTaskRes = await tx.query<{
            id: string;
            current_state: TaskState;
            handler: TaskHandler;
            spec_revision_id: string;
          }>(
            `
            SELECT id, current_state, handler, spec_revision_id
            FROM tasks
            WHERE id = $1 AND spec_revision_id = $2
            FOR SHARE
            `,
            [candidateTask.id, input.specRevisionId]
          );

          const lockedTask = lockedTaskRes.rows[0];
          if (
            lockedTask === undefined ||
            lockedTask.current_state !== "Ready" ||
            (handlerFilter !== undefined && !handlerFilter.set.has(lockedTask.handler))
          ) {
            return undefined;
          }

          // Tier 6: Lock candidate task_attempts FOR SHARE before Tier 7 lease creation (P4-T02).
          await tx.query(
            "SELECT id FROM task_attempts WHERE task_id = $1 ORDER BY id ASC FOR SHARE",
            [candidateTask.id]
          );

          const latestAttempt = await this.#repos.tasks.getLatestAttemptForTask(
            candidateTask.id,
            tx
          );
          if (
            latestAttempt === undefined ||
            latestAttempt.state !== "Ready" ||
            latestAttempt.specRevisionId !== input.specRevisionId
          ) {
            return undefined;
          }

          const acquired = await this.#leaseManager.acquireSlotLease(
            {
              projectId: input.projectId,
              slotId: chosenSlotId,
              resourceType: this.#slotResourceType,
              holderId: input.holderId,
              taskId: candidateTask.id,
              attemptId: latestAttempt.id,
              ttlMs: leaseTtlMs,
              ownerPid: input.ownerPid ?? null,
              ownerHostname: input.ownerHostname ?? null,
              actor: input.actor,
              globalMaxConcurrency: this.#globalMaxConcurrency,
              globalCapacityVerifiedInTx: true
            },
            tx
          );

          await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: input.projectId,
              featureRecordId: input.featureRecordId,
              specRevisionId: input.specRevisionId,
              taskId: candidateTask.id,
              attemptId: latestAttempt.id,
              eventType: "scheduler.task_claimed",
              actor: input.actor,
              payload: {
                task_key: candidateTask.taskKey,
                handler: lockedTask.handler,
                allowed_handlers: handlerFilter?.list ?? null,
                slot_id: chosenSlotId,
                lease_id: acquired.id,
                fencing_token: acquired.fencingToken,
                review_gate_mode: validated.reviewGateMode
              }
            },
            tx
          );

          return {
            attempt: latestAttempt,
            lease: acquired
          };
          },
          { operation: "scheduleNextTask", retryOnLockFailure: true }
        );

        if (claimed === undefined) {
          if (globalCeilingBlocked !== null) {
            const blockedInfo: {
              readonly activeLeases: readonly import("../repositories/index.js").ResourceLeaseRecord[];
              readonly count: number;
            } = globalCeilingBlocked;
            return {
              status: "slots_busy",
              reason: `Global concurrency ceiling reached atomically across projects (${blockedInfo.count}/${this.#globalMaxConcurrency} holding ${this.#slotResourceType} leases).`,
              activeLeases: blockedInfo.activeLeases,
              promotedTaskIds: promotion.promotedTaskIds,
              evaluation
            };
          }
          if (projectSlotsExhausted !== null) {
            const exhaustedInfo: {
              readonly activeLeases: readonly import("../repositories/index.js").ResourceLeaseRecord[];
              readonly blockedLeases: readonly import("../repositories/index.js").ResourceLeaseRecord[];
            } = projectSlotsExhausted;
            if (exhaustedInfo.blockedLeases.length > 0) {
              return {
                status: "blocked_for_recovery",
                reason:
                  "All configured Unity Editor/worktree slots are blocked pending crash/expiry recovery or operator clearance.",
                blockedLeases: exhaustedInfo.blockedLeases,
                activeLeases: exhaustedInfo.activeLeases,
                evaluation
              };
            }
            return {
              status: "slots_busy",
              reason: `All configured Unity Editor/worktree slots (${this.#slotIds.join(", ")}) currently hold active leases.`,
              activeLeases: exhaustedInfo.activeLeases,
              promotedTaskIds: promotion.promotedTaskIds,
              evaluation
            };
          }
          continue;
        }

        const claimToken = toLeaseClaimToken(claimed.lease);
        return {
          status: "claimed",
          task: candidateTask,
          attempt: claimed.attempt,
          lease: claimed.lease,
          slot: {
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            gitBranch: validated.featureGitBranch,
            slotId: claimed.lease.slotId,
            lease: claimToken
          },
          specRevision: input.expectedSpecRevision,
          snapshotHash: input.expectedSnapshotHash,
          reviewGateMode: validated.reviewGateMode,
          promotedTaskIds: promotion.promotedTaskIds,
          evaluation
        };
      }

      return {
        status: "slots_busy",
        reason: `Eligible Ready task(s) (${eligibleReadyTasks.map((t) => t.taskKey).join(", ")}) transitioned concurrently before lease claim; retry poll safely.`,
        activeLeases,
        promotedTaskIds: promotion.promotedTaskIds,
        evaluation
      };
    } catch (error) {
      if (error instanceof SchedulerError && error.code === "SCH_SLOT_CONFLICT") {
        const refreshed = await this.#repos.telemetryLeases.listHoldingLeases(
          input.projectId,
          this.#slotResourceType
        );
        return {
          status: "slots_busy",
          reason: "Slot was claimed concurrently by another scheduler poll.",
          activeLeases: refreshed.filter((lease) => lease.status === "active"),
          promotedTaskIds: promotion.promotedTaskIds,
          evaluation
        };
      }
      throw error;
    }
  }

  /**
   * Execution boundary helper: invokes P0-05 WorkflowEngine.startTaskAttempt (Ready -> Running)
   * and verifies lease fencing validity (Tier 7 `FOR SHARE` + `clock_timestamp()`) strictly in
   * canonical ascending order `T2(S) -> T3(S) -> T4a(S) -> [T4b(S)] -> T5(U) -> T6(U) -> T7(S) -> T9(I)`
   * within ONE PostgreSQL transaction (P4-T02). Releases the lease cleanly if Ready -> Running was
   * rejected due to stale task/spec state while the lease remained valid.
   */
  public async startClaimedTask(input: StartClaimedTaskInput): Promise<StartClaimedTaskResult> {
    let leaseCheckFailed = false;

    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          let validLease: import("../repositories/index.js").ResourceLeaseRecord | undefined;

          const started = await this.#workflow.startTaskAttempt(
            {
              taskId: input.claim.task.id,
              attemptId: input.claim.attempt.id,
              expectedSpecRevisionId: input.claim.task.specRevisionId,
              expectedSpecRevision: input.claim.specRevision,
              expectedSnapshotHash: input.claim.snapshotHash,
              actor: input.actor,
              beforeTaskRef: input.beforeTaskRef ?? null,
              beforeAuditHook: async (hookTx) => {
                try {
                  validLease = await this.#leaseManager.assertLeaseFencingValid(
                    input.claim.slot.lease,
                    hookTx
                  );
                } catch (leaseError) {
                  leaseCheckFailed = true;
                  throw leaseError;
                }
              }
            },
            tx
          );

          if (validLease === undefined) {
            throw new SchedulerError(
              "SCH_LEASE_EXPIRED",
              `Lease fencing validation did not produce an active lease for "${input.claim.slot.lease.leaseId}".`,
              { leaseId: input.claim.slot.lease.leaseId, slotId: input.claim.slot.slotId }
            );
          }

          return { ...started, lease: validLease };
        },
        { operation: "startClaimedTask", retryOnLockFailure: true }
      );
    } catch (error) {
      // Avoid leaving an orphaned active lease if Ready -> Running was rejected at T2..T6
      // while the claimed lease itself was still active and clean.
      if (!leaseCheckFailed) {
        try {
          await this.#leaseManager.assertLeaseFencingValid(input.claim.slot.lease);
          await this.#leaseManager.releaseClaimedLease(input.claim.slot.lease, input.actor);
        } catch {
          // Preserve original start failure.
        }
      }
      throw error;
    }
  }
}
