# Mobile Game Agent Factory — P0 CLI Usage (`FCT-P0-11`)

The Factory CLI (`apps/cli/`) is a **100% deterministic, zero-LLM Control Plane** tool (ADR-01). It contains zero automated QA or gameplay test runners (ADR-04) and never edits Unity `.unity` or `.prefab` YAML directly (ADR-08).

All examples below use **native Windows PowerShell** and `corepack pnpm`.

---

## Prerequisites

1. Build workspace packages:
   ```powershell
   corepack pnpm run build
   ```
   Run the deterministic Control Plane regression suite (built-in `node:test`; zero live LLM calls, zero Unity execution, zero PostgreSQL mutations):
   ```powershell
   corepack pnpm run test
   ```
   Package-local suites can also be run individually, for example:
   ```powershell
   corepack pnpm --filter @game-factory/cli run test
   ```
2. Copy configuration templates (never commit secrets):
   ```powershell
   Copy-Item factory.config.example.yaml factory.config.yaml
   ```
3. Supply PostgreSQL credentials via environment variable (never inline in YAML):
   ```powershell
   $env:FACTORY_DATABASE_URL = "postgresql://<user>:<password>@127.0.0.1:5432/game_factory"
   ```

---

## Commands

### 1. Help, Version, and Workspace Boundaries
```powershell
corepack pnpm run factory help
corepack pnpm run factory version
corepack pnpm run factory boundaries
```

### 2. Environment Doctor (`factory doctor`)
Runs **real target-machine checks** and returns exit code `0` only when all required checks pass (`2` when `BLOCKED` / `NOT_VERIFIED`, `1` on failure):
- **Unity Editor:** Actually invokes `Unity.exe -batchmode -quit -projectPath <valid-project> -logFile <temp-log>` and checks its real exit code and bounded log diagnostics (never claims PASS from file existence alone).
- **Antigravity MCP Bridge:** Performs a real JSON-RPC 2.0 MCP `initialize` handshake (and `tools/list` discovery) over configured `http`/`sse` endpoint or `stdio` command (never mistakes process existence for an MCP handshake).
- **PostgreSQL, Mandatory Migrations (`0001`–`0009`) & Least-Privilege Role Posture (`DB-HARDEN-01`):** Verifies connectivity, all 9 mandatory migrations (`0001` through `0009_spec_revision_source_baselines`) with SHA-256 checksum parity, configured connection profiles (`migrator`, `runtime`, `readonly`), actual `pg_roles` attributes, inherited memberships, schema ownership, runtime/read-only privilege restrictions, and unsafe fallback detection without ever modifying the database or exposing credentials. When `database.requireLeastPrivilegeRole: true`, overprivileged roles or shared-credential fallbacks fail closed (`BLOCKED`).
- **Git, dotnet CLI, Android toolchain (SDK/ADB/JDK):** Executes real checks and surfaces missing dependencies as `BLOCKED` or `NOT_VERIFIED` with remediation steps.

```powershell
corepack pnpm run factory -- doctor --config .\factory.config.yaml --unity-project D:\MyUnityGame
corepack pnpm run factory -- doctor --config .\factory.config.yaml --json
```

### 3. Apply PostgreSQL Migrations (`factory db migrate`)
Uses the dedicated `migrator` connection profile (`database.migrationUrlSecretRef` / `FACTORY_DATABASE_MIGRATION_URL`; falls back to runtime credentials only when `database.requireLeastPrivilegeRole: false` and `migrationUrlSecretRef` is omitted). Read-only inspection commands (`status`, `tasks list`, `spec inspect`, `spec verify-baseline --diagnose|--preflight-all`, `review history`, `artifacts list/show`, `builds list`, `release status`, `publish check`, `costs`, `usage`, `scheduler status`, and `--dry-run` checks) route to the `readonly` profile (`database.readOnlyUrlSecretRef`), while mutating workflow commands route strictly to the `runtime` profile (`database.urlSecretRef`) and never fall back to `migrator`. See [postgres-role-hardening.md](postgres-role-hardening.md).
```powershell
corepack pnpm run factory -- db migrate --config .\factory.config.yaml
```

