-- Mobile Game Agent Factory — Phase P2 Artifacts, Builds, Release Signing & Publishing Gates (FCT-P2-03 & FCT-P2-04)
-- Strictly additive migration preserving all FCT-P0-04..P1-02 tables and immutable triggers.
-- Separates: (1) Spec Approval, (2) Task Human Review, (3) Release Signing Approval, (4) Store Publishing Approval.

-- 1. Build Records (internal Android APK/AAB and optional macOS/iOS exports/archives)
CREATE TABLE build_records (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL,
  spec_revision TEXT NOT NULL,
  snapshot_hash CHAR(64) NOT NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt_id UUID REFERENCES task_attempts(id) ON DELETE RESTRICT,
  git_commit_sha TEXT,
  build_target TEXT NOT NULL CHECK (build_target IN ('android', 'ios')),
  output_format TEXT NOT NULL CHECK (output_format IN ('apk', 'aab', 'xcode_project', 'ipa')),
  unity_version TEXT,
  build_configuration TEXT NOT NULL DEFAULT 'development',
  build_status TEXT NOT NULL
    CHECK (build_status IN ('PASS', 'FAIL', 'BLOCKED', 'NOT_VERIFIED', 'DEFERRED_PLATFORM_UNAVAILABLE')),
  signing_status TEXT NOT NULL DEFAULT 'debug_internal'
    CHECK (signing_status IN ('unsigned', 'debug_internal', 'production_signed')),
  summary TEXT NOT NULL,
  error_slice TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_build_records_exact_revision
    FOREIGN KEY (spec_revision_id, spec_revision, snapshot_hash)
    REFERENCES spec_revisions (id, spec_revision, snapshot_hash)
    ON DELETE RESTRICT
);

CREATE INDEX idx_build_records_feature_created
  ON build_records (feature_record_id, created_at DESC);
CREATE INDEX idx_build_records_revision
  ON build_records (spec_revision_id, build_target);

-- 2. Product Artifacts (ONLY approved product artifact types; operational logs are NOT gameplay test reports)
CREATE TABLE product_artifacts (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL,
  spec_revision TEXT NOT NULL,
  snapshot_hash CHAR(64) NOT NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt_id UUID REFERENCES task_attempts(id) ON DELETE RESTRICT,
  build_record_id UUID REFERENCES build_records(id) ON DELETE RESTRICT,
  git_commit_sha TEXT,
  artifact_type TEXT NOT NULL
    CHECK (artifact_type IN ('apk', 'aab', 'ipa', 'source_ref', 'asset_ref', 'unity_scene', 'unity_prefab')),
  storage_backend TEXT NOT NULL DEFAULT 'local_fs'
    CHECK (storage_backend IN ('local_fs', 'object_storage')),
  storage_ref TEXT NOT NULL,
  file_name TEXT NOT NULL,
  byte_length BIGINT CHECK (byte_length IS NULL OR byte_length >= 0),
  sha256 CHAR(64) NOT NULL,
  build_target TEXT CHECK (build_target IS NULL OR build_target IN ('android', 'ios')),
  unity_version TEXT,
  build_configuration TEXT,
  signing_status TEXT NOT NULL DEFAULT 'unsigned'
    CHECK (signing_status IN ('unsigned', 'debug_internal', 'production_signed')),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_product_artifacts_exact_revision
    FOREIGN KEY (spec_revision_id, spec_revision, snapshot_hash)
    REFERENCES spec_revisions (id, spec_revision, snapshot_hash)
    ON DELETE RESTRICT,
  CONSTRAINT chk_product_artifacts_sha256 CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_product_artifacts_storage_ref_nonempty CHECK (LENGTH(TRIM(storage_ref)) > 0),
  CONSTRAINT chk_product_artifacts_file_name_nonempty CHECK (LENGTH(TRIM(file_name)) > 0)
);

CREATE INDEX idx_product_artifacts_feature_created
  ON product_artifacts (feature_record_id, created_at DESC);
CREATE INDEX idx_product_artifacts_sha256
  ON product_artifacts (sha256);

