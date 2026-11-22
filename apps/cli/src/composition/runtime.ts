import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import type {
  BuildSceneJobInput,
  UnityAndroidOutputFormat,
  UnitySceneObjectSpec
} from "@game-factory/contracts";
import {
  AndroidReleaseSigner,
  BudgetRetryCoordinator,
  DagScheduler,
  DEFAULT_SLOT_RESOURCE_TYPE,
  EnvSecretStore,
  FixedWorktreeManager,
  formatScopedSlotLeaseKey,
  GuardedCommitPolicy,
  LocalContentAddressedArtifactStore,
  resolveAndLoadGuardrailPolicy,
  resolveUnityProjectRelativePath,
  ResourceLeaseManager,
  RuleBasedTaskDispatcher,
  ScopedContextIndexer,
  ScopeDiffGuardrails,
  SecretStoreRegistry,
  SpecRevisionGovernanceService,
  StatelessTaskPacketBuilder,
  StaticCheckRunner,
  TrustedUnityProvenanceAuthority,
  WorkflowEngine,
  type AssetPipelineDispatchPort,
  type CiBuildDispatchPort,
  type DispatchedHandlerOutcome,
  type DispatchPortContext,
  type FactoryConfig,
  type FactoryRepositories,
  type GuardrailPolicyConfig,
  type LeaseClaimToken,
  type LeaseHeartbeatHandle,
  type PostgresDatabase,
  type ProjectRecord,
  type StaticCheckStatus,
  type TrustedUnityOperationReceipt
} from "@game-factory/core";
import {
  ZeroLlmAssetPipeline,
  type ApprovedAssetManifestAuthorizer,
  type AssetPipelineConfig,
  type AssetUsageRecorder
} from "@game-factory/integration-assets";
import {
  AndroidBuildPipeline,
  createUnityEngineAdapterBoundary,
  IosBuildPipeline,
  UnityCliAdapter,
  type AndroidBuildMetadataPort,
  type IosBuildMetadataPort,
  type UnityApprovedSpecAuthorizer,
  type UnityLeaseAuthorizer
} from "@game-factory/integration-unity";
import {
  AntigravitySmallLocalExecutor,
  CodexCoreComplexExecutor,
  createCodeSceneWorkerDispatchPorts,
  createPostgresFeatureSpecGenerator,
  StatelessCodeSceneWorker,
  type AntigravityBridgeStdioConfig,
  type AuthorizedUnityBuilderStep,
  type FeatureSpecGenerator,
  type FeatureSpecLlmClient
} from "@game-factory/worker";
import { parseBridgeCommandLine } from "../doctor.js";
import { HttpFeatureSpecLlmClient } from "./spec-client.js";

export interface CreateProductionRuntimeOptions {
  readonly config: FactoryConfig;
  readonly db: PostgresDatabase;
  readonly repos: FactoryRepositories;
  readonly project: ProjectRecord;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly secretStores?: SecretStoreRegistry;
  readonly guardrailPolicyPath?: string;
  readonly commitChanges?: boolean;
  readonly dryRun?: boolean;
  readonly androidOutputFormat?: UnityAndroidOutputFormat;
  readonly sceneBuildJobPath?: string;
  readonly specLlmClient?: FeatureSpecLlmClient;
}

export interface ProductionFactoryRuntime {
  readonly config: FactoryConfig;
  readonly project: ProjectRecord;
  readonly unityProjectRelativePath: string;
  readonly guardrailPolicy: GuardrailPolicyConfig;
  readonly guardrailPolicySource: "explicit" | "env" | "discovered" | "default";
  readonly guardrailPolicyResolvedPath: string | null;
  readonly secretStores: SecretStoreRegistry;
  readonly workflow: WorkflowEngine;
  readonly governance: SpecRevisionGovernanceService;
  readonly leaseManager: ResourceLeaseManager;
  readonly scheduler: DagScheduler;
  readonly worktreeManager: FixedWorktreeManager | null;
  readonly provenanceAuthority: TrustedUnityProvenanceAuthority;
  readonly guardrails: ScopeDiffGuardrails;
  readonly commitPolicy: GuardedCommitPolicy | null;
  readonly unityAdapter: UnityCliAdapter;
  readonly engineAdapterBoundary: ReturnType<typeof createUnityEngineAdapterBoundary>;
  readonly staticCheckRunner: StaticCheckRunner;
  readonly artifactStore: LocalContentAddressedArtifactStore | null;
  readonly androidBuildPipeline: AndroidBuildPipeline;
  readonly iosBuildPipeline: IosBuildPipeline;
  readonly assetPipeline: ZeroLlmAssetPipeline;
  readonly specGenerator: FeatureSpecGenerator;
  readonly codexExecutor: CodexCoreComplexExecutor;
  readonly antigravityExecutor: AntigravitySmallLocalExecutor;
  readonly statelessWorker: StatelessCodeSceneWorker | null;
  readonly dispatcher: RuleBasedTaskDispatcher;
  readonly releaseSigner: AndroidReleaseSigner;
}

function buildAntigravityStdioConfig(
  config: FactoryConfig,
  env: Readonly<Record<string, string | undefined>>
): AntigravityBridgeStdioConfig | undefined {
  const agy = config.providers.antigravity;
  if (agy.bridgeTransport !== undefined && agy.bridgeTransport !== "stdio") {
    return undefined;
  }

  let executable: string | undefined;
  let args: readonly string[] = [];

  if (agy.bridgeCommand !== undefined && agy.bridgeArgs !== undefined) {
    executable = agy.bridgeCommand;
    args = agy.bridgeArgs;
  } else {
    const rawCmd =
      agy.bridgeCommand ??
      env["FACTORY_ANTIGRAVITY_BRIDGE_COMMAND"] ??
      env["FACTORY_ANTIGRAVITY_BRIDGE_CMD"];
    if (rawCmd !== undefined && rawCmd.trim().length > 0) {
      const parsed = parseBridgeCommandLine(rawCmd);
      if (parsed.ok) {
        executable = parsed.executable;
        args = parsed.args;
      }
    }
  }

  if (executable === undefined || executable.trim().length === 0) {
    return undefined;
  }

  return {
    executable,
    args,
    ...(agy.bridgeRoot !== undefined ? { bridgeRoot: agy.bridgeRoot } : {}),
    ...(agy.modelPriority !== undefined && agy.modelPriority.length > 0
      ? { modelPriority: agy.modelPriority }
      : {}),
    ...(agy.modelCooldownSeconds !== undefined
      ? { modelCooldownSeconds: agy.modelCooldownSeconds }
      : {}),
    ...(agy.modelMaxRetries !== undefined ? { modelMaxRetries: agy.modelMaxRetries } : {}),
    ...(agy.agyBinary !== undefined ? { agyBinary: agy.agyBinary } : {}),
    baseEnv: env
  };
}

