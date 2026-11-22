-- Mobile Game Agent Factory — Release Signing Chain Integrity, Artifact Immutability & Fencing Index (FRR-004 & FRR-006)
-- Strictly additive migration. Does NOT modify migrations 0001 through 0006.
-- Enforces:
--   1. Non-destructive preflight validation before applying stronger integrity triggers.
--   2. Append-only immutability on `product_artifacts` (no UPDATE or DELETE after registration).
--   3. Release-eligible artifact_type enforcement (`apk`, `aab`, `ipa`) on `release_approvals` and `signing_events`.
--   4. Complete `signing_events` invariants (`PASS` requires non-null distinct `production_signed` signed artifact of matching type; non-`PASS` forbids non-null `signed_artifact_id`).
--   5. Verifiable `signing_events` (`status = 'PASS'`) linkage in `publish_approvals`, blocking cross-channel signed artifact substitution.
--   6. Per-(project_id, resource_type, slot_id) fencing lookup index for monotonic legacy-to-scoped fencing continuity.

-- 1. Non-destructive preflight check against any pre-existing malformed rows.
--    Never deletes or rewrites existing records; raises an explicit diagnostic error if
--    existing data violates the strengthened invariants.
DO $$
DECLARE
  v_bad_release_type_count BIGINT;
  v_bad_signing_pass_count BIGINT;
  v_bad_signing_nonpass_count BIGINT;
  v_bad_publish_chain_count BIGINT;
BEGIN
  SELECT COUNT(*)
  INTO v_bad_release_type_count
  FROM release_approvals ra
  JOIN product_artifacts pa ON pa.id = ra.artifact_id
  WHERE pa.artifact_type NOT IN ('apk', 'aab', 'ipa');

  IF v_bad_release_type_count > 0 THEN
    RAISE EXCEPTION
      'Migration 0007 preflight failed: % release_approvals row(s) reference non-release product_artifacts (expected artifact_type IN apk, aab, ipa).',
      v_bad_release_type_count;
  END IF;

  SELECT COUNT(*)
  INTO v_bad_signing_pass_count
  FROM signing_events se
  JOIN product_artifacts src ON src.id = se.source_artifact_id
  LEFT JOIN product_artifacts sgn ON sgn.id = se.signed_artifact_id
  WHERE se.status = 'PASS'
    AND (
      se.release_approval_id IS NULL
      OR se.signed_artifact_id IS NULL
      OR se.signed_artifact_sha256 IS NULL
      OR se.signed_artifact_id = se.source_artifact_id
      OR src.artifact_type NOT IN ('apk', 'aab', 'ipa')
      OR sgn.id IS NULL
      OR sgn.signing_status <> 'production_signed'
      OR sgn.artifact_type <> src.artifact_type
    );

  IF v_bad_signing_pass_count > 0 THEN
    RAISE EXCEPTION
      'Migration 0007 preflight failed: % PASS signing_events row(s) lack a valid distinct production_signed output artifact or approved release binding.',
      v_bad_signing_pass_count;
  END IF;

  SELECT COUNT(*)
  INTO v_bad_signing_nonpass_count
  FROM signing_events se
  WHERE se.status <> 'PASS'
    AND (se.signed_artifact_id IS NOT NULL OR se.signed_artifact_sha256 IS NOT NULL);

  IF v_bad_signing_nonpass_count > 0 THEN
    RAISE EXCEPTION
      'Migration 0007 preflight failed: % non-PASS signing_events row(s) attach a non-null signed_artifact_id or signed_artifact_sha256.',
      v_bad_signing_nonpass_count;
  END IF;

  SELECT COUNT(*)
  INTO v_bad_publish_chain_count
  FROM publish_approvals pa
  JOIN release_approvals ra ON ra.id = pa.release_approval_id
  WHERE NOT EXISTS (
    SELECT 1
    FROM signing_events se
    WHERE se.status = 'PASS'
      AND se.project_id = pa.project_id
      AND se.feature_record_id = pa.feature_record_id
      AND se.spec_revision_id = pa.spec_revision_id
      AND se.release_approval_id = pa.release_approval_id
      AND se.source_artifact_id = ra.artifact_id
      AND se.signed_artifact_id = pa.signed_artifact_id
      AND se.signed_artifact_sha256 = pa.signed_artifact_sha256
      AND se.release_channel = pa.release_channel
  );

  IF v_bad_publish_chain_count > 0 THEN
    RAISE EXCEPTION
      'Migration 0007 preflight failed: % publish_approvals row(s) lack an authoritative PASS signing_events chain linking release_approval_id, source artifact, signed_artifact_id, and release_channel.',
      v_bad_publish_chain_count;
  END IF;
END;
$$;

