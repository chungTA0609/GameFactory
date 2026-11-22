import type { FactoryConfig, SecretStoreRegistry } from "../config/index.js";
import type { CommandProcessRunner } from "../static-checks/index.js";
import type { ReleaseGateErrorCode } from "./errors.js";

export type IdentityAssuranceLevel =
  | "verified_ci_oidc"
  | "verified_signed_approver"
  | "trusted_local_cli_unauthenticated";

export type SigningToolKind = "apksigner" | "jarsigner" | "codesign_xcode";

export type ReleaseApprovalDecision = "approved" | "rejected";

export type StorePublishTarget = "google_play" | "app_store_connect" | "internal_distribution";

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
  readonly actualArtifactSha256: string;
  readonly releaseChannel: string;
  readonly releaseApproval: ReleaseApprovalRecord | undefined;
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
}

export interface PublishingGateDecision {
  readonly allowed: boolean;
  readonly status: "AUTHORIZED" | "BLOCKED";
  readonly errorCode: ReleaseGateErrorCode | null;
  readonly reason: string;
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
  readonly releaseChannel: string;
  readonly releaseApproval: ReleaseApprovalRecord | undefined;
  readonly actor: string;
  readonly apksignerPath?: string;
  readonly zipalignPath?: string;
  readonly jarsignerPath?: string;
  readonly processRunner?: CommandProcessRunner;
}

export interface AndroidReleaseSignResult {
  readonly status: "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";
  readonly executed: boolean;
  readonly errorCode: ReleaseGateErrorCode | string | null;
  readonly summary: string;
  readonly signingTool: "apksigner" | "jarsigner";
  readonly sourceArtifactId: string;
  readonly sourceArtifactSha256: string | null;
  readonly signedArtifactPath: string | null;
  readonly signedArtifactSha256: string | null;
  readonly signatureVerified: boolean;
  readonly releaseApprovalId: string | null;
  readonly releaseChannel: string;
  /** Signing NEVER auto-publishes to Google Play or any store (FCT-P2-03 Section 6.5). */
  readonly published: false;
  readonly publishAuthorizationRequired: true;
  readonly completedAtUtc: string;
}
