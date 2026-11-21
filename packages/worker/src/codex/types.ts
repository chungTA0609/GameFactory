import type {
  AccumulatedBudgetUsage,
  AttemptBudgetPolicy,
  FactoryConfig,
  FailureClassCategory,
  GuardrailEvaluationResult,
  LeaseClaimToken,
  PreCallBudgetDecision,
  PROVIDER_USAGE_CAP_NUANCE,
  ProviderUsageMetrics,
  ScopeDiffGuardrails,
  SecretStoreRegistry,
  StatelessTaskPacket,
  TokenMetricValue
} from "@game-factory/core";
import type { CodexAdapterErrorCode, CodexExecutionStatus } from "./errors.js";

export const CODEX_PROMPT_PREFIX_VERSION = "codex-core-complex-v1.0" as const;

export type CodexAuthMode = "api_key" | "codex_cli_login";

export type CodexApprovedSandboxMode = "workspace-write" | "read-only";

export type CodexReasoningEffort =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type CodexNormalizedEventKind =
  | "thread_started"
  | "turn_started"
  | "tool_activity"
  | "item_completed"
  | "turn_completed"
  | "turn_failed"
  | "cancelled"
  | "provider_error"
  | "unknown";

export interface CodexNormalizedEvent {
  readonly index: number;
  readonly kind: CodexNormalizedEventKind;
  readonly rawType: string;
  readonly itemType: string | null;
  readonly status: string | null;
  readonly timestampUtc: string;
  readonly summary: string;
}

export interface CodexReportedFileChange {
  readonly path: string;
  readonly kind: "add" | "delete" | "update";
  readonly applyStatus: "completed" | "failed";
}

export interface CodexStructuredAgentOutput {
  readonly status: "implemented" | "plan_handoff" | "blocked";
  readonly summary: string;
  readonly changedFiles: readonly string[];
  readonly planSummary: string | null;
  readonly handoffRequired: boolean;
  readonly humanActionRequired: boolean;
  readonly blockers: readonly string[];
}

export interface CodexUsageSummary {
  readonly turnsExecuted: number;
  readonly metrics: ProviderUsageMetrics;
  readonly providerReportedDetails: {
    readonly cacheWriteInputTokens: TokenMetricValue;
    readonly reasoningOutputTokens: TokenMetricValue;
  };
  readonly preCallBudgetDecision: PreCallBudgetDecision | null;
  readonly postRunBudgetDecision: PreCallBudgetDecision | null;
  readonly providerUsageCapNuance: typeof PROVIDER_USAGE_CAP_NUANCE;
}

export interface CodexSessionMetadata {
  readonly threadId: string | null;
  readonly sessionMode: "fresh_stateless_session";
  readonly isolatedCodexHome: boolean;
  readonly sessionPersistenceNote: string;
  readonly sandboxMode: CodexApprovedSandboxMode;
  readonly networkAccessEnabled: false;
  readonly webSearchMode: "disabled";
}

export interface CodexActivitySummary {
  readonly totalEvents: number;
  readonly retainedEvents: number;
  readonly droppedEvents: number;
  readonly commandExecutions: number;
  readonly fileChangeItems: number;
  readonly mcpToolCalls: number;
  readonly unknownEvents: number;
  readonly events: readonly CodexNormalizedEvent[];
}

/**
 * Narrow spec-approval verification port compatible with `WorkflowEngine.assertSpecRevisionApproved`.
 */
export interface CodexSpecApprovalVerificationInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
}

export interface CodexSpecApprovalVerifier {
  verifyApprovedSpecRevision(
    input: CodexSpecApprovalVerificationInput
  ): Promise<{ readonly approved: boolean; readonly reason: string }>;
}

/**
 * Narrow worktree lease & fencing verification port compatible with `ResourceLeaseManager`.
 */
export interface CodexLeaseVerificationInput {
  readonly claim: LeaseClaimToken;
  readonly worktreePath: string;
  readonly phase: "pre_execution" | "post_execution";
}

export interface CodexLeaseVerifier {
  verifyActiveLease(
    input: CodexLeaseVerificationInput
  ): Promise<{ readonly valid: boolean; readonly reason: string }>;
}

/**
 * Narrow configuration for task-scoped Codex execution.
 * Model and authentication always come from P0-02 `FactoryConfig` + `SecretStoreRegistry`;
 * model IDs and credentials are NEVER hard-coded.
 */
export interface CodexAdapterConfig {
  readonly factoryConfig: FactoryConfig;
  readonly secretStores?: SecretStoreRegistry;
  /**
   * Explicit authentication strategy:
   * - `"api_key"` (default): resolves `factoryConfig.providers.codex.apiKeySecretRef` and
   *   runs Codex inside an isolated per-task `CODEX_HOME` directory (isolating global MCP
   *   servers and local session history).
   * - `"codex_cli_login"`: explicitly opts into pre-authenticated local Codex CLI credentials;
   *   still strips MCP servers via `--config mcp_servers={}` unless explicitly approved.
   */
  readonly authMode?: CodexAuthMode;
  /** Optional explicit override path to the `codex` executable binary. */
  readonly codexPathOverride?: string;
  /** Least-permissive sandbox mode (defaults to `"workspace-write"`; `"danger-full-access"` is forbidden). */
  readonly sandboxMode?: CodexApprovedSandboxMode;
  /** Optional Codex reasoning effort level. */
  readonly modelReasoningEffort?: CodexReasoningEffort;
  /**
   * Explicit task-approved MCP server configs (`mcp_servers.<name>`) if a task requires an
   * approved non-Antigravity MCP tool. Defaults to `{}` (no global MCP servers mounted).
   */
  readonly approvedMcpServers?: Readonly<Record<string, Readonly<Record<string, string | number | boolean | readonly string[]>>>>;
  /** Optional environment map used as the base allowlisted OS env for the child process. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Per-attempt execution timeout in ms (defaults to 10 minutes). */
  readonly defaultTimeoutMs?: number;
  /** Hard UTF-8 byte cap for assembled task prompts (defaults to 192 KiB). */
  readonly maxPromptBytes?: number;
  /** Maximum normalized stream events retained in memory per attempt (defaults to 100). */
  readonly maxRetainedEvents?: number;
  /** Maximum UTF-8 bytes retained for bounded diagnostics (defaults to 8 KiB). */
  readonly errorSliceMaxBytes?: number;
  /**
   * Require a `CodexLeaseVerifier` + `leaseClaim` before starting execution (defaults to `true`).
   * Fail-closed when missing.
   */
  readonly requireLeaseVerification?: boolean;
  /**
   * Preserve isolated temp `CODEX_HOME` directory after execution for debugging (defaults to `false`).
   * Never touches the user's real `~/.codex/sessions`.
   */
  readonly preserveIsolatedCodexHome?: boolean;
}

