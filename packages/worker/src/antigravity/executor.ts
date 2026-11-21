import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  canonicalizeWorktreeRoot,
  evaluatePreCallBudget,
  normalizeForFsCompare,
  resolveConfiguredSecret,
  SecretStoreRegistry,
  type AttemptBudgetPolicy,
  type GuardrailEvaluationResult,
  type PreCallBudgetDecision,
  type RedactedSecret
} from "@game-factory/core";
import {
  inspectAntigravityBridgeCapabilities,
  inspectConnectedAntigravitySession
} from "./capability-inspector.js";
import {
  AntigravityAdapterError,
  classifyAntigravityMcpError
} from "./errors.js";
import { OfficialAntigravityMcpClientFactory } from "./mcp-client.js";
import {
  validateAntigravityTaskPreconditions,
  validateProposedAntigravityDiff
} from "./policy.js";
import { buildAntigravityTaskPrompt } from "./prompt-builder.js";
import {
  buildAntigravityExecutionResult,
  buildAntigravityUsageSummary,
  parseAntigravityToolResult
} from "./result-adapter.js";
import {
  ANTIGRAVITY_PRIMARY_TOOL_NAME,
  DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY,
  type AntigravityAdapterConfig,
  type AntigravityCapabilityReport,
  type AntigravityExecutorDependencies,
  type AntigravityMcpClientFactory,
  type AntigravityMcpSessionHandle,
  type AntigravitySmallTaskPolicy,
  type AntigravityTaskExecutionInput,
  type AntigravityTaskExecutionResult,
  type AntigravityTaskExecutor
} from "./types.js";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_TOOL_TIMEOUT_MS = 150_000;

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Direct Antigravity MCP adapter for `small_local` tasks (FCT-P1-06).
 *
 * Architectural invariants:
 * - Strictly handles `complexity === "small_local"` AND `handler === "antigravity"` only.
 * - Connects directly to the Antigravity MCP Bridge via `@modelcontextprotocol/sdk`
 *   (NEVER launches a Codex session or falls back to Codex).
 * - Enforces approved spec revision, canonical Git worktree, `AGY_BRIDGE_ROOT` binding,
 *   worktree lease/fencing, 50 KiB read limit, 5-changed-logic-line & single-file edit limits,
 *   ADR-08 Unity YAML prohibitions, P0-10 pre-call budget checks, and post-execution P0-08
 *   `ScopeDiffGuardrails`.
 * - Never auto-retries uncertain mutating writes; never creates Git commits or completes
 *   Static Check / Human Review.
 */
export class AntigravitySmallLocalExecutor implements AntigravityTaskExecutor {
  readonly #config: AntigravityAdapterConfig;
  readonly #deps: AntigravityExecutorDependencies;
  readonly #mcpFactory: AntigravityMcpClientFactory;
  readonly #secretStores: SecretStoreRegistry;
  readonly #policy: AntigravitySmallTaskPolicy;

