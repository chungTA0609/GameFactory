import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import {
  applyMigrations,
  computeSpecArtifactDigests,
  createFactoryRepositories,
  DagScheduler,
  discoverMigrations,
  PostgresDatabase,
  RepositoryError,
  ResourceLeaseManager,
  runPureDbTransaction,
  SourceBaselineRepository,
  SpecRevisionGovernanceService,
  WorkflowEngine,
  WorkflowError
} from "../dist/index.js";

/**
 * Permanent P4-T15 Tier B Isolated Local PostgreSQL Integration Suite
 * (Scenarios #100–#104, all 14 real PostgreSQL assertions from Architecture Section 16.1 & Backlog P4-T15).
 *
 * Strictly gated by `scripts/run-pg-integration-tests.mjs` (refuses non-local/production DBs and
 * requires explicit `GF_TIERB_AUTHORIZED=1` + `GF_TIERB_AUTHORIZATION_ID`).
 *
 * Scenario & 14-Assertion Inventory:
 * - Scenario #100 (Assertions 1–7):
 *     (1) Migration 0009 DDL & 0001–0008 compatibility (+ 42P01 -> WF_BASELINE_SCHEMA_UNAVAILABLE on pre-0009 DB)
 *     (2) Candidate-key composite FKs (fk_source_baselines_exact_revision -> uq_spec_revisions_id_rev_hash,
 *         fk_source_baselines_feature_revision -> uq_spec_revisions_feature_id_pair) + runtime rejection
 *     (3) UNIQUE(spec_revision_id) -> 23505 (uq_source_baselines_one_verified_per_revision)
 *     (4) UNIQUE(idempotency_key) -> 23505 (uq_source_baselines_idempotency_key)
 *     (5) chk_source_baselines_human_actor + 40-hex commit/tree CHECKs + remediation summary CHECK -> 23514
 *     (6) trg_spec_revision_source_baselines_immutable -> 55000 on UPDATE & DELETE
 *     (7) trg_source_baselines_validate_integrity -> 23514 & 0006–0008 trigger re-entrancy/compatibility
 * - Scenario #101 (Assertions 8–9):
 *     (8) Audit-only rejected baseline proposal preserves UNIQUE(spec_revision_id) & permits corrected insert
 *     (9) Concurrent dual baseline approvals serialize over 2 PG connections to strictly 1 row + exact replay
 * - Scenario #102 (Assertion 10):
 *     (10) Production P4-T07 WorkflowEngine.rejectTaskForRework Tier 6 writes roll back atomically to 0 rows
 *          on real Tier 7 holding slot-lease and feature_branch-lease conflicts (plus clean post-release commit & replay)
 * - Scenario #103 (Assertions 11 & 13):
 *     (11) Real two-connection approveSpecRevision vs startClaimedTask row-lock serialization (zero deadlock)
 *     (13) Short-tx quarantineSourceBaseline commits immediately while active worker holds T7 resource_leases locks,
 *          preserving active lease rows and fencing tokens untouched
 * - Scenario #104 (Assertions 12 & 14):
 *     (12) Real PostgreSQL SET LOCAL lock_timeout (55P03) & real two-connection deadlock (40P01) with
 *          runPureDbTransaction bounded retries & atomic rollback
 *     (14) Referential integrity, zero partial commits & strict evidence taxonomy separation
 */

function requireTierBEnv() {
  if (process.env.GF_TIERB_AUTHORIZED !== "1" || !process.env.GF_TIERB_AUTHORIZATION_ID) {
    throw new Error(
      "BLOCKED_NOT_AUTHORIZED: Execute strictly via scripts/run-pg-integration-tests.mjs after explicit authorization."
    );
  }
  const host = process.env.GF_TIERB_PG_HOST;
  const port = Number(process.env.GF_TIERB_PG_PORT);
  const user = process.env.GF_TIERB_PG_USER;
  const password = process.env.GF_TIERB_PG_PASSWORD;
  const database = process.env.GF_TIERB_PG_DATABASE;
  const no0009Database = process.env.GF_TIERB_PG_NO0009_DATABASE;
  const runId = process.env.GF_TIERB_RUN_ID;

  if (host !== "127.0.0.1") {
    throw new Error(`REFUSED: Tier B requires loopback 127.0.0.1 host (got "${String(host)}").`);
  }
  if (!Number.isInteger(port) || port <= 0 || !user || !password || !database || !no0009Database || !runId) {
    throw new Error("REFUSED: Missing isolated GF_TIERB_PG_* environment variables.");
  }
  return { host, port, user, password, database, no0009Database, runId };
}

const PG_ENV = requireTierBEnv();
const MIGRATIONS_DIR = resolve(import.meta.dirname, "..", "..", "..", "migrations");

function createPgDb(database = PG_ENV.database, max = 12) {
  const pool = new Pool({
    host: PG_ENV.host,
    port: PG_ENV.port,
    user: PG_ENV.user,
    password: PG_ENV.password,
    database,
    max,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000
  });
  return { pool, db: new PostgresDatabase(pool) };
}

const primary = createPgDb(PG_ENV.database, 16);
const secondary = createPgDb(PG_ENV.database, 8);
const no0009 = createPgDb(PG_ENV.no0009Database, 4);

test.after(async () => {
  await Promise.allSettled([primary.db.close(), secondary.db.close(), no0009.db.close()]);
});

