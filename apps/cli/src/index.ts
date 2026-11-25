import {
  ARCHITECTURE_BASELINE,
  CONTRACTS_BOUNDARY,
  type ModuleBoundary
} from "@game-factory/contracts";
import { getControlPlaneBoundaryInfo } from "@game-factory/core";
import { getAssetsIntegrationBoundaryInfo } from "@game-factory/integration-assets";
import { getUnityIntegrationBoundaryInfo } from "@game-factory/integration-unity";
import { getWorkerBoundaryInfo } from "@game-factory/worker";
import {
  assertAllowedFlagsForCommand,
  BOOLEAN_CLI_FLAGS,
  CliArgError,
  parseCliArgs,
  SHORT_BOOLEAN_CLI_ALIASES,
  VALUE_CLI_FLAGS,
  type CliArgErrorCode,
  type ParseCliArgsOptions,
  type ParsedCliArgs
} from "./args.js";
import {
  formatCliError,
  handleArtifactsListCommand,
  handleArtifactsShowCommand,
  handleBuildsListCommand,
  handleCostsCommand,
  handleDbMigrateCommand,
  handleDoctorCommand,
  handleFeatureMergeCommand,
  handleLeaseClearCommand,
  handleProjectInitCommand,
  handlePublishApproveCommand,
  handlePublishCheckCommand,
  handleRecoverCommand,
  handleReleaseApproveCommand,
  handleReleaseSignCommand,
  handleReleaseStatusCommand,
  handleReviewChecklistCommand,
  handleReviewCommand,
  handleReviewHistoryCommand,
  handleRunDeterministicCommand,
  handleRunFeatureCommand,
  handleRunNextCommand,
  handleSchedulerStatusCommand,
  handleSpecApproveCommand,
  handleSpecBootstrapBaselineCommand,
  handleSpecGenerateCommand,
  handleSpecInspectCommand,
  handleSpecInvalidateBaselineCommand,
  handleSpecRejectCommand,
  handleSpecVerifyBaselineCommand,
  handleTasksImportCommand,
  handleTasksListOrStatusCommand,
  handleUsageCommand,
  handleWorktreeRollbackCommand,
  runSpecBootstrapBaselineAction,
  runSpecInvalidateBaselineAction,
  runSpecVerifyBaselineAction,
  type SpecBaselineCliActionsDeps
} from "./commands.js";

export {
  runCascadeReviewAction,
  runFeatureMergeAction,
  runLeaseClearAction,
  runRecoverAction,
  runSpecVerifyBaselinePreflightAllAction,
  runWorktreeRollbackAction,
  type BulkBaselinePreflightDeps,
  type BulkBaselinePreflightEntry,
  type CascadeReviewActionDeps,
  type FeatureMergeActionDeps,
  type LeaseClearActionDeps,
  type OutputWriter,
  type RecoverActionDeps,
  type WorktreeRollbackActionDeps
} from "./operator-actions.js";

export {
  buildFeatureStatusEnrichment,
  buildFeatureStatusPayload,
  formatFeatureStatusText,
  type BuildFeatureStatusEnrichmentInput,
  type FeatureStatusBaselineVerdict,
  type FeatureStatusDagSummary,
  type FeatureStatusJsonPayload,
  type FeatureStatusPresentationInput,
  type FeatureStatusSourceBaselineSummary,
  type FeatureStatusTaskSummary,
  type FeatureStatusUnresolvedRemediation,
  type FeatureStatusUsageSummary
} from "./status-presentation.js";

export {
  createCiBuildDispatchPort,
  createProductionFactoryRuntime,
  HttpFeatureSpecLlmClient,
  type CiBuildDispatchPortDeps,
  type CreateProductionRuntimeOptions,
  type HttpFeatureSpecLlmClientOptions,
  type PersistNonPromotedAndroidBuildAuditParams,
  type ProductionFactoryRuntime,
  type PromoteVerifiedAndroidBuildParams
} from "./composition/index.js";

