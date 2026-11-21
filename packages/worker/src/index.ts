import type { ModuleBoundary, WorkerBoundaryInfo } from "@game-factory/contracts";

export const WORKER_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/worker",
  workspacePath: "packages/worker",
  layer: "worker",
  allowsLlm: true,
  llmInvocationEnabled: true,
  responsibility:
    "Stateless Execution & Tool Layer housing the FCT-P1-01 Feature Spec & Plan Generator, FCT-P1-05 Codex SDK adapter (core_complex), FCT-P1-06 Antigravity MCP adapter (small_local), FCT-P1-07 Prompt-Prefix Caching & Model Tiering, and FCT-P1-08 Stateless Code & Scene Worker Lifecycle.",
  constraints: [
    "ADR-01: Only Worker layer invokes LLMs; Control Plane (@game-factory/core) stays 100% deterministic (0 LLM tokens).",
    "ADR-06: Conditional single-worker routing (core_complex -> Codex, small_local -> Antigravity).",
    "ADR-07: Stateless per task; fresh session per task, no cross-task conversation history.",
    "ADR-11: Spec Generator (FCT-P1-01) creates immutable unapproved DRAFT revisions only; explicit human approval is required before production."
  ]
};

const RESERVED_WORKER_ADAPTERS = [] as const;

export function getWorkerBoundaryInfo(): WorkerBoundaryInfo {
  return {
    boundary: WORKER_BOUNDARY,
    statelessPerTask: true,
    reservedAdapters: RESERVED_WORKER_ADAPTERS
  };
}

export * from "./spec-generator/index.js";
export * from "./prompts/index.js";
export * from "./codex/index.js";
export * from "./antigravity/index.js";
export * from "./executor/index.js";
