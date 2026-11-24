# Phase 4 — `P4-T06` Crash-Safe Dispatcher & `WorkflowRecoveryService` Implementation Evidence

> **Document Status:** `IMPLEMENTATION EVIDENCE — AWAITING HUMAN SYSTEM OWNER REVIEW (NOT APPROVED)`  
> **Execution Date (UTC):** `2026-11-24`  
> **Authorization ID:** `P4-T05-APPROVAL-P4-T06-START-001`  
> **Target Task:** `P4-T06 — Crash-Safe Dispatcher & WorkflowRecoveryService` (`P4-CLOSE-F01`, `P4-CLOSE-F02`)  
> **Verification Tier Executed:** Tier A (`UNIT_CONTRACT_PASS`: `130/130 PASS`, `0` failed, `0` skipped, `0` cancelled)  
> **Repository Baseline:** Branch `main`, HEAD `f39e8c7037a65803b0aa3a8fbcbf11de7db63ceb`, `git diff --check` exit `0`  
> **Governance Boundary:** **STOPPED AT HUMAN SYSTEM OWNER REVIEW.** `P4-T06` is **NOT APPROVED** until explicit Human System Owner sign-off. `P4-T07`–`P4-T15`, Stage 5 CLI (`P4-T14`), persistent PostgreSQL deployment, and Git commit/push remain **NOT AUTHORIZED**.

---

## 1. Prior Approved Baseline Preservation (`P4-T04` & `P4-T05`)

All `9/9` approved `P4-T04` files and all `15/15` approved `P4-T05` files (including `migrations/0009_spec_revision_source_baselines.sql`) were verified byte-for-byte unchanged via SHA-256 both before and after `P4-T06` implementation:

- Formal `P4-T05` approval record created: [PHASE4_P4T05_FULL_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T05_FULL_HUMAN_APPROVAL_2026-11-24_APPROVED.md) (`SHA-256: 093020BF8A3291861072F5586BE975D734F0E56D439A83077DCEC9CBA4B87A3D`)
- Approved `P4-T04` files preserved unchanged: `9/9` exact SHA-256 match.
- Approved `P4-T05` files preserved unchanged: `15/15` exact SHA-256 match (including `migrations/0009_spec_revision_source_baselines.sql` = `FD60A913BA78AAB9E5A5D372FF7A2823B8FC93B2CE8289560ACC086AEC9ACD60`).
- Approved Architecture, Backlog, and Owner Decisions documents preserved unchanged.

---

## 2. `P4-T06` Implemented Files & SHA-256 Inventory

