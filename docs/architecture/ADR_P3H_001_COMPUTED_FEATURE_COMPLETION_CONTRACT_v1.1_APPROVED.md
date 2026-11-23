# ADR P3H-001 — Computed Feature Completion Contract (Model A)

> **Version:** `1.1`  
> **Status:** `APPROVED — Human System Owner`  
> **Design Direction:** `Model A — Computed Feature Completion`  
> **Review Findings:** `F01–F05`  
> **Approval Authority:** `Human System Owner`  
> **Approval Date:** `2026-11-23`  
> **Approved Scope:** `Model A — Computed Feature Completion; F03 Option 1 — fail-closed exact active immutable revision`  
> **Approval Evidence:** Explicit Human System Owner approval in the current conversation (not a cryptographically verified signature)  
> **Deployment Status:** `NOT AUTHORIZED — Pre-deployment read-only database preflight and separate rollout authorization pending`  
> **Revision Date:** `2026-11-23`  
> **Parent Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Previous Draft:** [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT.md) (`PROPOSED — Draft`, returned `CHANGES_REQUIRED`; preserved unchanged as historical draft, never approved)  
> **Triggering Evidence:** [PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md](../PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md) (`FEATURE_COMPLETION_IMPLEMENTATION_INCONSISTENT`)

---

## Version History

| Version | Status | Description |
|---|---|---|
| Original proposed ADR ([ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT.md](ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT.md)) | `PROPOSED — Draft` (never approved) | Initial Model A lifecycle contract; formal human review returned `CHANGES_REQUIRED` with findings `F01–F05`. |
| `v1.1` (this document) | `APPROVED — Human System Owner` (2026-11-23) | Model A and F03 Option 1 approved after F01–F05 corrections and locally verified F03 fail-closed implementation. No deployment or production signing authorization is granted by this ADR approval. |

---

## 1. Context

During Phase 3 Integration Acceptance (`PHASE3_INTEGRATION_ACCEPTANCE_PASS`) on project `gamefactory-integration` / feature `phase3-integration-probe` (active immutable revision `rev-0007`), **all Phase 3 integration acceptance and task-level human review gates passed. Production release authorization, production signing, publishing, and device QA remain separate and have not been completed as part of Phase 3.**

Specifically, Phase 3 independently verified:

- Approved single-file Antigravity edit (`rev-0006`, Task `P3_PROBE_SMALL_LOCAL`, commit `fce31e3f01e275277ded3b6e143f2bf3341603e7`, Static Check PASS, Human Task Review APPROVED, preserved across revision supersession).
- Zero-LLM Unity `6000.3.28f1` Android Development APK build (`rev-0007`, Task `P3_PROBE_ANDROID_DEV_BUILD`, build `c1223b7d-0752-4134-882a-dd7e7f819d73`, artifact `9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124`, APK SHA-256 `06c01db5b987ec1bdf1f3ec5aeae4572a3535954b658423015c97d47514b7656`, Android APK Signature Scheme v2 debug-only signature verified, Human Build Review APPROVED).
- Live `factory status --json` returned:

```json
{
  "featureStatus": "spec_approved",
  "specGovernanceStatus": "approved_active",
  "eligibleForCompletion": true,
  "blockingReasons": [],
  "productionBlockers": [],
  "holdingLeases": []
}
```

This surfaced an architectural clarity question: does the Factory represent feature completion through a computed eligibility predicate (`eligibleForCompletion`), or is it missing a persisted `features.status = 'completed'` transition?

---

## 2. Identified Implementation Inconsistency

The Phase 3 Feature Lifecycle Audit (`FEATURE_COMPLETION_IMPLEMENTATION_INCONSISTENT`) verified two diverging declarations in the codebase:

1. **Schema & Type Declarations:** `migrations/0001_initial_factory_schema.sql` (lines 40–41) and `packages/core/src/repositories/types.ts` (`FeatureStatus`, lines 38–44) declare six persisted values for `features.status`:
   - `spec_pending`
   - `spec_approved`
   - `in_progress`
   - `human_review`
   - `completed`
   - `blocked`
2. **Actual Runtime Write Paths & Gates:**
   - Every runtime write path to `features.status` (`ProjectRepository.createFeature`, `SpecRevisionRepository.importSpecRevision`, `SpecRevisionRepository.recordSpecApproval`, `SpecRevisionGovernanceService.approveSpecRevision`, `SpecRevisionGovernanceService.rejectSpecRevision`) writes **only** `spec_pending`, `spec_approved`, or `blocked`.
   - Zero write paths exist anywhere in the repository for `in_progress`, `human_review`, or `completed`.
   - `WorkflowEngine.approveTaskInHumanReview` transitions only the task, attempt, and task run to `Completed` (even when `isMilestone = true` and `isEndOfFeature = true`) and never mutates `features.status`.
   - Every operational completion gate (`DagScheduler`, `FixedWorktreeManager.mergeFeatureBranchIntoBase`, `factory release sign`, and `factory status`) evaluates `WorkflowEngine.checkFeatureCompletionEligibility()` (`eligibleForCompletion`) as the authoritative completion eligibility check.
3. **Compliance with Approved Architecture v1.0:** Approved Architecture v1.0 defines the **task** state machine (`Created -> Ready -> Running -> Static Check -> Human Review -> Completed`, plus `Failed`/`Blocked`) and mandatory human approval gates (ADR-11); it does **not** require a persisted `features.status = 'completed'` transition.

---

## 3. Decision: Model A — Computed Feature Completion

