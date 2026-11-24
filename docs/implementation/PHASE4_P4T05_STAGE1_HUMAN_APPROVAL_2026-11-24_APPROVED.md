# Phase 4 — `P4-T05` Stage 1 Formal Human Approval Record (`Tier A / Non-Migration Scope`)

> **Document Status:** `APPROVED — Human System Owner Governance Record`  
> **Approval Date (UTC):** `2026-11-24`  
> **Approval Authority:** Human System Owner  
> **Authorization ID:** `P4-T05-FULL-COMPLETION-AUTHORIZATION-001`  
> **Formal Decision (Decision A):** **`P4-T05 STAGE 1 APPROVED — TIER A / NON-MIGRATION SCOPE`**  
> **Independent Audit Verdict:** **`P4_T05_STAGE1_SAFETY_REAUDIT_002_PASS`**  
> **Repository Baseline Verified:** Branch `main`, HEAD `f39e8c7037a65803b0aa3a8fbcbf11de7db63ceb` *(clean `git diff --check`; `migrations/` strictly `0001`–`0008`; zero post-audit source drift)*  
> **Prior Governance Records (Preserved Unchanged):**  
> - [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](../architecture/PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)  
> - [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](../architecture/PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md)  
> - [PHASE4_GATE2_STAGE1_AUTHORIZATION_RECORD_2026-11-23_APPROVED.md](PHASE4_GATE2_STAGE1_AUTHORIZATION_RECORD_2026-11-23_APPROVED.md)  
> - [PHASE4_GATE2_STAGE1_P4T02_APPROVAL_P4T03_AUTHORIZATION_RECORD_2026-11-23_APPROVED.md](PHASE4_GATE2_STAGE1_P4T02_APPROVAL_P4T03_AUTHORIZATION_RECORD_2026-11-23_APPROVED.md)  
> - [PHASE4_GATE2_STAGE2_P4T03_APPROVAL_P4T04_AUTHORIZATION_RECORD_2026-11-23_APPROVED.md](PHASE4_GATE2_STAGE2_P4T03_APPROVAL_P4T04_AUTHORIZATION_RECORD_2026-11-23_APPROVED.md)  
> - [PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md](PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md) *(preserved untouched; not retroactively rewritten)*

---

## 1. Formal Stage 1 Approval Scope & Evidence Classification

- **Approved Scope:** **`P4-T05 Stage 1 — Tier A / Non-Migration Scope ONLY`** (Source baseline repository targeting approved A2 contract, universal baseline verification across all 8 verdicts, effective source lineage evaluation, decoupled emergency quarantine core, and minimal human baseline & quarantine CLI).
- **Accepted Verification Classification at Stage 1 Approval:** **`UNIT_CONTRACT_PASS` (Tier A ONLY)**
  - `corepack pnpm run typecheck` (`tsc -b --force`): **PASS (`0` errors)**
  - `corepack pnpm run test`: **`121/121 PASS`** (`0` failed, `0` skipped, `0` cancelled = `107` pre-P4-T05 + `6` initial P4-T05 Stage 1 + `8` `P4-T05-STAGE1-SAFETY-REPAIR-001` tests)
  - `git diff --check`: **PASS**
- **Explicit Tier B Disclaimer:** This Stage 1 approval does **NOT** claim that Migration `0009` SQL authoring, disposable PostgreSQL application, or Tier B real PostgreSQL integration verification (`P4-CLOSE-V01` scenarios `#100`–`#104`) were already completed at the time of Stage 1 approval. All real PostgreSQL DDL, FK, `UNIQUE`, `CHECK`, trigger, lock-blocking, and rollback guarantees remain deferred to separately authorized Phases 2–4 (`MIGRATION-0009-CREATE-001`, `P4-T05-POSTGRESQL-DISPOSABLE-TEST-DB-001`, `P4-T05-TIERB-POSTGRESQL-001`).
- **Actor Authority Boundary Disclosure:** Local CLI `--actor` enforcement strictly operates under **`trusted_local_cli_unauthenticated`** (denylist guard against automated/AI actors, persisted in `audit_events.payload_json.actor_auth_boundary` and surfaced in CLI text/JSON outputs); it does **not** represent cryptographic or OS-level operator authentication.

---

## 2. Repository Baseline, Inventory Reconciliation & File SHA-256 Digests

- **Branch:** `main`
- **HEAD:** `f39e8c7037a65803b0aa3a8fbcbf11de7db63ceb`
- **Git Tracking Status at Stage 1 Approval Pre-Check:**
  - `15` modified tracked files (`9` approved `P4-T04` files + `6` `P4-T05 Stage 1` tracked files).
  - `6` untracked files (`5` `P4-T05 Stage 1` source/test files + `1` untracked `P4-T04` approval/Stage 1 authorization record).
  - `migrations/`: strictly `0001`–`0008` (`0009` absent).
