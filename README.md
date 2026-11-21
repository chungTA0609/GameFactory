# Mobile Game Agent Factory — Unity-first

Monorepo for **Mobile Game Agent Factory — Unity-first**, built around a **Deterministic Control Plane (0 LLM tokens)** and **Stateless Workers** with human-in-the-loop approval gates.

> **Current implementation stage:** `FCT-P0-01` through `FCT-P0-12` (Phase P0 Foundation codebase complete pending human review/commit of `FCT-P0-08`–`FCT-P0-12` and live target-machine `factory doctor`/PostgreSQL verification: monorepo boundaries, configuration/policy loader, runtime JSON Schemas/validators, PostgreSQL migrations `0001`–`0003` & repositories, state machine & human approval guards, DAG scheduler & fenced leases, fixed Git worktree manager, scope/diff guardrails & Unity provenance, minimal context indexing & stateless task packets, LLM budgets/retries & diagnostic slicing, Static Check runner contract, and zero-LLM operational CLI with real `factory doctor`). LLM worker adapters and Unity C# Editor Builders begin in Phase P1.

## Source of Truth Documents

- **Approved Architecture (do not modify ADRs without an Architecture Change Request):** [docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md)
- **Factory Implementation Backlog (Markdown):** [docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md](docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md)
- **Factory Implementation Backlog (JSON tracking, not runtime `TASKS.json`):** [docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json](docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json)

## Repository Layout & Module Boundaries

`pnpm-workspace.yaml` declares `apps/*`, `packages/*`, and `integrations/*` upfront so `FCT-P1-04` can add `integrations/assets/` without modifying workspace configuration (`integrations/assets/` is intentionally not created in `FCT-P0-01`).

