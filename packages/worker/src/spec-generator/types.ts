import type {
  AssetManifestDocument,
  ReviewGateMode,
  RuntimeTasksDocument,
  SpecDocumentMetadata,
  ValidatedTasksDocument
} from "@game-factory/contracts";
import type {
  AccumulatedBudgetUsage,
  AuditEventRecord,
  ExtractedInterfaceSignature,
  FactoryConfig,
  FeatureRecord,
  FileSlice,
  FileSliceRequest,
  GuardrailPolicyConfig,
  PreCallBudgetDecision,
  PROMPT_PREFIX_SCHEMA_VERSION,
  PROVIDER_USAGE_CAP_NUANCE,
  ProviderUsageMetrics,
  RedactedSecret,
  ScopedContextIndex,
  SecretStoreRegistry,
  SpecRevisionRecord,
  TargetPlatform,
  ToolUsageRecord
} from "@game-factory/core";
import type { SpecGeneratorErrorCode } from "./errors.js";

export const SPEC_GENERATOR_PROMPT_PREFIX_VERSION = "spec-generator-v1.0" as const;

export const REQUIRED_SPEC_ARTIFACT_NAMES = [
  "GDD.md",
  "TECH_SPEC.md",
  "ASSET_MANIFEST.json",
  "TASKS.json"
] as const;

export type SpecArtifactFileName = (typeof REQUIRED_SPEC_ARTIFACT_NAMES)[number];

/**
 * Recommended task granularity range from FCT-P1-01 (advisory guideline, not a hard schema limit).
 */
export const RECOMMENDED_FEATURE_TASK_RANGE = {
  min: 3,
  max: 5
} as const;

export interface FeatureDesignReference {
  readonly title: string;
  readonly summary: string;
  readonly sourcePath?: string;
}

export interface UnityFeatureConstraints {
  readonly unityEditorVersion: string;
  readonly targetPlatform: TargetPlatform;
  /** Repository-relative Unity project directory ("" for repo root or e.g. "unity"). */
  readonly unityProjectRelativePath?: string;
  readonly renderPipeline?: string;
  readonly performanceConstraints?: readonly string[];
  readonly additionalConstraints?: readonly string[];
}

export interface FeatureScopedContextInput {
  /** Authorized repository/worktree root containing read-only code and design references. */
  readonly worktreePath: string;
  /** Explicit scoped code allowlist patterns (e.g. ["Assets/Scripts/Core/**"]). Never scans whole repo. */
  readonly codeScopePaths?: readonly string[];
  /** Explicit repository-relative design/reference file paths (concrete files only; no broad globs). */
  readonly designReferencePaths?: readonly string[];
  /** Optional targeted file slices within `codeScopePaths`. */
  readonly requestedSlices?: readonly FileSliceRequest[];
  /** Optional policy version tag for cache key invalidation (defaults to "1.0"). */
  readonly policyVersion?: string;
  /** Optional guardrail policy bounding code indexing (defaults to DEFAULT_GUARDRAIL_POLICY). */
  readonly guardrailPolicy?: GuardrailPolicyConfig;
  readonly maxIndexedFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxDefaultSliceFiles?: number;
  readonly maxLinesPerSlice?: number;
  readonly maxTotalSliceBytes?: number;
  readonly maxDesignRefSliceBytes?: number;
}

export interface FeatureSpecBudgetOverride {
  readonly maxTokens?: number;
  readonly maxTurns?: number;
}

/**
 * Authoritative feature-scoped input contract for FCT-P1-01 Spec & Plan Generator.
 * Reuses P0-02 FactoryConfig, P0-03 ReviewGateMode, P0-09 scoped context, and P0-10 budgets.
 */
