import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertHumanReviewActor,
  ChildProcessGitRunner,
  createAuthoritativeInTxProvenanceValidator,
  createFactoryRepositories,
  createGitSourceBaselineInspector,
  DEFAULT_GUARDRAIL_POLICY,
  DEFAULT_RELEASE_SIGNING_POLICY,
  evaluateArtifactProvenanceValidity,
  executeGuardedReleaseApprove,
  executeGuardedReleaseSign,
  loadAuthoritativeRevisionProvenanceContext,
  LocalContentAddressedArtifactStore,
  ReleaseGateError,
  ScopeDiffGuardrails,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  StaticCheckRunner,
  TASK_CASCADE_INVALIDATED_EVENT_TYPE,
  WorkflowError
} from "@game-factory/core";
import { createCiBuildDispatchPort } from "../dist/index.js";

const SNAPSHOT_HASH = "e".repeat(64);
const TARGET_SCENE = "Assets/Scenes/Main.unity";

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

function createRepoWithWorktreeFixture(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const primaryRepo = join(root, "primary-repo");
  const worktreeDir = join(root, "worktrees", "slot-1");
  const artifactsRoot = join(root, "artifacts");

  mkdirSync(primaryRepo, { recursive: true });
  mkdirSync(join(root, "worktrees"), { recursive: true });
  mkdirSync(artifactsRoot, { recursive: true });

  runGit(["init", "-b", "main"], primaryRepo);
  runGit(["config", "user.name", "P4T09 Repair Test"], primaryRepo);
  runGit(["config", "user.email", "p4t09-repair@example.invalid"], primaryRepo);
  writeFileSync(join(primaryRepo, ".gitignore"), "unity/Library/\nunity/Temp/\n", "utf8");
  mkdirSync(join(primaryRepo, "unity", "Assets", "Scripts"), { recursive: true });
  mkdirSync(join(primaryRepo, "unity", "Assets", "Scenes"), { recursive: true });
  mkdirSync(join(primaryRepo, "unity", "ProjectSettings"), { recursive: true });
  writeFileSync(
    join(primaryRepo, "unity", "ProjectSettings", "ProjectVersion.txt"),
    "m_EditorVersion: 6000.3.28f1\n",
    "utf8"
  );
  writeFileSync(join(primaryRepo, "unity", "Assets", "Scripts", "Base.cs"), "// base\n", "utf8");
  writeFileSync(join(primaryRepo, "unity", "Assets", "Scenes", "Main.unity"), "%YAML 1.1\n", "utf8");
  runGit(["add", "."], primaryRepo);
  runGit(["commit", "-m", "chore: clean base"], primaryRepo);
  const baseCommitSha = runGit(["rev-parse", "HEAD"], primaryRepo);
  const baseTreeSha = runGit(["rev-parse", "HEAD^{tree}"], primaryRepo);

  runGit(["worktree", "add", "-b", "feat/p4t09-repair", worktreeDir, "main"], primaryRepo);
  writeFileSync(
    join(worktreeDir, "unity", "Assets", "Scripts", "Base.cs"),
    "// task-1 authorized commit\n",
    "utf8"
  );
  runGit(["add", "unity/Assets/Scripts/Base.cs"], worktreeDir);
  runGit(["commit", "-m", "feat: authorized task commit"], worktreeDir);
  const task1CommitSha = runGit(["rev-parse", "HEAD"], worktreeDir);
  const task1TreeSha = runGit(["rev-parse", "HEAD^{tree}"], worktreeDir);

  return {
    root,
    primaryRepo,
    worktreeDir,
    unityProjectInWorktree: join(worktreeDir, "unity"),
    artifactsRoot,
    baseCommitSha,
    baseTreeSha,
    task1CommitSha,
    task1TreeSha,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

/**
 * Full transactional in-memory DB double supporting P4-T09 P1-01..P1-04 production paths
 * (FactoryRepositories + real SourceBaselineRepository + TaskPersistenceRepository + ArtifactsReleaseRepository).
 */
function createProductionDbDouble(seed) {
  const clone = (src) => ({
    features: new Map([...src.features.entries()].map(([k, v]) => [k, { ...v }])),
    specRevisions: new Map([...src.specRevisions.entries()].map(([k, v]) => [k, { ...v }])),
    specApprovals: src.specApprovals.map((x) => ({ ...x })),
    baselines: new Map([...src.baselines.entries()].map(([k, v]) => [k, { ...v }])),
    tasks: new Map([...src.tasks.entries()].map(([k, v]) => [k, { ...v }])),
    taskDependencies: src.taskDependencies.map((x) => ({ ...x })),
    taskAttempts: new Map([...src.taskAttempts.entries()].map(([k, v]) => [k, { ...v }])),
    reviewActions: src.reviewActions.map((x) => ({ ...x })),
    resourceLeases: new Map([...src.resourceLeases.entries()].map(([k, v]) => [k, { ...v }])),
    buildRecords: new Map([...src.buildRecords.entries()].map(([k, v]) => [k, { ...v }])),
    productArtifacts: new Map(
      [...src.productArtifacts.entries()].map(([k, v]) => [
        k,
        { ...v, metadata_json: { ...(v.metadata_json ?? {}) } }
      ])
    ),
    releaseApprovals: new Map([...src.releaseApprovals.entries()].map(([k, v]) => [k, { ...v }])),
    signingEvents: new Map([...src.signingEvents.entries()].map(([k, v]) => [k, { ...v }])),
    auditEvents: src.auditEvents.map((x) => ({
      ...x,
      payload_json:
        typeof x.payload_json === "object" && x.payload_json !== null
          ? { ...x.payload_json }
          : x.payload_json
    }))
  });

  let state = {
    features: new Map((seed.features ?? []).map((x) => [x.id, { ...x }])),
    specRevisions: new Map((seed.specRevisions ?? []).map((x) => [x.id, { ...x }])),
    specApprovals: (seed.specApprovals ?? []).map((x) => ({ ...x })),
    baselines: new Map((seed.baselines ?? []).map((x) => [x.spec_revision_id, { ...x }])),
    tasks: new Map((seed.tasks ?? []).map((x) => [x.id, { ...x }])),
    taskDependencies: (seed.taskDependencies ?? []).map((x) => ({ ...x })),
    taskAttempts: new Map((seed.taskAttempts ?? []).map((x) => [x.id, { ...x }])),
    reviewActions: (seed.reviewActions ?? []).map((x) => ({ ...x })),
    resourceLeases: new Map((seed.resourceLeases ?? []).map((x) => [x.id, { ...x }])),
    buildRecords: new Map((seed.buildRecords ?? []).map((x) => [x.id, { ...x }])),
    productArtifacts: new Map((seed.productArtifacts ?? []).map((x) => [x.id, { ...x }])),
    releaseApprovals: new Map((seed.releaseApprovals ?? []).map((x) => [x.id, { ...x }])),
    signingEvents: new Map((seed.signingEvents ?? []).map((x) => [x.id, { ...x }])),
    auditEvents: (seed.auditEvents ?? []).map((x) => ({ ...x }))
  };

  function makeExecutor(s) {
    return {
      async query(rawSql, params = []) {
        const sql = rawSql.replace(/\s+/g, " ").trim();
        const lower = sql.toLowerCase();

        if (lower.startsWith("set local")) return { rows: [], rowCount: 0 };

        // features
        if (lower.includes("from features where id = $1")) {
          const f = s.features.get(params[0]);
          return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
        }
        // spec_revisions
        if (lower.includes("from spec_revisions where id = $1")) {
          const r = s.specRevisions.get(params[0]);
          return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
        }
        // spec_approvals
        if (lower.includes("from spec_approvals where spec_revision_id = $1")) {
          const rows = s.specApprovals.filter((a) => a.spec_revision_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        // spec_revision_source_baselines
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
        // tasks
        if (lower.includes("from tasks where id = $1")) {
          const t = s.tasks.get(params[0]);
          return { rows: t ? [t] : [], rowCount: t ? 1 : 0 };
        }
        if (lower.includes("from tasks where spec_revision_id = $1")) {
          const rows = [...s.tasks.values()].filter((t) => t.spec_revision_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        // task_dependencies
        if (lower.includes("from task_dependencies where spec_revision_id = $1")) {
          const rows = s.taskDependencies.filter((d) => d.spec_revision_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        // task_attempts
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
        // review_actions
        if (lower.includes("from review_actions") && lower.includes("decision in ('rework', 'block')")) {
          const rows = s.reviewActions.filter(
            (r) =>
              r.spec_revision_id === params[0] &&
              (r.decision === "rework" || r.decision === "block")
          );
          return { rows, rowCount: rows.length };
        }
        // resource_leases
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
        // build_records
        if (
          lower.includes(
            "from build_records br where br.id = (select build_record_id from product_artifacts where id = $1)"
          )
        ) {
          const pa = s.productArtifacts.get(params[0]);
          const br = pa?.build_record_id ? s.buildRecords.get(pa.build_record_id) : undefined;
          return { rows: br ? [br] : [], rowCount: br ? 1 : 0 };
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
        // product_artifacts
        if (lower.startsWith("select * from product_artifacts where id = $1")) {
          const pa = s.productArtifacts.get(params[0]);
          return { rows: pa ? [pa] : [], rowCount: pa ? 1 : 0 };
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
        // release_approvals
        if (lower.startsWith("select * from release_approvals where id = $1")) {
          const rel = s.releaseApprovals.get(params[0]);
          return { rows: rel ? [rel] : [], rowCount: rel ? 1 : 0 };
        }
        if (lower.startsWith("insert into release_approvals")) {
          const row = {
            id: params[0],
            project_id: params[1],
            feature_record_id: params[2],
            spec_revision_id: params[3],
            spec_revision: params[4],
            snapshot_hash: params[5],
            artifact_id: params[6],
            artifact_sha256: params[7],
            release_channel: params[8],
            decision: params[9],
            actor: params[10],
            identity_assurance_level: params[11],
            note: params[12],
            idempotency_key: params[13],
            decided_at: new Date().toISOString()
          };
          s.releaseApprovals.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }
        // signing_events
        if (lower.startsWith("insert into signing_events")) {
          const row = {
            id: params[0],
            project_id: params[1],
            feature_record_id: params[2],
            spec_revision_id: params[3],
            release_approval_id: params[4],
            source_artifact_id: params[5],
            source_artifact_sha256: params[6],
            signed_artifact_id: params[7],
            signed_artifact_sha256: params[8],
            release_channel: params[9],
            signing_tool: params[10],
            status: params[11],
            actor: params[12],
            summary: params[13],
            created_at: new Date().toISOString()
          };
          s.signingEvents.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }
        // audit_events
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
    quarantineBaseline(baselineId = "base-1", specRevisionId = "rev-1", id = "q-1") {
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
          reason: "emergency quarantine",
          idempotency_key: `quar-${id}`,
          quarantined_at: new Date().toISOString()
        },
        created_at: new Date().toISOString()
      });
    },
    addReworkRejection(taskId, attemptId, specRevisionId = "rev-1") {
      state.reviewActions.push({
        id: `ra-rework-${attemptId}`,
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: specRevisionId,
        task_id: taskId,
        attempt_id: attemptId,
        decision: "rework",
        actor: "human:reviewer"
      });
    },
    addCascadeInvalidation(taskId, attemptId, specRevisionId = "rev-1") {
      state.auditEvents.push({
        id: `ci-${attemptId}`,
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: specRevisionId,
        task_id: taskId,
        attempt_id: attemptId,
        review_action_id: "ra-rework-src",
        event_type: TASK_CASCADE_INVALIDATED_EVENT_TYPE,
        actor: "human:reviewer",
        payload_json: {
          invalidated_attempt_id: attemptId,
          invalidated_attempt_ids: [attemptId]
        },
        created_at: new Date().toISOString()
      });
    },
    async query(sql, params) {
      return makeExecutor(state).query(sql, params);
    },
    async withTransaction(fn) {
      const staged = clone(state);
      const result = await fn(makeExecutor(staged));
      state = staged;
      return result;
    }
  };
}

function makeSeed(fixture, overrides = {}) {
  const now = new Date().toISOString();
  const baseSeed = {
    features: [
      {
        id: "feat-1",
        project_id: "proj-1",
        feature_id: "p4t09-repair",
        title: "P4T09 Repair",
        git_branch: "feat/p4t09-repair",
        review_gate_mode: "per_task",
        status: "in_progress",
        active_spec_revision_id: "rev-1",
        created_at: now,
        updated_at: now
      }
    ],
    specRevisions: [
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
          feature_id: "p4t09-repair",
          tasks: [
            { id: "T01", kind: "code", handler: "codex", scope: ["unity/Assets/Scripts/**"] },
            {
              id: "T02_BUILD",
              kind: "build",
              handler: "ci_build",
              depends_on: ["T01"],
              scenes: [TARGET_SCENE],
              scope: ["unity/Assets/Scenes/**"]
            }
          ]
        },
        spec_md_sha256: SNAPSHOT_HASH,
        plan_md_sha256: SNAPSHOT_HASH,
        tasks_json_sha256: SNAPSHOT_HASH,
        created_at: now
      }
    ],
    specApprovals: [
      {
        id: "sa-1",
        spec_revision_id: "rev-1",
        decision: "approved"
      }
    ],
    baselines: [
      {
        id: "base-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        spec_revision: "rev-0001",
        snapshot_hash: SNAPSHOT_HASH,
        feature_branch: "feat/p4t09-repair",
        baseline_commit_sha: fixture.baseCommitSha,
        baseline_tree_sha: fixture.baseTreeSha,
        verification_method: "verified_clean_base",
        remediation_summary: null,
        resolved_invalidation_ids_json: [],
        actor: "human:owner",
        idempotency_key: "base-idem-1",
        verified_at: now
      }
    ],
    tasks: [
      {
        id: "task-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        task_key: "T01",
        title: "Code task",
        kind: "code",
        complexity: "complex",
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
        latest_commit_sha: fixture.task1CommitSha,
        created_at: now,
        updated_at: now
      },
      {
        id: "task-2",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        task_key: "T02_BUILD",
        title: "Android build",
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
        latest_commit_sha: fixture.task1CommitSha,
        created_at: now,
        updated_at: now
      }
    ],
    taskDependencies: [
      { spec_revision_id: "rev-1", task_id: "task-2", depends_on_task_id: "task-1", created_at: now }
    ],
    taskAttempts: [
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
        commit_sha: fixture.task1CommitSha,
        started_at: now,
        finished_at: now,
        created_at: now,
        updated_at: now
      },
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
        before_task_ref: fixture.task1CommitSha,
        commit_sha: fixture.task1CommitSha,
        started_at: now,
        finished_at: null,
        created_at: now,
        updated_at: now
      }
    ],
    resourceLeases: [
      {
        id: "lease-1",
        project_id: "proj-1",
        resource_type: "unity_editor",
        resource_key: "slot-1",
        slot_id: "slot-1",
        holder_id: "runner-1",
        fencing_token: 7,
        task_id: "task-2",
        attempt_id: "att-2",
        status: "active",
        expires_at: new Date(Date.now() + 60_000).toISOString()
      }
    ]
  };
  return { ...baseSeed, ...overrides };
}

function buildCiPortForProductionDb(fixture, db, options = {}) {
  const repos = createFactoryRepositories(db);
  let unityLaunchCount = 0;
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
    fencingToken: 7,
    taskId: "task-2",
    attemptId: "att-2"
  };

  const port = createCiBuildDispatchPort({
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
          branchName: "feat/p4t09-repair",
          beforeTaskRef: fixture.task1CommitSha,
          lease: leaseClaim
        };
      }
    },
    worktreeManagersBySlot: new Map(),
    guardrails,
    staticCheckRunner,
    effectiveArtifactsRoot: fixture.artifactsRoot,
    artifactStore,
    androidBuildMode: options.androidBuildMode ?? "release_candidate",
    androidBuildPipeline: {
      async buildInternalAndroid(request) {
        unityLaunchCount += 1;
        if (options.onDuringBuild) {
          await options.onDuringBuild();
        }
        mkdirSync(request.outputDirectory, { recursive: true });
        const apkPath = join(request.outputDirectory, `build-${unityLaunchCount}.apk`);
        const bytes = Buffer.from(`PK\x03\x04SYNTHETIC_RC_APK_${unityLaunchCount}`);
        writeFileSync(apkPath, bytes);
        return {
          status: "PASS",
          errorCode: null,
          summary: "Mock RC Android APK PASS",
          errorSlice: null,
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          specRevision: "rev-0001",
          snapshotHash: SNAPSHOT_HASH,
          taskId: "task-2",
          attemptId: "att-2",
          outputFormat: "apk",
          unityEditorVersion: "6000.3.28f1",
          developmentBuild: false,
          buildConfiguration: "release_candidate",
          signingStatus: "unsigned",
          durationMs: 100,
          artifact: {
            format: "apk",
            filePath: apkPath,
            fileName: `build-${unityLaunchCount}.apk`,
            byteLength: bytes.byteLength,
            sha256: sha256Buffer(bytes),
            modifiedAtUtc: new Date().toISOString()
          }
        };
      }
    },
    env: process.env
  });

  const dispatchContext = {
    featureId: "p4t09-repair",
    actor: "worker:ci",
    claim: {
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      reviewGateMode: "per_task",
      slot: {
        slotId: "slot-1",
        projectId: "proj-1",
        featureRecordId: "feat-1",
        lease: leaseClaim
      },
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

  return {
    port,
    repos,
    dispatchContext,
    getUnityLaunchCount: () => unityLaunchCount
  };
}

// ===========================================================================
// P1-01: Production Android Build Promotion (createCiBuildDispatchPort)
// ===========================================================================

test("P4-T09 P1-01: Production ci_build blocks unverified, quarantined, superseded, cascade-invalidated, and mid-build quarantined baselines while allowing verified clean builds", async () => {
  const fixture = createRepoWithWorktreeFixture("gf-p4t09-p101-");
  try {
    // 1. Unverified baseline -> blocked BEFORE Unity launch
    const dbUnverified = createProductionDbDouble(makeSeed(fixture, { baselines: [] }));
    const hUnverified = buildCiPortForProductionDb(fixture, dbUnverified);
    const rUnverified = await hUnverified.port.executeCiBuildTask(hUnverified.dispatchContext);
    assert.equal(rUnverified.status, "BLOCKED");
    assert.equal(rUnverified.errorCode, "REL_BASELINE_UNVERIFIED");
    assert.equal(hUnverified.getUnityLaunchCount(), 0, "Unity must NOT launch without verified A2 baseline");
    assert.equal(dbUnverified.state.productArtifacts.size, 0);

    // 2. Quarantined baseline -> blocked BEFORE Unity launch
    const dbQuar = createProductionDbDouble(makeSeed(fixture));
    dbQuar.quarantineBaseline("base-1", "rev-1", "q-pre");
    const hQuar = buildCiPortForProductionDb(fixture, dbQuar);
    const rQuar = await hQuar.port.executeCiBuildTask(hQuar.dispatchContext);
    assert.equal(rQuar.status, "BLOCKED");
    assert.equal(rQuar.errorCode, "REL_BASELINE_INVALIDATED");
    assert.equal(hQuar.getUnityLaunchCount(), 0);
    assert.equal(dbQuar.state.productArtifacts.size, 0);

    // 3. Superseded revision -> blocked BEFORE Unity launch
    const seedSup = makeSeed(fixture);
    seedSup.features[0].active_spec_revision_id = "rev-2";
    const dbSup = createProductionDbDouble(seedSup);
    const hSup = buildCiPortForProductionDb(fixture, dbSup);
    const rSup = await hSup.port.executeCiBuildTask(hSup.dispatchContext);
    assert.equal(rSup.status, "BLOCKED");
    assert.equal(rSup.errorCode, "REL_STALE_SUPERSEDED_REVISION");
    assert.equal(hSup.getUnityLaunchCount(), 0);

    // 4. Cascade-invalidated attempt -> blocked BEFORE Unity launch
    const dbCascade = createProductionDbDouble(makeSeed(fixture));
    dbCascade.addCascadeInvalidation("task-2", "att-2", "rev-1");
    const hCascade = buildCiPortForProductionDb(fixture, dbCascade);
    const rCascade = await hCascade.port.executeCiBuildTask(hCascade.dispatchContext);
    assert.equal(rCascade.status, "BLOCKED");
    assert.equal(rCascade.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");
    assert.equal(hCascade.getUnityLaunchCount(), 0);

    // 5. Valid accepted A2 baseline -> Unity runs & promotes with baselineId bound
    const dbOk = createProductionDbDouble(makeSeed(fixture));
    const hOk = buildCiPortForProductionDb(fixture, dbOk);
    const rOk = await hOk.port.executeCiBuildTask(hOk.dispatchContext);
    assert.equal(rOk.status, "HUMAN_REVIEW_PENDING", rOk.summary);
    assert.equal(hOk.getUnityLaunchCount(), 1);
    assert.equal(dbOk.state.productArtifacts.size, 1);
    const promotedArt = [...dbOk.state.productArtifacts.values()][0];
    assert.equal(promotedArt.metadata_json.baselineId, "base-1");
    assert.equal(promotedArt.git_commit_sha, fixture.task1CommitSha);

    // 6. Mid-build emergency quarantine (during Unity build) -> fails closed at promotion with REL_BASELINE_INVALIDATED!
    const dbMidQuar = createProductionDbDouble(makeSeed(fixture));
    const hMidQuar = buildCiPortForProductionDb(fixture, dbMidQuar, {
      onDuringBuild: async () => {
        dbMidQuar.quarantineBaseline("base-1", "rev-1", "q-mid-build");
      }
    });
    const rMidQuar = await hMidQuar.port.executeCiBuildTask(hMidQuar.dispatchContext);
    assert.equal(rMidQuar.status, "BLOCKED");
    assert.equal(rMidQuar.errorCode, "REL_BASELINE_INVALIDATED");
    assert.equal(hMidQuar.getUnityLaunchCount(), 1);
    assert.equal(dbMidQuar.state.productArtifacts.size, 0, "Mid-build quarantine MUST block product_artifacts promotion");
    const passBuilds = [...dbMidQuar.state.buildRecords.values()].filter((b) => b.build_status === "PASS");
    assert.equal(passBuilds.length, 0, "Mid-build quarantine MUST NOT commit build_records(PASS)");
  } finally {
    fixture.cleanup();
  }
});

// ===========================================================================
// P1-02 & P1-03: Authoritative Provenance Loader, Non-Human Actor, & Mandatory In-Tx Validation
// ===========================================================================

test("P4-T09 P1-02 & P1-03: Authoritative provenance loader handles valid post-baseline commits, rejects unknown/rejected/cascade-invalidated/missing-history/non-human actors, and enforces mandatory in-tx validation even when optional callbacks are omitted", async () => {
  const fixture = createRepoWithWorktreeFixture("gf-p4t09-p102-");
  try {
    const db = createProductionDbDouble(makeSeed(fixture));
    // Mark task-2 completed for release approval/signing
    db.state.tasks.get("task-2").current_state = "Completed";
    db.state.taskAttempts.get("att-2").state = "Completed";
    const repos = createFactoryRepositories(db);
    const gitInspector = createGitSourceBaselineInspector(
      new ChildProcessGitRunner(),
      fixture.worktreeDir
    );

    const feature = {
      id: "feat-1",
      projectId: "proj-1",
      featureId: "p4t09-repair",
      gitBranch: "feat/p4t09-repair",
      activeSpecRevisionId: "rev-1",
      reviewGateMode: "per_task"
    };
    const revision = {
      id: "rev-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH
    };

    const sourceFile = join(fixture.root, "rc-unsigned.apk");
    writeFileSync(sourceFile, "unsigned-rc-apk-bytes", "utf8");
    const sourceSha = sha256Buffer(readFileSync(sourceFile));

    const buildArt = {
      id: "art-rc-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      taskId: "task-2",
      attemptId: "att-2",
      buildRecordId: null,
      gitCommitSha: fixture.task1CommitSha,
      artifactType: "apk",
      storageBackend: "local_fs",
      storageRef: "demo-game/p4t09-repair/apk/rc-unsigned.apk",
      fileName: "rc-unsigned.apk",
      byteLength: Buffer.byteLength("unsigned-rc-apk-bytes", "utf8"),
      sha256: sourceSha,
      buildTarget: "android",
      unityVersion: "6000.3.28f1",
      buildConfiguration: "release_candidate",
      signingStatus: "unsigned",
      metadata: { baselineId: "base-1" },
      createdBy: "worker:ci",
      createdAt: new Date().toISOString()
    };
    db.state.productArtifacts.set(buildArt.id, {
      id: buildArt.id,
      project_id: buildArt.projectId,
      feature_record_id: buildArt.featureRecordId,
      spec_revision_id: buildArt.specRevisionId,
      spec_revision: buildArt.specRevision,
      snapshot_hash: buildArt.snapshotHash,
      task_id: buildArt.taskId,
      attempt_id: buildArt.attemptId,
      build_record_id: null,
      git_commit_sha: buildArt.gitCommitSha,
      artifact_type: buildArt.artifactType,
      storage_backend: buildArt.storageBackend,
      storage_ref: buildArt.storageRef,
      file_name: buildArt.fileName,
      byte_length: buildArt.byteLength,
      sha256: buildArt.sha256,
      build_target: buildArt.buildTarget,
      unity_version: buildArt.unityVersion,
      build_configuration: buildArt.buildConfiguration,
      signing_status: buildArt.signingStatus,
      metadata_json: buildArt.metadata,
      created_by: buildArt.createdBy,
      created_at: buildArt.createdAt
    });

    // P1-02 (1): Non-human actor rejected by CLI actor boundary
    assert.throws(
      () => assertHumanReviewActor("codex"),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    // P1-02 (2): Valid authorized post-baseline commit loaded from authoritative DB passes cleanly!
    const ctx = await loadAuthoritativeRevisionProvenanceContext({
      db,
      repos,
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      targetTaskId: "task-2"
    });
    const validEval = await evaluateArtifactProvenanceValidity({
      artifact: buildArt,
      feature,
      revision,
      baseline: ctx.baseline,
      quarantineEvents: ctx.quarantineEvents,
      priorRevisionBaselines: ctx.priorRevisionBaselines,
      specApprovalStatus: ctx.specApprovalStatus,
      tasks: ctx.tasks,
      attempts: ctx.attempts,
      directUpstreamTaskIds: ctx.directUpstreamTaskIds,
      gitInspector
    });
    assert.equal(validEval.valid, true, validEval.reason);

    // P1-02 (3): Missing task/attempt data fails closed (never treated as empty valid history!)
    const missingAttemptsEval = await evaluateArtifactProvenanceValidity({
      artifact: buildArt,
      feature,
      revision,
      baseline: ctx.baseline,
      quarantineEvents: ctx.quarantineEvents,
      specApprovalStatus: ctx.specApprovalStatus,
      tasks: [],
      attempts: [],
      gitInspector
    });
    assert.equal(missingAttemptsEval.valid, false);
    assert.equal(missingAttemptsEval.errorCode, "REL_SOURCE_IDENTITY_MISMATCH");

    // P1-02 (4): Unknown out-of-band post-baseline commit rejected
    writeFileSync(join(fixture.worktreeDir, "unity", "Assets", "Scripts", "Base.cs"), "// rogue\n", "utf8");
    runGit(["add", "unity/Assets/Scripts/Base.cs"], fixture.worktreeDir);
    runGit(["commit", "-m", "rogue unrecorded commit"], fixture.worktreeDir);
    const rogueSha = runGit(["rev-parse", "HEAD"], fixture.worktreeDir);
    const rogueEval = await evaluateArtifactProvenanceValidity({
      artifact: { ...buildArt, taskId: null, attemptId: null, gitCommitSha: rogueSha },
      feature,
      revision,
      baseline: ctx.baseline,
      quarantineEvents: ctx.quarantineEvents,
      specApprovalStatus: ctx.specApprovalStatus,
      tasks: ctx.tasks,
      attempts: ctx.attempts,
      gitInspector
    });
    assert.equal(rogueEval.valid, false);
    assert.equal(rogueEval.errorCode, "REL_SOURCE_IDENTITY_MISMATCH");

    // P1-02 (5): Rejected attempt (review_actions.decision='rework') blocked at release approval
    const dbRej = createProductionDbDouble(makeSeed(fixture));
    dbRej.state.tasks.get("task-2").current_state = "Completed";
    dbRej.state.taskAttempts.get("att-2").state = "Completed";
    dbRej.addReworkRejection("task-2", "att-2", "rev-1");
    const reposRej = createFactoryRepositories(dbRej);
    const ctxRej = await loadAuthoritativeRevisionProvenanceContext({
      db: dbRej,
      repos: reposRej,
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      targetTaskId: "task-2"
    });
    assert.equal(ctxRej.rejectedAttemptIds.has("att-2"), true);
    const evalRej = await evaluateArtifactProvenanceValidity({
      artifact: buildArt,
      feature,
      revision,
      baseline: ctxRej.baseline,
      quarantineEvents: ctxRej.quarantineEvents,
      specApprovalStatus: ctxRej.specApprovalStatus,
      tasks: ctxRej.tasks,
      attempts: ctxRej.attempts,
      directUpstreamTaskIds: ctxRej.directUpstreamTaskIds,
      gitInspector
    });
    assert.equal(evalRej.valid, false);
    assert.equal(evalRej.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");

    // P1-03: Omitting optional `revalidateInTx` CANNOT bypass mandatory in-tx rework-contamination validation!
    // Inject rework rejection into DB while passing clean pre-tx snapshot to simulate mid-tx race!
    db.addReworkRejection("task-2", "att-2", "rev-1");
    await assert.rejects(
      () =>
        executeGuardedReleaseApprove({
          artifactsRelease: repos.artifactsRelease,
          sourceBaselines: repos.sourceBaselines,
          feature,
          revision,
          artifact: buildArt,
          releaseChannel: "internal-qa",
          decision: "approved",
          actor: "human:release-manager",
          identityAssuranceLevel: "verified_ci_oidc",
          note: "try approve while mid-tx rework rejection exists",
          idempotencyKey: "rel-mid-tx-rework",
          gitInspector,
          tasks: ctx.tasks, // stale pre-tx clean snapshot!
          attempts: ctx.attempts // stale pre-tx clean snapshot!
          // NOTE: revalidateInTx intentionally OMITTED!
        }),
      (err) => err instanceof ReleaseGateError && err.code === "REL_ARTIFACT_CONTAMINATED_BY_REWORK"
    );
    assert.equal(
      db.state.releaseApprovals.size,
      0,
      "Mandatory in-tx validator must roll back release approval without caller-supplied revalidateInTx"
    );

    // P1-02 (6): Cascade-invalidated attempt blocked at Phase A signing
    const dbCas = createProductionDbDouble(makeSeed(fixture));
    dbCas.state.tasks.get("task-2").current_state = "Completed";
    dbCas.state.taskAttempts.get("att-2").state = "Completed";
    dbCas.addCascadeInvalidation("task-2", "att-2", "rev-1");
    const reposCas = createFactoryRepositories(dbCas);
    const ctxCas = await loadAuthoritativeRevisionProvenanceContext({
      db: dbCas,
      repos: reposCas,
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      targetTaskId: "task-2"
    });
    assert.equal(ctxCas.cascadeInvalidatedAttemptIds.has("att-2"), true);
    const signCas = await executeGuardedReleaseSign({
      artifactsRelease: reposCas.artifactsRelease,
      sourceBaselines: reposCas.sourceBaselines,
      policy: { ...DEFAULT_RELEASE_SIGNING_POLICY, signingEnabled: true },
      feature,
      revision,
      artifact: buildArt,
      sourceArtifactPath: sourceFile,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: undefined,
      actor: "human:release-manager",
      gitInspector,
      tasks: ctxCas.tasks,
      attempts: ctxCas.attempts,
      directUpstreamTaskIds: ctxCas.directUpstreamTaskIds,
      signArtifact: async () => {
        throw new Error("Phase B must never execute for cascade-invalidated attempt");
      }
    });
    assert.equal(signCas.phaseBInvoked, false);
    assert.equal(signCas.signResult.status, "BLOCKED");
    assert.equal(signCas.signResult.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");
  } finally {
    fixture.cleanup();
  }
});

// ===========================================================================
// P1-04: Phase C-1 Revalidation Strictly BEFORE Persistent Store Promotion
// ===========================================================================

test("P4-T09 P1-04: Phase C-1 validates strictly BEFORE persistent artifact-store promotion, blocks mid-signing quarantine & rework with zero store promotion, handles staging crash truthfully, and preserves source artifact", async () => {
  const fixture = createRepoWithWorktreeFixture("gf-p4t09-p104-");
  try {
    const db = createProductionDbDouble(makeSeed(fixture));
    db.state.tasks.get("task-2").current_state = "Completed";
    db.state.taskAttempts.get("att-2").state = "Completed";
    const repos = createFactoryRepositories(db);
    const gitInspector = createGitSourceBaselineInspector(
      new ChildProcessGitRunner(),
      fixture.worktreeDir
    );
    const store = new LocalContentAddressedArtifactStore(fixture.artifactsRoot);

    const feature = {
      id: "feat-1",
      projectId: "proj-1",
      featureId: "p4t09-repair",
      gitBranch: "feat/p4t09-repair",
      activeSpecRevisionId: "rev-1",
      reviewGateMode: "per_task"
    };
    const revision = {
      id: "rev-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH
    };

    const sourceFile = join(fixture.root, "rc-source.apk");
    writeFileSync(sourceFile, "original-unsigned-rc-apk", "utf8");
    const sourceSha = sha256Buffer(readFileSync(sourceFile));

    const buildArt = {
      id: "art-p104-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      taskId: "task-2",
      attemptId: "att-2",
      buildRecordId: null,
      gitCommitSha: fixture.task1CommitSha,
      artifactType: "apk",
      storageBackend: "local_fs",
      storageRef: "demo-game/p4t09-repair/apk/rc-source.apk",
      fileName: "rc-source.apk",
      byteLength: Buffer.byteLength("original-unsigned-rc-apk", "utf8"),
      sha256: sourceSha,
      buildTarget: "android",
      unityVersion: "6000.3.28f1",
      buildConfiguration: "release_candidate",
      signingStatus: "unsigned",
      metadata: { baselineId: "base-1" },
      createdBy: "worker:ci",
      createdAt: new Date().toISOString()
    };
    db.state.productArtifacts.set(buildArt.id, {
      id: buildArt.id,
      project_id: buildArt.projectId,
      feature_record_id: buildArt.featureRecordId,
      spec_revision_id: buildArt.specRevisionId,
      spec_revision: buildArt.specRevision,
      snapshot_hash: buildArt.snapshotHash,
      task_id: buildArt.taskId,
      attempt_id: buildArt.attemptId,
      build_record_id: null,
      git_commit_sha: buildArt.gitCommitSha,
      artifact_type: buildArt.artifactType,
      storage_backend: buildArt.storageBackend,
      storage_ref: buildArt.storageRef,
      file_name: buildArt.fileName,
      byte_length: buildArt.byteLength,
      sha256: buildArt.sha256,
      build_target: buildArt.buildTarget,
      unity_version: buildArt.unityVersion,
      build_configuration: buildArt.buildConfiguration,
      signing_status: buildArt.signingStatus,
      metadata_json: buildArt.metadata,
      created_by: buildArt.createdBy,
      created_at: buildArt.createdAt
    });

    const ctx = await loadAuthoritativeRevisionProvenanceContext({
      db,
      repos,
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      targetTaskId: "task-2"
    });
    const approved = await executeGuardedReleaseApprove({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      feature,
      revision,
      artifact: buildArt,
      releaseChannel: "internal-qa",
      decision: "approved",
      actor: "human:release-manager",
      identityAssuranceLevel: "verified_ci_oidc",
      note: "approved for p104",
      idempotencyKey: "rel-p104-1",
      gitInspector,
      tasks: ctx.tasks,
      attempts: ctx.attempts,
      directUpstreamTaskIds: ctx.directUpstreamTaskIds
    });

    const policy = {
      ...DEFAULT_RELEASE_SIGNING_POLICY,
      signingEnabled: true,
      requireVerifiedApproverIdentity: true
    };

    // 1. Mid-signing rework invalidation during Phase B (WITHOUT caller revalidateInPhaseCTx!):
    //    Phase C-1 MUST fail BEFORE `stageSignedOutput` is ever called!
    let stageCallCount = 0;
    const tempSignedRework = join(fixture.root, "temp-signed-rework.apk");
    const resMidRework = await executeGuardedReleaseSign({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      policy,
      feature,
      revision,
      artifact: buildArt,
      sourceArtifactPath: sourceFile,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: approved.approval,
      actor: "human:release-manager",
      gitInspector,
      tasks: ctx.tasks,
      attempts: ctx.attempts,
      directUpstreamTaskIds: ctx.directUpstreamTaskIds,
      signArtifact: async () => {
        writeFileSync(tempSignedRework, "temp-signed-during-rework-race", "utf8");
        // Mid-signing cascade invalidation committed during Phase B!
        db.addCascadeInvalidation("task-2", "att-2", "rev-1");
        return {
          status: "PASS",
          executed: true,
          errorCode: null,
          summary: "mock signed during rework race",
          signingTool: "apksigner",
          signingKeyRole: "direct_release_key",
          sourceArtifactId: buildArt.id,
          sourceArtifactSha256: sourceSha,
          signedArtifactPath: tempSignedRework,
          signedArtifactSha256: sha256Buffer(readFileSync(tempSignedRework)),
          releaseApprovalId: approved.approval.id,
          releaseChannel: "internal-qa",
          signatureVerified: true,
          verifiedSignerSha256: "9".repeat(64),
          verifiedSignerSubject: "CN=Test",
          strippedExistingSignatureFiles: [],
          apkAlignedBeforeSigning: true,
          published: false,
          publishAuthorizationRequired: true,
          completedAtUtc: new Date().toISOString()
        };
      },
      stageSignedOutput: async () => {
        stageCallCount += 1;
        throw new Error("stageSignedOutput MUST NOT be called when Phase C-1 fails!");
      }
    });

    assert.equal(stageCallCount, 0, "Persistent store promotion must NOT run before Phase C-1 passes!");
    assert.equal(resMidRework.phaseC1ValidatedBeforePromotion, false);
    assert.equal(resMidRework.storePromoted, false);
    assert.equal(resMidRework.phaseCRolledBack, true);
    assert.equal(resMidRework.signResult.status, "FAIL");
    assert.equal(resMidRework.signResult.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");
    assert.equal(db.state.signingEvents.size, 0);
    assert.equal(existsSync(tempSignedRework), false, "Unpromoted temp signed file must be safely unlinked");
    assert.equal(existsSync(sourceFile), true, "Original unsigned artifact must NEVER be deleted");

    // 2. Post-C-1 / C-2 staging crash/failure is NEVER reported as PASS, and temp file is cleaned up!
    db.state.auditEvents = db.state.auditEvents.filter(
      (ev) => ev.event_type !== TASK_CASCADE_INVALIDATED_EVENT_TYPE
    );
    const tempSignedCrash = join(fixture.root, "temp-signed-crash.apk");
    const resStageCrash = await executeGuardedReleaseSign({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      policy,
      feature,
      revision,
      artifact: buildArt,
      sourceArtifactPath: sourceFile,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: approved.approval,
      actor: "human:release-manager",
      gitInspector,
      tasks: ctx.tasks,
      attempts: ctx.attempts,
      directUpstreamTaskIds: ctx.directUpstreamTaskIds,
      signArtifact: async () => {
        writeFileSync(tempSignedCrash, "temp-signed-before-fs-crash", "utf8");
        return {
          status: "PASS",
          executed: true,
          errorCode: null,
          summary: "mock signed before fs crash",
          signingTool: "apksigner",
          signingKeyRole: "direct_release_key",
          sourceArtifactId: buildArt.id,
          sourceArtifactSha256: sourceSha,
          signedArtifactPath: tempSignedCrash,
          signedArtifactSha256: sha256Buffer(readFileSync(tempSignedCrash)),
          releaseApprovalId: approved.approval.id,
          releaseChannel: "internal-qa",
          signatureVerified: true,
          verifiedSignerSha256: "9".repeat(64),
          verifiedSignerSubject: "CN=Test",
          strippedExistingSignatureFiles: [],
          apkAlignedBeforeSigning: true,
          published: false,
          publishAuthorizationRequired: true,
          completedAtUtc: new Date().toISOString()
        };
      },
      stageSignedOutput: async () => {
        throw new Error("Simulated EIO / crash during persistent artifact store write");
      }
    });
    assert.equal(resStageCrash.phaseC1ValidatedBeforePromotion, true);
    assert.equal(resStageCrash.storePromoted, false);
    assert.equal(resStageCrash.phaseCRolledBack, true);
    assert.equal(resStageCrash.signResult.status, "FAIL");
    assert.equal(resStageCrash.signedArtifact, null);
    assert.equal(resStageCrash.signingEvent, null);
    assert.equal(db.state.signingEvents.size, 0);
    assert.equal(existsSync(tempSignedCrash), false);
    assert.equal(existsSync(sourceFile), true);

    // 3. Micro-window quarantine between C-2 store staging and C-3 DB commit rolls back PASS and
    //    safely unlinks BOTH tempSignedPath AND newly created unpromoted store copy!
    const tempSignedMicro = join(fixture.root, "temp-signed-micro.apk");
    let createdStorePath = null;
    const resMicro = await executeGuardedReleaseSign({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      policy,
      feature,
      revision,
      artifact: buildArt,
      sourceArtifactPath: sourceFile,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: approved.approval,
      actor: "human:release-manager",
      gitInspector,
      tasks: ctx.tasks,
      attempts: ctx.attempts,
      directUpstreamTaskIds: ctx.directUpstreamTaskIds,
      signArtifact: async () => {
        writeFileSync(tempSignedMicro, "temp-signed-micro-race", "utf8");
        return {
          status: "PASS",
          executed: true,
          errorCode: null,
          summary: "mock signed micro race",
          signingTool: "apksigner",
          signingKeyRole: "direct_release_key",
          sourceArtifactId: buildArt.id,
          sourceArtifactSha256: sourceSha,
          signedArtifactPath: tempSignedMicro,
          signedArtifactSha256: sha256Buffer(readFileSync(tempSignedMicro)),
          releaseApprovalId: approved.approval.id,
          releaseChannel: "internal-qa",
          signatureVerified: true,
          verifiedSignerSha256: "9".repeat(64),
          verifiedSignerSubject: "CN=Test",
          strippedExistingSignatureFiles: [],
          apkAlignedBeforeSigning: true,
          published: false,
          publishAuthorizationRequired: true,
          completedAtUtc: new Date().toISOString()
        };
      },
      stageSignedOutput: async ({ signedArtifactPath, signedArtifactSha256 }) => {
        const stored = await store.storeArtifactFile({
          projectKey: "demo-game",
          featureId: "p4t09-repair",
          artifactType: "apk",
          sourceFilePath: signedArtifactPath,
          preferredFileName: "signed-micro.apk",
          expectedSha256: signedArtifactSha256
        });
        createdStorePath = stored.absolutePath;
        // Emergency quarantine commits in micro-window right before C-3 DB commit!
        db.quarantineBaseline("base-1", "rev-1", "q-micro-window");
        return {
          storageBackend: stored.storageBackend,
          storageRef: stored.storageRef,
          fileName: stored.fileName,
          byteLength: stored.byteLength,
          newlyCreatedStorePath: stored.deduplicated ? null : stored.absolutePath
        };
      }
    });
    assert.equal(resMicro.phaseC1ValidatedBeforePromotion, true);
    assert.equal(resMicro.phaseCRolledBack, true);
    assert.equal(resMicro.signResult.status, "FAIL");
    assert.equal(resMicro.signResult.errorCode, "REL_BASELINE_INVALIDATED");
    assert.equal(db.state.signingEvents.size, 0);
    assert.equal(existsSync(tempSignedMicro), false);
    assert.ok(createdStorePath !== null);
    assert.equal(existsSync(createdStorePath), false, "Newly created unpromoted store copy must be unlinked on C-3 rollback");
    assert.equal(existsSync(sourceFile), true);
  } finally {
    fixture.cleanup();
  }
});
