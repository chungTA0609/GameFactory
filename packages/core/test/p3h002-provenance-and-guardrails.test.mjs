import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ArtifactsReleaseRepository,
  DEFAULT_GUARDRAIL_POLICY,
  ScopeDiffGuardrails,
  evaluateDeterministicTaskRoute,
  resolveGuardrailPolicyForUnityProject,
  verifyWorktreeSourceProvenance
} from "../dist/index.js";

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function createTempGitWorktreeFixture() {
  const root = mkdtempSync(join(tmpdir(), "gf-core-provenance-"));
  const primaryRepo = join(root, "primary-repo");
  const worktreeDir = join(root, "worktrees", "slot-1");
  mkdirSync(primaryRepo, { recursive: true });
  mkdirSync(join(root, "worktrees"), { recursive: true });

  runGit(["init", "-b", "main"], primaryRepo);
  runGit(["config", "user.name", "Factory Regression Test"], primaryRepo);
  runGit(["config", "user.email", "test@gamefactory.local"], primaryRepo);

  writeFileSync(join(primaryRepo, ".gitignore"), "unity/Library/\nunity/Temp/\n", "utf8");
  mkdirSync(join(primaryRepo, "unity", "Assets", "Scripts"), { recursive: true });
  writeFileSync(
    join(primaryRepo, "unity", "Assets", "Scripts", "Sample.cs"),
    "// base\n",
    "utf8"
  );
  runGit(["add", "."], primaryRepo);
  runGit(["commit", "-m", "chore: initial main commit"], primaryRepo);
  const mainHead = runGit(["rev-parse", "HEAD"], primaryRepo);

  // Create isolated linked worktree on a distinct feature branch with its own commit.
  runGit(
    ["worktree", "add", "-b", "feat/phase3-probe", worktreeDir, "main"],
    primaryRepo
  );
  writeFileSync(
    join(worktreeDir, "unity", "Assets", "Scripts", "Sample.cs"),
    "// feature change\n",
    "utf8"
  );
  runGit(["add", "unity/Assets/Scripts/Sample.cs"], worktreeDir);
  runGit(["commit", "-m", "feat: feature worktree change"], worktreeDir);
  const featureHead = runGit(["rev-parse", "HEAD"], worktreeDir);

  assert.notEqual(featureHead, mainHead, "Feature worktree HEAD must differ from main HEAD");

  return {
    root,
    primaryRepo,
    worktreeDir,
    mainHead,
    featureHead,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

// =========================================================================
// P3H-002 — Worktree Source Provenance Verifier Tests
// =========================================================================

test("P3H-002 provenance: captures exact feature worktree HEAD (distinct from primary main HEAD) and allows ignored Unity Library/", async () => {
  const fixture = createTempGitWorktreeFixture();
  try {
    // Write ignored Unity Library/ cache files — must NOT produce false dirty failures.
    mkdirSync(join(fixture.worktreeDir, "unity", "Library"), { recursive: true });
    writeFileSync(join(fixture.worktreeDir, "unity", "Library", "ArtifactDB"), "cache-bytes", "utf8");

    const res = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.worktreeDir,
      expectedRepoRoot: fixture.primaryRepo,
      requireIsolatedWorktree: true,
      expectedBranch: "feat/phase3-probe",
      expectedCommitSha: fixture.featureHead,
      requireCleanTree: true
    });

    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.commitSha, fixture.featureHead);
    assert.notEqual(res.commitSha, fixture.mainHead);
    assert.equal(res.branchName, "feat/phase3-probe");
    assert.equal(res.clean, true);
  } finally {
    fixture.cleanup();
  }
});

