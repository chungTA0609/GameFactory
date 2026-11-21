import {
  ARCHITECTURE_BASELINE,
  CONTRACTS_BOUNDARY,
  type ModuleBoundary
} from "@game-factory/contracts";
import { getControlPlaneBoundaryInfo } from "@game-factory/core";
import { getUnityIntegrationBoundaryInfo } from "@game-factory/integration-unity";
import { getWorkerBoundaryInfo } from "@game-factory/worker";
import { parseCliArgs } from "./args.js";
import {
  formatCliError,
  handleDbMigrateCommand,
  handleDoctorCommand,
  handleProjectInitCommand,
  handleReviewCommand,
  handleRunDeterministicCommand,
  handleSpecApproveCommand,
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
export { parseCliArgs, type ParsedCliArgs } from "./args.js";

export const CLI_VERSION = "0.1.0";

export const CLI_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/cli",
  workspacePath: "apps/cli",
  layer: "cli",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Deterministic Control Plane CLI (FCT-P0-11): real environment doctor, DB migrations, project init, runtime TASKS.json import, spec approval, deterministic run via guardrails/static-checks, and minimal Human Review decisions.",
  constraints: [
    "ADR-01: Control Plane CLI consumes 0 LLM tokens.",
    "ADR-04: No automated QA or test runner commands.",
    "ADR-08: Never directly patches .unity or .prefab YAML.",
    "Full review/audit UI and Android manual QA checklist remain deferred to FCT-P2-02."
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
    "  factory spec approve [options]      Record mandatory human approval/rejection bound to exact revision & snapshot hash",
    "  factory run deterministic [options] Run a 0-LLM deterministic task through P0-08 guardrails & P0-12 static checks",
    "  factory review [options]            Record minimal P0 human review decision (approve | rework --note | block --note)",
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

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  const [cmd, subcmd] = parsed.positionals;

  if (cmd === undefined || cmd === "help" || parsed.flags.get("help") === true) {
    process.stdout.write(`${formatHelp()}\n`);
    return 0;
  }

  if (cmd === "version" || parsed.flags.get("version") === true) {
    process.stdout.write(`${formatVersion()}\n`);
    return 0;
  }

  if (cmd === "boundaries" || cmd === "info") {
    process.stdout.write(`${formatBoundaries()}\n`);
    return 0;
  }

  try {
    if (cmd === "doctor") {
      return await handleDoctorCommand(parsed);
    }

    if (cmd === "db" && subcmd === "migrate") {
      return await handleDbMigrateCommand(parsed);
    }

    if (cmd === "project" && subcmd === "init") {
      return await handleProjectInitCommand(parsed);
    }

    if (cmd === "tasks" && subcmd === "import") {
      return await handleTasksImportCommand(parsed);
    }

    if (cmd === "tasks" && subcmd === "list") {
      return await handleTasksListOrStatusCommand(parsed, false);
    }

    if (cmd === "status") {
      return await handleTasksListOrStatusCommand(parsed, true);
    }

    if (cmd === "spec" && subcmd === "approve") {
      return await handleSpecApproveCommand(parsed);
    }

    if (cmd === "run" && subcmd === "deterministic") {
      return await handleRunDeterministicCommand(parsed);
    }

    if (cmd === "review") {
      return await handleReviewCommand(parsed);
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
