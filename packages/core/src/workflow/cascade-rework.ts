import { createHash } from "node:crypto";
import type {
  TaskAttemptRecord,
  TaskDependencyRecord,
  TaskRecord,
  TaskState
} from "../repositories/types.js";
import { WorkflowError } from "./errors.js";
import {
  findGitAncestryDescendants,
  type GitAncestryCandidate,
  type SourceBaselineGitInspector
} from "./source-baseline.js";
import type {
  CascadeContaminationReason,
  CascadeImpactedTaskSummary,
  CascadeImpactPreview,
  CascadeTaskDisposition
} from "./types.js";

const GIT_SHA40_PATTERN = /^[0-9a-f]{40}$/;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function normalizeOptionalSha40(sha: string | null | undefined, label: string): string | null {
  if (sha === undefined || sha === null || sha.trim().length === 0) {
    return null;
  }
  const normalized = sha.trim().toLowerCase();
  if (!GIT_SHA40_PATTERN.test(normalized)) {
    throw new WorkflowError(
      "WF_SOURCE_IDENTITY_MISMATCH",
      `${label} must be a 40-character hexadecimal Git SHA (received ${JSON.stringify(sha)}).`
    );
  }
  return normalized;
}

export interface CascadeImpactFingerprintInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly targetTaskId: string;
  readonly reviewedAttemptId: string;
  readonly rejectedCommitSha: string | null;
  readonly contaminatedTasks: readonly CascadeImpactedTaskSummary[];
}

/**
 * Computes the deterministic canonical SHA-256 `impactFingerprint` for `P4-DEC-003 Option A`
 * two-stage cascade rework confirmation (Architecture v1.0 Section 10).
 *
 * Any drift in revision identity, target task/attempt, rejected commit SHA, contaminated
 * task/attempt set, task state, or disposition deterministically changes the digest.
 */
export function computeCascadeImpactFingerprint(input: CascadeImpactFingerprintInput): string {
  const canonicalContaminated = [...input.contaminatedTasks]
    .sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0))
    .map((entry) => ({
      taskId: entry.taskId,
      taskKey: entry.taskKey,
      currentState: entry.currentState,
      latestAttemptId: entry.latestAttemptId,
      latestAttemptNumber: entry.latestAttemptNumber,
      latestCommitSha: entry.latestCommitSha?.toLowerCase() ?? null,
      contaminatedAttemptIds: [...entry.contaminatedAttemptIds].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0
      ),
      reasons: [...entry.reasons].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      disposition: entry.disposition
    }));

  const payload = {
    schemaVersion: "1.0",
    option: "P4-DEC-003-Option-A",
    projectId: input.projectId,
    featureRecordId: input.featureRecordId,
    specRevisionId: input.specRevisionId,
    specRevision: input.specRevision,
    snapshotHash: input.snapshotHash.trim().toLowerCase(),
    targetTaskId: input.targetTaskId,
    reviewedAttemptId: input.reviewedAttemptId,
    rejectedCommitSha: input.rejectedCommitSha?.toLowerCase() ?? null,
    contaminatedTasks: canonicalContaminated
  };

  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

/**
 * Computes transitive logical DAG descendants of `rootTaskId` (excluding `rootTaskId`).
 */
export function findLogicalDagDescendants(
  rootTaskId: string,
  dependencies: readonly TaskDependencyRecord[]
): ReadonlySet<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const dep of dependencies) {
    const list = childrenByParent.get(dep.dependsOnTaskId);
    if (list === undefined) {
      childrenByParent.set(dep.dependsOnTaskId, [dep.taskId]);
    } else {
      list.push(dep.taskId);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [...(childrenByParent.get(rootTaskId) ?? [])];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === rootTaskId || visited.has(current)) {
      continue;
    }
    visited.add(current);
    const children = childrenByParent.get(current);
    if (children !== undefined) {
      for (const child of children) {
        if (!visited.has(child) && child !== rootTaskId) {
          queue.push(child);
        }
      }
    }
  }

  return visited;
}

