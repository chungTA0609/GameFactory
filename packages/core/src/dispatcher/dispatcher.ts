import { redactSecretsFromText } from "../config/secrets.js";
import type { TaskState } from "../repositories/index.js";
import type { ScheduledTaskClaim } from "../scheduler/index.js";
import type { WorkflowEngine } from "../workflow/index.js";
import { evaluateDeterministicTaskRoute } from "./router.js";
import type {
  DispatchBlockedResult,
  DispatchCycleResult,
  DispatchedHandlerOutcome,
  DispatchFeatureCycleInput,
  RoutingDecisionRecord,
  RuleBasedDispatcherDependencies
} from "./types.js";

/**
 * End-to-End Rule-Based Control Plane Dispatcher (FCT-P1-09).
 *
 * Strictly zero-LLM orchestration boundary in `@game-factory/core`:
 * 1. Claims the next eligible Ready task via P0-06 `DagScheduler.scheduleNextTask`
 *    (which enforces P0-03 `TASKS.json` validation, P1-02 immutable approved spec revision,
 *    DAG dependency satisfaction under `per_task` / `milestone_only`, and concurrency=1 leases).
 * 2. Evaluates the deterministic 0-LLM routing rule table (`evaluateDeterministicTaskRoute`).
 * 3. Persists auditable routing evidence to `audit_events` (`dispatcher.routed` / `dispatcher.blocked`).
 * 4. Fails closed and transitions invalid/unknown/unconfigured tasks cleanly to `Blocked`
 *    while releasing the slot lease (H-08: never leaving tasks stuck in Ready/Running).
 * 5. Dispatches valid tasks to the single matching handler port without ever chaining two LLMs
 *    or auto-approving Human Review.
 */
export class RuleBasedTaskDispatcher {
  readonly #deps: RuleBasedDispatcherDependencies;

  public constructor(deps: RuleBasedDispatcherDependencies) {
    this.#deps = deps;
  }

  public async dispatchNextTask(
    input: DispatchFeatureCycleInput
  ): Promise<DispatchCycleResult> {
    // 1. Verify human spec revision approval before any pre-dispatch slot preparation
    //    or scheduler claim side effects (ADR-11 / FRR-002).
    await this.#deps.workflow.assertSpecRevisionApproved(
      input.specRevisionId,
      input.expectedSpecRevision,
      input.expectedSnapshotHash,
      undefined,
      {
        expectedProjectId: input.projectId,
        expectedFeatureRecordId: input.featureRecordId
      }
    );

