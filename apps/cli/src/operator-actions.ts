import { randomUUID } from "node:crypto";
import {
  assertHumanReviewActor,
  isMissingBaselineSchemaError,
  SchedulerError,
  SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
  toResourceLeaseToken,
  WorkflowError,
  WorktreeError,
  type BaselineQuarantineEventRecord,
  type CascadeImpactPreview,
  type FeatureRecord,
  type FixedWorktreeManager,
  type MergeFeatureBranchResult,
  type ProjectRecord,
  type RejectTaskForReworkResult,
  type ResourceLeaseManager,
  type ResourceLeaseRecord,
  type RollbackFailedTaskResult,
  type SlotLivenessVerifier,
  type SourceBaselineGitInspector,
  type SourceBaselineRepository,
  type SourceBaselineVerificationService,
  type SpecRevisionRecord,
  type TaskAttemptRecord,
  type TaskRecord,
  type VerifiedSourceBaselineRecord,
  type WorkflowEngine,
  type WorkflowRecoveryService
} from "@game-factory/core";
import { getBooleanFlag, getStringFlag, type ParsedCliArgs } from "./args.js";

export type OutputWriter = (
  asJson: boolean,
  payload: unknown,
  textFormatter: () => string
) => void;

const CLI_IDENTITY_BOUNDARY = SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY;

