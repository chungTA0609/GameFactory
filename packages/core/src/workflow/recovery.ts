import { redactSecretsFromText } from "../config/secrets.js";
import {
  lockFeatureGovernanceRowsForShare,
  runPureDbTransaction,
  type AuditEventRecord,
  type FactoryRepositories,
  type LeaseResourceType,
  type ResourceLeaseRecord,
  type SourceBaselineRepository,
  type TaskAttemptRecord,
  type TaskRecord,
  type TaskState,
  type TransactionalDatabase
} from "../repositories/index.js";
import {
  ResourceLeaseManager,
  toResourceLeaseToken,
  type LeaseRecoveryResult,
  type ResourceLeaseToken,
  type SlotLivenessVerifier
} from "../scheduler/index.js";
import {
  assertValidCommitSha,
  ChildProcessGitRunner,
  parseGitStatusPorcelainZ,
  parseWorktreeListPorcelain,
  worktreePathsEqual,
  WorktreeError,
  type FixedWorktreeManager,
  type GitCommandRunner,
  type GitProcessDetector,
  type GitWorkingTreeStatus,
  type GitWorktreeListEntry,
  type RollbackFailedTaskUnderFencedLeaseInput,
  type RollbackFailedTaskUnderFencedLeaseResult,
  type UnityProcessDetector
} from "../worktrees/index.js";
import type { WorkflowEngine } from "./engine.js";
import { WorkflowError } from "./errors.js";
import {
  createGitSourceBaselineInspector,
  type SourceBaselineGitInspector,
  type SourceBaselineVerificationService
} from "./source-baseline.js";

const DEFAULT_CANCELLATION_TIMEOUT_MS = 5_000;
const HEX_40_PATTERN = /^[a-f0-9]{40}$/i;

export type QuarantineCancellationSignalStatus = "signaled" | "failed" | "timed_out" | "not_configured";

export interface LeaseRecoveryDisposition {
  readonly leaseId: string;
  readonly resourceType: LeaseResourceType;
  readonly slotId: string;
  readonly fencingToken: number;
  readonly previousStatus: string;
  readonly finalStatus: string;
  readonly cleared: boolean;
  readonly detail: string;
}

export interface WorkflowRecoveryServiceDeps {
  readonly db: TransactionalDatabase;
  readonly repos: FactoryRepositories;
  readonly workflow: WorkflowEngine;
  readonly leaseManager: ResourceLeaseManager;
  readonly livenessVerifier: SlotLivenessVerifier;
  readonly repoRoot: string;
  readonly git?: GitCommandRunner;
  readonly unityDetector?: UnityProcessDetector;
  readonly gitProcessDetector?: GitProcessDetector;
  readonly sourceBaselines?: SourceBaselineRepository;
  readonly baselineService?: SourceBaselineVerificationService;
  readonly worktreeManagersBySlot?: Readonly<Record<string, FixedWorktreeManager>>;
  readonly slotPathResolver?: (slotId: string) => string;
  /**
   * Optional local worker cancellation hook (Operation B of `P4-CLOSE-F02`).
   * Delivering a cancellation signal is NEVER treated as confirmed OS process termination;
   * liveness must still be independently verified via `livenessVerifier`.
   */
  readonly signalWorkerCancellation?: (context: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly baselineId?: string;
    readonly taskId?: string;
    readonly attemptId?: string;
    readonly leaseIds: readonly string[];
    readonly reason: string;
  }) => Promise<void>;
  readonly cancellationTimeoutMs?: number;
}

// -----------------------------------------------------------------------------
// R1 — Crashed Worker Recovery
// -----------------------------------------------------------------------------

export interface RecoverCrashedWorkerInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly slotId: string;
  readonly worktreePath: string;
  readonly leaseIds: readonly string[];
  readonly actor: string;
  readonly reason?: string;
}

export interface RecoverCrashedWorkerResult {
  readonly category: "crashed_worker";
  readonly status: "recovered" | "retained_recovery_blocked" | "already_recovered";
  readonly llmTokensUsedForRecovery: 0;
  readonly idempotentNoop: boolean;
  readonly finalTaskState: TaskState | null;
  readonly finalTaskStateConfirmed: boolean;
  readonly livenessConfirmedDead: boolean;
  readonly worktreeClean: boolean | null;
  readonly headSha: string | null;
  readonly leaseCleared: boolean;
  readonly leaseDispositions: readonly LeaseRecoveryDisposition[];
  readonly auditEvent: AuditEventRecord | null;
  readonly reason: string;
}

// -----------------------------------------------------------------------------
// R2 — Post-Quarantine Recovery (Operation B of P4-CLOSE-F02)
// -----------------------------------------------------------------------------

export interface ExecutePostQuarantineRecoveryInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly baselineId?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly slotId: string;
  readonly worktreePath: string;
  readonly leaseIds: readonly string[];
  readonly actor: string;
  readonly reason: string;
  readonly cancellationTimeoutMs?: number;
}

export interface ExecutePostQuarantineRecoveryResult {
  readonly category: "post_quarantine";
  readonly status:
    | "quarantine_recovered"
    | "retained_recovery_blocked"
    | "already_recovered"
    | "baseline_not_quarantined";
  readonly llmTokensUsedForRecovery: 0;
  readonly idempotentNoop: boolean;
  readonly baselineQuarantinedConfirmed: boolean;
  readonly cancellationSignalStatus: QuarantineCancellationSignalStatus;
  readonly cancellationSignalError: string | null;
  readonly livenessConfirmedDead: boolean;
  readonly worktreeClean: boolean | null;
  readonly finalTaskState: TaskState | null;
  readonly finalTaskStateConfirmed: boolean;
  readonly leaseCleared: boolean;
  readonly leaseDispositions: readonly LeaseRecoveryDisposition[];
  readonly auditEvent: AuditEventRecord | null;
  readonly reason: string;
}

export interface EnforceQuarantineAtBoundaryInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly protectedLeases: readonly ResourceLeaseToken[];
  readonly boundaryName: "startClaimedTask" | "completeStaticCheckPass" | "recordVerifiedBuildAndArtifact";
  readonly actor: string;
}

// -----------------------------------------------------------------------------
// R3 — Crashed Feature Branch Bootstrap Recovery (P4-CLOSE-F01)
// -----------------------------------------------------------------------------

export interface RecoverCrashedBootstrapInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly featureBranch: string;
  readonly expectedOriginCommitSha: string;
  readonly expectedOriginTreeSha: string;
  readonly leaseId: string;
  readonly expectedFencingToken: number;
  readonly actor: string;
}

export interface RecoverCrashedBootstrapResult {
  readonly category: "crashed_bootstrap";
  readonly status:
    | "recovered_branch_matched"
    | "recovered_branch_absent"
    | "already_recovered"
    | "blocked_branch_diverged"
    | "retained_recovery_blocked";
  readonly llmTokensUsedForRecovery: 0;
  readonly idempotentNoop: boolean;
  readonly branchExists: boolean;
  readonly branchMatchedExpectedOrigin: boolean;
  readonly observedBranchCommitSha: string | null;
  readonly observedBranchTreeSha: string | null;
  readonly livenessConfirmedDead: boolean;
  readonly leaseCleared: boolean;
  readonly errorCode: string | null;
  readonly auditEvent: AuditEventRecord | null;
  readonly reason: string;
}

// -----------------------------------------------------------------------------
// R4 — Interrupted Worktree Handoff Recovery
// -----------------------------------------------------------------------------

export interface RecoverInterruptedHandoffInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureBranch: string;
  readonly involvedSlotIds: readonly string[];
  readonly leaseIds: readonly string[];
  readonly globalMaxConcurrency: number;
  readonly actor: string;
  readonly reason?: string;
}

export interface RecoverInterruptedHandoffResult {
  readonly category: "interrupted_handoff";
  readonly status: "recovered" | "retained_recovery_blocked" | "already_recovered";
  readonly llmTokensUsedForRecovery: 0;
  readonly idempotentNoop: boolean;
  readonly primaryRepoConflict: boolean;
  readonly observedBranchOwnerSlot: string | null;
  readonly allInvolvedSlotsClean: boolean;
  readonly allProcessesConfirmedDead: boolean;
  readonly concurrencyWithinLimit: boolean;
  readonly leaseCleared: boolean;
  readonly leaseDispositions: readonly LeaseRecoveryDisposition[];
  readonly auditEvent: AuditEventRecord | null;
  readonly reason: string;
}

// -----------------------------------------------------------------------------
// R5 — Failed Transaction 2 Lease Swap Recovery
// -----------------------------------------------------------------------------

export interface RecoverFailedTx2SwapInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureBranch: string;
  readonly anchorLeaseId: string;
  readonly oldLeaseId: string;
  readonly targetLeaseId?: string | null;
  readonly involvedSlotIds: readonly string[];
  readonly actor: string;
  readonly reason?: string;
}

export interface RecoverFailedTx2SwapResult {
  readonly category: "failed_tx2_swap";
  readonly status:
    | "swap_already_committed"
    | "recovered_swap_aborted"
    | "retained_recovery_blocked"
    | "already_recovered";
  readonly llmTokensUsedForRecovery: 0;
  readonly idempotentNoop: boolean;
  /** Always false: recovery NEVER manufactures a successful lease swap. */
  readonly manufacturedSwap: false;
  readonly leaseCleared: boolean;
  readonly leaseDispositions: readonly LeaseRecoveryDisposition[];
  readonly auditEvent: AuditEventRecord | null;
  readonly reason: string;
}

// -----------------------------------------------------------------------------
// R6 — Committed Git SHA Reconciliation
// -----------------------------------------------------------------------------

export interface ReconcileCommittedTaskShaRecoveryInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureBranch: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly taskRunId: string;
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly slotId: string;
  readonly activeLease: ResourceLeaseToken;
  readonly expectedCommitSha?: string;
  readonly actor: string;
}

export interface ReconcileCommittedTaskShaRecoveryResult {
  readonly category: "committed_sha_reconciliation";
  readonly status: "reconciled" | "already_reconciled";
  readonly llmTokensUsedForRecovery: 0;
  readonly idempotentReplay: boolean;
  readonly commitSha: string;
  readonly branchName: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly auditEvent: AuditEventRecord | null;
}

// -----------------------------------------------------------------------------
// R7 — Fenced Rollback Recovery Orchestration
// -----------------------------------------------------------------------------

