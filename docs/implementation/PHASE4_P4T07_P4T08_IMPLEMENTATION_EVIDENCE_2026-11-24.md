# Phase 4 — `P4-T07` & `P4-T08` Combined Implementation Evidence Report

> **Document Status:** `IMPLEMENTATION EVIDENCE — AWAITING HUMAN SYSTEM OWNER REVIEW (NEITHER TASK APPROVED)`  
> **Execution Date (UTC):** `2026-11-24`  
> **Authorization ID:** `P4-T07-T08-COMBINED-START-001`  
> **Tasks Implemented:**  
> - `P4-T07` — Strict `T6->T7` Option A Cascade Invalidation & Quarantine Interaction (`P4-DEC-002 A`, `P4-DEC-003 A`, `P4-CLOSE-F02`, `P4-CLOSE-V01`)  
> - `P4-T08` — Read-Only Upstream Context & Signatures in `StatelessTaskPacket` (`P4-DEC-001 B`, `P4-DEC-002 A`)  
> **P4-T07 Task Status:** `P4_T07_IMPLEMENTATION_READY_FOR_HUMAN_REVIEW`  
> **P4-T08 Task Status:** `P4_T08_IMPLEMENTATION_READY_FOR_HUMAN_REVIEW`  
> **Combined Verdict:** `P4_T07_T08_COMBINED_READY_FOR_HUMAN_REVIEW`  
> **Verification Tier Executed:** Tier A (`UNIT_CONTRACT_PASS`: **`139/139 PASS`**, `0` failed, `0` skipped, `0` cancelled; `tsc -b --force` `0` errors; `git diff --check` exit `0`)  
> **P4-T07 Tier B PostgreSQL Status:** `BLOCKED_NOT_AUTHORIZED`  
> **Governance Boundary:** **STOPPED AT HUMAN SYSTEM OWNER REVIEW.** Neither `P4-T07` nor `P4-T08` is approved until explicit Human System Owner sign-off. `P4-T09`–`P4-T15`, Stage 5 CLI (`P4-T14`), Tier B PostgreSQL execution, persistent DB deployment, production Unity/Android/iOS/LLM runs, and Git commit/push remain **NOT AUTHORIZED**.

---

## A. Authorization & Repository Baseline

- **Branch:** `main`
- **HEAD:** `3256f2dd1950d49876d9de2c0b33446d6f1c3b6f` (clean committed baseline incorporating approved `P4-T01`–`P4-T06` and [PHASE4_P4T06_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T06_HUMAN_APPROVAL_2026-11-24_APPROVED.md))
- **`git diff --check`:** Exit `0`
- **Prior Approved Components Preserved Byte-for-Byte:**
  - `P4-T04`: **`9/9`** approved files unchanged (exact SHA-256 match).
  - `P4-T05`: **`13/15`** protected files unchanged (including `migrations/0009_spec_revision_source_baselines.sql` = `FD60A913BA78AAB9E5A5D372FF7A2823B8FC93B2CE8289560ACC086AEC9ACD60`), with **`2/15`** explicitly authorized shared-contract extensions documented in Section F.
  - `P4-T06`: **`6/6`** approved files unchanged (including `packages/core/src/index.ts` = `6A00E37E5F718EDFCFE8F3BE9EB31485947B1F0FA987FE60A31CE8EB537B2620`).
  - Approved Architecture, Backlog, Owner Decisions, and historical approval records: unchanged.

---

## B. `P4-T07` Implementation Summary

