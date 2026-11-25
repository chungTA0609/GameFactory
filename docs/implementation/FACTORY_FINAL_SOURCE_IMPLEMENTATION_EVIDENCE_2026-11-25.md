# Mobile Game Agent Factory — Final Source Implementation Evidence (`2026-11-25`)

> **Authorization ID:** `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`  
> **Authority:** Human System Owner  
> **UTC Date:** `2026-11-25`  
> **Repository:** `D:\Coding\AI-Tool\GameFactory`  
> **Execution Mode:** `IMPLEMENTATION ONLY — SOURCE ONLY` (`REM-T01 → REM-T02 → REM-T03`, zero testing, zero QA, zero typecheck/build, zero runtime/DB/Git execution)  
> **Historical Approved Baseline:** `PHASE4_FINAL_APPROVED_IMPLEMENTATION_AND_CONTRACT_VERIFICATION_COMPLETE` (`P4-FINAL-HUMAN-APPROVAL-001`, preserved untouched; historical evidence does **not** verify newly modified source code)  
> **Final Verdict:** **`FACTORY_SOURCE_IMPLEMENTATION_COMPLETE_VERIFICATION_DEFERRED`**  
> **Preserved Gate Statuses:**  
> - `NEW_IMPLEMENTATION_VERIFICATION: NOT_VERIFIED`  
> - `RUNTIME_VALIDATION: DEFERRED`  
> - `PRODUCTION_READINESS: NOT_VERIFIED`  
> - `OPERATIONAL_ACTIVATION: NOT_AUTHORIZED`

---

## 1. Final Approved Implementation Scope

Under Human System Owner authorization `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`, the remaining mandatory source implementation scope for the Mobile Game Agent Factory was approved and executed sequentially (`REM-T01 → REM-T02 → REM-T03`) in one continuous source-only pass:

| Task ID | Backlog Reference | Approved Scope | Source Implementation Status | Verification Status |
|---|---|---|---|---|
| **`REM-T01`** | `SEC-CLI-01` Core + `UNRES-01` Option B | Cryptographic verified approver identity verifier (`verified_signed_approver` & `verified_ci_oidc`), trust policy config, secret redaction/subprocess scrubbing, policy/signer revocation & trust revalidation, and `providers.antigravity.toolTimeoutMs` config wiring | **`IMPLEMENTED`** | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** |
| **`REM-T02`** | `SEC-CLI-01` CLI & Publish Gate | Verified identity flags (`--signed-approval`, `--oidc-token-env`) on `factory release approve`, verified trust & Phase C integration on `factory release sign`, `factory publish approve`, read-only `factory publish check`, CLI help & documentation | **`IMPLEMENTED`** | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** |
| **`REM-T03`** | `DB-HARDEN-01` | PostgreSQL `migrator`, `runtime`, and `readonly` connection profiles, strict non-fallback & `requireLeastPrivilegeRole`, parameterized `scripts/provision-postgres-roles.sql` (`0001`–`0009`), CLI profile routing, read-only `factory doctor` role-posture diagnostics + `0009` parity + secret redaction, placeholder config/env templates & operational guide | **`IMPLEMENTED`** | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** |

### Human System Owner Scope Decisions Applied & Recorded

Recorded in [FACTORY_REMAINING_IMPLEMENTATION_PLAN_v1.0_PROPOSED.md](FACTORY_REMAINING_IMPLEMENTATION_PLAN_v1.0_PROPOSED.md) without modifying any historical approved architecture documents (`docs/architecture/*`):

1. **`UNRES-03` — Approver Identity:** Implemented **both** `verified_signed_approver` and `verified_ci_oidc`, with strict separation between CI workload authentication and human approval authorization (a valid CI OIDC JWT alone never grants human approval authority).
2. **`UNRES-01` — Token Telemetry (`P3H-004`):** Selected **Option B** — binding turn (`max_turns`) and wall-clock execution limits (`providers.antigravity.toolTimeoutMs` / `FACTORY_ANTIGRAVITY_TOOL_TIMEOUT_MS`), preserving honest `NULL` reporting for unavailable upstream token telemetry and deferring external upstream token telemetry integration to `OPTIONAL_FUTURE_SCOPE`.
3. **`UNRES-02` — Bridge Integrity (`P3H-005`):** Deferred optional `expectedBridgeSha256` implementation to `OPTIONAL_FUTURE_SCOPE`, preserving deployment-time external bridge version pinning (`OP-07`).
4. **`UNRES-04` — macOS Signing (`FCT-P2-05`):** Deferred optional macOS/iOS signing extensions to `OPTIONAL_FUTURE_SCOPE`, preserving `DEFERRED_PLATFORM_UNAVAILABLE` on Windows.

### Preserved Locked Architecture & Safety Invariants

- **Deterministic zero-LLM Control Plane (`ADR-01`):** Zero LLM tokens or LLM dependencies introduced anywhere in `@game-factory/core`, `@game-factory/contracts`, or release/DB security paths.
- **Zero new npm dependencies:** All cryptographic verification uses built-in Node.js `node:crypto` (Node.js `>=22.0.0`).
- **Model A computed feature completion (`ADR P3H-001 v1.1`):** 100% preserved (no `features.status = 'completed'`, no `feature_finalizations` table, no `completed_at` column).
- **Historical migrations & tests untouched:** `migrations/0001`–`0009`, `docs/architecture/*`, all historical approval records, and all existing test files remain completely unmodified.
- **Canonical PostgreSQL lock ordering (`T1..T9`), A2 source baselines, quarantine, fencing, recovery, and human approval boundaries (`ADR-04`, `ADR-11`):** 100% preserved.

---

## 2. `REM-T01` Implementation Summary — Verified Approver Identity Core (`SEC-CLI-01` Core)

**Status:** **`IMPLEMENTED`** · **Verification:** **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**

