import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import {
  ContractValidationError,
  type ReviewGateMode,
  type RuntimeTaskHandler,
  type UnityAndroidOutputFormat
} from "@game-factory/contracts";
import {
  aggregateCostTelemetry,
  applyMigrations,
  ArtifactStoreError,
  assertHumanReviewActor,
  assertNoSymlinkInAncestorsAndTarget,
  assertPathAbsentAndNotSymlink,
  assertRegularNonSymlinkFile,
  canonicalizePathSafely,
  captureRegularFileIdentity,
  ChildProcessGitRunner,
  createFactoryRepositories,
  createGitSourceBaselineInspector,
  createMultiProjectCoordinatorFromFactoryConfig,
  createPostgresDatabaseFromConfig,
  DagScheduler,
  DEFAULT_GUARDRAIL_POLICY,
  DEFAULT_RELEASE_SIGNING_POLICY,
  DEFAULT_SLOT_RESOURCE_TYPE,
  evaluateReleaseSigningGate,
  type FileIdentitySnapshot,
  type VersionedPricingTable,
  FactoryConfigError,
  FixedWorktreeManager,
  inspectPathLstat,
  isCanonicalPathInsideOrEqual,
  isCanonicalPathStrictlyInside,
  loadFactoryConfig,
  MultiProjectError,
  normalizeForFsCompare,
  ReleaseGateError,
  resolveAndLoadGuardrailPolicy,
  resolveGuardrailPolicyForUnityProject,
  redactSecretsFromText,
  RepositoryError,
  resolveDefaultMigrationsDir,
  resolveFeatureBranchName,
  resolveUnityProjectRelativePath,
  SchedulerError,
  SecretStoreRegistry,
  SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
  SourceBaselineVerificationService,
  SpecRevisionGovernanceService,
  unlinkRegularFileIfIdentityMatches,
  validateRelativeStorageRef,
  WorkflowEngine,
  WorkflowError,
  WorktreeError,
  type AndroidReleaseSignResult,
  type BootstrapFeatureBranchInput,
  type BootstrapFeatureBranchResult,
  type DiagnoseRevisionBaselineInput,
  type DiagnoseRevisionBaselineResult,
  type DiskSpecArtifactPaths,
  type FactoryConfig,
  type FactoryRepositories,
  type PostgresDatabase,
  type ProjectRecord,
  type QuarantineActiveBaselineInput,
  type QuarantineActiveBaselineResult,
  type SourceBaselineGitInspector,
  type SourceBaselineVerificationMethod,
  type SpecRevisionGovernanceStatus,
  type VerifyBaselineProposalInput,
  type VerifyBaselineProposalResult
} from "@game-factory/core";
import { defaultToolAllowlistForHandler } from "@game-factory/worker";
import { CliArgError, getBooleanFlag, getStringFlag, type ParsedCliArgs } from "./args.js";
import { createProductionFactoryRuntime } from "./composition/index.js";
import { runFactoryDoctor } from "./doctor.js";
import { buildFeatureStatusPayload, formatFeatureStatusText } from "./status-presentation.js";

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
    maxConcurrency: Math.min(
      loaded.config.paths.mvpConcurrency,
      loaded.config.multiProject.globalMaxConcurrency
    ),
    globalMaxConcurrency: loaded.config.multiProject.globalMaxConcurrency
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
  const resolvedGuardrails = resolveAndLoadGuardrailPolicy({
    ...(guardrailPolicyPath !== undefined ? { explicitPath: guardrailPolicyPath } : {}),
    searchRoots: [project.repoRoot, process.cwd()]
  });
  const explicitGuardrailPolicy =
    resolvedGuardrails.source !== "default" ? resolvedGuardrails.policy : undefined;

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

  return withControlPlaneDb(args, async ({ config, repos }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found. Run \`factory project init\` first.`);
    }

    const resolvedGuardrails = resolveAndLoadGuardrailPolicy({
      ...(guardrailPolicyPath !== undefined ? { explicitPath: guardrailPolicyPath } : {}),
      searchRoots: [project.repoRoot, process.cwd()]
    });
    const explicitGuardrailPolicy =
      resolvedGuardrails.source !== "default" ? resolvedGuardrails.policy : undefined;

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
      expectedProjectId: project.id,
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

    const presentationInput = {
      project,
      feature,
      revision,
      governanceStatus: inspection.governanceStatus,
      decision,
      activeSpecRevisionId: inspection.activeSpecRevisionId,
      activeSpecRevision: inspection.activeSpecRevision,
      revisionCount: inspection.revisionHistory.length,
      productionEligible: inspection.productionEligible,
      productionBlockers: inspection.productionBlockers,
      completion,
      holdingLeases: leases,
      tasks,
      detailed,
      usageSummary,
      buildsCount,
      artifactsCount,
      releaseApprovalsCount
    };

    const payload = buildFeatureStatusPayload(presentationInput);

    writeJsonOrText(asJson, payload, () => {
      const statusLabel = formatGovernanceStatusLabel(
        inspection.governanceStatus,
        decision?.actor ?? null,
        decision?.note ?? null,
        inspection.activeSpecRevision
      );
      return formatFeatureStatusText(presentationInput, statusLabel);
    });

    return 0;
  });
}

async function resolveAuthorizedProjectScope(
  repos: FactoryRepositories,
  explicitProjectKey: string | undefined
): Promise<ProjectRecord> {
  if (explicitProjectKey !== undefined) {
    const project = await repos.projects.getProjectByKey(explicitProjectKey);
    if (project === undefined) {
      throw new Error(`Project "${explicitProjectKey}" not found.`);
    }
    return project;
  }

  const allProjects = await repos.projects.listProjects();
  if (allProjects.length === 0) {
    throw new Error("No projects exist in the Control Plane database. Run `factory project init` first.");
  }
  if (allProjects.length > 1) {
    const keys = allProjects.map((p) => p.projectKey).join(", ");
    throw new Error(
      `Multiple projects are registered (${keys}); pass --project <project-key> to enforce explicit project scoping and prevent cross-project access.`
    );
  }
  return allProjects[0]!;
}