test("P3H-002 provenance: rejects primary repo root, wrong repo, subdirectory, wrong branch, detached HEAD, mismatched SHA, dirty tree, unresolvable HEAD, and Git failure", async () => {
  const fixture = createTempGitWorktreeFixture();
  const unrelatedRepo = join(fixture.root, "unrelated-repo");
  const emptyRepo = join(fixture.root, "empty-repo");
  try {
    // 1. Primary repo root rejected when requireIsolatedWorktree=true
    const primaryRes = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.primaryRepo,
      expectedRepoRoot: fixture.primaryRepo,
      requireIsolatedWorktree: true,
      expectedBranch: "main",
      expectedCommitSha: fixture.mainHead
    });
    assert.equal(primaryRes.ok, false);
    assert.equal(primaryRes.errorCode, "CI_BUILD_WORKTREE_MISMATCH");

    // 2. Subdirectory inside worktree rejected (must match exact Git toplevel)
    const subdirRes = await verifyWorktreeSourceProvenance({
      worktreePath: join(fixture.worktreeDir, "unity"),
      expectedRepoRoot: fixture.primaryRepo,
      expectedBranch: "feat/phase3-probe",
      expectedCommitSha: fixture.featureHead
    });
    assert.equal(subdirRes.ok, false);
    assert.equal(subdirRes.errorCode, "CI_BUILD_WORKTREE_MISMATCH");

    // 3. Unrelated Git repository rejected
    mkdirSync(unrelatedRepo, { recursive: true });
    runGit(["init", "-b", "feat/phase3-probe"], unrelatedRepo);
    runGit(["config", "user.name", "Test"], unrelatedRepo);
    runGit(["config", "user.email", "test@gamefactory.local"], unrelatedRepo);
    writeFileSync(join(unrelatedRepo, "README.md"), "other\n", "utf8");
    runGit(["add", "."], unrelatedRepo);
    runGit(["commit", "-m", "other"], unrelatedRepo);
    const otherHead = runGit(["rev-parse", "HEAD"], unrelatedRepo);

    const unrelatedRes = await verifyWorktreeSourceProvenance({
      worktreePath: unrelatedRepo,
      expectedRepoRoot: fixture.primaryRepo,
      expectedBranch: "feat/phase3-probe",
      expectedCommitSha: otherHead
    });
    assert.equal(unrelatedRes.ok, false);
    assert.equal(unrelatedRes.errorCode, "CI_BUILD_WORKTREE_MISMATCH");

    // 4. Wrong branch rejected
    const wrongBranchRes = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.worktreeDir,
      expectedRepoRoot: fixture.primaryRepo,
      expectedBranch: "feat/different-feature",
      expectedCommitSha: fixture.featureHead
    });
    assert.equal(wrongBranchRes.ok, false);
    assert.equal(wrongBranchRes.errorCode, "CI_BUILD_BRANCH_MISMATCH");
    assert.equal(wrongBranchRes.observedBranch, "feat/phase3-probe");

    // 5. Commit mismatch (e.g., passing Control Plane main HEAD or non-40-hex branch name) rejected
    const wrongCommitRes = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.worktreeDir,
      expectedRepoRoot: fixture.primaryRepo,
      expectedBranch: "feat/phase3-probe",
      expectedCommitSha: fixture.mainHead
    });
    assert.equal(wrongCommitRes.ok, false);
    assert.equal(wrongCommitRes.errorCode, "CI_BUILD_PROVENANCE_MISMATCH");

    const branchAsShaRes = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.worktreeDir,
      expectedRepoRoot: fixture.primaryRepo,
      expectedBranch: "feat/phase3-probe",
      expectedCommitSha: "feat/phase3-probe"
    });
    assert.equal(branchAsShaRes.ok, false);
    assert.equal(branchAsShaRes.errorCode, "CI_BUILD_PROVENANCE_MISMATCH");

    // 6. Unborn/unresolvable HEAD in empty repo rejected
    mkdirSync(emptyRepo, { recursive: true });
    runGit(["init", "-b", "main"], emptyRepo);
    const emptyHeadRes = await verifyWorktreeSourceProvenance({
      worktreePath: emptyRepo,
      requireIsolatedWorktree: false
    });
    assert.equal(emptyHeadRes.ok, false);
    assert.equal(emptyHeadRes.errorCode, "CI_BUILD_HEAD_UNRESOLVABLE");

    // 7. Git command failure handled cleanly
    const gitFailRes = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.worktreeDir,
      git: {
        async exec() {
          throw new Error("simulated git spawn failure");
        }
      }
    });
    assert.equal(gitFailRes.ok, false);
    assert.equal(gitFailRes.errorCode, "CI_BUILD_GIT_FAILED");

    // 8. Unexpected tracked modification rejected
    writeFileSync(
      join(fixture.worktreeDir, "unity", "Assets", "Scripts", "Sample.cs"),
      "// unexpected mutation\n",
      "utf8"
    );
    const dirtyRes = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.worktreeDir,
      expectedRepoRoot: fixture.primaryRepo,
      expectedBranch: "feat/phase3-probe",
      expectedCommitSha: fixture.featureHead,
      requireCleanTree: true
    });
    assert.equal(dirtyRes.ok, false);
    assert.equal(dirtyRes.errorCode, "CI_BUILD_DIRTY_WORKTREE");
    assert.ok(dirtyRes.dirtyPaths.includes("unity/Assets/Scripts/Sample.cs"));

    // Restore file and test detached HEAD rejection
    runGit(["checkout", "--", "unity/Assets/Scripts/Sample.cs"], fixture.worktreeDir);
    runGit(["checkout", "--detach", fixture.featureHead], fixture.worktreeDir);
    const detachedRes = await verifyWorktreeSourceProvenance({
      worktreePath: fixture.worktreeDir,
      expectedRepoRoot: fixture.primaryRepo,
      expectedBranch: "feat/phase3-probe",
      expectedCommitSha: fixture.featureHead
    });
    assert.equal(detachedRes.ok, false);
    assert.equal(detachedRes.errorCode, "CI_BUILD_BRANCH_MISMATCH");
    assert.equal(detachedRes.observedBranch, null);
  } finally {
    fixture.cleanup();
  }
});