export {
  parseBridgeCommandLine,
  runFactoryDoctor,
  type DoctorCheckResult,
  type DoctorCheckStatus,
  type DoctorReport,
  type ParsedBridgeCommand,
  type RunDoctorOptions,
  type StructuredStdioCommand
} from "./doctor.js";
export {
  assertAllowedFlagsForCommand,
  BOOLEAN_CLI_FLAGS,
  CliArgError,
  parseCliArgs,
  SHORT_BOOLEAN_CLI_ALIASES,
  VALUE_CLI_FLAGS,
  type CliArgErrorCode,
  type ParseCliArgsOptions,
  type ParsedCliArgs
};

export {
  runSpecBootstrapBaselineAction,
  runSpecInvalidateBaselineAction,
  runSpecVerifyBaselineAction,
  type SpecBaselineCliActionsDeps
};

export const CLI_VERSION = "0.1.0";

export const CLI_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/cli",
  workspacePath: "apps/cli",
  layer: "cli",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Deterministic Control Plane CLI (FCT-P0-11, FCT-P2-02, FCT-P2-04): real environment doctor, DB migrations, project init, runtime TASKS.json import, spec governance, deterministic run, complete Human Review/Rework/Block & audit history, and read-only artifact/build/release status views.",
  constraints: [
    "ADR-01: Control Plane CLI consumes 0 LLM tokens.",
    "ADR-04: No automated QA or test runner commands; Android manual QA checklist is human-readable only.",
    "ADR-08: Never directly patches .unity or .prefab YAML.",
    "FCT-P2-03: Reading status/artifacts never grants release signing or publishing approval."
  ]
};

export function listWorkspaceBoundaries(): readonly ModuleBoundary[] {
  const controlPlane = getControlPlaneBoundaryInfo();
  const worker = getWorkerBoundaryInfo();
  const unity = getUnityIntegrationBoundaryInfo();
  const assets = getAssetsIntegrationBoundaryInfo();

  return [
    CONTRACTS_BOUNDARY,
    controlPlane.boundary,
    worker.boundary,
    unity.boundary,
    assets.boundary,
    CLI_BOUNDARY
  ];
}

function formatHelp(): string {
  return [
    `Mobile Game Agent Factory CLI v${CLI_VERSION} (FCT-P0-11 — 0 LLM Control Plane)`,
    `Architecture baseline: ${ARCHITECTURE_BASELINE.document} (${ARCHITECTURE_BASELINE.status})`,
    "",
    "Commands:",
    "  factory help | --help               Show this help message",
    "  factory version | --version         Show CLI and local Node.js versions",
    "  factory boundaries | info           Print workspace module boundaries",
    "  factory doctor [options]            Run real target checks (Unity -batchmode -quit, Antigravity MCP handshake, PostgreSQL, Git, dotnet, Android)",
    "  factory db migrate [options]        Apply PostgreSQL schema migrations from migrations/",
    "  factory project init [options]      Register a Unity project in PostgreSQL",
    "  factory tasks import [options]      Validate and import a runtime feature spec bundle (GDD, TECH_SPEC, ASSET_MANIFEST, TASKS.json)",
    "  factory tasks list [options]        List persisted tasks and states for a feature revision",
    "  factory status [options]            Show feature approval, tasks, active leases, and completion blockers",
    "  factory spec generate [options]     Generate immutable DRAFT 4-artifact spec via configured strong LLM (never self-approves)",
    "  factory spec inspect [options]      Inspect a draft/persisted immutable spec revision, 4-file hashes, and approval state",
    "  factory spec approve [options]      Record mandatory human approval bound to exact revision & snapshot hash",
    "  factory spec reject [options]       Record explicit human rejection with mandatory reason (blocks production, 0 LLM)",
    "  factory spec bootstrap-baseline [o] Bootstrap feature branch from origin base & emit UNVERIFIED evidence bundle (human-only)",
    "  factory spec verify-baseline [opt]  Diagnose (--diagnose), bulk preflight (--preflight-all), or record human verify/reject source baseline decision",
    "  factory spec invalidate-baseline    Emergency decoupled quarantine/invalidation of a verified source baseline (human-only)",
    "  factory run [next] [options]        Dispatch & execute next ready task via deterministic rule-based router (Asset/CI/Antigravity/Codex)",
    "  factory run deterministic [options] Dispatch & execute next 0-LLM deterministic task (Asset Pipeline / Android Build + Static Check)",
    "  factory run feature [options]       Run bounded multi-task FeatureWorkflowRunner gated by 10 Operational Readiness checks (0 orchestration LLM)",
    "  factory review [options]            Record Human Review decision (approve | rework/reject --note [--confirm-cascade-fingerprint] | block --note)",
    "  factory review history [options]    Inspect immutable review, attempt, and audit history for a task",
    "  factory review checklist [options]  Show path/policy for human-readable Android manual QA checklist",
    "  factory recover [options]           Recover crashed workers, post-quarantine tasks, crashed bootstraps, handoffs, or --reconcile-committed (human-only)",
    "  factory lease clear [options]       Clear one recovery_blocked/expired lease with exact --lease, --token, --reason & liveness proof (human-only)",
    "  factory worktree rollback [options] Run P4-T04 offline fenced rollback preserving Library/ & .recovery-diffs/ (--confirm-no-user-changes, human-only)",
    "  factory feature merge [options]     Execute 3-phase fenced git merge --no-ff after Model A + non-quarantined A2 baseline verification (human-only)",
    "  factory artifacts list [options]    List registered product artifacts (APK/AAB/IPA/source/asset/scene/prefab)",
    "  factory artifacts show [options]    Show full metadata & SHA-256 for a registered product artifact",
    "  factory builds list [options]       List internal/release build records for a feature",
    "  factory release status [options]    Read-only view of release signing & publishing approval status",
    "  factory release approve [options]   Record immutable human release decision (supports --signed-approval or --oidc-token-env)",
    "  factory release sign [options]      Evaluate release signing gate & sign approved Android APK/AAB (fail-closed; never auto-publishes)",
    "  factory publish approve [options]   Record separate verified human store publish approval (never auto-publishes)",
    "  factory publish check [options]     Strictly read-only evaluation of publishing gate, provenance, quarantine & verified identity",
    "  factory costs [options]             Read-only LLM/Asset/Build cost & cache/retry report (0 LLM)",
    "  factory usage [options]             List raw tool_usage_records for a feature (0 LLM)",
    "  factory scheduler status [options]  Inspect multi-project concurrency and active/blocked slot leases",
    "",
    "See docs/cli-usage.md for full command flags and Windows PowerShell examples."
  ].join("\n");
}

