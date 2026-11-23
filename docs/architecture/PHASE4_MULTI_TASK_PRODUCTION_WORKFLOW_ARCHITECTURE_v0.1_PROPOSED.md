# Phase 4 — Multi-Task Production Workflow Architecture (v0.1)

> **Task ID:** `P4-DESIGN-001`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Date (UTC):** `2026-11-23`  
> **Scope:** Phase 4 Architecture Design Only (Zero runtime/schema changes authorized by this document)  
> **Authoritative Parent Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Approved Completion Contract:** [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md) (`APPROVED — Human System Owner`, Model A + F03 Option 1)  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md)

---

## 1. Executive Summary

Phase 3 proved that the Mobile Game Agent Factory can execute individual tasks end-to-end against real PostgreSQL, Git worktrees, Antigravity MCP, Unity `6000.3.28f1`, and Android Development APK pipelines. The current-state source audit ([PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md)) established that **most foundational primitives already exist** in `@game-factory/core`, `@game-factory/worker`, `@game-factory/integration-unity`, and `@game-factory/integration-assets`, and **must be reused rather than rewritten**.

However, coordinating a complete multi-task game feature within a single immutable specification revision exposes five concrete architectural gaps in the current codebase:

1. **Intra-feature Git branch serialization:** Option A uses one branch `feat/<feature-id>` per feature, but `DagScheduler` never acquires a `feature_branch` lease, allowing a 2-slot project to collide on `git switch`.
2. **Broken compile-retry worktree hygiene & unwired recovery primitives:** `rollbackFailedTaskToBeforeRef()`, `reconcileCommittedTaskSha()`, `mergeFeatureBranchIntoBase()`, `recoverBlockedLeaseWithVerifier()`, and `clearBlockedLeaseByOperator()` all have **0 production callers**. Dirty files from a failed attempt currently block subsequent `compile_retry` attempts (`WT_DIRTY_WORKING_TREE`), and unhandled port errors in `RuleBasedTaskDispatcher` leave orphaned `Running` tasks.
3. **Blind downstream context & global CLI coupling:** `StatelessTaskPacketBuilder` indexes only the current task's writable `scope`, starving downstream tasks of read-only upstream C# interface signatures and output manifests; meanwhile asset subsets, scene build jobs, and Android build modes rely on global CLI flags rather than per-task contract fields.
4. **Multi-task rework & F05 concurrency hazards:** Upstream rework under `milestone_only` does not invalidate downstream tasks that already ran on the rejected commit; `markTaskReady` and `scheduleNextTask` check DAG dependencies outside their write transactions; and `checkFeatureCompletionEligibility()` executes 4 unlocked autocommit queries (F05).
5. **Single-step CLI dispatch:** `factory run` executes one task per invocation without a bounded, deterministic feature orchestration loop.

This architecture proposes **incremental, backward-compatible extensions** to evolve the Factory into a safe, deterministic, auditable **Multi-Task Production Workflow** with **0 Control Plane LLM tokens**, preserving Unity-first, Model A computed completion, F03 fail-closed active revisions, and all human approval boundaries.

---

## 2. Architecture Goals and Non-Goals

### Goals
- Transform one human-approved immutable specification revision (`GDD.md`, `TECH_SPEC.md`, `ASSET_MANIFEST.json`, `TASKS.json`) into a deterministic, dependency-ordered multi-task production run spanning asset import, C# gameplay/UI code, Unity Editor scene assembly, and Android build verification.
- Guarantee **zero LLM tokens** for all Control Plane orchestration, DAG resolution, routing, context filtering, recovery, and completion evaluation (`ADR-01`).
- Eliminate unsafe intra-feature concurrent writes while preserving safe cross-feature and cross-project 2-slot parallelism (`ADR-07`).
- Provide read-only upstream context handoff (signatures, commit lineage, output manifests) without expanding a worker's writable path allowlist.
- Close F05 concurrency/TOCTOU gaps at every state-changing mutation boundary and provide deterministic crash recovery and idempotency.
- Preserve 100% compatibility with Approved Architecture v1.0 (`ADR-01`..`ADR-12`) and ADR P3H-001 v1.1 (Model A + F03).

### Explicit Non-Goals
- **No autonomous LLM orchestrator** or LLM task reclassification (`ADR-01`, `ADR-06`).
- **No automated gameplay QA, test runners, or automated screenshots/videos** (`ADR-04`, `ADR-12`).
- **No persisted feature finalization** (`feature_finalizations`, `completed_at`, `factory feature finalize`, or writing `features.status = 'completed'`) (`ADR P3H-001 v1.1`).
- **No direct `.unity`/`.prefab`/`.meta` YAML editing** (`ADR-08`, `ADR-10`).
- **No multi-engine runtime implementation** (`ADR-02`).
- **No weakening of release signing or store publishing gates** (`ADR-11`, `migrations/0005`–`0008`).
- **No Phase 4 runtime code or database migrations** during `P4-DESIGN-001`.

---

## 3. Existing Architectural Constraints

Phase 4 inherits and enforces:
- **Approved Architecture v1.0 (`ADR-01`..`ADR-12`)**: Three-stage production plane, 0-LLM Control Plane, conditional 1-worker routing, stateless per-attempt worker sessions, 1–2 fixed worktrees with persistent `Library/` caches, Roslyn precheck before authoritative Unity `-batchmode`, bounded 1–2 compile retries, mandatory human spec/review/release gates.
- **ADR P3H-001 v1.1 (Approved 2026-11-23)**: Model A Computed Feature Completion (`WorkflowEngine.checkFeatureCompletionEligibility()`), strict F03 fail-closed active immutable revision (`feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === specRevisionId`), explicit acknowledgment of F04 (no persisted feature completion timestamp) and F05 (mutation boundaries must enforce independent concurrency/locking safeguards).
- **Existing Schema & Migrations (`migrations/0001`–`0008`)**: Previously applied migrations are immutable. Any future Phase 4 schema addition (if approved via Decision Register) must be strictly additive (`0009_*.sql`) and never mutate historical tables or immutability triggers.

---

## 4. High-Level Component Architecture

```mermaid
flowchart TB
  subgraph CLI["CLI & Operator Interface (apps/cli — 0 LLM)"]
    CMD_RUN["factory run feature (NEW P4)<br/>Bounded multi-task loop"]
    CMD_REV["factory review (EXTENDED P4)<br/>Idempotent replay + rework invalidation"]
    CMD_REC["factory recover / lease / worktree / merge (NEW P4)<br/>Operator recovery & Option A merge"]
    CMD_STAT["factory status / tasks / builds / costs (REUSED)"]
  end

  subgraph CP["Deterministic Control Plane (packages/core — 0 LLM)"]
    RUNNER["FeatureWorkflowRunner (NEW P4)<br/>Bounded multi-task cycle + stop policy"]
    SCHED["DagScheduler (EXTENDED P4)<br/>Tx dep check + feature_branch lease"]
    ROUTER["RuleBasedTaskDispatcher & Router (EXTENDED P4)<br/>Provider preflight + crash-safe catch"]
    WF["WorkflowEngine & SpecGovernance (EXTENDED P4)<br/>REPEATABLE READ snapshots + downstream invalidation"]
    REC["WorkflowRecoveryService (NEW P4)<br/>Orphan reconcile + commit SHA reconcile"]
    CTX["StatelessTaskPacketBuilder (EXTENDED P4)<br/>Writable scope + read-only upstreamContext"]
    WT["FixedWorktreeManager & Guardrails (EXTENDED P4)<br/>Auto-rollback on retry + ancestry check + P3I-003"]
    COMP["Computed Feature Completion (REUSED Model A + F03)<br/>Snapshot-consistent read + mutation boundary recheck"]
  end

  subgraph WORKERS["Stateless Production Workers & Integrations"]
    ASSET["ZeroLlmAssetPipeline (EXTENDED P4)<br/>Per-task asset_ids + output manifest"]
    AGY["AntigravitySmallLocalExecutor (REUSED)<br/>small_local direct MCP"]
    CDX["CodexCoreComplexExecutor (REUSED)<br/>core_complex end-to-end"]
    UNITY["UnityCliAdapter & AndroidBuildPipeline (EXTENDED P4)<br/>Per-task scene_job + build_profile + P3H-002"]
  end

  subgraph DATA["Persistence & Isolation"]
    PG[("PostgreSQL (migrations 0001..0008)<br/>Tasks · Deps · Attempts · Reviews · Leases · Artifacts")]
    GIT[("Git Fixed Worktrees (slot-1..slot-2)<br/>Option A feat/<feature-id> · Persistent Library/")]
    STORE[("Content-Addressed Artifact Store")]
  end

  CMD_RUN --> RUNNER --> ROUTER
  CMD_REV --> WF
  CMD_REC --> REC
  CMD_STAT --> COMP

  RUNNER --> SCHED
  SCHED --> WF
  SCHED --> PG
  ROUTER --> ASSET
  ROUTER --> AGY
  ROUTER --> CDX
  ROUTER --> UNITY
  ROUTER --> WT
  CTX --> AGY
  CTX --> CDX
  REC --> WF
  REC --> WT
  WT --> GIT
  UNITY --> STORE
  WF --> PG
  COMP --> PG
```

---

## 5. Multi-Task DAG Contract (`P4-D01`)

Phase 4 extends the existing `schemas/tasks.schema.json` (`1.0`) and `packages/contracts/src/validators/{tasks,dag}.ts` without breaking existing single-task or v1.0 bundles.

### 5.1. Graph Invariants (Reused + Extended)
1. **Stable Task Identifiers:** Pattern `^[A-Z][A-Z0-9_-]{1,63}$` (`tasks.ts:30`). Unique within a `spec_revision_id` (`uq_tasks_revision_task_key` in `migrations/0001:152`).
2. **Dependency Declarations & Validation:** `depends_on: string[]` validated by `validateDependencyGraph()` (`dag.ts:19-154`): rejects duplicate task IDs (`CTR_DUPLICATE_TASK_ID`), self-edges (`CTR_SELF_DEPENDENCY`), duplicate dependency entries (`CTR_DUPLICATE_DEPENDENCY`), missing targets (`CTR_MISSING_DEPENDENCY`), and cycles via 3-color DFS (`CTR_DAG_CYCLE`).
3. **Deterministic Topological Ordering:** Total deterministic order computed by `evaluateDagSchedule()` (`dag-evaluator.ts:19-108`) using `(priority ASC, topologicalIndex ASC, taskKey ASC, id ASC)`. All tie-breakers use lexicographical code-unit comparison (`compareCodeUnits`), independent of locale or DB row order.
4. **Cross-Task Scope & Context Declarations (Phase 4 Addition):**
   - `scope`: Writable path allowlist (existing mandatory field; never widened by dependencies).
   - `context_from` *(optional `string[]`)*: Subset of `depends_on` (or transitive ancestors in the same `TASKS.json`) whose committed outputs and C# interface signatures are injected **read-only** into the downstream `StatelessTaskPacket`. Validated to ensure every referenced task ID exists as an ancestor in the DAG (prevents implicit undeclared dependencies).
   - `read_only_scope` *(optional `string[]`)*: Optional bounded repository-relative paths (e.g., shared core interfaces `Assets/Scripts/Core/Interfaces/**`) indexed **read-only** for signatures/slices while strictly rejected if modified by `ScopeDiffGuardrails`.
   - `outputs` *(existing optional `string[]`)*: Declared expected output artifacts/paths (used for post-execution verification hints and downstream manifest handoff).

