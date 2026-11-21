import {
  RUNTIME_TASK_HANDLERS,
  type RuntimeTaskHandler
} from "@game-factory/contracts";
import { validateTaskBudgetForReady } from "../config/policy.js";
import type {
  DispatchRoutingRuleId,
  DispatchTargetRoute,
  EvaluateTaskRouteInput,
  RoutingDecisionRecord
} from "./types.js";

const KNOWN_RUNTIME_HANDLERS = new Set<string>(RUNTIME_TASK_HANDLERS);

interface RuleTableMatch {
  readonly ruleId: DispatchRoutingRuleId;
  readonly targetRoute: DispatchTargetRoute;
  readonly usesLlm: boolean;
  readonly reason: string;
}

function matchRoutingRuleTable(
  kind: string,
  complexity: string,
  handler: RuntimeTaskHandler
): RuleTableMatch | null {
  if (kind === "asset" && complexity === "deterministic" && handler === "asset_script") {
    return {
      ruleId: "ROUTE_ASSET_SCRIPT",
      targetRoute: "asset_pipeline",
      usesLlm: false,
      reason:
        "Deterministic asset task matched ROUTE_ASSET_SCRIPT -> zero-LLM Asset Pipeline (0 LLM tokens)."
    };
  }
  if (kind === "build" && complexity === "deterministic" && handler === "ci_build") {
    return {
      ruleId: "ROUTE_CI_BUILD",
      targetRoute: "ci_build",
      usesLlm: false,
      reason:
        "Deterministic build task matched ROUTE_CI_BUILD -> zero-LLM CI/Unity build handler (0 LLM tokens)."
    };
  }
  if (kind === "code_scene" && complexity === "small_local" && handler === "antigravity") {
    return {
      ruleId: "ROUTE_SMALL_LOCAL_ANTIGRAVITY",
      targetRoute: "antigravity_mcp",
      usesLlm: true,
      reason:
        "Small local code/scene task matched ROUTE_SMALL_LOCAL_ANTIGRAVITY -> single-worker Antigravity MCP adapter (no Codex chaining)."
    };
  }
  if (kind === "code_scene" && complexity === "core_complex" && handler === "codex") {
    return {
      ruleId: "ROUTE_CORE_COMPLEX_CODEX",
      targetRoute: "codex_sdk",
      usesLlm: true,
      reason:
        "Core complex code/scene task matched ROUTE_CORE_COMPLEX_CODEX -> single-worker Codex SDK adapter (no Antigravity chaining)."
    };
  }
  return null;
}

/**
 * Pure, deterministic, 0-LLM Control Plane routing rule evaluator (FCT-P1-09).
 *
 * Guarantees:
 * - Zero LLM tokens used for routing (ADR-01).
 * - Strict 1:1 rule mapping for `(kind, complexity, handler)`.
 * - Unknown handlers, mismatched classifications, empty scopes, or invalid budgets
 *   are blocked fail-closed BEFORE any worker/provider is invoked.
 * - NEVER silently reroutes unknown or Antigravity tasks to Codex.
 */
export function evaluateDeterministicTaskRoute(
  input: EvaluateTaskRouteInput
): RoutingDecisionRecord {
  const { task, specRevision } = input;
  const decidedAtUtc = input.nowUtc ?? new Date().toISOString();

  const base = {
    llmTokensUsedForRouting: 0 as const,
    taskId: task.id,
    taskKey: task.taskKey,
    featureRecordId: task.featureRecordId,
    specRevisionId: task.specRevisionId,
    specRevision,
    kind: String(task.kind),
    complexity: String(task.complexity),
    handler: String(task.handler),
    decidedAtUtc
  };

  if (!Array.isArray(task.scope) || task.scope.length === 0) {
    return {
      ...base,
      ruleId: "ROUTE_EMPTY_SCOPE_BLOCKED",
      allowed: false,
      targetRoute: "blocked",
      usesLlm: false,
      reason: `Task "${task.taskKey}" has an empty scope allowlist; blocking fail-closed before dispatch.`
    };
  }

  if (!KNOWN_RUNTIME_HANDLERS.has(String(task.handler))) {
    return {
      ...base,
      ruleId: "ROUTE_UNKNOWN_HANDLER_BLOCKED",
      allowed: false,
      targetRoute: "blocked",
      usesLlm: false,
      reason: `Task "${task.taskKey}" specifies unknown/non-runtime handler "${String(task.handler)}"; blocking fail-closed (never silently rerouted to Codex).`
    };
  }

  const runtimeHandler = task.handler as RuntimeTaskHandler;
  const matched = matchRoutingRuleTable(
    String(task.kind),
    String(task.complexity),
    runtimeHandler
  );
  if (matched === null) {
    return {
      ...base,
      ruleId: "ROUTE_INVALID_CLASSIFICATION_BLOCKED",
      allowed: false,
      targetRoute: "blocked",
      usesLlm: false,
      reason: `Task "${task.taskKey}" has invalid routing classification (kind="${String(task.kind)}", complexity="${String(task.complexity)}", handler="${runtimeHandler}"); blocking fail-closed.`
    };
  }

  const budgetIssues = validateTaskBudgetForReady({
    handler: runtimeHandler,
    maxTokens: task.maxTokens,
    maxTurns: task.maxTurns,
    compileRetries: task.compileRetries
  });
  if (budgetIssues.length > 0) {
    return {
      ...base,
      ruleId: "ROUTE_INVALID_BUDGET_BLOCKED",
      allowed: false,
      targetRoute: "blocked",
      usesLlm: false,
      reason: `Task "${task.taskKey}" failed budget validation prior to dispatch: ${budgetIssues.map((issue) => `${issue.code}: ${issue.message}`).join("; ")}`
    };
  }

  return {
    ...base,
    ruleId: matched.ruleId,
    allowed: true,
    targetRoute: matched.targetRoute,
    usesLlm: matched.usesLlm,
    reason: matched.reason
  };
}
