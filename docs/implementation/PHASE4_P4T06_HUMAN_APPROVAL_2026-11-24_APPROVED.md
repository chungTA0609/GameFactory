# Phase 4 — `P4-T06` Formal Human Approval & `P4-T07` Implementation Authorization Record

> **Document Status:** `APPROVED — Human System Owner Governance Record`  
> **Approval Date (UTC):** `2026-11-24`  
> **Approval Authority:** Human System Owner  
> **Authorization ID:** `P4-T06-APPROVAL-P4-T07-START-001`  
> **Formal Decision A:** **`P4-T06 APPROVED — TIER A SCOPE`**  
> **Formal Decision B:** **`P4-T07 FULL IMPLEMENTATION AUTHORIZED — TIER A`**  
> **Formal Decision C:** **`P4-T07 TIER B NOT YET AUTHORIZED`**  
> **Formal Decision D:** **`P4-T08–P4-T15 NOT AUTHORIZED`**  
> **Repository Baseline Verified:** Branch `main`, HEAD `f39e8c7037a65803b0aa3a8fbcbf11de7db63ceb` *(clean `git diff --check`; zero post-verification drift across all P4-T04, P4-T05, Migration `0009`, and P4-T06 files)*  
> **Prior Governance & Evidence Records (Preserved Unchanged):**  
> - [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](../architecture/PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)  
> - [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](../architecture/PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md)  
> - [PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md](PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md)  
> - [PHASE4_P4T05_STAGE1_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T05_STAGE1_HUMAN_APPROVAL_2026-11-24_APPROVED.md)  
> - [PHASE4_P4T05_FULL_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T05_FULL_HUMAN_APPROVAL_2026-11-24_APPROVED.md)  
> - [PHASE4_P4T06_IMPLEMENTATION_EVIDENCE_2026-11-24.md](PHASE4_P4T06_IMPLEMENTATION_EVIDENCE_2026-11-24.md)

---

## 1. Formal `P4-T06` Tier A Approval Decision (`P4-T06 APPROVED — TIER A SCOPE`)

- **Decision:** **`P4-T06 APPROVED — TIER A SCOPE`** (crash-safe `RuleBasedTaskDispatcher`, deterministic 0-LLM `WorkflowRecoveryService` covering `R1`–`R7`, and extended `WindowsWorktreeLivenessVerifier` for active `git.exe` children & PID-reuse safety).
- **Verified Evidence Accepted:**
  - **Typecheck:** `corepack pnpm run typecheck` (`tsc -b --force`) — `0` errors.
  - **Tier A (`UNIT_CONTRACT_PASS`):** `corepack pnpm run test` — `130/130 PASS` (`0` failed, `0` skipped, `0` cancelled), including `8/8` dedicated `P4-T06` test blocks covering all `20` required crash-safety and recovery scenarios (`#1`–`#20`).
  - **Baseline Integrity:** All `9/9` approved `P4-T04` files, all `15/15` approved `P4-T05` files (including `migrations/0009_spec_revision_source_baselines.sql`), and all `6/6` `P4-T06` implementation/test files verified exact SHA-256 match with `git diff --check` exit `0`.
- **Approved `P4-T06` Capabilities:**
  - Crash-safe `RuleBasedTaskDispatcher` failing closed on unhandled port throws and uncertain/unconfirmed outcomes (quarantining protected leases in `leaseId ASC` order and driving stranded non-terminal tasks to `Blocked` without auto-retry).
  - Deterministic 0-LLM `WorkflowRecoveryService` (`R1`–`R7`) with 3-phase external-I/O separation and canonical `T2 -> T3 -> T4a -> T4b -> T5 -> T6 -> T7 -> T9` locking: crashed worker recovery (`R1`), post-quarantine boundary enforcement & bounded async cancellation recovery (`R2`), crashed feature-branch bootstrap recovery without Git rewrite (`R3`), interrupted worktree handoff recovery (`R4`), failed Tx 2 lease-swap recovery without swap fabrication (`R5`), trailer/ancestry/fencing-verified committed SHA reconciliation (`R6`), and fenced rollback orchestration delegating to approved `P4-T04` machinery while forcing `Blocked` under quarantined baselines (`R7`).
  - Extended `WindowsWorktreeLivenessVerifier` with fail-closed `unknown` PID probing, strict PID-reuse identity verification, and active `git.exe` / shared `$GIT_COMMON_DIR` detection via approved `P4-T04` `WindowsGitProcessDetector`.
