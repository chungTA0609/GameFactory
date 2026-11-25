-- =============================================================================
-- Mobile Game Agent Factory — Least-Privilege PostgreSQL Role Provisioning
-- Requirement: DB-HARDEN-01 (REM-T03)
-- Schema Coverage: migrations/0001_initial_factory_schema.sql through
--                  migrations/0009_spec_revision_source_baselines.sql
--                  (+ schema_migrations)
-- =============================================================================
--
-- SECURITY & OPERATIONAL RULES:
--   1. ZERO hardcoded passwords. This script creates roles WITHOUT setting
--      passwords; assign strong, unique SCRAM-SHA-256 passwords out-of-band
--      via your secret manager / vault before enabling login in pg_hba.conf:
--        ALTER ROLE factory_migrator PASSWORD '<FROM_VAULT>';
--        ALTER ROLE factory_runtime  PASSWORD '<FROM_VAULT>';
--        ALTER ROLE factory_readonly PASSWORD '<FROM_VAULT>';
--   2. Run as a PostgreSQL database administrator (e.g. postgres) against the
--      target Control Plane database AFTER applying migrations 0001..0009 (or
--      before migrations to create roles & schema ownership, then re-run
--      after `factory db migrate` to apply exact per-table grants).
--   3. Idempotent & non-destructive: never drops tables, never deletes rows,
--      never alters historical migrations or immutability triggers.
--   4. Example psql invocation (never commit credentials):
--        psql "postgresql://<admin>@<host>:5432/<db_name>?sslmode=require" \
--          -v ON_ERROR_STOP=1 \
--          -v db_name=game_factory \
--          -v schema_name=public \
--          -v migrator_role=factory_migrator \
--          -v runtime_role=factory_runtime \
--          -v readonly_role=factory_readonly \
--          -f scripts/provision-postgres-roles.sql
--
-- LEAST-PRIVILEGE MATRIX (DERIVED FROM ACTUAL CONTROL PLANE SQL):
--   - factory_migrator:
--       NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
--       Owns schema_name, all 19 Factory tables, all 6 trigger functions, and
--       future migration objects. Used EXCLUSIVELY by `factory db migrate`
--       (`FACTORY_DATABASE_MIGRATION_URL`).
--   - factory_runtime:
--       NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
--       Schema USAGE only (ZERO CREATE -> DDL blocked with SQLSTATE 42501).
--       ZERO DELETE, ZERO TRUNCATE, ZERO TRIGGER, ZERO REFERENCES on ALL tables.
--       - schema_migrations: SELECT only.
--       - Append-only non-row-locked tables (projects, task_dependencies,
--         review_actions, audit_events, tool_usage_records, publish_approvals):
--         SELECT, INSERT only.
--       - Append-only / provenance row-locked tables (spec_revisions,
--         spec_approvals, spec_revision_source_baselines, build_records,
--         product_artifacts, release_approvals, signing_events):
--         SELECT, INSERT, plus column-scoped UPDATE (id) ONLY — the minimum
--         privilege required by PostgreSQL for `SELECT ... FOR SHARE / FOR UPDATE`
--         canonical lock ordering (`lock-order.ts` & triggers in 0006..0009).
--         Immutable tables remain additionally protected by owner-owned
--         `BEFORE UPDATE OR DELETE` triggers (`factory_prevent_mutation`,
--         SQLSTATE 55000), and non-`id` columns on `build_records` cannot be
--         modified.
--       - Mutable Control Plane workflow/lease state tables (features, tasks,
--         task_runs, task_attempts, resource_leases):
--         SELECT, INSERT, UPDATE only (ZERO DELETE / TRUNCATE).
--       Used by mutating CLI/Control Plane operations (`FACTORY_DATABASE_URL`).
--   - factory_readonly:
--       NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
--       Schema USAGE only (ZERO CREATE).
--       Strictly SELECT only across all 19 Factory tables; ZERO INSERT, UPDATE,
--       DELETE, TRUNCATE, TRIGGER.
--       Used by read-only CLI commands (`FACTORY_DATABASE_READONLY_URL`).
-- =============================================================================