### 4. Register a Unity Project (`factory project init`)
```powershell
corepack pnpm run factory -- project init `
  --config .\factory.config.yaml `
  --key my-mobile-game `
  --name "My Mobile Game" `
  --repo-root D:\MyUnityGame `
  --unity-project D:\MyUnityGame `
  --review-gate-mode per_task
```
`--review-gate-mode` accepts only `per_task` (default) or `milestone_only`. Both modes require mandatory human approval of the spec revision before production and human approval before feature completion/release.

### 5. Import Runtime Feature Spec & `TASKS.json` (`factory tasks import`)
> **Important distinction:** `factory tasks import` imports a **runtime game-feature `TASKS.json`** (`schema_version: "1.0"`) together with `GDD.md`, `TECH_SPEC.md`, and `ASSET_MANIFEST.json`. It explicitly rejects `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json`.

```powershell
corepack pnpm run factory -- tasks import `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --title "Market Stall Interaction" `
  --gdd .\specs\GDD.md `
  --tech-spec .\specs\TECH_SPEC.md `
  --assets .\specs\ASSET_MANIFEST.json `
  --tasks .\specs\TASKS.json `
  --actor lead-dev
```
All imported tasks start in state `Created` and cannot run until a human approves the exact immutable spec revision and snapshot hash.

### 6. Inspect, Approve, or Reject an Immutable Spec Revision (`FCT-P1-02`)
> **Trusted-local actor boundary:** The local CLI validates human actor names and rejects AI/system identifiers (`ai`, `llm`, `bot`, `agent`, `codex`, `antigravity`, `system`, `auto`) at both the application and PostgreSQL constraint layers, but does **not** perform cryptographic user authentication (`trusted_local_cli_unauthenticated`).

```powershell
# Inspect a draft or persisted immutable revision and its four-file SHA-256 hashes
# (optionally verify disk-exported files against the stored PostgreSQL snapshot):
corepack pnpm run factory -- spec inspect `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --revision rev-001 `
  --spec-dir .\specs\market-stall-interaction\rev-001

# Approve an exact immutable revision snapshot (authorizes future production; NEVER auto-starts workers):
corepack pnpm run factory -- spec approve `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --revision rev-001 `
  --hash <64-hex-snapshot-hash> `
  --actor human-reviewer `
  --spec-dir .\specs\market-stall-interaction\rev-001 `
  --note "Scope, assets, and task DAG verified"

# Reject an exact immutable revision snapshot with a mandatory reason (blocks production; 0 LLM calls):
corepack pnpm run factory -- spec reject `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --revision rev-001 `
  --hash <64-hex-snapshot-hash> `
  --actor human-reviewer `
  --reason "Gameplay requirements need revision before production"
