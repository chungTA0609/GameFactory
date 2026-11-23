# Phase 4 — Multi-Task Production Workflow Implementation Backlog (v0.2)

> **Task ID:** `P4-DESIGN-001-V0.2`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Revision Date (UTC):** `2026-11-23`  
> **Authorization Notice:** **This backlog does NOT authorize Phase 4 implementation, database migrations, live Factory execution, or Git push/deployment.** Every stage and task remains pending explicit Human System Owner approval.  
> **Parent Architecture:** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md](../architecture/PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2_PROPOSED.md)  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](../architecture/PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md) *(preserved unchanged)*  
> **Previous Draft:** [PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md) *(preserved unchanged as historical draft)*  
> **Approved Baseline:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](../architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) & [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md)

---

## 1. Version History & Review Alignment (`P4-F01`–`P4-F05`)

| Version | Status | Summary |
|---|---|---|
| `v0.1` ([PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md)) | `CHANGES_REQUIRED` (historical draft, preserved unchanged) | Initial 15-task (`P4-T01`–`P4-T15`) 5-stage backlog. |
| `v0.2` (this document) | `PROPOSED — Pending Human System Owner Approval` (2026-11-23) | Preserves all 15 task IDs (`P4-T01`–`P4-T15`) while incorporating all five architecture review corrections (`P4-F01`–`P4-F05`), recalculating the dependency DAG so `P4-T11` (`FeatureWorkflowRunner`) cannot be built before `P4-T05` (source lineage) and `P4-T07` (rework/contamination invalidation), aligning `P4-T04`/`P4-T06`/`P4-T14` to fenced rollback and lawful stale-task recovery, and expanding `P4-T15` with all 15 mandatory P4-F01–F05 regression test contracts. |

### Traceability Matrix (`P4-F01`–`P4-F05` → Backlog Tasks)

| Review Finding | Primary Implementing Tasks | Verification Task | Blocking Owner Decisions |
|---|---|---|---|
| **`P4-F01`** (Worktree Affinity & Checkout Ownership) | `P4-T03`, `P4-T06`, `P4-T11`, `P4-T13`, `P4-T14` | `P4-T15` (Tests 1, 2, 14) | None |
| **`P4-F02`** (Unreviewed Commit Contamination) | `P4-T03`, `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11` | `P4-T15` (Tests 3, 4, 5, 13) | `P4-DEC-002`, `P4-DEC-004` |
| **`P4-F03`** (Fenced Rollback Lifecycle) | `P4-T04`, `P4-T06`, `P4-T14` | `P4-T15` (Tests 6, 7, 8) | None |
| **`P4-F04`** (9-Tier Lock Order & External I/O TOCTOU) | `P4-T02`, `P4-T03`, `P4-T06`, `P4-T14` | `P4-T15` (Tests 9, 10, 15) | None |
| **`P4-F05`** (Lawful Stale Task Recovery) | `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14` | `P4-T15` (Tests 11, 12) | `P4-DEC-003` (`REQUIRES_REVISED_OWNER_DECISION`) |

---

## 2. Recalculated Dependency Graph & Stage Gates

In v0.1, `P4-T11` (`FeatureWorkflowRunner`) did not depend on `P4-T07` (rework/contamination invalidation) or `P4-T05` (source lineage), and `P4-T07` did not depend on `P4-T05` (Git ancestry discovery). v0.2 corrects these dependencies so no multi-task runner or manifest layer can be built before required safety mechanisms exist.

```mermaid
flowchart TB
  T01["P4-T01 · S1<br/>TASKS.json v1.1 Contracts"]
  T02["P4-T02 · S1<br/>F05 Snapshots & 9-Tier Lock Order"]
  T03["P4-T03 · S1<br/>Tx DAG, feature_branch Lease & Slot Affinity"]

  T04["P4-T04 · S2<br/>Fenced Rollback & P3I-003"]
  T05["P4-T05 · S2<br/>Dependency & Review-Exposure Ancestry"]
  T06["P4-T06 · S2<br/>Crash-Safe Dispatcher & RecoveryService"]

  T07["P4-T07 · S3<br/>DAG + Git Contamination Rework & Stale Recovery"]
  T08["P4-T08 · S3<br/>Read-Only Upstream Context Packet"]
  T09["P4-T09 · S3<br/>TaskOutputManifest & Stale Artifact Guards"]
  T10["P4-T10 · S3<br/>Per-Task Asset/Scene/Build & iOS Provenance"]

  T11["P4-T11 · S4<br/>FeatureWorkflowRunner (Conservative per_task)"]
  T12["P4-T12 · S4<br/>Provider Preflight & Exact Review Replay"]
  T13["P4-T13 · S4<br/>Resource Planner & Status DAG/Stale View"]

  T14["P4-T14 · S5<br/>Operator Recovery, Rollback & Merge CLI"]
  T15["P4-T15 · S5<br/>Permanent P4-F01..F05 Regression Suite"]
  M1(["P4-M1 · DEFERRED<br/>Integrated Multi-Task E2E Validation"])

  T02 --> T03
  T03 --> T04
  T03 --> T05
  T02 --> T06
  T03 --> T06
  T04 --> T06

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

  T03 --> T11
  T04 --> T11
  T05 --> T11
  T06 --> T11
  T07 --> T11
  T08 --> T11
  T10 --> T11

  T02 --> T12
  T07 --> T12
  T02 --> T13
  T03 --> T13
  T07 --> T13

  T02 --> T14
  T04 --> T14
  T06 --> T14
  T07 --> T14

  T01 & T02 & T03 & T04 & T05 & T06 & T07 & T08 & T09 & T10 & T11 & T12 & T13 & T14 --> T15
  T15 -.-> M1
```

### Summary Table (`P4-T01`–`P4-T15`)

