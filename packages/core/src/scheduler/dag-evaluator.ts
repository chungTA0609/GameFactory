import type { TaskRecord } from "../repositories/types.js";
import {
  assertValidReviewGateMode,
  evaluateDependencyReleaseEligibility
} from "../workflow/state-machine.js";
import { SchedulerError } from "./errors.js";
import type {
  DagScheduleEvaluation,
  EvaluateDagScheduleInput,
  TaskScheduleStatus
} from "./types.js";

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareTasksDeterministically(
  a: TaskRecord,
  b: TaskRecord,
  topoIndexById: ReadonlyMap<string, number>
): number {
  if (a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  const topoA = topoIndexById.get(a.id) ?? Number.MAX_SAFE_INTEGER;
  const topoB = topoIndexById.get(b.id) ?? Number.MAX_SAFE_INTEGER;
  if (topoA !== topoB) {
    return topoA - topoB;
  }
  const keyCmp = compareCodeUnits(a.taskKey, b.taskKey);
  if (keyCmp !== 0) {
    return keyCmp;
  }
  return compareCodeUnits(a.id, b.id);
}

function computeTopologicalTaskIds(
  tasks: readonly TaskRecord[],
  upstreamByTaskId: ReadonlyMap<string, readonly string[]>,
  validatedTaskKeyOrder?: readonly string[]
): readonly string[] {
  const keyRank = new Map<string, number>();
  if (validatedTaskKeyOrder !== undefined) {
    validatedTaskKeyOrder.forEach((key, index) => {
      keyRank.set(key, index);
    });
  }

  const orderedTasks = [...tasks].sort((a, b) => {
    const rankA = keyRank.get(a.taskKey);
    const rankB = keyRank.get(b.taskKey);
    if (rankA !== undefined && rankB !== undefined && rankA !== rankB) {
      return rankA - rankB;
    }
    const keyCmp = compareCodeUnits(a.taskKey, b.taskKey);
    return keyCmp !== 0 ? keyCmp : compareCodeUnits(a.id, b.id);
  });

  const taskById = new Map<string, TaskRecord>();
  for (const task of orderedTasks) {
    taskById.set(task.id, task);
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  for (const task of orderedTasks) {
    color.set(task.id, 0);
  }

  const order: string[] = [];

  const visit = (taskId: string): void => {
    color.set(taskId, 1);
    const deps = upstreamByTaskId.get(taskId) ?? [];
    for (const depId of deps) {
      if (!taskById.has(depId)) {
        throw new SchedulerError(
          "SCH_DAG_INCONSISTENT",
          `Persisted task "${taskId}" references nonexistent dependency task "${depId}".`,
          { taskId }
        );
      }
      const depColor = color.get(depId);
      if (depColor === 1) {
        throw new SchedulerError(
          "SCH_DAG_INCONSISTENT",
          `Cycle detected in persisted task_dependencies involving task "${taskId}" and "${depId}".`,
          { taskId }
        );
      }
      if (depColor === 0) {
        visit(depId);
      }
    }
    color.set(taskId, 2);
    order.push(taskId);
  };

  for (const task of orderedTasks) {
    if (color.get(task.id) === 0) {
      visit(task.id);
    }
  }

  return order;
}

/**
 * Pure, 0-LLM deterministic DAG evaluator.
 * - Uses FCT-P0-05's evaluateDependencyReleaseEligibility for per_task vs milestone_only.
 * - Never marks a Created task promotable when specApproved === false.
 * - Orders promotable and claimable tasks deterministically by
 *   (priority ASC, topologicalIndex ASC, taskKey ASC, id ASC).
 */
export function evaluateDagSchedule(input: EvaluateDagScheduleInput): DagScheduleEvaluation {
  const mode = assertValidReviewGateMode(input.reviewGateMode);
  const taskById = new Map<string, TaskRecord>();
  for (const task of input.tasks) {
    taskById.set(task.id, task);
  }

  const upstreamByTaskId = new Map<string, string[]>();
  for (const task of input.tasks) {
    upstreamByTaskId.set(task.id, []);
  }

  for (const edge of input.dependencies) {
    if (edge.specRevisionId !== input.specRevisionId) {
      throw new SchedulerError(
        "SCH_DAG_INCONSISTENT",
        `Dependency edge (${edge.taskId} -> ${edge.dependsOnTaskId}) belongs to spec revision "${edge.specRevisionId}", expected "${input.specRevisionId}".`,
        { specRevisionId: input.specRevisionId, taskId: edge.taskId }
      );
    }
    if (edge.taskId === edge.dependsOnTaskId) {
      throw new SchedulerError(
        "SCH_DAG_INCONSISTENT",
        `Self-dependency detected for task "${edge.taskId}".`,
        { specRevisionId: input.specRevisionId, taskId: edge.taskId }
      );
    }
    const bucket = upstreamByTaskId.get(edge.taskId);
    if (bucket === undefined || !taskById.has(edge.dependsOnTaskId)) {
      throw new SchedulerError(
        "SCH_DAG_INCONSISTENT",
        `Dependency edge (${edge.taskId} -> ${edge.dependsOnTaskId}) references a task not present in spec revision "${input.specRevisionId}".`,
        { specRevisionId: input.specRevisionId, taskId: edge.taskId }
      );
    }
    if (!bucket.includes(edge.dependsOnTaskId)) {
      bucket.push(edge.dependsOnTaskId);
    }
  }

  const topologicalOrder = computeTopologicalTaskIds(
    input.tasks,
    upstreamByTaskId,
    input.validatedTaskKeyOrder
  );
  const topoIndexById = new Map<string, number>();
  topologicalOrder.forEach((id, index) => {
    topoIndexById.set(id, index);
  });

  const eligibilityByTaskId = new Map(
    input.tasks.map((task) => [task.id, evaluateDependencyReleaseEligibility(task, mode)] as const)
  );

  const statuses: TaskScheduleStatus[] = [];
  const promotableToReady: TaskRecord[] = [];
  const claimableReady: TaskRecord[] = [];
  const waitingOnDependencies: TaskRecord[] = [];
  const waitingForHumanReview: TaskRecord[] = [];
  const activeInFlight: TaskRecord[] = [];
  const failedTasks: TaskRecord[] = [];
  const blockedTasks: TaskRecord[] = [];
  const completedTasks: TaskRecord[] = [];

  for (const taskId of topologicalOrder) {
    const task = taskById.get(taskId)!;
    const depIds = upstreamByTaskId.get(taskId) ?? [];
    const unmetDependencyTaskIds: string[] = [];
    const unmetDependencyTaskKeys: string[] = [];

    for (const depId of depIds) {
      const depElig = eligibilityByTaskId.get(depId);
      const depTask = taskById.get(depId);
      if (depElig === undefined || !depElig.dependencyReleasable) {
        unmetDependencyTaskIds.push(depId);
        if (depTask !== undefined) {
          unmetDependencyTaskKeys.push(depTask.taskKey);
        }
      }
    }

    const allDependenciesSatisfied = unmetDependencyTaskIds.length === 0;
    const dependencyEligibility = eligibilityByTaskId.get(taskId)!;

    statuses.push({
      task,
      dependencyEligibility,
      unmetDependencyTaskIds,
      unmetDependencyTaskKeys,
      allDependenciesSatisfied,
      topologicalIndex: topoIndexById.get(taskId)!
    });

    switch (task.currentState) {
      case "Created":
        if (input.specApproved && allDependenciesSatisfied) {
          promotableToReady.push(task);
        } else {
          waitingOnDependencies.push(task);
        }
        break;
      case "Ready":
        if (input.specApproved && allDependenciesSatisfied) {
          claimableReady.push(task);
        } else {
          waitingOnDependencies.push(task);
        }
        break;
      case "Running":
      case "Static Check":
        activeInFlight.push(task);
        break;
      case "Human Review":
        waitingForHumanReview.push(task);
        break;
      case "Failed":
        failedTasks.push(task);
        break;
      case "Blocked":
        blockedTasks.push(task);
        break;
      case "Completed":
        completedTasks.push(task);
        break;
    }
  }

  promotableToReady.sort((a, b) => compareTasksDeterministically(a, b, topoIndexById));
  claimableReady.sort((a, b) => compareTasksDeterministically(a, b, topoIndexById));

  return {
    featureRecordId: input.featureRecordId,
    specRevisionId: input.specRevisionId,
    reviewGateMode: mode,
    specApproved: input.specApproved,
    topologicalOrder,
    statuses,
    promotableToReady,
    claimableReady,
    waitingOnDependencies,
    waitingForHumanReview,
    activeInFlight,
    failedTasks,
    blockedTasks,
    completedTasks
  };
}
