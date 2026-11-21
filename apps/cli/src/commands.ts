import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import type { ReviewGateMode } from "@game-factory/contracts";
import {
  applyMigrations,
  createFactoryRepositories,
  createPostgresDatabaseFromConfig,
  DagScheduler,
  FixedWorktreeManager,
  GuardedCommitPolicy,
  loadFactoryConfig,
  loadGuardrailPolicyFromYaml,
  redactSecretsFromText,
  ScopeDiffGuardrails,
  SecretStoreRegistry,
  StaticCheckRunner,
  WorkflowEngine,
  type FactoryConfig,
  type FactoryRepositories,
  type PostgresDatabase,
  type SpecRevisionRecord
} from "@game-factory/core";
import { getBooleanFlag, getStringFlag, type ParsedCliArgs } from "./args.js";
import { runFactoryDoctor } from "./doctor.js";

interface RuntimeContext {
  readonly config: FactoryConfig;
  readonly db: PostgresDatabase;
  readonly repos: FactoryRepositories;
  readonly workflow: WorkflowEngine;
  readonly scheduler: DagScheduler;
}

async function withControlPlaneDb<T>(
  args: ParsedCliArgs,
  fn: (ctx: RuntimeContext) => Promise<T>
): Promise<T> {
  const configPath = getStringFlag(args, "config");
  const loaded = loadFactoryConfig({
    ...(configPath !== undefined ? { configPath } : {}),
    stages: ["global", "control_plane_db"]
  });
  const db = createPostgresDatabaseFromConfig(loaded.config, {
    secretStores: new SecretStoreRegistry()
  });
  const repos = createFactoryRepositories(db);
  const workflow = new WorkflowEngine(db, repos);
  const scheduler = new DagScheduler(db, repos, workflow, {
    maxConcurrency: loaded.config.paths.mvpConcurrency
  });

  try {
    return await fn({ config: loaded.config, db, repos, workflow, scheduler });
  } finally {
    await db.close();
  }
}

async function resolveSpecRevisionForDisplay(
  ctx: RuntimeContext,
  featureRecordId: string,
  explicitRevision?: string
): Promise<SpecRevisionRecord | undefined> {
  if (explicitRevision !== undefined) {
    return ctx.repos.specRevisions.getSpecRevisionByKey(featureRecordId, explicitRevision);
  }
  const latest = await ctx.db.query<{ id: string }>(
    "SELECT id FROM spec_revisions WHERE feature_record_id = $1 ORDER BY created_at DESC LIMIT 1",
    [featureRecordId]
  );
  const id = latest.rows[0]?.id;
  return id !== undefined ? ctx.repos.specRevisions.getSpecRevisionById(id) : undefined;
}

function parseReviewGateModeFlag(raw: string | undefined): ReviewGateMode | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "per_task" || raw === "milestone_only") {
    return raw;
  }
  throw new Error(`Invalid --review-gate-mode "${raw}": allowed values are "per_task" or "milestone_only".`);
}

