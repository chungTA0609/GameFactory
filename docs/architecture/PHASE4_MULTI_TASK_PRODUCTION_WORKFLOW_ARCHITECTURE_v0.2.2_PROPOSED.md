# Phase 4 — Multi-Task Production Workflow Architecture (v0.2.2)

> **Task ID:** `P4-DESIGN-001-V0.2.2`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Revision Date (UTC):** `2026-11-23`  
> **Scope:** Phase 4 Architecture Design Only (Implementation Authorization: **NOT GRANTED**; zero runtime, schema, database, Unity, or provider changes authorized by this document)  
> **Authoritative Parent Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Approved Completion Contract:** [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md) (`APPROVED — Human System Owner`, Model A + F03 Option 1)  
> **Phase 3 Closure Baseline:** [PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md](../PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md) *(preserved unchanged)*  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md) *(preserved unchanged)*  
> **Historical Drafts (Preserved Unchanged):** [v0.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md) (`P4-F01`–`F05`), [v0.2](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md) (`P4-V02-F01`–`F05`), and [v0.2.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.1_PROPOSED.md) (`P4-V021-R01`–`R03`)  
> **Companion Backlog:** [PHASE4_IMPLEMENTATION_BACKLOG_v0.2.2_PROPOSED.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v0.2.2_PROPOSED.md)

---

## 1. Executive Summary

Phase 3 verified single-task execution against real PostgreSQL, Git fixed worktrees, Antigravity MCP, Unity `6000.3.28f1`, and Android Development APK pipelines (`36/36` permanent deterministic regression tests passing). Phase 4 evolves the Mobile Game Agent Factory to coordinate complete multi-task Unity game features from approved immutable specification revisions while preserving the **Unity-first**, **0-LLM Deterministic Control Plane + Stateless Workers**, and **Model A Computed Feature Completion + F03 Exact Active Revision** architecture.

This **v0.2.2** specification is a complete, self-contained update incorporating three final safety-contract corrections identified in Human System Owner review of v0.2.1:
1. **`P4-V021-R01` (Source Baseline Across Immutable Spec Revisions):** Eliminates the unsafe assumption that activating a new `spec_revision` implies clean Git source at `HEAD`. Introduces the **Immutable Spec Revision Source Baseline Verification Contract** (`verifyActiveRevisionSourceBaseline`) separating Specification Approval from Source Baseline Verification (`HEAD^{commit}` + `HEAD^{tree}` + explicit remediation evidence + honest DB persistence analysis).
2. **`P4-V021-R02` (Rework Transaction Lock-Order Consistency):** Eliminates the `T7 resource_leases -> T6 INSERT task_attempts` lock-order contradiction in `WorkflowEngine.rejectTaskForRework()` by reordering ALL Tier 6 reads, locks, `review_actions` inserts, and `task_attempts` inserts strictly **before** Tier 7 `resource_leases FOR SHARE` verification inside one atomic PostgreSQL transaction, with full FK/unique constraint analysis and atomic rollback on late lease conflicts.
3. **`P4-V021-R03` (Feature-Branch Lease Counting at `globalMaxConcurrency = 1`):** Replaces v0.2.1's unverified claim that handoffs work identically under limits `1` and `2` with the **Concurrency-Aware Feature Branch Handoff Contract** grounded in `ResourceLeaseManager.acquireSlotLease()` (`leases.ts:140-232`) and `listAllHoldingLeases()` (`telemetry-leases.ts:667-681`), explicitly enumerating supported vs. deterministically refused handoffs at limits `1` and `2` without ever bypassing `globalMaxConcurrency`.

### Core Phase 4 Safety Invariants
1. **Specification Approval ≠ Source Baseline Verification:** No new `spec_revision` may execute against unverified or contaminated Git `HEAD` source (`P4-V021-R01`).
2. **No branch checked out in two worktrees simultaneously, no gap in `feature_branch` ownership during handoff, and zero bypass of `globalMaxConcurrency`** (`P4-F01`, `P4-V02-F05`, `P4-V021-R03`).
3. **No two concurrent writers for one feature** (`P4-F01`, `P4-D03`).
4. **No task consumes an unapproved commit under `per_task`; old invalidated attempts/artifacts (`C1`, `C2`) remain permanently invalidated while verified post-remediation re-executed outputs (`C3`, `C4`) become eligible only after required gates** (`P4-F02`, `P4-V02-F01`).
5. **No unsafe rollback or unconditional `finally` lease release during active Unity or supervised Git execution; recovery diffs are persisted and verified strictly outside the worktree** (`P4-F03`, `P4-V02-F03`).
6. **Every supported Control Plane transaction obeys strict ascending 9-tier lock ordering (`T1..T9`), including `approveSpecRevision`, `rejectTaskForRework`, and trigger-invoked locks** (`P4-F04`, `P4-V02-F02`, `P4-V021-R02`).
7. **No fabricated human actor or silent human review action on another task; no unsupported `Blocked -> Ready` transition; no mutation of terminal `Completed` tasks** (`P4-F05`, `P4-V02-F04`).
8. **No persisted feature finalization (`features.status = 'completed'`, `feature_finalizations`, `completed_at`); Model A + F03 remain authoritative** (`ADR P3H-001 v1.1`).

---

## 2. Version History & Formal Review Corrections

