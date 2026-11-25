import type { ArtifactSigningStatus } from "../artifacts/types.js";
import type {
  AndroidAabSignatureAlgorithm,
  ApprovalAction,
  ApproverIdentityTrustConfig,
  FactoryConfig,
  OidcJwtAlgorithm,
  SecretStoreRegistry,
  SignedApproverAlgorithm
} from "../config/index.js";
import type { CommandProcessRunner } from "../static-checks/index.js";
import type { ReleaseGateErrorCode } from "./errors.js";

export type {
  AndroidAabSignatureAlgorithm,
  ApprovalAction,
  ApproverIdentityTrustConfig,
  OidcJwtAlgorithm,
  SignedApproverAlgorithm
};

export type IdentityAssuranceLevel =
  | "verified_ci_oidc"
  | "verified_signed_approver"
  | "trusted_local_cli_unauthenticated";

export type SigningToolKind = "apksigner" | "jarsigner" | "codesign_xcode";

export type AndroidSigningKeyRole = "google_play_upload_key" | "direct_release_key";

export type ReleaseApprovalDecision = "approved" | "rejected";

export type StorePublishTarget = "google_play" | "app_store_connect" | "internal_distribution";

export interface VerifiedSignerCertificateInfo {
  readonly sha256Fingerprint: string;
  readonly subject: string;
  readonly issuer: string;
  readonly serialNumber: string;
  readonly validFrom: string;
  readonly validTo: string;
  readonly isSelfSigned: boolean;
  readonly chainFingerprintsSha256: readonly string[];
  /** Asymmetric public key algorithm reported by OpenSSL X509Certificate (e.g. "rsa", "ec", "dsa"). */
  readonly publicKeyAlgorithm?: string | null;
}

export interface ReleaseApprovalRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly releaseChannel: string;
  readonly decision: ReleaseApprovalDecision;
  readonly actor: string;
  readonly identityAssuranceLevel: IdentityAssuranceLevel;
  readonly note: string | null;
  readonly idempotencyKey: string;
  readonly decidedAt: string;
}

export interface SigningEventRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly releaseApprovalId: string | null;
  readonly sourceArtifactId: string;
  readonly sourceArtifactSha256: string;
  readonly signedArtifactId: string | null;
  readonly signedArtifactSha256: string | null;
  readonly releaseChannel: string;
  readonly signingTool: SigningToolKind;
  readonly status: "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";
  readonly actor: string;
  readonly summary: string;
  readonly createdAt: string;
}

export interface PublishApprovalRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly releaseApprovalId: string;
  readonly signedArtifactId: string;
  readonly signedArtifactSha256: string;
  readonly storeTarget: StorePublishTarget;
  readonly releaseChannel: string;
  readonly decision: ReleaseApprovalDecision;
  readonly actor: string;
  readonly identityAssuranceLevel: IdentityAssuranceLevel;
  readonly note: string | null;
  readonly idempotencyKey: string;
  readonly decidedAt: string;
}

export interface ReleaseSigningPolicy {
  /** Safe default: false. Signing must be explicitly enabled by operator/CI policy. */
  readonly signingEnabled: boolean;
  /** Always true: signing requires an explicit persisted human ReleaseApprovalRecord. */
  readonly requireExplicitReleaseApproval: true;
  /** Safe default: true. Fails closed if actor identity is unauthenticated local CLI only. */
  readonly requireVerifiedApproverIdentity: boolean;
  /** Always false: signing NEVER authorizes automatic store publication. */
  readonly allowAutoPublish: false;
  readonly allowedChannels: readonly string[];
  readonly apkSigningTool: "apksigner";
  readonly aabSigningTool: "jarsigner";
}