function writeJsonOrText(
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

export async function handleDoctorCommand(args: ParsedCliArgs): Promise<number> {
  const asJson = getBooleanFlag(args, "json");
  const configPath = getStringFlag(args, "config");
  const unityProjectPath = getStringFlag(args, "unity-project");
  const unityExecutablePath = getStringFlag(args, "unity-exe");
  const antigravityStdioCommand = getStringFlag(args, "antigravity-cmd");
  const skipDb = getBooleanFlag(args, "skip-db");

  const report = await runFactoryDoctor({
    ...(configPath !== undefined ? { configPath } : {}),
    ...(unityProjectPath !== undefined ? { unityProjectPath } : {}),
    ...(unityExecutablePath !== undefined ? { unityExecutablePath } : {}),
    ...(antigravityStdioCommand !== undefined ? { antigravityStdioCommand } : {}),
    skipDb
  });

  writeJsonOrText(asJson, report, () => {
    const lines = [
      `Mobile Game Agent Factory Doctor — ${report.overallStatus}`,
      `Platform: ${report.platform} | Node.js: ${report.nodeVersion} | Config: ${report.configPath ?? "(defaults/env)"}`,
      ""
    ];
    for (const c of report.checks) {
      const reqLabel = c.required ? "required" : "optional";
      const exitLabel = c.exitCode !== null ? ` exit=${c.exitCode}` : "";
      lines.push(`[${c.status}] ${c.name} (${reqLabel}${exitLabel})`);
      lines.push(`  ${c.summary}`);
      if (c.remediation !== undefined) {
        lines.push(`  remediation: ${c.remediation}`);
      }
    }
    return lines.join("\n");
  });

  return report.overallStatus === "PASS" ? 0 : report.overallStatus === "BLOCKED" ? 2 : 1;
}

export async function handleDbMigrateCommand(args: ParsedCliArgs): Promise<number> {
  const migrationsDir = resolve(getStringFlag(args, "migrations-dir") ?? "migrations");
  const asJson = getBooleanFlag(args, "json");

  return withControlPlaneDb(args, async ({ db }) => {
    const result = await applyMigrations(db, { migrationsDir });
    writeJsonOrText(asJson, result, () =>
      [
        `Migrations directory: ${migrationsDir}`,
        `Applied (${result.applied.length}): ${result.applied.join(", ") || "none"}`,
        `Skipped (${result.skipped.length}): ${result.skipped.join(", ") || "none"}`
      ].join("\n")
    );
    return 0;
  });
}

export async function handleProjectInitCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "key", "project");
  const name = getStringFlag(args, "name");
  const asJson = getBooleanFlag(args, "json");
  if (projectKey === undefined || name === undefined) {
    process.stderr.write(
      "Usage: factory project init --key <project-key> --name <display-name> [--repo-root <path>] [--unity-project <path>] [--unity-version <ver>] [--review-gate-mode per_task|milestone_only]\n"
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ config, repos }) => {
    const repoRoot = getStringFlag(args, "repo-root") ?? config.paths.factoryRepoRoot;
    const unityProjectPath = getStringFlag(args, "unity-project") ?? config.paths.unityProjectPath;
    if (repoRoot === undefined || unityProjectPath === undefined) {
      throw new Error(
        "Missing --repo-root or --unity-project (or configure paths.factoryRepoRoot and paths.unityProjectPath)."
      );
    }

    const mode = parseReviewGateModeFlag(getStringFlag(args, "review-gate-mode")) ?? config.reviewGate.mode;
    const unityVersion = getStringFlag(args, "unity-version") ?? config.unity.editorVersion ?? null;

    const existing = await repos.projects.getProjectByKey(projectKey);
    if (existing !== undefined) {
      writeJsonOrText(asJson, { created: false, project: existing }, () =>
        `Project "${existing.projectKey}" already exists (id=${existing.id}, review_gate_mode=${existing.defaultReviewGateMode}).`
      );
      return 0;
    }

    const project = await repos.projects.createProject({
      projectKey,
      name,
      repoRoot: resolve(repoRoot),
      unityProjectPath: resolve(unityProjectPath),
      unityEditorVersion: unityVersion,
      defaultReviewGateMode: mode
    });

    writeJsonOrText(asJson, { created: true, project }, () =>
      [
        `Initialized project "${project.projectKey}" (id=${project.id})`,
        `  repo_root: ${project.repoRoot}`,
        `  unity_project_path: ${project.unityProjectPath}`,
        `  review_gate_mode: ${project.defaultReviewGateMode}`
      ].join("\n")
    );
    return 0;
  });
}