-- 2. Append-only immutability on `product_artifacts`.
--    Production signing registers a separate `product_artifacts` row (`signing_status = 'production_signed'`)
--    rather than mutating an existing source artifact in place.
CREATE OR REPLACE FUNCTION factory_prevent_product_artifact_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION
    'product_artifacts rows are append-only and immutable after registration (id=%, op=%).',
    OLD.id,
    TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_product_artifacts_immutable ON product_artifacts;
CREATE TRIGGER trg_product_artifacts_immutable
BEFORE UPDATE OR DELETE ON product_artifacts
FOR EACH ROW
EXECUTE FUNCTION factory_prevent_product_artifact_mutation();

-- 3. Strengthen `release_approvals` trigger to enforce release-eligible artifact_type (`apk`, `aab`, `ipa`).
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
    RAISE EXCEPTION 'Release approval references unknown product_artifacts row %', NEW.artifact_id;
  END IF;

  IF v_artifact.artifact_type NOT IN ('apk', 'aab', 'ipa') THEN
    RAISE EXCEPTION
      'Release approval artifact % has non-release artifact_type "%" (expected apk, aab, or ipa)',
      NEW.artifact_id,
      v_artifact.artifact_type;
  END IF;

  IF v_artifact.project_id <> NEW.project_id
     OR v_artifact.feature_record_id <> NEW.feature_record_id
     OR v_artifact.spec_revision_id <> NEW.spec_revision_id
     OR v_artifact.spec_revision <> NEW.spec_revision
     OR v_artifact.snapshot_hash <> NEW.snapshot_hash THEN
    RAISE EXCEPTION
      'Release approval ownership/revision mismatch for artifact % (expected project=%, feature=%, rev=%)',
      NEW.artifact_id, v_artifact.project_id, v_artifact.feature_record_id, v_artifact.spec_revision_id;
  END IF;

  IF v_artifact.sha256 <> NEW.artifact_sha256 THEN
    RAISE EXCEPTION
      'Release approval artifact_sha256 (%) does not match product_artifacts.sha256 (%) for artifact %',
      NEW.artifact_sha256, v_artifact.sha256, NEW.artifact_id;
  END IF;

  SELECT project_id, feature_record_id
  INTO v_rev_project_id, v_rev_feature_id
  FROM spec_revisions
  WHERE id = NEW.spec_revision_id;

  IF NOT FOUND OR v_rev_project_id <> NEW.project_id OR v_rev_feature_id <> NEW.feature_record_id THEN
    RAISE EXCEPTION 'Release approval spec_revision_id % does not belong to project/feature', NEW.spec_revision_id;
  END IF;

  RETURN NEW;
END;
$$;

