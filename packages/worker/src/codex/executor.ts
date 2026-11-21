import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  canonicalizeWorktreeRoot,
  evaluatePreCallBudget,
  PROVIDER_USAGE_CAP_NUANCE,
  resolveConfiguredSecret,
  SecretStoreRegistry,
  TASK_PACKET_SCHEMA_VERSION,
  type AttemptBudgetPolicy,
  type GuardrailEvaluationResult,
  type PreCallBudgetDecision,
  type RedactedSecret
} from "@game-factory/core";
import {
  classifyCodexSdkError,
  CodexAdapterError,
  type CodexAdapterErrorCode,
  type CodexExecutionStatus
} from "./errors.js";
import {
  buildCodexTaskPrompt,
  CODEX_STRUCTURED_OUTPUT_SCHEMA
} from "./prompt-builder.js";
import {
  buildCodexExecutionResult,
  createEmptyActivitySummary,
  createZeroUsageSummary,
  parseCodexStructuredOutput
} from "./result-adapter.js";
import { OfficialCodexSdkClient } from "./sdk-client.js";
import { consumeCodexTurnStream } from "./stream-adapter.js";
import type {
  CodexAdapterConfig,
  CodexApprovedSandboxMode,
  CodexExecutorDependencies,
  CodexNormalizedEvent,
  CodexReportedFileChange,
  CodexSdkClientAdapter,
  CodexSdkSessionHandle,
  CodexSessionMetadata,
  CodexTaskExecutionInput,
  CodexTaskExecutionResult,
  CodexTaskExecutor
} from "./types.js";
import {
  addCodexTurnUsageToAccumulated,
  aggregateCodexAttemptUsage,
  type NormalizedCodexTurnUsage
} from "./usage-adapter.js";

const DEFAULT_CODEX_TIMEOUT_MS = 10 * 60 * 1000;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const FORBIDDEN_ANTIGRAVITY_TOOL_PATTERN = /\bantigravity\b/i;

function combineTurnSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number
): {
  readonly signal: AbortSignal;
  readonly wasTimedOut: () => boolean;
  readonly wasCallerAborted: () => boolean;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;

  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort(callerSignal?.reason ?? new Error("Codex execution aborted by caller."));
  };

  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      callerAborted = true;
      controller.abort(callerSignal.reason ?? new Error("Codex execution aborted before launch."));
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      timedOut = true;
      controller.abort(new Error(`Codex execution timed out after ${timeoutMs}ms.`));
    }
  }, timeoutMs);

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    wasCallerAborted: () => callerAborted,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal !== undefined) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    }
  };
}

/**
 * Production Codex SDK adapter for `core_complex` runtime tasks (FCT-P1-05).
 *
 * Architectural invariants:
 * - Strictly handles `complexity === "core_complex"` AND `handler === "codex"` only.
 * - Never invokes Antigravity or any second LLM provider as fallback.
 * - Starts one fresh Codex thread per task attempt (never reuses prior threads).
 * - Consumes validated P0-09 `StatelessTaskPacket` only (no full repository or history).
 * - Enforces P1-02 exact approved spec revision, canonical Git worktree, lease fencing,
 *   tool allowlists, P0-10 pre-call budget gates, and optional post-execution P0-08 diff guardrails.
 * - Never creates Git commits, never runs Static Check, and never marks Human Review complete.
 */
export class CodexCoreComplexExecutor implements CodexTaskExecutor {
  readonly #config: CodexAdapterConfig;
  readonly #deps: CodexExecutorDependencies;
  readonly #sdkClient: CodexSdkClientAdapter;
  readonly #secretStores: SecretStoreRegistry;

  public constructor(config: CodexAdapterConfig, deps: CodexExecutorDependencies) {
    this.#config = config;
    this.#deps = deps;
    this.#sdkClient = deps.sdkClient ?? new OfficialCodexSdkClient();
    this.#secretStores = config.secretStores ?? new SecretStoreRegistry();
  }