### A. Signed Approval (`verified_signed_approver`)
- Implemented in [identity-verifier.ts](../../packages/core/src/release/identity-verifier.ts) strictly on `node:crypto`:
  - Domain-separated canonical JSON serialization (`buildCanonicalSignedApprovalSigningInput()`, `computeCanonicalApprovalPayloadSha256()`) binding signature verification strictly to exact action (`release_approve` / `publish_approve`), `actor`, `projectId`, `featureRecordId`, `specRevisionId`, `specRevision`, `snapshotHash`, `artifactId`, `artifactSha256`, `releaseChannel`, `decision`, `idempotencyKey`, `nonce`, `issuedAt`, `expiresAt`, and (for publish approvals) `releaseApprovalId` + `storeTarget`.
  - Supported asymmetric algorithms only: `ed25519`, `ecdsa-p256`, `ecdsa-p384`, `rsa-pss-sha256`.
  - Verifies signature strictly against explicitly configured, enabled, non-revoked public keys (`keyId`, SPKI SHA-256 fingerprint revocation list `revokedPublicKeySha256`, and key-type/curve/modulus-bit cross-checking).
  - Enforces trusted human approver lookup (`trustedApprovers`), anti-AI actor guard (`assertHumanReviewActor`), key-to-actor binding, allowed approval action (`allowedActions`), channel/store scoping, temporal bounds (`issuedAt`, `expiresAt`, `maxClockSkewSeconds`, `maxApprovalValiditySeconds`), and replay guard (`nonce` + `evidenceDigestSha256` via `ApprovalEvidenceReplayGuard`).
  - `loadAndVerifySignedApprovalFile()` reads evidence strictly through `assertRegularNonSymlinkFile()` with size bounds (`64 KiB` cap).
  - Caller-supplied verification status is never trusted; invalid credentials never fall back to `trusted_local_cli_unauthenticated`.

### B. CI OIDC (`verified_ci_oidc`)
- Implemented `verifyCiOidcIdentityEvidence()` in [identity-verifier.ts](../../packages/core/src/release/identity-verifier.ts):
  - Strictly asymmetric JWS algorithms only (`RS256`, `RS384`, `RS512`, `PS256`, `PS384`, `PS512`, `ES256`, `ES384`, `ES512`, `EdDSA`); unconditionally rejects `alg: "none"`, symmetric `HS*`, and embedded JWS header key-injection parameters (`jwk`, `jku`, `x5u`, `x5c`, `crit`).
  - Converts JWS ECDSA raw `R || S` signatures properly (`dsaEncoding: "ieee-p1363"`) and verifies against pinned public keys (`pinnedPublicKeys`) or explicitly opt-in HTTPS JWKS discovery (`jwksUri` with bounded fetch timeout & size limits, strict `kid`/`use`/`key_ops` checks, and SPKI SHA-256 revocation checks).
  - Enforces exact `iss` (trusted enabled issuer), expected `aud`, authorized workload subject (`allowedSubjects` / `allowedSubjectPatterns`), repository/workflow/environment restrictions (`allowedRepositories`, `allowedWorkflows`, `allowedEnvironments`), and temporal bounds (`exp`, `nbf`, `iat`, `maxClockSkewSeconds`, `maxTokenLifetimeSeconds`, plus `jti` / token-digest replay guard).
  - **Strict Workload-vs-Human Authorization Separation:** Workload JWT authentication alone NEVER grants human approval authority. Authorization requires a configured non-`sub` `humanActorClaim` identifying a non-AI human actor who exists in `trustedApprovers` (enabled, permitted for the action/channel/store) AND satisfies the issuer's protected human-approval environment gate (`requireProtectedEnvironmentForHumanApproval`, default `true`, requiring `allowedEnvironments` and matching JWT `environment` claim).

### C. Trust Configuration, Secret Hygiene & Gate Revalidation
- Extended [types.ts](../../packages/core/src/config/types.ts), [loader.ts](../../packages/core/src/config/loader.ts), [secrets.ts](../../packages/core/src/config/secrets.ts), and [index.ts](../../packages/core/src/config/index.ts):
  - Added typed `signing.approverIdentity` (`trustedApprovers`, `signedApproverKeys`, `oidcIssuers`, `expiryReplayPolicy`, `revokedKeyIds`, `revokedPublicKeySha256`) with strict fail-closed validation rejecting inline private keys, AI/bot actors, `humanActorClaim === "sub"`, non-HTTPS issuer/JWKS URIs, duplicate IDs/actors, and unapproved algorithms.
  - Added compact JWS JWT redaction (`eyJ...`) in `EMBEDDED_CREDENTIAL_PATTERNS`, sanitized non-secret logging summaries in `sanitizeConfigForLogging()`, and added `/^FACTORY_OIDC_/i`, `/^ACTIONS_ID_TOKEN_/i`, and `ID_TOKEN`/`OIDC_TOKEN` patterns to `FORBIDDEN_SECRET_KEY_PATTERNS` in [subprocess-env.ts](../../packages/contracts/src/subprocess-env.ts).
  - Added `providers.antigravity.toolTimeoutMs` (`FACTORY_ANTIGRAVITY_TOOL_TIMEOUT_MS`) and wired it in [runtime.ts](../../apps/cli/src/composition/runtime.ts) (`UNRES-01` Option B).
- Extended [errors.ts](../../packages/core/src/release/errors.ts), [types.ts](../../packages/core/src/release/types.ts), [policy.ts](../../packages/core/src/release/policy.ts), [signer.ts](../../packages/core/src/release/signer.ts), and [index.ts](../../packages/core/src/release/index.ts):
  - Added deterministic error codes (`REL_IDENTITY_EVIDENCE_INVALID`, `REL_IDENTITY_SIGNATURE_INVALID`, `REL_IDENTITY_KEY_UNTRUSTED`, `REL_IDENTITY_EXPIRED`, `REL_IDENTITY_REPLAY_DETECTED`, `REL_IDENTITY_BINDING_MISMATCH`, `REL_IDENTITY_NOT_AUTHORIZED`).
  - Added `evaluatePersistedApprovalTrustPosture()` inside `evaluateReleaseSigningGate()` and `evaluatePublishingGate()` to revalidate persisted audit metadata against active trust config (catching revoked keys/fingerprints, disabled issuers/approvers, scope mismatches, and missing human-approval separation) and forwarded trust config + persisted audit metadata through `AndroidReleaseSigner`.