| File | Change Type | Responsibility | SHA-256 |
|---|---|---|---|
| `packages/core/src/dispatcher/types.ts` | Modified | Extended `DispatchTaskResult` with optional `leaseQuarantineConfirmed`, `leaseDispositions`, and `taskTransitionAttempted` evidence fields | `900964EE519C1C807909AF51B631B27B06836F60401A1D614E87C91C49636796` |
| `packages/core/src/dispatcher/dispatcher.ts` | Modified | Hardened `RuleBasedTaskDispatcher`: post-claim audit moved inside crash-safe `try` block; normal port-return branch refuses lease release on uncertain/false-`Ready`/`WF_BASELINE_INVALIDATED`/`WF_ACTIVE_LEASE_CONFLICT` outcomes and validates protected lease fencing prior to release; unhandled port-error `catch` quarantines all protected leases (`leaseId ASC`) to `recovery_blocked` and deterministically drives stranded non-terminal claimed tasks (`Ready`/`Running`/`Static Check`/`Failed`) to `Blocked` (`recoverable: false`) without auto-retry | `BA3EF64495FA404E2F2A3C6C5E69CC4FF1F45EDD8D53BC9ABBAFA975092057A3` |
| `packages/core/src/worktrees/process-guard.ts` | Modified | Extended `WindowsWorktreeLivenessVerifier` with backward-compatible `WindowsWorktreeLivenessVerifierOptions`: `probeLocalPidLiveness` (`alive`/`exited`/`unknown` fail-closed), strict PID-reuse identity guard (never kills unrelated process, missing/partial identity fails closed), and active `git.exe` / shared `$GIT_COMMON_DIR` detection via approved P4-T04 `WindowsGitProcessDetector` | `3FF27259BF924DE154BC6A5139BA69531F7818AE519796A1361B3E5E0C73B5B1` |
| `packages/core/src/workflow/recovery.ts` | Added | Deterministic 0-LLM `WorkflowRecoveryService` (`llmTokensUsedForRecovery: 0`) implementing all seven recovery families `R1`–`R7` with 3-phase external-I/O separation, canonical `T2 -> T3 -> T4a -> T4b -> T5 -> T6 -> T7 -> T9` locking, and fail-closed liveness/dirty-tree guards | `CDEB4AC867A2D87B3F85CE46C1E5B54CFF8AB6EDC61D24CBB024B45703678ACF` |
| `packages/core/src/index.ts` | Modified | Re-exported `./workflow/recovery.js` and `type { WindowsWorktreeLivenessVerifierOptions }` without touching locked P4-T04/P4-T05 index files | `6A00E37E5F718EDFCFE8F3BE9EB31485947B1F0FA987FE60A31CE8EB537B2620` |
| `packages/core/test/p4t06-crash-safe-dispatcher-recovery.test.mjs` | Added | Deterministic Tier A test suite (`8` test blocks covering all `20` required P4-T06 scenarios `#1`–`#20`) using real disposable Git repositories and deterministic process/DB doubles | `024682F9355FC3420F34FAF6E66CCFE1BA53480A4B486307513BC354D4F94E8A` |

---

## 3. Recovery Families & Safety Invariants Verified (`R1`–`R7`)

- **Zero-LLM Determinism (`ADR-01`):** `WorkflowRecoveryService` imports zero LLM SDKs, makes zero model calls, and returns `llmTokensUsedForRecovery: 0` on every recovery outcome.
- **3-Phase External-I/O Separation & Canonical Lock Ordering:** Every recovery path executes OS liveness probes and Git CLI inspections strictly outside PostgreSQL transactions, then opens short pure-DB transactions acquiring locks in ascending order `T2 (features) -> T3 (spec_revisions) -> T4a (spec_approvals) -> T4b (spec_revision_source_baselines) -> T5 (tasks) -> T6 (task_runs / task_attempts) -> T7 (resource_leases, leaseId ASC) -> T9 (audit_events)`.
- **`RuleBasedTaskDispatcher` Hardening:** Never strands a claimed task in `Ready`/`Running`/`Static Check` on unhandled port throw or uncertain/unconfirmed outcome; quarantines all protected leases to `recovery_blocked` in deterministic `leaseId ASC` order and drives stranded tasks to `Blocked` (`recoverable: false`).
- **`R1` (`recoverCrashedWorker`):** Confirms dead PID + zero active Unity/Git + clean worktree before transitioning to `Blocked` and clearing `recovery_blocked` leases; retains `recovery_blocked` on unknown liveness or dirty worktree; replays idempotently.
- **`R2` (`executePostQuarantineRecovery`, `enforceQuarantineAtBoundary`, `createAsyncQuarantineCancellationHandler`):** Enforces `WF_BASELINE_INVALIDATED` before `Static Check` / commit / `Human Review` promotion; handles Operation B async cancellation failures and timeouts cleanly without undoing Operation A; never treats cancellation delivery as confirmed OS exit; retains `recovery_blocked` while Unity or `git.exe` is active; converges to `Blocked` once dead and clean.
- **`R3` (`recoverCrashedFeatureBranchBootstrap`):** Validates `bootstrap-*` `feature_branch` leases (`taskId = null`), rejects primary-repo branch conflicts, refuses diverged branches (`WT_BOOTSTRAP_BRANCH_DIVERGED`) without resetting or rewriting Git, and idempotently converges absent or matching-origin branches.
- **`R4` (`recoverInterruptedWorktreeHandoff`):** Inspects live `git worktree list --porcelain`, working-tree cleanliness across all involved slots, global concurrency limits, and Unity/Git/PID liveness before releasing `recovery_blocked` handoff leases.
- **`R5` (`recoverFailedTransactionSwap`):** Never manufactures a swap (`manufacturedSwap: false`); reports `swap_already_committed` idempotently when target lease committed; cleans up aborted swap only when dead and clean.
- **`R6` (`reconcileCommittedTaskSha`):** Verifies exact `Task-Id`, `Task-Key`, `Attempt-Id`, `Spec-Revision` commit trailers, expected branch, strict `beforeTaskRef` ancestry, non-quarantined baseline, and active lease fencing; updates `tasks`, `task_runs`, `task_attempts`, and `audit_events` in canonical `T2..T9` order; replays idempotently and refuses conflicting SHAs (`WT_DUPLICATE_COMMIT`) or quarantined baselines (`WF_BASELINE_INVALIDATED`).
- **`R7` (`recoverWithFencedRollback`):** Delegates to approved P4-T04 `FixedWorktreeManager.rollbackFailedTaskUnderFencedLease()`, pre-guards against active Unity/Git processes, forces `Blocked` (`rollbackClean: false`) under quarantined baselines so tasks never become `Ready`, and preserves `Library/` and external `.recovery-diffs/`.
- **Extended `WindowsWorktreeLivenessVerifier`:** Fails closed on unknown PID liveness, live PID without complete PID-reuse identity proof, unreliable Git/Unity probes, or active `git.exe` / shared `$GIT_COMMON_DIR` processes; when PID reuse by an unrelated process is positively proved, avoids killing the unrelated process and still enforces full Unity and Git checks.