export interface EvaluateReleaseSigningGateInput {
  readonly policy: ReleaseSigningPolicy;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly specApproved: boolean;
  readonly humanReviewCompleted: boolean;
  readonly artifactId: string;
  readonly artifactFormat: "apk" | "aab" | "ipa";
  /** Authoritative persisted build_configuration on product_artifacts (development builds are rejected). */
  readonly artifactBuildConfiguration: string | null;
  /** Optional authoritative build_configuration from the linked build_records row for cross-verification. */
  readonly linkedBuildConfiguration?: string | null;
  /** Optional persisted signing_status of the source artifact ("debug_internal" | "unsigned" allowed as input). */
  readonly sourceSigningStatus?: ArtifactSigningStatus;
  readonly actualArtifactSha256: string;
  readonly releaseChannel: string;
  readonly releaseApproval: ReleaseApprovalRecord | undefined;
  /** Optional configured approver identity trust policy (enforces revocation & human authorization at signing time). */
  readonly approverIdentityTrust?: ApproverIdentityTrustConfig | undefined;
  /** Optional persisted non-secret identity verification audit summary from audit_events for releaseApproval. */
  readonly releaseApprovalIdentityAudit?: VerifiedApprovalAuditMetadata | null | undefined;
}

export interface ReleaseSigningGateDecision {
  readonly allowed: boolean;
  readonly status: "AUTHORIZED" | "BLOCKED";
  readonly errorCode: ReleaseGateErrorCode | null;
  readonly requiredSigningTool: SigningToolKind;
  readonly reason: string;
  readonly publishAuthorized: false;
}

export interface EvaluatePublishingGateInput {
  readonly policy: ReleaseSigningPolicy;
  readonly releaseApproval: ReleaseApprovalRecord | undefined;
  readonly publishApproval: PublishApprovalRecord | undefined;
  /** Authoritative PASS signing event linking releaseApproval -> source artifact -> signedArtifact -> releaseChannel. */
  readonly signingEvent?: SigningEventRecord | undefined;
  readonly signedArtifactId: string;
  readonly actualSignedArtifactSha256: string;
  readonly storeTarget: StorePublishTarget;
  readonly releaseChannel: string;
  /** Optional configured approver identity trust policy (enforces revocation & human authorization at publish check). */
  readonly approverIdentityTrust?: ApproverIdentityTrustConfig | undefined;
  /** Optional persisted non-secret identity verification audit summary for releaseApproval. */
  readonly releaseApprovalIdentityAudit?: VerifiedApprovalAuditMetadata | null | undefined;
  /** Optional persisted non-secret identity verification audit summary for publishApproval. */
  readonly publishApprovalIdentityAudit?: VerifiedApprovalAuditMetadata | null | undefined;
}

export interface PublishingGateDecision {
  readonly allowed: boolean;
  readonly status: "AUTHORIZED" | "BLOCKED";
  readonly errorCode: ReleaseGateErrorCode | null;
  readonly reason: string;
}

// ---------------------------------------------------------------------------
// Verified Approver Identity Contracts (SEC-CLI-01 / REM-T01)
// ---------------------------------------------------------------------------

export interface SignedApprovalBasePayload {
  readonly action: ApprovalAction;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly releaseChannel: string;
  readonly decision: ReleaseApprovalDecision;
  readonly actor: string;
  readonly idempotencyKey: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  /** Optional SHA-256 hex digest of the approval note text to bind review rationale cryptographically. */
  readonly noteSha256?: string | undefined;
}

export interface SignedReleaseApprovalPayload extends SignedApprovalBasePayload {
  readonly action: "release_approval";
  readonly artifactId: string;
  readonly artifactSha256: string;
}

export interface SignedPublishApprovalPayload extends SignedApprovalBasePayload {
  readonly action: "publish_approval";
  readonly releaseApprovalId: string;
  readonly signedArtifactId: string;
  readonly signedArtifactSha256: string;
  readonly storeTarget: StorePublishTarget;
}

export type SignedApprovalPayload = SignedReleaseApprovalPayload | SignedPublishApprovalPayload;

export interface SignedApprovalEnvelope {
  readonly schemaVersion: "1.0";
  readonly action: ApprovalAction;
  readonly keyId: string;
  readonly algorithm: SignedApproverAlgorithm;
  readonly payload: SignedApprovalPayload;
  readonly signatureBase64Url: string;
}

