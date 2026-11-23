# Phase 4 — Multi-Task Production Workflow Implementation Backlog (v0.2.2)

> **Task ID:** `P4-DESIGN-001-V0.2.2`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Revision Date (UTC):** `2026-11-23`  
> **Authorization Notice:** **Implementation Authorization: NOT GRANTED.** This backlog does NOT authorize Phase 4 implementation, database migrations, live Factory execution, or Git commit/push/deployment.  
> **Parent Architecture:** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.2_PROPOSED.md](../architecture/PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.2_PROPOSED.md)  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](../architecture/PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md) *(preserved unchanged)*  
> **Historical Drafts (Preserved Unchanged):** [Backlog v0.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md), [Backlog v0.2](PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md), and [Backlog v0.2.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md)  
> **Approved Baseline:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](../architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) & [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md)

---

## 1. Version History & Traceability (`P4-F01`–`F05`, `P4-V02-F01`–`F05`, `P4-V021-R01`–`R03`)

| Version | Status | Summary |
|---|---|---|
| `v0.1` ([Backlog v0.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Initial 15-task (`P4-T01`–`P4-T15`) 5-stage backlog. |
| `v0.2` ([Backlog v0.2](PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Incorporated `P4-F01`–`P4-F05`, gated `P4-T07`/`P4-T11` on `P4-T05`, added 15 regression scenarios. |
| `v0.2.1` ([Backlog v0.2.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.2.1_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Incorporated `P4-V02-F01`–`F05`, added `P4-T09` & `P4-T12` to `P4-T11`, expanded `P4-T15` to `41` scenarios. |
| `v0.2.2` (this document) | `PROPOSED — Pending Human System Owner Approval` (2026-11-23) | Preserves all 15 task IDs (`P4-T01`–`P4-T15`) across 5 stages and deferred `P4-M1`, integrates `P4-V021-R01` (cross-revision source baseline verification), `P4-V021-R02` (strict Tier 6-before-Tier 7 rework ordering), and `P4-V021-R03` (concurrency-aware handoff limits), adds `P4-T05` to `P4-T06` & `P4-T14`, and expands `P4-T15` to **`74` mandatory Phase 4 deterministic regression scenarios** (`41` preserved + `11` R01 + `10` R02 + `12` R03) alongside `36` preserved Phase 3 tests (`110` total when implemented; Phase 4 currently `NOT_VERIFIED — NOT STARTED`). |

### Traceability Matrix (`P4-V021-R01`–`R03` & Historical Findings → Backlog Tasks)

| Review Finding | Primary Implementing Tasks | Verification (`P4-T15`) | Blocking Owner Decisions |
|---|---|---|---|
| **`P4-F01`–`P4-F05`** *(preserved)* | `P4-T02`–`P4-T14` | Scenarios `1`–`15` (`15`) | `P4-DEC-002`–`004` |
| **`P4-V02-F01`–`P4-V02-F05`** *(preserved)* | `P4-T02`–`P4-T14` | Scenarios `16`–`41` (`26`) | `P4-DEC-002`–`005` |
| **`P4-V021-R01`** (Cross-Revision Source Baseline Verification) | `P4-T02`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14` | Scenarios `42`–`52` (`11`) | `P4-DEC-002`, `P4-DEC-003`, **`P4-DEC-005` (Path A1 vs. A2)** |
| **`P4-V021-R02`** (Strict Tier 6-Before-Tier 7 Rework Lock Order) | `P4-T02`, `P4-T07`, `P4-T12` | Scenarios `53`–`62` (`10`) | None |
| **`P4-V021-R03`** (Concurrency-Aware Feature-Branch Handoff) | `P4-T03`, `P4-T06`, `P4-T11`, `P4-T14` | Scenarios `63`–`74` (`12`) | `P4-DEC-004` |

---

## 2. Recalculated Dependency Graph & Capability Verification (`P4-V021-R01`–`R03`)

### Dependency Verification Rationale
1. **`P4-T05` Precedes Every Task That Can Activate Production Against a New Revision:** `P4-T05` implements fail-closed `verifyActiveRevisionSourceBaseline()` and `isSourceLineageCurrentlyValid()`. `P4-T06`, `P4-T07`, `P4-T08`, `P4-T09`, `P4-T10`, `P4-T11`, and `P4-T14` ALL depend on `P4-T05`. Because `P4-T05` fails closed whenever baseline evidence is missing, it is safe to implement `P4-T05` in Stage 2 before `P4-T14` exposes the operator CLI `factory spec verify-baseline` in Stage 5.
2. **`P4-T05` Added to `P4-T06` and `P4-T14`:** `WorkflowRecoveryService` (`P4-T06`) needs `P4-T05` to diagnose interrupted baseline verification and lineage state cleanly (`T02 -> T03 -> T04/T05 -> T06`, strictly acyclic); Operator CLI (`P4-T14`) exposes `factory spec verify-baseline` and baseline mismatch diagnostics built on `P4-T05`.
3. **`P4-T09` and `P4-T12` Retained as Mandatory Prerequisites of `P4-T11`:** `FeatureWorkflowRunner` (`P4-T11`) cannot start without attempt/baseline artifact provenance guards (`P4-T09`) and provider preflight + exact replay (`P4-T12`). `P4-T13` remains independently deployable (not required by `P4-T11`).
4. **Zero Circular Dependencies, Zero Uncovered Mandatory Capabilities:** All 15 tasks `P4-T01`–`P4-T15` form a verified acyclic DAG covering every `P4-V021-R01`–`R03` requirement.

```mermaid
flowchart TB
  T01["P4-T01 · S1<br/>TASKS.json v1.1 Contracts"]
  T02["P4-T02 · S1<br/>F05 Snapshots & Strict T1..T9 Lock Order"]
  T03["P4-T03 · S1<br/>Tx DAG & Concurrency-Aware Branch Handoff"]

  T04["P4-T04 · S2<br/>Supervised Fenced Rollback & External Diffs"]
  T05["P4-T05 · S2<br/>Source Baseline Verifier & Effective Lineage"]
  T06["P4-T06 · S2<br/>Crash-Safe Dispatcher & RecoveryService"]

  T07["P4-T07 · S3<br/>Strict T6->T7 Cascade Rework & Stale Recovery"]
  T08["P4-T08 · S3<br/>Read-Only Upstream Context Packet"]
  T09["P4-T09 · S3<br/>Baseline-Bound Manifests & Artifact Guards"]
  T10["P4-T10 · S3<br/>Per-Task Asset/Scene/Build & iOS Provenance"]

  T12["P4-T12 · S4a<br/>Provider Preflight & Exact Cascade Replay"]
  T11["P4-T11 · S4b<br/>FeatureWorkflowRunner (Full Safety Gated)"]
  T13["P4-T13 · S4<br/>Resource Planner & Status DAG/Stale View"]

  T14["P4-T14 · S5<br/>Operator Baseline, Cascade, Recovery & Merge CLI"]
  T15["P4-T15 · S5<br/>Permanent 74-Scenario Phase 4 Regression Suite"]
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

| Task ID | Stage | Title | Priority | Complexity | Risk | Dependencies (v0.2.2 Verified DAG) | Findings Addressed | Blocking Decisions |
|---|---|---|---|---|---|---|---|---|
| `P4-T01` | 1 | Additive Multi-Task `TASKS.json` Contract & Validators | P0 | M | Low | None | `P4-D01`, `P4-D08` | `P4-DEC-001` |
| `P4-T02` | 1 | F05 Snapshots, Strict `T1..T9` Lock Order (Incl. `T6->T7` Rework) & External I/O Revalidation | P0 | L | High | None | `P4-F04`, `P4-V02-F02`, `P4-V021-R01`, `P4-V021-R02` | None |
| `P4-T03` | 1 | Transactional DAG, Sticky Affinity & Concurrency-Aware Branch Handoff | P0 | L | High | `P4-T02` | `P4-F01`, `P4-F02`, `P4-F04`, `P4-V02-F05`, `P4-V021-R03` | `P4-DEC-004` |
| `P4-T04` | 2 | Supervised Fenced Rollback, External `.recovery-diffs/` & `P3I-003` Retries | P0 | L | High | `P4-T03` | `P4-F03`, `P4-V02-F03`, `P3I-003` | None |
| `P4-T05` | 2 | Cross-Revision Source Baseline Verification & Effective Remediation Lineage | P0 | L | High | `P4-T03` | `P4-F02`, `P4-V02-F01`, `P4-V021-R01` | `P4-DEC-002`, `P4-DEC-004`, `P4-DEC-005` |
| `P4-T06` | 2 | Crash-Safe Dispatcher & `WorkflowRecoveryService` (Git PID, Handoff & Baseline Recovery) | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T04`, `P4-T05` | `P4-F01`, `P4-F03`, `P4-F04`, `P4-V02-F03`, `P4-V02-F05`, `P4-V021-R01`, `P4-V021-R03` | None |
| `P4-T07` | 3 | Strict `T6->T7` Fingerprinted Cascade Rework, Invalidation & Stale Recovery | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T05` | `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F04`, `P4-V021-R01`, `P4-V021-R02` | `P4-DEC-002`, `P4-DEC-003` |
| `P4-T08` | 3 | Read-Only Upstream Context & Signatures in `StatelessTaskPacket` | P0 | M | Medium | `P4-T01`, `P4-T05` | `P4-D01`, `P4-D08` | `P4-DEC-001` |
| `P4-T09` | 3 | Baseline-Bound `TaskOutputManifest` & Attempt-Level Artifact Release Guards | P0 | M | Medium | `P4-T01`, `P4-T05`, `P4-T07` | `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05`, `P4-V021-R01` | `P4-DEC-005` |
| `P4-T10` | 3 | Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity | P1 | M | Medium | `P4-T01`, `P4-T05` | `P4-D08`, `P3H-002` | `P4-DEC-001`, `P4-DEC-006` |
| `P4-T11` | 4 | Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`) | P1 | M | High | `P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T09`, `P4-T10`, `P4-T12` | `P4-F01`, `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05`, `P4-V021-R01`, `P4-V021-R03` | `P4-DEC-004` |
| `P4-T12` | 4 | Pre-Claim Provider Availability Preflight & Exact Cascade Review Replay | P1 | S | Low | `P4-T02`, `P4-T07` | `P4-D02`, `P4-D04`, `P4-V02-F04`, `P4-V02-F05`, `P4-V021-R02` | None |
| `P4-T13` | 4 | Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Baseline View | P2 | S | Low | `P4-T02`, `P4-T03`, `P4-T07`, `P4-T09` | `P4-F01`, `P4-D06`, `P4-V02-F05` | None |
| `P4-T14` | 5 | Operator Source Baseline, Cascade Confirmation, Handoff Recovery & Merge CLI | P0 | M | High | `P4-T02`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07` | `P4-F01`, `P4-F03`–`F05`, `P4-V02-F03`–`F05`, `P4-V021-R01`, `P4-V021-R03` | `P4-DEC-003`, `P4-DEC-005` |
| `P4-T15` | 5 | Permanent Deterministic Multi-Task Regression Suite (74 Phase 4 Scenarios) | P0 | L | Low | `P4-T01`..`P4-T14` | All (`P4-F01`–`F05`, `P4-V02-F01`–`F05`, `P4-V021-R01`–`R03`) | None |

---

## 3. Detailed Task Contracts (v0.2.2 Aligned)

### Stage 1 — Foundational Contracts, Strict `T1..T9` Transaction Safety & Concurrency-Aware Affinity
**Stage Gate:** All Stage 1 tasks must pass `typecheck` and deterministic lock-order, rollback, and concurrency-aware handoff tests before Stage 2 begins.

#### `P4-T01` — Additive Multi-Task `TASKS.json` Contract & Validators
- **Objective:** Extend `schemas/tasks.schema.json` and `packages/contracts/src/validators/tasks.ts` with strictly optional Phase 4 task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`) and cross-file validation against `ASSET_MANIFEST.json`.
- **Required Implementation Changes:** Implement `P4-DEC-001` versioning; validate `context_from` entries are DAG ancestors; validate `read_only_scope` with `forbidUnityYamlTargets: true`; restrict `asset_ids` to `asset_script`, `scene_job_path` to `code_scene`, and `build_profile` to `ci_build`; cross-check `asset_ids` against `ASSET_MANIFEST.json`.
- **Dependencies:** None (blocked on `P4-DEC-001`).
- **Inputs:** Approved `P4-DEC-001`, Architecture v0.2.2 Sections 5 & 14.
- **Expected Outputs:** Updated schema, TypeScript types, validators, and contract unit tests.
- **Acceptance Criteria:** Existing v1.0 `TASKS.json` fixtures pass unchanged; invalid fields fail closed with `CTR_*` diagnostics.
- **Failure Conditions:** Breaking v1.0 compatibility or permitting `.unity`/`.prefab`/`.meta` in `read_only_scope`.
- **Security Boundaries:** `additionalProperties: false`, path-traversal blocking, ADR-08 compliance.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck` + `node:test` contract tests.
- **Human Approval Boundary:** Owner approves `P4-DEC-001` before start and reviews diff upon completion.

#### `P4-T02` — F05 Snapshots, Strict `T1..T9` Lock Order (Incl. `T6->T7` Rework) & External I/O Revalidation (`P4-F04`, `P4-V02-F02`, `P4-V021-R01`, `P4-V021-R02`)
- **Objective:** Enforce strict ascending `T1..T9` lock ordering across ALL 13 Control Plane transactions — including reordering `approveSpecRevision` (`T2..T4 -> T5 -> T6 -> T7 -> T9`), ensuring `rejectTaskForRework` executes ALL Tier 6 reads, locks, `review_actions` inserts, and `task_attempts` inserts strictly **before** Tier 7 `resource_leases FOR SHARE` verification (with atomic rollback on T7 conflict), pre-locking `T2..T5` ahead of `migrations/0006`–`0008` trigger checks, adding `REPEATABLE READ READ ONLY` Model A snapshots, and adding bounded `lock_timeout` + `40P01`/`55P03` retries for DB-only transactions.
- **Required Implementation Changes:**
  - Add `withReadOnlySnapshotTransaction()` (`REPEATABLE READ READ ONLY`) in `database.ts` and default `checkFeatureCompletionEligibility()` to it.
  - Reorder `approveSpecRevision()` (`spec-governance.ts:1007-1483`) to `T2(U) -> T3(U) -> T4(S+I) -> T5(U) -> T6(U) -> T7(S) -> updates -> T9(I)` (optional `diskArtifacts` pre-tx).
  - Refactor rework transaction helper in `tasks.ts`/`engine.ts` so `T2..T5` locks, `T6` locks/reads, `review_actions` INSERT, `task_attempts` INSERT, and `tasks`/`task_runs` UPDATEs complete strictly BEFORE `T7 resource_leases(S)` validation, rolling back all uncommitted Tier 6 writes atomically if any holding lease is found at Tier 7 (`P4-V021-R02`).
  - Harmonize `startClaimedTask()`, `recordVerifiedBuildAndArtifact()`, and `completeStaticCheckPass()` onto `T2..T7`; enforce Phase C `T2..T5` pre-locking before `T8` inserts in release/signing; enforce `T2/T3(U)` serialization for baseline verification (`P4-V021-R01`); add `SET LOCAL lock_timeout` + bounded max-2 retry strictly for pure DB-only transactions on `40P01`/`55P03`.
- **Dependencies:** None.
- **Inputs:** Architecture v0.2.2 Sections 11–13, `database.ts`, `spec-governance.ts`, `engine.ts`, `tasks.ts`, `scheduler.ts`, `artifacts-release.ts`, `manager.ts`, `commands.ts`.
- **Expected Outputs:** Strictly ascending `T1..T9` lock ordering across all 13 paths (zero unresolved internal exceptions), snapshot-consistent Model A reads, external-I/O TOCTOU guards, and SQL lock-trace concurrency tests.
- **Acceptance Criteria:**
  - Instrumented SQL lock-trace tests confirm strict `T1..T9` order on `approveSpecRevision`, `rejectTaskForRework`, `startClaimedTask`, `recordVerifiedBuildAndArtifact`, `completeStaticCheckPass`, `mergeFeatureBranchIntoBase`, and `handleReleaseSignCommand`.
  - Simulated Tier 7 lease conflict in `rejectTaskForRework` rolls back uncommitted `review_actions` and `task_attempts` INSERTs atomically (0 rows committed; caller gets error).
  - Simulated FK/unique contention and `40P01`/`55P03` retry cleanly on DB-only transactions and never retry external side effects.
- **Failure Conditions:** Placing `task_attempts` INSERT after `T7 resource_leases`, retaining `T7 -> T4`/`T7 -> T6` inversions, holding a PG tx open across Git/signing, or claiming absolute deadlock impossibility.
- **Security Boundaries:** Preserves F03 fail-closed active revision, Model A read-only completion, `V3R-002` `clock_timestamp()`, and `migrations/0006`–`0008` release triggers.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Instrumented SQL lock-order trace tests, concurrent `approveSpecRevision` / `rejectTaskForRework` / `startClaimedTask` tests, rollback-after-INSERT tests, `40P01`/`55P03` retry tests.
- **Human Approval Boundary:** Operator inspects full SQL lock-order diff before `P4-T03`.

#### `P4-T03` — Transactional DAG, Sticky Affinity & Concurrency-Aware Branch Handoff (`P4-F01`, `P4-F02`, `P4-F04`, `P4-V02-F05`, `P4-V021-R03`)
- **Objective:** Close DAG promotion/claim TOCTOU races, implement live `git worktree list --porcelain` sticky affinity, and implement the **Concurrency-Aware Feature Branch Handoff Contract** preserving continuous `feature_branch` ownership while strictly respecting per-`resource_type` `globalMaxConcurrency` (`1` vs. `2`) with zero admission bypass.
- **Required Implementation Changes:**
  - Lock direct upstream `task_dependencies` inside `markTaskReady()` and all revision tasks `ORDER BY id ASC` inside `scheduleNextTask()`; enforce `P4-F02` exposure gate.
  - Add `WorktreeCheckoutInspector` wrapping live `git worktree list --porcelain` (`git-runner.ts:252-301`).
  - Implement Rules 1–4C (Architecture v0.2.2 Section 8.2): Rule 1 primary-repo conflict fail-closed; Rule 2 sticky affinity; Rule 3 free detached slot; Rule 4A detached-slot transfer under continuous `L_branch` (`1/1` peak at limit `1`); Rule 4B sequential unowned-branch displacement (`1/1` peak at limit `1`); Rule 4C 2-branch simultaneous displacement **deterministically refused with `SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT` at `globalMaxConcurrency = 1`**, permitted only at `globalMaxConcurrency >= 2` when `holding('feature_branch') + 2 <= globalMaxConcurrency` (`ORDER BY resource_key ASC`).
  - Enforce pre-switch `porcelain` guard inside `prepareTaskOnFeatureBranch()` (`WT_BRANCH_CHECKED_OUT_ELSEWHERE`, never `--ignore-other-worktrees`).
- **Dependencies:** `P4-T02` (blocked on `P4-DEC-004`).
- **Inputs:** Architecture v0.2.2 Section 8, `scheduler.ts`, `leases.ts`, `telemetry-leases.ts`, `manager.ts`, `git-runner.ts`.
- **Expected Outputs:** Atomic dependency-verified claim, live Git affinity, and concurrency-aware handoff enforcing exact lease admission limits.
- **Acceptance Criteria:**
  - All 15 Section 8.3 scenarios pass deterministically across `globalMaxConcurrency = 1` and `2`.
  - At `globalMaxConcurrency = 1`, zero code path acquires 2 simultaneous `feature_branch` leases or bypasses capacity checks by changing `resource_type`; occupied-destination 2-branch displacement returns deterministic `SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`.
  - During Rule 4A handoff, `L_branch` remains continuously `active` across detach and Tx 2 slot swap; competing claims receive `slots_busy`.
- **Failure Conditions:** Acquiring 2 `feature_branch` leases at limit `1`, bypassing `globalMaxConcurrency`, releasing `L_branch` mid-handoff, detaching dirty/Unity-active slots, or modifying primary repo checkout.
- **Security Boundaries:** Preserves `FCR-004`/`FRR-006` global concurrency ceiling, `recovery_blocked` capacity accounting, `V3R-002` `clock_timestamp()`, and primary-repo isolation.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Multi-worktree temp-Git-repo tests covering all 15 Section 8.3 scenarios at limits `1` and `2`.
- **Human Approval Boundary:** Owner approves `P4-DEC-004` and reviews affinity/handoff diff before Stage 2.

---

### Stage 2 — Supervised Fenced Rollback, Source Baseline Verification & Crash Recovery
**Stage Gate:** All Stage 2 supervised rollback, cross-revision source baseline verification, effective lineage, and recovery tests must pass before Stage 3 starts.

#### `P4-T04` — Supervised Fenced Rollback, External `.recovery-diffs/` & `P3I-003` Retries (`P4-F03`, `P4-V02-F03`)
- **Objective:** Implement the **Fenced Git Subprocess Lifecycle & Recovery Isolation Contract** (`rollbackFailedTaskUnderFencedLease()` + `SupervisedGitProcessRunner`) with mid-Git lease expiration handling, Windows `taskkill /PID <pid> /T /F` + verified PID exit, conditional lease disposition (no unconditional `finally` release), constructor-enforced external `.recovery-diffs/`, preserved offline rollback guards, and `P3I-003` Windows lock retries.
- **Required Implementation Changes:** Add `SupervisedGitProcessRunner` (`spawn`, tracked `childPid`, timeout, heartbeat `AbortSignal`, Windows process-tree kill, `isLocalPidAlive`); enforce canonical outside-worktree `recoveryDiffsDir` (`WT_RECOVERY_DIR_INSIDE_WORKTREE`) + pre-reset `fsync`/SHA-256 verification; implement `rollbackFailedTaskUnderFencedLease()`; update `StatelessCodeSceneWorker.failAndResolveInDb()` with conditional lease release (`recovery_blocked` on any uncertainty); keep unleased `rollbackFailedTaskToBeforeRef()` unchanged; add `P3I-003` bounded Windows `EBUSY`/`EPERM`/`index.lock` retries.
- **Dependencies:** `P4-T03`.
- **Inputs:** Architecture v0.2.2 Section 10, `git-runner.ts`, `manager.ts`, `process-guard.ts`, `worker.ts`.
- **Expected Outputs:** Supervised fenced rollback, external verified recovery diffs, conditional lease disposition, preserved offline rollback, and `P3I-003` retries.
- **Acceptance Criteria:** Competing scheduler gets `slots_busy` during cleanup; mid-Git lease loss or unconfirmed Windows PID exit keeps slot `recovery_blocked` and forces `Failed -> Blocked`; external `.recovery-diffs/` survives `git clean`; duplicate recovery is idempotent and preserves `Library/`.
- **Failure Conditions:** Unconditional `finally` release on uncertainty, claiming `AbortSignal` alone kills OS children, deleting recovery diffs or `Library/`, or scheduling `compile_retry` on an uncertain worktree.
- **Security Boundaries:** Isolated secondary worktree, outside-worktree evidence confinement, active-Unity/Git-PID absence, fencing tokens.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Fake-subprocess & temp-Git-repo tests covering all mid-Git expiry, unkillable PID, external-diff, and `EBUSY` scenarios.
- **Human Approval Boundary:** Operator inspects supervised termination and conditional lease disposition diff before `P4-T06`.

#### `P4-T05` — Cross-Revision Source Baseline Verification & Effective Remediation Lineage (`P4-F02`, `P4-V02-F01`, `P4-V021-R01`)
- **Objective:** Implement BOTH the **Immutable Spec Revision Source Baseline Verification Contract** (`verifyActiveRevisionSourceBaseline` + `recordSourceBaselineVerification`, Architecture v0.2.2 Section 6) AND the **Rejected Attempt Remediation & Effective Source Lineage Contract** (`isSourceLineageCurrentlyValid` + `findGitAncestryDescendants`, Section 7) so new spec revisions NEVER execute on unverified/contaminated Git `HEAD` and forward-rework commits never suffer permanent raw-ancestry false positives.
- **Required Implementation Changes:**
  - Extend `packages/core/src/worktrees/provenance.ts` to resolve and verify exact `HEAD^{tree}` alongside `HEAD^{commit}`, branch attachment, and post-baseline active-revision commit accounting.
  - Implement `verifyActiveRevisionSourceBaseline()` returning the exact 6 statuses (`VERIFIED_CLEAN_BASELINE`, `VERIFIED_REMEDIATED_BASELINE`, `UNVERIFIED_BASELINE`, `STALE_BASELINE`, `CONTAMINATED_BASELINE`, `SOURCE_IDENTITY_MISMATCH`) — failing closed on the latter four!
  - Implement 3-phase `recordSourceBaselineVerification()` (Phase A Git commit/tree/diff check outside DB tx → Phase B human authorization → Phase C `T2/T3(U)` locked persistence per approved `P4-DEC-005` Path A1 or Path A2, with exact `idempotencyKey` replay & conflict checks).
  - Implement `evaluateEffectiveSourceLineage()` (`isSourceLineageCurrentlyValid`, Section 7.2) + `task.rework_remediation.recorded` audit emitter + `findGitAncestryDescendants()`.
  - Wire baseline + lineage verification into `DagScheduler`, `prepareTaskOnFeatureBranch()`, and `createCiBuildDispatchPort()`.
- **Dependencies:** `P4-T03` (blocked on `P4-DEC-002`, `P4-DEC-004`, `P4-DEC-005`).
- **Inputs:** Approved `P4-DEC-002`, `P4-DEC-004`, `P4-DEC-005`, Architecture v0.2.2 Sections 6–7, `provenance.ts`, `manager.ts`, `engine.ts`, `ci-build-port.ts`.
- **Expected Outputs:** Complete cross-revision source baseline verifier + attempt-level effective lineage evaluator + contamination finder.
- **Acceptance Criteria:**
  - All 15 Section 6.7 source baseline scenarios pass (`rev-0002` approved while `HEAD = C2` fails closed with `CONTAMINATED_BASELINE`/`UNVERIFIED_BASELINE`; verified clean base & verified remediation commit permit execution; commit/tree drift fails closed with `SOURCE_IDENTITY_MISMATCH`; exact replay returns `idempotentReplay: true`).
  - All 12 Section 7.3 forward-rework remediation scenarios pass (`C1`/`C2` permanently invalidated; `T01` self-remediation runs; `C4` post-remediation passes without raw-ancestry false positive).
- **Failure Conditions:** Inferring clean source from `spec_approvals` alone, omitting `HEAD^{tree}` verification, holding a PG tx open across Git, auto-revalidating `C2`, or blocking `C4` via raw ancestry.
- **Security Boundaries:** Strict separation of spec approval vs. source baseline authorization, human-only baseline verification, F03 active revision enforcement, zero Git history rewriting.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Temp-Git-repo tests covering all 15 baseline scenarios + all 12 remediation lineage scenarios.
- **Human Approval Boundary:** Owner must decide `P4-DEC-005` (Path A1 zero-migration vs. Path A2 `migrations/0009`) before start and review diff before `P4-T06`/`P4-T07`.

#### `P4-T06` — Crash-Safe Dispatcher & `WorkflowRecoveryService` (`P4-F01`, `P4-F03`, `P4-F04`, `P4-V02-F03`, `P4-V02-F05`, `P4-V021-R01`, `P4-V021-R03`)
- **Objective:** Harden `RuleBasedTaskDispatcher` against task stranding and build deterministic 0-LLM `WorkflowRecoveryService` handling unknown Git subprocess outcomes, interrupted concurrency-aware handoffs, failed atomic slot swaps, interrupted baseline verifications, inconsistent lease capacity observations, and commit-SHA reconciliation in strict `T1..T9` order.
- **Required Implementation Changes:**
  - Harden `dispatcher.ts:168-203` catch block: transition stranded `Running`/`Static Check` tasks to `Failed -> Blocked` and mark uncertain/dirty slots `recovery_blocked` (never releasing unsafe slots).
  - Extend `WindowsWorktreeLivenessVerifier` (`process-guard.ts:108-176`) to check active `git.exe` processes targeting `slotPath` / `childPid`.
  - Create `packages/core/src/workflow/recovery.ts` (`WorkflowRecoveryService`): sweeps expired leases, verifies worker/Unity/Git PIDs dead, diagnoses interrupted handoffs (including failed Tx 2 swaps and `recovery_blocked` capacity impacts under limit `1`), diagnoses unpersisted/mismatched baseline verifications via `P4-T05`, reconciles committed trailers (`reconcileCommittedTaskSha` + `completeStaticCheckPass`), and executes idempotent `rollbackFailedTaskUnderFencedLease` + `Blocked` (never auto-retrying unknown crashes).
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T04`, `P4-T05`.
- **Inputs:** Architecture v0.2.2 Sections 6, 8, 10, 18, `dispatcher.ts`, `leases.ts`, `process-guard.ts`, `manager.ts`, `provenance.ts`.
- **Expected Outputs:** Crash-safe dispatcher + complete `WorkflowRecoveryService`.
- **Acceptance Criteria:** Unhandled port exceptions never strand tasks or release dirty slots; crash mid-Git, mid-handoff (after detach before switch), or on failed Tx 2 swap recovers cleanly once PIDs confirmed dead; active Unity/Git PID keeps slot blocked fail-closed; baseline DB persistence failure leaves revision fail-closed until re-verified.
- **Failure Conditions:** Auto-retrying unknown crashes, clearing leases while Unity/Git PID alive, bypassing concurrency limits during recovery, or violating `T1..T9` order.
- **Security Boundaries:** Preserves `recovery_blocked` barrier, fencing tokens, and append-only audit trail.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Crash-simulation `node:test` suite covering mid-LLM, post-commit-pre-DB, mid-Git expiry, lingering Git PID, mid-handoff, failed slot swap, and interrupted baseline persistence.
- **Human Approval Boundary:** Operator inspects full recovery transitions before Stage 3.

---

### Stage 3 — Strict `T6->T7` Cascade Rework, Upstream Context & Baseline-Bound Provenance
**Stage Gate:** `P4-DEC-001`, `P4-DEC-002`, `P4-DEC-003`, `P4-DEC-005`, and `P4-DEC-006` must be explicitly decided by the Human System Owner before starting respective Stage 3 tasks.

#### `P4-T07` — Strict `T6->T7` Fingerprinted Cascade Rework, Invalidation & Stale Recovery (`P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F04`, `P4-V021-R01`, `P4-V021-R02`)
- **Objective:** Implement the **Cascading Invalidation Authorization Contract** and complete multi-task rework invalidation (`DAG_Descendants ∪ Git_Ancestry_Descendants`) strictly obeying the corrected **`T2..T5 -> T6 (locks + review_actions INSERT + task_attempts INSERT + updates) -> T7 (resource_leases FOR SHARE) -> T9`** transaction order (`P4-V021-R02`), preserving cross-revision baseline invalidation markers (`P4-V021-R01`), and honoring approved `P4-DEC-002` & `P4-DEC-003`.
- **Required Implementation Changes:**
  - Implement Stage 1 dry-run impact preview returning sorted `affectedTasks`, `contaminatedArtifactIds`, and SHA-256 `impactFingerprint` (`WF_CASCADE_CONFIRMATION_REQUIRED` when unconfirmed).
  - Execute `WorkflowEngine.rejectTaskForRework()` in strict `T2 -> T3 -> T4 -> T5(U) -> T6(U + review_actions INSERT + task_attempts INSERT + updates) -> T7(resource_leases FOR SHARE) -> T9` order (`P4-V021-R02`): any active lease found at T7 throws `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM` and rolls back ALL uncommitted T6 inserts atomically!
  - Under `P4-DEC-003 Option A`: strictly 1 human `review_actions` on `U` (**zero fabricated `review_actions` on `T02`/`T03`**), deterministic `audit_events (task.invalidated_by_upstream_rework)` recording exact invalidated commit SHAs so any subsequent `rev-0002` MUST pass `P4-T05` Section 6 Source Baseline Verification!
  - Under `P4-DEC-003 Option C`: explicit human `--cascade-rework-tasks` naming each `Human Review` task + `impactFingerprint` creating distinct human-authorized `review_actions (decision = 'rework')` + fresh `rework` attempts (`Human Review -> Ready`).
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T05` (blocked on `P4-DEC-002` and `P4-DEC-003`).
- **Inputs:** Approved `P4-DEC-002` & `P4-DEC-003`, Architecture v0.2.2 Sections 6, 9, 12, `engine.ts`, `tasks.ts`, `provenance.ts`.
- **Expected Outputs:** Strict `T6->T7` fingerprinted cascade rework & cross-revision invalidation lineage.
- **Acceptance Criteria:** Unconfirmed cascade fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) with zero writes; fingerprint drift fails closed (`WF_CASCADE_FINGERPRINT_MISMATCH`); late T7 lease conflict rolls back uncommitted `review_actions`/`task_attempts` INSERTs atomically; zero fabricated `review_actions` under Option A; `Completed` & `Running` fail closed; Option A invalidation events cleanly trigger `rev-0002` baseline verification gate.
- **Failure Conditions:** Placing `task_attempts` INSERT after T7, fabricating human `review_actions`, allowing Option A to bypass `rev-0002` baseline verification, or inventing `Blocked -> Ready`.
- **Security Boundaries:** Preserves immutable `review_actions`, `chk_review_actions_human_actor`, `Completed: []`, and `Blocked: []`.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Unit tests covering all 10 cascade scenarios, all 12 rework concurrency/rollback scenarios, and cross-revision invalidation handoff to `P4-T05`.
- **Human Approval Boundary:** Owner must explicitly decide `P4-DEC-002` and `P4-DEC-003` before start and review diff upon completion.

#### `P4-T08` — Read-Only Upstream Context & Signatures in `StatelessTaskPacket`
- **Objective:** Inject bounded, hash-verified read-only `upstreamContext` (sourced strictly from verified-baseline, non-invalidated active-revision upstream attempts) into `StatelessTaskPacket` without widening writable `task.scope`.
- **Required Implementation Changes:** Build `upstreamContext` via `evaluateEffectiveSourceLineage()`, enforce hard `maxUpstreamContextBytes` cap, verify `assertNoSecretsInPromptPayload`, exclude `.unity`/`.prefab`/`.meta` YAML, and keep `allowedPaths === task.scope`.
- **Dependencies:** `P4-T01`, `P4-T05`.
- **Inputs:** Architecture v0.2.2 Section 14, `packet-builder.ts`, `indexer.ts`, prompt builders.
- **Expected Outputs:** Scoped read-only upstream handoff for multi-task LLM workers.
- **Acceptance Criteria:** Downstream tasks receive valid post-remediation C# signatures while `allowedPaths === task.scope`; invalidated or superseded-revision outputs are never injected.
- **Failure Conditions:** Secret leakage, YAML injection, injecting invalidated outputs, or widening writable paths.
- **Security Boundaries:** Strict read/write scope separation and secret redaction.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Context-packet, prompt-builder, and guardrail write-rejection tests.
- **Human Approval Boundary:** Operator reviews prompt token footprint and isolation guarantees.

#### `P4-T09` — Baseline-Bound `TaskOutputManifest` & Attempt-Level Artifact Release Guards (`P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05`, `P4-V021-R01`)
- **Objective:** Persist `TaskOutputManifest` bound to verified `(baselineCommitSha, baselineTreeSha, attemptId, commitSha)` on `completeStaticCheckPass`, register non-build outputs in `product_artifacts` per `P4-DEC-005`, and enforce baseline-aware + attempt-level artifact validity across `factory release approve` and `factory release sign`.
- **Required Implementation Changes:**
  - Persist `task.output_manifest.recorded` (including `baselineCommitSha`, `baselineTreeSha`, `attemptId`, `beforeTaskRef`, `commitSha`, `upstreamAttemptIds`, `changedPaths`, `importedAssets`, `buildArtifactId`) inside `completeStaticCheckPass()` tx.
  - Register verified `asset_ref`/`unity_scene`/`unity_prefab`/`source_ref` rows populating all non-null `product_artifacts` columns (`migrations/0005:41-75`).
  - Enforce `evaluateArtifactProvenanceValidity()` backed by `verifyActiveRevisionSourceBaseline()` + `evaluateEffectiveSourceLineage()` (`P4-T05`) in Phase A & Phase C locked checks of `factory release approve` and `factory release sign`: reject if active revision baseline is unverified/mismatched/contaminated, if artifact belongs to a superseded revision (`STALE_SUPERSEDED_REVISION`), or if artifact is bound to a rejected/invalidated attempt (`REL_ARTIFACT_CONTAMINATED_BY_REWORK`).
- **Dependencies:** `P4-T01`, `P4-T05`, `P4-T07` (blocked on `P4-DEC-005`).
- **Inputs:** Approved `P4-DEC-005`, Architecture v0.2.2 Sections 6, 7, 14, 15, `engine.ts`, `artifacts-release.ts`, `commands.ts`.
- **Expected Outputs:** Baseline-bound attempt-level manifests + release-gate provenance enforcement.
- **Acceptance Criteria:** Old APK built at `C2` remains permanently blocked even after `C3`/`C4` or switch to `rev-0002`; new APK built on `rev-0002` with unverified baseline fails closed; new APK built from verified remediation baseline + valid attempts passes cleanly; zero mutation of immutable `product_artifacts`.
- **Failure Conditions:** Mutating immutable `product_artifacts`, approving/signing an artifact when active baseline is unverified, or blocking valid post-remediation APKs via raw ancestry.
- **Security Boundaries:** Preserves `trg_product_artifacts_immutable` and `migrations/0006`–`0008` release triggers.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Repository & release-gate `node:test` suites covering unverified baseline, superseded revision, permanent `C2` rejection, and verified post-remediation `C4+`/new-revision APK approval.
- **Human Approval Boundary:** Owner approves `P4-DEC-005` before start and reviews diff on completion.

#### `P4-T10` — Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity
- **Objective:** Wire per-task `asset_ids`, `scene_job_path`, and `build_profile` into `apps/cli/src/composition/runtime.ts` and `ci-build-port.ts`, and thread verified `gitCommitSha` into `iosMetadataPort` (`P4-DEC-006`).
- **Required Implementation Changes:** Forward `asset_ids` as `targetAssetIds`; resolve worktree-confined `scene_job_path`; resolve `build_profile` per `ci_build` task with `P4-T05` baseline + lineage verification; pass verified 40-hex `gitCommitSha` in `iosMetadataPort` (retaining `DEFERRED_PLATFORM_UNAVAILABLE` on Windows).
- **Dependencies:** `P4-T01`, `P4-T05` (blocked on `P4-DEC-001`, `P4-DEC-006`).
- **Inputs:** Architecture v0.2.2 Section 15, `runtime.ts`, `ci-build-port.ts`, `provenance.ts`.
- **Expected Outputs:** Self-contained per-task wiring across all 4 handlers + Android/iOS provenance parity.
- **Acceptance Criteria:** `asset_script`, `code_scene`, `ci_build`, and `iosMetadataPort` honor per-task config and baseline/lineage checks without requiring macOS.
- **Failure Conditions:** Traversal escape in `scene_job_path`, bypassing `REL_DEVELOPMENT_BUILD_FORBIDDEN`, or fabricating iOS build PASS on Windows.
- **Security Boundaries:** Canonical worktree confinement and `P3H-002` provenance guarantees.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `Medium`
- **Verification Approach:** Composition-level `node:test` suites with fake Unity/Git runners.
- **Human Approval Boundary:** Owner approves `P4-DEC-006` before start and reviews diff on completion.

---

### Stage 4 — Preflight, Multi-Task Runner & Multi-Project Visibility
**Stage Gate:**
- **Stage 4a (`P4-T12`)** may start once `P4-T02` and `P4-T07` pass.
- **Stage 4b (`P4-T11` — `FeatureWorkflowRunner`)** SHALL NOT be enabled until ALL Stage 1–3 safety contracts (`P4-T01`–`P4-T10`) AND `P4-T12` pass!
- **`P4-T13`** is independently deployable once `P4-T02`, `P4-T03`, `P4-T07`, and `P4-T09` pass.

#### `P4-T12` — Pre-Claim Provider Availability Preflight & Exact Cascade Review Replay (`P4-V02-F04`, `P4-V02-F05`, `P4-V021-R02`)
- **Objective:** Prevent transient provider outages from burning `Ready` tasks to `Blocked`, and align exact idempotent review/cascade replay with the corrected strict `T6 -> T7` rework transaction order (`P4-V021-R02`).
- **Required Implementation Changes:** Add pre-claim provider preflight returning `provider_unavailable` (leaving task `Ready`, zero lease acquired); enforce exact idempotent replay check inside `T6a` (before any `T6b` write or `T7` check) over `(taskId, attemptId, decision, actor, humanFeedback, impactFingerprint, cascadeScope)` returning `idempotentReplay: true` on exact match and `WF_REVIEW_CONFLICTING_DECISION` on mismatch.
- **Dependencies:** `P4-T02`, `P4-T07`.
- **Inputs:** Architecture v0.2.2 Sections 8.4, 9.1, 12.2, `dispatcher.ts`, `engine.ts`, `commands.ts`.
- **Expected Outputs:** Non-destructive provider preflight + `T6`-ordered exact cascade replay.
- **Acceptance Criteria:** Bridge outage leaves task `Ready` with zero Codex fallback; duplicate identical cascade submission returns `idempotentReplay: true` even without creating duplicate writes; conflicting reuse fails closed.
- **Failure Conditions:** Silent Codex fallback, burning tasks on transient outage, or out-of-order replay checks.
- **Security Boundaries:** Preserves ADR-06 and immutable `review_actions`.
- **Complexity:** `S` | **Priority:** `P1` | **Risk:** `Low`
- **Verification Approach:** Unit tests for bridge-down preflight and `T6`-ordered exact replay vs. conflict.
- **Human Approval Boundary:** Operator reviews diff before `P4-T11` starts.

#### `P4-T11` — Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`) (`P4-F01`, `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05`, `P4-V021-R01`, `P4-V021-R03`)
- **Objective:** Implement a 0-LLM deterministic multi-task runner gated on ALL Stage 1–3 safety contracts (`P4-T01`–`P4-T10`) plus `P4-T12`, enforcing pre-cycle checks for verified active revision source baseline (`P4-V021-R01`), effective source lineage, concurrency-aware handoff eligibility & lease capacity (`P4-V021-R03`), provider preflight (`P4-T12`), and conservative `per_task` Human Review stopping (`P4-DEC-004 Option A`).
- **Required Implementation Changes:** Add `packages/core/src/dispatcher/feature-runner.ts` (`FeatureWorkflowRunner`) emitting `FeatureOrchestrationCycleReport` (`llmTokensUsedForOrchestration: 0`); enforce pre-cycle `verifyActiveRevisionSourceBaseline()` (stop fail-closed with `STOPPED_ON_UNVERIFIED_SOURCE_BASELINE` on any non-verified baseline status!), pre-cycle recovery/contamination/lease-capacity/preflight checks, and conservative `per_task` / `milestone_only` stop rules; wire `factory run feature`.
- **Dependencies:** **`P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T09`, `P4-T10`, `P4-T12`** (transitively requiring ALL Stage 1–3 tasks `P4-T01`–`P4-T10` plus `P4-T12`; blocked on `P4-DEC-004`).
- **Inputs:** Approved `P4-DEC-004`, Architecture v0.2.2 Sections 6, 8.4, 16, 17, `dispatcher.ts`, `commands.ts`.
- **Expected Outputs:** Full-safety-gated bounded multi-task feature runner + `factory run feature` CLI command.
- **Acceptance Criteria:**
  - Refuses execution fail-closed when active revision baseline is `UNVERIFIED_BASELINE`, `CONTAMINATED_BASELINE`, `STALE_BASELINE`, or `SOURCE_IDENTITY_MISMATCH`.
  - Respects `globalMaxConcurrency = 1` vs. `2` handoff limits cleanly (`STOPPED_ON_SLOTS_BUSY` on `SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`).
  - Under `per_task` default, stops on first `Human Review` (`T01`) without running `T02`; under `milestone_only`, advances non-milestone tasks safely; returns `STOPPED_ON_PROVIDER_UNAVAILABLE` without burning tasks on bridge outage; consumes `0` Control Plane LLM tokens.
- **Failure Conditions:** Executing against an unverified new-revision baseline, bypassing concurrency limits, running `T02` on unapproved `T01` under `per_task`, or enabling partial runner without `P4-T09`/`P4-T12`.
- **Security Boundaries:** Preserves ADR-01, ADR-11, and all `P4-F01`–`F05` / `P4-V02-F01`–`F05` / `P4-V021-R01`–`R03` invariants.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `High`
- **Verification Approach:** Mock-port simulation of Interactive Market Stall across `per_task`, `milestone_only`, unverified `rev-0002` baseline, concurrency=1/2 handoff, provider outage, and recovery stops.
- **Human Approval Boundary:** Owner approves `P4-DEC-004` before start and verifies stop behavior before Stage 5.

#### `P4-T13` — Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Baseline View (`P4-F01`, `P4-V02-F05`)
- **Objective:** Wire `evaluateResourceAwareSchedulePlan()` (`cost/resource-scheduler.ts:48`) into multi-project candidate selection and add strictly additive `sourceBaselineStatus`, `dagSummary`, `contaminatedTaskKeys`, and `unresolvedRemediations` to `factory status --json`.
- **Required Implementation Changes:** Enforce `featureBranchKey`, sticky-slot affinity, and concurrency limit awareness in `evaluateResourceAwareSchedulePlan`; add strictly additive status keys backed by `P4-T05`/`P4-T09` while preserving 100% of existing Model A + F03 JSON keys.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T07`, `P4-T09` *(independently deployable; not a prerequisite of `P4-T11`)*.
- **Inputs:** Architecture v0.2.2 Section 14, `resource-scheduler.ts`, `status-presentation.ts`, `commands.ts`.
- **Expected Outputs:** Wired multi-project planner + enriched read-only status view.
- **Acceptance Criteria:** Rejects concurrent same-feature candidates; displays accurate baseline/contamination state; all existing `p3h001-status-contract-compatibility.test.mjs` assertions pass verbatim.
- **Failure Conditions:** Breaking existing JSON keys or introducing DB writes in `factory status`.
- **Security Boundaries:** Strictly read-only (`REPEATABLE READ READ ONLY`), 0 LLM tokens.
- **Complexity:** `S` | **Priority:** `P2` | **Risk:** `Low`
- **Verification Approach:** Planner unit tests + CLI status compatibility tests.
- **Human Approval Boundary:** Standard operator diff review.

---

### Stage 5 — Operator Baseline/Cascade/Recovery/Merge CLI & Permanent 74-Scenario Regression Suite
**Stage Gate:** Stage 5 closes Phase 4 Control Plane implementation readiness; live integrated runtime validation (`P4-M1`) remains separately gated and deferred.

#### `P4-T14` — Operator Source Baseline, Cascade Confirmation, Handoff Recovery & Merge CLI (`P4-F01`, `P4-F03`–`F05`, `P4-V02-F03`–`F05`, `P4-V021-R01`, `P4-V021-R03`)
- **Objective:** Expose guarded, human-only CLI workflows for cross-revision source baseline verification & mismatch diagnosis (`P4-V021-R01`), fingerprinted cascade review confirmation (`P4-V02-F04`), concurrency-restricted handoff diagnostics & interrupted slot-swap recovery (`P4-V021-R03`), fenced lease clearance, offline rollback, and fenced Option A feature merge.
- **Required Implementation Changes:**
  - Add/update CLI commands in `apps/cli/src/`:
    1. `factory spec verify-baseline --project <key> --feature <id> --revision <rev> --hash <specHash> --commit <sha> --tree <treeSha> --method <verified_clean_base|verified_remediation_commit> --decision <verify|reject> --actor <human> --idempotency-key <key> [--remediation-summary "..."]` (human-only, 3-phase: inspects Git commit/tree/diff outside DB tx, records immutable baseline evidence in locked `T2/T3(U)` tx per approved `P4-DEC-005`, supports `--diagnose` dry-run showing invalidated prior paths and exact `HEAD^{commit}`/`HEAD^{tree}` mismatch details; NEVER runs destructive Git commands automatically!).
    2. `factory review --task <id> --decision rework --note "<note>" [--confirm-cascade-fingerprint <sha256>] [--cascade-rework-tasks <k1,k2>]` (Stage 1 impact preview + Stage 2 fingerprinted confirmation; strict `T6 -> T7` ordering).
    3. `factory recover --project <key> --actor <human> [--slot <slot-id>] [--reconcile-committed]` (recovers crashed tasks, uncertain Git cleanups, interrupted handoffs, and failed Tx 2 slot swaps; reports concurrency-restricted handoff refusals clearly; refuses while Unity/Git PID alive).
    4. `factory lease clear --project <key> --lease <id> --token <fencing-token> --actor <human> --reason "<reason>"` (human-only, exact fencing token, liveness/reason required).
    5. `factory worktree rollback --project <key> --slot <slot-id> --task <id> --attempt <id> --before-ref <sha> --actor <human> --confirm-no-user-changes` (explicit operator-authorized offline unleased rollback only; external `.recovery-diffs/`, `Library/` preserved).
    6. `factory feature merge --project <key> --feature <id> --revision <rev> --hash <sha> --actor <human>` (3-phase fenced merge under continuous `feature_branch` lease + locked Model A, baseline, & lineage verification + `git merge --no-ff` + `--abort` on conflict).
  - Update `docs/cli-usage.md`.
- **Dependencies:** `P4-T02`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07` (aligned with `P4-DEC-003`, `P4-DEC-005`).
- **Inputs:** Architecture v0.2.2 Sections 6, 8, 9, 10, 12, 18, `apps/cli/src/*`.
- **Expected Outputs:** Complete guarded human-only operator CLI surface and updated CLI documentation.
- **Acceptance Criteria:** Every command rejects AI actors (`assertHumanReviewActor`) and enforces exact fencing/revision/hash/tree/fingerprint preconditions; zero destructive Git commands execute without explicit operator authorization; zero commands invent `Blocked -> Ready` or synthesize unauthorized `review_actions`.
- **Failure Conditions:** Automatic destructive Git reset/revert, bypassing baseline or Model A checks on merge, allowing unconfirmed cascades, or allowing AI actors to verify source baselines.
- **Security Boundaries:** Human-only authorization, fencing tokens, external recovery-diff confinement, isolated worktree confinement.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** CLI argument & mock-runtime command execution tests covering baseline verification/diagnosis/rejection, cascade mismatch, concurrency-limited handoff refusal, interrupted swap recovery, and merge conflict abort.
- **Human Approval Boundary:** Operator reviews every CLI guard and help/usage text before `P4-T15`.

#### `P4-T15` — Permanent Deterministic Multi-Task Regression Suite (`74` Phase 4 Scenarios)
- **Objective:** Consolidate permanent, zero-external-dependency (`node:test`, zero live PostgreSQL/Unity/LLM, zero hardcoded paths, zero automated gameplay QA per `ADR-04`) regression tests covering **all `74` mandatory Phase 4 scenarios** (`15` `P4-F01`–`F05` + `26` `P4-V02-F01`–`F05` + `11` `P4-V021-R01` + `10` `P4-V021-R02` + `12` `P4-V021-R03`) while preserving all **`36/36` existing Phase 3 regression tests** (`110` total deterministic tests when implemented; Phase 4 tests are **`NOT_VERIFIED — NOT STARTED`** during design).
- **Required Implementation Changes:** Wire permanent deterministic test suites into `scripts/run-tests.mjs` covering every scenario below:
  - **Preserved `P4-F01`–`P4-F05` Scenarios (`1`–`15`, 15 scenarios):**
    1. Same-feature branch checkout collision detected & blocked before worker execution (`P4-F01`).
    2. Sticky feature-to-slot affinity & controlled fenced `git switch --detach HEAD` handoff (`P4-F01`).
    3. Unreviewed commit contamination detection & blocking (`P4-F02`).
    4. Independent DAG task (`T02`, `depends_on: []`) sharing unapproved Git ancestry (`C1`) blocked under `per_task` (`P4-F02`, `P4-DEC-004`).
    5. Rejection of upstream commit `C1` after downstream/independent `T02` committed `C2` (`milestone_only`) invalidating `T02` and its artifacts (`P4-F02`, `P4-F05`).
    6. Fenced rollback vs. competing slot claim — competing scheduler receives `slots_busy` throughout cleanup (`P4-F03`).
    7. Lease expiry before cleanup — fenced check aborts cleanup fail-closed and keeps slot `recovery_blocked` (`P4-F03`).
    8. Process restart during crash recovery / checkout handoff — idempotent convergence via `git worktree list --porcelain` & `WorkflowRecoveryService` (`P4-F01`, `P4-F03`, `P4-D07`).
    9. Transaction lock-order audit across `startClaimedTask`, `recordVerifiedBuildAndArtifact`, `completeStaticCheckPass`, `rejectTaskForRework`, and `40P01`/`55P03` bounded retry (`P4-F04`).
    10. External Git/signing operation after stale eligibility — post-op transactional revalidation rejects & cleans up (`P4-F04`).
    11. Lawful stale-task recovery — zero `Blocked -> Ready` transitions; exact approved `P4-DEC-003` flow verified (`P4-F05`).
    12. Immutable `Completed` task protection — rejecting upstream when descendant is `Completed` fails closed (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`) (`P4-F02`, `P4-F05`).
    13. Multi-task `FeatureWorkflowRunner` default `per_task` Human Review stop behavior + `milestone_only` progression (`P4-F02`, `P4-DEC-004`).
    14. Two-slot cross-feature parallelism (`feat/feature-a` on `slot-1`, `feat/feature-b` on `slot-2`) with isolated `Library/` caches (`P4-F01`).
    15. Preservation of Model A computed completion (`REPEATABLE READ READ ONLY`), F03 fail-closed active revision, and all `36` existing Phase 3 regression tests (`P4-F04`, `ADR P3H-001 v1.1`).
  - **Preserved `P4-V02-F01`–`P4-V02-F05` Scenarios (`16`–`41`, 26 scenarios):**
    16. Rejected `C1` remains in Git ancestry after valid `C3` remediation without blocking post-remediation progress (`P4-V02-F01`).
    17. Old `C2` output & APK built at `C2` remain permanently invalidated after `C3`/`C4` (`P4-V02-F01`, `P4-DEC-005`).
    18. New `C4` output & new post-remediation APK become eligible ONLY after required remediation, re-execution, Static Check, and review checks pass (`P4-V02-F01`).
    19. `T01` rework attempt executes despite its own rejected ancestor `C1` (scoped Self-Remediation Exception) (`P4-V02-F01`).
    20. Unrelated contaminated task remains blocked while `T01` self-remediation is in progress or awaiting Human Review under `per_task` (`P4-V02-F01`).
    21. Repeated rework (`C1` rejected → `C3` rejected → `C5` approved) preserves immutable history and advances remediation boundary to `C5` (`P4-V02-F01`).
    22. `approveSpecRevision` satisfies strict `T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9` lock order and rolls back T4 INSERT atomically when blocked (`P4-V02-F02`).
    23. `approveSpecRevision` vs. `startClaimedTask` concurrency serializes cleanly (`P4-V02-F02`).
    24. Revision approval vs. Human Review / rework concurrency serializes cleanly (`P4-V02-F02`).
    25. Exact idempotent replay, F03 active revision fail-closed, and `migrations/0006`–`0008` trigger re-entrancy remain valid (`P4-V02-F02`).
    26. Lease expires while `git reset --hard` is actively executing — kill requested, PID exit awaited, task `Blocked`, slot stays `recovery_blocked` (`P4-V02-F03`).
    27. Lease expires between `git reset` and `git clean` — `git clean` does not start, slot stays `recovery_blocked` (`P4-V02-F03`).
    28. Git process remains alive after cancellation request — slot remains `recovery_blocked` (`P4-V02-F03`).
    29. Process restart discovers uncertain cleanup and keeps slot blocked until confirmed dead (`P4-V02-F03`).
    30. External `<worktreesRoot>/.recovery-diffs/` survives `git clean` (and in-worktree `recoveryDiffsDir` rejected at construction) (`P4-V02-F03`).
    31. Duplicate recovery after clean rollback is idempotent and preserves unrelated files & `Library/` (`P4-V02-F03`).
    32. Rejecting `T01` without explicit cascade authorization fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) with zero fabricated `T02`/`T03` review actions (`P4-V02-F04`).
    33. Exact authorized cascade succeeds only for approved `impactFingerprint` (zero fabricated `review_actions` under Option A) (`P4-V02-F04`).
    34. `impactFingerprint` mismatch from concurrent drift fails closed (`WF_CASCADE_FINGERPRINT_MISMATCH`) (`P4-V02-F04`).
    35. Duplicate identical cascade request returns `idempotentReplay: true`; changed scope on same key fails closed (`P4-V02-F04`).
    36. `Completed` and `Running`/`Static Check` affected tasks retain fail-closed behavior (`P4-V02-F04`).
    37. Zero `feature_branch` ownership gap during `slot-1 -> slot-2` detached transfer (`L_branch` stays continuously `active`) (`P4-V02-F05`).
    38. Competing scheduler attempting to claim the same feature during handoff receives `slots_busy` (`P4-V02-F05`).
    39. Crash after `slot-1` detach before `slot-2` switch is recoverable via `WorkflowRecoveryService` (`P4-V02-F05`).
    40. `FeatureWorkflowRunner` refuses unsafe partial initialization lacking `P4-T09` or `P4-T12` (`P4-V02-F05`).
    41. Recalculated `P4-T01`..`P4-T15` DAG is strictly acyclic and matches Stage 4 entry gates (`P4-V02-F05`).
  - **New `P4-V021-R01` Source Baseline Regression Scenarios (`42`–`52`, 11 scenarios):**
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
    52. Conflicting baseline verification evidence reusing `idempotencyKey` (or human baseline rejection) fails closed (`WF_BASELINE_CONFLICTING_DECISION` / `UNVERIFIED_BASELINE`) (`P4-V021-R01`).
  - **New `P4-V021-R02` Rework Transaction Lock-Order Scenarios (`53`–`62`, 10 scenarios):**
    53. Instrumented SQL trace proves `rejectTaskForRework` executes ALL Tier 6 locks, `review_actions` INSERT, and `task_attempts` INSERT strictly BEFORE Tier 7 `resource_leases FOR SHARE` (`P4-V021-R02`).
    54. Holding lease discovered at Tier 7 rolls back uncommitted `review_actions` INSERT atomically (0 rows committed) (`P4-V021-R02`).
    55. Holding lease discovered at Tier 7 rolls back uncommitted `task_attempts` INSERT and `tasks`/`task_runs` UPDATEs atomically (caller receives error, never false review success) (`P4-V021-R02`).
    56. Duplicate identical rework review replay returns `idempotentReplay: true` at Tier 6a without extra writes (`P4-V021-R02`).
    57. Conflicting rework review replay on same `idempotency_key` fails closed (`WF_REVIEW_CONFLICTING_DECISION`) (`P4-V021-R02`).
    58. Concurrent rework vs. `DagScheduler.scheduleNextTask()` claim serializes cleanly in ascending `T2..T7` order (`P4-V021-R02`).
    59. Concurrent rework vs. `SpecRevisionGovernanceService.approveSpecRevision()` serializes at Tier 2 with zero inversion (`P4-V021-R02`).
    60. FK / unique constraint conflict (`uq_task_attempts_one_active_per_task` / `source_review_action_id UNIQUE`) maps cleanly fail-closed without partial writes (`P4-V021-R02`).
    61. Cascade `impactFingerprint` mismatch detected at Tier 5 fails closed before any Tier 6 writes occur (`P4-V021-R02`).
    62. Simulated `40P01`/`55P03` lock timeout/deadlock retries at most 2x on DB-only rework transaction and fails closed cleanly (`P4-V021-R02`).
  - **New `P4-V021-R03` Lease Admission & Concurrency-Aware Handoff Scenarios (`63`–`74`, 12 scenarios):**
    63. `globalMaxConcurrency = 1` sticky affinity reuses idle `slot-1` (`1/1` slot, `1/1` branch) (`P4-V021-R03`).
    64. `globalMaxConcurrency = 1` safe detached-slot handoff (Rule 4A) completes via continuous `L_branch` + atomic Tx 2 slot swap (`1/1` peak each) (`P4-V021-R03`).
    65. `globalMaxConcurrency = 1` occupied destination (`feat/A` on `slot-1`, `feat/B` on `slot-2`) deterministically refuses 2-branch displacement (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`) without bypassing admission limits (`P4-V021-R03`).
    66. `globalMaxConcurrency = 1` active worker conflict returns `slots_busy` without interference (`P4-V021-R03`).
    67. `globalMaxConcurrency = 2` two independent features execute concurrently across `slot-1` and `slot-2` (`2/2` each) (`P4-V021-R03`).
    68. `globalMaxConcurrency = 2` controlled 2-branch displacement acquires `L_branchA + L_branchB` in `ORDER BY resource_key` (`2/2`) and releases `L_branchB` cleanly (`P4-V021-R03`).
    69. Branch lease admission denial (`SCH_SLOT_CONFLICT` / capacity full) rolls back Tx 1 cleanly with zero leaked leases (`P4-V021-R03`).
    70. Atomic Tx 2 slot swap failure (destination claimed concurrently) rolls back cleanly, releases `L_slot_old` + `L_branch` after verified detach, and returns `slots_busy` (`P4-V021-R03`).
    71. Mid-handoff lease expiry during detach or swap transitions leases to `recovery_blocked` (never released in `finally`) (`P4-V021-R03`).
    72. Competing scheduler attempting to claim destination slot or `feat/A` during handoff receives `slots_busy` (`P4-V021-R03`).
    73. Crash recovery after detach before destination switch converges cleanly via `WorkflowRecoveryService` (including `recovery_blocked` capacity clearance) (`P4-V021-R03`).
    74. Primary repository checkout of `feat/A` fails closed (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`) at both limits `1` and `2` without mutating primary repo (`P4-V021-R03`).
- **Dependencies:** `P4-T01` through `P4-T14`.
- **Inputs:** All Phase 4 modules.
- **Expected Outputs:** Permanent regression test files wired into `scripts/run-tests.mjs` passing `100%` via `corepack pnpm run typecheck && corepack pnpm run test`.
- **Acceptance Criteria:** 100% pass across all `36` preserved Phase 3 tests + all `74` Phase 4 scenarios (`110` total); zero live DB/Unity/LLM calls; zero automated gameplay QA.
- **Failure Conditions:** Flaky timing tests, skipped scenarios, hardcoded paths, or automated gameplay testing.
- **Security Boundaries:** Continuously verifies every fail-closed security, baseline, provenance, fencing, cascade-auth, and concurrency boundary.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck && corepack pnpm run test`.
- **Human Approval Boundary:** Operator reviews full test output before considering any live `P4-M1` authorization.

---

## 4. Verification Strategy & Deferred Integrated Runtime Milestone (`P4-M1`)

| Verification Tier | Mechanism | Status |
|---|---|---|
| **Static & Type Checks** | `corepack pnpm run typecheck` (`0 LLM`) | `NOT_VERIFIED` *(implementation not started)* |
| **Contract & Schema Validation** | `packages/contracts/test/` (`0 LLM`) | `NOT_VERIFIED` *(v1.1 extensions not started)* |
| **Deterministic Control Plane Regression Suite** | `corepack pnpm run test` (`node:test`, `0` live DB/Unity/LLM, `0` gameplay QA) | `NOT_VERIFIED` *(`36/36` Phase 3 baseline PASS; `0/74` Phase 4 `P4-T15` scenarios implemented/run)* |
| **Unity Batchmode & Android Build Verification** | Real Unity `-batchmode` + `FactoryBuilder.BuildAndroid` | `DEFERRED` *(until Phase 4 implementation complete & separately authorized)* |
| **Final Integrated Multi-Task E2E Milestone (`P4-M1`)** | Live 5-task *Interactive Market Stall* run against real PG + Unity + Codex + Antigravity + Human Review + Option A Merge | `DEFERRED` *(explicitly deferred by Human System Owner until full implementation is complete)* |
| **Manual Human Gameplay QA & Production Signing** | Physical Android device playtest ([ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md)) + verified CI signing (`ADR-04`, `ADR-11`) | `DEFERRED` / `BLOCKED` *(manual human work + pre-production blockers `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`)* |

### Explicitly Deferred Non-Phase-4 Items
`DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `P3H-004` (upstream token telemetry), `V5R-001/002`, `QA-DEV-01`, Model B persisted feature finalization, `P3H-001-F03` non-local rollout, second game engine adapter (`ADR-02`), and web dashboard UI remain explicitly deferred outside Phase 4 implementation scope.
