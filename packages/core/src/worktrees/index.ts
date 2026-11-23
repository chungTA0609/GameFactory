export {
  WorktreeError,
  type WorktreeErrorCode,
  type WorktreeErrorDetails
} from "./errors.js";

export type {
  BootstrapFeatureBranchInput,
  BootstrapFeatureBranchResult,
  BranchCheckoutOwnership,
  CommitGuardrailContext,
  CommitGuardrailDecision,
  CommitGuardrailHook,
  CommitTaskChangesInput,
  CommitTaskChangesResult,
  EnsureSlotInitializedInput,
  FeatureBranchHandoffCoordinatorConfig,
  FeatureBranchHandoffInput,
  FeatureBranchHandoffResult,
  FixedWorktreeManagerConfig,
  GitCommandRunner,
  GitExecResult,
  GitProcessDetector,
  GitProcessInfo,
  GitProcessProbeResult,
  GitWorkingTreeStatus,
  GitWorktreeListEntry,
  HandoffRuleApplied,
  MergeFeatureBranchInput,
  MergeFeatureBranchResult,
  PersistedRecoveryEvidence,
  PidLivenessState,
  PrepareTaskWorktreeInput,
  PrepareTaskWorktreeResult,
  PrimaryCheckoutState,
  ReconcileCommittedTaskShaInput,
  RemoveSlotWorktreeInput,
  RollbackFailedTaskInput,
  RollbackFailedTaskResult,
  RollbackFailedTaskUnderFencedLeaseInput,
  RollbackFailedTaskUnderFencedLeaseResult,
  SourceBaselineEvidenceBundle,
  StickyAffinityResolution,
  SupervisedGitExecInput,
  SupervisedGitExecResult,
  SupervisedGitOutcome,
  SupervisedGitProcessRunnerDeps,
  UnityProcessDetector,
  UnityProcessInfo,
  UnityProcessProbeResult,
  WorktreeCheckoutInspectorConfig,
  WorktreeClusterInspection,
  WorktreeSlotCheckoutState,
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
  WindowsGitProcessDetector,
  WorktreeCheckoutInspector,
  worktreePathsEqual
} from "./checkout-inspector.js";

export { FeatureBranchHandoffCoordinator } from "./handoff-coordinator.js";

export {
  probeLocalPidLiveness,
  SupervisedGitProcessRunner,
  terminateOwnedProcessTree
} from "./supervised-git-runner.js";

export {
  classifyP3I003WindowsLockError,
  DEFAULT_P3I003_BASE_DELAY_MS,
  DEFAULT_P3I003_MAX_DELAY_MS,
  DEFAULT_P3I003_MAX_RETRIES,
  executeWithP3I003WindowsRetry,
  MAX_ALLOWED_P3I003_RETRIES,
  RETRYABLE_WINDOWS_FS_ERROR_CODES,
  type P3I003RetryAttemptEvent,
  type P3I003RetryClassification,
  type P3I003WindowsRetryOptions
} from "./windows-retry.js";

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