The Mobile Game Agent Factory adopts **Model A — Computed Feature Completion**:

- `WorkflowEngine.checkFeatureCompletionEligibility()` (backed by pure predicate `evaluateFeatureCompletionEligibility()`) is the **single authoritative read-only computation** for feature completion eligibility.
- Feature completion is **computed dynamically without mutating database state** from persisted governance and task records (`features`, `spec_approvals`, `tasks`, and `review_actions`).
- The runtime **shall not** introduce a persisted feature-finalization mutation (`factory feature finalize`, `feature_finalizations` table, `completed_at` column, or automatic `features.status = 'completed'` updates).
- `features.status` remains a persisted feature/spec-governance status field (`spec_pending`, `spec_approved`, `blocked` in current runtime write paths). Remaining enum values (`in_progress`, `human_review`, `completed`) are retained as **legacy/reserved declarations** for schema and TypeScript backward compatibility without adding write paths or altering existing migrations.

---

## 4. Decision Status & Human Approval Boundary

- **Current ADR Status:** `APPROVED — Human System Owner` (`Version 1.1`; approved on 2026-11-23).
- **Approval Authority and Evidence:** The Human System Owner explicitly approved **ADR P3H-001 v1.1, Model A, and F03 Option 1** in the current conversation on 2026-11-23. This is an owner-provided governance decision, not a cryptographically verified identity or signature.
- **Approval Scope:** Computed feature completion, with fail-closed validation requiring an exact, explicitly active immutable specification revision. This revision incorporates findings `F01–F05` from the initial draft review (`CHANGES_REQUIRED`). It does **not** supersede or modify [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md).
- **Deployment Boundary:** Approval of the ADR does **not** authorize deployment, rollout, direct database repair/backfill, production release signing, or publishing. Before rollout, the target database(s) must pass the documented read-only preflight, and rollout must be separately authorized.

---

## 5. Canonical Lifecycle Terminology

| Concept / Field | Authoritative Source | Source-Verified Meaning |
|---|---|---|
| `featureStatus` (`features.status`) | Persisted `features` row | Persisted feature/spec-governance field. Reachable runtime values: `spec_pending`, `spec_approved`, `blocked`. Unused legacy/reserved enum values: `in_progress`, `human_review`, `completed`. **Not** the authoritative indicator of task or feature completion. |
| `specGovernanceStatus` | Computed by `SpecRevisionGovernanceService.inspectSpecRevision` (`packages/core/src/workflow/spec-governance.ts:680-703`) | Governance state of an immutable 4-file spec revision: `draft_pending_approval`, `approved_active`, `approved_superseded`, `rejected`, or `conflicting_blocked`. |
| `productionEligible` / `productionBlockers` | Computed by `SpecRevisionGovernanceService.inspectSpecRevision` (`spec-governance.ts:905-927, 962`) | Indicates the applicable **specification-governance eligibility** for production task execution: true iff persisted 4-artifact snapshot integrity passes (`integrity.valid === true`) and `governanceStatus === "approved_active"`. Does **not** check `holdingLeases` availability (which is returned separately and enforced independently by the scheduler, worktree manager, and revision-switch guards) and does **not** authorize production release signing or publishing. |
| `holdingLeases` | Queried separately via `listHoldingLeases(project.id)` (`spec-governance.ts:899, 966`) | Active or `recovery_blocked` worktree/Unity leases for the project. Evaluated independently from both `productionEligible` and `eligibleForCompletion`. |
| `eligibleForCompletion` | Computed read-only by `WorkflowEngine.checkFeatureCompletionEligibility` (`packages/core/src/workflow/engine.ts:1634-1735`) | Computed boolean indicating whether the inspected immutable revision satisfies spec approval and all applicable task/milestone Human Review gates under the feature's `reviewGateMode`. |
| `blockingReasons` | Computed by `checkFeatureCompletionEligibility` | Exact deterministic list of unsatisfied completion conditions when `eligibleForCompletion` is `false` (empty `[]` when `true`). |
| Task Lifecycle (`tasks.current_state`) | Persisted per task & attempt | `Created -> Ready -> Running -> Static Check -> Human Review -> Completed` (plus `Failed` and `Blocked` transitions). Independent from `features.status`. |
| Release Authorization (`releaseApprovals`, `signingEvents`, `publishApprovals`) | Separate append-only release gate tables (`migrations/0005`–`0008`) | Independent human gates for production signing (`verified_ci_oidc` / `verified_signed_approver`) and store publishing. Strictly separate from both `productionEligible` and `eligibleForCompletion`. |

---

## 6. Persisted State vs. Computed Eligibility

Under Model A, the state combination:

```json
{
  "featureStatus": "spec_approved",
  "specGovernanceStatus": "approved_active",
  "eligibleForCompletion": true,
  "blockingReasons": []
}
```

is **expected, canonical, and valid**. Consumers must **not** interpret `featureStatus: "spec_approved"` as meaning "tasks are incomplete", and must **not** expect `featureStatus` to transition to `"completed"`.

### Absence of an Authoritative Persisted Feature Completion Timestamp (`F04`)

**Model A does not provide an authoritative persisted feature completion timestamp.** Computed completion eligibility (`eligibleForCompletion: true`) does not create an immutable historical feature-finalization event or durable `completed_at` timestamp. Task-level `review_actions.created_at` and `audit_events` provide historical audit evidence for individual task approvals, but their timestamps are **not** equivalent to a durable feature-finalization timestamp because:

- A feature may contain multiple tasks completed at different times.
- Under `milestone_only`, non-milestone tasks may remain in `Human Review` (`staticCheckStatus = "pass"`) without individual `review_actions` rows.
- A newer spec revision may later be approved and supersede the earlier revision, causing current `eligibleForCompletion` to transition back to `false` until the new revision's tasks are approved.
- Historical completion of a prior revision can only be reconstructed as revision-scoped task/review history, not as a single feature-level finalization timestamp.

If future compliance, SLA, or reporting requirements demand an authoritative persisted feature-finalization timestamp, a separate ADR (Model B or a dedicated finalization event) will be required.

### Read-Only Evaluation vs. Transactional Snapshot Consistency (`F05`)

**Computed completion eligibility is a read-only evaluation of persisted governance and task records. Unless the caller provides a transaction with suitable isolation or locking guarantees, the evaluation does not guarantee a single consistent database snapshot across multiple queries. Mutating operations relying on eligibility must independently enforce the appropriate concurrency, revision, lease, and authorization safeguards.**

Source-verified execution behavior (`packages/core/src/workflow/engine.ts:1634-1735`, `packages/core/src/repositories/database.ts:87-140`):

1. `checkFeatureCompletionEligibility(options, executor = this.#db)` performs **four sequential read-only `SELECT` queries**: `features` (`getFeatureById`), `spec_approvals` (`getApprovedSpecRevision`), `tasks` (`listTasksBySpecRevision`), and `review_actions` (`SELECT DISTINCT task_id ...`).
2. It performs **zero writes**, emits **zero audit events**, and acquires **zero row locks** (`FOR SHARE` / `FOR UPDATE`).
3. All current production callers (`apps/cli/src/commands.ts:775`, `commands.ts:2423`, `packages/core/src/scheduler/scheduler.ts:498`, `packages/core/src/worktrees/manager.ts:1433`) omit `executor`, causing each of the four queries to run on `PostgresDatabase` (`pool.query`) as an **independent autocommit statement** (not within a single transaction).
4. Even when a caller supplies a transaction from `PostgresDatabase.withTransaction()`, `database.ts:113` executes `BEGIN` under PostgreSQL's default **`READ COMMITTED`** isolation level (per-statement snapshots, not `REPEATABLE READ` or `SERIALIZABLE`).
5. Consequently, concurrent `approveSpecRevision`, `approveTaskInHumanReview`, or `rejectTaskForRework` commits may interleave between the four reads. Callers performing mutations (`mergeFeatureBranchIntoBase`, `factory release sign`) must rely on their own independent lease, worktree, revision-approval (`FOR SHARE`), artifact-hash, and identity safeguards rather than treating `checkFeatureCompletionEligibility()` alone as a concurrency lock.

---

## 7. Task and Milestone Completion Semantics

`WorkflowEngine.checkFeatureCompletionEligibility()` and `evaluateFeatureCompletionEligibility()` (`packages/core/src/workflow/state-machine.ts:312-390`) enforce the following exact deterministic rules for the inspected `(expectedProjectId?, featureRecordId, specRevisionId, expectedSpecRevision, expectedSnapshotHash)`:

1. **Project & Feature Ownership:** Verifies `feature` exists (`getFeatureById`), matches optional `expectedProjectId` (`WF_SPEC_FEATURE_MISMATCH`), verifies any loaded `spec_approvals` row belongs to `(feature.projectId, feature.id)`, and rejects any task in `listTasksBySpecRevision` belonging to another project or feature (`WF_SPEC_FEATURE_MISMATCH`).
2. **Non-empty Task Set:** `tasks.length > 0` for the inspected `specRevisionId`.
3. **Exact Active Immutable Spec Approval & Non-Supersession:** An immutable `spec_approvals` record with `decision === "approved"` belongs to `(feature.projectId, feature.id)` and matches `(specRevisionId, specRevision, snapshotHash)`, **and** the inspected revision is the feature's explicitly active revision (`feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === specRevisionId`). Null active revisions (`feature.activeSpecRevisionId === null`) and superseded revisions fail closed *(implemented and locally verified under `P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`; not yet deployed; ADR approved 2026-11-23 — see Section 8 and Appendix B)*.
4. **Milestone / End-of-Feature Gates (`isMilestone || isEndOfFeature`):** Every milestone or end-of-feature task must have `currentState === "Completed"` **and** an explicit `review_actions` record with `decision === "approve"` for `(featureRecordId, specRevisionId, task.id)`.
5. **`review_gate_mode === "per_task"`:** Every task in the revision must have `currentState === "Completed"` **and** an explicit `review_actions` `decision === "approve"` record. (`per_task` does not require a milestone/end-of-feature task to exist if all tasks are individually approved.)
6. **`review_gate_mode === "milestone_only"`:**
   - Every non-milestone task must be either `currentState === "Completed"` OR (`currentState === "Human Review"` with `staticCheckStatus === "pass"`).
   - At least one milestone or end-of-feature task must exist and be `Completed` with explicit human approval (`approvedMilestoneTaskIds.length > 0`).
7. **Failed / Blocked / In-Progress Tasks:** Any task in `Created`, `Ready`, `Running`, `Static Check`, `Failed`, or `Blocked` (or `Human Review` without approval when review is required) fails eligibility and populates `blockingReasons`.