function parseSceneBuildJobFile(filePath: string): BuildSceneJobInput {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`Scene build job file not found: "${resolved}".`);
  }
  const raw = JSON.parse(readFileSync(resolved, "utf8")) as Record<string, unknown>;
  const buildScene =
    typeof raw["buildScene"] === "object" && raw["buildScene"] !== null
      ? (raw["buildScene"] as Record<string, unknown>)
      : raw;

  const scenePath = typeof buildScene["scenePath"] === "string" ? buildScene["scenePath"] : "";
  const allowOverwrite = buildScene["allowOverwrite"] === true;
  const setupRaw = typeof buildScene["setup"] === "string" ? buildScene["setup"] : "empty";
  const setup =
    setupRaw === "default_camera_and_light" ? "default_camera_and_light" : "empty";

  if (Array.isArray(buildScene["objects"])) {
    return {
      scenePath,
      allowOverwrite,
      setup,
      objects: buildScene["objects"] as readonly UnitySceneObjectSpec[]
    };
  }

  // Reconstruct hierarchical UnitySceneObjectSpec[] from flat FactoryBuilderJobDescriptor `nodes[]`.
  const rawNodes = Array.isArray(buildScene["nodes"])
    ? (buildScene["nodes"] as Record<string, unknown>[])
    : [];

  const childIndicesByParent = new Map<number, number[]>();
  const rootIndices: number[] = [];
  for (let i = 0; i < rawNodes.length; i += 1) {
    const parentIndex =
      typeof rawNodes[i]?.["parentIndex"] === "number" ? (rawNodes[i]!["parentIndex"] as number) : -1;
    if (parentIndex >= 0 && parentIndex < rawNodes.length) {
      const list = childIndicesByParent.get(parentIndex) ?? [];
      list.push(i);
      childIndicesByParent.set(parentIndex, list);
    } else {
      rootIndices.push(i);
    }
  }

  const buildSpec = (index: number): UnitySceneObjectSpec => {
    const n = rawNodes[index]!;
    const transform: Record<string, unknown> = {};
    if (n["hasPosition"] === true && typeof n["position"] === "object" && n["position"] !== null) {
      transform["position"] = n["position"];
    }
    if (
      n["hasRotationEuler"] === true &&
      typeof n["rotationEuler"] === "object" &&
      n["rotationEuler"] !== null
    ) {
      transform["rotationEuler"] = n["rotationEuler"];
    }
    if (n["hasScale"] === true && typeof n["scale"] === "object" && n["scale"] !== null) {
      transform["scale"] = n["scale"];
    }

    const childIndices = childIndicesByParent.get(index) ?? [];
    const children = childIndices.map(buildSpec);

    return {
      name: String(n["name"] ?? ""),
      active: typeof n["active"] === "boolean" ? n["active"] : true,
      ...(typeof n["tag"] === "string" && n["tag"].trim().length > 0 ? { tag: n["tag"] } : {}),
      ...(typeof n["primitiveType"] === "string" && n["primitiveType"].trim().length > 0
        ? { primitiveType: n["primitiveType"] as NonNullable<UnitySceneObjectSpec["primitiveType"]> }
        : {}),
      ...(Object.keys(transform).length > 0
        ? { transform: transform as NonNullable<UnitySceneObjectSpec["transform"]> }
        : {}),
      ...(Array.isArray(n["components"])
        ? { components: n["components"] as NonNullable<UnitySceneObjectSpec["components"]> }
        : {}),
      ...(Array.isArray(n["scriptComponents"])
        ? {
            scriptComponents: n["scriptComponents"] as NonNullable<
              UnitySceneObjectSpec["scriptComponents"]
            >
          }
        : {}),
      ...(children.length > 0 ? { children } : {})
    };
  };

  return {
    scenePath,
    allowOverwrite,
    setup,
    objects: rootIndices.map(buildSpec)
  };
}

function isTrustedUnityReceipt(value: unknown): value is TrustedUnityOperationReceipt {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>)["receiptId"] === "string" &&
    typeof (value as Record<string, unknown>)["signatureHex"] === "string"
  );
}

/**
 * Production Composition Root (FCR-001):
 * Connects Control Plane (@game-factory/core), Unity CLI Adapter & Android/iOS Builders
 * (@game-factory/integration-unity), Zero-LLM Asset Pipeline (@game-factory/integration-assets),
 * Spec Generator & Stateless Workers (@game-factory/worker), Rule-Based Dispatcher, Telemetry,
 * Artifact Store, and Approval-Gated Release Signer with zero mock/stub bypasses.
 */