```
Notes:
- `--spec-dir <dir>` (or explicit `--gdd`, `--tech-spec`, `--assets`, `--tasks`) verifies all four files on disk against the authoritative persisted revision; any missing, invalid, or post-generation modified file is rejected until a new immutable revision is created.
- Approving a newer revision (`rev-002`) supersedes the earlier active revision (`rev-001`), preserves completed work and historical audit trails, invalidates remaining non-terminal tasks on the superseded revision, and refuses activation if any task on the prior revision is currently `Running`, in `Static Check`, or holds an active/recovery-blocked worktree/Unity lease.
- Rejected revisions cannot later be approved; submit a new immutable draft revision instead.

### 7. Inspect Persisted Tasks and Feature Status (`factory tasks list` / `factory status`)
```powershell
corepack pnpm run factory -- tasks list --config .\factory.config.yaml --project my-mobile-game --feature market-stall-interaction
corepack pnpm run factory -- status --config .\factory.config.yaml --project my-mobile-game --feature market-stall-interaction --json
```
Status semantics (Model A — Computed Feature Completion; see [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md), `APPROVED — Human System Owner`):
- `featureStatus` is the persisted `features.status` governance field (typically `spec_approved` once a spec revision is approved); `eligibleForCompletion` is the authoritative computed completion predicate derived read-only from the active immutable revision and Human Review gates (`per_task` / `milestone_only`).
- `productionEligible` reflects spec-governance readiness for task execution, **not** production release signing authorization; `releaseApprovals` (`factory release status`) remains a strictly separate human gate.
- Reading `factory status` is strictly read-only (0 PostgreSQL writes, 0 LLM calls).

### 8. Dispatch & Execute Tasks (`factory run` / `factory run deterministic`)
`factory run` (or `factory run next`) dispatches the next ready task through the deterministic 0-LLM `RuleBasedTaskDispatcher` to its configured production handler (`asset_script` -> Zero-LLM Asset Pipeline, `ci_build` -> Android Internal Build Pipeline, `antigravity` -> Stateless Antigravity MCP Worker, `codex` -> Stateless Codex SDK Worker). `factory run deterministic` restricts dispatch strictly to 0-LLM deterministic tasks (`asset_script` / `ci_build`).

```powershell
# Generate a new immutable DRAFT 4-artifact spec via configured strong LLM (never self-approves):
corepack pnpm run factory -- spec generate `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --title "Market Stall Interaction" `
  --revision rev-001 `
  --request "Player taps market stall to inspect and select an item." `
  --actor lead-dev `
  --output-dir .\specs\market-stall-interaction\rev-001

# Read-only schedule inspection:
corepack pnpm run factory -- run `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --revision rev-001 `
  --hash <64-hex-snapshot-hash> `
  --actor operator `
  --dry-run

# Dispatch & execute the next eligible task (add --commit to commit after Static Check PASS;
# add --scene-job .\samples\item-selection-slice\scene-build-job.json for Unity scene tasks):
corepack pnpm run factory -- run `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --revision rev-001 `
  --hash <64-hex-snapshot-hash> `
  --actor operator `
  --commit

# Dispatch only 0-LLM deterministic tasks (asset_script / ci_build):
corepack pnpm run factory -- run deterministic `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --revision rev-001 `
  --hash <64-hex-snapshot-hash> `
  --actor operator `
  --commit
```

### 9. Human Review & Project-Scoped Artifact Inspection (`factory review` / `factory release`)
In multi-project databases, `--project <key>` is required on `review`, `review history`, and `artifacts show` to enforce cross-project isolation (optional only in single-project databases).

```powershell
# Reject/Rework (requires non-empty --note; atomically persists human_feedback and creates a new Ready rework attempt):
corepack pnpm run factory -- review `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --task <task-uuid> `
  --decision rework `
  --actor human-reviewer `
  --note "Clamp interaction radius to 2.5m and keep UI canvas reference serialized via builder."

# Approve (requires persisted Static Check PASS):
corepack pnpm run factory -- review `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --task <task-uuid> `
  --decision approve `
  --actor human-reviewer

# Block (requires non-empty --note):
corepack pnpm run factory -- review `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --task <task-uuid> `
  --decision block `
  --actor human-reviewer `
  --note "Blocked pending art direction decision."

# Record immutable local release approval (trusted_local_cli_unauthenticated; does not bypass verified CI signing gates):
corepack pnpm run factory -- release approve `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --artifact <artifact-uuid> `
  --channel closed-beta `
  --actor release-manager `
  --note "Verified on physical Android device"

# Record cryptographically verified release approval via detached signed approval envelope (`verified_signed_approver`):
# Approver identity is derived strictly from verified cryptographic evidence; invalid envelopes fail closed with ZERO fallback.
corepack pnpm run factory -- release approve `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --artifact <artifact-uuid> `
  --channel closed-beta `
  --signed-approval .\approvals\release-approval-signed.json `
  --json

# Record cryptographically verified release approval via CI OIDC JWT (`verified_ci_oidc`):
# Pass ONLY the environment variable name (NEVER pass raw JWTs on the command line).
# Requires authorized CI workload + separate human approver authorization in `signing.approverIdentity.trustedApprovers`.
corepack pnpm run factory -- release approve `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --artifact <artifact-uuid> `
  --channel closed-beta `
  --oidc-token-env FACTORY_OIDC_APPROVAL_TOKEN `
  --json