// =========================================================================
// P3H-002 — Repository Persistence Parameter & Constraint Tests
// =========================================================================

test("P3H-002 persistence: ArtifactsReleaseRepository persists verified gitCommitSha on build_records and product_artifacts and rejects mismatches", async () => {
  const verifiedSha = "1234567890abcdef1234567890abcdef12345678";
  const snapshotHash = "e".repeat(64);
  const artifactSha = "0".repeat(64);
  const capturedQueries = [];

  const mockDb = {
    async query() {
      throw new Error("Unexpected non-transactional query");
    },
    async withTransaction(fn) {
      const tx = {
        async query(sql, params = []) {
          capturedQueries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
          if (sql.includes("AS is_unexpired")) {
            return {
              rowCount: 1,
              rows: [{ is_unexpired: true }]
            };
          }
          if (sql.includes("AS still_valid")) {
            return {
              rowCount: 1,
              rows: [{ still_valid: true }]
            };
          }
          if (sql.includes("FROM resource_leases")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: "lease-1",
                  project_id: "proj-1",
                  resource_type: "unity_editor",
                  resource_key: "slot-1",
                  slot_id: "slot-1",
                  holder_id: "holder-1",
                  fencing_token: 10,
                  task_id: "task-1",
                  attempt_id: "attempt-1",
                  status: "active",
                  is_expired: false
                }
              ]
            };
          }
          if (sql.includes("FROM spec_revisions")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: "rev-id-1",
                  project_id: "proj-1",
                  feature_record_id: "feat-1",
                  spec_revision: "rev-0007",
                  snapshot_hash: snapshotHash
                }
              ]
            };
          }
          if (sql.includes("FROM tasks")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: "task-1",
                  project_id: "proj-1",
                  feature_record_id: "feat-1",
                  spec_revision_id: "rev-id-1"
                }
              ]
            };
          }
          if (sql.includes("FROM task_attempts")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: "attempt-1",
                  task_id: "task-1",
                  spec_revision_id: "rev-id-1"
                }
              ]
            };
          }
          if (sql.includes("INSERT INTO build_records")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: params[0],
                  project_id: params[1],
                  feature_record_id: params[2],
                  spec_revision_id: params[3],
                  spec_revision: params[4],
                  snapshot_hash: params[5],
                  task_id: params[6],
                  attempt_id: params[7],
                  git_commit_sha: params[8],
                  build_target: params[9],
                  output_format: params[10],
                  unity_version: params[11],
                  build_configuration: params[12],
                  build_status: params[13],
                  signing_status: params[14],
                  summary: params[15],
                  error_slice: params[16],
                  duration_ms: params[17],
                  created_by: params[18],
                  created_at: new Date("2026-11-23T08:00:00.000Z")
                }
              ]
            };
          }
          if (sql.includes("INSERT INTO product_artifacts")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: params[0],
                  project_id: params[1],
                  feature_record_id: params[2],
                  spec_revision_id: params[3],
                  spec_revision: params[4],
                  snapshot_hash: params[5],
                  task_id: params[6],
                  attempt_id: params[7],
                  build_record_id: params[8],
                  git_commit_sha: params[9],
                  artifact_type: params[10],
                  storage_backend: params[11],
                  storage_ref: params[12],
                  file_name: params[13],
                  byte_length: params[14],
                  sha256: params[15],
                  build_target: params[16],
                  unity_version: params[17],
                  build_configuration: params[18],
                  signing_status: params[19],
                  metadata_json: JSON.parse(params[20]),
                  created_by: params[21],
                  created_at: new Date("2026-11-23T08:00:00.000Z")
                }
              ]
            };
          }
          return { rowCount: 1, rows: [] };
        }
      };
      return fn(tx);
    },
    async close() {}
  };

  const repo = new ArtifactsReleaseRepository(mockDb);

  const promoted = await repo.recordVerifiedBuildAndArtifact({
    activeLease: {
      leaseId: "lease-1",
      projectId: "proj-1",
      resourceType: "unity_editor",
      resourceKey: "slot-1",
      slotId: "slot-1",
      holderId: "holder-1",
      fencingToken: 10,
      taskId: "task-1",
      attemptId: "attempt-1"
    },
    build: {
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-id-1",
      specRevision: "rev-0007",
      snapshotHash,
      taskId: "task-1",
      attemptId: "attempt-1",
      gitCommitSha: verifiedSha,
      buildTarget: "android",
      outputFormat: "apk",
      unityVersion: "6000.3.28f1",
      buildConfiguration: "development",
      buildStatus: "PASS",
      signingStatus: "debug_internal",
      summary: "Built APK",
      errorSlice: null,
      durationMs: 1234,
      createdBy: "factory-cli-android-pipeline"
    },
    artifact: {
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-id-1",
      specRevision: "rev-0007",
      snapshotHash,
      taskId: "task-1",
      attemptId: "attempt-1",
      gitCommitSha: verifiedSha,
      artifactType: "apk",
      storageBackend: "local_fs",
      storageRef: "proj/feat/apk/0000000000000000/app.apk",
      fileName: "app.apk",
      byteLength: 1024,
      sha256: artifactSha,
      buildTarget: "android",
      unityVersion: "6000.3.28f1",
      buildConfiguration: "development",
      signingStatus: "debug_internal",
      metadata: { unityUseCustomKeystore: false },
      createdBy: "factory-cli-android-pipeline"
    }
  });

  assert.equal(promoted.build.gitCommitSha, verifiedSha);
  assert.equal(promoted.artifact.gitCommitSha, verifiedSha);

  const buildInsert = capturedQueries.find((q) => q.sql.startsWith("INSERT INTO build_records"));
  const artifactInsert = capturedQueries.find((q) => q.sql.startsWith("INSERT INTO product_artifacts"));
  assert.ok(buildInsert, "build_records INSERT must be executed");
  assert.ok(artifactInsert, "product_artifacts INSERT must be executed");
  assert.equal(buildInsert.params[8], verifiedSha);
  assert.equal(artifactInsert.params[9], verifiedSha);

  // Reject mismatched build vs. artifact gitCommitSha
  await assert.rejects(
    () =>
      repo.recordVerifiedBuildAndArtifact({
        activeLease: {
          leaseId: "lease-1",
          projectId: "proj-1",
          resourceType: "unity_editor",
          resourceKey: "slot-1",
          slotId: "slot-1",
          holderId: "holder-1",
          fencingToken: 10,
          taskId: "task-1",
          attemptId: "attempt-1"
        },
        build: {
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-id-1",
          specRevision: "rev-0007",
          snapshotHash,
          taskId: "task-1",
          attemptId: "attempt-1",
          gitCommitSha: verifiedSha,
          buildTarget: "android",
          outputFormat: "apk",
          unityVersion: "6000.3.28f1",
          buildConfiguration: "development",
          buildStatus: "PASS",
          signingStatus: "debug_internal",
          summary: "Built APK",
          errorSlice: null,
          durationMs: 1234,
          createdBy: "factory-cli-android-pipeline"
        },
        artifact: {
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-id-1",
          specRevision: "rev-0007",
          snapshotHash,
          taskId: "task-1",
          attemptId: "attempt-1",
          gitCommitSha: null,
          artifactType: "apk",
          storageBackend: "local_fs",
          storageRef: "proj/feat/apk/0000000000000000/app.apk",
          fileName: "app.apk",
          byteLength: 1024,
          sha256: artifactSha,
          buildTarget: "android",
          unityVersion: "6000.3.28f1",
          buildConfiguration: "development",
          signingStatus: "debug_internal",
          metadata: {},
          createdBy: "factory-cli-android-pipeline"
        }
      }),
    /gitCommitSha.*disagrees/
  );

  // Reject branch name / non-40-hex commit SHA in recordBuild
  await assert.rejects(
    () =>
      repo.recordBuild({
        projectId: "proj-1",
        featureRecordId: "feat-1",
        specRevisionId: "rev-id-1",
        specRevision: "rev-0007",
        snapshotHash,
        taskId: "task-1",
        attemptId: "attempt-1",
        gitCommitSha: "feat/phase3-probe",
        buildTarget: "android",
        outputFormat: "apk",
        unityVersion: "6000.3.28f1",
        buildConfiguration: "development",
        buildStatus: "BLOCKED",
        signingStatus: "debug_internal",
        summary: "Blocked",
        errorSlice: "Blocked",
        durationMs: 0,
        createdBy: "factory-cli-android-pipeline"
      }),
    /40-character lowercase Git commit SHA/
  );
});