function defaultWriteOutput(
  asJson: boolean,
  payload: unknown,
  textFormatter: () => string
): void {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${textFormatter()}\n`);
  }
}

// -----------------------------------------------------------------------------
// A. Bulk Baseline Readiness (`factory spec verify-baseline --preflight-all`)
// -----------------------------------------------------------------------------

export interface BulkBaselinePreflightEntry {
  readonly projectId: string;
  readonly projectKey: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly featureBranch: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly verdict:
    | "VERIFIED_CLEAN_BASELINE"
    | "VERIFIED_REMEDIATED_BASELINE"
    | "UNVERIFIED_BASELINE"
    | "INVALIDATED_BASELINE"
    | "SOURCE_IDENTITY_MISMATCH"
    | "STALE_BASELINE"
    | "BASELINE_SCHEMA_UNAVAILABLE";
  readonly ready: boolean;
  readonly baselineId: string | null;
  readonly baselineCommitSha: string | null;
  readonly headCommitSha: string | null;
  readonly quarantineCount: number;
  readonly reason: string;
  readonly recoveryGuidance: string | null;
}

export interface BulkBaselinePreflightDeps {
  readonly listActiveRevisions: (projectKey?: string) => Promise<
    readonly {
      readonly project: ProjectRecord;
      readonly feature: FeatureRecord;
      readonly revision: SpecRevisionRecord;
    }[]
  >;
  readonly sourceBaselines: Pick<
    SourceBaselineRepository,
    "getVerifiedSourceBaselineByRevision" | "listQuarantineEventsForRevision"
  >;
  readonly createGitInspector?: (repoRoot: string) => SourceBaselineGitInspector;
}

export async function runSpecVerifyBaselinePreflightAllAction(
  args: ParsedCliArgs,
  deps: BulkBaselinePreflightDeps,
  writeOutput: OutputWriter = defaultWriteOutput
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const asJson = getBooleanFlag(args, "json");

  const activeRevisions = await deps.listActiveRevisions(projectKey);
  const entries: BulkBaselinePreflightEntry[] = [];

  for (const item of activeRevisions) {
    const { project, feature, revision } = item;
    let baseline: VerifiedSourceBaselineRecord | undefined;
    let quarantines: readonly BaselineQuarantineEventRecord[] = [];
    let schemaUnavailable = false;

    try {
      baseline = await deps.sourceBaselines.getVerifiedSourceBaselineByRevision(revision.id);
      quarantines = await deps.sourceBaselines.listQuarantineEventsForRevision(revision.id);
    } catch (err) {
      if (
        isMissingBaselineSchemaError(err) ||
        (err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE")
      ) {
        schemaUnavailable = true;
      } else {
        throw err;
      }
    }

    let headCommitSha: string | null = null;
    if (deps.createGitInspector !== undefined) {
      try {
        const inspector = deps.createGitInspector(project.repoRoot);
        const resolved = await inspector.resolveCommitAndTree(feature.gitBranch);
        headCommitSha = resolved?.commitSha ?? null;
      } catch {
        headCommitSha = null;
      }
    }

    if (schemaUnavailable) {
      entries.push({
        projectId: project.id,
        projectKey: project.projectKey,
        featureRecordId: feature.id,
        featureId: feature.featureId,
        featureBranch: feature.gitBranch,
        specRevisionId: revision.id,
        specRevision: revision.specRevision,
        snapshotHash: revision.snapshotHash,
        verdict: "BASELINE_SCHEMA_UNAVAILABLE",
        ready: false,
        baselineId: null,
        baselineCommitSha: null,
        headCommitSha,
        quarantineCount: 0,
        reason: "Table spec_revision_source_baselines is unavailable; apply approved migration 0009.",
        recoveryGuidance:
          "Apply migration 0009_spec_revision_source_baselines.sql via `factory db migrate` after explicit authorization, then bootstrap and verify the source baseline."
      });
      continue;
    }

    if (baseline === undefined) {
      entries.push({
        projectId: project.id,
        projectKey: project.projectKey,
        featureRecordId: feature.id,
        featureId: feature.featureId,
        featureBranch: feature.gitBranch,
        specRevisionId: revision.id,
        specRevision: revision.specRevision,
        snapshotHash: revision.snapshotHash,
        verdict: "UNVERIFIED_BASELINE",
        ready: false,
        baselineId: null,
        baselineCommitSha: null,
        headCommitSha,
        quarantineCount: quarantines.length,
        reason: `No human-verified A2 source baseline recorded for active spec revision "${revision.specRevision}".`,
        recoveryGuidance:
          headCommitSha === null
            ? `Run \`factory spec bootstrap-baseline --project ${project.projectKey} --feature ${feature.featureId} --revision ${revision.specRevision} --hash ${revision.snapshotHash} --actor <human>\`, inspect git diff/tree, then run \`factory spec verify-baseline --decision verify ...\`.`
            : `Inspect branch "${feature.gitBranch}" at ${headCommitSha}, then run \`factory spec verify-baseline --project ${project.projectKey} --feature ${feature.featureId} --revision ${revision.specRevision} --hash ${revision.snapshotHash} --decision verify --baseline-commit <sha> --baseline-tree <sha> --method verified_clean_base --actor <human>\`.`
      });
      continue;
    }

    const matchingQ = quarantines.filter((q) => q.baselineId === baseline!.id);
    if (matchingQ.length > 0) {
      const latestQ = matchingQ[matchingQ.length - 1]!;
      entries.push({
        projectId: project.id,
        projectKey: project.projectKey,
        featureRecordId: feature.id,
        featureId: feature.featureId,
        featureBranch: feature.gitBranch,
        specRevisionId: revision.id,
        specRevision: revision.specRevision,
        snapshotHash: revision.snapshotHash,
        verdict: "INVALIDATED_BASELINE",
        ready: false,
        baselineId: baseline.id,
        baselineCommitSha: baseline.baselineCommitSha,
        headCommitSha,
        quarantineCount: matchingQ.length,
        reason: `Baseline "${baseline.id}" is quarantined by ${latestQ.actor}: ${latestQ.reason}`,
        recoveryGuidance:
          `1) Run \`factory recover --project ${project.projectKey} --actor <human>\` to confirm dead workers/clean worktrees and clear recovery_blocked leases; 2) remediate branch "${feature.gitBranch}"; 3) import and approve a new spec revision; 4) record \`factory spec verify-baseline --method verified_remediation_commit --remediation-summary "..." --resolved-invalidation-ids ${latestQ.id}\`.`
      });
      continue;
    }

    if (
      baseline.specRevision !== revision.specRevision ||
      baseline.snapshotHash !== revision.snapshotHash ||
      baseline.featureBranch !== feature.gitBranch
    ) {
      entries.push({
        projectId: project.id,
        projectKey: project.projectKey,
        featureRecordId: feature.id,
        featureId: feature.featureId,
        featureBranch: feature.gitBranch,
        specRevisionId: revision.id,
        specRevision: revision.specRevision,
        snapshotHash: revision.snapshotHash,
        verdict: "SOURCE_IDENTITY_MISMATCH",
        ready: false,
        baselineId: baseline.id,
        baselineCommitSha: baseline.baselineCommitSha,
        headCommitSha,
        quarantineCount: 0,
        reason: "Persisted A2 baseline identity mismatches active spec revision or branch.",
        recoveryGuidance:
          `Quarantine mismatched baseline "${baseline.id}" via \`factory spec invalidate-baseline\`, then import and verify a clean spec revision.`
      });
      continue;
    }

    const verdict =
      baseline.verificationMethod === "verified_remediation_commit"
        ? "VERIFIED_REMEDIATED_BASELINE"
        : "VERIFIED_CLEAN_BASELINE";
    entries.push({
      projectId: project.id,
      projectKey: project.projectKey,
      featureRecordId: feature.id,
      featureId: feature.featureId,
      featureBranch: feature.gitBranch,
      specRevisionId: revision.id,
      specRevision: revision.specRevision,
      snapshotHash: revision.snapshotHash,
      verdict,
      ready: true,
      baselineId: baseline.id,
      baselineCommitSha: baseline.baselineCommitSha,
      headCommitSha,
      quarantineCount: 0,
      reason: `Verified by ${baseline.actor} (${baseline.verificationMethod}).`,
      recoveryGuidance: null
    });
  }

  const readyCount = entries.filter((e) => e.ready).length;
  const unverifiedCount = entries.filter((e) => e.verdict === "UNVERIFIED_BASELINE").length;
  const quarantinedCount = entries.filter((e) => e.verdict === "INVALIDATED_BASELINE").length;
  const mismatchCount = entries.filter((e) => e.verdict === "SOURCE_IDENTITY_MISMATCH").length;
  const schemaUnavailableCount = entries.filter(
    (e) => e.verdict === "BASELINE_SCHEMA_UNAVAILABLE"
  ).length;
  const allReady = entries.every((e) => e.ready);

  const payload = {
    mode: "preflight_all_read_only" as const,
    llmTokensUsed: 0 as const,
    autoApprovedCount: 0 as const,
    autoBackfilledCount: 0 as const,
    actorAuthBoundary: CLI_IDENTITY_BOUNDARY,
    projectFilter: projectKey ?? null,
    totalActiveRevisions: entries.length,
    readyCount,
    unverifiedCount,
    quarantinedCount,
    mismatchCount,
    schemaUnavailableCount,
    allReady,
    revisions: entries
  };

  writeOutput(asJson, payload, () => {
    const lines = [
      `Bulk Source Baseline Readiness Preflight (READ-ONLY; 0 writes / 0 auto-approval / 0 backfill)`,
      `  active_revisions:   ${entries.length} (ready=${readyCount}, unverified=${unverifiedCount}, quarantined=${quarantinedCount}, mismatch=${mismatchCount}, schema_unavailable=${schemaUnavailableCount})`
    ];
    for (const entry of entries) {
      lines.push(
        `  - [${entry.ready ? "READY" : "BLOCKED"}] ${entry.projectKey}/${entry.featureId}@${entry.specRevision}: ${entry.verdict} (${entry.reason})`
      );
      if (entry.recoveryGuidance !== null) {
        lines.push(`      guidance: ${entry.recoveryGuidance}`);
      }
    }
    return lines.join("\n");
  });

  return allReady ? 0 : 2;
}