# Evaluate signing gate and sign approved Android APK/AAB (fail-closed by default; never auto-publishes):
# Source and default signed outputs are resolved strictly through the active project's authoritative artifact store.
# Any custom --output path must stay strictly inside `<effectiveArtifactsRoot>/signed/<projectKey>/...`,
# must not exist or traverse any live/dangling symlink, and is committed with exclusive no-clobber creation.
# Requires a non-development release candidate (built with --build-mode release-unsigned / release-candidate),
# a persisted verified release approval (`verified_signed_approver` or `verified_ci_oidc`),
# FACTORY_RELEASE_SIGNING_ENABLED=true, and an independently configured expected signer certificate
# (uploadCertSha256 / releaseCertSha256 or cert path).
corepack pnpm run factory -- release sign `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --artifact <artifact-uuid> `
  --channel closed-beta `
  --actor release-manager

# Record separate verified human store publish approval (`factory publish approve`, SEC-CLI-01 / REM-T02):
# Strictly separate from release signing approval; requires verified identity (`--signed-approval` or `--oidc-token-env`),
# an authoritative PASS signing event, and non-quarantined provenance. NEVER auto-publishes to any store.
corepack pnpm run factory -- publish approve `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --release-approval <release-approval-uuid> `
  --signed-artifact <signed-artifact-uuid> `
  --store google_play `
  --channel closed-beta `
  --signed-approval .\approvals\publish-approval-signed.json `
  --json

# Strictly read-only store publishing gate verification (`factory publish check`, 0 DB writes, 0 uploads, 0 LLM):
# Uses `readonly` PostgreSQL profile + REPEATABLE READ READ ONLY snapshot; verifies provenance, quarantine,
# on-disk signed artifact SHA-256, PASS signing event chain, and verified release + publish approvals.
corepack pnpm run factory -- publish check `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --signed-artifact <signed-artifact-uuid> `
  --store google_play `
  --channel closed-beta `
  --json

# Thin PowerShell convenience wrapper (delegates strictly to the same Factory CLI release sign command;
# legacy standalone flags such as -ReleaseApprovalJsonPath or -AllowUnverifiedLocalIdentity fail closed with SIGNING_BLOCKED):
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/sign-android-release.ps1 `
  -ConfigPath .\factory.config.yaml `
  -Project my-mobile-game `
  -Feature market-stall-interaction `
  -Artifact <artifact-uuid> `
  -Channel closed-beta `
  -Actor release-manager
```

Notes on Android `--build-mode` (`factory run` / `factory run deterministic`):
- `--build-mode development` (default): builds a Unity development build (`buildConfiguration = "development"`, `signingStatus = "debug_internal"`). **Rejected** by `factory release sign` for production channels.
- `--build-mode release-unsigned` (backward-compatible CLI flag; alias `--build-mode release-candidate`): builds a non-development Unity release candidate (`buildConfiguration = "release_candidate"`, `BuildOptions.Development` disabled). Because Unity enforces `PlayerSettings.Android.useCustomKeystore = false`, the initial binary is still debug-signed by Unity (`signingStatus = "debug_internal"`), NOT cryptographically unsigned; it is eligible to enter `factory release sign`, which safely strips/replaces the debug signature and verifies the expected release/upload certificate.

---

## Phase 4 Multi-Task Orchestration & Operator CLI Commands (`P4-T05`, `P4-T11`, `P4-T13`, `P4-T14`)

> **Actor Authentication Boundary (`trusted_local_cli_unauthenticated`)**: Local CLI human-governance commands validate human actor naming via `assertHumanReviewActor` and reject AI/bot/system actor identifiers, but local CLI arguments do not provide cryptographic SSO/OIDC authentication. Production release signing remains strictly separated behind `factory release approve` + `factory release sign`.

> **Forbidden Operations (Fail-Closed by Architecture):**
> - `--cascade-rework` is **not** supported and fails with `CLI_UNKNOWN_OPTION`.
> - `Blocked -> Ready` state transitions are **forbidden**; to re-run contaminated/blocked tasks, import and approve a new immutable spec revision.
> - Automatic source-baseline approval, automatic baseline backfill, and silent AI provider fallback (ADR-06) are **forbidden**.

### 1. Bulk Source Baseline Readiness Preflight (`--preflight-all`)

Read-only inventory of active spec revisions reporting missing A2 baselines, quarantined baselines, identity mismatches, migration `0009` schema readiness, and post-quarantine recovery guidance (zero writes, zero auto-approval, zero backfill):

