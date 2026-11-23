import {
  boundDiagnosticErrorSlice,
  PROVIDER_USAGE_CAP_NUANCE,
  redactSecretsFromText,
  type FailureClassCategory,
  type GuardrailEvaluationResult,
  type PreCallBudgetDecision,
  type StatelessTaskPacket
} from "@game-factory/core";
import {
  AntigravityAdapterError,
  classifyAntigravityMcpError,
  type AntigravityErrorCode,
  type AntigravityExecutionStatus
} from "./errors.js";
import type {
  AntigravityBridgeFallbackRecord,
  AntigravityCapabilityReport,
  AntigravityEditKind,
  AntigravityMcpToolCallResult,
  AntigravityOperation,
  AntigravityTaskExecutionResult,
  AntigravityUsageSummary
} from "./types.js";

const TELEMETRY_LIMITATION_NOTE =
  "bridge.py v3 does not return token counts (input_tokens/output_tokens/cached_input_tokens). Token usage is recorded truthfully as 'unknown' rather than fabricated as 0, and provider-side hard token caps are not enforceable by this bridge.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DIRECT_BRIDGE_PAYLOAD_KEYS: readonly string[] = [
  "ok",
  "error",
  "agent",
  "operation",
  "file",
  "diff",
  "response",
  "applied",
  "verified",
  "content_sha256",
  "model_used",
  "models_attempted",
  "fallbacks",
  "fallback",
  "cache_hit"
];

function hasDirectBridgePayloadKey(record: Record<string, unknown>): boolean {
  return DIRECT_BRIDGE_PAYLOAD_KEYS.some((key) =>
    Object.prototype.hasOwnProperty.call(record, key)
  );
}

function isFastMcpStringResultEnvelope(
  record: Record<string, unknown>
): record is { readonly result: string } {
  const keys = Object.keys(record);
  return (
    keys.length === 1 &&
    keys[0] === "result" &&
    typeof record["result"] === "string" &&
    !hasDirectBridgePayloadKey(record)
  );
}

export interface ParsedAntigravityToolPayload {
  readonly ok: boolean;
  readonly error: string | null;
  readonly bridgeFallbackSuggested: string | null;
  readonly responseText: string | null;
  readonly diffText: string | null;
  readonly applied: boolean;
  readonly verified: boolean;
  readonly contentSha256: string | null;
  readonly modelUsed: string | null;
  readonly modelsAttempted: readonly string[];
  readonly bridgeFallbacks: readonly AntigravityBridgeFallbackRecord[];
  readonly cacheHit: boolean | null;
}

/**
 * Strictly parses the JSON payload returned by `bridge.py` MCP tools.
 * Treats both MCP `isError: true` and JSON `ok: false` as failures — and NEVER
 * follows `bridge.py`'s advisory `"fallback": "codex"` hint.
 */
