# Phase 4 — Multi-Task Production Workflow Architecture (v1.0 Approved)

> **Document Status:** `APPROVED — Human System Owner`  
> **Task ID:** `P4-FINAL-APPROVAL-001` *(Promoted from `P4-DESIGN-CLOSE-001` / `P4-DESIGN-CLOSE-002` `v1.0_FINAL_REVIEW`)*  
> **Approval Authority:** Human System Owner  
> **Approval Date (UTC):** `2026-11-23`  
> **Approval Evidence:** Explicit Human System Owner approval in the current conversation (*"Phê duyệt Final Architecture và Backlog Phase 4, thực hiện P4-FINAL-APPROVAL-001; chưa START implementation"*; not a cryptographically verified signature)  
> **Authorization Notice:** **Phase 4 Architecture & Backlog: APPROVED. Implementation Authorization: NOT GRANTED. Migration 0009 Creation/Execution: NOT GRANTED. Tier B PostgreSQL Execution: NOT GRANTED. P4-M1 Live E2E: NOT GRANTED. Git Commit/Push/Deployment: NOT GRANTED.**  
> **Final Approval Record:** [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)  
> **Approved Parent Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Approved Completion Contract:** [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md) (`APPROVED — Human System Owner`, Model A + F03 Option 1)  
> **Approved Owner Decisions:** [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md) (`APPROVED — Human System Owner Decisions Only`, `2026-11-23`, preserved unchanged)  
> **Phase 3 Closure Baseline:** [PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md](../PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md) *(preserved unchanged)*  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md) *(preserved unchanged)*  
> **Historical Drafts & Review Candidate (Preserved Unchanged):** [v0.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md), [v0.2](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md), [v0.2.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.1_PROPOSED.md), [v0.2.2](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.2_PROPOSED.md), and [v1.0_FINAL_REVIEW](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_FINAL_REVIEW.md)  
> **Companion Approved Backlog:** [PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md)

---

## 1. Executive Summary

Phase 3 verified single-task execution against real PostgreSQL, Git fixed worktrees, Antigravity MCP, Unity `6000.3.28f1`, and Android Development APK pipelines (`36/36` permanent deterministic local regression tests passing). Phase 4 evolves the Mobile Game Agent Factory to coordinate complete multi-task Unity game features from approved immutable specification revisions while strictly preserving:
- **Unity-first** production pipelines (`ADR-02`, `ADR-08`).
- **Deterministic 0-LLM Control Plane + Stateless Production Workers** (`ADR-01`, `ADR-06`).
- **Fixed 1–2 Git Worktree Slots + Option A Single Linear Feature Branch (`feat/<feature-id>`)** (`ADR-07`).
- **Model A Computed Feature Completion (`REPEATABLE READ READ ONLY`) + F03 Exact Active Immutable Revision Fail-Closed** (`ADR P3H-001 v1.1`).
- **Mandatory Human Governance** across Specification Approval, Source Baseline Verification, Task Human Review, Release Signing Approval, and Store Publishing Approval (`ADR-11`).

This **v1.0 Approved Architecture** locks all **six Human System Owner approved decisions** ([PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md)) and incorporates the final sign-off safety corrections (`P4-DESIGN-CLOSE-002`):
1. **`P4-CLOSE-F01` (Pre-Execution Feature Branch Bootstrap):** Eliminates the `task -> baseline -> branch -> task` bootstrap cycle via narrowly scoped pre-execution branch provisioning (`FixedWorktreeManager.bootstrapFeatureBranchForBaseline`) independent of worker dispatch and with zero generic baseline-bypass flags.
2. **`P4-CLOSE-F02` (Emergency Baseline Quarantine & Safe Invalidation):** Decouples immediate authoritative DB quarantine (`spec_revision.source_baseline_invalidated` in a short `T2..T4b -> T9` transaction — NEVER blocked by active workers or holding leases) from asynchronous supervised worker cancellation, worktree recovery, and lease clearance.
3. **`P4-CLOSE-F03` (Implementation & Operational Activation Ordering):** Places the minimum safe human baseline bootstrap, verification, and emergency-quarantine CLI in **`P4-T05`** (Stage 2) alongside A2 persistence, while keeping advanced operator ergonomics in **`P4-T14`** (Stage 5) and enforcing fail-closed operational readiness checks in **`P4-T11`** (Stage 4b).
4. **`P4-CLOSE-V01` (Two-Tier PostgreSQL Verification Model):** Strictly separates **Tier A** (deterministic local `node:test` contract tests with `0` live PostgreSQL) from **Tier B** (separately gated isolated local PostgreSQL integration verification proving real DDL, FKs, `UNIQUE`, `CHECK`, triggers, row locks, rollbacks, and `40P01`/`55P03` semantics), enforcing distinct reporting verdicts (`UNIT_CONTRACT_PASS` vs. `POSTGRESQL_INTEGRATION_PASS`).

### Locked Core Phase 4 Safety Invariants
1. **Universal Source Baseline Verification & Pre-Execution Bootstrap:** **Every** production-enabled immutable `spec_revision` — including `rev-0001` on brand-new features and legacy Phase 3 features — requires an explicit human-verified baseline row in `spec_revision_source_baselines` (`P4-DEC-005 Option A2`), bootstrapped without invoking production workers (`P4-CLOSE-F01`). Specification Approval ≠ Source Baseline Verification.
2. **Immediate Emergency Quarantine & Immutable History:** Compromised baselines can be quarantined immediately in PostgreSQL even while workers are active (`P4-CLOSE-F02`); rejected proposals are recorded in `audit_events` without consuming `UNIQUE (spec_revision_id)`; `spec_revision_source_baselines` rows are never updated or deleted.
3. **No Branch/Lease Split-Brain & Zero Concurrency Bypass:** Live `git worktree list --porcelain` sticky affinity + continuous `feature_branch` ownership during handoff + strict enforcement of per-`resource_type` `globalMaxConcurrency` (`1` vs. `2`).
4. **Effective Source Lineage & Conservative Review Stopping:** `per_task` stops on the first `Human Review` (`P4-DEC-004 Option A`); forward-rework commits preserve append-only Git history (`P4-DEC-002 Option A`); old rejected/contaminated outputs (`C1`, `C2`) remain permanently invalidated while post-remediation outputs become eligible only after verified remediation and required gates.
5. **Lawful Terminal Recovery & Truthful Human Attribution:** Contaminated `Human Review`/`Failed` tasks transition deterministically to terminal `Blocked` via `audit_events` after 2-stage SHA-256 `impactFingerprint` confirmation (**zero fabricated `review_actions`**, **zero `Blocked -> Ready`**); recovery requires a new immutable `spec_revision` + human spec approval + human source baseline verification (`P4-DEC-003 Option A`).
6. **Supervised Fenced Git Subprocess & External `.recovery-diffs/`:** No unconditional `finally` lease release on rollback uncertainty; Windows `taskkill /T /F` + verified PID exit; constructor-enforced outside-worktree `.recovery-diffs/`.
7. **Strict Ascending 9-Tier PostgreSQL Lock Order (`T1..T9`):** Zero unresolved internal lock inversions across all 14 audited Control Plane operations (including `approveSpecRevision`, `recordSourceBaselineVerification`, `quarantineSourceBaseline`, `rejectTaskForRework` `T6 -> T7`, and `migrations/0006`–`0009` triggers).
8. **Model A + F03 Preserved & Honest Verification Tiers:** Zero persisted feature finalization (`features.status = 'completed'`, `feature_finalizations`, `completed_at`); unit/mock contract passes are never misrepresented as real PostgreSQL enforcement proof (`P4-CLOSE-V01`).

---

## 2. Version History & Consolidated Review Resolution

| Version | Date (UTC) | Status | Summary |
|---|---|---|---|
| `v0.1` ([Architecture v0.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md)) | `2026-11-23` | `CHANGES_REQUIRED` *(preserved)* | Initial Phase 4 multi-task architecture. Review raised `P4-F01`–`P4-F05`. |
| `v0.2` ([Architecture v0.2](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md)) | `2026-11-23` | `CHANGES_REQUIRED` *(preserved)* | Resolved `P4-F01`–`P4-F05`. Consistency review raised `P4-V02-F01`–`P4-V02-F05`. |
| `v0.2.1` ([Architecture v0.2.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.1_PROPOSED.md)) | `2026-11-23` | `CHANGES_REQUIRED` *(preserved)* | Resolved `P4-V02-F01`–`P4-V02-F05`. Safety review raised `P4-V021-R01`–`P4-V021-R03`. |
| `v0.2.2` ([Architecture v0.2.2](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.2_PROPOSED.md)) | `2026-11-23` | `READY_FOR_HUMAN_REVIEW` *(superseded; preserved)* | Resolved `P4-V021-R01`–`P4-V021-R03`; Human System Owner approved all 6 decisions (`2026-11-23`). |
| `v1.0_FINAL_REVIEW` (`P4-DESIGN-CLOSE-001`) | `2026-11-23` | `CHANGES_REQUIRED` *(amended in place)* | Locked all 6 approved decisions, universal `rev-0001` baseline requirement, rejected-proposal resubmission, and `migrations/0009` design. Final sign-off review raised `P4-CLOSE-F01`–`F03` & `P4-CLOSE-V01`. |
| `v1.0_FINAL_REVIEW` ([Architecture v1.0 Final Review](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_FINAL_REVIEW.md), `P4-DESIGN-CLOSE-002` Amendment) | `2026-11-23` | `READY_FOR_FINAL_OWNER_APPROVAL` *(promoted to `v1.0_APPROVED`; preserved)* | Targeted final sign-off amendment resolving `P4-CLOSE-F01` (pre-execution branch bootstrap), `P4-CLOSE-F02` (decoupled emergency baseline quarantine), `P4-CLOSE-F03` (minimal baseline/quarantine CLI in `P4-T05` + runner readiness gate in `P4-T11`), and `P4-CLOSE-V01` (Tier A local contract vs. Tier B isolated PostgreSQL verification). |
| **`v1.0_APPROVED` (`P4-FINAL-APPROVAL-001`)** | **`2026-11-23`** | **`APPROVED — Human System Owner`** | Formally approved by the Human System Owner (`2026-11-23`, [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)). Gate 1 (Architecture & Backlog Sign-Off) is `APPROVED`; Gates 2–4 (Implementation, Migration `0009`, Tier B PostgreSQL, `P4-M1` Live E2E, and Git Commit/Push/Deployment) remain **NOT AUTHORIZED**. |

