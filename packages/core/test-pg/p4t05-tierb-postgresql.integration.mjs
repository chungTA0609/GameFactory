import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import {
  applyMigrations,
  ChildProcessGitRunner,
  computeSpecArtifactDigests,
  createFactoryRepositories,
  createGitSourceBaselineInspector,
  DagScheduler,
  discoverMigrations,
  evaluateEffectiveSourceLineage,
  FixedWorktreeManager,
  inspectMigrationStatus,
  PostgresDatabase,
  RepositoryError,
  ResourceLeaseManager,
  runPureDbTransaction,
  SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  SourceBaselineRepository,
  SourceBaselineVerificationService,
  SpecRevisionGovernanceService,
  WorkflowEngine,
  WorkflowError
} from "../dist/index.js";
import {
  parseCliArgs,
  runSpecBootstrapBaselineAction,
  runSpecInvalidateBaselineAction,
  runSpecVerifyBaselineAction
} from "../../../apps/cli/dist/index.js";

/**
 * P4-T05 Tier B Real Isolated PostgreSQL Integration Suite (`P4-T05-TIERB-POSTGRESQL-001`)
 *
 * Covers `P4-CLOSE-V01` Scenarios #100–#104 + Phase 5 Complete P4-T05 End-to-End Verification
 * against an exclusively test-owned, freshly initialized, isolated local PostgreSQL instance.
 *
 * NEVER runs against non-local, shared, staging, or production databases; requires explicit
 * `GF_TIERB_PG_*` variables provisioned by `scripts/run-p4t05-tierb-pg-tests.mjs`.
 */

function requireTierBEnv() {
  const host = process.env.GF_TIERB_PG_HOST;
  const port = Number(process.env.GF_TIERB_PG_PORT);
  const user = process.env.GF_TIERB_PG_USER;
  const password = process.env.GF_TIERB_PG_PASSWORD;
  const database = process.env.GF_TIERB_PG_DATABASE;
  const no0009Database = process.env.GF_TIERB_PG_NO0009_DATABASE;
  const runId = process.env.GF_TIERB_RUN_ID;
  const serverVersion = process.env.GF_TIERB_SERVER_VERSION ?? "unknown";

  if (host !== "127.0.0.1") {
    throw new Error(`REFUSED: Tier B tests require loopback 127.0.0.1 host (got "${String(host)}").`);
  }
  if (!Number.isInteger(port) || port <= 0 || !user || !password || !database || !no0009Database || !runId) {
    throw new Error("REFUSED: Missing isolated GF_TIERB_PG_* environment variables. Run via scripts/run-p4t05-tierb-pg-tests.mjs.");
  }

  return { host, port, user, password, database, no0009Database, runId, serverVersion };
}

const PG_ENV = requireTierBEnv();

function createPgPool(database = PG_ENV.database, max = 10) {
  return new Pool({
    host: PG_ENV.host,
    port: PG_ENV.port,
    user: PG_ENV.user,
    password: PG_ENV.password,
    database,
    max,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000
  });
}

function createPgDb(database = PG_ENV.database, max = 10) {
  const pool = createPgPool(database, max);
  return { pool, db: new PostgresDatabase(pool) };
}

const primary = createPgDb(PG_ENV.database, 16);
const secondary = createPgDb(PG_ENV.database, 8);
const no0009 = createPgDb(PG_ENV.no0009Database, 4);

test.after(async () => {
  await Promise.allSettled([primary.db.close(), secondary.db.close(), no0009.db.close()]);
});

