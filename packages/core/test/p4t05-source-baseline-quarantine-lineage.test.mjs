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
  isSourceLineageCurrentlyValid,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  SourceBaselineRepository,
  SourceBaselineVerificationService,
  WorkflowError
} from "../dist/index.js";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const FEATURE_RECORD_ID = "20000000-0000-4000-8000-000000000001";
const REV1_ID = "30000000-0000-4000-8000-000000000001";
const REV2_ID = "30000000-0000-4000-8000-000000000002";
const REV3_ID = "30000000-0000-4000-8000-000000000003";
const SNAP1 = "1".repeat(64);
const SNAP2 = "2".repeat(64);
const SNAP3 = "3".repeat(64);
const SHA_C0 = "a".repeat(40);
const TREE_C0 = "1".repeat(40);
const SHA_C1 = "b".repeat(40);
const TREE_C1 = "2".repeat(40);
const SHA_C2 = "c".repeat(40);
const TREE_C2 = "3".repeat(40);
const SHA_C3 = "d".repeat(40);
const TREE_C3 = "4".repeat(40);

/**
 * Deterministic in-memory SQL double modeling the approved A2 `spec_revision_source_baselines`
 * table contract + `features`, `spec_revisions`, `spec_approvals`, `audit_events`, and `projects`
 * so Tier A contract tests can assert exact SQL lock order, immutability, idempotency, conflict
 * detection, and missing-schema (`42P01`) fail-closed behavior without live PostgreSQL.
 */
