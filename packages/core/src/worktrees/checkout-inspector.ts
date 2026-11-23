import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import type {
  FactoryRepositories,
  LeaseResourceType,
  ResourceLeaseRecord
} from "../repositories/index.js";
import { DEFAULT_SLOT_RESOURCE_TYPE } from "../scheduler/index.js";
import { WorktreeError } from "./errors.js";
import {
  ChildProcessGitRunner,
  parseGitStatusPorcelainZ,
  parseWorktreeListPorcelain
} from "./git-runner.js";
import { WindowsUnityProcessDetector } from "./process-guard.js";
import type {
  BranchCheckoutOwnership,
  GitCommandRunner,
  GitProcessDetector,
  GitProcessInfo,
  GitProcessProbeResult,
  GitWorktreeListEntry,
  PrimaryCheckoutState,
  StickyAffinityResolution,
  UnityProcessDetector,
  WorktreeCheckoutInspectorConfig,
  WorktreeClusterInspection,
  WorktreeSlotCheckoutState
} from "./types.js";

const execFileAsync = promisify(execFile);

function normalizeForPathCompare(targetPath: string): string {
  const resolved = resolve(targetPath);
  let canonical = resolved;
  if (existsSync(resolved)) {
    try {
      canonical = realpathSync.native(resolved);
    } catch {
      canonical = resolved;
    }
  }
  const normalized = canonical.replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function worktreePathsEqual(a: string, b: string): boolean {
  return normalizeForPathCompare(a) === normalizeForPathCompare(b);
}

function stripRefsHeads(branchRef: string | null): string | null {
  if (branchRef === null) {
    return null;
  }
  return branchRef.replace(/^refs\/heads\//, "");
}

/**
 * Native Windows PowerShell CIM probe for active `git.exe` processes operating against
 * a target worktree path. Fails CLOSED (`probeReliable: false`) when process inspection
 * cannot prove safety.
 */
export class WindowsGitProcessDetector implements GitProcessDetector {
  public async findActiveGitProcesses(targetPath: string): Promise<GitProcessProbeResult> {
    if (process.platform !== "win32") {
      return {
        probeReliable: false,
        activeProcesses: [],
        reason: `WindowsGitProcessDetector requires win32 platform (current: ${process.platform}).`
      };
    }

    const normalizedTarget = normalizeForPathCompare(targetPath);
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^git(\\.exe)?$' } | Select-Object ProcessId, Name, CommandLine",
      "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }"
    ].join("; ");

    try {
      const probeEnv = buildSanitizedSubprocessEnv({
        profile: "static_check",
        parentEnv: process.env,
        platform: process.platform
      });
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: probeEnv }
      );

      const trimmed = stdout.trim();
      const parsed: unknown = trimmed.length === 0 ? [] : JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];

      const activeProcesses: GitProcessInfo[] = [];
      for (const item of list) {
        if (typeof item !== "object" || item === null) {
          continue;
        }
        const row = item as {
          ProcessId?: unknown;
          Name?: unknown;
          CommandLine?: unknown;
        };
        const pid = typeof row.ProcessId === "number" ? row.ProcessId : -1;
        const name = typeof row.Name === "string" ? row.Name : "git.exe";
        const cmdLine = typeof row.CommandLine === "string" ? row.CommandLine : "";
        const cmdNormalized = cmdLine.replaceAll("/", "\\").toLowerCase();

        if (cmdLine.trim().length === 0 || cmdNormalized.includes(normalizedTarget)) {
          activeProcesses.push({ pid, name, commandLine: cmdLine });
        }
      }

      return { probeReliable: true, activeProcesses };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown probe failure";
      return {
        probeReliable: false,
        activeProcesses: [],
        reason: `Failed to inspect running Git processes: ${detail}`
      };
    }
  }
}

/**
 * Deterministic live Git worktree checkout inspector (P4-T03).
 *
 * Uses `git worktree list --porcelain` as authoritative live checkout evidence instead of
 * trusting cached PostgreSQL slot metadata alone. Reports primary checkout state, fixed
 * secondary slot state, detached HEAD status, branch ownership, dirty worktrees, Unity/Git
 * liveness, and holding leases (`active` and `recovery_blocked`).
 */
