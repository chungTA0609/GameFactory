# Phase 4 — Multi-Task Production Workflow Implementation Backlog (v0.2.1)

> **Task ID:** `P4-DESIGN-001-V0.2.1`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Revision Date (UTC):** `2026-11-23`  
> **Authorization Notice:** **This backlog does NOT authorize Phase 4 implementation, database migrations, live Factory execution, or Git push/deployment.** Every stage and task remains pending explicit Human System Owner approval.  
> **Parent Architecture:** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.1_PROPOSED.md](../architecture/PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.2.1_PROPOSED.md)  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](../architecture/PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md) *(preserved unchanged)*  
> **Historical Drafts (Preserved Unchanged):** [PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md) & [PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md](PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md)  
> **Approved Baseline:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](../architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) & [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md)

---

## 1. Version History & Review Alignment (`P4-F01`–`P4-F05` & `P4-V02-F01`–`P4-V02-F05`)

| Version | Status | Summary |
|---|---|---|
| `v0.1` ([Backlog v0.1](PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Initial 15-task (`P4-T01`–`P4-T15`) 5-stage backlog. |
| `v0.2` ([Backlog v0.2](PHASE4_IMPLEMENTATION_BACKLOG_v0.2_PROPOSED.md)) | `CHANGES_REQUIRED` *(preserved unchanged)* | Incorporated `P4-F01`–`P4-F05`, gated `P4-T07` on `P4-T05`, gated `P4-T11` on `P4-T05`/`P4-T07`, and added 15 regression scenarios to `P4-T15`. |
| `v0.2.1` (this document) | `PROPOSED — Pending Human System Owner Approval` (2026-11-23) | Preserves all 15 task IDs (`P4-T01`–`P4-T15`) across Stages 1–5 while integrating all five consistency corrections (`P4-V02-F01`–`P4-V02-F05`): adds `P4-T09` and `P4-T12` as mandatory prerequisites of `P4-T11` (matching Stage 4 safety gates), adds `P4-T09` to `P4-T13`, updates `P4-T02`..`P4-T07`, `P4-T09`, `P4-T11`..`P4-T15`, and expands `P4-T15` with all `26` new deterministic regression scenarios (`41` Phase 4 scenarios total + `36` preserved Phase 3 tests). |

### Traceability Matrix (`P4-F01`–`P4-F05` & `P4-V02-F01`–`P4-V02-F05` → Backlog Tasks)

| Review Finding | Primary Implementing Tasks | Verification (`P4-T15`) | Blocking Owner Decisions |
|---|---|---|---|
| **`P4-F01`** (Worktree Affinity & Porcelain Ownership) | `P4-T03`, `P4-T06`, `P4-T11`, `P4-T13`, `P4-T14` | Scenarios 1, 2, 14 | None |
| **`P4-F02`** (Unreviewed Commit Contamination) | `P4-T03`, `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11` | Scenarios 3, 4, 5, 13 | `P4-DEC-002`, `P4-DEC-004` |
| **`P4-F03`** (Fenced Rollback Lifecycle) | `P4-T04`, `P4-T06`, `P4-T14` | Scenarios 6, 7, 8 | None |
| **`P4-F04`** (9-Tier Lock Order & External I/O TOCTOU) | `P4-T02`, `P4-T03`, `P4-T06`, `P4-T14` | Scenarios 9, 10, 15 | None |
| **`P4-F05`** (Lawful Stale Task Recovery) | `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14` | Scenarios 11, 12 | `P4-DEC-003` |
| **`P4-V02-F01`** (Forward-Rework Effective Source Lineage) | `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11` | Scenarios 16–21 | `P4-DEC-002`, `P4-DEC-005` |
| **`P4-V02-F02`** (`approveSpecRevision` Reorder & Trigger Locks) | `P4-T02`, `P4-T03`, `P4-T06` | Scenarios 22–25 | None |
| **`P4-V02-F03`** (Supervised Git Subprocess & External `.recovery-diffs/`) | `P4-T04`, `P4-T06`, `P4-T14` | Scenarios 26–31 | None |
| **`P4-V02-F04`** (Fingerprinted Human Cascade Authorization) | `P4-T07`, `P4-T09`, `P4-T12`, `P4-T14` | Scenarios 32–36 | `P4-DEC-003` (`REQUIRES_REVISED_OWNER_DECISION`) |
| **`P4-V02-F05`** (Continuous `L_branch` Handoff & Runner DAG) | `P4-T03`, `P4-T06`, `P4-T09`, `P4-T11`, `P4-T12`, `P4-T13`, `P4-T14` | Scenarios 37–41 | `P4-DEC-004` |

---

## 2. Recalculated Dependency Graph & Capability Rationale (`P4-V02-F05`)

### Explicit Capability Evaluation for `P4-T11` (`FeatureWorkflowRunner`)
1. **`P4-T09` (`TaskOutputManifest` & Contaminated-Artifact Guards) — ADDED AS MANDATORY PREREQUISITE OF `P4-T11`:** `FeatureWorkflowRunner` executes multi-task pipelines including `milestone_only` flows and `ci_build` tasks. Without `P4-T09`, attempt-level output manifests are not recorded and contaminated artifacts cannot be deterministically blocked from release/downstream consumption. Adding `P4-T09` also aligns the DAG 100% with the Stage 4 gate (all Stage 1–3 tasks `P4-T01`–`P4-T10` are now direct or transitive prerequisites of `P4-T11`).
2. **`P4-T12` (Pre-Claim Provider Availability Preflight & Exact Review Replay) — ADDED AS MANDATORY PREREQUISITE OF `P4-T11`:** Architecture v0.2.1 Section 7.2 specifies `STOPPED_ON_PROVIDER_UNAVAILABLE` (leaving tasks `Ready` with zero lease burned during transient Antigravity/Codex outages) as an advertised safety guarantee of `FeatureWorkflowRunner`. Without `P4-T12`, an unreachable provider would cause `P4-T11` to claim, fail, and burn `Ready` tasks to `Blocked`. (`P4-T12` is promoted from `P2` to `P1` to match `P4-T11`; depends only on `P4-T02`, `P4-T07`, keeping the graph strictly acyclic.)
3. **`P4-T13` (Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Stale View) — REJECTED AS PREREQUISITE OF `P4-T11` (INDEPENDENTLY DEPLOYABLE):** `FeatureWorkflowRunner` targets a single explicit `--project <key> --feature <id>` via `DagScheduler` (`P4-T03`) and enforces all single-feature safety contracts (`P4-F01`–`P4-F05`, `P4-V02-F01`–`F05`) without needing multi-project queue fairness (`evaluateResourceAwareSchedulePlan`) or additive `factory status --json` summary fields. `P4-T13` gains `P4-T09` as a dependency so `factory status` displays accurate attempt-level contamination status, while remaining independently deployable alongside `P4-T11`.

```mermaid
flowchart TB
  T01["P4-T01 · S1<br/>TASKS.json v1.1 Contracts"]
  T02["P4-T02 · S1<br/>F05 Snapshots & Verified 9-Tier Locks"]
  T03["P4-T03 · S1<br/>Tx DAG, Affinity & Continuous-Owner Handoff"]

  T04["P4-T04 · S2<br/>Supervised Fenced Rollback & External Diffs"]
  T05["P4-T05 · S2<br/>Effective Source Lineage & Remediation Predicates"]
  T06["P4-T06 · S2<br/>Crash-Safe Dispatcher & RecoveryService"]

  T07["P4-T07 · S3<br/>Fingerprinted Cascade Rework & Stale Recovery"]
  T08["P4-T08 · S3<br/>Read-Only Upstream Context Packet"]
  T09["P4-T09 · S3<br/>Attempt-Level Manifests & Artifact Guards"]
  T10["P4-T10 · S3<br/>Per-Task Asset/Scene/Build & iOS Provenance"]

  T12["P4-T12 · S4a<br/>Provider Preflight & Exact Cascade Replay"]
  T11["P4-T11 · S4b<br/>FeatureWorkflowRunner (Full Safety Gated)"]
  T13["P4-T13 · S4<br/>Resource Planner & Status DAG/Stale View"]

  T14["P4-T14 · S5<br/>Operator Recovery, Cascade & Merge CLI"]
  T15["P4-T15 · S5<br/>Permanent 41-Test Phase 4 Regression Suite"]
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
  T06 --> T14
  T07 --> T14

  T01 & T02 & T03 & T04 & T05 & T06 & T07 & T08 & T09 & T10 & T11 & T12 & T13 & T14 --> T15
  T15 -.-> M1
```

### Summary Table (`P4-T01`–`P4-T15`)

| Task ID | Stage | Title | Priority | Complexity | Risk | Dependencies (v0.2.1 Verified DAG) | Findings Addressed | Blocking Decisions |
|---|---|---|---|---|---|---|---|---|
| `P4-T01` | 1 | Additive Multi-Task `TASKS.json` Contract & Validators | P0 | M | Low | None | `P4-D01`, `P4-D08` | `P4-DEC-001` |
| `P4-T02` | 1 | F05 Snapshots, Strictly Verified 9-Tier Lock Order & External I/O Revalidation | P0 | L | High | None | `P4-F04`, `P4-V02-F02`, `F05` | None |
| `P4-T03` | 1 | Transactional DAG, Sticky Affinity & Continuous-Ownership Branch Handoff | P0 | L | High | `P4-T02` | `P4-F01`, `P4-F02`, `P4-F04`, `P4-V02-F05` | `P4-DEC-004` |
| `P4-T04` | 2 | Supervised Fenced Rollback, External `.recovery-diffs/` & `P3I-003` Retries | P0 | L | High | `P4-T03` | `P4-F03`, `P4-V02-F03`, `P3I-003` | None |
| `P4-T05` | 2 | Effective Source Lineage, Remediation Boundaries & Ancestry Discovery | P0 | M | Medium | `P4-T03` | `P4-F02`, `P4-V02-F01`, `P4-D03` | `P4-DEC-002`, `P4-DEC-004` |
| `P4-T06` | 2 | Crash-Safe Dispatcher & `WorkflowRecoveryService` (Git PID & Handoff Recovery) | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T04` | `P4-F01`, `P4-F03`, `P4-F04`, `P4-V02-F03`, `P4-V02-F05` | None |
| `P4-T07` | 3 | Fingerprinted Cascade Authorization, Rework Invalidation & Stale Recovery | P0 | L | High | `P4-T02`, `P4-T03`, `P4-T05` | `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F04` | `P4-DEC-002`, `P4-DEC-003` |
| `P4-T08` | 3 | Read-Only Upstream Context & Signatures in `StatelessTaskPacket` | P0 | M | Medium | `P4-T01`, `P4-T05` | `P4-D01`, `P4-D08` | `P4-DEC-001` |
| `P4-T09` | 3 | Persisted `TaskOutputManifest` & Attempt-Level Artifact Release Guards | P0 | M | Medium | `P4-T01`, `P4-T05`, `P4-T07` | `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05` | `P4-DEC-005` |
| `P4-T10` | 3 | Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity | P1 | M | Medium | `P4-T01`, `P4-T05` | `P4-D08`, `P3H-002` | `P4-DEC-001`, `P4-DEC-006` |
| `P4-T11` | 4 | Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`) | P1 | M | High | `P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T09`, `P4-T10`, `P4-T12` | `P4-F01`, `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05` | `P4-DEC-004` |
| `P4-T12` | 4 | Pre-Claim Provider Availability Preflight & Exact Cascade Review Replay | P1 | S | Low | `P4-T02`, `P4-T07` | `P4-D02`, `P4-D04`, `P4-V02-F04`, `P4-V02-F05` | None |
| `P4-T13` | 4 | Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Stale View | P2 | S | Low | `P4-T02`, `P4-T03`, `P4-T07`, `P4-T09` | `P4-F01`, `P4-D06`, `P4-V02-F05` | None |
| `P4-T14` | 5 | Operator Recovery, Cascade Confirmation, Handoff Recovery & Merge CLI | P0 | M | High | `P4-T02`, `P4-T04`, `P4-T06`, `P4-T07` | `P4-F01`, `P4-F03`, `P4-F04`, `P4-F05`, `P4-V02-F03`, `P4-V02-F04`, `P4-V02-F05` | `P4-DEC-003` |
| `P4-T15` | 5 | Permanent Deterministic Multi-Task & P4-F01..F05 / P4-V02-F01..F05 Regression Suite | P0 | L | Low | `P4-T01`..`P4-T14` | All (`P4-F01`–`F05`, `P4-V02-F01`–`F05`) | None |

> **Scope Discipline:** All 15 original task IDs (`P4-T01`–`P4-T15`) are preserved with zero invented tasks. `P4-T09` promoted to `P0` and `P4-T12` promoted to `P1` to match their mandatory gating role ahead of `P4-T11`; `P4-T04` complexity updated to `L` to reflect supervised Windows Git subprocess lifecycle and external `.recovery-diffs/` verification.

---

## 3. Detailed Task Contracts (v0.2.1 Aligned)

### Stage 1 — Foundational Contracts, Strictly Verified 9-Tier Lock Order & Continuous-Ownership Affinity
**Stage Gate:** All Stage 1 tasks must pass `typecheck` and deterministic lock-order, trigger-reentrancy, and continuous-handoff unit tests before Stage 2 starts.

#### `P4-T01` — Additive Multi-Task `TASKS.json` Contract & Validators
- **Objective:** Extend `schemas/tasks.schema.json` and `packages/contracts/src/validators/tasks.ts` with strictly optional Phase 4 task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`) and cross-file validation against `ASSET_MANIFEST.json`.
- **Required Implementation Changes:** Implement `P4-DEC-001` versioning; validate `context_from` entries are DAG ancestors; validate `read_only_scope` with `forbidUnityYamlTargets: true`; restrict `asset_ids` to `asset_script`, `scene_job_path` to `code_scene`, and `build_profile` to `ci_build`; cross-check `asset_ids` against `ASSET_MANIFEST.json` during import.
- **Dependencies:** None (blocked on `P4-DEC-001`).
- **Inputs:** Approved `P4-DEC-001`, Architecture v0.2.1 Sections 5 & 14, existing schema and validator modules.
- **Expected Outputs:** Updated schema, TypeScript types, validators, and contract unit tests.
- **Acceptance Criteria:**
  - All existing v1.0 `TASKS.json` fixtures pass unchanged.
  - Invalid `context_from`, traversal/YAML paths in `read_only_scope`, wrong-handler fields, and nonexistent `asset_ids` fail closed with `CTR_*` diagnostics.
- **Failure Conditions:** Breaking v1.0 compatibility or permitting `.unity`/`.prefab`/`.meta` paths in `read_only_scope`.
- **Security Boundaries:** `additionalProperties: false`, path-traversal blocking, ADR-08 compliance.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck` + `node:test` contract tests.
- **Human Approval Boundary:** Owner approves `P4-DEC-001` before start and reviews diff upon completion.

#### `P4-T02` — F05 Snapshots, Strictly Verified 9-Tier Lock Order & External I/O Revalidation (`P4-F04`, `P4-V02-F02`)
- **Objective:** Resolve ADR P3H-001 `F05`, `P4-F04`, and `P4-V02-F02` by adding `REPEATABLE READ READ ONLY` Model A snapshots, reordering `SpecRevisionGovernanceService.approveSpecRevision()` onto strict `T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9` ascending order (eliminating both `T7 -> T4` and `T7 -> T6` inversions), harmonizing `startClaimedTask()`, `recordVerifiedBuildAndArtifact()`, and `completeStaticCheckPass()`, pre-locking `T2..T5` ahead of `migrations/0006`–`0008` trigger checks in release/signing transactions, and enforcing 3-phase external-I/O revalidation + bounded `lock_timeout`/`40P01`/`55P03` retries.
- **Required Implementation Changes:**
  - Add `withReadOnlySnapshotTransaction()` (`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`) in `database.ts` and default `checkFeatureCompletionEligibility()` to it.
  - Reorder `approveSpecRevision()` (`spec-governance.ts:1007-1483`): move optional `diskArtifacts` verification pre-tx; lock `T2 features(U) -> T3 spec_revisions(U) -> T4 spec_approvals(S + recordSpecApproval INSERT with manageFeatureState=false) -> T5 prior tasks ORDER BY id(U) -> T6 prior task_runs/task_attempts ORDER BY id(U) -> T7 prior resource_leases ORDER BY id(S)` → throw & atomically roll back T4 INSERT if any in-flight prior tasks or holding leases exist → apply updates on already-held `T2/T5/T6` rows → `T9 audit(I)`.
  - Reorder `startClaimedTask()` (`scheduler.ts:785-806`) and `recordVerifiedBuildAndArtifact()` (`artifacts-release.ts:512-980`) so `T2..T6` are locked before `T7 resource_leases(S + clock_timestamp())`.
  - Add `T2..T4` locks before `T5 tasks(U)` in `completeStaticCheckPass()`.
  - Enforce Phase C locked pre-checks (`T2..T5 FOR SHARE` + `T8 product_artifacts/release_approvals FOR SHARE`) before `INSERT` in `handleReleaseApproveCommand` / `recordSignedArtifactAndSigningEvent()` so `migrations/0006`–`0008` trigger `FOR SHARE` checks are strictly re-entrant; unlink temp signed file via `unlinkRegularFileIfIdentityMatches` on rollback.
  - Add 3-phase fenced merge protocol for `mergeFeatureBranchIntoBase()` and configurable `SET LOCAL lock_timeout` + bounded max-2 retry strictly for pure DB-only transactions on `40P01`/`55P03`.
- **Dependencies:** None.
- **Inputs:** Architecture v0.2.1 Section 10, `database.ts`, `spec-governance.ts`, `spec-revisions.ts`, `engine.ts`, `scheduler.ts`, `artifacts-release.ts`, `manager.ts`, `commands.ts`, `migrations/0001`–`0008`.
- **Expected Outputs:** Strictly ascending 9-tier lock order across all 13 audited paths (zero unresolved internal inversions), snapshot-consistent Model A reads, external-I/O TOCTOU guards, and SQL lock-trace concurrency tests.
- **Acceptance Criteria:**
  - Instrumented SQL lock-trace tests prove strict ascending `T1..T9` order on `approveSpecRevision`, `startClaimedTask`, `recordVerifiedBuildAndArtifact`, `completeStaticCheckPass`, `mergeFeatureBranchIntoBase`, and `handleReleaseSignCommand`.
  - `approveSpecRevision` blocked by an active prior lease rolls back its T4 `spec_approvals` INSERT atomically (zero approved-but-unactivated rows committed); exact idempotent replay and F03 checks remain 100% intact.
  - Concurrent `approveSpecRevision` vs. `startClaimedTask` and vs. Human Review/rework serialize cleanly with zero lock-order inversion.
  - `checkFeatureCompletionEligibility()` runs read-only in `REPEATABLE READ READ ONLY`; all existing `p3h001-*.test.mjs` pass verbatim.
- **Failure Conditions:** Retaining `T7 -> T4` or `T7 -> T6` in `approveSpecRevision`, retaining `T7 -> T2..T6` in `startClaimedTask`/`recordVerifiedBuildAndArtifact`, holding a PG transaction open across Git/signing, or claiming absolute deadlock impossibility.
- **Security Boundaries:** Preserves F03 active revision fail-closed, Model A read-only completion, `V3R-002` `clock_timestamp()`, and `migrations/0006`–`0008` release integrity triggers.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Instrumented SQL lock-order trace tests, concurrent `approveSpecRevision` vs. `startClaimedTask`/review tests, mid-signing supersession tests, `40P01`/`55P03` retry tests.
- **Human Approval Boundary:** Operator inspects full SQL lock-order diff before `P4-T03`.

#### `P4-T03` — Transactional DAG, Sticky Affinity & Continuous-Ownership Branch Handoff (`P4-F01`, `P4-F02`, `P4-F04`, `P4-V02-F05`)
- **Objective:** Close DAG promotion/claim TOCTOU races, enforce exclusive `feature_branch` leasing, implement live `git worktree list --porcelain` sticky slot affinity, and implement the **Atomic-Ownership Feature Branch Handoff Protocol** guaranteeing continuous `feature_branch` ownership across `slot-1 -> slot-2` transfers under both `globalMaxConcurrency = 1` and `2`.
- **Required Implementation Changes:**
  - Lock direct upstream `task_dependencies` (`T5 tasks FOR SHARE`) inside `markTaskReady()` and all revision tasks `ORDER BY id ASC` inside `scheduleNextTask()`.
  - Enforce `P4-F02` unreviewed-commit exposure gate inside `scheduleNextTask()`.
  - Add `WorktreeCheckoutInspector` wrapping live `git worktree list --porcelain` (`parseWorktreeListPorcelain`, `git-runner.ts:252-301`).
  - Implement Rules 1–3 sticky affinity (primary-repo conflict fail-closed, sticky pin to idle owning slot, free detached slot) AND Rule 4 **Continuous-Ownership Handoff**: Tx 1 acquires continuous `L_branch` + `L_slot_old` → verify `#assertNoActiveUnity` & clean status → supervised `git switch --detach HEAD` + porcelain confirm → Tx 2 atomically releases `L_slot_old` AND acquires `L_slot_new` **while `L_branch` remains continuously active** → verify `slot-new` clean/no-Unity → supervised `git switch B` + porcelain/HEAD confirm → Tx 3 audit & pass live `(L_slot_new, L_branch)` directly into `startClaimedTask()`.
  - Enforce pre-switch `porcelain` guard inside `prepareTaskOnFeatureBranch()` (`WT_BRANCH_CHECKED_OUT_ELSEWHERE`, never `--ignore-other-worktrees`).
- **Dependencies:** `P4-T02` (blocked on `P4-DEC-004`).
- **Inputs:** Architecture v0.2.1 Sections 6.2–6.3 & 8.1, `scheduler.ts`, `leases.ts`, `manager.ts`, `git-runner.ts`.
- **Expected Outputs:** Atomic dependency-verified claim, coupled `(L_slot, L_branch)` lifecycle, live Git affinity, and gap-free handoff protocol.
- **Acceptance Criteria:**
  - Same-feature sequential tasks stick to `slot-1` after lease release with zero branch switch.
  - During a `slot-1 -> slot-2` handoff, `L_branch` remains continuously `active` from Tx 1 through task execution; any competing scheduler attempting to claim the same feature mid-handoff receives `slots_busy`.
  - Works cleanly under both `globalMaxConcurrency = 1` and `2` with zero schema changes.
  - Two different features run concurrently across `slot-1` and `slot-2`; dirty/active-Unity/primary-repo conflicts fail closed without mutating files.
- **Failure Conditions:** Releasing `L_branch` before `slot-2` switch completes, holding two `unity_editor` leases simultaneously under `globalMaxConcurrency = 1`, detaching a dirty/Unity-active worktree, or modifying primary repo checkout.
- **Security Boundaries:** Preserves `FCR-004`/`FRR-006` global concurrency ceiling, `V3R-002` `clock_timestamp()`, and primary-repo isolation.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Multi-worktree temp-Git-repo tests covering all sticky affinity, 2-feature parallel, competing-claim mid-handoff, and crash-after-detach scenarios.
- **Human Approval Boundary:** Owner approves `P4-DEC-004` and reviews affinity/handoff diff before Stage 2.

---

### Stage 2 — Supervised Fenced Rollback, Effective Source Lineage & Crash Recovery
**Stage Gate:** All Stage 2 supervised Git cleanup, remediation lineage, and crash/handoff recovery tests must pass before Stage 3 begins.

#### `P4-T04` — Supervised Fenced Rollback, External `.recovery-diffs/` & `P3I-003` Retries (`P4-F03`, `P4-V02-F03`)
- **Objective:** Implement the **Fenced Git Subprocess Lifecycle & Recovery Isolation Contract** (`rollbackFailedTaskUnderFencedLease()` + `SupervisedGitProcessRunner`) handling mid-Git lease expiration, Windows process-tree termination with verified exit, conditional lease disposition (removing unconditional `finally` release), constructor-enforced outside-worktree `.recovery-diffs/` verification, preserved offline rollback guards, and `P3I-003` Windows lock retries.
- **Required Implementation Changes:**
  - Add `SupervisedGitProcessRunner` using `child_process.spawn` with `childPid` tracking, bounded wall-clock timeout, heartbeat `AbortSignal` subscription, Windows `taskkill /PID <pid> /T /F` escalation, and `isLocalPidAlive(pid)` exit verification.
  - Update `FixedWorktreeManager` constructor to canonicalize (`realpathSync.native`) and reject any `recoveryDiffsDir` overlapping `slotPath` or `repoRoot` (`WT_RECOVERY_DIR_INSIDE_WORKTREE`), preserving `<worktreesRoot>/.recovery-diffs` default.
  - Implement `rollbackFailedTaskUnderFencedLease()`: verify fenced `L_slot + L_branch` + lockfile + `HEAD === before_task_ref` + `#assertNoActiveUnity`; write, `fsync`, and SHA-256 verify recovery diff/manifest outside worktree (abort fail-closed before Git if write fails); run supervised `git reset --hard <beforeTaskRef>`, re-verify leases, run supervised `git clean -fd -e Library/ -e **/Library/ -e .recovery-diffs/`; verify clean status, `HEAD`, `Library/`, and recovery diffs; append `worktree.rollback_completed`.
  - Update `StatelessCodeSceneWorker.failAndResolveInDb()` (`worker.ts:209-291`): execute fenced rollback **before** `resolveFailedAttemptWithBudget()` (`Failed -> Ready`); replace unconditional `releaseLeaseSafely()` with **conditional lease disposition** — release leases ONLY on 100% verified clean rollback + confirmed zero live Git/Unity PIDs, otherwise transition `L_slot`/`L_branch` to `recovery_blocked` (recording `childPid` & phase) and force `Failed -> Blocked`.
  - Keep existing unleased `rollbackFailedTaskToBeforeRef()` (`#assertNoHoldingLeases`) unchanged for offline operator rollback; add `P3I-003` bounded Windows `EBUSY`/`EPERM`/`index.lock` retries (max 3x, 200ms/500ms/1000ms).
- **Dependencies:** `P4-T03`.
- **Inputs:** Architecture v0.2.1 Section 8.5, `git-runner.ts`, `manager.ts`, `process-guard.ts`, `worker.ts`.
- **Expected Outputs:** Supervised fenced rollback, external verified recovery evidence, conditional lease disposition, preserved offline rollback, and `P3I-003` retries.
- **Acceptance Criteria:**
  - Competing scheduler receives `slots_busy` throughout rollback; mid-`git reset` or mid-`git clean` lease loss triggers termination, awaits verified exit, forces `Failed -> Blocked`, and leaves slot `recovery_blocked` (never released in `finally`).
  - Unconfirmable Windows Git child exit keeps slot `recovery_blocked` fail-closed.
  - `recoveryDiffsDir` inside `slotPath` or `repoRoot` is rejected at construction; external `.recovery-diffs/*.{patch,json}` survives destructive `git clean` and is verified before `git reset`.
  - Duplicate fenced rollback on an already-clean slot at `before_task_ref` is idempotent and never deletes unrelated files; offline `rollbackFailedTaskToBeforeRef()` retains `#assertNoHoldingLeases`.
- **Failure Conditions:** Releasing leases in an unconditional `finally` on rollback failure/uncertainty, claiming `AbortSignal` alone guarantees OS kill, deleting recovery diffs or `Library/`, or scheduling `compile_retry` on an uncertain/dirty worktree.
- **Security Boundaries:** Enforces isolated secondary worktree, outside-worktree evidence confinement, active-Unity/Git-PID absence, and fencing tokens.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Deterministic fake-subprocess & temp-Git-repo tests covering all 12 Section 8.5.3 failure cases + `EBUSY` injection tests.
- **Human Approval Boundary:** Operator inspects supervised process-termination and conditional lease disposition diff before `P4-T06`.

#### `P4-T05` — Effective Source Lineage, Remediation Boundaries & Ancestry Discovery (`P4-F02`, `P4-V02-F01`)
- **Objective:** Implement the **Rejected Attempt Remediation & Effective Source Lineage Contract** (`isSourceLineageCurrentlyValid`) in `packages/core/src/worktrees/provenance.ts` so raw Git ancestry to a forward-reworked commit `C1` never permanently blocks remediated commits (`C3`, `C4`), while permanently blocking invalidated attempts/artifacts (`C1`, `C2`), gating unrelated tasks, and providing deterministic `findGitAncestryDescendants()`.
- **Required Implementation Changes:**
  - Implement `evaluateEffectiveSourceLineage()` (`isSourceLineageCurrentlyValid` contract, Architecture v0.2.1 Section 8.2.2) incorporating all 6 rules: (1) active spec revision match (F03), (2) permanent invalidation of rejected/invalidated attempt IDs & artifacts (`C1`/`C2` never revalidated), (3) scoped Self-Remediation Exception strictly for `U`'s own rework attempt, (4) remediation boundary verification (`C1 -> C_rem -> targetSha`, latest non-rejected passing attempt, gate-mode satisfaction under `per_task` vs `milestone_only`), (5) required direct DAG ancestry + post-remediation re-execution (`before_task_ref >= C_rem`), and (6) zero unresolved contamination for release gates.
  - Persist `task.rework_remediation.recorded` atomically in `completeStaticCheckPass()` when a rework attempt commits `C3` and passes Static Check.
  - Add `findGitAncestryDescendants(worktreePath, targetCommitSha, candidateCommits)` using `git merge-base --is-ancestor`.
  - Wire lineage verification into `prepareTaskOnFeatureBranch()` and `createCiBuildDispatchPort()` pre-build checks.
- **Dependencies:** `P4-T03` (aligned with `P4-DEC-002`, `P4-DEC-004`).
- **Inputs:** Architecture v0.2.1 Sections 5.2, 8.2, 8.3, `provenance.ts`, `manager.ts`, `engine.ts`, `ci-build-port.ts`.
- **Expected Outputs:** Complete attempt-aware remediation lineage evaluator, `task.rework_remediation.recorded` audit emitter, and `findGitAncestryDescendants()` helper.
- **Acceptance Criteria:**
  - All 12 mandatory Section 8.2.3 scenarios pass deterministically (`C1` unresolved blocks `T02..T05`; `T01` rework runs via Self-Remediation Exception; `C3` awaiting review still blocks under `per_task`; old `C2` stays permanently invalid after `C3`/`C4`; re-executed `C4` passes after `C3` + required gates; multi-rework `C1 -> C3 -> C5` advances remediation boundary to `C5`; new immutable `spec_revision` starts clean).
  - Under `per_task`, independent `T02` attempting to start on unapproved `C1` fails closed (`WT_UNREVIEWED_SOURCE_EXPOSURE`).
- **Failure Conditions:** Blocking `C4` solely because `git merge-base --is-ancestor C1 C4` is true, auto-revalidating `C2` after `C3`, auto-approving `C3` under `per_task`, or unlocking unrelated tasks via the Self-Remediation Exception.
- **Security Boundaries:** Preserves immutable history, F03 active revision checks, and `P3H-002` provenance guarantees.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Temp-Git-repo lineage tests covering all 12 Section 8.2.3 scenarios + cross-branch isolation.
- **Human Approval Boundary:** Operator reviews lineage predicate rules and error codes before `P4-T07`.

#### `P4-T06` — Crash-Safe Dispatcher & `WorkflowRecoveryService` (`P4-F01`, `P4-F03`, `P4-F04`, `P4-V02-F03`, `P4-V02-F05`)
- **Objective:** Close unhandled-exception task stranding in `RuleBasedTaskDispatcher` and build the deterministic 0-LLM `WorkflowRecoveryService` handling unknown Git subprocess outcomes, interrupted feature-branch handoffs, commit-SHA reconciliation, and idempotent fenced rollback in verified 9-tier lock order.
- **Required Implementation Changes:**
  - Harden `dispatcher.ts:168-203` catch block: transition stranded `Running`/`Static Check` tasks to `Failed -> Blocked`, and **never** call best-effort lease release if the worktree is dirty, Unity/Git child is active, or rollback status is uncertain (transition to `recovery_blocked` instead!).
  - Extend `WindowsWorktreeLivenessVerifier` (`process-guard.ts:108-176`) to also probe for active `git.exe` processes targeting `slotPath` or matching recorded `childPid` (fail closed if probe unreliable or process alive).
  - Create `packages/core/src/workflow/recovery.ts` (`WorkflowRecoveryService`): sweeps expired leases; verifies worker PID + Unity PIDs + Git child PIDs dead; acquires fenced recovery lease; inspects live `git worktree list --porcelain` & `HEAD` trailers; handles (a) interrupted handoffs (after detach before switch, mid-detach, mid-switch), (b) post-commit pre-DB crash (`reconcileCommittedTaskSha` + `completeStaticCheckPass` in 9-tier order), and (c) uncertain/abandoned dirty cleanup (idempotent `rollbackFailedTaskUnderFencedLease` + `Blocked`, never auto-retrying unknown crashes).
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T04`.
- **Inputs:** Architecture v0.2.1 Sections 6.3, 8.5.3, 10, 11, `dispatcher.ts`, `leases.ts`, `process-guard.ts`, `manager.ts`, `engine.ts`.
- **Expected Outputs:** Crash-safe dispatcher + complete `WorkflowRecoveryService` covering Git PID and handoff recovery.
- **Acceptance Criteria:**
  - Unhandled port exception never strands a task in `Running`/`Static Check` and never releases a dirty/active slot back to scheduling.
  - Restart discovering uncertain Git cleanup keeps slot `recovery_blocked` while Git/Unity PID is alive, and converges idempotently once confirmed dead without deleting unrelated files.
  - Crash after `slot-1` detach before `slot-2` switch recovers cleanly so subsequent scheduling succeeds.
  - Crash after `git commit` before DB persist reconciles cleanly to `Human Review` with zero duplicate commits.
- **Failure Conditions:** Auto-retrying an unknown crash, clearing a lease while Unity or Git child PID is alive, violating 9-tier lock order, or inventing a `Blocked -> Ready` transition.
- **Security Boundaries:** Preserves `recovery_blocked` barrier, fencing tokens, and append-only audit trail.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Crash-simulation `node:test` suite covering mid-LLM, post-commit-pre-DB, mid-Git expiry, lingering Git PID, mid-handoff, and duplicate-recovery idempotency.
- **Human Approval Boundary:** Operator inspects full recovery state transitions before Stage 3.

---

### Stage 3 — Fingerprinted Cascade Authorization, Upstream Context & Attempt-Level Provenance
**Stage Gate:** `P4-DEC-001`, `P4-DEC-002`, `P4-DEC-003`, `P4-DEC-005`, and `P4-DEC-006` must be explicitly decided by the Human System Owner before starting respective Stage 3 tasks.

#### `P4-T07` — Fingerprinted Cascade Authorization, Rework Invalidation & Stale Recovery (`P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F04`)
- **Objective:** Implement the **Cascading Invalidation Authorization Contract** and complete multi-task rework invalidation (`DAG_Descendants ∪ Git_Ancestry_Descendants`) with strict separation of explicit Human Review decisions (`review_actions`) from deterministic system invalidation (`audit_events`), exact SHA-256 `impactFingerprint` revalidation, and 100% lawful `ALLOWED_TASK_TRANSITIONS` per approved `P4-DEC-002` and `P4-DEC-003`.
- **Required Implementation Changes:**
  - Add Stage 1 dry-run impact preview returning sorted `affectedTasks`, `contaminatedArtifactIds`, and canonical SHA-256 `impactFingerprint`; fail closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) if contaminated non-`Created` tasks/artifacts exist without explicit human confirmation.
  - Inside `WorkflowEngine.rejectTaskForRework()` (`T2 -> T3 -> T4 -> T5[all rev tasks ORDER BY id](U) -> T6[existing runs/attempts](U) -> T7[descendant leases](S)`): recompute `Contaminated_Set(U)` and `impactFingerprint` on locked rows; fail closed (`WF_CASCADE_FINGERPRINT_MISMATCH`) on drift, (`WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`) on `Running`/`Static Check`/holding lease, and (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`) on `Completed`.
  - Strictly per approved `P4-DEC-003`:
    - **If Option A approved:** Persist **EXACTLY ONE** human `review_actions (decision = 'rework')` on `U` (**zero fabricated `review_actions` on `D`**); deterministically transition contaminated `Human Review`/`Failed` tasks to terminal `Blocked` (`tasks`/`task_runs`/`task_attempts`) with `audit_events (event_type = 'task.invalidated_by_upstream_rework', actor = 'control_plane:rework_invalidation', review_action_id = U_review.id, payload: { authorized_by_human, authorized_impact_fingerprint, invalidatedAttemptId, contaminatedCommitSha, contaminatedArtifactIds })`.
    - **If Option C approved:** Require explicit human `--cascade-rework-tasks` list matching the fingerprinted `Human Review` set; atomically persist one explicitly human-authorized `review_actions (decision = 'rework')` + fresh `rework` attempt (`Human Review -> Ready`, respecting `source_review_action_id UNIQUE`) per named task + `task.invalidated_by_upstream_rework` audit events.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T05` (blocked on `P4-DEC-002` and `P4-DEC-003`).
- **Inputs:** Approved `P4-DEC-002` & `P4-DEC-003`, Architecture v0.2.1 Section 9.3–9.5, `engine.ts`, `tasks.ts`, `provenance.ts`.
- **Expected Outputs:** Two-stage fingerprinted cascade authorization + truthful immutable review/invalidation persistence across all 8 task states.
- **Acceptance Criteria:**
  - Rejecting `T01` without cascade confirmation fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) with zero DB writes and zero fabricated `T02`/`T03` review actions.
  - Authorized cascade succeeds only for the exact fingerprinted set; any concurrent state change fails closed (`WF_CASCADE_FINGERPRINT_MISMATCH`).
  - Under Option A, `review_actions` contains strictly 1 row (for `T01`); `T02`/`T03` invalidation is recorded strictly in `audit_events`.
  - `Completed`, `Running`, `Static Check`, and superseded-revision fail-closed guards hold 100%; zero `Blocked -> Ready` transitions exist.
- **Failure Conditions:** Synthesizing unauthorized human `review_actions` on `T02`/`T03`, mutating `Completed` tasks, missing DAG-independent Git-ancestry contamination, or bypassing `impactFingerprint` revalidation.
- **Security Boundaries:** Preserves immutable `review_actions`, `chk_review_actions_human_actor`, `Completed: []`, and `Blocked: []`.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Unit tests covering all 10 Section 9.3.1 cascade authorization scenarios and all 8 task states.
- **Human Approval Boundary:** Owner must explicitly decide `P4-DEC-002` and `P4-DEC-003` before start, and review diff upon completion.

#### `P4-T08` — Read-Only Upstream Context & Signatures in `StatelessTaskPacket`
- **Objective:** Inject bounded, hash-verified read-only `upstreamContext` (sourced strictly from currently valid, non-invalidated upstream attempts: commit SHAs, outputs, extracted C# interface signatures from `context_from` and `read_only_scope`, capped `TECH_SPEC.md` excerpts) into `StatelessTaskPacket` without widening writable `task.scope`.
- **Required Implementation Changes:** Build `upstreamContext` using `evaluateEffectiveSourceLineage()` (excluding invalidated/rejected attempts), enforce hard `maxUpstreamContextBytes` cap, verify `assertNoSecretsInPromptPayload`, exclude `.unity`/`.prefab`/`.meta` YAML, and render a demarcated `READ-ONLY UPSTREAM CONTEXT (DO NOT MODIFY)` block while keeping `allowedPaths === task.scope`.
- **Dependencies:** `P4-T01`, `P4-T05`.
- **Inputs:** Architecture v0.2.1 Section 8.3 & 14, `packet-builder.ts`, `indexer.ts`, prompt builders.
- **Expected Outputs:** Scoped read-only upstream handoff for multi-task LLM workers.
- **Acceptance Criteria:**
  - Downstream `T03` receives `T01`'s valid post-remediation public C# signatures and commit SHA while writable `allowedPaths` remains strictly `T03.scope`.
  - Any edit to `read_only_scope` or `context_from` files is rejected by `ScopeDiffGuardrails`; invalidated upstream attempts are never injected as authoritative context.
- **Failure Conditions:** Full-repo bloat, secret leakage, injecting invalidated outputs, or widening writable paths.
- **Security Boundaries:** Strict read/write scope separation and secret redaction.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Deterministic context-packet, prompt-builder, and guardrail write-rejection tests.
- **Human Approval Boundary:** Operator reviews prompt token footprint and isolation guarantees.

#### `P4-T09` — Persisted `TaskOutputManifest` & Attempt-Level Artifact Release Guards (`P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05`)
- **Objective:** Atomically persist `TaskOutputManifest` (`task.output_manifest.recorded`) on `completeStaticCheckPass`, register non-build outputs in `product_artifacts` per `P4-DEC-005`, and enforce **attempt-level & remediation-aware** artifact validity across release approval and signing gates so old contaminated artifacts (`C2`) stay permanently blocked while freshly built post-remediation artifacts (`C4+`) pass cleanly.
- **Required Implementation Changes:**
  - Persist `task.output_manifest.recorded` (including `attemptId`, `beforeTaskRef`, `commitSha`, `upstreamAttemptIds`, `changedPaths`, `importedAssets`, `buildArtifactId`) inside `completeStaticCheckPass()` tx.
  - Register verified `asset_ref`/`unity_scene`/`unity_prefab`/`source_ref` rows populating all non-null `product_artifacts` columns (`migrations/0005:41-75`).
  - Implement deterministic `evaluateArtifactProvenanceValidity()` backed by `evaluateEffectiveSourceLineage()` (`P4-T05`): permanently reject artifacts bound to rejected/invalidated attempts (`C1`/`C2`) OR built prior to a required remediation boundary (`REL_ARTIFACT_CONTAMINATED_BY_REWORK`), while permitting fresh post-remediation artifacts (`C4+`) when zero unresolved contamination exists.
  - Wire into Phase A and Phase C locked checks of `factory release approve` and `factory release sign`.
- **Dependencies:** `P4-T01`, `P4-T05`, `P4-T07` (blocked on `P4-DEC-005`).
- **Inputs:** Approved `P4-DEC-005`, Architecture v0.2.1 Sections 8.2, 13, 14, `engine.ts`, `artifacts-release.ts`, `commands.ts`.
- **Expected Outputs:** Structured attempt-level manifests + remediation-aware artifact release guards (zero DB migrations).
- **Acceptance Criteria:**
  - Every `Static Check -> Human Review` transition atomically persists `task.output_manifest.recorded`.
  - Old APK built at `C2` remains permanently blocked from `factory release approve` and `factory release sign` even after `C3`/`C4` are committed.
  - New APK built from valid post-remediation `C4+` outputs passes provenance and release checks cleanly without false positives.
  - Non-release `product_artifacts` remain rejected by `migrations/0007`–`0008` release/signing triggers; zero mutation of immutable rows.
- **Failure Conditions:** Mutating immutable `product_artifacts`, blocking valid post-remediation APKs via raw Git ancestry, or approving/signing a contaminated APK.
- **Security Boundaries:** Preserves `trg_product_artifacts_immutable` and `migrations/0006`–`0008` release integrity triggers.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Repository & release-gate `node:test` suites verifying manifest persistence, permanent `C2` rejection, and post-remediation `C4+` eligibility.
- **Human Approval Boundary:** Owner approves `P4-DEC-005` before start and reviews diff on completion.

#### `P4-T10` — Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity
- **Objective:** Wire per-task `asset_ids`, `scene_job_path`, and `build_profile` into `apps/cli/src/composition/runtime.ts` and `ci-build-port.ts` so heterogeneous multi-task DAGs run without global CLI flags, and thread verified `gitCommitSha` into `iosMetadataPort` (`P4-DEC-006`).
- **Required Implementation Changes:** Forward `asset_ids` as `targetAssetIds`; resolve worktree-confined `scene_job_path` per task; resolve `build_profile` per `ci_build` task (preserving CLI flag overrides and v1.0 defaults); pass verified 40-hex `gitCommitSha` in `iosMetadataPort` (retaining `DEFERRED_PLATFORM_UNAVAILABLE` on Windows without requiring macOS).
- **Dependencies:** `P4-T01`, `P4-T05` (blocked on `P4-DEC-001`, `P4-DEC-006`).
- **Inputs:** Architecture v0.2.1 Section 13, `runtime.ts`, `ci-build-port.ts`, `provenance.ts`.
- **Expected Outputs:** Self-contained per-task wiring across all 4 handlers + Android/iOS provenance parity.
- **Acceptance Criteria:**
  - `asset_script` imports strictly `asset_ids` (+ manifest dependencies); `code_scene` loads canonical worktree-confined `scene_job_path`; `ci_build` respects `build_profile` and verifies effective source lineage; `iosMetadataPort` persists verified `gitCommitSha`.
- **Failure Conditions:** Allowing `scene_job_path` symlink/traversal escape, bypassing `REL_DEVELOPMENT_BUILD_FORBIDDEN`, or fabricating iOS build PASS on Windows.
- **Security Boundaries:** Preserves canonical worktree confinement and `P3H-002` provenance guarantees.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `Medium`
- **Verification Approach:** Composition-level `node:test` suites with fake Unity/Git runners (no macOS required).
- **Human Approval Boundary:** Owner approves `P4-DEC-006` before start and reviews diff on completion.

---

### Stage 4 — Preflight, Multi-Task Runner & Multi-Project Visibility
**Stage Gate:**
- **Stage 4a (`P4-T12`)** may start once `P4-T02` and `P4-T07` pass.
- **Stage 4b (`P4-T11` — `FeatureWorkflowRunner`)** SHALL NOT be enabled until ALL Stage 1–3 safety contracts (`P4-T01`–`P4-T10`) AND `P4-T12` (provider preflight & exact cascade replay) pass!
- **`P4-T13`** is independently deployable once `P4-T02`, `P4-T03`, `P4-T07`, and `P4-T09` pass.

#### `P4-T12` — Pre-Claim Provider Availability Preflight & Exact Cascade Review Replay (`P4-V02-F04`, `P4-V02-F05`)
- **Objective:** Prevent transient provider outages from burning `Ready` tasks to `Blocked` ahead of `FeatureWorkflowRunner`, and implement exact idempotent replay (including `impactFingerprint` and cascade-scope binding) across all Human Review methods.
- **Required Implementation Changes:**
  - Add pre-claim provider preflight in `RuleBasedTaskDispatcher` / runner checking Antigravity MCP (`inspectCapabilities()`), Codex credentials/config, and Unity/Android toolchain presence BEFORE lease claim; return `provider_unavailable` leaving task `Ready` with zero lease acquired.
  - Add exact idempotent replay (`idempotentReplay: true` on identical `(taskId, attemptId, decision, actor, humanFeedback, impactFingerprint, cascadeScope)`; `WF_REVIEW_CONFLICTING_DECISION` on any mismatch) to `approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview`.
- **Dependencies:** `P4-T02`, `P4-T07`.
- **Inputs:** Architecture v0.2.1 Sections 7.1 & 9.2–9.3, `dispatcher.ts`, `engine.ts`, `commands.ts`.
- **Expected Outputs:** Non-destructive provider preflight + exact cascade-aware review replay.
- **Acceptance Criteria:**
  - Unreachable Antigravity bridge leaves task `Ready` with zero lease acquired and zero Codex fallback.
  - Duplicate identical cascade-rework submission returns `idempotentReplay: true`; changing cascade scope or fingerprint on the same `idempotency_key` fails closed with `WF_REVIEW_CONFLICTING_DECISION`.
- **Failure Conditions:** Silent fallback to Codex, burning `Ready` tasks on transient bridge outage, or masking conflicting review/cascade decisions.
- **Security Boundaries:** Preserves ADR-06 and immutable `review_actions`.
- **Complexity:** `S` | **Priority:** `P1` | **Risk:** `Low`
- **Verification Approach:** Unit tests for bridge-down preflight and review/cascade exact-replay vs. conflict.
- **Human Approval Boundary:** Operator reviews diff before `P4-T11` starts.

#### `P4-T11` — Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`) (`P4-F01`, `P4-F02`, `P4-F05`, `P4-V02-F01`, `P4-V02-F05`)
- **Objective:** Implement a 0-LLM deterministic multi-task runner looping `RuleBasedTaskDispatcher.dispatchNextTask()` up to `--max-steps`, gated on ALL Stage 1–3 safety contracts (`P4-T01`–`P4-T10`) plus `P4-T12` preflight, honoring conservative `per_task` Human Review stopping (`P4-DEC-004 Option A`), `milestone_only` progression with remediation-aware lineage checks, sticky/continuous-handoff affinity, supervised compile-retry continuation, and recovery stop conditions.
- **Required Implementation Changes:** Add `packages/core/src/dispatcher/feature-runner.ts` (`FeatureWorkflowRunner`) emitting `FeatureOrchestrationCycleReport` (`llmTokensUsedForOrchestration: 0`); enforce pre-cycle recovery/checkout/contamination guard and `P4-T12` provider preflight; stop immediately on `STOPPED_AWAITING_HUMAN_REVIEW` under `per_task` whenever any committed task is unapproved, or on milestone/end-of-feature/unresolved-contamination/block/recovery/provider outage under `milestone_only`; wire `factory run feature` CLI command.
- **Dependencies:** **`P4-T03`, `P4-T04`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T08`, `P4-T09`, `P4-T10`, `P4-T12`** (transitively requiring ALL Stage 1–3 safety tasks `P4-T01`–`P4-T10` plus `P4-T12`; blocked on `P4-DEC-004`).
- **Inputs:** Approved `P4-DEC-004`, Architecture v0.2.1 Sections 7.2 & 15, `dispatcher.ts`, `commands.ts`.
- **Expected Outputs:** Full-safety-gated bounded multi-task feature runner + `factory run feature` CLI command.
- **Acceptance Criteria:**
  - Cannot be wired or enabled without `P4-T09` (manifest/artifact guards) and `P4-T12` (provider preflight).
  - Under `per_task` default, executes `T01` and **stops immediately** (`STOPPED_AWAITING_HUMAN_REVIEW`) without running DAG-independent `T02` until `T01` is human-approved.
  - Under `milestone_only`, advances non-milestone `T01 -> T02 -> T03 -> T04` on sticky `slot-1`, stops at `T04` (`milestone: true`), permits `T01` self-remediation rework (`C3`) and post-remediation `T02` (`C4`) without false positives, and returns `STOPPED_ON_PROVIDER_UNAVAILABLE` cleanly without burning tasks on bridge outage.
  - Enforces `--max-steps` and consumes **0 Control Plane LLM tokens**.
- **Failure Conditions:** Running `T02` on unapproved `T01` under `per_task`, ignoring `recovery_blocked` or unresolved contamination, burning tasks on provider outage, bypassing Human Review, or unbounded looping.
- **Security Boundaries:** Preserves ADR-01 (0-LLM Control Plane), ADR-11 (human gates), and all `P4-F01`–`F05` / `P4-V02-F01`–`F05` invariants.
- **Complexity:** `M` | **Priority:** `P1` | **Risk:** `High`
- **Verification Approach:** Deterministic mock-port simulation of Interactive Market Stall under both `per_task` and `milestone_only` (normal, compile retry, provider outage, rework + post-remediation progression, recovery stop).
- **Human Approval Boundary:** Owner approves `P4-DEC-004` before start and verifies stop behavior before Stage 5.

#### `P4-T13` — Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG/Stale View (`P4-F01`, `P4-V02-F05`)
- **Objective:** Wire `evaluateResourceAwareSchedulePlan()` (`cost/resource-scheduler.ts:48`) into multi-project candidate selection (adding `featureBranchKey`, sticky-slot awareness, and anti-starvation fairness) and add strictly additive `dagSummary`, `contaminatedTaskKeys`, and `unresolvedRemediations` to `factory status --json` backed by `P4-T09`'s attempt-level provenance.
- **Required Implementation Changes:** Enforce `featureBranchKey` and sticky-slot conflict checks in `evaluateResourceAwareSchedulePlan`; add strictly additive `dagSummary`, `contaminatedTaskKeys`, and `unresolvedRemediations` to `buildFeatureStatusPayload()` while keeping every existing Model A + F03 JSON key unchanged.
- **Dependencies:** `P4-T02`, `P4-T03`, `P4-T07`, `P4-T09` *(independently deployable; not a prerequisite of `P4-T11`)*.
- **Inputs:** Architecture v0.2.1 Section 14, `resource-scheduler.ts`, `status-presentation.ts`, `commands.ts`.
- **Expected Outputs:** Wired multi-project planner + enriched read-only status view.
- **Acceptance Criteria:**
  - Rejects concurrent same-feature candidates; accurately reports contaminated vs. remediated tasks/artifacts.
  - All existing `p3h001-status-contract-compatibility.test.mjs` assertions pass verbatim.
- **Failure Conditions:** Breaking existing JSON keys or introducing DB writes in `factory status`.
- **Security Boundaries:** Strictly read-only (`REPEATABLE READ READ ONLY`), 0 LLM tokens.
- **Complexity:** `S` | **Priority:** `P2` | **Risk:** `Low`
- **Verification Approach:** Planner unit tests + CLI status compatibility tests.
- **Human Approval Boundary:** Standard operator diff review.

---

### Stage 5 — Operator Recovery/Cascade/Merge CLI & Permanent 41-Scenario Regression Suite
**Stage Gate:** Stage 5 closes Phase 4 Control Plane implementation readiness; live integrated runtime validation (`P4-M1`) remains separately gated and deferred.

#### `P4-T14` — Operator Recovery, Cascade Confirmation, Handoff Recovery & Merge CLI (`P4-F01`, `P4-F03`–`F05`, `P4-V02-F03`–`F05`)
- **Objective:** Expose guarded, human-only CLI workflows for crashed-slot & interrupted-handoff recovery, fenced lease clearance, offline rollback, fingerprinted cascade review confirmation, and fenced Option A feature merge.
- **Required Implementation Changes:**
  - Add/update CLI commands in `apps/cli/src/`:
    1. `factory recover --project <key> --actor <human> [--slot <slot-id>] [--reconcile-committed]` (invokes `WorkflowRecoveryService` for crashed tasks, uncertain Git cleanups, and interrupted handoffs; refuses while Unity/Git PID alive).
    2. `factory lease clear --project <key> --lease <id> --token <fencing-token> --actor <human> --reason "<reason>"` (human-only, exact fencing token, liveness/reason required).
    3. `factory worktree rollback --project <key> --slot <slot-id> --task <id> --attempt <id> --before-ref <sha> --actor <human> --confirm-no-user-changes` (offline unleased rollback only; refuses active Unity or holding leases; enforces external `.recovery-diffs/` and preserves `Library/`).
    4. `factory review --task <id> --decision rework --note "<note>" [--confirm-cascade-fingerprint <sha256>] [--cascade-rework-tasks <k1,k2>]` (Stage 1 dry-run impact preview + Stage 2 fingerprinted confirmation; zero fabricated `review_actions` under Option A).
    5. `factory feature merge --project <key> --feature <id> --revision <rev> --hash <sha> --actor <human>` (3-phase fenced merge under continuous `feature_branch` lease + locked Model A & non-contaminated lineage check + `git merge --no-ff` + `--abort` on conflict).
  - Update `docs/cli-usage.md`.
- **Dependencies:** `P4-T02`, `P4-T04`, `P4-T06`, `P4-T07` (aligned with `P4-DEC-003`).
- **Inputs:** Architecture v0.2.1 Sections 6.3, 8.5, 9.3, 10, 11, `apps/cli/src/*`.
- **Expected Outputs:** Complete guarded operator CLI surface and updated CLI documentation.
- **Acceptance Criteria:**
  - Every command rejects AI actors (`assertHumanReviewActor`) and enforces exact fencing/revision/hash/fingerprint preconditions.
  - Zero commands attempt an unsupported `Blocked -> Ready` transition or synthesize unauthorized `review_actions`.
  - `factory recover` handles interrupted handoffs and keeps slots blocked if Git/Unity PID liveness cannot be proven; `factory feature merge` never force-merges and aborts cleanly on conflict.
- **Failure Conditions:** Allowing unguarded resets, bypassing Model A or lineage checks on merge, allowing unconfirmed cascades, or inventing a `Blocked -> Ready` CLI command.
- **Security Boundaries:** Human-only operator authorization, fencing tokens, external recovery-diff confinement, isolated worktree confinement.
- **Complexity:** `M` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** CLI argument & mock-runtime command execution tests for success, conflict, AI-actor rejection, fingerprint mismatch, active-Unity/Git-PID block, and stale-eligibility rejection.
- **Human Approval Boundary:** Operator reviews every CLI guard and help/usage text before `P4-T15`.

#### `P4-T15` — Permanent Deterministic Multi-Task & `P4-F01`–`F05` / `P4-V02-F01`–`F05` Regression Suite
- **Objective:** Consolidate permanent, zero-external-dependency (`node:test`, zero live PostgreSQL/Unity/LLM, zero hardcoded paths, zero automated gameplay QA per `ADR-04`) regression tests covering all 15 original `P4-F01`–`P4-F05` contracts AND all 26 new `P4-V02-F01`–`P4-V02-F05` scenarios (`41` mandatory Phase 4 scenarios total) while preserving all `36/36` existing Phase 3 regression tests.
- **Required Implementation Changes:** Wire permanent deterministic suites into `scripts/run-tests.mjs` covering every scenario below:
  - **Original `P4-F01`–`P4-F05` Scenarios (1–15):**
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
    15. Preservation of Model A computed completion (`REPEATABLE READ READ ONLY`), F03 fail-closed active revision, and all 36 existing Phase 3 regression tests (`P4-F04`, `ADR P3H-001 v1.1`).
  - **New `P4-V02-F01` Source Lineage & Remediation Scenarios (16–21):**
    16. Rejected `C1` remains in Git ancestry after valid `C3` remediation without blocking post-remediation progress (`P4-V02-F01`).
    17. Old `C2` output & APK built at `C2` remain permanently invalidated after `C3`/`C4` (`P4-V02-F01`, `P4-DEC-005`).
    18. New `C4` output & new post-remediation APK become eligible ONLY after all required remediation, re-execution, Static Check, and review checks pass (`P4-V02-F01`).
    19. `T01` rework attempt executes despite its own rejected ancestor `C1` (scoped Self-Remediation Exception) (`P4-V02-F01`).
    20. Unrelated contaminated task remains blocked while `T01` self-remediation is in progress or awaiting Human Review under `per_task` (`P4-V02-F01`).
    21. Repeated rework (`C1` rejected → `C3` rejected → `C5` approved) preserves full immutable history and advances remediation boundary to `C5` (`P4-V02-F01`).
  - **New `P4-V02-F02` Canonical Lock-Order Scenarios (22–25):**
    22. `approveSpecRevision` satisfies strict ascending `T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T9` lock order (and rolls back T4 INSERT atomically when blocked by prior tasks/leases) (`P4-V02-F02`).
    23. `approveSpecRevision` vs. `startClaimedTask` concurrency serializes cleanly with zero lock-order inversion (`P4-V02-F02`).
    24. Revision approval vs. Human Review / rework concurrency serializes cleanly (`P4-V02-F02`).
    25. Exact idempotent replay, F03 active revision fail-closed, and `migrations/0006`–`0008` trigger re-entrancy remain 100% valid (`P4-V02-F02`).
  - **New `P4-V02-F03` Supervised Fenced Git Execution Scenarios (26–31):**
    26. Lease expires while `git reset --hard` is actively executing — termination requested, PID exit awaited, task `Blocked`, slot stays `recovery_blocked` (no `finally` release) (`P4-V02-F03`).
    27. Lease expires between `git reset` and `git clean` — `git clean` does not start, slot stays `recovery_blocked` (`P4-V02-F03`).
    28. Git process remains alive after cancellation request — slot remains `recovery_blocked` requiring liveness/operator intervention (`P4-V02-F03`).
    29. Process restart discovers uncertain cleanup and keeps slot blocked until confirmed dead (`P4-V02-F03`).
    30. Recovery diff in external `<worktreesRoot>/.recovery-diffs/` survives destructive `git clean` (and in-worktree `recoveryDiffsDir` is rejected at construction) (`P4-V02-F03`).
    31. Duplicate recovery after clean rollback is idempotent and does not delete unrelated files or `Library/` (`P4-V02-F03`).
  - **New `P4-V02-F04` Human Cascade Authorization Scenarios (32–36):**
    32. Rejecting `T01` without explicit cascade authorization fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) and NEVER fabricates `T02`/`T03` review decisions (`P4-V02-F04`).
    33. Exact authorized cascade succeeds ONLY for the approved `impactFingerprint` set (and records zero fabricated `review_actions` under Option A) (`P4-V02-F04`).
    34. `impactFingerprint` mismatch from concurrent state drift fails closed (`WF_CASCADE_FINGERPRINT_MISMATCH`) (`P4-V02-F04`).
    35. Duplicate identical cascade request is idempotent (`idempotentReplay: true`); changed scope on same `idempotency_key` fails closed (`WF_REVIEW_CONFLICTING_DECISION`) (`P4-V02-F04`).
    36. `Completed` and `Running`/`Static Check` affected tasks retain their required fail-closed behavior (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION` / `WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`) (`P4-V02-F04`).
  - **New `P4-V02-F05` Continuous Handoff & Runner Dependency Scenarios (37–41):**
    37. Zero `feature_branch` ownership gap during `slot-1 -> slot-2` transfer (`L_branch` stays continuously `active` across detach and Tx 2 slot swap) (`P4-V02-F05`).
    38. Competing scheduler attempting to claim the same feature during handoff receives `slots_busy` (`P4-V02-F05`).
    39. Crash after `slot-1` detach before `slot-2` switch is recoverable via `WorkflowRecoveryService` (`P4-V02-F05`).
    40. `FeatureWorkflowRunner` composition refuses unsafe partial initialization lacking `P4-T09` provenance guards or `P4-T12` provider preflight (`P4-V02-F05`).
    41. Recalculated `P4-T01`..`P4-T15` implementation dependency DAG is strictly acyclic and agrees with Stage 4 entry gates (`P4-V02-F05`).
- **Dependencies:** `P4-T01` through `P4-T14`.
- **Inputs:** All Phase 4 modules.
- **Expected Outputs:** Permanent regression test files wired into `scripts/run-tests.mjs` passing `100%` via `corepack pnpm run typecheck && corepack pnpm run test`.
- **Acceptance Criteria:** 100% pass across all 36 Phase 3 tests + all 41 Phase 4 contract tests; zero live DB/Unity/LLM calls; zero automated gameplay QA.
- **Failure Conditions:** Flaky timing tests, skipped scenarios, hardcoded paths, or automated gameplay testing.
- **Security Boundaries:** Continuously verifies every fail-closed security, provenance, fencing, cascade-auth, and human-approval boundary.
- **Complexity:** `L` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck && corepack pnpm run test`.
- **Human Approval Boundary:** Operator reviews full test output before considering any live `P4-M1` authorization.

---

## 4. Verification Strategy & Deferred Integrated Runtime Milestone (`P4-M1`)

| Verification Tier | Mechanism | Status |
|---|---|---|
| **Static & Type Checks** | `corepack pnpm run typecheck` (`0 LLM`) | `NOT_VERIFIED` *(implementation not started)* |
| **Contract & Schema Validation** | `packages/contracts/test/` (`0 LLM`) | `NOT_VERIFIED` *(v1.1 extensions not started)* |
| **Deterministic Control Plane Regression Suite** | `corepack pnpm run test` (`node:test`, `0` live DB/Unity/LLM, `0` gameplay QA) | `NOT_VERIFIED` *(36/36 Phase 3 baseline PASS; Phase 4 `P4-T15` 41 scenarios not started)* |
| **Unity Batchmode & Android Build Verification** | Real Unity `-batchmode` + `FactoryBuilder.BuildAndroid` | `DEFERRED` *(until Phase 4 implementation complete & separately authorized)* |
| **Final Integrated Multi-Task E2E Milestone (`P4-M1`)** | Live 5-task *Interactive Market Stall* run against real PG + Unity + Codex + Antigravity + Human Review + Option A Merge | `DEFERRED` *(explicitly deferred by Human System Owner until full implementation is complete)* |
| **Manual Human Gameplay QA & Production Signing** | Physical Android device playtest ([ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md)) + verified CI signing (`ADR-04`, `ADR-11`) | `DEFERRED` / `BLOCKED` *(manual human work + pre-production blockers `DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `V5R-001/002`, `QA-DEV-01`)* |

### Explicitly Deferred Non-Phase-4 Items
`DB-HARDEN-01`, `SEC-CLI-01`, `P3H-005`, `P3H-004` (upstream token telemetry), `V5R-001/002`, `QA-DEV-01`, Model B persisted feature finalization, `P3H-001-F03` non-local rollout, second game engine adapter (`ADR-02`), and web dashboard UI remain explicitly deferred outside Phase 4 implementation scope.
