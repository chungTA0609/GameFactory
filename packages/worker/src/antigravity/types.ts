import type {
  AccumulatedBudgetUsage,
  AttemptBudgetPolicy,
  BridgeTransport,
  FactoryConfig,
  FailureClassCategory,
  GuardrailEvaluationResult,
  LeaseClaimToken,
  PreCallBudgetDecision,
  PROVIDER_USAGE_CAP_NUANCE,
  ProviderUsageMetrics,
  ScopeDiffGuardrails,
  SecretStoreRegistry,
  StatelessTaskPacket
} from "@game-factory/core";
import type { AntigravityErrorCode, AntigravityExecutionStatus } from "./errors.js";

export const ANTIGRAVITY_PROMPT_PREFIX_VERSION = "antigravity-small-local-v1.0" as const;
export const ANTIGRAVITY_PRIMARY_TOOL_NAME = "antigravity_small_task" as const;
export const ANTIGRAVITY_WRITE_TOOL_NAMES = [
  "create_file",
  "replace_file",
  "apply_patch"
] as const;

export const ANTIGRAVITY_VERIFICATION_LEVELS = [
  "NONE",
  "CONFIGURED",
  "PROCESS_AVAILABLE",
  "CONNECTED",
  "HANDSHAKE_VERIFIED",
  "TOOLS_DISCOVERED",
  "SCHEMA_VERIFIED",
  "TASK_POLICY_VERIFIED",
  "LIVE_EXECUTION_VERIFIED"
] as const;

export type AntigravityVerificationLevel = (typeof ANTIGRAVITY_VERIFICATION_LEVELS)[number];

export type AntigravityOperation = "read" | "edit";
export type AntigravityEditKind = "text" | "logic";

export interface AntigravityBridgeStdioConfig {
  /** Explicit bridge executable (e.g. `D:\Coding\AI-Tool\smart-agent-routing\.venv\Scripts\python.exe`). */
  readonly executable: string;
  /** Explicit argv array (e.g. `["D:\\Coding\\AI-Tool\\smart-agent-routing\\bridge.py"]`). */
  readonly args: readonly string[];
  /**
   * Optional explicit `AGY_BRIDGE_ROOT`. When set, MUST match the authorized task's canonical
   * worktree root (otherwise fails closed with `AGY_BRIDGE_ROOT_MISMATCH`).
   * When omitted, the adapter binds `AGY_BRIDGE_ROOT` on its adapter-owned child process to the
   * authorized worktree root without mutating any global user config.
   */
  readonly bridgeRoot?: string;
  /** Configured Antigravity model priority list (`AGY_MODEL_PRIORITY`). Never hard-coded. */
  readonly modelPriority?: readonly string[];
  /** Cooldown between model retries in seconds (`AGY_MODEL_COOLDOWN_SECONDS`). */
  readonly modelCooldownSeconds?: number;
  /** Bridge-internal retries per model (`AGY_MODEL_MAX_RETRIES`, bounded; defaults to 0). */
  readonly modelMaxRetries?: number;
  /** Optional `AGY_BINARY` executable override (absent/null/blank uses bridge default). */
  readonly agyBinary?: string | null;
  /** Optional base environment map (allowlisted before spawning the bridge). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

export interface AntigravitySmallTaskPolicy {
  /** Maximum readable file size in bytes (defaults to 50 KiB matching `bridge.py`). */
  readonly maxReadBytes: number;
  /** Maximum changed logic lines for `editKind === "logic"` (defaults to 5). */
  readonly maxLogicChangedLines: number;
  /** Maximum target files for a logic edit (defaults to 1). */
  readonly maxLogicEditFiles: number;
  /** Maximum `task` prompt string length in characters (defaults to 1500 matching `bridge.py`). */
  readonly maxTaskChars: number;
  /** Maximum persistent write size in bytes (defaults to 10 MiB matching `bridge.py`). */
  readonly maxWriteBytes: number;
}

export const DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY: AntigravitySmallTaskPolicy = {
  maxReadBytes: 50 * 1024,
  maxLogicChangedLines: 5,
  maxLogicEditFiles: 1,
  maxTaskChars: 1500,
  maxWriteBytes: 10 * 1024 * 1024
};

export interface DiscoveredMcpToolInfo {
  readonly name: string;
  readonly description: string | null;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly requiredArgs: readonly string[];
  readonly optionalArgs: readonly string[];
}

