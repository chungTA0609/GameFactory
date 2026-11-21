import { isDeterministicHandler } from "@game-factory/contracts";
import { validateTaskBudgetForReady } from "../config/policy.js";
import type { FactoryRepositories, ToolUsageRecord } from "../repositories/index.js";
import type { WorkflowEngine } from "../workflow/engine.js";
import { BudgetError } from "./errors.js";
import {
  PROVIDER_USAGE_CAP_NUANCE,
  type AccumulatedBudgetUsage,
  type AttemptBudgetPolicy,
  type FailureClassCategory,
  type FailureClassification,
  type HandleFailedAttemptInput,
  type HandleFailedAttemptResult,
  type PreCallBudgetCheckInput,
  type PreCallBudgetDecision,
  type RecordUsageForAttemptInput,
  type TokenMetricValue
} from "./types.js";

function validateNonNegativeIntMetric(
  value: TokenMetricValue,
  fieldName: string
): number | null {
  if (value === "unknown") {
    return null;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new BudgetError(
      "BDG_INVALID_BUDGET_POLICY",
      `Usage metric "${fieldName}" must be a non-negative integer or "unknown" (received ${String(value)}).`
    );
  }
  return value;
}

/**
 * Validates hard task/attempt budget policy before starting any worker (ADR-09).
 * - LLM handlers (`spec_generator`, `antigravity`, `codex`) MUST have positive integer
 *   `maxTokens` and `maxTurns` (and `compileRetries` in {1, 2} for workers).
 * - Deterministic handlers (`asset_script`, `static_check`, `ci_build`) MUST use 0 LLM tokens/turns.
 */
export function assertValidAttemptBudgetPolicy(policy: AttemptBudgetPolicy): void {
  const issues = validateTaskBudgetForReady({
    handler: policy.handler,
    maxTokens: policy.maxTokens,
    maxTurns: policy.maxTurns,
    compileRetries: policy.maxCompileRetries
  });
  if (issues.length > 0) {
    throw new BudgetError(
      "BDG_INVALID_BUDGET_POLICY",
      `Invalid budget policy for handler "${policy.handler}": ${issues.map((i) => `${i.code}: ${i.message}`).join("; ")}`,
      {
        handler: policy.handler,
        maxTokens: policy.maxTokens,
        maxTurns: policy.maxTurns,
        maxCompileRetries: policy.maxCompileRetries
      }
    );
  }
}

export function aggregateToolUsageRecords(
  records: readonly ToolUsageRecord[]
): AccumulatedBudgetUsage {
  let turnsUsed = 0;
  let knownInputTokens = 0;
  let knownCachedInputTokens = 0;
  let knownOutputTokens = 0;
  let hasUnknownTokenMetrics = false;

  for (const record of records) {
    turnsUsed += record.turnsUsed;
    if (record.costCategory === "llm") {
      if (record.inputTokens === null || record.outputTokens === null) {
        hasUnknownTokenMetrics = true;
      }
    }
    if (record.inputTokens !== null) {
      knownInputTokens += record.inputTokens;
    }
    if (record.cachedInputTokens !== null) {
      knownCachedInputTokens += record.cachedInputTokens;
    }
    if (record.outputTokens !== null) {
      knownOutputTokens += record.outputTokens;
    }
  }

  return {
    turnsUsed,
    knownInputTokens,
    knownCachedInputTokens,
    knownOutputTokens,
    knownTotalTokens: knownInputTokens + knownOutputTokens,
    hasUnknownTokenMetrics
  };
}

/**
 * Deterministic stop-before-next-call budget gate (ADR-09, FCT-P0-10).
 * Never allows a deterministic handler to consume LLM turns, never allows an LLM worker
 * to launch another turn once max_turns or max_tokens is reached/projected to exceed,
 * and fails closed (`stop_and_block`) if lease/budget/recovery state is unhealthy.
 */
