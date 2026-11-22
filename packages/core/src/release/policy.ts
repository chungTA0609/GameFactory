import type {
  EvaluatePublishingGateInput,
  EvaluateReleaseSigningGateInput,
  IdentityAssuranceLevel,
  PublishingGateDecision,
  ReleaseSigningGateDecision,
  ReleaseSigningPolicy,
  SigningToolKind
} from "./types.js";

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
    !isVerifiedIdentity(pub.identityAssuranceLevel)
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      errorCode: "REL_UNTRUSTED_APPROVER_IDENTITY",
      reason: `Publish approval "${pub.id}" used "${pub.identityAssuranceLevel}", which is insufficient for verified store publishing.`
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
