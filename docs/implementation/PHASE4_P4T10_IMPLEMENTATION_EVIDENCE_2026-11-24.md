# Phase 4 — `P4-T10` Implementation Evidence Record (`NOT APPROVED — PENDING HUMAN SYSTEM OWNER REVIEW`)

> **Approval Status:** **`NOT APPROVED — PENDING HUMAN SYSTEM OWNER REVIEW`**  
> **Task:** `P4-T10` — Per-Task Asset Subset, Scene-Job, Build Profile & iOS Provenance Parity (`P4-DEC-001 Option B` & `P4-DEC-006 Option A`)  
> **Authorization ID:** `P4-T09-P1-REPAIR-P4-T10-CONTINUE-001`  
> **Date:** `2026-11-24`  
> **Repository:** `D:\Coding\AI-Tool\GameFactory`  
> **Branch:** `main`  
> **HEAD:** `3256f2dd1950d49876d9de2c0b33446d6f1c3b6f`  
> **Prerequisite Approval Recorded:** [PHASE4_P4T09_HUMAN_APPROVAL_2026-11-24_APPROVED.md](PHASE4_P4T09_HUMAN_APPROVAL_2026-11-24_APPROVED.md) (`P4-T09 APPROVED — TIER A`)

---

## 1. Scope Implemented

1. **Per-Task Asset Subset Wiring (`asset_ids` -> `targetAssetIds`):**
   - Implemented `resolvePerTaskAssetIds()` in `apps/cli/src/composition/task-config.ts` and wired it into `asset_script` task execution in `apps/cli/src/composition/runtime.ts`.
   - Enforces non-empty, valid, non-duplicate, catalog-registered, `asset_script`-compatible, scope-contained IDs while preserving deterministic ordering and legacy omitted-`asset_ids` scope-filtered behavior.
   - Added defense-in-depth validation in `integrations/assets/src/pipeline.ts` rejecting empty `targetAssetIds: []` and out-of-scope explicit target asset IDs (`ASSET_PATH_OUT_OF_SCOPE`).
2. **Worktree-Confined Scene-Job Config Wiring (`scene_job_path`):**
   - Implemented `resolveWorktreeConfinedSceneJob()` and `parseSceneBuildJobFile()` in `apps/cli/src/composition/task-config.ts` and wired `code_scene` tasks across `codex` and `antigravity` handlers in `apps/cli/src/composition/runtime.ts`.
   - Rejects `..`, absolute/UNC/drive/backslash paths, symlink/junction escapes outside the active worktree (via `canonicalizePathSafely`, `assertNoSymlinkInRootChain`, `assertRegularNonSymlinkFile`, `isCanonicalPathStrictlyInside`), ADR-08 forbidden extensions (`.unity`, `.prefab`, `.meta`, `.asset`), and invalid JSON schemas; preserves legacy `--scene-job` fallback when `scene_job_path` is omitted.
3. **Per-Task Build Profile Wiring (`build_profile`):**
   - Implemented `resolvePerTaskBuildProfile()` in `apps/cli/src/composition/task-config.ts` and wired it into `apps/cli/src/composition/ci-build-port.ts`.
   - Supports `android` (`apk` | `aab`) and `ios` (`ipa`) with `development` | `release_candidate` configurations; rejects unknown targets/formats/configurations/extra keys and mismatched target-format pairs (e.g., `android` + `ipa`, `ios` + `apk`); preserves `REL_DEVELOPMENT_BUILD_FORBIDDEN` and legacy defaults when omitted.
4. **iOS Provenance Parity (`P4-DEC-006 Option A`) & Honest Windows Deferred Execution:**
   - Extended `OptionalIosBuildRequest` and `IosBuildResult` in `integrations/unity/src/runner/ios-build.ts` to accept and carry verified 40-hex `gitCommitSha` and `buildConfiguration`.
   - Implemented `createIosBuildMetadataPortWithProvenance()` in `apps/cli/src/composition/task-config.ts` and wired iOS dispatch in `apps/cli/src/composition/ci-build-port.ts` + `apps/cli/src/composition/runtime.ts`.
   - Enforces verified 40-hex `gitCommitSha` across `build_records` and `product_artifacts`, rejects `development` IPA promotion, verifies active spec revision + non-quarantined A2 source baseline + effective source lineage + authoritative in-tx rework validation on PASS promotion, and preserves truthful `DEFERRED_PLATFORM_UNAVAILABLE` on Windows with verified `gitCommitSha` and zero fabricated IPA artifact rows.
5. **Approved Runtime Handler Parity (`packages/contracts/src/shared.ts`):**
   - Covered all four approved runtime handlers (`asset_script`, `ci_build`, `antigravity`, `codex`) with per-task config resolution and pre-execution A2 baseline quarantine guards.

---

## 2. Tier A Verification Summary

