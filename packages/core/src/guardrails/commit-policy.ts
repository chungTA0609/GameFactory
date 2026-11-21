import type { FactoryRepositories, TaskAttemptRecord, TaskRecord } from "../repositories/index.js";
import type { FixedWorktreeManager } from "../worktrees/manager.js";
import type {
  CommitGuardrailContext,
  CommitGuardrailDecision,
  CommitGuardrailHook
} from "../worktrees/types.js";
import { ScopeDiffGuardrails } from "./diff-guardrails.js";
import { GuardrailError } from "./errors.js";
import type {
  GuardedCommitInput,
  GuardedCommitResult,
  GuardrailEvaluationResult,
  TrustedUnityOperationReceipt
} from "./types.js";

function pathKey(repoRelPath: string): string {
  const normalized = repoRelPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function loadAndVerifyCommitEligibleTask(
  repos: FactoryRepositories,
  params: {
    readonly taskId: string;
    readonly taskKey: string;
    readonly attemptId: string;
    readonly specRevisionId: string;
    readonly taskRunId?: string;
  }
): Promise<{ readonly task: TaskRecord; readonly latestAttempt: TaskAttemptRecord }> {
  const task = await repos.tasks.getTaskById(params.taskId);
  if (task === undefined) {
    throw new GuardrailError("GRD_INVALID_INPUT", `Task "${params.taskId}" not found.`, {
      taskId: params.taskId,
      taskKey: params.taskKey
    });
  }
  if (task.specRevisionId !== params.specRevisionId) {
    throw new GuardrailError(
      "GRD_INVALID_INPUT",
      `Task "${params.taskKey}" belongs to spec revision "${task.specRevisionId}", not "${params.specRevisionId}".`,
      { taskId: params.taskId, taskKey: params.taskKey }
    );
  }
  if (task.currentState !== "Static Check") {
    throw new GuardrailError(
      "GRD_STATIC_CHECK_REQUIRED",
      `Task "${params.taskKey}" is in state "${task.currentState}"; guarded commits must occur strictly in "Static Check" after Static Check PASS and before transitioning to "Human Review".`,
      { taskId: params.taskId, taskKey: params.taskKey, attemptId: params.attemptId }
    );
  }
  if (task.staticCheckStatus !== "pass") {
    throw new GuardrailError(
      "GRD_STATIC_CHECK_REQUIRED",
      `Task "${params.taskKey}" has staticCheckStatus="${task.staticCheckStatus ?? "none"}"; Static Check PASS is mandatory before committing.`,
      { taskId: params.taskId, taskKey: params.taskKey, attemptId: params.attemptId }
    );
  }

  const latestAttempt = await repos.tasks.getLatestAttemptForTask(params.taskId);
  if (
    latestAttempt === undefined ||
    latestAttempt.id !== params.attemptId ||
    (params.taskRunId !== undefined && latestAttempt.taskRunId !== params.taskRunId) ||
    latestAttempt.state !== "Static Check"
  ) {
    throw new GuardrailError(
      "GRD_STATIC_CHECK_REQUIRED",
      `Attempt "${params.attemptId}" is not the latest verified attempt in "Static Check" for task "${params.taskKey}".`,
      { taskId: params.taskId, taskKey: params.taskKey, attemptId: params.attemptId }
    );
  }
  if (latestAttempt.commitSha !== null) {
    throw new GuardrailError(
      "GRD_DUPLICATE_COMMIT",
      `Attempt "${params.attemptId}" for task "${params.taskKey}" already has persisted commit SHA "${latestAttempt.commitSha}"; refusing duplicate commit.`,
      { taskId: params.taskId, taskKey: params.taskKey, attemptId: params.attemptId }
    );
  }

  return { task, latestAttempt };
}

/**
 * Concrete FCT-P0-08 implementation of FCT-P0-07's `CommitGuardrailHook`.
 * Plugs directly into `FixedWorktreeManager.commitVerifiedTaskChanges` to enforce
 * task allowlists, symlink/reparse safety, untracked/diff checks, pre-staged index
 * isolation, trusted Unity provenance, and persisted Static Check PASS.
 */
export class GuardrailCommitHook implements CommitGuardrailHook {
  readonly #repos: FactoryRepositories;
  readonly #guardrails: ScopeDiffGuardrails;
  readonly #actor: string;
  readonly #unityReceipts: readonly TrustedUnityOperationReceipt[];
  readonly #persistAuditOnPass: boolean;
  #lastEvaluation: GuardrailEvaluationResult | undefined;

  public constructor(options: {
    readonly repos: FactoryRepositories;
    readonly guardrails: ScopeDiffGuardrails;
    readonly actor: string;
    readonly unityReceipts?: readonly TrustedUnityOperationReceipt[];
    readonly persistAuditOnPass?: boolean;
  }) {
    this.#repos = options.repos;
    this.#guardrails = options.guardrails;
    this.#actor = options.actor;
    this.#unityReceipts = options.unityReceipts ?? [];
    this.#persistAuditOnPass = options.persistAuditOnPass ?? true;
  }

  public get lastEvaluation(): GuardrailEvaluationResult | undefined {
    return this.#lastEvaluation;
  }

  public async evaluateBeforeCommit(
    context: CommitGuardrailContext
  ): Promise<CommitGuardrailDecision> {
    let task: TaskRecord;
    try {
      const verified = await loadAndVerifyCommitEligibleTask(this.#repos, {
        taskId: context.taskId,
        taskKey: context.taskKey,
        attemptId: context.attemptId,
        specRevisionId: context.specRevisionId
      });
      task = verified.task;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Task is not eligible for commit.";
      return {
        allowed: false,
        reason: message,
        rejectedPaths: context.candidatePaths
      };
    }

    const evaluation = await this.#guardrails.evaluateWorktreeChanges({
      projectId: task.projectId,
      featureRecordId: task.featureRecordId,
      specRevisionId: task.specRevisionId,
      taskId: task.id,
      taskKey: context.taskKey,
      attemptId: context.attemptId,
      worktreePath: context.worktreePath,
      taskScope: task.scope,
      candidatePaths: context.candidatePaths,
      unityReceipts: this.#unityReceipts,
      actor: this.#actor,
      persistAuditEvidence: false
    });
    this.#lastEvaluation = evaluation;

    if (!evaluation.allowed || this.#persistAuditOnPass) {
      await this.#repos.telemetryLeases.appendAuditEvent({
        projectId: task.projectId,
        featureRecordId: task.featureRecordId,
        specRevisionId: task.specRevisionId,
        taskId: task.id,
        attemptId: context.attemptId,
        eventType: evaluation.allowed ? "guardrails.passed" : "guardrails.rejected",
        actor: this.#actor,
        payload: {
          task_key: context.taskKey,
          allowed: evaluation.allowed,
          summary: evaluation.evidence.summary,
          inspected_count: evaluation.evidence.inspectedPaths.length,
          approved_count: evaluation.evidence.approvedPaths.length,
          trusted_unity_count: evaluation.evidence.trustedUnityPaths.length,
          rejected_paths: evaluation.evidence.rejectedPaths,
          violations: evaluation.evidence.violations
        }
      });
    }

    if (!evaluation.allowed) {
      return {
        allowed: false,
        reason: evaluation.evidence.summary,
        rejectedPaths: evaluation.rejectedPaths
      };
    }

    return {
      allowed: true,
      reason: evaluation.evidence.summary
    };
  }
}