---

## 3. `REM-T02` Implementation Summary — Release and Publish CLI Integration (`SEC-CLI-01` CLI & Publish Gate)

**Status:** **`IMPLEMENTED`** · **Verification:** **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**

### A. Repository & Replay Protection Extensions
- Extended [artifacts-release.ts](../../packages/core/src/repositories/artifacts-release.ts):
  - Added non-secret `identityVerificationAudit` persistence to `recordReleaseApproval()` and `recordPublishApproval()` `audit_events` payloads (never storing raw JWTs, private keys, or credential values).
  - Added `getReleaseApprovalById()`, `getApprovedPublishForArtifact()`, `findPassSigningEventForSignedArtifact()`, `findApprovalIdentityAuditMetadata()`, and `checkApprovalIdentityReplay()` (global replay check across `audit_events` for `evidenceDigestSha256`, `nonce`, and `jti`).
  - Added optional `requireVerifiedApproverIdentity` enforcement in `revalidateReleaseSignPhaseC()` and `recordSignedArtifactAndSigningEvent()` so Phase C post-signing revalidation and atomic commit reject unverified release approvals inside the transaction.
  - Upgraded `recordPublishApproval()` with canonical `T2..T5` governance pre-locking, `tier4bLockHook`, `provenanceValidator`, and optional `requireVerifiedApproverIdentity` enforcement while preserving immutable history and idempotency contracts.

### B. CLI Command Paths, Parsing & Documentation
- Extended [args.ts](../../apps/cli/src/args.ts), [index.ts](../../apps/cli/src/index.ts), and [commands.ts](../../apps/cli/src/commands.ts):
  - Added strictly allowlisted flags (`--signed-approval`, `--oidc-token-env`, `--release-approval`, `--signed-artifact`, `--store`) with zero impersonation or bypass flags (no `--identity-level`, no `--allow-unverified`, no plaintext JWT flag).
  - **`resolveVerifiedApprovalIdentityForCli()`:** Enforces mutual exclusivity of `--signed-approval` and `--oidc-token-env`, validates `--oidc-token-env` strictly as an environment variable name (`^[A-Za-z_][A-Za-z0-9_]*$`), runs cryptographic verification with DB-backed replay protection, and fails closed on invalid evidence with zero fallback to `trusted_local_cli_unauthenticated`.
  - **`factory release approve`:** Derives approver identity and assurance level strictly from verified evidence when `--signed-approval` or `--oidc-token-env` is supplied (rejecting mismatched `--actor`); preserves `trusted_local_cli_unauthenticated` only when neither verified flag is passed (which remains blocked for production signing); preserves active immutable spec revision, accepted A2 source baseline, quarantine, effective source lineage, artifact provenance, and transaction-time checks.
  - **`factory release sign`:** Loads persisted `releaseApprovalIdentityAudit`, passes `approverIdentityTrust` and audit metadata into `evaluateReleaseSigningGate()` and `AndroidReleaseSigner`, enforces `requireVerifiedApproverIdentity: true` during Phase C revalidation and atomic signed-artifact commit, and preserves channel/development-build restrictions and identity-safe cleanup (zero signing executed).
  - **`factory publish approve`:** Connected end-to-end to `recordPublishApproval()`, requiring verified authorized human identity (`verified_signed_approver` or `verified_ci_oidc`) for `approved` decisions, validating exact signed-artifact and source-artifact P4-T09 provenance/quarantine/baseline lineage, verifying a `PASS` signing event linked to the separate `release_approval`, enforcing `allowAutoPublish: false`, and returning `published: false`.
  - **`factory publish check`:** Strictly read-only (`roleProfile: "readonly"`, `REPEATABLE READ READ ONLY` snapshot), verifies on-disk signed artifact SHA-256 via `runtime.artifactStore`, checks P4-T09 provenance/quarantine on both signed and source artifacts, evaluates `evaluatePublishingGate()` with active trust config and persisted release/publish audit metadata, and returns exact eligibility & blocking reasons (`readOnly: true`, `published: false`, zero side effects).
- Updated [cli-usage.md](../cli-usage.md) and [release-signing-policy.md](../release-signing-policy.md) covering all new commands, flags, trust requirements, and non-publication boundaries.

---

## 4. `REM-T03` Implementation Summary — PostgreSQL Least-Privilege Roles & Doctor Hardening (`DB-HARDEN-01`)

**Status:** **`IMPLEMENTED`** · **Verification:** **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**

### A. PostgreSQL Connection Profiles (`migrator`, `runtime`, `readonly`)
- Extended [types.ts](../../packages/core/src/config/types.ts), [index.ts](../../packages/core/src/config/index.ts), [secrets.ts](../../packages/core/src/config/secrets.ts), and [loader.ts](../../packages/core/src/config/loader.ts):
  - Added `DATABASE_ROLE_PROFILES` (`"runtime" | "migrator" | "readonly"`), optional `migrationUrlSecretRef` (`FACTORY_DATABASE_MIGRATION_URL_SECRET_REF`), optional `readOnlyUrlSecretRef` (`FACTORY_DATABASE_READONLY_URL_SECRET_REF`), and `requireLeastPrivilegeRole` (`FACTORY_DATABASE_REQUIRE_LEAST_PRIVILEGE_ROLE`, default `false`).
  - Enforced strict profile validation in `control_plane_db` stage: when `requireLeastPrivilegeRole: true`, `migrationUrlSecretRef` and `readOnlyUrlSecretRef` are required and all three secret refs (`runtime`, `migrator`, `readonly`) must be distinct; when `databaseRoleProfile` is requested explicitly, missing/invalid profile secrets fail closed.
  - Registered all profile secret refs in `collectConfiguredSecretEnvKeys()` (subprocess env sanitization) and `sanitizeConfigForLogging()` (zero credentials logged).