export interface FeatureSpecGenerationInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly featureTitle: string;
  /** Immutable spec revision identifier (never "latest", "draft", or placeholder). */
  readonly specRevision: string;
  /** Human feature request and gameplay/functional requirements (treated as untrusted data). */
  readonly featureRequest: string;
  /** Optional inline approved design references (treated as untrusted data). */
  readonly designReferences?: readonly FeatureDesignReference[];
  readonly unityConstraints: UnityFeatureConstraints;
  /** Approved project naming, folder, architecture, or C# conventions. */
  readonly projectConventions?: readonly string[];
  /** Optional P0-09 scoped context inputs (never reads whole repo or secrets). */
  readonly scopedContext?: FeatureScopedContextInput;
  /**
   * Optional explicit review_gate_mode requested for this feature.
   * For existing features, must match the persisted feature's review_gate_mode or the run fails before LLM invocation.
   */
  readonly reviewGateMode?: ReviewGateMode;
  /**
   * Fallback review_gate_mode used ONLY when creating a new feature and `reviewGateMode` is omitted
   * (defaults to `config.reviewGate.mode`). Never weakens an existing feature's policy.
   */
  readonly defaultReviewGateMode?: ReviewGateMode;
  /** Optional explicit Option A feature branch (defaults to config.paths.gitFeatureBranchPattern). */
  readonly gitBranch?: string;
  /** Actor who initiated draft generation (recorded as `created_by`, NEVER as human spec approval). */
  readonly actor: string;
  /** Authoritative P0-02 configuration supplying strong-LLM provider/model, budgets, and policy. */
  readonly config: FactoryConfig;
  /** Optional secret store registry for resolving `providers.specGenerator.apiKeySecretRef`. */
  readonly secretStores?: SecretStoreRegistry;
  /** Optional explicit budget override (still validated strictly via P0-10 policy). */
  readonly budgetOverride?: FeatureSpecBudgetOverride;
  /** Optional repository-relative path allowlist enforced during P0-03/P0-04 validation. */
  readonly allowedScopePrefixes?: readonly string[];
  /** Optional repository-relative path denylist enforced during P0-03/P0-04 validation. */
  readonly deniedScopePrefixes?: readonly string[];
  /**
   * Optional filesystem directory to write the four validated draft artifacts after PostgreSQL
   * commit succeeds. Existing files are never overwritten; post-commit write failures report
   * explicit partial-failure recovery metadata instead of fabricating cross-system atomicity.
   */
  readonly outputDirectory?: string;
  /** Optional idempotency key for tool usage telemetry (defaults to deterministic revision key). */
  readonly idempotencyKey?: string;
  /** Optional explicit pre-call prompt token estimate (defaults to conservative UTF-8 byte heuristic). */
  readonly estimatedPromptTokens?: number;
  /** Additional caller-known secrets to ensure zero prompt/error leakage. */
  readonly knownSecrets?: readonly (RedactedSecret | string)[];
}

export interface AssembledCodeSignatureEntry {
  readonly path: string;
  readonly sha256: string;
  readonly symbols: readonly ExtractedInterfaceSignature[];
}

export interface AssembledFeatureContext {
  readonly codeIndex: ScopedContextIndex | null;
  readonly codeSignatures: readonly AssembledCodeSignatureEntry[];
  readonly codeSlices: readonly FileSlice[];
  readonly designReferenceSlices: readonly FileSlice[];
  readonly inlineDesignReferences: readonly FeatureDesignReference[];
  readonly contextAggregateHash: string;
  readonly truncated: boolean;
}

export interface SpecGeneratorPromptPrefixMetadata {
  readonly prefixSchemaVersion: typeof PROMPT_PREFIX_SCHEMA_VERSION;
  readonly prefixVersion: string;
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
  readonly handler: "spec_generator";
  readonly stablePrefixHash: string;
  readonly promptCachingEnabled: boolean;
  readonly cachingNote: string;
}