| Task ID | Stage | Title | Priority | Complexity | Risk | Dependencies (v0.2 Corrected) | Findings Addressed | Blocking Decisions |
|---|---|---|---|---|---|---|---|---|
| `P4-T01` | 1 | Additive Multi-Task `TASKS.json` Contract & Validators | P0 | M | Low | None | `P4-D01`, `P4-D08` | `P4-DEC-001` |
| `P4-T02` | 1 | F05 Snapshots, 9-Tier Lock Order Harmonization & External I/O Revalidation | P0 | L | High | None | `P4-F04`, `F05` | None |
| `P4-T03` | 1 | Transactional DAG, `feature_branch` Lease & Git Worktree Slot Affinity | P0 | L | High | `P4-T02` | `P4-F01`, `P4-F02`, `P4-F04` | `P4-DEC-004` |
| `P4-T04` | 2 | Fenced Compile-Retry Worktree Rollback & `P3I-003` Windows Retries | P0 | M | High | `P4-T03` | `P4-F03`, `P3I-003` | None |
| `P4-T05` | 2 | Dependency Ancestry & Unreviewed/Rejected Source Lineage Verification | P0 | M | Medium | `P4-T03` | `P4-F02`, `P4-D03` | `P4-DEC-002`, `P4-DEC-004` |
| `P4-T06` | 2 | Crash-Safe Dispatcher & `WorkflowRecoveryService` | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T04` | `P4-F01`, `P4-F03`, `P4-F04`, `P4-D07` | None |
| `P4-T07` | 3 | Rework Contamination Invalidation & Lawful Stale-Task Recovery | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T05` | `P4-F02`, `P4-F05` | `P4-DEC-002`, `P4-DEC-003` |
| `P4-T08` | 3 | Read-Only Upstream Context & Signatures in `StatelessTaskPacket` | P0 | M | Medium | `P4-T01`, `P4-T05` | `P4-D01`, `P4-D08` | `P4-DEC-001` |
| `P4-T09` | 3 | Persisted `TaskOutputManifest` & Contaminated-Artifact Release Guards | P1 | M | Medium | `P4-T01`, `P4-T05`, `P4-T07` | `P4-F02`, `P4-F05`, `P4-D08` | `P4-DEC-005` |
| `P4-T10` | 3 | Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity | P1 | M | Medium | `P4-T01`, `P4-T05` | `P4-D08`, `P3H-002` | `P4-DEC-001`, `P4-DEC-006` |
| `P4-T11` | 4 | Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`) | P1 | M | High | `P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T10` | `P4-F01`, `P4-F02`, `P4-F05` | `P4-DEC-004` |
| `P4-T12` | 4 | Pre-Claim Provider Availability Preflight & Exact Review Replay | P2 | S | Low | `P4-T02`, `P4-T07` | `P4-D02`, `P4-D04` | None |
| `P4-T13` | 4 | Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Stale View | P2 | S | Low | `P4-T02`, `P4-T03`, `P4-T07` | `P4-F01`, `P4-D06` | None |
| `P4-T14` | 5 | Operator Recovery, Lease Clearance, Rollback, Stale Remediation & Merge CLI | P0 | M | High | `P4-T02`, `P4-T04`, `P4-T06`, `P4-T07` | `P4-F01`, `P4-F03`, `P4-F04`, `P4-F05` | `P4-DEC-003` |
| `P4-T15` | 5 | Permanent Deterministic Multi-Task & P4-F01–F05 Regression Suite | P0 | L | Low | `P4-T01`..`P4-T14` | All (`P4-F01`–`P4-F05`) | None |

> **Scope Discipline:** No hidden tasks were invented; all 15 original IDs (`P4-T01`–`P4-T15`) are preserved, with priorities (`P4-T05` and `P4-T07` promoted to `P0`) and complexity ratings (`P4-T02`, `P4-T03`, `P4-T07`, `P4-T15` updated to `L`) honestly reflecting the verified P4-F01–F05 work.

---

## 3. Detailed Task Contracts (v0.2 Aligned)

### Stage 1 — Foundational Contracts, Concurrency Lock Order & Worktree Affinity
**Stage Gate:** All Stage 1 tasks must pass `typecheck` and deterministic concurrency/affinity unit tests before any Stage 2 rollback or recovery work begins.

#### `P4-T01` — Additive Multi-Task `TASKS.json` Contract & Validators
- **Objective:** Extend `schemas/tasks.schema.json` and `packages/contracts/src/validators/tasks.ts` with strictly optional Phase 4 task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`) and cross-file validation against `ASSET_MANIFEST.json`.
- **Existing Component Reuse:** `schemas/tasks.schema.json`, `packages/contracts/src/validators/{tasks,dag,path-scope,asset-manifest}.ts`, `packages/core/src/repositories/spec-revisions.ts`.
- **Required Modifications:** Implement `P4-DEC-001` versioning; validate `context_from` entries are DAG ancestors; validate `read_only_scope` with `forbidUnityYamlTargets: true`; restrict `asset_ids` to `asset_script`, `scene_job_path` to `code_scene`, and `build_profile` to `ci_build`; cross-check `asset_ids` against `ASSET_MANIFEST.json` during import.
- **Dependencies:** None (blocked on `P4-DEC-001`).
- **Inputs:** Approved `P4-DEC-001`, existing schema and validator modules.
- **Expected Outputs:** Updated schema, TypeScript types, validators, and contract unit tests.
- **Acceptance Criteria:**
  - All existing v1.0 `TASKS.json` fixtures pass unchanged.
  - Invalid `context_from`, traversal/YAML paths in `read_only_scope`, wrong-handler fields, and nonexistent `asset_ids` fail closed with `CTR_*` diagnostics.