**Explicit Non-Guarantees of `eligibleForCompletion`:** This predicate does **not** by itself verify:
- On-disk APK/AAB/IPA existence or SHA-256 integrity (verified separately by `LocalContentAddressedArtifactStore` and `factory release sign`).
- Zero holding worktree/Unity leases (verified separately by `FixedWorktreeManager.mergeFeatureBranchIntoBase` and displayed separately in `factory status` as `holdingLeases`).
- Production signing authorization, verified approver identity, or store publishing approval.
- Manual physical Android device gameplay QA.
- Production infrastructure or PostgreSQL role hardening posture.

---

## 8. Immutable Revision and Supersession Behavior

### Supported Workflow Behavior

- Approving a new immutable specification revision via `SpecRevisionGovernanceService.approveSpecRevision` (`packages/core/src/workflow/spec-governance.ts:1369-1396`) runs inside a single PostgreSQL transaction locking `features FOR UPDATE`: it inserts the immutable `spec_approvals` row, invalidates non-terminal prior-revision tasks while preserving completed work, and atomically sets `features.active_spec_revision_id = revision.id`.
- Calling `checkFeatureCompletionEligibility()` against any **superseded** revision where `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId !== specRevisionId` fails closed with `specApproved: false`, `eligibleForCompletion: false`, `eligibleForRelease: false`, and an explicit supersession reason in `blockingReasons`.
- Mutable revision aliases (`latest`, `head`, `current`, `main`, `master`, `default`, `draft`, `wip`, `unapproved`) are rejected immediately via `assertImmutableRevisionValue`.
- Snapshot hash mismatches or missing approvals fail closed.
- Under Model A, approving a newer revision after a prior revision was completion-eligible automatically updates what is active so completion eligibility reflects the new active revision without requiring a separate "reopen feature" transition.

### Null Active Revision Semantics (`activeSpecRevisionId === null` — Finding `F03`)

**Approved Architectural Invariant (Option 1 — Approved 2026-11-23; Implemented & Locally Verified; Not Yet Deployed):** Completion eligibility, specification approval assertions, and governance status classification evaluate strictly against the feature's explicitly active immutable specification revision:

```typescript
feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === specRevisionId
```

Approval does **not** substitute for activation; `feature.activeSpecRevisionId === null` fails closed without falling back to any latest, highest, or inferred revision.

**Implemented Fail-Closed Enforcement (`P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`):**
- `WorkflowEngine.checkFeatureCompletionEligibility()` (`packages/core/src/workflow/engine.ts`): passes `rawSpecApproval` only when `feature.activeSpecRevisionId === options.specRevisionId && approvalBelongsToFeature`. When `feature.activeSpecRevisionId === null` and an approved `spec_approvals` row exists for the feature (Case B), returns `specApproved: false`, `eligibleForCompletion: false`, `eligibleForRelease: false`, with a deterministic blocking reason stating that the feature has no active approved spec revision (`activeSpecRevisionId is null`). Initial drafts without approval (Case A) preserve the existing missing-approval draft message and are not misclassified as corrupted.
- `WorkflowEngine.assertSpecRevisionApproved()` (`packages/core/src/workflow/engine.ts`): rejects approved-but-unactivated revisions (`feature.activeSpecRevisionId === null`) with `WorkflowError("WF_STALE_SPEC_REVISION", ...)` while preserving `WF_SPEC_APPROVAL_REQUIRED` for missing approvals and `WF_SPEC_REVISION_SUPERSEDED` for superseded revisions.
- `classifySpecRevisionGovernanceStatus()` & `SpecRevisionGovernanceService.inspectSpecRevision()` (`packages/core/src/workflow/spec-governance.ts`): classifies an `approved` decision with `activeSpecRevisionId === null` as `"conflicting_blocked"` (never `"approved_active"`), ensuring `inspectSpecRevision()` returns `isActiveRevision: false`, `productionEligible: false`, and an explicit unactivated-revision `productionBlockers` entry. Idempotent replay in `approveSpecRevision()` likewise fails closed (`WF_SPEC_CONFLICTING_DECISION`) if `feature.activeSpecRevisionId === null`, while legitimate `approveSpecRevision()` transactions that call `recordSpecApproval(..., { manageFeatureState: false })` before updating `features.active_spec_revision_id` within the same transaction remain fully supported.

Verified Case Matrix after `P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`:
- **Case A** (`activeSpecRevisionId = null`, no `specApproval`, incomplete tasks): returns `specApproved = false`, `eligibleForCompletion = false` (supported initial draft state; unchanged).
- **Case B** (`activeSpecRevisionId = null`, approved `specApproval` belonging to this feature/project, tasks completed & human-approved): returns **`specApproved = false`, `eligibleForCompletion = false`, `eligibleForRelease = false`** with explicit unactivated-revision blocking reason; governance status is `"conflicting_blocked"` (`productionEligible = false`); `assertSpecRevisionApproved()` throws `WF_STALE_SPEC_REVISION`.
- **Case C** (`activeSpecRevisionId = expected revision ID`, approved `specApproval`, tasks completed & human-approved): returns `specApproved = true`, `eligibleForCompletion = true` (canonical supported completed state; unchanged).
- **Case D** (`activeSpecRevisionId = different revision ID`, approved `specApproval` for requested revision): returns `specApproved = false`, `eligibleForCompletion = false`, `eligibleForRelease = false` (superseded revision blocked fail-closed; unchanged).

**F03 Status:** **Implemented and locally verified** via permanent deterministic Control Plane regression tests (`P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`, Appendix B). **Not yet deployed** to integration/production environments; **human ADR approval granted on 2026-11-23**. Pre-deployment database preflight and separate rollout authorization remain pending.

---

## 9. Human Review Requirements