- Extended [database.ts](../../packages/core/src/repositories/database.ts) and [repositories/index.ts](../../packages/core/src/repositories/index.ts):
  - Implemented `resolveDatabaseProfileConnectionInfo()` enforcing strict non-fallback: `"runtime"` NEVER falls back to `"migrator"` or `"readonly"`; `"migrator"` and `"readonly"` may fall back to legacy `urlSecretRef` ONLY when omitted AND `requireLeastPrivilegeRole === false`.
  - Exported `FACTORY_SCHEMA_TABLE_NAMES` (all 19 Factory tables across `migrations/0001`–`0009`) and implemented strictly read-only `inspectDatabaseRolePosture()` querying `current_user`, `current_schema()`, `pg_roles` attributes (`rolsuper`, `rolcreaterole`, `rolcreatedb`, `rolbypassrls`, `rolreplication`), recursive `pg_auth_members` inherited privileged memberships, schema owner & `USAGE`/`CREATE` privileges, owned Factory tables, `has_table_privilege` (`SELECT`/`DELETE`/`TRUNCATE`/`TRIGGER`), `has_any_column_privilege` (`INSERT`/`UPDATE`), and `schema_migrations` write protection.
- Updated [commands.ts](../../apps/cli/src/commands.ts) with `withControlPlaneDbForProfile(args, roleProfile, fn)` routing:
  - `migrator`: `factory db migrate`
  - `readonly`: `status`, `tasks list`, `spec inspect`, `spec verify-baseline` (`--diagnose` / `--preflight-all`), `review history`, `artifacts list`, `artifacts show`, `builds list`, `release status`, `publish check`, `costs`, `usage`, `scheduler status`, and `--dry-run` modes on `run next` / `run feature` / `feature merge` / `recovery clear-lease`
  - `runtime`: all mutating workflow, spec governance, baseline verification/quarantine, execution, review, artifact, build, release, publish approval, and merge commands

### B. Database Role Provisioning Script (`scripts/provision-postgres-roles.sql`)
- Created [provision-postgres-roles.sql](../../scripts/provision-postgres-roles.sql) (**created only — NOT executed**):
  - Parameterized via `psql` variables (`factory_schema`, `migrator_role`, `runtime_role`, `readonly_role`, `migrator_password`, `runtime_password`, `readonly_password`) with zero hardcoded passwords and fail-closed `ON_ERROR_STOP`.
  - Provisions `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS` roles with locked `search_path` (and `default_transaction_read_only = on` on `factory_readonly`), revokes `PUBLIC` schema/function defaults, and transfers ownership of all 19 tables and 6 trigger functions from `migrations/0001`–`0009` strictly to `factory_migrator`.
  - Grants exact SQL-derived least-privilege permissions:
    - `factory_runtime`: `USAGE` on schema (zero `CREATE`); `SELECT, INSERT, UPDATE` on the 9 mutable workflow/lease/metadata tables; `SELECT, INSERT` on the 9 append-only history tables + column-scoped `UPDATE (id)` strictly on the 7 append-only tables locked via `FOR SHARE`/`FOR UPDATE` in canonical lock order (`spec_revisions`, `spec_approvals`, `spec_revision_source_baselines`, `build_records`, `product_artifacts`, `release_approvals`, `signing_events`) while keeping owner-owned `factory_prevent_mutation()` triggers (`55000`) intact; `SELECT` only on `schema_migrations`; `EXECUTE` on the 6 schema functions only; zero `DELETE`, zero `TRUNCATE`, zero `TRIGGER`, zero DDL; sequence `USAGE, SELECT` (future-safe).
    - `factory_readonly`: `USAGE` on schema + `SELECT` only across all 19 tables + `default_transaction_read_only = on`.
    - Hardened `ALTER DEFAULT PRIVILEGES FOR ROLE factory_migrator` revoking public defaults and restricting future objects.

### C. `factory doctor` Hardening & Environment Configuration
- Extended [doctor.ts](../../apps/cli/src/doctor.ts) (**NOT executed**):
  - Added `"0009_spec_revision_source_baselines"` to `MANDATORY_SCHEMA_MIGRATIONS`.
  - Extended `probePostgres()` to emit read-only `postgres` and `postgres_roles` checks reporting configured connection profiles, unsafe fallback or shared credential refs, connected role attributes (`rolsuper`/`rolcreaterole`/`rolcreatedb`/`rolbypassrls`/`rolreplication`), unexpected recursive privileged role memberships, schema ownership, runtime DDL/`DELETE`/`TRUNCATE`/`TRIGGER`/`schema_migrations`-write restrictions, readonly write/read-only enforcement, optional migrator posture checks, and comprehensive credential redaction across all configured DB secrets (`knownDbSecrets`). Remains 100% read-only (never auto-provisions roles or mutates databases).
- Updated [factory.config.example.yaml](../../factory.config.example.yaml), [signing.policy.example.yaml](../../signing.policy.example.yaml), [.env.example](../../.env.example), and created [postgres-role-hardening.md](../postgres-role-hardening.md) using placeholder values only.

---

## 5. Complete Inventory of Created and Modified Source Files

### 5.1. Source Files Created Under `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` (`1` TypeScript Source File)

| File | Task | Lines | Purpose |
|---|---|---:|---|
| [identity-verifier.ts](../../packages/core/src/release/identity-verifier.ts) | `REM-T01` | 1802 | Cryptographic `verified_signed_approver` & `verified_ci_oidc` verification core (`node:crypto`), workload-vs-human authorization separation, replay & binding checks, audit metadata builders |

### 5.2. Source Files Modified Under `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` (`18` TypeScript Source Files)

