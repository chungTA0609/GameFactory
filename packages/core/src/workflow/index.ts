export {
  SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
  WorkflowError,
  type SourceBaselineActorAuthBoundary,
  type WorkflowErrorCode,
  type WorkflowErrorDetails
} from "./errors.js";

export {
  ALLOWED_TASK_TRANSITIONS,
  TASK_STATES,
  type ApproveTaskReviewInput,
  type BlockTaskInHumanReviewInput,
  type CascadeContaminationReason,
  type CascadeImpactedTaskSummary,
  type CascadeImpactPreview,
  type CascadeInvalidatedTaskResult,
  type CascadeTaskDisposition,
  type CheckFeatureCompletionOptions,
  type CompleteStaticCheckPassInput,
  type CompleteStaticCheckPassOutputManifestInput,
  type CompleteStaticCheckPassResult,
  type DependencyReleaseEligibility,
  type TaskOutputManifestEntryInput,
  type EnterStaticCheckInput,
  type FeatureCompletionCheckInput,
  type FeatureCompletionEligibility,
  type HumanReviewDecisionResult,
  type MarkTaskReadyInput,
  type MarkTaskReadyResult,
  type PreviewCascadeReworkImpactInput,
  type RecordStaticCheckPassInput,
  type RecordTaskFailureInput,
  type RejectTaskForReworkInput,
  type RejectTaskForReworkResult,
  type ResolveFailedTaskInTxResult,
  type ResolveFailedTaskInput,
  type ResolveFailedTaskResult,
  type RetryBudgetSnapshot,
  type RetryPolicyDecision,
  type StartTaskAttemptInput,
  type TransitionAttemptResult
} from "./types.js";

export {
  buildCascadeImpactPreview,
  computeCascadeImpactFingerprint,
  findLogicalDagDescendants,
  inspectGitCommitAncestryPreTx,
  type BuildCascadeImpactPreviewParams,
  type CascadeImpactFingerprintInput
} from "./cascade-rework.js";

export {
  assertHumanReviewActor,
  assertImmutableRevisionValue,
  assertTransitionAllowed,
  assertValidReviewGateMode,
  evaluateDependencyReleaseEligibility,
  evaluateFailedRetryPolicy,
  evaluateFeatureCompletionEligibility,
  isStaticCheckPass,
  isTransitionAllowed
} from "./state-machine.js";

export { WorkflowEngine } from "./engine.js";

export {
  classifySpecRevisionGovernanceStatus,
  REVISION_DEPENDENT_CACHE_SCOPES,
  SPEC_ACTOR_AUTH_BOUNDARY,
  SpecRevisionGovernanceService,
  verifyDiskSpecArtifactsAgainstRevision,
  verifyPersistedSpecRevisionIntegrity,
  type ApproveSpecRevisionInput,
  type ApproveSpecRevisionResult,
  type DiskSpecArtifactPaths,
  type DiskSpecVerificationResult,
  type InspectSpecRevisionInput,
  type PersistedSpecIntegrityResult,
  type RejectSpecRevisionInput,
  type RejectSpecRevisionResult,
  type RevisionDependentCacheScope,
  type SpecRevisionGovernanceStatus,
  type SpecRevisionHistoryEntry,
  type SpecRevisionInspection,
  type SpecRevisionInvalidationSummary
} from "./spec-governance.js";

export {
  createGitSourceBaselineInspector,
  evaluateActiveRevisionSourceBaseline,
  evaluateEffectiveSourceLineage,
  findGitAncestryDescendants,
  isExecutableSourceBaselineVerdict,
  isSourceLineageCurrentlyValid,
  SOURCE_BASELINE_VERDICTS,
  SourceBaselineVerificationService,
  type DiagnoseRevisionBaselineInput,
  type DiagnoseRevisionBaselineResult,
  type EffectiveSourceLineageReasonCode,
  type EffectiveSourceLineageResult,
  type EvaluateActiveRevisionSourceBaselineInput,
  type EvaluateEffectiveSourceLineageInput,
  type FindGitAncestryDescendantsInput,
  type GitAncestryCandidate,
  type GitCommitIdentity,
  type LineageAttemptSnapshot,
  type LineageEvaluationTarget,
  type LineageTaskSnapshot,
  type QuarantineActiveBaselineInput,
  type QuarantineActiveBaselineResult,
  type QuarantineCancellationStatus,
  type SourceBaselineGitInspector,
  type SourceBaselineVerdict,
  type SourceBaselineVerificationResult,
  type SourceBaselineVerificationServiceDeps,
  type VerifyBaselineProposalInput,
  type VerifyBaselineProposalResult
} from "./source-baseline.js";
