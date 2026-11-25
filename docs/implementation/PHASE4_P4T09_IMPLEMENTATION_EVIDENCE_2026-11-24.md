# Phase 4 — P4-T09 Implementation Evidence Report (NOT APPROVED)

**Status:** `NOT APPROVED — PENDING HUMAN SYSTEM OWNER REVIEW`  
**Authorization ID:** `P4-T07-T08-APPROVAL-P4-T09-START-001`  
**Date:** `2026-11-24`  
**Repository:** `D:\Coding\AI-Tool\GameFactory`  
**Branch:** `main`  
**HEAD:** `3256f2dd1950d49876d9de2c0b33446d6f1c3b6f`  
**Verification Scope:** `Tier A (UNIT_CONTRACT_PASS)` ONLY — Tier B PostgreSQL, persistent database deployment, production builds, production signing, and Git commit/push were **NOT** executed.

---

## 1. Executive Summary

Under Human System Owner authorization `P4-T07-T08-APPROVAL-P4-T09-START-001`:

1. Formally verified the exact `P4-T07` and `P4-T08` source baseline SHA-256 digests and recorded the append-only Human System Owner approval artifact at `docs/implementation/PHASE4_P4T07_P4T08_HUMAN_APPROVAL_2026-11-24_APPROVED.md`.
2. Implemented `P4-T09` (A2 Baseline-Bound `TaskOutputManifest` & Quarantine Release Guards under `P4-DEC-005 Option A2` and `P4-CLOSE-F02`):
   - Persists A2 baseline-bound `TaskOutputManifest` (`task.output_manifest.recorded`) atomically inside `WorkflowEngine.completeStaticCheckPass` with 3-phase pre-transaction disk/Git verification, Tier 4b baseline/quarantine enforcement, superseded-revision rejection, and exact/conflicting idempotency replay.
   - Adds `ArtifactsReleaseRepository.registerVerifiedNonBuildArtifact` for eligible non-build product outputs (`source_ref`, `asset_ref`, `unity_scene`, `unity_prefab`) preserving `trg_product_artifacts_immutable`, exact idempotency, conflicting duplicate rejection, strict canonical lock order (`T2 -> T3 -> T4a -> T4b -> T5 -> T6 -> T8 -> T9`), on-disk SHA-256 verification, and contamination rejection.
   - Adds central `evaluateArtifactProvenanceValidity()` and `assertArtifactProvenanceValid()` in `packages/core/src/release/provenance.ts`, backed by `P4-T05` `evaluateActiveRevisionSourceBaseline()` and `P4-T07` `evaluateEffectiveSourceLineage()`, enforcing all 12 provenance/quarantine invariants with typed `ReleaseGateErrorCode` codes (`REL_BASELINE_UNVERIFIED`, `REL_BASELINE_INVALIDATED`, `REL_ARTIFACT_CONTAMINATED_BY_REWORK`, `REL_SOURCE_IDENTITY_MISMATCH`, `REL_STALE_SUPERSEDED_REVISION`, `REL_MANIFEST_INVALID`).
   - Enforces A2 baseline + quarantine + rework-contamination guards across build promotion (`recordVerifiedBuildAndArtifact`), release approval (`recordReleaseApproval`, `executeGuardedReleaseApprove`, `handleReleaseApproveCommand`), and 3-phase release signing (`recordSignedArtifactAndSigningEvent`, `executeGuardedReleaseSign`, `handleReleaseSignCommand`), including Phase C post-signing quarantine/contamination rollback of `signing_events(PASS)` & `product_artifacts` and safe temporary-file cleanup via existing `unlinkRegularFileIfIdentityMatches` + `captureRegularFileIdentity`.
3. Added deterministic Tier A regression suite `packages/core/test/p4t09-manifest-provenance-quarantine-release.test.mjs` covering all 28 required scenarios.
4. Executed full Tier A verification (`corepack pnpm run typecheck`, `corepack pnpm run test`, `git diff --check`): **143/143 PASS**, `0` failures, `0` skipped, `git diff --check` exit `0`.

---

## 2. Verification Results