### 5.2. Task Readiness & Dependency Completion Conditions
A task `T` in state `Created` (or a reworked/retried task in `Ready`) is **eligible to execute** if and only if **all** of the following hold atomically inside the scheduling/claiming transaction:
1. **Exact Active Approved Spec Revision (F03):** `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === T.specRevisionId`, matching `(specRevision, snapshotHash)` with an immutable `spec_approvals.decision = 'approved'` row and no `rejected` row.
2. **Every Direct Upstream Dependency `U ∈ depends_on(T)` is Releasable:**
   - Under `review_gate_mode === "per_task"`: `U.currentState === "Completed"` **and** `U` has an explicit `review_actions.decision = 'approve'` row for `U`'s latest attempt.
   - Under `review_gate_mode === "milestone_only"`:
     - If `U.isMilestone || U.isEndOfFeature`: `U.currentState === "Completed"` with explicit human approval.
     - Otherwise (non-milestone `U`): `U.currentState === "Completed"` **OR** (`U.currentState === "Human Review"` AND `U.staticCheckStatus === "pass"` AND `U` has a committed SHA if `U` modified source/assets).
3. **No Upstream Staleness:** No ancestor of `T` is currently in `Ready`, `Running`, `Static Check`, `Failed`, or `Blocked` due to rework/retry (prevents launching a downstream task while an upstream dependency is actively being reworked).
4. **Source Lineage Availability:** Every upstream `U` that produced a commit (`U.latestCommitSha !== null`) is an ancestor of `feat/<feature-id>` `HEAD` (verified during worktree preparation before starting execution).

### 5.3. Failed, Blocked, and Superseded Dependencies
- **Failed / Blocked Upstream Dependency:** If any `U ∈ depends_on(T)` is in `Failed` or `Blocked`, `U` is **not** releasable (`dependencyReleasable = false`). `T` remains in `Created` (never transitions `Created -> Failed`, preserving Approved Architecture §7) and `evaluateDagSchedule()` classifies `T` with an explicit `blockedByUpstreamTaskKeys` diagnostic (`upstream_failed` or `upstream_blocked`) so the scheduler halts cleanly instead of spinning.
- **Revision Supersession:** Approving a newer immutable spec revision via `SpecRevisionGovernanceService.approveSpecRevision()` (`spec-governance.ts:1264-1386`) blocks if any prior-revision task is `Running`/`Static Check` or holds a lease, invalidates non-terminal prior tasks (`Ready`/`Failed`/`Human Review` → `Blocked`), preserves `Completed` tasks, and activates the new revision's DAG.

### 5.4. Illustrative Multi-Task Feature DAG (Architectural Example)

```mermaid
flowchart LR
  T01["T01 · Gameplay Rules<br/>code_scene · core_complex · codex<br/>scope: Assets/Scripts/Stalls/**"]
  T02["T02 · Visual Assets<br/>asset · deterministic · asset_script<br/>scope: Assets/Art/Stalls/**<br/>asset_ids: [ART_STALL_SPRITE, ART_STALL_ICON]"]
  T03["T03 · Stall UI Screen<br/>code_scene · small_local · antigravity<br/>scope: Assets/Scripts/UI/MarketStallView.cs<br/>context_from: [T01]"]
  T04["T04 · Scene Assembly<br/>code_scene · core_complex · codex<br/>scope: Assets/Editor/Builders/MarketStallSceneBuilder.cs<br/>context_from: [T01, T02, T03]<br/>milestone: true"]
  T05["T05 · Android Dev APK<br/>build · deterministic · ci_build<br/>scenes: [Assets/Scenes/MarketStall.unity]<br/>build_profile: android/apk/development<br/>end_of_feature: true"]

  T01 --> T03
  T01 --> T04
  T02 --> T04
  T03 --> T04
  T04 --> T05
```

> **Parallelism Note:** Although `T01` and `T02` have no DAG edge between them, under Option A (`feat/<feature-id>` single feature branch, see Section 8), **they do not mutate the same feature branch concurrently**. The scheduler orders them deterministically (`priority ASC`, then `T01` vs `T02`) and executes them sequentially on `feat/<feature-id>`, while `slot-2` (if enabled) may concurrently process a *different* feature or project.

---

## 6. Deterministic Scheduling (`P4-D02`)

Phase 4 preserves `DagScheduler` (`packages/core/src/scheduler/scheduler.ts`) and adds a bounded deterministic feature runner (`FeatureWorkflowRunner`) on top of `RuleBasedTaskDispatcher`.

### 6.1. Ready-Task Discovery & Deterministic Ordering
1. **Expiry Sweep First:** Every scheduling cycle calls `ResourceLeaseManager.sweepExpiredLeases(projectId, actor)` (`leases.ts:618`), transitioning expired active leases to `recovery_blocked` (fail-safe; never silently freeing a slot).
2. **In-Transaction Promotion:** `promoteEligibleTasks()` validates `specApproved` and promotes eligible `Created -> Ready` tasks in deterministic `(priority ASC, topoIndex ASC, taskKey ASC, id ASC)` order. Inside `WorkflowEngine.markTaskReady()`, Phase 4 adds an explicit SQL verification of `task_dependencies` (`FOR SHARE` on upstream tasks) so promotion can never violate DAG order even under concurrent callers.
3. **Atomic Claim Transaction:** `DagScheduler.scheduleNextTask()` acquires locks in canonical order (Section 10.2), re-verifies:
   - Global concurrency ceiling (`pg_advisory_xact_lock(global)`).
   - Project slot availability (`slot-1` / `slot-2`).
   - **Exclusive `feature_branch` lease** for `(projectId, featureRecordId)` (`resource_type = 'feature_branch'`, `resource_key = '<projectId>:<featureRecordId>'`) so at most one task mutates `feat/<feature-id>` at any moment.
   - Exact active approved spec revision (`assertSpecRevisionApproved`).
   - Upstream DAG dependency satisfaction (`FOR SHARE` on direct upstream rows in `tasks`).
   - Candidate task `Ready` state + latest `Ready` attempt.
   - Then atomically inserts both the slot lease (`unity_editor` / `worktree_slot`) and the `feature_branch` lease with monotonic fencing tokens.

### 6.2. Bounded Multi-Task Feature Orchestration Loop (`FeatureWorkflowRunner`)
To coordinate a full multi-task feature without manual single-task repetition while respecting every human gate:
- Exposed via `factory run feature --project <key> --feature <id> --revision <rev> --hash <sha> --actor <actor> --commit [--max-steps N] [--stop-on-review]`.
- Deterministic 0-LLM loop (max steps bounded by `--max-steps`, default `10`, hard ceiling `50`):
  1. Run pre-cycle crash reconciliation check (Section 11) — refuse to proceed if `recovery_blocked` leases or orphaned `Running` tasks exist (unless `--auto-reconcile-committed` safely reconciles a verified Git HEAD trailer).
  2. Call `RuleBasedTaskDispatcher.dispatchNextTask()`.
  3. Inspect outcome:
     - `dispatched` + `HUMAN_REVIEW_PENDING`:
       - Under `per_task` (or `--stop-on-review`): **STOP** if no other independent `Ready` tasks exist (or immediately on milestone/end-of-feature), returning `STOPPED_AWAITING_HUMAN_REVIEW`.
       - Under `milestone_only` for a non-milestone task: continue loop to the next unlocked task (up to `--max-steps`).
     - `dispatched` + `RETRY_SCHEDULED`: perform verified worktree rollback to `before_task_ref` (Section 8.4), then continue loop to execute the bounded `compile_retry` attempt (bounded by `compile_retries ∈ {1, 2}`).
     - `dispatched` + `BLOCKED` / `FAILED`, or `blocked_for_recovery`, or `provider_unavailable`, or `slots_busy`: **STOP immediately** and report exact structured blocker diagnostics.
     - `idle`: evaluate `checkFeatureCompletionEligibility()` inside a read-only snapshot transaction and return `FEATURE_ELIGIBLE_FOR_COMPLETION` or `IDLE_WAITING_ON_GATES`.
- **Fairness & Backpressure (Multi-Feature / Multi-Project):** When scheduling across multiple projects (`MultiProjectCoordinator`), `evaluateResourceAwareSchedulePlan()` (`packages/core/src/cost/resource-scheduler.ts:48`) is wired as the deterministic cross-project candidate selector, enforcing:
  - Per-project `maxConcurrency` and global `globalMaxConcurrency` (`FCR-004`).
  - Anti-starvation round-robin tie-breaker `(priority ASC, lastDispatchedAt ASC NULLS FIRST, projectId ASC, taskKey ASC)` across projects so one large feature does not starve other projects when `globalMaxConcurrency >= 2`.
  - Backpressure: when `availableLeaseSlots === 0` or a provider preflight circuit is open (`provider_unavailable`), the scheduler returns `slots_busy` / `provider_unavailable` without creating wasted attempts or mutating task state to `Blocked`.

---

## 7. Worker Routing (`P4-D02`)

Phase 4 preserves the exact 0-LLM deterministic 1:1 routing table in `packages/core/src/dispatcher/router.ts:22-64` and `packages/worker/src/prompts/model-tiering.ts:23-111`:

| Task Classification `(kind, complexity, handler)` | Routing Rule ID | Target Execution Port | LLM Tokens | Capability & Preflight Requirements |
|---|---|---|---|---|
| `("asset", "deterministic", "asset_script")` | `ROUTE_ASSET_SCRIPT` | `ZeroLlmAssetPipeline` | **0** | Valid `ASSET_MANIFEST.json`, resolved `asset_ids` (if set), valid worktree + Unity executable |
| `("build", "deterministic", "ci_build")` | `ROUTE_CI_BUILD` | `createCiBuildDispatchPort` | **0** | Clean worktree, verified upstream commit ancestry, explicit `scenes` (if set) exist, Android SDK/NDK/JDK + Unity module available |
| `("code_scene", "small_local", "antigravity")` | `ROUTE_SMALL_LOCAL_ANTIGRAVITY` | `AntigravitySmallLocalExecutor` | Bounded (`max_turns` binding; `max_tokens` advisory per `P3H-004`) | Concrete target file(s) ≤ 50 KiB, `edit_kind ∈ {text, logic}`, `toolAllowlists.antigravity` verified (P3I-005), **pre-claim MCP bridge handshake healthy** |
| `("code_scene", "core_complex", "codex")` | `ROUTE_CORE_COMPLEX_CODEX` | `CodexCoreComplexExecutor` | Bounded (`max_tokens`, `max_turns`) | Configured model & API key secret resolvable, `toolAllowlists.codex` verified (P3I-005), valid `scene_job_path` (if declared) |
| Any other combination / unknown handler / invalid budget | `ROUTE_*_BLOCKED` | None (fail-closed `Blocked`) | **0** | Blocked before worker invocation; **never** falls back to Codex or chains two LLMs |

### Pre-Claim Provider Availability Check (Phase 4 Addition)
Currently, if the Antigravity MCP bridge is down or Codex credentials are missing, the task is claimed, transitioned `Ready -> Running -> Failed -> Blocked`, consuming operator recovery effort for a transient infrastructure outage. Phase 4 adds a **zero-LLM pre-claim capability & liveness check** (with short TTL cache per runner cycle, e.g., 30s):
- For `antigravity`: invokes `AntigravitySmallLocalExecutor.inspectCapabilities()` (`antigravity/executor.ts:90`). If bridge unreachable, returns `status: "provider_unavailable"` **before claiming the task or acquiring a lease** (task stays `Ready`).
- For `codex`: verifies configured model and secret resolvability (`resolveConfiguredSecret`) without making a billable LLM call.
- For `ci_build` / `asset_script`: verifies Unity executable exists and configured build target module is present.
- **Fail-Closed Preservation:** Misconfigured task contracts (invalid handler, empty scope, missing budget, denied tool) still fail closed cleanly and never silently reroute to another provider.