export function createProductionFactoryRuntime(
  options: CreateProductionRuntimeOptions
): ProductionFactoryRuntime {
  const { config, db, repos, project } = options;
  const env = options.env ?? process.env;
  const secretStores = options.secretStores ?? new SecretStoreRegistry([new EnvSecretStore(env)]);

  let unityProjectRelativePath = "";
  try {
    unityProjectRelativePath = resolveUnityProjectRelativePath(
      project.repoRoot,
      project.unityProjectPath
    );
  } catch {
    unityProjectRelativePath = "";
  }

  const resolvedGuardrails = resolveAndLoadGuardrailPolicy({
    ...(options.guardrailPolicyPath !== undefined
      ? { explicitPath: options.guardrailPolicyPath }
      : {}),
    searchRoots: [project.repoRoot, process.cwd()],
    env
  });

  const workflow = new WorkflowEngine(db, repos);
  const governance = new SpecRevisionGovernanceService(db, repos);
  const leaseManager = new ResourceLeaseManager(db, repos);

  const globalMaxConcurrency = config.multiProject.globalMaxConcurrency;
  const effectiveMaxConcurrency = Math.min(config.paths.mvpConcurrency, globalMaxConcurrency);
  const scheduler = new DagScheduler(db, repos, workflow, {
    maxConcurrency: effectiveMaxConcurrency,
    globalMaxConcurrency,
    slotResourceType: DEFAULT_SLOT_RESOURCE_TYPE
  });

  const provenanceAuthority = new TrustedUnityProvenanceAuthority();
  const guardrails = new ScopeDiffGuardrails({
    policy: resolvedGuardrails.policy,
    unityAuthority: provenanceAuthority,
    repos
  });

  // Shared Control-Plane authorization bridges for Unity, Assets, and Workers
  const unitySpecAuthorizer: UnityApprovedSpecAuthorizer = {
    async verifyApprovedSpecRevision(input) {
      try {
        await workflow.assertSpecRevisionApproved(
          input.specRevisionId,
          input.specRevision,
          input.expectedSnapshotHash,
          undefined,
          {
            expectedProjectId: input.projectId,
            expectedFeatureRecordId: input.featureRecordId
          }
        );
        return { approved: true, reason: "Spec revision verified as human-approved and active." };
      } catch (error) {
        return {
          approved: false,
          reason: error instanceof Error ? error.message : "Spec revision is not approved."
        };
      }
    }
  };

  const unityLeaseAuthorizer: UnityLeaseAuthorizer = {
    async verifyActiveLease(input) {
      try {
        const lease = await repos.telemetryLeases.verifyActiveLease({
          leaseId: input.leaseId,
          holderId: input.holderId,
          fencingToken: input.fencingToken,
          taskId: input.taskId,
          attemptId: input.attemptId
        });
        if (lease === undefined) {
          return {
            valid: false,
            reason: `Lease "${input.leaseId}" failed active ownership/fencing/TTL check (${input.phase}).`
          };
        }
        return { valid: true, reason: "Active lease fencing token verified." };
      } catch (error) {
        return {
          valid: false,
          reason: error instanceof Error ? error.message : "Lease verification error."
        };
      }
    }
  };

  const workerLeaseVerifier = {
    async verifyActiveLease(input: {
      readonly claim: LeaseClaimToken;
      readonly worktreePath: string;
      readonly phase: "pre_execution" | "post_execution";
    }) {
      try {
        await leaseManager.assertLeaseFencingValid(input.claim);
        return { valid: true, reason: `Active lease fencing verified (${input.phase}).` };
      } catch (error) {
        return {
          valid: false,
          reason: error instanceof Error ? error.message : "Lease fencing verification failed."
        };
      }
    }
  };

  const unityAdapter = new UnityCliAdapter(
    {
      ...(config.unity.executablePath !== undefined
        ? { unityExecutablePath: config.unity.executablePath }
        : {}),
      ...(config.unity.editorVersion !== undefined
        ? { expectedEditorVersion: config.unity.editorVersion }
        : {}),
      ...(config.unity.logDirectory !== undefined ? { logDirectory: config.unity.logDirectory } : {}),
      ...(config.unity.batchmodeTimeoutMs !== undefined
        ? { batchmodeTimeoutMs: config.unity.batchmodeTimeoutMs }
        : {}),
      ...(config.budgets.errorSliceMaxBytes !== undefined
        ? { errorSliceMaxBytes: config.budgets.errorSliceMaxBytes }
        : {}),
      env
    },
    {
      leaseAuthorizer: unityLeaseAuthorizer,
      specAuthorizer: unitySpecAuthorizer,
      provenanceRecorder: provenanceAuthority
    }
  );

  const engineAdapterBoundary = createUnityEngineAdapterBoundary(unityAdapter);

  const staticCheckRunner = new StaticCheckRunner({
    guardrails,
    unityHook: unityAdapter.createStaticCheckCompileHook()
  });

  const artifactStore =
    config.paths.artifactsRoot !== undefined && config.paths.artifactsRoot.trim().length > 0
      ? new LocalContentAddressedArtifactStore(resolve(config.paths.artifactsRoot))
      : null;

  const androidMetadataPort: AndroidBuildMetadataPort = {
    async recordInternalAndroidBuild(record) {
      const persistedBuild = await repos.artifactsRelease.recordBuild({
        projectId: record.projectId,
        featureRecordId: record.featureRecordId,
        specRevisionId: record.specRevisionId,
        specRevision: record.specRevision,
        snapshotHash: record.snapshotHash,
        taskId: record.taskId,
        attemptId: record.attemptId,
        gitCommitSha: null,
        buildTarget: "android",
        outputFormat: record.outputFormat,
        unityVersion: record.unityEditorVersion,
        buildConfiguration: record.developmentBuild ? "development" : "release_unsigned",
        buildStatus: record.status,
        signingStatus: record.signingStatus,
        summary: record.summary,
        errorSlice: record.errorSlice,
        durationMs: record.durationMs,
        createdBy: "factory-cli-android-pipeline"
      });

      if (record.status === "PASS" && record.artifact !== null) {
        const feature = await repos.projects.getFeatureById(record.featureRecordId);
        const featureSlug = feature?.featureId ?? record.featureRecordId;
        let storageBackend: "local_fs" | "object_storage" = "local_fs";
        let storageRef = record.artifact.filePath;
        let fileName = record.artifact.fileName;
        let byteLength = record.artifact.byteLength;
        let sha256 = record.artifact.sha256;

        if (artifactStore !== null) {
          const stored = await artifactStore.storeArtifactFile({
            projectKey: project.projectKey,
            featureId: featureSlug,
            artifactType: record.artifact.format,
            sourceFilePath: record.artifact.filePath,
            preferredFileName: record.artifact.fileName,
            expectedSha256: record.artifact.sha256
          });
          storageBackend = stored.storageBackend;
          storageRef = stored.storageRef;
          fileName = stored.fileName;
          byteLength = stored.byteLength;
          sha256 = stored.sha256;
        }

        await repos.artifactsRelease.registerProductArtifact({
          projectId: record.projectId,
          featureRecordId: record.featureRecordId,
          specRevisionId: record.specRevisionId,
          specRevision: record.specRevision,
          snapshotHash: record.snapshotHash,
          taskId: record.taskId,
          attemptId: record.attemptId,
          buildRecordId: persistedBuild.id,
          gitCommitSha: null,
          artifactType: record.artifact.format,
          storageBackend,
          storageRef,
          fileName,
          byteLength,
          sha256,
          buildTarget: "android",
          unityVersion: record.unityEditorVersion,
          buildConfiguration: record.developmentBuild ? "development" : "release_unsigned",
          signingStatus: record.signingStatus,
          metadata: {
            sourcePath: record.artifact.filePath,
            modifiedAtUtc: record.artifact.modifiedAtUtc
          },
          createdBy: "factory-cli-android-pipeline"
        });
      }
    }
  };

  const iosMetadataPort: IosBuildMetadataPort = {
    async recordIosBuild(record) {
      const outputFormat = record.ipaArtifact !== null ? "ipa" : "xcode_project";
      const unityVersion = record.unityExportOperation?.builderResult?.unityVersion ?? null;
      const persistedBuild = await repos.artifactsRelease.recordBuild({
        projectId: record.projectId,
        featureRecordId: record.featureRecordId,
        specRevisionId: record.specRevisionId,
        specRevision: record.specRevision,
        snapshotHash: record.snapshotHash,
        taskId: record.taskId,
        attemptId: record.attemptId,
        gitCommitSha: null,
        buildTarget: "ios",
        outputFormat,
        unityVersion,
        buildConfiguration: "development",
        buildStatus: record.status,
        signingStatus: record.signingStatus,
        summary: record.summary,
        errorSlice: null,
        durationMs: record.durationMs,
        createdBy: "factory-cli-ios-pipeline"
      });

      if (record.status === "PASS" && record.ipaArtifact !== null) {
        const feature = await repos.projects.getFeatureById(record.featureRecordId);
        const featureSlug = feature?.featureId ?? record.featureRecordId;
        let storageBackend: "local_fs" | "object_storage" = "local_fs";
        let storageRef = record.ipaArtifact.filePath;
        let fileName = record.ipaArtifact.fileName;
        let byteLength = record.ipaArtifact.byteLength;
        let sha256 = record.ipaArtifact.sha256;

        if (artifactStore !== null) {
          const stored = await artifactStore.storeArtifactFile({
            projectKey: project.projectKey,
            featureId: featureSlug,
            artifactType: "ipa",
            sourceFilePath: record.ipaArtifact.filePath,
            preferredFileName: record.ipaArtifact.fileName,
            expectedSha256: record.ipaArtifact.sha256
          });
          storageBackend = stored.storageBackend;
          storageRef = stored.storageRef;
          fileName = stored.fileName;
          byteLength = stored.byteLength;
          sha256 = stored.sha256;
        }

        await repos.artifactsRelease.registerProductArtifact({
          projectId: record.projectId,
          featureRecordId: record.featureRecordId,
          specRevisionId: record.specRevisionId,
          specRevision: record.specRevision,
          snapshotHash: record.snapshotHash,
          taskId: record.taskId,
          attemptId: record.attemptId,
          buildRecordId: persistedBuild.id,
          gitCommitSha: null,
          artifactType: "ipa",
          storageBackend,
          storageRef,
          fileName,
          byteLength,
          sha256,
          buildTarget: "ios",
          unityVersion,
          buildConfiguration: "release",
          signingStatus: record.signingStatus,
          metadata: {
            sourcePath: record.ipaArtifact.filePath,
            archivePath: record.archivePath
          },
          createdBy: "factory-cli-ios-pipeline"
        });
      }
    }
  };

  const androidBuildPipeline = new AndroidBuildPipeline({ unityAdapter });
  const iosBuildPipeline = new IosBuildPipeline({ unityAdapter });

  // Asset Pipeline wiring (FCT-P1-04 + FCR-009)
  const manifestAuthorizer: ApprovedAssetManifestAuthorizer = {
    async resolveApprovedAssetManifest(request) {
      const auth = await unitySpecAuthorizer.verifyApprovedSpecRevision(request);
      if (!auth.approved) {
        return { approved: false, reason: auth.reason };
      }
      const rev = await repos.specRevisions.getSpecRevisionById(request.specRevisionId);
      if (rev === undefined) {
        return {
          approved: false,
          reason: `Persisted spec revision "${request.specRevisionId}" was not found.`
        };
      }
      return {
        approved: true,
        reason: "Approved spec revision and persisted ASSET_MANIFEST.json verified.",
        manifest: rev.assetManifest,
        manifestSha256: rev.assetManifestSha256
      };
    }
  };

  const assetUsageRecorder: AssetUsageRecorder = {
    async recordAssetApiUsage(record) {
      const persistedStatus: "succeeded" | "failed" | "blocked" =
        record.executionStatus === "succeeded"
          ? "succeeded"
          : record.executionStatus === "blocked"
            ? "blocked"
            : "failed";
      await repos.telemetryLeases.recordToolUsage({
        projectId: record.projectId,
        featureRecordId: record.featureRecordId,
        specRevisionId: record.specRevisionId,
        taskId: record.taskId,
        attemptId: record.attemptId,
        costCategory: "asset_api",
        handler: "asset_script",
        provider: record.provider,
        model: null,
        toolName: record.toolName,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        turnsUsed: 0,
        estimatedCostUsd: record.estimatedCostUsd,
        executionStatus: persistedStatus,
        durationMs: record.durationMs,
        idempotencyKey: record.idempotencyKey
      });
    }
  };

  const assetPipelineConfig: AssetPipelineConfig = {
    ...(config.assets.localPackRoots.length > 0
      ? { localPacks: { packRoots: config.assets.localPackRoots } }
      : {}),
    ...(config.assets.remotePolicy.allowedOrigins.length > 0 ||
    config.assets.remotePolicy.allowedHosts.length > 0
      ? {
          remotePolicy: {
            allowedOrigins: config.assets.remotePolicy.allowedOrigins,
            allowedHosts: config.assets.remotePolicy.allowedHosts,
            allowHttpsOnly: config.assets.remotePolicy.allowHttpsOnly,
            ...(config.assets.remotePolicy.timeoutMs !== undefined
              ? { timeoutMs: config.assets.remotePolicy.timeoutMs }
              : {}),
            ...(config.assets.remotePolicy.maxBytes !== undefined
              ? { maxBytes: config.assets.remotePolicy.maxBytes }
              : {}),
            ...(config.assets.remotePolicy.maxRedirects !== undefined
              ? { maxRedirects: config.assets.remotePolicy.maxRedirects }
              : {}),
            ...(config.assets.remotePolicy.maxRetries !== undefined
              ? { maxRetries: config.assets.remotePolicy.maxRetries }
              : {})
          }
        }
      : {}),
    ...(config.assets.cacheRoot !== undefined
      ? { cache: { cacheRoot: resolve(config.assets.cacheRoot) } }
      : {}),
    ...(config.assets.licensePolicy.approvedLicenses.length > 0 ||
    config.assets.licensePolicy.deniedLicenses.length > 0
      ? {
          licensePolicy: {
            approvedLicenses: config.assets.licensePolicy.approvedLicenses,
            deniedLicenses: config.assets.licensePolicy.deniedLicenses
          }
        }
      : {}),
    ...(config.assets.maxAssetBytes !== undefined
      ? { maxAssetBytes: config.assets.maxAssetBytes }
      : {}),
    ...(config.assets.providerTimeoutMs !== undefined
      ? { providerTimeoutMs: config.assets.providerTimeoutMs }
      : {}),
    allowOverwriteExistingContent: config.assets.allowOverwriteExistingContent,
    allowedScopePrefixes: resolvedGuardrails.policy.globalAllowlist,
    deniedScopePrefixes: resolvedGuardrails.policy.additionalDenylist
  };

  const assetPipeline = new ZeroLlmAssetPipeline(assetPipelineConfig, {
    manifestAuthorizer,
    leaseAuthorizer: unityLeaseAuthorizer,
    unityImportPort: unityAdapter.createAssetImportPort(),
    unityPrefabPort: unityAdapter.createPrefabBuildPort(),
    secretResolver: {
      resolveSecret(secretKey) {
        const res = secretStores.resolve({ source: "env", key: secretKey }, `assets.${secretKey}`, "global");
        return res.secret?.expose();
      }
    },
    usageRecorder: assetUsageRecorder,
    auditRecorder: async (event) => {
      await repos.telemetryLeases.appendAuditEvent({
        projectId: event.projectId,
        featureRecordId: event.featureRecordId,
        specRevisionId: event.specRevisionId,
        taskId: event.taskId,
        attemptId: event.attemptId,
        eventType: event.eventType,
        actor: event.actor,
        payload: event.payload
      });
    }
  });

  // Worktree & Commit infrastructure (optional when worktreesRoot/gitBaseBranch are not configured yet, e.g. `spec generate`)
  const worktreesRoot = config.paths.worktreesRoot;
  const gitBaseBranch = config.paths.gitBaseBranch;
  const worktreeManager =
    worktreesRoot !== undefined && gitBaseBranch !== undefined
      ? new FixedWorktreeManager(
          {
            repoRoot: project.repoRoot,
            worktreesRoot,
            baseBranch: gitBaseBranch,
            featureBranchPattern: config.paths.gitFeatureBranchPattern,
            unityProjectRelativePath
          },
          { db, repos, workflow, leaseGuard: leaseManager }
        )
      : null;

  const commitPolicy =
    worktreeManager !== null
      ? new GuardedCommitPolicy({ repos, worktreeManager, guardrails })
      : null;

  const contextIndexer = new ScopedContextIndexer(resolvedGuardrails.policy);
  const packetBuilder = new StatelessTaskPacketBuilder({
    repos,
    workflow,
    indexer: contextIndexer
  });
  const budgetCoordinator = new BudgetRetryCoordinator({ repos, workflow });

  const specGenerator = createPostgresFeatureSpecGenerator({
    db,
    repos,
    client: options.specLlmClient ?? new HttpFeatureSpecLlmClient(),
    codeIndexer: contextIndexer
  });

  const codexExecutor = new CodexCoreComplexExecutor(
    {
      factoryConfig: config,
      secretStores
    },
    {
      specApprovalVerifier: unitySpecAuthorizer,
      leaseVerifier: workerLeaseVerifier,
      diffGuardrails: guardrails
    }
  );

  const antigravityStdio = buildAntigravityStdioConfig(config, env);
  const antigravityExecutor = new AntigravitySmallLocalExecutor(
    {
      factoryConfig: config,
      secretStores,
      ...(antigravityStdio !== undefined ? { stdio: antigravityStdio } : {})
    },
    {
      specApprovalVerifier: unitySpecAuthorizer,
      leaseVerifier: workerLeaseVerifier,
      diffGuardrails: guardrails
    }
  );

  const statelessWorker =
    worktreeManager !== null && commitPolicy !== null
      ? new StatelessCodeSceneWorker({
          factoryConfig: config,
          repos,
          workflow,
          scheduler,
          leaseManager,
          worktreeManager,
          packetBuilder,
          budgetCoordinator,
          diffGuardrails: guardrails,
          staticCheckRunner,
          commitPolicy,
          codexExecutor,
          antigravityExecutor
        })
      : null;

  // Deterministic Asset Pipeline Dispatch Port (`ROUTE_ASSET_SCRIPT`, 0 LLM)
  const shouldCommit = options.commitChanges === true && options.dryRun !== true;

  const ensureSlotInitialized = async (): Promise<void> => {
    if (worktreeManager === null) {
      throw new Error(
        "paths.worktreesRoot and paths.gitBaseBranch must be configured before running tasks."
      );
    }
    const inspection = await worktreeManager.inspectSlot(project.id);
    if (!inspection.registeredInGit) {
      await worktreeManager.ensureSlotInitialized({
        projectId: project.id,
        actor: "factory-cli"
      });
    }
  };

  const assetPipelineDispatchPort: AssetPipelineDispatchPort = {
    async executeAssetTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome> {
      if (worktreeManager === null || commitPolicy === null) {
        return {
          status: "BLOCKED",
          finalTaskState: context.claim.task.currentState,
          summary:
            "BLOCKED: paths.worktreesRoot and paths.gitBaseBranch must be configured before running asset_script tasks.",
          errorCode: "CFG_MISSING_REQUIRED",
          leaseAlreadyReleased: false,
          humanReviewCompleted: false
        };
      }

      await ensureSlotInitialized();
      const { claim, featureId, actor } = context;
      let heartbeat: LeaseHeartbeatHandle | undefined;
      let leaseReleased = false;
      let activeTask = claim.task;
      let activeAttempt = claim.attempt;

      try {
        heartbeat = leaseManager.startLeaseHeartbeat(claim.slot.lease, {
          ttlMs: scheduler.defaultLeaseTtlMs
        });

        const branchPrep = await worktreeManager.prepareTaskOnFeatureBranch({
          slot: { ...claim.slot, lease: heartbeat.currentClaim },
          featureId,
          taskRunId: claim.attempt.taskRunId,
          actor,
          ownerPid: process.pid,
          ownerHostname: hostname()
        });

        const started = await scheduler.startClaimedTask({
          claim: {
            ...claim,
            slot: { ...claim.slot, lease: heartbeat.currentClaim }
          },
          actor,
          beforeTaskRef: branchPrep.beforeTaskRef
        });
        activeTask = started.task;
        activeAttempt = started.attempt;
        heartbeat.assertHealthy();

        const unityProjectInWorktree = worktreeManager.resolveVerifiedUnityProjectPath();

        const assetResult = await assetPipeline.executeAssetTask({
          projectId: claim.slot.projectId,
          featureRecordId: claim.slot.featureRecordId,
          featureId,
          specRevisionId: claim.task.specRevisionId,
          specRevision: claim.specRevision,
          expectedSnapshotHash: claim.snapshotHash,
          taskId: claim.task.id,
          taskKey: claim.task.taskKey,
          attemptId: activeAttempt.id,
          taskHandler: "asset_script",
          taskScope: claim.task.scope,
          slotId: claim.slot.slotId,
          worktreePath: branchPrep.worktreePath,
          unityProjectPath: unityProjectInWorktree,
          leaseId: heartbeat.currentClaim.leaseId,
          holderId: heartbeat.currentClaim.holderId,
          fencingToken: heartbeat.currentClaim.fencingToken,
          actor,
          reviewGateMode: claim.reviewGateMode,
          abortSignal: heartbeat.signal
        });

        heartbeat.assertHealthy();

        if (assetResult.status !== "PASS") {
          await workflow.recordFailure({
            taskId: activeTask.id,
            attemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: assetResult.summary,
            errorSlice: assetResult.errorSlice ?? assetResult.summary
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: activeTask.id,
            failedAttemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: assetResult.summary
          });
          return {
            status: assetResult.status === "BLOCKED" ? "BLOCKED" : "FAILED",
            finalTaskState: resolved.task.currentState,
            summary: assetResult.summary,
            errorCode: assetResult.errorCode,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: { assetCounts: assetResult.counts, llmTokensUsed: 0 }
          };
        }

        const trustedReceipts = assetResult.provenanceReceipts.filter(isTrustedUnityReceipt);

        await workflow.enterStaticCheck({
          taskId: activeTask.id,
          attemptId: activeAttempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          actor
        });

        const staticCheckRun = await staticCheckRunner.run({
          worktreePath: branchPrep.worktreePath,
          unityProjectPath: unityProjectInWorktree,
          taskScope: claim.task.scope,
          projectId: claim.slot.projectId,
          featureRecordId: claim.slot.featureRecordId,
          specRevisionId: claim.task.specRevisionId,
          taskId: claim.task.id,
          taskKey: claim.task.taskKey,
          attemptId: activeAttempt.id,
          actor,
          unityReceipts: trustedReceipts,
          requireUnityCompile: false,
          errorSliceMaxBytes: config.budgets.errorSliceMaxBytes ?? 4096,
          abortSignal: heartbeat.signal
        });

        if (staticCheckRun.overallOutcome !== "PASS") {
          const persistedFailStatus: Extract<StaticCheckStatus, "fail" | "blocked"> =
            staticCheckRun.overallOutcome === "FAIL" ? "fail" : "blocked";
          await workflow.recordFailure({
            taskId: activeTask.id,
            attemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Static Check",
            actor,
            staticCheckStatus: persistedFailStatus,
            failureReason: staticCheckRun.summary,
            errorSlice: staticCheckRun.diagnostics?.formattedPayload ?? staticCheckRun.summary
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: activeTask.id,
            failedAttemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: staticCheckRun.summary
          });
          return {
            status: staticCheckRun.overallOutcome === "BLOCKED" ? "BLOCKED" : "FAILED",
            finalTaskState: resolved.task.currentState,
            summary: staticCheckRun.summary,
            errorCode: staticCheckRun.authoritativeStage,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: { staticCheckOutcome: staticCheckRun.overallOutcome, llmTokensUsed: 0 }
          };
        }

        await workflow.recordStaticCheckPass({
          taskId: activeTask.id,
          attemptId: activeAttempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          actor,
          staticCheckStatus: "pass",
          summary: staticCheckRun.summary
        });

        const hasChangedFiles = staticCheckRun.guardrailEvaluation.diff.allChangedPaths.length > 0;
        let commitSha: string | null = null;
        if (hasChangedFiles && !shouldCommit) {
          const uncommittedMsg = `Worktree has ${staticCheckRun.guardrailEvaluation.diff.allChangedPaths.length} verified asset file(s) but --commit was not passed; refusing Human Review without a committed SHA.`;
          await workflow.recordFailure({
            taskId: activeTask.id,
            attemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Static Check",
            actor,
            staticCheckStatus: "blocked",
            failureReason: uncommittedMsg,
            errorSlice: uncommittedMsg
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: activeTask.id,
            failedAttemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: uncommittedMsg
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: uncommittedMsg,
            errorCode: "COMMIT_REQUIRED",
            leaseAlreadyReleased: false,
            humanReviewCompleted: false
          };
        }

        if (hasChangedFiles && shouldCommit) {
          const committed = await commitPolicy.commitAuthorizedTaskChanges({
            slot: { ...claim.slot, lease: heartbeat.currentClaim },
            taskId: activeTask.id,
            taskKey: activeTask.taskKey,
            taskRunId: activeAttempt.taskRunId,
            attemptId: activeAttempt.id,
            specRevisionId: claim.task.specRevisionId,
            specRevision: claim.specRevision,
            staticCheckPassed: true,
            commitSummary: activeTask.title ?? `asset task ${activeTask.taskKey}`,
            unityReceipts: trustedReceipts,
            actor
          });
          commitSha = committed.commit.commitSha;
        }

        const reviewReady = await workflow.completeStaticCheckPass({
          taskId: activeTask.id,
          attemptId: activeAttempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          actor,
          staticCheckStatus: "pass",
          commitSha,
          requireCommittedSha: hasChangedFiles
        });

        await heartbeat.stop();
        heartbeat = undefined;
        await leaseManager.releaseClaimedLease(claim.slot.lease, actor);
        leaseReleased = true;

        return {
          status: "HUMAN_REVIEW_PENDING",
          finalTaskState: reviewReady.task.currentState,
          summary: `Asset pipeline task "${claim.task.taskKey}" imported ${assetResult.counts.imported} asset(s) (0 LLM tokens) and entered Human Review.`,
          commitSha,
          leaseAlreadyReleased: true,
          humanReviewCompleted: false,
          metadata: {
            assetCounts: assetResult.counts,
            staticCheckOutcome: staticCheckRun.overallOutcome,
            llmTokensUsed: 0
          }
        };
      } finally {
        if (heartbeat !== undefined) {
          await heartbeat.stop().catch(() => undefined);
        }
        if (!leaseReleased) {
          await leaseManager.releaseClaimedLease(claim.slot.lease, actor).catch(() => undefined);
        }
      }
    }
  };

  // Deterministic CI Build Dispatch Port (`ROUTE_CI_BUILD`, 0 LLM)
  const ciBuildDispatchPort: CiBuildDispatchPort = {
    async executeCiBuildTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome> {
      if (worktreeManager === null) {
        return {
          status: "BLOCKED",
          finalTaskState: context.claim.task.currentState,
          summary:
            "BLOCKED: paths.worktreesRoot and paths.gitBaseBranch must be configured before running ci_build tasks.",
          errorCode: "CFG_MISSING_REQUIRED",
          leaseAlreadyReleased: false,
          humanReviewCompleted: false
        };
      }

      await ensureSlotInitialized();
      const { claim, featureId, actor } = context;
      let heartbeat: LeaseHeartbeatHandle | undefined;
      let leaseReleased = false;

      try {
        heartbeat = leaseManager.startLeaseHeartbeat(claim.slot.lease, {
          ttlMs: scheduler.defaultLeaseTtlMs
        });

        const branchPrep = await worktreeManager.prepareTaskOnFeatureBranch({
          slot: { ...claim.slot, lease: heartbeat.currentClaim },
          featureId,
          taskRunId: claim.attempt.taskRunId,
          actor,
          ownerPid: process.pid,
          ownerHostname: hostname()
        });

        const started = await scheduler.startClaimedTask({
          claim: {
            ...claim,
            slot: { ...claim.slot, lease: heartbeat.currentClaim }
          },
          actor,
          beforeTaskRef: branchPrep.beforeTaskRef
        });
        heartbeat.assertHealthy();

        const unityProjectInWorktree = worktreeManager.resolveVerifiedUnityProjectPath();
        const outputDir = resolve(
          config.paths.artifactsRoot ?? resolve(project.repoRoot, ".factory-artifacts"),
          "staging-builds",
          project.projectKey,
          featureId,
          started.attempt.id
        );
        const outputFormat: UnityAndroidOutputFormat = options.androidOutputFormat ?? "apk";

        const buildRes = await androidBuildPipeline.buildInternalAndroid({
          worktreePath: branchPrep.worktreePath,
          unityProjectPath: unityProjectInWorktree,
          ...(config.unity.executablePath !== undefined
            ? { unityExecutablePath: config.unity.executablePath }
            : {}),
          ...(config.unity.editorVersion !== undefined
            ? { expectedEditorVersion: config.unity.editorVersion }
            : {}),
          authorization: {
            mode: "authorized_task",
            projectId: claim.slot.projectId,
            featureRecordId: claim.slot.featureRecordId,
            specRevisionId: claim.task.specRevisionId,
            specRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            taskId: claim.task.id,
            taskKey: claim.task.taskKey,
            attemptId: started.attempt.id,
            slotId: claim.slot.slotId,
            worktreePath: branchPrep.worktreePath,
            leaseId: heartbeat.currentClaim.leaseId,
            holderId: heartbeat.currentClaim.holderId,
            fencingToken: heartbeat.currentClaim.fencingToken,
            actor,
            taskScope: claim.task.scope,
            abortSignal: heartbeat.signal
          },
          outputDirectory: outputDir,
          outputFormat,
          development: true,
          allowOverwrite: true,
          env,
          metadataPort: androidMetadataPort
        });

        if (buildRes.status !== "PASS") {
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: buildRes.summary,
            errorSlice: buildRes.errorSlice ?? buildRes.summary
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: buildRes.summary
          });
          return {
            status: buildRes.status === "BLOCKED" ? "BLOCKED" : "FAILED",
            finalTaskState: resolved.task.currentState,
            summary: buildRes.summary,
            errorCode: buildRes.errorCode,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: { buildStatus: buildRes.status, outputFormat, llmTokensUsed: 0 }
          };
        }

        await workflow.enterStaticCheck({
          taskId: started.task.id,
          attemptId: started.attempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          actor
        });

        await workflow.recordStaticCheckPass({
          taskId: started.task.id,
          attemptId: started.attempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          actor,
          staticCheckStatus: "pass",
          summary: buildRes.summary
        });

        const reviewReady = await workflow.completeStaticCheckPass({
          taskId: started.task.id,
          attemptId: started.attempt.id,
          expectedSpecRevisionId: claim.task.specRevisionId,
          actor,
          staticCheckStatus: "pass",
          commitSha: branchPrep.beforeTaskRef,
          requireCommittedSha: false
        });

        await heartbeat.stop();
        heartbeat = undefined;
        await leaseManager.releaseClaimedLease(claim.slot.lease, actor);
        leaseReleased = true;

        return {
          status: "HUMAN_REVIEW_PENDING",
          finalTaskState: reviewReady.task.currentState,
          summary: `Internal Android ${outputFormat.toUpperCase()} build PASSED (${buildRes.artifact?.fileName ?? "artifact"}, sha256=${buildRes.artifact?.sha256.slice(0, 12) ?? "n/a"}...) and entered Human Review.`,
          commitSha: branchPrep.beforeTaskRef,
          leaseAlreadyReleased: true,
          humanReviewCompleted: false,
          metadata: {
            artifactSha256: buildRes.artifact?.sha256 ?? null,
            outputFormat,
            signingStatus: buildRes.signingStatus,
            llmTokensUsed: 0
          }
        };
      } finally {
        if (heartbeat !== undefined) {
          await heartbeat.stop().catch(() => undefined);
        }
        if (!leaseReleased) {
          await leaseManager.releaseClaimedLease(claim.slot.lease, actor).catch(() => undefined);
        }
      }
    }
  };

  // Optional Unity Editor Builder step for Codex scene tasks (ADR-08)
  const resolveUnityBuilderStep = (
    context: DispatchPortContext
  ): AuthorizedUnityBuilderStep | undefined => {
    if (options.sceneBuildJobPath === undefined) {
      return undefined;
    }
    const jobFilePath = options.sceneBuildJobPath;
    return async (stepInput) => {
      const payload = parseSceneBuildJobFile(jobFilePath);
      const opResult = await unityAdapter.buildScene({
        worktreePath: stepInput.worktreePath,
        unityProjectPath: stepInput.unityProjectPath,
        authorization: {
          mode: "authorized_task",
          projectId: stepInput.claim.slot.projectId,
          featureRecordId: stepInput.claim.slot.featureRecordId,
          specRevisionId: stepInput.claim.task.specRevisionId,
          specRevision: stepInput.claim.specRevision,
          expectedSnapshotHash: stepInput.claim.snapshotHash,
          taskId: stepInput.claim.task.id,
          taskKey: stepInput.claim.task.taskKey,
          attemptId: stepInput.claim.attempt.id,
          slotId: stepInput.claim.slot.slotId,
          worktreePath: stepInput.worktreePath,
          leaseId: stepInput.claim.slot.lease.leaseId,
          holderId: stepInput.claim.slot.lease.holderId,
          fencingToken: stepInput.claim.slot.lease.fencingToken,
          actor: stepInput.actor,
          taskScope: stepInput.claim.task.scope,
          abortSignal: stepInput.abortSignal
        },
        payload
      });
      const receipts =
        opResult.provenanceReceipt !== null && isTrustedUnityReceipt(opResult.provenanceReceipt)
          ? [opResult.provenanceReceipt]
          : [];
      return {
        status:
          opResult.status === "PASS"
            ? "PASS"
            : opResult.status === "BLOCKED" || opResult.status === "NOT_VERIFIED"
              ? "BLOCKED"
              : "FAIL",
        summary: opResult.summary,
        receipts,
        errorSlice: opResult.diagnostics?.formattedPayload ?? null
      };
    };
  };

  const workerPorts =
    statelessWorker !== null
      ? createCodeSceneWorkerDispatchPorts(statelessWorker, {
          unityEditorVersion:
            config.unity.editorVersion ?? project.unityEditorVersion ?? "unspecified",
          ownerPid: process.pid,
          ownerHostname: hostname(),
          resolveAntigravityRequest: (context) => {
            const concreteFiles = context.claim.task.scope.filter(
              (p) => !p.includes("*") && !p.endsWith("/")
            );
            return {
              targetFiles: concreteFiles.length > 0 ? concreteFiles : context.claim.task.scope.slice(0, 1),
              operation: "edit",
              editKind: "logic",
              apply: options.dryRun !== true
            };
          },
          resolveUnityBuilderStep
        })
      : undefined;

  const dispatcher = new RuleBasedTaskDispatcher({
    repos,
    workflow,
    scheduler,
    leaseManager,
    ports: {
      assetPipeline: assetPipelineDispatchPort,
      ciBuild: ciBuildDispatchPort,
      ...(workerPorts !== undefined
        ? {
            antigravityWorker: workerPorts.antigravityWorker,
            codexWorker: workerPorts.codexWorker
          }
        : {})
    }
  });

  // Ensure formatScopedSlotLeaseKey is referenced cleanly at runtime diagnostics boundary
  void formatScopedSlotLeaseKey;

  const releaseSigner = new AndroidReleaseSigner();

  return {
    config,
    project,
    unityProjectRelativePath,
    guardrailPolicy: resolvedGuardrails.policy,
    guardrailPolicySource: resolvedGuardrails.source,
    guardrailPolicyResolvedPath: resolvedGuardrails.resolvedPath,
    secretStores,
    workflow,
    governance,
    leaseManager,
    scheduler,
    worktreeManager,
    provenanceAuthority,
    guardrails,
    commitPolicy,
    unityAdapter,
    engineAdapterBoundary,
    staticCheckRunner,
    artifactStore,
    androidBuildPipeline,
    iosBuildPipeline,
    assetPipeline,
    specGenerator,
    codexExecutor,
    antigravityExecutor,
    statelessWorker,
    dispatcher,
    releaseSigner
  };
}