---

## 3. Approved Baseline Constraints

Phase 4 strictly inherits and preserves:
- **Approved Architecture v1.0 (`ADR-01`–`ADR-12`):** Unity-first, 0-LLM Control Plane, three-stage production plane, zero automated gameplay QA, single-worker conditional routing, stateless workers with 1–2 fixed worktrees, Editor API/Builder-only scene/prefab authoring, bounded retries/budgets, mandatory human spec/task/release approvals.
- **Approved ADR P3H-001 v1.1 (2026-11-23):** Model A Computed Feature Completion, F03 exact active immutable revision fail-closed, F04 no authoritative persisted feature completion timestamp, F05 mandatory mutation-boundary concurrency safeguards.
- **Existing SQL Migrations (`migrations/0001`–`0008`):** Preserved completely untouched; future `migrations/0009` is strictly additive.
- **Locked Owner Decisions (`2026-11-23`):** All 6 approved options in [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md) preserved verbatim and unchanged.

---

## 4. High-Level Component Architecture

```mermaid
flowchart TB
  subgraph CLI["CLI & Operator Interface (apps/cli — 0 LLM)"]
    CMD_BASE_MIN["Minimal Baseline & Quarantine CLI (P4-T05)<br/>bootstrap-baseline · verify-baseline · invalidate-baseline"]
    CMD_RUN["factory run feature (P4-T11)<br/>Readiness-gated · baseline + lineage + preflight + per_task stop"]
    CMD_REV["factory review (P4-T07, P4-T12, P4-T14)<br/>Impact preview · fingerprinted Option A cascade · exact replay"]
    CMD_REC["Advanced Operator CLI (P4-T14)<br/>preflight-all · recover · lease clear · rollback · merge"]
    CMD_STAT["factory status / tasks / builds / costs (REUSED + P4-T13)"]
  end

  subgraph CP["Deterministic Control Plane (packages/core — 0 LLM)"]
    RUNNER["FeatureWorkflowRunner (P4-T11)<br/>Fail-closed readiness gate · P4-T01..T10 + P4-T12"]
    SCHED["DagScheduler (P4-T03)<br/>Tx dep check · concurrency-aware branch handoff"]
    ROUTER["RuleBasedTaskDispatcher & Preflight (P4-T06, P4-T12)<br/>Provider preflight · crash-safe catch"]
    WF["WorkflowEngine & SpecGovernance (P4-T02, P4-T07)<br/>REPEATABLE READ snapshots · strict T1..T9 lock order"]
    REC["WorkflowRecoveryService (P4-T06)<br/>Post-quarantine cancel · Git PID liveness · handoff recovery"]
    CTX["StatelessTaskPacketBuilder (P4-T08)<br/>Writable scope + read-only upstreamContext"]
    WT["FixedWorktreeManager & Provenance (P4-T03..T05)<br/>Pre-exec bootstrap · A2 verifier · emergency quarantine · rollback"]
    COMP["Model A Computed Completion (REUSED + P4-T02)<br/>Snapshot reads + locked mutation revalidation"]
  end

  subgraph WORKERS["Stateless Production Workers & Integrations"]
    ASSET["ZeroLlmAssetPipeline (P4-T10)<br/>Per-task asset_ids + output manifest"]
    AGY["AntigravitySmallLocalExecutor (REUSED)"]
    CDX["CodexCoreComplexExecutor (REUSED)"]
    UNITY["UnityCliAdapter & Android/iOS Pipelines (P4-T10)<br/>Per-task scene_job + build_profile + iOS provenance"]
  end

  subgraph DATA["Persistence & Isolation"]
    PG[("PostgreSQL (0001..0008 + Future 0009)<br/>spec_revision_source_baselines · strict T1..T9")]
    GIT[("Git Fixed Worktrees (slot-1..slot-2)<br/>Sticky affinity · concurrency-aware handoff · external .recovery-diffs")]
    STORE[("Content-Addressed Artifact Store")]
  end

  CMD_BASE_MIN --> WT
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

## 5. Multi-Task DAG Rules (`P4-DEC-001 Option B`)

### 5.1. Structural DAG Invariants & `TASKS.json` v1.1 Contract
- Accepts `schema_version: "1.0"` verbatim; introduces `schema_version: "1.1"` unlocking strictly optional additive fields: `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile` (`additionalProperties: false` preserved).
- Preserves `validateDependencyGraph()` (`packages/contracts/src/validators/dag.ts:19-154`) and deterministic topological priority order `(priority ASC, topologicalIndex ASC, taskKey ASC, id ASC)`.

### 5.2. Authoritative Task Eligibility Conditions
A task `T` in `Created` (promotion) or `Ready` (claiming) is eligible if and only if **all six** hold atomically:
1. **Exact Active Immutable Spec Revision (F03):** `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === T.specRevisionId` with matching `(specRevision, snapshotHash)` and approved `spec_approvals` row.
2. **Authoritative Human-Verified Source Baseline (Universal — Including `rev-0001`):** `verifyActiveRevisionSourceBaseline(...)` returns `VERIFIED_CLEAN_BASELINE` or `VERIFIED_REMEDIATED_BASELINE` backed by an active (non-quarantined) row in `spec_revision_source_baselines` (Section 6).
3. **All Direct DAG Upstreams Releasable:** Every `U ∈ depends_on(T)` satisfies `evaluateDependencyReleaseEligibility(U, reviewGateMode).dependencyReleasable === true`.
4. **Effective Source Lineage & Unreviewed Exposure Policy (`P4-DEC-002 A`, `P4-DEC-004 A`):** `isSourceLineageCurrentlyValid(...)` evaluates `valid === true` (Section 8); under `per_task`, zero *other* tasks `P ≠ T` hold an unapproved commit on `feat/<feature-id>`.
5. **No Failed/Blocked Upstream Dependency:** Any `U ∈ depends_on(T)` in `Failed` or `Blocked` keeps `T` in `Created` with explicit diagnostics.
6. **Worktree Checkout Ownership & Concurrency-Valid Leasing:** Target slot owns (or cleanly acquires under Section 9 concurrency limits) checkout of `feat/<feature-id>`, and every committed direct upstream's current valid commit SHA is an ancestor of `HEAD`.

---

## 6. Universal Source Baseline Verification, Pre-Execution Bootstrap, Resubmission & Emergency Quarantine (`P4-DEC-005 A2`, `P4-CLOSE-F01`, `P4-CLOSE-F02`)

### 6.1. Core Principle: Every Revision Requires Explicit Human Source Baseline Verification
**Specification Approval ≠ Source Baseline Verification.** Neither a clean working tree (`git status`), nor branch creation success, nor absence of prior rejected commits, nor `spec_approvals` proves that Unity source files at Git `HEAD` are trustworthy.

Therefore, **EVERY production-enabled `spec_revision` — including `rev-0001` on brand-new features, every subsequent `rev-0002+`, AND any existing legacy Phase 3 feature/revision — MUST have an authoritative accepted baseline row in `spec_revision_source_baselines` before any production worker, build, merge, or release gate may proceed.**

### 6.2. Pre-Execution Feature Branch Bootstrap Contract (`P4-CLOSE-F01`)

**Source-Verified Dependency Cycle Resolved:**
In current source, `FixedWorktreeManager.ensureSlotInitialized()` ([manager.ts](../../packages/core/src/worktrees/manager.ts#L610-L671)) initializes slots in `--detach` mode and never creates `feat/<feature-id>`, whereas `prepareTaskOnFeatureBranch()` ([manager.ts](../../packages/core/src/worktrees/manager.ts#L680-L832)) creates `feat/<feature-id>` only *after* a task claim (`input.slot.lease.taskId`, `attemptId`, `taskRunId`). Because task claim requires an already-verified baseline, creating the feature branch inside task preparation creates an unbreakable deadlock on `rev-0001`.

**Minimal Pre-Execution Solution (Zero Production Workers, Zero Generic Bypass Flag):**
Introduce a narrowly scoped, deterministic, 0-LLM pre-execution primitive **`FixedWorktreeManager.bootstrapFeatureBranchForBaseline()`** (owned by **`P4-T03`**, composed into the evidence-bundle & minimal CLI flow in **`P4-T05`**):

> **Strict Authorization Distinction:** **Branch bootstrap is NOT production task execution.** The narrow pre-baseline allowance applies **exclusively** to `bootstrapFeatureBranchForBaseline()` (ref creation + read-only inspection) and **NEVER** authorizes task claiming, Codex/Antigravity invocation, Unity execution, artifact registration, release approval, signing, or merge into `baseBranch`. **No generic `skipBaselineVerification` flag may exist anywhere in production code.**

#### 13-Step Pre-Execution Bootstrap Lifecycle
1. Verify project, feature (`features.git_branch = feat/<feature-id>`), and repository configuration (`repoRoot`, `baseBranch`).
2. Verify active immutable `spec_revision` (`features.active_spec_revision_id === specRevisionId`, F03).
3. Verify approved `spec_approvals` row independently of source baseline approval.
4. Resolve intended trusted origin ref: `originCommitSha = git rev-parse --verify <baseBranch>^{commit}` and `originTreeSha = git rev-parse --verify <baseBranch>^{tree}` (or operator-supplied explicit `--origin-ref` verified to match).
5. Acquire temporary fenced `feature_branch` lease (`resource_type = 'feature_branch'`, `resource_key = '<projectId>:<featureRecordId>'`, `holder_id = bootstrap-<uuid>`, `task_id = NULL`, `attempt_id = NULL` — already nullable in [0001_initial_factory_schema.sql](../../migrations/0001_initial_factory_schema.sql#L354-L355)! Respects `globalMaxConcurrency` with zero bypass; fails closed if `recovery_blocked` or capacity full).
6. Inspect live `git worktree list --porcelain` (`parseWorktreeListPorcelain`, `git-runner.ts:252-301`):
   - If `feat/<feature-id>` is checked out in the **primary repository** → fail closed (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`; primary repo checkout is NEVER modified automatically!).
   - If `feat/<feature-id>` is checked out in a secondary worktree (`slot-1`/`slot-2`) → verify no holding slot lease, no active Unity, and clean `git status`; never create duplicate checkout ownership or delete dirty worktrees!