export async function handleTasksImportCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const title = getStringFlag(args, "title") ?? featureId;
  const gddPath = getStringFlag(args, "gdd");
  const techSpecPath = getStringFlag(args, "tech-spec");
  const assetsPath = getStringFlag(args, "assets");
  const tasksPath = getStringFlag(args, "tasks");
  const actor = getStringFlag(args, "actor");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    title === undefined ||
    gddPath === undefined ||
    techSpecPath === undefined ||
    assetsPath === undefined ||
    tasksPath === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      "Usage: factory tasks import --project <key> --feature <feature-id> --title <title> --gdd <GDD.md> --tech-spec <TECH_SPEC.md> --assets <ASSET_MANIFEST.json> --tasks <TASKS.json> --actor <actor> [--review-gate-mode per_task|milestone_only]\n"
    );
    return 1;
  }

  const gddContent = readFileSync(resolve(gddPath), "utf8");
  const techSpecContent = readFileSync(resolve(techSpecPath), "utf8");
  const assetManifest = JSON.parse(readFileSync(resolve(assetsPath), "utf8")) as unknown;
  const tasksDocument = JSON.parse(readFileSync(resolve(tasksPath), "utf8")) as unknown;

  // Guard against importing the Factory's own implementation backlog JSON as a runtime TASKS.json!
  if (
    typeof tasksDocument === "object" &&
    tasksDocument !== null &&
    (tasksDocument as Record<string, unknown>)["document_type"] === "factory_implementation_backlog"
  ) {
    process.stderr.write(
      "ERROR: Refused to import FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json. `factory tasks import` accepts ONLY a runtime game-feature TASKS.json (schema_version=\"1.0\").\n"
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found. Run \`factory project init\` first.`);
    }

    const mode = parseReviewGateModeFlag(getStringFlag(args, "review-gate-mode")) ?? project.defaultReviewGateMode;
    let feature = await repos.projects.getFeatureByKey(project.id, featureId);
    if (feature === undefined) {
      feature = await repos.projects.createFeature({
        projectId: project.id,
        featureId,
        title,
        reviewGateMode: mode
      });
    }

    const revision = await repos.specRevisions.createImmutableSpecRevision({
      projectId: project.id,
      featureRecordId: feature.id,
      gddContent,
      techSpecContent,
      assetManifest,
      tasksDocument,
      reviewGateMode: feature.reviewGateMode,
      createdBy: actor
    });

    const tasks = await repos.tasks.listTasksBySpecRevision(revision.id);
    const payload = {
      llmTokensUsed: 0,
      featureId: feature.featureId,
      reviewGateMode: feature.reviewGateMode,
      specRevisionId: revision.id,
      specRevision: revision.specRevision,
      snapshotHash: revision.snapshotHash,
      taskCount: tasks.length,
      specApproved: false
    };

    writeJsonOrText(asJson, payload, () =>
      [
        `Imported immutable spec revision "${revision.specRevision}" for feature "${feature.featureId}" (0 LLM tokens).`,
        `  spec_revision_id: ${revision.id}`,
        `  snapshot_hash:    ${revision.snapshotHash}`,
        `  review_gate_mode: ${feature.reviewGateMode}`,
        `  tasks imported:   ${tasks.length} (all in state "Created")`,
        `  next required step: human approval via \`factory spec approve --project ${project.projectKey} --feature ${feature.featureId} --revision ${revision.specRevision} --hash ${revision.snapshotHash} --actor <human>\``
      ].join("\n")
    );
    return 0;
  });
}

