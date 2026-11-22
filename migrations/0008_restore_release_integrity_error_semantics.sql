-- Mobile Game Agent Factory — Restore Release Integrity SQLSTATE Error Semantics & Row-Locking (V2R-003)
-- Strictly additive migration. Does NOT modify migrations 0001 through 0007.
-- Restores:
--   1. `product_artifacts` append-only immutability trigger emits SQLSTATE `55000` with
--      `immutable/append-only` phrasing (matching `factory_prevent_mutation()` from 0001 and
--      `RepositoryError("DB_IMMUTABLE_RECORD")` classification).
--   2. `factory_validate_release_approval()` restores `FOR SHARE` on `spec_revisions` and
--      explicit `USING ERRCODE = '23503'` (missing reference) / `'23514'` (invariant violation)
--      while preserving every release-eligible artifact_type and ownership check from 0007.
--   3. `factory_validate_signing_event()` restores explicit `USING ERRCODE = '23503'` / `'23514'`
--      while preserving every PASS/non-PASS signed-artifact, type-match, and release-approval check from 0007.
--   4. `factory_validate_publish_approval()` restores explicit `USING ERRCODE = '23503'` / `'23514'`
--      while preserving the PASS `signing_events` release-chain check from 0007.

-- 1. Align `product_artifacts` immutability trigger with `0001` `factory_prevent_mutation()` (`55000`).
CREATE OR REPLACE FUNCTION factory_prevent_product_artifact_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION
    'Table % is immutable/append-only; % is not permitted (id=%)',
    TG_TABLE_NAME,
    TG_OP,
    OLD.id
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_product_artifacts_immutable ON product_artifacts;
CREATE TRIGGER trg_product_artifacts_immutable
BEFORE UPDATE OR DELETE ON product_artifacts
FOR EACH ROW
EXECUTE FUNCTION factory_prevent_mutation();

-- 2. Restore SQLSTATE classification and `spec_revisions FOR SHARE` in `factory_validate_release_approval()`.
CREATE OR REPLACE FUNCTION factory_validate_release_approval()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_artifact product_artifacts%ROWTYPE;
  v_rev_project_id UUID;
  v_rev_feature_id UUID;
BEGIN
  SELECT *
  INTO v_artifact
  FROM product_artifacts
  WHERE id = NEW.artifact_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Release approval references unknown product_artifacts row %',
      NEW.artifact_id
      USING ERRCODE = '23503';
  END IF;

  IF v_artifact.artifact_type NOT IN ('apk', 'aab', 'ipa') THEN
    RAISE EXCEPTION
      'Release approval artifact % has non-release artifact_type "%" (expected apk, aab, or ipa)',
      NEW.artifact_id,
      v_artifact.artifact_type
      USING ERRCODE = '23514';
  END IF;

  IF v_artifact.project_id <> NEW.project_id
     OR v_artifact.feature_record_id <> NEW.feature_record_id
     OR v_artifact.spec_revision_id <> NEW.spec_revision_id
     OR v_artifact.spec_revision <> NEW.spec_revision
     OR v_artifact.snapshot_hash <> NEW.snapshot_hash THEN
    RAISE EXCEPTION
      'Release approval ownership/revision mismatch for artifact % (expected project=%, feature=%, rev=%)',
      NEW.artifact_id, v_artifact.project_id, v_artifact.feature_record_id, v_artifact.spec_revision_id
      USING ERRCODE = '23514';
  END IF;

  IF v_artifact.sha256 <> NEW.artifact_sha256 THEN
    RAISE EXCEPTION
      'Release approval artifact_sha256 (%) does not match product_artifacts.sha256 (%) for artifact %',
      NEW.artifact_sha256, v_artifact.sha256, NEW.artifact_id
      USING ERRCODE = '23514';
  END IF;

  SELECT project_id, feature_record_id
  INTO v_rev_project_id, v_rev_feature_id
  FROM spec_revisions
  WHERE id = NEW.spec_revision_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Release approval references unknown spec_revision_id %',
      NEW.spec_revision_id
      USING ERRCODE = '23503';
  END IF;

  IF v_rev_project_id <> NEW.project_id OR v_rev_feature_id <> NEW.feature_record_id THEN
    RAISE EXCEPTION
      'Release approval spec_revision_id % does not belong to project/feature',
      NEW.spec_revision_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

