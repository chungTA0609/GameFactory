import type { ModuleBoundary } from "@game-factory/contracts";

export const ASSETS_INTEGRATION_BOUNDARY: ModuleBoundary = {
  packageName: "@game-factory/integration-assets",
  workspacePath: "integrations/assets",
  layer: "integration",
  allowsLlm: false,
  llmInvocationEnabled: false,
  responsibility:
    "Zero-LLM deterministic Asset Pipeline: approved ASSET_MANIFEST.json -> source acquisition -> SHA-256 cache -> staging -> Unity Editor import & optional prefabs (FCT-P1-04).",
  constraints: [
    "Zero LLM dependencies and zero LLM tokens used for asset orchestration (ADR-01).",
    "Authorized solely by persisted approved spec revisions and exact snapshot hashes (FCT-P1-02).",
    "Never writes .unity, .prefab, or .meta YAML from TypeScript; delegates serialization exclusively to Unity Editor via FCT-P1-03 (ADR-08).",
    "Never executes downloaded scripts or hard-codes paid external asset services."
  ]
};

export interface AssetsIntegrationBoundaryInfo {
  readonly boundary: ModuleBoundary;
  readonly llmTokensUsed: 0;
  readonly directYamlEditingForbidden: true;
  readonly unityManagedMetaOnly: true;
  readonly contentAddressedCacheEnabled: true;
}

export function getAssetsIntegrationBoundaryInfo(): AssetsIntegrationBoundaryInfo {
  return {
    boundary: ASSETS_INTEGRATION_BOUNDARY,
    llmTokensUsed: 0,
    directYamlEditingForbidden: true,
    unityManagedMetaOnly: true,
    contentAddressedCacheEnabled: true
  };
}

export {
  AssetPipelineError,
  type AssetPipelineErrorCode,
  type AssetPipelineErrorDetails
} from "./errors.js";

export {
  computeSha256Hex,
  DEFAULT_MAX_ASSET_BYTES,
  detectAssetContentKind,
  detectManifestTargetCollisions,
  evaluateAssetLicenseAndProvenance,
  validateAssetBytesAndHash,
  type DetectedAssetContent
} from "./validation.js";

export {
  computeAssetImportContextHash,
  ContentAddressedAssetCache,
  type BlobCacheLookupResult
} from "./cache.js";

export {
  AssetSourceResolver,
  isPrivateOrLocalIpAddress,
  type AssetSourceAcquisitionContext
} from "./sources.js";

export {
  isPathWithinTaskScope,
  stageRawAssetIntoUnityProject,
  type StageRawAssetInput,
  type StageRawAssetResult
} from "./staging.js";

export { ZeroLlmAssetPipeline } from "./pipeline.js";

export type {
  AcquiredRawAsset,
  ApprovedAssetManifestAuthorizer,
  ApprovedAssetManifestRequest,
  ApprovedAssetManifestResolution,
  AssetApiUsageExecutionStatus,
  AssetApiUsageRecordInput,
  AssetCacheBlobMetadata,
  AssetCacheConfig,
  AssetCacheDecision,
  AssetExternalApiAttemptEvent,
  AssetGenerationProviderAdapter,
  AssetGenerationProviderRequest,
  AssetGenerationProviderResponse,
  AssetImportContextKeyInput,
  AssetImportContextRecord,
  AssetLicensePolicy,
  AssetLicenseVerificationResult,
  AssetLicenseVerificationState,
  AssetPipelineAuditEvent,
  AssetPipelineConfig,
  AssetPipelineDependencies,
  AssetProviderCostReport,
  AssetRecordOutcome,
  AssetSecretResolver,
  AssetUsageRecorder,
  DeterministicAssetTaskCounts,
  DeterministicAssetTaskHandler,
  DeterministicAssetTaskInput,
  DeterministicAssetTaskResult,
  DnsLookupEntry,
  DnsLookupFn,
  LocalAssetPackConfig,
  ProceduralAssetGeneratorAdapter,
  ProceduralAssetGeneratorRequest,
  ProceduralAssetGeneratorResponse,
  RemoteAssetSourcePolicy
} from "./types.js";
