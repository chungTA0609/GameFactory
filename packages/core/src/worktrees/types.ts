import type { ChildProcess } from "node:child_process";
import type { LeaseResourceType, ResourceLeaseRecord, TaskState } from "../repositories/types.js";
import type {
  LeaseClaimToken,
  ResourceLeaseToken,
  WorktreeSlotBinding
} from "../scheduler/types.js";

export interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GitCommandRunner {
  exec(args: readonly string[], cwd: string): Promise<GitExecResult>;
}

export interface GitWorktreeListEntry {
  readonly worktreePath: string;
  readonly headSha: string | null;
  readonly branchRef: string | null;
  readonly bare: boolean;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

export interface GitWorkingTreeStatus {
  readonly clean: boolean;
  readonly stagedPaths: readonly string[];
  readonly unstagedPaths: readonly string[];
  readonly untrackedPaths: readonly string[];
  readonly conflictedPaths: readonly string[];
}

export interface UnityProcessInfo {
  readonly pid: number;
  readonly name: string;
  readonly commandLine: string;
}

export interface UnityProcessProbeResult {
  /** False when the OS process probe failed or could not verify safely (fail-closed). */
  readonly probeReliable: boolean;
  readonly activeProcesses: readonly UnityProcessInfo[];
  readonly reason?: string;
}

export interface UnityProcessDetector {
  findActiveUnityProcesses(targetPath: string): Promise<UnityProcessProbeResult>;
}

export interface WorktreeSlotLockFile {
  readonly slotId: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly taskId: string;
  readonly attemptId: string;
  readonly ownerPid: number | null;
  readonly ownerHostname: string | null;
  readonly writtenAt: string;
}

export interface FixedWorktreeManagerConfig {
  /** Primary Git repository root (never used directly as the isolated worker slot). */
  readonly repoRoot: string;
  /** Directory under which persistent worktree slot(s) and external lock/diff metadata live. */
  readonly worktreesRoot: string;
  /** Base Git branch (for example "main"). */
  readonly baseBranch: string;
  /** Feature branch naming pattern (working default "feat/<feature-id>"). */
  readonly featureBranchPattern?: string;
  /** MVP persistent slot identifier (defaults to "slot-1"). */
  readonly slotId?: string;
  /**
   * Relative path inside the repository to the Unity project directory (e.g. "unity" or "").
   * Used to locate and protect the slot's persistent Unity `Library/` cache.
   */
  readonly unityProjectRelativePath?: string;
  /** Optional custom directory for preserving failed-task diffs before rollback. */
  readonly recoveryDiffsDir?: string;
}

export interface WorktreeSlotInspection {
  readonly slotId: string;
  readonly worktreePath: string;
  readonly unityLibraryPath: string;
  readonly existsOnDisk: boolean;
  readonly registeredInGit: boolean;
  readonly isIsolatedSecondaryWorktree: boolean;
  readonly libraryDirectoryExists: boolean;
  readonly headSha: string | null;
  readonly currentBranch: string | null;
  readonly gitStatus: GitWorkingTreeStatus | null;
  readonly unityProbe: UnityProcessProbeResult;
  readonly lockFile: WorktreeSlotLockFile | null;
  readonly holdingLeases: readonly ResourceLeaseRecord[];
}

export interface EnsureSlotInitializedInput {
  readonly projectId: string;
  readonly initialBranch?: string;
  readonly actor: string;
}

export interface PrepareTaskWorktreeInput {
  readonly slot: WorktreeSlotBinding;
  readonly featureId: string;
  readonly taskRunId: string;
  readonly actor: string;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
}

export interface PrepareTaskWorktreeResult {
  readonly slotId: string;
  readonly worktreePath: string;
  /** Resolved Unity project root inside this worktree (equals worktreePath for root-level Unity projects). */
  readonly unityProjectPath: string;
  readonly unityLibraryPath: string;
  readonly branchName: string;
  /** Exact Git HEAD SHA captured BEFORE the task runs; used for safe failure rollback. */
  readonly beforeTaskRef: string;
  readonly lease: ResourceLeaseRecord;
}

/**
 * Narrow pre-commit guardrail interface implemented in FCT-P0-08:
 * FCT-P0-07 invokes this hook before staging/committing runtime task changes.
 */
export interface CommitGuardrailContext {
  readonly worktreePath: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly candidatePaths: readonly string[];
}

export interface CommitGuardrailDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly rejectedPaths?: readonly string[];
}