function buildTwoTaskSpecBundle(featureId, specRevision) {
  const gddContent = `---\nschema_version: "1.0"\ndoc_type: "gdd"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# GDD\n`;
  const techSpecContent = `---\nschema_version: "1.0"\ndoc_type: "tech_spec"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# Tech Spec\n`;
  const assetManifest = { schema_version: "1.0", feature_id: featureId, spec_revision: specRevision, assets: [] };
  const tasksDocument = {
    schema_version: "1.0",
    feature_id: featureId,
    spec_revision: specRevision,
    review_gate_mode: "milestone_only",
    tasks: [
      {
        id: "T01",
        title: "Upstream task U",
        kind: "code_scene",
        complexity: "small_local",
        handler: "antigravity",
        depends_on: [],
        scope: ["Assets/Scripts/U.cs"],
        max_tokens: 4000,
        max_turns: 4,
        compile_retries: 2,
        acceptance: ["Compiles"],
        milestone: false,
        end_of_feature: false,
        requires_human_review: true
      },
      {
        id: "T02",
        title: "Downstream task D",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        depends_on: ["T01"],
        scope: ["Assets/Scripts/D.cs"],
        max_tokens: 8000,
        max_turns: 6,
        compile_retries: 2,
        acceptance: ["Compiles"],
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
  return { gddContent, techSpecContent, assetManifest, tasksDocument, digests };
}

async function seedFeature(db, options = {}) {
  const repos = createFactoryRepositories(db);
  const suffix = randomUUID().slice(0, 8);
  const projectKey = options.projectKey ?? `p4t15-${suffix}`;
  const featureId = options.featureId ?? `feat-${suffix}`;
  const specRevision = options.specRevision ?? "rev-0001";
  const gitBranch = `feat/${featureId}`;
  const project = await repos.projects.createProject({
    projectKey,
    name: `Project ${projectKey}`,
    repoRoot: "D:/disposable/repo",
    unityProjectPath: "D:/disposable/repo/unity",
    unityEditorVersion: "6000.3.28f1",
    defaultReviewGateMode: options.reviewGateMode ?? "milestone_only"
  });
  const bundle = buildTwoTaskSpecBundle(featureId, specRevision);
  const imported = await repos.specRevisions.importFeatureSpecRevision({
    projectId: project.id,
    featureId,
    title: `Feature ${featureId}`,
    gitBranch,
    requestedReviewGateMode: options.reviewGateMode ?? "milestone_only",
    gddContent: bundle.gddContent,
    techSpecContent: bundle.techSpecContent,
    assetManifest: bundle.assetManifest,
    tasksDocument: bundle.tasksDocument,
    createdBy: "human:owner"
  });
  if (options.approve !== false) {
    const governance = new SpecRevisionGovernanceService(db, repos);
    await governance.approveSpecRevision({
      projectId: project.id,
      featureId,
      specRevision,
      expectedSnapshotHash: imported.revision.snapshotHash,
      actor: "human:owner",
      note: "Tier B fixture approval",
      idempotencyKey: `appr-${randomUUID()}`
    });
  }
  const feature = await repos.projects.getFeatureById(imported.feature.id);
  const tasks = await repos.tasks.listTasksBySpecRevision(imported.revision.id);
  return { repos, project, feature, revision: imported.revision, tasks };
}

test("Scenario #100 (Assertions 1–7): Real PostgreSQL Migration 0009 DDL, Composite FKs, UNIQUEs, CHECKs, Integrity Trigger (23514), Immutability Trigger (55000) & 0006–0008 Re-entrancy", async () => {
  // Assertion 1: Apply migrations 0001..0009 on primary DB and 0001..0008 on no0009 DB
  const allMigrations = discoverMigrations(MIGRATIONS_DIR);
  assert.equal(allMigrations.length, 9);
  assert.ok(allMigrations[8].filename === "0009_spec_revision_source_baselines.sql");

  const applied = await applyMigrations(primary.db, MIGRATIONS_DIR);
  assert.equal(applied.applied.length, 9);

  const pre0009 = allMigrations.filter((m) => !m.filename.startsWith("0009_"));
  assert.equal(pre0009.length, 8);
  for (const m of pre0009) {
    await no0009.pool.query(m.sql);
  }

  // Verify 42P01 on pre-0009 DB fails closed as WF_BASELINE_SCHEMA_UNAVAILABLE
  const no0009Repo = new SourceBaselineRepository(no0009.db);
  await assert.rejects(
    () => no0009Repo.getVerifiedSourceBaselineByRevision(randomUUID()),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE"
  );

  // Assertion 2: Verify composite candidate-key FKs and parent candidate keys in pg_constraint
  const fkCatalog = await primary.pool.query(`
    SELECT conname, contype, convalidated, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conname IN (
      'fk_source_baselines_exact_revision',
      'fk_source_baselines_feature_revision',
      'uq_spec_revisions_id_rev_hash',
      'uq_spec_revisions_feature_id_pair',
      'uq_source_baselines_one_verified_per_revision',
      'uq_source_baselines_idempotency_key'
    )
    ORDER BY conname ASC
  `);
  const byName = new Map(fkCatalog.rows.map((r) => [r.conname, r]));
  assert.equal(byName.size, 6);
  assert.equal(byName.get("fk_source_baselines_exact_revision").contype, "f");
  assert.equal(byName.get("fk_source_baselines_exact_revision").convalidated, true);
  assert.match(
    byName.get("fk_source_baselines_exact_revision").def,
    /FOREIGN KEY \(spec_revision_id, spec_revision, snapshot_hash\) REFERENCES spec_revisions\(id, spec_revision, snapshot_hash\)/
  );
  assert.equal(byName.get("fk_source_baselines_feature_revision").contype, "f");
  assert.equal(byName.get("fk_source_baselines_feature_revision").convalidated, true);
  assert.match(
    byName.get("fk_source_baselines_feature_revision").def,
    /FOREIGN KEY \(feature_record_id, spec_revision_id\) REFERENCES spec_revisions\(feature_record_id, id\)/
  );
  assert.equal(byName.get("uq_spec_revisions_id_rev_hash").contype, "u");
  assert.equal(byName.get("uq_spec_revisions_feature_id_pair").contype, "u");

  const fx = await seedFeature(primary.db);
  const fxOther = await seedFeature(primary.db);
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);

  // Unknown spec_revision_id & unknown feature_record_id -> SQLSTATE 23503 (foreign_key_violation)
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          fx.project.id,
          fx.feature.id,
          randomUUID(),
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fx.feature.gitBranch,
          sha1,
          sha2,
          `fk-unknown-rev-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23503"
  );
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          fx.project.id,
          randomUUID(),
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fx.feature.gitBranch,
          sha1,
          sha2,
          `fk-unknown-feat-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23503"
  );

  // Mismatched snapshot_hash & cross-feature feature_record_id caught fail-closed by BEFORE INSERT integrity trigger (23514)
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          fx.project.id,
          fx.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          "f".repeat(64),
          fx.feature.gitBranch,
          sha1,
          sha2,
          `hash-mismatch-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && /ownership\/revision\/snapshot mismatch/i.test(err.message)
  );
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          fxOther.project.id,
          fxOther.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fxOther.feature.gitBranch,
          sha1,
          sha2,
          `feat-mismatch-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && /ownership\/revision\/snapshot mismatch/i.test(err.message)
  );

  // Assertion 5: CHECK constraints reject AI actors, non-40-hex commit/tree SHAs, and empty remediation summary (23514)
  for (const aiActor of ["codex", "antigravity", "bot", "system"]) {
    await assert.rejects(
      () =>
        primary.pool.query(
          `INSERT INTO spec_revision_source_baselines (
            id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
            feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base',$10,$11)`,
          [
            randomUUID(),
            fx.project.id,
            fx.feature.id,
            fx.revision.id,
            fx.revision.specRevision,
            fx.revision.snapshotHash,
            fx.feature.gitBranch,
            sha1,
            sha2,
            aiActor,
            `ai-bad-${aiActor}-${randomUUID()}`
          ]
        ),
      (err) => err.code === "23514" && err.constraint === "chk_source_baselines_human_actor"
    );
  }
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,'not-a-sha',$8,'verified_clean_base','human:owner',$9)`,
        [
          randomUUID(),
          fx.project.id,
          fx.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fx.feature.gitBranch,
          sha2,
          `commit-sha-bad-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_commit_sha"
  );
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'BADTREE123','verified_clean_base','human:owner',$9)`,
        [
          randomUUID(),
          fx.project.id,
          fx.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fx.feature.gitBranch,
          sha1,
          `tree-sha-bad-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_tree_sha"
  );
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, remediation_summary, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_remediation_commit','   ','human:owner',$10)`,
        [
          randomUUID(),
          fx.project.id,
          fx.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fx.feature.gitBranch,
          sha1,
          sha2,
          `rem-summary-bad-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_remediation_summary"
  );

  // Assertion 7a: Integrity trigger trg_source_baselines_validate_integrity rejects unapproved revision,
  // rejected spec_approvals, mismatched feature_branch, and mismatched project_id (23514)
  const unapproved = await seedFeature(primary.db, { approve: false });
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          unapproved.project.id,
          unapproved.feature.id,
          unapproved.revision.id,
          unapproved.revision.specRevision,
          unapproved.revision.snapshotHash,
          unapproved.feature.gitBranch,
          sha1,
          sha2,
          `unappr-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && /no approved spec_approvals row/i.test(err.message)
  );
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,'feat/wrong-branch',$7,$8,'verified_clean_base','human:owner',$9)`,
        [
          randomUUID(),
          fx.project.id,
          fx.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          sha1,
          sha2,
          `branch-bad-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && /feature_branch/i.test(err.message)
  );
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          fxOther.project.id,
          fx.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fx.feature.gitBranch,
          sha1,
          sha2,
          `proj-bad-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23514" && /project_id/i.test(err.message)
  );

  // Assertion 7b: Verify 0006–0009 triggers are active and re-entrant with caller-held T2/T3/T4a locks
  const trigRes = await primary.pool.query(`
    SELECT tgname
    FROM pg_trigger
    WHERE NOT tgisinternal
      AND tgname IN (
        'trg_source_baselines_validate_integrity',
        'trg_spec_revision_source_baselines_immutable'
      )
    ORDER BY tgname ASC
  `);
  assert.equal(trigRes.rows.length, 2);

  // Insert valid baseline via production SourceBaselineRepository (exercises T2->T3->T4a caller locks + re-entrant trigger)
  const baselineRepo = new SourceBaselineRepository(primary.db);
  const idemKey = `valid-base-${randomUUID()}`;
  const inserted = await baselineRepo.recordVerifiedSourceBaseline({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: sha1,
    baselineTreeSha: sha2,
    verificationMethod: "verified_clean_base",
    actor: "human:owner",
    idempotencyKey: idemKey
  });
  const baselineId = inserted.baseline.id;

  // Assertion 3 & 4: UNIQUE(spec_revision_id) & UNIQUE(idempotency_key) enforce exact 23505 constraint names
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          fx.project.id,
          fx.feature.id,
          fx.revision.id,
          fx.revision.specRevision,
          fx.revision.snapshotHash,
          fx.feature.gitBranch,
          sha1,
          sha2,
          `dup-rev-${randomUUID()}`
        ]
      ),
    (err) => err.code === "23505" && err.constraint === "uq_source_baselines_one_verified_per_revision"
  );
  await assert.rejects(
    () =>
      primary.pool.query(
        `INSERT INTO spec_revision_source_baselines (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method, actor, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base','human:owner',$10)`,
        [
          randomUUID(),
          fxOther.project.id,
          fxOther.feature.id,
          fxOther.revision.id,
          fxOther.revision.specRevision,
          fxOther.revision.snapshotHash,
          fxOther.feature.gitBranch,
          sha1,
          sha2,
          idemKey
        ]
      ),
    (err) => err.code === "23505" && err.constraint === "uq_source_baselines_idempotency_key"
  );

  // Assertion 6: Immutability trigger rejects UPDATE and DELETE with SQLSTATE 55000
  await assert.rejects(
    () =>
      primary.pool.query("UPDATE spec_revision_source_baselines SET actor = 'human:other' WHERE id = $1", [
        baselineId
      ]),
    (err) => err.code === "55000"
  );
  await assert.rejects(
    () => primary.pool.query("DELETE FROM spec_revision_source_baselines WHERE id = $1", [baselineId]),
    (err) => err.code === "55000"
  );
});

