import {
  ARCHITECTURE_BASELINE,
  CONTRACTS_BOUNDARY,
  type ModuleBoundary
} from "@game-factory/contracts";
import { getControlPlaneBoundaryInfo } from "@game-factory/core";
import { getUnityIntegrationBoundaryInfo } from "@game-factory/integration-unity";
import { getWorkerBoundaryInfo } from "@game-factory/worker";

export const CLI_VERSION = "0.1.0";

export const CLI_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/cli",
  workspacePath: "apps/cli",
  layer: "cli",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Deterministic Control Plane CLI placeholder for FCT-P0-01; operational CLI commands are implemented in FCT-P0-11.",
  constraints: [
    "ADR-01: Control Plane CLI consumes 0 LLM tokens.",
    "ADR-04: No automated QA or test runner commands.",
    "Placeholder only in FCT-P0-01: does not access DB, Git worktrees, Unity.exe, or LLMs."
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
    `Mobile Game Agent Factory CLI (placeholder v${CLI_VERSION} — ${ARCHITECTURE_BASELINE.stage})`,
    "",
    "Status: Monorepo scaffold only. Control Plane uses 0 LLM tokens.",
    `Architecture baseline: ${ARCHITECTURE_BASELINE.document} (${ARCHITECTURE_BASELINE.status})`,
    "",
    "Available placeholder commands:",
    "  factory --help | help        Show this placeholder help message",
    "  factory --version | version  Show CLI and local Node.js runtime versions",
    "  factory boundaries | info    Print workspace module boundaries and LLM constraints",
    "",
    "Deferred operational commands (FCT-P0-11 and later):",
    "  doctor, project init, tasks import/list, spec approve, run, review, status"
  ].join("\n");
}

function formatVersion(): string {
  return [
    `@game-factory/cli v${CLI_VERSION} (${ARCHITECTURE_BASELINE.stage} placeholder)`,
    `Node.js: ${process.version} (${process.platform}/${process.arch})`,
    "Control Plane LLM calls: 0"
  ].join("\n");
}

function formatBoundaries(): string {
  const boundaries = listWorkspaceBoundaries();
  const lines = [
    `Mobile Game Agent Factory — Workspace Module Boundaries (${ARCHITECTURE_BASELINE.stage})`,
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
    "Note: integrations/assets/ is intentionally omitted in FCT-P0-01 (reserved for FCT-P1-04)."
  );

  return lines.join("\n");
}

export function runCli(argv: readonly string[]): number {
  const normalizedArgv = argv[0] === "--" ? argv.slice(1) : argv;
  const [command] = normalizedArgv;

  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(`${formatHelp()}\n`);
    return 0;
  }

  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`${formatVersion()}\n`);
    return 0;
  }

  if (command === "boundaries" || command === "info") {
    process.stdout.write(`${formatBoundaries()}\n`);
    return 0;
  }

  process.stderr.write(
    [
      `Command "${command}" is not implemented in ${ARCHITECTURE_BASELINE.stage} (placeholder CLI only).`,
      "No LLM, database, Git, or Unity process was invoked.",
      "Run `factory --help` to see available placeholder commands."
    ].join("\n") + "\n"
  );
  return 1;
}