// -----------------------------------------------------------------------------
// B. Fingerprinted Cascade Review (`factory review --confirm-cascade-fingerprint`)
// -----------------------------------------------------------------------------

export interface CascadeReviewActionDeps {
  readonly resolveTaskContext: (input: {
    readonly projectKey?: string;
    readonly taskId: string;
    readonly expectedSpecRevision?: string;
    readonly expectedAttemptId?: string;
  }) => Promise<{
    readonly project: ProjectRecord;
    readonly task: TaskRecord;
    readonly revision: SpecRevisionRecord;
    readonly latestAttempt: TaskAttemptRecord;
  }>;
  readonly workflow: Pick<
    WorkflowEngine,
    | "previewCascadeReworkImpact"
    | "rejectTaskForRework"
    | "approveTaskInHumanReview"
    | "blockTaskInHumanReview"
  >;
  readonly createGitInspector?: (repoRoot: string) => SourceBaselineGitInspector;
}

export async function runCascadeReviewAction(
  args: ParsedCliArgs,
  deps: CascadeReviewActionDeps,
  writeOutput: OutputWriter = defaultWriteOutput
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const taskId = getStringFlag(args, "task");
  const rawDecision = getStringFlag(args, "decision");
  const actor = getStringFlag(args, "actor");
  const note = getStringFlag(args, "note", "review-note");
  const expectedAttemptId = getStringFlag(args, "attempt");
  const expectedSpecRevision = getStringFlag(args, "revision");
  const explicitIdempotencyKey = getStringFlag(args, "idempotency-key");
  const confirmCascadeFingerprint = getStringFlag(args, "confirm-cascade-fingerprint");
  const asJson = getBooleanFlag(args, "json");

  const normalizedDecision = rawDecision === "reject" ? "rework" : rawDecision;

  if (
    taskId === undefined ||
    normalizedDecision === undefined ||
    actor === undefined ||
    (normalizedDecision !== "approve" &&
      normalizedDecision !== "rework" &&
      normalizedDecision !== "block")
  ) {
    process.stderr.write(
      'Usage: factory review [--project <key>] --task <task-id> --decision <approve|rework|reject|block> --actor <human-actor> [--attempt <attempt-id>] [--revision <spec-revision>] [--note "<reason>"] [--confirm-cascade-fingerprint <sha256>] [--idempotency-key <key>] [--json]\n'
    );
    return 1;
  }

  if (confirmCascadeFingerprint !== undefined && normalizedDecision !== "rework") {
    throw new WorkflowError(
      "WF_INVALID_INPUT",
      'Option "--confirm-cascade-fingerprint" is only valid with --decision rework|reject (Option A cascade).'
    );
  }

  if (
    (normalizedDecision === "rework" || normalizedDecision === "block") &&
    (note === undefined || note.trim().length === 0)
  ) {
    process.stderr.write(
      `ERROR: --decision ${rawDecision} requires a non-empty --note "<reason>" (canonical human_feedback).\n`
    );
    return 1;
  }

  const humanActor = assertHumanReviewActor(actor);

  const ctx = await deps.resolveTaskContext({
    ...(projectKey !== undefined ? { projectKey } : {}),
    taskId,
    ...(expectedSpecRevision !== undefined ? { expectedSpecRevision } : {}),
    ...(expectedAttemptId !== undefined ? { expectedAttemptId } : {})
  });
  const { project, task, revision, latestAttempt } = ctx;
  const gitInspector = deps.createGitInspector?.(project.repoRoot);

  const reviewKey =
    explicitIdempotencyKey ??
    `cli:review:${task.id}:${latestAttempt.id}:${normalizedDecision}:${randomUUID()}`;

  if (normalizedDecision === "rework") {
    // Stage 1 Read-Only Preview: if caller did NOT provide --confirm-cascade-fingerprint,
    // preview impact first so downstream contamination returns Stage 1 preview + fingerprint with ZERO writes!
    if (confirmCascadeFingerprint === undefined) {
      const preview: CascadeImpactPreview = await deps.workflow.previewCascadeReworkImpact({
        taskId: task.id,
        reviewedAttemptId: latestAttempt.id,
        expectedSpecRevisionId: revision.id,
        expectedSpecRevision: revision.specRevision,
        expectedSnapshotHash: revision.snapshotHash,
        ...(gitInspector !== undefined ? { gitInspector } : {})
      });

      if (preview.requiresCascadeConfirmation) {
        const previewPayload = {
          stage: "STAGE_1_CASCADE_CONFIRMATION_REQUIRED" as const,
          writesPerformed: 0 as const,
          option: "P4-DEC-003-Option-A" as const,
          identityBoundary: CLI_IDENTITY_BOUNDARY,
          releaseSigningAuthorized: false as const,
          impactPreview: preview,
          nextCommandHint:
            `factory review --project ${project.projectKey} --task ${task.id} --decision rework --actor ${humanActor} --note ${JSON.stringify(note!)} --confirm-cascade-fingerprint ${preview.impactFingerprint}`
        };

        writeOutput(asJson, previewPayload, () =>
          [
            `CASCADE CONFIRMATION REQUIRED (Stage 1 Read-Only Preview — 0 writes performed, P4-DEC-003 Option A)`,
            `  target_task:         ${task.taskKey} (${task.id})`,
            `  spec_revision:       ${revision.specRevision}`,
            `  impact_fingerprint:  ${preview.impactFingerprint}`,
            `  contaminated_tasks:  ${preview.contaminatedTasks.map((t) => `${t.taskKey}(${t.currentState}->${t.disposition})`).join(", ")}`,
            `  re-run with:         --confirm-cascade-fingerprint ${preview.impactFingerprint}`,
            `  identity_boundary:   ${CLI_IDENTITY_BOUNDARY}`
          ].join("\n")
        );
        return 2;
      }
    }

    const result: RejectTaskForReworkResult = await deps.workflow.rejectTaskForRework({
      taskId: task.id,
      reviewedAttemptId: latestAttempt.id,
      expectedSpecRevisionId: revision.id,
      expectedSpecRevision: revision.specRevision,
      expectedSnapshotHash: revision.snapshotHash,
      actor: humanActor,
      humanFeedback: note!,
      reviewIdempotencyKey: reviewKey,
      attemptIdempotencyKey: `cli:rework-attempt:${task.id}:${explicitIdempotencyKey ?? randomUUID()}`,
      ...(confirmCascadeFingerprint !== undefined
        ? {
            confirmedImpactFingerprint: confirmCascadeFingerprint,
            authorizedImpactFingerprint: confirmCascadeFingerprint
          }
        : {}),
      ...(gitInspector !== undefined ? { gitInspector } : {})
    });

    const payload = {
      ...result,
      identityBoundary: CLI_IDENTITY_BOUNDARY,
      releaseSigningAuthorized: false,
      manualQaChecklistPath: "docs/ANDROID_MANUAL_QA_CHECKLIST.md"
    };
    writeOutput(asJson, payload, () =>
      [
        `Recorded Human Review REWORK for task "${task.taskKey}" (${task.id}).`,
        `  spec_revision:      ${revision.specRevision}`,
        `  review_action_id:   ${result.reviewAction.id}`,
        `  new_attempt_id:     ${result.reworkAttempt.id} (#${result.reworkAttempt.attemptNumber}, state=${result.reworkAttempt.state})`,
        `  cascade_applied:    ${result.cascadeApplied ? "yes" : "no"}`,
        `  invalidated_tasks:  ${(result.invalidatedTasks ?? []).map((t) => `${t.taskKey}(->Blocked)`).join(", ") || "none"}`,
        `  impact_fingerprint: ${result.impactFingerprint ?? "none"}`,
        `  idempotent_replay:  ${result.idempotentReplay ? "yes" : "no"}`,
        `  human_feedback:     ${result.reworkAttempt.humanFeedback}`,
        `  identity_boundary:  ${CLI_IDENTITY_BOUNDARY} (sufficient for local task review; NOT production release signing)`
      ].join("\n")
    );
    return 0;
  }

  if (normalizedDecision === "approve") {
    const result = await deps.workflow.approveTaskInHumanReview({
      taskId: task.id,
      attemptId: latestAttempt.id,
      expectedSpecRevisionId: revision.id,
      expectedSpecRevision: revision.specRevision,
      expectedSnapshotHash: revision.snapshotHash,
      actor: humanActor,
      note: note ?? null,
      reviewIdempotencyKey: reviewKey
    });

    const payload = {
      ...result,
      identityBoundary: CLI_IDENTITY_BOUNDARY,
      releaseSigningAuthorized: false,
      noteOnReleaseGate:
        "Task Human Review approval does NOT authorize production release signing (FCT-P2-03 requires separate explicit release approval)."
    };
    writeOutput(asJson, payload, () =>
      [
        `Recorded Human Review APPROVE for task "${task.taskKey}" (${task.id}).`,
        `  spec_revision:         ${revision.specRevision}`,
        `  attempt_id:            ${latestAttempt.id} (#${latestAttempt.attemptNumber})`,
        `  review_action_id:      ${result.reviewAction.id}`,
        `  task_state:            ${result.task.currentState}`,
        `  dependency_releasable: ${String(result.dependencyEligibility.dependencyReleasable)} (${result.dependencyEligibility.reviewGateMode})`,
        `  identity_boundary:     ${CLI_IDENTITY_BOUNDARY} (NOT production release signing approval)`
      ].join("\n")
    );
    return 0;
  }

  const result = await deps.workflow.blockTaskInHumanReview({
    taskId: task.id,
    attemptId: latestAttempt.id,
    expectedSpecRevisionId: revision.id,
    expectedSpecRevision: revision.specRevision,
    expectedSnapshotHash: revision.snapshotHash,
    actor: humanActor,
    reason: note!,
    reviewIdempotencyKey: reviewKey
  });

  const payload = {
    ...result,
    identityBoundary: CLI_IDENTITY_BOUNDARY,
    releaseSigningAuthorized: false,
    previousState: task.currentState,
    newState: result.task.currentState
  };
  writeOutput(asJson, payload, () =>
    [
      `Recorded Human Review BLOCK for task "${task.taskKey}" (${task.id}).`,
      `  spec_revision:     ${revision.specRevision}`,
      `  attempt_id:        ${latestAttempt.id} (#${latestAttempt.attemptNumber})`,
      `  review_action_id:  ${result.reviewAction.id}`,
      `  state_transition:  ${task.currentState} -> ${result.task.currentState}`,
      `  reason:            ${note}`,
      `  identity_boundary: ${CLI_IDENTITY_BOUNDARY}`
    ].join("\n")
  );
  return 0;
}

