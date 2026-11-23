import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_GUARDRAIL_POLICY,
  LocalContentAddressedArtifactStore,
  ScopeDiffGuardrails,
  StaticCheckRunner
} from "@game-factory/core";
import { createCiBuildDispatchPort } from "../dist/index.js";

const SNAPSHOT_HASH = "e2b21457a115328d75c8c0add7e95c6683501bcf3d343cf7d02765d6b7fc0a0c";
const TARGET_SCENE = "Assets/Scenes/Phase2IntegrationValidation.unity";

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function createIntegrationFixture() {
  const root = mkdtempSync(join(tmpdir(), "gf-cli-p3h002-"));
  const primaryRepo = join(root, "primary-repo");
  const worktreeDir = join(root, "worktrees", "slot-1");
  const artifactsRoot = join(root, "artifacts");

  mkdirSync(primaryRepo, { recursive: true });
  mkdirSync(join(root, "worktrees"), { recursive: true });
  mkdirSync(artifactsRoot, { recursive: true });

  runGit(["init", "-b", "main"], primaryRepo);
  runGit(["config", "user.name", "Factory Test"], primaryRepo);
  runGit(["config", "user.email", "test@gamefactory.local"], primaryRepo);

  writeFileSync(join(primaryRepo, ".gitignore"), "unity/Library/\nunity/Temp/\n", "utf8");
  mkdirSync(join(primaryRepo, "unity", "Assets", "Scripts"), { recursive: true });
  mkdirSync(join(primaryRepo, "unity", "Assets", "Scenes"), { recursive: true });
  mkdirSync(join(primaryRepo, "unity", "ProjectSettings"), { recursive: true });
  writeFileSync(
    join(primaryRepo, "unity", "ProjectSettings", "ProjectVersion.txt"),
    "m_EditorVersion: 6000.3.28f1\n",
    "utf8"
  );
  writeFileSync(
    join(primaryRepo, "unity", "Assets", "Scripts", "ItemInteractionLabel.cs"),
    "// main baseline\n",
    "utf8"
  );
  writeFileSync(
    join(primaryRepo, "unity", "Assets", "Scenes", "Phase2IntegrationValidation.unity"),
    "%YAML 1.1\n",
    "utf8"
  );
  runGit(["add", "."], primaryRepo);
  runGit(["commit", "-m", "chore: primary main baseline"], primaryRepo);
  const mainHead = runGit(["rev-parse", "HEAD"], primaryRepo);

  // Create isolated linked worktree on feat/phase3-integration-probe with a distinct commit.
  runGit(
    ["worktree", "add", "-b", "feat/phase3-integration-probe", worktreeDir, "main"],
    primaryRepo
  );
  writeFileSync(
    join(worktreeDir, "unity", "Assets", "Scripts", "ItemInteractionLabel.cs"),
    "// approved feature commit\n",
    "utf8"
  );
  runGit(["add", "unity/Assets/Scripts/ItemInteractionLabel.cs"], worktreeDir);
  runGit(["commit", "-m", "feat: approved single-file edit"], worktreeDir);
  const featureHead = runGit(["rev-parse", "HEAD"], worktreeDir);

  assert.notEqual(featureHead, mainHead);

  return {
    root,
    primaryRepo,
    worktreeDir,
    unityProjectInWorktree: join(worktreeDir, "unity"),
    artifactsRoot,
    mainHead,
    featureHead,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function buildHarness(fixture, options = {}) {
  const promotedCalls = [];
  const recordedBuilds = [];
  const workflowCalls = [];
  const buildPipelineCalls = [];
  let leaseReleased = false;

  const projectId = "63cc4a54-884b-4ecf-83ac-8aca652fc24a";
  const featureRecordId = "43b1d383-8973-44e3-be3c-739d65760017";
  const specRevisionId = "cb71d16e-5c48-40df-8f48-1552a9455ae3";
  const taskId = "e68597db-569f-4d12-8f5e-78e39ed0e71e";
  const attemptId = "e38e3352-6e91-4105-b83d-b109ee40aa48";

  const leaseClaim = {
    leaseId: "845ac2be-ce7b-438c-865b-0825159a1c17",
    projectId,
    resourceType: "unity_editor",
    resourceKey: "slot-1",
    slotId: "slot-1",
    holderId: "test-runner",
    fencingToken: 10,
    taskId,
    attemptId
  };

  const claim = {
    specRevision: "rev-0007",
    snapshotHash: SNAPSHOT_HASH,
    reviewGateMode: "per_task",
    slot: {
      slotId: "slot-1",
      projectId,
      featureRecordId,
      lease: leaseClaim
    },
    task: {
      id: taskId,
      taskKey: "P3_PROBE_ANDROID_DEV_BUILD",
      projectId,
      featureRecordId,
      specRevisionId,
      kind: "build",
      complexity: "deterministic",
      handler: "ci_build",
      scope: [
        "unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs",
        "unity/Assets/Editor/FactoryBuilder.cs",
        "unity/Assets/Scenes/**"
      ],
      currentState: "Ready"
    },
    attempt: {
      id: attemptId,
      taskRunId: "6249d71e-39bf-4107-bef3-6a1868cf7dcb",
      taskId,
      specRevisionId,
      attemptNumber: 1,
      attemptKind: "initial",
      state: "Ready"
    }
  };

  const guardrails = new ScopeDiffGuardrails({
    policy: DEFAULT_GUARDRAIL_POLICY,
    unityProjectRelativePath: "unity"
  });

  const staticCheckRunner = new StaticCheckRunner({ guardrails });
  const artifactStore = new LocalContentAddressedArtifactStore(fixture.artifactsRoot);

  const mockWorktreeManager = {
    slotId: "slot-1",
    worktreePath: fixture.worktreeDir,
    resolveVerifiedUnityProjectPath() {
      return fixture.unityProjectInWorktree;
    },
    async prepareTaskOnFeatureBranch() {
      return {
        slotId: "slot-1",
        worktreePath: fixture.worktreeDir,
        unityProjectPath: fixture.unityProjectInWorktree,
        unityLibraryPath: join(fixture.unityProjectInWorktree, "Library"),
        branchName: options.branchName ?? "feat/phase3-integration-probe",
        beforeTaskRef: options.beforeTaskRef ?? fixture.featureHead,
        lease: leaseClaim
      };
    }
  };

  const repos = {
    projects: {
      async getFeatureById() {
        return {
          id: featureRecordId,
          projectId,
          featureId: "phase3-integration-probe"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return {
          id: specRevisionId,
          tasksDocument: {
            tasks: [
              {
                id: "P3_PROBE_ANDROID_DEV_BUILD",
                scenes: [TARGET_SCENE]
              }
            ]
          }
        };
      }
    },
    artifactsRelease: {
      async recordBuild(input) {
        recordedBuilds.push(input);
        return {
          id: `build-audit-${recordedBuilds.length}`,
          ...input,
          createdAt: "2026-11-23T08:00:00.000Z"
        };
      },
      async recordVerifiedBuildAndArtifact(input) {
        promotedCalls.push(input);
        return {
          build: {
            id: `build-promoted-${promotedCalls.length}`,
            ...input.build,
            createdAt: "2026-11-23T08:00:00.000Z"
          },
          artifact: {
            id: `artifact-promoted-${promotedCalls.length}`,
            ...input.artifact,
            createdAt: "2026-11-23T08:00:00.000Z"
          }
        };
      }
    }
  };

  const workflow = {
    async recordFailure(input) {
      workflowCalls.push({ method: "recordFailure", input });
      return { task: { ...claim.task, currentState: "Failed" } };
    },
    async resolveFailedTask(input) {
      workflowCalls.push({ method: "resolveFailedTask", input });
      return { task: { ...claim.task, currentState: "Blocked" } };
    },
    async enterStaticCheck(input) {
      workflowCalls.push({ method: "enterStaticCheck", input });
    },
    async recordStaticCheckPass(input) {
      workflowCalls.push({ method: "recordStaticCheckPass", input });
    },
    async completeStaticCheckPass(input) {
      workflowCalls.push({ method: "completeStaticCheckPass", input });
      return { task: { ...claim.task, currentState: "Human Review" } };
    }
  };

  const scheduler = {
    defaultLeaseTtlMs: 300_000,
    async startClaimedTask() {
      return {
        task: { ...claim.task, currentState: "Running" },
        attempt: { ...claim.attempt, state: "Running" }
      };
    }
  };

  const leaseManager = {
    startLeaseHeartbeat(lease) {
      const controller = new AbortController();
      return {
        currentClaim: lease,
        failed: false,
        signal: controller.signal,
        assertHealthy() {},
        async stop() {}
      };
    },
    async assertLeaseFencingValid() {},
    async releaseClaimedLease() {
      leaseReleased = true;
    }
  };

  const androidBuildPipeline = {
    async buildInternalAndroid(request) {
      buildPipelineCalls.push(request);
      if (options.onBuild) {
        return options.onBuild(request, {
          projectId,
          featureRecordId,
          specRevisionId,
          taskId,
          attemptId
        });
      }

      mkdirSync(request.outputDirectory, { recursive: true });
      const apkFile = join(request.outputDirectory, "p3_probe_android_dev_build-rev-0007-internal.apk");
      const bytes = Buffer.from("PK\x03\x04SYNTHETIC_DEBUG_APK_PAYLOAD");
      writeFileSync(apkFile, bytes);

      return {
        status: "PASS",
        errorCode: null,
        summary: "Simulated PASS Android debug build",
        errorSlice: null,
        projectId,
        featureRecordId,
        specRevisionId,
        specRevision: "rev-0007",
        snapshotHash: SNAPSHOT_HASH,
        taskId,
        attemptId,
        outputFormat: "apk",
        unityEditorVersion: "6000.3.28f1",
        developmentBuild: true,
        buildConfiguration: "development",
        signingStatus: "debug_internal",
        productionSigned: false,
        published: false,
        durationMs: 250,
        artifact: {
          filePath: apkFile,
          fileName: "p3_probe_android_dev_build-rev-0007-internal.apk",
          format: "apk",
          byteLength: bytes.length,
          sha256: sha256Buffer(bytes),
          modifiedAtUtc: "2026-11-23T08:00:00.000Z"
        }
      };
    }
  };

  const ciBuildPort = createCiBuildDispatchPort({
    config: {
      unity: { editorVersion: "6000.3.28f1" },
      budgets: { errorSliceMaxBytes: 4096 }
    },
    project: {
      id: projectId,
      projectKey: "gamefactory-integration",
      repoRoot: fixture.primaryRepo,
      unityProjectPath: join(fixture.primaryRepo, "unity")
    },
    expectedRepoRoot: fixture.primaryRepo,
    repos,
    workflow,
    scheduler,
    leaseManager,
    worktreeManager: mockWorktreeManager,
    worktreeManagersBySlot: new Map([["slot-1", mockWorktreeManager]]),
    guardrails,
    staticCheckRunner,
    effectiveArtifactsRoot: fixture.artifactsRoot,
    artifactStore,
    androidBuildPipeline,
    androidOutputFormat: "apk",
    androidBuildMode: "development",
    env: {}
  });

  return {
    ciBuildPort,
    claim,
    promotedCalls,
    recordedBuilds,
    workflowCalls,
    buildPipelineCalls,
    isLeaseReleased: () => leaseReleased
  };
}

test("P3H-002 composition: successful Android build persists verified worktree HEAD into BOTH build_records and product_artifacts", async () => {
  const fixture = createIntegrationFixture();
  try {
    const h = buildHarness(fixture);
    const outcome = await h.ciBuildPort.executeCiBuildTask({
      claim: h.claim,
      featureId: "phase3-integration-probe",
      actor: "p3h002-test"
    });

    assert.equal(outcome.status, "HUMAN_REVIEW_PENDING");
    assert.equal(outcome.finalTaskState, "Human Review");
    assert.equal(outcome.commitSha, fixture.featureHead);
    assert.equal(outcome.metadata.gitCommitSha, fixture.featureHead);
    assert.equal(outcome.metadata.artifactPromoted, true);
    assert.equal(outcome.metadata.signingStatus, "debug_internal");
    assert.equal(outcome.metadata.productionSigned, false);
    assert.equal(outcome.metadata.published, false);
    assert.equal(h.isLeaseReleased(), true);

    assert.equal(h.buildPipelineCalls.length, 1);
    assert.deepEqual(h.buildPipelineCalls[0].scenes, [TARGET_SCENE]);

    assert.equal(h.promotedCalls.length, 1, "Must promote exactly once");
    assert.equal(h.recordedBuilds.length, 0, "Non-promoted audit must not run on PASS");

    const promotedArg = h.promotedCalls[0];
    assert.equal(promotedArg.build.gitCommitSha, fixture.featureHead);
    assert.equal(promotedArg.artifact.gitCommitSha, fixture.featureHead);
    assert.notEqual(promotedArg.build.gitCommitSha, fixture.mainHead);
    assert.equal(promotedArg.build.buildStatus, "PASS");
    assert.equal(promotedArg.build.signingStatus, "debug_internal");
    assert.equal(promotedArg.artifact.signingStatus, "debug_internal");

    // Verify promoted APK actually landed in the temp content-addressed store.
    const storedPath = join(fixture.artifactsRoot, ...promotedArg.artifact.storageRef.split("/"));
    assert.equal(existsSync(storedPath), true);

    const staticPass = h.workflowCalls.find((c) => c.method === "completeStaticCheckPass");
    assert.equal(staticPass.input.commitSha, fixture.featureHead);
  } finally {
    fixture.cleanup();
  }
});

test("P3H-002 composition: ignored Unity Library/ writes during build do not cause false provenance failures", async () => {
  const fixture = createIntegrationFixture();
  try {
    const h = buildHarness(fixture, {
      onBuild(request, ids) {
        // Simulate Unity mutating its ignored Library/ cache during build.
        mkdirSync(join(fixture.unityProjectInWorktree, "Library"), { recursive: true });
        writeFileSync(
          join(fixture.unityProjectInWorktree, "Library", "ShaderCache.db"),
          "unity-cache-update",
          "utf8"
        );

        mkdirSync(request.outputDirectory, { recursive: true });
        const apkFile = join(request.outputDirectory, "dev.apk");
        const bytes = Buffer.from("PK\x03\x04APK_WITH_LIBRARY_CACHE");
        writeFileSync(apkFile, bytes);

        return {
          status: "PASS",
          errorCode: null,
          summary: "PASS with ignored Library/ cache",
          errorSlice: null,
          ...ids,
          specRevision: "rev-0007",
          snapshotHash: SNAPSHOT_HASH,
          outputFormat: "apk",
          unityEditorVersion: "6000.3.28f1",
          developmentBuild: true,
          buildConfiguration: "development",
          signingStatus: "debug_internal",
          productionSigned: false,
          published: false,
          durationMs: 180,
          artifact: {
            filePath: apkFile,
            fileName: "dev.apk",
            format: "apk",
            byteLength: bytes.length,
            sha256: sha256Buffer(bytes),
            modifiedAtUtc: "2026-11-23T08:00:00.000Z"
          }
        };
      }
    });

    const outcome = await h.ciBuildPort.executeCiBuildTask({
      claim: h.claim,
      featureId: "phase3-integration-probe",
      actor: "p3h002-test"
    });

    assert.equal(outcome.status, "HUMAN_REVIEW_PENDING");
    assert.equal(h.promotedCalls.length, 1);
    assert.equal(h.promotedCalls[0].build.gitCommitSha, fixture.featureHead);
    assert.equal(h.promotedCalls[0].artifact.gitCommitSha, fixture.featureHead);
  } finally {
    fixture.cleanup();
  }
});

test("P3H-002 composition: pre-build commit mismatch fails closed BEFORE build without fabricating provenance", async () => {
  const fixture = createIntegrationFixture();
  try {
    // Supply Control Plane main HEAD as a stale/wrong beforeTaskRef.
    const h = buildHarness(fixture, { beforeTaskRef: fixture.mainHead });
    const outcome = await h.ciBuildPort.executeCiBuildTask({
      claim: h.claim,
      featureId: "phase3-integration-probe",
      actor: "p3h002-test"
    });

    assert.equal(outcome.status, "BLOCKED");
    assert.equal(outcome.errorCode, "CI_BUILD_PROVENANCE_MISMATCH");
    assert.equal(outcome.metadata.artifactPromoted, false);
    assert.equal(h.buildPipelineCalls.length, 0, "Unity build must NOT execute on pre-build mismatch");
    assert.equal(h.promotedCalls.length, 0, "Must NEVER promote artifact on pre-build mismatch");
    assert.equal(h.recordedBuilds.length, 1);
    assert.equal(h.recordedBuilds[0].buildStatus, "BLOCKED");
    assert.equal(h.recordedBuilds[0].gitCommitSha, null, "Must not fabricate a commit SHA");
  } finally {
    fixture.cleanup();
  }
});

test("P3H-002 composition: mid-build HEAD commit change fails closed after build and refuses artifact promotion", async () => {
  const fixture = createIntegrationFixture();
  try {
    const h = buildHarness(fixture, {
      onBuild(request, ids) {
        // Simulate an unexpected commit advancing HEAD during build execution.
        writeFileSync(
          join(fixture.worktreeDir, "unity", "Assets", "Scripts", "ItemInteractionLabel.cs"),
          "// mutated during build\n",
          "utf8"
        );
        runGit(["add", "unity/Assets/Scripts/ItemInteractionLabel.cs"], fixture.worktreeDir);
        runGit(["commit", "-m", "rogue mid-build commit"], fixture.worktreeDir);

        mkdirSync(request.outputDirectory, { recursive: true });
        const apkFile = join(request.outputDirectory, "rogue.apk");
        const bytes = Buffer.from("PK\x03\x04ROGUE_APK");
        writeFileSync(apkFile, bytes);

        return {
          status: "PASS",
          errorCode: null,
          summary: "Build reported PASS despite mid-build commit",
          errorSlice: null,
          ...ids,
          specRevision: "rev-0007",
          snapshotHash: SNAPSHOT_HASH,
          outputFormat: "apk",
          unityEditorVersion: "6000.3.28f1",
          developmentBuild: true,
          buildConfiguration: "development",
          signingStatus: "debug_internal",
          productionSigned: false,
          published: false,
          durationMs: 200,
          artifact: {
            filePath: apkFile,
            fileName: "rogue.apk",
            format: "apk",
            byteLength: bytes.length,
            sha256: sha256Buffer(bytes),
            modifiedAtUtc: "2026-11-23T08:00:00.000Z"
          }
        };
      }
    });

    const outcome = await h.ciBuildPort.executeCiBuildTask({
      claim: h.claim,
      featureId: "phase3-integration-probe",
      actor: "p3h002-test"
    });

    assert.equal(outcome.status, "BLOCKED");
    assert.equal(outcome.errorCode, "CI_BUILD_PROVENANCE_MISMATCH");
    assert.equal(outcome.metadata.artifactPromoted, false);
    assert.equal(h.promotedCalls.length, 0, "Must NEVER promote artifact when HEAD changed mid-build");
    assert.equal(h.recordedBuilds.length, 1);
    assert.equal(h.recordedBuilds[0].buildStatus, "BLOCKED");
    assert.equal(h.recordedBuilds[0].gitCommitSha, null);
    assert.match(h.recordedBuilds[0].summary, /post-build source provenance check failed/i);
  } finally {
    fixture.cleanup();
  }
});

test("P3H-002 composition: unexpected tracked modification during build fails closed without promoting artifact", async () => {
  const fixture = createIntegrationFixture();
  try {
    const h = buildHarness(fixture, {
      onBuild(request, ids) {
        writeFileSync(
          join(fixture.worktreeDir, "unity", "Assets", "Scripts", "ItemInteractionLabel.cs"),
          "// dirty tracked edit during build\n",
          "utf8"
        );
        mkdirSync(request.outputDirectory, { recursive: true });
        const apkFile = join(request.outputDirectory, "dirty.apk");
        const bytes = Buffer.from("PK\x03\x04DIRTY_APK");
        writeFileSync(apkFile, bytes);

        return {
          status: "PASS",
          errorCode: null,
          summary: "Build PASS with dirty worktree",
          errorSlice: null,
          ...ids,
          specRevision: "rev-0007",
          snapshotHash: SNAPSHOT_HASH,
          outputFormat: "apk",
          unityEditorVersion: "6000.3.28f1",
          developmentBuild: true,
          buildConfiguration: "development",
          signingStatus: "debug_internal",
          productionSigned: false,
          published: false,
          durationMs: 150,
          artifact: {
            filePath: apkFile,
            fileName: "dirty.apk",
            format: "apk",
            byteLength: bytes.length,
            sha256: sha256Buffer(bytes),
            modifiedAtUtc: "2026-11-23T08:00:00.000Z"
          }
        };
      }
    });

    const outcome = await h.ciBuildPort.executeCiBuildTask({
      claim: h.claim,
      featureId: "phase3-integration-probe",
      actor: "p3h002-test"
    });

    assert.equal(outcome.status, "BLOCKED");
    assert.equal(outcome.errorCode, "CI_BUILD_DIRTY_WORKTREE");
    assert.equal(h.promotedCalls.length, 0);
    assert.equal(h.recordedBuilds.length, 1);
    assert.equal(h.recordedBuilds[0].buildStatus, "BLOCKED");
    assert.equal(h.recordedBuilds[0].gitCommitSha, null);
  } finally {
    fixture.cleanup();
  }
});

test("P3H-002 composition: failed/blocked builds preserve verified pre-build commit SHA, keep diagnostics, and never promote duplicate artifacts", async () => {
  const fixture = createIntegrationFixture();
  try {
    const diagnosticSlice = "[unity_batchmode/error] No scenes specified in build payload.";
    const h = buildHarness(fixture, {
      onBuild(_request, ids) {
        return {
          status: "BLOCKED",
          errorCode: "UNITY_BUILD_BLOCKED",
          summary: "No scenes specified in build payload.",
          errorSlice: diagnosticSlice,
          ...ids,
          specRevision: "rev-0007",
          snapshotHash: SNAPSHOT_HASH,
          outputFormat: "apk",
          unityEditorVersion: "6000.3.28f1",
          developmentBuild: true,
          buildConfiguration: "development",
          signingStatus: "debug_internal",
          productionSigned: false,
          published: false,
          durationMs: 90,
          artifact: null
        };
      }
    });

    // Execute twice to verify repeated failure handling never promotes artifacts.
    const first = await h.ciBuildPort.executeCiBuildTask({
      claim: h.claim,
      featureId: "phase3-integration-probe",
      actor: "p3h002-test"
    });
    const second = await h.ciBuildPort.executeCiBuildTask({
      claim: h.claim,
      featureId: "phase3-integration-probe",
      actor: "p3h002-test"
    });

    assert.equal(first.status, "BLOCKED");
    assert.equal(second.status, "BLOCKED");
    assert.equal(first.metadata.artifactPromoted, false);
    assert.equal(second.metadata.artifactPromoted, false);
    assert.equal(h.promotedCalls.length, 0);
    assert.equal(h.recordedBuilds.length, 2);

    for (const rec of h.recordedBuilds) {
      assert.equal(rec.buildStatus, "BLOCKED");
      assert.equal(rec.gitCommitSha, fixture.featureHead);
      assert.equal(rec.errorSlice, diagnosticSlice);
      assert.equal(rec.signingStatus, "debug_internal");
    }
  } finally {
    fixture.cleanup();
  }
});