| Check | Command | Result |
| --- | --- | --- |
| TypeScript Build & Typecheck | `corepack pnpm run typecheck` (`tsc -b --force`) | **PASS** (exit `0`) |
| Full Tier A Regression Suite | `corepack pnpm run test` | **143/143 PASS** (`0` fail, `0` skipped, `0` cancelled) |
| P4-T09 New Tier A Tests | `packages/core/test/p4t09-manifest-provenance-quarantine-release.test.mjs` | **4/4 test groups PASS** (all 28 scenarios S1–S28 verified) |
| Diff Whitespace / Patch Integrity | `git diff --check` | **PASS** (exit `0`) |
| Tier B PostgreSQL | Not Authorized | **NOT EXECUTED (`BLOCKED_NOT_AUTHORIZED_TIER_B`)** |
| Production Build / Signing / LLM | Not Authorized | **NOT EXECUTED** |
| P4-T10–P4-T15 | Not Authorized | **NOT STARTED** |

---

## 3. Authorized Shared-Interface Extensions (Before / After SHA-256)

Every modification to an existing tracked file was strictly backward-compatible, additive, and explicitly authorized under Section 11 of `P4-T07-T08-APPROVAL-P4-T09-START-001`:

| File | Before SHA-256 | After SHA-256 | Rationale |
| --- | --- | --- | --- |
| `packages/core/src/release/errors.ts` | `38DEABD5BA39E3EB80F055EE9AC53E4AAAEDAE64119413B7C25C1A6BED2E7BC6` | `B831B13D081A0E981EDD807C65F00E3972D6E8EB495E44501DA603FF4B06D760` | Added typed P4-T09 `ReleaseGateErrorCode` members (`REL_BASELINE_UNVERIFIED`, `REL_BASELINE_INVALIDATED`, `REL_ARTIFACT_CONTAMINATED_BY_REWORK`, `REL_SOURCE_IDENTITY_MISMATCH`, `REL_STALE_SUPERSEDED_REVISION`, `REL_MANIFEST_INVALID`). |
| `packages/core/src/release/index.ts` | `6C701E98E71B711E9C5C0E9F946C78EAF948FBFC5B22984F51AD07DB2F2DA511` | `74786740669498CB22A347FA603640D87CCB2A3D363551C46676DFEE54D7428B` | Re-exported `./provenance.js` (exposing P4-T09 symbols via `@game-factory/core` without modifying protected `packages/core/src/index.ts`). |
| `packages/core/src/workflow/types.ts` | `BD4302838B4BA78A7DE5867B5A787087C7AB6EBF4CFB5DCF20C03B5CA9BC0D00` | `D9377DB943949BAB87B5D9F0F6CD2BB31E47570DD923A080EDCE288D0825EDA8` | Added optional `outputManifest` input (`CompleteStaticCheckPassOutputManifestInput`, `TaskOutputManifestEntryInput`) and optional `outputManifestEvent` / `outputManifestIdempotentReplay` fields on `CompleteStaticCheckPassResult`. |
| `packages/core/src/workflow/index.ts` | `A50A1C5E036CC9AA90CE169C075D279F332B10AFA7ED98BB4B47633E029FD053` | `8AF2C2CA20087F8BC6ECADF8BD19FF5547914D92C79BC432AF0BD8E4BFD159A0` | Exported the two additive `TaskOutputManifest` workflow input types. |
| `packages/core/src/workflow/engine.ts` | `3B95C699018CBC77EF49C10EC4F5EEB591F8012FDBED93E18590A13F69BEB4F3` | `395C7529871DBE6BD6A3615B89F932AF4FD87550E8CB08255FEB096C524BD5EB` | Extended `WorkflowEngine.completeStaticCheckPass` to validate and atomically persist A2 baseline-bound `task.output_manifest.recorded` in Tier 9 with pre-tx disk/Git verification, Tier 4b baseline/quarantine enforcement, and exact/conflicting idempotency replay; calls without `outputManifest` retain 100% legacy behavior. |
| `packages/core/src/repositories/artifacts-release.ts` | `1CA7B0211253AAA1DF562F8ECB0E6637732EBDFAB3147629BBFCEC18F1F9FB25` | `136C6EAED7895AFFE16403FFB6F9FE862F5F59012F5DA8659750BD7040391915` | Added `registerVerifiedNonBuildArtifact(...)` (strict canonical `T2 -> T3 -> T4a -> T4b -> T5 -> T6 -> T8 -> T9` locking, immutability & idempotency, contamination rejection) and optional `provenanceValidator` hook on `recordVerifiedBuildAndArtifact`, `recordReleaseApproval`, and `recordSignedArtifactAndSigningEvent`. |
| `apps/cli/src/commands.ts` | `F0882F7044CA237047BC31EAC62DDE1592D2EC0A548A04E27ECB7B312B099556` | `1EA9669D5F2CD17F2C7967C20C1ABF835BF3C8CA8CA7C9317BE2593C2099E63A` | Wired `evaluateArtifactProvenanceValidity` and `createReleaseBaselineTier4bGuardHook` into `handleReleaseApproveCommand` and `handleReleaseSignCommand` (Phase A preflight and Phase C post-signing revalidation + `ReleaseGateError.code` surfacing on rollback). |