| File | Task(s) | Lines | Summary of Changes |
|---|---|---:|---|
| [subprocess-env.ts](../../packages/contracts/src/subprocess-env.ts) | `REM-T01` | 305 | Added `FACTORY_OIDC_*`, `ACTIONS_ID_TOKEN_*`, and `ID_TOKEN`/`OIDC_TOKEN` patterns to `FORBIDDEN_SECRET_KEY_PATTERNS` |
| [types.ts](../../packages/core/src/config/types.ts) | `REM-T01`, `REM-T03` | 437 | Added `ApproverIdentityTrustConfig` & related types, `DatabaseRoleProfile` & role-profile DB config fields, and `AntigravityProviderConfig.toolTimeoutMs` |
| [index.ts](../../packages/core/src/config/index.ts) | `REM-T01`, `REM-T03` | 106 | Re-exported all new approver-identity and DB role-profile config types & constants |
| [secrets.ts](../../packages/core/src/config/secrets.ts) | `REM-T01`, `REM-T03` | 568 | Added compact JWS JWT redaction pattern, multi-profile DB secret collection, and sanitized `signing.approverIdentity` & DB profile summaries |
| [loader.ts](../../packages/core/src/config/loader.ts) | `REM-T01`, `REM-T03` | 3750 | Added strict fail-closed validation for `signing.approverIdentity`, `providers.antigravity.toolTimeoutMs`, and `database` multi-role profiles + `requireLeastPrivilegeRole` |
| [errors.ts](../../packages/core/src/release/errors.ts) | `REM-T01` | 54 | Added 7 deterministic `REL_IDENTITY_*` verification error codes |
| [types.ts](../../packages/core/src/release/types.ts) | `REM-T01` | 419 | Added signed-approval envelope/payload, replay guard, verified result/audit metadata types, and trust-config fields on gate/sign inputs |
| [policy.ts](../../packages/core/src/release/policy.ts) | `REM-T01` | 607 | Added persisted approval trust-posture & revocation revalidation in `evaluateReleaseSigningGate()` and `evaluatePublishingGate()` |
| [signer.ts](../../packages/core/src/release/signer.ts) | `REM-T01` | 1868 | Forwarded `approverIdentityTrust` and persisted `releaseApprovalIdentityAudit` into signing gate evaluation |
| [index.ts](../../packages/core/src/release/index.ts) | `REM-T01` | 8 | Re-exported `./identity-verifier.js` |
| [artifacts-release.ts](../../packages/core/src/repositories/artifacts-release.ts) | `REM-T02` | 2897 | Added `identityVerificationAudit` persistence, replay guard queries, Phase C verified-identity enforcement, and canonical `T2..T5`/provenance-locked `recordPublishApproval()` |
| [database.ts](../../packages/core/src/repositories/database.ts) | `REM-T03` | 762 | Added `roleProfile` connection selection, strict non-fallback `resolveDatabaseProfileConnectionInfo()`, `FACTORY_SCHEMA_TABLE_NAMES`, and read-only `inspectDatabaseRolePosture()` |
| [index.ts](../../packages/core/src/repositories/index.ts) | `REM-T03` | 162 | Re-exported `FACTORY_SCHEMA_TABLE_NAMES`, `inspectDatabaseRolePosture`, `resolveDatabaseProfileConnectionInfo`, and related types |
| [args.ts](../../apps/cli/src/args.ts) | `REM-T02` | 306 | Added `signed-approval`, `oidc-token-env`, `release-approval`, `signed-artifact`, `store` value flags (zero spoof flags) |
| [index.ts](../../apps/cli/src/index.ts) | `REM-T02` | 929 | Wired `factory publish approve`, `factory publish check`, and `release approve` verified identity flags into allowlists, help text, and CLI dispatch |
| [commands.ts](../../apps/cli/src/commands.ts) | `REM-T02`, `REM-T03` | 5079 | Implemented verified identity CLI resolution, `release approve`/`release sign` integration, `publish approve`, read-only `publish check`, and `withControlPlaneDbForProfile()` across all 29 CLI command handlers |
| [doctor.ts](../../apps/cli/src/doctor.ts) | `REM-T03` | 3200 | Added `0009_spec_revision_source_baselines` to `MANDATORY_SCHEMA_MIGRATIONS` and read-only `postgres_roles` posture, profile, fallback, privilege, ownership, and redaction diagnostics |
| [runtime.ts](../../apps/cli/src/composition/runtime.ts) | `REM-T01` (`UNRES-01`) | 1604 | Forwarded `config.providers.antigravity.toolTimeoutMs` into `AntigravitySmallLocalExecutor` |

### 5.3. Protected Paths Verified Untouched & Separation from Pre-Existing Uncommitted Phase 4 Tree

- **Protected Paths Verified Untouched (`0` modifications):**
  - `migrations/0001_initial_factory_schema.sql` through `migrations/0009_spec_revision_source_baselines.sql`
  - `docs/architecture/*` (all approved architecture & ADR documents)
  - All historical Phase 3 and Phase 4 approval/evidence documents
  - All existing test suites (`packages/*/test/*`, `packages/*/test-pg/*`, `apps/cli/test/*`, `integrations/*/test/*`, `scripts/run-tests.mjs`, `scripts/run-pg-integration-tests.mjs`)
- **Pre-Existing Uncommitted Phase 4 Working Tree Note:** As documented in [PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md](PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md) §6.2, `main` HEAD (`3256f2d`) predates the approved `P4-T07`–`P4-T15` + `TIERB-P1-25006` uncommitted working tree. Consequently, `git status --short` reflects both the pre-existing approved Phase 4 uncommitted files and the `26` implementation/config/doc files + `2` planning/evidence files touched by `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`. Zero Git mutating operations (`commit`, `push`, `merge`, `reset`, `stash`) were performed.

---

## 6. Configuration, SQL Provisioning & Operational Documentation Files

