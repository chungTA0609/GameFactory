-- Mobile Game Agent Factory — Scoped Slot Leases & Release/Publish Integrity (FCR-004 & FCR-005)
-- Strictly additive migration preserving all historical rows and 0001..0005 immutability invariants.

-- =============================================================================
-- 1. FCR-004: Per-(project_id, resource_type, slot_id) Exclusive Holding Index
-- =============================================================================
-- Prevents coexistence of legacy unscoped rows (resource_key='slot-1', slot_id='slot-1')
-- and project-scoped rows (resource_key='<project_id>:slot-1', slot_id='slot-1') for the
-- same project slot without mutating or deleting historical rows.
CREATE UNIQUE INDEX IF NOT EXISTS uq_resource_leases_one_holding_per_project_slot
  ON resource_leases (project_id, resource_type, slot_id)
  WHERE status IN ('active', 'recovery_blocked');

-- Supports fast cross-project global concurrency checks inside transactional advisory locks.
CREATE INDEX IF NOT EXISTS idx_resource_leases_holding_global
  ON resource_leases (resource_type, status, project_id)
  WHERE status IN ('active', 'recovery_blocked');

-- =============================================================================
-- 2. FCR-005: Release, Signing & Publish Relational Ownership + Digest Integrity
-- =============================================================================
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_artifacts_ownership_digest
  ON product_artifacts (
    id,
    project_id,
    feature_record_id,
    spec_revision_id,
    spec_revision,
    snapshot_hash,
    sha256
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_release_approvals_ownership_channel
  ON release_approvals (
    id,
    project_id,
    feature_record_id,
    spec_revision_id,
    release_channel,
    decision
  );

CREATE OR REPLACE FUNCTION factory_validate_release_approval()
RETURNS TRIGGER AS $$
DECLARE
  v_artifact product_artifacts%ROWTYPE;
  v_revision spec_revisions%ROWTYPE;
BEGIN
  SELECT * INTO v_artifact
  FROM product_artifacts
  WHERE id = NEW.artifact_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Release approval references unknown product_artifact %', NEW.artifact_id
      USING ERRCODE = '23503';
  END IF;

  IF v_artifact.project_id <> NEW.project_id
     OR v_artifact.feature_record_id <> NEW.feature_record_id
     OR v_artifact.spec_revision_id <> NEW.spec_revision_id
     OR v_artifact.spec_revision <> NEW.spec_revision
     OR v_artifact.snapshot_hash <> NEW.snapshot_hash THEN
    RAISE EXCEPTION 'Release approval ownership/revision mismatch with product_artifact %', NEW.artifact_id
      USING ERRCODE = '23514';
  END IF;

  IF v_artifact.sha256 <> NEW.artifact_sha256 THEN
    RAISE EXCEPTION 'Release approval artifact_sha256 (%) does not match product_artifact sha256 (%)',
      NEW.artifact_sha256, v_artifact.sha256
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_revision
  FROM spec_revisions
  WHERE id = NEW.spec_revision_id
  FOR SHARE;

  IF NOT FOUND
     OR v_revision.project_id <> NEW.project_id
     OR v_revision.feature_record_id <> NEW.feature_record_id THEN
    RAISE EXCEPTION 'Release approval spec_revision % does not belong to project/feature', NEW.spec_revision_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_release_approvals_validate_integrity ON release_approvals;
CREATE TRIGGER trg_release_approvals_validate_integrity
  BEFORE INSERT ON release_approvals
  FOR EACH ROW EXECUTE FUNCTION factory_validate_release_approval();

CREATE OR REPLACE FUNCTION factory_validate_signing_event()
RETURNS TRIGGER AS $$
DECLARE
  v_source product_artifacts%ROWTYPE;
  v_signed product_artifacts%ROWTYPE;
  v_approval release_approvals%ROWTYPE;
BEGIN
  SELECT * INTO v_source
  FROM product_artifacts
  WHERE id = NEW.source_artifact_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Signing event references unknown source_artifact_id %', NEW.source_artifact_id
      USING ERRCODE = '23503';
  END IF;

  IF v_source.project_id <> NEW.project_id
     OR v_source.feature_record_id <> NEW.feature_record_id
     OR v_source.spec_revision_id <> NEW.spec_revision_id
     OR v_source.sha256 <> NEW.source_artifact_sha256 THEN
    RAISE EXCEPTION 'Signing event source artifact ownership/digest mismatch for %', NEW.source_artifact_id
      USING ERRCODE = '23514';
  END IF;

  IF NEW.signed_artifact_id IS NOT NULL THEN
    IF NEW.signed_artifact_sha256 IS NULL THEN
      RAISE EXCEPTION 'Signing event with signed_artifact_id requires non-null signed_artifact_sha256'
        USING ERRCODE = '23514';
    END IF;

    SELECT * INTO v_signed
    FROM product_artifacts
    WHERE id = NEW.signed_artifact_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Signing event references unknown signed_artifact_id %', NEW.signed_artifact_id
        USING ERRCODE = '23503';
    END IF;

    IF v_signed.project_id <> NEW.project_id
       OR v_signed.feature_record_id <> NEW.feature_record_id
       OR v_signed.spec_revision_id <> NEW.spec_revision_id
       OR v_signed.sha256 <> NEW.signed_artifact_sha256 THEN
      RAISE EXCEPTION 'Signing event signed artifact ownership/digest mismatch for %', NEW.signed_artifact_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.release_approval_id IS NOT NULL THEN
    SELECT * INTO v_approval
    FROM release_approvals
    WHERE id = NEW.release_approval_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Signing event references unknown release_approval_id %', NEW.release_approval_id
        USING ERRCODE = '23503';
    END IF;

    IF v_approval.project_id <> NEW.project_id
       OR v_approval.feature_record_id <> NEW.feature_record_id
       OR v_approval.spec_revision_id <> NEW.spec_revision_id
       OR v_approval.artifact_id <> NEW.source_artifact_id
       OR v_approval.release_channel <> NEW.release_channel THEN
      RAISE EXCEPTION 'Signing event release_approval % does not match source artifact/channel/ownership', NEW.release_approval_id
        USING ERRCODE = '23514';
    END IF;

    IF NEW.status = 'PASS' AND v_approval.decision <> 'approved' THEN
      RAISE EXCEPTION 'Signing event PASS requires release_approval % to have decision=approved', NEW.release_approval_id
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.status = 'PASS' THEN
    RAISE EXCEPTION 'Signing event PASS requires a non-null approved release_approval_id'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_signing_events_validate_integrity ON signing_events;
CREATE TRIGGER trg_signing_events_validate_integrity
  BEFORE INSERT ON signing_events
  FOR EACH ROW EXECUTE FUNCTION factory_validate_signing_event();

CREATE OR REPLACE FUNCTION factory_validate_publish_approval()
RETURNS TRIGGER AS $$
DECLARE
  v_release release_approvals%ROWTYPE;
  v_signed product_artifacts%ROWTYPE;
BEGIN
  SELECT * INTO v_release
  FROM release_approvals
  WHERE id = NEW.release_approval_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publish approval references unknown release_approval_id %', NEW.release_approval_id
      USING ERRCODE = '23503';
  END IF;

  IF v_release.project_id <> NEW.project_id
     OR v_release.feature_record_id <> NEW.feature_record_id
     OR v_release.spec_revision_id <> NEW.spec_revision_id
     OR v_release.release_channel <> NEW.release_channel THEN
    RAISE EXCEPTION 'Publish approval ownership/channel mismatch with release_approval %', NEW.release_approval_id
      USING ERRCODE = '23514';
  END IF;

  IF v_release.decision <> 'approved' THEN
    RAISE EXCEPTION 'Publish approval requires release_approval % to have decision=approved (found %)',
      NEW.release_approval_id, v_release.decision
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_signed
  FROM product_artifacts
  WHERE id = NEW.signed_artifact_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publish approval references unknown signed_artifact_id %', NEW.signed_artifact_id
      USING ERRCODE = '23503';
  END IF;

  IF v_signed.project_id <> NEW.project_id
     OR v_signed.feature_record_id <> NEW.feature_record_id
     OR v_signed.spec_revision_id <> NEW.spec_revision_id
     OR v_signed.sha256 <> NEW.signed_artifact_sha256 THEN
    RAISE EXCEPTION 'Publish approval ownership/digest mismatch with signed_artifact %', NEW.signed_artifact_id
      USING ERRCODE = '23514';
  END IF;

  IF v_signed.signing_status <> 'production_signed' THEN
    RAISE EXCEPTION 'Publish approval requires signed_artifact % to have signing_status=production_signed (found %)',
      NEW.signed_artifact_id, v_signed.signing_status
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_publish_approvals_validate_integrity ON publish_approvals;
CREATE TRIGGER trg_publish_approvals_validate_integrity
  BEFORE INSERT ON publish_approvals
  FOR EACH ROW EXECUTE FUNCTION factory_validate_publish_approval();