\if :{?db_name}
\else
\set db_name game_factory
\endif

\if :{?schema_name}
\else
\set schema_name public
\endif

\if :{?migrator_role}
\else
\set migrator_role factory_migrator
\endif

\if :{?runtime_role}
\else
\set runtime_role factory_runtime
\endif

\if :{?readonly_role}
\else
\set readonly_role factory_readonly
\endif

BEGIN;

-- Store psql variables in transaction-local settings for safe dynamic SQL using %I.
SELECT set_config('factory.db_name', :'db_name', true);
SELECT set_config('factory.schema_name', :'schema_name', true);
SELECT set_config('factory.migrator_role', :'migrator_role', true);
SELECT set_config('factory.runtime_role', :'runtime_role', true);
SELECT set_config('factory.readonly_role', :'readonly_role', true);

-- =============================================================================
-- 1. Create & Harden Explicitly Separated Roles (Zero Hardcoded Passwords)
-- =============================================================================
DO $$
DECLARE
  v_migrator TEXT := current_setting('factory.migrator_role');
  v_runtime  TEXT := current_setting('factory.runtime_role');
  v_readonly TEXT := current_setting('factory.readonly_role');
  v_role     TEXT;
  v_priv_role TEXT;
BEGIN
  IF v_migrator = v_runtime OR v_migrator = v_readonly OR v_runtime = v_readonly THEN
    RAISE EXCEPTION
      'DB-HARDEN-01 violation: migrator_role (%), runtime_role (%), and readonly_role (%) must be three distinct PostgreSQL roles.',
      v_migrator, v_runtime, v_readonly;
  END IF;

  FOREACH v_role IN ARRAY ARRAY[v_migrator, v_runtime, v_readonly] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',
        v_role
      );
    ELSE
      EXECUTE format(
        'ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',
        v_role
      );
    END IF;

    -- Prevent privilege escalation via accidental membership in predefined server-admin roles.
    FOREACH v_priv_role IN ARRAY ARRAY[
      'pg_read_server_files',
      'pg_write_server_files',
      'pg_execute_server_program',
      'pg_signal_backend',
      'pg_checkpoint',
      'pg_create_subscription',
      'pg_maintain'
    ] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_priv_role) THEN
        EXECUTE format('REVOKE %I FROM %I', v_priv_role, v_role);
      END IF;
    END LOOP;
  END LOOP;

  -- Explicitly ensure zero cross-membership between the three Factory roles.
  EXECUTE format('REVOKE %I FROM %I, %I', v_migrator, v_runtime, v_readonly);
  EXECUTE format('REVOKE %I FROM %I, %I', v_runtime, v_migrator, v_readonly);
  EXECUTE format('REVOKE %I FROM %I, %I', v_readonly, v_migrator, v_runtime);
END
$$;

-- =============================================================================
-- 2. Database & Schema Hardening (Prevent PUBLIC DDL / Privilege Escalation)
-- =============================================================================
DO $$
DECLARE
  v_db       TEXT := current_setting('factory.db_name');
  v_schema   TEXT := current_setting('factory.schema_name');
  v_migrator TEXT := current_setting('factory.migrator_role');
  v_runtime  TEXT := current_setting('factory.runtime_role');
  v_readonly TEXT := current_setting('factory.readonly_role');
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', v_db);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I, %I, %I', v_db, v_migrator, v_runtime, v_readonly);

  -- Lock down schema: revoke PUBLIC CREATE & USAGE; assign schema ownership to migrator.
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', v_schema);
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I, %I', v_schema, v_runtime, v_readonly);
  EXECUTE format('ALTER SCHEMA %I OWNER TO %I', v_schema, v_migrator);
  EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', v_schema, v_migrator);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I, %I', v_schema, v_runtime, v_readonly);

  -- Restrict search_path on all three roles to prevent search_path hijacking.
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET search_path = %I, pg_catalog', v_migrator, v_db, v_schema);
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET search_path = %I, pg_catalog', v_runtime, v_db, v_schema);
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET search_path = %I, pg_catalog', v_readonly, v_db, v_schema);

  -- Enforce read-only default transactions at the role level for readonly_role (defense-in-depth).
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET default_transaction_read_only = on', v_readonly, v_db);
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET default_transaction_read_only = off', v_runtime, v_db);
  EXECUTE format('ALTER ROLE %I IN DATABASE %I SET default_transaction_read_only = off', v_migrator, v_db);
