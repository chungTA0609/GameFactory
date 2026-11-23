# Phase 4 — Approved Human System Owner Architectural Decisions

> **Document Status:** `APPROVED — Human System Owner Decisions Only`  
> **Task ID:** `P4-DESIGN-CLOSE-001`  
> **Approval Authority:** Human System Owner  
> **Approval Date (UTC):** `2026-11-23`  
> **Recorded Owner Instruction:** *"Phê duyệt 6 quyết định theo đề xuất, tiếp tục P4-DESIGN-CLOSE-001."*  
> **Parent Approved Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Approved Completion Contract:** [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md) (`APPROVED — Human System Owner`)  
> **Final Architecture Approval Candidate:** [PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_FINAL_REVIEW.md](PHASE4_MULTI_TASK_PRODUCTION_WORKFLOW_ARCHITECTURE_v1.0_FINAL_REVIEW.md) *(Pending Final Owner Sign-Off)*  
> **Final Backlog Approval Candidate:** [PHASE4_IMPLEMENTATION_BACKLOG_v1.0_FINAL_REVIEW.md](../implementation/PHASE4_IMPLEMENTATION_BACKLOG_v1.0_FINAL_REVIEW.md) *(Pending Final Owner Sign-Off)*

---

## 1. Explicit Approval Scope & Exclusions

This document locks the **six architectural design decisions (`P4-DEC-001`–`P4-DEC-006`)** explicitly approved by the Human System Owner on `2026-11-23`.

### What IS Authorized by This Record
- Locking the design direction of `P4-DEC-001` through `P4-DEC-006` inside the Phase 4 Architecture and Backlog final-review candidates.
- Designing (documentation only) the future additive PostgreSQL migration `0009` (`spec_revision_source_baselines`) under approved `P4-DEC-005 Option A2`.
- Removing unapproved alternative branches (`P4-DEC-003` Options B and C, `P4-DEC-005` Option A1/B) from active implementation contracts while preserving their historical rationale.

### What Is Explicitly NOT Authorized by This Record
- **NOT** final approval of the complete Phase 4 Architecture (`v1.0_FINAL_REVIEW` requires separate explicit sign-off).
- **NOT** final approval of the complete Phase 4 Implementation Backlog (`v1.0_FINAL_REVIEW` requires separate explicit sign-off).
- **NOT** authorization to start Phase 4 runtime implementation (`P4-T01`–`P4-T15`).
- **NOT** authorization to create, apply, or deploy SQL migration `0009` (`spec_revision_source_baselines`) to any local or remote PostgreSQL database.
- **NOT** authorization to run live multi-task Factory production demos (`P4-M1`) or deploy `P3H-001-F03` to non-local databases.
- **NOT** authorization for Git commit/push, deployment, production Android/iOS signing, or store publishing.

---

## 2. Summary of Approved Decisions (`P4-DEC-001`–`P4-DEC-006`)