function buildSpecBundle(featureId, specRevision, taskKey = "T01") {
  const gddContent = `---\nschema_version: "1.0"\ndoc_type: "gdd"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# GDD ${featureId} ${specRevision}\n`;
  const techSpecContent = `---\nschema_version: "1.0"\ndoc_type: "tech_spec"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# Tech Spec ${featureId} ${specRevision}\n`;
  const assetManifest = {
    schema_version: "1.0",
    feature_id: featureId,
    spec_revision: specRevision,
    assets: []
  };
  const tasksDocument = {
    schema_version: "1.0",
    feature_id: featureId,
    spec_revision: specRevision,
    review_gate_mode: "per_task",
    tasks: [
      {
        id: taskKey,
        title: `Task ${taskKey}`,
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        depends_on: [],
        scope: ["Assets/Scripts/Core/Feature.cs"],
        max_tokens: 4000,
        max_turns: 4,
        compile_retries: 2,
        acceptance: ["Compiles cleanly"],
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

async function seedProjectFeatureRevision(db, options = {}) {
  const repos = createFactoryRepositories(db);
  const suffix = randomUUID().slice(0, 8);
  const projectKey = options.projectKey ?? `proj-${suffix}`;
  const featureId = options.featureId ?? `feat-${suffix}`;
  const gitBranch = options.gitBranch ?? `feat/${featureId}`;
  const specRevision = options.specRevision ?? "rev-0001";
  const repoRoot = options.repoRoot ?? "D:/disposable/repo";

  const project =
    options.existingProject ??
    (await repos.projects.createProject({
      projectKey,
      name: `Project ${projectKey}`,
      repoRoot,
      unityProjectPath: `${repoRoot}/unity`,
      unityEditorVersion: "6000.3.28f1",
      defaultReviewGateMode: options.reviewGateMode ?? "per_task"
    }));

  const bundle = buildSpecBundle(featureId, specRevision, options.taskKey ?? "T01");
  const imported = await repos.specRevisions.importFeatureSpecRevision({
    projectId: project.id,
    featureId,
    title: `Feature ${featureId}`,
    gitBranch,
    requestedReviewGateMode: options.reviewGateMode ?? "per_task",
    gddContent: bundle.gddContent,
    techSpecContent: bundle.techSpecContent,
    assetManifest: bundle.assetManifest,
    tasksDocument: bundle.tasksDocument,
    createdBy: "human-owner"
  });

  let approval = null;
  if (options.approve !== false) {
    const governance = new SpecRevisionGovernanceService(db, repos);
    const approvedRes = await governance.approveSpecRevision({
      projectId: project.id,
      featureId,
      specRevision,
      expectedSnapshotHash: imported.revision.snapshotHash,
      actor: "human-owner",
      note: "Tier B test fixture approval",
      idempotencyKey: `spec-appr-${randomUUID()}`
    });
    approval = approvedRes.approval;
  }

  const feature = await repos.projects.getFeatureById(imported.feature.id);
  const tasks = await repos.tasks.listTasksBySpecRevision(imported.revision.id);
  return { repos, project, feature, revision: imported.revision, approval, tasks, bundle };
}

function createDisposableGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "gf-p4t05-tierb-git-"));
  const run = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();

  run(["init", "-b", "main"]);
  run(["config", "user.name", "Factory TierB Test"]);
  run(["config", "user.email", "factory-tierb@example.com"]);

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

const SHA_1 = "1".repeat(40);
const TREE_1 = "a".repeat(40);
const SHA_2 = "2".repeat(40);
const TREE_2 = "b".repeat(40);
const SHA_3 = "3".repeat(40);
const TREE_3 = "c".repeat(40);

// =============================================================================
// SCENARIO GROUP #100 — Real PostgreSQL Migration 0009 DDL, Keys, Constraints & Triggers
// =============================================================================
test("Tier B Scenario #100 [POSTGRESQL_INTEGRATION_PASS]: migrations 0001..0009 apply cleanly and enforce exact table, composite FKs, UNIQUEs, CHECKs, integrity trigger (23514), and immutability trigger (55000)", async () => {
  // 1. Apply migrations 0001..0009 via production applyMigrations()
  const applyRes = await applyMigrations(primary.db);
  assert.deepEqual(applyRes.applied, [
    "0001_initial_factory_schema",
    "0002_lease_fencing_and_recovery",
    "0003_nullable_usage_metrics",
    "0004_spec_revision_governance",
    "0005_artifacts_and_release_gates",
    "0006_scoped_leases_and_release_integrity",
    "0007_release_signing_chain_integrity",
    "0008_restore_release_integrity_error_semantics",
    "0009_spec_revision_source_baselines"
  ]);
  assert.equal(applyRes.skipped.length, 0);

  // Re-applying is strictly idempotent
  const reapplyRes = await applyMigrations(primary.db);
  assert.equal(reapplyRes.applied.length, 0);
  assert.equal(reapplyRes.skipped.length, 9);

  // inspectMigrationStatus confirms upToDate=true and zero checksum mismatches
  const status = await inspectMigrationStatus(primary.db);
  assert.equal(status.upToDate, true);
  assert.equal(status.missingVersions.length, 0);
  assert.equal(status.checksumMismatches.length, 0);

  // Zero automatic backfill rows
  const countRes = await primary.db.query("SELECT COUNT(*)::int AS cnt FROM spec_revision_source_baselines");
  assert.equal(countRes.rows[0].cnt, 0);

  // 2. Verify exact 15 columns from information_schema.columns
  const colsRes = await primary.db.query(
    `
    SELECT column_name, data_type, udt_name, is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'spec_revision_source_baselines'
    ORDER BY ordinal_position ASC
    `
  );
  assert.deepEqual(
    colsRes.rows.map((r) => r.column_name),
    [
      "id",
      "project_id",
      "feature_record_id",
      "spec_revision_id",
      "spec_revision",
      "snapshot_hash",
      "feature_branch",
      "baseline_commit_sha",
      "baseline_tree_sha",
      "verification_method",
      "remediation_summary",
      "resolved_invalidation_ids_json",
      "actor",
      "idempotency_key",
      "verified_at"
    ]
  );

  // Verify named constraints & triggers exist in pg_catalog
  const consRes = await primary.db.query(
    `
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'spec_revision_source_baselines'::regclass
    `
  );
  const conNames = new Set(consRes.rows.map((r) => r.conname));
  for (const expected of [
    "fk_source_baselines_exact_revision",
    "fk_source_baselines_feature_revision",
    "uq_source_baselines_one_verified_per_revision",
    "uq_source_baselines_idempotency_key",
    "chk_source_baselines_snapshot_sha256",
    "chk_source_baselines_commit_sha",
    "chk_source_baselines_tree_sha",
    "chk_source_baselines_branch_nonempty",
    "chk_source_baselines_method",
    "chk_source_baselines_remediation_summary",
    "chk_source_baselines_resolved_array",
    "chk_source_baselines_human_actor",
    "chk_source_baselines_idempotency_nonempty"
  ]) {
    assert.ok(conNames.has(expected), `Missing constraint ${expected} in pg_constraint`);
  }

  const trigRes = await primary.db.query(
    `
    SELECT tgname
    FROM pg_trigger
    WHERE tgrelid = 'spec_revision_source_baselines'::regclass AND NOT tgisinternal
    `
  );
  const trigNames = new Set(trigRes.rows.map((r) => r.tgname));
  assert.ok(trigNames.has("trg_source_baselines_validate_integrity"));
  assert.ok(trigNames.has("trg_spec_revision_source_baselines_immutable"));

  // Seed fixtures for positive + negative PostgreSQL constraint & trigger tests
  const fx1 = await seedProjectFeatureRevision(primary.db);
  const fx2 = await seedProjectFeatureRevision(primary.db);
  const fxUnapproved = await seedProjectFeatureRevision(primary.db, { approve: false });
  const fxRejected = await seedProjectFeatureRevision(primary.db, { approve: false });
  await fxRejected.repos.specRevisions.recordSpecApproval({
    projectId: fxRejected.project.id,
    featureRecordId: fxRejected.feature.id,
    specRevisionId: fxRejected.revision.id,
    expectedSpecRevision: fxRejected.revision.specRevision,
    expectedSnapshotHash: fxRejected.revision.snapshotHash,
    decision: "rejected",
    actor: "human-owner",
    note: "Spec rejected in test",
    idempotencyKey: `spec-rej-${randomUUID()}`
  });

  const insertRaw = (overrides = {}) => {
    const row = {
      id: randomUUID(),
      project_id: fx1.project.id,
      feature_record_id: fx1.feature.id,
      spec_revision_id: fx1.revision.id,
      spec_revision: fx1.revision.specRevision,
      snapshot_hash: fx1.revision.snapshotHash,
      feature_branch: fx1.feature.gitBranch,
      baseline_commit_sha: SHA_1,
      baseline_tree_sha: TREE_1,
      verification_method: "verified_clean_base",
      remediation_summary: null,
      resolved_invalidation_ids_json: "[]",
      actor: "human-owner",
      idempotency_key: `raw-idem-${randomUUID()}`,
      ...overrides
    };
    return primary.pool.query(
      `
      INSERT INTO spec_revision_source_baselines (
        id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
        feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method,
        remediation_summary, resolved_invalidation_ids_json, actor, idempotency_key
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)
      RETURNING *
      `,
      [
        row.id,
        row.project_id,
        row.feature_record_id,
        row.spec_revision_id,
        row.spec_revision,
        row.snapshot_hash,
        row.feature_branch,
        row.baseline_commit_sha,
        row.baseline_tree_sha,
        row.verification_method,
        row.remediation_summary,
        row.resolved_invalidation_ids_json,
        row.actor,
        row.idempotency_key
      ]
    );
  };

  // 3. Negative CHECK constraint tests (SQLSTATE 23514)
  for (const aiActor of ["ai", "llm", "bot", "agent", "codex", "antigravity", "system", "auto", "  CODEX  ", ""]) {
    await assert.rejects(
      () => insertRaw({ actor: aiActor }),
      (err) => err.code === "23514" && err.constraint === "chk_source_baselines_human_actor"
    );
  }
  await assert.rejects(
    () => insertRaw({ baseline_commit_sha: "Z".repeat(40) }),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_commit_sha"
  );
  await assert.rejects(
    () => insertRaw({ baseline_tree_sha: "1234" }),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_tree_sha"
  );
  await assert.rejects(
    () => insertRaw({ verification_method: "invalid_method" }),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_method"
  );
  await assert.rejects(
    () => insertRaw({ verification_method: "verified_remediation_commit", remediation_summary: "   " }),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_remediation_summary"
  );
  await assert.rejects(
    () => insertRaw({ resolved_invalidation_ids_json: '{"not":"array"}' }),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_resolved_array"
  );
  await assert.rejects(
    () => insertRaw({ idempotency_key: "   " }),
    (err) => err.code === "23514" && err.constraint === "chk_source_baselines_idempotency_nonempty"
  );

  // 4. Negative integrity trigger tests (SQLSTATE 23514) & composite FK tests (23503/23514)
  // Wrong feature_branch -> trigger 23514
  await assert.rejects(
    () => insertRaw({ feature_branch: "feat/wrong-branch" }),
    (err) => err.code === "23514"
  );
  // Wrong project_id vs feature -> trigger 23514
  await assert.rejects(
    () => insertRaw({ project_id: fx2.project.id }),
    (err) => err.code === "23514"
  );
  // Wrong snapshot_hash -> trigger 23514 (fires BEFORE INSERT before FK)
  await assert.rejects(
    () => insertRaw({ snapshot_hash: "f".repeat(64) }),
    (err) => err.code === "23514" || err.code === "23503"
  );
  // Cross-feature revision mismatch -> trigger 23514 or FK 23503
  await assert.rejects(
    () =>
      insertRaw({
        spec_revision_id: fx2.revision.id,
        spec_revision: fx2.revision.specRevision,
        snapshot_hash: fx2.revision.snapshotHash
      }),
    (err) => err.code === "23514" || err.code === "23503"
  );
  // Missing spec_approvals row -> trigger 23514
  await assert.rejects(
    () =>
      insertRaw({
        project_id: fxUnapproved.project.id,
        feature_record_id: fxUnapproved.feature.id,
        spec_revision_id: fxUnapproved.revision.id,
        spec_revision: fxUnapproved.revision.specRevision,
        snapshot_hash: fxUnapproved.revision.snapshotHash,
        feature_branch: fxUnapproved.feature.gitBranch
      }),
    (err) => err.code === "23514"
  );
  // Rejected spec_approvals row -> trigger 23514
  await assert.rejects(
    () =>
      insertRaw({
        project_id: fxRejected.project.id,
        feature_record_id: fxRejected.feature.id,
        spec_revision_id: fxRejected.revision.id,
        spec_revision: fxRejected.revision.specRevision,
        snapshot_hash: fxRejected.revision.snapshotHash,
        feature_branch: fxRejected.feature.gitBranch
      }),
    (err) => err.code === "23514"
  );

  // 5. Positive INSERT + UNIQUE (spec_revision_id) & UNIQUE (idempotency_key) enforcement (SQLSTATE 23505)
  const sharedKey = `shared-idem-${randomUUID()}`;
  const inserted = await insertRaw({ idempotency_key: sharedKey });
  assert.equal(inserted.rowCount, 1);
  const insertedId = inserted.rows[0].id;

  // Second row for same spec_revision_id -> 23505 uq_source_baselines_one_verified_per_revision
  await assert.rejects(
    () => insertRaw({ idempotency_key: `distinct-idem-${randomUUID()}` }),
    (err) => err.code === "23505" && err.constraint === "uq_source_baselines_one_verified_per_revision"
  );

  // Cross-project/feature row reusing same idempotency_key -> 23505 uq_source_baselines_idempotency_key
  await assert.rejects(
    () =>
      insertRaw({
        project_id: fx2.project.id,
        feature_record_id: fx2.feature.id,
        spec_revision_id: fx2.revision.id,
        spec_revision: fx2.revision.specRevision,
        snapshot_hash: fx2.revision.snapshotHash,
        feature_branch: fx2.feature.gitBranch,
        idempotency_key: sharedKey
      }),
    (err) => err.code === "23505" && err.constraint === "uq_source_baselines_idempotency_key"
  );

  // 6. Immutability trigger: UPDATE & DELETE fail closed with SQLSTATE 55000 (and RepositoryError DB_IMMUTABLE_RECORD)
  await assert.rejects(
    () =>
      primary.db.query(
        "UPDATE spec_revision_source_baselines SET actor = 'attacker' WHERE id = $1",
        [insertedId]
      ),
    (err) => err instanceof RepositoryError && err.code === "DB_IMMUTABLE_RECORD" && err.pgCode === "55000"
  );
  await assert.rejects(
    () => primary.db.query("DELETE FROM spec_revision_source_baselines WHERE id = $1", [insertedId]),
    (err) => err instanceof RepositoryError && err.code === "DB_IMMUTABLE_RECORD" && err.pgCode === "55000"
  );
});

// =============================================================================
// SCENARIO GROUP #101 — Real PostgreSQL Resubmission & Concurrent Acceptance
// =============================================================================
test("Tier B Scenario #101 [POSTGRESQL_INTEGRATION_PASS]: rejected proposal audit-only resubmission, exact replay, conflict rejection, and real 2-connection concurrent baseline acceptance", async () => {
  const fx = await seedProjectFeatureRevision(primary.db);
  const fxOther = await seedProjectFeatureRevision(primary.db);
  const repo1 = new SourceBaselineRepository(primary.db);
  const repo2 = new SourceBaselineRepository(secondary.db);

  // 1. Human rejects C1 -> audit_events ONLY, zero rows in spec_revision_source_baselines
  const rejKey = `tierb-rej-${randomUUID()}`;
  const rej1 = await repo1.recordRejectedBaselineProposal({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: SHA_1,
    baselineTreeSha: TREE_1,
    verificationMethod: "verified_clean_base",
    reason: "C1 contains unintended debug prefab",
    actor: "human-owner",
    idempotencyKey: rejKey
  });
  assert.equal(rej1.idempotentReplay, false);
  assert.equal(rej1.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
  assert.equal(await repo1.getVerifiedSourceBaselineByRevision(fx.revision.id), undefined);

  // Exact replay of rejection -> idempotentReplay: true
  const rejReplay = await repo1.recordRejectedBaselineProposal({
    projectId: fx.project.id,
    featureRecordId: fx.feature.id,
    specRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    featureBranch: fx.feature.gitBranch,
    baselineCommitSha: SHA_1,
    baselineTreeSha: TREE_1,
    verificationMethod: "verified_clean_base",
    reason: "C1 contains unintended debug prefab",
    actor: "human-owner",
    idempotencyKey: rejKey
  });
  assert.equal(rejReplay.idempotentReplay, true);

  // Conflicting reuse of rejection key on verify -> WF_BASELINE_CONFLICTING_DECISION
  await assert.rejects(
    () =>
      repo1.recordVerifiedSourceBaseline({
        projectId: fx.project.id,
        featureRecordId: fx.feature.id,
        specRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        featureBranch: fx.feature.gitBranch,
        baselineCommitSha: SHA_2,
        baselineTreeSha: TREE_2,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: rejKey
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
  );

  // Re-submitting rejected (C1, TREE_1) for verification fails closed
  await assert.rejects(
    () =>
      repo1.recordVerifiedSourceBaseline({
        projectId: fx.project.id,
        featureRecordId: fx.feature.id,
        specRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        featureBranch: fx.feature.gitBranch,
        baselineCommitSha: SHA_1,
        baselineTreeSha: TREE_1,
        verificationMethod: "verified_clean_base",
        actor: "human-owner",
        idempotencyKey: `tierb-resubmit-c1-${randomUUID()}`
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_PROPOSAL_ALREADY_REJECTED"
  );

  // 2. Real 2-connection concurrent acceptance of corrected C2 with distinct keys -> 1 winner, 1 WF_BASELINE_ALREADY_VERIFIED
  const [raceA, raceB] = await Promise.allSettled([
    repo1.recordVerifiedSourceBaseline({
      projectId: fx.project.id,
      featureRecordId: fx.feature.id,
      specRevisionId: fx.revision.id,
      expectedSpecRevision: fx.revision.specRevision,
      expectedSnapshotHash: fx.revision.snapshotHash,
      featureBranch: fx.feature.gitBranch,
      baselineCommitSha: SHA_2,
      baselineTreeSha: TREE_2,
      verificationMethod: "verified_clean_base",
      actor: "human-owner",
      idempotencyKey: `tierb-conc-a-${randomUUID()}`
    }),
    repo2.recordVerifiedSourceBaseline({
      projectId: fx.project.id,
      featureRecordId: fx.feature.id,
      specRevisionId: fx.revision.id,
      expectedSpecRevision: fx.revision.specRevision,
      expectedSnapshotHash: fx.revision.snapshotHash,
      featureBranch: fx.feature.gitBranch,
      baselineCommitSha: SHA_3,
      baselineTreeSha: TREE_3,
      verificationMethod: "verified_clean_base",
      actor: "human-owner",
      idempotencyKey: `tierb-conc-b-${randomUUID()}`
    })
  ]);

  const winners = [raceA, raceB].filter((r) => r.status === "fulfilled");
  const losers = [raceA, raceB].filter((r) => r.status === "rejected");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.ok(
    losers[0].reason instanceof WorkflowError &&
      losers[0].reason.code === "WF_BASELINE_ALREADY_VERIFIED",
    `Expected WF_BASELINE_ALREADY_VERIFIED, got ${String(losers[0].reason)}`
  );

  // Exactly 1 accepted baseline row exists in PostgreSQL, and rejection history is preserved
  const rowCount = await primary.db.query(
    "SELECT COUNT(*)::int AS cnt FROM spec_revision_source_baselines WHERE spec_revision_id = $1",
    [fx.revision.id]
  );
  assert.equal(rowCount.rows[0].cnt, 1);
  const rejectedHistory = await repo1.listRejectedProposalsForRevision(fx.revision.id);
  assert.equal(rejectedHistory.length, 1);

  // 3. Real 2-connection concurrent identical idempotency replay on second feature -> 1 created + 1 idempotentReplay: true
  const sameKey = `tierb-same-key-${randomUUID()}`;
  const req = {
    projectId: fxOther.project.id,
    featureRecordId: fxOther.feature.id,
    specRevisionId: fxOther.revision.id,
    expectedSpecRevision: fxOther.revision.specRevision,
    expectedSnapshotHash: fxOther.revision.snapshotHash,
    featureBranch: fxOther.feature.gitBranch,
    baselineCommitSha: SHA_2,
    baselineTreeSha: TREE_2,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: sameKey
  };
  const [same1, same2] = await Promise.all([
    repo1.recordVerifiedSourceBaseline(req),
    repo2.recordVerifiedSourceBaseline(req)
  ]);
  assert.equal(same1.baseline.id, same2.baseline.id);
  assert.deepEqual([same1.idempotentReplay, same2.idempotentReplay].sort(), [false, true]);

  // 4. Failed transaction rolls back cleanly with zero partial acceptance
  const fxRollback = await seedProjectFeatureRevision(primary.db);
  await assert.rejects(
    () =>
      primary.db.withTransaction(async (tx) => {
        await tx.query(
          `
          INSERT INTO spec_revision_source_baselines (
            id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
            feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method,
            remediation_summary, resolved_invalidation_ids_json, actor, idempotency_key
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'verified_clean_base',NULL,'[]'::jsonb,'human-owner',$10)
          `,
          [
            randomUUID(),
            fxRollback.project.id,
            fxRollback.feature.id,
            fxRollback.revision.id,
            fxRollback.revision.specRevision,
            fxRollback.revision.snapshotHash,
            fxRollback.feature.gitBranch,
            SHA_1,
            TREE_1,
            `rb-idem-${randomUUID()}`
          ]
        );
        throw new Error("Simulated post-INSERT failure before COMMIT");
      }),
    /Simulated post-INSERT failure/
  );
  assert.equal(await repo1.getVerifiedSourceBaselineByRevision(fxRollback.revision.id), undefined);
});

// =============================================================================
// SCENARIO GROUP #102 — Real PostgreSQL Atomic Rollback on Late Tier 7 Lease Conflict
// =============================================================================
test("Tier B Scenario #102 [POSTGRESQL_INTEGRATION_PASS for production rejectTaskForRework T6->T7 rollback; multi-task P4-T07 cascade DEFERRED_CROSS_TASK_DEPENDENCY]: real Tier 7 active/recovery_blocked lease rolls back all Tier 6 writes atomically", async () => {
  const fx = await seedProjectFeatureRevision(primary.db);
  const repos = fx.repos;
  const engine = new WorkflowEngine(primary.db, repos);
  const leaseManager = new ResourceLeaseManager(primary.db, repos);
  const task = fx.tasks[0];
  assert.ok(task);

  // Move task through lawful production lifecycle to Human Review: Created -> Ready -> Running -> Static Check -> Human Review
  const readyRes = await engine.markTaskReady({
    taskId: task.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "scheduler",
    runIdempotencyKey: `run-102-${randomUUID()}`,
    attemptIdempotencyKey: `att-102-${randomUUID()}`
  });
  await engine.startTaskAttempt({
    taskId: task.id,
    attemptId: readyRes.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    expectedSpecRevision: fx.revision.specRevision,
    expectedSnapshotHash: fx.revision.snapshotHash,
    actor: "worker"
  });
  await engine.enterStaticCheck({
    taskId: task.id,
    attemptId: readyRes.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    actor: "worker"
  });
  await engine.completeStaticCheckPass({
    taskId: task.id,
    attemptId: readyRes.attempt.id,
    expectedSpecRevisionId: fx.revision.id,
    staticCheckStatus: "pass",
    commitSha: SHA_1,
    actor: "worker"
  });

  // Acquire a real active Tier 7 feature_branch lease on this feature
  const activeBranchLease = await leaseManager.acquireSlotLease({
    projectId: fx.project.id,
    resourceType: "feature_branch",
    resourceKey: `${fx.project.id}:${fx.feature.id}`,
    slotId: "slot-1",
    holderId: `holder-102-${randomUUID()}`,
    actor: "scheduler",
    ttlMs: 120_000,
    globalMaxConcurrency: 2
  });

  // Call production WorkflowEngine.rejectTaskForRework() — Tier 6 writes execute BEFORE Tier 7 FOR SHARE check,
  // then Tier 7 detects holding lease -> throws WF_ACTIVE_LEASE_CONFLICT -> PostgreSQL rolls back EVERYTHING!
  await assert.rejects(
    () =>
      engine.rejectTaskForRework({
        taskId: task.id,
        reviewedAttemptId: readyRes.attempt.id,
        expectedSpecRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        actor: "human-owner",
        humanFeedback: "Needs adjustment after active lease clears",
        reviewIdempotencyKey: `rev-act-102-${randomUUID()}`,
        attemptIdempotencyKey: `att-rw-102-${randomUUID()}`
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_ACTIVE_LEASE_CONFLICT"
  );

  // Verify ZERO partially committed review_actions, ZERO new attempts, unchanged task/run/lease state
  const reviewsAfterActive = await primary.db.query(
    "SELECT COUNT(*)::int AS cnt FROM review_actions WHERE task_id = $1",
    [task.id]
  );
  assert.equal(reviewsAfterActive.rows[0].cnt, 0);

  const attemptsAfterActive = await primary.db.query(
    "SELECT COUNT(*)::int AS cnt FROM task_attempts WHERE task_id = $1",
    [task.id]
  );
  assert.equal(attemptsAfterActive.rows[0].cnt, 1);

  const taskAfterActive = await repos.tasks.getTaskById(task.id);
  assert.equal(taskAfterActive?.currentState, "Human Review");

  const leaseAfterActive = await primary.db.query(
    "SELECT status, fencing_token FROM resource_leases WHERE id = $1",
    [activeBranchLease.id]
  );
  assert.equal(leaseAfterActive.rows[0].status, "active");

  // Also test with recovery_blocked lease (must also abort & roll back cleanly!)
  await primary.db.query(
    "UPDATE resource_leases SET status = 'recovery_blocked', recovery_reason = 'simulated_crash' WHERE id = $1",
    [activeBranchLease.id]
  );
  await assert.rejects(
    () =>
      engine.rejectTaskForRework({
        taskId: task.id,
        reviewedAttemptId: readyRes.attempt.id,
        expectedSpecRevisionId: fx.revision.id,
        expectedSpecRevision: fx.revision.specRevision,
        expectedSnapshotHash: fx.revision.snapshotHash,
        actor: "human-owner",
        humanFeedback: "Still blocked by recovery_blocked lease",
        reviewIdempotencyKey: `rev-rec-102-${randomUUID()}`,
        attemptIdempotencyKey: `att-rec-102-${randomUUID()}`
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_ACTIVE_LEASE_CONFLICT"
  );
  const reviewsAfterRecovery = await primary.db.query(
    "SELECT COUNT(*)::int AS cnt FROM review_actions WHERE task_id = $1",
    [task.id]
  );
  assert.equal(reviewsAfterRecovery.rows[0].cnt, 0);

  // Release the lease so it doesn't interfere with later concurrency tests
  await primary.db.query(
    "UPDATE resource_leases SET status = 'released', released_at = NOW() WHERE id = $1",
    [activeBranchLease.id]
  );
});

// =============================================================================
// SCENARIO GROUP #103 — Real PostgreSQL Lock Concurrency & Active-Worker Quarantine
// =============================================================================
test("Tier B Scenario #103 [POSTGRESQL_INTEGRATION_PASS]: approveSpecRevision vs startClaimedTask serialization, zero foreign T4b lock inversion, and non-blocking emergency quarantine during active T5/T7 locks", async () => {
  const fx1 = await seedProjectFeatureRevision(primary.db);
  const fx2 = await seedProjectFeatureRevision(primary.db);
  const repo1 = new SourceBaselineRepository(primary.db);
  const repo2 = new SourceBaselineRepository(secondary.db);

  // Verify baseline on Feature 1
  const ver1 = await repo1.recordVerifiedSourceBaseline({
    projectId: fx1.project.id,
    featureRecordId: fx1.feature.id,
    specRevisionId: fx1.revision.id,
    expectedSpecRevision: fx1.revision.specRevision,
    expectedSnapshotHash: fx1.revision.snapshotHash,
    featureBranch: fx1.feature.gitBranch,
    baselineCommitSha: SHA_1,
    baselineTreeSha: TREE_1,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: `tierb-103-f1-${randomUUID()}`
  });

  // 1. Cross-feature idempotency check proves ZERO foreign Tier 4b lock inversion:
  // Session A holds FOR UPDATE lock on Feature 1's T4b row inside an open transaction!
  const holdClient = await primary.pool.connect();
  try {
    await holdClient.query("BEGIN");
    await holdClient.query(
      "SELECT id FROM spec_revision_source_baselines WHERE spec_revision_id = $1 FOR UPDATE",
      [fx1.revision.id]
    );

    // While Feature 1's T4b row is locked FOR UPDATE, Session B on Feature 2 reusing Feature 1's key
    // MUST fail closed immediately with WF_BASELINE_CONFLICTING_DECISION without blocking on Feature 1's T4b lock!
    const t0 = Date.now();
    await assert.rejects(
      () =>
        repo2.recordVerifiedSourceBaseline({
          projectId: fx2.project.id,
          featureRecordId: fx2.feature.id,
          specRevisionId: fx2.revision.id,
          expectedSpecRevision: fx2.revision.specRevision,
          expectedSnapshotHash: fx2.revision.snapshotHash,
          featureBranch: fx2.feature.gitBranch,
          baselineCommitSha: SHA_2,
          baselineTreeSha: TREE_2,
          verificationMethod: "verified_clean_base",
          actor: "human-owner",
          idempotencyKey: ver1.baseline.idempotencyKey
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_CONFLICTING_DECISION"
    );
    assert.ok(
      Date.now() - t0 < 2000,
      "Cross-feature idempotency check must NEVER block waiting on foreign Feature 1 Tier 4b lock!"
    );

    // Feature 2 with its own fresh key also commits immediately without blocking on Feature 1!
    const ver2 = await repo2.recordVerifiedSourceBaseline({
      projectId: fx2.project.id,
      featureRecordId: fx2.feature.id,
      specRevisionId: fx2.revision.id,
      expectedSpecRevision: fx2.revision.specRevision,
      expectedSnapshotHash: fx2.revision.snapshotHash,
      featureBranch: fx2.feature.gitBranch,
      baselineCommitSha: SHA_2,
      baselineTreeSha: TREE_2,
      verificationMethod: "verified_clean_base",
      actor: "human-owner",
      idempotencyKey: `tierb-103-f2-${randomUUID()}`
    });
    assert.equal(ver2.idempotentReplay, false);
    await holdClient.query("ROLLBACK");
  } finally {
    holdClient.release();
  }

  // 2. Real PostgreSQL approveSpecRevision vs startClaimedTask concurrency serialization:
  // Use real DagScheduler.scheduleNextTask() to claim task1 on rev-0001 with real slot + branch leases,
  // then race SpecRevisionGovernanceService.approveSpecRevision(rev-0002) vs DagScheduler.startClaimedTask(claim)!
  const repos2 = createFactoryRepositories(secondary.db);
  const scheduler2 = new DagScheduler(secondary.db, repos2, new WorkflowEngine(secondary.db, repos2), {
    maxConcurrency: 2,
    globalMaxConcurrency: 2,
    slotIds: ["slot-1", "slot-2"]
  });
  const task1 = fx1.tasks[0];
  const claimRes = await scheduler2.scheduleNextTask({
    projectId: fx1.project.id,
    featureRecordId: fx1.feature.id,
    specRevisionId: fx1.revision.id,
    expectedSpecRevision: fx1.revision.specRevision,
    expectedSnapshotHash: fx1.revision.snapshotHash,
    holderId: `worker-103-${randomUUID()}`,
    actor: "scheduler"
  });
  assert.equal(claimRes.status, "claimed");
  const slotLease1 = claimRes.lease;
  const branchLease1 = claimRes.branchLeaseRecord;

  const rev2Bundle = buildSpecBundle(fx1.feature.featureId, "rev-0002", "T01");
  const rev2Import = await fx1.repos.specRevisions.importFeatureSpecRevision({
    projectId: fx1.project.id,
    featureId: fx1.feature.featureId,
    title: fx1.feature.title,
    gitBranch: fx1.feature.gitBranch,
    requestedReviewGateMode: "per_task",
    gddContent: rev2Bundle.gddContent,
    techSpecContent: rev2Bundle.techSpecContent,
    assetManifest: rev2Bundle.assetManifest,
    tasksDocument: rev2Bundle.tasksDocument,
    createdBy: "human-owner"
  });
  const gov1 = new SpecRevisionGovernanceService(primary.db, fx1.repos);

  // Run approveSpecRevision (Session 1) concurrently with startClaimedTask (Session 2) ->
  // Canonical T2..T7 lock order serializes cleanly with ZERO deadlock:
  // approveSpecRevision sees holding lease / active task -> blocks revision switch
  // while startClaimedTask transitions Ready -> Running cleanly!
  const [approveOutcome, startOutcome] = await Promise.allSettled([
    gov1.approveSpecRevision({
      projectId: fx1.project.id,
      featureId: fx1.feature.featureId,
      specRevision: "rev-0002",
      expectedSnapshotHash: rev2Import.revision.snapshotHash,
      actor: "human-owner",
      idempotencyKey: `appr-race-103-${randomUUID()}`
    }),
    scheduler2.startClaimedTask({
      claim: claimRes,
      actor: "worker"
    })
  ]);

  assert.equal(startOutcome.status, "fulfilled", `startClaimedTask failed: ${String(startOutcome.reason)}`);
  assert.equal(startOutcome.value.task.currentState, "Running");
  assert.equal(approveOutcome.status, "rejected");
  assert.ok(
    approveOutcome.reason instanceof WorkflowError,
    `Expected WorkflowError blocking revision switch while task/leases active, got ${String(approveOutcome.reason)}`
  );

  // 3. Emergency Baseline Quarantine while Session A holds FOR UPDATE locks on T5 (tasks) AND T7 (active resource_leases)!
  const activeLeaseIds = [slotLease1.id, ...(branchLease1 ? [branchLease1.id] : [])].sort();
  const t5t7LockClient = await primary.pool.connect();
  try {
    await t5t7LockClient.query("BEGIN");
    await t5t7LockClient.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [task1.id]);
    await t5t7LockClient.query(
      "SELECT id FROM resource_leases WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
      [activeLeaseIds]
    );

    const secondaryRepos = createFactoryRepositories(secondary.db);
    let cancelInvoked = false;
    const baselineService = new SourceBaselineVerificationService({
      db: secondary.db,
      projects: secondaryRepos.projects,
      specRevisions: secondaryRepos.specRevisions,
      sourceBaselines: secondaryRepos.sourceBaselines,
      cancellationTimeoutMs: 50,
      async onAsyncQuarantineCancellation() {
        cancelInvoked = true;
        throw new Error("Simulated Operation B cancellation transport failure");
      }
    });

    const tStart = Date.now();
    const qRes = await baselineService.quarantineBaseline({
      projectId: fx1.project.id,
      featureId: fx1.feature.featureId,
      specRevision: fx1.revision.specRevision,
      baselineId: ver1.baseline.id,
      actor: "human-owner",
      reason: "Emergency quarantine while T5 task & T7 leases actively locked!",
      idempotencyKey: `tierb-quar-103-${randomUUID()}`
    });
    assert.ok(
      Date.now() - tStart < 2000,
      "Emergency quarantine Operation A must commit IMMEDIATELY without waiting on T5/T7 locks!"
    );
    assert.equal(qRes.idempotentReplay, false);
    assert.equal(cancelInvoked, true);
    assert.equal(qRes.cancellationStatus, "failed");
    assert.equal(qRes.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
    assert.equal(typeof qRes.auditEvent.payload.quarantined_at, "string");
    assert.equal(qRes.auditEvent.eventType, SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED);

    // Baseline row remains 100% immutable in spec_revision_source_baselines
    const stillPresent = await repo2.getVerifiedSourceBaselineById(ver1.baseline.id);
    assert.equal(stillPresent?.id, ver1.baseline.id);
    assert.equal(stillPresent?.baselineCommitSha, SHA_1);

    // Subsequent verification IMMEDIATELY returns INVALIDATED_BASELINE (allowed: false)
    const verifyAfter = await baselineService.verifyActiveRevisionSourceBaseline({
      projectId: fx1.project.id,
      featureId: fx1.feature.featureId,
      headIdentity: { commitSha: SHA_1, treeSha: TREE_1 }
    });
    assert.equal(verifyAfter.verdict, "INVALIDATED_BASELINE");
    assert.equal(verifyAfter.allowed, false);
    assert.equal(verifyAfter.errorCode, "WF_BASELINE_INVALIDATED");

    await t5t7LockClient.query("ROLLBACK");
  } finally {
    t5t7LockClient.release();
  }

  // Release test leases
  await primary.db.query(
    "UPDATE resource_leases SET status = 'released', released_at = NOW() WHERE id = ANY($1::uuid[])",
    [activeLeaseIds]
  );
});

// =============================================================================
// SCENARIO GROUP #104 — Real PostgreSQL 55P03, 40P01, 23505, 42P01 & REPEATABLE READ READ ONLY
// =============================================================================
test("Tier B Scenario #104 [POSTGRESQL_INTEGRATION_PASS]: real 55P03 lock_timeout + retries, real 40P01 deadlock + retry convergence, real 42P01 precision, and real REPEATABLE READ READ ONLY snapshot isolation", async () => {
  const fxA = await seedProjectFeatureRevision(primary.db);
  const fxB = await seedProjectFeatureRevision(primary.db);

  // 1. Real PostgreSQL 55P03 (lock_not_available via SET LOCAL lock_timeout) + exact 2 bounded retries
  const blocker = await primary.pool.connect();
  const lockRetries55P03 = [];
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fxA.feature.id]);

    await assert.rejects(
      () =>
        runPureDbTransaction(
          secondary.db,
          async (tx) => {
            await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fxA.feature.id]);
          },
          {
            operation: "tierb-55p03-test",
            lockTimeoutMs: 120,
            maxRetries: 2,
            onLockRetry: (ev) => lockRetries55P03.push(ev)
          }
        ),
      (err) => err instanceof RepositoryError && err.pgCode === "55P03"
    );
    assert.equal(lockRetries55P03.length, 2);
    assert.deepEqual(
      lockRetries55P03.map((e) => e.sqlState),
      ["55P03", "55P03"]
    );
    await blocker.query("ROLLBACK");
  } finally {
    blocker.release();
  }

  // 2. Real PostgreSQL 40P01 (deadlock_detected) between 2 sessions -> bounded retry converges cleanly!
  // Coordinate opposite-order row locks on fxA and fxB to reliably trigger PostgreSQL deadlock detector (100ms).
  let signalA1;
  let signalB1;
  const barrierA1 = new Promise((r) => {
    signalA1 = r;
  });
  const barrierB1 = new Promise((r) => {
    signalB1 = r;
  });
  let firstAttemptA = true;
  let firstAttemptB = true;
  const deadlockRetries = [];

  const [dlA, dlB] = await Promise.all([
    runPureDbTransaction(
      primary.db,
      async (tx) => {
        await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fxA.feature.id]);
        if (firstAttemptA) {
          firstAttemptA = false;
          signalA1();
          await barrierB1;
        }
        await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fxB.feature.id]);
        return "A-ok";
      },
      {
        operation: "tierb-40p01-A",
        lockTimeoutMs: 4000,
        maxRetries: 2,
        onLockRetry: (ev) => deadlockRetries.push(ev)
      }
    ),
    runPureDbTransaction(
      secondary.db,
      async (tx) => {
        await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fxB.feature.id]);
        if (firstAttemptB) {
          firstAttemptB = false;
          signalB1();
          await barrierA1;
        }
        await tx.query("SELECT id FROM features WHERE id = $1 FOR UPDATE", [fxA.feature.id]);
        return "B-ok";
      },
      {
        operation: "tierb-40p01-B",
        lockTimeoutMs: 4000,
        maxRetries: 2,
        onLockRetry: (ev) => deadlockRetries.push(ev)
      }
    )
  ]);
  assert.equal(dlA, "A-ok");
  assert.equal(dlB, "B-ok");
  assert.ok(
    deadlockRetries.some((ev) => ev.sqlState === "40P01"),
    `Expected at least one real PostgreSQL 40P01 deadlock retry, observed: ${JSON.stringify(deadlockRetries)}`
  );

  // 3. Real PostgreSQL 42P01 precision on secondary DB having ONLY migrations 0001..0008 (NO 0009!)
  const allMigs = discoverMigrations();
  for (const mig of allMigs.filter((m) => m.version !== "0009_spec_revision_source_baselines")) {
    await no0009.db.withTransaction(async (tx) => {
      await tx.query(mig.sql);
    });
  }
  const no0009Repo = new SourceBaselineRepository(no0009.db);
  await assert.rejects(
    () => no0009Repo.getVerifiedSourceBaselineByRevision(randomUUID()),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE"
  );
  await assert.rejects(
    () => no0009Repo.listActiveRevisionsMissingSourceBaseline(),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE"
  );
  // Missing unrelated table on real PostgreSQL MUST stay RepositoryError (NOT WF_BASELINE_SCHEMA_UNAVAILABLE!)
  await assert.rejects(
    () => no0009.db.query("SELECT 1 FROM completely_nonexistent_table_xyz"),
    (err) =>
      err instanceof RepositoryError &&
      err.pgCode === "42P01" &&
      !(err instanceof WorkflowError)
  );

  // 4. Real PostgreSQL REPEATABLE READ READ ONLY snapshot consistency & 25006 write enforcement
  let signalSnapOpened;
  let signalConcurrentInsertCommitted;
  const snapOpened = new Promise((r) => {
    signalSnapOpened = r;
  });
  const concurrentInserted = new Promise((r) => {
    signalConcurrentInsertCommitted = r;
  });

  const snapPromise = primary.db.withReadOnlySnapshotTransaction(async (tx) => {
    const before = await tx.query(
      "SELECT COUNT(*)::int AS cnt FROM spec_revision_source_baselines WHERE spec_revision_id = $1",
      [fxA.revision.id]
    );
    assert.equal(before.rows[0].cnt, 0);
    signalSnapOpened();
    await concurrentInserted;
    // Even after Session B committed a new row, REPEATABLE READ snapshot MUST still see 0!
    const after = await tx.query(
      "SELECT COUNT(*)::int AS cnt FROM spec_revision_source_baselines WHERE spec_revision_id = $1",
      [fxA.revision.id]
    );
    assert.equal(after.rows[0].cnt, 0);
    return { before: before.rows[0].cnt, after: after.rows[0].cnt };
  });

  await snapOpened;
  const repoSec = new SourceBaselineRepository(secondary.db);
  await repoSec.recordVerifiedSourceBaseline({
    projectId: fxA.project.id,
    featureRecordId: fxA.feature.id,
    specRevisionId: fxA.revision.id,
    expectedSpecRevision: fxA.revision.specRevision,
    expectedSnapshotHash: fxA.revision.snapshotHash,
    featureBranch: fxA.feature.gitBranch,
    baselineCommitSha: SHA_1,
    baselineTreeSha: TREE_1,
    verificationMethod: "verified_clean_base",
    actor: "human-owner",
    idempotencyKey: `tierb-rr-${randomUUID()}`
  });
  signalConcurrentInsertCommitted();

  const snapResult = await snapPromise;
  assert.deepEqual(snapResult, { before: 0, after: 0 });

  // Verify post-snapshot read sees the committed row (1)
  const postSnap = await primary.db.query(
    "SELECT COUNT(*)::int AS cnt FROM spec_revision_source_baselines WHERE spec_revision_id = $1",
    [fxA.revision.id]
  );
  assert.equal(postSnap.rows[0].cnt, 1);

  // Attempting a write inside REPEATABLE READ READ ONLY fails closed with real PostgreSQL SQLSTATE 25006
  await assert.rejects(
    () =>
      primary.db.withReadOnlySnapshotTransaction(async (tx) => {
        await tx.query(
          "INSERT INTO audit_events (id, project_id, event_type, actor, payload_json) VALUES ($1, $2, 'should.fail', 'human-owner', '{}'::jsonb)",
          [randomUUID(), fxA.project.id]
        );
      }),
    (err) => err instanceof RepositoryError && err.pgCode === "25006"
  );
});

// =============================================================================
// PHASE 5 — Complete End-to-End P4-T05 Workflow (Minimal Human CLI + Real Git + Real PG)
// =============================================================================
test("Phase 5 E2E [POSTGRESQL_INTEGRATION_PASS]: minimal P4-T05 CLI (bootstrap-baseline -> diagnose -> reject -> verify -> invalidate -> rev-0002 remediated) + effective lineage against real isolated PostgreSQL and disposable Git repo", async () => {
  const gitRepo = createDisposableGitRepo();
  const worktreesRoot = mkdtempSync(join(tmpdir(), "gf-p4t05-tierb-wt-"));
  const recoveryDir = mkdtempSync(join(tmpdir(), "gf-p4t05-tierb-rec-"));

  try {
    const c0 = gitRepo.commitFile("Assets/Scripts/Base.cs", "class Base {}", "C0 clean base");

    const fx = await seedProjectFeatureRevision(primary.db, {
      featureId: "e2e-market-stall",
      gitBranch: "feat/e2e-market-stall",
      repoRoot: gitRepo.dir
    });

    const repos = fx.repos;
    const gitRunner = new ChildProcessGitRunner();
    const gitInspector = createGitSourceBaselineInspector(gitRunner, gitRepo.dir);
    const leaseManager = new ResourceLeaseManager(primary.db, repos);
    const worktreeManager = new FixedWorktreeManager(
      {
        repoRoot: gitRepo.dir,
        worktreesRoot,
        recoveryDiffsDir: recoveryDir,
        baseBranch: "main"
      },
      {
        db: primary.db,
        repos,
        leaseManager,
        git: gitRunner
      }
    );
    const baselineService = new SourceBaselineVerificationService({
      db: primary.db,
      projects: repos.projects,
      specRevisions: repos.specRevisions,
      sourceBaselines: repos.sourceBaselines
    });

    const cliDeps = {
      async resolveProjectAndRevision(projectKey, featureId, specRevision) {
        const project = await repos.projects.getProjectByKey(projectKey);
        if (project === undefined) {
          throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${projectKey}" not found.`);
        }
        const feature = await repos.projects.getFeatureByKey(project.id, featureId);
        if (feature === undefined) {
          throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Feature "${featureId}" not found.`);
        }
        const rev =
          specRevision !== undefined
            ? await repos.specRevisions.getSpecRevisionByKey(feature.id, specRevision)
            : feature.activeSpecRevisionId !== null
              ? await repos.specRevisions.getSpecRevisionById(feature.activeSpecRevisionId)
              : undefined;
        if (rev === undefined) {
          throw new WorkflowError("WF_ENTITY_NOT_FOUND", "Spec revision not found.");
        }
        return {
          project,
          featureRecordId: feature.id,
          specRevisionId: rev.id,
          specRevision: rev.specRevision,
          snapshotHash: rev.snapshotHash
        };
      },
      bootstrapFeatureBranch: (input) =>
        worktreeManager.bootstrapFeatureBranchForBaseline({
          ...input,
          globalMaxConcurrency: 2
        }),
      baselineService,
      createGitInspector: (repoRoot) => createGitSourceBaselineInspector(gitRunner, repoRoot)
    };

    const captured = [];
    const outputCapture = (asJson, payload, textFormatter) => {
      captured.push({ asJson, payload, text: textFormatter() });
    };

    // 1. `factory spec bootstrap-baseline` creates feat/e2e-market-stall from main without worker invocation
    await runSpecBootstrapBaselineAction(
      parseCliArgs([
        "spec",
        "bootstrap-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--revision",
        "rev-0001",
        "--hash",
        fx.revision.snapshotHash,
        "--actor",
        "human-owner",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    const bootOut = captured.at(-1);
    assert.equal(bootOut.payload.created, true);
    assert.equal(bootOut.payload.evidenceBundle.baselineCommitSha, c0.commitSha);
    assert.equal(bootOut.payload.evidenceBundle.baselineTreeSha, c0.treeSha);
    assert.equal(bootOut.payload.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);

    // 2. `factory spec verify-baseline --diagnose` -> UNVERIFIED_BASELINE (zero auto-approval)
    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--diagnose",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    const diag1 = captured.at(-1);
    assert.equal(diag1.payload.verification.verdict, "UNVERIFIED_BASELINE");
    assert.equal(diag1.payload.verification.allowed, false);

    // 3. `factory spec verify-baseline --decision reject` -> audit-only rejection
    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--revision",
        "rev-0001",
        "--hash",
        fx.revision.snapshotHash,
        "--decision",
        "reject",
        "--baseline-commit",
        c0.commitSha,
        "--baseline-tree",
        c0.treeSha,
        "--method",
        "verified_clean_base",
        "--reason",
        "Need clean readme commit first",
        "--actor",
        "human-owner",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    assert.equal(captured.at(-1).payload.decision, "reject");
    assert.equal(await repos.sourceBaselines.getVerifiedSourceBaselineByRevision(fx.revision.id), undefined);

    // Append clean commit C1 on feat/e2e-market-stall (via secondary worktree or checkout in disposable test repo)
    gitRepo.run(["checkout", "feat/e2e-market-stall"]);
    const c1 = gitRepo.commitFile("Assets/Scripts/CleanInit.cs", "class CleanInit {}", "C1 clean init");
    gitRepo.run(["checkout", "main"]);

    // 4. `factory spec verify-baseline --decision verify` -> VERIFIED_CLEAN_BASELINE
    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--revision",
        "rev-0001",
        "--hash",
        fx.revision.snapshotHash,
        "--decision",
        "verify",
        "--baseline-commit",
        c1.commitSha,
        "--baseline-tree",
        c1.treeSha,
        "--method",
        "verified_clean_base",
        "--actor",
        "human-owner",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    const verOut = captured.at(-1);
    assert.equal(verOut.payload.decision, "verify");
    assert.equal(verOut.payload.baseline.baselineCommitSha, c1.commitSha);
    assert.equal(verOut.payload.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);

    // Diagnose now reports VERIFIED_CLEAN_BASELINE (allowed: true)
    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--diagnose",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    assert.equal(captured.at(-1).payload.verification.verdict, "VERIFIED_CLEAN_BASELINE");
    assert.equal(captured.at(-1).payload.verification.allowed, true);

    // Verify effective source lineage against real DB baseline + real Git repo
    const dbBaseline = await repos.sourceBaselines.getVerifiedSourceBaselineByRevision(fx.revision.id);
    const dbQuarantines = await repos.sourceBaselines.listQuarantineEventsForRevision(fx.revision.id);
    const linValid = await evaluateEffectiveSourceLineage({
      feature: fx.feature,
      revision: fx.revision,
      baseline: dbBaseline,
      quarantineEvents: dbQuarantines,
      target: {
        taskId: fx.tasks[0].id,
        taskKey: fx.tasks[0].taskKey,
        attemptId: "att-1",
        attemptNumber: 1,
        attemptKind: "initial",
        specRevisionId: fx.revision.id,
        commitSha: c1.commitSha,
        treeSha: c1.treeSha
      },
      tasks: [
        {
          id: fx.tasks[0].id,
          taskKey: fx.tasks[0].taskKey,
          specRevisionId: fx.revision.id,
          currentState: "Ready",
          staticCheckStatus: null,
          isMilestone: true,
          isEndOfFeature: true
        }
      ],
      attempts: [],
      directUpstreamTaskIds: [],
      gitInspector
    });
    assert.equal(linValid.valid, true);
    assert.equal(linValid.baselineVerdict, "VERIFIED_CLEAN_BASELINE");

    // 5. `factory spec invalidate-baseline` -> immediate quarantine -> INVALIDATED_BASELINE
    await runSpecInvalidateBaselineAction(
      parseCliArgs([
        "spec",
        "invalidate-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--revision",
        "rev-0001",
        "--baseline-id",
        verOut.payload.baseline.id,
        "--reason",
        "Emergency recall during E2E verification",
        "--actor",
        "human-owner",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    const invOut = captured.at(-1);
    assert.equal(invOut.payload.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);

    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--diagnose",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    assert.equal(captured.at(-1).payload.verification.verdict, "INVALIDATED_BASELINE");
    assert.equal(captured.at(-1).payload.verification.allowed, false);

    // 6. Approve rev-0002, add remediation commit C2, verify VERIFIED_REMEDIATED_BASELINE
    const rev2Bundle = buildSpecBundle(fx.feature.featureId, "rev-0002", "T01");
    const rev2Import = await repos.specRevisions.importFeatureSpecRevision({
      projectId: fx.project.id,
      featureId: fx.feature.featureId,
      title: fx.feature.title,
      gitBranch: fx.feature.gitBranch,
      requestedReviewGateMode: "per_task",
      gddContent: rev2Bundle.gddContent,
      techSpecContent: rev2Bundle.techSpecContent,
      assetManifest: rev2Bundle.assetManifest,
      tasksDocument: rev2Bundle.tasksDocument,
      createdBy: "human-owner"
    });
    const gov = new SpecRevisionGovernanceService(primary.db, repos);
    await gov.approveSpecRevision({
      projectId: fx.project.id,
      featureId: fx.feature.featureId,
      specRevision: "rev-0002",
      expectedSnapshotHash: rev2Import.revision.snapshotHash,
      actor: "human-owner",
      idempotencyKey: `e2e-rev2-appr-${randomUUID()}`
    });

    // Prior rev-0001 baseline exists, rev-0002 has none -> diagnose MUST return STALE_BASELINE!
    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--diagnose",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    assert.equal(captured.at(-1).payload.verification.verdict, "STALE_BASELINE");
    assert.equal(captured.at(-1).payload.verification.allowed, false);

    gitRepo.run(["checkout", "feat/e2e-market-stall"]);
    const c2Rem = gitRepo.commitFile("Assets/Scripts/CleanInit.cs", "class CleanInit { /* remediated */ }", "C2 remediation");
    gitRepo.run(["checkout", "main"]);

    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--revision",
        "rev-0002",
        "--hash",
        rev2Import.revision.snapshotHash,
        "--decision",
        "verify",
        "--baseline-commit",
        c2Rem.commitSha,
        "--baseline-tree",
        c2Rem.treeSha,
        "--method",
        "verified_remediation_commit",
        "--remediation-summary",
        "Remediated CleanInit.cs after rev-0001 quarantine",
        "--resolved-invalidation-ids",
        invOut.payload.quarantineEvent.id,
        "--actor",
        "human-owner",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );

    await runSpecVerifyBaselineAction(
      parseCliArgs([
        "spec",
        "verify-baseline",
        "--project",
        fx.project.projectKey,
        "--feature",
        fx.feature.featureId,
        "--diagnose",
        "--json"
      ]),
      cliDeps,
      outputCapture
    );
    assert.equal(captured.at(-1).payload.verification.verdict, "VERIFIED_REMEDIATED_BASELINE");
    assert.equal(captured.at(-1).payload.verification.allowed, true);
  } finally {
    gitRepo.cleanup();
    rmSync(worktreesRoot, { recursive: true, force: true });
    rmSync(recoveryDir, { recursive: true, force: true });
  }
});