| Check | Command | Result |
| --- | --- | --- |
| TypeScript Build & Typecheck | `corepack pnpm run typecheck` (`tsc -b --force`) | **PASS** (exit `0`) |
| Full Tier A Regression Suite | `corepack pnpm run test` | **`149/149 UNIT_CONTRACT_PASS`** (`0` fail, `0` skipped, `0` cancelled; includes `3` new `P4-T10` test groups in `apps/cli/test/p4t10-per-task-config-and-ios-provenance.test.mjs`) |
| Patch / Whitespace Hygiene | `git diff --check` | **PASS** (exit `0`) |
| Tier B PostgreSQL / Live Tooling | *(not authorized)* | **`BLOCKED_NOT_AUTHORIZED`** (not executed) |

---

## 3. `P4-T10` File Inventory & Authorized Shared-File Extensions (Before -> After SHA-256)

| File | Category / Original Approving Task | Pre-`P4-T10` SHA-256 | Post-`P4-T10` SHA-256 |
| --- | --- | --- | --- |
| `apps/cli/src/composition/task-config.ts` | New `P4-T10` source module | *(new)* | `3CD3C31A23A62EB8F32BFF046E0F3A969249AA31CE918027108E593B5B8CEC02` |
| `apps/cli/test/p4t10-per-task-config-and-ios-provenance.test.mjs` | New `P4-T10` Tier A test suite (3 test groups) | *(new)* | `EA29761A4F0B87185EAA659F0AE7834D93AA79395E9E51D09220690D37C7D193` |
| `apps/cli/src/composition/ci-build-port.ts` | Authorized shared extension (originally approved in `P4-T09`) | `5774FBA8CD188A44BCAAD25A7E958365B245C32A0928CDDBBCE2209CE74524D3` | `476C5675310A483C60CA5BAF0D58DD461CE4E746BD9DBD8C8C7B7F9BDD53B9AC` |
| `apps/cli/src/composition/runtime.ts` | Authorized shared extension (originally approved in `P4-T09`) | `00DBCFA0B51C59E8E0BC8E389A7044E111CF0443F8BFB1ECE32EB86B66CA93C0` | `562323175A9F1478B8DF63FE6F82A2C8F75BEF6247EC69BA3A43DF0BF754171F` |
| `apps/cli/src/composition/index.ts` | Authorized shared barrel export (pre-Phase 4 CLI composition) | `950345D8750947683413C37937C653A2E4DC4ABE6DA44D5D461286D9A183AF77` | `3A1B232A8E12A654CEE26491C5194FC9D26ED4DC216A3738EF8A93B4B986A085` |
| `integrations/unity/src/runner/ios-build.ts` | Authorized shared contract extension (pre-Phase 4 Unity iOS runner) | `13AF1796F29B2151C8DF1D10CD5DEE5C29C888FB2AFC65CB9BAE886DCF39771E` | `B43C3CA273845E04E79D2DB3C4B14FD7E3C00A63FFDE92ED6A65295F2F50CE4B` |
| `integrations/assets/src/pipeline.ts` | Authorized defense-in-depth extension (pre-Phase 4 asset pipeline) | `A2CAF2335871D0D17C1EE83B18DC8302F5F2E64A0302B96A84387A4F71E1BDF0` | `59C763446E2EE0547763768405779EF23C08999CA710FBF3C98F41D468E92C7B` |

---

## 4. Protected Baseline Preservation

- **Approved Architecture & Backlog Docs:** Unchanged.
- **Migration `0009` (`migrations/0009_spec_revision_source_baselines.sql`):** Unchanged (`FD60A913BA78AAB9E5A5D372FF7A2823B8FC93B2CE8289560ACC086AEC9ACD60`).
- **Approved `P4-T04` (9/9), `P4-T05` core, `P4-T06` (6/6), `P4-T07`, `P4-T08` files:** Unchanged (`git status --short` confirms zero edits outside the `P4-T10` scope above).
- **Approved `P4-T09` files:** `10/12` byte-for-byte unchanged against `PHASE4_P4T09_HUMAN_APPROVAL_2026-11-24_APPROVED.md`; `2/12` (`apps/cli/src/composition/ci-build-port.ts`, `apps/cli/src/composition/runtime.ts`) cleanly extended as documented in Section 3.
- **No Unauthorized Scope:** Zero `P4-T11`–`P4-T15` implementation, zero Tier B / persistent DB execution, zero real Unity/Android/iOS/signing/LLM execution, zero Git commit/push/reset/stash.

---

## 5. Explicit Limitations & Residual Risks

1. **Windows-Host iOS Limitation:** On Windows, real macOS/Xcode IPA builds cannot execute; `P4-T10` preserves honest `DEFERRED_PLATFORM_UNAVAILABLE` with verified 40-hex `gitCommitSha` and zero fabricated IPA rows, while simulated PASS IPA promotion parity is verified deterministically at Tier A.
2. **Tier B PostgreSQL Limitation:** Live PostgreSQL persistence, lock ordering, and trigger behavior for `P4-T09`/`P4-T10` build/release promotion remain **NOT EXECUTED (`BLOCKED_NOT_AUTHORIZED`)**.
3. **Approval Gate:** `P4-T10` is **NOT APPROVED** and stops here for Human System Owner review.