| Decision ID | Topic | Approved Option | Status | Approval Authority & Date | Affected Tasks |
|---|---|---|---|---|---|
| **`P4-DEC-001`** | `TASKS.json` Schema Versioning | **Option B** — Accept `"1.0"` unchanged; `"1.1"` unlocks additive Phase 4 task fields | `APPROVED` | Human System Owner · `2026-11-23` | `P4-T01`, `P4-T08`, `P4-T09`, `P4-T10` |
| **`P4-DEC-002`** | Rework Git Strategy & Effective Source Lineage | **Option A** — Append-only forward-rework + effective remediation lineage + cross-revision source baseline verification | `APPROVED` | Human System Owner · `2026-11-23` | `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15` |
| **`P4-DEC-003`** | Stale Downstream Task Recovery | **Option A** — Terminal `Blocked` + new immutable `spec_revision` + explicit human source baseline verification *(Options B & C NOT approved)* | `APPROVED` | Human System Owner · `2026-11-23` | `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T12`, `P4-T14`, `P4-T15` |
| **`P4-DEC-004`** | Feature Runner Stop Policy & Concurrency-Aware Handoff | **Option A** — Conservative stop on first `Human Review` under `per_task` + concurrency-aware handoff limits | `APPROVED` | Human System Owner · `2026-11-23` | `P4-T03`, `P4-T05`, `P4-T11`, `P4-T15` |
| **`P4-DEC-005`** | Source Baseline & Output Manifest Persistence | **Option A2** — Dedicated immutable PostgreSQL table `spec_revision_source_baselines` via future additive `migrations/0009` + existing `audit_events`/`product_artifacts` for manifests & remediations | `APPROVED` *(design direction only; migration 0009 execution NOT authorized)* | Human System Owner · `2026-11-23` | `P4-T02`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T09`, `P4-T13`, `P4-T14`, `P4-T15` |
| **`P4-DEC-006`** | iOS Source Provenance Parity | **Option A** — Implement verified `gitCommitSha` parity in `P4-T10` (Windows-first; `DEFERRED_PLATFORM_UNAVAILABLE` preserved) | `APPROVED` | Human System Owner · `2026-11-23` | `P4-T10`, `P4-T15` |

---

## 3. Detailed Approved Decision Records

### `P4-DEC-001` — `TASKS.json` Schema Versioning (`APPROVED: Option B`)
- **Approval Authority & Date:** Human System Owner · `2026-11-23`
- **Approved Option:** **Option B** — Keep `schema_version: "1.0"` accepted verbatim without breaking any existing specs; introduce `schema_version: "1.1"` to unlock strictly optional additive Phase 4 task fields (`context_from`, `read_only_scope`, `asset_ids`, `scene_job_path`, `build_profile`).
- **Final Rationale:** Provides explicit capability signaling between single-task v1.0 specs and multi-task v1.1 specs with minimal validator complexity and zero breaking changes.
- **Compatibility Implications:** 100% backward-compatible with all existing v1.0 `TASKS.json` fixtures and Phase 3 specs.
- **Required Safeguards:** Preserve `additionalProperties: false`; validate `context_from` entries are DAG ancestors; forbid `.unity`/`.prefab`/`.meta` in `read_only_scope` (`forbidUnityYamlTargets: true`); restrict `asset_ids` to `asset_script`, `scene_job_path` to `code_scene`, and `build_profile` to `ci_build`; cross-check `asset_ids` against `ASSET_MANIFEST.json`.
- **Affected Tasks:** `P4-T01`, `P4-T08`, `P4-T09`, `P4-T10`.
- **Scope & Limitations:** Design decision locked; schema/validator implementation requires separate Stage 1 go-ahead.

### `P4-DEC-002` — Rework Git Strategy & Effective Source Lineage (`APPROVED: Option A`)
- **Approval Authority & Date:** Human System Owner · `2026-11-23`
- **Approved Option:** **Option A** — Append-only forward-rework commits on the existing single feature branch (`feat/<feature-id>`) combined with attempt-level effective source lineage evaluation (`isSourceLineageCurrentlyValid`), permanent invalidation of rejected/contaminated outputs, and mandatory cross-revision source baseline verification (`verifyActiveRevisionSourceBaseline`).
- **Final Rationale:** Preserves immutable append-only Git history without destructive resets/rebases, avoids fragile automatic reverts on non-tip commits, eliminates raw-ancestry false positives via verified remediation boundaries, and ensures new revisions never execute against unverified source.
- **Compatibility Implications:** Zero breaking changes to existing `task_attempts.commit_sha`, `audit_events`, or Option A single-branch worktree management.
- **Required Safeguards:** No automatic Git history rewriting; permanent invalidation of old rejected (`C1`) and contaminated (`C2`) attempts/artifacts; scoped Self-Remediation Exception restricted strictly to the reworking task; zero auto-approval of rework commits under `per_task`; mandatory explicit source baseline verification on every active revision (including `rev-0001`).
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T14`, `P4-T15`.
- **Scope & Limitations:** Design decision locked; runtime implementation requires separate approval.

### `P4-DEC-003` — Stale Downstream Task Recovery (`APPROVED: Option A`)
- **Approval Authority & Date:** Human System Owner · `2026-11-23`
- **Approved Option:** **Option A** — Terminal `Blocked` semantics for invalidated downstream/contaminated tasks, preserving `ALLOWED_TASK_TRANSITIONS.Blocked = []` and `Completed = []`. Recovery requires: (1) creating a new immutable `spec_revision`, (2) explicit human specification approval (`spec_approvals`), (3) explicit human source baseline verification (`spec_revision_source_baselines`), and (4) fresh eligible production tasks.
- **Final Rationale:** Preserves Approved Architecture v1.0 §7 state-machine invariants with zero state-machine amendments, strictly separates explicit human review decisions (`review_actions`, recorded ONLY on the rejected target task) from deterministic system invalidation (`audit_events`, matching `spec-governance.ts:1330-1386`), and guarantees zero fabricated human review actions on contaminated downstream tasks.
- **Explicitly Rejected Alternatives:** Option B (`Blocked -> Ready` state-machine amendment) and Option C (in-revision `--cascade-rework` synthesizing per-task rework rows) are **NOT approved** and are removed from active Phase 4 implementation contracts.
- **Compatibility Implications:** Zero changes to `ALLOWED_TASK_TRANSITIONS` or `review_actions` constraints.
- **Required Safeguards:** Mandatory 2-stage dry-run impact preview + SHA-256 `impactFingerprint` confirmation (`WF_CASCADE_CONFIRMATION_REQUIRED`, `WF_CASCADE_FINGERPRINT_MISMATCH`); strict `T2..T6 -> T7` lock ordering with atomic rollback on Tier 7 holding leases; zero fabricated `review_actions`; fail closed on `Running`/`Static Check`/`Completed` contaminated tasks; mandatory source baseline verification on the replacement `spec_revision`.
- **Affected Tasks:** `P4-T05`, `P4-T07`, `P4-T09`, `P4-T11`, `P4-T12`, `P4-T14`, `P4-T15`.
- **Scope & Limitations:** Design decision locked; runtime implementation requires separate approval.

