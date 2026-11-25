import { existsSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import type { UnityAndroidOutputFormat } from "@game-factory/contracts";
import {
  AndroidReleaseSigner,
  BudgetRetryCoordinator,
  createMultiProjectCoordinatorFromFactoryConfig,
  DagScheduler,
  DEFAULT_SLOT_RESOURCE_TYPE,
  EnvSecretStore,
  FixedWorktreeManager,
  formatScopedSlotLeaseKey,
  GuardedCommitPolicy,
  LocalContentAddressedArtifactStore,
  MultiProjectError,
  normalizeForFsCompare,
  ReleaseGateError,
  resolveAndLoadGuardrailPolicy,
  resolveScopedAllowlistForUnityProject,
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
  type DispatchedHandlerOutcome,
  type DispatchPortContext,
  type FactoryConfig,
  type FactoryRepositories,
  type GuardrailPolicyConfig,
  type LeaseClaimToken,
  type LeaseHeartbeatHandle,
  type MultiProjectCoordinator,
  type PostgresDatabase,
  type ProjectRecord,
  type ProviderAvailabilityPreflightPort,
  type ProviderPreflightCheckInput,
  type ProviderPreflightCheckResult,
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
import { createCiBuildDispatchPort } from "./ci-build-port.js";
import { HttpFeatureSpecLlmClient } from "./spec-client.js";
import {
  createIosBuildMetadataPortWithProvenance,
  PerTaskConfigError,
  resolvePerTaskAssetIds,
  resolveWorktreeConfinedSceneJob
} from "./task-config.js";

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
  /**
   * Explicit build configuration mode for ci_build (defaults to "development";
   * "release_unsigned" is the backward-compatible CLI alias for "release_candidate",
   * which builds without BuildOptions.Development while Unity still debug-signs because
   * PlayerSettings.Android.useCustomKeystore = false).
   * Production signing stays strictly gated by `factory release sign`.
   */
  readonly androidBuildMode?: "development" | "release_unsigned" | "release_candidate";
  readonly sceneBuildJobPath?: string;
  readonly specLlmClient?: FeatureSpecLlmClient;
  readonly providerPreflight?: ProviderAvailabilityPreflightPort;
}

export interface ProductionFactoryRuntime {
  readonly config: FactoryConfig;
  readonly project: ProjectRecord;
  readonly multiProjectCoordinator: MultiProjectCoordinator | null;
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
  readonly worktreeManagersBySlot: ReadonlyMap<string, FixedWorktreeManager>;
  readonly prepareWorktreeSlots: (actor: string) => Promise<void>;
  readonly provenanceAuthority: TrustedUnityProvenanceAuthority;
  readonly guardrails: ScopeDiffGuardrails;
  readonly commitPolicy: GuardedCommitPolicy | null;
  readonly unityAdapter: UnityCliAdapter;
  readonly engineAdapterBoundary: ReturnType<typeof createUnityEngineAdapterBoundary>;
  readonly staticCheckRunner: StaticCheckRunner;
  /** Canonical effective artifacts root for the active project (managedProject.artifactsRoot or config.paths.artifactsRoot), or null if omitted in single-project mode. */
  readonly effectiveArtifactsRoot: string | null;
  readonly artifactStore: LocalContentAddressedArtifactStore | null;
  readonly androidBuildPipeline: AndroidBuildPipeline;
  readonly iosBuildPipeline: IosBuildPipeline;
  readonly assetPipeline: ZeroLlmAssetPipeline;
  readonly specGenerator: FeatureSpecGenerator;
  readonly codexExecutor: CodexCoreComplexExecutor;
  readonly antigravityExecutor: AntigravitySmallLocalExecutor;
  readonly statelessWorker: StatelessCodeSceneWorker | null;
  readonly providerPreflight: ProviderAvailabilityPreflightPort;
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

  const multiProjectCoordinator = createMultiProjectCoordinatorFromFactoryConfig(
    config,
    new Map([[project.projectKey.toLowerCase(), project.id]])
  );
  const managedProject =
    multiProjectCoordinator !== null
      ? multiProjectCoordinator.getProjectByKey(project.projectKey)
      : null;

  const canonicalizePathForCompare = (rawPath: string): string => {
    const abs = resolve(rawPath);
    if (existsSync(abs)) {
      try {
        return normalizeForFsCompare(realpathSync.native(abs));
      } catch {
        return normalizeForFsCompare(abs);
      }
    }
    return normalizeForFsCompare(abs);
  };

  let unityProjectRelativePath = "";
  if (managedProject !== null) {
    const configuredRepoNorm = canonicalizePathForCompare(managedProject.repoRoot);
    const dbRepoNorm = canonicalizePathForCompare(project.repoRoot);
    if (configuredRepoNorm !== dbRepoNorm) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `Multi-project configuration for "${project.projectKey}" specifies repoRoot "${managedProject.repoRoot}", which disagrees with canonical PostgreSQL project.repoRoot "${project.repoRoot}". Refusing to execute with conflicting repository roots.`,
        {
          projectKey: project.projectKey,
          configuredRepoRoot: managedProject.repoRoot,
          databaseRepoRoot: project.repoRoot
        }
      );
    }

    const configuredUnityPath =
      managedProject.unityProjectRelativePath.trim().length > 0
        ? resolve(managedProject.repoRoot, managedProject.unityProjectRelativePath)
        : resolve(managedProject.repoRoot);
    const configuredUnityNorm = canonicalizePathForCompare(configuredUnityPath);
    const dbUnityNorm = canonicalizePathForCompare(project.unityProjectPath);
    if (configuredUnityNorm !== dbUnityNorm) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `Multi-project configuration for "${project.projectKey}" resolves Unity project path "${configuredUnityPath}" (unityProjectRelativePath="${managedProject.unityProjectRelativePath}"), which disagrees with canonical PostgreSQL project.unityProjectPath "${project.unityProjectPath}". Refusing to execute with conflicting Unity project paths.`,
        {
          projectKey: project.projectKey,
          configuredUnityProjectPath: configuredUnityPath,
          configuredUnityProjectRelativePath: managedProject.unityProjectRelativePath,
          databaseUnityProjectPath: project.unityProjectPath
        }
      );
    }

    unityProjectRelativePath = managedProject.unityProjectRelativePath;
  } else {
    try {
      unityProjectRelativePath = resolveUnityProjectRelativePath(
        project.repoRoot,
        project.unityProjectPath
      );
    } catch {
      unityProjectRelativePath = "";
    }
  }

  const resolvedGuardrails = resolveAndLoadGuardrailPolicy({
    ...(options.guardrailPolicyPath !== undefined
      ? { explicitPath: options.guardrailPolicyPath }
      : {}),
    searchRoots: [managedProject?.repoRoot ?? project.repoRoot, process.cwd()],
    env
  });

  const workflow = new WorkflowEngine(db, repos);
  const governance = new SpecRevisionGovernanceService(db, repos);
  const effectiveGlobalMaxConcurrency =
    multiProjectCoordinator?.globalMaxConcurrency ?? config.multiProject.globalMaxConcurrency;
  const leaseManager = new ResourceLeaseManager(db, repos, {
    defaultGlobalMaxConcurrency: effectiveGlobalMaxConcurrency
  });

  const scheduler =
    multiProjectCoordinator !== null && managedProject !== null
      ? multiProjectCoordinator.createSchedulerForProject(managedProject.projectId, {
          db,
          repos,
          workflow,
          leaseManager
        })
      : new DagScheduler(db, repos, workflow, {
          maxConcurrency: Math.min(config.paths.mvpConcurrency, effectiveGlobalMaxConcurrency),
          globalMaxConcurrency: effectiveGlobalMaxConcurrency,
          slotResourceType: DEFAULT_SLOT_RESOURCE_TYPE
        });

  const provenanceAuthority = new TrustedUnityProvenanceAuthority();
  const guardrails = new ScopeDiffGuardrails({
    policy: resolvedGuardrails.policy,
    unityAuthority: provenanceAuthority,
    repos,
    unityProjectRelativePath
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
          projectId: project.id,
          slotId: input.slotId,
          holderId: input.holderId,
          fencingToken: input.fencingToken,
          taskId: input.taskId,
          attemptId: input.attemptId
        });
        if (lease === undefined) {
          return {
            valid: false,
            reason: `Lease "${input.leaseId}" failed active project/slot/ownership/fencing/TTL check (${input.phase}).`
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

  const effectiveArtifactsRoot =
    managedProject !== null ? managedProject.artifactsRoot : config.paths.artifactsRoot;
  const artifactStore =
    effectiveArtifactsRoot !== undefined && effectiveArtifactsRoot.trim().length > 0
      ? new LocalContentAddressedArtifactStore(resolve(effectiveArtifactsRoot))
      : null;

  // Approved P4-DEC-006 Option A: iOS Build Metadata Port with verified 40-hex gitCommitSha parity
  const iosMetadataPort: IosBuildMetadataPort = createIosBuildMetadataPortWithProvenance({
    project,
    repos,
    artifactStore,
    resolveExpectedBaselineId: async (specRevisionId) => {
      const baseline = await repos.sourceBaselines.getVerifiedSourceBaselineByRevision(specRevisionId);
      return baseline?.id ?? null;
    }
  });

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
      let persistedStatus: "succeeded" | "failed" | "blocked";
      let persistedToolName = record.toolName;
      switch (record.executionStatus) {
        case "succeeded":
          persistedStatus = "succeeded";
          break;
        case "failed_billable":
          persistedStatus = "failed";
          break;
        case "unknown_billing":
          persistedStatus = "failed";
          persistedToolName = `${record.toolName}.unknown_billing`;
          break;
        case "failed_non_billable":
          persistedStatus = "blocked";
          persistedToolName = `${record.toolName}.non_billable`;
          break;
        case "policy_rejected":
          persistedStatus = "blocked";
          persistedToolName = `${record.toolName}.policy_rejected`;
          break;
        case "cancelled":
          persistedStatus = "blocked";
          persistedToolName = `${record.toolName}.cancelled`;
          break;
        case "blocked":
          persistedStatus = "blocked";
          persistedToolName = `${record.toolName}.blocked`;
          break;
      }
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
        toolName: persistedToolName,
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

  // Worktree & Commit infrastructure per configured slot (supports 1 or 2 isolated slots via MultiProjectCoordinator or paths config)
  const worktreeManagersBySlot = new Map<string, FixedWorktreeManager>();
  const commitPoliciesBySlot = new Map<string, GuardedCommitPolicy>();

  if (multiProjectCoordinator !== null && managedProject !== null) {
    const slotDescriptors = multiProjectCoordinator.getSlotsForProject(managedProject.projectId);
    for (const slotDesc of slotDescriptors) {
      const mgr = multiProjectCoordinator.createWorktreeManagerForSlot(
        managedProject.projectId,
        slotDesc.slotId,
        { db, repos, workflow, leaseGuard: leaseManager }
      );
      worktreeManagersBySlot.set(slotDesc.slotId, mgr);
      commitPoliciesBySlot.set(
        slotDesc.slotId,
        new GuardedCommitPolicy({ repos, worktreeManager: mgr, guardrails })
      );
    }
  } else {
    const worktreesRoot = config.paths.worktreesRoot;
    const gitBaseBranch = config.paths.gitBaseBranch;
    if (worktreesRoot !== undefined && gitBaseBranch !== undefined) {
      for (const slotId of scheduler.slotIds) {
        const mgr = new FixedWorktreeManager(
          {
            repoRoot: project.repoRoot,
            worktreesRoot,
            baseBranch: gitBaseBranch,
            featureBranchPattern: config.paths.gitFeatureBranchPattern,
            slotId,
            unityProjectRelativePath
          },
          { db, repos, workflow, leaseGuard: leaseManager }
        );
        worktreeManagersBySlot.set(slotId, mgr);
        commitPoliciesBySlot.set(
          slotId,
          new GuardedCommitPolicy({ repos, worktreeManager: mgr, guardrails })
        );
      }
    }
  }

  const worktreeManager = worktreeManagersBySlot.get("slot-1") ?? [...worktreeManagersBySlot.values()][0] ?? null;
  const commitPolicy = commitPoliciesBySlot.get("slot-1") ?? [...commitPoliciesBySlot.values()][0] ?? null;

  const contextIndexer = new ScopedContextIndexer(resolvedGuardrails.policy, {
    unityProjectRelativePath
  });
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
      ...(antigravityStdio !== undefined ? { stdio: antigravityStdio } : {}),
      ...(config.providers.antigravity.toolTimeoutMs !== undefined
        ? { toolTimeoutMs: config.providers.antigravity.toolTimeoutMs }
        : {})
    },
    {
      specApprovalVerifier: unitySpecAuthorizer,
      leaseVerifier: workerLeaseVerifier,
      diffGuardrails: guardrails
    }
  );

  const statelessWorkersBySlot = new Map<string, StatelessCodeSceneWorker>();
  for (const [slotId, mgr] of worktreeManagersBySlot.entries()) {
    const slotCommitPolicy = commitPoliciesBySlot.get(slotId);
    if (slotCommitPolicy === undefined) {
      continue;
    }
    statelessWorkersBySlot.set(
      slotId,
      new StatelessCodeSceneWorker({
        factoryConfig: config,
        repos,
        workflow,
        scheduler,
        leaseManager,
        worktreeManager: mgr,
        packetBuilder,
        budgetCoordinator,
        diffGuardrails: guardrails,
        staticCheckRunner,
        commitPolicy: slotCommitPolicy,
        codexExecutor,
        antigravityExecutor
      })
    );
  }
  const statelessWorker =
    statelessWorkersBySlot.get("slot-1") ?? [...statelessWorkersBySlot.values()][0] ?? null;

  // Consistent runtime commit authorization across all four handlers (FRR-009)
  const shouldCommit = options.commitChanges === true && options.dryRun !== true;

  const prepareWorktreeSlots = async (actor: string): Promise<void> => {
    for (const mgr of worktreeManagersBySlot.values()) {
      const inspection = await mgr.inspectSlot(project.id);
      if (!inspection.registeredInGit) {
        await mgr.ensureSlotInitialized({
          projectId: project.id,
          actor
        });
        continue;
      }
      if (!inspection.isIsolatedSecondaryWorktree || !inspection.existsOnDisk) {
        throw new Error(
          `Persistent worktree slot "${mgr.slotId}" at "${mgr.worktreePath}" is registered in Git but is not a valid existing isolated secondary worktree.`
        );
      }
    }
  };

  const assetPipelineDispatchPort: AssetPipelineDispatchPort = {
    async executeAssetTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome> {
      const slotWorktreeManager = worktreeManagersBySlot.get(context.claim.slot.slotId) ?? worktreeManager;
      const slotCommitPolicy = commitPoliciesBySlot.get(context.claim.slot.slotId) ?? commitPolicy;
      if (slotWorktreeManager === null || slotCommitPolicy === null) {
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

      const { claim, featureId, actor } = context;
      let heartbeat: LeaseHeartbeatHandle | undefined;
      let leaseReleased = false;
      let activeTask = claim.task;
      let activeAttempt = claim.attempt;

      try {
        heartbeat = leaseManager.startLeaseHeartbeat(claim.slot.lease, {
          ttlMs: scheduler.defaultLeaseTtlMs
        });

        const branchPrep = await slotWorktreeManager.prepareTaskOnFeatureBranch({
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

        const unityProjectInWorktree = slotWorktreeManager.resolveVerifiedUnityProjectPath();

        // P4-T10: Verify non-quarantined A2 source baseline & resolve per-task `asset_ids -> targetAssetIds`.
        const specRevision = await repos.specRevisions.getSpecRevisionById(
          claim.task.specRevisionId
        );
        const taskDef = specRevision?.tasksDocument.tasks.find(
          (t) => t.id === claim.task.taskKey
        );

        let targetAssetIds: readonly string[] | undefined;
        try {
          if (repos.sourceBaselines !== undefined) {
            const baseline = await repos.sourceBaselines.getVerifiedSourceBaselineByRevision(
              claim.task.specRevisionId
            );
            if (baseline !== undefined) {
              const quarantines = await repos.sourceBaselines.listQuarantineEventsForRevision(
                claim.task.specRevisionId
              );
              const activeQuar = quarantines.find((ev) => ev.baselineId === baseline.id);
              if (activeQuar !== undefined) {
                throw new ReleaseGateError(
                  "REL_BASELINE_INVALIDATED",
                  `Active revision "${claim.specRevision}" source baseline "${baseline.id}" is quarantined (${activeQuar.id}); refusing asset_script execution.`
                );
              }
            }
          }
          const resolvedAssets = resolvePerTaskAssetIds(taskDef, {
            assetManifest: specRevision?.assetManifest ?? null,
            taskScope: claim.task.scope,
            unityProjectRelativePath
          });
          targetAssetIds = resolvedAssets.targetAssetIds;
        } catch (assetCfgErr) {
          const cfgCode =
            assetCfgErr instanceof PerTaskConfigError || assetCfgErr instanceof ReleaseGateError
              ? assetCfgErr.code
              : "P4T10_INVALID_ASSET_IDS";
          const cfgReason =
            assetCfgErr instanceof Error ? assetCfgErr.message : String(assetCfgErr);
          await workflow.recordFailure({
            taskId: activeTask.id,
            attemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: cfgReason,
            errorSlice: cfgReason
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: activeTask.id,
            failedAttemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: cfgReason
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: cfgReason,
            errorCode: cfgCode,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: { llmTokensUsed: 0 }
          };
        }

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
          ...(targetAssetIds !== undefined ? { targetAssetIds } : {}),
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

        const receiptValidation = provenanceAuthority.validateAndVerifyReceipts(
          assetResult.provenanceReceipts,
          {
            taskId: claim.task.id,
            attemptId: activeAttempt.id,
            specRevisionId: claim.task.specRevisionId,
            worktreePath: branchPrep.worktreePath
          }
        );
        if (!receiptValidation.ok) {
          const invalidMsg = `Untrusted or malformed Unity provenance receipt(s) rejected: ${receiptValidation.rejectedReasons.join("; ")}`;
          await workflow.recordFailure({
            taskId: activeTask.id,
            attemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: invalidMsg,
            errorSlice: invalidMsg
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: activeTask.id,
            failedAttemptId: activeAttempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: invalidMsg
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: invalidMsg,
            errorCode: "GRD_INVALID_UNITY_PROVENANCE",
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: { assetCounts: assetResult.counts, llmTokensUsed: 0 }
          };
        }
        const trustedReceipts = receiptValidation.receipts;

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
          heartbeat.assertHealthy();
          const committed = await slotCommitPolicy.commitAuthorizedTaskChanges({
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

        heartbeat.assertHealthy();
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

  // Deterministic CI Build Dispatch Port (`ROUTE_CI_BUILD`, 0 LLM; P3H-002 verified Git source provenance + P4-T09 A2 baseline guards)
  const ciBuildDispatchPort = createCiBuildDispatchPort({
    config,
    project,
    expectedRepoRoot: managedProject?.repoRoot ?? project.repoRoot,
    db,
    repos,
    workflow,
    scheduler,
    leaseManager,
    worktreeManager,
    worktreeManagersBySlot,
    guardrails,
    staticCheckRunner,
    effectiveArtifactsRoot: effectiveArtifactsRoot ?? null,
    artifactStore,
    androidBuildPipeline,
    ...(options.androidOutputFormat !== undefined
      ? { androidOutputFormat: options.androidOutputFormat }
      : {}),
    ...(options.androidBuildMode !== undefined
      ? { androidBuildMode: options.androidBuildMode }
      : {}),
    iosBuildPipeline,
    iosMetadataPort,
    env
  });

  // Optional Unity Editor Builder step for code_scene tasks (ADR-08 + P4-T10 per-task worktree-confined scene_job_path)
  const resolveUnityBuilderStep = (
    context: DispatchPortContext
  ): AuthorizedUnityBuilderStep | undefined => {
    if (context.claim.task.kind !== "code_scene" && options.sceneBuildJobPath === undefined) {
      return undefined;
    }
    return async (stepInput) => {
      const specRevision = await repos.specRevisions.getSpecRevisionById(
        stepInput.claim.task.specRevisionId
      );
      const taskDef = specRevision?.tasksDocument.tasks.find(
        (t) => t.id === stepInput.claim.task.taskKey
      );
      if (taskDef?.scene_job_path === undefined && options.sceneBuildJobPath === undefined) {
        return {
          status: "PASS",
          summary: "No per-task scene_job_path or CLI --scene-job configured; Unity builder step skipped.",
          receipts: [],
          errorSlice: null
        };
      }

      // Reject quarantined A2 baseline before invoking Unity Editor
      if (repos.sourceBaselines !== undefined) {
        const baseline = await repos.sourceBaselines.getVerifiedSourceBaselineByRevision(
          stepInput.claim.task.specRevisionId
        );
        if (baseline !== undefined) {
          const quarantines = await repos.sourceBaselines.listQuarantineEventsForRevision(
            stepInput.claim.task.specRevisionId
          );
          const activeQuar = quarantines.find((ev) => ev.baselineId === baseline.id);
          if (activeQuar !== undefined) {
            const msg = `[REL_BASELINE_INVALIDATED] Source baseline "${baseline.id}" is quarantined (${activeQuar.id}); refusing Unity scene builder execution.`;
            return {
              status: "BLOCKED",
              summary: msg,
              receipts: [],
              errorSlice: msg
            };
          }
        }
      }

      let resolvedJob: ReturnType<typeof resolveWorktreeConfinedSceneJob>;
      try {
        resolvedJob = resolveWorktreeConfinedSceneJob({
          worktreePath: stepInput.worktreePath,
          taskKey: stepInput.claim.task.taskKey,
          taskKind: stepInput.claim.task.kind,
          taskSceneJobPath: taskDef?.scene_job_path,
          fallbackCliSceneBuildJobPath: options.sceneBuildJobPath,
          unityProjectRelativePath
        });
      } catch (jobErr) {
        const errMsg = jobErr instanceof Error ? jobErr.message : String(jobErr);
        return {
          status: "BLOCKED",
          summary: errMsg,
          receipts: [],
          errorSlice: errMsg
        };
      }

      if (resolvedJob === undefined) {
        return {
          status: "PASS",
          summary: "No scene job configured.",
          receipts: [],
          errorSlice: null
        };
      }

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
        payload: resolvedJob.payload
      });
      let receipts: readonly TrustedUnityOperationReceipt[] = [];
      if (opResult.provenanceReceipt !== null) {
        const receiptValidation = provenanceAuthority.validateAndVerifyReceipts(
          [opResult.provenanceReceipt],
          {
            taskId: stepInput.claim.task.id,
            attemptId: stepInput.claim.attempt.id,
            specRevisionId: stepInput.claim.task.specRevisionId,
            worktreePath: stepInput.worktreePath
          }
        );
        if (!receiptValidation.ok) {
          const invalidMsg = `Untrusted or malformed Unity scene provenance receipt rejected: ${receiptValidation.rejectedReasons.join("; ")}`;
          return {
            status: "FAIL",
            summary: invalidMsg,
            receipts: [],
            errorSlice: invalidMsg
          };
        }
        receipts = receiptValidation.receipts;
      }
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

  const workerPortOptions = {
    unityEditorVersion:
      config.unity.editorVersion ?? project.unityEditorVersion ?? "unspecified",
    commitChanges: shouldCommit,
    ownerPid: process.pid,
    ownerHostname: hostname(),
    resolveAntigravityRequest: async (context: DispatchPortContext) => {
      if (context.claim.task.handler !== "antigravity") {
        return undefined;
      }
      const projectedScope = resolveScopedAllowlistForUnityProject(
        context.claim.task.scope,
        unityProjectRelativePath
      );
      const concreteFiles = projectedScope.filter(
        (p) => !p.includes("*") && !p.endsWith("/")
      );
      const specRevision = await repos.specRevisions.getSpecRevisionById(
        context.claim.task.specRevisionId
      );
      const taskDef = specRevision?.tasksDocument.tasks.find(
        (t) => t.id === context.claim.task.taskKey
      );
      const explicitEditKind =
        taskDef?.edit_kind === "text" || taskDef?.edit_kind === "logic"
          ? taskDef.edit_kind
          : undefined;
      return {
        targetFiles: concreteFiles.length > 0 ? concreteFiles : projectedScope.slice(0, 1),
        operation: "edit" as const,
        ...(explicitEditKind !== undefined ? { editKind: explicitEditKind } : {}),
        apply: options.dryRun !== true
      };
    },
    resolveUnityBuilderStep
  };

  const workerPortsBySlot = new Map<string, ReturnType<typeof createCodeSceneWorkerDispatchPorts>>();
  for (const [slotId, workerInstance] of statelessWorkersBySlot.entries()) {
    workerPortsBySlot.set(
      slotId,
      createCodeSceneWorkerDispatchPorts(workerInstance, workerPortOptions)
    );
  }

  const workerPorts =
    workerPortsBySlot.size > 0
      ? {
          codexWorker: {
            async executeCoreComplexTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome> {
              const slotPorts =
                workerPortsBySlot.get(context.claim.slot.slotId) ??
                [...workerPortsBySlot.values()][0]!;
              return slotPorts.codexWorker.executeCoreComplexTask(context);
            }
          },
          antigravityWorker: {
            async executeSmallLocalTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome> {
              const slotPorts =
                workerPortsBySlot.get(context.claim.slot.slotId) ??
                [...workerPortsBySlot.values()][0]!;
              return slotPorts.antigravityWorker.executeSmallLocalTask(context);
            }
          }
        }
      : undefined;

  const providerPreflight: ProviderAvailabilityPreflightPort =
    options.providerPreflight ?? {
      async checkProviderAvailability(
        checkInput: ProviderPreflightCheckInput
      ): Promise<ProviderPreflightCheckResult> {
        const checkedAtUtc = new Date().toISOString();
        const route = checkInput.routingDecision.targetRoute;
        if (route === "codex_sdk") {
          if (workerPorts === undefined) {
            return {
              available: false,
              provider: "codex_sdk",
              failureKind: "invalid_configuration",
              reason:
                "Codex worker port is unavailable because paths.worktreesRoot and paths.gitBaseBranch are not configured.",
              checkedAtUtc
            };
          }
          const codexCfg = config.providers.codex;
          if (codexCfg.model === undefined || codexCfg.model.trim().length === 0) {
            return {
              available: false,
              provider: "codex_sdk",
              failureKind: "invalid_configuration",
              reason: "Codex provider model is not configured (providers.codex.model).",
              checkedAtUtc
            };
          }
          if (codexCfg.endpoint !== undefined && codexCfg.endpoint.trim().length > 0) {
            try {
              const parsed = new URL(codexCfg.endpoint);
              if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                return {
                  available: false,
                  provider: "codex_sdk",
                  failureKind: "invalid_configuration",
                  reason: `Codex endpoint must use http or https protocol (found "${parsed.protocol}").`,
                  checkedAtUtc
                };
              }
            } catch {
              return {
                available: false,
                provider: "codex_sdk",
                failureKind: "invalid_configuration",
                reason: "Codex endpoint URL is malformed.",
                checkedAtUtc
              };
            }
          }
          if (codexCfg.apiKeySecretRef !== undefined) {
            const resolved = secretStores.resolve(
              codexCfg.apiKeySecretRef,
              "providers.codex.apiKeySecretRef",
              "worker_codex"
            );
            if (resolved.issue !== undefined) {
              return {
                available: false,
                provider: "codex_sdk",
                failureKind: "invalid_configuration",
                reason: resolved.issue.message,
                checkedAtUtc
              };
            }
          }
          return {
            available: true,
            provider: "codex_sdk",
            reason: "Codex provider configuration and secret prerequisites verified (0 LLM tokens).",
            checkedAtUtc
          };
        }

        if (route === "antigravity_mcp") {
          if (workerPorts === undefined) {
            return {
              available: false,
              provider: "antigravity_mcp",
              failureKind: "invalid_configuration",
              reason:
                "Antigravity worker port is unavailable because paths.worktreesRoot and paths.gitBaseBranch are not configured.",
              checkedAtUtc
            };
          }
          const agyCfg = config.providers.antigravity;
          const transport = agyCfg.bridgeTransport ?? "stdio";
          if (transport === "stdio") {
            if (antigravityStdio === undefined) {
              return {
                available: false,
                provider: "antigravity_mcp",
                failureKind: "invalid_configuration",
                reason:
                  "Antigravity stdio bridge command is not configured (providers.antigravity.bridgeCommand or FACTORY_ANTIGRAVITY_BRIDGE_COMMAND).",
                checkedAtUtc
              };
            }
          } else {
            if (agyCfg.bridgeEndpoint === undefined || agyCfg.bridgeEndpoint.trim().length === 0) {
              return {
                available: false,
                provider: "antigravity_mcp",
                failureKind: "invalid_configuration",
                reason: `Antigravity ${transport} transport requires providers.antigravity.bridgeEndpoint.`,
                checkedAtUtc
              };
            }
            try {
              const parsed = new URL(agyCfg.bridgeEndpoint);
              if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                return {
                  available: false,
                  provider: "antigravity_mcp",
                  failureKind: "invalid_configuration",
                  reason: `Antigravity bridgeEndpoint must use http or https protocol (found "${parsed.protocol}").`,
                  checkedAtUtc
                };
              }
            } catch {
              return {
                available: false,
                provider: "antigravity_mcp",
                failureKind: "invalid_configuration",
                reason: "Antigravity bridgeEndpoint URL is malformed.",
                checkedAtUtc
              };
            }
          }
          if (agyCfg.authTokenSecretRef !== undefined) {
            const resolved = secretStores.resolve(
              agyCfg.authTokenSecretRef,
              "providers.antigravity.authTokenSecretRef",
              "worker_antigravity"
            );
            if (resolved.issue !== undefined) {
              return {
                available: false,
                provider: "antigravity_mcp",
                failureKind: "invalid_configuration",
                reason: resolved.issue.message,
                checkedAtUtc
              };
            }
          }
          return {
            available: true,
            provider: "antigravity_mcp",
            reason: `Antigravity provider (${transport}) configuration verified (0 LLM tokens).`,
            checkedAtUtc
          };
        }

        if (route === "asset_pipeline") {
          if (worktreeManagersBySlot.size === 0) {
            return {
              available: false,
              provider: "asset_pipeline",
              failureKind: "invalid_configuration",
              reason:
                "Asset pipeline requires paths.worktreesRoot and paths.gitBaseBranch to be configured.",
              checkedAtUtc
            };
          }
          return {
            available: true,
            provider: "asset_pipeline",
            reason: "Deterministic asset pipeline prerequisites verified (0 LLM tokens).",
            checkedAtUtc
          };
        }

        if (route === "ci_build") {
          if (worktreeManagersBySlot.size === 0 || artifactStore === null) {
            return {
              available: false,
              provider: "ci_build",
              failureKind: "invalid_configuration",
              reason:
                "CI build requires configured worktree slots and an effective artifacts root.",
              checkedAtUtc
            };
          }
          return {
            available: true,
            provider: "ci_build",
            reason: "Deterministic CI build prerequisites verified (0 LLM tokens).",
            checkedAtUtc
          };
        }

        return {
          available: false,
          provider: route,
          failureKind: "unavailable",
          reason: `Unsupported dispatch route "${route}".`,
          checkedAtUtc
        };
      }
    };

  const dispatcher = new RuleBasedTaskDispatcher({
    repos,
    workflow,
    scheduler,
    leaseManager,
    providerPreflight,
    ...(worktreeManagersBySlot.size > 0
      ? {
          prepareExecutionSlots: async ({ actor }) => {
            await prepareWorktreeSlots(actor);
          }
        }
      : {}),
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
    multiProjectCoordinator,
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
    worktreeManagersBySlot,
    prepareWorktreeSlots,
    provenanceAuthority,
    guardrails,
    commitPolicy,
    unityAdapter,
    engineAdapterBoundary,
    staticCheckRunner,
    effectiveArtifactsRoot: artifactStore?.rootDirectory ?? null,
    artifactStore,
    androidBuildPipeline,
    iosBuildPipeline,
    assetPipeline,
    specGenerator,
    codexExecutor,
    antigravityExecutor,
    statelessWorker,
    providerPreflight,
    dispatcher,
    releaseSigner
  };
}