/**
 * Coordinated FCT-P0-08 + FCT-P0-07 runtime commit policy.
 * Guarantees that every runtime task commit:
 * 1. Has persisted Static Check PASS in "Static Check" (before Human Review) with no duplicate commit SHA.
 * 2. Passes full worktree diff + untracked file + symlink + task scope + Unity provenance checks.
 * 3. Stages ONLY verified authorized paths (never unrelated pre-staged files, caches, or secrets).
 * 4. Delegates Git staging, commit (with Task-Id / Attempt-Id / Spec-Revision), and SHA persistence
 *    to P0-07 FixedWorktreeManager with the GuardrailCommitHook attached.
 */
export class GuardedCommitPolicy {
  readonly #repos: FactoryRepositories;
  readonly #worktreeManager: FixedWorktreeManager;
  readonly #guardrails: ScopeDiffGuardrails;

  public constructor(deps: {
    readonly repos: FactoryRepositories;
    readonly worktreeManager: FixedWorktreeManager;
    readonly guardrails: ScopeDiffGuardrails;
  }) {
    this.#repos = deps.repos;
    this.#worktreeManager = deps.worktreeManager;
    this.#guardrails = deps.guardrails;
  }

  public async commitAuthorizedTaskChanges(
    input: GuardedCommitInput
  ): Promise<GuardedCommitResult> {
    if (!input.staticCheckPassed) {
      throw new GuardrailError(
        "GRD_STATIC_CHECK_REQUIRED",
        `Refusing guarded commit for task "${input.taskKey}": staticCheckPassed must be true.`,
        { taskId: input.taskId, taskKey: input.taskKey, attemptId: input.attemptId }
      );
    }

    const { task } = await loadAndVerifyCommitEligibleTask(this.#repos, {
      taskId: input.taskId,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      specRevisionId: input.specRevisionId,
      taskRunId: input.taskRunId
    });