export async function handleSpecApproveCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const actor = getStringFlag(args, "actor");
  const decisionRaw = getStringFlag(args, "decision") ?? "approved";
  const note = getStringFlag(args, "note") ?? null;
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    specRevisionKey === undefined ||
    expectedHash === undefined ||
    actor === undefined ||
    (decisionRaw !== "approved" && decisionRaw !== "rejected")
  ) {
    process.stderr.write(
      "Usage: factory spec approve --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --actor <human-actor> [--decision approved|rejected] [--note \"<text>\"]\n"
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found.`);
    }
    const feature = await repos.projects.getFeatureByKey(project.id, featureId);
    if (feature === undefined) {
      throw new Error(`Feature "${featureId}" not found in project "${projectKey}".`);
    }
    const revision = await repos.specRevisions.getSpecRevisionByKey(feature.id, specRevisionKey);
    if (revision === undefined) {
      throw new Error(`Spec revision "${specRevisionKey}" not found for feature "${featureId}".`);
    }

    const approval = await repos.specRevisions.recordSpecApproval({
      projectId: project.id,
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      expectedSpecRevision: specRevisionKey,
      expectedSnapshotHash: expectedHash,
      decision: decisionRaw,
      actor,
      note,
      idempotencyKey: `cli:spec-approval:${revision.id}:${decisionRaw}:${actor}:${randomUUID()}`
    });

    writeJsonOrText(asJson, approval, () =>
      [
        `Recorded human spec ${approval.decision.toUpperCase()} for "${approval.specRevision}"`,
        `  approval_id:   ${approval.id}`,
        `  snapshot_hash: ${approval.snapshotHash}`,
        `  actor:         ${approval.actor}`,
        `  decided_at:    ${approval.decidedAt}`
      ].join("\n")
    );
    return 0;
  });
}

export async function handleTasksListOrStatusCommand(
  args: ParsedCliArgs,
  detailed: boolean
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const explicitRevision = getStringFlag(args, "revision");
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || featureId === undefined) {
    process.stderr.write(
      `Usage: factory ${detailed ? "status" : "tasks list"} --project <key> --feature <feature-id> [--revision <spec-revision>] [--json]\n`
    );
    return 1;
  }

  return withControlPlaneDb(args, async (ctx) => {
    const project = await ctx.repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found.`);
    }
    const feature = await ctx.repos.projects.getFeatureByKey(project.id, featureId);
    if (feature === undefined) {
      throw new Error(`Feature "${featureId}" not found in project "${projectKey}".`);
    }

    const revision = await resolveSpecRevisionForDisplay(ctx, feature.id, explicitRevision);
    if (revision === undefined) {
      throw new Error(`No spec revisions found for feature "${featureId}".`);
    }

    const approval = await ctx.repos.specRevisions.getApprovedSpecRevision(revision.id);
    const tasks = await ctx.repos.tasks.listTasksBySpecRevision(revision.id);
    const leases = await ctx.repos.telemetryLeases.listHoldingLeases(project.id);

    const completion = await ctx.workflow.checkFeatureCompletionEligibility({
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      expectedSpecRevision: revision.specRevision,
      expectedSnapshotHash: revision.snapshotHash
    });

    const payload = {
      projectKey: project.projectKey,
      featureId: feature.featureId,
      gitBranch: feature.gitBranch,
      reviewGateMode: feature.reviewGateMode,
      specRevision: revision.specRevision,
      specRevisionId: revision.id,
      snapshotHash: revision.snapshotHash,
      specApproved: approval !== undefined,
      specApprovedBy: approval?.actor ?? null,
      eligibleForCompletion: completion.eligibleForCompletion,
      blockingReasons: completion.blockingReasons,
      holdingLeases: leases,
      tasks: tasks.map((t) => ({
        id: t.id,
        taskKey: t.taskKey,
        kind: t.kind,
        handler: t.handler,
        state: t.currentState,
        staticCheckStatus: t.staticCheckStatus,
        isMilestone: t.isMilestone,
        isEndOfFeature: t.isEndOfFeature,
        latestCommitSha: t.latestCommitSha
      }))
    };

    writeJsonOrText(asJson, payload, () => {
      const lines = [
        `Feature: ${feature.featureId} (branch=${feature.gitBranch}, review_gate_mode=${feature.reviewGateMode})`,
        `Spec Revision: ${revision.specRevision} (${revision.snapshotHash.slice(0, 12)}...) | Approved: ${approval ? `YES by ${approval.actor}` : "NO — BLOCKED pending human spec approval"}`,
        ""
      ];
      for (const t of tasks) {
        const flags = [
          t.isMilestone ? "milestone" : null,
          t.isEndOfFeature ? "end_of_feature" : null
        ]
          .filter(Boolean)
          .join(",");
        lines.push(
          `  ${t.taskKey} [${t.currentState}] handler=${t.handler} static=${t.staticCheckStatus ?? "none"} id=${t.id}${flags ? ` (${flags})` : ""}`
        );
      }
      if (detailed) {
        lines.push(
          "",
          `Holding Leases: ${leases.length} (${leases.map((l) => `${l.slotId}:${l.status}:token=${l.fencingToken}`).join(", ") || "none"})`,
          `Completion Eligible: ${completion.eligibleForCompletion ? "YES" : "NO"}`
        );
        if (completion.blockingReasons.length > 0) {
          for (const reason of completion.blockingReasons) {
            lines.push(`  blocker: ${reason}`);
          }
        }
      }
      return lines.join("\n");
    });

    return 0;
  });
}