export interface RecoverWithFencedRollbackInput {
  readonly rollback: RollbackFailedTaskUnderFencedLeaseInput;
  readonly specRevisionId: string;
  readonly featureRecordId: string;
  readonly projectId: string;
  readonly worktreePath: string;
}

export interface RecoverWithFencedRollbackResult {
  readonly category: "fenced_rollback";
  readonly status: "rolled_back_clean" | "retained_recovery_blocked";
  readonly llmTokensUsedForRecovery: 0;
  readonly baselineQuarantined: boolean;
  readonly finalTaskState: TaskState | null;
  readonly finalTaskStateConfirmed: boolean;
  readonly leasesReleased: boolean;
  readonly rollbackResult: RollbackFailedTaskUnderFencedLeaseResult | null;
  readonly reason: string;
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function stripRefsHeads(branchRef: string | null): string | null {
  if (branchRef === null) {
    return null;
  }
  return branchRef.replace(/^refs\/heads\//, "");
}

function sortUniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((v) => v.trim().length > 0))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
}

function parseExactCommitTrailers(commitMessageBody: string): ReadonlySet<string> {
  return new Set(
    commitMessageBody
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  );
}

async function runBoundedCancellationSignal(
  fn: () => Promise<void>,
  timeoutMs: number
): Promise<{
  readonly status: Exclude<QuarantineCancellationSignalStatus, "not_configured">;
  readonly error: string | null;
}> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const work = Promise.resolve().then(() => fn());
  // Prevent late unhandledRejection if cancellation fails after timeout.
  work.catch(() => {});

  const timeoutPromise = new Promise<"timed_out">((resolveTimeout) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolveTimeout("timed_out");
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const outcome = await Promise.race([
      work.then(
        () => ({ kind: "signaled" as const }),
        (err) => ({
          kind: "failed" as const,
          error: redactSecretsFromText(err instanceof Error ? err.message : String(err))
        })
      ),
      timeoutPromise.then(() => ({ kind: "timed_out" as const }))
    ]);

    if (outcome.kind === "signaled") {
      return { status: "signaled", error: null };
    }
    if (outcome.kind === "failed") {
      return { status: "failed", error: outcome.error };
    }
    return {
      status: "timed_out",
      error: `Worker cancellation signal did not settle within ${timeoutMs}ms (timedOut=${String(timedOut)}).`
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Deterministic 0-LLM WorkflowRecoveryService (P4-T06).
 *
 * Implements all seven required recovery categories (`R1`–`R7`) under `P4-CLOSE-F01` and
 * `P4-CLOSE-F02` while strictly preserving canonical lock order (`T1..T9`), zero external
 * I/O inside DB transactions, fail-closed liveness verification, and append-only audit history.
 */
export class WorkflowRecoveryService {
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;
  readonly #workflow: WorkflowEngine;
  readonly #leaseManager: ResourceLeaseManager;
  readonly #livenessVerifier: SlotLivenessVerifier;
  readonly #repoRoot: string;
  readonly #git: GitCommandRunner;
  readonly #gitInspector: SourceBaselineGitInspector;
  readonly #unityDetector: UnityProcessDetector | undefined;
  readonly #gitProcessDetector: GitProcessDetector | undefined;
  readonly #sourceBaselines: SourceBaselineRepository | undefined;
  readonly #worktreeManagersBySlot: Readonly<Record<string, FixedWorktreeManager>>;
  readonly #slotPathResolver: ((slotId: string) => string) | undefined;
  readonly #signalWorkerCancellation: WorkflowRecoveryServiceDeps["signalWorkerCancellation"];
  readonly #cancellationTimeoutMs: number;

  public constructor(deps: WorkflowRecoveryServiceDeps) {
    this.#db = deps.db;
    this.#repos = deps.repos;
    this.#workflow = deps.workflow;
    this.#leaseManager = deps.leaseManager;
    this.#livenessVerifier = deps.livenessVerifier;
    this.#repoRoot = deps.repoRoot;
    this.#git = deps.git ?? new ChildProcessGitRunner();
    this.#gitInspector = createGitSourceBaselineInspector(this.#git, deps.repoRoot);
    this.#unityDetector = deps.unityDetector;
    this.#gitProcessDetector = deps.gitProcessDetector;
    this.#sourceBaselines = deps.sourceBaselines ?? deps.repos.sourceBaselines;
    this.#worktreeManagersBySlot = deps.worktreeManagersBySlot ?? {};
    this.#slotPathResolver = deps.slotPathResolver;
    this.#signalWorkerCancellation = deps.signalWorkerCancellation;
    const timeout = deps.cancellationTimeoutMs ?? DEFAULT_CANCELLATION_TIMEOUT_MS;
    if (!Number.isInteger(timeout) || timeout <= 0) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        `cancellationTimeoutMs must be a positive integer (received ${String(timeout)}).`
      );
    }
    this.#cancellationTimeoutMs = timeout;
  }

  /**
   * Builds an `onAsyncQuarantineCancellation` callback suitable for wiring directly into
   * P4-T05 `SourceBaselineVerificationService` (Operation A -> Operation B integration).
   * Operation B failure NEVER rolls back Operation A.
   */
  public createAsyncQuarantineCancellationHandler(
    resolveTargets: (context: {
      readonly projectId: string;
      readonly featureRecordId: string;
      readonly specRevisionId: string;
      readonly baselineId: string;
      readonly reason: string;
    }) => Promise<readonly ExecutePostQuarantineRecoveryInput[]>
  ): (context: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly baselineId: string;
    readonly reason: string;
  }) => Promise<void> {
    return async (context) => {
      const targets = await resolveTargets(context);
      for (const target of targets) {
        await this.executePostQuarantineRecovery({
          ...target,
          baselineId: context.baselineId,
          reason: context.reason
        });
      }
    };
  }

  // ===========================================================================
  // R1 — Crashed Worker Recovery
  // ===========================================================================

  public async recoverCrashedWorker(
    input: RecoverCrashedWorkerInput
  ): Promise<RecoverCrashedWorkerResult> {
    const reason =
      input.reason?.trim() ||
      `Crashed worker recovery for task "${input.taskId}" attempt "${input.attemptId}" on slot "${input.slotId}".`;

    const orderedLeaseIds = sortUniqueStrings(input.leaseIds);
    const leases = await this.#loadLeasesById(orderedLeaseIds);
    const task = await this.#repos.tasks.getTaskById(input.taskId);
    const latestAttempt = await this.#repos.tasks.getLatestAttemptForTask(input.taskId);

    const holdingLeases = leases.filter(
      (lease) => lease.status === "active" || lease.status === "recovery_blocked"
    );

    // Idempotent check: already Blocked and zero holding leases remain
    if (
      task !== undefined &&
      task.currentState === "Blocked" &&
      holdingLeases.length === 0
    ) {
      return {
        category: "crashed_worker",
        status: "already_recovered",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: true,
        finalTaskState: "Blocked",
        finalTaskStateConfirmed: true,
        livenessConfirmedDead: true,
        worktreeClean: null,
        headSha: null,
        leaseCleared: true,
        leaseDispositions: leases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: true,
          detail: `Lease already in non-holding status "${lease.status}".`
        })),
        auditEvent: null,
        reason: "Crashed worker task is already Blocked and all leases are already cleared."
      };
    }

    // Step 1: Ensure any still-active holding leases are quarantined to `recovery_blocked` first
    const blockedLeases = await this.#ensureLeasesRecoveryBlocked(
      holdingLeases,
      reason,
      input.actor
    );

    // Step 2: Verify OS process liveness (worker PID + Unity + Git) on EVERY holding lease
    const livenessCheck = await this.#verifyAllLeasesDead(blockedLeases);

    // Step 3: Inspect Git worktree cleanliness & HEAD (strictly outside DB tx)
    const gitState = await this.#inspectWorktreeGitState(input.worktreePath);

    // Step 4: Fail closed whenever evidence is insufficient, processes are alive/unknown,
    // or the worktree is dirty/unverifiable -> NEVER release leases or auto-retry!
    if (
      task === undefined ||
      latestAttempt === undefined ||
      latestAttempt.id !== input.attemptId ||
      !livenessCheck.allDead ||
      gitState.clean !== true
    ) {
      const blockers: string[] = [];
      if (task === undefined) blockers.push(`task "${input.taskId}" not found`);
      if (latestAttempt === undefined || latestAttempt.id !== input.attemptId) {
        blockers.push(`attempt "${input.attemptId}" does not match latest persisted attempt`);
      }
      if (!livenessCheck.allDead) blockers.push(livenessCheck.reason);
      if (gitState.clean !== true) {
        blockers.push(gitState.reason ?? "worktree is dirty or Git inspection failed");
      }
      const combinedReason = `Retaining recovery_blocked for crashed worker recovery: ${blockers.join("; ")}`;

      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        eventType: "recovery.crashed_worker.retained_blocked",
        actor: input.actor,
        payload: {
          slot_id: input.slotId,
          liveness_confirmed_dead: livenessCheck.allDead,
          worktree_clean: gitState.clean,
          head_sha: gitState.headSha,
          reason: combinedReason,
          lease_ids: orderedLeaseIds
        }
      });

      return {
        category: "crashed_worker",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        finalTaskState: task?.currentState ?? null,
        finalTaskStateConfirmed: task !== undefined,
        livenessConfirmedDead: livenessCheck.allDead,
        worktreeClean: gitState.clean,
        headSha: gitState.headSha,
        leaseCleared: false,
        leaseDispositions: blockedLeases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: false,
          detail: combinedReason
        })),
        auditEvent,
        reason: combinedReason
      };
    }

    // Step 5: Processes affirmatively dead AND worktree clean -> lawfully block task (NEVER auto-retry!)
    const taskRes = await this.#driveTaskToTerminalBlocked({
      task,
      attempt: latestAttempt,
      expectedSpecRevision: input.expectedSpecRevision,
      expectedSnapshotHash: input.expectedSnapshotHash,
      actor: input.actor,
      reason
    });

    if (!taskRes.confirmed || taskRes.finalState !== "Blocked") {
      const failReason = `Failed to confirm terminal Blocked state for task "${input.taskId}": ${taskRes.detail}`;
      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        eventType: "recovery.crashed_worker.retained_blocked",
        actor: input.actor,
        payload: { slot_id: input.slotId, reason: failReason }
      });
      return {
        category: "crashed_worker",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        finalTaskState: taskRes.finalState,
        finalTaskStateConfirmed: taskRes.confirmed,
        livenessConfirmedDead: true,
        worktreeClean: true,
        headSha: gitState.headSha,
        leaseCleared: false,
        leaseDispositions: blockedLeases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: false,
          detail: failReason
        })),
        auditEvent,
        reason: failReason
      };
    }

    // Step 6: Clear recovery_blocked leases in deterministic leaseId ASC order via livenessVerifier
    const clearRes = await this.#clearBlockedLeasesVerified(blockedLeases, input.actor);
    const auditEvent = await this.#appendRecoveryAuditBestEffort({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      eventType: clearRes.allCleared
        ? "recovery.crashed_worker.recovered"
        : "recovery.crashed_worker.retained_blocked",
      actor: input.actor,
      payload: {
        slot_id: input.slotId,
        head_sha: gitState.headSha,
        final_task_state: "Blocked",
        all_leases_cleared: clearRes.allCleared,
        lease_dispositions: clearRes.dispositions
      }
    });

    return {
      category: "crashed_worker",
      status: clearRes.allCleared ? "recovered" : "retained_recovery_blocked",
      llmTokensUsedForRecovery: 0,
      idempotentNoop: false,
      finalTaskState: "Blocked",
      finalTaskStateConfirmed: true,
      livenessConfirmedDead: true,
      worktreeClean: true,
      headSha: gitState.headSha,
      leaseCleared: clearRes.allCleared,
      leaseDispositions: clearRes.dispositions,
      auditEvent,
      reason: clearRes.allCleared
        ? `Crashed worker recovered safely: task "${input.taskId}" Blocked and ${clearRes.dispositions.length} lease(s) cleared.`
        : `Task "${input.taskId}" Blocked, but one or more leases could not be safely cleared.`
    };
  }

  // ===========================================================================
  // R2 — Emergency Baseline Quarantine Post-Commit Recovery (Operation B)
  // ===========================================================================

  /**
   * Boundary guard enforcing persisted `INVALIDATED_BASELINE` for active workers hitting
   * `startClaimedTask`, `completeStaticCheckPass`, or `recordVerifiedBuildAndArtifact`:
   * - Quarantines protected leases to `recovery_blocked` (never releasing dirty slots!),
   * - Preserves historical attempt provenance untouched,
   * - Throws `WorkflowError("WF_BASELINE_INVALIDATED")` fail-closed!
   */
  public async enforceQuarantineAtBoundary(
    input: EnforceQuarantineAtBoundaryInput
  ): Promise<void> {
    const quarantined = await this.#isSpecRevisionBaselineQuarantined(input.specRevisionId);
    if (!quarantined) {
      return;
    }

    const sortedTokens = [...input.protectedLeases].sort((a, b) =>
      a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0
    );
    const quarantineReason = `Baseline quarantined (INVALIDATED_BASELINE) before ${input.boundaryName} completed for task "${input.taskId}".`;

    for (const token of sortedTokens) {
      try {
        await this.#leaseManager.markResourceLeaseRecoveryBlocked(
          token,
          quarantineReason,
          input.actor
        );
      } catch {
        // Best-effort quarantine; still fail closed below without releasing leases.
      }
    }

    await this.#appendRecoveryAuditBestEffort({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      eventType: "recovery.quarantine.boundary_rejected",
      actor: input.actor,
      payload: {
        boundary: input.boundaryName,
        protected_lease_ids: sortedTokens.map((t) => t.leaseId),
        reason: quarantineReason
      }
    });

    throw new WorkflowError(
      "WF_BASELINE_INVALIDATED",
      `Blocked ${input.boundaryName} for task "${input.taskId}": active source baseline for spec revision "${input.specRevisionId}" has been quarantined (INVALIDATED_BASELINE). Protected leases retained as recovery_blocked.`,
      {
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        taskId: input.taskId,
        attemptId: input.attemptId
      }
    );
  }

  public async executePostQuarantineRecovery(
    input: ExecutePostQuarantineRecoveryInput
  ): Promise<ExecutePostQuarantineRecoveryResult> {
    // 1. Observe persisted INVALIDATED_BASELINE (Operation A is already durably committed;
    //    Operation B NEVER mutates or undoes Operation A!)
    const quarantined = await this.#isSpecRevisionBaselineQuarantined(input.specRevisionId);
    if (!quarantined) {
      return {
        category: "post_quarantine",
        status: "baseline_not_quarantined",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: true,
        baselineQuarantinedConfirmed: false,
        cancellationSignalStatus: "not_configured",
        cancellationSignalError: null,
        livenessConfirmedDead: false,
        worktreeClean: null,
        finalTaskState: null,
        finalTaskStateConfirmed: false,
        leaseCleared: false,
        leaseDispositions: [],
        auditEvent: null,
        reason: `Spec revision "${input.specRevisionId}" has no persisted baseline quarantine event; post-quarantine recovery not applicable.`
      };
    }

    const orderedLeaseIds = sortUniqueStrings(input.leaseIds);
    const leases = await this.#loadLeasesById(orderedLeaseIds);
    const holdingLeases = leases.filter(
      (lease) => lease.status === "active" || lease.status === "recovery_blocked"
    );
    const task =
      input.taskId !== undefined ? await this.#repos.tasks.getTaskById(input.taskId) : undefined;
    const latestAttempt =
      input.taskId !== undefined
        ? await this.#repos.tasks.getLatestAttemptForTask(input.taskId)
        : undefined;

    // Idempotent check
    if (
      holdingLeases.length === 0 &&
      (task === undefined || task.currentState === "Blocked" || task.currentState === "Completed")
    ) {
      return {
        category: "post_quarantine",
        status: "already_recovered",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: true,
        baselineQuarantinedConfirmed: true,
        cancellationSignalStatus: "not_configured",
        cancellationSignalError: null,
        livenessConfirmedDead: true,
        worktreeClean: null,
        finalTaskState: task?.currentState ?? null,
        finalTaskStateConfirmed: task !== undefined,
        leaseCleared: true,
        leaseDispositions: leases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: true,
          detail: `Lease already in non-holding status "${lease.status}".`
        })),
        auditEvent: null,
        reason: "Post-quarantine recovery already completed; baseline remains quarantined and all leases are cleared."
      };
    }

    // 2. Quarantine all still-active leases to `recovery_blocked` immediately (NEVER release dirty/active leases!)
    const blockedLeases = await this.#ensureLeasesRecoveryBlocked(
      holdingLeases,
      `Emergency baseline quarantine Operation B: ${input.reason}`,
      input.actor
    );

    // 3. Signal active local worker cancellation with bounded timeout (failure/timeout NEVER undoes Operation A
    //    and signal delivery is NEVER treated as confirmed process termination!)
    let cancellationSignalStatus: QuarantineCancellationSignalStatus = "not_configured";
    let cancellationSignalError: string | null = null;
    if (this.#signalWorkerCancellation !== undefined) {
      const timeoutMs = input.cancellationTimeoutMs ?? this.#cancellationTimeoutMs;
      const cancelOutcome = await runBoundedCancellationSignal(
        () =>
          this.#signalWorkerCancellation!({
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            specRevisionId: input.specRevisionId,
            ...(input.baselineId !== undefined ? { baselineId: input.baselineId } : {}),
            ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
            ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
            leaseIds: orderedLeaseIds,
            reason: input.reason
          }),
        timeoutMs
      );
      cancellationSignalStatus = cancelOutcome.status;
      cancellationSignalError = cancelOutcome.error;
    }

    // 4. Independently verify worker + Unity + Git liveness (never trusting cancellation delivery alone!)
    const livenessCheck = await this.#verifyAllLeasesDead(blockedLeases);

    // 5. Inspect worktree cleanliness strictly outside DB tx
    const gitState = await this.#inspectWorktreeGitState(input.worktreePath);

    // 6. Reconcile active non-terminal task to Blocked ONLY when processes are dead (or keep current state
    //    while preventing any success transition at boundaries — never rewriting historical provenance!).
    let finalTaskState: TaskState | null = task?.currentState ?? null;
    let finalTaskStateConfirmed = task !== undefined;

    if (
      !livenessCheck.allDead ||
      gitState.clean !== true
    ) {
      const blockers: string[] = [];
      if (!livenessCheck.allDead) blockers.push(livenessCheck.reason);
      if (gitState.clean !== true) {
        blockers.push(gitState.reason ?? "worktree has uncommitted/dirty files after quarantine");
      }
      if (cancellationSignalStatus === "failed" || cancellationSignalStatus === "timed_out") {
        blockers.push(
          `cancellation=${cancellationSignalStatus}${cancellationSignalError ? ` (${cancellationSignalError})` : ""}`
        );
      }
      const retainReason = `Operation A quarantine remains durably active; retaining recovery_blocked: ${blockers.join("; ")}`;

      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
        eventType: "recovery.quarantine.retained_blocked",
        actor: input.actor,
        payload: {
          baseline_id: input.baselineId ?? null,
          slot_id: input.slotId,
          cancellation_status: cancellationSignalStatus,
          cancellation_error: cancellationSignalError,
          liveness_confirmed_dead: livenessCheck.allDead,
          worktree_clean: gitState.clean,
          reason: retainReason,
          lease_ids: orderedLeaseIds
        }
      });

      return {
        category: "post_quarantine",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        baselineQuarantinedConfirmed: true,
        cancellationSignalStatus,
        cancellationSignalError,
        livenessConfirmedDead: livenessCheck.allDead,
        worktreeClean: gitState.clean,
        finalTaskState,
        finalTaskStateConfirmed,
        leaseCleared: false,
        leaseDispositions: blockedLeases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: false,
          detail: retainReason
        })),
        auditEvent,
        reason: retainReason
      };
    }

    // Processes affirmatively dead AND worktree clean -> transition non-terminal active task to Blocked
    if (
      task !== undefined &&
      latestAttempt !== undefined &&
      (task.currentState === "Ready" ||
        task.currentState === "Running" ||
        task.currentState === "Static Check" ||
        task.currentState === "Failed")
    ) {
      const taskRes = await this.#driveTaskToTerminalBlocked({
        task,
        attempt: latestAttempt,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        actor: input.actor,
        reason: `Blocked due to emergency baseline quarantine: ${input.reason}`
      });
      finalTaskState = taskRes.finalState;
      finalTaskStateConfirmed = taskRes.confirmed;
      if (!taskRes.confirmed || taskRes.finalState !== "Blocked") {
        const failReason = `Failed to transition quarantined task "${task.id}" to Blocked: ${taskRes.detail}`;
        const auditEvent = await this.#appendRecoveryAuditBestEffort({
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          taskId: task.id,
          attemptId: latestAttempt.id,
          eventType: "recovery.quarantine.retained_blocked",
          actor: input.actor,
          payload: { reason: failReason }
        });
        return {
          category: "post_quarantine",
          status: "retained_recovery_blocked",
          llmTokensUsedForRecovery: 0,
          idempotentNoop: false,
          baselineQuarantinedConfirmed: true,
          cancellationSignalStatus,
          cancellationSignalError,
          livenessConfirmedDead: true,
          worktreeClean: true,
          finalTaskState,
          finalTaskStateConfirmed,
          leaseCleared: false,
          leaseDispositions: blockedLeases.map((lease) => ({
            leaseId: lease.id,
            resourceType: lease.resourceType,
            slotId: lease.slotId,
            fencingToken: lease.fencingToken,
            previousStatus: lease.status,
            finalStatus: lease.status,
            cleared: false,
            detail: failReason
          })),
          auditEvent,
          reason: failReason
        };
      }
    }

    const clearRes = await this.#clearBlockedLeasesVerified(blockedLeases, input.actor);
    const auditEvent = await this.#appendRecoveryAuditBestEffort({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
      eventType: clearRes.allCleared
        ? "recovery.quarantine.recovered"
        : "recovery.quarantine.retained_blocked",
      actor: input.actor,
      payload: {
        baseline_id: input.baselineId ?? null,
        slot_id: input.slotId,
        cancellation_status: cancellationSignalStatus,
        cancellation_error: cancellationSignalError,
        final_task_state: finalTaskState,
        all_leases_cleared: clearRes.allCleared,
        lease_dispositions: clearRes.dispositions
      }
    });

    return {
      category: "post_quarantine",
      status: clearRes.allCleared ? "quarantine_recovered" : "retained_recovery_blocked",
      llmTokensUsedForRecovery: 0,
      idempotentNoop: false,
      baselineQuarantinedConfirmed: true,
      cancellationSignalStatus,
      cancellationSignalError,
      livenessConfirmedDead: true,
      worktreeClean: true,
      finalTaskState,
      finalTaskStateConfirmed,
      leaseCleared: clearRes.allCleared,
      leaseDispositions: clearRes.dispositions,
      auditEvent,
      reason: clearRes.allCleared
        ? "Post-quarantine recovery succeeded: processes confirmed dead, worktree clean, task Blocked, and leases cleared."
        : "Post-quarantine recovery could not clear all protected leases; remaining leases stay recovery_blocked."
    };
  }

  // ===========================================================================
  // R3 — Crashed Feature Branch Bootstrap Recovery (P4-CLOSE-F01)
  // ===========================================================================

  public async recoverCrashedFeatureBranchBootstrap(
    input: RecoverCrashedBootstrapInput
  ): Promise<RecoverCrashedBootstrapResult> {
    const expectedCommit = assertValidCommitSha(
      input.expectedOriginCommitSha,
      "expected_origin_commit_sha"
    );
    const expectedTree = assertValidCommitSha(
      input.expectedOriginTreeSha,
      "expected_origin_tree_sha"
    );

    const lease = await this.#repos.telemetryLeases.getLeaseById(input.leaseId);
    if (lease === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `Bootstrap lease "${input.leaseId}" not found.`,
        { projectId: input.projectId, featureRecordId: input.featureRecordId }
      );
    }

    if (
      lease.projectId !== input.projectId ||
      lease.resourceType !== "feature_branch" ||
      lease.taskId !== null ||
      lease.attemptId !== null ||
      !lease.holderId.startsWith("bootstrap-")
    ) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        `Lease "${lease.id}" is not a valid pre-execution bootstrap feature_branch lease (type=${lease.resourceType}, holder=${lease.holderId}, taskId=${String(lease.taskId)}).`,
        { projectId: input.projectId, featureRecordId: input.featureRecordId }
      );
    }

    if (lease.fencingToken !== input.expectedFencingToken) {
      throw new WorkflowError(
        "WF_STALE_STATE",
        `Bootstrap lease "${lease.id}" fencing_token mismatch (expected ${input.expectedFencingToken}, found ${lease.fencingToken}).`,
        { projectId: input.projectId, featureRecordId: input.featureRecordId }
      );
    }

    // Inspect Git branch & porcelain strictly outside DB tx
    const branchIdentity = await this.#gitInspector.resolveCommitAndTree(
      `refs/heads/${input.featureBranch}`
    );
    const worktrees = await this.#listGitWorktrees();
    const primaryCheckout = worktrees.find(
      (entry) =>
        worktreePathsEqual(entry.worktreePath, this.#repoRoot) &&
        stripRefsHeads(entry.branchRef) === input.featureBranch
    );

    // If lease is already cleared/released, verify branch didn't diverge and converge idempotently!
    if (lease.status === "released" || lease.status === "expired") {
      const matched =
        branchIdentity !== null &&
        branchIdentity.commitSha === expectedCommit &&
        branchIdentity.treeSha === expectedTree;
      if (branchIdentity !== null && !matched) {
        return {
          category: "crashed_bootstrap",
          status: "blocked_branch_diverged",
          llmTokensUsedForRecovery: 0,
          idempotentNoop: false,
          branchExists: true,
          branchMatchedExpectedOrigin: false,
          observedBranchCommitSha: branchIdentity.commitSha,
          observedBranchTreeSha: branchIdentity.treeSha,
          livenessConfirmedDead: true,
          leaseCleared: false,
          errorCode: "WT_BOOTSTRAP_BRANCH_DIVERGED",
          auditEvent: null,
          reason: `Feature branch "${input.featureBranch}" exists at (${branchIdentity.commitSha}, ${branchIdentity.treeSha}) and diverged from expected origin (${expectedCommit}, ${expectedTree}); refusing to overwrite.`
        };
      }
      return {
        category: "crashed_bootstrap",
        status: "already_recovered",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: true,
        branchExists: branchIdentity !== null,
        branchMatchedExpectedOrigin: matched,
        observedBranchCommitSha: branchIdentity?.commitSha ?? null,
        observedBranchTreeSha: branchIdentity?.treeSha ?? null,
        livenessConfirmedDead: true,
        leaseCleared: true,
        errorCode: null,
        auditEvent: null,
        reason: `Bootstrap lease "${lease.id}" is already cleared (status=${lease.status}).`
      };
    }

    // Ensure still-active crashed bootstrap lease is quarantined to recovery_blocked first
    const [blockedLease] = await this.#ensureLeasesRecoveryBlocked(
      [lease],
      `Crashed feature branch bootstrap recovery for "${input.featureBranch}".`,
      input.actor
    );
    const effectiveLease = blockedLease ?? lease;

    // Verify primary repo does NOT have feature branch checked out
    if (primaryCheckout !== undefined) {
      const primaryReason = `Feature branch "${input.featureBranch}" is checked out in the primary repository ("${this.#repoRoot}"); refusing automated bootstrap recovery.`;
      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        eventType: "recovery.bootstrap.retained_blocked",
        actor: input.actor,
        payload: {
          lease_id: effectiveLease.id,
          feature_branch: input.featureBranch,
          error_code: "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO",
          reason: primaryReason
        }
      });
      return {
        category: "crashed_bootstrap",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        branchExists: branchIdentity !== null,
        branchMatchedExpectedOrigin: false,
        observedBranchCommitSha: branchIdentity?.commitSha ?? null,
        observedBranchTreeSha: branchIdentity?.treeSha ?? null,
        livenessConfirmedDead: false,
        leaseCleared: false,
        errorCode: "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO",
        auditEvent,
        reason: primaryReason
      };
    }

    // Refuse if branch exists and DIVERGED from expected origin (NEVER overwrite/reset/rewrite history!)
    if (
      branchIdentity !== null &&
      (branchIdentity.commitSha !== expectedCommit || branchIdentity.treeSha !== expectedTree)
    ) {
      const divergedReason = `Feature branch "${input.featureBranch}" diverged: observed (${branchIdentity.commitSha}, ${branchIdentity.treeSha}) vs expected origin (${expectedCommit}, ${expectedTree}). Never resetting or rewriting Git history.`;
      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        eventType: "recovery.bootstrap.branch_diverged",
        actor: input.actor,
        payload: {
          lease_id: effectiveLease.id,
          feature_branch: input.featureBranch,
          observed_commit_sha: branchIdentity.commitSha,
          observed_tree_sha: branchIdentity.treeSha,
          expected_origin_commit_sha: expectedCommit,
          expected_origin_tree_sha: expectedTree,
          error_code: "WT_BOOTSTRAP_BRANCH_DIVERGED"
        }
      });
      return {
        category: "crashed_bootstrap",
        status: "blocked_branch_diverged",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        branchExists: true,
        branchMatchedExpectedOrigin: false,
        observedBranchCommitSha: branchIdentity.commitSha,
        observedBranchTreeSha: branchIdentity.treeSha,
        livenessConfirmedDead: false,
        leaseCleared: false,
        errorCode: "WT_BOOTSTRAP_BRANCH_DIVERGED",
        auditEvent,
        reason: divergedReason
      };
    }

    // Verify secondary worktree checkout (if any) is clean
    const secondaryCheckout = worktrees.find(
      (entry) =>
        !worktreePathsEqual(entry.worktreePath, this.#repoRoot) &&
        stripRefsHeads(entry.branchRef) === input.featureBranch
    );
    if (secondaryCheckout !== undefined) {
      const secondaryGit = await this.#inspectWorktreeGitState(secondaryCheckout.worktreePath);
      if (secondaryGit.clean !== true) {
        const dirtyReason = `Secondary worktree "${secondaryCheckout.worktreePath}" holding "${input.featureBranch}" is dirty or unreadable (${secondaryGit.reason ?? "dirty"}); retaining recovery_blocked.`;
        const auditEvent = await this.#appendRecoveryAuditBestEffort({
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          eventType: "recovery.bootstrap.retained_blocked",
          actor: input.actor,
          payload: { lease_id: effectiveLease.id, reason: dirtyReason }
        });
        return {
          category: "crashed_bootstrap",
          status: "retained_recovery_blocked",
          llmTokensUsedForRecovery: 0,
          idempotentNoop: false,
          branchExists: branchIdentity !== null,
          branchMatchedExpectedOrigin: branchIdentity !== null,
          observedBranchCommitSha: branchIdentity?.commitSha ?? null,
          observedBranchTreeSha: branchIdentity?.treeSha ?? null,
          livenessConfirmedDead: false,
          leaseCleared: false,
          errorCode: "WT_DIRTY_WORKING_TREE",
          auditEvent,
          reason: dirtyReason
        };
      }
    }

    // Verify owner PID + Unity + Git liveness before clearing bootstrap lease
    const liveness = await this.#verifyAllLeasesDead([effectiveLease]);
    if (!liveness.allDead) {
      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        eventType: "recovery.bootstrap.retained_blocked",
        actor: input.actor,
        payload: {
          lease_id: effectiveLease.id,
          feature_branch: input.featureBranch,
          reason: liveness.reason
        }
      });
      return {
        category: "crashed_bootstrap",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        branchExists: branchIdentity !== null,
        branchMatchedExpectedOrigin: branchIdentity !== null,
        observedBranchCommitSha: branchIdentity?.commitSha ?? null,
        observedBranchTreeSha: branchIdentity?.treeSha ?? null,
        livenessConfirmedDead: false,
        leaseCleared: false,
        errorCode: "SCH_UNSAFE_RECOVERY",
        auditEvent,
        reason: liveness.reason
      };
    }

    const clearRes = await this.#clearBlockedLeasesVerified([effectiveLease], input.actor);
    const branchMatched = branchIdentity !== null;
    const finalStatus = !clearRes.allCleared
      ? "retained_recovery_blocked"
      : branchMatched
        ? "recovered_branch_matched"
        : "recovered_branch_absent";

    const auditEvent = await this.#appendRecoveryAuditBestEffort({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      eventType: clearRes.allCleared
        ? branchMatched
          ? "recovery.bootstrap.converged"
          : "recovery.bootstrap.cleared_branch_absent"
        : "recovery.bootstrap.retained_blocked",
      actor: input.actor,
      payload: {
        lease_id: effectiveLease.id,
        feature_branch: input.featureBranch,
        branch_exists: branchIdentity !== null,
        observed_commit_sha: branchIdentity?.commitSha ?? null,
        observed_tree_sha: branchIdentity?.treeSha ?? null,
        lease_cleared: clearRes.allCleared
      }
    });

    return {
      category: "crashed_bootstrap",
      status: finalStatus,
      llmTokensUsedForRecovery: 0,
      idempotentNoop: false,
      branchExists: branchIdentity !== null,
      branchMatchedExpectedOrigin: branchMatched,
      observedBranchCommitSha: branchIdentity?.commitSha ?? null,
      observedBranchTreeSha: branchIdentity?.treeSha ?? null,
      livenessConfirmedDead: true,
      leaseCleared: clearRes.allCleared,
      errorCode: clearRes.allCleared ? null : "SCH_UNSAFE_RECOVERY",
      auditEvent,
      reason: clearRes.allCleared
        ? branchMatched
          ? `Recovered crashed bootstrap lease "${effectiveLease.id}": branch "${input.featureBranch}" matches expected origin (${expectedCommit}) and is ready for idempotent replay or verification.`
          : `Recovered crashed bootstrap lease "${effectiveLease.id}": branch "${input.featureBranch}" was not yet created; operator may re-run bootstrap cleanly.`
        : `Could not clear bootstrap lease "${effectiveLease.id}"; retained recovery_blocked.`
    };
  }

  // ===========================================================================
  // R4 — Interrupted Worktree Handoff Recovery
  // ===========================================================================

  public async recoverInterruptedWorktreeHandoff(
    input: RecoverInterruptedHandoffInput
  ): Promise<RecoverInterruptedHandoffResult> {
    const orderedLeaseIds = sortUniqueStrings(input.leaseIds);
    const leases = await this.#loadLeasesById(orderedLeaseIds);
    const holdingLeases = leases.filter(
      (lease) => lease.status === "active" || lease.status === "recovery_blocked"
    );

    const worktrees = await this.#listGitWorktrees();
    const primaryRepoConflict = worktrees.some(
      (entry) =>
        worktreePathsEqual(entry.worktreePath, this.#repoRoot) &&
        stripRefsHeads(entry.branchRef) === input.featureBranch
    );

    const ownerEntry = worktrees.find(
      (entry) =>
        !worktreePathsEqual(entry.worktreePath, this.#repoRoot) &&
        stripRefsHeads(entry.branchRef) === input.featureBranch
    );
    const observedBranchOwnerSlot =
      ownerEntry !== undefined ? this.#resolveSlotIdFromWorktreePath(ownerEntry.worktreePath, input.involvedSlotIds) : null;

    if (holdingLeases.length === 0 && !primaryRepoConflict) {
      return {
        category: "interrupted_handoff",
        status: "already_recovered",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: true,
        primaryRepoConflict: false,
        observedBranchOwnerSlot,
        allInvolvedSlotsClean: true,
        allProcessesConfirmedDead: true,
        concurrencyWithinLimit: true,
        leaseCleared: true,
        leaseDispositions: leases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: true,
          detail: `Lease already in non-holding status "${lease.status}".`
        })),
        auditEvent: null,
        reason: "Interrupted handoff already recovered; zero holding handoff leases remain."
      };
    }

    const blockedLeases = await this.#ensureLeasesRecoveryBlocked(
      holdingLeases,
      input.reason?.trim() || `Interrupted worktree handoff recovery for "${input.featureBranch}".`,
      input.actor
    );

    // Check concurrency limit across active/holding leases
    const holdingBranchLeases = await this.#repos.telemetryLeases.listAllHoldingLeases(
      "feature_branch"
    );
    const nonTargetHoldingBranches = holdingBranchLeases.filter(
      (l) => !orderedLeaseIds.includes(l.id)
    );
    const concurrencyWithinLimit = nonTargetHoldingBranches.length <= input.globalMaxConcurrency;

    // Verify cleanliness of every involved slot worktree
    const dirtySlotDetails: string[] = [];
    for (const slotId of input.involvedSlotIds) {
      const slotPath = this.#resolveSlotPath(slotId);
      if (slotPath === null) {
        dirtySlotDetails.push(`slot "${slotId}" path could not be resolved`);
        continue;
      }
      const st = await this.#inspectWorktreeGitState(slotPath);
      if (st.clean !== true) {
        dirtySlotDetails.push(`slot "${slotId}": ${st.reason ?? "dirty working tree"}`);
      }
    }
    const allInvolvedSlotsClean = dirtySlotDetails.length === 0;

    // Verify process liveness (owner PID + Unity + Git) on EVERY holding lease AND involved slot
    const livenessCheck = await this.#verifyAllLeasesDead(blockedLeases);
    const slotProcessCheck = await this.#verifySlotsHaveNoActiveUnityOrGit(input.involvedSlotIds);
    const allProcessesConfirmedDead = livenessCheck.allDead && slotProcessCheck.allIdle;

    if (
      primaryRepoConflict ||
      !allInvolvedSlotsClean ||
      !allProcessesConfirmedDead ||
      !concurrencyWithinLimit
    ) {
      const blockers: string[] = [];
      if (primaryRepoConflict) {
        blockers.push(`feature branch "${input.featureBranch}" is checked out in primary repo`);
      }
      if (!allInvolvedSlotsClean) blockers.push(...dirtySlotDetails);
      if (!livenessCheck.allDead) blockers.push(livenessCheck.reason);
      if (!slotProcessCheck.allIdle) blockers.push(slotProcessCheck.reason);
      if (!concurrencyWithinLimit) {
        blockers.push(
          `global feature_branch concurrency exceeded (${nonTargetHoldingBranches.length} > ${input.globalMaxConcurrency})`
        );
      }
      const retainReason = `Retaining recovery_blocked for interrupted handoff: ${blockers.join("; ")}`;

      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        eventType: "recovery.handoff.retained_blocked",
        actor: input.actor,
        payload: {
          feature_branch: input.featureBranch,
          involved_slots: input.involvedSlotIds,
          primary_repo_conflict: primaryRepoConflict,
          all_slots_clean: allInvolvedSlotsClean,
          all_processes_dead: allProcessesConfirmedDead,
          reason: retainReason
        }
      });

      return {
        category: "interrupted_handoff",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        primaryRepoConflict,
        observedBranchOwnerSlot,
        allInvolvedSlotsClean,
        allProcessesConfirmedDead,
        concurrencyWithinLimit,
        leaseCleared: false,
        leaseDispositions: blockedLeases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: false,
          detail: retainReason
        })),
        auditEvent,
        reason: retainReason
      };
    }

    const clearRes = await this.#clearBlockedLeasesVerified(blockedLeases, input.actor);
    const auditEvent = await this.#appendRecoveryAuditBestEffort({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      eventType: clearRes.allCleared
        ? "recovery.handoff.recovered"
        : "recovery.handoff.retained_blocked",
      actor: input.actor,
      payload: {
        feature_branch: input.featureBranch,
        involved_slots: input.involvedSlotIds,
        observed_branch_owner_slot: observedBranchOwnerSlot,
        all_leases_cleared: clearRes.allCleared,
        lease_dispositions: clearRes.dispositions
      }
    });

    return {
      category: "interrupted_handoff",
      status: clearRes.allCleared ? "recovered" : "retained_recovery_blocked",
      llmTokensUsedForRecovery: 0,
      idempotentNoop: false,
      primaryRepoConflict: false,
      observedBranchOwnerSlot,
      allInvolvedSlotsClean: true,
      allProcessesConfirmedDead: true,
      concurrencyWithinLimit: true,
      leaseCleared: clearRes.allCleared,
      leaseDispositions: clearRes.dispositions,
      auditEvent,
      reason: clearRes.allCleared
        ? `Interrupted worktree handoff for "${input.featureBranch}" recovered cleanly (${clearRes.dispositions.length} lease(s) cleared).`
        : `Interrupted worktree handoff could not clear all protected leases; remaining leases stay recovery_blocked.`
    };
  }

  // ===========================================================================
  // R5 — Failed Transaction 2 Lease Swap Recovery
  // ===========================================================================

  public async recoverFailedTransactionSwap(
    input: RecoverFailedTx2SwapInput
  ): Promise<RecoverFailedTx2SwapResult> {
    const anchorLease = await this.#repos.telemetryLeases.getLeaseById(input.anchorLeaseId);
    const oldLease = await this.#repos.telemetryLeases.getLeaseById(input.oldLeaseId);
    const targetLease =
      input.targetLeaseId !== undefined && input.targetLeaseId !== null
        ? await this.#repos.telemetryLeases.getLeaseById(input.targetLeaseId)
        : undefined;

    if (anchorLease === undefined || oldLease === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `Tx 2 swap recovery requires persisted anchorLease ("${input.anchorLeaseId}") and oldLease ("${input.oldLeaseId}").`,
        { projectId: input.projectId, featureRecordId: input.featureRecordId }
      );
    }

    // If Tx 2 actually committed atomically (oldLease released AND targetLease exists with active/released status),
    // report truthfully without manufacturing or mutating leases!
    if (
      oldLease.status === "released" &&
      targetLease !== undefined &&
      (targetLease.status === "active" || targetLease.status === "released") &&
      (anchorLease.status === "active" || anchorLease.status === "released")
    ) {
      return {
        category: "failed_tx2_swap",
        status: "swap_already_committed",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: true,
        manufacturedSwap: false,
        leaseCleared: false,
        leaseDispositions: [anchorLease, oldLease, targetLease].map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: false,
          detail: `Observed committed Tx 2 lease status "${lease.status}".`
        })),
        auditEvent: null,
        reason: "Persisted DB state confirms Tx 2 atomic swap already committed; zero mutations performed."
      };
    }

    const candidateLeases = [anchorLease, oldLease, ...(targetLease !== undefined ? [targetLease] : [])];
    const holdingLeases = candidateLeases.filter(
      (lease) => lease.status === "active" || lease.status === "recovery_blocked"
    );

    if (holdingLeases.length === 0) {
      return {
        category: "failed_tx2_swap",
        status: "already_recovered",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: true,
        manufacturedSwap: false,
        leaseCleared: true,
        leaseDispositions: candidateLeases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: true,
          detail: `Lease already in non-holding status "${lease.status}".`
        })),
        auditEvent: null,
        reason: "Failed Tx 2 swap already recovered; zero holding leases remain."
      };
    }

    // Quarantine any still-active swap leases first (NEVER manufacture a swap!)
    const blockedLeases = await this.#ensureLeasesRecoveryBlocked(
      holdingLeases,
      input.reason?.trim() || `Failed Tx 2 lease swap recovery for "${input.featureBranch}".`,
      input.actor
    );

    // Check worktree cleanliness, primary repo conflict, and process liveness on all involved slots
    const worktrees = await this.#listGitWorktrees();
    const primaryConflict = worktrees.some(
      (entry) =>
        worktreePathsEqual(entry.worktreePath, this.#repoRoot) &&
        stripRefsHeads(entry.branchRef) === input.featureBranch
    );

    const dirtyReasons: string[] = [];
    for (const slotId of input.involvedSlotIds) {
      const slotPath = this.#resolveSlotPath(slotId);
      if (slotPath === null) {
        dirtyReasons.push(`slot "${slotId}" path unavailable`);
        continue;
      }
      const st = await this.#inspectWorktreeGitState(slotPath);
      if (st.clean !== true) {
        dirtyReasons.push(`slot "${slotId}": ${st.reason ?? "dirty"}`);
      }
    }

    const liveness = await this.#verifyAllLeasesDead(blockedLeases);
    const slotIdle = await this.#verifySlotsHaveNoActiveUnityOrGit(input.involvedSlotIds);

    if (primaryConflict || dirtyReasons.length > 0 || !liveness.allDead || !slotIdle.allIdle) {
      const blockers: string[] = [];
      if (primaryConflict) blockers.push(`primary repo holds "${input.featureBranch}"`);
      blockers.push(...dirtyReasons);
      if (!liveness.allDead) blockers.push(liveness.reason);
      if (!slotIdle.allIdle) blockers.push(slotIdle.reason);
      const retainReason = `Retaining recovery_blocked after failed Tx 2 swap: ${blockers.join("; ")}`;

      const auditEvent = await this.#appendRecoveryAuditBestEffort({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        eventType: "recovery.tx2_swap.retained_blocked",
        actor: input.actor,
        payload: {
          anchor_lease_id: anchorLease.id,
          old_lease_id: oldLease.id,
          target_lease_id: targetLease?.id ?? null,
          reason: retainReason
        }
      });

      return {
        category: "failed_tx2_swap",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        idempotentNoop: false,
        manufacturedSwap: false,
        leaseCleared: false,
        leaseDispositions: blockedLeases.map((lease) => ({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: false,
          detail: retainReason
        })),
        auditEvent,
        reason: retainReason
      };
    }

    const clearRes = await this.#clearBlockedLeasesVerified(blockedLeases, input.actor);
    const auditEvent = await this.#appendRecoveryAuditBestEffort({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      eventType: clearRes.allCleared
        ? "recovery.tx2_swap.recovered"
        : "recovery.tx2_swap.retained_blocked",
      actor: input.actor,
      payload: {
        anchor_lease_id: anchorLease.id,
        old_lease_id: oldLease.id,
        target_lease_id: targetLease?.id ?? null,
        manufactured_swap: false,
        all_leases_cleared: clearRes.allCleared,
        lease_dispositions: clearRes.dispositions
      }
    });

    return {
      category: "failed_tx2_swap",
      status: clearRes.allCleared ? "recovered_swap_aborted" : "retained_recovery_blocked",
      llmTokensUsedForRecovery: 0,
      idempotentNoop: false,
      manufacturedSwap: false,
      leaseCleared: clearRes.allCleared,
      leaseDispositions: clearRes.dispositions,
      auditEvent,
      reason: clearRes.allCleared
        ? `Aborted Tx 2 lease swap recovered safely without manufacturing a swap (${clearRes.dispositions.length} lease(s) cleared).`
        : "Failed Tx 2 swap recovery could not clear all protected leases; retaining recovery_blocked."
    };
  }

  // ===========================================================================
  // R6 — Committed Git SHA Reconciliation (Strict T2..T4b -> T5 -> T6 -> T7 -> T9)
  // ===========================================================================

  public async reconcileCommittedTaskSha(
    input: ReconcileCommittedTaskShaRecoveryInput
  ): Promise<ReconcileCommittedTaskShaRecoveryResult> {
    if (
      input.activeLease.taskId !== input.taskId ||
      input.activeLease.attemptId !== input.attemptId ||
      input.activeLease.slotId !== input.slotId
    ) {
      throw new WorktreeError(
        "WT_STALE_LEASE_FENCING",
        `Active lease "${input.activeLease.leaseId}" does not match target (${input.slotId}/${input.taskId}/${input.attemptId}).`,
        { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    // Phase 1 (outside DB tx): verify active lease fencing, zero active Unity/Git, baseline non-quarantined,
    // and authoritative Git commit trailers + branch + ancestry provenance!
    await this.#leaseManager.assertResourceLeaseFencingValid(input.activeLease);

    const slotIdle = await this.#verifySlotsHaveNoActiveUnityOrGit([input.slotId], input.worktreePath);
    if (!slotIdle.allIdle) {
      throw new WorktreeError(
        "WT_GIT_PROCESS_ACTIVE",
        `Refusing committed SHA reconciliation on "${input.slotId}": ${slotIdle.reason}`,
        { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    if (await this.#isSpecRevisionBaselineQuarantined(input.specRevisionId)) {
      throw new WorkflowError(
        "WF_BASELINE_INVALIDATED",
        `Refusing committed SHA reconciliation for task "${input.taskKey}": active source baseline for "${input.specRevisionId}" is quarantined (INVALIDATED_BASELINE).`,
        {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          taskId: input.taskId,
          attemptId: input.attemptId
        }
      );
    }

    // Verify exact Git branch & HEAD commit
    const branchRes = await this.#git.exec(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      input.worktreePath
    );
    if (branchRes.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `Failed to resolve current Git branch for reconciliation: ${branchRes.stderr.trim()}`
      );
    }
    const branchName = branchRes.stdout.trim();
    if (branchName !== input.featureBranch) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `Worktree branch "${branchName}" does not match expected feature branch "${input.featureBranch}" for committed SHA reconciliation.`,
        { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const headRes = await this.#git.exec(["rev-parse", "--verify", "HEAD^{commit}"], input.worktreePath);
    if (headRes.exitCode !== 0 || !HEX_40_PATTERN.test(headRes.stdout.trim())) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `Failed to resolve valid 40-hex HEAD commit SHA in "${input.worktreePath}".`
      );
    }
    const headSha = headRes.stdout.trim().toLowerCase();

    if (input.expectedCommitSha !== undefined) {
      const expected = assertValidCommitSha(input.expectedCommitSha, "expected_commit_sha");
      if (headSha !== expected) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `Git HEAD (${headSha}) does not match expected commit SHA (${expected}).`,
          { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId, commitSha: headSha }
        );
      }
    }

    // Strictly verify authoritative commit message trailers
    const bodyRes = await this.#git.exec(["log", "-1", "--format=%B", headSha], input.worktreePath);
    if (bodyRes.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `Failed to read commit message trailers for ${headSha}: ${bodyRes.stderr.trim()}`
      );
    }
    const trailerLines = parseExactCommitTrailers(bodyRes.stdout);
    const hasAllTrailers =
      trailerLines.has(`Task-Id: ${input.taskId}`) &&
      trailerLines.has(`Task-Key: ${input.taskKey}`) &&
      trailerLines.has(`Attempt-Id: ${input.attemptId}`) &&
      trailerLines.has(`Spec-Revision: ${input.specRevision}`);

    if (!hasAllTrailers) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `Git HEAD (${headSha}) lacks required authoritative trailers (Task-Id, Task-Key, Attempt-Id, Spec-Revision); refusing reconciliation.`,
        { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId, commitSha: headSha }
      );
    }

    // Verify beforeTaskRef ancestry if recorded on attempt (must be strict ancestor: HEAD !== beforeTaskRef)
    const preAttempt = await this.#repos.tasks.getLatestAttemptForTask(input.taskId);
    if (preAttempt?.beforeTaskRef !== null && preAttempt?.beforeTaskRef !== undefined) {
      const beforeSha = assertValidCommitSha(preAttempt.beforeTaskRef, "before_task_ref");
      if (headSha === beforeSha) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `Git HEAD (${headSha}) equals before_task_ref (${beforeSha}); no new commit exists to reconcile.`,
          { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId }
        );
      }
      const isAnc = await this.#gitInspector.isAncestor(beforeSha, headSha);
      if (!isAnc) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `before_task_ref (${beforeSha}) is not an ancestor of HEAD (${headSha}); refusing conflicting provenance reconciliation.`,
          { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId, commitSha: headSha }
        );
      }
    }

    // Phase 2 (pure DB transaction in strict canonical order: T2..T4b(S) -> T5(U) -> T6(U) -> T7(S) -> T9(I))
    const tier4bLockHook = this.#sourceBaselines?.createTier4bLockHook();

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Tier 2 -> Tier 3 -> Tier 4a -> Tier 4b (FOR SHARE)
        await lockFeatureGovernanceRowsForShare(tx, {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          ...(tier4bLockHook !== undefined ? { tier4bLockHook } : {})
        });

        // Re-check baseline quarantine inside locked governance view!
        if (this.#sourceBaselines !== undefined) {
          const quarantines = await this.#sourceBaselines.listQuarantineEventsForRevision(
            input.specRevisionId,
            tx
          );
          if (quarantines.length > 0) {
            throw new WorkflowError(
              "WF_BASELINE_INVALIDATED",
              `Baseline for spec revision "${input.specRevisionId}" was quarantined before commit SHA reconciliation committed.`,
              {
                projectId: input.projectId,
                featureRecordId: input.featureRecordId,
                specRevisionId: input.specRevisionId,
                taskId: input.taskId,
                attemptId: input.attemptId
              }
            );
          }
        }

        // Tier 5: tasks FOR UPDATE
        await tx.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [input.taskId]);
        const task = await this.#repos.tasks.getTaskById(input.taskId, tx);
        if (
          task === undefined ||
          task.projectId !== input.projectId ||
          task.featureRecordId !== input.featureRecordId ||
          task.specRevisionId !== input.specRevisionId
        ) {
          throw new WorktreeError(
            "WT_INVALID_INPUT",
            `Task "${input.taskId}" ownership/specRevision does not match reconciliation request.`,
            { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId }
          );
        }
        if (task.currentState !== "Static Check" || task.staticCheckStatus !== "pass") {
          throw new WorktreeError(
            "WT_STATIC_CHECK_REQUIRED",
            `Cannot reconcile committed SHA for task "${input.taskKey}": expected state="Static Check" and staticCheckStatus="pass" (found state="${task.currentState}", staticCheckStatus="${task.staticCheckStatus ?? "none"}").`,
            { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId }
          );
        }

        // Tier 6: task_runs & task_attempts FOR UPDATE
        await tx.query("SELECT id FROM task_runs WHERE id = $1 FOR UPDATE", [input.taskRunId]);
        await tx.query("SELECT id FROM task_attempts WHERE id = $1 FOR UPDATE", [input.attemptId]);
        const attempt = await this.#repos.tasks.getLatestAttemptForTask(input.taskId, tx);
        if (
          attempt === undefined ||
          attempt.id !== input.attemptId ||
          attempt.taskRunId !== input.taskRunId ||
          attempt.state !== "Static Check"
        ) {
          throw new WorktreeError(
            "WT_STATIC_CHECK_REQUIRED",
            `Attempt "${input.attemptId}" is not the latest attempt in "Static Check" for task "${input.taskKey}".`,
            { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId }
          );
        }

        // Idempotent replay vs conflicting commit SHA CAS check
        if (attempt.commitSha !== null) {
          if (attempt.commitSha.toLowerCase() === headSha) {
            return {
              category: "committed_sha_reconciliation" as const,
              status: "already_reconciled" as const,
              llmTokensUsedForRecovery: 0 as const,
              idempotentReplay: true,
              commitSha: headSha,
              branchName,
              taskId: input.taskId,
              attemptId: input.attemptId,
              auditEvent: null
            };
          }
          throw new WorktreeError(
            "WT_DUPLICATE_COMMIT",
            `Attempt "${input.attemptId}" already has persisted commit SHA "${attempt.commitSha}", conflicting with HEAD "${headSha}".`,
            { slotId: input.slotId, taskId: input.taskId, attemptId: input.attemptId, commitSha: headSha }
          );
        }

        // Tier 7: re-verify active lease fencing strictly AFTER T5/T6 locks and BEFORE T9 audit!
        await this.#leaseManager.assertResourceLeaseFencingValid(input.activeLease, tx);

        await tx.query("UPDATE tasks SET latest_commit_sha = $1, updated_at = NOW() WHERE id = $2", [
          headSha,
          input.taskId
        ]);
        await tx.query(
          "UPDATE task_runs SET commit_sha = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3",
          [headSha, input.taskRunId, input.taskId]
        );
        await tx.query(
          "UPDATE task_attempts SET commit_sha = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3",
          [headSha, input.attemptId, input.taskId]
        );

        // Tier 9: append immutable reconciliation audit event
        const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            specRevisionId: input.specRevisionId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            eventType: "worktree.commit_sha_reconciled",
            actor: input.actor,
            payload: {
              slot_id: input.slotId,
              branch_name: branchName,
              commit_sha: headSha,
              task_key: input.taskKey,
              spec_revision: input.specRevision,
              fencing_token: input.activeLease.fencingToken
            }
          },
          tx
        );

        return {
          category: "committed_sha_reconciliation" as const,
          status: "reconciled" as const,
          llmTokensUsedForRecovery: 0 as const,
          idempotentReplay: false,
          commitSha: headSha,
          branchName,
          taskId: input.taskId,
          attemptId: input.attemptId,
          auditEvent
        };
      },
      { operation: "reconcileCommittedTaskSha", retryOnLockFailure: true }
    );
  }

  // ===========================================================================
  // R7 — Supervised Fenced Rollback Orchestration (Reusing P4-T04 Machinery)
  // ===========================================================================

  public async recoverWithFencedRollback(
    input: RecoverWithFencedRollbackInput
  ): Promise<RecoverWithFencedRollbackResult> {
    const slotId = input.rollback.slot.slotId;
    const manager = this.#worktreeManagersBySlot[slotId];
    if (manager === undefined) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `No FixedWorktreeManager configured in WorkflowRecoveryService for slot "${slotId}".`,
        { slotId, taskId: input.rollback.taskId, attemptId: input.rollback.attemptId }
      );
    }

    // Check if baseline is quarantined: if so, NEVER permit recoverable=true / Ready!
    const baselineQuarantined = await this.#isSpecRevisionBaselineQuarantined(input.specRevisionId);
    const callerResolveTask = input.rollback.resolveTask;
    const effectiveRollbackInput: RollbackFailedTaskUnderFencedLeaseInput =
      baselineQuarantined && callerResolveTask !== undefined
        ? {
            ...input.rollback,
            resolveTask: async (ctx) => {
              const resolved = await callerResolveTask({
                ...ctx,
                rollbackClean: false,
                rollbackReason: `Baseline quarantined (INVALIDATED_BASELINE); forced Blocked after fenced rollback. (${ctx.rollbackReason})`
              });
              if (resolved.finalTaskState === "Ready" || resolved.canRetry) {
                throw new WorkflowError(
                  "WF_BASELINE_INVALIDATED",
                  "Refusing Ready/retry task resolution under quarantined baseline during fenced rollback.",
                  {
                    taskId: input.rollback.taskId,
                    specRevisionId: input.specRevisionId,
                    toState: resolved.finalTaskState
                  }
                );
              }
              return resolved;
            }
          }
        : input.rollback;

    // Pre-rollback liveness check (never reset worktree while Unity/Git active or liveness uncertain!)
    const slotIdle = await this.#verifySlotsHaveNoActiveUnityOrGit([slotId], input.worktreePath);
    if (!slotIdle.allIdle) {
      const protectedLeases = [
        input.rollback.slot.lease,
        ...(input.rollback.slot.branchLease !== undefined ? [input.rollback.slot.branchLease] : [])
      ];
      for (const token of protectedLeases) {
        try {
          await this.#leaseManager.markResourceLeaseRecoveryBlocked(
            token,
            `Pre-rollback liveness guard failed: ${slotIdle.reason}`,
            input.rollback.actor
          );
        } catch {
          // Best-effort quarantine
        }
      }
      return {
        category: "fenced_rollback",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        baselineQuarantined,
        finalTaskState: null,
        finalTaskStateConfirmed: false,
        leasesReleased: false,
        rollbackResult: null,
        reason: `Refusing fenced rollback while active/uncertain Unity or Git process exists: ${slotIdle.reason}`
      };
    }

    const rollbackResult = await manager.rollbackFailedTaskUnderFencedLease(effectiveRollbackInput);
    const cleanSuccess =
      rollbackResult.status === "rolled_back_clean" &&
      rollbackResult.leasesReleased &&
      !rollbackResult.leasesBlockedForRecovery;

    // Never expose an uncommitted Ready state if rollback was uncertain or task resolution failed!
    const confirmedFinalState: TaskState | null = rollbackResult.finalTaskState;
    const confirmed =
      confirmedFinalState !== null && rollbackResult.status !== "recovery_unconfirmed";

    if (baselineQuarantined && confirmedFinalState === "Ready") {
      return {
        category: "fenced_rollback",
        status: "retained_recovery_blocked",
        llmTokensUsedForRecovery: 0,
        baselineQuarantined: true,
        finalTaskState: null,
        finalTaskStateConfirmed: false,
        leasesReleased: false,
        rollbackResult,
        reason: "Refused Ready disposition under quarantined baseline."
      };
    }

    return {
      category: "fenced_rollback",
      status: cleanSuccess ? "rolled_back_clean" : "retained_recovery_blocked",
      llmTokensUsedForRecovery: 0,
      baselineQuarantined,
      finalTaskState: confirmed ? confirmedFinalState : null,
      finalTaskStateConfirmed: confirmed,
      leasesReleased: cleanSuccess,
      rollbackResult,
      reason: rollbackResult.reason
    };
  }

  // ===========================================================================
  // Internal Deterministic Helpers
  // ===========================================================================

  async #isSpecRevisionBaselineQuarantined(specRevisionId: string): Promise<boolean> {
    if (this.#sourceBaselines === undefined) {
      return false;
    }
    try {
      const events = await this.#sourceBaselines.listQuarantineEventsForRevision(specRevisionId);
      return events.length > 0;
    } catch {
      return false;
    }
  }

  async #loadLeasesById(leaseIds: readonly string[]): Promise<readonly ResourceLeaseRecord[]> {
    const leases: ResourceLeaseRecord[] = [];
    for (const id of leaseIds) {
      const lease = await this.#repos.telemetryLeases.getLeaseById(id);
      if (lease !== undefined) {
        leases.push(lease);
      }
    }
    return leases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async #ensureLeasesRecoveryBlocked(
    leases: readonly ResourceLeaseRecord[],
    reason: string,
    actor: string
  ): Promise<readonly ResourceLeaseRecord[]> {
    const ordered = [...leases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const results: ResourceLeaseRecord[] = [];
    for (const lease of ordered) {
      if (lease.status === "recovery_blocked") {
        results.push(lease);
        continue;
      }
      if (lease.status === "active") {
        try {
          const updated = await this.#leaseManager.markResourceLeaseRecoveryBlocked(
            toResourceLeaseToken(lease),
            reason,
            actor
          );
          results.push(updated ?? lease);
        } catch {
          results.push(lease);
        }
        continue;
      }
      results.push(lease);
    }
    return results;
  }

  async #verifyAllLeasesDead(
    leases: readonly ResourceLeaseRecord[]
  ): Promise<{ readonly allDead: boolean; readonly reason: string }> {
    for (const lease of leases) {
      try {
        const probe = await this.#livenessVerifier.verifyOwnerTerminated(lease);
        if (!probe.safeToRecover) {
          return {
            allDead: false,
            reason: `Lease "${lease.id}" (${lease.slotId}): ${probe.reason}`
          };
        }
      } catch (error) {
        const detail = redactSecretsFromText(error instanceof Error ? error.message : String(error));
        return {
          allDead: false,
          reason: `Liveness verifier threw for lease "${lease.id}": ${detail}`
        };
      }
    }
    return { allDead: true, reason: "All holding leases verified terminated with zero active Unity/Git processes." };
  }

  async #verifySlotsHaveNoActiveUnityOrGit(
    slotIds: readonly string[],
    explicitWorktreePath?: string
  ): Promise<{ readonly allIdle: boolean; readonly reason: string }> {
    for (const slotId of slotIds) {
      const slotPath = explicitWorktreePath ?? this.#resolveSlotPath(slotId);
      if (slotPath === null) {
        return {
          allIdle: false,
          reason: `Cannot resolve worktree path for slot "${slotId}" to verify Unity/Git liveness.`
        };
      }
      if (this.#unityDetector !== undefined) {
        try {
          const unity = await this.#unityDetector.findActiveUnityProcesses(slotPath);
          if (!unity.probeReliable) {
            return {
              allIdle: false,
              reason: `Unity probe unreliable on "${slotId}": ${unity.reason ?? "unknown"}`
            };
          }
          if (unity.activeProcesses.length > 0) {
            return {
              allIdle: false,
              reason: `Active Unity process(es) detected on "${slotId}": ${unity.activeProcesses.map((p) => p.pid).join(", ")}`
            };
          }
        } catch (error) {
          return {
            allIdle: false,
            reason: `Unity probe threw on "${slotId}": ${error instanceof Error ? error.message : String(error)}`
          };
        }
      }
      if (this.#gitProcessDetector !== undefined) {
        try {
          const git = await this.#gitProcessDetector.findActiveGitProcesses(slotPath);
          if (!git.probeReliable) {
            return {
              allIdle: false,
              reason: `Git process probe unreliable on "${slotId}": ${git.reason ?? "unknown"}`
            };
          }
          if (git.activeProcesses.length > 0) {
            return {
              allIdle: false,
              reason: `Active Git process(es) detected on "${slotId}": ${git.activeProcesses.map((p) => p.pid).join(", ")}`
            };
          }
        } catch (error) {
          return {
            allIdle: false,
            reason: `Git process probe threw on "${slotId}": ${error instanceof Error ? error.message : String(error)}`
          };
        }
      }
    }
    return { allIdle: true, reason: "Zero active Unity or Git processes on involved slot(s)." };
  }

  async #inspectWorktreeGitState(worktreePath: string): Promise<{
    readonly clean: boolean | null;
    readonly headSha: string | null;
    readonly status: GitWorkingTreeStatus | null;
    readonly reason: string | null;
  }> {
    try {
      const statusRes = await this.#git.exec(
        ["status", "--porcelain=v1", "-z", "-uall"],
        worktreePath
      );
      if (statusRes.exitCode !== 0) {
        return {
          clean: null,
          headSha: null,
          status: null,
          reason: `git status failed (exit ${statusRes.exitCode}): ${statusRes.stderr.trim()}`
        };
      }
      const parsed = parseGitStatusPorcelainZ(statusRes.stdout);

      let headSha: string | null = null;
      const headRes = await this.#git.exec(["rev-parse", "--verify", "HEAD^{commit}"], worktreePath);
      if (headRes.exitCode === 0 && HEX_40_PATTERN.test(headRes.stdout.trim())) {
        headSha = headRes.stdout.trim().toLowerCase();
      }

      if (!parsed.clean) {
        const dirtyCount =
          parsed.stagedPaths.length +
          parsed.unstagedPaths.length +
          parsed.untrackedPaths.length +
          parsed.conflictedPaths.length;
        return {
          clean: false,
          headSha,
          status: parsed,
          reason: `Worktree "${worktreePath}" has ${dirtyCount} uncommitted/untracked/conflicted path(s).`
        };
      }

      return { clean: true, headSha, status: parsed, reason: null };
    } catch (error) {
      return {
        clean: null,
        headSha: null,
        status: null,
        reason: `Git worktree inspection threw: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  async #listGitWorktrees(): Promise<readonly GitWorktreeListEntry[]> {
    const res = await this.#git.exec(["worktree", "list", "--porcelain"], this.#repoRoot);
    if (res.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `git worktree list --porcelain failed (exit ${res.exitCode}): ${res.stderr.trim()}`
      );
    }
    return parseWorktreeListPorcelain(res.stdout);
  }

  #resolveSlotPath(slotId: string): string | null {
    if (this.#slotPathResolver !== undefined) {
      return this.#slotPathResolver(slotId);
    }
    const mgr = this.#worktreeManagersBySlot[slotId];
    return mgr !== undefined ? mgr.worktreePath : null;
  }

  #resolveSlotIdFromWorktreePath(
    worktreePath: string,
    candidateSlotIds: readonly string[]
  ): string | null {
    for (const slotId of candidateSlotIds) {
      const slotPath = this.#resolveSlotPath(slotId);
      if (slotPath !== null && worktreePathsEqual(slotPath, worktreePath)) {
        return slotId;
      }
    }
    return null;
  }

  async #driveTaskToTerminalBlocked(input: {
    readonly task: TaskRecord;
    readonly attempt: TaskAttemptRecord;
    readonly expectedSpecRevision: string;
    readonly expectedSnapshotHash: string;
    readonly actor: string;
    readonly reason: string;
  }): Promise<{
    readonly finalState: TaskState | null;
    readonly confirmed: boolean;
    readonly detail: string;
  }> {
    let state = input.task.currentState;
    if (state === "Blocked") {
      return { finalState: "Blocked", confirmed: true, detail: "Task already Blocked." };
    }
    if (state === "Completed") {
      return { finalState: "Completed", confirmed: true, detail: "Task already Completed." };
    }
    try {
      if (state === "Ready") {
        await this.#workflow.startTaskAttempt({
          taskId: input.task.id,
          attemptId: input.attempt.id,
          expectedSpecRevisionId: input.task.specRevisionId,
          expectedSpecRevision: input.expectedSpecRevision,
          expectedSnapshotHash: input.expectedSnapshotHash,
          actor: input.actor
        });
        state = "Running";
      }
      if (state === "Running" || state === "Static Check") {
        await this.#workflow.recordFailure({
          taskId: input.task.id,
          attemptId: input.attempt.id,
          expectedSpecRevisionId: input.task.specRevisionId,
          expectedFromState: state,
          actor: input.actor,
          failureReason: input.reason
        });
        state = "Failed";
      }
      if (state === "Failed") {
        const resolved = await this.#workflow.resolveFailedTask({
          taskId: input.task.id,
          failedAttemptId: input.attempt.id,
          expectedSpecRevisionId: input.task.specRevisionId,
          expectedSpecRevision: input.expectedSpecRevision,
          expectedSnapshotHash: input.expectedSnapshotHash,
          actor: input.actor,
          recoverable: false,
          forceBlockReason: input.reason
        });
        return {
          finalState: resolved.task.currentState,
          confirmed: true,
          detail: "Transitioned cleanly to terminal Blocked."
        };
      }
      return {
        finalState: state,
        confirmed: true,
        detail: `Preserved state "${state}".`
      };
    } catch (error) {
      return {
        finalState: null,
        confirmed: false,
        detail: redactSecretsFromText(error instanceof Error ? error.message : String(error))
      };
    }
  }

  async #clearBlockedLeasesVerified(
    leases: readonly ResourceLeaseRecord[],
    actor: string
  ): Promise<{
    readonly allCleared: boolean;
    readonly dispositions: readonly LeaseRecoveryDisposition[];
  }> {
    const ordered = [...leases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const dispositions: LeaseRecoveryDisposition[] = [];

    for (const lease of ordered) {
      if (lease.status === "released" || lease.status === "expired") {
        dispositions.push({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: true,
          detail: `Lease already in non-holding status "${lease.status}".`
        });
        continue;
      }
      if (lease.status !== "recovery_blocked") {
        dispositions.push({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: lease.status,
          cleared: false,
          detail: `Expected recovery_blocked lease before verified clearance (observed "${lease.status}").`
        });
        continue;
      }

      try {
        const res: LeaseRecoveryResult = await this.#leaseManager.recoverBlockedLeaseWithVerifier(
          lease.id,
          lease.fencingToken,
          this.#livenessVerifier,
          actor
        );
        dispositions.push({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: res.lease.status,
          cleared: res.lease.status === "released" || res.lease.status === "expired",
          detail: "Cleared cleanly via verified SlotLivenessVerifier."
        });
      } catch (error) {
        dispositions.push({
          leaseId: lease.id,
          resourceType: lease.resourceType,
          slotId: lease.slotId,
          fencingToken: lease.fencingToken,
          previousStatus: lease.status,
          finalStatus: "recovery_blocked",
          cleared: false,
          detail: redactSecretsFromText(error instanceof Error ? error.message : String(error))
        });
      }
    }

    return {
      allCleared: dispositions.every((d) => d.cleared),
      dispositions
    };
  }

  async #appendRecoveryAuditBestEffort(input: {
    readonly projectId: string;
    readonly featureRecordId?: string;
    readonly specRevisionId?: string;
    readonly taskId?: string;
    readonly attemptId?: string;
    readonly eventType: string;
    readonly actor: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }): Promise<AuditEventRecord | null> {
    try {
      return await this.#repos.telemetryLeases.appendAuditEvent(input);
    } catch {
      return null;
    }
  }
}