7. **Create or Locate `feat/<feature-id>` Without Modifying Primary Repo Checkout or Running Any Worker:**
   - If `refs/heads/feat/<feature-id>` does **NOT** exist: run pure ref creation **`git branch feat/<feature-id> <originCommitSha>`** (creates branch ref directly in Git object store without modifying any working tree or primary repo checkout!).
   - If `refs/heads/feat/<feature-id>` **ALREADY** exists: resolve its exact `branchCommitSha` (`^{commit}`) and `branchTreeSha` (`^{tree}`). If it matches expected `originCommitSha`/`originTreeSha` → idempotent locate (`created: false`); if it points to an unexpected commit/tree → fail closed (`WT_BOOTSTRAP_BRANCH_DIVERGED`; NEVER reset, rebase, or overwrite an existing branch!).
8. Verify exact branch identity, `commitSha`, `treeSha`, and non-conflicting checkout ownership via live `git worktree list --porcelain`.
9. Inspect applicable Unity source scope (tree listing / diff against `baseBranch`) and emit a deterministic human-inspectable **Source Baseline Evidence Bundle** (`featureId`, `specRevision`, `snapshotHash`, `featureBranch`, `baselineCommitSha`, `baselineTreeSha`, `originBaseRef`, `originCommitSha`, `originTreeSha`).
10. Record immutable `audit_events (event_type = 'worktree.feature_branch_bootstrapped')`.
11. Release temporary `feature_branch` bootstrap lease ONLY after clean completion (on crash, lease expires to `recovery_blocked`, recovered idempotently by `WorkflowRecoveryService`).
12. **Human Source Baseline Verification (Separate Explicit Action):** Human inspects the evidence bundle and runs `factory spec verify-baseline --decision verify|reject` (`P4-T05`) → persists accepted baseline in `spec_revision_source_baselines` (A2) or immutable rejection in `audit_events`.
13. **Task Scheduling Unlocked:** Only AFTER step 12 persists an accepted, non-quarantined row in `spec_revision_source_baselines` does `DagScheduler` / `FeatureWorkflowRunner` permit task execution!

