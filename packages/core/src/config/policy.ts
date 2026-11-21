import { createIssue, FactoryConfigError, type ConfigIssue } from "./errors.js";
import { isPlaceholderSecretOrValue } from "./secrets.js";
import {
  DETERMINISTIC_HANDLERS,
  REVIEW_GATE_MODES,
  type ConfigValidationStage,
  type DeterministicHandler,
  type ReviewGateConfig,
  type ReviewGateMode,
  type RoutingPolicyConfig,
  type TaskBudgetPolicyInput,
  type TaskHandler,
  type ToolAllowlistsConfig
} from "./types.js";

export const ALLOWED_LLM_COMPILE_RETRIES = [1, 2] as const;

const VALID_TOOL_ID_PATTERN = /^[a-zA-Z0-9._:/-]+$/;

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isDeterministicHandler(handler: TaskHandler): handler is DeterministicHandler {
  return (DETERMINISTIC_HANDLERS as readonly string[]).includes(handler);
}

export function validateReviewGateInput(
  rawMode: unknown,
  rawRequireSpecApproval: unknown,
  rawRequireHumanReleaseApproval: unknown,
  stage: ConfigValidationStage = "global"
): { reviewGate?: ReviewGateConfig; issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = [];

  let mode: ReviewGateMode = "per_task";
  if (rawMode !== undefined) {
    if (typeof rawMode !== "string" || !(REVIEW_GATE_MODES as readonly string[]).includes(rawMode)) {
      issues.push(
        createIssue(
          "CFG_INVALID_REVIEW_GATE_MODE",
          "reviewGate.mode",
          stage,
          `review_gate_mode must be exactly "per_task" or "milestone_only" (received ${JSON.stringify(rawMode)}).`
        )
      );
    } else {
      mode = rawMode as ReviewGateMode;
    }
  }

  if (rawRequireSpecApproval !== undefined && rawRequireSpecApproval !== true) {
    issues.push(
      createIssue(
        "CFG_SPEC_APPROVAL_MANDATORY",
        "reviewGate.requireSpecApprovalBeforeProduction",
        stage,
        "Mandatory human approval of the exact spec revision before production cannot be disabled under either per_task or milestone_only."
      )
    );
  }

  if (rawRequireHumanReleaseApproval !== undefined && rawRequireHumanReleaseApproval !== true) {
    issues.push(
      createIssue(
        "CFG_RELEASE_APPROVAL_MANDATORY",
        "reviewGate.requireHumanReleaseApproval",
        stage,
        "Mandatory human approval before production release/signing cannot be disabled (ADR-11)."
      )
    );
  }

  if (issues.length > 0) {
    return { issues };
  }

  return {
    reviewGate: {
      mode,
      requireSpecApprovalBeforeProduction: true,
      requireHumanReleaseApproval: true
    },
    issues
  };
}

/**
 * Validates per-task budget and retry policy before a task may transition to Ready.
 * - Deterministic handlers must use 0 LLM tokens, 0 LLM turns, and 0 LLM compile retries.
 * - LLM coding handlers (antigravity, codex) require positive integer maxTokens/maxTurns
 *   and compileRetries strictly equal to 1 or 2.
 * - spec_generator requires positive integer maxTokens/maxTurns and compileRetries === 0.
 */