---

## 4. Verification Execution Summary

| Command | Result | Details |
|---|---|---|
| `corepack pnpm run typecheck` | **PASS** | `tsc -b --force`, `0` errors |
| `node --test packages/core/test/p4t06-crash-safe-dispatcher-recovery.test.mjs` | **PASS** | `8/8 PASS` (`0` fail, `0` skipped, `9066ms`), covering all `20` required P4-T06 scenarios (`#1`–`#20`) |
| `corepack pnpm run test` | **PASS** | Default `scripts/run-tests.mjs` invocation (unmodified, default `node --test` concurrency): **`130/130 PASS`**, `0` failed, `0` skipped, `0` cancelled (`53184ms`) |
| `git diff --check` | **PASS** | Exit code `0` (zero whitespace/conflict issues) |

---

## 5. Remaining Risks & Explicitly Deferred Scope

1. **Tier B Live PostgreSQL Verification for `P4-T06`:** This execution verified `P4-T06` at Tier A (`130/130 UNIT_CONTRACT_PASS` with real disposable Git repositories and transactional SQL-order/state doubles). Live PostgreSQL concurrent lock-contention testing of `WorkflowRecoveryService` against a disposable PostgreSQL instance was not executed in this pass (Tier B was only required for `P4-T05` Migration `0009`).
2. **Windows Parallel Job Host Timing Sensitivity (Pre-Existing Host Environment Note):** While the full `130/130` default-concurrency `corepack pnpm run test` run passed cleanly on the first run (`0` flakes), the previously disclosed host-level PowerShell startup sensitivity on untouched P4-T04 Job Host tests under extreme Windows CPU contention remains a known host characteristic.
3. **Downstream Runtime Integration (`P4-T07`–`P4-T15`):** Multi-task `Option A` cascade rework (`P4-T07`), runtime workers/pipelines (`P4-T08`–`P4-T12`), and Stage 5 operator recovery CLI commands (`P4-T14`) are intentionally unimplemented and remain **NOT AUTHORIZED**.
