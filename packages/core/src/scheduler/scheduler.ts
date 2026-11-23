import {
  DETERMINISTIC_HANDLERS,
  LLM_HANDLERS,
  validateTasksDocument,
  type ReviewGateMode,
  type TaskHandler
} from "@game-factory/contracts";
import {
  runPureDbTransaction,
  type FactoryRepositories,
  type LeaseResourceType,
  type ResourceLeaseRecord,
  type TaskRecord,
  type TransactionalDatabase
} from "../repositories/index.js";
import { WorkflowError } from "../workflow/errors.js";
import { WorkflowEngine } from "../workflow/engine.js";
import { assertValidReviewGateMode } from "../workflow/state-machine.js";
import { evaluateDagSchedule } from "./dag-evaluator.js";
import { SchedulerError } from "./errors.js";
import {
  formatFeatureBranchLeaseKey,
  globalConcurrencyAdvisoryLockKey,
  ResourceLeaseManager,
  toLeaseClaimToken,
  toResourceLeaseToken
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

/**
 * Enforces approved `P4-DEC-004 Option A` (`per_task` conservative unapproved same-feature
 * commit exposure gating): under `reviewGateMode === "per_task"`, no other task `T` may be
 * claimed on `feat/<feature-id>` while another task `P !== T` in the active spec revision
 * holds an unapproved commit (either currently in `Human Review`, or non-`Completed` with a
 * non-null `latestCommitSha`). Under `milestone_only`, non-milestone tasks in `Human Review`
 * do not block independent tasks (DAG & milestone rules still apply via `evaluateDagSchedule`).
 */
export function findPerTaskUnapprovedExposureTasks(
  tasks: readonly TaskRecord[],
  candidateTaskId: string,
  reviewGateMode: ReviewGateMode
): readonly TaskRecord[] {
  if (reviewGateMode !== "per_task") {
    return [];
  }
  return tasks.filter(
    (other) =>
      other.id !== candidateTaskId &&
      other.currentState !== "Completed" &&
      (other.currentState === "Human Review" ||
        (other.latestCommitSha !== null && other.latestCommitSha.trim().length > 0))
  );
}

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
      | "tier4bLockHook"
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
    const skippedUnmetDependencyTaskIds: string[] = [];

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
          beforeTaskRef: input.beforeTaskRef ?? null,
          ...(input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : {})
        });
        promotedTaskIds.push(task.id);
      } catch (error) {
        if (error instanceof WorkflowError && error.code === "WF_DEPENDENCY_NOT_READY") {
          // Upstream dependency transitioned concurrently before promotion tx locked it; fail closed.
          skippedUnmetDependencyTaskIds.push(task.id);
          continue;
        }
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
      promotedTaskIds.length > 0 ||
      alreadyPromotedTaskIds.length > 0 ||
      skippedUnmetDependencyTaskIds.length > 0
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

    return {
      evaluation,
      promotedTaskIds,
      alreadyPromotedTaskIds,
      ...(skippedUnmetDependencyTaskIds.length > 0 ? { skippedUnmetDependencyTaskIds } : {})
    };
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

    // 4. Filter claimable Ready tasks by active leases, optional handler allowlist, and
    //    P4-DEC-004 Option A `per_task` unapproved same-feature exposure policy BEFORE acquiring
    //    any slot lease (preserving deterministic priority order).
    const activeLeaseTaskIds = new Set(
      holdingLeases
        .map((lease) => lease.taskId)
        .filter((taskId): taskId is string => taskId !== null)
    );
    const allCurrentTasks = evaluation.statuses.map((status) => status.task);
    const perTaskBlockedKeys = new Set<string>();
    const eligibleReadyTasks = evaluation.claimableReady.filter((task) => {
      if (activeLeaseTaskIds.has(task.id)) {
        return false;
      }
      if (handlerFilter !== undefined && !handlerFilter.set.has(task.handler)) {
        return false;
      }
      const unapprovedExposure = findPerTaskUnapprovedExposureTasks(
        allCurrentTasks,
        task.id,
        validated.reviewGateMode
      );
      if (unapprovedExposure.length > 0) {
        for (const blocking of unapprovedExposure) {
          perTaskBlockedKeys.add(blocking.taskKey);
        }
        return false;
      }
      return true;
    });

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
        : perTaskBlockedKeys.size > 0
          ? `Blocked under per_task review_gate_mode (P4-DEC-004 Option A): unapproved same-feature task(s) [${[...perTaskBlockedKeys].sort().join(", ")}] hold unreviewed work on "${validated.featureGitBranch}".`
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

    // 5. Atomically lock in strict ascending canonical tier order:
    //    T1 pg_advisory_xact_lock (sorted resource types) ->
    //    T2 features(S) -> T3 spec_revisions(S) -> T4a spec_approvals(S) -> [T4b(S)] ->
    //    T5 ALL revision tasks ORDER BY id ASC (S) + in-tx DAG & per_task revalidation ->
    //    T6 task_attempts ORDER BY id ASC (S) ->
    //    T7 resource_leases check + acquisition ->
    //    T9 audit_events (I).
    const leaseTtlMs = input.leaseTtlMs ?? this.#defaultLeaseTtlMs;
    const acquireBranchLease = input.acquireFeatureBranchLease === true;
    const featureBranchResourceKey = formatFeatureBranchLeaseKey(
      input.projectId,
      input.featureRecordId
    );
    const tier1ResourceTypes: readonly LeaseResourceType[] = [
      ...new Set<LeaseResourceType>(
        acquireBranchLease ? ["feature_branch", this.#slotResourceType] : [this.#slotResourceType]
      )
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    try {
      let globalCeilingBlocked: {
        readonly activeLeases: readonly ResourceLeaseRecord[];
        readonly count: number;
        readonly resourceType: LeaseResourceType;
      } | null = null;
      let projectSlotsExhausted: {
        readonly activeLeases: readonly ResourceLeaseRecord[];
        readonly blockedLeases: readonly ResourceLeaseRecord[];
      } | null = null;
      let perTaskExposureBlockedInTx: readonly string[] | null = null;

      for (const candidateTask of eligibleReadyTasks) {
        const claimed = await runPureDbTransaction(
          this.#db,
          async (tx) => {
            // Tier 1: Mandatory atomic cross-project global concurrency admission via
            // pg_advisory_xact_lock in deterministic sorted resource_type order (FRR-006 / P4-T03).
            for (const rt of tier1ResourceTypes) {
              await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
                globalConcurrencyAdvisoryLockKey(rt)
              ]);
            }

            // Tiers 2 -> 3 -> 4a -> [4b]: Re-verify exact human approval, non-rejection, and
            // active immutable revision inside the claim transaction (FOR SHARE) before T5 tasks.
            await this.#workflow.assertSpecRevisionApproved(
              input.specRevisionId,
              input.expectedSpecRevision,
              input.expectedSnapshotHash,
              tx,
              {
                expectedProjectId: input.projectId,
                expectedFeatureRecordId: input.featureRecordId,
                ...(input.tier4bLockHook !== undefined
                  ? { tier4bLockHook: input.tier4bLockHook }
                  : {})
              }
            );

            const lockedFeature = await this.#repos.projects.getFeatureById(
              input.featureRecordId,
              tx
            );
            if (lockedFeature === undefined || lockedFeature.projectId !== input.projectId) {
              return undefined;
            }
            const inTxReviewGateMode = assertValidReviewGateMode(lockedFeature.reviewGateMode);

            // Tier 5: Lock ALL tasks of the active spec revision in deterministic ORDER BY id ASC
            // (FOR SHARE) and revalidate DAG dependency eligibility + per_task exposure INSIDE the
            // transaction so concurrent claims can never bypass stale dependency or review state.
            await tx.query(
              `
              SELECT id
              FROM tasks
              WHERE spec_revision_id = $1
              ORDER BY id ASC
              FOR SHARE
              `,
              [input.specRevisionId]
            );

            const inTxTasks = await this.#repos.tasks.listTasksBySpecRevision(
              input.specRevisionId,
              tx
            );
            const inTxDependencies = await this.#repos.tasks.listDependenciesBySpecRevision(
              input.specRevisionId,
              tx
            );
            const inTxEvaluation = evaluateDagSchedule({
              featureRecordId: input.featureRecordId,
              specRevisionId: input.specRevisionId,
              reviewGateMode: inTxReviewGateMode,
              specApproved: true,
              tasks: inTxTasks,
              dependencies: inTxDependencies,
              validatedTaskKeyOrder: validated.validatedTaskKeyOrder
            });

            const lockedCandidate = inTxEvaluation.claimableReady.find(
              (task) => task.id === candidateTask.id
            );
            if (
              lockedCandidate === undefined ||
              lockedCandidate.currentState !== "Ready" ||
              (handlerFilter !== undefined && !handlerFilter.set.has(lockedCandidate.handler))
            ) {
              return undefined;
            }

            const inTxExposureBlockers = findPerTaskUnapprovedExposureTasks(
              inTxTasks,
              lockedCandidate.id,
              inTxReviewGateMode
            );
            if (inTxExposureBlockers.length > 0) {
              perTaskExposureBlockedInTx = inTxExposureBlockers
                .map((t) => t.taskKey)
                .sort((a, b) => a.localeCompare(b));
              return undefined;
            }

            // Tier 6: Lock candidate task_attempts FOR SHARE in ORDER BY id ASC before Tier 7.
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

            // Tier 7: Re-verify global & project holding leases INSIDE the protected transaction
            // strictly AFTER T2..T6 locks to preserve canonical T1..T9 ascending lock order.
            const globalSlotHoldingInTx = await this.#repos.telemetryLeases.listAllHoldingLeases(
              this.#slotResourceType,
              tx
            );
            if (globalSlotHoldingInTx.length >= this.#globalMaxConcurrency) {
              globalCeilingBlocked = {
                activeLeases: globalSlotHoldingInTx.filter((lease) => lease.status === "active"),
                count: globalSlotHoldingInTx.length,
                resourceType: this.#slotResourceType
              };
              return undefined;
            }

            if (acquireBranchLease) {
              const globalBranchHoldingInTx =
                await this.#repos.telemetryLeases.listAllHoldingLeases("feature_branch", tx);
              const existingBranchLease = globalBranchHoldingInTx.find(
                (lease) =>
                  lease.projectId === input.projectId &&
                  lease.resourceKey === featureBranchResourceKey
              );
              if (existingBranchLease !== undefined) {
                if (existingBranchLease.status === "recovery_blocked") {
                  projectSlotsExhausted = {
                    activeLeases: [],
                    blockedLeases: [existingBranchLease]
                  };
                  return undefined;
                }
                globalCeilingBlocked = {
                  activeLeases: [existingBranchLease],
                  count: globalBranchHoldingInTx.length,
                  resourceType: "feature_branch"
                };
                return undefined;
              }
              if (globalBranchHoldingInTx.length >= this.#globalMaxConcurrency) {
                globalCeilingBlocked = {
                  activeLeases: globalBranchHoldingInTx.filter(
                    (lease) => lease.status === "active"
                  ),
                  count: globalBranchHoldingInTx.length,
                  resourceType: "feature_branch"
                };
                return undefined;
              }
            }

            const projectHoldingInTx = await this.#repos.telemetryLeases.listHoldingLeases(
              input.projectId,
              this.#slotResourceType,
              tx
            );
            if (projectHoldingInTx.some((lease) => lease.taskId === candidateTask.id)) {
              return undefined;
            }
            const heldInTx = new Set(projectHoldingInTx.map((lease) => lease.slotId));

            let chosenSlotId: string | undefined;
            if (input.preferredSlotId !== undefined) {
              if (!this.#slotIds.includes(input.preferredSlotId)) {
                throw new SchedulerError(
                  "SCH_INVALID_INPUT",
                  `preferredSlotId "${input.preferredSlotId}" is not in configured slots [${this.#slotIds.join(", ")}].`,
                  { projectId: input.projectId, slotId: input.preferredSlotId }
                );
              }
              if (!heldInTx.has(input.preferredSlotId)) {
                chosenSlotId = input.preferredSlotId;
              } else {
                const preferredLeases = projectHoldingInTx.filter(
                  (lease) => lease.slotId === input.preferredSlotId
                );
                projectSlotsExhausted = {
                  activeLeases: preferredLeases.filter((lease) => lease.status === "active"),
                  blockedLeases: preferredLeases.filter(
                    (lease) => lease.status === "recovery_blocked"
                  )
                };
                return undefined;
              }
            } else {
              chosenSlotId = this.#slotIds.find((slotId) => !heldInTx.has(slotId));
            }

            if (chosenSlotId === undefined) {
              projectSlotsExhausted = {
                activeLeases: projectHoldingInTx.filter((lease) => lease.status === "active"),
                blockedLeases: projectHoldingInTx.filter(
                  (lease) => lease.status === "recovery_blocked"
                )
              };
              return undefined;
            }

            let acquiredBranchLease: ResourceLeaseRecord | undefined;
            if (acquireBranchLease) {
              acquiredBranchLease = await this.#leaseManager.acquireResourceLease(
                {
                  projectId: input.projectId,
                  slotId: lockedFeature.gitBranch,
                  resourceType: "feature_branch",
                  resourceKey: featureBranchResourceKey,
                  holderId: input.holderId,
                  taskId: candidateTask.id,
                  attemptId: latestAttempt.id,
                  ttlMs: leaseTtlMs,
                  ownerPid: input.ownerPid ?? null,
                  ownerHostname: input.ownerHostname ?? null,
                  actor: input.actor,
                  globalMaxConcurrency: this.#globalMaxConcurrency,
                  globalCapacityVerifiedInTx: true,
                  deferAuditEvent: true
                },
                tx
              );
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
                globalCapacityVerifiedInTx: true,
                deferAuditEvent: true
              },
              tx
            );

            // Tier 9: Append all audit_events strictly AFTER all Tier 7 lease writes complete.
            for (const leaseRecord of [
              ...(acquiredBranchLease !== undefined ? [acquiredBranchLease] : []),
              acquired
            ]) {
              await this.#repos.telemetryLeases.appendAuditEvent(
                {
                  projectId: leaseRecord.projectId,
                  taskId: leaseRecord.taskId,
                  attemptId: leaseRecord.attemptId,
                  eventType: "lease.acquired",
                  actor: input.actor,
                  payload: {
                    lease_id: leaseRecord.id,
                    resource_type: leaseRecord.resourceType,
                    resource_key: leaseRecord.resourceKey,
                    slot_id: leaseRecord.slotId,
                    holder_id: leaseRecord.holderId,
                    fencing_token: leaseRecord.fencingToken,
                    expires_at: leaseRecord.expiresAt
                  }
                },
                tx
              );
            }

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
                  task_key: lockedCandidate.taskKey,
                  handler: lockedCandidate.handler,
                  allowed_handlers: handlerFilter?.list ?? null,
                  slot_id: chosenSlotId,
                  lease_id: acquired.id,
                  fencing_token: acquired.fencingToken,
                  ...(acquiredBranchLease !== undefined
                    ? {
                        branch_lease_id: acquiredBranchLease.id,
                        branch_fencing_token: acquiredBranchLease.fencingToken
                      }
                    : {}),
                  review_gate_mode: inTxReviewGateMode
                }
              },
              tx
            );

            return {
              task: lockedCandidate,
              attempt: latestAttempt,
              lease: acquired,
              ...(acquiredBranchLease !== undefined
                ? { branchLeaseRecord: acquiredBranchLease }
                : {}),
              reviewGateMode: inTxReviewGateMode,
              featureGitBranch: lockedFeature.gitBranch,
              evaluation: inTxEvaluation
            };
          },
          { operation: "scheduleNextTask", retryOnLockFailure: true }
        );

        if (claimed === undefined) {
          if (perTaskExposureBlockedInTx !== null) {
            const blockedKeys: readonly string[] = perTaskExposureBlockedInTx;
            const featureCompletion = await this.#workflow.checkFeatureCompletionEligibility({
              expectedProjectId: input.projectId,
              featureRecordId: input.featureRecordId,
              specRevisionId: input.specRevisionId,
              expectedSpecRevision: input.expectedSpecRevision,
              expectedSnapshotHash: input.expectedSnapshotHash
            });
            return {
              status: "idle",
              reason: `Blocked atomically under per_task review_gate_mode (P4-DEC-004 Option A): unapproved same-feature task(s) [${blockedKeys.join(", ")}] hold unreviewed work on "${validated.featureGitBranch}".`,
              promotedTaskIds: promotion.promotedTaskIds,
              evaluation,
              featureCompletion
            };
          }
          if (globalCeilingBlocked !== null) {
            const blockedInfo: {
              readonly activeLeases: readonly ResourceLeaseRecord[];
              readonly count: number;
              readonly resourceType: LeaseResourceType;
            } = globalCeilingBlocked;
            return {
              status: "slots_busy",
              reason: `Global concurrency ceiling reached atomically across projects (${blockedInfo.count}/${this.#globalMaxConcurrency} holding ${blockedInfo.resourceType} leases).`,
              activeLeases: blockedInfo.activeLeases,
              promotedTaskIds: promotion.promotedTaskIds,
              evaluation
            };
          }
          if (projectSlotsExhausted !== null) {
            const exhaustedInfo: {
              readonly activeLeases: readonly ResourceLeaseRecord[];
              readonly blockedLeases: readonly ResourceLeaseRecord[];
            } = projectSlotsExhausted;
            if (exhaustedInfo.blockedLeases.length > 0) {
              return {
                status: "blocked_for_recovery",
                reason:
                  "All configured Unity Editor/worktree slots (or required feature branch) are blocked pending crash/expiry recovery or operator clearance.",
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
        const branchToken =
          claimed.branchLeaseRecord !== undefined
            ? toResourceLeaseToken(claimed.branchLeaseRecord)
            : undefined;
        return {
          status: "claimed",
          task: claimed.task,
          attempt: claimed.attempt,
          lease: claimed.lease,
          ...(claimed.branchLeaseRecord !== undefined
            ? { branchLeaseRecord: claimed.branchLeaseRecord }
            : {}),
          slot: {
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            gitBranch: claimed.featureGitBranch,
            slotId: claimed.lease.slotId,
            lease: claimToken,
            ...(branchToken !== undefined ? { branchLease: branchToken } : {})
          },
          specRevision: input.expectedSpecRevision,
          snapshotHash: input.expectedSnapshotHash,
          reviewGateMode: claimed.reviewGateMode,
          promotedTaskIds: promotion.promotedTaskIds,
          evaluation: claimed.evaluation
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
    const branchLeaseToken = input.claim.slot.branchLease;

    try {
      return await runPureDbTransaction(
        this.#db,
        async (tx) => {
          let validLease: ResourceLeaseRecord | undefined;
          let validBranchLease: ResourceLeaseRecord | undefined;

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
                  // Tier 7: Lock and verify slot + optional branch leases in deterministic
                  // ORDER BY leaseId ASC so concurrent checks never deadlock.
                  const checks =
                    branchLeaseToken !== undefined
                      ? [
                          { kind: "slot" as const, token: input.claim.slot.lease },
                          { kind: "branch" as const, token: branchLeaseToken }
                        ].sort((a, b) =>
                          a.token.leaseId < b.token.leaseId
                            ? -1
                            : a.token.leaseId > b.token.leaseId
                              ? 1
                              : 0
                        )
                      : [{ kind: "slot" as const, token: input.claim.slot.lease }];

                  for (const check of checks) {
                    const verified = await this.#leaseManager.assertResourceLeaseFencingValid(
                      check.token,
                      hookTx
                    );
                    if (check.kind === "slot") {
                      validLease = verified;
                    } else {
                      validBranchLease = verified;
                    }
                  }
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

          return {
            ...started,
            lease: validLease,
            ...(validBranchLease !== undefined ? { branchLease: validBranchLease } : {})
          };
        },
        { operation: "startClaimedTask", retryOnLockFailure: true }
      );
    } catch (error) {
      // Avoid leaving orphaned active lease(s) if Ready -> Running was rejected at T2..T6
      // while the claimed lease(s) themselves were still active and clean.
      if (!leaseCheckFailed) {
        try {
          await this.#leaseManager.assertLeaseFencingValid(input.claim.slot.lease);
          await this.#leaseManager.releaseClaimedLease(input.claim.slot.lease, input.actor);
        } catch {
          // Preserve original start failure.
        }
        if (branchLeaseToken !== undefined) {
          try {
            await this.#leaseManager.assertResourceLeaseFencingValid(branchLeaseToken);
            await this.#leaseManager.releaseResourceLease(branchLeaseToken, input.actor);
          } catch {
            // Preserve original start failure.
          }
        }
      }
      throw error;
    }
  }
}