| Version | Status | Summary |
|---|---|---|
| `v0.1` ([Architecture v0.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Initial Phase 4 multi-task design grounded in source audit. Review identified `P4-F01`–`P4-F05`. |
| `v0.2` ([Architecture v0.2](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Addressed `P4-F01`–`P4-F05`. Subsequent consistency review identified `P4-V02-F01`–`P4-V02-F05`. |
| `v0.2.1` ([Architecture v0.2.1](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.1_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Addressed `P4-V02-F01`–`P4-V02-F05`. Final safety review identified `P4-V021-R01`–`P4-V021-R03`. |
| `v0.2.2` (this document) | `PROPOSED — Pending Human System Owner Approval` (2026-11-23) | Self-contained specification resolving `P4-V021-R01` (cross-revision source baseline verification), `P4-V021-R02` (strict Tier 6-before-Tier 7 rework transaction ordering with FK/unique audit), and `P4-V021-R03` (concurrency-aware feature-branch lease admission at limits `1` and `2`), aligned with Backlog v0.2.2 (`74` Phase 4 regression scenarios). |

---

## 3. Approved Baseline Constraints

Phase 4 strictly inherits and preserves:
- **Approved Architecture v1.0 (`ADR-01`–`ADR-12`):** Unity-first, 0-LLM Control Plane, three-stage production plane, zero automated gameplay QA, single-worker conditional routing, stateless workers with 1–2 fixed worktrees per project, Unity Editor API/Builder-only scene/prefab authoring, bounded retries/budgets, mandatory human spec/task/release approvals.
- **Approved ADR P3H-001 v1.1 (2026-11-23):** Model A Computed Feature Completion (`WorkflowEngine.checkFeatureCompletionEligibility()`), F03 exact active immutable revision fail-closed (`feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === specRevisionId`), F04 no authoritative persisted feature completion timestamp, F05 mandatory mutation-boundary concurrency safeguards.
- **Immutable SQL Migrations (`migrations/0001`–`0008`):** Historical migrations and immutability triggers (`factory_prevent_mutation()`, `trg_product_artifacts_immutable`, `trg_review_actions_immutable`, `trg_spec_approvals_immutable`, `migrations/0006`–`0008` release chain triggers) remain untouched.
- **Single Feature Branch Model (Option A):** One linear `feat/<feature-id>` branch per feature; no silent branch-per-revision proliferation and no automatic Git history rewriting (`git reset --hard` past committed history or `git push --force`).

---

## 4. High-Level Component Architecture

```mermaid
flowchart TB
  subgraph CLI["CLI & Operator Interface (apps/cli — 0 LLM)"]
    CMD_RUN["factory run feature (P4-T11)<br/>Baseline + lineage + preflight + per_task stop"]
    CMD_REV["factory review (P4-T07, P4-T12)<br/>Impact preview · fingerprinted cascade · exact replay"]
    CMD_BASE["factory spec verify-baseline (P4-T14)<br/>Explicit human commit+tree baseline verification"]
    CMD_REC["factory recover / lease clear / rollback / merge (P4-T14)<br/>Supervised recovery · handoff recovery · Option A merge"]
    CMD_STAT["factory status / tasks / builds / costs (REUSED + P4-T13)"]
  end

  subgraph CP["Deterministic Control Plane (packages/core — 0 LLM)"]
    RUNNER["FeatureWorkflowRunner (P4-T11)<br/>Depends on P4-T01..T10 + P4-T12"]
    SCHED["DagScheduler (P4-T03)<br/>Tx dep check · concurrency-aware branch handoff"]
    ROUTER["RuleBasedTaskDispatcher & Preflight (P4-T06, P4-T12)<br/>Provider preflight · crash-safe catch"]
    WF["WorkflowEngine & SpecGovernance (P4-T02, P4-T07)<br/>REPEATABLE READ snapshots · strict T1..T9 lock order"]
    REC["WorkflowRecoveryService (P4-T06)<br/>Git PID liveness · handoff & baseline recovery"]
    CTX["StatelessTaskPacketBuilder (P4-T08)<br/>Writable scope + read-only upstreamContext"]
    WT["FixedWorktreeManager & Provenance (P4-T03..T05)<br/>Baseline verifier · effective lineage · supervised rollback"]
    COMP["Model A Computed Completion (REUSED + P4-T02)<br/>Snapshot reads + locked mutation revalidation"]
  end

  subgraph WORKERS["Stateless Production Workers & Integrations"]
    ASSET["ZeroLlmAssetPipeline (P4-T10)<br/>Per-task asset_ids + output manifest"]
    AGY["AntigravitySmallLocalExecutor (REUSED)"]
    CDX["CodexCoreComplexExecutor (REUSED)"]
    UNITY["UnityCliAdapter & Android/iOS Pipelines (P4-T10)<br/>Per-task scene_job + build_profile + provenance"]
  end

  subgraph DATA["Persistence & Isolation"]
    PG[("PostgreSQL (0001..0008)<br/>Strict T1..T9 lock order")]
    GIT[("Git Fixed Worktrees (slot-1..slot-2)<br/>Sticky affinity · concurrency-aware handoff · external .recovery-diffs")]
    STORE[("Content-Addressed Artifact Store")]
  end

  CMD_RUN --> RUNNER --> ROUTER
  CMD_REV --> WF
  CMD_BASE --> WT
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

## 5. Multi-Task DAG Rules

### 5.1. Structural DAG Invariants (Reused + Extended)
- **Stable Task IDs & Structural Validation:** Preserves `schemas/tasks.schema.json`, `validateDependencyGraph()` (`packages/contracts/src/validators/dag.ts:19-154`), and `validateTasksDocument()` (`tasks.ts:407-1035`) for duplicate IDs, self-edges, duplicate dependencies, missing dependencies, 3-color DFS cycles, and deterministic topological order `(priority ASC, topologicalIndex ASC, taskKey ASC, id ASC)` (`dag-evaluator.ts:19-108`).
- **Additive Optional Task Fields (`P4-DEC-001`):** `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile` (Section 14).

### 5.2. Authoritative Task Eligibility Conditions
A task `T` in `Created` (for promotion) or `Ready` (for claiming) is eligible to execute if and only if **all six** conditions hold atomically:
1. **Exact Active Immutable Spec Revision (F03):** `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === T.specRevisionId` with matching `(specRevision, snapshotHash)` and approved `spec_approvals` row.
2. **Verified Active Revision Source Baseline (`P4-V021-R01`):** `verifyActiveRevisionSourceBaseline(...)` returns `VERIFIED_CLEAN_BASELINE` or `VERIFIED_REMEDIATED_BASELINE` (Section 6).
3. **All Direct DAG Upstreams Releasable:** Every `U ∈ depends_on(T)` satisfies `evaluateDependencyReleaseEligibility(U, reviewGateMode).dependencyReleasable === true`.
4. **Effective Source Lineage & Unreviewed Exposure Policy Satisfied (`P4-F02`, `P4-V02-F01`):** `isSourceLineageCurrentlyValid(...)` evaluates `valid === true` (Section 7):
   - Under **`per_task`**: Zero *other* tasks `P ≠ T` in the active spec revision hold an unapproved commit on `feat/<feature-id>`.
   - Under **`milestone_only`**: Zero *other* tasks `P ≠ T` in the active spec revision have an unresolved rejected attempt on `HEAD`, and zero milestone/end-of-feature tasks hold an unapproved commit blocking progression.
5. **No Failed/Blocked Upstream Dependency:** Any `U ∈ depends_on(T)` in `Failed` or `Blocked` keeps `T` in `Created` with explicit `blockedByUpstreamTaskKeys` diagnostics.
6. **Worktree Checkout Ownership & Concurrency-Valid Leasing (`P4-F01`, `P4-V02-F05`, `P4-V021-R03`):** Target slot owns (or cleanly acquires under concurrency-valid handoff) checkout of `feat/<feature-id>`, and every committed DAG upstream's current valid commit SHA is a verified Git ancestor of `HEAD`.

---

## 6. Immutable Spec Revision Source Baseline Verification Contract (`P4-V021-R01`)

### 6.1. Source Audit & Core Distinction
Source inspection confirms:
- `spec_revisions` (`migrations/0001:52-88`) stores ONLY specification artifact digests (`gdd_sha256`, `tech_spec_sha256`, `asset_manifest_sha256`, `tasks_json_sha256`, `snapshot_hash`) — **no Git commit SHA and no Git tree SHA**.
- `features.git_branch` (`migrations/0001:39`) is a single Option A branch (`feat/<feature-id>`) shared across all revisions of a feature.
- `FixedWorktreeManager.prepareTaskOnFeatureBranch()` (`manager.ts:737-755`) switches to existing `feat/<feature-id>` and accepts current `HEAD` as `before_task_ref` without checking whether a superseded revision left rejected/contaminated code (`C1`/`C2`) in `HEAD`.
- `verifyWorktreeSourceProvenance()` (`provenance.ts:117-373`) checks `HEAD^{commit}`, branch attachment, and clean working tree, but does **not** verify `HEAD^{tree}` or cross-revision source cleanliness.

> **Authoritative Principle:** **Specification Approval ≠ Source Baseline Verification.** Approving `GDD.md`, `TECH_SPEC.md`, `ASSET_MANIFEST.json`, and `TASKS.json` (`snapshot_hash`) does NOT prove that Unity project source files at Git `HEAD` are free from previously rejected or contaminated changes. Neither raw Git ancestry nor a clean `git status` working tree alone proves source trustworthiness!

### 6.2. Twelve Distinct Governance & Source Provenance Concepts
1. **Immutable Specification Revision** (`spec_revisions.id`, `spec_revision`)
2. **Specification Snapshot Hash** (`spec_revisions.snapshot_hash` — covers 4 spec docs ONLY, never Git tree!)
3. **Git Feature Branch** (`features.git_branch`, `feat/<feature-id>`)
4. **Source Baseline Commit SHA** (`git rev-parse --verify <ref>^{commit}`, 40-hex)
5. **Source Baseline Tree SHA** (`git rev-parse --verify <ref>^{tree}`, 40-hex — cryptographic identity of exact tracked source file contents)
6. **Verified Source Files & Paths** (explicitly inspected paths / diff scope against invalidated prior-revision paths)
7. **Previously Rejected Task Attempts** (`task_attempts` on superseded revisions linked to `review_actions (decision = 'rework')`)
8. **Previously Invalidated Source Changes** (`task.invalidated_by_upstream_rework` / `task.invalidated_by_spec_revision` commits `C1`/`C2` on `feat/<feature-id>`)
9. **Remediation Evidence** (verified clean base ref OR human-reviewed remediation commit `C_rem` with explicit diff/path proof removing, replacing, or deliberately correcting invalidated source)
10. **Human Authorization of the Source Baseline** (explicit human-signed/attributed baseline verification distinct from `spec_approvals`)
11. **Source Baseline Validity at Execution Time** (revalidated against live `HEAD^{commit}`, `HEAD^{tree}`, and post-baseline active-revision commit accounting at every claim, prepare, and build boundary)
12. **Source Provenance for Builds & Release Artifacts** (`build_records` / `product_artifacts` bound to active revision + verified baseline + post-baseline valid attempts)

### 6.3. Evaluation of Source Baseline Strategies
- **Option A — Verified Clean Base Commit:** Applies when `feat/<feature-id>` points to a known-clean commit (e.g., initial branch created from clean `baseBranch` `C0` with zero prior-revision rejections/invalidations, or a verified clean commit with zero unresolved invalidated source). Verifies commit existence, tree SHA (`HEAD^{tree}`), branch attachment, feature ownership, active `spec_revision_id`, and zero unresolved prior contamination. **Never performs automatic `git reset` or history rewriting.**
- **Option B — Explicit Human-Authorized Remediation Commit (Preserves Append-Only Linear History):** When a superseded revision left rejected/invalidated commits (`C0 -> C1 [rejected] -> C2 [contaminated]`) on `feat/<feature-id>`, Git history remains append-only. An operator (or reviewed remediation commit `C_rem` such as `git revert` commit(s) or explicit corrective commit appended on top of `C2`) removes, replaces, or deliberately corrects the invalidated source changes. The baseline becomes eligible ONLY when: (1) remediation evidence exists and is inspected against the invalidated paths, (2) exact `(baselineCommitSha = C_rem, baselineTreeSha = C_rem^{tree})` is verified, (3) a human explicitly authorizes the source baseline via `factory spec verify-baseline`, (4) zero unresolved invalidated source changes remain unaccounted for, and (5) all governance checks pass. A remediation commit is **never** trusted merely because it exists!
- **Option C — Fail-Closed Source Baseline Recovery (Mandatory Default on Missing/Ambiguous Evidence):** Whenever a superseded revision had ANY rejected or invalidated commit on `feat/<feature-id>` and neither Option A nor Option B is verified, **FAIL CLOSED**: block `DagScheduler`, `FeatureWorkflowRunner`, worker dispatch, `ci_build` promotion, `factory release approve`, and `factory release sign` until operator intervention establishes and verifies a trustworthy baseline.

### 6.4. Deterministic Baseline Verification Operation (`verifyActiveRevisionSourceBaseline`)
Given `(feature, activeRevision, featureBranch, gitHead, provenanceHistory)`:

| Returned Status | Permits Execution / Build / Release? | Exact Conditions |
|---|---|---|
| **`VERIFIED_CLEAN_BASELINE`** | **YES** | Active revision matches F03; zero prior revisions on this feature had any rejected or invalidated commits on `feat/<feature-id>` (OR an explicit human `verified_clean_base` record exists); live `(baselineCommitSha, baselineTreeSha)` matches exact `HEAD^{commit}` / `HEAD^{tree}` (or `baselineCommitSha` is a verified ancestor of `HEAD` and EVERY subsequent commit on `HEAD` belongs strictly to a valid non-rejected attempt of `activeRevision`). |
| **`VERIFIED_REMEDIATED_BASELINE`** | **YES** | Active revision matches F03; an explicit immutable human baseline verification record (`verificationMethod = 'verified_remediation_commit'`) binds `(activeRevision.id, activeRevision.snapshotHash, baselineCommitSha, baselineTreeSha)` addressing all prior-revision unresolved invalidations; `baselineCommitSha` has exact matching `baselineTreeSha` and is a verified ancestor of `HEAD`; EVERY commit after `baselineCommitSha` belongs strictly to a valid non-rejected attempt of `activeRevision`. |
| **`UNVERIFIED_BASELINE`** | **NO (FAIL CLOSED)** | Prior revision had rejected/invalidated commits on `feat/<feature-id>` (or human explicitly rejected a proposed baseline) and no valid human source-baseline verification record exists for `activeRevision`. |
| **`STALE_BASELINE`** | **NO (FAIL CLOSED)** | Only a baseline record for a superseded `spec_revision_id` exists, OR `HEAD` does not descend from the verified `baselineCommitSha`. |
| **`CONTAMINATED_BASELINE`** | **NO (FAIL CLOSED)** | Live `HEAD` remains at (or descends solely from) an un-remediated prior-revision rejected/invalidated commit (`C1`/`C2`) without verified remediation evidence, OR proposed baseline still lists unresolved invalidations. |
| **`SOURCE_IDENTITY_MISMATCH`** | **NO (FAIL CLOSED)** | Observed `baselineCommitSha^{tree}` disagrees with recorded `baselineTreeSha`, OR out-of-band / unaccounted commits exist on `feat/<feature-id>` after `baselineCommitSha` that do NOT match any active-revision task attempt trailer/SHA, OR branch/repo identity disagrees. |

### 6.5. Honest Persistence Evaluation & Open Governance Trade-Off (`P4-DEC-005`)
Audit of `migrations/0001`–`0008` establishes exact facts:
- `audit_events` (`migrations/0001:292-313`) IS immutable (`trg_audit_events_immutable`), HAS foreign keys `(project_id, feature_record_id, spec_revision_id)`, and stores structured `payload_json`.
- **Verified Persistence Gap (No Fabricated Zero-Migration Claim):** Unlike `spec_approvals` (`migrations/0001:91-122`, `0004:11-29`), `audit_events` lacks: (a) a DB-level `UNIQUE` constraint on `(spec_revision_id)` or `idempotency_key`, (b) a DB-level `chk_human_actor` constraint, and (c) a composite FK `(spec_revision_id, spec_revision, snapshot_hash)`.
- **Two Transparent Implementation Paths (Explicitly Surfaced in `P4-DEC-005` for Human System Owner Decision):**
  - **Path A1 — Application-Serialized Immutable `audit_events` (Zero Migration, Documented DB-Bypass Caveat):** Persist `spec_revision.source_baseline_verified` / `spec_revision.source_baseline_rejected` in `audit_events` inside `T2 features(U) -> T3 spec_revisions(U) -> T4 spec_approvals(S)` locking, enforcing `assertHumanReviewActor`, exact `idempotency_key` replay/conflict checks, and fail-closed read verification (failing closed if >1 conflicting baseline events exist). *Caveat: DB-level triggers/UNIQUE constraints do not prevent direct out-of-band SQL inserts into `audit_events`.*
  - **Path A2 — Dedicated Immutable `spec_revision_source_baselines` Table (Additive `migrations/0009` — Strongest DB Enforcement):** Mirrors `spec_approvals` with `UNIQUE (spec_revision_id)`, `UNIQUE (idempotency_key)`, `FOREIGN KEY (spec_revision_id, spec_revision, snapshot_hash)`, `chk_human_actor`, `baseline_commit_sha CHAR(40)`, `baseline_tree_sha CHAR(40)`, and `trg_immutable`. *Requires explicit Human System Owner approval for additive `migrations/0009`.*

### 6.6. Three-Phase TOCTOU Protocol for Source Baseline Verification (Zero PG Tx Across Git)
1. **Phase A (Pre-Verification — Outside DB Tx):** Under optional read-only inspection (or `feature_branch` lease when mutating/verifying), inspect `git rev-parse --verify <ref>^{commit}`, `git rev-parse --verify <ref>^{tree}`, clean working tree, ancestry from prior-revision rejected/invalidated commits (`C1`, `C2`), and exact diff against invalidated paths.
2. **Phase B (Human Authorization):** Human inspects the verification bundle (`specRevision`, `snapshotHash`, `baselineCommitSha`, `baselineTreeSha`, `resolvedPriorInvalidationIds`, diff summary) and submits explicit approval or rejection with an `idempotencyKey`.
3. **Phase C (Short Locked DB Tx — `T2 features(U) -> T3 spec_revisions(U) -> T4 spec_approvals(S) -> T9 audit/baseline INSERT`):** Verify exact F03 active revision, check exact idempotent replay (`idempotentReplay: true` on identical payload; `WF_BASELINE_CONFLICTING_DECISION` on mismatch), verify zero conflicting prior rejection/verification, and commit immutable baseline record.
4. **Execution & Build Mutation-Boundary Revalidation:** Before claiming (`DagScheduler`), preparing (`prepareTaskOnFeatureBranch`), building (`createCiBuildDispatchPort`), merging (`mergeFeatureBranchIntoBase`), or signing (`handleReleaseSignCommand`), re-check live Git `HEAD^{commit}`, `HEAD^{tree}`, and post-baseline commit lineage against the locked DB baseline record.

### 6.7. Fifteen Mandatory Source Baseline Scenarios (`P4-V021-R01`)

| # | Scenario | Baseline Status | Execution / Build / Release Outcome |
|---|---|---|---|
| 1 | **`rev-0001` clean & approved on fresh `feat/<feature-id>` from clean `baseBranch` (`C0`)** | `VERIFIED_CLEAN_BASELINE` | **ELIGIBLE** (`C0` commit & tree verified; zero prior rejections). |
| 2 | **`rev-0001` has rejected `C1`** | Active-rev contamination (Section 7) | Blocked for non-`T01` tasks until `T01` remediates (`C3`) or new revision baseline verified. |
| 3 | **`rev-0001` has contaminated `C2`** | Active-rev contamination (Section 7) | `C2` and all `C2` outputs permanently invalidated. |
| 4 | **`rev-0002` spec approved while Git `HEAD` remains `C2`** | **`CONTAMINATED_BASELINE` / `UNVERIFIED_BASELINE`** | **BLOCKED** — spec approval does NOT certify `HEAD = C2`; zero workers dispatched! |
| 5 | **`rev-0002` uses explicitly verified clean base commit (`C0` on clean branch state)** | `VERIFIED_CLEAN_BASELINE` | **ELIGIBLE** once human baseline record binds `(rev-0002, snapshotHash, C0, C0^{tree})` and live `HEAD` matches. |
| 6 | **`rev-0002` uses human-verified remediation commit (`C_rem` on top of `C2`)** | `VERIFIED_REMEDIATED_BASELINE` | **ELIGIBLE** once human verifies diff/tree of `C_rem` and `HEAD` matches `(C_rem, C_rem^{tree})`. |
| 7 | **`rev-0002` baseline verification record is missing (after `rev-0001` had `C1`/`C2`)** | `UNVERIFIED_BASELINE` | **BLOCKED** fail-closed across scheduler, runner, worker, build, and release gates. |
| 8 | **`rev-0002` baseline commit changes out-of-band before worker claim (`HEAD` moved to unknown `C_x`)** | `SOURCE_IDENTITY_MISMATCH` | **BLOCKED** — `C_x` is unaccounted for by any `rev-0002` task attempt! |
| 9 | **`rev-0002` baseline tree hash disagrees with verified `baselineTreeSha`** | `SOURCE_IDENTITY_MISMATCH` | **BLOCKED** fail-closed; operator must diagnose repository corruption/rewriting. |
| 10 | **Old contaminated APK (built at `C2` on `rev-0001`) inspected after switch to `rev-0002`** | `STALE_SUPERSEDED_REVISION` + permanently invalidated | **PERMANENTLY BLOCKED** from `release approve` & `release sign`; never revalidated by `rev-0002`. |
| 11 | **New APK built on `rev-0002` from verified remediation baseline `C_rem` + valid `rev-0002` commits** | `VERIFIED_REMEDIATED_BASELINE` | **ELIGIBLE** once all `rev-0002` tasks, Static Checks, Human Reviews, and provenance checks pass. |
| 12 | **Operator retries identical baseline verification (`same idempotencyKey + identical payload`)** | Exact replay | Returns `{ idempotentReplay: true }` cleanly with zero duplicate records. |
| 13 | **Source verification Git check succeeds, but Phase C DB persistence fails** | Unpersisted (`UNVERIFIED_BASELINE`) | **BLOCKED** fail-closed; zero partial state; operator safely retries verification once DB recovers. |
| 14 | **Human explicitly rejects proposed baseline (`spec_revision.source_baseline_rejected`)** | `UNVERIFIED_BASELINE` (rejected) | **BLOCKED**; proposed commit cannot be approved under same decision; operator must prepare a corrected remediation commit and verify anew. |
| 15 | **No trustworthy clean baseline or remediation commit can be identified** | `CONTAMINATED_BASELINE` / `UNVERIFIED_BASELINE` | **BLOCKED** (`Option C` fail-closed recovery); operator intervention required before any production resumes. |

---

## 7. Effective Source Lineage & Forward-Rework Remediation (`P4-F02`, `P4-V02-F01`)

### 7.1. Logical DAG Dependencies vs. Raw Git Ancestry vs. Effective Source Lineage
Under Option A's append-only linear `feat/<feature-id>` branch, Phase 4 separates:
1. **Logical DAG Dependency (`depends_on`):** Declared in `TASKS.json`, persisted in `task_dependencies`.
2. **Raw Git Ancestry (`git merge-base --is-ancestor C_u C_x`):** Used for contamination discovery (`findGitAncestryDescendants`) on rejection, catching DAG-independent sibling tasks (`T02`, `C2`) committed on top of rejected `C1`.
3. **Effective Source Lineage (`isSourceLineageCurrentlyValid`):** Attempt-level, baseline-aware, and remediation-aware validity predicate preventing permanent raw-ancestry false positives after valid forward-rework (`C0 -> C1 [rejected] -> C2 [contaminated] -> C3 [T01 rework] -> C4 [T02 re-exec]`).

### 7.2. Deterministic Validity Predicate (`isSourceLineageCurrentlyValid`)
Given `(targetContext, activeRevision, gitHead, reviewAndInvalidationHistory)`:
1. **Active Spec Revision & Verified Source Baseline (`F03`, `P4-V021-R01`):** `targetContext.specRevisionId === activeRevision.id` AND `verifyActiveRevisionSourceBaseline(...) ∈ {VERIFIED_CLEAN_BASELINE, VERIFIED_REMEDIATED_BASELINE}`. Superseded-revision attempts/artifacts are permanently `STALE_SUPERSEDED_REVISION`.
2. **Permanent Attempt & Artifact Immutability:** Any manifest or `product_artifacts` row bound to a rejected attempt (`C1`) OR an invalidated attempt (`C2` in `task.invalidated_by_upstream_rework`) is **PERMANENTLY INVALIDATED** (`valid = false`) — appending `C3`, `C4`, or approving `rev-0002` NEVER revalidates `C1` or `C2`.
3. **Scoped Self-Remediation Exception:** When executing task `U`'s OWN `rework` attempt (or `compile_retry` in `U`'s rework cycle), `U`'s own rejected commit(s) (`C1`, etc.) in `HEAD` ancestry are permitted so `U` can commit forward-rework `C3`. This exception applies **strictly to `U`** and never unlocks any other task `D ≠ U`.
4. **Effective Remediation Boundary for Other Tasks & Builds:** For any active-revision rejected attempt `R` of `U ≠ target.taskId` whose `rejectedCommitSha` (`C1`) is ancestral to `targetSha`, `R` is **REMEDIATED** iff `U`'s latest attempt `S` (`S.attemptNumber > R.attemptNumber`) has: (a) `S.commitSha = C_rem` with `C1 -> C_rem -> targetSha`, (b) `S` itself not rejected/invalidated/failed/blocked, (c) `staticCheckStatus === 'pass'`, AND (d) under `per_task`, `U.currentState === 'Completed'` (explicit human approval — `C3` passing Static Check alone never auto-approves `U`!); under `milestone_only`, `Completed` if milestone/end-of-feature else `Human Review | Completed` with `staticCheckStatus === 'pass'`.
5. **Post-Remediation Re-Execution & Direct DAG Ancestry:** Every direct DAG upstream's current valid commit SHA MUST be ancestral to `targetSha`, and any previously invalidated task `D` MUST have a replacement attempt `A_new` (`before_task_ref >= C_rem`, commit `C4 >= C_rem`) passing required gates.
6. **Release Gate Provenance:** `factory release approve` / `factory release sign` require verified active baseline, `isSourceLineageCurrentlyValid(artifact) === true`, zero unresolved contamination, and locked Model A `eligibleForCompletion === true` (`REL_ARTIFACT_CONTAMINATED_BY_REWORK` on violation).

### 7.3. Mandatory Source Lineage Scenarios (Preserved from v0.2.1 — All 12 Scenarios)
All 12 forward-rework remediation scenarios remain strictly enforced: (1) `C1` rejected with no remediation blocks `T02..T05`; (2) `T01` rework runs on `C1` via Self-Remediation Exception; (3) `C3` awaiting Human Review still blocks downstream under `per_task`; (4) `T01` (`C3`) human-approved under `per_task` unlocks downstream; (5) old `C2` stays permanently invalid; (6) `T02` re-executes to `C4 >= C3`; (7) `C4` passes without raw-ancestry false positive; (8) old APK at `C2` stays permanently contaminated; (9) new APK post-remediation passes; (10) failed rework rolls back cleanly and keeps `C1` unresolved; (11) multi-rework `C1 -> C3 -> C5` advances remediation boundary to `C5`; (12) new immutable `spec_revision` (`rev-0002`) requires **Section 6 Source Baseline Verification** before execution (never assuming `HEAD` is automatically clean!).

---

## 8. Concurrency-Aware Worktree Affinity & Feature Branch Handoff (`P4-F01`, `P4-V02-F05`, `P4-V021-R03`)

### 8.1. Source-Verified Lease Admission Accounting (`P4-V021-R03`)
Direct audit of [leases.ts](../../packages/core/src/scheduler/leases.ts#L51-L56), [leases.ts](../../packages/core/src/scheduler/leases.ts#L130-L232), [telemetry-leases.ts](../../packages/core/src/repositories/telemetry-leases.ts#L566-L681), and `migrations/0001:348-368`, `0002:43-48`, `0006:10-17` confirms:
1. **`feature_branch` leases ARE counted by `globalMaxConcurrency`:** `ResourceLeaseManager.acquireSlotLease()` acquires `pg_advisory_xact_lock(globalConcurrencyAdvisoryLockKey(resourceType))` and calls `listAllHoldingLeases(resourceType, tx)`, rejecting with `SCH_SLOT_CONFLICT` when `globalHolding.length >= effectiveGlobalMax` (`defaultGlobalMaxConcurrency = 1`).
2. **Scope of Limits:** Global across ALL projects, counted **independently per `resource_type`** (`unity_editor`, `worktree_slot`, `feature_branch`).
3. **`recovery_blocked` Counting:** Both `'active'` AND `'recovery_blocked'` rows count toward capacity and hold uniqueness (`uq_resource_leases_one_holding_per_resource`, `uq_resource_leases_one_holding_per_project_slot`).
4. **Coexistence at Limit 1:** **Two `feature_branch` leases CANNOT coexist at `globalMaxConcurrency = 1`** (acquiring a second throws `SCH_SLOT_CONFLICT`).
5. **Atomic Release-and-Acquire:** Releasing `L_slot_old` (`status = 'released'`) and acquiring `L_slot_new` inside ONE transaction works cleanly at `globalMaxConcurrency = 1` (count drops `1 -> 0 -> 1`). Likewise, releasing `L_branch_other` and acquiring `L_branch` inside ONE transaction works cleanly (`1 -> 0 -> 1`).
6. **Schema Resource Types:** `CHECK (resource_type IN ('worktree_slot', 'unity_editor', 'feature_branch'))` — no fourth reservation type exists, and **bypassing `globalMaxConcurrency` by mislabeling `resource_type` or hiding leases is STRICTLY FORBIDDEN**.

### 8.2. Concurrency-Aware Feature Branch Handoff Contract (Option A — Conservative Admission, Zero Limit Bypass)
Authoritative live Git checkout ownership comes from `WorktreeCheckoutInspector.inspectBranchCheckouts(repoRoot)` (`git worktree list --porcelain` + `parseWorktreeListPorcelain`, `git-runner.ts:252-301`).

**Supported vs. Deterministically Refused Paths by `globalMaxConcurrency`:**

1. **Rule 1 — Primary Repository Conflict (All Limits — FAIL CLOSED):** If `B = feat/<feature-id>` is checked out in the primary repo root, refuse immediately (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`). Primary repo checkout is NEVER modified automatically.
2. **Rule 2 — Sticky Feature-to-Slot Affinity (Default Path — Supported at Limits 1 and 2):** If `B` is already checked out in `slot-k`:
   - `slot-k` idle (no holding lease) and capacity permits (`holding(unity_editor) < limit && holding(feature_branch) < limit`) → pin `chosenSlotId = slot-k`, atomically acquire `(L_slot_k, L_branch)`. Zero branch switch; warm `Library/` preserved!
   - `slot-k` has `active` lease → `slots_busy`.
   - `slot-k` has `recovery_blocked` lease → `blocked_for_recovery` (never move `B` off an uncertain/blocked slot!).
3. **Rule 3 — Unowned Branch Onto Free Detached Slot (Supported at Limits 1 and 2):** If `B` is not checked out anywhere and a free unleased `slot-k` is in detached HEAD state, acquire `(L_slot_k, L_branch)` atomically and switch `slot-k` to `B`.
4. **Rule 4A — Transfer `B` From Idle `slot-old` to Free Detached `slot-new` (Supported at Limits 1 and 2 — Uses Only 1 `feature_branch` Lease!):**
   - **Tx 1:** Acquire continuous `L_branch (feature_branch)` + `L_slot_old (unity_editor)`. Peak: `1` slot, `1` branch.
   - **Supervised Detach:** Verify `#assertNoActiveUnity(slot-old)` + clean `git status` → supervised `git switch --detach HEAD` in `slot-old` → confirm porcelain shows `slot-old` detached and `B` unowned.
   - **Tx 2 (Atomic Slot Swap Under Continuous `L_branch`):** Verify `L_branch` active (`clock_timestamp()`) → atomically `releaseLease(L_slot_old)` (`1 -> 0`) AND `acquireSlotLease(L_slot_new)` (`0 -> 1`) while `L_branch` stays continuously `active`! *(If `slot-new` was claimed concurrently, rollback Tx 2, release `L_slot_old` + `L_branch` cleanly, return `slots_busy`.)*
   - **Supervised Switch:** Verify `slot-new` is `detached`, clean, and no active Unity → supervised `git switch B` → confirm porcelain & `HEAD` → append `worktree.branch_handoff_completed` → pass live `(L_slot_new, L_branch)` directly into `startClaimedTask()`.
5. **Rule 4B — Unowned Branch `B` Displacing Idle Unleased `B_other` on Free `slot-k` (Supported at Limits 1 and 2 — Sequential Single-Branch Swap, Peak = 1 `feature_branch` Lease!):**
   - Because `B` is **not yet checked out anywhere**, `L_branch` is NOT held during the detach of `B_other`:
   - **Tx 1:** Verify `B_other` has zero holding leases; acquire `L_slot_k (unity_editor)` + `L_branch_other (feature_branch)` (`1/1` each!).
   - **Supervised Detach:** Verify `#assertNoActiveUnity(slot-k)` + clean `git status` → supervised `git switch --detach HEAD` in `slot-k` → confirm `slot-k` detached & `B_other` unowned.
   - **Tx 2 (Atomic Branch Lease Swap Under Continuous `L_slot_k`):** Verify `L_slot_k` active → atomically `releaseLease(L_branch_other)` (`1 -> 0`) AND `acquireSlotLease(L_branch)` (`0 -> 1`) while `L_slot_k` remains continuously `active`! *(If another scheduler claimed `B` concurrently, release `L_slot_k` + `L_branch_other` cleanly and return `slots_busy`.)*
   - **Supervised Switch:** Switch `slot-k` to `B` and pass `(L_slot_k, L_branch)` directly into `startClaimedTask()`.
6. **Rule 4C — Simultaneous 2-Branch Displacement (`B` on `slot-1` AND `B_other` on `slot-2`, Transferring `B` to `slot-2`):**
   - **Under `globalMaxConcurrency = 1`:** **DETERMINISTICALLY REFUSED** (`slots_busy`, code `SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`)! Two simultaneous `feature_branch` leases violate limit `1` and are NEVER bypassed. (In normal operation, Rule 2 sticky affinity runs `B` directly on idle `slot-1` without needing `slot-2`!)
   - **Under `globalMaxConcurrency >= 2`:** Permitted **ONLY** if `currentHolding('feature_branch') + 2 <= globalMaxConcurrency`: Tx 1 acquires `L_branch` AND `L_branch_other` in deterministic `ORDER BY resource_key ASC` (preventing AB/BA deadlocks) + `L_slot_old`, detaches both safely, swaps to `L_slot_new` releasing `L_branch_other`, and proceeds under `(L_slot_new, L_branch)`. If capacity is insufficient, returns deterministic `slots_busy` (`SCH_HANDOFF_CAPACITY_UNAVAILABLE`).

### 8.3. Fifteen Mandatory Concurrency & Handoff Scenarios (`P4-V021-R03`)

| # | Scenario | Allowed / Blocked | Lease Ownership & Capacity Count | Git Checkout & Stop / Recovery Behavior |
|---|---|---|---|---|
| 1 | `limit=1`, same feature reuses its slot (`feat/A` on idle `slot-1`) | **ALLOWED** (Rule 2) | `L_slot1 (1/1)`, `L_branchA (1/1)` | Sticky pin `slot-1`; zero switch; warm `Library/`. |
| 2 | `limit=1`, transfer `feat/A` (`slot-1`) to detached idle `slot-2` | **ALLOWED** (Rule 4A) | Continuous `L_branchA (1/1)`; Tx 2 swaps `L_slot1 -> L_slot2 (1/1)` | `slot-1` detached → `slot-2` switches to `feat/A`; zero gap. |
| 3 | `limit=1`, destination `slot-2` holds idle `feat/B` while `feat/A` is on `slot-1` | **BLOCKED** (Rule 4C) | No 2nd `feature_branch` lease acquired (`1/1` respected) | Deterministic `slots_busy` (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`); if `slot-1` idle, Rule 2 uses `slot-1`. *(If `feat/A` is unowned and `slot-2` is only free slot, Rule 4B sequential swap uses peak `1/1`.)* |
| 4 | `limit=1`, another worker is actively running | **BLOCKED** | Existing worker holds `1/1 unity_editor` & `1/1 feature_branch` | Deterministic `slots_busy`; zero interference. |
| 5 | `limit=1`, destination slot has `recovery_blocked` lease | **BLOCKED** | `recovery_blocked` counts as `1/1` holding lease | Returns `blocked_for_recovery`; never touches destination slot. |
| 6 | `limit=2`, two independent features run concurrently | **ALLOWED** | `L_slot1 + L_branchA` & `L_slot2 + L_branchB` (`2/2` each) | Isolated worktrees & `Library/` caches. |
| 7 | `limit=2`, controlled 2-branch handoff displacement (`0` other branches active) | **ALLOWED** (Rule 4C) | Tx 1 acquires `L_branchA + L_branchB` (`ORDER BY resource_key`, `2/2`) + slot lease | Clean detach → release `L_branchB` (`2 -> 1`) → switch `slot-2` to `feat/A`. |
| 8 | Lease expires during detach (`git switch --detach HEAD`) | **ABORTED / BLOCKED** | `L_branch` & `L_slot_old` → `recovery_blocked` (never released in `finally`) | Supervised Git kill + PID exit wait → `WorkflowRecoveryService` recovers after confirmed dead. |
| 9 | Lease expires during Tx 2 slot swap | **ABORTED / BLOCKED** | Tx 2 rolls back on `clock_timestamp()` check; leases → `recovery_blocked` | `slot-old` stays safely detached; recovery clears blocked leases once PID dead. |
| 10 | Competing scheduler attempts to claim destination slot or `feat/A` mid-handoff | **BLOCKED** | Competing claim sees holding `L_branchA` / `L_slot_new` | Competing scheduler receives `slots_busy`. |
| 11 | Atomic Tx 2 slot swap fails (destination grabbed by another feature) | **ABORTED CLEANLY** | Tx 2 rolls back; `L_slot_old` & `L_branchA` cleanly released after verified detached state | Returns `slots_busy`; `slot-old` cleanly detached; zero corruption. |
| 12 | Scheduler restarts mid-handoff (after detach, before destination switch) | **RECOVERABLE** | Expired `L_branch` & `L_slot` → `recovery_blocked` | `WorkflowRecoveryService` verifies PID/Git/Unity dead, inspects `porcelain` (`detached`, clean), clears leases → next poll uses Rule 3 cleanly. |
| 13 | Operator checked out `feat/A` in primary repository | **BLOCKED** (Rule 1) | Zero leases acquired | Fail closed `WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`; primary repo untouched. |
| 14 | Temporary branch lease cannot be acquired (`SCH_SLOT_CONFLICT` / capacity full) | **BLOCKED** | Zero partial leases kept (Tx 1 rolls back atomically) | Deterministic `slots_busy` (`SCH_HANDOFF_CAPACITY_UNAVAILABLE`). |
| 15 | Multiple resource types counted differently (`unity_editor` vs `feature_branch`) | **ENFORCED INDEPENDENTLY** | Separate global advisory locks & `listAllHoldingLeases(resourceType)` per type | Both `unity_editor` AND `feature_branch` admission checks MUST pass; neither can bypass the other. |

### 8.4. FeatureWorkflowRunner Capability Prerequisites (`P4-V02-F05`, `P4-V021-R01`)
`FeatureWorkflowRunner` (`P4-T11`) enforces pre-cycle checks for: (1) verified active revision source baseline (`P4-T05`, `P4-V021-R01`), (2) effective source lineage & contamination guards (`P4-T05`, `P4-T07`, `P4-T09`), (3) concurrency-aware handoff eligibility & lease capacity (`P4-T03`, `P4-V021-R03`), (4) pre-claim provider availability preflight (`P4-T12`), and (5) conservative `per_task` Human Review stopping (`P4-DEC-004 Option A`) vs. `milestone_only` progression. `P4-T13` (multi-project planner & status enrichment) remains independently deployable.

---

## 9. Human Review & Cascading Invalidation Authorization (`P4-D04`, `P4-F05`, `P4-V02-F04`)

### 9.1. Exact Idempotent Human Review Replay
`approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview` enforce exact idempotent replay over `(projectId, featureRecordId, specRevisionId, taskId, attemptId, decision, actor, humanFeedback, authorizedImpactFingerprint, cascadeScope)`: identical active-revision replay returns `{ idempotentReplay: true }`; any conflicting payload fails closed (`WF_REVIEW_CONFLICTING_DECISION`).

### 9.2. Two-Stage Fingerprinted Cascading Invalidation Authorization Contract (`P4-V02-F04`)
Strictly separates **Human Review Decisions (`review_actions`, human-only, immutable)** from **Deterministic System Invalidation (`audit_events`, system-attributable, immutable, matching `spec-governance.ts:1330-1386`)**:
1. **Stage 1 (Dry-Run Impact Discovery — Zero Mutation):** Rejecting `U` without cascade confirmation when `Contaminated_Set(U) = DAG_Descendants(U) ∪ Git_Ancestry_Descendants(U)` contains any non-`Created` task or contaminated artifact fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`), emitting exact affected `{ taskId, taskKey, attemptId, currentState, commitSha, contaminationReason, contaminatedArtifactIds }` and canonical SHA-256 **`impactFingerprint`**.
2. **Stage 2 (Explicit Human Confirmation & Locked Revalidation):** Human re-submits with `--confirm-cascade-fingerprint <sha>` (plus `--cascade-rework-tasks <k1,k2>` if `P4-DEC-003 Option C` is chosen). Inside the locked rework transaction (Section 12), `impactFingerprint` is recomputed on locked `T5`/`T6` rows; any drift fails closed (`WF_CASCADE_FINGERPRINT_MISMATCH`):
   - **Under `P4-DEC-003 Option A (Recommended Primary Baseline):** Records **strictly ONE** human `review_actions (decision = 'rework')` on `U` (**ZERO fabricated `review_actions` on contaminated `T02`/`T03`**); deterministically transitions contaminated `Human Review`/`Failed` tasks to terminal `Blocked` via `audit_events (task.invalidated_by_upstream_rework)`. Recovery requires creating and human-approving a **new immutable `spec_revision` PLUS completing Section 6 Source Baseline Verification (`P4-V021-R01`)**!
   - **Under `P4-DEC-003 Option C (Zero-Migration In-Revision Alternative):** Records explicit human-authorized `review_actions (decision = 'rework')` + fresh `rework` attempt (`Human Review -> Ready`, respecting `source_review_action_id UNIQUE`) for `U` and each explicitly named contaminated `Human Review` task.
   - **Under `P4-DEC-003 Option B:** Requires formal Architecture Change Request + `migrations/0009` for `Blocked -> Ready`.
3. **Fail-Closed Terminal/Active Protections Across All 8 States:** `Running`/`Static Check` → `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`; `Completed` → `WF_REWORK_REQUIRES_NEW_SPEC_REVISION` (immutable approval never revoked); `Blocked` → terminal (`Blocked: []`, zero unsupported `Blocked -> Ready`).

---

## 10. Supervised Fenced Rollback & Workflow Recovery (`P4-D07`, `P4-F03`, `P4-V02-F03`)

### 10.1. Verified External `.recovery-diffs/` Isolation
- `FixedWorktreeManager` constructor (`manager.ts:292-295`) MUST canonicalize (`realpathSync.native`) `recoveryDiffsDir` and fail closed (`WT_RECOVERY_DIR_INSIDE_WORKTREE`) if it overlaps `slotPath` or `repoRoot` (default remains `<worktreesRoot>/.recovery-diffs`).
- Recovery `.patch` + `.json` files are written, `fsync`ed, and SHA-256 verified **before** `git reset --hard`; any preservation error aborts rollback fail-closed before mutating Git.
- `git clean -fd -e Library/ -e **/Library/ -e .recovery-diffs/` preserves Unity `Library/` caches and never uses `-fdx`.

### 10.2. Supervised Git Subprocess Lifecycle & Conditional Lease Disposition
- Existing unleased `rollbackFailedTaskToBeforeRef()` (`manager.ts:1317-1421`, `#assertNoHoldingLeases`) is preserved unchanged for offline manual operator use (`factory worktree rollback`).
- Automated compile-retry and recovery cleanup use `rollbackFailedTaskUnderFencedLease()` backed by `SupervisedGitProcessRunner` (`child_process.spawn`, tracked `childPid`, wall-clock timeout, heartbeat `AbortSignal`, Windows `taskkill /PID <pid> /T /F`, and `isLocalPidAlive(childPid)` exit confirmation).
- **Explicit Platform Limitation:** `AbortSignal` alone does NOT guarantee instantaneous OS subprocess termination. Therefore, **unconditional `finally` lease release is REMOVED**:
  - Release `L_slot + L_branch` ONLY when steps 1–10 verify clean `HEAD === before_task_ref`, clean `git status`, preserved `Library/` & `.recovery-diffs/`, and confirmed zero live Git/Unity PIDs, AFTER persisting `Failed -> Ready` (`compile_retry`).
  - On ANY mid-Git lease expiry, timeout, unconfirmed Windows child PID exit, rollback failure, or post-Git DB error: persist `Failed -> Blocked` (never schedule retry) and transition `L_slot`/`L_branch` to **`recovery_blocked`** (recording `childPid` and phase).
- `WindowsWorktreeLivenessVerifier` (`process-guard.ts:108-176`) is extended to verify zero live `git.exe` child processes targeting `slotPath` in addition to worker PID and `Unity.exe` processes.

---

## 11. Canonical PostgreSQL Lock Order (`P4-F04`, `P4-V02-F02`)

Every multi-table transaction in `@game-factory/core` MUST acquire all explicit row locks, advisory locks, and implicit FK/unique/trigger locks in strictly ascending tier order (and `ORDER BY id ASC` within any multi-row table lock):

```text
Tier 1: pg_advisory_xact_lock(globalConcurrencyAdvisoryLockKey)      [lease admission only]
Tier 2: features               (FOR UPDATE on spec/baseline governance; FOR SHARE on workflow/claim/merge/sign)
Tier 3: spec_revisions         (FOR UPDATE on spec/baseline governance; FOR SHARE on workflow/claim/build/sign)
Tier 4: spec_approvals         (ORDER BY id ASC; FOR SHARE / INSERT — strictly BEFORE T5..T7!)
Tier 5: tasks                  (ORDER BY id ASC; FOR UPDATE on mutation; FOR SHARE on dep/completion check)
Tier 6: task_runs -> task_attempts -> review_actions (ALL T6 locks, reads, AND INSERT/UPDATE writes strictly BEFORE T7!)
Tier 7: pg_advisory_xact_lock(project, resource_type, slot_id/key)   [lease creation only]
        -> resource_leases     (ORDER BY id ASC; FOR UPDATE / FOR SHARE / INSERT)
Tier 8: build_records -> product_artifacts -> release_approvals -> signing_events -> publish_approvals
        (Caller MUST already hold T2..T5 FOR SHARE before INSERT so migrations/0006..0008
         BEFORE INSERT triggers' FOR SHARE checks on spec_revisions/product_artifacts/release_approvals
         are strictly re-entrant and never invert lock order!)
Tier 9: audit_events           (append-only INSERT; FK FOR KEY SHARE targets already-locked T2..T6 rows)
```

- **`approveSpecRevision` (`P4-V02-F02` — Option A Reordering):** Optional `diskArtifacts` verification runs pre-tx; inside tx executes `T2 features(U) -> T3 spec_revisions(U) -> T4 spec_approvals(S + INSERT with manageFeatureState=false) -> T5 prior tasks ORDER BY id(U) -> T6 prior task_runs/task_attempts ORDER BY id(U) -> T7 prior resource_leases ORDER BY id(S) -> [updates on held T2/T5/T6] -> T9 audit(I)`. Any `WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH` rolls back the uncommitted T4 insert atomically.
- **Qualified Concurrency Claim:** Eliminates all known internal lock inversions across all 13 audited Control Plane operations without claiming mathematical deadlock impossibility against external SQL clients. Enforces bounded `SET LOCAL lock_timeout = '5000ms'` and max-2 bounded retry on SQLSTATE `40P01`/`55P03` **strictly for pure DB-only transactions** (never retrying after external Git/FS/LLM/signing side effects).

---

## 12. Corrected Rework Transaction Ordering & Constraint Analysis (`P4-V021-R02`)

### 12.1. Source-Verified Constraint & Implicit Lock Audit (`rejectTaskForRework`)
Inspection of [engine.ts](../../packages/core/src/workflow/engine.ts#L1422-L1510), [tasks.ts](../../packages/core/src/repositories/tasks.ts#L586-L745), and [0001_initial_factory_schema.sql](../../migrations/0001_initial_factory_schema.sql#L199-L289) establishes every lock acquired during `INSERT INTO review_actions` and `INSERT INTO task_attempts`:
- **`review_actions` INSERT:** Acquires unique B-tree index lock on `review_actions.idempotency_key` (`0001:258`), FK `FOR KEY SHARE` locks on `projects(id)`, `features(id)` (T2), `spec_revisions(id, spec_revision)` (T3), `tasks(id)` (T5), `task_attempts(id)` (T6). Zero `BEFORE INSERT` triggers (`trg_review_actions_immutable` is `BEFORE UPDATE OR DELETE` only).
- **`task_attempts` INSERT (T6):** Acquires unique B-tree index locks on `task_attempts.idempotency_key` (`0001:216`), `uq_task_attempts_task_attempt_number (task_id, attempt_number)` (`0001:226`), `uq_task_attempts_one_active_per_task (task_id) WHERE state IN ('Ready','Running','Static Check')` (`0001:239`), and `source_review_action_id UNIQUE` (`0001:218`), plus FK `FOR KEY SHARE` locks on `task_runs(id)` (T6), `tasks(id)` (T5), `spec_revisions(id)` (T3), and newly inserted `review_actions(id)` (T6). Zero `BEFORE INSERT` triggers.
- **Why v0.2.1 Was Deficient:** Executing `INSERT INTO task_attempts` (T6) *after* `T7 resource_leases(S)` placed Tier 6 unique-index and FK checks after Tier 7, violating strict ascending tier discipline.

### 12.2. Corrected Strict Tier-Ordered Rework Sequence (Option A — Zero Lock-Order Exceptions, Zero Schema Migration)
All Tier 6 reads, row locks, `review_actions` inserts, `task_attempts` inserts, and `tasks`/`task_runs` updates execute **strictly BEFORE Tier 7 `resource_leases` locking** inside ONE atomic PostgreSQL transaction:

```text
Pre-Tx (Read-Only):
  Compute candidate Git-ancestry descendants via `git merge-base --is-ancestor` (no DB tx open)

Single Atomic PostgreSQL Transaction (Strict Ascending T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9):
  1. [T2 -> T3 -> T4] assertSpecRevisionApproved()
       -> features(S) -> spec_revisions(S) -> spec_approvals(S)
  2. [T5] Lock ALL active-revision tasks ORDER BY id ASC FOR UPDATE
       -> Recompute exact Contaminated_Set(U) = DAG_Descendants(U) ∪ Git_Ancestry_Descendants(U)
       -> Fail closed if any contaminated task is Running / Static Check (WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM)
          or Completed (WF_REWORK_REQUIRES_NEW_SPEC_REVISION)
       -> Recompute impactFingerprint; fail closed if unconfirmed (WF_CASCADE_CONFIRMATION_REQUIRED)
          or drifted (WF_CASCADE_FINGERPRINT_MISMATCH)
  3. [T6a] Lock existing task_runs (ORDER BY id ASC FOR UPDATE) and existing task_attempts (ORDER BY id ASC FOR UPDATE)
       for U and all affected tasks; check review_actions by idempotency_key (FOR SHARE) for exact replay vs conflict
       -> If exact idempotent replay on active revision: return { idempotentReplay: true } (zero writes)
  4. [T6b] Execute ALL Tier 6 writes while T2..T6a locks are held (BEFORE T7!):
       -> INSERT INTO review_actions (strictly U under Option A; U + explicitly named Option C tasks under Option C)
       -> INSERT INTO task_attempts (new rework attempt(s) linked via source_review_action_id)
       -> UPDATE already-locked tasks & task_runs (and Option A stale task_attempts -> 'Blocked')
  5. [T7] Lock holding leases ORDER BY id ASC FOR SHARE:
       SELECT id, slot_id, task_id, resource_type, status FROM resource_leases
       WHERE project_id = $1 AND status IN ('active', 'recovery_blocked')
         AND (task_id = ANY($affectedTaskIds::uuid[])
              OR (resource_type = 'feature_branch' AND resource_key = $featureBranchKey))
       ORDER BY id ASC FOR SHARE
       -> IF ANY ROW RETURNED: THROW WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM!
          **ATOMIC ROLLBACK GUARANTEE:** PostgreSQL rolls back the entire transaction —
          including the uncommitted review_actions INSERT, task_attempts INSERT, and tasks/task_runs UPDATEs.
          Zero partial rows survive; caller receives an explicit error, NEVER a false review success!
  6. [T9] INSERT INTO audit_events (review.rework_attempt_created + task.invalidated_by_upstream_rework)
  7. COMMIT
```

### 12.3. Twelve Mandatory Rework Concurrency Scenarios (`P4-V021-R02`)
1. **Rework vs. scheduler claim (`scheduleNextTask`):** Both acquire `T2(S) -> T3(S) -> T4(S) -> T5(ORDER BY id) -> T6 -> T7` in identical ascending order; serialize cleanly with zero inversion.
2. **Rework vs. active downstream task:** `T5` sees `Running`/`Static Check` (or `T7` sees holding lease) → fails closed `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`; full tx rollback.
3. **Rework vs. `approveSpecRevision`:** `approveSpecRevision` locks `T2 features(U)`, rework locks `T2 features(S)` → strict serialization at Tier 2; stale revision fails closed with `WF_SPEC_REVISION_SUPERSEDED`.
4. **Rework vs. concurrent rework request:** Serialize at `T5 tasks[U](U)`; second request observes `U` already in `Ready` (`WF_STALE_STATE`) or hits exact replay if same `idempotency_key`.
5. **Identical review replay:** Step 3 (`T6a`) detects exact match on `(idempotency_key, task, attempt, decision, actor, feedback, impactFingerprint, cascadeScope)` on active revision → `{ idempotentReplay: true }`.
6. **Conflicting review replay:** Same `idempotency_key` with different decision/feedback/fingerprint/scope → fails closed `WF_REVIEW_CONFLICTING_DECISION`.
7. **Rework attempt uniqueness conflict:** `uq_task_attempts_one_active_per_task` / `source_review_action_id UNIQUE` / `attempt_number` serialized by `T5 tasks(U)` + `T6 task_attempts(U)` and mapped cleanly to `WF_DUPLICATE_IDEMPOTENCY_KEY`.
8. **Cascade fingerprint mismatch:** Concurrent change to any task in `Contaminated_Set(U)` detected at Step 2 (`T5`) → `WF_CASCADE_FINGERPRINT_MISMATCH` before any writes occur.
9. **Lease acquired/active detected at Tier 7 after Tier 6 inserts:** Step 5 (`T7`) throws `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM` → full PostgreSQL rollback of uncommitted Step 4 inserts!
10. **DB transaction rollback after uncommitted `review_actions` INSERT:** Zero rows remain in `review_actions`, `task_attempts`, `tasks`, `task_runs`, or `audit_events`; caller receives deterministic failure.
11. **FK conflict under concurrent transaction:** All FK parent rows (`features`, `spec_revisions`, `tasks`, `task_runs`, `task_attempts`) are locked at `T2..T6a` before any INSERT; zero FK lock-order inversion.
12. **Deadlock (`40P01`) / lock timeout (`55P03`) bounded retry:** Pure DB-only rework transaction retries at most 2x with deterministic jitter; if still contended, fails closed cleanly with zero external side effects.

---

## 13. External I/O Transaction Boundaries & 13-Operation Lock Matrix (`P4-F04`, `P4-V02-F02`, `P4-V021-R02`)

Long-running Git, filesystem, Unity, or signing commands NEVER hold a PostgreSQL transaction open; all external I/O uses the **3-Phase Protocol** (Phase A short locked pre-op tx → Phase B supervised external I/O under fenced leases → Phase C short locked post-op revalidation tx with rollback/cleanup on conflict).

| Operation | Corrected v0.2.2 Lock Order (100% Strictly Ascending `T1..T9`, Zero Exceptions) | Implicit FK / Unique / Trigger Audit | External I/O & TOCTOU Safeguard |
|---|---|---|---|
| **`markTaskReady`** (`engine.ts:417-522`) | `T2(S) -> T3(S) -> T4(S) -> T5[target+upstreams ORDER BY id](U/S) -> T6(I) -> T9(I)` | FKs on held `T2/T3/T5`; `uq_task_attempts_one_active_per_task` | None |
| **`scheduleNextTask`** (`scheduler.ts:557-687`) | `T1 -> T2(S) -> T3(S) -> T4(S) -> T5[all rev tasks ORDER BY id](S) -> T6[attempts](S) -> T7[slot+branch ORDER BY key](I) -> T9(I)` | FKs on held `T5/T6`; `uq_resource_leases_one_holding_*` | Pre-claim baseline + porcelain check; rechecked under continuous `L_branch` |
| **`startClaimedTask`** (`scheduler.ts:785-806`) | `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6(U) -> T7[slot+branch ORDER BY id](S + clock_timestamp()) -> T9(I)` | None beyond T2..T7 | Fresh post-lock `clock_timestamp()` check |
| **`approveSpecRevision`** (`spec-governance.ts:1007-1483`) | `T2(U) -> T3(U) -> T4(S + I) -> T5[prior ORDER BY id](U) -> T6[prior runs/attempts ORDER BY id](U) -> T7[prior leases ORDER BY id](S) -> [updates on held T2/T5/T6] -> T9(I)` | `spec_approvals` FKs on held `T2/T3`; zero `BEFORE INSERT` triggers; atomic rollback on T5/T7 block | Optional `diskArtifacts` verified pre-tx |
| **`recordSourceBaselineVerification`** *(new `P4-T05`/`P4-T14`)* | `T2(U) -> T3(U) -> T4(S) -> T9[baseline audit/table](I)` | Serialized by `T2/T3(U)`; Path A2 adds DB-level `UNIQUE` + FK + `chk_human_actor` | 3-phase: Git commit/tree/diff inspected pre-tx; revalidated at every claim/build |
| **`approveTaskInHumanReview`** (`engine.ts:1296-1413`) | `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6[runs/attempts(U) + review_actions(I)] -> T9(I)` | `review_actions` FKs on held `T2..T6`; `uq_review_actions_one_approve_per_attempt` | Exact idempotent replay |
| **`rejectTaskForRework`** (`engine.ts:1422-1510`) | **`T2(S) -> T3(S) -> T4(S) -> T5[all rev tasks ORDER BY id](U) -> T6[runs/attempts(U) + review_actions(I) + new rework attempts(I) + updates] -> T7[descendant + branch leases ORDER BY id](S) -> T9(I)`** | ALL FK & unique locks acquired strictly at `T2..T6` BEFORE `T7`; atomic rollback on T7 block (`P4-V021-R02`) | Pre-tx `git merge-base` + locked `impactFingerprint` revalidation |
| **`completeStaticCheckPass`** (`engine.ts:744-854`) | `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6(U) -> T7[slot+branch](S + clock_timestamp()) -> T9(I: audit + manifest + remediation)` | FKs on held `T2..T6` | Post-commit trailer verified pre-tx; T2..T4 & T7 rechecked in tx |
| **`recordVerifiedBuildAndArtifact`** (`artifacts-release.ts:512-980`) | `T2(S) -> T3(S) -> T4(S) -> T5(S) -> T6(S) -> T7[slot+branch](S + clock_timestamp()) -> T8[build + artifact](I) -> pre-commit clock_timestamp() -> T9(I)` | `product_artifacts` FKs on held `T2..T6` | Pre/post-build baseline + lineage + SHA-256 verification |
| **`rollbackFailedTaskUnderFencedLease`** (`manager.ts`, `P4-T04`) | 3-Phase: Phase A `T7(S + clock_timestamp())` → Phase B supervised Git + external `.recovery-diffs/` → Phase C `resolveFailedTask` (`T2..T7`) → conditional `T7` release OR `recovery_blocked` | None out-of-order | Supervised PID kill + verified exit + no `finally` release |
| **`reconcileCommittedTaskSha`** (`manager.ts:1145-1306`) | 3-Phase: Phase A recovery `T7` → Phase B `git rev-parse/log` trailer verify → Phase C `T2(S) -> T3(S) -> T4(S) -> T5(U) -> T6(U) -> T7(S) -> T9(I)` | FKs on held `T2..T6` | Trailer CAS (`commit_sha IS NULL`, `Static Check`) |
| **`recoverBlockedLeaseWithVerifier` / `clearBlockedLeaseByOperator`** (`leases.ts:661-782`) | Single-table `T7(U WHERE status='recovery_blocked' AND fencing_token=$2) -> T9(I)` | None (`T2..T6` untouched) | Worker PID + Unity + Git child liveness probe |
| **`mergeFeatureBranchIntoBase`** (`manager.ts:1430-1543`) & **`handleReleaseSignCommand`** (`commands.ts:2317-2800`) | 3-Phase: Phase A locked `T2..T5` (+ `T7` for merge / `T8` for sign) checking Model A + baseline + lineage → Phase B supervised `git merge --no-ff` / `O_CREAT \| O_EXCL` signing → Phase C locked `T2(S) -> T3(S) -> T4(S) -> T5(S) -> T8[product_artifacts(S) -> release_approvals(S)]` BEFORE `INSERT` → `T9(I)` | `migrations/0006`–`0008` `BEFORE INSERT` triggers' `FOR SHARE` locks are strictly re-entrant on held `T2..T5` & `T8` | Conflict rolls back DB + `--abort` / `unlinkRegularFileIfIdentityMatches` |

---

## 14. Source, Manifest & Artifact Provenance (`P4-D08`, `P4-V02-F01`, `P4-V021-R01`)

All six additive Phase 4 contracts:
1. **`MultiTaskNodeExtension`** (`TASKS.json` optional fields: `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`; versioned per `P4-DEC-001`).
2. **`UpstreamTaskContextPacket`** (read-only `upstreamContext` sourced exclusively from verified-baseline, non-invalidated active-revision upstream attempts; bounded bytes, secret-scanned, writable `allowedPaths === task.scope`).
3. **`SourceBaselineVerificationRecord`** (`P4-V021-R01`: binds `projectId`, `featureRecordId`, `specRevisionId`, `specRevision`, `snapshotHash`, `featureBranch`, `baselineCommitSha`, `baselineTreeSha`, `verificationMethod`, `resolvedPriorInvalidationIds`, `humanActor`, `idempotencyKey`, `verifiedAt`).
4. **`TaskOutputManifest`** (`task.output_manifest.recorded` + non-release `product_artifacts` per `P4-DEC-005`; binds `attemptId`, `baselineCommitSha`, `beforeTaskRef`, `commitSha`, `upstreamAttemptIds`, `changedPaths`, `importedAssets`, `buildArtifactId`).
5. **`ReworkInvalidationAndRemediationRecords`** (`task.invalidated_by_upstream_rework` with `authorizedImpactFingerprint`, `dagDescendants`, `gitAncestryDescendants`, `invalidatedAttemptIds`, `contaminatedArtifactIds`; `task.rework_remediation.recorded` with `remediatesAttemptIds`, `remediatesCommitShas`, `remediationAttemptId`, `remediationCommitSha`).
6. **`FeatureOrchestrationCycleReport` & `FeatureCompletionReport`** (`0` Control Plane LLM tokens; additive `sourceBaselineStatus`, `dagSummary`, `contaminatedTaskKeys`, `unresolvedRemediations` preserving 100% of Model A + F03 JSON keys).

---

## 15. Computed Feature Completion & Build Integration (`P4-D06`)

- **Model A Preserved:** Zero `feature_finalizations` table, zero `completed_at` column, zero `factory feature finalize`, zero write paths for `features.status = 'completed'`. `WorkflowEngine.checkFeatureCompletionEligibility()` runs inside `REPEATABLE READ READ ONLY` by default (F05), and inside locked `T2..T5` transactions for mutations.
- **Build & Artifact Gates:** Pre-build `verifyWorktreeSourceProvenance()` enforces **both** `verifyActiveRevisionSourceBaseline()` (`VERIFIED_CLEAN_BASELINE | VERIFIED_REMEDIATED_BASELINE`) AND `isSourceLineageCurrentlyValid()`. `recordVerifiedBuildAndArtifact()` uses harmonized `T2..T8` lock ordering. Old contaminated APKs (`C2`) remain permanently blocked across revisions (`REL_ARTIFACT_CONTAMINATED_BY_REWORK`); new APKs built from verified remediation baselines + valid attempts pass cleanly. iOS `iosMetadataPort` threads verified `gitCommitSha` per `P4-DEC-006` (preserving `DEFERRED_PLATFORM_UNAVAILABLE` on Windows).

---

## 16. Representative Normal Multi-Task Workflow (Design Example Only)

> **Design Example Only (Not Executed):** Feature *Interactive Market Stall* (`T01` Codex Gameplay → `T02` Asset Script [DAG-independent] → `T03` Antigravity UI [`depends_on: T01`] → `T04` Codex + Unity Builder Scene [`depends_on: T01..T03`, `milestone: true`] → `T05` `ci_build` Android APK [`depends_on: T04`, `end_of_feature: true`]), default `per_task` (`P4-DEC-004 Option A`), `globalMaxConcurrency = 1`.

```mermaid
sequenceDiagram
  autonumber
  participant H as Human Owner
  participant CP as Control Plane (0 LLM)
  participant W as Stateless Worker / Unity
  participant S1 as Worktree slot-1 (feat/interactive-market-stall)

  H->>CP: factory spec approve (rev-0001, exact hash; strict T2..T9 lock order)
  H->>CP: factory run feature --commit (per_task default, concurrency=1)
  CP->>S1: verifyActiveRevisionSourceBaseline -> VERIFIED_CLEAN_BASELINE (C0 + C0^{tree})
  CP->>CP: Pre-claim provider preflight PASS (P4-T12)
  CP->>S1: Porcelain check -> slot-1 detached/free -> Claim T01 (L_slot1 1/1 + L_branch 1/1)
  CP->>W: Route ROUTE_CORE_COMPLEX_CODEX -> Codex
  W->>S1: Switch -c feat/interactive-market-stall (C0) -> Edit -> Static Check PASS -> Commit C1
  CP->>CP: T01 -> Human Review (commit=C1, outputManifest persisted); release leases
  CP-->>H: STOP (STOPPED_AWAITING_HUMAN_REVIEW: C1 unapproved; T02 blocked per P4-F02)
  H->>CP: factory review --task T01 --decision approve -> T01 Completed
  H->>CP: factory run feature --commit
  CP->>S1: Sticky affinity pins idle slot-1 (1/1 slot, 1/1 branch) -> Claim T02 (HEAD=C1) -> Commit C2 -> Human Review
  CP-->>H: STOP (T02 awaiting Human Review)
  H->>CP: Approve T02 -> Run & approve T03 (C3) -> Run & approve T04 (C4, milestone) -> Run & approve T05 (APK at C4)
  H->>CP: factory status --json -> REPEATABLE READ snapshot -> eligibleForCompletion=true (Model A)
```

---

## 17. Representative Revision-Switch, Baseline Verification & Rework Workflow (Design Example Only)

Suppose *Interactive Market Stall* (`rev-0001`, `milestone_only`) commits `T01 -> C1`, `T02 -> C2` (old `ART_OLD` + old `APK_C2`), and `T03 -> C3_old`:
1. **Stage 1 Dry-Run Rejection (`P4-V02-F04`):** Human runs `factory review --task T01 --decision rework --note "Add cooldown"` without confirmation → Control Plane fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) returning exact `Contaminated_Set = {T02, T03, T04, T05}` and `impactFingerprint = <fp>`.
2. **Stage 2 Confirmed Rejection (`P4-V02-F04`, `P4-V021-R02`):** Human re-submits with `--confirm-cascade-fingerprint <fp>`. Inside one strict `T2 -> T3 -> T4 -> T5 -> T6 (review_actions + task_attempts INSERT + updates) -> T7 (resource_leases FOR SHARE) -> T9` transaction:
   - *(If an active lease were found at Step T7, PostgreSQL atomically rolls back ALL Step T6 inserts!)*
   - **Under `P4-DEC-003 Option A`:** Persists strictly 1 human `review_actions` on `T01` (zero fabricated rows on `T02`/`T03`), invalidates `T02`/`T03 -> Blocked` via `audit_events`, and marks `C1`, `C2`, `ART_OLD`, and `APK_C2` permanently invalidated.
3. **Cross-Revision Source Baseline Verification (`P4-V021-R01`):**
   - Operator imports and human-approves **`rev-0002`** while `feat/interactive-market-stall` is still at `HEAD = C2`.
   - Attempting `factory run feature --revision rev-0002` **FAILS CLOSED (`CONTAMINATED_BASELINE` / `UNVERIFIED_BASELINE`)** — approving `rev-0002` spec does NOT certify `HEAD = C2`!
   - Operator appends a human-reviewed remediation commit **`C_rem`** on `feat/interactive-market-stall` reverting/correcting the invalidated `C1`/`C2` source changes, inspects exact diff and `C_rem^{tree}`, and runs `factory spec verify-baseline --revision rev-0002 --hash <rev2Hash> --commit <C_rem> --tree <C_rem_tree> --method verified_remediation_commit --actor <human>`.
   - `verifyActiveRevisionSourceBaseline()` now returns **`VERIFIED_REMEDIATED_BASELINE`**.
4. **Post-Remediation Execution & Release:** `rev-0002` tasks execute cleanly on top of `C_rem`, commit `C4+`, and build fresh `APK_REV2`:
   - Old `APK_C2` (`rev-0001`) remains **permanently blocked** (`STALE_SUPERSEDED_REVISION` + `REL_ARTIFACT_CONTAMINATED_BY_REWORK`).
   - New `APK_REV2` (`rev-0002`, built on verified `C_rem -> C4+`) passes provenance, Model A completion, and release gates cleanly!

*(Note: Under `P4-DEC-003 Option C` in-revision `--cascade-rework`, `T01` remediates `C1 -> C3` via Rule 3 Self-Remediation Exception on `rev-0001`, `T02`/`T03` re-execute to `C4+` after `C3`, old `C2`/`APK_C2` stay permanently invalidated, and post-remediation `C4+` becomes eligible per Section 7.2 without raw-ancestry false positives.)*

---

## 18. Failure & Recovery Scenarios Matrix

| # | Failure Scenario | Persistent State | Safe Recovery Behavior | Operator Boundary |
|---|---|---|---|---|
| 1 | **New spec revision approved while `HEAD` still holds invalidated `C2` (`P4-V021-R01`)** | `rev-0002` active; zero baseline record | `verifyActiveRevisionSourceBaseline` returns `UNVERIFIED_BASELINE` / `CONTAMINATED_BASELINE`; blocks scheduler, worker, build, release. | Human creates/reviews remediation commit & runs `factory spec verify-baseline`. |
| 2 | **Out-of-band commit or tree mismatch after baseline verification (`P4-V021-R01`)** | Verified baseline `(C_rem, tree)` mismatches live `HEAD` | Fails closed (`SOURCE_IDENTITY_MISMATCH`) at claim/prepare/build. | Operator diagnoses unexpected branch mutation before re-verifying. |
| 3 | **Rework transaction hits holding lease at Tier 7 after Tier 6 inserts (`P4-V021-R02`)** | Full PostgreSQL rollback (0 rows inserted) | Caller receives `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`; never a false success. | Wait for active worker or run `factory recover`, then retry review. |
| 4 | **Handoff displacement requires 2nd `feature_branch` lease at `globalMaxConcurrency = 1` (`P4-V021-R03`)** | Zero limit violation; zero partial leases | Deterministic `slots_busy` (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`); sticky affinity used when preferred slot idle. | Operator runs on existing sticky slot or raises concurrency limit to `2` if 2-slot hardware permits. |
| 5 | **Lease expires during active `git reset` or `git clean` (`P4-V02-F03`)** | Task `Blocked`; `L_slot`/`L_branch` → `recovery_blocked` (no `finally` release) | Supervised `taskkill /T /F` + PID exit verification → `WorkflowRecoveryService` completes idempotent rollback only after confirmed exit. | `factory lease clear` if Windows PID exit cannot be auto-confirmed. |
| 6 | **Crash after `slot-1` detach before `slot-2` switch (`P4-V02-F05`, `P4-V021-R03`)** | `L_branch`/`L_slot` expire → `recovery_blocked`; `slot-1` detached | `WorkflowRecoveryService` verifies PID/Git/Unity dead, confirms clean detached state, clears leases → next poll claims free slot cleanly. | Operator inspection only if dirty or liveness unreliable. |
| 7 | **Git commit OK, DB SHA persist failed (`P4-D07`)** | `HEAD` has trailer commit; DB `commit_sha = NULL`, `Static Check` | `WorkflowRecoveryService` runs `reconcileCommittedTaskSha` + `completeStaticCheckPass` in strict `T2..T9` order (zero duplicate commits). | `factory recover --reconcile-committed`. |
| 8 | **Recovery diff write fails before `git reset` (`P4-V02-F03`)** | Worktree untouched; task `Blocked`; slot `recovery_blocked` | Aborts fail-closed BEFORE running `git reset`/`git clean`; preserves dirty edits on disk. | Operator resolves disk/permissions before manual `factory worktree rollback`. |

---

## 19. Compatibility Impacts, Persistence Trade-Offs & Residual Risks

### Compatibility Impacts
- **Existing `TASKS.json` v1.0 & CLI Status JSON:** 100% backward-compatible.
- **Existing SQL Migrations (`migrations/0001`–`0008`):**
  - `P4-V021-R02` (reordered `rejectTaskForRework`) and `P4-V021-R03` (concurrency-aware handoff) require **ZERO database migrations**.
  - `P4-V021-R01` (source baseline verification) can run with **zero migrations** under `P4-DEC-005 Path A1` (`audit_events` serialized by `T2/T3 FOR UPDATE` — with the documented caveat of no DB-level `UNIQUE`/`chk_human_actor` constraint against direct SQL writes), OR with **additive `migrations/0009`** under `Path A2` (`spec_revision_source_baselines` table with full DB-level constraints). The Human System Owner chooses explicitly in `P4-DEC-005`!

### Documented Residual Risks
1. **External-I/O Crash Window (`P4-F04`):** A crash between external Git/FS/signing completion and Phase C DB commit is mitigated via `WorkflowRecoveryService`, Git trailers, and identity-guarded cleanup.
2. **DB-Bypass Trade-Off Under `P4-DEC-005 Path A1` (`P4-V021-R01`):** Choosing zero-migration `audit_events` for source baseline records relies on Control Plane `T2/T3(U)` serialization rather than a PostgreSQL `UNIQUE` index; choosing `Path A2` (`migrations/0009`) closes this gap at the cost of one additive migration.
3. **Unkillable Windows OS Subprocess (`P4-V02-F03`):** OS/AV holds can delay child termination; mitigated by keeping `L_slot` strictly `recovery_blocked` until PID exit is verified or operator intervenes.
4. **External SQL Lock-Order Regressions (`P4-F04`, `P4-V02-F02`, `P4-V021-R02`):** Internal 13-op lock inversions are eliminated, while bounded `lock_timeout`, `40P01`/`55P03` bounded retries, and `P4-T15` concurrency tests guard against regressions.
5. **Pre-Production Gates (Deferred):** `P3H-004`, `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`, and non-local `P3H-001-F03` rollout remain separate pre-production prerequisites.

---

## 20. Updated Owner Decision Register (`P4-DEC-001`–`P4-DEC-006`)

> **Governance Rule:** None of the six decisions below is approved. Every decision remains pending explicit Human System Owner selection.

### `P4-DEC-001` — `TASKS.json` Schema Versioning
- **Recommended Option:** **Option B** (accept `"1.0"` verbatim; `"1.1"` unlocks optional Phase 4 fields `context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`).
- **Required Safeguards:** `additionalProperties: false`, DAG ancestor checks, `ASSET_MANIFEST.json` cross-checks, forbid `.unity`/`.prefab`/`.meta` in `read_only_scope`.
- **Affected Tasks:** `P4-T01`, `P4-T08`, `P4-T09`, `P4-T10`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-002` — Rework Git Strategy, Effective Remediation Lineage & Cross-Revision Baselines (`P4-F02`, `P4-V02-F01`, `P4-V021-R01`)
- **Recommended Option:** **Option A** (append-only forward-rework commits on `feat/<feature-id>` paired with effective remediation lineage `isSourceLineageCurrentlyValid` AND mandatory cross-revision `verifyActiveRevisionSourceBaseline`).
- **v0.2.2 Update (`P4-V021-R01`):** Activating a new `spec_revision` (`rev-0002`) **NEVER** automatically cleans existing Git source at `HEAD`. Within one revision, forward-rework achieves valid lineage via verified remediation commits (`C1 -> C3 -> C4`); across revisions, `rev-0002` requires explicit Section 6 Source Baseline Verification (`VERIFIED_CLEAN_BASELINE` or `VERIFIED_REMEDIATED_BASELINE`) proving `HEAD^{commit}` and `HEAD^{tree}` are free of unresolved prior-revision contamination.
- **Required Safeguards:** Permanent invalidation of `C1`/`C2` attempts & artifacts; scoped Self-Remediation Exception; mandatory cross-revision baseline verification; zero Git history rewriting.
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-003` — Stale Downstream Recovery & Cascading Authorization (`P4-F05`, `P4-V02-F04`, `P4-V021-R01`)
- **Options:**
  - **Option A (Recommended Primary Baseline — Terminal `Blocked` + New Immutable Spec Revision + Mandatory Source Baseline Verification):** Stage 1 impact preview + Stage 2 `--confirm-cascade-fingerprint`; strictly 1 human `review_actions` on `U` (**zero fabricated rows on `T02`/`T03`**); deterministic system invalidation in `audit_events`. Recovery requires approving a **new immutable `spec_revision` AND passing Section 6 Source Baseline Verification (`P4-V021-R01`)** — Option A **cannot** bypass source baseline verification!
  - **Option B (New `Blocked -> Ready` Transition):** Same fingerprinted invalidation + Architecture Change Request amending Approved Architecture v1.0 §7 + additive `migrations/0009`.
  - **Option C (Zero-Migration In-Revision Alternative — Explicit Human `--cascade-rework`):** Stage 1 preview + Stage 2 explicit human `--cascade-rework-tasks` naming each `Human Review` task + `impactFingerprint`; distinct human-authorized `review_actions (decision = 'rework')` + fresh `rework` attempts (`Human Review -> Ready`).
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T12`, `P4-T14`, `P4-T15`.
- **Current Decision Status:** `REQUIRES_REVISED_OWNER_DECISION`

### `P4-DEC-004` — Feature Runner Stop Policy & Concurrency-Aware Handoff (`P4-F02`, `P4-V021-R03`)
- **Recommended Option:** **Option A** (conservative stop on first `Human Review` under `per_task` whenever any committed task on `feat/<feature-id>` is unapproved; `milestone_only` continues non-milestone tasks until milestone/contamination/rework boundaries) combined with **Concurrency-Aware Handoff Admission** (Section 8.2: zero bypass of `globalMaxConcurrency = 1`; deterministic `SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT` when a 2-branch displacement would violate limit `1`).
- **Affected Tasks:** `P4-T03`, `P4-T05`, `P4-T11`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

### `P4-DEC-005` — Manifest, Remediation & Source Baseline Persistence (`P4-V02-F01`, `P4-V021-R01`)
- **Problem:** How should `TaskOutputManifest`, remediation lineage, and **new-revision `SourceBaselineVerificationRecord`** evidence be persisted given immutable `product_artifacts` and `audit_events` lacking DB-level `UNIQUE`/`chk_human_actor` constraints?
- **Options:**
  - **Option A1 (Recommended Zero-Migration Path — With Documented Caveat):** Persist `TaskOutputManifest`, invalidations, remediations, and `spec_revision.source_baseline_verified`/`rejected` in immutable `audit_events` serialized under `T2/T3(U)` + non-build outputs in `product_artifacts`, deriving validity from attempt-level provenance + baseline commit/tree identity. *Open caveat: `audit_events` cannot enforce DB-level `UNIQUE`/`chk_human_actor` against direct out-of-band SQL writes.*
  - **Option A2 (Strongest DB-Enforced Path — Additive `migrations/0009`):** Keep `TaskOutputManifest`/remediations in `audit_events` + `product_artifacts`, AND add an immutable `spec_revision_source_baselines` table (`UNIQUE (spec_revision_id)`, `UNIQUE (idempotency_key)`, composite FK `(spec_revision_id, spec_revision, snapshot_hash)`, `chk_human_actor`, `trg_immutable`). *Requires explicit owner approval for additive `migrations/0009`.*
  - **Option B:** Dedicated tables for both manifests and source baselines via `migrations/0009`.
- **Recommended Option:** **Option A1** if owner prioritizes zero Phase 4 schema migrations (with Control Plane `T2/T3(U)` serialization and fail-closed conflict checks), OR **Option A2** if owner requires DB-level uniqueness/human-actor enforcement matching `spec_approvals` *(explicit owner decision required before implementing `P4-T05`/`P4-T09`)*.
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T13`, `P4-T14`, `P4-T15`.
- **Current Decision Status:** `REQUIRES_REVISED_OWNER_DECISION`

### `P4-DEC-006` — iOS Source Provenance Parity
- **Recommended Option:** **Option A** (thread verified `gitCommitSha` into `iosMetadataPort` in `P4-T10`, verified via deterministic Windows unit tests; preserves `DEFERRED_PLATFORM_UNAVAILABLE` on Windows and zero fabricated iOS PASS).
- **Affected Tasks:** `P4-T10`, `P4-T15`.
- **Current Decision Status:** `PENDING_OWNER_APPROVAL`

---

## 21. Explicit Non-Goals & Human Approval Boundaries

This document is **`PROPOSED — Pending Human System Owner Approval`**. Approval of this architecture **does not** automatically authorize:
- Starting Phase 4 runtime implementation (`P4-T01`–`P4-T15`).
- Executing any SQL migration (including optional `P4-DEC-005 Option A2` `migrations/0009`) or deploying `P3H-001-F03` to non-local databases.
- Approving any source baseline or running live multi-task demos (`P4-M1`).
- Production Android/iOS signing, store publishing, or Git commit/push/deployment.

---

## Appendix A — Prior Review Corrections Preserved (`P4-F01`–`P4-F05`)

| Finding | Summary of Preserved Contract | Primary Sections | Affected Tasks |
|---|---|---|---|
| **`P4-F01`** | Live `git worktree list --porcelain` sticky affinity + continuous-owner handoff (refined by `P4-V02-F05` & `P4-V021-R03`) | Section 8 | `P4-T03`, `P4-T06`, `P4-T11`, `P4-T13`, `P4-T14`, `P4-T15` |
| **`P4-F02`** | DAG vs. Git ancestry separation + conservative `per_task` stop + remediation lineage (refined by `P4-V02-F01` & `P4-V021-R01`) | Sections 5, 6, 7 | `P4-T03`, `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T15` |
| **`P4-F03`** | Dual rollback modes (`rollbackFailedTaskUnderFencedLease` + preserved offline rollback; refined by `P4-V02-F03`) | Section 10 | `P4-T04`, `P4-T06`, `P4-T14`, `P4-T15` |
| **`P4-F04`** | F05 `REPEATABLE READ READ ONLY` snapshots + strict `T1..T9` lock order + 3-phase external I/O (refined by `P4-V02-F02` & `P4-V021-R02`) | Sections 11–13 | `P4-T02`, `P4-T03`, `P4-T06`, `P4-T14`, `P4-T15` |
| **`P4-F05`** | Lawful 8-state stale-task recovery preserving `Blocked: []` & `Completed: []` (refined by `P4-V02-F04`) | Section 9 | `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15` |

---

## Appendix B — Prior Contract Consistency Corrections Preserved (`P4-V02-F01`–`P4-V02-F05`)

| Finding | Summary of Preserved Contract | Primary Sections | Affected Tasks |
|---|---|---|---|
| **`P4-V02-F01`** | Attempt-level remediation boundary (`isSourceLineageCurrentlyValid`) preventing raw-ancestry false positives on forward-rework `C3`/`C4` while keeping `C1`/`C2` permanently invalidated (extended across revisions by `P4-V021-R01`) | Sections 6, 7, 14 | `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T15` |
| **`P4-V02-F02`** | `approveSpecRevision` reordered to strict `T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9` + re-entrant `migrations/0006`–`0008` trigger pre-locking | Sections 11, 13 | `P4-T02`, `P4-T03`, `P4-T06`, `P4-T15` |
| **`P4-V02-F03`** | Supervised Git subprocess (`spawn`, Windows `taskkill /T /F`, verified PID exit), conditional lease disposition (no `finally` release), constructor-enforced external `.recovery-diffs/` | Section 10 | `P4-T04`, `P4-T06`, `P4-T14`, `P4-T15` |
| **`P4-V02-F04`** | 2-stage fingerprinted cascade authorization (`WF_CASCADE_CONFIRMATION_REQUIRED` / `WF_CASCADE_FINGERPRINT_MISMATCH`); zero fabricated `review_actions` under `P4-DEC-003 Option A` | Section 9 | `P4-T07`, `P4-T09`, `P4-T12`, `P4-T14`, `P4-T15` |
| **`P4-V02-F05`** | Continuous `L_branch` handoff + `FeatureWorkflowRunner` (`P4-T11`) gated on `P4-T09` & `P4-T12` (concurrency limits refined by `P4-V021-R03`) | Section 8 | `P4-T03`, `P4-T06`, `P4-T09`, `P4-T11`, `P4-T12`, `P4-T13`, `P4-T14`, `P4-T15` |

---

## Appendix C — Source Baseline & Final Safety Corrections (`P4-V021-R01` through `P4-V021-R03`)

| Finding | v0.2.1 Issue | Source Evidence | v0.2.2 Correction | Affected Tasks | Status |
|---|---|---|---|---|---|
| **`P4-V021-R01`** | Assumed activating a new immutable `spec_revision` (`rev-0002`) implied a clean Git source baseline even when `feat/<feature-id>` remained at contaminated `HEAD = C2`. | `migrations/0001:39,52-88,292-313`; `packages/core/src/worktrees/manager.ts:737-755`; `packages/core/src/worktrees/provenance.ts:117-373` | Added **Immutable Spec Revision Source Baseline Verification Contract** (`verifyActiveRevisionSourceBaseline`, Section 6): explicitly separates spec approval from source baseline verification (`HEAD^{commit}` + `HEAD^{tree}` + explicit remediation evidence + 6-state fail-closed verdict + 3-phase TOCTOU protocol + 15 scenarios), and honestly surfaces `P4-DEC-005` persistence trade-off (`Path A1` zero-migration `audit_events` vs. `Path A2` DB-enforced `migrations/0009`). | `P4-T02`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15` | `OPEN_REQUIRES_OWNER_DECISION` *(contract complete; awaits owner persistence choice on `P4-DEC-005` Path A1 vs. A2)* |
| **`P4-V021-R02`** | `rejectTaskForRework()` placed `INSERT review_actions` + `INSERT new task_attempts` (T6) *after* `T7 resource_leases(S)`, asserting new inserts were concurrency-neutral despite FK and unique-index locks. | `packages/core/src/workflow/engine.ts:1422-1510`; `packages/core/src/repositories/tasks.ts:586-745`; `migrations/0001:199-289` | Reordered `rejectTaskForRework()` via **Option A** (Section 12) strictly to `T2 -> T3 -> T4 -> T5 -> T6 (all locks + review_actions INSERT + task_attempts INSERT + updates) -> T7 (resource_leases FOR SHARE) -> T9`, with full FK/unique lock audit, atomic PostgreSQL rollback on late T7 lease conflict, zero lock-order exceptions, zero DB migrations, and 12 concurrency scenarios. | `P4-T02`, `P4-T07`, `P4-T12`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
| **`P4-V021-R03`** | Handoff Rule 4 proposed holding `L_branch + L_branch_other` simultaneously while claiming identical operation at `globalMaxConcurrency = 1` and `2`, contradicting per-`resource_type` global lease counting. | `packages/core/src/scheduler/leases.ts:51-56,130-232`; `packages/core/src/repositories/telemetry-leases.ts:566-681`; `migrations/0001:348-368`, `0002:43-48`, `0006:10-17` | Added **Concurrency-Aware Feature Branch Handoff Contract** (Section 8): explicitly distinguishes supported 1-branch handoffs at limit `1` (Rules 2, 3, 4A detached transfer, 4B sequential unowned displacement) from 2-branch simultaneous displacement (Rule 4C: deterministically refused with `SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT` at limit `1`; allowed only at limit `>= 2` with `ORDER BY resource_key`), zero limit bypass, zero migrations, 15 scenarios defined. | `P4-T03`, `P4-T06`, `P4-T11`, `P4-T14`, `P4-T15` | `RESOLVED_DOCUMENTATION` |