    // 2. Safely prepare persistent worktree slots BEFORE acquiring an active task lease
    //    so all 4 routes (asset_script, ci_build, antigravity, codex) share one lifecycle
    //    and never deadlock on WT_ACTIVE_LEASE_BLOCKS_OP.
    if (this.#deps.prepareExecutionSlots !== undefined) {
      await this.#deps.prepareExecutionSlots({
        projectId: input.projectId,
        actor: input.actor
      });
    }

    const scheduleResult = await this.#deps.scheduler.scheduleNextTask(input);

    if (scheduleResult.status === "idle") {
      return {
        status: "idle",
        llmTokensUsedForRouting: 0,
        reason: scheduleResult.reason,
        promotedTaskIds: scheduleResult.promotedTaskIds,
        evaluation: scheduleResult.evaluation,
        featureCompletion: scheduleResult.featureCompletion,
        humanReviewCompleted: false
      };
    }

    if (scheduleResult.status === "slots_busy") {
      return {
        status: "slots_busy",
        llmTokensUsedForRouting: 0,
        reason: scheduleResult.reason,
        activeLeases: scheduleResult.activeLeases,
        promotedTaskIds: scheduleResult.promotedTaskIds,
        evaluation: scheduleResult.evaluation,
        humanReviewCompleted: false
      };
    }

    if (scheduleResult.status === "blocked_for_recovery") {
      return {
        status: "blocked_for_recovery",
        llmTokensUsedForRouting: 0,
        reason: scheduleResult.reason,
        blockedLeases: scheduleResult.blockedLeases,
        humanReviewCompleted: false
      };
    }

    const claim = scheduleResult;
    const rawDecision = evaluateDeterministicTaskRoute({
      task: claim.task,
      specRevision: claim.specRevision
    });

    if (!rawDecision.allowed) {
      return await this.#blockClaimedTask(claim, rawDecision, input.actor);
    }

    const portAvailable = this.#hasPortForRoute(rawDecision.targetRoute);
    if (!portAvailable) {
      const unconfiguredDecision: RoutingDecisionRecord = {
        ...rawDecision,
        ruleId: "ROUTE_HANDLER_PORT_UNCONFIGURED_BLOCKED",
        allowed: false,
        targetRoute: "blocked",
        usesLlm: false,
        reason: `No handler port configured for route "${rawDecision.targetRoute}" required by task "${claim.task.taskKey}" (handler="${claim.task.handler}"); blocking fail-closed without silent fallback.`
      };
      return await this.#blockClaimedTask(claim, unconfiguredDecision, input.actor);
    }

    let leaseReleased = false;
    try {
      await this.#deps.repos.telemetryLeases.appendAuditEvent({
        projectId: claim.slot.projectId,
        featureRecordId: claim.slot.featureRecordId,
        specRevisionId: claim.task.specRevisionId,
        taskId: claim.task.id,
        attemptId: claim.attempt.id,
        eventType: "dispatcher.routed",
        actor: input.actor,
        payload: {
          rule_id: rawDecision.ruleId,
          target_route: rawDecision.targetRoute,
          uses_llm: rawDecision.usesLlm,
          llm_tokens_used_for_routing: 0,
          task_key: claim.task.taskKey,
          kind: claim.task.kind,
          complexity: claim.task.complexity,
          handler: claim.task.handler,
          slot_id: claim.slot.slotId,
          fencing_token: claim.slot.lease.fencingToken,
          review_gate_mode: claim.reviewGateMode
        }
      });

      const outcome = await this.#invokeRoutePort(rawDecision, {
        claim,
        featureId: input.featureId,
        actor: input.actor,
        routingDecision: rawDecision
      });

      // P4-T06 fail-closed outcome safety check:
      // NEVER leak an unconfirmed Ready/RETRY_SCHEDULED outcome or blindly release a potentially
      // dirty lease when the worker outcome is uncertain, unconfirmed, failed, or invalidated.
      const outcomeIsUncertain =
        outcome.finalTaskStateConfirmed === false ||
        outcome.finalTaskState === null ||
        outcome.status === "FAILED" ||
        outcome.errorCode === "WF_BASELINE_INVALIDATED" ||
        outcome.errorCode === "WF_ACTIVE_LEASE_CONFLICT";

      const falseReadyOnUncertain =
        (outcome.status === "RETRY_SCHEDULED" || outcome.finalTaskState === "Ready") &&
        (outcome.finalTaskStateConfirmed === false || outcome.leaseRetainedForRecovery === true);

      if (outcomeIsUncertain || falseReadyOnUncertain) {
        leaseReleased = false;
        const uncertainReason = falseReadyOnUncertain
          ? `Handler port returned unconfirmed Ready/RETRY_SCHEDULED for "${claim.task.taskKey}": ${outcome.summary}`
          : `Handler port returned uncertain/failed outcome (${outcome.status}, errorCode=${outcome.errorCode ?? "none"}) for "${claim.task.taskKey}": ${outcome.summary}`;

        const quarantine =
          outcome.leaseAlreadyReleased === true
            ? { allConfirmed: true, dispositions: [] as const }
            : await this.#quarantineLeasesOnPortError(claim, uncertainReason, input.actor);

        const taskDisposition = await this.#blockStrandedTaskBestEffort(
          claim,
          uncertainReason,
          input.actor
        );

        try {
          await this.#deps.repos.telemetryLeases.appendAuditEvent({
            projectId: claim.slot.projectId,
            featureRecordId: claim.slot.featureRecordId,
            specRevisionId: claim.task.specRevisionId,
            taskId: claim.task.id,
            attemptId: claim.attempt.id,
            eventType: "dispatcher.uncertain_outcome_blocked",
            actor: input.actor,
            payload: {
              rule_id: rawDecision.ruleId,
              target_route: rawDecision.targetRoute,
              task_key: claim.task.taskKey,
              reported_status: outcome.status,
              reported_error_code: outcome.errorCode ?? null,
              final_task_state: taskDisposition.observedTaskState,
              final_task_state_confirmed: taskDisposition.finalTaskStateConfirmed,
              task_transition_attempted: taskDisposition.transitionAttempted,
              lease_released: false,
              lease_quarantine_confirmed: quarantine.allConfirmed,
              lease_dispositions: quarantine.dispositions
            }
          });
        } catch {
          // Never allow secondary audit failure to trigger lease release.
        }

        return {
          status: "blocked",
          llmTokensUsedForRouting: 0,
          reviewGateMode: claim.reviewGateMode,
          routingDecision: rawDecision,
          claim,
          finalTaskState: taskDisposition.observedTaskState,
          finalTaskStateConfirmed: taskDisposition.finalTaskStateConfirmed,
          taskTransitionAttempted: taskDisposition.transitionAttempted,
          leaseQuarantineConfirmed: quarantine.allConfirmed,
          leaseDispositions: quarantine.dispositions,
          reason: uncertainReason,
          leaseReleased: false,
          humanReviewCompleted: false
        };
      }

      if (outcome.leaseRetainedForRecovery === true) {
        leaseReleased = false;
      } else if (outcome.leaseAlreadyReleased === true) {
        leaseReleased = true;
      } else {
        const fencingValid = await this.#verifyProtectedLeasesFencingBeforeRelease(claim);
        if (!fencingValid) {
          leaseReleased = false;
          const quarantine = await this.#quarantineLeasesOnPortError(
            claim,
            `Lease fencing validation failed before release for "${claim.task.taskKey}".`,
            input.actor
          );
          return {
            status: "dispatched",
            llmTokensUsedForRouting: 0,
            reviewGateMode: claim.reviewGateMode,
            routingDecision: rawDecision,
            claim,
            outcome: {
              ...outcome,
              leaseRetainedForRecovery: true
            },
            leaseReleased: false,
            leaseQuarantineConfirmed: quarantine.allConfirmed,
            leaseDispositions: quarantine.dispositions,
            humanReviewCompleted: false
          };
        }
        leaseReleased = await this.#releaseLeaseBestEffort(claim, input.actor);
      }

      return {
        status: "dispatched",
        llmTokensUsedForRouting: 0,
        reviewGateMode: claim.reviewGateMode,
        routingDecision: rawDecision,
        claim,
        outcome,
        leaseReleased,
        humanReviewCompleted: false
      };
    } catch (error) {
      const sanitizedMessage = redactSecretsFromText(
        error instanceof Error ? error.message : String(error)
      );
      const failureReason = `Unhandled handler port exception for "${claim.task.taskKey}": ${sanitizedMessage}`;
      // F03 / P4-T06 safety invariant: NEVER blindly release an uncertain slot/branch lease after an
      // unhandled worker/port exception! Quarantine all protected leases to `recovery_blocked` first.
      leaseReleased = false;
      const quarantine = await this.#quarantineLeasesOnPortError(
        claim,
        failureReason,
        input.actor
      );

      // P4-T06 crash-safe task disposition: never silently strand a claimed non-terminal task
      // in Ready/Running/Static Check/Failed after an unhandled exception, and NEVER auto-retry
      // (recoverable=false -> terminal Blocked). Idempotent if task is already Blocked/Human Review/Completed.
      const taskDisposition = await this.#blockStrandedTaskBestEffort(
        claim,
        failureReason,
        input.actor
      );

      try {
        await this.#deps.repos.telemetryLeases.appendAuditEvent({
          projectId: claim.slot.projectId,
          featureRecordId: claim.slot.featureRecordId,
          specRevisionId: claim.task.specRevisionId,
          taskId: claim.task.id,
          attemptId: claim.attempt.id,
          eventType: "dispatcher.port_error",
          actor: input.actor,
          payload: {
            rule_id: rawDecision.ruleId,
            target_route: rawDecision.targetRoute,
            task_key: claim.task.taskKey,
            error: sanitizedMessage,
            final_task_state: taskDisposition.observedTaskState,
            final_task_state_confirmed: taskDisposition.finalTaskStateConfirmed,
            task_transition_attempted: taskDisposition.transitionAttempted,
            lease_released: false,
            lease_quarantine_confirmed: quarantine.allConfirmed,
            lease_dispositions: quarantine.dispositions
          }
        });
      } catch {
        // Never allow secondary audit failure to trigger lease release.
      }

      return {
        status: "blocked",
        llmTokensUsedForRouting: 0,
        reviewGateMode: claim.reviewGateMode,
        routingDecision: rawDecision,
        claim,
        finalTaskState: taskDisposition.observedTaskState,
        finalTaskStateConfirmed: taskDisposition.finalTaskStateConfirmed,
        taskTransitionAttempted: taskDisposition.transitionAttempted,
        leaseQuarantineConfirmed: quarantine.allConfirmed,
        leaseDispositions: quarantine.dispositions,
        reason: quarantine.allConfirmed
          ? `Dispatched handler port for "${claim.task.taskKey}" threw an unhandled error: ${sanitizedMessage}`
          : `Dispatched handler port for "${claim.task.taskKey}" threw an unhandled error: ${sanitizedMessage} | Protected lease quarantine unconfirmed.`,
        leaseReleased: false,
        humanReviewCompleted: false
      };
    }
  }

  #hasPortForRoute(route: RoutingDecisionRecord["targetRoute"]): boolean {
    switch (route) {
      case "asset_pipeline":
        return this.#deps.ports.assetPipeline !== undefined;
      case "antigravity_mcp":
        return this.#deps.ports.antigravityWorker !== undefined;
      case "codex_sdk":
        return this.#deps.ports.codexWorker !== undefined;
      case "ci_build":
        return this.#deps.ports.ciBuild !== undefined;
      case "blocked":
        return false;
    }
  }

  async #invokeRoutePort(
    decision: RoutingDecisionRecord,
    context: {
      readonly claim: ScheduledTaskClaim;
      readonly featureId: string;
      readonly actor: string;
      readonly routingDecision: RoutingDecisionRecord;
    }
  ): Promise<DispatchedHandlerOutcome> {
    switch (decision.targetRoute) {
      case "asset_pipeline":
        return await this.#deps.ports.assetPipeline!.executeAssetTask(context);
      case "antigravity_mcp":
        return await this.#deps.ports.antigravityWorker!.executeSmallLocalTask(context);
      case "codex_sdk":
        return await this.#deps.ports.codexWorker!.executeCoreComplexTask(context);
      case "ci_build":
        return await this.#deps.ports.ciBuild!.executeCiBuildTask(context);
      case "blocked":
        throw new Error(`Cannot invoke blocked route for task "${context.claim.task.taskKey}".`);
    }
  }

  async #blockClaimedTask(
    claim: ScheduledTaskClaim,
    decision: RoutingDecisionRecord,
    actor: string
  ): Promise<DispatchBlockedResult> {
    await this.#deps.repos.telemetryLeases.appendAuditEvent({
      projectId: claim.slot.projectId,
      featureRecordId: claim.slot.featureRecordId,
      specRevisionId: claim.task.specRevisionId,
      taskId: claim.task.id,
      attemptId: claim.attempt.id,
      eventType: "dispatcher.blocked",
      actor,
      payload: {
        rule_id: decision.ruleId,
        target_route: decision.targetRoute,
        uses_llm: false,
        llm_tokens_used_for_routing: 0,
        task_key: claim.task.taskKey,
        kind: claim.task.kind,
        complexity: claim.task.complexity,
        handler: claim.task.handler,
        reason: decision.reason
      }
    });

    let finalTaskState: TaskState | null = null;
    let finalTaskStateConfirmed = false;
    try {
      await this.#deps.scheduler.startClaimedTask({
        claim,
        actor
      });
      await this.#deps.workflow.recordFailure({
        taskId: claim.task.id,
        attemptId: claim.attempt.id,
        expectedSpecRevisionId: claim.task.specRevisionId,
        expectedFromState: "Running",
        actor,
        failureReason: decision.reason
      });
      const resolved = await this.#deps.workflow.resolveFailedTask({
        taskId: claim.task.id,
        failedAttemptId: claim.attempt.id,
        expectedSpecRevisionId: claim.task.specRevisionId,
        expectedSpecRevision: claim.specRevision,
        expectedSnapshotHash: claim.snapshotHash,
        actor,
        recoverable: false,
        forceBlockReason: decision.reason
      });
      finalTaskState = resolved.task.currentState;
      finalTaskStateConfirmed = true;
    } catch (error) {
      // Fail closed: if blocking transition failed, quarantine leases instead of leaking or blindly releasing.
      const detail = redactSecretsFromText(error instanceof Error ? error.message : String(error));
      const quarantine = await this.#quarantineLeasesOnPortError(
        claim,
        `Failed to persist dispatcher.blocked transition for "${claim.task.taskKey}": ${detail}`,
        actor
      );
      return {
        status: "blocked",
        llmTokensUsedForRouting: 0,
        reviewGateMode: claim.reviewGateMode,
        routingDecision: decision,
        claim,
        finalTaskState: null,
        finalTaskStateConfirmed: false,
        leaseQuarantineConfirmed: quarantine.allConfirmed,
        leaseDispositions: quarantine.dispositions,
        reason: `${decision.reason} | Block persistence failed: ${detail}`,
        leaseReleased: false,
        humanReviewCompleted: false
      };
    }

    const leaseReleased = await this.#releaseLeaseBestEffort(claim, actor);
    return {
      status: "blocked",
      llmTokensUsedForRouting: 0,
      reviewGateMode: claim.reviewGateMode,
      routingDecision: decision,
      claim,
      finalTaskState,
      finalTaskStateConfirmed,
      reason: decision.reason,
      leaseReleased,
      humanReviewCompleted: false
    };
  }

  /**
   * P4-T06: Deterministically resolves a stranded non-terminal task (`Ready`, `Running`,
   * `Static Check`, or `Failed`) to terminal `Blocked` (`recoverable: false`, never `Ready`
   * / `canRetry: true`) after an unhandled handler exception or uncertain outcome.
   * Preserves already-settled states (`Blocked`, `Human Review`, `Completed`) idempotently
   * and degrades honestly (`finalTaskState: null, finalTaskStateConfirmed: false`) if DB
   * reads/writes fail.
   */
  async #blockStrandedTaskBestEffort(
    claim: ScheduledTaskClaim,
    reason: string,
    actor: string
  ): Promise<{
    readonly observedTaskState: TaskState | null;
    readonly finalTaskStateConfirmed: boolean;
    readonly transitionAttempted: boolean;
  }> {
    let currentTask;
    try {
      currentTask = await this.#deps.repos.tasks.getTaskById(claim.task.id);
    } catch {
      return {
        observedTaskState: null,
        finalTaskStateConfirmed: false,
        transitionAttempted: false
      };
    }

    if (currentTask === undefined) {
      return {
        observedTaskState: null,
        finalTaskStateConfirmed: false,
        transitionAttempted: false
      };
    }

    // Already terminal or promoted to Human Review -> preserve truthfully without mutating.
    if (
      currentTask.currentState === "Blocked" ||
      currentTask.currentState === "Completed" ||
      currentTask.currentState === "Human Review"
    ) {
      return {
        observedTaskState: currentTask.currentState,
        finalTaskStateConfirmed: true,
        transitionAttempted: false
      };
    }

    const wf = this.#deps.workflow as unknown as {
      startTaskAttempt?: WorkflowEngine["startTaskAttempt"];
      recordFailure?: WorkflowEngine["recordFailure"];
      resolveFailedTask?: WorkflowEngine["resolveFailedTask"];
    };
    if (typeof wf.recordFailure !== "function" || typeof wf.resolveFailedTask !== "function") {
      return {
        observedTaskState: currentTask.currentState,
        finalTaskStateConfirmed: true,
        transitionAttempted: false
      };
    }

    let state = currentTask.currentState;
    let transitionAttempted = false;
    try {
      if (state === "Ready") {
        if (typeof wf.startTaskAttempt !== "function") {
          return {
            observedTaskState: state,
            finalTaskStateConfirmed: true,
            transitionAttempted: false
          };
        }
        transitionAttempted = true;
        await wf.startTaskAttempt({
          taskId: claim.task.id,
          attemptId: claim.attempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          expectedSpecRevision: claim.specRevision,
          expectedSnapshotHash: claim.snapshotHash,
          actor
        });
        state = "Running";
      }

      if (state === "Running" || state === "Static Check") {
        transitionAttempted = true;
        await wf.recordFailure({
          taskId: claim.task.id,
          attemptId: claim.attempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          expectedFromState: state,
          actor,
          failureReason: reason
        });
        state = "Failed";
      }

      if (state === "Failed") {
        transitionAttempted = true;
        const resolved = await wf.resolveFailedTask({
          taskId: claim.task.id,
          failedAttemptId: claim.attempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          expectedSpecRevision: claim.specRevision,
          expectedSnapshotHash: claim.snapshotHash,
          actor,
          recoverable: false,
          forceBlockReason: reason
        });
        return {
          observedTaskState: resolved.task.currentState,
          finalTaskStateConfirmed: true,
          transitionAttempted: true
        };
      }

      return {
        observedTaskState: state,
        finalTaskStateConfirmed: true,
        transitionAttempted
      };
    } catch {
      try {
        const refreshed = await this.#deps.repos.tasks.getTaskById(claim.task.id);
        if (refreshed !== undefined) {
          return {
            observedTaskState: refreshed.currentState,
            finalTaskStateConfirmed: true,
            transitionAttempted
          };
        }
      } catch {
        // DB unavailable on refresh -> honest unknown disposition
      }
      return {
        observedTaskState: null,
        finalTaskStateConfirmed: false,
        transitionAttempted
      };
    }
  }

  async #verifyProtectedLeasesFencingBeforeRelease(claim: ScheduledTaskClaim): Promise<boolean> {
    const mgr = this.#deps.leaseManager as unknown as {
      assertResourceLeaseFencingValid?: (
        token: typeof claim.slot.lease | NonNullable<typeof claim.slot.branchLease>
      ) => Promise<unknown>;
    };
    if (typeof mgr.assertResourceLeaseFencingValid !== "function") {
      return true;
    }
    const protectedLeases = [
      claim.slot.lease,
      ...(claim.slot.branchLease !== undefined ? [claim.slot.branchLease] : [])
    ].sort((a, b) => (a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0));

    for (const token of protectedLeases) {
      try {
        await mgr.assertResourceLeaseFencingValid(token);
      } catch {
        return false;
      }
    }
    return true;
  }

  async #quarantineLeasesOnPortError(
    claim: ScheduledTaskClaim,
    reason: string,
    actor: string
  ): Promise<{
    readonly allConfirmed: boolean;
    readonly dispositions: readonly {
      readonly leaseId: string;
      readonly observedStatus: string;
      readonly confirmedQuarantined: boolean;
      readonly detail: string;
    }[];
  }> {
    const protectedLeases = [
      claim.slot.lease,
      ...(claim.slot.branchLease !== undefined ? [claim.slot.branchLease] : [])
    ].sort((a, b) => (a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0));

    const mgr = this.#deps.leaseManager as unknown as {
      markResourceLeaseRecoveryBlocked?: (
        token: typeof claim.slot.lease | NonNullable<typeof claim.slot.branchLease>,
        blockReason: string,
        blockActor: string
      ) => Promise<{ readonly status?: string; readonly fencingToken?: number } | undefined>;
    };

    const dispositions: Array<{
      readonly leaseId: string;
      readonly observedStatus: string;
      readonly confirmedQuarantined: boolean;
      readonly detail: string;
    }> = [];

    for (const token of protectedLeases) {
      if (typeof mgr.markResourceLeaseRecoveryBlocked !== "function") {
        dispositions.push({
          leaseId: token.leaseId,
          observedStatus: "unknown",
          confirmedQuarantined: false,
          detail: "leaseManager does not expose markResourceLeaseRecoveryBlocked; lease retained unreleased."
        });
        continue;
      }
      try {
        const res = await mgr.markResourceLeaseRecoveryBlocked(token, reason, actor);
        if (res !== undefined && res.status === "recovery_blocked") {
          dispositions.push({
            leaseId: token.leaseId,
            observedStatus: "recovery_blocked",
            confirmedQuarantined: true,
            detail: "Confirmed recovery_blocked."
          });
        } else {
          dispositions.push({
            leaseId: token.leaseId,
            observedStatus: res?.status ?? "not_found",
            confirmedQuarantined: false,
            detail: `Expected recovery_blocked but observed ${res?.status ?? "undefined"}.`
          });
        }
      } catch (err) {
        dispositions.push({
          leaseId: token.leaseId,
          observedStatus: "unknown",
          confirmedQuarantined: false,
          detail: redactSecretsFromText(err instanceof Error ? err.message : String(err))
        });
      }
    }

    return {
      allConfirmed:
        dispositions.length > 0 && dispositions.every((d) => d.confirmedQuarantined),
      dispositions
    };
  }

  async #releaseLeaseBestEffort(claim: ScheduledTaskClaim, actor: string): Promise<boolean> {
    try {
      const protectedLeases = [
        claim.slot.lease,
        ...(claim.slot.branchLease !== undefined ? [claim.slot.branchLease] : [])
      ];
      const mgr = this.#deps.leaseManager as unknown as {
        releaseMultipleResourceLeasesAtomically?: (
          tokens: readonly (typeof claim.slot.lease | NonNullable<typeof claim.slot.branchLease>)[],
          releaseActor: string
        ) => Promise<unknown>;
      };
      if (
        protectedLeases.length > 1 &&
        typeof mgr.releaseMultipleResourceLeasesAtomically === "function"
      ) {
        await mgr.releaseMultipleResourceLeasesAtomically(protectedLeases, actor);
      } else {
        await this.#deps.leaseManager.releaseClaimedLease(claim.slot.lease, actor);
      }
      return true;
    } catch {
      return false;
    }
  }
}