// -----------------------------------------------------------------------------
// C. Operator Recovery (`factory recover`)
// -----------------------------------------------------------------------------

export interface RecoverActionDeps {
  readonly resolveProject: (projectKey: string) => Promise<ProjectRecord>;
  readonly listProjectHoldingLeases: (projectId: string) => Promise<readonly ResourceLeaseRecord[]>;
  readonly resolveTaskAndRevisionByTaskId: (taskId: string) => Promise<{
    readonly feature: FeatureRecord;
    readonly revision: SpecRevisionRecord;
    readonly task: TaskRecord;
    readonly latestAttempt: TaskAttemptRecord | undefined;
    readonly isBaselineQuarantined: boolean;
    readonly baselineId: string | undefined;
  }>;
  readonly resolveFeatureAndRevisionByFeatureRecordId: (featureRecordId: string) => Promise<{
    readonly feature: FeatureRecord;
    readonly revision: SpecRevisionRecord;
  }>;
  readonly resolveSlotWorktreePath: (slotId: string) => string;
  readonly recoveryService: Pick<
    WorkflowRecoveryService,
    | "recoverCrashedWorker"
    | "executePostQuarantineRecovery"
    | "recoverCrashedFeatureBranchBootstrap"
    | "recoverInterruptedWorktreeHandoff"
    | "reconcileCommittedTaskSha"
  >;
}

