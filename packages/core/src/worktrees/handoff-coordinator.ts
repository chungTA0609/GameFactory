import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  FactoryRepositories,
  LeaseResourceType,
  ResourceLeaseRecord,
  TransactionalDatabase
} from "../repositories/index.js";
import { runPureDbTransaction } from "../repositories/index.js";
import {
  DEFAULT_SLOT_RESOURCE_TYPE,
  formatFeatureBranchLeaseKey,
  formatScopedSlotLeaseKey,
  ResourceLeaseManager,
  SchedulerError,
  toResourceLeaseToken,
  type ResourceLeaseToken
} from "../scheduler/index.js";
import {
  WindowsGitProcessDetector,
  WorktreeCheckoutInspector,
  worktreePathsEqual
} from "./checkout-inspector.js";
import { WorktreeError } from "./errors.js";
import { ChildProcessGitRunner, parseGitStatusPorcelainZ } from "./git-runner.js";
import { WindowsUnityProcessDetector } from "./process-guard.js";
import type {
  FeatureBranchHandoffCoordinatorConfig,
  FeatureBranchHandoffInput,
  FeatureBranchHandoffResult,
  GitCommandRunner,
  GitProcessDetector,
  HandoffRuleApplied,
  UnityProcessDetector,
  WorktreeSlotCheckoutState
} from "./types.js";

const DEFAULT_HANDOFF_LEASE_TTL_MS = 5 * 60 * 1000;

function throwUnsafeSlotError(slot: WorktreeSlotCheckoutState, operation: string): never {
  if (!slot.registeredInGit || !slot.isIsolatedSecondaryWorktree || !slot.existsOnDisk) {
    throw new WorktreeError(
      "WT_NOT_ISOLATED_WORKTREE",
      `Refusing "${operation}" on slot "${slot.slotId}": ${slot.unsafeReasons.join("; ")}`,
      { slotId: slot.slotId, worktreePath: slot.worktreePath }
    );
  }
  if (!slot.unityProbe.probeReliable) {
    throw new WorktreeError(
      "WT_UNITY_PROBE_UNCERTAIN",
      `Refusing "${operation}" on slot "${slot.slotId}": ${slot.unityProbe.reason ?? "Unity process probe unreliable"}`,
      { slotId: slot.slotId, worktreePath: slot.worktreePath }
    );
  }
  if (slot.unityProbe.activeProcesses.length > 0) {
    throw new WorktreeError(
      "WT_UNITY_PROCESS_ACTIVE",
      `Refusing "${operation}" on slot "${slot.slotId}": active Unity process(es) detected.`,
      { slotId: slot.slotId, worktreePath: slot.worktreePath }
    );
  }
  if (!slot.gitProcessProbe.probeReliable) {
    throw new WorktreeError(
      "WT_GIT_PROBE_UNCERTAIN",
      `Refusing "${operation}" on slot "${slot.slotId}": ${slot.gitProcessProbe.reason ?? "Git process probe unreliable"}`,
      { slotId: slot.slotId, worktreePath: slot.worktreePath }
    );
  }
  if (slot.gitProcessProbe.activeProcesses.length > 0) {
    throw new WorktreeError(
      "WT_GIT_PROCESS_ACTIVE",
      `Refusing "${operation}" on slot "${slot.slotId}": active Git process(es) detected.`,
      { slotId: slot.slotId, worktreePath: slot.worktreePath }
    );
  }
  if (!slot.isClean) {
    const sample =
      slot.gitStatus !== null
        ? [
            ...slot.gitStatus.conflictedPaths,
            ...slot.gitStatus.stagedPaths,
            ...slot.gitStatus.unstagedPaths,
            ...slot.gitStatus.untrackedPaths
          ].slice(0, 10)
        : [];
    throw new WorktreeError(
      "WT_DIRTY_WORKING_TREE",
      `Refusing "${operation}" on slot "${slot.slotId}": worktree is dirty${sample.length > 0 ? ` (${sample.join(", ")})` : ""}.`,
      { slotId: slot.slotId, worktreePath: slot.worktreePath, blockedPaths: sample }
    );
  }
  throw new WorktreeError(
    "WT_OWNERSHIP_UNCERTAIN",
    `Refusing "${operation}" on slot "${slot.slotId}": ${slot.unsafeReasons.join("; ")}`,
    { slotId: slot.slotId, worktreePath: slot.worktreePath }
  );
}

/**
 * Concurrency-aware feature branch handoff & sticky affinity coordinator (P4-T03).
 *
 * Enforces Architecture v1.0 Section 9.2 Rules 1–4C:
 * - Independent per-`resource_type` `globalMaxConcurrency` (`unity_editor`, `worktree_slot`,
 *   `feature_branch`), counting both `active` and `recovery_blocked` leases with zero bypass.
 * - Rule 1: Primary repository conflict -> fail closed (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`).
 * - Rule 2: Sticky affinity on idle secondary slot (preserves warm `Library/`).
 * - Rule 3: Unowned branch onto free detached slot.
 * - Rule 4A: Detached transfer `slot-old -> slot-new` keeping `L_branch` continuously active
 *   (peak 1 branch lease, peak 1 slot lease at `globalMaxConcurrency = 1`).
 * - Rule 4B: Sequential unowned branch displacement on `slot-k` keeping `L_slot_k` continuously
 *   active and swapping `L_branch_other -> L_branch` atomically (never holding 2 branch leases
 *   at `globalMaxConcurrency = 1`).
 * - Rule 4C: Simultaneous 2-branch displacement -> deterministically refused at limit 1
 *   (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`); permitted at limit >= 2 only when
 *   `holding('feature_branch') + 2 <= globalMaxConcurrency` in `ORDER BY resource_key ASC`.
 * - Failure safety: uncertain mid-handoff leases are marked `recovery_blocked`, NEVER silently
 *   released in a `finally` block.
 */
export class FeatureBranchHandoffCoordinator {
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;
  readonly #leaseManager: ResourceLeaseManager;
  readonly #inspector: WorktreeCheckoutInspector;
  readonly #git: GitCommandRunner;
  readonly #unityDetector: UnityProcessDetector;
  readonly #gitProcessDetector: GitProcessDetector;
  readonly #repoRoot: string;
  readonly #slotIds: readonly string[];
  readonly #slotResourceType: LeaseResourceType;
  readonly #globalMaxConcurrency: number;
  readonly #defaultLeaseTtlMs: number;