  public constructor(
    config: AntigravityAdapterConfig,
    deps: AntigravityExecutorDependencies
  ) {
    this.#config = config;
    this.#deps = deps;
    this.#mcpFactory = deps.mcpClientFactory ?? new OfficialAntigravityMcpClientFactory();
    this.#secretStores = config.secretStores ?? new SecretStoreRegistry();
    this.#policy = {
      ...DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY,
      ...(config.policy ?? {})
    };
  }

  public async inspectCapabilities(options?: {
    readonly worktreePath?: string;
    readonly timeoutMs?: number;
    readonly abortSignal?: AbortSignal;
  }): Promise<AntigravityCapabilityReport> {
    const knownSecrets: string[] = [];
    let authToken: string | undefined;

    const authRef = this.#config.factoryConfig.providers.antigravity.authTokenSecretRef;
    if (authRef !== undefined) {
      try {
        const resolved = resolveConfiguredSecret(
          authRef,
          "providers.antigravity.authTokenSecretRef",
          "worker_antigravity",
          this.#secretStores
        );
        authToken = resolved.expose();
        knownSecrets.push(authToken);
      } catch {
        // Capability inspection still reports cleanly; execution fails closed on unresolved auth.
      }
    }

    return inspectAntigravityBridgeCapabilities({
      ...(this.#config.stdio !== undefined ? { stdio: this.#config.stdio } : {}),
      ...(options?.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
      policy: this.#policy,
      ...(authToken !== undefined ? { authToken } : {}),
      timeoutMs: options?.timeoutMs ?? this.#config.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
      ...(options?.abortSignal !== undefined ? { signal: options.abortSignal } : {}),
      knownSecrets,
      clientFactory: this.#mcpFactory
    });
  }

  public async executeTask(
    input: AntigravityTaskExecutionInput
  ): Promise<AntigravityTaskExecutionResult> {
    const startMs = Date.now();
    const startedAtUtc = new Date(startMs).toISOString();
    const applyRequested = input.apply === true;
    const errorSliceMaxBytes =
      this.#config.errorSliceMaxBytes ??
      this.#config.factoryConfig.budgets.errorSliceMaxBytes ??
      8 * 1024;
    const knownSecrets: string[] = [...(input.knownSecrets ?? [])];

    const failEarly = (params: {
      readonly err: AntigravityAdapterError;
      readonly preCallBudgetDecision?: PreCallBudgetDecision | null;
      readonly capabilityReport?: AntigravityCapabilityReport | null;
      readonly leaseVerified?: boolean;
    }): AntigravityTaskExecutionResult => {
      const finishedMs = Date.now();
      return buildAntigravityExecutionResult({
        projectId: input.projectId,
        featureId: input.featureId,
        packet: input.packet,
        mcpServerInfo: params.capabilityReport?.serverInfo ?? { name: null, version: null },
        toolName: ANTIGRAVITY_PRIMARY_TOOL_NAME,
        writeToolName: null,
        status: params.err.resultStatus,
        operation: input.operation,
        editKind: input.editKind ?? null,
        applyRequested,
        applied: false,
        uncertainWriteState: params.err.uncertainWriteState,
        requestedFiles: input.targetFiles,
        changedFiles: [],
        proposedDiff: null,
        readSummary: null,
        summary: params.err.message,
        errorCode: params.err.code,
        failureCategory: params.err.failureCategory,
        diagnostics: params.err.message,
        usage: buildAntigravityUsageSummary({
          mcpCallCount: 0,
          modelInvoked: false,
          durationMs: finishedMs - startMs,
          modelUsed: null,
          modelsAttempted: [],
          bridgeFallbacks: [],
          cacheHit: null,
          preCallBudgetDecision: params.preCallBudgetDecision ?? null
        }),
        capabilityReport: params.capabilityReport ?? null,
        leaseVerified: params.leaseVerified ?? false,
        diffValidation: null,
        startedAtUtc,
        finishedAtUtc: new Date(finishedMs).toISOString(),
        durationMs: finishedMs - startMs,
        humanActionRequired: params.err.uncertainWriteState,
        knownSecrets,
        errorSliceMaxBytes
      });
    };

    // 1. Pre-flight caller cancellation check.
    if (input.abortSignal?.aborted === true) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_CANCELLED",
          "CANCELLED",
          "lease_or_recovery_error",
          "Antigravity task execution cancelled before start via AbortSignal."
        )
      });
    }

    // 2. Validate transport configuration (stdio bridge required for FCT-P1-06 bridge.py).
    const transport = this.#config.factoryConfig.providers.antigravity.bridgeTransport ?? "stdio";
    if (transport !== "stdio" || this.#config.stdio === undefined) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_CONFIG_INVALID",
          "BLOCKED",
          "provider_auth_error",
          `Antigravity MCP adapter requires configured stdio bridge settings (configured transport="${transport}").`
        )
      });
    }

    // 3. Validate authorized canonical Git worktree root and AGY_BRIDGE_ROOT alignment.
    const worktreeRootCheck = canonicalizeWorktreeRoot(input.worktreePath);
    if (!worktreeRootCheck.ok) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_WORKTREE_INVALID",
          "BLOCKED",
          "guardrail_violation",
          `Authorized worktree invalid: ${worktreeRootCheck.reason}`
        )
      });
    }
    const canonicalWorktreeRoot = worktreeRootCheck.canonicalRoot;
    if (!existsSync(resolve(canonicalWorktreeRoot, ".git"))) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_WORKTREE_INVALID",
          "BLOCKED",
          "guardrail_violation",
          `Worktree "${canonicalWorktreeRoot}" is missing .git metadata.`
        )
      });
    }

    if (
      this.#config.stdio.bridgeRoot !== undefined &&
      this.#config.stdio.bridgeRoot.trim().length > 0
    ) {
      const configuredRootCheck = canonicalizeWorktreeRoot(this.#config.stdio.bridgeRoot);
      if (
        !configuredRootCheck.ok ||
        normalizeForFsCompare(configuredRootCheck.canonicalRoot) !==
          normalizeForFsCompare(canonicalWorktreeRoot)
      ) {
        return failEarly({
          err: new AntigravityAdapterError(
            "AGY_BRIDGE_ROOT_MISMATCH",
            "BLOCKED",
            "guardrail_violation",
            `Configured AGY_BRIDGE_ROOT ("${this.#config.stdio.bridgeRoot}") does not match authorized task worktree ("${canonicalWorktreeRoot}"). Refusing to execute against a different repository or mutate global config.`
          )
        });
      }
    }

    // 4. Validate small_local routing, packet integrity, tool policy, file scope, symlinks, and 50 KiB limit.
    let validatedPreconditions;
    try {
      validatedPreconditions = validateAntigravityTaskPreconditions({
        taskInput: input,
        factoryConfig: this.#config.factoryConfig,
        canonicalWorktreeRoot,
        policy: this.#policy
      });
    } catch (error) {
      return failEarly({
        err: classifyAntigravityMcpError(error, { knownSecrets, maxDiagnosticBytes: errorSliceMaxBytes })
      });
    }
    const { targetFile, editKind } = validatedPreconditions;

    // 5. Verify exact approved immutable spec revision (P1-02).
    const specCheck = await this.#deps.specApprovalVerifier.verifyApprovedSpecRevision({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.packet.approvedSpecRevisionId,
      specRevision: input.packet.approvedSpecRevision,
      expectedSnapshotHash: input.packet.approvedSnapshotHash
    });
    if (!specCheck.approved) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_SPEC_NOT_APPROVED",
          "BLOCKED",
          "spec_unapproved",
          `Refused Antigravity execution: ${specCheck.reason}`
        )
      });
    }

    // 6. Verify worktree lease & fencing token BEFORE connecting/invoking MCP.
    const requireLease = this.#config.requireLeaseVerification ?? true;
    let leaseVerified = !requireLease;
    if (requireLease) {
      if (this.#deps.leaseVerifier === undefined || input.leaseClaim === undefined) {
        return failEarly({
          err: new AntigravityAdapterError(
            "AGY_LEASE_INVALID",
            "BLOCKED",
            "lease_or_recovery_error",
            "Antigravity task execution requires an active worktree leaseClaim and AntigravityLeaseVerifier."
          )
        });
      }
      if (
        input.leaseClaim.taskId !== input.packet.taskId ||
        input.leaseClaim.attemptId !== input.packet.attemptId
      ) {
        return failEarly({
          err: new AntigravityAdapterError(
            "AGY_LEASE_INVALID",
            "BLOCKED",
            "lease_or_recovery_error",
            `Lease claim binding (${input.leaseClaim.taskId}/${input.leaseClaim.attemptId}) does not match task packet (${input.packet.taskId}/${input.packet.attemptId}).`
          )
        });
      }
      const preLease = await this.#deps.leaseVerifier.verifyActiveLease({
        claim: input.leaseClaim,
        worktreePath: canonicalWorktreeRoot,
        phase: "pre_execution"
      });
      if (!preLease.valid) {
        return failEarly({
          err: new AntigravityAdapterError(
            "AGY_LEASE_INVALID",
            "BLOCKED",
            "lease_or_recovery_error",
            `Pre-execution worktree lease verification failed: ${preLease.reason}`
          )
        });
      }
      leaseVerified = true;
    }

    // 7. Enforce hard provider-side token cap policy (fail closed if required by task).
    if (input.requireHardProviderTokenCap === true) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_HARD_TOKEN_CAP_UNSUPPORTED",
          "BLOCKED",
          "budget_exceeded",
          "Task requires a provider-enforced hard token limit, which Antigravity MCP bridge.py v3 cannot enforce or report."
        ),
        leaseVerified
      });
    }

    // 8. Run P0-10 pre-call budget check BEFORE invoking the MCP bridge.
    const budgetPolicy: AttemptBudgetPolicy = {
      handler: "antigravity",
      maxTokens: input.packet.budgetPolicy.maxTokens,
      maxTurns: input.packet.budgetPolicy.maxTurns,
      maxCompileRetries: input.packet.budgetPolicy.compileRetries,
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
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_BUDGET_EXCEEDED",
          "BLOCKED",
          "budget_exceeded",
          `Invalid Antigravity budget policy: ${detail}`
        ),
        leaseVerified
      });
    }

    if (!preCallBudgetDecision.allowed) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_BUDGET_EXCEEDED",
          "BLOCKED",
          "budget_exceeded",
          preCallBudgetDecision.reason
        ),
        preCallBudgetDecision,
        leaseVerified
      });
    }

    // 9. Verify model priority is configured (never hard-code model IDs).
    const configuredPriority =
      this.#config.stdio.modelPriority !== undefined && this.#config.stdio.modelPriority.length > 0
        ? this.#config.stdio.modelPriority
        : (this.#config.stdio.baseEnv?.["AGY_MODEL_PRIORITY"] ??
            process.env["AGY_MODEL_PRIORITY"] ??
            this.#config.factoryConfig.providers.antigravity.model ??
            "")
            .split(",")
            .map((m) => m.trim())
            .filter((m) => m.length > 0);

    if (configuredPriority.length === 0) {
      return failEarly({
        err: new AntigravityAdapterError(
          "AGY_MODEL_UNCONFIGURED",
          "BLOCKED",
          "provider_auth_error",
          "No Antigravity model priority is configured (set stdio.modelPriority, AGY_MODEL_PRIORITY, or providers.antigravity.model)."
        ),
        preCallBudgetDecision,
        leaseVerified
      });
    }

    // 10. Resolve optional bridge auth token via P0-02 SecretStoreRegistry (fail closed if configured & missing).
    let resolvedAuthSecret: RedactedSecret | undefined;
    const authRef = this.#config.factoryConfig.providers.antigravity.authTokenSecretRef;
    if (authRef !== undefined) {
      try {
        resolvedAuthSecret = resolveConfiguredSecret(
          authRef,
          "providers.antigravity.authTokenSecretRef",
          "worker_antigravity",
          this.#secretStores
        );
        knownSecrets.push(resolvedAuthSecret.expose());
      } catch (error) {
        const detail = error instanceof Error ? error.message : "auth secret unavailable";
        return failEarly({
          err: new AntigravityAdapterError(
            "AGY_BRIDGE_UNAVAILABLE",
            "BLOCKED",
            "provider_auth_error",
            `Configured Antigravity authTokenSecretRef could not be resolved: ${detail}`
          ),
          preCallBudgetDecision,
          leaseVerified
        });
      }
    }

    // 11. Build concise scoped task prompt bounded to bridge.py's 1500-char limit.
    const builtPrompt = buildAntigravityTaskPrompt({
      packet: input.packet,
      operation: input.operation,
      editKind,
      targetFile: targetFile.normalizedPath,
      maxTaskChars: this.#policy.maxTaskChars,
      knownSecrets
    });

    // 12. Connect adapter-owned stdio MCP bridge, perform real handshake + schema check, and invoke tool.
    const handshakeTimeoutMs =
      this.#config.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const toolTimeoutMs =
      input.timeoutMs ?? this.#config.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

    const effectiveStdio = {
      ...this.#config.stdio,
      modelPriority: configuredPriority
    };

    let session: AntigravityMcpSessionHandle | null = null;
    let capabilityReport: AntigravityCapabilityReport | null = null;
    let mcpCallCount = 0;
    let modelInvoked = false;
    let modelUsed: string | null = null;
    let modelsAttempted: readonly string[] = [];
    let bridgeFallbacks: readonly { readonly model: string; readonly reason: string }[] = [];
    let cacheHit: boolean | null = null;
    let proposedDiff: string | null = null;
    let readSummary: string | null = null;
    let applied = false;
    let writeToolName: string | null = null;
    let changedFiles: string[] = [];
    let uncertainWriteState = false;
    let executionError: AntigravityAdapterError | null = null;

    try {
      session = await this.#mcpFactory.connectStdio({
        stdio: effectiveStdio,
        effectiveBridgeRoot: canonicalWorktreeRoot,
        cwd: canonicalWorktreeRoot,
        ...(resolvedAuthSecret !== undefined ? { authToken: resolvedAuthSecret.expose() } : {}),
        timeoutMs: handshakeTimeoutMs,
        ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {}),
        knownSecrets
      });

      capabilityReport = await inspectConnectedAntigravitySession({
        session,
        command: effectiveStdio.executable,
        argCount: effectiveStdio.args.length,
        policy: this.#policy,
        modelMaxRetries: effectiveStdio.modelMaxRetries ?? 0,
        timeoutMs: handshakeTimeoutMs,
        ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {})
      });

      if (capabilityReport.connectivityStatus !== "PASS") {
        executionError = new AntigravityAdapterError(
          capabilityReport.errorCode ?? "AGY_HANDSHAKE_FAILED",
          capabilityReport.connectivityStatus === "FAIL" ? "FAILED" : "BLOCKED",
          "provider_auth_error",
          capabilityReport.blockers[0] ?? "Antigravity MCP capability check did not pass."
        );
      } else if (
        input.operation === "edit" &&
        applyRequested &&
        !capabilityReport.writeToolsAvailable.includes("apply_patch")
      ) {
        executionError = new AntigravityAdapterError(
          "AGY_TOOL_MISSING",
          "BLOCKED",
          "provider_auth_error",
          'Edit with apply=true requires MCP tool "apply_patch", which was not discovered on the connected Antigravity bridge.'
        );
      } else {
        // Primary MCP tool invocation (antigravity_small_task ALWAYS uses apply=false per bridge.py v3).
        mcpCallCount += 1;
        modelInvoked = true;
        const primaryRaw = await session.callTool(
          ANTIGRAVITY_PRIMARY_TOOL_NAME,
          {
            task: builtPrompt.taskInstruction,
            file: targetFile.normalizedPath,
            operation: input.operation,
            apply: false,
            expected_diff: input.expectedDiff ?? "",
            edit_kind: editKind ?? "text"
          },
          {
            timeoutMs: toolTimeoutMs,
            ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {})
          }
        );

        const parsedPrimary = parseAntigravityToolResult(
          primaryRaw,
          ANTIGRAVITY_PRIMARY_TOOL_NAME,
          knownSecrets
        );

        modelUsed = parsedPrimary.modelUsed;
        modelsAttempted = parsedPrimary.modelsAttempted;
        bridgeFallbacks = parsedPrimary.bridgeFallbacks;
        cacheHit = parsedPrimary.cacheHit;

        if (!parsedPrimary.ok) {
          executionError = classifyAntigravityMcpError(
            new Error(parsedPrimary.error ?? "antigravity_small_task reported ok=false"),
            {
              knownSecrets,
              maxDiagnosticBytes: errorSliceMaxBytes,
              details: {
                toolName: ANTIGRAVITY_PRIMARY_TOOL_NAME,
                filePath: targetFile.normalizedPath,
                bridgeFallbackSuggested: parsedPrimary.bridgeFallbackSuggested
              }
            }
          );
        } else if (input.operation === "read") {
          readSummary = parsedPrimary.responseText ?? "";
        } else {
          // Validate proposed diff independently (enforcing 5-changed-logic-line & single-file policy).
          const diffValidationResult = validateProposedAntigravityDiff({
            targetFile,
            editKind: editKind!,
            diffText: parsedPrimary.diffText ?? "",
            policy: this.#policy
          });
          proposedDiff = diffValidationResult.normalizedPatch;

          if (applyRequested) {
            // Re-verify lease immediately before persistent file write.
            if (requireLease && this.#deps.leaseVerifier !== undefined && input.leaseClaim !== undefined) {
              const preWriteLease = await this.#deps.leaseVerifier.verifyActiveLease({
                claim: input.leaseClaim,
                worktreePath: canonicalWorktreeRoot,
                phase: "pre_execution"
              });
              if (!preWriteLease.valid) {
                throw new AntigravityAdapterError(
                  "AGY_LEASE_INVALID",
                  "BLOCKED",
                  "lease_or_recovery_error",
                  `Lease lost before persistent apply_patch: ${preWriteLease.reason}`
                );
              }
            }

            writeToolName = "apply_patch";
            mcpCallCount += 1;
            let applyRaw;
            try {
              applyRaw = await session.callTool(
                "apply_patch",
                {
                  file: targetFile.normalizedPath,
                  patch: diffValidationResult.normalizedPatch,
                  expected_sha256: targetFile.originalSha256,
                  expected_result_sha256: diffValidationResult.expectedResultSha256,
                  apply: true
                },
                {
                  timeoutMs: handshakeTimeoutMs,
                  ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {})
                }
              );
            } catch (writeErr) {
              const classified = classifyAntigravityMcpError(writeErr, {
                callerAborted: isSignalAborted(input.abortSignal),
                duringMutatingCall: true,
                knownSecrets,
                maxDiagnosticBytes: errorSliceMaxBytes,
                details: { toolName: "apply_patch", filePath: targetFile.normalizedPath }
              });
              uncertainWriteState = classified.uncertainWriteState;
              throw classified;
            }

            const parsedApply = parseAntigravityToolResult(applyRaw, "apply_patch", knownSecrets);
            if (!parsedApply.ok || !parsedApply.applied || !parsedApply.verified) {
              throw new AntigravityAdapterError(
                "AGY_TOOL_EXECUTION_FAILED",
                "FAILED",
                "unknown_fatal",
                parsedApply.error ??
                  'MCP tool "apply_patch" did not confirm applied=true and verified=true.'
              );
            }

            // Independently verify exact resulting file SHA-256 on disk.
            const actualDiskHash = createHash("sha256")
              .update(readFileSync(targetFile.canonicalAbsolutePath))
              .digest("hex");
            if (actualDiskHash !== diffValidationResult.expectedResultSha256) {
              throw new AntigravityAdapterError(
                "AGY_MALFORMED_RESPONSE",
                "FAILED",
                "guardrail_violation",
                `Post-apply on-disk SHA-256 mismatch for "${targetFile.normalizedPath}" (expected ${diffValidationResult.expectedResultSha256}, actual ${actualDiskHash}).`,
                { uncertainWriteState: true }
              );
            }

            applied = true;
            changedFiles = [targetFile.normalizedPath];
          }
        }
      }
    } catch (error) {
      executionError = classifyAntigravityMcpError(error, {
        callerAborted: isSignalAborted(input.abortSignal),
        knownSecrets,
        maxDiagnosticBytes: errorSliceMaxBytes,
        details: { filePath: targetFile.normalizedPath }
      });
      if (executionError.uncertainWriteState) {
        uncertainWriteState = true;
      }
    } finally {
      if (session !== null) {
        await session.close();
      }
    }

    // 13. Post-execution lease fencing re-check.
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
        leaseVerified = false;
        executionError = new AntigravityAdapterError(
          "AGY_LEASE_INVALID",
          "BLOCKED",
          "lease_or_recovery_error",
          `Worktree lease lost during Antigravity MCP execution: ${postLease.reason}`
        );
      }
    }

    // 14. Authoritative post-execution P0-08 ScopeDiffGuardrails validation when configured.
    let diffValidation: GuardrailEvaluationResult | null = null;
    if (this.#deps.diffGuardrails !== undefined && (applied || uncertainWriteState)) {
      try {
        diffValidation = await this.#deps.diffGuardrails.evaluateWorktreeChanges({
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.packet.approvedSpecRevisionId,
          taskId: input.packet.taskId,
          taskKey: input.packet.taskKey,
          attemptId: input.packet.attemptId,
          worktreePath: canonicalWorktreeRoot,
          taskScope: input.packet.allowedPaths,
          actor: input.actor,
          persistAuditEvidence: true
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : "diff validation error";
        if (executionError === null) {
          executionError = new AntigravityAdapterError(
            "AGY_DIFF_GUARDRAIL_VIOLATION",
            "FAILED",
            "guardrail_violation",
            `Post-execution P0-08 ScopeDiffGuardrails failed: ${detail}`
          );
        }
      }
    }

    const finishedMs = Date.now();
    const durationMs = finishedMs - startMs;
    const usage = buildAntigravityUsageSummary({
      mcpCallCount,
      modelInvoked,
      durationMs,
      modelUsed,
      modelsAttempted,
      bridgeFallbacks,
      cacheHit,
      preCallBudgetDecision
    });

    if (executionError === null && diffValidation !== null && !diffValidation.allowed) {
      executionError = new AntigravityAdapterError(
        "AGY_DIFF_GUARDRAIL_VIOLATION",
        "FAILED",
        "guardrail_violation",
        `Antigravity edits rejected by P0-08 ScopeDiffGuardrails: ${diffValidation.evidence.summary}`
      );
    }

    const finalStatus = executionError !== null ? executionError.resultStatus : "COMPLETED";
    const finalSummary =
      executionError !== null
        ? executionError.message
        : input.operation === "read"
          ? `Antigravity read completed on "${targetFile.normalizedPath}" (cacheHit=${String(cacheHit)}).`
          : applied
            ? `Antigravity applied verified ${editKind} edit to "${targetFile.normalizedPath}"; downstream Static Check and Human Review remain required.`
            : `Antigravity generated dry-run ${editKind} diff proposal for "${targetFile.normalizedPath}" (apply=false; file unchanged).`;

    const diagnosticsParts: string[] = [];
    if (executionError !== null) {
      diagnosticsParts.push(executionError.message);
    }
    if (diffValidation !== null && !diffValidation.allowed) {
      diagnosticsParts.push(
        ...diffValidation.violations.map((v) => `${v.code} (${v.path || "policy"}): ${v.message}`)
      );
    }
    if (capabilityReport?.stderrPreview) {
      diagnosticsParts.push(`[bridge stderr]\n${capabilityReport.stderrPreview}`);
    }

    return buildAntigravityExecutionResult({
      projectId: input.projectId,
      featureId: input.featureId,
      packet: input.packet,
      mcpServerInfo: capabilityReport?.serverInfo ?? { name: null, version: null },
      toolName: ANTIGRAVITY_PRIMARY_TOOL_NAME,
      writeToolName,
      status: finalStatus,
      operation: input.operation,
      editKind,
      applyRequested,
      applied,
      uncertainWriteState,
      requestedFiles: [targetFile.normalizedPath],
      changedFiles,
      proposedDiff,
      readSummary,
      summary: finalSummary,
      errorCode: executionError?.code ?? null,
      failureCategory: executionError?.failureCategory ?? null,
      diagnostics: diagnosticsParts.length > 0 ? diagnosticsParts.join("\n") : null,
      usage,
      capabilityReport,
      leaseVerified,
      diffValidation,
      startedAtUtc,
      finishedAtUtc: new Date(finishedMs).toISOString(),
      durationMs,
      humanActionRequired: uncertainWriteState,
      knownSecrets,
      errorSliceMaxBytes
    });
  }
}
