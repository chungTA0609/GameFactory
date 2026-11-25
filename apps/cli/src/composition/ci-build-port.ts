import { hostname } from "node:os";
import { resolve } from "node:path";
import type { UnityAndroidOutputFormat } from "@game-factory/contracts";
import {
  assertValidCommitSha,
  ChildProcessGitRunner,
  createAuthoritativeInTxProvenanceValidator,
  createGitSourceBaselineInspector,
  createReleaseBaselineTier4bGuardHook,
  evaluateArtifactProvenanceValidity,
  loadAuthoritativeRevisionProvenanceContext,
  ReleaseGateError,
  RepositoryError,
  SchedulerError,
  verifyWorktreeSourceProvenance,
  type CiBuildDispatchPort,
  type DispatchedHandlerOutcome,
  type DispatchPortContext,
  type FactoryConfig,
  type FactoryRepositories,
  type FixedWorktreeManager,
  type GitCommandRunner,
  type LeaseClaimToken,
  type LeaseHeartbeatHandle,
  type LocalContentAddressedArtifactStore,
  type ProjectRecord,
  type ResourceLeaseManager,
  type ScopeDiffGuardrails,
  type SqlExecutor,
  type StaticCheckRunner,
  type WorkflowEngine,
  type DagScheduler
} from "@game-factory/core";
import type {
  AndroidBuildPipeline,
  AndroidBuildResult,
  IosBuildMetadataPort,
  IosBuildPipeline,
  IosProvisioningConfig
} from "@game-factory/integration-unity";
import { PerTaskConfigError, resolvePerTaskBuildProfile } from "./task-config.js";

export interface CiBuildDispatchPortDeps {
  readonly config: FactoryConfig;
  readonly project: ProjectRecord;
  readonly expectedRepoRoot: string;
  readonly db?: SqlExecutor;
  readonly repos: FactoryRepositories;
  readonly workflow: WorkflowEngine;
  readonly scheduler: DagScheduler;
  readonly leaseManager: ResourceLeaseManager;
  readonly worktreeManager: FixedWorktreeManager | null;
  readonly worktreeManagersBySlot: ReadonlyMap<string, FixedWorktreeManager>;
  readonly guardrails: ScopeDiffGuardrails;
  readonly staticCheckRunner: StaticCheckRunner;
  readonly effectiveArtifactsRoot: string | null;
  readonly artifactStore: LocalContentAddressedArtifactStore | null;
  readonly androidBuildPipeline: AndroidBuildPipeline;
  readonly androidOutputFormat?: UnityAndroidOutputFormat;
  readonly androidBuildMode?: "development" | "release_unsigned" | "release_candidate";
  readonly iosBuildPipeline?: IosBuildPipeline;
  readonly iosMetadataPort?: IosBuildMetadataPort;
  readonly iosProvisioning?: IosProvisioningConfig;
  readonly iosPlatformOverride?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Optional Git runner override for deterministic provenance verification tests. */
  readonly git?: GitCommandRunner;
  /** Optional isolation toggle (defaults to true in production). */
  readonly requireIsolatedWorktree?: boolean;
}

export interface PersistNonPromotedAndroidBuildAuditParams {
  readonly record: AndroidBuildResult;
  readonly buildStatus: "FAIL" | "BLOCKED" | "NOT_VERIFIED";
  readonly summary: string;
  readonly errorSlice: string | null;
  readonly gitCommitSha: string | null;
}

export interface PromoteVerifiedAndroidBuildParams {
  readonly record: AndroidBuildResult;
  readonly leaseClaim: LeaseClaimToken;
  readonly verifiedCommitSha: string;
  readonly verifiedBaselineId?: string | null;
}

/**
 * Deterministic CI Build Dispatch Port (`ROUTE_CI_BUILD`, 0 LLM) with verified
 * Git source provenance capture and pre/post-build source identity validation (P3H-002).
 */