export class WorktreeCheckoutInspector {
  readonly #repoRoot: string;
  readonly #worktreesRoot: string;
  readonly #slotIds: readonly string[];
  readonly #slotResourceType: LeaseResourceType;
  readonly #repos: FactoryRepositories;
  readonly #git: GitCommandRunner;
  readonly #unityDetector: UnityProcessDetector;
  readonly #gitProcessDetector: GitProcessDetector;

  public constructor(
    config: WorktreeCheckoutInspectorConfig,
    deps: {
      readonly repos: FactoryRepositories;
      readonly git?: GitCommandRunner;
      readonly unityDetector?: UnityProcessDetector;
      readonly gitProcessDetector?: GitProcessDetector;
    }
  ) {
    const uniqueSlotIds = [
      ...new Set(config.slotIds.map((id) => id.trim()).filter((id) => id.length > 0))
    ];
    if (uniqueSlotIds.length === 0) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        "WorktreeCheckoutInspector requires at least one non-empty slotId."
      );
    }

    this.#repoRoot = resolve(config.repoRoot);
    this.#worktreesRoot = resolve(config.worktreesRoot);
    this.#slotIds = uniqueSlotIds;
    this.#slotResourceType = config.slotResourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;
    this.#repos = deps.repos;
    this.#git = deps.git ?? new ChildProcessGitRunner();
    this.#unityDetector = deps.unityDetector ?? new WindowsUnityProcessDetector();
    this.#gitProcessDetector = deps.gitProcessDetector ?? new WindowsGitProcessDetector();
  }

  public get repoRoot(): string {
    return this.#repoRoot;
  }

  public get worktreesRoot(): string {
    return this.#worktreesRoot;
  }

  public get slotIds(): readonly string[] {
    return this.#slotIds;
  }

  public resolveSlotPath(slotId: string): string {
    return resolve(this.#worktreesRoot, slotId);
  }

  public async listLivePorcelainEntries(): Promise<readonly GitWorktreeListEntry[]> {
    const res = await this.#git.exec(["worktree", "list", "--porcelain"], this.#repoRoot);
    if (res.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `git worktree list --porcelain failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
        { worktreePath: this.#repoRoot, exitCode: res.exitCode }
      );
    }
    return parseWorktreeListPorcelain(res.stdout);
  }

  public async inspectCluster(
    projectId: string,
    options?: {
      readonly resolveBranchResourceKey?: (branchName: string) => string;
    }
  ): Promise<WorktreeClusterInspection> {
    const rawEntries = await this.listLivePorcelainEntries();

    const primaryEntry = rawEntries.find((entry) =>
      worktreePathsEqual(entry.worktreePath, this.#repoRoot)
    );
    const primaryCheckout: PrimaryCheckoutState | null =
      primaryEntry !== undefined
        ? {
            worktreePath: primaryEntry.worktreePath,
            headSha: primaryEntry.headSha,
            currentBranch: stripRefsHeads(primaryEntry.branchRef),
            detached: primaryEntry.detached,
            bare: primaryEntry.bare,
            locked: primaryEntry.locked,
            prunable: primaryEntry.prunable
          }
        : null;

    const holdingSlotTypeLeases = await this.#repos.telemetryLeases.listHoldingLeases(
      projectId,
      this.#slotResourceType
    );
    const extraWorktreeSlotLeases =
      this.#slotResourceType !== "worktree_slot"
        ? await this.#repos.telemetryLeases.listHoldingLeases(projectId, "worktree_slot")
        : [];
    const allSlotLeases = [...holdingSlotTypeLeases, ...extraWorktreeSlotLeases];
    const holdingFeatureBranchLeases = await this.#repos.telemetryLeases.listHoldingLeases(
      projectId,
      "feature_branch"
    );

    const matchedEntryPaths = new Set<string>();
    if (primaryEntry !== undefined) {
      matchedEntryPaths.add(normalizeForPathCompare(primaryEntry.worktreePath));
    }

    const slots: WorktreeSlotCheckoutState[] = [];
    for (const slotId of this.#slotIds) {
      const slotPath = this.resolveSlotPath(slotId);
      const existsOnDisk = existsSync(slotPath);
      const registered = rawEntries.find((entry) => worktreePathsEqual(entry.worktreePath, slotPath));
      if (registered !== undefined) {
        matchedEntryPaths.add(normalizeForPathCompare(registered.worktreePath));
      }

      const isIsolatedSecondaryWorktree =
        registered !== undefined && !worktreePathsEqual(registered.worktreePath, this.#repoRoot);
      const currentBranch = registered !== undefined ? stripRefsHeads(registered.branchRef) : null;
      const detached = registered?.detached ?? false;

      let gitStatus = null;
      if (existsOnDisk && isIsolatedSecondaryWorktree) {
        const statusRes = await this.#git.exec(
          ["status", "--porcelain", "-z", "--untracked-files=all"],
          slotPath
        );
        if (statusRes.exitCode === 0) {
          gitStatus = parseGitStatusPorcelainZ(statusRes.stdout);
        }
      }

      const unityProbe = await this.#unityDetector.findActiveUnityProcesses(slotPath);
      const gitProcessProbe = await this.#gitProcessDetector.findActiveGitProcesses(slotPath);

      const holdingSlotLeases: ResourceLeaseRecord[] = allSlotLeases.filter(
        (lease) =>
          lease.slotId === slotId ||
          lease.resourceKey === slotId ||
          lease.resourceKey === `${projectId}:${slotId}`
      );

      const holdingBranchLeases: ResourceLeaseRecord[] =
        currentBranch !== null
          ? holdingFeatureBranchLeases.filter((lease) => {
              const resolvedKey = options?.resolveBranchResourceKey?.(currentBranch);
              return (
                lease.slotId === currentBranch ||
                lease.resourceKey === currentBranch ||
                lease.resourceKey === `${projectId}:${currentBranch}` ||
                (resolvedKey !== undefined && lease.resourceKey === resolvedKey)
              );
            })
          : [];

      const combinedLeases = [...holdingSlotLeases, ...holdingBranchLeases];
      const hasActiveLease = combinedLeases.some((lease) => lease.status === "active");
      const hasRecoveryBlockedLease = combinedLeases.some(
        (lease) => lease.status === "recovery_blocked"
      );
      const isClean = gitStatus !== null && gitStatus.clean;

      const unsafeReasons: string[] = [];
      if (!existsOnDisk) {
        unsafeReasons.push(`worktree directory "${slotPath}" does not exist on disk`);
      }
      if (registered === undefined) {
        unsafeReasons.push(`slot "${slotId}" is not registered in git worktree list`);
      } else if (!isIsolatedSecondaryWorktree) {
        unsafeReasons.push(`slot "${slotId}" resolves to primary repository root`);
      }
      if (registered?.locked) {
        unsafeReasons.push(`slot "${slotId}" is locked in Git worktree metadata`);
      }
      if (registered?.prunable) {
        unsafeReasons.push(`slot "${slotId}" is marked prunable in Git worktree metadata`);
      }
      if (existsOnDisk && isIsolatedSecondaryWorktree && gitStatus === null) {
        unsafeReasons.push(`failed to read live git status for slot "${slotId}"`);
      } else if (gitStatus !== null && !gitStatus.clean) {
        unsafeReasons.push(`slot "${slotId}" working tree is dirty`);
      }
      if (!unityProbe.probeReliable) {
        unsafeReasons.push(
          `Unity process probe unreliable for slot "${slotId}": ${unityProbe.reason ?? "unknown"}`
        );
      } else if (unityProbe.activeProcesses.length > 0) {
        unsafeReasons.push(
          `active Unity process(es) in slot "${slotId}": ${unityProbe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ")}`
        );
      }
      if (!gitProcessProbe.probeReliable) {
        unsafeReasons.push(
          `Git process probe unreliable for slot "${slotId}": ${gitProcessProbe.reason ?? "unknown"}`
        );
      } else if (gitProcessProbe.activeProcesses.length > 0) {
        unsafeReasons.push(
          `active Git process(es) in slot "${slotId}": ${gitProcessProbe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ")}`
        );
      }
      if (hasRecoveryBlockedLease) {
        unsafeReasons.push(`slot "${slotId}" or its branch holds a recovery_blocked lease`);
      }
      if (hasActiveLease) {
        unsafeReasons.push(`slot "${slotId}" or its branch holds an active lease`);
      }

      slots.push({
        slotId,
        worktreePath: slotPath,
        existsOnDisk,
        registeredInGit: registered !== undefined,
        isIsolatedSecondaryWorktree,
        headSha: registered?.headSha ?? null,
        currentBranch,
        detached,
        locked: registered?.locked ?? false,
        prunable: registered?.prunable ?? false,
        gitStatus,
        isClean,
        unityProbe,
        gitProcessProbe,
        holdingSlotLeases,
        holdingBranchLeases,
        hasActiveLease,
        hasRecoveryBlockedLease,
        isSafeIdle: unsafeReasons.length === 0,
        unsafeReasons
      });
    }

    const unmanagedWorktrees = rawEntries.filter(
      (entry) => !matchedEntryPaths.has(normalizeForPathCompare(entry.worktreePath))
    );

    return {
      repoRoot: this.#repoRoot,
      worktreesRoot: this.#worktreesRoot,
      primaryCheckout,
      slots,
      unmanagedWorktrees,
      rawEntries,
      holdingFeatureBranchLeases
    };
  }

  public findBranchOwnership(
    inspection: WorktreeClusterInspection,
    branchName: string
  ): BranchCheckoutOwnership {
    const cleanBranch = stripRefsHeads(branchName.trim()) ?? branchName.trim();
    const checkedOutInPrimary =
      inspection.primaryCheckout !== null &&
      inspection.primaryCheckout.currentBranch === cleanBranch;
    const owningSlots = inspection.slots.filter((slot) => slot.currentBranch === cleanBranch);
    const unmanagedOwners = inspection.unmanagedWorktrees.filter(
      (entry) => stripRefsHeads(entry.branchRef) === cleanBranch
    );
    const totalOwners =
      (checkedOutInPrimary ? 1 : 0) + owningSlots.length + unmanagedOwners.length;

    return {
      branchName: cleanBranch,
      checkedOutInPrimary,
      owningSlots,
      unmanagedOwners,
      conflictingMultipleCheckouts: totalOwners > 1
    };
  }

  /**
   * Resolves sticky feature-to-slot affinity purely from live `git worktree list --porcelain`
   * ownership, worktree cleanliness, Unity/Git liveness, and holding lease state.
   */
  public resolveStickyAffinity(
    inspection: WorktreeClusterInspection,
    branchName: string
  ): StickyAffinityResolution {
    const ownership = this.findBranchOwnership(inspection, branchName);

    if (ownership.checkedOutInPrimary && inspection.primaryCheckout !== null) {
      return {
        status: "primary_repo_conflict",
        primaryCheckout: inspection.primaryCheckout,
        reason: `Feature branch "${ownership.branchName}" is checked out in primary repository "${inspection.primaryCheckout.worktreePath}". Primary repo checkout is never mutated automatically.`
      };
    }

    if (ownership.unmanagedOwners.length > 0 || ownership.conflictingMultipleCheckouts) {
      return {
        status: "ownership_conflict",
        ownership,
        reason: `Feature branch "${ownership.branchName}" has conflicting or unmanaged worktree checkout ownership.`
      };
    }

    if (ownership.owningSlots.length === 0) {
      return {
        status: "unowned",
        reason: `Feature branch "${ownership.branchName}" is not currently checked out in any worktree.`
      };
    }

    const slot = ownership.owningSlots[0]!;
    const blockedLeases = [...slot.holdingSlotLeases, ...slot.holdingBranchLeases].filter(
      (lease) => lease.status === "recovery_blocked"
    );
    if (blockedLeases.length > 0) {
      return {
        status: "blocked_for_recovery",
        slot,
        blockedLeases,
        reason: `Sticky slot "${slot.slotId}" holding "${ownership.branchName}" is recovery_blocked.`
      };
    }

    const activeLeases = [...slot.holdingSlotLeases, ...slot.holdingBranchLeases].filter(
      (lease) => lease.status === "active"
    );
    if (activeLeases.length > 0) {
      return {
        status: "slots_busy",
        slot,
        activeLeases,
        reason: `Sticky slot "${slot.slotId}" holding "${ownership.branchName}" is actively leased.`
      };
    }

    if (!slot.isSafeIdle) {
      return {
        status: "unsafe_slot",
        slot,
        unsafeReasons: slot.unsafeReasons,
        reason: `Sticky slot "${slot.slotId}" holding "${ownership.branchName}" is unsafe for reuse: ${slot.unsafeReasons.join("; ")}`
      };
    }

    return {
      status: "sticky_slot",
      slot,
      reason: `Sticky slot "${slot.slotId}" already owns clean idle checkout of "${ownership.branchName}"; preserving warm Library/ cache.`
    };
  }
}