export async function runRecoverAction(
  args: ParsedCliArgs,
  deps: RecoverActionDeps,
  writeOutput: OutputWriter = defaultWriteOutput
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const actor = getStringFlag(args, "actor");
  const slotFilter = getStringFlag(args, "slot");
  const reconcileCommitted = getBooleanFlag(args, "reconcile-committed");
  const taskIdFlag = getStringFlag(args, "task");
  const attemptIdFlag = getStringFlag(args, "attempt");
  const reason = getStringFlag(args, "reason", "note") ?? "Human operator recovery";
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || actor === undefined) {
    process.stderr.write(
      'Usage: factory recover --project <key> --actor <human-actor> [--slot <slot-id>] [--reconcile-committed --task <task-id> --attempt <attempt-id>] [--reason "<text>"] [--json]\n'
    );
    return 1;
  }

  const humanActor = assertHumanReviewActor(actor);
  const project = await deps.resolveProject(projectKey);

  if (reconcileCommitted) {
    if (taskIdFlag === undefined || attemptIdFlag === undefined) {
      process.stderr.write(
        "ERROR: --reconcile-committed requires --task <task-id> and --attempt <attempt-id>.\n"
      );
      return 1;
    }
    const targetSlot = slotFilter ?? "slot-1";
    const ctx = await deps.resolveTaskAndRevisionByTaskId(taskIdFlag);
    const allLeases = await deps.listProjectHoldingLeases(project.id);
    const matchingLease = allLeases.find(
      (l) => l.slotId === targetSlot || l.taskId === taskIdFlag
    );
    if (matchingLease === undefined) {
      throw new SchedulerError(
        "SCH_ENTITY_NOT_FOUND",
        `No holding lease found for slot "${targetSlot}" / task "${taskIdFlag}" to fence commit SHA reconciliation.`
      );
    }
    const taskRunId = ctx.latestAttempt?.taskRunId;
    if (taskRunId === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `No task attempt/run found for task "${ctx.task.taskKey}" (${ctx.task.id}).`
      );
    }
    const recResult = await deps.recoveryService.reconcileCommittedTaskSha({
      projectId: project.id,
      featureRecordId: ctx.feature.id,
      featureBranch: ctx.feature.gitBranch,
      specRevisionId: ctx.revision.id,
      specRevision: ctx.revision.specRevision,
      taskId: ctx.task.id,
      taskKey: ctx.task.taskKey,
      taskRunId,
      attemptId: attemptIdFlag,
      slotId: targetSlot,
      worktreePath: deps.resolveSlotWorktreePath(targetSlot),
      activeLease: toResourceLeaseToken(matchingLease),
      actor: humanActor
    });
    const payload = {
      mode: "reconcile_committed" as const,
      actorAuthBoundary: CLI_IDENTITY_BOUNDARY,
      llmTokensUsed: 0 as const,
      result: recResult
    };
    writeOutput(asJson, payload, () =>
      [
        `Recovery Reconcile Committed SHA: ${recResult.status}`,
        `  task:      ${ctx.task.taskKey} (${ctx.task.id})`,
        `  attempt:   ${attemptIdFlag}`,
        `  commitSha: ${recResult.commitSha}`,
        `  branch:    ${recResult.branchName}`,
        `  actor:     ${humanActor} (${CLI_IDENTITY_BOUNDARY})`
      ].join("\n")
    );
    return recResult.status === "reconciled" || recResult.status === "already_reconciled" ? 0 : 2;
  }

  const allHolding = await deps.listProjectHoldingLeases(project.id);
  const targetedLeases =
    slotFilter !== undefined
      ? allHolding.filter((l) => l.slotId === slotFilter)
      : allHolding;

  if (targetedLeases.length === 0) {
    const payload = {
      mode: "recover" as const,
      actorAuthBoundary: CLI_IDENTITY_BOUNDARY,
      llmTokensUsed: 0 as const,
      projectKey: project.projectKey,
      slotFilter: slotFilter ?? null,
      recoveredCount: 0,
      retainedCount: 0,
      results: [],
      summary: "No active or recovery_blocked leases require recovery."
    };
    writeOutput(asJson, payload, () => payload.summary);
    return 0;
  }

  const results: unknown[] = [];
  let retainedCount = 0;

  // Group task-bound leases by taskId to avoid double-recovering paired slot+branch leases
  const handledLeaseIds = new Set<string>();
  for (const lease of targetedLeases) {
    if (handledLeaseIds.has(lease.id)) {
      continue;
    }

    if (lease.taskId !== null && lease.attemptId !== null) {
      const pairedLeases = targetedLeases.filter(
        (l) => l.taskId === lease.taskId && l.attemptId === lease.attemptId
      );
      for (const p of pairedLeases) handledLeaseIds.add(p.id);
      const slotLease =
        pairedLeases.find((l) => l.resourceType !== "feature_branch") ?? lease;
      const ctx = await deps.resolveTaskAndRevisionByTaskId(lease.taskId);
      const worktreePath = deps.resolveSlotWorktreePath(slotLease.slotId);

      if (ctx.isBaselineQuarantined) {
        const res = await deps.recoveryService.executePostQuarantineRecovery({
          projectId: project.id,
          featureId: ctx.feature.featureId,
          featureRecordId: ctx.feature.id,
          specRevisionId: ctx.revision.id,
          expectedSpecRevision: ctx.revision.specRevision,
          expectedSnapshotHash: ctx.revision.snapshotHash,
          ...(ctx.baselineId !== undefined ? { baselineId: ctx.baselineId } : {}),
          taskId: ctx.task.id,
          attemptId: lease.attemptId,
          slotId: slotLease.slotId,
          worktreePath,
          leaseIds: pairedLeases.map((l) => l.id),
          actor: humanActor,
          reason
        });
        results.push(res);
        if (res.status === "retained_recovery_blocked") retainedCount += 1;
      } else {
        const res = await deps.recoveryService.recoverCrashedWorker({
          projectId: project.id,
          featureRecordId: ctx.feature.id,
          specRevisionId: ctx.revision.id,
          expectedSpecRevision: ctx.revision.specRevision,
          expectedSnapshotHash: ctx.revision.snapshotHash,
          taskId: ctx.task.id,
          attemptId: lease.attemptId,
          slotId: slotLease.slotId,
          worktreePath,
          leaseIds: pairedLeases.map((l) => l.id),
          actor: humanActor,
          reason
        });
        results.push(res);
        if (res.status === "retained_recovery_blocked") retainedCount += 1;
      }
      continue;
    }

    handledLeaseIds.add(lease.id);
    if (lease.resourceType === "feature_branch") {
      // Resource key format: `${projectId}:${featureRecordId}`
      const featureRecordId = lease.resourceKey.includes(":")
        ? lease.resourceKey.slice(lease.resourceKey.indexOf(":") + 1)
        : lease.resourceKey;
      const ctx = await deps.resolveFeatureAndRevisionByFeatureRecordId(featureRecordId);
      const originCommit = getStringFlag(args, "expected-origin-commit");
      const originTree = getStringFlag(args, "expected-origin-tree");
      if (originCommit === undefined || originTree === undefined) {
        retainedCount += 1;
        results.push({
          category: "crashed_bootstrap",
          status: "retained_recovery_blocked",
          leaseId: lease.id,
          reason:
            "Crashed feature_branch bootstrap recovery requires --expected-origin-commit <40-hex> and --expected-origin-tree <40-hex>."
        });
        continue;
      }
      const res = await deps.recoveryService.recoverCrashedFeatureBranchBootstrap({
        projectId: project.id,
        featureRecordId: ctx.feature.id,
        specRevisionId: ctx.revision.id,
        featureBranch: ctx.feature.gitBranch,
        expectedOriginCommitSha: originCommit,
        expectedOriginTreeSha: originTree,
        leaseId: lease.id,
        expectedFencingToken: lease.fencingToken,
        actor: humanActor
      });
      results.push(res);
      if (res.status === "retained_recovery_blocked" || res.status === "blocked_branch_diverged") {
        retainedCount += 1;
      }
    } else {
      const res = await deps.recoveryService.recoverInterruptedWorktreeHandoff({
        projectId: project.id,
        featureRecordId: "",
        featureBranch: "",
        involvedSlotIds: [lease.slotId],
        leaseIds: [lease.id],
        globalMaxConcurrency: 1,
        actor: humanActor,
        reason
      });
      results.push(res);
      if (res.status === "retained_recovery_blocked") retainedCount += 1;
    }
  }

  const payload = {
    mode: "recover" as const,
    actorAuthBoundary: CLI_IDENTITY_BOUNDARY,
    llmTokensUsed: 0 as const,
    projectKey: project.projectKey,
    slotFilter: slotFilter ?? null,
    recoveredCount: results.length - retainedCount,
    retainedCount,
    results
  };

  writeOutput(asJson, payload, () =>
    [
      `Recovery complete for "${project.projectKey}" (0 LLM tokens, actor=${humanActor}, ${CLI_IDENTITY_BOUNDARY})`,
      `  processed: ${results.length}, recovered: ${results.length - retainedCount}, retained_recovery_blocked: ${retainedCount}`
    ].join("\n")
  );

  return retainedCount > 0 ? 2 : 0;
}