-- 3. Immutable Human Release Signing Approvals (FCT-P2-03 — strictly separate from Spec Approval & Human Review)
CREATE TABLE release_approvals (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL,
  spec_revision TEXT NOT NULL,
  snapshot_hash CHAR(64) NOT NULL,
  artifact_id UUID NOT NULL REFERENCES product_artifacts(id) ON DELETE RESTRICT,
  artifact_sha256 CHAR(64) NOT NULL,
  release_channel TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  actor TEXT NOT NULL,
  identity_assurance_level TEXT NOT NULL
    CHECK (identity_assurance_level IN ('verified_ci_oidc', 'verified_signed_approver', 'trusted_local_cli_unauthenticated')),
  note TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_release_approvals_exact_revision
    FOREIGN KEY (spec_revision_id, spec_revision, snapshot_hash)
    REFERENCES spec_revisions (id, spec_revision, snapshot_hash)
    ON DELETE RESTRICT,
  CONSTRAINT chk_release_approvals_sha256 CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_release_approvals_channel_nonempty CHECK (LENGTH(TRIM(release_channel)) > 0),
  CONSTRAINT chk_release_approvals_human_actor CHECK (
    LENGTH(TRIM(actor)) > 0
    AND LOWER(TRIM(actor)) NOT IN ('ai', 'llm', 'bot', 'agent', 'codex', 'antigravity', 'system', 'auto')
  )
);

CREATE UNIQUE INDEX uq_release_approvals_one_approved_per_artifact_channel
  ON release_approvals (artifact_id, release_channel)
  WHERE decision = 'approved';

CREATE INDEX idx_release_approvals_feature_decided
  ON release_approvals (feature_record_id, decided_at DESC);

CREATE TRIGGER trg_release_approvals_immutable
  BEFORE UPDATE OR DELETE ON release_approvals
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();

-- 4. Immutable Signing Events Audit Trail (NEVER stores keystores, passwords, or decrypted secrets)
CREATE TABLE signing_events (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  release_approval_id UUID REFERENCES release_approvals(id) ON DELETE RESTRICT,
  source_artifact_id UUID NOT NULL REFERENCES product_artifacts(id) ON DELETE RESTRICT,
  source_artifact_sha256 CHAR(64) NOT NULL,
  signed_artifact_id UUID REFERENCES product_artifacts(id) ON DELETE RESTRICT,
  signed_artifact_sha256 CHAR(64),
  release_channel TEXT NOT NULL,
  signing_tool TEXT NOT NULL CHECK (signing_tool IN ('apksigner', 'jarsigner', 'codesign_xcode')),
  status TEXT NOT NULL CHECK (status IN ('PASS', 'FAIL', 'BLOCKED', 'NOT_VERIFIED')),
  actor TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_signing_events_source_sha256 CHECK (source_artifact_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_signing_events_signed_sha256 CHECK (
    signed_artifact_sha256 IS NULL OR signed_artifact_sha256 ~ '^[a-f0-9]{64}$'
  )
);

CREATE INDEX idx_signing_events_feature_created
  ON signing_events (feature_record_id, created_at DESC);

CREATE TRIGGER trg_signing_events_immutable
  BEFORE UPDATE OR DELETE ON signing_events
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();

-- 5. Immutable Publishing Approvals (SEPARATE explicit opt-in from Signing — FCT-P2-03 Section 6.5)
CREATE TABLE publish_approvals (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  release_approval_id UUID NOT NULL REFERENCES release_approvals(id) ON DELETE RESTRICT,
  signed_artifact_id UUID NOT NULL REFERENCES product_artifacts(id) ON DELETE RESTRICT,
  signed_artifact_sha256 CHAR(64) NOT NULL,
  store_target TEXT NOT NULL CHECK (store_target IN ('google_play', 'app_store_connect', 'internal_distribution')),
  release_channel TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  actor TEXT NOT NULL,
  identity_assurance_level TEXT NOT NULL
    CHECK (identity_assurance_level IN ('verified_ci_oidc', 'verified_signed_approver', 'trusted_local_cli_unauthenticated')),
  note TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_publish_approvals_sha256 CHECK (signed_artifact_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_publish_approvals_human_actor CHECK (
    LENGTH(TRIM(actor)) > 0
    AND LOWER(TRIM(actor)) NOT IN ('ai', 'llm', 'bot', 'agent', 'codex', 'antigravity', 'system', 'auto')
  )
);

CREATE UNIQUE INDEX uq_publish_approvals_one_approved_per_artifact_store
  ON publish_approvals (signed_artifact_id, store_target, release_channel)
  WHERE decision = 'approved';

CREATE TRIGGER trg_publish_approvals_immutable
  BEFORE UPDATE OR DELETE ON publish_approvals
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();
