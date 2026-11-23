import {
  evaluatePreCallBudget,
  redactSecretsFromText,
  type AttemptBudgetPolicy,
  type CommitTaskChangesResult,
  type DependencyReleaseEligibility,
  type FailureClassCategory,
  type HandleFailedAttemptInput,
  type HandleFailedAttemptResult,
  type LeaseHeartbeatHandle,
  type StaticCheckRunResult,
  type StatelessTaskPacket,
  type TaskState,
  type ToolExecutionStatus,
  type TrustedUnityOperationReceipt
} from "@game-factory/core";
import type { AntigravityTaskExecutionResult } from "../antigravity/index.js";
import type { CodexTaskExecutionResult } from "../codex/index.js";
import {
  composeStatelessTaskPrompt,
  measurePromptCacheTelemetry,
  resolveModelTier,
  type PromptCacheTelemetrySnapshot,
  type ResolvedModelTierDecision
} from "../prompts/index.js";
import { WorkerExecutorError, type WorkerExecutorErrorCode } from "./errors.js";
import type {
  ExecuteClaimedCodeSceneTaskInput,
  StatelessWorkerDependencies,
  StatelessWorkerRunMetadata,
  StatelessWorkerRunResult
} from "./types.js";

const DEFAULT_POLICY_VERSION = "1.0";
const DEFAULT_LEASE_HEARTBEAT_TTL_MS = 5 * 60 * 1000;

function sanitizeErrorText(error: unknown, knownSecrets?: readonly string[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecretsFromText(raw, knownSecrets);
}

export function defaultToolAllowlistForHandler(handler: "codex" | "antigravity"): readonly string[] {
  if (handler === "codex") {
    return ["codex_workspace_write", "unity_editor_builder"];
  }
  return ["antigravity_small_task", "apply_patch"];
}

function isConcreteSingleFilePattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.includes("*") &&
    !trimmed.includes("?") &&
    !trimmed.endsWith("/")
  );
}

function mapCodexStatusToToolStatus(
  status: CodexTaskExecutionResult["status"]
): ToolExecutionStatus {
  if (status === "COMPLETED") {
    return "succeeded";
  }
  if (status === "BLOCKED" || status === "CANCELLED") {
    return "blocked";
  }
  return "failed";
}

function mapAntigravityStatusToToolStatus(
  status: AntigravityTaskExecutionResult["status"]
): ToolExecutionStatus {
  if (status === "COMPLETED") {
    return "succeeded";
  }
  if (status === "BLOCKED" || status === "ACTION_REQUIRED" || status === "CANCELLED") {
    return "blocked";
  }
  return "failed";
}

function resolveProviderFailureCategory(
  explicitCategory: FailureClassCategory | null,
  status: string,
  heartbeatFailed: boolean
): FailureClassCategory {
  if (heartbeatFailed) {
    return "lease_or_recovery_error";
  }
  if (explicitCategory !== null) {
    return explicitCategory;
  }
  if (status === "BLOCKED" || status === "ACTION_REQUIRED" || status === "CANCELLED") {
    return "lease_or_recovery_error";
  }
  return "unknown_fatal";
}

function buildCommitSummary(taskKey: string, title: string, handler: "codex" | "antigravity"): string {
  const cleanTitle = title.replace(/\s+/g, " ").trim().slice(0, 72);
  return `${taskKey}: ${cleanTitle} (${handler})`;
}

/**
 * Stateless per-task Code & Scene Worker (FCT-P1-08).
 *
 * Enforces the complete single-task execution lifecycle:
 * 1. Rejects non-LLM handlers (`asset_script`, `ci_build`) fail-closed and enforces single-worker routing (ADR-06).
 * 2. Verifies exact immutable human spec approval (P1-02 / P0-05).
 * 3. Prepares isolated fixed worktree slot (`feat/<feature-id>`, preserving `Library/`) and captures `before_task_ref`.
 * 4. Maintains active lease heartbeat & AbortSignal fencing across provider execution and Unity batchmode compilation.
 * 5. Transitions `Ready -> Running`, builds a fresh stateless P0-09 task packet, resolves P1-07 model tier & stable prefix,
 *    and checks P0-10 pre-call budget BEFORE invoking any LLM.
 * 6. Invokes exactly ONE provider (`codex` OR `antigravity`), records usage (never fabricating 0 tokens), and runs optional
 *    authorized Unity Editor Builder hooks (ADR-08).
 * 7. Transitions `Running -> Static Check` and executes authoritative P0-12 Guardrails -> Roslyn -> Unity compile.
 * 8. On Static Check PASS: persists pass -> commits authorized files via P0-08 GuardedCommitPolicy -> transitions
 *    `Static Check -> Human Review` with required `commitSha` (H-05). Never self-approves Human Review!
 * 9. On failure/block: records failure + runs P0-10 retry/block resolution (never committing failed/blocked code),
 *    and always stops heartbeat + releases slot lease cleanly in `finally`.
 */
export class StatelessCodeSceneWorker {
  readonly #deps: StatelessWorkerDependencies;

  public constructor(deps: StatelessWorkerDependencies) {
    this.#deps = deps;
  }

