import {
  ENGINE_CAPABILITY_IDS,
  type EngineIdentityDescriptor,
  type GameEngineAdapter
} from "@game-factory/contracts";
import type { UnityCliAdapter } from "./adapter.js";

export const UNITY_ENGINE_IDENTITY: EngineIdentityDescriptor = {
  engineId: "unity",
  displayName: "Unity Editor (Unity-first Default)",
  implemented: true,
  isDefault: true,
  supportedPlatforms: ["android", "ios"],
  capabilities: ENGINE_CAPABILITY_IDS
};

/**
 * Zero-overhead compatibility wrapper exposing the existing FCT-P1-03 `UnityCliAdapter`
 * through the FCT-P3-03 `GameEngineAdapter` interface without duplicating Unity logic
 * or altering any existing P1/P2 APIs.
 */
export function createUnityEngineAdapterBoundary(
  unityAdapter: UnityCliAdapter
): GameEngineAdapter {
  return {
    identity: UNITY_ENGINE_IDENTITY,
    projectValidator: {
      validateProject(input) {
        const report = unityAdapter.inspectEnvironment({
          worktreePath: input.worktreePath,
          ...(input.engineProjectPath !== undefined
            ? { unityProjectPath: input.engineProjectPath }
            : {}),
          ...(input.executablePath !== undefined
            ? { unityExecutablePath: input.executablePath }
            : {}),
          ...(input.expectedVersion !== undefined
            ? { expectedEditorVersion: input.expectedVersion }
            : {}),
          ...(input.requestedTargets !== undefined
            ? { requestedBuildTargets: input.requestedTargets }
            : {})
        });
        return {
          engineId: "unity",
          valid: report.projectValid,
          status: report.overallStatus,
          canonicalProjectRoot: report.projectMetadata?.canonicalProjectRoot ?? null,
          detectedEngineVersion:
            report.projectMetadata?.projectVersion.editorVersion ??
            report.detectedEditorVersionHint,
          blockers: report.blockers,
          warnings: report.warnings
        };
      }
    },
    assetImport: unityAdapter.createAssetImportPort(),
    prefabBuild: unityAdapter.createPrefabBuildPort(),
    staticCompile: {
      async runStaticCompile(input) {
        const res = await unityAdapter.runBatchmodeCompile({
          unityExecutablePath: input.executablePath,
          unityProjectPath: input.engineProjectPath,
          worktreePath: input.worktreePath,
          timeoutMs: input.timeoutMs,
          errorSliceMaxBytes: input.errorSliceMaxBytes,
          taskScope: input.taskScope,
          ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {})
        });
        const mappedOutcome =
          res.outcome === "PASS"
            ? "PASS"
            : res.outcome === "FAIL"
              ? "FAIL"
              : res.outcome === "NOT_VERIFIED"
                ? "NOT_VERIFIED"
                : "BLOCKED";
        return {
          engineId: "unity",
          outcome: mappedOutcome,
          executed: res.executed,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          reason: res.reason,
          errorSlice: res.diagnostics?.formattedPayload ?? null
        };
      }
    }
  };
}
