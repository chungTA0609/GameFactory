export {
  UnityRunnerError,
  type UnityRunnerErrorCode,
  type UnityRunnerErrorDetails
} from "./errors.js";

export {
  DEFAULT_UNITY_ERROR_SLICE_MAX_BYTES,
  extractBoundedUnityDiagnostics,
  redactUnitySecretsFromText,
  truncateUtf8ToMaxBytes
} from "./diagnostics.js";

export {
  compareUnityEditorVersions,
  discoverUnityEditors,
  inspectInstalledUnityModules,
  inspectRelativePathInCanonicalRoot,
  inspectUnityEnvironment,
  parseUnityEditorVersionFromPath,
  parseUnityProjectVersionTxt,
  resolveAndValidateUnityProject,
  type SafeRelativeInspection
} from "./environment.js";

export {
  buildAndroidJobDescriptor,
  buildExportIosJobDescriptor,
  buildImportAssetsJobDescriptor,
  buildPrefabsJobDescriptor,
  buildSceneJobDescriptor,
  buildVerifyEnvironmentJobDescriptor,
  parseAndVerifyFactoryBuilderResult,
  toRepoRelativeUnityPath,
  validateUnityAssetRelativePath
} from "./job-descriptor.js";

export {
  AndroidBuildPipeline,
  computeFileSha256,
  inspectAndroidToolchain,
  type AndroidBuildArtifactInfo,
  type AndroidBuildConfiguration,
  type AndroidBuildMetadataPort,
  type AndroidBuildResult,
  type AndroidToolchainReport,
  type InspectAndroidToolchainInput,
  type InternalAndroidBuildRequest,
  type ToolchainComponentCheck,
  type ToolchainComponentStatus
} from "./android-build.js";

export {
  inspectIosToolchain,
  IosBuildPipeline,
  type InspectIosToolchainInput,
  type IosBuildArtifactInfo,
  type IosBuildMetadataPort,
  type IosBuildResult,
  type IosBuildStatus,
  type IosExportMethod,
  type IosProvisioningConfig,
  type IosReleaseSigningGatePort,
  type IosToolchainComponentCheck,
  type IosToolchainReport,
  type OptionalIosBuildRequest
} from "./ios-build.js";

export {
  createUnityEngineAdapterBoundary,
  UNITY_ENGINE_IDENTITY
} from "./engine-adapter.js";

export {
  DefaultUnityProcessRunner,
  DefaultWindowsUnityProcessDetector
} from "./process-runner.js";

export { UnityCliAdapter } from "./adapter.js";

export type {
  ExtractedUnityDiagnostic,
  UnityActiveProcessDetector,
  UnityActiveProcessInfo,
  UnityActiveProcessProbeResult,
  UnityApprovedSpecAuthorizer,
  UnityApprovedSpecVerificationInput,
  UnityApprovedSpecVerificationResult,
  UnityCliAdapterConfig,
  UnityCliAdapterDependencies,
  UnityCommandProcessRunner,
  UnityDiagnosticCategory,
  UnityDiagnosticSeverity,
  UnityDiagnosticSliceResult,
  UnityEditorDiscoveryOptions,
  UnityEditorInstallationInfo,
  UnityEnvironmentReport,
  UnityExecutionAuthorization,
  UnityLeaseAuthorizer,
  UnityLeaseVerificationInput,
  UnityLeaseVerificationResult,
  UnityOperationExecutionResult,
  UnityProcessExecutionOutput,
  UnityProvenanceIssueInput,
  UnityProvenanceReceiptRecorder,
  UnityStaticCheckCompileContext,
  UnityStaticCheckCompileHook,
  UnityStaticCheckStageResult,
  UnityVersionVerificationState
} from "./types.js";