#### Twelve Mandatory Pre-Execution Bootstrap Scenarios (`P4-CLOSE-F01`)
| # | Scenario | Exact Deterministic Outcome |
|---|---|---|
| 1 | `rev-0001`, `feat/<feature-id>` does not exist | Pure ref creation `git branch feat/<feature-id> <originCommitSha>` under fenced `feature_branch` lease → emits evidence bundle → task scheduling stays `UNVERIFIED_BASELINE` until human verifies! |
| 2 | `rev-0001`, branch exists and matches expected trusted origin | Idempotent locate (`created: false`) → verifies exact `(commitSha, treeSha)` → emits evidence bundle; zero mutation. |
| 3 | Branch exists but points to unexpected commit/tree | **Fails closed (`WT_BOOTSTRAP_BRANCH_DIVERGED`)** — never resets, rebases, or overwrites existing branch! |
| 4 | Branch checked out in primary repository | **Fails closed (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`)** — primary repo checkout untouched. |
| 5 | Branch checked out in secondary worktree (`slot-1`/`slot-2`) | Inspects live porcelain; fails closed if slot holds active/recovery lease, active Unity, or dirty files; if clean & unleased and commit/tree matches, emits evidence bundle without creating duplicate checkout. |
| 6 | Bootstrap crashes after `git branch` creation before lease release | Temporary `feature_branch` lease expires → `recovery_blocked`; `WorkflowRecoveryService` verifies PID dead, clears lease cleanly; retry hits Scenario #2 idempotently! |
| 7 | Bootstrap retries with identical inputs (`same expected origin`) | Idempotent no-op (`created: false, matchedExisting: true`); produces identical evidence bundle. |
| 8 | Bootstrap retries with conflicting origin SHA | **Fails closed (`WT_BOOTSTRAP_BRANCH_DIVERGED`)** — existing branch differs from newly supplied origin SHA. |
| 9 | Source baseline inspection succeeds, but human rejects proposal | Immutable `spec_revision.source_baseline_rejected` recorded in `audit_events`; scheduling remains `UNVERIFIED_BASELINE`; operator can commit fix and resubmit corrected proposal. |
| 10 | Human verifies trusted baseline (`spec_revision_source_baselines` inserted) | `verifyActiveRevisionSourceBaseline()` returns `VERIFIED_CLEAN_BASELINE`; task scheduling & `FeatureWorkflowRunner` become eligible! |
| 11 | Two concurrent bootstrap attempts for the same feature | Serialized by `feature_branch` exclusive lease (`uq_resource_leases_one_holding_per_resource`); winner provisions branch, loser receives deterministic `SCH_SLOT_CONFLICT` (`slots_busy`). |
| 12 | Bootstrap blocked by `globalMaxConcurrency` or `recovery_blocked` lease | **Fails closed** (`slots_busy` / `blocked_for_recovery`) — never bypasses concurrency ceiling or clears blocked leases! |

### 6.3. Mandatory Initial, Subsequent & Legacy Baseline Verdicts

| Scenario | Deterministic `verifyActiveRevisionSourceBaseline` Verdict | Permits Execution? |
|---|---|---|
| **New feature, approved `rev-0001`, branch bootstrapped or absent, no A2 baseline row** | `UNVERIFIED_BASELINE` | **NO (FAIL CLOSED)** |
| **New feature, human-verified exact `(commitSha, treeSha)` in `spec_revision_source_baselines`** | `VERIFIED_CLEAN_BASELINE` | **YES** |
| **Accepted baseline exists, but live `HEAD^{tree}` or `HEAD^{commit}` differs (or unaccounted commit appended)** | `SOURCE_IDENTITY_MISMATCH` | **NO (FAIL CLOSED)** |
| **Existing feature whose superseded revision had rejected/invalidated commits (`C1`/`C2`), `HEAD` still at `C2`** | `CONTAMINATED_BASELINE` / `UNVERIFIED_BASELINE` | **NO (FAIL CLOSED)** — requires human-verified clean base or remediation commit `C_rem` (`VERIFIED_REMEDIATED_BASELINE`) |
| **Existing feature with legacy Phase 3 data (no A2 row)** | `UNVERIFIED_BASELINE` | **NO (FAIL CLOSED)** until separately human-verified (zero automatic backfill; zero synthetic approvals!) |
| **Accepted baseline quarantined via `spec_revision.source_baseline_invalidated`** | `INVALIDATED_BASELINE` | **NO (FAIL CLOSED)** — recovery requires new immutable `spec_revision` + fresh verified baseline |
| **Only a superseded revision's baseline record exists, or `HEAD` does not descend from `baseline_commit_sha`** | `STALE_BASELINE` | **NO (FAIL CLOSED)** |

### 6.4. Existing Phase 3 Data Compatibility & Rollout Preflight
- **Zero Automatic Backfill & Zero Synthetic Approvals:** Future `migrations/0009` starts empty; historical Phase 3 `Completed` records remain readable in `factory status` (Model A read-only) unchanged.
- **Read-Only Preflight & Human Cutover:** Operators run `factory spec verify-baseline --preflight-all` (`P4-T14`) / `--diagnose` (`P4-T05`) to list active revisions lacking A2 baselines and verify each explicitly. Any unverified legacy revision fails closed (`UNVERIFIED_BASELINE`).

### 6.5. Rejected Baseline Proposal Resubmission
Strictly separates three lifecycle records:
1. **Baseline Proposal (Ephemeral):** Inspected `(commitSha, treeSha, method, diff)` outside DB transactions.
2. **Human Baseline Rejection (Immutable `audit_events` ONLY):** `event_type = 'spec_revision.source_baseline_rejected'` — **NEVER inserts into `spec_revision_source_baselines`**, so it NEVER consumes `UNIQUE (spec_revision_id)`.
3. **Accepted Verified Baseline (Immutable `spec_revision_source_baselines`):** Inserted ONLY on explicit human acceptance (`UNIQUE (spec_revision_id)` + `UNIQUE (idempotency_key)` + `trg_spec_revision_source_baselines_immutable`).
- Rejected `C1` followed by corrected `C2` (new `idempotency_key`) succeeds while preserving `C1` rejection history; re-submitting identical rejected `(C1, C1^{tree})` fails closed (`WF_BASELINE_PROPOSAL_ALREADY_REJECTED`); exact replay returns `{ idempotentReplay: true }`; conflicting `idempotency_key` reuse fails closed (`WF_BASELINE_CONFLICTING_DECISION`); concurrent approvals serialize via `T2/T3(U)` + `UNIQUE (spec_revision_id)`.

### 6.6. Emergency Baseline Quarantine & Safe Invalidation Contract (`P4-CLOSE-F02`)

**Safety Defect Resolved:** Blocking `factory spec invalidate-baseline` while tasks are `Running`/`Static Check` or holding leases prevented operators from immediately revoking a compromised baseline during active execution.

**Decoupled Two-Operation Contract:**

#### Operation A — Immediate Authorization Revocation / Quarantine (Short Authoritative DB Tx — NEVER Blocked by Active Workers or Holding Leases!)
1. Verify human actor (`assertHumanReviewActor`), exact `(projectId, featureRecordId, specRevisionId, baselineId)`, non-empty `reason`, and `idempotencyKey`.
2. Open a **short** PostgreSQL transaction strictly in canonical lock order:
   **`T2 features(U) -> T3 spec_revisions(U) -> T4a spec_approvals(S) -> T4b spec_revision_source_baselines(S) -> T9 audit_events(I)`**
   *(Does NOT wait for worker/Unity/Git termination and does NOT require `T5 tasks` or `T7 leases` to be idle!)*
3. Check exact idempotency replay (`same idempotencyKey + identical (baselineId, actor, reason)` → `{ idempotentReplay: true }`; conflicting reuse of `idempotencyKey` → `WF_BASELINE_CONFLICTING_DECISION`; duplicate quarantine with a new `idempotencyKey` appends immutable corroborating audit event and keeps status `INVALIDATED_BASELINE`).
4. Persist immutable `audit_events` (`event_type = 'spec_revision.source_baseline_invalidated'`, `actor = humanActor`, `payload_json: { baseline_id, spec_revision_id, baseline_commit_sha, baseline_tree_sha, reason, idempotency_key, quarantined_at }`) — **NEVER mutates `spec_revision_source_baselines`!**
5. Commit short DB tx immediately → every subsequent `verifyActiveRevisionSourceBaseline()` call returns **`INVALIDATED_BASELINE`**!

#### Operation B — Asynchronous Supervised Worker Cancellation, Worktree Isolation & Task Reconciliation
1. Immediately after Operation A commits, signal active local workers/Unity/Git subprocesses for supervised cancellation (heartbeat/abort signal + Windows `taskkill /T /F` where local).
2. **Active Task & Lease Safety:** Operation A does NOT forcibly rewrite a running task's state inside the quarantine transaction and does NOT prematurely release active leases!
   - Any active worker that finishes a step hits its very next authoritative DB boundary (`startClaimedTask`, `completeStaticCheckPass`, `recordVerifiedBuildAndArtifact`), which locks `T2..T4b`, observes **`INVALIDATED_BASELINE`**, rejects success (`WF_BASELINE_INVALIDATED`), preserves historical attempt provenance, and transitions uncertain worktree leases to **`recovery_blocked`** (never releasing a dirty/active slot!).
   - If cancellation fails or a worker/Unity/Git PID stays alive, leases remain `recovery_blocked` until `WorkflowRecoveryService` verifies PIDs dead (or operator runs `factory lease clear`) and reconciles uncommitted worktree edits safely.
3. **External-I/O Honesty Boundary:** Quarantine cannot physically reverse an OS filesystem write or external signing command that already completed on disk; instead, Phase C post-op transactional revalidation locks `T2..T4b`, detects `INVALIDATED_BASELINE`, **rolls back the DB `signing_events(PASS)` / `worktree.feature_merged` commit**, unlinks unpromoted temp signed files via `unlinkRegularFileIfIdentityMatches`, and requires operator inspection!

#### Interaction Matrix: Emergency Quarantine vs. All 10 Control Plane Operations
| Operation | Behavior When Quarantine Committed Before / During Operation |
|---|---|
| **`scheduleNextTask`** | Locks `T2..T4b`; sees `INVALIDATED_BASELINE` → blocks claim immediately (`STOPPED_ON_INVALIDATED_BASELINE`). |
| **`startClaimedTask`** | Locks `T2..T4b`; sees `INVALIDATED_BASELINE` → refuses `Ready -> Running` (`WF_BASELINE_INVALIDATED`), releases clean unused lease. |
| **`completeStaticCheckPass`** | Locks `T2..T4b`; sees `INVALIDATED_BASELINE` → refuses `Static Check -> Human Review` (`WF_BASELINE_INVALIDATED`); worktree lease transitions to `recovery_blocked` for recovery/reconciliation! |
| **`recordVerifiedBuildAndArtifact`** | Locks `T2..T4b`; sees `INVALIDATED_BASELINE` → refuses build/artifact promotion (`WF_BASELINE_INVALIDATED`); unpromoted file never enters `product_artifacts`. |
| **`approveTaskInHumanReview`** | Locks `T2..T4b`; sees `INVALIDATED_BASELINE` → refuses `Human Review -> Completed` (`WF_BASELINE_INVALIDATED`) so compromised outputs cannot be approved! |
| **`approveSpecRevision`** | Approving a **new** immutable `spec_revision` (`rev-next`) succeeds ONLY once prior active tasks/leases are reconciled/cleared (`WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH` preserved), cleanly transitioning prior non-terminal tasks to `Blocked`; `rev-next` then requires its own fresh verified baseline! |
| **`mergeFeatureBranchIntoBase`** | Phase A & Phase C lock `T2..T4b`; sees `INVALIDATED_BASELINE` → refuses merge (`WF_BASELINE_INVALIDATED`); if quarantine occurred during Phase B external `git merge`, Phase C rolls back DB audit and flags operator inspection. |
| **`handleReleaseApproveCommand`** | Locks `T2..T4b`; sees `INVALIDATED_BASELINE` → refuses release approval (`REL_BASELINE_INVALIDATED`). |
| **`handleReleaseSignCommand`** | Phase A & Phase C lock `T2..T4b`; if quarantine occurred during Phase B external `apksigner`, Phase C rolls back `signing_events(PASS)` + unlinks temp signed artifact via `unlinkRegularFileIfIdentityMatches`! |
| **`WorkflowRecoveryService`** | Verifies worker/Unity/Git PIDs dead, preserves `.recovery-diffs/`, rolls back uncommitted worktree edits under fenced recovery lease, blocks abandoned tasks (`Blocked`), and clears `recovery_blocked` leases cleanly. |

#### Fifteen Mandatory Emergency Quarantine Failure Scenarios (`P4-CLOSE-F02`)
| # | Scenario | Baseline Status | Task State | Lease State | Worktree & Recovery Outcome |
|---|---|---|---|---|---|
| 1 | Quarantine when no worker is active | `INVALIDATED_BASELINE` | Unchanged (`Created`/`Ready`/`Human Review`) | None | Clean; all new claims/approvals/builds blocked until new `spec_revision` + fresh baseline. |
| 2 | Quarantine during a `Running` task | `INVALIDATED_BASELINE` | Stays `Running` until cancelled/boundary hit → `Failed -> Blocked` | Active → `recovery_blocked` on boundary/expiry | Cancellation signaled; worker cannot enter `Static Check` or `Human Review`; `WorkflowRecoveryService` cleans up after confirmed PID exit. |
| 3 | Quarantine during `Static Check` | `INVALIDATED_BASELINE` | `completeStaticCheckPass` fails (`WF_BASELINE_INVALIDATED`) → `Blocked` | `recovery_blocked` (never released dirty) | No `Human Review` promotion; recovery reconciles or rolls back uncommitted worktree after Unity exit. |
| 4 | Quarantine while Unity.exe is executing | `INVALIDATED_BASELINE` | Blocked after Unity exits | `recovery_blocked` while Unity alive | Quarantine DB record commits immediately; worktree untouched while Unity alive (`#assertNoActiveUnity`). |
| 5 | Quarantine during active Git subprocess | `INVALIDATED_BASELINE` | Blocked after Git exit | `recovery_blocked` until Git PID confirmed dead | Supervised `taskkill /T /F` + PID exit wait → `WorkflowRecoveryService` runs idempotent cleanup. |
| 6 | Quarantine during build artifact registration | `INVALIDATED_BASELINE` | Build attempt fails (`WF_BASELINE_INVALIDATED`) → `Blocked` | `recovery_blocked` / conditional release if tree clean | `recordVerifiedBuildAndArtifact` rolls back; zero compromised artifact persisted. |
| 7 | Quarantine while release approval is pending | `INVALIDATED_BASELINE` | Unchanged | None | `factory release approve` fails closed (`REL_BASELINE_INVALIDATED`). |
| 8 | Quarantine during external signing (`apksigner`) | `INVALIDATED_BASELINE` | Unchanged | None | Phase C locks `T2..T4b`, rolls back `signing_events(PASS)`, unlinks temp signed file via `unlinkRegularFileIfIdentityMatches`; operator inspects if any external output persisted. |
| 9 | Worker crashes after quarantine | `INVALIDATED_BASELINE` | Stuck `Running` → `WorkflowRecoveryService` marks `Blocked` | Expires → `recovery_blocked` | Recovery verifies PID/Unity/Git dead, preserves `.recovery-diffs/`, rolls back clean, clears lease. |
| 10 | Duplicate identical quarantine request (`same idempotencyKey`) | `INVALIDATED_BASELINE` | Unchanged | Unchanged | Returns `{ idempotentReplay: true }` with zero duplicate writes. |
| 11 | Conflicting quarantine replay (`same idempotencyKey`, different reason/baseline/actor) | Unchanged | Unchanged | Unchanged | Fails closed (`WF_BASELINE_CONFLICTING_DECISION`). |
| 12 | Quarantine audit persistence fails (DB error) | Still previous state until persisted | Unchanged | Unchanged | Fails loud (`DB_TRANSACTION_FAILED`); caller MUST retry — never reports silent quarantine success! |
| 13 | Quarantine commits, but worker cancellation signal fails | `INVALIDATED_BASELINE` | Worker rejected at next DB boundary → `Blocked` | Kept `recovery_blocked` (never released!) | Authoritative DB quarantine still protects all gates; operator / recovery handles lingering process. |
| 14 | Lease expires before worker terminates after quarantine | `INVALIDATED_BASELINE` | Reconciled `Blocked` after confirmed exit | `recovery_blocked` (`sweepExpiredLeases`) | Slot stays strictly locked out until PID/Unity/Git exit proven (`SCH_UNSAFE_RECOVERY` while alive). |
| 15 | Subsequent new `spec_revision` receives separately verified clean/remediated baseline | `VERIFIED_CLEAN_BASELINE` / `VERIFIED_REMEDIATED_BASELINE` (on `rev-next`) | Fresh `rev-next` tasks eligible | Normal scheduling | Old compromised revision remains permanently quarantined; `rev-next` runs cleanly on verified baseline. |

---

## 7. Future Additive Migration `0009` Design Specification (`P4-DEC-005 Option A2` — Design Only)

> **STRICT AUTHORIZATION BOUNDARY:** This section is a **design specification only**. Creating `migrations/0009_*.sql` or executing it against any PostgreSQL instance is **NOT AUTHORIZED** during `P4-DESIGN-CLOSE-002` and requires separate explicit Human System Owner implementation and deployment authorization.  
> **Scope Isolation:** `P4-DEC-003 Option B` (`Blocked -> Ready`) was **NOT approved**. Migration `0009` is strictly for immutable source baseline persistence and **MUST NOT** modify `tasks.current_state` constraints or `ALLOWED_TASK_TRANSITIONS`.

### 7.1. Source-Verified PostgreSQL Candidate Key Audit (`migrations/0001`–`0008`)
Verified directly from [0001_initial_factory_schema.sql](../../migrations/0001_initial_factory_schema.sql#L16-L88) and [0004_spec_revision_governance.sql](../../migrations/0004_spec_revision_governance.sql#L18-L29):
- `projects(id)` — **EXISTS** (`0001:17`, PRIMARY KEY).
- `features(id)` — **EXISTS** (`0001:33`, PRIMARY KEY).
- `spec_revisions (id, spec_revision, snapshot_hash)` — **EXISTS** (`0001:70`, `uq_spec_revisions_id_rev_hash`).
- `spec_revisions (feature_record_id, id)` — **EXISTS** (`0004:19-20`, `uq_spec_revisions_feature_id_pair`).
- **Not Present Today (Verified):** Neither `features (project_id, id)` nor `spec_revisions (project_id, feature_record_id, id, spec_revision, snapshot_hash)` exists as a unique constraint in `0001`–`0008`. Therefore, migration `0009` enforces exact revision/feature binding via the **two already-existing composite FKs** (`uq_spec_revisions_id_rev_hash` + `uq_spec_revisions_feature_id_pair`) **AND** enforces `(project_id, feature_record_id, feature_branch)` ownership + approved-spec preconditions via a `BEFORE INSERT` trigger `trg_source_baselines_validate_integrity` matching `migrations/0006`–`0008` (requiring zero schema alterations to existing tables).

### 7.2. Exact Target Schema Specification (`migrations/0009_spec_revision_source_baselines.sql`)

| Element | Exact Specification |
|---|---|
| **Table Name** | `spec_revision_source_baselines` *(stores accepted verified baselines ONLY; rejected proposals and emergency quarantines reside in immutable `audit_events`)* |
| **Columns** | `id UUID PRIMARY KEY` <br>`project_id UUID NOT NULL REFERENCES projects(id) ON DELETE RESTRICT` <br>`feature_record_id UUID NOT NULL REFERENCES features(id) ON DELETE RESTRICT` <br>`spec_revision_id UUID NOT NULL` <br>`spec_revision TEXT NOT NULL` <br>`snapshot_hash CHAR(64) NOT NULL` <br>`feature_branch TEXT NOT NULL` <br>`baseline_commit_sha CHAR(40) NOT NULL` <br>`baseline_tree_sha CHAR(40) NOT NULL` <br>`verification_method TEXT NOT NULL` <br>`remediation_summary TEXT` <br>`resolved_invalidation_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb` <br>`actor TEXT NOT NULL` <br>`idempotency_key TEXT NOT NULL` <br>`verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| **Foreign Keys (Verified Existing Candidate Keys)** | `fk_source_baselines_exact_revision`: `FOREIGN KEY (spec_revision_id, spec_revision, snapshot_hash) REFERENCES spec_revisions (id, spec_revision, snapshot_hash) ON DELETE RESTRICT` *(existing `uq_spec_revisions_id_rev_hash`, `0001:70`)* <br>`fk_source_baselines_feature_revision`: `FOREIGN KEY (feature_record_id, spec_revision_id) REFERENCES spec_revisions (feature_record_id, id) ON DELETE RESTRICT` *(existing `uq_spec_revisions_feature_id_pair`, `0004:19-20`)* |
| **Unique Constraints / Indexes** | `uq_source_baselines_one_verified_per_revision`: `UNIQUE (spec_revision_id)` <br>`uq_source_baselines_idempotency_key`: `UNIQUE (idempotency_key)` <br>`idx_source_baselines_feature_verified`: `INDEX (feature_record_id, verified_at DESC)` |
| **CHECK Constraints** | `chk_source_baselines_snapshot_sha256`: `snapshot_hash ~ '^[a-f0-9]{64}$'` <br>`chk_source_baselines_commit_sha`: `baseline_commit_sha ~ '^[a-f0-9]{40}$'` <br>`chk_source_baselines_tree_sha`: `baseline_tree_sha ~ '^[a-f0-9]{40}$'` <br>`chk_source_baselines_branch_nonempty`: `LENGTH(TRIM(feature_branch)) > 0` <br>`chk_source_baselines_method`: `verification_method IN ('verified_clean_base', 'verified_remediation_commit')` <br>`chk_source_baselines_remediation_summary`: `verification_method <> 'verified_remediation_commit' OR (remediation_summary IS NOT NULL AND LENGTH(TRIM(remediation_summary)) > 0)` <br>`chk_source_baselines_resolved_array`: `jsonb_typeof(resolved_invalidation_ids_json) = 'array'` <br>`chk_source_baselines_human_actor`: `LENGTH(TRIM(actor)) > 0 AND LOWER(TRIM(actor)) NOT IN ('ai', 'llm', 'bot', 'agent', 'codex', 'antigravity', 'system', 'auto')` <br>`chk_source_baselines_idempotency_nonempty`: `LENGTH(TRIM(idempotency_key)) > 0` |
| **Integrity Trigger (`BEFORE INSERT`)** | `factory_validate_source_baseline()` (`trg_source_baselines_validate_integrity`): locks `features FOR SHARE` (T2) and `spec_revisions FOR SHARE` (T3) — strictly re-entrant with callers holding `T2/T3(U)`! Verifies `v_feature.project_id = NEW.project_id`, `v_revision.project_id = NEW.project_id`, `v_feature.git_branch = NEW.feature_branch`, AND verifies an approved `spec_approvals` row exists (`decision = 'approved'`, zero `'rejected'`) for `NEW.spec_revision_id` (SQLSTATE `23514` on violation). |
| **Immutability Trigger (`BEFORE UPDATE OR DELETE`)** | `trg_spec_revision_source_baselines_immutable`: `BEFORE UPDATE OR DELETE ON spec_revision_source_baselines FOR EACH ROW EXECUTE FUNCTION factory_prevent_mutation();` *(existing `factory_prevent_mutation()`, `0001:5-13`, SQLSTATE `55000`)* |

### 7.3. Lock Ordering, Ownership & Rollout Gates
- **Canonical Tier Placement (`Tier 4b`):** Immediately after `T4a spec_approvals`, strictly before `T5 tasks`.
- **Task Ownership:** Owned by **`P4-T05`** (coordinating `Tier 4b` lock ordering with **`P4-T02`**).
- **Four Separate Authorization Gates:** (1) creating migration `0009` SQL, (2) applying to disposable local test DB for Tier B verification (`P4-CLOSE-V01`), (3) executing Tier B PostgreSQL integration tests, and (4) deploying migration `0009` to any persistent database after read-only preflight.

---

## 8. Effective Source Lineage & Forward-Rework Remediation (`P4-DEC-002 Option A`)

### 8.1. Logical DAG Dependencies vs. Raw Git Ancestry vs. Effective Source Lineage
1. **Logical DAG Dependency (`depends_on`):** Declared in `TASKS.json`, persisted in `task_dependencies`.
2. **Raw Git Ancestry (`git merge-base --is-ancestor C_u C_x`):** Used by `findGitAncestryDescendants()` during rejection discovery to catch DAG-independent tasks (`T02`, `C2`) committed on top of rejected `C1`.
3. **Effective Source Lineage (`isSourceLineageCurrentlyValid`):** Attempt-level, baseline-aware, and remediation-aware validity predicate preventing permanent raw-ancestry false positives on append-only forward-rework commits (`C0 -> C1 [rejected] -> C2 [contaminated] -> C3 [T01 rework] -> C4 [T02 re-exec]`).

### 8.2. Deterministic Validity Predicate (`isSourceLineageCurrentlyValid`)
1. **Active Spec Revision & Authoritative Baseline (`F03`, Section 6):** `targetContext.specRevisionId === activeRevision.id` AND `verifyActiveRevisionSourceBaseline(...) ∈ {VERIFIED_CLEAN_BASELINE, VERIFIED_REMEDIATED_BASELINE}` backed by a non-quarantined row in `spec_revision_source_baselines`. Superseded-revision outputs are permanently `STALE_SUPERSEDED_REVISION`.
2. **Permanent Attempt & Artifact Immutability:** Any manifest or `product_artifacts` row bound to a rejected attempt (`C1`) or an invalidated attempt (`C2` in `task.invalidated_by_upstream_rework`) is **PERMANENTLY INVALIDATED** — appending `C3`/`C4` or switching to `rev-0002` NEVER revalidates `C1` or `C2`.
3. **Scoped Self-Remediation Exception:** When executing task `U`'s OWN `rework` attempt (or `compile_retry` inside `U`'s rework cycle), `U`'s own rejected commit(s) (`C1`) in `HEAD` ancestry are permitted strictly for `U`; never unlocks any other task `D ≠ U`.
4. **Effective Remediation Boundary for Other Tasks & Builds:** For any active-revision rejected attempt `R` of `U ≠ target.taskId` ancestral to `targetSha`, `R` is **REMEDIATED** iff `U`'s latest attempt `S` (`S.attemptNumber > R.attemptNumber`) has: (a) `S.commitSha = C_rem` with `C1 -> C_rem -> targetSha`, (b) `S` itself not rejected/invalidated/failed/blocked, (c) `staticCheckStatus === 'pass'`, AND (d) under `per_task`, `U.currentState === 'Completed'` (explicit human approval); under `milestone_only`, `Completed` if milestone/end-of-feature else `Human Review | Completed` with `staticCheckStatus === 'pass'`.
5. **Direct DAG Ancestry & Post-Baseline Accounting:** Every direct DAG upstream's valid commit SHA MUST be ancestral to `targetSha`, and every commit after `baseline_commit_sha` MUST correspond to a valid active-revision task attempt.
6. **Release Gate Provenance:** `factory release approve` / `factory release sign` require verified non-quarantined A2 baseline, `isSourceLineageCurrentlyValid(artifact) === true`, zero unresolved contamination, and locked Model A `eligibleForCompletion === true`.

---

## 9. Concurrency-Aware Worktree Affinity, Feature Branch Handoff & Runner Operational Readiness (`P4-DEC-004 A`, `P4-CLOSE-F03`)

### 9.1. Source-Verified Lease Admission Accounting
Verified in [leases.ts](../../packages/core/src/scheduler/leases.ts#L51-L232) and [telemetry-leases.ts](../../packages/core/src/repositories/telemetry-leases.ts#L566-L681): `globalMaxConcurrency` (default `1`) is enforced globally across projects per `resource_type` (`unity_editor`, `worktree_slot`, `feature_branch`); both `'active'` and `'recovery_blocked'` rows count toward capacity; two simultaneous `feature_branch` leases CANNOT coexist at limit `1`; bypassing `globalMaxConcurrency` is strictly forbidden.

### 9.2. Concurrency-Aware Handoff Rules (Live `git worktree list --porcelain` Ground Truth)
1. **Rule 1 (Primary Repo Conflict):** `feat/<feature-id>` checked out in primary repo → fail closed `WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`.
2. **Rule 2 (Sticky Affinity — Default Path, Limits `1` & `2`):** `feat/<feature-id>` on idle `slot-k` → pin `slot-k`, acquire `(L_slot_k, L_branch)` atomically (`1/1` each). Warm `Library/` preserved. `active` → `slots_busy`; `recovery_blocked` → `blocked_for_recovery`.
3. **Rule 3 (Unowned Branch Onto Free Detached Slot — Limits `1` & `2`):** Acquire `(L_slot_k, L_branch)` atomically and switch detached `slot-k` to `feat/<feature-id>`.
4. **Rule 4A (Transfer `B` From Idle `slot-old` to Free Detached `slot-new` — Limits `1` & `2`, Peak = `1` Branch Lease):** Tx 1 acquires continuous `L_branch` + `L_slot_old` → supervised clean/no-Unity `git switch --detach HEAD` → Tx 2 atomically swaps `releaseLease(L_slot_old)` + `acquireSlotLease(L_slot_new)` while `L_branch` stays continuously active → supervised `git switch B` → pass live `(L_slot_new, L_branch)` directly into `startClaimedTask()`.
5. **Rule 4B (Unowned `B` Displacing Idle Unleased `B_other` on Free `slot-k` — Limits `1` & `2`, Peak = `1` Branch Lease):** Tx 1 acquires `L_slot_k` + `L_branch_other` → supervised clean/no-Unity detach → Tx 2 atomically swaps `releaseLease(L_branch_other)` + `acquireSlotLease(L_branch)` while `L_slot_k` stays continuously active → switch to `B`.
6. **Rule 4C (Simultaneous 2-Branch Displacement):** **Deterministically refused** (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`) at `globalMaxConcurrency = 1`; permitted only at `globalMaxConcurrency >= 2` when `holding('feature_branch') + 2 <= globalMaxConcurrency` (`ORDER BY resource_key ASC`).

### 9.3. `FeatureWorkflowRunner` Operational Readiness & Delivery Order (`P4-CLOSE-F03` — Option A Selected)
To eliminate any Stage 4-to-Stage 5 operational gap without inventing new task IDs:
- **Minimal Human Baseline & Emergency Quarantine CLI Delivered in `P4-T05` (Stage 2):** `P4-T05` delivers not only A2 persistence and baseline verification core, but also the **minimum safe human-operated CLI commands**: `factory spec bootstrap-baseline`, `factory spec verify-baseline --diagnose` / `--decision verify|reject`, and `factory spec invalidate-baseline` (essential emergency quarantine revocation).
- **Advanced Operator Ergonomics Retained in `P4-T14` (Stage 5):** Bulk `--preflight-all`, extended mismatch diagnostics, `factory recover`, `factory review --confirm-cascade-fingerprint`, `factory lease clear`, `factory worktree rollback`, and `factory feature merge`.
- **Fail-Closed Runner Operational Activation Gate in `P4-T11` (Stage 4b):** Explicitly distinguishes *code implementation completion* from *operational activation readiness*. Before starting any feature cycle, `FeatureWorkflowRunner` MUST verify all four operational prerequisites and fail closed if any is absent:
  1. `spec_revision_source_baselines` schema (migration `0009`) is present and readable (`WF_BASELINE_SCHEMA_UNAVAILABLE`).
  2. Feature branch `feat/<feature-id>` has been bootstrapped (`WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED`).
  3. Active `spec_revision` has a verified, non-quarantined A2 baseline (`STOPPED_ON_UNVERIFIED_SOURCE_BASELINE` / `STOPPED_ON_INVALIDATED_BASELINE`).
  4. Emergency quarantine and supervised cancellation ports (`P4-T05` + `P4-T06`) and provider preflight (`P4-T12`) are wired.
- **Stop Policy (`P4-DEC-004 Option A`):** Under `per_task`, stops immediately on the first `Human Review` (`STOPPED_AWAITING_HUMAN_REVIEW`) whenever any committed task on `feat/<feature-id>` is unapproved; under `milestone_only`, continues non-milestone tasks until milestone/end-of-feature/contamination/rework/block/recovery/provider boundaries.

---

## 10. Human Review & Cascading Invalidation Authorization (`P4-DEC-003 Option A` Locked)

- **Exact Idempotent Replay:** `approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview` enforce exact replay over `(projectId, featureRecordId, specRevisionId, taskId, attemptId, decision, actor, humanFeedback, authorizedImpactFingerprint)`.
- **Quarantine Interaction (`P4-CLOSE-F02`):** `approveTaskInHumanReview` fails closed (`WF_BASELINE_INVALIDATED`) if the active baseline has been quarantined; `rejectTaskForRework` remains strictly bound to `T2..T4b` checks.
- **Locked `P4-DEC-003 Option A` Protocol (Options B & C Excluded):**
  1. Stage 1 dry-run fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) returning exact `Contaminated_Set(U)` and canonical SHA-256 `impactFingerprint`.
  2. Stage 2 confirms `--confirm-cascade-fingerprint <sha256>` inside strict `T2..T6 -> T7` locking (Section 12.2): records **strictly ONE** human `review_actions (decision = 'rework')` on `U` (**zero fabricated `review_actions` on contaminated tasks**); deterministically transitions contaminated `Human Review`/`Failed` tasks to terminal **`Blocked`** via `audit_events (task.invalidated_by_upstream_rework)`.
  3. Recovery requires creating & human-approving a new immutable `spec_revision` + explicit human source baseline verification in `spec_revision_source_baselines`.

