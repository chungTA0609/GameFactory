import { boundDiagnosticErrorSlice, redactSecretsFromText, type FailureClassCategory } from "@game-factory/core";

export type CodexExecutionStatus =
  | "COMPLETED"
  | "FAILED"
  | "BLOCKED"
  | "CANCELLED"
  | "TIMED_OUT"
  | "ACTION_REQUIRED"
  | "NOT_VERIFIED";

export type CodexAdapterErrorCode =
  | "CDX_SDK_UNAVAILABLE"
  | "CDX_RUNTIME_UNAVAILABLE"
  | "CDX_AUTH_UNAVAILABLE"
  | "CDX_MODEL_UNCONFIGURED"
  | "CDX_INVALID_TASK_PACKET"
  | "CDX_SPEC_NOT_APPROVED"
  | "CDX_INELIGIBLE_TASK_ROUTING"
  | "CDX_WORKTREE_INVALID"
  | "CDX_LEASE_INVALID"
  | "CDX_UNSAFE_PERMISSIONS"
  | "CDX_BUDGET_EXCEEDED"
  | "CDX_CONTEXT_LIMIT_EXCEEDED"
  | "CDX_STREAM_ERROR"
  | "CDX_PROVIDER_ERROR"
  | "CDX_TIMEOUT"
  | "CDX_CANCELLED"
  | "CDX_TOOL_EXECUTION_FAILED"
  | "CDX_INCOMPLETE_RESPONSE"
  | "CDX_DIFF_GUARDRAIL_VIOLATION"
  | "CDX_HUMAN_ACTION_REQUIRED";

export interface CodexAdapterErrorDetails {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly threadId?: string | null;
  readonly model?: string;
  readonly provider?: string;
  readonly worktreePath?: string;
  readonly invalidFields?: readonly string[];
  readonly rejectedPaths?: readonly string[];
}

export class CodexAdapterError extends Error {
  public readonly code: CodexAdapterErrorCode;
  public readonly resultStatus: CodexExecutionStatus;
  public readonly failureCategory: FailureClassCategory;
  public readonly retryable: boolean;
  public readonly details: CodexAdapterErrorDetails;

  public constructor(
    code: CodexAdapterErrorCode,
    resultStatus: CodexExecutionStatus,
    failureCategory: FailureClassCategory,
    message: string,
    options: {
      readonly retryable?: boolean;
      readonly details?: CodexAdapterErrorDetails;
      readonly cause?: unknown;
    } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CodexAdapterError";
    this.code = code;
    this.resultStatus = resultStatus;
    this.failureCategory = failureCategory;
    this.retryable = options.retryable === true;
    this.details = options.details ?? {};
  }
}

function extractRawErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return "Unknown Codex SDK execution error";
}

/**
 * Classifies SDK, CLI spawn, auth, context-limit, abort, timeout, and transport errors
 * into stable typed `CodexAdapterError` instances with secret redaction and bounded diagnostics.
 */
export function classifyCodexSdkError(
  error: unknown,
  context: {
    readonly callerAborted?: boolean;
    readonly timedOut?: boolean;
    readonly knownSecrets?: readonly string[];
    readonly maxDiagnosticBytes?: number;
    readonly details?: CodexAdapterErrorDetails;
  } = {}
): CodexAdapterError {
  if (error instanceof CodexAdapterError) {
    return error;
  }

  const rawMsg = extractRawErrorMessage(error);
  const sanitized = boundDiagnosticErrorSlice(
    redactSecretsFromText(rawMsg, context.knownSecrets ?? []),
    {
      maxBytes: context.maxDiagnosticBytes ?? 4096,
      knownSecrets: context.knownSecrets ?? []
    }
  );

  const errCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const errName =
    typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";

  if (context.timedOut === true || errName === "TimeoutError") {
    return new CodexAdapterError(
      "CDX_TIMEOUT",
      "TIMED_OUT",
      "unknown_fatal",
      `Codex session timed out: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (context.callerAborted === true || errName === "AbortError" || errCode === "ABORT_ERR") {
    return new CodexAdapterError(
      "CDX_CANCELLED",
      "CANCELLED",
      "lease_or_recovery_error",
      `Codex session cancelled via AbortSignal: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (
    /Unable to locate Codex CLI binaries|Cannot find package ['"]@openai\/codex-sdk['"]|ERR_MODULE_NOT_FOUND/i.test(
      sanitized
    )
  ) {
    return new CodexAdapterError(
      "CDX_RUNTIME_UNAVAILABLE",
      "BLOCKED",
      "provider_auth_error",
      `Codex SDK runtime binary is unavailable: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (
    errCode === "ENOENT" ||
    errCode === "EACCES" ||
    errCode === "ENOEXEC" ||
    /spawn .* ENOENT/i.test(sanitized)
  ) {
    return new CodexAdapterError(
      "CDX_RUNTIME_UNAVAILABLE",
      "BLOCKED",
      "provider_auth_error",
      `Failed to spawn Codex runtime executable (${errCode || "spawn error"}): ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (
    /\b(401|403|unauthorized|invalid_api_key|authentication|not logged in|login required|api key|missing credentials|token expired)\b/i.test(
      sanitized
    )
  ) {
    return new CodexAdapterError(
      "CDX_AUTH_UNAVAILABLE",
      "BLOCKED",
      "provider_auth_error",
      `Codex authentication failed or is unavailable: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (
    /\b(context_length_exceeded|maximum context length|too many tokens|context window)\b/i.test(
      sanitized
    )
  ) {
    return new CodexAdapterError(
      "CDX_CONTEXT_LIMIT_EXCEEDED",
      "FAILED",
      "budget_exceeded",
      `Codex context limit exceeded: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/\b(model_not_found|does not exist|unsupported model|invalid model)\b/i.test(sanitized)) {
    return new CodexAdapterError(
      "CDX_MODEL_UNCONFIGURED",
      "BLOCKED",
      "provider_auth_error",
      `Configured Codex model is unavailable: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/Failed to parse item:/i.test(sanitized)) {
    return new CodexAdapterError(
      "CDX_STREAM_ERROR",
      "FAILED",
      "unknown_fatal",
      `Codex SDK JSONL stream parse failure: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  return new CodexAdapterError(
    "CDX_PROVIDER_ERROR",
    "FAILED",
    "unknown_fatal",
    `Codex provider/runtime execution failed: ${sanitized}`,
    { details: context.details ?? {}, cause: error }
  );
}
