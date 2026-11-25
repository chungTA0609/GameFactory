import type {
  ApprovalAction,
  ApproverIdentityTrustConfig,
  EvaluatePublishingGateInput,
  EvaluateReleaseSigningGateInput,
  IdentityAssuranceLevel,
  PublishingGateDecision,
  ReleaseSigningGateDecision,
  ReleaseSigningPolicy,
  SigningToolKind,
  StorePublishTarget,
  VerifiedApprovalAuditMetadata
} from "./types.js";
import type { ReleaseGateErrorCode } from "./errors.js";

const FORBIDDEN_NON_HUMAN_ACTORS = new Set([
  "ai",
  "llm",
  "bot",
  "agent",
  "codex",
  "antigravity",
  "system",
  "auto"
]);

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Persisted non-development build configurations eligible to enter controlled production signing.
 * `"release_unsigned"` is retained as a legacy/CLI-compatible non-development release candidate alias;
 * `"development"` and null/unknown configurations are strictly forbidden for production signing (V3R-001).
 */
export const PRODUCTION_ELIGIBLE_BUILD_CONFIGURATIONS: ReadonlySet<string> = new Set([
  "release",
  "release_candidate",
  "release_unsigned"
]);

export function isProductionEligibleBuildConfiguration(
  buildConfiguration: string | null | undefined
): boolean {
  if (buildConfiguration === null || buildConfiguration === undefined) {
    return false;
  }
  const normalized = buildConfiguration.trim().toLowerCase();
  if (normalized.length === 0 || normalized === "development" || normalized === "debug") {
    return false;
  }
  return PRODUCTION_ELIGIBLE_BUILD_CONFIGURATIONS.has(normalized);
}

export const DEFAULT_RELEASE_SIGNING_POLICY: ReleaseSigningPolicy = {
  signingEnabled: false,
  requireExplicitReleaseApproval: true,
  requireVerifiedApproverIdentity: true,
  allowAutoPublish: false,
  allowedChannels: ["internal-qa", "closed-beta", "production"],
  apkSigningTool: "apksigner",
  aabSigningTool: "jarsigner"
};

function isHumanActorName(actor: string): boolean {
  const trimmed = actor.trim().toLowerCase();
  return trimmed.length > 0 && !FORBIDDEN_NON_HUMAN_ACTORS.has(trimmed);
}

function isVerifiedIdentity(level: IdentityAssuranceLevel): boolean {
  return level === "verified_ci_oidc" || level === "verified_signed_approver";
}