export type VerifyApprovalTargetBinding =
  | {
      readonly action: "release_approval";
      readonly projectId: string;
      readonly featureRecordId: string;
      readonly specRevisionId: string;
      readonly specRevision: string;
      readonly snapshotHash: string;
      readonly artifactId: string;
      readonly artifactSha256: string;
      readonly releaseChannel: string;
      readonly decision: ReleaseApprovalDecision;
      readonly expectedActor?: string | undefined;
      readonly expectedIdempotencyKey?: string | undefined;
      readonly note?: string | null | undefined;
    }
  | {
      readonly action: "publish_approval";
      readonly projectId: string;
      readonly featureRecordId: string;
      readonly specRevisionId: string;
      readonly specRevision: string;
      readonly snapshotHash: string;
      readonly releaseApprovalId: string;
      readonly signedArtifactId: string;
      readonly signedArtifactSha256: string;
      readonly storeTarget: StorePublishTarget;
      readonly releaseChannel: string;
      readonly decision: ReleaseApprovalDecision;
      readonly expectedActor?: string | undefined;
      readonly expectedIdempotencyKey?: string | undefined;
      readonly note?: string | null | undefined;
    };

export interface ApprovalReplayCheckInput {
  readonly action: ApprovalAction;
  readonly verificationMethod: "verified_signed_approver" | "verified_ci_oidc";
  readonly evidenceDigestSha256: string;
  readonly nonceOrJti: string | null;
  readonly idempotencyKey: string | null;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly artifactId: string;
  readonly releaseChannel: string;
  readonly storeTarget?: StorePublishTarget | undefined;
}

export interface ApprovalReplayCheckResult {
  readonly replayed: boolean;
  readonly reason?: string | undefined;
}

export type ApprovalEvidenceReplayGuard = (
  input: ApprovalReplayCheckInput
) => Promise<ApprovalReplayCheckResult> | ApprovalReplayCheckResult;

export interface VerifiedWorkloadAuthentication {
  readonly issuerId: string;
  readonly issuer: string;
  readonly audience: string;
  readonly subject: string;
  readonly jwtId: string | null;
  readonly repository: string | null;
  readonly workflowRef: string | null;
  readonly environment: string | null;
  readonly gitRef: string | null;
  readonly issuedAtUtc: string;
  readonly expiresAtUtc: string;
  readonly keyId: string;
  readonly algorithm: OidcJwtAlgorithm;
  readonly publicKeySha256: string;
}

export interface VerifiedApproverIdentityResult {
  readonly identityAssuranceLevel: "verified_signed_approver" | "verified_ci_oidc";
  readonly verificationMethod: "signed_approval_envelope" | "ci_oidc_jwt";
  readonly action: ApprovalAction;
  readonly actor: string;
  readonly humanAuthorizationVerified: true;
  readonly keyId: string;
  readonly publicKeySha256: string;
  readonly algorithm: SignedApproverAlgorithm | OidcJwtAlgorithm;
  readonly evidenceDigestSha256: string;
  readonly canonicalPayloadSha256: string | null;
  readonly nonceOrJti: string | null;
  readonly idempotencyKey: string | null;
  readonly issuedAtUtc: string;
  readonly expiresAtUtc: string;
  readonly verifiedAtUtc: string;
  readonly workloadAuth: VerifiedWorkloadAuthentication | null;
}

/**
 * Strictly non-secret audit summary persisted inside `audit_events.payload_json`
 * alongside verified release and publishing approvals (never includes raw JWTs,
 * private keys, or credentials).
 */
export interface VerifiedApprovalAuditMetadata {
  readonly identity_assurance_level: "verified_signed_approver" | "verified_ci_oidc";
  readonly verification_method: "signed_approval_envelope" | "ci_oidc_jwt";
  readonly action: ApprovalAction;
  readonly verified_actor: string;
  readonly human_authorization_verified: true;
  readonly key_id: string;
  readonly public_key_sha256: string;
  readonly algorithm: string;
  readonly evidence_digest_sha256: string;
  readonly canonical_payload_sha256: string | null;
  readonly nonce_or_jti: string | null;
  readonly issued_at_utc: string;
  readonly expires_at_utc: string;
  readonly verified_at_utc: string;
  readonly oidc_issuer_id: string | null;
  readonly oidc_issuer: string | null;
  readonly oidc_workload_subject: string | null;
  readonly oidc_repository: string | null;
  readonly oidc_workflow_ref: string | null;
  readonly oidc_environment: string | null;
}

