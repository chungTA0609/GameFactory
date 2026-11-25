import { createHash } from "node:crypto";
import { validateTaskBudgetForReady } from "../config/policy.js";
import { assertNoSecretsInPromptPayload } from "../config/secrets.js";
import {
  boundDiagnosticErrorSlice,
  DEFAULT_ERROR_SLICE_MAX_BYTES
} from "../diagnostics/slicer.js";
import type { FactoryRepositories } from "../repositories/index.js";
import type { WorkflowEngine } from "../workflow/engine.js";
import { ContextError } from "./errors.js";
import { ScopedContextIndexer } from "./indexer.js";
import {
  PROMPT_PREFIX_SCHEMA_VERSION,
  TASK_PACKET_SCHEMA_VERSION,
  type BuildTaskPacketInput,
  type PromptPrefixMetadata,
  type ReworkFeedbackContext,
  type StatelessTaskPacket,
  type UpstreamTaskContextPacket
} from "./types.js";
import { buildVerifiedUpstreamContext } from "./upstream-context.js";

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

export function buildStablePromptPrefixMetadata(input: {
  readonly handler: StatelessTaskPacket["handler"];
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
}): PromptPrefixMetadata {
  const prefixVersion = `v1:${input.handler}:policy=${input.policyVersion}:unity=${input.unityEditorVersion}`;
  const stablePrefixHash = sha256Json({
    prefixSchemaVersion: PROMPT_PREFIX_SCHEMA_VERSION,
    prefixVersion,
    policyVersion: input.policyVersion,
    unityEditorVersion: input.unityEditorVersion,
    handler: input.handler,
    rules: [
      "unity-first",
      "forbid-direct-unity-yaml-edits",
      "forbid-automated-qa-or-tests",
      "localized-csharp-patches-only",
      "fresh-stateless-session"
    ]
  });

  return {
    prefixSchemaVersion: PROMPT_PREFIX_SCHEMA_VERSION,
    prefixVersion,
    policyVersion: input.policyVersion,
    unityEditorVersion: input.unityEditorVersion,
    handler: input.handler,
    stablePrefixHash,
    cachingNote:
      "Prompt-prefix caching applies only when the configured provider/model supports it and prefixes match; never assume 100% cache hit."
  };
}

/**
 * Deterministic, zero-LLM minimal task packet builder (FCT-P0-09).
 *
 * Invariants:
 * 1. Verifies exact immutable human spec approval via P0-05 WorkflowEngine before building.
 * 2. Builds/reuses a hash-validated scoped file & interface index restricted strictly to `task.scope`.
 * 3. For rework attempts, loads ONLY the single originating `human_feedback` via
 *    `attempt.sourceReviewActionId`; blocks packet creation if linkage is missing, mismatched,
 *    or invalid. Never attaches prior feedback, audit trails, or prior LLM conversation history.
 * 4. Always specifies `sessionMode: "fresh_stateless_session"`; never invokes an LLM itself.
 */
export class StatelessTaskPacketBuilder {
  readonly #repos: FactoryRepositories;
  readonly #workflow: WorkflowEngine;
  readonly #indexer: ScopedContextIndexer;

  public constructor(deps: {
    readonly repos: FactoryRepositories;
    readonly workflow: WorkflowEngine;
    readonly indexer?: ScopedContextIndexer;
  }) {
    this.#repos = deps.repos;
    this.#workflow = deps.workflow;
    this.#indexer = deps.indexer ?? new ScopedContextIndexer();
  }

  public get indexer(): ScopedContextIndexer {
    return this.#indexer;
  }

