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
  buildImportAssetsJobDescriptor,
  buildPrefabsJobDescriptor,
  buildSceneJobDescriptor,
  buildVerifyEnvironmentJobDescriptor,
  parseAndVerifyFactoryBuilderResult,
  toRepoRelativeUnityPath,
  validateUnityAssetRelativePath
} from "./job-descriptor.js";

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
