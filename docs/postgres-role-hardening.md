# PostgreSQL Least-Privilege Role Hardening Guide (`DB-HARDEN-01` / `REM-T03`)

This operational guide describes how to provision and activate separated least-privilege PostgreSQL roles for the Mobile Game Agent Factory Control Plane across migrations `0001` through `0009`.

> **Operational Boundary:** Running `scripts/provision-postgres-roles.sql` and applying migrations against a persistent PostgreSQL database require separate explicit Human System Owner operational authorization (`GATE-PG-DEPLOY-PERSISTENT`). Never commit real database credentials or passwords to this repository.

---

## 1. Three Separated PostgreSQL Connection Profiles

| Profile | Role Name | Config Key | Default Env Var | Permitted CLI Operations |
|---|---|---|---|---|
| **`migrator`** | `factory_migrator` | `database.migrationUrlSecretRef` | `FACTORY_DATABASE_MIGRATION_URL` | `factory db migrate` ONLY (owns schema, tables, trigger functions; non-superuser) |
| **`runtime`** | `factory_runtime` | `database.urlSecretRef` | `FACTORY_DATABASE_URL` | Mutating Control Plane commands (`project init`, `tasks import`, `spec approve/reject/generate/bootstrap-baseline/verify-baseline/invalidate-baseline`, `run*`, `review`, `recover`, `lease clear`, `worktree rollback`, `feature merge`, `release approve/sign`, `publish approve`) |
| **`readonly`** | `factory_readonly` | `database.readOnlyUrlSecretRef` | `FACTORY_DATABASE_READONLY_URL` | Strictly read-only queries (`status`, `tasks list`, `spec inspect`, `spec verify-baseline --diagnose|--preflight-all`, `review history`, `artifacts list/show`, `builds list`, `release status`, `publish check`, `costs`, `usage`, `scheduler status`, `run* --dry-run`) |

### Non-Fallback Guarantees
- `runtime` **never** falls back to `migrationUrlSecretRef`.
- `readonly` **never** falls back to `migrationUrlSecretRef`, and if `readOnlyUrlSecretRef` is configured (or `database.requireLeastPrivilegeRole: true`), it **never** falls back to `urlSecretRef`.
- Legacy single-URL fallback (`urlSecretRef` shared across profiles) is permitted **only** when `database.requireLeastPrivilegeRole: false` (local development default) and role-specific SecretRefs are omitted.
- All three `env:` SecretRef variable names are automatically collected by `collectConfiguredSecretEnvKeys()` and stripped from Unity, signing, and static-check subprocess environments (`V4R-002`).

---

## 2. Exact Least-Privilege Table & Function Matrix (`0001`–`0009`)

| Object Category | Objects | `factory_migrator` | `factory_runtime` | `factory_readonly` |
|---|---|---|---|---|
| **Schema** | `public` (or configured schema) | `OWNER`, `USAGE`, `CREATE` | `USAGE` only (no `CREATE` -> DDL blocked) | `USAGE` only (`default_transaction_read_only = on`) |
| **Migration Tracking** | `schema_migrations` | `OWNER` (`ALL`) | `SELECT` only | `SELECT` only |
| **Append-Only (No Row Locking)** | `projects`, `task_dependencies`, `review_actions`, `audit_events`, `tool_usage_records`, `publish_approvals` | `OWNER` (`ALL`) | `SELECT, INSERT` only | `SELECT` only |
| **Append-Only / Provenance (Row-Locked `FOR SHARE`/`FOR UPDATE`)** | `spec_revisions`, `spec_approvals`, `spec_revision_source_baselines`, `build_records`, `product_artifacts`, `release_approvals`, `signing_events` | `OWNER` (`ALL`) | `SELECT, INSERT, UPDATE (id)` only *(column-scoped solely for PostgreSQL `FOR SHARE`/`FOR UPDATE` lock checks; immutable tables remain enforced by owner-owned `factory_prevent_mutation()` triggers raising SQLSTATE `55000`; non-`id` columns on `build_records` cannot be mutated)* | `SELECT` only |
| **Mutable Workflow & Lease State** | `features`, `tasks`, `task_runs`, `task_attempts`, `resource_leases` | `OWNER` (`ALL`) | `SELECT, INSERT, UPDATE` only (zero `DELETE` / `TRUNCATE` / `TRIGGER`) | `SELECT` only |
| **Trigger Functions (`0001`–`0009`)** | `factory_prevent_mutation`, `factory_prevent_product_artifact_mutation`, `factory_validate_release_approval`, `factory_validate_signing_event`, `factory_validate_publish_approval`, `factory_validate_source_baseline` | `OWNER` | Direct `EXECUTE` revoked (invoked internally by PostgreSQL triggers) | Direct `EXECUTE` revoked |
| **Future Default Privileges** | `ALTER DEFAULT PRIVILEGES FOR ROLE factory_migrator` | `OWNER` | `USAGE, SELECT` on sequences only (future tables require explicit least-privilege grants) | `SELECT` on tables & sequences |

All three roles are provisioned with:
`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, zero cross-role memberships, zero membership in predefined server-admin roles, and locked `search_path`.

---

## 3. Operational Activation Steps (Deferred Until `GATE-PG-DEPLOY-PERSISTENT`)

1. **Provision Roles & Schema Ownership (as PostgreSQL DBA):**
   ```powershell
   psql "postgresql://<admin>@<host>:5432/<db_name>?sslmode=require" `
     -v ON_ERROR_STOP=1 `
     -v db_name=game_factory `
     -v schema_name=public `
     -v migrator_role=factory_migrator `
     -v runtime_role=factory_runtime `
     -v readonly_role=factory_readonly `
     -f scripts/provision-postgres-roles.sql
   ```
2. **Assign Strong Unique Passwords Out-of-Band (From Vault / Secret Store):**
   Set unique SCRAM-SHA-256 passwords for `factory_migrator`, `factory_runtime`, and `factory_readonly` directly via your secret management workflow (never write passwords into SQL files or YAML configs), and restrict `pg_hba.conf` to TLS (`hostssl`) + `scram-sha-256`.
3. **Apply Migrations `0001`–`0009` Strictly Under `migrator` Role:**
   On the designated migration runner (with `FACTORY_DATABASE_MIGRATION_URL` bound):
   ```powershell
   corepack pnpm run factory -- db migrate --config .\factory.config.yaml
   ```
4. **Re-Run `scripts/provision-postgres-roles.sql` After Initial Migration:**
   Applies the exact per-table grant matrix across all 19 created tables (`schema_migrations` + `0001`–`0009`) and locks down all 6 trigger functions.
5. **Isolate Host Credentials & Activate Hardening in `factory.config.yaml`:**
   - Set `database.sslMode: "require"` and `database.requireLeastPrivilegeRole: true`.
   - Configure distinct `database.migrationUrlSecretRef`, `database.urlSecretRef`, and `database.readOnlyUrlSecretRef`.
   - Mount `FACTORY_DATABASE_MIGRATION_URL` **only** on migration runners (omit it on runtime and read-only hosts).
   - Mount `FACTORY_DATABASE_READONLY_URL` on read-only/monitoring hosts.
6. **Verify Posture Read-Only With `factory doctor`:**
   ```powershell
   corepack pnpm run factory -- doctor --config .\factory.config.yaml --json
   ```
   Confirm both `postgres` (migrations `0001`–`0009` checksum-verified) and `postgres_roles` (`leastPrivilegeRuntimeCompliant: true`, `leastPrivilegeReadOnlyCompliant: true`, zero unsafe fallbacks) report `PASS`.