-- 4. Strengthen `signing_events` trigger with complete signed-artifact and status invariants.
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
    RAISE EXCEPTION 'Signing event references unknown source_artifact_id %', NEW.source_artifact_id;
  END IF;

  IF v_source.artifact_type NOT IN ('apk', 'aab', 'ipa') THEN
    RAISE EXCEPTION
      'Signing event source_artifact_id % has non-release artifact_type "%" (expected apk, aab, or ipa)',
      NEW.source_artifact_id,
      v_source.artifact_type;
  END IF;

  IF v_source.project_id <> NEW.project_id
     OR v_source.feature_record_id <> NEW.feature_record_id
     OR v_source.spec_revision_id <> NEW.spec_revision_id
     OR v_source.sha256 <> NEW.source_artifact_sha256 THEN
    RAISE EXCEPTION 'Signing event source artifact ownership/SHA-256 mismatch for %', NEW.source_artifact_id;
  END IF;

  IF NEW.status <> 'PASS' THEN
    IF NEW.signed_artifact_id IS NOT NULL OR NEW.signed_artifact_sha256 IS NOT NULL THEN
      RAISE EXCEPTION
        'Non-PASS signing event (status=%) must not reference signed_artifact_id or signed_artifact_sha256',
        NEW.status;
    END IF;
  END IF;

  IF NEW.status = 'PASS' THEN
    IF NEW.release_approval_id IS NULL THEN
      RAISE EXCEPTION 'Signing event with status=PASS requires a non-null approved release_approval_id';
    END IF;
    IF NEW.signed_artifact_id IS NULL OR NEW.signed_artifact_sha256 IS NULL THEN
      RAISE EXCEPTION 'Signing event with status=PASS requires non-null signed_artifact_id and signed_artifact_sha256';
    END IF;
    IF NEW.signed_artifact_id = NEW.source_artifact_id THEN
      RAISE EXCEPTION
        'Signing event with status=PASS forbids in-place substitution (signed_artifact_id must differ from source_artifact_id)';
    END IF;
  END IF;

  IF NEW.signed_artifact_id IS NOT NULL THEN
    IF NEW.signed_artifact_sha256 IS NULL THEN
      RAISE EXCEPTION 'Signing event with signed_artifact_id requires non-null signed_artifact_sha256';
    END IF;

    SELECT *
    INTO v_signed
    FROM product_artifacts
    WHERE id = NEW.signed_artifact_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Signing event references unknown signed_artifact_id %', NEW.signed_artifact_id;
    END IF;

    IF v_signed.project_id <> NEW.project_id
       OR v_signed.feature_record_id <> NEW.feature_record_id
       OR v_signed.spec_revision_id <> NEW.spec_revision_id
       OR v_signed.sha256 <> NEW.signed_artifact_sha256 THEN
      RAISE EXCEPTION 'Signing event signed artifact ownership/SHA-256 mismatch for %', NEW.signed_artifact_id;
    END IF;

    IF v_signed.signing_status <> 'production_signed' THEN
      RAISE EXCEPTION
        'Signing event signed_artifact_id % must have signing_status=production_signed (found %)',
        NEW.signed_artifact_id,
        v_signed.signing_status;
    END IF;

    IF v_signed.artifact_type <> v_source.artifact_type THEN
      RAISE EXCEPTION
        'Signing event signed_artifact_id % artifact_type (%) does not match source artifact_type (%)',
        NEW.signed_artifact_id,
        v_signed.artifact_type,
        v_source.artifact_type;
    END IF;
  END IF;

  IF NEW.release_approval_id IS NOT NULL THEN
    SELECT *
    INTO v_approval
    FROM release_approvals
    WHERE id = NEW.release_approval_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Signing event references unknown release_approval_id %', NEW.release_approval_id;
    END IF;

    IF v_approval.project_id <> NEW.project_id
       OR v_approval.feature_record_id <> NEW.feature_record_id
       OR v_approval.spec_revision_id <> NEW.spec_revision_id
       OR v_approval.artifact_id <> NEW.source_artifact_id
       OR v_approval.release_channel <> NEW.release_channel THEN
      RAISE EXCEPTION
        'Signing event release_approval_id % does not match source artifact/channel/ownership',
        NEW.release_approval_id;
    END IF;

    IF NEW.status = 'PASS' AND v_approval.decision <> 'approved' THEN
      RAISE EXCEPTION 'Signing event with status=PASS requires release_approval_id % decision=approved', NEW.release_approval_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 5. Strengthen `publish_approvals` trigger to require an authoritative PASS signing event
--    linking release_approval_id -> source_artifact -> signed_artifact -> release_channel.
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
    RAISE EXCEPTION 'Publish approval references unknown release_approval_id %', NEW.release_approval_id;
  END IF;

  IF v_release.decision <> 'approved' THEN
    RAISE EXCEPTION 'Publish approval requires release_approval_id % decision=approved (found %)', NEW.release_approval_id, v_release.decision;
  END IF;

  IF v_release.project_id <> NEW.project_id
     OR v_release.feature_record_id <> NEW.feature_record_id
     OR v_release.spec_revision_id <> NEW.spec_revision_id
     OR v_release.release_channel <> NEW.release_channel THEN
    RAISE EXCEPTION
      'Publish approval ownership/channel mismatch with release_approval_id %',
      NEW.release_approval_id;
  END IF;

  SELECT *
  INTO v_signed
  FROM product_artifacts
  WHERE id = NEW.signed_artifact_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publish approval references unknown signed_artifact_id %', NEW.signed_artifact_id;
  END IF;

  IF v_signed.project_id <> NEW.project_id
     OR v_signed.feature_record_id <> NEW.feature_record_id
     OR v_signed.spec_revision_id <> NEW.spec_revision_id
     OR v_signed.sha256 <> NEW.signed_artifact_sha256 THEN
    RAISE EXCEPTION 'Publish approval signed artifact ownership/SHA-256 mismatch for %', NEW.signed_artifact_id;
  END IF;

  IF v_signed.signing_status <> 'production_signed' THEN
    RAISE EXCEPTION
      'Publish approval requires signed_artifact_id % with signing_status=production_signed (found %)',
      NEW.signed_artifact_id, v_signed.signing_status;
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
      NEW.release_channel;
  END IF;

  RETURN NEW;
END;
$$;

-- 6. Supporting indexes for PASS signing-chain lookup and monotonic per-slot fencing continuity.
CREATE INDEX IF NOT EXISTS idx_signing_events_pass_chain
  ON signing_events (release_approval_id, signed_artifact_id, release_channel)
  WHERE status = 'PASS';

CREATE INDEX IF NOT EXISTS idx_resource_leases_project_type_slot_fencing
  ON resource_leases (project_id, resource_type, slot_id, fencing_token DESC);
