import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import {
  ContractValidationError,
  type ReviewGateMode,
  type RuntimeTaskHandler
} from "@game-factory/contracts";
import {
  applyMigrations,
  createFactoryRepositories,
  createPostgresDatabaseFromConfig,
  DagScheduler,
  DEFAULT_GUARDRAIL_POLICY,
  FactoryConfigError,
  FixedWorktreeManager,
  GuardedCommitPolicy,
  loadFactoryConfig,
  loadGuardrailPolicyFromYaml,
  redactSecretsFromText,
  RepositoryError,
  resolveDefaultMigrationsDir,
  resolveFeatureBranchName,
  resolveUnityProjectRelativePath,
  SchedulerError,
  ScopeDiffGuardrails,
  SecretStoreRegistry,
  SpecRevisionGovernanceService,
  StaticCheckRunner,
  WorkflowEngine,
  WorkflowError,
  WorktreeError,
  type DiskSpecArtifactPaths,
  type FactoryConfig,
  type FactoryRepositories,
  type LeaseHeartbeatHandle,
  type PostgresDatabase,
  type ProjectRecord,
  type SpecRevisionGovernanceStatus,
  type StaticCheckStatus,
  type TaskAttemptRecord,
  type TaskRecord
} from "@game-factory/core";
import { CliArgError, getBooleanFlag, getStringFlag, type ParsedCliArgs } from "./args.js";
import { runFactoryDoctor } from "./doctor.js";

interface RuntimeContext {
  readonly config: FactoryConfig;
  readonly db: PostgresDatabase;
  readonly repos: FactoryRepositories;
  readonly workflow: WorkflowEngine;
  readonly governance: SpecRevisionGovernanceService;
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
  const governance = new SpecRevisionGovernanceService(db, repos);
  const scheduler = new DagScheduler(db, repos, workflow, {
    maxConcurrency: loaded.config.paths.mvpConcurrency
  });

  try {
    return await fn({ config: loaded.config, db, repos, workflow, governance, scheduler });
  } finally {
    await db.close();
  }
}

function extractDiskSpecArtifactPaths(args: ParsedCliArgs): DiskSpecArtifactPaths | undefined {
  const specDir = getStringFlag(args, "spec-dir");
  const gddPath = getStringFlag(args, "gdd");
  const techSpecPath = getStringFlag(args, "tech-spec");
  const assetManifestPath = getStringFlag(args, "assets");
  const tasksPath = getStringFlag(args, "tasks");

  if (
    specDir === undefined &&
    gddPath === undefined &&
    techSpecPath === undefined &&
    assetManifestPath === undefined &&
    tasksPath === undefined
  ) {
    return undefined;
  }

  return {
    ...(specDir !== undefined ? { specDir } : {}),
    ...(gddPath !== undefined ? { gddPath } : {}),
    ...(techSpecPath !== undefined ? { techSpecPath } : {}),
    ...(assetManifestPath !== undefined ? { assetManifestPath } : {}),
    ...(tasksPath !== undefined ? { tasksPath } : {})
  };
}

function resolveProjectSpecScopePrefixes(
  project: ProjectRecord,
  guardrailPolicyPath: string | undefined
): {
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes: readonly string[];
} {
  const explicitGuardrailPolicy =
    guardrailPolicyPath !== undefined
      ? loadGuardrailPolicyFromYaml(resolve(guardrailPolicyPath))
      : undefined;

  let unityRelPath = "";
  try {
    unityRelPath = resolveUnityProjectRelativePath(project.repoRoot, project.unityProjectPath);
  } catch {
    unityRelPath = "";
  }

  const allowedScopePrefixes = explicitGuardrailPolicy?.globalAllowlist;
  const deniedScopePrefixes =
    explicitGuardrailPolicy !== undefined
      ? explicitGuardrailPolicy.additionalDenylist
      : unityRelPath.length > 0
        ? [
            ...DEFAULT_GUARDRAIL_POLICY.additionalDenylist,
            `${unityRelPath}/ProjectSettings/ProjectVersion.txt`
          ]
        : DEFAULT_GUARDRAIL_POLICY.additionalDenylist;

  return {
    ...(allowedScopePrefixes !== undefined ? { allowedScopePrefixes } : {}),
    deniedScopePrefixes
  };
}