export async function handleReviewCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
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
      'Usage: factory review [--project <key>] --task <task-id> --decision <approve|rework|reject|block> --actor <human-actor> [--attempt <attempt-id>] [--revision <spec-revision>] [--note "<reason>"] [--idempotency-key <key>]\n'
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
    const scopedProject = await resolveAuthorizedProjectScope(repos, projectKey);
    const task = await repos.tasks.getTaskById(taskId);
    if (task === undefined) {
      throw new Error(`Task "${taskId}" not found.`);
    }
    if (task.projectId !== scopedProject.id) {
      throw new Error(
        `Cross-project access denied: task "${taskId}" does not belong to project "${scopedProject.projectKey}".`
      );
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
  const projectKey = getStringFlag(args, "project");
  const taskId = getStringFlag(args, "task");
  const asJson = getBooleanFlag(args, "json");

  if (taskId === undefined) {
    process.stderr.write("Usage: factory review history [--project <key>] --task <task-id> [--json]\n");
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos }) => {
    const scopedProject = await resolveAuthorizedProjectScope(repos, projectKey);
    const task = await repos.tasks.getTaskById(taskId);
    if (task === undefined) {
      throw new Error(`Task "${taskId}" not found.`);
    }
    if (task.projectId !== scopedProject.id) {
      throw new Error(
        `Cross-project access denied: task "${taskId}" does not belong to project "${scopedProject.projectKey}".`
      );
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
  const projectKey = getStringFlag(args, "project");
  const artifactId = getStringFlag(args, "artifact");
  const asJson = getBooleanFlag(args, "json");

  if (artifactId === undefined) {
    process.stderr.write("Usage: factory artifacts show [--project <key>] --artifact <artifact-id> [--json]\n");
    return 1;
  }

  return withControlPlaneDb(args, async ({ repos }) => {
    const scopedProject = await resolveAuthorizedProjectScope(repos, projectKey);
    const artifact = await repos.artifactsRelease.getArtifactById(artifactId);
    if (artifact === undefined) {
      throw new Error(`Artifact "${artifactId}" not found.`);
    }
    if (artifact.projectId !== scopedProject.id) {
      throw new Error(
        `Cross-project access denied: artifact "${artifactId}" does not belong to project "${scopedProject.projectKey}".`
      );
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

function loadOptionalPricingTable(pricingPath: string | undefined): VersionedPricingTable | undefined {
  if (pricingPath === undefined) {
    return undefined;
  }
  const abs = resolve(pricingPath);
  const raw = readFileSync(abs, "utf8");
  return JSON.parse(raw) as VersionedPricingTable;
}

export async function handleCostsCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const pricingPath = getStringFlag(args, "pricing");
  const breakdown = getBooleanFlag(args, "breakdown");
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined) {
    process.stderr.write(
      "Usage: factory costs --project <key> [--feature <feature-id>] [--breakdown] [--pricing <pricing.json>] [--json]\n"
    );
    return 1;
  }

  const pricingTable = loadOptionalPricingTable(pricingPath);

  return withControlPlaneDb(args, async ({ repos }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found.`);
    }

    let featureRecordId: string | undefined;
    let scopeLabel = `project:${project.projectKey}`;
    let usageRecords;
    let builds: Awaited<ReturnType<typeof repos.artifactsRelease.listBuildsByFeature>> = [];
    let attempts: Awaited<ReturnType<typeof repos.tasks.listAttemptsByProject>> = [];

    if (featureId !== undefined) {
      const feature = await repos.projects.getFeatureByKey(project.id, featureId);
      if (feature === undefined) {
        throw new Error(`Feature "${featureId}" not found in project "${projectKey}".`);
      }
      featureRecordId = feature.id;
      scopeLabel = `feature:${project.projectKey}/${feature.featureId}`;
      usageRecords = await repos.telemetryLeases.listToolUsageByFeature(feature.id);
      builds = await repos.artifactsRelease.listBuildsByFeature(feature.id);
      attempts = await repos.tasks.listAttemptsByFeature(project.id, feature.id);
    } else {
      usageRecords = await repos.telemetryLeases.listToolUsageByProject(project.id);
      builds = await repos.artifactsRelease.listBuildsByProject(project.id);
      attempts = await repos.tasks.listAttemptsByProject(project.id);
    }

    const report = aggregateCostTelemetry({
      scopeLabel,
      projectId: project.id,
      ...(featureRecordId !== undefined ? { featureRecordId } : {}),
      usageRecords,
      builds,
      attempts,
      ...(pricingTable !== undefined ? { pricingTable } : {})
    });

    writeJsonOrText(asJson, report, () => {
      const fmtUsd = (val: number | null, complete: boolean, est: boolean): string =>
        val === null
          ? "unknown"
          : `$${val.toFixed(6)}${est ? " (estimate)" : ""}${complete ? "" : " (incomplete)"}`;
      const buildSummaryText =
        report.buildInfra.recordCount === 0
          ? "no recorded builds"
          : `${fmtUsd(report.buildInfra.knownUsd, report.buildInfra.complete, report.buildInfra.isEstimate)} | durationMs=${report.buildInfra.totalMeasuredDurationMs} (android=${report.buildInfra.androidBuildCount}, ios=${report.buildInfra.iosBuildCount})`;
      const retryCostText =
        report.retryCost.retryKnownUsd !== null
          ? `$${report.retryCost.retryKnownUsd.toFixed(6)}${report.retryCost.retryHasUnknownMetrics ? " (incomplete)" : ""}`
          : "unknown";
      const lines = [
        `Cost & Telemetry Report — ${report.scopeLabel} (0 LLM tokens used for report)`,
        `  Pricing Table: ${report.pricingVersion ?? "none (provider-reported only)"} | Currency: ${report.currency}`,
        `  LLM Cost:         ${fmtUsd(report.llm.knownUsd, report.llm.complete, report.llm.isEstimate)} | records=${report.llm.recordCount} | knownTokens=${report.llm.knownTotalTokens} (unknownTokenRecords=${report.llm.recordsWithUnknownTokens})`,
        `  Asset API Cost:   ${fmtUsd(report.assetApi.knownUsd, report.assetApi.complete, report.assetApi.isEstimate)} | calls=${report.assetApi.recordCount} (failedBillable=${report.assetApi.failedBillableCount})`,
        `  Build Infra Cost: ${buildSummaryText}`,
        `  Known Subtotal:   ${report.knownSubtotalUsd !== null ? `$${report.knownSubtotalUsd.toFixed(6)}` : "unknown"} | overallComplete=${String(report.overallComplete)}${report.missingCategories.length > 0 ? ` | missing=[${report.missingCategories.join(", ")}]` : ""}`,
        `  Prompt Cache:     observedRatio=${String(report.promptCache.observedCacheHitRatio)} | observedCached=${report.promptCache.observedCachedInputTokens}/${report.promptCache.observedInputTokens} | estSavingsUsd=${String(report.promptCache.estimatedCacheSavingsUsd)}`,
        `  Retry Cost:       initial=${report.retryCost.initialAttemptRecords} | compileRetries=${report.retryCost.compileRetryRecords} | reworkRecords=${report.retryCost.reworkAttemptRecords} | retryKnownTokens=${report.retryCost.retryKnownTokens} | retryCost=${retryCostText}`
      ];
      if (breakdown && report.llm.byProviderModel.length > 0) {
        lines.push("", "  LLM Provider/Model Breakdown:");
        for (const row of report.llm.byProviderModel) {
          lines.push(
            `    - ${row.provider}/${row.model}: calls=${row.recordCount} in=${row.knownInputTokens} cached=${row.knownCachedInputTokens} out=${row.knownOutputTokens} cost=${row.knownUsd !== null ? `$${row.knownUsd.toFixed(6)}` : "unknown"} (${row.measurementSource})`
          );
        }
      }
      if (report.recommendations.length > 0) {
        lines.push("", "  Deterministic Recommendations (0 LLM):");
        for (const rec of report.recommendations) {
          lines.push(`    - [${rec.severity.toUpperCase()} ${rec.ruleId}] ${rec.summary}`);
        }
      }
      return lines.join("\n");
    });
    return 0;
  });
}

export async function handleUsageCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || featureId === undefined) {
    process.stderr.write(
      "Usage: factory usage --project <key> --feature <feature-id> [--json]\n"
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

    const usageRecords = await repos.telemetryLeases.listToolUsageByFeature(feature.id);
    const payload = {
      projectKey,
      featureId,
      recordCount: usageRecords.length,
      llmTokensUsedForQuery: 0,
      usageRecords
    };
    writeJsonOrText(asJson, payload, () => {
      if (usageRecords.length === 0) {
        return `No tool usage records found for ${projectKey}/${featureId}.`;
      }
      const lines = [`Usage Telemetry Records for ${projectKey}/${featureId} (${usageRecords.length}):`];
      for (const u of usageRecords.slice(0, 50)) {
        lines.push(
          `  ${u.recordedAt} | ${u.costCategory} | handler=${u.handler} | ${u.provider ?? "n/a"}/${u.model ?? "n/a"} | in=${u.inputTokens ?? "unknown"} cached=${u.cachedInputTokens ?? "unknown"} out=${u.outputTokens ?? "unknown"} turns=${u.turnsUsed} status=${u.executionStatus}`
        );
      }
      return lines.join("\n");
    });
    return 0;
  });
}

export async function handleSchedulerStatusCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const asJson = getBooleanFlag(args, "json");

  return withControlPlaneDb(args, async ({ config, repos }) => {
    const allDbProjects = await repos.projects.listProjects();
    const dbProjectIdsByKey = new Map(
      allDbProjects.map((p) => [p.projectKey.toLowerCase(), p.id] as const)
    );
    const coordinator = createMultiProjectCoordinatorFromFactoryConfig(config, dbProjectIdsByKey);

    if (coordinator !== null) {
      const snapshot = await coordinator.inspectGlobalConcurrency(repos);
      const filteredProjects =
        projectKey !== undefined
          ? snapshot.projects.filter(
              (p) => p.projectKey.toLowerCase() === projectKey.trim().toLowerCase()
            )
          : snapshot.projects;
      const payload = {
        ...snapshot,
        llmTokensUsed: 0,
        configuredMvpConcurrency: config.paths.mvpConcurrency,
        multiProjectRegistryActive: true,
        projects: filteredProjects
      };
      writeJsonOrText(asJson, payload, () => {
        const lines = [
          `Scheduler & Multi-Project Slot Status (0 LLM tokens, MultiProjectCoordinator active)`,
          `  Global Max Concurrency:  ${payload.globalMaxConcurrency} (available=${payload.globalAvailableSlots})`,
          `  Isolated Cache Verified: ${String(payload.isolatedCacheVerified)}`,
          `  Registered Projects:     ${payload.projects.length}`,
          `  Holding Slot Leases:     ${payload.totalHoldingLeases} (recovery_blocked=${payload.totalRecoveryBlockedLeases})`
        ];
        for (const p of payload.projects) {
          lines.push(
            `  - ${p.projectKey} (${p.projectId}): slots=${p.configuredSlotCount}, effectiveMax=${p.effectiveMaxConcurrency}, active=${p.activeLeaseCount}, recoveryBlocked=${p.recoveryBlockedCount}, available=[${p.availableSlotIds.join(", ") || "none"}]`
          );
        }
        return lines.join("\n");
      });
      return 0;
    }

    const projects =
      projectKey !== undefined
        ? (() => [projectKey])()
        : allDbProjects.map((p) => p.projectKey);

    const resolvedProjects = [];
    for (const key of projects) {
      const rec = await repos.projects.getProjectByKey(key);
      if (rec !== undefined) {
        resolvedProjects.push(rec);
      }
    }

    const holdingLeases = await repos.telemetryLeases.listAllHoldingLeases(
      DEFAULT_SLOT_RESOURCE_TYPE
    );
    const payload = {
      checkedAtUtc: new Date().toISOString(),
      llmTokensUsed: 0,
      multiProjectRegistryActive: false,
      globalMaxConcurrency: config.multiProject.globalMaxConcurrency,
      configuredMvpConcurrency: config.paths.mvpConcurrency,
      registeredProjectsCount: resolvedProjects.length,
      totalHoldingLeases: holdingLeases.length,
      recoveryBlockedLeases: holdingLeases.filter((l) => l.status === "recovery_blocked").length,
      projects: resolvedProjects.map((p) => {
        const leases = holdingLeases.filter((l) => l.projectId === p.id);
        return {
          projectId: p.id,
          projectKey: p.projectKey,
          name: p.name,
          unityProjectPath: p.unityProjectPath,
          holdingLeases: leases.map((l) => ({
            leaseId: l.id,
            slotId: l.slotId,
            status: l.status,
            fencingToken: l.fencingToken,
            taskId: l.taskId,
            expiresAt: l.expiresAt
          }))
        };
      })
    };

    writeJsonOrText(asJson, payload, () => {
      const lines = [
        `Scheduler & Multi-Project Slot Status (0 LLM tokens)`,
        `  Global Max Concurrency:     ${payload.globalMaxConcurrency}`,
        `  Configured MVP Concurrency: ${payload.configuredMvpConcurrency}`,
        `  Registered Projects:        ${payload.registeredProjectsCount}`,
        `  Holding Slot Leases:        ${payload.totalHoldingLeases} (recovery_blocked=${payload.recoveryBlockedLeases})`
      ];
      for (const p of payload.projects) {
        lines.push(
          `  - ${p.projectKey} (${p.projectId}): leases=${p.holdingLeases.length} [${p.holdingLeases.map((l) => `${l.slotId}:${l.status}:token=${l.fencingToken}`).join(", ") || "free"}]`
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
  return executeDispatchedRunCommand(args, {
    commandName: "run deterministic",
    allowedHandlers: DETERMINISTIC_RUN_ALLOWED_HANDLERS
  });
}

export async function handleRunNextCommand(args: ParsedCliArgs): Promise<number> {
  return executeDispatchedRunCommand(args, {
    commandName: "run",
    allowedHandlers: undefined
  });
}

async function executeDispatchedRunCommand(
  args: ParsedCliArgs,
  mode: {
    readonly commandName: "run" | "run deterministic";
    readonly allowedHandlers: readonly RuntimeTaskHandler[] | undefined;
  }
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const actor = getStringFlag(args, "actor");
  const commitChanges = getBooleanFlag(args, "commit");
  const dryRun = getBooleanFlag(args, "dry-run");
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy", "guardrail-policy");
  const sceneBuildJobPath = getStringFlag(args, "scene-job");
  const rawFormat = getStringFlag(args, "format");
  const rawBuildMode = getStringFlag(args, "build-mode");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    specRevisionKey === undefined ||
    expectedHash === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      `Usage: factory ${mode.commandName} --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --actor <actor> [--commit] [--dry-run] [--format apk|aab] [--build-mode development|release-unsigned|release-candidate] [--scene-job <json>] [--guardrails-policy <yaml>] [--json]\n`
    );
    return 1;
  }

  let androidOutputFormat: UnityAndroidOutputFormat | undefined;
  if (rawFormat !== undefined) {
    if (rawFormat !== "apk" && rawFormat !== "aab") {
      process.stderr.write('ERROR: --format must be "apk" or "aab".\n');
      return 1;
    }
    androidOutputFormat = rawFormat;
  }

  let androidBuildMode: "development" | "release_unsigned" | "release_candidate" | undefined;
  if (rawBuildMode !== undefined) {
    if (rawBuildMode === "development") {
      androidBuildMode = "development";
    } else if (rawBuildMode === "release-unsigned" || rawBuildMode === "release_unsigned") {
      androidBuildMode = "release_unsigned";
    } else if (rawBuildMode === "release-candidate" || rawBuildMode === "release_candidate") {
      androidBuildMode = "release_candidate";
    } else {
      process.stderr.write(
        'ERROR: --build-mode must be "development", "release-unsigned" (non-development release candidate; initially debug-signed by Unity), or "release-candidate". Production signing requires separate approval via `factory release sign`.\n'
      );
      return 1;
    }
  }

  return withControlPlaneDb(args, async ({ config, db, repos, workflow }) => {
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

    // Mandatory human spec-approval check before any run.
    await workflow.assertSpecRevisionApproved(revision.id, specRevisionKey, expectedHash, undefined, {
      expectedProjectId: project.id,
      expectedFeatureRecordId: feature.id
    });

    const runtime = createProductionFactoryRuntime({
      config,
      db,
      repos,
      project,
      ...(guardrailPolicyPath !== undefined ? { guardrailPolicyPath } : {}),
      commitChanges,
      dryRun,
      ...(androidOutputFormat !== undefined ? { androidOutputFormat } : {}),
      ...(androidBuildMode !== undefined ? { androidBuildMode } : {}),
      ...(sceneBuildJobPath !== undefined ? { sceneBuildJobPath } : {})
    });

    const effectiveGuardrailPolicy = resolveGuardrailPolicyForUnityProject(
      runtime.guardrailPolicy,
      runtime.unityProjectRelativePath
    );

    const scheduleEval = await runtime.scheduler.evaluateFeatureSchedule({
      projectId: project.id,
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      expectedSpecRevision: specRevisionKey,
      expectedSnapshotHash: expectedHash,
      allowedScopePrefixes: effectiveGuardrailPolicy.globalAllowlist,
      deniedScopePrefixes: effectiveGuardrailPolicy.additionalDenylist,
      ...(mode.allowedHandlers !== undefined ? { allowedHandlers: mode.allowedHandlers } : {})
    });

    if (dryRun) {
      writeJsonOrText(
        asJson,
        {
          dryRun: true,
          llmTokensUsedForRouting: 0,
          guardrailPolicySource: runtime.guardrailPolicySource,
          evaluation: scheduleEval
        },
        () =>
          [
            `Dry-run schedule evaluation for "${feature.featureId}" (${specRevisionKey}, handlers=[${(mode.allowedHandlers ?? ["asset_script", "ci_build", "antigravity", "codex"]).join(", ")}], 0 routing LLM tokens):`,
            `  promotableToReady: ${scheduleEval.promotableToReady.map((t) => t.taskKey).join(", ") || "none"}`,
            `  claimableReady:    ${scheduleEval.claimableReady.map((t) => `${t.taskKey}(${t.handler})`).join(", ") || "none"}`,
            `  waitingReview:     ${scheduleEval.waitingForHumanReview.map((t) => t.taskKey).join(", ") || "none"}`
          ].join("\n")
      );
      return 0;
    }

    // P3I-005 Pre-Dispatch Tool Allowlist Preflight: verify required runtime tool IDs are
    // permitted by config.toolAllowlists BEFORE claiming a task, acquiring a lease, or
    // causing an irreversible Blocked state transition.
    const nextCandidate = scheduleEval.claimableReady[0] ?? scheduleEval.promotableToReady[0];
    if (
      nextCandidate !== undefined &&
      (nextCandidate.handler === "antigravity" || nextCandidate.handler === "codex")
    ) {
      const handler = nextCandidate.handler;
      const requiredTools = defaultToolAllowlistForHandler(handler);
      const configuredAllowlist = new Set(
        config.toolAllowlists[handler].map((t) => t.trim().toLowerCase())
      );
      const deniedTools = new Set(
        config.toolAllowlists.deniedTools.map((t) => t.trim().toLowerCase())
      );
      const stage = handler === "antigravity" ? "worker_antigravity" : "worker_codex";
      const missingOrDenied = requiredTools.filter(
        (tool) => deniedTools.has(tool.toLowerCase()) || !configuredAllowlist.has(tool.toLowerCase())
      );
      if (missingOrDenied.length > 0) {
        throw new FactoryConfigError(
          missingOrDenied.map((tool) => ({
            code: "CFG_INVALID_TOOL_ALLOWLIST" as const,
            path: `toolAllowlists.${handler}`,
            stage,
            message: `Required runtime worker tool "${tool}" for task "${nextCandidate.taskKey}" (handler="${handler}") is missing from or denied by toolAllowlists.${handler}. Update factory.config.yaml before dispatching.`
          })),
          `Pre-dispatch tool allowlist check failed for task "${nextCandidate.taskKey}" (no task claimed, no lease acquired).`
        );
      }
    }

    const holderId = `cli-${mode.commandName.replace(/\s+/g, "-")}-${process.pid}-${randomUUID().slice(0, 8)}`;
    const dispatchResult = await runtime.dispatcher.dispatchNextTask({
      projectId: project.id,
      featureRecordId: feature.id,
      featureId: feature.featureId,
      specRevisionId: revision.id,
      expectedSpecRevision: specRevisionKey,
      expectedSnapshotHash: expectedHash,
      holderId,
      actor,
      ownerPid: process.pid,
      ownerHostname: hostname(),
      allowedScopePrefixes: effectiveGuardrailPolicy.globalAllowlist,
      deniedScopePrefixes: effectiveGuardrailPolicy.additionalDenylist,
      ...(mode.allowedHandlers !== undefined ? { allowedHandlers: mode.allowedHandlers } : {})
    });

    writeJsonOrText(asJson, dispatchResult, () => {
      if (dispatchResult.status === "dispatched") {
        return [
          `DISPATCHED [${dispatchResult.routingDecision.ruleId}] task "${dispatchResult.claim.task.taskKey}" -> ${dispatchResult.routingDecision.targetRoute}`,
          `  outcome:         ${dispatchResult.outcome.status} (task_state=${dispatchResult.outcome.finalTaskState})`,
          `  commit_sha:      ${dispatchResult.outcome.commitSha ?? "none"}`,
          `  lease_released:  ${String(dispatchResult.leaseReleased)}`,
          `  human_review:    required (humanReviewCompleted=false)`,
          `  summary:         ${dispatchResult.outcome.summary}`
        ].join("\n");
      }
      if (dispatchResult.status === "blocked") {
        return [
          `BLOCKED [${dispatchResult.routingDecision.ruleId}] task "${dispatchResult.claim.task.taskKey}"`,
          `  task_state:      ${dispatchResult.finalTaskState}`,
          `  reason:          ${dispatchResult.reason}`
        ].join("\n");
      }
      return `${dispatchResult.status.toUpperCase()}: ${dispatchResult.reason}`;
    });

    if (dispatchResult.status === "idle") {
      return 0;
    }
    if (dispatchResult.status === "dispatched") {
      if (
        dispatchResult.outcome.status === "HUMAN_REVIEW_PENDING" ||
        dispatchResult.outcome.status === "RETRY_SCHEDULED"
      ) {
        return 0;
      }
      return dispatchResult.outcome.status === "BLOCKED" ? 2 : 1;
    }
    return 2;
  });
}

export async function handleSpecGenerateCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const title = getStringFlag(args, "title");
  const specRevision = getStringFlag(args, "revision");
  const featureRequest = getStringFlag(args, "request");
  const actor = getStringFlag(args, "actor");
  const outputDirectory = getStringFlag(args, "output-dir");
  const reviewGateModeRaw = getStringFlag(args, "review-gate-mode");
  const guardrailPolicyPath = getStringFlag(args, "guardrails-policy", "guardrail-policy");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    title === undefined ||
    specRevision === undefined ||
    featureRequest === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      'Usage: factory spec generate --project <key> --feature <feature-id> --title "<title>" --revision <rev> --request "<requirements>" --actor <actor> [--output-dir <dir>] [--review-gate-mode per_task|milestone_only] [--guardrails-policy <yaml>] [--json]\n'
    );
    return 1;
  }

  let reviewGateMode: ReviewGateMode | undefined;
  if (reviewGateModeRaw !== undefined) {
    if (reviewGateModeRaw !== "per_task" && reviewGateModeRaw !== "milestone_only") {
      process.stderr.write('ERROR: --review-gate-mode must be "per_task" or "milestone_only".\n');
      return 1;
    }
    reviewGateMode = reviewGateModeRaw;
  }

  return withControlPlaneDb(args, async ({ config, db, repos }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found. Run \`factory project init\` first.`);
    }

    const runtime = createProductionFactoryRuntime({
      config,
      db,
      repos,
      project,
      ...(guardrailPolicyPath !== undefined ? { guardrailPolicyPath } : {})
    });

    const effectiveSpecGuardrailPolicy = resolveGuardrailPolicyForUnityProject(
      runtime.guardrailPolicy,
      runtime.unityProjectRelativePath
    );

    const result = await runtime.specGenerator.generateDraftSpecBundle({
      projectId: project.id,
      featureId,
      featureTitle: title,
      specRevision,
      featureRequest,
      unityConstraints: {
        unityEditorVersion: config.unity.editorVersion ?? project.unityEditorVersion ?? "unspecified",
        targetPlatform: config.unity.targetPlatform,
        unityProjectRelativePath: runtime.unityProjectRelativePath
      },
      ...(reviewGateMode !== undefined ? { reviewGateMode } : {}),
      defaultReviewGateMode: project.defaultReviewGateMode,
      actor,
      config,
      secretStores: runtime.secretStores,
      allowedScopePrefixes: effectiveSpecGuardrailPolicy.globalAllowlist,
      deniedScopePrefixes: effectiveSpecGuardrailPolicy.additionalDenylist,
      ...(outputDirectory !== undefined ? { outputDirectory: resolve(outputDirectory) } : {})
    });

    writeJsonOrText(asJson, result, () => {
      if (result.status === "DRAFT_CREATED") {
        return [
          `Created DRAFT spec revision "${result.artifacts.specRevision}" for feature "${result.artifacts.featureId}" (NOT approved; production NOT started).`,
          `  provider/model: ${result.provider} / ${result.model}`,
          `  snapshot_hash:  ${result.persistedDraft.revision.snapshotHash}`,
          `  tasks_created:  ${result.persistedDraft.taskCount}`,
          `  next_step:      ${result.nextRequiredStep}`
        ].join("\n");
      }
      return `${result.status} [${result.errorCode}]: ${result.reason}`;
    });

    return result.status === "DRAFT_CREATED" ? 0 : 2;
  });
}

export async function handleReleaseApproveCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const artifactId = getStringFlag(args, "artifact");
  const releaseChannel = getStringFlag(args, "channel");
  const actor = getStringFlag(args, "actor");
  const decisionRaw = getStringFlag(args, "decision") ?? "approved";
  const note = getStringFlag(args, "note") ?? null;
  const idempotencyKey = getStringFlag(args, "idempotency-key");
  const asJson = getBooleanFlag(args, "json");

  const decision =
    decisionRaw === "approve" || decisionRaw === "approved"
      ? "approved"
      : decisionRaw === "reject" || decisionRaw === "rejected"
        ? "rejected"
        : undefined;

  if (
    projectKey === undefined ||
    featureId === undefined ||
    artifactId === undefined ||
    releaseChannel === undefined ||
    actor === undefined ||
    decision === undefined
  ) {
    process.stderr.write(
      'Usage: factory release approve --project <key> --feature <feature-id> --artifact <artifact-id> --channel <channel> --actor <human-actor> [--decision approved|rejected] [--note "<note>"] [--idempotency-key <key>] [--json]\n'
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
    const artifact = await repos.artifactsRelease.getArtifactById(artifactId);
    if (artifact === undefined) {
      throw new Error(`Artifact "${artifactId}" not found.`);
    }
    if (artifact.projectId !== project.id || artifact.featureRecordId !== feature.id) {
      throw new Error(
        `Cross-project/feature access denied: artifact "${artifactId}" does not belong to ${projectKey}/${featureId}.`
      );
    }

    // Security invariant (FCR-001/FCR-008): Local CLI ALWAYS records honest
    // `trusted_local_cli_unauthenticated`; never allows spoofing verified OIDC/signed identity.
    const approval = await repos.artifactsRelease.recordReleaseApproval({
      projectId: project.id,
      featureRecordId: feature.id,
      specRevisionId: artifact.specRevisionId,
      specRevision: artifact.specRevision,
      snapshotHash: artifact.snapshotHash,
      artifactId: artifact.id,
      artifactSha256: artifact.sha256,
      releaseChannel,
      decision,
      actor,
      identityAssuranceLevel: "trusted_local_cli_unauthenticated",
      note,
      idempotencyKey:
        idempotencyKey ??
        `cli:release-approval:${artifact.id}:${releaseChannel}:${decision}:${randomUUID()}`
    });

    const payload = {
      approval,
      publishAuthorized: false,
      identityBoundary: "trusted_local_cli_unauthenticated",
      noteOnSigningPolicy:
        "Local CLI records trusted_local_cli_unauthenticated. Production signing policies with requireVerifiedApproverIdentity=true still block until a verified_ci_oidc or verified_signed_approver approval exists."
    };
    writeJsonOrText(asJson, payload, () =>
      [
        `Recorded immutable Release ${approval.decision.toUpperCase()} (${approval.id}).`,
        `  artifact_id:      ${approval.artifactId}`,
        `  artifact_sha256:  ${approval.artifactSha256}`,
        `  release_channel:  ${approval.releaseChannel}`,
        `  actor:            ${approval.actor}`,
        `  identity_level:   ${approval.identityAssuranceLevel} (unauthenticated local CLI; does NOT bypass verified CI signing gates)`,
        `  publish_allowed:  false (requires separate PublishApprovalRecord)`
      ].join("\n")
    );
    return 0;
  });
}

