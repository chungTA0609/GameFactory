import {
  isDeterministicHandler,
  REVIEW_GATE_MODES,
  type ReviewGateMode
} from "@game-factory/contracts";
import type { StaticCheckStatus, TaskRecord, TaskState } from "../repositories/types.js";
import { WorkflowError } from "./errors.js";
import {
  ALLOWED_TASK_TRANSITIONS,
  type DependencyReleaseEligibility,
  type FeatureCompletionCheckInput,
  type FeatureCompletionEligibility,
  type RetryBudgetSnapshot,
  type RetryPolicyDecision
} from "./types.js";

const FORBIDDEN_AI_ACTORS = new Set([
  "ai",
  "llm",
  "bot",
  "agent",
  "codex",
  "antigravity",
  "system",
  "auto"
]);

const MUTABLE_REVISION_ALIASES = new Set([
  "latest",
  "head",
  "current",
  "main",
  "master",
  "default",
  "draft",
  "wip",
  "unapproved"
]);

export function isTransitionAllowed(from: TaskState, to: TaskState): boolean {
  return ALLOWED_TASK_TRANSITIONS[from].includes(to);
}

export function assertTransitionAllowed(
  from: TaskState,
  to: TaskState,
  context: { readonly taskId?: string; readonly attemptId?: string } = {}
): void {
  if (!isTransitionAllowed(from, to)) {
    throw new WorkflowError(
      "WF_INVALID_TRANSITION",
      `Transition "${from}" -> "${to}" is forbidden by the approved workflow state machine.`,
      {
        ...context,
        fromState: from,
        toState: to
      }
    );
  }
}

export function assertValidReviewGateMode(mode: unknown): ReviewGateMode {
  if (typeof mode !== "string" || !(REVIEW_GATE_MODES as readonly string[]).includes(mode)) {
    throw new WorkflowError(
      "WF_INVALID_REVIEW_GATE_MODE",
      `review_gate_mode must be "per_task" or "milestone_only" (received ${JSON.stringify(mode)}).`
    );
  }
  return mode as ReviewGateMode;
}

export function assertHumanReviewActor(actor: string): string {
  const trimmed = actor.trim();
  if (trimmed.length === 0 || FORBIDDEN_AI_ACTORS.has(trimmed.toLowerCase())) {
    throw new WorkflowError(
      "WF_UNAUTHORIZED_ACTOR",
      `Actor "${actor}" is not authorized for human approval/review actions (ADR-11).`
    );
  }
  return trimmed;
}

export function assertImmutableRevisionValue(specRevision: string, specRevisionId?: string): void {
  const trimmed = specRevision.trim();
  if (trimmed.length === 0 || MUTABLE_REVISION_ALIASES.has(trimmed.toLowerCase())) {
    throw new WorkflowError(
      "WF_STALE_SPEC_REVISION",
      `Mutable or empty spec revision "${specRevision}" is forbidden; approvals and transitions must reference an exact immutable revision.`,
      {
        ...(specRevisionId !== undefined ? { specRevisionId } : {}),
        specRevision
      }
    );
  }
}

/**
 * Deterministic retry/block policy from Failed state (ADR-09):
 * - Deterministic handlers allow 0 compile retries -> Failed -> Blocked.
 * - LLM handlers allow at most 1-2 compile retries and must remain within hard
 *   token/turn budgets and recoverable status to return Failed -> Ready; otherwise Blocked.
 */
