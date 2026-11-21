export {
  SpecGeneratorError,
  type PartialDiskExportRecoveryInfo,
  type SpecGeneratorErrorCode,
  type SpecGeneratorErrorDetails
} from "./errors.js";

export {
  RECOMMENDED_FEATURE_TASK_RANGE,
  REQUIRED_SPEC_ARTIFACT_NAMES,
  SPEC_GENERATOR_PROMPT_PREFIX_VERSION,
  type AssembledCodeSignatureEntry,
  type AssembledFeatureContext,
  type ExistingFeatureRevisionLookup,
  type ExportedSpecArtifactFile,
  type FeatureDesignReference,
  type FeatureScopedContextInput,
  type FeatureSpecBudgetOverride,
  type FeatureSpecDraftCreatedResult,
  type FeatureSpecGenerationBlockedResult,
  type FeatureSpecGenerationInput,
  type FeatureSpecGenerationResult,
  type FeatureSpecLlmClient,
  type FeatureSpecLlmRequest,
  type FeatureSpecLlmResponse,
  type ParsedSpecArtifacts,
  type PersistedSpecDraftResult,
  type PersistSpecDraftInput,
  type RecordFailedSpecGenerationAuditInput,
  type SpecArtifactDigests,
  type SpecArtifactFileName,
  type SpecDraftPersistenceAdapter,
  type SpecGenerationPromptPayload,
  type SpecGenerationUsageReport,
  type SpecGeneratorPromptPrefixMetadata,
  type TaskGranularityAssessment,
  type UnityFeatureConstraints,
  type ValidatedSpecArtifactBundle
} from "./types.js";

export { assembleFeatureScopedContext } from "./context-assembler.js";

export { buildSpecGenerationPrompt } from "./prompt-builder.js";

export { parseSpecGenerationResponse } from "./parser.js";

export { validateGeneratedSpecBundle } from "./validator.js";

export {
  exportDraftArtifactsToDirectory,
  PostgresSpecDraftPersistenceAdapter,
  validateOutputDirectoryPreFlight
} from "./persistence.js";

export {
  createPostgresFeatureSpecGenerator,
  FeatureSpecGenerator,
  type FeatureSpecGeneratorDependencies
} from "./generator.js";