const CLI_FORBIDDEN_OUTPUT_SECRET_EXTENSIONS = [
  ".jks",
  ".keystore",
  ".p12",
  ".pfx",
  ".pem",
  ".key",
  ".cer",
  ".crt",
  ".mobileprovision",
  ".p8",
  ".env"
] as const;

async function computeLocalFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => rejectPromise(err));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function resolveSingleProjectFallbackArtifactPath(
  repoRoot: string,
  storageRef: string
): { readonly canonicalFallbackRoot: string; readonly resolvedSourcePath: string } {
  const canonicalRepoRoot = canonicalizePathSafely(repoRoot, "Project repository root");
  const fallbackRoot = resolve(canonicalRepoRoot, ".factory-artifacts");
  assertNoSymlinkInAncestorsAndTarget(fallbackRoot, "Single-project fallback artifact root");
  const canonicalFallbackRoot = canonicalizePathSafely(
    fallbackRoot,
    "Single-project fallback artifact root"
  );

  if (/[\u0000-\u001f\u007f]/.test(storageRef) || storageRef.trim().length === 0) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Artifact storageRef "${storageRef}" is empty or contains control characters.`
    );
  }

  let candidatePath: string;
  if (isAbsolute(storageRef) || /^[A-Za-z]:/.test(storageRef) || storageRef.startsWith("\\\\")) {
    // Allow legacy single-project staging paths ONLY when strictly confined inside <repoRoot>/.factory-artifacts.
    candidatePath = resolve(storageRef);
  } else {
    const { segments } = validateRelativeStorageRef(storageRef);
    candidatePath = resolve(canonicalFallbackRoot, ...segments);
  }

  assertNoSymlinkInAncestorsAndTarget(candidatePath, "Source artifact path");
  const canonicalCandidate = canonicalizePathSafely(candidatePath, "Source artifact path");
  if (!isCanonicalPathInsideOrEqual(canonicalFallbackRoot, canonicalCandidate)) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Artifact storageRef "${storageRef}" resolves outside authorized single-project artifact root "${canonicalFallbackRoot}".`
    );
  }

  return { canonicalFallbackRoot, resolvedSourcePath: canonicalCandidate };
}

