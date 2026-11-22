import { normalizeFsComparisonKey, pathsEqualOrNested } from "../multi-project/isolation.js";
import { DEFAULT_GLOBAL_CONCURRENCY } from "../multi-project/types.js";
import type {
  ResourceAwareScheduleDecision,
  ResourceAwareScheduleInput,
  ResourceAwareTaskCandidate
} from "./types.js";

function normalizeScopePattern(pattern: string): string {
  return pattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/\*\*$/, "")
    .replace(/\/\*$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function scopesOverlap(scopeA: readonly string[], scopeB: readonly string[]): boolean {
  for (const rawA of scopeA) {
    const a = normalizeScopePattern(rawA);
    if (a.length === 0) {
      return true;
    }
    for (const rawB of scopeB) {
      const b = normalizeScopePattern(rawB);
      if (b.length === 0) {
        return true;
      }
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure 0-LLM Resource-Aware Deterministic Scheduler (FCT-P3-02 Section 15).
 *
 * Guarantees:
 * - Zero LLM calls for scheduling or batching.
 * - Default global concurrency remains 1 (falls back sequentially whenever safe parallelism is absent).
 * - Never batches tasks that share file scopes, worktrees, Unity Library/ caches,
 *   conflicting Unity processes, uncommitted predecessors, or cross approval/review gates.
 */
export function evaluateResourceAwareSchedulePlan(
  input: ResourceAwareScheduleInput
): ResourceAwareScheduleDecision {
  const globalLimit = Math.max(
    1,
    Math.floor(input.globalMaxConcurrency ?? DEFAULT_GLOBAL_CONCURRENCY)
  );
  const availableLeases = Math.max(0, Math.floor(input.availableLeaseSlots));
  const effectiveConcurrencyLimit = Math.min(globalLimit, availableLeases);

  const ordered = [...input.candidates].sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    const projCmp = a.projectId.localeCompare(b.projectId);
    if (projCmp !== 0) {
      return projCmp;
    }
    return a.taskKey.localeCompare(b.taskKey);
  });

  const selected: ResourceAwareTaskCandidate[] = [];
  const deferred: { readonly taskId: string; readonly taskKey: string; readonly reason: string }[] = [];

  for (const candidate of ordered) {
    if (!candidate.specApproved) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: "Spec revision is not human-approved."
      });
      continue;
    }
    if (!candidate.dependenciesSatisfied) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: "Upstream DAG dependencies are not satisfied."
      });
      continue;
    }
    if (candidate.hasUncommittedPredecessor) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: "Predecessor task changes are uncommitted; refusing concurrent execution."
      });
      continue;
    }
    if (!candidate.budgetAvailable) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: "Task budget is unavailable or exhausted."
      });
      continue;
    }
    if (candidate.reviewGateBlocked) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: "Blocked by Human Review gate boundary."
      });
      continue;
    }
    if (selected.length >= effectiveConcurrencyLimit) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: `Effective concurrency limit (${effectiveConcurrencyLimit}) reached.`
      });
      continue;
    }

    // Check pairwise isolation conflicts against all already-selected candidates.
    let conflictReason: string | null = null;
    for (const active of selected) {
      if (pathsEqualOrNested(active.canonicalWorktreePath, candidate.canonicalWorktreePath)) {
        conflictReason = `Shares or overlaps worktree with "${active.taskKey}".`;
        break;
      }
      if (
        pathsEqualOrNested(active.canonicalUnityLibraryPath, candidate.canonicalUnityLibraryPath)
      ) {
        conflictReason = `Shares mutable Unity Library/ cache with "${active.taskKey}".`;
        break;
      }
      if (
        active.projectId === candidate.projectId &&
        active.assignedSlotId === candidate.assignedSlotId
      ) {
        conflictReason = `Targets same slot "${candidate.assignedSlotId}" on project "${candidate.projectId}" as "${active.taskKey}".`;
        break;
      }
      if (
        active.projectId === candidate.projectId &&
        active.featureRecordId === candidate.featureRecordId &&
        scopesOverlap(active.scopePaths, candidate.scopePaths)
      ) {
        conflictReason = `Overlapping file scopes within the same feature as "${active.taskKey}".`;
        break;
      }
      if (
        active.requiresUnityProcess &&
        candidate.requiresUnityProcess &&
        normalizeFsComparisonKey(active.canonicalWorktreePath) ===
          normalizeFsComparisonKey(candidate.canonicalWorktreePath)
      ) {
        conflictReason = `Conflicting Unity process requirement with "${active.taskKey}".`;
        break;
      }
    }

    if (conflictReason !== null) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: conflictReason
      });
      continue;
    }

    selected.push(candidate);
  }

  return {
    llmTokensUsedForScheduling: 0,
    effectiveConcurrencyLimit,
    executionMode: selected.length > 1 ? "parallel_isolated" : "sequential",
    selected,
    deferred
  };
}