function createInMemoryBaselineDb(options = {}) {
  const schemaMissing = options.schemaMissing === true;
  const sqlLog = [];
  const state = {
    projects: new Map([
      [
        PROJECT_ID,
        {
          id: PROJECT_ID,
          project_key: "unity-mvp",
          name: "Unity MVP",
          repo_root: "D:/repo",
          unity_project_path: "D:/repo/unity",
          unity_editor_version: "2022.3.20f1",
          default_review_gate_mode: "per_task"
        }
      ]
    ]),
    features: new Map([
      [
        FEATURE_RECORD_ID,
        {
          id: FEATURE_RECORD_ID,
          project_id: PROJECT_ID,
          feature_id: "combat-loop",
          title: "Combat Loop",
          review_gate_mode: "per_task",
          git_branch: "feature/combat-loop",
          status: "active",
          active_spec_revision_id: REV1_ID,
          created_at: "2026-11-24T00:00:00.000Z",
          updated_at: "2026-11-24T00:00:00.000Z"
        }
      ]
    ]),
    specRevisions: new Map([
      [
        REV1_ID,
        {
          id: REV1_ID,
          project_id: PROJECT_ID,
          feature_record_id: FEATURE_RECORD_ID,
          spec_revision: "rev-0001",
          snapshot_hash: SNAP1,
          gdd_sha256: SNAP1,
          tech_spec_sha256: SNAP1,
          asset_manifest_sha256: SNAP1,
          tasks_json_sha256: SNAP1,
          gdd_metadata_json: {},
          tech_spec_metadata_json: {},
          asset_manifest_json: {},
          tasks_json: {},
          created_by: "human-owner",
          created_at: "2026-11-24T00:00:00.000Z"
        }
      ],
      [
        REV2_ID,
        {
          id: REV2_ID,
          project_id: PROJECT_ID,
          feature_record_id: FEATURE_RECORD_ID,
          spec_revision: "rev-0002",
          snapshot_hash: SNAP2,
          gdd_sha256: SNAP2,
          tech_spec_sha256: SNAP2,
          asset_manifest_sha256: SNAP2,
          tasks_json_sha256: SNAP2,
          gdd_metadata_json: {},
          tech_spec_metadata_json: {},
          asset_manifest_json: {},
          tasks_json: {},
          created_by: "human-owner",
          created_at: "2026-11-24T00:01:00.000Z"
        }
      ],
      [
        REV3_ID,
        {
          id: REV3_ID,
          project_id: PROJECT_ID,
          feature_record_id: FEATURE_RECORD_ID,
          spec_revision: "rev-0003",
          snapshot_hash: SNAP3,
          gdd_sha256: SNAP3,
          tech_spec_sha256: SNAP3,
          asset_manifest_sha256: SNAP3,
          tasks_json_sha256: SNAP3,
          gdd_metadata_json: {},
          tech_spec_metadata_json: {},
          asset_manifest_json: {},
          tasks_json: {},
          created_by: "human-owner",
          created_at: "2026-11-24T00:02:00.000Z"
        }
      ]
    ]),
    specApprovals: [
      { id: "appr-1", spec_revision_id: REV1_ID, decision: "approved" },
      { id: "appr-2", spec_revision_id: REV2_ID, decision: "approved" },
      { id: "appr-3", spec_revision_id: REV3_ID, decision: "approved" }
    ],
    baselines: [],
    auditEvents: []
  };

  function throwMissingSchema() {
    const err = new Error('relation "spec_revision_source_baselines" does not exist');
    err.code = "42P01";
    throw err;
  }

  async function executeQuery(sql, params = []) {
    const compact = sql.replace(/\s+/g, " ").trim();
    sqlLog.push({ sql: compact, params });

    if (compact.startsWith("SET LOCAL lock_timeout")) {
      return { rows: [], rowCount: 0 };
    }

    if (schemaMissing && compact.includes("spec_revision_source_baselines")) {
      throwMissingSchema();
    }

    // Read-only diagnostic query: listActiveRevisionsMissingSourceBaseline
    if (
      compact.includes("FROM features f") &&
      compact.includes("LEFT JOIN spec_revision_source_baselines sb")
    ) {
      const projectFilter = params[0];
      const rows = [];
      for (const f of state.features.values()) {
        if (f.active_spec_revision_id === null) continue;
        if (projectFilter !== undefined && f.project_id !== projectFilter) continue;
        const hasBaseline = state.baselines.some(
          (b) => b.spec_revision_id === f.active_spec_revision_id
        );
        if (hasBaseline) continue;
        const proj = state.projects.get(f.project_id);
        const rev = state.specRevisions.get(f.active_spec_revision_id);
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

    // features queries
    if (compact.includes("FROM features WHERE id = $1")) {
      const row = state.features.get(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (compact.includes("FROM features WHERE project_id = $1 AND feature_id = $2")) {
      const row = [...state.features.values()].find(
        (f) => f.project_id === params[0] && f.feature_id === params[1]
      );
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    // spec_revisions queries
    if (compact.includes("FROM spec_revisions WHERE id = $1")) {
      const row = state.specRevisions.get(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (compact.includes("FROM spec_revisions WHERE feature_record_id = $1 AND spec_revision = $2")) {
      const row = [...state.specRevisions.values()].find(
        (r) => r.feature_record_id === params[0] && r.spec_revision === params[1]
      );
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    // spec_approvals queries
    if (compact.includes("FROM spec_approvals WHERE spec_revision_id = $1")) {
      const rows = state.specApprovals
        .filter((a) => a.spec_revision_id === params[0])
        .sort((a, b) => a.id.localeCompare(b.id));
      return { rows, rowCount: rows.length };
    }

    // spec_revision_source_baselines SELECT
    if (compact.startsWith("SELECT") && compact.includes("FROM spec_revision_source_baselines")) {
      if (compact.includes("WHERE spec_revision_id = $1")) {
        const rows = state.baselines.filter((b) => b.spec_revision_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (compact.includes("WHERE id = $1")) {
        const rows = state.baselines.filter((b) => b.id === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (compact.includes("WHERE idempotency_key = $1")) {
        const rows = state.baselines.filter((b) => b.idempotency_key === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (compact.includes("WHERE feature_record_id = $1 AND spec_revision_id <> $2")) {
        const rows = state.baselines.filter(
          (b) => b.feature_record_id === params[0] && b.spec_revision_id !== params[1]
        );
        return { rows, rowCount: rows.length };
      }
    }

    // spec_revision_source_baselines INSERT (enforces UNIQUE(spec_revision_id) & UNIQUE(idempotency_key))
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

      if (state.baselines.some((b) => b.spec_revision_id === spec_revision_id)) {
        const err = new Error("duplicate key value violates unique constraint uq_spec_revision_source_baselines_rev");
        err.code = "23505";
        throw err;
      }
      if (state.baselines.some((b) => b.idempotency_key === idempotency_key)) {
        const err = new Error("duplicate key value violates unique constraint uq_spec_revision_source_baselines_idem");
        err.code = "23505";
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
      state.baselines.push(row);
      return { rows: [row], rowCount: 1 };
    }

    // FORBID UPDATE / DELETE on spec_revision_source_baselines
    if (
      (compact.startsWith("UPDATE spec_revision_source_baselines") ||
        compact.startsWith("DELETE FROM spec_revision_source_baselines"))
    ) {
      throw new Error("A2 VIOLATION: spec_revision_source_baselines is strictly immutable!");
    }

    // audit_events SELECT
    if (compact.startsWith("SELECT") && compact.includes("FROM audit_events")) {
      if (compact.includes("event_type IN ($1, $2, $3)") && compact.includes("idempotency_key")) {
        const allowedTypes = new Set([params[0], params[1], params[2]]);
        const key = params[3];
        const rows = state.auditEvents.filter(
          (e) =>
            allowedTypes.has(e.event_type) &&
            String(e.payload_json?.idempotency_key ?? "") === key
        );
        return { rows, rowCount: rows.length };
      }
      const rows = state.auditEvents.filter(
        (e) => e.spec_revision_id === params[0] && e.event_type === params[1]
      );
      return { rows, rowCount: rows.length };
    }

    // audit_events INSERT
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
      state.auditEvents.push(row);
      return { rows: [row], rowCount: 1 };
    }

    throw new Error(`Unhandled SQL in test double: ${compact}`);
  }

  const db = {
    query: executeQuery,
    async withTransaction(fn) {
      // Transactional snapshot rollback on throw
      const baselinesSnap = structuredClone(state.baselines);
      const auditsSnap = structuredClone(state.auditEvents);
      try {
        return await fn({ query: executeQuery });
      } catch (err) {
        state.baselines = baselinesSnap;
        state.auditEvents = auditsSnap;
        throw err;
      }
    }
  };

  return { db, state, sqlLog };
}

function createDisposableGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "gf-p4t05-git-"));
  const run = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();

  run(["init", "-b", "main"]);
  run(["config", "user.name", "Factory Test"]);
  run(["config", "user.email", "factory-test@example.com"]);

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

test("P4-T05 Stage 1: missing migration 0009 table (42P01) fails closed as WF_BASELINE_SCHEMA_UNAVAILABLE with zero substitute persistence", async () => {
  const { db } = createInMemoryBaselineDb({ schemaMissing: true });
  const repo = new SourceBaselineRepository(db);

  await assert.rejects(
    () => repo.getVerifiedSourceBaselineByRevision(REV1_ID),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE"
  );

  await assert.rejects(
    () => repo.listActiveRevisionsMissingSourceBaseline(PROJECT_ID),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE"
  );

  await assert.rejects(
    () =>
      repo.recordVerifiedSourceBaseline({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_RECORD_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        featureBranch: "feature/combat-loop",
        baselineCommitSha: SHA_C0,
        baselineTreeSha: TREE_C0,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-missing-schema-1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE"
  );
});

test("P4-T05 Scenarios #75-#80 & #84: universal UNVERIFIED_BASELINE (rev-0001 & legacy Phase 3), audit-only rejection preserves UNIQUE(spec_revision_id), corrected C2 succeeds, and re-submitting rejected C1 fails closed", async () => {
  const { db, state } = createInMemoryBaselineDb();
  const repos = createFactoryRepositories(db);
  const service = new SourceBaselineVerificationService({
    projects: repos.projects,
    specRevisions: repos.specRevisions,
    sourceBaselines: repos.sourceBaselines
  });

  // Scenario #75 & #84: rev-0001 (and legacy Phase 3 active feature) fails closed as UNVERIFIED_BASELINE
  const diagBefore = await service.diagnoseRevisionBaseline({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    headIdentity: { commitSha: SHA_C0, treeSha: TREE_C0 }
  });
  assert.equal(diagBefore.verification.verdict, "UNVERIFIED_BASELINE");
  assert.equal(diagBefore.verification.allowed, false);
  assert.equal(diagBefore.verification.errorCode, "WF_BASELINE_UNVERIFIED");
  assert.equal(isExecutableSourceBaselineVerdict(diagBefore.verification.verdict), false);
  assert.equal(diagBefore.missingActiveRevisions.length, 1);
  assert.equal(diagBefore.missingActiveRevisions[0].specRevision, "rev-0001");
  // Strictly read-only: zero backfill rows created!
  assert.equal(state.baselines.length, 0);
  assert.equal(state.auditEvents.length, 0);

  // AI actor rejection on baseline verification
  await assert.rejects(
    () =>
      service.verifyBaselineProposal({
        projectId: PROJECT_ID,
        featureId: "combat-loop",
        specRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        decision: "verify",
        baselineCommitSha: SHA_C0,
        baselineTreeSha: TREE_C0,
        verificationMethod: "verified_clean_base",
        actor: "codex",
        idempotencyKey: "idem-ai-blocked"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
  );

  // Scenario #77: Human rejects proposed baseline C1 -> audit-only, NEVER consumes UNIQUE(spec_revision_id)
  const rej1 = await service.verifyBaselineProposal({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    expectedSnapshotHash: SNAP1,
    decision: "reject",
    baselineCommitSha: SHA_C1,
    baselineTreeSha: TREE_C1,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    reason: "C1 contains unintended debug script",
    idempotencyKey: "idem-rej-c1"
  });
  assert.equal(rej1.decision, "reject");
  assert.equal(rej1.idempotentReplay, false);
  assert.equal(state.baselines.length, 0); // UNIQUE(spec_revision_id) NOT consumed!
  assert.equal(state.auditEvents.length, 1);
  assert.equal(state.auditEvents[0].event_type, SOURCE_BASELINE_AUDIT_EVENT_TYPES.REJECTED);

  // Scenario #79: Exact duplicate replay of rejection returns idempotentReplay: true
  const rejReplay = await service.verifyBaselineProposal({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    expectedSnapshotHash: SNAP1,
    decision: "reject",
    baselineCommitSha: SHA_C1,
    baselineTreeSha: TREE_C1,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    reason: "C1 contains unintended debug script",
    idempotencyKey: "idem-rej-c1"
  });
  assert.equal(rejReplay.idempotentReplay, true);
  assert.equal(state.auditEvents.length, 1);

  // Scenario #79: Conflicting reuse of same idempotency key fails closed
  await assert.rejects(
    () =>
      service.verifyBaselineProposal({
        projectId: PROJECT_ID,
        featureId: "combat-loop",
        specRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        decision: "verify",
        baselineCommitSha: SHA_C2,
        baselineTreeSha: TREE_C2,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-rej-c1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // Scenario #78: Re-submitting previously rejected (C1, TREE_C1) for verification fails closed
  await assert.rejects(
    () =>
      service.verifyBaselineProposal({
        projectId: PROJECT_ID,
        featureId: "combat-loop",
        specRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        decision: "verify",
        baselineCommitSha: SHA_C1,
        baselineTreeSha: TREE_C1,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-resubmit-rejected-c1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_PROPOSAL_ALREADY_REJECTED"
  );

  // Scenario #76 & #78: Submitting corrected C2 succeeds cleanly!
  const verified = await service.verifyBaselineProposal({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    expectedSnapshotHash: SNAP1,
    decision: "verify",
    baselineCommitSha: SHA_C2,
    baselineTreeSha: TREE_C2,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: "idem-verify-c2"
  });
  assert.equal(verified.decision, "verify");
  assert.equal(verified.idempotentReplay, false);
  assert.equal(state.baselines.length, 1);

  // Scenario #51: Exact duplicate verify replay succeeds idempotently
  const verifyReplay = await service.verifyBaselineProposal({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    expectedSnapshotHash: SNAP1,
    decision: "verify",
    baselineCommitSha: SHA_C2,
    baselineTreeSha: TREE_C2,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: "idem-verify-c2"
  });
  assert.equal(verifyReplay.idempotentReplay, true);
  assert.equal(state.baselines.length, 1);

  // Scenario #52: Conflicting idempotency key on verify fails closed
  await assert.rejects(
    () =>
      service.verifyBaselineProposal({
        projectId: PROJECT_ID,
        featureId: "combat-loop",
        specRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        decision: "verify",
        baselineCommitSha: SHA_C3,
        baselineTreeSha: TREE_C3,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-verify-c2"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // Scenario #80: Attempting a second verified baseline on same revision fails WF_BASELINE_ALREADY_VERIFIED
  await assert.rejects(
    () =>
      service.verifyBaselineProposal({
        projectId: PROJECT_ID,
        featureId: "combat-loop",
        specRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        decision: "verify",
        baselineCommitSha: SHA_C3,
        baselineTreeSha: TREE_C3,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: "idem-verify-second-rev1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_ALREADY_VERIFIED"
  );

  // Active revision now passes as VERIFIED_CLEAN_BASELINE and disappears from missing list
  const diagAfter = await service.diagnoseRevisionBaseline({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    headIdentity: { commitSha: SHA_C2, treeSha: TREE_C2 }
  });
  assert.equal(diagAfter.verification.verdict, "VERIFIED_CLEAN_BASELINE");
  assert.equal(diagAfter.verification.allowed, true);
  assert.equal(diagAfter.missingActiveRevisions.length, 0);
});

test("P4-T05 Scenarios #91-#96 & #82: Decoupled Emergency Quarantine uses strict T2->T3->T4a->T4b(S)->T9 lock order (zero T5/T7 locks), preserves immutable A2 row, survives Operation B cancellation failure, and allows rev-0002 recovery", async () => {
  const { db, state, sqlLog } = createInMemoryBaselineDb();
  const repos = createFactoryRepositories(db);
  let asyncCancelCalled = false;

  const service = new SourceBaselineVerificationService({
    projects: repos.projects,
    specRevisions: repos.specRevisions,
    sourceBaselines: repos.sourceBaselines,
    async onAsyncQuarantineCancellation() {
      asyncCancelCalled = true;
      // Scenario #94: simulate Operation B cancellation failure AFTER Operation A committed
      throw new Error("Simulated worker process cancellation IPC timeout");
    }
  });

  // First verify rev-0001
  const verified = await service.verifyBaselineProposal({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    expectedSnapshotHash: SNAP1,
    decision: "verify",
    baselineCommitSha: SHA_C0,
    baselineTreeSha: TREE_C0,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: "idem-q-verify-1"
  });
  const baselineId = verified.baseline.id;

  // Clear SQL log so we assert the EXACT lock sequence of Emergency Quarantine Operation A
  sqlLog.length = 0;

  // Scenario #91 & #94: Emergency quarantine executes synchronously with zero T5/T7 locks
  const quarantined = await service.quarantineBaseline({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    baselineId,
    actor: "human-owner",
    reason: "Discovered hidden secret asset in C0",
    idempotencyKey: "idem-quarantine-1"
  });

  assert.equal(quarantined.idempotentReplay, false);
  assert.equal(quarantined.alreadyQuarantined, false);
  assert.equal(asyncCancelCalled, true);
  // Operation B failure captured without rolling back or failing Operation A!
  assert.equal(quarantined.cancellationStatus, "failed");
  assert.match(quarantined.cancellationError ?? "", /IPC timeout/);

  // Verify strict canonical lock order T2 -> T3 -> T4a(S) -> T4b(S) -> T9(I) and ZERO T5/T7 locks
  const txQueries = sqlLog.map((q) => q.sql);
  const idxT2 = txQueries.findIndex((s) => s.includes("FROM features WHERE id = $1 FOR UPDATE"));
  const idxT3 = txQueries.findIndex((s) => s.includes("FROM spec_revisions WHERE id = $1 FOR UPDATE"));
  const idxT4a = txQueries.findIndex((s) =>
    s.includes("FROM spec_approvals WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE")
  );
  const idxT4b = txQueries.findIndex((s) =>
    s.includes("FROM spec_revision_source_baselines WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE")
  );
  const idxT9 = txQueries.findIndex((s) => s.startsWith("INSERT INTO audit_events"));

  assert.ok(idxT2 >= 0, "Expected T2 features FOR UPDATE");
  assert.ok(idxT3 > idxT2, "Expected T3 spec_revisions FOR UPDATE after T2");
  assert.ok(idxT4a > idxT3, "Expected T4a spec_approvals FOR SHARE after T3");
  assert.ok(idxT4b > idxT4a, "Expected T4b spec_revision_source_baselines FOR SHARE after T4a");
  assert.ok(idxT9 > idxT4b, "Expected T9 audit_events INSERT after T4b");
  assert.equal(
    txQueries.some((s) => s.includes("FROM tasks") || s.includes("FROM resource_leases")),
    false,
    "Emergency quarantine must NEVER lock T5 tasks or T7 resource_leases!"
  );
  assert.equal(
    txQueries.some((s) => s.startsWith("UPDATE spec_revision_source_baselines") || s.startsWith("DELETE FROM spec_revision_source_baselines")),
    false,
    "A2 spec_revision_source_baselines row must remain immutable!"
  );

  // Immutable A2 row is preserved intact, while verification verdict is now INVALIDATED_BASELINE
  assert.equal(state.baselines.length, 1);
  const postQuarantineCheck = await service.verifyActiveRevisionSourceBaseline({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    headIdentity: { commitSha: SHA_C0, treeSha: TREE_C0 }
  });
  assert.equal(postQuarantineCheck.verdict, "INVALIDATED_BASELINE");
  assert.equal(postQuarantineCheck.allowed, false);
  assert.equal(postQuarantineCheck.errorCode, "WF_BASELINE_INVALIDATED");
  assert.equal(postQuarantineCheck.quarantineEventIds.length, 1);

  // Scenario #93: Duplicate quarantine replay is idempotent; conflicting key fails closed
  const qReplay = await service.quarantineBaseline({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    baselineId,
    actor: "human-owner",
    reason: "Discovered hidden secret asset in C0",
    idempotencyKey: "idem-quarantine-1"
  });
  assert.equal(qReplay.idempotentReplay, true);

  await assert.rejects(
    () =>
      service.quarantineBaseline({
        projectId: PROJECT_ID,
        featureId: "combat-loop",
        specRevision: "rev-0001",
        baselineId,
        actor: "human-owner",
        reason: "Different reason with reused key",
        idempotencyKey: "idem-quarantine-1"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // Scenario #95: Switch active revision to rev-0002 -> rev-0001 stays superseded/quarantined,
  // rev-0002 starts UNVERIFIED_BASELINE, and becomes VERIFIED_REMEDIATED_BASELINE after human review
  state.features.get(FEATURE_RECORD_ID).active_spec_revision_id = REV2_ID;

  const staleRev1 = await service.verifyActiveRevisionSourceBaseline({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0001",
    headIdentity: { commitSha: SHA_C0, treeSha: TREE_C0 }
  });
  assert.equal(staleRev1.verdict, "STALE_SUPERSEDED_REVISION");
  assert.equal(staleRev1.allowed, false);

  const rev2Remediated = await service.verifyBaselineProposal({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0002",
    expectedSnapshotHash: SNAP2,
    decision: "verify",
    baselineCommitSha: SHA_C3,
    baselineTreeSha: TREE_C3,
    verificationMethod: "verified_remediation_commit",
    remediationSummary: "Removed leaked secret asset and verified clean Unity tree",
    resolvedInvalidationIds: [quarantined.quarantineEvent.id],
    actor: "human-owner",
    idempotencyKey: "idem-rev2-remediated"
  });
  assert.equal(rev2Remediated.decision, "verify");

  const rev2Check = await service.verifyActiveRevisionSourceBaseline({
    projectId: PROJECT_ID,
    featureId: "combat-loop",
    specRevision: "rev-0002",
    headIdentity: { commitSha: SHA_C3, treeSha: TREE_C3 }
  });
  assert.equal(rev2Check.verdict, "VERIFIED_REMEDIATED_BASELINE");
  assert.equal(rev2Check.allowed, true);
});

test("P4-T05 Scenarios #42-#50 & Section 8.2 Effective Source Lineage on real disposable Git repo: C0 -> C1 [rejected] -> C2 [contaminated] -> C3 [T01 rework] -> C4 [T02 re-exec] + out-of-band commit + per_task vs milestone_only", async () => {
  const repo = createDisposableGitRepo();
  try {
    const git = new ChildProcessGitRunner();
    const gitInspector = createGitSourceBaselineInspector(git, repo.dir);

    // Build real linear Git history: C0 -> C1 -> C2 -> C3 -> C4
    const c0 = repo.commitFile("Assets/Base.cs", "class Base {}", "C0 verified base");
    const c1 = repo.commitFile("Assets/T01.cs", "class T01 { int bad = 1; }", "C1 T01 attempt 1 (will be rejected)");
    const c2 = repo.commitFile("Assets/T02.cs", "class T02 { int x = 1; }", "C2 T02 attempt 1 (contaminated by C1)");
    const c3 = repo.commitFile("Assets/T01.cs", "class T01 { int fixedVal = 2; }", "C3 T01 attempt 2 (rework fix)");
    const c4 = repo.commitFile("Assets/T02.cs", "class T02 { int x = 2; }", "C4 T02 attempt 2 (clean re-exec)");

    // 1. Raw Git ancestry discovery (`findGitAncestryDescendants`) finds C2, C3, C4 as descendants of C1
    const descendants = await findGitAncestryDescendants({
      gitInspector,
      targetCommitSha: c1.commitSha,
      candidates: [
        { taskId: "t01", taskKey: "T01", attemptId: "a1", commitSha: c1.commitSha },
        { taskId: "t02", taskKey: "T02", attemptId: "a2", commitSha: c2.commitSha },
        { taskId: "t01", taskKey: "T01", attemptId: "a3", commitSha: c3.commitSha },
        { taskId: "t02", taskKey: "T02", attemptId: "a4", commitSha: c4.commitSha }
      ]
    });
    assert.deepEqual(
      descendants.map((d) => d.attemptId),
      ["a2", "a3", "a4"]
    );

    const featurePerTask = {
      id: FEATURE_RECORD_ID,
      projectId: PROJECT_ID,
      featureId: "combat-loop",
      gitBranch: "main",
      activeSpecRevisionId: REV1_ID,
      reviewGateMode: "per_task"
    };
    const revision1 = {
      id: REV1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_RECORD_ID,
      specRevision: "rev-0001",
      snapshotHash: SNAP1
    };
    const verifiedBaseline = {
      id: "base-001",
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_RECORD_ID,
      specRevisionId: REV1_ID,
      specRevision: "rev-0001",
      snapshotHash: SNAP1,
      featureBranch: "main",
      baselineCommitSha: c0.commitSha,
      baselineTreeSha: c0.treeSha,
      verificationMethod: "verified_clean_base",
      remediationSummary: null,
      resolvedInvalidationIds: [],
      actor: "human-owner",
      idempotencyKey: "idem-base-c0",
      verifiedAt: "2026-11-24T00:00:00.000Z"
    };

    // Scenario #42: Unverified revision sitting on contaminated commit C2 fails as CONTAMINATED_BASELINE
    const contaminatedCheck = await evaluateActiveRevisionSourceBaseline({
      feature: featurePerTask,
      revision: revision1,
      baseline: null,
      quarantineEvents: [],
      headIdentity: c2,
      gitInspector,
      contaminatedCommitShas: [c1.commitSha]
    });
    assert.equal(contaminatedCheck.verdict, "CONTAMINATED_BASELINE");
    assert.equal(contaminatedCheck.allowed, false);
    assert.deepEqual(contaminatedCheck.contaminatedAncestorShas, [c1.commitSha]);

    // Scenario #46: Tree mismatch fails closed as SOURCE_IDENTITY_MISMATCH
    const treeMismatch = await evaluateActiveRevisionSourceBaseline({
      feature: featurePerTask,
      revision: revision1,
      baseline: { ...verifiedBaseline, baselineTreeSha: "f".repeat(40) },
      quarantineEvents: [],
      headIdentity: c0,
      gitInspector
    });
    assert.equal(treeMismatch.verdict, "SOURCE_IDENTITY_MISMATCH");
    assert.equal(treeMismatch.allowed, false);

    // Scenario #47: Out-of-band commit after verified baseline fails closed as SOURCE_IDENTITY_MISMATCH
    const outOfBandCheck = await evaluateActiveRevisionSourceBaseline({
      feature: featurePerTask,
      revision: revision1,
      baseline: verifiedBaseline,
      quarantineEvents: [],
      headIdentity: c2,
      gitInspector,
      authorizedPostBaselineCommitShas: [c1.commitSha] // c2 is unaccounted!
    });
    assert.equal(outOfBandCheck.verdict, "SOURCE_IDENTITY_MISMATCH");
    assert.equal(outOfBandCheck.allowed, false);
    assert.deepEqual(outOfBandCheck.unaccountedCommitShas, [c2.commitSha]);

    // Base task/attempt snapshots for Section 8.2 lineage tests
    const attempts = [
      {
        id: "a1",
        taskId: "t01",
        specRevisionId: REV1_ID,
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Human Review",
        commitSha: c1.commitSha,
        staticCheckStatus: "pass",
        rejectedByHuman: true
      },
      {
        id: "a2",
        taskId: "t02",
        specRevisionId: REV1_ID,
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Ready",
        commitSha: c2.commitSha,
        staticCheckStatus: "pass",
        invalidatedByUpstreamRework: true
      },
      {
        id: "a3",
        taskId: "t01",
        specRevisionId: REV1_ID,
        attemptNumber: 2,
        attemptKind: "rework",
        state: "Human Review",
        commitSha: c3.commitSha,
        staticCheckStatus: "pass"
      },
      {
        id: "a4",
        taskId: "t02",
        specRevisionId: REV1_ID,
        attemptNumber: 2,
        attemptKind: "initial",
        state: "Human Review",
        commitSha: c4.commitSha,
        staticCheckStatus: "pass"
      }
    ];

    // 2. Scoped self-remediation exception: T01's OWN rework attempt a3 (at C3) is ALLOWED despite C1 in ancestry
    const t01SelfRework = await evaluateEffectiveSourceLineage({
      feature: featurePerTask,
      revision: revision1,
      baseline: verifiedBaseline,
      quarantineEvents: [],
      target: {
        taskId: "t01",
        taskKey: "T01",
        attemptId: "a3",
        attemptNumber: 2,
        attemptKind: "rework",
        specRevisionId: REV1_ID,
        commitSha: c3.commitSha
      },
      tasks: [
        {
          id: "t01",
          taskKey: "T01",
          specRevisionId: REV1_ID,
          currentState: "Human Review",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        },
        {
          id: "t02",
          taskKey: "T02",
          specRevisionId: REV1_ID,
          currentState: "Ready",
          staticCheckStatus: null,
          isMilestone: false,
          isEndOfFeature: false
        }
      ],
      attempts: attempts.slice(0, 3),
      directUpstreamTaskIds: [],
      gitInspector
    });
    // Wait: a2 (t02) is invalidated and sits between C1 and C3 -> t02 hasn't been remediated yet!
    // Check that when only C1 is in T01's rework ancestry (without unrelated unremediated t02), self-remediation passes!
    assert.equal(t01SelfRework.valid, false);
    assert.equal(t01SelfRework.reasonCode, "UNREMEDIATED_CONTAMINATED_ANCESTOR");

    const t01CleanSelfRework = await evaluateEffectiveSourceLineage({
      feature: featurePerTask,
      revision: revision1,
      baseline: verifiedBaseline,
      quarantineEvents: [],
      target: {
        taskId: "t01",
        taskKey: "T01",
        attemptId: "a3",
        attemptNumber: 2,
        attemptKind: "rework",
        specRevisionId: REV1_ID,
        commitSha: c3.commitSha
      },
      tasks: [
        {
          id: "t01",
          taskKey: "T01",
          specRevisionId: REV1_ID,
          currentState: "Human Review",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        }
      ],
      attempts: [
        attempts[0],
        // Treat C2 as non-contaminated commit so only T01's own rejected C1 is contaminated
        { ...attempts[1], invalidatedByUpstreamRework: false },
        attempts[2]
      ],
      directUpstreamTaskIds: [],
      gitInspector
    });
    assert.equal(t01CleanSelfRework.valid, true);
    assert.deepEqual(t01CleanSelfRework.remediatedAncestorAttemptIds, ["a1"]);

    // 3. Under per_task: while T01 rework (C3) is still in Human Review (NOT Completed), T02 (C4) MUST FAIL!
    const t02BlockedUnderPerTask = await evaluateEffectiveSourceLineage({
      feature: featurePerTask,
      revision: revision1,
      baseline: verifiedBaseline,
      quarantineEvents: [],
      target: {
        taskId: "t02",
        taskKey: "T02",
        attemptId: "a4",
        attemptNumber: 2,
        attemptKind: "initial",
        specRevisionId: REV1_ID,
        commitSha: c4.commitSha
      },
      tasks: [
        {
          id: "t01",
          taskKey: "T01",
          specRevisionId: REV1_ID,
          currentState: "Human Review", // NOT Completed yet!
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        },
        {
          id: "t02",
          taskKey: "T02",
          specRevisionId: REV1_ID,
          currentState: "Human Review",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        }
      ],
      attempts,
      directUpstreamTaskIds: ["t01"],
      gitInspector
    });
    assert.equal(t02BlockedUnderPerTask.valid, false);
    assert.equal(t02BlockedUnderPerTask.reasonCode, "UPSTREAM_DEPENDENCY_UNSATISFIED");

    // 4. Under milestone_only (non-milestone T01 in Human Review + staticCheckStatus=pass): T02 (C4) IS VALID!
    const t02ValidUnderMilestoneOnly = await evaluateEffectiveSourceLineage({
      feature: { ...featurePerTask, reviewGateMode: "milestone_only" },
      revision: revision1,
      baseline: verifiedBaseline,
      quarantineEvents: [],
      target: {
        taskId: "t02",
        taskKey: "T02",
        attemptId: "a4",
        attemptNumber: 2,
        attemptKind: "rework",
        specRevisionId: REV1_ID,
        commitSha: c4.commitSha
      },
      tasks: [
        {
          id: "t01",
          taskKey: "T01",
          specRevisionId: REV1_ID,
          currentState: "Human Review",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        },
        {
          id: "t02",
          taskKey: "T02",
          specRevisionId: REV1_ID,
          currentState: "Human Review",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        }
      ],
      attempts,
      directUpstreamTaskIds: ["t01"],
      gitInspector
    });
    assert.equal(t02ValidUnderMilestoneOnly.valid, true);
    assert.deepEqual(t02ValidUnderMilestoneOnly.remediatedAncestorAttemptIds.sort(), ["a1", "a2"]);

    // 5. Under per_task AFTER T01 is Completed: T02 re-exec (C4) IS VALID!
    const t02ValidUnderPerTaskAfterApproval = await isSourceLineageCurrentlyValid({
      feature: featurePerTask,
      revision: revision1,
      baseline: verifiedBaseline,
      quarantineEvents: [],
      target: {
        taskId: "t02",
        taskKey: "T02",
        attemptId: "a4",
        attemptNumber: 2,
        attemptKind: "rework",
        specRevisionId: REV1_ID,
        commitSha: c4.commitSha
      },
      tasks: [
        {
          id: "t01",
          taskKey: "T01",
          specRevisionId: REV1_ID,
          currentState: "Completed",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        },
        {
          id: "t02",
          taskKey: "T02",
          specRevisionId: REV1_ID,
          currentState: "Human Review",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        }
      ],
      attempts,
      directUpstreamTaskIds: ["t01"],
      gitInspector
    });
    assert.equal(t02ValidUnderPerTaskAfterApproval, true);

    // 6. Scenario #49: Old rejected C1 (a1) and invalidated C2 (a2) remain PERMANENTLY INVALID even after C3 & C4!
    for (const oldAttempt of [
      { id: "a1", taskId: "t01", taskKey: "T01", commitSha: c1.commitSha },
      { id: "a2", taskId: "t02", taskKey: "T02", commitSha: c2.commitSha }
    ]) {
      const res = await evaluateEffectiveSourceLineage({
        feature: featurePerTask,
        revision: revision1,
        baseline: verifiedBaseline,
        quarantineEvents: [],
        target: {
          taskId: oldAttempt.taskId,
          taskKey: oldAttempt.taskKey,
          attemptId: oldAttempt.id,
          attemptNumber: 1,
          attemptKind: "initial",
          specRevisionId: REV1_ID,
          commitSha: oldAttempt.commitSha
        },
        tasks: [
          {
            id: "t01",
            taskKey: "T01",
            specRevisionId: REV1_ID,
            currentState: "Completed",
            staticCheckStatus: "pass",
            isMilestone: false,
            isEndOfFeature: false
          },
          {
            id: "t02",
            taskKey: "T02",
            specRevisionId: REV1_ID,
            currentState: "Completed",
            staticCheckStatus: "pass",
            isMilestone: false,
            isEndOfFeature: false
          }
        ],
        attempts,
        directUpstreamTaskIds: [],
        gitInspector
      });
      assert.equal(res.valid, false);
      assert.equal(res.reasonCode, "ATTEMPT_PERMANENTLY_INVALIDATED");
    }

    // 7. Out-of-band commit in baseline..target fails lineage closed as SOURCE_IDENTITY_MISMATCH
    const c5Unaccounted = repo.commitFile("Assets/OutOfBand.cs", "class Sneaky {}", "C5 out-of-band manual commit");
    const c6AfterSneaky = repo.commitFile("Assets/T03.cs", "class T03 {}", "C6 task after out-of-band commit");
    const outOfBandLineage = await evaluateEffectiveSourceLineage({
      feature: featurePerTask,
      revision: revision1,
      baseline: verifiedBaseline,
      quarantineEvents: [],
      target: {
        taskId: "t03",
        taskKey: "T03",
        attemptId: "a6",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: REV1_ID,
        commitSha: c6AfterSneaky.commitSha
      },
      tasks: [
        {
          id: "t01",
          taskKey: "T01",
          specRevisionId: REV1_ID,
          currentState: "Completed",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        },
        {
          id: "t02",
          taskKey: "T02",
          specRevisionId: REV1_ID,
          currentState: "Completed",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        },
        {
          id: "t03",
          taskKey: "T03",
          specRevisionId: REV1_ID,
          currentState: "Human Review",
          staticCheckStatus: "pass",
          isMilestone: false,
          isEndOfFeature: false
        }
      ],
      attempts: [
        ...attempts,
        {
          id: "a6",
          taskId: "t03",
          specRevisionId: REV1_ID,
          attemptNumber: 1,
          attemptKind: "initial",
          state: "Human Review",
          commitSha: c6AfterSneaky.commitSha,
          staticCheckStatus: "pass"
        }
      ], // Does NOT contain c5Unaccounted!
      directUpstreamTaskIds: ["t01"],
      gitInspector
    });
    assert.equal(outOfBandLineage.valid, false);
    assert.equal(outOfBandLineage.reasonCode, "SOURCE_IDENTITY_MISMATCH");
    assert.deepEqual(outOfBandLineage.unaccountedCommitShas, [c5Unaccounted.commitSha]);
  } finally {
    repo.cleanup();
  }
});