  public async executeClaimedTask(
    input: ExecuteClaimedCodeSceneTaskInput
  ): Promise<StatelessWorkerRunResult> {
    const startedMs = Date.now();
    const startedAtUtc = new Date(startedMs).toISOString();
    const { claim } = input;
    const { task, attempt, slot } = claim;

    let worktreePath: string | null = null;
    let unityProjectPath: string | null = null;
    let gitBranch: string | null = slot.gitBranch;
    let beforeTaskRef: string | null = attempt.beforeTaskRef ?? null;
    let modelTier: ResolvedModelTierDecision | null = null;
    let packet: StatelessTaskPacket | null = null;
    let stablePrefixHash: string | null = null;
    let promptCacheTelemetry: PromptCacheTelemetrySnapshot | null = null;
    let codexResult: CodexTaskExecutionResult | null = null;
    let antigravityResult: AntigravityTaskExecutionResult | null = null;
    let staticCheckResult: StaticCheckRunResult | null = null;
    let commitRecord: CommitTaskChangesResult | null = null;
    let retryResolution: HandleFailedAttemptResult | null = null;
    let dependencyEligibility: DependencyReleaseEligibility | null = null;

    let heartbeat: LeaseHeartbeatHandle | null = null;
    let leaseReleased = false;
    let leaseRetainedForRecovery = false;
    let activeTaskState: TaskState = task.currentState;
    let enteredRunning = false;
    let enteredStaticCheck = false;
    let worktreePreparedAtMs: number | null = null;

    const buildMetadata = (): StatelessWorkerRunMetadata => {
      const finishedMs = Date.now();
      return {
        projectId: slot.projectId,
        featureRecordId: slot.featureRecordId,
        featureId: input.featureId,
        specRevisionId: task.specRevisionId,
        specRevision: claim.specRevision,
        snapshotHash: claim.snapshotHash,
        taskId: task.id,
        taskKey: task.taskKey,
        taskRunId: attempt.taskRunId,
        attemptId: attempt.id,
        attemptNumber: attempt.attemptNumber,
        attemptKind: attempt.attemptKind,
        slotId: slot.slotId,
        worktreePath,
        unityProjectPath,
        gitBranch,
        beforeTaskRef,
        startedAtUtc,
        finishedAtUtc: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs)
      };
    };

    const makeResult = (params: {
      readonly status: StatelessWorkerRunResult["status"];
      readonly finalTaskState: TaskState | null;
      readonly finalTaskStateConfirmed?: boolean;
      readonly summary: string;
      readonly errorCode: WorkerExecutorErrorCode | string | null;
    }): StatelessWorkerRunResult => ({
      status: params.status,
      finalTaskState: params.finalTaskState,
      ...(params.finalTaskStateConfirmed !== undefined
        ? { finalTaskStateConfirmed: params.finalTaskStateConfirmed }
        : {}),
      summary: params.summary,
      errorCode: params.errorCode,
      metadata: buildMetadata(),
      modelTier,
      packetHash: packet?.packetHash ?? null,
      stablePrefixHash,
      promptCacheTelemetry,
      codexResult,
      antigravityResult,
      staticCheckResult,
      commitRecord,
      retryResolution,
      dependencyEligibility,
      leaseReleased,
      ...(leaseRetainedForRecovery ? { leaseRetainedForRecovery: true } : {}),
      humanReviewCompleted: false
    });

    const stopHeartbeatSafely = async (): Promise<void> => {
      if (heartbeat !== null) {
        try {
          await heartbeat.stop();
        } catch {
          // Best-effort heartbeat timer shutdown.
        }
      }
    };