export interface AntigravityCapabilityReport {
  readonly connectivityStatus: "PASS" | "BLOCKED" | "FAIL";
  readonly highestVerifiedLevel: AntigravityVerificationLevel;
  readonly reachedLevels: readonly AntigravityVerificationLevel[];
  readonly transport: BridgeTransport;
  readonly command: string | null;
  readonly argCount: number;
  readonly protocolVersion: string | null;
  readonly serverInfo: {
    readonly name: string | null;
    readonly version: string | null;
  };
  readonly serverCapabilities: Readonly<Record<string, unknown>> | null;
  readonly discoveredTools: readonly DiscoveredMcpToolInfo[];
  readonly primaryToolAvailable: boolean;
  readonly primaryToolSchemaValid: boolean;
  readonly writeToolsAvailable: readonly string[];
  readonly supportedOperations: readonly AntigravityOperation[];
  readonly limits: {
    readonly maxReadBytes: number;
    readonly maxTaskChars: number;
    readonly maxLogicChangedLines: number;
    readonly maxLogicEditFiles: number;
    readonly maxWriteBytes: number;
    readonly serverEnforcesReadLimit: boolean;
    readonly serverEnforcesLogicLineLimit: boolean;
    readonly clientEnforcesLogicLineLimit: boolean;
    readonly persistentWriteRequiresSeparateTool: boolean;
  };
  readonly fileScopeBehavior: string;
  readonly retryBehavior: string;
  readonly tokenTelemetryAvailable: boolean;
  readonly hardTokenCapEnforceable: boolean;
  readonly sessionIsolationNote: string;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly errorCode: AntigravityErrorCode | null;
  readonly stderrPreview: string | null;
}

export interface AntigravityMcpToolCallResult {
  readonly contentText: string;
  readonly isError: boolean;
  readonly structuredContent: unknown;
}

export interface AntigravityMcpSessionHandle {
  readonly transport: BridgeTransport;
  readonly protocolVersion: string | null;
  getServerVersion(): { readonly name: string | null; readonly version: string | null };
  getServerCapabilities(): Readonly<Record<string, unknown>> | null;
  getStderrPreview(): string;
  listTools(options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<readonly DiscoveredMcpToolInfo[]>;
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }
  ): Promise<AntigravityMcpToolCallResult>;
  close(): Promise<void>;
}

export interface AntigravityMcpConnectRequest {
  readonly stdio: AntigravityBridgeStdioConfig;
  readonly effectiveBridgeRoot: string;
  readonly cwd: string;
  readonly authToken?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly knownSecrets?: readonly string[];
}

export interface AntigravityMcpClientFactory {
  readonly sdkPackageName: string;
  readonly sdkVersion: string;
  connectStdio(request: AntigravityMcpConnectRequest): Promise<AntigravityMcpSessionHandle>;
}

/**
 * Narrow spec-approval verification port compatible with `WorkflowEngine.assertSpecRevisionApproved`.
 */
export interface AntigravitySpecApprovalVerifier {
  verifyApprovedSpecRevision(input: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly specRevision: string;
    readonly expectedSnapshotHash: string;
  }): Promise<{ readonly approved: boolean; readonly reason: string }>;
}

/**
 * Narrow worktree lease & fencing verification port compatible with `ResourceLeaseManager`.
 */
export interface AntigravityLeaseVerifier {
  verifyActiveLease(input: {
    readonly claim: LeaseClaimToken;
    readonly worktreePath: string;
    readonly phase: "pre_execution" | "post_execution";
  }): Promise<{ readonly valid: boolean; readonly reason: string }>;
}

export interface AntigravityAdapterConfig {
  readonly factoryConfig: FactoryConfig;
  readonly secretStores?: SecretStoreRegistry;
  readonly stdio?: AntigravityBridgeStdioConfig;
  readonly policy?: Partial<AntigravitySmallTaskPolicy>;
  /** Handshake + tools/list timeout in ms (defaults to 15_000). */
  readonly handshakeTimeoutMs?: number;
  /** Tool execution timeout in ms (defaults to 150_000, above bridge's 120s inner timeout). */
  readonly toolTimeoutMs?: number;
  /** Maximum UTF-8 bytes for bounded diagnostics (defaults to 8 KiB). */
  readonly errorSliceMaxBytes?: number;
  /** Require worktree lease verification before & after execution (defaults to true). */
  readonly requireLeaseVerification?: boolean;
}