    const initialEval = await this.#guardrails.evaluateWorktreeChanges({
      projectId: task.projectId,
      featureRecordId: task.featureRecordId,
      specRevisionId: task.specRevisionId,
      taskId: task.id,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      worktreePath: this.#worktreeManager.worktreePath,
      taskScope: task.scope,
      ...(input.candidatePaths !== undefined ? { candidatePaths: input.candidatePaths } : {}),
      ...(input.unityReceipts !== undefined ? { unityReceipts: input.unityReceipts } : {}),
      actor: input.actor,
      persistAuditEvidence: true
    });

    if (!initialEval.allowed) {
      throw new GuardrailError("GRD_DIFF_VIOLATION", initialEval.evidence.summary, {
        taskId: task.id,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        worktreePath: this.#worktreeManager.worktreePath,
        rejectedPaths: initialEval.rejectedPaths,
        violationCodes: initialEval.violations.map((v) => v.code)
      });
    }

    // Select stagePaths strictly from verified changed paths (or caller's verified subset).
    const changedKeySet = new Set(initialEval.diff.allChangedPaths.map(pathKey));
    const authorizedStagePaths =
      input.candidatePaths !== undefined
        ? initialEval.approvedPaths.filter((p) => {
            const k = pathKey(p);
            return (
              changedKeySet.has(k) &&
              input.candidatePaths!.some((cand) => pathKey(cand) === k)
            );
          })
        : initialEval.approvedPaths.filter((p) => changedKeySet.has(pathKey(p)));

    if (authorizedStagePaths.length === 0) {
      throw new GuardrailError(
        "GRD_INVALID_INPUT",
        `No authorized changed files found in worktree to commit for task "${input.taskKey}".`,
        {
          taskId: task.id,
          taskKey: input.taskKey,
          attemptId: input.attemptId,
          worktreePath: this.#worktreeManager.worktreePath
        }
      );
    }

    // Re-verify immediately prior to staging inside FixedWorktreeManager (no duplicate pass audit).
    const hook = new GuardrailCommitHook({
      repos: this.#repos,
      guardrails: this.#guardrails,
      actor: input.actor,
      ...(input.unityReceipts !== undefined ? { unityReceipts: input.unityReceipts } : {}),
      persistAuditOnPass: false
    });

    const commit = await this.#worktreeManager.commitVerifiedTaskChanges({
      slot: input.slot,
      taskId: input.taskId,
      taskKey: input.taskKey,
      taskRunId: input.taskRunId,
      attemptId: input.attemptId,
      specRevisionId: input.specRevisionId,
      specRevision: input.specRevision,
      staticCheckPassed: input.staticCheckPassed,
      stagePaths: authorizedStagePaths,
      commitSummary: input.commitSummary,
      actor: input.actor,
      guardrailHook: hook
    });

    return {
      commit,
      guardrails: hook.lastEvaluation ?? initialEval
    };
  }
}
