import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  ChildProcessGitRunner,
  createFactoryRepositories,
  createGitSourceBaselineInspector,
  evaluateActiveRevisionSourceBaseline,
  evaluateEffectiveSourceLineage,
  findGitAncestryDescendants,
  isExecutableSourceBaselineVerdict,
  isMissingBaselineSchemaError,
  RepositoryError,
  SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  SourceBaselineRepository,
  SourceBaselineVerificationService,
  WorkflowError
} from "../dist/index.js";

const PROJECT_1 = "11000000-0000-4000-8000-000000000001";
const PROJECT_2 = "11000000-0000-4000-8000-000000000002";
const FEATURE_1 = "21000000-0000-4000-8000-000000000001";
const FEATURE_2 = "21000000-0000-4000-8000-000000000002";
const REV_1 = "31000000-0000-4000-8000-000000000001";
const REV_2 = "31000000-0000-4000-8000-000000000002";
const REV_F2 = "31000000-0000-4000-8000-000000000003";
const SNAP_1 = "1".repeat(64);
const SNAP_2 = "2".repeat(64);
const SNAP_F2 = "3".repeat(64);
const SHA_A = "a".repeat(40);
const TREE_A = "1".repeat(40);
const SHA_B = "b".repeat(40);
const TREE_B = "2".repeat(40);
const SHA_C = "c".repeat(40);
const TREE_C = "3".repeat(40);
const SHA_MISSING = "e".repeat(40);

function createDisposableGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "gf-p4t05-repair-"));
  const run = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();

  run(["init", "-b", "main"]);
  run(["config", "user.name", "Factory Repair Test"]);
  run(["config", "user.email", "factory-repair@example.com"]);

  const commitFile = (relPath, content, message) => {
    const fullPath = join(dir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
    run(["add", relPath]);
    run(["commit", "-m", message]);
    return {
      commitSha: run(["rev-parse", "HEAD"]),
      treeSha: run(["rev-parse", "HEAD^{tree}"])
    };
  };

  return { dir, run, commitFile, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Tier A deterministic in-memory DB double supporting multi-project/multi-feature rows,
 * read-only snapshot tracking, lock-statement inspection, and injectable SQLSTATE errors.
 * NOTE: Strictly Tier A mocked DB (NOT real PostgreSQL / Tier B).
 */
function createTierAMockDb(options = {}) {
  const sqlLog = [];
  let readOnlySnapshotCount = 0;
  let injectedErrorHook = options.onQuery ?? null;

  const state = {
    projects: new Map([
      [
        PROJECT_1,
        {
          id: PROJECT_1,
          project_key: "proj-1",
          name: "Project 1",
          repo_root: "D:/repo",
          unity_project_path: "D:/repo/unity",
          unity_editor_version: "2022.3.20f1",
          default_review_gate_mode: "per_task"
        }
      ],
      [
        PROJECT_2,
        {
          id: PROJECT_2,
          project_key: "proj-2",
          name: "Project 2",
          repo_root: "D:/repo2",
          unity_project_path: "D:/repo2/unity",
          unity_editor_version: "2022.3.20f1",
          default_review_gate_mode: "per_task"
        }
      ]
    ]),
    features: new Map([
      [
        FEATURE_1,
        {
          id: FEATURE_1,
          project_id: PROJECT_1,
          feature_id: "feat-alpha",
          title: "Alpha",
          review_gate_mode: "per_task",
          git_branch: "feat/feat-alpha",
          status: "active",
          active_spec_revision_id: REV_1,
          created_at: "2026-11-24T00:00:00.000Z",
          updated_at: "2026-11-24T00:00:00.000Z"
        }
      ],
      [
        FEATURE_2,
        {
          id: FEATURE_2,
          project_id: PROJECT_2,
          feature_id: "feat-beta",
          title: "Beta",
          review_gate_mode: "per_task",
          git_branch: "feat/feat-beta",
          status: "active",
          active_spec_revision_id: REV_F2,
          created_at: "2026-11-24T00:00:00.000Z",
          updated_at: "2026-11-24T00:00:00.000Z"
        }
      ]
    ]),
    specRevisions: new Map([
      [
        REV_1,
        {
          id: REV_1,
          project_id: PROJECT_1,
          feature_record_id: FEATURE_1,
          spec_revision: "rev-0001",
          snapshot_hash: SNAP_1,
          gdd_sha256: SNAP_1,
          tech_spec_sha256: SNAP_1,
          asset_manifest_sha256: SNAP_1,
          tasks_json_sha256: SNAP_1,
          gdd_metadata_json: {},
          tech_spec_metadata_json: {},
          asset_manifest_json: {},
          tasks_json: {},
          created_by: "human-owner",
          created_at: "2026-11-24T00:00:00.000Z"
        }
      ],
      [
        REV_2,
        {
          id: REV_2,
          project_id: PROJECT_1,
          feature_record_id: FEATURE_1,
          spec_revision: "rev-0002",
          snapshot_hash: SNAP_2,
          gdd_sha256: SNAP_2,
          tech_spec_sha256: SNAP_2,
          asset_manifest_sha256: SNAP_2,
          tasks_json_sha256: SNAP_2,
          gdd_metadata_json: {},
          tech_spec_metadata_json: {},
          asset_manifest_json: {},
          tasks_json: {},
          created_by: "human-owner",
          created_at: "2026-11-24T00:01:00.000Z"
        }
      ],
      [
        REV_F2,
        {
          id: REV_F2,
          project_id: PROJECT_2,
          feature_record_id: FEATURE_2,
          spec_revision: "rev-0001",
          snapshot_hash: SNAP_F2,
          gdd_sha256: SNAP_F2,
          tech_spec_sha256: SNAP_F2,
          asset_manifest_sha256: SNAP_F2,
          tasks_json_sha256: SNAP_F2,
          gdd_metadata_json: {},
          tech_spec_metadata_json: {},
          asset_manifest_json: {},
          tasks_json: {},
          created_by: "human-owner",
          created_at: "2026-11-24T00:00:00.000Z"
        }
      ]
    ]),
    specApprovals: [
      { id: "appr-1", spec_revision_id: REV_1, decision: "approved" },
      { id: "appr-2", spec_revision_id: REV_2, decision: "approved" },
      { id: "appr-f2", spec_revision_id: REV_F2, decision: "approved" }
    ],
    baselines: [],
    auditEvents: []
  };

  function makeExecutor(viewState, txState) {
    return {
      async query(sql, params = []) {
        const compact = sql.replace(/\s+/g, " ").trim();
        if (txState?.aborted) {
          const err = new Error("current transaction is aborted, commands ignored until end of transaction block");
          err.code = "25P02";
          throw err;
        }
        sqlLog.push({ sql: compact, params, inSnapshot: Boolean(txState?.readOnly) });

        if (injectedErrorHook !== null) {
          try {
            const override = await injectedErrorHook({ sql: compact, params, state: viewState, txState });
            if (override !== undefined) {
              return override;
            }
          } catch (err) {
            if (txState !== undefined) {
              txState.aborted = true;
            }
            throw err;
          }
        }

        if (compact.startsWith("SET LOCAL lock_timeout")) {
          return { rows: [], rowCount: 0 };
        }

        if (
          compact.includes("FROM features f") &&
          compact.includes("LEFT JOIN spec_revision_source_baselines sb")
        ) {
          const projectFilter = params[0];
          const rows = [];
          for (const f of viewState.features.values()) {
            if (f.active_spec_revision_id === null) continue;
            if (projectFilter !== undefined && f.project_id !== projectFilter) continue;
            if (viewState.baselines.some((b) => b.spec_revision_id === f.active_spec_revision_id)) {
              continue;
            }
            const proj = viewState.projects.get(f.project_id);
            const rev = viewState.specRevisions.get(f.active_spec_revision_id);
            if (!proj || !rev) continue;
            rows.push({
              project_id: proj.id,
              project_key: proj.project_key,
              feature_record_id: f.id,
              feature_id: f.feature_id,
              git_branch: f.git_branch,
              feature_status: f.status,
              active_spec_revision_id: f.active_spec_revision_id,
              spec_revision: rev.spec_revision,
              snapshot_hash: rev.snapshot_hash
            });
          }
          return { rows, rowCount: rows.length };
        }

        if (compact.includes("FROM features WHERE id = $1")) {
          const row = viewState.features.get(params[0]);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (compact.includes("FROM features WHERE project_id = $1 AND feature_id = $2")) {
          const row = [...viewState.features.values()].find(
            (f) => f.project_id === params[0] && f.feature_id === params[1]
          );
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (compact.includes("FROM spec_revisions WHERE id = $1")) {
          const row = viewState.specRevisions.get(params[0]);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (compact.includes("FROM spec_revisions WHERE feature_record_id = $1 AND spec_revision = $2")) {
          const row = [...viewState.specRevisions.values()].find(
            (r) => r.feature_record_id === params[0] && r.spec_revision === params[1]
          );
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (compact.includes("FROM spec_approvals WHERE spec_revision_id = $1")) {
          const rows = viewState.specApprovals
            .filter((a) => a.spec_revision_id === params[0])
            .sort((a, b) => a.id.localeCompare(b.id));
          return { rows, rowCount: rows.length };
        }

        if (compact.startsWith("SELECT") && compact.includes("FROM spec_revision_source_baselines")) {
          if (compact.includes("WHERE spec_revision_id = $1")) {
            const rows = viewState.baselines.filter((b) => b.spec_revision_id === params[0]);
            return { rows, rowCount: rows.length };
          }
          if (compact.includes("WHERE id = $1")) {
            const rows = viewState.baselines.filter((b) => b.id === params[0]);
            return { rows, rowCount: rows.length };
          }
          if (compact.includes("WHERE idempotency_key = $1")) {
            const rows = viewState.baselines.filter((b) => b.idempotency_key === params[0]);
            return { rows, rowCount: rows.length };
          }
          if (compact.includes("WHERE feature_record_id = $1 AND spec_revision_id <> $2")) {
            const rows = viewState.baselines.filter(
              (b) => b.feature_record_id === params[0] && b.spec_revision_id !== params[1]
            );
            return { rows, rowCount: rows.length };
          }
        }

        if (compact.startsWith("INSERT INTO spec_revision_source_baselines")) {
          const [
            id,
            project_id,
            feature_record_id,
            spec_revision_id,
            spec_revision,
            snapshot_hash,
            feature_branch,
            baseline_commit_sha,
            baseline_tree_sha,
            verification_method,
            remediation_summary,
            resolved_invalidation_ids_json,
            actor,
            idempotency_key
          ] = params;

          if (viewState.baselines.some((b) => b.spec_revision_id === spec_revision_id)) {
            const err = new Error(
              'duplicate key value violates unique constraint "uq_source_baselines_one_verified_per_revision"'
            );
            err.code = "23505";
            err.constraint = "uq_source_baselines_one_verified_per_revision";
            if (txState) txState.aborted = true;
            throw err;
          }
          if (viewState.baselines.some((b) => b.idempotency_key === idempotency_key)) {
            const err = new Error(
              'duplicate key value violates unique constraint "uq_source_baselines_idempotency_key"'
            );
            err.code = "23505";
            err.constraint = "uq_source_baselines_idempotency_key";
            if (txState) txState.aborted = true;
            throw err;
          }

          const row = {
            id,
            project_id,
            feature_record_id,
            spec_revision_id,
            spec_revision,
            snapshot_hash,
            feature_branch,
            baseline_commit_sha,
            baseline_tree_sha,
            verification_method,
            remediation_summary,
            resolved_invalidation_ids_json: JSON.parse(resolved_invalidation_ids_json),
            actor,
            idempotency_key,
            verified_at: new Date().toISOString()
          };
          viewState.baselines.push(row);
          return { rows: [row], rowCount: 1 };
        }

        if (compact.startsWith("SELECT") && compact.includes("FROM audit_events")) {
          if (compact.includes("event_type IN ($1, $2, $3)") && compact.includes("idempotency_key")) {
            const allowedTypes = new Set([params[0], params[1], params[2]]);
            const key = params[3];
            const rows = viewState.auditEvents.filter(
              (e) =>
                allowedTypes.has(e.event_type) &&
                String(e.payload_json?.idempotency_key ?? "") === key
            );
            return { rows, rowCount: rows.length };
          }
          const rows = viewState.auditEvents.filter(
            (e) => e.spec_revision_id === params[0] && e.event_type === params[1]
          );
          return { rows, rowCount: rows.length };
        }

        if (compact.startsWith("INSERT INTO audit_events")) {
          const [id, project_id, feature_record_id, spec_revision_id, event_type, actor, payload_json] =
            params;
          const row = {
            id,
            project_id,
            feature_record_id,
            spec_revision_id,
            task_id: null,
            attempt_id: null,
            review_action_id: null,
            event_type,
            actor,
            payload_json: JSON.parse(payload_json),
            created_at: new Date().toISOString()
          };
          viewState.auditEvents.push(row);
          return { rows: [row], rowCount: 1 };
        }

        throw new Error(`Unhandled SQL in Tier A mock DB: ${compact}`);
      }
    };
  }

  const rootExecutor = makeExecutor(state, undefined);
  const db = {
    query: rootExecutor.query,
    async withTransaction(fn) {
      const baselinesSnap = structuredClone(state.baselines);
      const auditsSnap = structuredClone(state.auditEvents);
      const txState = { aborted: false, readOnly: false };
      try {
        return await fn(makeExecutor(state, txState));
      } catch (err) {
        state.baselines = baselinesSnap;
        state.auditEvents = auditsSnap;
        throw err;
      }
    },
    async withReadOnlySnapshotTransaction(fn) {
      readOnlySnapshotCount += 1;
      // Freeze snapshot view so concurrent mutations after snapshot start cannot tear reads
      const frozenSnapshot = {
        projects: new Map(structuredClone([...state.projects.entries()])),
        features: new Map(structuredClone([...state.features.entries()])),
        specRevisions: new Map(structuredClone([...state.specRevisions.entries()])),
        specApprovals: structuredClone(state.specApprovals),
        baselines: structuredClone(state.baselines),
        auditEvents: structuredClone(state.auditEvents)
      };
      return fn(makeExecutor(frozenSnapshot, { aborted: false, readOnly: true }));
    }
  };

  return {
    db,
    state,
    sqlLog,
    setOnQuery(fn) {
      injectedErrorHook = fn;
    },
    getReadOnlySnapshotCount: () => readOnlySnapshotCount
  };
}

// ===========================================================================
// 1. AUDIT-P4T05-01 — Fail-Closed Git Inspector Errors & Ref/Object Safety
// ===========================================================================
test("AUDIT-P4T05-01 (Real Git + Injected Failures): merge-base exit 0/1/128/spawn, missing object, malformed SHA, option-like ref, and fail-closed lineage/baseline contamination checks", async () => {
  const repo = createDisposableGitRepo();
  try {
    const realGit = new ChildProcessGitRunner();
    const realInspector = createGitSourceBaselineInspector(realGit, repo.dir);

    const c0 = repo.commitFile("Assets/Base.cs", "class Base {}", "C0");
    const c1 = repo.commitFile("Assets/A.cs", "class A {}", "C1");
    const c2 = repo.commitFile("Assets/B.cs", "class B {}", "C2");

    // 1. merge-base exit 0 (true) and exit 1 (false)
    assert.equal(await realInspector.isAncestor(c0.commitSha, c2.commitSha), true);
    assert.equal(await realInspector.isAncestor(c2.commitSha, c0.commitSha), false);
    assert.equal(await realInspector.isAncestor(c0.commitSha, c0.commitSha), true);

    // 2. Missing Git object on isAncestor -> exit 128 -> MUST THROW (never return false!)
    await assert.rejects(
      () => realInspector.isAncestor(SHA_MISSING, c2.commitSha),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    // 3. Legitimate missing ref on resolveCommitAndTree returns null; option-like ref throws WF_INVALID_INPUT
    assert.equal(await realInspector.resolveCommitAndTree(SHA_MISSING), null);
    for (const badRef of ["--all", "-n", "--verify", "refs/heads/a..b", "bad ref", "HEAD\nfoo"]) {
      await assert.rejects(
        () => realInspector.resolveCommitAndTree(badRef),
        (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
      );
    }

    // 4. listCommitRange: valid empty range vs valid non-empty range vs missing object vs malformed SHA
    assert.deepEqual(await realInspector.listCommitRange(c0.commitSha, c0.commitSha), []);
    assert.deepEqual(await realInspector.listCommitRange(c0.commitSha, c2.commitSha), [
      c1.commitSha,
      c2.commitSha
    ]);
    await assert.rejects(
      () => realInspector.listCommitRange(SHA_MISSING, c2.commitSha),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );
    await assert.rejects(
      () => realInspector.listCommitRange("not-a-sha", c2.commitSha),
      (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
    );
    await assert.rejects(
      () => realInspector.isAncestor("not-a-sha", c2.commitSha),
      (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
    );

    // 5. Injected fatal Git errors: exit 128, exit 2 (unknown), and spawn error
    const fatalExit128Git = {
      async exec(args) {
        if (args[0] === "merge-base") {
          return { exitCode: 128, stdout: "", stderr: "fatal: loose object corrupt" };
        }
        return realGit.exec(args, repo.dir);
      }
    };
    const fatal128Inspector = createGitSourceBaselineInspector(fatalExit128Git, repo.dir);

    await assert.rejects(
      () => fatal128Inspector.isAncestor(c1.commitSha, c2.commitSha),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    // Fatal error during findGitAncestryDescendants MUST throw (never silently drop descendants!)
    await assert.rejects(
      () =>
        findGitAncestryDescendants({
          gitInspector: fatal128Inspector,
          targetCommitSha: c1.commitSha,
          candidates: [{ taskId: "t2", taskKey: "T02", attemptId: "a2", commitSha: c2.commitSha }]
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    // Fatal error during contaminated-ancestor check in evaluateEffectiveSourceLineage MUST NEVER produce EFFECTIVE_LINEAGE_VALID!
    const feature = {
      id: FEATURE_1,
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      gitBranch: "main",
      activeSpecRevisionId: REV_1,
      reviewGateMode: "per_task"
    };
    const revision = {
      id: REV_1,
      projectId: PROJECT_1,
      featureRecordId: FEATURE_1,
      specRevision: "rev-0001",
      snapshotHash: SNAP_1
    };
    const baseline = {
      id: "base-1",
      projectId: PROJECT_1,
      featureRecordId: FEATURE_1,
      specRevisionId: REV_1,
      specRevision: "rev-0001",
      snapshotHash: SNAP_1,
      featureBranch: "main",
      baselineCommitSha: c0.commitSha,
      baselineTreeSha: c0.treeSha,
      verificationMethod: "verified_clean_base",
      remediationSummary: null,
      resolvedInvalidationIds: [],
      actor: "human-owner",
      idempotencyKey: "idem-base-1",
      verifiedAt: "2026-11-24T00:00:00.000Z"
    };

    // Fail on the 2nd merge-base call (baseline ancestry passes, contaminated ancestor check hits exit 128!)
    let mergeBaseCalls = 0;
    const secondMergeBaseFatalInspector = createGitSourceBaselineInspector(
      {
        async exec(args) {
          if (args[0] === "merge-base") {
            mergeBaseCalls += 1;
            if (mergeBaseCalls >= 2) {
              return { exitCode: 128, stdout: "", stderr: "fatal: bad object in packfile" };
            }
          }
          return realGit.exec(args, repo.dir);
        }
      },
      repo.dir
    );
    await assert.rejects(
      () =>
        evaluateEffectiveSourceLineage({
          feature,
          revision,
          baseline,
          quarantineEvents: [],
          target: {
            taskId: "t2",
            taskKey: "T02",
            attemptId: "a2",
            attemptNumber: 1,
            attemptKind: "initial",
            specRevisionId: REV_1,
            commitSha: c2.commitSha
          },
          tasks: [
            {
              id: "t1",
              taskKey: "T01",
              specRevisionId: REV_1,
              currentState: "Human Review",
              staticCheckStatus: "pass",
              isMilestone: false,
              isEndOfFeature: false
            },
            {
              id: "t2",
              taskKey: "T02",
              specRevisionId: REV_1,
              currentState: "Human Review",
              staticCheckStatus: "pass",
              isMilestone: false,
              isEndOfFeature: false
            }
          ],
          attempts: [
            {
              id: "a1",
              taskId: "t1",
              specRevisionId: REV_1,
              attemptNumber: 1,
              attemptKind: "initial",
              state: "Human Review",
              commitSha: c1.commitSha,
              staticCheckStatus: "pass",
              rejectedByHuman: true
            },
            {
              id: "a2",
              taskId: "t2",
              specRevisionId: REV_1,
              attemptNumber: 1,
              attemptKind: "initial",
              state: "Human Review",
              commitSha: c2.commitSha,
              staticCheckStatus: "pass"
            }
          ],
          directUpstreamTaskIds: [],
          gitInspector: secondMergeBaseFatalInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    // Spawn failure & fatal repo error on resolveCommitAndTree MUST throw (never return null!)
    const spawnFailInspector = createGitSourceBaselineInspector(
      {
        async exec() {
          throw new Error("spawn git ENOENT");
        }
      },
      repo.dir
    );
    await assert.rejects(
      () => spawnFailInspector.resolveCommitAndTree("main"),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );
    await assert.rejects(
      () =>
        evaluateActiveRevisionSourceBaseline({
          feature,
          revision,
          baseline: null,
          quarantineEvents: [],
          headIdentity: c2,
          contaminatedCommitShas: [c1.commitSha],
          gitInspector: fatal128Inspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    const exit2Inspector = createGitSourceBaselineInspector(
      {
        async exec() {
          return { exitCode: 2, stdout: "", stderr: "unexpected exit 2" };
        }
      },
      repo.dir
    );
    await assert.rejects(
      () => exit2Inspector.isAncestor(c0.commitSha, c1.commitSha),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );
    await assert.rejects(
      () =>
        createGitSourceBaselineInspector(
          {
            async exec() {
              return { exitCode: 128, stdout: "", stderr: "fatal: not a git repository" };
            }
          },
          repo.dir
        ).resolveCommitAndTree("main"),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );
  } finally {
    repo.cleanup();
  }
});

// ===========================================================================
// 2. AUDIT-P4T05-02 — Universal Baseline Verdicts (All 8 Verdicts & Accounting)
// ===========================================================================
test("AUDIT-P4T05-02 (Real Git + Tier A Mock DB): covers all 8 verdicts, STALE_BASELINE precedence, and fail-closed post-baseline accounting when authorization is omitted/empty/partial", async () => {
  const repo = createDisposableGitRepo();
  try {
    const git = new ChildProcessGitRunner();
    const gitInspector = createGitSourceBaselineInspector(git, repo.dir);

    const c0 = repo.commitFile("Assets/Base.cs", "class Base {}", "C0");
    const c1 = repo.commitFile("Assets/T1.cs", "class T1 {}", "C1 authorized");
    const c2 = repo.commitFile("Assets/Evil.cs", "class Evil {}", "C2 unauthorized");

    const feature = {
      id: FEATURE_1,
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      gitBranch: "main",
      activeSpecRevisionId: REV_2
    };
    const rev2 = {
      id: REV_2,
      projectId: PROJECT_1,
      featureRecordId: FEATURE_1,
      specRevision: "rev-0002",
      snapshotHash: SNAP_2
    };
    const rev1 = {
      id: REV_1,
      projectId: PROJECT_1,
      featureRecordId: FEATURE_1,
      specRevision: "rev-0001",
      snapshotHash: SNAP_1
    };
    const priorRev1Baseline = {
      id: "base-rev1",
      projectId: PROJECT_1,
      featureRecordId: FEATURE_1,
      specRevisionId: REV_1,
      specRevision: "rev-0001",
      snapshotHash: SNAP_1,
      featureBranch: "main",
      baselineCommitSha: c0.commitSha,
      baselineTreeSha: c0.treeSha,
      verificationMethod: "verified_clean_base",
      remediationSummary: null,
      resolvedInvalidationIds: [],
      actor: "human-owner",
      idempotencyKey: "idem-rev1",
      verifiedAt: "2026-11-24T00:00:00.000Z"
    };
    const rev2CleanBaseline = {
      ...priorRev1Baseline,
      id: "base-rev2",
      specRevisionId: REV_2,
      specRevision: "rev-0002",
      snapshotHash: SNAP_2,
      idempotencyKey: "idem-rev2"
    };

    // Verdict 1: STALE_SUPERSEDED_REVISION
    const vSuperseded = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev1,
      baseline: priorRev1Baseline,
      quarantineEvents: [],
      headIdentity: c0,
      gitInspector
    });
    assert.equal(vSuperseded.verdict, "STALE_SUPERSEDED_REVISION");
    assert.equal(vSuperseded.allowed, false);

    // Verdict 2: UNVERIFIED_BASELINE (no current or prior baseline)
    const vUnverified = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: null,
      quarantineEvents: [],
      priorRevisionBaselines: [],
      headIdentity: c0,
      gitInspector
    });
    assert.equal(vUnverified.verdict, "UNVERIFIED_BASELINE");
    assert.equal(vUnverified.allowed, false);

    // Verdict 3: STALE_BASELINE — superseded-only prior baseline (uncontaminated)
    const vStaleSupersededOnly = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: null,
      quarantineEvents: [],
      priorRevisionBaselines: [priorRev1Baseline],
      headIdentity: c0,
      gitInspector
    });
    assert.equal(vStaleSupersededOnly.verdict, "STALE_BASELINE");
    assert.equal(vStaleSupersededOnly.allowed, false);
    assert.equal(vStaleSupersededOnly.stalePriorBaselineId, "base-rev1");

    // Verdict 4: CONTAMINATED_BASELINE takes precedence over superseded-only STALE_BASELINE!
    const vContaminatedPrecedence = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: null,
      quarantineEvents: [],
      priorRevisionBaselines: [priorRev1Baseline],
      headIdentity: c2,
      contaminatedCommitShas: [c1.commitSha],
      gitInspector
    });
    assert.equal(vContaminatedPrecedence.verdict, "CONTAMINATED_BASELINE");
    assert.equal(vContaminatedPrecedence.allowed, false);

    // Verdict 5: INVALIDATED_BASELINE (quarantined current baseline)
    const vInvalidated = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: rev2CleanBaseline,
      quarantineEvents: [
        {
          id: "q-1",
          projectId: PROJECT_1,
          featureRecordId: FEATURE_1,
          specRevisionId: REV_2,
          baselineId: "base-rev2",
          actor: "human-owner",
          reason: "quarantined",
          idempotencyKey: "idem-q1",
          quarantinedAt: "2026-11-24T00:05:00.000Z",
          invalidatedAt: "2026-11-24T00:05:00.000Z"
        }
      ],
      headIdentity: c0,
      gitInspector
    });
    assert.equal(vInvalidated.verdict, "INVALIDATED_BASELINE");
    assert.equal(vInvalidated.allowed, false);

    // Verdict 6: SOURCE_IDENTITY_MISMATCH when HEAD > baseline and authorizedPostBaselineCommitShas is OMITTED!
    const vOmittedAuth = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: rev2CleanBaseline,
      quarantineEvents: [],
      headIdentity: c2,
      gitInspector
      // authorizedPostBaselineCommitShas intentionally OMITTED!
    });
    assert.equal(vOmittedAuth.verdict, "SOURCE_IDENTITY_MISMATCH");
    assert.equal(vOmittedAuth.allowed, false);
    assert.deepEqual(vOmittedAuth.unaccountedCommitShas, [c1.commitSha, c2.commitSha]);

    // Empty authorization list also fails closed
    const vEmptyAuth = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: rev2CleanBaseline,
      quarantineEvents: [],
      headIdentity: c1,
      gitInspector,
      authorizedPostBaselineCommitShas: []
    });
    assert.equal(vEmptyAuth.verdict, "SOURCE_IDENTITY_MISMATCH");
    assert.equal(vEmptyAuth.allowed, false);
    assert.deepEqual(vEmptyAuth.unaccountedCommitShas, [c1.commitSha]);

    // Mixed authorized + unauthorized commits -> SOURCE_IDENTITY_MISMATCH listing only unauthorized commit
    const vMixedAuth = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: rev2CleanBaseline,
      quarantineEvents: [],
      headIdentity: c2,
      gitInspector,
      authorizedPostBaselineCommitShas: [c1.commitSha]
    });
    assert.equal(vMixedAuth.verdict, "SOURCE_IDENTITY_MISMATCH");
    assert.equal(vMixedAuth.allowed, false);
    assert.deepEqual(vMixedAuth.unaccountedCommitShas, [c2.commitSha]);

    // Missing Git baseline object -> STALE_BASELINE
    const vMissingObj = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: { ...rev2CleanBaseline, baselineCommitSha: SHA_MISSING },
      quarantineEvents: [],
      headIdentity: c0,
      gitInspector
    });
    assert.equal(vMissingObj.verdict, "STALE_BASELINE");
    assert.equal(vMissingObj.allowed, false);

    // Verdict 7: VERIFIED_CLEAN_BASELINE (fully accounted post-baseline commits)
    const vClean = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: rev2CleanBaseline,
      quarantineEvents: [],
      headIdentity: c1,
      gitInspector,
      authorizedPostBaselineCommitShas: [c1.commitSha]
    });
    assert.equal(vClean.verdict, "VERIFIED_CLEAN_BASELINE");
    assert.equal(vClean.allowed, true);
    assert.equal(isExecutableSourceBaselineVerdict(vClean.verdict), true);

    // Verdict 8: VERIFIED_REMEDIATED_BASELINE
    const vRemediated = await evaluateActiveRevisionSourceBaseline({
      feature,
      revision: rev2,
      baseline: {
        ...rev2CleanBaseline,
        verificationMethod: "verified_remediation_commit",
        remediationSummary: "Cleaned C0"
      },
      quarantineEvents: [],
      headIdentity: c0,
      gitInspector
    });
    assert.equal(vRemediated.verdict, "VERIFIED_REMEDIATED_BASELINE");
    assert.equal(vRemediated.allowed, true);

    // Default service call without optional authorizedPostBaselineCommitShas fails closed when HEAD > baseline!
    const { db, state } = createTierAMockDb();
    state.features.get(FEATURE_1).git_branch = "main";
    state.baselines.push({
      id: "base-svc-1",
      project_id: PROJECT_1,
      feature_record_id: FEATURE_1,
      spec_revision_id: REV_1,
      spec_revision: "rev-0001",
      snapshot_hash: SNAP_1,
      feature_branch: "main",
      baseline_commit_sha: c0.commitSha,
      baseline_tree_sha: c0.treeSha,
      verification_method: "verified_clean_base",
      remediation_summary: null,
      resolved_invalidation_ids_json: [],
      actor: "human-owner",
      idempotency_key: "idem-svc-1",
      verified_at: "2026-11-24T00:00:00.000Z"
    });
    const repos = createFactoryRepositories(db);
    const service = new SourceBaselineVerificationService({
      db,
      projects: repos.projects,
      specRevisions: repos.specRevisions,
      sourceBaselines: repos.sourceBaselines
    });
    const svcRes = await service.verifyActiveRevisionSourceBaseline({
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      gitInspector
    });
    assert.equal(svcRes.verdict, "SOURCE_IDENTITY_MISMATCH");
    assert.equal(svcRes.allowed, false);
    assert.deepEqual(svcRes.unaccountedCommitShas, [c1.commitSha, c2.commitSha]);
  } finally {
    repo.cleanup();
  }
});

