# Phase 4 — Multi-Task Production Workflow Architecture (v0.2.1)

> **Task ID:** `P4-DESIGN-001-V0.2.1`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Revision Date (UTC):** `2026-11-23`  
> **Scope:** Phase 4 Architecture Design Only (Zero runtime, schema, database, Unity, or provider changes authorized by this document)  
> **Authoritative Parent Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Approved Completion Contract:** [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md) (`APPROVED — Human System Owner`, Model A + F03 Option 1)  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md) *(preserved unchanged)*  
> **Historical Drafts (Preserved Unchanged):** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md) (`CHANGES_REQUIRED`, `P4-F01`–`P4-F05`) & [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md) (`CHANGES_REQUIRED`, `P4-V02-F01`–`P4-V02-F05`)  
> **Companion Backlog:** [PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md)

---

## 1. Version History & Formal Review Corrections (`P4-F01`–`P4-F05` & `P4-V02-F01`–`P4-V02-F05`)

| Version | Status | Summary |
|---|---|---|
| `v0.1` ([Architecture v0.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Initial Phase 4 multi-task architecture grounded in codebase audit. Review identified five defects (`P4-F01`–`P4-F05`). |
| `v0.2` ([Architecture v0.2](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Addressed `P4-F01`–`P4-F05` (worktree affinity, DAG vs. Git ancestry separation, fenced rollback, 9-tier lock order, lawful stale-task recovery). Subsequent contract consistency review identified five remaining contradictions (`P4-V02-F01`–`P4-V02-F05`). |
| `v0.2.1` (this document) | `PROPOSED — Pending Human System Owner Approval` (2026-11-23) | Self-contained revision resolving all five contract consistency findings (`P4-V02-F01`–`P4-V02-F05`): (1) **Rejected Attempt Remediation & Effective Source Lineage Contract** eliminating permanent forward-rework Git ancestry false positives; (2) **Reordered `approveSpecRevision` Transaction** (`T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9`) plus full 13-op + trigger lock-order audit; (3) **Fenced Git Subprocess Lifecycle & Verified `.recovery-diffs/` Isolation** eliminating unsafe `finally` slot releases and mid-Git expiry illusions; (4) **Cascading Invalidation Authorization Contract** strictly separating Human Review decisions from deterministic system invalidation with fingerprinted confirmation; and (5) **Atomic-Ownership Feature Branch Handoff Protocol** + aligned `FeatureWorkflowRunner` dependency gates (`P4-T09`, `P4-T12`). |

### Summary of Original Review Findings Preserved (`P4-F01`–`P4-F05`)
- **`P4-F01`:** Sticky feature-to-slot affinity grounded in live `git worktree list --porcelain` (`git-runner.ts:252-301`) with fenced checkout handoff and pre-switch foreign-owner checks.
- **`P4-F02`:** Explicit separation of logical DAG dependencies (`depends_on`) from Git commit ancestry (`git merge-base --is-ancestor`), conservative `per_task` Human Review stopping (`P4-DEC-004 Option A`), and `DAG_Descendants ∪ Git_Ancestry_Descendants` contamination discovery.
- **`P4-F03`:** Dual rollback modes — preserving unleased `rollbackFailedTaskToBeforeRef()` (`manager.ts:1317-1421`) for offline manual operator use and adding fenced `rollbackFailedTaskUnderFencedLease()` for in-flight compile-retry cleanup.
- **`P4-F04`:** `REPEATABLE READ READ ONLY` Model A read snapshots (F05), unified 9-tier canonical PostgreSQL lock order, 3-phase external-I/O TOCTOU protocol, bounded `lock_timeout` + `40P01`/`55P03` retries on DB-only transactions, and qualified residual risk claims.
- **`P4-F05`:** Strict compliance with `ALLOWED_TASK_TRANSITIONS` (`Blocked: []`, `Completed: []`) removing all unsupported `Blocked -> Ready` transitions and evaluating `P4-DEC-003` Options A, B, and C transparently.

### Summary of Final Contract Consistency Corrections Added in v0.2.1 (`P4-V02-F01`–`P4-V02-F05`)
- **`P4-V02-F01` (Forward-Rework Git Ancestry False Positives):** Replaced raw ancestry blocking with the **Rejected Attempt Remediation & Effective Source Lineage Contract** (`isSourceLineageCurrentlyValid`), distinguishing permanently invalidated old attempts/artifacts (`C1`, `C2`) from verified post-remediation commits and re-executed downstream attempts (`C3`, `C4`) using existing immutable `audit_events` with zero DB migrations (Section 5.2, Section 8.2–8.3, Section 13, Section 15.2, Section 20).
- **`P4-V02-F02` (Remaining Canonical Lock-Order Contradiction):** Audited `SpecRevisionGovernanceService.approveSpecRevision()` (`spec-governance.ts:1007-1483`) and `recordSpecApproval()` (`spec-revisions.ts:1058-1298`), confirming **two** inversions (`T7 -> T4` and `T7 -> T6`) plus `migrations/0006`–`0008` trigger `FOR SHARE` lock order requirements. Corrected via **Option A in-transaction reordering** (`T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9`) preserving 100% atomicity and F03 invariants (Section 10.2–10.4).
- **`P4-V02-F03` (Lease Expiration During Active Git Execution & `.recovery-diffs/`):** Designed the **Fenced Git Subprocess Lifecycle & Recovery Isolation Contract** (`spawn()` + Windows process-tree termination + verified exit + conditional lease disposition removing unconditional `finally` release + constructor-enforced outside-worktree `recoveryDiffsDir` + 12-case failure matrix) (Section 8.5, Section 11).
- **`P4-V02-F04` (Human Authorization for Cascading Invalidation):** Designed the **Cascading Invalidation Authorization Contract** enforcing 2-stage dry-run impact discovery + SHA-256 `impactFingerprint` confirmation + transactional revalidation, strictly prohibiting fabricated `review_actions` rows under `P4-DEC-003 Option A` (using deterministic `audit_events` following `spec-governance.ts:1340-1385`) while specifying exact multi-task human authorization under `Option C` (Section 9.3–9.5, Section 20).
- **`P4-V02-F05` (Worktree Handoff Ownership & Backlog Dependencies):** Designed the **Atomic-Ownership Feature Branch Handoff Protocol** maintaining continuous `feature_branch` lease ownership across an atomic `slot-1 -> slot-2` swap (working cleanly under both `globalMaxConcurrency = 1` and `2` with zero schema migration), and aligned `FeatureWorkflowRunner` (`P4-T11`) dependencies to include `P4-T09` and `P4-T12` while documenting why `P4-T13` remains independently deployable (Section 6.2, Section 7.2, Backlog v0.2.1).

---

## 2. Executive Summary, Goals, Invariants & Non-Goals

### Executive Summary
Phase 3 verified single-task execution against real PostgreSQL, Git worktrees, Antigravity MCP, Unity `6000.3.28f1`, and Android Development APK pipelines. Phase 4 evolves the Factory to coordinate a complete multi-task Unity game feature from one approved immutable specification revision while reusing `@game-factory/core`, `@game-factory/worker`, `@game-factory/integration-unity`, and `@game-factory/integration-assets`.

### Architecture Goals
- Coordinate multi-task DAG production (Asset Pipeline, Codex `core_complex`, Antigravity `small_local`, Unity Editor Builder scene assembly, and `ci_build` Android builds) with **0 Control Plane LLM tokens** (`ADR-01`).
- Guarantee continuous Git checkout and feature-branch ownership across 1–2 fixed worktree slots while preserving warm Unity `Library/` caches and safe cross-feature parallelism (`P4-F01`, `P4-V02-F05`, `ADR-07`).
- Prevent unreviewed or rejected commits on a shared feature branch from silently contaminating subsequent tasks or releases while permitting lawful forward-rework remediation without rewriting Git history (`P4-F02`, `P4-V02-F01`, `ADR-11`).
- Supervise mutating Git subprocesses under active fenced ownership so mid-operation lease expiry or crashes never expose a half-cleaned worktree to competing workers (`P4-F03`, `P4-V02-F03`).
- Enforce one strictly verified 9-tier canonical PostgreSQL lock order (including `approveSpecRevision` and DB trigger prerequisites), F05 read-snapshot consistency, and 3-phase external-I/O revalidation (`P4-F04`, `P4-V02-F02`, `ADR P3H-001 v1.1`).
- Strictly distinguish explicit human review decisions from deterministic system invalidation and preserve all terminal state-machine invariants (`P4-F05`, `P4-V02-F04`).

### Core Phase 4 Safety Invariants
1. **No branch checked out in two worktrees simultaneously, and no gap in `feature_branch` ownership during slot handoff** (`P4-F01`, `P4-V02-F05`).
2. **No two concurrent writers for one feature** (`P4-F01`, `P4-D03`).
3. **No unsafe worktree switch, detach, or rollback during active Unity or unconfirmed Git subprocess execution** (`P4-F01`, `P4-F03`, `P4-V02-F03`).
4. **No task on `feat/<feature-id>` consumes an unapproved commit under `per_task`; previously invalidated attempts/artifacts (`C1`, `C2`) stay permanently invalidated while post-remediation re-executed outputs (`C3`, `C4`) become eligible only after verified remediation and required gates** (`P4-F02`, `P4-V02-F01`).
5. **No unconditional slot lease release on rollback failure or uncertainty; recovery diffs are persisted and verified strictly outside the worktree before destructive Git commands** (`P4-F03`, `P4-V02-F03`).
6. **No fabricated human actor or silent human review action on another task; no unsupported `Blocked -> Ready` transition; no mutation of terminal `Completed` tasks** (`P4-F05`, `P4-V02-F04`).
7. **No persisted feature finalization (`features.status = 'completed'`, `feature_finalizations`, `completed_at`); Model A + F03 remain authoritative** (`ADR P3H-001 v1.1`).

### Explicit Non-Goals
- No autonomous LLM orchestrator or LLM task reclassification (`ADR-01`, `ADR-06`).
- No automated gameplay QA, test runners, or automated test screenshots/videos (`ADR-04`, `ADR-12`).
- No direct `.unity`/`.prefab`/`.meta` YAML editing (`ADR-08`, `ADR-10`).
- No multi-engine runtime implementation (`ADR-02`).
- No automatic Git history rewriting (`git reset --hard` past committed history or `git push --force`) or silent revocation of immutable human approvals.
- No one-permanent-worktree-per-feature expansion (strictly 1–2 fixed slots per project per `ADR-07`).
- No runtime implementation, schema migration, or live execution during `P4-DESIGN-001-V0.2.1`.

---

## 3. Existing Architectural Constraints

Phase 4 strictly inherits:
- **Approved Architecture v1.0 (`ADR-01`–`ADR-12`):** Unity-first, 0-LLM Control Plane, three-stage production plane, no automated gameplay QA, single-worker conditional routing, stateless workers with 1–2 fixed worktrees, Editor API/Builder-only scene/prefab authoring, bounded retries/budgets, mandatory human spec/task/release approvals.
- **Approved ADR P3H-001 v1.1 (2026-11-23):** Model A Computed Feature Completion (`WorkflowEngine.checkFeatureCompletionEligibility()`), F03 exact active immutable revision fail-closed (`feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === specRevisionId`), F04 no authoritative persisted feature completion timestamp, F05 mandatory mutation-boundary concurrency safeguards.
- **Immutable Migrations (`migrations/0001`–`0008`):** Historical migrations and immutability triggers (`factory_prevent_mutation()`, `trg_product_artifacts_immutable`, `trg_review_actions_immutable`, `trg_spec_approvals_immutable`, `migrations/0006`–`0008` release chain triggers) remain untouched.

---

## 4. High-Level Component Architecture

```mermaid
flowchart TB
  subgraph CLI["CLI & Operator Interface (apps/cli — 0 LLM)"]
    CMD_RUN["factory run feature (P4-T11)<br/>Bounded loop · per_task stop · preflight gated"]
    CMD_REV["factory review (P4-T07, P4-T12)<br/>Impact preview · fingerprinted cascade · exact replay"]
    CMD_REC["factory recover / lease clear / rollback / merge (P4-T14)<br/>Supervised recovery · handoff recovery · Option A merge"]
    CMD_STAT["factory status / tasks / builds / costs (REUSED + P4-T13)"]
  end

  subgraph CP["Deterministic Control Plane (packages/core — 0 LLM)"]
    RUNNER["FeatureWorkflowRunner (P4-T11)<br/>Depends on P4-T01..T10 + P4-T12"]
    SCHED["DagScheduler (P4-T03)<br/>Tx dep check · continuous feature_branch handoff"]
    ROUTER["RuleBasedTaskDispatcher & Preflight (P4-T06, P4-T12)<br/>Provider preflight · crash-safe catch"]
    WF["WorkflowEngine & SpecGovernance (P4-T02, P4-T07)<br/>REPEATABLE READ snapshots · strict 9-tier lock order"]
    REC["WorkflowRecoveryService (P4-T06)<br/>Git PID liveness · handoff recovery · SHA reconcile"]
    CTX["StatelessTaskPacketBuilder (P4-T08)<br/>Writable scope + read-only upstreamContext"]
    WT["FixedWorktreeManager & SupervisedGitRunner (P4-T03..T05)<br/>Porcelain affinity · supervised rollback · remediation lineage"]
    COMP["Model A Computed Completion (REUSED + P4-T02)<br/>Snapshot reads + locked mutation revalidation"]
  end

  subgraph WORKERS["Stateless Production Workers & Integrations"]
    ASSET["ZeroLlmAssetPipeline (P4-T10)<br/>Per-task asset_ids + output manifest"]
    AGY["AntigravitySmallLocalExecutor (REUSED)"]
    CDX["CodexCoreComplexExecutor (REUSED)"]
    UNITY["UnityCliAdapter & Android/iOS Pipelines (P4-T10)<br/>Per-task scene_job + build_profile + provenance"]
  end

  subgraph DATA["Persistence & Isolation"]
    PG[("PostgreSQL (0001..0008)<br/>Verified 9-tier lock order · 0 migrations")]
    GIT[("Git Fixed Worktrees (slot-1..slot-2)<br/>Sticky affinity · continuous-owner handoff · external .recovery-diffs")]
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

## 5. Multi-Task DAG Contract & Effective Source Lineage (`P4-D01`, `P4-F02`, `P4-V02-F01`)

### 5.1. Structural DAG Invariants (Reused + Extended)
- **Stable Task IDs & Structural Validation:** Preserves `schemas/tasks.schema.json`, `validateDependencyGraph()` (`packages/contracts/src/validators/dag.ts:19-154`), and `validateTasksDocument()` (`tasks.ts:407-1035`) for duplicate IDs, self-edges, duplicate dependencies, missing dependencies, 3-color DFS cycles, and deterministic topological order `(priority ASC, topologicalIndex ASC, taskKey ASC, id ASC)` (`dag-evaluator.ts:19-108`).
- **Additive Optional Task Fields (per `P4-DEC-001`):** `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile` (Section 14).

### 5.2. Logical DAG Dependencies vs. Git Ancestry vs. Effective Remediation Lineage (`P4-F02`, `P4-V02-F01`)
Under Option A (one append-only linear branch `feat/<feature-id>` per feature), Phase 4 distinguishes **three** separate relations:

| Dimension | Logical DAG Dependency (`depends_on`) | Raw Git Commit Ancestry | Effective Source Lineage (`P4-V02-F01`) |
|---|---|---|---|
| **Definition** | Declared in `TASKS.json.tasks[*].depends_on`, persisted in `task_dependencies`. | `git merge-base --is-ancestor C_u C_x` on `feat/<feature-id>`. | Attempt-aware, remediation-aware validity computed from `(Git ancestry, task_attempts, review_actions, audit_events invalidation & remediation records, active spec_revision_id)`. |
| **Why Raw Ancestry Alone Fails (`P4-V02-F01`)** | Misses DAG-independent tasks (`T02`) built on unapproved `C1`. | Under forward-rework (`C0 -> C1 [rejected] -> C2 [contaminated] -> C3 [T01 rework] -> C4 [T02 re-exec]`), `git merge-base --is-ancestor C1 C4` **always returns true** even after `C3` validly remediates `C1`! | Distinguishes permanently invalidated old attempts/outputs (`C1`, `C2`) from remediated post-`C3` attempts/outputs (`C3`, `C4`) without rewriting Git history. |
| **Control Plane Enforcement** | `evaluateDagSchedule()`, `markTaskReady()`, `scheduleNextTask()`. | Helper primitive `findGitAncestryDescendants()` used during rejection discovery and lineage verification. | Deterministic predicate `isSourceLineageCurrentlyValid(...)` enforced by `DagScheduler`, `FixedWorktreeManager`, `createCiBuildDispatchPort`, and release gates. |

### 5.3. Task Readiness & Eligibility Conditions
A task `T` in `Created` (for promotion) or `Ready` (for claiming) is eligible to execute if and only if **all** of the following hold atomically:
1. **Exact Active Approved Spec Revision (F03):** `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === T.specRevisionId` with matching `(specRevision, snapshotHash)` and approved `spec_approvals` row.
2. **All Direct DAG Upstreams Releasable:** Every `U ∈ depends_on(T)` satisfies `evaluateDependencyReleaseEligibility(U, reviewGateMode).dependencyReleasable === true`.
3. **Effective Source Lineage & Unreviewed Exposure Policy Satisfied (`P4-F02`, `P4-V02-F01`):**
   - `isSourceLineageCurrentlyValid(candidateContext, activeRevision, gitHead, history)` evaluates `valid === true` (Section 8.2.2).
   - Under **`per_task`**: Zero *other* tasks `P ≠ T` in the active spec revision hold an unapproved commit on `feat/<feature-id>` (`P.latestCommitSha !== null && P.currentState !== "Completed"`). (Self-rework of `T` on its own rejected commit `C1` is explicitly permitted by Rule 3 of Section 8.2.2!)
   - Under **`milestone_only`**: Zero *other* tasks `P ≠ T` in the active spec revision have an **unresolved** rejected attempt on `HEAD`, and zero milestone/end-of-feature tasks hold an unapproved commit blocking downstream progression.
4. **No Failed/Blocked Upstream Dependency:** Any `U ∈ depends_on(T)` in `Failed` or `Blocked` keeps `T` in `Created` (no `Created -> Failed` edge) with explicit `blockedByUpstreamTaskKeys` diagnostics.
5. **Worktree Checkout Ownership & Continuous Branch Lease Verified (`P4-F01`, `P4-V02-F05`):** Target slot owns (or cleanly acquires via the Atomic-Ownership Handoff Protocol) checkout of `feat/<feature-id>`, and every committed DAG upstream's current valid commit SHA is a verified Git ancestor of `HEAD`.

---

## 6. Deterministic Scheduling & Continuous-Ownership Worktree Affinity (`P4-D02`, `P4-F01`, `P4-V02-F05`)

### 6.1. Ready-Task Discovery & Atomic Claiming
1. **Expiry Sweep:** `ResourceLeaseManager.sweepExpiredLeases(projectId, actor)` moves expired `active` leases to `recovery_blocked` (never silently freeing slots).
2. **In-Transaction Promotion:** `WorkflowEngine.markTaskReady()` verifies exact active spec approval AND locks direct upstream rows (`T5 FOR SHARE`) to verify `dependencyReleasable === true` before `Created -> Ready`.
3. **Atomic Multi-Resource Claim (`DagScheduler.scheduleNextTask()`):** Inside one transaction following the unified 9-tier lock order (Section 10.2), the scheduler:
   - Acquires global concurrency advisory lock (`Tier 1`) and verifies `globalHolding.length < globalMaxConcurrency`.
   - Locks `features (S) -> spec_revisions (S) -> spec_approvals (S) -> tasks [all revision tasks ORDER BY id ASC] (S) -> task_attempts (S)`.
   - Evaluates direct DAG dependencies AND `isSourceLineageCurrentlyValid(...)` on locked rows.
   - Resolves slot assignment via the **Sticky Affinity & Atomic-Ownership Feature Branch Handoff Protocol** (Section 6.2).
   - Acquires both the exclusive slot lease (`unity_editor` / `worktree_slot`) AND the exclusive `feature_branch` lease (`resource_type = 'feature_branch'`, `resource_key = '<projectId>:<featureRecordId>'`, `slot_id = 'branch:<featureRecordId>'`) atomically inside the same transaction with monotonic fencing tokens.

### 6.2. Sticky Affinity & Atomic-Ownership Feature Branch Handoff Protocol (`P4-F01`, `P4-V02-F05`)

**Verified Source Facts:**
- `FixedWorktreeManager.ensureSlotInitialized()` (`manager.ts:650-653`) creates slots in `--detach` mode; `prepareTaskOnFeatureBranch()` (`manager.ts:730-752`) runs `git switch feat/<feature-id>` and retains checkout after lease release.
- `migrations/0001:351`, `0002:43-45`, and `0006:10-12` ALREADY support `resource_type = 'feature_branch'` with exclusive holding uniqueness on `(project_id, resource_type, resource_key)` AND `(project_id, resource_type, slot_id)` WHERE `status IN ('active', 'recovery_blocked')`.
- `ResourceLeaseManager.acquireSlotLease()` (`leases.ts:166-181`) enforces `globalMaxConcurrency` per `resource_type`, so holding TWO `unity_editor` slot leases simultaneously would block under `globalMaxConcurrency = 1`.
- **v0.2 Defect (`P4-V02-F05`):** v0.2 Rule 4 allowed detaching `slot-1`, releasing `slot-1`, and then claiming `slot-2` without explicitly holding continuous `feature_branch` ownership across the detach-and-switch boundary, leaving a gap where a competing scheduler could claim `feat/<feature-id>`.

**v0.2.1 Contract — Sticky Affinity Default + Continuous `feature_branch` Lease Handoff (Zero Schema Migration, Works Under Both `globalMaxConcurrency = 1` and `2`):**

1. **Authoritative Ground Truth:** `WorktreeCheckoutInspector.inspectBranchCheckouts(repoRoot)` parses live `git worktree list --porcelain` (`parseWorktreeListPorcelain`, `git-runner.ts:252-301`) to map `branchName -> owningWorktreePath (slot-1 | slot-2 | primaryRepo)`.
2. **Normal / Default Path (Rules 1–3 — Sticky Affinity First):**
   - **Rule 1 (Primary Repo Conflict — Fail Closed):** If `B = feat/<feature-id>` is checked out in the primary repository root, refuse immediately (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`). Primary repo checkout is NEVER modified automatically.
   - **Rule 2 (Sticky Affinity — Preferred Path):** If `B` is already checked out in fixed slot `slot-k`:
     - If `slot-k` has zero holding leases (`active`/`recovery_blocked`), pin `chosenSlotId = slot-k` and claim `(L_slot_k, L_branch)` atomically in one transaction. Zero branch switch; warm Unity `Library/` cache preserved.
     - If `slot-k` has an `active` lease → return `slots_busy`.
     - If `slot-k` has a `recovery_blocked` lease → return `blocked_for_recovery` (never move `B` off a slot with uncertain state or live Unity).
   - **Rule 3 (Unowned Branch on Free Detached Slot):** If `B` is not checked out in any worktree and a free unleased slot `slot-k` is in detached HEAD state, claim `(L_slot_k, L_branch)` atomically and switch `slot-k` to `B`.
3. **Rule 4 — Atomic-Ownership Feature Branch Handoff Protocol (When `B` Must Transfer From Idle `slot-old` to `slot-new`, or Displace Idle Unleased `B_other`):**
   *Guarantees ONE authoritative `L_branch` owner continuously from Step 1 through task execution with ZERO microsecond ownership gap:*
   - **Step 1 (Tx 1 — Acquire Continuous `L_branch` + `L_slot_old`, `T1..T7`):** Inside one PostgreSQL transaction, acquire exclusive **`L_branch`** (`resource_type = 'feature_branch'`, `holder_id = handoff-<uuid>`, bound to `candidateTask.id` & `latestAttempt.id`) AND exclusive **`L_slot_old`** (`slot-old`). *(If displacing an idle other feature `B_other` on `slot-new`, also verify `B_other` has zero holding `feature_branch` leases and acquire temporary `L_branch_other` for the detach of `slot-new`!)* Start heartbeats on all held leases immediately.
   - **Step 2 (Pre-Detach Verification on `slot-old`):** Re-verify live `git worktree list --porcelain` confirms `B` is owned by `slot-old`, verify `#assertNoActiveUnity(slot-old)` AND clean `git status --porcelain -z` (fail closed without modifying files if dirty or Unity active — never overwrite operator/dirty files!).
   - **Step 3 (Supervised Detach on `slot-old`):** Execute supervised `git switch --detach HEAD` in `slot-old` (Section 8.5 lifecycle: active heartbeat, PID tracking, `Library/` preserved, branch ref `refs/heads/B` untouched).
   - **Step 4 (Confirm Porcelain Release):** Re-verify via `git worktree list --porcelain` that `slot-old` is `detached` and `B` has zero worktree owners.
   - **Step 5 (Tx 2 — Atomic Slot Swap Under Continuous `L_branch`):** Inside ONE PostgreSQL transaction (`T1 -> T7`), verify `L_branch` is still active (`FOR SHARE + clock_timestamp()`), verify `L_slot_old` is active, **atomically `releaseLease(L_slot_old)` AND `acquireSlotLease(L_slot_new)`** (never releasing `L_branch`!).
     - *If `slot-new` was claimed concurrently by another feature:* Tx 2 fails cleanly → `slot-old` is already safely detached, release `L_slot_old` and `L_branch` cleanly → return `slots_busy`. Zero corruption!
   - **Step 6 (Pre-Switch Verification on `slot-new`):** Verify `#assertNoActiveUnity(slot-new)`, clean `git status --porcelain -z`, and live `git worktree list --porcelain` confirming `slot-new` is `detached` and `B` is unowned.
   - **Step 7 (Supervised Switch on `slot-new`):** Execute supervised `git switch B` (or `switch -c B baseBranch`) in `slot-new`.
   - **Step 8 (Confirm Destination Ownership & HEAD):** Re-verify via `git worktree list --porcelain` and `git rev-parse HEAD` that `slot-new` owns `refs/heads/B` at exact expected `HEAD`.
   - **Step 9 (Tx 3 — Persist Handoff Completion & Proceed):** Verify `L_branch` and `L_slot_new` active (`clock_timestamp()`), append `worktree.branch_handoff_completed` audit event, and pass the **already-held `(L_slot_new, L_branch)`** directly into `startClaimedTask()` without ever releasing `L_branch` in between!
4. **Mandatory Pre-Switch Guard in `prepareTaskOnFeatureBranch()`:** Always re-verifies live `git worktree list --porcelain` under active fenced `(L_slot, L_branch)` before calling `git switch`, failing closed with `WT_BRANCH_CHECKED_OUT_ELSEWHERE` (never using `--ignore-other-worktrees`).

### 6.3. Feature Branch Handoff Crash & Failure Matrix (`P4-V02-F05`)

| Failure Point | `L_branch` State | `L_slot_old` / `L_slot_new` State | Git Worktree State | Safe Recovery Action (`WorkflowRecoveryService`) |
|---|---|---|---|---|
| **Crash before Step 3 (before detach)** | `active` → expires to `recovery_blocked` | `L_slot_old` → `recovery_blocked`; `slot-new` unacquired | `slot-old` still owns `B` cleanly | Verify PID & Unity dead → clear `recovery_blocked` leases → next poll uses Rule 2 sticky affinity on `slot-old`. |
| **Crash during Step 3 (`git switch --detach HEAD`)** | `recovery_blocked` | `L_slot_old` → `recovery_blocked` | `slot-old` may be mid-switch / have `.git/index.lock` | Verify PID, Git child PID, and Unity dead → inspect `git worktree list --porcelain` & `git status` → if clean, finish or accept state & clear leases; if dirty/locked, require operator inspection. |
| **Crash after Step 3, before Step 5 (detached, before Tx 2)** | `recovery_blocked` | `L_slot_old` → `recovery_blocked`; `slot-new` unacquired | `slot-old` is `detached`; `B` is unowned | Verify PID & Unity dead → confirm `slot-old` clean & detached → clear `L_slot_old` + `L_branch` → next poll claims any free detached slot via Rule 3! |
| **Lease lost during Step 3 or Step 7** | `recovery_blocked` (NEVER released in `finally`) | Active slot lease → `recovery_blocked` | Uncertain checkout / active Git child | Terminate Git subprocess + verify exit → leave `recovery_blocked` → `WorkflowRecoveryService` recovers after confirmed exit. |
| **Crash after Step 5, before Step 7 (`L_slot_new` held, before switch)** | `recovery_blocked` | `L_slot_old` released; `L_slot_new` → `recovery_blocked` | `slot-old` detached; `slot-new` detached; `B` unowned | Verify PID & Unity dead → confirm `slot-new` clean → clear `L_slot_new` + `L_branch` → next poll claims free slot cleanly. |
| **Crash during Step 7 (`git switch B` on `slot-new`)** | `recovery_blocked` | `L_slot_new` → `recovery_blocked` | `slot-new` may be partially switched | Verify PID, Git child PID, and Unity dead → inspect `porcelain` & `git status` → if clean, clear leases; if dirty/corrupted, block slot for operator recovery. |
| **Crash after Step 7, before Step 9 audit** | `recovery_blocked` | `L_slot_new` → `recovery_blocked` | `slot-new` cleanly owns `B` at exact `HEAD` | Verify PID & Unity dead → confirm `slot-new` clean → clear leases → next poll pins `slot-new` via Rule 2 sticky affinity! |

---

## 7. Worker Routing & `FeatureWorkflowRunner` Semantics (`P4-D02`, `P4-F02`, `P4-V02-F05`)

### 7.1. Deterministic 0-LLM Routing Table & Pre-Claim Provider Preflight
Preserves the exact 1:1 routing rules in `packages/core/src/dispatcher/router.ts:22-64` and `packages/worker/src/prompts/model-tiering.ts:23-111`:
- `("asset", "deterministic", "asset_script")` → `ROUTE_ASSET_SCRIPT` → `ZeroLlmAssetPipeline` (`0 LLM`)
- `("build", "deterministic", "ci_build")` → `ROUTE_CI_BUILD` → `createCiBuildDispatchPort` (`0 LLM`)
- `("code_scene", "small_local", "antigravity")` → `ROUTE_SMALL_LOCAL_ANTIGRAVITY` → `AntigravitySmallLocalExecutor` (direct MCP; zero Codex pre-planning)
- `("code_scene", "core_complex", "codex")` → `ROUTE_CORE_COMPLEX_CODEX` → `CodexCoreComplexExecutor` (end-to-end; zero Antigravity chaining)
- Unknown/mismatched/unconfigured → `ROUTE_*_BLOCKED` fail-closed (never silently falls back to Codex).
- **Mandatory Pre-Claim Provider Preflight (`P4-T12`, hard prerequisite of `P4-T11`):** Before acquiring any lease or transitioning `Ready -> Running`, verify Antigravity MCP handshake (`inspectCapabilities()`), Codex model/secret resolvability, or Unity/Android toolchain presence. On transient outage, return `STOPPED_ON_PROVIDER_UNAVAILABLE` with task remaining `Ready` (zero lease acquired, zero task burned to `Blocked`).

### 7.2. `FeatureWorkflowRunner` Stop Policy & Mandatory Capability Gates (`P4-F02`, `P4-V02-F05`, `P4-DEC-004`)
Exposed via `factory run feature --project <key> --feature <id> --revision <rev> --hash <sha> --actor <actor> --commit [--max-steps N] [--stop-on-review]`:

- **Mandatory Prerequisite Capabilities (Strictly Enforced in Backlog v0.2.1 DAG):** `FeatureWorkflowRunner` (`P4-T11`) SHALL NOT be enabled until ALL required safety primitives exist: `P4-T01`..`P4-T08`, **`P4-T09` (attempt-level manifest & contaminated-artifact release guards)**, `P4-T10`, AND **`P4-T12` (pre-claim provider preflight & exact review replay)**. Cross-project queue planning (`P4-T13`) is an independently deployable optimization and NOT a safety prerequisite for single-feature `factory run feature`.
- **Pre-Cycle Safety Check:** Refuse to start if any `recovery_blocked` lease, orphaned `Running`/`Static Check` task, unresolved source contamination, or invalid checkout state exists on the feature.
- **Conservative Default Under `per_task` (`P4-DEC-004 Option A`):**
  - Execute at most one task into `Human Review`, then **STOP immediately (`STOPPED_AWAITING_HUMAN_REVIEW`)** whenever any committed task on `feat/<feature-id>` is pending Human Review — **even if DAG-independent sibling tasks (`T02`) are `Ready`**.
  - Safe cross-feature parallelism remains fully supported across `slot-1` and `slot-2` on separate feature branches (`feat/feature-a`, `feat/feature-b`).
- **Progression Under `milestone_only`:**
  - Non-milestone tasks passing Static Check (`Human Review`, `staticCheckStatus = 'pass'`) unlock subsequent tasks up to `--max-steps` (default `10`, hard ceiling `50`) until a `milestone: true` or `end_of_feature: true` task enters `Human Review` (`STOPPED_AWAITING_HUMAN_REVIEW`), a task blocks (`STOPPED_ON_BLOCKED_TASK`), unresolved contamination exists (`STOPPED_ON_CONTAMINATED_LINEAGE`), a provider is unavailable (`STOPPED_ON_PROVIDER_UNAVAILABLE`), slots are busy (`STOPPED_ON_SLOTS_BUSY`), or the feature reaches `FEATURE_ELIGIBLE_FOR_COMPLETION`.
  - Passing `--stop-on-review` overrides `milestone_only` to stop on every `Human Review` entry.
- **Compile-Retry Loop:** Continues into bounded `compile_retry` ONLY after supervised fenced rollback verifies clean worktree state and persists `Failed -> Ready` (Section 8.5).

---

## 8. Worktree, Effective Source Lineage & Supervised Fenced Rollback (`P4-D03`, `P4-F01`–`F03`, `P4-V02-F01`, `P4-V02-F03`)

### 8.1. Intra-Feature Serialization
Multiple workers **SHALL NOT** write concurrently to the same game feature. Every execution on feature `F` holds both an exclusive `slot` lease (`slot-1` or `slot-2`) AND an exclusive `feature_branch` lease (`<projectId>:<featureRecordId>`), coupled with live Git porcelain ownership verification (Section 6.2).

### 8.2. Rejected Attempt Remediation & Effective Source Lineage Contract (`P4-V02-F01`)

#### 8.2.1. Ten Distinct Provenance Entities & Persistence Evaluation (Zero Migrations Required)
Evaluation against `migrations/0001`–`0008` confirms **zero new database columns or migrations are required**. All ten required provenance entities map cleanly onto existing immutable tables + structured `audit_events.payload_json`:

| # | Provenance Concept | Authoritative Storage (Existing Schema — `migrations/0001`–`0008`) |
|---|---|---|
| 1 | **Rejected Attempt** | `task_attempts` row whose `id` is referenced by `review_actions (decision = 'rework', attempt_id = id)` |
| 2 | **Rejected Attempt Commit SHA** | `task_attempts.commit_sha` on the rejected attempt (`C1`) |
| 3 | **Affected / Contaminated Task Attempts** | `audit_events (event_type = 'task.invalidated_by_upstream_rework')` payload `{ invalidatedAttemptId, contaminatedCommitSha, causeTaskId, causeRejectedAttemptId, causeRejectedCommitSha, causeReviewActionId, authorizedImpactFingerprint }` |
| 4 | **Contaminated Output Manifests** | `audit_events (event_type = 'task.output_manifest.recorded')` whose `attempt_id` is either a rejected attempt (`C1`) OR appears as `invalidatedAttemptId` (`C2`) in `task.invalidated_by_upstream_rework` |
| 5 | **Superseding Rework Attempt** | `task_attempts` row with `attempt_kind = 'rework'` and `source_review_action_id = rejection.id` (or subsequent rework attempts `attempt_number > rejected.attempt_number` on the same `(task_id, spec_revision_id)`) |
| 6 | **Remediation Commit SHA** | `supersedingReworkAttempt.commit_sha` (`C3`), persisted atomically in `task.rework_remediation.recorded` audit event inside `completeStaticCheckPass` (`{ taskId, specRevisionId, remediatesAttemptIds: [A1, ...], remediatesCommitShas: [C1, ...], remediationAttemptId, remediationCommitSha: C3 }`) |
| 7 | **Re-Executed Downstream Task Attempt** | Fresh `task_attempts` row `A_new` for task `D` (`A_new.id ∉ invalidatedAttemptIds`) whose `before_task_ref` is a verified descendant of `remediationCommitSha` (`C3`), producing `C4` (on active revision under `P4-DEC-003 Option C`, or on a new immutable `spec_revision` under `P4-DEC-003 Option A`) |
| 8 | **New Output Artifact SHA** | Immutable `product_artifacts` row bound to `(A_new.id, git_commit_sha = C4, sha256)` |
| 9 | **Current Active Immutable Spec Revision** | `features.active_spec_revision_id` (verified fail-closed per F03) |
| 10 | **Outstanding Unresolved Contamination** | Deterministically derived set of (a) active-revision rejected attempts lacking a gate-satisfied remediation commit ancestral to `HEAD`, PLUS (b) active-revision invalidated tasks lacking a valid post-remediation replacement attempt |

#### 8.2.2. Deterministic Validity Predicate (`isSourceLineageCurrentlyValid`)
Given `(targetContext, activeRevision, gitHead, reviewAndInvalidationHistory)` where `targetContext` is either a **task execution claim** (`taskId, attemptId, attemptKind`), a **persisted output manifest**, or a **product artifact** (`artifactId, taskId, attemptId, gitCommitSha`):

1. **Active Immutable Spec Revision Check (F03):**
   - `targetContext.specRevisionId === activeRevision.id` MUST hold. Any attempt, manifest, or artifact from a superseded `spec_revision_id` is permanently `STALE_SUPERSEDED_REVISION` (`valid = false`).
   - Conversely, when a **new immutable `spec_revision`** supersedes a prior revision (`features.active_spec_revision_id = rev_new.id`), prior-revision rejected attempts do **NOT** block execution on `rev_new` (each new immutable spec revision starts with a clean, human-approved baseline `HEAD`).
2. **Permanent Attempt & Artifact Immutability (No Silent Revalidation):**
   - If `targetContext` is an output manifest or `product_artifacts` row whose `attempt_id` is in `RejectedAttempts(activeRevision) ∪ InvalidatedAttempts(activeRevision)` (e.g., `C1` or `C2`), return **`valid = false` (`PERMANENTLY_INVALIDATED_ATTEMPT_OR_ARTIFACT`) unconditionally**. Appending `C3` or `C4` **NEVER** revalidates an already-rejected or already-invalidated attempt or artifact!
3. **Self-Remediation Exception (Strictly Scoped to the Reworking Task Only):**
   - If `targetContext` is a task execution claim for task `U`'s OWN rework attempt (`attemptKind === 'rework'` or a `compile_retry` belonging to `U`'s rework cycle), `U`'s own rejected commits (`C1`, and earlier failed rework commits `C3` if reworked multiple times) in `gitHead` ancestry are **permitted** so `U` can execute its forward-rework commit on `feat/<feature-id>`.
   - This exception applies **ONLY** when `targetContext.taskId === U.id`; it **NEVER** unlocks any other task `D ≠ U`, and still blocks `U` if any *other* task `W ≠ U` has an unresolved rejected commit on `gitHead`.
4. **Effective Remediation Boundary for Other Tasks & Builds:**
   - For every task `U` on `activeRevision` that has at least one rejected attempt `R` whose `rejectedCommitSha` (`C1`) is a Git ancestor of `targetSha` (`gitHead` for claims; `artifact.gitCommitSha` for artifacts):
     - Find `U`'s latest attempt `S` on `activeRevision` (`S.attemptNumber > R.attemptNumber`). `R` is **REMEDIATED** at `targetSha` if and only if **ALL** hold:
       (a) `S.commitSha !== null` (`C_rem`), `git merge-base --is-ancestor C1 C_rem`, AND `git merge-base --is-ancestor C_rem targetSha`;
       (b) `S` itself is NOT rejected (`review_actions.decision = 'rework'`), NOT invalidated, NOT `Failed`, and NOT `Blocked`;
       (c) `U.staticCheckStatus === 'pass'` on `S`; AND
       (d) **Review-Gate Satisfaction:**
           - Under **`per_task`**: `U.currentState === 'Completed'` (explicit Human Review `approve` on `S` — a rework commit `C3` passing Static Check alone **NEVER** auto-approves `U` or unlocks downstream tasks!).
           - Under **`milestone_only`**: `U.currentState === 'Completed'` if `U.isMilestone || U.isEndOfFeature`; otherwise `U.currentState ∈ {'Human Review', 'Completed'}` with `staticCheckStatus === 'pass'`.
     - If ANY rejected attempt `R` of `U ≠ targetContext.taskId` on `activeRevision` fails (a)–(d), return **`valid = false` (`WT_UNRESOLVED_REJECTED_ANCESTRY`)**.
5. **Required Direct DAG Ancestry & Post-Remediation Re-Execution:**
   - For every direct DAG upstream `P ∈ depends_on(targetContext.task)` with `P.latestCommitSha !== null`, verify `git merge-base --is-ancestor P.latestCommitSha targetSha` (`WT_STALE_DEPENDENCY_LINEAGE`).
   - For any task `D` previously invalidated by `R` (`task.invalidated_by_upstream_rework`), `D`'s replacement output (`A_new`, `C4`) is valid ONLY if `A_new.id ∉ InvalidatedAttempts`, `git merge-base --is-ancestor C_rem A_new.beforeTaskRef`, `git merge-base --is-ancestor C_rem C4`, and `D` passed Static Check (and Human Review where required).
6. **Release Approval & Signing Gate (Zero Contaminated APKs):**
   - `factory release approve` and `factory release sign` require `isSourceLineageCurrentlyValid(artifactContext, ...)` === `true` AND `OutstandingUnresolvedContamination(activeRevision) === ∅` AND `Model A eligibleForCompletion === true` inside the locked canonical transaction (`REL_ARTIFACT_CONTAMINATED_BY_REWORK` on violation).

#### 8.2.3. Mandatory Source Lineage & Remediation Scenarios (`P4-V02-F01`)

| # | Scenario | Exact Deterministic Result |
|---|---|---|
| 1 | **`C1` rejected with no remediation yet** | `C1` is unresolved on `activeRevision`. All non-`T01` tasks (`T02..T05`) and builds fail closed (`WT_UNRESOLVED_REJECTED_ANCESTRY`). |
| 2 | **`T01` rework starts while `C1` remains in `HEAD` ancestry** | Permitted by **Rule 3 (Self-Remediation Exception)** because `target.taskId === T01` and `attemptKind === 'rework'`. Unrelated contaminated tasks remain blocked. |
| 3 | **`C3` repairs `T01` (Static Check PASS) but awaits Human Review** | `T01` enters `Human Review` (`remediationCommitSha = C3` recorded). Under **`per_task`**: `C3` does NOT auto-approve `T01`; `T02..T05` remain blocked (`STOPPED_AWAITING_HUMAN_REVIEW`). Under **`milestone_only`**: if `T01` is non-milestone, Rule 4(d) is satisfied and downstream/re-execution tasks may proceed; if `T01` is milestone, downstream remains blocked until human approval. |
| 4 | **`T01` rework (`C3`) human-approved under `per_task`** | `T01 -> Completed` (`S` approved). Remediation boundary `C3` is now fully satisfied; downstream tasks become eligible on `HEAD >= C3`. |
| 5 | **`T02` old `C2` output after `C3` is committed/approved** | **Permanently invalidated (Rule 2):** `A_T02_1` (`C2`) remains recorded in `InvalidatedAttempts`; appending `C3` NEVER revalidates `C2` or `T02`'s old `asset_ref` manifest/artifact. |
| 6 | **`T02` re-executes to `C4` after `C3` remediation** | Under `P4-DEC-003 Option C` (in-revision) or `Option A` (new immutable `rev-0002`), `T02` executes fresh attempt `A_T02_2` with `before_task_ref >= C3` and commits `C4` (`C0 -> C1 -> C2 -> C3 -> C4`). |
| 7 | **`C4` becomes eligible when all required gates pass** | `isSourceLineageCurrentlyValid(C4)` checks `C1 -> C3 -> C4` (remediation boundary `C3` satisfied), `A_T02_2 ∉ InvalidatedAttempts`, Static Check PASS, and required Human Review PASS → **`valid = true`** (no raw-ancestry false positive!). |
| 8 | **Old APK built at `C2`** | Bound to invalidated attempt / `git_commit_sha = C2` (does NOT contain `C3`) → **permanently `contaminated`**; blocked from `factory release approve` and `factory release sign` (`REL_ARTIFACT_CONTAMINATED_BY_REWORK`). |
| 9 | **New APK built from valid post-remediation `C4+` chain** | Bound to fresh `ci_build` attempt with `git_commit_sha >= C4`, all remediation boundaries satisfied, zero unresolved contamination → **passes provenance and release-gate checks**. |
| 10 | **`T01` rework (`attempt #2`) fails Static Check / compile** | `T01` rolls back uncommitted edits under supervised fenced lease (Section 8.5) to `before_task_ref` and retries (`compile_retry` within rework cycle) or blocks; `C1` remains **unresolved** so zero downstream tasks unlock. |
| 11 | **`T01` receives multiple successive rework attempts (`C1` rejected → `C3` rejected → `C5` approved)** | Both `A1 (C1)` and `A2 (C3)` remain permanently rejected in history; remediation boundary advances strictly to `A3 (C5)` (`C1 -> C3 -> C5`); only outputs re-executed after `C5` become valid. |
| 12 | **New immutable `spec_revision` (`rev-0002`) supersedes `rev-0001`** | `features.active_spec_revision_id` atomically switches to `rev-0002` (F03). All `rev-0001` non-terminal tasks are `Blocked` and `rev-0001` artifacts are `STALE_SUPERSEDED_REVISION`; `rev-0002` tasks start cleanly from the human-approved baseline without false positives from `rev-0001` rejections. |

### 8.3. Unreviewed Source Commit Exposure Contract (`P4-F02`, `P4-V02-F01`)
1. **Can `T02` start while `T01`'s `C1` is pending Human Review?** Under `per_task`: **NO** (`P4-DEC-004 Option A`). Under `milestone_only`: **YES** only if `T01` is non-milestone, passed Static Check, and is not under rework.
2. **Contamination Discovery on Rejection:** `Contaminated_Set(U) = DAG_Descendants(U) ∪ Git_Ancestry_Descendants(U)` discovered deterministically via `task_dependencies` + `findGitAncestryDescendants()` (`git merge-base --is-ancestor C_rejected candidateSha`), catching DAG-independent `T02` (`C2`) built on `C1`.
3. **Immutable History Preservation:** Rejected attempts (`C1`), contaminated attempts (`C2`), `review_actions`, `audit_events`, and `product_artifacts` are NEVER mutated or deleted; validity is derived deterministically from attempt-level lineage (Section 8.2.2).
4. **Read-Only Upstream Context:** `StatelessTaskPacketBuilder` injects bounded `upstreamContext` (only from currently valid, non-invalidated upstream attempts!) while keeping writable `allowedPaths === task.scope`.

### 8.4. Windows Transient Lock Hardening (`P3I-003`) & Option A Feature Merge
- `ChildProcessGitRunner` applies bounded retries (max 3 attempts, 200ms/500ms/1000ms) exclusively on transient Windows `EBUSY`/`EPERM`/`index.lock` errors for retry-safe Git commands, failing immediately on semantic Git conflicts.
- `FixedWorktreeManager.mergeFeatureBranchIntoBase()` runs under the 3-phase fenced merge protocol (Section 10.3), holding an exclusive `feature_branch` lease across locked Model A completion verification, `git merge --no-ff` (`--abort` on conflict), and post-merge audit persistence.

### 8.5. Fenced Git Subprocess Lifecycle & Recovery Isolation Contract (`P4-F03`, `P4-V02-F03`)

**Verified Source Gaps:**
1. `ChildProcessGitRunner.exec()` (`git-runner.ts:52-64`) uses `promisify(execFile)` with **no `AbortSignal`, no timeout, no child PID tracking, and no process-tree kill**.
2. `FixedWorktreeManager` (`manager.ts:292-294`) defaults `recoveryDiffsDir` to `resolve(worktreesRoot, ".recovery-diffs")` (outside `slot-1`/`slot-2`), **but never validates** that a caller-supplied `config.recoveryDiffsDir` does not fall inside `slotPath` or `repoRoot`; meanwhile `git clean -fd -e Library/ -e **/Library/` (`manager.ts:1389`) **does NOT exclude `.recovery-diffs/`**, so a misconfigured in-worktree path would be silently deleted!
3. `StatelessCodeSceneWorker` (`worker.ts:209-226, 284`) releases leases unconditionally at the end of `failAndResolveInDb()`, which would return an uncertain or half-cleaned slot to scheduling if rollback failed or a Git child lingered!

**Explicit Platform Limitation (`P4-V02-F03`):**
> **`AbortSignal` alone does NOT guarantee instantaneous OS-level subprocess termination.** A lease may expire *after* `git reset --hard` or `git clean -fd` has already started mutating files, and on Windows `git.exe` may spawn child helper processes that briefly survive a termination signal. Therefore, safety relies on **supervised process-tree termination + verified PID exit + conditional lease disposition keeping uncertain slots `recovery_blocked`** — never on assuming pre-checks stop an already-running OS process!

#### 8.5.1. Verified Recovery Evidence Contract (`.recovery-diffs/`)
1. **Structural Outside-Worktree Enforcement (Primary Guard):** `FixedWorktreeManager` constructor MUST canonicalize `recoveryDiffsDir` (`realpathSync.native`) and **fail closed (`WT_RECOVERY_DIR_INSIDE_WORKTREE`)** if `recoveryDiffsDir` equals or lies inside `slotPath` OR `repoRoot` (or vice versa). Default remains `<worktreesRoot>/.recovery-diffs`.
2. **Pre-Destruction Persistence Verification:** Before spawning `git reset --hard`, write `<baseName>.patch` and `<baseName>.json`, `fsync` both file descriptors, compute SHA-256 digests, and verify both files exist on disk. If preservation fails for ANY reason (disk full, permission error, Git diff failure), **abort rollback fail-closed** before mutating the worktree, mark task `Blocked`, and transition `L_slot` to `recovery_blocked`.
3. **Defense-in-Depth Clean Exclusion:** `git clean -fd -e Library/ -e **/Library/ -e .recovery-diffs/` strictly targets only the isolated secondary worktree (`slotPath`), never uses `-fdx`, and never deletes Unity `Library/` caches or outside-worktree evidence.

#### 8.5.2. Twelve-Step Supervised Fenced Rollback Lifecycle (`rollbackFailedTaskUnderFencedLease`)
Existing unleased `rollbackFailedTaskToBeforeRef()` (`manager.ts:1317-1421`) is preserved **unchanged** for offline manual operator rollback (`factory worktree rollback`). Automated compile-retry and recovery cleanup use `rollbackFailedTaskUnderFencedLease()`:

```text
Attempt #1 fails (Running -> Failed OR Static Check -> Failed)
  [Worker STILL holds active fenced L_slot + L_branch + active heartbeat]
  │
  1. Verify active fenced L_slot & L_branch (FOR SHARE + clock_timestamp())
  2. Verify isolated secondary worktree (never primary repo), HEAD == before_task_ref,
     and slot lockfile matches exact (leaseId, fencingToken, taskId, attemptId)
  3. Terminate worker children & verify ZERO active Unity.exe (#assertNoActiveUnity)
  4. Capture, fsync, and SHA-256 verify recovery evidence in external <worktreesRoot>/.recovery-diffs/
     [If steps 1..4 fail -> DO NOT touch Git; mark task Blocked; set L_slot/L_branch recovery_blocked]
  5. Spawn supervised `git reset --hard <before_task_ref>` via SupervisedGitProcessRunner
     (records childPid, bounded wall-clock timeout, subscribed to heartbeat AbortSignal)
  6. Maintain lease heartbeat throughout execution; on heartbeat failure/lease loss/timeout:
     request termination (`child.kill()` -> Windows `taskkill /PID <pid> /T /F`)
     and AWAIT verified PID exit (`isLocalPidAlive(childPid) === false`)
  7. Re-verify fenced L_slot & L_branch (`clock_timestamp()`) after `git reset` exits cleanly;
     if lease lost or exit uncertain -> ABORT before `git clean`; set recovery_blocked!
  8. Spawn supervised `git clean -fd -e Library/ -e **/Library/ -e .recovery-diffs/`
     under identical heartbeat, timeout, Windows process-tree kill, and exit verification
  9. Await verified `git clean` exit; remove slot lockfile ONLY after clean exit
 10. Post-op verification: re-verify fenced L_slot & L_branch (`clock_timestamp()`),
     verify `HEAD === before_task_ref`, `git status --porcelain -z` 100% clean,
     Unity `Library/` preserved, and `recoveryDiffs` intact; append `worktree.rollback_completed`
 11. Persist `Failed -> Ready` (`compile_retry`) via `resolveFailedTask()` ONLY if steps 1..10 ALL succeeded!
     (If any step failed or outcome uncertain -> persist `Failed -> Blocked` and DO NOT schedule retry)
 12. CONDITIONAL Lease Disposition (NO UNCONDITIONAL `finally` RELEASE!):
     - IF steps 1..10 verified 100% clean AND zero live Git/Unity PIDs -> stop heartbeat & release L_slot + L_branch.
     - OTHERWISE -> stop heartbeat and transition L_slot + L_branch to `recovery_blocked` (recording childPid, phase, reason)
       so NO competing task can claim the uncertain worktree until verified recovery or operator clearance!
```

#### 8.5.3. Complete 12-Case Supervised Git & Lease-Loss Failure Matrix (`P4-V02-F03`)

| # | Failure Case | Task State | Lease State (`L_slot`/`L_branch`) | Git Process State | Worktree State | Safe Recovery Action | Operator Boundary |
|---|---|---|---|---|---|---|---|
| 1 | **Lease expires before Git subprocess starts** | `Failed -> Blocked` | `recovery_blocked` (never released) | Not started | Unmodified dirty tree from failed attempt | `WorkflowRecoveryService` verifies PID & Unity dead, acquires fenced recovery lease, runs idempotent fenced rollback, leaves task `Blocked`. | Operator reviews `.recovery-diffs/` before new attempt/revision. |
| 2 | **Lease expires during `git reset --hard`** | `Failed -> Blocked` | `recovery_blocked` (NEVER released in `finally`) | Heartbeat triggers `kill` / `taskkill /T /F`; await verified PID exit | Potentially partially reset | Wait for confirmed PID exit; if exited cleanly, `WorkflowRecoveryService` runs idempotent rollback under new recovery lease; if unconfirmed, keep `recovery_blocked`. | Mandatory operator clearance (`factory lease clear`) if Git PID exit unconfirmed. |
| 3 | **Lease expires between `git reset` and `git clean`** | `Failed -> Blocked` | `recovery_blocked` | `git reset` exited; `git clean` NOT started (Step 7 gate) | Tracked files reset; untracked files still present | `WorkflowRecoveryService` verifies PID & Unity dead, completes idempotent rollback (`git reset` + `git clean`) under recovery lease, keeps task `Blocked`. | Standard recovery audit; operator clearance only if liveness fails. |
| 4 | **Lease expires during `git clean -fd`** | `Failed -> Blocked` | `recovery_blocked` | Heartbeat triggers `kill` / `taskkill /T /F`; await verified PID exit | Untracked files partially cleaned | Same as #2: block slot until Git PID exit confirmed, then idempotent recovery cleanup under recovery lease. | Operator clearance if PID exit unconfirmed. |
| 5 | **Git subprocess hangs (exceeds wall-clock timeout)** | `Failed -> Blocked` | `recovery_blocked` | Timeout escalates to `taskkill /T /F` + PID liveness check | Uncertain / possible `.git/index.lock` | Keep `recovery_blocked` until PID confirmed dead and lockfile/worktree inspected. | Operator resolves OS/AV/filesystem lock before `factory recover`. |
| 6 | **Windows child process cannot be terminated reliably** | `Failed -> Blocked` | `recovery_blocked` (`reason: unconfirmed_git_pid_exit`) | Unknown / alive | Uncertain | **Fail closed:** never release lease, never start new task, never run automated recovery while PID alive or probe unreliable. | **Mandatory manual operator termination** + `factory lease clear`. |
| 7 | **Worker crashes while Git is running** | Stuck `Failed`/`Running` | Expires → `recovery_blocked` (`sweepExpiredLeases`) | Orphaned child may briefly remain alive | Potentially partially mutated | `WorkflowRecoveryService` probes worker PID, Unity PIDs, AND Git processes targeting `slotPath` (fail closed if any alive!); once all dead, runs idempotent rollback & blocks task. | Operator clearance if remote host or unreliable probe. |
| 8 | **Scheduler restarts during cleanup** | `Failed` | Still `active` (owned by running worker) or `recovery_blocked` if expired | Running under worker or terminated | Protected by DB lease | Restarted scheduler sees active/blocked lease (`slots_busy`/`blocked_for_recovery`), never interferes with cleanup. | None (benign). |
| 9 | **Lease ownership changes unexpectedly (fencing mismatch)** | `Failed -> Blocked` | Old holder fenced out; lockfile mismatch detected | Aborted before start or terminated immediately | Protected from cross-owner write | Abort with `SCH_STALE_LEASE_FENCING` / `WT_OWNERSHIP_UNCERTAIN`; never release another holder's lease! | Operator investigates split-brain / clock skew. |
| 10 | **Git completes clean, but PostgreSQL result persistence fails** | Remains `Failed` (no `Ready` retry persisted) | Transitioned/expires to `recovery_blocked` (NOT released cleanly because DB state diverged) | Exited `0` | Clean at `before_task_ref` | `WorkflowRecoveryService` inspects clean `HEAD === before_task_ref`, blocks task (never auto-retries unknown failure), clears slot cleanly. | Operator inspects DB outage logs. |
| 11 | **Recovery diff preservation fails (Step 4)** | `Failed -> Blocked` | `recovery_blocked` | Never started | Untouched dirty worktree preserving unsaved failure edits | **Fail closed before destructive Git:** no `git reset`/`git clean` executed; dirty files preserved on disk. | Operator fixes disk/permissions and inspects worktree before manual `factory worktree rollback`. |
| 12 | **Recovery completes cleanly after process restart** | `Blocked` (terminal on this revision) | Recovery lease released cleanly after verified clean `HEAD === before_task_ref` | Exited `0` | Verified clean, `Library/` & `.recovery-diffs/` intact | Slot returns to normal scheduling for other features/revisions; duplicate recovery call is a safe idempotent no-op. | None. |

---

## 9. Human Review, Cascading Invalidation Authorization & Stale Task Recovery (`P4-D04`, `P4-F05`, `P4-V02-F04`)

### 9.1. Four Distinct Re-Execution Cases (Preserved)
1. **Same-Attempt Crash Reconciliation:** Reconcile verified Git `HEAD` trailer (`reconcileCommittedTaskSha`) or block abandoned attempt; never re-invoke an LLM on the same `attempt_id`.
2. **Automatic Compile Retry (`Failed -> Ready`, `attempt_kind = 'compile_retry'`):** Bounded 1–2 retries on compile/static-check `FAIL`, strictly after supervised fenced worktree rollback (Section 8.5).
3. **Human Review Reject / Rework (`Human Review -> Ready`, `attempt_kind = 'rework'`):** Mandatory non-empty `human_feedback`, fresh stateless session carrying only latest feedback, new budget cycle, forward-rework commit on `feat/<feature-id>` (per `P4-DEC-002`).
4. **Reworking an Already-`Completed` Task:** Strictly forbidden in place (`ALLOWED_TASK_TRANSITIONS.Completed = []`); requires a **new immutable `spec_revision`**.

### 9.2. Exact Idempotent Human Review Replay
`approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview` adopt exact-replay semantics matching `SpecRevisionGovernanceService.approveSpecRevision()` (`spec-governance.ts:1136-1216`): identical `(projectId, featureRecordId, specRevisionId, taskId, attemptId, decision, actor, humanFeedback, authorizedImpactFingerprint, cascadeScope)` on an active revision returns `{ idempotentReplay: true }`; any conflicting payload (including changed cascade scope or fingerprint) on the same `idempotency_key` fails closed with `WF_REVIEW_CONFLICTING_DECISION`.

### 9.3. Cascading Invalidation Authorization Contract (`P4-V02-F04`)

**Verified Source Constraints:**
- `review_actions` (`migrations/0001:247-283`) is strictly immutable (`trg_review_actions_immutable`), enforces `chk_review_actions_human_actor`, allows `decision IN ('approve', 'rework', 'block')`, and `recordReviewAction()` (`tasks.ts:497-570`) enforces `assertHumanActor`.
- `task_attempts` (`migrations/0001:218,227-236`) requires every `attempt_kind = 'rework'` row to reference a `UNIQUE` `source_review_action_id` in `review_actions`.
- **Proven System-Invalidation Precedent (`spec-governance.ts:1330-1386`):** When `approveSpecRevision` supersedes an active revision, it transitions prior-revision `Ready`/`Failed`/`Human Review` tasks to `Blocked` (`UPDATE tasks/task_runs/task_attempts`) and appends `audit_events (event_type = 'task.invalidated_by_spec_revision')` — **without fabricating fake `review_actions` rows on those tasks**.
- `audit_events` (`migrations/0001:292-313`) is append-only and allows deterministic system actors (constraint `chk_audit_events_actor_nonempty` only requires non-empty `actor`).

**v0.2 Contradiction Removed (`P4-V02-F04`):**
v0.2 loosely suggested appending a human-attributed `block` row in `review_actions` for contaminated tasks `T02`/`T03` when the human only requested `"Reject T01 for rework"`. **v0.2.1 strictly forbids synthesizing any `review_actions` row on a task that the human did not explicitly authorize.**

#### Two-Stage Fingerprinted Cascade Authorization Protocol (Applies Whenever `Contaminated_Set(U)` Contains Any Non-`Created` Task or Contaminated Artifact)

1. **Stage 1 — Dry-Run Impact Discovery (Zero Mutation):**
   - If the human invokes `factory review --task T01 --decision rework --note "..."` WITHOUT an explicit cascade confirmation matching the current affected set, and `Contaminated_Set(T01)` contains any task in `Human Review`, `Failed`, `Ready` (with prior commits), or any contaminated `product_artifacts`:
   - **Fail Closed (`WF_CASCADE_CONFIRMATION_REQUIRED`)** and return a deterministic impact preview:
     - `activeSpecRevisionId`, `specRevision`, `snapshotHash`
     - `sourceTask`: `{ taskId, taskKey, attemptId, commitSha }`
     - `affectedTasks`: sorted array `[{ taskId, taskKey, attemptId, currentState, commitSha, contaminationReason: 'dag_descendant' | 'git_ancestry_descendant' | 'both', contaminatedArtifactIds }]`
     - `impactFingerprint`: lowercase 64-hex SHA-256 of canonical JSON `{ activeSpecRevisionId, sourceTaskId, sourceAttemptId, cascadePolicy, affectedTasks }`.
2. **Stage 2 — Explicit Human Confirmation & Transactional Revalidation:**
   - The human inspects the exact impact summary and explicitly re-submits with `--confirm-cascade-fingerprint <impactFingerprint>` (and under `P4-DEC-003 Option C`, explicit `--cascade-rework-tasks <taskKey1,taskKey2,...>` naming every `Human Review` task to rework).
   - Inside ONE locked PostgreSQL transaction (`T2..T7`), `WorkflowEngine.rejectTaskForRework()` recomputes `Contaminated_Set(T01)` and `impactFingerprint` on locked rows:
     - If the recomputed fingerprint differs (state changed, new commit arrived, or revision superseded), **FAIL CLOSED (`WF_CASCADE_FINGERPRINT_MISMATCH`)** — zero mutation!
     - **How This Applies to Each `P4-DEC-003` Option (Strict Governance Separation):**
       - **Under `P4-DEC-003 Option A` (Terminal `Blocked` + New Immutable Spec Revision — Recommended Primary Baseline):**
         - **Human Decision (`review_actions`):** Persists **EXACTLY ONE** human `review_actions` row — strictly for `T01` (`decision = 'rework'`, `actor = human`). **ZERO `review_actions` rows are fabricated for `T02`/`T03`!**
         - **Deterministic System Invalidation (`audit_events`):** Following the proven `spec-governance.ts:1340-1385` pattern, deterministically transitions contaminated `Human Review`/`Failed` tasks to terminal `Blocked` (`tasks -> 'Blocked'`, `task_runs -> 'blocked'`, `task_attempts -> 'Blocked'`) and appends `audit_events` (`event_type = 'task.invalidated_by_upstream_rework'`, `actor = 'control_plane:rework_invalidation'`, `review_action_id = T01_review.id`, `payload = { authorized_by_human: human, authorized_impact_fingerprint, contaminated_attempt_id, contaminated_commit_sha, contaminated_artifact_ids }`).
       - **Under `P4-DEC-003 Option C` (Explicit Human `--cascade-rework` via Existing Lawful `Human Review -> Ready`):**
         - Because PostgreSQL (`migrations/0001:227-236`) strictly requires a unique `source_review_action_id` per `rework` attempt, Option C requires explicit human confirmation naming every affected `Human Review` task (`--cascade-rework-tasks T02,T03 --confirm-cascade-fingerprint <sha>`). Atomically persists `T01`'s `review_actions` (`decision = 'rework'`) PLUS one explicitly human-authorized `review_actions` (`decision = 'rework'`, `human_feedback = "Cascaded rework authorized by <human> due to upstream T01 rework: <note>"`) per named `Human Review` task, plus `task.invalidated_by_upstream_rework` audit events linking them.
       - **Under `P4-DEC-003 Option B` (New `Blocked -> Ready` Transition — Requires Architecture Change Request + `migrations/0009`):**
         - Applies the identical Stage 1/2 impact-fingerprint confirmation and deterministic system invalidation (zero fabricated `review_actions`), plus requires an ADR amendment and separate human-authorized requeue CLI confirmation.

#### 9.3.1. Ten Mandatory Cascading Authorization Scenarios (`P4-V02-F04`)

| # | Scenario | Exact Fail-Closed / Lawful Behavior |
|---|---|---|
| 1 | **Human rejects `T01` with NO cascade authorization (when `T02`/`T03` contaminated)** | Fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) with zero DB mutation and full impact summary + `impactFingerprint`. |
| 2 | **`T02`/`T03` are contaminated and awaiting `Human Review`** | Both appear in `affectedTasks` with exact `attemptId`, `commitSha`, `contaminationReason`, and `contaminatedArtifactIds`; neither can be silently decided. |
| 3 | **System presents exact impact set** | Deterministic canonical JSON + SHA-256 `impactFingerprint` bound to `activeSpecRevisionId`, `T01`, and exact affected attempts/artifacts. |
| 4 | **Human approves or rejects cascade authorization** | If rejected (not confirmed): zero mutation; `T01`, `T02`, `T03` remain unchanged. If confirmed with matching fingerprint: executes atomically per approved `P4-DEC-003` option. |
| 5 | **Impact set changes before transaction commit (e.g., `T04` commits or `T02` approved concurrently)** | Locked transactional recomputation produces different `impactFingerprint` → fails closed (`WF_CASCADE_FINGERPRINT_MISMATCH`), zero mutation; human must inspect refreshed impact set. |
| 6 | **Human retries exact same authorized request (`same idempotencyKey + same fingerprint + same scope`)** | Returns `{ idempotentReplay: true }` with original records and zero duplicate writes. |
| 7 | **Human changes requested cascade scope or fingerprint while reusing `idempotencyKey`** | Fails closed (`WF_REVIEW_CONFLICTING_DECISION`); never mutates or silently overwrites immutable review history. |
| 8 | **A contaminated task is already `Completed`** | Fails closed (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`) even if cascade confirmation is supplied (`Completed: []` is strictly immutable). |
| 9 | **A contaminated task is still `Running` or `Static Check` (or holds a lease)** | Fails closed (`WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`); never mutates beneath an active worker/Unity slot. |
| 10 | **A different immutable `spec_revision` becomes active before commit** | `T2 features(S) -> T3 spec_revisions(S)` check fails closed (`WF_SPEC_REVISION_SUPERSEDED`) per F03; zero mutation. |

### 9.4. Legal Handling Matrix Across All 8 Task States (`P4-F05`, `P4-V02-F04`)

| Existing State of `D ∈ Contaminated_Set(U)` | Allowed While Rejecting `U`? | Required Lawful Handling | Legal Recovery Path |
|---|---|---|---|
| **`Created`** | Yes | Remains `Created`. No cascade review action needed. | Automatically gated until `U` completes remediation & required gates. |
| **`Ready`** *(0 commits on `C_U`)* | Yes | Remains `Ready` (unclaimable while `U` is unresolved). Updates `before_task_ref` when later prepared on remediated `HEAD`. | Automatically claimable once `U`'s remediation boundary satisfies Section 8.2.2. |
| **`Running`** / **`Static Check`** | **NO — Fail Closed** | Reject `U`'s rework (`WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`). | Wait for `D` to settle or recover crashed `D`, then re-submit. |
| **`Human Review`** | Yes *(requires Stage 2 fingerprinted human confirmation)* | **Option A:** Deterministic system invalidation `Human Review -> Blocked` (`audit_events` only; **ZERO** fabricated `review_actions`).<br>**Option C:** Explicit human `--cascade-rework-tasks` confirmation creating one human-authorized `review_actions (decision = 'rework')` + fresh `rework` attempt (`Human Review -> Ready`) per named task. | **Option A:** Create & human-approve a **new immutable `spec_revision`**.<br>**Option C:** `D` stays gated in `Ready` until `U` remediates (`C3`), then re-executes fresh (`C4`). |
| **`Completed`** | **NO — Fail Closed** | Reject `U`'s rework (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`). Never revoke `Completed`. | Create & human-approve a **new immutable `spec_revision`**. |
| **`Failed`** | Yes *(requires Stage 2 fingerprinted confirmation)* | Deterministic system invalidation `Failed -> Blocked` (`audit_events` only; prevents stale `compile_retry` on rejected `C_U`). | Same as `Blocked`: create & human-approve a **new immutable `spec_revision`**. |
| **`Blocked`** | Yes (already terminal) | Remains terminal `Blocked`. Append `task.invalidated_by_upstream_rework` audit link if prior contaminated artifacts exist. | Terminal on this revision (`Blocked: []`); requires **new immutable `spec_revision`**. |

### 9.5. Evaluation of `P4-DEC-003` Recovery Options (Updated for `P4-V02-F04`)

| Criterion | Option A — Terminal `Blocked` + New Immutable Spec Revision | Option B — New `Blocked -> Ready` Requeue Transition | Option C — Explicit Human `--cascade-rework` via Lawful `Human Review -> Ready` |
|---|---|---|---|
| **Legal under current `ALLOWED_TASK_TRANSITIONS`?** | **Yes** (`Blocked: []`, `Completed: []` strictly preserved) | **No** (requires Architecture Change Request amending Approved Architecture v1.0 §7) | **Yes** (`Human Review -> Ready` already legal; `Blocked: []` & `Completed: []` preserved) |
| **Schema migration required?** | **Zero** (`migrations/0001`–`0008` untouched) | **Yes** (additive `migrations/0009` + new `attempt_kind`) | **Zero** (uses existing `review_actions` + `source_review_action_id UNIQUE`) |
| **Human authorization integrity (`P4-V02-F04`)** | **Cleanest separation:** 1 human `review_actions` strictly on `T01` + fingerprinted human confirmation + deterministic system invalidation in `audit_events` (ZERO fabricated `review_actions` on `T02`/`T03`). | Same system invalidation + new requeue authorization gate. | Explicit human confirmation naming every affected `Human Review` task (`--cascade-rework-tasks`) + `impactFingerprint`, recording explicit human `rework` authorization per named task. |
| **Operational friction under `milestone_only`** | Higher if mid-graph rejections occur often (new immutable spec revision required). | Low, but weakens `Blocked` terminal semantics. | Low for `Human Review` cascades while strictly preserving `Blocked: []` and `Completed: []`. |
| **Recommendation (`P4-DEC-003`)** | **Recommended Primary Baseline** *(pending explicit Human System Owner decision)* | Not recommended (unnecessary ADR amendment) | **Viable Zero-Migration In-Revision Alternative** *(pending explicit Human System Owner decision)* |

---

## 10. Concurrency, Verified 9-Tier Lock Ordering & External I/O TOCTOU (`P4-D05`, `P4-F04`, `P4-V02-F02`)

### 10.1. Read Snapshot vs. Mutation Authorization vs. 3-Phase External I/O
1. **Consistent Read Snapshot (F05 Read Skew):** `PostgresDatabase.withReadOnlySnapshotTransaction<T>(fn)` executes `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`. `WorkflowEngine.checkFeatureCompletionEligibility()` uses this by default when `executor` is omitted so all 4 `SELECT` queries observe one atomic MVCC snapshot with zero writes and zero write locks.
2. **Mutation Authorization (F05 Mutation TOCTOU):** A prior read-only `eligibleForCompletion = true` NEVER authorizes a subsequent mutation; every mutating transaction locks in strict canonical ascending order (Section 10.2) and revalidates exact preconditions on locked rows.
3. **3-Phase External-I/O Protocol:** Long-running Git, filesystem, Unity, or signing commands NEVER hold a PostgreSQL transaction open:
   - **Phase A (Short Pre-Op Tx):** Lock in canonical order, validate preconditions, acquire/verify fenced leases, commit short tx.
   - **Phase B (Supervised External I/O):** Execute Git / Unity / signing outside DB tx under active fenced leases + heartbeat + PID supervision.
   - **Phase C (Short Post-Op Tx):** Lock in canonical order, re-verify active revision, preconditions, lineage, and fenced leases (`clock_timestamp()`), persist result + audit atomically, or roll back DB + clean up unpromoted external files on conflict.

### 10.2. Unified 9-Tier Canonical PostgreSQL Lock Order (`P4-F04`, `P4-V02-F02`)

Every multi-table transaction in `@game-factory/core` MUST acquire all row/advisory locks — including locks triggered implicitly by foreign keys and `BEFORE INSERT` triggers — in strictly ascending tier order (and `ORDER BY id ASC` within any multi-row table lock):

```text
Tier 1: pg_advisory_xact_lock(globalConcurrencyAdvisoryLockKey)      [lease admission only]
Tier 2: features               (FOR UPDATE on spec governance; FOR SHARE on workflow/claim/merge/sign)
Tier 3: spec_revisions         (FOR UPDATE on spec governance; FOR SHARE on workflow/claim/build/sign)
Tier 4: spec_approvals         (ORDER BY id ASC; FOR SHARE / INSERT — strictly BEFORE T5..T7!)
Tier 5: tasks                  (ORDER BY id ASC; FOR UPDATE on mutation; FOR SHARE on dep/completion check)
Tier 6: task_runs -> task_attempts (ORDER BY id ASC; FOR UPDATE / FOR SHARE — strictly BEFORE T7!)
Tier 7: pg_advisory_xact_lock(project, resource_type, slot_id/key)   [lease creation only]
        -> resource_leases     (ORDER BY id ASC; FOR UPDATE / FOR SHARE / INSERT)
Tier 8: build_records -> product_artifacts -> release_approvals -> signing_events -> publish_approvals
        (Caller MUST already hold T2..T5 FOR SHARE before INSERT so migrations/0006..0008
         BEFORE INSERT triggers' FOR SHARE checks on spec_revisions/product_artifacts/release_approvals
         are strictly re-entrant and never invert lock order!)
Tier 9: audit_events           (append-only INSERT; FK FOR KEY SHARE targets already-locked T2..T6 rows)
```

**Source-Verified Correction to `approveSpecRevision` (`P4-V02-F02` — Option A In-Transaction Reordering):**
Source inspection of `SpecRevisionGovernanceService.approveSpecRevision()` (`spec-governance.ts:1007-1483`) and `recordSpecApproval()` (`spec-revisions.ts:1058-1298`) confirmed **two** real lock-order inversions in the current code:
1. `spec-governance.ts:1389` inserts into `spec_approvals` (**T4**) **after** locking `tasks` (**T5**, L1265) and `resource_leases` (**T7**, L1286).
2. `spec-governance.ts:1348-1363` updates `task_runs` and `task_attempts` (**T6**) **after** locking `resource_leases FOR SHARE` (**T7**, L1286).
3. Inspection of `migrations/0001:91-122` and `0004:11-29` confirms `spec_approvals` has NO `BEFORE INSERT` trigger (only `BEFORE UPDATE OR DELETE` immutability), and its FKs reference `projects`, `features` (already held `FOR UPDATE` at T2), and `spec_revisions` (already held `FOR UPDATE` at T3).

**Corrected `approveSpecRevision` Sequence (100% Strictly Ascending `T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9`, Zero Schema Migration):**
1. **Pre-Tx:** Perform optional read-only `diskArtifacts` verification outside the DB transaction (re-check hash against locked DB row inside tx).
2. **T2:** Lock `features` `FOR UPDATE`.
3. **T3:** Lock target `spec_revisions` `FOR UPDATE`; verify persisted 4-artifact integrity and exact `snapshot_hash`.
4. **T4:** Lock `spec_approvals` (`WHERE spec_revision_id = $1 OR idempotency_key = $2 ORDER BY id ASC FOR SHARE`) for exact idempotent replay / rejection check; if new approval, execute `recordSpecApproval(..., manageFeatureState: false)` (`INSERT INTO spec_approvals`) **right here at T4**! *(Uncommitted inside the single PostgreSQL transaction: if Step 5 or Step 7 throws `WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH`, PostgreSQL atomically rolls back this `INSERT` — zero approved-but-unactivated state can ever commit or become visible!)*
5. **T5:** Lock prior-revision `tasks` (`WHERE feature_record_id = $1 AND spec_revision_id <> $2 ORDER BY id ASC FOR UPDATE`); fail fast if any prior task is `Running`/`Static Check` (rolling back T4 INSERT atomically).
6. **T6:** Lock matching prior `task_runs` (`ORDER BY id ASC FOR UPDATE`) and `task_attempts` (`ORDER BY id ASC FOR UPDATE`) **before** touching `T7`.
7. **T7:** Lock holding `resource_leases` (`WHERE project_id = $1 AND status IN ('active', 'recovery_blocked') AND task_id = ANY($2::uuid[]) ORDER BY id ASC FOR SHARE`); if any exist, throw `WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH` (rolling back entire tx atomically).
8. **Apply Updates to Already-Locked Rows:** `UPDATE tasks` (T5 already held `U`), `UPDATE task_runs` & `task_attempts` (T6 already held `U`), `UPDATE features SET active_spec_revision_id = $1, status = 'spec_approved'` (T2 already held `U`).
9. **T9:** Append `task.invalidated_by_spec_revision` and `spec_revision.governance_approved` to `audit_events`.

**Implicit `review_actions` Lock Note:** `review_actions` is strictly append-only (`INSERT` only; never updated/deleted) and its FKs (`projects`, `features`, `spec_revisions`, `tasks`, `task_attempts`) acquire `FOR KEY SHARE` strictly on rows already locked at `T2..T6`. In `rejectTaskForRework()`, locking `T2 -> T3 -> T4 -> T5 -> T6 -> T7` **before** inserting `review_actions` and brand-new `task_attempts` rows guarantees zero existing-row locks are acquired out of order (brand-new `INSERT` rows have no prior conflicting waiters; all FK parent rows are already held at `T2..T6`).

### 10.3. Complete Re-Audited 13-Operation Lock-Order & Trigger Audit Matrix (`P4-F04`, `P4-V02-F02`)

| Operation | Actual Current Lock Order (Source Verified) | Corrected v0.2.1 Lock Order (Strictly Verified 9-Tier Compliant) | Implicit FK / Trigger Locks | External I/O & TOCTOU Safeguard |
|---|---|---|---|---|
| **`markTaskReady`** (`engine.ts:417-522`) | `T2(S) -> T3(S) -> T4(S) -> T5[target](U) -> T6(I)` *(missing upstream locks)* | `T2(S) -> T3(S) -> T4(S) -> T5[target+upstreams ORDER BY id](U/S) -> T6(I) -> T9(I)` | FKs on already-locked `T2/T3/T5` | None; `uq_task_attempts_one_active_per_task` |
| **`scheduleNextTask`** (`scheduler.ts:557-687`) | `T1 -> T2(S) -> T3(S) -> T4(S) -> T5[cand](S) -> T7(I)` | `T1 -> T2(S) -> T3(S) -> T4(S) -> T5[all rev tasks ORDER BY id](S) -> T6[attempts](S) -> T7[slot+branch ORDER BY key](I) -> T9(I)` | FKs on already-locked `T5/T6` | Pre-claim read-only `porcelain` + pre-switch `porcelain` recheck under continuous `L_branch` (`P4-V02-F05`) |
| **`startClaimedTask`** (`scheduler.ts:785-806`) | **INVERTED:** `T7(S)` **BEFORE** `T2..T5` | **HARMONIZED:** `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6(U) -> T7[slot+branch ORDER BY id](S + clock_timestamp()) -> T9(I)` | None beyond T2..T7 | None; fresh post-lock `clock_timestamp()` recheck |
| **`approveSpecRevision`** (`spec-governance.ts:1007-1483`) | **INVERTED (2x):** `T2(U) -> T3(U) -> T5(U) -> T7(S) -> T6(U!) -> T4(I!) -> T9(I)` | **REORDERED (Option A):** `T2(U) -> T3(U) -> T4(S + I) -> T5[prior ORDER BY id](U) -> T6[prior runs/attempts ORDER BY id](U) -> T7[prior leases ORDER BY id](S) -> [apply updates on held T2/T5/T6] -> T9(I)` | `spec_approvals` FKs on held `T2/T3`; zero `BEFORE INSERT` triggers | Optional `diskArtifacts` moved pre-tx; full atomic rollback on `WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH` |
| **`approveTaskInHumanReview`** (`engine.ts:1296-1413`) | `T2(S) -> T3(S) -> T4(S) -> T5(U) -> review_actions(I) -> T6(U)` | `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6[runs/attempts](U) -> review_actions(I) -> T9(I)` + exact replay | `review_actions` FKs on already-locked `T2/T3/T5/T6` | None; `uq_review_actions_one_approve_per_attempt` |
| **`rejectTaskForRework`** (`engine.ts:1422-1510`) | `T2(S) -> T3(S) -> T4(S) -> T5[target](U) -> review_actions(I) -> T6(I)` | `T2(S) -> T3(S) -> T4(S) -> T5[all rev tasks ORDER BY id](U) -> T6[existing runs/attempts ORDER BY id](U) -> T7[descendant leases ORDER BY id](S) -> [verify impactFingerprint] -> review_actions(I) + new T6 rework attempt(I) -> T9(I)` | FKs strictly on held `T2/T3/T5/T6` + newly inserted `review_actions` | Pre-tx `git merge-base` discovery + locked `impactFingerprint` revalidation (`P4-V02-F04`) |
| **`completeStaticCheckPass`** (`engine.ts:744-854`) | **MISSING `T2..T4`:** `T5(U) -> T2(unlocked) -> T6(U)` | `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6(U) -> T7[slot+branch](S + clock_timestamp()) -> T9(I: audit + outputManifest + remediation)` | FKs on held `T2..T6` | Post-commit trailer verified before tx; T2..T4 & T7 rechecked inside tx |
| **`recordVerifiedBuildAndArtifact`** (`artifacts-release.ts:512-980`) | **INVERTED:** `T7(S)` **BEFORE** `T3..T6` | **HARMONIZED:** `T2(S) -> T3(S) -> T4(S) -> T5(S) -> T6(S) -> T7[slot+branch](S + clock_timestamp()) -> T8[build_records + product_artifacts](I) -> pre-commit clock_timestamp() -> T9(I)` | `product_artifacts` FKs on held `T2/T3/T5/T6` | Pre/post-build provenance + SHA-256 + `isSourceLineageCurrentlyValid` |
| **`rollbackFailedTaskUnderFencedLease`** (`manager.ts`, new `P4-T04`) | Unleased `rollbackFailedTaskToBeforeRef` only | **3-Phase Supervised:** Phase A `T7(S + clock_timestamp())` → Phase B supervised Git + external `.recovery-diffs/` → Phase C `resolveFailedTask` (`T2..T7`) → conditional `T7` release OR `recovery_blocked` | None out-of-order | Supervised PID kill + verified exit + no unconditional `finally` release (`P4-V02-F03`) |
| **`reconcileCommittedTaskSha`** (`manager.ts:1145-1306`) | Unlocked checks → `UPDATE tasks/runs/attempts` without `FOR UPDATE` | **3-Phase:** Phase A fenced recovery `T7` → Phase B `git rev-parse/log` trailer verify → Phase C `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6(U) -> T7(S) -> T9(I)` | FKs on held `T2..T6` | Trailer CAS (`commit_sha IS NULL`, `state = 'Static Check'`) |
| **`recoverBlockedLeaseWithVerifier` / `clearBlockedLeaseByOperator`** (`leases.ts:661-782`) | Single-table `T7(U) -> T9(I)` | Preserved single-table `T7(U WHERE status='recovery_blocked' AND fencing_token=$2) -> T9(I)` | None (`T2..T6` untouched) | Local PID + Unity + Git child liveness probe; fail closed on unreliable probe |
| **`mergeFeatureBranchIntoBase`** (`manager.ts:1430-1543`) | Unlocked eligibility + leases → `git merge` | **3-Phase:** Phase A acquire `T7 feature_branch` + locked `T2..T5` Model A & lineage check → Phase B clean check + supervised `git merge --no-ff` (`--abort` on conflict) → Phase C locked `T2..T7` recheck + `T9(I)` → release `T7` | None out-of-order | Continuous `feature_branch` lease blocks concurrent claims & spec switches during merge |
| **`handleReleaseSignCommand`** (`commands.ts:2317-2800`) & **`handleReleaseApproveCommand`** | Unlocked eligibility → external signing → `INSERT` (triggers lock `T8` then `T3`!) | **3-Phase:** Phase A locked `T2..T5` + `T8` check (Model A + non-contaminated lineage + SHA-256) → Phase B `O_CREAT \| O_EXCL` signing → Phase C locked **`T2(S) -> T3(S) -> T4(S) -> T5(S) -> T8[product_artifacts(S) -> release_approvals(S)]`** BEFORE `INSERT signing_events`/`release_approvals` → `T9(I)` | **Trigger Safety (`migrations/0006`–`0008`):** `trg_release_approvals_validate_integrity`, `trg_signing_events_validate_integrity`, `trg_publish_approvals_validate_integrity` lock `T8` & `T3 FOR SHARE` — strictly re-entrant because Phase C already holds `T2..T5` & `T8 FOR SHARE`! | On Phase C conflict: rollback DB + unlink temp file via `unlinkRegularFileIfIdentityMatches` |

### 10.4. Deadlock Mitigation, Exceptions & Residual Risks
- **Zero Unresolved Internal Lock-Order Exceptions:** With `approveSpecRevision` reordered (Option A), `startClaimedTask` & `recordVerifiedBuildAndArtifact` harmonized, and Phase C release/signing transactions pre-locking `T2..T5` ahead of `migrations/0006`–`0008` trigger checks, **zero** known internal lock-order exceptions remain across all 13 audited Control Plane transactions.
- **Qualified Concurrency Claim:** Eliminating all known internal inversions removes known AB/BA deadlock cycles among audited `@game-factory/core` transactions, **without claiming mathematical deadlock impossibility across arbitrary external SQL clients or future regressions**.
- **Runtime Safeguards:** Bounded `SET LOCAL lock_timeout = '5000ms'` on Control Plane mutations; bounded retry (max 2 retries with deterministic jitter) on SQLSTATE `40P01`/`55P03` **strictly for pure DB-only transactions** (NEVER retrying after external Git/FS/LLM/signing side effects); permanent concurrency regression tests (`P4-T15` scenarios #9, #10, #22–#25).

---

## 11. Recovery, Idempotency & Auditability (`P4-D07`, `P4-F03`, `P4-F05`, `P4-V02-F03`, `P4-V02-F05`)

| # | Failure Scenario | Idempotency Key | Persistent State After Failure | Recovery Entry Point | Safe Retry / Recovery Behavior | Operator Boundary |
|---|---|---|---|---|---|---|
| 1 | **Worker crashes mid-execution** | `sched:<rev>:<key>:attempt:N` | Task `Running`/`Static Check`; leases expire → `recovery_blocked` | `sweepExpiredLeases()` → `WorkflowRecoveryService.reconcileOrphanedSlot()` | Verify worker PID, Unity PIDs, AND Git PIDs dead → acquire recovery lease → reconcile `HEAD` trailer if committed else idempotent fenced rollback + `Blocked` (never auto-retry unknown crash). | `factory lease clear` if liveness unverifiable. |
| 2 | **Scheduler / runner restarts mid-feature** | `sched:<rev>:<key>:run:1`, `attempt:1` | DB states intact; live Git porcelain durable | Re-run `factory run feature` | Re-discovers sticky affinity via live `git worktree list --porcelain` and resumes idempotently. | None. |
| 3 | **Lost provider response after write** | `worker:<attemptId>:<handler>` | `uncertainWriteState = true`; worktree possibly dirty | `failAndResolveInDb` → supervised fenced rollback (external `.recovery-diffs/`) → `Blocked` | Never auto-retry uncertain writes (`ADR-09`); preserve external diff before reset. | Human inspects `.recovery-diffs/`. |
| 4 | **Unity batchmode timeout** | Attempt `idempotency_key` | `terminationKind = 'timed_out'`, `static_check_status = 'blocked'` | Verify Unity dead → supervised fenced rollback → `Blocked` | If Unity alive, keep `recovery_blocked`; timeouts never auto-retried as compile errors. | Operator resolves hung Unity. |
| 5 | **Lease expires during active Git subprocess (`P4-V02-F03`)** | `(projectId, resourceType, slotId, fencingToken)` | Task `Failed -> Blocked`; `L_slot`/`L_branch` → `recovery_blocked` (never released in `finally`) | Heartbeat triggers Windows `taskkill /T /F` + PID exit wait → `WorkflowRecoveryService` | Keep slot `recovery_blocked` until Git PID exit verified; once dead, run idempotent fenced rollback under recovery lease; duplicate recovery never deletes unrelated files. | Mandatory operator clearance if Git PID cannot be confirmed dead. |
| 6 | **Crash during feature-branch handoff (`P4-V02-F05`)** | Handoff `L_branch` + `L_slot` fencing tokens | `L_branch` & active slot lease → `recovery_blocked` | `WorkflowRecoveryService.reconcileInterruptedHandoff()` | Verify PID, Git PID, Unity dead → inspect `git worktree list --porcelain` & `git status` → accept clean detached/switched state & clear leases; block slot if dirty. | Operator inspection if dirty/locked. |
| 7 | **Compile error / partial task output** | `retry:<failedAttemptId>:<nextNum>` | Failed attempt + bounded `error_slice` | `rollbackFailedTaskUnderFencedLease()` → `Failed -> Ready` (`compile_retry`) | Rollback under active fenced leases; external `.recovery-diffs/` verified; `Library/` preserved; conditional lease release ONLY after clean verify. | Human intervenes if retries/budget exhausted (`Blocked`). |
| 8 | **Git commit OK, DB SHA persist failed** | Git trailers (`Task-Id`, `Attempt-Id`, `Spec-Revision`) | Git `HEAD` has `C`; DB `commit_sha = NULL`, `Static Check` | `WorkflowRecoveryService` → `reconcileCommittedTaskSha()` + `completeStaticCheckPass()` | Reconciles DB SHA idempotently in 9-tier lock order with zero duplicate Git commits. | `factory recover --reconcile-committed`. |
| 9 | **Repeated Human Review / Cascade submission (`P4-V02-F04`)** | `review_actions.idempotency_key` + `impactFingerprint` | Immutable `review_actions` + `audit_events` | `WorkflowEngine` exact-replay guard | Identical payload + fingerprint + scope → `idempotentReplay: true`; mismatch → `WF_REVIEW_CONFLICTING_DECISION` / `WF_CASCADE_FINGERPRINT_MISMATCH`. | Operator resolves conflicting intent. |
| 10 | **Repeated `ci_build` request** | `(task_id, attempt_id)` + content-addressed `sha256` | Immutable `product_artifacts` | `createCiBuildDispatchPort()` + `recordVerifiedBuildAndArtifact()` | Rejects re-promotion after attempt leaves `Running`; deduplicates by `sha256`. | New build requires rework or new spec revision. |

---

## 12. Computed Feature Completion (`P4-D06`)

Strictly preserves Approved ADR P3H-001 v1.1 (Model A + F03 Option 1):
- Zero `feature_finalizations` table, zero `completed_at` column, zero `factory feature finalize`, zero write paths for `features.status = 'completed'`.
- `WorkflowEngine.checkFeatureCompletionEligibility()` executes inside `REPEATABLE READ READ ONLY` by default for reads (F05), and inside locked canonical transactions (`T2..T5`) for mutating callers (`mergeFeatureBranchIntoBase`, `handleReleaseSignCommand`).
- Contaminated tasks invalidated under `P4-F02`/`P4-F05` (whether terminal `Blocked` under `P4-DEC-003 Option A` or `Ready` awaiting post-remediation re-execution under `Option C`) deterministically evaluate `eligibleForCompletion = false` with explicit `blockingReasons`.
- Once remediated and re-executed (`C3 -> C4`) with all required Static Check and Human Review approvals satisfied on the active revision, `checkFeatureCompletionEligibility()` lawfully evaluates `eligibleForCompletion = true` without being permanently trapped by historical rejected commits (`P4-V02-F01`).

---

## 13. Build Integration & Artifact Provenance (`P4-V02-F01`, `P4-DEC-005`, `P4-DEC-006`)

- Multi-task features execute deterministic `ci_build` tasks (`0 LLM`) using optional per-task `build_profile` (`target`, `output_format`, `build_mode`) + explicit `scenes` (`P3I-009`).
- Pre-build provenance (`verifyWorktreeSourceProvenance`) executes `isSourceLineageCurrentlyValid(...)` (Section 8.2.2) verifying: (a) required direct DAG upstream commit ancestry, (b) zero unresolved rejected commits on `HEAD`, and (c) zero un-re-executed invalidated upstream tasks.
- `recordVerifiedBuildAndArtifact()` uses harmonized 9-tier lock ordering (`T2..T8`) with post-lock and pre-commit `clock_timestamp()` checks.
- **Artifact Validity Derivation (`P4-DEC-005` + `P4-V02-F01`):** Because `product_artifacts` is immutable (`trg_product_artifacts_immutable`), artifact validity is derived deterministically from `(artifact.attempt_id, artifact.spec_revision_id, artifact.git_commit_sha)` against `review_actions` and `audit_events` (`task.invalidated_by_upstream_rework`, `task.rework_remediation.recorded`) — NOT from raw Git ancestry alone:
  - Old APK built at `C2` remains **permanently contaminated** even after `C3`/`C4`.
  - New APK built at `C4+` from valid post-remediation attempts passes provenance and release approval/signing gates.
- iOS `iosMetadataPort` (`apps/cli/src/composition/runtime.ts:537,584`) threads verified `gitCommitSha` per `P4-DEC-006` (retaining `DEFERRED_PLATFORM_UNAVAILABLE` on Windows without requiring macOS).

---

## 14. Production Task Contracts (`P4-D08`)

All six Phase 4 contracts are minimal and strictly additive (zero DB migrations):
1. **`MultiTaskNodeExtension`** (`TASKS.json` optional fields: `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`; versioned per `P4-DEC-001`; validated against DAG ancestry and `ASSET_MANIFEST.json`).
2. **`UpstreamTaskContextPacket`** (embedded read-only `upstreamContext` sourced exclusively from currently valid non-invalidated upstream attempts; bounded bytes, secret-scanned, zero expansion of writable `allowedPaths`).
3. **`TaskOutputManifest`** (persisted atomically in `audit_events` as `task.output_manifest.recorded` + non-release `product_artifacts` per `P4-DEC-005`; records `attemptId`, `beforeTaskRef`, `commitSha`, `parentCommitShas`, `changedPaths`, `importedAssets`, `buildArtifactId`, `upstreamAttemptIds` for attempt-level validity derivation).
4. **`ReworkInvalidationAndRemediationRecords`** (emitted atomically in `audit_events`: `task.invalidated_by_upstream_rework` capturing `authorizedImpactFingerprint`, `dagDescendants`, `gitAncestryDescendants`, `invalidatedAttemptIds`, `contaminatedArtifactIds`; and `task.rework_remediation.recorded` capturing `remediatesAttemptIds`, `remediatesCommitShas`, `remediationAttemptId`, `remediationCommitSha`).
5. **`FeatureOrchestrationCycleReport`** (0-LLM deterministic output of `FeatureWorkflowRunner` including `runCycleId`, `stopReason`, `worktreeSlotUsed`, `unreviewedCommitBlocker`, `unresolvedContaminationBlocker`, `steps`, and `completionSnapshot`).
6. **`FeatureCompletionReport`** (strictly additive `dagSummary`, `contaminatedTaskKeys`, and `unresolvedRemediations` on `factory status --json`; preserves 100% of Model A + F03 JSON keys).

---

## 15. Representative Multi-Task Feature Walkthroughs (Design Examples Only)

> **Design Examples Only:** Nothing in this section has been executed. All walkthroughs use **Feature: Interactive Market Stall** (`feature_id: "interactive-market-stall"`):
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

  H->>CP: factory spec approve (rev-0001, exact hash; strict T2..T9 lock order)
  H->>CP: factory run feature --commit (per_task default)
  CP->>CP: Pre-claim provider preflight PASS (P4-T12)
  CP->>S1: Inspect git worktree list --porcelain -> slot-1 detached/free
  CP->>CP: Claim T01 (L_slot1 + L_branch atomic; T1..T7 lock order)
  CP->>W: Route ROUTE_CORE_COMPLEX_CODEX -> Codex
  W->>S1: Switch -c feat/interactive-market-stall (HEAD=C0) -> Edit -> Unity Static Check PASS -> Commit C1
  CP->>CP: T01 -> Human Review (static=pass, commit=C1, outputManifest persisted); release leases
  CP-->>H: STOP (STOPPED_AWAITING_HUMAN_REVIEW: T01 commit C1 unapproved; T02 blocked per P4-F02)
  H->>CP: factory review --task T01 --decision approve -> T01 Completed
  H->>CP: factory run feature --commit
  CP->>S1: Porcelain shows feat/interactive-market-stall on idle slot-1 -> Sticky Affinity pins slot-1 (P4-F01)
  CP->>W: Claim T02 (HEAD=C1) -> ROUTE_ASSET_SCRIPT -> Unity Import (.meta) -> Commit C2 -> Human Review
  CP-->>H: STOP (T02 commit C2 awaiting Human Review; T03 blocked until C2 approved)
  H->>CP: factory review --task T02 --decision approve -> T02 Completed
  H->>CP: factory run feature --commit
  CP->>W: Claim T03 (slot-1 sticky, HEAD=C2, lineage valid, read-only T01 signatures injected) -> Antigravity -> Commit C3 -> Human Review
  CP-->>H: STOP (T03 awaiting Human Review)
  H->>CP: factory review --task T03 --decision approve -> T03 Completed
  H->>CP: factory run feature --commit
  CP->>W: Claim T04 (slot-1 sticky, HEAD=C3, lineage valid, T01..T03 context + scene_job_path) -> Codex + Unity Builder -> Commit C4 -> Human Review
  CP-->>H: STOP (T04 milestone awaiting Human Review)
  H->>CP: factory review --task T04 --decision approve -> T04 Completed
  H->>CP: factory run feature --commit
  CP->>W: Claim T05 (slot-1 sticky, HEAD=C4) -> ROUTE_CI_BUILD -> Unity BuildAndroid -> APK promoted (gitCommitSha=C4) -> Human Review
  CP-->>H: STOP (T05 end_of_feature awaiting Human Review)
  H->>CP: factory review --task T05 --decision approve -> T05 Completed
  H->>CP: factory status --json -> REPEATABLE READ snapshot -> eligibleForCompletion=true (Model A)
```

### 15.2. Failure, Cascade Authorization & Forward-Rework Remediation Walkthrough (`P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F04`)

Suppose the feature runs under `review_gate_mode = "milestone_only"`:
1. **`T01` (`A_T01_1`) commits `C1`** → Static Check PASS → `Human Review`.
2. **`T02` (`A_T02_1`, DAG-independent `depends_on: []`) commits `C2`** on top of `C1` (`C0 -> C1 -> C2`) → Static Check PASS → `Human Review` (registers `asset_ref` artifact `ART_OLD`).
3. **`T03` (`A_T03_1`, `depends_on: ["T01"]`) commits `C3_old`** on top of `C2` → Static Check PASS → `Human Review`.
4. **Stage 1 Dry-Run Rejection (`P4-V02-F04`):** Human runs `factory review --task T01 --decision rework --note "Add 1.5s purchase cooldown"` without cascade confirmation.
   - Control Plane discovers `Contaminated_Set(T01) = {T02 [git_ancestry_descendant], T03 [both], T04 [dag], T05 [dag]}` and **fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`)**, printing exact affected tasks/attempts/artifacts (`A_T02_1`, `ART_OLD`, `A_T03_1`) and SHA-256 `impactFingerprint = <fp>`. Zero DB mutation occurs!
5. **Stage 2 Confirmed Rejection (`P4-V02-F04`):** Human reviews the impact set and re-submits with `--confirm-cascade-fingerprint <fp>` (and `--cascade-rework-tasks T02,T03` if `P4-DEC-003 Option C` is selected).
   - Inside locked tx (`T2..T7`), fingerprint matches exactly:
     - **Under `P4-DEC-003 Option A`:** Records ONE human `review_actions (decision = 'rework')` strictly on `T01`, transitions `T01 -> Ready (A_T01_2)`, deterministically invalidates `T02`/`T03 -> Blocked` via `audit_events (task.invalidated_by_upstream_rework)` with **ZERO fabricated `review_actions` on `T02`/`T03`**. After `T01` commits remediation `C3` (permitted via **Rule 3 Self-Remediation Exception**), operator creates & approves immutable **`rev-0002`** so `T02..T05` re-execute cleanly on `C3` without `rev-0001` false positives.
     - **Under `P4-DEC-003 Option C`:** Records explicit human-authorized `review_actions (decision = 'rework')` on `T01`, `T02`, and `T03`, transitioning all three lawfully `Human Review -> Ready` (`A_T01_2`, `A_T02_2`, `A_T03_2`) while marking `A_T02_1`, `ART_OLD`, and `A_T03_1` permanently invalidated.
6. **Forward-Rework Remediation & Post-Remediation Eligibility (`P4-V02-F01`):**
   - `T01` (`A_T01_2`) executes on `HEAD` containing `C1` (permitted strictly by Rule 3 Self-Remediation Exception; `T02`/`T03` remain blocked while `C1` is unresolved) and commits **`C3`** (`task.rework_remediation.recorded` links `C1 -> C3`).
   - `T02` (`A_T02_2`) now executes on `before_task_ref = C3`, commits **`C4`**, and registers fresh artifact `ART_NEW`.
   - `isSourceLineageCurrentlyValid(...)` evaluates:
     - Old `A_T02_1` (`C2`) & `ART_OLD`: **PERMANENTLY INVALIDATED** (Rule 2 — never revalidated by `C3`/`C4`).
     - New `A_T02_2` (`C4`) & `ART_NEW`: **VALID** (Rule 4 & 5 — remediation boundary `C3` satisfied, `A_T02_2` re-executed after `C3`, zero raw-ancestry false positive despite `C1` remaining in `C0 -> C1 -> C2 -> C3_old -> C3 -> C4`!).
   - `T03`, `T04` (human milestone approval), and `T05` (new APK built at post-remediation `HEAD`, human approval) complete cleanly → `checkFeatureCompletionEligibility()` computes `eligibleForCompletion = true`.

### 15.3. Failure & Recovery Walkthrough — Supervised Fenced Rollback & Mid-Git Lease Expiry (`P4-F03`, `P4-V02-F03`)

1. `T01` (`attempt #1`) runs on `slot-1` with active fenced `L_slot` + `L_branch` and heartbeat (`before_task_ref = C0`). Static Check fails (`compile_error`).
2. `WorkflowEngine.recordFailure()` persists `Static Check -> Failed` while **`L_slot` and `L_branch` remain held**.
3. Worker runs `rollbackFailedTaskUnderFencedLease()`: verifies zero Unity processes, writes & fsyncs `<worktreesRoot>/.recovery-diffs/T01-<attempt1>-<ts>.{patch,json}` (verified outside `slot-1`), spawns supervised `git reset --hard C0`.
4. **Happy Path:** `git reset` and `git clean -fd -e Library/ -e **/Library/ -e .recovery-diffs/` exit `0` under valid fenced leases → post-op `HEAD === C0` & clean status verified → `Failed -> Ready` (`compile_retry`) persisted → **conditional lease release** frees `L_slot + L_branch` → Attempt #2 claims clean `slot-1`.
5. **Mid-Git Lease Expiry Path (`P4-V02-F03`):** If heartbeat fails while `git reset --hard` is running, runner issues `child.kill()` / `taskkill /PID <pid> /T /F`, awaits verified PID exit, aborts before `git clean`, persists `Failed -> Blocked` (NEVER schedules retry), and **keeps `L_slot` + `L_branch` in `recovery_blocked`** (never releasing in `finally`). `WorkflowRecoveryService` completes idempotent recovery only after confirming zero worker/Git/Unity processes remain alive.

---

## 16. Compatibility Impacts & Residual Risks

### Compatibility Impacts
- **Existing `TASKS.json` v1.0:** 100% preserved (additive optional fields under `P4-DEC-001`).
- **Existing PostgreSQL Schema (`migrations/0001`–`0008`):** **Zero schema migrations required** across all recommended options (`P4-DEC-001`..`P4-DEC-006`, including `P4-V02-F01` remediation lineage, `P4-V02-F02` reordered `approveSpecRevision`, `P4-V02-F04` fingerprinted system invalidation, and `P4-V02-F05` continuous `feature_branch` handoff).
- **Existing CLI JSON Contracts:** 100% backward-compatible (`factory status --json` retains all Model A + F03 keys).

### Documented Residual Risks
1. **External-I/O Crash Window (`P4-F04`):** A hard crash between external Git/FS/signing completion and Phase C PostgreSQL commit cannot be eliminated by DB ACID alone; mitigated by `WorkflowRecoveryService`, commit trailers, and identity-guarded file cleanup.
2. **Unkillable Windows OS Subprocess (`P4-V02-F03`):** Even with `taskkill /T /F`, OS/antivirus/kernel I/O holds can delay child exit; mitigated by keeping `L_slot` strictly `recovery_blocked` until PID exit is verified or operator intervenes.
3. **External SQL / Future Code Lock-Order Regressions (`P4-F04`, `P4-V02-F02`):** Internal 13-op inversions are eliminated, but external SQL scripts or future edits still require bounded `lock_timeout`, `40P01`/`55P03` bounded retries, and permanent concurrency regression tests (`P4-T15`).
4. **Antigravity Advisory Token Cap (`P3H-004`):** Upstream `bridge.py` v3 emits `NULL` token counts; `max_turns` + wall-clock timeout remain the binding controls.
5. **Pre-Production Infrastructure Gates (Deferred):** `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`, and non-local `P3H-001-F03` rollout remain separate pre-production prerequisites.

---

## 17. Verification Requirements

All Phase 4 implementation tasks remain verified exclusively through deterministic local Control Plane, contract, static/type, and concurrency regression tests (`corepack pnpm run typecheck && corepack pnpm run test`, zero live PostgreSQL/Unity/LLM calls, zero automated gameplay QA per `ADR-04`), covering **all 41 mandatory scenarios** (`15` original `P4-F01`–`P4-F05` + `26` new `P4-V02-F01`–`P4-V02-F05` scenarios) enumerated in [PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md) (`P4-T15`), plus preserving all `36/36` Phase 3 regression tests. Live multi-task Unity/Android integrated verification (`P4-M1`) remains explicitly **`DEFERRED`** until full Phase 4 implementation is complete and separately authorized.

---

## 18. Explicit Non-Goals & Human Approval Boundaries

This document is **`PROPOSED — Pending Human System Owner Approval`**. Approval of this architecture **does not** automatically authorize:
- Starting Phase 4 runtime implementation (each backlog stage/task requires explicit owner go-ahead).
- Executing any database migration or deploying `P3H-001-F03` to non-local databases.
- Running live multi-task Factory production demos (`P4-M1`).
- Production Android/iOS signing, store publishing, or Git push/deployment.

---

## 19. Alternatives and Trade-Offs

| Architectural Choice | Chosen v0.2.1 Design | Rejected / Deferred Alternative | Trade-Off Rationale |
|---|---|---|---|
| **Forward-Rework Lineage (`P4-V02-F01`)** | Attempt-level remediation boundary (`isSourceLineageCurrentlyValid`) derived from immutable `audit_events` + `task_attempts` + `review_actions`. | Raw Git ancestry blocking (permanently blocks all future commits) OR rewriting Git history via `git reset`/`rebase`. | Preserves append-only Git provenance with zero migrations while permanently invalidating `C1`/`C2` and allowing verified post-`C3` re-executed `C4` outputs. |
| **`approveSpecRevision` Lock Order (`P4-V02-F02`)** | Option A: Reorder `spec_approvals` lock/INSERT to T4 and `task_runs`/`task_attempts` lock to T6 inside the existing single PG transaction. | Leaving `T7 -> T4` / `T7 -> T6` inverted as a documented exception. | Source audit proved zero `BEFORE INSERT` triggers on `spec_approvals` and full single-tx rollback safety, eliminating the inversion cleanly with zero schema changes. |
| **Mid-Git Lease Loss & `.recovery-diffs/` (`P4-V02-F03`)** | Supervised `spawn()` + Windows `taskkill /T /F` + verified PID exit + conditional lease disposition (`recovery_blocked` on uncertainty) + constructor-enforced outside-worktree `recoveryDiffsDir`. | Relying on `AbortSignal` alone + unconditional `finally` release + unvalidated in-worktree `.recovery-diffs/`. | Eliminates split-brain worktree reuse during orphaned Git writes and prevents `git clean` from deleting recovery evidence. |
| **Cascading Invalidation Auth (`P4-V02-F04`)** | 2-stage impact preview + SHA-256 `impactFingerprint` + zero fabricated `review_actions` under `P4-DEC-003 Option A` (deterministic `audit_events` matching `spec-governance.ts`). | Silently writing human-attributed `block` `review_actions` rows on `T02`/`T03` when human only rejected `T01`. | Preserves 100% truthful immutable Human Review audit trails and prevents accidental hidden cascades. |
| **Feature-Branch Handoff (`P4-V02-F05`)** | Continuous `L_branch` (`feature_branch`) held from Step 1 through task execution with atomic Tx 2 slot swap (`L_slot_old` release + `L_slot_new` acquire). | Releasing `slot-1` before claiming `slot-2` without continuous `L_branch`, OR holding 2 `unity_editor` leases simultaneously. | Closes the ownership gap completely while working identically under both `globalMaxConcurrency = 1` and `2` with zero schema changes. |

---

## 20. Updated Owner Decision Register (`P4-DEC-001`–`P4-DEC-006`)

> **Governance Rule:** None of the six decisions below is approved. Every decision remains pending explicit Human System Owner selection.

### `P4-DEC-001` — `TASKS.json` Schema Versioning
- **Problem:** Phase 4 adds optional task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`). Should `schema_version` remain `"1.0"` or introduce `"1.1"`?
- **Options:** **Option A:** Keep `"1.0"` with optional fields. **Option B:** Accept both `"1.0"` and `"1.1"`, requiring `"1.1"` whenever Phase 4 fields are present.
- **Recommended Option:** **Option B** (accept `"1.0"` verbatim; `"1.1"` unlocks optional Phase 4 fields).
- **Required Safeguards:** Preserve `additionalProperties: false`; cross-validate `asset_ids` against `ASSET_MANIFEST.json` and `context_from` against DAG ancestors; forbid `.unity`/`.prefab`/`.meta` in `read_only_scope`.
- **Compatibility Impact:** 100% backward-compatible with all existing `"1.0"` specs.
- **Affected Tasks:** `P4-T01`, `P4-T08`, `P4-T09`, `P4-T10`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-002` — Rework Git Strategy & Effective Remediation Lineage (`P4-F02`, `P4-V02-F01`)
- **Problem:** When a committed task in `Human Review` is rejected for rework on Option A `feat/<feature-id>`, how should Git history, contaminated downstream commits, and eventual post-remediation validity be governed?
- **Options:**
  - **Option A:** Append-only forward-rework commit on `feat/<feature-id>` paired with mandatory `P4-F02` contamination discovery (`DAG_Descendants ∪ Git_Ancestry_Descendants`) AND the `P4-V02-F01` **Rejected Attempt Remediation & Effective Source Lineage Contract** (`isSourceLineageCurrentlyValid`).
  - **Option B:** Automatic `git revert` of the rejected commit when at branch tip (fail closed if non-tip), then rework on top.
- **v0.2.1 Clarification (`P4-V02-F01`):** Under Option A, forward-rework achieves eventual valid source lineage **without rewriting Git history and without perpetually blocking post-remediation commits**: `C1` stays permanently rejected and `C2` stays permanently invalidated, while `T01`'s own rework attempt (`C3`) runs under the scoped Self-Remediation Exception, establishes a verified remediation boundary (`task.rework_remediation.recorded`) once Static Check and required Human Review pass, and allows newly re-executed downstream attempts (`C4`) and freshly built APKs to pass lineage checks cleanly.
- **Recommended Option:** **Option A** (forward-rework + effective remediation lineage contract).
- **Required Safeguards:** Permanent invalidation of `C1`/`C2` attempts & artifacts; scoped self-remediation exception limited strictly to `U`'s own rework; zero auto-approval of `C3` under `per_task`; fail closed on active or `Completed` contaminated tasks; zero Git history rewriting.
- **Compatibility Impact:** Zero schema migration; preserves all existing `task_attempts` and `audit_events` verbatim.
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-003` — Stale Downstream Recovery & Cascading Authorization (`P4-F05`, `P4-V02-F04`)
- **Problem:** Under `milestone_only`, if upstream `U` is rejected after contaminated task `D` (`DAG_Descendants ∪ Git_Ancestry_Descendants`) entered `Human Review`, how does `D` lawfully transition and recover while preserving `Blocked: []`, `Completed: []`, `source_review_action_id UNIQUE`, and truthful human review attribution?
- **Options:**
  - **Option A (Recommended Primary Baseline — Terminal `Blocked` + New Immutable Spec Revision):** Require Stage 1 impact preview + Stage 2 human `--confirm-cascade-fingerprint` acknowledgement. Record **ONE** human `review_actions (decision = 'rework')` strictly on `U` (**zero fabricated `review_actions` on `D`**), and deterministically transition contaminated `Human Review`/`Failed` tasks to terminal `Blocked` via `audit_events (task.invalidated_by_upstream_rework)` (matching `spec-governance.ts:1340-1385`). Recovery requires creating and human-approving a **new immutable `spec_revision`**.
  - **Option B (New `Blocked -> Ready` Transition):** Same fingerprinted invalidation + formal Architecture Change Request amending Approved Architecture v1.0 §7 + additive `migrations/0009` + separate human requeue gate.
  - **Option C (Zero-Migration In-Revision Alternative — Explicit Human `--cascade-rework`):** Require Stage 1 impact preview + Stage 2 explicit human confirmation naming every affected `Human Review` task (`--cascade-rework-tasks T02,T03 --confirm-cascade-fingerprint <sha>`). Atomically record distinct human-authorized `review_actions (decision = 'rework')` + fresh `rework` attempts (`Human Review -> Ready`) gated by `DagScheduler` until `U` commits `C3` and passes required gates. (`Completed` and `Blocked` still strictly require a new immutable `spec_revision`.)
- **Recommended Option:** **Option A (Primary Baseline)**; **Option C** documented as sole zero-migration in-revision alternative. *Neither option is pre-approved; explicit owner selection is required.*
- **Required Safeguards:** Zero fabricated `review_actions`; transactional `impactFingerprint` revalidation (`WF_CASCADE_FINGERPRINT_MISMATCH`); zero unsupported `Blocked -> Ready`; fail closed on `Running`/`Static Check`/`Completed` contaminated tasks.
- **Compatibility Impact:** Zero schema migration under Option A or Option C; Option B requires `migrations/0009` + Architecture Change Request.
- **Affected Tasks:** `P4-T07`, `P4-T09`, `P4-T11`, `P4-T12`, `P4-T14`, `P4-T15`.
- **Current Decision Status:** `REQUIRES_REVISED_OWNER_DECISION`

### `P4-DEC-004` — Feature Runner Stop Policy (`P4-F02`)
- **Problem:** Under `review_gate_mode = "per_task"`, should `factory run feature` stop on the first task entering `Human Review`, or continue draining DAG-independent `Ready` tasks on the same feature branch?
- **Options:**
  - **Option A (Recommended):** Stop `FeatureWorkflowRunner` immediately (`STOPPED_AWAITING_HUMAN_REVIEW`) whenever any committed task on `feat/<feature-id>` is pending Human Review under `per_task` (even if DAG-independent `T02` is `Ready`). Under `milestone_only`, non-milestone tasks continue until a milestone/end-of-feature/contamination/rework boundary (with optional `--stop-on-review` override).
  - **Option B (Rejected v0.1 Proposal):** Drain DAG-independent tasks on the shared linear branch before Human Review.
- **Recommended Option:** **Option A** (conservative `per_task` stop; distinct from `milestone_only` progression and rework cascade rules).
- **Required Safeguards:** Enforce unreviewed-commit exposure check in `DagScheduler` and `FeatureWorkflowRunner`; require `P4-T09` and `P4-T12` before enabling `P4-T11`.
- **Compatibility Impact:** Purely additive CLI command (`factory run feature`); zero impact on existing single-task `factory run`.
- **Affected Tasks:** `P4-T03`, `P4-T05`, `P4-T11`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-005` — `TaskOutputManifest` Persistence & Attempt-Level Artifact Validity (`P4-V02-F01`)
- **Problem:** Where should `TaskOutputManifest` and remediation lineage records be persisted, and how are current vs. invalidated outputs determined given immutable `product_artifacts` (`trg_product_artifacts_immutable`)?
- **Options:**
  - **Option A:** Persist `TaskOutputManifest` (`task.output_manifest.recorded`), invalidations (`task.invalidated_by_upstream_rework`), and remediations (`task.rework_remediation.recorded`) in immutable `audit_events` + register non-build outputs (`source_ref`, `asset_ref`, `unity_scene`, `unity_prefab` — already in `migrations/0005:53`) in `product_artifacts`, deriving current vs. permanently invalidated vs. post-remediation valid state deterministically from **attempt-level provenance + remediation boundaries** (Section 8.2.2) rather than raw Git ancestry alone.
  - **Option B:** Create a dedicated `task_output_manifests` table via additive `migrations/0009`.
- **Recommended Option:** **Option A** (zero migration; reuses `migrations/0005`–`0008` immutability and release-only triggers).
- **Required Safeguards:** Populate all non-null `product_artifacts` columns; permanently block artifacts bound to rejected/invalidated attempts (`C1`/`C2`) while allowing verified post-remediation artifacts (`C4+`); enforce `REL_ARTIFACT_CONTAMINATED_BY_REWORK` in locked release/signing transactions.
- **Compatibility Impact:** Zero schema migration; 100% compatible with `migrations/0005`–`0008` triggers.
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T13`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-006` — iOS Source Provenance Parity
- **Problem:** `iosMetadataPort` (`apps/cli/src/composition/runtime.ts:537,584`) hardcodes `gitCommitSha: null` unlike Android `P3H-002`.
- **Options:** **Option A:** Fix in Phase 4 (`P4-T10`) via `verifyWorktreeSourceProvenance()`, verified with deterministic unit tests on Windows (no macOS runner required). **Option B:** Defer until macOS runner provisioning.
- **Recommended Option:** **Option A** (include in `P4-T10`, preserving `DEFERRED_PLATFORM_UNAVAILABLE` on Windows and zero fabricated iOS build PASS).
- **Required Safeguards:** Same pre/post-build `verifyWorktreeSourceProvenance()` and `recordVerifiedBuildAndArtifact()` checks as Android.
- **Compatibility Impact:** Zero impact on Windows/Android runtime behavior.
- **Affected Tasks:** `P4-T10`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

---

## Appendix A — Prior Review Corrections Preserved (`P4-F01`–`P4-F05`)

| Finding | Summary of Preserved Contract | Primary Sections | Affected Tasks |
|---|---|---|---|
| **`P4-F01`** | Live `git worktree list --porcelain` sticky affinity + continuous-owner handoff (strengthened by `P4-V02-F05`) | Sections 6.2–6.3 | `P4-T03`, `P4-T06`, `P4-T11`, `P4-T13`, `P4-T14`, `P4-T15` |
| **`P4-F02`** | DAG vs. Git ancestry separation + conservative `per_task` stop + remediation lineage (strengthened by `P4-V02-F01`) | Sections 5.2, 7.2, 8.2–8.3 | `P4-T03`, `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T15` |
| **`P4-F03`** | Dual rollback modes (`rollbackFailedTaskUnderFencedLease` + preserved offline rollback; strengthened by `P4-V02-F03`) | Section 8.5 | `P4-T04`, `P4-T06`, `P4-T14`, `P4-T15` |
| **`P4-F04`** | F05 `REPEATABLE READ READ ONLY` snapshots + 9-tier lock order + 3-phase external I/O (strengthened by `P4-V02-F02`) | Section 10 | `P4-T02`, `P4-T03`, `P4-T06`, `P4-T14`, `P4-T15` |
| **`P4-F05`** | Lawful 8-state stale-task recovery preserving `Blocked: []` & `Completed: []` (strengthened by `P4-V02-F04`) | Sections 9.3–9.5 | `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15` |

---

## Appendix B — Final Contract Consistency Corrections (`P4-V02-F01` through `P4-V02-F05`)

| Finding | Root Cause | v0.2 Contradiction | v0.2.1 Resolution | Source Evidence | Affected Tasks | Status |
|---|---|---|---|---|---|---|
| **`P4-V02-F01`** | Forward-rework on linear `feat/<feature-id>` leaves rejected commit `C1` permanently in Git ancestry (`C0 -> C1 -> C2 -> C3 -> C4`). | Section 8.2/8.3 treated raw ancestry to rejected `C1` as a permanent contamination blocker, risking permanent false positives against `C3` rework and `C4` post-remediation outputs. | Added **Rejected Attempt Remediation & Effective Source Lineage Contract** (`isSourceLineageCurrentlyValid`, Section 8.2.1–8.2.3): permanent attempt/artifact invalidation for `C1`/`C2`, scoped self-remediation exception for `T01`, verified remediation boundary (`task.rework_remediation.recorded`) for post-`C3` re-executed `C4` outputs, zero DB migrations, 12 scenarios defined. | `migrations/0001:206-289`, `migrations/0005:41-75`, `migrations/0007`–`0008` (`trg_product_artifacts_immutable`), `packages/core/src/worktrees/provenance.ts` | `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-V02-F02`** | `approveSpecRevision()` performs `T5 tasks(U)` and `T7 resource_leases(S)` before `T6 task_runs/task_attempts(U)` and `T4 spec_approvals(I)`; `migrations/0006`–`0008` triggers lock `T8` then `T3`. | Section 10.3 labeled `T2 -> T3 -> T5 -> T7 -> T4(I) -> T9` as *"Already compliant"* with declared ascending order `T2 -> T3 -> T4 -> T5 -> T6 -> T7` and missed the `T7 -> T6` and trigger inversions. | Reordered `approveSpecRevision()` via **Option A** strictly to `T2 -> T3 -> T4(S+I) -> T5(U) -> T6(U) -> T7(S) -> updates -> T9(I)` (atomic rollback on blocking prior tasks/leases; zero schema changes) and mandated `T2..T5` pre-locking before `T8` inserts in release/signing transactions so DB triggers are strictly re-entrant (Section 10.2–10.3). | `packages/core/src/workflow/spec-governance.ts:1007-1483`, `packages/core/src/repositories/spec-revisions.ts:1058-1298`, `migrations/0001:91-122`, `migrations/0004:11-29`, `migrations/0006`–`0008` | `P4-T02`, `P4-T03`, `P4-T06`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-V02-F03`** | `ChildProcessGitRunner.exec()` uses bare `promisify(execFile)` with no PID/kill supervision; worker releases lease in `finally`; custom `recoveryDiffsDir` is not validated outside `slotPath`. | Section 8.5 implied pre-checks + `AbortSignal` prevent mid-Git mutation on lease expiry, included unconditional `finally` lease release, and assumed `git clean` preserved `.recovery-diffs/`. | Added **Fenced Git Subprocess Lifecycle & Recovery Isolation Contract** (Section 8.5): supervised `spawn()` + Windows `taskkill /T /F` + verified PID exit, explicit non-guarantee of `AbortSignal` alone, **conditional lease disposition** keeping uncertain slots `recovery_blocked` (no unconditional `finally` release), constructor-enforced outside-worktree `recoveryDiffsDir` + pre-reset `fsync`/SHA-256 verification, and 12-case failure matrix. | `packages/core/src/worktrees/git-runner.ts:52-64`, `packages/core/src/worktrees/manager.ts:292-295,1347-1391`, `packages/core/src/worktrees/process-guard.ts:20-176`, `packages/worker/src/executor/worker.ts:209-226,284` | `P4-T04`, `P4-T06`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-V02-F04`** | Rejecting `T01` for rework does not implicitly authorize human `review_actions` decisions on contaminated `T02`/`T03`. | Section 9.3 under `P4-DEC-003 Option A` suggested appending human-attributed `block` `review_actions` rows on contaminated downstream tasks. | Added **Cascading Invalidation Authorization Contract** (Section 9.3–9.5): 2-stage dry-run impact summary + SHA-256 `impactFingerprint` + transactional revalidation; under `Option A` records strictly 1 human `review_actions` on `T01` and deterministic system invalidation in `audit_events` (ZERO fabricated `review_actions`, matching `spec-governance.ts:1340-1385`); under `Option C` requires explicit human `--cascade-rework-tasks` naming each task; 10 scenarios defined. | `migrations/0001:218,227-283,292-306`, `packages/core/src/repositories/tasks.ts:497-745`, `packages/core/src/workflow/engine.ts:1422-1600`, `packages/core/src/workflow/spec-governance.ts:1330-1386` | `P4-T07`, `P4-T09`, `P4-T12`, `P4-T14`, `P4-T15` | `OPEN_REQUIRES_OWNER_DECISION` *(contract complete; awaits explicit owner selection on `P4-DEC-003`)* |
| **`P4-V02-F05`** | Transferring `feat/<feature-id>` from `slot-1` to `slot-2` lacked continuous `feature_branch` ownership; `P4-T11` lacked hard DAG dependencies on `P4-T09` and `P4-T12`. | Section 6.2 Rule 4 released `slot-1` before claiming `slot-2` without holding continuous `L_branch`; Backlog v0.2 Stage 4 gate claimed all Stage 1–3 safety contracts complete while `P4-T11` omitted `P4-T09` (and `P4-T12` preflight). | Added **Atomic-Ownership Feature Branch Handoff Protocol** (Section 6.2–6.3): continuous `L_branch` from Step 1 through task start + atomic Tx 2 slot swap (`globalMaxConcurrency = 1` & `2` safe, zero migrations, 7-row crash matrix); updated Backlog v0.2.1 DAG adding `P4-T09` and `P4-T12` to `P4-T11` (`P4-T13` explicitly justified as independently deployable). | `migrations/0001:348-368`, `migrations/0002:43-48`, `migrations/0006:10-17`, `packages/core/src/scheduler/leases.ts:140-232`, `packages/core/src/scheduler/scheduler.ts:556-687` | `P4-T03`, `P4-T06`, `P4-T09`, `P4-T11`, `P4-T12`, `P4-T13`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
