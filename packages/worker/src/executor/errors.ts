export type WorkerExecutorErrorCode =
  | "WKR_INVALID_INPUT"
  | "WKR_UNSUPPORTED_HANDLER"
  | "WKR_SPEC_NOT_APPROVED"
  | "WKR_PROVIDER_NOT_CONFIGURED"
  | "WKR_BUDGET_EXCEEDED"
  | "WKR_LEASE_LOST"
  | "WKR_WORKTREE_PREP_FAILED"
  | "WKR_STATIC_CHECK_BLOCKED"
  | "WKR_COMMIT_FAILED";

export class WorkerExecutorError extends Error {
  public readonly code: WorkerExecutorErrorCode;

  public constructor(code: WorkerExecutorErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "WorkerExecutorError";
    this.code = code;
  }
}
