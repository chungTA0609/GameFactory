import type { ModuleBoundary, WorkerBoundaryInfo } from "@game-factory/contracts";

export const WORKER_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/worker",
  workspacePath: "packages/worker",
  layer: "worker",
  allowsLlm: true,
  llmInvocationEnabled: true,
  responsibility:
    "Stateless Execution & Tool Layer housing the FCT-P1-01 Feature Spec & Plan Generator (via injectable configured strong-LLM client) and reserved slots for Codex SDK, Antigravity MCP, prompt-prefix caching, and per-task worker lifecycle.",
  constraints: [
    "ADR-01: Only Worker layer invokes LLMs; Control Plane (@game-factory/core) stays 100% deterministic (0 LLM tokens).",
    "ADR-06: Conditional single-worker routing (core_complex -> Codex, small_local -> Antigravity).",
    "ADR-07: Stateless per task; fresh session per task, no cross-task conversation history.",
    "ADR-11: Spec Generator (FCT-P1-01) creates immutable unapproved DRAFT revisions only; explicit human approval is required before production."
  ]
};

const RESERVED_WORKER_ADAPTERS = [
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

export * from "./spec-generator/index.js";
