# Phase 4 — Multi-Task Production Workflow Implementation Backlog (v1.0 Approved)

> **Document Status:** `APPROVED — Human System Owner`  
> **Task ID:** `P4-FINAL-APPROVAL-001` *(Promoted from `P4-DESIGN-CLOSE-001` / `P4-DESIGN-CLOSE-002` `v1.0_FINAL_REVIEW`)*  
> **Approval Authority:** Human System Owner  
> **Approval Date (UTC):** `2026-11-23`  
> **Approval Evidence:** Explicit Human System Owner approval in the current conversation (*"Phê duyệt Final Architecture và Backlog Phase 4, thực hiện P4-FINAL-APPROVAL-001; chưa START implementation"*; not a cryptographically verified signature)  
> **Authorization Notice:** **Phase 4 Architecture & Backlog: APPROVED. Implementation Authorization: NOT GRANTED. Migration 0009 Creation/Execution: NOT GRANTED. Tier B PostgreSQL Execution: NOT GRANTED. P4-M1 Live E2E: NOT GRANTED. Git Commit/Push/Deployment: NOT GRANTED.**  
> **Final Approval Record:** [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](../architecture/PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)  
> **Approved Architecture:** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_APPROVED.md](../architecture/PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_APPROVED.md)  
> **Approved Owner Decisions:** [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](../architecture/PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md) (`APPROVED — Human System Owner Decisions Only`, `2026-11-23`, preserved unchanged)  
> **Approved Baseline:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](../architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) & [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md)  
> **Gap Analysis, Historical Drafts & Review Candidate (Preserved Unchanged):** [Gap Analysis v0.1](../architecture/PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md), [Backlog v0.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md), [Backlog v0.2](PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md), [Backlog v0.2.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md), [Backlog v0.2.2](PHASE4_IMPLEMENTATION_BACKLOG_v0.2.2_PROPOSED.md), and [Backlog v1.0_FINAL_REVIEW](PHASE4_IMPLEMENTATION_BACKLOG_v1.0_FINAL_REVIEW.md)

---

## 1. Version History & Locked Decisions Alignment