- **New & Modified Files:**
  - `packages/core/src/workflow/cascade-rework.ts` (added, `SHA-256: 56180CD5184E9FE4018E408CCEDA76CBB051308397A7466B8D7465DD8B3EBF8A`) — deterministic 0-LLM `computeCascadeImpactFingerprint`, `findLogicalDagDescendants`, `inspectGitCommitAncestryPreTx`, and `buildCascadeImpactPreview`.
  - `packages/core/src/workflow/engine.ts` (modified, `SHA-256: 3B95C699018CBC77EF49C10EC4F5EEB591F8012FDBED93E18590A13F69BEB4F3`) — added read-only `previewCascadeReworkImpact`, upgraded `rejectTaskForRework` to full two-stage `P4-DEC-003 Option A` cascade invalidation, enforced `WF_BASELINE_INVALIDATED` quarantine checks on `approveTaskInHumanReview` & `rejectTaskForRework`, and enforced exact/conflicting idempotency replay (`WF_REVIEW_CONFLICTING_DECISION`) across `approveTaskInHumanReview`, `rejectTaskForRework`, and `blockTaskInHumanReview`.
  - `packages/core/src/workflow/types.ts` (modified, `SHA-256: BD4302838B4BA78A7DE5867B5A787087C7AB6EBF4CFB5DCF20C03B5CA9BC0D00`) — added cascade impact preview & invalidation interfaces and backward-compatible optional fields on review inputs/results.
  - `packages/core/src/repositories/types.ts` (`SHA-256: 16942077CD04F607512CFC2A6ACB2CDCEDAF9E8C7C5FE1172E8978C55ABFA4D6`) & `packages/core/src/repositories/tasks.ts` (`SHA-256: 0A91C0BB145A6DE62E0EF8302992283F52E538B351932A62A463EAACDEB024F9`) — added optional `auditPayloadExtra` on `RecordReworkReviewAndAttemptInput` so `review.rework_attempt_created` durably records `impact_fingerprint`, `contaminated_task_ids`, and `cascade_applied`.
  - `packages/core/src/workflow/errors.ts` & `packages/core/src/workflow/index.ts` — explicitly authorized additive shared-contract extensions (Section F).
  - `packages/core/test/p4t07-option-a-cascade-quarantine.test.mjs` (added, `SHA-256: 05BD3303D408D0169176E70016E5313A01F8BBC6C698972589D2FA8016E48D20`).
- **Behavior Verified:**
  - Stage 1 dry-run (`previewCascadeReworkImpact`) performs zero DB/Git mutations, discovers both transitive logical DAG descendants and DAG-independent Git ancestry descendants via approved `P4-T05` `findGitAncestryDescendants()`, excludes unaffected tasks, and produces canonical SHA-256 `impactFingerprint`.
  - Unconfirmed cascade fails closed (`WF_CASCADE_CONFIRMATION_REQUIRED`) before any Tier 6 writes; wrong or stale/drifted fingerprints fail closed (`WF_CASCADE_FINGERPRINT_MISMATCH`) before any Tier 6 writes.
  - Confirmed Option A execution persists strictly **ONE** human `review_actions (decision = 'rework')` on task `U` (zero fabricated descendant `review_actions`), creates the linked rework `task_attempts` on `U`, transitions contaminated non-terminal descendants (`Ready`/`Human Review`/`Failed`) to terminal `Blocked` with `task.invalidated_by_upstream_rework` audit events, fails closed on contaminated `Running`/`Static Check`/`Completed` tasks, preserves `ALLOWED_TASK_TRANSITIONS.Blocked = []` and `Completed = []`, and never rewrites Git history.

---

## C. `P4-T07` Transaction Safety & Lock Ordering

- **Canonical Ascending Lock Order Verified:** `T2 features(S) -> T3 spec_revisions(S) -> T4a spec_approvals(S) -> T4b spec_revision_source_baselines(S) -> T5 tasks[all rev tasks ORDER BY id ASC](U) -> T6 task_runs/task_attempts/review_actions + writes -> T7 resource_leases[target + contaminated + feature_branch ORDER BY id ASC](S) -> T9 audit_events(I)`.
- **3-Phase External-I/O Separation:** All Git commit ancestry inspections execute strictly outside PostgreSQL transactions; concurrent uninspected commits discovered inside the locked transaction fail closed (`WF_CASCADE_FINGERPRINT_MISMATCH`).
- **Atomic Tier 7 Rollback:** Any `active` or `recovery_blocked` lease on task `U`, any contaminated descendant, or `feature_branch` throws `WF_ACTIVE_LEASE_CONFLICT` inside the single atomic transaction, rolling back all provisional Tier 6 writes (`review_actions`, rework `task_attempts`, task `Blocked` updates) with zero committed partial state and untouched leases.
- **Exact Idempotency & Conflict Protection:** Identical replay returns `idempotentReplay: true` with zero extra writes; conflicting reuse of `reviewIdempotencyKey` (different feedback, actor, decision, or `impactFingerprint`) fails closed (`WF_REVIEW_CONFLICTING_DECISION`).

---

## D. `P4-T08` Implementation Summary

- **New & Modified Files:**
  - `packages/core/src/context/upstream-context.ts` (added, `SHA-256: 46750F390AC776EF028D57572B0013A229DAECC4553EA173D56A85F4FD1FEB85`) — deterministic 0-LLM `buildVerifiedUpstreamContext` backed by approved `P4-T05` `evaluateEffectiveSourceLineage()`.
  - `packages/core/src/context/errors.ts`, `packages/core/src/context/types.ts`, `packages/core/src/context/index.ts`, `packages/core/src/context/packet-builder.ts`, and `packages/worker/src/prompts/prefix-composer.ts` — authorized backward-compatible shared-interface extensions (Section F).
  - `packages/core/test/p4t08-upstream-context-signatures.test.mjs` (added, `SHA-256: 07BD70CA9CCF74A2E3C138A772D9C86BAC5F6EA87590934A676996C733C5FE4E`).
  - `packages/worker/test/p4t08-upstream-prompt-safety.test.mjs` (added, `SHA-256: 0743D9304250B3FF420E264A8F5FD504E7F7C67A3F542ED39C01855411498575`).
