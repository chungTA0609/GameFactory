import type {
  AssetManifestDocument,
  AssetManifestItem,
  AssetSourceKind,
  AssetType,
  BuildPrefabItemInput,
  ReviewGateMode,
  UnityAssetImportPort,
  UnityAssetImportOutcome,
  UnityPrefabBuildOutcome,
  UnityPrefabBuildPort,
  UnityVerificationStatus
} from "@game-factory/contracts";
import type { UnityLeaseAuthorizer } from "@game-factory/integration-unity";
import type { AssetPipelineErrorCode } from "./errors.js";

/**
 * Authoritative persisted & approved manifest context returned by the Control Plane
 * governance boundary (P1-02 `SpecRevisionGovernanceService` / `WorkflowEngine.assertSpecRevisionApproved`
 * / `SpecRevisionRepository.getApprovedSpecRevision`).
 *
 * Arbitrary disk files named `ASSET_MANIFEST.json` are NEVER accepted as authorization.
 */
export interface ApprovedAssetManifestRequest {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
}

export interface ApprovedAssetManifestResolution {
  readonly approved: boolean;
  readonly reason: string;
  readonly manifest?: AssetManifestDocument;
  readonly manifestSha256?: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
}

export interface ApprovedAssetManifestAuthorizer {
  resolveApprovedAssetManifest(
    request: ApprovedAssetManifestRequest
  ): Promise<ApprovedAssetManifestResolution>;
}

/**
 * Narrow secret resolution boundary for external asset APIs (credentials always come
 * from P0-02 configuration/secret stores; never hard-coded or embedded in manifests).
 */
export interface AssetSecretResolver {
  resolveSecret(secretKey: string): string | undefined;
}

export interface LocalAssetPackConfig {
  /** Authorized read-only root directories containing user-owned local asset packs. */
  readonly packRoots: readonly string[];
  /** Maximum allowed single asset byte size (defaults to 50 MiB). */
  readonly maxAssetBytes?: number;
}