- Human Review (`review_actions`) remains strictly append-only and immutable (`trg_review_actions_immutable`), rejecting AI/system actors (`ai`, `llm`, `bot`, `agent`, `codex`, `antigravity`, `system`, `auto`) in both application code and PostgreSQL constraints.
- Static Check PASS alone is **never** sufficient for feature completion (ADR-11).
- Approving a task in `Human Review` (including `milestone: true` and `end_of_feature: true` tasks) completes **only that task/attempt/run** (`Human Review -> Completed`) and returns `dependencyEligibility`. It never mutates `features.status` and never implies production release approval.

---

## 10. Release Authorization Separation

Feature completion eligibility and production release authorization remain strictly separated:

```text
eligibleForCompletion = true
        DOES NOT IMPLY
productionReleaseApproved = true
```

`factory release sign` (`evaluateReleaseSigningGate`) requires **all** of:
1. Approved active spec revision (`specApproved === true`).
2. Computed feature completion eligibility (`humanReviewCompleted === completion.eligibleForCompletion === true`).
3. Non-development release candidate (`buildConfiguration === "release_candidate"`; `development` builds fail closed with `REL_DEVELOPMENT_BUILD_FORBIDDEN`).
4. Explicit per-artifact `release_approvals` record bound to exact `(projectId, featureRecordId, specRevisionId, artifactId, artifactSha256, releaseChannel)`.
5. `FACTORY_RELEASE_SIGNING_ENABLED=true` and verified approver identity (`verified_ci_oidc` or `verified_signed_approver`; `trusted_local_cli_unauthenticated` fails closed with `REL_UNTRUSTED_APPROVER_IDENTITY`).
6. Store publishing requires a separate explicit `publish_approvals` record.

---

## 11. Compatibility Guarantees

- **Zero Schema / Migration Changes:** Migrations `0001` through `0008` remain untouched; `features.status` CHECK constraint and existing rows are preserved verbatim.
- **Zero Breaking TypeScript Changes:** `FeatureStatus` union preserves all six declared values so existing callers compile unchanged.
- **Zero Breaking CLI / JSON Changes:** `factory status --json` and `factory tasks list --json` retain exact existing JSON keys and value semantics (`featureStatus`, `specGovernanceStatus`, `eligibleForCompletion`, `blockingReasons`, `productionEligible`, `holdingLeases`, etc.).
- **Read-Only Guarantee:** `checkFeatureCompletionEligibility()` and `factory status` perform zero database writes, zero audit event insertions, and zero LLM calls.

---

## 12. Security Considerations

- **Project & Feature Ownership Hardening:** `CheckFeatureCompletionOptions` accepts optional `expectedProjectId`, and `checkFeatureCompletionEligibility()` enforces fail-closed project/feature ownership verification across the `features` row, `spec_approvals` row, and `tasks` rows (preventing a cross-feature `specRevisionId` from falsely reporting `specApproved: true` even when `feature.activeSpecRevisionId === null`).
- **Null Active Revision Risk (`F03`):** Fail-closed enforcement requiring `feature.activeSpecRevisionId === specRevisionId` (`P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`) is **implemented and locally verified** (not yet deployed; ADR approved 2026-11-23). Because PostgreSQL does not itself prohibit `features.active_spec_revision_id IS NULL` alongside an approved `spec_approvals` row (e.g., via custom `recordSpecApproval({ manageFeatureState: false })` callers or manual DB edits), operators must run the read-only preflight inspection query in Appendix B against existing databases before deployment.
- **Identity Trust Boundary:** Local CLI spec approvals and task reviews operate under `trusted_local_cli_unauthenticated` (human actor syntax + anti-AI denylist, without cryptographic auth); production signing remains gated by verified CI/signed identity.
- **Concurrency Boundary (`F05`):** Because `checkFeatureCompletionEligibility()` executes unlocked reads across independent statements by default, security-critical mutations must enforce their own transactional/fencing/hash/identity checks rather than trusting a prior read-only eligibility boolean.

---

## 13. Rejected Alternative: Model B — Persisted Feature Completion

Model B (adding `factory feature finalize`, an append-only `feature_finalizations` table, `completed_at`, and transactional `features.status = 'completed'` updates) was evaluated during the Phase 3 audit and **rejected for the current phase** because:

1. Approved Architecture v1.0 does not mandate a persisted feature-finalization state machine.
2. Persisting `completed` introduces dual sources of truth (`features.status` vs. `checkFeatureCompletionEligibility()`) that can drift whenever a new spec revision is approved or a task is reworked.
3. It requires additional schema migrations, locking/idempotency choreography, and reopen-after-completion semantics without an active downstream consumer requiring an immutable feature-finalization event.
4. Adding a redundant human finalization command after human approval of the final milestone/end-of-feature task adds operator friction with no safety gain over existing task review + release approval gates.

---

## 14. Trade-Offs

| Dimension | Model A (Selected) | Model B (Deferred / Rejected) |
|---|---|---|
| State consistency across spec revisions | Automatic for active revisions (single computed source of truth; zero persisted status drift) | Requires explicit reopen/invalidation transitions |
| Schema & operational complexity | Zero new migrations, tables, or CLI commands | New migration, table/columns, locking & idempotency paths |
| Authoritative feature completion timestamp (`F04`) | **Not provided.** Task review timestamps provide historical task evidence only, not a durable feature-finalization timestamp. | Persisted explicitly (`completed_at` / `feature.finalized` event) |
| Snapshot consistency (`F05`) | Read-only multi-query evaluation without snapshot isolation unless caller provides a suitable transaction | Persisted row written inside one atomic transaction |
| External SQL reporting | Must evaluate active revision tasks/reviews or call `factory status --json` | Simple `WHERE features.status = 'completed'` query |

