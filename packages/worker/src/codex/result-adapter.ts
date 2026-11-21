import {
  boundDiagnosticErrorSlice,
  PROVIDER_USAGE_CAP_NUANCE,
  redactSecretsFromText,
  type FailureClassCategory,
  type GuardrailEvaluationResult,
  type PreCallBudgetDecision,
  type StatelessTaskPacket
} from "@game-factory/core";
import type { CodexAdapterErrorCode, CodexExecutionStatus } from "./errors.js";
import type {
  CodexActivitySummary,
  CodexReportedFileChange,
  CodexSessionMetadata,
  CodexStructuredAgentOutput,
  CodexTaskExecutionResult,
  CodexUsageSummary
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Defensively parses a JSON final `agent_message` conforming to `CODEX_STRUCTURED_OUTPUT_SCHEMA`.
 * Never throws on non-JSON prose; returns `null` when the final message is absent or unstructured.
 */
export function parseCodexStructuredOutput(rawText: string): CodexStructuredAgentOutput | null {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let candidateJson = trimmed;
  if (candidateJson.startsWith("```")) {
    const firstNewline = candidateJson.indexOf("\n");
    const lastFence = candidateJson.lastIndexOf("```");
    if (firstNewline > 0 && lastFence > firstNewline) {
      candidateJson = candidateJson.slice(firstNewline + 1, lastFence).trim();
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateJson) as unknown;
  } catch {
    return null;
  }

  if (!isRecord(parsed)) {
    return null;
  }

  const status = parsed["status"];
  if (status !== "implemented" && status !== "plan_handoff" && status !== "blocked") {
    return null;
  }
  if (typeof parsed["summary"] !== "string") {
    return null;
  }

  const changedFiles = Array.isArray(parsed["changedFiles"])
    ? parsed["changedFiles"].filter((f): f is string => typeof f === "string")
    : [];
  const blockers = Array.isArray(parsed["blockers"])
    ? parsed["blockers"].filter((b): b is string => typeof b === "string")
    : [];
  const planSummary =
    typeof parsed["planSummary"] === "string" ? parsed["planSummary"] : null;

  return {
    status,
    summary: parsed["summary"],
    changedFiles,
    planSummary,
    handoffRequired: parsed["handoffRequired"] === true || status === "plan_handoff",
    humanActionRequired: parsed["humanActionRequired"] === true || status === "blocked",
    blockers
  };
}

export function buildCodexExecutionResult(params: {
  readonly packet: StatelessTaskPacket;
  readonly provider: string;
  readonly model: string;
  readonly status: CodexExecutionStatus;
  readonly sdkFinalStatus: CodexTaskExecutionResult["sdkFinalStatus"];
  readonly startedAtUtc: string;
  readonly finishedAtUtc: string;
  readonly durationMs: number;
  readonly session: CodexSessionMetadata;
  readonly summary: string;
  readonly structuredOutput: CodexStructuredAgentOutput | null;
  readonly reportedFileChanges: readonly CodexReportedFileChange[];
  readonly activitySummary: CodexActivitySummary;
  readonly diffValidation: GuardrailEvaluationResult | null;
  readonly usage: CodexUsageSummary;
  readonly errorCode: CodexAdapterErrorCode | null;
  readonly failureCategory: FailureClassCategory | null;
  readonly diagnostics: string | null;
  readonly handoffRequired: boolean;
  readonly humanActionRequired: boolean;
  readonly knownSecrets?: readonly string[];
  readonly errorSliceMaxBytes?: number;
}): CodexTaskExecutionResult {
  const knownSecrets = params.knownSecrets ?? [];
  const maxBytes = params.errorSliceMaxBytes ?? 8 * 1024;

  const safeSummary = redactSecretsFromText(params.summary, knownSecrets);
  const safeDiagnostics =
    params.diagnostics !== null && params.diagnostics.trim().length > 0
      ? boundDiagnosticErrorSlice(params.diagnostics, { maxBytes, knownSecrets })
      : null;

  return {
    taskId: params.packet.taskId,
    taskKey: params.packet.taskKey,
    attemptId: params.packet.attemptId,
    attemptNumber: params.packet.attemptNumber,
    attemptKind: params.packet.attemptKind,
    approvedSpecRevisionId: params.packet.approvedSpecRevisionId,
    approvedSpecRevision: params.packet.approvedSpecRevision,
    approvedSnapshotHash: params.packet.approvedSnapshotHash,
    provider: params.provider,
    model: params.model,
    status: params.status,
    sdkFinalStatus: params.sdkFinalStatus,
    startedAtUtc: params.startedAtUtc,
    finishedAtUtc: params.finishedAtUtc,
    durationMs: params.durationMs,
    session: params.session,
    summary: safeSummary,
    structuredOutput: params.structuredOutput,
    reportedFileChanges: params.reportedFileChanges,
    activitySummary: params.activitySummary,
    diffValidation: params.diffValidation,
    usage: params.usage,
    errorCode: params.errorCode,
    failureCategory: params.failureCategory,
    diagnostics: safeDiagnostics,
    handoffRequired: params.handoffRequired,
    humanActionRequired: params.humanActionRequired,
    requiresDownstreamStaticCheck: true,
    staticCheckPassed: false,
    commitCreated: false,
    humanReviewCompleted: false,
    antigravityFallbackInvoked: false
  };
}

export function createZeroUsageSummary(
  preCallBudgetDecision: PreCallBudgetDecision | null
): CodexUsageSummary {
  return {
    turnsExecuted: 0,
    metrics: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      turnsUsed: 0,
      durationMs: 0,
      providerEnforcedOutputCap: false
    },
    providerReportedDetails: {
      cacheWriteInputTokens: 0,
      reasoningOutputTokens: 0
    },
    preCallBudgetDecision,
    postRunBudgetDecision: null,
    providerUsageCapNuance: PROVIDER_USAGE_CAP_NUANCE
  };
}

export function createEmptyActivitySummary(): CodexActivitySummary {
  return {
    totalEvents: 0,
    retainedEvents: 0,
    droppedEvents: 0,
    commandExecutions: 0,
    fileChangeItems: 0,
    mcpToolCalls: 0,
    unknownEvents: 0,
    events: []
  };
}