-- 3. Restore SQLSTATE classification in `factory_validate_signing_event()` while preserving all 0007 invariants.
CREATE OR REPLACE FUNCTION factory_validate_signing_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_source product_artifacts%ROWTYPE;
  v_signed product_artifacts%ROWTYPE;
  v_approval release_approvals%ROWTYPE;
BEGIN
  SELECT *
  INTO v_source
  FROM product_artifacts
  WHERE id = NEW.source_artifact_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Signing event references unknown source_artifact_id %',
      NEW.source_artifact_id
      USING ERRCODE = '23503';
  END IF;

  IF v_source.artifact_type NOT IN ('apk', 'aab', 'ipa') THEN
    RAISE EXCEPTION
      'Signing event source_artifact_id % has non-release artifact_type "%" (expected apk, aab, or ipa)',
      NEW.source_artifact_id,
      v_source.artifact_type
      USING ERRCODE = '23514';
  END IF;

  IF v_source.project_id <> NEW.project_id
     OR v_source.feature_record_id <> NEW.feature_record_id
     OR v_source.spec_revision_id <> NEW.spec_revision_id
     OR v_source.sha256 <> NEW.source_artifact_sha256 THEN
    RAISE EXCEPTION
      'Signing event source artifact ownership/SHA-256 mismatch for %',
      NEW.source_artifact_id
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status <> 'PASS' THEN
    IF NEW.signed_artifact_id IS NOT NULL OR NEW.signed_artifact_sha256 IS NOT NULL THEN
      RAISE EXCEPTION
        'Non-PASS signing event (status=%) must not reference signed_artifact_id or signed_artifact_sha256',
        NEW.status
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status = 'PASS' THEN
    IF NEW.release_approval_id IS NULL THEN
      RAISE EXCEPTION
        'Signing event with status=PASS requires a non-null approved release_approval_id'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.signed_artifact_id IS NULL OR NEW.signed_artifact_sha256 IS NULL THEN
      RAISE EXCEPTION
        'Signing event with status=PASS requires non-null signed_artifact_id and signed_artifact_sha256'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.signed_artifact_id = NEW.source_artifact_id THEN
      RAISE EXCEPTION
        'Signing event with status=PASS forbids in-place substitution (signed_artifact_id must differ from source_artifact_id)'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.signed_artifact_id IS NOT NULL THEN
    IF NEW.signed_artifact_sha256 IS NULL THEN
      RAISE EXCEPTION
        'Signing event with signed_artifact_id requires non-null signed_artifact_sha256'
        USING ERRCODE = '23514';
    END IF;

    SELECT *
    INTO v_signed
    FROM product_artifacts
    WHERE id = NEW.signed_artifact_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'Signing event references unknown signed_artifact_id %',
        NEW.signed_artifact_id
        USING ERRCODE = '23503';
    END IF;

    IF v_signed.project_id <> NEW.project_id
       OR v_signed.feature_record_id <> NEW.feature_record_id
       OR v_signed.spec_revision_id <> NEW.spec_revision_id
       OR v_signed.sha256 <> NEW.signed_artifact_sha256 THEN
      RAISE EXCEPTION
        'Signing event signed artifact ownership/SHA-256 mismatch for %',
        NEW.signed_artifact_id
        USING ERRCODE = '23514';
    END IF;

    IF v_signed.signing_status <> 'production_signed' THEN
      RAISE EXCEPTION
        'Signing event signed_artifact_id % must have signing_status=production_signed (found %)',
        NEW.signed_artifact_id,
        v_signed.signing_status
        USING ERRCODE = '23514';
    END IF;

    IF v_signed.artifact_type <> v_source.artifact_type THEN
      RAISE EXCEPTION
        'Signing event signed_artifact_id % artifact_type (%) does not match source artifact_type (%)',
        NEW.signed_artifact_id,
        v_signed.artifact_type,
        v_source.artifact_type
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.release_approval_id IS NOT NULL THEN
    SELECT *
    INTO v_approval
    FROM release_approvals
    WHERE id = NEW.release_approval_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'Signing event references unknown release_approval_id %',
        NEW.release_approval_id
        USING ERRCODE = '23503';
    END IF;

    IF v_approval.project_id <> NEW.project_id
       OR v_approval.feature_record_id <> NEW.feature_record_id
       OR v_approval.spec_revision_id <> NEW.spec_revision_id
       OR v_approval.artifact_id <> NEW.source_artifact_id
       OR v_approval.release_channel <> NEW.release_channel THEN
      RAISE EXCEPTION
        'Signing event release_approval_id % does not match source artifact/channel/ownership',
        NEW.release_approval_id
        USING ERRCODE = '23514';
    END IF;

    IF NEW.status = 'PASS' AND v_approval.decision <> 'approved' THEN
      RAISE EXCEPTION
        'Signing event with status=PASS requires release_approval_id % decision=approved',
        NEW.release_approval_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 4. Restore SQLSTATE classification in `factory_validate_publish_approval()` while preserving all 0007 invariants.
