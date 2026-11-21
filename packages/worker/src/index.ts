import type { ModuleBoundary, WorkerBoundaryInfo } from "@game-factory/contracts";

export const WORKER_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/worker",
  workspacePath: "packages/worker",
  layer: "worker",
  allowsLlm: true,
  llmInvocationEnabled: false,
  responsibility:
    "Stateless Execution & Tool Layer boundary reserved for P1 Spec Generator, Codex SDK adapter, Antigravity MCP adapter, prompt-prefix caching, and per-task worker lifecycle.",
  constraints: [
    "ADR-06: Conditional single-worker routing (core_complex -> Codex, small_local -> Antigravity).",
    "ADR-07: Stateless per task; fresh session per task, no cross-task conversation history.",
    "FCT-P0-01 boundary only: zero LLM SDK dependencies and zero LLM invocations."
  ]
};

const RESERVED_WORKER_ADAPTERS = [
  "spec-generator (FCT-P1-01)",
  "codex (FCT-P1-05)",
  "antigravity (FCT-P1-06)",
  "prompts (FCT-P1-07)",
  "executor (FCT-P1-08)"
] as const;

export function getWorkerBoundaryInfo(): WorkerBoundaryInfo {
  return {
    boundary: WORKER_BOUNDARY,
    statelessPerTask: true,
    reservedAdapters: RESERVED_WORKER_ADAPTERS
  };
}