export function validateTaskBudgetForReady(
  input: TaskBudgetPolicyInput,
  pathPrefix = "task",
  stage: ConfigValidationStage = "global"
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];

  if (isDeterministicHandler(input.handler)) {
    if (input.maxTokens !== 0) {
      issues.push(
        createIssue(
          "CFG_DETERMINISTIC_LLM_BUDGET_FORBIDDEN",
          `${pathPrefix}.maxTokens`,
          stage,
          `Deterministic handler "${input.handler}" must have max_tokens = 0 (0 LLM tokens).`
        )
      );
    }
    if (input.maxTurns !== 0) {
      issues.push(
        createIssue(
          "CFG_DETERMINISTIC_LLM_BUDGET_FORBIDDEN",
          `${pathPrefix}.maxTurns`,
          stage,
          `Deterministic handler "${input.handler}" must have max_turns = 0 (0 LLM turns).`
        )
      );
    }
    if (input.compileRetries !== 0) {
      issues.push(
        createIssue(
          "CFG_INVALID_COMPILE_RETRIES",
          `${pathPrefix}.compileRetries`,
          stage,
          `Deterministic handler "${input.handler}" must have compile_retries = 0.`
        )
      );
    }
    return issues;
  }

  if (!isPositiveInteger(input.maxTokens)) {
    issues.push(
      createIssue(
        "CFG_INVALID_LLM_BUDGET",
        `${pathPrefix}.maxTokens`,
        stage,
        `LLM handler "${input.handler}" requires a positive integer max_tokens before becoming Ready.`
      )
    );
  }

  if (!isPositiveInteger(input.maxTurns)) {
    issues.push(
      createIssue(
        "CFG_INVALID_LLM_BUDGET",
        `${pathPrefix}.maxTurns`,
        stage,
        `LLM handler "${input.handler}" requires a positive integer max_turns before becoming Ready.`
      )
    );
  }

  if (input.handler === "spec_generator") {
    if (input.compileRetries !== undefined && input.compileRetries !== 0) {
      issues.push(
        createIssue(
          "CFG_INVALID_COMPILE_RETRIES",
          `${pathPrefix}.compileRetries`,
          stage,
          'Handler "spec_generator" does not run compile retries; compile_retries must be 0 or omitted.'
        )
      );
    }
  } else if (input.compileRetries !== 1 && input.compileRetries !== 2) {
    issues.push(
      createIssue(
        "CFG_INVALID_COMPILE_RETRIES",
        `${pathPrefix}.compileRetries`,
        stage,
        `LLM worker handler "${input.handler}" allows compile_retries only as 1 or 2 (ADR-09).`
      )
    );
  }

  return issues;
}

export function assertTaskBudgetReady(
  input: TaskBudgetPolicyInput,
  pathPrefix = "task",
  stage: ConfigValidationStage = "global"
): void {
  const issues = validateTaskBudgetForReady(input, pathPrefix, stage);
  if (issues.length > 0) {
    throw new FactoryConfigError(issues, `Task budget policy failed for handler "${input.handler}".`);
  }
}

export function validateRoutingPolicyInput(
  raw: Record<string, unknown> | undefined,
  stage: ConfigValidationStage = "global"
): { routing?: RoutingPolicyConfig; issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = [];

  let deterministicKinds: ("asset" | "build")[] = ["asset", "build"];
  if (raw !== undefined && raw["deterministicKinds"] !== undefined) {
    const kinds = raw["deterministicKinds"];
    if (!Array.isArray(kinds) || kinds.length === 0) {
      issues.push(
        createIssue(
          "CFG_INVALID_ROUTING_POLICY",
          "routing.deterministicKinds",
          stage,
          'routing.deterministicKinds must be a non-empty array containing "asset" and/or "build".'
        )
      );
    } else {
      const parsed: ("asset" | "build")[] = [];
      for (const item of kinds) {
        if (item !== "asset" && item !== "build") {
          issues.push(
            createIssue(
              "CFG_INVALID_ROUTING_POLICY",
              "routing.deterministicKinds",
              stage,
              `Unsupported deterministic kind ${JSON.stringify(item)}; allowed values: "asset", "build".`
            )
          );
        } else if (!parsed.includes(item)) {
          parsed.push(item);
        }
      }
      deterministicKinds = parsed;
    }
  }

  if (raw !== undefined && raw["disallowDualLlmChain"] !== undefined && raw["disallowDualLlmChain"] !== true) {
    issues.push(
      createIssue(
        "CFG_INVALID_ROUTING_POLICY",
        "routing.disallowDualLlmChain",
        stage,
        "ADR-06 forbids forcing tasks through both Codex and Antigravity by default; disallowDualLlmChain must be true."
      )
    );
  }

  if (
    raw !== undefined &&
    raw["onUnknownClassification"] !== undefined &&
    raw["onUnknownClassification"] !== "block"
  ) {
    issues.push(
      createIssue(
        "CFG_INVALID_ROUTING_POLICY",
        "routing.onUnknownClassification",
        stage,
        'Unknown task classifications must transition to "block" (never reclassify via an LLM).'
      )
    );
  }

  if (raw !== undefined && raw["complexityToHandler"] !== undefined) {
    const mapping = raw["complexityToHandler"];
    if (typeof mapping !== "object" || mapping === null || Array.isArray(mapping)) {
      issues.push(
        createIssue(
          "CFG_INVALID_ROUTING_POLICY",
          "routing.complexityToHandler",
          stage,
          "routing.complexityToHandler must be an object mapping complexity labels to handlers."
        )
      );
    } else {
      const mapObj = mapping as Record<string, unknown>;
      const expected: Readonly<Record<string, string>> = {
        deterministic: "asset_script",
        small_local: "antigravity",
        core_complex: "codex"
      };
      for (const key of Object.keys(mapObj)) {
        if (!(key in expected)) {
          issues.push(
            createIssue(
              "CFG_UNKNOWN_KEY",
              `routing.complexityToHandler.${key}`,
              stage,
              `Unknown complexity label "${key}" in routing.complexityToHandler.`
            )
          );
        } else if (mapObj[key] !== expected[key]) {
          issues.push(
            createIssue(
              "CFG_INVALID_ROUTING_POLICY",
              `routing.complexityToHandler.${key}`,
              stage,
              `Approved routing policy requires "${key}" -> "${expected[key]}" (ADR-06).`
            )
          );
        }
      }
    }
  }

  if (issues.length > 0) {
    return { issues };
  }

  return {
    routing: {
      deterministicKinds,
      complexityToHandler: {
        deterministic: "asset_script",
        small_local: "antigravity",
        core_complex: "codex"
      },
      disallowDualLlmChain: true,
      onUnknownClassification: "block"
    },
    issues
  };
}