/**
 * Resolves authoritative Git ancestry results strictly OUTSIDE PostgreSQL transactions
 * (`3-phase external-I/O separation`, Architecture v1.0 Section 12).
 *
 * Returns a map from normalized candidate commit SHA -> `true` if `rejectedCommitSha` is
 * a Git ancestor of that candidate commit SHA, or `false` otherwise.
 */
export async function inspectGitCommitAncestryPreTx(params: {
  readonly rejectedCommitSha: string | null;
  readonly candidateAttempts: readonly {
    readonly taskId: string;
    readonly taskKey: string;
    readonly attemptId: string;
    readonly commitSha: string | null;
  }[];
  readonly gitInspector?: SourceBaselineGitInspector;
}): Promise<ReadonlyMap<string, boolean>> {
  const result = new Map<string, boolean>();
  const rejectedSha = normalizeOptionalSha40(params.rejectedCommitSha, "rejectedCommitSha");
  if (rejectedSha === null) {
    return result;
  }

  const uniqueCandidates: GitAncestryCandidate[] = [];
  const seenShas = new Set<string>();
  for (const candidate of params.candidateAttempts) {
    const normalized = normalizeOptionalSha40(
      candidate.commitSha,
      `candidate(${candidate.attemptId}).commitSha`
    );
    if (normalized === null || seenShas.has(normalized)) {
      continue;
    }
    seenShas.add(normalized);
    uniqueCandidates.push({
      taskId: candidate.taskId,
      taskKey: candidate.taskKey,
      attemptId: candidate.attemptId,
      commitSha: normalized
    });
  }

  if (uniqueCandidates.length === 0) {
    return result;
  }

  if (params.gitInspector === undefined) {
    throw new WorkflowError(
      "WF_SOURCE_IDENTITY_MISMATCH",
      `Cannot verify Git ancestry contamination against rejected commit "${rejectedSha}" across ${uniqueCandidates.length} committed sibling attempt(s) without an authoritative gitInspector.`,
      { baselineCommitSha: rejectedSha }
    );
  }

  const descendants = await findGitAncestryDescendants({
    targetCommitSha: rejectedSha,
    candidates: uniqueCandidates,
    gitInspector: params.gitInspector,
    includeExactMatch: true
  });
  const descendantSet = new Set(
    descendants
      .map((d) => d.commitSha?.toLowerCase())
      .filter((sha): sha is string => typeof sha === "string")
  );
  for (const candidate of uniqueCandidates) {
    const sha = candidate.commitSha?.toLowerCase();
    if (sha !== undefined) {
      result.set(sha, descendantSet.has(sha));
    }
  }

  return result;
}

function classifyCascadeTaskDisposition(state: TaskState): CascadeTaskDisposition {
  if (state === "Completed") {
    return "blocking_completed_state";
  }
  if (state === "Running" || state === "Static Check") {
    return "blocking_active_state";
  }
  if (state === "Blocked") {
    return "already_blocked";
  }
  return "will_block_terminal";
}

export interface BuildCascadeImpactPreviewParams {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly targetTask: TaskRecord;
  readonly reviewedAttempt: TaskAttemptRecord;
  readonly revisionTasks: readonly TaskRecord[];
  readonly dependencies: readonly TaskDependencyRecord[];
  readonly attemptsByTaskId: ReadonlyMap<string, readonly TaskAttemptRecord[]>;
  /**
   * Authoritative Git ancestry map computed outside the DB transaction:
   * normalized commitSha -> true iff `rejectedCommitSha` is an ancestor of `commitSha`.
   */
  readonly gitDescendantByCommitSha: ReadonlyMap<string, boolean>;
  /**
   * When true, encountering a committed sibling attempt whose commitSha is absent from
   * `gitDescendantByCommitSha` fails closed with `WF_CASCADE_FINGERPRINT_MISMATCH`
   * (concurrent commit drift after pre-tx inspection) instead of `WF_SOURCE_IDENTITY_MISMATCH`.
   */
  readonly failWithFingerprintMismatchOnUninspectedCommit?: boolean;
}