| Path | Package | Layer | LLM Allowed | Notes |
|---|---|---|---|---|
| `apps/cli/` | `@game-factory/cli` | CLI | No (`0` tokens) | Deterministic CLI placeholder (`factory` bin). Operational CLI commands begin in `FCT-P0-11`. |
| `packages/contracts/` | `@game-factory/contracts` | Contracts | No (`0` tokens) | Pure module boundary types; runtime schemas/validators are deferred to `FCT-P0-03`. |
| `packages/core/` | `@game-factory/core` | Control Plane | No (`0` tokens) | 100% deterministic Control Plane core. Zero LLM dependencies; must not depend on `@game-factory/worker`. |
| `packages/worker/` | `@game-factory/worker` | Worker / Execution | Reserved (P1 only; disabled in `FCT-P0-01`) | Stateless worker adapter boundary (Codex SDK, Antigravity MCP, Spec Generator, prompt caching in P1). Zero LLM SDKs or calls in `FCT-P0-01`. |
| `integrations/unity/` | `@game-factory/integration-unity` | Engine Integration | No (`0` tokens) | Unity-first adapter boundary (`Unity.exe -batchmode` and C# Editor Builder templates deferred to `FCT-P1-03`). |
| `docs/` | — | Documentation | — | Approved architecture and implementation backlog documents. |

### Non-Negotiable Architectural Guardrails

- **ADR-01 (0-LLM Control Plane):** Scheduling, workflow state, routing, guardrails, and CLI orchestration never invoke an LLM.
- **ADR-02 (Unity-first):** Unity is the only game engine in P0–P2.
- **ADR-04 (No Automated QA/Testing):** Do not add automated test runners, gameplay/visual test suites, or automated test reports/screenshots. Only static verification (dependency install, TypeScript typecheck/compile, C#/Unity build) is used; all QA is manual.
- **ADR-08 (No Direct Unity YAML Edits):** Never string-patch `.unity` or `.prefab` YAML or hand-write `.meta` files; use Unity Editor API / C# Editor Builder Scripts / Unity MCP.
- **Secrets:** Never commit `.env` files, API keys, or Android/iOS signing credentials.

## Environment & Prerequisites (Native Windows PowerShell)

Run installation, builds, and CLI commands **directly in Windows PowerShell** (do not mix WSL or containers with native Windows `node_modules` so dependency links and line endings stay consistent with `Unity.exe`).

Detected environment verified during `FCT-P0-01`:

- **OS / Shell:** Windows PowerShell `5.1.26100.9818`
- **Node.js (LTS):** `v24.22.1`
- **npm:** `11.19.1`
- **Corepack / pnpm:** Corepack `0.36.0` -> `pnpm@12.21.0`
- **Git:** `2.42.0.windows.2`
- **TypeScript:** `5.9.3` (workspace devDependency)

> If `pnpm` is not shimmed directly on `PATH`, either invoke commands via `corepack pnpm ...` (as shown below) or run `corepack enable pnpm` once in Windows PowerShell.

## How to Install, Check, and Run (Windows PowerShell)

```powershell
# 1. Install workspace dependencies with native Windows Node.js / pnpm
corepack pnpm install

# 2. Static compile + strict typecheck across all workspace packages
corepack pnpm run typecheck

# 3. Build workspace packages (emits dist/ via TypeScript project references)
corepack pnpm run build

# 4. Run the placeholder CLI (0 LLM calls)
corepack pnpm run factory help
corepack pnpm run factory version
corepack pnpm run factory boundaries
```

You can also invoke the compiled CLI directly with local Node.js:

```powershell
node .\apps\cli\dist\bin.js --help
node .\apps\cli\dist\bin.js boundaries
```

To clean generated `dist/` and `*.tsbuildinfo` artifacts:

```powershell
corepack pnpm run clean
```

## Configuration & Secret Boundaries (`FCT-P0-02`)

Typed, 0-LLM configuration loading and policy validation live in `packages/core/src/config/` (exported from `@game-factory/core`):

- **Example configuration (non-secret):** [`factory.config.example.yaml`](factory.config.example.yaml)
- **Environment placeholders only:** [`.env.example`](.env.example)

### Configuration Precedence (lowest → highest)

1. `working_default` — explicitly documented working defaults only (`reviewGate.mode: "per_task"`, `paths.mvpConcurrency: 1`, `paths.gitFeatureBranchPattern: "feat/<feature-id>"`, `unity.targetPlatform: "android"`, `budgets.deterministic` all `0`, rule-based routing invariants). Never invents paths, credentials, model IDs, or LLM token/turn caps.
2. `file` — YAML configuration file (`configPath` option or `FACTORY_CONFIG_PATH`).
3. `env` — environment variable overrides (`FACTORY_*`, `UNITY_*`, `DOTNET_*`).
4. `override` — explicit programmatic or CLI overrides.

### Stage-Scoped Validation & Secret Handling

- Validation separates `global` invariants (so the placeholder CLI runs without DB/Unity/LLM credentials) from stage-specific requirements (`control_plane_db`, `worktree`, `unity_cli`, `spec_generator`, `worker_codex`, `worker_antigravity`, `release_sign`).
- `reviewGate.mode` accepts only `per_task` or `milestone_only`; both enforce mandatory human spec approval before production and human release approval before signing.
- LLM budgets require positive integers (`maxTokens`, `maxTurns`) before an LLM task can become `Ready`, and `compileRetries` must be `1` or `2`; deterministic handlers must remain `0`.
- Secrets are referenced strictly via `SecretRef` (`env:<KEY>` or `vault:<KEY>`), resolved into `RedactedSecret` wrappers, rejected if embedded inline in YAML, and redacted from logs/error text and outbound prompt payloads.

## Runtime Schemas & Deterministic Validators (`FCT-P0-03`)

Versioned runtime schemas (for per-feature outputs, **not** `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json`) live in `schemas/` and are validated deterministically (0 LLM, 0 external runtime dependencies) in `packages/contracts/src/validators/`:

- **Runtime `TASKS.json` schema:** [`schemas/tasks.schema.json`](schemas/tasks.schema.json) — enforces `schema_version: "1.0"`, immutable `spec_revision`, unique task IDs, acyclic DAG dependencies, repository-relative scoped paths (rejecting absolute/drive/UNC paths, `..` traversal, overbroad wildcards, and direct `.unity`/`.prefab`/`.meta` YAML targets), handler/complexity/budget policies (`0` tokens/turns/retries for deterministic handlers; positive integers and `1–2` compile retries for LLM workers), and `milestone` / `end_of_feature` human-review gates aligned with `review_gate_mode`.
- **Feature `ASSET_MANIFEST.json` schema:** [`schemas/asset-manifest.schema.json`](schemas/asset-manifest.schema.json) — enforces provenance/license metadata, credential-free source URIs, Unity import settings, relative non-YAML/non-`.meta` target paths, and acyclic asset dependencies.
- **Revision-linked `GDD.md` / `TECH_SPEC.md` metadata schema:** [`schemas/spec-metadata.schema.json`](schemas/spec-metadata.schema.json) — validates leading Markdown frontmatter or companion metadata objects bound to an immutable `spec_revision` (forbidding mutable aliases such as `latest` and AI approvers) plus 4-file bundle consistency.

## PostgreSQL Persistence & Migrations (`FCT-P0-04`)

- **Versioned SQL migrations:** [`migrations/0001_initial_factory_schema.sql`](migrations/0001_initial_factory_schema.sql) defines tables, constraints, unique indexes, and append-only/immutability triggers for `projects`, `features`, immutable `spec_revisions`, `spec_approvals` (bound strictly to `spec_revision_id` + `spec_revision` + `snapshot_hash`), `tasks`, `task_dependencies`, `task_runs`, `task_attempts`, `review_actions`, `audit_events`, `tool_usage_records`, and `resource_leases`.
- **Migration runner & repositories:** `packages/core/src/repositories/` uses `pg` (0 LLM dependencies), records applied migration SHA-256 checksums in `schema_migrations` under a PostgreSQL advisory lock, resolves DB credentials strictly through P0-02 `SecretRef`/`RedactedSecret`, and exposes `recordReworkReviewAndCreateAttempt(...)` to atomically persist `review_actions.human_feedback` and create the rework `task_attempts` row carrying `human_feedback` and `source_review_action_id` in one transaction.
- **Optional local PostgreSQL:** [`docker-compose.dev.yml`](docker-compose.dev.yml) runs `postgres:16-alpine` bound to `127.0.0.1` with required environment placeholders (no committed credentials).

## Workflow State Machine & Human Approval Guards (`FCT-P0-05`)

Deterministic 0-LLM transition guards and durable workflow operations live in `packages/core/src/workflow/` (exported from `@game-factory/core`):

- **Primary state graph:** `Created → Ready → Running → Static Check → Human Review → Completed`, plus failure/review branches (`Running`/`Static Check → Failed`, `Failed → Ready | Blocked`, `Human Review → Completed | Ready (new rework attempt) | Blocked`), with no `Created → Failed` edge.
- **Human approval gates:** Spec approval against the exact immutable `(spec_revision_id, spec_revision, snapshot_hash)` is mandatory before `Created → Ready` and `Ready → Running` in both `per_task` and `milestone_only` modes; human review/approval rejects AI/bot actors.
- **Review gate eligibility (`evaluateDependencyReleaseEligibility`, `evaluateFeatureCompletionEligibility`):** Under `per_task`, every task waits for Human Review approval before releasing dependencies; under `milestone_only`, non-milestone tasks become dependency-releasable after Static Check PASS without fabricating approval events, while milestone/end-of-feature tasks and feature completion still require explicit human approval.
- **Atomic Reject / Rework (`WorkflowEngine.rejectTaskForRework`):** Composes locked state/revision/attempt guards with P0-04's `recordReworkReviewAndCreateAttempt` in one PostgreSQL transaction.

## DAG Scheduler & Fenced Resource Leases (`FCT-P0-06`)

Deterministic 0-LLM scheduling and Unity Editor / worktree slot leases live in `packages/core/src/scheduler/` (exported from `@game-factory/core`) with schema extension [`migrations/0002_lease_fencing_and_recovery.sql`](migrations/0002_lease_fencing_and_recovery.sql):

- **DAG scheduling (`DagScheduler`, `evaluateDagSchedule`):** Reuses P0-03 `validateTasksDocument`, P0-04 transactions, and P0-05 `WorkflowEngine` / `evaluateDependencyReleaseEligibility`. Never promotes or claims tasks without human approval of the exact immutable spec revision; enforces `per_task` vs `milestone_only` dependency release with deterministic ordering `(priority ASC, topologicalIndex ASC, taskKey ASC, id ASC)`.
- **MVP `concurrency=1` & fail-safe lease fencing (`ResourceLeaseManager`):** Enforces one holding lease per slot (`slot-1`) via `uq_resource_leases_one_holding_per_resource` covering both `active` and `recovery_blocked` rows, assigns monotonic `fencing_token` values, validates ownership/fencing at execution boundaries (`LeaseFencingGuard`), and blocks expired leases in `recovery_blocked` until `SlotLivenessVerifier` or explicit human operator clearance confirms no stale worker or `Unity.exe` remains alive.

## Fixed Git Worktree Manager & Unity `Library/` Cache (`FCT-P0-07`)

MVP single-slot worktree lifecycle management lives in `packages/core/src/worktrees/` (exported from `@game-factory/core`) with native Windows PowerShell helper [`scripts/worktree-slot.ps1`](scripts/worktree-slot.ps1):

- **Option A feature branch (`FixedWorktreeManager`):** Manages one persistent secondary worktree (`slot-1`) and one `feat/<feature-id>` branch per feature; records `before_task_ref = HEAD` before each task, inherits prior Static-Check-PASS commits sequentially with no per-task branch/merge, and preserves Unity's gitignored `Library/` cache across branch switches and rollbacks.
- **Process, lease & diff safety guards:** Uses `WindowsUnityProcessDetector` / `WindowsWorktreeLivenessVerifier` (implementing P0-06 `SlotLivenessVerifier`) plus P0-06 `LeaseFencingGuard` to refuse `checkout`/`switch`/`reset`/remove/merge whenever the tree is dirty, `Unity.exe` is active (or probe is unreliable), or a lease is active/recovery-blocked.
- **Commit, rollback & feature merge gates:** Exposes `commitVerifiedTaskChanges` (requiring persisted Static Check PASS, excluding `Library/`/secrets while allowing Unity `.meta`/source, and accepting an `FCT-P0-08` `CommitGuardrailHook`), non-destructive `rollbackFailedTaskToBeforeRef` (preserving diff/status to `.recovery-diffs/` before resetting without `-x`), and approval-gated `mergeFeatureBranchIntoBase` (yielding `status: "blocked"` on conflict).

## Scope Allowlists, Diff Guardrails & Commit Policy (`FCT-P0-08`)

Deterministic path canonicalization, Git diff/untracked inspection, localized text patch validation, Unity provenance verification, and guarded commit coordination live in `packages/core/src/guardrails/` (exported from `@game-factory/core`) with policy template [`guardrails.policy.example.yaml`](guardrails.policy.example.yaml):

- **Canonical path & symlink/reparse guards (`compileScopeAllowlist`, `verifyCandidatePathInWorktree`):** Rejects path traversal, absolute/UNC/drive paths, overbroad wildcards (`*`, `**`, `Assets/**`), symlinks/NTFS junctions/reparse points via `lstatSync` + `realpathSync.native` ancestor walking, secrets, and Unity/build/IDE caches (`Library/`, `Temp/`, `Obj/`, `Logs/`, `UserSettings/`, `Build/`, `Builds/`, `node_modules/`, `.git/`).
- **Verifiable Unity provenance (`TrustedUnityProvenanceAuthority`, ADR-08):** Unconditionally blocks direct text/YAML edits to `.unity`, `.prefab`, and `.meta` files; accepts Unity-generated serialized outputs only when backed by a Control-Plane HMAC-SHA256 signed `TrustedUnityOperationReceipt` (`unityExitCode === 0`) whose recorded SHA-256 matches the live bytes on disk.
- **Localized text/C# patch validation & guarded commits (`validateTextPatch`, `ScopeDiffGuardrails`, `GuardrailCommitHook`, `GuardedCommitPolicy`):** Rejects diff header spoofing, binary/secret patch content, and unnecessary full-file rewrites on existing C#/text files (ADR-10); inspects NUL-delimited Git status/diff including untracked files and pre-staged index isolation (`-z`, `--no-renames`); persists rejection/pass evidence to `audit_events`; and coordinates verified runtime commits with `FixedWorktreeManager` only after persisted Static Check PASS.

## Context Indexing & Stateless Task Packets (`FCT-P0-09`)

Scoped file/signature indexing and stateless task packet construction live in `packages/core/src/context/`:

- **Scoped indexing & hash invalidation (`ScopedContextIndexer`, `extractInterfaceSignatures`):** Reads only files allowed by `task.scope`, computes SHA-256 content hashes and C#/`.asmdef` signatures, and invalidates cached indexes automatically on any file hash, policy version, Unity version, or spec revision change.
- **Stateless task packets & rework isolation (`StatelessTaskPacketBuilder`):** Verifies immutable spec approval before building, specifies `sessionMode: "fresh_stateless_session"`, attaches stable prompt-prefix metadata (`buildStablePromptPrefixMetadata`), blocks secret leakage, and for rework attempts loads **only** the single latest linked `human_feedback` via `source_review_action_id` (blocking on missing or mismatched linkage).

## LLM Budgets, Bounded Retries & Diagnostic Slicing (`FCT-P0-10`)

Hard budget policy accounting, bounded 1–2 compile retries, and byte-capped error slicing live in `packages/core/src/budget/`, `packages/core/src/diagnostics/`, and forward migration [`migrations/0003_nullable_usage_metrics.sql`](migrations/0003_nullable_usage_metrics.sql):

- **Budgets & unknown provider metrics (`evaluatePreCallBudget`, `BudgetRetryCoordinator`):** Enforces positive `max_tokens`/`max_turns` for LLM handlers and 0 LLM turns for deterministic handlers, preserves known vs `unknown` (`NULL`) provider token metrics, documents post-call provider usage nuance, and delegates retry/block transitions strictly through `WorkflowEngine.resolveFailedTask`.
- **Bounded diagnostic slicing (`extractBoundedDiagnostics`):** Extracts structured C#/MSBuild/Unity error diagnostics and narrow stack traces capped by UTF-8 bytes and redacted for secrets, never forwarding full `Editor.log` or raw stdout/stderr to LLM workers.

## Static Check Runner Contract (`FCT-P0-12`)

Zero-LLM static check orchestration lives in `packages/core/src/static-checks/`:

- **Ordered deterministic stages (`StaticCheckRunner`, `analyzeUnityCsprojCoverage`, `UnityBatchmodeCliHook`):** Executes `scope_diff_guardrails` → `roslyn_precheck` → decisive `unity_batchmode_compile`. Detects Unity-generated `.csproj` explicit `<Compile Include="..." />` omissions and missing Unity references/asmdefs so Roslyn marks `PARTIAL` or `NOT_APPLICABLE` (never a false full `PASS`), and reports `BLOCKED`/`NOT_VERIFIED` if authoritative Unity compilation is unavailable.

## Zero-LLM Control Plane CLI & `factory doctor` (`FCT-P0-11`)

Operational CLI commands live in `apps/cli/` and are documented in [`docs/cli-usage.md`](docs/cli-usage.md):

- **Commands:** `factory help`, `version`, `boundaries`, `doctor`, `db migrate`, `project init`, `tasks import`, `tasks list`, `status`, `spec approve`, `run deterministic`, and minimal `review --decision approve|rework|block`.
- **Truthful target diagnostics (`factory doctor`):** Invokes real `Unity.exe -batchmode -quit -projectPath <path> -logFile <temp-log>` and performs a real JSON-RPC 2.0 Antigravity MCP `initialize` handshake (plus PostgreSQL, Git, dotnet, and Android checks), surfacing missing dependencies as `BLOCKED` or `NOT_VERIFIED`.

## Line-Ending Policy (`.gitattributes`)

Because Git for Windows commonly defaults to `core.autocrlf=true`, [`.gitattributes`](.gitattributes) defines explicit line-ending rules compatible with both Windows PowerShell and `Unity.exe`:

- **LF (`text eol=lf`):** TypeScript/JavaScript, JSON, YAML, Markdown, SQL, shell scripts, C# (`.cs`, `.asmdef`, shaders, UI Toolkit), and Unity YAML serialized files (`.unity`, `.prefab`, `.meta`, `.asset`, `.mat`, `.anim`, `.controller`, etc.) so `Unity.exe` does not produce false CRLF/LF diffs on Windows.
- **CRLF (`text eol=crlf`):** Windows scripts (`.ps1`, `.cmd`, `.bat`) for compatibility with Windows PowerShell 5.1 and `cmd.exe`.
- **Binary (`binary`):** Textures/images, audio, video, 3D models, fonts, native libraries, archives, signing keystores, and mobile packages (`.apk`, `.aab`, `.ipa`, `.unitypackage`).