export interface SpecGenerationPromptPayload {
  readonly prefixMetadata: SpecGeneratorPromptPrefixMetadata;
  /** Versioned stable system/policy prompt prefix (zero feature-specific changing data). */
  readonly systemPrompt: string;
  /** Feature-specific request and scoped context placed after the stable prefix. */
  readonly userPrompt: string;
  /** Conservative pre-call heuristic token estimate (never reported as measured provider usage). */
  readonly estimatedInputTokens: number;
}

export interface FeatureSpecLlmRequest {
  readonly provider: string;
  readonly model: string;
  readonly endpoint?: string;
  readonly apiKey?: RedactedSecret;
  readonly promptCaching: boolean;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly stablePrefixHash: string;
  readonly maxTokens: number;
  readonly featureId: string;
  readonly specRevision: string;
}

export interface FeatureSpecLlmResponse {
  /** Raw text completion emitted by the configured strong LLM provider. */
  readonly rawText: string;
  /** Optional structured artifact object if the provider SDK already returned parsed JSON. */
  readonly structuredArtifacts?: Partial<Record<SpecArtifactFileName, unknown>>;
  /** Optional task granularity explanation emitted alongside structured artifacts. */
  readonly taskGranularityRationale?: string | null;
  readonly provider?: string;
  readonly model?: string;
  /** Actual usage reported by provider; omit or use "unknown" when unavailable (never fabricate 0). */
  readonly usage?: Partial<ProviderUsageMetrics>;
  readonly durationMs?: number | null;
  readonly providerRequestId?: string | null;
  readonly finishReason?: string | null;
}

/**
 * Minimal injectable strong-LLM provider interface for FCT-P1-01.
 * Keeps provider/model selection strictly configuration-driven without hard-coding SDKs.
 */
export interface FeatureSpecLlmClient {
  generateFeatureSpec(request: FeatureSpecLlmRequest): Promise<FeatureSpecLlmResponse>;
}

export interface ParsedSpecArtifacts {
  readonly gddMarkdown: string;
  readonly techSpecMarkdown: string;
  readonly assetManifestRaw: unknown;
  readonly tasksDocumentRaw: unknown;
  readonly taskGranularityRationale: string | null;
  readonly format: "structured" | "json_envelope" | "delimited_blocks";
}

export interface SpecArtifactDigests {
  readonly gddSha256: string;
  readonly techSpecSha256: string;
  readonly assetManifestSha256: string;
  readonly tasksJsonSha256: string;
  readonly snapshotHash: string;
}

export interface TaskGranularityAssessment {
  readonly taskCount: number;
  readonly recommendedMin: typeof RECOMMENDED_FEATURE_TASK_RANGE.min;
  readonly recommendedMax: typeof RECOMMENDED_FEATURE_TASK_RANGE.max;
  readonly withinRecommendedRange: boolean;
  readonly deviationReason: string | null;
  readonly advisoryNote: string;
}

export interface ValidatedSpecArtifactBundle {
  readonly featureId: string;
  readonly specRevision: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly gddMarkdown: string;
  readonly techSpecMarkdown: string;
  readonly assetManifest: AssetManifestDocument;
  readonly assetManifestJson: string;
  readonly tasksDocument: RuntimeTasksDocument;
  readonly tasksJson: string;
  readonly gddMetadata: SpecDocumentMetadata;
  readonly techSpecMetadata: SpecDocumentMetadata;
  readonly validatedTasks: ValidatedTasksDocument;
  readonly digests: SpecArtifactDigests;
  readonly taskGranularity: TaskGranularityAssessment;
  readonly milestoneTaskIds: readonly string[];
  readonly terminalTaskIds: readonly string[];
}

export interface PersistedSpecDraftResult {
  readonly feature: FeatureRecord;
  readonly featureCreated: boolean;
  readonly revision: SpecRevisionRecord;
  readonly taskCount: number;
  readonly usageRecord: ToolUsageRecord;
  readonly auditEvent: AuditEventRecord;
}

