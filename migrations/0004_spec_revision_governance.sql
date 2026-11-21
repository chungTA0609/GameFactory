-- Mobile Game Agent Factory — Exact Spec Revision Governance Migration (FCT-P1-02)
-- Extends 0001_initial_factory_schema.sql without modifying previously applied migrations
-- 0001, 0002, or 0003:
-- 1. Enforces a mandatory non-empty rejection reason on rejected spec_approvals rows.
-- 2. Enforces at most ONE immutable human governance decision (approved OR rejected)
--    per immutable spec revision so conflicting approve/reject races fail closed in PostgreSQL.
-- 3. Tracks the single active approved spec revision per feature via a composite FK
--    bound to (feature_record_id, id) so approving a new revision atomically supersedes
--    earlier revisions without deleting historical revisions, approvals, or completed work.

ALTER TABLE spec_approvals
  ADD CONSTRAINT chk_spec_approvals_rejection_reason_nonempty
    CHECK (decision <> 'rejected' OR (note IS NOT NULL AND LENGTH(TRIM(note)) > 0));

CREATE UNIQUE INDEX uq_spec_approvals_one_decision_per_revision
  ON spec_approvals (spec_revision_id);

ALTER TABLE spec_revisions
  ADD CONSTRAINT uq_spec_revisions_feature_id_pair
    UNIQUE (feature_record_id, id);

ALTER TABLE features
  ADD COLUMN active_spec_revision_id UUID;

ALTER TABLE features
  ADD CONSTRAINT fk_features_active_spec_revision
    FOREIGN KEY (id, active_spec_revision_id)
    REFERENCES spec_revisions (feature_record_id, id)
    ON DELETE RESTRICT;

CREATE INDEX idx_features_active_spec_revision
  ON features (active_spec_revision_id)
  WHERE active_spec_revision_id IS NOT NULL;

-- Backfill active_spec_revision_id for any pre-existing features that already recorded
-- an approved spec revision prior to migration 0004.
UPDATE features f
SET active_spec_revision_id = latest_approval.spec_revision_id
FROM (
  SELECT DISTINCT ON (sa.feature_record_id)
    sa.feature_record_id,
    sa.spec_revision_id
  FROM spec_approvals sa
  WHERE sa.decision = 'approved'
  ORDER BY sa.feature_record_id, sa.decided_at DESC, sa.id DESC
) AS latest_approval
WHERE f.id = latest_approval.feature_record_id
  AND f.active_spec_revision_id IS NULL;