export async function handleReviewCommand(args: ParsedCliArgs): Promise<number> {
  const taskId = getStringFlag(args, "task");
  const decision = getStringFlag(args, "decision");
  const actor = getStringFlag(args, "actor");
  const note = getStringFlag(args, "note", "review-note");
  const asJson = getBooleanFlag(args, "json");

  if (
    taskId === undefined ||
    decision === undefined ||
    actor === undefined ||
    (decision !== "approve" && decision !== "rework" && decision !== "block")
  ) {
    process.stderr.write(
      'Usage: factory review --task <task-id> --decision <approve|rework|block> --actor <human-actor> [--note "<reason>"]\n'
    );
    return 1;
  }

  if ((decision === "rework" || decision === "block") && (note === undefined || note.trim().length === 0)) {
    process.stderr.write(
      `ERROR: --decision ${decision} requires a non-empty --note "<reason>" (canonical human_feedback).\n`
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos, workflow }) => {
    const task = await repos.tasks.getTaskById(taskId);
    if (task === undefined) {
      throw new Error(`Task "${taskId}" not found.`);
    }
    const revision = await repos.specRevisions.getSpecRevisionById(task.specRevisionId);
    if (revision === undefined) {
      throw new Error(`Spec revision "${task.specRevisionId}" for task "${taskId}" not found.`);
    }
    const latestAttempt = await repos.tasks.getLatestAttemptForTask(task.id);
    if (latestAttempt === undefined) {
      throw new Error(`No attempts found for task "${task.taskKey}" (${task.id}).`);
    }

    const reviewKey = `cli:review:${task.id}:${latestAttempt.id}:${decision}:${randomUUID()}`;

    if (decision === "rework") {
      const result = await workflow.rejectTaskForRework({
        taskId: task.id,
        reviewedAttemptId: latestAttempt.id,
        expectedSpecRevisionId: revision.id,
        expectedSpecRevision: revision.specRevision,
        expectedSnapshotHash: revision.snapshotHash,
        actor,
        humanFeedback: note!,
        reviewIdempotencyKey: reviewKey,
        attemptIdempotencyKey: `cli:rework-attempt:${task.id}:${randomUUID()}`
      });

      writeJsonOrText(asJson, result, () =>
        [
          `Recorded Human Review REWORK for task "${task.taskKey}" (${task.id}).`,
          `  review_action_id:  ${result.reviewAction.id}`,
          `  new_attempt_id:    ${result.reworkAttempt.id} (#${result.reworkAttempt.attemptNumber}, state=${result.reworkAttempt.state})`,
          `  source_review_ref: ${result.reworkAttempt.sourceReviewActionId}`,
          `  human_feedback:    ${result.reworkAttempt.humanFeedback}`
        ].join("\n")
      );
      return 0;
    }

    if (decision === "approve") {
      const result = await workflow.approveTaskInHumanReview({
        taskId: task.id,
        attemptId: latestAttempt.id,
        expectedSpecRevisionId: revision.id,
        expectedSpecRevision: revision.specRevision,
        expectedSnapshotHash: revision.snapshotHash,
        actor,
        note: note ?? null,
        reviewIdempotencyKey: reviewKey
      });

      writeJsonOrText(asJson, result, () =>
        [
          `Recorded Human Review APPROVE for task "${task.taskKey}" (${task.id}).`,
          `  review_action_id: ${result.reviewAction.id}`,
          `  task_state:       ${result.task.currentState}`
        ].join("\n")
      );
      return 0;
    }

    const result = await workflow.blockTaskInHumanReview({
      taskId: task.id,
      attemptId: latestAttempt.id,
      expectedSpecRevisionId: revision.id,
      expectedSpecRevision: revision.specRevision,
      expectedSnapshotHash: revision.snapshotHash,
      actor,
      reason: note!,
      reviewIdempotencyKey: reviewKey
    });

    writeJsonOrText(asJson, result, () =>
      [
        `Recorded Human Review BLOCK for task "${task.taskKey}" (${task.id}).`,
        `  review_action_id: ${result.reviewAction.id}`,
        `  task_state:       ${result.task.currentState}`
      ].join("\n")
    );
    return 0;
  });
}

