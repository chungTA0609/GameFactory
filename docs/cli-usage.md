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
- **PostgreSQL, Git, dotnet CLI, Android toolchain (SDK/ADB/JDK):** Executes real checks and surfaces missing dependencies as `BLOCKED` or `NOT_VERIFIED` with remediation steps.

```powershell
corepack pnpm run factory -- doctor --config .\factory.config.yaml --unity-project D:\MyUnityGame
corepack pnpm run factory -- doctor --config .\factory.config.yaml --json
```

### 3. Apply PostgreSQL Migrations (`factory db migrate`)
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

# Evaluate signing gate and sign approved Android APK/AAB (fail-closed by default; never auto-publishes):
# Source and default signed outputs are resolved strictly through the active project's authoritative artifact store.
# Any custom --output path must stay strictly inside `<effectiveArtifactsRoot>/signed/<projectKey>/...`,
# must not exist or traverse any live/dangling symlink, and is committed with exclusive no-clobber creation.
# Requires a non-development release candidate (built with --build-mode release-unsigned / release-candidate),
# a persisted verified release approval, FACTORY_RELEASE_SIGNING_ENABLED=true,
# and an independently configured expected signer certificate (uploadCertSha256 / releaseCertSha256 or cert path).
corepack pnpm run factory -- release sign `
  --config .\factory.config.yaml `
  --project my-mobile-game `
  --feature market-stall-interaction `
  --artifact <artifact-uuid> `
  --channel closed-beta `
  --actor release-manager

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