function evaluatePersistedApprovalTrustPosture(params: {
  readonly trust: ApproverIdentityTrustConfig | undefined;
  readonly audit: VerifiedApprovalAuditMetadata | null | undefined;
  readonly approvalId: string;
  readonly actor: string;
  readonly identityAssuranceLevel: IdentityAssuranceLevel;
  readonly action: ApprovalAction;
  readonly releaseChannel: string;
  readonly storeTarget?: StorePublishTarget | undefined;
}): { readonly errorCode: ReleaseGateErrorCode; readonly reason: string } | null {
  const { trust, audit } = params;
  if (trust === undefined) {
    return null;
  }

  const actorLower = params.actor.trim().toLowerCase();
  if (trust.trustedApprovers.length > 0) {
    const matched = trust.trustedApprovers.find(
      (entry) => entry.actor.trim().toLowerCase() === actorLower
    );
    if (matched === undefined && params.identityAssuranceLevel === "verified_ci_oidc") {
      return {
        errorCode: "REL_IDENTITY_NOT_AUTHORIZED",
        reason: `Approval "${params.approvalId}" actor "${params.actor}" is not authorized in signing.approverIdentity.trustedApprovers.`
      };
    }
    if (matched !== undefined) {
      if (!matched.enabled || matched.revoked) {
        return {
          errorCode: "REL_IDENTITY_KEY_UNTRUSTED",
          reason: `Approval "${params.approvalId}" approver "${matched.actor}" is currently disabled or revoked.`
        };
      }
      if (!matched.allowedActions.includes(params.action)) {
        return {
          errorCode: "REL_IDENTITY_NOT_AUTHORIZED",
          reason: `Approver "${matched.actor}" is not authorized for "${params.action}".`
        };
      }
      if (
        matched.allowedChannels.length > 0 &&
        !matched.allowedChannels.includes(params.releaseChannel)
      ) {
        return {
          errorCode: "REL_IDENTITY_NOT_AUTHORIZED",
          reason: `Approver "${matched.actor}" is not authorized for release channel "${params.releaseChannel}".`
        };
      }
      if (
        params.storeTarget !== undefined &&
        matched.allowedStoreTargets.length > 0 &&
        !matched.allowedStoreTargets.includes(params.storeTarget)
      ) {
        return {
          errorCode: "REL_IDENTITY_NOT_AUTHORIZED",
          reason: `Approver "${matched.actor}" is not authorized for store target "${params.storeTarget}".`
        };
      }
    }
  }

  if (audit !== undefined && audit !== null) {
    if (
      audit.identity_assurance_level !== params.identityAssuranceLevel ||
      audit.action !== params.action ||
      audit.verified_actor.trim() !== params.actor.trim() ||
      audit.human_authorization_verified !== true
    ) {
      return {
        errorCode: "REL_UNTRUSTED_APPROVER_IDENTITY",
        reason: `Persisted identity verification audit metadata for approval "${params.approvalId}" disagrees with approval record identity or lacks human authorization confirmation.`
      };
    }
    if (trust.revokedKeyIds.includes(audit.key_id)) {
      return {
        errorCode: "REL_IDENTITY_KEY_UNTRUSTED",
        reason: `Approval "${params.approvalId}" was verified with key "${audit.key_id}", which has since been revoked.`
      };
    }
    if (
      trust.revokedPublicKeySha256s.some(
        (fp) => fp.toLowerCase() === audit.public_key_sha256.toLowerCase()
      )
    ) {
      return {
        errorCode: "REL_IDENTITY_KEY_UNTRUSTED",
        reason: `Approval "${params.approvalId}" was verified with a public key fingerprint that has since been revoked.`
      };
    }
    if (params.identityAssuranceLevel === "verified_signed_approver") {
      const signedKey = trust.signedApprovers.find((k) => k.keyId === audit.key_id);
      if (signedKey !== undefined && (!signedKey.enabled || signedKey.revoked)) {
        return {
          errorCode: "REL_IDENTITY_KEY_UNTRUSTED",
          reason: `Signed approver key "${signedKey.keyId}" for approval "${params.approvalId}" is disabled or revoked.`
        };
      }
    }
    if (params.identityAssuranceLevel === "verified_ci_oidc" && audit.oidc_issuer_id !== null) {
      const oidcIssuer = trust.ciOidcIssuers.find((i) => i.id === audit.oidc_issuer_id);
      if (oidcIssuer !== undefined && !oidcIssuer.enabled) {
        return {
          errorCode: "REL_IDENTITY_KEY_UNTRUSTED",
          reason: `CI OIDC issuer "${oidcIssuer.id}" for approval "${params.approvalId}" is disabled.`
        };
      }
    }
  }

  return null;
}

export function resolveRequiredSigningTool(
  artifactFormat: "apk" | "aab" | "ipa"
): SigningToolKind {
  if (artifactFormat === "apk") {
    return "apksigner";
  }
  if (artifactFormat === "aab") {
    return "jarsigner";
  }
  return "codesign_xcode";
}

/**
 * Deterministic 0-LLM Production Release Signing Gate (FCT-P2-03).
 *
 * Strictly enforces separation between:
 * 1. Specification approval
 * 2. Task/manual Human Review completion
 * 3. Production Release Signing Approval bound to exact artifact + SHA-256 + channel
 * 4. Separate Store Publishing Opt-In (always `publishAuthorized: false` here)
 *
 * Never infers release approval from build PASS, spec approval, completed task, or CI triggers.
 */