/**
 * Pure deterministic builder for `CascadeImpactPreview` and canonical SHA-256 `impactFingerprint`.
 * Executes with zero external Git/filesystem I/O so it can run safely inside a locked Tier 5 tx.
 */
export function buildCascadeImpactPreview(
  params: BuildCascadeImpactPreviewParams
): CascadeImpactPreview {
  const rejectedCommitSha = normalizeOptionalSha40(
    params.reviewedAttempt.commitSha,
    `reviewedAttempt(${params.reviewedAttempt.id}).commitSha`
  );

  const logicalDescendants = findLogicalDagDescendants(params.targetTask.id, params.dependencies);

  const sortedOtherTasks = params.revisionTasks
    .filter((t) => t.id !== params.targetTask.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const contaminatedTasks: CascadeImpactedTaskSummary[] = [];
  const unaffectedTaskIds: string[] = [];
  const blockingActiveTaskIds: string[] = [];
  const blockingCompletedTaskIds: string[] = [];
  const allContaminatedAttemptIds: string[] = [];

  for (const task of sortedOtherTasks) {
    const taskAttempts = [...(params.attemptsByTaskId.get(task.id) ?? [])].sort(
      (a, b) => a.attemptNumber - b.attemptNumber
    );
    const latestAttempt =
      taskAttempts.length > 0 ? taskAttempts[taskAttempts.length - 1]! : undefined;
    const latestCommitSha = normalizeOptionalSha40(
      latestAttempt?.commitSha ?? task.latestCommitSha,
      `task(${task.taskKey}).latestCommitSha`
    );

    const isLogicalDescendant = logicalDescendants.has(task.id);
    const gitContaminatedAttemptIds: string[] = [];

    if (rejectedCommitSha !== null) {
      for (const att of taskAttempts) {
        const attSha = normalizeOptionalSha40(att.commitSha, `attempt(${att.id}).commitSha`);
        if (attSha === null) {
          continue;
        }
        const isDescendant = params.gitDescendantByCommitSha.get(attSha);
        if (isDescendant === undefined) {
          throw new WorkflowError(
            params.failWithFingerprintMismatchOnUninspectedCommit === true
              ? "WF_CASCADE_FINGERPRINT_MISMATCH"
              : "WF_SOURCE_IDENTITY_MISMATCH",
            `Committed attempt "${att.id}" (${attSha}) on task "${task.taskKey}" was not verified against rejected commit "${rejectedCommitSha}" (concurrent commit drift or missing Git ancestry inspection).`,
            {
              projectId: params.projectId,
              featureRecordId: params.featureRecordId,
              specRevisionId: params.specRevisionId,
              taskId: task.id,
              attemptId: att.id
            }
          );
        }
        if (isDescendant) {
          gitContaminatedAttemptIds.push(att.id);
        }
      }

      // Also check task.latestCommitSha if it wasn't on any attempt row
      if (
        latestCommitSha !== null &&
        !taskAttempts.some((a) => a.commitSha?.toLowerCase() === latestCommitSha)
      ) {
        const isDescendant = params.gitDescendantByCommitSha.get(latestCommitSha);
        if (isDescendant === undefined) {
          throw new WorkflowError(
            params.failWithFingerprintMismatchOnUninspectedCommit === true
              ? "WF_CASCADE_FINGERPRINT_MISMATCH"
              : "WF_SOURCE_IDENTITY_MISMATCH",
            `Task "${task.taskKey}" latestCommitSha "${latestCommitSha}" was not verified against rejected commit "${rejectedCommitSha}".`,
            {
              projectId: params.projectId,
              featureRecordId: params.featureRecordId,
              specRevisionId: params.specRevisionId,
              taskId: task.id
            }
          );
        }
        if (isDescendant && latestAttempt !== undefined && !gitContaminatedAttemptIds.includes(latestAttempt.id)) {
          gitContaminatedAttemptIds.push(latestAttempt.id);
        }
      }
    }

    const hasGitContamination =
      gitContaminatedAttemptIds.length > 0 ||
      (rejectedCommitSha !== null &&
        latestCommitSha !== null &&
        params.gitDescendantByCommitSha.get(latestCommitSha) === true);

    // Logical DAG descendants that have progressed beyond untouched `Created` (or have attempts)
    // were promoted/executed against U's rejected output. Untouched `Created` tasks with zero
    // attempts remain safely gated by `depends_on` until U is remediated.
    const hasLogicalContamination =
      isLogicalDescendant && (task.currentState !== "Created" || taskAttempts.length > 0);

    if (!hasLogicalContamination && !hasGitContamination) {
      unaffectedTaskIds.push(task.id);
      continue;
    }

    const reasons: CascadeContaminationReason[] = [];
    if (hasLogicalContamination) {
      reasons.push("logical_dag_dependency");
    }
    if (hasGitContamination) {
      reasons.push("git_commit_ancestry");
    }

    const contaminatedAttemptIdSet = new Set<string>(gitContaminatedAttemptIds);
    if (hasLogicalContamination) {
      for (const att of taskAttempts) {
        contaminatedAttemptIdSet.add(att.id);
      }
    }
    const contaminatedAttemptIds = [...contaminatedAttemptIdSet].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    allContaminatedAttemptIds.push(...contaminatedAttemptIds);

    const disposition = classifyCascadeTaskDisposition(task.currentState);
    if (disposition === "blocking_active_state") {
      blockingActiveTaskIds.push(task.id);
    } else if (disposition === "blocking_completed_state") {
      blockingCompletedTaskIds.push(task.id);
    }

    contaminatedTasks.push({
      taskId: task.id,
      taskKey: task.taskKey,
      currentState: task.currentState,
      latestAttemptId: latestAttempt?.id ?? null,
      latestAttemptNumber: latestAttempt?.attemptNumber ?? null,
      latestCommitSha,
      contaminatedAttemptIds,
      reasons,
      disposition
    });
  }

  const impactFingerprint = computeCascadeImpactFingerprint({
    projectId: params.projectId,
    featureRecordId: params.featureRecordId,
    specRevisionId: params.specRevisionId,
    specRevision: params.specRevision,
    snapshotHash: params.snapshotHash,
    targetTaskId: params.targetTask.id,
    reviewedAttemptId: params.reviewedAttempt.id,
    rejectedCommitSha,
    contaminatedTasks
  });

  return {
    schemaVersion: "1.0",
    projectId: params.projectId,
    featureRecordId: params.featureRecordId,
    featureId: params.featureId,
    specRevisionId: params.specRevisionId,
    specRevision: params.specRevision,
    snapshotHash: params.snapshotHash,
    targetTaskId: params.targetTask.id,
    targetTaskKey: params.targetTask.taskKey,
    reviewedAttemptId: params.reviewedAttempt.id,
    reviewedAttemptNumber: params.reviewedAttempt.attemptNumber,
    rejectedCommitSha,
    contaminatedTasks,
    contaminatedTaskIds: contaminatedTasks.map((t) => t.taskId),
    contaminatedAttemptIds: [...new Set(allContaminatedAttemptIds)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    ),
    unaffectedTaskIds,
    blockingActiveTaskIds,
    blockingCompletedTaskIds,
    requiresCascadeConfirmation: contaminatedTasks.length > 0,
    canExecuteOptionACascade:
      blockingActiveTaskIds.length === 0 && blockingCompletedTaskIds.length === 0,
    impactFingerprint
  };
}
