import assert from "node:assert/strict";
import test from "node:test";
import { discoverMigrations } from "../dist/index.js";

/**
 * Tier A (`UNIT_CONTRACT_PASS`) static DDL contract verification for
 * `migrations/0009_spec_revision_source_baselines.sql` (Scenario #83, Architecture v1.0 §7.2).
 *
 * NOTE: This test performs deterministic static SQL/DDL inspection ONLY (0 live PostgreSQL).
 * Real PostgreSQL DDL/FK/UNIQUE/CHECK/trigger enforcement is verified separately in Tier B
 * (`POSTGRESQL_INTEGRATION_PASS`, Scenarios #100–#104).
 */
test("P4-T05 Scenario #83 (Tier A Static DDL Contract): migrations 0001..0009 discover in canonical order and 0009 matches Architecture v1.0 Section 7.2 with zero forbidden mutations", () => {
  const migrations = discoverMigrations();
  const versions = migrations.map((m) => m.version);

  assert.deepEqual(versions, [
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

  const m0001 = migrations.find((m) => m.version === "0001_initial_factory_schema");
  const m0004 = migrations.find((m) => m.version === "0004_spec_revision_governance");
  const m0009 = migrations.find((m) => m.version === "0009_spec_revision_source_baselines");
  assert.ok(m0001 && m0004 && m0009);
  assert.match(m0009.checksumSha256, /^[a-f0-9]{64}$/);

  // Verify existing parent candidate keys & immutability trigger function exist in 0001 & 0004
  assert.match(m0001.sql, /CONSTRAINT\s+uq_spec_revisions_id_rev_hash\s+UNIQUE\s*\(\s*id,\s*spec_revision,\s*snapshot_hash\s*\)/i);
  assert.match(m0001.sql, /CREATE OR REPLACE FUNCTION\s+factory_prevent_mutation\(\)/i);
  assert.match(m0004.sql, /ADD CONSTRAINT\s+uq_spec_revisions_feature_id_pair\s+UNIQUE\s*\(\s*feature_record_id,\s*id\s*\)/i);

  const sql = m0009.sql;

  // Strip SQL single-line comments before checking structural DDL statements
  const sqlNoComments = sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");

  // 1. Required table & all 15 approved columns + defaults
  assert.match(sqlNoComments, /CREATE TABLE\s+spec_revision_source_baselines\s*\(/i);
  for (const columnPattern of [
    /\bid\s+UUID\s+PRIMARY KEY\b/i,
    /\bproject_id\s+UUID\s+NOT NULL\s+REFERENCES\s+projects\(id\)\s+ON DELETE RESTRICT\b/i,
    /\bfeature_record_id\s+UUID\s+NOT NULL\s+REFERENCES\s+features\(id\)\s+ON DELETE RESTRICT\b/i,
    /\bspec_revision_id\s+UUID\s+NOT NULL\b/i,
    /\bspec_revision\s+TEXT\s+NOT NULL\b/i,
    /\bsnapshot_hash\s+CHAR\(64\)\s+NOT NULL\b/i,
    /\bfeature_branch\s+TEXT\s+NOT NULL\b/i,
    /\bbaseline_commit_sha\s+CHAR\(40\)\s+NOT NULL\b/i,
    /\bbaseline_tree_sha\s+CHAR\(40\)\s+NOT NULL\b/i,
    /\bverification_method\s+TEXT\s+NOT NULL\b/i,
    /\bremediation_summary\s+TEXT\b/i,
    /\bresolved_invalidation_ids_json\s+JSONB\s+NOT NULL\s+DEFAULT\s+'\[\]'::jsonb\b/i,
    /\bactor\s+TEXT\s+NOT NULL\b/i,
    /\bidempotency_key\s+TEXT\s+NOT NULL\b/i,
    /\bverified_at\s+TIMESTAMPTZ\s+NOT NULL\s+DEFAULT\s+NOW\(\)/i
  ]) {
    assert.match(sqlNoComments, columnPattern);
  }

  // 2. Both approved composite Foreign Keys binding existing candidate keys
  assert.match(
    sqlNoComments,
    /CONSTRAINT\s+fk_source_baselines_exact_revision\s+FOREIGN KEY\s*\(\s*spec_revision_id,\s*spec_revision,\s*snapshot_hash\s*\)\s+REFERENCES\s+spec_revisions\s*\(\s*id,\s*spec_revision,\s*snapshot_hash\s*\)\s+ON DELETE RESTRICT/i
  );
  assert.match(
    sqlNoComments,
    /CONSTRAINT\s+fk_source_baselines_feature_revision\s+FOREIGN KEY\s*\(\s*feature_record_id,\s*spec_revision_id\s*\)\s+REFERENCES\s+spec_revisions\s*\(\s*feature_record_id,\s*id\s*\)\s+ON DELETE RESTRICT/i
  );

  // 3. Both approved UNIQUE constraints + supporting index
  assert.match(
    sqlNoComments,
    /CONSTRAINT\s+uq_source_baselines_one_verified_per_revision\s+UNIQUE\s*\(\s*spec_revision_id\s*\)/i
  );
  assert.match(
    sqlNoComments,
    /CONSTRAINT\s+uq_source_baselines_idempotency_key\s+UNIQUE\s*\(\s*idempotency_key\s*\)/i
  );
  assert.match(
    sqlNoComments,
    /CREATE INDEX\s+idx_source_baselines_feature_verified\s+ON\s+spec_revision_source_baselines\s*\(\s*feature_record_id,\s*verified_at\s+DESC\s*\)/i
  );

  // 4. All 9 approved CHECK constraints
  for (const checkName of [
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
    assert.match(sqlNoComments, new RegExp(`CONSTRAINT\\s+${checkName}\\s+CHECK`, "i"));
  }
  assert.match(sqlNoComments, /'ai',\s*'llm',\s*'bot',\s*'agent',\s*'codex',\s*'antigravity',\s*'system',\s*'auto'/i);

  // 5. Required integrity trigger (`T2 -> T3 -> T4a` canonical FOR SHARE order, 23503/23514) & immutability trigger
  assert.match(sqlNoComments, /CREATE OR REPLACE FUNCTION\s+factory_validate_source_baseline\(\)/i);
  assert.match(
    sqlNoComments,
    /CREATE TRIGGER\s+trg_source_baselines_validate_integrity\s+BEFORE INSERT ON\s+spec_revision_source_baselines\s+FOR EACH ROW EXECUTE FUNCTION\s+factory_validate_source_baseline\(\)/i
  );
  assert.match(
    sqlNoComments,
    /CREATE TRIGGER\s+trg_spec_revision_source_baselines_immutable\s+BEFORE UPDATE OR DELETE ON\s+spec_revision_source_baselines\s+FOR EACH ROW EXECUTE FUNCTION\s+factory_prevent_mutation\(\)/i
  );
  assert.match(sqlNoComments, /ERRCODE\s*=\s*'23503'/i);
  assert.match(sqlNoComments, /ERRCODE\s*=\s*'23514'/i);

  // Verify trigger locks T2 features -> T3 spec_revisions -> T4a spec_approvals in strictly ascending order
  const idxT2 = sqlNoComments.search(/FROM\s+features\b[\s\S]*?FOR SHARE/i);
  const idxT3 = sqlNoComments.search(/FROM\s+spec_revisions\b[\s\S]*?FOR SHARE/i);
  const idxT4a = sqlNoComments.search(/FROM\s+spec_approvals\b[\s\S]*?ORDER BY\s+id\s+ASC\s+FOR SHARE/i);
  assert.ok(idxT2 > 0 && idxT3 > idxT2 && idxT4a > idxT3, "Trigger must lock T2 -> T3 -> T4a in ascending order");

  // 6. Explicit Exclusions: strictly additive, zero forbidden mutations or backfills
  assert.doesNotMatch(sqlNoComments, /\bALTER TABLE\b/i, "Migration 0009 must NOT alter existing tables");
  assert.doesNotMatch(sqlNoComments, /\bINSERT INTO\b/i, "Migration 0009 must NOT backfill or synthesize rows");
  assert.doesNotMatch(sqlNoComments, /\bUPDATE\s+(?!OR\s+DELETE\b)/i, "Migration 0009 must NOT run UPDATE statements");
  assert.doesNotMatch(sqlNoComments, /\bDELETE FROM\b/i, "Migration 0009 must NOT delete existing records");
  assert.doesNotMatch(sqlNoComments, /\bDROP TABLE\b/i, "Migration 0009 must NOT drop tables");
  assert.doesNotMatch(sqlNoComments, /\bTRUNCATE\b/i, "Migration 0009 must NOT truncate tables");
  assert.doesNotMatch(sqlNoComments, /\bBlocked\b[\s\S]{0,40}\bReady\b/i, "Migration 0009 must NOT add Blocked -> Ready");
  assert.doesNotMatch(sqlNoComments, /\bFROM\s+(tasks|task_runs|task_attempts|resource_leases)\b/i, "Trigger must NOT lock T5..T7 tables");
});
