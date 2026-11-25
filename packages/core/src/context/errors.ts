export type ContextErrorCode =
  | "CTX_INVALID_INPUT"
  | "CTX_STALE_ATTEMPT"
  | "CTX_UNAPPROVED_SPEC_REVISION"
  | "CTX_SCOPE_VIOLATION"
  | "CTX_INVALID_REWORK_LINKAGE"
  | "CTX_BUDGET_INVALID"
  | "CTX_SECRET_LEAK_PREVENTED"
  | "CTX_UPSTREAM_CONTEXT_INVALID"
  | "CTX_UPSTREAM_BASELINE_INVALID"
  | "CTX_UPSTREAM_LINEAGE_INVALID";

export interface ContextErrorDetails {
  readonly taskId?: string;
  readonly taskKey?: string;
  readonly attemptId?: string;
  readonly specRevisionId?: string;
  readonly sourceReviewActionId?: string | null;
  readonly upstreamTaskId?: string;
  readonly upstreamAttemptId?: string;
  readonly baselineVerdict?: string;
  readonly reasonCode?: string;
  readonly path?: string;
}

export class ContextError extends Error {
  public readonly code: ContextErrorCode;
  public readonly details: ContextErrorDetails;

  public constructor(
    code: ContextErrorCode,
    message: string,
    details: ContextErrorDetails = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "ContextError";
    this.code = code;
    this.details = details;
  }
}