- **Explicitly Accepted Limitations & Unverified Behavior:**
  - `P4-T06` recovery and dispatcher crash paths have **Tier A verification only** (`130/130 UNIT_CONTRACT_PASS`).
  - Live PostgreSQL recovery/concurrency behavior remains **unverified** for `P4-T06`.
  - Pre-existing untouched `P4-T04` Windows PowerShell Job Host tests may exhibit timeout sensitivity under extreme CPU contention.

---

## 2. Verified Approved `P4-T06` File Inventory & SHA-256 Digests

*(Verified at `HEAD f39e8c7037a65803b0aa3a8fbcbf11de7db63ceb`, `git diff --check` clean; all `9/9` approved `P4-T04` and `15/15` approved `P4-T05` hashes also verified exact match.)*

| File | Scope | SHA-256 |
|---|---|---|
| `packages/core/src/dispatcher/dispatcher.ts` | Crash-Safe `RuleBasedTaskDispatcher` | `BA3EF64495FA404E2F2A3C6C5E69CC4FF1F45EDD8D53BC9ABBAFA975092057A3` |
| `packages/core/src/dispatcher/types.ts` | Dispatcher Crash-Safety Result Types | `900964EE519C1C807909AF51B631B27B06836F60401A1D614E87C91C49636796` |
| `packages/core/src/worktrees/process-guard.ts` | Extended `WindowsWorktreeLivenessVerifier` | `3FF27259BF924DE154BC6A5139BA69531F7818AE519796A1361B3E5E0C73B5B1` |
| `packages/core/src/workflow/recovery.ts` | Deterministic 0-LLM `WorkflowRecoveryService` (`R1`–`R7`) | `CDEB4AC867A2D87B3F85CE46C1E5B54CFF8AB6EDC61D24CBB024B45703678ACF` |
| `packages/core/src/index.ts` | Core Exports for `P4-T06` | `6A00E37E5F718EDFCFE8F3BE9EB31485947B1F0FA987FE60A31CE8EB537B2620` |
| `packages/core/test/p4t06-crash-safe-dispatcher-recovery.test.mjs` | Deterministic `P4-T06` Tier A Suite (`8` blocks / `20` scenarios) | `024682F9355FC3420F34FAF6E66CCFE1BA53480A4B486307513BC354D4F94E8A` |

---

## 3. Formal `P4-T07` Implementation Authorization & Prohibitions

- **Authorization ID:** `P4-T06-APPROVAL-P4-T07-START-001` (Decisions B, C, D)
- **Authorized Scope:** **`P4-T07 — Strict T6→T7 Option A Cascade Invalidation & Quarantine Interaction` (Tier A Scope Only)** under `P4-DEC-002 Option A`, `P4-DEC-003 Option A`, `P4-CLOSE-F02`, and `P4-CLOSE-V01`.
- **Explicit Prohibitions Retained:**
  - `P4-T07` Tier B live PostgreSQL execution and persistent database migrations are **NOT AUTHORIZED**.
  - `P4-T08`–`P4-T15`, Stage 5 CLI (`P4-T14`), Unity/Android/iOS production builds, production LLM agents, Git commit/push/merge/reset/rebase/stash, and changes to approved Architecture/Backlog documents are **NOT AUTHORIZED**.
  - `P4-T07` remains **NOT APPROVED** until explicit Human System Owner sign-off.
- **Stop Boundary:** **STOP AT HUMAN SYSTEM OWNER REVIEW** upon completing `P4-T07` Tier A implementation and full Tier A regression.
