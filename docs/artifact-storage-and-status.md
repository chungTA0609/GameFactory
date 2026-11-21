# Artifact Storage, Audit, and Read-Only Operational Status (FCT-P2-04)

## Authority Separation

- **PostgreSQL (`migrations/0005_artifacts_and_release_gates.sql`):** Authoritative index for `build_records`, `product_artifacts`, `release_approvals`, `signing_events`, `publish_approvals`, `tool_usage_records`, and append-only `audit_events`.
- **Artifact Storage (`LocalContentAddressedArtifactStore` / `ArtifactStoragePort`):** Stores verified product bytes locally under `<root>/<projectKey>/<featureId>/<artifactType>/<sha256_prefix_16>/<fileName>` with a clean interface ready for future object storage.
- **Git:** Authoritative source of code revisions (`git_commit_sha`).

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
