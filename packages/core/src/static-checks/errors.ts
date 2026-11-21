export type StaticCheckErrorCode =
  | "SC_INVALID_INPUT"
  | "SC_GUARDRAILS_FAILED"
  | "SC_ROSLYN_FAILED"
  | "SC_UNITY_FAILED"
  | "SC_UNITY_UNAVAILABLE";

export interface StaticCheckErrorDetails {
  readonly taskId?: string;
  readonly taskKey?: string;
  readonly stage?: string;
  readonly exitCode?: number | null;
}

export class StaticCheckError extends Error {
  public readonly code: StaticCheckErrorCode;
  public readonly details: StaticCheckErrorDetails;

  public constructor(
    code: StaticCheckErrorCode,
    message: string,
    details: StaticCheckErrorDetails = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "StaticCheckError";
    this.code = code;
    this.details = details;
  }
}