// -----------------------------------------------------------------------------
// D. Fenced Lease Clearance (`factory lease clear`)
// -----------------------------------------------------------------------------

export interface LeaseClearActionDeps {
  readonly resolveProject: (projectKey: string) => Promise<ProjectRecord>;
  readonly getLeaseById: (leaseId: string) => Promise<ResourceLeaseRecord | undefined>;
  readonly leaseManager: Pick<ResourceLeaseManager, "recoverBlockedLeaseWithVerifier">;
  readonly livenessVerifier: SlotLivenessVerifier;
}

export async function runLeaseClearAction(
  args: ParsedCliArgs,
  deps: LeaseClearActionDeps,
  writeOutput: OutputWriter = defaultWriteOutput
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const leaseId = getStringFlag(args, "lease");
  const tokenRaw = getStringFlag(args, "token");
  const actor = getStringFlag(args, "actor");
  const reason = getStringFlag(args, "reason", "note");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    leaseId === undefined ||
    tokenRaw === undefined ||
    actor === undefined ||
    reason === undefined ||
    reason.trim().length === 0
  ) {
    process.stderr.write(
      'Usage: factory lease clear --project <key> --lease <lease-id> --token <fencing-token> --actor <human-actor> --reason "<non-empty reason>" [--json]\n'
    );
    return 1;
  }

  const humanActor = assertHumanReviewActor(actor);
  const expectedToken = Number(tokenRaw);
  if (!Number.isInteger(expectedToken) || expectedToken < 1) {
    throw new SchedulerError(
      "SCH_INVALID_INPUT",
      `--token must be a positive integer fencing token (received ${JSON.stringify(tokenRaw)}).`
    );
  }

  const project = await deps.resolveProject(projectKey);
  const lease = await deps.getLeaseById(leaseId);
  if (lease === undefined) {
    throw new SchedulerError("SCH_ENTITY_NOT_FOUND", `Lease "${leaseId}" not found.`);
  }
  if (lease.projectId !== project.id) {
    throw new SchedulerError(
      "SCH_INVALID_INPUT",
      `Cross-project lease clearance denied: lease "${leaseId}" does not belong to project "${project.projectKey}".`
    );
  }
  if (lease.fencingToken !== expectedToken) {
    throw new SchedulerError(
      "SCH_STALE_LEASE_FENCING",
      `Fencing token mismatch for lease "${leaseId}": expected token ${expectedToken}, current persisted token is ${lease.fencingToken}. Refusing unsafe lease clearance.`
    );
  }

  const recovered = await deps.leaseManager.recoverBlockedLeaseWithVerifier(
    lease.id,
    expectedToken,
    deps.livenessVerifier,
    humanActor
  );

  const payload = {
    cleared: true as const,
    actorAuthBoundary: CLI_IDENTITY_BOUNDARY,
    llmTokensUsed: 0 as const,
    projectKey: project.projectKey,
    leaseId: recovered.lease.id,
    fencingToken: recovered.lease.fencingToken,
    status: recovered.lease.status,
    auditEventId: recovered.auditEvent.id,
    reason: reason.trim()
  };

  writeOutput(asJson, payload, () =>
    [
      `Cleared fenced lease "${recovered.lease.id}" (project=${project.projectKey}, slot=${recovered.lease.slotId})`,
      `  fencing_token: ${recovered.lease.fencingToken}`,
      `  status:        ${recovered.lease.status}`,
      `  actor:         ${humanActor} (${CLI_IDENTITY_BOUNDARY})`,
      `  reason:        ${reason.trim()}`
    ].join("\n")
  );
  return 0;
}

