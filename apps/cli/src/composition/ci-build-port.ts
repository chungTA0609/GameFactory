import { hostname } from "node:os";
import { resolve } from "node:path";
import type { UnityAndroidOutputFormat } from "@game-factory/contracts";
import {
  assertValidCommitSha,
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
  type StaticCheckRunner,
  type WorkflowEngine,
  type DagScheduler
} from "@game-factory/core";
import type { AndroidBuildPipeline, AndroidBuildResult } from "@game-factory/integration-unity";

export interface CiBuildDispatchPortDeps {
  readonly config: FactoryConfig;
  readonly project: ProjectRecord;
  readonly expectedRepoRoot: string;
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
    const promoted = await repos.artifactsRelease.recordVerifiedBuildAndArtifact({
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
          buildConfiguration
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
        const outputFormat: UnityAndroidOutputFormat = deps.androidOutputFormat ?? "apk";
        const androidBuildMode = deps.androidBuildMode ?? "development";
        const developmentBuild = androidBuildMode === "development";
        const buildConfiguration: "development" | "release_candidate" = developmentBuild
          ? "development"
          : "release_candidate";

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
        const specRevisionRecord = await repos.specRevisions.getSpecRevisionById(
          claim.task.specRevisionId
        );
        const buildTaskDef = specRevisionRecord?.tasksDocument.tasks.find(
          (t) => t.id === claim.task.taskKey
        );
        const explicitBuildScenes =
          buildTaskDef?.scenes !== undefined && buildTaskDef.scenes.length > 0
            ? buildTaskDef.scenes
            : undefined;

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
            verifiedCommitSha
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
