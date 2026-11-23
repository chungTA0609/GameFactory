# ADR P3H-001 — Computed Feature Completion Contract (Model A)

> **Status:** `PROPOSED — Pending Human Review`  
> **Proposal Date:** 2026-11-23  
> **Parent Architecture:** [MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md](MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md) (`APPROVED — Architecture v1.0`)  
> **Triggering Evidence:** [PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md](../PHASE3_INTEGRATION_ACCEPTANCE_CLOSURE.md) (`FEATURE_COMPLETION_IMPLEMENTATION_INCONSISTENT`)  
> **Approval Boundary:** This ADR has **NOT** yet received formal human architectural approval. Per Approved Architecture v1.0 governance, operator review and explicit human sign-off are required before treating this ADR as permanently approved.

---

## 1. Context

During Phase 3 Integration Acceptance on project `gamefactory-integration` / feature `phase3-integration-probe` (active immutable revision `rev-0007`), every production and review gate succeeded:

- Approved single-file Antigravity edit (`rev-0006`, commit `fce31e3f01e275277ded3b6e143f2bf3341603e7`, Static Check PASS, Human Review APPROVED, preserved across revision supersession).
- Zero-LLM Unity `6000.3.28f1` Android Development APK build (`rev-0007`, build `c1223b7d-0752-4134-882a-dd7e7f819d73`, artifact `9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124`, APK SHA-256 `06c01db5...`, APK Signature Scheme v2 debug-signed, Human Review APPROVED).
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
   - Every operational completion gate (`DagScheduler`, `FixedWorktreeManager.mergeFeatureBranchIntoBase`, `factory release sign`, and `factory status`) evaluates `WorkflowEngine.checkFeatureCompletionEligibility()` (`eligibleForCompletion`) as the authoritative decision.
3. **Compliance with Approved Architecture v1.0:** Approved Architecture v1.0 defines the **task** state machine (`Created -> Ready -> Running -> Static Check -> Human Review -> Completed`, plus `Failed`/`Blocked`) and mandatory human approval gates (ADR-11); it does **not** require a persisted `features.status = 'completed'` transition.

---

## 3. Decision: Model A — Computed Feature Completion

The Mobile Game Agent Factory adopts **Model A — Computed Feature Completion**:

- `WorkflowEngine.checkFeatureCompletionEligibility()` (backed by pure predicate `evaluateFeatureCompletionEligibility()`) is the **single authoritative source of truth** for feature completion eligibility.
- Feature completion is **computed dynamically and read-only** from the active immutable specification revision (`spec_revisions`), its human approval (`spec_approvals`), its tasks (`tasks`), and explicit human review approvals (`review_actions`).
- The runtime **shall not** introduce a persisted feature-finalization mutation (`factory feature finalize`, `feature_finalizations` table, `completed_at` column, or automatic `features.status = 'completed'` updates).
- `features.status` remains a persisted feature/spec-governance status field (`spec_pending`, `spec_approved`, `blocked` in current runtime write paths). Remaining enum values (`in_progress`, `human_review`, `completed`) are retained as **legacy/reserved declarations** for schema and TypeScript backward compatibility without adding write paths or altering existing migrations.

---

## 4. Decision Status & Human Approval Boundary

- **Current ADR Status:** `PROPOSED — Pending Human Review`.
- This ADR and its accompanying documentation/test alignment were prepared during targeted P3H-001 engineering hardening.
- In accordance with Approved Architecture v1.0 governance, no automated agent or CLI process may self-approve an ADR. Formal approval requires explicit human review and sign-off by the system owner.

---

## 5. Canonical Lifecycle Terminology