/**
 * Zero-LLM deterministic run command (`factory run deterministic`):
 * - Verifies exact human spec revision approval via P0-05/P0-06.
 * - Claims only a deterministic task (`asset_script` / `ci_build`) via P0-06 DagScheduler.
 * - Prepares P0-07 fixed worktree slot (`slot-1`, Option A `feat/<feature-id>`, `before_task_ref`).
 * - Transitions Ready -> Running -> Static Check via P0-05 WorkflowEngine.
 * - ALWAYS executes BOTH P0-08 ScopeDiffGuardrails and P0-12 StaticCheckRunner.
 * - Stops and reports BLOCKED / NOT_VERIFIED if required Unity validation is unavailable;
 *   never bypasses guardrails or Static Check PASS.
 * - Commits ONLY when `--commit` is requested AND Static Check = PASS (via P0-08 GuardedCommitPolicy).
 */
export async function handleRunDeterministicCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const actor = getStringFlag(args, "actor");
  const commitChanges = getBooleanFlag(args, "commit");
  const dryRun = getBooleanFlag(args, "dry-run");
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    specRevisionKey === undefined ||
    expectedHash === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      "Usage: factory run deterministic --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --actor <actor> [--commit] [--dry-run] [--guardrails-policy <yaml>]\n"
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ config, db, repos, workflow, scheduler }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found.`);
    }
    const feature = await repos.projects.getFeatureByKey(project.id, featureId);
    if (feature === undefined) {
      throw new Error(`Feature "${featureId}" not found in project "${projectKey}".`);
    }
    const revision = await repos.specRevisions.getSpecRevisionByKey(feature.id, specRevisionKey);
    if (revision === undefined) {
      throw new Error(`Spec revision "${specRevisionKey}" not found for feature "${featureId}".`);
    }

    // Mandatory human spec-approval check before any deterministic run.
    await workflow.assertSpecRevisionApproved(revision.id, specRevisionKey, expectedHash);

    if (dryRun) {
      const evaluation = await scheduler.evaluateFeatureSchedule({
        projectId: project.id,
        featureRecordId: feature.id,
        specRevisionId: revision.id,
        expectedSpecRevision: specRevisionKey,
        expectedSnapshotHash: expectedHash
      });
      writeJsonOrText(asJson, { dryRun: true, llmTokensUsed: 0, evaluation }, () =>
        [
          `Dry-run schedule evaluation for "${feature.featureId}" (${specRevisionKey}, 0 LLM tokens):`,
          `  promotableToReady: ${evaluation.promotableToReady.map((t) => t.taskKey).join(", ") || "none"}`,
          `  claimableReady:    ${evaluation.claimableReady.map((t) => `${t.taskKey}(${t.handler})`).join(", ") || "none"}`,
          `  waitingReview:     ${evaluation.waitingForHumanReview.map((t) => t.taskKey).join(", ") || "none"}`
        ].join("\n")
      );
      return 0;
    }

    const worktreesRoot = config.paths.worktreesRoot;
    const baseBranch = config.paths.gitBaseBranch;
    if (worktreesRoot === undefined || baseBranch === undefined) {
      const msg =
        "BLOCKED: paths.worktreesRoot and paths.gitBaseBranch must be configured before running deterministic tasks.";
      writeJsonOrText(asJson, { status: "BLOCKED", reason: msg }, () => msg);
      return 2;
    }

    const cycle = await scheduler.scheduleNextTask({
      projectId: project.id,
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      expectedSpecRevision: specRevisionKey,
      expectedSnapshotHash: expectedHash,
      holderId: `cli:${hostname()}:${process.pid}`,
      actor,
      ownerPid: process.pid,
      ownerHostname: hostname()
    });

    if (cycle.status !== "claimed") {
      writeJsonOrText(asJson, cycle, () => `Scheduler status: ${cycle.status} — ${cycle.reason}`);
      return cycle.status === "blocked_for_recovery" ? 2 : 0;
    }

    // P0 CLI deterministic run NEVER invokes an LLM worker.
    if (cycle.task.handler !== "asset_script" && cycle.task.handler !== "ci_build") {
      await scheduler.leases.releaseClaimedLease(cycle.slot.lease, actor);
      const msg = `BLOCKED: Claimed task "${cycle.task.taskKey}" requires LLM handler "${cycle.task.handler}"; \`factory run deterministic\` executes only 0-LLM deterministic tasks (LLM worker execution begins in Phase P1).`;
      writeJsonOrText(asJson, { status: "BLOCKED", taskKey: cycle.task.taskKey, reason: msg }, () => msg);
      return 2;
    }

    const worktreeManager = new FixedWorktreeManager(
      {
        repoRoot: project.repoRoot,
        worktreesRoot,
        baseBranch,
        featureBranchPattern: config.paths.gitFeatureBranchPattern
      },
      { db, repos, workflow, leaseGuard: scheduler.leases }
    );

    const guardrailPolicy =
      guardrailPolicyPath !== undefined
        ? loadGuardrailPolicyFromYaml(resolve(guardrailPolicyPath))
        : undefined;
    const guardrails = new ScopeDiffGuardrails({
      ...(guardrailPolicy !== undefined ? { policy: guardrailPolicy } : {}),
      repos
    });
    const staticRunner = new StaticCheckRunner({ guardrails });

    try {
      const prepared = await worktreeManager.prepareTaskOnFeatureBranch({
        slot: cycle.slot,
        featureId: feature.featureId,
        taskRunId: cycle.attempt.taskRunId,
        actor,
        ownerPid: process.pid,
        ownerHostname: hostname()
      });

      const started = await scheduler.startClaimedTask({
        claim: cycle,
        actor,
        beforeTaskRef: prepared.beforeTaskRef
      });

      await workflow.enterStaticCheck({
        taskId: started.task.id,
        attemptId: started.attempt.id,
        expectedSpecRevisionId: revision.id,
        actor
      });

      // Mandatory P0-08 guardrails + P0-12 Static Check runner (never bypassed).
      const checkResult = await staticRunner.run({
        projectId: project.id,
        featureRecordId: feature.id,
        specRevisionId: revision.id,
        taskId: started.task.id,
        taskKey: started.task.taskKey,
        attemptId: started.attempt.id,
        worktreePath: prepared.worktreePath,
        unityProjectPath: prepared.worktreePath,
        taskScope: started.task.scope,
        actor,
        ...(config.unity.dotnetExecutablePath !== undefined
          ? { dotnetExecutablePath: config.unity.dotnetExecutablePath }
          : {}),
        ...(config.unity.executablePath !== undefined
          ? { unityExecutablePath: config.unity.executablePath }
          : {}),
        ...(config.unity.batchmodeTimeoutMs !== undefined
          ? { unityBatchmodeTimeoutMs: config.unity.batchmodeTimeoutMs }
          : {}),
        ...(config.unity.logDirectory !== undefined
          ? { unityLogDirectory: config.unity.logDirectory }
          : {}),
        ...(config.budgets.errorSliceMaxBytes !== undefined
          ? { errorSliceMaxBytes: config.budgets.errorSliceMaxBytes }
          : {}),
        requireUnityCompile: true
      });

      if (checkResult.overallOutcome === "BLOCKED" || checkResult.overallOutcome === "NOT_VERIFIED") {
        // Record failure/block cleanly without fabricating PASS.
        await workflow.recordFailure({
          taskId: started.task.id,
          attemptId: started.attempt.id,
          expectedSpecRevisionId: revision.id,
          expectedFromState: "Static Check",
          actor,
          failureReason: checkResult.summary,
          errorSlice: checkResult.diagnostics?.formattedPayload ?? checkResult.summary
        });
        await workflow.resolveFailedTask({
          taskId: started.task.id,
          failedAttemptId: started.attempt.id,
          expectedSpecRevisionId: revision.id,
          expectedSpecRevision: specRevisionKey,
          expectedSnapshotHash: expectedHash,
          actor,
          forceBlockReason: checkResult.summary
        });
        writeJsonOrText(
          asJson,
          { status: checkResult.overallOutcome, taskKey: started.task.taskKey, checkResult },
          () => `${checkResult.overallOutcome}: ${checkResult.summary}`
        );
        return 2;
      }

      if (checkResult.overallOutcome === "FAIL") {
        await workflow.recordFailure({
          taskId: started.task.id,
          attemptId: started.attempt.id,
          expectedSpecRevisionId: revision.id,
          expectedFromState: "Static Check",
          actor,
          failureReason: checkResult.summary,
          errorSlice: checkResult.diagnostics?.formattedPayload ?? checkResult.summary
        });
        await workflow.resolveFailedTask({
          taskId: started.task.id,
          failedAttemptId: started.attempt.id,
          expectedSpecRevisionId: revision.id,
          expectedSpecRevision: specRevisionKey,
          expectedSnapshotHash: expectedHash,
          actor,
          recoverable: false,
          forceBlockReason: checkResult.summary
        });
        writeJsonOrText(
          asJson,
          { status: "FAIL", taskKey: started.task.taskKey, checkResult },
          () => `FAIL: ${checkResult.summary}`
        );
        return 1;
      }

      // Static Check PASS -> transition to Human Review via P0-05.
      const transitioned = await workflow.completeStaticCheckPass({
        taskId: started.task.id,
        attemptId: started.attempt.id,
        expectedSpecRevisionId: revision.id,
        actor,
        staticCheckStatus: "pass"
      });

      let commitSha: string | null = null;
      if (commitChanges && checkResult.guardrailEvaluation.approvedPaths.length > 0) {
        const commitPolicy = new GuardedCommitPolicy({
          repos,
          worktreeManager,
          guardrails
        });
        const committed = await commitPolicy.commitAuthorizedTaskChanges({
          slot: cycle.slot,
          taskId: started.task.id,
          taskKey: started.task.taskKey,
          taskRunId: started.attempt.taskRunId,
          attemptId: started.attempt.id,
          specRevisionId: revision.id,
          specRevision: specRevisionKey,
          staticCheckPassed: true,
          commitSummary: started.task.title ?? `deterministic task ${started.task.taskKey}`,
          actor
        });
        commitSha = committed.commit.commitSha;
      }

      writeJsonOrText(
        asJson,
        {
          status: "PASS",
          llmTokensUsed: 0,
          taskKey: started.task.taskKey,
          state: transitioned.task.currentState,
          commitSha,
          dependencyEligibility: transitioned.dependencyEligibility,
          checkResult
        },
        () =>
          [
            `PASS: Deterministic task "${started.task.taskKey}" cleared P0-08 guardrails and P0-12 static checks (0 LLM tokens).`,
            `  state: ${transitioned.task.currentState}`,
            `  commit_sha: ${commitSha ?? "(not committed; pass --commit if worktree has verified changes)"}`,
            `  dependency_releasable: ${String(transitioned.dependencyEligibility.dependencyReleasable)} (${transitioned.dependencyEligibility.reason})`
          ].join("\n")
      );
      return 0;
    } finally {
      try {
        await scheduler.leases.releaseClaimedLease(cycle.slot.lease, actor);
      } catch {
        // Lease may already be released or expired/recovery_blocked.
      }
    }
  });
}

export function formatCliError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSecretsFromText(message);
}