- **Behavior Verified:**
  - Builds bounded, hash-verified, read-only `StatelessTaskPacket.upstreamContext` strictly from direct DAG upstreams on the active immutable spec revision with verified non-quarantined A2 baseline (`VERIFIED_CLEAN_BASELINE` or `VERIFIED_REMEDIATED_BASELINE`) and valid `evaluateEffectiveSourceLineage()` (supporting post-remediation attempts while rejecting missing/quarantined baselines, superseded revisions, permanently rejected/invalidated attempts, and unaccounted commits).
  - Extracts deterministic C# and `.asmdef` signatures (`namespace`, `interface`, `class`, `struct`, `enum`, public methods/properties) without compiling/executing source or dumping raw files.
  - Preserves 100% single-task backward compatibility when `input.upstreamContext` is omitted.

---

## E. `P4-T08` Security & Isolation Guarantees

- **Strict Read/Write Scope Isolation (`allowedPaths === task.scope`):** Upstream paths and `read_only_scope` are NEVER merged into `StatelessTaskPacket.allowedPaths`; verified end-to-end with `ScopeDiffGuardrails.evaluateWorktreeChanges()` rejecting edits to upstream read-only files outside `task.scope`.
- **Mandatory File & Secret Exclusions:** Excludes `.unity`, `.prefab`, `.meta` (ADR-08), `.env*`, keystores/private keys, symlinks/junctions/escapes, and binary files; rejects tampered upstream files via SHA-256 hash verification.
- **Strict Byte-Budget Enforcement (`maxUpstreamContextBytes`):** Fails closed if missing or invalid (zero unlimited fallback); measures actual serialized UTF-8 byte length; deterministically includes complete entries/files (`taskKey ASC`, `path ASC`) with zero partial/malformed signature records and accurate `truncated` / `omittedTaskIds` / `omittedFilePaths` diagnostics.
- **Secret & Prompt-Injection Safety:** Enforces `assertNoSecretsInPromptPayload` on upstream sources, assembled `StatelessTaskPacket`, and final serialized Codex & Antigravity `fullPrompt` payloads; wraps rendered upstream context inside `<untrusted_upstream_context read_only="true" writable="false">` with closing-tag breakout neutralization (`[escaped_tag]`).

---

## F. Explicitly Authorized Shared-Contract Extensions (Before / After SHA-256)

