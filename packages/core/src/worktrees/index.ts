export {
  WorktreeError,
  type WorktreeErrorCode,
  type WorktreeErrorDetails
} from "./errors.js";

export type {
  CommitGuardrailContext,
  CommitGuardrailDecision,
  CommitGuardrailHook,
  CommitTaskChangesInput,
  CommitTaskChangesResult,
  EnsureSlotInitializedInput,
  FixedWorktreeManagerConfig,
  GitCommandRunner,
  GitExecResult,
  GitWorkingTreeStatus,
  GitWorktreeListEntry,
  MergeFeatureBranchInput,
  MergeFeatureBranchResult,
  PrepareTaskWorktreeInput,
  PrepareTaskWorktreeResult,
  ReconcileCommittedTaskShaInput,
  RemoveSlotWorktreeInput,
  RollbackFailedTaskInput,
  RollbackFailedTaskResult,
  UnityProcessDetector,
  UnityProcessInfo,
  UnityProcessProbeResult,
  WorktreeSlotInspection,
  WorktreeSlotLockFile
} from "./types.js";

export {
  assertValidCommitSha,
  ChildProcessGitRunner,
  isExcludedCacheOrSecretPath,
  normalizeGitNullPath,
  normalizeRepoRelativePath,
  parseGitNullPaths,
  parseGitStatusPorcelain,
  parseGitStatusPorcelainZ,
  parseWorktreeListPorcelain,
  resolveFeatureBranchName,
  unquoteGitPath
} from "./git-runner.js";

export {
  WindowsUnityProcessDetector,
  WindowsWorktreeLivenessVerifier
} from "./process-guard.js";

export {
  FixedWorktreeManager,
  resolveUnityProjectRelativePath
} from "./manager.js";

export {
  verifyWorktreeSourceProvenance,
  type VerifiedWorktreeSourceProvenanceFailure,
  type VerifiedWorktreeSourceProvenanceOk,
  type VerifyWorktreeSourceProvenanceInput,
  type WorktreeSourceProvenanceErrorCode,
  type WorktreeSourceProvenanceResult
} from "./provenance.js";