export function validateToolAllowlistArray(
  raw: unknown,
  path: string,
  stage: ConfigValidationStage
): { tools: string[]; issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = [];
  if (raw === undefined || raw === null) {
    return { tools: [], issues };
  }
  if (!Array.isArray(raw)) {
    issues.push(
      createIssue(
        "CFG_INVALID_TOOL_ALLOWLIST",
        path,
        stage,
        `${path} must be an array of explicit tool identifiers.`
      )
    );
    return { tools: [], issues };
  }

  const tools: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      issues.push(
        createIssue(
          "CFG_INVALID_TOOL_ALLOWLIST",
          `${path}[${i}]`,
          stage,
          "Tool identifier must be a non-empty string."
        )
      );
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.includes("*")) {
      issues.push(
        createIssue(
          "CFG_INVALID_TOOL_ALLOWLIST",
          `${path}[${i}]`,
          stage,
          `Wildcard tool allowlist entry "${trimmed}" is forbidden; mount explicit task-specific tools only.`
        )
      );
      continue;
    }
    if (!VALID_TOOL_ID_PATTERN.test(trimmed)) {
      issues.push(
        createIssue(
          "CFG_INVALID_TOOL_ALLOWLIST",
          `${path}[${i}]`,
          stage,
          `Tool identifier "${trimmed}" contains unsupported characters.`
        )
      );
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      tools.push(trimmed);
    }
  }

  return { tools, issues };
}

export function validateToolAllowlistOverlap(
  allowlists: ToolAllowlistsConfig,
  stage: ConfigValidationStage
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const denied = new Set(allowlists.deniedTools);
  if (denied.size === 0) {
    return issues;
  }

  const buckets = ["spec_generator", "antigravity", "codex", "asset_script"] as const;
  for (const bucket of buckets) {
    for (const tool of allowlists[bucket]) {
      if (denied.has(tool)) {
        issues.push(
          createIssue(
            "CFG_INVALID_TOOL_ALLOWLIST",
            `toolAllowlists.${bucket}`,
            stage,
            `Tool "${tool}" appears in both allowlist "${bucket}" and deniedTools.`
          )
        );
      }
    }
  }
  return issues;
}

export function validateRequiredNonPlaceholderString(
  value: string | undefined,
  path: string,
  stage: ConfigValidationStage,
  description: string
): ConfigIssue | undefined {
  if (value === undefined || value.trim().length === 0) {
    return createIssue(
      "CFG_MISSING_REQUIRED",
      path,
      stage,
      `Missing required ${description} for stage "${stage}".`
    );
  }
  if (isPlaceholderSecretOrValue(value)) {
    return createIssue(
      "CFG_UNREPLACED_PLACEHOLDER",
      path,
      stage,
      `Unreplaced template placeholder for ${description} at "${path}"; set a real value before running stage "${stage}".`
    );
  }
  return undefined;
}