/**
 * Positive allowlist validator for custom `--output` signed artifact paths (V4R-003).
 *
 * Security invariants:
 * - Confines custom output strictly INSIDE the active project's authorized signed-output
 *   subtree (`<effectiveArtifactsRoot>/signed/<activeProjectKey>/...`, or
 *   `<canonicalFallbackRoot>/signed/<activeProjectKey>/...` in single-project fallback mode).
 * - Rejects arbitrary host paths outside the active project's signed-output boundary.
 * - Rejects live AND dangling symlinks/junctions via `lstatSync()` directly (never `existsSync()`).
 * - Rejects existing destination files and source==destination collisions.
 * - Rejects raw content-addressed buckets, active/other project repos, worktrees, Unity dirs,
 *   and other projects' project-specific artifact buckets (including DB-registered projects),
 *   while cleanly allowing shared parent `artifactsRoot` directories with separate
 *   `signed/<projectKey>/` subtrees.
 */
function validateCustomSignedOutputPath(input: {
  readonly rawOutputPath: string;
  readonly format: "apk" | "aab";
  readonly sourceArtifactPath: string;
  readonly activeProjectId: string;
  readonly activeProjectKey: string;
  readonly activeArtifactsBaseRoot: string;
  readonly isSingleProjectFallbackRoot: boolean;
  readonly activeProjectRepoRoot: string;
  readonly activeProjectUnityRoot: string | null;
  readonly activeProjectWorktreesRoot: string | null;
  readonly otherProjects: readonly {
    readonly projectKey: string;
    readonly repoRoot: string;
    readonly unityProjectPath?: string | null;
    readonly worktreesRoot?: string | null;
    readonly artifactsRoot?: string | null;
  }[];
}): string {
  const trimmed = input.rawOutputPath.trim();
  if (trimmed.length === 0 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ArtifactStoreError(
      "ART_INVALID_INPUT",
      "Custom --output signed artifact path must be non-empty and free of control characters."
    );
  }
  const expectedExt = `.${input.format}`;
  const lowerName = basename(trimmed).toLowerCase();
  if (!lowerName.endsWith(expectedExt)) {
    throw new ArtifactStoreError(
      "ART_INVALID_INPUT",
      `Custom --output path "${trimmed}" must end with "${expectedExt}".`
    );
  }
  for (const forbiddenExt of CLI_FORBIDDEN_OUTPUT_SECRET_EXTENSIONS) {
    if (lowerName === ".env" || lowerName.startsWith(".env.") || lowerName.endsWith(forbiddenExt)) {
      throw new ArtifactStoreError(
        "ART_FORBIDDEN_SECRET_MATERIAL",
        `Custom --output path "${trimmed}" uses forbidden credential/secret filename.`
      );
    }
  }

  const canonicalBaseArtifactsRoot = canonicalizePathSafely(
    input.activeArtifactsBaseRoot,
    "Authorized artifact root"
  );
  const authorizedSignedRoot = resolve(
    canonicalBaseArtifactsRoot,
    "signed",
    input.activeProjectKey
  );
  const canonicalAuthorizedSignedRoot = canonicalizePathSafely(
    authorizedSignedRoot,
    "Authorized project signed-output root"
  );

  const absOutput = resolve(trimmed);
  assertNoSymlinkInAncestorsAndTarget(absOutput, "Custom --output signed artifact path");
  assertPathAbsentAndNotSymlink(absOutput, "Custom --output signed artifact path");

  const canonicalOutput = canonicalizePathSafely(absOutput, "Custom --output signed artifact path");
  const canonicalSource = canonicalizePathSafely(input.sourceArtifactPath, "Source artifact path");

  if (normalizeForFsCompare(canonicalOutput) === normalizeForFsCompare(canonicalSource)) {
    throw new ArtifactStoreError(
      "ART_COLLISION_DETECTED",
      `Custom --output path "${canonicalOutput}" must not equal source artifact path; source artifacts are immutable.`
    );
  }

  // Positive allowlist boundary: custom output MUST be strictly inside
  // `<activeArtifactsBaseRoot>/signed/<activeProjectKey>/...`.
  if (!isCanonicalPathStrictlyInside(canonicalAuthorizedSignedRoot, canonicalOutput)) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Custom --output path "${canonicalOutput}" is outside the active project's authorized signed-output boundary "${canonicalAuthorizedSignedRoot}".`
    );
  }

  // Defense-in-depth: forbid writing directly into the raw content-addressed bucket (<baseRoot>/<projectKey>/...).
  const rawBucketRoot = resolve(canonicalBaseArtifactsRoot, input.activeProjectKey);
  if (isCanonicalPathInsideOrEqual(rawBucketRoot, canonicalOutput)) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Custom --output path "${canonicalOutput}" must not target the immutable content-addressed artifact bucket "${rawBucketRoot}".`
    );
  }

  // Defense-in-depth: reject active project's repo/worktree/Unity source directories
  // (in single-project fallback mode, `.factory-artifacts/signed/<key>` is deliberately nested under repoRoot).
  const activeForbiddenRoots: { readonly label: string; readonly path: string }[] = [];
  if (!input.isSingleProjectFallbackRoot) {
    activeForbiddenRoots.push({ label: "repoRoot", path: input.activeProjectRepoRoot });
    if (input.activeProjectUnityRoot !== null) {
      activeForbiddenRoots.push({ label: "unityProjectPath", path: input.activeProjectUnityRoot });
    }
  }
  if (input.activeProjectWorktreesRoot !== null) {
    activeForbiddenRoots.push({ label: "worktreesRoot", path: input.activeProjectWorktreesRoot });
  }
  for (const forbidden of activeForbiddenRoots) {
    const canonicalForbidden = canonicalizePathSafely(forbidden.path, `Active project ${forbidden.label}`);
    if (isCanonicalPathInsideOrEqual(canonicalForbidden, canonicalOutput)) {
      throw new ArtifactStoreError(
        "ART_PATH_ESCAPE",
        `Custom --output path "${canonicalOutput}" must not target active project ${forbidden.label} ("${canonicalForbidden}").`
      );
    }
  }

  // Defense-in-depth cross-project isolation across both YAML-managed and DB-registered projects.
  // Enforces project-scoped bucket isolation (`<otherArtifactsRoot>/<otherKey>` and
  // `<otherArtifactsRoot>/signed/<otherKey>`) so shared parent `artifactsRoot` directories work
  // cleanly while preventing any cross-project write.
  for (const other of input.otherProjects) {
    const forbiddenRoots: { readonly label: string; readonly path: string }[] = [
      { label: "repoRoot", path: other.repoRoot }
    ];
    if (other.unityProjectPath !== undefined && other.unityProjectPath !== null) {
      forbiddenRoots.push({ label: "unityProjectPath", path: other.unityProjectPath });
    }
    if (other.worktreesRoot !== undefined && other.worktreesRoot !== null) {
      forbiddenRoots.push({ label: "worktreesRoot", path: other.worktreesRoot });
    }
    if (other.artifactsRoot !== undefined && other.artifactsRoot !== null) {
      forbiddenRoots.push(
        { label: "raw artifact bucket", path: resolve(other.artifactsRoot, other.projectKey) },
        { label: "signed artifact bucket", path: resolve(other.artifactsRoot, "signed", other.projectKey) }
      );
    }
    for (const root of forbiddenRoots) {
      const canonicalForbidden = canonicalizePathSafely(
        root.path,
        `Project "${other.projectKey}" ${root.label}`
      );
      if (isCanonicalPathInsideOrEqual(canonicalForbidden, canonicalOutput)) {
        throw new ArtifactStoreError(
          "ART_PATH_ESCAPE",
          `Cross-project output denied: custom --output path "${canonicalOutput}" targets project "${other.projectKey}" ${root.label} ("${canonicalForbidden}").`
        );
      }
    }
  }

  return canonicalOutput;
}

function buildBlockedSignResult(input: {
  readonly status: "BLOCKED" | "FAIL";
  readonly errorCode: string | null;
  readonly summary: string;
  readonly signingTool: "apksigner" | "jarsigner";
  readonly sourceArtifactId: string;
  readonly sourceArtifactSha256: string | null;
  readonly releaseApprovalId: string | null;
  readonly releaseChannel: string;
  readonly artifactFormat: "apk" | "aab";
}): AndroidReleaseSignResult {
  return {
    status: input.status,
    executed: false,
    errorCode: input.errorCode,
    summary: input.summary,
    signingTool: input.signingTool,
    signingKeyRole:
      input.artifactFormat === "aab" ? "google_play_upload_key" : "direct_release_key",
    sourceArtifactId: input.sourceArtifactId,
    sourceArtifactSha256: input.sourceArtifactSha256,
    signedArtifactPath: null,
    signedArtifactSha256: null,
    signatureVerified: false,
    verifiedSignerSha256: null,
    verifiedSignerSubject: null,
    strippedExistingSignatureFiles: [],
    apkAlignedBeforeSigning: input.artifactFormat === "apk" ? false : null,
    releaseApprovalId: input.releaseApprovalId,
    releaseChannel: input.releaseChannel,
    published: false as const,
    publishAuthorizationRequired: true as const,
    completedAtUtc: new Date().toISOString()
  };
}

export async function handleReleaseSignCommand(args: ParsedCliArgs): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const artifactId = getStringFlag(args, "artifact");
  const releaseChannel = getStringFlag(args, "channel");
  const actor = getStringFlag(args, "actor");
  const outputPath = getStringFlag(args, "output");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    artifactId === undefined ||
    releaseChannel === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      "Usage: factory release sign --project <key> --feature <feature-id> --artifact <artifact-id> --channel <channel> --actor <human-actor> [--output <signed-path>] [--json]\n"
    );
    return 1;
  }

  return withControlPlaneDb(args, async ({ config, db, repos, workflow }) => {
    const project = await repos.projects.getProjectByKey(projectKey);
    if (project === undefined) {
      throw new Error(`Project "${projectKey}" not found.`);
    }
    const feature = await repos.projects.getFeatureByKey(project.id, featureId);
    if (feature === undefined) {
      throw new Error(`Feature "${featureId}" not found in project "${projectKey}".`);
    }
    const artifact = await repos.artifactsRelease.getArtifactById(artifactId);
    if (artifact === undefined) {
      throw new Error(`Artifact "${artifactId}" not found.`);
    }
    if (artifact.projectId !== project.id || artifact.featureRecordId !== feature.id) {
      throw new Error(
        `Cross-project/feature access denied: artifact "${artifactId}" does not belong to ${projectKey}/${featureId}.`
      );
    }
    if (artifact.artifactType !== "apk" && artifact.artifactType !== "aab") {
      throw new Error(
        `Android release signing supports only "apk" or "aab" artifacts (received "${artifact.artifactType}").`
      );
    }

    const runtime = createProductionFactoryRuntime({ config, db, repos, project });
    if (runtime.multiProjectCoordinator !== null) {
      runtime.multiProjectCoordinator.assertProjectScopedRecord(
        project.id,
        feature,
        "feature"
      );
      runtime.multiProjectCoordinator.assertProjectScopedRecord(
        project.id,
        artifact,
        "product_artifact"
      );
    }

    if (artifact.storageBackend !== "local_fs") {
      throw new ArtifactStoreError(
        "ART_INVALID_INPUT",
        `Unsupported storageBackend "${artifact.storageBackend}" for local Android release signing; only "local_fs" artifacts can be resolved by the local signing pipeline.`
      );
    }

    // Load linked authoritative BuildRecord (when present) to cross-verify buildConfiguration & PASS status (V3R-001).
    let linkedBuildConfiguration: string | null | undefined;
    let linkedBuildError: string | null = null;
    if (artifact.buildRecordId !== null) {
      const linkedBuild = await repos.artifactsRelease.getBuildById(artifact.buildRecordId);
      if (linkedBuild === undefined) {
        linkedBuildError = `Linked build_records row "${artifact.buildRecordId}" for artifact "${artifact.id}" was not found.`;
      } else if (
        linkedBuild.projectId !== project.id ||
        linkedBuild.featureRecordId !== feature.id ||
        linkedBuild.specRevisionId !== artifact.specRevisionId
      ) {
        linkedBuildError = `Linked build_records row "${artifact.buildRecordId}" ownership does not match artifact "${artifact.id}".`;
      } else if (linkedBuild.buildStatus !== "PASS") {
        linkedBuildError = `Linked build_records row "${artifact.buildRecordId}" has non-PASS status "${linkedBuild.buildStatus}".`;
      } else {
        linkedBuildConfiguration = linkedBuild.buildConfiguration;
      }
    }

    const releaseApproval = await repos.artifactsRelease.getApprovedReleaseForArtifact(
      artifact.id,
      releaseChannel
    );

    let specApproved = false;
    try {
      await workflow.assertSpecRevisionApproved(
        artifact.specRevisionId,
        artifact.specRevision,
        artifact.snapshotHash,
        undefined,
        { expectedProjectId: project.id, expectedFeatureRecordId: feature.id }
      );
      specApproved = true;
    } catch {
      specApproved = false;
    }

    const completion = await workflow.checkFeatureCompletionEligibility({
      expectedProjectId: project.id,
      featureRecordId: feature.id,
      specRevisionId: artifact.specRevisionId,
      expectedSpecRevision: artifact.specRevision,
      expectedSnapshotHash: artifact.snapshotHash
    });

    // Policy stays strictly fail-closed: signingEnabled defaults to false (DEFAULT_RELEASE_SIGNING_POLICY)
    // and requireVerifiedApproverIdentity ALWAYS remains true for production signing.
    const policy = {
      ...DEFAULT_RELEASE_SIGNING_POLICY,
      signingEnabled: process.env["FACTORY_RELEASE_SIGNING_ENABLED"] === "true",
      requireVerifiedApproverIdentity: true as const
    };

    // V3R-003 / V4R-003: Resolve source & default signed output paths strictly through the
    // authoritative runtime artifact store (`runtime.artifactStore`) selected for the active project —
    // NEVER directly via `config.paths.artifactsRoot!`.
    let sourceArtifactPath: string;
    let defaultSignedOutputPath: string;
    let activeArtifactsBaseRoot: string;
    let isSingleProjectFallbackRoot = false;

    if (runtime.artifactStore !== null) {
      activeArtifactsBaseRoot = runtime.artifactStore.rootDirectory;
      sourceArtifactPath = runtime.artifactStore.resolveStoredArtifactPath(artifact.storageRef, {
        expectedProjectKey: project.projectKey,
        expectedFeatureId: feature.featureId,
        expectedArtifactType: artifact.artifactType,
        requireExists: false
      });
      defaultSignedOutputPath =
        outputPath === undefined
          ? runtime.artifactStore.resolveSignedOutputPath({
              projectKey: project.projectKey,
              featureId: feature.featureId,
              sourceArtifactId: artifact.id,
              format: artifact.artifactType
            })
          : "";
    } else {
      if (runtime.multiProjectCoordinator !== null) {
        throw new MultiProjectError(
          "MP_INVALID_CONFIG",
          `Multi-project runtime for "${project.projectKey}" is missing an initialized project artifactStore.`
        );
      }
      const fallback = resolveSingleProjectFallbackArtifactPath(
        project.repoRoot,
        artifact.storageRef
      );
      activeArtifactsBaseRoot = fallback.canonicalFallbackRoot;
      isSingleProjectFallbackRoot = true;
      sourceArtifactPath = fallback.resolvedSourcePath;
      if (outputPath === undefined) {
        const candidateDefault = resolve(
          fallback.canonicalFallbackRoot,
          "signed",
          project.projectKey,
          feature.featureId,
          `${artifact.id}-signed.${artifact.artifactType}`
        );
        assertNoSymlinkInAncestorsAndTarget(candidateDefault, "Default signed artifact output path");
        assertPathAbsentAndNotSymlink(candidateDefault, "Default signed artifact output path");
        const canonicalDefault = canonicalizePathSafely(
          candidateDefault,
          "Default signed artifact output path"
        );
        if (
          !isCanonicalPathStrictlyInside(
            resolve(fallback.canonicalFallbackRoot, "signed", project.projectKey),
            canonicalDefault
          )
        ) {
          throw new ArtifactStoreError(
            "ART_PATH_ESCAPE",
            `Default signed output path "${canonicalDefault}" escapes single-project signed artifact root "${fallback.canonicalFallbackRoot}".`
          );
        }
        defaultSignedOutputPath = canonicalDefault;
      } else {
        defaultSignedOutputPath = "";
      }
    }

    const otherProjectsByKey = new Map<
      string,
      {
        readonly projectKey: string;
        readonly repoRoot: string;
        readonly unityProjectPath?: string | null;
        readonly worktreesRoot?: string | null;
        readonly artifactsRoot?: string | null;
      }
    >();
    if (runtime.multiProjectCoordinator !== null) {
      for (const managed of runtime.multiProjectCoordinator.listProjects()) {
        if (managed.projectId !== project.id) {
          otherProjectsByKey.set(managed.projectKey.toLowerCase(), {
            projectKey: managed.projectKey,
            repoRoot: managed.repoRoot,
            worktreesRoot: managed.worktreesRoot,
            artifactsRoot: managed.artifactsRoot
          });
        }
      }
    }
    const dbProjects = await repos.projects.listProjects();
    for (const dbProj of dbProjects) {
      if (dbProj.id !== project.id) {
        const keyLower = dbProj.projectKey.toLowerCase();
        const existing = otherProjectsByKey.get(keyLower);
        otherProjectsByKey.set(keyLower, {
          projectKey: dbProj.projectKey,
          repoRoot: existing?.repoRoot ?? dbProj.repoRoot,
          unityProjectPath: dbProj.unityProjectPath,
          worktreesRoot: existing?.worktreesRoot ?? null,
          artifactsRoot: existing?.artifactsRoot ?? null
        });
      }
    }

    const activeManagedEntry =
      runtime.multiProjectCoordinator !== null
        ? runtime.multiProjectCoordinator
            .listProjects()
            .find((p) => p.projectId === project.id)
        : undefined;

    const outputSignedPath =
      outputPath !== undefined
        ? validateCustomSignedOutputPath({
            rawOutputPath: outputPath,
            format: artifact.artifactType,
            sourceArtifactPath,
            activeProjectId: project.id,
            activeProjectKey: project.projectKey,
            activeArtifactsBaseRoot,
            isSingleProjectFallbackRoot,
            activeProjectRepoRoot: activeManagedEntry?.repoRoot ?? project.repoRoot,
            activeProjectUnityRoot: project.unityProjectPath,
            activeProjectWorktreesRoot:
              activeManagedEntry?.worktreesRoot ?? config.paths.worktreesRoot ?? null,
            otherProjects: [...otherProjectsByKey.values()]
          })
        : defaultSignedOutputPath;

    const requiredTool: "apksigner" | "jarsigner" =
      artifact.artifactType === "apk" ? "apksigner" : "jarsigner";

    let signResult: AndroidReleaseSignResult;

    if (linkedBuildError !== null) {
      signResult = buildBlockedSignResult({
        status: "BLOCKED",
        errorCode: "REL_DEVELOPMENT_BUILD_FORBIDDEN",
        summary: linkedBuildError,
        signingTool: requiredTool,
        sourceArtifactId: artifact.id,
        sourceArtifactSha256: artifact.sha256,
        releaseApprovalId: releaseApproval?.id ?? null,
        releaseChannel,
        artifactFormat: artifact.artifactType
      });
    } else {
      // Pre-evaluate gate cleanly for truthful reporting even if source file is absent on disk.
      const preGate = evaluateReleaseSigningGate({
        policy,
        projectId: project.id,
        featureRecordId: feature.id,
        specRevisionId: artifact.specRevisionId,
        specRevision: artifact.specRevision,
        snapshotHash: artifact.snapshotHash,
        specApproved,
        humanReviewCompleted: completion.eligibleForCompletion,
        artifactId: artifact.id,
        artifactFormat: artifact.artifactType,
        artifactBuildConfiguration: artifact.buildConfiguration,
        ...(linkedBuildConfiguration !== undefined ? { linkedBuildConfiguration } : {}),
        sourceSigningStatus: artifact.signingStatus,
        actualArtifactSha256: artifact.sha256,
        releaseChannel,
        releaseApproval
      });

      if (!preGate.allowed) {
        signResult = buildBlockedSignResult({
          status: "BLOCKED",
          errorCode: preGate.errorCode,
          summary: preGate.reason,
          signingTool: preGate.requiredSigningTool as "apksigner" | "jarsigner",
          sourceArtifactId: artifact.id,
          sourceArtifactSha256: artifact.sha256,
          releaseApprovalId: releaseApproval?.id ?? null,
          releaseChannel,
          artifactFormat: artifact.artifactType
        });
      } else {
        // V3R-003: Verify source artifact exists as a regular non-symlink file inside the active
        // project's artifact store AND matches the persisted SHA-256 BEFORE invoking signing tools.
        let sourceIntegrityOk = false;
        let sourceIntegrityErrorCode: string = "REL_SOURCE_ARTIFACT_MISSING";
        let sourceIntegrityErrorMsg = "";
        let verifiedSourceSha256: string | null = null;

        try {
          if (runtime.artifactStore !== null) {
            const verified = await runtime.artifactStore.resolveAndVerifyStoredArtifact({
              storageRef: artifact.storageRef,
              expectedSha256: artifact.sha256,
              expectedProjectKey: project.projectKey,
              expectedFeatureId: feature.featureId,
              expectedArtifactType: artifact.artifactType
            });
            sourceArtifactPath = verified.absolutePath;
            verifiedSourceSha256 = verified.sha256;
            sourceIntegrityOk = true;
          } else {
            assertRegularNonSymlinkFile(sourceArtifactPath, "Source artifact");
            const actualDiskSha256 = await computeLocalFileSha256(sourceArtifactPath);
            if (actualDiskSha256.toLowerCase() !== artifact.sha256.toLowerCase()) {
              throw new ArtifactStoreError(
                "ART_HASH_MISMATCH",
                `Source artifact on-disk SHA-256 (${actualDiskSha256}) disagrees with persisted artifact SHA-256 (${artifact.sha256}).`
              );
            }
            verifiedSourceSha256 = actualDiskSha256;
            sourceIntegrityOk = true;
          }
        } catch (integrityError) {
          sourceIntegrityOk = false;
          if (integrityError instanceof ArtifactStoreError) {
            sourceIntegrityErrorCode =
              integrityError.code === "ART_HASH_MISMATCH"
                ? "REL_APPROVAL_HASH_MISMATCH"
                : integrityError.code === "ART_SOURCE_MISSING"
                  ? "REL_SOURCE_ARTIFACT_MISSING"
                  : integrityError.code;
            sourceIntegrityErrorMsg = integrityError.message;
          } else {
            sourceIntegrityErrorCode = "REL_SOURCE_ARTIFACT_MISSING";
            sourceIntegrityErrorMsg =
              integrityError instanceof Error
                ? integrityError.message
                : "Failed to verify source artifact integrity on disk.";
          }
        }

        if (!sourceIntegrityOk) {
          signResult = buildBlockedSignResult({
            status: "BLOCKED",
            errorCode: sourceIntegrityErrorCode,
            summary: sourceIntegrityErrorMsg,
            signingTool: requiredTool,
            sourceArtifactId: artifact.id,
            sourceArtifactSha256: verifiedSourceSha256 ?? artifact.sha256,
            releaseApprovalId: releaseApproval?.id ?? null,
            releaseChannel,
            artifactFormat: artifact.artifactType
          });
        } else {
          signResult = await runtime.releaseSigner.signApprovedAndroidRelease({
            policy,
            factoryConfig: config,
            secretStores: runtime.secretStores,
            projectId: project.id,
            featureRecordId: feature.id,
            specRevisionId: artifact.specRevisionId,
            specRevision: artifact.specRevision,
            snapshotHash: artifact.snapshotHash,
            specApproved,
            humanReviewCompleted: completion.eligibleForCompletion,
            sourceArtifactId: artifact.id,
            sourceArtifactPath,
            outputSignedPath,
            artifactFormat: artifact.artifactType,
            artifactBuildConfiguration: artifact.buildConfiguration,
            ...(linkedBuildConfiguration !== undefined ? { linkedBuildConfiguration } : {}),
            sourceSigningStatus: artifact.signingStatus,
            releaseChannel,
            releaseApproval,
            actor
          });
        }
      }
    }

    let signedArtifactId: string | null = null;
    let finalSignResult: AndroidReleaseSignResult = signResult;

    if (
      signResult.status === "PASS" &&
      signResult.signedArtifactPath !== null &&
      signResult.signedArtifactSha256 !== null &&
      signResult.signatureVerified
    ) {
      const signedOutputIdentity: FileIdentitySnapshot | null = captureRegularFileIdentity(
        signResult.signedArtifactPath
      );
      let storedNonDeduplicatedPath: string | null = null;
      let storedOutputIdentity: FileIdentitySnapshot | null = null;
      try {
        let storageRef = signResult.signedArtifactPath;
        let fileName = `${artifact.id}-signed.${artifact.artifactType}`;
        let byteLength: number | null = statSync(signResult.signedArtifactPath).size;
        if (runtime.artifactStore !== null) {
          const stored = await runtime.artifactStore.storeArtifactFile({
            projectKey: project.projectKey,
            featureId: feature.featureId,
            artifactType: artifact.artifactType,
            sourceFilePath: signResult.signedArtifactPath,
            preferredFileName: fileName,
            expectedSha256: signResult.signedArtifactSha256
          });
          storageRef = stored.storageRef;
          fileName = stored.fileName;
          byteLength = stored.byteLength;
          if (!stored.deduplicated) {
            storedNonDeduplicatedPath = stored.absolutePath;
            storedOutputIdentity = captureRegularFileIdentity(stored.absolutePath);
          }
        }

        const effectiveBuildConfiguration =
          artifact.buildConfiguration ?? linkedBuildConfiguration ?? "release_candidate";

        // V3R-001 Scenario 15: Persist signed product_artifacts row + PASS signing_events row
        // atomically in ONE PostgreSQL transaction so registration failures never emit PASS.
        const persisted = await repos.artifactsRelease.recordSignedArtifactAndSigningEvent({
          signedArtifact: {
            projectId: project.id,
            featureRecordId: feature.id,
            specRevisionId: artifact.specRevisionId,
            specRevision: artifact.specRevision,
            snapshotHash: artifact.snapshotHash,
            taskId: artifact.taskId,
            attemptId: artifact.attemptId,
            buildRecordId: artifact.buildRecordId,
            gitCommitSha: artifact.gitCommitSha,
            artifactType: artifact.artifactType,
            storageBackend: "local_fs",
            storageRef,
            fileName,
            byteLength,
            sha256: signResult.signedArtifactSha256,
            buildTarget: "android",
            unityVersion: artifact.unityVersion,
            buildConfiguration: effectiveBuildConfiguration,
            signingStatus: "production_signed",
            metadata: {
              sourceArtifactId: artifact.id,
              sourceArtifactSha256: signResult.sourceArtifactSha256 ?? artifact.sha256,
              releaseApprovalId: releaseApproval?.id ?? null,
              releaseChannel,
              signingTool: signResult.signingTool,
              signingKeyRole: signResult.signingKeyRole,
              verifiedSignerSha256: signResult.verifiedSignerSha256,
              verifiedSignerSubject: signResult.verifiedSignerSubject,
              strippedExistingSignatureFiles: signResult.strippedExistingSignatureFiles,
              apkAlignedBeforeSigning: signResult.apkAlignedBeforeSigning,
              signedOutputPath: signResult.signedArtifactPath
            },
            createdBy: actor
          },
          signingEvent: {
            projectId: project.id,
            featureRecordId: feature.id,
            specRevisionId: artifact.specRevisionId,
            releaseApprovalId: releaseApproval?.id ?? null,
            sourceArtifactId: artifact.id,
            sourceArtifactSha256: signResult.sourceArtifactSha256 ?? artifact.sha256,
            releaseChannel,
            signingTool: signResult.signingTool,
            actor,
            summary: signResult.summary
          }
        });
        signedArtifactId = persisted.signedArtifact.id;
      } catch (registrationError) {
        // V3R-001 Failure Scenario 15 + V5R-001: Clean up unregistered signed output & newly copied
        // store file ONLY when OS file identity (dev, ino, birthtimeNs) and SHA-256 still match the
        // exact file created by this invocation (NEVER touching sourceArtifactPath or replaced files!).
        const cleanupTargets: readonly {
          readonly path: string | null;
          readonly identity: FileIdentitySnapshot | null;
        }[] = [
          { path: signResult.signedArtifactPath, identity: signedOutputIdentity },
          { path: storedNonDeduplicatedPath, identity: storedOutputIdentity }
        ];
        for (const candidateCleanup of cleanupTargets) {
          if (
            candidateCleanup.path !== null &&
            candidateCleanup.identity !== null &&
            normalizeForFsCompare(candidateCleanup.path) !== normalizeForFsCompare(sourceArtifactPath)
          ) {
            await unlinkRegularFileIfIdentityMatches(
              candidateCleanup.path,
              candidateCleanup.identity,
              signResult.signedArtifactSha256
            );
          }
        }
        const regReason = `Signed artifact registration failed after cryptographic signing: ${registrationError instanceof Error ? registrationError.message : String(registrationError)}`;
        finalSignResult = {
          ...signResult,
          status: "FAIL",
          errorCode:
            registrationError instanceof RepositoryError ||
            registrationError instanceof ArtifactStoreError
              ? registrationError.code
              : "REL_SIGNING_EXECUTION_FAILED",
          summary: regReason,
          signedArtifactPath: null,
          signedArtifactSha256: null,
          signatureVerified: false
        };
        try {
          await repos.artifactsRelease.recordSigningEvent({
            projectId: project.id,
            featureRecordId: feature.id,
            specRevisionId: artifact.specRevisionId,
            releaseApprovalId: releaseApproval?.id ?? null,
            sourceArtifactId: artifact.id,
            sourceArtifactSha256: signResult.sourceArtifactSha256 ?? artifact.sha256,
            signedArtifactId: null,
            signedArtifactSha256: null,
            releaseChannel,
            signingTool: signResult.signingTool,
            status: "FAIL",
            actor,
            summary: regReason
          });
        } catch {
          // Preserve primary registration failure reporting.
        }
      }
    } else {
      await repos.artifactsRelease.recordSigningEvent({
        projectId: project.id,
        featureRecordId: feature.id,
        specRevisionId: artifact.specRevisionId,
        releaseApprovalId: releaseApproval?.id ?? null,
        sourceArtifactId: artifact.id,
        sourceArtifactSha256: signResult.sourceArtifactSha256 ?? artifact.sha256,
        signedArtifactId: null,
        signedArtifactSha256: null,
        releaseChannel,
        signingTool: signResult.signingTool,
        status: signResult.status,
        actor,
        summary: signResult.summary
      });
    }

    writeJsonOrText(asJson, { signResult: finalSignResult, signedArtifactId }, () =>
      [
        `Release Signing ${finalSignResult.status} [${finalSignResult.signingTool}] (${projectKey}/${featureId})`,
        `  source_artifact:  ${artifact.id} (${artifact.sha256.slice(0, 12)}..., config=${artifact.buildConfiguration ?? "unknown"}, signing=${artifact.signingStatus})`,
        `  signed_artifact:  ${signedArtifactId ?? "none"}`,
        `  signer_cert_sha:  ${finalSignResult.verifiedSignerSha256 ?? "unverified"}`,
        `  key_role:         ${finalSignResult.signingKeyRole ?? "none"}`,
        `  error_code:       ${finalSignResult.errorCode ?? "none"}`,
        `  published:        false (separate PublishApprovalRecord required)`,
        `  summary:          ${finalSignResult.summary}`
      ].join("\n")
    );

    return finalSignResult.status === "PASS" ? 0 : finalSignResult.status === "BLOCKED" ? 2 : 1;
  });
}

export interface SpecBaselineCliActionsDeps {
  readonly resolveProjectAndRevision: (
    projectKey: string,
    featureId: string,
    specRevision?: string
  ) => Promise<{
    readonly project: ProjectRecord;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly specRevision: string;
    readonly snapshotHash: string;
  }>;
  readonly bootstrapFeatureBranch?: (
    input: BootstrapFeatureBranchInput
  ) => Promise<BootstrapFeatureBranchResult>;
  readonly baselineService: Pick<
    SourceBaselineVerificationService,
    "diagnoseRevisionBaseline" | "verifyBaselineProposal" | "quarantineBaseline"
  >;
  readonly createGitInspector?: (repoRoot: string) => SourceBaselineGitInspector;
}

function parseBaselineVerificationMethodFlag(raw: string | undefined): SourceBaselineVerificationMethod {
  if (raw === "verified_clean_base" || raw === "verified_remediation_commit") {
    return raw;
  }
  throw new WorkflowError(
    "WF_INVALID_INPUT",
    `Invalid --method "${raw ?? ""}": expected "verified_clean_base" or "verified_remediation_commit".`
  );
}

function parseCommaSeparatedIds(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

export async function runSpecBootstrapBaselineAction(
  args: ParsedCliArgs,
  deps: SpecBaselineCliActionsDeps,
  writeOutput: (asJson: boolean, payload: unknown, textFormatter: () => string) => void = writeJsonOrText
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const actor = getStringFlag(args, "actor");
  const originRef = getStringFlag(args, "origin-ref");
  const expectedOriginCommit = getStringFlag(args, "expected-origin-commit");
  const expectedOriginTree = getStringFlag(args, "expected-origin-tree");
  const explicitIdempotencyKey = getStringFlag(args, "idempotency-key");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    specRevisionKey === undefined ||
    expectedHash === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      "Usage: factory spec bootstrap-baseline --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --actor <human-actor> [--origin-ref <ref>] [--expected-origin-commit <sha>] [--expected-origin-tree <sha>] [--idempotency-key <key>] [--json]\n"
    );
    return 1;
  }

  // Human-only governance guard (rejects AI/bot/system actors before any Git/DB side effects)
  const humanActor = assertHumanReviewActor(actor);

  if (deps.bootstrapFeatureBranch === undefined) {
    throw new WorkflowError(
      "WF_INVALID_INPUT",
      "Bootstrap feature branch service is not configured."
    );
  }

  const resolved = await deps.resolveProjectAndRevision(projectKey, featureId, specRevisionKey);
  const result = await deps.bootstrapFeatureBranch({
    projectId: resolved.project.id,
    featureRecordId: resolved.featureRecordId,
    featureId,
    specRevisionId: resolved.specRevisionId,
    expectedSpecRevision: specRevisionKey,
    expectedSnapshotHash: expectedHash,
    actor: humanActor,
    ...(originRef !== undefined ? { originRef } : {}),
    ...(expectedOriginCommit !== undefined ? { expectedOriginCommitSha: expectedOriginCommit } : {}),
    ...(expectedOriginTree !== undefined ? { expectedOriginTreeSha: expectedOriginTree } : {}),
    ...(explicitIdempotencyKey !== undefined ? { idempotencyKey: explicitIdempotencyKey } : {})
  });

  writeOutput(
    asJson,
    { ...result, actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY },
    () =>
      [
        `Bootstrapped feature branch "${result.featureBranch}" for "${result.specRevision}" (status=${result.baselineVerificationStatus}, production BLOCKED until human verify-baseline)`,
        `  branch_created:     ${result.created ? "yes" : "no (existing branch inspected)"}`,
        `  baseline_commit:    ${result.evidenceBundle.baselineCommitSha}`,
        `  baseline_tree:      ${result.evidenceBundle.baselineTreeSha}`,
        `  origin_base_ref:    ${result.evidenceBundle.originBaseRef} (${result.evidenceBundle.originCommitSha})`,
        `  unity_source_files: ${result.evidenceBundle.unitySourceFileCount}`,
        `  diff_from_origin:   ${result.evidenceBundle.diffFromOriginPaths.length} path(s)`,
        `  audit_event_id:     ${result.evidenceBundle.auditEventId}`,
        `  actor_auth_model:   ${SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY}`,
        `  next_required_step: inspect diff & run \`factory spec verify-baseline --project ${projectKey} --feature ${featureId} --revision ${result.specRevision} --hash ${result.snapshotHash} --decision verify --baseline-commit ${result.evidenceBundle.baselineCommitSha} --baseline-tree ${result.evidenceBundle.baselineTreeSha} --method verified_clean_base --actor <human>\``
      ].join("\n")
  );
  return 0;
}