function formatVersion(): string {
  return [
    `@game-factory/cli v${CLI_VERSION} (FCT-P0-11)`,
    `Node.js: ${process.version} (${process.platform}/${process.arch})`,
    "Control Plane LLM calls: 0"
  ].join("\n");
}

function formatBoundaries(): string {
  const boundaries = listWorkspaceBoundaries();
  const lines = [
    "Mobile Game Agent Factory — Workspace Module Boundaries (FCT-P0-11)",
    `Architecture: ${ARCHITECTURE_BASELINE.document}`,
    ""
  ];

  for (const item of boundaries) {
    lines.push(
      `- ${item.workspacePath} (${item.packageName})`,
      `  layer: ${item.layer} | allowsLlm: ${String(item.allowsLlm)} | llmInvocationEnabled: ${String(item.llmInvocationEnabled)}`,
      `  role: ${item.responsibility}`
    );
  }

  lines.push(
    "",
    "Workspace globs (pnpm-workspace.yaml): apps/*, packages/*, integrations/*",
    "All 6 workspace packages (contracts, core, worker, integration-unity, integration-assets, cli) are wired via apps/cli/src/composition/."
  );

  return lines.join("\n");
}

const COMMAND_ALLOWED_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  doctor: new Set([
    "help",
    "json",
    "config",
    "unity-project",
    "unity-exe",
    "antigravity-cmd",
    "migrations-dir",
    "skip-db"
  ]),
  "db migrate": new Set(["help", "json", "config", "migrations-dir"]),
  "project init": new Set([
    "help",
    "json",
    "config",
    "key",
    "project",
    "name",
    "repo-root",
    "unity-project",
    "unity-version",
    "review-gate-mode"
  ]),
  "tasks import": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "title",
    "gdd",
    "tech-spec",
    "assets",
    "tasks",
    "actor",
    "review-gate-mode",
    "guardrails-policy",
    "guardrail-policy"
  ]),
  "tasks list": new Set(["help", "json", "config", "project", "feature", "revision"]),
  status: new Set(["help", "json", "config", "project", "feature", "revision"]),
  "spec generate": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "title",
    "revision",
    "request",
    "actor",
    "output-dir",
    "review-gate-mode",
    "guardrails-policy",
    "guardrail-policy"
  ]),
  "spec inspect": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "spec-dir",
    "gdd",
    "tech-spec",
    "assets",
    "tasks",
    "guardrails-policy",
    "guardrail-policy"
  ]),
  "spec approve": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "decision",
    "note",
    "reason",
    "spec-dir",
    "gdd",
    "tech-spec",
    "assets",
    "tasks",
    "guardrails-policy",
    "guardrail-policy",
    "idempotency-key"
  ]),
  "spec reject": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "reason",
    "note",
    "spec-dir",
    "gdd",
    "tech-spec",
    "assets",
    "tasks",
    "guardrails-policy",
    "guardrail-policy",
    "idempotency-key"
  ]),
  "spec bootstrap-baseline": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "origin-ref",
    "expected-origin-commit",
    "expected-origin-tree",
    "idempotency-key"
  ]),
  "spec verify-baseline": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "diagnose",
    "preflight-all",
    "decision",
    "baseline-commit",
    "baseline-tree",
    "method",
    "actor",
    "remediation-summary",
    "reason",
    "note",
    "resolved-invalidation-ids",
    "idempotency-key"
  ]),
  "spec invalidate-baseline": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "baseline-id",
    "reason",
    "note",
    "actor",
    "idempotency-key"
  ]),
  run: new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "commit",
    "dry-run",
    "format",
    "build-mode",
    "scene-job",
    "guardrails-policy",
    "guardrail-policy"
  ]),
  "run next": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "commit",
    "dry-run",
    "format",
    "build-mode",
    "scene-job",
    "guardrails-policy",
    "guardrail-policy"
  ]),
  "run deterministic": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "commit",
    "dry-run",
    "format",
    "build-mode",
    "guardrails-policy",
    "guardrail-policy"
  ]),
  "run feature": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "max-cycles",
    "commit",
    "dry-run",
    "format",
    "build-mode",
    "scene-job",
    "guardrails-policy",
    "guardrail-policy"
  ]),
  review: new Set([
    "help",
    "json",
    "config",
    "project",
    "task",
    "attempt",
    "revision",
    "decision",
    "actor",
    "note",
    "review-note",
    "confirm-cascade-fingerprint",
    "idempotency-key"
  ]),
  recover: new Set([
    "help",
    "json",
    "config",
    "project",
    "actor",
    "slot",
    "reconcile-committed",
    "feature",
    "task",
    "attempt",
    "revision",
    "hash",
    "expected-origin-commit",
    "expected-origin-tree",
    "reason",
    "note"
  ]),
  "lease clear": new Set([
    "help",
    "json",
    "config",
    "project",
    "lease",
    "token",
    "actor",
    "reason",
    "note"
  ]),
  "worktree rollback": new Set([
    "help",
    "json",
    "config",
    "project",
    "slot",
    "task",
    "attempt",
    "before-ref",
    "actor",
    "confirm-no-user-changes"
  ]),
  "feature merge": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "revision",
    "hash",
    "actor",
    "slot"
  ]),
  "review history": new Set(["help", "json", "config", "project", "task"]),
  "review checklist": new Set(["help", "json"]),
  "artifacts list": new Set(["help", "json", "config", "project", "feature", "type"]),
  "artifacts show": new Set(["help", "json", "config", "project", "artifact"]),
  "builds list": new Set(["help", "json", "config", "project", "feature"]),
  "release status": new Set(["help", "json", "config", "project", "feature"]),
  "release approve": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "artifact",
    "channel",
    "actor",
    "decision",
    "note",
    "idempotency-key",
    "signed-approval",
    "oidc-token-env"
  ]),
  "release sign": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "artifact",
    "channel",
    "actor",
    "output"
  ]),
  "publish approve": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "release-approval",
    "signed-artifact",
    "store",
    "channel",
    "actor",
    "decision",
    "note",
    "idempotency-key",
    "signed-approval",
    "oidc-token-env"
  ]),
  "publish check": new Set([
    "help",
    "json",
    "config",
    "project",
    "feature",
    "signed-artifact",
    "release-approval",
    "store",
    "channel"
  ]),
  costs: new Set(["help", "json", "config", "project", "feature", "breakdown", "pricing"]),
  usage: new Set(["help", "json", "config", "project", "feature"]),
  "scheduler status": new Set(["help", "json", "config", "project"])
};

