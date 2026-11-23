import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ArtifactsReleaseRepository,
  CANONICAL_LOCK_TIERS,
  DagScheduler,
  DEFAULT_DB_LOCK_TIMEOUT_MS,
  FixedWorktreeManager,
  MAX_DB_LOCK_RETRIES,
  PostgresDatabase,
  RepositoryError,
  SpecRevisionGovernanceService,
  TaskPersistenceRepository,
  WorkflowEngine,
  WorkflowError,
  computeSpecArtifactDigests,
  executeWithBoundedDbLockRetry,
  isRetryableDbLockError,
  runEmergencyBaselineQuarantineTransaction
} from "../dist/index.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FEATURE_ID = "22222222-2222-4222-8222-222222222222";
const REV1_ID = "33333333-3333-4333-8333-333333333331";
const REV2_ID = "33333333-3333-4333-8333-333333333332";
const TASK1_ID = "44444444-4444-4444-8444-444444444441";
const RUN1_ID = "55555555-5555-4555-8555-555555555551";
const ATTEMPT1_ID = "66666666-6666-4666-8666-666666666661";
const LEASE1_ID = "77777777-7777-4777-8777-777777777771";
const BUILD1_ID = "88888888-8888-4888-8888-888888888881";
const ART1_ID = "99999999-9999-4999-8999-999999999991";
const SIGNED_ART_ID = "99999999-9999-4999-8999-999999999992";
const REL_APPR_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const COMMIT_SHA = "a".repeat(40);
const ART_SHA256 = "b".repeat(64);
const SIGNED_SHA256 = "c".repeat(64);

/**
 * Classifies a normalized SQL statement (or explicit tier marker) into its canonical
 * Phase 4 lock tier (`T1..T9`, Architecture v1.0 Section 12.1) for strict monotonicity checks.
 */