export function parseAntigravityToolResult(
  raw: AntigravityMcpToolCallResult,
  toolName: string,
  knownSecrets: readonly string[] = []
): ParsedAntigravityToolPayload {
  if (raw.isError) {
    const detail = redactSecretsFromText(
      raw.contentText.trim() || `MCP tool "${toolName}" returned isError=true.`,
      knownSecrets
    );
    throw classifyAntigravityMcpError(new Error(detail), {
      knownSecrets,
      details: { toolName }
    });
  }

  let parsed: unknown = raw.structuredContent;
  if (parsed === undefined) {
    const trimmed = raw.contentText.trim();
    if (trimmed.length === 0) {
      throw new AntigravityAdapterError(
        "AGY_MALFORMED_RESPONSE",
        "FAILED",
        "unknown_fatal",
        `MCP tool "${toolName}" returned an empty response body.`,
        { details: { toolName } }
      );
    }
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new AntigravityAdapterError(
        "AGY_MALFORMED_RESPONSE",
        "FAILED",
        "unknown_fatal",
        `MCP tool "${toolName}" returned non-JSON payload: ${redactSecretsFromText(trimmed.slice(0, 240), knownSecrets)}`,
        { details: { toolName } }
      );
    }
  } else if (isRecord(parsed) && isFastMcpStringResultEnvelope(parsed)) {
    // FastMCP 1.30.0 wraps Python `-> str` tool outputs as `structuredContent: { result: "<json>" }`.
    const trimmedEnvelope = parsed.result.trim();
    if (trimmedEnvelope.length === 0) {
      throw new AntigravityAdapterError(
        "AGY_MALFORMED_RESPONSE",
        "FAILED",
        "unknown_fatal",
        `MCP tool "${toolName}" returned an empty structuredContent.result string.`,
        { details: { toolName } }
      );
    }
    try {
      parsed = JSON.parse(trimmedEnvelope) as unknown;
    } catch {
      throw new AntigravityAdapterError(
        "AGY_MALFORMED_RESPONSE",
        "FAILED",
        "unknown_fatal",
        `MCP tool "${toolName}" returned invalid JSON inside structuredContent.result: ${redactSecretsFromText(trimmedEnvelope.slice(0, 240), knownSecrets)}`,
        { details: { toolName } }
      );
    }
  }

  if (!isRecord(parsed)) {
    throw new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      `MCP tool "${toolName}" returned a non-object JSON payload.`,
      { details: { toolName } }
    );
  }

  if (!hasDirectBridgePayloadKey(parsed)) {
    throw new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      `MCP tool "${toolName}" returned a JSON object without recognized bridge payload fields.`,
      { details: { toolName } }
    );
  }

  if (parsed["ok"] !== undefined && typeof parsed["ok"] !== "boolean") {
    throw new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      `MCP tool "${toolName}" returned a non-boolean "ok" field.`,
      { details: { toolName } }
    );
  }

  const ok = parsed["ok"] !== false;
  const error =
    typeof parsed["error"] === "string" && parsed["error"].trim().length > 0
      ? redactSecretsFromText(parsed["error"].trim(), knownSecrets)
      : null;
  const bridgeFallbackSuggested =
    typeof parsed["fallback"] === "string" && parsed["fallback"].trim().length > 0
      ? parsed["fallback"].trim()
      : null;

  const modelsAttempted = Array.isArray(parsed["models_attempted"])
    ? parsed["models_attempted"].filter((m): m is string => typeof m === "string")
    : [];

  const bridgeFallbacks: AntigravityBridgeFallbackRecord[] = [];
  if (Array.isArray(parsed["fallbacks"])) {
    for (const entry of parsed["fallbacks"]) {
      if (
        isRecord(entry) &&
        typeof entry["model"] === "string" &&
        typeof entry["reason"] === "string"
      ) {
        bridgeFallbacks.push({ model: entry["model"], reason: entry["reason"] });
      }
    }
  }

  return {
    ok,
    error,
    bridgeFallbackSuggested,
    responseText: typeof parsed["response"] === "string" ? parsed["response"] : null,
    diffText: typeof parsed["diff"] === "string" ? parsed["diff"] : null,
    applied: parsed["applied"] === true,
    verified: parsed["verified"] === true,
    contentSha256:
      typeof parsed["content_sha256"] === "string" ? parsed["content_sha256"] : null,
    modelUsed: typeof parsed["model_used"] === "string" ? parsed["model_used"] : null,
    modelsAttempted,
    bridgeFallbacks,
    cacheHit: typeof parsed["cache_hit"] === "boolean" ? parsed["cache_hit"] : null
  };
}

export function buildAntigravityUsageSummary(params: {
  readonly mcpCallCount: number;
  readonly modelInvoked: boolean;
  readonly durationMs: number;
  readonly modelUsed: string | null;
  readonly modelsAttempted: readonly string[];
  readonly bridgeFallbacks: readonly AntigravityBridgeFallbackRecord[];
  readonly cacheHit: boolean | null;
  readonly preCallBudgetDecision: PreCallBudgetDecision | null;
}): AntigravityUsageSummary {
  if (!params.modelInvoked) {
    return {
      mcpCallCount: params.mcpCallCount,
      reportedModelTurns: 0,
      bridgeInternalRetries: 0,
      modelUsed: params.modelUsed,
      modelsAttempted: params.modelsAttempted,
      bridgeFallbacks: params.bridgeFallbacks,
      cacheHit: params.cacheHit,
      metrics: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        turnsUsed: 0,
        durationMs: params.durationMs,
        providerEnforcedOutputCap: false
      },
      preCallBudgetDecision: params.preCallBudgetDecision,
      providerUsageCapNuance: PROVIDER_USAGE_CAP_NUANCE,
      telemetryLimitationNote: TELEMETRY_LIMITATION_NOTE
    };
  }

  const reportedModelTurns: number | "unknown" =
    params.cacheHit === true
      ? 0
      : params.modelsAttempted.length > 0
        ? params.modelsAttempted.length
        : "unknown";

  const bridgeInternalRetries: number | "unknown" =
    params.cacheHit === true
      ? 0
      : params.modelsAttempted.length > 0
        ? Math.max(0, params.modelsAttempted.length - 1)
        : "unknown";

  // Never fabricate 0 for a real provider call whose token usage is unreported.
  const tokensValue = params.cacheHit === true ? 0 : "unknown";

  return {
    mcpCallCount: params.mcpCallCount,
    reportedModelTurns,
    bridgeInternalRetries,
    modelUsed: params.modelUsed,
    modelsAttempted: params.modelsAttempted,
    bridgeFallbacks: params.bridgeFallbacks,
    cacheHit: params.cacheHit,
    metrics: {
      inputTokens: tokensValue,
      cachedInputTokens: tokensValue,
      outputTokens: tokensValue,
      turnsUsed: params.cacheHit === true ? 0 : 1,
      durationMs: params.durationMs,
      providerEnforcedOutputCap: false
    },
    preCallBudgetDecision: params.preCallBudgetDecision,
    providerUsageCapNuance: PROVIDER_USAGE_CAP_NUANCE,
    telemetryLimitationNote: TELEMETRY_LIMITATION_NOTE
  };
}