- **Failure Conditions:** Breaking v1.0 compatibility or permitting `.unity`/`.prefab`/`.meta` paths in `read_only_scope`.
- **Security Boundaries:** `additionalProperties: false`, path-traversal blocking, ADR-08 compliance.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck` + `node:test` contract tests.
- **Human Approval Boundary:** Owner approves `P4-DEC-001` before start and reviews diff upon completion.

#### `P4-T02` — F05 Snapshots, 9-Tier Lock Order Harmonization & External I/O Revalidation (`P4-F04`)
- **Objective:** Resolve ADR P3H-001 Finding `F05` and Review Finding `P4-F04` by introducing `REPEATABLE READ READ ONLY` snapshot reads for Model A completion evaluation, harmonizing existing reverse lock orders (`startClaimedTask`, `recordVerifiedBuildAndArtifact`, `completeStaticCheckPass`) onto the unified 9-tier canonical lock order, adding bounded `lock_timeout` and `40P01`/`55P03` handling, and enforcing post-operation revalidation at external-I/O boundaries (`mergeFeatureBranchIntoBase`, `handleReleaseSignCommand`).
- **Existing Component Reuse:** `PostgresDatabase` (`database.ts`), `WorkflowEngine` (`engine.ts`), `DagScheduler.startClaimedTask()` (`scheduler.ts:785-806`), `ArtifactsReleaseRepository.recordVerifiedBuildAndArtifact()` (`artifacts-release.ts:512-980`), `FixedWorktreeManager.mergeFeatureBranchIntoBase()` (`manager.ts:1430`), `handleReleaseSignCommand()` (`commands.ts:2317-2800`).
- **Required Modifications:**
  - Add `withReadOnlySnapshotTransaction()` (`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`) and use it by default in `checkFeatureCompletionEligibility()`.
  - Reorder `startClaimedTask()` and `recordVerifiedBuildAndArtifact()` so `T2 features(S) -> T3 spec_revisions(S) -> T4 spec_approvals(S) -> T5 tasks -> T6 task_attempts` are locked **before** `T7 resource_leases(S + clock_timestamp())`.
  - Add `T2..T4` locks before `T5 tasks(U)` in `completeStaticCheckPass()`.
  - Add post-sign transactional revalidation (`T2..T5` active revision + Model A completion + non-contaminated artifact) inside `recordSignedArtifactAndSigningEvent()` with identity-guarded temp file cleanup on rollback.
  - Add 3-phase fenced merge transaction checks for `mergeFeatureBranchIntoBase()` (never holding a PG tx open across `git merge`).
  - Add configurable `SET LOCAL lock_timeout` and bounded retry ONLY for pure DB-only transactions hitting SQLSTATE `40P01`/`55P03` (never retrying external side effects).
- **Dependencies:** None.
- **Inputs:** Architecture v0.2 Section 10, `database.ts`, `engine.ts`, `scheduler.ts`, `artifacts-release.ts`, `manager.ts`, `commands.ts`.
- **Expected Outputs:** Unified 9-tier lock order across all audited paths, snapshot-consistent Model A reads, external-I/O TOCTOU guards, and concurrency tests.
- **Acceptance Criteria:**
  - `checkFeatureCompletionEligibility()` executes strictly `SELECT` inside `REPEATABLE READ READ ONLY` by default; all existing `p3h001-*.test.mjs` tests pass verbatim.
  - Instrumented SQL-trace tests verify exact ascending tier order on `startClaimedTask`, `recordVerifiedBuildAndArtifact`, `completeStaticCheckPass`, `mergeFeatureBranchIntoBase`, and `handleReleaseSignCommand`.
  - Simulated spec supersession mid-signing rolls back DB signing event and unlinks temp signed artifact cleanly.
  - Simulated `40P01`/`55P03` retries at most 2x on DB-only tx and fails closed immediately if external side effects occurred.
- **Failure Conditions:** Retaining reverse `resource_leases`-before-`features`/`tasks` ordering, holding a PG transaction open during `git merge` or `apksigner`, introducing writes into `checkFeatureCompletionEligibility()`, or claiming absolute deadlock impossibility.
- **Security Boundaries:** Preserves F03 fail-closed active revision, Model A read-only completion, `V3R-002` `clock_timestamp()` checks, and `migrations/0006`–`0008` signing integrity triggers.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** SQL lock-order trace tests, simulated concurrent supersession/signing/merge TOCTOU tests, `40P01`/`55P03` retry tests.
- **Human Approval Boundary:** Operator inspects full SQL lock-order diff before `P4-T03`.

#### `P4-T03` — Transactional DAG, `feature_branch` Lease & Git Worktree Slot Affinity (`P4-F01`, `P4-F02`, `P4-F04`)
- **Objective:** Close DAG promotion/claim TOCTOU races, enforce exclusive `feature_branch` leasing per feature, and implement the **Feature Branch Worktree Affinity & Fenced Checkout Handoff Contract** grounded in live `git worktree list --porcelain` so PostgreSQL leases and Git checkout ownership never diverge across 1–2 fixed worktree slots.
- **Existing Component Reuse:** `WorkflowEngine.markTaskReady()`, `DagScheduler.scheduleNextTask()`, `ResourceLeaseManager`, `parseWorktreeListPorcelain()` (`git-runner.ts:252-301`), `FixedWorktreeManager.prepareTaskOnFeatureBranch()`, `migrations/0001:351` (`feature_branch`).
- **Required Modifications:**
  - Verify direct upstream `task_dependencies` (`T5 tasks FOR SHARE`) inside `markTaskReady()` and inside `scheduleNextTask()` claim tx.
  - Enforce the `P4-F02` unreviewed-commit exposure check inside `scheduleNextTask()` (blocking same-branch claims under `per_task` while any committed task is unapproved).
  - Add `WorktreeCheckoutInspector` reading live `git worktree list --porcelain` (`branch -> slotId | primaryRepo`).
  - Implement deterministic slot selection in `DagScheduler`: Rule 1 primary-repo conflict fail-closed (`WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO`), Rule 2 sticky affinity to existing checkout slot (`slot-k` free → pin `slot-k`; `slot-k` active → `slots_busy`; `slot-k` `recovery_blocked` → `blocked_for_recovery`), Rule 3 free detached slot or controlled fenced `git switch --detach HEAD` handoff (clean tree + zero Unity + fenced lease verified first).
  - Acquire and release `slot` + `feature_branch` leases atomically in `scheduleNextTask()` / `releaseClaimedLease()` / heartbeat.
  - Re-verify `git worktree list --porcelain` inside `prepareTaskOnFeatureBranch()` before `git switch`, failing closed with `WT_BRANCH_CHECKED_OUT_ELSEWHERE` if any other worktree owns the branch.
- **Dependencies:** `P4-T02` (blocked on `P4-DEC-004` for `per_task` exposure gate default).
- **Inputs:** Architecture v0.2 Sections 6.2 & 8.1, `scheduler.ts`, `leases.ts`, `manager.ts`, `git-runner.ts`.
- **Expected Outputs:** Atomic dependency-verified claim, coupled `slot`+`feature_branch` leases, live Git worktree affinity & controlled handoff.
- **Acceptance Criteria:**
  - Same-feature sequential tasks stick to `slot-1` after lease release without attempting `slot-2` checkout.
  - Two different features run concurrently across `slot-1` and `slot-2` with zero branch conflicts.
  - Same-feature concurrent claims with 2 slots allow at most 1 winner (loser gets `slots_busy`).
  - Branch checked out in primary repo or another slot fails closed before worker invocation; zero `--ignore-other-worktrees` usage.
  - Restarting scheduler with stale metadata recovers true slot ownership from live `git worktree list --porcelain`.
- **Failure Conditions:** Relying solely on `resource_leases` to infer Git checkout state, detaching a dirty worktree, detaching while Unity is active, or leaking `feature_branch` leases.
- **Security Boundaries:** Preserves `FCR-004`/`FRR-006` global concurrency ceiling and `V3R-002` `clock_timestamp()` lease verification; `recordVerifiedBuildAndArtifact` continues rejecting `feature_branch` as a build-promotion lease.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Multi-worktree temp-Git-repo tests covering all 6 `P4-F01` scenarios plus 2-slot contention and restart recovery tests.
- **Human Approval Boundary:** Owner approves `P4-DEC-004` and reviews affinity/handoff diff before Stage 2.

---

### Stage 2 — Fenced Rollback, Source Lineage & Crash Recovery Primitives
**Stage Gate:** All Stage 2 fenced cleanup, ancestry, and crash-recovery tests must pass before Stage 3 rework/context implementation starts.

#### `P4-T04` — Fenced Compile-Retry Worktree Rollback & `P3I-003` Windows Retries (`P4-F03`)
- **Objective:** Eliminate the `P4-F03` rollback-after-lease-release race and `P4-RISK-01` dirty-worktree compile-retry failure by implementing `FixedWorktreeManager.rollbackFailedTaskUnderFencedLease()` (retaining active fenced `L_slot + L_branch` ownership throughout cleanup before scheduling `compile_retry`), while preserving `rollbackFailedTaskToBeforeRef()`'s zero-lease guard for offline manual use and adding `P3I-003` bounded Windows `EBUSY`/`EPERM` Git retries.
- **Existing Component Reuse:** `FixedWorktreeManager.rollbackFailedTaskToBeforeRef()` (`manager.ts:1317-1421`), `ChildProcessGitRunner` (`git-runner.ts`), `StatelessCodeSceneWorker.failAndResolveInDb()` (`worker.ts:228-291`).
- **Required Modifications:**
  - Implement `FixedWorktreeManager.rollbackFailedTaskUnderFencedLease()` requiring active valid `L_slot + L_branch` (verified via `assertLeaseFencingValid` + lockfile match), zero active Unity processes (`#assertNoActiveUnity`), isolated secondary worktree check, `HEAD === before_task_ref` / attribution check, diff+manifest capture to `.recovery-diffs/`, pre-mutation fencing recheck, `git reset --hard <beforeTaskRef>` + `git clean -fd -e Library/ -e **/Library/`, and post-rollback cleanliness + `HEAD` verification.
  - Update `StatelessCodeSceneWorker.failAndResolveInDb()` to run fenced rollback **before** calling `resolveFailedAttemptWithBudget()` (`Failed -> Ready`) and **before** stopping heartbeat / releasing `L_slot + L_branch`.
  - If rollback fails, lease expires, Unity is alive, or dirty files are unattributable: force `Failed -> Blocked` (`WKR_ROLLBACK_FAILED`) and transition `L_slot` to `recovery_blocked` (never releasing a dirty/active slot back to scheduling!).
  - Add bounded retry (max 3x, 200ms/500ms/1000ms) in `ChildProcessGitRunner` exclusively for transient Windows `EBUSY`/`EPERM`/`index.lock` errors.
