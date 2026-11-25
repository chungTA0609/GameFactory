import { readFileSync } from "node:fs";
import {
  mapManifestTextureCompressionToUnity,
  validateAssetManifestDocument,
  type AssetManifestItem,
  type UnityAssetImportOutcome,
  type UnityAssetImportSettingSpec,
  type UnityPrefabBuildOutcome,
  type UnityVerificationStatus
} from "@game-factory/contracts";
import {
  inspectRelativePathInCanonicalRoot,
  redactUnitySecretsFromText,
  resolveAndValidateUnityProject,
  toRepoRelativeUnityPath
} from "@game-factory/integration-unity";
import {
  computeAssetImportContextHash,
  ContentAddressedAssetCache
} from "./cache.js";
import { AssetPipelineError, type AssetPipelineErrorCode } from "./errors.js";
import { AssetSourceResolver } from "./sources.js";
import { isPathWithinTaskScope, stageRawAssetIntoUnityProject } from "./staging.js";
import type {
  AcquiredRawAsset,
  AssetCacheDecision,
  AssetPipelineConfig,
  AssetPipelineDependencies,
  AssetRecordOutcome,
  DeterministicAssetTaskCounts,
  DeterministicAssetTaskHandler,
  DeterministicAssetTaskInput,
  DeterministicAssetTaskResult
} from "./types.js";
import {
  computeSha256Hex,
  DEFAULT_MAX_ASSET_BYTES,
  detectManifestTargetCollisions,
  evaluateAssetLicenseAndProvenance,
  validateAssetBytesAndHash
} from "./validation.js";

function mapImportConfigToUnitySetting(
  asset: AssetManifestItem
): UnityAssetImportSettingSpec {
  const cfg = asset.import_config;
  return {
    assetPath: asset.target_path,
    importer: cfg.importer,
    ...(cfg.texture_type !== undefined ? { textureType: cfg.texture_type } : {}),
    ...(cfg.pixels_per_unit !== undefined ? { pixelsPerUnit: cfg.pixels_per_unit } : {}),
    ...(cfg.compression !== undefined
      ? { compression: mapManifestTextureCompressionToUnity(cfg.compression) }
      : {}),
    ...(cfg.filter_mode !== undefined ? { filterMode: cfg.filter_mode } : {}),
    ...(cfg.generate_mipmaps !== undefined ? { generateMipmaps: cfg.generate_mipmaps } : {}),
    ...(cfg.audio_load_type !== undefined ? { audioLoadType: cfg.audio_load_type } : {})
  };
}

function summarizeCounts(assets: readonly AssetRecordOutcome[]): DeterministicAssetTaskCounts {
  let acquired = 0;
  let cacheHits = 0;
  let staged = 0;
  let imported = 0;
  let blocked = 0;
  let failed = 0;

  for (const a of assets) {
    if (a.rawContentSha256 !== null) acquired += 1;
    if (a.cacheDecision === "hit") cacheHits += 1;
    if (a.staged) staged += 1;
    if (a.imported) imported += 1;
    if (a.status === "BLOCKED" || a.status === "NOT_VERIFIED") blocked += 1;
    if (a.status === "FAIL") failed += 1;
  }

  return {
    total: assets.length,
    acquired,
    cacheHits,
    staged,
    imported,
    blocked,
    failed
  };
}

function mapUnityStatusToErrorCode(
  status: UnityVerificationStatus,
  kind: "import" | "prefab"
): AssetPipelineErrorCode {
  if (kind === "prefab") {
    return status === "BLOCKED" || status === "NOT_VERIFIED"
      ? "ASSET_IMPORT_BLOCKED"
      : "ASSET_PREFAB_BUILD_FAILED";
  }
  return status === "BLOCKED" || status === "NOT_VERIFIED"
    ? "ASSET_IMPORT_BLOCKED"
    : "ASSET_UNITY_IMPORT_FAILED";
}

/**
 * Deterministic Zero-LLM Asset Pipeline (FCT-P1-04).
 *
 * Orchestrates:
 * Approved Manifest (P1-02) -> P0-03 Validation -> Source Resolution -> Content/Hash Validation
 * -> Content-Addressed Cache -> Authorized Staging -> P1-03 Unity Import / Prefabs -> Provenance.
 *
 * Strictly uses ZERO LLM tokens and ZERO LLM calls (ADR-01).
 * Never writes `.unity`, `.prefab`, or `.meta` YAML from TypeScript (ADR-08).
 */
export class ZeroLlmAssetPipeline implements DeterministicAssetTaskHandler {
  readonly #config: AssetPipelineConfig;
  readonly #deps: AssetPipelineDependencies;
  readonly #sourceResolver: AssetSourceResolver;
  readonly #cache: ContentAddressedAssetCache | undefined;