---

## 11. Supervised Fenced Rollback & Workflow Recovery (`P4-F03`, `P4-V02-F03`, `P4-CLOSE-F02`)

- **External `.recovery-diffs/` Isolation:** `FixedWorktreeManager` constructor canonicalizes (`realpathSync.native`) `recoveryDiffsDir` and rejects any path overlapping `slotPath` or `repoRoot` (`WT_RECOVERY_DIR_INSIDE_WORKTREE`; default `<worktreesRoot>/.recovery-diffs`). Diff + manifest are written, `fsync`ed, and SHA-256 verified BEFORE `git reset --hard`.
- **Supervised Git Subprocess (`SupervisedGitProcessRunner`):** `spawn()` with `childPid`, wall-clock timeout, heartbeat `AbortSignal`, Windows `taskkill /PID <pid> /T /F`, and `isLocalPidAlive(childPid)` exit confirmation (`AbortSignal` alone does NOT guarantee OS termination).
- **Conditional Lease Disposition (No Unconditional `finally` Release):** Offline `rollbackFailedTaskToBeforeRef()` (`#assertNoHoldingLeases`) preserved unchanged. Automated `rollbackFailedTaskUnderFencedLease()` releases `L_slot + L_branch` ONLY after clean verification + zero live Git/Unity PIDs + `Failed -> Ready` persistence; on ANY uncertainty (including post-quarantine abort), keeps leases **`recovery_blocked`** and forces `Failed -> Blocked`.
- **`WorkflowRecoveryService` (`P4-T06`):** Handles post-quarantine worker cancellation & dirty-worktree isolation (`P4-CLOSE-F02`), interrupted bootstrap/handoff recovery (`P4-CLOSE-F01`), Git PID liveness (`WindowsWorktreeLivenessVerifier`), committed trailer reconciliation (`reconcileCommittedTaskSha`), and idempotent fenced rollback + `Blocked` (never auto-retrying unknown crashes).