| File | Status | Task(s) | Purpose |
|---|---|---|---|
| [provision-postgres-roles.sql](../../scripts/provision-postgres-roles.sql) | Created (**NOT executed**) | `REM-T03` | Parameterized, zero-hardcoded-password `psql` role & least-privilege grant provisioning script for `factory_migrator`, `factory_runtime`, `factory_readonly` across all 19 tables & 6 functions (`0001`–`0009`) |
| [factory.config.example.yaml](../../factory.config.example.yaml) | Modified | `REM-T01`, `REM-T03` | Added placeholder DB role-profile refs, `requireLeastPrivilegeRole`, `providers.antigravity.toolTimeoutMs`, and `signing.approverIdentity` examples |
| [signing.policy.example.yaml](../../signing.policy.example.yaml) | Modified | `REM-T01` | Added `approver_identity` placeholder policy reference for signed approvers & CI OIDC |
| [.env.example](../../.env.example) | Modified | `REM-T01`, `REM-T03` | Added placeholder env vars for DB role URLs, least-privilege mode, Antigravity wall-clock timeout, OIDC approval token, and release signing opt-in |
| [postgres-role-hardening.md](../postgres-role-hardening.md) | Created | `REM-T03` | Operational activation guide and exact table/function grant matrix for `DB-HARDEN-01` |
| [cli-usage.md](../cli-usage.md) | Modified | `REM-T02`, `REM-T03` | Documented verified `release approve`, `publish approve`, read-only `publish check`, `db migrate` profile routing, and `factory doctor` role-posture diagnostics |
| [release-signing-policy.md](../release-signing-policy.md) | Modified | `REM-T01`, `REM-T02` | Documented `SEC-CLI-01` verified approver identity policy, workload-vs-human separation, revocation, and separate publishing gate |
| [FACTORY_REMAINING_IMPLEMENTATION_PLAN_v1.0_PROPOSED.md](FACTORY_REMAINING_IMPLEMENTATION_PLAN_v1.0_PROPOSED.md) | Updated | Scope Consolidation | Recorded `UNRES-01`–`UNRES-04` Owner decisions and updated classification distinguishing `IMPLEMENTED`, `REQUIRED_IMPLEMENTATION` (`0`), `NOT_VERIFIED`, `DEPLOYMENT_ONLY`, and `OPTIONAL_FUTURE_SCOPE` |
| [FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md](FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md) | Created | Final Documentation | This consolidated source-only implementation evidence report |

---

## 7. Remaining Mandatory Implementation Requirements

- **Remaining Mandatory Implementation Count (`REQUIRED_IMPLEMENTATION`): `0`**
- **Unfinished Mandatory Source Tasks:** **None.** All three mandatory tasks identified in the consolidated remaining scope plan (`REM-T01`, `REM-T02`, `REM-T03`) plus all four Owner Scope Decisions (`UNRES-01`–`UNRES-04`) have been implemented or formally resolved per specification.
- **Explicitly Excluded / Optional Future Scope (NOT Mandatory):**
  - `UNRES-01` Option A external upstream `agy`/`bridge.py` token telemetry integration (`OPTIONAL_FUTURE_SCOPE`)
  - `UNRES-02` optional GameFactory-side `expectedBridgeSha256` verification (`OPTIONAL_FUTURE_SCOPE`)
  - `UNRES-04` / `FCT-P2-05` optional macOS/iOS signing extensions (`OPTIONAL_FUTURE_SCOPE`; `DEFERRED_PLATFORM_UNAVAILABLE` preserved on Windows)
  - Second game engine adapter (`ADR-02`), Web Dashboard UI, Model B persisted feature finalization (`ADR P3H-001 v1.1`), remote object-storage backend plugin, concrete vendor vault/asset API plugins, and permanently forbidden automated gameplay QA (`ADR-04`).

---

## 8. Deferred Verification and QA

Per Section 5 (**TESTING, QA AND AUDIT EXCLUSION**) of `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`, **zero verification commands were executed** and **zero new test files were written**.

> **Honesty Statement:** Every newly created or modified feature under `REM-T01`, `REM-T02`, and `REM-T03` has verification status **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**. Existing historical Phase 3 and Phase 4 PASS records (`178/178` Tier A, `5/5` Tier B / `14/14` PG assertions) are preserved as historical baseline evidence only and are **not** claimed to verify the newly edited source files.

| Deferred Verification Gate | Scope | Current Status | Notes |
|---|---|---|---|
| **Static Compilation & Build (`typecheck` / `build`)** | TypeScript compilation across all 6 workspace packages (`NodeNext`, `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`) | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** | Not executed per Section 5 exclusion |
| **Tier A Regression & New Contract Tests (`REM-T01`, `REM-T02`, `REM-T03`)** | Existing `178` Tier A tests plus new deterministic unit/contract tests for signed approvers, CI OIDC workload-vs-human separation, replay/revocation, `release approve`/`sign`, `publish approve`/`check`, multi-role DB config, and `doctor` posture | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** | Existing test files untouched; new tests not authored or executed per Section 5 exclusion |
| **Tier B Disposable PostgreSQL Proof (`GATE-REM-TIERB`)** | Isolated local PostgreSQL 18.6 applying `0001`–`0009` as `factory_migrator`, running `scripts/provision-postgres-roles.sql`, proving full runtime workflow under `factory_runtime`, read-only queries under `factory_readonly`, and `42501`/`55000` fail-closed denials | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** | Disposable PostgreSQL cluster not started; SQL script not executed |
| **Live `factory doctor` Execution** | Read-only end-to-end check of PostgreSQL (`0001`–`0009` + `postgres_roles`), Git, dotnet, Unity `-batchmode`, Antigravity MCP handshake, Android SDK/NDK/JDK | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** | `factory doctor` not executed per Section 5 exclusion |
| **Integrated Live Runtime Validation (`P4-M1` & P1/P2/P3 live paths)** | Live multi-task Unity feature (`asset_script`, `codex`, `antigravity`, Unity Editor Builder, Android Dev APK), `factory spec generate`, `compile_retry` rollback, human `rework`, Android AAB/`release_candidate`, 2-slot multi-project, live cost telemetry | **`RUNTIME_VALIDATION: DEFERRED`** | Requires separate Gate 4 authorization after implementation verification completes |
| **Manual Physical Android Device QA (`QA-DEV-01`, `ADR-04`)** | Manual human install & smoke-test on target physical Android hardware via [ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md) + explicit `factory review` | **`DEFERRED` (`MANUAL_VALIDATION`)** | Permanently human-only (`ADR-04`); automated gameplay QA strictly prohibited |
| **Independent Security / Code Audit** | Optional independent review of `REM-T01`–`REM-T03` | **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** | Not executed per Section 5 exclusion |