- **Mandatory Inventory Reconciliation (`database.ts` & `lock-order.ts`):**
  - `packages/core/src/repositories/database.ts` and `packages/core/src/repositories/lock-order.ts` are **clean and unmodified in the working tree** relative to `HEAD f39e8c7037a65803b0aa3a8fbcbf11de7db63ceb` (both were committed previously in `9d92a6a06dc3072e0f59ce9c99996731acd31e20` during `P4-T02`).
  - `P4-T05 Stage 1` consumes their existing `withReadOnlySnapshotTransaction()`, `runReadOnlySnapshotOrFallback()`, `runPureDbTransaction()`, and `runEmergencyBaselineQuarantineTransaction()` primitives without modifying either file.
  - All `11` `P4-T05 Stage 1` source/test files (`6` modified tracked + `5` untracked) were audited line-by-line in `P4-T05-STAGE1-SAFETY-REAUDIT-002` with zero post-audit modifications.

### Approved `P4-T05 Stage 1` File Inventory & SHA-256 Hashes

| File | Git Status | SHA-256 |
|---|---|---|
| `apps/cli/src/args.ts` | Modified tracked | `A9185FE1805F9FF26C6DCBCB29C486D48200BF96B16A94B773028893B3A20127` |
| `apps/cli/src/commands.ts` | Modified tracked | `F0882F7044CA237047BC31EAC62DDE1592D2EC0A548A04E27ECB7B312B099556` |
| `apps/cli/src/index.ts` | Modified tracked | `52A04359988F8A787BF273847CEA805450959C03E243485CF3FD006E95331B46` |
| `packages/core/src/repositories/index.ts` | Modified tracked | `7A42012632B8194288380AB959AEB64BC2771B1FD9D18656F46FECC19BFA20DB` |
| `packages/core/src/workflow/errors.ts` | Modified tracked | `3F6842C550F04FAFE986183420ED56E93C510C18F28B025C4B09C5578C23842F` |
| `packages/core/src/workflow/index.ts` | Modified tracked | `75237413B1E871E38C2B233DC11D1F28D0DB62046E966A54E939885D93C603C5` |
| `packages/core/src/repositories/source-baselines.ts` | Untracked | `C9AE7A07E9451C84C286AFB9A9DEE1BB468343B0736789AA7E0F3F4F615AC0FB` |
| `packages/core/src/workflow/source-baseline.ts` | Untracked | `99ABE700A47674EA816A6E2A07020783A3D52321A5BFF67DD3329BB139F71774` |
| `packages/core/test/p4t05-source-baseline-quarantine-lineage.test.mjs` | Untracked | `AAA4B69AAD4E7A183B2F08885B5D3CDDC87F6BA0C9A920B91AD374F2AC5C16D8` |
| `packages/core/test/p4t05-stage1-safety-repair-001.test.mjs` | Untracked | `48DE7ECF40804585E89E9E6E44A249E1AAECADF227E21C0F1594204FEEE3ECAB` |
| `apps/cli/test/p4t05-minimal-baseline-cli.test.mjs` | Untracked | `511E2C31B16D1D69CFD9E03915550727AB06BB1277BCDF8D42171F1410D14300` |

### Consumed Unmodified `P4-T02` Infrastructure Files (Clean at `HEAD f39e8c7037a65803b0aa3a8fbcbf11de7db63ceb`)

| File | Git Status | SHA-256 |
|---|---|---|
| `packages/core/src/repositories/database.ts` | Clean (HEAD) | `0AFCCA8E582476DB7CF8B5C77A2A39EAC1D46ABA64FD640B0B7C7AB68E88FDD8` |
| `packages/core/src/repositories/lock-order.ts` | Clean (HEAD) | `2DC5A96899DDEEE1EA2D8887106D6D0455AF382AD7F3904B20F6F5EE38866E06` |

### Approved `P4-T04` Baseline Preservation (`9/9 EXACT MATCH`)

| P4-T04 Approved File | Verified SHA-256 | Match |
|---|---|---|
| `packages/core/src/worktrees/checkout-inspector.ts` | `88D255DB79158644AC101AAFE3CB3CE927F11918FA30188B83513969F5367519` | EXACT |
| `packages/core/src/worktrees/index.ts` | `30E0B974B8927B667EDA529EC79A5379A0FAF9D6E88BCC9FE33100EDBF7D5690` | EXACT |
| `packages/core/src/worktrees/manager.ts` | `067DDFD92F0FC50B8E35CF8A488D8FAD1944D36E521AC9D2F1289AB59778DA91` | EXACT |
| `packages/core/src/worktrees/recovery-bundle.ts` | `3E11037752CDB6322687A03E4180011F002EE72484F30DC2044984DAC2D81430` | EXACT |
| `packages/core/src/worktrees/supervised-git-runner.ts` | `65113CC6F0F0F9163D81D5546A91F23C62BCE0C30B5D48CACFBF06DDCD1DDC70` | EXACT |
| `packages/core/src/worktrees/types.ts` | `C2073AF4D611A25E48853FD8CD80BF52C0131020000F1F990ACDB6F4C5A48552` | EXACT |
| `packages/core/src/worktrees/win32-job-host.ts` | `F25A0A0553210D21755DA5A5D1CC7404677E0AA32AB4BF666DEBE74FB83816D6` | EXACT |
| `packages/core/test/p4t04-safety-repair-f01-f02-f03.test.mjs` | `45D4ADB5F659AFBFBE1FD7D71030BDF7E3E713B28D491F7E0675B84F1D85FAAA` | EXACT |
| `packages/core/test/p4t04-supervised-fenced-rollback.test.mjs` | `5F62D996F499617680EE2ED3C74373EF5FA1FFFF48777D8137F42DEBB8689CA8` | EXACT |