---

## 15. Future Migration or Cleanup Options

- **Option 1 (`P3H-001-F03-RUNTIME-CONTRACT-CORRECTION` — Scoped Runtime Tightening):** Implemented and locally verified (Appendix B) to require `feature.activeSpecRevisionId === specRevisionId` fail-closed across completion eligibility, spec-approval assertions, and governance status classification. ADR approved on 2026-11-23; pre-deployment read-only existing-data preflight inspection and separate rollout authorization remain required.
- **Option 2 (Future Schema Cleanup — Separate Compatibility Review):** If external consumers confirm no dependency on legacy `FeatureStatus` values (`in_progress`, `human_review`, `completed`), a future migration could narrow `features.status` after auditing all downstream queries.
- **Option 3 (Future Model B Upgrade — Separate ADR Required):** If Phase 4+ introduces external billing, portfolio SLA reporting, or cross-feature release trains requiring an authoritative persisted feature-finalization timestamp (`completed_at`) and immutable `feature.finalized` event, a new ADR can introduce `feature_finalizations` cleanly on top of Model A without breaking existing task/review records.

---

## 16. Verification Requirements

Model A compliance is continuously verified by permanent deterministic Control Plane regression tests (`corepack pnpm run test`, `node:test`, zero live PostgreSQL/Unity/LLM calls):

- Completion eligibility across `per_task` and `milestone_only` review gates, active/superseded revisions, snapshot hash mismatches, missing approvals, empty task sets, and failed/blocked/pending tasks.
- Cross-project and cross-feature isolation enforcement in `checkFeatureCompletionEligibility()`.
- Proof that `checkFeatureCompletionEligibility()` executes strictly read-only `SELECT` queries (zero SQL mutations) and `approveTaskInHumanReview()` completes only the task without mutating `features.status`.
- Proof that `eligibleForCompletion: true` never implies or bypasses production release signing approval or verified approver identity.
- CLI JSON contract backward compatibility (`featureStatus: "spec_approved"` + `eligibleForCompletion: true`) and unambiguous human-readable status presentation.
- Permanent F03 regression coverage (`packages/core/test/p3h001-f03-active-revision-contract.test.mjs`) verifying Cases A–D (including Case B: same-feature approved revision with `activeSpecRevisionId === null`), `WorkflowEngine.assertSpecRevisionApproved()`, `classifySpecRevisionGovernanceStatus()` + `SpecRevisionGovernanceService.inspectSpecRevision()`, supported `SpecRevisionGovernanceService.approveSpecRevision()` workflow compatibility with intermediate `manageFeatureState: false`, `per_task` / `milestone_only` preservation, and release-signing separation.

---

## 17. Open Risks

1. **Legacy Enum Visibility:** External SQL queries inspecting `features.status` directly without consulting `eligibleForCompletion` may misinterpret `spec_approved` as incomplete until callers align with this contract.
2. **No Authoritative Feature Completion Timestamp (`F04`):** Model A provides no persisted feature-finalization event or durable `completed_at`; consumers needing SLA/audit finalization timestamps must not substitute arbitrary task `review_actions.created_at` timestamps as an authoritative feature completion time.
3. **Null Active Revision Contract Gap (`F03`) — Pre-Deployment Audit & Rollout Gate:** Runtime fail-closed enforcement (`P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`) is implemented and locally verified, but **not yet deployed**. Human ADR approval was granted on 2026-11-23; database preflight and rollout authorization remain pending. Existing databases and custom repository callers (`recordSpecApproval({ manageFeatureState: false })`) must be assessed via the read-only preflight inspection procedure in Appendix B before deployment; any anomalous rows discovered require a separately authorized data reconciliation process.
4. **Non-Transactional Multi-Query Read Semantics (`F05`):** Default calls to `checkFeatureCompletionEligibility()` run four separate autocommit queries with zero locks; concurrent revision switches or task reviews can interleave between reads. Mutating callers must enforce independent transactional/lease/hash safeguards.
5. **ADR Approved; Deployment Pending:** Human System Owner approved ADR v1.1 (Model A and F03 Option 1) on 2026-11-23. This approval does not imply deployment authorization, database preflight completion, or production signing/publishing approval.

---

## 18. Explicit Non-Goals

This ADR explicitly does **NOT**:

- Amend Approved Architecture v1.0 or any approved ADR (`ADR-01` through `ADR-12`).
- Deploy `P3H-001-F03-RUNTIME-CONTRACT-CORRECTION` automatically or treat the approved ADR as deployment, database repair/backfill, release signing, or publishing authorization.
- Introduce `factory feature finalize`, `feature_finalizations`, or `completed_at`.
- Transition `features.status` to `in_progress`, `human_review`, or `completed`.
- Modify existing PostgreSQL migrations (`0001`–`0008`) or drop `FeatureStatus` enum values.
- Alter task states, Human Review gates, build provenance (`P3H-002`), or production release signing / publishing gates.
- Backfill or mutate any Phase 3 historical database, Git, or APK records.

---

## Appendix A — Human Review Corrections F01–F05

