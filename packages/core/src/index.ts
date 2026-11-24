import type { ControlPlaneBoundaryInfo, ModuleBoundary } from "@game-factory/contracts";

export const CONTROL_PLANE_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/core",
  workspacePath: "packages/core",
  layer: "control-plane",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Deterministic Control Plane boundary for configuration, persistence, workflow state, DAG scheduling, guardrails, context filtering, budgets, and static checks.",
  constraints: [
    "ADR-01: 100% deterministic code; 0 LLM tokens and zero LLM SDK dependencies.",
    "ADR-04: No automated QA or test runner orchestration.",
    "Must not depend on @game-factory/worker.",
    "Concrete Control Plane modules are implemented in FCT-P0-02 through FCT-P0-12 and FCT-P1-09."
  ]
};

const RESERVED_CONTROL_PLANE_SUBMODULES = [] as const;

export function getControlPlaneBoundaryInfo(): ControlPlaneBoundaryInfo {
  return {
    boundary: CONTROL_PLANE_BOUNDARY,
    llmTokensUsed: 0,
    reservedSubmodules: RESERVED_CONTROL_PLANE_SUBMODULES
  };
}

export * from "./config/index.js";
export * from "./repositories/index.js";
export * from "./workflow/index.js";
export * from "./workflow/recovery.js";
export * from "./scheduler/index.js";
export * from "./worktrees/index.js";
export type { WindowsWorktreeLivenessVerifierOptions } from "./worktrees/process-guard.js";
export * from "./guardrails/index.js";
export * from "./context/index.js";
export * from "./budget/index.js";
export * from "./diagnostics/index.js";
export * from "./static-checks/index.js";
export * from "./dispatcher/index.js";
export * from "./release/index.js";
export * from "./artifacts/index.js";
export * from "./multi-project/index.js";
export * from "./cost/index.js";
