import type { ChildProcess } from "node:child_process";
import type { Tier4bSourceBaselineLockHook } from "../repositories/lock-order.js";
import type {
  AppendAuditEventInput,
  LeaseResourceType,
  ResourceLeaseRecord,
  SqlExecutor,
  TaskState
} from "../repositories/types.js";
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

/**
 * REAUDIT4-F01-01: Control-Plane authenticated file ownership record persisted in the external
 * slot lockfile. Created EXCLUSIVELY by Control-Plane-performed `O_CREAT | O_EXCL` file creation
 * (`FixedWorktreeManager.createControlPlaneTaskOwnedFile`) and authenticated with an in-memory
 * Control-Plane-only HMAC-SHA256 (`ownershipMac`) binding full task/attempt/fencing/file identity.
 * Untrusted callers and lockfile edits on disk cannot forge `ownershipMac`.
 */
export interface VerifiedTaskOwnedFileRecord {
  readonly repoRelativePath: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly recordedAtMs: number;
  readonly provenanceSource: "control_plane_exclusive_create";
  readonly receiptId: string;
  readonly issuedBy: string;
  /** Constant-time verified HMAC-SHA256 computed with the Control Plane's private ephemeral key. */
  readonly ownershipMac: string;
}

/**
 * Legacy caller-supplied receipt shape. Under `REAUDIT4-F01-01`, plain caller-supplied objects
 * matching this shape are NEVER trusted as Control-Plane creation authority and are rejected
 * fail-closed by `FixedWorktreeManager.recordVerifiedTaskOwnedPaths`.
 */
export interface ControlPlaneFileOwnershipReceipt {
  readonly receiptId: string;
  readonly source: "control_plane_tool" | "worker_artifact_receipt";
  readonly issuedBy: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly fencingToken: number;
  /** Exact lowercase 64-hex SHA-256 digest per repository-relative path. */
  readonly fileDigests: Readonly<Record<string, string>>;
}

/**
 * REAUDIT4-F01-01: Input for Control-Plane-performed exclusive (`O_CREAT | O_EXCL`) creation
 * of a brand-new task-owned file inside the isolated worktree slot.
 */
export interface CreateControlPlaneTaskOwnedFileInput {
  readonly slot: PrepareTaskWorktreeInput["slot"];
  readonly repoRelativePath: string;
  readonly content: Buffer | string;
}