  public async buildTaskPacket(input: BuildTaskPacketInput): Promise<StatelessTaskPacket> {
    // 1. Verify exact immutable human spec approval (never consume unapproved specs).
    try {
      await this.#workflow.assertSpecRevisionApproved(
        input.expectedSpecRevisionId,
        input.expectedSpecRevision,
        input.expectedSnapshotHash
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : "spec revision not approved";
      throw new ContextError("CTX_UNAPPROVED_SPEC_REVISION", detail, {
        taskId: input.taskId,
        attemptId: input.attemptId,
        specRevisionId: input.expectedSpecRevisionId
      });
    }

    // 2. Load task & attempt and verify revision consistency.
    const task = await this.#repos.tasks.getTaskById(input.taskId);
    if (task === undefined) {
      throw new ContextError("CTX_INVALID_INPUT", `Task "${input.taskId}" not found.`, {
        taskId: input.taskId
      });
    }
    if (task.specRevisionId !== input.expectedSpecRevisionId) {
      throw new ContextError(
        "CTX_UNAPPROVED_SPEC_REVISION",
        `Task "${task.taskKey}" belongs to spec revision "${task.specRevisionId}", not "${input.expectedSpecRevisionId}".`,
        { taskId: task.id, taskKey: task.taskKey, specRevisionId: input.expectedSpecRevisionId }
      );
    }

    const attempt = await this.#repos.tasks.getAttemptById(input.attemptId);
    if (
      attempt === undefined ||
      attempt.taskId !== task.id ||
      attempt.specRevisionId !== task.specRevisionId
    ) {
      throw new ContextError(
        "CTX_INVALID_INPUT",
        `Attempt "${input.attemptId}" does not belong to task "${task.taskKey}" and spec revision "${task.specRevisionId}".`,
        { taskId: task.id, taskKey: task.taskKey, attemptId: input.attemptId }
      );
    }

    // Require the requested attempt to be the latest attempt for this task in an executable state.
    const latestAttempt = await this.#repos.tasks.getLatestAttemptForTask(task.id);
    if (latestAttempt === undefined || latestAttempt.id !== attempt.id) {
      throw new ContextError(
        attempt.attemptKind === "rework" ? "CTX_INVALID_REWORK_LINKAGE" : "CTX_STALE_ATTEMPT",
        `Attempt "${attempt.id}" (#${attempt.attemptNumber}) is stale for task "${task.taskKey}"; latest attempt is "${latestAttempt?.id ?? "none"}" (#${latestAttempt?.attemptNumber ?? 0}).`,
        {
          taskId: task.id,
          taskKey: task.taskKey,
          attemptId: attempt.id,
          sourceReviewActionId: attempt.sourceReviewActionId
        }
      );
    }

    if (
      (attempt.state !== "Ready" && attempt.state !== "Running") ||
      (task.currentState !== "Ready" && task.currentState !== "Running")
    ) {
      throw new ContextError(
        attempt.attemptKind === "rework" ? "CTX_INVALID_REWORK_LINKAGE" : "CTX_STALE_ATTEMPT",
        `Cannot build executable worker packet for "${task.taskKey}": attempt "${attempt.id}" is in state "${attempt.state}" and task is in state "${task.currentState}" (expected "Ready" or "Running").`,
        {
          taskId: task.id,
          taskKey: task.taskKey,
          attemptId: attempt.id,
          sourceReviewActionId: attempt.sourceReviewActionId
        }
      );
    }

    // 3. Enforce handler budget policy before building any packet.
    const budgetIssues = validateTaskBudgetForReady({
      handler: task.handler,
      maxTokens: task.maxTokens,
      maxTurns: task.maxTurns,
      compileRetries: task.compileRetries
    });
    if (budgetIssues.length > 0) {
      throw new ContextError(
        "CTX_BUDGET_INVALID",
        `Cannot build task packet for "${task.taskKey}": ${budgetIssues.map((i) => `${i.code}: ${i.message}`).join("; ")}`,
        { taskId: task.id, taskKey: task.taskKey, attemptId: attempt.id }
      );
    }

    // 4. Rework feedback isolation: load ONLY the latest linked review_actions.human_feedback.
    let reworkFeedback: ReworkFeedbackContext | null = null;
    if (attempt.attemptKind !== "rework" && attempt.sourceReviewActionId !== null) {
      throw new ContextError(
        "CTX_INVALID_REWORK_LINKAGE",
        `Blocked task packet for "${task.taskKey}": non-rework attempt "${attempt.id}" (${attempt.attemptKind}) unexpectedly carries source_review_action_id "${attempt.sourceReviewActionId}".`,
        {
          taskId: task.id,
          taskKey: task.taskKey,
          attemptId: attempt.id,
          sourceReviewActionId: attempt.sourceReviewActionId
        }
      );
    }

    if (attempt.attemptKind === "rework") {
      if (attempt.sourceReviewActionId === null || attempt.sourceReviewActionId.trim().length === 0) {
        throw new ContextError(
          "CTX_INVALID_REWORK_LINKAGE",
          `Blocked rework packet for "${task.taskKey}": attempt "${attempt.id}" is missing source_review_action_id.`,
          {
            taskId: task.id,
            taskKey: task.taskKey,
            attemptId: attempt.id,
            sourceReviewActionId: attempt.sourceReviewActionId
          }
        );
      }

      const reviewAction = await this.#repos.tasks.getReviewActionById(
        attempt.sourceReviewActionId
      );
      if (reviewAction === undefined) {
        throw new ContextError(
          "CTX_INVALID_REWORK_LINKAGE",
          `Blocked rework packet for "${task.taskKey}": originating review action "${attempt.sourceReviewActionId}" not found.`,
          {
            taskId: task.id,
            taskKey: task.taskKey,
            attemptId: attempt.id,
            sourceReviewActionId: attempt.sourceReviewActionId
          }
        );
      }

      if (
        reviewAction.decision !== "rework" ||
        reviewAction.taskId !== task.id ||
        reviewAction.specRevisionId !== task.specRevisionId ||
        reviewAction.specRevision !== input.expectedSpecRevision
      ) {
        throw new ContextError(
          "CTX_INVALID_REWORK_LINKAGE",
          `Blocked rework packet for "${task.taskKey}": review action "${reviewAction.id}" does not match decision="rework", task, and approved spec revision "${input.expectedSpecRevision}".`,
          {
            taskId: task.id,
            taskKey: task.taskKey,
            attemptId: attempt.id,
            sourceReviewActionId: reviewAction.id
          }
        );
      }

      const reviewedAttempt = await this.#repos.tasks.getAttemptById(reviewAction.attemptId);
      if (
        reviewedAttempt === undefined ||
        reviewedAttempt.taskId !== task.id ||
        reviewedAttempt.specRevisionId !== task.specRevisionId ||
        reviewedAttempt.attemptNumber >= attempt.attemptNumber
      ) {
        throw new ContextError(
          "CTX_INVALID_REWORK_LINKAGE",
          `Blocked rework packet for "${task.taskKey}": review action "${reviewAction.id}" does not reference a valid preceding attempt for this task and spec revision.`,
          {
            taskId: task.id,
            taskKey: task.taskKey,
            attemptId: attempt.id,
            sourceReviewActionId: reviewAction.id
          }
        );
      }

      const latestReviewAction = await this.#repos.tasks.getLatestReviewActionForTask(task.id);
      if (latestReviewAction === undefined || latestReviewAction.id !== reviewAction.id) {
        throw new ContextError(
          "CTX_INVALID_REWORK_LINKAGE",
          `Blocked rework packet for "${task.taskKey}": originating review action "${reviewAction.id}" has been superseded by newer review action "${latestReviewAction?.id ?? "none"}".`,
          {
            taskId: task.id,
            taskKey: task.taskKey,
            attemptId: attempt.id,
            sourceReviewActionId: reviewAction.id
          }
        );
      }

      const canonicalFeedback = reviewAction.humanFeedback?.trim() ?? "";
      const attemptSnapshot = attempt.humanFeedback?.trim() ?? "";
      if (canonicalFeedback.length === 0 || attemptSnapshot !== canonicalFeedback) {
        throw new ContextError(
          "CTX_INVALID_REWORK_LINKAGE",
          `Blocked rework packet for "${task.taskKey}": originating review action human_feedback is empty or mismatched with rework attempt snapshot.`,
          {
            taskId: task.id,
            taskKey: task.taskKey,
            attemptId: attempt.id,
            sourceReviewActionId: reviewAction.id
          }
        );
      }

      reworkFeedback = {
        sourceReviewActionId: reviewAction.id,
        reviewedAttemptId: reviewAction.attemptId,
        specRevision: reviewAction.specRevision,
        actor: reviewAction.actor,
        decidedAt: reviewAction.createdAt,
        humanFeedback: canonicalFeedback
      };
    }