function classifyLockAcquisitionTier(sql) {
  const s = sql.replace(/\s+/g, " ").trim();
  if (s === "-- T4B_HOOK") return CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES;
  if (/pg_advisory_xact_lock/i.test(s)) return CANONICAL_LOCK_TIERS.T1_GLOBAL_CONCURRENCY_ADVISORY;
  if (/^SELECT .* FROM features\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T2_FEATURES;
  if (/^SELECT .* FROM spec_revisions\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T3_SPEC_REVISIONS;
  if (/^SELECT .* FROM spec_approvals\b.*FOR (UPDATE|SHARE)/i.test(s) || /^INSERT INTO spec_approvals\b/i.test(s)) {
    return CANONICAL_LOCK_TIERS.T4A_SPEC_APPROVALS;
  }
  if (/^SELECT .* FROM tasks\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T5_TASKS;
  if (
    /^SELECT .* FROM (task_runs|task_attempts|review_actions)\b.*FOR (UPDATE|SHARE)/i.test(s) ||
    /^INSERT INTO (task_runs|task_attempts|review_actions)\b/i.test(s)
  ) {
    return CANONICAL_LOCK_TIERS.T6_TASK_EXECUTION_AND_REVIEWS;
  }
  if (/^SELECT .* FROM resource_leases\b.*FOR (UPDATE|SHARE)/i.test(s) || /^INSERT INTO resource_leases\b/i.test(s)) {
    return CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES;
  }
  if (
    /^SELECT .* FROM (build_records|product_artifacts|release_approvals|signing_events|publish_approvals)\b.*FOR (UPDATE|SHARE)/i.test(s) ||
    /^INSERT INTO (build_records|product_artifacts|release_approvals|signing_events|publish_approvals)\b/i.test(s)
  ) {
    return CANONICAL_LOCK_TIERS.T8_BUILDS_ARTIFACTS_RELEASE_SIGNING;
  }
  if (/^INSERT INTO audit_events\b/i.test(s)) return CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS;
  return null;
}

function assertStrictlyNonDecreasingTiers(sqlTrace, label) {
  const tiers = [];
  for (const sql of sqlTrace) {
    const tier = classifyLockAcquisitionTier(sql);
    if (tier !== null) {
      tiers.push({ tier, sql });
    }
  }
  assert.ok(tiers.length > 0, `${label}: expected at least one classified lock/write tier`);
  for (let i = 1; i < tiers.length; i++) {
    assert.ok(
      tiers[i].tier >= tiers[i - 1].tier,
      `${label}: lock-order inversion detected at step ${i}: tier ${tiers[i - 1].tier} (${tiers[i - 1].sql}) -> tier ${tiers[i].tier} (${tiers[i].sql})`
    );
  }
  return tiers.map((t) => t.tier);
}

function makeSpecRevisionFixture(id, specRevision) {
  const featureId = "interactive-market-stall";
  const gddContent = `---\nschema_version: "1.0"\ndoc_type: "gdd"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# GDD`;
  const techSpecContent = `---\nschema_version: "1.0"\ndoc_type: "tech_spec"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# Tech Spec`;
  const assetManifest = { schema_version: "1.0", feature_id: featureId, spec_revision: specRevision, assets: [] };
  const tasksDocument = {
    schema_version: "1.0",
    feature_id: featureId,
    spec_revision: specRevision,
    review_gate_mode: "per_task",
    tasks: [
      {
        id: "TASK_CORE_01",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        depends_on: [],
        scope: ["Assets/Scripts/Core/Market.cs"],
        max_tokens: 8000,
        max_turns: 4,
        compile_retries: 2,
        acceptance: ["Compiles cleanly."],
        milestone: true,
        end_of_feature: true,
        requires_human_review: true
      }
    ]
  };
  const digests = computeSpecArtifactDigests({
    featureId,
    specRevision,
    gddContent,
    techSpecContent,
    assetManifest,
    tasksDocument
  });
  return {
    id,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevision,
    snapshotHash: digests.snapshotHash,
    gddSha256: digests.gddSha256,
    techSpecSha256: digests.techSpecSha256,
    assetManifestSha256: digests.assetManifestSha256,
    tasksJsonSha256: digests.tasksJsonSha256,
    gddMetadata: { schema_version: "1.0", doc_type: "gdd", feature_id: featureId, spec_revision: specRevision, approval_status: "draft" },
    techSpecMetadata: { schema_version: "1.0", doc_type: "tech_spec", feature_id: featureId, spec_revision: specRevision, approval_status: "draft" },
    assetManifest,
    tasksDocument,
    createdBy: "human-owner",
    createdAt: "2026-11-23T10:00:00.000Z"
  };
}

const REV1 = makeSpecRevisionFixture(REV1_ID, "rev-0001");
const REV2 = makeSpecRevisionFixture(REV2_ID, "rev-0002");

// =========================================================================
// 1. Model A Snapshot Consistency (REPEATABLE READ READ ONLY + F03 + 0 writes)
// =========================================================================

test("P4-T02 (A): PostgresDatabase.withReadOnlySnapshotTransaction enforces REPEATABLE READ READ ONLY, SET LOCAL lock_timeout, and ROLLBACK on error", async () => {
  const executedSql = [];
  let releaseCalls = 0;
  let shouldThrow = false;

  const fakeClient = {
    async query(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      executedSql.push(normalized);
      if (shouldThrow && normalized.startsWith("SELECT 1")) {
        throw Object.assign(new Error("cannot execute INSERT in a read-only transaction"), {
          code: "25006"
        });
      }
      return { rows: [{ ok: true }], rowCount: 1 };
    },
    release() {
      releaseCalls++;
    }
  };
  const fakePool = {
    async connect() {
      return fakeClient;
    },
    async query() {
      throw new Error("Unexpected pool.query");
    },
    async end() {}
  };

  const db = new PostgresDatabase(fakePool);
  const res = await db.withReadOnlySnapshotTransaction(async (tx) => {
    const row = await tx.query("SELECT 1");
    return row.rows[0];
  });
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(executedSql, [
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    `SET LOCAL lock_timeout = '${DEFAULT_DB_LOCK_TIMEOUT_MS}ms'`,
    "SELECT 1",
    "COMMIT"
  ]);
  assert.equal(releaseCalls, 1);

  executedSql.length = 0;
  shouldThrow = true;
  await assert.rejects(
    () =>
      db.withReadOnlySnapshotTransaction(async (tx) => {
        await tx.query("SELECT 1");
      }),
    (err) => err instanceof RepositoryError && err.pgCode === "25006"
  );
  assert.deepEqual(executedSql, [
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    `SET LOCAL lock_timeout = '${DEFAULT_DB_LOCK_TIMEOUT_MS}ms'`,
    "SELECT 1",
    "ROLLBACK"
  ]);
});

test("P4-T02 (A): WorkflowEngine.checkFeatureCompletionEligibility executes all 4 Model A reads inside one REPEATABLE READ READ ONLY snapshot without calling write withTransaction", async () => {
  let snapshotOpened = 0;
  const executorsSeen = new Set();

  const snapshotTx = {
    tag: "snapshot-tx",
    async query(sql) {
      if (sql.includes("FROM review_actions")) {
        return { rowCount: 1, rows: [{ task_id: TASK1_ID }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };

  const mockDb = {
    async query() {
      throw new Error("Should not run autocommit queries when snapshot tx is supported");
    },
    async withTransaction() {
      throw new Error("checkFeatureCompletionEligibility must NEVER call write withTransaction");
    },
    async withReadOnlySnapshotTransaction(fn) {
      snapshotOpened++;
      return fn(snapshotTx);
    },
    async close() {}
  };

  const mockRepos = {
    projects: {
      async getFeatureById(_id, ex) {
        executorsSeen.add(ex);
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Interactive Market Stall",
          reviewGateMode: "per_task",
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId: REV1_ID,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    specRevisions: {
      async getApprovedSpecRevision(_id, ex) {
        executorsSeen.add(ex);
        return {
          id: "appr-1",
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          specRevisionId: REV1_ID,
          specRevision: "rev-0001",
          snapshotHash: REV1.snapshotHash,
          decision: "approved",
          actor: "human-owner",
          note: null,
          idempotencyKey: "k1",
          decidedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    tasks: {
      async listTasksBySpecRevision(_id, ex) {
        executorsSeen.add(ex);
        return [
          {
            id: TASK1_ID,
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            taskKey: "TASK_CORE_01",
            title: "Core",
            kind: "code_scene",
            complexity: "core_complex",
            handler: "codex",
            scope: ["Assets/Scripts/Core/Market.cs"],
            acceptance: ["ok"],
            outputs: null,
            maxTokens: 8000,
            maxTurns: 4,
            compileRetries: 2,
            priority: 10,
            isMilestone: true,
            isEndOfFeature: true,
            requiresHumanReview: true,
            currentState: "Completed",
            staticCheckStatus: "pass",
            latestCommitSha: COMMIT_SHA,
            createdAt: "2026-11-23T10:00:00.000Z",
            updatedAt: "2026-11-23T10:00:00.000Z"
          }
        ];
      }
    }
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);
  const res = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: REV1.snapshotHash
  });

  assert.equal(snapshotOpened, 1);
  assert.equal(executorsSeen.size, 1);
  assert.ok(executorsSeen.has(snapshotTx));
  assert.equal(res.eligibleForCompletion, true);
  assert.equal(res.specApproved, true);
  assert.deepEqual(res.blockingReasons, []);
});

// =========================================================================
// 2. approveSpecRevision Canonical Lock Order & Atomic Rollback on T7 Conflict
// =========================================================================

test("P4-T02 (C): approveSpecRevision follows strict T2(U) -> T3(U) -> T4a(S+I) -> T5(U) -> T6(U) -> T7(S) -> T9(I) and rolls back uncommitted T4a INSERT on T7 holding lease conflict", async () => {
  const sqlTrace = [];
  let committedApprovals = [];
  let holdingPriorLeases = [
    { id: LEASE1_ID, slot_id: "slot-1", task_id: TASK1_ID, status: "active" }
  ];

  const makeMockDb = () => ({
    async query() {
      throw new Error("Unexpected non-tx query");
    },
    async withTransaction(fn) {
      const stagedApprovals = [...committedApprovals];
      const tx = {
        async query(sql) {
          const s = sql.replace(/\s+/g, " ").trim();
          sqlTrace.push(s);
          if (s.startsWith("SELECT id FROM features WHERE project_id = $1")) {
            return { rowCount: 1, rows: [{ id: FEATURE_ID }] };
          }
          if (s.startsWith("SELECT id FROM spec_revisions WHERE feature_record_id = $1")) {
            return { rowCount: 1, rows: [{ id: REV2_ID }] };
          }
          if (s.startsWith("SELECT id FROM spec_approvals WHERE spec_revision_id = $1")) {
            return { rowCount: 0, rows: [] };
          }
          if (s.startsWith("SELECT id, spec_revision_id, spec_revision, snapshot_hash, decision, actor, note FROM spec_approvals")) {
            return { rowCount: 0, rows: [] };
          }
          if (s.startsWith("SELECT id, task_key, spec_revision_id, current_state FROM tasks")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: TASK1_ID,
                  task_key: "TASK_CORE_01",
                  spec_revision_id: REV1_ID,
                  current_state: "Ready"
                }
              ]
            };
          }
          if (s.startsWith("SELECT id FROM task_runs WHERE task_id = ANY")) {
            return { rowCount: 1, rows: [{ id: RUN1_ID }] };
          }
          if (s.startsWith("SELECT id FROM task_attempts WHERE task_id = ANY")) {
            return { rowCount: 1, rows: [{ id: ATTEMPT1_ID }] };
          }
          if (s.startsWith("SELECT id, slot_id, task_id, status FROM resource_leases")) {
            return { rowCount: holdingPriorLeases.length, rows: holdingPriorLeases };
          }
          return { rowCount: 1, rows: [] };
        },
        __stagedApprovals: stagedApprovals
      };
      const result = await fn(tx);
      committedApprovals = stagedApprovals;
      return result;
    },
    async close() {}
  });

  const db = makeMockDb();
  const repos = {
    projects: {
      async getProjectById() {
        return {
          id: PROJECT_ID,
          projectKey: "proj",
          name: "Proj",
          repoRoot: "D:/repo",
          unityProjectPath: "unity",
          unityEditorVersion: null,
          defaultReviewGateMode: "per_task",
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      },
      async getFeatureByKey() {
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Market",
          reviewGateMode: "per_task",
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId: REV1_ID,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      },
      async getFeatureById() {
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Market",
          reviewGateMode: "per_task",
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId: REV2_ID,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById(id) {
        return id === REV2_ID ? REV2 : REV1;
      },
      async listSpecDecisionsByRevision() {
        return [];
      },
      async recordSpecApproval(input, tx) {
        sqlTrace.push("INSERT INTO spec_approvals (spec_revision_id) VALUES ($1)");
        const rec = {
          id: "appr-rev2",
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          specRevision: input.expectedSpecRevision,
          snapshotHash: input.expectedSnapshotHash,
          decision: input.decision,
          actor: input.actor,
          note: input.note ?? null,
          idempotencyKey: input.idempotencyKey,
          decidedAt: "2026-11-23T10:00:00.000Z"
        };
        tx.__stagedApprovals.push(rec);
        return rec;
      }
    },
    telemetryLeases: {
      async appendAuditEvent(input) {
        sqlTrace.push(`INSERT INTO audit_events (${input.eventType})`);
        return { id: "aud-1", ...input, createdAt: "2026-11-23T10:00:00.000Z" };
      }
    }
  };

  const gov = new SpecRevisionGovernanceService(db, repos);

  // Case 1: Holding Tier 7 lease conflicts -> throws & rolls back uncommitted Tier 4a INSERT
  await assert.rejects(
    () =>
      gov.approveSpecRevision({
        projectId: PROJECT_ID,
        featureId: "interactive-market-stall",
        specRevision: "rev-0002",
        expectedSnapshotHash: REV2.snapshotHash,
        actor: "human-owner",
        idempotencyKey: "spec:approve:rev-0002"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH"
  );
  assert.equal(committedApprovals.length, 0, "Uncommitted T4a spec_approvals INSERT must roll back on T7 conflict");
  assertStrictlyNonDecreasingTiers(sqlTrace, "approveSpecRevision (T7 conflict rollback)");

  // Case 2: No holding leases -> succeeds cleanly in strict ascending T2..T9 order
  sqlTrace.length = 0;
  holdingPriorLeases = [];
  const ok = await gov.approveSpecRevision({
    projectId: PROJECT_ID,
    featureId: "interactive-market-stall",
    specRevision: "rev-0002",
    expectedSnapshotHash: REV2.snapshotHash,
    actor: "human-owner",
    idempotencyKey: "spec:approve:rev-0002"
  });
  assert.equal(ok.decision, "approved");
  assert.equal(committedApprovals.length, 1);
  const tiers = assertStrictlyNonDecreasingTiers(sqlTrace, "approveSpecRevision (success)");
  assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T4A_SPEC_APPROVALS));
  assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T5_TASKS));
  assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T6_TASK_EXECUTION_AND_REVIEWS));
  assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES));
  assert.equal(tiers[tiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);
});

// =========================================================================
// 3. rejectTaskForRework Strict T2..T6 -> T7 -> T9 & Atomic Rollback on T7 Conflict
// =========================================================================

test("P4-T02 (D): rejectTaskForRework executes ALL Tier 6 writes BEFORE Tier 7 lease checks and atomically rolls back uncommitted writes on Tier 7 lease conflict", async () => {
  const sqlTrace = [];
  let committedReviews = [];
  let committedAttempts = [];
  let committedAudits = [];
  let holdingLeases = [
    { id: LEASE1_ID, resource_type: "feature_branch", slot_id: "slot-1", status: "active", task_id: null }
  ];

  const baseTask = {
    id: TASK1_ID,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV1_ID,
    taskKey: "TASK_CORE_01",
    title: "Core",
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    scope: ["Assets/Scripts/Core/Market.cs"],
    acceptance: ["ok"],
    outputs: null,
    maxTokens: 8000,
    maxTurns: 4,
    compileRetries: 2,
    priority: 10,
    isMilestone: true,
    isEndOfFeature: true,
    requiresHumanReview: true,
    currentState: "Human Review",
    staticCheckStatus: "pass",
    latestCommitSha: COMMIT_SHA,
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:00:00.000Z"
  };

  const mockDb = {
    async query() {
      throw new Error("Unexpected non-tx query");
    },
    async withTransaction(fn) {
      const stagedReviews = [...committedReviews];
      const stagedAttempts = [...committedAttempts];
      const stagedAudits = [...committedAudits];

      const tx = {
        async query(sql, params = []) {
          const s = sql.replace(/\s+/g, " ").trim();
          sqlTrace.push(s);
          if (s.startsWith("SELECT f.id FROM features f")) {
            return { rowCount: 1, rows: [{ id: FEATURE_ID }] };
          }
          if (s.startsWith("SELECT id FROM spec_revisions WHERE id = $1")) {
            return { rowCount: 1, rows: [{ id: REV1_ID }] };
          }
          if (s.startsWith("SELECT id FROM spec_approvals WHERE spec_revision_id = $1")) {
            return { rowCount: 1, rows: [{ id: "appr-1" }] };
          }
          if (s.startsWith("SELECT id, spec_revision_id FROM tasks WHERE id = $1 FOR UPDATE")) {
            return { rowCount: 1, rows: [{ id: TASK1_ID, spec_revision_id: REV1_ID }] };
          }
          if (s.startsWith("SELECT id FROM tasks WHERE id = $1 FOR UPDATE")) {
            return { rowCount: 1, rows: [{ id: TASK1_ID }] };
          }
          if (s.startsWith("SELECT id FROM task_runs WHERE task_id = $1")) {
            return { rowCount: 1, rows: [{ id: RUN1_ID }] };
          }
          if (s.startsWith("SELECT id FROM task_attempts WHERE task_id = $1 ORDER BY id ASC FOR UPDATE")) {
            return { rowCount: 1, rows: [{ id: ATTEMPT1_ID }] };
          }
          if (s.includes("FROM review_actions WHERE idempotency_key = $1")) {
            const match = stagedReviews.find((r) => r.idempotency_key === params[0]);
            return { rowCount: match ? 1 : 0, rows: match ? [match] : [] };
          }
          if (s.startsWith("SELECT id FROM task_attempts WHERE id = $1 AND task_id = $2")) {
            return { rowCount: 1, rows: [{ id: ATTEMPT1_ID }] };
          }
          if (s.startsWith("INSERT INTO review_actions")) {
            const row = {
              id: params[0],
              project_id: params[1],
              feature_record_id: params[2],
              spec_revision_id: params[3],
              spec_revision: params[4],
              task_id: params[5],
              attempt_id: params[6],
              actor: params[7],
              decision: "rework",
              human_feedback: params[8],
              idempotency_key: params[9],
              created_at: new Date("2026-11-23T11:00:00.000Z")
            };
            stagedReviews.push(row);
            return { rowCount: 1, rows: [row] };
          }
          if (s.startsWith("SELECT COALESCE(MAX(attempt_number), 0) + 1")) {
            return { rowCount: 1, rows: [{ next_num: 2 }] };
          }
          if (s.startsWith("INSERT INTO task_attempts")) {
            const row = {
              id: params[0],
              task_run_id: params[1],
              task_id: params[2],
              spec_revision_id: params[3],
              attempt_number: params[4],
              attempt_kind: "rework",
              state: params[5],
              idempotency_key: params[6],
              human_feedback: params[7],
              source_review_action_id: params[8],
              error_slice: null,
              before_task_ref: params[9],
              commit_sha: null,
              started_at: null,
              finished_at: null,
              created_at: new Date("2026-11-23T11:00:00.000Z"),
              updated_at: new Date("2026-11-23T11:00:00.000Z")
            };
            stagedAttempts.push(row);
            return { rowCount: 1, rows: [row] };
          }
          if (s.startsWith("SELECT id, resource_type, slot_id, status, task_id FROM resource_leases")) {
            return { rowCount: holdingLeases.length, rows: holdingLeases };
          }
          if (s.startsWith("INSERT INTO audit_events")) {
            const row = {
              id: params[0],
              project_id: params[1],
              feature_record_id: params[2],
              spec_revision_id: params[3],
              task_id: params[4],
              attempt_id: params[5],
              review_action_id: params[6],
              event_type: "review.rework_attempt_created",
              actor: params[7],
              payload_json: JSON.parse(params[8]),
              created_at: new Date("2026-11-23T11:00:00.000Z")
            };
            stagedAudits.push(row);
            return { rowCount: 1, rows: [row] };
          }
          return { rowCount: 1, rows: [] };
        }
      };

      const result = await fn(tx);
      committedReviews = stagedReviews;
      committedAttempts = stagedAttempts;
      committedAudits = stagedAudits;
      return result;
    },
    async close() {}
  };

  const taskRepo = new TaskPersistenceRepository(mockDb);
  const origGetTaskById = taskRepo.getTaskById.bind(taskRepo);
  taskRepo.getTaskById = async () => ({ ...baseTask });
  taskRepo.getLatestAttemptForTask = async () => ({
    id: ATTEMPT1_ID,
    taskRunId: RUN1_ID,
    taskId: TASK1_ID,
    specRevisionId: REV1_ID,
    attemptNumber: 1,
    attemptKind: "initial",
    state: "Human Review",
    idempotencyKey: "att-1",
    humanFeedback: null,
    sourceReviewActionId: null,
    errorSlice: null,
    beforeTaskRef: COMMIT_SHA,
    commitSha: COMMIT_SHA,
    startedAt: "2026-11-23T10:00:00.000Z",
    finishedAt: "2026-11-23T10:10:00.000Z",
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:10:00.000Z"
  });
  void origGetTaskById;

  const mockRepos = {
    projects: {
      async getFeatureById() {
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Market",
          reviewGateMode: "per_task",
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId: REV1_ID,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return REV1;
      },
      async listSpecDecisionsByRevision() {
        return [
          {
            id: "appr-1",
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            specRevision: "rev-0001",
            snapshotHash: REV1.snapshotHash,
            decision: "approved",
            actor: "human-owner",
            note: null,
            idempotencyKey: "spec:appr:1",
            decidedAt: "2026-11-23T10:00:00.000Z"
          }
        ];
      }
    },
    tasks: taskRepo
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);

  // Case 1: Holding Tier 7 lease -> throws WF_ACTIVE_LEASE_CONFLICT and rolls back ALL Tier 6 writes
  await assert.rejects(
    () =>
      engine.rejectTaskForRework({
        taskId: TASK1_ID,
        reviewedAttemptId: ATTEMPT1_ID,
        expectedSpecRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: REV1.snapshotHash,
        actor: "human-reviewer",
        humanFeedback: "Please fix stall price bounds.",
        reviewIdempotencyKey: "rev:rework:1",
        attemptIdempotencyKey: "att:rework:2",
        tier4bLockHook: async () => {
          sqlTrace.push("-- T4B_HOOK");
        }
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_ACTIVE_LEASE_CONFLICT"
  );

  // Verify T6 INSERTs ran strictly BEFORE T7 resource_leases FOR SHARE and rolled back cleanly
  const idxReviewInsert = sqlTrace.findIndex((s) => s.startsWith("INSERT INTO review_actions"));
  const idxAttemptInsert = sqlTrace.findIndex((s) => s.startsWith("INSERT INTO task_attempts"));
  const idxLeaseCheck = sqlTrace.findIndex((s) => s.includes("FROM resource_leases"));
  assert.ok(idxReviewInsert > -1 && idxAttemptInsert > idxReviewInsert && idxLeaseCheck > idxAttemptInsert);
  assert.equal(committedReviews.length, 0, "review_actions INSERT must roll back on Tier 7 lease conflict");
  assert.equal(committedAttempts.length, 0, "task_attempts INSERT must roll back on Tier 7 lease conflict");
  assert.equal(committedAudits.length, 0, "audit_events must not be written when Tier 7 fails");
  assertStrictlyNonDecreasingTiers(sqlTrace, "rejectTaskForRework (Tier 7 rollback)");

  // Case 2: No holding leases -> succeeds cleanly in strict T2..T6 -> T7 -> T9 order
  sqlTrace.length = 0;
  holdingLeases = [];
  const res = await engine.rejectTaskForRework({
    taskId: TASK1_ID,
    reviewedAttemptId: ATTEMPT1_ID,
    expectedSpecRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: REV1.snapshotHash,
    actor: "human-reviewer",
    humanFeedback: "Please fix stall price bounds.",
    reviewIdempotencyKey: "rev:rework:1",
    attemptIdempotencyKey: "att:rework:2",
    tier4bLockHook: async () => {
      sqlTrace.push("-- T4B_HOOK");
    }
  });
  assert.equal(res.reviewAction.decision, "rework");
  assert.equal(res.reworkAttempt.attemptKind, "rework");
  assert.equal(committedReviews.length, 1);
  assert.equal(committedAttempts.length, 1);
  assert.equal(committedAudits.length, 1);
  const tiers = assertStrictlyNonDecreasingTiers(sqlTrace, "rejectTaskForRework (success)");
  assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES));
  assert.equal(tiers[tiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);
});

// =========================================================================
// 4. Harmonized startClaimedTask, completeStaticCheckPass, recordVerifiedBuildAndArtifact,
//    recordReleaseApproval, and recordSignedArtifactAndSigningEvent Lock-Order Traces
// =========================================================================

test("P4-T02 (E): startClaimedTask acquires T2..T6 BEFORE T7 lease fencing (eliminating T7 -> T2..T6 deadlock inversion)", async () => {
  const sqlTrace = [];
  const mockDb = {
    async query() {
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      const tx = {
        async query(sql) {
          const s = sql.replace(/\s+/g, " ").trim();
          sqlTrace.push(s);
          return { rowCount: 1, rows: [{ id: FEATURE_ID }] };
        }
      };
      return fn(tx);
    },
    async close() {}
  };

  const fakeTask = {
    id: TASK1_ID,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV1_ID,
    taskKey: "TASK_CORE_01",
    title: "Core",
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    scope: ["Assets/Scripts/Core/Market.cs"],
    acceptance: ["ok"],
    outputs: null,
    maxTokens: 8000,
    maxTurns: 4,
    compileRetries: 2,
    priority: 10,
    isMilestone: true,
    isEndOfFeature: true,
    requiresHumanReview: true,
    currentState: "Ready",
    staticCheckStatus: null,
    latestCommitSha: null,
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:00:00.000Z"
  };
  const fakeAttempt = {
    id: ATTEMPT1_ID,
    taskRunId: RUN1_ID,
    taskId: TASK1_ID,
    specRevisionId: REV1_ID,
    attemptNumber: 1,
    attemptKind: "initial",
    state: "Ready",
    idempotencyKey: "att-1",
    humanFeedback: null,
    sourceReviewActionId: null,
    errorSlice: null,
    beforeTaskRef: COMMIT_SHA,
    commitSha: null,
    startedAt: null,
    finishedAt: null,
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:00:00.000Z"
  };

  const mockRepos = {
    projects: {
      async getFeatureById() {
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Market",
          reviewGateMode: "per_task",
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId: REV1_ID,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return REV1;
      },
      async listSpecDecisionsByRevision() {
        return [
          {
            id: "appr-1",
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            specRevision: "rev-0001",
            snapshotHash: REV1.snapshotHash,
            decision: "approved",
            actor: "human-owner",
            note: null,
            idempotencyKey: "spec:appr:1",
            decidedAt: "2026-11-23T10:00:00.000Z"
          }
        ];
      }
    },
    tasks: {
      async getTaskById() {
        return fakeTask;
      },
      async getLatestAttemptForTask() {
        return fakeAttempt;
      },
      async getAttemptById() {
        return { ...fakeAttempt, state: "Running" };
      }
    },
    telemetryLeases: {
      async verifyActiveLease(input, tx) {
        await tx.query("SELECT * FROM resource_leases WHERE id = $1 FOR SHARE", [input.leaseId]);
        return {
          id: input.leaseId,
          projectId: input.projectId,
          resourceType: input.resourceType,
          resourceKey: input.resourceKey,
          slotId: input.slotId,
          holderId: input.holderId,
          fencingToken: input.fencingToken,
          taskId: input.taskId,
          attemptId: input.attemptId,
          status: "active",
          expiresAt: "2026-11-23T12:00:00.000Z",
          acquiredAt: "2026-11-23T10:00:00.000Z",
          renewedAt: "2026-11-23T10:00:00.000Z",
          releasedAt: null,
          ownerPid: 1234,
          ownerHostname: "localhost"
        };
      },
      async appendAuditEvent(input, tx) {
        await tx.query("INSERT INTO audit_events (event_type) VALUES ($1)", [input.eventType]);
        return { id: "aud-start", ...input, createdAt: "2026-11-23T10:00:00.000Z" };
      }
    }
  };

  const workflow = new WorkflowEngine(mockDb, mockRepos);
  const scheduler = new DagScheduler(mockDb, mockRepos, workflow);

  await scheduler.startClaimedTask({
    claim: {
      status: "claimed",
      task: fakeTask,
      attempt: fakeAttempt,
      lease: {
        id: LEASE1_ID,
        projectId: PROJECT_ID,
        resourceType: "unity_editor",
        resourceKey: `${PROJECT_ID}:slot-1`,
        slotId: "slot-1",
        holderId: "holder-1",
        fencingToken: 1,
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        status: "active",
        expiresAt: "2026-11-23T12:00:00.000Z",
        acquiredAt: "2026-11-23T10:00:00.000Z",
        renewedAt: "2026-11-23T10:00:00.000Z",
        releasedAt: null,
        ownerPid: 1234,
        ownerHostname: "localhost"
      },
      slot: {
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        gitBranch: "feat/interactive-market-stall",
        slotId: "slot-1",
        lease: {
          leaseId: LEASE1_ID,
          projectId: PROJECT_ID,
          resourceType: "unity_editor",
          resourceKey: `${PROJECT_ID}:slot-1`,
          slotId: "slot-1",
          holderId: "holder-1",
          fencingToken: 1,
          taskId: TASK1_ID,
          attemptId: ATTEMPT1_ID,
          expiresAt: "2026-11-23T12:00:00.000Z"
        }
      },
      specRevision: "rev-0001",
      snapshotHash: REV1.snapshotHash,
      reviewGateMode: "per_task",
      promotedTaskIds: [],
      evaluation: {}
    },
    actor: "control-plane"
  });

  const tiers = assertStrictlyNonDecreasingTiers(sqlTrace, "startClaimedTask");
  const idxTaskUpdate = sqlTrace.findIndex((s) => s.startsWith("UPDATE task_attempts"));
  const idxLeaseLock = sqlTrace.findIndex((s) => s.includes("FROM resource_leases"));
  const idxAudit = sqlTrace.findIndex((s) => s.startsWith("INSERT INTO audit_events"));
  assert.ok(idxTaskUpdate > -1 && idxLeaseLock > idxTaskUpdate && idxAudit > idxLeaseLock);
  assert.equal(tiers[0], CANONICAL_LOCK_TIERS.T2_FEATURES);
  assert.equal(tiers[tiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);
});

test("P4-T02 (E): recordVerifiedBuildAndArtifact, recordReleaseApproval, and recordSignedArtifactAndSigningEvent strictly enforce T2..T8 -> T9 and F03 active-revision revalidation", async () => {
  const buildSqlTrace = [];
  const buildDb = {
    async query() {
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      const tx = {
        async query(sql, params = []) {
          const s = sql.replace(/\s+/g, " ").trim();
          buildSqlTrace.push(s);
          if (s.includes("FROM features")) {
            return { rowCount: 1, rows: [{ id: FEATURE_ID, project_id: PROJECT_ID, active_spec_revision_id: REV1_ID }] };
          }
          if (s.includes("FROM spec_revisions")) {
            return { rowCount: 1, rows: [{ id: REV1_ID, project_id: PROJECT_ID, feature_record_id: FEATURE_ID, spec_revision: "rev-0001", snapshot_hash: REV1.snapshotHash }] };
          }
          if (s.includes("FROM tasks")) {
            return { rowCount: 1, rows: [{ id: TASK1_ID, project_id: PROJECT_ID, feature_record_id: FEATURE_ID, spec_revision_id: REV1_ID }] };
          }
          if (s.includes("FROM task_attempts")) {
            return { rowCount: 1, rows: [{ id: ATTEMPT1_ID, task_id: TASK1_ID, spec_revision_id: REV1_ID }] };
          }
          if (s.includes("AS is_unexpired")) return { rowCount: 1, rows: [{ is_unexpired: true }] };
          if (s.includes("AS still_valid")) return { rowCount: 1, rows: [{ still_valid: true }] };
          if (s.includes("FROM resource_leases")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: LEASE1_ID,
                  project_id: PROJECT_ID,
                  resource_type: "unity_editor",
                  resource_key: "slot-1",
                  slot_id: "slot-1",
                  holder_id: "holder-1",
                  fencing_token: 1,
                  task_id: TASK1_ID,
                  attempt_id: ATTEMPT1_ID,
                  status: "active",
                  expires_at: "2026-11-23T12:00:00.000Z"
                }
              ]
            };
          }
          if (s.startsWith("INSERT INTO build_records")) {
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
                  created_at: new Date("2026-11-23T10:00:00.000Z")
                }
              ]
            };
          }
          if (s.startsWith("INSERT INTO product_artifacts")) {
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
                  created_at: new Date("2026-11-23T10:00:00.000Z")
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

  const repo = new ArtifactsReleaseRepository(buildDb);
  await repo.recordVerifiedBuildAndArtifact({
    activeLease: {
      leaseId: LEASE1_ID,
      projectId: PROJECT_ID,
      resourceType: "unity_editor",
      resourceKey: "slot-1",
      slotId: "slot-1",
      holderId: "holder-1",
      fencingToken: 1,
      taskId: TASK1_ID,
      attemptId: ATTEMPT1_ID
    },
    tier4bLockHook: async () => {
      buildSqlTrace.push("-- T4B_HOOK");
    },
    requireActiveSpecRevision: true,
    build: {
      id: BUILD1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      specRevision: "rev-0001",
      snapshotHash: REV1.snapshotHash,
      taskId: TASK1_ID,
      attemptId: ATTEMPT1_ID,
      gitCommitSha: COMMIT_SHA,
      buildTarget: "android",
      outputFormat: "apk",
      unityVersion: "6000.3.28f1",
      buildConfiguration: "release_candidate",
      buildStatus: "PASS",
      signingStatus: "unsigned",
      summary: "OK",
      errorSlice: null,
      durationMs: 1000,
      createdBy: "ci"
    },
    artifact: {
      id: ART1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      specRevision: "rev-0001",
      snapshotHash: REV1.snapshotHash,
      taskId: TASK1_ID,
      attemptId: ATTEMPT1_ID,
      gitCommitSha: COMMIT_SHA,
      artifactType: "apk",
      storageBackend: "local_fs",
      storageRef: "p/f/apk/app.apk",
      fileName: "app.apk",
      byteLength: 100,
      sha256: ART_SHA256,
      buildTarget: "android",
      unityVersion: "6000.3.28f1",
      buildConfiguration: "release_candidate",
      signingStatus: "unsigned",
      metadata: {},
      createdBy: "ci"
    }
  });
  const buildTiers = assertStrictlyNonDecreasingTiers(buildSqlTrace, "recordVerifiedBuildAndArtifact");
  assert.equal(buildTiers[0], CANONICAL_LOCK_TIERS.T2_FEATURES);
  assert.ok(buildTiers.includes(CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES));
  assert.equal(buildTiers[buildTiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);

  // Release signing Phase C F03 fail-closed when active_spec_revision_id changed concurrently
  const signTrace = [];
  let activeRevForSign = REV2_ID; // Superseded during external signing!
  const signDb = {
    async query() {
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      return fn({
        async query(sql) {
          const s = sql.replace(/\s+/g, " ").trim();
          signTrace.push(s);
          if (s.includes("FROM features")) {
            return {
              rowCount: 1,
              rows: [{ id: FEATURE_ID, project_id: PROJECT_ID, active_spec_revision_id: activeRevForSign }]
            };
          }
          return { rowCount: 0, rows: [] };
        }
      });
    },
    async close() {}
  };

  const signRepo = new ArtifactsReleaseRepository(signDb);
  await assert.rejects(
    () =>
      signRepo.recordSignedArtifactAndSigningEvent({
        signedArtifact: {
          id: SIGNED_ART_ID,
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          specRevisionId: REV1_ID,
          specRevision: "rev-0001",
          snapshotHash: REV1.snapshotHash,
          taskId: TASK1_ID,
          attemptId: ATTEMPT1_ID,
          buildRecordId: BUILD1_ID,
          gitCommitSha: COMMIT_SHA,
          artifactType: "apk",
          storageBackend: "local_fs",
          storageRef: "p/f/apk/app-signed.apk",
          fileName: "app-signed.apk",
          byteLength: 100,
          sha256: SIGNED_SHA256,
          buildTarget: "android",
          unityVersion: "6000.3.28f1",
          buildConfiguration: "release_candidate",
          signingStatus: "production_signed",
          metadata: {},
          createdBy: "ci"
        },
        signingEvent: {
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          specRevisionId: REV1_ID,
          releaseApprovalId: REL_APPR_ID,
          sourceArtifactId: ART1_ID,
          sourceArtifactSha256: ART_SHA256,
          releaseChannel: "internal",
          signingTool: "android_apksigner",
          actor: "ci-signer",
          summary: "Signed"
        }
      }),
    (err) => err instanceof RepositoryError && /no longer the active approved revision/.test(err.message)
  );
  assertStrictlyNonDecreasingTiers(signTrace, "recordSignedArtifactAndSigningEvent (Phase C superseded rejection)");
});

// =========================================================================
// 5. Emergency Quarantine Short-Tx Locking Foundation (P4-CLOSE-F02)
// =========================================================================

test("P4-T02 (F): runEmergencyBaselineQuarantineTransaction locks strictly T2(U) -> T3(U) -> T4a(S) -> T4b(S) -> T9(I) without touching T5 tasks or T7 resource_leases", async () => {
  const sqlTrace = [];
  const mockDb = {
    async query() {
      throw new Error("Unexpected non-tx query");
    },
    async withTransaction(fn) {
      return fn({
        async query(sql) {
          const s = sql.replace(/\s+/g, " ").trim();
          sqlTrace.push(s);
          if (s.includes("FROM features")) {
            return { rowCount: 1, rows: [{ id: FEATURE_ID, project_id: PROJECT_ID, active_spec_revision_id: REV1_ID }] };
          }
          if (s.includes("FROM spec_revisions")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: REV1_ID,
                  project_id: PROJECT_ID,
                  feature_record_id: FEATURE_ID,
                  spec_revision: "rev-0001",
                  snapshot_hash: REV1.snapshotHash
                }
              ]
            };
          }
          if (s.includes("FROM spec_approvals")) {
            return { rowCount: 1, rows: [{ id: "appr-1" }] };
          }
          return { rowCount: 1, rows: [] };
        }
      });
    },
    async close() {}
  };

  const result = await runEmergencyBaselineQuarantineTransaction(
    mockDb,
    {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      tier4bLockHook: async () => {
        sqlTrace.push("-- T4B_HOOK");
      }
    },
    async ({ tx, specApprovalIds }) => {
      assert.deepEqual(specApprovalIds, ["appr-1"]);
      await tx.query("INSERT INTO audit_events (event_type) VALUES ('spec_revision.source_baseline_invalidated')");
      return { quarantined: true };
    }
  );

  assert.deepEqual(result, { quarantined: true });
  const tiers = assertStrictlyNonDecreasingTiers(sqlTrace, "runEmergencyBaselineQuarantineTransaction");
  assert.deepEqual(tiers, [
    CANONICAL_LOCK_TIERS.T2_FEATURES,
    CANONICAL_LOCK_TIERS.T3_SPEC_REVISIONS,
    CANONICAL_LOCK_TIERS.T4A_SPEC_APPROVALS,
    CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES,
    CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS
  ]);
  assert.equal(
    sqlTrace.some((s) => /\b(tasks|resource_leases)\b/i.test(s)),
    false,
    "Emergency quarantine short tx must NEVER lock or wait on T5 tasks or T7 resource_leases"
  );
});

// =========================================================================
// 6. External I/O Three-Phase TOCTOU Safety (mergeFeatureBranchIntoBase)
// =========================================================================

test("P4-T02 (G): mergeFeatureBranchIntoBase never holds a PG transaction during Git merge and fails closed in Phase C if eligibility changes concurrently", async () => {
  let txOpen = false;
  let gitObservedOpenTx = false;
  let eligibilityCalls = 0;
  let mergedAuditWritten = false;
  const phaseCSql = [];

  const mockDb = {
    async query() {
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      txOpen = true;
      try {
        return await fn({
          async query(sql) {
            phaseCSql.push(sql.replace(/\s+/g, " ").trim());
            return { rowCount: 1, rows: [{ id: FEATURE_ID }] };
          }
        });
      } finally {
        txOpen = false;
      }
    },
    async close() {}
  };

  const mockRepos = {
    telemetryLeases: {
      async listHoldingLeases() {
        return [];
      },
      async appendAuditEvent(input) {
        if (input.eventType === "worktree.feature_merged") {
          mergedAuditWritten = true;
        }
        return { id: "aud-merge", ...input, createdAt: "2026-11-23T10:00:00.000Z" };
      }
    }
  };

  const mockWorkflow = {
    async checkFeatureCompletionEligibility() {
      eligibilityCalls++;
      // Phase A: eligible; Phase C: superseded/invalidated concurrently during external Git merge!
      if (eligibilityCalls === 1) {
        return {
          featureRecordId: FEATURE_ID,
          specRevisionId: REV1_ID,
          reviewGateMode: "per_task",
          specApproved: true,
          eligibleForCompletion: true,
          eligibleForRelease: true,
          blockingReasons: [],
          approvedMilestoneTaskIds: [TASK1_ID],
          pendingMilestoneTaskIds: []
        };
      }
      return {
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        reviewGateMode: "per_task",
        specApproved: false,
        eligibleForCompletion: false,
        eligibleForRelease: false,
        blockingReasons: ["Spec revision was superseded concurrently during merge."],
        approvedMilestoneTaskIds: [],
        pendingMilestoneTaskIds: [TASK1_ID]
      };
    }
  };

  const fakeGit = {
    async exec(args) {
      if (txOpen) {
        gitObservedOpenTx = true;
      }
      if (args[0] === "status") return { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "switch") return { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "merge") return { exitCode: 0, stdout: "Merge made", stderr: "" };
      if (args[0] === "rev-parse") return { exitCode: 0, stdout: `${COMMIT_SHA}\n`, stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  };

  const tmpBase = mkdtempSync(join(tmpdir(), "gf-p4t02-merge-"));
  const repoDir = join(tmpBase, "repo");
  const worktreesDir = join(tmpBase, "worktrees");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(worktreesDir, "slot-1"), { recursive: true });

  const manager = new FixedWorktreeManager(
    {
      repoRoot: repoDir,
      worktreesRoot: worktreesDir,
      slotId: "slot-1",
      baseBranch: "main"
    },
    {
      db: mockDb,
      repos: mockRepos,
      workflow: mockWorkflow,
      git: fakeGit,
      unityDetector: {
        async findActiveUnityProcesses() {
          return { probeReliable: true, activeProcesses: [] };
        }
      }
    }
  );

  try {
    await assert.rejects(
      () =>
        manager.mergeFeatureBranchIntoBase({
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          featureId: "interactive-market-stall",
          specRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: REV1.snapshotHash,
          actor: "human-owner"
        }),
      /Post-merge locked revalidation failed/
    );
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }

  assert.equal(gitObservedOpenTx, false, "PostgreSQL transaction must NEVER be held open across external Git I/O");
  assert.equal(eligibilityCalls, 2, "Both Phase A pre-check and Phase C locked revalidation must execute");
  assert.equal(mergedAuditWritten, false, "worktree.feature_merged must NOT be committed when Phase C fails");
  assertStrictlyNonDecreasingTiers(phaseCSql, "mergeFeatureBranchIntoBase Phase C");
});

// =========================================================================
// 7. Bounded DB-Only Retries (40P01 / 55P03) & SET LOCAL lock_timeout
// =========================================================================

test("P4-T02 (H): bounded pure-DB retries handle 40P01 & 55P03 up to maxRetries=2, reject non-lock errors immediately, and default withTransaction never retries external side effects", async () => {
  assert.equal(MAX_DB_LOCK_RETRIES, 2);
  assert.equal(isRetryableDbLockError(new RepositoryError("DB_TRANSACTION_FAILED", "deadlock", { pgCode: "40P01" })), true);
  assert.equal(isRetryableDbLockError(new RepositoryError("DB_TRANSACTION_FAILED", "timeout", { pgCode: "55P03" })), true);
  assert.equal(isRetryableDbLockError(new RepositoryError("DB_DUPLICATE_CONFLICT", "dup", { pgCode: "23505" })), false);

  // Succeeds on 3rd attempt (2 retries) across mixed 40P01 + 55P03
  let attempts = 0;
  const retryEvents = [];
  const val = await executeWithBoundedDbLockRetry(
    async () => {
      attempts++;
      if (attempts === 1) throw new RepositoryError("DB_TRANSACTION_FAILED", "deadlock", { pgCode: "40P01" });
      if (attempts === 2) throw new RepositoryError("DB_TRANSACTION_FAILED", "lock timeout", { pgCode: "55P03" });
      return "committed";
    },
    {
      operation: "test_op",
      onRetry: (e) => retryEvents.push(e)
    }
  );
  assert.equal(val, "committed");
  assert.equal(attempts, 3);
  assert.deepEqual(
    retryEvents.map((e) => [e.attempt, e.sqlState]),
    [
      [1, "40P01"],
      [2, "55P03"]
    ]
  );

  // Exhausts after maxRetries=2 (3 total attempts)
  let exhaustedAttempts = 0;
  await assert.rejects(
    () =>
      executeWithBoundedDbLockRetry(async () => {
        exhaustedAttempts++;
        throw new RepositoryError("DB_TRANSACTION_FAILED", "lock timeout", { pgCode: "55P03" });
      }),
    (err) => err instanceof RepositoryError && err.pgCode === "55P03"
  );
  assert.equal(exhaustedAttempts, 3);

  // Never retries non-lock errors (e.g. 23505)
  let nonLockAttempts = 0;
  await assert.rejects(
    () =>
      executeWithBoundedDbLockRetry(async () => {
        nonLockAttempts++;
        throw new RepositoryError("DB_DUPLICATE_CONFLICT", "unique", { pgCode: "23505" });
      }),
    (err) => err instanceof RepositoryError && err.code === "DB_DUPLICATE_CONFLICT"
  );
  assert.equal(nonLockAttempts, 1);

  // PostgresDatabase.withTransaction defaults to retryOnLockFailure=false (no implicit retry!)
  // and emits SET LOCAL lock_timeout = '5000ms'
  const pgSql = [];
  let pgTxCount = 0;
  const fakePool = {
    async connect() {
      pgTxCount++;
      const currentTx = pgTxCount;
      return {
        async query(sql) {
          const s = sql.replace(/\s+/g, " ").trim();
          pgSql.push(s);
          if (s === "SELECT fail_once" && currentTx === 1) {
            throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
          }
          return { rows: [{ ok: true }], rowCount: 1 };
        },
        release() {}
      };
    },
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async end() {}
  };

  const pgDb = new PostgresDatabase(fakePool);
  await assert.rejects(
    () =>
      pgDb.withTransaction(async (tx) => {
        await tx.query("SELECT fail_once");
      }),
    (err) => err instanceof RepositoryError && err.pgCode === "40P01"
  );
  assert.equal(pgTxCount, 1, "Default withTransaction must NOT automatically retry external-side-effect callers");
  assert.ok(pgSql.includes(`SET LOCAL lock_timeout = '${DEFAULT_DB_LOCK_TIMEOUT_MS}ms'`));

  // Opt-in pure DB retry succeeds after clean ROLLBACK
  pgTxCount = 0;
  pgSql.length = 0;
  const retried = await pgDb.withTransaction(
    async (tx) => {
      await tx.query("SELECT fail_once");
      return "ok_after_retry";
    },
    { retryOnLockFailure: true, lockTimeoutMs: 2500 }
  );
  assert.equal(retried, "ok_after_retry");
  assert.equal(pgTxCount, 2);
  assert.ok(pgSql.includes("SET LOCAL lock_timeout = '2500ms'"));
  assert.ok(pgSql.includes("ROLLBACK"));
  assert.ok(pgSql.includes("COMMIT"));
});

// =========================================================================
// 8. completeStaticCheckPass, markTaskReady, recordReleaseApproval &
//    Concurrent Scheduling Lock-Order Compatibility Model
// =========================================================================

test("P4-T02 (E): completeStaticCheckPass & markTaskReady follow strict T2..T4b -> T5 -> T6 -> [T7] -> T9 and completeStaticCheckPass rejects stale T7 lease", async () => {
  const sqlTrace = [];
  let leaseFresh = true;

  const mockDb = {
    async query() {
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      return fn({
        async query(sql) {
          const s = sql.replace(/\s+/g, " ").trim();
          sqlTrace.push(s);
          if (s.includes("FROM features")) {
            return { rowCount: 1, rows: [{ id: FEATURE_ID, project_id: PROJECT_ID }] };
          }
          if (s.includes("AS is_unexpired")) {
            return { rowCount: 1, rows: [{ is_unexpired: leaseFresh }] };
          }
          if (s.includes("FROM resource_leases")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: LEASE1_ID,
                  project_id: PROJECT_ID,
                  resource_type: "unity_editor",
                  resource_key: `${PROJECT_ID}:slot-1`,
                  slot_id: "slot-1",
                  holder_id: "holder-1",
                  fencing_token: 3,
                  task_id: TASK1_ID,
                  attempt_id: ATTEMPT1_ID,
                  status: "active"
                }
              ]
            };
          }
          return { rowCount: 1, rows: [{ id: FEATURE_ID }] };
        }
      });
    },
    async close() {}
  };

  let currentTaskState = "Static Check";
  const makeTaskObj = () => ({
    id: TASK1_ID,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV1_ID,
    taskKey: "TASK_CORE_01",
    title: "Core",
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    scope: ["Assets/Scripts/Core/Market.cs"],
    acceptance: ["ok"],
    outputs: null,
    maxTokens: 8000,
    maxTurns: 4,
    compileRetries: 2,
    priority: 10,
    isMilestone: true,
    isEndOfFeature: true,
    requiresHumanReview: true,
    currentState: currentTaskState,
    staticCheckStatus: "pass",
    latestCommitSha: COMMIT_SHA,
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:00:00.000Z"
  });
  const makeAttemptObj = () => ({
    id: ATTEMPT1_ID,
    taskRunId: RUN1_ID,
    taskId: TASK1_ID,
    specRevisionId: REV1_ID,
    attemptNumber: 1,
    attemptKind: "initial",
    state: currentTaskState,
    idempotencyKey: "att-1",
    humanFeedback: null,
    sourceReviewActionId: null,
    errorSlice: null,
    beforeTaskRef: COMMIT_SHA,
    commitSha: COMMIT_SHA,
    startedAt: "2026-11-23T10:00:00.000Z",
    finishedAt: null,
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:00:00.000Z"
  });

  const mockRepos = {
    projects: {
      async getFeatureById() {
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Market",
          reviewGateMode: "per_task",
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId: REV1_ID,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return REV1;
      },
      async listSpecDecisionsByRevision() {
        return [
          {
            id: "appr-1",
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            specRevision: "rev-0001",
            snapshotHash: REV1.snapshotHash,
            decision: "approved",
            actor: "human-owner",
            note: null,
            idempotencyKey: "spec:appr:1",
            decidedAt: "2026-11-23T10:00:00.000Z"
          }
        ];
      }
    },
    tasks: {
      async getTaskById() {
        return makeTaskObj();
      },
      async getLatestAttemptForTask() {
        return makeAttemptObj();
      },
      async getAttemptById() {
        return makeAttemptObj();
      },
      async createTaskRun(input, tx) {
        await tx.query("INSERT INTO task_runs (id) VALUES ($1)", [RUN1_ID]);
        return {
          id: RUN1_ID,
          ...input,
          runNumber: 1,
          status: "ready",
          beforeTaskRef: null,
          commitSha: null,
          startedAt: null,
          finishedAt: null,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      },
      async createTaskAttempt(input, tx) {
        await tx.query("INSERT INTO task_attempts (id) VALUES ($1)", [ATTEMPT1_ID]);
        return makeAttemptObj();
      }
    },
    telemetryLeases: {
      async appendAuditEvent(input, tx) {
        await tx.query("INSERT INTO audit_events (event_type) VALUES ($1)", [input.eventType]);
        return { id: "aud-1", ...input, createdAt: "2026-11-23T10:00:00.000Z" };
      }
    }
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);

  // 1. completeStaticCheckPass with active lease -> strict T2..T4b -> T5 -> T6 -> T7 -> T9
  await engine.completeStaticCheckPass({
    taskId: TASK1_ID,
    attemptId: ATTEMPT1_ID,
    expectedSpecRevisionId: REV1_ID,
    actor: "control-plane",
    staticCheckStatus: "pass",
    commitSha: COMMIT_SHA,
    requireCommittedSha: true,
    tier4bLockHook: async () => {
      sqlTrace.push("-- T4B_HOOK");
    },
    activeLease: {
      leaseId: LEASE1_ID,
      projectId: PROJECT_ID,
      resourceType: "unity_editor",
      resourceKey: `${PROJECT_ID}:slot-1`,
      slotId: "slot-1",
      holderId: "holder-1",
      fencingToken: 3,
      taskId: TASK1_ID,
      attemptId: ATTEMPT1_ID
    }
  });
  const staticTiers = assertStrictlyNonDecreasingTiers(sqlTrace, "completeStaticCheckPass");
  assert.equal(staticTiers[0], CANONICAL_LOCK_TIERS.T2_FEATURES);
  assert.ok(staticTiers.includes(CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES));
  assert.ok(staticTiers.includes(CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES));
  assert.equal(staticTiers[staticTiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);

  // 2. Expired activeLease at T7 fails closed with WF_ACTIVE_LEASE_CONFLICT
  leaseFresh = false;
  await assert.rejects(
    () =>
      engine.completeStaticCheckPass({
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        expectedSpecRevisionId: REV1_ID,
        actor: "control-plane",
        staticCheckStatus: "pass",
        commitSha: COMMIT_SHA,
        activeLease: {
          leaseId: LEASE1_ID,
          projectId: PROJECT_ID,
          resourceType: "unity_editor",
          resourceKey: `${PROJECT_ID}:slot-1`,
          slotId: "slot-1",
          holderId: "holder-1",
          fencingToken: 3,
          taskId: TASK1_ID,
          attemptId: ATTEMPT1_ID
        }
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_ACTIVE_LEASE_CONFLICT"
  );

  // 3. markTaskReady -> strict T2 -> T3 -> T4a -> T4b -> T5 -> T6 -> T9
  sqlTrace.length = 0;
  currentTaskState = "Created";
  await engine.markTaskReady({
    taskId: TASK1_ID,
    expectedSpecRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: REV1.snapshotHash,
    actor: "scheduler",
    runIdempotencyKey: "run-1",
    attemptIdempotencyKey: "att-1",
    tier4bLockHook: async () => {
      sqlTrace.push("-- T4B_HOOK");
    }
  });
  const readyTiers = assertStrictlyNonDecreasingTiers(sqlTrace, "markTaskReady");
  assert.equal(readyTiers[0], CANONICAL_LOCK_TIERS.T2_FEATURES);
  assert.ok(readyTiers.includes(CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES));
  assert.equal(readyTiers[readyTiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);
});

test("P4-T02 (E): recordReleaseApproval enforces T2..T5 pre-locking ahead of T8 (build_records -> product_artifacts -> release_approvals) -> T9 and F03 active revision check", async () => {
  const sqlTrace = [];
  let activeRev = REV1_ID;

  const mockDb = {
    async query() {
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      return fn({
        async query(sql, params = []) {
          const s = sql.replace(/\s+/g, " ").trim();
          sqlTrace.push(s);
          if (s.includes("FROM features")) {
            return { rowCount: 1, rows: [{ id: FEATURE_ID, project_id: PROJECT_ID, active_spec_revision_id: activeRev }] };
          }
          if (s.includes("FROM build_records br")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: BUILD1_ID,
                  project_id: PROJECT_ID,
                  feature_record_id: FEATURE_ID,
                  spec_revision_id: REV1_ID,
                  build_status: "PASS",
                  build_configuration: "release_candidate"
                }
              ]
            };
          }
          if (s.includes("FROM product_artifacts")) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: ART1_ID,
                  project_id: PROJECT_ID,
                  feature_record_id: FEATURE_ID,
                  spec_revision_id: REV1_ID,
                  spec_revision: "rev-0001",
                  snapshot_hash: REV1.snapshotHash,
                  build_record_id: BUILD1_ID,
                  artifact_type: "apk",
                  build_configuration: "release_candidate",
                  sha256: ART_SHA256
                }
              ]
            };
          }
          if (s.startsWith("INSERT INTO release_approvals")) {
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
                  artifact_id: params[6],
                  artifact_sha256: params[7],
                  release_channel: params[8],
                  decision: params[9],
                  actor: params[10],
                  identity_assurance_level: params[11],
                  note: params[12],
                  idempotency_key: params[13],
                  decided_at: new Date("2026-11-23T11:00:00.000Z")
                }
              ]
            };
          }
          return { rowCount: 1, rows: [] };
        }
      });
    },
    async close() {}
  };

  const repo = new ArtifactsReleaseRepository(mockDb);
  await repo.recordReleaseApproval({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV1_ID,
    specRevision: "rev-0001",
    snapshotHash: REV1.snapshotHash,
    artifactId: ART1_ID,
    artifactSha256: ART_SHA256,
    releaseChannel: "internal",
    decision: "approved",
    actor: "human-owner",
    identityAssuranceLevel: "verified_ci_oidc",
    note: "Ready",
    idempotencyKey: "rel:appr:1",
    tier4bLockHook: async () => {
      sqlTrace.push("-- T4B_HOOK");
    }
  });

  const tiers = assertStrictlyNonDecreasingTiers(sqlTrace, "recordReleaseApproval");
  const idxBuildLock = sqlTrace.findIndex((s) => s.includes("FROM build_records br"));
  const idxArtLock = sqlTrace.findIndex((s) => s.startsWith("SELECT * FROM product_artifacts"));
  const idxInsert = sqlTrace.findIndex((s) => s.startsWith("INSERT INTO release_approvals"));
  assert.ok(idxBuildLock > -1 && idxArtLock > idxBuildLock && idxInsert > idxArtLock);
  assert.equal(tiers[0], CANONICAL_LOCK_TIERS.T2_FEATURES);
  assert.equal(tiers[tiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);

  // Superseded active revision fails closed
  activeRev = REV2_ID;
  await assert.rejects(
    () =>
      repo.recordReleaseApproval({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        specRevision: "rev-0001",
        snapshotHash: REV1.snapshotHash,
        artifactId: ART1_ID,
        artifactSha256: ART_SHA256,
        releaseChannel: "internal",
        decision: "approved",
        actor: "human-owner",
        identityAssuranceLevel: "verified_ci_oidc",
        note: "Stale",
        idempotencyKey: "rel:appr:2"
      }),
    (err) => err instanceof RepositoryError && /not the active approved revision/.test(err.message)
  );
});
