import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RUNTIME_TASK_HANDLERS } from "@game-factory/contracts";
import {
  createFactoryRepositories,
  DEFAULT_GUARDRAIL_POLICY,
  DEFAULT_RELEASE_SIGNING_POLICY,
  evaluateReleaseSigningGate,
  LocalContentAddressedArtifactStore,
  ReleaseGateError,
  ScopeDiffGuardrails,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  StaticCheckRunner,
  TASK_CASCADE_INVALIDATED_EVENT_TYPE
} from "@game-factory/core";
import { IosBuildPipeline } from "@game-factory/integration-unity";
import {
  createCiBuildDispatchPort,
  createIosBuildMetadataPortWithProvenance,
  PerTaskConfigError,
  resolvePerTaskAssetIds,
  resolvePerTaskBuildProfile,
  resolveWorktreeConfinedSceneJob
} from "../dist/composition/index.js";

const SNAPSHOT_HASH = "d".repeat(64);
const VALID_SHA_40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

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

function createWorktreeFixture(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const primaryRepo = join(root, "primary-repo");
  const worktreeDir = join(root, "worktrees", "slot-1");
  const artifactsRoot = join(root, "artifacts");

  mkdirSync(primaryRepo, { recursive: true });
  mkdirSync(join(root, "worktrees"), { recursive: true });
  mkdirSync(artifactsRoot, { recursive: true });

  runGit(["init", "-b", "main"], primaryRepo);
  runGit(["config", "user.name", "P4T10 Test"], primaryRepo);
  runGit(["config", "user.email", "p4t10@example.invalid"], primaryRepo);
  writeFileSync(join(primaryRepo, ".gitignore"), "unity/Library/\nunity/Temp/\n", "utf8");
  mkdirSync(join(primaryRepo, "unity", "Assets", "Scripts"), { recursive: true });
  mkdirSync(join(primaryRepo, "unity", "Assets", "Scenes"), { recursive: true });
  mkdirSync(join(primaryRepo, "unity", "Assets", "Editor", "Jobs"), { recursive: true });
  mkdirSync(join(primaryRepo, "unity", "ProjectSettings"), { recursive: true });
  writeFileSync(
    join(primaryRepo, "unity", "ProjectSettings", "ProjectVersion.txt"),
    "m_EditorVersion: 6000.3.28f1\n",
    "utf8"
  );
  writeFileSync(join(primaryRepo, "unity", "Assets", "Scripts", "Game.cs"), "// base\n", "utf8");
  writeFileSync(join(primaryRepo, "unity", "Assets", "Scenes", "Main.unity"), "%YAML 1.1\n", "utf8");
  runGit(["add", "."], primaryRepo);
  runGit(["commit", "-m", "chore: base"], primaryRepo);
  const baseCommitSha = runGit(["rev-parse", "HEAD"], primaryRepo);
  const baseTreeSha = runGit(["rev-parse", "HEAD^{tree}"], primaryRepo);

  runGit(["worktree", "add", "-b", "feat/p4t10-feature", worktreeDir, "main"], primaryRepo);
  writeFileSync(
    join(worktreeDir, "unity", "Assets", "Scripts", "Game.cs"),
    "// task-1 feature edit\n",
    "utf8"
  );
  runGit(["add", "unity/Assets/Scripts/Game.cs"], worktreeDir);
  runGit(["commit", "-m", "feat: task-1 commit"], worktreeDir);
  const featureCommitSha = runGit(["rev-parse", "HEAD"], worktreeDir);
  const featureTreeSha = runGit(["rev-parse", "HEAD^{tree}"], worktreeDir);

  return {
    root,
    primaryRepo,
    worktreeDir,
    unityProjectInWorktree: join(worktreeDir, "unity"),
    artifactsRoot,
    baseCommitSha,
    baseTreeSha,
    featureCommitSha,
    featureTreeSha,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function createP4T10DbDouble(fixture, overrides = {}) {
  const now = new Date().toISOString();
  let state = {
    features: new Map([
      [
        "feat-1",
        {
          id: "feat-1",
          project_id: "proj-1",
          feature_id: "p4t10-feature",
          title: "P4T10 Feature",
          git_branch: "feat/p4t10-feature",
          review_gate_mode: "per_task",
          status: "in_progress",
          active_spec_revision_id: overrides.activeSpecRevisionId ?? "rev-1",
          created_at: now,
          updated_at: now
        }
      ]
    ]),
    specRevisions: new Map([
      [
        "rev-1",
        {
          id: "rev-1",
          project_id: "proj-1",
          feature_record_id: "feat-1",
          spec_revision: "rev-0001",
          snapshot_hash: SNAPSHOT_HASH,
          spec_md_text: "# spec",
          plan_md_text: "# plan",
          tasks_json: {
            schema_version: "1.1",
            feature_id: "p4t10-feature",
            tasks: overrides.tasksJsonTasks ?? [
              { id: "T01_CODE", kind: "code_scene", handler: "codex", scope: ["unity/Assets/Scripts/**"] },
              {
                id: "T02_BUILD",
                kind: "build",
                handler: "ci_build",
                depends_on: ["T01_CODE"],
                scenes: ["Assets/Scenes/Main.unity"],
                scope: ["unity/Assets/Scenes/**"],
                ...(overrides.buildProfile !== undefined ? { build_profile: overrides.buildProfile } : {})
              }
            ]
          },
          spec_md_sha256: SNAPSHOT_HASH,
          plan_md_sha256: SNAPSHOT_HASH,
          tasks_json_sha256: SNAPSHOT_HASH,
          created_at: now
        }
      ]
    ]),
    specApprovals: [{ id: "sa-1", spec_revision_id: "rev-1", decision: "approved" }],
    baselines:
      overrides.omitBaseline === true
        ? new Map()
        : new Map([
            [
              "rev-1",
              {
                id: "base-1",
                project_id: "proj-1",
                feature_record_id: "feat-1",
                spec_revision_id: "rev-1",
                spec_revision: "rev-0001",
                snapshot_hash: SNAPSHOT_HASH,
                feature_branch: "feat/p4t10-feature",
                baseline_commit_sha: fixture.baseCommitSha,
                baseline_tree_sha: fixture.baseTreeSha,
                verification_method: "verified_clean_base",
                remediation_summary: null,
                resolved_invalidation_ids_json: [],
                actor: "human:owner",
                idempotency_key: "base-p4t10-1",
                verified_at: now
              }
            ]
          ]),
    tasks: new Map([
      [
        "task-1",
        {
          id: "task-1",
          project_id: "proj-1",
          feature_record_id: "feat-1",
          spec_revision_id: "rev-1",
          task_key: "T01_CODE",
          title: "Code task",
          kind: "code_scene",
          complexity: "core_complex",
          handler: "codex",
          scope_json: ["unity/Assets/Scripts/**"],
          acceptance_json: ["ok"],
          outputs_json: null,
          max_tokens: 10000,
          max_turns: 10,
          compile_retries: 2,
          priority: 1,
          is_milestone: false,
          is_end_of_feature: false,
          requires_human_review: true,
          current_state: "Completed",
          static_check_status: "pass",
          latest_commit_sha: fixture.featureCommitSha,
          created_at: now,
          updated_at: now
        }
      ],
      [
        "task-2",
        {
          id: "task-2",
          project_id: "proj-1",
          feature_record_id: "feat-1",
          spec_revision_id: "rev-1",
          task_key: "T02_BUILD",
          title: "Build task",
          kind: "build",
          complexity: "deterministic",
          handler: "ci_build",
          scope_json: ["unity/Assets/Scenes/**"],
          acceptance_json: ["ok"],
          outputs_json: null,
          max_tokens: 10000,
          max_turns: 10,
          compile_retries: 2,
          priority: 2,
          is_milestone: false,
          is_end_of_feature: true,
          requires_human_review: true,
          current_state: "Running",
          static_check_status: "pass",
          latest_commit_sha: fixture.featureCommitSha,
          created_at: now,
          updated_at: now
        }
      ]
    ]),
    taskDependencies: [
      { spec_revision_id: "rev-1", task_id: "task-2", depends_on_task_id: "task-1", created_at: now }
    ],
    taskAttempts: new Map([
      [
        "att-1",
        {
          id: "att-1",
          task_run_id: "run-1",
          task_id: "task-1",
          spec_revision_id: "rev-1",
          attempt_number: 1,
          attempt_kind: "initial",
          state: "Completed",
          idempotency_key: "att-1-idem",
          human_feedback: null,
          source_review_action_id: null,
          error_slice: null,
          before_task_ref: fixture.baseCommitSha,
          commit_sha: fixture.featureCommitSha,
          started_at: now,
          finished_at: now,
          created_at: now,
          updated_at: now
        }
      ],
      [
        "att-2",
        {
          id: "att-2",
          task_run_id: "run-2",
          task_id: "task-2",
          spec_revision_id: "rev-1",
          attempt_number: 1,
          attempt_kind: "initial",
          state: "Running",
          idempotency_key: "att-2-idem",
          human_feedback: null,
          source_review_action_id: null,
          error_slice: null,
          before_task_ref: fixture.featureCommitSha,
          commit_sha: fixture.featureCommitSha,
          started_at: now,
          finished_at: null,
          created_at: now,
          updated_at: now
        }
      ]
    ]),
    reviewActions: overrides.reviewActions ?? [],
    resourceLeases: new Map([
      [
        "lease-1",
        {
          id: "lease-1",
          project_id: "proj-1",
          resource_type: "unity_editor",
          resource_key: "slot-1",
          slot_id: "slot-1",
          holder_id: "runner-1",
          fencing_token: 9,
          task_id: "task-2",
          attempt_id: "att-2",
          status: "active",
          expires_at: new Date(Date.now() + 60_000).toISOString()
        }
      ]
    ]),
    buildRecords: new Map(),
    productArtifacts: new Map(),
    auditEvents: overrides.auditEvents ?? []
  };

  function clone(s) {
    return {
      features: new Map([...s.features.entries()].map(([k, v]) => [k, { ...v }])),
      specRevisions: new Map([...s.specRevisions.entries()].map(([k, v]) => [k, { ...v }])),
      specApprovals: s.specApprovals.map((x) => ({ ...x })),
      baselines: new Map([...s.baselines.entries()].map(([k, v]) => [k, { ...v }])),
      tasks: new Map([...s.tasks.entries()].map(([k, v]) => [k, { ...v }])),
      taskDependencies: s.taskDependencies.map((x) => ({ ...x })),
      taskAttempts: new Map([...s.taskAttempts.entries()].map(([k, v]) => [k, { ...v }])),
      reviewActions: s.reviewActions.map((x) => ({ ...x })),
      resourceLeases: new Map([...s.resourceLeases.entries()].map(([k, v]) => [k, { ...v }])),
      buildRecords: new Map([...s.buildRecords.entries()].map(([k, v]) => [k, { ...v }])),
      productArtifacts: new Map(
        [...s.productArtifacts.entries()].map(([k, v]) => [
          k,
          { ...v, metadata_json: { ...(v.metadata_json ?? {}) } }
        ])
      ),
      auditEvents: s.auditEvents.map((x) => ({ ...x }))
    };
  }

  function makeExecutor(s) {
    return {
      async query(rawSql, params = []) {
        const lower = rawSql.replace(/\s+/g, " ").trim().toLowerCase();
        if (lower.startsWith("set local")) return { rows: [], rowCount: 0 };
        if (lower.includes("from features where id = $1")) {
          const f = s.features.get(params[0]);
          return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
        }
        if (lower.includes("from spec_revisions where id = $1")) {
          const r = s.specRevisions.get(params[0]);
          return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
        }
        if (lower.includes("from spec_approvals where spec_revision_id = $1")) {
          const rows = s.specApprovals.filter((a) => a.spec_revision_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        if (lower.includes("from spec_revision_source_baselines")) {
          if (lower.includes("where spec_revision_id = $1")) {
            const b = s.baselines.get(params[0]);
            return { rows: b ? [b] : [], rowCount: b ? 1 : 0 };
          }
          if (lower.includes("where feature_record_id = $1 and spec_revision_id <> $2")) {
            const rows = [...s.baselines.values()].filter(
              (b) => b.feature_record_id === params[0] && b.spec_revision_id !== params[1]
            );
            return { rows, rowCount: rows.length };
          }
          return { rows: [], rowCount: 0 };
        }
        if (lower.includes("from tasks where id = $1")) {
          const t = s.tasks.get(params[0]);
          return { rows: t ? [t] : [], rowCount: t ? 1 : 0 };
        }
        if (lower.includes("from tasks where spec_revision_id = $1")) {
          const rows = [...s.tasks.values()].filter((t) => t.spec_revision_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        if (lower.includes("from task_dependencies where spec_revision_id = $1")) {
          const rows = s.taskDependencies.filter((d) => d.spec_revision_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        if (lower.includes("from task_attempts ta join tasks t")) {
          const rows = [...s.taskAttempts.values()].filter((a) => {
            const t = s.tasks.get(a.task_id);
            return t && t.project_id === params[0] && t.feature_record_id === params[1];
          });
          return { rows, rowCount: rows.length };
        }
        if (lower.includes("from task_attempts where id = $1")) {
          const a = s.taskAttempts.get(params[0]);
          return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
        }
        if (lower.includes("from task_attempts where spec_revision_id = $1")) {
          const rows = [...s.taskAttempts.values()].filter((a) => a.spec_revision_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        if (lower.includes("from review_actions") && lower.includes("decision in ('rework', 'block')")) {
          const rows = s.reviewActions.filter(
            (r) =>
              r.spec_revision_id === params[0] &&
              (r.decision === "rework" || r.decision === "block")
          );
          return { rows, rowCount: rows.length };
        }
        if (lower.includes("from resource_leases") && lower.includes("clock_timestamp()")) {
          const l = s.resourceLeases.get(params[0]);
          const ok = l !== undefined && l.status === "active";
          return {
            rows: [{ is_unexpired: ok, lease_still_valid: ok, still_valid: ok }],
            rowCount: 1
          };
        }
        if (lower.includes("from resource_leases where id = $1")) {
          const l = s.resourceLeases.get(params[0]);
          return { rows: l ? [l] : [], rowCount: l ? 1 : 0 };
        }
        if (lower.startsWith("insert into build_records")) {
          const row = {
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
            created_at: new Date().toISOString()
          };
          s.buildRecords.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }
        if (lower.startsWith("insert into product_artifacts")) {
          const row = {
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
            created_at: new Date().toISOString()
          };
          s.productArtifacts.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }
        if (lower.startsWith("select") && lower.includes("from audit_events")) {
          if (lower.includes("spec_revision_id = $1") && lower.includes("event_type = $2")) {
            const rows = s.auditEvents.filter(
              (ev) => ev.spec_revision_id === params[0] && ev.event_type === params[1]
            );
            return { rows, rowCount: rows.length };
          }
          return { rows: [], rowCount: 0 };
        }
        if (lower.startsWith("insert into audit_events")) {
          const row = {
            id: params[0],
            project_id: params[1],
            feature_record_id: params[2],
            spec_revision_id: params[3],
            event_type: params[params.length - 3],
            actor: params[params.length - 2],
            payload_json: JSON.parse(params[params.length - 1]),
            created_at: new Date().toISOString()
          };
          s.auditEvents.push(row);
          return { rows: [row], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
  }

  return {
    get state() {
      return state;
    },
    quarantineBaseline(baselineId = "base-1", specRevisionId = "rev-1", id = "q-p4t10") {
      state.auditEvents.push({
        id,
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: specRevisionId,
        task_id: null,
        attempt_id: null,
        review_action_id: null,
        event_type: SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED,
        actor: "human:owner",
        payload_json: {
          baseline_id: baselineId,
          feature_record_id: "feat-1",
          spec_revision_id: specRevisionId,
          reason: "quarantined",
          idempotency_key: `quar-${id}`,
          quarantined_at: new Date().toISOString()
        },
        created_at: new Date().toISOString()
      });
    },
    async query(sql, params) {
      return makeExecutor(state).query(sql, params);
    },
    async withTransaction(fn) {
      const staged = clone(state);
      const res = await fn(makeExecutor(staged));
      state = staged;
      return res;
    }
  };
}

// ===========================================================================
// P4-T10 Part A: Per-Task Asset Subset (`asset_ids -> targetAssetIds`)
// ===========================================================================

test("P4-T10 (A): Per-task asset_ids selects exact subset in deterministic order, preserves legacy omitted behavior, and rejects empty, invalid, duplicate, unknown, wrong-handler, and out-of-scope assets", () => {
  const manifest = {
    schema_version: "1.0",
    feature_id: "p4t10-feature",
    spec_revision: "rev-0001",
    assets: [
      { id: "ART_ICON_A", target_path: "Assets/Art/Icons/a.png" },
      { id: "ART_ICON_B", target_path: "Assets/Art/Icons/b.png" },
      { id: "ART_SECRET_OTHER", target_path: "Assets/Art/OtherFeature/c.png" }
    ]
  };

  // 1. Explicit subset preserves deterministic ordering & does NOT include unselected assets
  const subset = resolvePerTaskAssetIds(
    { id: "T_ASSET_1", handler: "asset_script", asset_ids: ["ART_ICON_B", "ART_ICON_A"] },
    {
      assetManifest: manifest,
      taskScope: ["unity/Assets/Art/Icons/**"],
      unityProjectRelativePath: "unity"
    }
  );
  assert.equal(subset.mode, "explicit_subset");
  assert.deepEqual(subset.targetAssetIds, ["ART_ICON_B", "ART_ICON_A"]);

  // 2. Omitted asset_ids preserves legacy scope-filter behavior
  const legacy = resolvePerTaskAssetIds(
    { id: "T_ASSET_LEGACY", handler: "asset_script" },
    {
      assetManifest: manifest,
      taskScope: ["unity/Assets/Art/Icons/**"],
      unityProjectRelativePath: "unity"
    }
  );
  assert.equal(legacy.mode, "legacy_scope_filter");
  assert.equal(legacy.targetAssetIds, undefined);

  // 3. Empty asset_ids rejected
  assert.throws(
    () =>
      resolvePerTaskAssetIds(
        { id: "T_ASSET_EMPTY", handler: "asset_script", asset_ids: [] },
        { assetManifest: manifest, taskScope: ["unity/Assets/Art/Icons/**"], unityProjectRelativePath: "unity" }
      ),
    (err) => err instanceof PerTaskConfigError && err.code === "P4T10_INVALID_ASSET_IDS"
  );

  // 4. Invalid / malformed / duplicate asset ID rejected
  assert.throws(
    () =>
      resolvePerTaskAssetIds(
        { id: "T_ASSET_BAD", handler: "asset_script", asset_ids: ["bad-lowercase"] },
        { assetManifest: manifest, taskScope: ["unity/Assets/Art/Icons/**"], unityProjectRelativePath: "unity" }
      ),
    (err) => err instanceof PerTaskConfigError && err.code === "P4T10_INVALID_ASSET_IDS"
  );
  assert.throws(
    () =>
      resolvePerTaskAssetIds(
        { id: "T_ASSET_DUP", handler: "asset_script", asset_ids: ["ART_ICON_A", "ART_ICON_A"] },
        { assetManifest: manifest, taskScope: ["unity/Assets/Art/Icons/**"], unityProjectRelativePath: "unity" }
      ),
    (err) => err instanceof PerTaskConfigError && err.code === "P4T10_INVALID_ASSET_IDS"
  );

  // 5. Unknown asset ID not in approved manifest rejected
  assert.throws(
    () =>
      resolvePerTaskAssetIds(
        { id: "T_ASSET_UNK", handler: "asset_script", asset_ids: ["ART_DOES_NOT_EXIST"] },
        { assetManifest: manifest, taskScope: ["unity/Assets/Art/Icons/**"], unityProjectRelativePath: "unity" }
      ),
    (err) => err instanceof PerTaskConfigError && err.code === "P4T10_UNAUTHORIZED_ASSET_ID"
  );

  // 6. Out-of-scope asset ID rejected (never widens writable task scope!)
  assert.throws(
    () =>
      resolvePerTaskAssetIds(
        { id: "T_ASSET_OOS", handler: "asset_script", asset_ids: ["ART_SECRET_OTHER"] },
        { assetManifest: manifest, taskScope: ["unity/Assets/Art/Icons/**"], unityProjectRelativePath: "unity" }
      ),
    (err) => err instanceof PerTaskConfigError && err.code === "P4T10_UNAUTHORIZED_ASSET_ID"
  );

  // 7. Non-asset_script handler rejected
  assert.throws(
    () =>
      resolvePerTaskAssetIds(
        { id: "T_CODEX", handler: "codex", asset_ids: ["ART_ICON_A"] },
        { assetManifest: manifest, taskScope: ["unity/Assets/Art/Icons/**"], unityProjectRelativePath: "unity" }
      ),
    (err) => err instanceof PerTaskConfigError && err.code === "P4T10_INVALID_ASSET_IDS"
  );
});

// ===========================================================================
// P4-T10 Part B: Worktree-Confined Per-Task `scene_job_path`
// ===========================================================================

test("P4-T10 (B): Per-task scene_job_path resolves strictly inside isolated worktree and rejects traversal, external absolute paths, Windows drive/UNC/backslash, symlink/junction escapes, missing files, and primary-repo access", () => {
  const fixture = createWorktreeFixture("gf-p4t10-scene-");
  try {
    const validJobRel = "unity/Assets/Editor/Jobs/stall-scene.json";
    const jobsDir = join(fixture.worktreeDir, "unity", "Assets", "Editor", "Jobs");
    mkdirSync(jobsDir, { recursive: true });
    const validJobAbs = join(jobsDir, "stall-scene.json");
    writeFileSync(
      validJobAbs,
      JSON.stringify({
        scenePath: "Assets/Scenes/MarketStall.unity",
        allowOverwrite: true,
        setup: "default_camera_and_light",
        objects: [{ name: "MarketStallRoot", active: true }]
      }),
      "utf8"
    );

    const primarySecretJob = join(fixture.primaryRepo, "secret-job.json");
    writeFileSync(
      primarySecretJob,
      JSON.stringify({ scenePath: "Assets/Scenes/Primary.unity", objects: [] }),
      "utf8"
    );

    // 1. Valid worktree-relative scene_job_path resolves cleanly inside worktree
    const resolved = resolveWorktreeConfinedSceneJob({
      worktreePath: fixture.worktreeDir,
      taskKey: "T04_SCENE",
      taskKind: "code_scene",
      taskSceneJobPath: validJobRel,
      unityProjectRelativePath: "unity"
    });
    assert.ok(resolved);
    assert.equal(resolved.source, "task_scene_job_path");
    assert.equal(resolved.payload.scenePath, "Assets/Scenes/MarketStall.unity");
    assert.ok(
      resolved.canonicalFilePath.toLowerCase().includes("worktrees"),
      "Must resolve strictly inside isolated worktree, never primary repo"
    );

    // 2. Unity-project-relative convenience resolution also stays inside isolated worktree
    const resolvedUnityRel = resolveWorktreeConfinedSceneJob({
      worktreePath: fixture.worktreeDir,
      taskKey: "T04_SCENE",
      taskKind: "code_scene",
      taskSceneJobPath: "Assets/Editor/Jobs/stall-scene.json",
      unityProjectRelativePath: "unity"
    });
    assert.ok(resolvedUnityRel);
    assert.equal(resolvedUnityRel.payload.scenePath, "Assets/Scenes/MarketStall.unity");

    // 3. Traversal escape (`..`) rejected
    assert.throws(
      () =>
        resolveWorktreeConfinedSceneJob({
          worktreePath: fixture.worktreeDir,
          taskKey: "T04_SCENE",
          taskKind: "code_scene",
          taskSceneJobPath: "../../primary-repo/secret-job.json"
        }),
      (err) => err instanceof PerTaskConfigError && err.code === "P4T10_SCENE_JOB_ESCAPE"
    );

    // 4. External absolute path & Windows drive/backslash rejected
    for (const badPath of [
      primarySecretJob,
      "/etc/passwd.json",
      "C:/outside/job.json",
      "unity\\Assets\\Editor\\Jobs\\stall-scene.json",
      "//server/share/job.json"
    ]) {
      assert.throws(
        () =>
          resolveWorktreeConfinedSceneJob({
            worktreePath: fixture.worktreeDir,
            taskKey: "T04_SCENE",
            taskKind: "code_scene",
            taskSceneJobPath: badPath
          }),
        (err) => err instanceof PerTaskConfigError && err.code === "P4T10_SCENE_JOB_ESCAPE",
        `Expected escape rejection for ${badPath}`
      );
    }

    // 5. Missing scene-job file rejected before Unity launch
    assert.throws(
      () =>
        resolveWorktreeConfinedSceneJob({
          worktreePath: fixture.worktreeDir,
          taskKey: "T04_SCENE",
          taskKind: "code_scene",
          taskSceneJobPath: "unity/Assets/Editor/Jobs/does-not-exist.json"
        }),
      (err) => err instanceof PerTaskConfigError && err.code === "P4T10_SCENE_JOB_MISSING"
    );

    // 6. ADR-08 / non-.json / non-code_scene task rejected
    assert.throws(
      () =>
        resolveWorktreeConfinedSceneJob({
          worktreePath: fixture.worktreeDir,
          taskKey: "T04_SCENE",
          taskKind: "code_scene",
          taskSceneJobPath: "unity/Assets/Scenes/Main.unity"
        }),
      (err) => err instanceof PerTaskConfigError && err.code === "P4T10_INVALID_SCENE_JOB_PATH"
    );
    assert.throws(
      () =>
        resolveWorktreeConfinedSceneJob({
          worktreePath: fixture.worktreeDir,
          taskKey: "T02_BUILD",
          taskKind: "build",
          taskSceneJobPath: validJobRel
        }),
      (err) => err instanceof PerTaskConfigError && err.code === "P4T10_INVALID_SCENE_JOB_PATH"
    );

    // 7. Symlink / junction escape rejected (uses directory junction on Windows when symlink priv unavailable!)
    const escapedLinkDir = join(fixture.worktreeDir, "unity", "Assets", "Editor", "Jobs", "linked-primary");
    let linkCreated = false;
    try {
      symlinkSync(fixture.primaryRepo, escapedLinkDir, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {
      // Fallback: file symlink attempt
      try {
        symlinkSync(primarySecretJob, join(fixture.worktreeDir, "unity", "Assets", "Editor", "Jobs", "sym-job.json"));
        linkCreated = true;
      } catch {
        linkCreated = false;
      }
    }
    if (linkCreated) {
      assert.throws(
        () =>
          resolveWorktreeConfinedSceneJob({
            worktreePath: fixture.worktreeDir,
            taskKey: "T04_SCENE",
            taskKind: "code_scene",
            taskSceneJobPath: "unity/Assets/Editor/Jobs/linked-primary/secret-job.json"
          }),
        (err) => err instanceof PerTaskConfigError && err.code === "P4T10_SCENE_JOB_ESCAPE"
      );
    }

    // 8. Legacy fallback CLI option preserved when task.scene_job_path is absent
    const fallback = resolveWorktreeConfinedSceneJob({
      worktreePath: fixture.worktreeDir,
      taskKey: "T04_SCENE",
      taskKind: "code_scene",
      taskSceneJobPath: undefined,
      fallbackCliSceneBuildJobPath: validJobAbs
    });
    assert.ok(fallback);
    assert.equal(fallback.source, "legacy_cli_option");
  } finally {
    fixture.cleanup();
  }
});

// ===========================================================================
// P4-T10 Part C & D: Per-Task `build_profile`, A2 Baseline/Lineage, Android/iOS Parity & Windows Deferred iOS
// ===========================================================================

test("P4-T10 (C & D): Per-task build_profile validates Android/iOS profiles, enforces REL_DEVELOPMENT_BUILD_FORBIDDEN, threads verified 40-hex gitCommitSha through iosMetadataPort, and preserves DEFERRED_PLATFORM_UNAVAILABLE on Windows", async () => {
  // 1. Valid profiles & legacy defaults
  const androidAab = resolvePerTaskBuildProfile({
    taskKey: "T05_AAB",
    taskBuildProfile: { target: "android", output_format: "aab", build_mode: "release_candidate" }
  });
  assert.equal(androidAab.target, "android");
  assert.equal(androidAab.outputFormat, "aab");
  assert.equal(androidAab.buildConfiguration, "release_candidate");
  assert.equal(androidAab.developmentBuild, false);

  const iosIpa = resolvePerTaskBuildProfile({
    taskKey: "T06_IOS",
    taskBuildProfile: { target: "ios", output_format: "ipa", build_mode: "release_candidate" }
  });
  assert.equal(iosIpa.target, "ios");
  assert.equal(iosIpa.outputFormat, "ipa");
  assert.equal(iosIpa.buildConfiguration, "release_candidate");

  const legacyDefault = resolvePerTaskBuildProfile({
    taskKey: "T05_LEGACY",
    taskBuildProfile: undefined,
    fallbackAndroidOutputFormat: "apk",
    fallbackAndroidBuildMode: "development"
  });
  assert.equal(legacyDefault.source, "legacy_cli_default");
  assert.equal(legacyDefault.target, "android");
  assert.equal(legacyDefault.outputFormat, "apk");
  assert.equal(legacyDefault.buildConfiguration, "development");

  // 2. Development build profile still triggers REL_DEVELOPMENT_BUILD_FORBIDDEN at release signing gate
  const devProfile = resolvePerTaskBuildProfile({
    taskKey: "T05_DEV",
    taskBuildProfile: { target: "android", output_format: "apk", build_mode: "development" }
  });
  const devGate = evaluateReleaseSigningGate({
    policy: { ...DEFAULT_RELEASE_SIGNING_POLICY, signingEnabled: true },
    projectId: "proj-1",
    featureRecordId: "feat-1",
    specRevisionId: "rev-1",
    specRevision: "rev-0001",
    snapshotHash: SNAPSHOT_HASH,
    specApproved: true,
    humanReviewCompleted: true,
    artifactId: "art-dev",
    artifactFormat: "apk",
    artifactBuildConfiguration: devProfile.buildConfiguration,
    actualArtifactSha256: "1".repeat(64),
    releaseChannel: "internal-qa",
    releaseApproval: undefined
  });
  assert.equal(devGate.allowed, false);
  assert.equal(devGate.errorCode, "REL_DEVELOPMENT_BUILD_FORBIDDEN");

  // 3. Invalid / mismatched / extra-key build profiles fail closed
  for (const badProfile of [
    { target: "android", output_format: "ipa", build_mode: "development" },
    { target: "ios", output_format: "apk", build_mode: "development" },
    { target: "webgl", output_format: "apk", build_mode: "development" },
    { target: "android", output_format: "apk", build_mode: "production_signed" },
    { target: "android", output_format: "apk", build_mode: "development", skipBaselineVerification: true }
  ]) {
    assert.throws(
      () => resolvePerTaskBuildProfile({ taskKey: "T_BAD", taskBuildProfile: badProfile }),
      (err) => err instanceof PerTaskConfigError && err.code === "P4T10_INVALID_BUILD_PROFILE"
    );
  }

  // 4. End-to-end ci_build with per-task Android AAB release_candidate profile + iOS IPA profile on Windows!
  const fixture = createWorktreeFixture("gf-p4t10-build-");
  try {
    // 4a. Android AAB release_candidate via build_profile
    const dbAab = createP4T10DbDouble(fixture, {
      buildProfile: { target: "android", output_format: "aab", build_mode: "release_candidate" }
    });
    const reposAab = createFactoryRepositories(dbAab);
    const seenAndroidRequests = [];
    const artifactStore = new LocalContentAddressedArtifactStore(fixture.artifactsRoot);
    const guardrails = new ScopeDiffGuardrails({
      policy: DEFAULT_GUARDRAIL_POLICY,
      unityProjectRelativePath: "unity"
    });
    const staticCheckRunner = new StaticCheckRunner({ guardrails });
    const leaseClaim = {
      leaseId: "lease-1",
      projectId: "proj-1",
      resourceType: "unity_editor",
      resourceKey: "slot-1",
      slotId: "slot-1",
      holderId: "runner-1",
      fencingToken: 9,
      taskId: "task-2",
      attemptId: "att-2"
    };
    const makePort = (db, repos, opts = {}) => {
      const iosMetadataPort = createIosBuildMetadataPortWithProvenance({
        project: { id: "proj-1", projectKey: "demo-game" },
        repos,
        artifactStore,
        resolveExpectedBaselineId: async (revId) =>
          (await repos.sourceBaselines.getVerifiedSourceBaselineByRevision(revId))?.id ?? null
      });
      const iosBuildPipeline = new IosBuildPipeline({
        unityAdapter: {
          async exportIos() {
            throw new Error("Unity iOS export must NEVER execute on Windows (win32)!");
          }
        }
      });
      return {
        iosMetadataPort,
        port: createCiBuildDispatchPort({
          config: {
            unity: { editorVersion: "6000.3.28f1" },
            budgets: { errorSliceMaxBytes: 4096 },
            paths: { artifactsRoot: fixture.artifactsRoot }
          },
          project: {
            id: "proj-1",
            projectKey: "demo-game",
            repoRoot: fixture.primaryRepo,
            unityProjectPath: join(fixture.primaryRepo, "unity")
          },
          expectedRepoRoot: fixture.primaryRepo,
          db,
          repos,
          workflow: {
            async recordFailure() {
              return { task: { id: "task-2", currentState: "Failed" } };
            },
            async resolveFailedTask() {
              return { task: { id: "task-2", currentState: "Blocked" } };
            },
            async enterStaticCheck() {},
            async recordStaticCheckPass() {},
            async completeStaticCheckPass() {
              return { task: { id: "task-2", currentState: "Human Review" } };
            }
          },
          scheduler: {
            defaultLeaseTtlMs: 300_000,
            async startClaimedTask() {
              return {
                task: {
                  id: "task-2",
                  taskKey: "T02_BUILD",
                  projectId: "proj-1",
                  featureRecordId: "feat-1",
                  specRevisionId: "rev-1",
                  scope: ["unity/Assets/Scenes/**"],
                  currentState: "Running"
                },
                attempt: {
                  id: "att-2",
                  taskRunId: "run-2",
                  taskId: "task-2",
                  specRevisionId: "rev-1",
                  attemptNumber: 1,
                  attemptKind: "initial",
                  state: "Running"
                }
              };
            }
          },
          leaseManager: {
            startLeaseHeartbeat(lease) {
              const ac = new AbortController();
              return {
                currentClaim: lease,
                failed: false,
                signal: ac.signal,
                assertHealthy() {},
                async stop() {}
              };
            },
            async assertLeaseFencingValid() {},
            async releaseClaimedLease() {}
          },
          worktreeManager: {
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
                branchName: "feat/p4t10-feature",
                beforeTaskRef: fixture.featureCommitSha,
                lease: leaseClaim
              };
            }
          },
          worktreeManagersBySlot: new Map(),
          guardrails,
          staticCheckRunner,
          effectiveArtifactsRoot: fixture.artifactsRoot,
          artifactStore,
          androidBuildPipeline: {
            async buildInternalAndroid(request) {
              seenAndroidRequests.push(request);
              mkdirSync(request.outputDirectory, { recursive: true });
              const outFile = join(request.outputDirectory, `out.${request.outputFormat}`);
              const bytes = Buffer.from(`SYNTHETIC_${request.outputFormat.toUpperCase()}`);
              writeFileSync(outFile, bytes);
              return {
                status: "PASS",
                errorCode: null,
                summary: "Simulated Android build PASS",
                errorSlice: null,
                projectId: "proj-1",
                featureRecordId: "feat-1",
                specRevisionId: "rev-1",
                specRevision: "rev-0001",
                snapshotHash: SNAPSHOT_HASH,
                taskId: "task-2",
                attemptId: "att-2",
                outputFormat: request.outputFormat,
                unityEditorVersion: "6000.3.28f1",
                developmentBuild: request.development,
                buildConfiguration: request.development ? "development" : "release_candidate",
                signingStatus: "unsigned",
                durationMs: 50,
                artifact: {
                  format: request.outputFormat,
                  filePath: outFile,
                  fileName: `out.${request.outputFormat}`,
                  byteLength: bytes.byteLength,
                  sha256: sha256Buffer(bytes),
                  modifiedAtUtc: new Date().toISOString()
                }
              };
            }
          },
          iosBuildPipeline,
          iosMetadataPort,
          iosPlatformOverride: opts.iosPlatformOverride ?? "win32",
          env: process.env
        })
      };
    };

    const dispatchCtx = {
      featureId: "p4t10-feature",
      actor: "worker:ci",
      claim: {
        specRevision: "rev-0001",
        snapshotHash: SNAPSHOT_HASH,
        reviewGateMode: "per_task",
        slot: { slotId: "slot-1", projectId: "proj-1", featureRecordId: "feat-1", lease: leaseClaim },
        task: {
          id: "task-2",
          taskKey: "T02_BUILD",
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          kind: "build",
          complexity: "deterministic",
          handler: "ci_build",
          scope: ["unity/Assets/Scenes/**"],
          currentState: "Ready"
        },
        attempt: {
          id: "att-2",
          taskRunId: "run-2",
          taskId: "task-2",
          specRevisionId: "rev-1",
          attemptNumber: 1,
          attemptKind: "initial",
          state: "Ready"
        }
      }
    };

    const { port: portAab } = makePort(dbAab, reposAab);
    const resAab = await portAab.executeCiBuildTask(dispatchCtx);
    assert.equal(resAab.status, "HUMAN_REVIEW_PENDING", resAab.summary);
    assert.equal(seenAndroidRequests.length, 1);
    assert.equal(seenAndroidRequests[0].outputFormat, "aab");
    assert.equal(seenAndroidRequests[0].development, false);
    const androidArt = [...dbAab.state.productArtifacts.values()][0];
    assert.equal(androidArt.artifact_type, "aab");
    assert.equal(androidArt.git_commit_sha, fixture.featureCommitSha);
    assert.equal(androidArt.metadata_json.baselineId, "base-1");

    // 4b. iOS IPA build_profile on Windows -> DEFERRED_PLATFORM_UNAVAILABLE + verified 40-hex gitCommitSha persisted!
    const dbIosWin = createP4T10DbDouble(fixture, {
      buildProfile: { target: "ios", output_format: "ipa", build_mode: "release_candidate" }
    });
    const reposIosWin = createFactoryRepositories(dbIosWin);
    const { port: portIosWin, iosMetadataPort } = makePort(dbIosWin, reposIosWin, {
      iosPlatformOverride: "win32"
    });
    const resIosWin = await portIosWin.executeCiBuildTask(dispatchCtx);
    assert.equal(resIosWin.status, "BLOCKED");
    assert.equal(resIosWin.errorCode, "DEFERRED_PLATFORM_UNAVAILABLE");
    assert.equal(resIosWin.commitSha, fixture.featureCommitSha);
    assert.equal(resIosWin.metadata.platformDeferred, true);
    assert.equal(resIosWin.metadata.artifactPromoted, false);
    assert.equal(dbIosWin.state.productArtifacts.size, 0, "Windows iOS must NEVER fabricate an IPA artifact");
    const iosBuildRec = [...dbIosWin.state.buildRecords.values()][0];
    assert.ok(iosBuildRec, "iosMetadataPort must record DEFERRED_PLATFORM_UNAVAILABLE audit row");
    assert.equal(iosBuildRec.build_target, "ios");
    assert.equal(iosBuildRec.build_status, "DEFERRED_PLATFORM_UNAVAILABLE");
    assert.equal(
      iosBuildRec.git_commit_sha,
      fixture.featureCommitSha,
      "Android and iOS metadata must record the EXACT same verified 40-hex gitCommitSha (P4-DEC-006 A)"
    );

    // 4c. iOS metadata port rejects malformed/missing SHA, development IPA promotion, and quarantined baseline!
    await assert.rejects(
      () =>
        iosMetadataPort.recordIosBuild({
          status: "DEFERRED_PLATFORM_UNAVAILABLE",
          executed: false,
          exitCode: null,
          terminationKind: null,
          errorCode: "IOS_PLATFORM_UNAVAILABLE",
          summary: "bad sha",
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          specRevision: "rev-0001",
          snapshotHash: SNAPSHOT_HASH,
          taskId: "task-2",
          taskKey: "T02_BUILD",
          attemptId: "att-2",
          gitCommitSha: "not-a-valid-40-hex-sha",
          buildConfiguration: "release_candidate",
          targetPlatform: "ios",
          optionalPipeline: true,
          blocksAndroidMvp: false,
          signingStatus: "unsigned",
          published: false,
          publishAuthorizationRequired: true,
          humanReviewCompleted: false,
          toolchain: { overallStatus: "DEFERRED_PLATFORM_UNAVAILABLE", hostPlatform: "win32", checkedAtUtc: "", components: [], reasons: [] },
          unityExportOperation: null,
          archivePath: null,
          ipaArtifact: null,
          startedAtUtc: "",
          finishedAtUtc: "",
          durationMs: 0
        }),
      /commit|SHA|hex/i
    );

    // Mock PASS iOS IPA with verified 40-hex gitCommitSha promotes cleanly with same provenance as Android;
    // then quarantined baseline blocks iOS PASS promotion with REL_BASELINE_INVALIDATED!
    const fakeIpaPath = join(fixture.root, "mock-app.ipa");
    const fakeIpaBytes = Buffer.from("PK\x03\x04MOCK_IPA_TIER_A");
    writeFileSync(fakeIpaPath, fakeIpaBytes);
    const makeMockIosPass = (overridesPass = {}) => ({
      status: "PASS",
      executed: true,
      exitCode: 0,
      terminationKind: "succeeded",
      errorCode: null,
      summary: "Mock macOS iOS IPA PASS (Tier A only)",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      taskId: "task-2",
      taskKey: "T02_BUILD",
      attemptId: "att-2",
      gitCommitSha: fixture.featureCommitSha,
      buildConfiguration: "release_candidate",
      targetPlatform: "ios",
      optionalPipeline: true,
      blocksAndroidMvp: false,
      signingStatus: "production_signed",
      published: false,
      publishAuthorizationRequired: true,
      humanReviewCompleted: false,
      toolchain: { overallStatus: "AVAILABLE", hostPlatform: "darwin", checkedAtUtc: "", components: [], reasons: [] },
      unityExportOperation: null,
      archivePath: "/mock/Unity-iPhone.xcarchive",
      ipaArtifact: {
        format: "ipa",
        filePath: fakeIpaPath,
        fileName: "mock-app.ipa",
        byteLength: fakeIpaBytes.byteLength,
        sha256: sha256Buffer(fakeIpaBytes),
        modifiedAtUtc: new Date().toISOString()
      },
      startedAtUtc: "",
      finishedAtUtc: "",
      durationMs: 120,
      ...overridesPass
    });

    // Missing gitCommitSha on PASS iOS IPA fails closed
    await assert.rejects(
      () => iosMetadataPort.recordIosBuild(makeMockIosPass({ gitCommitSha: null })),
      (err) => err instanceof ReleaseGateError && err.code === "REL_SOURCE_IDENTITY_MISMATCH"
    );
    // Development buildConfiguration on PASS iOS IPA fails closed with REL_DEVELOPMENT_BUILD_FORBIDDEN
    await assert.rejects(
      () => iosMetadataPort.recordIosBuild(makeMockIosPass({ buildConfiguration: "development" })),
      (err) => err instanceof ReleaseGateError && err.code === "REL_DEVELOPMENT_BUILD_FORBIDDEN"
    );
    // Clean verified PASS iOS IPA commits matching 40-hex gitCommitSha & baselineId
    await iosMetadataPort.recordIosBuild(makeMockIosPass());
    const promotedIpa = [...dbIosWin.state.productArtifacts.values()][0];
    assert.ok(promotedIpa);
    assert.equal(promotedIpa.artifact_type, "ipa");
    assert.equal(promotedIpa.git_commit_sha, fixture.featureCommitSha);
    assert.equal(promotedIpa.metadata_json.baselineId, "base-1");

    // Quarantined baseline blocks iOS PASS promotion with REL_BASELINE_INVALIDATED
    dbIosWin.quarantineBaseline("base-1", "rev-1", "q-ios-1");
    await assert.rejects(
      () => iosMetadataPort.recordIosBuild(makeMockIosPass()),
      (err) => err instanceof ReleaseGateError && err.code === "REL_BASELINE_INVALIDATED"
    );

    // 4d. All four approved runtime handlers accounted for with exact schema contract
    assert.deepEqual(
      [...RUNTIME_TASK_HANDLERS],
      ["asset_script", "ci_build", "antigravity", "codex"],
      "Must preserve the exact 4 approved runtime handlers without inventing new handler kinds"
    );
  } finally {
    fixture.cleanup();
  }
});