| Version | Date (UTC) | Status | Summary |
|---|---|---|---|
| `v0.1`–`v0.2.2` ([v0.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md), [v0.2](PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md), [v0.2.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md), [v0.2.2](PHASE4_IMPLEMENTATION_BACKLOG_v0.2.2_PROPOSED.md)) | `2026-11-23` | Historical drafts *(preserved unchanged)* | Iterative backlog alignment covering `P4-F01`–`F05`, `P4-V02-F01`–`F05`, and `P4-V021-R01`–`R03`. |
| `v1.0_FINAL_REVIEW` (`P4-DESIGN-CLOSE-001`) | `2026-11-23` | `CHANGES_REQUIRED` *(amended in place)* | Locked all 6 approved decisions, assigned `migrations/0009` to `P4-T05`, locked `P4-T07` to Option A, expanded `P4-T15` to `84` scenarios. Final review raised `P4-CLOSE-F01`–`F03` & `P4-CLOSE-V01`. |
| `v1.0_FINAL_REVIEW` ([Backlog v1.0 Final Review](PHASE4_IMPLEMENTATION_BACKLOG_v1.0_FINAL_REVIEW.md), `P4-DESIGN-CLOSE-002` Amendment) | `2026-11-23` | `READY_FOR_FINAL_OWNER_APPROVAL` *(promoted to `v1.0_APPROVED`; preserved)* | Integrates `P4-CLOSE-F01` (pre-execution branch bootstrap in `P4-T03`/`P4-T05`), `P4-CLOSE-F02` (decoupled emergency baseline quarantine across `P4-T02`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`), `P4-CLOSE-F03` (minimal human baseline & quarantine CLI in `P4-T05` + fail-closed operational readiness gate in `P4-T11`), and `P4-CLOSE-V01` (Tier A local contract vs. Tier B isolated PostgreSQL verification across `P4-T02`, `P4-T05`, `P4-T07`, `P4-T15`). Expands `P4-T15` to **`104` documented Phase 4 scenarios** (`99` Tier A + `5` Tier B PostgreSQL scenario groups; distinct from executable test count and verified runtime evidence). |
| **`v1.0_APPROVED` (`P4-FINAL-APPROVAL-001`)** | **`2026-11-23`** | **`APPROVED — Human System Owner`** | Formally approved by the Human System Owner (`2026-11-23`, [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](../architecture/PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)). Gate 1 (Architecture & Backlog Sign-Off) is `APPROVED`; Gates 2–4 (Implementation, Migration `0009`, Tier B PostgreSQL, `P4-M1` Live E2E, and Git Commit/Push/Deployment) remain **NOT AUTHORIZED**. |

---

## 2. Final Verified Task Dependency DAG (`P4-T01`–`P4-T15`)

```mermaid
flowchart TB
  T01["P4-T01 · S1<br/>TASKS.json v1.1 (DEC-001 B)"]
  T02["P4-T02 · S1<br/>F05 Snapshots & Strict T1..T9 (Quarantine & Tier B)"]
  T03["P4-T03 · S1<br/>Tx DAG, Handoff & Pre-Exec Branch Bootstrap (F01)"]

  T04["P4-T04 · S2<br/>Supervised Fenced Rollback & External Diffs"]
  T05["P4-T05 · S2<br/>A2 Persistence (0009 Gate), Min CLI & Quarantine (F01-F03, V01)"]
  T06["P4-T06 · S2<br/>Crash-Safe Dispatcher & Post-Quarantine Recovery (F02)"]

  T07["P4-T07 · S3<br/>Option A Cascade Rework & Quarantine Interaction (DEC-003 A)"]
  T08["P4-T08 · S3<br/>Read-Only Upstream Context Packet"]
  T09["P4-T09 · S3<br/>A2 Baseline-Bound Manifests & Quarantine Release Guards"]
  T10["P4-T10 · S3<br/>Per-Task Asset/Scene/Build & iOS Provenance (DEC-006 A)"]

  T12["P4-T12 · S4a<br/>Provider Preflight & Exact Cascade Replay"]
  T11["P4-T11 · S4b<br/>FeatureWorkflowRunner (Operational Readiness Gated — F03)"]
  T13["P4-T13 · S4<br/>Resource Planner & Status DAG/Baseline View"]

  T14["P4-T14 · S5<br/>Advanced Operator CLI (Preflight, Recovery, Rollback, Merge)"]
  T15["P4-T15 · S5<br/>Permanent 104-Scenario Suite (Tier A + Gated Tier B — V01)"]
  M1(["P4-M1 · DEFERRED<br/>Integrated Multi-Task E2E Validation"])

  T02 --> T03
  T03 --> T04
  T03 --> T05
  T02 --> T06
  T03 --> T06
  T04 --> T06
  T05 --> T06

  T02 --> T07
  T03 --> T07
  T05 --> T07
  T01 --> T08
  T05 --> T08
  T01 --> T09
  T05 --> T09
  T07 --> T09
  T01 --> T10
  T05 --> T10

  T02 --> T12
  T07 --> T12

  T03 --> T11
  T04 --> T11
  T05 --> T11
  T06 --> T11
  T07 --> T11
  T08 --> T11
  T09 --> T11
  T10 --> T11
  T12 --> T11

  T02 --> T13
  T03 --> T13
  T07 --> T13
  T09 --> T13

  T02 --> T14
  T04 --> T14
  T05 --> T14
  T06 --> T14
  T07 --> T14

  T01 & T02 & T03 & T04 & T05 & T06 & T07 & T08 & T09 & T10 & T11 & T12 & T13 & T14 --> T15
  T15 -.-> M1
```

### Summary Table (`P4-T01`–`P4-T15`)

| Task ID | Stage | Title | Priority | Complexity | Risk | Dependencies (Verified Acyclic DAG) | Approved Decisions Locked | Verification Tiers & Separate Gates |
|---|---|---|---|---|---|---|---|---|
| `P4-T01` | 1 | Additive Multi-Task `TASKS.json` v1.1 Contract & Validators | P0 | M | Low | None | `P4-DEC-001 (B)` | Tier A · Stage 1 Go-Ahead |
| `P4-T02` | 1 | F05 Snapshots, Strict `T1..T9` Lock Order (Incl. `T4b`, Quarantine & `T6->T7`) | P0 | L | High | None | `P4-DEC-005 (A2)` | Tier A + Gated Tier B (`V01`) · Stage 1 Go-Ahead |
| `P4-T03` | 1 | Transactional DAG, Sticky Affinity, Concurrency-Aware Handoff & Pre-Exec Branch Bootstrap | P0 | L | High | `P4-T02` | `P4-DEC-004 (A)` | Tier A · Stage 1 Go-Ahead |
| `P4-T04` | 2 | Supervised Fenced Rollback, External `.recovery-diffs/` & `P3I-003` Retries | P0 | L | High | `P4-T03` | None | Tier A · Stage 2 Go-Ahead |
| `P4-T05` | 2 | A2 Baseline Persistence (`0009` Owner), Minimal Human Bootstrap/Verify/Quarantine CLI & Effective Lineage | P0 | L | High | `P4-T03` | `P4-DEC-002 (A)`, `P4-DEC-004 (A)`, `P4-DEC-005 (A2)` | **Tier A + Gated Tier B (`V01`) · Separate Migration `0009` Create/Apply Approval** |
| `P4-T06` | 2 | Crash-Safe Dispatcher & `WorkflowRecoveryService` (Post-Quarantine & Bootstrap Recovery) | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T04`, `P4-T05` | `P4-DEC-005 (A2)` | Tier A · Stage 2 Go-Ahead |
| `P4-T07` | 3 | Strict `T6->T7` Option A Cascade Invalidation & Quarantine Interaction | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T05` | `P4-DEC-002 (A)`, `P4-DEC-003 (A)` | Tier A + Gated Tier B (`V01`) · Stage 3 Go-Ahead |
| `P4-T08` | 3 | Read-Only Upstream Context & Signatures in `StatelessTaskPacket` | P0 | M | Medium | `P4-T01`, `P4-T05` | `P4-DEC-001 (B)` | Tier A · Stage 3 Go-Ahead |
| `P4-T09` | 3 | A2 Baseline-Bound `TaskOutputManifest` & Quarantine Release Guards | P0 | M | Medium | `P4-T01`, `P4-T05`, `P4-T07` | `P4-DEC-005 (A2)` | Tier A · Stage 3 Go-Ahead |
| `P4-T10` | 3 | Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity | P1 | M | Medium | `P4-T01`, `P4-T05` | `P4-DEC-001 (B)`, `P4-DEC-006 (A)` | Tier A · Stage 3 Go-Ahead |
| `P4-T11` | 4 | Bounded Deterministic `FeatureWorkflowRunner` (Readiness-Gated) | P1 | M | High | `P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T09`, `P4-T10`, `P4-T12` | `P4-DEC-004 (A)` | Tier A · Stage 4b Go-Ahead *(operationally enabled only when `0009` applied + `P4-T05` min CLI present)* |
| `P4-T12` | 4 | Pre-Claim Provider Availability Preflight & Exact Cascade Review Replay | P1 | S | Low | `P4-T02`, `P4-T07` | `P4-DEC-003 (A)` | Tier A · Stage 4a Go-Ahead |
| `P4-T13` | 4 | Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Baseline View | P2 | S | Low | `P4-T02`, `P4-T03`, `P4-T07`, `P4-T09` | `P4-DEC-005 (A2)` | Tier A · Stage 4 Go-Ahead |
| `P4-T14` | 5 | Advanced Operator CLI (Bulk Preflight, Recovery, Cascade, Rollback & Merge) | P0 | M | High | `P4-T02`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07` | `P4-DEC-003 (A)`, `P4-DEC-005 (A2)` | Tier A · Stage 5 Go-Ahead |
| `P4-T15` | 5 | Permanent Deterministic Regression Suite & Verification Matrix (`104` Documented Scenarios) | P0 | L | Low | `P4-T01`..`P4-T14` | All (`P4-DEC-001`–`006`) | Tier A + Separately Gated Tier B (`V01`) · Stage 5 Go-Ahead |

---

## 3. Detailed Final Task Contracts (`P4-T01`–`P4-T15`)

### Stage 1 — Foundational Contracts, Strict `T1..T9` Transaction Safety, Affinity & Pre-Execution Branch Bootstrap
**Stage Gate:** Final Architecture & Backlog Owner Approval + Stage 1 Go-Ahead required. All Stage 1 tasks must pass Tier A (`UNIT_CONTRACT_PASS`), and `P4-T02` Tier B PostgreSQL lock/rollback verification is recorded as `POSTGRESQL_INTEGRATION_PASS` (once separately authorized) or `BLOCKED_NOT_AUTHORIZED` before Stage 2 cutover.

#### `P4-T01` — Additive Multi-Task `TASKS.json` v1.1 Contract & Validators
- **Objective:** Implement approved **`P4-DEC-001 Option B`** preserving `schema_version: "1.0"` verbatim and adding `"1.1"` optional Phase 4 fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`).
- **Required Implementation Changes:** Support `"1.0"` and `"1.1"` in schema & validators; validate `context_from` DAG ancestors, `read_only_scope` (`forbidUnityYamlTargets: true`), handler restrictions, and `ASSET_MANIFEST.json` cross-validation.
- **Dependencies:** None.
- **Inputs:** Approved `P4-DEC-001 Option B`, Architecture v1.0 Approved Section 5.
- **Expected Outputs:** Updated schema, TypeScript types, validators, and Tier A contract unit tests.
- **Acceptance Criteria:** Existing v1.0 fixtures pass unchanged; invalid v1.1 fields fail closed with `CTR_*` diagnostics.
- **Failure Conditions:** Breaking v1.0 compatibility or permitting `.unity`/`.prefab`/`.meta` in `read_only_scope`.
- **Security Boundaries:** `additionalProperties: false`, path-traversal blocking, ADR-08 compliance.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** Tier A (`corepack pnpm run typecheck` + `node:test`, reported as `UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Separate Stage 1 go-ahead and diff review.

#### `P4-T02` — F05 Snapshots, Strict `T1..T9` Lock Order (Incl. `T4b`, Quarantine & `T6->T7`) (`P4-CLOSE-F02`, `P4-CLOSE-V01`)
- **Objective:** Enforce strict ascending `T1..T9` lock ordering across all 14 Control Plane transactions — coordinating `T4b spec_revision_source_baselines` and short-tx emergency quarantine (`T2(U) -> T3(U) -> T4a(S) -> T4b(S) -> T9(I)`, unblocked by active workers/leases), reordering `approveSpecRevision` (`T2..T4a -> T5 -> T6 -> T7 -> T9`) and `rejectTaskForRework` (`T2..T5 -> T6 [locks + review_actions INSERT + task_attempts INSERT + updates] -> T7 [leases FOR SHARE] -> T9`), harmonizing `startClaimedTask`/`recordVerifiedBuildAndArtifact`/`completeStaticCheckPass`, pre-locking `T2..T5` ahead of `migrations/0006`–`0009` triggers, adding `REPEATABLE READ READ ONLY` Model A snapshots, and separating Tier A mock SQL trace tests from Tier B real PostgreSQL concurrency/rollback tests.
- **Required Implementation Changes:** Add `withReadOnlySnapshotTransaction()`; reorder `approveSpecRevision()` and `rejectTaskForRework()` with atomic rollback on T5/T7 conflicts; provide short-tx `T2..T4b` locking helper for `P4-T05` verification & emergency quarantine; harmonize `startClaimedTask`, `recordVerifiedBuildAndArtifact`, `completeStaticCheckPass`, and release/signing Phase C pre-locking; add `SET LOCAL lock_timeout` + max-2 DB-only retry on `40P01`/`55P03`; author Tier A mock trace tests + Tier B isolated PostgreSQL concurrency/rollback/timeout test suite (separately gated).
- **Dependencies:** None.
- **Inputs:** Architecture v1.0 Approved Sections 6.6, 7, 12, 16, `database.ts`, `spec-governance.ts`, `engine.ts`, `tasks.ts`, `scheduler.ts`, `artifacts-release.ts`, `manager.ts`, `commands.ts`.
- **Expected Outputs:** Strictly ascending `T1..T9` lock ordering, snapshot-consistent Model A reads, external-I/O TOCTOU guards, Tier A trace tests, and gated Tier B real PostgreSQL concurrency tests.
- **Acceptance Criteria:**
  - Tier A (`UNIT_CONTRACT_PASS`): SQL traces confirm `T1..T9` across all 14 operations including short-tx emergency quarantine and `T6 -> T7` rework; all existing `p3h001-*.test.mjs` pass verbatim.
  - Tier B (`POSTGRESQL_INTEGRATION_PASS` when separately authorized; otherwise explicitly reported `BLOCKED_NOT_AUTHORIZED`): real isolated PostgreSQL proves atomic `ROLLBACK` of uncommitted `review_actions`/`task_attempts` on Tier 7 conflict, `approveSpecRevision` vs. `startClaimedTask` row-lock serialization, and real `lock_timeout` (`55P03`) / deadlock (`40P01`) behavior.
- **Failure Conditions:** Reporting Tier A mock tests as PostgreSQL integration proof, blocking quarantine on active `T5`/`T7`, holding PG tx across Git/signing, or retaining out-of-order locks.
- **Security Boundaries:** Preserves F03 active revision, Model A read-only completion, `V3R-002` `clock_timestamp()`, and `migrations/0006`–`0009` triggers.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Tier A (`UNIT_CONTRACT_PASS`) + separately gated Tier B isolated local PostgreSQL integration suite (`POSTGRESQL_INTEGRATION_PASS`).
- **Human Approval Boundary:** Operator inspects SQL lock-order diff before `P4-T03`; separate authorization required to run Tier B against disposable local PostgreSQL.

#### `P4-T03` — Transactional DAG, Sticky Affinity, Concurrency-Aware Handoff & Pre-Execution Branch Bootstrap (`P4-CLOSE-F01`, `P4-CLOSE-F03`)
- **Objective:** Close DAG promotion/claim TOCTOU races, enforce approved **`P4-DEC-004 Option A`** exposure gating, implement live `git worktree list --porcelain` sticky affinity & concurrency-aware handoff limits (`1` vs. `2`), AND implement the low-level **Pre-Execution Feature Branch Bootstrap primitive** (`FixedWorktreeManager.bootstrapFeatureBranchForBaseline()`) independent of worker dispatch (`P4-CLOSE-F01`).
- **Required Implementation Changes:**
  - Lock direct upstream `task_dependencies` in `markTaskReady()` and all revision tasks `ORDER BY id ASC` in `scheduleNextTask()`; add `WorktreeCheckoutInspector`; implement Rules 1–4C (Architecture v1.0 Approved Section 9.2) enforcing exact per-`resource_type` `globalMaxConcurrency` (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT` at limit `1`).
  - Implement `FixedWorktreeManager.bootstrapFeatureBranchForBaseline()` (Architecture v1.0 Approved Section 6.2): acquires temporary fenced `feature_branch` lease (`task_id = NULL`, `attempt_id = NULL`, respecting `globalMaxConcurrency` & `recovery_blocked`), verifies live porcelain (rejecting primary-repo or conflicting dirty worktree checkouts), runs pure `git branch feat/<feature-id> <originCommitSha>` (never touching primary repo working tree, never resetting/overwriting diverged branches `WT_BOOTSTRAP_BRANCH_DIVERGED`), resolves exact `(commitSha, treeSha)`, emits `worktree.feature_branch_bootstrapped` audit, and releases temporary lease cleanly. Zero worker invocation and zero generic `skipBaselineVerification` flag!
- **Dependencies:** `P4-T02`.
- **Inputs:** Approved `P4-DEC-004 Option A`, Architecture v1.0 Approved Sections 6.2 & 9, `scheduler.ts`, `leases.ts`, `telemetry-leases.ts`, `manager.ts`, `git-runner.ts`.
- **Expected Outputs:** Atomic dependency-verified claim, live Git affinity, concurrency-aware handoff, and pre-execution branch bootstrap primitive.
- **Acceptance Criteria:** All 12 `P4-CLOSE-F01` bootstrap scenarios and all 15 concurrency/handoff scenarios pass deterministically in temp-Git-repo Tier A tests; zero worker invocation during bootstrap; zero 2-branch lease acquisition at limit `1`; primary repo checkout never mutated.
- **Failure Conditions:** Requiring task claim before branch bootstrap, introducing a generic `skipBaselineVerification` flag, overwriting an existing diverged branch, acquiring 2 `feature_branch` leases at limit `1`, or modifying primary repo checkout.
- **Security Boundaries:** Preserves `FCR-004`/`FRR-006` global concurrency ceiling, `recovery_blocked` capacity accounting, `V3R-002`, and primary-repo isolation.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Tier A temp-Git-repo & multi-worktree tests covering all 12 bootstrap + 15 handoff scenarios (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator reviews affinity, handoff, and bootstrap diff before Stage 2.

---

### Stage 2 — Supervised Fenced Rollback, A2 Source Baseline (`0009`) + Minimal Human CLI & Post-Quarantine Recovery
**Stage Gate:** Stage 2 Go-Ahead + **separate explicit Human System Owner authorization for `migrations/0009` creation, disposable test-DB application, and Tier B execution** required before `P4-T05` migration work/testing runs.

#### `P4-T04` — Supervised Fenced Rollback, External `.recovery-diffs/` & `P3I-003` Retries
- **Objective:** Implement `SupervisedGitProcessRunner` and `rollbackFailedTaskUnderFencedLease()` with mid-Git lease expiry handling, Windows `taskkill /PID <pid> /T /F` + verified PID exit, conditional lease disposition (no unconditional `finally` release), constructor-enforced outside-worktree `.recovery-diffs/`, preserved offline rollback guards, and `P3I-003` Windows lock retries.
- **Required Implementation Changes:** Add `SupervisedGitProcessRunner`; enforce canonical outside-worktree `recoveryDiffsDir` (`WT_RECOVERY_DIR_INSIDE_WORKTREE`) + pre-reset `fsync`/SHA-256 verification; implement `rollbackFailedTaskUnderFencedLease()`; update `StatelessCodeSceneWorker.failAndResolveInDb()` with conditional lease release (`recovery_blocked` on uncertainty); preserve unleased `rollbackFailedTaskToBeforeRef()`; add `P3I-003` bounded retries.
- **Dependencies:** `P4-T03`.
- **Inputs:** Architecture v1.0 Approved Section 11, `git-runner.ts`, `manager.ts`, `process-guard.ts`, `worker.ts`.
- **Expected Outputs:** Supervised fenced rollback, external verified recovery evidence, conditional lease disposition, preserved offline rollback, and `P3I-003` retries.
- **Acceptance Criteria:** Competing claims get `slots_busy`; mid-Git lease loss or unconfirmed Windows PID exit keeps slot `recovery_blocked` and forces `Failed -> Blocked`; external `.recovery-diffs/` survives `git clean`; duplicate recovery is idempotent and preserves `Library/`.
- **Failure Conditions:** Unconditional `finally` release on uncertainty, claiming `AbortSignal` alone kills OS children, deleting recovery diffs or `Library/`, or retrying on an uncertain worktree.
- **Security Boundaries:** Isolated secondary worktree, outside-worktree evidence confinement, active-Unity/Git-PID absence, fencing tokens.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Tier A fake-subprocess & temp-Git-repo tests (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator inspects supervised termination and conditional lease disposition diff before `P4-T06`.

#### `P4-T05` — A2 Baseline Persistence (`0009` Owner), Minimal Human Bootstrap/Verify/Quarantine CLI & Effective Lineage (`P4-CLOSE-F01`–`F03`, `P4-CLOSE-V01`)
- **Objective:** Implement approved **`P4-DEC-005 Option A2`** (`migrations/0009_spec_revision_source_baselines.sql` — separately gated) and **`P4-DEC-002 Option A`**, wire the **minimum safe human-operated CLI surface** (`factory spec bootstrap-baseline`, `factory spec verify-baseline --diagnose|--decision verify|reject`, and `factory spec invalidate-baseline` emergency quarantine per **`P4-CLOSE-F03 Option A`** so Stage 4 runner activation has zero Stage 5 gap), implement universal `rev-0001` & legacy Phase 3 fail-closed verification, rejected-proposal resubmission, decoupled emergency quarantine (`P4-CLOSE-F02`), effective source lineage (`isSourceLineageCurrentlyValid`), and Tier A + separately gated Tier B PostgreSQL constraint tests (`P4-CLOSE-V01`).
- **Required Implementation Changes:**
  - *(Separately gated on explicit Migration `0009` Authorization):* Author strictly additive `migrations/0009_spec_revision_source_baselines.sql` per Architecture v1.0 Approved Section 7.2 (`spec_revision_source_baselines`, `UNIQUE (spec_revision_id)`, `UNIQUE (idempotency_key)`, existing-candidate-key FKs `uq_spec_revisions_id_rev_hash` + `uq_spec_revisions_feature_id_pair`, `chk_source_baselines_human_actor`, 40-hex commit/tree `CHECK`s, `trg_source_baselines_validate_integrity`, `trg_spec_revision_source_baselines_immutable`; **strictly excluding rejected `P4-DEC-003 Option B`**).
  - Add repository methods: `recordVerifiedSourceBaseline`, `recordRejectedBaselineProposal` (`audit_events`), **`quarantineSourceBaseline`** (short `T2..T4b -> T9` tx NEVER blocked by active tasks or holding leases per `P4-CLOSE-F02`), `getVerifiedSourceBaselineByRevision`, and read-only `listActiveRevisionsMissingSourceBaseline` (zero backfill).
  - Implement `verifyActiveRevisionSourceBaseline()` (universal across `rev-0001`, `rev-0002+`, and legacy Phase 3 data; returns `INVALIDATED_BASELINE` immediately after quarantine) + `evaluateEffectiveSourceLineage()` + `findGitAncestryDescendants()`.
  - Wire minimal human-only CLI entry points into `apps/cli/src/commands.ts` (`factory spec bootstrap-baseline`, `factory spec verify-baseline --diagnose|--decision verify|reject`, `factory spec invalidate-baseline`), rejecting AI actors (`assertHumanReviewActor`).
  - Author Tier A deterministic contract tests + separately gated Tier B real PostgreSQL tests proving all migration `0009` DDL/FK/`UNIQUE`/`CHECK`/trigger/resubmission/concurrency/quarantine assertions.
- **Dependencies:** `P4-T03` *(coordinating `T4b` lock ordering with `P4-T02`)*.
- **Inputs:** Approved `P4-DEC-002 A`, `P4-DEC-004 A`, `P4-DEC-005 A2`, Architecture v1.0 Approved Sections 6–8, 12, 16, `provenance.ts`, `manager.ts`, `engine.ts`, `commands.ts`.
- **Expected Outputs:** Migration `0009` (when separately authorized), A2 baseline repository, universal baseline verifier, emergency quarantine revocation, minimal human CLI, effective lineage evaluator, Tier A tests, and gated Tier B PostgreSQL tests.
- **Acceptance Criteria:**
  - `rev-0001` & legacy Phase 3 revisions without A2 row fail closed (`UNVERIFIED_BASELINE`); minimal `P4-T05` CLI bootstraps branch (`P4-T03`), verifies/rejects proposals, resubmits corrected proposals cleanly, and records emergency quarantine immediately even while workers are active!
  - Tier A (`UNIT_CONTRACT_PASS`) covers all predicate, resubmission, quarantine, and lineage logic; Tier B (`POSTGRESQL_INTEGRATION_PASS` when separately authorized; else `BLOCKED_NOT_AUTHORIZED`) proves real PostgreSQL constraints & triggers.
- **Failure Conditions:** Auto-approving `rev-0001` baselines, backfilling legacy Phase 3 approvals, blocking emergency quarantine on active workers/leases, consuming `UNIQUE (spec_revision_id)` on rejection, reporting Tier A as PostgreSQL integration PASS, or adding `Blocked -> Ready` to migration `0009`.
- **Security Boundaries:** DB-enforced immutability, uniqueness, human-actor `CHECK`, composite FKs, F03 active revision, zero Git history rewriting.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Tier A (`UNIT_CONTRACT_PASS`) + separately gated Tier B isolated local PostgreSQL suite (`POSTGRESQL_INTEGRATION_PASS`).
- **Human Approval Boundary:** **Requires separate explicit owner authorization to create `migrations/0009`, apply to disposable test DB, execute Tier B tests, and deploy to any persistent DB.**

#### `P4-T06` — Crash-Safe Dispatcher & `WorkflowRecoveryService` (Post-Quarantine & Bootstrap Recovery) (`P4-CLOSE-F01`, `P4-CLOSE-F02`)
- **Objective:** Harden `RuleBasedTaskDispatcher` against task stranding and build deterministic 0-LLM `WorkflowRecoveryService` handling post-quarantine active-worker cancellation & dirty-worktree isolation (`P4-CLOSE-F02`), crashed branch bootstraps (`P4-CLOSE-F01`), unknown Git subprocess outcomes, interrupted concurrency-aware handoffs, failed Tx 2 swaps, and commit-SHA reconciliation in strict `T1..T9` order.
- **Required Implementation Changes:** Harden `dispatcher.ts:168-203` catch block; extend `WindowsWorktreeLivenessVerifier` for active `git.exe` children; build `packages/core/src/workflow/recovery.ts` supporting async post-quarantine worker cancellation (`Operation B` of `P4-CLOSE-F02`, keeping uncertain slots `recovery_blocked` until PIDs confirmed dead — NEVER prematurely clearing leases!), crashed `bootstrap-<uuid>` lease cleanup, interrupted handoffs, trailer reconciliation (`reconcileCommittedTaskSha`), and idempotent fenced rollback + `Blocked`.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T04`, `P4-T05`.
- **Inputs:** Architecture v1.0 Approved Sections 6.2, 6.6, 9, 11, 12, `dispatcher.ts`, `leases.ts`, `process-guard.ts`, `manager.ts`, `provenance.ts`.
- **Expected Outputs:** Crash-safe dispatcher + complete `WorkflowRecoveryService`.
- **Acceptance Criteria:** Post-quarantine active worker fails closed at next DB boundary and keeps slot `recovery_blocked` until worker/Unity/Git PIDs exit; crashed bootstrap lease recovers cleanly without losing branch state; unhandled port exceptions never strand tasks or release dirty slots; active Unity/Git PID keeps slot blocked fail-closed.
- **Failure Conditions:** Prematurely clearing leases during post-quarantine cleanup, auto-retrying unknown crashes, clearing leases while Unity/Git PID alive, or violating `T1..T9` order.
- **Security Boundaries:** Preserves `recovery_blocked` barrier, fencing tokens, and append-only audit trail.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Tier A crash & post-quarantine simulation suite (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator inspects recovery transitions before Stage 3.

---

### Stage 3 — Locked Option A Cascade Rework, Upstream Context & A2 Quarantine Release Guards
**Stage Gate:** Stage 3 Go-Ahead required; all Stage 2 Tier A passed (and Stage 2 Tier B status explicitly reported as `POSTGRESQL_INTEGRATION_PASS` or `BLOCKED_NOT_AUTHORIZED`).

#### `P4-T07` — Strict `T6->T7` Option A Cascade Invalidation & Quarantine Interaction (`P4-DEC-003 A`, `P4-CLOSE-F02`, `P4-CLOSE-V01`)
- **Objective:** Implement approved **`P4-DEC-003 Option A`** (terminal `Blocked` + new immutable `spec_revision` + explicit human source baseline verification) and **`P4-DEC-002 Option A`** with 2-stage SHA-256 `impactFingerprint` confirmation, strict `T2..T5 -> T6 -> T7` transaction ordering, fail-closed quarantine interaction (`approveTaskInHumanReview` rejects `INVALIDATED_BASELINE`), and Tier A + separately gated Tier B PostgreSQL transactional rollback tests (`P4-CLOSE-V01`). **Unapproved Options B & C are excluded.**
- **Required Implementation Changes:** Implement Stage 1 dry-run impact preview (`WF_CASCADE_CONFIRMATION_REQUIRED`) + Stage 2 Option A fingerprinted confirmation inside strict `T2..T5 -> T6 [locks + exact replay + strictly 1 human review_actions on U + new rework attempt + Option A terminal Blocked updates] -> T7 [leases FOR SHARE] -> T9`; enforce `WF_BASELINE_INVALIDATED` on `approveTaskInHumanReview` when `T4b` is quarantined; author Tier A + separately gated Tier B PostgreSQL rework & quarantine transaction tests.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T05`.
- **Inputs:** Approved `P4-DEC-002 A` & `P4-DEC-003 A`, Architecture v1.0 Approved Sections 6.6, 10, 12, 16, `engine.ts`, `tasks.ts`, `provenance.ts`.
- **Expected Outputs:** Locked Option A fingerprinted cascade invalidation, quarantine review block, Tier A tests, and gated Tier B PostgreSQL tests.
- **Acceptance Criteria:** Unconfirmed cascade & fingerprint drift fail closed; strictly 1 human `review_actions` row recorded (zero fabricated rows); `approveTaskInHumanReview` fails closed under quarantined baseline; zero `Blocked -> Ready` or `--cascade-rework` paths exist; Tier B (when authorized) proves real PostgreSQL rollback on Tier 7 lease conflict.
- **Failure Conditions:** Implementing unapproved Option B/C, fabricating `review_actions`, allowing approval under a quarantined baseline, or reporting Tier A as PostgreSQL proof.
- **Security Boundaries:** Preserves immutable `review_actions`, `chk_review_actions_human_actor`, `Completed: []`, and `Blocked: []`.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Tier A (`UNIT_CONTRACT_PASS`) + separately gated Tier B PostgreSQL suite (`POSTGRESQL_INTEGRATION_PASS`).
- **Human Approval Boundary:** Operator diff review; separate authorization for Tier B DB execution.

#### `P4-T08` — Read-Only Upstream Context & Signatures in `StatelessTaskPacket`
- **Objective:** Inject bounded, hash-verified read-only `upstreamContext` (sourced strictly from verified non-quarantined active-revision upstream attempts) into `StatelessTaskPacket` without widening writable `task.scope`.
- **Required Implementation Changes:** Build `upstreamContext` via `evaluateEffectiveSourceLineage()`, enforce `maxUpstreamContextBytes`, verify `assertNoSecretsInPromptPayload`, exclude `.unity`/`.prefab`/`.meta` YAML, keep `allowedPaths === task.scope`.
- **Dependencies:** `P4-T01`, `P4-T05`.
- **Inputs:** Approved `P4-DEC-001 B`, Architecture v1.0 Approved Section 13, `packet-builder.ts`, `indexer.ts`, prompt builders.
- **Expected Outputs:** Scoped read-only upstream handoff for multi-task LLM workers.
- **Acceptance Criteria:** Downstream tasks receive valid post-remediation C# signatures while `allowedPaths === task.scope`; invalidated or quarantined outputs are never injected.
- **Failure Conditions:** Secret leakage, YAML injection, injecting invalidated outputs, or widening writable paths.
- **Security Boundaries:** Strict read/write scope separation and secret redaction.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Tier A context-packet, prompt-builder, and guardrail write-rejection tests (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator reviews prompt token footprint and isolation guarantees.

#### `P4-T09` — A2 Baseline-Bound `TaskOutputManifest` & Quarantine Release Guards (`P4-CLOSE-F02`)
- **Objective:** Persist `TaskOutputManifest` bound to authoritative `spec_revision_source_baselines` identity on `completeStaticCheckPass`, register non-build outputs in `product_artifacts` per **`P4-DEC-005 Option A2`**, and enforce immediate propagation of `INVALIDATED_BASELINE` quarantine across `recordVerifiedBuildAndArtifact`, `factory release approve`, and `factory release sign` (including Phase C post-sign rollback + `unlinkRegularFileIfIdentityMatches`).
- **Required Implementation Changes:** Persist `task.output_manifest.recorded` referencing `spec_revision_source_baselines.id`; register non-build `product_artifacts`; enforce `evaluateArtifactProvenanceValidity()` backed by `P4-T05` in Phase A & Phase C locked release/signing checks — rejecting unverified, quarantined (`REL_BASELINE_INVALIDATED`), mismatched, superseded, or contaminated (`REL_ARTIFACT_CONTAMINATED_BY_REWORK`) artifacts.
- **Dependencies:** `P4-T01`, `P4-T05`, `P4-T07`.
- **Inputs:** Approved `P4-DEC-005 A2`, Architecture v1.0 Approved Sections 6.6, 7, 8, 13, `engine.ts`, `artifacts-release.ts`, `commands.ts`.
- **Expected Outputs:** A2 baseline-bound manifests + quarantine-enforcing release & signing guards.
- **Acceptance Criteria:** Quarantining a baseline immediately blocks `factory release approve` & `factory release sign`; mid-signing quarantine rolls back `signing_events(PASS)` and unlinks temp signed file via `unlinkRegularFileIfIdentityMatches`; old `C2` APK stays permanently blocked; fresh APK on verified non-quarantined A2 baseline passes cleanly.
- **Failure Conditions:** Mutating immutable `product_artifacts`, approving/signing under a quarantined or unverified baseline, or leaving unlinked temp artifacts untracked on rollback.
- **Security Boundaries:** Preserves `trg_product_artifacts_immutable` and `migrations/0006`–`0009` triggers.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Tier A repository & release-gate suites (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator diff review upon completion.

#### `P4-T10` — Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity
- **Objective:** Wire per-task `asset_ids`, `scene_job_path`, and `build_profile` into `apps/cli/src/composition/runtime.ts` and `ci-build-port.ts`, and implement approved **`P4-DEC-006 Option A`** threading verified 40-hex `gitCommitSha` into `iosMetadataPort`.
- **Required Implementation Changes:** Forward `asset_ids` as `targetAssetIds`; resolve worktree-confined `scene_job_path`; resolve `build_profile` per `ci_build` task with non-quarantined A2 baseline + lineage checks; thread verified 40-hex `gitCommitSha` into `iosMetadataPort` (preserving `DEFERRED_PLATFORM_UNAVAILABLE` on Windows).
- **Dependencies:** `P4-T01`, `P4-T05`.
- **Inputs:** Approved `P4-DEC-001 B` & `P4-DEC-006 A`, Architecture v1.0 Approved Section 13, `runtime.ts`, `ci-build-port.ts`, `provenance.ts`.
- **Expected Outputs:** Self-contained per-task wiring across all 4 handlers + Android/iOS provenance parity.
- **Acceptance Criteria:** All 4 handlers honor per-task config and verified non-quarantined A2 baseline checks without requiring macOS.
- **Failure Conditions:** Traversal escape in `scene_job_path`, bypassing `REL_DEVELOPMENT_BUILD_FORBIDDEN`, or fabricating iOS build PASS on Windows.
- **Security Boundaries:** Canonical worktree confinement and `P3H-002` provenance guarantees.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `Medium`
- **Verification Approach:** Tier A composition-level `node:test` suites (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator diff review upon completion.

---

### Stage 4 — Preflight, Operational-Readiness-Gated Multi-Task Runner & Multi-Project Visibility
**Stage Gate:**
- **Stage 4a (`P4-T12`)** may start once `P4-T02` and `P4-T07` pass.
- **Stage 4b (`P4-T11` — `FeatureWorkflowRunner`)** code implementation requires ALL Stage 1–3 contracts (`P4-T01`–`P4-T10`) AND `P4-T12`; **operational activation** additionally requires migration `0009` applied (separately authorized), minimal `P4-T05` human bootstrap/verify/quarantine CLI present, and active revision bootstrapped & human-verified (`P4-CLOSE-F03`).
- **`P4-T13`** is independently deployable once `P4-T02`, `P4-T03`, `P4-T07`, and `P4-T09` pass.

#### `P4-T12` — Pre-Claim Provider Availability Preflight & Exact Cascade Review Replay
- **Objective:** Prevent transient provider outages from burning `Ready` tasks to `Blocked`, and align exact idempotent review/cascade replay with strict `T6 -> T7` Option A rework ordering.
- **Required Implementation Changes:** Add pre-claim provider preflight returning `provider_unavailable` (leaving task `Ready`, zero lease acquired); enforce exact idempotent replay check inside `T6a` over `(taskId, attemptId, decision, actor, humanFeedback, authorizedImpactFingerprint)`.
- **Dependencies:** `P4-T02`, `P4-T07`.
- **Inputs:** Approved `P4-DEC-003 A`, Architecture v1.0 Approved Sections 10 & 12, `dispatcher.ts`, `engine.ts`, `commands.ts`.
- **Expected Outputs:** Non-destructive provider preflight + `T6`-ordered exact cascade replay.
- **Acceptance Criteria:** Bridge outage leaves task `Ready` with zero Codex fallback; identical cascade replay returns `idempotentReplay: true`; conflicting reuse fails closed.
- **Failure Conditions:** Silent Codex fallback, burning tasks on outage, or out-of-order replay checks.
- **Security Boundaries:** Preserves ADR-06 and immutable `review_actions`.
- **Complexity:** `S` | **Priority:** `P1` | **Risk:** `Low`
- **Verification Approach:** Tier A unit tests (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator reviews diff before `P4-T11` starts.

#### `P4-T11` — Bounded Deterministic `FeatureWorkflowRunner` (Readiness-Gated) (`P4-CLOSE-F01`–`F03`)
- **Objective:** Implement a 0-LLM deterministic multi-task runner gated on ALL Stage 1–3 safety contracts (`P4-T01`–`P4-T10`) plus `P4-T12`, explicitly separating *code readiness* from *operational activation readiness* (`P4-CLOSE-F03`) and failing closed whenever migration `0009` schema, branch bootstrap (`P4-CLOSE-F01`), verified non-quarantined A2 baseline (`P4-CLOSE-F02`), or emergency quarantine/cancellation wiring is missing.
- **Required Implementation Changes:** Add `packages/core/src/dispatcher/feature-runner.ts` (`FeatureWorkflowRunner`, `llmTokensUsedForOrchestration: 0`); enforce fail-closed startup readiness check (`WF_BASELINE_SCHEMA_UNAVAILABLE`, `WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED`, `STOPPED_ON_UNVERIFIED_SOURCE_BASELINE`, `STOPPED_ON_INVALIDATED_BASELINE`, missing quarantine/cancellation port); enforce concurrency-aware handoff limits, provider preflight, and approved **`P4-DEC-004 Option A`** conservative `per_task` stopping; wire `factory run feature`.
- **Dependencies:** **`P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T09`, `P4-T10`, `P4-T12`**.
- **Inputs:** Approved `P4-DEC-004 A`, Architecture v1.0 Approved Sections 6, 9.3, 14, `dispatcher.ts`, `commands.ts`.
- **Expected Outputs:** Full-safety-gated, operational-readiness-checked `FeatureWorkflowRunner` + `factory run feature` CLI.
- **Acceptance Criteria:** All 10 `P4-CLOSE-F03` operational readiness scenarios pass deterministically (fails closed on missing migration `0009`, unbootstrapped branch, unverified/quarantined baseline, or missing quarantine port; runs cleanly once `P4-T05` minimal CLI & migration `0009` are available); stops on first `Human Review` under `per_task`; consumes `0` Control Plane LLM tokens.
- **Failure Conditions:** Allowing runner execution before migration `0009` / branch bootstrap / human baseline verification / emergency quarantine are present, bypassing concurrency limits, or running `T02` on unapproved `T01` under `per_task`.
- **Security Boundaries:** Preserves ADR-01, ADR-11, and all locked Phase 4 safety invariants.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `High`
- **Verification Approach:** Tier A mock-port simulations across all 10 `P4-CLOSE-F03` operational scenarios + Interactive Market Stall flows (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator verifies readiness gates and stop behavior before Stage 5.

#### `P4-T13` — Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Baseline View
- **Objective:** Wire `evaluateResourceAwareSchedulePlan()` (`cost/resource-scheduler.ts:48`) into multi-project candidate selection and add strictly additive `sourceBaselineStatus`, `dagSummary`, `contaminatedTaskKeys`, and `unresolvedRemediations` to `factory status --json`.
- **Required Implementation Changes:** Enforce `featureBranchKey`, sticky-slot affinity, and concurrency limits in `evaluateResourceAwareSchedulePlan`; add strictly additive status keys backed by `P4-T05`/`P4-T09` while preserving 100% of existing Model A + F03 JSON keys.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T07`, `P4-T09` *(independently deployable; not a prerequisite of `P4-T11`)*.
- **Inputs:** Approved `P4-DEC-005 A2`, Architecture v1.0 Approved Section 13, `resource-scheduler.ts`, `status-presentation.ts`, `commands.ts`.
- **Expected Outputs:** Wired multi-project planner + enriched read-only status view.
- **Acceptance Criteria:** Rejects concurrent same-feature candidates; accurately displays `VERIFIED_CLEAN_BASELINE` / `UNVERIFIED_BASELINE` / `INVALIDATED_BASELINE`; all `p3h001-status-contract-compatibility.test.mjs` assertions pass verbatim.
- **Failure Conditions:** Breaking existing JSON keys or introducing DB writes in `factory status`.
- **Security Boundaries:** Strictly read-only (`REPEATABLE READ READ ONLY`), 0 LLM tokens.
- **Complexity:** `S` | **Priority:** `P2` | **Risk:** `Low`
- **Verification Approach:** Tier A planner & CLI compatibility tests (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Standard operator diff review.

---

### Stage 5 — Advanced Operator CLI & Permanent 104-Scenario Verification Suite
**Stage Gate:** Stage 5 closes Phase 4 Control Plane implementation readiness (Tier A `UNIT_CONTRACT_PASS` 100% + separately gated Tier B `POSTGRESQL_INTEGRATION_PASS` recorded cleanly); live integrated runtime validation (`P4-M1`) remains separately gated and deferred.

#### `P4-T14` — Advanced Operator CLI (Bulk Preflight, Recovery, Cascade, Rollback & Merge) (`P4-CLOSE-F01`–`F03`)
- **Objective:** Build on `P4-T05`'s minimal human baseline & emergency-quarantine CLI to expose advanced guarded human-only operator workflows: bulk legacy readiness preflight (`--preflight-all`), extended baseline mismatch & post-quarantine diagnostics, Option A fingerprinted cascade confirmation, post-quarantine/interrupted-handoff/crashed-bootstrap recovery, fenced lease clearance, offline rollback, and fenced Option A feature merge.
- **Required Implementation Changes:**
  - Extend `P4-T05` baseline CLI with `--preflight-all` (read-only legacy Phase 3 readiness report) and extended post-quarantine recovery guidance (preserving zero auto-approval and zero automatic destructive Git commands!).
  - Wire remaining guarded human-only commands in `apps/cli/src/`:
    1. `factory review --task <id> --decision rework --note "<note>" [--confirm-cascade-fingerprint <sha256>]` (Stage 1 preview + Stage 2 Option A fingerprinted confirmation; zero `--cascade-rework` / `Blocked -> Ready` flags).
    2. `factory recover --project <key> --actor <human> [--slot <slot-id>] [--reconcile-committed]` (recovers post-quarantine workers, crashed bootstraps, uncertain Git cleanups, interrupted handoffs, and failed Tx 2 swaps; refuses while Unity/Git PID alive).
    3. `factory lease clear --project <key> --lease <id> --token <fencing-token> --actor <human> --reason "<reason>"` (human-only, exact fencing token, liveness/reason required).
    4. `factory worktree rollback --project <key> --slot <slot-id> --task <id> --attempt <id> --before-ref <sha> --actor <human> --confirm-no-user-changes` (explicit operator-authorized offline unleased rollback only; external `.recovery-diffs/`, `Library/` preserved).
    5. `factory feature merge --project <key> --feature <id> --revision <rev> --hash <sha> --actor <human>` (3-phase fenced merge under continuous `feature_branch` lease + locked Model A, non-quarantined A2 baseline, & lineage check + `git merge --no-ff` + `--abort` on conflict).
  - Consolidate complete operator documentation in `docs/cli-usage.md`.
- **Dependencies:** `P4-T02`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`.
- **Inputs:** Approved `P4-DEC-003 A` & `P4-DEC-005 A2`, Architecture v1.0 Approved Sections 6, 7, 9–12, `apps/cli/src/*`.
- **Expected Outputs:** Complete guarded human-only advanced operator CLI surface and updated `docs/cli-usage.md`.
- **Acceptance Criteria:** Every command rejects AI actors (`assertHumanReviewActor`), enforces exact fencing/revision/hash/tree/fingerprint preconditions, never auto-approves baselines, never runs destructive Git without explicit operator confirmation, and leaves zero operational gap between Stage 4 and Stage 5.
- **Failure Conditions:** Auto-approving baselines, mutating `spec_revision_source_baselines`, running destructive Git automatically, or exposing unapproved `Blocked -> Ready`/`--cascade-rework` flags.
- **Security Boundaries:** Human-only authorization, fencing tokens, external recovery-diff confinement, isolated worktree confinement.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Tier A CLI argument & mock-runtime execution tests (`UNIT_CONTRACT_PASS`).
- **Human Approval Boundary:** Operator reviews every CLI guard and help/usage text before `P4-T15`.

#### `P4-T15` — Permanent Deterministic Regression Suite & Verification Matrix (`104` Documented Scenarios) (`P4-CLOSE-V01`)
- **Objective:** Consolidate permanent Tier A (`node:test`, `0` live PostgreSQL/Unity/LLM, `0` hardcoded paths, `0` automated gameplay QA per `ADR-04`) AND separately gated Tier B (disposable local PostgreSQL integration) regression suites covering all **`104` documented mandatory Phase 4 scenarios** (`84` preserved + `20` `P4-DESIGN-CLOSE-002` scenarios: `99` Tier A + `5` Tier B PostgreSQL scenario groups covering all 14 DB assertions), while preserving all **`36` existing Phase 3 permanent regression tests**.
  > **Explicit Evidence Distinction (`P4-CLOSE-V01`):** Documented scenarios (`104`) ≠ executable test case count (a single scenario may expand into multiple `node:test` cases) ≠ verified runtime evidence. Currently: Phase 3 baseline = `36/36 UNIT_CONTRACT_PASS`; Phase 4 Tier A (`1`–`99`) = `NOT_VERIFIED` (not started); Phase 4 Tier B (`100`–`104`) = `BLOCKED_NOT_AUTHORIZED` (migration `0009` & isolated PG execution not yet authorized).
- **Required Implementation Changes:** Wire Tier A suites into `scripts/run-tests.mjs` and Tier B suite into a separate opt-in script (`scripts/run-pg-integration-tests.mjs`, refusing non-local/production DBs) covering all `104` scenarios:
  - **Preserved `P4-F01`–`P4-F05` Tier A Scenarios (`1`–`15`, 15 scenarios):**
    1. Same-feature branch checkout collision detected & blocked before worker execution (`P4-F01`).
    2. Sticky feature-to-slot affinity & controlled fenced `git switch --detach HEAD` handoff (`P4-F01`).
    3. Unreviewed commit contamination detection & blocking (`P4-F02`).
    4. Independent DAG task (`T02`, `depends_on: []`) sharing unapproved Git ancestry (`C1`) blocked under `per_task` (`P4-F02`, `P4-DEC-004 A`).
    5. Rejection of upstream commit `C1` after downstream/independent `T02` committed `C2` (`milestone_only`) invalidating `T02` and its artifacts (`P4-F02`, `P4-F05`).
    6. Fenced rollback vs. competing slot claim — competing scheduler receives `slots_busy` throughout cleanup (`P4-F03`).
    7. Lease expiry before cleanup — fenced check aborts cleanup fail-closed and keeps slot `recovery_blocked` (`P4-F03`).
    8. Process restart during crash recovery / checkout handoff — idempotent convergence via `git worktree list --porcelain` & `WorkflowRecoveryService` (`P4-F01`, `P4-F03`, `P4-D07`).
    9. SQL lock-order trace audit across `startClaimedTask`, `recordVerifiedBuildAndArtifact`, `completeStaticCheckPass`, `rejectTaskForRework`, and `40P01`/`55P03` bounded retry (`P4-F04`).
    10. External Git/signing operation after stale eligibility — post-op transactional revalidation rejects & cleans up (`P4-F04`).
    11. Lawful stale-task recovery — zero `Blocked -> Ready` transitions; locked `P4-DEC-003 Option A` terminal-block + new-revision flow verified (`P4-F05`, `P4-DEC-003 A`).
    12. Immutable `Completed` task protection — rejecting upstream when descendant is `Completed` fails closed (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`) (`P4-F02`, `P4-F05`).
    13. Multi-task `FeatureWorkflowRunner` default `per_task` Human Review stop behavior + `milestone_only` progression (`P4-F02`, `P4-DEC-004 A`).
    14. Two-slot cross-feature parallelism (`feat/feature-a` on `slot-1`, `feat/feature-b` on `slot-2`) with isolated `Library/` caches (`P4-F01`).
    15. Preservation of Model A computed completion (`REPEATABLE READ READ ONLY`), F03 fail-closed active revision, and all `36` existing Phase 3 regression tests (`P4-F04`, `ADR P3H-001 v1.1`).
  - **Preserved `P4-V02-F01`–`P4-V02-F05` Tier A Scenarios (`16`–`41`, 26 scenarios):**
    16. Rejected `C1` remains in Git ancestry after valid `C3` remediation without blocking post-remediation progress (`P4-V02-F01`).
    17. Old `C2` output & APK built at `C2` remain permanently invalidated after `C3`/`C4` (`P4-V02-F01`).
    18. New `C4` output & new post-remediation APK become eligible ONLY after required remediation, re-execution, Static Check, and review checks pass (`P4-V02-F01`).
    19. `T01` rework attempt executes despite its own rejected ancestor `C1` (scoped Self-Remediation Exception) (`P4-V02-F01`).
    20. Unrelated contaminated task remains blocked while `T01` self-remediation is in progress or awaiting Human Review under `per_task` (`P4-V02-F01`).
    21. Repeated rework (`C1` rejected → `C3` rejected → `C5` approved) preserves immutable history and advances remediation boundary to `C5` (`P4-V02-F01`).
    22. `approveSpecRevision` SQL trace satisfies strict `T2 -> T3 -> T4a -> T5 -> T6 -> T7 -> T9` lock order and rolls back T4a INSERT on mock block (`P4-V02-F02`).
    23. `approveSpecRevision` vs. `startClaimedTask` mock concurrency ordering (`P4-V02-F02`).
    24. Revision approval vs. Human Review / rework mock concurrency ordering (`P4-V02-F02`).
    25. Exact idempotent replay, F03 active revision fail-closed, and `migrations/0006`–`0009` caller pre-locking contract (`P4-V02-F02`).
    26. Lease expires while `git reset --hard` is actively executing — kill requested, PID exit awaited, task `Blocked`, slot stays `recovery_blocked` (`P4-V02-F03`).
    27. Lease expires between `git reset` and `git clean` — `git clean` does not start, slot stays `recovery_blocked` (`P4-V02-F03`).
    28. Git process remains alive after cancellation request — slot remains `recovery_blocked` (`P4-V02-F03`).
    29. Process restart discovers uncertain cleanup and keeps slot blocked until confirmed dead (`P4-V02-F03`).
    30. External `<worktreesRoot>/.recovery-diffs/` survives `git clean` (and in-worktree `recoveryDiffsDir` rejected at construction) (`P4-V02-F03`).
    31. Duplicate recovery after clean rollback is idempotent and preserves unrelated files & `Library/` (`P4-V02-F03`).
    32. Rejecting `T01` without explicit cascade authorization fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) with zero fabricated `T02`/`T03` review actions (`P4-V02-F04`).
    33. Exact authorized Option A cascade succeeds only for approved `impactFingerprint` with strictly 1 human `review_actions` (zero fabricated rows on `T02`/`T03`) (`P4-V02-F04`, `P4-DEC-003 A`).
    34. `impactFingerprint` mismatch from concurrent drift fails closed (`WF_CASCADE_FINGERPRINT_MISMATCH`) (`P4-V02-F04`).
    35. Duplicate identical cascade request returns `idempotentReplay: true`; changed payload on same key fails closed (`P4-V02-F04`).
    36. `Completed` and `Running`/`Static Check` affected tasks retain fail-closed behavior (`P4-V02-F04`).
    37. Zero `feature_branch` ownership gap during `slot-1 -> slot-2` detached transfer (`L_branch` stays continuously `active`) (`P4-V02-F05`).
    38. Competing scheduler attempting to claim the same feature during handoff receives `slots_busy` (`P4-V02-F05`).
    39. Crash after `slot-1` detach before `slot-2` switch is recoverable via `WorkflowRecoveryService` (`P4-V02-F05`).
    40. `FeatureWorkflowRunner` refuses unsafe partial initialization lacking `P4-T09` or `P4-T12` (`P4-V02-F05`).
    41. Final `P4-T01`..`P4-T15` DAG is strictly acyclic and matches Stage 4 entry gates (`P4-V02-F05`).
  - **Preserved `P4-V021-R01`–`P4-V021-R03` Tier A Scenarios (`42`–`74`, 33 scenarios):**
    42. New immutable `spec_revision` (`rev-0002`) approved while Git `HEAD` still holds invalidated `C2` fails closed (`CONTAMINATED_BASELINE` / `UNVERIFIED_BASELINE`) (`P4-V021-R01`).
    43. Missing baseline verification evidence after prior-revision contamination blocks scheduling, build, and release (`UNVERIFIED_BASELINE`) (`P4-V021-R01`).
    44. Verified clean base commit (`VERIFIED_CLEAN_BASELINE`) with exact `(commitSha, treeSha)` permits execution (`P4-V021-R01`).
    45. Human-verified remediation commit (`VERIFIED_REMEDIATED_BASELINE`) with exact `(C_rem, C_rem^{tree})` permits execution (`P4-V021-R01`).
    46. Baseline commit or `HEAD^{tree}` mismatch fails closed (`SOURCE_IDENTITY_MISMATCH`) (`P4-V021-R01`).
    47. Out-of-band commit appended to `feat/<feature-id>` after baseline verification fails closed at worker claim (`SOURCE_IDENTITY_MISMATCH`) (`P4-V021-R01`).
    48. Superseded revision artifact inspected after switch to `rev-0002` fails closed (`STALE_SUPERSEDED_REVISION`) (`P4-V021-R01`).
    49. Old contaminated APK built at `C2` remains permanently invalid after `rev-0002` baseline verification (`P4-V021-R01`).
    50. New APK built on `rev-0002` from verified remediation baseline + valid attempts passes provenance and release checks (`P4-V021-R01`).
    51. Repeated baseline verification with identical `idempotencyKey` and payload returns `idempotentReplay: true` (`P4-V021-R01`).
    52. Conflicting baseline verification evidence reusing `idempotencyKey` fails closed (`WF_BASELINE_CONFLICTING_DECISION`) (`P4-V021-R01`).
    53. SQL trace proves `rejectTaskForRework` executes ALL Tier 6 locks, `review_actions` INSERT, and `task_attempts` INSERT strictly BEFORE Tier 7 `resource_leases FOR SHARE` (`P4-V021-R02`).
    54. Holding lease discovered at Tier 7 aborts transaction rolling back `review_actions` INSERT in mock tx (`P4-V021-R02`).
    55. Holding lease discovered at Tier 7 aborts transaction rolling back `task_attempts` INSERT and `tasks`/`task_runs` UPDATEs in mock tx (`P4-V021-R02`).
    56. Duplicate identical rework review replay returns `idempotentReplay: true` at Tier 6a without extra writes (`P4-V021-R02`).
    57. Conflicting rework review replay on same `idempotency_key` fails closed (`WF_REVIEW_CONFLICTING_DECISION`) (`P4-V021-R02`).
    58. Concurrent rework vs. `DagScheduler.scheduleNextTask()` claim ascending lock order (`P4-V021-R02`).
    59. Concurrent rework vs. `SpecRevisionGovernanceService.approveSpecRevision()` Tier 2 serialization (`P4-V021-R02`).
    60. FK / unique constraint error mapping (`uq_task_attempts_one_active_per_task` / `source_review_action_id UNIQUE`) fails closed cleanly (`P4-V021-R02`).
    61. Cascade `impactFingerprint` mismatch detected at Tier 5 fails closed before any Tier 6 writes occur (`P4-V021-R02`).
    62. Simulated `40P01`/`55P03` lock timeout/deadlock retries at most 2x on DB-only rework transaction (`P4-V021-R02`).
    63. `globalMaxConcurrency = 1` sticky affinity reuses idle `slot-1` (`1/1` slot, `1/1` branch) (`P4-V021-R03`).
    64. `globalMaxConcurrency = 1` safe detached-slot handoff (Rule 4A) completes via continuous `L_branch` + atomic Tx 2 slot swap (`1/1` peak each) (`P4-V021-R03`).
    65. `globalMaxConcurrency = 1` occupied destination (`feat/A` on `slot-1`, `feat/B` on `slot-2`) deterministically refuses 2-branch displacement (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`) (`P4-V021-R03`).
    66. `globalMaxConcurrency = 1` active worker conflict returns `slots_busy` without interference (`P4-V021-R03`).
    67. `globalMaxConcurrency = 2` two independent features execute concurrently across `slot-1` and `slot-2` (`2/2` each) (`P4-V021-R03`).
    68. `globalMaxConcurrency = 2` controlled 2-branch displacement acquires `L_branchA + L_branchB` in `ORDER BY resource_key` (`2/2`) and releases `L_branchB` cleanly (`P4-V021-R03`).
    69. Branch lease admission denial (`SCH_SLOT_CONFLICT` / capacity full) rolls back Tx 1 cleanly with zero leaked leases (`P4-V021-R03`).
    70. Atomic Tx 2 slot swap failure (destination claimed concurrently) rolls back cleanly, releases `L_slot_old` + `L_branch` after verified detach, and returns `slots_busy` (`P4-V021-R03`).
    71. Mid-handoff lease expiry during detach or swap transitions leases to `recovery_blocked` (never released in `finally`) (`P4-V021-R03`).
    72. Competing scheduler attempting to claim destination slot or `feat/A` during handoff receives `slots_busy` (`P4-V021-R03`).
    73. Crash recovery after detach before destination switch converges cleanly via `WorkflowRecoveryService` (`P4-V021-R03`).
    74. Primary repository checkout of `feat/A` fails closed (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`) at both limits `1` and `2` (`P4-V021-R03`).
  - **Preserved `P4-DESIGN-CLOSE-001` Tier A Scenarios (`75`–`84`, 10 scenarios):**
    75. First specification revision (`rev-0001`) on a brand-new feature with clean `baseBranch` origin but NO `spec_revision_source_baselines` row fails closed (`UNVERIFIED_BASELINE`) (`P4-DESIGN-CLOSE-001`).
    76. First specification revision (`rev-0001`) with valid human-verified baseline in `spec_revision_source_baselines` evaluates `VERIFIED_CLEAN_BASELINE` and permits execution (`P4-DESIGN-CLOSE-001`).
    77. Human-rejected baseline proposal (`C1`) persisted in `audit_events` (`spec_revision.source_baseline_rejected`) without consuming `UNIQUE (spec_revision_id)` (`P4-DESIGN-CLOSE-001`).
    78. Corrected baseline proposal (`C2`) with new `idempotency_key` succeeds after `C1` rejection while preserving `C1` rejection history; re-submitting identical rejected `(C1, C1^{tree})` fails closed (`WF_BASELINE_PROPOSAL_ALREADY_REJECTED`) (`P4-DESIGN-CLOSE-001`).
    79. Exact idempotent replay of baseline verification (and rejection) with identical `idempotency_key` and payload returns `{ idempotentReplay: true }` (`P4-DESIGN-CLOSE-001`).
    80. Conflicting baseline proposal reusing `idempotency_key` with changed commit, tree, method, or decision fails closed (`WF_BASELINE_CONFLICTING_DECISION`) (`P4-DESIGN-CLOSE-001`).
    81. Two concurrent baseline verification attempts serialize cleanly (`1` winner; `1` `WF_BASELINE_ALREADY_VERIFIED` or exact replay) (`P4-DESIGN-CLOSE-001`).
    82. Previously verified baseline invalidated via `spec_revision.source_baseline_invalidated` transitions fail-closed (`INVALIDATED_BASELINE`), preserves immutable A2 row, blocks further work/builds/releases, and requires new immutable `spec_revision` (`P4-DESIGN-CLOSE-001`).
    83. Migration `0009` DDL static/contract parser check verifying required constraints, candidate-key FKs, and immutability trigger declarations (`P4-DESIGN-CLOSE-001`, Tier A static check; real PostgreSQL enforcement verified in Tier B scenario #100!).
    84. Existing Phase 3 legacy features/revisions lacking a `spec_revision_source_baselines` row fail closed (`UNVERIFIED_BASELINE`) without automatic backfill or synthetic approvals until explicitly human-verified (`P4-DESIGN-CLOSE-001`).
  - **New `P4-CLOSE-F01` Pre-Execution Branch Bootstrap Tier A Scenarios (`85`–`90`, 6 scenarios):**
    85. `rev-0001` branch bootstrap creates `feat/<feature-id>` via `git branch` from `baseBranch` under temporary fenced `feature_branch` lease without invoking any worker or touching primary repo checkout (`P4-CLOSE-F01`).
    86. Bootstrap on existing branch matching expected origin succeeds idempotently; bootstrap on existing diverged branch fails closed (`WT_BOOTSTRAP_BRANCH_DIVERGED`) without resetting or overwriting (`P4-CLOSE-F01`).
    87. Bootstrap rejects `feat/<feature-id>` checked out in primary repo (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`) or dirty/active secondary worktree (`P4-CLOSE-F01`).
    88. Crash after `git branch` creation before lease release leaves temporary `feature_branch` lease `recovery_blocked`; recovery clears lease and identical retry converges idempotently while conflicting origin SHA fails closed (`P4-CLOSE-F01`).
    89. Concurrent bootstrap attempts for the same feature serialize via `feature_branch` lease (`1` winner, `1` `SCH_SLOT_CONFLICT`) (`P4-CLOSE-F01`).
    90. Bootstrap blocked by `globalMaxConcurrency` ceiling or `recovery_blocked` lease fails closed (`slots_busy` / `blocked_for_recovery`) (`P4-CLOSE-F01`).
  - **New `P4-CLOSE-F02` Emergency Baseline Quarantine Tier A Scenarios (`91`–`96`, 6 scenarios):**
    91. Emergency quarantine succeeds immediately in short `T2..T4b -> T9` DB tx while a task is `Running`, in `Static Check`, running Unity, or running a Git subprocess (never blocked by active workers or holding leases!) (`P4-CLOSE-F02`).
    92. Active worker hitting `completeStaticCheckPass` or `recordVerifiedBuildAndArtifact` after quarantine fails closed (`WF_BASELINE_INVALIDATED`), preserves historical provenance, and transitions worktree lease to `recovery_blocked` (`P4-CLOSE-F02`).
    93. Quarantine during external signing (`apksigner`) triggers Phase C `T2..T4b` revalidation rollback of `signing_events(PASS)` and unlinks temp signed artifact via `unlinkRegularFileIfIdentityMatches` (`P4-CLOSE-F02`).
    94. Duplicate identical quarantine request returns `idempotentReplay: true`; conflicting `idempotency_key` reuse fails closed (`WF_BASELINE_CONFLICTING_DECISION`) (`P4-CLOSE-F02`).
    95. Quarantine persists cleanly even when async worker cancellation signal fails; slot stays `recovery_blocked` until PID/Unity/Git exit confirmed (`P4-CLOSE-F02`).
    96. After quarantine and worker recovery, a new immutable `spec_revision` (`rev-next`) with a freshly verified A2 baseline resumes production cleanly while the compromised revision stays permanently quarantined (`P4-CLOSE-F02`).
  - **New `P4-CLOSE-F03` Operational Readiness & Delivery Order Tier A Scenarios (`97`–`99`, 3 scenarios):**
    97. Minimal `P4-T05` human CLI executes complete `bootstrap-baseline -> verify-baseline (reject + corrected verify) -> invalidate-baseline` flow independently of Stage 5 `P4-T14` (`P4-CLOSE-F03`).
    98. `FeatureWorkflowRunner` (`P4-T11`) fails closed at startup if migration `0009` schema (`WF_BASELINE_SCHEMA_UNAVAILABLE`), branch bootstrap (`WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED`), verified baseline, or emergency quarantine/cancellation port is missing (`P4-CLOSE-F03`).
    99. `FeatureWorkflowRunner` enables cleanly once all prerequisites (migration `0009`, `P4-T05` minimal CLI, verified baseline, quarantine wiring, `P4-T09`, `P4-T12`) are present (`P4-CLOSE-F03`).
  - **New `P4-CLOSE-V01` Tier B Isolated Local PostgreSQL Integration Scenarios (`100`–`104`, 5 DB scenario groups covering all 14 real PostgreSQL assertions — `BLOCKED_NOT_AUTHORIZED` until Tier B DB authorization granted):**
    100. **Real PostgreSQL Migration `0009` DDL, Keys, Constraints & Triggers:** Apply `0001`–`0009` on disposable local PG; prove `uq_spec_revisions_id_rev_hash` + `uq_spec_revisions_feature_id_pair` FKs, `UNIQUE (spec_revision_id)`, `UNIQUE (idempotency_key)`, `chk_source_baselines_human_actor`, 40-hex commit/tree `CHECK`s, `trg_source_baselines_validate_integrity` (`23514`), and `trg_spec_revision_source_baselines_immutable` (`55000` on `UPDATE`/`DELETE`) (`P4-CLOSE-V01`).
    101. **Real PostgreSQL Resubmission & Concurrent Baseline Acceptance:** Prove rejected proposal in `audit_events` permits corrected baseline insert in `spec_revision_source_baselines` while concurrent dual approvals serialize cleanly to exactly 1 row (`P4-CLOSE-V01`).
    102. **Real PostgreSQL Atomic Rollback on Late Tier 7 Lease Conflict:** Prove `rejectTaskForRework` executing Tier 6 `review_actions` + `task_attempts` INSERTs followed by real Tier 7 holding-lease failure rolls back to `0` committed rows (`P4-CLOSE-V01`).
    103. **Real PostgreSQL Lock Concurrency & Active-Worker Quarantine:** Prove `approveSpecRevision` vs. `startClaimedTask` row-lock serialization and short-tx `quarantineSourceBaseline` committing cleanly while an active worker holds `T7` leases (`P4-CLOSE-V01`).
    104. **Real PostgreSQL `lock_timeout` (`55P03`), Deadlock (`40P01`) & Evidence Reporting Separation:** Prove real `SET LOCAL lock_timeout` / `40P01` handling and verify reporting tooling strictly distinguishes `UNIT_CONTRACT_PASS` vs. `POSTGRESQL_INTEGRATION_PASS` vs. `BLOCKED_NOT_AUTHORIZED` (`P4-CLOSE-V01`).
- **Dependencies:** `P4-T01` through `P4-T14`.
- **Inputs:** All Phase 4 modules.
- **Expected Outputs:** Permanent Tier A regression suites (`scripts/run-tests.mjs`) + separately gated Tier B isolated local PostgreSQL integration suite (`scripts/run-pg-integration-tests.mjs`).
- **Acceptance Criteria:**
  - Tier A: `100%` `UNIT_CONTRACT_PASS` across all `36` preserved Phase 3 tests + all `99` Tier A Phase 4 scenarios (`0` live DB/Unity/LLM, `0` gameplay QA).
  - Tier B (separately gated): `100%` `POSTGRESQL_INTEGRATION_PASS` across all `5` Tier B PostgreSQL scenario groups (`14` real DB assertions) on a disposable local test database (or explicitly reported `BLOCKED_NOT_AUTHORIZED` until authorized).
- **Failure Conditions:** Flaky timing tests, skipped scenarios, hardcoded paths, automated gameplay testing, connecting Tier B to non-local/production databases, or misrepresenting `UNIT_CONTRACT_PASS` as `POSTGRESQL_INTEGRATION_PASS`.
- **Security Boundaries:** Continuously verifies every fail-closed security, bootstrap, baseline, migration `0009`, quarantine, provenance, fencing, cascade-auth, and concurrency boundary.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** Tier A (`corepack pnpm run typecheck && corepack pnpm run test`) + separately gated Tier B (`node ./scripts/run-pg-integration-tests.mjs` against disposable local test PG).
- **Human Approval Boundary:** Separate authorization for Tier B DB execution; operator reviews both Tier A and Tier B reports before considering any live `P4-M1` authorization.

---

## 4. Two-Tier Verification Strategy & Deferred Integrated Runtime Milestone (`P4-M1`)

| Verification Tier | Mechanism | Current Evidence Status |
|---|---|---|
| **Static & Type Checks** | `corepack pnpm run typecheck` (`0 LLM`) | `NOT_VERIFIED` *(Phase 4 implementation not started)* |
| **Tier A — Deterministic Local Contract Suite** | `corepack pnpm run test` (`node:test`, `0` live PG/Unity/LLM, `0` gameplay QA) | `36/36` Phase 3 `UNIT_CONTRACT_PASS` · `0/99` Phase 4 Tier A `NOT_VERIFIED` *(implementation not started)* |
| **Tier B — Isolated Local PostgreSQL Integration Suite** | Disposable local PG test DB (`0001`–`0009`, `5` scenario groups / `14` DB assertions; NEVER production/shared DB) | `BLOCKED_NOT_AUTHORIZED` *(migration `0009` creation & Tier B DB execution NOT authorized)* |
| **Unity Batchmode & Android Build Verification** | Real Unity `-batchmode` + `FactoryBuilder.BuildAndroid` | `DEFERRED` *(until Phase 4 implementation complete & separately authorized)* |
| **Final Integrated Multi-Task E2E Milestone (`P4-M1`)** | Live 5-task *Interactive Market Stall* run against real PG + Unity + Codex + Antigravity + Human Review + Option A Merge | `DEFERRED` *(explicitly deferred by Human System Owner until full implementation & Tier A + Tier B pass)* |
| **Manual Human Gameplay QA & Production Signing** | Physical Android device playtest ([ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md)) + verified CI signing (`ADR-04`, `ADR-11`) | `DEFERRED` / `BLOCKED_NOT_AUTHORIZED` *(manual human work + pre-production blockers `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`)* |

### Explicitly Deferred Non-Phase-4 Items
`DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `P3H-004` (upstream token telemetry), `V5R-001/002`, `QA-DEV-01`, Model B persisted feature finalization, `P3H-001-F03` non-local rollout, `P4-DEC-003` rejected Options B & C, second game engine adapter (`ADR-02`), and web dashboard UI remain explicitly outside Phase 4 implementation scope.

---

## Appendix — `P4-DESIGN-CLOSE-002` Final Sign-Off Backlog Alignment

| Finding | Backlog Impact Summary | Updated Tasks | New `P4-T15` Scenarios |
|---|---|---|---|
| **`P4-CLOSE-F01`** | Added pre-execution branch bootstrap (`bootstrapFeatureBranchForBaseline`) in `P4-T03`, minimal bootstrap CLI in `P4-T05`, crashed-bootstrap recovery in `P4-T06`, and bootstrap readiness check in `P4-T11`. | `P4-T03`, `P4-T05`, `P4-T06`, `P4-T11`, `P4-T14`, `P4-T15` | `85`–`90` (`6` Tier A) |
| **`P4-CLOSE-F02`** | Added decoupled short-tx emergency quarantine in `P4-T02`/`P4-T05`, async post-quarantine worker cancellation & recovery in `P4-T06`, review block in `P4-T07`, release/signing quarantine guards in `P4-T09`, and runner check in `P4-T11`. | `P4-T02`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15` | `91`–`96` (`6` Tier A) |
| **`P4-CLOSE-F03`** | Placed minimal human `bootstrap-baseline`, `verify-baseline`, and `invalidate-baseline` CLI in `P4-T05` (Stage 2), retained advanced ergonomics in `P4-T14` (Stage 5), and added explicit fail-closed operational activation gate in `P4-T11`. | `P4-T05`, `P4-T11`, `P4-T14`, `P4-T15` | `97`–`99` (`3` Tier A) |
| **`P4-CLOSE-V01`** | Separated **Tier A** (`UNIT_CONTRACT_PASS`, local mock `node:test`) from separately gated **Tier B** (`POSTGRESQL_INTEGRATION_PASS`, disposable local PG covering 14 real DB assertions) across `P4-T02`, `P4-T05`, `P4-T07`, and `P4-T15`. | `P4-T02`, `P4-T05`, `P4-T07`, `P4-T15` | `100`–`104` (`5` Tier B PG groups) |
