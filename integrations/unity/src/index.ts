import type { ModuleBoundary, UnityIntegrationBoundaryInfo } from "@game-factory/contracts";

export const UNITY_INTEGRATION_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/integration-unity",
  workspacePath: "integrations/unity",
  layer: "integration",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Unity-first toolchain integration boundary reserved for Unity.exe -batchmode execution and C# Editor Builder templates.",
  constraints: [
    "ADR-02: Unity is the only game engine in the initial phases.",
    "ADR-08: Never edit .unity or .prefab YAML directly; use Unity Editor API / C# Builder / Unity MCP.",
    "Unity Editor generates and manages .meta files during import.",
    "Unity CLI runner and C# Editor Builder templates are implemented in FCT-P1-03."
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