### Deterministic Routing Examples
- **Example 1 (`T02` Visual Assets):** `kind="asset"`, `complexity="deterministic"`, `handler="asset_script"`, `max_tokens=0`, `max_turns=0`, `compile_retries=0` → `ROUTE_ASSET_SCRIPT` → `ZeroLlmAssetPipeline` (`0 LLM tokens`).
- **Example 2 (`T03` UI Copy/Label Tweaks):** `kind="code_scene"`, `complexity="small_local"`, `handler="antigravity"`, `edit_kind="logic"`, `scope=["Assets/Scripts/UI/MarketStallView.cs"]`, `max_tokens=16000`, `max_turns=2`, `compile_retries=1` → `ROUTE_SMALL_LOCAL_ANTIGRAVITY` → `AntigravitySmallLocalExecutor` directly (zero Codex pre-planning).
- **Example 3 (`T01` Core Gameplay System):** `kind="code_scene"`, `complexity="core_complex"`, `handler="codex"`, `scope=["Assets/Scripts/Stalls/**"]`, `max_tokens=64000`, `max_turns=8`, `compile_retries=2` → `ROUTE_CORE_COMPLEX_CODEX` → `CodexCoreComplexExecutor` end-to-end (zero Antigravity chaining).
- **Example 4 (`T05` Android Dev APK):** `kind="build"`, `complexity="deterministic"`, `handler="ci_build"`, `scenes=["Assets/Scenes/MarketStall.unity"]`, `max_tokens=0`, `max_turns=0`, `compile_retries=0` → `ROUTE_CI_BUILD` → `AndroidBuildPipeline` (`0 LLM tokens`).

---

## 8. Worktree and Source Integration (`P4-D03`)

### 8.1. Explicit Architectural Decision on Concurrent Code Writes
> **Decision:** **Multiple code-writing or asset-writing workers SHALL NOT operate concurrently on the same game feature.**

**Source-Backed Rationale:**
1. Approved Backlog Working Default (Option A) and `FixedWorktreeManager` (`packages/core/src/worktrees/manager.ts:730-752`) bind one feature to one Git branch `feat/<feature-id>`. Git itself forbids checking out the same branch in two worktrees (`slot-1` and `slot-2`) simultaneously.
2. Unity projects share global generated assets (`ProjectSettings/`, `.csproj`, `.asmdef` compilation units, `AssetDatabase` GUID references). Concurrent isolated per-task branches would introduce merge conflicts on `.meta`/`.unity`/`.csproj` files and defeat incremental `Library/` cache reuse (`ADR-07`).
3. Therefore, Phase 4 enforces **deterministic intra-feature serialization** via an exclusive PostgreSQL `feature_branch` lease (`resource_type = 'feature_branch'`, `resource_key = '<projectId>:<featureRecordId>'`), acquired atomically alongside the slot lease in `DagScheduler.scheduleNextTask()`.
4. **Safe 2-Slot Parallelism:** When `maxConcurrency = 2` (`slot-1` and `slot-2`), the second slot executes tasks belonging to a **different feature** (different `feat/<other-feature-id>` branch) or a **different project** (`MultiProjectCoordinator`), each with its own isolated worktree and `Library/` cache.

### 8.2. Inter-Task Source Handoff & Commit Lineage
1. **Sequential Linear History on `feat/<feature-id>`:**
   - Task `T01` starts at `before_task_ref = C0` (`main`), passes Static Check, and commits `C1` (with trailers `Task-Id`, `Task-Key`, `Attempt-Id`, `Spec-Revision`, `Fencing-Token`).
   - Task `T02` starts at `before_task_ref = C1`, imports assets via Unity CLI (generating `.meta` files), passes Static Check, and commits `C2`.
   - Task `T03` (depends on `T01`) starts at `before_task_ref = C2`.
2. **Mandatory Ancestry Verification (Phase 4 Addition):** Before `prepareTaskOnFeatureBranch()` records `before_task_ref = HEAD`, `FixedWorktreeManager` verifies via `git merge-base --is-ancestor <upstreamCommitSha> HEAD` that every direct upstream dependency `U ∈ depends_on(T)` with `U.latestCommitSha !== null` is a Git ancestor of current `HEAD`. If not (e.g., manual force-reset, wrong branch, stale commit), preparation fails closed with `WT_STALE_DEPENDENCY_LINEAGE` before starting any worker.
3. **Read-Only Upstream Context Injection:** `StatelessTaskPacketBuilder` builds:
   - Writable `index` restricted strictly to `T.scope` (reused verbatim from `ScopedContextIndexer`).
   - Read-only `upstreamContext` containing: (a) each upstream task's `taskKey`, `latestCommitSha`, and `outputs`; (b) extracted C# interface signatures (never full bodies unless bounded slices are explicitly requested) from `context_from` upstream scopes and `read_only_scope`; (c) relevant bounded `TECH_SPEC.md` excerpt (capped by byte budget).
   - `ScopeDiffGuardrails` continues to enforce that **only** `T.scope` paths may be modified; any edit to `read_only_scope` or upstream scopes fails closed (`GRD_OUT_OF_SCOPE`).

### 8.3. Patch Application, Dirty Worktrees, and Merge Conflicts
- **Patch Application:** Antigravity uses bounded `apply_patch` on allowlisted C#/text files; Codex writes inside `workspace-write` sandbox confined to the worktree; Unity scenes/prefabs/`.meta` are written strictly by `UnityCliAdapter` with `TrustedUnityProvenanceAuthority` receipts (`ADR-08`).
- **Dirty Worktree Handling:** `prepareTaskOnFeatureBranch()` always refuses a dirty worktree (`WT_DIRTY_WORKING_TREE`, `manager.ts:728`). Dirty state is never silently discarded without first preserving recovery diffs and verifying zero active Unity processes and zero holding leases.
- **Windows Transient Locks (`P3I-003`):** `ChildProcessGitRunner` wraps retry-safe Git read/status/checkout operations with bounded retry (e.g., 3 retries, 200ms/500ms/1000ms backoff) exclusively for transient Windows `EBUSY`/`EPERM`/`index.lock` errors while failing closed immediately on genuine Git conflicts or non-zero semantic errors.
- **Feature Merge into Base Branch:** Performed **only** via explicit human-invoked `factory feature merge` (wrapping `FixedWorktreeManager.mergeFeatureBranchIntoBase()`), which re-verifies Model A `eligibleForCompletion === true` inside a locking check, ensures zero holding leases and clean trees on both worktree and primary repo, executes `git merge --no-ff`, and on conflict runs `git merge --abort` and records `worktree.merge_conflict_blocked` for manual resolution.

### 8.4. Rollback Boundaries & Partial Integration Recovery
1. **Compile-Retry Rollback (Fixes P4-RISK-01):** When a worker attempt fails (`Running -> Failed` or `Static Check -> Failed`) and `BudgetRetryCoordinator` schedules `Failed -> Ready` (`compile_retry`), the worker **must**:
   - Ensure no Unity process is active in the slot (`#assertNoActiveUnity`).
   - Release the failed attempt's slot lease cleanly.
   - Invoke `FixedWorktreeManager.rollbackFailedTaskToBeforeRef()` (`confirmNoUserChanges: true`, isolated worktree only), which preserves the full `.patch` and `.json` manifest in `.recovery-diffs/`, restores tracked files to exact `before_task_ref`, removes untracked non-ignored files (`git clean -fd -e Library/ -e **/Library/`), and preserves Unity `Library/`.
   - If rollback fails (e.g., Unity still running or ownership uncertain), escalate the task to `Blocked` (`WKR_ROLLBACK_FAILED`) instead of leaving a dirty worktree for Attempt #2.
2. **Partial Commit Persistence Recovery:** If Git commit succeeds on `feat/<feature-id>` but PostgreSQL fails (`WT_COMMIT_PERSISTENCE_FAILED`, `manager.ts:1118`), the task remains in `Static Check` (never prematurely entering `Human Review`). `WorkflowRecoveryService` (and `factory recover`) detects the matching commit trailers at `HEAD` and invokes `FixedWorktreeManager.reconcileCommittedTaskSha()` idempotently, followed by `completeStaticCheckPass()`, without creating a duplicate commit.

---

## 9. Human Review and Rework (`P4-D04`)

### 9.1. Lifecycle & Distinction of Four Re-Execution Cases

Phase 4 preserves `ALLOWED_TASK_TRANSITIONS` (`packages/core/src/workflow/types.ts:25-34`) and strictly distinguishes four operations that are often conflated:

| Case | Trigger | Task State Transition | Attempt Identity | Git Branch Impact | Downstream Impact |
|---|---|---|---|---|---|
| **1. Same-Attempt Recovery (Never Re-Execute LLM)** | Process crash after Git commit or lost DB ack | `Static Check -> Human Review` (via reconcile) OR `Running/Static Check -> Failed -> Blocked` | Same `attempt_id` | Zero new commits; reconciles existing HEAD trailer if present | None |
| **2. Automatic Compile Retry** | Compile / Static Check `FAIL` within `compile_retries ∈ {1, 2}` and budget | `Failed -> Ready` | New `task_attempts` row (`attempt_kind = 'compile_retry'`, same `task_run_id`), carries bounded `error_slice` | Worktree rolled back to `before_task_ref` prior to retry; no broken code ever committed | None (downstream never unlocked) |
| **3. Human Review Reject / Rework** | Human rejects task in `Human Review` with mandatory `--note` | `Human Review -> Ready` | New `task_attempts` row (`attempt_kind = 'rework'`), carries latest `human_feedback` + `source_review_action_id`; starts new budget cycle | **Forward-rework commit** on `feat/<feature-id>` (or optional tip `git revert` if policy enabled; see `P4-DEC-002`) | Under `per_task`: none (downstream never ran). Under `milestone_only`: **must invalidate stale downstream tasks** (Section 9.3). |
| **4. Reworking an Already-`Completed` Task** | Human discovers defect after task was already `approve`d (`Completed`) | **Forbidden in place** (`ALLOWED_TASK_TRANSITIONS.Completed = []`) | N/A on old revision | Preserve approved commit in history | **Must create a new immutable `spec_revision`** (which preserves completed tasks or re-scopes modified tasks explicitly) |

> **Governance Guarantee:** No AI/system actor may approve, reject, or block any task (`assertHumanReviewActor` + DB `CHECK` constraints).

### 9.2. Idempotent Approval & Review Replay
Currently `WorkflowEngine.approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview` fail with `WF_DUPLICATE_IDEMPOTENCY_KEY` on duplicate key submission. Phase 4 aligns them with `SpecRevisionGovernanceService.approveSpecRevision()` (`spec-governance.ts:1145-1216`):
- If `review_actions.idempotency_key` already exists:
  - Lock task (`FOR UPDATE`) and inspect existing `review_actions` row.
  - If `(projectId, featureRecordId, specRevisionId, taskId, attemptId, decision, actor, humanFeedback)` all match **and** the revision is still active: return `{ idempotentReplay: true, ...existingRecords }` without mutating state or appending duplicate audit events.
  - If any field conflicts (e.g., same key reused with a different decision or note): fail closed with `WF_REVIEW_CONFLICTING_DECISION`.
