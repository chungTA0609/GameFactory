# Phase 4 — Multi-Task Production Workflow Implementation Backlog (v0.1)

> **Task ID:** `P4-DESIGN-001`  
> **Document Status:** `PROPOSED — Pending Human System Owner Approval`  
> **Date (UTC):** `2026-11-23`  
> **Authorization Notice:** **This backlog does NOT authorize Phase 4 implementation, database migrations, live Factory execution, or Git push/deployment.** Every stage and task remains pending explicit Human System Owner approval.  
> **Parent Architecture:** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md](../architecture/PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v0.1_PROPOSED.md)  
> **Gap Analysis Input:** [PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](../architecture/PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md)  
> **Approved Baseline:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](../architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) & [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md)

---

## 1. Execution Strategy & Stage Ordering

This backlog is sequenced directly from the empirical source audit ([PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md](../architecture/PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md)). It maximizes reuse of existing `@game-factory/core`, `@game-factory/worker`, `@game-factory/integration-unity`, and `@game-factory/integration-assets` modules while eliminating the concrete P0/P1 defects discovered in source inspection before building higher-level multi-task orchestration.

```mermaid
flowchart LR
  S1["Stage 1 · P4-T01..P4-T03<br/>Contracts, F05 Snapshots &<br/>Transactional Scheduling"]
  S2["Stage 2 · P4-T04..P4-T06<br/>Retry Rollback, Ancestry,<br/>P3I-003 & Crash Recovery"]
  S3["Stage 3 · P4-T07..P4-T10<br/>Rework Invalidation, Upstream Context,<br/>Manifests & Per-Task Asset/Scene/Build"]
  S4["Stage 4 · P4-T11..P4-T13<br/>FeatureWorkflowRunner, Provider Preflight,<br/>Review Replay & Multi-Project Wiring"]
  S5["Stage 5 · P4-T14..P4-T15<br/>Operator Recovery/Merge CLI &<br/>Control Plane Regression Suite"]
  M1(["Deferred Milestone<br/>Final Integrated E2E Validation<br/>(Separate Owner Authorization)"])

  S1 --> S2 --> S3 --> S4 --> S5 -.-> M1
```

### Summary Table

| Task ID | Stage | Title | Priority | Complexity | Risk | Dependencies | Blocking Decisions |
|---|---|---|---|---|---|---|---|
| `P4-T01` | 1 | Additive Multi-Task `TASKS.json` Contract & Validators | P0 | M | Low | None | `P4-DEC-001` |
| `P4-T02` | 1 | F05 `REPEATABLE READ` Snapshot Helper & Mutation-Boundary Locks | P0 | M | Medium | None | None |
| `P4-T03` | 1 | Transactional Dependency Verification & `feature_branch` Lease | P0 | M | High | `P4-T02` | None |
| `P4-T04` | 2 | Wire Worktree Rollback on Compile Retry & `P3I-003` Windows Retries | P0 | M | Medium | `P4-T03` | None |
| `P4-T05` | 2 | Inter-Task Git Commit Ancestry Verification | P1 | S | Low | `P4-T03` | None |
| `P4-T06` | 2 | Dispatcher Crash-Safe Catch & `WorkflowRecoveryService` | P0 | L | High | `P4-T03`, `P4-T04` | None |
| `P4-T07` | 3 | Upstream Rework Downstream Staleness Invalidation (`milestone_only`) | P1 | M | High | `P4-T02`, `P4-T03` | `P4-DEC-002`, `P4-DEC-003` |
| `P4-T08` | 3 | Read-Only Upstream Context & Signatures in `StatelessTaskPacket` | P0 | M | Medium | `P4-T01`, `P4-T05` | `P4-DEC-001` |
| `P4-T09` | 3 | Persisted `TaskOutputManifest` & Non-Build Artifact Registration | P1 | S | Low | `P4-T01` | `P4-DEC-005` |
| `P4-T10` | 3 | Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity | P1 | M | Medium | `P4-T01`, `P4-T05` | `P4-DEC-001`, `P4-DEC-006` |
| `P4-T11` | 4 | Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`) | P1 | M | Medium | `P4-T03`, `P4-T04`, `P4-T06`, `P4-T08`, `P4-T10` | `P4-DEC-004` |
| `P4-T12` | 4 | Pre-Claim Provider Availability Preflight & Exact Review Replay | P2 | S | Low | `P4-T02`, `P4-T07` | None |
| `P4-T13` | 4 | Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG View | P2 | S | Low | `P4-T03`, `P4-T02` | None |
| `P4-T14` | 5 | Operator Recovery, Lease Clearance, Rollback & Feature Merge CLI Commands | P0 | M | Medium | `P4-T02`, `P4-T04`, `P4-T06` | None |
| `P4-T15` | 5 | Permanent Deterministic Multi-Task Control Plane Regression Suite | P0 | M | Low | `P4-T01`..`P4-T14` | None |

---

## 2. Detailed Task Contracts

### Stage 1 — Foundational Dependency Contracts & Transactional Concurrency

#### `P4-T01` — Additive Multi-Task `TASKS.json` Contract & Validators
- **Objective:** Extend `schemas/tasks.schema.json` and `packages/contracts/src/validators/tasks.ts` with strictly optional Phase 4 task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`) and cross-file validation against `ASSET_MANIFEST.json`.
- **Existing Component Reuse:** `schemas/tasks.schema.json`, `packages/contracts/src/validators/{tasks,dag,path-scope,asset-manifest}.ts`, `packages/core/src/repositories/spec-revisions.ts`.
- **Required Modifications:** Add optional properties to schema & `RuntimeTaskItem`; validate `context_from` entries are DAG ancestors; validate `read_only_scope` via `validateScopedPath(forbidUnityYamlTargets: true)`; restrict `asset_ids` to `asset_script`, `scene_job_path` to `code_scene`, and `build_profile` to `ci_build`; cross-check `asset_ids` against `ASSET_MANIFEST.json` during spec import.
- **Dependencies:** None (blocked on Owner Decision `P4-DEC-001`).
- **Inputs:** Approved `P4-DEC-001` versioning decision, existing `tasks.schema.json` and validator suite.
- **Expected Outputs:** Updated schema, TypeScript interfaces, deterministic validators, and contract unit tests in `packages/contracts/test/`.
- **Acceptance Criteria:**
  - All existing v1.0 `TASKS.json` fixtures pass unchanged.
  - Non-ancestor `context_from`, traversal in `read_only_scope`/`scene_job_path`, wrong-handler `asset_ids`/`build_profile`, and unknown `asset_ids` fail closed with explicit `CTR_*` diagnostics.
  - Zero LLM tokens or runtime dependencies added.