// ===========================================================================
// 3. AUDIT-P4T05-03 — Precise SQLSTATE 42P01 Classification
// ===========================================================================
test("AUDIT-P4T05-03 (Injected PG Errors): 42P01 maps to WF_BASELINE_SCHEMA_UNAVAILABLE ONLY for spec_revision_source_baselines, never unrelated or ambiguous tables", async () => {
  // Structured table diagnostic & primary PG message checks
  assert.equal(
    isMissingBaselineSchemaError({
      code: "42P01",
      message: 'relation "spec_revision_source_baselines" does not exist'
    }),
    true
  );
  assert.equal(
    isMissingBaselineSchemaError({
      code: "42P01",
      table: "spec_revision_source_baselines",
      message: "undefined table"
    }),
    true
  );
  assert.equal(
    isMissingBaselineSchemaError({
      code: "42P01",
      message: 'relation "public.spec_revision_source_baselines" does not exist'
    }),
    true
  );

  // Unrelated tables, ambiguous 42P01, and non-42P01 MUST return false
  for (const table of ["audit_events", "features", "projects", "spec_revisions", "spec_approvals"]) {
    const { db, setOnQuery } = createTierAMockDb();
    setOnQuery(() => {
      const err = new Error(`relation "${table}" does not exist`);
      err.code = "42P01";
      throw err;
    });
    const repo = new SourceBaselineRepository(db);
    await assert.rejects(
      () => repo.listActiveRevisionsMissingSourceBaseline(PROJECT_1),
      (err) => err instanceof RepositoryError && !(err instanceof WorkflowError)
    );
  }

  // Ambiguous 42P01 with no relation metadata -> RepositoryError (not WF_BASELINE_SCHEMA_UNAVAILABLE)
  {
    const { db, setOnQuery } = createTierAMockDb();
    setOnQuery(() => {
      const err = new Error("undefined table");
      err.code = "42P01";
      throw err;
    });
    const repo = new SourceBaselineRepository(db);
    await assert.rejects(
      () => repo.getVerifiedSourceBaselineByRevision(REV_1),
      (err) => err instanceof RepositoryError && !(err instanceof WorkflowError)
    );
  }

  // Non-42P01 DB failure -> RepositoryError
  {
    const { db, setOnQuery } = createTierAMockDb();
    setOnQuery(() => {
      const err = new Error("too many connections");
      err.code = "53300";
      throw err;
    });
    const repo = new SourceBaselineRepository(db);
    await assert.rejects(
      () => repo.getVerifiedSourceBaselineByRevision(REV_1),
      (err) => err instanceof RepositoryError
    );
  }
});