export function createCiBuildDispatchPort(deps: CiBuildDispatchPortDeps): CiBuildDispatchPort {
  const {
    config,
    project,
    expectedRepoRoot,
    repos,
    workflow,
    scheduler,
    leaseManager,
    worktreeManager,
    worktreeManagersBySlot,
    guardrails,
    staticCheckRunner,
    effectiveArtifactsRoot,
    artifactStore,
    androidBuildPipeline,
    env
  } = deps;

  const persistNonPromotedAndroidBuildAudit = async (
    params: PersistNonPromotedAndroidBuildAuditParams
  ): Promise<void> => {
    const normalizedCommitSha =
      params.gitCommitSha !== null
        ? assertValidCommitSha(params.gitCommitSha, "non_promoted_build_git_commit_sha")
        : null;

    await repos.artifactsRelease.recordBuild({
      projectId: params.record.projectId,
      featureRecordId: params.record.featureRecordId,
      specRevisionId: params.record.specRevisionId,
      specRevision: params.record.specRevision,
      snapshotHash: params.record.snapshotHash,
      taskId: params.record.taskId,
      attemptId: params.record.attemptId,
      gitCommitSha: normalizedCommitSha,
      buildTarget: "android",
      outputFormat: params.record.outputFormat,
      unityVersion: params.record.unityEditorVersion,
      buildConfiguration: params.record.buildConfiguration,
      buildStatus: params.buildStatus,
      signingStatus: params.record.signingStatus,
      summary: params.summary,
      errorSlice: params.errorSlice,
      durationMs: params.record.durationMs,
      createdBy: "factory-cli-android-pipeline"
    });
  };

  const promoteVerifiedAndroidBuild = async (
    params: PromoteVerifiedAndroidBuildParams
  ): Promise<{ readonly buildRecordId: string; readonly artifactId: string }> => {
    if (params.record.status !== "PASS" || params.record.artifact === null) {
      throw new Error(
        `Cannot promote Android build artifact when build status is "${params.record.status}" or artifact is missing.`
      );
    }

    const verifiedCommitSha = assertValidCommitSha(
      params.verifiedCommitSha,
      "promoted_build_git_commit_sha"
    );

    const feature = await repos.projects.getFeatureById(params.record.featureRecordId);
    const featureSlug = feature?.featureId ?? params.record.featureRecordId;
    let storageBackend: "local_fs" | "object_storage" = "local_fs";
    let storageRef = params.record.artifact.filePath;
    let fileName = params.record.artifact.fileName;
    let byteLength = params.record.artifact.byteLength;
    let sha256 = params.record.artifact.sha256;

    if (artifactStore !== null) {
      const stored = await artifactStore.storeArtifactFile({
        projectKey: project.projectKey,
        featureId: featureSlug,
        artifactType: params.record.artifact.format,
        sourceFilePath: params.record.artifact.filePath,
        preferredFileName: params.record.artifact.fileName,
        expectedSha256: params.record.artifact.sha256
      });
      storageBackend = stored.storageBackend;
      storageRef = stored.storageRef;
      fileName = stored.fileName;
      byteLength = stored.byteLength;
      sha256 = stored.sha256;
    }

    const buildConfiguration = params.record.buildConfiguration;
    const promotionTier4bHook =
      repos.sourceBaselines !== undefined
        ? createReleaseBaselineTier4bGuardHook({
            sourceBaselines: repos.sourceBaselines,
            ...(params.verifiedBaselineId !== undefined
              ? { expectedBaselineId: params.verifiedBaselineId }
              : {})
          })
        : undefined;
    const promotionProvenanceValidator =
      repos.sourceBaselines !== undefined
        ? createAuthoritativeInTxProvenanceValidator({
            sourceBaselines: repos.sourceBaselines,
            projectId: params.record.projectId,
            featureRecordId: params.record.featureRecordId,
            specRevisionId: params.record.specRevisionId,
            ...(params.verifiedBaselineId !== undefined
              ? { expectedBaselineId: params.verifiedBaselineId }
              : {}),
            artifactTaskId: params.record.taskId,
            artifactAttemptId: params.record.attemptId,
            artifactGitCommitSha: verifiedCommitSha,
            requireNoContaminatedRevisionTasks: false
          })
        : undefined;

    const promoted = await repos.artifactsRelease.recordVerifiedBuildAndArtifact({
      requireActiveSpecRevision: true,
      ...(promotionTier4bHook !== undefined ? { tier4bLockHook: promotionTier4bHook } : {}),
      ...(promotionProvenanceValidator !== undefined
        ? { provenanceValidator: promotionProvenanceValidator }
        : {}),
      activeLease: {
        leaseId: params.leaseClaim.leaseId,
        projectId: params.leaseClaim.projectId,
        resourceType: params.leaseClaim.resourceType,
        resourceKey: params.leaseClaim.resourceKey,
        slotId: params.leaseClaim.slotId,
        holderId: params.leaseClaim.holderId,
        fencingToken: params.leaseClaim.fencingToken,
        taskId: params.leaseClaim.taskId,
        attemptId: params.leaseClaim.attemptId
      },
      build: {
        projectId: params.record.projectId,
        featureRecordId: params.record.featureRecordId,
        specRevisionId: params.record.specRevisionId,
        specRevision: params.record.specRevision,
        snapshotHash: params.record.snapshotHash,
        taskId: params.record.taskId,
        attemptId: params.record.attemptId,
        gitCommitSha: verifiedCommitSha,
        buildTarget: "android",
        outputFormat: params.record.outputFormat,
        unityVersion: params.record.unityEditorVersion,
        buildConfiguration,
        buildStatus: "PASS",
        signingStatus: params.record.signingStatus,
        summary: params.record.summary,
        errorSlice: params.record.errorSlice,
        durationMs: params.record.durationMs,
        createdBy: "factory-cli-android-pipeline"
      },
      artifact: {
        projectId: params.record.projectId,
        featureRecordId: params.record.featureRecordId,
        specRevisionId: params.record.specRevisionId,
        specRevision: params.record.specRevision,
        snapshotHash: params.record.snapshotHash,
        taskId: params.record.taskId,
        attemptId: params.record.attemptId,
        gitCommitSha: verifiedCommitSha,
        artifactType: params.record.artifact.format,
        storageBackend,
        storageRef,
        fileName,
        byteLength,
        sha256,
        buildTarget: "android",
        unityVersion: params.record.unityEditorVersion,
        buildConfiguration,
        signingStatus: params.record.signingStatus,
        metadata: {
          sourcePath: params.record.artifact.filePath,
          modifiedAtUtc: params.record.artifact.modifiedAtUtc,
          unityUseCustomKeystore: false,
          buildConfiguration,
          ...(params.verifiedBaselineId !== undefined && params.verifiedBaselineId !== null
            ? { baselineId: params.verifiedBaselineId }
            : {})
        },
        createdBy: "factory-cli-android-pipeline"
      }
    });

    return {
      buildRecordId: promoted.build.id,
      artifactId: promoted.artifact.id
    };
  };

  return {
    async executeCiBuildTask(context: DispatchPortContext): Promise<DispatchedHandlerOutcome> {
      const slotWorktreeManager =
        worktreeManagersBySlot.get(context.claim.slot.slotId) ?? worktreeManager;
      if (slotWorktreeManager === null) {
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

      const { claim, featureId, actor } = context;
      let heartbeat: LeaseHeartbeatHandle | undefined;
      let leaseReleased = false;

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
        heartbeat.assertHealthy();

        const unityProjectInWorktree = slotWorktreeManager.resolveVerifiedUnityProjectPath();
        const specRevisionRecord = await repos.specRevisions.getSpecRevisionById(
          claim.task.specRevisionId
        );
        const buildTaskDef = specRevisionRecord?.tasksDocument.tasks.find(
          (t) => t.id === claim.task.taskKey
        );

        let resolvedBuildProfile: ReturnType<typeof resolvePerTaskBuildProfile>;
        try {
          resolvedBuildProfile = resolvePerTaskBuildProfile({
            taskKey: claim.task.taskKey,
            taskBuildProfile: buildTaskDef?.build_profile,
            ...(deps.androidOutputFormat !== undefined
              ? { fallbackAndroidOutputFormat: deps.androidOutputFormat }
              : {}),
            ...(deps.androidBuildMode !== undefined
              ? { fallbackAndroidBuildMode: deps.androidBuildMode }
              : {})
          });
        } catch (profileErr) {
          const profileCode =
            profileErr instanceof PerTaskConfigError
              ? profileErr.code
              : "P4T10_INVALID_BUILD_PROFILE";
          const profileReason =
            profileErr instanceof Error ? profileErr.message : String(profileErr);
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: profileReason,
            errorSlice: profileReason
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: profileReason
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: profileReason,
            errorCode: profileCode,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: { artifactPromoted: false, llmTokensUsed: 0 }
          };
        }

        const outputFormat: UnityAndroidOutputFormat =
          resolvedBuildProfile.target === "android"
            ? (resolvedBuildProfile.outputFormat as UnityAndroidOutputFormat)
            : (deps.androidOutputFormat ?? "apk");
        const androidBuildMode = resolvedBuildProfile.buildMode;
        const developmentBuild = resolvedBuildProfile.developmentBuild;
        const buildConfiguration: "development" | "release_candidate" =
          resolvedBuildProfile.buildConfiguration;

        // Pre-build non-mutating Static Check & worktree cleanliness check (FRR-009)
        const preBuildStaticCheck = await staticCheckRunner.run({
          worktreePath: branchPrep.worktreePath,
          unityProjectPath: unityProjectInWorktree,
          taskScope: claim.task.scope,
          projectId: claim.slot.projectId,
          featureRecordId: claim.slot.featureRecordId,
          specRevisionId: claim.task.specRevisionId,
          taskId: claim.task.id,
          taskKey: claim.task.taskKey,
          attemptId: started.attempt.id,
          actor,
          requireUnityCompile: false,
          errorSliceMaxBytes: config.budgets.errorSliceMaxBytes ?? 4096,
          abortSignal: heartbeat.signal
        });
        heartbeat.assertHealthy();

        const preBuildDirty =
          preBuildStaticCheck.guardrailEvaluation.diff.allChangedPaths.length > 0;
        if (preBuildStaticCheck.overallOutcome !== "PASS" || preBuildDirty) {
          const reason = preBuildDirty
            ? `Refusing ci_build: worktree has unexpected dirty/untracked file(s) before build (${preBuildStaticCheck.guardrailEvaluation.diff.allChangedPaths.slice(0, 5).join(", ")}).`
            : `Pre-build Static Check failed (${preBuildStaticCheck.overallOutcome}): ${preBuildStaticCheck.summary}`;
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: reason,
            errorSlice: preBuildStaticCheck.diagnostics?.formattedPayload ?? reason
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: reason
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: reason,
            errorCode: preBuildDirty ? "CI_BUILD_DIRTY_WORKTREE" : "GRD_DIFF_VIOLATION",
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: { artifactPromoted: false, llmTokensUsed: 0 }
          };
        }

        // Pre-build source provenance verification directly against the on-disk worktree (P3H-002).
        const preBuildProvenance = await verifyWorktreeSourceProvenance({
          worktreePath: branchPrep.worktreePath,
          expectedRepoRoot,
          requireIsolatedWorktree: deps.requireIsolatedWorktree ?? true,
          expectedBranch: branchPrep.branchName,
          expectedCommitSha: branchPrep.beforeTaskRef,
          requireCleanTree: true,
          ...(deps.git !== undefined ? { git: deps.git } : {})
        });
        heartbeat.assertHealthy();

        if (!preBuildProvenance.ok) {
          const reason = `Refusing ci_build: pre-build source provenance verification failed (${preBuildProvenance.errorCode}): ${preBuildProvenance.reason}`;
          try {
            await repos.artifactsRelease.recordBuild({
              projectId: claim.slot.projectId,
              featureRecordId: claim.slot.featureRecordId,
              specRevisionId: claim.task.specRevisionId,
              specRevision: claim.specRevision,
              snapshotHash: claim.snapshotHash,
              taskId: started.task.id,
              attemptId: started.attempt.id,
              gitCommitSha: null,
              buildTarget: "android",
              outputFormat,
              unityVersion: config.unity.editorVersion ?? null,
              buildConfiguration,
              buildStatus: "BLOCKED",
              signingStatus: "debug_internal",
              summary: reason,
              errorSlice: reason,
              durationMs: 0,
              createdBy: "factory-cli-android-pipeline"
            });
          } catch {
            // Preserve fail-closed blocking even if non-authoritative audit telemetry write fails.
          }
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: reason,
            errorSlice: reason
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: reason
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: reason,
            errorCode: preBuildProvenance.errorCode,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: "BLOCKED",
              outputFormat,
              androidBuildMode,
              buildConfiguration,
              signingStatus: "debug_internal",
              artifactPromoted: false,
              llmTokensUsed: 0
            }
          };
        }

        const verifiedPreBuildCommitSha = preBuildProvenance.commitSha;

        const outputDir = resolve(
          effectiveArtifactsRoot ?? resolve(project.repoRoot, ".factory-artifacts"),
          "staging-builds",
          project.projectKey,
          featureId,
          started.attempt.id
        );

        // Resolve optional explicit Unity build scene list from the immutable spec revision (P3I-009).
        // P4-T09 P1-01 + P4-T10 pre-build gate: verify active spec revision, accepted
        // non-quarantined A2 source baseline, and effective source lineage strictly BEFORE
        // launching external Android or iOS build work.
        let verifiedBaselineId: string | null = null;
        if (repos.sourceBaselines !== undefined) {
          let preBuildGateErrorCode: string | null = null;
          let preBuildGateReason = "";
          try {
            if (deps.db === undefined) {
              throw new ReleaseGateError(
                "REL_SOURCE_IDENTITY_MISMATCH",
                "Cannot run authoritative pre-build A2 baseline & lineage verification without database executor."
              );
            }
            const featureRecord = await repos.projects.getFeatureById(claim.slot.featureRecordId);
            if (featureRecord === undefined || specRevisionRecord === undefined) {
              throw new ReleaseGateError(
                "REL_SOURCE_IDENTITY_MISMATCH",
                `Cannot verify A2 source baseline: feature "${claim.slot.featureRecordId}" or spec revision "${claim.task.specRevisionId}" was not found.`
              );
            }
            const revProvenance = await loadAuthoritativeRevisionProvenanceContext({
              db: deps.db,
              repos,
              projectId: claim.slot.projectId,
              featureRecordId: claim.slot.featureRecordId,
              specRevisionId: claim.task.specRevisionId,
              targetTaskId: claim.task.id
            });
            const worktreeGitInspector = createGitSourceBaselineInspector(
              deps.git ?? new ChildProcessGitRunner(),
              branchPrep.worktreePath
            );
            const preBuildEval = await evaluateArtifactProvenanceValidity({
              artifact: {
                id: `prebuild:${started.attempt.id}`,
                projectId: claim.slot.projectId,
                featureRecordId: claim.slot.featureRecordId,
                specRevisionId: claim.task.specRevisionId,
                specRevision: claim.specRevision,
                snapshotHash: claim.snapshotHash,
                taskId: started.task.id,
                attemptId: started.attempt.id,
                gitCommitSha: verifiedPreBuildCommitSha,
                artifactType: resolvedBuildProfile.outputFormat,
                sha256: claim.snapshotHash
              },
              feature: featureRecord,
              revision: specRevisionRecord,
              baseline: revProvenance.baseline,
              quarantineEvents: revProvenance.quarantineEvents,
              priorRevisionBaselines: revProvenance.priorRevisionBaselines,
              specApprovalStatus: revProvenance.specApprovalStatus,
              gitInspector: worktreeGitInspector,
              tasks: revProvenance.tasks,
              attempts: revProvenance.attempts,
              directUpstreamTaskIds: revProvenance.directUpstreamTaskIds
            });
            if (!preBuildEval.valid) {
              preBuildGateErrorCode = preBuildEval.errorCode ?? "REL_BASELINE_UNVERIFIED";
              preBuildGateReason = preBuildEval.reason;
            } else {
              verifiedBaselineId = preBuildEval.baselineId;
            }
          } catch (gateErr) {
            preBuildGateErrorCode =
              gateErr instanceof ReleaseGateError
                ? gateErr.code
                : "REL_SOURCE_IDENTITY_MISMATCH";
            preBuildGateReason = gateErr instanceof Error ? gateErr.message : String(gateErr);
          }

          if (preBuildGateErrorCode !== null) {
            const gateSummary = `Refusing ci_build before Unity launch (${preBuildGateErrorCode}): ${preBuildGateReason}`;
            try {
              await repos.artifactsRelease.recordBuild({
                projectId: claim.slot.projectId,
                featureRecordId: claim.slot.featureRecordId,
                specRevisionId: claim.task.specRevisionId,
                specRevision: claim.specRevision,
                snapshotHash: claim.snapshotHash,
                taskId: started.task.id,
                attemptId: started.attempt.id,
                gitCommitSha: verifiedPreBuildCommitSha,
                buildTarget: resolvedBuildProfile.target,
                outputFormat: resolvedBuildProfile.outputFormat,
                unityVersion: config.unity.editorVersion ?? null,
                buildConfiguration,
                buildStatus: "BLOCKED",
                signingStatus: "unsigned",
                summary: gateSummary,
                errorSlice: gateSummary,
                durationMs: 0,
                createdBy:
                  resolvedBuildProfile.target === "ios"
                    ? "factory-cli-ios-pipeline"
                    : "factory-cli-android-pipeline"
              });
            } catch {
              // Preserve primary pre-build gate failure if audit telemetry write fails.
            }
            await workflow.recordFailure({
              taskId: started.task.id,
              attemptId: started.attempt.id,
              expectedSpecRevisionId: claim.task.specRevisionId,
              expectedFromState: "Running",
              actor,
              failureReason: gateSummary,
              errorSlice: gateSummary
            });
            const resolved = await workflow.resolveFailedTask({
              taskId: started.task.id,
              failedAttemptId: started.attempt.id,
              expectedSpecRevisionId: claim.task.specRevisionId,
              expectedSpecRevision: claim.specRevision,
              expectedSnapshotHash: claim.snapshotHash,
              actor,
              recoverable: false,
              forceBlockReason: gateSummary
            });
            return {
              status: "BLOCKED",
              finalTaskState: resolved.task.currentState,
              summary: gateSummary,
              errorCode: preBuildGateErrorCode,
              leaseAlreadyReleased: false,
              humanReviewCompleted: false,
              metadata: {
                buildStatus: "BLOCKED",
                buildTarget: resolvedBuildProfile.target,
                outputFormat: resolvedBuildProfile.outputFormat,
                androidBuildMode,
                buildConfiguration,
                signingStatus: "unsigned",
                artifactPromoted: false,
                llmTokensUsed: 0
              }
            };
          }
        }

        const explicitBuildScenes =
          buildTaskDef?.scenes !== undefined && buildTaskDef.scenes.length > 0
            ? buildTaskDef.scenes
            : undefined;

        // P4-T10 / P4-DEC-006 Option A: iOS build_profile routing with verified 40-hex gitCommitSha
        // threaded through iosMetadataPort and honest DEFERRED_PLATFORM_UNAVAILABLE on Windows.
        if (resolvedBuildProfile.target === "ios") {
          const iosOutBase = resolve(outputDir, "ios");
          const iosRes =
            deps.iosBuildPipeline !== undefined
              ? await deps.iosBuildPipeline.buildOptionalIosIpa({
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
                  xcodeExportDirectory: resolve(iosOutBase, "xcode"),
                  archiveOutputPath: resolve(iosOutBase, "archive", "Unity-iPhone.xcarchive"),
                  ipaOutputDirectory: resolve(iosOutBase, "ipa"),
                  releaseChannel: "internal-qa",
                  provisioning: deps.iosProvisioning ?? {
                    bundleIdentifier: "com.gamefactory.deferred",
                    exportMethod: "development",
                    signingStyle: "manual"
                  },
                  releaseSigningGate: {
                    async verifyReleaseSigningAuthorized() {
                      return {
                        allowed: false,
                        errorCode: "REL_APPROVAL_MISSING",
                        reason:
                          "Production iOS signing is strictly gated behind explicit human release approval."
                      };
                    }
                  },
                  ...(explicitBuildScenes !== undefined ? { scenes: explicitBuildScenes } : {}),
                  development: developmentBuild,
                  allowOverwrite: true,
                  ...(deps.iosPlatformOverride !== undefined
                    ? { platformOverride: deps.iosPlatformOverride }
                    : {}),
                  gitCommitSha: verifiedPreBuildCommitSha,
                  ...(deps.iosMetadataPort !== undefined
                    ? { metadataPort: deps.iosMetadataPort }
                    : {}),
                  env
                })
              : null;

          const iosDeferred =
            iosRes === null || iosRes.status === "DEFERRED_PLATFORM_UNAVAILABLE";
          const iosSummary =
            iosRes?.summary ??
            "Optional iOS IPA pipeline deferred: macOS/Xcode runner unavailable on this host.";
          const iosErrorCode = iosDeferred
            ? "DEFERRED_PLATFORM_UNAVAILABLE"
            : iosRes.errorCode ?? "IOS_BUILD_BLOCKED";

          if (iosRes === null && deps.iosMetadataPort !== undefined) {
            await deps.iosMetadataPort.recordIosBuild({
              status: "DEFERRED_PLATFORM_UNAVAILABLE",
              executed: false,
              exitCode: null,
              terminationKind: null,
              errorCode: "IOS_PLATFORM_UNAVAILABLE",
              summary: iosSummary,
              projectId: claim.slot.projectId,
              featureRecordId: claim.slot.featureRecordId,
              specRevisionId: claim.task.specRevisionId,
              specRevision: claim.specRevision,
              snapshotHash: claim.snapshotHash,
              taskId: started.task.id,
              taskKey: claim.task.taskKey,
              attemptId: started.attempt.id,
              gitCommitSha: verifiedPreBuildCommitSha,
              buildConfiguration,
              targetPlatform: "ios",
              optionalPipeline: true,
              blocksAndroidMvp: false,
              signingStatus: "unsigned",
              published: false,
              publishAuthorizationRequired: true,
              humanReviewCompleted: false,
              toolchain: {
                overallStatus: "DEFERRED_PLATFORM_UNAVAILABLE",
                hostPlatform: deps.iosPlatformOverride ?? process.platform,
                checkedAtUtc: new Date().toISOString(),
                components: [],
                reasons: [iosSummary]
              },
              unityExportOperation: null,
              archivePath: null,
              ipaArtifact: null,
              startedAtUtc: new Date().toISOString(),
              finishedAtUtc: new Date().toISOString(),
              durationMs: 0
            });
          }

          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: iosSummary,
            errorSlice: iosSummary
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: iosSummary
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: iosSummary,
            errorCode: iosErrorCode,
            commitSha: verifiedPreBuildCommitSha,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: iosRes?.status ?? "DEFERRED_PLATFORM_UNAVAILABLE",
              buildTarget: "ios",
              outputFormat: "ipa",
              buildMode: resolvedBuildProfile.buildMode,
              buildConfiguration,
              gitCommitSha: verifiedPreBuildCommitSha,
              baselineId: verifiedBaselineId,
              platformDeferred: iosDeferred,
              artifactPromoted: false,
              llmTokensUsed: 0
            }
          };
        }

        // Execute build WITHOUT premature product_artifacts registration or artifact store promotion (V2R-001).
        // Authoritative persistence is deferred until post-build heartbeat, active lease fencing,
        // worktree cleanliness, and post-build source provenance checks all pass.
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
          ...(explicitBuildScenes !== undefined ? { scenes: explicitBuildScenes } : {}),
          development: developmentBuild,
          allowOverwrite: true,
          env
        });

        // Post-build heartbeat and active lease fencing verification BEFORE any build/artifact promotion or workflow transition (V2R-001 / FRR-009)
        let leaseStillHealthy = !heartbeat.failed;
        if (leaseStillHealthy) {
          try {
            heartbeat.assertHealthy();
            await leaseManager.assertLeaseFencingValid(heartbeat.currentClaim);
          } catch {
            leaseStillHealthy = false;
          }
        }
        if (!leaseStillHealthy) {
          const leaseLostMsg = `Lease heartbeat or fencing token lost during ci_build task "${claim.task.taskKey}"; blocking artifact promotion and Human Review.`;
          try {
            await persistNonPromotedAndroidBuildAudit({
              record: buildRes,
              buildStatus: "BLOCKED",
              summary: leaseLostMsg,
              errorSlice: leaseLostMsg,
              gitCommitSha: verifiedPreBuildCommitSha
            });
          } catch {
            // Preserve failure handling even if non-authoritative audit telemetry write fails.
          }
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: leaseLostMsg,
            errorSlice: leaseLostMsg
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: leaseLostMsg
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: leaseLostMsg,
            errorCode: "WKR_LEASE_LOST",
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: buildRes.status,
              outputFormat,
              androidBuildMode,
              signingStatus: buildRes.signingStatus,
              artifactPromoted: false,
              llmTokensUsed: 0
            }
          };
        }

        if (buildRes.status !== "PASS" || buildRes.artifact === null) {
          const nonPassStatus: "FAIL" | "BLOCKED" | "NOT_VERIFIED" =
            buildRes.status === "BLOCKED"
              ? "BLOCKED"
              : buildRes.status === "NOT_VERIFIED"
                ? "NOT_VERIFIED"
                : "FAIL";
          const failureSummary =
            buildRes.status === "PASS" && buildRes.artifact === null
              ? "Android build reported PASS without a verified output artifact; refusing promotion."
              : buildRes.summary;
          try {
            await persistNonPromotedAndroidBuildAudit({
              record: buildRes,
              buildStatus: nonPassStatus,
              summary: failureSummary,
              errorSlice: buildRes.errorSlice ?? failureSummary,
              gitCommitSha: verifiedPreBuildCommitSha
            });
          } catch {
            // Do not mask primary build failure if audit persistence fails.
          }
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: failureSummary,
            errorSlice: buildRes.errorSlice ?? failureSummary
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: failureSummary
          });
          return {
            status: nonPassStatus === "BLOCKED" ? "BLOCKED" : "FAILED",
            finalTaskState: resolved.task.currentState,
            summary: failureSummary,
            errorCode: buildRes.errorCode ?? "ANDROID_ARTIFACT_MISSING",
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: nonPassStatus,
              outputFormat,
              androidBuildMode,
              signingStatus: buildRes.signingStatus,
              artifactPromoted: false,
              llmTokensUsed: 0
            }
          };
        }

        // Verify build output stayed outside the Git worktree (no unexpected tracked/untracked mutations).
        const postBuildDiff = await guardrails.inspectWorktreeDiff(branchPrep.worktreePath);
        if (postBuildDiff.allChangedPaths.length > 0) {
          const dirtyAfterMsg = `ci_build mutated Git worktree unexpectedly (${postBuildDiff.allChangedPaths.slice(0, 5).join(", ")}); refusing artifact promotion and non-mutating build Static Check PASS.`;
          try {
            await persistNonPromotedAndroidBuildAudit({
              record: buildRes,
              buildStatus: "BLOCKED",
              summary: dirtyAfterMsg,
              errorSlice: dirtyAfterMsg,
              gitCommitSha: null
            });
          } catch {
            // Preserve dirty-worktree rejection even if non-authoritative audit write fails.
          }
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: dirtyAfterMsg,
            errorSlice: dirtyAfterMsg
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: dirtyAfterMsg
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: dirtyAfterMsg,
            errorCode: "CI_BUILD_DIRTY_WORKTREE",
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: "BLOCKED",
              outputFormat,
              androidBuildMode,
              signingStatus: buildRes.signingStatus,
              artifactPromoted: false,
              llmTokensUsed: 0
            }
          };
        }

        // Verify build result belongs to the exact dispatched task attempt and that on-disk
        // Git worktree identity (repo, branch, HEAD commit, cleanliness) remained unchanged during the build (P3H-002).
        const attemptMismatch =
          buildRes.projectId !== claim.slot.projectId ||
          buildRes.featureRecordId !== claim.slot.featureRecordId ||
          buildRes.specRevisionId !== claim.task.specRevisionId ||
          buildRes.taskId !== started.task.id ||
          buildRes.attemptId !== started.attempt.id;

        if (attemptMismatch) {
          const mismatchMsg = `Refusing Android artifact promotion: build result ownership (${buildRes.taskId}/${buildRes.attemptId}) disagrees with active task attempt (${started.task.id}/${started.attempt.id}).`;
          try {
            await persistNonPromotedAndroidBuildAudit({
              record: {
                ...buildRes,
                projectId: claim.slot.projectId,
                featureRecordId: claim.slot.featureRecordId,
                specRevisionId: claim.task.specRevisionId,
                specRevision: claim.specRevision,
                snapshotHash: claim.snapshotHash,
                taskId: started.task.id,
                attemptId: started.attempt.id
              },
              buildStatus: "BLOCKED",
              summary: mismatchMsg,
              errorSlice: mismatchMsg,
              gitCommitSha: null
            });
          } catch {
            // Preserve mismatch blocking even if non-authoritative audit telemetry write fails.
          }
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: mismatchMsg,
            errorSlice: mismatchMsg
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: mismatchMsg
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: mismatchMsg,
            errorCode: "CI_BUILD_PROVENANCE_MISMATCH",
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: "BLOCKED",
              outputFormat,
              androidBuildMode,
              signingStatus: buildRes.signingStatus,
              artifactPromoted: false,
              llmTokensUsed: 0
            }
          };
        }

        const postBuildProvenance = await verifyWorktreeSourceProvenance({
          worktreePath: branchPrep.worktreePath,
          expectedRepoRoot,
          requireIsolatedWorktree: deps.requireIsolatedWorktree ?? true,
          expectedBranch: branchPrep.branchName,
          expectedCommitSha: verifiedPreBuildCommitSha,
          requireCleanTree: true,
          ...(deps.git !== undefined ? { git: deps.git } : {})
        });
        if (!postBuildProvenance.ok) {
          const postProvenanceMsg = `Refusing Android artifact promotion: post-build source provenance check failed (${postBuildProvenance.errorCode}): ${postBuildProvenance.reason}`;
          try {
            await persistNonPromotedAndroidBuildAudit({
              record: buildRes,
              buildStatus: "BLOCKED",
              summary: postProvenanceMsg,
              errorSlice: postProvenanceMsg,
              gitCommitSha: null
            });
          } catch {
            // Preserve provenance blocking even if non-authoritative audit telemetry write fails.
          }
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: postProvenanceMsg,
            errorSlice: postProvenanceMsg
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: postProvenanceMsg
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: postProvenanceMsg,
            errorCode: postBuildProvenance.errorCode,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: "BLOCKED",
              outputFormat,
              androidBuildMode,
              signingStatus: buildRes.signingStatus,
              artifactPromoted: false,
              llmTokensUsed: 0
            }
          };
        }

        const verifiedCommitSha = postBuildProvenance.commitSha;

        // Authoritative promotion boundary (V2R-001 + P3H-002):
        // Re-verify active lease fencing immediately before storage copy and atomically inside
        // the PostgreSQL transaction that inserts build_records + product_artifacts with verified gitCommitSha.
        let promotedBuild: { readonly buildRecordId: string; readonly artifactId: string };
        try {
          heartbeat.assertHealthy();
          await leaseManager.assertLeaseFencingValid(heartbeat.currentClaim);
          promotedBuild = await promoteVerifiedAndroidBuild({
            record: buildRes,
            leaseClaim: heartbeat.currentClaim,
            verifiedCommitSha,
            verifiedBaselineId
          });
        } catch (promotionError) {
          const isLeaseError =
            (promotionError instanceof RepositoryError &&
              promotionError.code === "DB_LEASE_CONFLICT") ||
            (promotionError instanceof SchedulerError &&
              (promotionError.code === "SCH_LEASE_EXPIRED" ||
                promotionError.code === "SCH_STALE_LEASE_FENCING"));
          const promotionErrorCode = isLeaseError
            ? "WKR_LEASE_LOST"
            : promotionError instanceof ReleaseGateError
              ? promotionError.code
              : promotionError instanceof RepositoryError
                ? promotionError.code
                : "CI_BUILD_PROMOTION_FAILED";
          const promotionMsg = `Refused authoritative Android artifact promotion for "${claim.task.taskKey}": ${promotionError instanceof Error ? promotionError.message : "artifact promotion failed"}`;
          try {
            // Preserve separate non-authoritative build attempt audit record without registering product_artifacts (V3R-002).
            await persistNonPromotedAndroidBuildAudit({
              record: buildRes,
              buildStatus: "BLOCKED",
              summary: promotionMsg,
              errorSlice: promotionMsg,
              gitCommitSha: verifiedCommitSha
            });
          } catch {
            // Preserve promotion failure handling even if non-authoritative audit telemetry write fails.
          }
          await workflow.recordFailure({
            taskId: started.task.id,
            attemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedFromState: "Running",
            actor,
            failureReason: promotionMsg,
            errorSlice: promotionMsg
          });
          const resolved = await workflow.resolveFailedTask({
            taskId: started.task.id,
            failedAttemptId: started.attempt.id,
            expectedSpecRevisionId: claim.task.specRevisionId,
            expectedSpecRevision: claim.specRevision,
            expectedSnapshotHash: claim.snapshotHash,
            actor,
            recoverable: false,
            forceBlockReason: promotionMsg
          });
          return {
            status: "BLOCKED",
            finalTaskState: resolved.task.currentState,
            summary: promotionMsg,
            errorCode: promotionErrorCode,
            leaseAlreadyReleased: false,
            humanReviewCompleted: false,
            metadata: {
              buildStatus: "BLOCKED",
              outputFormat,
              androidBuildMode,
              buildConfiguration: buildRes.buildConfiguration,
              signingStatus: buildRes.signingStatus,
              artifactPromoted: false,
              llmTokensUsed: 0
            }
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
          commitSha: verifiedCommitSha,
          requireCommittedSha: false
        });

        await heartbeat.stop();
        heartbeat = undefined;
        await leaseManager.releaseClaimedLease(claim.slot.lease, actor);
        leaseReleased = true;

        return {
          status: "HUMAN_REVIEW_PENDING",
          finalTaskState: reviewReady.task.currentState,
          summary: `Internal Android ${outputFormat.toUpperCase()} (${androidBuildMode}) build PASSED (${buildRes.artifact?.fileName ?? "artifact"}, sha256=${buildRes.artifact?.sha256.slice(0, 12) ?? "n/a"}...) and entered Human Review.`,
          commitSha: verifiedCommitSha,
          leaseAlreadyReleased: true,
          humanReviewCompleted: false,
          metadata: {
            buildRecordId: promotedBuild.buildRecordId,
            artifactId: promotedBuild.artifactId,
            gitCommitSha: verifiedCommitSha,
            artifactPromoted: true,
            outputFormat,
            androidBuildMode,
            buildConfiguration: buildRes.buildConfiguration,
            signingStatus: buildRes.signingStatus,
            artifactSha256: buildRes.artifact.sha256,
            productionSigned: false,
            published: false,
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
}
