import type {
  ResolvedModelTierDecision,
  ResolveModelTierInput
} from "./types.js";

export class PromptTierError extends Error {
  public readonly code: "PRM_INVALID_TIER_ROUTING";

  public constructor(message: string) {
    super(message);
    this.name = "PromptTierError";
    this.code = "PRM_INVALID_TIER_ROUTING";
  }
}

/**
 * Deterministic 0-LLM model tier resolver (FCT-P1-07, ADR-06).
 *
 * Maps approved task classifications to configured provider tiers without hard-coding
 * model IDs, without overriding the task's assigned handler, and without chaining a
 * second LLM provider.
 */
export function resolveModelTier(input: ResolveModelTierInput): ResolvedModelTierDecision {
  const { factoryConfig, kind, complexity, handler, overrides } = input;

  // 1. Deterministic 0-LLM handlers (asset_script, ci_build).
  if (complexity === "deterministic" && (handler === "asset_script" || handler === "ci_build")) {
    return {
      ruleId: handler === "asset_script" ? "TIER_DETERMINISTIC_ASSET_0LLM" : "TIER_DETERMINISTIC_BUILD_0LLM",
      kind,
      complexity,
      handler,
      tier: "deterministic_zero_llm",
      usesLlm: false,
      provider: null,
      selectedModel: null,
      antigravityModelPriority: null,
      promptCachingEnabled: false,
      modelConfigured: true,
      chainedSecondLlm: false,
      reason: `Deterministic handler "${handler}" uses zero LLM tokens (ADR-01).`
    };
  }

  // 2. small_local -> Antigravity MCP tier (preserves bridge AGY_MODEL_PRIORITY without competing router).
  if (kind === "code_scene" && complexity === "small_local" && handler === "antigravity") {
    const provider = factoryConfig.providers.antigravity.provider?.trim() || "antigravity";
    const configuredModel =
      overrides?.smallLocalModel?.trim() ||
      factoryConfig.providers.antigravity.model?.trim() ||
      null;
    const bridgePriority =
      input.antigravityBridgeModelPriority !== undefined &&
      input.antigravityBridgeModelPriority.length > 0
        ? [...input.antigravityBridgeModelPriority]
        : configuredModel !== null
          ? [configuredModel]
          : null;

    return {
      ruleId: "TIER_SMALL_LOCAL_ANTIGRAVITY",
      kind,
      complexity,
      handler,
      tier: "small_local_tier",
      usesLlm: true,
      provider,
      selectedModel: configuredModel,
      antigravityModelPriority: bridgePriority,
      promptCachingEnabled: factoryConfig.providers.antigravity.promptCaching,
      modelConfigured: bridgePriority !== null && bridgePriority.length > 0,
      chainedSecondLlm: false,
      reason:
        bridgePriority !== null && bridgePriority.length > 0
          ? `Routed small_local task to Antigravity tier (${bridgePriority.length} configured priority model(s)); zero Codex pre-planning.`
          : "Antigravity small_local tier has no configured model or bridge priority; execution must block until configured."
    };
  }

  // 3. core_complex -> Codex SDK tier (uses configured model; never hard-coded).
  if (kind === "code_scene" && complexity === "core_complex" && handler === "codex") {
    const provider = factoryConfig.providers.codex.provider?.trim() || "openai";
    const selectedModel =
      overrides?.coreComplexModel?.trim() ||
      factoryConfig.providers.codex.model?.trim() ||
      null;

    return {
      ruleId: "TIER_CORE_COMPLEX_CODEX",
      kind,
      complexity,
      handler,
      tier: "core_complex_tier",
      usesLlm: true,
      provider,
      selectedModel,
      antigravityModelPriority: null,
      promptCachingEnabled: factoryConfig.providers.codex.promptCaching,
      modelConfigured: selectedModel !== null && selectedModel.length > 0,
      chainedSecondLlm: false,
      reason:
        selectedModel !== null
          ? `Routed core_complex task directly to Codex SDK tier (model="${selectedModel}"); zero Antigravity chaining.`
          : "Codex core_complex tier has no configured model in factoryConfig.providers.codex.model; execution must block until configured."
    };
  }

  throw new PromptTierError(
    `Unsupported or mismatched task tier classification (kind="${kind}", complexity="${complexity}", handler="${handler}"); failing closed without LLM reclassification.`
  );
}