---

## 12. Canonical PostgreSQL Lock Order & Transaction Matrix (`P4-F04`, `P4-V02-F02`, `P4-V021-R02`, `P4-CLOSE-F02`)

### 12.1. Unified 9-Tier Canonical PostgreSQL Lock Order

```text
Tier 1:  pg_advisory_xact_lock(globalConcurrencyAdvisoryLockKey)      [lease admission only]
Tier 2:  features                        (FOR UPDATE on spec/baseline/quarantine gov; FOR SHARE on workflow/claim/merge/sign)
Tier 3:  spec_revisions                  (FOR UPDATE on spec/baseline/quarantine gov; FOR SHARE on workflow/claim/build/sign)
Tier 4a: spec_approvals                  (ORDER BY id ASC; FOR SHARE / INSERT)
Tier 4b: spec_revision_source_baselines  (FOR SHARE / INSERT — strictly BEFORE T5..T7; trigger re-entrant on T2/T3/T4a!)
Tier 5:  tasks                           (ORDER BY id ASC; FOR UPDATE on mutation; FOR SHARE on dep/completion check)
Tier 6:  task_runs -> task_attempts -> review_actions (ALL T6 locks, reads, AND INSERT/UPDATE writes strictly BEFORE T7!)
Tier 7:  pg_advisory_xact_lock(project, resource_type, slot_id/key)   [lease creation only]
         -> resource_leases              (ORDER BY id ASC; FOR UPDATE / FOR SHARE / INSERT)
Tier 8:  build_records -> product_artifacts -> release_approvals -> signing_events -> publish_approvals
         (Caller MUST already hold T2..T5 FOR SHARE before INSERT so migrations/0006..0008 triggers are re-entrant!)
Tier 9:  audit_events                    (append-only INSERT; FK FOR KEY SHARE targets already-locked T2..T6 rows)
```

### 12.2. Strict `T6 -> T7` Rework & Short-Transaction Emergency Quarantine
- **`rejectTaskForRework`:** All Tier 6 locks, exact replay (`T6a`), `review_actions` INSERT (`U` only), `task_attempts` INSERT, and `tasks`/`task_runs`/`task_attempts` UPDATEs (`T6b`) execute strictly BEFORE `T7 resource_leases FOR SHARE`. Any holding lease at T7 rolls back all uncommitted T6 writes atomically.
- **`quarantineSourceBaseline` (`P4-CLOSE-F02`):** Short non-blocking transaction acquiring strictly `T2(U) -> T3(U) -> T4a(S) -> T4b(S) -> T9 audit_events(I)` — NEVER holds a DB transaction while waiting for worker/Unity/Git termination and NEVER blocks on active `T5`/`T7` state!