### `P4-DEC-004` — Feature Runner Stop Policy & Concurrency-Aware Handoff (`APPROVED: Option A`)
- **Approval Authority & Date:** Human System Owner · `2026-11-23`
- **Approved Option:** **Option A** — Conservative stop on the first task entering `Human Review` under `review_gate_mode = "per_task"` (`STOPPED_AWAITING_HUMAN_REVIEW`) whenever any committed task on `feat/<feature-id>` is unapproved, preserving `milestone_only` non-milestone progression (subject to source baseline, lineage, dependency, rework, and approval gates) and concurrency-aware worktree handoff limits.
- **Final Rationale:** Eliminates unreviewed commit contamination across DAG-independent same-feature tasks by construction under `per_task`, preserves safe 2-slot cross-feature parallelism, and strictly enforces per-`resource_type` `globalMaxConcurrency` limits (`1` vs. `2`) without bypassing lease admission controls.
- **Compatibility Implications:** Purely additive CLI runner (`factory run feature`); zero impact on single-task `factory run`.
- **Required Safeguards:** Enforce unreviewed-commit exposure check in `DagScheduler` and `FeatureWorkflowRunner`; deterministically refuse 2-branch simultaneous displacement at `globalMaxConcurrency = 1` (`SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`); gate `P4-T11` on `P4-T01`–`P4-T10` plus `P4-T12`.
- **Affected Tasks:** `P4-T03`, `P4-T05`, `P4-T11`, `P4-T15`.
- **Scope & Limitations:** Design decision locked; runtime implementation requires separate approval.

### `P4-DEC-005` — Source Baseline & Output Manifest Persistence (`APPROVED: Option A2`)
- **Approval Authority & Date:** Human System Owner · `2026-11-23`
- **Approved Option:** **Option A2** — Persist accepted human-verified source baselines in a dedicated immutable PostgreSQL table **`spec_revision_source_baselines`** introduced via future additive **`migrations/0009`**, while recording rejected baseline proposals and post-verification invalidations in immutable `audit_events` (`spec_revision.source_baseline_rejected`, `spec_revision.source_baseline_invalidated`), and keeping `TaskOutputManifest`, rework invalidations, and remediation boundaries in existing `audit_events` + `product_artifacts`.
- **Final Rationale:** Gives source baseline verification the exact same PostgreSQL-enforced immutability, uniqueness (`UNIQUE (spec_revision_id)`, `UNIQUE (idempotency_key)`), exact `(spec_revision_id, spec_revision, snapshot_hash)` FK binding, and human-actor `CHECK` guarantees as `spec_approvals`, while allowing rejected proposals to be cleanly resubmitted with corrected baselines without consuming the unique accepted-baseline slot.
- **Compatibility Implications:** Strictly additive migration `0009` preserving `migrations/0001`–`0008` untouched; existing Phase 3 legacy revisions without baseline records fail closed (`UNVERIFIED_BASELINE`) until explicitly human-verified (zero automatic backfill or synthetic approvals).
- **Required Safeguards:** Migration `0009` is strictly for source baseline persistence (NEVER includes rejected `P4-DEC-003 Option B` `Blocked -> Ready`); enforces `trg_spec_revision_source_baselines_immutable`, `trg_source_baselines_validate_integrity`, `chk_human_actor`, and 40-hex commit/tree `CHECK` constraints; requires separate read-only DB preflight and explicit migration execution authorization before applying to any database.
- **Affected Tasks:** `P4-T02`, `P4-T05`, `P4-T06`, `P4-T07`, `P4-T09`, `P4-T13`, `P4-T14`, `P4-T15`.
- **Scope & Limitations:** **Design direction approved ONLY.** Creating, applying, or deploying `migrations/0009` SQL is explicitly **NOT AUTHORIZED** by this record.

### `P4-DEC-006` — iOS Source Provenance Parity (`APPROVED: Option A`)
- **Approval Authority & Date:** Human System Owner · `2026-11-23`
- **Approved Option:** **Option A** — Thread verified 40-hex `gitCommitSha` into `iosMetadataPort` (`apps/cli/src/composition/runtime.ts:537,584`) within Phase 4 `P4-T10`, verified with deterministic unit tests on Windows without requiring a macOS runner.
- **Final Rationale:** Eliminates the hardcoded `gitCommitSha: null` provenance gap cleanly at `S`/`M` effort while maintaining Windows-first development.
- **Compatibility Implications:** Zero impact on Windows/Android runtime behavior; preserves `DEFERRED_PLATFORM_UNAVAILABLE` on Windows and zero fabricated iOS build PASS.
- **Required Safeguards:** Same pre/post-build `verifyWorktreeSourceProvenance()`, baseline verification, and `recordVerifiedBuildAndArtifact()` checks as Android.
- **Affected Tasks:** `P4-T10`, `P4-T15`.
- **Scope & Limitations:** Design decision locked; runtime implementation requires separate approval.
