export {
  WorkflowError,
  type WorkflowErrorCode,
  type WorkflowErrorDetails
} from "./errors.js";

export {
  ALLOWED_TASK_TRANSITIONS,
  TASK_STATES,
  type ApproveTaskReviewInput,
  type BlockTaskInHumanReviewInput,
  type CheckFeatureCompletionOptions,
  type CompleteStaticCheckPassInput,
  type CompleteStaticCheckPassResult,
  type DependencyReleaseEligibility,
  type EnterStaticCheckInput,
  type FeatureCompletionCheckInput,
  type FeatureCompletionEligibility,
  type HumanReviewDecisionResult,
  type MarkTaskReadyInput,
  type MarkTaskReadyResult,
  type RecordStaticCheckPassInput,
  type RecordTaskFailureInput,
  type RejectTaskForReworkInput,
  type RejectTaskForReworkResult,
  type ResolveFailedTaskInput,
  type ResolveFailedTaskResult,
  type RetryBudgetSnapshot,
  type RetryPolicyDecision,
  type StartTaskAttemptInput,
  type TransitionAttemptResult
} from "./types.js";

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
