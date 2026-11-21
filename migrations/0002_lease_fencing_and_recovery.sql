-- Mobile Game Agent Factory — Lease Fencing & Fail-Safe Recovery Migration (FCT-P0-06)
-- Extends resource_leases from 0001_initial_factory_schema.sql with monotonic fencing
-- tokens, slot identity, owner process metadata, and fail-safe recovery_blocked status
-- so lease expiry alone can never permit two concurrent writers on one Unity Editor slot.

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
    WHERE t.relname = 'resource_leases'
      AND c.contype = 'c'
      AND a.attname = 'status'
  LOOP
    EXECUTE format('ALTER TABLE resource_leases DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END
$$;

ALTER TABLE resource_leases
  ADD CONSTRAINT chk_resource_leases_status
    CHECK (status IN ('active', 'released', 'expired', 'recovery_blocked')),
  ADD COLUMN fencing_token BIGINT NOT NULL DEFAULT 1
    CHECK (fencing_token >= 1),
  ADD COLUMN slot_id TEXT NOT NULL DEFAULT 'slot-1'
    CHECK (LENGTH(TRIM(slot_id)) > 0),
  ADD COLUMN owner_pid INTEGER
    CHECK (owner_pid IS NULL OR owner_pid > 0),
  ADD COLUMN owner_hostname TEXT,
  ADD COLUMN recovery_reason TEXT,
  ADD COLUMN recovered_by TEXT,
  ADD COLUMN recovered_at TIMESTAMPTZ;

DROP INDEX IF EXISTS uq_resource_leases_one_active_per_resource;

-- Both active AND recovery_blocked leases hold exclusive ownership of the resource key:
-- an expired lease transitions to recovery_blocked and blocks new acquisition until
-- liveness verification or explicit operator clearance confirms no stale worker/Unity.exe exists.
CREATE UNIQUE INDEX uq_resource_leases_one_holding_per_resource
  ON resource_leases (project_id, resource_type, resource_key)
  WHERE status IN ('active', 'recovery_blocked');

CREATE UNIQUE INDEX uq_resource_leases_monotonic_fencing
  ON resource_leases (project_id, resource_type, resource_key, fencing_token);

CREATE INDEX idx_resource_leases_recovery_blocked
  ON resource_leases (project_id, status)
  WHERE status = 'recovery_blocked';
