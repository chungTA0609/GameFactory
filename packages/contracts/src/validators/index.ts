export {
  ContractValidationError,
  createDiagnostic,
  failResult,
  okResult,
  type ContractValidationErrorCode,
  type ValidationDiagnostic,
  type ValidationResult
} from "./errors.js";

export {
  loadAssetManifestSchema,
  loadRuntimeSchema,
  loadSpecMetadataSchema,
  loadTasksSchema,
  resolveRuntimeSchemaPath,
  SUPPORTED_RUNTIME_SCHEMA_VERSION,
  SUPPORTED_TASKS_SCHEMA_VERSIONS,
  TASKS_SCHEMA_VERSION_V1,
  TASKS_SCHEMA_VERSION_V1_1,
  type JsonSchemaDocument,
  type RuntimeSchemaName,
  type TasksSchemaVersion
} from "./schemas.js";

export {
  validateScopedPath,
  type NormalizedScopeEntry,
  type PathScopeValidationOptions
} from "./path-scope.js";

export {
  validateDependencyGraph,
  type DagNodeInput,
  type DagValidationOutput
} from "./dag.js";

export {
  assertValidTasksDocument,
  validateTasksDocument,
  type RuntimeTaskItem,
  type RuntimeTasksDocument,
  type ValidatedTasksDocument,
  type ValidateTasksOptions
} from "./tasks.js";

export {
  assertValidAssetManifest,
  ASSET_SOURCE_KINDS,
  ASSET_TYPES,
  UNITY_IMPORTERS,
  validateAssetManifestDocument,
  type AssetImportConfig,
  type AssetManifestDocument,
  type AssetManifestItem,
  type AssetSourceKind,
  type AssetSourceSpec,
  type AssetType,
  type UnityImporterKind,
  type ValidatedAssetManifest,
  type ValidateAssetManifestOptions
} from "./asset-manifest.js";

export {
  assertValidSpecMetadata,
  parseMarkdownSpecFrontmatter,
  SPEC_APPROVAL_STATUSES,
  SPEC_DOC_TYPES,
  validateFeatureSpecBundleConsistency,
  validateImmutableSpecRevision,
  validateMarkdownSpecDocument,
  validateSpecDocumentMetadata,
  type FeatureSpecBundleInput,
  type FeatureSpecBundleSummary,
  type SpecApprovalStatus,
  type SpecDocType,
  type SpecDocumentMetadata,
  type ValidateSpecMetadataOptions
} from "./spec-metadata.js";
