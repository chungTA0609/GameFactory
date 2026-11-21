# Production Signing & Release Gate Policy (FCT-P2-03)

## Four Distinct Authorization Boundaries

The Game Factory strictly separates four independent human gates:

1. **Specification Approval (`spec_approvals`):** Authorizes production tasks against an immutable 4-file `spec_revision` + `snapshot_hash`.
2. **Task / Manual Human Review (`review_actions`):** Authorizes `Human Review -> Completed` after human gameplay/device review.
3. **Production Release Signing Approval (`release_approvals`):** Authorizes signing a **single exact artifact** bound to `(project_id, feature_record_id, spec_revision_id, artifact_id, artifact_sha256, release_channel)`.
4. **Store Publishing Approval (`publish_approvals`):** Separate explicit opt-in required before any app-store upload (`google_play`, `app_store_connect`, or `internal_distribution`).

## Security Controls

- **Safe Defaults:** `signingEnabled: false`, `requireVerifiedApproverIdentity: true`, `allowAutoPublish: false`.
- **Identity Assurance:** Unauthenticated local CLI `--actor` (`trusted_local_cli_unauthenticated`) is blocked fail-closed by default for production signing; CI OIDC (`verified_ci_oidc`) or signed approver identity (`verified_signed_approver`) is required.
- **No Approval Inference or Reuse:** Build PASS, spec approval, completed tasks, CI triggers, or `approved=true` flags NEVER authorize signing. An approval for one artifact SHA-256 cannot sign a different artifact.
- **Secret Isolation:** Signing keystores and passwords are resolved only through P0-02 `SecretStoreRegistry` (`env:` / `vault:`) AFTER the release gate passes; passwords are passed via short-lived env vars (`env:...` / `-storepass:env`), never CLI args, never logged, never stored in PostgreSQL, and never placed in LLM prompts.
- **APK vs. AAB Procedure Separation:** APK signing uses `apksigner sign` + `apksigner verify`; AAB signing uses `jarsigner -sigalg SHA256withRSA -digestalg SHA-256` + `jarsigner -verify -strict`.