  public async executeTask(input: CodexTaskExecutionInput): Promise<CodexTaskExecutionResult> {
    const startMs = Date.now();
    const startedAtUtc = new Date(startMs).toISOString();
    const { packet } = input;
    const providerName = this.#config.factoryConfig.providers.codex.provider?.trim() || "openai";
    const configuredModel = this.#config.factoryConfig.providers.codex.model?.trim() || "";
    const sandboxMode: CodexApprovedSandboxMode = this.#config.sandboxMode ?? "workspace-write";
    const authMode = this.#config.authMode ?? "api_key";
    const errorSliceMaxBytes =
      this.#config.errorSliceMaxBytes ??
      this.#config.factoryConfig.budgets.errorSliceMaxBytes ??
      8 * 1024;
    const knownSecrets: string[] = [...(input.knownSecrets ?? [])];

    const defaultSessionMeta = (
      overrides: Partial<CodexSessionMetadata> = {}
    ): CodexSessionMetadata => ({
      threadId: null,
      sessionMode: "fresh_stateless_session",
      isolatedCodexHome: authMode === "api_key",
      sessionPersistenceNote: "No Codex thread was started.",
      sandboxMode,
      networkAccessEnabled: false,
      webSearchMode: "disabled",
      ...overrides
    });

    const failBeforeSession = (
      err: CodexAdapterError,
      preCallDecision: PreCallBudgetDecision | null = null
    ): CodexTaskExecutionResult => {
      const finishedMs = Date.now();
      return buildCodexExecutionResult({
        packet,
        provider: providerName,
        model: configuredModel || "<unconfigured>",
        status: err.resultStatus,
        sdkFinalStatus: "not_started",
        startedAtUtc,
        finishedAtUtc: new Date(finishedMs).toISOString(),
        durationMs: finishedMs - startMs,
        session: defaultSessionMeta(),
        summary: err.message,
        structuredOutput: null,
        reportedFileChanges: [],
        activitySummary: createEmptyActivitySummary(),
        diffValidation: null,
        usage: createZeroUsageSummary(preCallDecision),
        errorCode: err.code,
        failureCategory: err.failureCategory,
        diagnostics: err.message,
        handoffRequired: false,
        humanActionRequired: err.code === "CDX_HUMAN_ACTION_REQUIRED",
        knownSecrets,
        errorSliceMaxBytes
      });
    };

    // 1. Pre-flight caller cancellation check.
    if (input.abortSignal?.aborted === true) {
      return failBeforeSession(
        new CodexAdapterError(
          "CDX_CANCELLED",
          "CANCELLED",
          "lease_or_recovery_error",
          "Codex task execution cancelled before start via AbortSignal."
        )
      );
    }

    // 2. Validate packet schema, session mode, routing eligibility, and positive budgets.
    const eligibilityError = this.#validateTaskPacketEligibility(input);
    if (eligibilityError !== null) {
      return failBeforeSession(eligibilityError);
    }

    // 3. Enforce tool allowlist / denylist and block Antigravity cross-provider mounting.
    const toolPolicyError = this.#validateToolAndMcpPolicy(input);
    if (toolPolicyError !== null) {
      return failBeforeSession(toolPolicyError);
    }

    // 4. Validate exact approved immutable spec revision (P1-02).
    const specCheck = await this.#deps.specApprovalVerifier.verifyApprovedSpecRevision({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: packet.approvedSpecRevisionId,
      specRevision: packet.approvedSpecRevision,
      expectedSnapshotHash: packet.approvedSnapshotHash
    });
    if (!specCheck.approved) {
      return failBeforeSession(
        new CodexAdapterError(
          "CDX_SPEC_NOT_APPROVED",
          "BLOCKED",
          "spec_unapproved",
          `Refused Codex execution: ${specCheck.reason}`
        )
      );
    }

    // 5. Validate authorized Git worktree canonical root (never bypass Git repo requirement).
    const worktreeRootCheck = canonicalizeWorktreeRoot(input.worktreePath);
    if (!worktreeRootCheck.ok) {
      return failBeforeSession(
        new CodexAdapterError(
          "CDX_WORKTREE_INVALID",
          "BLOCKED",
          "guardrail_violation",
          `Authorized Git worktree invalid: ${worktreeRootCheck.reason}`
        )
      );
    }
    const canonicalWorktreeRoot = worktreeRootCheck.canonicalRoot;
    if (!existsSync(resolve(canonicalWorktreeRoot, ".git"))) {
      return failBeforeSession(
        new CodexAdapterError(
          "CDX_WORKTREE_INVALID",
          "BLOCKED",
          "guardrail_violation",
          `Worktree "${canonicalWorktreeRoot}" is missing .git metadata; refusing to bypass Codex Git repository requirement.`
        )
      );
    }

    // 6. Verify active worktree lease & fencing token BEFORE starting Codex session.
    const requireLease = this.#config.requireLeaseVerification ?? true;
    if (requireLease) {
      if (this.#deps.leaseVerifier === undefined || input.leaseClaim === undefined) {
        return failBeforeSession(
          new CodexAdapterError(
            "CDX_LEASE_INVALID",
            "BLOCKED",
            "lease_or_recovery_error",
            "Codex task execution requires an active worktree leaseClaim and CodexLeaseVerifier."
          )
        );
      }
      if (
        input.leaseClaim.taskId !== packet.taskId ||
        input.leaseClaim.attemptId !== packet.attemptId
      ) {
        return failBeforeSession(
          new CodexAdapterError(
            "CDX_LEASE_INVALID",
            "BLOCKED",
            "lease_or_recovery_error",
            `Lease claim binding (${input.leaseClaim.taskId}/${input.leaseClaim.attemptId}) does not match task packet (${packet.taskId}/${packet.attemptId}).`
          )
        );
      }
      const preLease = await this.#deps.leaseVerifier.verifyActiveLease({
        claim: input.leaseClaim,
        worktreePath: canonicalWorktreeRoot,
        phase: "pre_execution"
      });
      if (!preLease.valid) {
        return failBeforeSession(
          new CodexAdapterError(
            "CDX_LEASE_INVALID",
            "BLOCKED",
            "lease_or_recovery_error",
            `Pre-execution worktree lease verification failed: ${preLease.reason}`
          )
        );
      }
    }

    // 7. Validate configured Codex model and authentication (never hard-coded).
    if (configuredModel.length === 0) {
      return failBeforeSession(
        new CodexAdapterError(
          "CDX_MODEL_UNCONFIGURED",
          "BLOCKED",
          "provider_auth_error",
          "Codex model is not configured in factoryConfig.providers.codex.model; refusing hard-coded fallback."
        )
      );
    }

    let resolvedApiKey: RedactedSecret | undefined;
    if (authMode === "api_key") {
      const secretRef = this.#config.factoryConfig.providers.codex.apiKeySecretRef;
      if (secretRef === undefined) {
        return failBeforeSession(
          new CodexAdapterError(
            "CDX_AUTH_UNAVAILABLE",
            "BLOCKED",
            "provider_auth_error",
            'Codex authMode="api_key" requires factoryConfig.providers.codex.apiKeySecretRef to be configured.'
          )
        );
      }
      try {
        resolvedApiKey = resolveConfiguredSecret(
          secretRef,
          "providers.codex.apiKeySecretRef",
          "worker_codex",
          this.#secretStores
        );
        knownSecrets.push(resolvedApiKey.expose());
      } catch (error) {
        const detail = error instanceof Error ? error.message : "secret resolution failed";
        return failBeforeSession(
          new CodexAdapterError(
            "CDX_AUTH_UNAVAILABLE",
            "BLOCKED",
            "provider_auth_error",
            `Codex API key secret could not be resolved: ${detail}`
          )
        );
      }
    }

    // 8. Run P0-10 pre-call budget check BEFORE creating a Codex thread.
    const budgetPolicy: AttemptBudgetPolicy = {
      handler: "codex",
      maxTokens: packet.budgetPolicy.maxTokens,
      maxTurns: packet.budgetPolicy.maxTurns,
      maxCompileRetries: packet.budgetPolicy.compileRetries,
      ...(input.budgetPolicyOverride?.taskLifetimeMaxTokens !== undefined
        ? { taskLifetimeMaxTokens: input.budgetPolicyOverride.taskLifetimeMaxTokens }
        : {}),
      ...(input.budgetPolicyOverride?.taskLifetimeMaxTurns !== undefined
        ? { taskLifetimeMaxTurns: input.budgetPolicyOverride.taskLifetimeMaxTurns }
        : {})
    };

    let preCallBudgetDecision: PreCallBudgetDecision;
    try {
      preCallBudgetDecision = evaluatePreCallBudget({
        policy: budgetPolicy,
        accumulated: input.accumulatedCycleUsage,
        ...(input.taskLifetimeUsage !== undefined
          ? { taskLifetimeAccumulated: input.taskLifetimeUsage }
          : {}),
        ...(input.estimatedNextCallTokens !== undefined
          ? { estimatedNextCallTokens: input.estimatedNextCallTokens }
          : {}),
        stateHealthy: true
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "invalid budget policy";
      return failBeforeSession(
        new CodexAdapterError(
          "CDX_BUDGET_EXCEEDED",
          "BLOCKED",
          "budget_exceeded",
          `Invalid Codex budget policy: ${detail}`
        )
      );
    }

    if (!preCallBudgetDecision.allowed) {
      return failBeforeSession(
        new CodexAdapterError(
          "CDX_BUDGET_EXCEEDED",
          "BLOCKED",
          "budget_exceeded",
          preCallBudgetDecision.reason
        ),
        preCallBudgetDecision
      );
    }

    // 9. Build bounded scoped prompt from P0-09 StatelessTaskPacket.
    let builtPrompt;
    try {
      builtPrompt = buildCodexTaskPrompt({
        featureId: input.featureId,
        packet,
        ...(this.#config.maxPromptBytes !== undefined
          ? { maxPromptBytes: this.#config.maxPromptBytes }
          : {}),
        knownSecrets
      });
    } catch (error) {
      return failBeforeSession(
        classifyCodexSdkError(error, { knownSecrets, maxDiagnosticBytes: errorSliceMaxBytes }),
        preCallBudgetDecision
      );
    }

    // 10. Start one fresh Codex thread/session and execute bounded turns.
    const approvedMcpServers = this.#config.approvedMcpServers ?? {};
    const approvedMcpNames = new Set(
      Object.keys(approvedMcpServers).map((k) => k.trim().toLowerCase())
    );
    const timeoutMs =
      input.timeoutMs ?? this.#config.defaultTimeoutMs ?? DEFAULT_CODEX_TIMEOUT_MS;
    const signalControl = combineTurnSignals(input.abortSignal, timeoutMs);

    let sessionHandle: CodexSdkSessionHandle | null = null;
    let threadId: string | null = null;
    let turnsExecuted = 0;
    const turnUsages: NormalizedCodexTurnUsage[] = [];
    let runningCycleUsage = input.accumulatedCycleUsage;
    let runningLifetimeUsage = input.taskLifetimeUsage;
    let postRunBudgetDecision: PreCallBudgetDecision | null = null;

    const allEvents: CodexNormalizedEvent[] = [];
    let totalEvents = 0;
    let droppedEvents = 0;
    let commandExecutions = 0;
    let fileChangeItems = 0;
    let mcpToolCalls = 0;
    let unknownEvents = 0;
    const allReportedChanges: CodexReportedFileChange[] = [];
    const allToolFailures: string[] = [];
    const allPolicyAlerts: string[] = [];
    let finalAgentMessage = "";
    let sdkFinalStatus: CodexTaskExecutionResult["sdkFinalStatus"] = "not_started";
    let executionError: CodexAdapterError | null = null;

    const turnPrompts: string[] = [
      builtPrompt.fullPrompt,
      ...(input.continuationPrompts ?? []).filter((p) => p.trim().length > 0)
    ];

    try {
      sessionHandle = await this.#sdkClient.startFreshSession({
        model: configuredModel,
        workingDirectory: canonicalWorktreeRoot,
        sandboxMode,
        authMode,
        ...(resolvedApiKey !== undefined ? { apiKey: resolvedApiKey.expose() } : {}),
        ...(this.#config.factoryConfig.providers.codex.endpoint !== undefined
          ? { baseUrl: this.#config.factoryConfig.providers.codex.endpoint }
          : {}),
        ...(this.#config.codexPathOverride !== undefined
          ? { codexPathOverride: this.#config.codexPathOverride }
          : {}),
        ...(this.#config.modelReasoningEffort !== undefined
          ? { modelReasoningEffort: this.#config.modelReasoningEffort }
          : {}),
        approvedMcpServers,
        ...(this.#config.baseEnv !== undefined ? { baseEnv: this.#config.baseEnv } : {}),
        preserveIsolatedCodexHome: this.#config.preserveIsolatedCodexHome === true
      });

      for (let turnIdx = 0; turnIdx < turnPrompts.length; turnIdx += 1) {
        if (turnIdx > 0) {
          // Enforce P0-10 stop-before-next-call budget gate before any intra-attempt continuation turn.
          const nextDecision = evaluatePreCallBudget({
            policy: budgetPolicy,
            accumulated: runningCycleUsage,
            ...(runningLifetimeUsage !== undefined
              ? { taskLifetimeAccumulated: runningLifetimeUsage }
              : {}),
            stateHealthy: true
          });
          postRunBudgetDecision = nextDecision;
          if (!nextDecision.allowed) {
            executionError = new CodexAdapterError(
              "CDX_BUDGET_EXCEEDED",
              "BLOCKED",
              "budget_exceeded",
              `Stopped before continuation turn #${turnIdx + 1}: ${nextDecision.reason}`
            );
            break;
          }
        }

        if (signalControl.signal.aborted) {
          sdkFinalStatus = signalControl.wasTimedOut() ? "timed_out" : "aborted";
          executionError = classifyCodexSdkError(signalControl.signal.reason, {
            callerAborted: signalControl.wasCallerAborted(),
            timedOut: signalControl.wasTimedOut(),
            knownSecrets,
            maxDiagnosticBytes: errorSliceMaxBytes
          });
          break;
        }

        turnsExecuted += 1;
        const stream = await sessionHandle.runStreamedTurn({
          prompt: turnPrompts[turnIdx]!,
          outputSchema: CODEX_STRUCTURED_OUTPUT_SCHEMA,
          signal: signalControl.signal
        });

        const consumed = await consumeCodexTurnStream({
          events: stream,
          approvedMcpServerNames: approvedMcpNames,
          knownSecrets,
          ...(this.#config.maxRetainedEvents !== undefined
            ? { maxRetainedEvents: this.#config.maxRetainedEvents }
            : {}),
          ...(input.onEvent !== undefined ? { onEvent: input.onEvent } : {})
        });

        if (consumed.threadId !== null) {
          threadId = consumed.threadId;
        } else if (sessionHandle.getThreadId() !== null) {
          threadId = sessionHandle.getThreadId();
        }

        totalEvents += consumed.activity.totalEvents;
        droppedEvents += consumed.activity.droppedEvents;
        commandExecutions += consumed.activity.commandExecutions;
        fileChangeItems += consumed.activity.fileChangeItems;
        mcpToolCalls += consumed.activity.mcpToolCalls;
        unknownEvents += consumed.activity.unknownEvents;
        const maxKeep = this.#config.maxRetainedEvents ?? 100;
        for (const ev of consumed.activity.events) {
          if (allEvents.length < maxKeep) {
            allEvents.push(ev);
          } else {
            droppedEvents += 1;
          }
        }
        allReportedChanges.push(...consumed.reportedFileChanges);
        allToolFailures.push(...consumed.toolExecutionFailures);
        allPolicyAlerts.push(...consumed.policyAlerts);

        if (consumed.finalAgentMessage.length > 0) {
          finalAgentMessage = consumed.finalAgentMessage;
        }

        if (consumed.turnUsage !== null) {
          turnUsages.push(consumed.turnUsage);
          runningCycleUsage = addCodexTurnUsageToAccumulated(
            runningCycleUsage,
            consumed.turnUsage
          );
          if (runningLifetimeUsage !== undefined) {
            runningLifetimeUsage = addCodexTurnUsageToAccumulated(
              runningLifetimeUsage,
              consumed.turnUsage
            );
          }
        }

        if (consumed.streamErrorMessage !== null) {
          sdkFinalStatus = "stream_error";
          executionError = new CodexAdapterError(
            "CDX_STREAM_ERROR",
            "FAILED",
            "unknown_fatal",
            `Codex stream emitted fatal error: ${consumed.streamErrorMessage}`,
            { details: { taskId: packet.taskId, attemptId: packet.attemptId, threadId } }
          );
          break;
        }

        if (consumed.turnFailedMessage !== null) {
          sdkFinalStatus = "turn_failed";
          executionError = classifyCodexSdkError(new Error(consumed.turnFailedMessage), {
            callerAborted: signalControl.wasCallerAborted(),
            timedOut: signalControl.wasTimedOut(),
            knownSecrets,
            maxDiagnosticBytes: errorSliceMaxBytes,
            details: { taskId: packet.taskId, attemptId: packet.attemptId, threadId }
          });
          break;
        }

        if (!consumed.turnCompleted) {
          sdkFinalStatus = "stream_error";
          executionError = new CodexAdapterError(
            "CDX_INCOMPLETE_RESPONSE",
            "FAILED",
            "unknown_fatal",
            "Codex event stream ended without a terminal turn.completed event; refusing to infer success.",
            { details: { taskId: packet.taskId, attemptId: packet.attemptId, threadId } }
          );
          break;
        }

        sdkFinalStatus = "turn_completed";
      }
    } catch (error) {
      sdkFinalStatus = signalControl.wasTimedOut()
        ? "timed_out"
        : signalControl.wasCallerAborted()
          ? "aborted"
          : "stream_error";
      executionError = classifyCodexSdkError(error, {
        callerAborted: signalControl.wasCallerAborted(),
        timedOut: signalControl.wasTimedOut(),
        knownSecrets,
        maxDiagnosticBytes: errorSliceMaxBytes,
        details: { taskId: packet.taskId, attemptId: packet.attemptId, threadId }
      });
    } finally {
      signalControl.cleanup();
      if (sessionHandle !== null) {
        if (threadId === null) {
          threadId = sessionHandle.getThreadId();
        }
        await sessionHandle.dispose();
      }
    }

    const finishedMs = Date.now();
    const durationMs = finishedMs - startMs;
    const aggregatedUsage = aggregateCodexAttemptUsage({
      turnUsages,
      turnsExecuted,
      durationMs
    });

    if (postRunBudgetDecision === null && turnsExecuted > 0) {
      try {
        postRunBudgetDecision = evaluatePreCallBudget({
          policy: budgetPolicy,
          accumulated: runningCycleUsage,
          ...(runningLifetimeUsage !== undefined
            ? { taskLifetimeAccumulated: runningLifetimeUsage }
            : {}),
          stateHealthy: true
        });
      } catch {
        postRunBudgetDecision = null;
      }
    }

    const sessionMeta: CodexSessionMetadata = defaultSessionMeta({
      threadId,
      isolatedCodexHome: sessionHandle?.isolatedCodexHome ?? authMode === "api_key",
      sessionPersistenceNote:
        sessionHandle?.sessionPersistenceNote ?? "Codex session failed before initialization."
    });

    const activitySummary = {
      totalEvents,
      retainedEvents: allEvents.length,
      droppedEvents,
      commandExecutions,
      fileChangeItems,
      mcpToolCalls,
      unknownEvents,
      events: allEvents
    };

    const usageSummary = {
      turnsExecuted,
      metrics: aggregatedUsage.metrics,
      providerReportedDetails: aggregatedUsage.providerReportedDetails,
      preCallBudgetDecision,
      postRunBudgetDecision,
      providerUsageCapNuance: PROVIDER_USAGE_CAP_NUANCE
    };

    // 11. Post-execution lease fencing re-verification.
    if (
      executionError === null &&
      requireLease &&
      this.#deps.leaseVerifier !== undefined &&
      input.leaseClaim !== undefined
    ) {
      const postLease = await this.#deps.leaseVerifier.verifyActiveLease({
        claim: input.leaseClaim,
        worktreePath: canonicalWorktreeRoot,
        phase: "post_execution"
      });
      if (!postLease.valid) {
        executionError = new CodexAdapterError(
          "CDX_LEASE_INVALID",
          "BLOCKED",
          "lease_or_recovery_error",
          `Worktree lease/fencing lost during Codex execution: ${postLease.reason}`
        );
      }
    }

    // 12. Optional authoritative post-execution P0-08 diff guardrail validation.
    let diffValidation: GuardrailEvaluationResult | null = null;
    if (this.#deps.diffGuardrails !== undefined) {
      try {
        diffValidation = await this.#deps.diffGuardrails.evaluateWorktreeChanges({
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: packet.approvedSpecRevisionId,
          taskId: packet.taskId,
          taskKey: packet.taskKey,
          attemptId: packet.attemptId,
          worktreePath: canonicalWorktreeRoot,
          taskScope: packet.allowedPaths,
          actor: input.actor,
          persistAuditEvidence: true
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : "diff validation error";
        if (executionError === null) {
          executionError = new CodexAdapterError(
            "CDX_DIFF_GUARDRAIL_VIOLATION",
            "FAILED",
            "guardrail_violation",
            `Post-execution P0-08 diff guardrail check failed: ${detail}`
          );
        }
      }
    }

    const structuredOutput = parseCodexStructuredOutput(finalAgentMessage);

    // 13. Determine final truthful status (never infer success if guardrails or policy alerts failed).
    let finalStatus: CodexExecutionStatus;
    let finalErrorCode: CodexAdapterErrorCode | null = null;
    let finalFailureCategory = executionError?.failureCategory ?? null;
    let finalSummary: string;
    let diagnosticsParts: string[] = [];
    let handoffRequired = structuredOutput?.handoffRequired ?? false;
    let humanActionRequired = structuredOutput?.humanActionRequired ?? false;

    if (allPolicyAlerts.length > 0) {
      diagnosticsParts.push(...allPolicyAlerts);
    }
    if (allToolFailures.length > 0) {
      diagnosticsParts.push(...allToolFailures);
    }

    if (executionError !== null) {
      finalStatus = executionError.resultStatus;
      finalErrorCode = executionError.code;
      finalSummary = executionError.message;
      diagnosticsParts.unshift(executionError.message);
    } else if (diffValidation !== null && !diffValidation.allowed) {
      finalStatus = "FAILED";
      finalErrorCode = "CDX_DIFF_GUARDRAIL_VIOLATION";
      finalFailureCategory = "guardrail_violation";
      finalSummary = `Codex execution rejected by P0-08 ScopeDiffGuardrails: ${diffValidation.evidence.summary}`;
      diagnosticsParts.unshift(
        ...diffValidation.violations.map((v) => `${v.code} (${v.path || "policy"}): ${v.message}`)
      );
    } else if (allPolicyAlerts.length > 0) {
      finalStatus = "FAILED";
      finalErrorCode = "CDX_UNSAFE_PERMISSIONS";
      finalFailureCategory = "guardrail_violation";
      finalSummary = `Codex execution triggered security/policy alert: ${allPolicyAlerts[0]!}`;
    } else if (structuredOutput?.status === "blocked" || structuredOutput?.humanActionRequired) {
      finalStatus = "ACTION_REQUIRED";
      finalErrorCode = "CDX_HUMAN_ACTION_REQUIRED";
      finalFailureCategory = null;
      humanActionRequired = true;
      finalSummary =
        structuredOutput.summary ||
        structuredOutput.blockers[0] ||
        "Codex reported that human input or architectural decision is required.";
      if (structuredOutput.blockers.length > 0) {
        diagnosticsParts.push(...structuredOutput.blockers);
      }
    } else {
      finalStatus = "COMPLETED";
      finalSummary =
        structuredOutput?.summary ||
        (finalAgentMessage.length > 0
          ? finalAgentMessage.slice(0, 500)
          : `Codex completed ${turnsExecuted} turn(s); downstream Static Check and Human Review remain required.`);
    }

    return buildCodexExecutionResult({
      packet,
      provider: providerName,
      model: configuredModel,
      status: finalStatus,
      sdkFinalStatus,
      startedAtUtc,
      finishedAtUtc: new Date(finishedMs).toISOString(),
      durationMs,
      session: sessionMeta,
      summary: finalSummary,
      structuredOutput,
      reportedFileChanges: allReportedChanges,
      activitySummary,
      diffValidation,
      usage: usageSummary,
      errorCode: finalErrorCode,
      failureCategory: finalFailureCategory,
      diagnostics: diagnosticsParts.length > 0 ? diagnosticsParts.join("\n") : null,
      handoffRequired,
      humanActionRequired,
      knownSecrets,
      errorSliceMaxBytes
    });
  }

  #validateTaskPacketEligibility(input: CodexTaskExecutionInput): CodexAdapterError | null {
    const { packet } = input;
    const invalidFields: string[] = [];

    if (packet.packetSchemaVersion !== TASK_PACKET_SCHEMA_VERSION) {
      invalidFields.push("packetSchemaVersion");
    }
    if (packet.sessionMode !== "fresh_stateless_session") {
      invalidFields.push("sessionMode");
    }
    if (packet.taskId.trim().length === 0) invalidFields.push("taskId");
    if (packet.taskKey.trim().length === 0) invalidFields.push("taskKey");
    if (packet.attemptId.trim().length === 0) invalidFields.push("attemptId");
    if (packet.approvedSpecRevisionId.trim().length === 0) {
      invalidFields.push("approvedSpecRevisionId");
    }
    if (packet.approvedSpecRevision.trim().length === 0) {
      invalidFields.push("approvedSpecRevision");
    }
    if (!SHA256_HEX_PATTERN.test(packet.approvedSnapshotHash)) {
      invalidFields.push("approvedSnapshotHash");
    }
    if (packet.objective.trim().length === 0) invalidFields.push("objective");
    if (packet.allowedPaths.length === 0) invalidFields.push("allowedPaths");
    if (input.projectId.trim().length === 0) invalidFields.push("projectId");
    if (input.featureRecordId.trim().length === 0) invalidFields.push("featureRecordId");
    if (input.featureId.trim().length === 0) invalidFields.push("featureId");

    if (invalidFields.length > 0) {
      return new CodexAdapterError(
        "CDX_INVALID_TASK_PACKET",
        "BLOCKED",
        "guardrail_violation",
        `Invalid StatelessTaskPacket fields: ${invalidFields.join(", ")}.`,
        { details: { taskId: packet.taskId, attemptId: packet.attemptId, invalidFields } }
      );
    }

    // Strict routing invariant (ADR-06): core_complex + codex ONLY.
    if (packet.handler !== "codex" || packet.complexity !== "core_complex") {
      return new CodexAdapterError(
        "CDX_INELIGIBLE_TASK_ROUTING",
        "BLOCKED",
        "guardrail_violation",
        `Codex adapter accepts ONLY handler="codex" and complexity="core_complex" (received handler="${packet.handler}", complexity="${packet.complexity}").`,
        { details: { taskId: packet.taskId, attemptId: packet.attemptId } }
      );
    }

    if (
      !Number.isInteger(packet.budgetPolicy.maxTokens) ||
      packet.budgetPolicy.maxTokens <= 0 ||
      !Number.isInteger(packet.budgetPolicy.maxTurns) ||
      packet.budgetPolicy.maxTurns <= 0
    ) {
      return new CodexAdapterError(
        "CDX_BUDGET_EXCEEDED",
        "BLOCKED",
        "budget_exceeded",
        `Codex task packet requires positive integer maxTokens and maxTurns (received maxTokens=${String(packet.budgetPolicy.maxTokens)}, maxTurns=${String(packet.budgetPolicy.maxTurns)}); refusing default positive budgets.`
      );
    }

    return null;
  }

  #validateToolAndMcpPolicy(input: CodexTaskExecutionInput): CodexAdapterError | null {
    const deniedTools = new Set(
      this.#config.factoryConfig.toolAllowlists.deniedTools.map((t) => t.trim().toLowerCase())
    );
    const configuredCodexTools = new Set(
      this.#config.factoryConfig.toolAllowlists.codex.map((t) => t.trim().toLowerCase())
    );

    for (const tool of input.packet.toolAllowlist) {
      const normalized = tool.trim().toLowerCase();
      if (FORBIDDEN_ANTIGRAVITY_TOOL_PATTERN.test(normalized)) {
        return new CodexAdapterError(
          "CDX_UNSAFE_PERMISSIONS",
          "BLOCKED",
          "guardrail_violation",
          `Refused tool "${tool}" on Codex task: Antigravity tools must never be granted to a Codex core_complex session.`
        );
      }
      if (deniedTools.has(normalized)) {
        return new CodexAdapterError(
          "CDX_UNSAFE_PERMISSIONS",
          "BLOCKED",
          "guardrail_violation",
          `Task packet requested denied tool "${tool}".`
        );
      }
      if (configuredCodexTools.size > 0 && !configuredCodexTools.has(normalized)) {
        return new CodexAdapterError(
          "CDX_UNSAFE_PERMISSIONS",
          "BLOCKED",
          "guardrail_violation",
          `Task packet tool "${tool}" is outside factoryConfig.toolAllowlists.codex.`
        );
      }
    }

    for (const serverName of Object.keys(this.#config.approvedMcpServers ?? {})) {
      if (FORBIDDEN_ANTIGRAVITY_TOOL_PATTERN.test(serverName)) {
        return new CodexAdapterError(
          "CDX_UNSAFE_PERMISSIONS",
          "BLOCKED",
          "guardrail_violation",
          `Refused approvedMcpServers entry "${serverName}": Antigravity MCP server cannot be mounted into Codex tasks.`
        );
      }
    }

    return null;
  }
}