- **Dependencies:** `P4-T03`.
- **Inputs:** Architecture v0.2 Section 8.5, `manager.ts`, `worker.ts`, `git-runner.ts`.
- **Expected Outputs:** Race-free fenced compile-retry cleanup + preserved offline rollback + `P3I-003` Windows lock resilience.
- **Acceptance Criteria:**
  - Competing scheduler cannot claim `slot-1` while Attempt #1 rollback is executing (`slots_busy`).
  - Attempt #1 compile failure saves `.recovery-diffs/*.{patch,json}`, resets to `before_task_ref`, preserves `Library/`, transitions `Failed -> Ready` (`compile_retry`), releases leases, and Attempt #2 claims cleanly.
  - Lease expiry, active Unity, or foreign lockfile aborts cleanup fail-closed, blocks task, and leaves slot `recovery_blocked`.
  - Duplicate fenced cleanup on an already-clean slot at `before_task_ref` succeeds idempotently.
  - Existing unleased `rollbackFailedTaskToBeforeRef()` retains `#assertNoHoldingLeases` unchanged.
- **Failure Conditions:** Releasing the lease before rollback completes, weakening offline rollback guards, deleting `Library/`, resetting primary repo, or scheduling `compile_retry` on a dirty worktree.
- **Security Boundaries:** Enforces strict isolated worktree, lockfile/fencing ownership, active-Unity absence, and diff preservation prior to destructive Git cleanup.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Deterministic temp-Git-repo & concurrent-claim mock tests covering all 8 `P4-F03` scenarios + `EBUSY` injection tests.
- **Human Approval Boundary:** Operator inspects fenced cleanup state ordering before `P4-T06`.

#### `P4-T05` — Dependency Ancestry & Unreviewed/Rejected Source Lineage Verification (`P4-F02`)
- **Objective:** Implement deterministic Git commit lineage inspection distinguishing required DAG dependency ancestry, unreviewed source ancestry, and rejected/stale source ancestry before any downstream task or `ci_build` starts, and provide the exact `Git_Ancestry_Descendants` query helper used by `P4-T07`.
- **Existing Component Reuse:** `FixedWorktreeManager.prepareTaskOnFeatureBranch()`, `verifyWorktreeSourceProvenance()` (`provenance.ts`), `createCiBuildDispatchPort()` (`ci-build-port.ts`).
- **Required Modifications:**
  - Add `verifyFeatureSourceLineage()` in `packages/core/src/worktrees/provenance.ts` running `git merge-base --is-ancestor` against `HEAD` to verify: (a) every direct DAG upstream `U.latestCommitSha` is an ancestor of `HEAD` (`WT_STALE_DEPENDENCY_LINEAGE`); (b) under `per_task`, zero unapproved committed task SHAs exist on `HEAD` (`WT_UNREVIEWED_SOURCE_EXPOSURE`); (c) zero unresolved rejected-attempt commits exist on `HEAD` (`WT_CONTAMINATED_SOURCE_LINEAGE`).
  - Add `findGitAncestryDescendants(worktreePath, targetCommitSha, candidateCommits)` for deterministic `P4-F02` contamination discovery.
  - Wire lineage checks into `prepareTaskOnFeatureBranch()` and `createCiBuildDispatchPort()` pre-build checks.
- **Dependencies:** `P4-T03` (aligned with `P4-DEC-002`, `P4-DEC-004`).
- **Inputs:** Architecture v0.2 Sections 5.2, 8.2, 8.3, `provenance.ts`, `manager.ts`, `ci-build-port.ts`.
- **Expected Outputs:** Complete DAG + Git ancestry lineage verifier and contamination finder.
- **Acceptance Criteria:**
  - Linear approved chain `C1 -> C2 -> C3` passes cleanly; diverged branch missing upstream `C1` fails closed.
  - Under `per_task`, independent `T02` attempting to start on `HEAD = C1` (where `T01` is unapproved in `Human Review`) fails closed (`WT_UNREVIEWED_SOURCE_EXPOSURE`).
  - `findGitAncestryDescendants` accurately detects `T02` (`C2` built on `C1`) even when `T01 ∉ depends_on(T02)`, and returns empty for commits on a different feature branch.
- **Failure Conditions:** Conflating DAG independence with Git ancestry safety, or skipping lineage checks on `ci_build`.
- **Security Boundaries:** Strengthens `P3H-002` provenance into full multi-task review-integrity lineage.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Temp-Git-repo lineage tests covering linear chains, diverged branches, independent same-branch tasks, cross-branch isolation, and rejected-commit contamination.
- **Human Approval Boundary:** Operator review of lineage error codes and `per_task`/`milestone_only` rules.

