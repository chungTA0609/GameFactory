-- Mobile Game Agent Factory — Initial PostgreSQL Schema (FCT-P0-04)
-- Approved architecture baseline: MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md
-- 100% deterministic Control Plane persistence (0 LLM tokens).

CREATE OR REPLACE FUNCTION factory_prevent_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Table % is immutable/append-only; % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$;

-- 1. Projects
CREATE TABLE projects (
  id UUID PRIMARY KEY,
  project_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  unity_project_path TEXT NOT NULL,
  unity_editor_version TEXT,
  default_review_gate_mode TEXT NOT NULL DEFAULT 'per_task'
    CHECK (default_review_gate_mode IN ('per_task', 'milestone_only')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_projects_key_nonempty CHECK (LENGTH(TRIM(project_key)) > 0),
  CONSTRAINT chk_projects_name_nonempty CHECK (LENGTH(TRIM(name)) > 0)
);

-- 2. Features
CREATE TABLE features (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_id TEXT NOT NULL,
  title TEXT NOT NULL,
  review_gate_mode TEXT NOT NULL DEFAULT 'per_task'
    CHECK (review_gate_mode IN ('per_task', 'milestone_only')),
  git_branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'spec_pending'
    CHECK (status IN ('spec_pending', 'spec_approved', 'in_progress', 'human_review', 'completed', 'blocked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_features_project_feature_id UNIQUE (project_id, feature_id),
  CONSTRAINT chk_features_feature_id_slug CHECK (feature_id ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  CONSTRAINT chk_features_branch_nonempty CHECK (LENGTH(TRIM(git_branch)) > 0)
);

CREATE INDEX idx_features_project_id ON features (project_id);

-- 3. Immutable Spec Revisions (bound by revision ID + 4-file SHA-256 snapshot hash; never mutable 'latest')
CREATE TABLE spec_revisions (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision TEXT NOT NULL,
  snapshot_hash CHAR(64) NOT NULL,
  gdd_sha256 CHAR(64) NOT NULL,
  tech_spec_sha256 CHAR(64) NOT NULL,
  asset_manifest_sha256 CHAR(64) NOT NULL,
  tasks_json_sha256 CHAR(64) NOT NULL,
  gdd_metadata_json JSONB NOT NULL,
  tech_spec_metadata_json JSONB NOT NULL,
  asset_manifest_json JSONB NOT NULL,
  tasks_json JSONB NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_spec_revisions_feature_revision UNIQUE (feature_record_id, spec_revision),
  CONSTRAINT uq_spec_revisions_feature_snapshot UNIQUE (feature_record_id, snapshot_hash),
  CONSTRAINT uq_spec_revisions_id_rev_hash UNIQUE (id, spec_revision, snapshot_hash),
  CONSTRAINT uq_spec_revisions_id_rev UNIQUE (id, spec_revision),
  CONSTRAINT chk_spec_revisions_not_mutable_alias CHECK (
    LOWER(TRIM(spec_revision)) NOT IN (
      'latest', 'head', 'current', 'main', 'master', 'default', 'draft', 'wip', 'unapproved'
    )
  ),
  CONSTRAINT chk_spec_revisions_snapshot_sha256 CHECK (snapshot_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_spec_revisions_gdd_sha256 CHECK (gdd_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_spec_revisions_tech_spec_sha256 CHECK (tech_spec_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_spec_revisions_asset_sha256 CHECK (asset_manifest_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT chk_spec_revisions_tasks_sha256 CHECK (tasks_json_sha256 ~ '^[a-f0-9]{64}$')
);

CREATE INDEX idx_spec_revisions_project_feature ON spec_revisions (project_id, feature_record_id);

CREATE TRIGGER trg_spec_revisions_immutable
  BEFORE UPDATE OR DELETE ON spec_revisions
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();

-- 4. Spec Approvals (strictly bound to exact immutable spec_revision_id + spec_revision + snapshot_hash)
CREATE TABLE spec_approvals (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL,
  spec_revision TEXT NOT NULL,
  snapshot_hash CHAR(64) NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  actor TEXT NOT NULL,
  note TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_spec_approvals_exact_revision
    FOREIGN KEY (spec_revision_id, spec_revision, snapshot_hash)
    REFERENCES spec_revisions (id, spec_revision, snapshot_hash)
    ON DELETE RESTRICT,
  CONSTRAINT chk_spec_approvals_human_actor CHECK (
    LENGTH(TRIM(actor)) > 0
    AND LOWER(TRIM(actor)) NOT IN ('ai', 'llm', 'bot', 'agent', 'codex', 'antigravity', 'system', 'auto')
  )
);

CREATE UNIQUE INDEX uq_spec_approvals_one_approved_per_revision
  ON spec_approvals (spec_revision_id)
  WHERE decision = 'approved';

CREATE INDEX idx_spec_approvals_feature_revision
  ON spec_approvals (feature_record_id, spec_revision_id);

CREATE TRIGGER trg_spec_approvals_immutable
  BEFORE UPDATE OR DELETE ON spec_approvals
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();

-- 5. Runtime Tasks (per immutable spec revision)
CREATE TABLE tasks (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  task_key TEXT NOT NULL,
  title TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('asset', 'code_scene', 'build')),
  complexity TEXT NOT NULL CHECK (complexity IN ('deterministic', 'small_local', 'core_complex')),
  handler TEXT NOT NULL CHECK (handler IN ('asset_script', 'ci_build', 'antigravity', 'codex')),
  scope_json JSONB NOT NULL,
  acceptance_json JSONB NOT NULL,
  outputs_json JSONB,
  max_tokens INTEGER NOT NULL CHECK (max_tokens >= 0),
  max_turns INTEGER NOT NULL CHECK (max_turns >= 0),
  compile_retries INTEGER NOT NULL CHECK (compile_retries BETWEEN 0 AND 2),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (priority BETWEEN 0 AND 1000),
  is_milestone BOOLEAN NOT NULL DEFAULT FALSE,
  is_end_of_feature BOOLEAN NOT NULL DEFAULT FALSE,
  requires_human_review BOOLEAN NOT NULL DEFAULT TRUE,
  current_state TEXT NOT NULL DEFAULT 'Created'
    CHECK (current_state IN ('Created', 'Ready', 'Running', 'Static Check', 'Human Review', 'Completed', 'Failed', 'Blocked')),
  static_check_status TEXT
    CHECK (static_check_status IS NULL OR static_check_status IN ('pending', 'pass', 'fail', 'not_applicable', 'blocked')),
  latest_commit_sha TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_tasks_revision_task_key UNIQUE (spec_revision_id, task_key),
  CONSTRAINT chk_tasks_milestone_requires_review CHECK (
    NOT ((is_milestone OR is_end_of_feature) AND NOT requires_human_review)
  ),
  CONSTRAINT chk_tasks_budget_handler_policy CHECK (
    (handler IN ('asset_script', 'ci_build') AND max_tokens = 0 AND max_turns = 0 AND compile_retries = 0)
    OR
    (handler IN ('antigravity', 'codex') AND max_tokens > 0 AND max_turns > 0 AND compile_retries IN (1, 2))
  )
);

CREATE INDEX idx_tasks_feature_revision_state
  ON tasks (feature_record_id, spec_revision_id, current_state);

-- 6. Task DAG Dependencies
CREATE TABLE task_dependencies (
  spec_revision_id UUID NOT NULL REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  depends_on_task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (task_id, depends_on_task_id),
  CONSTRAINT chk_task_dependencies_no_self_edge CHECK (task_id <> depends_on_task_id)
);

CREATE INDEX idx_task_dependencies_revision ON task_dependencies (spec_revision_id);
CREATE INDEX idx_task_dependencies_upstream ON task_dependencies (depends_on_task_id);

-- 7. Task Runs
CREATE TABLE task_runs (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  run_number INTEGER NOT NULL CHECK (run_number >= 1),
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL
    CHECK (status IN ('created', 'ready', 'running', 'static_check', 'human_review', 'completed', 'failed', 'blocked')),
  before_task_ref TEXT,
  commit_sha TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_task_runs_task_run_number UNIQUE (task_id, run_number)
);

CREATE UNIQUE INDEX uq_task_runs_one_active_per_task
  ON task_runs (task_id)
  WHERE status IN ('ready', 'running', 'static_check');

CREATE INDEX idx_task_runs_task_id ON task_runs (task_id);

-- 8. Task Attempts (carries rework human_feedback snapshot + source_review_action_id)
CREATE TABLE task_attempts (
  id UUID PRIMARY KEY,
  task_run_id UUID NOT NULL REFERENCES task_runs(id) ON DELETE RESTRICT,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  attempt_kind TEXT NOT NULL DEFAULT 'initial'
    CHECK (attempt_kind IN ('initial', 'compile_retry', 'rework')),
  state TEXT NOT NULL
    CHECK (state IN ('Created', 'Ready', 'Running', 'Static Check', 'Human Review', 'Completed', 'Failed', 'Blocked')),
  idempotency_key TEXT NOT NULL UNIQUE,
  human_feedback TEXT,
  source_review_action_id UUID UNIQUE,
  error_slice TEXT,
  before_task_ref TEXT,
  commit_sha TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_task_attempts_task_attempt_number UNIQUE (task_id, attempt_number),
  CONSTRAINT chk_task_attempts_rework_feedback CHECK (
    (attempt_kind <> 'rework' AND source_review_action_id IS NULL)
    OR
    (
      attempt_kind = 'rework'
      AND source_review_action_id IS NOT NULL
      AND human_feedback IS NOT NULL
      AND LENGTH(TRIM(human_feedback)) > 0
    )
  )
);

CREATE UNIQUE INDEX uq_task_attempts_one_active_per_task
  ON task_attempts (task_id)
  WHERE state IN ('Ready', 'Running', 'Static Check');

CREATE INDEX idx_task_attempts_run_id ON task_attempts (task_run_id);
CREATE INDEX idx_task_attempts_task_id ON task_attempts (task_id);

-- 9. Review Actions (append-only; canonical human_feedback column, labeled review_note in CLI/UI)
CREATE TABLE review_actions (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL,
  spec_revision TEXT NOT NULL,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt_id UUID NOT NULL REFERENCES task_attempts(id) ON DELETE RESTRICT,
  actor TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'rework', 'block')),
  human_feedback TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_review_actions_exact_revision
    FOREIGN KEY (spec_revision_id, spec_revision)
    REFERENCES spec_revisions (id, spec_revision)
    ON DELETE RESTRICT,
  CONSTRAINT chk_review_actions_human_actor CHECK (
    LENGTH(TRIM(actor)) > 0
    AND LOWER(TRIM(actor)) NOT IN ('ai', 'llm', 'bot', 'agent', 'codex', 'antigravity', 'system', 'auto')
  ),
  CONSTRAINT chk_review_actions_rework_requires_feedback CHECK (
    decision <> 'rework'
    OR (human_feedback IS NOT NULL AND LENGTH(TRIM(human_feedback)) > 0)
  )
);

CREATE UNIQUE INDEX uq_review_actions_one_approve_per_attempt
  ON review_actions (attempt_id)
  WHERE decision = 'approve';

CREATE INDEX idx_review_actions_task_created
  ON review_actions (task_id, created_at DESC);

CREATE TRIGGER trg_review_actions_immutable
  BEFORE UPDATE OR DELETE ON review_actions
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();

ALTER TABLE task_attempts
  ADD CONSTRAINT fk_task_attempts_source_review_action
  FOREIGN KEY (source_review_action_id)
  REFERENCES review_actions(id)
  ON DELETE RESTRICT;

-- 10. Append-Only Audit Events
CREATE TABLE audit_events (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  task_id UUID REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt_id UUID REFERENCES task_attempts(id) ON DELETE RESTRICT,
  review_action_id UUID REFERENCES review_actions(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_audit_events_type_nonempty CHECK (LENGTH(TRIM(event_type)) > 0),
  CONSTRAINT chk_audit_events_actor_nonempty CHECK (LENGTH(TRIM(actor)) > 0)
);

CREATE INDEX idx_audit_events_project_created ON audit_events (project_id, created_at DESC);
CREATE INDEX idx_audit_events_task_created ON audit_events (task_id, created_at DESC);

CREATE TRIGGER trg_audit_events_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();

-- 11. Tool Usage & Cost Telemetry (append-only; tracks LLM, asset API, and build infra separately)
CREATE TABLE tool_usage_records (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT,
  spec_revision_id UUID NOT NULL REFERENCES spec_revisions(id) ON DELETE RESTRICT,
  task_id UUID REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt_id UUID REFERENCES task_attempts(id) ON DELETE RESTRICT,
  cost_category TEXT NOT NULL CHECK (cost_category IN ('llm', 'asset_api', 'build_infra')),
  handler TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  tool_name TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cached_input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
  estimated_cost_usd NUMERIC(12, 6) CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0),
  execution_status TEXT NOT NULL CHECK (execution_status IN ('succeeded', 'failed', 'blocked')),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_tool_usage_feature_category
  ON tool_usage_records (feature_record_id, cost_category, recorded_at DESC);
CREATE INDEX idx_tool_usage_attempt ON tool_usage_records (attempt_id);

CREATE TRIGGER trg_tool_usage_records_immutable
  BEFORE UPDATE OR DELETE ON tool_usage_records
  FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();

-- 12. Resource Leases (exclusive concurrency locks for fixed worktrees and Unity Editor slots)
CREATE TABLE resource_leases (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('worktree_slot', 'unity_editor', 'feature_branch')),
  resource_key TEXT NOT NULL,
  holder_id TEXT NOT NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt_id UUID REFERENCES task_attempts(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'expired')),
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ,
  CONSTRAINT chk_resource_leases_key_nonempty CHECK (LENGTH(TRIM(resource_key)) > 0),
  CONSTRAINT chk_resource_leases_holder_nonempty CHECK (LENGTH(TRIM(holder_id)) > 0),
  CONSTRAINT chk_resource_leases_expiry_valid CHECK (expires_at > acquired_at)
);

CREATE UNIQUE INDEX uq_resource_leases_one_active_per_resource
  ON resource_leases (project_id, resource_type, resource_key)
  WHERE status = 'active';

CREATE INDEX idx_resource_leases_active_expiry
  ON resource_leases (status, expires_at);
