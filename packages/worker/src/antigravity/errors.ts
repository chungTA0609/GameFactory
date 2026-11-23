import {
  boundDiagnosticErrorSlice,
  redactSecretsFromText,
  type FailureClassCategory
} from "@game-factory/core";

export type AntigravityExecutionStatus =
  | "COMPLETED"
  | "FAILED"
  | "BLOCKED"
  | "CANCELLED"
  | "TIMED_OUT"
  | "ACTION_REQUIRED"
  | "NOT_VERIFIED";

export type AntigravityErrorCode =
  | "AGY_CONFIG_INVALID"
  | "AGY_EXECUTABLE_NOT_FOUND"
  | "AGY_BRIDGE_UNAVAILABLE"
  | "AGY_BRIDGE_BUSY"
  | "AGY_HANDSHAKE_FAILED"
  | "AGY_TOOL_MISSING"
  | "AGY_TOOL_SCHEMA_INVALID"
  | "AGY_PROTOCOL_ERROR"
  | "AGY_MALFORMED_RESPONSE"
  | "AGY_DISCONNECTED_UNCERTAIN_WRITE"
  | "AGY_INELIGIBLE_TASK_ROUTING"
  | "AGY_INVALID_TASK_PACKET"
  | "AGY_SPEC_NOT_APPROVED"
  | "AGY_WORKTREE_INVALID"
  | "AGY_BRIDGE_ROOT_MISMATCH"
  | "AGY_LEASE_INVALID"
  | "AGY_POLICY_FILE_TOO_LARGE"
  | "AGY_POLICY_LOGIC_LIMIT_EXCEEDED"
  | "AGY_POLICY_UNSUPPORTED_OPERATION"
  | "AGY_POLICY_FORBIDDEN_FILE"
  | "AGY_POLICY_HIGH_RISK_BLOCKED"
  | "AGY_TOOL_ALLOWLIST_VIOLATION"
  | "AGY_BUDGET_EXCEEDED"
  | "AGY_HARD_TOKEN_CAP_UNSUPPORTED"
  | "AGY_MODEL_UNCONFIGURED"
  | "AGY_PROVIDER_QUOTA_OR_COOLDOWN"
  | "AGY_TOOL_EXECUTION_FAILED"
  | "AGY_TIMEOUT"
  | "AGY_CANCELLED"
  | "AGY_DIFF_GUARDRAIL_VIOLATION";

export interface AntigravityErrorDetails {
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly toolName?: string;
  readonly filePath?: string;
  readonly fileBytes?: number;
  readonly maxReadBytes?: number;
  readonly changedLogicLines?: number;
  readonly maxLogicChangedLines?: number;
  readonly uncertainWriteState?: boolean;
  readonly bridgeFallbackSuggested?: string | null;
}

export class AntigravityAdapterError extends Error {
  public readonly code: AntigravityErrorCode;
  public readonly resultStatus: AntigravityExecutionStatus;
  public readonly failureCategory: FailureClassCategory;
  public readonly uncertainWriteState: boolean;
  public readonly details: AntigravityErrorDetails;

  public constructor(
    code: AntigravityErrorCode,
    resultStatus: AntigravityExecutionStatus,
    failureCategory: FailureClassCategory,
    message: string,
    options: {
      readonly uncertainWriteState?: boolean;
      readonly details?: AntigravityErrorDetails;
      readonly cause?: unknown;
    } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AntigravityAdapterError";
    this.code = code;
    this.resultStatus = resultStatus;
    this.failureCategory = failureCategory;
    this.uncertainWriteState = options.uncertainWriteState === true;
    this.details = options.details ?? {};
  }
}

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return "Unknown Antigravity MCP error";
}

/**
 * Classifies MCP transport, protocol, timeout, cancellation, and bridge errors into
 * typed `AntigravityAdapterError` values with secret redaction and bounded diagnostics.
 * If `duringMutatingCall` is true on disconnect/timeout, marks `uncertainWriteState: true`
 * so callers never blindly auto-retry a potentially applied file mutation.
 */