// -----------------------------------------------------------------------------
// E. Offline Fenced Rollback (`factory worktree rollback`)
// -----------------------------------------------------------------------------

export interface WorktreeRollbackActionDeps {
  readonly resolveProjectAndTask: (input: {
    readonly projectKey: string;
    readonly taskId: string;
  }) => Promise<{
    readonly project: ProjectRecord;
    readonly task: TaskRecord;
  }>;
  readonly getWorktreeManagerForSlot: (
    project: ProjectRecord,
    slotId: string
  ) => Pick<FixedWorktreeManager, "rollbackFailedTaskToBeforeRef">;
}

export async function runWorktreeRollbackAction(
  args: ParsedCliArgs,
  deps: WorktreeRollbackActionDeps,
  writeOutput: OutputWriter = defaultWriteOutput
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const slotId = getStringFlag(args, "slot");
  const taskId = getStringFlag(args, "task");
  const attemptId = getStringFlag(args, "attempt");
  const beforeRef = getStringFlag(args, "before-ref");
  const actor = getStringFlag(args, "actor");
  const confirmNoUserChanges = getBooleanFlag(args, "confirm-no-user-changes");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    slotId === undefined ||
    taskId === undefined ||
    attemptId === undefined ||
    beforeRef === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      "Usage: factory worktree rollback --project <key> --slot <slot-id> --task <task-id> --attempt <attempt-id> --before-ref <sha> --actor <human-actor> --confirm-no-user-changes [--json]\n"
    );
    return 1;
  }

  const humanActor = assertHumanReviewActor(actor);

  if (!confirmNoUserChanges) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      "Refusing offline worktree rollback without explicit --confirm-no-user-changes confirmation.",
      { slotId, taskId, attemptId }
    );
  }

  const { project, task } = await deps.resolveProjectAndTask({ projectKey, taskId });
  const mgr = deps.getWorktreeManagerForSlot(project, slotId);

  const rollbackResult: RollbackFailedTaskResult = await mgr.rollbackFailedTaskToBeforeRef({
    projectId: project.id,
    featureRecordId: task.featureRecordId,
    specRevisionId: task.specRevisionId,
    taskId: task.id,
    taskKey: task.taskKey,
    attemptId,
    beforeTaskRef: beforeRef,
    actor: humanActor,
    confirmNoUserChanges: true
  });

  const payload = {
    ...rollbackResult,
    actorAuthBoundary: CLI_IDENTITY_BOUNDARY,
    llmTokensUsed: 0 as const
  };

  writeOutput(asJson, payload, () =>
    [
      `Completed P4-T04 offline fenced worktree rollback on slot "${rollbackResult.slotId}"`,
      `  worktree:         ${rollbackResult.worktreePath}`,
      `  restored_ref:     ${rollbackResult.restoredRef}`,
      `  preserved_diff:   ${rollbackResult.preservedDiffPath}`,
      `  manifest:         ${rollbackResult.preservedManifestPath}`,
      `  library_preserved:${String(rollbackResult.unityLibraryPreserved)}`,
      `  actor:            ${humanActor} (${CLI_IDENTITY_BOUNDARY})`
    ].join("\n")
  );
  return 0;
}