export function buildAntigravityExecutionResult(params: {
  readonly projectId: string;
  readonly featureId: string;
  readonly packet: StatelessTaskPacket;
  readonly mcpServerInfo: { readonly name: string | null; readonly version: string | null };
  readonly toolName: string;
  readonly writeToolName: string | null;
  readonly status: AntigravityExecutionStatus;
  readonly operation: AntigravityOperation;
  readonly editKind: AntigravityEditKind | null;
  readonly applyRequested: boolean;
  readonly applied: boolean;
  readonly uncertainWriteState: boolean;
  readonly requestedFiles: readonly string[];
  readonly changedFiles: readonly string[];
  readonly proposedDiff: string | null;
  readonly readSummary: string | null;
  readonly summary: string;
  readonly errorCode: AntigravityErrorCode | null;
  readonly failureCategory: FailureClassCategory | null;
  readonly diagnostics: string | null;
  readonly usage: AntigravityUsageSummary;
  readonly capabilityReport: AntigravityCapabilityReport | null;
  readonly leaseVerified: boolean;
  readonly diffValidation: GuardrailEvaluationResult | null;
  readonly startedAtUtc: string;
  readonly finishedAtUtc: string;
  readonly durationMs: number;
  readonly humanActionRequired: boolean;
  readonly knownSecrets?: readonly string[];
  readonly errorSliceMaxBytes?: number;
}): AntigravityTaskExecutionResult {
  const knownSecrets = params.knownSecrets ?? [];
  const maxBytes = params.errorSliceMaxBytes ?? 8 * 1024;

  const safeSummary = redactSecretsFromText(params.summary, knownSecrets);
  const safeDiagnostics =
    params.diagnostics !== null && params.diagnostics.trim().length > 0
      ? boundDiagnosticErrorSlice(params.diagnostics, { maxBytes, knownSecrets })
      : null;

  return {
    projectId: params.projectId,
    featureId: params.featureId,
    taskId: params.packet.taskId,
    taskKey: params.packet.taskKey,
    attemptId: params.packet.attemptId,
    attemptNumber: params.packet.attemptNumber,
    attemptKind: params.packet.attemptKind,
    approvedSpecRevisionId: params.packet.approvedSpecRevisionId,
    approvedSpecRevision: params.packet.approvedSpecRevision,
    approvedSnapshotHash: params.packet.approvedSnapshotHash,
    mcpServerInfo: params.mcpServerInfo,
    toolName: params.toolName,
    writeToolName: params.writeToolName,
    status: params.status,
    operation: params.operation,
    editKind: params.editKind,
    applyRequested: params.applyRequested,
    applied: params.applied,
    uncertainWriteState: params.uncertainWriteState,
    requestedFiles: params.requestedFiles,
    changedFiles: params.changedFiles,
    proposedDiff: params.proposedDiff,
    readSummary: params.readSummary,
    summary: safeSummary,
    errorCode: params.errorCode,
    failureCategory: params.failureCategory,
    diagnostics: safeDiagnostics,
    usage: params.usage,
    capabilityReport: params.capabilityReport,
    leaseVerified: params.leaseVerified,
    diffValidation: params.diffValidation,
    startedAtUtc: params.startedAtUtc,
    finishedAtUtc: params.finishedAtUtc,
    durationMs: params.durationMs,
    humanActionRequired: params.humanActionRequired,
    requiresDownstreamStaticCheck: true,
    staticCheckPassed: false,
    commitCreated: false,
    humanReviewCompleted: false,
    codexFallbackInvoked: false
  };
}
