# Phase 4 Permanent Verification Matrix — Tier B Verification Addendum (`P4-FINAL-TIERB-VERIFICATION-001`)

- **Date:** `2026-11-25`
- **Authorization ID:** `P4-FINAL-TIERB-VERIFICATION-001`
- **Baseline HEAD:** `3256f2d` (`main`)
- **Base Matrix (Preserved Unchanged):** [PHASE4_104_SCENARIO_VERIFICATION_MATRIX_2026-11-25.md](PHASE4_104_SCENARIO_VERIFICATION_MATRIX_2026-11-25.md) (`SHA-256: B2248E2726BEA3D746972FFBBE61123182C39B853A0BF8DBB7C39F2B9D3DC38C`)
- **Companion Verification Report:** [PHASE4_FINAL_TIERB_VERIFICATION_EVIDENCE_2026-11-25.md](PHASE4_FINAL_TIERB_VERIFICATION_EVIDENCE_2026-11-25.md)
- **PostgreSQL Runtime Verified:** `PostgreSQL 18.6 on x86_64-windows, compiled by msvc-19.44.35229, 64-bit` (disposable isolated loopback cluster `127.0.0.1:57207`, `preExistingPublicTables: 0`, cleaned up cleanly to `POSTGRES_PROCESS_COUNT=0`, `LEFTOVER_TEMP_DIRS=0`)

---

## 1. Updated Summary Totals (`104/104` Scenarios Verified)

| Verification Scope | Documented Items | Executed Result | Evidence Status | Remaining Limitation |
|---|---:|---|---|---|
| **Preserved Phase 3 Permanent Regression Suite** | `36` tests (`36/36`) | `36/36 PASS` | **`UNIT_CONTRACT_PASS`** | Deterministic local contract / disposable Git |
| **Phase 4 Tier A Scenarios (`#1`–`#99`) + `TIERB-P1-25006` Regression Guard** | `99` scenarios (`142` Phase 4 Tier A cases; `178` total Tier A cases) | `99/99 mapped & passing` (**`178/178 PASS`**) | **`UNIT_CONTRACT_PASS`** | Zero live PostgreSQL, Unity, Codex, Antigravity, or release signing |
| **Phase 4 Tier B PostgreSQL Scenarios (`#100`–`#104`)** | `5` scenario groups (**`14` real PG assertions**) | **`5/5 PASS`** (`14/14` assertions PASS, `2089ms`) | **`POSTGRESQL_INTEGRATION_PASS`** | Disposable local PostgreSQL 18.6 only; persistent DB deployment (`GATE-PG-DEPLOY-PERSISTENT`) remains `NOT_AUTHORIZED` |
| **Total Phase 4 Documented Scenarios** | **`104`** | **`99/99` Tier A PASS · `5/5` Tier B PASS (`14/14` PG assertions)** | **`99 UNIT_CONTRACT_PASS` · `5 POSTGRESQL_INTEGRATION_PASS`** | Live `P4-M1` E2E, Unity/Android/iOS builds, production signing, and manual physical-device QA (`ADR-04`) remain deferred / `NOT_AUTHORIZED` |

---

## 2. Tier A Delta Record (`177 -> 178 UNIT_CONTRACT_PASS`)

All `36` Phase 3 regression tests and all `99` Phase 4 Tier A scenarios (`#1`–`#99`) documented in [PHASE4_104_SCENARIO_VERIFICATION_MATRIX_2026-11-25.md](PHASE4_104_SCENARIO_VERIFICATION_MATRIX_2026-11-25.md) were re-executed after the `TIERB-P1-25006` repair in `packages/core/src/workflow/engine.ts` and passed `100%`, plus one new targeted regression test:

| ID | Regression Guard | Tier | Exact Test File | Exact Test Name | Result | Evidence Status |
|---|---|---|---|---|---|---|
| `TIERB-P1-25006` | `WorkflowEngine.previewCascadeReworkImpact` executes zero `FOR SHARE`/`FOR UPDATE` inside `REPEATABLE READ READ ONLY` snapshot (preventing SQLSTATE `25006`) while `assertSpecRevisionApproved` preserves strict `T2 -> T3 -> T4a` `FOR SHARE` locks | A | `packages/core/test/p4t15-tier-a-verification-and-coverage.test.mjs` | `Tier B Repair Regression (SQLSTATE 25006): previewCascadeReworkImpact executes zero FOR SHARE/FOR UPDATE row locks inside REPEATABLE READ READ ONLY snapshot while assertSpecRevisionApproved preserves strict T2->T3->T4a FOR SHARE locks` | PASS (`2.98ms`) | **`UNIT_CONTRACT_PASS`** |

---

## 3. Updated Tier B Isolated Local PostgreSQL Verification Matrix (`#100`–`#104`, `14/14` Real PG Assertions)

Supersedes Section 3.8 (`BLOCKED_NOT_AUTHORIZED`) of `PHASE4_104_SCENARIO_VERIFICATION_MATRIX_2026-11-25.md` upon authorized execution under `P4-FINAL-TIERB-VERIFICATION-001`:

| Scenario ID | Architecture §16.1 Real PostgreSQL Assertions Proven | Tier | Harness & Integration Test File | Exact Executed Test Name | Execution Result | Evidence Status |
|---:|---|---|---|---|---|---|
| **100** | **Assertions 1–7:** (1) `0001`–`0009` applied on disposable primary DB & `0001`–`0008` on `no0009` DB (`42P01` -> `WF_BASELINE_SCHEMA_UNAVAILABLE`); (2) composite FKs `fk_source_baselines_exact_revision` (`uq_spec_revisions_id_rev_hash`) & `fk_source_baselines_feature_revision` (`uq_spec_revisions_feature_id_pair`) verified in `pg_constraint` (`convalidated=true`) + runtime `23503`/`23514`; (3) `UNIQUE(spec_revision_id)` (`23505`); (4) `UNIQUE(idempotency_key)` (`23505`); (5) `chk_source_baselines_human_actor` (`codex`/`antigravity`/`bot`/`system` -> `23514`), 40-hex commit/tree `CHECK`s & remediation summary `CHECK` (`23514`); (6) `trg_spec_revision_source_baselines_immutable` (`55000` on `UPDATE`/`DELETE`); (7) `trg_source_baselines_validate_integrity` (`23514`) & `0006`–`0009` trigger re-entrancy | B | `scripts/run-pg-integration-tests.mjs` -> `packages/core/test-pg/p4t15-tierb-postgresql.integration.mjs` | `Scenario #100 (Assertions 1–7): Real PostgreSQL Migration 0009 DDL, Composite FKs, UNIQUEs, CHECKs, Integrity Trigger (23514), Immutability Trigger (55000) & 0006–0008 Re-entrancy` | PASS (`1065.8ms`) | **`POSTGRESQL_INTEGRATION_PASS`** |
| **101** | **Assertions 8–9:** (8) Audit-only rejection in `audit_events` (`0` baseline rows, exact replay, blocks identical re-proposal `WF_BASELINE_PROPOSAL_ALREADY_REJECTED`) permits corrected submission; (9) Concurrent dual approvals over 2 real PG connection pools serialize cleanly to strictly `1` row (`1` winner, `1` `WF_BASELINE_ALREADY_VERIFIED`) + exact replay (`idempotentReplay: true`) & conflict fail-closed (`WF_BASELINE_CONFLICTING_DECISION`) | B | `scripts/run-pg-integration-tests.mjs` -> `packages/core/test-pg/p4t15-tierb-postgresql.integration.mjs` | `Scenario #101 (Assertions 8–9): Rejected Proposal Preserves UNIQUE(spec_revision_id), Corrected Submission, Concurrent Dual Baseline Approvals & Exact Replay` | PASS (`109.4ms`) | **`POSTGRESQL_INTEGRATION_PASS`** |
| **102** | **Assertion 10:** Production `P4-T07` multi-task (`T01 -> T02`) `WorkflowEngine.rejectTaskForRework` Tier 6 `review_actions` + `task_attempts` INSERTs + cascade `Blocked` UPDATEs roll back atomically to `0` committed rows on real Tier 7 active `unity_editor` slot-lease and `feature_branch`-lease conflicts (`WF_ACTIVE_LEASE_CONFLICT`), and commit cleanly with exact 10-field replay after lease release | B | `scripts/run-pg-integration-tests.mjs` -> `packages/core/test-pg/p4t15-tierb-postgresql.integration.mjs` | `Scenario #102 (Assertion 10): Production P4-T07 Multi-Task rejectTaskForRework Tier 6 Writes Atomically Roll Back to 0 Rows on Real Tier 7 Slot & feature_branch Lease Conflicts` | PASS (`128.4ms`) | **`POSTGRESQL_INTEGRATION_PASS`** |
| **103** | **Assertions 11 & 13:** (11) Real two-connection `approveSpecRevision` vs `startClaimedTask` row-lock serialization (`0` deadlocks); (13) Short-tx `quarantineSourceBaseline` (`T2..T4b -> T9`) commits immediately while active worker holds `FOR UPDATE` on `T7` `resource_leases`, preserving active lease rows & fencing tokens untouched | B | `scripts/run-pg-integration-tests.mjs` -> `packages/core/test-pg/p4t15-tierb-postgresql.integration.mjs` | `Scenario #103 (Assertions 11 & 13): Real Two-Connection approveSpecRevision vs startClaimedTask Serialization & Short-Tx Quarantine While Active Worker Holds T7 Leases` | PASS (`66.3ms`) | **`POSTGRESQL_INTEGRATION_PASS`** |
| **104** | **Assertions 12 & 14:** (12) Real PostgreSQL `SET LOCAL lock_timeout` (`55P03`) bounded retry exhaustion + atomic rollback (`0` rows) & retry recovery (`1` row), plus real two-connection deadlock (`40P01`) atomic victim rollback & bounded retry recovery (`COUNT(*) = 1` per marker); (14) Referential integrity (`0` orphaned baselines), zero partial commits & strict evidence taxonomy separation | B | `scripts/run-pg-integration-tests.mjs` -> `packages/core/test-pg/p4t15-tierb-postgresql.integration.mjs` | `Scenario #104 (Assertions 12 & 14): Real PostgreSQL lock_timeout (55P03), Deadlock (40P01) Bounded Retries, Atomic Rollback & Strict Evidence Taxonomy` | PASS (`498.8ms`) | **`POSTGRESQL_INTEGRATION_PASS`** |