export interface DnsLookupEntry {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsLookupEntry[]>;

export interface RemoteAssetSourcePolicy {
  /** Explicit allowlist of trusted origins (e.g. `https://assets.example.com`). Fail-closed when both allowedOrigins and allowedHosts are empty. */
  readonly allowedOrigins?: readonly string[];
  /** Explicit allowlist of trusted hostnames (lowercase exact match). */
  readonly allowedHosts?: readonly string[];
  /** Require HTTPS (defaults to true). */
  readonly allowHttpsOnly?: boolean;
  /** Per-request timeout in ms (defaults to 30_000). */
  readonly timeoutMs?: number;
  /** Maximum allowed downloaded bytes (defaults to 50 MiB). */
  readonly maxBytes?: number;
  /** Maximum manual redirect hops (defaults to 3). */
  readonly maxRedirects?: number;
  /** Maximum retries for transient HTTP 429 / 5xx / network timeouts (defaults to 2). */
  readonly maxRetries?: number;
  /** Base backoff delay in ms for bounded retries (defaults to 500). */
  readonly retryBaseDelayMs?: number;
  /** Optional injected fetch implementation (defaults to global `fetch`). */
  readonly fetchImpl?: typeof fetch;
  /** Optional injected DNS lookup for SSRF / private-IP enforcement. */
  readonly dnsLookupImpl?: DnsLookupFn;
}

export interface AssetProviderCostReport {
  readonly billedProvider: string;
  readonly reportedUsd: number | null;
  readonly unit: string | null;
  readonly detail: string | null;
}

export interface AssetGenerationProviderRequest {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly asset: AssetManifestItem;
  readonly idempotencyKey: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly abortSignal?: AbortSignal;
  readonly secretResolver?: AssetSecretResolver;
}

export interface AssetGenerationProviderResponse {
  readonly bytes: Uint8Array;
  readonly mimeType: string | null;
  readonly requestId: string | null;
  readonly sourceReference: string;
  readonly providerMetadata: Readonly<Record<string, string | number | boolean | null>>;
  readonly cost?: AssetProviderCostReport | null;
}

/**
 * Narrow zero-LLM provider boundary for explicitly configured image/audio generation APIs.
 * Never invokes an LLM orchestrator; never hard-codes a paid service.
 */
export interface AssetGenerationProviderAdapter {
  readonly providerName: string;
  /** True only when the provider supports safe idempotent retries without duplicate billing. */
  readonly supportsIdempotentRetry?: boolean;
  generateAsset(request: AssetGenerationProviderRequest): Promise<AssetGenerationProviderResponse>;
}

/**
 * Narrow deterministic local procedural asset generator boundary (`source.kind === "procedural_script"`).
 * Never executes arbitrary shell commands or downloaded scripts.
 */
export interface ProceduralAssetGeneratorRequest {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevision: string;
  readonly asset: AssetManifestItem;
  readonly abortSignal?: AbortSignal;
}

export interface ProceduralAssetGeneratorResponse {
  readonly bytes: Uint8Array;
  readonly sourceReference: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ProceduralAssetGeneratorAdapter {
  readonly generatorName: string;
  generateDeterministicAsset(
    request: ProceduralAssetGeneratorRequest
  ): Promise<ProceduralAssetGeneratorResponse>;
}

export type AssetLicenseVerificationState = "declared_unverified" | "verified_by_policy";

export interface AssetLicenseVerificationResult {
  readonly state: AssetLicenseVerificationState;
  readonly declaredLicense: string;
  readonly verified: boolean;
  readonly reviewRequired: boolean;
  readonly note: string;
}

/**
 * Optional operator-supplied policy for verifying declared licenses against approved lists.
 * When omitted, every declared license is truthfully recorded as `declared_unverified`.
 */
export interface AssetLicensePolicy {
  readonly approvedLicenses?: readonly string[];
  readonly deniedLicenses?: readonly string[];
}

export interface AssetCacheConfig {
  /** Local filesystem root for content-addressed raw asset blobs and import-context records. */
  readonly cacheRoot: string;
  /** Maximum time in ms to wait for a per-key cache lockfile (defaults to 15_000). */
  readonly lockTimeoutMs?: number;
  /** Stale lockfile age threshold in ms (defaults to 120_000). */
  readonly staleLockAgeMs?: number;
  /** Maximum cached entry byte size (defaults to 50 MiB). */
  readonly maxEntryBytes?: number;
}

export interface AssetImportContextKeyInput {
  readonly rawContentSha256: string;
  readonly specRevision: string;
  readonly targetPath: string;
  readonly importConfig: AssetManifestItem["import_config"];
  readonly unityEditorVersion: string;
  readonly dependencyHashes: Readonly<Record<string, string>>;
  readonly generationParams?: AssetManifestItem["generation_params"];
}

export interface AssetCacheBlobMetadata {
  readonly schemaVersion: "1.0";
  readonly contentSha256: string;
  readonly byteLength: number;
  readonly detectedContentKind: string;
  readonly sourceKind: AssetSourceKind;
  readonly sourceReference: string;
  readonly provider: string | null;
  readonly provenance: string;
  readonly declaredLicense: string;
  readonly storedAtUtc: string;
}

export interface AssetImportContextRecord {
  readonly schemaVersion: "1.0";
  readonly contextHash: string;
  readonly rawContentSha256: string;
  readonly specRevision: string;
  readonly targetPath: string;
  readonly unityEditorVersion: string;
  readonly importConfig: AssetManifestItem["import_config"];
  readonly dependencyHashes: Readonly<Record<string, string>>;
  readonly unityGuid: string | null;
  readonly unityMetaPath: string | null;
  readonly importedAtUtc: string;
}

export type AssetCacheDecision =
  | "hit"
  | "miss"
  | "corrupt_reacquired"
  | "bypassed";

export interface AcquiredRawAsset {
  readonly assetId: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly byteLength: number;
  readonly detectedContentKind: string;
  readonly sourceKind: AssetSourceKind;
  readonly sourceReference: string;
  readonly provider: string | null;
  readonly providerMetadata: Readonly<Record<string, string | number | boolean | null>>;
  readonly providerCost: AssetProviderCostReport | null;
  readonly acquiredAtUtc: string;
}

export interface AssetRecordOutcome {
  readonly assetId: string;
  readonly assetType: AssetType;
  readonly targetPath: string;
  readonly repoRelativeTargetPath: string;
  readonly sourceKind: AssetSourceKind;
  readonly sourceReference: string | null;
  readonly provider: string | null;
  readonly provenance: string;
  readonly declaredLicense: string;
  readonly licenseVerification: AssetLicenseVerificationResult;
  readonly rawContentSha256: string | null;
  readonly importContextHash: string | null;
  readonly byteLength: number | null;
  readonly detectedContentKind: string | null;
  readonly cacheDecision: AssetCacheDecision;
  readonly providerCost: AssetProviderCostReport | null;
  readonly staged: boolean;
  readonly stagingAction: "written" | "unchanged_identical" | "reused_in_place" | "none";
  readonly imported: boolean;
  readonly unityGuid: string | null;
  readonly unityMetaPath: string | null;
  readonly status: UnityVerificationStatus;
  readonly errorCode: AssetPipelineErrorCode | null;
  readonly errorMessage: string | null;
  readonly acquiredAtUtc: string | null;
}

export interface AssetPipelineConfig {
  readonly localPacks?: LocalAssetPackConfig;
  readonly remotePolicy?: RemoteAssetSourcePolicy;
  readonly cache?: AssetCacheConfig;
  readonly licensePolicy?: AssetLicensePolicy;
  readonly maxAssetBytes?: number;
  /**
   * When false (default), existing target files with different SHA-256 content are
   * refused with `ASSET_COLLISION`. Identical content is always reused safely.
   */
  readonly allowOverwriteExistingContent?: boolean;
  /** Optional secret values to redact from error messages and diagnostics. */
  readonly knownSecrets?: readonly string[];
  /** Optional timeout for provider API requests in ms (defaults to 60_000). */
  readonly providerTimeoutMs?: number;
  /** Allowed scope prefixes passed to P0-03 `validateAssetManifestDocument`. */
  readonly allowedScopePrefixes?: readonly string[];
  /** Denied scope prefixes passed to P0-03 `validateAssetManifestDocument`. */
  readonly deniedScopePrefixes?: readonly string[];
}

export type AssetApiUsageExecutionStatus =
  | "succeeded"
  | "failed_billable"
  | "failed_non_billable"
  | "policy_rejected"
  | "cancelled"
  | "unknown_billing"
  | "blocked";

export interface AssetExternalApiAttemptEvent {
  /** 1-based index of this external HTTP or generation-provider call attempt within the task attempt. */
  readonly callIndex: number;
  readonly assetId: string;
  readonly provider: string;
  readonly executionStatus: AssetApiUsageExecutionStatus;
  readonly estimatedCostUsd: number | null;
  /** Measured elapsed duration in milliseconds for this single external attempt. */
  readonly durationMs: number;
  readonly providerOperationId: string | null;
  readonly httpStatus?: number | null;
  readonly errorCode?: AssetPipelineErrorCode | null;
}

export interface AssetApiUsageRecordInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly assetId: string;
  readonly provider: string;
  readonly toolName: string;
  readonly executionStatus: AssetApiUsageExecutionStatus;
  readonly estimatedCostUsd: number | null;
  /** Measured elapsed time in ms around the API attempt, or null when unmeasured. */
  readonly durationMs: number | null;
  readonly providerOperationId?: string | null;
  readonly idempotencyKey: string;
}

export interface AssetUsageRecorder {
  recordAssetApiUsage(record: AssetApiUsageRecordInput): Promise<void> | void;
}

export interface AssetPipelineDependencies {
  readonly manifestAuthorizer: ApprovedAssetManifestAuthorizer;
  readonly leaseAuthorizer: UnityLeaseAuthorizer;
  readonly unityImportPort: UnityAssetImportPort;
  readonly unityPrefabPort?: UnityPrefabBuildPort;
  readonly secretResolver?: AssetSecretResolver;
  readonly generationProviders?: readonly AssetGenerationProviderAdapter[];
  readonly proceduralGenerators?: readonly ProceduralAssetGeneratorAdapter[];
  readonly usageRecorder?: AssetUsageRecorder;
  readonly auditRecorder?: (event: AssetPipelineAuditEvent) => Promise<void> | void;
}

export interface AssetPipelineAuditEvent {
  readonly eventType: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly actor: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Deterministic `asset_script` runtime task execution input (callable by FCT-P1-09).
 */
export interface DeterministicAssetTaskInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly taskHandler: "asset_script";
  readonly taskScope: readonly string[];
  /** Optional explicit subset of manifest asset IDs for this task. Defaults to all manifest assets matching taskScope. */
  readonly targetAssetIds?: readonly string[];
  /** Optional explicit prefab build requests delegated to Unity Editor (`FactoryBuilder.BuildPrefabs`). */
  readonly prefabRequests?: readonly BuildPrefabItemInput[];
  readonly slotId: string;
  readonly worktreePath: string;
  readonly unityProjectPath?: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly actor: string;
  readonly reviewGateMode?: ReviewGateMode;
  readonly allowOverwriteExistingContent?: boolean;
  readonly abortSignal?: AbortSignal;
}

export interface DeterministicAssetTaskCounts {
  readonly total: number;
  readonly acquired: number;
  readonly cacheHits: number;
  readonly staged: number;
  readonly imported: number;
  readonly blocked: number;
  readonly failed: number;
}

export interface DeterministicAssetTaskResult {
  readonly status: UnityVerificationStatus;
  /** Type-level guarantee: Asset Pipeline uses strictly zero LLM tokens and calls (ADR-01). */
  readonly llmTokensUsed: 0;
  readonly llmCallsMade: 0;
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly summary: string;
  readonly errorCode: AssetPipelineErrorCode | null;
  readonly errorSlice: string | null;
  readonly assets: readonly AssetRecordOutcome[];
  readonly counts: DeterministicAssetTaskCounts;
  readonly unityImportOutcome: UnityAssetImportOutcome | null;
  readonly unityPrefabOutcome: UnityPrefabBuildOutcome | null;
  readonly provenanceReceipts: readonly unknown[];
  /** Preserves P0-05/P1-02 governance: asset import PASS never implies human approval or feature completion. */
  readonly humanApprovalRequired: boolean;
  readonly reviewGateMode: ReviewGateMode;
  readonly recoveryHints: readonly string[];
  readonly auditPayload: Readonly<Record<string, unknown>>;
}

export interface DeterministicAssetTaskHandler {
  executeAssetTask(input: DeterministicAssetTaskInput): Promise<DeterministicAssetTaskResult>;
}