CREATE OR REPLACE FUNCTION factory_validate_publish_approval()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_release release_approvals%ROWTYPE;
  v_signed product_artifacts%ROWTYPE;
  v_signing_event_id UUID;
BEGIN
  SELECT *
  INTO v_release
  FROM release_approvals
  WHERE id = NEW.release_approval_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Publish approval references unknown release_approval_id %',
      NEW.release_approval_id
      USING ERRCODE = '23503';
  END IF;

  IF v_release.decision <> 'approved' THEN
    RAISE EXCEPTION
      'Publish approval requires release_approval_id % decision=approved (found %)',
      NEW.release_approval_id,
      v_release.decision
      USING ERRCODE = '23514';
  END IF;

  IF v_release.project_id <> NEW.project_id
     OR v_release.feature_record_id <> NEW.feature_record_id
     OR v_release.spec_revision_id <> NEW.spec_revision_id
     OR v_release.release_channel <> NEW.release_channel THEN
    RAISE EXCEPTION
      'Publish approval ownership/channel mismatch with release_approval_id %',
      NEW.release_approval_id
      USING ERRCODE = '23514';
  END IF;

  SELECT *
  INTO v_signed
  FROM product_artifacts
  WHERE id = NEW.signed_artifact_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Publish approval references unknown signed_artifact_id %',
      NEW.signed_artifact_id
      USING ERRCODE = '23503';
  END IF;

  IF v_signed.project_id <> NEW.project_id
     OR v_signed.feature_record_id <> NEW.feature_record_id
     OR v_signed.spec_revision_id <> NEW.spec_revision_id
     OR v_signed.sha256 <> NEW.signed_artifact_sha256 THEN
    RAISE EXCEPTION
      'Publish approval signed artifact ownership/SHA-256 mismatch for %',
      NEW.signed_artifact_id
      USING ERRCODE = '23514';
  END IF;

  IF v_signed.signing_status <> 'production_signed' THEN
    RAISE EXCEPTION
      'Publish approval requires signed_artifact_id % with signing_status=production_signed (found %)',
      NEW.signed_artifact_id,
      v_signed.signing_status
      USING ERRCODE = '23514';
  END IF;

  SELECT se.id
  INTO v_signing_event_id
  FROM signing_events se
  WHERE se.status = 'PASS'
    AND se.project_id = NEW.project_id
    AND se.feature_record_id = NEW.feature_record_id
    AND se.spec_revision_id = NEW.spec_revision_id
    AND se.release_approval_id = NEW.release_approval_id
    AND se.source_artifact_id = v_release.artifact_id
    AND se.signed_artifact_id = NEW.signed_artifact_id
    AND se.signed_artifact_sha256 = NEW.signed_artifact_sha256
    AND se.release_channel = NEW.release_channel
  LIMIT 1
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'Publish approval blocked: no authoritative PASS signing_events record links release_approval_id=%, source_artifact_id=%, signed_artifact_id=%, and release_channel="%"',
      NEW.release_approval_id,
      v_release.artifact_id,
      NEW.signed_artifact_id,
      NEW.release_channel
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
