# Phase 4 — Multi-Task Production Workflow Architecture (v0.2)

> **Task ID:** `P4-DESIGN-001-V0.2`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Revision Date (UTC):** `2026-11-23`  
> **Scope:** Phase 4 Architecture Design Only (Zero runtime, schema, database, Unity, or provider changes authorized by this document)  
> **Authoritative Parent Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Approved Completion Contract:** [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md) (`APPROVED — Human System Owner`, Model A + F03 Option 1)  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md) *(preserved unchanged)*  
> **Previous Draft:** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md) *(returned `CHANGES_REQUIRED` with findings `P4-F01`–`P4-F05`; preserved unchanged as historical draft)*  
> **Companion Backlog:** [PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md)

---

## 1. Version History & Formal Review Corrections (`P4-F01`–`P4-F05`)

| Version | Status | Summary |
|---|---|---|
| `v0.1` ([PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md)) | `CHANGES_REQUIRED` (historical draft, preserved unchanged) | Initial Phase 4 multi-task design based on source audit. Human System Owner review identified five architectural defects (`P4-F01`–`P4-F05`). |
| `v0.2` (this document) | `PROPOSED — Pending Human System Owner Approval` (2026-11-23) | Incorporates source-verified corrections for all five review findings (`P4-F01`–`P4-F05`), updates all six owner decisions (`P4-DEC-001`–`P4-DEC-006`), harmonizes PostgreSQL lock ordering and external-I/O TOCTOU boundaries, eliminates unsupported `Blocked -> Ready` recovery assumptions, and aligns the representative feature walkthrough and backlog v0.2. |

### Summary of Formal Review Findings Addressed in v0.2

- **`P4-F01` (P0 — Git Worktree Affinity & Checkout Ownership):** Replaced lease-only branch serialization with a **Feature Branch Worktree Affinity & Fenced Checkout Handoff Contract** grounded in live `git worktree list --porcelain` inspection (`git-runner.ts:252-301`) and sticky slot affinity with verified `git switch --detach HEAD` handoff (Section 6.2 & Section 8.2).
- **`P4-F02` (P0 — Unreviewed Commit Contamination):** Separated **Logical DAG Dependency** (`depends_on`) from **Source Commit Ancestry / Review Contamination** (`git merge-base --is-ancestor`). Revised `per_task` default stop policy (`P4-DEC-004 Option A`) to block subsequent same-branch tasks whenever an unapproved commit exists in `Human Review`, and extended `milestone_only` rework invalidation to cover the full union `DAG_Descendants ∪ Git_Ancestry_Descendants` (Section 5.2, Section 8.3 & Section 9.3).
- **`P4-F03` (P0 — Unsafe Rollback After Lease Release):** Verified that existing `FixedWorktreeManager.rollbackFailedTaskToBeforeRef()` (`manager.ts:1341`) requires zero holding leases (`WT_ACTIVE_LEASE_BLOCKS_OP`), creating an unprotected race if a lease is released prior to cleanup. Designed a **Fenced Worktree Cleanup and Retry Contract** (`rollbackFailedTaskUnderFencedLease`) that retains exclusive fenced lease ownership during rollback, verifies clean state at exact `before_task_ref`, persists `Failed -> Ready` (`compile_retry`) only after clean verification, and releases leases last (Section 8.5).
- **`P4-F04` (P0 — PostgreSQL Lock Ordering & External I/O TOCTOU):** Completed a full 13-path source-backed lock-order audit proving existing lock-order inversions in `DagScheduler.startClaimedTask()` (`scheduler.ts:785-806`) and `ArtifactsReleaseRepository.recordVerifiedBuildAndArtifact()` (`artifacts-release.ts:512-980`). Established one unified 9-tier canonical lock order, added explicit pre/post-operation revalidation for external Git/Unity/signing I/O without holding DB transactions open across long external commands, and replaced absolute deadlock-freedom claims with qualified verification and bounded retry policies (Section 10).
- **`P4-F05` (P1 — Stale Downstream Task Recovery Contract):** Verified from `ALLOWED_TASK_TRANSITIONS` (`workflow/types.ts:25-34`) and Approved Architecture v1.0 §7 that `Blocked` is strictly terminal (`Blocked: []`), and that `task_attempts.source_review_action_id` is `UNIQUE` (`migrations/0001:218`). Removed all unsupported `Blocked -> operator re-queue` assumptions, defined legal per-state handling across all 8 task states, and evaluated three implementable recovery options (Option A terminal `Blocked` + new immutable spec revision; Option B new `Blocked -> Ready` transition requiring Architecture Change Request + migration; Option C explicit human-authorized `--cascade-rework` reusing lawful `Human Review -> Ready`) under revised `P4-DEC-003` (Section 9.3–9.4 & Section 20).

---

## 2. Executive Summary, Goals, Invariants & Non-Goals

### Executive Summary
Phase 3 verified single-task execution against real PostgreSQL, Git worktrees, Antigravity MCP, Unity `6000.3.28f1`, and Android Development APK pipelines. Phase 4 evolves the Factory to coordinate a complete multi-task Unity game feature from one approved immutable specification revision while reusing existing `@game-factory/core`, `@game-factory/worker`, `@game-factory/integration-unity`, and `@game-factory/integration-assets` foundations.

### Architecture Goals
- Coordinate multi-task DAG production (Asset Pipeline, Codex `core_complex`, Antigravity `small_local`, Unity Editor Builder scene assembly, and `ci_build` Android builds) with **0 Control Plane LLM tokens** (`ADR-01`).
- Guarantee Git checkout safety across 1–2 fixed worktree slots while preserving Unity `Library/` caches and safe cross-feature parallelism (`P4-F01`, `ADR-07`).
- Prevent unreviewed or rejected commits on a shared feature branch from silently contaminating subsequent tasks, artifacts, or feature completion (`P4-F02`, `ADR-11`).
- Keep exclusive fenced ownership across compile-retry rollback so no competing worker can observe or overwrite a worktree mid-cleanup (`P4-F03`).
- Harmonize PostgreSQL lock ordering, close F05 read-snapshot skew, and guard external Git/FS/Unity/signing I/O boundaries (`P4-F04`, `ADR P3H-001 v1.1`).
- Provide lawful, state-machine-compliant recovery for stale downstream tasks and crashed workers (`P4-F05`, `P4-D07`).

### Core Phase 4 Safety Invariants
1. **No branch checked out in two worktrees simultaneously** (`P4-F01`).
2. **No two concurrent writers for one feature** (`P4-F01`, `P4-D03`).
3. **No unsafe worktree switch or rollback during active Unity execution** (`P4-F01`, `P4-F03`).
4. **No task on `feat/<feature-id>` consumes an unapproved commit in `per_task` mode, and no stale/contaminated task or artifact can pass completion under `milestone_only`** (`P4-F02`).
5. **No slot reuse during worktree cleanup/rollback; recovery diffs always precede destructive cleanup** (`P4-F03`).
6. **No unsupported state transition (`Blocked: []` and `Completed: []` remain terminal on a given `spec_revision_id` unless an explicit Architecture Change Request approves otherwise)** (`P4-F05`).
7. **No persisted feature finalization (`features.status = 'completed'`, `feature_finalizations`, `completed_at`); Model A + F03 remain authoritative** (`ADR P3H-001 v1.1`).

### Explicit Non-Goals
- No autonomous LLM orchestrator or LLM task reclassification (`ADR-01`, `ADR-06`).
- No automated gameplay QA, test runners, or automated test screenshots/videos (`ADR-04`, `ADR-12`).
- No direct `.unity`/`.prefab`/`.meta` YAML editing (`ADR-08`, `ADR-10`).
- No multi-engine runtime implementation (`ADR-02`).
- No automatic Git history rewriting (`git reset --hard` past committed history or `git push --force`) or silent revocation of immutable human approvals.
- No one-permanent-worktree-per-feature expansion (strictly 1–2 fixed slots per project per `ADR-07`).
- No runtime implementation, schema migration, or live execution during `P4-DESIGN-001-V0.2`.

---

## 3. Existing Architectural Constraints

Phase 4 strictly inherits:
- **Approved Architecture v1.0 (`ADR-01`–`ADR-12`)**: Unity-first, 0-LLM Control Plane, three-stage production plane, no automated gameplay QA, single-worker conditional routing, stateless workers with 1–2 fixed worktrees, Editor API/Builder-only scene/prefab authoring, bounded retries/budgets, mandatory human spec/task/release approvals.
- **Approved ADR P3H-001 v1.1 (2026-11-23)**: Model A Computed Feature Completion (`WorkflowEngine.checkFeatureCompletionEligibility()`), F03 exact active immutable revision fail-closed (`feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === specRevisionId`), F04 no authoritative persisted feature completion timestamp, F05 mandatory mutation-boundary concurrency safeguards.
- **Immutable Migrations (`migrations/0001`–`0008`)**: Historical migrations and immutability triggers (`factory_prevent_mutation()`) remain untouched.

---

## 4. High-Level Component Architecture

```mermaid
flowchart TB
  subgraph CLI["CLI & Operator Interface (apps/cli — 0 LLM)"]
    CMD_RUN["factory run feature (P4-T11)<br/>Bounded loop · conservative per_task stop"]
    CMD_REV["factory review (P4-T07, P4-T12)<br/>Exact replay · DAG + Git-ancestry invalidation"]
    CMD_REC["factory recover / lease clear / rollback / merge (P4-T14)<br/>Fenced recovery & Option A merge"]
    CMD_STAT["factory status / tasks / builds / costs (REUSED + P4-T13)"]
  end

  subgraph CP["Deterministic Control Plane (packages/core — 0 LLM)"]
    RUNNER["FeatureWorkflowRunner (P4-T11)<br/>Unreviewed-exposure check + stop policy"]
    SCHED["DagScheduler (P4-T03)<br/>Tx dep check · feature_branch lease · Git slot affinity"]
    ROUTER["RuleBasedTaskDispatcher & Router (P4-T06, P4-T12)<br/>Provider preflight · crash-safe catch"]
    WF["WorkflowEngine & SpecGovernance (P4-T02, P4-T07)<br/>REPEATABLE READ snapshots · canonical lock order"]
    REC["WorkflowRecoveryService (P4-T06)<br/>Fenced cleanup · commit SHA reconcile · orphan block"]
    CTX["StatelessTaskPacketBuilder (P4-T08)<br/>Writable scope + read-only upstreamContext"]
    WT["FixedWorktreeManager & Guardrails (P4-T03..T05)<br/>Checkout inspector · fenced rollback · ancestry check"]
    COMP["Model A Computed Completion (REUSED + P4-T02)<br/>Snapshot reads + locked mutation revalidation"]
  end

  subgraph WORKERS["Stateless Production Workers & Integrations"]
    ASSET["ZeroLlmAssetPipeline (P4-T10)<br/>Per-task asset_ids + output manifest"]
    AGY["AntigravitySmallLocalExecutor (REUSED)"]
    CDX["CodexCoreComplexExecutor (REUSED)"]
    UNITY["UnityCliAdapter & Android/iOS Pipelines (P4-T10)<br/>Per-task scene_job + build_profile + provenance"]
  end

  subgraph DATA["Persistence & Isolation"]
    PG[("PostgreSQL (0001..0008)<br/>Unified 9-tier lock order")]
    GIT[("Git Fixed Worktrees (slot-1..slot-2)<br/>Sticky affinity · verified detach handoff · Library/")]
    STORE[("Content-Addressed Artifact Store")]
  end

  CMD_RUN --> RUNNER --> ROUTER
  CMD_REV --> WF
  CMD_REC --> REC
  CMD_STAT --> COMP
  RUNNER --> SCHED --> WF --> PG
  SCHED --> WT
  ROUTER --> ASSET & AGY & CDX & UNITY & WT
  CTX --> AGY & CDX
  REC --> WF & WT
  WT --> GIT
  UNITY --> STORE
  COMP --> PG
```

---

## 5. Multi-Task DAG Contract & Source Ancestry Separation (`P4-D01`, `P4-F02`)

### 5.1. Structural DAG Invariants (Reused + Extended)
- **Stable Task IDs & Structural Validation:** Preserves `schemas/tasks.schema.json`, `validateDependencyGraph()` (`packages/contracts/src/validators/dag.ts:19-154`), and `validateTasksDocument()` (`tasks.ts:407-1035`) for duplicate IDs, self-edges, duplicate dependencies, missing dependencies, 3-color DFS cycles, and deterministic topological order `(priority ASC, topologicalIndex ASC, taskKey ASC, id ASC)` (`dag-evaluator.ts:19-108`).
- **Additive Optional Task Fields (per `P4-DEC-001`):** `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile` (Section 14).

### 5.2. Logical DAG Dependencies vs. Git Source Commit Ancestry (`P4-F02`)
Under Option A (one linear branch `feat/<feature-id>` per feature), Phase 4 **explicitly distinguishes two separate dependency relations** and never conflates them:

| Dimension | Logical DAG Dependency (`depends_on`) | Source Ancestry / Review Contamination |
|---|---|---|
| **Definition** | Declared in `TASKS.json.tasks[*].depends_on`, persisted in `task_dependencies`. | Established by Git commit topology (`git merge-base --is-ancestor C_u C_x`) on `feat/<feature-id>` whenever task `X` starts from or commits on top of a branch `HEAD` containing task `U`'s commit `C_u`. |
| **Example** | `T01 -> T03` (UI depends on Gameplay C# interface). | `T01` (`C1`, pending review) and `T02` (Visual Assets, `depends_on: []`). If `T02` commits `C2` on top of `C1` (`C0 -> C1 -> C2`), `T02` has **no DAG dependency** on `T01`, yet `C2` **has Git ancestry dependency** on `C1`. |
| **Impact if `T01` Rejected** | `T03` (and `T04`, `T05`) are **DAG descendants** of `T01`. | `T02` (and any asset/scene/APK built at `C2`) is a **Git-ancestry descendant** of `C1` and is contaminated by `T01`'s rejected source commit! |
| **Control Plane Rule** | Enforced by `evaluateDagSchedule()`, `markTaskReady()`, and `scheduleNextTask()`. | Enforced by the **Unreviewed Source Commit Exposure Contract** (Section 8.3 & Section 9.3). |

### 5.3. Task Readiness & Eligibility Conditions
A task `T` in `Created` (for promotion) or `Ready` (for claiming) is eligible to execute if and only if **all** of the following hold atomically:
1. **Exact Active Approved Spec Revision (F03):** `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === T.specRevisionId` with matching `(specRevision, snapshotHash)` and approved `spec_approvals` row.
2. **All Direct DAG Upstreams Releasable:** Every `U ∈ depends_on(T)` satisfies `evaluateDependencyReleaseEligibility(U, reviewGateMode).dependencyReleasable === true`.
3. **Unreviewed Source Commit Exposure Policy Satisfied (`P4-F02`):**
   - Under **`per_task`**: Zero tasks `P` in the active spec revision hold an unapproved commit on `feat/<feature-id>` (i.e., no task `P` with `P.latestCommitSha !== null && P.currentState !== "Completed"` exists).
   - Under **`milestone_only`**: Zero tasks `P` in the active spec revision are currently in `Ready`/`Running`/`Static Check`/`Failed` **after** having previously committed a rejected attempt (`rework` in progress with un-superseded rejected commit), and zero milestone/end-of-feature tasks hold an unapproved commit blocking downstream progression.
4. **No Failed/Blocked Upstream Dependency:** Any `U ∈ depends_on(T)` in `Failed` or `Blocked` keeps `T` in `Created` (no `Created -> Failed` edge) with explicit `blockedByUpstreamTaskKeys` diagnostics.
5. **Worktree Checkout Ownership & Source Lineage Verified (`P4-F01`, `P4-F02`):** Target slot owns (or cleanly acquires via fenced handoff) checkout of `feat/<feature-id>`, and every committed DAG upstream `U.latestCommitSha` is a verified Git ancestor of `HEAD`.

---

## 6. Deterministic Scheduling & Worktree Slot Affinity (`P4-D02`, `P4-F01`)

### 6.1. Ready-Task Discovery & Atomic Claiming
1. **Expiry Sweep:** `ResourceLeaseManager.sweepExpiredLeases(projectId, actor)` moves expired `active` leases to `recovery_blocked` (never silently freeing slots).
2. **In-Transaction Promotion:** `WorkflowEngine.markTaskReady()` verifies exact active spec approval AND locks direct upstream rows (`FOR SHARE`) to verify `dependencyReleasable === true` before `Created -> Ready`.
3. **Atomic Multi-Resource Claim (`DagScheduler.scheduleNextTask()`):** Inside one transaction following the unified 9-tier lock order (Section 10.2), the scheduler:
   - Acquires global concurrency advisory lock (`Tier 1`) and verifies `globalHolding.length < globalMaxConcurrency`.
   - Locks `features (SHARE) -> spec_revisions (SHARE) -> spec_approvals (SHARE) -> tasks [all revision tasks ORDER BY id ASC] (SHARE)`.
   - Evaluates **both** direct DAG dependencies AND the **Unreviewed Source Commit Exposure Rule** (`P4-F02`) on locked task rows.
   - Resolves the eligible slot using the **Worktree Affinity & Checkout Ownership Contract** (Section 6.2 below).
   - Acquires **both** the exclusive slot lease (`unity_editor` / `worktree_slot`) AND the exclusive `feature_branch` lease (`resource_type = 'feature_branch'`, `resource_key = '<projectId>:<featureRecordId>'`) atomically inside the same transaction with monotonic fencing tokens.

### 6.2. Feature Branch Worktree Affinity & Checkout Ownership Contract (`P4-F01`)

**Verified Source Root Cause:**
- `FixedWorktreeManager.ensureSlotInitialized()` (`manager.ts:650-653`) creates slots in `--detach` mode.
- `FixedWorktreeManager.prepareTaskOnFeatureBranch()` (`manager.ts:730-752`) runs `git switch feat/<feature-id>` and **leaves the branch checked out in that slot** after lease release.
- `DagScheduler.scheduleNextTask()` (`scheduler.ts:578-585`) picks `chosenSlotId` from `resource_leases` without inspecting live Git worktree checkout ownership. In a 2-slot project, releasing `slot-1`'s lease leaves `feat/<feature-id>` checked out in `slot-1`; if `slot-2` is later chosen, `git switch feat/<feature-id>` fails (`fatal: 'feat/<feature-id>' is already used by worktree at .../slot-1`).

**Evaluated Approaches:**
- **Option A — Pure Sticky Feature-to-Slot Affinity:** Once `feat/<feature-id>` is checked out in `slot-1`, the feature can *never* move to `slot-2` even if `slot-1` is busy with another feature or `recovery_blocked`, reducing 2-slot utilization when another feature occupies `slot-1`.
- **Option B — Eager Detach After Every Task:** Running `git switch --detach HEAD` after every task frees the branch name but causes unnecessary checkout churn and still fails to protect against a crash before detach.
- **Recommended Hybrid Contract — Sticky Affinity First + Controlled Fenced Checkout Handoff:**
  1. **Git Porcelain Ground Truth (Never Rely Solely on DB Leases):** Introduce `WorktreeCheckoutInspector.inspectBranchCheckouts(repoRoot)` wrapping `git worktree list --porcelain` + `parseWorktreeListPorcelain()` (`git-runner.ts:252-301`). This returns the live authoritative map `branchName -> owningWorktreePath (slotId | primaryRepo)`.
  2. **Deterministic Slot Selection Policy (for Feature `F`, Branch `B = feat/<feature-id>`):**
     - **Rule 1 (Primary Repo Conflict — Fail Closed):** If `B` is checked out in the **primary repository root**, refuse scheduling immediately (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`, zero slot claim, operator must switch primary repo back to `main`).
     - **Rule 2 (Sticky Affinity — Preferred Path):** If `B` is already checked out in fixed slot `slot-k` (`slot-1` or `slot-2`):
       - If `slot-k` has **no holding lease** (`active` or `recovery_blocked`), pin `chosenSlotId = slot-k`. Zero branch switch, warm Unity `Library/` cache preserved!
       - If `slot-k` has an **`active` lease** (e.g., running another feature or recovery), return `slots_busy` (never try to check out `B` in the other slot).
       - If `slot-k` has a **`recovery_blocked` lease**, return `blocked_for_recovery` (never move `B` off a slot that may have a crashed worker, dirty uncommitted work, or live Unity.exe!).
     - **Rule 3 (Unchecked-Out Branch — Free Slot Selection):** If `B` is **not** checked out in any worktree:
       - Prefer a free slot currently in **detached HEAD** state (zero displacement needed).
       - If every free slot currently has some *other* idle feature's branch `B_other` checked out, select a clean, idle, unleased slot `slot-k` and execute **Controlled Fenced Branch Release (Detach Handoff)** before switching to `B`:
         1. Confirm `slot-k` has zero holding leases (`active`/`recovery_blocked`) and `B_other` has zero holding `feature_branch` leases.
         2. Acquire the `slot-k` execution lease (fenced) **and** verify `#assertNoActiveUnity(slot-k)` AND `#assertCleanWorktree(slot-k)` (if dirty or Unity active, abort handoff fail-closed without mutating `slot-k` and preserve dirty evidence!).
         3. Execute `git switch --detach HEAD` inside `slot-k` (preserves `Library/` cache intact; releases `refs/heads/B_other` from Git's checkout table; never deletes branch `B_other`!).
         4. Re-verify via `git worktree list --porcelain` that `B` is unowned and `slot-k` is detached, then run `git switch B` (or `switch -c B baseBranch`).
     - **Rule 4 (Explicit Moving of `B` from Idle `slot-1` to `slot-2` — Controlled Handoff):** Allowed **only** if `slot-1` is unleased, clean (`git status` clean), zero active Unity processes, AND the orchestrator acquires a short fenced handoff lease on `slot-1` to execute `git switch --detach HEAD`, releases `slot-1`, and only then claims `slot-2` for `B`. In normal operation, **Rule 2 (Sticky Affinity)** avoids unnecessary handoffs entirely so `slot-1`'s `Library/` cache stays hot for `F`.
  3. **Mandatory Pre-Switch Guard in `prepareTaskOnFeatureBranch()`:** Even after `DagScheduler` selects `chosenSlotId`, `FixedWorktreeManager.prepareTaskOnFeatureBranch()` MUST re-verify `git worktree list --porcelain` under active fenced `slot` + `feature_branch` leases before calling `git switch`. If any *other* worktree owns `B`, fail closed with `WT_BRANCH_CHECKED_OUT_ELSEWHERE` (never use `--ignore-other-worktrees`).
  4. **Restart & Crash Resilience:** Because live `git worktree list --porcelain` is authoritative, scheduler restarts automatically rediscover exact branch-to-slot ownership regardless of any stale in-memory or optional DB hint.

### 6.3. Required Worktree Affinity Scenarios (`P4-F01`)

| # | Scenario | Deterministic Behavior |
|---|---|---|
| 1 | **Same feature, sequential tasks, same slot** | `T01` runs on `slot-1` (`feat/stall` checked out). Lease released. `T02` queries `git worktree list --porcelain` → sees `feat/stall` on idle `slot-1` → Rule 2 pins `slot-1`. Zero branch switch; warm `Library/` reused. |
| 2 | **Same feature, task scheduled after lease release while `slot-1` stays idle** | Same as #1: `slot-1` still owns checkout of `feat/stall`; Rule 2 selects `slot-1` even if `slot-2` is also idle. No `slot-2` checkout error ever occurs. |
| 3 | **Two different features running in parallel across 2 slots** | Feature A (`feat/stall`) pinned to `slot-1` (`L_slot1` + `L_branchA`). Feature B (`feat/shop`) sees `slot-1` leased, `feat/shop` unowned, `slot-2` free/detached → claims `slot-2` (`L_slot2` + `L_branchB`). Both run concurrently with isolated worktrees and `Library/` caches. |
| 4 | **Branch checkout conflict detected before worker execution** | Operator manually ran `git switch feat/stall` in primary repo (or `slot-2` unexpectedly holds `feat/stall`). Pre-claim inspector & `prepareTaskOnFeatureBranch` detect foreign owner via `git worktree list --porcelain` → fail closed (`WT_BRANCH_CHECKED_OUT_ELSEWHERE`) **before** starting any LLM/Unity worker. |
| 5 | **Crash while handing off checkout ownership** | Process dies mid-handoff while holding fenced handoff lease on `slot-1`: lease expires → `recovery_blocked`; neither `slot-1` nor `slot-2` can touch `feat/stall` until `WorkflowRecoveryService` verifies PID & Unity dead, inspects `git worktree list --porcelain`, and clears the lease cleanly. |
| 6 | **Scheduler restart with stale slot-affinity metadata** | Optional advisory DB/log metadata said `slot-2`, but live `git worktree list --porcelain` shows `feat/stall` is on `slot-1`. Live Git ground truth overrides stale metadata; Rule 2 pins `slot-1` cleanly. |

---

## 7. Worker Routing & `FeatureWorkflowRunner` Semantics (`P4-D02`, `P4-F02`)

### 7.1. Deterministic 0-LLM Routing Table (Preserved)
Preserves the exact 1:1 routing rules in `packages/core/src/dispatcher/router.ts:22-64` and `packages/worker/src/prompts/model-tiering.ts:23-111`:
- `("asset", "deterministic", "asset_script")` → `ROUTE_ASSET_SCRIPT` → `ZeroLlmAssetPipeline` (`0 LLM`)
- `("build", "deterministic", "ci_build")` → `ROUTE_CI_BUILD` → `createCiBuildDispatchPort` (`0 LLM`)
- `("code_scene", "small_local", "antigravity")` → `ROUTE_SMALL_LOCAL_ANTIGRAVITY` → `AntigravitySmallLocalExecutor` (direct MCP; zero Codex pre-planning)
- `("code_scene", "core_complex", "codex")` → `ROUTE_CORE_COMPLEX_CODEX` → `CodexCoreComplexExecutor` (end-to-end; zero Antigravity chaining)
- Unknown/mismatched/unconfigured → `ROUTE_*_BLOCKED` fail-closed (never silently falls back to Codex).
- **Pre-Claim Provider Preflight:** Before acquiring any lease or transitioning `Ready -> Running`, verify Antigravity MCP handshake (`inspectCapabilities()`), Codex model/secret resolvability, or Unity/Android toolchain presence. On transient outage, return `STOPPED_ON_PROVIDER_UNAVAILABLE` with task remaining `Ready`.

### 7.2. Revised `FeatureWorkflowRunner` Stop Policy (`P4-F02`, `P4-DEC-004`)
Exposed via `factory run feature --project <key> --feature <id> --revision <rev> --hash <sha> --actor <actor> --commit [--max-steps N] [--stop-on-review]`:

1. **Pre-Cycle Safety Check:** Refuse to start if any `recovery_blocked` lease, orphaned `Running`/`Static Check` task, or invalid checkout state exists on the feature.
2. **Conservative Default Under `per_task` (`P4-DEC-004 Option A` — Revised Default):**
   - Execute at most one task into `Human Review`, then **STOP immediately (`STOPPED_AWAITING_HUMAN_REVIEW`)** whenever any committed task on `feat/<feature-id>` is pending `Human Review` — **even if DAG-independent sibling tasks (`T02`) are `Ready`**.
   - Rationale (`P4-F02`): Prevents `T02` from committing on top of `T01`'s unapproved commit `C1` on the shared linear feature branch.
   - Safe cross-feature parallelism remains fully supported across `slot-1` and `slot-2` on separate feature branches (`feat/feature-a`, `feat/feature-b`).
3. **Progression Under `milestone_only`:**
   - Non-milestone tasks that pass Static Check (`Human Review`, `staticCheckStatus = 'pass'`) unlock subsequent tasks up to `--max-steps` (default `10`, hard ceiling `50`) until a `milestone: true` or `end_of_feature: true` task enters `Human Review` (`STOPPED_AWAITING_HUMAN_REVIEW`), a task blocks (`STOPPED_ON_BLOCKED_TASK`), a provider is unavailable (`STOPPED_ON_PROVIDER_UNAVAILABLE`), slots are busy (`STOPPED_ON_SLOTS_BUSY`), or the feature reaches `FEATURE_ELIGIBLE_FOR_COMPLETION`.
   - Passing `--stop-on-review` overrides `milestone_only` to stop on every `Human Review` entry when operators want step-by-step inspection.
4. **Compile-Retry Loop:** If a step returns `RETRY_SCHEDULED` (only after fenced rollback verified clean worktree per Section 8.5), the runner may continue to execute the bounded `compile_retry` attempt within `--max-steps`.
5. **Cross-Project Fairness:** `evaluateResourceAwareSchedulePlan()` (`packages/core/src/cost/resource-scheduler.ts:48`) is wired for multi-project scheduling with feature-branch exclusivity and anti-starvation fairness `(priority ASC, lastDispatchedAt ASC NULLS FIRST, projectId ASC, taskKey ASC)`.

---

## 8. Worktree, Source Integration & Fenced Rollback (`P4-D03`, `P4-F01`, `P4-F02`, `P4-F03`)

### 8.1. Intra-Feature Serialization
Multiple workers **SHALL NOT** write concurrently to the same game feature. Every execution on feature `F` acquires both an exclusive `slot` lease (`slot-1` or `slot-2`) AND an exclusive `feature_branch` lease (`<projectId>:<featureRecordId>`), combined with live Git checkout affinity verification (Section 6.2).

### 8.2. Inter-Task Source Lineage & Read-Only Upstream Context
1. **Commit Lineage Verification:** Before recording `before_task_ref = HEAD` in `prepareTaskOnFeatureBranch()` and before `ci_build`, verify via `git merge-base --is-ancestor <sha> HEAD`:
   - **Required Dependency Ancestry:** Every direct DAG upstream `U ∈ depends_on(T)` with `U.latestCommitSha !== null` MUST be an ancestor of `HEAD` (`WT_STALE_DEPENDENCY_LINEAGE` if missing).
   - **Rejected/Stale Ancestry Guard (`P4-F02`):** No un-reworked rejected attempt commit or invalidated task commit may be present as an unresolved blocker on `HEAD`; if an upstream rejection is in progress, refuse execution fail-closed (`WT_CONTAMINATED_SOURCE_LINEAGE`).
2. **Read-Only Upstream Context Handoff:** `StatelessTaskPacketBuilder` injects bounded `upstreamContext` (upstream commit SHAs, declared/actual output paths, extracted C# interface signatures from `context_from` and `read_only_scope`, capped `TECH_SPEC.md` excerpts) into `StatelessTaskPacket` while keeping writable `allowedPaths` strictly equal to `task.scope`. `ScopeDiffGuardrails` rejects any write outside `task.scope`.

### 8.3. Unreviewed Source Commit Exposure Contract (`P4-F02`)

Addressing all 10 required governance questions:

| # | Question | Authoritative v0.2 Contract Rule |
|---|---|---|
| 1 | **Can `T02` start while `T01`'s commit `C1` is pending Human Review?** | **Under `per_task`: NO** (`P4-DEC-004 Option A`). No task may start on `feat/<feature-id>` while `C1` is unapproved. **Under `milestone_only`: YES** only if `T01` is non-milestone, passed Static Check (`staticCheckStatus = 'pass'`), and is not under rework. |
| 2 | **Does the answer differ between `per_task` and `milestone_only`?** | **Yes.** `per_task` blocks same-branch exposure to unapproved commits by construction. `milestone_only` permits non-milestone progression per Approved Architecture v1.0, backed by mandatory Git-ancestry contamination tracking on rejection. |
| 3 | **What happens if `T01` is rejected after `T02` has committed (`C0 -> C1 -> C2`)?** | `WorkflowEngine.rejectTaskForRework()` computes `Contaminated_Set(T01) = DAG_Descendants(T01) ∪ Git_Ancestry_Descendants(T01)` — which includes DAG-independent `T02` because `C1` is an ancestor of `C2` — and applies the Stale Downstream Task Recovery Contract (Section 9.3). |
| 4 | **How are affected tasks discovered by Git ancestry?** | Deterministically from persisted `task_attempts.before_task_ref`, `task_attempts.commit_sha`, `tasks.latest_commit_sha`, and `build_records.git_commit_sha` / `product_artifacts.git_commit_sha`, verified via `git merge-base --is-ancestor <C_rejected> <candidateSha>` on the isolated worktree (and conservatively via commit-timestamp/sequence fallback if a task ran after `C_rejected` on the same feature branch). |
| 5 | **How are impacted attempts and output manifests invalidated?** | Immutable `review_actions`, `task_attempts`, `audit_events`, and `product_artifacts` are **never mutated or deleted**. Instead, atomic `task.invalidated_by_upstream_rework` audit events record `{ contaminatedTaskId, contaminatedAttemptId, contaminatedCommitSha, invalidatedArtifactIds, causeUpstreamTaskId, causeReviewActionId }`, marking those outputs **non-current / contaminated** for all downstream gates. |
| 6 | **What if `T02` is still `Running` or `Static Check`?** | **Fail closed (`WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`):** refuse `T01` rejection until `T02` finishes or is reconciled/recovered. Never invalidate beneath an active Unity/LLM worker. |
| 7 | **What if `T02` is already in `Human Review`?** | Handled by the legal Stale Task Recovery Contract (Section 9.3 & `P4-DEC-003`): invalidated atomically inside `rejectTaskForRework()` so `T02` **cannot** be approved stale. |
| 8 | **What if `T02` is already `Completed`?** | **Fail closed (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`):** immutable human approval on `T02` is never silently revoked (`ALLOWED_TASK_TRANSITIONS.Completed = []`). Operator must create and approve a new immutable `spec_revision`. |
| 9 | **What if `T02` generated Unity assets, scenes, or an APK?** | Any `product_artifacts` row (`asset_ref`, `unity_scene`, `unity_prefab`, `apk`, `aab`, `ipa`) whose `task_id` is in `Contaminated_Set(T01)` OR whose `git_commit_sha` has `C1` as an ancestor is flagged `contaminated` by provenance check and **blocked from `factory release approve` and `factory release sign`** (`REL_ARTIFACT_CONTAMINATED_BY_REWORK`) until rebuilt from a clean, reworked commit chain. |
| 10 | **How does the system prevent stale output from becoming completion-eligible?** | Under `P4-DEC-003 Option A`, contaminated tasks transition to `Blocked` (`eligibleForCompletion = false`). Under `Option C` (if selected), contaminated `Human Review` tasks transition to `Ready` via lawful human-authorized rework (`eligibleForCompletion = false` until re-executed and re-verified on post-rework `HEAD`). In both cases, Model A `evaluateFeatureCompletionEligibility()` evaluates `false` with explicit blocking reasons. |

### 8.4. Windows Transient Lock Hardening (`P3I-003`) & Option A Feature Merge
- `ChildProcessGitRunner` applies bounded retries (max 3 attempts, 200ms/500ms/1000ms) exclusively on transient Windows `EBUSY`/`EPERM`/`index.lock` errors for retry-safe Git commands, failing immediately on semantic Git conflicts.
- `FixedWorktreeManager.mergeFeatureBranchIntoBase()` is wrapped by `factory feature merge`, holding an exclusive `feature_branch` lease across pre-merge locked completion verification, `git merge --no-ff`, and post-merge audit persistence (Section 10.3).

### 8.5. Fenced Worktree Cleanup and Retry Contract (`P4-F03`)

**Verified Source Tension:**
`FixedWorktreeManager.rollbackFailedTaskToBeforeRef()` (`packages/core/src/worktrees/manager.ts:1339-1341`) calls `this.#assertNoHoldingLeases(input.projectId, ...)`, which rejects execution whenever *any* lease is held on the slot. Releasing the lease before rollback (as v0.1 proposed) creates an unprotected window in which a second scheduler process can claim the slot and launch a new task while `git reset --hard` / `git clean -fd` is still running.

**v0.2 Resolution — Dual Explicit Rollback Modes (Zero Weakening of Safety Guards):**
1. **Preserve Existing `rollbackFailedTaskToBeforeRef()`** strictly for offline manual operator rollback (`factory worktree rollback`) when zero leases exist on the slot (keeps `#assertNoHoldingLeases` intact).
2. **Add `rollbackFailedTaskUnderFencedLease(input)`** for automated in-flight compile-retry cleanup and fenced recovery, which enforces **stronger** ownership guarantees while keeping the slot exclusively locked:

```text
Attempt #1 fails (Running -> Failed OR Static Check -> Failed)
    │   [Worker STILL holds active fenced L_slot + L_branch + active heartbeat]
    ▼
1. Terminate / await all worker child processes & verify ZERO active Unity.exe (#assertNoActiveUnity)
    │   If Unity alive or probe unreliable -> DO NOT rollback; mark task Blocked; leave lease to recovery_blocked
    ▼
2. Assert exclusive fenced ownership of L_slot & L_branch (FOR SHARE + clock_timestamp())
    │   AND verify slot lockfile matches exact (leaseId, fencingToken, taskId, attemptId)
    │   If lease expired/mismatched -> ABORT immediately (WKR_LEASE_LOST); mark task Blocked
    ▼
3. Verify isolated secondary worktree (never primary repo) + valid before_task_ref commit
    │   Verify dirty paths are attributable to this isolated slot (lockfile & HEAD == before_task_ref)
    │   If HEAD != before_task_ref or foreign lockfile -> ABORT (WT_OWNERSHIP_UNCERTAIN); mark task Blocked
    ▼
4. Preserve recovery diff & manifest to .recovery-diffs/<task>-<attempt>-<ts>.{patch,json}
    ▼
5. Re-verify fenced lease validity immediately before Git mutation
    │   Run: git reset --hard <before_task_ref>
    │   Run: git clean -fd -e Library/ -e **/Library/   (NEVER -fdx; Unity Library/ stays intact)
    ▼
6. Verify post-rollback HEAD === before_task_ref AND git status --porcelain -z is 100% clean
    │   Append audit event: worktree.rollback_completed (with fencing_token)
    ▼
7. Persist Failed -> Ready (compile_retry attempt #2) via WorkflowEngine.resolveFailedTask()
    │   [Only reached if steps 1..6 ALL succeeded! Otherwise resolveFailedTask(forceBlockReason)]
    ▼
8. Stop heartbeat cleanly & release L_slot + L_branch in finally
    ▼
9. Attempt #2 may now safely claim the guaranteed-clean slot
```

**Edge-Case Handling Under Fenced Rollback (`P4-F03`):**

| Edge Case | Guaranteed Behavior |
|---|---|
| **Rollback fails (Git error / Unity active / dirty unattributable files)** | Step 7 forces `Failed -> Blocked` (`WKR_ROLLBACK_FAILED`); if Unity was active or worktree remains dirty, transition `L_slot` to `recovery_blocked` (do **not** release cleanly!) so no other task can claim the dirty slot. |
| **Worker crashes mid-rollback** | Heartbeat dies → `sweepExpiredLeases()` marks `L_slot` and `L_branch` `recovery_blocked`. Slot stays locked out of scheduling. `WorkflowRecoveryService` verifies PID & Unity dead, acquires a fenced **recovery lease** (`holder_id = recovery-<uuid>`), re-runs idempotent `rollbackFailedTaskUnderFencedLease()` to exact `before_task_ref`, blocks the crashed task, and releases the recovery lease. |
| **Lease expires during cleanup** | Heartbeat aborts `AbortSignal`; step 2/5 fencing check fails closed (`SCH_LEASE_EXPIRED`); cleanup stops before mutating Git; lease transitions to `recovery_blocked`. |
| **Ownership mismatch / foreign lockfile** | Step 2/3 detects `lockfile.leaseId !== L_slot.leaseId` or `lockfile.fencingToken !== L_slot.fencingToken` → throws `WT_OWNERSHIP_UNCERTAIN`, blocks task, keeps slot `recovery_blocked` for operator inspection. |
| **Duplicate cleanup request** | Because `rollbackFailedTaskUnderFencedLease` checks `HEAD === before_task_ref && git status clean` after preserving any non-empty diff, a duplicate fenced cleanup on an already-clean slot at `before_task_ref` is a safe idempotent no-op. |
| **Dirty files unattributable to failed attempt** | If `HEAD` moved unexpectedly or lockfile metadata disagrees with `(taskId, attemptId)` or non-ignored files outside the worktree exist, refuse destructive reset (`WT_OWNERSHIP_UNCERTAIN`) and require manual operator inspection. |

---

## 9. Human Review, Rework & Stale Task Recovery (`P4-D04`, `P4-F05`)

### 9.1. Four Distinct Re-Execution Cases (Preserved)
1. **Same-Attempt Crash Reconciliation:** Reconcile verified Git `HEAD` trailer (`reconcileCommittedTaskSha`) or block abandoned attempt; never re-invoke an LLM on the same `attempt_id`.
2. **Automatic Compile Retry (`Failed -> Ready`, `attempt_kind = 'compile_retry'`):** Bounded 1–2 retries on compile/static-check `FAIL`, strictly after fenced worktree rollback (Section 8.5).
3. **Human Review Reject / Rework (`Human Review -> Ready`, `attempt_kind = 'rework'`):** Mandatory non-empty `human_feedback`, fresh stateless session carrying only latest feedback, new budget cycle, forward-rework commit on `feat/<feature-id>` (per `P4-DEC-002`).
4. **Reworking an Already-`Completed` Task:** Strictly forbidden in place (`ALLOWED_TASK_TRANSITIONS.Completed = []`); requires a **new immutable `spec_revision`**.

### 9.2. Exact Idempotent Human Review Replay
`approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview` adopt exact-replay semantics matching `SpecRevisionGovernanceService.approveSpecRevision()` (`spec-governance.ts:1136-1216`): identical `(projectId, featureRecordId, specRevisionId, taskId, attemptId, decision, actor, humanFeedback)` on an active revision returns `{ idempotentReplay: true }`; conflicting payload on the same `idempotency_key` fails closed with `WF_REVIEW_CONFLICTING_DECISION`.

### 9.3. Stale Downstream & Contaminated Task Recovery Contract (`P4-F05`)

**Verified Source Constraints:**
- `ALLOWED_TASK_TRANSITIONS` (`packages/core/src/workflow/types.ts:25-34`) defines:
  - `Blocked: []` — **strictly terminal on a given `spec_revision_id`** (matching Approved Architecture v1.0 §7).
  - `Completed: []` — **strictly terminal on a given `spec_revision_id`**.
  - `Human Review: ["Completed", "Ready", "Blocked"]` — **lawful `Human Review -> Ready` rework edge already exists**.
- `migrations/0001_initial_factory_schema.sql:218,227-236` requires every `attempt_kind = 'rework'` row to carry a non-null `source_review_action_id` with a **`UNIQUE`** constraint (`review_actions` row with `decision = 'rework'`, human actor, non-empty `human_feedback`).
- **Therefore, v0.1's informal "Blocked → explicit operator re-queue" instruction is ILLEGAL under the current state machine and is REMOVED in v0.2.**

#### Legal Handling Matrix Across All 8 Task States (When Upstream `U` Is Rejected for Rework)

Let `Contaminated_Set(U) = DAG_Descendants(U) ∪ Git_Ancestry_Descendants(U)` (computed transactionally while locking all revision tasks `ORDER BY id ASC`).

| Existing State of `D ∈ Contaminated_Set(U)` | Allowed While Rejecting `U`? | Required Lawful Handling | Legal Recovery Path |
|---|---|---|---|
| **`Created`** | Yes | Remains `Created`. No mutation needed. | Automatically gated by `DagScheduler` & `markTaskReady` until `U` completes rework and passes Static Check (and Human Review in `per_task`). |
| **`Ready`** | Yes *(if 0 commits on `C_U`)* | Remains `Ready` (unclaimable while `U` is in rework because `U` is not `dependencyReleasable` and unreviewed/rejected source gate blocks claim). Update `before_task_ref` cleanly when later prepared on reworked `HEAD`. | Automatically becomes claimable again once `U` passes Static Check with its new commit `C_rework`. |
| **`Running`** | **NO — Fail Closed** | Reject `U`'s rework request with `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`. Never mutate state beneath a running worker. | Wait for `D` to finish (or recover crashed `D` via `WorkflowRecoveryService`), then re-submit `U`'s rework. |
| **`Static Check`** | **NO — Fail Closed** | Reject `U`'s rework request with `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`. | Wait for `D`'s Static Check / commit boundary to settle, then re-submit `U`'s rework. |
| **`Human Review`** | Yes *(governed by `P4-DEC-003`)* | **Option A (Recommended):** Transition `D` `Human Review -> Blocked` (append human-attributed `block` review action / `task.invalidated_by_upstream_rework` audit event) so stale output cannot be approved.<br>**Option C (Alternative):** With explicit human `--cascade-rework` confirmation, lawfully transition `D` `Human Review -> Ready` via a distinct linked `review_actions` (`decision = 'rework'`) + new `rework` attempt per contaminated task (respecting `source_review_action_id UNIQUE`). | **Option A:** Create & human-approve a **new immutable `spec_revision`** (superseding the `Blocked` revision cleanly, preserving `Completed` tasks).<br>**Option C:** `D` stays unclaimable in `Ready` until `U` commits `C_rework` and passes Static Check, then `D` re-executes fresh on top of `C_rework`. |
| **`Completed`** | **NO — Fail Closed** | Reject `U`'s rework request with `WF_REWORK_REQUIRES_NEW_SPEC_REVISION`. Immutable human approval is **never** revoked in place (`Completed: []`). | Operator creates and approves a **new immutable `spec_revision`** containing the revised scope and re-verification tasks. |
| **`Failed`** | **Conservative Fail Closed (or Block)** | Transition `Failed -> Blocked` (`resolveFailedTask(forceBlockReason: "Invalidated by upstream rework")`) so no stale `compile_retry` can run on rejected `C_U`. | Same as `Blocked`: create & approve a **new immutable `spec_revision`**. |
| **`Blocked`** | Yes (already terminal) | Remains terminal `Blocked`. Append `task.invalidated_by_upstream_rework` audit reference if `D` held prior contaminated artifacts. | Terminal on this revision (`Blocked: []`). Recovery requires a **new immutable `spec_revision`**. |

### 9.4. Evaluation of `P4-DEC-003` Recovery Options

| Criterion | Option A — Terminal `Blocked` + New Immutable Spec Revision | Option B — New `Blocked -> Ready` Requeue Transition | Option C — Explicit Human `--cascade-rework` via Existing `Human Review -> Ready` |
|---|---|---|---|
| **Legal under current `ALLOWED_TASK_TRANSITIONS`?** | **Yes** (`Human Review -> Blocked`, `Failed -> Blocked`, `Blocked: []` preserved) | **No** (requires Architecture Change Request amending Approved Architecture v1.0 §7) | **Yes** (`Human Review -> Ready` already legal; `Completed`/`Blocked` still require new revision) |
| **Schema migration required?** | **Zero** (`migrations/0001`–`0008` untouched) | **Yes** (additive `migrations/0009` + new `attempt_kind` / audit schema) | **Zero** (uses existing `review_actions` + `source_review_action_id UNIQUE` with 1 distinct review row per invalidated task) |
| **Human authorization clarity** | Maximally explicit (new immutable spec approval before resuming) | Requires new operator CLI authorization & budget reset rules | Requires explicit `--cascade-rework` flag listing every invalidated task ID so human never accidentally authorizes hidden cascades |
| **Operational friction under `milestone_only`** | Higher if intermediate `milestone_only` tasks are rejected frequently (new spec revision needed) | Low, but weakens `Blocked` terminal invariant | Low for `Human Review` cascades while strictly preserving `Blocked: []` and `Completed: []` terminal invariants |
| **Recommendation (`P4-DEC-003`)** | **Recommended Baseline (Primary)** — safest, zero-migration, matches Phase 3 proven `rev-0006 -> rev-0007` governance | Not recommended (unnecessary ADR amendment) | **Viable Zero-Migration Alternative** if owner prefers in-revision `milestone_only` rework without creating a new spec revision |

---

## 10. Concurrency, Canonical Lock Ordering & External I/O TOCTOU (`P4-D05`, `P4-F04`)

### 10.1. Read Snapshot vs. Mutation Authorization vs. External I/O
Phase 4 strictly separates three concurrency layers:
1. **Consistent Read Snapshot (Solves F05 Read Skew):** `PostgresDatabase.withReadOnlySnapshotTransaction<T>(fn)` executes `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`. `WorkflowEngine.checkFeatureCompletionEligibility()` uses this by default when `executor` is omitted so all 4 `SELECT` queries (`features`, `spec_approvals`, `tasks`, `review_actions`) observe one atomic MVCC snapshot with zero writes and zero write locks.
2. **Mutation Authorization (Solves F05 Mutation TOCTOU):** A prior read-only `eligibleForCompletion = true` **never** authorizes a subsequent mutation. Every state-changing transaction acquires locks in the unified canonical lock order (Section 10.2) and revalidates its exact preconditions on locked rows.
3. **External Operations (Git, Filesystem, Unity, Signing):** External I/O **must not** hold a PostgreSQL transaction open across long-running commands (to prevent idle-in-transaction lock starvation and connection-pool exhaustion). Instead, Phase 4 enforces a **3-phase external-I/O protocol**:
   - **Phase A (Pre-Op Transaction):** Lock in canonical order, validate preconditions, acquire/verify exclusive fenced lease (`L_slot` / `L_branch`), commit short DB transaction.
   - **Phase B (Fenced External I/O):** Execute Git / Unity / signing outside the DB transaction while holding active fenced lease + heartbeat `AbortSignal` (and verifying file/commit SHA-256).
   - **Phase C (Post-Op Transaction):** Open a short DB transaction in canonical lock order, re-verify active revision, preconditions, and fenced lease (`clock_timestamp()`), persist result + audit atomically, or roll back DB + clean up unpromoted external output on conflict!

### 10.2. Unified 9-Tier Canonical PostgreSQL Lock Order (`P4-F04`)

Every multi-table transaction in `@game-factory/core` MUST acquire locks strictly in ascending tier order (and `ORDER BY id ASC` within any multi-row table lock):

```text
Tier 1: pg_advisory_xact_lock(globalConcurrencyAdvisoryLockKey)      [lease admission only]
Tier 2: features               (FOR UPDATE on spec governance; FOR SHARE on workflow/claim/merge/sign)
Tier 3: spec_revisions         (FOR UPDATE on spec governance; FOR SHARE on workflow/claim/build/sign)
Tier 4: spec_approvals         (FOR SHARE / INSERT)
Tier 5: tasks                  (ORDER BY id ASC; FOR UPDATE on mutation; FOR SHARE on dep/completion check)
Tier 6: task_runs / task_attempts (ORDER BY id ASC; FOR UPDATE / FOR SHARE)
Tier 7: pg_advisory_xact_lock(project, resource_type, slot_id/key)   [lease creation only]
        -> resource_leases     (ORDER BY id ASC; FOR UPDATE / FOR SHARE / INSERT)
Tier 8: build_records / product_artifacts / release_approvals / signing_events / publish_approvals
Tier 9: audit_events           (append-only INSERT)
```

### 10.3. Source-Backed Lock-Order & External-I/O Audit Matrix (`P4-F04`)

| Operation | Actual Current Lock Order (Source Verified) | Proposed v0.2 Lock Order (9-Tier Compliant) | External I/O | TOCTOU Window | Authoritative Safeguard |
|---|---|---|---|---|---|
| **`markTaskReady`** (`engine.ts:417-522`) | `features(S) -> spec_revisions(S) -> spec_approvals(S) -> tasks[target](U) -> runs/attempts(I)` *(missing upstream locks)* | `T2 features(S) -> T3 spec_revisions(S) -> T4 spec_approvals(S) -> T5 tasks[target+upstreams ORDER BY id](U/S) -> T6 runs/attempts(I) -> T9 audit(I)` | None | Concurrent upstream rework between scheduler eval and promote | Upstream `tasks(S)` locked inside tx + `dependencyReleasable` rechecked; `uq_task_attempts_one_active_per_task` |
| **`scheduleNextTask`** (`scheduler.ts:557-687`) | `advisory(global) -> features(S) -> spec_revisions(S) -> spec_approvals(S) -> tasks[cand](S) -> advisory(slot) -> leases(I)` | `T1 advisory(global) -> T2 features(S) -> T3 spec_revisions(S) -> T4 spec_approvals(S) -> T5 tasks[all rev tasks ORDER BY id](S) -> T6 latestAttempt(S) -> T7 advisory(slot+branch) + leases[slot+branch](I) -> T9 audit(I)` | Pre-claim read-only `git worktree list --porcelain` | Git checkout changed between pre-claim inspect & `prepareTask` | Pre-switch porcelain re-verification inside `prepareTaskOnFeatureBranch` under active fenced leases (`P4-F01`) |
| **`startClaimedTask`** (`scheduler.ts:785-806`) | **INVERTED:** `resource_leases(S)` **BEFORE** `features(S) -> spec_revisions(S) -> spec_approvals(S) -> tasks(U)` | **HARMONIZED:** `T2 features(S) -> T3 spec_revisions(S) -> T4 spec_approvals(S) -> T5 tasks(U) -> T6 runs/attempts(U) -> T7 resource_leases[slot+branch](S + clock_timestamp()) -> T9 audit(I)` | None | Lease expires mid-start | Fresh post-lock `clock_timestamp()` check on `T7 resource_leases` inside same tx |
| **`approveSpecRevision`** (`spec-governance.ts:1005-1483`) | `features(U) -> spec_revisions(U) -> tasks[prior ORDER BY id](U) -> resource_leases(S) -> spec_approvals(I) -> features(U)` | Already compliant with `T2 -> T3 -> T5 -> T7 -> T4(INSERT on new rev) -> T9`; also lock `T4 spec_approvals(S)` before `T5` for exact replay check | Optional pre-tx/in-tx read-only disk hash verification | Disk spec edited after inspect | Snapshot hash FK + post-approval immutable DB snapshot |
| **`approveTaskInHumanReview`** (`engine.ts:1296-1413`) | `features(S) -> spec_revisions(S) -> spec_approvals(S) -> tasks(U) -> review_actions(I) -> runs/attempts(U)` | `T2 -> T3 -> T4 -> T5 tasks(U) -> T6 attempts(U) -> T9 review_actions + audit(I)` + exact idempotency replay check | None | Concurrent spec supersession or duplicate review | `T2 features(S)` blocks concurrent `approveSpecRevision`; `uq_review_actions_one_approve_per_attempt` |
| **`rejectTaskForRework`** (`engine.ts:1422-1510`) | `features(S) -> spec_revisions(S) -> spec_approvals(S) -> tasks[target](U) -> review_actions(I) -> attempts(I)` | `T2 -> T3 -> T4 -> T5 tasks[target + Contaminated_Set ORDER BY id](U) -> T6 attempts(U/I) -> T7 resource_leases[descendants](S) -> T9 review_actions + audit(I)` | Pre-tx read-only `git merge-base` for ancestry discovery | New downstream task starts between ancestry read and tx | `T5` locks all revision tasks (`ORDER BY id`) + `T7` checks zero holding leases on contaminated tasks; re-verifies no new commit arrived |
| **`completeStaticCheckPass`** (`engine.ts:744-854`) | `tasks(U) -> features(unlocked SELECT) -> runs/attempts(U)` *(missing `features(S)` before `tasks(U)`)* | `T2 features(S) -> T3 spec_revisions(S) -> T4 spec_approvals(S) -> T5 tasks(U) -> T6 runs/attempts(U) -> T7 resource_leases(S + clock_timestamp()) -> T9 audit + outputManifest(I)` | Prior Git commit already executed | Revision superseded or lease lost between Git commit and state transition | `T2..T4` recheck active spec; `T7` rechecks active lease; `commitSha` trailer matches attempt |
| **Build Artifact Registration (`recordVerifiedBuildAndArtifact`)** (`artifacts-release.ts:512-980`) | **INVERTED:** `resource_leases(S)` **BEFORE** `spec_revisions(S) -> tasks(S) -> task_attempts(S)` | **HARMONIZED:** `T2 features(S) -> T3 spec_revisions(S) -> T4 spec_approvals(S) -> T5 tasks(S) -> T6 task_attempts(S) -> T7 resource_leases(S + clock_timestamp()) -> T8 build_records + product_artifacts(I) -> pre-commit clock_timestamp() recheck -> T9 audit(I)` | Unity build + artifact store file copy before tx | Mid-build HEAD drift, dirty tree, or lease expiry | Pre/post-build `verifyWorktreeSourceProvenance`, SHA-256 check, post-lock + pre-commit `clock_timestamp()` checks |
| **Worktree Rollback (`rollbackFailedTaskUnderFencedLease`)** (`manager.ts:1317`, new P4-T04) | Unlocked `listHoldingLeases` → `git reset/clean` → `audit(I)` | **3-Phase:** Pre-op `T7 resource_leases(S + clock_timestamp())` → External diff preserve + `git reset/clean` + cleanliness verify → Post-op `resolveFailedTask` (`T2..T7`) → release `T7` | `git diff`, `git reset --hard`, `git clean -fd` | Lease expires or Unity spawns mid-rollback | Fenced `L_slot + L_branch` held throughout; `#assertNoActiveUnity`; pre-mutation fencing recheck; `Failed -> Ready` deferred until clean verified (`P4-F03`) |
| **Worktree Recovery (`reconcileCommittedTaskSha`)** (`manager.ts:1145-1306`) | Unlocked lease check → unlocked `getTaskById` → `git log` → DB update without `FOR UPDATE` | **3-Phase:** Pre-op `T7` fenced recovery lease → External `git rev-parse/log` trailer verify → Post-op `T2 -> T3 -> T5 tasks(U) -> T6 runs/attempts(U) -> T7 leases(S) -> T9 audit(I)` | `git rev-parse`, `git log -1` | Concurrent state change during reconcile | Trailer match (`Task-Id`/`Attempt-Id`/`Spec-Revision`) + `T5/T6` CAS (`commit_sha IS NULL`, `state = 'Static Check'`) |
| **Lease Recovery (`recoverBlockedLeaseWithVerifier` / `clearBlockedLeaseByOperator`)** (`leases.ts:661-782`) | Pre-tx `getLeaseById` → liveness probe → single-table `T7 resource_leases(U) -> T9 audit(I)` | Preserved single-table `T7 resource_leases(U WHERE status='recovery_blocked' AND fencing_token=$2) -> T9 audit(I)` (never touches `T2..T6`) | OS process/Unity liveness probe | Process restarts during probe | CAS on `(id, fencing_token, status='recovery_blocked')`; fails closed on unreliable probe (`SCH_UNSAFE_RECOVERY`) |
| **`mergeFeatureBranchIntoBase`** (`manager.ts:1430-1543`) | Unlocked 4-query eligibility → unlocked `listHoldingLeases` → `git merge --no-ff` → `audit(I)` | **3-Phase:** Pre-op acquire `T7 feature_branch` lease (`holder=merge-<uuid>`) + locked `T2..T5` completion check (`eligibleForCompletion === true`, zero other holding slot leases) → External clean check + `git merge --no-ff` → Post-op locked `T2..T7` recheck + `worktree.feature_merged` audit → release `T7` | `git status`, `git switch`, `git merge --no-ff` / `--abort` | Spec superseded or task modified during merge | Exclusive `feature_branch` lease blocks concurrent claims & spec switches; `git merge --abort` on conflict; post-merge audit records exact `merge_commit_sha` |
| **`handleReleaseSignCommand`** (`commands.ts:2317-2800`) | Unlocked eligibility & spec check → external `apksigner`/`jarsigner` → `recordSignedArtifactAndSigningEvent` (0006–0008 triggers lock `T8`) | **3-Phase:** Pre-op locked `T2..T5` + `T8` gate check & on-disk SHA-256 verify → External `O_CREAT \| O_EXCL` signing + cert verify → Post-op tx locks `T2 features(S) -> T3 spec_revisions(S) -> T4 spec_approvals(S) -> T5 tasks(S) -> T8 product_artifacts(S) -> release_approvals(S)` re-verifying active revision, completion eligibility, and non-contaminated artifact before inserting `signing_events(PASS)`; on conflict roll back DB + unlink temp file via `unlinkRegularFileIfIdentityMatches` | `apksigner`/`jarsigner`, artifact store write | Spec superseded or upstream rework occurred during signing | Post-sign transactional revalidation before committing `PASS` + identity-guarded cleanup on rollback + `migrations/0006`–`0008` DB triggers |

### 10.4. Deadlock Mitigation, Lock Timeouts & Qualified Residual Risks
- **Qualified Concurrency Claim:** Harmonizing all 13 audited paths onto the 9-tier canonical lock order eliminates known cross-table lock-order inversions across `@game-factory/core` transactions. **It does not claim mathematical impossibility of deadlocks across arbitrary external SQL clients or future code paths.**
- **Runtime Safeguards:**
  - Set bounded `SET LOCAL lock_timeout = '5000ms'` (configurable) on Control Plane mutation transactions so contended locks fail fast rather than hanging workers indefinitely.
  - Detect PostgreSQL SQLSTATE `40P01` (`deadlock_detected`) and `55P03` (`lock_not_available`) in `PostgresDatabase`: retry **only** pure idempotent DB-only transactions (bounded max 2 retries with deterministic jitter), and **never** automatically retry after an external Git/FS/LLM/signing side effect has started.
  - Require deterministic concurrency regression tests (Section 17 & `P4-T15`) exercising intersecting lock paths (`startClaimedTask` vs. `approveSpecRevision`, `recordVerifiedBuildAndArtifact` vs. `sweepExpiredLeases`, 2-slot `scheduleNextTask` contention).
- **Residual External-I/O Risk:** A hard process crash occurring in the millisecond between an external side effect (`git commit`, `git merge`, or signed file write) and its Phase C PostgreSQL commit cannot be prevented by PostgreSQL ACID alone; it is mitigated deterministically via idempotent post-crash reconciliation (`WorkflowRecoveryService`, Git commit trailers, and identity-guarded file cleanup).

---

## 11. Recovery, Idempotency & Auditability (`P4-D07`, `P4-F03`, `P4-F05`)

| # | Failure Scenario | Idempotency Key | Persistent State After Failure | Recovery Entry Point | Safe Retry Behavior | Failure Classification | Operator Intervention Boundary |
|---|---|---|---|---|---|---|---|
| 1 | **Worker process crashes mid-execution** | `sched:<rev>:<key>:attempt:N` | Task stuck `Running`/`Static Check`; leases expire → `recovery_blocked`; worktree possibly dirty | `sweepExpiredLeases()` → `WorkflowRecoveryService.reconcileOrphanedSlot()` (`factory recover`) | Verify PID & Unity dead → acquire fenced recovery lease → if Git `HEAD` trailer matches attempt, run `reconcileCommittedTaskSha` + `completeStaticCheckPass`; else run `rollbackFailedTaskUnderFencedLease` + mark task `Blocked` (never auto-retry unknown crash) | `lease_or_recovery_error` | Operator runs `factory lease clear` if PID/host liveness cannot be auto-verified |
| 2 | **Scheduler / runner restarts mid-feature** | `sched:<rev>:<key>:run:1`, `attempt:1` | Persisted DB states intact; live Git checkout state durable on disk | Re-run `factory run feature` | Re-discovers branch affinity via `git worktree list --porcelain` (`P4-F01`), resumes idempotently | Benign / resumable | None |
| 3 | **Lost provider response after write** | `worker:<attemptId>:<handler>` | `uncertainWriteState = true`; worktree may contain partial edits | `failAndResolveInDb` → `rollbackFailedTaskUnderFencedLease` (diff preserved) → `Blocked` | Never auto-retry uncertain writes (`ADR-09`); rollback under fenced lease after preserving `.recovery-diffs/`, then mark `Blocked` | `lease_or_recovery_error` | Human inspects `.recovery-diffs/` before creating new attempt/revision |
| 4 | **Tool / Unity batchmode timeout** | Attempt `idempotency_key` | `terminationKind = 'timed_out'`, `static_check_status = 'blocked'` | `StaticCheckRunner` → verify Unity dead → fenced rollback → `Blocked` | If Unity still alive, keep slot `recovery_blocked`; timeouts never auto-retried as compiler errors | `lease_or_recovery_error` | Operator resolves hung Unity/timeout config |
| 5 | **Expired slot or `feature_branch` lease** | `(projectId, resourceType, slotId, fencingToken)` | Lease → `recovery_blocked`; heartbeat aborts `AbortSignal` | `recoverBlockedLeaseWithVerifier` / `clearBlockedLeaseByOperator` (`factory lease clear`) | Stale worker fenced out at every DB/Git/artifact check; slot unavailable until verified recovery | `lease_or_recovery_error` | Mandatory operator clearance if verifier reports `safeToRecover = false` |
| 6 | **Duplicate execution request** | `uq_resource_leases_one_holding_per_project_slot` + `feature_branch` holding index | Winner holds leases; loser receives `slots_busy` | None needed | Zero duplicate runs, attempts, or LLM calls | Benign contention | None |
| 7 | **Compile error / partial task output** | `retry:<failedAttemptId>:<nextNum>` | Failed attempt with bounded `error_slice`; dirty worktree | `rollbackFailedTaskUnderFencedLease()` (Section 8.5) → `Failed -> Ready` (`compile_retry`) | Rollback happens **while holding fenced lease** (`P4-F03`); diff saved; `Library/` preserved; Attempt #2 starts clean | `compile_error` (1–2x retry) vs `guardrail_violation` (`Blocked`) | Human intervenes if retries/budget exhausted (`Blocked`) |
| 8 | **Partial source integration (Git commit OK, DB SHA failed)** | Git trailers (`Task-Id`, `Attempt-Id`, `Spec-Revision`) | Git `HEAD` has commit `C`; task in `Static Check`, `commit_sha = NULL` | `WorkflowRecoveryService` → `reconcileCommittedTaskSha()` + `completeStaticCheckPass()` | Reconciles DB SHA idempotently with zero duplicate Git commits | `lease_or_recovery_error` (reconcilable) | Operator runs `factory recover --reconcile-committed` |
| 9 | **Repeated Human Review submission** | `review_actions.idempotency_key` | Immutable `review_actions` row persisted | `WorkflowEngine` exact-replay guard | Identical payload → `idempotentReplay: true`; conflicting payload → `WF_REVIEW_CONFLICTING_DECISION` | Benign replay / conflict | Operator resolves conflicting intent |
| 10 | **Repeated `ci_build` request** | `(task_id, attempt_id)` + content-addressed `sha256` | Immutable `product_artifacts`; 1 active attempt per task | `createCiBuildDispatchPort()` + `recordVerifiedBuildAndArtifact()` | Rejects re-promotion after attempt transitions out of `Running`; store deduplicates by `sha256` | Benign idempotency / `WF_STALE_STATE` | New build requires rework or new spec revision |
| 11 | **Crash during worktree rollback or checkout handoff** | Fenced lease `(leaseId, fencingToken)` | Lease expires → `recovery_blocked`; worktree possibly half-reset or detached | `WorkflowRecoveryService` (fenced recovery lease) | Re-inspects live Git porcelain + `HEAD`; idempotently finishes rollback to `before_task_ref` once Unity/PID dead; never allows new task until verified clean | `lease_or_recovery_error` | Operator clearance if liveness unverifiable |
| 12 | **Incomplete audit persistence** | Transactional binding (`tx`) | State mutation + audit INSERT inside same PG tx | PostgreSQL atomic rollback | Atomic rollback prevents silent audit loss; out-of-tx audit calls moved into transactions or fail-loud | `DB_TRANSACTION_FAILED` | Operator investigates DB health |

---

## 12. Computed Feature Completion (`P4-D06`)

Strictly preserves Approved ADR P3H-001 v1.1 (Model A + F03 Option 1):
- Zero `feature_finalizations` table, zero `completed_at` column, zero `factory feature finalize`, zero write paths for `features.status = 'completed'`.
- `WorkflowEngine.checkFeatureCompletionEligibility()` executes inside `REPEATABLE READ READ ONLY` by default for reads (F05), and inside locked canonical transactions (`T2..T5`) for mutating callers (`mergeFeatureBranchIntoBase`, `handleReleaseSignCommand`).
- Contaminated tasks invalidated under `P4-F02`/`P4-F05` (whether `Blocked` under `P4-DEC-003 Option A` or `Ready` awaiting rework under `Option C`) deterministically evaluate `eligibleForCompletion = false` with explicit `blockingReasons`.
- Feature completion eligibility remains strictly separate from artifact integrity, holding leases, production signing approval, verified approver identity, store publishing approval, and manual Android device QA.

---

## 13. Build Integration

- Multi-task features execute deterministic `ci_build` tasks (`0 LLM`) using optional per-task `build_profile` (`target`, `output_format`, `build_mode`) + explicit `scenes` (`P3I-009`).
- Pre-build provenance (`verifyWorktreeSourceProvenance`) additionally verifies **both** required DAG upstream commit ancestry **and** absence of unresolved contaminated/rejected commits on `HEAD` (`P4-F02`).
- `recordVerifiedBuildAndArtifact()` uses harmonized 9-tier lock ordering (`T2..T8`, `P4-F04`) with fresh post-lock and pre-commit `clock_timestamp()` lease checks.
- iOS `iosMetadataPort` (`apps/cli/src/composition/runtime.ts:537,584`) threads verified `gitCommitSha` per `P4-DEC-006` (no mandatory macOS runtime verification during Windows-first Phase 4 implementation; `DEFERRED_PLATFORM_UNAVAILABLE` preserved on Windows).
- `ci_build` outputs remain `debug_internal`; production release signing remains gated by `factory release sign` with post-sign transactional revalidation (`P4-F04`).

---

## 14. Production Task Contracts (`P4-D08`)

All six Phase 4 contracts are minimal and strictly additive:
1. **`MultiTaskNodeExtension`** (`TASKS.json` optional fields: `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`; versioned per `P4-DEC-001`; validated against DAG ancestry and `ASSET_MANIFEST.json`).
2. **`UpstreamTaskContextPacket`** (embedded read-only `upstreamContext` in `StatelessTaskPacket`; bounded bytes, secret-scanned, zero expansion of writable `allowedPaths`).
3. **`TaskOutputManifest`** (persisted atomically in `audit_events` as `task.output_manifest.recorded` + non-release `product_artifacts` per `P4-DEC-005`; records `beforeTaskRef`, `commitSha`, `parentCommitShas`, `changedPaths`, `importedAssets`, `buildArtifactId`, `upstreamCommitLineage` so contaminated/stale artifacts are deterministically identifiable despite immutable `product_artifacts`).
4. **`ReworkInvalidationRecord`** (emitted atomically in `rejectTaskForRework` into `audit_events` as `task.invalidated_by_upstream_rework`, enumerating both `dagDescendants` and `gitAncestryDescendants`, invalidated attempt IDs, and contaminated artifact IDs).
5. **`FeatureOrchestrationCycleReport`** (0-LLM deterministic output of `FeatureWorkflowRunner` including `runCycleId`, `stopReason`, `worktreeSlotUsed`, `unreviewedCommitBlocker`, `steps`, and `completionSnapshot`).
6. **`FeatureCompletionReport`** (strictly additive `dagSummary` + `contaminatedTaskKeys` on `factory status --json`; preserves 100% of Model A + F03 JSON keys).

---

## 15. Representative Multi-Task Feature Walkthroughs (Design Examples Only)

> **Design Examples Only:** Nothing in this section has been executed. Both walkthroughs use **Feature: Interactive Market Stall** (`feature_id: "interactive-market-stall"`):
> - `T01`: Gameplay interaction rules (`code_scene` / `core_complex` / `codex`, `depends_on: []`, `scope: ["Assets/Scripts/Stalls/**"]`)
> - `T02`: Visual asset preparation (`asset` / `deterministic` / `asset_script`, `depends_on: []`, `scope: ["Assets/Art/Stalls/**"]`, `asset_ids: ["ART_STALL_AWNING", "ART_STALL_ICON"]`)
> - `T03`: UI screen implementation (`code_scene` / `small_local` / `antigravity`, `depends_on: ["T01"]`, `context_from: ["T01"]`, `scope: ["Assets/Scripts/UI/MarketStallView.cs"]`, `edit_kind: "logic"`)
> - `T04`: Unity scene assembly (`code_scene` / `core_complex` / `codex`, `depends_on: ["T01", "T02", "T03"]`, `context_from: ["T01", "T02", "T03"]`, `milestone: true`, `scene_job_path: "Assets/Editor/Jobs/market_stall_scene.json"`)
> - `T05`: Android Development build (`build` / `deterministic` / `ci_build`, `depends_on: ["T04"]`, `end_of_feature: true`, `scenes: ["Assets/Scenes/MarketStall.unity"]`, `build_profile: android/apk/development`)

### 15.1. Normal Workflow — Default Conservative `per_task` Policy (`P4-DEC-004 Option A`)

```mermaid
sequenceDiagram
  autonumber
  participant H as Human Owner
  participant CP as Control Plane (0 LLM)
  participant W as Stateless Worker / Unity
  participant S1 as Worktree slot-1 (feat/interactive-market-stall)

  H->>CP: factory spec approve (rev-0001, exact hash)
  H->>CP: factory run feature --commit (per_task default)
  CP->>S1: Inspect git worktree list --porcelain -> slot-1 detached/free
  CP->>CP: Claim T01 (slot-1 + feature_branch lease; T1..T7 lock order)
  CP->>W: Route ROUTE_CORE_COMPLEX_CODEX -> Codex
  W->>S1: Switch -c feat/interactive-market-stall (HEAD=C0) -> Edit -> Unity Static Check PASS -> Commit C1
  CP->>CP: T01 -> Human Review (static=pass, commit=C1); release leases
  CP-->>H: STOP (STOPPED_AWAITING_HUMAN_REVIEW: T01 commit C1 unapproved; T02 blocked from same-branch exposure per P4-F02)
  H->>CP: factory review --task T01 --decision approve -> T01 Completed
  H->>CP: factory run feature --commit
  CP->>S1: Porcelain shows feat/interactive-market-stall on idle slot-1 -> Sticky Affinity pins slot-1 (P4-F01)
  CP->>W: Claim T02 (HEAD=C1) -> ROUTE_ASSET_SCRIPT -> Unity Import (.meta) -> Commit C2 -> Human Review
  CP-->>H: STOP (T02 commit C2 awaiting Human Review; T03 blocked until C2 approved)
  H->>CP: factory review --task T02 --decision approve -> T02 Completed
  H->>CP: factory run feature --commit
  CP->>W: Claim T03 (slot-1 sticky, HEAD=C2, ancestry C1 in HEAD verified, read-only T01 signatures injected) -> Antigravity -> Commit C3 -> Human Review
  CP-->>H: STOP (T03 awaiting Human Review)
  H->>CP: factory review --task T03 --decision approve -> T03 Completed
  H->>CP: factory run feature --commit
  CP->>W: Claim T04 (slot-1 sticky, HEAD=C3, ancestry C1..C3 verified, T01..T03 context + scene_job_path) -> Codex + Unity Builder -> Commit C4 -> Human Review
  CP-->>H: STOP (T04 milestone awaiting Human Review)
  H->>CP: factory review --task T04 --decision approve -> T04 Completed
  H->>CP: factory run feature --commit
  CP->>W: Claim T05 (slot-1 sticky, HEAD=C4) -> ROUTE_CI_BUILD -> Unity BuildAndroid -> APK promoted (gitCommitSha=C4) -> Human Review
  CP-->>H: STOP (T05 end_of_feature awaiting Human Review)
  H->>CP: factory review --task T05 --decision approve -> T05 Completed
  H->>CP: factory status --json -> REPEATABLE READ snapshot -> eligibleForCompletion=true (Model A)
```

Notice how under the conservative `per_task` policy:
- `T02` (although DAG-independent of `T01`) **does not execute** while `T01`'s commit `C1` is unapproved in `Human Review`, preventing Git ancestry contamination by construction (`P4-F02`).
- Every sequential task (`T01` → `T02` → `T03` → `T04` → `T05`) stays pinned to `slot-1` via **sticky worktree affinity** (`P4-F01`), keeping `slot-1`'s Unity `Library/` cache hot while `slot-2` remains free to process a completely different feature branch in parallel.

### 15.2. Failure & Recovery Walkthrough 1 — Git Ancestry Contamination Under `milestone_only` (`P4-F02`, `P4-F05`)

Suppose the same feature runs under `review_gate_mode = "milestone_only"` (where non-milestone tasks release dependencies after Static Check PASS without individual review):
1. **`T01` commits `C1`** on `feat/interactive-market-stall` → passes Static Check → enters `Human Review` (`staticCheckStatus = 'pass'`).
2. **`T02` (DAG-independent, `depends_on: []`) executes next on the same branch** (`C0 -> C1 -> C2`) → imports visual assets + `.meta` files → passes Static Check → commits `C2` → enters `Human Review`.
3. **`T03` (`depends_on: ["T01"]`) executes on `C2`** (`C0 -> C1 -> C2 -> C3`) → commits `C3` → enters `Human Review`.
4. **Human rejects `T01` during manual inspection:** `factory review --task <T01> --decision rework --note "Add 1.5s purchase cooldown in MarketStallController"`.
5. **Contamination Discovery (`P4-F02`):** Inside `WorkflowEngine.rejectTaskForRework()` (locking `T2 features(S) -> T3 -> T4 -> T5 tasks[T01..T05 ORDER BY id](U) -> T7 leases(S)`):
   - Computes `DAG_Descendants(T01) = {T03, T04, T05}`.
   - Computes `Git_Ancestry_Descendants(T01)` via `git merge-base --is-ancestor C1 <sha>`: finds **`T02` (`C2`)** AND `T03` (`C3`)!
   - Full `Contaminated_Set(T01) = {T02, T03, T04, T05}`.
   - Verifies zero tasks in `Contaminated_Set` are `Running`/`Static Check` or holding leases, and zero are `Completed`.
6. **Stale Outputs Blocked & Lawful Recovery Selected (`P4-F05`):**
   - `T04` and `T05` are still `Created` → remain `Created` (gated automatically).
   - `T02` (`Human Review`, committed `C2` on rejected `C1`) and `T03` (`Human Review`, committed `C3` on `C1`/`C2`) are contaminated:
     - **Under `P4-DEC-003 Option A (Recommended Baseline):** `T02` and `T03` transition lawfully `Human Review -> Blocked` with `task.invalidated_by_upstream_rework` audit events referencing `T01`'s `review_action_id` and marking `T02`'s registered `asset_ref` artifacts non-current. `T01` transitions `Human Review -> Ready` (`attempt #2`, `rework`). After `T01` finishes rework (`C4`), because `Blocked` is terminal (`Blocked: []`), the operator creates and approves immutable **`rev-0002`** (preserving `T01` if approved or re-scoping `T02..T05` cleanly on `C4`), then runs `T02..T05` and approves milestone `T04` and build `T05`.
     - **Under `P4-DEC-003 Option C (Alternative with explicit `--cascade-rework`):** `T01`, `T02`, and `T03` each receive a distinct human-authorized `review_actions` (`decision = 'rework'`) row and transition lawfully `Human Review -> Ready` (`attempt #2`). `DagScheduler` holds `T02`/`T03` unclaimable until `T01` completes rework (`C4`, Static Check PASS), then re-runs `T02` (`C5`) and `T03` (`C6`) on top of `C4`, followed by `T04` (`C7`, human-approved) and `T05` (APK built from `C7`, human-approved).
7. **Final Completion Eligibility:** Only after all required tasks and human milestone/build approvals succeed on the non-contaminated commit chain does `checkFeatureCompletionEligibility()` (in `REPEATABLE READ READ ONLY` snapshot) compute `eligibleForCompletion = true`.

### 15.3. Failure & Recovery Walkthrough 2 — Fenced Compile-Retry Rollback (`P4-F03`)

1. `T01` (`attempt #1`) is claimed on `slot-1` with active fenced `L_slot` (`token=12`) + `L_branch` (`token=4`) and active heartbeat. `before_task_ref = C0`.
2. Codex edits `MarketStallController.cs` with a C# syntax error; Unity `-batchmode` Static Check returns `FAIL` (`compile_error`, bounded diagnostic slice captured).
3. `WorkflowEngine.recordFailure()` transitions `Static Check -> Failed` while **`L_slot` and `L_branch` remain held** (no other scheduler can claim `slot-1` or `feat/interactive-market-stall`!).
4. Worker verifies zero active Unity processes (`#assertNoActiveUnity`), calls `FixedWorktreeManager.rollbackFailedTaskUnderFencedLease()` under `(L_slot, L_branch)`: saves `.recovery-diffs/T01-<attempt1>-<ts>.{patch,json}`, re-verifies lease fencing, executes `git reset --hard C0` and `git clean -fd -e Library/ -e **/Library/`, and confirms `HEAD === C0` + clean status + `Library/` intact.
5. **Only after clean rollback verification**, `BudgetRetryCoordinator.resolveFailedAttemptWithBudget()` transitions `Failed -> Ready` (`attempt #2`, `compile_retry`, carrying bounded `error_slice`).
6. Worker stops heartbeat and releases `L_slot` + `L_branch`.
7. Next cycle claims `attempt #2` on clean `slot-1` at exact `C0`, runs a fresh stateless Codex session, passes Static Check, commits `C1`, and enters `Human Review`.

---

## 16. Compatibility Impacts & Residual Risks

### Compatibility Impacts
- **Existing `TASKS.json` v1.0:** 100% preserved (additive optional fields under `P4-DEC-001`).
- **Existing PostgreSQL Schema (`migrations/0001`–`0008`):** Zero schema migrations required under recommended options (`P4-DEC-003 Option A` or `Option C`, `P4-DEC-005 Option A`).
- **Existing CLI JSON Contracts:** 100% backward-compatible (`factory status --json` retains all Model A + F03 keys).

### Documented Residual Risks
1. **External-I/O Crash Window (`P4-F04`):** A crash between external Git/FS/signing completion and post-op PostgreSQL commit cannot be prevented by DB transactions; mitigated by `WorkflowRecoveryService`, commit trailers, and identity-guarded file cleanup.
2. **Deadlock Possibility From Future/External SQL Callers (`P4-F04`):** Canonical 9-tier lock ordering removes known internal inversions, but external SQL scripts or future regressions require bounded `lock_timeout`, SQLSTATE `40P01`/`55P03` handling, and permanent concurrency regression tests (`P4-T15`).
3. **Antigravity Advisory Token Cap (`P3H-004`):** Upstream `bridge.py` v3 emits `NULL` token counts; `max_turns` + wall-clock timeout remain the binding controls for Antigravity tasks.
4. **Same-Feature Sequential Throughput (`P4-F01`, `P4-F02`):** Serializing tasks within one feature and stopping on first `Human Review` under `per_task` intentionally trades intra-feature concurrency for guaranteed Git/Unity integrity and zero unreviewed-commit contamination; parallelism scales across features and projects via `slot-2`.
5. **Pre-Production Infrastructure Gates (Deferred):** `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`, and `P3H-001-F03` non-local rollout remain separate pre-production prerequisites.

---

## 17. Verification Requirements

All Phase 4 implementation tasks remain verified exclusively through deterministic Control Plane, contract, static/type, and concurrency regression tests (`corepack pnpm run typecheck && corepack pnpm run test`, zero live PostgreSQL/Unity/LLM calls, zero automated gameplay QA per `ADR-04`), covering all 15 mandatory P4-F01–F05 scenarios enumerated in [PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md) (`P4-T15`). Live multi-task Unity/Android integrated verification (`P4-M1`) remains explicitly **`DEFERRED`** until full Phase 4 implementation is complete and separately authorized by the Human System Owner.

---

## 18. Explicit Non-Goals & Human Approval Boundaries

This document is **`PROPOSED — Pending Human System Owner Approval`**. Approval of this architecture **does not** automatically authorize:
- Starting Phase 4 runtime implementation (each backlog stage/task requires owner go-ahead).
- Executing any database migration or deploying `P3H-001-F03` to non-local databases.
- Running live multi-task Factory production demos (`P4-M1`).
- Production Android/iOS signing, store publishing, or Git push/deployment.

---

## 19. Alternatives and Trade-Offs

| Architectural Choice | Chosen v0.2 Design | Rejected / Deferred Alternative | Trade-Off Rationale |
|---|---|---|---|
| **Same-Feature Branch Strategy (`P4-F01`, `P4-F02`)** | Single linear `feat/<feature-id>` branch + sticky worktree affinity + stop on first `Human Review` under `per_task`. | Per-task branches (`feat/<feature>/<task>`) with automated rebase/cherry-pick/merge on approval. | Avoids automated merge conflicts across Unity `.meta`, `.prefab`, and `.unity` YAML files, eliminates `slot-1`/`slot-2` branch-checkout thrashing, and guarantees zero unreviewed-commit contamination in `per_task` with zero schema changes. |
| **Worktree Handoff (`P4-F01`)** | Hybrid sticky affinity + fenced `git switch --detach HEAD` handoff + live `git worktree list --porcelain` guard. | Detaching HEAD unconditionally after every single task, or pinning a feature permanently to one slot. | Preserves warm Unity `Library/` cache on consecutive same-feature tasks while allowing clean slot transfer when the preferred slot is occupied by another feature. |
| **Failed-Task Rollback (`P4-F03`)** | New `rollbackFailedTaskUnderFencedLease()` retaining active `L_slot + L_branch` until rollback and clean verification complete; preserve unleased `rollbackFailedTaskToBeforeRef()` for offline manual use. | Releasing leases before calling existing `rollbackFailedTaskToBeforeRef()`, or removing `#assertNoHoldingLeases()` globally. | Closes the concurrent claim race window without weakening offline safety for manual operator `factory worktree rollback`. |
| **Stale Task Recovery (`P4-F05`)** | Primary recommendation: Terminal `Blocked` + new immutable `spec_revision` (`P4-DEC-003 Option A`); zero-migration alternative: explicit human `--cascade-rework` via lawful `Human Review -> Ready` (`Option C`). | Ad-hoc `Blocked -> Ready` transition without ADR amendment (`Option B` without governance), or silent automatic cascade rework. | Strictly honors `ALLOWED_TASK_TRANSITIONS.Blocked = []` and human-authority boundaries (`ADR-02`, `ADR-05`) while giving the System Owner a transparent choice between maximum immutability (`Option A`) and in-revision recovery (`Option C`). |
| **Concurrency & External I/O (`P4-F04`)** | Unified 9-tier canonical lock order + 3-phase external-I/O protocol + post-sign revalidation + bounded `lock_timeout`/retry. | Holding PostgreSQL transactions open across Git/Unity/signing, or leaving `startClaimedTask`/`recordVerifiedBuildAndArtifact` lock order inverted. | Prevents connection exhaustion and known AB/BA deadlocks without fabricating impossible zero-crash guarantees across external I/O boundaries. |

---

## 20. Updated Owner Decision Register (`P4-DEC-001`–`P4-DEC-006`)

> **Governance Rule:** None of the six decisions below is approved. All remain pending explicit Human System Owner decision.

### `P4-DEC-001` — `TASKS.json` Schema Versioning
- **Problem:** Phase 4 adds optional task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`). Should `schema_version` remain `"1.0"` or introduce `"1.1"`?
- **Options:**
  - **Option A:** Keep `schema_version: "1.0"` with optional Phase 4 fields.
  - **Option B:** Accept both `"1.0"` and `"1.1"`, requiring `"1.1"` whenever Phase 4 fields are present.
- **Advantages / Disadvantages:** Option A avoids a version branch but blurs `"1.0"` capability boundaries; Option B provides explicit version signaling with minimal validator code.
- **Recommended Option:** **Option B** (accept `"1.0"` verbatim; `"1.1"` unlocks Phase 4 optional fields).
- **Required Safeguards:** Preserve `additionalProperties: false`; cross-validate `asset_ids` against `ASSET_MANIFEST.json` and `context_from` against DAG ancestors.
- **Compatibility Impact:** 100% backward-compatible with all existing `"1.0"` specs.
- **Affected Tasks:** `P4-T01`, `P4-T08`, `P4-T09`, `P4-T10`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-002` — Rework Git Strategy & Contamination Lineage
- **Problem:** When a committed task in `Human Review` is rejected for rework on Option A `feat/<feature-id>`, how should Git history and contaminated downstream commits be handled?
- **Options:**
  - **Option A:** Forward-rework commit on `feat/<feature-id>` paired with mandatory `P4-F02` contamination discovery (`DAG_Descendants ∪ Git_Ancestry_Descendants`), stale output/artifact invalidation, and lineage verification.
  - **Option B:** Automatic `git revert` of the rejected commit when at branch tip (fail closed if non-tip), then rework on top.
- **Advantages / Disadvantages:** Option A preserves append-only Git history, handles non-tip commits cleanly, and never rewrites committed SHAs; Option B isolates tip rework slightly better but fails/conflicts whenever another commit exists above the rejected commit. Neither option alone fixes contaminated downstream artifacts without `P4-F02` invalidation.
- **Recommended Option:** **Option A** (forward-rework commit + mandatory `P4-F02` contamination invalidation and `P4-T05` source lineage verification).
- **Required Safeguards:** Record `superseded_commit_sha` in audit; block rework if any contaminated task is `Running`/`Static Check` or `Completed`; block release approval/signing of contaminated artifacts; never rewrite Git history.
- **Compatibility Impact:** Preserves all existing `task_attempts.commit_sha` and `audit_events` records verbatim.
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-003` — Stale Downstream & Contaminated Task Recovery (`P4-F05`)
- **Problem:** Under `milestone_only`, if upstream `U` is rejected after contaminated task `D` (`DAG_Descendants ∪ Git_Ancestry_Descendants`) already entered `Human Review`, how can `D` lawfully recover given `ALLOWED_TASK_TRANSITIONS.Blocked = []` (terminal) and `source_review_action_id UNIQUE`?
- **Options:**
  - **Option A (Terminal `Blocked` + New Immutable Spec Revision):** Transition stale `Human Review` / `Failed` contaminated tasks to terminal `Blocked` (`task.invalidated_by_upstream_rework`). Recovery requires creating and human-approving a **new immutable `spec_revision`** (no `Blocked -> Ready` transition).
  - **Option B (New `Blocked -> Ready` Requeue Transition):** Introduce an explicit human-authorized `Blocked -> Ready` transition + new `attempt_kind` via an Architecture Change Request amending Approved Architecture v1.0 §7 and additive `migrations/0009`.
  - **Option C (Explicit Human `--cascade-rework` via Existing Lawful `Human Review -> Ready`):** Require explicit human `--cascade-rework` confirmation naming affected `Human Review` tasks, atomically recording a distinct `review_actions` (`decision = 'rework'`) row per contaminated task and creating fresh `rework` attempts (`Human Review -> Ready`) gated by `DagScheduler` until `U` passes Static Check. (`Completed` and `Blocked` still strictly require a new immutable `spec_revision`.)
- **Advantages / Disadvantages:** Option A requires zero ADR/schema changes, zero synthesized cascade review rows, and matches Phase 3's proven `rev-0006 -> rev-0007` model, at the cost of a new spec revision on rare `milestone_only` mid-graph rejections. Option C enables zero-migration in-revision recovery for `Human Review` tasks while preserving `Blocked: []` and `Completed: []`, at the cost of multi-task cascade review records and stricter CLI confirmation UX. Option B weakens `Blocked` terminal semantics and requires an ADR amendment + migration.
- **Recommended Option:** **Option A (Primary Baseline)** — safest, zero-migration, strictly preserves `Blocked: []` without synthesizing cascade review rows; **Option C** is documented as the sole zero-migration in-revision alternative if the owner prefers avoiding new spec revisions during `milestone_only` rework.
- **Required Safeguards:** Zero unsupported `Blocked -> Ready` transitions; fail closed on `Running`/`Static Check`/`Completed` contaminated tasks; deterministic invalidation of contaminated artifacts.
- **Compatibility Impact:** Zero schema migration under Option A or Option C; Option B requires `migrations/0009` + Architecture Change Request.
- **Affected Tasks:** `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15`.
- **Current Decision Status:** `REQUIRES_REVISED_OWNER_DECISION`

### `P4-DEC-004` — Feature Runner Stop Policy (`P4-F02`)
- **Problem:** Under `review_gate_mode = "per_task"`, should `factory run feature` stop on the first task entering `Human Review`, or continue draining DAG-independent `Ready` tasks on the same feature branch?
- **Options:**
  - **Option A (Revised Recommendation — Stop on First Human Review):** Stop `FeatureWorkflowRunner` immediately (`STOPPED_AWAITING_HUMAN_REVIEW`) whenever any committed task on `feat/<feature-id>` is pending Human Review under `per_task`.
  - **Option B (v0.1 Proposal — Drain Independent Ready Tasks):** Continue executing DAG-independent tasks on the same feature branch before Human Review.
- **Advantages / Disadvantages:** Option A eliminates unreviewed Git commit contamination across independent tasks by construction on Option A's shared linear branch, while preserving `milestone_only` progression and cross-feature 2-slot parallelism. Option B exposes `T02` to `T01`'s unapproved commit `C1` without branch isolation and is **unsafe** without per-task isolated branches.
- **Recommended Option:** **Option A** (conservative stop on first `Human Review` under `per_task`; `--stop-on-review` also available as an optional override in `milestone_only`).
- **Required Safeguards:** Enforce unreviewed-commit exposure check inside `DagScheduler` / `FeatureWorkflowRunner`; preserve `milestone_only` non-milestone progression and cross-feature parallelism on `slot-2`.
- **Compatibility Impact:** Purely additive CLI command (`factory run feature`); zero impact on existing single-task `factory run`.
- **Affected Tasks:** `P4-T03`, `P4-T05`, `P4-T11`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-005` — `TaskOutputManifest` Persistence & Stale Artifact Detection
- **Problem:** Where should structured `TaskOutputManifest` records and non-build task outputs be persisted, and how are invalidated outputs prevented from appearing current given immutable `product_artifacts` (`trg_product_artifacts_immutable`, `migrations/0007`–`0008`)?
- **Options:**
  - **Option A:** Persist `TaskOutputManifest` in immutable `audit_events` (`task.output_manifest.recorded`) and register non-build outputs (`source_ref`, `asset_ref`, `unity_scene`, `unity_prefab` — all already in `migrations/0005:53` CHECK constraint) in `product_artifacts`, deriving current vs. stale/contaminated state deterministically from `(task_id, attempt_id, git_commit_sha)` + `audit_events` invalidation records + active `spec_revision_id`.
  - **Option B:** Create a dedicated `task_output_manifests` table via additive `migrations/0009`.
- **Advantages / Disadvantages:** Option A requires zero DB migration, reuses `migrations/0005`–`0008` immutability and release-only triggers (`factory_validate_release_approval` already blocks non-release `artifact_type NOT IN ('apk','aab','ipa')`), and keeps full append-only lineage; Option B enables direct SQL joins on manifests at the cost of a new migration.
- **Recommended Option:** **Option A** (reuse `audit_events` + `product_artifacts` with deterministic staleness derivation).
- **Required Safeguards:** Verify all non-null `product_artifacts` columns (`spec_revision_id`, `spec_revision`, `snapshot_hash`, `storage_ref`, `file_name`, `sha256`, `created_by`); enforce `REL_ARTIFACT_CONTAMINATED_BY_REWORK` in `factory release approve` / `factory release sign` whenever an artifact's attempt or `git_commit_sha` is contaminated by an upstream rework/invalidation event.
- **Compatibility Impact:** Zero schema migration; 100% compatible with `migrations/0005`–`0008` triggers.
- **Affected Tasks:** `P4-T09`, `P4-T14`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-006` — iOS Source Provenance Parity
- **Problem:** `iosMetadataPort` (`apps/cli/src/composition/runtime.ts:537,584`) still hardcodes `gitCommitSha: null` unlike Android `P3H-002`.
- **Options:**
  - **Option A:** Fix in Phase 4 (`P4-T10`) via `verifyWorktreeSourceProvenance()`, verified with deterministic unit tests on Windows (no macOS runner required).
  - **Option B:** Defer until a macOS/Xcode runner is provisioned.
- **Advantages / Disadvantages:** Option A closes a known provenance inconsistency cleanly at `S` complexity with zero macOS requirement; Option B leaves hardcoded `null` in `runtime.ts`.
- **Recommended Option:** **Option A** (include in `P4-T10`, preserving `DEFERRED_PLATFORM_UNAVAILABLE` on Windows and zero fabricated iOS build PASS).
- **Required Safeguards:** Same pre/post-build `verifyWorktreeSourceProvenance()` and `recordVerifiedBuildAndArtifact()` checks as Android.
- **Compatibility Impact:** Zero impact on Windows/Android runtime behavior.
- **Affected Tasks:** `P4-T10`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

---

## Appendix — Architecture Review Corrections (`P4-F01`–`P4-F05`)

| Finding | v0.1 Problem | Source Evidence | v0.2 Correction | Affected Tasks | Resolution Status |
|---|---|---|---|---|---|
| **`P4-F01`** | Assumed PostgreSQL `feature_branch` lease alone prevented 2-slot checkout conflicts, ignoring Git's independent worktree branch checkout ownership after lease release. | `packages/core/src/worktrees/manager.ts:650-653, 730-752`; `packages/core/src/scheduler/scheduler.ts:578-585`; `packages/core/src/worktrees/git-runner.ts:252-301` | Added **Feature Branch Worktree Affinity & Fenced Checkout Handoff Contract** (Section 6.2) grounded in live `git worktree list --porcelain`, sticky slot affinity, fenced `git switch --detach HEAD` handoff, and pre-switch conflict guards. | `P4-T03`, `P4-T06`, `P4-T11`, `P4-T13`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-F02`** | Conflated logical DAG dependencies with Git commit ancestry on shared `feat/<feature-id>`; recommended `P4-DEC-004 Option B` (draining independent tasks in `per_task`) and missed Git-ancestry contamination on rejection. | `packages/core/src/scheduler/dag-evaluator.ts:181-242`; `packages/core/src/worktrees/manager.ts:730-756`; `packages/core/src/workflow/engine.ts:1422-1510` | Explicitly separated DAG dependency vs. Git commit ancestry (Section 5.2), defined **Unreviewed Source Commit Exposure Contract** (Section 8.3), revised `P4-DEC-004` to **Option A** (stop on first `Human Review` in `per_task`), and expanded `milestone_only` invalidation to `DAG_Descendants ∪ Git_Ancestry_Descendants`. | `P4-T03`, `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T15` | `RESOLVED_WITH_OWNER_DECISION` *(awaits `P4-DEC-002` & `P4-DEC-004` approval)* |
| **`P4-F03`** | Proposed releasing the slot lease *before* calling `rollbackFailedTaskToBeforeRef()`, creating an unprotected race window for concurrent slot claims mid-cleanup. | `packages/core/src/worktrees/manager.ts:1339-1341` (`#assertNoHoldingLeases`); `packages/worker/src/executor/worker.ts:228-291` | Designed **Fenced Worktree Cleanup and Retry Contract** (`rollbackFailedTaskUnderFencedLease`, Section 8.5): retains active fenced `L_slot + L_branch` during Unity liveness check, diff preservation, rollback, and cleanliness verification; persists `Failed -> Ready` only after clean verify; releases leases last. Preserves unleased `rollbackFailedTaskToBeforeRef()` for offline operator use. | `P4-T04`, `P4-T06`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-F04`** | Proposed lock order contradicted existing `startClaimedTask()` and `recordVerifiedBuildAndArtifact()` lock orders, lacked full external-I/O TOCTOU boundaries, and made an absolute `"zero deadlock cycles"` claim. | `packages/core/src/scheduler/scheduler.ts:785-806`; `packages/core/src/repositories/artifacts-release.ts:512-980`; `packages/core/src/workflow/spec-governance.ts:1005-1483`; `packages/core/src/worktrees/manager.ts:1430-1543`; `apps/cli/src/commands.ts:2317-2800` | Completed 13-operation source-backed lock-order & external-I/O audit matrix (Section 10.3), defined unified 9-tier canonical lock order harmonizing `startClaimedTask` and `recordVerifiedBuildAndArtifact`, added 3-phase external-I/O protocol (including post-sign revalidation and fenced merge), added bounded `lock_timeout` + `40P01`/`55P03` handling, and replaced absolute claims with qualified verification & residual risks. | `P4-T02`, `P4-T03`, `P4-T06`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-F05`** | Recommended `P4-DEC-003 Option A` with an unsupported `"Blocked -> explicit operator re-queue"` assumption despite `Blocked` being terminal (`Blocked: []`). | `packages/core/src/workflow/types.ts:25-34` (`ALLOWED_TASK_TRANSITIONS.Blocked = []`); `migrations/0001_initial_factory_schema.sql:218,227-236` (`source_review_action_id UNIQUE`); Approved Architecture v1.0 §7 | Removed all unsupported `Blocked -> Ready` assumptions; defined complete 8-state **Stale Downstream Task Recovery Contract** (Section 9.3); transparently evaluated Options A (terminal `Blocked` + new immutable spec revision), B (new transition requiring ADR amendment + migration), and C (explicit human `--cascade-rework` via existing `Human Review -> Ready`); updated `P4-DEC-003` to `REQUIRES_REVISED_OWNER_DECISION`. | `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15` | `OPEN_REQUIRES_OWNER_DECISION` *(contract complete; awaits explicit owner selection on `P4-DEC-003`)* |
