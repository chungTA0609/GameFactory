import type { TaskState } from "../repositories/types.js";

export type WorkflowErrorCode =
  | "WF_INVALID_TRANSITION"
  | "WF_STALE_STATE"
  | "WF_STALE_ATTEMPT"
  | "WF_STALE_SPEC_REVISION"
  | "WF_SPEC_APPROVAL_REQUIRED"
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
  | "WF_INVALID_INPUT"
  | "WF_ENTITY_NOT_FOUND";

export interface WorkflowErrorDetails {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly specRevisionId?: string;
  readonly specRevision?: string;
  readonly fromState?: TaskState;
  readonly toState?: TaskState;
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