| Finding | Original Section | Verified Root Cause | Correction in v1.1 | Runtime Change Required? | Status |
|---|---|---|---|---|---|
| **F01** | Section 1 (Context) | Draft stated `"every production and review gate succeeded"`, conflating Phase 3 integration acceptance with production release signing, publishing, verified identity, and device QA. | Replaced with explicit scope boundary stating all Phase 3 integration acceptance and task-level human review gates passed while production release authorization, signing, publishing, and device QA remain separate and incomplete. Preserved `PHASE3_INTEGRATION_ACCEPTANCE_PASS` evidence verbatim. | No | `RESOLVED_DOCUMENTATION` |
| **F02** | Section 5 (Canonical Lifecycle Terminology) | Draft stated `productionEligible` meant `"whether workers may execute tasks on the active approved revision without holding-lease conflicts"`. Source inspection (`spec-governance.ts:899-966`) proved `holdingLeases` is queried and returned separately and is **not** evaluated in `productionBlockers` or `productionEligible` (`integrity.valid && governanceStatus === "approved_active"` only). | Corrected Section 5 table to document exact implemented `productionEligible` semantics (snapshot integrity + `approved_active`), separately documented `holdingLeases`, and reiterated separation from release signing authorization. | No | `RESOLVED_DOCUMENTATION` |
| **F03** | Sections 7, 8, 12, 17 | Draft claimed completion applies strictly to the active revision, whereas `engine.ts` (`checkFeatureCompletionEligibility`, `assertSpecRevisionApproved`) and `spec-governance.ts` (`classifySpecRevisionGovernanceStatus`, `approveSpecRevision` exactReplay) previously treated `activeSpecRevisionId === null` as non-superseded / `approved_active`. | Implemented and locally verified fail-closed Option 1 (`P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`) requiring `feature.activeSpecRevisionId === specRevisionId` across completion eligibility, approval assertions, governance classification/inspection, and idempotent approval replay, backed by permanent regression tests and a documented read-only existing-data preflight query in Appendix B. | Yes (implemented & locally verified; not yet deployed) | `IMPLEMENTED_LOCALLY_ADR_APPROVED_PENDING_ROLLOUT` |
| **F04** | Sections 6, 14 (Trade-Offs), 17 (Open Risks) | Draft stated completion time was `"derivable from latest review_actions.created_at"` / `"inferred from the terminal task's review_actions.created_at"`, overstating task timestamps as an authoritative feature completion timestamp. | Explicitly stated in Sections 6, 14, 15, and 17 that Model A provides **no** authoritative persisted feature completion timestamp; task review/audit timestamps are historical task evidence only and cannot substitute for a durable feature-finalization timestamp. | No | `RESOLVED_DOCUMENTATION` |
| **F05** | Sections 6, 12, 14, 17 | Draft described eligibility as `"a point-in-time read-only derivation"` without clarifying transaction/snapshot semantics. Source inspection (`engine.ts:1634-1735`, `database.ts:87-140`, and all 4 callers) confirmed 4 sequential autocommit `SELECT` queries with zero locks (and `READ COMMITTED` even inside `withTransaction`). | Distinguished read-only execution from transactional snapshot consistency in Sections 6, 12, 14, and 17; documented exact 4-query autocommit / `READ COMMITTED` / zero-lock behavior and stated that mutating operations must independently enforce concurrency, revision, lease, and authorization safeguards. | No | `RESOLVED_DOCUMENTATION` |

---

## Appendix B — Runtime Follow-Up: `P3H-001-F03-RUNTIME-CONTRACT-CORRECTION`

> **Implementation Status:** `IMPLEMENTED — LOCALLY VERIFIED (NOT YET DEPLOYED; ADR APPROVED 2026-11-23)`
> **Selected Option:** `Option 1 — Require Exact Active Immutable Revision`
> **Classification:** `F03_NULL_ACTIVE_REVISION_CONTRACT_GAP`
> **Governance Approval:** ADR P3H-001 v1.1 approved by Human System Owner on 2026-11-23 (Model A and F03 Option 1).  
> **Remaining Deployment Gate:** Pre-deployment read-only existing-data audit and separate rollout authorization required; neither is established by ADR approval.

1. **Verified Root Cause:** Control-plane guards in `packages/core/src/workflow/engine.ts` (`checkFeatureCompletionEligibility`, `assertSpecRevisionApproved`) and `packages/core/src/workflow/spec-governance.ts` (`classifySpecRevisionGovernanceStatus`, `approveSpecRevision` exactReplay) previously guarded supersession with `activeSpecRevisionId !== null && activeSpecRevisionId !== specRevisionId`, causing `activeSpecRevisionId === null` to be treated as non-superseded / `"approved_active"` when an approved `spec_approvals` row existed without `features.active_spec_revision_id` populated.
2. **Updated Source Functions:**
   - `WorkflowEngine.checkFeatureCompletionEligibility()` (`packages/core/src/workflow/engine.ts`)
   - `WorkflowEngine.assertSpecRevisionApproved()` (`packages/core/src/workflow/engine.ts`)
   - `classifySpecRevisionGovernanceStatus()`, `SpecRevisionGovernanceService.inspectSpecRevision()`, and `SpecRevisionGovernanceService.approveSpecRevision()` exactReplay guard (`packages/core/src/workflow/spec-governance.ts`)