END
$$;

-- =============================================================================
-- 3. Object Ownership & Least-Privilege Table, Sequence & Function Grants
--    Covers every object from migrations/0001..0009 + schema_migrations
-- =============================================================================
DO $$
DECLARE
  v_schema   TEXT := current_setting('factory.schema_name');
  v_migrator TEXT := current_setting('factory.migrator_role');
  v_runtime  TEXT := current_setting('factory.runtime_role');
  v_readonly TEXT := current_setting('factory.readonly_role');
  v_tbl      TEXT;
  v_fn       TEXT;
  v_seq      RECORD;
  v_all_tables TEXT[] := ARRAY[
    'schema_migrations',
    'projects',
    'features',
    'spec_revisions',
    'spec_approvals',
    'spec_revision_source_baselines',
    'tasks',
    'task_dependencies',
    'task_runs',
    'task_attempts',
    'review_actions',
    'audit_events',
    'tool_usage_records',
    'resource_leases',
    'build_records',
    'product_artifacts',
    'release_approvals',
    'signing_events',
    'publish_approvals'
  ];
  -- Append-only tables with zero UPDATE and zero FOR SHARE / FOR UPDATE row locks:
  v_append_only_unlocked TEXT[] := ARRAY[
    'projects',
    'task_dependencies',
    'review_actions',
    'audit_events',
    'tool_usage_records',
    'publish_approvals'
  ];
  -- Append-only / provenance tables locked via SELECT ... FOR SHARE / FOR UPDATE in canonical
  -- lock order (T3, T4a, T4b, T8) and BEFORE INSERT validation triggers (0006..0009).
  -- Grant column-scoped UPDATE (id) ONLY to satisfy PostgreSQL row-lock checks while keeping
  -- immutability triggers owner-owned and preventing mutation of non-id columns on build_records.
  v_append_only_row_locked TEXT[] := ARRAY[
    'spec_revisions',
    'spec_approvals',
    'spec_revision_source_baselines',
    'build_records',
    'product_artifacts',
    'release_approvals',
    'signing_events'
  ];
  -- Legitimately mutable Control Plane workflow/lease state tables (ZERO DELETE/TRUNCATE):
  v_mutable_state_tables TEXT[] := ARRAY[
    'features',
    'tasks',
    'task_runs',
    'task_attempts',
    'resource_leases'
  ];
  -- Trigger functions created across migrations 0001..0009:
  v_trigger_functions TEXT[] := ARRAY[
    'factory_prevent_mutation',
    'factory_prevent_product_artifact_mutation',
    'factory_validate_release_approval',
    'factory_validate_signing_event',
    'factory_validate_publish_approval',
    'factory_validate_source_baseline'
  ];
