import { isDeterministicHandler } from "@game-factory/contracts";
import { validateTaskBudgetForReady } from "../config/policy.js";
import type {
  FactoryRepositories,
  SqlExecutor,
  TaskAttemptRecord,
  ToolUsageRecord
} from "../repositories/index.js";
import type { WorkflowEngine } from "../workflow/engine.js";
import { BudgetError } from "./errors.js";
import {
  PROVIDER_USAGE_CAP_NUANCE,
  type AccumulatedBudgetUsage,
  type AttemptBudgetPolicy,
  type BudgetCycleBoundary,
  type FailureClassCategory,
  type FailureClassification,
  type HandleFailedAttemptInput,
  type HandleFailedAttemptResult,
  type PreCallBudgetCheckInput,
  type PreCallBudgetDecision,
  type RecordUsageForAttemptInput,
  type TaskBudgetUsageSummary,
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
 * Validates hard task/cycle/lifetime budget policy before starting any worker (ADR-09).
 * - LLM handlers (`spec_generator`, `antigravity`, `codex`) MUST have positive integer
 *   `maxTokens` and `maxTurns` (and `compileRetries` in {1, 2} for workers).
 * - Deterministic handlers (`asset_script`, `static_check`, `ci_build`) MUST use 0 LLM tokens/turns.
 * - Optional explicit `taskLifetimeMaxTokens` / `taskLifetimeMaxTurns` must be valid ceilings.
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

  if (policy.taskLifetimeMaxTokens !== undefined) {
    const expectedMin = isDeterministicHandler(policy.handler) ? 0 : policy.maxTokens;
    const valid = isDeterministicHandler(policy.handler)
      ? policy.taskLifetimeMaxTokens === 0
      : Number.isInteger(policy.taskLifetimeMaxTokens) &&
        policy.taskLifetimeMaxTokens >= expectedMin;
    if (!valid) {
      throw new BudgetError(
        "BDG_INVALID_BUDGET_POLICY",
        `taskLifetimeMaxTokens (${String(policy.taskLifetimeMaxTokens)}) must be ${isDeterministicHandler(policy.handler) ? "0 for deterministic handlers" : `an integer >= maxTokens (${policy.maxTokens})`}.`,
        { handler: policy.handler, maxTokens: policy.maxTokens }
      );
    }
  }

  if (policy.taskLifetimeMaxTurns !== undefined) {
    const expectedMin = isDeterministicHandler(policy.handler) ? 0 : policy.maxTurns;
    const valid = isDeterministicHandler(policy.handler)
      ? policy.taskLifetimeMaxTurns === 0
      : Number.isInteger(policy.taskLifetimeMaxTurns) &&
        policy.taskLifetimeMaxTurns >= expectedMin;
    if (!valid) {
      throw new BudgetError(
        "BDG_INVALID_BUDGET_POLICY",
        `taskLifetimeMaxTurns (${String(policy.taskLifetimeMaxTurns)}) must be ${isDeterministicHandler(policy.handler) ? "0 for deterministic handlers" : `an integer >= maxTurns (${policy.maxTurns})`}.`,
        { handler: policy.handler, maxTurns: policy.maxTurns }
      );
    }
  }
}

/**
 * Deterministic initial/rework cycle boundary resolver shared by `BudgetRetryCoordinator`
 * and `WorkflowEngine.resolveFailedTask`.
 *
 * Cycle rules:
 * - An `initial` or `rework` attempt starts a new cycle.
 * - Subsequent `compile_retry` attempts belong to that cycle until the next human-authorized `rework`.
 * - Historical cycles prior to the latest `rework` are excluded from current-cycle usage.
 */