#### `P4-T06` — Crash-Safe Dispatcher & `WorkflowRecoveryService` (`P4-F01`, `P4-F03`, `P4-F04`, `P4-D07`)
- **Objective:** Close unhandled-exception task stranding in `RuleBasedTaskDispatcher` and build the deterministic 0-LLM `WorkflowRecoveryService` implementing unified 9-tier lock ordering, fenced recovery-lease acquisition, idempotent `reconcileCommittedTaskSha`, fenced rollback of abandoned dirty worktrees, and live Git checkout recovery.
- **Existing Component Reuse:** `RuleBasedTaskDispatcher` (`dispatcher.ts:168-203`), `ResourceLeaseManager` (`leases.ts:618-782`), `FixedWorktreeManager.reconcileCommittedTaskSha()` (`manager.ts:1145`), `rollbackFailedTaskUnderFencedLease()` (`P4-T04`), `WorkflowEngine`.
- **Required Modifications:**
  - Harden `dispatcher.ts:168-203` catch block so unhandled port exceptions transition any stranded `Running`/`Static Check` task to `Failed -> Blocked` (preserving diff / marking slot `recovery_blocked` if worktree is dirty or Unity active).
  - Create `packages/core/src/workflow/recovery.ts` (`WorkflowRecoveryService`): sweeps expired leases, verifies PID & Unity liveness (`SlotLivenessVerifier`), acquires a fenced recovery lease, inspects live `git worktree list --porcelain` & `HEAD` trailers, reconciles already-committed attempts (`reconcileCommittedTaskSha` + `completeStaticCheckPass`) in 9-tier lock order, OR executes idempotent `rollbackFailedTaskUnderFencedLease` and marks abandoned runs `Blocked` (never auto-retrying unknown crashes).
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T04`.
- **Inputs:** Architecture v0.2 Sections 10 & 11, `dispatcher.ts`, `leases.ts`, `manager.ts`, `engine.ts`.
- **Expected Outputs:** Crash-safe dispatcher + deterministic `WorkflowRecoveryService`.
- **Acceptance Criteria:**
  - Unhandled port exception never leaves a task stuck in `Running`/`Static Check`.
  - Crash after `git commit` before DB persist reconciles cleanly to `Human Review` with zero duplicate commits.
  - Crash during execution or during rollback/handoff with dead PID/Unity finishes idempotent rollback under fenced recovery lease, blocks crashed task, and clears slot safely.
  - Active Unity process blocks automated recovery fail-closed (`SCH_UNSAFE_RECOVERY`).
- **Failure Conditions:** Auto-retrying an unknown crash, clearing a lease while Unity is alive, violating 9-tier lock order, or inventing a `Blocked -> Ready` transition.
- **Security Boundaries:** Preserves `recovery_blocked` barrier, fencing tokens, and append-only audit trail.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Crash-simulation `node:test` suite covering mid-LLM, post-commit-pre-DB, mid-rollback, mid-handoff, and live-Unity-blocked cases.
- **Human Approval Boundary:** Operator inspects full recovery state transitions before Stage 3.

---

### Stage 3 — Rework Contamination, Upstream Context & Per-Task Pipeline Wiring
**Stage Gate:** `P4-DEC-001`, `P4-DEC-002`, `P4-DEC-003`, `P4-DEC-005`, and `P4-DEC-006` must be resolved by Human System Owner before starting respective Stage 3 tasks.

#### `P4-T07` — Rework Contamination Invalidation & Lawful Stale-Task Recovery (`P4-F02`, `P4-F05`)
- **Objective:** Implement complete multi-task rework invalidation covering **both** `DAG_Descendants(U)` and `Git_Ancestry_Descendants(U)` (including DAG-independent tasks committed on rejected `C_U`), strictly enforcing legal `ALLOWED_TASK_TRANSITIONS` across all 8 task states per approved `P4-DEC-002` and `P4-DEC-003`.
- **Existing Component Reuse:** `WorkflowEngine.rejectTaskForRework()` (`engine.ts:1422-1510`), `TaskPersistenceRepository.recordReworkReviewAndCreateAttempt()` (`tasks.ts:586-745`), `findGitAncestryDescendants()` (`P4-T05`), `SpecRevisionGovernanceService` invalidation pattern (`spec-governance.ts:1330-1386`).
- **Required Modifications:**
  - Compute `Contaminated_Set(U) = DAG_Descendants(U) ∪ Git_Ancestry_Descendants(U)` and lock all affected tasks in `T5 ORDER BY id ASC` + `T7 resource_leases(S)`.
  - Fail closed on `Running`/`Static Check`/holding-lease contaminated tasks (`WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`) and on `Completed` contaminated tasks (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`).
  - Handle `Human Review` / `Failed` contaminated tasks strictly per approved `P4-DEC-003`:
    - If **Option A** approved: transition contaminated `Human Review`/`Failed` tasks to terminal `Blocked` with `task.invalidated_by_upstream_rework` audit events (recovery strictly via new immutable `spec_revision`; zero `Blocked -> Ready` transition).
    - If **Option C** approved: require explicit human `cascadeReworkTaskIds` confirmation and record distinct `review_actions` (`decision = 'rework'`) + fresh `rework` attempts (`Human Review -> Ready`, respecting `source_review_action_id UNIQUE`) gated by `DagScheduler` until `U` completes rework.
  - Record `superseded_commit_sha` and contaminated artifact IDs in `task.invalidated_by_upstream_rework` audit events.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T05` (blocked on `P4-DEC-002` and `P4-DEC-003`).
- **Inputs:** Approved `P4-DEC-002` & `P4-DEC-003`, Architecture v0.2 Section 9.3, `engine.ts`, `tasks.ts`, `provenance.ts`.
- **Expected Outputs:** Transactional DAG + Git-ancestry rework invalidation with 100% lawful state transitions.
- **Acceptance Criteria:**
  - Rejecting `T01` (`C1`) after independent `T02` committed `C2` on top of `C1` detects and invalidates `T02` cleanly.
  - Rejecting `T01` while `T02` or `T03` is `Running`, `Static Check`, or `Completed` fails closed with explicit error codes.
  - Zero unsupported `Blocked -> Ready` transitions and zero mutations of immutable `review_actions` or `Completed` approvals.
- **Failure Conditions:** Missing DAG-independent Git-ancestry contamination, silently mutating `Completed` tasks, or allowing stale downstream tasks to remain completion-eligible.
- **Security Boundaries:** Preserves immutable `review_actions`, human-only actors, and `Completed: []` / `Blocked: []` terminal invariants.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Unit tests covering all 8 task states, multi-hop transitive descendants, independent Git-ancestry contamination, and `Completed`/`Running` fail-closed blocks.
- **Human Approval Boundary:** Owner must explicitly decide `P4-DEC-002` and `P4-DEC-003` before start, and review diff upon completion.

#### `P4-T08` — Read-Only Upstream Context & Signatures in `StatelessTaskPacket`
- **Objective:** Inject bounded, hash-verified read-only `upstreamContext` (upstream commit SHAs, declared/actual outputs, extracted C# interface signatures from `context_from` and `read_only_scope`, capped `TECH_SPEC.md` excerpts) into `StatelessTaskPacket` without widening writable `task.scope`.
- **Existing Component Reuse:** `ScopedContextIndexer`, `StatelessTaskPacketBuilder` (`packet-builder.ts`), `codex/prompt-builder.ts`, `antigravity/prompt-builder.ts`.
- **Required Modifications:** Build `upstreamContext` within hard `maxUpstreamContextBytes` cap, verify `assertNoSecretsInPromptPayload`, exclude `.unity`/`.prefab`/`.meta` YAML, and render a demarcated `READ-ONLY UPSTREAM CONTEXT (DO NOT MODIFY)` block in worker prompts while preserving `allowedPaths === task.scope`.
- **Dependencies:** `P4-T01`, `P4-T05`.
- **Inputs:** `packet-builder.ts`, `indexer.ts`, prompt builders.
- **Expected Outputs:** Scoped read-only upstream handoff for multi-task LLM workers.
- **Acceptance Criteria:**
  - Downstream `T03` receives `T01` public C# signatures and commit SHA while writable `allowedPaths` remains strictly `T03.scope`.
  - Any edit to `read_only_scope` or `context_from` files is rejected by `ScopeDiffGuardrails`.
  - Byte cap, YAML exclusion, and secret scanning fail closed.
- **Failure Conditions:** Full-repo bloat, secret leakage, or widening writable paths.
- **Security Boundaries:** Strict read/write scope separation and secret redaction.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Deterministic context-packet, prompt-builder, and guardrail write-rejection tests.
- **Human Approval Boundary:** Operator reviews prompt token footprint and isolation guarantees.

#### `P4-T09` — Persisted `TaskOutputManifest` & Contaminated-Artifact Release Guards (`P4-F02`, `P4-F05`)
- **Objective:** Atomically persist `TaskOutputManifest` (including `beforeTaskRef`, `commitSha`, `upstreamCommitLineage`, `changedPaths`, `importedAssets`, `buildArtifactId`) in `audit_events` (`task.output_manifest.recorded`) on `completeStaticCheckPass`, register non-build outputs in `product_artifacts` per `P4-DEC-005`, and enforce deterministic stale/contaminated artifact rejection across status and release gates despite `product_artifacts` immutability.
- **Existing Component Reuse:** `WorkflowEngine.completeStaticCheckPass()`, `ArtifactsReleaseRepository`, `migrations/0005`–`0008` (`product_artifacts` enum & release-only triggers), `handleReleaseApproveCommand`, `handleReleaseSignCommand`.
- **Required Modifications:** Persist `task.output_manifest.recorded` inside `completeStaticCheckPass` tx; register verified `asset_ref`/`unity_scene`/`unity_prefab`/`source_ref` rows populating all required non-null columns (`spec_revision`, `snapshot_hash`, `storage_ref`, `file_name`, `sha256`, `created_by`); add deterministic `isArtifactContaminatedOrStale()` query checking `task.invalidated_by_upstream_rework` / `task.invalidated_by_spec_revision` / non-current attempt / superseded revision and block contaminated artifacts in `factory release approve` and `factory release sign` (`REL_ARTIFACT_CONTAMINATED_BY_REWORK`).
- **Dependencies:** `P4-T01`, `P4-T05`, `P4-T07` (blocked on `P4-DEC-005`).
- **Inputs:** Approved `P4-DEC-005`, `engine.ts`, `artifacts-release.ts`, `commands.ts`.
- **Expected Outputs:** Structured per-attempt output manifests + non-current/contaminated artifact protection.
- **Acceptance Criteria:**
  - Every `Static Check -> Human Review` transition atomically persists `task.output_manifest.recorded` with exact lineage.
  - Non-release `product_artifacts` (`asset_ref`, `unity_scene`, `unity_prefab`, `source_ref`) register cleanly and remain rejected by `migrations/0007`–`0008` release/signing triggers.
  - Any APK/Unity artifact built on a contaminated commit `C2` (after `T01` `C1` rejected) is flagged contaminated and blocked from `factory release approve` and `factory release sign`.
- **Failure Conditions:** Mutating immutable `product_artifacts`, weakening release-only artifact type checks, or allowing a contaminated APK to be approved/signed.
- **Security Boundaries:** Preserves `trg_product_artifacts_immutable` and `migrations/0006`–`0008` release integrity triggers.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `Medium`
- **Verification Approach:** Repository & release-gate `node:test` suites verifying manifest persistence, immutability preservation, and contaminated-artifact rejection.
- **Human Approval Boundary:** Owner approves `P4-DEC-005` before start and reviews diff on completion.

#### `P4-T10` — Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity
- **Objective:** Wire per-task `asset_ids`, `scene_job_path`, and `build_profile` into `apps/cli/src/composition/runtime.ts` and `ci-build-port.ts` so heterogeneous multi-task DAGs run without global CLI flags, and thread verified `gitCommitSha` into `iosMetadataPort` (`P4-DEC-006`).
- **Existing Component Reuse:** `assetPipelineDispatchPort` (`runtime.ts:899`), `resolveUnityBuilderStep` (`runtime.ts:1232`), `createCiBuildDispatchPort` (`ci-build-port.ts`), `iosMetadataPort` (`runtime.ts:525`), `verifyWorktreeSourceProvenance()`.
- **Required Modifications:** Forward `asset_ids` as `targetAssetIds`; resolve worktree-confined `scene_job_path` per task; resolve `build_profile` per `ci_build` task (preserving CLI flag overrides and v1.0 defaults); pass verified 40-hex `gitCommitSha` in `iosMetadataPort` (retaining `DEFERRED_PLATFORM_UNAVAILABLE` on Windows without requiring macOS).
- **Dependencies:** `P4-T01`, `P4-T05` (blocked on `P4-DEC-001`, `P4-DEC-006`).
- **Inputs:** `runtime.ts`, `ci-build-port.ts`, `provenance.ts`.
- **Expected Outputs:** Self-contained per-task wiring across all 4 handlers + Android/iOS provenance parity.
- **Acceptance Criteria:**
  - `asset_script` imports strictly `asset_ids` (+ manifest dependencies); `code_scene` loads canonical worktree-confined `scene_job_path`; `ci_build` respects `build_profile` and verifies source lineage; `iosMetadataPort` persists verified `gitCommitSha` (never hardcoded `null`).
- **Failure Conditions:** Allowing `scene_job_path` symlink/traversal escape, bypassing `REL_DEVELOPMENT_BUILD_FORBIDDEN`, or fabricating iOS build PASS on Windows.
- **Security Boundaries:** Preserves canonical worktree confinement and `P3H-002` provenance guarantees.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `Medium`
- **Verification Approach:** Composition-level `node:test` suites with fake Unity/Git runners (no macOS required).
- **Human Approval Boundary:** Owner approves `P4-DEC-006` before start and reviews diff on completion.

---

### Stage 4 — Multi-Task Runner, Preflight & Multi-Project Visibility
**Stage Gate:** All Stage 1–3 safety contracts (`P4-T01`–`P4-T10`) must be verified before enabling `FeatureWorkflowRunner`.

#### `P4-T11` — Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`) (`P4-F01`, `P4-F02`, `P4-F05`)
- **Objective:** Implement a 0-LLM deterministic multi-task runner looping `RuleBasedTaskDispatcher.dispatchNextTask()` up to `--max-steps`, strictly honoring conservative `per_task` Human Review stopping (`P4-DEC-004 Option A`), `milestone_only` progression with contamination guards, sticky worktree affinity, fenced compile-retry continuation, and recovery stop conditions.
- **Existing Component Reuse:** `RuleBasedTaskDispatcher`, `WorkflowRecoveryService` (`P4-T06`), `verifyFeatureSourceLineage()` (`P4-T05`), `WorkflowEngine.checkFeatureCompletionEligibility()`, `apps/cli/src/commands.ts`.
- **Required Modifications:** Add `packages/core/src/dispatcher/feature-runner.ts` (`FeatureWorkflowRunner`) emitting `FeatureOrchestrationCycleReport` (`llmTokensUsedForOrchestration: 0`); enforce pre-cycle recovery/checkout guard; stop immediately on `STOPPED_AWAITING_HUMAN_REVIEW` under `per_task` whenever any committed task is unapproved (`P4-F02`), or on milestone/end-of-feature/contamination/block/recovery/provider outage under `milestone_only`; wire `factory run feature` CLI command.
- **Dependencies:** **`P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T10`** (explicitly gated on source-lineage and rework-invalidation safeguards; blocked on `P4-DEC-004`).
- **Inputs:** Approved `P4-DEC-004`, Architecture v0.2 Sections 7.2 & 15, `dispatcher.ts`, `commands.ts`.
- **Expected Outputs:** Safe bounded multi-task feature runner + `factory run feature` CLI command.
- **Acceptance Criteria:**
  - Under `per_task` default, running Interactive Market Stall (`T01`..`T05`) executes `T01` and **stops immediately** (`STOPPED_AWAITING_HUMAN_REVIEW`) without running DAG-independent `T02` until `T01` is human-approved.
  - Under `milestone_only`, advances non-milestone `T01 -> T02 -> T03 -> T04` on sticky `slot-1`, stops at `T04` (`milestone: true`), and refuses progression if any task is contaminated or `recovery_blocked`.
  - Enforces `--max-steps` and consumes **0 Control Plane LLM tokens**.