```powershell
corepack pnpm run factory -- spec verify-baseline `
  --config .\factory.config.yaml `
  --preflight-all `
  --project my-mobile-game `
  --json
```

Exit codes: `0` when all active revisions have verified non-quarantined A2 baselines; `2` when one or more revisions require human verification or post-quarantine remediation.

### 2. Bounded Multi-Task Feature Workflow Runner (`factory run feature`)

Executes bounded deterministic multi-task cycles (`llmTokensUsedForOrchestration: 0`) strictly gated by all 10 fail-closed Operational Readiness prerequisites (`P4-CLOSE-F03`: migration 0009 schema, bootstrapped feature branch, active approved revision, verified non-quarantined A2 baseline, valid effective source lineage, quarantine/cancellation wiring, P4-T12 provider preflight, baseline CLI readiness, P4-T09 provenance wiring, zero `recovery_blocked` leases):

```powershell
# Read-only Operational Readiness Gate dry-run (0 cycles executed):
corepack pnpm run factory -- run feature `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature interactive-market-stall `
  --revision rev-0001 `
  --hash <64-hex-snapshot-hash> `
  --actor factory-runner `
  --max-cycles 10 `
  --dry-run `
  --json

# Bounded live execution (honors P4-DEC-004 Option A: stops at first Human Review under per_task,
# or advances non-milestone tasks until milestone/end_of_feature under milestone_only):
corepack pnpm run factory -- run feature `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature interactive-market-stall `
  --revision rev-0001 `
  --hash <64-hex-snapshot-hash> `
  --actor factory-runner `
  --max-cycles 10 `
  --commit `
  --json
```

Failure / stop codes include `STOPPED_ON_MISSING_BASELINE_SCHEMA` (`WF_BASELINE_SCHEMA_UNAVAILABLE`), `STOPPED_ON_UNBOOTSTRAPPED_BRANCH` (`WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED`), `STOPPED_ON_UNVERIFIED_SOURCE_BASELINE`, `STOPPED_ON_INVALIDATED_BASELINE`, `STOPPED_ON_INVALID_SOURCE_LINEAGE`, `STOPPED_PROVIDER_UNAVAILABLE`, `STOPPED_AWAITING_HUMAN_REVIEW`, and `STOPPED_FEATURE_ELIGIBLE_FOR_COMPLETION`.

### 3. Fingerprinted Option A Cascade Rework Review (`factory review --confirm-cascade-fingerprint`)

When rejecting an upstream task whose commit has downstream DAG or Git ancestry descendants, `factory review` enforces two-stage Option A confirmation (`P4-DEC-003`):

```powershell
# Stage 1 (Read-Only Impact Preview — 0 DB writes, prints Contaminated_Set + SHA-256 impactFingerprint, exit code 2):
corepack pnpm run factory -- review `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --task <upstream-task-uuid> `
  --decision rework `
  --actor human:reviewer `
  --note "Fix market stall collision box before downstream UI work" `
  --json

# Stage 2 (Fingerprinted Option A Confirmation — creates strictly 1 human review_action on U,
# transitions contaminated descendants to terminal Blocked, preserves T6->T7 lock order & exact 10-field replay):
corepack pnpm run factory -- review `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --task <upstream-task-uuid> `
  --decision rework `
  --actor human:reviewer `
  --note "Fix market stall collision box before downstream UI work" `
  --confirm-cascade-fingerprint <64-hex-impact-fingerprint> `
  --idempotency-key review-rework-001 `
  --json
```

Failure codes: `WF_CASCADE_CONFIRMATION_REQUIRED`, `WF_CASCADE_FINGERPRINT_MISMATCH`, `WF_ACTIVE_LEASE_CONFLICT`, `WF_REVIEW_CONFLICTING_DECISION`, `WF_BASELINE_INVALIDATED`.

### 4. Crash, Quarantine, Bootstrap, Handoff & Commit-SHA Recovery (`factory recover`)

Delegates strictly to `WorkflowRecoveryService` (`P4-T06`). Refuses to clear leases while worker/Unity/Git liveness is active or uncertain:

```powershell
# Inspect and recover crashed workers, post-quarantine tasks, crashed bootstraps, or interrupted handoffs:
corepack pnpm run factory -- recover `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --actor human:operator `
  --slot slot-1 `
  --reason "Verified dead worker process and clean worktree" `
  --json

# Reconcile an already-committed Git HEAD (verified via commit trailers & non-quarantined baseline) into PostgreSQL:
corepack pnpm run factory -- recover `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --actor human:operator `
  --slot slot-1 `
  --reconcile-committed `
  --task <task-uuid> `
  --attempt <attempt-uuid> `
  --json
```

### 5. Fenced Single-Lease Clearance (`factory lease clear`)

Clears a single `recovery_blocked` or expired lease ONLY when the exact `--lease` UUID, exact persisted `--token` fencing token, `--project` ownership, non-empty `--reason`, and OS/Unity/Git liveness termination proofs all pass. Never releases unrelated leases:

```powershell
corepack pnpm run factory -- lease clear `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --lease <lease-uuid> `
  --token 4 `
  --actor human:operator `
  --reason "Confirmed process terminated and worktree clean" `
  --json
```

Failure codes: `SCH_STALE_FENCING_TOKEN`, `SCH_RECOVERY_OWNER_ALIVE`, `SCH_ENTITY_NOT_FOUND`.

### 6. Offline Fenced Worktree Rollback (`factory worktree rollback`)

Delegates directly to approved `P4-T04` offline rollback: captures external `.recovery-diffs/` evidence, preserves Unity `Library/` and pre-existing operator files, refuses active Unity/Git processes, and requires explicit `--confirm-no-user-changes`:

```powershell
corepack pnpm run factory -- worktree rollback `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --slot slot-1 `
  --task <task-uuid> `
  --attempt <attempt-uuid> `
  --before-ref <40-hex-commit-sha> `
  --actor human:operator `
  --confirm-no-user-changes `
  --json
```

Failure codes: `WT_INVALID_INPUT`, `WT_ACTIVE_UNITY_PROCESS`, `WT_ACTIVE_GIT_PROCESS`, `WT_UNOWNED_UNTRACKED_FILES`.

### 7. Three-Phase Fenced Feature Branch Merge (`factory feature merge`)

Executes a 3-phase fenced merge (`Phase 1`: acquire continuous `feature_branch` lease + verify Model A completion eligibility, active revision, non-quarantined A2 source baseline, clean worktrees & zero active Unity; `Phase 2`: supervised `git merge --no-ff` strictly outside DB tx with automatic `git merge --abort` on conflicts; `Phase 3`: locked `T2..T4b..T5 FOR SHARE` + fencing + baseline revalidation before recording `worktree.feature_merged` and releasing the lease):

```powershell
corepack pnpm run factory -- feature merge `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature interactive-market-stall `
  --revision rev-0001 `
  --hash <64-hex-snapshot-hash> `
  --actor human:operator `
  --json
```

If quarantine or invalidation occurs after local Git merge commit creation, Phase 3 fails closed, retains the `feature_branch` lease as `recovery_blocked`, and explicitly discloses that PostgreSQL rollback did **not** undo local Git/filesystem changes.

### 8. Enriched Read-Only Status (`factory status --json`)

In addition to all preserved Model A and F03 keys (`featureStatus`, `eligibleForCompletion`, `holdingLeases`, `llmCallsExecutedForStatus: 0`), `factory status --json` includes strictly additive snapshot-consistent (`REPEATABLE READ READ ONLY`) fields:
- `sourceBaselineStatus`: authoritative A2 verdict (`VERIFIED_CLEAN_BASELINE`, `VERIFIED_REMEDIATED_BASELINE`, `UNVERIFIED_BASELINE`, `INVALIDATED_BASELINE`, `SOURCE_IDENTITY_MISMATCH`, `STALE_SUPERSEDED_REVISION`, or `BASELINE_SCHEMA_UNAVAILABLE`).
- `dagSummary`: read-only task counts and task keys by scheduling bucket.
- `contaminatedTaskKeys`: task keys invalidated by upstream Option A cascade rework.
- `unresolvedRemediations`: contaminated/rework-pending/blocked items requiring human follow-up.