function formatGovernanceStatusLabel(
  status: SpecRevisionGovernanceStatus,
  decisionActor: string | null,
  decisionNote: string | null,
  activeSpecRevision: string | null
): string {
  switch (status) {
    case "approved_active":
      return `APPROVED (active) by ${decisionActor ?? "human"}`;
    case "approved_superseded":
      return `SUPERSEDED (previously approved by ${decisionActor ?? "human"}; active revision is ${activeSpecRevision ?? "newer revision"}) — BLOCKED`;
    case "rejected":
      return `REJECTED by ${decisionActor ?? "human"}${decisionNote ? ` (reason: ${decisionNote})` : ""} — BLOCKED`;
    case "conflicting_blocked":
      return "CONFLICTING DECISIONS — BLOCKED (fail-closed)";
    case "draft_pending_approval":
      return "DRAFT — BLOCKED pending human spec approval";
  }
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
  const migrationsDir = getStringFlag(args, "migrations-dir");
  const skipDb = getBooleanFlag(args, "skip-db");

  const report = await runFactoryDoctor({
    ...(configPath !== undefined ? { configPath } : {}),
    ...(unityProjectPath !== undefined ? { unityProjectPath } : {}),
    ...(unityExecutablePath !== undefined ? { unityExecutablePath } : {}),
    ...(antigravityStdioCommand !== undefined ? { antigravityStdioCommand } : {}),
    ...(migrationsDir !== undefined ? { migrationsDir } : {}),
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
      const codeLabel = c.errorCode !== undefined ? ` code=${c.errorCode}` : "";
      lines.push(`[${c.status}] ${c.name} (${reqLabel}${exitLabel}${codeLabel})`);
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
  const explicitMigrationsDir = getStringFlag(args, "migrations-dir");
  const asJson = getBooleanFlag(args, "json");

  return withControlPlaneDb(args, async ({ db }) => {
    const result =
      explicitMigrationsDir !== undefined
        ? await applyMigrations(db, { migrationsDir: resolve(explicitMigrationsDir) })
        : await applyMigrations(db);
    const effectiveMigrationsDir =
      result.migrationsDir ??
      (explicitMigrationsDir !== undefined
        ? resolve(explicitMigrationsDir)
        : resolveDefaultMigrationsDir());
    writeJsonOrText(asJson, result, () =>
      [
        `Migrations directory: ${effectiveMigrationsDir}`,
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
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy", "guardrail-policy");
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
      "Usage: factory tasks import --project <key> --feature <feature-id> --title <title> --gdd <GDD.md> --tech-spec <TECH_SPEC.md> --assets <ASSET_MANIFEST.json> --tasks <TASKS.json> --actor <actor> [--review-gate-mode per_task|milestone_only] [--guardrails-policy <yaml>]\n"
    );
    return 1;
  }

  // Keep omitted --review-gate-mode distinct (undefined) so existing features preserve their
  // stored policy while conflicting explicit values are rejected rather than ignored.
  const explicitReviewGateMode = parseReviewGateModeFlag(getStringFlag(args, "review-gate-mode"));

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

  const explicitGuardrailPolicy =
    guardrailPolicyPath !== undefined
      ? loadGuardrailPolicyFromYaml(resolve(guardrailPolicyPath))
      : undefined;

  return withControlPlaneDb(args, async ({ config, repos }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found. Run \`factory project init\` first.`);
    }

    const gitBranch = resolveFeatureBranchName(featureId, config.paths.gitFeatureBranchPattern);

    let unityRelPath = "";
    try {
      unityRelPath = resolveUnityProjectRelativePath(project.repoRoot, project.unityProjectPath);
    } catch {
      unityRelPath = "";
    }

    const allowedScopePrefixes = explicitGuardrailPolicy?.globalAllowlist;
    const deniedScopePrefixes =
      explicitGuardrailPolicy !== undefined
        ? explicitGuardrailPolicy.additionalDenylist
        : unityRelPath.length > 0
          ? [
              ...DEFAULT_GUARDRAIL_POLICY.additionalDenylist,
              `${unityRelPath}/ProjectSettings/ProjectVersion.txt`
            ]
          : DEFAULT_GUARDRAIL_POLICY.additionalDenylist;

    // Atomically validate + create feature (if new) + persist immutable spec revision,
    // runtime tasks, DAG dependencies, and audit event in one PostgreSQL transaction.
    const imported = await repos.specRevisions.importFeatureSpecRevision({
      projectId: project.id,
      featureId,
      title,
      gitBranch,
      ...(explicitReviewGateMode !== undefined
        ? { requestedReviewGateMode: explicitReviewGateMode }
        : {}),
      defaultReviewGateMode: project.defaultReviewGateMode,
      gddContent,
      techSpecContent,
      assetManifest,
      tasksDocument,
      ...(allowedScopePrefixes !== undefined ? { allowedScopePrefixes } : {}),
      deniedScopePrefixes,
      createdBy: actor
    });

    const { feature, revision, taskCount, featureCreated } = imported;
    const payload = {
      llmTokensUsed: 0,
      featureId: feature.featureId,
      featureCreated,
      gitBranch: feature.gitBranch,
      reviewGateMode: feature.reviewGateMode,
      specRevisionId: revision.id,
      specRevision: revision.specRevision,
      snapshotHash: revision.snapshotHash,
      taskCount,
      specApproved: false
    };

    writeJsonOrText(asJson, payload, () =>
      [
        `Imported immutable spec revision "${revision.specRevision}" for feature "${feature.featureId}" (0 LLM tokens).`,
        `  feature_created:  ${featureCreated ? "yes" : "no (existing feature)"}`,
        `  git_branch:       ${feature.gitBranch}`,
        `  spec_revision_id: ${revision.id}`,
        `  snapshot_hash:    ${revision.snapshotHash}`,
        `  review_gate_mode: ${feature.reviewGateMode}`,
        `  tasks imported:   ${taskCount} (all in state "Created")`,
        `  next required step: human approval via \`factory spec approve --project ${project.projectKey} --feature ${feature.featureId} --revision ${revision.specRevision} --hash ${revision.snapshotHash} --actor <human>\``
      ].join("\n")
    );
    return 0;
  });
}

export async function handleSpecInspectCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const explicitRevision = getStringFlag(args, "revision");
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy", "guardrail-policy");
  const diskArtifacts = extractDiskSpecArtifactPaths(args);
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || featureId === undefined) {
    process.stderr.write(
      "Usage: factory spec inspect --project <key> --feature <feature-id> [--revision <spec-revision>] [--spec-dir <dir> | --gdd <GDD.md> --tech-spec <TECH_SPEC.md> --assets <ASSET_MANIFEST.json> --tasks <TASKS.json>] [--guardrails-policy <yaml>] [--json]\n"
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos, governance }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${projectKey}" not found.`);
    }

    const scopePrefixes = resolveProjectSpecScopePrefixes(project, guardrailPolicyPath);
    const inspection = await governance.inspectSpecRevision({
      projectId: project.id,
      featureId,
      ...(explicitRevision !== undefined ? { specRevision: explicitRevision } : {}),
      ...(diskArtifacts !== undefined ? { diskArtifacts } : {}),
      ...(scopePrefixes.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: scopePrefixes.allowedScopePrefixes }
        : {}),
      deniedScopePrefixes: scopePrefixes.deniedScopePrefixes
    });

    writeJsonOrText(asJson, inspection, () => {
      const { feature, revision, decision } = inspection;
      const statusLabel = formatGovernanceStatusLabel(
        inspection.governanceStatus,
        decision?.actor ?? null,
        decision?.note ?? null,
        inspection.activeSpecRevision
      );
      const lines = [
        `Feature: ${feature.featureId} (project=${project.projectKey}, branch=${feature.gitBranch}, review_gate_mode=${feature.reviewGateMode})`,
        `Spec Revision: ${revision.specRevision} (id=${revision.id})`,
        `  governance_status:  ${statusLabel}`,
        `  production_eligible: ${inspection.productionEligible ? "YES" : "NO (BLOCKED)"}`,
        `  snapshot_hash:      ${revision.snapshotHash}`,
        `  gdd_sha256:         ${revision.gddSha256}`,
        `  tech_spec_sha256:   ${revision.techSpecSha256}`,
        `  asset_manifest_sha: ${revision.assetManifestSha256}`,
        `  tasks_json_sha256:  ${revision.tasksJsonSha256}`,
        `  stored_integrity:   ${inspection.integrity.valid ? "VERIFIED" : `INVALID (${inspection.integrity.issues.join("; ")})`}`,
        `  disk_verification:  ${inspection.diskVerification !== null ? "VERIFIED (all 4 files match snapshot)" : "not requested"}`,
        `  active_revision:    ${inspection.activeSpecRevision ?? "none"}`,
        `  tasks bound:        ${inspection.totalTasks} (Created=${inspection.taskCounts.Created}, Ready=${inspection.taskCounts.Ready}, Running=${inspection.taskCounts.Running}, StaticCheck=${inspection.taskCounts["Static Check"]}, HumanReview=${inspection.taskCounts["Human Review"]}, Completed=${inspection.taskCounts.Completed}, Failed=${inspection.taskCounts.Failed}, Blocked=${inspection.taskCounts.Blocked})`,
        `  actor_auth_model:   ${inspection.actorAuthBoundary}`
      ];
      if (decision !== null) {
        lines.push(
          `  decision_record:    ${decision.decision.toUpperCase()} by ${decision.actor} at ${decision.decidedAt} (id=${decision.id})${decision.note ? ` | note=${decision.note}` : ""}`
        );
      }
      if (inspection.productionBlockers.length > 0) {
        lines.push("  blockers:");
        for (const blocker of inspection.productionBlockers) {
          lines.push(`    - ${blocker}`);
        }
      }
      if (inspection.revisionHistory.length > 1) {
        lines.push(`  revision_history (${inspection.revisionHistory.length}):`);
        for (const entry of inspection.revisionHistory) {
          lines.push(
            `    - ${entry.specRevision} [${entry.governanceStatus}] hash=${entry.snapshotHash.slice(0, 12)}...${entry.decidedBy ? ` by=${entry.decidedBy}` : ""}`
          );
        }
      }
      return lines.join("\n");
    });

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
  const reason = getStringFlag(args, "reason") ?? note;
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy", "guardrail-policy");
  const explicitIdempotencyKey = getStringFlag(args, "idempotency-key");
  const diskArtifacts = extractDiskSpecArtifactPaths(args);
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
      'Usage: factory spec approve --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --actor <human-actor> [--decision approved|rejected] [--note "<text>"] [--reason "<text>"] [--spec-dir <dir> | --gdd <GDD.md> --tech-spec <TECH_SPEC.md> --assets <ASSET_MANIFEST.json> --tasks <TASKS.json>] [--idempotency-key <key>] [--json]\n'
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos, governance }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${projectKey}" not found.`);
    }

    const scopePrefixes = resolveProjectSpecScopePrefixes(project, guardrailPolicyPath);

    if (decisionRaw === "rejected") {
      const rejected = await governance.rejectSpecRevision({
        projectId: project.id,
        featureId,
        specRevision: specRevisionKey,
        expectedSnapshotHash: expectedHash,
        actor,
        reason: reason ?? "",
        idempotencyKey:
          explicitIdempotencyKey ??
          `cli:spec-reject:${project.id}:${featureId}:${specRevisionKey}:${actor}:${randomUUID()}`,
        ...(diskArtifacts !== undefined ? { diskArtifacts } : {}),
        ...(scopePrefixes.allowedScopePrefixes !== undefined
          ? { allowedScopePrefixes: scopePrefixes.allowedScopePrefixes }
          : {}),
        deniedScopePrefixes: scopePrefixes.deniedScopePrefixes
      });

      writeJsonOrText(asJson, rejected, () =>
        [
          `Recorded human spec REJECTED for "${rejected.revision.specRevision}" (production BLOCKED; 0 LLM calls)`,
          `  rejection_id:       ${rejected.rejection.id}`,
          `  spec_revision_id:   ${rejected.revision.id}`,
          `  snapshot_hash:      ${rejected.revision.snapshotHash}`,
          `  actor:              ${rejected.rejection.actor} (${rejected.actorAuthBoundary})`,
          `  decided_at:         ${rejected.rejection.decidedAt}`,
          `  reason:             ${rejected.rejection.note ?? ""}`,
          `  disk_verified:      ${rejected.diskVerification !== null ? "YES" : "not requested"}`,
          `  idempotent_replay:  ${rejected.idempotentReplay ? "yes" : "no"}`,
          `  production_blocked: true`,
          `  llm_rework_started: false`,
          `  next_required_step: ${rejected.nextRequiredStep}`
        ].join("\n")
      );
      return 0;
    }

    const approved = await governance.approveSpecRevision({
      projectId: project.id,
      featureId,
      specRevision: specRevisionKey,
      expectedSnapshotHash: expectedHash,
      actor,
      note,
      idempotencyKey:
        explicitIdempotencyKey ??
        `cli:spec-approve:${project.id}:${featureId}:${specRevisionKey}:${actor}:${randomUUID()}`,
      ...(diskArtifacts !== undefined ? { diskArtifacts } : {}),
      ...(scopePrefixes.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: scopePrefixes.allowedScopePrefixes }
        : {}),
      deniedScopePrefixes: scopePrefixes.deniedScopePrefixes
    });

    writeJsonOrText(asJson, approved, () => {
      const lines = [
        `Recorded human spec APPROVED for "${approved.revision.specRevision}" (production authorized, NOT auto-started)`,
        `  approval_id:        ${approved.approval.id}`,
        `  spec_revision_id:   ${approved.revision.id}`,
        `  snapshot_hash:      ${approved.revision.snapshotHash}`,
        `  actor:              ${approved.approval.actor} (${approved.actorAuthBoundary})`,
        `  decided_at:         ${approved.approval.decidedAt}`,
        `  disk_verified:      ${approved.diskVerification !== null ? "YES" : "not requested"}`,
        `  idempotent_replay:  ${approved.idempotentReplay ? "yes" : "no"}`,
        `  production_started: false`
      ];
      if (approved.invalidation.supersededSpecRevision !== null) {
        lines.push(
          `  superseded_rev:     ${approved.invalidation.supersededSpecRevision} (${approved.invalidation.supersededSpecRevisionId})`,
          `  invalidated_tasks:  ${approved.invalidation.invalidatedTaskKeys.join(", ") || "none"}`,
          `  preserved_done:     ${approved.invalidation.preservedCompletedTaskIds.length} completed task(s) preserved`
        );
      }
      return lines.join("\n");
    });
    return 0;
  });
}

