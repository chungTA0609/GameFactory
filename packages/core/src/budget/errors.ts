export type BudgetErrorCode =
  | "BDG_INVALID_BUDGET_POLICY"
  | "BDG_TOKEN_BUDGET_EXCEEDED"
  | "BDG_TURN_BUDGET_EXCEEDED"
  | "BDG_RETRY_LIMIT_EXCEEDED"
  | "BDG_UNKNOWN_STATE_BLOCKED"
  | "BDG_NON_RETRYABLE_FAILURE";

export interface BudgetErrorDetails {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly handler?: string;
  readonly maxTokens?: number;
  readonly maxTurns?: number;
  readonly maxCompileRetries?: number;
}

export class BudgetError extends Error {
  public readonly code: BudgetErrorCode;
  public readonly details: BudgetErrorDetails;

  public constructor(
    code: BudgetErrorCode,
    message: string,
    details: BudgetErrorDetails = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "BudgetError";
    this.code = code;
    this.details = details;
  }
}
