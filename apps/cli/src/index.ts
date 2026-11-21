import {
  ARCHITECTURE_BASELINE,
  CONTRACTS_BOUNDARY,
  type ModuleBoundary
} from "@game-factory/contracts";
import { getControlPlaneBoundaryInfo } from "@game-factory/core";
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
  handleDbMigrateCommand,
  handleDoctorCommand,
  handleProjectInitCommand,
  handleReleaseStatusCommand,
  handleReviewChecklistCommand,
  handleReviewCommand,
  handleReviewHistoryCommand,
  handleRunDeterministicCommand,
  handleSpecApproveCommand,
  handleSpecInspectCommand,
  handleSpecRejectCommand,
  handleTasksImportCommand,
  handleTasksListOrStatusCommand
} from "./commands.js";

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

  return [
    CONTRACTS_BOUNDARY,
    controlPlane.boundary,
    worker.boundary,
    unity.boundary,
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
    "  factory spec inspect [options]      Inspect a draft/persisted immutable spec revision, 4-file hashes, and approval state",
    "  factory spec approve [options]      Record mandatory human approval bound to exact revision & snapshot hash",
    "  factory spec reject [options]       Record explicit human rejection with mandatory reason (blocks production, 0 LLM)",
    "  factory run deterministic [options] Run a 0-LLM deterministic task through P0-08 guardrails & P0-12 static checks",
    "  factory review [options]            Record Human Review decision (approve | rework/reject --note | block --note)",
    "  factory review history [options]    Inspect immutable review, attempt, and audit history for a task",
    "  factory review checklist [options]  Show path/policy for human-readable Android manual QA checklist",
    "  factory artifacts list [options]    List registered product artifacts (APK/AAB/IPA/source/asset/scene/prefab)",
    "  factory artifacts show [options]    Show full metadata & SHA-256 for a registered product artifact",
    "  factory builds list [options]       List internal/release build records for a feature",
    "  factory release status [options]    Read-only view of release signing & publishing approval status",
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
    "Note: integrations/assets/ is reserved for FCT-P1-04."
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
    "guardrails-policy",
    "guardrail-policy"
  ]),
  review: new Set([
    "help",
    "json",
    "config",
    "task",
    "attempt",
    "revision",
    "decision",
    "actor",
    "note",
    "review-note",
    "idempotency-key"
  ]),
  "review history": new Set(["help", "json", "config", "task"]),
  "review checklist": new Set(["help", "json"]),
  "artifacts list": new Set(["help", "json", "config", "project", "feature", "type"]),
  "artifacts show": new Set(["help", "json", "config", "artifact"]),
  "builds list": new Set(["help", "json", "config", "project", "feature"]),
  "release status": new Set(["help", "json", "config", "project", "feature"])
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

    if (cmd === "run" && subcmd === "deterministic") {
      assertExactPositionalCount(parsed, 2, "run deterministic");
      assertAllowedFlagsForCommand(
        parsed,
        "run deterministic",
        COMMAND_ALLOWED_FLAGS["run deterministic"]!
      );
      return await handleRunDeterministicCommand(parsed);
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

    process.stderr.write(
      `Unknown command "${parsed.positionals.join(" ")}". Run \`factory help\` to list available P0 commands.\n`
    );
    return 1;
  } catch (error) {
    process.stderr.write(`ERROR: ${formatCliError(error)}\n`);
    return 1;
  }
}
