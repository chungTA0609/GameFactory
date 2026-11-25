# Phase 4 — `P4-T07` & `P4-T08` Formal Human Approval & `P4-T09` Implementation Authorization Record

> **Document Status:** `APPROVED — Human System Owner Governance Record`  
> **Approval Date (UTC):** `2026-11-24`  
> **Approval Authority:** Human System Owner  
> **Authorization ID:** `P4-T07-T08-APPROVAL-P4-T09-START-001`  
> **Formal Decision A:** **`P4-T07 APPROVED — TIER A`**  
> **Formal Decision B:** **`P4-T08 APPROVED — TIER A`**  
> **Formal Decision C:** **`P4-T09 FULL IMPLEMENTATION AUTHORIZED — TIER A`**  
> **Formal Decision D:** **`P4-T10–P4-T15 NOT AUTHORIZED`**  
> **Repository Baseline Verified:** Branch `main`, HEAD `3256f2dd1950d49876d9de2c0b33446d6f1c3b6f` *(clean `git diff --check`; zero unreviewed drift across all P4-T04, P4-T05, Migration `0009`, P4-T06, P4-T07, and P4-T08 files)*  
> **Prior Governance & Evidence Records (Preserved Unchanged):**  
> - [PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md](../architecture/PHASE4_FINAL_APPROVAL_RECORD_2026-11-23_APPROVED.md)  
> - [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](../architecture/PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md)  
> - [PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md](PHASE4_GATE2_STAGE2_P4T04_APPROVAL_P4T05_AUTHORIZATION_RECORD_2026-11-24_APPROVED.md)  
> - [PHASE4_P4T05_STAGE1_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T05_STAGE1_HUMAN_APPROVAL_2026-11-24_APPROVED.md)  
> - [PHASE4_P4T05_FULL_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T05_FULL_HUMAN_APPROVAL_2026-11-24_APPROVED.md)  
> - [PHASE4_P4T06_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T06_HUMAN_APPROVAL_2026-11-24_APPROVED.md)  
> - [PHASE4_P4T07_P4T08_IMPLEMENTATION_EVIDENCE_2026-11-24.md](PHASE4_P4T07_P4T08_IMPLEMENTATION_EVIDENCE_2026-11-24.md)

---

## 1. Formal Approval Decisions (`P4-T07 APPROVED — TIER A` & `P4-T08 APPROVED — TIER A`)

- **Decision A — `P4-T07 APPROVED — TIER A`:** Approves the strict `T6 -> T7` Option A cascade invalidation, two-stage canonical SHA-256 `impactFingerprint` preview/confirmation, quarantine interaction (`WF_BASELINE_INVALIDATED` on `approveTaskInHumanReview` and `rejectTaskForRework`), exact/conflicting review idempotency replay (`WF_REVIEW_CONFLICTING_DECISION`), and effective source lineage integration within its verified Tier A scope.
- **Decision B — `P4-T08 APPROVED — TIER A`:** Approves read-only upstream context (`StatelessTaskPacket.upstreamContext`), deterministic C# / `.asmdef` signature extraction, `evaluateEffectiveSourceLineage()` gating, strict `maxUpstreamContextBytes` serialized byte-budget enforcement, ADR-08 `.unity`/`.prefab`/`.meta` exclusion, final-payload `assertNoSecretsInPromptPayload` + `<untrusted_upstream_context>` prompt-injection isolation, and strict `allowedPaths === task.scope` read/write separation within its verified Tier A scope.
- **Verified Evidence Accepted:**
  - `corepack pnpm run typecheck` (`tsc -b --force`): **PASS** (`0` errors).
  - Full Tier A Regression (`corepack pnpm run test`): **`139/139 UNIT_CONTRACT_PASS`** (`0` failed, `0` skipped, `0` cancelled), including `5/5` `P4-T07` tests and `4/4` `P4-T08` tests.
  - `git diff --check`: **PASS** (exit `0`).
  - Baseline integrity: `9/9` approved `P4-T04` files preserved unchanged, `13/15` protected `P4-T05` files (including `migrations/0009_spec_revision_source_baselines.sql`) preserved unchanged, `6/6` approved `P4-T06` files preserved unchanged, plus explicitly authorized shared-contract extensions recorded below.
- **Accepted Limitations & Retained Prohibitions:**
  - Real PostgreSQL **Tier B** verification for `P4-T07` multi-task cascade rollback and concurrency remains separately gated and **unverified** (`BLOCKED_NOT_AUTHORIZED`).
  - No authority is granted to deploy Migration `0009` to any persistent, staging, or production database.

---

## 2. Verified Approved `P4-T07` & `P4-T08` File Inventory & SHA-256 Digests

