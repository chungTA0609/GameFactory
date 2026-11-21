import type { ModuleBoundary, UnityIntegrationBoundaryInfo } from "@game-factory/contracts";

export const UNITY_INTEGRATION_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/integration-unity",
  workspacePath: "integrations/unity",
  layer: "integration",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Unity-first CLI batchmode adapter, environment/version inspector, and C# Editor Builder integration (FCT-P1-03).",
  constraints: [
    "Zero LLM dependencies; strictly deterministic Unity CLI/API integration (ADR-01).",
    "Unity-first only; no alternative game engine adapters.",
    "Never directly writes .unity, .prefab, or .meta YAML outside Unity Editor APIs (ADR-08).",
    "Never launches concurrent Unity processes against the same project or worktree."
  ]
};

export function getUnityIntegrationBoundaryInfo(): UnityIntegrationBoundaryInfo {
  return {
    boundary: UNITY_INTEGRATION_BOUNDARY,
    engine: "unity",
    unityFirstOnly: true,
    directYamlEditingForbidden: true,
    unityManagedMetaOnly: true
  };
}

export * from "./runner/index.js";
