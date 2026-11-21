import type { ResourceLeaseRecord } from "../repositories/types.js";
import type { LeaseClaimToken, WorktreeSlotBinding } from "../scheduler/types.js";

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
