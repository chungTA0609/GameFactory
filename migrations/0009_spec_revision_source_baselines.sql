-- Mobile Game Agent Factory — Immutable Human-Verified Source Baselines (P4-T05 / P4-DEC-005 Option A2)
-- Strictly additive migration preserving all migrations 0001..0008 and existing task state-machine invariants.
--
-- Design basis: Phase 4 Multi-Task Production Workflow Architecture v1.0 Approved (Section 7.2).
-- Authorization: MIGRATION-0009-CREATE-001 (P4-T05-FULL-COMPLETION-AUTHORIZATION-001).
--
-- Governance & scope invariants:
--   1. Stores accepted human-verified source baselines ONLY (`spec_revision_source_baselines`).
--      Rejected baseline proposals (`spec_revision.source_baseline_rejected`) and emergency
--      quarantine revocations (`spec_revision.source_baseline_invalidated`) remain in append-only
--      `audit_events` so rejected proposals never consume `UNIQUE (spec_revision_id)` and accepted
--      baseline rows are never updated or deleted.
--   2. Reuses verified existing candidate keys from migrations 0001 & 0004 without altering parent tables:
--        - `uq_spec_revisions_id_rev_hash` (`0001_initial_factory_schema.sql`)
--        - `uq_spec_revisions_feature_id_pair` (`0004_spec_revision_governance.sql`)
--   3. Enforces `(project_id, feature_record_id, feature_branch)` binding and approved `spec_approvals`
--      preconditions via `trg_source_baselines_validate_integrity` strictly in ascending canonical
--      lock order `T2 features(S) -> T3 spec_revisions(S) -> T4a spec_approvals(S, ORDER BY id ASC)`
--      (re-entrant with callers holding T2/T3/T4a locks; zero T5..T9 or cross-feature locks).
--   4. Enforces row immutability via existing `factory_prevent_mutation()` (`0001`, SQLSTATE `55000`).
--   5. Zero automatic backfill for legacy Phase 3 revisions; zero synthetic approvals; strictly
--      excludes unapproved `Blocked -> Ready` or any modification to `tasks` constraints.
--   6. `chk_source_baselines_human_actor` implements the approved denylist contract; local CLI actor
--      strings are NOT cryptographically authenticated (`trusted_local_cli_unauthenticated`).

