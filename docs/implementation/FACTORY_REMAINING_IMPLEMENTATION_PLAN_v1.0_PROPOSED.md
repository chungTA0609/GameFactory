# Mobile Game Agent Factory — Remaining Implementation Scope Consolidation & Execution Plan (v1.0 — Source Implementation Complete, Verification Deferred)

> **Document Status:** `SOURCE_IMPLEMENTATION_COMPLETE — Verification & Operational Activation Deferred by Human System Owner`  
> **Planning Authorization ID:** `FACTORY-REMAINING-SCOPE-001`  
> **Execution Authorization ID:** `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` (Authority: Human System Owner)  
> **Date:** `2026-11-25`  
> **Repository:** `D:\Coding\AI-Tool\GameFactory`  
> **Approved Baseline Verdict:** `PHASE4_FINAL_APPROVED_IMPLEMENTATION_AND_CONTRACT_VERIFICATION_COMPLETE` (`P4-FINAL-HUMAN-APPROVAL-001` — historical verification evidence preserved; does **not** verify newly modified `REM-T01`–`REM-T03` source code)  
> **Current Source Execution Verdict:** `FACTORY_SOURCE_IMPLEMENTATION_COMPLETE_VERIFICATION_DEFERRED`  
> **Mandatory Preserved Gate Statuses:**  
> - `NEW_IMPLEMENTATION_VERIFICATION: NOT_VERIFIED` (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`)  
> - `RUNTIME_VALIDATION: DEFERRED`  
> - `PRODUCTION_READINESS: NOT_VERIFIED`  
> - `OPERATIONAL_ACTIVATION: NOT_AUTHORIZED`  
> **Source Implementation Evidence Record:** [FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md](FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md)  
> **Authoritative Parent Documents:**  
> - [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](../architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> - [MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md](MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md) & [FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json](FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json)  
> - [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md) (`APPROVED — Model A + F03 Option 1`)  
> - [PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md](../PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md) (`PHASE3_INTEGRATION_ACCEPTANCE_PASS`)  
> - [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_APPROVED.md](../architecture/PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_APPROVED.md) & [PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md](PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md)  
> - [PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md](../architecture/PHASE4_OWNER_DECISIONS_2026-11-23_APPROVED.md)  
> - [PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md](PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md)

---

## Executive Summary

Under Human System Owner authorization `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` (execution mode: **IMPLEMENTATION ONLY — SOURCE ONLY**), all three previously identified mandatory Factory implementation tasks (`REM-T01`, `REM-T02`, `REM-T03`) have been implemented sequentially in repository source, and all four Owner Scope Decisions (`UNRES-01` through `UNRES-04`) have been formally recorded below without modifying any historical approved architecture documents, migrations `0001`–`0009`, or existing test files:

- **Approved Historical Baseline Reused Verbatim:** Phase 4 remains formally complete and approved (`P4-T01`–`P4-T15`: `15/15 APPROVED`; historical Tier A: `178/178 UNIT_CONTRACT_PASS`; Phase 4 Tier A scenarios: `99/99 PASS`; historical Tier B: `5/5` scenario groups `POSTGRESQL_INTEGRATION_PASS`; real PostgreSQL 18.6 assertions: `14/14 PASS`). Zero Phase 4 tasks were reopened. Historical evidence does **not** verify newly written or modified `REM-T01`–`REM-T03` code.
- **Actual Remaining Mandatory Unfinished Implementation Count (`REQUIRED_IMPLEMENTATION`): `0` tasks** (reduced from `3` to **`0`** upon source completion of `REM-T01`, `REM-T02`, and `REM-T03`).
- **Newly Implemented Source Tasks (`IMPLEMENTED` · Verification Status: `NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`):**
  1. **`REM-T01` (`SEC-CLI-01` Core) — `IMPLEMENTED` (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`):** Deterministic 0-LLM cryptographic verifier (`packages/core/src/release/identity-verifier.ts`) supporting **both** `verified_signed_approver` (`node:crypto` Ed25519 / ECDSA P-256 & P-384 / RSA-PSS-SHA256) and `verified_ci_oidc` (asymmetric OIDC JWT verification with strict workload-authentication vs. human-approval-authorization separation), trust policy configuration (`signing.approverIdentity`), secret redaction/subprocess-env scrubbing, persisted revocation/trust-posture revalidation inside `evaluateReleaseSigningGate()` and `evaluatePublishingGate()`, plus `UNRES-01` Option B `providers.antigravity.toolTimeoutMs` exposure.
  2. **`REM-T02` (`SEC-CLI-01` CLI & Publish Gate Wiring) — `IMPLEMENTED` (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`):** Integrated `--signed-approval` and `--oidc-token-env` into `factory release approve` (deriving actor/assurance strictly from verified evidence with zero impersonation flags and zero silent fallback), wired persisted identity trust verification and `requireVerifiedApproverIdentity: true` Phase C revalidation into `factory release sign`, implemented `factory publish approve` (reusing `recordPublishApproval()` with canonical `T2..T5` locking & P4-T09 provenance/quarantine parity, `published: false`), implemented strictly read-only `factory publish check` (`REPEATABLE READ READ ONLY` + `evaluatePublishingGate()`, `readOnly: true`, `published: false`), and updated CLI help, `docs/cli-usage.md`, and `docs/release-signing-policy.md`.
  3. **`REM-T03` (`DB-HARDEN-01` PostgreSQL Least-Privilege Roles & Doctor Hardening) — `IMPLEMENTED` (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`):** Implemented independent `migrator`, `runtime`, and `readonly` database connection profiles with strict non-fallback guarantees and `requireLeastPrivilegeRole`, routed every CLI command handler by privilege level, created parameterized zero-secret `scripts/provision-postgres-roles.sql` across all 19 tables and 6 trigger functions from `migrations/0001`–`0009` (not executed), added read-only PostgreSQL role-posture inspection + `0009_spec_revision_source_baselines` mandatory migration parity + full DB secret redaction to `factory doctor` (not executed), and updated `factory.config.example.yaml`, `signing.policy.example.yaml`, `.env.example`, and `docs/postgres-role-hardening.md`.
- **Owner Scope Decisions Recorded (`UNRES-01`–`UNRES-04` — Resolved):**
  - **`UNRES-03` (Approver Identity):** Implemented **both** `verified_signed_approver` and `verified_ci_oidc`; verified CI workload identity never automatically qualifies as human approval.
  - **`UNRES-01` (`P3H-004` Token Telemetry):** Selected **Option B** (binding turn and wall-clock execution limits, preserving honest `NULL` reporting for unavailable upstream token telemetry; external upstream token telemetry integration deferred to `OPTIONAL_FUTURE_SCOPE`).
  - **`UNRES-02` (`P3H-005` Bridge Integrity):** Deferred optional `expectedBridgeSha256` implementation to `OPTIONAL_FUTURE_SCOPE`; deployment-time bridge version pinning preserved under `DEPLOYMENT_ONLY`.
  - **`UNRES-04` (`FCT-P2-05` macOS Signing):** Deferred optional macOS/iOS signing extensions to `OPTIONAL_FUTURE_SCOPE`; `DEFERRED_PLATFORM_UNAVAILABLE` on Windows preserved.
- **Verification & Operational Status Strictly Preserved:** Per Section 5 and Section 6 of `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`, zero new tests were written, zero tests/typecheck/build/`factory doctor`/Tier A/Tier B/PostgreSQL/runtime/Git-mutating commands were executed, and all newly implemented source code is recorded honestly as **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**. All non-implementation items remain strictly classified as **`NOT_VERIFIED`** (deferred implementation verification + live runtime validation streams), **`DEPLOYMENT_ONLY`**, **`MANUAL_VALIDATION`**, or **`OPTIONAL_FUTURE_SCOPE`**.

---

## Preserved Locked Architectural & Governance Decisions

All planning and proposed tasks strictly preserve every locked decision without exception:

1. **Unity-first architecture (`ADR-02`):** Unity remains the sole active game engine; zero second engine adapters (`FCT-P3-03` boundary only unless a separate ACR is approved).
2. **Deterministic Control Plane (`ADR-01`):** Zero LLM tokens for orchestration, scheduling, routing, verification, release gates, status, or recovery.
3. **Stateless production workers (`ADR-06`, `ADR-07`):** One fresh session per task, 1–2 fixed worktrees with isolated `Library/` caches, conditional single-worker routing (zero dual-LLM chaining).
4. **Editor-API-only Unity serialization (`ADR-08`, `ADR-10`):** Localized C#/text patches only; zero direct `.unity`/`.prefab`/`.meta` YAML string-patching.
5. **Existing human approval boundaries (`ADR-11`):** Immutable spec approval, human source baseline verification, human task/milestone review, verified release signing approval, and separate store publishing approval remain strictly separated.
6. **No automated gameplay QA (`ADR-04`, `ADR-12`):** Zero QA Agents, zero automated gameplay/functional/visual tests, zero system-generated test screenshots/videos/reports. Only static checks, Control Plane contract/DB regression tests, and manual human QA are permitted.
7. **No automatic hidden repair:** Zero silent fallbacks, zero automatic DB backfills, zero synthetic approvals, zero `Blocked -> Ready` transitions, zero `--cascade-rework` flags.
8. **Implementation before live runtime validation:** No persistent PostgreSQL deployment, `P4-M1` execution, live Unity builds, live Codex/Antigravity worker runs, or production signing until required implementation is complete and separately authorized.
9. **No unapproved scope expansion:** No optional second engine adapter, no web dashboard expansion, and strict preservation of **Model A computed feature completion** (`ADR P3H-001 v1.1`, zero `features.status = 'completed'`, zero `feature_finalizations` table, zero `completed_at` column).

---

## 1. Current Approved Factory Capabilities

Reusing existing approved Phase 3 (`PHASE3_INTEGRATION_ACCEPTANCE_PASS`) and Phase 4 (`PHASE4_FINAL_APPROVED_IMPLEMENTATION_AND_CONTRACT_VERIFICATION_COMPLETE`) evidence verbatim:

| Capability Layer | Implemented & Approved Scope | Verification & Evidence Status |
|---|---|---|
| **Monorepo & Contracts (`P0-01`–`P0-03`, `P4-T01`)** | 6 TypeScript workspace packages (`contracts`, `core`, `worker`, `integration-unity`, `integration-assets`, `cli`), zero-LLM core boundaries, JSON Schemas for `GDD.md`/`TECH_SPEC.md` metadata, `ASSET_MANIFEST.json`, and `TASKS.json` v1.0 & v1.1 (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`), acyclic DAG validator. | `APPROVED` · Tier A `UNIT_CONTRACT_PASS` |
| **PostgreSQL Persistence & Concurrency (`P0-04`, `P4-T02`, `P4-T05`)** | 9 strictly additive SQL migrations (`0001`–`0009`), immutability & integrity triggers, strict ascending 9-tier lock order (`T1..T9`), `REPEATABLE READ READ ONLY` snapshots (F05), bounded `40P01`/`55P03` pure-DB retries, immutable `spec_revision_source_baselines` (A2). | `APPROVED` · Tier A + Tier B real PostgreSQL 18.6 (`5/5` groups, `14/14` assertions `POSTGRESQL_INTEGRATION_PASS`) |
| **Workflow Engine, Model A Completion & Governance (`P0-05`, `P1-02`, `P3H-001`, `P4-T05`, `P4-T07`, `P4-T12`)** | 8-state task machine (`Created -> Ready -> Running -> Static Check -> Human Review -> Completed`, `Failed`, `Blocked`), `per_task` & `milestone_only` gates, immutable 4-file spec governance, Model A computed completion + F03 exact active revision fail-closed, universal source baseline verification & decoupled emergency quarantine (`P4-CLOSE-F02`), Option A fingerprinted cascade rework invalidation (`P4-DEC-003 A`), exact 10-field T6a review replay. | `APPROVED` · Phase 3 live (`rev-0001`..`rev-0007`) + Tier A (`178/178`) + Tier B (`14/14`) |
| **DAG Scheduler, Leases & Multi-Project Isolation (`P0-06`, `P3-01`, `P3-02`, `P4-T03`, `P4-T13`)** | Deterministic topological scheduler, fencing-token worktree/Unity/`feature_branch` leases (`clock_timestamp()`, `recovery_blocked` capacity accounting), live `git worktree list --porcelain` sticky affinity, concurrency-aware handoff (`globalMaxConcurrency` `1` vs `2`), pre-execution branch bootstrap (`P4-CLOSE-F01`), resource-aware multi-project planner, separated LLM / Asset API / Build Infra cost aggregation. | `APPROVED` · Phase 3 live (`slot-1`) + Tier A + Tier B (`P4-T03`) |
| **Fixed Worktrees, Guardrails, Rollback & Recovery (`P0-07`, `P0-08`, `P4-T04`, `P4-T06`, `P4-T14`)** | Option A linear `feat/<feature-id>` branch management with preserved Unity `Library/`, canonical path/symlink/junction guardrails, ADR-08 Unity YAML blocking with HMAC-signed `TrustedUnityOperationReceipt`, supervised fenced rollback with Windows Job Object containment & external `.recovery-diffs/`, `P3I-003` Windows lock retries, `WorkflowRecoveryService`, 3-phase fenced `factory feature merge`. | `APPROVED` · Phase 3 live (`slot-1`, `P3I-004`) + Tier A |
| **Context, Budgets, Static Checks & Workers (`P0-09`, `P0-10`, `P0-12`, `P1-01`, `P1-03`–`P1-09`, `P4-T08`, `P4-T10`, `P4-T11`, `P4-T12`)** | Scoped file/C# signature indexer, bounded read-only upstream context packets with untrusted-data framing & secret hygiene, cycle-scoped budgets & bounded error slicing, Roslyn `.csproj` honesty + authoritative Unity `-batchmode` compile, Spec Generator (`HttpFeatureSpecLlmClient`), Zero-LLM Asset Pipeline with per-task `asset_ids`, Codex SDK adapter, Antigravity MCP adapter (FastMCP unwrapping, `edit_kind`), Unity Editor `FactoryBuilder.cs`, pre-claim provider preflight, bounded 0-LLM `FeatureWorkflowRunner` with 10-point `P4-CLOSE-F03` readiness gate. | `APPROVED` · Antigravity + Unity compile live in Phase 3; multi-task & Codex/Asset/Spec-Gen contract-verified in Tier A (live runs pending `P4-M1`) |
| **Builds, Artifacts, Release Signing Engine & Operator CLI (`P0-11`, `P2-01`–`P2-05`, `P3H-002`, `P4-T09`, `P4-T10`, `P4-T14`, `P4-T15`)** | Android APK/AAB internal build pipeline (explicit `scenes`, verified 40-hex `gitCommitSha` provenance), optional iOS pipeline with provenance parity (`DEFERRED_PLATFORM_UNAVAILABLE` on Windows), content-addressed local artifact store, baseline-bound `TaskOutputManifest` & mid-signing quarantine rollback (`P4-T09`), APK (`zipalign`/`apksigner`) & AAB (`jarsigner`/`keytool`/PKCS#7) signing engine (`AndroidReleaseSigner`), thin fail-closed `scripts/sign-android-release.ps1`, full CLI + `docs/cli-usage.md`, permanent Tier A (`178/178`) + gated Tier B (`5/5` groups, `14/14` assertions) suites. | `APPROVED` · Android Dev APK + `apksigner` v2 debug verification live in Phase 3; **production signing blocked by `SEC-CLI-01`** |

---

## 2. Original Scope Completion Matrix

Consolidates every task from [MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md](MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md) (`FCT-P0-01`–`FCT-P3-03`), approved ADR [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md), Phase 3 closure findings, and Phase 4 tasks (`P4-T01`–`P4-T15`, `P4-M1`).

> **Classification Legend:**  
> `A` = `REQUIRED_IMPLEMENTATION` · `B` = `IMPLEMENTED_RUNTIME_NOT_VERIFIED` · `C` = `DEPLOYMENT_ONLY` · `D` = `MANUAL_VALIDATION` · `E` = `OPTIONAL_FUTURE_SCOPE` · `F` = `ALREADY_COMPLETED`

| Scope ID | Phase / Source | Approved Requirement Summary | Current Status | Primary Source / Approval Evidence | Category | Remaining Gap (If Any) |
|---|---|---|---|---|---|---|
| `FCT-P0-01` | Original P0 | Monorepo, 6 packages, Windows pnpm/LF-CRLF policy, zero LLM in core | Complete & approved | `pnpm-workspace.yaml`, `.gitattributes`, `package.json`, `6791e57`, `e1b7a21` | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-02` | Original P0 | Typed config loader, env/vault `SecretRef`, redaction, `review_gate_mode` | Complete & approved | `packages/core/src/config/*`, `factory.config.example.yaml`, `.env.example` | `F. ALREADY_COMPLETED` | Extended by `DB-HARDEN-01` & `SEC-CLI-01` for production DB roles & approver identity |
| `FCT-P0-03` | Original P0 | JSON Schemas & 0-LLM validators (`TASKS.json`, `ASSET_MANIFEST.json`, spec metadata) | Complete & approved | `schemas/*.schema.json`, `packages/contracts/src/validators/*`, `P4-T01` | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-04` | Original P0 | PostgreSQL schema, migrations, immutable spec/rework persistence | Complete & approved | `migrations/0001`–`0009`, `packages/core/src/repositories/*`, Tier B `14/14` | `F. ALREADY_COMPLETED` | Production DB role separation tracked under `DB-HARDEN-01` (`REM-T03`) |
| `FCT-P0-05` | Original P0 | 8-state machine, human approval guards, rework feedback, `per_task`/`milestone_only` | Complete & approved | `packages/core/src/workflow/*`, Phase 3 live + Phase 4 approved | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-06` | Original P0 | 0-LLM DAG scheduler, dependencies, fenced resource leases | Complete & approved | `packages/core/src/scheduler/*`, `migrations/0002`, `0006`, `P4-T03` | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-07` | Original P0 | Fixed Git worktrees, Option A `feat/<feature-id>`, preserved `Library/`, rollback/merge | Complete & approved | `packages/core/src/worktrees/*`, `scripts/worktree-slot.ps1`, `P4-T03`/`T04`/`T14` | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-08` | Original P0 | Scope allowlists, symlink/YAML guardrails, `TrustedUnityProvenanceAuthority`, commit policy | Complete & approved | `packages/core/src/guardrails/*`, `guardrails.policy.example.yaml` | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-09` | Original P0 | Scoped context index, hashes, stateless task packets, single latest rework feedback | Complete & approved | `packages/core/src/context/*` (incl. `P4-T08` `upstream-context.ts`) | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-10` | Original P0 | Token/turn budgets, bounded 1–2 compile retries, byte-capped redacted error slicing | Complete & approved | `packages/core/src/budget/*`, `packages/core/src/diagnostics/*`, `migrations/0003` | `F. ALREADY_COMPLETED` | Antigravity upstream `NULL` token policy tracked separately under `P3H-004` |
| `FCT-P0-12` | Original P0 | 0-LLM Static Check runner (guardrails -> Roslyn `.csproj` honesty -> Unity batchmode) | Complete & approved | `packages/core/src/static-checks/*`, Phase 3 live (`unity_batchmode=PASS`) | `F. ALREADY_COMPLETED` | None |
| `FCT-P0-11` | Original P0 | Operational CLI & real `factory doctor` probes | Complete & approved | `apps/cli/src/*`, `docs/cli-usage.md`, Phase 3 + `P4-T05`/`T13`/`T14` | `F. ALREADY_COMPLETED` | `DB-HARDEN-01` (`REM-T03`) adds DB role posture check & `0009` to `MANDATORY_SCHEMA_MIGRATIONS` |
| `FCT-P1-01` | Original P1 | Strong-LLM Spec & Plan Generator producing 4 validated immutable draft files | Implemented; live LLM call not verified | `packages/worker/src/spec-generator/*`, `apps/cli/src/composition/spec-client.ts`, `factory spec generate` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` | Live LLM spec generation run not yet executed |
| `FCT-P1-02` | Original P1 | Exact immutable 4-file snapshot hash approval/rejection CLI & guards | Complete & approved | `packages/core/src/workflow/spec-governance.ts`, `migrations/0004`, Phase 3 live (`rev-0001`..`rev-0007`) | `F. ALREADY_COMPLETED` | Non-local `P3H-001-F03` rollout is `C. DEPLOYMENT_ONLY` |
| `FCT-P1-03` | Original P1 | Unity-first CLI adapter & `FactoryBuilder.cs` (`VerifyEnvironment`, `ImportAssets`, `BuildScene`, `BuildPrefabs`, `BuildAndroid`, `ExportIos`) | Compile & `BuildAndroid` live-verified; `ImportAssets`/`BuildScene`/`BuildPrefabs` runtime-pending | `integrations/unity/src/runner/*`, `unity/Assets/Editor/FactoryBuilder.cs` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` *(builder ops)* / `F. ALREADY_COMPLETED` *(compile & Android build)* | Live Unity execution of `ImportAssets`, `BuildScene`, `BuildPrefabs` pending `P4-M1` |
| `FCT-P1-04` | Original P1 | Zero-LLM Asset Pipeline worker (manifest -> cache/stage -> Unity import/prefab) | Implemented & Tier A verified; live run not verified | `integrations/assets/src/*`, `apps/cli/src/composition/runtime.ts:437-588,728-900`, `P4-T10` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` | Live `asset_script` -> Unity import run pending `P4-M1` |
| `FCT-P1-05` | Original P1 | One-task-one-session Codex SDK adapter for `core_complex` tasks | Implemented & Tier A verified; live run not verified | `packages/worker/src/codex/*`, `apps/cli/src/composition/runtime.ts:653-663` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` | Live Codex SDK execution pending `P4-M1` |
| `FCT-P1-06` | Original P1 | Direct Antigravity MCP adapter for `small_local` tasks | Live-verified in Phase 3 & approved | `packages/worker/src/antigravity/*`, `rev-0006` commit `fce31e3f...`, `p3i007` tests | `F. ALREADY_COMPLETED` | External `P3H-004`/`P3H-005` tracked separately |
| `FCT-P1-07` | Original P1 | Stable versioned prompt-prefix caching & configurable model tiering | Implemented & Tier A verified; live cache-hit telemetry not verified | `packages/worker/src/prompts/*`, `p4t08-upstream-prompt-safety.test.mjs` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` | Live provider cache-hit observation pending live Codex/Spec-Gen runs |
| `FCT-P1-08` | Original P1 | Stateless Code & Scene Worker lifecycle (lease -> packet -> single LLM -> Static Check -> commit -> destroy -> release) | Antigravity path live-verified; Codex / compile-retry rollback / rework live runs not verified | `packages/worker/src/executor/*`, `P4-T04`, `P4-T06`, `P4-T08` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` *(Codex/retry/rework)* / `F. ALREADY_COMPLETED` *(Antigravity path)* | Live Codex, retry rollback, and rework cycles pending `P4-M1` |
| `FCT-P1-09` | Original P1 | End-to-end 0-LLM rule-based dispatch from `TASKS.json` | Single-task live-verified; multi-task runner approved in `P4-T11` | `packages/core/src/dispatcher/{router,dispatcher,feature-runner}.ts` | `F. ALREADY_COMPLETED` | Live multi-task dispatch execution pending `P4-M1` |
| `FCT-P1-10` | Original P1 | First Unity vertical slice (`Asset -> Code -> Scene -> Static Check -> Commit -> Manual Human Unity Review`) | Sample bundle & scripts exist; full live vertical slice not executed | `samples/item-selection-slice/*`, `unity/Assets/{Art,Scripts,Editor}/ItemSelection/*` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` + `D. MANUAL_VALIDATION` | Superseded/covered operationally by `P4-M1` live multi-task run + manual Unity Play Mode review |
| `FCT-P2-01` | Original P2 | CI/CD & local internal Android APK/AAB builds (no production signing) | Android Dev APK live-verified; AAB & `release_candidate` live builds not verified | `integrations/unity/src/runner/android-build.ts`, `scripts/build-android.ps1`, `ci/android-internal-build.pipeline.yaml`, `ci-build-port.ts` | `F. ALREADY_COMPLETED` *(Dev APK)* / `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` *(AAB & `release_candidate`)* | Live Unity AAB and `release_candidate` build runs pending runtime validation |
| `FCT-P2-02` | Original P2 | Complete Human Review (`approve`/`rework`/`block`), immutable audit, manual-only Android QA checklist | Code & Tier A+B complete; `approve` live-verified; physical Android device QA pending | `packages/core/src/workflow/{engine,cascade-rework}.ts`, `apps/cli/src/commands.ts`, `docs/ANDROID_MANUAL_QA_CHECKLIST.md` | `F. ALREADY_COMPLETED` *(code)* + `D. MANUAL_VALIDATION` *(physical device QA)* | Manual physical device QA tracked under `QA-DEV-01` |
| `FCT-P2-03` | Original P2 | Production signing & separate release/publishing approval gates | Signing engine, cert verification, DB triggers, **`REM-T01` verified identity core**, and **`REM-T02` release/publish CLI** implemented in source; verification & live keystore signing deferred | `packages/core/src/release/*` (incl. `identity-verifier.ts`), `migrations/0005`–`0008`, `scripts/sign-android-release.ps1`, `apps/cli/src/commands.ts` | **`IMPLEMENTED`** *(source complete; `NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`)* + `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` *(live keystore signing)* | **`0` source gaps** (`REM-T01` & `REM-T02` implemented; Tier A/build/typecheck & live signing verification deferred) |
| `FCT-P2-04` | Original P2 | Artifact storage, audit, and minimal read-only status/approve views (CLI-first) | Complete & approved | `packages/core/src/artifacts/*`, `apps/cli/src/status-presentation.ts`, `factory status/artifacts/builds/release status/review history` | `F. ALREADY_COMPLETED` | Web dashboard UI & remote object-storage backend are `E. OPTIONAL_FUTURE_SCOPE` |
| `FCT-P2-05` | Original P2 *(Optional)* | Optional macOS/Xcode iOS IPA build path (`DEFERRED_PLATFORM_UNAVAILABLE` on Windows) | Code & provenance parity implemented (`P4-T10`); optional macOS execution unverified | `integrations/unity/src/runner/ios-build.ts`, `scripts/export-ios-unity.sh`, `scripts/archive-export-ios.sh`, `ci/ios-optional-build.pipeline.yaml` | `E. OPTIONAL_FUTURE_SCOPE` *(macOS execution)* / `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` *(code implemented)* | Optional; requires macOS runner + Xcode + Apple certificates only if iOS is activated (`UNRES-04` notes `archive-export-ios.sh` script parity) |
| `FCT-P3-01` | Original P3 | Multi-project isolation & 1–2 concurrent fixed worktree slots with isolated `Library/` | Implemented & Tier A verified (`P4-T03`, `P4-T13`); live 2-slot run not verified | `packages/core/src/multi-project/*`, `multi-project.config.example.yaml`, `p4t03`, `p4t13` | `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` | Live 2-slot / multi-project execution pending runtime validation |
| `FCT-P3-02` | Original P3 | Advanced cost observability (LLM / Asset API / Build Infra separated) & resource-aware scheduling | Implemented & Tier A verified (`P4-T13`); live multi-category telemetry run not verified | `packages/core/src/cost/*`, `pricing.policy.example.json`, `factory costs/usage/scheduler status` | `F. ALREADY_COMPLETED` *(code)* / `B. IMPLEMENTED_RUNTIME_NOT_VERIFIED` *(live multi-category run)* | `P3H-004` Antigravity token telemetry nuance tracked separately |
| `FCT-P3-03` | Original P3 *(Optional)* | Future engine adapter interface boundary (Unity only; no second engine) | Boundary implemented & approved; second engine excluded | `packages/contracts/src/engine-adapter.ts`, `integrations/unity/src/runner/engine-adapter.ts`, `docs/future-engine-adapter-boundary.md` | `F. ALREADY_COMPLETED` *(boundary)* / `E. OPTIONAL_FUTURE_SCOPE` *(second engine)* | Second engine permanently excluded without separate ACR (`ADR-02`) |
| `P3H-001` | Phase 3 Hardening | Model A Computed Feature Completion Contract + F03 fail-closed active revision | ADR v1.1 approved; code implemented & Tier A verified; non-local rollout pending | `ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md`, `packages/core/test/p3h001-*.test.mjs` | `F. ALREADY_COMPLETED` *(code & ADR)* + `C. DEPLOYMENT_ONLY` *(non-local F03 rollout)* | Non-local DB preflight + rollout authorization pending |
| `P3H-002` | Phase 3 Hardening | Verified 40-hex `gitCommitSha` build/artifact provenance (Android + iOS parity) | Complete & approved | `packages/core/src/worktrees/provenance.ts`, `ci-build-port.ts`, `task-config.ts`, `p3h002-*`, `P4-T10` | `F. ALREADY_COMPLETED` | None |
| `P3H-003` | Phase 3 Hardening | Permanent deterministic Control Plane regression suite (`node:test`) | Complete & approved (`178/178` Tier A + `5/5` Tier B) | `scripts/run-tests.mjs`, `scripts/run-pg-integration-tests.mjs`, `package.json` | `F. ALREADY_COMPLETED` | None |
| `P3I-003`–`P3I-009` | Phase 3 Fixes | Windows lock retries (`P3I-003`), Unity guardrails/allowlists (`004`–`005`), `edit_kind` (`006`), FastMCP unwrap (`007`), bridge JSON (`008`), build `scenes` (`009`) | Complete & approved | `windows-retry.ts` (`P4-T04`), `p3i007`, `p3i009`, `p3h002` suites | `F. ALREADY_COMPLETED` | External `bridge.py` Git pinning tracked under `P3H-005` |
| `P4-T01`–`P4-T15` | Phase 4 Backlog | Multi-task DAG, `T1..T9` lock order, handoff, bootstrap, A2 baselines (`0009`), quarantine, recovery, cascade rework, upstream context, provenance, per-task config, `FeatureWorkflowRunner`, preflight, planner, CLI, 104-scenario Tier A+B suite | **15/15 APPROVED** (`178/178` Tier A, `5/5` groups / `14/14` PG Tier B) | [PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md](PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md) | `F. ALREADY_COMPLETED` | Working-tree Git commit (`P4-T07`–`P4-T15`) & persistent DB cutover are `C. DEPLOYMENT_ONLY` |

---

## 3. Complete Remaining Backlog (Detailed Requirement-by-Requirement Audit)

Every item explicitly enumerated in `FACTORY-REMAINING-SCOPE-001` plus every additional remaining requirement identified across approved project documentation and source inspection is consolidated below with all 10 mandatory assessment attributes.

### 3.1. `SEC-CLI-01` — Verified Approver Identity (`verified_signed_approver` & `verified_ci_oidc`) & `publish_approvals` Gate Wiring
- **Exact Approved Requirement:** Integrate cryptographically verified human approver identity (`verified_signed_approver` and `verified_ci_oidc` per Owner decision `UNRES-03`) for production `release_approvals` and `publish_approvals`, replacing the local unauthenticated boundary (`trusted_local_cli_unauthenticated`) for production release signing and store publishing while enforcing strict separation between CI workload authentication and human approval authorization (`ADR-11`, `FCT-P2-03`, `docs/release-signing-policy.md`, `PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md` §11 & §14 #5, `PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md` §8 #7, `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`).
- **Current Implementation Status:** **`IMPLEMENTED` (Source Complete under `REM-T01` & `REM-T02`; Verification Status: `NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`).**
- **Existing & Newly Implemented Source Evidence:**
  - `migrations/0005_artifacts_and_release_gates.sql` & `migrations/0006`–`0008` *(unchanged)* — schema CHECK constraints and relational signing-chain integrity triggers.
  - `packages/core/src/release/identity-verifier.ts` *(new — `REM-T01`)* — `node:crypto` verifier for `verified_signed_approver` (canonical domain-separated JSON, Ed25519 / ECDSA P-256 & P-384 / RSA-PSS-SHA256, SPKI SHA-256 revocation, expiry/nonce replay protection, exact action/actor/artifact/revision/hash binding) and `verified_ci_oidc` (asymmetric JWS verification with `alg:none`/symmetric/header-injection rejection, issuer/audience/subject/repo/workflow/env/temporal validation, and strict separation of workload auth from human approval authorization via non-`sub` `humanActorClaim` + `trustedApprovers` + protected environment policy).
  - `packages/core/src/config/{types,index,secrets,loader}.ts` & `packages/contracts/src/subprocess-env.ts` *(`REM-T01`)* — `signing.approverIdentity` trust configuration validation, compact JWS redaction, config log sanitization, and `FACTORY_OIDC_*` / `ACTIONS_ID_TOKEN_*` subprocess env scrubbing.
  - `packages/core/src/release/{errors,types,policy,signer,index}.ts` *(`REM-T01`)* — identity verification error codes, audit metadata contracts, and persisted trust-posture/revocation revalidation inside `evaluateReleaseSigningGate()` and `evaluatePublishingGate()`.
  - `packages/core/src/repositories/artifacts-release.ts` *(`REM-T02`)* — `identityVerificationAudit` persistence, global `audit_events` replay guard (`checkApprovalIdentityReplay()`), `requireVerifiedApproverIdentity` enforcement in Phase C revalidation and atomic signed-artifact commit, and canonical `T2..T5` + P4-T09 provenance/quarantine locking in `recordPublishApproval()`.
  - `apps/cli/src/{args,index,commands}.ts`, `docs/cli-usage.md`, `docs/release-signing-policy.md` *(`REM-T02`)* — `--signed-approval` & `--oidc-token-env` on `factory release approve`, verified trust integration in `factory release sign`, `factory publish approve` (`published: false`), and strictly read-only `factory publish check` (`REPEATABLE READ READ ONLY`, `readOnly: true`, `published: false`).
- **Missing Implementation:** **None (`0` source tasks remaining).** Verification (Tier A tests, typecheck, build) is **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**.
- **Dependencies:** Verification authorization (typecheck, build, Tier A tests) followed by operational key/OIDC provisioning (`OP-14`) and separate live signing authorization (`OP-16`).
- **Priority:** **P0 (Production Blocker — Mandatory Factory Safety Control)**
- **Estimated Complexity:** **L** (`REM-T01` + `REM-T02` — source complete)
- **Code Changes Necessary:** **No** (**`IMPLEMENTED`**; verification deferred as **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**)
- **External Runtime Verification Necessary:** **Yes** (deferred Tier A verification + live operator key / CI OIDC verification during pre-production signing validation)
- **Separate Human Authorization Necessary:** **Yes** (deferred verification authorization + separate operator trust-key/OIDC provisioning + separate production signing/publishing authorization)

### 3.2. `DB-HARDEN-01` — PostgreSQL Least-Privilege Production Roles (`migrator`, `runtime`, `readonly`) & Doctor Posture Verification
- **Exact Approved Requirement:** Replace single table-owner database login (`game_factory_it_owner`) with separate least-privilege PostgreSQL `migrator`, `runtime`, and `readonly` roles for production security posture (`PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md` §9, §11 & §14 #4; `PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md` §8 #7 & §9; `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`).
- **Current Implementation Status:** **`IMPLEMENTED` (Source, SQL Provisioning Script & Doctor Hardening Complete under `REM-T03`; Verification Status: `NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`; Target Environment Provisioning: `DEPLOYMENT_ONLY` / `NOT_AUTHORIZED`).**
- **Existing & Newly Implemented Source Evidence:**
  - `packages/core/src/config/{types,index,secrets,loader}.ts` *(`REM-T03`)* — `DATABASE_ROLE_PROFILES` (`runtime`, `migrator`, `readonly`), `migrationUrlSecretRef`, `readOnlyUrlSecretRef`, `requireLeastPrivilegeRole`, strict distinct-profile/non-fallback validation, subprocess env secret collection, and log sanitization.
  - `packages/core/src/repositories/{database,index}.ts` *(`REM-T03`)* — `roleProfile` selection on `createPostgresDatabaseFromConfig()` & `PostgresDatabase`, `resolveDatabaseProfileConnectionInfo()` (runtime never falls back to migrator; restricted fallback rules), `FACTORY_SCHEMA_TABLE_NAMES` (all 19 tables from `0001`–`0009`), and strictly read-only `inspectDatabaseRolePosture()`.
  - `scripts/provision-postgres-roles.sql` *(new — `REM-T03`, NOT executed)* — parameterized zero-hardcoded-password `psql` provisioning script creating `factory_migrator`, `factory_runtime`, and `factory_readonly` with locked `search_path`, exact least-privilege grants across all 19 tables and 6 trigger functions (`0001`–`0009`), column-scoped `UPDATE (id)` strictly on the 7 append-only row-locked tables for `FOR SHARE`/`FOR UPDATE` compatibility while keeping `factory_prevent_mutation()` owner-owned, zero `DELETE`/`TRUNCATE`/`TRIGGER` for runtime, `SELECT`-only + `default_transaction_read_only = on` for readonly, and hardened `ALTER DEFAULT PRIVILEGES`.
  - `apps/cli/src/commands.ts` *(`REM-T03`)* — `withControlPlaneDbForProfile()` routing `db migrate` to `migrator`, all 14 read-only commands/modes to `readonly`, and all mutating commands to `runtime`.
  - `apps/cli/src/doctor.ts` *(`REM-T03`, NOT executed)* — added `"0009_spec_revision_source_baselines"` to `MANDATORY_SCHEMA_MIGRATIONS`; enhanced `probePostgres()` to emit read-only `postgres` and `postgres_roles` diagnostics covering connection profiles, unsafe fallback/shared refs, role attributes, recursive privileged memberships, schema ownership, runtime/readonly/migrator restrictions, and full DB credential redaction.
  - `factory.config.example.yaml`, `signing.policy.example.yaml`, `.env.example`, `docs/postgres-role-hardening.md` *(`REM-T03`)* — placeholder configuration templates and operational activation guide.
- **Missing Implementation:** **None (`0` source tasks remaining).** Verification (Tier A + separately gated Tier B disposable PostgreSQL role-enforcement tests + `factory doctor`) is **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**. Target persistent environment provisioning remains **`DEPLOYMENT_ONLY`** (`DB-HARDEN-01-OPS`).
- **Dependencies:** Verification authorization (Tier A + `GATE-REM-TIERB` disposable local PostgreSQL proof); operational provisioning on persistent DB depends on `GATE-PG-DEPLOY-PERSISTENT`.
- **Priority:** **P0 (Production Blocker — Mandatory Security Control)**
- **Estimated Complexity:** **M** (`REM-T03` — source complete)
- **Code Changes Necessary:** **No** (**`IMPLEMENTED`**; verification deferred as **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**), plus separate **`DEPLOYMENT_ONLY`** operational provisioning (`DB-HARDEN-01-OPS`) on target PostgreSQL instances.
- **External Runtime Verification Necessary:** **Yes** (deferred Tier A & Tier B disposable PostgreSQL 18.6 role-enforcement proof, plus live `factory doctor` check against persistent target PostgreSQL after provisioning)
- **Separate Human Authorization Necessary:** **Yes** (deferred Tier A/Tier B verification authorization + separate persistent DB provisioning/credential authorization)

### 3.3. `P3H-004` — Antigravity Token Telemetry (`NULL` Tokens / Binding Turn & Wall-Clock Caps — Owner Decision `UNRES-01` Option B)
- **Exact Approved Requirement:** *"Either upgrade the Antigravity provider/bridge interface to emit measured token counts or formally document per-task turn/wall-clock caps as the binding budget control for Antigravity tasks."* (`PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md` §11 & §14 #8; `MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` §8.2; `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` `UNRES-01`).
- **Current Implementation Status:** **RESOLVED VIA OWNER DECISION `UNRES-01` (Option B Selected): `IMPLEMENTED` (binding `max_turns` + configurable wall-clock `toolTimeoutMs` + honest `NULL` token reporting; new `toolTimeoutMs` config wiring is `NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`; external upstream token telemetry integration deferred to `OPTIONAL_FUTURE_SCOPE`).**
- **Existing & Newly Implemented Source Evidence:**
  - `migrations/0003_nullable_usage_metrics.sql` — stores `NULL` for unreported provider tokens (never fabricates `0`).
  - `packages/core/src/budget/enforcer.ts` & `packages/core/src/cost/aggregator.ts` — tracks `hasUnknownTokenMetrics`, enforces `maxTurns` pre-call, and marks cost reports `overallComplete: false` when tokens are unknown.
  - `packages/worker/src/antigravity/executor.ts` & `result-adapter.ts` — enforces `maxTurns`, enforces `toolTimeoutMs` (default `150_000ms`), fails closed when `requireHardProviderTokenCap: true`, and preserves honest `"unknown"`/`NULL` token reporting.
  - `packages/core/src/config/{types,loader}.ts`, `apps/cli/src/composition/runtime.ts`, `factory.config.example.yaml`, `.env.example` *(`FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` `UNRES-01` Option B)* — exposed operator-configurable `providers.antigravity.toolTimeoutMs` (`FACTORY_ANTIGRAVITY_TOOL_TIMEOUT_MS`) and wired it directly into `AntigravitySmallLocalExecutor`.
- **Missing Implementation:** **None.** External upstream `agy` CLI / `bridge.py` token telemetry integration is formally deferred to **`OPTIONAL_FUTURE_SCOPE`**.
- **Dependencies:** Deferred verification (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`) for the new `toolTimeoutMs` config wiring.
- **Priority:** **P2 (Closed via Owner Decision `UNRES-01` Option B)**
- **Estimated Complexity:** **S** (Complete)
- **Code Changes Necessary:** **No** (`IMPLEMENTED` for Option B; Option A deferred to `OPTIONAL_FUTURE_SCOPE`)
- **External Runtime Verification Necessary:** **No** for Option B policy closure (standard live runtime verification during `P4-M1`)
- **Separate Human Authorization Necessary:** **Completed** (`UNRES-01` decided in `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`; Option A would require separate future authorization)

### 3.4. `P3H-005` — External Antigravity Bridge (`smart-agent-routing/bridge.py`) Version Control & Pinned Releases (Owner Decision `UNRES-02`)
- **Exact Approved Requirement:** Place external `D:\Coding\AI-Tool\smart-agent-routing\bridge.py` under dedicated Git version control with pinned release tags/commits, checksums, and reproducible provisioning (`PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md` §11 & §14 #7; `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` `UNRES-02`).
- **Current Implementation Status:** **External operational/repository task (`DEPLOYMENT_ONLY`). Owner Decision `UNRES-02` explicitly deferred optional `GameFactory`-side `expectedBridgeSha256` implementation to `OPTIONAL_FUTURE_SCOPE` while preserving deployment-time bridge version pinning requirements.**
- **Existing Source Evidence:**
  - `docs/PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md:56, 201, 215, 262` (checksum-verified Phase 3 backup `p3i-008-4a22d1e13d3a76a6`).
  - `packages/worker/src/antigravity/mcp-client.ts` & `apps/cli/src/doctor.ts` — spawns configured stdio bridge command with allowlisted env and verifies real MCP handshake + tool schemas.
- **Missing Implementation:** **None inside `D:\Coding\AI-Tool\GameFactory`.** External `smart-agent-routing` Git repository initialization, tagging, lockfile/venv reproducibility, and checksum manifest remain **`DEPLOYMENT_ONLY`** (`OP-07`); optional `expectedBridgeSha256` runtime check is **`OPTIONAL_FUTURE_SCOPE`** (`UNRES-02`).
- **Dependencies:** External access/ownership of `D:\Coding\AI-Tool\smart-agent-routing` (outside GameFactory workspace).
- **Priority:** **P1 (Pre-Production Reproducibility Blocker — Operational)**
- **Estimated Complexity:** **S** (external Git repo + release tagging + provisioning script)
- **Code Changes Necessary:** **No** (`DEPLOYMENT_ONLY`; optional `expectedBridgeSha256` deferred to `OPTIONAL_FUTURE_SCOPE`)
- **External Runtime Verification Necessary:** **Yes** (`factory doctor` real MCP handshake against the pinned Git-provisioned bridge)
- **Separate Human Authorization Necessary:** **Yes** (external repository initialization & release pinning outside this repo)

### 3.5. `V5R-001` — Release Signing Cleanup OS-Level TOCTOU Residual
- **Exact Approved Requirement:** Mitigate the narrow OS kernel TOCTOU window between `lstatSync` and `unlinkSync` during signing-output error cleanup in production environments (`PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md` §9 & §11; `PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md` §8.1; `PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md` §4).
- **Current Implementation Status:** **Application-layer mitigation ALREADY COMPLETED; production infrastructure mitigation is `DEPLOYMENT_ONLY`.**
- **Existing Source Evidence:**
  - `packages/core/src/release/signer.ts:340-449` — kernel-atomic `O_CREAT | O_EXCL | O_WRONLY` (+ `O_NOFOLLOW` where supported), `captureRegularFileIdentity` (`dev`, `ino`, `birthtimeNs`), and `unlinkRegularFileIfIdentityMatches` verifying both OS file identity and SHA-256 before `unlinkSync`.
  - `apps/cli/src/commands.ts:3223-3245` — invokes `unlinkRegularFileIfIdentityMatches` on post-signing DB registration rollback.
- **Missing Implementation:** **None in Factory TypeScript source** (Node.js `node:fs` has no portable atomic `unlink_by_fd` across Windows/POSIX). Production closure requires dedicated single-job isolated CI runner OS/container accounts and non-shared per-job signing directories where no co-tenant process holds write access.
- **Dependencies:** Production CI/runner infrastructure provisioning (paired with `V5R-002`).
- **Priority:** **P1 (Pre-Production Signing Hardening)**
- **Estimated Complexity:** **S** (CI runner account/container isolation)
- **Code Changes Necessary:** **No** (`DEPLOYMENT_ONLY`)
- **External Runtime Verification Necessary:** **Yes** (verify isolated runner permissions & ACLs in production signing environment)
- **Separate Human Authorization Necessary:** **Yes** (production CI infrastructure configuration)

### 3.6. `V5R-002` — Same-OS-User Filesystem Isolation Across Worktrees & Artifacts
- **Exact Approved Requirement:** Isolate production CI/runner worktree, artifact storage, and signing directories across separate OS/container accounts rather than running all processes under one shared local OS user (`PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md` §9 & §11; `PHASE4_CURRENT_STATE_GAP_ANALYSIS_v0.1.md` §8.1).
- **Current Implementation Status:** **Application-layer confinement & env sanitization ALREADY COMPLETED; OS/container account separation is `DEPLOYMENT_ONLY`.**
- **Existing Source Evidence:**
  - `packages/core/src/artifacts/fs-guard.ts`, `packages/core/src/artifacts/local-store.ts`, `packages/core/src/multi-project/isolation.ts`, `packages/core/src/guardrails/path-guard.ts`, `packages/contracts/src/subprocess-env.ts`, `apps/cli/src/commands.ts:2450-2596`.
- **Missing Implementation:** **None in Factory TypeScript source.** Requires OS user/group separation, container/VM isolation, and NTFS/POSIX directory ACLs in staging/production CI runners.
- **Dependencies:** Production CI/runner infrastructure provisioning (paired with `V5R-001`).
- **Priority:** **P1 (Pre-Production Security Hardening)**
- **Estimated Complexity:** **S** (CI/OS account & ACL setup)
- **Code Changes Necessary:** **No** (`DEPLOYMENT_ONLY`)
- **External Runtime Verification Necessary:** **Yes** (verify OS ACLs prevent worker accounts from reading signing keystores or mutating artifact buckets)
- **Separate Human Authorization Necessary:** **Yes** (production infrastructure provisioning)

### 3.7. `QA-DEV-01` — Manual Android Physical Device Smoke Test
- **Exact Approved Requirement:** Perform manual human installation, cold-start launch, interaction, UI rendering, stability, and device-specific verification of Android builds on real target Android hardware using [ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md), followed by an explicit human `factory review` decision (`ADR-04`, `ADR-11`, `FCT-P2-02`, `PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md` §10, §11 & §14 #6).
- **Current Implementation Status:** **Checklist & review CLI ALREADY IMPLEMENTED; manual physical device execution pending.**
- **Existing Source Evidence:** `docs/ANDROID_MANUAL_QA_CHECKLIST.md`, `apps/cli/src/commands.ts` (`factory review checklist`, `factory review --decision approve|rework|block`).
- **Missing Implementation:** **None** (automated gameplay QA is permanently forbidden by `ADR-04`).
- **Dependencies:** Completion of Factory implementation (`BATCH-REM-01`) + live Android APK/AAB build generated during `P4-M1` / release-candidate run + physical Android test device.
- **Priority:** **P0 (Production / Release Blocker — Mandatory Human Gate)**
- **Estimated Complexity:** **S** (manual human test session)
- **Code Changes Necessary:** **No** (`MANUAL_VALIDATION`)
- **External Runtime Verification Necessary:** **Yes** (physical Android device installation & manual playtest)
- **Separate Human Authorization Necessary:** **Yes** (human QA execution & explicit `factory review` approval)

### 3.8. Non-Local `P3H-001-F03` Rollout
- **Exact Approved Requirement:** Run the read-only Appendix B SQL preflight query against every existing non-local PostgreSQL database to verify `0` anomalous `features.active_spec_revision_id IS NULL` + approved `spec_approvals` rows, obtain separate rollout authorization, and deploy the already-approved fail-closed runtime tightening (`ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md` §4, §8, §17 #3, Appendix B).
- **Current Implementation Status:** **Code ALREADY IMPLEMENTED & locally verified (`IMPLEMENTED_LOCALLY_ADR_APPROVED_PENDING_ROLLOUT`); non-local preflight & rollout pending.**
- **Existing Source Evidence:**
  - `packages/core/src/workflow/engine.ts` (`checkFeatureCompletionEligibility`, `assertSpecRevisionApproved`).
  - `packages/core/src/workflow/spec-governance.ts` (`classifySpecRevisionGovernanceStatus`, `inspectSpecRevision`, `approveSpecRevision` exactReplay).
  - `packages/core/test/p3h001-f03-active-revision-contract.test.mjs` (passing in `178/178` Tier A).
  - Read-only preflight SQL documented in `ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md:363-384`.
- **Missing Implementation:** **None.** Zero schema migration required (`0001`–`0008` unchanged).
- **Dependencies:** Target non-local PostgreSQL access + Appendix B read-only preflight (`0 rows`; any anomalous rows require separately authorized data reconciliation before rollout).
- **Priority:** **P0 (Deployment Gate Before Non-Local Runtime Activation)**
- **Estimated Complexity:** **S** (operational preflight + deployment)
- **Code Changes Necessary:** **No** (`DEPLOYMENT_ONLY`)
- **External Runtime Verification Necessary:** **Yes** (run read-only Appendix B preflight query on target DB)
- **Separate Human Authorization Necessary:** **Yes** (Gate 2 preflight review & Gate 3 explicit rollout authorization per ADR P3H-001 v1.1 Appendix B)

### 3.9. Persistent PostgreSQL Deployment (`GATE-PG-DEPLOY-PERSISTENT` — Migrations `0001`–`0009` & Legacy Baseline Cutover)
- **Exact Approved Requirement:** Apply approved migrations `0001`–`0009` (specifically additive `migrations/0009_spec_revision_source_baselines.sql` on existing DBs) to persistent PostgreSQL, verify `factory doctor` DB checksums, run read-only `factory spec verify-baseline --preflight-all`, and explicitly human-verify any legacy active revisions lacking an A2 baseline row with zero automatic backfill or synthetic approvals (`PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md` §8 #1 & §9; `PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_APPROVED.md` §6.4, §7.3).
- **Current Implementation Status:** **Schema & CLI ALREADY IMPLEMENTED and verified on real PostgreSQL 18.6 in Tier B (`14/14` assertions PASS); persistent DB deployment NOT_AUTHORIZED.**
- **Existing Source Evidence:**
  - `migrations/0001_initial_factory_schema.sql` through `migrations/0009_spec_revision_source_baselines.sql`.
  - `packages/core/src/repositories/migrations.ts`, `apps/cli/src/commands.ts:303-326` (`factory db migrate`).
  - `apps/cli/src/operator-actions.ts` (`factory spec verify-baseline --preflight-all`).
  - `docs/implementation/PHASE4_FINAL_TIERB_VERIFICATION_EVIDENCE_2026-11-25.md`.
- **Missing Implementation:** **None for migration `0009` or cutover CLI.** *(Note: `REM-T03` adds `0009` to `doctor.ts`'s `MANDATORY_SCHEMA_MIGRATIONS` and adds least-privilege role support so `factory db migrate` runs cleanly under the dedicated `migrator` role.)*
- **Dependencies:** `REM-T03` (`DB-HARDEN-01`), `P3H-001-F03` read-only preflight, Git commit governance on approved codebase, and separate `GATE-PG-DEPLOY-PERSISTENT` authorization.
- **Priority:** **P0 (Operational Activation Prerequisite for `P4-M1` and Production)**
- **Estimated Complexity:** **S** (migration application + human preflight cutover)
- **Code Changes Necessary:** **No** (`DEPLOYMENT_ONLY`; `REM-T03` covers role-profile/doctor support)
- **External Runtime Verification Necessary:** **Yes** (`factory db migrate`, `factory doctor`, `factory spec verify-baseline --preflight-all` on target persistent DB)
- **Separate Human Authorization Necessary:** **Yes** (`GATE-PG-DEPLOY-PERSISTENT` explicit Human System Owner authorization + explicit human baseline verification for any legacy active revisions)

### 3.10. `P4-M1` — Integrated Multi-Task Runtime Validation Milestone (*First Complete Multi-Task Unity Feature Production Acceptance*)
- **Exact Approved Requirement:** Execute a live multi-task Unity feature (e.g., 5-task *Interactive Market Stall* covering `asset_script`, `codex`, `antigravity`, Unity Editor Builder scene assembly, and `ci_build` Android Development APK) through `factory run feature` against persistent PostgreSQL, real Unity Editor, live Codex SDK & Antigravity MCP workers, explicit Human Review (`per_task` / `milestone_only`), Model A `eligibleForCompletion = true`, and 3-phase fenced `factory feature merge` — with zero production signing, zero store publishing, and zero automated gameplay QA (`PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md` §4; `PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md` §8 #2; `PHASE4_IMPLEMENTATION_BACKLOG_v0.1_PROPOSED.md` §5).
- **Current Implementation Status:** **100% of Factory runtime orchestration, worker, Unity, asset, baseline, provenance, and CLI code ALREADY IMPLEMENTED & contract/DB-verified (`178/178` Tier A + `14/14` Tier B PG, including deterministic 5-task simulations in `p4t11-feature-workflow-runner.test.mjs`); live runtime execution DEFERRED / NOT_AUTHORIZED.**
- **Existing Source Evidence:** `packages/core/src/dispatcher/feature-runner.ts`, `apps/cli/src/composition/runtime.ts`, `apps/cli/src/commands.ts`, `packages/core/test/p4t11-feature-workflow-runner.test.mjs`, `samples/item-selection-slice/*`.
- **Missing Implementation:** **None in Factory Control Plane / Worker / Integration source code.** (Runtime feature spec inputs for the live demo — e.g., generated via `factory spec generate` or authored as a runtime 4-file v1.1 spec bundle — are runtime inputs, not Factory implementation code.)
- **Dependencies:** Factory Implementation Complete (`BATCH-REM-01` + `GATE-REM-TIERB` approved), Git commit governance, persistent PostgreSQL deployment (`GATE-PG-DEPLOY-PERSISTENT`), `P3H-001-F03` preflight, real `factory doctor` PASS (Unity, Android SDK/NDK/JDK, PG, Git, Codex credentials, Antigravity MCP bridge), and explicit `Gate 4` Human System Owner authorization.
- **Priority:** **P0 (Primary Integrated Runtime Validation Milestone)**
- **Estimated Complexity:** **M** (live multi-step runtime execution + human reviews)
- **Code Changes Necessary:** **No** (`IMPLEMENTED_RUNTIME_NOT_VERIFIED`)
- **External Runtime Verification Necessary:** **Yes** (real PostgreSQL, real Unity Editor `-batchmode`, real Codex SDK, real Antigravity MCP bridge, real Git worktrees, real Android Development APK build)
- **Separate Human Authorization Necessary:** **Yes** (`Gate 4` explicit Human System Owner authorization + human spec approval, baseline verification, task reviews, and merge execution)

### 3.11. Additional Remaining Items Identified Across Approved Documents & Codebase Audit

#### 3.11.1. Live Runtime Verification of Implemented P1/P2/P3 Subsystems (Non-`P4-M1` Paths)
- **Exact Approved Requirement:** Verify live runtime execution of implemented Factory features not exercised during single-task Phase 3 acceptance: `FCT-P1-01` (`factory spec generate` live strong-LLM 4-file generation), `FCT-P1-03`/`P1-04` (live Unity `ImportAssets`/`BuildScene`/`BuildPrefabs` + `ZeroLlmAssetPipeline`), `FCT-P1-05` (live Codex SDK `core_complex`), `FCT-P1-07` (live provider prompt-cache hit telemetry), `FCT-P1-08` (live `compile_retry` fenced rollback & human `rework` cycle), `FCT-P2-01` (live Unity Android `aab` and `release_candidate` build), `FCT-P2-03` (live keystore APK/AAB signing after `SEC-CLI-01`), `FCT-P3-01` (live 2-slot / multi-project isolation), and `FCT-P3-02` (live multi-category cost reporting).
- **Current Implementation Status:** **Source implemented & Tier A/B verified; live runtime execution not yet performed.**
- **Existing Source Evidence:** `apps/cli/src/composition/{runtime,spec-client,ci-build-port,task-config}.ts`, `packages/worker/src/*`, `integrations/{unity,assets}/src/*`, `packages/core/src/{release,multi-project,cost}/*`.
- **Missing Implementation:** **None** (except `SEC-CLI-01` for production signing, already tracked in §3.1).
- **Dependencies:** Factory Implementation Complete (`BATCH-REM-01`) + operational environment activation + separate runtime authorization.
- **Priority:** **P1** (live `P1`/`P2-01` paths covered during `P4-M1`; live `P2-03` signing & `P3-01` 2-slot verified prior to production release/scale).
- **Estimated Complexity:** **M**
- **Code Changes Necessary:** **No** (`IMPLEMENTED_RUNTIME_NOT_VERIFIED`)
- **External Runtime Verification Necessary:** **Yes**
- **Separate Human Authorization Necessary:** **Yes**

#### 3.11.2. Git Branch & Commit Governance on Approved Phase 4 Working Tree
- **Exact Approved Requirement:** Record clean Git commit(s) for the formally approved `P4-T07`–`P4-T15` + `TIERB-P1-25006` implementation, tests, and approval documents before starting new implementation batches (`PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md` §6.2 & §9).
- **Current Implementation Status:** `main` HEAD is at `3256f2d` (`P4-T01`–`P4-T06` committed); approved `P4-T07`–`P4-T15` + `TIERB-P1-25006` files are currently clean and verified in the uncommitted working tree (`git status --short` confirmed).
- **Existing Source Evidence:** [PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md](PHASE4_FINAL_HUMAN_APPROVAL_2026-11-25_APPROVED.md) §6.2–§6.3 (SHA-256 inventory).
- **Missing Implementation:** **None.**
- **Dependencies:** Separate Human System Owner Git commit authorization.
- **Priority:** **P0 (Operational Prerequisite Before Coding `BATCH-REM-01`)**
- **Estimated Complexity:** **XS**
- **Code Changes Necessary:** **No** (`DEPLOYMENT_ONLY` — repository governance only)
- **External Runtime Verification Necessary:** **No**
- **Separate Human Authorization Necessary:** **Yes** (explicit Git commit authorization; push remains separately gated)

#### 3.11.3. Owner Scope Decisions (`UNRES-01` through `UNRES-04` — Resolved Under `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`)

All `4` previously unresolved scope questions have been formally decided by the Human System Owner under `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` and recorded here without modifying any historical approved architecture documents:

| Decision ID | Related Item | Human System Owner Decision | Implementation & Classification Outcome |
|---|---|---|---|
| **`UNRES-01`** | `P3H-004` | **Option B Selected:** Use binding turn (`max_turns`) and wall-clock execution limits (`toolTimeoutMs`) as the binding Antigravity budget control; preserve honest `NULL` reporting for unavailable upstream token telemetry; defer external upstream token telemetry integration. | **`IMPLEMENTED`** (`providers.antigravity.toolTimeoutMs` / `FACTORY_ANTIGRAVITY_TOOL_TIMEOUT_MS` wired in `packages/core/src/config/` & `apps/cli/src/composition/runtime.ts`, `NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`); Option A external telemetry -> **`OPTIONAL_FUTURE_SCOPE`**. |
| **`UNRES-02`** | `P3H-005` | **Defer Optional `expectedBridgeSha256`:** Defer optional GameFactory-side `expectedBridgeSha256` implementation; preserve deployment-time external bridge version pinning requirements. | Optional `expectedBridgeSha256` -> **`OPTIONAL_FUTURE_SCOPE`**; external `smart-agent-routing` Git/tag/checksum pinning preserved under **`DEPLOYMENT_ONLY`** (`OP-07`). |
| **`UNRES-03`** | `SEC-CLI-01` | **Implement Both Mechanisms:** Implement **both** `verified_signed_approver` and `verified_ci_oidc`; a verified CI workload identity must **not** automatically qualify as human approval. | **`IMPLEMENTED`** in `REM-T01` & `REM-T02` (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`), enforcing strict separation between CI workload authentication and human approval authorization. |
| **`UNRES-04`** | `FCT-P2-05` *(Optional iOS)* | **Defer Optional macOS/iOS Signing Extensions:** Defer optional macOS/iOS signing extensions; preserve `DEFERRED_PLATFORM_UNAVAILABLE` on Windows. | **`OPTIONAL_FUTURE_SCOPE`**; `DEFERRED_PLATFORM_UNAVAILABLE` preserved unchanged on Windows. |

---

## 4. Implementation, Verification, Deployment & Optional Scope Classification

### Summary Count by Classification Category (Post-`FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`)

| Category | Meaning | Item Count | Concrete Items |
|---|---|---:|---|
| **`IMPLEMENTED` (Source Complete — `NOT_VERIFIED`)** | Mandatory remaining Factory tasks implemented in source under `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`; all testing/typecheck/build/doctor/DB verification explicitly deferred by Human System Owner | **`3` tasks** *(verification status: `NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`)* | **`REM-T01`** (`SEC-CLI-01` Verified Approver Identity Core — both `verified_signed_approver` & `verified_ci_oidc` + `UNRES-01` Option B `toolTimeoutMs`), **`REM-T02`** (`SEC-CLI-01` Release & Publish CLI Integration), **`REM-T03`** (`DB-HARDEN-01` Multi-Role DB Profiles, `scripts/provision-postgres-roles.sql`, `factory doctor` role posture & `0009` parity) |
| **`REQUIRED_IMPLEMENTATION`** | Mandatory Factory functionality or safety controls still unimplemented in source | **`0` mandatory tasks** | **None (`0` remaining mandatory unfinished implementation tasks)** |
| **`NOT_VERIFIED`** | Code exists in repository, but verification (build/typecheck/tests/Tier B and/or live runtime execution) has not yet been executed | **`3` deferred source-verification suites + `9` live runtime verification streams** | **Deferred new-source verification (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`):** `REM-T01`, `REM-T02`, `REM-T03` (typecheck, build, Tier A tests, Tier B disposable PostgreSQL least-privilege role proof, `factory doctor` run). **Deferred live runtime verification (`IMPLEMENTED_RUNTIME_NOT_VERIFIED`):** `P4-M1` integrated multi-task E2E milestone; live `FCT-P1-01` Spec Gen; live `FCT-P1-03`/`P1-04` Unity `ImportAssets`/`BuildScene`/`BuildPrefabs` & Asset Pipeline; live `FCT-P1-05` Codex SDK; live `FCT-P1-07` prompt cache-hit telemetry; live `FCT-P1-08` compile-retry rollback & rework; live `FCT-P2-01` Android AAB & `release_candidate`; live `FCT-P2-03` keystore signing; live `FCT-P3-01`/`P3-02` 2-slot multi-project & cost telemetry |
| **`DEPLOYMENT_ONLY`** | Environment config, credentials, migrations, infrastructure isolation, or repo governance (zero new Factory code) | **`7` operational items** (`NOT_AUTHORIZED`) | Phase 4 + `REM-T01`–`REM-T03` working-tree Git commit governance; `P3H-001-F03` non-local preflight & rollout; `DB-HARDEN-01-OPS` target PG role/TLS provisioning (`scripts/provision-postgres-roles.sql`); `GATE-PG-DEPLOY-PERSISTENT` persistent PG migrations `0001`–`0009` & legacy baseline cutover; `P3H-005` external `smart-agent-routing` Git/tag/checksum provisioning; `V5R-001` isolated signing runner accounts/dirs; `V5R-002` OS/container account & ACL isolation |
| **`MANUAL_VALIDATION`** | Explicit human verification (permanently non-automated per `ADR-04`) | **`2` manual gates** (`DEFERRED`) | `QA-DEV-01` physical Android device smoke test ([ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md)); manual human Unity Editor Play Mode review during `P4-M1` / `FCT-P1-10` |
| **`OPTIONAL_FUTURE_SCOPE`** | Explicitly excluded or deferred beyond currently approved Factory scope | **`10` optional/excluded items** | Optional macOS/Xcode iOS IPA execution & signing extensions (`FCT-P2-05` & `UNRES-04`); optional GameFactory-side `expectedBridgeSha256` (`UNRES-02`); external `agy`/`bridge.py` upstream token emission (`P3H-004` / `UNRES-01` Option A); second game engine adapter (`ADR-02` / `FCT-P3-03` — ACR required); Web Dashboard UI; Model B persisted feature finalization (`ADR P3H-001 v1.1`); remote `object_storage` backend plugin; concrete vendor `vault:` SecretStore plugin; concrete vendor generative asset API plugins; permanently excluded `P4-DEC-003` Options B/C & automated gameplay QA (`ADR-04`) |
| **`ALREADY_COMPLETED` (Historical Approved Baseline)** | Implemented, contract/DB-verified, and formally approved prior to `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` | **`24+` approved baselines** *(preserved untouched)* | `FCT-P0-01`–`FCT-P0-12`, `FCT-P1-02`, `FCT-P1-06`, `FCT-P1-09`, `FCT-P2-04`, `FCT-P3-03` (boundary), `P3H-001`–`P3H-003`, `P3I-003`–`P3I-009`, `V5R-001` (app-layer identity-guarded unlink), `V5R-002` (app-layer confinement), `P3H-004` (fail-honest `NULL` tokens & `max_turns`/timeout guards), and **all 15 Phase 4 tasks `P4-T01`–`P4-T15` (`178/178` Tier A + `5/5` groups / `14/14` PG Tier B)** |

> **Actual Remaining Mandatory Implementation Count:** **`0` mandatory unfinished implementation tasks.** All `3` mandatory tasks (`REM-T01`, `REM-T02`, `REM-T03`) are now **`IMPLEMENTED`** in repository source with verification honestly recorded as **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`**.

---

## 5. Implementation Batch Execution Status (`BATCH-REM-01`)

All `3` mandatory tasks (`REM-T01` -> `REM-T02` -> `REM-T03`) were implemented sequentially in repository source under `FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001` with **zero schema migrations modified (`migrations/0001`–`0009` 100% untouched)**, **zero historical architecture docs modified**, and **zero existing test files modified**.

- **`REM-T01` (`SEC-CLI-01` Core):** **`IMPLEMENTED`** · Verification: **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** *(new test authoring & execution deferred by Owner)*.
- **`REM-T02` (`SEC-CLI-01` Release & Publish CLI Integration):** **`IMPLEMENTED`** · Verification: **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** *(new test authoring & execution deferred by Owner)*.
- **`REM-T03` (`DB-HARDEN-01` Multi-Role DB Support, SQL Provisioning Script & Doctor Hardening):** **`IMPLEMENTED`** · Verification: **`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`** *(new Tier A/Tier B test authoring, `factory doctor` execution, and SQL script execution deferred by Owner)*.

*(Detailed task specifications originally proposed in `FACTORY-REMAINING-SCOPE-001` are preserved below for historical traceability; see [FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md](FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md) for the exact implemented file inventory and symbol-level summary.)*

### Batch 1 (`BATCH-REM-01`) — Pre-Production Security & Hardening Closure (`REM-T01` -> `REM-T02` -> `REM-T03`)

**Batch Goal:** Close the remaining two mandatory Factory security/hardening implementation gaps (`SEC-CLI-01` and `DB-HARDEN-01`) so production release signing, separate publishing approval, and least-privilege PostgreSQL multi-role operation are fully implemented and contract-verified without reopening Phase 4.

**Internal Execution Order:** `REM-T01` -> `REM-T02` -> `REM-T03` (sequential inside one batch so shared config/CLI files are updated cleanly once, producing ONE consolidated diff and ONE Human System Owner review).

---

#### Task `REM-T01` — Verified Approver Identity Verifier (`verified_signed_approver` & `verified_ci_oidc`) and Trust Policy Config (`SEC-CLI-01` Core)

- **Objective:** Implement deterministic, 0-LLM cryptographic verification for human release and publishing approvals supporting `verified_signed_approver` (detached asymmetric signature over a canonical approval payload verified via `node:crypto` against pinned operator public keys) and `verified_ci_oidc` (OIDC JWT verification against configured issuer, audience, allowed human subjects/claims, time bounds, and pinned/JWKS public keys) per `UNRES-03` Owner selection.
- **Required Source Changes:**
  - `packages/core/src/config/types.ts`, `packages/core/src/config/loader.ts`, `packages/core/src/config/secrets.ts`, `factory.config.example.yaml`, `signing.policy.example.yaml`, `.env.example`:
    - Add additive typed `signing.approverIdentity` policy configuration:
      - `signedApprovers`: array of pinned trusted human approver identities (`keyId`, `actor`, `algorithm` in `ed25519 | ecdsa-p256 | rsa-pss-sha256`, `publicKeyPath` or `publicKeyPem`, `enabled`) — strictly public keys only (reject any private key material fail-closed via `detectInlineSecretIssues`!).
      - `ciOidc`: optional allowlisted OIDC trust policies (`issuer`, `audience`, `jwksPath` or pinned PEM keys / explicit `jwksUri` opt-in, `actorClaim`, `allowedSubjects` / `allowedActors`, `maxClockSkewSeconds`, `maxTokenLifetimeSeconds`, required repository/ref/environment claims).
    - Ensure any OIDC token environment variables are never logged or leaked into subprocess environments (`V4R-002`).
  - `packages/core/src/release/identity-verifier.ts` (new), `packages/core/src/release/types.ts`, `packages/core/src/release/errors.ts`, `packages/core/src/release/index.ts`:
    - Define canonical deterministic signing/verification payload schemas for both `release_approval` (bound strictly to `projectId`, `featureRecordId`, `specRevisionId`, `specRevision`, `snapshotHash`, `artifactId`, `artifactSha256`, `releaseChannel`, `decision`, `actor`, `idempotencyKey`, `issuedAt`, `expiresAt`) and `publish_approval` (bound strictly to `projectId`, `featureRecordId`, `specRevisionId`, `releaseApprovalId`, `signedArtifactId`, `signedArtifactSha256`, `storeTarget`, `releaseChannel`, `decision`, `actor`, `idempotencyKey`, `issuedAt`, `expiresAt`).
    - Implement `verifySignedApproverEvidence()` using Node's built-in `node:crypto` (zero external crypto dependencies, zero LLM) enforcing: pinned non-revoked key lookup, canonical JSON digest verification, valid signature, non-expired window, anti-AI human actor check (`assertHumanReviewActor`), exact actor-to-key binding, and exact artifact/revision/channel/decision binding.
    - Implement `verifyCiOidcIdentityEvidence()` enforcing: strict JWT structure & allowed asymmetric algorithms (`RS256`, `ES256`, `EdDSA`; `alg: "none"` and symmetric `HS*` unconditionally rejected!), signature verification against pinned/JWKS key matching `kid`, exact `iss`/`aud`/`exp`/`nbf`/`iat` validation, allowed subject/claims enforcement, anti-AI actor verification, and binding to the approval request.
    - Return structured non-secret `VerifiedApproverIdentityResult` (`identityAssuranceLevel`, `actor`, `verificationMethod`, `keyId` / `issuer`, `subject`, `publicKeySha256`, `evidenceDigestSha256`, `verifiedAtUtc`) for durable persistence in `audit_events.payload_json`.
  - `packages/core/test/rem-t01-verified-approver-identity.test.mjs` (new): Comprehensive Tier A deterministic tests covering valid Ed25519/ECDSA/RSA-PSS signed approvals, valid RS256/ES256 OIDC JWTs, expired tokens/envelopes, `alg:none`/HS256 downgrade attacks, untrusted keys/issuers, subject mismatch, actor spoofing, artifact/SHA-256/channel/revision tampering, private-key-in-config rejection, and AI/bot actor rejection.
- **Dependencies:** Clean Phase 4 Git baseline commit; Human System Owner confirmation of `UNRES-03`.
- **Acceptance Criteria:**
  1. Zero external LLM calls and zero new runtime npm dependencies (built strictly on Node.js `node:crypto`).
  2. Forged, expired, algorithm-downgraded, untrusted-key, untrusted-issuer, tampered-payload, or AI-actor identity evidence fails closed with deterministic `REL_UNTRUSTED_APPROVER_IDENTITY` / `REL_INVALID_IDENTITY_EVIDENCE` errors.
  3. Inline private keys in YAML config are rejected fail-closed (`CFG_INLINE_SECRET_FORBIDDEN`).
  4. Verified evidence binds strictly to exact `(artifactId, artifactSha256, releaseChannel, specRevisionId, snapshotHash)` (and `releaseApprovalId` + `storeTarget` for publish approvals) so evidence cannot be replayed across artifacts or channels.
- **Verification Approach:** Tier A (`corepack pnpm run typecheck && corepack pnpm run test` — reported as `UNIT_CONTRACT_PASS`).
- **Human Authorization Boundary:** Separate Human System Owner authorization required to start `BATCH-REM-01` and confirm `UNRES-03` trust policy design before any source edits begin.

---

#### Task `REM-T02` — Verified Release & Publish Approval CLI Integration (`SEC-CLI-01` CLI & Publish Gate Wiring)

- **Objective:** Wire `REM-T01`'s cryptographic verifier into `factory release approve` (removing the production signing deadlock while preserving `trusted_local_cli_unauthenticated` default for unverified local invocations) and add missing CLI commands `factory publish approve` and read-only `factory publish check` backed by `recordPublishApproval()` and `evaluatePublishingGate()` — strictly preserving zero automatic store uploads (`allowAutoPublish: false`).
- **Required Source Changes:**
  - `apps/cli/src/args.ts`, `apps/cli/src/index.ts`, `apps/cli/src/commands.ts`:
    - Extend `factory release approve` with optional mutually exclusive verified-identity flags:
      - `--signed-approval <path>` (reads canonical signed approval envelope JSON from a regular non-symlink file via `assertRegularNonSymlinkFile`, verifies through `verifySignedApproverEvidence()` against `config.signing.approverIdentity`, and persists `identityAssuranceLevel: "verified_signed_approver"` + non-secret cryptographic proof in `audit_events`).
      - `--oidc-token-env <ENV_VAR>` (reads CI OIDC JWT strictly from an environment variable — NEVER as a plaintext CLI arg to avoid shell history/ps exposure! — verifies through `verifyCiOidcIdentityEvidence()`, and persists `identityAssuranceLevel: "verified_ci_oidc"` + non-secret proof in `audit_events`).
      - **Forbidden:** Never expose any `--identity-level` or `--allow-unverified` flag; omitting verified flags preserves honest `trusted_local_cli_unauthenticated` behavior (which remains blocked fail-closed by `factory release sign`).
    - Add `factory publish approve --project <key> --feature <id> --release-approval <uuid> --signed-artifact <uuid> --store <google_play|app_store_connect|internal_distribution> --channel <channel> --actor <human> [--decision approved|rejected] [--note <text>] [--signed-approval <path> | --oidc-token-env <ENV_VAR>] [--idempotency-key <key>] [--json]`:
      - Enforces exact ownership, non-quarantined A2 source baseline & lineage (`P4-T09` parity), verified `PASS` signing-event chain, verified identity (or honest `trusted_local_cli_unauthenticated` when unverified, blocked by `evaluatePublishingGate`), and calls `repos.artifactsRelease.recordPublishApproval()`.
      - Explicitly reports `published: false` (recording publish approval NEVER uploads to a store).
    - Add read-only `factory publish check --project <key> --feature <id> --signed-artifact <uuid> --store <target> --channel <channel> [--json]`:
      - Runs strictly inside `REPEATABLE READ READ ONLY` snapshot, verifies on-disk signed artifact SHA-256 via `runtime.artifactStore`, evaluates `evaluatePublishingGate()` (`requireVerifiedApproverIdentity: true`), and reports `AUTHORIZED` / `BLOCKED` truthfully (`0` DB writes, `0` uploads, `0` LLM calls).
  - `docs/cli-usage.md` & `docs/release-signing-policy.md`: Document verified `release approve`, `publish approve`, and `publish check` workflows, security invariants, and non-secret audit fields.
  - `apps/cli/test/rem-t02-verified-release-and-publish-cli.test.mjs` (new): Tier A CLI tests proving:
    1. Plain `factory release approve` still records `trusted_local_cli_unauthenticated` and `factory release sign` remains blocked (`REL_UNTRUSTED_APPROVER_IDENTITY`).
    2. `factory release approve --signed-approval <valid>` and `--oidc-token-env <valid>` persist `verified_signed_approver` / `verified_ci_oidc`, and unlock `evaluateReleaseSigningGate()` in `factory release sign` (while still enforcing `FACTORY_RELEASE_SIGNING_ENABLED=true`, non-development build config, Model A completion, and non-quarantined A2 baseline!).
    3. Tampered/untrusted/symlinked approval files or spoofed flags fail closed (`0` DB writes).
    4. `factory publish approve` + `factory publish check` enforce separate `PASS` signing-event chain + verified identity + `published: false`.
- **Dependencies:** `REM-T01`.
- **Acceptance Criteria:**
  1. End-to-end verified `factory release approve` -> `factory release sign` gate authorization succeeds in Tier A without manual SQL edits, while unauthenticated local approvals remain fail-closed (`REL_UNTRUSTED_APPROVER_IDENTITY`).
  2. `factory publish approve` and `factory publish check` enforce the full 4-gate chain (`Spec Approval` -> `Human Review` -> `Verified Release Approval + PASS Signing Event` -> `Separate Verified Publish Approval`) with zero automatic store uploads.
  3. Zero plaintext JWTs accepted via CLI arguments (env-var reference only) and zero secret leakage in JSON/text output or `audit_events`.
  4. All existing `178/178` Tier A tests remain `PASS` verbatim.
- **Verification Approach:** Tier A (`corepack pnpm run typecheck && corepack pnpm run test` — reported as `UNIT_CONTRACT_PASS`).
- **Human Authorization Boundary:** Authorized as part of `BATCH-REM-01` (reviewed together with `REM-T01` and `REM-T03`).

---

#### Task `REM-T03` — PostgreSQL Least-Privilege Role Profiles, Provisioning Template, `factory doctor` Posture & `0009` Parity (`DB-HARDEN-01` Implementation)

- **Objective:** Eliminate the single-owner PostgreSQL login limitation in Factory code/configuration by adding explicit least-privilege role profile support (`migrator`, `runtime`, `readonly`), a reproducible zero-secret SQL grant provisioning template covering migrations `0001`–`0009`, read-only PostgreSQL role-posture verification + `0009` mandatory-list parity in `factory doctor`, and Tier A + separately gated Tier B real PostgreSQL least-privilege enforcement tests.
- **Required Source Changes:**
  - `packages/core/src/config/types.ts`, `packages/core/src/config/loader.ts`, `packages/core/src/config/secrets.ts`, `factory.config.example.yaml`, `.env.example`:
    - Add optional role-specific PostgreSQL secret refs to `DatabaseConfig`:
      - `migrationUrlSecretRef?: SecretRef` (env override `FACTORY_DATABASE_MIGRATION_URL`)
      - `readOnlyUrlSecretRef?: SecretRef` (env override `FACTORY_DATABASE_READONLY_URL`)
      - `requireLeastPrivilegeRole?: boolean` (default `false` for local dev backward compatibility; set `true` for staging/production hardening).
    - Preserve `database.urlSecretRef` (`FACTORY_DATABASE_URL`) as the runtime DML role and backward-compatible default when role-specific refs are omitted.
    - Register `migrationUrlSecretRef` and `readOnlyUrlSecretRef` env keys in `collectConfiguredSecretEnvKeys()` (`V4R-002` subprocess env sanitization) and `sanitizeConfigForLogging()`.
  - `packages/core/src/repositories/database.ts`:
    - Extend `CreatePostgresDatabaseOptions` with optional `roleProfile?: "runtime" | "migrator" | "readonly"` (default `"runtime"`):
      - `"migrator"` resolves `migrationUrlSecretRef ?? urlSecretRef`.
      - `"readonly"` resolves `readOnlyUrlSecretRef ?? urlSecretRef`.
      - `"runtime"` resolves `urlSecretRef` (or discrete `host/port/database/user/passwordSecretRef`).
    - Add read-only helper `inspectDatabaseRolePosture(db)` querying `current_user`, `pg_roles` (`rolsuper`, `rolcreaterole`, `rolcreatedb`, `rolbypassrls`), schema `CREATE` privilege (`has_schema_privilege(current_user, current_schema(), 'CREATE')`), and table-ownership count over Factory tables (`pg_tables` where `tableowner = current_user`).
  - `apps/cli/src/commands.ts`:
    - Add role-profile selection parameter to `withControlPlaneDb(args, fn, { roleProfile })`:
      - `handleDbMigrateCommand` -> `roleProfile: "migrator"`.
      - Strictly read-only commands (`status`, `tasks list`, `spec inspect`, `spec verify-baseline --diagnose|--preflight-all`, `review history`, `artifacts list/show`, `builds list`, `release status`, `publish check`, `costs`, `usage`, `scheduler status`) -> `roleProfile: "readonly"`.
      - Mutating workflow/governance/release commands -> `roleProfile: "runtime"`.
  - `apps/cli/src/doctor.ts`:
    - Add `"0009_spec_revision_source_baselines"` to `MANDATORY_SCHEMA_MIGRATIONS` (`apps/cli/src/doctor.ts:83-92`).
    - Invoke `inspectDatabaseRolePosture(db)` during the PostgreSQL doctor check: always include truthful `rolePosture` evidence (`currentUser`, `isSuperuser`, `canCreateRole`, `canCreateDb`, `canBypassRls`, `hasSchemaCreatePrivilege`, `ownedFactoryTableCount`, `leastPrivilegeRuntimeCompliant`); when `config.database.requireLeastPrivilegeRole === true`, return `BLOCKED` (`DOC_DB_OVERPRIVILEGED_ROLE`) if the runtime role is superuser, owns Factory tables, or holds `CREATE`/`CREATEROLE`/`CREATEDB`/`BYPASSRLS`.
  - `scripts/provision-postgres-roles.sql` (new) & `docs/postgres-role-hardening.md` (new):
    - Reproducible, parameterized `psql` SQL template (using `psql` variables — zero hardcoded passwords!) creating/configuring `factory_migrator`, `factory_runtime`, and `factory_readonly` with exact least-privilege grants across all tables and functions from `migrations/0001`–`0009` (`ALTER DEFAULT PRIVILEGES` for `factory_migrator` + explicit `REVOKE ALL ON SCHEMA public FROM PUBLIC` + exact per-table `SELECT`/`INSERT`/`UPDATE` matrix + zero `DELETE`/`TRUNCATE` for runtime + `SELECT`-only for `readonly`).
  - Tests:
    - `packages/core/test/rem-t03-db-role-hardening.test.mjs` (new, Tier A): Verifies role-profile config resolution, `collectConfiguredSecretEnvKeys` redaction/stripping, `doctor` overprivileged role blocking when `requireLeastPrivilegeRole: true`, `0009` in `MANDATORY_SCHEMA_MIGRATIONS`, and static grant-matrix parser verification covering every table in `migrations/0001`–`0009`.
    - `packages/core/test-pg/rem-t03-tierb-least-privilege-roles.integration.mjs` (new, separately gated Tier B under `scripts/run-pg-integration-tests.mjs`): On a disposable local PostgreSQL cluster, applies `0001`–`0009` as `factory_migrator`, applies `scripts/provision-postgres-roles.sql`, proves full Control Plane workflow + baseline + release operations succeed as `factory_runtime`, proves read-only status/inspection succeeds as `factory_readonly`, and proves `factory_runtime` cannot run DDL / `DELETE` / immutable-table `UPDATE` (`42501`/`55000`) and `factory_readonly` cannot `INSERT`/`UPDATE`/`DELETE` (`42501`).
- **Dependencies:** None (sequenced cleanly after `REM-T01`/`REM-T02` inside `BATCH-REM-01` to avoid concurrent edits to `packages/core/src/config/` and `apps/cli/src/commands.ts`).
- **Acceptance Criteria:**
  1. Backward compatibility preserved: existing single-URL local configurations continue working unchanged (`requireLeastPrivilegeRole: false` default).
  2. When configured with separate role URLs, `factory db migrate` uses `migrator`, read-only CLI commands use `readonly`, and mutating runtime commands use `runtime`; all secret env vars are stripped from worker/Unity/signing child processes.
  3. `factory doctor` verifies all 9 mandatory migrations (`0001`–`0009`) and truthfully reports PostgreSQL role privilege posture, failing closed (`DOC_DB_OVERPRIVILEGED_ROLE`) when `requireLeastPrivilegeRole: true` is violated.
  4. Tier A passes `100%` (`UNIT_CONTRACT_PASS`), and separately gated Tier B proves real PostgreSQL enforcement of `factory_migrator`, `factory_runtime`, and `factory_readonly` across `0001`–`0009` (`POSTGRESQL_INTEGRATION_PASS`).
- **Verification Approach:**
  - Tier A (`corepack pnpm run typecheck && corepack pnpm run test` -> `UNIT_CONTRACT_PASS`).
  - Separately gated Tier B (`GATE-REM-TIERB`: disposable isolated local PostgreSQL 18.6 cluster via `scripts/run-pg-integration-tests.mjs` -> `POSTGRESQL_INTEGRATION_PASS`; explicitly reported `BLOCKED_NOT_AUTHORIZED` until Owner grants disposable DB execution).
- **Human Authorization Boundary:**
  - Code implementation & Tier A verification require explicit Human System Owner authorization for `BATCH-REM-01`.
  - Real PostgreSQL Tier B role-enforcement test execution requires explicit **`GATE-REM-TIERB`** authorization (disposable local PostgreSQL only; zero persistent DBs touched).
  - Provisioning roles on any persistent PostgreSQL database remains strictly separate under **`GATE-PG-DEPLOY-PERSISTENT`**.

---

## 6. Dependency Order

```mermaid
flowchart TB
  G0["Step 0: Git Commit Governance (Approved Phase 4 Working Tree P4-T07..P4-T15)"]
  U0["Step 1: Human Owner Resolution of UNRES-01..UNRES-03 & BATCH-REM-01 Authorization"]
  T1["REM-T01: SEC-CLI-01 Core Identity Verifier & Trust Policy Config"]
  T2["REM-T02: SEC-CLI-01 Verified Release & Publish Approval CLI Wiring"]
  T3["REM-T03: DB-HARDEN-01 Multi-Role DB Support, Grant Template & Doctor Posture"]
  TA["Tier A Full Regression Pass (178 Phase 3/4 + New REM-T01..T03 Tests)"]
  TB["GATE-REM-TIERB: Disposable Local PG Tier B Proof (0001..0009 + Least-Privilege Roles)"]
  M_IMPL(["MILESTONE 1: FACTORY IMPLEMENTATION COMPLETE (Owner Approval)"])

  OPS1["Operational Activation: P3H-001-F03 Preflight + DB-HARDEN-01-OPS + GATE-PG-DEPLOY-PERSISTENT (0001..0009 + Legacy Baseline Cutover)"]
  OPS2["Operational Environment: P3H-005 External Bridge Git Pin + Real factory doctor PASS"]
  M1["Gate 4: P4-M1 Live Multi-Task Unity Feature Validation & P1/P2/P3 Runtime Verification"]
  M_RT(["MILESTONE 2: FACTORY RUNTIME VERIFIED (Owner Approval)"])

  PROD1["Pre-Prod Infra: V5R-001 & V5R-002 Isolated CI Runner Accounts + Verified OIDC/Approver Keys"]
  QA1["QA-DEV-01: Manual Physical Android Device Smoke Test (ADR-04) + Human Review"]
  SIGN1["Production Release Candidate Build + Verified Release Approval + Release Signing + Separate Publish Approval"]
  M_PROD(["MILESTONE 3: PRODUCTION READY (Owner Approval)"])

  G0 --> U0
  U0 --> T1 --> T2 --> T3 --> TA --> TB --> M_IMPL
  M_IMPL --> OPS1 --> OPS2 --> M1 --> M_RT
  M_RT --> PROD1 --> QA1 --> SIGN1 --> M_PROD
```

### Strict Ordering & Safety Gates
1. **Before Coding (`Step 0` -> `Step 1`):** Commit the formally approved Phase 4 working tree (`P4-T07`–`P4-T15` + `TIERB-P1-25006`) under separate Owner Git authorization so `BATCH-REM-01` starts from a clean Git baseline, and confirm `UNRES-03` (plus optional `UNRES-01`/`UNRES-02` decisions).
2. **Implementation Batch (`BATCH-REM-01`):** Execute `REM-T01` -> `REM-T02` -> `REM-T03`, verify full `corepack pnpm run typecheck && corepack pnpm run test` (`UNIT_CONTRACT_PASS`), and present ONE consolidated diff for review.
3. **Disposable DB Proof (`GATE-REM-TIERB`):** Under separate disposable-PG authorization, run `scripts/run-pg-integration-tests.mjs` covering all existing `14/14` Phase 4 PG assertions plus the new `DB-HARDEN-01` least-privilege role assertions (`POSTGRESQL_INTEGRATION_PASS`).
4. **No Live Runtime Until Milestone 1:** Zero persistent PostgreSQL deployments, zero `P4-M1` runs, zero live Unity/Codex/Antigravity runs, and zero production signing occur until **Milestone 1 (Factory Implementation Complete)** is formally approved.

---

## 7. Deferred Operational Activation Checklist

Strictly **DEFERRED / NOT AUTHORIZED** until **Factory Implementation Complete** is approved and each respective operational gate is separately authorized by the Human System Owner:

### Phase A — Repository & Persistent Database Activation (`GATE-PG-DEPLOY-PERSISTENT`)
- [ ] **OP-01 (Git Baseline Governance):** Commit approved Phase 4 working tree (`P4-T07`–`P4-T15` + `TIERB-P1-25006`) and approved `BATCH-REM-01` (`REM-T01`–`REM-T03`) changes; push to remote only when explicitly authorized.
- [ ] **OP-02 (`P3H-001-F03` Read-Only Preflight):** Run the read-only SQL preflight query from [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](../architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md#L363-L384) against every existing target PostgreSQL database and confirm `0 rows` (any anomalous rows require separately authorized reconciliation before rollout).
- [ ] **OP-03 (`P3H-001-F03` Non-Local Rollout Authorization):** Obtain Gate 3 rollout authorization per ADR P3H-001 v1.1 Appendix B before deploying to non-local environments.
- [ ] **OP-04 (`DB-HARDEN-01-OPS` Target PostgreSQL Provisioning):** Provision separate `factory_migrator`, `factory_runtime`, and `factory_readonly` PostgreSQL roles via `scripts/provision-postgres-roles.sql` with strong vault/env credentials, enforce TLS (`sslMode: "require"`), restrict `pg_hba.conf`, and set `database.requireLeastPrivilegeRole: true` in staging/production configs.
- [ ] **OP-05 (Apply Persistent Schema Migrations `0001`–`0009`):** Execute `factory db migrate` strictly under `FACTORY_DATABASE_MIGRATION_URL` (`factory_migrator` role) after explicit `GATE-PG-DEPLOY-PERSISTENT` authorization.
- [ ] **OP-06 (Legacy Active-Revision Source Baseline Cutover):** Run read-only `factory spec verify-baseline --preflight-all --json`; for every active legacy revision lacking an A2 baseline row, inspect the Git commit/tree and record explicit human verification via `factory spec verify-baseline --decision verify` (zero automatic backfill, zero synthetic approvals).

### Phase B — Runtime Toolchain & Live Validation Activation (`Gate 4` / `P4-M1`)
- [ ] **OP-07 (`P3H-005` External Antigravity Bridge Provisioning):** Place `D:\Coding\AI-Tool\smart-agent-routing` under dedicated Git version control, pin release tag/commit + SHA-256 digest + Python dependency lockfile, and provision reproducibly on target runners.
- [ ] **OP-08 (`P3H-004` Policy Closure):** Record formal Human System Owner policy decision on `UNRES-01` (Option B binding `max_turns` + wall-clock caps vs. Option A external upstream token telemetry upgrade).
- [ ] **OP-09 (Live Environment & Secret Binding):** Configure real `factory.config.yaml` (non-secret) and secret env/vault bindings (`FACTORY_DATABASE_URL`, `FACTORY_DATABASE_READONLY_URL`, `FACTORY_SPEC_API_KEY`, `FACTORY_CODEX_API_KEY`, Unity path/version, Android SDK/NDK/JDK, worktrees root, artifacts root, explicit positive LLM `max_tokens`/`max_turns`, `errorSliceMaxBytes`, `compileRetries`).
- [ ] **OP-10 (Authoritative `factory doctor` PASS):** Run `factory doctor --config factory.config.yaml --json` and verify `overallStatus: "PASS"` across real PostgreSQL (`0001`–`0009` + role posture), Git, dotnet, real `Unity.exe -batchmode -quit`, real Antigravity MCP handshake, and Android toolchain.
- [ ] **OP-11 (Execute `P4-M1` Integrated Multi-Task Runtime Milestone):** Under explicit `Gate 4` authorization, execute one complete multi-task Unity feature (`asset_script`, `codex`, `antigravity`, Unity Editor Builder scene assembly, `ci_build` Android Development APK) through `factory spec approve` -> `factory spec bootstrap-baseline` -> `factory spec verify-baseline` -> `factory run feature --commit` -> manual human Unity Play Mode review & `factory review` -> Model A `eligibleForCompletion = true` -> `factory feature merge`.
- [ ] **OP-12 (Verify Remaining Implemented Runtime Paths):** Execute targeted live verification of `factory spec generate`, bounded `compile_retry` fenced rollback, human `rework` cycle, Android `aab` / `release_candidate` build, 2-slot multi-project isolation (`FCT-P3-01`), and multi-category `factory costs` reporting (`FCT-P3-02`).

### Phase C — Production Hardening, Manual Device QA & Release Signing Activation
- [ ] **OP-13 (`V5R-001` & `V5R-002` Isolated CI Runner Infrastructure):** Provision dedicated, OS/container-isolated CI runner accounts and non-shared directory ACLs separating worker worktrees, artifact buckets, and production signing workspaces.
- [ ] **OP-14 (`SEC-CLI-01` Production Approver Identity Provisioning):** Register pinned human approver public keys (`verified_signed_approver`) and/or trusted CI OIDC issuer/audience/subject claims (`verified_ci_oidc`) in production signing policy config; store private signing keys and Android keystores strictly in hardware/vault secret stores (never in repo/YAML/LLM context).
- [ ] **OP-15 (`QA-DEV-01` Manual Physical Android Device QA):** Install verified internal/release-candidate APK/AAB on target physical Android hardware, complete every section of [ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md) manually (`ADR-04`), and record explicit human `factory review --decision approve`.
- [ ] **OP-16 (Gated Production Signing & Separate Publishing Opt-In):** On an authorized isolated signing runner (`FACTORY_RELEASE_SIGNING_ENABLED=true`), record verified `factory release approve` (`verified_signed_approver` or `verified_ci_oidc`), run `factory release sign` verifying certificate SHA-256 & `signing_events (PASS)`, and — only when store upload is separately approved — record verified `factory publish approve` and verify `factory publish check` (`AUTHORIZED`).

---

## 8. Definition of Factory Implementation Complete

The Mobile Game Agent Factory reaches **Factory Implementation Complete** if and only if **all** of the following objective criteria are satisfied:

1. **Zero Mandatory Unfinished Implementation Tasks:** All `3` mandatory tasks (`REM-T01`, `REM-T02`, `REM-T03`) in `BATCH-REM-01` are implemented in repository source, closing both `SEC-CLI-01` (verified approver identity + `publish_approvals` CLI) and `DB-HARDEN-01` (multi-role DB support, least-privilege SQL grant template, `doctor` role-posture & `0009` parity).
2. **All Approved Scope Preserved Without Regression:**
   - All `15/15` Phase 4 tasks (`P4-T01`–`P4-T15`) and `36/36` Phase 3 regression contracts remain intact.
   - `migrations/0001`–`0009` remain byte-for-byte unchanged (`0` retroactive migration edits).
   - Locked architectural decisions (`ADR-01`–`ADR-12`, `ADR P3H-001 v1.1` Model A + F03, `P4-DEC-001`–`006`) remain 100% preserved.
3. **Static & Tier A Contract Verification:** `corepack pnpm run typecheck` exits `0` across all 6 workspace packages, `git diff --check` exits `0`, and `corepack pnpm run test` passes `100%` (`UNIT_CONTRACT_PASS` across all `178` baseline tests + all new `REM-T01`–`REM-T03` tests, `0` skipped, `0` failed, `0` automated gameplay tests).
4. **Tier B Disposable PostgreSQL Verification (`GATE-REM-TIERB`):** `scripts/run-pg-integration-tests.mjs` passes `100%` (`POSTGRESQL_INTEGRATION_PASS`) on an isolated disposable local PostgreSQL cluster covering all `14/14` Phase 4 DB assertions **plus** real PostgreSQL least-privilege enforcement of `factory_migrator`, `factory_runtime`, and `factory_readonly` across `0001`–`0009`, with clean teardown (`0` leftover processes/dirs, `0` persistent DBs touched).
5. **Formal Human System Owner Sign-Off:** Human System Owner reviews the consolidated `BATCH-REM-01` diff and Tier A + Tier B evidence and records formal approval.

> **Honesty Boundary:** *Factory Implementation Complete* proves the entire Factory codebase and database/security contracts are complete and verified — it does **not** claim live Unity/LLM runtime verification or production release readiness.

---

## 9. Definition of Factory Runtime Verified

The Mobile Game Agent Factory reaches **Factory Runtime Verified** if and only if **Factory Implementation Complete** is approved **AND all** of the following live runtime milestones are evidenced on a real target environment:

1. **Operational Database & Toolchain Readiness:** Persistent PostgreSQL has passed `P3H-001-F03` preflight (`0` anomalous rows), applied `0001`–`0009`, completed any legacy baseline cutover, and `factory doctor` returns `overallStatus: "PASS"` across real PostgreSQL, Git, dotnet, real `Unity.exe -batchmode -quit`, real Antigravity MCP handshake, and Android SDK/NDK/JDK/ADB.
2. **`P4-M1` Integrated Multi-Task Feature Acceptance:** One real multi-task Unity feature (`asset_script`, `codex`, `antigravity`, Unity Editor Builder scene assembly, and `ci_build` Android Development APK) completes end-to-end via `factory run feature` on fixed worktree `slot-1` (`Library/` preserved) with:
   - `0` Control Plane LLM tokens (`llmTokensUsedForOrchestration: 0`).
   - Verified immutable 4-file spec approval (`spec_approvals`) and explicit human source baseline verification (`spec_revision_source_baselines`).
   - Real upstream read-only context handoff, real Unity `ImportAssets` + `BuildScene` + `-batchmode` compile Static Checks, and sequential clean commits on `feat/<feature-id>`.
   - Real Human Review approval(s) after manual human inspection in Unity Editor Play Mode (`ADR-04`, `ADR-11`).
   - Promoted internal Android Development APK with matching SHA-256, verified 40-hex `git_commit_sha`, and `apksigner` v2 debug signature.
   - Model A `eligibleForCompletion = true` and clean 3-phase fenced `factory feature merge`.
3. **Supplemental Implemented Runtime Paths Confirmed:** Live evidence recorded for `factory spec generate` (4 validated draft files), bounded `compile_retry` fenced rollback, human `rework` attempt with isolated single feedback, Android `aab` / `release_candidate` build, and multi-category `factory costs` telemetry (`0` fabricated `$0` for unknown metrics).
4. **Zero Unauthorized Release Actions:** Zero production keystore signing, zero store publishing, and zero automated gameplay QA occurred during runtime validation.

---

## 10. Definition of Production Ready

The Mobile Game Agent Factory reaches **Production Ready** for governed mobile game production and release signing if and only if **Factory Implementation Complete** AND **Factory Runtime Verified** are both approved **AND every** pre-production security, infrastructure, and human QA gate is verified closed:

1. **`DB-HARDEN-01` Live Enforcement:** Persistent staging/production PostgreSQL runs strictly with separate least-privilege `factory_migrator`, `factory_runtime`, and `factory_readonly` roles, TLS (`sslMode: "require"`), `database.requireLeastPrivilegeRole: true`, vault/secret-store credentials, and passing `factory doctor` role-posture verification.
2. **`SEC-CLI-01` Live Enforcement:** Production `release_approvals` and `publish_approvals` operate exclusively via cryptographically verified human identities (`verified_signed_approver` and/or `verified_ci_oidc`); unauthenticated local CLI approvals fail closed (`REL_UNTRUSTED_APPROVER_IDENTITY`); production Android signing (`factory release sign`) has been verified end-to-end on a non-development `release_candidate` APK/AAB with verified signer certificate SHA-256 and `signing_events (PASS)`; store publishing remains behind separate verified `publish_approvals` (`allowAutoPublish: false`).
3. **`P3H-001-F03` Non-Local Rollout Closed:** Every non-local database passed Appendix B read-only preflight (`0 rows`) and received explicit Gate 3 rollout authorization.
4. **`P3H-005` Reproducible External Bridge:** External `smart-agent-routing` bridge lives under Git version control with pinned release tags/commits, verified checksums, and reproducible provisioning.
5. **`P3H-004` Budget Governance Closed:** Antigravity budget governance is formally closed per Human System Owner resolution of `UNRES-01` (binding `max_turns` + wall-clock caps documented/enforced, or verified upstream token telemetry).
6. **`V5R-001` & `V5R-002` Isolated Production Runners:** Production build, worker, and signing runners execute under isolated OS/container accounts with strict directory ACLs separating untrusted worker worktrees from artifact storage and production signing workspaces.
7. **`QA-DEV-01` Manual Physical Device QA Completed (`ADR-04`):** Release candidate build(s) have been manually installed and smoke-tested by a human on target physical Android hardware using [ANDROID_MANUAL_QA_CHECKLIST.md](../ANDROID_MANUAL_QA_CHECKLIST.md) with explicit human `factory review --decision approve` persisted in PostgreSQL.
8. **Optional Scope Explicitly Gated:** Multi-project 2-slot concurrency (`FCT-P3-01`) is enabled only after live 2-slot isolation verification; optional macOS/iOS IPA signing (`FCT-P2-05`) activates only on a provisioned macOS runner with Apple certificates; second game engine adapters (`ADR-02`) and web dashboard UI remain excluded unless separately approved via formal ACR / authorization.

---

## Stop Gate — Final Human System Owner Review (`FACTORY-FINAL-IMPLEMENTATION-SOURCE-ONLY-001`)

Source implementation for `REM-T01`, `REM-T02`, and `REM-T03` is complete and stops cleanly here at **Final Human System Owner Review** with **zero test authoring/execution, zero typecheck/build execution, zero `factory doctor` execution, zero database/SQL execution, zero live runtime execution, and zero Git mutations**.

**Remaining Mandatory Implementation Count:** **`0`**

**Preserved Gate Statuses:**
- `NEW_IMPLEMENTATION_VERIFICATION: NOT_VERIFIED` (`NOT_VERIFIED — DEFERRED_BY_HUMAN_OWNER`)
- `RUNTIME_VALIDATION: DEFERRED`
- `PRODUCTION_READINESS: NOT_VERIFIED`
- `OPERATIONAL_ACTIVATION: NOT_AUTHORIZED`

**Next Human System Owner Gates (Strictly Separately Authorized):**
1. Review source implementation evidence in [FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md](FACTORY_FINAL_SOURCE_IMPLEMENTATION_EVIDENCE_2026-11-25.md).
2. When ready, authorize verification (`typecheck`, `build`, Tier A tests for `REM-T01`–`REM-T03`, and separately gated `GATE-REM-TIERB` disposable local PostgreSQL least-privilege role verification) to transition from **Source Implementation Complete** to **Factory Implementation Complete** (§8).
3. Authorize Git commit governance (`OP-01`), followed by operational activation (`OP-02`–`OP-16`) only after verification passes and each respective gate is approved.

**FINAL VERDICT:** **`FACTORY_SOURCE_IMPLEMENTATION_COMPLETE_VERIFICATION_DEFERRED`**