| Concept / Field | Authoritative Source | Meaning |
|---|---|---|
| `featureStatus` (`features.status`) | Persisted `features` row | Persisted feature/spec-governance field. Reachable runtime values: `spec_pending`, `spec_approved`, `blocked`. Unused legacy/reserved enum values: `in_progress`, `human_review`, `completed`. **Not** the authoritative indicator of task or feature completion. |
| `specGovernanceStatus` | Computed by `SpecRevisionGovernanceService.inspectSpecRevision` | Governance state of an immutable 4-file spec revision: `draft_pending_approval`, `approved_active`, `approved_superseded`, `rejected`, or `conflicting_blocked`. |
| `eligibleForCompletion` | Computed read-only by `WorkflowEngine.checkFeatureCompletionEligibility` | Computed boolean indicating whether the inspected active immutable revision satisfies spec approval and all applicable task/milestone Human Review gates under the feature's `reviewGateMode`. |
| `blockingReasons` | Computed by `checkFeatureCompletionEligibility` | Exact deterministic list of unsatisfied completion conditions when `eligibleForCompletion` is `false` (empty `[]` when `true`). |
| `productionEligible` / `productionBlockers` | Computed by `SpecRevisionGovernanceService` | Spec-governance production eligibility (whether workers may execute tasks on the active approved revision without holding-lease conflicts). **Not** production release or signing authorization. |
| Task Lifecycle (`tasks.current_state`) | Persisted per task & attempt | `Created -> Ready -> Running -> Static Check -> Human Review -> Completed` (plus `Failed` and `Blocked` transitions). Independent from `features.status`. |
| Release Authorization (`releaseApprovals`, `signingEvents`, `publishApprovals`) | Separate append-only release gate tables (`migrations/0005`–`0008`) | Independent human gates for production signing (`verified_ci_oidc` / `verified_signed_approver`) and store publishing. Strictly separate from `eligibleForCompletion`. |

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

**Important Distinction:** Computed completion eligibility (`eligibleForCompletion: true`) is a point-in-time read-only derivation over immutable persisted records. **It does not create an immutable historical feature-finalization event or durable `completed_at` timestamp.** If future compliance or downstream reporting requires a durable finalization event, a separate Architecture Change Request / ADR will be required.

---

## 7. Task and Milestone Completion Semantics

`evaluateFeatureCompletionEligibility()` enforces the following exact deterministic rules for the inspected `(featureRecordId, specRevisionId, expectedSpecRevision, expectedSnapshotHash)`:

1. **Non-empty task set:** `tasks.length > 0` for the inspected `specRevisionId`.
2. **Exact immutable spec approval:** An immutable `spec_approvals` record with `decision === "approved"` matches `(projectId, featureRecordId, specRevisionId, specRevision, snapshotHash)` and the revision is **not superseded** (`feature.activeSpecRevisionId === null || feature.activeSpecRevisionId === specRevisionId`).
3. **Milestone / End-of-Feature Gates (`isMilestone || isEndOfFeature`):** Every milestone or end-of-feature task must have `currentState === "Completed"` **and** an explicit `review_actions` record with `decision === "approve"` for `(featureRecordId, specRevisionId, task.id)`.
4. **`review_gate_mode === "per_task"`:** Every task in the revision must have `currentState === "Completed"` **and** an explicit `review_actions` `decision === "approve"` record. (`per_task` does not require a milestone/end-of-feature task to exist if all tasks are individually approved.)
5. **`review_gate_mode === "milestone_only"`:**
   - Every non-milestone task must be either `currentState === "Completed"` OR (`currentState === "Human Review"` with `staticCheckStatus === "pass"`).
   - At least one milestone or end-of-feature task must exist and be `Completed` with explicit human approval (`approvedMilestoneTaskIds.length > 0`).
6. **Failed / Blocked / In-Progress Tasks:** Any task in `Created`, `Ready`, `Running`, `Static Check`, `Failed`, or `Blocked` (or `Human Review` without approval when review is required) fails eligibility and populates `blockingReasons`.

**Explicit Non-Guarantees of `eligibleForCompletion`:** This predicate does **not** by itself verify:
- On-disk APK/AAB/IPA existence or SHA-256 integrity (verified separately by `LocalContentAddressedArtifactStore` and `factory release sign`).
- Zero holding worktree/Unity leases (verified separately by `FixedWorktreeManager.mergeFeatureBranchIntoBase` and displayed separately in `factory status` as `holdingLeases`).
- Production signing authorization, verified approver identity, or store publishing approval.
- Manual physical Android device gameplay QA.
- Production infrastructure or PostgreSQL role hardening posture.

---

## 8. Immutable Revision and Supersession Behavior