export interface ExportedSpecArtifactFile {
  readonly artifact: SpecArtifactFileName;
  readonly filePath: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface SpecGenerationUsageReport {
  readonly provider: string;
  readonly model: string;
  readonly providerCallsMade: number;
  readonly reportedMetrics: ProviderUsageMetrics;
  readonly accumulated: AccumulatedBudgetUsage;
  readonly preCallDecision: PreCallBudgetDecision;
  readonly durationMs: number | null;
  readonly providerRequestId: string | null;
  readonly finishReason: string | null;
  readonly providerNuance: typeof PROVIDER_USAGE_CAP_NUANCE;
}

export interface PersistSpecDraftInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly featureTitle: string;
  readonly gitBranch: string;
  readonly requestedReviewGateMode?: ReviewGateMode;
  readonly defaultReviewGateMode: ReviewGateMode;
  readonly validatedBundle: ValidatedSpecArtifactBundle;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
  readonly createdBy: string;
  readonly provider: string;
  readonly model: string;
  readonly promptPrefix: SpecGeneratorPromptPrefixMetadata;
  readonly contextAggregateHash: string;
  readonly usageMetrics: ProviderUsageMetrics;
  readonly durationMs: number | null;
  readonly providerRequestId: string | null;
  readonly idempotencyKey: string;
}

export interface RecordFailedSpecGenerationAuditInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevision: string;
  readonly actor: string;
  readonly errorCode: SpecGeneratorErrorCode;
  readonly reason: string;
  readonly provider: string;
  readonly model: string;
  readonly usageMetrics?: ProviderUsageMetrics;
  readonly durationMs?: number | null;
}

export interface ExistingFeatureRevisionLookup {
  readonly featureExists: boolean;
  readonly reviewGateMode?: ReviewGateMode;
  readonly revisionAlreadyExists: boolean;
}

/**
 * Persistence boundary reusing P0-04 SpecRevisionRepository & AuditUsageLeaseRepository.
 */
export interface SpecDraftPersistenceAdapter {
  inspectExistingFeatureAndRevision(
    projectId: string,
    featureId: string,
    specRevision: string
  ): Promise<ExistingFeatureRevisionLookup>;
  persistDraftRevision(input: PersistSpecDraftInput): Promise<PersistedSpecDraftResult>;
  recordFailedGenerationAudit(input: RecordFailedSpecGenerationAuditInput): Promise<void>;
}

export interface FeatureSpecDraftCreatedResult {
  readonly status: "DRAFT_CREATED";
  /** Always false: FCT-P1-01 creates an immutable DRAFT only; explicit human approval is mandatory. */
  readonly specApproved: false;
  /** Always false: FCT-P1-01 never starts assets, Unity import, C# workers, scheduling, or builds. */
  readonly productionStarted: false;
  readonly provider: string;
  readonly model: string;
  readonly promptCachingEnabled: boolean;
  readonly promptPrefix: SpecGeneratorPromptPrefixMetadata;
  readonly context: AssembledFeatureContext;
  readonly artifacts: ValidatedSpecArtifactBundle;
  readonly persistedDraft: PersistedSpecDraftResult;
  readonly exportedFiles: readonly ExportedSpecArtifactFile[] | null;
  readonly usage: SpecGenerationUsageReport;
  readonly nextRequiredStep: string;
}

export interface FeatureSpecGenerationBlockedResult {
  readonly status: "BLOCKED" | "NOT_VERIFIED";
  readonly errorCode: SpecGeneratorErrorCode;
  readonly reason: string;
  readonly issues: readonly string[];
  readonly provider: string | null;
  readonly model: string | null;
  readonly providerCallsMade: 0;
  readonly specApproved: false;
  readonly productionStarted: false;
  readonly preCallDecision: PreCallBudgetDecision | null;
  readonly usage: null;
}

export type FeatureSpecGenerationResult =
  | FeatureSpecDraftCreatedResult
  | FeatureSpecGenerationBlockedResult;