  public constructor(
    config: FeatureBranchHandoffCoordinatorConfig,
    deps: {
      readonly db: TransactionalDatabase;
      readonly repos: FactoryRepositories;
      readonly leaseManager?: ResourceLeaseManager;
      readonly inspector?: WorktreeCheckoutInspector;
      readonly git?: GitCommandRunner;
      readonly unityDetector?: UnityProcessDetector;
      readonly gitProcessDetector?: GitProcessDetector;
    }
  ) {
    const globalMaxConcurrency = config.globalMaxConcurrency ?? 1;
    if (!Number.isInteger(globalMaxConcurrency) || globalMaxConcurrency < 1) {
      throw new SchedulerError(
        "SCH_INVALID_CONCURRENCY",
        `globalMaxConcurrency must be an integer >= 1 (received ${String(globalMaxConcurrency)}).`
      );
    }

    const defaultLeaseTtlMs = config.defaultLeaseTtlMs ?? DEFAULT_HANDOFF_LEASE_TTL_MS;
    if (!Number.isInteger(defaultLeaseTtlMs) || defaultLeaseTtlMs <= 0) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `defaultLeaseTtlMs must be a positive integer (received ${String(defaultLeaseTtlMs)}).`
      );
    }

    this.#db = deps.db;
    this.#repos = deps.repos;
    this.#repoRoot = resolve(config.repoRoot);
    this.#slotIds = [...new Set(config.slotIds.map((s) => s.trim()).filter((s) => s.length > 0))];
    if (this.#slotIds.length === 0) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        "FeatureBranchHandoffCoordinator requires at least one slotId."
      );
    }
    this.#slotResourceType = config.slotResourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;
    this.#globalMaxConcurrency = globalMaxConcurrency;
    this.#defaultLeaseTtlMs = defaultLeaseTtlMs;
    this.#git = deps.git ?? new ChildProcessGitRunner();
    this.#unityDetector = deps.unityDetector ?? new WindowsUnityProcessDetector();
    this.#gitProcessDetector = deps.gitProcessDetector ?? new WindowsGitProcessDetector();
    this.#leaseManager =
      deps.leaseManager ??
      new ResourceLeaseManager(deps.db, deps.repos, {
        defaultGlobalMaxConcurrency: this.#globalMaxConcurrency
      });
    this.#inspector =
      deps.inspector ??
      new WorktreeCheckoutInspector(
        {
          repoRoot: config.repoRoot,
          worktreesRoot: config.worktreesRoot,
          slotIds: this.#slotIds,
          slotResourceType: this.#slotResourceType
        },
        {
          repos: deps.repos,
          git: this.#git,
          unityDetector: this.#unityDetector,
          gitProcessDetector: this.#gitProcessDetector
        }
      );
  }

  public get globalMaxConcurrency(): number {
    return this.#globalMaxConcurrency;
  }

  public get inspector(): WorktreeCheckoutInspector {
    return this.#inspector;
  }

  public get leaseManager(): ResourceLeaseManager {
    return this.#leaseManager;
  }

  async #assertSlotCleanAndIdleBeforeGit(slotPath: string, slotId: string, operation: string): Promise<void> {
    const unityProbe = await this.#unityDetector.findActiveUnityProcesses(slotPath);
    if (!unityProbe.probeReliable) {
      throw new WorktreeError(
        "WT_UNITY_PROBE_UNCERTAIN",
        `Refusing "${operation}" on "${slotId}": ${unityProbe.reason ?? "Unity probe unreliable"}`,
        { slotId, worktreePath: slotPath }
      );
    }
    if (unityProbe.activeProcesses.length > 0) {
      throw new WorktreeError(
        "WT_UNITY_PROCESS_ACTIVE",
        `Refusing "${operation}" on "${slotId}": active Unity process detected.`,
        { slotId, worktreePath: slotPath }
      );
    }

    const gitProbe = await this.#gitProcessDetector.findActiveGitProcesses(slotPath);
    if (!gitProbe.probeReliable) {
      throw new WorktreeError(
        "WT_GIT_PROBE_UNCERTAIN",
        `Refusing "${operation}" on "${slotId}": ${gitProbe.reason ?? "Git probe unreliable"}`,
        { slotId, worktreePath: slotPath }
      );
    }
    if (gitProbe.activeProcesses.length > 0) {
      throw new WorktreeError(
        "WT_GIT_PROCESS_ACTIVE",
        `Refusing "${operation}" on "${slotId}": active Git process detected.`,
        { slotId, worktreePath: slotPath }
      );
    }

    const statusRes = await this.#git.exec(
      ["status", "--porcelain", "-z", "--untracked-files=all"],
      slotPath
    );
    if (statusRes.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `git status failed on "${slotId}" before "${operation}": ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
        { slotId, worktreePath: slotPath, exitCode: statusRes.exitCode }
      );
    }
    const parsed = parseGitStatusPorcelainZ(statusRes.stdout);
    if (!parsed.clean) {
      const sample = [
        ...parsed.conflictedPaths,
        ...parsed.stagedPaths,
        ...parsed.unstagedPaths,
        ...parsed.untrackedPaths
      ].slice(0, 10);
      throw new WorktreeError(
        "WT_DIRTY_WORKING_TREE",
        `Refusing "${operation}" on "${slotId}": working tree became dirty (${sample.join(", ")}).`,
        { slotId, worktreePath: slotPath, blockedPaths: sample }
      );
    }
  }

  async #assertBranchRefExists(branchName: string): Promise<void> {
    const res = await this.#git.exec(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      this.#repoRoot
    );
    if (res.exitCode !== 0) {
      throw new WorktreeError(
        "WT_INVALID_BRANCH_NAME",
        `Feature branch ref "refs/heads/${branchName}" does not exist; run pre-execution bootstrap first.`,
        { branch: branchName }
      );
    }
  }

  async #blockUncertainLeases(
    leases: readonly ResourceLeaseToken[],
    reason: string,
    actor: string
  ): Promise<void> {
    for (const token of leases) {
      try {
        await this.#leaseManager.markResourceLeaseRecoveryBlocked(token, reason, actor);
      } catch {
        // Best-effort fail-closed isolation: never release an uncertain lease.
      }
    }
  }

  async #releaseCleanLeases(leases: readonly ResourceLeaseToken[], actor: string): Promise<void> {
    for (const token of leases) {
      try {
        await this.#leaseManager.releaseResourceLease(token, actor);
      } catch {
        // If a lease already expired or was blocked, leave it for recovery without masking caller error.
      }
    }
  }

  async #assertAllLeasesFenced(leases: readonly ResourceLeaseToken[]): Promise<void> {
    const ordered = [...leases].sort((a, b) =>
      a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0
    );
    for (const token of ordered) {
      await this.#leaseManager.assertResourceLeaseFencingValid(token);
    }
  }

  async #verifySlotDetachedInPorcelain(slotId: string, worktreePath: string): Promise<void> {
    const entries = await this.#inspector.listLivePorcelainEntries();
    const entry = entries.find((e) => worktreePathsEqual(e.worktreePath, worktreePath));
    if (entry === undefined || !entry.detached || entry.branchRef !== null) {
      throw new WorktreeError(
        "WT_HANDOFF_FAILED",
        `Post-detach verification failed for slot "${slotId}": expected detached HEAD, found branchRef=${String(entry?.branchRef ?? null)}.`,
        { slotId, worktreePath }
      );
    }
  }

  async #verifySlotOwnsBranchInPorcelain(
    slotId: string,
    worktreePath: string,
    branchName: string
  ): Promise<void> {
    const entries = await this.#inspector.listLivePorcelainEntries();
    const expectedRef = `refs/heads/${branchName}`;
    const entry = entries.find((e) => worktreePathsEqual(e.worktreePath, worktreePath));
    if (entry === undefined || entry.detached || entry.branchRef !== expectedRef) {
      throw new WorktreeError(
        "WT_HANDOFF_FAILED",
        `Post-switch verification failed for slot "${slotId}": expected "${expectedRef}", found "${String(entry?.branchRef ?? "detached/missing")}".`,
        { slotId, worktreePath, branch: branchName }
      );
    }
  }

  #mapAdmissionError(
    error: unknown,
    projectId: string
  ): Promise<FeatureBranchHandoffResult> | never {
    if (error instanceof SchedulerError && error.code === "SCH_SLOT_CONFLICT") {
      return (async () => {
        const active = [
          ...(await this.#repos.telemetryLeases.listAllHoldingLeases(this.#slotResourceType)),
          ...(await this.#repos.telemetryLeases.listAllHoldingLeases("feature_branch"))
        ].filter((lease) => lease.status === "active");
        return {
          status: "slots_busy",
          reason: error.message,
          activeLeases: active
        };
      })();
    }
    if (error instanceof SchedulerError && error.code === "SCH_SLOT_RECOVERY_BLOCKED") {
      return (async () => {
        const allHolding = [
          ...(await this.#repos.telemetryLeases.listHoldingLeases(
            projectId,
            this.#slotResourceType
          )),
          ...(await this.#repos.telemetryLeases.listHoldingLeases(projectId, "feature_branch"))
        ];
        return {
          status: "blocked_for_recovery",
          reason: error.message,
          blockedLeases: allHolding.filter((lease) => lease.status === "recovery_blocked"),
          activeLeases: allHolding.filter((lease) => lease.status === "active")
        };
      })();
    }
    throw error;
  }

  public async acquireFeatureBranchOnSlot(
    input: FeatureBranchHandoffInput
  ): Promise<FeatureBranchHandoffResult> {
    const leaseTtlMs = input.leaseTtlMs ?? this.#defaultLeaseTtlMs;
    const targetBranch = input.featureBranch.trim().replace(/^refs\/heads\//, "");
    const targetBranchKey = formatFeatureBranchLeaseKey(
      input.projectId,
      input.featureRecordId
    );
    const resolveOtherBranchKey = (branchName: string): string =>
      input.resolveBranchResourceKey !== undefined
        ? input.resolveBranchResourceKey(branchName)
        : formatFeatureBranchLeaseKey(input.projectId, branchName);

    if (input.preferredSlotId !== undefined && !this.#slotIds.includes(input.preferredSlotId)) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `preferredSlotId "${input.preferredSlotId}" is not in configured slots [${this.#slotIds.join(", ")}].`,
        { slotId: input.preferredSlotId, branch: targetBranch }
      );
    }

    const inspection = await this.#inspector.inspectCluster(input.projectId, {
      resolveBranchResourceKey: (branchName) =>
        branchName === targetBranch ? targetBranchKey : resolveOtherBranchKey(branchName)
    });

    // Check target feature_branch holding lease before any Git action.
    const existingTargetBranchLease = inspection.holdingFeatureBranchLeases.find(
      (lease) =>
        lease.projectId === input.projectId &&
        (lease.resourceKey === targetBranchKey || lease.slotId === targetBranch)
    );
    if (existingTargetBranchLease !== undefined) {
      if (existingTargetBranchLease.status === "recovery_blocked") {
        return {
          status: "blocked_for_recovery",
          reason: `Feature branch "${targetBranch}" holds a recovery_blocked lease (${existingTargetBranchLease.id}).`,
          blockedLeases: [existingTargetBranchLease],
          activeLeases: []
        };
      }
      return {
        status: "slots_busy",
        reason: `Feature branch "${targetBranch}" is already actively leased (${existingTargetBranchLease.id}).`,
        activeLeases: [existingTargetBranchLease]
      };
    }

    // Rule 1: Primary repository conflict -> fail closed at both limits 1 & 2.
    const ownership = this.#inspector.findBranchOwnership(inspection, targetBranch);
    if (ownership.checkedOutInPrimary) {
      throw new WorktreeError(
        "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO",
        `Refusing handoff: feature branch "${targetBranch}" is checked out in primary repository "${this.#repoRoot}". Primary checkout is never mutated automatically.`,
        { branch: targetBranch, worktreePath: this.#repoRoot }
      );
    }
    if (ownership.unmanagedOwners.length > 0 || ownership.conflictingMultipleCheckouts) {
      throw new WorktreeError(
        "WT_OWNERSHIP_UNCERTAIN",
        `Feature branch "${targetBranch}" has conflicting or unmanaged checkout ownership.`,
        { branch: targetBranch }
      );
    }

    const owningSlot = ownership.owningSlots[0];

    // =========================================================================
    // CASE A: Feature branch is ALREADY checked out on secondary slot `owningSlot`
    // =========================================================================
    if (owningSlot !== undefined) {
      // Rule 2 — Sticky Affinity (default path when preferredSlotId is omitted or equals owningSlot).
      if (input.preferredSlotId === undefined || input.preferredSlotId === owningSlot.slotId) {
        if (owningSlot.hasRecoveryBlockedLease) {
          return {
            status: "blocked_for_recovery",
            reason: `Sticky slot "${owningSlot.slotId}" owning "${targetBranch}" is recovery_blocked.`,
            blockedLeases: [...owningSlot.holdingSlotLeases, ...owningSlot.holdingBranchLeases].filter(
              (l) => l.status === "recovery_blocked"
            ),
            activeLeases: [...owningSlot.holdingSlotLeases, ...owningSlot.holdingBranchLeases].filter(
              (l) => l.status === "active"
            )
          };
        }
        if (owningSlot.hasActiveLease) {
          return {
            status: "slots_busy",
            reason: `Sticky slot "${owningSlot.slotId}" owning "${targetBranch}" currently holds an active lease.`,
            activeLeases: [...owningSlot.holdingSlotLeases, ...owningSlot.holdingBranchLeases].filter(
              (l) => l.status === "active"
            )
          };
        }
        if (!owningSlot.isSafeIdle) {
          throwUnsafeSlotError(owningSlot, "rule_2_sticky_affinity");
        }

        let slotLease: ResourceLeaseRecord;
        let branchLease: ResourceLeaseRecord;
        try {
          const [acquiredSlot, acquiredBranch] =
            await this.#leaseManager.acquireMultipleResourceLeasesAtomically(
              [
                {
                  projectId: input.projectId,
                  slotId: owningSlot.slotId,
                  resourceType: this.#slotResourceType,
                  resourceKey: formatScopedSlotLeaseKey(input.projectId, owningSlot.slotId),
                  holderId: input.holderId,
                  taskId: input.taskId ?? null,
                  attemptId: input.attemptId ?? null,
                  ttlMs: leaseTtlMs,
                  ownerPid: input.ownerPid ?? null,
                  ownerHostname: input.ownerHostname ?? null,
                  actor: input.actor
                },
                {
                  projectId: input.projectId,
                  slotId: targetBranch,
                  resourceType: "feature_branch",
                  resourceKey: targetBranchKey,
                  holderId: input.holderId,
                  taskId: input.taskId ?? null,
                  attemptId: input.attemptId ?? null,
                  ttlMs: leaseTtlMs,
                  ownerPid: input.ownerPid ?? null,
                  ownerHostname: input.ownerHostname ?? null,
                  actor: input.actor
                }
              ],
              { globalMaxConcurrency: this.#globalMaxConcurrency }
            );
          slotLease = acquiredSlot!;
          branchLease = acquiredBranch!;
        } catch (error) {
          return this.#mapAdmissionError(error, input.projectId);
        }

        const slotToken = toResourceLeaseToken(slotLease);
        const branchToken = toResourceLeaseToken(branchLease);
        try {
          await this.#assertAllLeasesFenced([slotToken, branchToken]);
          await this.#assertSlotCleanAndIdleBeforeGit(
            owningSlot.worktreePath,
            owningSlot.slotId,
            "rule_2_sticky_affinity"
          );
          await this.#verifySlotOwnsBranchInPorcelain(
            owningSlot.slotId,
            owningSlot.worktreePath,
            targetBranch
          );
        } catch (error) {
          await this.#releaseCleanLeases([slotToken, branchToken], input.actor);
          throw error;
        }

        return {
          status: "acquired",
          rule: "rule_2_sticky_affinity",
          slotId: owningSlot.slotId,
          worktreePath: owningSlot.worktreePath,
          featureBranch: targetBranch,
          slotLease,
          branchLease,
          slotLeaseToken: slotToken,
          branchLeaseToken: branchToken,
          libraryPreserved: existsSync(resolve(owningSlot.worktreePath, "Library"))
        };
      }

      // Caller requested moving `targetBranch` from `owningSlot` to a different `destinationSlot`.
      const destinationSlot = inspection.slots.find((s) => s.slotId === input.preferredSlotId)!;

      // Rule 4C check FIRST when destination holds another branch `B_other`:
      // At globalMaxConcurrency = 1, simultaneous 2-branch displacement MUST fail deterministically!
      if (destinationSlot.currentBranch !== null && !destinationSlot.detached) {
        if (this.#globalMaxConcurrency < 2) {
          throw new SchedulerError(
            "SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT",
            `Cannot displace branch "${destinationSlot.currentBranch}" on "${destinationSlot.slotId}" while transferring "${targetBranch}" from "${owningSlot.slotId}": simultaneous 2-branch displacement is forbidden at globalMaxConcurrency=${this.#globalMaxConcurrency}.`,
            { projectId: input.projectId, slotId: destinationSlot.slotId }
          );
        }

        // Validate both slots are safe idle before acquiring 2-branch leases.
        for (const s of [owningSlot, destinationSlot]) {
          if (s.hasRecoveryBlockedLease) {
            return {
              status: "blocked_for_recovery",
              reason: `Slot "${s.slotId}" required for Rule 4C two-branch displacement is recovery_blocked.`,
              blockedLeases: [...s.holdingSlotLeases, ...s.holdingBranchLeases].filter(
                (l) => l.status === "recovery_blocked"
              ),
              activeLeases: [...s.holdingSlotLeases, ...s.holdingBranchLeases].filter(
                (l) => l.status === "active"
              )
            };
          }
          if (s.hasActiveLease) {
            return {
              status: "slots_busy",
              reason: `Slot "${s.slotId}" required for Rule 4C two-branch displacement is actively leased.`,
              activeLeases: [...s.holdingSlotLeases, ...s.holdingBranchLeases].filter(
                (l) => l.status === "active"
              )
            };
          }
          if (!s.isSafeIdle) {
            throwUnsafeSlotError(s, "rule_4c_two_branch_displacement");
          }
        }

        const otherBranch = destinationSlot.currentBranch;
        const otherBranchKey = resolveOtherBranchKey(otherBranch);

        let slotOldLease: ResourceLeaseRecord;
        let slotDestLease: ResourceLeaseRecord;
        let targetBranchLease: ResourceLeaseRecord;
        let otherBranchLease: ResourceLeaseRecord;
        try {
          // Acquires both `feature_branch` leases and both slot leases in deterministic
          // ORDER BY resource_key ASC, verifying holding(type) + 2 <= globalMaxConcurrency!
          const [sOld, sDest, bTarget, bOther] =
            await this.#leaseManager.acquireMultipleResourceLeasesAtomically(
              [
                {
                  projectId: input.projectId,
                  slotId: owningSlot.slotId,
                  resourceType: this.#slotResourceType,
                  resourceKey: formatScopedSlotLeaseKey(input.projectId, owningSlot.slotId),
                  holderId: input.holderId,
                  taskId: input.taskId ?? null,
                  attemptId: input.attemptId ?? null,
                  ttlMs: leaseTtlMs,
                  ownerPid: input.ownerPid ?? null,
                  ownerHostname: input.ownerHostname ?? null,
                  actor: input.actor
                },
                {
                  projectId: input.projectId,
                  slotId: destinationSlot.slotId,
                  resourceType: this.#slotResourceType,
                  resourceKey: formatScopedSlotLeaseKey(input.projectId, destinationSlot.slotId),
                  holderId: input.holderId,
                  taskId: input.taskId ?? null,
                  attemptId: input.attemptId ?? null,
                  ttlMs: leaseTtlMs,
                  ownerPid: input.ownerPid ?? null,
                  ownerHostname: input.ownerHostname ?? null,
                  actor: input.actor
                },
                {
                  projectId: input.projectId,
                  slotId: targetBranch,
                  resourceType: "feature_branch",
                  resourceKey: targetBranchKey,
                  holderId: input.holderId,
                  taskId: input.taskId ?? null,
                  attemptId: input.attemptId ?? null,
                  ttlMs: leaseTtlMs,
                  ownerPid: input.ownerPid ?? null,
                  ownerHostname: input.ownerHostname ?? null,
                  actor: input.actor
                },
                {
                  projectId: input.projectId,
                  slotId: otherBranch,
                  resourceType: "feature_branch",
                  resourceKey: otherBranchKey,
                  holderId: input.holderId,
                  taskId: null,
                  attemptId: null,
                  ttlMs: leaseTtlMs,
                  ownerPid: input.ownerPid ?? null,
                  ownerHostname: input.ownerHostname ?? null,
                  actor: input.actor
                }
              ],
              { globalMaxConcurrency: this.#globalMaxConcurrency }
            );
          slotOldLease = sOld!;
          slotDestLease = sDest!;
          targetBranchLease = bTarget!;
          otherBranchLease = bOther!;
        } catch (error) {
          return this.#mapAdmissionError(error, input.projectId);
        }

        const slotOldToken = toResourceLeaseToken(slotOldLease);
        const slotDestToken = toResourceLeaseToken(slotDestLease);
        const targetBranchToken = toResourceLeaseToken(targetBranchLease);
        const otherBranchToken = toResourceLeaseToken(otherBranchLease);
        const allFourTokens = [slotOldToken, slotDestToken, targetBranchToken, otherBranchToken];

        let gitMutated = false;
        try {
          await this.#assertAllLeasesFenced(allFourTokens);
          await this.#assertSlotCleanAndIdleBeforeGit(
            owningSlot.worktreePath,
            owningSlot.slotId,
            "rule_4c_two_branch_displacement"
          );
          await this.#assertSlotCleanAndIdleBeforeGit(
            destinationSlot.worktreePath,
            destinationSlot.slotId,
            "rule_4c_two_branch_displacement"
          );

          await input.hooks?.beforeDetach?.({
            rule: "rule_4c_two_branch_displacement",
            detachSlotId: owningSlot.slotId,
            heldLeases: allFourTokens
          });

          await this.#assertAllLeasesFenced(allFourTokens);
          gitMutated = true;
          const detachOld = await this.#git.exec(
            ["switch", "--detach", "HEAD"],
            owningSlot.worktreePath
          );
          if (detachOld.exitCode !== 0) {
            throw new WorktreeError(
              "WT_HANDOFF_FAILED",
              `Rule 4C detach failed on "${owningSlot.slotId}": ${detachOld.stderr.trim() || detachOld.stdout.trim()}`,
              { slotId: owningSlot.slotId, worktreePath: owningSlot.worktreePath, exitCode: detachOld.exitCode }
            );
          }
          await this.#verifySlotDetachedInPorcelain(owningSlot.slotId, owningSlot.worktreePath);

          await this.#assertAllLeasesFenced(allFourTokens);
          const detachDest = await this.#git.exec(
            ["switch", "--detach", "HEAD"],
            destinationSlot.worktreePath
          );
          if (detachDest.exitCode !== 0) {
            throw new WorktreeError(
              "WT_HANDOFF_FAILED",
              `Rule 4C detach failed on "${destinationSlot.slotId}": ${detachDest.stderr.trim() || detachDest.stdout.trim()}`,
              { slotId: destinationSlot.slotId, worktreePath: destinationSlot.worktreePath, exitCode: detachDest.exitCode }
            );
          }
          await this.#verifySlotDetachedInPorcelain(
            destinationSlot.slotId,
            destinationSlot.worktreePath
          );

          await input.hooks?.afterDetachBeforeSwap?.({
            rule: "rule_4c_two_branch_displacement",
            detachedSlotId: destinationSlot.slotId,
            heldLeases: allFourTokens
          });

          // Release displaced branch and old slot atomically while keeping (slotDest, targetBranch) active.
          // Strictly T7[all verifies + releases] -> T9[all audit_events] with zero T9 -> T7 interleaving.
          await runPureDbTransaction(
            this.#db,
            async (tx) => {
              const sortedAnchorChecks = [slotDestToken, targetBranchToken].sort((a, b) =>
                a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0
              );
              for (const tok of sortedAnchorChecks) {
                await this.#leaseManager.assertResourceLeaseFencingValid(tok, tx);
              }
              const releasedOtherBranch = await this.#repos.telemetryLeases.releaseLease(
                otherBranchToken.leaseId,
                otherBranchToken.holderId,
                tx,
                otherBranchToken.fencingToken
              );
              const releasedOldSlot = await this.#repos.telemetryLeases.releaseLease(
                slotOldToken.leaseId,
                slotOldToken.holderId,
                tx,
                slotOldToken.fencingToken
              );
              for (const rel of [releasedOtherBranch, releasedOldSlot]) {
                await this.#repos.telemetryLeases.appendAuditEvent(
                  {
                    projectId: rel.projectId,
                    taskId: rel.taskId,
                    attemptId: rel.attemptId,
                    eventType: "lease.released",
                    actor: input.actor,
                    payload: {
                      lease_id: rel.id,
                      resource_type: rel.resourceType,
                      resource_key: rel.resourceKey,
                      slot_id: rel.slotId,
                      holder_id: rel.holderId,
                      fencing_token: rel.fencingToken
                    }
                  },
                  tx
                );
              }
            },
            { operation: "handoffRule4cReleaseDisplaced", retryOnLockFailure: true }
          );
        } catch (error) {
          if (gitMutated) {
            await this.#blockUncertainLeases(
              allFourTokens,
              `Rule 4C handoff interrupted/failed: ${error instanceof Error ? error.message : String(error)}`,
              input.actor
            );
          } else {
            await this.#releaseCleanLeases(allFourTokens, input.actor);
          }
          throw error;
        }

        // Now only (slotDestToken, targetBranchToken) remain active — switch destination onto targetBranch.
        try {
          await input.hooks?.afterSwapBeforeSwitch?.({
            rule: "rule_4c_two_branch_displacement",
            destinationSlotId: destinationSlot.slotId,
            heldLeases: [slotDestToken, targetBranchToken]
          });
          await this.#assertAllLeasesFenced([slotDestToken, targetBranchToken]);
          await this.#assertSlotCleanAndIdleBeforeGit(
            destinationSlot.worktreePath,
            destinationSlot.slotId,
            "rule_4c_two_branch_displacement"
          );
          const switchRes = await this.#git.exec(
            ["switch", targetBranch],
            destinationSlot.worktreePath
          );
          if (switchRes.exitCode !== 0) {
            throw new WorktreeError(
              "WT_HANDOFF_FAILED",
              `Rule 4C switch to "${targetBranch}" failed on "${destinationSlot.slotId}": ${switchRes.stderr.trim() || switchRes.stdout.trim()}`,
              { slotId: destinationSlot.slotId, worktreePath: destinationSlot.worktreePath, branch: targetBranch, exitCode: switchRes.exitCode }
            );
          }
          await this.#verifySlotOwnsBranchInPorcelain(
            destinationSlot.slotId,
            destinationSlot.worktreePath,
            targetBranch
          );
          await this.#assertAllLeasesFenced([slotDestToken, targetBranchToken]);
        } catch (error) {
          await this.#blockUncertainLeases(
            [slotDestToken, targetBranchToken],
            `Rule 4C destination switch failed: ${error instanceof Error ? error.message : String(error)}`,
            input.actor
          );
          throw error;
        }

        return {
          status: "acquired",
          rule: "rule_4c_two_branch_displacement",
          slotId: destinationSlot.slotId,
          worktreePath: destinationSlot.worktreePath,
          featureBranch: targetBranch,
          slotLease: slotDestLease,
          branchLease: targetBranchLease,
          slotLeaseToken: slotDestToken,
          branchLeaseToken: targetBranchToken,
          detachedFromSlotId: owningSlot.slotId,
          displacedBranch: otherBranch,
          libraryPreserved: existsSync(resolve(destinationSlot.worktreePath, "Library"))
        };
      }

      // =========================================================================
      // Rule 4A — Detached Transfer (`owningSlot` -> free detached `destinationSlot`)
      // Peak branch leases = 1 (continuous `L_branch`), peak slot leases = 1.
      // =========================================================================
      for (const s of [owningSlot, destinationSlot]) {
        if (s.hasRecoveryBlockedLease) {
          return {
            status: "blocked_for_recovery",
            reason: `Slot "${s.slotId}" required for Rule 4A detached transfer is recovery_blocked.`,
            blockedLeases: [...s.holdingSlotLeases, ...s.holdingBranchLeases].filter(
              (l) => l.status === "recovery_blocked"
            ),
            activeLeases: [...s.holdingSlotLeases, ...s.holdingBranchLeases].filter(
              (l) => l.status === "active"
            )
          };
        }
        if (s.hasActiveLease) {
          return {
            status: "slots_busy",
            reason: `Slot "${s.slotId}" required for Rule 4A detached transfer is actively leased.`,
            activeLeases: [...s.holdingSlotLeases, ...s.holdingBranchLeases].filter(
              (l) => l.status === "active"
            )
          };
        }
        if (!s.isSafeIdle) {
          throwUnsafeSlotError(s, "rule_4a_detached_transfer");
        }
      }

      // Tx 1: Acquire continuous L_branch + L_slot_old atomically (1/1 each).
      let branchLease: ResourceLeaseRecord;
      let slotOldLease: ResourceLeaseRecord;
      try {
        const [acquiredBranch, acquiredOldSlot] =
          await this.#leaseManager.acquireMultipleResourceLeasesAtomically(
            [
              {
                projectId: input.projectId,
                slotId: targetBranch,
                resourceType: "feature_branch",
                resourceKey: targetBranchKey,
                holderId: input.holderId,
                taskId: input.taskId ?? null,
                attemptId: input.attemptId ?? null,
                ttlMs: leaseTtlMs,
                ownerPid: input.ownerPid ?? null,
                ownerHostname: input.ownerHostname ?? null,
                actor: input.actor
              },
              {
                projectId: input.projectId,
                slotId: owningSlot.slotId,
                resourceType: this.#slotResourceType,
                resourceKey: formatScopedSlotLeaseKey(input.projectId, owningSlot.slotId),
                holderId: input.holderId,
                taskId: input.taskId ?? null,
                attemptId: input.attemptId ?? null,
                ttlMs: leaseTtlMs,
                ownerPid: input.ownerPid ?? null,
                ownerHostname: input.ownerHostname ?? null,
                actor: input.actor
              }
            ],
            { globalMaxConcurrency: this.#globalMaxConcurrency }
          );
        branchLease = acquiredBranch!;
        slotOldLease = acquiredOldSlot!;
      } catch (error) {
        return this.#mapAdmissionError(error, input.projectId);
      }

      const branchToken = toResourceLeaseToken(branchLease);
      const slotOldToken = toResourceLeaseToken(slotOldLease);
      let detachedVerified = false;
      let detachStarted = false;

      try {
        await this.#assertAllLeasesFenced([branchToken, slotOldToken]);
        await this.#assertSlotCleanAndIdleBeforeGit(
          owningSlot.worktreePath,
          owningSlot.slotId,
          "rule_4a_detached_transfer"
        );
        await input.hooks?.beforeDetach?.({
          rule: "rule_4a_detached_transfer",
          detachSlotId: owningSlot.slotId,
          heldLeases: [branchToken, slotOldToken]
        });
        await this.#assertAllLeasesFenced([branchToken, slotOldToken]);

        detachStarted = true;
        const detachRes = await this.#git.exec(
          ["switch", "--detach", "HEAD"],
          owningSlot.worktreePath
        );
        if (detachRes.exitCode !== 0) {
          throw new WorktreeError(
            "WT_HANDOFF_FAILED",
            `Rule 4A detach failed on "${owningSlot.slotId}": ${detachRes.stderr.trim() || detachRes.stdout.trim()}`,
            { slotId: owningSlot.slotId, worktreePath: owningSlot.worktreePath, exitCode: detachRes.exitCode }
          );
        }
        await this.#verifySlotDetachedInPorcelain(owningSlot.slotId, owningSlot.worktreePath);
        await this.#assertAllLeasesFenced([branchToken, slotOldToken]);
        detachedVerified = true;

        await input.hooks?.afterDetachBeforeSwap?.({
          rule: "rule_4a_detached_transfer",
          detachedSlotId: owningSlot.slotId,
          heldLeases: [branchToken, slotOldToken]
        });
      } catch (error) {
        if (detachStarted) {
          await this.#blockUncertainLeases(
            [branchToken, slotOldToken],
            `Rule 4A detach interrupted/failed: ${error instanceof Error ? error.message : String(error)}`,
            input.actor
          );
        } else {
          await this.#releaseCleanLeases([slotOldToken, branchToken], input.actor);
        }
        throw error;
      }

      // Tx 2: Atomically swap L_slot_old -> L_slot_new while keeping L_branch CONTINUOUSLY active!
      let slotNewLease: ResourceLeaseRecord;
      try {
        const swapped = await this.#leaseManager.swapLeasesAtomically({
          anchorLease: branchToken,
          outgoingLease: slotOldToken,
          incomingLease: {
            projectId: input.projectId,
            slotId: destinationSlot.slotId,
            resourceType: this.#slotResourceType,
            resourceKey: formatScopedSlotLeaseKey(input.projectId, destinationSlot.slotId),
            holderId: input.holderId,
            taskId: input.taskId ?? null,
            attemptId: input.attemptId ?? null,
            ttlMs: leaseTtlMs,
            ownerPid: input.ownerPid ?? null,
            ownerHostname: input.ownerHostname ?? null,
            actor: input.actor
          },
          actor: input.actor,
          globalMaxConcurrency: this.#globalMaxConcurrency
        });
        slotNewLease = swapped.acquiredLease;
      } catch (error) {
        if (
          detachedVerified &&
          error instanceof SchedulerError &&
          (error.code === "SCH_SLOT_CONFLICT" || error.code === "SCH_SLOT_RECOVERY_BLOCKED")
        ) {
          // Tx 2 rolled back cleanly; owningSlot is verified clean & detached -> release cleanly!
          await this.#releaseCleanLeases([slotOldToken, branchToken], input.actor);
          return this.#mapAdmissionError(error, input.projectId);
        }
        // Lease expired or unexpected swap failure -> never release blindly; block for recovery!
        await this.#blockUncertainLeases(
          [branchToken, slotOldToken],
          `Rule 4A Tx 2 slot swap failed: ${error instanceof Error ? error.message : String(error)}`,
          input.actor
        );
        throw error;
      }

      const slotNewToken = toResourceLeaseToken(slotNewLease);
      try {
        await input.hooks?.afterSwapBeforeSwitch?.({
          rule: "rule_4a_detached_transfer",
          destinationSlotId: destinationSlot.slotId,
          heldLeases: [slotNewToken, branchToken]
        });
        await this.#assertAllLeasesFenced([slotNewToken, branchToken]);
        await this.#assertSlotCleanAndIdleBeforeGit(
          destinationSlot.worktreePath,
          destinationSlot.slotId,
          "rule_4a_detached_transfer"
        );
        const switchRes = await this.#git.exec(
          ["switch", targetBranch],
          destinationSlot.worktreePath
        );
        if (switchRes.exitCode !== 0) {
          throw new WorktreeError(
            "WT_HANDOFF_FAILED",
            `Rule 4A switch to "${targetBranch}" failed on "${destinationSlot.slotId}": ${switchRes.stderr.trim() || switchRes.stdout.trim()}`,
            { slotId: destinationSlot.slotId, worktreePath: destinationSlot.worktreePath, branch: targetBranch, exitCode: switchRes.exitCode }
          );
        }
        await this.#verifySlotOwnsBranchInPorcelain(
          destinationSlot.slotId,
          destinationSlot.worktreePath,
          targetBranch
        );
        await this.#assertAllLeasesFenced([slotNewToken, branchToken]);
      } catch (error) {
        await this.#blockUncertainLeases(
          [slotNewToken, branchToken],
          `Rule 4A destination switch failed: ${error instanceof Error ? error.message : String(error)}`,
          input.actor
        );
        throw error;
      }

      return {
        status: "acquired",
        rule: "rule_4a_detached_transfer",
        slotId: destinationSlot.slotId,
        worktreePath: destinationSlot.worktreePath,
        featureBranch: targetBranch,
        slotLease: slotNewLease,
        branchLease,
        slotLeaseToken: slotNewToken,
        branchLeaseToken: branchToken,
        detachedFromSlotId: owningSlot.slotId,
        libraryPreserved: existsSync(resolve(destinationSlot.worktreePath, "Library"))
      };
    }

    // =========================================================================
    // CASE B: Feature branch is UNOWNED (not checked out in any worktree)
    // =========================================================================
    await this.#assertBranchRefExists(targetBranch);

    const candidateSlots =
      input.preferredSlotId !== undefined
        ? inspection.slots.filter((s) => s.slotId === input.preferredSlotId)
        : inspection.slots;

    // Rule 3 — Unowned branch onto a free safe idle detached slot.
    const freeDetachedSlot = candidateSlots.find(
      (slot) => slot.detached && slot.currentBranch === null && slot.isSafeIdle
    );
    if (freeDetachedSlot !== undefined) {
      let slotLease: ResourceLeaseRecord;
      let branchLease: ResourceLeaseRecord;
      try {
        const [acquiredSlot, acquiredBranch] =
          await this.#leaseManager.acquireMultipleResourceLeasesAtomically(
            [
              {
                projectId: input.projectId,
                slotId: freeDetachedSlot.slotId,
                resourceType: this.#slotResourceType,
                resourceKey: formatScopedSlotLeaseKey(input.projectId, freeDetachedSlot.slotId),
                holderId: input.holderId,
                taskId: input.taskId ?? null,
                attemptId: input.attemptId ?? null,
                ttlMs: leaseTtlMs,
                ownerPid: input.ownerPid ?? null,
                ownerHostname: input.ownerHostname ?? null,
                actor: input.actor
              },
              {
                projectId: input.projectId,
                slotId: targetBranch,
                resourceType: "feature_branch",
                resourceKey: targetBranchKey,
                holderId: input.holderId,
                taskId: input.taskId ?? null,
                attemptId: input.attemptId ?? null,
                ttlMs: leaseTtlMs,
                ownerPid: input.ownerPid ?? null,
                ownerHostname: input.ownerHostname ?? null,
                actor: input.actor
              }
            ],
            { globalMaxConcurrency: this.#globalMaxConcurrency }
          );
        slotLease = acquiredSlot!;
        branchLease = acquiredBranch!;
      } catch (error) {
        return this.#mapAdmissionError(error, input.projectId);
      }

      const slotToken = toResourceLeaseToken(slotLease);
      const branchToken = toResourceLeaseToken(branchLease);
      let switchStarted = false;
      try {
        await this.#assertAllLeasesFenced([slotToken, branchToken]);
        await this.#assertSlotCleanAndIdleBeforeGit(
          freeDetachedSlot.worktreePath,
          freeDetachedSlot.slotId,
          "rule_3_unowned_to_detached"
        );
        await input.hooks?.afterSwapBeforeSwitch?.({
          rule: "rule_3_unowned_to_detached",
          destinationSlotId: freeDetachedSlot.slotId,
          heldLeases: [slotToken, branchToken]
        });
        await this.#assertAllLeasesFenced([slotToken, branchToken]);

        switchStarted = true;
        const switchRes = await this.#git.exec(
          ["switch", targetBranch],
          freeDetachedSlot.worktreePath
        );
        if (switchRes.exitCode !== 0) {
          throw new WorktreeError(
            "WT_HANDOFF_FAILED",
            `Rule 3 switch to "${targetBranch}" failed on "${freeDetachedSlot.slotId}": ${switchRes.stderr.trim() || switchRes.stdout.trim()}`,
            { slotId: freeDetachedSlot.slotId, worktreePath: freeDetachedSlot.worktreePath, branch: targetBranch, exitCode: switchRes.exitCode }
          );
        }
        await this.#verifySlotOwnsBranchInPorcelain(
          freeDetachedSlot.slotId,
          freeDetachedSlot.worktreePath,
          targetBranch
        );
        await this.#assertAllLeasesFenced([slotToken, branchToken]);
      } catch (error) {
        if (switchStarted) {
          await this.#blockUncertainLeases(
            [slotToken, branchToken],
            `Rule 3 switch failed: ${error instanceof Error ? error.message : String(error)}`,
            input.actor
          );
        } else {
          await this.#releaseCleanLeases([slotToken, branchToken], input.actor);
        }
        throw error;
      }

      return {
        status: "acquired",
        rule: "rule_3_unowned_to_detached",
        slotId: freeDetachedSlot.slotId,
        worktreePath: freeDetachedSlot.worktreePath,
        featureBranch: targetBranch,
        slotLease,
        branchLease,
        slotLeaseToken: slotToken,
        branchLeaseToken: branchToken,
        libraryPreserved: existsSync(resolve(freeDetachedSlot.worktreePath, "Library"))
      };
    }

    // Rule 4B — Sequential unowned branch displacement on safe idle slot holding `B_other`.
    // Peak branch leases = 1 (never holds two feature_branch leases concurrently!).
    const displaceableSlot = candidateSlots.find(
      (slot) => slot.currentBranch !== null && !slot.detached && slot.isSafeIdle
    );
    if (displaceableSlot !== undefined && displaceableSlot.currentBranch !== null) {
      const otherBranch = displaceableSlot.currentBranch;
      const otherBranchKey = resolveOtherBranchKey(otherBranch);

      // Tx 1: Acquire continuous L_slot_k + temporary L_branch_other (1/1 each).
      let slotLease: ResourceLeaseRecord;
      let otherBranchLease: ResourceLeaseRecord;
      try {
        const [acquiredSlot, acquiredOtherBranch] =
          await this.#leaseManager.acquireMultipleResourceLeasesAtomically(
            [
              {
                projectId: input.projectId,
                slotId: displaceableSlot.slotId,
                resourceType: this.#slotResourceType,
                resourceKey: formatScopedSlotLeaseKey(input.projectId, displaceableSlot.slotId),
                holderId: input.holderId,
                taskId: input.taskId ?? null,
                attemptId: input.attemptId ?? null,
                ttlMs: leaseTtlMs,
                ownerPid: input.ownerPid ?? null,
                ownerHostname: input.ownerHostname ?? null,
                actor: input.actor
              },
              {
                projectId: input.projectId,
                slotId: otherBranch,
                resourceType: "feature_branch",
                resourceKey: otherBranchKey,
                holderId: input.holderId,
                taskId: null,
                attemptId: null,
                ttlMs: leaseTtlMs,
                ownerPid: input.ownerPid ?? null,
                ownerHostname: input.ownerHostname ?? null,
                actor: input.actor
              }
            ],
            { globalMaxConcurrency: this.#globalMaxConcurrency }
          );
        slotLease = acquiredSlot!;
        otherBranchLease = acquiredOtherBranch!;
      } catch (error) {
        return this.#mapAdmissionError(error, input.projectId);
      }

      const slotToken = toResourceLeaseToken(slotLease);
      const otherBranchToken = toResourceLeaseToken(otherBranchLease);
      let detachStarted = false;
      let detachedVerified = false;

      try {
        await this.#assertAllLeasesFenced([slotToken, otherBranchToken]);
        await this.#assertSlotCleanAndIdleBeforeGit(
          displaceableSlot.worktreePath,
          displaceableSlot.slotId,
          "rule_4b_sequential_unowned_displacement"
        );
        await input.hooks?.beforeDetach?.({
          rule: "rule_4b_sequential_unowned_displacement",
          detachSlotId: displaceableSlot.slotId,
          heldLeases: [slotToken, otherBranchToken]
        });
        await this.#assertAllLeasesFenced([slotToken, otherBranchToken]);

        detachStarted = true;
        const detachRes = await this.#git.exec(
          ["switch", "--detach", "HEAD"],
          displaceableSlot.worktreePath
        );
        if (detachRes.exitCode !== 0) {
          throw new WorktreeError(
            "WT_HANDOFF_FAILED",
            `Rule 4B detach of "${otherBranch}" failed on "${displaceableSlot.slotId}": ${detachRes.stderr.trim() || detachRes.stdout.trim()}`,
            { slotId: displaceableSlot.slotId, worktreePath: displaceableSlot.worktreePath, exitCode: detachRes.exitCode }
          );
        }
        await this.#verifySlotDetachedInPorcelain(
          displaceableSlot.slotId,
          displaceableSlot.worktreePath
        );
        await this.#assertAllLeasesFenced([slotToken, otherBranchToken]);
        detachedVerified = true;

        await input.hooks?.afterDetachBeforeSwap?.({
          rule: "rule_4b_sequential_unowned_displacement",
          detachedSlotId: displaceableSlot.slotId,
          heldLeases: [slotToken, otherBranchToken]
        });
      } catch (error) {
        if (detachStarted) {
          await this.#blockUncertainLeases(
            [slotToken, otherBranchToken],
            `Rule 4B detach failed: ${error instanceof Error ? error.message : String(error)}`,
            input.actor
          );
        } else {
          await this.#releaseCleanLeases([otherBranchToken, slotToken], input.actor);
        }
        throw error;
      }

      // Tx 2: Atomically release L_branch_other and acquire L_branch while keeping L_slot_k CONTINUOUSLY active!
      let targetBranchLease: ResourceLeaseRecord;
      try {
        const swapped = await this.#leaseManager.swapLeasesAtomically({
          anchorLease: slotToken,
          outgoingLease: otherBranchToken,
          incomingLease: {
            projectId: input.projectId,
            slotId: targetBranch,
            resourceType: "feature_branch",
            resourceKey: targetBranchKey,
            holderId: input.holderId,
            taskId: input.taskId ?? null,
            attemptId: input.attemptId ?? null,
            ttlMs: leaseTtlMs,
            ownerPid: input.ownerPid ?? null,
            ownerHostname: input.ownerHostname ?? null,
            actor: input.actor
          },
          actor: input.actor,
          globalMaxConcurrency: this.#globalMaxConcurrency
        });
        targetBranchLease = swapped.acquiredLease;
      } catch (error) {
        if (
          detachedVerified &&
          error instanceof SchedulerError &&
          (error.code === "SCH_SLOT_CONFLICT" || error.code === "SCH_SLOT_RECOVERY_BLOCKED")
        ) {
          await this.#releaseCleanLeases([otherBranchToken, slotToken], input.actor);
          return this.#mapAdmissionError(error, input.projectId);
        }
        await this.#blockUncertainLeases(
          [slotToken, otherBranchToken],
          `Rule 4B Tx 2 branch lease swap failed: ${error instanceof Error ? error.message : String(error)}`,
          input.actor
        );
        throw error;
      }

      const targetBranchToken = toResourceLeaseToken(targetBranchLease);
      try {
        await input.hooks?.afterSwapBeforeSwitch?.({
          rule: "rule_4b_sequential_unowned_displacement",
          destinationSlotId: displaceableSlot.slotId,
          heldLeases: [slotToken, targetBranchToken]
        });
        await this.#assertAllLeasesFenced([slotToken, targetBranchToken]);
        await this.#assertSlotCleanAndIdleBeforeGit(
          displaceableSlot.worktreePath,
          displaceableSlot.slotId,
          "rule_4b_sequential_unowned_displacement"
        );
        const switchRes = await this.#git.exec(
          ["switch", targetBranch],
          displaceableSlot.worktreePath
        );
        if (switchRes.exitCode !== 0) {
          throw new WorktreeError(
            "WT_HANDOFF_FAILED",
            `Rule 4B switch to "${targetBranch}" failed on "${displaceableSlot.slotId}": ${switchRes.stderr.trim() || switchRes.stdout.trim()}`,
            { slotId: displaceableSlot.slotId, worktreePath: displaceableSlot.worktreePath, branch: targetBranch, exitCode: switchRes.exitCode }
          );
        }
        await this.#verifySlotOwnsBranchInPorcelain(
          displaceableSlot.slotId,
          displaceableSlot.worktreePath,
          targetBranch
        );
        await this.#assertAllLeasesFenced([slotToken, targetBranchToken]);
      } catch (error) {
        await this.#blockUncertainLeases(
          [slotToken, targetBranchToken],
          `Rule 4B switch to "${targetBranch}" failed: ${error instanceof Error ? error.message : String(error)}`,
          input.actor
        );
        throw error;
      }

      return {
        status: "acquired",
        rule: "rule_4b_sequential_unowned_displacement",
        slotId: displaceableSlot.slotId,
        worktreePath: displaceableSlot.worktreePath,
        featureBranch: targetBranch,
        slotLease,
        branchLease: targetBranchLease,
        slotLeaseToken: slotToken,
        branchLeaseToken: targetBranchToken,
        displacedBranch: otherBranch,
        libraryPreserved: existsSync(resolve(displaceableSlot.worktreePath, "Library"))
      };
    }

    // No safe idle slot available: distinguish lease busy, recovery_blocked, or unsafe worktree state.
    const blockedLeases = candidateSlots
      .flatMap((s) => [...s.holdingSlotLeases, ...s.holdingBranchLeases])
      .filter((l) => l.status === "recovery_blocked");
    const activeLeases = candidateSlots
      .flatMap((s) => [...s.holdingSlotLeases, ...s.holdingBranchLeases])
      .filter((l) => l.status === "active");

    const nonLeasedUnsafe = candidateSlots.find(
      (s) => !s.hasActiveLease && !s.hasRecoveryBlockedLease && !s.isSafeIdle
    );
    if (nonLeasedUnsafe !== undefined) {
      throwUnsafeSlotError(nonLeasedUnsafe, "acquireFeatureBranchOnSlot");
    }

    if (blockedLeases.length > 0 && activeLeases.length === 0) {
      return {
        status: "blocked_for_recovery",
        reason: `Candidate slot(s) for "${targetBranch}" are recovery_blocked.`,
        blockedLeases,
        activeLeases
      };
    }

    return {
      status: "slots_busy",
      reason: `All candidate slots [${candidateSlots.map((s) => s.slotId).join(", ")}] are currently busy.`,
      activeLeases
    };
  }
}
