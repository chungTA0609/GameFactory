import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AndroidBuildPipeline,
  UnityCliAdapter,
  buildAndroidJobDescriptor,
  parseAndVerifyFactoryBuilderResult
} from "../dist/index.js";

const TARGET_SCENE = "Assets/Scenes/Phase2IntegrationValidation.unity";

function createTempUnityFixture() {
  const root = mkdtempSync(join(tmpdir(), "gf-unity-p3i009-"));
  const worktreeRoot = join(root, "worktree");
  const unityRoot = join(worktreeRoot, "unity");
  mkdirSync(join(unityRoot, "Assets", "Scenes"), { recursive: true });
  mkdirSync(join(unityRoot, "Assets", "Editor"), { recursive: true });
  mkdirSync(join(unityRoot, "ProjectSettings"), { recursive: true });

  writeFileSync(
    join(unityRoot, "ProjectSettings", "ProjectVersion.txt"),
    "m_EditorVersion: 6000.3.28f1\n",
    "utf8"
  );
  writeFileSync(
    join(unityRoot, "Assets", "Scenes", "Phase2IntegrationValidation.unity"),
    "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n",
    "utf8"
  );
  writeFileSync(
    join(unityRoot, "Assets", "Editor", "FactoryBuilder.cs"),
    "// fixture editor builder\n",
    "utf8"
  );

  // Create an outside directory + file for symlink/junction escape tests.
  const outsideDir = join(root, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "Escaped.unity"), "%YAML 1.1\n", "utf8");

  return {
    root,
    worktreeRoot,
    unityRoot,
    outsideDir,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test("P3I-009 Unity runner: accepts existing in-scope scene and multiple ordered scenes", () => {
  const fixture = createTempUnityFixture();
  try {
    writeFileSync(
      join(fixture.unityRoot, "Assets", "Scenes", "Boot.unity"),
      "%YAML 1.1\n",
      "utf8"
    );
    writeFileSync(
      join(fixture.unityRoot, "Assets", "Scenes", "Gameplay.unity"),
      "%YAML 1.1\n",
      "utf8"
    );

    const singleDesc = buildAndroidJobDescriptor({
      invocationId: "inv-single-1",
      expectedProjectVersion: "6000.3.28f1",
      canonicalProjectRoot: fixture.unityRoot,
      projectRelativePath: "unity",
      taskScope: ["unity/Assets/Scenes/**"],
      payload: {
        outputPath: join(fixture.root, "out.apk"),
        outputFormat: "apk",
        scenes: [TARGET_SCENE],
        development: true
      }
    });

    assert.deepEqual(singleDesc.buildAndroid.scenes, [TARGET_SCENE]);
    assert.equal(singleDesc.buildAndroid.outputFormat, "apk");
    assert.equal(singleDesc.buildAndroid.development, true);
    assert.equal(singleDesc.buildAndroid.forceDebugSigningOnly, true);

    const ordered = ["Assets/Scenes/Boot.unity", "Assets/Scenes/Gameplay.unity"];
    const multiDesc = buildAndroidJobDescriptor({
      invocationId: "inv-multi-1",
      expectedProjectVersion: "6000.3.28f1",
      canonicalProjectRoot: fixture.unityRoot,
      projectRelativePath: "unity",
      taskScope: ["unity/Assets/Scenes/**"],
      payload: {
        outputPath: join(fixture.root, "out-multi.apk"),
        outputFormat: "apk",
        scenes: ordered,
        development: true
      }
    });
    assert.deepEqual(multiDesc.buildAndroid.scenes, ordered);

    // Undefined scenes preserves empty array for EditorBuildSettings fallback.
    const fallbackDesc = buildAndroidJobDescriptor({
      invocationId: "inv-fallback-1",
      expectedProjectVersion: "6000.3.28f1",
      canonicalProjectRoot: fixture.unityRoot,
      projectRelativePath: "unity",
      taskScope: ["unity/Assets/Scenes/**"],
      payload: {
        outputPath: join(fixture.root, "out-fallback.apk"),
        outputFormat: "apk",
        development: true
      }
    });
    assert.deepEqual(fallbackDesc.buildAndroid.scenes, []);
  } finally {
    fixture.cleanup();
  }
});

test("P3I-009 Unity runner: rejects missing scene, out-of-scope scene, symlink/junction escape, duplicates, and malformed inputs", () => {
  const fixture = createTempUnityFixture();
  try {
    const baseArgs = {
      invocationId: "inv-val-1",
      expectedProjectVersion: "6000.3.28f1",
      canonicalProjectRoot: fixture.unityRoot,
      projectRelativePath: "unity",
      taskScope: ["unity/Assets/Scenes/**"]
    };

    // Missing scene on disk
    assert.throws(
      () =>
        buildAndroidJobDescriptor({
          ...baseArgs,
          payload: {
            outputPath: join(fixture.root, "out.apk"),
            outputFormat: "apk",
            scenes: ["Assets/Scenes/DoesNotExist.unity"]
          }
        }),
      /does not exist as a regular file/
    );

    // Out-of-scope scene
    assert.throws(
      () =>
        buildAndroidJobDescriptor({
          ...baseArgs,
          taskScope: ["unity/Assets/OtherScenes/**"],
          payload: {
            outputPath: join(fixture.root, "out.apk"),
            outputFormat: "apk",
            scenes: [TARGET_SCENE]
          }
        }),
      /falls outside authorized task scope/
    );

    // Symlink / Windows junction escape outside Assets/
    const linkDir = join(fixture.unityRoot, "Assets", "Scenes", "LinkedEscape");
    symlinkSync(
      fixture.outsideDir,
      linkDir,
      process.platform === "win32" ? "junction" : "dir"
    );
    assert.throws(
      () =>
        buildAndroidJobDescriptor({
          ...baseArgs,
          payload: {
            outputPath: join(fixture.root, "out.apk"),
            outputFormat: "apk",
            scenes: ["Assets/Scenes/LinkedEscape/Escaped.unity"]
          }
        }),
      /symbolic link|symlink|junction|escapes|canonical|UNITY_JOB_INVALID/i
    );

    // Duplicate scenes
    assert.throws(
      () =>
        buildAndroidJobDescriptor({
          ...baseArgs,
          payload: {
            outputPath: join(fixture.root, "out.apk"),
            outputFormat: "apk",
            scenes: [TARGET_SCENE, TARGET_SCENE]
          }
        }),
      /Duplicate build scene/
    );

    // Invalid syntax / traversal / bad extension / URI
    for (const badScene of [
      "",
      "   ",
      "Assets/Scenes/NotAScene.txt",
      "C:/Assets/Scenes/Phase2IntegrationValidation.unity",
      "Assets/Scenes/../Phase2IntegrationValidation.unity",
      "file:///Assets/Scenes/Phase2IntegrationValidation.unity"
    ]) {
      assert.throws(
        () =>
          buildAndroidJobDescriptor({
            ...baseArgs,
            payload: {
              outputPath: join(fixture.root, "out.apk"),
              outputFormat: "apk",
              scenes: [badScene]
            }
          }),
        /UNITY_JOB_INVALID|Unity|Build scene|Asset/i
      );
    }

    // Malformed FactoryBuilder result JSON rejected fail-closed
    const malformed = parseAndVerifyFactoryBuilderResult("{not valid json", {
      invocationId: "inv-bad-json",
      operation: "build_android"
    });
    assert.equal(malformed.ok, false);
  } finally {
    fixture.cleanup();
  }
});

test("P3I-009 payload serialization: AndroidBuildPipeline -> UnityCliAdapter serializes exact -factoryJobFile JSON and fails closed on missing scenes", async () => {
  const fixture = createTempUnityFixture();
  const stagingDir = join(fixture.root, "staging");
  mkdirSync(stagingDir, { recursive: true });

  let capturedRawJobText = null;
  let capturedJobJson = null;

  try {
    const mockProcessRunner = {
      async run(executable, args) {
        const argv = Array.isArray(args) ? args : (executable?.args ?? []);
        const jobIdx = argv.indexOf("-factoryJobFile");
        const resultIdx = argv.indexOf("-factoryResultFile");
        const invIdx = argv.indexOf("-factoryInvocationId");
        assert.ok(jobIdx >= 0 && resultIdx >= 0 && invIdx >= 0, "Expected FactoryBuilder CLI flags");

        const jobPath = argv[jobIdx + 1];
        const resultPath = argv[resultIdx + 1];
        const invocationId = argv[invIdx + 1];
        capturedRawJobText = readFileSync(jobPath, "utf8");
        capturedJobJson = JSON.parse(capturedRawJobText);

        const scenes = capturedJobJson.buildAndroid.scenes;
        if (!Array.isArray(scenes) || scenes.length === 0) {
          writeFileSync(
            resultPath,
            JSON.stringify({
              schemaVersion: "1.0",
              invocationId,
              operation: "build_android",
              status: "BLOCKED",
              succeeded: false,
              unityVersion: "6000.3.28f1",
              projectPath: fixture.unityRoot,
              summary:
                "No scenes specified in build payload and EditorBuildSettings.scenes has no enabled scenes.",
              errors: [
                "No scenes specified in build payload and EditorBuildSettings.scenes has no enabled scenes."
              ],
              warnings: [],
              outputs: [],
              buildTargetSupport: []
            })
          );
          return {
            executed: true,
            exitCode: 1,
            stdout: "",
            stderr: "",
            timedOut: false,
            aborted: false,
            terminationKind: "non_zero_exit",
            durationMs: 10
          };
        }

        const outPath = capturedJobJson.buildAndroid.outputPath;
        writeFileSync(outPath, Buffer.from("PK\x03\x04SIMULATED_FIXTURE_APK"));
        writeFileSync(
          resultPath,
          JSON.stringify({
            schemaVersion: "1.0",
            invocationId,
            operation: "build_android",
            status: "PASS",
            succeeded: true,
            unityVersion: "6000.3.28f1",
            projectPath: fixture.unityRoot,
            summary: "Simulated Unity BuildAndroid PASS",
            errors: [],
            warnings: [],
            outputs: [{ path: outPath, assetGuid: "", action: "built", metaPath: "" }],
            buildTargetSupport: [{ target: "android", supported: true, detail: "mocked" }]
          })
        );
        return {
          executed: true,
          exitCode: 0,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
          terminationKind: "succeeded",
          durationMs: 12
        };
      }
    };

    const fakeUnityExe = join(fixture.root, "fake-unity-editor");
    writeFileSync(fakeUnityExe, "not-executed", "utf8");

    const adapter = new UnityCliAdapter(
      {
        unityExecutablePath: fakeUnityExe,
        expectedEditorVersion: "6000.3.28f1",
        batchmodeTimeoutMs: 60_000
      },
      {
        processRunner: mockProcessRunner,
        processDetector: {
          async findActiveUnityProcesses() {
            return { probeReliable: true, activeProcesses: [] };
          }
        },
        specAuthorizer: {
          async verifyApprovedSpecRevision() {
            return { approved: true };
          }
        },
        leaseAuthorizer: {
          async verifyActiveLease() {
            return { valid: true };
          }
        }
      }
    );

    const fakeAndroidSdk = join(fixture.root, "fake-android-sdk");
    const fakeAndroidNdk = join(fakeAndroidSdk, "ndk", "27.0.0");
    const fakeJdk = join(fixture.root, "fake-jdk");
    mkdirSync(fakeAndroidNdk, { recursive: true });
    mkdirSync(fakeJdk, { recursive: true });

    const mockToolchainRunner = {
      async run() {
        return {
          executed: true,
          exitCode: 0,
          stdout: "openjdk version \"17.0.0\"\n",
          stderr: "",
          timedOut: false,
          aborted: false,
          terminationKind: "succeeded",
          durationMs: 1
        };
      }
    };

    const fakeEnv = {
      ANDROID_HOME: fakeAndroidSdk,
      ANDROID_NDK_HOME: fakeAndroidNdk,
      JAVA_HOME: fakeJdk
    };

    const pipeline = new AndroidBuildPipeline({
      unityAdapter: adapter,
      processRunner: mockToolchainRunner
    });

    const auth = {
      mode: "authorized_task",
      projectId: "63cc4a54-884b-4ecf-83ac-8aca652fc24a",
      featureRecordId: "43b1d383-8973-44e3-be3c-739d65760017",
      specRevisionId: "00000000-0000-0000-0000-000000000007",
      specRevision: "rev-0007",
      expectedSnapshotHash: "a".repeat(64),
      taskId: "00000000-0000-0000-0000-000000000008",
      taskKey: "P3_PROBE_ANDROID_DEV_BUILD",
      attemptId: "00000000-0000-0000-0000-000000000009",
      slotId: "slot-1",
      worktreePath: fixture.worktreeRoot,
      leaseId: "00000000-0000-0000-0000-000000000010",
      holderId: "test-holder",
      fencingToken: 10,
      actor: "regression-test",
      taskScope: [
        "unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs",
        "unity/Assets/Editor/FactoryBuilder.cs",
        "unity/Assets/Scenes/**"
      ]
    };

    const passResult = await pipeline.buildInternalAndroid({
      worktreePath: fixture.worktreeRoot,
      unityProjectPath: fixture.unityRoot,
      unityExecutablePath: fakeUnityExe,
      expectedEditorVersion: "6000.3.28f1",
      authorization: auth,
      outputDirectory: stagingDir,
      outputFormat: "apk",
      scenes: [TARGET_SCENE],
      development: true,
      allowOverwrite: true,
      runPreBuildCompileCheck: false,
      env: fakeEnv
    });

    assert.equal(passResult.status, "PASS", `${passResult.errorCode}: ${passResult.summary}`);
    assert.equal(passResult.signingStatus, "debug_internal");
    assert.equal(passResult.productionSigned, false);
    assert.equal(passResult.published, false);
    assert.ok(typeof capturedRawJobText === "string" && capturedRawJobText.includes(TARGET_SCENE));
    assert.equal(capturedJobJson.operation, "build_android");
    assert.deepEqual(capturedJobJson.buildAndroid.scenes, [TARGET_SCENE]);
    assert.equal(capturedJobJson.buildAndroid.outputFormat, "apk");
    assert.equal(capturedJobJson.buildAndroid.development, true);
    assert.equal(capturedJobJson.buildAndroid.forceDebugSigningOnly, true);

    // Missing usable scene fails closed without producing an artifact.
    const blockedResult = await pipeline.buildInternalAndroid({
      worktreePath: fixture.worktreeRoot,
      unityProjectPath: fixture.unityRoot,
      unityExecutablePath: fakeUnityExe,
      expectedEditorVersion: "6000.3.28f1",
      authorization: auth,
      outputDirectory: join(stagingDir, "blocked"),
      outputFormat: "apk",
      development: true,
      allowOverwrite: true,
      runPreBuildCompileCheck: false,
      env: fakeEnv
    });

    assert.equal(blockedResult.status, "BLOCKED");
    assert.equal(blockedResult.artifact, null);
    assert.deepEqual(capturedJobJson.buildAndroid.scenes, []);
  } finally {
    fixture.cleanup();
  }
});