export async function handleSpecRejectCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const actor = getStringFlag(args, "actor");
  const reason = getStringFlag(args, "reason", "note");
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy", "guardrail-policy");
  const explicitIdempotencyKey = getStringFlag(args, "idempotency-key");
  const diskArtifacts = extractDiskSpecArtifactPaths(args);
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    specRevisionKey === undefined ||
    expectedHash === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      'Usage: factory spec reject --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --actor <human-actor> --reason "<non-empty reason>" [--spec-dir <dir> | --gdd <GDD.md> --tech-spec <TECH_SPEC.md> --assets <ASSET_MANIFEST.json> --tasks <TASKS.json>] [--idempotency-key <key>] [--json]\n'
    );
    return 1;
  }

  if (reason === undefined || reason.trim().length === 0) {
    throw new WorkflowError(
      "WF_SPEC_REJECTION_REASON_REQUIRED",
      'Spec revision rejection requires a non-empty --reason "<explanation>".',
      { featureId, specRevision: specRevisionKey }
    );
  }

  return withControlPlaneDb(args, async ({ repos, governance }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${projectKey}" not found.`);
    }

    const scopePrefixes = resolveProjectSpecScopePrefixes(project, guardrailPolicyPath);
    const rejected = await governance.rejectSpecRevision({
      projectId: project.id,
      featureId,
      specRevision: specRevisionKey,
      expectedSnapshotHash: expectedHash,
      actor,
      reason,
      idempotencyKey:
        explicitIdempotencyKey ??
        `cli:spec-reject:${project.id}:${featureId}:${specRevisionKey}:${actor}:${randomUUID()}`,
      ...(diskArtifacts !== undefined ? { diskArtifacts } : {}),
      ...(scopePrefixes.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: scopePrefixes.allowedScopePrefixes }
        : {}),
      deniedScopePrefixes: scopePrefixes.deniedScopePrefixes
    });

    writeJsonOrText(asJson, rejected, () =>
      [
        `Recorded human spec REJECTED for "${rejected.revision.specRevision}" (production BLOCKED; 0 LLM calls)`,
        `  rejection_id:       ${rejected.rejection.id}`,
        `  spec_revision_id:   ${rejected.revision.id}`,
        `  snapshot_hash:      ${rejected.revision.snapshotHash}`,
        `  actor:              ${rejected.rejection.actor} (${rejected.actorAuthBoundary})`,
        `  decided_at:         ${rejected.rejection.decidedAt}`,
        `  reason:             ${rejected.rejection.note ?? ""}`,
        `  disk_verified:      ${rejected.diskVerification !== null ? "YES" : "not requested"}`,
        `  idempotent_replay:  ${rejected.idempotentReplay ? "yes" : "no"}`,
        `  production_blocked: true`,
        `  llm_rework_started: false`,
        `  next_required_step: ${rejected.nextRequiredStep}`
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
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${projectKey}" not found.`);
    }

    const inspection = await ctx.governance.inspectSpecRevision({
      projectId: project.id,
      featureId,
      ...(explicitRevision !== undefined ? { specRevision: explicitRevision } : {})
    });

    const { feature, revision, decision } = inspection;
    const tasks = await ctx.repos.tasks.listTasksBySpecRevision(revision.id);
    const leases = inspection.holdingLeases;

    const completion = await ctx.workflow.checkFeatureCompletionEligibility({
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      expectedSpecRevision: revision.specRevision,
      expectedSnapshotHash: revision.snapshotHash
    });

    let usageSummary: {
      readonly llmRecords: number;
      readonly llmKnownTotalTokens: number;
      readonly llmHasUnknownTokens: boolean;
      readonly llmKnownCostUsd: number | null;
      readonly assetApiRecords: number;
      readonly assetApiKnownCostUsd: number | null;
      readonly buildInfraRecords: number;
      readonly buildInfraKnownCostUsd: number | null;
    } | null = null;
    let buildsCount = 0;
    let artifactsCount = 0;
    let releaseApprovalsCount = 0;

    if (detailed) {
      const [usageRecords, builds, artifacts, releaseApprovals] = await Promise.all([
        ctx.repos.telemetryLeases.listToolUsageByFeature(feature.id),
        ctx.repos.artifactsRelease.listBuildsByFeature(feature.id).catch(() => []),
        ctx.repos.artifactsRelease.listArtifactsByFeature(feature.id).catch(() => []),
        ctx.repos.artifactsRelease.listReleaseApprovalsByFeature(feature.id).catch(() => [])
      ]);

      const sumCostNullable = (
        items: readonly { readonly estimatedCostUsd: string | null }[]
      ): number | null => {
        let sum = 0;
        let hasAny = false;
        for (const item of items) {
          if (item.estimatedCostUsd !== null) {
            const parsed = Number(item.estimatedCostUsd);
            if (Number.isFinite(parsed)) {
              sum += parsed;
              hasAny = true;
            }
          }
        }
        return hasAny ? Number(sum.toFixed(6)) : null;
      };

      const llmItems = usageRecords.filter((u) => u.costCategory === "llm");
      const assetItems = usageRecords.filter((u) => u.costCategory === "asset_api");
      const infraItems = usageRecords.filter((u) => u.costCategory === "build_infra");
      let llmKnownTotalTokens = 0;
      let llmHasUnknownTokens = false;
      for (const item of llmItems) {
        if (item.inputTokens === null || item.outputTokens === null) {
          llmHasUnknownTokens = true;
        }
        llmKnownTotalTokens += (item.inputTokens ?? 0) + (item.outputTokens ?? 0);
      }

      usageSummary = {
        llmRecords: llmItems.length,
        llmKnownTotalTokens,
        llmHasUnknownTokens,
        llmKnownCostUsd: sumCostNullable(llmItems),
        assetApiRecords: assetItems.length,
        assetApiKnownCostUsd: sumCostNullable(assetItems),
        buildInfraRecords: infraItems.length,
        buildInfraKnownCostUsd: sumCostNullable(infraItems)
      };
      buildsCount = builds.length;
      artifactsCount = artifacts.length;
      releaseApprovalsCount = releaseApprovals.length;
    }

    const payload = {
      projectKey: project.projectKey,
      featureId: feature.featureId,
      featureStatus: feature.status,
      gitBranch: feature.gitBranch,
      reviewGateMode: feature.reviewGateMode,
      specRevision: revision.specRevision,
      specRevisionId: revision.id,
      snapshotHash: revision.snapshotHash,
      specGovernanceStatus: inspection.governanceStatus,
      specApproved: inspection.governanceStatus === "approved_active",
      specApprovedBy:
        inspection.governanceStatus === "approved_active" ||
        inspection.governanceStatus === "approved_superseded"
          ? (decision?.actor ?? null)
          : null,
      specDecision: decision?.decision ?? null,
      specDecidedBy: decision?.actor ?? null,
      specDecidedAt: decision?.decidedAt ?? null,
      specDecisionNote: decision?.note ?? null,
      activeSpecRevisionId: inspection.activeSpecRevisionId,
      activeSpecRevision: inspection.activeSpecRevision,
      revisionCount: inspection.revisionHistory.length,
      productionEligible: inspection.productionEligible,
      productionBlockers: inspection.productionBlockers,
      eligibleForCompletion: completion.eligibleForCompletion,
      blockingReasons: completion.blockingReasons,
      holdingLeases: leases,
      ...(detailed
        ? {
            usageSummary,
            buildsCount,
            artifactsCount,
            releaseApprovalsCount,
            llmCallsExecutedForStatus: 0
          }
        : {}),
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
      const statusLabel = formatGovernanceStatusLabel(
        inspection.governanceStatus,
        decision?.actor ?? null,
        decision?.note ?? null,
        inspection.activeSpecRevision
      );
      const lines = [
        `Feature: ${feature.featureId} (status=${feature.status}, branch=${feature.gitBranch}, review_gate_mode=${feature.reviewGateMode})`,
        `Spec Revision: ${revision.specRevision} (${revision.snapshotHash.slice(0, 12)}...) | Governance: ${statusLabel}`,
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
          `Active Spec Revision: ${inspection.activeSpecRevision ?? "none"} (total revisions: ${inspection.revisionHistory.length})`,
          `Holding Leases: ${leases.length} (${leases.map((l) => `${l.slotId}:${l.status}:token=${l.fencingToken}`).join(", ") || "none"})`,
          `Builds: ${buildsCount} | Product Artifacts: ${artifactsCount} | Release Approvals: ${releaseApprovalsCount}`,
          `Usage Telemetry (0 LLM calls to read): llm=${usageSummary?.llmRecords ?? 0} rec(s) (${usageSummary?.llmKnownTotalTokens ?? 0} known tokens${usageSummary?.llmHasUnknownTokens ? " + unknown" : ""}, cost=${usageSummary?.llmKnownCostUsd !== null && usageSummary?.llmKnownCostUsd !== undefined ? `$${usageSummary.llmKnownCostUsd}` : "unknown"}), asset_api=${usageSummary?.assetApiRecords ?? 0} (cost=${usageSummary?.assetApiKnownCostUsd !== null && usageSummary?.assetApiKnownCostUsd !== undefined ? `$${usageSummary.assetApiKnownCostUsd}` : "unknown"}), build_infra=${usageSummary?.buildInfraRecords ?? 0} (cost=${usageSummary?.buildInfraKnownCostUsd !== null && usageSummary?.buildInfraKnownCostUsd !== undefined ? `$${usageSummary.buildInfraKnownCostUsd}` : "unknown"})`,
          `Completion Eligible: ${completion.eligibleForCompletion ? "YES" : "NO"}`
        );
        if (inspection.productionBlockers.length > 0) {
          for (const blocker of inspection.productionBlockers) {
            lines.push(`  spec_blocker: ${blocker}`);
          }
        }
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
  const rawDecision = getStringFlag(args, "decision");
  const actor = getStringFlag(args, "actor");
  const note = getStringFlag(args, "note", "review-note");
  const expectedAttemptId = getStringFlag(args, "attempt");
  const expectedSpecRevision = getStringFlag(args, "revision");
  const explicitIdempotencyKey = getStringFlag(args, "idempotency-key");
  const asJson = getBooleanFlag(args, "json");

  const normalizedDecision =
    rawDecision === "reject" ? "rework" : rawDecision;

  if (
    taskId === undefined ||
    normalizedDecision === undefined ||
    actor === undefined ||
    (normalizedDecision !== "approve" &&
      normalizedDecision !== "rework" &&
      normalizedDecision !== "block")
  ) {
    process.stderr.write(
      'Usage: factory review --task <task-id> --decision <approve|rework|reject|block> --actor <human-actor> [--attempt <attempt-id>] [--revision <spec-revision>] [--note "<reason>"] [--idempotency-key <key>]\n'
    );
    return 1;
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

  const identityBoundary = "trusted_local_cli_unauthenticated" as const;

  return withControlPlaneDb(args, async ({ repos, workflow }) => {
    const task = await repos.tasks.getTaskById(taskId);
    if (task === undefined) {
      throw new Error(`Task "${taskId}" not found.`);
    }
    const revision = await repos.specRevisions.getSpecRevisionById(task.specRevisionId);
    if (revision === undefined) {
      throw new Error(`Spec revision "${task.specRevisionId}" for task "${taskId}" not found.`);
    }
    if (
      expectedSpecRevision !== undefined &&
      revision.specRevision !== expectedSpecRevision
    ) {
      throw new Error(
        `Spec revision mismatch for task "${task.taskKey}": expected "${expectedSpecRevision}", actual "${revision.specRevision}". Refusing stale review decision.`
      );
    }

    const latestAttempt = await repos.tasks.getLatestAttemptForTask(task.id);
    if (latestAttempt === undefined) {
      throw new Error(`No attempts found for task "${task.taskKey}" (${task.id}).`);
    }
    if (expectedAttemptId !== undefined && latestAttempt.id !== expectedAttemptId) {
      throw new Error(
        `Attempt mismatch for task "${task.taskKey}": requested "${expectedAttemptId}", latest attempt is "${latestAttempt.id}" (#${latestAttempt.attemptNumber}). Refusing stale review decision.`
      );
    }

    const reviewKey =
      explicitIdempotencyKey ??
      `cli:review:${task.id}:${latestAttempt.id}:${normalizedDecision}:${randomUUID()}`;

    if (normalizedDecision === "rework") {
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

      const payload = {
        ...result,
        identityBoundary,
        releaseSigningAuthorized: false,
        manualQaChecklistPath: "docs/ANDROID_MANUAL_QA_CHECKLIST.md"
      };
      writeJsonOrText(asJson, payload, () =>
        [
          `Recorded Human Review REWORK for task "${task.taskKey}" (${task.id}).`,
          `  spec_revision:     ${revision.specRevision}`,
          `  review_action_id:  ${result.reviewAction.id}`,
          `  new_attempt_id:    ${result.reworkAttempt.id} (#${result.reworkAttempt.attemptNumber}, state=${result.reworkAttempt.state})`,
          `  source_review_ref: ${result.reworkAttempt.sourceReviewActionId}`,
          `  human_feedback:    ${result.reworkAttempt.humanFeedback}`,
          `  identity_boundary: ${identityBoundary} (sufficient for local task review; NOT production release signing)`
        ].join("\n")
      );
      return 0;
    }

    if (normalizedDecision === "approve") {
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

      const payload = {
        ...result,
        identityBoundary,
        releaseSigningAuthorized: false,
        noteOnReleaseGate:
          "Task Human Review approval does NOT authorize production release signing (FCT-P2-03 requires separate explicit release approval)."
      };
      writeJsonOrText(asJson, payload, () =>
        [
          `Recorded Human Review APPROVE for task "${task.taskKey}" (${task.id}).`,
          `  spec_revision:         ${revision.specRevision}`,
          `  attempt_id:            ${latestAttempt.id} (#${latestAttempt.attemptNumber})`,
          `  review_action_id:      ${result.reviewAction.id}`,
          `  task_state:            ${result.task.currentState}`,
          `  dependency_releasable: ${String(result.dependencyEligibility.dependencyReleasable)} (${result.dependencyEligibility.reviewGateMode})`,
          `  identity_boundary:     ${identityBoundary} (NOT production release signing approval)`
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

    const payload = {
      ...result,
      identityBoundary,
      releaseSigningAuthorized: false,
      previousState: task.currentState,
      newState: result.task.currentState
    };
    writeJsonOrText(asJson, payload, () =>
      [
        `Recorded Human Review BLOCK for task "${task.taskKey}" (${task.id}).`,
        `  spec_revision:     ${revision.specRevision}`,
        `  attempt_id:        ${latestAttempt.id} (#${latestAttempt.attemptNumber})`,
        `  review_action_id:  ${result.reviewAction.id}`,
        `  state_transition:  ${task.currentState} -> ${result.task.currentState}`,
        `  reason:            ${note}`,
        `  identity_boundary: ${identityBoundary}`
      ].join("\n")
    );
    return 0;
  });
}

export async function handleReviewHistoryCommand(args: ParsedCliArgs): Promise<number> {
  const taskId = getStringFlag(args, "task");
  const asJson = getBooleanFlag(args, "json");

  if (taskId === undefined) {
    process.stderr.write("Usage: factory review history --task <task-id> [--json]\n");
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos }) => {
    const task = await repos.tasks.getTaskById(taskId);
    if (task === undefined) {
      throw new Error(`Task "${taskId}" not found.`);
    }
    const [attempts, reviewActions, auditEvents] = await Promise.all([
      repos.tasks.listAttemptsByTask(task.id),
      repos.tasks.listReviewActionsByTask(task.id),
      repos.telemetryLeases.listAuditEventsByTask(task.id)
    ]);

    const payload = {
      taskId: task.id,
      taskKey: task.taskKey,
      currentState: task.currentState,
      attempts,
      reviewActions,
      auditEvents
    };

    writeJsonOrText(asJson, payload, () => {
      const lines = [
        `Immutable Review & Attempt History for ${task.taskKey} (${task.id}, state=${task.currentState})`,
        "",
        `Attempts (${attempts.length}):`
      ];
      for (const a of attempts) {
        lines.push(
          `  #${a.attemptNumber} [${a.attemptKind}] state=${a.state} id=${a.id} commit=${a.commitSha ?? "none"} feedback=${a.humanFeedback ? JSON.stringify(a.humanFeedback) : "none"}`
        );
      }
      lines.push("", `Review Actions (${reviewActions.length}):`);
      for (const r of reviewActions) {
        lines.push(
          `  ${r.createdAt} | ${r.decision.toUpperCase()} by ${r.actor} on attempt=${r.attemptId} rev=${r.specRevision} | feedback=${r.humanFeedback ?? "(none)"}`
        );
      }
      lines.push("", `Recent Audit Events (${auditEvents.length}):`);
      for (const e of auditEvents.slice(0, 20)) {
        lines.push(`  ${e.createdAt} | ${e.eventType} by ${e.actor}`);
      }
      return lines.join("\n");
    });
    return 0;
  });
}

export async function handleReviewChecklistCommand(args: ParsedCliArgs): Promise<number> {
  const asJson = getBooleanFlag(args, "json");
  const checklistPath = resolve(process.cwd(), "docs", "ANDROID_MANUAL_QA_CHECKLIST.md");
  const exists = existsSync(checklistPath);
  const payload = {
    checklistPath,
    exists,
    executable: false,
    automatedEvaluationForbidden: true,
    note: "Human-readable Android manual QA checklist only (ADR-04). Never execute automatically or auto-mark PASS."
  };
  writeJsonOrText(asJson, payload, () =>
    [
      "Android Manual QA Checklist (Human-Readable Only — FCT-P2-02 / ADR-04)",
      `  path: ${checklistPath} (${exists ? "present" : "missing"})`,
      "  policy: For human device verification only; never executed automatically, never auto-marked PASS."
    ].join("\n")
  );
  return exists ? 0 : 1;
}

export async function handleArtifactsListCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const artifactType = getStringFlag(args, "type");
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || featureId === undefined) {
    process.stderr.write(
      "Usage: factory artifacts list --project <key> --feature <feature-id> [--type <apk|aab|ipa|source_ref|asset_ref|unity_scene|unity_prefab>] [--json]\n"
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

    const artifacts = await repos.artifactsRelease.listArtifactsByFeature(
      feature.id,
      artifactType as Parameters<typeof repos.artifactsRelease.listArtifactsByFeature>[1]
    );
    writeJsonOrText(
      asJson,
      { projectKey, featureId, count: artifacts.length, artifacts, llmTokensUsed: 0 },
      () => {
        if (artifacts.length === 0) {
          return `No registered product artifacts found for ${projectKey}/${featureId}.`;
        }
        const lines = [`Product Artifacts for ${projectKey}/${featureId} (${artifacts.length}):`];
        for (const a of artifacts) {
          lines.push(
            `  ${a.id} | ${a.artifactType} | ${a.fileName} | sha256=${a.sha256.slice(0, 12)}... | signing=${a.signingStatus} | rev=${a.specRevision}`
          );
        }
        return lines.join("\n");
      }
    );
    return 0;
  });
}

export async function handleArtifactsShowCommand(args: ParsedCliArgs): Promise<number> {
  const artifactId = getStringFlag(args, "artifact");
  const asJson = getBooleanFlag(args, "json");

  if (artifactId === undefined) {
    process.stderr.write("Usage: factory artifacts show --artifact <artifact-id> [--json]\n");
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos }) => {
    const artifact = await repos.artifactsRelease.getArtifactById(artifactId);
    if (artifact === undefined) {
      throw new Error(`Artifact "${artifactId}" not found.`);
    }
    writeJsonOrText(asJson, { artifact, llmTokensUsed: 0 }, () =>
      [
        `Product Artifact: ${artifact.id}`,
        `  type:         ${artifact.artifactType}`,
        `  file:         ${artifact.fileName} (${artifact.byteLength ?? "unknown"} bytes)`,
        `  sha256:       ${artifact.sha256}`,
        `  storage_ref:  ${artifact.storageBackend}:${artifact.storageRef}`,
        `  spec_rev:     ${artifact.specRevision} (${artifact.snapshotHash.slice(0, 12)}...)`,
        `  commit_sha:   ${artifact.gitCommitSha ?? "none"}`,
        `  signing:      ${artifact.signingStatus}`,
        `  unity:        ${artifact.unityVersion ?? "n/a"} (${artifact.buildTarget ?? "n/a"})`,
        `  created:      ${artifact.createdAt} by ${artifact.createdBy}`
      ].join("\n")
    );
    return 0;
  });
}