export interface WorktreeSlotLockFile {
  readonly slotId: string;
  readonly projectId?: string;
  readonly featureRecordId?: string;
  readonly specRevisionId?: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly taskId: string;
  readonly attemptId: string;
  readonly beforeTaskRef?: string;
  readonly ownerPid: number | null;
  readonly ownerHostname: string | null;
  readonly writtenAt: string;
  /** True when `prepareTaskOnFeatureBranch` affirmatively verified a clean worktree before execution. */
  readonly preTaskCleanVerified?: boolean;
  /** Exact repository-relative untracked paths present before task start (empty when clean). */
  readonly preTaskUntrackedPaths?: readonly string[];
  /** UTC epoch ms recorded when the attempt began in this worktree. */
  readonly preparedAtMs?: number;
  /** Legacy bare path list (NOT sufficient on its own for wildcard rollback authorization under REAUDIT3-F01-01). */
  readonly recordedTaskOwnedPaths?: readonly string[];
  /** REAUDIT3-F01-01: Control-Plane verified task-owned file records with SHA-256 digests and receipts. */
  readonly recordedTaskOwnedFiles?: readonly VerifiedTaskOwnedFileRecord[];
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

export interface RollbackTaskProvenance {
  /** Optional explicit task scope override (otherwise loaded from persisted `task.scope`). */
  readonly authorizedScope?: readonly string[];
  /** Repository-relative paths positively established as created/modified by this task attempt. */
  readonly knownTaskOwnedPaths?: readonly string[];
  /** Exact repository-relative untracked paths present BEFORE this task started (NEVER deleted). */
  readonly preExistingUntrackedPaths?: readonly string[];
  /** True ONLY when the worktree was affirmatively verified clean immediately before task start. */
  readonly cleanBeforeTaskStart?: boolean;
  /** Optional UTC epoch ms when task execution started; older untracked files without explicit ownership are refused. */
  readonly taskStartedAtMs?: number;
}

export interface ArchivedUntrackedFileEntry {
  readonly repoRelativePath: string;
  readonly archiveFileName: string;
  readonly archiveFilePath: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly dev?: number;
  readonly ino?: number;
}

export interface RecoveryBundleManifest {
  readonly schemaVersion: "2.0";
  readonly slotId: string;
  readonly worktreePath: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly beforeTaskRef: string;
  readonly capturedAt: string;
  readonly actor: string;
  readonly fencingToken?: number;
  readonly status: GitWorkingTreeStatus;
  readonly diffPath: string;
  readonly diffSha256: string;
  readonly diffByteLength: number;
  readonly untrackedBundleDir: string | null;
  readonly archivedUntrackedFiles: readonly ArchivedUntrackedFileEntry[];
  readonly trackedModifiedPaths: readonly string[];
}

export interface RestoreRecoveryBundleInput {
  readonly manifestPath: string;
  readonly targetWorktreePath: string;
  /** Defaults to false: NEVER overwrites existing files in targetWorktreePath unless explicitly requested. */
  readonly overwriteExisting?: boolean;
  /** Optional: also apply preserved tracked diff patch if true (defaults to false). */
  readonly applyTrackedPatch?: boolean;
}

export interface RestoreRecoveryBundleResult {
  readonly manifestPath: string;
  readonly targetWorktreePath: string;
  readonly beforeTaskRef: string;
  readonly restoredUntrackedFiles: readonly {
    readonly repoRelativePath: string;
    readonly restoredPath: string;
    readonly byteLength: number;
    readonly sha256: string;
  }[];
  readonly trackedPatchApplied: boolean;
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
  /** Scope and creation provenance used to authorize lossless scoped cleanup. */
  readonly taskProvenance?: RollbackTaskProvenance;
  /** Optional deterministic lifecycle hooks for Tier A failure/drift verification. */
  readonly hooks?: {
    readonly beforeEvidenceVerify?: (paths: {
      readonly preservedDiffPath: string;
      readonly preservedManifestPath: string;
      readonly preservedBundleDir: string | null;
      readonly archivedUntrackedFiles: readonly ArchivedUntrackedFileEntry[];
    }) => Promise<void>;
    readonly beforeCleanup?: () => Promise<void>;
  };
}

export interface RollbackFailedTaskResult {
  readonly slotId: string;
  readonly worktreePath: string;
  readonly restoredRef: string;
  readonly preservedDiffPath: string;
  readonly preservedManifestPath: string;
  readonly preservedBundleDir?: string | null;
  readonly diffSha256?: string;
  readonly manifestSha256?: string;
  readonly archivedUntrackedCount?: number;
  readonly deletedUntrackedPaths?: readonly string[];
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
  /**
   * When true (P4-T14 `factory feature merge`), acquires a continuous fenced `feature_branch`
   * lease across Phase 1 (DB verify) -> Phase 2 (Git merge outside DB tx) -> Phase 3 (locked
   * post-merge revalidation + audit) and retains `recovery_blocked` if Phase 3 fails after Git moved.
   */
  readonly acquireFeatureBranchLease?: boolean;
  /** When true, requires an accepted non-quarantined A2 source baseline before and after Git merge. */
  readonly requireVerifiedBaseline?: boolean;
  /** Optional holder identifier for the temporary `feature_branch` merge lease. */
  readonly holderId?: string;
  /** Optional deterministic hook invoked strictly after Phase 2 Git merge and before Phase 3 revalidation (for testing mid-merge quarantine). */
  readonly beforePhaseCHook?: (context: { readonly mergeCommitSha: string }) => Promise<void>;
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

export interface ProcessIdentity {
  readonly pid: number;
  readonly parentPid: number | null;
  readonly imageName: string | null;
  /** OS creation timestamp in epoch ms (or ISO string normalized to ms) to prevent PID-reuse kills. */
  readonly creationTimeMs: number | null;
  readonly commandLine?: string | null;
}

export interface ProcessTreeInspectionResult {
  /** False when OS process-tree inspection failed or could not verify descendant state (fail closed). */
  readonly reliable: boolean;
  readonly rootAlive: boolean;
  readonly rootIdentityMatched: boolean;
  readonly survivingDescendants: readonly ProcessIdentity[];
  readonly reason?: string;
}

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
      readonly detached?: boolean;
    }
  ) => ChildProcess;
  readonly terminateProcessTree?: (
    pid: number,
    identity?: ProcessIdentity | null
  ) => Promise<{
    readonly requested: boolean;
    readonly ok: boolean;
    readonly detail: string;
    readonly identityMismatch?: boolean;
  }>;
  readonly isPidAlive?: (pid: number) => Promise<PidLivenessState>;
  /** Optional full OS process-tree & identity inspector (prevents PID reuse & orphaned descendants). */
  readonly inspectProcessTree?: (
    rootPid: number,
    expectedRootIdentity: ProcessIdentity | null,
    observedOwnedPids?: ReadonlyMap<number, ProcessIdentity>
  ) => Promise<ProcessTreeInspectionResult>;
  /** Optional OS process identity reader invoked right after spawn. */
  readonly readProcessIdentity?: (pid: number) => Promise<ProcessIdentity | null>;
  /** Optional Windows Kernel Job Object execution override (defaults to Win32 native Job Object host on win32). */
  readonly executeInJobObject?: (
    input: import("./win32-job-host.js").WindowsJobObjectExecInput
  ) => Promise<import("./win32-job-host.js").WindowsJobObjectExecResult>;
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
  readonly processIdentity?: ProcessIdentity | null;
  readonly survivingDescendantPids?: readonly number[];
  readonly identityMismatchDetected?: boolean;
  /** True when executed inside an OS kernel containment boundary (Windows Job Object or POSIX process group). */
  readonly kernelContainmentUsed?: boolean;
  readonly terminationRequested: boolean;
  readonly pidExitConfirmed: boolean;
  readonly uncertain: boolean;
  readonly durationMs: number;
  readonly reason: string;
}