// ===========================================================================
// 4. AUDIT-P4T05-04 — Cross-Decision Idempotency, Canonical Lock Order & 23505
// ===========================================================================
test("AUDIT-P4T05-04 (Tier A Mocked DB): enforces global cross-revision/cross-feature/cross-decision idempotency, zero foreign T4b locks, constraint-aware 23505 mapping, and aborted-tx safety", async () => {
  const { db, state, sqlLog, setOnQuery } = createTierAMockDb();
  const repo = new SourceBaselineRepository(db);

  // 1. Verify rev-0001 on feature-1 with key "idem-global-1"
  const ver1 = await repo.recordVerifiedSourceBaseline({
    projectId: PROJECT_1,
    featureRecordId: FEATURE_1,
    specRevisionId: REV_1,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_1,
    featureBranch: "feat/feat-alpha",
    baselineCommitSha: SHA_A,
    baselineTreeSha: TREE_A,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: "idem-global-1"
  });
  assert.equal(ver1.idempotentReplay, false);
  assert.equal(ver1.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);

  // 2. Cross-feature reuse of "idem-global-1" on feature-2 MUST fail closed with ZERO foreign T4b lock!
  sqlLog.length = 0;
  await assert.rejects(
    () =>
      repo.recordVerifiedSourceBaseline({
        projectId: PROJECT_2,
        featureRecordId: FEATURE_2,
        specRevisionId: REV_F2,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP_F2,
        featureBranch: "feat/feat-beta",
        baselineCommitSha: SHA_B,
        baselineTreeSha: TREE_B,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-global-1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );
  // Assert NO locking query on `WHERE idempotency_key = $1` (zero foreign Tier 4b lock inversion!)
  assert.equal(
    sqlLog.some(
      (q) =>
        q.sql.includes("FROM spec_revision_source_baselines") &&
        q.sql.includes("WHERE idempotency_key = $1") &&
        (q.sql.includes("FOR UPDATE") || q.sql.includes("FOR SHARE"))
    ),
    false,
    "Must NEVER acquire FOR UPDATE or FOR SHARE on WHERE idempotency_key = $1!"
  );

  // 3. Cross-decision reuse: quarantine using verify's idempotency key -> WF_BASELINE_CONFLICTING_DECISION
  await assert.rejects(
    () =>
      repo.quarantineSourceBaseline({
        projectId: PROJECT_1,
        featureRecordId: FEATURE_1,
        specRevisionId: REV_1,
        baselineId: ver1.baseline.id,
        actor: "human-owner",
        reason: "cross-decision key reuse",
        idempotencyKey: "idem-global-1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // 4. Quarantine rev-0001 with "idem-quar-1", then try reusing "idem-quar-1" on rev-0002 reject/verify -> BLOCKED
  await repo.quarantineSourceBaseline({
    projectId: PROJECT_1,
    featureRecordId: FEATURE_1,
    specRevisionId: REV_1,
    baselineId: ver1.baseline.id,
    actor: "human-owner",
    reason: "compromised baseline",
    idempotencyKey: "idem-quar-1"
  });

  state.features.get(FEATURE_1).active_spec_revision_id = REV_2;
  await assert.rejects(
    () =>
      repo.recordRejectedBaselineProposal({
        projectId: PROJECT_1,
        featureRecordId: FEATURE_1,
        specRevisionId: REV_2,
        expectedSpecRevision: "rev-0002",
        expectedSnapshotHash: SNAP_2,
        featureBranch: "feat/feat-alpha",
        baselineCommitSha: SHA_B,
        baselineTreeSha: TREE_B,
        verificationMethod: "verified_clean_base",
        reason: "reusing quarantine key across revisions",
        actor: "human-owner",
        idempotencyKey: "idem-quar-1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  await assert.rejects(
    () =>
      repo.recordVerifiedSourceBaseline({
        projectId: PROJECT_1,
        featureRecordId: FEATURE_1,
        specRevisionId: REV_2,
        expectedSpecRevision: "rev-0002",
        expectedSnapshotHash: SNAP_2,
        featureBranch: "feat/feat-alpha",
        baselineCommitSha: SHA_B,
        baselineTreeSha: TREE_B,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-quar-1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // 5. Reject on rev-0002 with "idem-rej-rev2", then try reusing on feature-2 -> BLOCKED
  await repo.recordRejectedBaselineProposal({
    projectId: PROJECT_1,
    featureRecordId: FEATURE_1,
    specRevisionId: REV_2,
    expectedSpecRevision: "rev-0002",
    expectedSnapshotHash: SNAP_2,
    featureBranch: "feat/feat-alpha",
    baselineCommitSha: SHA_B,
    baselineTreeSha: TREE_B,
    verificationMethod: "verified_clean_base",
    reason: "bad proposal",
    actor: "human-owner",
    idempotencyKey: "idem-rej-rev2"
  });
  await assert.rejects(
    () =>
      repo.recordRejectedBaselineProposal({
        projectId: PROJECT_2,
        featureRecordId: FEATURE_2,
        specRevisionId: REV_F2,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP_F2,
        featureBranch: "feat/feat-beta",
        baselineCommitSha: SHA_B,
        baselineTreeSha: TREE_B,
        verificationMethod: "verified_clean_base",
        reason: "cross-feature reject reuse",
        actor: "human-owner",
        idempotencyKey: "idem-rej-rev2"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // 6. SQLSTATE 23505 constraint-aware mapping (without querying inside aborted tx!):
  // (a) 23505 on uq_source_baselines_one_verified_per_revision -> WF_BASELINE_ALREADY_VERIFIED
  setOnQuery(({ sql }) => {
    if (sql.startsWith("INSERT INTO spec_revision_source_baselines")) {
      const err = new Error("duplicate revision baseline");
      err.code = "23505";
      err.constraint = "uq_source_baselines_one_verified_per_revision";
      throw err;
    }
    return undefined;
  });
  await assert.rejects(
    () =>
      repo.recordVerifiedSourceBaseline({
        projectId: PROJECT_1,
        featureRecordId: FEATURE_1,
        specRevisionId: REV_2,
        expectedSpecRevision: "rev-0002",
        expectedSnapshotHash: SNAP_2,
        featureBranch: "feat/feat-alpha",
        baselineCommitSha: SHA_C,
        baselineTreeSha: TREE_C,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-race-rev"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_ALREADY_VERIFIED"
  );

  // (b) 23505 on uq_source_baselines_idempotency_key:
  // (b1) When no matching row exists after rollback -> fails closed as WF_BASELINE_CONFLICTING_DECISION
  let injectOnce = true;
  setOnQuery(({ sql }) => {
    if (injectOnce && sql.startsWith("INSERT INTO spec_revision_source_baselines")) {
      injectOnce = false;
      const err = new Error("duplicate idempotency key");
      err.code = "23505";
      err.constraint = "uq_source_baselines_idempotency_key";
      throw err;
    }
    return undefined;
  });
  await assert.rejects(
    () =>
      repo.recordVerifiedSourceBaseline({
        projectId: PROJECT_1,
        featureRecordId: FEATURE_1,
        specRevisionId: REV_2,
        expectedSpecRevision: "rev-0002",
        expectedSnapshotHash: SNAP_2,
        featureBranch: "feat/feat-alpha",
        baselineCommitSha: SHA_C,
        baselineTreeSha: TREE_C,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-race-conflict"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // (b2) When a concurrent winner committed the EXACT matching row outside the rolled-back tx -> returns idempotentReplay: true!
  let raceWinnerInjected = false;
  setOnQuery(({ sql, txState }) => {
    // Only fail the INSERT inside the racing tx; subsequent post-rollback non-tx read sees the committed winner!
    if (!raceWinnerInjected && sql.startsWith("INSERT INTO spec_revision_source_baselines")) {
      raceWinnerInjected = true;
      const err = new Error("duplicate idempotency key");
      err.code = "23505";
      err.constraint = "uq_source_baselines_idempotency_key";
      throw err;
    }
    if (
      raceWinnerInjected &&
      txState === undefined &&
      sql.includes("FROM spec_revision_source_baselines") &&
      sql.includes("WHERE idempotency_key = $1")
    ) {
      return {
        rows: [
          {
            id: "concurrent-winner-id",
            project_id: PROJECT_1,
            feature_record_id: FEATURE_1,
            spec_revision_id: REV_2,
            spec_revision: "rev-0002",
            snapshot_hash: SNAP_2,
            feature_branch: "feat/feat-alpha",
            baseline_commit_sha: SHA_C,
            baseline_tree_sha: TREE_C,
            verification_method: "verified_clean_base",
            remediation_summary: null,
            resolved_invalidation_ids_json: [],
            actor: "human-owner",
            idempotency_key: "idem-race-exact-replay",
            verified_at: "2026-11-24T00:09:00.000Z"
          }
        ],
        rowCount: 1
      };
    }
    return undefined;
  });
  const raceReplay = await repo.recordVerifiedSourceBaseline({
    projectId: PROJECT_1,
    featureRecordId: FEATURE_1,
    specRevisionId: REV_2,
    expectedSpecRevision: "rev-0002",
    expectedSnapshotHash: SNAP_2,
    featureBranch: "feat/feat-alpha",
    baselineCommitSha: SHA_C,
    baselineTreeSha: TREE_C,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: "idem-race-exact-replay"
  });
  assert.equal(raceReplay.idempotentReplay, true);
  assert.equal(raceReplay.baseline.id, "concurrent-winner-id");

  // (c) Unrelated 23505 constraint -> RepositoryError("DB_DUPLICATE_CONFLICT"), NOT baseline business error!
  setOnQuery(({ sql }) => {
    if (sql.startsWith("INSERT INTO audit_events")) {
      const err = new Error("unrelated unique constraint");
      err.code = "23505";
      err.constraint = "uq_unrelated_audit_constraint";
      throw err;
    }
    return undefined;
  });
  const baselineCountBeforeFail = state.baselines.length;
  await assert.rejects(
    () =>
      repo.recordVerifiedSourceBaseline({
        projectId: PROJECT_1,
        featureRecordId: FEATURE_1,
        specRevisionId: REV_2,
        expectedSpecRevision: "rev-0002",
        expectedSnapshotHash: SNAP_2,
        featureBranch: "feat/feat-alpha",
        baselineCommitSha: SHA_C,
        baselineTreeSha: TREE_C,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-unrelated-23505"
      }),
    (err) => err instanceof RepositoryError && err.code === "DB_DUPLICATE_CONFLICT"
  );
  // Transactional rollback guaranteed zero partial baseline persisted when audit failed!
  assert.equal(state.baselines.length, baselineCountBeforeFail);

  // (d) Deterministic concurrent insertion race on feature-2 (Tier A mock serialization): 1 winner, 1 WF_BASELINE_ALREADY_VERIFIED
  setOnQuery(null);
  const [r1, r2] = await Promise.allSettled([
    repo.recordVerifiedSourceBaseline({
      projectId: PROJECT_2,
      featureRecordId: FEATURE_2,
      specRevisionId: REV_F2,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP_F2,
      featureBranch: "feat/feat-beta",
      baselineCommitSha: SHA_A,
      baselineTreeSha: TREE_A,
      verificationMethod: "verified_clean_base",
      actor: "human-owner",
      idempotencyKey: "idem-conc-1"
    }),
    repo.recordVerifiedSourceBaseline({
      projectId: PROJECT_2,
      featureRecordId: FEATURE_2,
      specRevisionId: REV_F2,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP_F2,
      featureBranch: "feat/feat-beta",
      baselineCommitSha: SHA_C,
      baselineTreeSha: TREE_C,
      verificationMethod: "verified_clean_base",
      actor: "human-owner",
      idempotencyKey: "idem-conc-2"
    })
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
  const rejected = [r1, r2].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(
    rejected[0].reason instanceof WorkflowError &&
      rejected[0].reason.code === "WF_BASELINE_ALREADY_VERIFIED"
  );
});

// ===========================================================================
// 5. AUDIT-P4T05-05 — Effective Source Lineage (Real Disposable Git Repo)
// ===========================================================================
test("AUDIT-P4T05-05 (Real Disposable Git Repo): rejects spoofed treeSha, unrecorded target, failed/blocked/unpassed upstreams; enforces truthful quarantined verdict, multi-upstream, repeated rework, compile-retry inside rework, milestone gate, and diverged DAG", async () => {
  const repo = createDisposableGitRepo();
  try {
    const git = new ChildProcessGitRunner();
    const gitInspector = createGitSourceBaselineInspector(git, repo.dir);

    const c0 = repo.commitFile("Assets/Base.cs", "class Base {}", "C0 base");
    const c1 = repo.commitFile("Assets/T1.cs", "class T1 { int v=1; }", "C1 T1 rejected #1");
    const c2 = repo.commitFile("Assets/T1.cs", "class T1 { int v=2; }", "C2 T1 rejected #2");
    const c3 = repo.commitFile("Assets/T1.cs", "class T1 { int v=3; }", "C3 T1 compile_retry rework fix");
    const c4 = repo.commitFile("Assets/T2.cs", "class T2 {}", "C4 T2 independent upstream");
    const c5 = repo.commitFile("Assets/T3.cs", "class T3 {}", "C5 T3 depends on T1 & T2");

    // Create a diverged branch commit not ancestral to c5
    repo.run(["checkout", "-b", "side-diverged", c0.commitSha]);
    const cSide = repo.commitFile("Assets/Side.cs", "class Side {}", "CSide diverged");
    repo.run(["checkout", "main"]);

    const feature = {
      id: FEATURE_1,
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      gitBranch: "main",
      activeSpecRevisionId: REV_1,
      reviewGateMode: "per_task"
    };
    const revision = {
      id: REV_1,
      projectId: PROJECT_1,
      featureRecordId: FEATURE_1,
      specRevision: "rev-0001",
      snapshotHash: SNAP_1
    };
    const baseline = {
      id: "base-lin-1",
      projectId: PROJECT_1,
      featureRecordId: FEATURE_1,
      specRevisionId: REV_1,
      specRevision: "rev-0001",
      snapshotHash: SNAP_1,
      featureBranch: "main",
      baselineCommitSha: c0.commitSha,
      baselineTreeSha: c0.treeSha,
      verificationMethod: "verified_clean_base",
      remediationSummary: null,
      resolvedInvalidationIds: [],
      actor: "human-owner",
      idempotencyKey: "idem-lin-base",
      verifiedAt: "2026-11-24T00:00:00.000Z"
    };

    const baseTasks = [
      {
        id: "t1",
        taskKey: "T01",
        specRevisionId: REV_1,
        currentState: "Completed",
        staticCheckStatus: "pass",
        isMilestone: false,
        isEndOfFeature: false
      },
      {
        id: "t2",
        taskKey: "T02",
        specRevisionId: REV_1,
        currentState: "Completed",
        staticCheckStatus: "pass",
        isMilestone: false,
        isEndOfFeature: false
      },
      {
        id: "t3",
        taskKey: "T03",
        specRevisionId: REV_1,
        currentState: "Human Review",
        staticCheckStatus: "pass",
        isMilestone: false,
        isEndOfFeature: false
      }
    ];
    const baseAttempts = [
      {
        id: "a1",
        taskId: "t1",
        specRevisionId: REV_1,
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Human Review",
        commitSha: c1.commitSha,
        staticCheckStatus: "pass",
        rejectedByHuman: true
      },
      {
        id: "a2",
        taskId: "t1",
        specRevisionId: REV_1,
        attemptNumber: 2,
        attemptKind: "rework",
        state: "Human Review",
        commitSha: c2.commitSha,
        staticCheckStatus: "pass",
        rejectedByHuman: true
      },
      {
        id: "a3-rw",
        taskId: "t1",
        specRevisionId: REV_1,
        attemptNumber: 3,
        attemptKind: "rework",
        state: "Failed",
        commitSha: null,
        staticCheckStatus: "fail"
      },
      {
        id: "a4-cr",
        taskId: "t1",
        specRevisionId: REV_1,
        attemptNumber: 4,
        attemptKind: "compile_retry",
        state: "Completed",
        commitSha: c3.commitSha,
        staticCheckStatus: "pass"
      },
      {
        id: "a5",
        taskId: "t2",
        specRevisionId: REV_1,
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Completed",
        commitSha: c4.commitSha,
        staticCheckStatus: "pass"
      },
      {
        id: "a6",
        taskId: "t3",
        specRevisionId: REV_1,
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Human Review",
        commitSha: c5.commitSha,
        staticCheckStatus: "pass"
      }
    ];

    // 1. Spoofed target.treeSha MUST fail closed as SOURCE_IDENTITY_MISMATCH!
    const spoofedTree = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      target: {
        taskId: "t3",
        taskKey: "T03",
        attemptId: "a6",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: c5.commitSha,
        treeSha: "f".repeat(40) // SPOOFED!
      },
      tasks: baseTasks,
      attempts: baseAttempts,
      directUpstreamTaskIds: ["t1", "t2"],
      gitInspector
    });
    assert.equal(spoofedTree.valid, false);
    assert.equal(spoofedTree.reasonCode, "SOURCE_IDENTITY_MISMATCH");

    // 2. Nonexistent target commit -> STALE_BASELINE
    const missingTarget = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      target: {
        taskId: "t3",
        taskKey: "T03",
        attemptId: "a6",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: SHA_MISSING,
        treeSha: c0.treeSha // Even with caller-supplied treeSha, must check Git!
      },
      tasks: baseTasks,
      attempts: baseAttempts,
      directUpstreamTaskIds: [],
      gitInspector
    });
    assert.equal(missingTarget.valid, false);
    assert.equal(missingTarget.reasonCode, "STALE_BASELINE");

    // 3. Unrecorded target commit (not in attempts) -> SOURCE_IDENTITY_MISMATCH
    const unrecordedTarget = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      target: {
        taskId: "t3",
        taskKey: "T03",
        attemptId: "a-unrecorded",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: c5.commitSha
      },
      tasks: baseTasks,
      attempts: baseAttempts.slice(0, 5), // a6 omitted!
      directUpstreamTaskIds: ["t1", "t2"],
      gitInspector
    });
    assert.equal(unrecordedTarget.valid, false);
    assert.equal(unrecordedTarget.reasonCode, "SOURCE_IDENTITY_MISMATCH");

    // 4. Multiple direct upstreams + repeated rework (C1 -> C2 -> C3) + compile_retry inside rework -> VALID!
    const validMultiUpstream = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      target: {
        taskId: "t3",
        taskKey: "T03",
        attemptId: "a6",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: c5.commitSha,
        treeSha: c5.treeSha
      },
      tasks: baseTasks,
      attempts: baseAttempts,
      directUpstreamTaskIds: ["t1", "t2"],
      gitInspector
    });
    assert.equal(validMultiUpstream.valid, true);
    assert.deepEqual(validMultiUpstream.remediatedAncestorAttemptIds.sort(), ["a1", "a2"]);

    // 5. Compile retry inside T01's own rework cycle -> VALID for T01
    const compileRetrySelfRem = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      target: {
        taskId: "t1",
        taskKey: "T01",
        attemptId: "a4-cr",
        attemptNumber: 4,
        attemptKind: "compile_retry",
        specRevisionId: REV_1,
        commitSha: c3.commitSha
      },
      tasks: baseTasks,
      attempts: baseAttempts.slice(0, 4),
      directUpstreamTaskIds: [],
      gitInspector
    });
    assert.equal(compileRetrySelfRem.valid, true);

    // 6. Truthful baselineVerdict on permanently invalidated attempt under QUARANTINED baseline (NEVER VERIFIED_CLEAN_BASELINE!)
    const quarantinedInvalidated = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline,
      quarantineEvents: [
        {
          id: "q-lin-1",
          projectId: PROJECT_1,
          featureRecordId: FEATURE_1,
          specRevisionId: REV_1,
          baselineId: baseline.id,
          actor: "human-owner",
          reason: "quarantined",
          idempotencyKey: "idem-qlin",
          quarantinedAt: "2026-11-24T00:05:00.000Z",
          invalidatedAt: "2026-11-24T00:05:00.000Z"
        }
      ],
      target: {
        taskId: "t1",
        taskKey: "T01",
        attemptId: "a1",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: c1.commitSha
      },
      tasks: baseTasks,
      attempts: baseAttempts,
      directUpstreamTaskIds: [],
      gitInspector
    });
    assert.equal(quarantinedInvalidated.valid, false);
    assert.equal(quarantinedInvalidated.reasonCode, "ATTEMPT_PERMANENTLY_INVALIDATED");
    assert.equal(quarantinedInvalidated.baselineVerdict, "INVALIDATED_BASELINE");

    // Truthful VERIFIED_REMEDIATED_BASELINE preserved on invalidated attempt
    const remediatedInvalidated = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline: {
        ...baseline,
        verificationMethod: "verified_remediation_commit",
        remediationSummary: "Remediated base"
      },
      quarantineEvents: [],
      target: {
        taskId: "t1",
        taskKey: "T01",
        attemptId: "a1",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: c1.commitSha
      },
      tasks: baseTasks,
      attempts: baseAttempts,
      directUpstreamTaskIds: [],
      gitInspector
    });
    assert.equal(remediatedInvalidated.valid, false);
    assert.equal(remediatedInvalidated.reasonCode, "ATTEMPT_PERMANENTLY_INVALIDATED");
    assert.equal(remediatedInvalidated.baselineVerdict, "VERIFIED_REMEDIATED_BASELINE");

    // 7. Direct upstream with Failed/Blocked attempt OR staticCheckStatus !== "pass" -> UPSTREAM_DEPENDENCY_UNSATISFIED
    for (const badUpstreamPatch of [
      { state: "Failed", staticCheckStatus: "pass" },
      { state: "Blocked", staticCheckStatus: "pass" },
      { state: "Completed", staticCheckStatus: "fail" }
    ]) {
      const patchedAttempts = baseAttempts.map((a) =>
        a.id === "a5" ? { ...a, ...badUpstreamPatch } : a
      );
      const res = await evaluateEffectiveSourceLineage({
        feature,
        revision,
        baseline,
        quarantineEvents: [],
        target: {
          taskId: "t3",
          taskKey: "T03",
          attemptId: "a6",
          attemptNumber: 1,
          attemptKind: "initial",
          specRevisionId: REV_1,
          commitSha: c5.commitSha
        },
        tasks: baseTasks,
        attempts: patchedAttempts,
        directUpstreamTaskIds: ["t1", "t2"],
        gitInspector
      });
      assert.equal(res.valid, false);
      assert.equal(res.reasonCode, "UPSTREAM_DEPENDENCY_UNSATISFIED");
      assert.deepEqual(res.unsatisfiedUpstreamTaskIds, ["t2"]);
    }

    // 8. Milestone task under milestone_only STILL requires Completed (Human Review blocked!)
    const milestoneTasks = baseTasks.map((t) =>
      t.id === "t2" ? { ...t, isMilestone: true, currentState: "Human Review" } : t
    );
    const milestoneBlocked = await evaluateEffectiveSourceLineage({
      feature: { ...feature, reviewGateMode: "milestone_only" },
      revision,
      baseline,
      quarantineEvents: [],
      target: {
        taskId: "t3",
        taskKey: "T03",
        attemptId: "a6",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: c5.commitSha
      },
      tasks: milestoneTasks,
      attempts: baseAttempts,
      directUpstreamTaskIds: ["t1", "t2"],
      gitInspector
    });
    assert.equal(milestoneBlocked.valid, false);
    assert.equal(milestoneBlocked.reasonCode, "UPSTREAM_DEPENDENCY_UNSATISFIED");

    // 9. Diverged DAG: keep a5 (c4) accounted in main history, add latest t2 attempt a5-side on diverged branch (not ancestral to c5!)
    const divergedAttempts = [
      ...baseAttempts,
      {
        id: "a5-side",
        taskId: "t2",
        specRevisionId: REV_1,
        attemptNumber: 2,
        attemptKind: "rework",
        state: "Completed",
        commitSha: cSide.commitSha,
        staticCheckStatus: "pass"
      }
    ];
    const divergedRes = await evaluateEffectiveSourceLineage({
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      target: {
        taskId: "t3",
        taskKey: "T03",
        attemptId: "a6",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV_1,
        commitSha: c5.commitSha
      },
      tasks: baseTasks,
      attempts: divergedAttempts,
      directUpstreamTaskIds: ["t1", "t2"],
      gitInspector
    });
    assert.equal(divergedRes.valid, false);
    assert.equal(divergedRes.reasonCode, "UPSTREAM_DEPENDENCY_UNSATISFIED");
  } finally {
    repo.cleanup();
  }
});

// ===========================================================================
// 6. AUDIT-P4T05-06, 07 & 08 — Branch Binding, Snapshots, Actor Disclosure & Quarantine Hardening
// ===========================================================================
test("AUDIT-P4T05-06/07/08 (Real Git + Tier A Mock DB): enforces branch binding, pre-Git hash/approval checks, branch drift detection, consistent read-only snapshots, actor boundary disclosure, quarantined_at, retry reset, and bounded Op B timeout", async () => {
  const repo = createDisposableGitRepo();
  try {
    const realGit = new ChildProcessGitRunner();
    const realInspector = createGitSourceBaselineInspector(realGit, repo.dir);

    const cMain = repo.commitFile("Assets/Main.cs", "class Main {}", "main commit");
    repo.run(["checkout", "-b", "feat/feat-alpha"]);
    const cFeat = repo.commitFile("Assets/Feat.cs", "class Feat {}", "feat commit");

    const { db, state, sqlLog, setOnQuery, getReadOnlySnapshotCount } = createTierAMockDb();
    const repos = createFactoryRepositories(db);
    const service = new SourceBaselineVerificationService({
      db,
      projects: repos.projects,
      specRevisions: repos.specRevisions,
      sourceBaselines: repos.sourceBaselines
    });

    // 1. Wrong snapshot hash rejected BEFORE any Git I/O!
    let gitCalls = 0;
    const countingInspector = {
      async resolveCommitAndTree(ref) {
        gitCalls += 1;
        return realInspector.resolveCommitAndTree(ref);
      },
      isAncestor: realInspector.isAncestor,
      listCommitRange: realInspector.listCommitRange
    };
    await assert.rejects(
      () =>
        service.verifyBaselineProposal({
          projectId: PROJECT_1,
          featureId: "feat-alpha",
          specRevision: "rev-0001",
          expectedSnapshotHash: "9".repeat(64), // WRONG HASH
          decision: "verify",
          baselineCommitSha: cFeat.commitSha,
          baselineTreeSha: cFeat.treeSha,
          verificationMethod: "verified_clean_base",
          actor: "human-owner",
          idempotencyKey: "idem-wrong-hash",
          gitInspector: countingInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SPEC_HASH_MISMATCH"
    );
    assert.equal(gitCalls, 0, "Wrong snapshot hash must fail BEFORE invoking Git!");

    // 2. Candidate commit exists on main, but feat/feat-alpha points elsewhere -> WF_SOURCE_IDENTITY_MISMATCH!
    await assert.rejects(
      () =>
        service.verifyBaselineProposal({
          projectId: PROJECT_1,
          featureId: "feat-alpha",
          specRevision: "rev-0001",
          expectedSnapshotHash: SNAP_1,
          decision: "verify",
          baselineCommitSha: cMain.commitSha,
          baselineTreeSha: cMain.treeSha,
          verificationMethod: "verified_clean_base",
          actor: "human-owner",
          idempotencyKey: "idem-wrong-branch-commit",
          gitInspector: realInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    // 3. Missing feature branch in Git -> WF_STALE_BASELINE
    state.features.get(FEATURE_1).git_branch = "feat/does-not-exist";
    await assert.rejects(
      () =>
        service.verifyBaselineProposal({
          projectId: PROJECT_1,
          featureId: "feat-alpha",
          specRevision: "rev-0001",
          expectedSnapshotHash: SNAP_1,
          decision: "verify",
          baselineCommitSha: cFeat.commitSha,
          baselineTreeSha: cFeat.treeSha,
          verificationMethod: "verified_clean_base",
          actor: "human-owner",
          idempotencyKey: "idem-missing-branch",
          gitInspector: realInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_STALE_BASELINE"
    );
    state.features.get(FEATURE_1).git_branch = "feat/feat-alpha";

    // 4. Branch HEAD changes during validation (beforePersistHook) -> pre-persist revalidation fails closed!
    await assert.rejects(
      () =>
        service.verifyBaselineProposal({
          projectId: PROJECT_1,
          featureId: "feat-alpha",
          specRevision: "rev-0001",
          expectedSnapshotHash: SNAP_1,
          decision: "verify",
          baselineCommitSha: cFeat.commitSha,
          baselineTreeSha: cFeat.treeSha,
          verificationMethod: "verified_clean_base",
          actor: "human-owner",
          idempotencyKey: "idem-mid-drift",
          gitInspector: realInspector,
          async beforePersistHook() {
            repo.commitFile("Assets/MidDrift.cs", "class Drift {}", "concurrent branch advance");
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );
    assert.equal(state.baselines.length, 0);

    // Capture new HEAD after drift commit and test missing spec_approvals
    const cFeatAfterDrift = await realInspector.resolveCommitAndTree("feat/feat-alpha");
    const savedApprovals = [...state.specApprovals];
    state.specApprovals.length = 0;
    await assert.rejects(
      () =>
        service.verifyBaselineProposal({
          projectId: PROJECT_1,
          featureId: "feat-alpha",
          specRevision: "rev-0001",
          expectedSnapshotHash: SNAP_1,
          decision: "verify",
          baselineCommitSha: cFeatAfterDrift.commitSha,
          baselineTreeSha: cFeatAfterDrift.treeSha,
          verificationMethod: "verified_clean_base",
          actor: "human-owner",
          idempotencyKey: "idem-no-approval",
          gitInspector: realInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SPEC_APPROVAL_REQUIRED"
    );
    // verifyActiveRevisionSourceBaseline also fails closed when spec_approvals missing
    const unapprovedCheck = await service.verifyActiveRevisionSourceBaseline({
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      gitInspector: realInspector
    });
    assert.equal(unapprovedCheck.allowed, false);
    assert.equal(unapprovedCheck.errorCode, "WF_SPEC_APPROVAL_REQUIRED");
    state.specApprovals.push(...savedApprovals);

    // Missing remediationSummary on verified_remediation_commit -> WF_BASELINE_REMEDIATION_SUMMARY_REQUIRED
    await assert.rejects(
      () =>
        service.verifyBaselineProposal({
          projectId: PROJECT_1,
          featureId: "feat-alpha",
          specRevision: "rev-0001",
          expectedSnapshotHash: SNAP_1,
          decision: "verify",
          baselineCommitSha: cFeatAfterDrift.commitSha,
          baselineTreeSha: cFeatAfterDrift.treeSha,
          verificationMethod: "verified_remediation_commit",
          actor: "human-owner",
          idempotencyKey: "idem-missing-remsum",
          gitInspector: realInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_REMEDIATION_SUMMARY_REQUIRED"
    );

    // 5. Valid human verification matching feature branch HEAD succeeds & discloses actorAuthBoundary!
    const okVerify = await service.verifyBaselineProposal({
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      specRevision: "rev-0001",
      expectedSnapshotHash: SNAP_1,
      decision: "verify",
      baselineCommitSha: cFeatAfterDrift.commitSha,
      baselineTreeSha: cFeatAfterDrift.treeSha,
      verificationMethod: "verified_clean_base",
      actor: "human-owner",
      idempotencyKey: "idem-ok-branch-match",
      gitInspector: realInspector
    });
    assert.equal(okVerify.decision, "verify");
    assert.equal(okVerify.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
    assert.equal(
      okVerify.auditEvent.payload.actor_auth_boundary,
      SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
    );

    // 6. Consistent read-only DB snapshot on diagnoseRevisionBaseline (1 snapshot, zero redundant double reads!)
    sqlLog.length = 0;
    const snapBefore = getReadOnlySnapshotCount();
    const diag = await service.diagnoseRevisionBaseline({
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      gitInspector: realInspector
    });
    assert.equal(diag.verification.verdict, "VERIFIED_CLEAN_BASELINE");
    assert.equal(diag.verification.allowed, true);
    assert.equal(diag.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
    assert.equal(getReadOnlySnapshotCount(), snapBefore + 1);
    assert.equal(
      sqlLog.filter((q) => q.sql.includes("FROM features WHERE")).length,
      1,
      "diagnoseRevisionBaseline should read feature ONCE in a single read-only snapshot"
    );

    // Caller-supplied tx avoids nested transactions
    const snapBeforeTx = getReadOnlySnapshotCount();
    const txVerify = await service.verifyActiveRevisionSourceBaseline({
      projectId: PROJECT_1,
      featureId: "feat-alpha",
      gitInspector: realInspector,
      tx: db
    });
    assert.equal(txVerify.verdict, "VERIFIED_CLEAN_BASELINE");
    assert.equal(getReadOnlySnapshotCount(), snapBeforeTx, "Must not open nested snapshot when tx supplied");

    // 7. AUDIT-P4T05-08: Quarantine retry resets lockedBaseline, records quarantined_at, and bounds Op B timeout with late rejection caught cleanly!
    let deadlockOnce = true;
    setOnQuery(({ sql }) => {
      if (deadlockOnce && sql.startsWith("INSERT INTO audit_events")) {
        deadlockOnce = false;
        const err = new Error("deadlock detected");
        err.code = "40P01";
        throw err;
      }
      return undefined;
    });

    const boundedService = new SourceBaselineVerificationService({
      db,
      projects: repos.projects,
      specRevisions: repos.specRevisions,
      sourceBaselines: repos.sourceBaselines,
      cancellationTimeoutMs: 30,
      async onAsyncQuarantineCancellation() {
        await new Promise((r) => setTimeout(r, 80));
        // Late rejection after timeout MUST NOT trigger unhandledRejection!
        throw new Error("late rejection after timeout");
      }
    });

    let unhandledTriggered = false;
    const onUnhandled = () => {
      unhandledTriggered = true;
    };
    process.once("unhandledRejection", onUnhandled);
    try {
      const qRes = await boundedService.quarantineBaseline({
        projectId: PROJECT_1,
        featureId: "feat-alpha",
        specRevision: "rev-0001",
        baselineId: okVerify.baseline.id,
        actor: "human-owner",
        reason: "Bounded Op B timeout + retry test",
        idempotencyKey: "idem-q-timeout-retry"
      });
      assert.equal(qRes.idempotentReplay, false);
      assert.equal(qRes.cancellationStatus, "timed_out");
      assert.match(qRes.cancellationError ?? "", /did not settle within 30ms/);
      assert.equal(qRes.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
      assert.equal(typeof qRes.auditEvent.payload.quarantined_at, "string");
      assert.equal(
        qRes.auditEvent.payload.actor_auth_boundary,
        SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
      );
      assert.equal(typeof qRes.quarantineEvent.quarantinedAt, "string");
      // Wait past late rejection to verify zero unhandledRejection
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(unhandledTriggered, false);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  } finally {
    repo.cleanup();
  }
});
