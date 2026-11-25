# Phase 4 — `P4-T10` Formal Human Approval Record (`APPROVED — TIER A`)

**Decision:** `P4-T10 APPROVED — TIER A`  
**Authorization ID:** `P4-FINAL-IMPLEMENTATION-BATCH-001`  
**Approval Date:** `2026-11-25`  
**Authority:** Human System Owner (Conditional Tier A approval granted upon baseline verification of `P4-T10` evidence and zero unauthorized source drift)  
**Repository:** `D:\Coding\AI-Tool\GameFactory`  
**Branch:** `main`  
**HEAD:** `3256f2dd1950d49876d9de2c0b33446d6f1c3b6f`  
**Preserved Implementation Evidence:** [PHASE4_P4T10_IMPLEMENTATION_EVIDENCE_2026-11-24.md](PHASE4_P4T10_IMPLEMENTATION_EVIDENCE_2026-11-24.md) *(preserved unchanged)*  
**Preserved Prerequisite Approvals:** `P4-T01`–`P4-T09` *(all historical approval records preserved unchanged)*

---

## 1. Baseline Integrity Verification

Verified directly against the active working tree on `2026-11-25`:
- **Git Baseline:** `main` at `3256f2d` (`3256f2dd1950d49876d9de2c0b33446d6f1c3b6f`).
- **Migration `0009` Integrity:** `migrations/0009_spec_revision_source_baselines.sql` SHA-256 = `FD60A913BA78AAB9E5A5D372FF7A2823B8FC93B2CE8289560ACC086AEC9ACD60` (exact match; `migrations/0001`–`0008` preserved untouched).
- **Zero Unauthorized Drift:** All 7 `P4-T10` source/test files match the exact SHA-256 digests recorded in `PHASE4_P4T10_IMPLEMENTATION_EVIDENCE_2026-11-24.md`.
- **Previous Tier A Regression Evidence:** `149/149 UNIT_CONTRACT_PASS` (`0` fail, `0` skipped, `0` cancelled) and `corepack pnpm run typecheck` PASS (`tsc -b --force`, exit `0`).

---

## 2. Approved `P4-T10` Scope

1. **Per-Task Asset Subset (`asset_ids` -> `targetAssetIds`):** `resolvePerTaskAssetIds()` in `apps/cli/src/composition/task-config.ts` wired into `asset_script` dispatch in `apps/cli/src/composition/runtime.ts`, with defense-in-depth validation in `integrations/assets/src/pipeline.ts`.
2. **Worktree-Confined Scene-Job Config (`scene_job_path`):** `resolveWorktreeConfinedSceneJob()` and `parseSceneBuildJobFile()` enforcing canonical worktree containment, symlink rejection, and ADR-08 forbidden-extension guards across `codex` and `antigravity` handlers.
3. **Per-Task Build Profile (`build_profile`):** `resolvePerTaskBuildProfile()` wired into `apps/cli/src/composition/ci-build-port.ts` for Android (`apk` | `aab`) and iOS (`ipa`) with `development` | `release_candidate` configurations and preserved `REL_DEVELOPMENT_BUILD_FORBIDDEN`.
4. **Android/iOS Provenance Parity (`P4-DEC-006 Option A`):** `integrations/unity/src/runner/ios-build.ts` and `createIosBuildMetadataPortWithProvenance()` enforce verified 40-hex `gitCommitSha`, non-quarantined A2 source baseline, effective source lineage, and authoritative in-transaction rework validation across Android and iOS build/artifact promotion.

---

## 3. Approved `P4-T10` Source & Test SHA-256 Inventory

| File | Category | Approved `P4-T10` SHA-256 |
| --- | --- | --- |
| `apps/cli/src/composition/task-config.ts` | New `P4-T10` source module | `3CD3C31A23A62EB8F32BFF046E0F3A969249AA31CE918027108E593B5B8CEC02` |
| `apps/cli/test/p4t10-per-task-config-and-ios-provenance.test.mjs` | New `P4-T10` Tier A test suite | `EA29761A4F0B87185EAA659F0AE7834D93AA79395E9E51D09220690D37C7D193` |
| `apps/cli/src/composition/ci-build-port.ts` | Authorized shared extension (`P4-T09` -> `P4-T10`) | `476C5675310A483C60CA5BAF0D58DD461CE4E746BD9DBD8C8C7B7F9BDD53B9AC` |
| `apps/cli/src/composition/runtime.ts` | Authorized shared extension (`P4-T09` -> `P4-T10`) | `562323175A9F1478B8DF63FE6F82A2C8F75BEF6247EC69BA3A43DF0BF754171F` |
| `apps/cli/src/composition/index.ts` | Authorized shared barrel export | `3A1B232A8E12A654CEE26491C5194FC9D26ED4DC216A3738EF8A93B4B986A085` |
| `integrations/unity/src/runner/ios-build.ts` | Authorized shared contract extension | `B43C3CA273845E04E79D2DB3C4B14FD7E3C00A63FFDE92ED6A65295F2F50CE4B` |
| `integrations/assets/src/pipeline.ts` | Authorized defense-in-depth extension | `59C763446E2EE0547763768405779EF23C08999CA710FBF3C98F41D468E92C7B` |

---

## 4. Explicit Limitations & Remaining Phase 4 Implementation Batch Authorization

- **Windows-Host iOS Deferred-Platform Limitation:** Real macOS/Xcode IPA builds cannot execute on Windows hosts; `P4-T10` preserves honest `DEFERRED_PLATFORM_UNAVAILABLE` with verified 40-hex `gitCommitSha` and zero fabricated IPA artifacts.
- **Tier B PostgreSQL Limitation:** Live PostgreSQL persistence, lock ordering, and trigger execution remain **NOT EXECUTED (`BLOCKED_NOT_AUTHORIZED`)** unless both `GATE-PG-APPLY-DISPOSABLE` and `GATE-PG-EXECUTE-TIER-B` are explicitly authorized.
- **Conditional Advance Authorization (`P4-FINAL-IMPLEMENTATION-BATCH-001`):** Proceeds sequentially through `P4-T12 -> P4-T13 -> P4-T11 -> P4-T14 -> P4-T15 -> Final Verification`, recording internal stage-gate evidence (`P4_T12_STAGE_GATE_PASS`, `P4_T13_STAGE_GATE_PASS`, `P4_T11_STAGE_GATE_PASS`, `P4_T14_STAGE_GATE_PASS`) and stopping at one consolidated Human System Owner review. Operational activation of `FeatureWorkflowRunner`, persistent PostgreSQL migration deployment, live `P4-M1` execution, production signing, and Git commit/push remain **NOT AUTHORIZED**.