export interface PersistedRecoveryEvidence {
  readonly preservedDiffPath: string;
  readonly preservedManifestPath: string;
  readonly preservedBundleDir: string | null;
  readonly diffSha256: string;
  readonly manifestSha256: string;
  readonly diffByteLength: number;
  readonly archivedUntrackedFiles: readonly ArchivedUntrackedFileEntry[];
  readonly trackedModifiedPaths: readonly string[];
}

export type LeaseDispositionStatus =
  | "active"
  | "released"
  | "expired"
  | "recovery_blocked"
  | "not_found"
  | "unknown";

export interface ProtectedLeaseDispositionEvidence {
  readonly leaseId: string;
  readonly resourceType: LeaseResourceType;
  readonly resourceKey: string;
  readonly slotId: string;
  readonly expectedFencingToken: number;
  readonly observedStatus: LeaseDispositionStatus;
  readonly observedFencingToken: number | null;
  readonly confirmedQuarantined: boolean;
  readonly detail: string;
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
  /** Scope and creation provenance used to authorize lossless scoped cleanup. */
  readonly taskProvenance?: RollbackTaskProvenance;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  readonly abortSignal?: AbortSignal;
  readonly gitTimeoutMs?: number;
  readonly leaseCheckIntervalMs?: number;
  readonly failureReason?: string;
  /**
   * Optional lawful task-resolution callback executed INSIDE the single atomic Phase C
   * transaction (T2..T6) strictly BEFORE Tier 7 lease verification/release and Tier 9 audit
   * on clean rollback, or with `rollbackClean: false` when rollback is uncertain (`Failed -> Blocked`).
   */
  readonly resolveTask?: (context: {
    readonly rollbackClean: boolean;
    readonly rollbackReason: string;
    readonly preservedDiffPath: string | null;
    readonly preservedManifestPath: string | null;
    readonly diffSha256: string | null;
    readonly manifestSha256: string | null;
    readonly tx?: SqlExecutor;
    readonly deferAuditEvent?: boolean;
  }) => Promise<{
    readonly finalTaskState: TaskState;
    readonly canRetry: boolean;
    readonly deferredAuditEvents?: readonly AppendAuditEventInput[];
  }>;
  /** Optional deterministic lifecycle hooks for Tier A concurrency & failure tests. */
  readonly hooks?: {
    readonly beforeEvidenceVerify?: (paths: {
      readonly preservedDiffPath: string;
      readonly preservedManifestPath: string;
      readonly preservedBundleDir: string | null;
      readonly archivedUntrackedFiles: readonly ArchivedUntrackedFileEntry[];
    }) => Promise<void>;
    readonly beforeReset?: () => Promise<void>;
    readonly betweenResetAndClean?: () => Promise<void>;
    readonly beforeUntrackedDelete?: () => Promise<void>;
    readonly afterCleanBeforeResolve?: () => Promise<void>;
    readonly afterResolveBeforeLeaseRelease?: (tx: SqlExecutor) => Promise<void>;
    readonly beforePhaseCAudit?: (tx: SqlExecutor) => Promise<void>;
  };
}

export interface RollbackFailedTaskUnderFencedLeaseResult {
  readonly status: "rolled_back_clean" | "recovery_blocked" | "recovery_unconfirmed";
  readonly slotId: string;
  readonly worktreePath: string;
  readonly restoredRef: string;
  readonly preservedDiffPath: string | null;
  readonly preservedManifestPath: string | null;
  readonly preservedBundleDir?: string | null;
  readonly diffSha256: string | null;
  readonly manifestSha256: string | null;
  readonly archivedUntrackedCount?: number;
  readonly deletedUntrackedPaths?: readonly string[];
  readonly unityLibraryPreserved: boolean;
  readonly leasesReleased: boolean;
  readonly leasesBlockedForRecovery: boolean;
  readonly recoveryQuarantineConfirmed?: boolean;
  readonly leaseDispositions?: readonly ProtectedLeaseDispositionEvidence[];
  readonly finalTaskState: TaskState | null;
  readonly idempotentNoOp: boolean;
  readonly errorCode: string | null;
  readonly reason: string;
  readonly supervisedGitOutcomes: readonly SupervisedGitExecResult[];
}