export function evaluateFailedRetryPolicy(input: RetryBudgetSnapshot): RetryPolicyDecision {
  if (input.recoverable === false) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: "Failure marked non-recoverable; transitioning to Blocked."
    };
  }

  if (input.staticCheckStatus === "blocked") {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason:
        'Static Check status is "blocked" (environment, verification, or lease blocker); automatic compile retries are forbidden until the blocker is resolved.'
    };
  }

  if (isDeterministicHandler(input.handler)) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: `Deterministic handler "${input.handler}" does not use LLM compile retries; transitioning to Blocked.`
    };
  }

  const effectiveMaxRetries = Math.min(Math.max(input.maxCompileRetries, 0), 2);
  if (effectiveMaxRetries < 1 || effectiveMaxRetries > 2) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: `Configured compile_retries (${input.maxCompileRetries}) violates ADR-09 (must be 1 or 2); transitioning to Blocked.`
    };
  }

  if (input.compileRetriesUsed >= effectiveMaxRetries) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: `Compile retry limit reached (${input.compileRetriesUsed}/${effectiveMaxRetries}); transitioning to Blocked.`
    };
  }

  if (!Number.isInteger(input.maxTokens) || input.maxTokens <= 0) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: "Invalid or unconfigured max_tokens budget; transitioning to Blocked."
    };
  }

  if (!Number.isInteger(input.maxTurns) || input.maxTurns <= 0) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: "Invalid or unconfigured max_turns budget; transitioning to Blocked."
    };
  }

  if (input.tokensUsed !== undefined && input.tokensUsed >= input.maxTokens) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: `Current-cycle token budget exhausted (${input.tokensUsed}/${input.maxTokens}); transitioning to Blocked.`
    };
  }

  if (input.turnsUsed !== undefined && input.turnsUsed >= input.maxTurns) {
    return {
      canRetry: false,
      targetState: "Blocked",
      reason: `Current-cycle turn budget exhausted (${input.turnsUsed}/${input.maxTurns}); transitioning to Blocked.`
    };
  }

  if (input.taskLifetimeMaxTokens !== undefined) {
    if (!Number.isInteger(input.taskLifetimeMaxTokens) || input.taskLifetimeMaxTokens <= 0) {
      return {
        canRetry: false,
        targetState: "Blocked",
        reason: "Invalid task_lifetime_max_tokens budget; transitioning to Blocked."
      };
    }
    if (input.taskLifetimeTokensUsed === undefined) {
      return {
        canRetry: false,
        targetState: "Blocked",
        reason:
          "Task-lifetime token cap is configured without task-lifetime usage accounting; failing closed to Blocked."
      };
    }
    if (input.taskLifetimeTokensUsed >= input.taskLifetimeMaxTokens) {
      return {
        canRetry: false,
        targetState: "Blocked",
        reason: `Task-lifetime token budget exhausted (${input.taskLifetimeTokensUsed}/${input.taskLifetimeMaxTokens}); transitioning to Blocked.`
      };
    }
  }

  if (input.taskLifetimeMaxTurns !== undefined) {
    if (!Number.isInteger(input.taskLifetimeMaxTurns) || input.taskLifetimeMaxTurns <= 0) {
      return {
        canRetry: false,
        targetState: "Blocked",
        reason: "Invalid task_lifetime_max_turns budget; transitioning to Blocked."
      };
    }
    if (input.taskLifetimeTurnsUsed === undefined) {
      return {
        canRetry: false,
        targetState: "Blocked",
        reason:
          "Task-lifetime turn cap is configured without task-lifetime usage accounting; failing closed to Blocked."
      };
    }
    if (input.taskLifetimeTurnsUsed >= input.taskLifetimeMaxTurns) {
      return {
        canRetry: false,
        targetState: "Blocked",
        reason: `Task-lifetime turn budget exhausted (${input.taskLifetimeTurnsUsed}/${input.taskLifetimeMaxTurns}); transitioning to Blocked.`
      };
    }
  }

  return {
    canRetry: true,
    targetState: "Ready",
    reason: `Retry permitted (${input.compileRetriesUsed + 1}/${effectiveMaxRetries} compile retries within token/turn bounds).`
  };
}

/**
 * Pure predicate consumed by future FCT-P0-06 scheduler to determine whether a task
 * releases downstream DAG dependencies without ever fabricating a human approval:
 * - per_task: ONLY tasks in Completed (explicitly human-approved) release dependencies.
 * - milestone_only:
 *   - Milestone / end-of-feature tasks MUST reach Completed (explicit human approval).
 *   - Non-milestone tasks release dependencies once Static Check has passed (Human Review
 *     with staticCheckStatus === "pass") OR if explicitly Completed.
 */