export interface CommitGuardrailHook {
  evaluateBeforeCommit(context: CommitGuardrailContext): Promise<CommitGuardrailDecision>;
}

export interface CommitTaskChangesInput {
  readonly slot: WorktreeSlotBinding;
  readonly taskId: string;
  readonly taskKey: string;
  readonly taskRunId: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  /** Caller asserts Static Check passed; manager also verifies persisted static_check_status='pass'. */
  readonly staticCheckPassed: boolean;
  /** Repository-relative paths permitted to be staged (Unity .meta and source allowed; Library/ rejected). */
  readonly stagePaths: readonly string[];
  readonly commitSummary: string;
  readonly actor: string;
  /** Optional FCT-P0-08 guardrail hook. */
  readonly guardrailHook?: CommitGuardrailHook;
}

export interface CommitTaskChangesResult {
  readonly commitSha: string;
  readonly branchName: string;
  readonly stagedPaths: readonly string[];
  readonly taskId: string;
  readonly attemptId: string;
}

/**
 * Explicit partial-failure recovery input when a Git commit succeeded on the feature
 * branch (with exact Task-Id / Task-Key / Attempt-Id / Spec-Revision trailers) but
 * PostgreSQL SHA persistence failed before transitioning to Human Review.
 */
export interface ReconcileCommittedTaskShaInput {
  readonly slot: WorktreeSlotBinding;
  readonly taskId: string;
  readonly taskKey: string;
  readonly taskRunId: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly expectedCommitSha?: string;
  readonly actor: string;
}

export interface RollbackFailedTaskInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly beforeTaskRef: string;
  readonly actor: string;
  /** Explicit operator/runner confirmation that the isolated slot holds no unsaved human edits. */
  readonly confirmNoUserChanges: boolean;
}

export interface RollbackFailedTaskResult {
  readonly slotId: string;
  readonly worktreePath: string;
  readonly restoredRef: string;
  readonly preservedDiffPath: string;
  readonly preservedManifestPath: string;
  readonly diffSha256?: string;
  readonly manifestSha256?: string;
  readonly unityLibraryPreserved: boolean;
}

export interface MergeFeatureBranchInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
}

export type MergeFeatureBranchResult =
  | {
      readonly status: "merged";
      readonly baseBranch: string;
      readonly featureBranch: string;
      readonly mergeCommitSha: string;
    }
  | {
      readonly status: "blocked";
      readonly baseBranch: string;
      readonly featureBranch: string;
      readonly reason: string;
      readonly conflictedFiles: readonly string[];
    };

export interface RemoveSlotWorktreeInput {
  readonly projectId: string;
  readonly actor: string;
  readonly confirmExplicitRemoval: boolean;
  /** Optional lease token if removing after explicit release check; must still have 0 active leases. */
  readonly priorLease?: LeaseClaimToken;
}

export interface GitProcessInfo {
  readonly pid: number;
  readonly name: string;
  readonly commandLine: string;
}

export interface GitProcessProbeResult {
  /** False when OS Git process inspection failed or could not verify safely (fail-closed). */
  readonly probeReliable: boolean;
  readonly activeProcesses: readonly GitProcessInfo[];
  readonly reason?: string;
}

export interface GitProcessDetector {
  findActiveGitProcesses(targetPath: string): Promise<GitProcessProbeResult>;
}

export interface WorktreeCheckoutInspectorConfig {
  readonly repoRoot: string;
  readonly worktreesRoot: string;
  readonly slotIds: readonly string[];
  readonly slotResourceType?: LeaseResourceType;
}