  public constructor(config: AssetPipelineConfig, deps: AssetPipelineDependencies) {
    this.#config = config;
    this.#deps = deps;
    this.#sourceResolver = new AssetSourceResolver({
      ...(config.localPacks !== undefined ? { localPacks: config.localPacks } : {}),
      ...(config.remotePolicy !== undefined ? { remotePolicy: config.remotePolicy } : {}),
      ...(deps.secretResolver !== undefined ? { secretResolver: deps.secretResolver } : {}),
      ...(deps.generationProviders !== undefined
        ? { generationProviders: deps.generationProviders }
        : {}),
      ...(deps.proceduralGenerators !== undefined
        ? { proceduralGenerators: deps.proceduralGenerators }
        : {}),
      ...(config.maxAssetBytes !== undefined ? { maxAssetBytes: config.maxAssetBytes } : {}),
      ...(config.providerTimeoutMs !== undefined
        ? { providerTimeoutMs: config.providerTimeoutMs }
        : {})
    });
    this.#cache =
      config.cache !== undefined ? new ContentAddressedAssetCache(config.cache) : undefined;
  }

  public async executeAssetTask(
    input: DeterministicAssetTaskInput
  ): Promise<DeterministicAssetTaskResult> {
    const knownSecrets = this.#config.knownSecrets ?? [];
    const reviewGateMode = input.reviewGateMode ?? "per_task";
    const humanApprovalRequired = true; // Asset import PASS never implies human task/feature approval.
    const recoveryHints: string[] = [];
    const provenanceReceipts: unknown[] = [];

    const buildFinalResult = async (params: {
      readonly status: UnityVerificationStatus;
      readonly summary: string;
      readonly errorCode: AssetPipelineErrorCode | null;
      readonly errorSlice: string | null;
      readonly assets: readonly AssetRecordOutcome[];
      readonly unityImportOutcome: UnityAssetImportOutcome | null;
      readonly unityPrefabOutcome: UnityPrefabBuildOutcome | null;
    }): Promise<DeterministicAssetTaskResult> => {
      const counts = summarizeCounts(params.assets);
      const safeSummary = redactUnitySecretsFromText(params.summary, knownSecrets);
      const safeErrorSlice =
        params.errorSlice !== null
          ? redactUnitySecretsFromText(params.errorSlice, knownSecrets)
          : null;

      const auditPayload: Readonly<Record<string, unknown>> = {
        taskId: input.taskId,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        featureId: input.featureId,
        specRevisionId: input.specRevisionId,
        specRevision: input.specRevision,
        snapshotHash: input.expectedSnapshotHash,
        status: params.status,
        errorCode: params.errorCode,
        llmTokensUsed: 0,
        llmCallsMade: 0,
        counts,
        assets: params.assets.map((a) => ({
          assetId: a.assetId,
          targetPath: a.targetPath,
          sourceKind: a.sourceKind,
          provider: a.provider,
          provenance: a.provenance,
          declaredLicense: a.declaredLicense,
          licenseState: a.licenseVerification.state,
          rawContentSha256: a.rawContentSha256,
          importContextHash: a.importContextHash,
          cacheDecision: a.cacheDecision,
          providerCost: a.providerCost,
          staged: a.staged,
          imported: a.imported,
          unityGuid: a.unityGuid,
          unityMetaPath: a.unityMetaPath,
          status: a.status,
          errorCode: a.errorCode
        })),
        provenanceReceiptCount: provenanceReceipts.length
      };

      if (this.#deps.auditRecorder !== undefined) {
        try {
          await this.#deps.auditRecorder({
            eventType: "asset_pipeline.executed",
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            specRevisionId: input.specRevisionId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            actor: input.actor,
            payload: auditPayload
          });
        } catch {
          // Do not mask the primary deterministic pipeline outcome if optional audit callback fails.
        }
      }

      return {
        status: params.status,
        llmTokensUsed: 0,
        llmCallsMade: 0,
        projectId: input.projectId,
        featureId: input.featureId,
        specRevisionId: input.specRevisionId,
        specRevision: input.specRevision,
        snapshotHash: input.expectedSnapshotHash,
        taskId: input.taskId,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        summary: safeSummary,
        errorCode: params.errorCode,
        errorSlice: safeErrorSlice,
        assets: params.assets,
        counts,
        unityImportOutcome: params.unityImportOutcome,
        unityPrefabOutcome: params.unityPrefabOutcome,
        provenanceReceipts,
        humanApprovalRequired,
        reviewGateMode,
        recoveryHints,
        auditPayload
      };
    };

    // 1. Pre-flight abort check.
    if (input.abortSignal?.aborted === true) {
      return buildFinalResult({
        status: "BLOCKED",
        summary: "Asset pipeline execution aborted before start (AbortSignal triggered).",
        errorCode: "ASSET_LEASE_LOST",
        errorSlice: null,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    // 2. Enforce exact approved spec revision & persisted ASSET_MANIFEST.json (P1-02).
    const manifestAuth = await this.#deps.manifestAuthorizer.resolveApprovedAssetManifest({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      featureId: input.featureId,
      specRevisionId: input.specRevisionId,
      specRevision: input.specRevision,
      expectedSnapshotHash: input.expectedSnapshotHash
    });

    if (!manifestAuth.approved || manifestAuth.manifest === undefined) {
      return buildFinalResult({
        status: "BLOCKED",
        summary: `Asset pipeline refused: ${manifestAuth.reason}`,
        errorCode: "ASSET_SPEC_NOT_APPROVED",
        errorSlice: null,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    // 3. Validate approved ASSET_MANIFEST.json with authoritative P0-03 validators.
    const manifestValidation = validateAssetManifestDocument(manifestAuth.manifest, {
      requireApprovedSpecRevision: true,
      approvedSpecRevision: input.specRevision,
      ...(this.#config.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: this.#config.allowedScopePrefixes }
        : {}),
      ...(this.#config.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: this.#config.deniedScopePrefixes }
        : {})
    });

    if (!manifestValidation.ok) {
      const diagSummary = manifestValidation.diagnostics
        .slice(0, 6)
        .map((d) => `[${d.code}] ${d.path}: ${d.message}`)
        .join(" | ");
      return buildFinalResult({
        status: "FAIL",
        summary: `Approved ASSET_MANIFEST.json failed P0-03 contract validation: ${diagSummary}`,
        errorCode: "ASSET_MANIFEST_INVALID",
        errorSlice: diagSummary,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    const validatedManifest = manifestValidation.value;
    if (validatedManifest.document.feature_id !== input.featureId) {
      return buildFinalResult({
        status: "BLOCKED",
        summary: `Manifest feature_id "${validatedManifest.document.feature_id}" does not match task feature "${input.featureId}".`,
        errorCode: "ASSET_REVISION_MISMATCH",
        errorSlice: null,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    try {
      detectManifestTargetCollisions(validatedManifest.document.assets);
    } catch (error) {
      const err =
        error instanceof AssetPipelineError
          ? error
          : new AssetPipelineError(
              "ASSET_COLLISION",
              "FAIL",
              error instanceof Error ? error.message : "Manifest collision detected."
            );
      return buildFinalResult({
        status: err.status,
        summary: err.message,
        errorCode: err.code,
        errorSlice: err.message,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    // 4. Validate canonical worktree & Unity project root (reusing P1-03 validator).
    const projectCheck = resolveAndValidateUnityProject({
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath
    });
    if (!projectCheck.ok) {
      return buildFinalResult({
        status: "BLOCKED",
        summary: `Unity project validation failed before asset staging: ${projectCheck.reason}`,
        errorCode: "ASSET_IMPORT_BLOCKED",
        errorSlice: null,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }
    const projectMetadata = projectCheck.metadata;

    // 5. Verify active worktree lease & fencing token BEFORE any filesystem mutation.
    const preLeaseCheck = await this.#deps.leaseAuthorizer.verifyActiveLease({
      slotId: input.slotId,
      worktreePath: projectMetadata.canonicalWorktreeRoot,
      leaseId: input.leaseId,
      holderId: input.holderId,
      fencingToken: input.fencingToken,
      taskId: input.taskId,
      attemptId: input.attemptId,
      phase: "pre_execution"
    });
    if (!preLeaseCheck.valid) {
      return buildFinalResult({
        status: "BLOCKED",
        summary: `Refused asset pipeline execution: ${preLeaseCheck.reason}`,
        errorCode: "ASSET_LEASE_LOST",
        errorSlice: null,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    // 6. Select task-relevant assets deterministically in manifest topological order.
    const assetsById = new Map<string, AssetManifestItem>();
    for (const item of validatedManifest.document.assets) {
      assetsById.set(item.id, item);
    }

    let selectedIds: Set<string>;
    if (input.targetAssetIds !== undefined) {
      if (input.targetAssetIds.length === 0) {
        return buildFinalResult({
          status: "FAIL",
          summary: `Task "${input.taskKey}" specified an empty targetAssetIds subset; omit targetAssetIds to use scope-based selection.`,
          errorCode: "ASSET_MANIFEST_INVALID",
          errorSlice: null,
          assets: [],
          unityImportOutcome: null,
          unityPrefabOutcome: null
        });
      }
      selectedIds = new Set<string>();
      for (const requestedId of input.targetAssetIds) {
        const requestedItem = assetsById.get(requestedId);
        if (requestedItem === undefined) {
          return buildFinalResult({
            status: "FAIL",
            summary: `Task requested unknown asset ID "${requestedId}" not present in approved ASSET_MANIFEST.json (${input.specRevision}).`,
            errorCode: "ASSET_MANIFEST_INVALID",
            errorSlice: null,
            assets: [],
            unityImportOutcome: null,
            unityPrefabOutcome: null
          });
        }
        const requestedRepoRel = toRepoRelativeUnityPath(
          projectMetadata.projectRelativePath,
          requestedItem.target_path
        );
        if (
          !isPathWithinTaskScope(
            requestedRepoRel,
            input.taskScope,
            projectMetadata.projectRelativePath
          )
        ) {
          return buildFinalResult({
            status: "BLOCKED",
            summary: `Task "${input.taskKey}" requested asset ID "${requestedId}" targeting "${requestedRepoRel}", which is outside approved task scope [${input.taskScope.join(", ")}].`,
            errorCode: "ASSET_PATH_OUT_OF_SCOPE",
            errorSlice: null,
            assets: [],
            unityImportOutcome: null,
            unityPrefabOutcome: null
          });
        }
        selectedIds.add(requestedId);
      }
    } else {
      selectedIds = new Set<string>();
      for (const item of validatedManifest.document.assets) {
        const repoRel = toRepoRelativeUnityPath(
          projectMetadata.projectRelativePath,
          item.target_path
        );
        if (isPathWithinTaskScope(repoRel, input.taskScope, projectMetadata.projectRelativePath)) {
          selectedIds.add(item.id);
        }
      }
    }

    const orderedSelectedAssets: AssetManifestItem[] = [];
    for (const id of validatedManifest.topologicalOrder) {
      if (selectedIds.has(id)) {
        const item = assetsById.get(id);
        if (item !== undefined) {
          orderedSelectedAssets.push(item);
        }
      }
    }

    if (orderedSelectedAssets.length === 0 && (input.prefabRequests?.length ?? 0) === 0) {
      return buildFinalResult({
        status: "BLOCKED",
        summary: `No approved manifest assets matched task "${input.taskKey}" scope [${input.taskScope.join(", ")}] and no prefab requests were provided.`,
        errorCode: "ASSET_MANIFEST_INVALID",
        errorSlice: null,
        assets: [],
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    // 7. Verify dependency readiness for every selected asset (must be in current batch or already present in project).
    const resolvedHashesByAssetId = new Map<string, string>();
    for (const asset of orderedSelectedAssets) {
      for (const depId of asset.depends_on) {
        if (selectedIds.has(depId)) {
          continue;
        }
        const depAsset = assetsById.get(depId);
        if (depAsset === undefined) {
          return buildFinalResult({
            status: "FAIL",
            summary: `Asset "${asset.id}" depends on unknown manifest asset "${depId}".`,
            errorCode: "ASSET_DEPENDENCY_MISSING",
            errorSlice: null,
            assets: [],
            unityImportOutcome: null,
            unityPrefabOutcome: null
          });
        }
        const depDisk = inspectRelativePathInCanonicalRoot(
          projectMetadata.canonicalProjectRoot,
          depAsset.target_path
        );
        if (!depDisk.safe || !depDisk.exists || depDisk.leafKind !== "file" || depDisk.canonicalPath === null) {
          return buildFinalResult({
            status: "BLOCKED",
            summary: `Asset "${asset.id}" depends on "${depId}" ("${depAsset.target_path}"), which is neither in this task batch nor present on disk in the Unity project.`,
            errorCode: "ASSET_DEPENDENCY_MISSING",
            errorSlice: null,
            assets: [],
            unityImportOutcome: null,
            unityPrefabOutcome: null
          });
        }
        resolvedHashesByAssetId.set(depId, computeSha256Hex(readFileSync(depDisk.canonicalPath)));
      }
    }

    // 8. Acquire, validate, cache, and stage each asset in topological order.
    const outcomes: AssetRecordOutcome[] = [];
    const stagedAssetPaths: string[] = [];
    const stagedImportSettings: UnityAssetImportSettingSpec[] = [];
    const contextHashByAssetPath = new Map<
      string,
      {
        readonly asset: AssetManifestItem;
        readonly rawContentSha256: string;
        readonly contextHash: string;
        readonly dependencyHashes: Readonly<Record<string, string>>;
      }
    >();

    const allowOverwrite =
      input.allowOverwriteExistingContent ?? this.#config.allowOverwriteExistingContent ?? false;
    const maxAssetBytes = this.#config.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES;
    const unityEditorVersion = projectMetadata.projectVersion.editorVersion;

    let firstFailureErrorCode: AssetPipelineErrorCode | null = null;
    let firstFailureStatus: "BLOCKED" | "FAIL" | null = null;
    let firstFailureMessage: string | null = null;

    for (const asset of orderedSelectedAssets) {
      const repoRelTarget = toRepoRelativeUnityPath(
        projectMetadata.projectRelativePath,
        asset.target_path
      );

      // Fail-fast if an earlier dependency in this batch did not stage cleanly.
      const missingBatchDep = asset.depends_on.find(
        (depId) => !resolvedHashesByAssetId.has(depId)
      );
      if (missingBatchDep !== undefined) {
        const licenseEval = (() => {
          try {
            return evaluateAssetLicenseAndProvenance(asset, this.#config.licensePolicy);
          } catch {
            return {
              state: "declared_unverified" as const,
              declaredLicense: asset.source.license,
              verified: false,
              reviewRequired: true,
              note: "License metadata could not be verified because an upstream dependency failed."
            };
          }
        })();
        outcomes.push({
          assetId: asset.id,
          assetType: asset.type,
          targetPath: asset.target_path,
          repoRelativeTargetPath: repoRelTarget,
          sourceKind: asset.source.kind,
          sourceReference: asset.source.uri ?? null,
          provider: asset.source.provider ?? null,
          provenance: asset.source.provenance,
          declaredLicense: asset.source.license,
          licenseVerification: licenseEval,
          rawContentSha256: null,
          importContextHash: null,
          byteLength: null,
          detectedContentKind: null,
          cacheDecision: "bypassed",
          providerCost: null,
          staged: false,
          stagingAction: "none",
          imported: false,
          unityGuid: null,
          unityMetaPath: null,
          status: "BLOCKED",
          errorCode: "ASSET_DEPENDENCY_MISSING",
          errorMessage: `Skipped "${asset.id}" because dependency "${missingBatchDep}" was not acquired/staged.`,
          acquiredAtUtc: null
        });
        continue;
      }

      let licenseVerification;
      try {
        licenseVerification = evaluateAssetLicenseAndProvenance(asset, this.#config.licensePolicy);
      } catch (error) {
        const err =
          error instanceof AssetPipelineError
            ? error
            : new AssetPipelineError("ASSET_LICENSE_METADATA_MISSING", "FAIL", "Invalid license metadata.");
        if (firstFailureErrorCode === null) {
          firstFailureErrorCode = err.code;
          firstFailureStatus = err.status === "BLOCKED" ? "BLOCKED" : "FAIL";
          firstFailureMessage = err.message;
        }
        outcomes.push({
          assetId: asset.id,
          assetType: asset.type,
          targetPath: asset.target_path,
          repoRelativeTargetPath: repoRelTarget,
          sourceKind: asset.source.kind,
          sourceReference: asset.source.uri ?? null,
          provider: asset.source.provider ?? null,
          provenance: asset.source.provenance,
          declaredLicense: asset.source.license,
          licenseVerification: {
            state: "declared_unverified",
            declaredLicense: asset.source.license,
            verified: false,
            reviewRequired: true,
            note: err.message
          },
          rawContentSha256: null,
          importContextHash: null,
          byteLength: null,
          detectedContentKind: null,
          cacheDecision: "bypassed",
          providerCost: null,
          staged: false,
          stagingAction: "none",
          imported: false,
          unityGuid: null,
          unityMetaPath: null,
          status: err.status,
          errorCode: err.code,
          errorMessage: err.message,
          acquiredAtUtc: null
        });
        continue;
      }

      let acquired: AcquiredRawAsset | undefined;
      let cacheDecision: AssetCacheDecision = this.#cache === undefined ? "bypassed" : "miss";

      try {
        // Check SHA-256 content-addressed cache BEFORE calling remote/provider sources when manifest pins content_hash.
        if (this.#cache !== undefined && asset.content_hash !== undefined) {
          const lookup = this.#cache.getVerifiedBlob(asset.content_hash);
          if (lookup.status === "hit") {
            const validated = validateAssetBytesAndHash({
              asset,
              bytes: lookup.bytes,
              maxAssetBytes
            });
            cacheDecision = "hit";
            acquired = {
              assetId: asset.id,
              bytes: lookup.bytes,
              sha256: validated.sha256,
              byteLength: validated.byteLength,
              detectedContentKind: validated.detectedContentKind,
              sourceKind: asset.source.kind,
              sourceReference: lookup.metadata.sourceReference,
              provider: lookup.metadata.provider,
              providerMetadata: { cacheHit: true },
              providerCost: null,
              acquiredAtUtc: lookup.metadata.storedAtUtc
            };
          } else if (lookup.status === "corrupt") {
            cacheDecision = "corrupt_reacquired";
            recoveryHints.push(lookup.reason);
          }
        }

        let scriptApiAttemptStartedAt: number | null = null;
        let recordedExternalAttempts = 0;
        let preflightUsageRecorded = false;
        const persistExternalApiAttemptTelemetry = async (
          attemptEvent: {
            readonly callIndex: number;
            readonly provider: string;
            readonly executionStatus:
              | "succeeded"
              | "failed_billable"
              | "failed_non_billable"
              | "policy_rejected"
              | "cancelled"
              | "unknown_billing"
              | "blocked";
            readonly estimatedCostUsd: number | null;
            readonly durationMs: number | null;
            readonly providerOperationId: string | null;
          },
          idempotencyKey: string
        ): Promise<void> => {
          if (this.#deps.usageRecorder === undefined) {
            return;
          }
          try {
            await this.#deps.usageRecorder.recordAssetApiUsage({
              projectId: input.projectId,
              featureRecordId: input.featureRecordId,
              specRevisionId: input.specRevisionId,
              taskId: input.taskId,
              attemptId: input.attemptId,
              assetId: asset.id,
              provider: attemptEvent.provider,
              toolName: "asset_pipeline.script_api",
              executionStatus: attemptEvent.executionStatus,
              estimatedCostUsd: attemptEvent.estimatedCostUsd,
              durationMs: attemptEvent.durationMs,
              providerOperationId: attemptEvent.providerOperationId,
              idempotencyKey
            });
          } catch (usageErr) {
            const usageErrMsg =
              usageErr instanceof Error ? usageErr.message : "unknown telemetry persistence error";
            recoveryHints.push(
              `TELEMETRY_RECONCILIATION_REQUIRED: External script_api call #${attemptEvent.callIndex} (${attemptEvent.executionStatus}) for "${asset.id}" (provider=${attemptEvent.provider}, idempotencyKey=${idempotencyKey}, durationMs=${String(attemptEvent.durationMs ?? "unknown")}, estimatedCostUsd=${String(attemptEvent.estimatedCostUsd ?? "unknown")}) failed usage persistence: ${usageErrMsg}. Do NOT re-invoke the billable provider.`
            );
            if (this.#deps.auditRecorder !== undefined) {
              try {
                await this.#deps.auditRecorder({
                  eventType: "asset.telemetry_persistence_failed",
                  projectId: input.projectId,
                  featureRecordId: input.featureRecordId,
                  specRevisionId: input.specRevisionId,
                  taskId: input.taskId,
                  attemptId: input.attemptId,
                  actor: input.actor,
                  payload: {
                    asset_id: asset.id,
                    call_index: attemptEvent.callIndex,
                    provider: attemptEvent.provider,
                    idempotency_key: idempotencyKey,
                    provider_operation_id: attemptEvent.providerOperationId,
                    execution_status: attemptEvent.executionStatus,
                    estimated_cost_usd: attemptEvent.estimatedCostUsd,
                    duration_ms: attemptEvent.durationMs,
                    error: usageErrMsg
                  }
                });
              } catch {
                // Best-effort reconciliation audit; recoveryHints already preserves reconciliation metadata.
              }
            }
          }
        };

        try {
          if (acquired === undefined) {
            scriptApiAttemptStartedAt = Date.now();
            acquired = await this.#sourceResolver.acquireRawAsset({
              projectId: input.projectId,
              featureId: input.featureId,
              specRevisionId: input.specRevisionId,
              specRevision: input.specRevision,
              snapshotHash: input.expectedSnapshotHash,
              canonicalUnityProjectRoot: projectMetadata.canonicalProjectRoot,
              asset,
              ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {}),
              ...(asset.source.kind === "script_api" && this.#deps.usageRecorder !== undefined
                ? {
                    onExternalApiAttempt: async (attemptEvent) => {
                      recordedExternalAttempts += 1;
                      const normalizedOpId = attemptEvent.providerOperationId?.trim() ?? "";
                      const perAttemptIdempotencyKey =
                        normalizedOpId.length > 0
                          ? `asset_api:${input.attemptId}:${asset.id}:call-${attemptEvent.callIndex}:op-${normalizedOpId}`
                          : `asset_api:${input.attemptId}:${asset.id}:call-${attemptEvent.callIndex}`;
                      await persistExternalApiAttemptTelemetry(
                        {
                          callIndex: attemptEvent.callIndex,
                          provider: attemptEvent.provider,
                          executionStatus: attemptEvent.executionStatus,
                          estimatedCostUsd: attemptEvent.estimatedCostUsd,
                          durationMs: attemptEvent.durationMs,
                          providerOperationId: attemptEvent.providerOperationId
                        },
                        perAttemptIdempotencyKey
                      );
                    }
                  }
                : {})
            });

            // Fallback only if a custom source resolver returned script_api without invoking onExternalApiAttempt.
            if (
              asset.source.kind === "script_api" &&
              this.#deps.usageRecorder !== undefined &&
              recordedExternalAttempts === 0
            ) {
              recordedExternalAttempts = 1;
              const measuredDurationMs = Math.max(0, Date.now() - scriptApiAttemptStartedAt);
              const providerName =
                acquired.providerCost?.billedProvider ??
                acquired.provider ??
                asset.source.provider ??
                "script_api";
              const providerOperationId =
                typeof acquired.providerMetadata["operationId"] === "string"
                  ? acquired.providerMetadata["operationId"]
                  : typeof acquired.providerMetadata["requestId"] === "string"
                    ? acquired.providerMetadata["requestId"]
                    : null;
              const fallbackKey =
                providerOperationId !== null && providerOperationId.trim().length > 0
                  ? `asset_api:${input.attemptId}:${asset.id}:call-1:op-${providerOperationId.trim()}`
                  : `asset_api:${input.attemptId}:${asset.id}:call-1`;
              await persistExternalApiAttemptTelemetry(
                {
                  callIndex: 1,
                  provider: providerName,
                  executionStatus: "succeeded",
                  estimatedCostUsd: acquired.providerCost?.reportedUsd ?? null,
                  durationMs: measuredDurationMs,
                  providerOperationId
                },
                fallbackKey
              );
            }

            if (this.#cache !== undefined) {
              await this.#cache.putVerifiedBlob({
                bytes: acquired.bytes,
                metadata: {
                  detectedContentKind: acquired.detectedContentKind,
                  sourceKind: acquired.sourceKind,
                  sourceReference: acquired.sourceReference,
                  provider: acquired.provider,
                  provenance: asset.source.provenance,
                  declaredLicense: asset.source.license
                }
              });
            }
          }

          const dependencyHashes: Record<string, string> = {};
          for (const depId of asset.depends_on) {
            const depHash = resolvedHashesByAssetId.get(depId);
            if (depHash !== undefined) {
              dependencyHashes[depId] = depHash;
            }
          }

          const importContextHash = computeAssetImportContextHash({
            rawContentSha256: acquired.sha256,
            specRevision: input.specRevision,
            targetPath: asset.target_path,
            importConfig: asset.import_config,
            unityEditorVersion,
            dependencyHashes,
            ...(asset.generation_params !== undefined
              ? { generationParams: asset.generation_params }
              : {})
          });

          const staged = stageRawAssetIntoUnityProject({
            projectMetadata,
            assetId: asset.id,
            targetPath: asset.target_path,
            bytes: acquired.bytes,
            expectedSha256: acquired.sha256,
            taskScope: input.taskScope,
            allowOverwriteExistingContent: allowOverwrite
          });

          resolvedHashesByAssetId.set(asset.id, acquired.sha256);
          stagedAssetPaths.push(staged.unityAssetPath);
          stagedImportSettings.push(mapImportConfigToUnitySetting(asset));
          contextHashByAssetPath.set(staged.unityAssetPath.toLowerCase(), {
            asset,
            rawContentSha256: acquired.sha256,
            contextHash: importContextHash,
            dependencyHashes
          });

          outcomes.push({
            assetId: asset.id,
            assetType: asset.type,
            targetPath: asset.target_path,
            repoRelativeTargetPath: staged.repoRelativePath,
            sourceKind: acquired.sourceKind,
            sourceReference: acquired.sourceReference,
            provider: acquired.provider,
            provenance: asset.source.provenance,
            declaredLicense: asset.source.license,
            licenseVerification,
            rawContentSha256: acquired.sha256,
            importContextHash,
            byteLength: acquired.byteLength,
            detectedContentKind: acquired.detectedContentKind,
            cacheDecision,
            providerCost: acquired.providerCost,
            staged: true,
            stagingAction:
              asset.source.kind === "reuse_existing" && staged.action === "unchanged_identical"
                ? "reused_in_place"
                : staged.action,
            imported: false,
            unityGuid: null,
            unityMetaPath: null,
            status: "NOT_VERIFIED",
            errorCode: null,
            errorMessage: null,
            acquiredAtUtc: acquired.acquiredAtUtc
          });
        } catch (innerError) {
          // Record pre-call policy/configuration/abort blocks ONCE only when zero external
          // provider/HTTP attempts were dispatched and no raw asset was acquired (so post-call
          // local cache/staging errors never fabricate a duplicate API usage record — V2R-005).
          if (
            asset.source.kind === "script_api" &&
            cacheDecision !== "hit" &&
            recordedExternalAttempts === 0 &&
            !preflightUsageRecorded &&
            acquired === undefined &&
            this.#deps.usageRecorder !== undefined
          ) {
            const innerErr =
              innerError instanceof AssetPipelineError
                ? innerError
                : new AssetPipelineError(
                    "ASSET_STAGING_FAILED",
                    "FAIL",
                    innerError instanceof Error ? innerError.message : "Asset processing error.",
                    { details: { assetId: asset.id, targetPath: asset.target_path } }
                  );
            const measuredDurationMs =
              scriptApiAttemptStartedAt !== null
                ? Math.max(0, Date.now() - scriptApiAttemptStartedAt)
                : null;
            const isCancelled = Boolean(input.abortSignal?.aborted);
            const executionStatus = isCancelled
              ? "cancelled"
              : innerErr.code === "ASSET_PROVIDER_UNAVAILABLE" && innerErr.status === "BLOCKED"
                ? "blocked"
                : innerErr.code === "ASSET_SSRF_BLOCKED" ||
                    innerErr.code === "ASSET_LICENSE_METADATA_MISSING" ||
                    innerErr.code === "ASSET_PATH_OUT_OF_SCOPE" ||
                    innerErr.code === "ASSET_SPEC_NOT_APPROVED" ||
                    innerErr.code === "ASSET_LEASE_LOST" ||
                    innerErr.code === "ASSET_MANIFEST_INVALID" ||
                    innerErr.code === "ASSET_CONFIG_INVALID"
                  ? "policy_rejected"
                  : innerErr.status === "BLOCKED"
                    ? "failed_non_billable"
                    : "unknown_billing";
            preflightUsageRecorded = true;
            await persistExternalApiAttemptTelemetry(
              {
                callIndex: 0,
                provider: asset.source.provider ?? "script_api",
                executionStatus,
                estimatedCostUsd: null,
                durationMs: measuredDurationMs,
                providerOperationId: null
              },
              `asset_api:${input.attemptId}:${asset.id}:preflight`
            );
          }
          throw innerError;
        }
      } catch (error) {
        const err =
          error instanceof AssetPipelineError
            ? error
            : new AssetPipelineError(
                "ASSET_STAGING_FAILED",
                "FAIL",
                error instanceof Error ? error.message : "Asset processing error.",
                { details: { assetId: asset.id, targetPath: asset.target_path } }
              );

        if (firstFailureErrorCode === null) {
          firstFailureErrorCode = err.code;
          firstFailureStatus = err.status === "BLOCKED" ? "BLOCKED" : "FAIL";
          firstFailureMessage = err.message;
        }

        outcomes.push({
          assetId: asset.id,
          assetType: asset.type,
          targetPath: asset.target_path,
          repoRelativeTargetPath: repoRelTarget,
          sourceKind: asset.source.kind,
          sourceReference: acquired?.sourceReference ?? asset.source.uri ?? null,
          provider: acquired?.provider ?? asset.source.provider ?? null,
          provenance: asset.source.provenance,
          declaredLicense: asset.source.license,
          licenseVerification,
          rawContentSha256: acquired?.sha256 ?? null,
          importContextHash: null,
          byteLength: acquired?.byteLength ?? null,
          detectedContentKind: acquired?.detectedContentKind ?? null,
          cacheDecision,
          providerCost: acquired?.providerCost ?? null,
          staged: false,
          stagingAction: "none",
          imported: false,
          unityGuid: null,
          unityMetaPath: null,
          status: err.status,
          errorCode: err.code,
          errorMessage: err.message,
          acquiredAtUtc: acquired?.acquiredAtUtc ?? null
        });
      }
    }

    // Never invoke Unity import or report PASS when required assets failed or were blocked during acquisition/staging.
    if (firstFailureErrorCode !== null) {
      if (stagedAssetPaths.length > 0) {
        recoveryHints.push(
          `${stagedAssetPaths.length} valid raw asset(s) were staged safely and preserved; resolve blocked/failed asset(s) and re-run to import.`
        );
      }
      return buildFinalResult({
        status: firstFailureStatus ?? "FAIL",
        summary: `Asset pipeline halted before Unity import: ${firstFailureMessage ?? firstFailureErrorCode}`,
        errorCode: firstFailureErrorCode,
        errorSlice: firstFailureMessage,
        assets: outcomes,
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    // 9. Re-verify active worktree lease before launching Unity Editor import (P1-03).
    const preUnityLeaseCheck = await this.#deps.leaseAuthorizer.verifyActiveLease({
      slotId: input.slotId,
      worktreePath: projectMetadata.canonicalWorktreeRoot,
      leaseId: input.leaseId,
      holderId: input.holderId,
      fencingToken: input.fencingToken,
      taskId: input.taskId,
      attemptId: input.attemptId,
      phase: "pre_execution"
    });
    if (!preUnityLeaseCheck.valid) {
      return buildFinalResult({
        status: "BLOCKED",
        summary: `Lease fencing verification failed before Unity import: ${preUnityLeaseCheck.reason}`,
        errorCode: "ASSET_LEASE_LOST",
        errorSlice: null,
        assets: outcomes,
        unityImportOutcome: null,
        unityPrefabOutcome: null
      });
    }

    let unityImportOutcome: UnityAssetImportOutcome | null = null;
    const finalizedOutcomes: AssetRecordOutcome[] = [];

    if (stagedAssetPaths.length > 0) {
      unityImportOutcome = await this.#deps.unityImportPort.importExistingAssets({
        worktreePath: input.worktreePath,
        ...(input.unityProjectPath !== undefined
          ? { unityProjectPath: input.unityProjectPath }
          : {}),
        assetPaths: stagedAssetPaths,
        importSettings: stagedImportSettings,
        forceUpdate: true,
        saveAssets: true,
        taskScope: input.taskScope,
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        specRevision: input.specRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        taskId: input.taskId,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        slotId: input.slotId,
        leaseId: input.leaseId,
        holderId: input.holderId,
        fencingToken: input.fencingToken,
        actor: input.actor,
        ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {})
      });

      if (unityImportOutcome.status !== "PASS") {
        const mappedCode = mapUnityStatusToErrorCode(unityImportOutcome.status, "import");
        for (const outcome of outcomes) {
          finalizedOutcomes.push({
            ...outcome,
            imported: false,
            status: unityImportOutcome.status,
            errorCode: mappedCode,
            errorMessage: unityImportOutcome.summary
          });
        }
        recoveryHints.push(
          "Staged raw assets were preserved on disk; resolve the Unity Editor environment or import failure and re-run."
        );
        return buildFinalResult({
          status: unityImportOutcome.status,
          summary: `Unity asset import did not pass (${unityImportOutcome.status}): ${unityImportOutcome.summary}`,
          errorCode: mappedCode,
          errorSlice: unityImportOutcome.errorSlice,
          assets: finalizedOutcomes,
          unityImportOutcome,
          unityPrefabOutcome: null
        });
      }

      if (unityImportOutcome.provenanceReceipt !== null) {
        provenanceReceipts.push(unityImportOutcome.provenanceReceipt);
      }

      const importedByPath = new Map(
        unityImportOutcome.importedAssets.map((artifact) => [
          artifact.path.replaceAll("\\", "/").toLowerCase(),
          artifact
        ])
      );

      let missingUnityVerification = false;
      for (const outcome of outcomes) {
        const key = outcome.targetPath.replaceAll("\\", "/").toLowerCase();
        const artifact = importedByPath.get(key);
        if (artifact === undefined || artifact.assetGuid.trim().length === 0) {
          missingUnityVerification = true;
          finalizedOutcomes.push({
            ...outcome,
            imported: false,
            status: "FAIL",
            errorCode: "ASSET_UNITY_IMPORT_FAILED",
            errorMessage: `Unity import exited 0 but did not report verified output & GUID for "${outcome.targetPath}".`
          });
          continue;
        }

        finalizedOutcomes.push({
          ...outcome,
          imported: true,
          unityGuid: artifact.assetGuid,
          unityMetaPath: artifact.metaPath,
          status: "PASS",
          errorCode: null,
          errorMessage: null
        });

        // Persist derived import-context record ONLY after verified Unity import PASS.
        const ctxEntry = contextHashByAssetPath.get(key);
        if (this.#cache !== undefined && ctxEntry !== undefined) {
          await this.#cache.recordImportContext({
            schemaVersion: "1.0",
            contextHash: ctxEntry.contextHash,
            rawContentSha256: ctxEntry.rawContentSha256,
            specRevision: input.specRevision,
            targetPath: ctxEntry.asset.target_path,
            unityEditorVersion,
            importConfig: ctxEntry.asset.import_config,
            dependencyHashes: ctxEntry.dependencyHashes,
            unityGuid: artifact.assetGuid,
            unityMetaPath: artifact.metaPath,
            importedAtUtc: new Date().toISOString()
          });
        }
      }

      if (missingUnityVerification) {
        return buildFinalResult({
          status: "FAIL",
          summary:
            "Unity reported exit 0, but one or more staged assets lacked a verified output artifact and GUID.",
          errorCode: "ASSET_UNITY_IMPORT_FAILED",
          errorSlice: unityImportOutcome.errorSlice,
          assets: finalizedOutcomes,
          unityImportOutcome,
          unityPrefabOutcome: null
        });
      }
    } else {
      finalizedOutcomes.push(...outcomes);
    }

    // 10. Delegate explicitly requested prefabs to Unity Editor (`FactoryBuilder.BuildPrefabs`).
    let unityPrefabOutcome: UnityPrefabBuildOutcome | null = null;
    if (input.prefabRequests !== undefined && input.prefabRequests.length > 0) {
      if (this.#deps.unityPrefabPort === undefined) {
        return buildFinalResult({
          status: "BLOCKED",
          summary:
            "Task requested prefab generation, but no UnityPrefabBuildPort (`UnityCliAdapter.createPrefabBuildPort()`) is configured.",
          errorCode: "ASSET_IMPORT_BLOCKED",
          errorSlice: null,
          assets: finalizedOutcomes,
          unityImportOutcome,
          unityPrefabOutcome: null
        });
      }

      unityPrefabOutcome = await this.#deps.unityPrefabPort.buildPrefabs({
        worktreePath: input.worktreePath,
        ...(input.unityProjectPath !== undefined
          ? { unityProjectPath: input.unityProjectPath }
          : {}),
        prefabs: input.prefabRequests,
        taskScope: input.taskScope,
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        specRevision: input.specRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        taskId: input.taskId,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        slotId: input.slotId,
        leaseId: input.leaseId,
        holderId: input.holderId,
        fencingToken: input.fencingToken,
        actor: input.actor,
        ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {})
      });

      if (unityPrefabOutcome.status !== "PASS") {
        const mappedCode = mapUnityStatusToErrorCode(unityPrefabOutcome.status, "prefab");
        return buildFinalResult({
          status: unityPrefabOutcome.status,
          summary: `Unity prefab generation did not pass (${unityPrefabOutcome.status}): ${unityPrefabOutcome.summary}`,
          errorCode: mappedCode,
          errorSlice: unityPrefabOutcome.errorSlice,
          assets: finalizedOutcomes,
          unityImportOutcome,
          unityPrefabOutcome
        });
      }

      if (unityPrefabOutcome.provenanceReceipt !== null) {
        provenanceReceipts.push(unityPrefabOutcome.provenanceReceipt);
      }
    }

    return buildFinalResult({
      status: "PASS",
      summary: `Zero-LLM asset pipeline completed: imported ${finalizedOutcomes.length} asset(s)${unityPrefabOutcome !== null ? ` and built ${unityPrefabOutcome.builtPrefabs.length} prefab(s)` : ""} via Unity Editor APIs (0 LLM tokens).`,
      errorCode: null,
      errorSlice: null,
      assets: finalizedOutcomes,
      unityImportOutcome,
      unityPrefabOutcome
    });
  }
}