*(Read-only static sanity checks permitted by Section 5 confirmed `git diff --check` exited `0` with zero whitespace/conflict issues, all relative imports in the 19 edited `.ts` files use `.js` extensions, and all protected paths remain unmodified.)*

---

## 9. Operational Deployment Checklist (`OPERATIONAL_ACTIVATION: NOT_AUTHORIZED`)

Every step below is strictly **`DEFERRED` / `NOT_AUTHORIZED`** until Human System Owner verification gates and respective operational authorizations are explicitly granted:

### Phase A — Repository, Database Hardening & Persistent Migrations
- [ ] **`OP-01` (Git Baseline Governance):** Commit approved Phase 4 working tree (`P4-T07`–`P4-T15` + `TIERB-P1-25006`) and verified `REM-T01`–`REM-T03` implementation under explicit Git authorization; push only when separately authorized.
- [ ] **`OP-02` (`P3H-001-F03` Read-Only Preflight):** Run the read-only SQL preflight query from [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md#L363-L384) against every target PostgreSQL database and confirm `0` anomalous rows.
- [ ] **`OP-03` (`P3H-001-F03` Non-Local Rollout Authorization):** Obtain Gate 3 rollout authorization per ADR P3H-001 v1.1 Appendix B before non-local deployment.
- [ ] **`OP-04` (`DB-HARDEN-01-OPS` Target PostgreSQL Provisioning):** Following [postgres-role-hardening.md](../postgres-role-hardening.md), run [provision-postgres-roles.sql](../../scripts/provision-postgres-roles.sql) with vault-sourced strong passwords to provision `factory_migrator`, `factory_runtime`, and `factory_readonly`, enforce TLS (`sslMode: "require"`), harden `pg_hba.conf`, and set `database.requireLeastPrivilegeRole: true`.
- [ ] **`OP-05` (Persistent Schema Migrations `0001`–`0009`):** Execute `factory db migrate` strictly under `FACTORY_DATABASE_MIGRATION_URL` (`factory_migrator`) after explicit `GATE-PG-DEPLOY-PERSISTENT` authorization, then re-run `scripts/provision-postgres-roles.sql` to guarantee ownership/grants on newly created tables.
- [ ] **`OP-06` (Legacy Active-Revision Source Baseline Cutover):** Run read-only `factory spec verify-baseline --preflight-all --json`; inspect and explicitly human-verify any legacy active revisions lacking an A2 baseline via `factory spec verify-baseline --decision verify` (zero automatic backfill).

### Phase B — Runtime Toolchain & Live Validation (`P4-M1`)
- [ ] **`OP-07` (`P3H-005` External Bridge Pinning):** Place external `D:\Coding\AI-Tool\smart-agent-routing` under dedicated Git version control with pinned release tag/commit, verified checksum manifest, and reproducible Python dependency lockfile.
- [ ] **`OP-08` (`UNRES-01` Option B Budget Binding Confirmation):** Configure explicit positive `max_turns` and `providers.antigravity.toolTimeoutMs` (`FACTORY_ANTIGRAVITY_TOOL_TIMEOUT_MS`) in target deployment config while preserving honest `NULL` upstream token reporting.
- [ ] **`OP-09` (Target Config & Secret Store Binding):** Populate non-secret `factory.config.yaml` and inject real credentials strictly via vault/CI secret stores (never in Git, YAML, or LLM prompts).
- [ ] **`OP-10` (Authoritative `factory doctor` PASS):** Execute `factory doctor --config factory.config.yaml --json` and verify `overallStatus: "PASS"` across `postgres` (`0001`–`0009`), `postgres_roles`, Git, dotnet, real `Unity.exe -batchmode -quit`, Antigravity MCP handshake, and Android SDK/NDK/JDK.
- [ ] **`OP-11` (`P4-M1` Integrated Multi-Task Feature Acceptance):** Under explicit Gate 4 authorization, execute one full multi-task Unity feature (`asset_script`, `codex`, `antigravity`, Unity Editor Builder, `ci_build` Android Dev APK) through `factory run feature`, manual human Unity Play Mode review, Model A eligibility, and 3-phase fenced `factory feature merge`.
- [ ] **`OP-12` (Supplemental Runtime Path Verification):** Verify live `factory spec generate`, bounded `compile_retry` fenced rollback, human `rework` cycle, Android `aab`/`release_candidate` build, 2-slot multi-project isolation (`FCT-P3-01`), and multi-category `factory costs` telemetry (`FCT-P3-02`).

### Phase C — Production Isolation, Manual Physical Device QA & Release Signing Activation
- [ ] **`OP-13` (`V5R-001` & `V5R-002` Isolated CI Runner Infrastructure):** Provision dedicated single-job OS/container runner accounts and directory ACLs separating untrusted worker worktrees, artifact stores, and production signing workspaces.
- [ ] **`OP-14` (`SEC-CLI-01` Production Trust Configuration):** Register real human approver public keys (`verified_signed_approver`) and/or trusted CI OIDC issuers, audiences, workload subjects, protected environments, and `trustedApprovers` allowlists in `signing.approverIdentity`; store private signing keys strictly in hardware/HSM/vault custody.
- [ ] **`OP-15` (`QA-DEV-01` Manual Physical Android Device QA):** Install internal/release-candidate APK/AAB on physical Android hardware, complete [ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md) manually (`ADR-04`), and persist explicit human `factory review --decision approve`.
- [ ] **`OP-16` (Gated Production Signing & Separate Publish Gate Activation):** On an authorized isolated signing runner (`FACTORY_RELEASE_SIGNING_ENABLED=true`), record verified `factory release approve` (`--signed-approval` or `--oidc-token-env`), run `factory release sign` verifying signer certificate SHA-256 and `signing_events (PASS)`, and — only when separately authorized — record verified `factory publish approve` and verify `factory publish check` (`AUTHORIZED`, zero automatic upload).

---

## 10. Required Credentials and Environment Configuration (Placeholders Only — Zero Secret Values)

> **Security Notice:** All values below are **placeholder names and formats only**. Zero real credentials, private keys, tokens, or connection passwords were generated, configured, logged, or persisted during this task.

### 10.1. Environment Variables (`.env.example` / Vault Secret Store)

| Environment Variable | Required For | Secret? | Placeholder Format / Purpose |
|---|---|---|---|
| `FACTORY_DATABASE_URL` | Runtime DML (`runtime` role) | **Yes** | `postgresql://factory_runtime:REPLACE_WITH_RUNTIME_PASSWORD@127.0.0.1:5432/game_factory?sslmode=require` |
| `FACTORY_DATABASE_MIGRATION_URL` | Schema DDL (`migrator` role) | **Yes** | `postgresql://factory_migrator:REPLACE_WITH_MIGRATOR_PASSWORD@127.0.0.1:5432/game_factory?sslmode=require` |
| `FACTORY_DATABASE_READONLY_URL` | Read-only inspection (`readonly` role) | **Yes** | `postgresql://factory_readonly:REPLACE_WITH_READONLY_PASSWORD@127.0.0.1:5432/game_factory?sslmode=require` |
| `FACTORY_DATABASE_PASSWORD` | Optional discrete-field PG auth fallback | **Yes** | `REPLACE_WITH_DB_PASSWORD` (only when not using full URL secret ref) |
| `FACTORY_DATABASE_MIGRATION_URL_SECRET_REF` | Optional env override of config ref | No | `env:FACTORY_DATABASE_MIGRATION_URL` |
| `FACTORY_DATABASE_READONLY_URL_SECRET_REF` | Optional env override of config ref | No | `env:FACTORY_DATABASE_READONLY_URL` |
| `FACTORY_DATABASE_REQUIRE_LEAST_PRIVILEGE_ROLE` | Staging / Production DB hardening toggle | No | `true` in staging/production (`false` default for local dev) |
| `FACTORY_SPEC_API_KEY` | Strong-LLM Spec Generator (`FCT-P1-01`) | **Yes** | `REPLACE_WITH_SPEC_API_KEY` |
| `FACTORY_CODEX_API_KEY` | Codex SDK `core_complex` worker (`FCT-P1-05`) | **Yes** | `REPLACE_WITH_CODEX_API_KEY` |
| `FACTORY_ANTIGRAVITY_API_KEY` | Antigravity provider auth (if required) | **Yes** | `REPLACE_WITH_ANTIGRAVITY_API_KEY` |
| `FACTORY_ANTIGRAVITY_TOOL_TIMEOUT_MS` | `UNRES-01` Option B wall-clock execution cap | No | `150000` (positive integer milliseconds) |
| `FACTORY_OIDC_APPROVAL_TOKEN` | `SEC-CLI-01` `verified_ci_oidc` (`--oidc-token-env`) | **Yes** | `<ephemeral-ci-oidc-jwt-injected-at-runtime>` (never persisted, never logged, scrubbed from child processes) |
| `FACTORY_RELEASE_SIGNING_ENABLED` | Production signing explicit opt-in guard | No | `false` by default; `true` only on authorized isolated signing runners |
| `FACTORY_ANDROID_KEYSTORE_PATH` | Android production keystore path | **Yes** | `<isolated-runner-keystore-path>` |
| `FACTORY_ANDROID_KEYSTORE_PASS` | Android keystore password | **Yes** | `REPLACE_WITH_KEYSTORE_PASSWORD` |
| `FACTORY_ANDROID_KEY_ALIAS` | Android release signing key alias | **Yes** | `REPLACE_WITH_KEY_ALIAS` |
| `FACTORY_ANDROID_KEY_PASS` | Android release key password | **Yes** | `REPLACE_WITH_KEY_PASSWORD` |
| `FACTORY_ANDROID_EXPECTED_CERT_SHA256` | Production signer certificate pin | No | `<64-hex-sha256-of-production-signing-cert>` |

### 10.2. Non-Secret Trust & Policy Configuration (`factory.config.yaml` / `signing.policy.yaml`)

- **`signing.approverIdentity.trustedApprovers`:** Explicit allowlist of human approver IDs (`actor`), `enabled: true`, `allowedActions` (`release_approve`, `publish_approve`), optional `allowedChannels`, and optional `allowedStoreTargets`.
- **`signing.approverIdentity.signedApproverKeys`:** Pinned **public** keys only (`keyId`, `actor`, `algorithm` in `ed25519 | ecdsa-p256 | ecdsa-p384 | rsa-pss-sha256`, `publicKeyPath` or `publicKeyPem`, `enabled`, `allowedActions`) — private keys are strictly forbidden in config and kept offline/in HSM/vault custody.
- **`signing.approverIdentity.oidcIssuers`:** Explicit trusted HTTPS `issuer`, expected `audience`, `allowedAlgorithms`, `pinnedPublicKeys` and/or HTTPS `jwksUri`, `allowedSubjects` / `allowedSubjectPatterns`, optional `allowedRepositories` / `allowedWorkflows` / `allowedEnvironments`, mandatory non-`sub` `humanActorClaim`, and `requireProtectedEnvironmentForHumanApproval: true`.
- **`signing.approverIdentity.expiryReplayPolicy` & Revocation Lists:** `maxClockSkewSeconds`, `maxApprovalValiditySeconds`, `maxTokenLifetimeSeconds`, `requireNonce`, `requireJti`, `revokedKeyIds`, `revokedPublicKeySha256`.

---

## Final Verdict

**VERDICT:** **`FACTORY_SOURCE_IMPLEMENTATION_COMPLETE_VERIFICATION_DEFERRED`**

Mandatory Preserved Statuses:
- `NEW_IMPLEMENTATION_VERIFICATION: NOT_VERIFIED`
- `RUNTIME_VALIDATION: DEFERRED`
- `PRODUCTION_READINESS: NOT_VERIFIED`
- `OPERATIONAL_ACTIVATION: NOT_AUTHORIZED`

**Stopped cleanly at Final Human System Owner Review.**