- **Failure Conditions:** Running `T02` on top of unapproved `T01` under `per_task`, ignoring `recovery_blocked` slots, bypassing Human Review, or unbounded looping.
- **Security Boundaries:** Preserves ADR-01 (0-LLM Control Plane), ADR-11 (human gates), and P4-F01/F02/F03 invariants.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `High`
- **Verification Approach:** Deterministic mock-port simulation of Interactive Market Stall under both `per_task` and `milestone_only` (normal, compile retry, contamination stop, recovery stop).
- **Human Approval Boundary:** Owner approves `P4-DEC-004` before start and verifies stop behavior before Stage 5.

#### `P4-T12` — Pre-Claim Provider Availability Preflight & Exact Review Replay
- **Objective:** Prevent transient provider outages from burning `Ready` tasks to `Blocked`, and add exact idempotent replay to `WorkflowEngine` Human Review methods.
- **Existing Component Reuse:** P3I-005 preflight (`commands.ts:1785-1813`), `AntigravitySmallLocalExecutor.inspectCapabilities()`, `SpecRevisionGovernanceService` exact-replay pattern, `WorkflowEngine` review methods.
- **Required Modifications:** Add pre-claim provider preflight returning `provider_unavailable` (leaving task `Ready`, zero lease acquired); add exact idempotent replay (`idempotentReplay: true` on identical payload, `WF_REVIEW_CONFLICTING_DECISION` on mismatch) to `approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview`.
- **Dependencies:** `P4-T02`, `P4-T07`.
- **Inputs:** `dispatcher.ts`, `engine.ts`, `commands.ts`.
- **Expected Outputs:** Non-destructive provider preflight + idempotent human review replay.
- **Acceptance Criteria:** Unreachable Antigravity bridge leaves task `Ready` with zero Codex fallback; duplicate identical `--idempotency-key` review returns `idempotentReplay: true`; conflicting reuse fails closed.
- **Failure Conditions:** Silent fallback to Codex or masking conflicting review decisions.
- **Security Boundaries:** Preserves ADR-06 and immutable `review_actions`.
- **Complexity:** `S` | **Priority:** `P2` | **Risk:** `Low`
- **Verification Approach:** Unit tests for bridge-down preflight and review exact-replay vs. conflict.
- **Human Approval Boundary:** Standard operator diff review.