const VERIFY_BASELINE_DIAGNOSE_FORBIDDEN_FLAGS = [
  "decision",
  "hash",
  "baseline-commit",
  "baseline-tree",
  "method",
  "remediation-summary",
  "reason",
  "note",
  "resolved-invalidation-ids",
  "idempotency-key",
  "actor"
] as const;

function assertVerifyBaselineFlagConsistency(args: ParsedCliArgs): void {
  const diagnose = getBooleanFlag(args, "diagnose");
  const decisionRaw = getStringFlag(args, "decision");
  const methodRaw = getStringFlag(args, "method");
  const hasRemediationSummary = args.flags.has("remediation-summary");
  const hasReasonOrNote = args.flags.has("reason") || args.flags.has("note");
  const hasResolvedInvalidationIds = args.flags.has("resolved-invalidation-ids");

  if (diagnose) {
    const prohibited = VERIFY_BASELINE_DIAGNOSE_FORBIDDEN_FLAGS.filter((flag) =>
      args.flags.has(flag)
    );
    if (prohibited.length > 0) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        `Read-only --diagnose cannot be combined with mutation option(s): ${prohibited.map((f) => `--${f}`).join(", ")}.`
      );
    }
    return;
  }

  if (decisionRaw !== undefined && decisionRaw !== "verify" && decisionRaw !== "reject") {
    throw new WorkflowError(
      "WF_INVALID_INPUT",
      `Invalid --decision "${decisionRaw}": expected "verify" or "reject".`
    );
  }

  if (decisionRaw === "verify") {
    if (hasReasonOrNote) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        'Option "--reason"/"--note" is not allowed with --decision verify (use --remediation-summary with --method verified_remediation_commit instead).'
      );
    }
    if (methodRaw === "verified_clean_base" && hasRemediationSummary) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        'Option "--remediation-summary" is not allowed with --method verified_clean_base.'
      );
    }
  }

  if (decisionRaw === "reject") {
    if (hasRemediationSummary) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        'Option "--remediation-summary" is not allowed with --decision reject.'
      );
    }
    if (hasResolvedInvalidationIds) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        'Option "--resolved-invalidation-ids" is not allowed with --decision reject.'
      );
    }
  }
}

