# Artifact Storage, Audit, and Read-Only Operational Status (FCT-P2-04)

## Authority Separation

- **PostgreSQL (`migrations/0005_artifacts_and_release_gates.sql`):** Authoritative index for `build_records`, `product_artifacts`, `release_approvals`, `signing_events`, `publish_approvals`, `tool_usage_records`, and append-only `audit_events`.
- **Artifact Storage (`LocalContentAddressedArtifactStore` / `ArtifactStoragePort`):** Stores verified product bytes locally under `<root>/<projectKey>/<featureId>/<artifactType>/<sha256_prefix_16>/<fileName>` with a clean interface ready for future object storage.
- **Git:** Authoritative source of code revisions (`git_commit_sha`). For Factory-orchestrated Android `ci_build` tasks (`P3H-002`), the isolated feature worktree's full 40-hex `HEAD` commit is verified directly against Git before and after the Unity build (requiring matching repository, branch, expected commit, and clean tracked tree while allowing ignored `Library/` caches) and persisted identically to both `build_records.git_commit_sha` and `product_artifacts.git_commit_sha`. Builds whose source identity cannot be verified or changes during execution fail closed without promoting an artifact; failed builds retain the verified pre-build commit when established or `null` when provenance was unverified/invalidated.

## Approved Product Artifact Types

Strictly limited to: `apk`, `aab`, `ipa`, `source_ref`, `asset_ref`, `unity_scene`, `unity_prefab`.

- Signing/credential files (`.jks`, `.keystore`, `.p12`, `.pem`, `.mobileprovision`, `.env`) are rejected fail-closed (`ART_FORBIDDEN_SECRET_MATERIAL`).
- Operational logs, Static Check summaries, and diagnostics are NOT product artifacts and are NEVER classified as gameplay test reports (ADR-04).

## Read-Only Status CLI Commands (0 LLM Tokens)

```powershell
corepack pnpm run factory -- status --project <key> --feature <feature-id>
corepack pnpm run factory -- artifacts list --project <key> --feature <feature-id> [--type apk]
corepack pnpm run factory -- artifacts show --artifact <artifact-id>
corepack pnpm run factory -- builds list --project <key> --feature <feature-id>
corepack pnpm run factory -- release status --project <key> --feature <feature-id>
corepack pnpm run factory -- review history --task <task-id>
```

Reading status views consumes **0 LLM tokens**, preserves `null`/`unknown` for unreported billable metrics (never inventing `$0`), and NEVER creates or implies approval.

## Computed Feature Completion Semantics (Model A — Approved `P3H-001`)

Feature completion is computed read-only by `WorkflowEngine.checkFeatureCompletionEligibility()` rather than persisted via a separate `features.status = 'completed'` transition (see [ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md](architecture/ADR_P3H_001_COMPUTED_FEATURE_COMPLETION_CONTRACT_v1.1_APPROVED.md), `APPROVED — Human System Owner`):

| Field | Meaning |
|---|---|
| `featureStatus` | Persisted `features.status` governance field (`spec_pending`, `spec_approved`, `blocked` in current runtime write paths; `in_progress`, `human_review`, `completed` remain legacy/reserved enum declarations). **Not** the authoritative indicator of computed feature completion. |
| `specGovernanceStatus` | Governance state of the immutable 4-file spec revision (`draft_pending_approval`, `approved_active`, `approved_superseded`, `rejected`, `conflicting_blocked`). |
| `eligibleForCompletion` | Computed read-only completion eligibility for the active immutable revision and its task/milestone Human Review gates (`per_task` or `milestone_only`). Does **not** verify on-disk APK existence, holding leases, or release signing approval. |
| `blockingReasons` | Deterministic list of unsatisfied completion conditions when `eligibleForCompletion` is `false`. |
| `productionEligible` | Spec-governance production eligibility (whether workers may execute tasks on the active approved revision); **not** production release or signing authorization. |
| `releaseApprovals` | Separate append-only production release approval records (`release_approvals`); `eligibleForCompletion = true` never implies `productionReleaseApproved = true`. |