- In `apps/cli/src/commands.ts:985`, when `--idempotency-key` is omitted, derive a deterministic operator-safe key only when explicitly passed or warn clearly on retry; never double-apply a review decision to the same attempt (`uq_review_actions_one_approve_per_attempt` and state check `current_state = 'Human Review'` already block double-application).

### 9.3. Downstream Dependency Blocking & Stale Downstream Invalidation (`milestone_only`)
In `per_task` mode, downstream task `D` cannot start until upstream `U` is `Completed` (human-approved), so rejecting `U` in `Human Review` can never affect a started downstream task.

In `milestone_only` mode, however, non-milestone task `U` releases downstream dependencies once it enters `Human Review` with `static_check_status = 'pass'` (`state-machine.ts:273-290`). Therefore, a downstream task `D` (or transitive descendant `D2`) may already be `Ready`, `Running`, `Static Check`, `Human Review`, or even `Completed` when a human rejects `U` for rework:

1. **Active In-Flight Guard (Fail-Closed):** Inside `WorkflowEngine.rejectTaskForRework()` (locking `features FOR SHARE`, then all revision tasks `ORDER BY id ASC FOR UPDATE`), compute the transitive descendant set `Descendants(U)` from `task_dependencies`.
   - If any `D ∈ Descendants(U)` is currently `Running` or `Static Check`, or has a holding lease in `resource_leases`: **refuse rework fail-closed** with `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM` until the in-flight downstream task finishes or is reconciled (never mutate state under a running Unity worker).