export function evaluateReleaseSigningGate(
  input: EvaluateReleaseSigningGateInput
): ReleaseSigningGateDecision {
  const requiredSigningTool = resolveRequiredSigningTool(input.artifactFormat);

  if (!input.policy.signingEnabled) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_SIGNING_DISABLED",
      requiredSigningTool,
      reason:
        "Production release signing is disabled by policy (signingEnabled=false). Enable explicitly only inside an authorized signing environment.",
      publishAuthorized: false
    };
  }

  if (!input.specApproved) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_SPEC_NOT_APPROVED",
      requiredSigningTool,
      reason: `Spec revision "${input.specRevision}" is not human-approved; refusing production signing.`,
      publishAuthorized: false
    };
  }

  if (!input.humanReviewCompleted) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_HUMAN_REVIEW_INCOMPLETE",
      requiredSigningTool,
      reason:
        "Required Human Review is incomplete; internal build success never authorizes production signing.",
      publishAuthorized: false
    };
  }

  // Enforce persisted non-development build eligibility BEFORE release approval or signing secrets (V3R-001).
  // A development build is NEVER eligible for production signing, even if signed with a debug key.
  if (!isProductionEligibleBuildConfiguration(input.artifactBuildConfiguration)) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_DEVELOPMENT_BUILD_FORBIDDEN",
      requiredSigningTool,
      reason: `Artifact "${input.artifactId}" has persisted build_configuration="${String(input.artifactBuildConfiguration ?? "null")}", which is ineligible for production signing (expected a non-development release candidate configuration, never "development").`,
      publishAuthorized: false
    };
  }

  if (input.linkedBuildConfiguration !== undefined) {
    if (!isProductionEligibleBuildConfiguration(input.linkedBuildConfiguration)) {
      return {
        allowed: false,
        status: "BLOCKED",
        errorCode: "REL_DEVELOPMENT_BUILD_FORBIDDEN",
        requiredSigningTool,
        reason: `Linked build_records row for artifact "${input.artifactId}" has persisted build_configuration="${String(input.linkedBuildConfiguration ?? "null")}", which is ineligible for production signing.`,
        publishAuthorized: false
      };
    }
    if (
      input.linkedBuildConfiguration!.trim().toLowerCase() !==
      input.artifactBuildConfiguration!.trim().toLowerCase()
    ) {
      return {
        allowed: false,
        status: "BLOCKED",
        errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
        requiredSigningTool,
        reason: `Persisted build_configuration mismatch between product_artifacts ("${input.artifactBuildConfiguration}") and linked build_records ("${input.linkedBuildConfiguration}") for artifact "${input.artifactId}".`,
        publishAuthorized: false
      };
    }
  }

  if (
    input.sourceSigningStatus !== undefined &&
    input.sourceSigningStatus !== "debug_internal" &&
    input.sourceSigningStatus !== "unsigned"
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
      requiredSigningTool,
      reason: `Source artifact "${input.artifactId}" has signing_status="${input.sourceSigningStatus}"; only "debug_internal" or "unsigned" non-development source artifacts may enter production signing.`,
      publishAuthorized: false
    };
  }

  if (!SHA256_PATTERN.test(input.actualArtifactSha256)) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_HASH_MISMATCH",
      requiredSigningTool,
      reason: "Actual artifact SHA-256 is missing or malformed; refusing production signing.",
      publishAuthorized: false
    };
  }

  if (
    input.policy.allowedChannels.length > 0 &&
    !input.policy.allowedChannels.includes(input.releaseChannel)
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_CHANNEL_MISMATCH",
      requiredSigningTool,
      reason: `Release channel "${input.releaseChannel}" is not permitted by signing policy (${input.policy.allowedChannels.join(", ")}).`,
      publishAuthorized: false
    };
  }

  const approval = input.releaseApproval;
  if (approval === undefined) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_MISSING",
      requiredSigningTool,
      reason:
        "No explicit human ReleaseApprovalRecord found for this artifact; production signing is blocked fail-closed.",
      publishAuthorized: false
    };
  }

  if (approval.decision !== "approved") {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_REJECTED",
      requiredSigningTool,
      reason: `Release approval "${approval.id}" recorded decision="${approval.decision}", not "approved".`,
      publishAuthorized: false
    };
  }

  if (!isHumanActorName(approval.actor)) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_NON_HUMAN_APPROVER",
      requiredSigningTool,
      reason: `Release approver "${approval.actor}" is not a valid human identity.`,
      publishAuthorized: false
    };
  }

  if (
    input.policy.requireVerifiedApproverIdentity &&
    !isVerifiedIdentity(approval.identityAssuranceLevel)
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_UNTRUSTED_APPROVER_IDENTITY",
      requiredSigningTool,
      reason: `Release approval "${approval.id}" used "${approval.identityAssuranceLevel}", which is insufficient when requireVerifiedApproverIdentity=true.`,
      publishAuthorized: false
    };
  }

  const releaseTrustFailure = evaluatePersistedApprovalTrustPosture({
    trust: input.approverIdentityTrust,
    audit: input.releaseApprovalIdentityAudit,
    approvalId: approval.id,
    actor: approval.actor,
    identityAssuranceLevel: approval.identityAssuranceLevel,
    action: "release_approval",
    releaseChannel: input.releaseChannel
  });
  if (releaseTrustFailure !== null) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: releaseTrustFailure.errorCode,
      requiredSigningTool,
      reason: releaseTrustFailure.reason,
      publishAuthorized: false
    };
  }

  if (
    approval.projectId !== input.projectId ||
    approval.featureRecordId !== input.featureRecordId ||
    approval.specRevisionId !== input.specRevisionId ||
    approval.specRevision !== input.specRevision ||
    approval.snapshotHash !== input.snapshotHash ||
    approval.artifactId !== input.artifactId
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
      requiredSigningTool,
      reason: `Release approval "${approval.id}" is bound to a different project/feature/revision/artifact; approvals cannot be reused across artifacts.`,
      publishAuthorized: false
    };
  }

  if (approval.artifactSha256.toLowerCase() !== input.actualArtifactSha256.toLowerCase()) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_HASH_MISMATCH",
      requiredSigningTool,
      reason: `Artifact SHA-256 mismatch: release approval "${approval.id}" authorized ${approval.artifactSha256}, but artifact on disk hashes to ${input.actualArtifactSha256}.`,
      publishAuthorized: false
    };
  }

  if (approval.releaseChannel !== input.releaseChannel) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_CHANNEL_MISMATCH",
      requiredSigningTool,
      reason: `Release approval "${approval.id}" authorized channel "${approval.releaseChannel}", not "${input.releaseChannel}".`,
      publishAuthorized: false
    };
  }

  return {
    allowed: true,
    status: "AUTHORIZED",
    errorCode: null,
    requiredSigningTool,
    reason: `Verified human release approval "${approval.id}" by "${approval.actor}" (${approval.identityAssuranceLevel}) for ${input.artifactFormat.toUpperCase()} sha256=${input.actualArtifactSha256.slice(0, 12)}... on channel "${input.releaseChannel}".`,
    publishAuthorized: false
  };
}