export async function runSpecVerifyBaselineAction(
  args: ParsedCliArgs,
  deps: SpecBaselineCliActionsDeps,
  writeOutput: (asJson: boolean, payload: unknown, textFormatter: () => string) => void = writeJsonOrText
): Promise<number> {
  assertVerifyBaselineFlagConsistency(args);

  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const expectedHash = getStringFlag(args, "hash");
  const diagnose = getBooleanFlag(args, "diagnose");
  const decisionRaw = getStringFlag(args, "decision");
  const commitSha = getStringFlag(args, "baseline-commit");
  const treeSha = getStringFlag(args, "baseline-tree");
  const methodRaw = getStringFlag(args, "method");
  const actor = getStringFlag(args, "actor");
  const remediationSummary = getStringFlag(args, "remediation-summary");
  const reason = getStringFlag(args, "reason", "note");
  const resolvedInvalidationIds = parseCommaSeparatedIds(
    getStringFlag(args, "resolved-invalidation-ids")
  );
  const explicitIdempotencyKey = getStringFlag(args, "idempotency-key");
  const asJson = getBooleanFlag(args, "json");

  if (projectKey === undefined || featureId === undefined) {
    process.stderr.write(
      'Usage: factory spec verify-baseline --project <key> --feature <feature-id> [--revision <spec-revision>] (--diagnose | --hash <snapshot-hash> --decision verify|reject --baseline-commit <40-hex> --baseline-tree <40-hex> --method verified_clean_base|verified_remediation_commit --actor <human-actor> [--remediation-summary "<text>"] [--reason "<text>"] [--resolved-invalidation-ids <id1,id2>] [--idempotency-key <key>]) [--json]\n'
    );
    return 1;
  }

  if (diagnose) {
    const resolved = await deps.resolveProjectAndRevision(projectKey, featureId, specRevisionKey);
    const gitInspector = deps.createGitInspector?.(resolved.project.repoRoot);
    const diagInput: DiagnoseRevisionBaselineInput = {
      projectId: resolved.project.id,
      featureId,
      specRevision: resolved.specRevision,
      ...(gitInspector !== undefined ? { gitInspector } : {})
    };
    const diag: DiagnoseRevisionBaselineResult =
      await deps.baselineService.diagnoseRevisionBaseline(diagInput);

    writeOutput(
      asJson,
      { ...diag, actorAuthBoundary: diag.actorAuthBoundary ?? SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY },
      () => {
        const v = diag.verification;
        const lines = [
          `Source Baseline Diagnosis (READ-ONLY; 0 writes / 0 backfill)`,
          `  feature:              ${v.featureId} (branch=${v.featureBranch})`,
          `  spec_revision:        ${v.specRevision} (${v.specRevisionId})`,
          `  verdict:              ${v.verdict}`,
          `  execution_allowed:    ${v.allowed ? "YES" : "NO (BLOCKED)"}`,
          `  reason:               ${v.reason}`,
          `  baseline_id:          ${v.baseline?.id ?? "none"}`,
          `  head_commit:          ${v.headCommitSha ?? "unresolvable"}`,
          `  rejected_proposals:   ${diag.rejectedProposals.length}`,
          `  quarantine_events:    ${diag.quarantineEvents.length}`,
          `  missing_active_revs:  ${diag.missingActiveRevisions.length}`,
          `  actor_auth_model:     ${diag.actorAuthBoundary ?? SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY}`
        ];
        return lines.join("\n");
      }
    );
    return diag.verification.allowed ? 0 : 2;
  }

  if (
    specRevisionKey === undefined ||
    expectedHash === undefined ||
    (decisionRaw !== "verify" && decisionRaw !== "reject") ||
    commitSha === undefined ||
    treeSha === undefined ||
    methodRaw === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      'Usage: factory spec verify-baseline --project <key> --feature <feature-id> --revision <spec-revision> --hash <snapshot-hash> --decision verify|reject --baseline-commit <40-hex> --baseline-tree <40-hex> --method verified_clean_base|verified_remediation_commit --actor <human-actor> [--remediation-summary "<text>"] [--reason "<text>"] [--resolved-invalidation-ids <id1,id2>] [--idempotency-key <key>] [--json]\n'
    );
    return 1;
  }

  // Human-only governance guard BEFORE touching DB or Git
  const humanActor = assertHumanReviewActor(actor);
  const method = parseBaselineVerificationMethodFlag(methodRaw);

  if (decisionRaw === "reject" && (reason === undefined || reason.trim().length === 0)) {
    throw new WorkflowError(
      "WF_BASELINE_REJECTION_REASON_REQUIRED",
      'Rejecting a source baseline proposal requires a non-empty --reason "<explanation>".',
      { featureId, specRevision: specRevisionKey }
    );
  }
  if (
    decisionRaw === "verify" &&
    method === "verified_remediation_commit" &&
    (remediationSummary === undefined || remediationSummary.trim().length === 0)
  ) {
    throw new WorkflowError(
      "WF_BASELINE_REMEDIATION_SUMMARY_REQUIRED",
      '--method verified_remediation_commit requires a non-empty --remediation-summary "<text>".',
      { featureId, specRevision: specRevisionKey }
    );
  }

  const resolved = await deps.resolveProjectAndRevision(projectKey, featureId, specRevisionKey);
  const gitInspector = deps.createGitInspector?.(resolved.project.repoRoot);
  const proposalInput: VerifyBaselineProposalInput = {
    projectId: resolved.project.id,
    featureId,
    specRevision: specRevisionKey,
    expectedSnapshotHash: expectedHash,
    decision: decisionRaw,
    baselineCommitSha: commitSha,
    baselineTreeSha: treeSha,
    verificationMethod: method,
    actor: humanActor,
    ...(remediationSummary !== undefined ? { remediationSummary } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(resolvedInvalidationIds !== undefined ? { resolvedInvalidationIds } : {}),
    idempotencyKey:
      explicitIdempotencyKey ??
      `cli:spec-verify-baseline:${resolved.project.id}:${featureId}:${specRevisionKey}:${decisionRaw}:${humanActor}:${randomUUID()}`,
    ...(gitInspector !== undefined ? { gitInspector } : {})
  };

  const result: VerifyBaselineProposalResult =
    await deps.baselineService.verifyBaselineProposal(proposalInput);
  const authBoundary = result.actorAuthBoundary ?? SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY;

  if (result.decision === "reject") {
    writeOutput(asJson, { ...result, actorAuthBoundary: authBoundary }, () =>
      [
        `Recorded human baseline proposal REJECTED for "${result.rejection.specRevision}" (audit-only; UNIQUE(spec_revision_id) preserved)`,
        `  rejection_event_id: ${result.rejection.id}`,
        `  rejected_commit:    ${result.rejection.baselineCommitSha}`,
        `  rejected_tree:      ${result.rejection.baselineTreeSha}`,
        `  actor:              ${result.rejection.actor} (${authBoundary})`,
        `  reason:             ${result.rejection.reason}`,
        `  idempotent_replay:  ${result.idempotentReplay ? "yes" : "no"}`
      ].join("\n")
    );
    return 0;
  }

  writeOutput(asJson, { ...result, actorAuthBoundary: authBoundary }, () =>
    [
      `Recorded immutable human SOURCE BASELINE VERIFIED for "${result.baseline.specRevision}"`,
      `  baseline_id:        ${result.baseline.id}`,
      `  baseline_commit:    ${result.baseline.baselineCommitSha}`,
      `  baseline_tree:      ${result.baseline.baselineTreeSha}`,
      `  verification_method:${result.baseline.verificationMethod}`,
      `  actor:              ${result.baseline.actor} (${authBoundary})`,
      `  idempotent_replay:  ${result.idempotentReplay ? "yes" : "no"}`
    ].join("\n")
  );
  return 0;
}