---

## 4. New P4-T09 Files (SHA-256)

| File | SHA-256 | Purpose |
| --- | --- | --- |
| `packages/core/src/release/provenance.ts` | `8C86165A1A03B7B0E22D5474EE9F0B0A10668605DA562E21D0F44DA36D3D1B99` | Manifest normalization/on-disk SHA-256 verification, central `evaluateArtifactProvenanceValidity()`, `createReleaseBaselineTier4bGuardHook()`, `executeGuardedReleaseApprove()`, and 3-phase `executeGuardedReleaseSign()`. |
| `packages/core/test/p4t09-manifest-provenance-quarantine-release.test.mjs` | `89C5946A8571B86A00EC3091E56F173696FC9C70109168C9842022EB4EC622AC` | Deterministic Tier A regression tests covering all 28 P4-T09 scenarios (S1–S28). |
| `docs/implementation/PHASE4_P4T07_P4T08_HUMAN_APPROVAL_2026-11-24_APPROVED.md` | `A6CBE8C9B6303E0C8620D00FBC7523E61DC94DE6CC11E733FE2919CB20312CC5` | Append-only Human System Owner formal approval record for P4-T07 and P4-T08 (Tier A). |

---

## 5. Protected Baseline Integrity Verification (Unchanged Byte-for-Byte)

- **P4-T04 (9/9 unchanged):**
  - `packages/core/src/worktrees/checkout-inspector.ts`: `88D255DB79158644AC101AAFE3CB3CE927F11918FA30188B83513969F5367519`
  - `packages/core/src/worktrees/index.ts`: `30E0B974B8927B667EDA529EC79A5379A0FAF9D6E88BCC9FE33100EDBF7D5690`
  - `packages/core/src/worktrees/manager.ts`: `067DDFD92F0FC50B8E35CF8A488D8FAD1944D36E521AC9D2F1289AB59778DA91`
  - `packages/core/src/worktrees/recovery-bundle.ts`: `3E11037752CDB6322687A03E4180011F002EE72484F30DC2044984DAC2D81430`
  - `packages/core/src/worktrees/supervised-git-runner.ts`: `65113CC6F0F0F9163D81D5546A91F23C62BCE0C30B5D48CACFBF06DDCD1DDC70`
  - `packages/core/src/worktrees/types.ts`: `C2073AF4D611A25E48853FD8CD80BF52C0131020000F1F990ACDB6F4C5A48552`
  - `packages/core/src/worktrees/win32-job-host.ts`: `F25A0A0553210D21755DA5A5D1CC7404677E0AA32AB4BF666DEBE74FB83816D6`
  - `packages/core/test/p4t04-safety-repair-f01-f02-f03.test.mjs`: `45D4ADB5F659AFBFBE1FD7D71030BDF7E3E713B28D491F7E0675B84F1D85FAAA`
  - `packages/core/test/p4t04-supervised-fenced-rollback.test.mjs`: `5F62D996F499617680EE2ED3C74373EF5FA1FFFF48777D8137F42DEBB8689CA8`
- **P4-T05 Protected Core & Migration 0009 (unchanged):**
  - `migrations/0009_spec_revision_source_baselines.sql`: `FD60A913BA78AAB9E5A5D372FF7A2823B8FC93B2CE8289560ACC086AEC9ACD60`
  - `packages/core/src/repositories/source-baselines.ts`: `C9AE7A07E9451C84C286AFB9A9DEE1BB468343B0736789AA7E0F3F4F615AC0FB`
  - `packages/core/src/workflow/source-baseline.ts`: `99ABE700A47674EA816A6E2A07020783A3D52321A5BFF67DD3329BB139F71774`