### 12.3. Complete 14-Operation Verified Lock-Order & External-I/O Matrix

| Operation | Verified v1.0 Lock Order (Strictly Ascending `T1..T9`, Zero Internal Exceptions) | External I/O & TOCTOU Safeguard |
|---|---|---|
| **`markTaskReady`** (`engine.ts`) | `T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5[target+upstreams ORDER BY id](U/S) -> T6(I) -> T9(I)` | None; `uq_task_attempts_one_active_per_task` |
| **`scheduleNextTask`** (`scheduler.ts`) | `T1 -> T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5[all rev tasks ORDER BY id](S) -> T6(S) -> T7[slot+branch ORDER BY key](I) -> T9(I)` | Pre-claim baseline + porcelain check; rechecked under continuous `L_branch` |
| **`startClaimedTask`** (`scheduler.ts`) | `T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5(U) -> T6(U) -> T7[slot+branch ORDER BY id](S + clock_timestamp()) -> T9(I)` | Post-lock `clock_timestamp()` + non-quarantined `T4b` recheck |
| **`approveSpecRevision`** (`spec-governance.ts`) | `T2(U) -> T3(U) -> T4a(S+I) -> T5[prior ORDER BY id](U) -> T6[prior runs/attempts ORDER BY id](U) -> T7[prior leases ORDER BY id](S) -> [updates on held T2/T5/T6] -> T9(I)` | Optional `diskArtifacts` verified pre-tx; atomic rollback on T5/T7 block |
| **`bootstrapFeatureBranchForBaseline` / `recordVerifiedSourceBaseline` / `reject` / `quarantineSourceBaseline`** *(new `P4-T03`/`P4-T05`)* | Bootstrap: 3-phase `T1 -> T7[feature_branch](I)` → pure `git branch` + porcelain → `T9(I)` → release `T7` <br>Accept: `T2(U) -> T3(U) -> T4a(S) -> T4b(S+I) -> T9(I)` <br>Reject: `T2(U) -> T3(U) -> T4a(S) -> T4b(S) -> T9[rejected audit](I)` <br>**Emergency Quarantine (`P4-CLOSE-F02`):** `T2(U) -> T3(U) -> T4a(S) -> T4b(S) -> T9[invalidated audit](I)` *(short tx, never blocked by T5/T7!)* | Git commit/tree/diff inspected outside DB tx; `trg_source_baselines_validate_integrity` re-entrant on held T2/T3/T4a; post-quarantine cancellation is async outside DB tx |
| **`approveTaskInHumanReview`** (`engine.ts`) | `T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5(U) -> T6[runs/attempts(U) + review_actions(I)] -> T9(I)` | Rejects if `T4b` quarantined; exact idempotent replay |
| **`rejectTaskForRework`** (`engine.ts`) | `T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5[all rev tasks ORDER BY id](U) -> T6[runs/attempts(U) + review_actions(I) + new rework attempt(I) + updates] -> T7[affected + branch leases ORDER BY id](S) -> T9(I)` | Pre-tx `git merge-base` + locked `impactFingerprint` + atomic rollback on T7 lease conflict |
| **`completeStaticCheckPass`** (`engine.ts`) | `T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5(U) -> T6(U) -> T7[slot+branch](S + clock_timestamp()) -> T9(I)` | Rejects if `T4b` quarantined (`WF_BASELINE_INVALIDATED`), moving lease to `recovery_blocked` |
| **`recordVerifiedBuildAndArtifact`** (`artifacts-release.ts`) | `T2(S) -> T3(S) -> T4a(S) -> T4b(S) -> T5(S) -> T6(S) -> T7[slot+branch](S + clock_timestamp()) -> T8[build + artifact](I) -> pre-commit clock_timestamp() -> T9(I)` | Pre/post-build baseline + lineage + SHA-256 verification; rejects if quarantined |
| **`rollbackFailedTaskUnderFencedLease`** (`manager.ts`, `P4-T04`) | 3-Phase: `T7(S + clock_timestamp())` → supervised Git + external `.recovery-diffs/` → `resolveFailedTask` (`T2..T7`) → conditional `T7` release OR `recovery_blocked` | Supervised Windows kill + verified PID exit; no `finally` release |
| **`reconcileCommittedTaskSha`** (`manager.ts`) | 3-Phase: recovery `T7` → `git rev-parse/log` trailer verify → `T2..T4b(S) -> T5(U) -> T6(U) -> T7(S) -> T9(I)` | Trailer CAS (`commit_sha IS NULL`, `Static Check`) |
| **`recoverBlockedLeaseWithVerifier` / `clearBlockedLeaseByOperator`** (`leases.ts`) | Single-table `T7(U WHERE status='recovery_blocked' AND fencing_token=$2) -> T9(I)` | Worker + Unity + Git child PID liveness probe |
| **`mergeFeatureBranchIntoBase`** (`manager.ts`) | 3-Phase: acquire `T7 feature_branch` + locked `T2..T5` Model A & non-quarantined A2 baseline → supervised `git merge --no-ff` (`--abort` on conflict) → locked `T2..T7` recheck + `T9(I)` → release `T7` | Post-op `T4b` recheck catches mid-merge quarantine |
| **`handleReleaseApproveCommand` / `handleReleaseSignCommand`** (`commands.ts`) | 3-Phase: locked `T2..T5` + `T8` check (Model A + active non-quarantined A2 baseline + lineage) → `O_CREAT \| O_EXCL` signing → locked `T2..T5(S) -> T8[artifacts(S) -> release_approvals(S)]` BEFORE `INSERT` → `T9(I)` | Mid-signing quarantine rolls back `signing_events(PASS)` + unlinks temp file via `unlinkRegularFileIfIdentityMatches` |

Runtime safeguards: bounded `SET LOCAL lock_timeout = '5000ms'` and max-2 bounded retry on SQLSTATE `40P01`/`55P03` **strictly for pure DB-only transactions**.

---

## 13. Computed Feature Completion, Provenance & Build Integration (`ADR P3H-001 v1.1`, `P4-DEC-006 A`)

- **Model A Preserved:** Zero `feature_finalizations` table, zero `completed_at` column, zero `factory feature finalize`, zero write paths for `features.status = 'completed'`. `checkFeatureCompletionEligibility()` defaults to `REPEATABLE READ READ ONLY` (F05).
- **Additive Contracts:** `MultiTaskNodeExtension` (`TASKS.json` v1.1), `UpstreamTaskContextPacket`, `SourceBaselineEvidenceBundle`, `SourceBaselineVerificationRecord` (`spec_revision_source_baselines`), `TaskOutputManifest`, `ReworkInvalidationAndRemediationRecords`, `FeatureOrchestrationCycleReport`, `FeatureCompletionReport` (preserving 100% of Model A + F03 JSON keys).
- **Build & iOS Provenance Parity:** Pre-build provenance enforces BOTH non-quarantined A2 baseline AND `isSourceLineageCurrentlyValid()`. `iosMetadataPort` (`runtime.ts:537,584`) threads verified 40-hex `gitCommitSha` (`P4-DEC-006 Option A`), keeping `DEFERRED_PLATFORM_UNAVAILABLE` on Windows with zero fabricated iOS PASS.

---

## 14. Representative End-to-End Workflows (Design Examples Only)

> **Design Examples Only (Not Executed):** Feature *Interactive Market Stall* (`T01` Codex Gameplay, `T02` Asset Script [DAG-independent], `T03` Antigravity UI [`depends_on: T01`], `T04` Codex + Unity Builder Scene [`milestone: true`], `T05` `ci_build` Android APK [`end_of_feature: true`]).

### 14.1. Normal `per_task` Flow With Pre-Execution `rev-0001` Bootstrap (`P4-CLOSE-F01`)
1. Human approves `rev-0001` spec (`factory spec approve` → `spec_approvals`). Attempting `factory run feature` immediately fails closed (`WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED` / `UNVERIFIED_BASELINE`).
2. Human runs `factory spec bootstrap-baseline --revision rev-0001` (`P4-T03`/`P4-T05`): under temporary fenced `feature_branch` lease, creates `feat/interactive-market-stall` from `baseBranch` (`C0`, `C0^{tree}`) via `git branch` without touching primary repo checkout or invoking any worker, and prints the evidence bundle.
3. Human reviews the evidence bundle and runs `factory spec verify-baseline --revision rev-0001 --commit C0 --tree <C0_tree> --method verified_clean_base --decision verify --actor <human>` → persists immutable row in `spec_revision_source_baselines` (`VERIFIED_CLEAN_BASELINE`).
4. `factory run feature --commit` passes operational readiness gates (`P4-CLOSE-F03`), runs preflight (`P4-T12`), pins `slot-1`, executes `T01 -> C1`, persists `TaskOutputManifest`, and **stops immediately (`STOPPED_AWAITING_HUMAN_REVIEW`)** without running `T02` (`P4-DEC-004 Option A`).
5. Human approves `T01`; subsequent cycles complete & approve `T02 (C2) -> T03 (C3) -> T04 (C4) -> T05 (APK at C4)` → `factory status --json` computes `eligibleForCompletion = true` (Model A).

### 14.2. Emergency Mid-Worker Quarantine, Rejected Proposal Resubmission & `rev-0002` Recovery (`P4-CLOSE-F02`)
1. While `T03` is `Running` on `rev-0001`, human discovers hidden contamination in `rev-0001`'s baseline and immediately runs `factory spec invalidate-baseline --revision rev-0001 --baseline-id <id> --reason "Compromised base prefab" --actor <human>` (`P4-T05`).
2. **Operation A commits immediately** in a short `T2..T4b -> T9` tx (unblocked by running `T03`), appending `spec_revision.source_baseline_invalidated` without mutating `spec_revision_source_baselines`.
3. **Operation B signals cancellation** of `T03`; if `T03` reaches `completeStaticCheckPass`, it fails closed (`WF_BASELINE_INVALIDATED`) and transitions `slot-1` to `recovery_blocked`; `WorkflowRecoveryService` verifies PID/Unity/Git dead, preserves `.recovery-diffs/`, rolls back uncommitted edits, marks `T03 -> Blocked`, and clears the lease.
4. Operator creates & human-approves **`rev-0002`**; rejects a mistakenly proposed `C2` baseline (recorded in `audit_events` without consuming `UNIQUE (spec_revision_id)`); appends reviewed remediation commit **`C_rem`**; verifies `(C_rem, C_rem^{tree})` with a new `idempotency_key` into `spec_revision_source_baselines` (`VERIFIED_REMEDIATED_BASELINE`) → `rev-0002` executes cleanly and builds fresh valid `APK_REV2`.