export async function runSpecInvalidateBaselineAction(
  args: ParsedCliArgs,
  deps: SpecBaselineCliActionsDeps,
  writeOutput: (asJson: boolean, payload: unknown, textFormatter: () => string) => void = writeJsonOrText
): Promise<number> {
  const projectKey = getStringFlag(args, "project");
  const featureId = getStringFlag(args, "feature");
  const specRevisionKey = getStringFlag(args, "revision");
  const baselineId = getStringFlag(args, "baseline-id");
  const reason = getStringFlag(args, "reason", "note");
  const actor = getStringFlag(args, "actor");
  const explicitIdempotencyKey = getStringFlag(args, "idempotency-key");
  const asJson = getBooleanFlag(args, "json");

  if (
    projectKey === undefined ||
    featureId === undefined ||
    specRevisionKey === undefined ||
    baselineId === undefined ||
    reason === undefined ||
    actor === undefined
  ) {
    process.stderr.write(
      'Usage: factory spec invalidate-baseline --project <key> --feature <feature-id> --revision <spec-revision> --baseline-id <uuid> --reason "<non-empty reason>" --actor <human-actor> [--idempotency-key <key>] [--json]\n'
    );
    return 1;
  }

  const humanActor = assertHumanReviewActor(actor);
  const resolved = await deps.resolveProjectAndRevision(projectKey, featureId, specRevisionKey);
  const quarantineInput: QuarantineActiveBaselineInput = {
    projectId: resolved.project.id,
    featureId,
    specRevision: specRevisionKey,
    baselineId,
    actor: humanActor,
    reason,
    idempotencyKey:
      explicitIdempotencyKey ??
      `cli:spec-invalidate-baseline:${resolved.project.id}:${featureId}:${specRevisionKey}:${baselineId}:${humanActor}:${randomUUID()}`
  };

  const result: QuarantineActiveBaselineResult =
    await deps.baselineService.quarantineBaseline(quarantineInput);
  const authBoundary = result.actorAuthBoundary ?? SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY;

  writeOutput(asJson, { ...result, actorAuthBoundary: authBoundary }, () =>
    [
      `Recorded emergency SOURCE BASELINE QUARANTINE / INVALIDATION for "${result.baseline.specRevision}" (A2 row preserved immutably)`,
      `  quarantine_event_id:${result.quarantineEvent.id}`,
      `  baseline_id:        ${result.baseline.id}`,
      `  actor:              ${result.quarantineEvent.actor} (${authBoundary})`,
      `  reason:             ${result.quarantineEvent.reason}`,
      `  idempotent_replay:  ${result.idempotentReplay ? "yes" : "no"}`,
      `  cancellation_status:${result.cancellationStatus}${result.cancellationError !== null ? ` (${result.cancellationError})` : ""}`
    ].join("\n")
  );
  return 0;
}