- **P4-T06 (6/6 unchanged):**
  - `packages/core/src/dispatcher/dispatcher.ts`: `BA3EF64495FA404E2F2A3C6C5E69CC4FF1F45EDD8D53BC9ABBAFA975092057A3`
  - `packages/core/src/dispatcher/types.ts`: `900964EE519C1C807909AF51B631B27B06836F60401A1D614E87C91C49636796`
  - `packages/core/src/worktrees/process-guard.ts`: `3FF27259BF924DE154BC6A5139BA69531F7818AE519796A1361B3E5E0C73B5B1`
  - `packages/core/src/workflow/recovery.ts`: `CDEB4AC867A2D87B3F85CE46C1E5B54CFF8AB6EDC61D24CBB024B45703678ACF`
  - `packages/core/src/index.ts`: `6A00E37E5F718EDFCFE8F3BE9EB31485947B1F0FA987FE60A31CE8EB537B2620`
  - `packages/core/test/p4t06-crash-safe-dispatcher-recovery.test.mjs`: `024682F9355FC3420F34FAF6E66CCFE1BA53480A4B486307513BC354D4F94E8A`
- **P4-T07 / P4-T08 Unmodified Approved Files:**
  - `packages/core/src/workflow/cascade-rework.ts`: `56180CD5184E9FE4018E408CCEDA76CBB051308397A7466B8D7465DD8B3EBF8A`
  - `packages/core/src/workflow/errors.ts`: `0E3F05BBF09D8DA51657EF66B12988FD432E92F342D7C7C529F13CF3A0797E01`
  - `packages/core/src/context/upstream-context.ts`: `46750F390AC776EF028D57572B0013A229DAECC4553EA173D56A85F4FD1FEB85`
  - `packages/core/src/context/index.ts`: `1A299A03A7A9593B12B93B69350C07902F65DFBBFCCD0782BF9EC85DA8D153CE`
  - `packages/core/src/context/types.ts`: `9F62C64D05A18364D916A48469B90984DF696892A7365E1ED250463B974C747D`
  - `packages/core/src/context/errors.ts`: `29607535B07CAB166EBEFEDFF0D25D699C56DFE9BA9354562186A0590BE595FA`
  - `packages/core/src/context/packet-builder.ts`: `73106C2D522E5C7740EC2416E8B6C2D511119F1B29C7268A8F3BEA6CFCA80344`
  - `packages/core/src/repositories/tasks.ts`: `0A91C0BB145A6DE62E0EF8302992283F52E538B351932A62A463EAACDEB024F9`
  - `packages/core/src/repositories/types.ts`: `16942077CD04F607512CFC2A6ACB2CDCEDAF9E8C7C5FE1172E8978C55ABFA4D6`
  - `packages/worker/src/prompts/prefix-composer.ts`: `5D19ACBB7D6B790D39C022845C9CA2CFC32A9C7608B7303871067CCBF50AF5A1`
  - `packages/core/test/p4t07-option-a-cascade-quarantine.test.mjs`: `05BD3303D408D0169176E70016E5313A01F8BBC6C698972589D2FA8016E48D20`
  - `packages/core/test/p4t08-upstream-context-signatures.test.mjs`: `07BD70CA9CCF74A2E3C138A772D9C86BAC5F6EA87590934A676996C733C5FE4E`
  - `packages/worker/test/p4t08-upstream-prompt-safety.test.mjs`: `0743D9304250B3FF420E264A8F5FD504E7F7C67A3F542ED39C01855411498575`

---

## 6. Known Limitations & Non-Goals

1. **Tier B PostgreSQL Not Executed:** Live PostgreSQL trigger enforcement (`trg_product_artifacts_immutable`), concurrent `FOR SHARE` / `FOR UPDATE` row-locking races between Phase B/C signing and emergency baseline quarantine, and live JSONB idempotency index behavior were verified at Tier A only (`UNIT_CONTRACT_PASS`), not against live PostgreSQL.
2. **No Real Signing / Production Builds:** All signing tests use deterministic Tier A fake signing ports and disposable temp files; real `apksigner` / `jarsigner` / Unity / keystore credentials were never invoked.
3. **CLI `handleReleaseApproveCommand` & `handleReleaseSignCommand`:** Wire `evaluateArtifactProvenanceValidity` and `createReleaseBaselineTier4bGuardHook` using active revision + A2 baseline + quarantine + Git inspector, while full task/attempt lineage tables are loaded by callers that supply task/attempt snapshots (e.g., `executeGuardedReleaseApprove` / `executeGuardedReleaseSign`).
4. **Windows Symlink Privilege:** Symlink substitution test falls back cleanly to a distinct replaced-file check when Windows Developer Mode symlink privilege is absent.
5. **Approval Status:** `P4-T09` is **NOT APPROVED**; execution is stopped for Human System Owner review.