---

## 15. Approved Owner Decisions Summary (`P4-DEC-001`–`P4-DEC-006`)

All six decisions remain **LOCKED** and preserved verbatim in [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md) (`2026-11-23`):
- **`P4-DEC-001` (`APPROVED`):** Option B — `TASKS.json` v1.0 preserved; v1.1 unlocks optional Phase 4 fields.
- **`P4-DEC-002` (`APPROVED`):** Option A — Append-only forward-rework + effective source lineage + universal source baseline verification.
- **`P4-DEC-003` (`APPROVED`):** Option A — Terminal `Blocked` + new immutable `spec_revision` + explicit human source baseline verification *(Options B & C excluded)*.
- **`P4-DEC-004` (`APPROVED`):** Option A — Conservative `per_task` Human Review stop + concurrency-aware handoff limits.
- **`P4-DEC-005` (`APPROVED`):** Option A2 — Dedicated immutable `spec_revision_source_baselines` table via future additive `migrations/0009` *(design direction only; SQL creation/execution NOT authorized)*.
- **`P4-DEC-006` (`APPROVED`):** Option A — iOS source provenance parity in `P4-T10` (`DEFERRED_PLATFORM_UNAVAILABLE` preserved on Windows).

---

## 16. Two-Tier Verification Model, Compatibility & Residual Risks (`P4-CLOSE-V01`)

### 16.1. Two-Tier Verification Model (Honest Evidence Separation)
Current `corepack pnpm run test` ([package.json](../../package.json#L14), [run-tests.mjs](../../scripts/run-tests.mjs#L1-L49)) runs `node:test` with mock `SqlExecutor`s (`0` live PostgreSQL calls). Mock tests **CANNOT** prove real PostgreSQL constraint, trigger, lock-blocking, or rollback semantics. Phase 4 therefore enforces two complementary verification tiers:

| Tier | Scope & Environment | What It Proves | Authorization Boundary |
|---|---|---|---|
| **Tier A — Deterministic Local Contract Tests** | `corepack pnpm run test` (`node:test`, `0` live PostgreSQL, `0` Unity, `0` LLM, `0` gameplay QA) | Schema parsing, SQL call-order traces, mock repo logic, idempotency state machines, fencing & baseline predicates, workflow gating, deterministic concurrency models. **Never proves real PostgreSQL DDL/trigger/lock runtime semantics.** | Authorized automatically during approved implementation stages |
| **Tier B — Isolated Local PostgreSQL Integration Verification** | Disposable local PostgreSQL test database ONLY (**NEVER production, shared, or non-local DB**; distinct from deferred `P4-M1` live Unity/LLM E2E!) | Real PostgreSQL proof of all 14 DB assertions: (1) migration `0009` DDL & `0001`–`0008` compatibility, (2) candidate-key composite FKs, (3) `UNIQUE (spec_revision_id)`, (4) `UNIQUE (idempotency_key)`, (5) `chk_source_baselines_human_actor`, (6) `trg_spec_revision_source_baselines_immutable` (`55000`), (7) `trg_source_baselines_validate_integrity` (`23514`) & `0006`–`0008` re-entrancy, (8) rejected-proposal resubmission, (9) concurrent baseline acceptance serialization, (10) atomic `ROLLBACK` after late Tier 7 lease conflict, (11) `approveSpecRevision` vs. `startClaimedTask` real lock concurrency, (12) real `lock_timeout` (`55P03`) & deadlock (`40P01`), (13) emergency quarantine during active leases, (14) referential integrity & zero partial commits. | **Separately gated:** requires explicit owner authorization to (a) create migration `0009` SQL, (b) apply to disposable test DB, (c) run Tier B tests, and (d) deploy to any persistent DB |

### 16.2. Mandatory Verification Reporting Taxonomy
Every future implementation report MUST distinguish:
- `UNIT_CONTRACT_PASS` — Tier A passed (never reported as DB integration PASS!).
- `POSTGRESQL_INTEGRATION_PASS` — Tier B passed against real isolated PostgreSQL.
- `NOT_VERIFIED` — Not yet executed.
- `BLOCKED_NOT_AUTHORIZED` — Authorization gate not yet granted.

Live multi-task Unity/Android integrated verification (**`P4-M1`**) remains strictly **`DEFERRED`** until full Phase 4 implementation and Tier A + Tier B verification are complete and separately authorized.

### 16.3. Remaining Genuine Open Risks
1. **External-I/O Crash / Post-Commit Quarantine Window (`P4-F04`, `P4-CLOSE-F02`):** Hard crash or quarantine occurring after an external Git/FS/signing write completed on disk cannot be undone by DB rollback alone; mitigated by Phase C revalidation, `unlinkRegularFileIfIdentityMatches`, `WorkflowRecoveryService`, and operator inspection.
2. **Unkillable Windows OS Subprocess (`P4-V02-F03`):** OS/AV holds can delay child exit even after `taskkill /T /F`; mitigated by keeping `recovery_blocked` until PID exit is verified or operator intervenes.
3. **Legacy Phase 3 Cutover Readiness:** Active Phase 3 revisions lacking `spec_revision_source_baselines` rows will fail closed (`UNVERIFIED_BASELINE`) after `P4-T05`/`migrations/0009` cutover until operators run preflight and explicit human verification.
4. **Deferred Pre-Production Gates:** `P3H-004` (Antigravity `NULL` tokens), `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`, and non-local `P3H-001-F03` rollout remain separate prerequisites.

---

## 17. Final Human Approval Boundaries

This document is **`APPROVED — Human System Owner`** (`2026-11-23`, `P4-FINAL-APPROVAL-001`, [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)). **Gate 1** — approval of this Architecture and its companion [PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md) — is **`APPROVED`**.

Approval of this Architecture does **NOT** constitute implementation, database, verification, or release authorization. Each of the following remains **`NOT AUTHORIZED`** and requires **separate explicit Human System Owner authorization**:
1. **Gate 2 (Implementation & Migration `0009`):** Starting Phase 4 runtime implementation (`P4-T01`–`P4-T15`, stage by stage) and creating `migrations/0009_spec_revision_source_baselines.sql`.
2. **Gate 3 (Tier B Isolated Local PostgreSQL Verification):** Applying migration `0009` to a disposable local PostgreSQL test DB and executing Tier B integration scenarios (`100`–`104`), and separately deploying migration `0009` to any persistent DB.
3. **Gate 4 (Live Multi-Task E2E & Rollout):** Running live multi-task Factory production demos (`P4-M1`) or deploying `P3H-001-F03` to non-local environments.
4. **Release & Repository Operations:** Git commit/push, deployment, production Android/iOS signing, and store publishing.

---

## Appendix — `P4-DESIGN-CLOSE-002` Final Sign-Off Corrections

| Finding | Severity | Root Cause / Gap | `P4-DESIGN-CLOSE-002` Resolution | Integrated Sections | Affected Tasks | Status |
|---|---|---|---|---|---|---|
| **`P4-CLOSE-F01`** | P0 | `prepareTaskOnFeatureBranch()` (`manager.ts:680-832`) created `feat/<feature-id>` only after task claim, creating a cycle with universal `rev-0001` baseline verification. | Added **Pre-Execution Feature Branch Bootstrap Contract** (`bootstrapFeatureBranchForBaseline`): pure `git branch` ref provisioning under temporary fenced `feature_branch` lease (`task_id = NULL`), live porcelain guards, zero worker invocation, zero generic bypass flag, and 12 mandatory scenarios. | Sections 1, 4, 6.2, 12.3, 14.1 | `P4-T03`, `P4-T05`, `P4-T06`, `P4-T11`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-CLOSE-F02`** | P0 | Blocking `factory spec invalidate-baseline` while tasks were `Running`/`Static Check` or holding leases prevented immediate revocation of a compromised baseline. | Added **Emergency Baseline Quarantine & Safe Invalidation Contract**: decoupled immediate short-tx DB quarantine (`T2..T4b -> T9`, unblocked by active workers/leases) from async supervised worker cancellation & `WorkflowRecoveryService` cleanup; added 10-op interaction matrix and 15 failure scenarios. | Sections 1, 6.6, 10, 11, 12.2–12.3, 14.2 | `P4-T02`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-CLOSE-F03`** | P1 | `P4-T11` (`FeatureWorkflowRunner`, Stage 4) required human baseline verification and quarantine while CLI lived only in `P4-T14` (Stage 5). | Selected **Option A + Readiness Gate**: placed minimal human CLI (`bootstrap-baseline`, `verify-baseline --diagnose|--decision`, `invalidate-baseline`) in **`P4-T05`** (Stage 2), retained advanced ergonomics in **`P4-T14`** (Stage 5), and added fail-closed operational readiness checks in **`P4-T11`**. | Sections 1, 4, 9.3 | `P4-T03`, `P4-T05`, `P4-T06`, `P4-T11`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-CLOSE-V01`** | Verification | Permanent `node:test` suite (`0` live PG) cannot prove real PostgreSQL DDL, FKs, `UNIQUE`, `CHECK`, triggers, row locks, or rollback behavior. | Defined **Two-Tier Verification Model** separating **Tier A** (`UNIT_CONTRACT_PASS`, local mock `node:test`) from **Tier B** (`POSTGRESQL_INTEGRATION_PASS`, separately gated disposable local PG test DB covering 14 real DB assertions), distinct from deferred `P4-M1`. | Sections 1, 7.3, 16.1–16.2 | `P4-T02`, `P4-T05`, `P4-T07`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