function assertExactPositionalCount(
  parsed: ParsedCliArgs,
  expected: number,
  commandLabel: string
): void {
  if (parsed.positionals.length > expected) {
    const extra = parsed.positionals.slice(expected).join(" ");
    throw new CliArgError(
      "CLI_INVALID_OPTION_SYNTAX",
      `Unexpected positional argument(s) "${extra}" for command "${commandLabel}".`
    );
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  try {
    const parsed = parseCliArgs(argv);
    const [cmd, subcmd] = parsed.positionals;

    if (cmd === "help" || parsed.flags.get("help") === true) {
      process.stdout.write(`${formatHelp()}\n`);
      return 0;
    }

    if (cmd === "version" || parsed.flags.get("version") === true) {
      process.stdout.write(`${formatVersion()}\n`);
      return 0;
    }

    if (cmd === undefined) {
      process.stdout.write(`${formatHelp()}\n`);
      return 0;
    }

    if (cmd === "boundaries" || cmd === "info") {
      assertExactPositionalCount(parsed, 1, cmd);
      assertAllowedFlagsForCommand(parsed, cmd, new Set(["help"]));
      process.stdout.write(`${formatBoundaries()}\n`);
      return 0;
    }

    if (cmd === "doctor") {
      assertExactPositionalCount(parsed, 1, "doctor");
      assertAllowedFlagsForCommand(parsed, "doctor", COMMAND_ALLOWED_FLAGS["doctor"]!);
      return await handleDoctorCommand(parsed);
    }

    if (cmd === "db" && subcmd === "migrate") {
      assertExactPositionalCount(parsed, 2, "db migrate");
      assertAllowedFlagsForCommand(parsed, "db migrate", COMMAND_ALLOWED_FLAGS["db migrate"]!);
      return await handleDbMigrateCommand(parsed);
    }

    if (cmd === "project" && subcmd === "init") {
      assertExactPositionalCount(parsed, 2, "project init");
      assertAllowedFlagsForCommand(parsed, "project init", COMMAND_ALLOWED_FLAGS["project init"]!);
      return await handleProjectInitCommand(parsed);
    }

    if (cmd === "tasks" && subcmd === "import") {
      assertExactPositionalCount(parsed, 2, "tasks import");
      assertAllowedFlagsForCommand(parsed, "tasks import", COMMAND_ALLOWED_FLAGS["tasks import"]!);
      return await handleTasksImportCommand(parsed);
    }

    if (cmd === "tasks" && subcmd === "list") {
      assertExactPositionalCount(parsed, 2, "tasks list");
      assertAllowedFlagsForCommand(parsed, "tasks list", COMMAND_ALLOWED_FLAGS["tasks list"]!);
      return await handleTasksListOrStatusCommand(parsed, false);
    }

    if (cmd === "status") {
      assertExactPositionalCount(parsed, 1, "status");
      assertAllowedFlagsForCommand(parsed, "status", COMMAND_ALLOWED_FLAGS["status"]!);
      return await handleTasksListOrStatusCommand(parsed, true);
    }

    if (cmd === "spec" && subcmd === "generate") {
      assertExactPositionalCount(parsed, 2, "spec generate");
      assertAllowedFlagsForCommand(
        parsed,
        "spec generate",
        COMMAND_ALLOWED_FLAGS["spec generate"]!
      );
      return await handleSpecGenerateCommand(parsed);
    }

    if (cmd === "spec" && subcmd === "inspect") {
      assertExactPositionalCount(parsed, 2, "spec inspect");
      assertAllowedFlagsForCommand(parsed, "spec inspect", COMMAND_ALLOWED_FLAGS["spec inspect"]!);
      return await handleSpecInspectCommand(parsed);
    }

    if (cmd === "spec" && subcmd === "approve") {
      assertExactPositionalCount(parsed, 2, "spec approve");
      assertAllowedFlagsForCommand(parsed, "spec approve", COMMAND_ALLOWED_FLAGS["spec approve"]!);
      return await handleSpecApproveCommand(parsed);
    }

    if (cmd === "spec" && subcmd === "reject") {
      assertExactPositionalCount(parsed, 2, "spec reject");
      assertAllowedFlagsForCommand(parsed, "spec reject", COMMAND_ALLOWED_FLAGS["spec reject"]!);
      return await handleSpecRejectCommand(parsed);
    }

    if (cmd === "spec" && subcmd === "bootstrap-baseline") {
      assertExactPositionalCount(parsed, 2, "spec bootstrap-baseline");
      assertAllowedFlagsForCommand(
        parsed,
        "spec bootstrap-baseline",
        COMMAND_ALLOWED_FLAGS["spec bootstrap-baseline"]!
      );
      return await handleSpecBootstrapBaselineCommand(parsed);
    }

    if (cmd === "spec" && subcmd === "verify-baseline") {
      assertExactPositionalCount(parsed, 2, "spec verify-baseline");
      assertAllowedFlagsForCommand(
        parsed,
        "spec verify-baseline",
        COMMAND_ALLOWED_FLAGS["spec verify-baseline"]!
      );
      return await handleSpecVerifyBaselineCommand(parsed);
    }

    if (cmd === "spec" && subcmd === "invalidate-baseline") {
      assertExactPositionalCount(parsed, 2, "spec invalidate-baseline");
      assertAllowedFlagsForCommand(
        parsed,
        "spec invalidate-baseline",
        COMMAND_ALLOWED_FLAGS["spec invalidate-baseline"]!
      );
      return await handleSpecInvalidateBaselineCommand(parsed);
    }

    if (cmd === "run" && subcmd === "deterministic") {
      assertExactPositionalCount(parsed, 2, "run deterministic");
      assertAllowedFlagsForCommand(
        parsed,
        "run deterministic",
        COMMAND_ALLOWED_FLAGS["run deterministic"]!
      );
      return await handleRunDeterministicCommand(parsed);
    }

    if (cmd === "run" && subcmd === "feature") {
      assertExactPositionalCount(parsed, 2, "run feature");
      assertAllowedFlagsForCommand(parsed, "run feature", COMMAND_ALLOWED_FLAGS["run feature"]!);
      return await handleRunFeatureCommand(parsed);
    }

    if (cmd === "run" && (subcmd === undefined || subcmd === "next")) {
      const label = subcmd === "next" ? "run next" : "run";
      assertExactPositionalCount(parsed, subcmd === "next" ? 2 : 1, label);
      assertAllowedFlagsForCommand(parsed, label, COMMAND_ALLOWED_FLAGS[label]!);
      return await handleRunNextCommand(parsed);
    }

    if (cmd === "review" && subcmd === "history") {
      assertExactPositionalCount(parsed, 2, "review history");
      assertAllowedFlagsForCommand(
        parsed,
        "review history",
        COMMAND_ALLOWED_FLAGS["review history"]!
      );
      return await handleReviewHistoryCommand(parsed);
    }

    if (cmd === "review" && subcmd === "checklist") {
      assertExactPositionalCount(parsed, 2, "review checklist");
      assertAllowedFlagsForCommand(
        parsed,
        "review checklist",
        COMMAND_ALLOWED_FLAGS["review checklist"]!
      );
      return await handleReviewChecklistCommand(parsed);
    }

    if (cmd === "review") {
      assertExactPositionalCount(parsed, 1, "review");
      assertAllowedFlagsForCommand(parsed, "review", COMMAND_ALLOWED_FLAGS["review"]!);
      return await handleReviewCommand(parsed);
    }

    if (cmd === "artifacts" && subcmd === "list") {
      assertExactPositionalCount(parsed, 2, "artifacts list");
      assertAllowedFlagsForCommand(
        parsed,
        "artifacts list",
        COMMAND_ALLOWED_FLAGS["artifacts list"]!
      );
      return await handleArtifactsListCommand(parsed);
    }

    if (cmd === "artifacts" && subcmd === "show") {
      assertExactPositionalCount(parsed, 2, "artifacts show");
      assertAllowedFlagsForCommand(
        parsed,
        "artifacts show",
        COMMAND_ALLOWED_FLAGS["artifacts show"]!
      );
      return await handleArtifactsShowCommand(parsed);
    }

    if (cmd === "builds" && subcmd === "list") {
      assertExactPositionalCount(parsed, 2, "builds list");
      assertAllowedFlagsForCommand(parsed, "builds list", COMMAND_ALLOWED_FLAGS["builds list"]!);
      return await handleBuildsListCommand(parsed);
    }

    if (cmd === "release" && subcmd === "status") {
      assertExactPositionalCount(parsed, 2, "release status");
      assertAllowedFlagsForCommand(
        parsed,
        "release status",
        COMMAND_ALLOWED_FLAGS["release status"]!
      );
      return await handleReleaseStatusCommand(parsed);
    }

    if (cmd === "release" && subcmd === "approve") {
      assertExactPositionalCount(parsed, 2, "release approve");
      assertAllowedFlagsForCommand(
        parsed,
        "release approve",
        COMMAND_ALLOWED_FLAGS["release approve"]!
      );
      return await handleReleaseApproveCommand(parsed);
    }

    if (cmd === "release" && subcmd === "sign") {
      assertExactPositionalCount(parsed, 2, "release sign");
      assertAllowedFlagsForCommand(parsed, "release sign", COMMAND_ALLOWED_FLAGS["release sign"]!);
      return await handleReleaseSignCommand(parsed);
    }

    if (cmd === "publish" && subcmd === "approve") {
      assertExactPositionalCount(parsed, 2, "publish approve");
      assertAllowedFlagsForCommand(
        parsed,
        "publish approve",
        COMMAND_ALLOWED_FLAGS["publish approve"]!
      );
      return await handlePublishApproveCommand(parsed);
    }

    if (cmd === "publish" && subcmd === "check") {
      assertExactPositionalCount(parsed, 2, "publish check");
      assertAllowedFlagsForCommand(
        parsed,
        "publish check",
        COMMAND_ALLOWED_FLAGS["publish check"]!
      );
      return await handlePublishCheckCommand(parsed);
    }

    if (cmd === "costs") {
      assertExactPositionalCount(parsed, 1, "costs");
      assertAllowedFlagsForCommand(parsed, "costs", COMMAND_ALLOWED_FLAGS["costs"]!);
      return await handleCostsCommand(parsed);
    }

    if (cmd === "usage") {
      assertExactPositionalCount(parsed, 1, "usage");
      assertAllowedFlagsForCommand(parsed, "usage", COMMAND_ALLOWED_FLAGS["usage"]!);
      return await handleUsageCommand(parsed);
    }

    if (cmd === "scheduler" && subcmd === "status") {
      assertExactPositionalCount(parsed, 2, "scheduler status");
      assertAllowedFlagsForCommand(
        parsed,
        "scheduler status",
        COMMAND_ALLOWED_FLAGS["scheduler status"]!
      );
      return await handleSchedulerStatusCommand(parsed);
    }

    if (cmd === "recover") {
      assertExactPositionalCount(parsed, 1, "recover");
      assertAllowedFlagsForCommand(parsed, "recover", COMMAND_ALLOWED_FLAGS["recover"]!);
      return await handleRecoverCommand(parsed);
    }

    if (cmd === "lease" && subcmd === "clear") {
      assertExactPositionalCount(parsed, 2, "lease clear");
      assertAllowedFlagsForCommand(parsed, "lease clear", COMMAND_ALLOWED_FLAGS["lease clear"]!);
      return await handleLeaseClearCommand(parsed);
    }

    if (cmd === "worktree" && subcmd === "rollback") {
      assertExactPositionalCount(parsed, 2, "worktree rollback");
      assertAllowedFlagsForCommand(
        parsed,
        "worktree rollback",
        COMMAND_ALLOWED_FLAGS["worktree rollback"]!
      );
      return await handleWorktreeRollbackCommand(parsed);
    }

    if (cmd === "feature" && subcmd === "merge") {
      assertExactPositionalCount(parsed, 2, "feature merge");
      assertAllowedFlagsForCommand(
        parsed,
        "feature merge",
        COMMAND_ALLOWED_FLAGS["feature merge"]!
      );
      return await handleFeatureMergeCommand(parsed);
    }

    process.stderr.write(
      `Unknown command "${parsed.positionals.join(" ")}". Run \`factory help\` to list available P0 commands.\n`
    );
    return 1;
  } catch (error) {
    process.stderr.write(`ERROR: ${formatCliError(error)}\n`);
    return 1;
  }
}