| File | Original Approving Task | Before SHA-256 | After SHA-256 | Reason & Compatibility |
|---|---|---|---|---|
| `packages/core/src/workflow/errors.ts` | `P4-T05` *(Auth Phase 1 File A)* | `3F6842C550F04FAFE986183420ED56E93C510C18F28B025C4B09C5578C23842F` | `0E3F05BBF09D8DA51657EF66B12988FD432E92F342D7C7C529F13CF3A0797E01` | Additive `WF_CASCADE_CONFIRMATION_REQUIRED`, `WF_CASCADE_FINGERPRINT_MISMATCH`, `WF_REVIEW_CONFLICTING_DECISION` codes + optional `WorkflowErrorDetails` cascade fields. 100% backward compatible. |
| `packages/core/src/workflow/index.ts` | `P4-T05` *(Auth Phase 1 File B)* | `75237413B1E871E38C2B233DC11D1F28D0DB62046E966A54E939885D93C603C5` | `A50A1C5E036CC9AA90CE169C075D279F332B10AFA7ED98BB4B47633E029FD053` | Strictly additive named exports for implemented `P4-T07` cascade rework types & helpers. 100% backward compatible. |
| `packages/core/src/context/errors.ts` | Pre-Phase 4 (`FCT-P0-09`) *(Auth Phase 4)* | `103C393D0D4B277B7F792C4CE64AED817D79FA492728F9AA0624A0D0EF4956A0` | `29607535B07CAB166EBEFEDFF0D25D699C56DFE9BA9354562186A0590BE595FA` | Additive `CTX_UPSTREAM_CONTEXT_INVALID`, `CTX_UPSTREAM_BASELINE_INVALID`, `CTX_UPSTREAM_LINEAGE_INVALID` codes + optional diagnostic details. |
| `packages/core/src/context/types.ts` | Pre-Phase 4 (`FCT-P0-09`) *(Auth Phase 4)* | `A24A465F9B99C9B8EF710CB62D31C8D1759AC32995C597A08291794FE7B48BE7` | `9F62C64D05A18364D916A48469B90984DF696892A7365E1ED250463B974C747D` | Additive `UpstreamTaskContextPacket` / `BuildUpstreamContextRequest` types and optional `upstreamContext` fields on `StatelessTaskPacket` & `BuildTaskPacketInput`. |
| `packages/core/src/context/index.ts` | Pre-Phase 4 (`FCT-P0-09`) *(Auth Phase 4)* | `B795FC29F3F162F9C812FC827AFC3B0FEED2C4322B3E8A27F5594F429CA6805D` | `1A299A03A7A9593B12B93B69350C07902F65DFBBFCCD0782BF9EC85DA8D153CE` | Strictly additive named exports for `buildVerifiedUpstreamContext` and `P4-T08` types. |
| `packages/core/src/context/packet-builder.ts` | Pre-Phase 4 (`FCT-P0-09`) *(Auth Phase 4)* | `4070DF96FF16C49CE7D7B767358C5C0B7F5F044D0C3295CF752BB9E16EC9F08E` | `73106C2D522E5C7740EC2416E8B6C2D511119F1B29C7268A8F3BEA6CFCA80344` | Optional `upstreamContext` assembly while preserving `allowedPaths === task.scope` and single-task compatibility. |
| `packages/worker/src/prompts/prefix-composer.ts` | Pre-Phase 4 (`FCT-P1-07`) *(Auth Phase 4)* | `CF72033152F9425A8658CC4B8E2123E2B9CDD78432721C2B10FD090F9CE83864` | `5D19ACBB7D6B790D39C022845C9CA2CFC32A9C7608B7303871067CCBF50AF5A1` | Fenced `<untrusted_upstream_context read_only="true" writable="false">` rendering, tag-breakout neutralization, and final-payload `assertNoSecretsInPromptPayload`. |

---

## G. Verification Results (Tier A Only)

| Check | Command | Configuration | Result |
|---|---|---|---|
| TypeScript Build | `corepack pnpm run typecheck` | `tsc -b --force` | **PASS** (`0` errors) |
| P4-T07 Tier A Suite | `p4t07-option-a-cascade-quarantine.test.mjs` | Included in full run | **PASS** (`5/5 PASS`, `0` fail, `0` skipped) |
| P4-T08 Tier A Suite | `p4t08-upstream-context-signatures.test.mjs` + `p4t08-upstream-prompt-safety.test.mjs` | Included in full run | **PASS** (`4/4 PASS`, `0` fail, `0` skipped) |
| Full Tier A Regression | `corepack pnpm run test` | Unmodified `scripts/run-tests.mjs` (default concurrency) | **PASS** (**`139/139 PASS`**, `0` fail, `0` skipped, `0` cancelled, `47520ms`) |
| Diff Hygiene | `git diff --check` | Standard | **PASS** (exit `0`) |

---

## H. Deferred Dependencies & Unverified Tiers

1. **`P4-T07` Tier B Live PostgreSQL Verification (`BLOCKED_NOT_AUTHORIZED`):** Multi-task Option A cascade rollback under real PostgreSQL `T6 -> T7` holding-lease conflicts and concurrent `approveTaskInHumanReview` / quarantine serialization remain unexecuted against live PostgreSQL until separately authorized.
2. **Downstream Phase 4 Tasks (`P4-T09`–`P4-T15`, `NOT AUTHORIZED`):** Persistent A2 baseline-bound `TaskOutputManifest` (`P4-T09`), asset/scene/iOS parity (`P4-T10`), `FeatureWorkflowRunner` orchestration (`P4-T11`), provider preflight (`P4-T12`), status view (`P4-T13`), and Stage 5 advanced CLI (`P4-T14`) remain intentionally unimplemented.

---

## I. Human Review Recommendation

- **P4-T07 Status:** `P4_T07_IMPLEMENTATION_READY_FOR_HUMAN_REVIEW`
- **P4-T08 Status:** `P4_T08_IMPLEMENTATION_READY_FOR_HUMAN_REVIEW`
- **Combined Verdict:** `P4_T07_T08_COMBINED_READY_FOR_HUMAN_REVIEW`
- Zero blocking P0/P1 defects remain at Tier A; all `139/139` Tier A tests pass cleanly with zero flakes and zero unauthorized changes to protected `P4-T04`, `P4-T05` (13/15), `P4-T06`, or Migration `0009` files. **STOPPED AT HUMAN SYSTEM OWNER REVIEW.**