#### `P4-T13` — Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Stale View
- **Objective:** Wire `evaluateResourceAwareSchedulePlan()` (`cost/resource-scheduler.ts:48`) into multi-project candidate selection (adding `featureBranchKey` + slot-affinity awareness + anti-starvation fairness) and add strictly additive `dagSummary` + `contaminatedTaskKeys` to `factory status --json`.
- **Existing Component Reuse:** `evaluateResourceAwareSchedulePlan()`, `MultiProjectCoordinator`, `buildFeatureStatusPayload()` (`status-presentation.ts`), `p3h001-status-contract-compatibility.test.mjs`.
- **Required Modifications:** Enforce `featureBranchKey` and sticky-slot conflict checks in `evaluateResourceAwareSchedulePlan`; add additive `dagSummary` and `contaminatedTaskKeys` to status payload while keeping every existing Model A + F03 JSON key unchanged.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T07`.
- **Inputs:** `resource-scheduler.ts`, `status-presentation.ts`, `commands.ts`.
- **Expected Outputs:** Wired multi-project planner + enriched read-only status view.
- **Acceptance Criteria:** Rejects concurrent same-feature candidates; all existing `p3h001-status-contract-compatibility.test.mjs` assertions pass verbatim.
- **Failure Conditions:** Breaking existing JSON keys or introducing DB writes in `factory status`.
- **Security Boundaries:** Strictly read-only (`REPEATABLE READ READ ONLY`), 0 LLM tokens.
- **Complexity:** `S` | **Priority:** `P2` | **Risk:** `Low`
- **Verification Approach:** Planner unit tests + CLI status compatibility tests.
- **Human Approval Boundary:** Standard operator diff review.

---

### Stage 5 — Operator Recovery/Merge CLI & Permanent P4-F01–F05 Regression Suite
**Stage Gate:** Stage 5 closes Phase 4 Control Plane implementation readiness; live integrated runtime validation (`P4-M1`) remains separately gated and deferred.

#### `P4-T14` — Operator Recovery, Lease Clearance, Rollback, Stale Remediation & Merge CLI (`P4-F01`, `P4-F03`, `P4-F04`, `P4-F05`)
- **Objective:** Expose guarded, human-only, auditable CLI commands for crash recovery, lease clearance, offline rollback, lawful stale-task remediation guidance, and Option A feature merge — strictly without inventing any illegal `Blocked -> Ready` transition.
- **Existing Component Reuse:** `WorkflowRecoveryService` (`P4-T06`), `ResourceLeaseManager.clearBlockedLeaseByOperator()` (`leases.ts:726`), `FixedWorktreeManager.rollbackFailedTaskToBeforeRef()` (`manager.ts:1317`), `mergeFeatureBranchIntoBase()` (`manager.ts:1430`), `apps/cli/src/{index,commands,args}.ts`.
- **Required Modifications:** Wire 4 guarded CLI commands:
  1. `factory recover --project <key> --feature <id> --actor <human> [--reconcile-committed]` (runs fenced recovery lease, reconciles verified HEAD trailers or rolls back abandoned dirty worktree and blocks crashed task; surfaces exact stale/blocked tasks and lawful next step — e.g. new immutable spec revision per `P4-DEC-003`).
  2. `factory lease clear --project <key> --lease <id> --token <fencing-token> --actor <human> --reason "<reason>"` (human-only, exact fencing token, liveness/reason required).
  3. `factory worktree rollback --project <key> --slot <slot-id> --task <id> --attempt <id> --before-ref <sha> --actor <human> --confirm-no-user-changes` (offline unleased rollback only; refuses active Unity or holding leases; preserves `.recovery-diffs/` and `Library/`).
  4. `factory feature merge --project <key> --feature <id> --revision <rev> --hash <sha> --actor <human>` (3-phase fenced merge under `feature_branch` lease + locked Model A `eligibleForCompletion === true` check + `git merge --no-ff` + `--abort` on conflict).
  Update `docs/cli-usage.md`.
- **Dependencies:** `P4-T02`, `P4-T04`, `P4-T06`, `P4-T07` (aligned with `P4-DEC-003`).
- **Inputs:** Architecture v0.2 Sections 8, 9, 10, 11, `apps/cli/src/*`.
- **Expected Outputs:** Complete guarded operator CLI surface and updated CLI documentation.
- **Acceptance Criteria:**
  - Every command rejects AI actors (`assertHumanReviewActor`) and enforces exact fencing/revision/hash preconditions.
  - Zero commands attempt an unsupported `Blocked -> Ready` transition; stale `Blocked` tasks report explicit guidance to create and approve a new immutable `spec_revision` (or execute `--cascade-rework` on `Human Review` tasks if `P4-DEC-003 Option C` is selected).
  - `factory feature merge` acquires `feature_branch` lease, verifies Model A completion in locked tx, never force-merges, and aborts cleanly on conflict.
- **Failure Conditions:** Allowing unguarded resets, bypassing Model A checks on merge, or inventing a `Blocked -> Ready` CLI command.
- **Security Boundaries:** Human-only operator authorization, fencing tokens, isolated worktree confinement.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** CLI argument & mock-runtime command execution tests for success, conflict, AI-actor rejection, active-Unity block, and stale-eligibility rejection.
- **Human Approval Boundary:** Operator reviews every CLI guard and help/usage text before `P4-T15`.

#### `P4-T15` — Permanent Deterministic Multi-Task & `P4-F01`–`P4-F05` Regression Suite
- **Objective:** Consolidate permanent, zero-external-dependency (`node:test`, zero live PostgreSQL/Unity/LLM, zero hardcoded paths, zero automated gameplay QA per `ADR-04`) regression tests covering every Phase 4 contract and all 15 mandatory `P4-F01`–`P4-F05` scenarios.
- **Existing Component Reuse:** `scripts/run-tests.mjs` and existing 7 permanent suites (`36` tests).
- **Mandatory Deterministic Test Contracts (All 15 Required):**
  1. Same-feature branch checkout collision detected & blocked before worker execution (`P4-F01`).
  2. Sticky feature-to-slot affinity & controlled fenced `git switch --detach HEAD` handoff (`P4-F01`).
  3. Unreviewed commit contamination detection & blocking (`P4-F02`).
  4. Independent DAG task (`T02`, `depends_on: []`) sharing unapproved Git ancestry (`C1`) blocked under `per_task` (`P4-F02`, `P4-DEC-004`).
  5. Rejection of upstream commit `C1` after downstream/independent `T02` committed `C2` (`milestone_only`) invalidating `T02` and its artifacts (`P4-F02`, `P4-F05`).
  6. Fenced rollback vs. competing slot claim — competing scheduler receives `slots_busy` throughout cleanup (`P4-F03`).
  7. Lease expiry during cleanup — fenced check aborts cleanup fail-closed and keeps slot `recovery_blocked` (`P4-F03`).
  8. Process restart during crash recovery / checkout handoff — idempotent convergence via `git worktree list --porcelain` & `WorkflowRecoveryService` (`P4-F01`, `P4-F03`, `P4-D07`).
  9. Transaction lock-order audit across `startClaimedTask`, `recordVerifiedBuildAndArtifact`, `approveSpecRevision`, `rejectTaskForRework`, and `40P01`/`55P03` bounded retry (`P4-F04`).
  10. External Git/signing operation after stale eligibility — post-op transactional revalidation rejects & cleans up (`P4-F04`).
  11. Lawful stale-task recovery — zero `Blocked -> Ready` transitions; exact approved `P4-DEC-003` flow verified (`P4-F05`).
  12. Immutable `Completed` task protection — rejecting upstream when descendant is `Completed` fails closed (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`) (`P4-F02`, `P4-F05`).
  13. Multi-task `FeatureWorkflowRunner` default `per_task` Human Review stop behavior + `milestone_only` progression (`P4-F02`, `P4-DEC-004`).
  14. Two-slot cross-feature parallelism (`feat/feature-a` on `slot-1`, `feat/feature-b` on `slot-2`) with isolated `Library/` caches (`P4-F01`).
  15. Preservation of Model A computed completion (`REPEATABLE READ READ ONLY`), F03 fail-closed active revision, and all 36 existing Phase 3 regression tests (`P4-F04`, `ADR P3H-001 v1.1`).
- **Dependencies:** `P4-T01` through `P4-T14`.
- **Inputs:** All Phase 4 modules.
- **Expected Outputs:** Permanent regression test files wired into `scripts/run-tests.mjs` passing `100%` via `corepack pnpm run typecheck && corepack pnpm run test`.
- **Acceptance Criteria:** 100% pass across all 36 Phase 3 tests + all 15+ Phase 4 contract tests; zero live DB/Unity/LLM calls; zero automated gameplay QA.
- **Failure Conditions:** Flaky timing tests, skipped scenarios, hardcoded paths, or automated gameplay testing.
- **Security Boundaries:** Continuously verifies every fail-closed security, provenance, fencing, and human-approval boundary.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck && corepack pnpm run test`.
- **Human Approval Boundary:** Operator reviews full test output before considering any live `P4-M1` authorization.

---

## 4. Verification Strategy & Deferred Integrated Runtime Milestone (`P4-M1`)

| Verification Tier | Mechanism | Status |
|---|---|---|
| **Static & Type Checks** | `corepack pnpm run typecheck` (`0 LLM`) | `NOT_VERIFIED` *(implementation not started)* |
| **Contract & Schema Validation** | `packages/contracts/test/` (`0 LLM`) | `NOT_VERIFIED` *(v1.1 extensions not started)* |
| **Deterministic Control Plane Regression Suite** | `corepack pnpm run test` (`node:test`, `0` live DB/Unity/LLM, `0` gameplay QA) | `NOT_VERIFIED` *(36/36 Phase 3 baseline PASS; Phase 4 `P4-T15` not started)* |
| **Unity Batchmode & Android Build Verification** | Real Unity `-batchmode` + `FactoryBuilder.BuildAndroid` | `DEFERRED` *(until Phase 4 implementation complete & separately authorized)* |
| **Final Integrated Multi-Task E2E Milestone (`P4-M1`)** | Live 5-task *Interactive Market Stall* run against real PG + Unity + Codex + Antigravity + Human Review + Option A Merge | `DEFERRED` *(explicitly deferred by Human System Owner until full implementation is complete)* |
| **Manual Human Gameplay QA & Production Signing** | Physical Android device playtest ([ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md)) + verified CI signing (`ADR-04`, `ADR-11`) | `DEFERRED` / `BLOCKED` *(manual human work + pre-production blockers `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`)* |

### Explicitly Deferred Non-Phase-4 Items
`DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `P3H-004` (upstream token telemetry), `V5R-001/002`, `QA-DEV-01`, Model B persisted feature finalization, `P3H-001-F03` non-local rollout, second game engine adapter (`ADR-02`), and web dashboard UI remain explicitly deferred outside Phase 4 implementation scope.