function buildBaselineCliDepsFromRuntime(ctx: RuntimeContext): SpecBaselineCliActionsDeps {
  const git = new ChildProcessGitRunner();
  const baselineService = new SourceBaselineVerificationService({
    db: ctx.db,
    projects: ctx.repos.projects,
    specRevisions: ctx.repos.specRevisions,
    sourceBaselines: ctx.repos.sourceBaselines
  });

  return {
    async resolveProjectAndRevision(projectKey, featureId, specRevision) {
      const project = await ctx.repos.projects.getProjectByKey(projectKey);
      if (project === undefined) {
        throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${projectKey}" not found.`);
      }
      const feature = await ctx.repos.projects.getFeatureByKey(project.id, featureId);
      if (feature === undefined) {
        throw new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Feature "${featureId}" not found under project "${projectKey}".`
        );
      }
      const rev =
        specRevision !== undefined
          ? await ctx.repos.specRevisions.getSpecRevisionByKey(feature.id, specRevision)
          : feature.activeSpecRevisionId !== null
            ? await ctx.repos.specRevisions.getSpecRevisionById(feature.activeSpecRevisionId)
            : undefined;
      if (rev === undefined) {
        throw new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          specRevision !== undefined
            ? `Spec revision "${specRevision}" not found for feature "${featureId}".`
            : `Feature "${featureId}" has no active spec revision.`
        );
      }
      return {
        project,
        featureRecordId: feature.id,
        specRevisionId: rev.id,
        specRevision: rev.specRevision,
        snapshotHash: rev.snapshotHash
      };
    },
    async bootstrapFeatureBranch(input) {
      const project = await ctx.repos.projects.getProjectById(input.projectId);
      if (project === undefined) {
        throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${input.projectId}" not found.`);
      }
      const worktreesRoot = ctx.config.paths.worktreesRoot;
      if (worktreesRoot === undefined || worktreesRoot.trim().length === 0) {
        throw new WorkflowError(
          "WF_INVALID_INPUT",
          "Configured paths.worktreesRoot is required before running `factory spec bootstrap-baseline`."
        );
      }
      const unityProjectRelativePath = resolveUnityProjectRelativePath(
        project.repoRoot,
        project.unityProjectPath
      );
      const worktreeManager = new FixedWorktreeManager(
        {
          repoRoot: project.repoRoot,
          worktreesRoot,
          baseBranch: ctx.config.paths.gitBaseBranch ?? "main",
          featureBranchPattern: ctx.config.paths.gitFeatureBranchPattern,
          unityProjectRelativePath
        },
        {
          db: ctx.db,
          repos: ctx.repos,
          workflow: ctx.workflow,
          git
        }
      );
      return worktreeManager.bootstrapFeatureBranchForBaseline(input);
    },
    baselineService,
    createGitInspector(repoRoot) {
      return createGitSourceBaselineInspector(git, repoRoot);
    }
  };
}

export async function handleSpecBootstrapBaselineCommand(args: ParsedCliArgs): Promise<number> {
  const actor = getStringFlag(args, "actor");
  if (actor !== undefined) {
    assertHumanReviewActor(actor);
  }
  return withControlPlaneDb(args, async (ctx) =>
    runSpecBootstrapBaselineAction(args, buildBaselineCliDepsFromRuntime(ctx))
  );
}

export async function handleSpecVerifyBaselineCommand(args: ParsedCliArgs): Promise<number> {
  assertVerifyBaselineFlagConsistency(args);
  const actor = getStringFlag(args, "actor");
  if (actor !== undefined && !getBooleanFlag(args, "diagnose")) {
    assertHumanReviewActor(actor);
  }
  return withControlPlaneDb(args, async (ctx) =>
    runSpecVerifyBaselineAction(args, buildBaselineCliDepsFromRuntime(ctx))
  );
}

export async function handleSpecInvalidateBaselineCommand(args: ParsedCliArgs): Promise<number> {
  const actor = getStringFlag(args, "actor");
  if (actor !== undefined) {
    assertHumanReviewActor(actor);
  }
  return withControlPlaneDb(args, async (ctx) =>
    runSpecInvalidateBaselineAction(args, buildBaselineCliDepsFromRuntime(ctx))
  );
}

export function formatCliError(error: unknown): string {
  if (error instanceof WorkflowError) {
    return redactSecretsFromText(error.message);
  }
  if (
    error instanceof RepositoryError ||
    error instanceof CliArgError ||
    error instanceof SchedulerError ||
    error instanceof WorktreeError ||
    error instanceof ArtifactStoreError ||
    error instanceof ReleaseGateError ||
    error instanceof MultiProjectError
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