- **Failure Conditions:** Breaking any existing v1.0 contract test or allowing `.unity`/`.prefab`/`.meta` or path-escape entries in `read_only_scope`.
- **Security Boundaries:** Preserve strict `additionalProperties: false`, path-traversal rejection, and ADR-08 Unity YAML prohibitions.
- **Estimated Complexity:** `M` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck` + deterministic `node:test` contract tests in `packages/contracts/test/`.
- **Human Approval Boundary:** Owner approves `P4-DEC-001` before start and reviews diff upon completion.

#### `P4-T02` — F05 `REPEATABLE READ` Snapshot Helper & Mutation-Boundary Locks
- **Objective:** Resolve ADR P3H-001 Finding `F05` by adding read-only snapshot transaction support for `checkFeatureCompletionEligibility()` and canonical locking re-verification at mutating completion gates (`mergeFeatureBranchIntoBase`, `handleReleaseSignCommand`).
- **Existing Component Reuse:** `PostgresDatabase` (`packages/core/src/repositories/database.ts`), `WorkflowEngine.checkFeatureCompletionEligibility()` (`engine.ts:1645-1773`), `FixedWorktreeManager.mergeFeatureBranchIntoBase()` (`manager.ts:1430`), `handleReleaseSignCommand()` (`apps/cli/src/commands.ts:2317`).
- **Required Modifications:** Add `withReadOnlySnapshotTransaction<T>()` (`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`) on `TransactionalDatabase` / `PostgresDatabase`; use it by default in `checkFeatureCompletionEligibility()` when `executor` is omitted; add `checkFeatureCompletionEligibilityLocked(tx)` acquiring `features (FOR SHARE) -> spec_revisions (FOR SHARE) -> tasks (FOR SHARE)` inside mutating callers; align `startClaimedTask()` lock order with canonical lock graph.
- **Dependencies:** None.
- **Inputs:** ADR P3H-001 v1.1 §6 (F05), `database.ts`, `engine.ts`, `manager.ts`, `commands.ts`.
- **Expected Outputs:** Snapshot-consistent read-only completion evaluation + locked mutation-boundary completion checks + unit/mock-DB concurrency tests.
- **Acceptance Criteria:**
  - `checkFeatureCompletionEligibility()` remains strictly read-only (`SELECT` only, zero writes, zero audit inserts) and runs all 4 reads inside one `REPEATABLE READ READ ONLY` snapshot by default.
  - Model A and F03 invariants (`p3h001-*.test.mjs`) pass 100% unchanged.
  - `mergeFeatureBranchIntoBase` and `handleReleaseSignCommand` re-verify completion eligibility inside a locking transaction.
- **Failure Conditions:** Introducing any write in `checkFeatureCompletionEligibility()`, breaking Model A/F03 tests, or violating canonical lock ordering.
- **Security Boundaries:** Preserves F03 fail-closed active revision and release signing separation; eliminates F05 read skew and TOCTOU at merge/sign boundaries.
- **Estimated Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Deterministic mock-`SqlExecutor` tests verifying exact `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`, SQL lock order, and zero mutations.
- **Human Approval Boundary:** Operator diff review before proceeding to `P4-T03`.

#### `P4-T03` — Transactional Dependency Verification & Exclusive `feature_branch` Lease
- **Objective:** Close DAG promotion/claim race windows and prevent 2-slot intra-feature Git branch collisions by enforcing upstream dependency checks inside `markTaskReady`/`scheduleNextTask` transactions and acquiring an exclusive `feature_branch` lease alongside the slot lease.
- **Existing Component Reuse:** `WorkflowEngine.markTaskReady()` (`engine.ts:417`), `DagScheduler.scheduleNextTask()` (`scheduler.ts:416`), `ResourceLeaseManager` (`leases.ts`), `migrations/0001:351` (`resource_type = 'feature_branch'`).
- **Required Modifications:** Verify all direct `task_dependencies` (`FOR SHARE`) inside `markTaskReady()` and inside `scheduleNextTask()`'s claim transaction; atomically acquire and renew/release an exclusive `feature_branch` lease keyed by `(projectId, 'feature_branch', '<projectId>:<featureRecordId>')` coupled to the slot lease lifecycle (or acquire both inside one transaction and release both in `releaseClaimedLease`/heartbeat).
- **Dependencies:** `P4-T02`.
- **Inputs:** `engine.ts`, `scheduler.ts`, `leases.ts`, `telemetry-leases.ts`.
- **Expected Outputs:** Atomic dependency-verified promotion & claiming + intra-feature branch serialization with 2-slot cross-feature parallelism preserved.
- **Acceptance Criteria:**
  - `markTaskReady()` rejects promoting a `Created` task whose upstream dependency is not releasable under the feature's `review_gate_mode`.
  - Concurrent `scheduleNextTask()` calls on the same feature with `maxConcurrency = 2` claim at most 1 task (second returns `slots_busy` due to `feature_branch` lease).
  - Concurrent `scheduleNextTask()` calls on two *different* features in a 2-slot project succeed cleanly on `slot-1` and `slot-2`.
  - Zero schema migrations required (`feature_branch` already exists in `resource_leases` CHECK constraint).
- **Failure Conditions:** Allowing two tasks on the same `feat/<feature-id>` branch concurrently, or leaking `feature_branch` leases on release/failure.
- **Security Boundaries:** Preserves `FCR-004`/`FRR-006` global concurrency ceiling and `V3R-002` `clock_timestamp()` lease verification; `recordVerifiedBuildAndArtifact` continues rejecting `feature_branch` as a build-promotion lease (`artifacts-release.ts:139`).
- **Estimated Complexity:** `M` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Deterministic concurrency/transaction unit tests simulating 2-slot same-feature contention, 2-slot cross-feature parallelism, and mid-claim upstream state changes.
- **Human Approval Boundary:** Operator review of lock ordering and lease lifecycle before Stage 2.

---

### Stage 2 — Source Integration, Rollback & Crash Recovery Primitives

#### `P4-T04` — Wire Worktree Rollback on Compile Retry & `P3I-003` Windows Retries
- **Objective:** Fix `P4-RISK-01` (broken `compile_retry` on dirty worktree) by wiring `FixedWorktreeManager.rollbackFailedTaskToBeforeRef()` into the retry lifecycle after diff preservation, and harden `ChildProcessGitRunner` against transient Windows `EBUSY`/`EPERM`/`index.lock` errors (`P3I-003`).
- **Existing Component Reuse:** `FixedWorktreeManager.rollbackFailedTaskToBeforeRef()` (`manager.ts:1317-1421`), `ChildProcessGitRunner` (`git-runner.ts`), `StatelessCodeSceneWorker.failAndResolveInDb()` (`worker.ts:228-291`).
- **Required Modifications:** After `failAndResolveInDb` transitions `Failed -> Ready` (`compile_retry`) and releases the lease, invoke `rollbackFailedTaskToBeforeRef({ confirmNoUserChanges: true, ... })`; if rollback fails, force task to `Blocked` (`WKR_ROLLBACK_FAILED`) with diagnostics so Attempt #2 never runs on a dirty tree. Add bounded retry (max 3 attempts, short backoff) on transient Windows `EBUSY`/`EPERM` lock errors in `ChildProcessGitRunner` for safe Git operations.
- **Dependencies:** `P4-T03`.
- **Inputs:** `worker.ts`, `manager.ts`, `git-runner.ts`.
- **Expected Outputs:** Clean worktree restoration (preserving `.recovery-diffs/` and Unity `Library/`) before every `compile_retry` + Windows transient lock resilience.
- **Acceptance Criteria:**
  - Simulated compile failure with dirty C# file saves `.patch`/`.json` to `.recovery-diffs/`, restores worktree to `before_task_ref`, preserves `Library/`, and allows Attempt #2 `prepareTaskOnFeatureBranch()` to succeed.
  - Active Unity process during rollback fails closed (`WT_UNITY_PROCESS_ACTIVE`) and escalates task to `Blocked`.
  - Transient `EBUSY`/`EPERM` retried at most 3 times; semantic Git failures fail immediately without retry.
- **Failure Conditions:** Deleting Unity `Library/`, resetting the primary repository root, or discarding diffs before saving `.recovery-diffs/`.
- **Security Boundaries:** Preserves isolated secondary worktree verification (`WT_NOT_ISOLATED_WORKTREE`) and active-Unity process guards.
- **Estimated Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Unit/temp-Git-repo regression tests simulating dirty worktree failure → rollback → clean Attempt #2, plus mock `GitCommandRunner` `EBUSY` injection tests.
- **Human Approval Boundary:** Operator review of rollback and Git retry behavior.

#### `P4-T05` — Inter-Task Git Commit Ancestry Verification
- **Objective:** Guarantee source handoff integrity across multi-task DAGs by verifying that every upstream dependency's committed `latest_commit_sha` is a Git ancestor of `HEAD` before preparing a downstream task or running a `ci_build`.
- **Existing Component Reuse:** `FixedWorktreeManager.prepareTaskOnFeatureBranch()` (`manager.ts:680`), `verifyWorktreeSourceProvenance()` (`provenance.ts`), `createCiBuildDispatchPort()` (`ci-build-port.ts`).
- **Required Modifications:** Query direct upstream `tasks.latest_commit_sha` values; execute `git merge-base --is-ancestor <sha> HEAD` in the isolated worktree during preparation and pre-build provenance checks; fail closed with `WT_STALE_DEPENDENCY_LINEAGE` / `CI_BUILD_STALE_LINEAGE` if any upstream commit is missing from `HEAD`.
- **Dependencies:** `P4-T03`.
- **Inputs:** `manager.ts`, `provenance.ts`, `ci-build-port.ts`.
- **Expected Outputs:** Deterministic ancestry enforcement for both code/scene tasks and `ci_build` tasks.
- **Acceptance Criteria:**
  - Linear commit chain `C1 -> C2 -> C3` passes ancestry check cleanly.
  - Diverged or reset branch missing upstream `C1` fails closed before starting any LLM worker or Unity build.
- **Failure Conditions:** Allowing a downstream task or Android APK build to execute on a branch missing an upstream dependency's verified commit.
- **Security Boundaries:** Strengthens P3H-002 source provenance from single-commit to full multi-task DAG lineage.
- **Estimated Complexity:** `S` | **Priority:** `P1` | **Risk:** `Low`
- **Verification Approach:** Deterministic temp-Git-repo tests covering valid ancestry, diverged branch, and no-commit upstream tasks.
- **Human Approval Boundary:** Standard operator diff review.

#### `P4-T06` — Dispatcher Crash-Safe Catch & `WorkflowRecoveryService`
- **Objective:** Eliminate orphaned `Running`/`Static Check` tasks by hardening `RuleBasedTaskDispatcher.dispatchNextTask()`'s unhandled-exception path and implementing a deterministic `WorkflowRecoveryService` that orchestrates `sweepExpiredLeases`, `recoverBlockedLeaseWithVerifier`, `reconcileCommittedTaskSha`, and `rollbackFailedTaskToBeforeRef`.
- **Existing Component Reuse:** `RuleBasedTaskDispatcher` (`dispatcher.ts:168-203`), `ResourceLeaseManager` (`leases.ts:618-782`), `FixedWorktreeManager.reconcileCommittedTaskSha()` (`manager.ts:1145`), `rollbackFailedTaskToBeforeRef()` (`manager.ts:1317`), `WorkflowEngine`.
- **Required Modifications:** In `dispatcher.ts:168-203`, if an unhandled port error leaves the task in `Running` or `Static Check`, record failure and transition `Failed -> Blocked` (`dispatcher.port_error`) before returning; create `packages/core/src/workflow/recovery.ts` (`WorkflowRecoveryService`) to inspect holding/expired leases and orphaned `Running`/`Static Check` tasks, safely reconcile verified `HEAD` commits (`reconcileCommittedTaskSha` + `completeStaticCheckPass`), or rollback dirty abandoned worktrees and block orphaned attempts after liveness verification.
- **Dependencies:** `P4-T03`, `P4-T04`.
- **Inputs:** `dispatcher.ts`, `leases.ts`, `manager.ts`, `engine.ts`.
- **Expected Outputs:** Crash-safe dispatcher + deterministic `WorkflowRecoveryService` ready for CLI and runner integration.
- **Acceptance Criteria:**
  - Unhandled exception thrown inside a port never leaves a task stranded in `Running` or `Static Check`.
  - Simulated crash after `git commit` prior to DB SHA write reconciles to `Human Review` with zero duplicate commits.
  - Simulated crash mid-run with dead PID/Unity cleans `recovery_blocked` lease, preserves diff, rolls back worktree, and marks task `Blocked` (never auto-retrying an unknown crash).
  - Active Unity process blocks automated recovery fail-closed (`SCH_UNSAFE_RECOVERY`).
- **Failure Conditions:** Auto-retrying an unknown crash, mutating a worktree while Unity is alive, or creating duplicate Git commits.
- **Security Boundaries:** Preserves `recovery_blocked` safety barrier and append-only audit trail (`lease.recovery_cleared_*`, `worktree.task_commit_reconciled`).
- **Estimated Complexity:** `L` | **Priority:** `P0` | **Risk:** `High`
- **Verification Approach:** Comprehensive `node:test` crash-simulation suite covering all 4 crash phases (pre-start, mid-LLM, post-commit-pre-DB, live-Unity-blocked).
- **Human Approval Boundary:** Operator review of all recovery state transitions before Stage 3.

---

### Stage 3 — Multi-Task Rework, Upstream Context & Per-Task Pipeline Wiring

#### `P4-T07` — Upstream Rework Downstream Staleness Invalidation (`milestone_only`)
- **Objective:** Enforce safe multi-task rework semantics when a human rejects an upstream task under `milestone_only` after downstream tasks have already run or entered `Human Review`.
- **Existing Component Reuse:** `WorkflowEngine.rejectTaskForRework()` (`engine.ts:1422-1510`), `TaskPersistenceRepository.recordReworkReviewAndCreateAttempt()` (`tasks.ts:586-745`), `SpecRevisionGovernanceService` invalidation pattern (`spec-governance.ts:1330-1386`).
- **Required Modifications:** Inside `rejectTaskForRework()`'s transaction (canonical lock order), traverse `task_dependencies` to find all descendants of the rejected task; fail closed if any descendant is `Running`/`Static Check` or holds a lease (`WF_REWORK_BLOCKED_BY_ACTIVE_DOWNSTREAM`), or if any descendant is already `Completed` (`WF_REWORK_REQUIRES_NEW_SPEC_REVISION`); invalidate stale `Human Review`/`Failed` descendants per approved `P4-DEC-003` and emit `task.invalidated_by_upstream_rework` audit events; implement rework Git baseline behavior per approved `P4-DEC-002`.
- **Dependencies:** `P4-T02`, `P4-T03` (blocked on `P4-DEC-002` and `P4-DEC-003`).
- **Inputs:** Approved `P4-DEC-002` & `P4-DEC-003`, `engine.ts`, `tasks.ts`.
- **Expected Outputs:** Transactional multi-task rework invalidation preventing stale downstream approvals or builds.
- **Acceptance Criteria:**
  - `per_task` rework behavior remains 100% preserved.
  - Under `milestone_only`, rejecting upstream `T01` while `T03`/`T04` are in `Human Review` atomically invalidates `T03`/`T04` so neither can be approved stale.
  - Rejecting `T01` while `T03` is `Running` or `Completed` fails closed with explicit error codes.
- **Failure Conditions:** Allowing a downstream task built on a rejected upstream commit to remain completion-eligible or mutating a running descendant.
- **Security Boundaries:** Preserves immutable `review_actions`, immutable `Completed` tasks, and human-only review governance.
- **Estimated Complexity:** `M` | **Priority:** `P1` | **Risk:** `High`
- **Verification Approach:** Deterministic DAG rework unit tests across `per_task` and `milestone_only` with active, review-pending, and completed descendants.
- **Human Approval Boundary:** Owner approves `P4-DEC-002` & `P4-DEC-003` before start; reviews implementation before Stage 4.

#### `P4-T08` — Read-Only Upstream Context & Signatures in `StatelessTaskPacket`
- **Objective:** Enable downstream LLM workers (`Codex`, `Antigravity`) to implement against upstream C# interfaces, assets, and technical specifications without widening writable `task.scope` or loading the full repository.
- **Existing Component Reuse:** `ScopedContextIndexer` (`packages/core/src/context/indexer.ts`), `StatelessTaskPacketBuilder` (`packet-builder.ts`), `codex/prompt-builder.ts`, `antigravity/prompt-builder.ts`.
- **Required Modifications:** Extend `StatelessTaskPacketBuilder` to resolve declared `context_from` upstream tasks and `read_only_scope` paths, extract bounded C# interface signatures + committed upstream output summaries + capped `TECH_SPEC.md` excerpts into `packet.upstreamContext` (subject to hard `maxUpstreamContextBytes` cap and `assertNoSecretsInPromptPayload`), and render a clearly bounded `READ-ONLY UPSTREAM CONTEXT` section in Codex/Antigravity prompts while keeping `allowedPaths` strictly equal to writable `task.scope`.
- **Dependencies:** `P4-T01`, `P4-T05`.
- **Inputs:** `packet-builder.ts`, `indexer.ts`, `codex/prompt-builder.ts`, `antigravity/prompt-builder.ts`.
- **Expected Outputs:** Scoped read-only upstream handoff in task packets and worker prompts.
- **Acceptance Criteria:**
  - Downstream task `T03` (`scope: ["Assets/Scripts/UI/MarketStallView.cs"]`, `context_from: ["T01"]`) receives `T01`'s public C# signatures and commit SHA in `upstreamContext` while `allowedPaths` remains strictly `MarketStallView.cs`.
  - Attempting to edit any file in `read_only_scope` or `context_from` scope is rejected by `ScopeDiffGuardrails`.
  - Byte cap, `.unity`/`.prefab`/`.meta` exclusion, and secret scanning are enforced fail-closed.
- **Failure Conditions:** Full-repository context bloat, leaking secrets into `upstreamContext`, or accidentally granting write access to read-only paths.
- **Security Boundaries:** Strict read/write separation; `assertNoSecretsInPromptPayload` covers full packet including `upstreamContext`.
- **Estimated Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** Deterministic context-packet & prompt-builder unit tests verifying signature extraction, byte capping, secret blocking, and guardrail write-rejection.
- **Human Approval Boundary:** Operator review of prompt token footprint and scope isolation.

#### `P4-T09` — Persisted `TaskOutputManifest` & Non-Build Artifact Registration
- **Objective:** Record a uniform structured `TaskOutputManifest` whenever any task (`asset_script`, `antigravity`, `codex`, `ci_build`) passes Static Check and enters `Human Review`, and register non-build Unity/asset outputs (`source_ref`, `asset_ref`, `unity_scene`, `unity_prefab`) in existing `product_artifacts` per `P4-DEC-005`.
- **Existing Component Reuse:** `WorkflowEngine.completeStaticCheckPass()` (`engine.ts:744`), `ArtifactsReleaseRepository.registerProductArtifact()` (`artifacts-release.ts:401`), `migrations/0005:53` (`artifact_type` enum), `audit_events`.
- **Required Modifications:** Add optional `outputManifest` payload to `completeStaticCheckPass()` persisted atomically as `task.output_manifest.recorded` in `audit_events`; register verified imported asset refs and Unity Builder scenes/prefabs in `product_artifacts` (non-release types remain blocked from `release_approvals` by `migrations/0007` triggers).
- **Dependencies:** `P4-T01` (blocked on `P4-DEC-005`).
- **Inputs:** Approved `P4-DEC-005`, `engine.ts`, `worker.ts`, `runtime.ts`, `ci-build-port.ts`.
- **Expected Outputs:** Auditable structured output manifest per task attempt and richer `factory artifacts list` visibility.
- **Acceptance Criteria:**
  - Every task transitioning `Static Check -> Human Review` atomically persists `task.output_manifest.recorded` with exact `beforeTaskRef`, `commitSha`, and `changedPaths`.
  - Non-release `product_artifacts` (`source_ref`, `asset_ref`, `unity_scene`, `unity_prefab`) remain strictly rejected by `release_approvals` / `signing_events` triggers (`migrations/0007`–`0008`).
- **Failure Conditions:** Breaking release-artifact filtering or persisting unverified/uncommitted paths.
- **Security Boundaries:** Preserves `migrations/0007`–`0008` release-only artifact type gates (`apk`, `aab`, `ipa`).
- **Estimated Complexity:** `S` | **Priority:** `P1` | **Risk:** `Low`
- **Verification Approach:** Deterministic workflow & repository tests verifying atomic manifest audit persistence and release-gate rejection of non-release artifact types.
- **Human Approval Boundary:** Owner approves `P4-DEC-005` before start; reviews diff on completion.

#### `P4-T10` — Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity
- **Objective:** Decouple multi-task execution from single-task global CLI flags by wiring `TASKS.json` per-task `asset_ids`, `scene_job_path`, and `build_profile` into `apps/cli/src/composition/runtime.ts` and `ci-build-port.ts`, and resolve the iOS `gitCommitSha: null` provenance gap (`P4-DEC-006`).
- **Existing Component Reuse:** `assetPipelineDispatchPort` (`runtime.ts:899`), `resolveUnityBuilderStep` (`runtime.ts:1232`), `createCiBuildDispatchPort` (`ci-build-port.ts`), `iosMetadataPort` (`runtime.ts:525`), `verifyWorktreeSourceProvenance()` (`provenance.ts`).
- **Required Modifications:** Pass task `asset_ids` as `targetAssetIds` to `ZeroLlmAssetPipeline.executeAssetTask()`; resolve task `scene_job_path` (validated inside worktree) when `--scene-job` is not explicitly overridden; resolve task `build_profile` (`output_format`, `build_mode`) in `ci-build-port.ts` (falling back to CLI flags/defaults for v1.0 tasks); thread verified `gitCommitSha` into `iosMetadataPort` (per `P4-DEC-006`).
- **Dependencies:** `P4-T01`, `P4-T05` (blocked on `P4-DEC-001`, `P4-DEC-006`).
- **Inputs:** `runtime.ts`, `ci-build-port.ts`, `provenance.ts`.
- **Expected Outputs:** Self-contained per-task execution across heterogeneous multi-task DAGs + Android/iOS provenance parity.
- **Acceptance Criteria:**
  - `asset_script` task with `asset_ids` imports strictly those manifest items (plus manifest dependencies).
  - `code_scene` task with `scene_job_path` executes `unityAdapter.buildScene()` without requiring a global CLI `--scene-job` flag, rejecting path traversal or symlink escapes.
  - `ci_build` task with `build_profile` selects exact format/mode; `iosMetadataPort` persists verified 40-hex `gitCommitSha` (never hardcoded `null`).
- **Failure Conditions:** Allowing `scene_job_path` outside canonical worktree or bypassing `build_configuration = 'development'` release-signing blocks.
- **Security Boundaries:** Preserves canonical path/symlink checks and `REL_DEVELOPMENT_BUILD_FORBIDDEN`.
- **Estimated Complexity:** `M` | **Priority:** `P1` | **Risk:** `Medium`
- **Verification Approach:** Composition-level `node:test` suites (extending `apps/cli/test/p3h002-ci-build-provenance-integration.test.mjs` pattern with fake Unity/Git runners).
- **Human Approval Boundary:** Owner approves `P4-DEC-006` before start; reviews diff on completion.

---

### Stage 4 — Multi-Task Orchestration Loop, Preflight & Multi-Project Wiring

#### `P4-T11` — Bounded Deterministic `FeatureWorkflowRunner` (`factory run feature`)
- **Objective:** Implement a 0-LLM deterministic multi-task runner that loops `RuleBasedTaskDispatcher.dispatchNextTask()` across an approved feature revision up to `--max-steps`, advancing unlocked tasks and stopping cleanly on human review gates, blockers, provider unavailability, recovery requirements, or computed completion eligibility.
- **Existing Component Reuse:** `RuleBasedTaskDispatcher`, `WorkflowRecoveryService` (`P4-T06`), `WorkflowEngine.checkFeatureCompletionEligibility()`, `apps/cli/src/commands.ts`.
- **Required Modifications:** Add `FeatureWorkflowRunner` in `packages/core/src/dispatcher/feature-runner.ts` emitting `FeatureOrchestrationCycleReport` (with `runCycleId` correlation and `llmTokensUsedForOrchestration: 0`); wire `factory run feature` CLI command (`--max-steps`, `--stop-on-review`, `--commit`, `--dry-run`, `--json`).
- **Dependencies:** `P4-T03`, `P4-T04`, `P4-T06`, `P4-T08`, `P4-T10` (blocked on `P4-DEC-004`).
- **Inputs:** Approved `P4-DEC-004`, `dispatcher.ts`, `commands.ts`, `index.ts`.
- **Expected Outputs:** Deterministic multi-task feature runner + CLI command + JSON cycle report.
- **Acceptance Criteria:**
  - Simulated 5-task feature (`T01`..`T05`) drains `T01 -> T02 -> T03 -> T04` automatically under `milestone_only`, stops cleanly at `T04` (`STOPPED_AWAITING_HUMAN_REVIEW`), and after `T04` approval runs `T05` and stops for `T05` approval.
  - Under `per_task`, respects `P4-DEC-004` stop policy and never unlocks dependents before explicit human approval.
  - Enforces `--max-steps` ceiling and consumes **0 LLM tokens** in Control Plane orchestration.
- **Failure Conditions:** Unbounded loop, continuing past a `Blocked`/`recovery_blocked` state, or auto-approving any Human Review gate.
- **Security Boundaries:** Preserves ADR-01 (0-LLM Control Plane) and ADR-11 (mandatory human gates).
- **Estimated Complexity:** `M` | **Priority:** `P1` | **Risk:** `Medium`
- **Verification Approach:** End-to-end deterministic in-memory/mock-port `node:test` simulation of the 5-task Interactive Market Stall DAG (normal + compile retry + milestone stop + rework stop).
- **Human Approval Boundary:** Owner approves `P4-DEC-004` before start; reviews runner stop semantics.

#### `P4-T12` — Pre-Claim Provider Availability Preflight & Exact Review Replay
- **Objective:** Prevent transient provider outages from burning `Ready` tasks to `Blocked`, and make Human Review CLI/engine submissions safely idempotent on exact replay.
- **Existing Component Reuse:** P3I-005 preflight (`commands.ts:1785-1813`), `AntigravitySmallLocalExecutor.inspectCapabilities()` (`antigravity/executor.ts:90`), `SpecRevisionGovernanceService` exact-replay pattern (`spec-governance.ts:1145-1216`), `WorkflowEngine` review methods (`engine.ts:1296-1638`).
- **Required Modifications:** Add pre-claim provider availability check in `RuleBasedTaskDispatcher` / `FeatureWorkflowRunner` returning `provider_unavailable` without claiming; add exact idempotent replay handling to `approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview` (returning `idempotentReplay: true` on identical payload, failing closed with `WF_REVIEW_CONFLICTING_DECISION` on mismatch).
- **Dependencies:** `P4-T02`, `P4-T07`.
- **Inputs:** `dispatcher.ts`, `engine.ts`, `commands.ts`.
- **Expected Outputs:** Non-destructive provider outage handling + idempotent human review replay.
- **Acceptance Criteria:**
  - Unreachable Antigravity bridge leaves `T03` in `Ready` with zero leases acquired and `status = "provider_unavailable"`.
  - Submitting identical `factory review --idempotency-key K` twice succeeds idempotently without duplicate rows or errors; reusing `K` with a different decision fails closed.
- **Failure Conditions:** Silently falling back from Antigravity to Codex on outage, or masking conflicting review replays.
- **Security Boundaries:** Preserves ADR-06 (no silent fallback) and immutable `review_actions`.
- **Estimated Complexity:** `S` | **Priority:** `P2` | **Risk:** `Low`
- **Verification Approach:** Deterministic unit tests for bridge-down preflight and review exact-replay vs. conflict rejection.
- **Human Approval Boundary:** Standard operator diff review.

#### `P4-T13` — Wire `evaluateResourceAwareSchedulePlan` & Enrich `factory status` DAG View
- **Objective:** Wire existing `evaluateResourceAwareSchedulePlan()` (`packages/core/src/cost/resource-scheduler.ts:48`) into multi-project candidate selection (adding feature-branch exclusivity and anti-starvation fairness) and add additive `dagSummary` fields to `factory status --json`.
- **Existing Component Reuse:** `evaluateResourceAwareSchedulePlan()` (`cost/resource-scheduler.ts`), `MultiProjectCoordinator`, `buildFeatureStatusPayload()` (`apps/cli/src/status-presentation.ts`), `p3h001-status-contract-compatibility.test.mjs`.
- **Required Modifications:** Extend `ResourceAwareTaskCandidate` with `featureBranchKey` conflict check and fairness tie-breaker; add additive `dagSummary` (`totalTasks`, `byState`, `readyTaskKeys`, `blockedByUpstream`, `staleDownstreamTaskKeys`) to `FeatureStatusJsonPayload` without modifying any existing keys.
- **Dependencies:** `P4-T02`, `P4-T03`.
- **Inputs:** `resource-scheduler.ts`, `status-presentation.ts`, `commands.ts`.
- **Expected Outputs:** Wired resource-aware multi-project planner + richer read-only multi-task status output.
- **Acceptance Criteria:**
  - `evaluateResourceAwareSchedulePlan` rejects concurrent candidates sharing the same `(projectId, featureRecordId)` feature branch.
  - All existing `p3h001-status-contract-compatibility.test.mjs` assertions pass verbatim.
- **Failure Conditions:** Breaking backward-compatible `factory status --json` keys or weakening cross-project isolation.
- **Security Boundaries:** Read-only status query (`0` writes, `0` LLM calls); preserves `MultiProjectCoordinator` path/cache isolation.
- **Estimated Complexity:** `S` | **Priority:** `P2` | **Risk:** `Low`
- **Verification Approach:** Unit tests for fairness/branch-conflict planning + CLI status JSON compatibility tests.
- **Human Approval Boundary:** Standard operator diff review.

---

### Stage 5 — Operator Recovery/Merge CLI & Integrated Verification Readiness

#### `P4-T14` — Operator Recovery, Lease Clearance, Rollback & Feature Merge CLI Commands
- **Objective:** Expose the already-implemented (and `P4-T06` recovery) core operations as guarded, auditable CLI commands so operators never need direct database or manual Git worktree edits to recover slots or land approved features.
- **Existing Component Reuse:** `WorkflowRecoveryService` (`P4-T06`), `ResourceLeaseManager.recoverBlockedLeaseWithVerifier` / `clearBlockedLeaseByOperator` (`leases.ts:661,726`), `FixedWorktreeManager.rollbackFailedTaskToBeforeRef` / `mergeFeatureBranchIntoBase` (`manager.ts:1317,1430`), `apps/cli/src/{index,commands,args}.ts`.
- **Required Modifications:** Wire 4 strictly guarded CLI commands:
  1. `factory recover --project <key> --feature <id> --actor <human> [--reconcile-committed]`
  2. `factory lease clear --project <key> --lease <id> --token <fencing-token> --actor <human> --reason "<reason>"`
  3. `factory worktree rollback --project <key> --slot <slot-id> --task <id> --attempt <id> --before-ref <sha> --actor <human> --confirm-no-user-changes`
  4. `factory feature merge --project <key> --feature <id> --revision <rev> --hash <sha> --actor <human>`
  Update `docs/cli-usage.md` with exact flags and safety warnings.
- **Dependencies:** `P4-T02`, `P4-T04`, `P4-T06`.
- **Inputs:** `apps/cli/src/{index,commands,args}.ts`, `docs/cli-usage.md`.
- **Expected Outputs:** Complete operator recovery and Option A feature merge CLI surface.
- **Acceptance Criteria:**
  - `factory lease clear` rejects AI actors and empty reasons, enforces exact `fencing_token` match.
  - `factory worktree rollback` requires explicit `--confirm-no-user-changes`, refuses active Unity/leases, preserves `.recovery-diffs/` and `Library/`.
  - `factory feature merge` acquires `feature_branch` lease, re-verifies Model A `eligibleForCompletion === true` inside a locked tx, never force-merges, and aborts cleanly on conflict.
- **Failure Conditions:** Allowing unguarded destructive Git resets, bypassing Model A completion checks on merge, or permitting AI actors to clear leases.
- **Security Boundaries:** Human-only operator checks, fencing-token verification, isolated secondary worktree guards.
- **Estimated Complexity:** `M` | **Priority:** `P0` | **Risk:** `Medium`
- **Verification Approach:** CLI argument validation tests + mock-runtime command execution tests for all 4 commands (success, fail-closed, conflict, and AI-actor rejection cases).
- **Human Approval Boundary:** Operator review of every CLI flag and guard before final Stage 5 closure.

#### `P4-T15` — Permanent Deterministic Multi-Task Control Plane Regression Suite
- **Objective:** Consolidate permanent, zero-external-dependency (`node:test`, zero live PostgreSQL/Unity/LLM) regression coverage for every Phase 4 invariant into `scripts/run-tests.mjs`.
- **Existing Component Reuse:** `scripts/run-tests.mjs` and existing 7 permanent test suites (`36` tests).
- **Required Modifications:** Add permanent test modules covering: (1) multi-task Interactive Market Stall DAG simulation (`per_task` + `milestone_only`); (2) F05 snapshot reads & canonical lock ordering; (3) 2-slot intra-feature serialization vs. cross-feature parallelism; (4) compile-retry rollback + `P3I-003` transient lock retry; (5) mid-commit & mid-run crash recovery; (6) upstream rework downstream invalidation + exact review replay; (7) read-only `upstreamContext` isolation; (8) operator CLI recovery & merge guards.
- **Dependencies:** `P4-T01` through `P4-T14`.
- **Inputs:** All Phase 4 modules.
- **Expected Outputs:** Expanded permanent regression suite passing `100%` via `corepack pnpm run test` and `corepack pnpm run typecheck`.
- **Acceptance Criteria:**
  - Zero live DB/Unity/LLM/network dependencies and zero hardcoded local machine paths.
  - Preserves all 36 existing Phase 3 regression tests (`100%` PASS).
  - Strictly complies with ADR-04 (Control Plane unit/contract tests only; zero automated gameplay QA of generated Unity games).
- **Failure Conditions:** Flaky timing tests, hardcoded paths, or introducing automated gameplay testing.
- **Security Boundaries:** Validates every fail-closed security and governance guard in CI.
- **Estimated Complexity:** `M` | **Priority:** `P0` | **Risk:** `Low`
- **Verification Approach:** `corepack pnpm run typecheck && corepack pnpm run test`.
- **Human Approval Boundary:** Operator reviews final Phase 4 implementation test results prior to authorizing any live runtime demo.

---

## 3. Verification Strategy (Respecting Deferred E2E Runtime Demo)

The Human System Owner has explicitly deferred executing a new integrated live multi-task Factory runtime demonstration until implementation of the Factory's remaining planned functionality is complete. Phase 4 respects that decision and separates verification into six distinct tiers:

| Verification Tier | Scope & Mechanism | Runs During Phase 4 Implementation? | Current Status |
|---|---|---|---|
| **1. Static & Type Checks** | `corepack pnpm run typecheck`, strict TypeScript compilation across all 6 workspace packages (`0 LLM`) | Yes (every task) | `NOT_VERIFIED` *(for Phase 4 code — not yet implemented)* |
| **2. Contract Validation** | `schemas/*.json` + `packages/contracts/src/validators/` unit tests (`0 LLM`) | Yes (`P4-T01`, `P4-T15`) | `NOT_VERIFIED` *(for Phase 4 extensions)* |
| **3. Deterministic Control Plane Regression Tests** | `corepack pnpm run test` (`node:test`, mock SQL/Git/Unity/provider adapters, `0` live DB/Unity/LLM) | Yes (every task; `P4-T15`) | `NOT_VERIFIED` *(36/36 Phase 3 baseline PASS; Phase 4 suite not yet implemented)* |
| **4. Unity Build Verification** | Real `Unity.exe -batchmode` import/compile + `FactoryBuilder.BuildAndroid` on real worktree (`0 LLM`) | **DEFERRED** until implementation complete & separately authorized | `DEFERRED` |
| **5. Final Integrated Multi-Task E2E Validation** | Live multi-task Unity feature (`Asset -> Codex -> Antigravity -> Scene Builder -> Android Dev APK -> Human Review -> Merge`) against real PG + Unity + providers | **DEFERRED** until implementation complete & separately authorized | `DEFERRED` |
| **6. Manual Human Gameplay QA & Release Signing** | Human installation & manual playtesting on physical Android device ([ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md)) + separate verified CI release signing/publishing (`ADR-04`, `ADR-11`) | **DEFERRED / BLOCKED** (manual human work only; **never automated**) | `DEFERRED` / `BLOCKED` *(pending implementation + pre-prod security gates)* |

> **ADR-04 Compliance:** Automated gameplay QA, visual screenshot testing, and AI reviewers are explicitly forbidden at every tier.

---

## 4. Explicitly Deferred Items (Out of Phase 4 Implementation Scope)

| Item | Classification | Reason Deferred |
|---|---|---|
| **DB-HARDEN-01** (PostgreSQL least-privilege runtime/migration/RO roles) | Pre-production deployment blocker | Infrastructure provisioning task; separate from local Phase 4 workflow logic. |
| **SEC-CLI-01** (`verified_ci_oidc` / `verified_signed_approver` identity service) | Pre-production deployment blocker | Required for production release signing; production signing already fails closed locally. |
| **P3H-005** (Git version control & pinned releases for external `smart-agent-routing/bridge.py`) | Pre-production deployment blocker | External repository outside `D:\Coding\AI-Tool\GameFactory`. |
| **P3H-004** (Upstream Antigravity `bridge.py` / `agy` token count emission) | Deferred enhancement | Controlled upstream; Factory handles `NULL` token metrics honestly and enforces `max_turns` + timeouts. |
| **V5R-001 / V5R-002** (Isolated CI runner OS/container accounts for signing) | Pre-production deployment blocker | Production CI runner infrastructure hardening. |
| **QA-DEV-01** (Manual physical Android device gameplay smoke testing) | Pre-production / release blocker | Manual human QA performed once integrated feature builds are ready. |
| **Model B Persisted Feature Finalization** (`feature_finalizations`, `completed_at`) | Rejected / deferred (`ADR P3H-001 v1.1`) | Requires a separate future ADR only if cross-feature SLA/billing demands a persisted finalization timestamp. |
| **P3H-001-F03 Non-Local Rollout** | Separate deployment authorization | Requires read-only target DB preflight and explicit rollout sign-off. |
| **Second Game Engine Adapter (`ADR-02`)** | Explicitly forbidden in current phase | Unity-first remains approved architecture. |
| **Web Dashboard UI** | Deferred enhancement | CLI-first (`--json` contracts) satisfies Phase 4 orchestration and auditability. |

---

## 5. Final Integrated Verification Milestone (`P4-M1` — Deferred)

**Milestone ID:** `P4-M1` — *First Complete Multi-Task Unity Feature Production Acceptance*  
**Status:** `DEFERRED — Pending Phase 4 Implementation Completion & Separate Human System Owner Authorization`

**Entry Criteria:**
1. All Phase 4 tasks `P4-T01` through `P4-T15` implemented, individually human-reviewed, and passing `100%` of `corepack pnpm run typecheck` and `corepack pnpm run test`.
2. Target PostgreSQL database passes `P3H-001-F03` read-only preflight inspection (0 anomalous rows) and receives explicit rollout authorization.
3. `factory doctor` passes real checks for Unity Editor, Android SDK/NDK/JDK, PostgreSQL, Git, Codex credentials, and Antigravity MCP bridge handshake.
4. Human System Owner explicitly authorizes launching the integrated multi-task production run.

**Exit Criteria (For Future Execution Only):**
- One complete 4-artifact immutable specification bundle (e.g., *Interactive Market Stall*, 5 tasks covering `asset_script`, `codex`, `antigravity`, Unity Editor Builder scene assembly, and `ci_build`) is human-approved and executed through `factory run feature`.
- Demonstrated live: deterministic 0-LLM routing, inter-task read-only upstream context handoff, sequential clean commits on `feat/<feature-id>` with verified ancestry, at least one real Static Check + Unity batchmode compile per code task, explicit Human Review approval(s), promoted Android Development APK with verified `git_commit_sha` and SHA-256, `eligibleForCompletion = true` under Model A, and clean Option A merge via `factory feature merge` (plus manual human gameplay review on device when authorized).
- Zero production release signing, zero store publishing, and zero automated gameplay QA.