export function evaluatePreCallBudget(input: PreCallBudgetCheckInput): PreCallBudgetDecision {
  assertValidAttemptBudgetPolicy(input.policy);

  if (input.stateHealthy === false) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: "Unknown or unhealthy budget/lease/recovery state; blocking further LLM calls fail-closed.",
      remainingTurns: 0,
      remainingTokens: "unknown",
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  if (isDeterministicHandler(input.policy.handler)) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Deterministic handler "${input.policy.handler}" uses 0 LLM tokens and 0 LLM turns; LLM invocation is forbidden (ADR-01).`,
      remainingTurns: 0,
      remainingTokens: 0,
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  const remainingTurns = Math.max(0, input.policy.maxTurns - input.accumulated.turnsUsed);
  if (input.accumulated.turnsUsed >= input.policy.maxTurns) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Turn budget exhausted (${input.accumulated.turnsUsed}/${input.policy.maxTurns}); stop before next LLM call and transition to Blocked.`,
      remainingTurns: 0,
      remainingTokens: input.accumulated.hasUnknownTokenMetrics
        ? "unknown"
        : Math.max(0, input.policy.maxTokens - input.accumulated.knownTotalTokens),
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  if (input.accumulated.knownTotalTokens >= input.policy.maxTokens) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Token budget exhausted (${input.accumulated.knownTotalTokens}/${input.policy.maxTokens}); stop before next LLM call and transition to Blocked.`,
      remainingTurns,
      remainingTokens: 0,
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  const estimate = input.estimatedNextCallTokens ?? 0;
  if (!Number.isFinite(estimate) || estimate < 0) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Invalid negative/NaN estimatedNextCallTokens (${String(estimate)}); refusing call fail-closed.`,
      remainingTurns,
      remainingTokens: "unknown",
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  if (estimate > 0 && input.accumulated.knownTotalTokens + estimate > input.policy.maxTokens) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Projected token usage (${input.accumulated.knownTotalTokens} + est ${estimate} > ${input.policy.maxTokens}) exceeds max_tokens; stop before next call.`,
      remainingTurns,
      remainingTokens: Math.max(0, input.policy.maxTokens - input.accumulated.knownTotalTokens),
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  return {
    allowed: true,
    action: "proceed",
    reason: `Within budget (${input.accumulated.turnsUsed}/${input.policy.maxTurns} turns, ${input.accumulated.knownTotalTokens}/${input.policy.maxTokens} known tokens).`,
    remainingTurns,
    remainingTokens: input.accumulated.hasUnknownTokenMetrics
      ? "unknown"
      : Math.max(0, input.policy.maxTokens - input.accumulated.knownTotalTokens),
    providerNuance: PROVIDER_USAGE_CAP_NUANCE
  };
}

/**
 * Deterministic failure classification for bounded compile retries (ADR-09).
 * Only compile/static-check errors are eligible for bounded 1-2 retries; budget exhaustion,
 * guardrail violations, lease/recovery errors, unapproved specs, auth failures, and unknown
 * fatal errors are strictly non-retryable and transition directly to Blocked.
 */
export function classifyFailureForRetry(
  category: FailureClassCategory,
  detail: string
): FailureClassification {
  switch (category) {
    case "compile_error":
    case "static_check_error":
      return {
        category,
        retryable: true,
        reason: `Recoverable ${category} eligible for bounded compile retry: ${detail}`
      };
    case "budget_exceeded":
      return {
        category,
        retryable: false,
        reason: `Non-retryable budget limit exceeded: ${detail}`
      };
    case "guardrail_violation":
      return {
        category,
        retryable: false,
        reason: `Non-retryable scope/diff/YAML guardrail violation: ${detail}`
      };
    case "lease_or_recovery_error":
      return {
        category,
        retryable: false,
        reason: `Non-retryable lease or worktree recovery safety block: ${detail}`
      };
    case "spec_unapproved":
      return {
        category,
        retryable: false,
        reason: `Non-retryable unapproved or mismatched spec revision: ${detail}`
      };
    case "provider_auth_error":
      return {
        category,
        retryable: false,
        reason: `Non-retryable provider authentication or configuration error: ${detail}`
      };
    case "unknown_fatal":
      return {
        category,
        retryable: false,
        reason: `Non-retryable fatal/unknown failure (fail-closed): ${detail}`
      };
  }
}

/**
 * Coordinates token/turn usage persistence (preserving known vs unknown provider metrics)
 * and bounded 1-2 compile retry resolution strictly through P0-05 WorkflowEngine.
 * Never mutates task states independently outside WorkflowEngine guards.
 */
export class BudgetRetryCoordinator {
  readonly #repos: FactoryRepositories;
  readonly #workflow: WorkflowEngine;

  public constructor(deps: {
    readonly repos: FactoryRepositories;
    readonly workflow: WorkflowEngine;
  }) {
    this.#repos = deps.repos;
    this.#workflow = deps.workflow;
  }

  public async recordAttemptUsage(input: RecordUsageForAttemptInput): Promise<ToolUsageRecord> {
    if (!Number.isInteger(input.metrics.turnsUsed) || input.metrics.turnsUsed < 0) {
      throw new BudgetError(
        "BDG_INVALID_BUDGET_POLICY",
        `turnsUsed must be a non-negative integer (received ${String(input.metrics.turnsUsed)}).`
      );
    }

    if (isDeterministicHandler(input.handler) && input.metrics.turnsUsed > 0) {
      throw new BudgetError(
        "BDG_INVALID_BUDGET_POLICY",
        `Deterministic handler "${input.handler}" cannot record non-zero LLM turns (${input.metrics.turnsUsed}).`
      );
    }

    const inputTokens = isDeterministicHandler(input.handler)
      ? 0
      : validateNonNegativeIntMetric(input.metrics.inputTokens, "inputTokens");
    const cachedInputTokens = isDeterministicHandler(input.handler)
      ? 0
      : validateNonNegativeIntMetric(input.metrics.cachedInputTokens, "cachedInputTokens");
    const outputTokens = isDeterministicHandler(input.handler)
      ? 0
      : validateNonNegativeIntMetric(input.metrics.outputTokens, "outputTokens");

    return this.#repos.telemetryLeases.recordToolUsage({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      costCategory: input.costCategory,
      handler: input.handler,
      provider: input.provider ?? null,
      model: input.model ?? null,
      toolName: input.toolName ?? null,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      turnsUsed: input.metrics.turnsUsed,
      estimatedCostUsd: input.metrics.estimatedCostUsd ?? null,
      executionStatus: input.executionStatus,
      durationMs: input.metrics.durationMs ?? null,
      idempotencyKey: input.idempotencyKey
    });
  }

  /**
   * Resolves a Failed task through P0-05 WorkflowEngine.resolveFailedTask:
   * - Accumulates persisted LLM usage for the task.
   * - Enforces failure recoverability, stateHealth (fail-closed), max_tokens, max_turns,
   *   and compile_retries (1-2).
   * - Delegates Failed -> Ready or Failed -> Blocked exclusively to WorkflowEngine.
   */
  public async resolveFailedAttemptWithBudget(
    input: HandleFailedAttemptInput
  ): Promise<HandleFailedAttemptResult> {
    const classification = classifyFailureForRetry(input.failureCategory, input.failureReason);
    const usageRecords = await this.#repos.telemetryLeases.listToolUsageByTask(input.taskId);
    const usage = aggregateToolUsageRecords(usageRecords);

    const forceBlockReason =
      input.stateHealthy === false
        ? `Unhealthy lease/budget/recovery state blocks retry fail-closed (${input.failureReason}).`
        : !classification.retryable
          ? classification.reason
          : undefined;

    const workflowResult = await this.#workflow.resolveFailedTask({
      taskId: input.taskId,
      failedAttemptId: input.failedAttemptId,
      expectedSpecRevisionId: input.expectedSpecRevisionId,
      expectedSpecRevision: input.expectedSpecRevision,
      expectedSnapshotHash: input.expectedSnapshotHash,
      actor: input.actor,
      tokensUsed: usage.knownTotalTokens,
      turnsUsed: usage.turnsUsed,
      recoverable: classification.retryable && input.stateHealthy !== false,
      ...(forceBlockReason !== undefined ? { forceBlockReason } : {}),
      ...(input.retryAttemptIdempotencyKey !== undefined
        ? { retryAttemptIdempotencyKey: input.retryAttemptIdempotencyKey }
        : {}),
      ...(input.beforeTaskRef !== undefined ? { beforeTaskRef: input.beforeTaskRef } : {})
    });

    return {
      classification,
      usage,
      workflowResult
    };
  }
}