export function evaluateDependencyReleaseEligibility(
  task: Pick<
    TaskRecord,
    | "id"
    | "currentState"
    | "staticCheckStatus"
    | "isMilestone"
    | "isEndOfFeature"
    | "requiresHumanReview"
  >,
  reviewGateMode: ReviewGateMode
): DependencyReleaseEligibility {
  const mode = assertValidReviewGateMode(reviewGateMode);
  const isMilestoneGate = task.isMilestone || task.isEndOfFeature;
  const requiresIndividualHumanReview = mode === "per_task" || isMilestoneGate;

  if (task.currentState === "Completed") {
    return {
      taskId: task.id,
      reviewGateMode: mode,
      isMilestoneGate,
      currentState: task.currentState,
      staticCheckStatus: task.staticCheckStatus,
      dependencyReleasable: true,
      requiresIndividualHumanReview,
      reason: "Task is Completed after explicit human approval."
    };
  }

  if (
    mode === "milestone_only" &&
    !isMilestoneGate &&
    task.currentState === "Human Review" &&
    task.staticCheckStatus === "pass"
  ) {
    return {
      taskId: task.id,
      reviewGateMode: mode,
      isMilestoneGate,
      currentState: task.currentState,
      staticCheckStatus: task.staticCheckStatus,
      dependencyReleasable: true,
      requiresIndividualHumanReview: false,
      reason:
        "Non-milestone task passed Static Check under milestone_only; dependencies are releasable without fabricating individual human approval."
    };
  }

  const waitingReason = requiresIndividualHumanReview
    ? `Task requires explicit Human Review approval under "${mode}" before releasing dependencies (current state: ${task.currentState}).`
    : `Task has not yet passed Static Check (current state: ${task.currentState}, staticCheckStatus: ${task.staticCheckStatus ?? "none"}).`;

  return {
    taskId: task.id,
    reviewGateMode: mode,
    isMilestoneGate,
    currentState: task.currentState,
    staticCheckStatus: task.staticCheckStatus,
    dependencyReleasable: false,
    requiresIndividualHumanReview,
    reason: waitingReason
  };
}

/**
 * Pure deterministic guard for feature completion and release eligibility.
 * Static Check PASS alone is NEVER sufficient for feature completion or release.
 */
export function evaluateFeatureCompletionEligibility(
  input: FeatureCompletionCheckInput
): FeatureCompletionEligibility {
  const mode = assertValidReviewGateMode(input.reviewGateMode);
  const blockingReasons: string[] = [];

  const specApproved =
    input.specApproval !== undefined &&
    input.specApproval.decision === "approved" &&
    input.specApproval.specRevisionId === input.specRevisionId &&
    input.specApproval.specRevision === input.specRevision &&
    input.specApproval.snapshotHash === input.snapshotHash;

  if (!specApproved) {
    blockingReasons.push(
      `Immutable spec revision "${input.specRevision}" (${input.snapshotHash}) has no matching human approval record.`
    );
  }

  if (input.tasks.length === 0) {
    blockingReasons.push("Feature has no tasks bound to the spec revision.");
  }

  const approvedMilestoneTaskIds: string[] = [];
  const pendingMilestoneTaskIds: string[] = [];

  for (const task of input.tasks) {
    const isMilestoneGate = task.isMilestone || task.isEndOfFeature;
    const hasHumanApprove = input.humanApprovedTaskIds.has(task.id);

    if (isMilestoneGate) {
      if (task.currentState === "Completed" && hasHumanApprove) {
        approvedMilestoneTaskIds.push(task.id);
      } else {
        pendingMilestoneTaskIds.push(task.id);
        blockingReasons.push(
          `Milestone/end-of-feature task "${task.taskKey}" requires explicit Human Review approval (state=${task.currentState}, humanApproved=${String(hasHumanApprove)}).`
        );
      }
      continue;
    }

    if (mode === "per_task") {
      if (task.currentState !== "Completed" || !hasHumanApprove) {
        blockingReasons.push(
          `Task "${task.taskKey}" must reach Completed via explicit human approval under review_gate_mode="per_task" (state=${task.currentState}).`
        );
      }
    } else {
      const staticCleared =
        task.currentState === "Completed" ||
        (task.currentState === "Human Review" && task.staticCheckStatus === "pass");
      if (!staticCleared) {
        blockingReasons.push(
          `Non-milestone task "${task.taskKey}" has not cleared Static Check (state=${task.currentState}, staticCheckStatus=${task.staticCheckStatus ?? "none"}).`
        );
      }
    }
  }

  if (mode === "milestone_only" && approvedMilestoneTaskIds.length === 0) {
    blockingReasons.push(
      'Under review_gate_mode="milestone_only", at least one human-approved milestone or end-of-feature task is required before feature completion.'
    );
  }

  const eligible = blockingReasons.length === 0;
  return {
    featureRecordId: input.featureRecordId,
    specRevisionId: input.specRevisionId,
    reviewGateMode: mode,
    specApproved,
    eligibleForCompletion: eligible,
    eligibleForRelease: eligible,
    blockingReasons,
    approvedMilestoneTaskIds,
    pendingMilestoneTaskIds
  };
}

export function isStaticCheckPass(status: StaticCheckStatus): boolean {
  return status === "pass";
}