2. **Stale Downstream Handling (Transactional within `rejectTaskForRework`):**
   - For any `D ∈ Descendants(U)` in `Ready` (not yet run, 0 commits): revoke readiness cleanly or hold `D` unclaimable (because `U` is no longer `dependencyReleasable`, `DagScheduler` will refuse to claim `D` until `U` passes Static Check again; additionally mark `D`'s unused `Ready` attempt as invalidated/superseded or re-gate at claim time).
   - For any `D ∈ Descendants(U)` in `Human Review` (already ran & committed against `U`'s rejected commit `C_U`): mark `D` as **stale (`Blocked` with `stale_upstream_rework` reason, or queued for re-execution after `U` succeeds)** and record `task.invalidated_by_upstream_rework` in `audit_events` linking `U`'s `review_action_id`. Under `P4-DEC-003`, the recommended default is **transitioning affected `Human Review` / `Failed` descendants to `Blocked` with explicit `upstream_rework_stale` audit metadata** (or creating a fresh `rework` attempt only after `U` clears Static Check — never silently keeping a stale downstream artifact eligible for completion!).
   - For any `D ∈ Descendants(U)` already `Completed` (e.g., a downstream milestone that a human already approved): **cannot silently undo `Completed`**; fail closed with `WF_REWORK_REQUIRES_NEW_SPEC_REVISION` instructing the operator to create a new immutable spec revision.
3. **Revision Supersession During Review:** `SpecRevisionGovernanceService.approveSpecRevision()` (`spec-governance.ts:1335-1385`) already locks `features FOR UPDATE` and all prior tasks `ORDER BY id ASC FOR UPDATE`, blocks if any task is `Running`/`Static Check`, transitions prior `Human Review` tasks to `Blocked` (`task.invalidated_by_spec_revision`), and preserves `Completed` tasks. Any concurrent `approveTaskInHumanReview` against the superseded revision fails closed at `assertSpecRevisionApproved()` with `WF_SPEC_REVISION_SUPERSEDED`.

---

## 10. Concurrency and Transaction Consistency (`P4-D05` — Addressing F05)

### 10.1. Solving ADR P3H-001 Finding `F05`
ADR P3H-001 v1.1 Section 6 identified that `WorkflowEngine.checkFeatureCompletionEligibility()` currently executes 4 unlocked autocommit `SELECT` queries (`features`, `spec_approvals`, `tasks`, `review_actions`) and that `PostgresDatabase.withTransaction()` runs `BEGIN` at PostgreSQL's default `READ COMMITTED`.

Phase 4 resolves F05 through **two complementary mechanisms** (without breaking Model A's read-only guarantee):
1. **Consistent Snapshot Reads (`withReadOnlySnapshotTransaction`):** Add `PostgresDatabase.withReadOnlySnapshotTransaction<T>(fn)` executing `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`. `checkFeatureCompletionEligibility()` uses this by default whenever no caller `executor` is passed. All 4 `SELECT` queries then observe a **single atomic MVCC snapshot** with zero write locks, zero writes, and zero blocking of concurrent workers.
2. **Authoritative Locking at Every Mutation Boundary:** Read-only `eligibleForCompletion = true` computed prior to a mutation is **never trusted as a concurrency lock**. Every mutating operation that depends on completion eligibility or dependency state must open a `READ COMMITTED` transaction, acquire locks in the canonical lock order below, and re-evaluate the exact predicate inside that transaction using the locked rows.

### 10.2. Canonical PostgreSQL Lock Ordering (Deadlock Prevention)
Every multi-table transaction in `@game-factory/core` MUST acquire locks strictly in this global partial order:

```text
1. pg_advisory_xact_lock(globalConcurrencyAdvisoryLockKey)   [only when acquiring execution leases]
2. features                  (FOR UPDATE on spec governance / merge; FOR SHARE on workflow/claim/completion-gated mutations)
3. spec_revisions            (FOR UPDATE on spec governance; FOR SHARE on workflow/claim)
4. spec_approvals            (FOR SHARE)
5. tasks                     (ORDER BY id ASC; FOR UPDATE on state mutation / rework invalidation; FOR SHARE on upstream dependency / completion checks)
6. task_runs / task_attempts (FOR UPDATE on state mutation; FOR SHARE on verification)
7. resource_leases           (pg_advisory_xact_lock(project,type,slot) -> FOR UPDATE / INSERT / FOR SHARE)
8. product_artifacts / release_approvals / signing_events    (FOR SHARE / INSERT, validated by 0006..0008 triggers)
```

> **Deadlock Analysis:** Note one existing subtle ordering difference to harmonize in Phase 4: `DagScheduler.startClaimedTask()` (`scheduler.ts:786-792`) currently locks `resource_leases FOR SHARE` (step 7) *before* `startTaskAttempt()` locks `features FOR SHARE -> tasks FOR UPDATE` (steps 2–5), whereas `SpecRevisionGovernanceService.approveSpecRevision()` locks `features FOR UPDATE -> tasks FOR UPDATE -> resource_leases FOR SHARE` (steps 2 -> 5 -> 7). Because `startClaimedTask` and `approveSpecRevision` both acquire `FOR SHARE` on `resource_leases`, they do not deadlock with each other, **but** a concurrent `sweepExpiredLeases()` (`UPDATE resource_leases` = exclusive lock) combined with `startClaimedTask()` could form a wait cycle if `sweepExpiredLeases` ever touched `tasks`. Phase 4 locks `features FOR SHARE` **before** `assertLeaseFencingValid` in `startClaimedTask()` (or keeps `sweepExpiredLeases()` strictly single-table on `resource_leases`), guaranteeing a strict DAG in the lock-acquisition graph with zero deadlock cycles.

### 10.3. Authoritative Mutation-Boundary Checks Matrix

| State-Changing Operation | Transaction & Isolation | Locks Acquired (Canonical Order) | Authoritative Check at Mutation Boundary | Idempotency / CAS Safeguard |
|---|---|---|---|---|
| **Task Promotion (`Created -> Ready`)** | `READ COMMITTED` tx | `features (SHARE)` → `spec_revisions (SHARE)` → `spec_approvals (SHARE)` → `tasks [target + direct upstreams] ORDER BY id (UPDATE target, SHARE upstreams)` | Exact active approved spec (F03); target `current_state = 'Created'`; every upstream `dependencyReleasable === true`; positive budgets | `runIdempotencyKey` (`sched:<rev>:<key>:run:1`), `attemptIdempotencyKey`, partial unique index `uq_task_attempts_one_active_per_task` |
| **Task Claiming (`scheduleNextTask`)** | `READ COMMITTED` tx | `advisory(global)` → `features (SHARE)` → `spec_revisions (SHARE)` → `spec_approvals (SHARE)` → `tasks [candidate + upstreams] ORDER BY id (SHARE)` → `resource_leases` (`slot` + `feature_branch` INSERT) | Global ceiling; slot free; `feature_branch` free; active approved spec; candidate `Ready` + latest attempt `Ready`; all upstreams `dependencyReleasable === true` | `uq_resource_leases_one_holding_per_resource`, `uq_resource_leases_one_holding_per_project_slot`, monotonic `fencing_token` |
| **Task Start (`Ready -> Running`)** | `READ COMMITTED` tx | `features (SHARE)` → `spec_revisions (SHARE)` → `tasks (UPDATE)` → `resource_leases (SHARE + clock_timestamp())` | Active approved spec; task `Ready`; latest attempt matches & `Ready`; lease active, unexpired, matching `(holderId, fencingToken, taskId, attemptId)` | CAS on `latest.id === attemptId && latest.state === 'Ready'` |
| **Static Check Pass & Commit** | Fenced Git op + `READ COMMITTED` tx | Pre-commit: `assertLeaseFencingValid` (`FOR SHARE + clock_timestamp()`); DB commit SHA persist: `tasks (UPDATE)` + `resource_leases (SHARE)` | `task.currentState === 'Static Check'`, `staticCheckStatus === 'pass'`, `attempt.commitSha === null`, Git HEAD trailer dedup check | Trailer check (`Task-Id`/`Attempt-Id`), `reconcileCommittedTaskSha()` on partial failure |
| **Human Review (`approve` / `rework` / `block`)** | `READ COMMITTED` tx | `features (SHARE)` → `spec_revisions (SHARE)` → `tasks [target + descendants if rework] ORDER BY id (UPDATE)` → `resource_leases (SHARE)` (descendants) | Human actor (anti-AI); exact active approved spec (F03); task `Human Review`; latest attempt matches; zero active downstream tasks/leases on rework | `review_actions.idempotency_key` exact-replay check; `uq_review_actions_one_approve_per_attempt` |
| **Revision Supersession (`approveSpecRevision`)** | `READ COMMITTED` tx | `features (UPDATE)` → `spec_revisions (UPDATE)` → `tasks [prior revisions] ORDER BY id (UPDATE)` → `resource_leases (SHARE)` | Snapshot hash + optional disk verify; zero in-flight (`Running`/`Static Check`) tasks or holding leases on prior revisions; exact-replay check | `spec_approvals.idempotency_key`, `uq_spec_approvals_one_decision_per_revision` |
| **Build Artifact Registration** | `READ COMMITTED` tx | `resource_leases (SHARE + clock_timestamp())` → `spec_revisions (SHARE)` → `tasks (SHARE)` → `task_attempts (SHARE)` → INSERT + pre-commit `clock_timestamp()` recheck | Active slot lease (`worktree_slot`/`unity_editor`), unexpired before & after insert; verified `gitCommitSha`; SHA-256 matches file | Immutable `product_artifacts` (`trg_product_artifacts_immutable`), unique build/attempt correlation |
| **Feature Branch Merge (`mergeFeatureBranchIntoBase`)** | Locking pre-flight tx + `feature_branch` exclusive lease | Acquire `feature_branch` lease (`holder = merge-<uuid>`) → inside tx lock `features (SHARE)` → `spec_revisions (SHARE)` → `tasks (SHARE)` → re-run `checkFeatureCompletionEligibility(tx)` | `eligibleForCompletion === true` inside locked tx; zero other holding slot leases; clean worktree + primary repo; zero active Unity processes | Exclusive `feature_branch` lease blocks concurrent task claims/spec switches during `git merge --no-ff` |
| **Release Signing (`factory release sign`)** | Locking pre-flight tx + post-sign atomic persist | Inside tx lock `features (SHARE)` → `spec_revisions (SHARE)` → `tasks (SHARE)` → `product_artifacts (SHARE)` → `release_approvals (SHARE)` | Active approved spec; `eligibleForCompletion === true` in locked tx; `buildConfiguration === 'release_candidate'`; verified approver identity (`verified_ci_oidc`/`verified_signed_approver`); `FACTORY_RELEASE_SIGNING_ENABLED=true`; on-disk SHA-256 matches | Kernel-atomic `O_CREAT \| O_EXCL`, `migrations/0006`–`0008` triggers enforce signing chain integrity |

---

## 11. Recovery, Idempotency, and Auditability (`P4-D07`)

Phase 4 introduces a deterministic 0-LLM `WorkflowRecoveryService` (reusing `FixedWorktreeManager.reconcileCommittedTaskSha`, `rollbackFailedTaskToBeforeRef`, and `ResourceLeaseManager.recoverBlockedLeaseWithVerifier` / `clearBlockedLeaseByOperator`) and exposes it via CLI (`factory recover`, `factory lease clear`, `factory worktree rollback`).

### 11.1. Comprehensive Failure & Recovery Matrix

| # | Failure Scenario | Idempotency Key | Persistent State After Failure | Recovery Entry Point | Safe Retry Behavior | Failure Classification | Operator Intervention Boundary |
|---|---|---|---|---|---|---|---|
| 1 | **Worker process crashes mid-execution** (SIGKILL / OOM / power loss) | Attempt `idempotency_key` (`sched:<rev>:<key>:attempt:N`) | Task & attempt stuck in `Running` or `Static Check`; lease active until TTL expires → `recovery_blocked`; worktree possibly dirty | `sweepExpiredLeases()` → `WorkflowRecoveryService.reconcileOrphanedSlot()` (`factory recover`) | Verify owner PID & Unity.exe dead (`SlotLivenessVerifier`) → clear `recovery_blocked` lease → inspect Git HEAD trailers: if already committed, run `reconcileCommittedTaskSha` + `completeStaticCheckPass`; else rollback worktree to `before_task_ref` and transition task `Failed -> Blocked` (never auto-retry unknown crash) | `lease_or_recovery_error` (non-retryable automatically) | Operator confirms liveness if PID/host unverifiable (`clearBlockedLeaseByOperator`) and decides rework/re-run |
| 2 | **Scheduler / CLI runner restarts mid-feature** | `sched:<rev>:<taskKey>:run:1`, `sched:<rev>:<taskKey>:attempt:1` | Completed/reviewed tasks persisted in PG; next tasks in `Created`/`Ready`; zero in-memory state required | Re-run `factory run feature` | Completely stateless & idempotent: promotes next eligible `Created -> Ready`, skips already promoted/completed tasks, claims next `Ready` task | Benign / resumable | None (automatic safe resume) |
| 3 | **Lost provider response (Codex / Antigravity MCP disconnect after write)** | `worker:<attemptId>:<handler>` (`tool_usage_records`) | `uncertainWriteState = true` (already tracked in `antigravity/executor.ts:157`); worktree may contain partial edits | `StatelessCodeSceneWorker.failAndResolveInDb` (`stateHealthy: false`) | **Never auto-retry** (`ADR-09` fail-closed); record usage (with `NULL` tokens if unknown), preserve worktree diff, rollback to `before_task_ref` only after diff capture, transition to `Blocked` | `lease_or_recovery_error` (non-retryable) | Human inspects `.recovery-diffs/` and decides whether to re-issue task or fix provider |
| 4 | **Tool / Unity batchmode timeout** | Attempt `idempotency_key` | `StaticCheckStageResult.terminationKind = 'timed_out'`, `outcome = 'BLOCKED'`, `static_check_status = 'blocked'` | `StaticCheckRunner` → `failAndResolveInDb` → `rollbackFailedTaskToBeforeRef` | Verify Unity.exe terminated before releasing/rolling back; transition `Static Check -> Failed -> Blocked` (timeouts are never misclassified as compiler errors or auto-retried) | `lease_or_recovery_error` (non-retryable) | Operator inspects Unity log slice / increases timeout or clears hung Unity process |
| 5 | **Expired slot or `feature_branch` lease** | Lease `(projectId, resourceType, slotId, fencingToken)` | Lease transitions `active -> recovery_blocked`; active worker's `LeaseHeartbeatHandle` aborts `AbortSignal` (`WKR_LEASE_LOST`) | `ResourceLeaseManager.recoverBlockedLeaseWithVerifier()` or `clearBlockedLeaseByOperator()` (`factory lease clear`) | Stale worker fenced out at every DB/Git/artifact boundary (`SCH_LEASE_EXPIRED`); slot stays locked until liveness verified or operator clears | `lease_or_recovery_error` (non-retryable) | Mandatory operator clearance if automated `SlotLivenessVerifier` reports `safeToRecover = false` |
| 6 | **Duplicate execution request (two concurrent `factory run` calls)** | `uq_resource_leases_one_holding_per_project_slot` + `feature_branch` unique holding index | Winner holds slot + `feature_branch` leases; loser gets `status: "slots_busy"` with zero DB mutations | No recovery needed | Loser exits cleanly (`slots_busy`), zero duplicate runs/attempts/LLM calls | Benign contention | None |
| 7 | **Partial task output (compile error / guardrail rejection)** | `retry:<failedAttemptId>:<nextAttemptNum>` | Failed attempt persisted with bounded `error_slice`; uncommitted broken files in worktree | `StatelessCodeSceneWorker` rollback hook → `rollbackFailedTaskToBeforeRef()` → `compile_retry` attempt | Preserve `.recovery-diffs/<task>-<attempt>.patch`, reset worktree to `before_task_ref` (keeping `Library/`), start fresh stateless LLM session with bounded `error_slice` (max 1–2 retries) | `compile_error` (retryable 1–2x) vs `guardrail_violation` (non-retryable → `Blocked`) | Human intervenes if retries/budget exhausted (`Blocked`) |
| 8 | **Partial source integration (Git commit succeeded, DB SHA write failed)** | Git commit trailers (`Task-Id`, `Attempt-Id`, `Spec-Revision`) | Git `HEAD` has verified commit `C`; DB task remains in `Static Check` with `attempt.commit_sha = NULL`; `WT_COMMIT_PERSISTENCE_FAILED` thrown | `FixedWorktreeManager.reconcileCommittedTaskSha()` → `WorkflowEngine.completeStaticCheckPass()` (`factory recover`) | Detects matching `HEAD` trailers, persists `commit_sha` without creating a duplicate commit, transitions `Static Check -> Human Review` | `lease_or_recovery_error` (reconcilable) | Automatic via `factory recover` or operator-triggered reconcile |
| 9 | **Repeated Human Review submission** | `review_actions.idempotency_key` | Immutable `review_actions` row already committed | `WorkflowEngine` exact-replay guard | Identical `(task, attempt, decision, actor, note)` returns `idempotentReplay: true`; conflicting payload fails closed (`WF_REVIEW_CONFLICTING_DECISION`) | Benign replay or conflict error | Operator resolves conflicting review intent manually |
| 10 | **Repeated `ci_build` request for same attempt** | `(task_id, attempt_id)` + content-addressed artifact store (`sha256`) | `product_artifacts` is immutable; `task_attempts` allows only 1 active attempt per task | `createCiBuildDispatchPort()` + `recordVerifiedBuildAndArtifact()` | Reject duplicate build promotion if attempt already transitioned to `Human Review` or `Completed`; content-addressed store deduplicates identical SHA-256 files without mutating existing records | Benign idempotency / `WF_STALE_STATE` | New build requires rework or new spec revision |
| 11 | **Incomplete audit persistence** | Transactional binding (`tx`) | State-transition audit events (`task.transition.*`, `review.*`, `worktree.task_committed`, `build.recorded`, `artifact.registered`) execute inside the **same** PostgreSQL transaction as the state write | PostgreSQL atomic rollback | If audit INSERT fails inside tx, the state change rolls back cleanly (zero silent audit loss); remaining out-of-tx audit writes (`dispatcher.routed`, `mergeFeatureBranchIntoBase`, `rollbackFailedTaskToBeforeRef`) are moved into explicit transactions or fail-loud wrappers in Phase 4 | `DB_TRANSACTION_FAILED` | Operator investigates DB connectivity/permissions |

---

## 12. Computed Feature Completion (`P4-D06`)

Phase 4 **strictly preserves Approved ADR P3H-001 v1.1 (Model A + F03 Option 1)**:
- **No** `feature_finalizations` table, **no** `completed_at` column, **no** `factory feature finalize` command, and **no** write path setting `features.status = 'completed'`.
- `WorkflowEngine.checkFeatureCompletionEligibility()` (backed by pure `evaluateFeatureCompletionEligibility()`, `state-machine.ts:312-390`) remains the **single authoritative read-only predicate**, hardened in Phase 4 to execute inside a `REPEATABLE READ READ ONLY` snapshot transaction by default (resolving F05 for read callers) and inside an explicit locking transaction for mutating callers (`mergeFeatureBranchIntoBase`, `handleReleaseSignCommand`).

### Multi-Task Completion Scenarios

| Multi-Task Scenario | `eligibleForCompletion` | Exact Deterministic Behavior |
|---|---|---|
| **All tasks `Completed` with explicit human approvals (`per_task`)** | `true` | Every task in active revision has `currentState = 'Completed'` + `review_actions.decision = 'approve'`; `blockingReasons = []`. |
| **Non-milestone tasks in `Human Review` (`staticCheckStatus='pass'`) + all milestone/end-of-feature tasks `Completed` & human-approved (`milestone_only`)** | `true` | Satisfies `evaluateFeatureCompletionEligibility` (`state-machine.ts:338-376`); requires `approvedMilestoneTaskIds.length > 0`. |
| **Incomplete dependency / downstream task still `Created` or `Ready`** | `false` | Populates `blockingReasons` naming each non-cleared task key and state. |
| **Any task `Failed` or `Blocked` (including stale-invalidated downstream)** | `false` | Fails eligibility even if other branches of the DAG succeeded. |
| **Any task pending `Human Review` under `per_task`, or any milestone pending `Human Review` under `milestone_only`** | `false` | Static Check PASS alone is **never** sufficient for completion (`ADR-11`). |
| **Upstream task under `Rework` (`Ready`/`Running`)** | `false` | Reworked task and any invalidated descendants appear in `blockingReasons`. |
| **Build task (`ci_build`) pending or failed** | `false` | Build tasks are regular tasks in `TASKS.json` (typically `end_of_feature: true`); completion requires build PASS + Human Review `approve`. |
| **Superseded revision or null `activeSpecRevisionId` (F03)** | `false` | Fails closed with explicit supersession or unactivated-revision blocking reason. |

### Separation of Concerns
- **Task-level vs. Feature-level reporting:** `factory status --json` preserves all existing top-level keys (`featureStatus`, `specGovernanceStatus`, `eligibleForCompletion`, `blockingReasons`, `productionEligible`, `holdingLeases`) and may add additive multi-task DAG summary fields (e.g., `dagProgress: { total, completed, humanReview, ready, waitingDependencies, failed, blocked }`) without breaking existing consumers.
- **Independent Gates Preserved:** `eligibleForCompletion === true` remains strictly separate from on-disk artifact SHA-256 verification, zero holding leases, production release signing (`release_approvals` + verified approver identity + `release_candidate`), store publishing (`publish_approvals`), and manual Android device QA.

---

## 13. Build Integration

Multi-task features culminate in one or more deterministic `ci_build` tasks (`kind: "build"`, `complexity: "deterministic"`, `handler: "ci_build"`, `max_tokens: 0`, `max_turns: 0`, `compile_retries: 0`):
1. **Per-Task Build Profile (Phase 4 Contract Extension):** Optional `build_profile` object in `TASKS.json` (`target: "android" | "ios"`, `output_format: "apk" | "aab" | "ipa"`, `build_mode: "development" | "release_candidate"`) eliminates reliance on global CLI `--format` / `--build-mode` flags during multi-task runs (CLI flags remain supported as explicit overrides or for v1.0 bundles).
2. **Explicit Scene List (`P3I-009` Reused):** `scenes: ["Assets/Scenes/..."]` validated at import time (`tasks.ts:675-731`) and verified on disk inside the worktree before launching Unity (`android-build.ts`).
3. **Upstream Commit Lineage Check:** Before invoking Unity `FactoryBuilder.BuildAndroid`, `createCiBuildDispatchPort()` verifies both `verifyWorktreeSourceProvenance()` (`P3H-002` pre/post-build clean tree + exact HEAD) **and** that every upstream dependency's `latestCommitSha` is a Git ancestor of that HEAD.
4. **Atomic Promotion & Provenance Parity:** Successful builds promote via `recordVerifiedBuildAndArtifact()` (`artifacts-release.ts:492`) with verified `gitCommitSha`, lease fencing (`FOR SHARE + clock_timestamp()`), and SHA-256 verification. Phase 4 also threads `verifyWorktreeSourceProvenance()` into `iosMetadataPort` (`apps/cli/src/composition/runtime.ts:537,584`) so iOS builds achieve parity with Android `P3H-002` when a macOS runner is used.
5. **Release Signing Boundary Unchanged:** `ci_build` produces only `debug_internal` builds (`unityUseCustomKeystore = false`). Production signing remains gated by `factory release sign` + verified approver identity + `release_candidate` check.

---

## 14. Production Task Contracts (`P4-D08`)

Phase 4 proposes **six minimal, strictly additive contracts** reusing existing `schemas/tasks.schema.json`, `StatelessTaskPacket`, `StaticCheckRunResult`, `ReviewActionRecord`, and `FeatureCompletionEligibility`:

### 14.1. `MultiTaskNodeExtension` (Additive Extension to `TASKS.json` v1.0 / v1.1)
- **Purpose:** Enable self-contained multi-task DAG execution without relying on global CLI flags for asset subsets, scene jobs, build formats, or read-only upstream context.
- **Existing Reuse:** Extends `$defs.task` in `schemas/tasks.schema.json` and `RuntimeTaskItem` in `packages/contracts/src/validators/tasks.ts`.
- **Required / Optional Fields:** All new fields are **optional** (v1.0 backward-compatible):
  - `context_from?: string[]` (task IDs that must be ancestors in `depends_on` closure).
  - `read_only_scope?: string[]` (validated via `validateScopedPath` with `forbidUnityYamlTargets: true`).
  - `asset_ids?: string[]` (allowed only when `handler === "asset_script"`; must exist in `ASSET_MANIFEST.json`).
  - `scene_job_path?: string` (allowed only when `kind === "code_scene"`; concrete repo-relative `.json` path within allowed scope).
  - `build_profile?: { target: "android" | "ios", output_format: "apk" | "aab" | "ipa", build_mode: "development" | "release_candidate" }` (allowed only when `handler === "ci_build"`).
- **Validation Rules:** Strict `additionalProperties: false` updated only for these exact fields; cross-file validation in `SpecRevisionRepository.importSpecRevision` verifies `asset_ids` exist in `ASSET_MANIFEST.json` and `context_from` entries are valid DAG ancestors.
- **Ownership / Versioning:** Owned by `@game-factory/contracts`; additive within schema `1.0` or bumped to `1.1` (accepting both `"1.0"` and `"1.1"` — see `P4-DEC-001`).
- **Idempotency & Failure Behavior:** Pure deterministic validation (`0 LLM`); invalid fields fail import with `CTR_*` diagnostics before persistence.
- **Compatibility Impact:** 100% backward-compatible with all existing v1.0 `TASKS.json` documents.

### 14.2. `UpstreamTaskContextPacket` (Additive Extension to `StatelessTaskPacket`)
- **Purpose:** Supply downstream LLM workers with bounded, hash-verified read-only interface signatures, upstream commit SHAs, and upstream output paths without widening writable `task.scope`.
- **Existing Reuse:** Embedded inside `StatelessTaskPacket` (`packages/core/src/context/types.ts`), built by `StatelessTaskPacketBuilder` using `ScopedContextIndexer.extractInterfaceSignatures()`.
- **Required Fields:** `upstreamTasks: [{ taskId, taskKey, commitSha, declaredOutputs, actualCommittedPaths }]`, `readOnlySignatures: [{ path, sha256, symbols }]`, `techSpecExcerpts: [{ heading, sha256, content }]`, `totalUpstreamBytes: number`.
- **Validation Rules:** Hard byte ceiling (e.g., `maxUpstreamContextBytes`, default `24 KiB`); excludes `.unity`/`.prefab`/`.meta` YAML and secrets (`assertNoSecretsInPromptPayload`); fails closed if any `context_from` upstream has no verified commit when it declared file outputs.
- **Ownership / Versioning:** Owned by `@game-factory/core/context`; bumps `TASK_PACKET_SCHEMA_VERSION` additively (`1.1`, backward-readable).
- **Idempotency & Failure Behavior:** Content-hashed into `packetHash`; hash mismatch or secret detection fails with `CTX_*` before any LLM call.
- **Compatibility Impact:** Prompt builders (`codex/prompt-builder.ts`, `antigravity/prompt-builder.ts`) append a clearly demarcated `READ-ONLY UPSTREAM CONTEXT (DO NOT MODIFY)` section when non-empty.

### 14.3. `TaskOutputManifest` (Persisted Structured Evidence Contract)
- **Purpose:** Provide a uniform, auditable record of what each completed/review-ready task produced (commits, changed files, imported asset GUIDs, Unity scenes/prefabs, build artifacts).
- **Existing Reuse:** Stored as structured `payload_json` in immutable `audit_events` (`event_type = 'task.output_manifest.recorded'`) and linked to `product_artifacts` (`source_ref`, `asset_ref`, `unity_scene`, `unity_prefab`, `apk`, `aab`, `ipa` already in `migrations/0005:53`).
- **Required Fields:** `manifestVersion: "1.0"`, `projectId`, `featureRecordId`, `specRevisionId`, `taskId`, `taskKey`, `attemptId`, `handler`, `beforeTaskRef`, `commitSha`, `changedPaths`, `trustedUnityReceiptsCount`, `importedAssets: [{ assetId, targetPath, rawSha256, unityGuid }]`, `buildArtifactId: string | null`, `recordedAtUtc`.
- **Validation Rules:** Every path validated repo-relative; `commitSha` validated 40-hex when non-null; recorded inside the `completeStaticCheckPass` transaction.
- **Ownership / Versioning:** Owned by `@game-factory/core/workflow`; version `"1.0"`.
- **Idempotency & Failure Behavior:** Bound 1:1 to `(taskId, attemptId)` transition transaction; rollback on failure leaves task in `Static Check`.
- **Compatibility Impact:** Zero schema migrations required (uses existing `audit_events` + `product_artifacts`).

### 14.4. `ReworkInvalidationRecord` (Downstream Staleness Contract)
- **Purpose:** Record deterministic invalidation of downstream tasks under `milestone_only` when an upstream dependency is rejected for rework.
- **Existing Reuse:** Emitted inside `WorkflowEngine.rejectTaskForRework()` transaction into `audit_events` (`event_type = 'task.invalidated_by_upstream_rework'`), reusing the exact pattern of `task.invalidated_by_spec_revision` (`spec-governance.ts:1370`).
- **Required Fields:** `upstreamTaskId`, `upstreamTaskKey`, `sourceReviewActionId`, `upstreamRejectedAttemptId`, `invalidatedDownstreamTasks: [{ taskId, taskKey, previousState, newState, staleCommitSha }]`, `reviewGateMode`.
- **Validation Rules:** Zero active (`Running`/`Static Check`) downstream tasks or holding leases; zero `Completed` downstream tasks (fail closed with `WF_REWORK_REQUIRES_NEW_SPEC_REVISION`).
- **Ownership / Versioning:** Owned by `@game-factory/core/workflow`; version `"1.0"`.
- **Idempotency & Failure Behavior:** Atomic with `recordReworkReviewAndCreateAttempt()`; replayed via `review_actions.idempotency_key`.
- **Compatibility Impact:** Zero breaking schema changes (transitions stale downstream tasks to existing `Blocked` state, or optional new state only if approved in `P4-DEC-003`).

### 14.5. `FeatureOrchestrationCycleReport` (Bounded Multi-Task Run Contract)
- **Purpose:** Structured deterministic output for `FeatureWorkflowRunner` (`factory run feature --json`).
- **Existing Reuse:** Wraps `DispatchCycleResult` (`dispatcher/types.ts`) and `FeatureCompletionEligibility` (`workflow/types.ts`).
- **Required Fields:** `runCycleId` (UUID), `projectKey`, `featureId`, `specRevision`, `snapshotHash`, `reviewGateMode`, `maxSteps`, `stepsExecuted`, `stopReason` (`FEATURE_ELIGIBLE_FOR_COMPLETION | STOPPED_AWAITING_HUMAN_REVIEW | STOPPED_ON_BLOCKED_TASK | STOPPED_ON_RECOVERY_REQUIRED | STOPPED_ON_PROVIDER_UNAVAILABLE | STOPPED_ON_SLOTS_BUSY | STOPPED_ON_MAX_STEPS`), `steps: [...]`, `completionSnapshot`, `llmTokensUsedForOrchestration: 0`.
- **Validation Rules:** `llmTokensUsedForOrchestration` strictly `0`; `steps.length <= maxSteps`.
- **Ownership / Versioning:** Owned by `@game-factory/core/dispatcher`; version `"1.0"`.
- **Idempotency & Failure Behavior:** Read/audit summary only; every individual step enforces its own DB idempotency keys.
- **Compatibility Impact:** Purely additive CLI command (`factory run feature`); existing `factory run` / `factory run next` unchanged.

### 14.6. `FeatureCompletionReport` (Additive Status View Contract)
- **Purpose:** Enrich `factory status --json` with multi-task DAG progress while preserving 100% of ADR P3H-001 v1.1 Model A fields.
- **Existing Reuse:** Extends `FeatureStatusJsonPayload` (`apps/cli/src/status-presentation.ts`) without renaming or altering any existing field.
- **Required Fields:** All existing fields (`featureStatus`, `specGovernanceStatus`, `eligibleForCompletion`, `blockingReasons`, `productionEligible`, `holdingLeases`, etc.) PLUS additive `dagSummary: { totalTasks, byState, readyTaskKeys, blockedByUpstream: [{ taskKey, unmetDependencies }], staleDownstreamTaskKeys }`.
- **Validation Rules:** Read-only (`REPEATABLE READ READ ONLY` snapshot); `0` DB writes; `0` LLM calls.
- **Ownership / Versioning:** Owned by `@game-factory/cli`; strictly additive.
- **Idempotency & Failure Behavior:** Pure read-only query; F03 fail-closed rules unchanged.
- **Compatibility Impact:** Zero breaking changes; verified by existing `apps/cli/test/p3h001-status-contract-compatibility.test.mjs`.

---

## 15. Failure Scenarios (End-to-End Walkthroughs)

1. **Scenario A — Compile Error on `T01` Followed by Automatic Bounded Retry:**
   `T01` (Codex) writes C# files with a missing `using` directive → `StaticCheckRunner` Unity `-batchmode` exits non-zero → `recordFailure` persists bounded diagnostic slice → `resolveFailedTask` creates `attempt #2` (`compile_retry`, `Ready`) → worker releases lease and runs `rollbackFailedTaskToBeforeRef()` (saving `.patch` to `.recovery-diffs/`, resetting worktree to `before_task_ref`, keeping `Library/`) → next cycle claims `attempt #2`, passes bounded `error_slice` to a **fresh stateless Codex session**, compiles cleanly (`PASS`), commits `C1`, and enters `Human Review`.
2. **Scenario B — Crash Immediately After `git commit` Before PostgreSQL Persist:**
   Worker commits `C1` with trailers `Task-Id: T01`, `Attempt-Id: A1` → Node process dies before `UPDATE task_attempts SET commit_sha = C1` → lease expires to `recovery_blocked`, task remains in `Static Check` → operator runs `factory recover` → `WorkflowRecoveryService` verifies PID & Unity dead, clears lease, inspects `HEAD` trailers matching `(T01, A1)`, runs `reconcileCommittedTaskSha()` + `completeStaticCheckPass()`, transitioning `T01` cleanly to `Human Review` with zero duplicate commits.
3. **Scenario C — Transient Antigravity Bridge Outage:**
   `FeatureWorkflowRunner` prepares to run `T03` (`antigravity`) → pre-claim capability check detects `bridge.py` unreachable → runner stops cleanly with `STOPPED_ON_PROVIDER_UNAVAILABLE`, leaving `T03` in `Ready` (not burned to `Blocked`) and acquiring zero leases.
4. **Scenario D — Upstream Rework After Downstream Ran (`milestone_only`):**
   Walked through in detail in Section 18.2 below.

---

## 16. Security Boundaries

Phase 4 preserves all fail-closed security invariants:
- **Zero Secrets in Prompts/Logs/Git:** `SecretStoreRegistry`, `assertNoSecretsInPromptPayload`, `redactSecretsFromText`, and `buildSanitizedSubprocessEnv` apply equally to new `upstreamContext` slices and recovery logs.
- **Strict Write-Scope Isolation:** `read_only_scope` and `context_from` NEVER grant write permission; `ScopeDiffGuardrails` rejects any edit outside `task.scope`, any symlink/NTFS junction escape, and any direct `.unity`/`.prefab`/`.meta` edit lacking a verified `TrustedUnityProvenanceAuthority` receipt.
- **Human-Only Governance & Release Separation:** Anti-AI actor denylist enforced in TypeScript and PostgreSQL `CHECK` constraints across `spec_approvals`, `review_actions`, `release_approvals`, and `publish_approvals`. `eligibleForCompletion = true` never authorizes production signing (`REL_DEVELOPMENT_BUILD_FORBIDDEN`, `REL_UNTRUSTED_APPROVER_IDENTITY`, `FACTORY_RELEASE_SIGNING_ENABLED`).
- **F03 & F05 Defense-in-Depth:** Unactivated (`activeSpecRevisionId === null`) and superseded revisions fail closed everywhere; mutation boundaries lock and re-verify inside PostgreSQL transactions rather than trusting stale read-only booleans.

---

## 17. Compatibility Considerations

- **Backward-Compatible `TASKS.json`:** Existing v1.0 `TASKS.json` bundles (including Phase 3 `rev-0001`..`rev-0007`) remain 100% valid without modification. All Phase 4 task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`) are optional.
- **Zero Breaking Database Changes:** `migrations/0001`–`0008` remain completely untouched. Almost all Phase 4 capabilities reuse existing tables/columns (`task_dependencies`, `resource_leases.resource_type = 'feature_branch'`, `audit_events`, `product_artifacts`, `tasks.latest_commit_sha`). Any optional schema addition (e.g., `tasks.invalidated_by_review_action_id` if chosen in `P4-DEC-003`) would be a strictly additive `0009_*.sql` migration requiring separate owner approval.
- **Zero Breaking CLI / JSON Changes:** Existing CLI commands and `--json` payload keys remain backward-compatible; new commands (`factory run feature`, `factory recover`, `factory lease clear`, `factory worktree rollback`, `factory feature merge`) and new JSON fields (`dagSummary`) are purely additive.

---

## 18. Representative Multi-Task Feature Workflow (Design Example Only)

> **Design Illustration Only:** This section demonstrates the proposed Phase 4 workflow using **Feature: Interactive Market Stall** (`feature_id: "interactive-market-stall"`, `review_gate_mode: "milestone_only"`). **Nothing in this section has been executed.**

### Task Graph Definition (`TASKS.json` — `rev-0001`)

| Task ID | Description | `kind` / `complexity` / `handler` | `depends_on` | `context_from` | Writable `scope` | Gate Flags |
|---|---|---|---|---|---|---|
| `T01` | Gameplay interaction rules (`MarketStallController.cs`, `IMarketStallInteractable.cs`) | `code_scene` / `core_complex` / `codex` | `[]` | `[]` | `["Assets/Scripts/Stalls/**"]` | `milestone: false` |
| `T02` | Visual asset preparation (`stall_awning.png`, `stall_icon.png`) | `asset` / `deterministic` / `asset_script` | `[]` | `[]` | `["Assets/Art/Stalls/**"]` | `milestone: false`, `asset_ids: ["ART_STALL_AWNING", "ART_STALL_ICON"]` |
| `T03` | UI screen implementation (`MarketStallView.cs` localized binding) | `code_scene` / `small_local` / `antigravity` | `["T01"]` | `["T01"]` | `["Assets/Scripts/UI/MarketStallView.cs"]` | `milestone: false`, `edit_kind: "logic"` |
| `T04` | Unity scene assembly (`MarketStallSceneBuilder.cs` + `scene_job_path`) | `code_scene` / `core_complex` / `codex` | `["T01", "T02", "T03"]` | `["T01", "T02", "T03"]` | `["Assets/Editor/Builders/MarketStallSceneBuilder.cs", "Assets/Scenes/MarketStall.unity"]` *(scene via Unity Builder only)* | `milestone: true` |
| `T05` | Android Development APK build | `build` / `deterministic` / `ci_build` | `["T04"]` | `[]` | `["Assets/Scenes/MarketStall.unity"]` | `end_of_feature: true`, `scenes: ["Assets/Scenes/MarketStall.unity"]`, `build_profile: android/apk/development` |

### 18.1. Normal Production Flow (Current vs. Phase 4 Proposed)

```mermaid
sequenceDiagram
  autonumber
  participant H as Human Owner
  participant CP as Control Plane (0 LLM)
  participant W as Stateless Workers / Unity
  participant GIT as Worktree slot-1 (feat/interactive-market-stall)

  H->>CP: factory spec approve (rev-0001, exact hash)
  CP->>CP: Activate rev-0001 (atomic tx)
  H->>CP: factory run feature --commit (milestone_only)
  CP->>CP: Claim T01 (slot-1 + feature_branch lease)
  CP->>W: Route ROUTE_CORE_COMPLEX_CODEX -> Codex
  W->>GIT: Edit Assets/Scripts/Stalls/** -> Unity Static Check PASS -> Commit C1
  CP->>CP: T01 -> Human Review (static=pass; unlocks T03)
  CP->>CP: Claim T02 (slot-1 + feature_branch lease, HEAD=C1)
  CP->>W: Route ROUTE_ASSET_SCRIPT -> ZeroLlmAssetPipeline (asset_ids)
  W->>GIT: Stage + Unity Import (.meta) -> Static Check PASS -> Commit C2
  CP->>CP: Claim T03 (HEAD=C2; ancestry C1 in HEAD verified; read-only T01 signatures injected)
  CP->>W: Route ROUTE_SMALL_LOCAL_ANTIGRAVITY -> Antigravity MCP
  W->>GIT: Apply patch MarketStallView.cs -> Unity Static Check PASS -> Commit C3
  CP->>CP: Claim T04 (HEAD=C3; ancestry C1,C2,C3 verified; read-only T01..T03 context injected)
  CP->>W: Route ROUTE_CORE_COMPLEX_CODEX -> Codex + Unity Editor Builder (scene_job_path)
  W->>GIT: Generate MarketStall.unity (receipt) -> Static Check PASS -> Commit C4
  CP-->>H: STOP (T04 is milestone=true -> Human Review required before T05)
  H->>CP: factory review --task T04 --decision approve
  H->>CP: factory run feature --commit
  CP->>W: Claim T05 -> ROUTE_CI_BUILD -> Unity BuildAndroid (HEAD=C4)
  W-->>CP: APK promoted (SHA-256 + gitCommitSha=C4) -> T05 Human Review
  H->>CP: factory review --task T05 --decision approve
  H->>CP: factory status --json -> eligibleForCompletion=true (Model A)
```

| Step | Transition | Current Implemented Behavior | Phase 4 Proposed Behavior |
|---|---|---|---|
| 1 | **Specification Approval** | `SpecRevisionGovernanceService.approveSpecRevision` locks `features FOR UPDATE`, validates 4-file hash, activates `rev-0001` (**reused verbatim**). | Identical; plus validates optional additive `TASKS.json` fields (`asset_ids` in `ASSET_MANIFEST`, `context_from` ancestors). |
| 2 | **DAG Validation** | `validateDependencyGraph` + `validateTasksDocument` reject cycles, duplicates, missing deps (**reused verbatim**). | Adds validation for `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`. |
| 3 | **Deterministic Scheduling** | `factory run` runs **1 task only**; DAG checked outside claim tx; no `feature_branch` lease. | `FeatureWorkflowRunner` drains unlocked tasks sequentially; acquires `slot-1` + `feature_branch` leases atomically; re-verifies upstream dependencies inside claim tx. |
| 4 | **Worker Routing** | 0-LLM 1:1 rule table (`ROUTE_*`) + P3I-005 tool allowlist preflight (**reused**). | Adds pre-claim provider availability check (e.g., Antigravity bridge health) so outages don't burn tasks to `Blocked`. |
| 5 | **Task Execution (`T01`, `T02`, `T03`, `T04`)** | `T03`/`T04` receive **zero** upstream signatures; `T02` cannot filter `asset_ids`; `T04` needs global `--scene-job` CLI flag. | `T02` filters `asset_ids`; `T03`/`T04` receive bounded read-only `upstreamContext` (signatures + outputs); `T04` loads per-task `scene_job_path`. |
| 6 | **Source Integration** | Option A commits `C1`→`C2`→`C3`→`C4` on `feat/interactive-market-stall` with trailers (**reused**). | Adds mandatory `git merge-base --is-ancestor` check before each downstream task and persists `TaskOutputManifest`. |
| 7 | **Static Check** | Guardrails → Roslyn honesty check → authoritative Unity `-batchmode` (**reused verbatim**). | Unchanged (mandatory Unity compile for all code/scene tasks; trusted Unity receipts verified for `T02`/`T04`). |
| 8 | **Human Review** | `T04` (`milestone: true`) stops pipeline until `factory review --decision approve` (**reused**). | Adds exact idempotent replay on `--idempotency-key`. |
| 9 | **Dependency Unlock** | Under `milestone_only`, `T01` (`Human Review`, `static=pass`) unlocks `T03`; `T04` unlocks `T05` only after human `approve` (**reused**). | Same rules, now re-verified transactionally inside `markTaskReady` and `scheduleNextTask` claim tx. |
| 10 | **Build Task (`T05`)** | `createCiBuildDispatchPort` runs Unity `BuildAndroid` with explicit `scenes` + P3H-002 provenance (**reused**). | Reads `build_profile` from `T05` directly and verifies `C4` descends from all upstream commits (`C1`–`C4`). |
| 11 | **Computed Feature Completion** | `checkFeatureCompletionEligibility()` runs 4 unlocked autocommit queries (F05); returns `eligibleForCompletion: true` (Model A + F03). | Executes inside `REPEATABLE READ READ ONLY` snapshot tx; `factory feature merge` re-verifies inside locked tx under `feature_branch` lease. |

### 18.2. Failure & Rework Scenario (Upstream Rejection Under `milestone_only`)
Suppose under `milestone_only`: `T01` (`C1`), `T02` (`C2`), and `T03` (`C3`) all passed Static Check and entered `Human Review`, and `T04` (`C4`) is now in `Human Review`. During manual Unity review of `T04`, the human discovers the interaction cooldown logic in `T01` is wrong and runs:
`factory review --task <T01> --decision rework --note "Add 1.5s purchase cooldown in MarketStallController"`

- **Current Implemented Behavior:** `rejectTaskForRework()` creates `T01` attempt #2 (`Ready`), **leaves `T03` and `T04` untouched in `Human Review`** (stale against `C1`), and when `T01` attempt #2 starts, `prepareTaskOnFeatureBranch` overwrites `before_task_ref = C4` silently. If the human later approved `T04` before re-running it, stale `T04` could falsely appear ready!
- **Phase 4 Proposed Behavior:**
  1. Inside `rejectTaskForRework()` (locking `features FOR SHARE`, then `T01`, `T03`, `T04`, `T05` `ORDER BY id ASC FOR UPDATE`), `WorkflowEngine` verifies zero active in-flight tasks/leases on `T03`/`T04`/`T05` and verifies none are `Completed`.
  2. Atomically persists `T01`'s `review_actions` row (`decision='rework'`) and `T01` attempt #2 (`Ready`, carrying only the latest `human_feedback` snapshot), AND invalidates stale descendants `T03` and `T04` (which already committed on `C1`), recording `task.invalidated_by_upstream_rework` audit events so `T04` cannot be approved while stale.
  3. `T01` attempt #2 executes in a **fresh stateless Codex session** on `feat/interactive-market-stall` (forward-rework commit `C5` fixing `MarketStallController.cs`), passes Static Check, and enters `Human Review`.
  4. Once `T01` passes Static Check (`C5`), downstream `T03` and `T04` are re-verified/re-executed against `C5` (re-running `T03` if its interface/tests changed, and re-running `T04` + `T05` so the final APK is built cleanly from the reworked commit chain) before `T04`/`T05` receive human approval and `eligibleForCompletion` becomes `true`.

---

## 19. Alternatives and Trade-Offs

| Architectural Topic | Selected Phase 4 Proposal | Rejected Alternative | Trade-Off Rationale |
|---|---|---|---|
| **Intra-Feature Concurrency** | Serialize tasks within one feature via exclusive `feature_branch` lease on Option A `feat/<feature-id>`; use `slot-2` for other features/projects | Per-task Git branches with automated Git merges between tasks | Avoids `.unity`/`.prefab`/`.meta`/`.csproj` merge conflicts and Unity `Library/` thrashing; preserves Approved Backlog Option A with minimal code change (`feature_branch` lease enum already exists in `migrations/0001`). |
| **Upstream Rework Git Strategy** | Forward-rework commit on `feat/<feature-id>` (default) with mandatory downstream staleness invalidation | `git reset --hard` rewriting history on `feat/<feature-id>` | Rewriting branch history breaks auditability of already-persisted `task_attempts.commit_sha` / `audit_events` and risks losing unrelated commits (e.g., `T02` assets committed after `T01`). Forward commits (or explicit `git revert` commit) preserve append-only Git provenance. |
| **F05 Snapshot Consistency** | `REPEATABLE READ READ ONLY` for `checkFeatureCompletionEligibility()` + canonical row locking (`FOR SHARE`/`FOR UPDATE`) at mutation boundaries | Persisted `features.status = 'completed'` (Model B) or global `SERIALIZABLE` isolation | Strictly honors approved ADR P3H-001 v1.1 (Model A) and avoids `40001` serialization retry storms on unrelated concurrent projects while eliminating read skew and mutation TOCTOU. |
| **Multi-Task `TASKS.json` Extensions** | Strictly additive optional fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`) | Breaking `TASKS.json` v2.0 schema rewrite | Zero migration burden for existing v1.0 bundles and tests; incremental adoption per feature. |
| **Downstream Rework Recovery** | Transactional invalidation of `Human Review` descendants (`Blocked` with explicit `upstream_rework_stale` or auto-requeue per `P4-DEC-003`) | Ignoring downstream tasks and relying on human memory | Prevents shipping an APK or approving a milestone built on a rejected upstream commit. |

---

## 20. Open Design Decisions (Owner Decision Register)

The following narrowly scoped architectural decisions require **Human System Owner** approval before Phase 4 implementation begins. None have been self-approved.

| Decision ID | Problem | Available Options | Pros & Cons | Recommended Option | Compatibility & Risks | Blocked Until Decided |
|---|---|---|---|---|---|---|
| **P4-DEC-001** | **Schema versioning for additive `TASKS.json` fields** (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`) | **A:** Keep `schema_version: "1.0"` with optional fields.<br>**B:** Accept both `"1.0"` and `"1.1"`, requiring `"1.1"` when Phase 4 fields are used. | **A:** Simpler; zero version branching, but `"1.0"` docs differ in features.<br>**B:** Explicit capability signaling and stricter contract governance, with trivial union check. | **Option B** (accept `"1.0"` unchanged; `"1.1"` enables Phase 4 optional fields) | 100% backward-compatible with all existing `"1.0"` specs; low risk. | `P4-T01` (Contract schema & validator extensions) |
| **P4-DEC-002** | **Git commit strategy when an upstream task in `Human Review` is rejected for rework** | **A:** Forward-rework commit on `feat/<feature-id>` (worker sees current `HEAD` + `human_feedback` and commits fix on top).<br>**B:** Auto-`git revert` the rejected commit if it is the tip (or fail closed if non-tip), then rework from clean base. | **A:** Works even when `T02` committed after `T01`; preserves full Git history; worker fixes existing code directly.<br>**B:** Cleaner isolation for single-task tip rework, but fails/conflicts whenever another task committed after `T01`. | **Option A** (forward-rework commit on `feat/<feature-id>`, preserving `before_task_ref = HEAD` at rework start and recording `superseded_commit_sha` in audit) | Preserves append-only commit provenance; risk of residual bad edits if worker forgets to delete dead files (mitigated by Static Check + Human Review). | `P4-T07` (Rework Git & downstream invalidation) |
| **P4-DEC-003** | **Target state for stale downstream tasks (`Human Review`) invalidated by upstream rework under `milestone_only`** | **A:** Transition stale descendants to `Blocked` (`task.invalidated_by_upstream_rework`) requiring explicit operator re-queue or new spec revision (zero schema migration).<br>**B:** Add a new `attempt_kind = 'upstream_rework_revalidation'` via additive `migrations/0009` and reset stale descendants directly to `Ready` (waiting on upstream). | **A:** Zero DB migrations; maximally conservative human control; preserves `ALLOWED_TASK_TRANSITIONS` verbatim.<br>**B:** Smoother automated re-run of downstream tasks under `milestone_only`, but requires additive `migrations/0009` and careful budget-cycle rules. | **Option A** for Phase 4 initial rollout (zero schema migration, explicit human control); evaluate Option B later if `milestone_only` churn justifies it. | Option A requires zero schema changes and zero risk to `migrations/0001`–`0008`; slightly more operator clicks on rare `milestone_only` upstream rejections. | `P4-T07` (Downstream rework invalidation) |
| **P4-DEC-004** | **Default stop policy for `factory run feature` (`FeatureWorkflowRunner`)** | **A:** Always stop on the first task entering `Human Review` under `per_task` (even if an independent sibling task is `Ready`).<br>**B:** Under `per_task`, drain all independent `Ready` tasks (e.g., `T01` and `T02`) into `Human Review` up to `--max-steps` so the human can review them in one batch, then stop. | **A:** Strictest 1-by-1 human pace.<br>**B:** Higher throughput on independent branches (`T01` + `T02`) while still honoring `per_task` (neither unlocks dependents before approval); supports `--stop-on-review` flag for Option A behavior. | **Option B** with explicit `--stop-on-review` flag (default `--max-steps 10`) | Zero governance bypass (`per_task` still blocks all dependents until human approves); higher operator ergonomics. | `P4-T11` (`FeatureWorkflowRunner` implementation) |
| **P4-DEC-005** | **Scope of `TaskOutputManifest` persistence** | **A:** Persist in existing immutable `audit_events` (`task.output_manifest.recorded`) + existing `product_artifacts` (`asset_ref`, `unity_scene`, `unity_prefab`, `source_ref`) — zero schema migration.<br>**B:** Add dedicated `task_output_manifests` table (`migrations/0009`). | **A:** Zero DB migration, immediate reuse of `migrations/0001` & `0005` immutability triggers.<br>**B:** Stronger relational SQL querying across manifests, at cost of new migration + rollout gate. | **Option A** (zero new schema tables; reuse `audit_events` + `product_artifacts`) | Zero schema risk; fully auditable; can promote to a dedicated table later if cross-feature analytics demand it. | `P4-T09` (Task output manifest & artifact registration) |
| **P4-DEC-006** | **iOS Build Provenance Parity (`runtime.ts:537,584`) timing** | **A:** Include in Phase 4 implementation backlog (Stage 3/5) alongside Android.<br>**B:** Defer until a macOS/Xcode build runner is provisioned. | **A:** Eliminates last hardcoded `gitCommitSha: null` immediately via unit-testable `verifyWorktreeSourceProvenance` reuse.<br>**B:** Slightly smaller Phase 4 diff, leaves known null-SHA inconsistency in `runtime.ts`. | **Option A** (small `S`-complexity fix, unit-testable without macOS) | Zero impact on Android builds; eliminates known provenance debt cleanly. | `P4-T10` (Build profile & provenance parity) |

---

## 21. Human Approval Requirements

This architecture document is **`PROPOSED — Pending Human System Owner Approval`**. Before any Phase 4 runtime code, schema changes, or integration runs may begin, the Human System Owner must explicitly:

1. **Approve or request changes** to this Phase 4 architecture proposal (`PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md`).
2. **Resolve Open Design Decisions** `P4-DEC-001` through `P4-DEC-006`.
3. **Authorize the Phase 4 Implementation Backlog** ([../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md)) on a per-stage or per-task basis.
4. **Separately authorize** any future database rollout (including `P3H-001-F03` preflight/deployment) and the final deferred integrated end-to-end runtime verification milestone once implementation is complete.
