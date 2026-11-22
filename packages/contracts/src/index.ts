export const ARCHITECTURE_BASELINE = {
  document: "docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md",
  status: "APPROVED — Architecture v1.0",
  approvalDate: "2026-11-21",
  backlogDocument: "docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md",
  stage: "FCT-P0-01"
} as const;

export type BoundaryLayer =
  | "contracts"
  | "control-plane"
  | "worker"
  | "integration"
  | "cli";

export interface ModuleBoundary {
  readonly packageName: string;
  readonly workspacePath: string;
  readonly layer: BoundaryLayer;
  readonly allowsLlm: boolean;
  readonly llmInvocationEnabled: boolean;
  readonly responsibility: string;
  readonly constraints: readonly string[];
}

export interface ControlPlaneBoundaryInfo {
  readonly boundary: ModuleBoundary;
  readonly llmTokensUsed: 0;
  readonly reservedSubmodules: readonly string[];
}

export interface WorkerBoundaryInfo {
  readonly boundary: ModuleBoundary;
  readonly statelessPerTask: true;
  readonly reservedAdapters: readonly string[];
}

export interface UnityIntegrationBoundaryInfo {
  readonly boundary: ModuleBoundary;
  readonly engine: "unity";
  readonly unityFirstOnly: true;
  readonly directYamlEditingForbidden: true;
  readonly unityManagedMetaOnly: true;
}

export const CONTRACTS_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/contracts",
  workspacePath: "packages/contracts",
  layer: "contracts",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Shared module boundary contracts, versioned runtime JSON Schemas, and deterministic validators.",
  constraints: [
    "Zero third-party runtime dependencies and zero LLM dependencies.",
    "Runtime TASKS.json, ASSET_MANIFEST.json, and revision-linked spec metadata validators implemented in FCT-P0-03."
  ]
};

export * from "./shared.js";
export * from "./unity-runner.js";
export * from "./engine-adapter.js";
export * from "./subprocess-env.js";
export * from "./validators/index.js";