export interface AntigravityExecutorDependencies {
  readonly specApprovalVerifier: AntigravitySpecApprovalVerifier;
  readonly leaseVerifier?: AntigravityLeaseVerifier;
  readonly diffGuardrails?: ScopeDiffGuardrails;
  readonly mcpClientFactory?: AntigravityMcpClientFactory;
}

export interface AntigravityBridgeFallbackRecord {
  readonly model: string;
  readonly reason: string;
}

export interface AntigravityUsageSummary {
  readonly mcpCallCount: number;
  readonly reportedModelTurns: number | "unknown";
  readonly bridgeInternalRetries: number | "unknown";
  readonly modelUsed: string | null;
  readonly modelsAttempted: readonly string[];
  readonly bridgeFallbacks: readonly AntigravityBridgeFallbackRecord[];
  readonly cacheHit: boolean | null;
  readonly metrics: ProviderUsageMetrics;
  readonly preCallBudgetDecision: PreCallBudgetDecision | null;
  readonly providerUsageCapNuance: typeof PROVIDER_USAGE_CAP_NUANCE;
  readonly telemetryLimitationNote: string;
}

export interface AntigravityTaskExecutionInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  /** Validated P0-09 stateless task packet (never full repository or prior conversation). */
  readonly packet: StatelessTaskPacket;
  /** Authorized isolated Git worktree root. */
  readonly worktreePath: string;
  readonly leaseClaim?: LeaseClaimToken;
  /** Target repository-relative file path(s) inside worktree & packet.allowedPaths. */
  readonly targetFiles: readonly string[];
  readonly operation: AntigravityOperation;
  /** Required for `operation === "edit"` (`"text"` or `"logic"`). Never silently relabeled. */
  readonly editKind?: AntigravityEditKind;
  /**
   * Controls whether a validated proposed edit diff is persisted via `apply_patch(..., apply=true)`.
   * Defaults to `false` (dry-run proposal only; NEVER treated as an applied edit).
   */
  readonly apply?: boolean;
  /** Optional expected unified diff context passed to `antigravity_small_task.expected_diff`. */
  readonly expectedDiff?: string;
  /**
   * When true, fails closed (`BLOCKED`, `AGY_HARD_TOKEN_CAP_UNSUPPORTED`) if the MCP bridge
   * cannot enforce or report provider-side token limits.
   */
  readonly requireHardProviderTokenCap?: boolean;
  /** Current initial/rework cycle LLM usage from P0-10 accounting. */
  readonly accumulatedCycleUsage: AccumulatedBudgetUsage;
  readonly taskLifetimeUsage?: AccumulatedBudgetUsage;
  readonly budgetPolicyOverride?: Pick<
    AttemptBudgetPolicy,
    "taskLifetimeMaxTokens" | "taskLifetimeMaxTurns"
  >;
  readonly estimatedNextCallTokens?: number;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly actor: string;
  readonly knownSecrets?: readonly string[];
}

export interface AntigravityTaskExecutionResult {
  readonly projectId: string;
  readonly featureId: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly attemptKind: StatelessTaskPacket["attemptKind"];
  readonly approvedSpecRevisionId: string;
  readonly approvedSpecRevision: string;
  readonly approvedSnapshotHash: string;
  readonly mcpServerInfo: {
    readonly name: string | null;
    readonly version: string | null;
  };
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
  /**
   * Explicit lifecycle & routing separation (FCT-P1-06 Sections 7 & 15):
   * MCP completion never implies Static Check, Git commit, Human Review, or Codex fallback.
   */
  readonly requiresDownstreamStaticCheck: true;
  readonly staticCheckPassed: false;
  readonly commitCreated: false;
  readonly humanReviewCompleted: false;
  readonly codexFallbackInvoked: false;
}

export interface AntigravityTaskExecutor {
  inspectCapabilities(options?: {
    readonly worktreePath?: string;
    readonly timeoutMs?: number;
    readonly abortSignal?: AbortSignal;
  }): Promise<AntigravityCapabilityReport>;
  executeTask(input: AntigravityTaskExecutionInput): Promise<AntigravityTaskExecutionResult>;
}
