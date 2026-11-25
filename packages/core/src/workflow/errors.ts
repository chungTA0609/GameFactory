import type { SpecApprovalDecision, TaskState } from "../repositories/types.js";
import type { CascadeImpactPreview } from "./types.js";

/**
 * Shared truthful actor-authority boundary constant matching `SPEC_ACTOR_AUTH_BOUNDARY`
 * in `spec-governance.ts` (avoiding circular repository <-> workflow imports).
 */
export const SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY = "trusted_local_cli_unauthenticated" as const;
export type SourceBaselineActorAuthBoundary = typeof SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY;

export type WorkflowErrorCode =
  | "WF_INVALID_TRANSITION"
  | "WF_STALE_STATE"
  | "WF_STALE_ATTEMPT"
  | "WF_STALE_SPEC_REVISION"
  | "WF_SPEC_APPROVAL_REQUIRED"
  | "WF_SPEC_REVISION_REJECTED"
  | "WF_SPEC_REVISION_SUPERSEDED"
  | "WF_SPEC_FEATURE_MISMATCH"
  | "WF_SPEC_HASH_MISMATCH"
  | "WF_SPEC_ARTIFACT_MISSING"
  | "WF_SPEC_ARTIFACT_INVALID"
  | "WF_SPEC_ARTIFACT_MODIFIED"
  | "WF_SPEC_REJECTION_REASON_REQUIRED"
  | "WF_SPEC_ALREADY_APPROVED"
  | "WF_SPEC_ALREADY_REJECTED"
  | "WF_SPEC_CONFLICTING_DECISION"
  | "WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH"
  | "WF_UNAUTHORIZED_ACTOR"
  | "WF_REVIEW_FEEDBACK_REQUIRED"
  | "WF_BUDGET_POLICY_VIOLATION"
  | "WF_RETRY_LIMIT_EXCEEDED"
  | "WF_BLOCK_REASON_REQUIRED"
  | "WF_FAILURE_RECORD_REQUIRED"
  | "WF_STATIC_CHECK_NOT_PASSED"
  | "WF_COMMIT_REQUIRED"
  | "WF_INVALID_REVIEW_GATE_MODE"
  | "WF_MILESTONE_APPROVAL_REQUIRED"
  | "WF_DUPLICATE_IDEMPOTENCY_KEY"
  | "WF_REVIEW_CONFLICTING_DECISION"
  | "WF_CASCADE_CONFIRMATION_REQUIRED"
  | "WF_CASCADE_FINGERPRINT_MISMATCH"
  | "WF_ACTIVE_LEASE_CONFLICT"
  | "WF_DEPENDENCY_NOT_READY"
  | "WF_PER_TASK_UNAPPROVED_EXPOSURE"
  | "WF_BASELINE_SCHEMA_UNAVAILABLE"
  | "WF_BASELINE_UNVERIFIED"
  | "WF_BASELINE_INVALIDATED"
  | "WF_BASELINE_ALREADY_VERIFIED"
  | "WF_BASELINE_PROPOSAL_ALREADY_REJECTED"
  | "WF_BASELINE_CONFLICTING_DECISION"
  | "WF_BASELINE_CONTAMINATED"
  | "WF_BASELINE_REMEDIATION_SUMMARY_REQUIRED"
  | "WF_BASELINE_REJECTION_REASON_REQUIRED"
  | "WF_BASELINE_QUARANTINE_REASON_REQUIRED"
  | "WF_SOURCE_IDENTITY_MISMATCH"
  | "WF_STALE_BASELINE"
  | "WF_STALE_SUPERSEDED_REVISION"
  | "WF_INVALID_INPUT"
  | "WF_ENTITY_NOT_FOUND";

export interface WorkflowErrorDetails {
  readonly projectId?: string;
  readonly featureId?: string;
  readonly featureRecordId?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly specRevisionId?: string;
  readonly specRevision?: string;
  readonly expectedSnapshotHash?: string;
  readonly actualSnapshotHash?: string;
  readonly activeSpecRevisionId?: string;
  readonly decision?: SpecApprovalDecision;
  readonly existingDecision?: SpecApprovalDecision;
  readonly modifiedArtifacts?: readonly string[];
  readonly missingArtifacts?: readonly string[];
  readonly blockingTaskIds?: readonly string[];
  readonly blockingLeaseIds?: readonly string[];
  readonly fromState?: TaskState;
  readonly toState?: TaskState;
  readonly baselineId?: string;
  readonly baselineCommitSha?: string;
  readonly baselineTreeSha?: string;
  readonly verdict?: string;
  readonly idempotencyKey?: string;
  readonly impactFingerprint?: string;
  readonly expectedImpactFingerprint?: string;
  readonly actualImpactFingerprint?: string;
  readonly contaminatedTaskIds?: readonly string[];
  readonly impactPreview?: CascadeImpactPreview;
}

export class WorkflowError extends Error {
  public readonly code: WorkflowErrorCode;
  public readonly details: WorkflowErrorDetails;

  public constructor(
    code: WorkflowErrorCode,
    message: string,
    details: WorkflowErrorDetails = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "WorkflowError";
    this.code = code;
    this.details = details;
  }
}
