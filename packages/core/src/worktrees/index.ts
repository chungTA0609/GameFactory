export {
  WorktreeError,
  type WorktreeErrorCode,
  type WorktreeErrorDetails
} from "./errors.js";

export type {
  ArchivedUntrackedFileEntry,
  BootstrapFeatureBranchInput,
  BootstrapFeatureBranchResult,
  BranchCheckoutOwnership,
  CommitGuardrailContext,
  CommitGuardrailDecision,
  CommitGuardrailHook,
  CommitTaskChangesInput,
  CommitTaskChangesResult,
  ControlPlaneFileOwnershipReceipt,
  CreateControlPlaneTaskOwnedFileInput,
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
  LeaseDispositionStatus,
  MergeFeatureBranchInput,
  MergeFeatureBranchResult,
  PersistedRecoveryEvidence,
  PidLivenessState,
  PrepareTaskWorktreeInput,
  PrepareTaskWorktreeResult,
  PrimaryCheckoutState,
  ProcessIdentity,
  ProcessTreeInspectionResult,
  ProtectedLeaseDispositionEvidence,
  ReconcileCommittedTaskShaInput,
  RecoveryBundleManifest,
  RemoveSlotWorktreeInput,
  RestoreRecoveryBundleInput,
  RestoreRecoveryBundleResult,
  RollbackFailedTaskInput,
  RollbackFailedTaskResult,
  RollbackFailedTaskUnderFencedLeaseInput,
  RollbackFailedTaskUnderFencedLeaseResult,
  RollbackTaskProvenance,
  SourceBaselineEvidenceBundle,
  StickyAffinityResolution,
  SupervisedGitExecInput,
  SupervisedGitExecResult,
  SupervisedGitOutcome,
  SupervisedGitProcessRunnerDeps,
  UnityProcessDetector,
  UnityProcessInfo,
  UnityProcessProbeResult,
  VerifiedTaskOwnedFileRecord,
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
  analyzeGitCommandWorktreeAttribution,
  extractExplicitAbsoluteGitTargetPaths,
  WindowsGitProcessDetector,
  WorktreeCheckoutInspector,
  worktreePathsEqual,
  type GitCommandAttributionAnalysis,
  type WindowsGitProcessDetectorDeps
} from "./checkout-inspector.js";

export { FeatureBranchHandoffCoordinator } from "./handoff-coordinator.js";

export {
  inspectLocalProcessTree,
  probeLocalPidLiveness,
  processIdentitiesMatch,
  readLocalProcessIdentity,
  SupervisedGitProcessRunner,
  terminateOwnedProcessTree
} from "./supervised-git-runner.js";

export {
  executeGitInWindowsJobObject,
  resolveApprovedGitExecutablePath,
  type WindowsJobObjectExecInput,
  type WindowsJobObjectExecResult
} from "./win32-job-host.js";

export {
  enumerateUntrackedRollbackCandidates,
  isProtectedRollbackPath,
  restoreRecoveryEvidenceBundle
} from "./recovery-bundle.js";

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