    // 5. Build/reuse hash-invalidated scoped file & interface index (task.scope only,
    //    projected to canonical repository-relative coordinates for nested Unity projects).
    const index = this.#indexer.buildOrReuseIndex({
      worktreePath: input.worktreePath,
      specRevisionId: task.specRevisionId,
      specRevision: input.expectedSpecRevision,
      snapshotHash: input.expectedSnapshotHash,
      taskScope: task.scope,
      policyVersion: input.policyVersion,
      unityEditorVersion: input.unityEditorVersion,
      ...(input.unityProjectRelativePath !== undefined
        ? { unityProjectRelativePath: input.unityProjectRelativePath }
        : {})
    });

    const fileSlices = this.#indexer.readScopedFileSlices({
      worktreePath: input.worktreePath,
      index,
      ...(input.unityProjectRelativePath !== undefined
        ? { unityProjectRelativePath: input.unityProjectRelativePath }
        : {}),
      ...(input.requestedSlices !== undefined ? { requestedSlices: input.requestedSlices } : {}),
      ...(input.maxDefaultSliceFiles !== undefined
        ? { maxDefaultSliceFiles: input.maxDefaultSliceFiles }
        : {}),
      ...(input.maxLinesPerSlice !== undefined ? { maxLinesPerSlice: input.maxLinesPerSlice } : {}),
      ...(input.maxTotalSliceBytes !== undefined
        ? { maxTotalSliceBytes: input.maxTotalSliceBytes }
        : {})
    });

    // 5b. Optional bounded, hash-verified, strictly READ-ONLY upstream context (P4-T08).
    //     NEVER modifies or expands `index.taskScope` / `allowedPaths` (`allowedPaths === task.scope`).
    let upstreamContext: UpstreamTaskContextPacket | undefined;
    if (input.upstreamContext !== undefined) {
      upstreamContext = await buildVerifiedUpstreamContext({
        worktreePath: input.worktreePath,
        targetTaskId: task.id,
        targetTaskKey: task.taskKey,
        targetSpecRevisionId: task.specRevisionId,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        ...(input.unityProjectRelativePath !== undefined
          ? { unityProjectRelativePath: input.unityProjectRelativePath }
          : {}),
        ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {}),
        request: input.upstreamContext
      });
    }

    // 6. Mount ONLY explicit task-allowed tools minus deniedTools (no wildcards).
    const deniedSet = new Set((input.deniedTools ?? []).map((t) => t.trim()));
    const toolAllowlist = input.toolAllowlist
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && t !== "*" && !deniedSet.has(t));

    const promptPrefix = buildStablePromptPrefixMetadata({
      handler: task.handler,
      policyVersion: input.policyVersion,
      unityEditorVersion: input.unityEditorVersion
    });

    const boundedErrorSlice =
      attempt.attemptKind === "compile_retry" &&
      attempt.errorSlice !== null &&
      attempt.errorSlice.trim().length > 0
        ? boundDiagnosticErrorSlice(attempt.errorSlice, {
            maxBytes: input.errorSliceMaxBytes ?? DEFAULT_ERROR_SLICE_MAX_BYTES,
            redactSecrets: false
          })
        : null;

    // Strict P4-T08 read/write isolation invariant: allowedPaths derives EXCLUSIVELY from task.scope!
    const allowedPaths = [...index.taskScope];

    const unsignedPacket: Omit<StatelessTaskPacket, "packetHash"> = {
      packetSchemaVersion: TASK_PACKET_SCHEMA_VERSION,
      sessionMode: "fresh_stateless_session",
      indexKey: index.indexKey,
      indexAggregateHash: index.aggregateHash,
      taskId: task.id,
      taskKey: task.taskKey,
      attemptId: attempt.id,
      attemptNumber: attempt.attemptNumber,
      attemptKind: attempt.attemptKind,
      approvedSpecRevisionId: task.specRevisionId,
      approvedSpecRevision: input.expectedSpecRevision,
      approvedSnapshotHash: input.expectedSnapshotHash,
      kind: task.kind,
      complexity: task.complexity,
      handler: task.handler,
      objective: task.title ?? `Execute approved task ${task.taskKey}`,
      acceptanceCriteria: [...task.acceptance],
      allowedPaths,
      toolAllowlist,
      budgetPolicy: {
        maxTokens: task.maxTokens,
        maxTurns: task.maxTurns,
        compileRetries: task.compileRetries
      },
      promptPrefix,
      signatures: index.files
        .filter((f) => f.signatures.length > 0)
        .map((f) => ({
          path: f.path,
          sha256: f.sha256,
          symbols: f.signatures
        })),
      fileSlices,
      ...(upstreamContext !== undefined ? { upstreamContext } : {}),
      reworkFeedback,
      errorSlice: boundedErrorSlice,
      outputContract: {
        editFormat: "localized_diff_or_unity_editor_builder",
        forbidDirectUnityYamlEdits: true,
        forbidAutomatedQaOrTests: true
      }
    };

    const packet: StatelessTaskPacket = {
      ...unsignedPacket,
      packetHash: sha256Json(unsignedPacket)
    };

    // 7. Secret leak prevention before any worker can consume the packet.
    try {
      assertNoSecretsInPromptPayload(packet, input.knownSecrets);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "secret detected in task packet";
      throw new ContextError("CTX_SECRET_LEAK_PREVENTED", detail, {
        taskId: task.id,
        taskKey: task.taskKey,
        attemptId: attempt.id
      });
    }

    return packet;
  }
}
