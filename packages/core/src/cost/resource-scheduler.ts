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

function normalizeOwnershipKey(raw: string): string {
  return raw.trim().toLowerCase();
}

function resolveFeatureBranchKey(candidate: ResourceAwareTaskCandidate): string {
  if (candidate.featureBranchKey !== undefined && candidate.featureBranchKey.trim().length > 0) {
    return normalizeOwnershipKey(candidate.featureBranchKey);
  }
  return normalizeOwnershipKey(`${candidate.projectId}:${candidate.featureRecordId}`);
}

function resolveScopedSlotKey(projectId: string, slotId: string): string {
  return normalizeOwnershipKey(`${projectId}:${slotId}`);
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
 * Pure 0-LLM Resource-Aware Deterministic Scheduler (FCT-P3-02 Section 15 + P4-T13).
 *
 * Guarantees:
 * - Zero LLM calls for scheduling or batching.
 * - Planning is strictly distinct from authoritative PostgreSQL lease acquisition (`planningOnly: true`).
 * - Default global concurrency remains 1 (falls back sequentially whenever safe parallelism is absent).
 * - Accounts for BOTH active and `recovery_blocked` slot and `feature_branch` leases against
 *   `globalMaxConcurrency`.
 * - Enforces exclusive `featureBranchKey` ownership (two candidates sharing the same feature branch
 *   NEVER run concurrently even when file scopes are disjoint).
 * - Honors sticky-slot worktree affinity (`stickySlotId`) and refuses handoff while a sticky slot
 *   is `recovery_blocked` or occupied.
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

  const activeBranchSet = new Set(
    (input.activeFeatureBranchKeys ?? []).map(normalizeOwnershipKey)
  );
  const recoveryBlockedBranchSet = new Set(
    (input.recoveryBlockedFeatureBranchKeys ?? []).map(normalizeOwnershipKey)
  );
  const activeSlotSet = new Set((input.activeSlotKeys ?? []).map(normalizeOwnershipKey));
  const recoveryBlockedSlotSet = new Set(
    (input.recoveryBlockedSlotKeys ?? []).map(normalizeOwnershipKey)
  );

  const globalHoldingSlotLeasesAccounted = Math.max(
    activeSlotSet.size + recoveryBlockedSlotSet.size,
    Math.max(0, Math.floor(input.holdingSlotLeaseCount ?? 0))
  );
  const globalHoldingBranchLeasesAccounted = Math.max(
    activeBranchSet.size + recoveryBlockedBranchSet.size,
    Math.max(0, Math.floor(input.holdingBranchLeaseCount ?? 0))
  );

  const remainingGlobalSlotCapacity = Math.max(0, globalLimit - globalHoldingSlotLeasesAccounted);
  const remainingGlobalBranchCapacity = Math.max(
    0,
    globalLimit - globalHoldingBranchLeasesAccounted
  );
  const effectiveConcurrencyLimit = Math.min(
    remainingGlobalSlotCapacity,
    remainingGlobalBranchCapacity,
    availableLeases
  );

  const ordered = [...input.candidates].sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    const aStickyMatch =
      a.stickySlotId !== undefined && a.stickySlotId !== null && a.stickySlotId === a.assignedSlotId
        ? 0
        : 1;
    const bStickyMatch =
      b.stickySlotId !== undefined && b.stickySlotId !== null && b.stickySlotId === b.assignedSlotId
        ? 0
        : 1;
    if (aStickyMatch !== bStickyMatch) {
      return aStickyMatch - bStickyMatch;
    }
    const projCmp = a.projectId.localeCompare(b.projectId);
    if (projCmp !== 0) {
      return projCmp;
    }
    const keyCmp = a.taskKey.localeCompare(b.taskKey);
    if (keyCmp !== 0) {
      return keyCmp;
    }
    return a.taskId.localeCompare(b.taskId);
  });

  const selected: ResourceAwareTaskCandidate[] = [];
  const deferred: { readonly taskId: string; readonly taskKey: string; readonly reason: string }[] =
    [];
  let stickyAffinityHonored = true;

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

    const candidateBranchKey = resolveFeatureBranchKey(candidate);
    if (recoveryBlockedBranchSet.has(candidateBranchKey)) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: `Feature branch "${candidateBranchKey}" is held in recovery_blocked state; recovery required before scheduling.`
      });
      continue;
    }
    if (activeBranchSet.has(candidateBranchKey)) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: `Feature branch "${candidateBranchKey}" already has an active lease.`
      });
      continue;
    }

    const candidateSlotKey = resolveScopedSlotKey(candidate.projectId, candidate.assignedSlotId);
    if (recoveryBlockedSlotSet.has(candidateSlotKey)) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: `Assigned slot "${candidate.assignedSlotId}" on project "${candidate.projectId}" is recovery_blocked.`
      });
      continue;
    }
    if (activeSlotSet.has(candidateSlotKey)) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: `Assigned slot "${candidate.assignedSlotId}" on project "${candidate.projectId}" already has an active lease.`
      });
      continue;
    }

    if (
      candidate.stickySlotId !== undefined &&
      candidate.stickySlotId !== null &&
      candidate.stickySlotId.trim().length > 0
    ) {
      const stickyKey = resolveScopedSlotKey(candidate.projectId, candidate.stickySlotId);
      if (recoveryBlockedSlotSet.has(stickyKey)) {
        deferred.push({
          taskId: candidate.taskId,
          taskKey: candidate.taskKey,
          reason: `Sticky slot "${candidate.stickySlotId}" on project "${candidate.projectId}" is recovery_blocked; refusing handoff until recovered.`
        });
        continue;
      }
      if (
        candidate.assignedSlotId !== candidate.stickySlotId &&
        (activeSlotSet.has(stickyKey) ||
          selected.some(
            (s) => s.projectId === candidate.projectId && s.assignedSlotId === candidate.stickySlotId
          ))
      ) {
        deferred.push({
          taskId: candidate.taskId,
          taskKey: candidate.taskKey,
          reason: `Sticky slot "${candidate.stickySlotId}" on project "${candidate.projectId}" is currently busy; deferring to preserve sticky worktree affinity.`
        });
        continue;
      }
    }

    if (selected.length >= effectiveConcurrencyLimit) {
      deferred.push({
        taskId: candidate.taskId,
        taskKey: candidate.taskKey,
        reason: `Effective concurrency limit (${effectiveConcurrencyLimit}) reached (globalMaxConcurrency=${globalLimit}, holdingSlots=${globalHoldingSlotLeasesAccounted}, holdingBranches=${globalHoldingBranchLeasesAccounted}).`
      });
      continue;
    }

    // Check pairwise isolation conflicts against all already-selected candidates.
    let conflictReason: string | null = null;
    for (const active of selected) {
      const activeBranchKey = resolveFeatureBranchKey(active);
      if (activeBranchKey === candidateBranchKey) {
        conflictReason = `Shares featureBranchKey "${candidateBranchKey}" with "${active.taskKey}"; concurrent same-feature execution is forbidden even with disjoint scopes.`;
        break;
      }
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

    if (
      candidate.stickySlotId !== undefined &&
      candidate.stickySlotId !== null &&
      candidate.stickySlotId.trim().length > 0 &&
      candidate.assignedSlotId !== candidate.stickySlotId
    ) {
      stickyAffinityHonored = false;
    }

    selected.push(candidate);
  }

  return {
    llmTokensUsedForScheduling: 0,
    planningOnly: true,
    effectiveConcurrencyLimit,
    executionMode: selected.length > 1 ? "parallel_isolated" : "sequential",
    stickyAffinityHonored,
    globalHoldingSlotLeasesAccounted,
    globalHoldingBranchLeasesAccounted,
    selected,
    deferred
  };
}