BEGIN
  -- Clear any broad grants on existing objects in schema first.
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC, %I, %I', v_schema, v_runtime, v_readonly);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC, %I, %I', v_schema, v_runtime, v_readonly);
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC, %I, %I', v_schema, v_runtime, v_readonly);

  -- Assign ownership of all existing Factory tables to migrator_role so runtime_role
  -- can NEVER alter tables, drop/disable immutability triggers, or bypass constraints.
  FOREACH v_tbl IN ARRAY v_all_tables LOOP
    IF to_regclass(format('%I.%I', v_schema, v_tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I OWNER TO %I', v_schema, v_tbl, v_migrator);
      EXECUTE format('GRANT SELECT ON TABLE %I.%I TO %I', v_schema, v_tbl, v_readonly);
    END IF;
  END LOOP;

  -- schema_migrations: runtime has strictly SELECT only (doctor / migration inspection).
  IF to_regclass(format('%I.%I', v_schema, 'schema_migrations')) IS NOT NULL THEN
    EXECUTE format('GRANT SELECT ON TABLE %I.schema_migrations TO %I', v_schema, v_runtime);
  END IF;

  -- Append-only non-locked tables: runtime gets SELECT, INSERT only.
  FOREACH v_tbl IN ARRAY v_append_only_unlocked LOOP
    IF to_regclass(format('%I.%I', v_schema, v_tbl)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.%I TO %I', v_schema, v_tbl, v_runtime);
    END IF;
  END LOOP;

  -- Append-only / provenance row-locked tables: runtime gets SELECT, INSERT + column-scoped UPDATE (id).
  FOREACH v_tbl IN ARRAY v_append_only_row_locked LOOP
    IF to_regclass(format('%I.%I', v_schema, v_tbl)) IS NOT NULL THEN
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE (id) ON TABLE %I.%I TO %I',
        v_schema, v_tbl, v_runtime
      );
    END IF;
  END LOOP;

  -- Mutable workflow & lease state tables: runtime gets SELECT, INSERT, UPDATE (ZERO DELETE/TRUNCATE).
  FOREACH v_tbl IN ARRAY v_mutable_state_tables LOOP
    IF to_regclass(format('%I.%I', v_schema, v_tbl)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %I.%I TO %I', v_schema, v_tbl, v_runtime);
    END IF;
  END LOOP;

  -- Sequences (future-safe: none exist in 0001..0009, but any sequence in schema is owned by migrator).
  FOR v_seq IN
    SELECT sequencename
    FROM pg_sequences
    WHERE schemaname = v_schema
  LOOP
    EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO %I', v_schema, v_seq.sequencename, v_migrator);
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', v_schema, v_seq.sequencename, v_runtime);
    EXECUTE format('GRANT SELECT ON SEQUENCE %I.%I TO %I', v_schema, v_seq.sequencename, v_readonly);
  END LOOP;

  -- Trigger functions: owned by migrator_role; direct EXECUTE revoked from PUBLIC/runtime/readonly
  -- (PostgreSQL invokes triggers automatically during DML without requiring direct EXECUTE).
  FOREACH v_fn IN ARRAY v_trigger_functions LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = v_schema
        AND p.proname = v_fn
        AND p.pronargs = 0
    ) THEN
      EXECUTE format('ALTER FUNCTION %I.%I() OWNER TO %I', v_schema, v_fn, v_migrator);
      EXECUTE format('REVOKE ALL ON FUNCTION %I.%I() FROM PUBLIC, %I, %I', v_schema, v_fn, v_runtime, v_readonly);
    END IF;
  END LOOP;
END
$$;

-- =============================================================================
-- 4. Approved Default Privileges for Future Additive Migrations by migrator_role
-- =============================================================================
-- Do NOT grant blanket INSERT/UPDATE/DELETE to runtime_role on future tables:
-- every future additive migration should explicitly review and grant only the
-- exact DML privileges needed by runtime_role.
DO $$
DECLARE
  v_schema   TEXT := current_setting('factory.schema_name');
  v_migrator TEXT := current_setting('factory.migrator_role');
  v_runtime  TEXT := current_setting('factory.runtime_role');
  v_readonly TEXT := current_setting('factory.readonly_role');
BEGIN
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', v_migrator, v_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', v_migrator, v_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM PUBLIC', v_migrator, v_schema);

  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT ON TABLES TO %I', v_migrator, v_schema, v_readonly);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT ON SEQUENCES TO %I', v_migrator, v_schema, v_readonly);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', v_migrator, v_schema, v_runtime);
END
$$;

COMMIT;