---

## 3. Closed Audit Findings & Disclosed Non-Blocking Residuals

### Blocking P1 Findings Closed (`6/6 PASS` in `P4-T05-STAGE1-SAFETY-REAUDIT-002`)
1. **`AUDIT-P4T05-01` (Closed):** Fail-closed Git inspection (`merge-base --is-ancestor`, `rev-parse --verify --end-of-options`, `rev-list --reverse`, strict SHA/ref validation, fatal error propagation).
2. **`AUDIT-P4T05-02` (Closed):** Universal 8-verdict baseline verification with fail-closed post-baseline commit accounting and `STALE_BASELINE` precedence.
3. **`AUDIT-P4T05-03` (Closed):** Exact SQLSTATE `42P01` classification restricted to `spec_revision_source_baselines` only.
4. **`AUDIT-P4T05-04` (Closed at Stage 1 / Tier A):** Global cross-revision/cross-feature/cross-decision idempotency without foreign Tier 4b locks, plus post-rollback constraint-aware `23505` handling.
5. **`AUDIT-P4T05-05` (Closed):** Effective source lineage verifies target commit/tree via Git, rejects unrecorded targets, preserves truthful `INVALIDATED_BASELINE` / `VERIFIED_REMEDIATED_BASELINE` on invalidated attempts, and blocks `Failed`/`Blocked`/unpassed upstreams.
6. **`AUDIT-P4T05-06` (Closed):** Feature branch binding and pre-Git hash/approval checks, pre-persist branch-HEAD revalidation, single consistent `REPEATABLE READ READ ONLY` snapshot reads, and CLI `--diagnose` rejection of all 11 mutation flags.

### P2 Findings & Append-Only Clarification (`AUDIT-P4T05-07`–`11` & `REAUDIT2-OBS-01`–`05`)
- **`AUDIT-P4T05-07`, `08`, `10`, `11`:** Independently verified **`PASS`**.
- **`AUDIT-P4T05-09` (Append-Only Clarification — Preserving Prior Record Untouched):** Line 71 of untouched [PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md](PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md) listed 7 baseline verdicts and omitted the eighth verdict, **`STALE_BASELINE`**, required by Architecture v1.0 Section 6.3. This append-only record confirms that all **8** verdicts (`VERIFIED_CLEAN_BASELINE`, `VERIFIED_REMEDIATED_BASELINE`, `UNVERIFIED_BASELINE`, `STALE_BASELINE`, `INVALIDATED_BASELINE`, `CONTAMINATED_BASELINE`, `SOURCE_IDENTITY_MISMATCH`, `STALE_SUPERSEDED_REVISION`) are implemented and verified in `P4-T05 Stage 1`.
- **Non-Blocking Low-Severity P2 Observations (`REAUDIT2-OBS-01`–`05`):** Secondary DB read error masking on post-rollback `23505` fallback (`source-baselines.ts:1369-1373`, fail-closed), `explicitSelfRemediation` check ordering (`source-baseline.ts:758-769`, bounded to same task + higher attempt), bare branch ref vs `refs/heads/<branch>` (`source-baseline.ts:1399`, fail-closed), optional `deps.db` on programmatic service construction (`source-baseline.ts:1221`, production CLI always binds `ctx.db`), and simultaneous `--reason` + `--note` alias precedence (`commands.ts:3134`). None violate fail-closed safety.

---

## 4. Next-Phase Authorization Boundaries (`P4-T05-FULL-COMPLETION-AUTHORIZATION-001`)

| Scope | Authorization Status |
|---|---|
| `P4-T05` Stage 1 (Non-Migration Contracts, Workflow, Lineage & Minimal CLI) | **`APPROVED — TIER A / NON-MIGRATION SCOPE`** (Decision A) |
| `migrations/0009_spec_revision_source_baselines.sql` Creation & Static Validation | **`AUTHORIZED`** (`MIGRATION-0009-CREATE-001`, Decision B) |
| Disposable Local Isolated PostgreSQL Test-DB Application (`0001`–`0009`) | **`AUTHORIZED`** (`P4-T05-POSTGRESQL-DISPOSABLE-TEST-DB-001`, Decision C) |
| Real PostgreSQL Tier B Integration Verification (`P4-CLOSE-V01` `#100`–`#104`) | **`AUTHORIZED`** (`P4-T05-TIERB-POSTGRESQL-001`, Decision D) |
| Full `P4-T05` Final Task Approval | **`PENDING HUMAN REVIEW & INDEPENDENT AUDIT`** |
| Migration `0009` Persistent / Shared / Staging / Production DB Deployment | **`NOT AUTHORIZED`** (Decision E) |
| `P4-T06`–`P4-T15`, `P4-M1` Live E2E, Git Commit / Push / Merge / Deploy | **`NOT AUTHORIZED`** |