export interface AndroidReleaseSignRequest {
  readonly policy: ReleaseSigningPolicy;
  readonly factoryConfig: FactoryConfig;
  readonly secretStores: SecretStoreRegistry;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly specApproved: boolean;
  readonly humanReviewCompleted: boolean;
  readonly sourceArtifactId: string;
  readonly sourceArtifactPath: string;
  readonly outputSignedPath: string;
  readonly artifactFormat: "apk" | "aab";
  /** Authoritative persisted build_configuration on product_artifacts (development builds are rejected). */
  readonly artifactBuildConfiguration: string | null;
  /** Optional authoritative build_configuration from linked build_records row for cross-verification. */
  readonly linkedBuildConfiguration?: string | null;
  /** Optional persisted signing_status of the source artifact. */
  readonly sourceSigningStatus?: ArtifactSigningStatus;
  readonly releaseChannel: string;
  readonly releaseApproval: ReleaseApprovalRecord | undefined;
  /** Optional persisted non-secret identity verification audit summary for releaseApproval. */
  readonly releaseApprovalIdentityAudit?: VerifiedApprovalAuditMetadata | null | undefined;
  readonly actor: string;
  /**
   * Explicit Android signing key role. Defaults to:
   * - `"google_play_upload_key"` for AAB (distinct from Google Play App Signing key)
   * - `"direct_release_key"` for APK
   */
  readonly expectedSigningKeyRole?: AndroidSigningKeyRole;
  /** Optional explicit expected SHA-256 fingerprint override (otherwise resolved from factoryConfig.signing.android). */
  readonly expectedCertificateSha256?: string;
  /** Optional explicit trusted public X.509 certificate path override. */
  readonly expectedCertificatePath?: string;
  /** Optional explicit allowlist of replaceable debug certificate SHA-256 fingerprints for AAB re-signing. */
  readonly allowedDebugCertSha256s?: readonly string[];
  /** Optional explicit AAB JAR signature algorithm override (cross-checked against public key type when known). */
  readonly aabSignatureAlgorithm?: AndroidAabSignatureAlgorithm;
  readonly apksignerPath?: string;
  readonly zipalignPath?: string;
  readonly jarsignerPath?: string;
  readonly keytoolPath?: string;
  readonly abortSignal?: AbortSignal;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly processRunner?: CommandProcessRunner;
}

export interface AndroidReleaseSignResult {
  readonly status: "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";
  readonly executed: boolean;
  readonly errorCode: ReleaseGateErrorCode | string | null;
  readonly summary: string;
  readonly signingTool: "apksigner" | "jarsigner";
  readonly signingKeyRole: AndroidSigningKeyRole | null;
  readonly sourceArtifactId: string;
  readonly sourceArtifactSha256: string | null;
  readonly signedArtifactPath: string | null;
  readonly signedArtifactSha256: string | null;
  readonly signatureVerified: boolean;
  /** Verified final output leaf signer certificate SHA-256 fingerprint (64 lowercase hex chars). */
  readonly verifiedSignerSha256: string | null;
  /** Verified final output leaf signer certificate subject DN (informational; trust is pinned by SHA-256). */
  readonly verifiedSignerSubject: string | null;
  /** Top-level META-INF signature entries removed prior to controlled AAB re-signing. */
  readonly strippedExistingSignatureFiles: readonly string[];
  /** For APK: true only after zipalign ran and passed `zipalign -c` BEFORE `apksigner sign`. Null for AAB. */
  readonly apkAlignedBeforeSigning: boolean | null;
  readonly releaseApprovalId: string | null;
  readonly releaseChannel: string;
  /** Signing NEVER auto-publishes to Google Play or any store (FCT-P2-03 Section 6.5). */
  readonly published: false;
  readonly publishAuthorizationRequired: true;
  readonly completedAtUtc: string;
}