// =========================================================================
// P3I-004 & P3I-009 — Unity Default Scope Guardrails & ROUTE_CI_BUILD
// =========================================================================

test("P3I-004 & P3I-009: Unity subdirectory guardrail scoping, direct .unity YAML block, and zero-LLM ROUTE_CI_BUILD", async () => {
  // P3I-004: Unity subdirectory prefixes default allowlist cleanly.
  const projected = resolveGuardrailPolicyForUnityProject(DEFAULT_GUARDRAIL_POLICY, "unity");
  assert.ok(
    projected.globalAllowlist.some((p) => p.startsWith("unity/Assets/")),
    `Expected projected unity/Assets/ allowlist entries, got ${JSON.stringify(projected.globalAllowlist)}`
  );

  // P3I-009: Deterministic ROUTE_CI_BUILD uses 0 LLM tokens.
  const decision = evaluateDeterministicTaskRoute({
    task: {
      id: "e68597db-569f-4d12-8f5e-78e39ed0e71e",
      taskKey: "P3_PROBE_ANDROID_DEV_BUILD",
      featureRecordId: "43b1d383-8973-44e3-be3c-739d65760017",
      specRevisionId: "cb71d16e-5c48-40df-8f48-1552a9455ae3",
      kind: "build",
      complexity: "deterministic",
      handler: "ci_build",
      maxTokens: 0,
      maxTurns: 0,
      compileRetries: 0,
      scope: ["unity/Assets/Scenes/**"]
    },
    specRevision: "rev-0007"
  });
  assert.equal(decision.ruleId, "ROUTE_CI_BUILD");
  assert.equal(decision.usesLlm, false);
  assert.equal(decision.llmTokensUsedForRouting, 0);

  // P3I-009 + ADR-08: Direct .unity YAML modification stays forbidden even when unity/Assets/Scenes/** is in taskScope.
  const tempWorktree = mkdtempSync(join(tmpdir(), "gf-guardrail-yaml-"));
  try {
    const fakeGit = {
      async exec(args) {
        if (args.includes("status")) {
          return {
            exitCode: 0,
            stdout: " M unity/Assets/Scenes/Phase2IntegrationValidation.unity\0",
            stderr: ""
          };
        }
        if (args.includes("--numstat")) {
          return {
            exitCode: 0,
            stdout: "1\t1\tunity/Assets/Scenes/Phase2IntegrationValidation.unity\0",
            stderr: ""
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
    };
    const guardrails = new ScopeDiffGuardrails({
      git: fakeGit,
      unityProjectRelativePath: "unity"
    });
    const evalRes = await guardrails.evaluateWorktreeChanges({
      worktreePath: tempWorktree,
      taskId: "e68597db-569f-4d12-8f5e-78e39ed0e71e",
      taskKey: "P3_PROBE_ANDROID_DEV_BUILD",
      attemptId: "e38e3352-6e91-4105-b83d-b109ee40aa48",
      specRevisionId: "cb71d16e-5c48-40df-8f48-1552a9455ae3",
      specRevision: "rev-0007",
      taskScope: ["unity/Assets/Scenes/**"],
      actor: "regression-test",
      persistAuditEvidence: false
    });
    assert.equal(evalRes.allowed, false);
    assert.ok(
      evalRes.violations.some((v) => /UNITY|YAML|PROVENANCE|DENIED/i.test(v.code)),
      `Expected ADR-08 Unity YAML violation, got ${JSON.stringify(evalRes.violations)}`
    );
  } finally {
    rmSync(tempWorktree, { recursive: true, force: true });
  }
});