    const blockLeasesForRecovery = async (
      reason: string
    ): Promise<{
      readonly allConfirmed: boolean;
      readonly dispositions: readonly {
        readonly leaseId: string;
        readonly observedStatus: string;
        readonly confirmedQuarantined: boolean;
        readonly detail: string;
      }[];
    }> => {
      leaseRetainedForRecovery = true;
      leaseReleased = false;
      await stopHeartbeatSafely();
      const mgr = this.#deps.leaseManager as unknown as {
        markResourceLeaseRecoveryBlocked?: (
          claim: typeof slot.lease | NonNullable<typeof slot.branchLease>,
          blockReason: string,
          actor: string
        ) => Promise<{ readonly status?: string; readonly fencingToken?: number } | undefined>;
      };
      const claimToken = heartbeat?.currentClaim ?? slot.lease;
      const protectedLeases = [
        claimToken,
        ...(slot.branchLease !== undefined ? [slot.branchLease] : [])
      ].sort((a, b) => (a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0));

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
            detail: "leaseManager does not support markResourceLeaseRecoveryBlocked; lease retained unreleased."
          });
          continue;
        }
        try {
          const updated = await mgr.markResourceLeaseRecoveryBlocked(token, reason, input.actor);
          if (updated !== undefined && updated.status === "recovery_blocked") {
            dispositions.push({
              leaseId: token.leaseId,
              observedStatus: "recovery_blocked",
              confirmedQuarantined: true,
              detail: "Confirmed recovery_blocked."
            });
          } else {
            dispositions.push({
              leaseId: token.leaseId,
              observedStatus: updated?.status ?? "not_found",
              confirmedQuarantined: false,
              detail: `Expected recovery_blocked but observed ${updated?.status ?? "undefined"}.`
            });
          }
        } catch (err) {
          dispositions.push({
            leaseId: token.leaseId,
            observedStatus: "unknown",
            confirmedQuarantined: false,
            detail: sanitizeErrorText(err, input.knownSecrets)
          });
        }
      }

      return {
        allConfirmed:
          dispositions.length > 0 && dispositions.every((d) => d.confirmedQuarantined),
        dispositions
      };
    };

    const releaseLeaseSafely = async (): Promise<void> => {
      await stopHeartbeatSafely();
      if (leaseRetainedForRecovery || heartbeat?.failed === true) {
        // Conditional lease disposition (P4-T04): NEVER release uncertain or expired leases!
        leaseReleased = false;
        return;
      }
      if (!leaseReleased) {
        const claimToken = heartbeat?.currentClaim ?? slot.lease;
        const protectedLeases = [
          claimToken,
          ...(slot.branchLease !== undefined ? [slot.branchLease] : [])
        ];
        try {
          const mgr = this.#deps.leaseManager as unknown as {
            releaseMultipleResourceLeasesAtomically?: (
              tokens: readonly (typeof slot.lease | NonNullable<typeof slot.branchLease>)[],
              releaseActor: string
            ) => Promise<unknown>;
          };
          if (
            protectedLeases.length > 1 &&
            typeof mgr.releaseMultipleResourceLeasesAtomically === "function"
          ) {
            await mgr.releaseMultipleResourceLeasesAtomically(protectedLeases, input.actor);
          } else {
            await this.#deps.leaseManager.releaseClaimedLease(claimToken, input.actor);
            if (slot.branchLease !== undefined) {
              await this.#deps.leaseManager.releaseResourceLease(slot.branchLease, input.actor);
            }
          }
          leaseReleased = true;
        } catch (releaseErr) {
          leaseReleased = false;
          await blockLeasesForRecovery(
            `Atomic multi-lease release failed: ${sanitizeErrorText(releaseErr, input.knownSecrets)}`
          );
        }
      }
    };

    const failAndResolveInDb = async (params: {
      readonly fromState: "Running" | "Static Check";
      readonly failureCategory: FailureClassCategory;
      readonly failureReason: string;
      readonly errorCode: WorkerExecutorErrorCode | string;
      readonly errorSlice?: string | null;
      readonly staticCheckStatus?: "fail" | "blocked";
      readonly stateHealthy: boolean;
    }): Promise<StatelessWorkerRunResult> => {
      const sanitizedReason = redactSecretsFromText(params.failureReason, input.knownSecrets);
      const sanitizedSlice =
        params.errorSlice !== undefined && params.errorSlice !== null
          ? redactSecretsFromText(params.errorSlice, input.knownSecrets)
          : null;

      await this.#deps.workflow.recordFailure({
        taskId: task.id,
        attemptId: attempt.id,
        expectedSpecRevisionId: task.specRevisionId,
        expectedFromState: params.fromState,
        actor: input.actor,
        failureReason: sanitizedReason,
        ...(sanitizedSlice !== null ? { errorSlice: sanitizedSlice } : {}),
        ...(params.staticCheckStatus !== undefined
          ? { staticCheckStatus: params.staticCheckStatus }
          : {})
      });
      activeTaskState = "Failed";

      const runResolution = async (
        rollbackClean: boolean,
        rollbackReason?: string
      ): Promise<HandleFailedAttemptResult> => {
        const effectiveHealthy =
          params.stateHealthy && rollbackClean && !(heartbeat?.failed ?? false);
        const fullReason =
          rollbackClean || rollbackReason === undefined
            ? sanitizedReason
            : `${sanitizedReason} | Rollback blocked: ${rollbackReason}`;
        const resolved = await this.#deps.budgetCoordinator.resolveFailedAttemptWithBudget({
          taskId: task.id,
          failedAttemptId: attempt.id,
          expectedSpecRevisionId: task.specRevisionId,
          expectedSpecRevision: claim.specRevision,
          expectedSnapshotHash: claim.snapshotHash,
          actor: input.actor,
          failureCategory: rollbackClean ? params.failureCategory : "lease_or_recovery_error",
          failureReason: fullReason,
          retryAttemptIdempotencyKey: `retry:${attempt.id}:${attempt.attemptNumber + 1}`,
          beforeTaskRef,
          ...(input.taskLifetimeMaxTokens !== undefined
            ? { taskLifetimeMaxTokens: input.taskLifetimeMaxTokens }
            : {}),
          ...(input.taskLifetimeMaxTurns !== undefined
            ? { taskLifetimeMaxTurns: input.taskLifetimeMaxTurns }
            : {}),
          stateHealthy: effectiveHealthy
        });
        retryResolution = resolved;
        activeTaskState = resolved.workflowResult.task.currentState;
        return resolved;
      };

      // Automated supervised fenced rollback when worktree was prepared and manager supports P4-T04.
      if (
        worktreePath !== null &&
        beforeTaskRef !== null &&
        typeof this.#deps.worktreeManager.rollbackFailedTaskUnderFencedLease === "function"
      ) {
        // REAUDIT-F03-01: keep uncommitted Phase C resolution strictly isolated inside this local
        // holder so outer `retryResolution` and `activeTaskState` are NEVER mutated until Phase C
        // commits (`rollbackOutcome.status === "rolled_back_clean"`).
        const phaseCState: {
          pendingInTx: HandleFailedAttemptResult | null;
          committedFallback: HandleFailedAttemptResult | null;
        } = {
          pendingInTx: null,
          committedFallback: null
        };
        let rollbackOutcome;
        try {
          rollbackOutcome = await this.#deps.worktreeManager.rollbackFailedTaskUnderFencedLease({
            slot: {
              ...slot,
              lease: heartbeat?.currentClaim ?? slot.lease
            },
            specRevisionId: task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            taskId: task.id,
            taskKey: task.taskKey,
            attemptId: attempt.id,
            beforeTaskRef,
            actor: input.actor,
            confirmNoUserChanges: true,
            taskProvenance: {
              authorizedScope: task.scope,
              cleanBeforeTaskStart: true,
              preExistingUntrackedPaths: [],
              ...(worktreePreparedAtMs !== null ? { taskStartedAtMs: worktreePreparedAtMs } : {})
            },
            ...(heartbeat !== null ? { abortSignal: heartbeat.signal } : {}),
            failureReason: sanitizedReason,
            resolveTask: async ({ rollbackClean, rollbackReason, tx, deferAuditEvent }) => {
              const coordinatorWithTx = this.#deps.budgetCoordinator as unknown as {
                resolveFailedAttemptWithBudgetInTransaction?: (
                  arg: HandleFailedAttemptInput,
                  txExecutor: NonNullable<typeof tx>
                ) => Promise<{
                  readonly classification: HandleFailedAttemptResult["classification"];
                  readonly usage: HandleFailedAttemptResult["usage"];
                  readonly cycle: HandleFailedAttemptResult["cycle"];
                  readonly taskLifetimeUsage: HandleFailedAttemptResult["taskLifetimeUsage"];
                  readonly workflowResult: {
                    readonly decision: HandleFailedAttemptResult["workflowResult"]["decision"];
                    readonly task: HandleFailedAttemptResult["workflowResult"]["task"];
                    readonly newAttempt?: HandleFailedAttemptResult["workflowResult"]["newAttempt"];
                    readonly deferredAuditEvent: import("@game-factory/core").AppendAuditEventInput;
                  };
                }>;
              };
              if (
                tx !== undefined &&
                deferAuditEvent === true &&
                typeof coordinatorWithTx.resolveFailedAttemptWithBudgetInTransaction === "function"
              ) {
                const effectiveHealthy =
                  params.stateHealthy && rollbackClean && !(heartbeat?.failed ?? false);
                const fullReason =
                  rollbackClean || rollbackReason === undefined
                    ? sanitizedReason
                    : `${sanitizedReason} | Rollback blocked: ${rollbackReason}`;
                const inTxResolved = await coordinatorWithTx.resolveFailedAttemptWithBudgetInTransaction(
                  {
                    taskId: task.id,
                    failedAttemptId: attempt.id,
                    expectedSpecRevisionId: task.specRevisionId,
                    expectedSpecRevision: claim.specRevision,
                    expectedSnapshotHash: claim.snapshotHash,
                    actor: input.actor,
                    failureCategory: rollbackClean ? params.failureCategory : "lease_or_recovery_error",
                    failureReason: fullReason,
                    retryAttemptIdempotencyKey: `retry:${attempt.id}:${attempt.attemptNumber + 1}`,
                    beforeTaskRef,
                    ...(input.taskLifetimeMaxTokens !== undefined
                      ? { taskLifetimeMaxTokens: input.taskLifetimeMaxTokens }
                      : {}),
                    ...(input.taskLifetimeMaxTurns !== undefined
                      ? { taskLifetimeMaxTurns: input.taskLifetimeMaxTurns }
                      : {}),
                    stateHealthy: effectiveHealthy
                  },
                  tx
                );
                // Stage ONLY in local uncommitted holder; do NOT touch outer retryResolution/activeTaskState!
                phaseCState.pendingInTx = {
                  ...inTxResolved,
                  workflowResult: {
                    decision: inTxResolved.workflowResult.decision,
                    task: inTxResolved.workflowResult.task,
                    ...(inTxResolved.workflowResult.newAttempt !== undefined
                      ? { newAttempt: inTxResolved.workflowResult.newAttempt }
                      : {}),
                    auditEvent: {
                      id: "deferred-phase-c-audit",
                      projectId: task.projectId,
                      featureRecordId: task.featureRecordId,
                      specRevisionId: task.specRevisionId,
                      taskId: task.id,
                      attemptId: attempt.id,
                      reviewActionId: null,
                      eventType: inTxResolved.workflowResult.deferredAuditEvent.eventType,
                      actor: input.actor,
                      payload: inTxResolved.workflowResult.deferredAuditEvent.payload ?? {},
                      createdAt: new Date().toISOString()
                    }
                  }
                };
                return {
                  finalTaskState: inTxResolved.workflowResult.task.currentState,
                  canRetry: inTxResolved.workflowResult.decision.canRetry,
                  deferredAuditEvents: [inTxResolved.workflowResult.deferredAuditEvent]
                };
              }

              // Standalone committed non-tx resolution (used when rollback failed before Phase C).
              const resolved = await runResolution(rollbackClean, rollbackReason);
              phaseCState.committedFallback = resolved;
              return {
                finalTaskState: resolved.workflowResult.task.currentState,
                canRetry: resolved.workflowResult.decision.canRetry
              };
            }
          });
        } catch (rollbackError) {
          // Discard any uncommitted Phase C resolution!
          phaseCState.pendingInTx = null;
          const rollbackMsg = sanitizeErrorText(rollbackError, input.knownSecrets);
          await blockLeasesForRecovery(`Fenced rollback threw error: ${rollbackMsg}`);
          let observedFinalState: TaskState | null = null;
          let observedStateConfirmed = false;
          if (phaseCState.committedFallback === null) {
            try {
              const resolvedBlocked = await runResolution(false, rollbackMsg);
              phaseCState.committedFallback = resolvedBlocked;
              observedFinalState = resolvedBlocked.workflowResult.task.currentState;
              observedStateConfirmed = true;
            } catch {
              retryResolution = null;
              try {
                const dbTask = await this.#deps.repos.tasks.getTaskById(task.id);
                if (dbTask !== undefined) {
                  observedFinalState = dbTask.currentState;
                  observedStateConfirmed = true;
                }
              } catch {
                observedFinalState = null;
                observedStateConfirmed = false;
              }
            }
          } else {
            observedFinalState = phaseCState.committedFallback.workflowResult.task.currentState;
            observedStateConfirmed = true;
          }
          return makeResult({
            status: "BLOCKED",
            finalTaskState: observedFinalState,
            finalTaskStateConfirmed: observedStateConfirmed,
            summary: `${sanitizedReason} -> Rollback failed (${rollbackMsg}); lease retained as recovery_blocked.`,
            errorCode: params.errorCode
          });
        }

        await stopHeartbeatSafely();
        if (rollbackOutcome.status === "rolled_back_clean") {
          leaseReleased = rollbackOutcome.leasesReleased;
          leaseRetainedForRecovery = false;
          // Phase C committed cleanly: promote pending in-tx resolution!
          if (phaseCState.pendingInTx !== null) {
            retryResolution = phaseCState.pendingInTx;
          } else if (phaseCState.committedFallback !== null) {
            retryResolution = phaseCState.committedFallback;
          }
          const resolvedTaskState: TaskState | null =
            rollbackOutcome.finalTaskState ??
            retryResolution?.workflowResult.task.currentState ??
            activeTaskState;
          if (resolvedTaskState !== null) {
            activeTaskState = resolvedTaskState;
          }
          const canRetry =
            retryResolution !== null &&
            retryResolution.workflowResult.decision.canRetry &&
            resolvedTaskState === "Ready";
          return makeResult({
            status: canRetry ? "RETRY_SCHEDULED" : "BLOCKED",
            finalTaskState: resolvedTaskState,
            finalTaskStateConfirmed: resolvedTaskState !== null,
            summary: `${sanitizedReason} -> ${retryResolution?.workflowResult.decision.reason ?? rollbackOutcome.reason}`,
            errorCode: params.errorCode
          });
        }

        // Uncertain or unconfirmed rollback (`recovery_blocked` or `recovery_unconfirmed`):
        // NEVER release leases, NEVER schedule retry, and NEVER leak uncommitted Phase C `Ready` state!
        phaseCState.pendingInTx = null;
        retryResolution = phaseCState.committedFallback;
        leaseReleased = false;
        leaseRetainedForRecovery = true;
        const truthfulFinalState: TaskState | null = rollbackOutcome.finalTaskState;
        if (truthfulFinalState !== null) {
          activeTaskState = truthfulFinalState;
        }
        return makeResult({
          status: "BLOCKED",
          finalTaskState: truthfulFinalState,
          finalTaskStateConfirmed: truthfulFinalState !== null,
          summary: `${sanitizedReason} -> Rollback ${rollbackOutcome.status} (${rollbackOutcome.reason}); protected lease(s) not released.`,
          errorCode: rollbackOutcome.errorCode ?? params.errorCode
        });
      }

      // Fallback when worktree was never prepared or mock manager omits fenced rollback:
      const resolved = await runResolution(!(heartbeat?.failed ?? false));
      const resolvedState: TaskState = resolved.workflowResult.task.currentState;
      activeTaskState = resolvedState;
      const outcomeStatus =
        resolved.workflowResult.decision.canRetry && resolvedState === "Ready"
          ? "RETRY_SCHEDULED"
          : "BLOCKED";

      if (heartbeat?.failed === true) {
        await blockLeasesForRecovery(sanitizedReason);
      } else {
        await releaseLeaseSafely();
      }
      return makeResult({
        status: outcomeStatus,
        finalTaskState: activeTaskState,
        summary: `${sanitizedReason} -> ${resolved.workflowResult.decision.reason}`,
        errorCode: params.errorCode
      });
    };

    try {
      // 1. Validate handler & task kind (strictly code_scene + codex|antigravity; zero-LLM tasks rejected).
      if (
        task.kind !== "code_scene" ||
        (task.handler !== "codex" && task.handler !== "antigravity")
      ) {
        throw new WorkerExecutorError(
          "WKR_UNSUPPORTED_HANDLER",
          `StatelessCodeSceneWorker only executes kind="code_scene" with handler="codex" or "antigravity" (received kind="${task.kind}", handler="${task.handler}").`
        );
      }
      const handler: "codex" | "antigravity" = task.handler;

      if (
        (handler === "codex" && task.complexity !== "core_complex") ||
        (handler === "antigravity" && task.complexity !== "small_local")
      ) {
        throw new WorkerExecutorError(
          "WKR_UNSUPPORTED_HANDLER",
          `Handler/complexity mismatch for task "${task.taskKey}": handler="${handler}" requires complexity="${handler === "codex" ? "core_complex" : "small_local"}" (received "${task.complexity}").`
        );
      }

      if (handler === "codex" && this.#deps.codexExecutor === undefined) {
        throw new WorkerExecutorError(
          "WKR_PROVIDER_NOT_CONFIGURED",
          `Task "${task.taskKey}" requires handler="codex", but no CodexTaskExecutor was configured.`
        );
      }
      if (handler === "antigravity" && this.#deps.antigravityExecutor === undefined) {
        throw new WorkerExecutorError(
          "WKR_PROVIDER_NOT_CONFIGURED",
          `Task "${task.taskKey}" requires handler="antigravity", but no AntigravityTaskExecutor was configured.`
        );
      }

      // 2. Verify exact immutable human spec approval before preparing worktree or running anything.
      try {
        await this.#deps.workflow.assertSpecRevisionApproved(
          task.specRevisionId,
          claim.specRevision,
          claim.snapshotHash,
          undefined,
          {
            expectedProjectId: slot.projectId,
            expectedFeatureRecordId: slot.featureRecordId
          }
        );
      } catch (error) {
        throw new WorkerExecutorError(
          "WKR_SPEC_NOT_APPROVED",
          `Refusing to execute task "${task.taskKey}": ${sanitizeErrorText(error, input.knownSecrets)}`,
          error
        );
      }

      // 3. Prepare persistent isolated worktree on feat/<feature-id> (preserves Library/) and capture before_task_ref.
      let prepared;
      try {
        prepared = await this.#deps.worktreeManager.prepareTaskOnFeatureBranch({
          slot,
          featureId: input.featureId,
          taskRunId: attempt.taskRunId,
          actor: input.actor,
          ...(input.ownerPid !== undefined ? { ownerPid: input.ownerPid } : {}),
          ...(input.ownerHostname !== undefined ? { ownerHostname: input.ownerHostname } : {})
        });
      } catch (error) {
        throw new WorkerExecutorError(
          "WKR_WORKTREE_PREP_FAILED",
          `Failed to prepare worktree slot "${slot.slotId}" for task "${task.taskKey}": ${sanitizeErrorText(error, input.knownSecrets)}`,
          error
        );
      }

      worktreePath = prepared.worktreePath;
      unityProjectPath = prepared.unityProjectPath;
      gitBranch = prepared.branchName;
      beforeTaskRef = prepared.beforeTaskRef;
      worktreePreparedAtMs = Date.now();

      // 4. Start active lease heartbeat so long provider runs and Unity compilation stay fenced & alive.
      heartbeat = this.#deps.leaseManager.startLeaseHeartbeat(slot.lease, {
        ttlMs: input.leaseHeartbeatTtlMs ?? DEFAULT_LEASE_HEARTBEAT_TTL_MS
      });

      // 5. Transition Ready -> Running atomically with lease fencing check.
      await this.#deps.scheduler.startClaimedTask({
        claim,
        actor: input.actor,
        beforeTaskRef
      });
      enteredRunning = true;
      activeTaskState = "Running";

      // 6. Build fresh stateless P0-09 task packet (latest single rework feedback or bounded compile_retry errorSlice).
      const policyVersion = input.policyVersion ?? DEFAULT_POLICY_VERSION;
      packet = await this.#deps.packetBuilder.buildTaskPacket({
        worktreePath,
        taskId: task.id,
        attemptId: attempt.id,
        expectedSpecRevisionId: task.specRevisionId,
        expectedSpecRevision: claim.specRevision,
        expectedSnapshotHash: claim.snapshotHash,
        policyVersion,
        unityEditorVersion: input.unityEditorVersion,
        toolAllowlist: defaultToolAllowlistForHandler(handler),
        ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
      });

      // 7. Resolve P1-07 deterministic model tier and stable prompt prefix identity.
      modelTier = resolveModelTier({
        kind: packet.kind,
        complexity: packet.complexity,
        handler: packet.handler,
        factoryConfig: this.#deps.factoryConfig,
        ...(input.modelTierOverrides !== undefined ? { overrides: input.modelTierOverrides } : {})
      });

      const composedPrompt = composeStatelessTaskPrompt({
        providerFamily: handler,
        featureId: input.featureId,
        packet,
        promptCachingConfigured: modelTier.promptCachingEnabled,
        ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
      });
      stablePrefixHash = composedPrompt.identity.stablePrefixHash;

      // 8. Load current-cycle + lifetime usage and enforce P0-10 pre-call budget BEFORE invoking any LLM.
      const budgetSummary = await this.#deps.budgetCoordinator.loadTaskBudgetUsageSummary({
        taskId: task.id,
        attemptId: attempt.id,
        expectedSpecRevisionId: task.specRevisionId
      });

      const budgetPolicy: AttemptBudgetPolicy = {
        handler,
        maxTokens: packet.budgetPolicy.maxTokens,
        maxTurns: packet.budgetPolicy.maxTurns,
        maxCompileRetries: packet.budgetPolicy.compileRetries,
        ...(input.taskLifetimeMaxTokens !== undefined
          ? { taskLifetimeMaxTokens: input.taskLifetimeMaxTokens }
          : {}),
        ...(input.taskLifetimeMaxTurns !== undefined
          ? { taskLifetimeMaxTurns: input.taskLifetimeMaxTurns }
          : {})
      };

      const preCallDecision = evaluatePreCallBudget({
        policy: budgetPolicy,
        accumulated: budgetSummary.currentCycleUsage,
        taskLifetimeAccumulated: budgetSummary.taskLifetimeUsage,
        stateHealthy: !heartbeat.failed && budgetSummary.unattributedLlmUsageCount === 0
      });

      if (!preCallDecision.allowed) {
        return await failAndResolveInDb({
          fromState: "Running",
          failureCategory: "budget_exceeded",
          failureReason: `Pre-call budget gate blocked "${task.taskKey}": ${preCallDecision.reason}`,
          errorCode: "WKR_BUDGET_EXCEEDED",
          stateHealthy: false
        });
      }

      // 9. Execute EXACTLY ONE provider adapter (single-worker routing; NEVER dual-LLM chaining).
      let providerSucceeded = false;
      let providerFailureSummary = "";
      let providerErrorCode: string = "WKR_INVALID_INPUT";
      let providerFailureCategory: FailureClassCategory = "unknown_fatal";
      let providerDiagnostics: string | null = null;

      if (handler === "codex") {
        codexResult = await this.#deps.codexExecutor!.executeTask({
          projectId: slot.projectId,
          featureRecordId: slot.featureRecordId,
          featureId: input.featureId,
          packet,
          worktreePath,
          leaseClaim: heartbeat.currentClaim,
          accumulatedCycleUsage: budgetSummary.currentCycleUsage,
          taskLifetimeUsage: budgetSummary.taskLifetimeUsage,
          ...(input.taskLifetimeMaxTokens !== undefined || input.taskLifetimeMaxTurns !== undefined
            ? {
                budgetPolicyOverride: {
                  ...(input.taskLifetimeMaxTokens !== undefined
                    ? { taskLifetimeMaxTokens: input.taskLifetimeMaxTokens }
                    : {}),
                  ...(input.taskLifetimeMaxTurns !== undefined
                    ? { taskLifetimeMaxTurns: input.taskLifetimeMaxTurns }
                    : {})
                }
              }
            : {}),
          abortSignal: heartbeat.signal,
          actor: input.actor,
          ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
        });

        await this.#deps.budgetCoordinator.recordAttemptUsage({
          projectId: slot.projectId,
          featureRecordId: slot.featureRecordId,
          specRevisionId: task.specRevisionId,
          taskId: task.id,
          attemptId: attempt.id,
          costCategory: "llm",
          handler: "codex",
          provider: codexResult.provider,
          model: codexResult.model,
          toolName: "codex_sdk",
          metrics: codexResult.usage.metrics,
          executionStatus: mapCodexStatusToToolStatus(codexResult.status),
          idempotencyKey: `worker:${attempt.id}:codex`
        });

        promptCacheTelemetry = measurePromptCacheTelemetry({
          identity: composedPrompt.identity,
          cacheEligibility: composedPrompt.cacheEligibility,
          inputTokens: codexResult.usage.metrics.inputTokens,
          cachedInputTokens: codexResult.usage.metrics.cachedInputTokens
        });

        providerSucceeded = codexResult.status === "COMPLETED";
        providerFailureSummary = codexResult.summary;
        providerErrorCode = codexResult.errorCode ?? "CDX_EXECUTION_FAILED";
        providerFailureCategory = resolveProviderFailureCategory(
          codexResult.failureCategory,
          codexResult.status,
          heartbeat.failed
        );
        providerDiagnostics = codexResult.diagnostics;
      } else {
        const defaultTargetFiles =
          input.antigravityRequest?.targetFiles ??
          packet.allowedPaths.filter(isConcreteSingleFilePattern);

        if (defaultTargetFiles.length === 0) {
          return await failAndResolveInDb({
            fromState: "Running",
            failureCategory: "guardrail_violation",
            failureReason: `Antigravity small_local task "${task.taskKey}" requires explicit concrete targetFiles (none provided and task.scope contains only wildcards).`,
            errorCode: "WKR_INVALID_INPUT",
            stateHealthy: false
          });
        }

        const agyReq = input.antigravityRequest;
        antigravityResult = await this.#deps.antigravityExecutor!.executeTask({
          projectId: slot.projectId,
          featureRecordId: slot.featureRecordId,
          featureId: input.featureId,
          packet,
          worktreePath,
          leaseClaim: heartbeat.currentClaim,
          targetFiles: defaultTargetFiles,
          operation: agyReq?.operation ?? "edit",
          ...(agyReq?.editKind !== undefined ? { editKind: agyReq.editKind } : {}),
          ...(agyReq?.apply !== undefined ? { apply: agyReq.apply } : { apply: true }),
          ...(agyReq?.expectedDiff !== undefined ? { expectedDiff: agyReq.expectedDiff } : {}),
          ...(agyReq?.requireHardProviderTokenCap !== undefined
            ? { requireHardProviderTokenCap: agyReq.requireHardProviderTokenCap }
            : {}),
          accumulatedCycleUsage: budgetSummary.currentCycleUsage,
          taskLifetimeUsage: budgetSummary.taskLifetimeUsage,
          ...(input.taskLifetimeMaxTokens !== undefined || input.taskLifetimeMaxTurns !== undefined
            ? {
                budgetPolicyOverride: {
                  ...(input.taskLifetimeMaxTokens !== undefined
                    ? { taskLifetimeMaxTokens: input.taskLifetimeMaxTokens }
                    : {}),
                  ...(input.taskLifetimeMaxTurns !== undefined
                    ? { taskLifetimeMaxTurns: input.taskLifetimeMaxTurns }
                    : {})
                }
              }
            : {}),
          abortSignal: heartbeat.signal,
          actor: input.actor,
          ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
        });

        await this.#deps.budgetCoordinator.recordAttemptUsage({
          projectId: slot.projectId,
          featureRecordId: slot.featureRecordId,
          specRevisionId: task.specRevisionId,
          taskId: task.id,
          attemptId: attempt.id,
          costCategory: "llm",
          handler: "antigravity",
          provider: "antigravity_mcp",
          model: antigravityResult.usage.modelUsed ?? modelTier.selectedModel,
          toolName: antigravityResult.toolName,
          metrics: antigravityResult.usage.metrics,
          executionStatus: mapAntigravityStatusToToolStatus(antigravityResult.status),
          idempotencyKey: `worker:${attempt.id}:antigravity`
        });

        promptCacheTelemetry = measurePromptCacheTelemetry({
          identity: composedPrompt.identity,
          cacheEligibility: composedPrompt.cacheEligibility,
          inputTokens: antigravityResult.usage.metrics.inputTokens,
          cachedInputTokens: antigravityResult.usage.metrics.cachedInputTokens
        });

        const editAppliedOrNotNeeded =
          antigravityResult.operation !== "edit" ||
          !antigravityResult.applyRequested ||
          antigravityResult.applied;
        providerSucceeded =
          antigravityResult.status === "COMPLETED" &&
          editAppliedOrNotNeeded &&
          !antigravityResult.uncertainWriteState;
        providerFailureSummary = antigravityResult.summary;
        providerErrorCode = antigravityResult.errorCode ?? "AGY_EXECUTION_FAILED";
        providerFailureCategory = resolveProviderFailureCategory(
          antigravityResult.failureCategory,
          antigravityResult.status,
          heartbeat.failed || antigravityResult.uncertainWriteState
        );
        providerDiagnostics = antigravityResult.diagnostics;
      }

      if (heartbeat.failed) {
        return await failAndResolveInDb({
          fromState: "Running",
          failureCategory: "lease_or_recovery_error",
          failureReason: `Lease heartbeat failed during ${handler} execution for "${task.taskKey}": ${sanitizeErrorText(heartbeat.failureError ?? "lease lost", input.knownSecrets)}`,
          errorCode: "WKR_LEASE_LOST",
          errorSlice: providerDiagnostics,
          stateHealthy: false
        });
      }

      if (!providerSucceeded) {
        return await failAndResolveInDb({
          fromState: "Running",
          failureCategory: providerFailureCategory,
          failureReason: `${handler} execution did not complete cleanly for "${task.taskKey}": ${providerFailureSummary}`,
          errorCode: providerErrorCode,
          errorSlice: providerDiagnostics,
          stateHealthy: !heartbeat.failed && providerFailureCategory !== "guardrail_violation"
        });
      }

      // 10. Optional authorized Unity Editor Builder step (ADR-08: never direct Unity YAML from TS).
      const unityReceipts: TrustedUnityOperationReceipt[] = [];
      if (input.unityBuilderStep !== undefined) {
        heartbeat.assertHealthy();
        const builderOutcome = await input.unityBuilderStep({
          worktreePath,
          unityProjectPath,
          packet,
          claim,
          actor: input.actor,
          abortSignal: heartbeat.signal
        });
        unityReceipts.push(...builderOutcome.receipts);

        if (builderOutcome.status !== "PASS" || heartbeat.failed) {
          return await failAndResolveInDb({
            fromState: "Running",
            failureCategory:
              builderOutcome.status === "FAIL" ? "compile_error" : "lease_or_recovery_error",
            failureReason: `Authorized Unity Editor Builder step ${builderOutcome.status} for "${task.taskKey}": ${builderOutcome.summary}`,
            errorCode: "WKR_STATIC_CHECK_BLOCKED",
            errorSlice: builderOutcome.errorSlice ?? null,
            stateHealthy: !heartbeat.failed && builderOutcome.status === "FAIL"
          });
        }
      }

      // 11. Transition Running -> Static Check and run authoritative P0-12 StaticCheckRunner.
      await this.#deps.workflow.enterStaticCheck({
        taskId: task.id,
        attemptId: attempt.id,
        expectedSpecRevisionId: task.specRevisionId,
        actor: input.actor
      });
      enteredStaticCheck = true;
      activeTaskState = "Static Check";

      staticCheckResult = await this.#deps.staticCheckRunner.run({
        projectId: slot.projectId,
        featureRecordId: slot.featureRecordId,
        specRevisionId: task.specRevisionId,
        taskId: task.id,
        taskKey: task.taskKey,
        attemptId: attempt.id,
        worktreePath,
        unityProjectPath,
        taskScope: task.scope,
        unityReceipts,
        actor: input.actor,
        ...(this.#deps.factoryConfig.unity.dotnetExecutablePath !== undefined
          ? { dotnetExecutablePath: this.#deps.factoryConfig.unity.dotnetExecutablePath }
          : {}),
        ...(this.#deps.factoryConfig.unity.executablePath !== undefined
          ? { unityExecutablePath: this.#deps.factoryConfig.unity.executablePath }
          : {}),
        ...(this.#deps.factoryConfig.unity.batchmodeTimeoutMs !== undefined
          ? { unityBatchmodeTimeoutMs: this.#deps.factoryConfig.unity.batchmodeTimeoutMs }
          : {}),
        ...(this.#deps.factoryConfig.unity.logDirectory !== undefined
          ? { unityLogDirectory: this.#deps.factoryConfig.unity.logDirectory }
          : {}),
        requireUnityCompile: input.requireUnityCompile ?? true,
        abortSignal: heartbeat.signal
      });

      // H-10 preservation: BLOCKED / NOT_VERIFIED is NEVER persisted as "fail" and NEVER auto-retried.
      if (staticCheckResult.overallOutcome !== "PASS" || !staticCheckResult.canCommit || heartbeat.failed) {
        const isCompileFailure = staticCheckResult.overallOutcome === "FAIL" && !heartbeat.failed;
        const persistedStaticStatus: "fail" | "blocked" = isCompileFailure ? "fail" : "blocked";
        const failureCategory: FailureClassCategory = isCompileFailure
          ? staticCheckResult.authoritativeStage === "scope_diff_guardrails"
            ? "guardrail_violation"
            : "compile_error"
          : "lease_or_recovery_error";

        return await failAndResolveInDb({
          fromState: "Static Check",
          failureCategory,
          failureReason: heartbeat.failed
            ? `Lease heartbeat failed during Static Check for "${task.taskKey}".`
            : `Static Check ended with ${staticCheckResult.overallOutcome} (${staticCheckResult.authoritativeStage}): ${staticCheckResult.summary}`,
          errorCode: heartbeat.failed ? "WKR_LEASE_LOST" : "WKR_STATIC_CHECK_BLOCKED",
          errorSlice: staticCheckResult.diagnostics?.formattedPayload ?? null,
          staticCheckStatus: persistedStaticStatus,
          stateHealthy: isCompileFailure && failureCategory === "compile_error"
        });
      }

      // 12. H-05 Exact Ordering: recordStaticCheckPass -> guarded Git commit -> completeStaticCheckPass (Human Review).
      await this.#deps.workflow.recordStaticCheckPass({
        taskId: task.id,
        attemptId: attempt.id,
        expectedSpecRevisionId: task.specRevisionId,
        actor: input.actor,
        staticCheckStatus: "pass",
        summary: staticCheckResult.summary
      });

      const allowCommit = input.commitChanges !== false;
      if (!allowCommit) {
        return await failAndResolveInDb({
          fromState: "Static Check",
          failureCategory: "guardrail_violation",
          failureReason: `Static Check PASSED for "${task.taskKey}", but guarded Git commit was not authorized (pass --commit to commit verified changes and enter Human Review).`,
          errorCode: "WKR_COMMIT_FAILED",
          staticCheckStatus: "blocked",
          stateHealthy: false
        });
      }

      let guardedCommit;
      try {
        guardedCommit = await this.#deps.commitPolicy.commitAuthorizedTaskChanges({
          slot: {
            ...slot,
            lease: heartbeat.currentClaim
          },
          taskId: task.id,
          taskKey: task.taskKey,
          taskRunId: attempt.taskRunId,
          attemptId: attempt.id,
          specRevisionId: task.specRevisionId,
          specRevision: claim.specRevision,
          staticCheckPassed: true,
          unityReceipts,
          commitSummary: buildCommitSummary(task.taskKey, task.title ?? packet.objective, handler),
          actor: input.actor
        });
      } catch (error) {
        return await failAndResolveInDb({
          fromState: "Static Check",
          failureCategory: "guardrail_violation",
          failureReason: `Guarded Git commit rejected for "${task.taskKey}": ${sanitizeErrorText(error, input.knownSecrets)}`,
          errorCode: "WKR_COMMIT_FAILED",
          staticCheckStatus: "blocked",
          stateHealthy: false
        });
      }

      commitRecord = guardedCommit.commit;

      const completed = await this.#deps.workflow.completeStaticCheckPass({
        taskId: task.id,
        attemptId: attempt.id,
        expectedSpecRevisionId: task.specRevisionId,
        actor: input.actor,
        staticCheckStatus: "pass",
        commitSha: commitRecord.commitSha,
        requireCommittedSha: true
      });
      activeTaskState = completed.task.currentState;
      dependencyEligibility = completed.dependencyEligibility;

      await releaseLeaseSafely();

      return makeResult({
        status: "HUMAN_REVIEW_PENDING",
        finalTaskState: activeTaskState,
        summary: `Task "${task.taskKey}" completed ${handler} execution, passed Static Check, committed ${commitRecord.commitSha.slice(0, 12)} on ${commitRecord.branchName}, and entered Human Review (pending explicit human approval).`,
        errorCode: null
      });
    } catch (error) {
      const errorCode =
        error instanceof WorkerExecutorError ? error.code : "WKR_INVALID_INPUT";
      const message = sanitizeErrorText(error, input.knownSecrets);

      if (enteredRunning && (activeTaskState === "Running" || activeTaskState === "Static Check")) {
        try {
          return await failAndResolveInDb({
            fromState: enteredStaticCheck ? "Static Check" : "Running",
            failureCategory: "unknown_fatal",
            failureReason: `Unhandled stateless worker exception for "${task.taskKey}": ${message}`,
            errorCode,
            ...(enteredStaticCheck ? { staticCheckStatus: "blocked" as const } : {}),
            stateHealthy: false
          });
        } catch {
          // Fall through to safe cleanup & error return if DB state transition itself failed.
        }
      }

      if (heartbeat?.failed === true || (enteredRunning && worktreePath !== null)) {
        // Heartbeat failure OR unhandled exception after entering Running with a prepared worktree
        // where rollback/resolution could not complete -> NEVER release lease blindly!
        await blockLeasesForRecovery(
          heartbeat?.failed === true
            ? `Lease heartbeat failed before worker exception exit: ${message}`
            : `Unhandled worker exception with uncertain worktree state: ${message}`
        );
      } else {
        await releaseLeaseSafely();
      }
      return makeResult({
        status: errorCode === "WKR_SPEC_NOT_APPROVED" || errorCode === "WKR_UNSUPPORTED_HANDLER"
          ? "BLOCKED"
          : "FAILED",
        finalTaskState: activeTaskState,
        summary: message,
        errorCode
      });
    } finally {
      // Conditional finalizer (P4-T04 + F03): ALWAYS stop heartbeat; NEVER release leases on
      // uncertainty or heartbeat failure — explicitly quarantine BOTH slot and branch leases!
      await stopHeartbeatSafely();
      if (!leaseReleased && !leaseRetainedForRecovery) {
        if (heartbeat?.failed === true) {
          await blockLeasesForRecovery(
            `Lease heartbeat failed before worker exit (${heartbeat.failureError?.message ?? "heartbeat lost"}); quarantining slot and companion branch lease(s).`
          );
        } else if (!enteredRunning || worktreePath === null) {
          await releaseLeaseSafely();
        } else {
          await blockLeasesForRecovery(
            "Worker exited with unreleased lease on prepared worktree; retaining recovery_blocked."
          );
        }
      }
    }
  }
}