CREATE TABLE spec_revision_source_baselines (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL,
  spec_revision TEXT NOT NULL,
  snapshot_hash CHAR(64) NOT NULL,
  feature_branch TEXT NOT NULL,
  baseline_commit_sha CHAR(40) NOT NULL,
  baseline_tree_sha CHAR(40) NOT NULL,
  verification_method TEXT NOT NULL,
  remediation_summary TEXT,
  resolved_invalidation_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  actor TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT fk_source_baselines_exact_revision
    FOREIGN KEY (spec_revision_id, spec_revision, snapshot_hash)
    REFERENCES spec_revisions (id, spec_revision, snapshot_hash)
    ON DELETE RESTRICT,

  CONSTRAINT fk_source_baselines_feature_revision
    FOREIGN KEY (feature_record_id, spec_revision_id)
    REFERENCES spec_revisions (feature_record_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT uq_source_baselines_one_verified_per_revision
    UNIQUE (spec_revision_id),

  CONSTRAINT uq_source_baselines_idempotency_key
    UNIQUE (idempotency_key),

  CONSTRAINT chk_source_baselines_snapshot_sha256
    CHECK (snapshot_hash ~ '^[a-f0-9]{64}$'),

  CONSTRAINT chk_source_baselines_commit_sha
    CHECK (baseline_commit_sha ~ '^[a-f0-9]{40}$'),

  CONSTRAINT chk_source_baselines_tree_sha
    CHECK (baseline_tree_sha ~ '^[a-f0-9]{40}$'),

  CONSTRAINT chk_source_baselines_branch_nonempty
    CHECK (LENGTH(TRIM(feature_branch)) > 0),

  CONSTRAINT chk_source_baselines_method
    CHECK (verification_method IN ('verified_clean_base', 'verified_remediation_commit')),

  CONSTRAINT chk_source_baselines_remediation_summary
    CHECK (
      verification_method <> 'verified_remediation_commit'
      OR (remediation_summary IS NOT NULL AND LENGTH(TRIM(remediation_summary)) > 0)
    ),

  CONSTRAINT chk_source_baselines_resolved_array
    CHECK (jsonb_typeof(resolved_invalidation_ids_json) = 'array'),

  CONSTRAINT chk_source_baselines_human_actor
    CHECK (
      LENGTH(TRIM(actor)) > 0
      AND LOWER(TRIM(actor)) NOT IN ('ai', 'llm', 'bot', 'agent', 'codex', 'antigravity', 'system', 'auto')
    ),

  CONSTRAINT chk_source_baselines_idempotency_nonempty
    CHECK (LENGTH(TRIM(idempotency_key)) > 0)
);

CREATE INDEX idx_source_baselines_feature_verified
  ON spec_revision_source_baselines (feature_record_id, verified_at DESC);

CREATE OR REPLACE FUNCTION factory_validate_source_baseline()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_feature features%ROWTYPE;
  v_revision spec_revisions%ROWTYPE;
  v_approval RECORD;
  v_approved_count INTEGER := 0;
  v_rejected_count INTEGER := 0;
BEGIN
  -- Tier 2: features FOR SHARE (re-entrant with callers holding T2 FOR UPDATE / FOR SHARE)
  SELECT *
  INTO v_feature
  FROM features
  WHERE id = NEW.feature_record_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Source baseline references unknown feature_record_id %',
      NEW.feature_record_id
      USING ERRCODE = '23503';
  END IF;

  IF v_feature.project_id <> NEW.project_id THEN
    RAISE EXCEPTION
      'Source baseline project_id (%) does not match feature % project_id (%)',
      NEW.project_id,
      NEW.feature_record_id,
      v_feature.project_id
      USING ERRCODE = '23514';
  END IF;

  IF v_feature.git_branch <> NEW.feature_branch THEN
    RAISE EXCEPTION
      'Source baseline feature_branch ("%") does not match feature % git_branch ("%")',
      NEW.feature_branch,
      NEW.feature_record_id,
      v_feature.git_branch
      USING ERRCODE = '23514';
  END IF;

  -- Tier 3: spec_revisions FOR SHARE (re-entrant with callers holding T3 FOR UPDATE / FOR SHARE)
  SELECT *
  INTO v_revision
  FROM spec_revisions
  WHERE id = NEW.spec_revision_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Source baseline references unknown spec_revision_id %',
      NEW.spec_revision_id
      USING ERRCODE = '23503';
  END IF;

  IF v_revision.project_id <> NEW.project_id
     OR v_revision.feature_record_id <> NEW.feature_record_id
     OR v_revision.spec_revision <> NEW.spec_revision
     OR v_revision.snapshot_hash <> NEW.snapshot_hash THEN
    RAISE EXCEPTION
      'Source baseline ownership/revision/snapshot mismatch with spec_revision %',
      NEW.spec_revision_id
      USING ERRCODE = '23514';
  END IF;

  -- Tier 4a: spec_approvals ORDER BY id ASC FOR SHARE (re-entrant with callers holding T4a FOR SHARE)
  FOR v_approval IN
    SELECT id, project_id, feature_record_id, spec_revision, snapshot_hash, decision
    FROM spec_approvals
    WHERE spec_revision_id = NEW.spec_revision_id
    ORDER BY id ASC
    FOR SHARE
  LOOP
    IF v_approval.decision = 'rejected' THEN
      v_rejected_count := v_rejected_count + 1;
    ELSIF v_approval.decision = 'approved' THEN
      IF v_approval.project_id <> NEW.project_id
         OR v_approval.feature_record_id <> NEW.feature_record_id
         OR v_approval.spec_revision <> NEW.spec_revision
         OR v_approval.snapshot_hash <> NEW.snapshot_hash THEN
        RAISE EXCEPTION
          'Source baseline conflicts with spec_approvals row % ownership/revision binding',
          v_approval.id
          USING ERRCODE = '23514';
      END IF;
      v_approved_count := v_approved_count + 1;
    END IF;
  END LOOP;

  IF v_rejected_count > 0 THEN
    RAISE EXCEPTION
      'Source baseline rejected: spec_revision % has a rejected spec_approvals decision',
      NEW.spec_revision_id
      USING ERRCODE = '23514';
  END IF;

  IF v_approved_count < 1 THEN
    RAISE EXCEPTION
      'Source baseline rejected: spec_revision % has no approved spec_approvals row',
      NEW.spec_revision_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_source_baselines_validate_integrity ON spec_revision_source_baselines;
CREATE TRIGGER trg_source_baselines_validate_integrity
  BEFORE INSERT ON spec_revision_source_baselines
  FOR EACH ROW EXECUTE FUNCTION factory_validate_source_baseline();

DROP TRIGGER IF EXISTS trg_spec_revision_source_baselines_immutable ON spec_revision_source_baselines;
CREATE TRIGGER trg_spec_revision_source_baselines_immutable
  BEFORE UPDATE OR DELETE ON spec_revision_source_baselines
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();