export async function handleBuildsListCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || featureId === undefined) {
    process.stderr.write(
      "Usage: factory builds list --project <key> --feature <feature-id> [--json]\n"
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

    const builds = await repos.artifactsRelease.listBuildsByFeature(feature.id);
    writeJsonOrText(
      asJson,
      { projectKey, featureId, count: builds.length, builds, llmTokensUsed: 0 },
      () => {
        if (builds.length === 0) {
          return `No build records found for ${projectKey}/${featureId}.`;
        }
        const lines = [`Builds for ${projectKey}/${featureId} (${builds.length}):`];
        for (const b of builds) {
          lines.push(
            `  ${b.createdAt} | ${b.buildTarget}/${b.outputFormat} | status=${b.buildStatus} | signing=${b.signingStatus} | rev=${b.specRevision} | ${b.summary}`
          );
        }
        return lines.join("\n");
      }
    );
    return 0;
  });
}

export async function handleReleaseStatusCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || featureId === undefined) {
    process.stderr.write(
      "Usage: factory release status --project <key> --feature <feature-id> [--json]\n"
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

    const [releaseApprovals, signingEvents, publishApprovals] = await Promise.all([
      repos.artifactsRelease.listReleaseApprovalsByFeature(feature.id),
      repos.artifactsRelease.listSigningEventsByFeature(feature.id),
      repos.artifactsRelease.listPublishApprovalsByFeature(feature.id)
    ]);

    const payload = {
      projectKey,
      featureId,
      releaseApprovals,
      signingEvents,
      publishApprovals,
      readOnly: true,
      llmTokensUsed: 0
    };
    writeJsonOrText(asJson, payload, () => {
      const lines = [
        `Release & Signing Status for ${projectKey}/${featureId} (read-only, 0 LLM):`,
        `  Release Signing Approvals: ${releaseApprovals.length}`,
        `  Signing Events:            ${signingEvents.length}`,
        `  Publishing Approvals:      ${publishApprovals.length}`
      ];
      for (const a of releaseApprovals.slice(0, 10)) {
        lines.push(
          `  [RELEASE ${a.decision.toUpperCase()}] channel=${a.releaseChannel} artifact=${a.artifactId} sha=${a.artifactSha256.slice(0, 12)}... by ${a.actor} (${a.identityAssuranceLevel})`
        );
      }
      for (const s of signingEvents.slice(0, 10)) {
        lines.push(
          `  [SIGN ${s.status}] tool=${s.signingTool} channel=${s.releaseChannel} signedSha=${s.signedArtifactSha256?.slice(0, 12) ?? "none"} by ${s.actor}`
        );
      }
      for (const p of publishApprovals.slice(0, 10)) {
        lines.push(
          `  [PUBLISH ${p.decision.toUpperCase()}] store=${p.storeTarget}/${p.releaseChannel} by ${p.actor} (${p.identityAssuranceLevel})`
        );
      }
      return lines.join("\n");
    });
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
const DETERMINISTIC_RUN_ALLOWED_HANDLERS: readonly RuntimeTaskHandler[] = [
  "asset_script",
  "ci_build"
];

export async function handleRunDeterministicCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const actor = getStringFlag(args, "actor");
  const commitChanges = getBooleanFlag(args, "commit");
  const dryRun = getBooleanFlag(args, "dry-run");
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy", "guardrail-policy");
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
        expectedSnapshotHash: expectedHash,
        allowedHandlers: DETERMINISTIC_RUN_ALLOWED_HANDLERS
      });
      writeJsonOrText(asJson, { dryRun: true, llmTokensUsed: 0, evaluation }, () =>
        [
          `Dry-run schedule evaluation for "${feature.featureId}" (${specRevisionKey}, handlers=[${DETERMINISTIC_RUN_ALLOWED_HANDLERS.join(", ")}], 0 LLM tokens):`,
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

    // Derive and validate repository-relative Unity project directory (root "" or subdirectory like "unity").
    let unityProjectRelativePath: string;
    try {
      unityProjectRelativePath = resolveUnityProjectRelativePath(
        project.repoRoot,
        project.unityProjectPath
      );
    } catch (error) {
      const msg = `BLOCKED: Invalid Unity project path configuration: ${formatCliError(error)}`;
      writeJsonOrText(asJson, { status: "BLOCKED", reason: msg }, () => msg);
      return 2;
    }

    const guardrailPolicy =
      guardrailPolicyPath !== undefined
        ? loadGuardrailPolicyFromYaml(resolve(guardrailPolicyPath))
        : undefined;
    const guardrails = new ScopeDiffGuardrails({
      ...(guardrailPolicy !== undefined ? { policy: guardrailPolicy } : {}),
      repos
    });
    const staticRunner = new StaticCheckRunner({ guardrails });

    const worktreeManager = new FixedWorktreeManager(
      {
        repoRoot: project.repoRoot,
        worktreesRoot,
        baseBranch,
        featureBranchPattern: config.paths.gitFeatureBranchPattern,
        unityProjectRelativePath
      },
      { db, repos, workflow, leaseGuard: scheduler.leases }
    );

    // Pre-claim fixed worktree slot initialization (H-08A):
    // Safely initializes slot-1 if not yet registered; refuses while Unity is active,
    // while any lease is held, or if an unregistered directory exists on disk.
    const slotInspection = await worktreeManager.inspectSlot(project.id);
    if (!slotInspection.registeredInGit) {
      try {
        await worktreeManager.ensureSlotInitialized({
          projectId: project.id,
          actor
        });
      } catch (initError) {
        const msg = `BLOCKED: Failed to initialize persistent worktree slot "${worktreeManager.slotId}": ${formatCliError(initError)}`;
        writeJsonOrText(
          asJson,
          { status: "BLOCKED", slotId: worktreeManager.slotId, reason: msg },
          () => msg
        );
        return 2;
      }
    }

    const leaseTtlMs = scheduler.defaultLeaseTtlMs;
    const cycle = await scheduler.scheduleNextTask({
      projectId: project.id,
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      expectedSpecRevision: specRevisionKey,
      expectedSnapshotHash: expectedHash,
      holderId: `cli:${hostname()}:${process.pid}`,
      actor,
      leaseTtlMs,
      ownerPid: process.pid,
      ownerHostname: hostname(),
      allowedHandlers: DETERMINISTIC_RUN_ALLOWED_HANDLERS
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

    // Start deterministic lease renewal heartbeat immediately after claim (H-09)
    // so long-running Unity batchmode compilations retain valid ownership without expiry.
    const heartbeat: LeaseHeartbeatHandle = scheduler.leases.startLeaseHeartbeat(
      cycle.slot.lease,
      { ttlMs: leaseTtlMs }
    );

    let taskLifecycleState: "Ready" | "Running" | "Static Check" | "Terminal" = "Ready";
    let activeTask: TaskRecord = cycle.task;
    let activeAttempt: TaskAttemptRecord = cycle.attempt;
    let unityExecutionStarted = false;
    let commitSha: string | null = null;
    let reconcileRecoveryRequired = false;

    const isBlockerFailure = (error: unknown): boolean => {
      if (heartbeat.failed) {
        return true;
      }
      if (error instanceof SchedulerError) {
        return (
          error.code === "SCH_LEASE_EXPIRED" ||
          error.code === "SCH_STALE_LEASE_FENCING" ||
          error.code === "SCH_SLOT_CONFLICT" ||
          error.code === "SCH_SLOT_RECOVERY_BLOCKED"
        );
      }
      if (error instanceof WorktreeError) {
        return (
          error.code === "WT_STALE_LEASE_FENCING" ||
          error.code === "WT_UNITY_PROCESS_ACTIVE" ||
          error.code === "WT_UNITY_PROBE_UNCERTAIN" ||
          error.code === "WT_ACTIVE_LEASE_BLOCKS_OP" ||
          error.code === "WT_OWNERSHIP_UNCERTAIN" ||
          error.code === "WT_NOT_ISOLATED_WORKTREE" ||
          error.code === "WT_DIRTY_WORKING_TREE" ||
          error.code === "WT_INVALID_INPUT"
        );
      }
      return false;
    };

    const recordFailureAndBlockSafely = async (params: {
      readonly fromState: "Running" | "Static Check";
      readonly staticCheckStatus?: Extract<StaticCheckStatus, "fail" | "blocked">;
      readonly reason: string;
      readonly errorSlice?: string;
    }): Promise<void> => {
      await workflow.recordFailure({
        taskId: activeTask.id,
        attemptId: activeAttempt.id,
        expectedSpecRevisionId: revision.id,
        expectedFromState: params.fromState,
        actor,
        ...(params.staticCheckStatus !== undefined
          ? { staticCheckStatus: params.staticCheckStatus }
          : {}),
        ...(config.budgets.errorSliceMaxBytes !== undefined
          ? { errorSliceMaxBytes: config.budgets.errorSliceMaxBytes }
          : {}),
        failureReason: params.reason,
        errorSlice: params.errorSlice ?? params.reason
      });
      await workflow.resolveFailedTask({
        taskId: activeTask.id,
        failedAttemptId: activeAttempt.id,
        expectedSpecRevisionId: revision.id,
        expectedSpecRevision: specRevisionKey,
        expectedSnapshotHash: expectedHash,
        actor,
        recoverable: false,
        forceBlockReason: params.reason
      });
      taskLifecycleState = "Terminal";
    };

    try {
      heartbeat.assertHealthy();

      const prepared = await worktreeManager.prepareTaskOnFeatureBranch({
        slot: { ...cycle.slot, lease: heartbeat.currentClaim },
        featureId: feature.featureId,
        taskRunId: cycle.attempt.taskRunId,
        actor,
        ownerPid: process.pid,
        ownerHostname: hostname()
      });

      // Validate canonical Unity project root inside the prepared worktree BEFORE Ready -> Running (H-08B).
      const verifiedUnityProjectPath = worktreeManager.resolveVerifiedUnityProjectPath();

      heartbeat.assertHealthy();

      const started = await scheduler.startClaimedTask({
        claim: {
          ...cycle,
          slot: { ...cycle.slot, lease: heartbeat.currentClaim }
        },
        actor,
        beforeTaskRef: prepared.beforeTaskRef
      });
      activeTask = started.task;
      activeAttempt = started.attempt;
      taskLifecycleState = "Running";

      heartbeat.assertHealthy();

      await workflow.enterStaticCheck({
        taskId: activeTask.id,
        attemptId: activeAttempt.id,
        expectedSpecRevisionId: revision.id,
        actor
      });
      taskLifecycleState = "Static Check";

      heartbeat.assertHealthy();

      // Mandatory P0-08 guardrails + P0-12 Static Check runner (never bypassed),
      // wired with heartbeat.signal so lease loss immediately aborts/isolates Unity execution.
      unityExecutionStarted = true;
      const checkResult = await staticRunner.run({
        projectId: project.id,
        featureRecordId: feature.id,
        specRevisionId: revision.id,
        taskId: activeTask.id,
        taskKey: activeTask.taskKey,
        attemptId: activeAttempt.id,
        worktreePath: prepared.worktreePath,
        unityProjectPath: verifiedUnityProjectPath,
        taskScope: activeTask.scope,
        actor,
        abortSignal: heartbeat.signal,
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

      // If lease renewal failed while static checks / Unity ran, block execution & refuse commit (H-09 + H-10).
      if (heartbeat.failed) {
        const leaseReason = `Lease heartbeat failed during Static Check execution; refusing commit authorization: ${formatCliError(heartbeat.failureError ?? new Error("lease lost"))}`;
        try {
          await recordFailureAndBlockSafely({
            fromState: "Static Check",
            staticCheckStatus: "blocked",
            reason: leaseReason,
            errorSlice: leaseReason
          });
        } catch {
          // Preserve original lease failure if DB is also unreachable.
        }
        writeJsonOrText(
          asJson,
          {
            status: "BLOCKED",
            taskKey: activeTask.taskKey,
            persistedStaticCheckStatus: "blocked",
            reason: leaseReason,
            checkResult
          },
          () => `BLOCKED: ${leaseReason}`
        );
        return 2;
      }

      if (checkResult.overallOutcome === "BLOCKED" || checkResult.overallOutcome === "NOT_VERIFIED") {
        // Persist static_check_status="blocked" (NOT "fail") for environment/verification blockers (H-10).
        const persistedStaticStatus: Extract<StaticCheckStatus, "fail" | "blocked"> =
          checkResult.persistedStatus === "fail" ? "fail" : "blocked";
        await recordFailureAndBlockSafely({
          fromState: "Static Check",
          staticCheckStatus: persistedStaticStatus,
          reason: checkResult.summary,
          errorSlice: checkResult.diagnostics?.formattedPayload ?? checkResult.summary
        });
        writeJsonOrText(
          asJson,
          {
            status: checkResult.overallOutcome,
            taskKey: activeTask.taskKey,
            persistedStaticCheckStatus: persistedStaticStatus,
            checkResult
          },
          () => `${checkResult.overallOutcome}: ${checkResult.summary}`
        );
        return 2;
      }

      if (checkResult.overallOutcome === "FAIL") {
        await recordFailureAndBlockSafely({
          fromState: "Static Check",
          staticCheckStatus: "fail",
          reason: checkResult.summary,
          errorSlice: checkResult.diagnostics?.formattedPayload ?? checkResult.summary
        });
        writeJsonOrText(
          asJson,
          {
            status: "FAIL",
            taskKey: activeTask.taskKey,
            persistedStaticCheckStatus: "fail",
            checkResult
          },
          () => `FAIL: ${checkResult.summary}`
        );
        return 1;
      }

      heartbeat.assertHealthy();

      // Step 1: Record Static Check PASS while keeping the task in "Static Check"
      // (NOT yet entering Human Review and NOT releasing milestone_only dependencies — H-05).
      await workflow.recordStaticCheckPass({
        taskId: activeTask.id,
        attemptId: activeAttempt.id,
        expectedSpecRevisionId: revision.id,
        actor,
        staticCheckStatus: "pass",
        summary: checkResult.summary
      });

      const hasChangedFiles = checkResult.guardrailEvaluation.diff.allChangedPaths.length > 0;

      if (hasChangedFiles && !commitChanges) {
        const uncommittedReason = `Worktree contains ${checkResult.guardrailEvaluation.diff.allChangedPaths.length} verified changed file(s) but --commit was not passed; refusing to enter Human Review or release dependencies without a committed SHA.`;
        await recordFailureAndBlockSafely({
          fromState: "Static Check",
          staticCheckStatus: "blocked",
          reason: uncommittedReason,
          errorSlice: uncommittedReason
        });
        writeJsonOrText(
          asJson,
          {
            status: "BLOCKED",
            taskKey: activeTask.taskKey,
            persistedStaticCheckStatus: "blocked",
            reason: uncommittedReason,
            checkResult
          },
          () => `BLOCKED: ${uncommittedReason}`
        );
        return 2;
      }

      // Step 2: Execute guarded Git commit strictly BEFORE transitioning to Human Review (H-05).
      if (hasChangedFiles && commitChanges) {
        heartbeat.assertHealthy();
        const commitPolicy = new GuardedCommitPolicy({
          repos,
          worktreeManager,
          guardrails
        });
        try {
          const committed = await commitPolicy.commitAuthorizedTaskChanges({
            slot: { ...cycle.slot, lease: heartbeat.currentClaim },
            taskId: activeTask.id,
            taskKey: activeTask.taskKey,
            taskRunId: activeAttempt.taskRunId,
            attemptId: activeAttempt.id,
            specRevisionId: revision.id,
            specRevision: specRevisionKey,
            staticCheckPassed: true,
            commitSummary: activeTask.title ?? `deterministic task ${activeTask.taskKey}`,
            actor
          });
          commitSha = committed.commit.commitSha;
        } catch (commitError) {
          const commitReason = formatCliError(commitError);
          const isPersistencePartialFailure =
            commitError instanceof WorktreeError &&
            commitError.code === "WT_COMMIT_PERSISTENCE_FAILED";
          const isDuplicateCommit =
            commitError instanceof WorktreeError &&
            commitError.code === "WT_DUPLICATE_COMMIT";
          const requiresReconcile = isPersistencePartialFailure || isDuplicateCommit;
          const partialCommitSha =
            commitError instanceof WorktreeError ? (commitError.details.commitSha ?? null) : null;

          // If Git commit already exists on disk (WT_COMMIT_PERSISTENCE_FAILED or
          // WT_DUPLICATE_COMMIT), preserve Group 1 H-05 recoverability in "Static Check"
          // (never discarding the commit or overwriting static_check_status="pass").
          if (requiresReconcile) {
            reconcileRecoveryRequired = true;
          } else {
            const commitBlocker = isBlockerFailure(commitError);
            try {
              await recordFailureAndBlockSafely({
                fromState: "Static Check",
                staticCheckStatus: commitBlocker ? "blocked" : "fail",
                reason: commitReason,
                errorSlice: commitReason
              });
            } catch {
              // If DB is unavailable, task remains in "Static Check" (never Human Review).
            }
          }

          const blocker = requiresReconcile || isBlockerFailure(commitError);
          const statusLabel = blocker ? "BLOCKED" : "FAIL";
          writeJsonOrText(
            asJson,
            {
              status: statusLabel,
              taskKey: activeTask.taskKey,
              commitSha: partialCommitSha,
              recoveryRequired: requiresReconcile,
              reason: commitReason,
              checkResult
            },
            () => `${statusLabel}: ${commitReason}`
          );
          return blocker ? 2 : 1;
        }
      }

      heartbeat.assertHealthy();

      // Step 3: Transition Static Check -> Human Review ONLY AFTER verified commit succeeds (H-05).
      const transitioned = await workflow.completeStaticCheckPass({
        taskId: activeTask.id,
        attemptId: activeAttempt.id,
        expectedSpecRevisionId: revision.id,
        actor,
        staticCheckStatus: "pass",
        commitSha,
        requireCommittedSha: hasChangedFiles
      });
      taskLifecycleState = "Terminal";

      writeJsonOrText(
        asJson,
        {
          status: "PASS",
          llmTokensUsed: 0,
          taskKey: activeTask.taskKey,
          state: transitioned.task.currentState,
          unityProjectPath: verifiedUnityProjectPath,
          commitSha,
          leaseRenewals: heartbeat.renewalCount,
          dependencyEligibility: transitioned.dependencyEligibility,
          checkResult
        },
        () =>
          [
            `PASS: Deterministic task "${activeTask.taskKey}" cleared P0-08 guardrails and P0-12 static checks (0 LLM tokens).`,
            `  state: ${transitioned.task.currentState}`,
            `  unity_project_path: ${verifiedUnityProjectPath}`,
            `  commit_sha: ${commitSha ?? "(no worktree file changes to commit)"}`,
            `  dependency_releasable: ${String(transitioned.dependencyEligibility.dependencyReleasable)} (${transitioned.dependencyEligibility.reason})`
          ].join("\n")
      );
      return 0;
    } catch (unexpectedError) {
      const effectiveError =
        heartbeat.failed && heartbeat.failureError !== null
          ? heartbeat.failureError
          : unexpectedError;
      const reason = formatCliError(effectiveError);
      const blocker = isBlockerFailure(effectiveError);

      // Preserve H-05 recovery semantics if a Git commit already succeeded before an error.
      if (reconcileRecoveryRequired || commitSha !== null) {
        const recoveryMsg = `Post-commit transition error after verified commit "${commitSha ?? "unknown"}"; preserving recoverable "Static Check" state without discarding commit: ${reason}`;
        writeJsonOrText(
          asJson,
          {
            status: "BLOCKED",
            taskKey: activeTask.taskKey,
            state: "Static Check",
            commitSha,
            recoveryRequired: true,
            reason: recoveryMsg
          },
          () => `BLOCKED: ${recoveryMsg}`
        );
        return 2;
      }

      // Recover in-flight attempts in Running or Static Check so scheduler is never permanently stuck (H-08C).
      // Errors before Running (taskLifecycleState === "Ready") NEVER trigger invalid Ready -> Failed transitions.
      if (taskLifecycleState === "Running" || taskLifecycleState === "Static Check") {
        const persistedStaticStatus: Extract<StaticCheckStatus, "fail" | "blocked"> | undefined =
          taskLifecycleState === "Static Check"
            ? (blocker ? "blocked" : "fail")
            : (blocker ? "blocked" : undefined);
        try {
          await recordFailureAndBlockSafely({
            fromState: taskLifecycleState,
            ...(persistedStaticStatus !== undefined
              ? { staticCheckStatus: persistedStaticStatus }
              : {}),
            reason,
            errorSlice: reason
          });
        } catch {
          // Preserve original failure even if PostgreSQL recovery persistence also fails.
        }
      }

      const statusLabel = blocker ? "BLOCKED" : "FAIL";
      writeJsonOrText(
        asJson,
        {
          status: statusLabel,
          taskKey: activeTask.taskKey,
          state: taskLifecycleState === "Terminal" ? "Blocked" : taskLifecycleState,
          reason
        },
        () => `${statusLabel}: ${reason}`
      );
      return blocker ? 2 : 1;
    } finally {
      // Always stop heartbeat and await any in-flight renewal before evaluating lease release (H-09).
      await heartbeat.stop();

      // Never release a lease whose heartbeat failed (preserve recovery_blocked / fencing safety),
      // and never release while an active Unity process may still be writing to the slot (H-08C + H-09).
      if (!heartbeat.failed) {
        let safeToRelease = true;
        if (unityExecutionStarted) {
          try {
            const unityProbe = await worktreeManager.probeActiveUnityInSlot();
            safeToRelease = unityProbe.probeReliable && unityProbe.activeProcesses.length === 0;
            if (!safeToRelease) {
              try {
                await repos.telemetryLeases.appendAuditEvent({
                  projectId: project.id,
                  featureRecordId: feature.id,
                  specRevisionId: revision.id,
                  taskId: activeTask.id,
                  attemptId: activeAttempt.id,
                  eventType: "lease.release_deferred_active_unity",
                  actor,
                  payload: {
                    lease_id: heartbeat.currentClaim.leaseId,
                    slot_id: worktreeManager.slotId,
                    probe_reliable: unityProbe.probeReliable,
                    active_unity_pids: unityProbe.activeProcesses.map((p) => p.pid),
                    reason: unityProbe.reason ?? "active Unity process detected"
                  }
                });
              } catch {
                // Best-effort audit record; lease remains safely unreleased.
              }
            }
          } catch {
            safeToRelease = false;
          }
        }

        if (safeToRelease) {
          try {
            await scheduler.leases.releaseClaimedLease(heartbeat.currentClaim, actor);
          } catch {
            // Lease may already be released (e.g., by startClaimedTask on failure) or expired/recovery_blocked.
          }
        }
      }
    }
  });
}

export function formatCliError(error: unknown): string {
  if (error instanceof WorkflowError) {
    return redactSecretsFromText(error.message);
  }
  if (
    error instanceof RepositoryError ||
    error instanceof CliArgError ||
    error instanceof SchedulerError ||
    error instanceof WorktreeError
  ) {
    const prefix = `[${error.code}] `;
    const msg = error.message.startsWith(prefix) ? error.message : `${prefix}${error.message}`;
    return redactSecretsFromText(msg);
  }
  if (error instanceof FactoryConfigError) {
    return redactSecretsFromText(`[FACTORY_CONFIG_ERROR] ${error.message}`);
  }
  if (error instanceof ContractValidationError) {
    return redactSecretsFromText(`[CONTRACT_VALIDATION_ERROR] ${error.message}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  return redactSecretsFromText(message);
}