- Approving a new immutable specification revision (`SpecRevisionGovernanceService.approveSpecRevision`) atomically updates `features.active_spec_revision_id` to the new revision, preserves completed historical tasks and review records on prior revisions, and invalidates non-terminal prior tasks.
- Calling `checkFeatureCompletionEligibility()` against any **superseded** revision (`feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId !== specRevisionId`) fails closed with `specApproved: false`, `eligibleForCompletion: false`, `eligibleForRelease: false`, and an explicit supersession reason in `blockingReasons`.
- Mutable revision aliases (`latest`, `head`, `current`, `main`, `master`, `default`, `draft`, `wip`, `unapproved`) are rejected immediately via `assertImmutableRevisionValue`.
- Snapshot hash mismatches or missing approvals fail closed.
- Under Model A, approving a newer revision after a prior revision was completion-eligible immediately and automatically reflects the new active revision's completion status without requiring a separate "reopen feature" transition.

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
5. `FACTORY_RELEASE_SIGNING_ENABLED=true` and verified approver identity (`verified_ci_oidc` or `verified_signed_approver`; `trusted_local_cli_unauthenticated` fails closed).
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
- **Identity Trust Boundary:** Local CLI spec approvals and task reviews operate under `trusted_local_cli_unauthenticated` (human actor syntax + anti-AI denylist, without cryptographic auth); production signing remains gated by verified CI/signed identity.
- **No Implicit Privilege Escalation:** Read-only completion computation cannot mutate workflow state, cannot acquire/release leases, and cannot authorize release signing or publishing.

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
| State consistency across spec revisions | Automatic (single source of truth; zero drift) | Requires explicit reopen/invalidation transitions |
| Schema & operational complexity | Zero new migrations, tables, or CLI commands | New migration, table/columns, locking & idempotency paths |
| Durable feature-level completion timestamp | Not persisted directly (derivable from latest `review_actions.created_at` on active revision) | Persisted explicitly (`completed_at` / `feature.finalized` event) |
| External SQL reporting | Must evaluate active revision tasks/reviews or call `factory status --json` | Simple `WHERE features.status = 'completed'` query |

---

## 15. Future Migration or Cleanup Options

- **Option 1 (Future Schema Cleanup — Separate Compatibility Review):** If external consumers confirm no dependency on legacy `FeatureStatus` values (`in_progress`, `human_review`, `completed`), a future migration could narrow `features.status` (or rename/document it as governance status) after auditing all downstream queries.
- **Option 2 (Future Model B Upgrade — Separate ADR Required):** If Phase 4+ introduces external billing, portfolio SLA reporting, or cross-feature release trains requiring an immutable feature-finalization event and durable `completed_at`, a new ADR can introduce `feature_finalizations` cleanly on top of Model A without breaking existing task/review records.

---

## 16. Verification Requirements

Model A compliance is continuously verified by permanent deterministic Control Plane regression tests (`corepack pnpm run test`, `node:test`, zero live PostgreSQL/Unity/LLM calls):

- Completion eligibility across `per_task` and `milestone_only` review gates, active/superseded revisions, snapshot hash mismatches, missing approvals, empty task sets, and failed/blocked/pending tasks.
- Cross-project and cross-feature isolation enforcement in `checkFeatureCompletionEligibility()`.
- Proof that `checkFeatureCompletionEligibility()` is strictly read-only (zero SQL mutations) and `approveTaskInHumanReview()` completes only the task without mutating `features.status`.
- Proof that `eligibleForCompletion: true` never implies or bypasses production release signing approval or verified approver identity.
- CLI JSON contract backward compatibility (`featureStatus: "spec_approved"` + `eligibleForCompletion: true`) and unambiguous human-readable status presentation.

---

## 17. Open Risks

1. **Legacy Enum Visibility:** External SQL queries inspecting `features.status` directly without consulting `eligibleForCompletion` may misinterpret `spec_approved` as incomplete until callers align with this contract.
2. **No Persisted Finalization Audit Event:** Because status evaluation is read-only, completion time is inferred from the terminal task's `review_actions.created_at` / `task.transition.completed` event rather than a dedicated `feature.finalized` audit row.
3. **Point-in-Time Read Semantics:** `checkFeatureCompletionEligibility()` is a read-only check without row locks unless invoked inside a caller-managed locked transaction; mutating gates (such as merge or signing) must enforce their own lease/fencing and transactional checks.
4. **Pending Human ADR Approval:** This ADR remains `PROPOSED — Pending Human Review` until explicitly signed off by the operator.

---

## 18. Explicit Non-Goals

This ADR explicitly does **NOT**:

- Amend Approved Architecture v1.0 or any approved ADR (`ADR-01` through `ADR-12`).
- Introduce `factory feature finalize`, `feature_finalizations`, or `completed_at`.
- Transition `features.status` to `in_progress`, `human_review`, or `completed`.
- Modify existing PostgreSQL migrations (`0001`–`0008`) or drop `FeatureStatus` enum values.
- Alter task states, Human Review gates, build provenance (`P3H-002`), or production release signing / publishing gates.
- Backfill or mutate any Phase 3 historical database, Git, or APK records.
