import type {
  RuntimeTaskHandler,
  TaskComplexity,
  TaskKind
} from "@game-factory/contracts";
import type {
  FactoryConfig,
  StatelessTaskPacket,
  TokenMetricValue
} from "@game-factory/core";

export const PROMPT_PREFIX_SYSTEM_SCHEMA_VERSION = "1.0" as const;
export const CODEX_STABLE_PREFIX_VERSION = "codex-core-complex-v1.0" as const;
export const ANTIGRAVITY_STABLE_PREFIX_VERSION = "antigravity-small-local-v1.0" as const;

export type PromptProviderFamily = "codex" | "antigravity" | "spec_generator";

export type ModelTierName =
  | "deterministic_zero_llm"
  | "small_local_tier"
  | "core_complex_tier"
  | "spec_strong_tier";

export interface StablePromptPrefixIdentity {
  readonly prefixSchemaVersion: typeof PROMPT_PREFIX_SYSTEM_SCHEMA_VERSION;
  readonly prefixVersion: string;
  readonly policyVersion: string;
  readonly unityConstraintsVersion: string;
  readonly outputSchemaVersion: string;
  readonly providerFamily: PromptProviderFamily;
  readonly toolPolicyVersion: string;
  /** Deterministic SHA-256 over canonical identity fields + exact stable prefix text. */
  readonly stablePrefixHash: string;
}

export interface PromptCacheEligibility {
  readonly providerFamily: PromptProviderFamily;
  readonly providerSupportsPrefixCaching: boolean;
  readonly configEnabled: boolean;
  readonly eligible: boolean;
  readonly telemetryExpected: "provider_reported" | "unavailable";
  readonly note: string;
}

export interface ComposedStatelessPrompt {
  readonly identity: StablePromptPrefixIdentity;
  /** Strictly stable role/policy prefix containing ZERO task-specific or dynamic fields. */
  readonly stablePrefix: string;
  /** Variable per-task suffix containing objective, scope, slices, feedback, and error slice. */
  readonly variableTaskSuffix: string;
  /** Combined prompt (`stablePrefix` followed by `variableTaskSuffix`). */
  readonly fullPrompt: string;
  readonly prefixByteLength: number;
  readonly suffixByteLength: number;
  readonly totalByteLength: number;
  readonly charLength: number;
  readonly truncated: boolean;
  /** Preserves P0-09 scoped context hash independently from `identity.stablePrefixHash`. */
  readonly scopedContextHash: string;
  readonly packetHash: string;
  readonly cacheEligibility: PromptCacheEligibility;
}

export interface PromptCacheTelemetrySnapshot {
  readonly stablePrefixHash: string;
  readonly providerFamily: PromptProviderFamily;
  readonly cacheEligible: boolean;
  readonly inputTokens: TokenMetricValue;
  readonly cachedInputTokens: TokenMetricValue;
  readonly cacheWriteInputTokens: TokenMetricValue;
  /** Ratio in [0, 1] only when both inputTokens > 0 and cachedInputTokens are measured integers. */
  readonly observedCacheHitRatio: number | "unknown";
  readonly note: string;
}

/**
 * Optional configurable model overrides per tier. Model IDs are NEVER hard-coded;
 * empty/omitted entries fall back to `FactoryConfig.providers.*` (or bridge priority for Antigravity).
 */
export interface ModelTierOverrides {
  readonly smallLocalModel?: string;
  readonly coreComplexModel?: string;
  readonly specGeneratorModel?: string;
}

export interface ResolveModelTierInput {
  readonly factoryConfig: FactoryConfig;
  readonly kind: TaskKind;
  readonly complexity: TaskComplexity;
  readonly handler: RuntimeTaskHandler;
  readonly overrides?: ModelTierOverrides;
  /** Optional configured Antigravity bridge `AGY_MODEL_PRIORITY` (preserved without overriding bridge routing). */
  readonly antigravityBridgeModelPriority?: readonly string[];
}

export interface ResolvedModelTierDecision {
  readonly ruleId: string;
  readonly kind: TaskKind;
  readonly complexity: TaskComplexity;
  readonly handler: RuntimeTaskHandler;
  readonly tier: ModelTierName;
  readonly usesLlm: boolean;
  readonly provider: string | null;
  readonly selectedModel: string | null;
  readonly antigravityModelPriority: readonly string[] | null;
  readonly promptCachingEnabled: boolean;
  readonly modelConfigured: boolean;
  /** Type-level guarantee: tiering NEVER introduces a second chained LLM. */
  readonly chainedSecondLlm: false;
  readonly reason: string;
}

export interface ComposeTaskPromptInput {
  readonly providerFamily: "codex" | "antigravity";
  readonly featureId: string;
  readonly packet: StatelessTaskPacket;
  readonly promptCachingConfigured: boolean;
  readonly outputSchemaVersion?: string;
  readonly toolPolicyVersion?: string;
  readonly maxPromptBytes?: number;
  readonly maxPromptChars?: number;
  readonly antigravityTargetFile?: string;
  readonly antigravityOperation?: "read" | "edit";
  readonly antigravityEditKind?: "text" | "logic" | null;
  readonly knownSecrets?: readonly string[];
}