/**
 * Narrow internal SDK client abstraction isolating `@openai/codex-sdk` from the rest of the worker.
 */
export interface CodexSdkTurnInput {
  readonly prompt: string;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}

export interface CodexSdkSessionHandle {
  readonly isolatedCodexHome: boolean;
  readonly sessionPersistenceNote: string;
  getThreadId(): string | null;
  runStreamedTurn(input: CodexSdkTurnInput): Promise<AsyncIterable<unknown>>;
  dispose(): Promise<void>;
}

export interface CodexSdkStartSessionRequest {
  readonly model: string;
  readonly workingDirectory: string;
  readonly sandboxMode: CodexApprovedSandboxMode;
  readonly authMode: CodexAuthMode;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly codexPathOverride?: string;
  readonly modelReasoningEffort?: CodexReasoningEffort;
  readonly approvedMcpServers: Readonly<Record<string, Readonly<Record<string, string | number | boolean | readonly string[]>>>>;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly preserveIsolatedCodexHome: boolean;
}

export interface CodexSdkClientAdapter {
  readonly sdkPackageName: string;
  readonly sdkVersion: string;
  startFreshSession(request: CodexSdkStartSessionRequest): Promise<CodexSdkSessionHandle>;
}

export interface CodexExecutorDependencies {
  readonly specApprovalVerifier: CodexSpecApprovalVerifier;
  readonly leaseVerifier?: CodexLeaseVerifier;
  readonly diffGuardrails?: ScopeDiffGuardrails;
  readonly sdkClient?: CodexSdkClientAdapter;
}

export interface CodexTaskExecutionInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  /** Validated P0-09 stateless task packet (never full repository or prior conversation). */
  readonly packet: StatelessTaskPacket;
  /** Authorized isolated Git worktree root where Codex operates. */
  readonly worktreePath: string;
  /** Active worktree lease claim required when `requireLeaseVerification` is enabled (default true). */
  readonly leaseClaim?: LeaseClaimToken;
  /** Current initial/rework cycle LLM usage from P0-10 accounting. */
  readonly accumulatedCycleUsage: AccumulatedBudgetUsage;
  /** Optional task-lifetime LLM usage when explicit lifetime ceilings are configured. */
  readonly taskLifetimeUsage?: AccumulatedBudgetUsage;
  /** Optional explicit task-lifetime token/turn ceilings. */
  readonly budgetPolicyOverride?: Pick<
    AttemptBudgetPolicy,
    "taskLifetimeMaxTokens" | "taskLifetimeMaxTurns"
  >;
  /** Optional pre-call token estimate for P0-10 stop-before-next-call validation. */
  readonly estimatedNextCallTokens?: number;
  /** Optional bounded follow-up prompts within this SAME task attempt (each budget-gated). */
  readonly continuationPrompts?: readonly string[];
  /** Optional per-attempt timeout override in ms. */
  readonly timeoutMs?: number;
  /** Optional caller cancellation / lease-heartbeat AbortSignal. */
  readonly abortSignal?: AbortSignal;
  /** Actor recorded on post-execution guardrail audit evidence. */
  readonly actor: string;
  /** Optional known secrets to redact from prompts, events, and diagnostics. */
  readonly knownSecrets?: readonly string[];
  /** Optional incremental normalized event callback. */
  readonly onEvent?: (event: CodexNormalizedEvent) => void;
}

export interface CodexTaskExecutionResult {
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly attemptKind: StatelessTaskPacket["attemptKind"];
  readonly approvedSpecRevisionId: string;
  readonly approvedSpecRevision: string;
  readonly approvedSnapshotHash: string;
  readonly provider: string;
  readonly model: string;
  readonly status: CodexExecutionStatus;
  readonly sdkFinalStatus:
    | "turn_completed"
    | "turn_failed"
    | "stream_error"
    | "aborted"
    | "timed_out"
    | "not_started";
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
  /**
   * Explicit lifecycle separation (FCT-P1-05 Section 13):
   * Provider execution completion NEVER implies Static Check PASS, Git commit,
   * Human Review completion, or automatic Antigravity fallback.
   */
  readonly requiresDownstreamStaticCheck: true;
  readonly staticCheckPassed: false;
  readonly commitCreated: false;
  readonly humanReviewCompleted: false;
  readonly antigravityFallbackInvoked: false;
}

export interface CodexTaskExecutor {
  executeTask(input: CodexTaskExecutionInput): Promise<CodexTaskExecutionResult>;
}