// -----------------------------------------------------------------------------
// F. Fenced Feature Merge (`factory feature merge`)
// -----------------------------------------------------------------------------

export interface FeatureMergeActionDeps {
  readonly resolveFeatureAndRevision: (input: {
    readonly projectKey: string;
    readonly featureId: string;
    readonly specRevision: string;
  }) => Promise<{
    readonly project: ProjectRecord;
    readonly feature: FeatureRecord;
    readonly revision: SpecRevisionRecord;
  }>;
  readonly getWorktreeManagerForSlot: (
    project: ProjectRecord,
    slotId: string
  ) => Pick<FixedWorktreeManager, "mergeFeatureBranchIntoBase">;
}

export async function runFeatureMergeAction(
  args: ParsedCliArgs,
  deps: FeatureMergeActionDeps,
  writeOutput: OutputWriter = defaultWriteOutput
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevision = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const actor = getStringFlag(args, "actor");
  const slotId = getStringFlag(args, "slot") ?? "slot-1";
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    specRevision === undefined ||
    expectedHash === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      "Usage: factory feature merge --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --actor <human-actor> [--slot <slot-id>] [--json]\n"
    );
    return 1;
  }

  const humanActor = assertHumanReviewActor(actor);
  const { project, feature, revision } = await deps.resolveFeatureAndRevision({
    projectKey,
    featureId,
    specRevision
  });

  if (revision.snapshotHash !== expectedHash.trim().toLowerCase()) {
    throw new WorkflowError(
      "WF_SPEC_HASH_MISMATCH",
      `Snapshot hash mismatch for feature "${featureId}" revision "${specRevision}": expected "${expectedHash}", persisted "${revision.snapshotHash}".`
    );
  }
  if (feature.activeSpecRevisionId !== revision.id) {
    throw new WorkflowError(
      "WF_STALE_SPEC_REVISION",
      `Spec revision "${specRevision}" is not the active revision for feature "${featureId}".`
    );
  }

  const mgr = deps.getWorktreeManagerForSlot(project, slotId);
  const mergeResult: MergeFeatureBranchResult = await mgr.mergeFeatureBranchIntoBase({
    projectId: project.id,
    featureRecordId: feature.id,
    featureId: feature.featureId,
    specRevisionId: revision.id,
    expectedSpecRevision: revision.specRevision,
    expectedSnapshotHash: revision.snapshotHash,
    actor: humanActor,
    acquireFeatureBranchLease: true,
    requireVerifiedBaseline: true,
    holderId: `cli-feature-merge-${feature.featureId}-${process.pid}-${randomUUID().slice(0, 8)}`
  });

  const payload = {
    ...mergeResult,
    projectKey: project.projectKey,
    featureId: feature.featureId,
    specRevision: revision.specRevision,
    actor: humanActor,
    actorAuthBoundary: CLI_IDENTITY_BOUNDARY,
    llmTokensUsed: 0 as const
  };

  writeOutput(asJson, payload, () => {
    if (mergeResult.status === "merged") {
      return [
        `Merged approved feature branch "${mergeResult.featureBranch}" into "${mergeResult.baseBranch}" (3-phase fenced merge)`,
        `  merge_commit_sha:  ${mergeResult.mergeCommitSha}`,
        `  spec_revision:     ${revision.specRevision}`,
        `  actor:             ${humanActor} (${CLI_IDENTITY_BOUNDARY})`
      ].join("\n");
    }
    return [
      `BLOCKED feature merge "${mergeResult.featureBranch}" -> "${mergeResult.baseBranch}" (merge aborted cleanly)`,
      `  conflicted_files:  ${mergeResult.conflictedFiles.join(", ") || "unknown"}`,
      `  reason:            ${mergeResult.reason}`,
      `  actor:             ${humanActor} (${CLI_IDENTITY_BOUNDARY})`
    ].join("\n");
  });

  return mergeResult.status === "merged" ? 0 : 2;
}
