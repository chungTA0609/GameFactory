export {
  SchedulerError,
  type SchedulerErrorCode,
  type SchedulerErrorDetails
} from "./errors.js";

export {
  DEFAULT_SLOT_RESOURCE_TYPE,
  MAX_ALLOWED_SLOTS,
  MVP_DEFAULT_CONCURRENCY,
  MVP_DEFAULT_SLOT_ID,
  type DagScheduleEvaluation,
  type EvaluateDagScheduleInput,
  type LeaseClaimToken,
  type LeaseFencingGuard,
  type LeaseHeartbeatHandle,
  type LeaseRecoveryResult,
  type PromoteEligibleTasksResult,
  type ResourceLeaseToken,
  type ScheduleCycleResult,
  type ScheduledTaskClaim,
  type ScheduleFeatureInput,
  type SchedulerIdleResult,
  type SchedulerOptions,
  type SchedulerRecoveryBlockedResult,
  type SchedulerSlotsBusyResult,
  type SlotLivenessVerifier,
  type StartClaimedTaskInput,
  type StartClaimedTaskResult,
  type StartLeaseHeartbeatOptions,
  type TaskScheduleStatus,
  type WorktreeSlotBinding
} from "./types.js";

export { evaluateDagSchedule } from "./dag-evaluator.js";

export {
  computeSafeLeaseHeartbeatIntervalMs,
  formatFeatureBranchLeaseKey,
  formatScopedSlotLeaseKey,
  globalConcurrencyAdvisoryLockKey,
  ResourceLeaseManager,
  toLeaseClaimToken,
  toResourceLeaseToken,
  type AcquireResourceLeaseInput,
  type AcquireSlotLeaseInput,
  type SwapLeasesAtomicallyInput,
  type SwapLeasesAtomicallyResult
} from "./leases.js";

export { DagScheduler, findPerTaskUnapprovedExposureTasks } from "./scheduler.js";