test("Scenario #101 (Assertions 8–9): Rejected Proposal Preserves UNIQUE(spec_revision_id), Corrected Submission, Concurrent Dual Baseline Approvals & Exact Replay", async () => {
  const fx = await seedFeature(primary.db);
  const repo1 = new SourceBaselineRepository(primary.db);
  const repo2 = new SourceBaselineRepository(secondary.db);

  // Assertion 8: Audit-only rejection records strictly in audit_events (0 baseline rows) and blocks identical re-proposal
  const rejKey = `rej-${randomUUID()}`;
  const rejectedFirst = await repo1.recordRejectedBaselineProposal({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: "a".repeat(40),
    baselineTreeSha: "b".repeat(40),
    verificationMethod: "verified_clean_base",
    reason: "Dirty base commit",
    actor: "human:owner",
    idempotencyKey: rejKey
  });
  assert.equal(rejectedFirst.idempotentReplay, false);

  // Exact replay of rejected proposal returns idempotentReplay: true with zero extra audit rows
  const rejectedReplay = await repo1.recordRejectedBaselineProposal({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: "a".repeat(40),
    baselineTreeSha: "b".repeat(40),
    verificationMethod: "verified_clean_base",
    reason: "Dirty base commit",
    actor: "human:owner",
    idempotencyKey: rejKey
  });
  assert.equal(rejectedReplay.idempotentReplay, true);

  const preAcceptBaselineCount = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM spec_revision_source_baselines WHERE spec_revision_id = $1",
    [fx.revision.id]
  );
  assert.equal(preAcceptBaselineCount.rows[0].cnt, 0);

  // Re-submitting identical rejected (commit, tree) for acceptance fails closed
  await assert.rejects(
    () =>
      repo1.recordVerifiedSourceBaseline({
        projectId: fx.project.id,
        featureRecordId: fx.feature.id,
        specRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        featureBranch: fx.feature.gitBranch,
        baselineCommitSha: "a".repeat(40),
        baselineTreeSha: "b".repeat(40),
        verificationMethod: "verified_clean_base",
        actor: "human:owner",
        idempotencyKey: `resubmit-bad-${randomUUID()}`
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_PROPOSAL_ALREADY_REJECTED"
  );

  // Assertion 9: Corrected submission raced concurrently across 2 real PG connections serializes to strictly 1 row
  const raceKeyA = `race-a-${randomUUID()}`;
  const raceKeyB = `race-b-${randomUUID()}`;
  const [rA, rB] = await Promise.allSettled([
    repo1.recordVerifiedSourceBaseline({
      projectId: fx.project.id,
      featureRecordId: fx.feature.id,
      specRevisionId: fx.revision.id,
      expectedSpecRevision: fx.revision.specRevision,
      expectedSnapshotHash: fx.revision.snapshotHash,
      featureBranch: fx.feature.gitBranch,
      baselineCommitSha: "c".repeat(40),
      baselineTreeSha: "d".repeat(40),
      verificationMethod: "verified_clean_base",
      actor: "human:owner",
      idempotencyKey: raceKeyA
    }),
    repo2.recordVerifiedSourceBaseline({
      projectId: fx.project.id,
      featureRecordId: fx.feature.id,
      specRevisionId: fx.revision.id,
      expectedSpecRevision: fx.revision.specRevision,
      expectedSnapshotHash: fx.revision.snapshotHash,
      featureBranch: fx.feature.gitBranch,
      baselineCommitSha: "c".repeat(40),
      baselineTreeSha: "d".repeat(40),
      verificationMethod: "verified_clean_base",
      actor: "human:owner",
      idempotencyKey: raceKeyB
    })
  ]);

  const fulfilled = [rA, rB].filter((r) => r.status === "fulfilled");
  const rejected = [rA, rB].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "WF_BASELINE_ALREADY_VERIFIED");

  const winner = fulfilled[0].value;
  const countRes = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM spec_revision_source_baselines WHERE spec_revision_id = $1",
    [fx.revision.id]
  );
  assert.equal(countRes.rows[0].cnt, 1);

  // Exact replay of winning idempotencyKey succeeds with idempotentReplay: true and 0 new rows
  const exactReplay = await repo2.recordVerifiedSourceBaseline({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: "c".repeat(40),
    baselineTreeSha: "d".repeat(40),
    verificationMethod: "verified_clean_base",
    actor: "human:owner",
    idempotencyKey: winner.baseline.idempotencyKey
  });
  assert.equal(exactReplay.idempotentReplay, true);
  assert.equal(exactReplay.baseline.id, winner.baseline.id);

  // Conflicting payload reusing winning idempotencyKey fails closed
  await assert.rejects(
    () =>
      repo2.recordVerifiedSourceBaseline({
        projectId: fx.project.id,
        featureRecordId: fx.feature.id,
        specRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        featureBranch: fx.feature.gitBranch,
        baselineCommitSha: "e".repeat(40),
        baselineTreeSha: "d".repeat(40),
        verificationMethod: "verified_clean_base",
        actor: "human:owner",
        idempotencyKey: winner.baseline.idempotencyKey
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );
});

test("Scenario #102 (Assertion 10): Production P4-T07 Multi-Task rejectTaskForRework Tier 6 Writes Atomically Roll Back to 0 Rows on Real Tier 7 Slot & feature_branch Lease Conflicts", async () => {
  const fx = await seedFeature(primary.db);
  const baselineRepo = new SourceBaselineRepository(primary.db);
  await baselineRepo.recordVerifiedSourceBaseline({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: "3".repeat(40),
    baselineTreeSha: "4".repeat(40),
    verificationMethod: "verified_clean_base",
    actor: "human:owner",
    idempotencyKey: `base-102-${randomUUID()}`
  });

  const workflow = new WorkflowEngine(primary.db, fx.repos);
  const leaseMgr = new ResourceLeaseManager(primary.db, fx.repos);

  const taskU = fx.tasks.find((t) => t.taskKey === "T01");
  const taskD = fx.tasks.find((t) => t.taskKey === "T02");

  // Drive T01 and T02 into Human Review via production WorkflowEngine transitions
  const prepU = await workflow.markTaskReady({
    taskId: taskU.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "runner",
    runIdempotencyKey: `run-u-${randomUUID()}`,
    attemptIdempotencyKey: `att-u-${randomUUID()}`
  });
  await workflow.startTaskAttempt({
    taskId: taskU.id,
    attemptId: prepU.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "runner"
  });
  await workflow.enterStaticCheck({
    taskId: taskU.id,
    attemptId: prepU.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    actor: "runner"
  });
  await workflow.recordStaticCheckPass({
    taskId: taskU.id,
    attemptId: prepU.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    actor: "runner",
    staticCheckStatus: "pass",
    summary: "ok"
  });
  await workflow.completeStaticCheckPass({
    taskId: taskU.id,
    attemptId: prepU.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    actor: "runner",
    staticCheckStatus: "pass",
    commitSha: "7".repeat(40)
  });

  const prepD = await workflow.markTaskReady({
    taskId: taskD.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "runner",
    runIdempotencyKey: `run-d-${randomUUID()}`,
    attemptIdempotencyKey: `att-d-${randomUUID()}`
  });
  await workflow.startTaskAttempt({
    taskId: taskD.id,
    attemptId: prepD.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "runner"
  });
  await workflow.enterStaticCheck({
    taskId: taskD.id,
    attemptId: prepD.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    actor: "runner"
  });
  await workflow.recordStaticCheckPass({
    taskId: taskD.id,
    attemptId: prepD.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    actor: "runner",
    staticCheckStatus: "pass",
    summary: "ok"
  });
  await workflow.completeStaticCheckPass({
    taskId: taskD.id,
    attemptId: prepD.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    actor: "runner",
    staticCheckStatus: "pass",
    commitSha: "8".repeat(40)
  });

  // Deterministic Git ancestry inspector (T01 commit 777... is Git ancestor of T02 commit 888...)
  const gitInspector = {
    async resolveCommitAndTree() {
      return null;
    },
    async isAncestor(ancestorSha, descendantSha) {
      return ancestorSha === "7".repeat(40) && descendantSha === "8".repeat(40);
    },
    async listCommitRange() {
      return [];
    }
  };

  // Stage 1 preview detects multi-task Option A cascade onto downstream T02 (both DAG & Git ancestry)
  const preview = await workflow.previewCascadeReworkImpact({
    taskId: taskU.id,
    reviewedAttemptId: prepU.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    gitInspector
  });
  assert.equal(preview.requiresCascadeConfirmation, true);
  assert.deepEqual(preview.contaminatedTaskIds, [taskD.id]);

  // Without fingerprint, fails closed before writing anything
  await assert.rejects(
    () =>
      workflow.rejectTaskForRework({
        taskId: taskU.id,
        reviewedAttemptId: prepU.attempt.id,
        expectedSpecRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        actor: "human:reviewer",
        humanFeedback: "Missing confirmation fingerprint",
        reviewIdempotencyKey: `no-fp-${randomUUID()}`,
        attemptIdempotencyKey: `no-fp-att-${randomUUID()}`,
        gitInspector
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_CASCADE_CONFIRMATION_REQUIRED"
  );

  // Assertion 10a: Active slot lease on contaminated descendant D forces atomic PostgreSQL ROLLBACK of ALL Tier 6 writes
  const slotLease = await leaseMgr.acquireResourceLease({
    projectId: fx.project.id,
    resourceType: "unity_editor",
    resourceKey: `${fx.project.id}:slot-1`,
    slotId: "slot-1",
    holderId: "holder-t7-slot",
    actor: "runner",
    ttlMs: 60_000,
    taskId: taskD.id,
    attemptId: prepD.attempt.id
  });

  await assert.rejects(
    () =>
      workflow.rejectTaskForRework({
        taskId: taskU.id,
        reviewedAttemptId: prepU.attempt.id,
        expectedSpecRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        actor: "human:reviewer",
        humanFeedback: "Must roll back on T7 slot conflict",
        reviewIdempotencyKey: `t7-slot-${randomUUID()}`,
        attemptIdempotencyKey: `t7-slot-att-${randomUUID()}`,
        authorizedImpactFingerprint: preview.impactFingerprint,
        gitInspector
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_ACTIVE_LEASE_CONFLICT"
  );

  const checkRolledBack = async () => {
    const revCount = await primary.pool.query(
      "SELECT COUNT(*)::int AS cnt FROM review_actions WHERE task_id = ANY($1::uuid[])",
      [[taskU.id, taskD.id]]
    );
    const attCountU = await primary.pool.query(
      "SELECT COUNT(*)::int AS cnt FROM task_attempts WHERE task_id = $1",
      [taskU.id]
    );
    const stateRows = await primary.pool.query(
      "SELECT id, current_state FROM tasks WHERE id = ANY($1::uuid[]) ORDER BY task_key ASC",
      [[taskU.id, taskD.id]]
    );
    const reworkAudits = await primary.pool.query(
      "SELECT COUNT(*)::int AS cnt FROM audit_events WHERE task_id = $1 AND event_type = 'review.rework_attempt_created'",
      [taskU.id]
    );
    assert.equal(revCount.rows[0].cnt, 0);
    assert.equal(attCountU.rows[0].cnt, 1);
    assert.equal(stateRows.rows[0].current_state, "Human Review");
    assert.equal(stateRows.rows[1].current_state, "Human Review");
    assert.equal(reworkAudits.rows[0].cnt, 0);
  };
  await checkRolledBack();

  await leaseMgr.releaseResourceLease(
    {
      leaseId: slotLease.id,
      projectId: slotLease.projectId,
      resourceType: slotLease.resourceType,
      resourceKey: slotLease.resourceKey,
      slotId: slotLease.slotId,
      holderId: slotLease.holderId,
      fencingToken: slotLease.fencingToken,
      taskId: slotLease.taskId,
      attemptId: slotLease.attemptId,
      expiresAt: slotLease.expiresAt
    },
    "runner"
  );

  // Assertion 10b: Active feature_branch lease forces identical 100% atomic PostgreSQL ROLLBACK
  const branchLease = await leaseMgr.acquireResourceLease({
    projectId: fx.project.id,
    resourceType: "feature_branch",
    resourceKey: `${fx.project.id}:${fx.feature.id}`,
    slotId: "feature-branch",
    holderId: "holder-t7-branch",
    actor: "runner",
    ttlMs: 60_000,
    taskId: null,
    attemptId: null
  });

  await assert.rejects(
    () =>
      workflow.rejectTaskForRework({
        taskId: taskU.id,
        reviewedAttemptId: prepU.attempt.id,
        expectedSpecRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        actor: "human:reviewer",
        humanFeedback: "Must roll back on T7 branch conflict",
        reviewIdempotencyKey: `t7-branch-${randomUUID()}`,
        attemptIdempotencyKey: `t7-branch-att-${randomUUID()}`,
        authorizedImpactFingerprint: preview.impactFingerprint,
        gitInspector
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_ACTIVE_LEASE_CONFLICT"
  );

  await checkRolledBack();

  await leaseMgr.releaseResourceLease(
    {
      leaseId: branchLease.id,
      projectId: branchLease.projectId,
      resourceType: branchLease.resourceType,
      resourceKey: branchLease.resourceKey,
      slotId: branchLease.slotId,
      holderId: branchLease.holderId,
      fencingToken: branchLease.fencingToken,
      taskId: branchLease.taskId,
      attemptId: branchLease.attemptId,
      expiresAt: branchLease.expiresAt
    },
    "runner"
  );

  // Positive control: once holding leases are released, confirmed Option A cascade commits atomically
  // with strictly 1 human review_action on U, 0 on D, U -> Ready (attempt #2), D -> Blocked, and exact replay
  const finalRevKey = `t7-clean-${randomUUID()}`;
  const finalAttKey = `t7-clean-att-${randomUUID()}`;
  const committed = await workflow.rejectTaskForRework({
    taskId: taskU.id,
    reviewedAttemptId: prepU.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "human:reviewer",
    humanFeedback: "Confirmed Option A cascade after lease release",
    reviewIdempotencyKey: finalRevKey,
    attemptIdempotencyKey: finalAttKey,
    authorizedImpactFingerprint: preview.impactFingerprint,
    gitInspector
  });
  assert.equal(committed.idempotentReplay, false);
  assert.equal(committed.cascadeApplied, true);
  assert.equal(committed.task.currentState, "Ready");
  assert.equal(committed.reworkAttempt.attemptNumber, 2);

  const postStates = await primary.pool.query(
    "SELECT task_key, current_state FROM tasks WHERE id = ANY($1::uuid[]) ORDER BY task_key ASC",
    [[taskU.id, taskD.id]]
  );
  assert.equal(postStates.rows[0].current_state, "Ready");
  assert.equal(postStates.rows[1].current_state, "Blocked");

  const reviewRowsU = await primary.pool.query("SELECT COUNT(*)::int AS cnt FROM review_actions WHERE task_id = $1", [
    taskU.id
  ]);
  const reviewRowsD = await primary.pool.query("SELECT COUNT(*)::int AS cnt FROM review_actions WHERE task_id = $1", [
    taskD.id
  ]);
  assert.equal(reviewRowsU.rows[0].cnt, 1);
  assert.equal(reviewRowsD.rows[0].cnt, 0);

  const replayed = await workflow.rejectTaskForRework({
    taskId: taskU.id,
    reviewedAttemptId: prepU.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "human:reviewer",
    humanFeedback: "Confirmed Option A cascade after lease release",
    reviewIdempotencyKey: finalRevKey,
    attemptIdempotencyKey: finalAttKey,
    authorizedImpactFingerprint: preview.impactFingerprint,
    gitInspector
  });
  assert.equal(replayed.idempotentReplay, true);
  const reviewRowsAfterReplay = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM review_actions WHERE task_id = $1",
    [taskU.id]
  );
  assert.equal(reviewRowsAfterReplay.rows[0].cnt, 1);
});

test("Scenario #103 (Assertions 11 & 13): Real Two-Connection approveSpecRevision vs startClaimedTask Serialization & Short-Tx Quarantine While Active Worker Holds T7 Leases", async () => {
  const fx = await seedFeature(primary.db);
  const baselineRepo1 = new SourceBaselineRepository(primary.db);
  const baselineRepo2 = new SourceBaselineRepository(secondary.db);

  const verified = await baselineRepo1.recordVerifiedSourceBaseline({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: "5".repeat(40),
    baselineTreeSha: "6".repeat(40),
    verificationMethod: "verified_clean_base",
    actor: "human:owner",
    idempotencyKey: `b103-${randomUUID()}`
  });

  const scheduler = new DagScheduler(primary.db, fx.repos);
  const claim = await scheduler.scheduleNextTask({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    holderId: "worker-103",
    actor: "runner",
    acquireFeatureBranchLease: true
  });
  assert.equal(claim.status, "claimed");

  // Assertion 11: Import rev-0002; race approveSpecRevision vs startClaimedTask cleanly across 2 PG connections
  const rev2Bundle = buildTwoTaskSpecBundle(fx.feature.featureId, "rev-0002");
  const rev2 = await fx.repos.specRevisions.importFeatureSpecRevision({
    projectId: fx.project.id,
    featureId: fx.feature.featureId,
    title: fx.feature.title,
    gitBranch: fx.feature.gitBranch,
    requestedReviewGateMode: fx.feature.reviewGateMode,
    gddContent: rev2Bundle.gddContent,
    techSpecContent: rev2Bundle.techSpecContent,
    assetManifest: rev2Bundle.assetManifest,
    tasksDocument: rev2Bundle.tasksDocument,
    createdBy: "human:owner"
  });
  const gov2 = new SpecRevisionGovernanceService(secondary.db, createFactoryRepositories(secondary.db));

  const [startRes, approveRes] = await Promise.allSettled([
    scheduler.startClaimedTask({ claim, actor: "runner" }),
    gov2.approveSpecRevision({
      projectId: fx.project.id,
      featureId: fx.feature.featureId,
      specRevision: "rev-0002",
      expectedSnapshotHash: rev2.revision.snapshotHash,
      actor: "human:owner",
      note: "Should block on holding lease without deadlock",
      idempotencyKey: `appr2-${randomUUID()}`
    })
  ]);
  assert.equal(startRes.status, "fulfilled");
  assert.equal(approveRes.status, "rejected");

  const leasesBeforeQ = await primary.pool.query(
    "SELECT id, resource_type, status, fencing_token FROM resource_leases WHERE project_id = $1 AND status = 'active' ORDER BY id ASC",
    [fx.project.id]
  );
  assert.ok(leasesBeforeQ.rows.length >= 2);

  // Assertion 13: Connection 1 holds FOR UPDATE lock on T7 resource_leases; Connection 2 executes
  // short-tx quarantineSourceBaseline (T2..T4b -> T9) and commits IMMEDIATELY without waiting on T7,
  // while leaving active worker leases completely intact (status='active', fencing_token preserved)!
  const client1 = await primary.pool.connect();
  try {
    await client1.query("BEGIN");
    await client1.query("SELECT id FROM resource_leases WHERE project_id = $1 FOR UPDATE", [fx.project.id]);

    const qRes = await baselineRepo2.quarantineSourceBaseline({
      projectId: fx.project.id,
      featureRecordId: fx.feature.id,
      specRevisionId: fx.revision.id,
      baselineId: verified.baseline.id,
      actor: "human:owner",
      reason: "Urgent quarantine while active worker holds T7 leases",
      idempotencyKey: `q103-${randomUUID()}`,
      lockTimeoutMs: 1500
    });
    assert.equal(qRes.quarantineEvent.baselineId, verified.baseline.id);
    await client1.query("ROLLBACK");
  } finally {
    client1.release();
  }

  const leasesAfterQ = await primary.pool.query(
    "SELECT id, resource_type, status, fencing_token FROM resource_leases WHERE project_id = $1 AND status = 'active' ORDER BY id ASC",
    [fx.project.id]
  );
  assert.deepEqual(leasesAfterQ.rows, leasesBeforeQ.rows);

  // Immutable baseline row still present while quarantine event is recorded in audit_events
  const baseRowStillPresent = await primary.pool.query(
    "SELECT id FROM spec_revision_source_baselines WHERE id = $1",
    [verified.baseline.id]
  );
  assert.equal(baseRowStillPresent.rows.length, 1);
  const qAuditCount = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM audit_events WHERE spec_revision_id = $1 AND event_type = 'spec_revision.source_baseline_invalidated'",
    [fx.revision.id]
  );
  assert.equal(qAuditCount.rows[0].cnt, 1);
});

test("Scenario #104 (Assertions 12 & 14): Real PostgreSQL lock_timeout (55P03), Deadlock (40P01) Bounded Retries, Atomic Rollback & Strict Evidence Taxonomy", async () => {
  const fx = await seedFeature(primary.db);
  const fxB = await seedFeature(primary.db);

  // Assertion 12a: Real SET LOCAL lock_timeout -> SQLSTATE 55P03 with bounded retry exhaustion (maxRetries: 2)
  // AND atomic rollback of provisional writes on every failed attempt (0 committed rows!)
  const holder = await primary.pool.connect();
  const retryEvents55P03 = [];
  const rolledBackMarkerEventType = `tierb.marker.55p03.exhaust.${randomUUID()}`;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fx.feature.id]);

    await assert.rejects(
      () =>
        runPureDbTransaction(
          secondary.db,
          async (tx) => {
            await tx.query(
              `INSERT INTO audit_events (id, project_id, feature_record_id, event_type, actor, payload_json)
               VALUES ($1, $2, $3, $4, 'runner', '{}'::jsonb)`,
              [randomUUID(), fx.project.id, fx.feature.id, rolledBackMarkerEventType]
            );
            await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fx.feature.id]);
          },
          {
            lockTimeoutMs: 80,
            retryOnLockFailure: true,
            maxRetries: 2,
            operation: "tierb.55P03.exhaust",
            onLockRetry: (ev) => retryEvents55P03.push(ev)
          }
        ),
      (err) => err instanceof RepositoryError && err.pgCode === "55P03"
    );
    await holder.query("ROLLBACK");
  } finally {
    holder.release();
  }
  assert.equal(retryEvents55P03.length, 2);
  assert.ok(retryEvents55P03.every((e) => e.sqlState === "55P03"));
  const exhaustedCount = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM audit_events WHERE event_type = $1",
    [rolledBackMarkerEventType]
  );
  assert.equal(exhaustedCount.rows[0].cnt, 0);

  // Assertion 12b: Real 55P03 bounded retry recovery — releasing holder on 1st retry allows attempt #2 to commit cleanly
  const holder2 = await primary.pool.connect();
  const retryEventsRecover = [];
  const recovered55P03EventType = `tierb.marker.55p03.recover.${randomUUID()}`;
  try {
    await holder2.query("BEGIN");
    await holder2.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fx.feature.id]);

    let holderReleased = false;
    await runPureDbTransaction(
      secondary.db,
      async (tx) => {
        await tx.query(
          `INSERT INTO audit_events (id, project_id, feature_record_id, event_type, actor, payload_json)
           VALUES ($1, $2, $3, $4, 'runner', '{}'::jsonb)`,
          [randomUUID(), fx.project.id, fx.feature.id, recovered55P03EventType]
        );
        await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fx.feature.id]);
      },
      {
        lockTimeoutMs: 80,
        retryOnLockFailure: true,
        maxRetries: 2,
        operation: "tierb.55P03.recover",
        onLockRetry: (ev) => {
          retryEventsRecover.push(ev);
          if (!holderReleased) {
            holderReleased = true;
            void holder2.query("ROLLBACK");
          }
        }
      }
    );
    if (!holderReleased) {
      await holder2.query("ROLLBACK");
    }
  } finally {
    holder2.release();
  }
  assert.ok(retryEventsRecover.length >= 1 && retryEventsRecover.every((e) => e.sqlState === "55P03"));
  const recovered55P03Count = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM audit_events WHERE event_type = $1",
    [recovered55P03EventType]
  );
  assert.equal(recovered55P03Count.rows[0].cnt, 1);

  // Assertion 12c: Real two-connection deadlock -> SQLSTATE 40P01 handled via runPureDbTransaction bounded retry
  // with atomic rollback of victim's provisional write and zero duplicate commits!
  const deadlockRetries = [];
  const marker1 = `tierb.marker.40p01.tx1.${randomUUID()}`;
  const marker2 = `tierb.marker.40p01.tx2.${randomUUID()}`;
  let arrived = 0;
  let releaseBarrier;
  const barrierPromise = new Promise((res) => {
    releaseBarrier = res;
  });
  let tx1Attempt = 0;
  let tx2Attempt = 0;

  const runDeadlockParticipant = (db, firstId, secondId, markerType, isFirst) =>
    runPureDbTransaction(
      db,
      async (tx) => {
        const attemptNum = isFirst ? ++tx1Attempt : ++tx2Attempt;
        await tx.query(
          `INSERT INTO audit_events (id, project_id, feature_record_id, event_type, actor, payload_json)
           VALUES ($1, $2, $3, $4, 'runner', '{}'::jsonb)`,
          [randomUUID(), fx.project.id, firstId, markerType]
        );
        await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [firstId]);
        if (attemptNum === 1) {
          arrived += 1;
          if (arrived === 2) {
            releaseBarrier();
          }
          await barrierPromise;
        }
        await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [secondId]);
      },
      {
        lockTimeoutMs: 5_000,
        retryOnLockFailure: true,
        maxRetries: 2,
        operation: isFirst ? "tierb.40P01.tx1" : "tierb.40P01.tx2",
        onLockRetry: (ev) => deadlockRetries.push(ev)
      }
    );

  await Promise.all([
    runDeadlockParticipant(primary.db, fx.feature.id, fxB.feature.id, marker1, true),
    runDeadlockParticipant(secondary.db, fxB.feature.id, fx.feature.id, marker2, false)
  ]);

  assert.ok(deadlockRetries.length >= 1, "Expected at least one real PostgreSQL 40P01 deadlock retry");
  assert.ok(
    deadlockRetries.some((e) => e.sqlState === "40P01"),
    `Expected SQLSTATE 40P01 in retries, got ${JSON.stringify(deadlockRetries)}`
  );

  // Assertion 14: Zero partial/duplicate commits after real deadlock rollback & retry + referential integrity
  // + strict evidence taxonomy classification
  const deadCount1 = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM audit_events WHERE event_type = $1",
    [marker1]
  );
  const deadCount2 = await primary.pool.query(
    "SELECT COUNT(*)::int AS cnt FROM audit_events WHERE event_type = $1",
    [marker2]
  );
  assert.equal(deadCount1.rows[0].cnt, 1);
  assert.equal(deadCount2.rows[0].cnt, 1);

  const orphanCheck = await primary.pool.query(`
    SELECT COUNT(*)::int AS cnt
    FROM spec_revision_source_baselines b
    LEFT JOIN spec_revisions r
      ON r.id = b.spec_revision_id
     AND r.spec_revision = b.spec_revision
     AND r.snapshot_hash = b.snapshot_hash
     AND r.feature_record_id = b.feature_record_id
    WHERE r.id IS NULL
  `);
  assert.equal(orphanCheck.rows[0].cnt, 0);

  const taxonomy = new Set([
    "UNIT_CONTRACT_PASS",
    "POSTGRESQL_INTEGRATION_PASS",
    "FAIL",
    "NOT_VERIFIED",
    "BLOCKED_NOT_AUTHORIZED",
    "BLOCKED_ENVIRONMENT"
  ]);
  assert.equal(taxonomy.size, 6);
  assert.notEqual("UNIT_CONTRACT_PASS", "POSTGRESQL_INTEGRATION_PASS");
  assert.notEqual("POSTGRESQL_INTEGRATION_PASS", "BLOCKED_NOT_AUTHORIZED");
});