export function resolveBudgetCycleAttempts(params: {
  readonly taskId: string;
  readonly targetAttemptId: string;
  readonly expectedSpecRevisionId?: string;
  readonly attempts: readonly TaskAttemptRecord[];
}): BudgetCycleBoundary {
  const ordered = [...params.attempts].sort((a, b) => a.attemptNumber - b.attemptNumber);
  const targetIndex = ordered.findIndex((attempt) => attempt.id === params.targetAttemptId);
  if (targetIndex === -1) {
    throw new BudgetError(
      "BDG_UNKNOWN_STATE_BLOCKED",
      `Target attempt "${params.targetAttemptId}" was not found for task "${params.taskId}"; refusing ambiguous budget cycle evaluation.`,
      { taskId: params.taskId, attemptId: params.targetAttemptId }
    );
  }

  const targetAttempt = ordered[targetIndex]!;
  if (targetAttempt.taskId !== params.taskId) {
    throw new BudgetError(
      "BDG_UNKNOWN_STATE_BLOCKED",
      `Attempt "${targetAttempt.id}" belongs to task "${targetAttempt.taskId}", not "${params.taskId}".`,
      { taskId: params.taskId, attemptId: targetAttempt.id }
    );
  }
  if (
    params.expectedSpecRevisionId !== undefined &&
    targetAttempt.specRevisionId !== params.expectedSpecRevisionId
  ) {
    throw new BudgetError(
      "BDG_UNKNOWN_STATE_BLOCKED",
      `Attempt "${targetAttempt.id}" belongs to spec revision "${targetAttempt.specRevisionId}", not "${params.expectedSpecRevisionId}".`,
      { taskId: params.taskId, attemptId: targetAttempt.id }
    );
  }

  let cycleStartIndex = -1;
  for (let i = targetIndex; i >= 0; i -= 1) {
    const candidate = ordered[i]!;
    if (
      candidate.taskId === params.taskId &&
      candidate.specRevisionId === targetAttempt.specRevisionId &&
      (candidate.attemptKind === "initial" || candidate.attemptKind === "rework")
    ) {
      cycleStartIndex = i;
      break;
    }
  }

  if (cycleStartIndex === -1) {
    throw new BudgetError(
      "BDG_UNKNOWN_STATE_BLOCKED",
      `No originating "initial" or "rework" attempt found at or before attempt "${targetAttempt.id}" (#${targetAttempt.attemptNumber}) for task "${params.taskId}".`,
      { taskId: params.taskId, attemptId: targetAttempt.id }
    );
  }

  const cycleStart = ordered[cycleStartIndex]!;
  const cycleAttemptIds: string[] = [];
  let compileRetriesUsedInCycle = 0;

  for (let i = cycleStartIndex; i <= targetIndex; i += 1) {
    const member = ordered[i]!;
    if (
      member.taskId !== params.taskId ||
      member.specRevisionId !== targetAttempt.specRevisionId
    ) {
      continue;
    }
    if (i > cycleStartIndex && member.attemptKind !== "compile_retry") {
      throw new BudgetError(
        "BDG_UNKNOWN_STATE_BLOCKED",
        `Unexpected attempt kind "${member.attemptKind}" (#${member.attemptNumber}) inside active cycle starting at #${cycleStart.attemptNumber}.`,
        { taskId: params.taskId, attemptId: member.id }
      );
    }
    cycleAttemptIds.push(member.id);
    if (member.attemptKind === "compile_retry") {
      compileRetriesUsedInCycle += 1;
    }
  }

  return {
    taskId: params.taskId,
    specRevisionId: targetAttempt.specRevisionId,
    targetAttemptId: targetAttempt.id,
    targetAttemptNumber: targetAttempt.attemptNumber,
    cycleStartAttemptId: cycleStart.id,
    cycleStartAttemptNumber: cycleStart.attemptNumber,
    cycleOriginKind: cycleStart.attemptKind === "rework" ? "rework" : "initial",
    cycleAttemptIds,
    compileRetriesUsedInCycle
  };
}

/**
 * Aggregates persisted LLM usage records while preserving NULL ("unknown") provider
 * metrics from migration 0003 (never fabricating 0 for unavailable provider metrics).
 * Non-LLM cost categories (`asset_api`, `build_infra`) never distort LLM token/turn budgets.
 */