export function classifyAntigravityMcpError(
  error: unknown,
  context: {
    readonly callerAborted?: boolean;
    readonly timedOut?: boolean;
    readonly duringMutatingCall?: boolean;
    readonly knownSecrets?: readonly string[];
    readonly maxDiagnosticBytes?: number;
    readonly details?: AntigravityErrorDetails;
  } = {}
): AntigravityAdapterError {
  if (error instanceof AntigravityAdapterError) {
    return error;
  }

  const sanitized = boundDiagnosticErrorSlice(
    redactSecretsFromText(rawErrorMessage(error), context.knownSecrets ?? []),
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

  if (context.duringMutatingCall === true && (context.timedOut || context.callerAborted || /EPIPE|EOF|closed|disconnect|broken pipe|connection/i.test(sanitized))) {
    return new AntigravityAdapterError(
      "AGY_DISCONNECTED_UNCERTAIN_WRITE",
      "BLOCKED",
      "lease_or_recovery_error",
      `MCP connection interrupted during mutating tool call; filesystem state is UNCERTAIN and must be inspected before retrying: ${sanitized}`,
      {
        uncertainWriteState: true,
        details: { ...(context.details ?? {}), uncertainWriteState: true },
        cause: error
      }
    );
  }

  if (context.timedOut === true || errName === "TimeoutError" || /timed out|Request timed out/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_TIMEOUT",
      "TIMED_OUT",
      "unknown_fatal",
      `Antigravity MCP operation timed out: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (context.callerAborted === true || errName === "AbortError" || errCode === "ABORT_ERR") {
    return new AntigravityAdapterError(
      "AGY_CANCELLED",
      "CANCELLED",
      "lease_or_recovery_error",
      `Antigravity MCP operation cancelled via AbortSignal: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (errCode === "ENOENT" || /spawn .* ENOENT/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_EXECUTABLE_NOT_FOUND",
      "BLOCKED",
      "provider_auth_error",
      `Configured Antigravity MCP bridge executable not found: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/\b(busy|locked|in use|already running|concurrent)\b/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_BRIDGE_BUSY",
      "BLOCKED",
      "lease_or_recovery_error",
      `Antigravity MCP bridge is busy or occupied: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/\b(EPIPE|EOF|broken pipe|connection closed|transport closed|server closed)\b/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_BRIDGE_UNAVAILABLE",
      "BLOCKED",
      "provider_auth_error",
      `Antigravity MCP bridge transport disconnected unexpectedly: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/\b(quota|resource exhausted|rate[_ ]?limit|too many requests|cooldown|no antigravity model available)\b/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_PROVIDER_QUOTA_OR_COOLDOWN",
      "BLOCKED",
      "provider_auth_error",
      `Antigravity provider quota/cooldown/model availability error: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/\bAGY_MODEL_PRIORITY is not configured\b/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_MODEL_UNCONFIGURED",
      "BLOCKED",
      "provider_auth_error",
      `Antigravity bridge model priority is not configured: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/\bHigh-risk task\b/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_POLICY_HIGH_RISK_BLOCKED",
      "BLOCKED",
      "guardrail_violation",
      `Antigravity bridge blocked task as high-risk (never auto-falling back to Codex): ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/\bno-op edit\b|identical old_text and new_text|empty unified diff/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      `Antigravity no-op edit rejected: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  if (/JSON-RPC|invalid json|parse/i.test(sanitized)) {
    return new AntigravityAdapterError(
      "AGY_PROTOCOL_ERROR",
      "FAILED",
      "unknown_fatal",
      `Antigravity MCP protocol/JSON error: ${sanitized}`,
      { details: context.details ?? {}, cause: error }
    );
  }

  return new AntigravityAdapterError(
    "AGY_TOOL_EXECUTION_FAILED",
    "FAILED",
    "unknown_fatal",
    `Antigravity MCP tool execution failed: ${sanitized}`,
    { details: context.details ?? {}, cause: error }
  );
}
