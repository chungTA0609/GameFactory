export const CONFIG_SCHEMA_VERSION = "1.0" as const;

export const CONFIG_PRECEDENCE = [
  "working_default",
  "file",
  "env",
  "override"
] as const;

export type ConfigValueSource = (typeof CONFIG_PRECEDENCE)[number];

export const REVIEW_GATE_MODES = ["per_task", "milestone_only"] as const;
export type ReviewGateMode = (typeof REVIEW_GATE_MODES)[number];

export const TARGET_PLATFORMS = ["android", "ios"] as const;
export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];

export const BRIDGE_TRANSPORTS = ["stdio", "http", "sse"] as const;
export type BridgeTransport = (typeof BRIDGE_TRANSPORTS)[number];

export const SECRET_SOURCES = ["env", "vault"] as const;
export type SecretSource = (typeof SECRET_SOURCES)[number];

export const DETERMINISTIC_HANDLERS = [
  "asset_script",
  "static_check",
  "ci_build"
] as const;
export type DeterministicHandler = (typeof DETERMINISTIC_HANDLERS)[number];

export const LLM_HANDLERS = [
  "spec_generator",
  "antigravity",
  "codex"
] as const;
export type LlmHandler = (typeof LLM_HANDLERS)[number];

export type TaskHandler = DeterministicHandler | LlmHandler;

export const CONFIG_VALIDATION_STAGES = [
  "global",
  "control_plane_db",
  "worktree",
  "unity_cli",
  "spec_generator",
  "worker_codex",
  "worker_antigravity",
  "release_sign"
] as const;
export type ConfigValidationStage = (typeof CONFIG_VALIDATION_STAGES)[number];

export interface SecretRef {
  readonly source: SecretSource;
  readonly key: string;
}

export type SecretRefInput = string | SecretRef;

export interface PathsConfig {
  readonly factoryRepoRoot: string | undefined;
  readonly unityProjectPath: string | undefined;
  readonly worktreesRoot: string | undefined;
  readonly artifactsRoot: string | undefined;
  readonly gitBaseBranch: string | undefined;
  readonly gitFeatureBranchPattern: string;
  readonly mvpConcurrency: number;
}

export interface UnityConfig {
  readonly executablePath: string | undefined;
  readonly editorVersion: string | undefined;
  readonly targetPlatform: TargetPlatform;
  readonly logDirectory: string | undefined;
  readonly batchmodeTimeoutMs: number | undefined;
  readonly dotnetExecutablePath: string | undefined;
}

export interface DatabaseConfig {
  readonly urlSecretRef: SecretRef | undefined;
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly database: string | undefined;
  readonly user: string | undefined;
  readonly passwordSecretRef: SecretRef | undefined;
  readonly sslMode: "disable" | "prefer" | "require" | undefined;
  readonly poolMax: number | undefined;
}

export interface LlmHandlerBudgetConfig {
  readonly maxTokens: number | undefined;
  readonly maxTurns: number | undefined;
  readonly compileRetries: number | undefined;
}

export interface DeterministicBudgetConfig {
  readonly maxTokens: 0;
  readonly maxTurns: 0;
  readonly compileRetries: 0;
}

export interface BudgetsConfig {
  readonly deterministic: DeterministicBudgetConfig;
  readonly llm: {
    readonly spec_generator: LlmHandlerBudgetConfig;
    readonly antigravity: LlmHandlerBudgetConfig;
    readonly codex: LlmHandlerBudgetConfig;
  };
  readonly errorSliceMaxBytes: number | undefined;
}

export interface RoutingPolicyConfig {
  readonly deterministicKinds: readonly ("asset" | "build")[];
  readonly complexityToHandler: {
    readonly deterministic: "asset_script";
    readonly small_local: "antigravity";
    readonly core_complex: "codex";
  };
  readonly disallowDualLlmChain: true;
  readonly onUnknownClassification: "block";
}

export interface LlmProviderConfig {
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly endpoint: string | undefined;
  readonly apiKeySecretRef: SecretRef | undefined;
  readonly promptCaching: boolean;
}

export interface AntigravityProviderConfig {
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly bridgeTransport: BridgeTransport | undefined;
  readonly bridgeEndpoint: string | undefined;
  readonly authTokenSecretRef: SecretRef | undefined;
  readonly promptCaching: boolean;
}

export interface ProvidersConfig {
  readonly specGenerator: LlmProviderConfig;
  readonly codex: LlmProviderConfig;
  readonly antigravity: AntigravityProviderConfig;
}

export interface ToolAllowlistsConfig {
  readonly spec_generator: readonly string[];
  readonly antigravity: readonly string[];
  readonly codex: readonly string[];
  readonly asset_script: readonly string[];
  readonly deniedTools: readonly string[];
}

export interface ReviewGateConfig {
  readonly mode: ReviewGateMode;
  readonly requireSpecApprovalBeforeProduction: true;
  readonly requireHumanReleaseApproval: true;
}

export interface AndroidSigningConfig {
  readonly keystorePathSecretRef: SecretRef | undefined;
  readonly keystorePasswordSecretRef: SecretRef | undefined;
  readonly keyAliasSecretRef: SecretRef | undefined;
  readonly keyPasswordSecretRef: SecretRef | undefined;
}

export interface SigningConfig {
  readonly android: AndroidSigningConfig;
}

export interface FactoryConfig {
  readonly schemaVersion: typeof CONFIG_SCHEMA_VERSION;
  readonly paths: PathsConfig;
  readonly unity: UnityConfig;
  readonly database: DatabaseConfig;
  readonly budgets: BudgetsConfig;
  readonly routing: RoutingPolicyConfig;
  readonly providers: ProvidersConfig;
  readonly toolAllowlists: ToolAllowlistsConfig;
  readonly reviewGate: ReviewGateConfig;
  readonly signing: SigningConfig;
}

export interface FactoryConfigOverrides {
  readonly schemaVersion?: unknown;
  readonly paths?: Record<string, unknown>;
  readonly unity?: Record<string, unknown>;
  readonly database?: Record<string, unknown>;
  readonly budgets?: Record<string, unknown>;
  readonly routing?: Record<string, unknown>;
  readonly providers?: Record<string, unknown>;
  readonly toolAllowlists?: Record<string, unknown>;
  readonly reviewGate?: Record<string, unknown>;
  readonly signing?: Record<string, unknown>;
}

export interface TaskBudgetPolicyInput {
  readonly handler: TaskHandler;
  readonly maxTokens: unknown;
  readonly maxTurns: unknown;
  readonly compileRetries: unknown;
}

export interface LoadedFactoryConfig {
  readonly config: FactoryConfig;
  readonly configPath: string | undefined;
  readonly validatedStages: readonly ConfigValidationStage[];
  readonly precedence: readonly ConfigValueSource[];
  readonly sources: Readonly<Record<string, ConfigValueSource>>;
}