3. **Enforced Invariant:** An immutable specification revision is considered active and completion-eligible **only** when `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === specRevisionId`. Approval does not substitute for activation; null active revisions fail closed without fallback.
4. **Implemented Runtime Changes (Locally Verified):**
   - `checkFeatureCompletionEligibility`: passes `rawSpecApproval` only when `feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId === options.specRevisionId && approvalBelongsToFeature`. For Case B (`activeSpecRevisionId === null` with same-feature approval), returns `specApproved: false`, `eligibleForCompletion: false`, `eligibleForRelease: false`, and deterministic blocking reason `Feature "<featureId>" (<id>) has no active approved spec revision (activeSpecRevisionId is null); approved spec revision "<specRevision>" (<specRevisionId>) is not active.`. Preserves Case A draft messaging, Case C success, Case D supersession diagnostics, and read-only `SELECT`-only execution.
   - `assertSpecRevisionApproved`: throws `WorkflowError("WF_STALE_SPEC_REVISION", ...)` when `feature.activeSpecRevisionId === null` despite an existing approval record, preserving `WF_SPEC_APPROVAL_REQUIRED` for missing approvals and `WF_SPEC_REVISION_SUPERSEDED` for superseded revisions.
   - `classifySpecRevisionGovernanceStatus` & `inspectSpecRevision`: classifies approved decision with `activeSpecRevisionId === null` as `"conflicting_blocked"` (never `"approved_active"`), sets `isActiveRevision: false` and `productionEligible: false`, and records an explicit unactivated-revision `productionBlockers` entry.
   - `approveSpecRevision` exactReplay: rejects replay as active with `WF_SPEC_CONFLICTING_DECISION` if `feature.activeSpecRevisionId === null`, while keeping normal `approveSpecRevision()` transactions (which invoke `recordSpecApproval(..., { manageFeatureState: false })` followed immediately by `UPDATE features SET active_spec_revision_id = $1, status = 'spec_approved'` within the same transaction) intact.
5. **Verified Behavior Before and After:**
   - **Case A** (`active=null`, no approval): `false` -> `false` (unchanged initial draft behavior).
   - **Case B** (`active=null`, same-feature approved row, completed human-approved tasks): `true` (before) -> **`false` fail-closed** (after).
   - **Case C** (`active=revId`, approved row, completed human-approved tasks): `true` -> `true` (unchanged canonical behavior).
   - **Case D** (`active=otherRevId`, approved row for `revId`): `false` -> `false` (unchanged supersession fail-closed behavior).
6. **Backward-Compatibility Impact:**
   - **No behavior change is expected for features using supported specification approval workflows with valid active revision references. Existing databases and custom repository callers must be assessed for approved revisions that lack an active revision reference before deployment.**
   - Custom callers or test fixtures that construct `FeatureRecord` rows with `activeSpecRevisionId: null` while expecting an approved revision to pass, or callers invoking `recordSpecApproval(..., { manageFeatureState: false })` without activating `features.active_spec_revision_id`, will now fail closed as intended.
7. **Database Migration Requirements & Read-Only Existing-Data Preflight:**
   - **No schema migration required** for the runtime guard (`migrations/0001`–`0008` remain unchanged).
   - Before deploying this runtime correction to any existing PostgreSQL environment, operators must run the following **read-only** SQL preflight inspection (no credentials hardcoded; no automatic writes or backfills):

```sql
SELECT
  p.project_key,
  f.id AS feature_record_id,
  f.feature_id,
  f.status AS feature_status,
  f.active_spec_revision_id,
  sa.id AS spec_approval_id,
  sa.spec_revision_id,
  sa.spec_revision,
  sa.snapshot_hash,
  sa.actor,
  sa.decided_at
FROM features f
JOIN projects p ON p.id = f.project_id
JOIN spec_approvals sa
  ON sa.feature_record_id = f.id
  AND sa.project_id = f.project_id
  AND sa.decision = 'approved'
WHERE f.active_spec_revision_id IS NULL
ORDER BY p.project_key ASC, f.feature_id ASC, sa.decided_at DESC, sa.id DESC;
```

   - Expected clean preflight result: `0 rows`. If any rows are returned, do **not** auto-backfill during runtime deployment; anomalous rows require a separately authorized, audited data reconciliation process before rollout.
8. **Regression Tests Verified Locally:**
   - Added permanent deterministic `node:test` suite `packages/core/test/p3h001-f03-active-revision-contract.test.mjs` covering Cases A–D (including Case B same-feature approval + `activeSpecRevisionId = null`), `assertSpecRevisionApproved()`, `classifySpecRevisionGovernanceStatus()` + `inspectSpecRevision()`, supported `approveSpecRevision()` (`manageFeatureState: false` transaction flow + idempotent replay), `per_task` / `milestone_only` preservation, and release-signing separation.
9. **Human Decision and Remaining Rollout Gates:**
    - **Gate 1 (Architecture Governance): APPROVED.** Human System Owner approved ADR P3H-001 v1.1 (Model A and F03 Option 1) on 2026-11-23. This approval is recorded from the conversation, not represented as a cryptographically verified signature.
    - **Gate 2 (Pre-Deployment Preflight): PENDING.** Execute the read-only SQL preflight query above against each target PostgreSQL database to confirm zero anomalous `active_spec_revision_id IS NULL` + approved `spec_approvals` rows prior to deployment.
    - **Gate 3 (Rollout Authorization): PENDING.** Obtain a separate explicit authorization before deploying or pushing the runtime changes. No automatic database repair, production signing, or publishing is authorized.
10. **Residual Risk After Implementation:** PostgreSQL still permits `features.active_spec_revision_id IS NULL` at the schema level (by design for initial unapproved draft features), so a direct SQL edit or misused `recordSpecApproval({ manageFeatureState: false })` call could still produce an inconsistent database row; however, the Control Plane runtime now fails closed on every such row rather than treating it as active or completion-eligible.