export interface PrimaryCheckoutState {
  readonly worktreePath: string;
  readonly headSha: string | null;
  readonly currentBranch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

export interface WorktreeSlotCheckoutState {
  readonly slotId: string;
  readonly worktreePath: string;
  readonly existsOnDisk: boolean;
  readonly registeredInGit: boolean;
  readonly isIsolatedSecondaryWorktree: boolean;
  readonly headSha: string | null;
  readonly currentBranch: string | null;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly gitStatus: GitWorkingTreeStatus | null;
  readonly isClean: boolean;
  readonly unityProbe: UnityProcessProbeResult;
  readonly gitProcessProbe: GitProcessProbeResult;
  readonly holdingSlotLeases: readonly ResourceLeaseRecord[];
  readonly holdingBranchLeases: readonly ResourceLeaseRecord[];
  readonly hasActiveLease: boolean;
  readonly hasRecoveryBlockedLease: boolean;
  readonly isSafeIdle: boolean;
  readonly unsafeReasons: readonly string[];
}

export interface WorktreeClusterInspection {
  readonly repoRoot: string;
  readonly worktreesRoot: string;
  readonly primaryCheckout: PrimaryCheckoutState | null;
  readonly slots: readonly WorktreeSlotCheckoutState[];
  readonly unmanagedWorktrees: readonly GitWorktreeListEntry[];
  readonly rawEntries: readonly GitWorktreeListEntry[];
  readonly holdingFeatureBranchLeases: readonly ResourceLeaseRecord[];
}

export interface BranchCheckoutOwnership {
  readonly branchName: string;
  readonly checkedOutInPrimary: boolean;
  readonly owningSlots: readonly WorktreeSlotCheckoutState[];
  readonly unmanagedOwners: readonly GitWorktreeListEntry[];
  readonly conflictingMultipleCheckouts: boolean;
}

export type StickyAffinityResolution =
  | {
      readonly status: "sticky_slot";
      readonly slot: WorktreeSlotCheckoutState;
      readonly reason: string;
    }
  | {
      readonly status: "unowned";
      readonly reason: string;
    }
  | {
      readonly status: "primary_repo_conflict";
      readonly primaryCheckout: PrimaryCheckoutState;
      readonly reason: string;
    }
  | {
      readonly status: "ownership_conflict";
      readonly ownership: BranchCheckoutOwnership;
      readonly reason: string;
    }
  | {
      readonly status: "slots_busy";
      readonly slot: WorktreeSlotCheckoutState;
      readonly activeLeases: readonly ResourceLeaseRecord[];
      readonly reason: string;
    }
  | {
      readonly status: "blocked_for_recovery";
      readonly slot: WorktreeSlotCheckoutState;
      readonly blockedLeases: readonly ResourceLeaseRecord[];
      readonly reason: string;
    }
  | {
      readonly status: "unsafe_slot";
      readonly slot: WorktreeSlotCheckoutState;
      readonly unsafeReasons: readonly string[];
      readonly reason: string;
    };

export type HandoffRuleApplied =
  | "rule_2_sticky_affinity"
  | "rule_3_unowned_to_detached"
  | "rule_4a_detached_transfer"
  | "rule_4b_sequential_unowned_displacement"
  | "rule_4c_two_branch_displacement";

export interface FeatureBranchHandoffCoordinatorConfig {
  readonly repoRoot: string;
  readonly worktreesRoot: string;
  readonly slotIds: readonly string[];
  readonly slotResourceType?: LeaseResourceType;
  readonly globalMaxConcurrency?: number;
  readonly defaultLeaseTtlMs?: number;
}

export interface FeatureBranchHandoffInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureBranch: string;
  readonly holderId: string;
  readonly actor: string;
  readonly taskId?: string | null;
  readonly attemptId?: string | null;
  readonly leaseTtlMs?: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  /** Optional target destination slot (enables Rule 4A detached transfer or Rule 4C displacement). */
  readonly preferredSlotId?: string;
  /** Optional deterministic resolver mapping another branch name -> feature_branch lease resourceKey. */
  readonly resolveBranchResourceKey?: (branchName: string) => string;
  /** Optional lifecycle hooks for deterministic crash/concurrency testing (no-op in normal execution). */
  readonly hooks?: {
    readonly beforeDetach?: (context: {
      readonly rule: HandoffRuleApplied;
      readonly detachSlotId: string;
      readonly heldLeases: readonly ResourceLeaseToken[];
    }) => Promise<void>;
    readonly afterDetachBeforeSwap?: (context: {
      readonly rule: HandoffRuleApplied;
      readonly detachedSlotId: string;
      readonly heldLeases: readonly ResourceLeaseToken[];
    }) => Promise<void>;
    readonly afterSwapBeforeSwitch?: (context: {
      readonly rule: HandoffRuleApplied;
      readonly destinationSlotId: string;
      readonly heldLeases: readonly ResourceLeaseToken[];
    }) => Promise<void>;
  };
}