/**
 * Separate Explicit Publishing Gate (FCT-P2-03 Section 6.5).
 * Signing permission NEVER implies publishing permission.
 */
export function evaluatePublishingGate(
  input: EvaluatePublishingGateInput
): PublishingGateDecision {
  if (input.releaseApproval === undefined || input.releaseApproval.decision !== "approved") {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_MISSING",
      reason: "Publishing requires an underlying approved ReleaseApprovalRecord."
    };
  }

  const pub = input.publishApproval;
  if (pub === undefined) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_PUBLISH_APPROVAL_MISSING",
      reason:
        "No separate explicit human PublishApprovalRecord found; signing permission does NOT authorize app-store publishing."
    };
  }

  if (pub.decision !== "approved") {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_REJECTED",
      reason: `Publish approval "${pub.id}" recorded decision="${pub.decision}", not "approved".`
    };
  }

  if (!isHumanActorName(pub.actor)) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_NON_HUMAN_APPROVER",
      reason: `Publish approver "${pub.actor}" is not a valid human identity.`
    };
  }

  if (
    input.policy.requireVerifiedApproverIdentity &&
    !isVerifiedIdentity(input.releaseApproval.identityAssuranceLevel)
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_UNTRUSTED_APPROVER_IDENTITY",
      reason: `Underlying release approval "${input.releaseApproval.id}" used "${input.releaseApproval.identityAssuranceLevel}", which is insufficient for verified store publishing.`
    };
  }

  if (
    input.policy.requireVerifiedApproverIdentity &&
    !isVerifiedIdentity(pub.identityAssuranceLevel)
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_UNTRUSTED_APPROVER_IDENTITY",
      reason: `Publish approval "${pub.id}" used "${pub.identityAssuranceLevel}", which is insufficient for verified store publishing.`
    };
  }

  const releaseTrustFailure = evaluatePersistedApprovalTrustPosture({
    trust: input.approverIdentityTrust,
    audit: input.releaseApprovalIdentityAudit,
    approvalId: input.releaseApproval.id,
    actor: input.releaseApproval.actor,
    identityAssuranceLevel: input.releaseApproval.identityAssuranceLevel,
    action: "release_approval",
    releaseChannel: input.releaseChannel
  });
  if (releaseTrustFailure !== null) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: releaseTrustFailure.errorCode,
      reason: releaseTrustFailure.reason
    };
  }

  const publishTrustFailure = evaluatePersistedApprovalTrustPosture({
    trust: input.approverIdentityTrust,
    audit: input.publishApprovalIdentityAudit,
    approvalId: pub.id,
    actor: pub.actor,
    identityAssuranceLevel: pub.identityAssuranceLevel,
    action: "publish_approval",
    releaseChannel: input.releaseChannel,
    storeTarget: input.storeTarget
  });
  if (publishTrustFailure !== null) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: publishTrustFailure.errorCode,
      reason: publishTrustFailure.reason
    };
  }

  if (
    pub.releaseApprovalId !== input.releaseApproval.id ||
    pub.signedArtifactId !== input.signedArtifactId ||
    pub.signedArtifactSha256.toLowerCase() !== input.actualSignedArtifactSha256.toLowerCase() ||
    pub.storeTarget !== input.storeTarget ||
    pub.releaseChannel !== input.releaseChannel ||
    pub.projectId !== input.releaseApproval.projectId ||
    pub.featureRecordId !== input.releaseApproval.featureRecordId ||
    pub.specRevisionId !== input.releaseApproval.specRevisionId ||
    input.releaseApproval.releaseChannel !== input.releaseChannel
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
      reason: `Publish approval "${pub.id}" does not match release approval, signed artifact, SHA-256, store target, or release channel.`
    };
  }

  // Enforce verifiable PASS signing-event chain linking release approval -> source artifact -> signed artifact -> channel (FRR-004).
  const signingEvent = input.signingEvent;
  if (signingEvent === undefined || signingEvent.status !== "PASS") {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
      reason:
        "Publishing requires an authoritative PASS SigningEventRecord proving signedArtifactId was produced from the approved release artifact for the requested release channel."
    };
  }

  if (
    signingEvent.projectId !== input.releaseApproval.projectId ||
    signingEvent.featureRecordId !== input.releaseApproval.featureRecordId ||
    signingEvent.specRevisionId !== input.releaseApproval.specRevisionId ||
    signingEvent.releaseApprovalId !== input.releaseApproval.id ||
    signingEvent.sourceArtifactId !== input.releaseApproval.artifactId ||
    signingEvent.signedArtifactId !== input.signedArtifactId ||
    signingEvent.signedArtifactSha256?.toLowerCase() !==
      input.actualSignedArtifactSha256.toLowerCase() ||
    signingEvent.releaseChannel !== input.releaseChannel
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
      reason: `Signing event "${signingEvent.id}" does not bind release approval "${input.releaseApproval.id}" to signed artifact "${input.signedArtifactId}" on channel "${input.releaseChannel}".`
    };
  }

  return {
    allowed: true,
    status: "AUTHORIZED",
    errorCode: null,
    reason: `Verified separate human publish approval "${pub.id}" by "${pub.actor}" for ${input.storeTarget}/${input.releaseChannel}.`
  };
}