| Task / Scope | File | SHA-256 |
|---|---|---|
| `P4-T07` *(Auth P4-T05 Ext A)* | `packages/core/src/workflow/errors.ts` *(before: `3F6842C550F04FAFE986183420ED56E93C510C18F28B025C4B09C5578C23842F`)* | `0E3F05BBF09D8DA51657EF66B12988FD432E92F342D7C7C529F13CF3A0797E01` |
| `P4-T07` *(Auth P4-T05 Ext B)* | `packages/core/src/workflow/index.ts` *(before: `75237413B1E871E38C2B233DC11D1F28D0DB62046E966A54E939885D93C603C5`)* | `A50A1C5E036CC9AA90CE169C075D279F332B10AFA7ED98BB4B47633E029FD053` |
| `P4-T07` | `packages/core/src/workflow/types.ts` | `BD4302838B4BA78A7DE5867B5A787087C7AB6EBF4CFB5DCF20C03B5CA9BC0D00` |
| `P4-T07` | `packages/core/src/workflow/cascade-rework.ts` | `56180CD5184E9FE4018E408CCEDA76CBB051308397A7466B8D7465DD8B3EBF8A` |
| `P4-T07` | `packages/core/src/workflow/engine.ts` | `3B95C699018CBC77EF49C10EC4F5EEB591F8012FDBED93E18590A13F69BEB4F3` |
| `P4-T07` | `packages/core/src/repositories/types.ts` | `16942077CD04F607512CFC2A6ACB2CDCEDAF9E8C7C5FE1172E8978C55ABFA4D6` |
| `P4-T07` | `packages/core/src/repositories/tasks.ts` | `0A91C0BB145A6DE62E0EF8302992283F52E538B351932A62A463EAACDEB024F9` |
| `P4-T07` *(Tier A Tests)* | `packages/core/test/p4t07-option-a-cascade-quarantine.test.mjs` | `05BD3303D408D0169176E70016E5313A01F8BBC6C698972589D2FA8016E48D20` |
| `P4-T08` *(Auth Shared Ext)* | `packages/core/src/context/errors.ts` *(before: `103C393D0D4B277B7F792C4CE64AED817D79FA492728F9AA0624A0D0EF4956A0`)* | `29607535B07CAB166EBEFEDFF0D25D699C56DFE9BA9354562186A0590BE595FA` |
| `P4-T08` *(Auth Shared Ext)* | `packages/core/src/context/types.ts` *(before: `A24A465F9B99C9B8EF710CB62D31C8D1759AC32995C597A08291794FE7B48BE7`)* | `9F62C64D05A18364D916A48469B90984DF696892A7365E1ED250463B974C747D` |
| `P4-T08` *(Auth Shared Ext)* | `packages/core/src/context/index.ts` *(before: `B795FC29F3F162F9C812FC827AFC3B0FEED2C4322B3E8A27F5594F429CA6805D`)* | `1A299A03A7A9593B12B93B69350C07902F65DFBBFCCD0782BF9EC85DA8D153CE` |
| `P4-T08` | `packages/core/src/context/upstream-context.ts` | `46750F390AC776EF028D57572B0013A229DAECC4553EA173D56A85F4FD1FEB85` |
| `P4-T08` *(Auth Shared Ext)* | `packages/core/src/context/packet-builder.ts` *(before: `4070DF96FF16C49CE7D7B767358C5C0B7F5F044D0C3295CF752BB9E16EC9F08E`)* | `73106C2D522E5C7740EC2416E8B6C2D511119F1B29C7268A8F3BEA6CFCA80344` |
| `P4-T08` *(Auth Shared Ext)* | `packages/worker/src/prompts/prefix-composer.ts` *(before: `CF72033152F9425A8658CC4B8E2123E2B9CDD78432721C2B10FD090F9CE83864`)* | `5D19ACBB7D6B790D39C022845C9CA2CFC32A9C7608B7303871067CCBF50AF5A1` |
| `P4-T08` *(Tier A Tests)* | `packages/core/test/p4t08-upstream-context-signatures.test.mjs` | `07BD70CA9CCF74A2E3C138A772D9C86BAC5F6EA87590934A676996C733C5FE4E` |
| `P4-T08` *(Tier A Tests)* | `packages/worker/test/p4t08-upstream-prompt-safety.test.mjs` | `0743D9304250B3FF420E264A8F5FD504E7F7C67A3F542ED39C01855411498575` |

---

## 3. Formal `P4-T09` Implementation Authorization & Prohibitions

- **Authorization ID:** `P4-T07-T08-APPROVAL-P4-T09-START-001` (Decisions C & D)
- **Authorized Scope:** **`P4-T09 — A2 Baseline-Bound TaskOutputManifest & Quarantine Release Guards` (Tier A Scope Only)** under `P4-DEC-005 Option A2` and `P4-CLOSE-F02`, including minimum necessary backward-compatible extensions to required shared interfaces.
- **Explicit Prohibitions Retained:** `P4-T10`–`P4-T15`, live PostgreSQL Tier B execution, persistent database migration deployment, production build/signing/LLM execution, modifications to protected `P4-T04`/`P4-T06`/Migration `0009`/Architecture/Backlog files, and Git commit/push remain **NOT AUTHORIZED**.
- **Stop Boundary:** **STOP AT HUMAN SYSTEM OWNER REVIEW** upon completing `P4-T09` Tier A implementation and full Tier A regression.