export type FeatureBranchHandoffResult =
  | {
      readonly status: "acquired";
      readonly rule: HandoffRuleApplied;
      readonly slotId: string;
      readonly worktreePath: string;
      readonly featureBranch: string;
      readonly slotLease: ResourceLeaseRecord;
      readonly branchLease: ResourceLeaseRecord;
      readonly slotLeaseToken: ResourceLeaseToken;
      readonly branchLeaseToken: ResourceLeaseToken;
      readonly detachedFromSlotId?: string;
      readonly displacedBranch?: string;
      readonly libraryPreserved: boolean;
    }
  | {
      readonly status: "slots_busy";
      readonly reason: string;
      readonly activeLeases: readonly ResourceLeaseRecord[];
    }
  | {
      readonly status: "blocked_for_recovery";
      readonly reason: string;
      readonly blockedLeases: readonly ResourceLeaseRecord[];
      readonly activeLeases: readonly ResourceLeaseRecord[];
    };

export interface BootstrapFeatureBranchInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  /** Optional explicit origin base ref (defaults to configured `baseBranch`). */
  readonly originRef?: string;
  /** Optional expected 40-hex origin commit SHA to fail closed on drift. */
  readonly expectedOriginCommitSha?: string;
  /** Optional expected 40-hex origin tree SHA to fail closed on drift. */
  readonly expectedOriginTreeSha?: string;
  readonly holderId?: string;
  readonly leaseTtlMs?: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly globalMaxConcurrency?: number;
  readonly idempotencyKey?: string;
  /** Optional list of configured secondary slot IDs to inspect (defaults to `["slot-1", "slot-2"]`). */
  readonly inspectSlotIds?: readonly string[];
  /** Optional deterministic hook invoked after ref creation and before audit/release (for crash simulation tests). */
  readonly afterBranchCreateHook?: (context: {
    readonly featureBranch: string;
    readonly created: boolean;
    readonly leaseToken: ResourceLeaseToken;
  }) => Promise<void>;
}

export interface SourceBaselineEvidenceBundle {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly featureBranch: string;
  readonly originBaseRef: string;
  readonly originCommitSha: string;
  readonly originTreeSha: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly unityProjectRelativePath: string;
  readonly unitySourceFileCount: number;
  readonly sampleUnitySourcePaths: readonly string[];
  readonly diffFromOriginPaths: readonly string[];
  readonly checkedOutWorktreePath: string | null;
  readonly auditEventId: string;
  readonly bootstrappedAt: string;
}

export interface BootstrapFeatureBranchResult {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly featureBranch: string;
  readonly originBaseRef: string;
  readonly originCommitSha: string;
  readonly originTreeSha: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly created: boolean;
  readonly matchedExisting: boolean;
  readonly idempotentReplay: boolean;
  /**
   * Explicitly records that branch bootstrap is NOT Human Source Baseline Verification.
   * Production task scheduling stays blocked until separate human verification (P4-T05).
   */
  readonly baselineVerificationStatus: "UNVERIFIED_BASELINE";
  readonly evidenceBundle: SourceBaselineEvidenceBundle;
}