export function aggregateToolUsageRecords(
  records: readonly ToolUsageRecord[]
): AccumulatedBudgetUsage {
  let turnsUsed = 0;
  let knownInputTokens = 0;
  let knownCachedInputTokens = 0;
  let knownOutputTokens = 0;
  let hasUnknownTokenMetrics = false;

  for (const record of records) {
    if (record.costCategory !== "llm") {
      continue;
    }
    turnsUsed += record.turnsUsed;
    if (record.inputTokens === null || record.outputTokens === null) {
      hasUnknownTokenMetrics = true;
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
 * - Never allows a deterministic handler to consume LLM turns/tokens.
 * - Enforces current-cycle `maxTurns` and `maxTokens` (plus next-call estimate).
 * - Also enforces explicit `taskLifetimeMaxTurns` / `taskLifetimeMaxTokens` when configured.
 * - Fails closed (`stop_and_block`) if lease/budget/recovery state is unhealthy.
 * - Preserves `"unknown"` remainingTokens when provider token metrics are unavailable.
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

  const cycleRemainingTurns = Math.max(0, input.policy.maxTurns - input.accumulated.turnsUsed);
  const cycleRemainingKnownTokens = Math.max(
    0,
    input.policy.maxTokens - input.accumulated.knownTotalTokens
  );

  if (input.accumulated.turnsUsed >= input.policy.maxTurns) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Current-cycle turn budget exhausted (${input.accumulated.turnsUsed}/${input.policy.maxTurns}); stop before next LLM call and transition to Blocked.`,
      remainingTurns: 0,
      remainingTokens: input.accumulated.hasUnknownTokenMetrics
        ? "unknown"
        : cycleRemainingKnownTokens,
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  if (input.accumulated.knownTotalTokens >= input.policy.maxTokens) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Current-cycle token budget exhausted (${input.accumulated.knownTotalTokens}/${input.policy.maxTokens}); stop before next LLM call and transition to Blocked.`,
      remainingTurns: cycleRemainingTurns,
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
      remainingTurns: cycleRemainingTurns,
      remainingTokens: "unknown",
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  if (estimate > 0 && input.accumulated.knownTotalTokens + estimate > input.policy.maxTokens) {
    return {
      allowed: false,
      action: "stop_and_block",
      reason: `Projected current-cycle token usage (${input.accumulated.knownTotalTokens} + est ${estimate} > ${input.policy.maxTokens}) exceeds max_tokens; stop before next call.`,
      remainingTurns: cycleRemainingTurns,
      remainingTokens: input.accumulated.hasUnknownTokenMetrics
        ? "unknown"
        : cycleRemainingKnownTokens,
      providerNuance: PROVIDER_USAGE_CAP_NUANCE
    };
  }

  let effectiveRemainingTurns = cycleRemainingTurns;
  let effectiveRemainingKnownTokens = cycleRemainingKnownTokens;
  let anyUnknownTokenMetrics = input.accumulated.hasUnknownTokenMetrics;

  const hasLifetimeCap =
    input.policy.taskLifetimeMaxTokens !== undefined ||
    input.policy.taskLifetimeMaxTurns !== undefined;

  if (hasLifetimeCap) {
    const lifetime = input.taskLifetimeAccumulated;
    if (lifetime === undefined) {
      return {
        allowed: false,
        action: "stop_and_block",
        reason:
          "Explicit task-lifetime budget cap is configured without task-lifetime usage accounting; blocking fail-closed.",
        remainingTurns: 0,
        remainingTokens: "unknown",
        providerNuance: PROVIDER_USAGE_CAP_NUANCE
      };
    }

    if (lifetime.hasUnknownTokenMetrics) {
      anyUnknownTokenMetrics = true;
    }

    if (input.policy.taskLifetimeMaxTurns !== undefined) {
      const lifetimeRemainingTurns = Math.max(
        0,
        input.policy.taskLifetimeMaxTurns - lifetime.turnsUsed
      );
      effectiveRemainingTurns = Math.min(effectiveRemainingTurns, lifetimeRemainingTurns);
      if (lifetime.turnsUsed >= input.policy.taskLifetimeMaxTurns) {
        return {
          allowed: false,
          action: "stop_and_block",
          reason: `Task-lifetime turn budget exhausted (${lifetime.turnsUsed}/${input.policy.taskLifetimeMaxTurns}); stop before next LLM call and transition to Blocked.`,
          remainingTurns: 0,
          remainingTokens: anyUnknownTokenMetrics ? "unknown" : effectiveRemainingKnownTokens,
          providerNuance: PROVIDER_USAGE_CAP_NUANCE
        };
      }
    }

    if (input.policy.taskLifetimeMaxTokens !== undefined) {
      const lifetimeRemainingTokens = Math.max(
        0,
        input.policy.taskLifetimeMaxTokens - lifetime.knownTotalTokens
      );
      effectiveRemainingKnownTokens = Math.min(
        effectiveRemainingKnownTokens,
        lifetimeRemainingTokens
      );
      if (lifetime.knownTotalTokens >= input.policy.taskLifetimeMaxTokens) {
        return {
          allowed: false,
          action: "stop_and_block",
          reason: `Task-lifetime token budget exhausted (${lifetime.knownTotalTokens}/${input.policy.taskLifetimeMaxTokens}); stop before next LLM call and transition to Blocked.`,
          remainingTurns: effectiveRemainingTurns,
          remainingTokens: 0,
          providerNuance: PROVIDER_USAGE_CAP_NUANCE
        };
      }
      if (
        estimate > 0 &&
        lifetime.knownTotalTokens + estimate > input.policy.taskLifetimeMaxTokens
      ) {
        return {
          allowed: false,
          action: "stop_and_block",
          reason: `Projected task-lifetime token usage (${lifetime.knownTotalTokens} + est ${estimate} > ${input.policy.taskLifetimeMaxTokens}) exceeds task_lifetime_max_tokens; stop before next call.`,
          remainingTurns: effectiveRemainingTurns,
          remainingTokens: anyUnknownTokenMetrics ? "unknown" : effectiveRemainingKnownTokens,
          providerNuance: PROVIDER_USAGE_CAP_NUANCE
        };
      }
    }
  }

  return {
    allowed: true,
    action: "proceed",
    reason: `Within current-cycle budget (${input.accumulated.turnsUsed}/${input.policy.maxTurns} turns, ${input.accumulated.knownTotalTokens}/${input.policy.maxTokens} known tokens).`,
    remainingTurns: effectiveRemainingTurns,
    remainingTokens: anyUnknownTokenMetrics ? "unknown" : effectiveRemainingKnownTokens,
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
 * Coordinates token/turn usage persistence (preserving known vs unknown provider metrics),
 * rework-cycle-scoped budget accounting, and bounded 1-2 compile retry resolution strictly
 * through P0-05 WorkflowEngine. Never mutates task states independently outside WorkflowEngine guards.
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
    if (input.attemptId.trim().length === 0) {
      throw new BudgetError(
        "BDG_INVALID_BUDGET_POLICY",
        "recordAttemptUsage requires a non-empty attemptId so usage can be attributed to its exact budget cycle.",
        { taskId: input.taskId, handler: input.handler }
      );
    }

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
   * Loads current-cycle LLM usage separately from historical task-lifetime usage,
   * anchored deterministically to the latest `initial` or `rework` attempt boundary.
   */
  public async loadTaskBudgetUsageSummary(
    input: {
      readonly taskId: string;
      readonly attemptId: string;
      readonly expectedSpecRevisionId?: string;
    },
    executor?: SqlExecutor
  ): Promise<TaskBudgetUsageSummary> {
    const attempts = await this.#repos.tasks.listAttemptsByTask(input.taskId, executor);
    const cycle = resolveBudgetCycleAttempts({
      taskId: input.taskId,
      targetAttemptId: input.attemptId,
      ...(input.expectedSpecRevisionId !== undefined
        ? { expectedSpecRevisionId: input.expectedSpecRevisionId }
        : {}),
      attempts
    });

    const [cycleRecords, taskRecords] = await Promise.all([
      this.#repos.telemetryLeases.listToolUsageByAttemptIds(cycle.cycleAttemptIds, executor),
      this.#repos.telemetryLeases.listToolUsageByTask(input.taskId, executor)
    ]);

    const unattributedLlmUsageCount = taskRecords.filter(
      (record) => record.costCategory === "llm" && record.attemptId === null
    ).length;

    return {
      cycle,
      currentCycleUsage: aggregateToolUsageRecords(cycleRecords),
      taskLifetimeUsage: aggregateToolUsageRecords(taskRecords),
      unattributedLlmUsageCount
    };
  }

  /**
   * Evaluates stop-before-next-provider-call budget eligibility for an active attempt
   * using current-cycle accumulated usage (and task-lifetime usage if lifetime caps are configured).
   */
  public async evaluatePreCallBudgetForAttempt(input: {
    readonly taskId: string;
    readonly attemptId: string;
    readonly expectedSpecRevisionId?: string;
    readonly policy: AttemptBudgetPolicy;
    readonly estimatedNextCallTokens?: number;
    readonly stateHealthy?: boolean;
  }): Promise<{ readonly decision: PreCallBudgetDecision; readonly summary: TaskBudgetUsageSummary }> {
    const summary = await this.loadTaskBudgetUsageSummary({
      taskId: input.taskId,
      attemptId: input.attemptId,
      ...(input.expectedSpecRevisionId !== undefined
        ? { expectedSpecRevisionId: input.expectedSpecRevisionId }
        : {})
    });

    const healthy = input.stateHealthy !== false && summary.unattributedLlmUsageCount === 0;
    const decision = evaluatePreCallBudget({
      policy: input.policy,
      accumulated: summary.currentCycleUsage,
      taskLifetimeAccumulated: summary.taskLifetimeUsage,
      ...(input.estimatedNextCallTokens !== undefined
        ? { estimatedNextCallTokens: input.estimatedNextCallTokens }
        : {}),
      stateHealthy: healthy
    });

    return { decision, summary };
  }

  /**
   * Resolves a Failed task through P0-05 WorkflowEngine.resolveFailedTask:
   * - Accumulates persisted LLM usage strictly within the active initial/rework cycle
   *   (separate from historical human-reviewed cycles) while also tracking task-lifetime totals.
   * - Enforces failure recoverability, stateHealth (fail-closed on unhealthy or unattributed usage),
   *   cycle max_tokens/max_turns, optional explicit task-lifetime caps, and compile_retries (1-2).
   * - Delegates Failed -> Ready or Failed -> Blocked exclusively to WorkflowEngine.
   */
  public async resolveFailedAttemptWithBudget(
    input: HandleFailedAttemptInput
  ): Promise<HandleFailedAttemptResult> {
    const classification = classifyFailureForRetry(input.failureCategory, input.failureReason);
    const summary = await this.loadTaskBudgetUsageSummary({
      taskId: input.taskId,
      attemptId: input.failedAttemptId,
      expectedSpecRevisionId: input.expectedSpecRevisionId
    });

    const hasUnattributedLlmUsage = summary.unattributedLlmUsageCount > 0;
    const effectiveStateHealthy = input.stateHealthy !== false && !hasUnattributedLlmUsage;

    const forceBlockReason =
      input.stateHealthy === false
        ? `Unhealthy lease/budget/recovery state blocks retry fail-closed (${input.failureReason}).`
        : hasUnattributedLlmUsage
          ? `Found ${summary.unattributedLlmUsageCount} unattributed LLM tool_usage_records (attempt_id IS NULL) on task "${input.taskId}"; blocking retry fail-closed.`
          : !classification.retryable
            ? classification.reason
            : undefined;

    const includeCycleTokensUsed =
      !summary.currentCycleUsage.hasUnknownTokenMetrics ||
      summary.currentCycleUsage.knownTotalTokens > 0;

    const workflowResult = await this.#workflow.resolveFailedTask({
      taskId: input.taskId,
      failedAttemptId: input.failedAttemptId,
      expectedSpecRevisionId: input.expectedSpecRevisionId,
      expectedSpecRevision: input.expectedSpecRevision,
      expectedSnapshotHash: input.expectedSnapshotHash,
      actor: input.actor,
      ...(includeCycleTokensUsed ? { tokensUsed: summary.currentCycleUsage.knownTotalTokens } : {}),
      turnsUsed: summary.currentCycleUsage.turnsUsed,
      ...(input.taskLifetimeMaxTokens !== undefined
        ? {
            taskLifetimeMaxTokens: input.taskLifetimeMaxTokens,
            taskLifetimeTokensUsed: summary.taskLifetimeUsage.knownTotalTokens
          }
        : {}),
      ...(input.taskLifetimeMaxTurns !== undefined
        ? {
            taskLifetimeMaxTurns: input.taskLifetimeMaxTurns,
            taskLifetimeTurnsUsed: summary.taskLifetimeUsage.turnsUsed
          }
        : {}),
      recoverable: classification.retryable && effectiveStateHealthy,
      ...(forceBlockReason !== undefined ? { forceBlockReason } : {}),
      ...(input.retryAttemptIdempotencyKey !== undefined
        ? { retryAttemptIdempotencyKey: input.retryAttemptIdempotencyKey }
        : {}),
      ...(input.beforeTaskRef !== undefined ? { beforeTaskRef: input.beforeTaskRef } : {})
    });

    return {
      classification,
      usage: summary.currentCycleUsage,
      cycle: summary.cycle,
      taskLifetimeUsage: summary.taskLifetimeUsage,
      workflowResult
    };
  }

  /**
   * Executes failed-attempt budget evaluation & workflow resolution strictly INSIDE an
   * existing caller-owned Phase C transaction (deferring Tier 9 `audit_events` until after
   * Tier 7 lease verification & atomic multi-lease release).
   */
  public async resolveFailedAttemptWithBudgetInTransaction(
    input: HandleFailedAttemptInput,
    tx: SqlExecutor
  ): Promise<{
    readonly classification: FailureClassification;
    readonly usage: AccumulatedBudgetUsage;
    readonly cycle: BudgetCycleBoundary;
    readonly taskLifetimeUsage: AccumulatedBudgetUsage;
    readonly workflowResult: import("../workflow/types.js").ResolveFailedTaskInTxResult;
  }> {
    const classification = classifyFailureForRetry(input.failureCategory, input.failureReason);
    const summary = await this.loadTaskBudgetUsageSummary(
      {
        taskId: input.taskId,
        attemptId: input.failedAttemptId,
        expectedSpecRevisionId: input.expectedSpecRevisionId
      },
      tx
    );

    const hasUnattributedLlmUsage = summary.unattributedLlmUsageCount > 0;
    const effectiveStateHealthy = input.stateHealthy !== false && !hasUnattributedLlmUsage;

    const forceBlockReason =
      input.stateHealthy === false
        ? `Unhealthy lease/budget/recovery state blocks retry fail-closed (${input.failureReason}).`
        : hasUnattributedLlmUsage
          ? `Found ${summary.unattributedLlmUsageCount} unattributed LLM tool_usage_records (attempt_id IS NULL) on task "${input.taskId}"; blocking retry fail-closed.`
          : !classification.retryable
            ? classification.reason
            : undefined;

    const includeCycleTokensUsed =
      !summary.currentCycleUsage.hasUnknownTokenMetrics ||
      summary.currentCycleUsage.knownTotalTokens > 0;

    const workflowResult = await this.#workflow.resolveFailedTaskInTransaction(
      {
        taskId: input.taskId,
        failedAttemptId: input.failedAttemptId,
        expectedSpecRevisionId: input.expectedSpecRevisionId,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        actor: input.actor,
        ...(includeCycleTokensUsed ? { tokensUsed: summary.currentCycleUsage.knownTotalTokens } : {}),
        turnsUsed: summary.currentCycleUsage.turnsUsed,
        ...(input.taskLifetimeMaxTokens !== undefined
          ? {
              taskLifetimeMaxTokens: input.taskLifetimeMaxTokens,
              taskLifetimeTokensUsed: summary.taskLifetimeUsage.knownTotalTokens
            }
          : {}),
        ...(input.taskLifetimeMaxTurns !== undefined
          ? {
              taskLifetimeMaxTurns: input.taskLifetimeMaxTurns,
              taskLifetimeTurnsUsed: summary.taskLifetimeUsage.turnsUsed
            }
          : {}),
        recoverable: classification.retryable && effectiveStateHealthy,
        ...(forceBlockReason !== undefined ? { forceBlockReason } : {}),
        ...(input.retryAttemptIdempotencyKey !== undefined
          ? { retryAttemptIdempotencyKey: input.retryAttemptIdempotencyKey }
          : {}),
        ...(input.beforeTaskRef !== undefined ? { beforeTaskRef: input.beforeTaskRef } : {})
      },
      tx
    );

    return {
      classification,
      usage: summary.currentCycleUsage,
      cycle: summary.cycle,
      taskLifetimeUsage: summary.taskLifetimeUsage,
      workflowResult
    };
  }
}