export type PidLivenessState = "alive" | "exited" | "unknown";

export type SupervisedGitOutcome =
  | "completed"
  | "nonzero_exit"
  | "timeout"
  | "aborted"
  | "lease_expired"
  | "termination_failed"
  | "pid_still_alive"
  | "pid_state_unknown"
  | "spawn_error";

export interface SupervisedGitProcessRunnerDeps {
  readonly gitExecutable?: string;
  readonly platform?: NodeJS.Platform;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
  readonly spawnProcess?: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly windowsHide: boolean;
    }
  ) => ChildProcess;
  readonly terminateProcessTree?: (
    pid: number
  ) => Promise<{ readonly requested: boolean; readonly ok: boolean; readonly detail: string }>;
  readonly isPidAlive?: (pid: number) => Promise<PidLivenessState>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SupervisedGitExecInput {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly leaseCheckIntervalMs?: number;
  readonly verifyLeaseStillValid?: () => Promise<boolean>;
  readonly killVerifyTimeoutMs?: number;
  readonly killPollIntervalMs?: number;
  readonly onProcessSpawned?: (pid: number) => void;
}

export interface SupervisedGitExecResult {
  readonly outcome: SupervisedGitOutcome;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly childPid: number | null;
  readonly terminationRequested: boolean;
  readonly pidExitConfirmed: boolean;
  readonly uncertain: boolean;
  readonly durationMs: number;
  readonly reason: string;
}

export interface PersistedRecoveryEvidence {
  readonly preservedDiffPath: string;
  readonly preservedManifestPath: string;
  readonly diffSha256: string;
  readonly manifestSha256: string;
  readonly diffByteLength: number;
}

export interface RollbackFailedTaskUnderFencedLeaseInput {
  readonly slot: WorktreeSlotBinding;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly beforeTaskRef: string;
  readonly actor: string;
  /** Explicit confirmation that the isolated slot holds no unsaved human modifications. */
  readonly confirmNoUserChanges: boolean;
  readonly abortSignal?: AbortSignal;
  readonly gitTimeoutMs?: number;
  readonly leaseCheckIntervalMs?: number;
  readonly failureReason?: string;
  /**
   * Optional lawful task-resolution callback executed in Phase C strictly BEFORE conditional
   * lease release on clean rollback, or with `rollbackClean: false` when rollback is uncertain
   * (forcing `Failed -> Blocked`).
   */
  readonly resolveTask?: (context: {
    readonly rollbackClean: boolean;
    readonly rollbackReason: string;
    readonly preservedDiffPath: string | null;
    readonly preservedManifestPath: string | null;
    readonly diffSha256: string | null;
    readonly manifestSha256: string | null;
  }) => Promise<{ readonly finalTaskState: TaskState; readonly canRetry: boolean }>;
  /** Optional deterministic lifecycle hooks for Tier A concurrency & failure tests. */
  readonly hooks?: {
    readonly beforeEvidenceVerify?: (paths: {
      readonly preservedDiffPath: string;
      readonly preservedManifestPath: string;
    }) => Promise<void>;
    readonly beforeReset?: () => Promise<void>;
    readonly betweenResetAndClean?: () => Promise<void>;
    readonly afterCleanBeforeResolve?: () => Promise<void>;
  };
}

export interface RollbackFailedTaskUnderFencedLeaseResult {
  readonly status: "rolled_back_clean" | "recovery_blocked";
  readonly slotId: string;
  readonly worktreePath: string;
  readonly restoredRef: string;
  readonly preservedDiffPath: string | null;
  readonly preservedManifestPath: string | null;
  readonly diffSha256: string | null;
  readonly manifestSha256: string | null;
  readonly unityLibraryPreserved: boolean;
  readonly leasesReleased: boolean;
  readonly leasesBlockedForRecovery: boolean;
  readonly finalTaskState: TaskState | null;
  readonly idempotentNoOp: boolean;
  readonly errorCode: string | null;
  readonly reason: string;
  readonly supervisedGitOutcomes: readonly SupervisedGitExecResult[];
}
