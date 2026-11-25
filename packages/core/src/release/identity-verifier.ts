import {
  constants as cryptoConstants,
  createHash,
  createPublicKey,
  verify,
  type JsonWebKey,
  type KeyObject
} from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertRegularNonSymlinkFile } from "../artifacts/fs-guard.js";
import {
  APPROVAL_ACTIONS,
  DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY,
  OIDC_JWT_ALGORITHMS,
  SIGNED_APPROVER_ALGORITHMS,
  type ApprovalAction,
  type ApproverIdentityTrustConfig,
  type CiOidcIssuerPolicyConfig,
  type OidcJwtAlgorithm,
  type SignedApproverAlgorithm,
  type SignedApproverKeyConfig,
  type TrustedHumanApproverConfig
} from "../config/types.js";
import { assertHumanReviewActor } from "../workflow/state-machine.js";
import { ReleaseGateError } from "./errors.js";
import type {
  ApprovalEvidenceReplayGuard,
  ReleaseApprovalDecision,
  SignedApprovalEnvelope,
  SignedApprovalPayload,
  StorePublishTarget,
  VerifiedApprovalAuditMetadata,
  VerifiedApproverIdentityResult,
  VerifiedWorkloadAuthentication,
  VerifyApprovalTargetBinding
} from "./types.js";

/** Domain separator preventing cross-protocol signature reuse across signed approval envelopes. */
export const SIGNED_APPROVAL_DOMAIN_SEPARATOR = "mobile-game-agent-factory:approval:v1\n" as const;

const MAX_SIGNED_APPROVAL_FILE_BYTES = 128 * 1024;
const MAX_PUBLIC_KEY_FILE_BYTES = 64 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const DEFAULT_JWKS_FETCH_TIMEOUT_MS = 10_000;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const NONCE_RE = /^[A-Za-z0-9._:/-]{16,128}$/;
const PRIVATE_KEY_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const FORBIDDEN_JWS_HEADER_KEYS = new Set(["jwk", "jku", "x5u", "x5c"]);
const PRIVATE_JWK_FIELDS = new Set(["d", "p", "q", "dp", "dq", "qi", "oth", "k"]);

const ALLOWED_ENVELOPE_KEYS = new Set([
  "schemaVersion",
  "action",
  "keyId",
  "algorithm",
  "payload",
  "signatureBase64Url"
]);

const ALLOWED_RELEASE_PAYLOAD_KEYS = new Set([
  "action",
  "projectId",
  "featureRecordId",
  "specRevisionId",
  "specRevision",
  "snapshotHash",
  "artifactId",
  "artifactSha256",
  "releaseChannel",
  "decision",
  "actor",
  "idempotencyKey",
  "nonce",
  "issuedAt",
  "expiresAt",
  "noteSha256"
]);

const ALLOWED_PUBLISH_PAYLOAD_KEYS = new Set([
  "action",
  "projectId",
  "featureRecordId",
  "specRevisionId",
  "specRevision",
  "snapshotHash",
  "releaseApprovalId",
  "signedArtifactId",
  "signedArtifactSha256",
  "storeTarget",
  "releaseChannel",
  "decision",
  "actor",
  "idempotencyKey",
  "nonce",
  "issuedAt",
  "expiresAt",
  "noteSha256"
]);

export interface JwkPublicKeyEntry {
  readonly kty?: unknown;
  readonly kid?: unknown;
  readonly use?: unknown;
  readonly alg?: unknown;
  readonly crv?: unknown;
  readonly [key: string]: unknown;
}

export interface JwksDocument {
  readonly keys: readonly JwkPublicKeyEntry[];
}

export type OidcJwksFetcher = (
  jwksUri: string,
  options: { readonly timeoutMs: number; readonly maxBytes: number }
) => Promise<JwksDocument>;

export interface VerifySignedApprovalOptions {
  readonly trustConfig: ApproverIdentityTrustConfig;
  readonly target: VerifyApprovalTargetBinding;
  readonly now?: Date | undefined;
  readonly replayGuard?: ApprovalEvidenceReplayGuard | undefined;
}

export interface VerifyCiOidcOptions {
  readonly trustConfig: ApproverIdentityTrustConfig;
  readonly target: VerifyApprovalTargetBinding;
  readonly now?: Date | undefined;
  readonly replayGuard?: ApprovalEvidenceReplayGuard | undefined;
  readonly jwksFetcher?: OidcJwksFetcher | undefined;
  readonly jwksFetchTimeoutMs?: number | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Utf8(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function sha256Buffer(input: Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/**
 * Produces the canonical domain-separated UTF-8 signing input for a signed approval payload.
 * Used identically for signing and verification so any payload mutation invalidates the signature.
 */
export function buildCanonicalSignedApprovalSigningInput(payload: SignedApprovalPayload): Buffer {
  return Buffer.from(`${SIGNED_APPROVAL_DOMAIN_SEPARATOR}${canonicalJson(payload)}`, "utf8");
}

export function computeCanonicalApprovalPayloadSha256(payload: SignedApprovalPayload): string {
  return sha256Buffer(buildCanonicalSignedApprovalSigningInput(payload));
}

function decodeStrictBase64Url(segment: string, label: string): Buffer {
  if (segment.length === 0 || !BASE64URL_RE.test(segment)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `${label} must be valid unpadded base64url.`
    );
  }
  return Buffer.from(segment, "base64url");
}

function computePublicKeySpkiSha256(keyObject: KeyObject): string {
  if (keyObject.type !== "public") {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      "Expected a public cryptographic key; private or symmetric keys are forbidden."
    );
  }
  const der = keyObject.export({ type: "spki", format: "der" });
  return sha256Buffer(Buffer.isBuffer(der) ? der : Buffer.from(der));
}

function assertKeyCompatibleWithSignedApproverAlgorithm(
  keyObject: KeyObject,
  algorithm: SignedApproverAlgorithm,
  keyId: string
): void {
  const keyType = keyObject.asymmetricKeyType;
  const details = keyObject.asymmetricKeyDetails;

  switch (algorithm) {
    case "ed25519":
      if (keyType !== "ed25519") {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `Trusted key "${keyId}" has asymmetric type "${String(keyType ?? "unknown")}", expected "ed25519".`
        );
      }
      return;
    case "ecdsa-p256":
      if (keyType !== "ec" || details?.namedCurve !== "prime256v1") {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `Trusted key "${keyId}" must be an EC P-256 (prime256v1) public key for algorithm "ecdsa-p256".`
        );
      }
      return;
    case "ecdsa-p384":
      if (keyType !== "ec" || details?.namedCurve !== "secp384r1") {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `Trusted key "${keyId}" must be an EC P-384 (secp384r1) public key for algorithm "ecdsa-p384".`
        );
      }
      return;
    case "rsa-pss-sha256":
      if (
        (keyType !== "rsa" && keyType !== "rsa-pss") ||
        (details?.modulusLength ?? 0) < 2048
      ) {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `Trusted key "${keyId}" must be an RSA/RSA-PSS public key of at least 2048 bits for algorithm "rsa-pss-sha256".`
        );
      }
      return;
  }
}

function assertKeyCompatibleWithOidcAlgorithm(
  keyObject: KeyObject,
  algorithm: OidcJwtAlgorithm,
  keyId: string
): void {
  const keyType = keyObject.asymmetricKeyType;
  const details = keyObject.asymmetricKeyDetails;

  switch (algorithm) {
    case "RS256":
    case "RS384":
    case "RS512":
    case "PS256":
    case "PS384":
    case "PS512":
      if (
        (keyType !== "rsa" && keyType !== "rsa-pss") ||
        (details?.modulusLength ?? 0) < 2048
      ) {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `OIDC key "${keyId}" must be an RSA public key of at least 2048 bits for "${algorithm}".`
        );
      }
      return;
    case "ES256":
      if (keyType !== "ec" || details?.namedCurve !== "prime256v1") {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `OIDC key "${keyId}" must be an EC P-256 (prime256v1) key for "ES256".`
        );
      }
      return;
    case "ES384":
      if (keyType !== "ec" || details?.namedCurve !== "secp384r1") {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `OIDC key "${keyId}" must be an EC P-384 (secp384r1) key for "ES384".`
        );
      }
      return;
    case "ES512":
      if (keyType !== "ec" || details?.namedCurve !== "secp521r1") {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `OIDC key "${keyId}" must be an EC P-521 (secp521r1) key for "ES512".`
        );
      }
      return;
    case "EdDSA":
      if (keyType !== "ed25519") {
        throw new ReleaseGateError(
          "REL_IDENTITY_KEY_UNTRUSTED",
          `OIDC key "${keyId}" must be an Ed25519 public key for "EdDSA".`
        );
      }
      return;
  }
}

function loadPemPublicKeyObject(
  source: { readonly publicKeyPath: string | undefined; readonly publicKeyPem: string | undefined },
  label: string
): KeyObject {
  let pemText: string;
  if (source.publicKeyPath !== undefined) {
    const absPath = resolve(source.publicKeyPath);
    const stat = assertRegularNonSymlinkFile(absPath, label);
    if (stat.size <= 0 || stat.size > MAX_PUBLIC_KEY_FILE_BYTES) {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `${label} file size (${stat.size} bytes) is outside allowed bounds (1..${MAX_PUBLIC_KEY_FILE_BYTES}).`
      );
    }
    pemText = readFileSync(absPath, "utf8");
  } else if (source.publicKeyPem !== undefined) {
    pemText = source.publicKeyPem;
  } else {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `${label} is missing public key material.`
    );
  }

  if (PRIVATE_KEY_PEM_RE.test(pemText)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `${label} contains private key material; only public keys may be configured.`
    );
  }

  try {
    const keyObj = createPublicKey({ key: pemText, format: "pem" });
    if (keyObj.type !== "public") {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `${label} did not parse as a public key.`
      );
    }
    return keyObj;
  } catch (error) {
    if (error instanceof ReleaseGateError) {
      throw error;
    }
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `${label} failed public key parsing: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function assertKeyNotRevoked(
  trustConfig: ApproverIdentityTrustConfig,
  keyId: string,
  publicKeySha256: string
): void {
  if (trustConfig.revokedKeyIds.includes(keyId)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `Approver signing key "${keyId}" is explicitly revoked.`
    );
  }
  const normalizedFp = publicKeySha256.toLowerCase();
  if (trustConfig.revokedPublicKeySha256s.some((fp) => fp.toLowerCase() === normalizedFp)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `Approver signing key "${keyId}" (sha256=${normalizedFp.slice(0, 12)}...) is explicitly revoked by fingerprint.`
    );
  }
}

function assertChannelAndStoreAuthorized(
  scopeLabel: string,
  allowedActions: readonly ApprovalAction[],
  allowedChannels: readonly string[],
  allowedStoreTargets: readonly string[],
  target: VerifyApprovalTargetBinding
): void {
  if (!allowedActions.includes(target.action)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `${scopeLabel} is not authorized for action "${target.action}" (allowed: ${allowedActions.join(", ") || "none"}).`
    );
  }
  if (allowedChannels.length > 0 && !allowedChannels.includes(target.releaseChannel)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `${scopeLabel} is not authorized for release channel "${target.releaseChannel}".`
    );
  }
  if (
    target.action === "publish_approval" &&
    allowedStoreTargets.length > 0 &&
    !allowedStoreTargets.includes(target.storeTarget)
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `${scopeLabel} is not authorized for store target "${target.storeTarget}".`
    );
  }
}

function findTrustedHumanApprover(
  trustConfig: ApproverIdentityTrustConfig,
  actor: string
): TrustedHumanApproverConfig | undefined {
  const lower = actor.trim().toLowerCase();
  return trustConfig.trustedApprovers.find((entry) => entry.actor.trim().toLowerCase() === lower);
}

function assertTrustedHumanApproverPolicy(
  trustConfig: ApproverIdentityTrustConfig,
  actor: string,
  target: VerifyApprovalTargetBinding,
  requireExplicitEntry: boolean
): void {
  const matched = findTrustedHumanApprover(trustConfig, actor);
  if (matched === undefined) {
    if (requireExplicitEntry) {
      throw new ReleaseGateError(
        "REL_IDENTITY_NOT_AUTHORIZED",
        `Human approver "${actor}" is not listed in signing.approverIdentity.trustedApprovers; authenticated CI workload identity alone does not grant human approval authority.`
      );
    }
    return;
  }
  if (!matched.enabled || matched.revoked) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `Trusted human approver "${matched.actor}" is disabled or revoked.`
    );
  }
  assertChannelAndStoreAuthorized(
    `Trusted human approver "${matched.actor}"`,
    matched.allowedActions,
    matched.allowedChannels,
    matched.allowedStoreTargets,
    target
  );
}

function readRequiredStringField(
  obj: Record<string, unknown>,
  key: string,
  label: string
): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `${label}.${key} must be a non-empty string.`
    );
  }
  return value.trim();
}

function parseIsoUtcTimestampMs(raw: string, label: string): number {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `${label} must be a valid ISO-8601 timestamp.`
    );
  }
  return ms;
}

function parseAndValidateSignedApprovalEnvelope(rawInput: unknown): SignedApprovalEnvelope {
  if (!isPlainObject(rawInput)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "Signed approval evidence must be a JSON object."
    );
  }
  for (const key of Object.keys(rawInput)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        `Unexpected field "${key}" on signed approval envelope; caller-supplied verification metadata is forbidden.`
      );
    }
  }
  if (rawInput["schemaVersion"] !== "1.0") {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `Unsupported signed approval schemaVersion "${String(rawInput["schemaVersion"] ?? "")}"; expected "1.0".`
    );
  }
  const actionRaw = readRequiredStringField(rawInput, "action", "envelope");
  if (!(APPROVAL_ACTIONS as readonly string[]).includes(actionRaw)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `Unsupported signed approval action "${actionRaw}".`
    );
  }
  const action = actionRaw as ApprovalAction;
  const keyId = readRequiredStringField(rawInput, "keyId", "envelope");
  const algRaw = readRequiredStringField(rawInput, "algorithm", "envelope");
  if (!(SIGNED_APPROVER_ALGORITHMS as readonly string[]).includes(algRaw)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `Unsupported or unapproved signed approval algorithm "${algRaw}".`
    );
  }
  const algorithm = algRaw as SignedApproverAlgorithm;
  const signatureBase64Url = readRequiredStringField(rawInput, "signatureBase64Url", "envelope");
  if (!BASE64URL_RE.test(signatureBase64Url)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "envelope.signatureBase64Url must be valid unpadded base64url."
    );
  }

  const rawPayload = rawInput["payload"];
  if (!isPlainObject(rawPayload)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "envelope.payload must be a JSON object."
    );
  }
  const allowedPayloadKeys =
    action === "release_approval" ? ALLOWED_RELEASE_PAYLOAD_KEYS : ALLOWED_PUBLISH_PAYLOAD_KEYS;
  for (const key of Object.keys(rawPayload)) {
    if (!allowedPayloadKeys.has(key)) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        `Unexpected field "payload.${key}" on ${action} signed approval payload.`
      );
    }
  }

  const payloadAction = readRequiredStringField(rawPayload, "action", "payload");
  if (payloadAction !== action) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `Signed approval envelope action "${action}" disagrees with payload.action "${payloadAction}".`
    );
  }

  const decisionRaw = readRequiredStringField(rawPayload, "decision", "payload");
  if (decisionRaw !== "approved" && decisionRaw !== "rejected") {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `payload.decision must be "approved" or "rejected" (received "${decisionRaw}").`
    );
  }
  const decision: ReleaseApprovalDecision = decisionRaw;

  const baseFields = {
    projectId: readRequiredStringField(rawPayload, "projectId", "payload"),
    featureRecordId: readRequiredStringField(rawPayload, "featureRecordId", "payload"),
    specRevisionId: readRequiredStringField(rawPayload, "specRevisionId", "payload"),
    specRevision: readRequiredStringField(rawPayload, "specRevision", "payload"),
    snapshotHash: readRequiredStringField(rawPayload, "snapshotHash", "payload").toLowerCase(),
    releaseChannel: readRequiredStringField(rawPayload, "releaseChannel", "payload"),
    decision,
    actor: readRequiredStringField(rawPayload, "actor", "payload"),
    idempotencyKey: readRequiredStringField(rawPayload, "idempotencyKey", "payload"),
    nonce: readRequiredStringField(rawPayload, "nonce", "payload"),
    issuedAt: readRequiredStringField(rawPayload, "issuedAt", "payload"),
    expiresAt: readRequiredStringField(rawPayload, "expiresAt", "payload"),
    ...(rawPayload["noteSha256"] !== undefined
      ? { noteSha256: readRequiredStringField(rawPayload, "noteSha256", "payload").toLowerCase() }
      : {})
  };

  if (!SHA256_HEX_RE.test(baseFields.snapshotHash)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "payload.snapshotHash must be a 64-character lowercase hex SHA-256 digest."
    );
  }
  if (baseFields.noteSha256 !== undefined && !SHA256_HEX_RE.test(baseFields.noteSha256)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "payload.noteSha256 must be a 64-character lowercase hex SHA-256 digest."
    );
  }

  let payload: SignedApprovalPayload;
  if (action === "release_approval") {
    const artifactId = readRequiredStringField(rawPayload, "artifactId", "payload");
    const artifactSha256 = readRequiredStringField(
      rawPayload,
      "artifactSha256",
      "payload"
    ).toLowerCase();
    if (!SHA256_HEX_RE.test(artifactSha256)) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        "payload.artifactSha256 must be a 64-character lowercase hex SHA-256 digest."
      );
    }
    payload = {
      action: "release_approval",
      ...baseFields,
      artifactId,
      artifactSha256
    };
  } else {
    const releaseApprovalId = readRequiredStringField(rawPayload, "releaseApprovalId", "payload");
    const signedArtifactId = readRequiredStringField(rawPayload, "signedArtifactId", "payload");
    const signedArtifactSha256 = readRequiredStringField(
      rawPayload,
      "signedArtifactSha256",
      "payload"
    ).toLowerCase();
    if (!SHA256_HEX_RE.test(signedArtifactSha256)) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        "payload.signedArtifactSha256 must be a 64-character lowercase hex SHA-256 digest."
      );
    }
    const storeTargetRaw = readRequiredStringField(rawPayload, "storeTarget", "payload");
    if (
      storeTargetRaw !== "google_play" &&
      storeTargetRaw !== "app_store_connect" &&
      storeTargetRaw !== "internal_distribution"
    ) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        `payload.storeTarget "${storeTargetRaw}" is invalid.`
      );
    }
    const storeTarget: StorePublishTarget = storeTargetRaw;
    payload = {
      action: "publish_approval",
      ...baseFields,
      releaseApprovalId,
      signedArtifactId,
      signedArtifactSha256,
      storeTarget
    };
  }

  return {
    schemaVersion: "1.0",
    action,
    keyId,
    algorithm,
    payload,
    signatureBase64Url
  };
}

function verifyDetachedApproverSignature(
  algorithm: SignedApproverAlgorithm,
  signingInput: Buffer,
  keyObject: KeyObject,
  signatureBytes: Buffer
): boolean {
  try {
    switch (algorithm) {
      case "ed25519":
        return verify(null, signingInput, keyObject, signatureBytes);
      case "ecdsa-p256":
        return verify("sha256", signingInput, { key: keyObject, dsaEncoding: "der" }, signatureBytes);
      case "ecdsa-p384":
        return verify("sha384", signingInput, { key: keyObject, dsaEncoding: "der" }, signatureBytes);
      case "rsa-pss-sha256":
        return verify(
          "sha256",
          signingInput,
          {
            key: keyObject,
            padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
            saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST
          },
          signatureBytes
        );
    }
  } catch {
    return false;
  }
}

/**
 * Verifies a cryptographic detached signed human approval envelope (`verified_signed_approver`)
 * using Node.js `node:crypto` against explicitly trusted public keys and target bindings.
 *
 * Fails closed on unknown/revoked keys, invalid signatures, modified payloads, cross-action or
 * cross-artifact reuse, expired windows, non-human actors, or detected replays.
 */
export async function verifySignedApproverEvidence(
  rawEnvelopeOrJson: string | unknown,
  options: VerifySignedApprovalOptions
): Promise<VerifiedApproverIdentityResult> {
  let parsedJson: unknown;
  if (typeof rawEnvelopeOrJson === "string") {
    try {
      parsedJson = JSON.parse(rawEnvelopeOrJson);
    } catch (error) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        `Signed approval JSON could not be parsed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  } else {
    parsedJson = rawEnvelopeOrJson;
  }

  const envelope = parseAndValidateSignedApprovalEnvelope(parsedJson);
  const { trustConfig, target } = options;
  const policy = trustConfig.policy ?? DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY;
  const nowMs = (options.now ?? new Date()).getTime();

  // 1. Cross-action rejection before key work
  if (envelope.action !== target.action || envelope.payload.action !== target.action) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `Signed approval is bound to action "${envelope.action}", refusing reuse for "${target.action}".`
    );
  }

  // 2. Trusted key lookup, enabled/revoked status, algorithm match, and SPKI revocation check
  const keyConfig: SignedApproverKeyConfig | undefined = trustConfig.signedApprovers.find(
    (entry) => entry.keyId === envelope.keyId
  );
  if (keyConfig === undefined) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `Signed approval keyId "${envelope.keyId}" is not in signing.approverIdentity.signedApprovers.`
    );
  }
  if (!keyConfig.enabled || keyConfig.revoked) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `Signed approval keyId "${envelope.keyId}" is disabled or revoked.`
    );
  }
  if (keyConfig.algorithm !== envelope.algorithm) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `Signed approval algorithm "${envelope.algorithm}" does not match configured algorithm "${keyConfig.algorithm}" for keyId "${keyConfig.keyId}".`
    );
  }

  const publicKey = loadPemPublicKeyObject(
    { publicKeyPath: keyConfig.publicKeyPath, publicKeyPem: keyConfig.publicKeyPem },
    `Signed approver public key "${keyConfig.keyId}"`
  );
  assertKeyCompatibleWithSignedApproverAlgorithm(publicKey, keyConfig.algorithm, keyConfig.keyId);
  const publicKeySha256 = computePublicKeySpkiSha256(publicKey);
  assertKeyNotRevoked(trustConfig, keyConfig.keyId, publicKeySha256);

  // 3. Human actor validation & key-to-actor binding (never trust caller impersonation)
  let verifiedActor: string;
  try {
    verifiedActor = assertHumanReviewActor(envelope.payload.actor);
  } catch {
    throw new ReleaseGateError(
      "REL_NON_HUMAN_APPROVER",
      `Signed approval payload actor "${envelope.payload.actor}" is not a permitted human identity.`
    );
  }
  if (verifiedActor !== keyConfig.actor.trim()) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `Signed approval actor "${verifiedActor}" does not match keyId "${keyConfig.keyId}" owner "${keyConfig.actor}".`
    );
  }
  if (target.expectedActor !== undefined && target.expectedActor.trim() !== verifiedActor) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `Caller-supplied --actor "${target.expectedActor}" disagrees with cryptographically verified approver "${verifiedActor}".`
    );
  }

  // 4. Action / channel / store authorization checks on key and optional trustedApprovers registry
  assertChannelAndStoreAuthorized(
    `Signed approver key "${keyConfig.keyId}" (${verifiedActor})`,
    keyConfig.allowedActions,
    keyConfig.allowedChannels,
    keyConfig.allowedStoreTargets,
    target
  );
  assertTrustedHumanApproverPolicy(trustConfig, verifiedActor, target, false);

  // 5. Temporal validity & nonce checks
  const issuedAtMs = parseIsoUtcTimestampMs(envelope.payload.issuedAt, "payload.issuedAt");
  const expiresAtMs = parseIsoUtcTimestampMs(envelope.payload.expiresAt, "payload.expiresAt");
  const skewMs = policy.maxClockSkewSeconds * 1000;
  const maxValidityMs = policy.maxSignedApprovalValiditySeconds * 1000;

  if (expiresAtMs <= issuedAtMs) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EXPIRED",
      "Signed approval expiresAt must be strictly after issuedAt."
    );
  }
  if (expiresAtMs - issuedAtMs > maxValidityMs) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EXPIRED",
      `Signed approval validity window exceeds configured maximum (${policy.maxSignedApprovalValiditySeconds}s).`
    );
  }
  if (issuedAtMs > nowMs + skewMs) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EXPIRED",
      `Signed approval issuedAt (${envelope.payload.issuedAt}) is in the future beyond allowed clock skew.`
    );
  }
  if (nowMs > expiresAtMs + skewMs) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EXPIRED",
      `Signed approval expired at ${envelope.payload.expiresAt}.`
    );
  }

  if (policy.requireNonce && !NONCE_RE.test(envelope.payload.nonce)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "Signed approval payload.nonce must be 16..128 safe characters for replay protection."
    );
  }

  // 6. Exact target binding (rejects cross-project, cross-feature, cross-revision, cross-artifact, cross-channel reuse)
  const p = envelope.payload;
  if (
    p.projectId !== target.projectId ||
    p.featureRecordId !== target.featureRecordId ||
    p.specRevisionId !== target.specRevisionId ||
    p.specRevision !== target.specRevision ||
    p.snapshotHash.toLowerCase() !== target.snapshotHash.toLowerCase() ||
    p.releaseChannel !== target.releaseChannel ||
    p.decision !== target.decision
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `Signed approval payload does not match target project/feature/revision/snapshot/channel/decision.`
    );
  }
  if (
    target.expectedIdempotencyKey !== undefined &&
    p.idempotencyKey !== target.expectedIdempotencyKey
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `Signed approval idempotencyKey "${p.idempotencyKey}" disagrees with requested --idempotency-key "${target.expectedIdempotencyKey}".`
    );
  }
  if (p.noteSha256 !== undefined) {
    const actualNoteSha = sha256Utf8(target.note ?? "");
    if (p.noteSha256.toLowerCase() !== actualNoteSha) {
      throw new ReleaseGateError(
        "REL_IDENTITY_BINDING_MISMATCH",
        "Signed approval payload.noteSha256 does not match the provided approval note."
      );
    }
  }

  if (target.action === "release_approval" && p.action === "release_approval") {
    if (
      p.artifactId !== target.artifactId ||
      p.artifactSha256.toLowerCase() !== target.artifactSha256.toLowerCase()
    ) {
      throw new ReleaseGateError(
        "REL_IDENTITY_BINDING_MISMATCH",
        `Signed release approval is bound to artifact "${p.artifactId}" (${p.artifactSha256.slice(0, 12)}...), not target artifact "${target.artifactId}" (${target.artifactSha256.slice(0, 12)}...).`
      );
    }
  } else if (target.action === "publish_approval" && p.action === "publish_approval") {
    if (
      p.releaseApprovalId !== target.releaseApprovalId ||
      p.signedArtifactId !== target.signedArtifactId ||
      p.signedArtifactSha256.toLowerCase() !== target.signedArtifactSha256.toLowerCase() ||
      p.storeTarget !== target.storeTarget
    ) {
      throw new ReleaseGateError(
        "REL_IDENTITY_BINDING_MISMATCH",
        `Signed publish approval does not match target releaseApprovalId/signedArtifactId/signedArtifactSha256/storeTarget.`
      );
    }
  }

  // 7. Cryptographic signature verification over canonical domain-separated payload bytes
  const signingInput = buildCanonicalSignedApprovalSigningInput(envelope.payload);
  const canonicalPayloadSha256 = sha256Buffer(signingInput);
  const signatureBytes = decodeStrictBase64Url(
    envelope.signatureBase64Url,
    "envelope.signatureBase64Url"
  );
  const signatureValid = verifyDetachedApproverSignature(
    envelope.algorithm,
    signingInput,
    publicKey,
    signatureBytes
  );
  if (!signatureValid) {
    throw new ReleaseGateError(
      "REL_IDENTITY_SIGNATURE_INVALID",
      `Cryptographic signature verification failed for keyId "${keyConfig.keyId}" (${envelope.algorithm}); approval payload may have been modified or signed by an untrusted key.`
    );
  }

  const evidenceDigestSha256 = sha256Utf8(canonicalJson(envelope));
  const targetArtifactId =
    target.action === "release_approval" ? target.artifactId : target.signedArtifactId;

  // 8. Replay protection check
  if (policy.enforceReplayProtection && options.replayGuard !== undefined) {
    const replayCheck = await options.replayGuard({
      action: target.action,
      verificationMethod: "verified_signed_approver",
      evidenceDigestSha256,
      nonceOrJti: envelope.payload.nonce,
      idempotencyKey: envelope.payload.idempotencyKey,
      projectId: target.projectId,
      featureRecordId: target.featureRecordId,
      specRevisionId: target.specRevisionId,
      artifactId: targetArtifactId,
      releaseChannel: target.releaseChannel,
      ...(target.action === "publish_approval" ? { storeTarget: target.storeTarget } : {})
    });
    if (replayCheck.replayed) {
      throw new ReleaseGateError(
        "REL_IDENTITY_REPLAY_DETECTED",
        replayCheck.reason ??
          `Signed approval nonce "${envelope.payload.nonce}" or evidence digest has already been consumed.`
      );
    }
  }

  return {
    identityAssuranceLevel: "verified_signed_approver",
    verificationMethod: "signed_approval_envelope",
    action: target.action,
    actor: verifiedActor,
    humanAuthorizationVerified: true,
    keyId: keyConfig.keyId,
    publicKeySha256,
    algorithm: keyConfig.algorithm,
    evidenceDigestSha256,
    canonicalPayloadSha256,
    nonceOrJti: envelope.payload.nonce,
    idempotencyKey: envelope.payload.idempotencyKey,
    issuedAtUtc: new Date(issuedAtMs).toISOString(),
    expiresAtUtc: new Date(expiresAtMs).toISOString(),
    verifiedAtUtc: new Date(nowMs).toISOString(),
    workloadAuth: null
  };
}

/**
 * Safely loads a regular non-symlink signed approval JSON file from disk (size-bounded)
 * and verifies it via `verifySignedApproverEvidence()`.
 */
export async function loadAndVerifySignedApprovalFile(
  filePath: string,
  options: VerifySignedApprovalOptions
): Promise<VerifiedApproverIdentityResult> {
  const absPath = resolve(filePath);
  const stat = assertRegularNonSymlinkFile(absPath, "Signed approval file");
  if (stat.size <= 0 || stat.size > MAX_SIGNED_APPROVAL_FILE_BYTES) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `Signed approval file size (${stat.size} bytes) is outside allowed bounds (1..${MAX_SIGNED_APPROVAL_FILE_BYTES}).`
    );
  }
  const rawJson = readFileSync(absPath, "utf8");
  return verifySignedApproverEvidence(rawJson, options);
}

// ---------------------------------------------------------------------------
// CI OIDC JWT Verification (verified_ci_oidc) — Workload Auth != Human Approval
// ---------------------------------------------------------------------------

async function defaultHttpsJwksFetcher(
  jwksUri: string,
  options: { readonly timeoutMs: number; readonly maxBytes: number }
): Promise<JwksDocument> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(jwksUri);
  } catch {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `Invalid OIDC jwksUri "${jwksUri}".`
    );
  }
  if (parsedUrl.protocol !== "https:") {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `OIDC jwksUri must use HTTPS (received "${parsedUrl.protocol}").`
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(parsedUrl.toString(), {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json, application/jwk-set+json" },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `OIDC JWKS discovery endpoint returned HTTP ${response.status}.`
      );
    }
    const rawText = await response.text();
    if (Buffer.byteLength(rawText, "utf8") > options.maxBytes) {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `OIDC JWKS response exceeded maximum allowed size (${options.maxBytes} bytes).`
      );
    }
    return parseJwksDocumentText(rawText, "OIDC JWKS endpoint response");
  } catch (error) {
    if (error instanceof ReleaseGateError) {
      throw error;
    }
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `Failed to fetch OIDC JWKS from "${parsedUrl.origin}": ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    clearTimeout(timer);
  }
}

function parseJwksDocumentText(rawText: string, label: string): JwksDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ReleaseGateError("REL_IDENTITY_KEY_UNTRUSTED", `${label} is not valid JSON.`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed["keys"])) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `${label} must be a JSON object with a "keys" array.`
    );
  }
  return { keys: parsed["keys"] as readonly JwkPublicKeyEntry[] };
}

function jwkEntryToPublicKey(
  jwk: JwkPublicKeyEntry,
  expectedAlg: OidcJwtAlgorithm,
  kid: string
): KeyObject {
  for (const privField of PRIVATE_JWK_FIELDS) {
    if (jwk[privField] !== undefined) {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `OIDC JWK "${kid}" contains forbidden private/symmetric key parameter "${privField}".`
      );
    }
  }
  if (jwk.use !== undefined && jwk.use !== "sig") {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `OIDC JWK "${kid}" has unsupported use="${String(jwk.use)}" (expected "sig").`
    );
  }
  if (typeof jwk.alg === "string" && jwk.alg !== expectedAlg) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `OIDC JWK "${kid}" restricts alg="${jwk.alg}", which disagrees with JWT header alg="${expectedAlg}".`
    );
  }
  try {
    const keyObj = createPublicKey({
      key: jwk as unknown as JsonWebKey,
      format: "jwk"
    });
    if (keyObj.type !== "public") {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `OIDC JWK "${kid}" did not produce a public key.`
      );
    }
    return keyObj;
  } catch (error) {
    if (error instanceof ReleaseGateError) {
      throw error;
    }
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `Failed to import OIDC JWK "${kid}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function resolveOidcVerificationKey(
  issuerPolicy: CiOidcIssuerPolicyConfig,
  kid: string,
  alg: OidcJwtAlgorithm,
  jwksFetcher: OidcJwksFetcher,
  timeoutMs: number
): Promise<KeyObject> {
  // 1. Pinned public keys on issuer policy take highest precedence
  const pinned = issuerPolicy.publicKeys.find((entry) => entry.keyId === kid);
  if (pinned !== undefined) {
    if (pinned.algorithm !== undefined && pinned.algorithm !== alg) {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `Pinned OIDC key "${kid}" restricts algorithm to "${pinned.algorithm}", not "${alg}".`
      );
    }
    return loadPemPublicKeyObject(
      { publicKeyPath: pinned.publicKeyPath, publicKeyPem: pinned.publicKeyPem },
      `Pinned OIDC public key "${kid}"`
    );
  }

  // 2. Local pinned JWKS file (regular non-symlink)
  if (issuerPolicy.jwksPath !== undefined) {
    const absPath = resolve(issuerPolicy.jwksPath);
    const stat = assertRegularNonSymlinkFile(absPath, `OIDC JWKS file (${issuerPolicy.id})`);
    if (stat.size <= 0 || stat.size > MAX_JWKS_BYTES) {
      throw new ReleaseGateError(
        "REL_IDENTITY_KEY_UNTRUSTED",
        `OIDC JWKS file size (${stat.size} bytes) is outside allowed bounds.`
      );
    }
    const jwks = parseJwksDocumentText(readFileSync(absPath, "utf8"), `OIDC JWKS file (${issuerPolicy.id})`);
    const match = jwks.keys.find((entry) => isPlainObject(entry) && entry.kid === kid);
    if (match !== undefined) {
      return jwkEntryToPublicKey(match, alg, kid);
    }
  }

  // 3. Approved HTTPS JWKS discovery endpoint
  if (issuerPolicy.jwksUri !== undefined) {
    const jwks = await jwksFetcher(issuerPolicy.jwksUri, {
      timeoutMs,
      maxBytes: MAX_JWKS_BYTES
    });
    const match = jwks.keys.find((entry) => isPlainObject(entry) && entry.kid === kid);
    if (match !== undefined) {
      return jwkEntryToPublicKey(match, alg, kid);
    }
  }

  throw new ReleaseGateError(
    "REL_IDENTITY_KEY_UNTRUSTED",
    `No trusted OIDC signing key with kid="${kid}" was found for issuer "${issuerPolicy.id}".`
  );
}

function verifyJwsSignature(
  alg: OidcJwtAlgorithm,
  signingInput: Buffer,
  keyObject: KeyObject,
  signatureBytes: Buffer
): boolean {
  try {
    switch (alg) {
      case "RS256":
        return verify("sha256", signingInput, keyObject, signatureBytes);
      case "RS384":
        return verify("sha384", signingInput, keyObject, signatureBytes);
      case "RS512":
        return verify("sha512", signingInput, keyObject, signatureBytes);
      case "PS256":
        return verify(
          "sha256",
          signingInput,
          {
            key: keyObject,
            padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
            saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST
          },
          signatureBytes
        );
      case "PS384":
        return verify(
          "sha384",
          signingInput,
          {
            key: keyObject,
            padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
            saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST
          },
          signatureBytes
        );
      case "PS512":
        return verify(
          "sha512",
          signingInput,
          {
            key: keyObject,
            padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
            saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST
          },
          signatureBytes
        );
      case "ES256":
        return verify(
          "sha256",
          signingInput,
          { key: keyObject, dsaEncoding: "ieee-p1363" },
          signatureBytes
        );
      case "ES384":
        return verify(
          "sha384",
          signingInput,
          { key: keyObject, dsaEncoding: "ieee-p1363" },
          signatureBytes
        );
      case "ES512":
        return verify(
          "sha512",
          signingInput,
          { key: keyObject, dsaEncoding: "ieee-p1363" },
          signatureBytes
        );
      case "EdDSA":
        return verify(null, signingInput, keyObject, signatureBytes);
    }
  } catch {
    return false;
  }
}

function audienceMatches(rawAud: unknown, expectedAudience: string): boolean {
  if (typeof rawAud === "string") {
    return rawAud === expectedAudience;
  }
  if (Array.isArray(rawAud)) {
    return rawAud.some((item) => typeof item === "string" && item === expectedAudience);
  }
  return false;
}

function readOptionalClaimString(payload: Record<string, unknown>, key: string): string | null {
  const val = payload[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

/**
 * Verifies a CI OIDC JWT (`verified_ci_oidc`) using Node.js `node:crypto` JWS verification
 * while strictly separating CI workload authentication from human approval authorization:
 *
 * 1. Authenticates the CI workload (cryptographic signature, trusted issuer/audience,
 *    approved asymmetric algorithm, temporal claims, authorized `sub`, and repository /
 *    workflow / protected environment / ref / custom claim restrictions).
 * 2. Separately authorizes human approval (extracts human approver from `humanActorClaim`
 *    [never `sub`], rejects AI/bot actors, enforces protected environment policy, and requires
 *    explicit human approver authorization in `signing.approverIdentity.trustedApprovers` for
 *    the exact requested action, release channel, and store target).
 *
 * Never logs, echoes, or persists the raw JWT string.
 */
export async function verifyCiOidcIdentityEvidence(
  rawJwt: string,
  options: VerifyCiOidcOptions
): Promise<VerifiedApproverIdentityResult> {
  const trimmedToken = rawJwt.trim();
  const segments = trimmedToken.split(".");
  if (segments.length !== 3) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "CI OIDC token must be a compact 3-part JWS JWT."
    );
  }
  const [headerB64, payloadB64, sigB64] = segments as [string, string, string];
  const headerBytes = decodeStrictBase64Url(headerB64, "JWT header");
  const payloadBytes = decodeStrictBase64Url(payloadB64, "JWT payload");
  const signatureBytes = decodeStrictBase64Url(sigB64, "JWT signature");
  const evidenceDigestSha256 = sha256Utf8(trimmedToken);

  let headerObj: unknown;
  let payloadObj: unknown;
  try {
    headerObj = JSON.parse(headerBytes.toString("utf8"));
    payloadObj = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "CI OIDC JWT header or payload is not valid JSON."
    );
  }
  if (!isPlainObject(headerObj) || !isPlainObject(payloadObj)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      "CI OIDC JWT header and payload must be JSON objects."
    );
  }

  // Reject header key-injection vectors and unsupported critical extensions fail-closed.
  for (const forbidden of FORBIDDEN_JWS_HEADER_KEYS) {
    if (headerObj[forbidden] !== undefined) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        `CI OIDC JWT header contains forbidden key-injection parameter "${forbidden}".`
      );
    }
  }
  if (headerObj["crit"] !== undefined) {
    if (!Array.isArray(headerObj["crit"]) || headerObj["crit"].length > 0) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        'CI OIDC JWT contains unsupported critical header extension(s) ("crit").'
      );
    }
  }

  const algRaw = headerObj["alg"];
  if (
    typeof algRaw !== "string" ||
    !(OIDC_JWT_ALGORITHMS as readonly string[]).includes(algRaw)
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `CI OIDC JWT uses unapproved or insecure algorithm "${String(algRaw ?? "")}".`
    );
  }
  const alg = algRaw as OidcJwtAlgorithm;

  const kidRaw = headerObj["kid"];
  if (typeof kidRaw !== "string" || kidRaw.trim().length === 0) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      'CI OIDC JWT header must include a non-empty "kid" key identifier.'
    );
  }
  const kid = kidRaw.trim();

  const iss = readOptionalClaimString(payloadObj, "iss");
  if (iss === null) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      'CI OIDC JWT payload is missing required "iss" claim.'
    );
  }

  const { trustConfig, target } = options;
  const issuerPolicy = trustConfig.ciOidcIssuers.find(
    (candidate) => candidate.enabled && candidate.issuer === iss
  );
  if (issuerPolicy === undefined) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `CI OIDC issuer "${iss}" is not configured or enabled in signing.approverIdentity.ciOidcIssuers.`
    );
  }

  if (!issuerPolicy.allowedAlgorithms.includes(alg)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `JWT algorithm "${alg}" is not permitted for OIDC issuer "${issuerPolicy.id}".`
    );
  }

  if (!audienceMatches(payloadObj["aud"], issuerPolicy.audience)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `CI OIDC JWT audience does not match expected audience "${issuerPolicy.audience}" for issuer "${issuerPolicy.id}".`
    );
  }

  // Temporal claims (exp, iat, nbf, maxTokenLifetimeSeconds)
  const nowMs = (options.now ?? new Date()).getTime();
  const nowSec = Math.floor(nowMs / 1000);
  const exp = payloadObj["exp"];
  const iat = payloadObj["iat"];
  const nbf = payloadObj["nbf"];

  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      'CI OIDC JWT payload is missing numeric "exp" claim.'
    );
  }
  if (typeof iat !== "number" || !Number.isFinite(iat)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      'CI OIDC JWT payload is missing numeric "iat" claim.'
    );
  }
  if (exp <= iat) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EXPIRED",
      "CI OIDC JWT exp must be strictly greater than iat."
    );
  }
  if (exp - iat > issuerPolicy.maxTokenLifetimeSeconds) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EXPIRED",
      `CI OIDC JWT lifetime (${exp - iat}s) exceeds issuer maximum (${issuerPolicy.maxTokenLifetimeSeconds}s).`
    );
  }
  if (nowSec > exp + issuerPolicy.maxClockSkewSeconds) {
    throw new ReleaseGateError("REL_IDENTITY_EXPIRED", "CI OIDC JWT has expired.");
  }
  if (iat > nowSec + issuerPolicy.maxClockSkewSeconds) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EXPIRED",
      "CI OIDC JWT iat is in the future beyond allowed clock skew."
    );
  }
  if (nbf !== undefined) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EVIDENCE_INVALID",
        'CI OIDC JWT "nbf" claim must be numeric when present.'
      );
    }
    if (nbf > nowSec + issuerPolicy.maxClockSkewSeconds) {
      throw new ReleaseGateError(
        "REL_IDENTITY_EXPIRED",
        "CI OIDC JWT is not yet valid (nbf in future)."
      );
    }
  }

  const jti = readOptionalClaimString(payloadObj, "jti");
  if (issuerPolicy.requireJti && jti === null) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      `CI OIDC issuer "${issuerPolicy.id}" requires a non-empty "jti" claim for replay protection.`
    );
  }

  // Key lookup, revocation check, algorithm-to-key compatibility, and cryptographic JWS verification
  if (trustConfig.revokedKeyIds.includes(kid)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_KEY_UNTRUSTED",
      `CI OIDC signing key "${kid}" is explicitly revoked.`
    );
  }
  const verificationKey = await resolveOidcVerificationKey(
    issuerPolicy,
    kid,
    alg,
    options.jwksFetcher ?? defaultHttpsJwksFetcher,
    options.jwksFetchTimeoutMs ?? DEFAULT_JWKS_FETCH_TIMEOUT_MS
  );
  assertKeyCompatibleWithOidcAlgorithm(verificationKey, alg, kid);
  const publicKeySha256 = computePublicKeySpkiSha256(verificationKey);
  assertKeyNotRevoked(trustConfig, kid, publicKeySha256);

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  if (!verifyJwsSignature(alg, signingInput, verificationKey, signatureBytes)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_SIGNATURE_INVALID",
      `CI OIDC JWT cryptographic signature verification failed for issuer "${issuerPolicy.id}" (kid="${kid}", alg="${alg}").`
    );
  }

  // -------------------------------------------------------------------------
  // STEP 1: CI Workload Authentication (proves authorized CI job, NOT human approval)
  // -------------------------------------------------------------------------
  const subject = readOptionalClaimString(payloadObj, "sub");
  if (subject === null) {
    throw new ReleaseGateError(
      "REL_IDENTITY_EVIDENCE_INVALID",
      'CI OIDC JWT payload is missing required "sub" workload subject.'
    );
  }
  if (!issuerPolicy.allowedWorkloadSubjects.includes(subject)) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `CI OIDC workload subject "${subject}" is not authorized under issuer "${issuerPolicy.id}".`
    );
  }

  const repository = readOptionalClaimString(payloadObj, "repository");
  if (
    issuerPolicy.allowedRepositories.length > 0 &&
    (repository === null || !issuerPolicy.allowedRepositories.includes(repository))
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `CI OIDC repository claim "${repository ?? "<missing>"}" is not permitted for issuer "${issuerPolicy.id}".`
    );
  }

  const workflowRef =
    readOptionalClaimString(payloadObj, "job_workflow_ref") ??
    readOptionalClaimString(payloadObj, "workflow_ref");
  if (
    issuerPolicy.allowedWorkflowRefs.length > 0 &&
    (workflowRef === null || !issuerPolicy.allowedWorkflowRefs.includes(workflowRef))
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `CI OIDC workflow reference "${workflowRef ?? "<missing>"}" is not permitted for issuer "${issuerPolicy.id}".`
    );
  }

  const gitRef = readOptionalClaimString(payloadObj, "ref");
  if (
    issuerPolicy.allowedRefs.length > 0 &&
    (gitRef === null || !issuerPolicy.allowedRefs.includes(gitRef))
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `CI OIDC ref claim "${gitRef ?? "<missing>"}" is not permitted for issuer "${issuerPolicy.id}".`
    );
  }

  const environment = readOptionalClaimString(payloadObj, "environment");
  if (issuerPolicy.requireProtectedEnvironment) {
    if (issuerPolicy.allowedEnvironments.length === 0) {
      throw new ReleaseGateError(
        "REL_IDENTITY_NOT_AUTHORIZED",
        `OIDC issuer "${issuerPolicy.id}" enforces requireProtectedEnvironment=true, but allowedEnvironments is empty; refusing unguarded CI workload approval.`
      );
    }
    if (environment === null || !issuerPolicy.allowedEnvironments.includes(environment)) {
      throw new ReleaseGateError(
        "REL_IDENTITY_NOT_AUTHORIZED",
        `CI OIDC environment "${environment ?? "<missing>"}" is not an authorized protected approval environment for issuer "${issuerPolicy.id}".`
      );
    }
  } else if (
    issuerPolicy.allowedEnvironments.length > 0 &&
    (environment === null || !issuerPolicy.allowedEnvironments.includes(environment))
  ) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `CI OIDC environment "${environment ?? "<missing>"}" is not permitted for issuer "${issuerPolicy.id}".`
    );
  }

  for (const [claimKey, allowedValues] of Object.entries(issuerPolicy.requiredClaims)) {
    const actualVal = readOptionalClaimString(payloadObj, claimKey);
    if (actualVal === null || !allowedValues.includes(actualVal)) {
      throw new ReleaseGateError(
        "REL_IDENTITY_NOT_AUTHORIZED",
        `CI OIDC required claim "${claimKey}" did not match an authorized value for issuer "${issuerPolicy.id}".`
      );
    }
  }

  // Optional custom target-binding claims when minted into OIDC JWT: if present, enforce exact match.
  const optionalClaimBindings: readonly {
    readonly claim: string;
    readonly expected: string;
    readonly caseInsensitive?: boolean;
  }[] = [
    { claim: "factory_action", expected: target.action },
    { claim: "factory_project_id", expected: target.projectId },
    { claim: "factory_feature_record_id", expected: target.featureRecordId },
    { claim: "factory_spec_revision_id", expected: target.specRevisionId },
    { claim: "factory_snapshot_hash", expected: target.snapshotHash, caseInsensitive: true },
    { claim: "factory_release_channel", expected: target.releaseChannel },
    ...(target.action === "release_approval"
      ? [
          { claim: "factory_artifact_id", expected: target.artifactId },
          {
            claim: "factory_artifact_sha256",
            expected: target.artifactSha256,
            caseInsensitive: true
          }
        ]
      : [
          { claim: "factory_release_approval_id", expected: target.releaseApprovalId },
          { claim: "factory_signed_artifact_id", expected: target.signedArtifactId },
          {
            claim: "factory_signed_artifact_sha256",
            expected: target.signedArtifactSha256,
            caseInsensitive: true
          },
          { claim: "factory_store_target", expected: target.storeTarget }
        ])
  ];
  for (const binding of optionalClaimBindings) {
    const claimed = readOptionalClaimString(payloadObj, binding.claim);
    if (claimed !== null) {
      const lhs = binding.caseInsensitive ? claimed.toLowerCase() : claimed;
      const rhs = binding.caseInsensitive ? binding.expected.toLowerCase() : binding.expected;
      if (lhs !== rhs) {
        throw new ReleaseGateError(
          "REL_IDENTITY_BINDING_MISMATCH",
          `CI OIDC claim "${binding.claim}" does not match target approval request.`
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // STEP 2: Separate Human Approval Authorization (valid JWT alone is NEVER enough!)
  // -------------------------------------------------------------------------
  assertChannelAndStoreAuthorized(
    `CI OIDC issuer "${issuerPolicy.id}"`,
    issuerPolicy.allowedActions,
    issuerPolicy.allowedChannels,
    issuerPolicy.allowedStoreTargets,
    target
  );

  if (issuerPolicy.humanActorClaim.trim().toLowerCase() === "sub") {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      'Invalid OIDC trust policy: humanActorClaim cannot be "sub".'
    );
  }

  const rawHumanActor = readOptionalClaimString(payloadObj, issuerPolicy.humanActorClaim);
  if (rawHumanActor === null) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `CI OIDC JWT is missing human approver claim "${issuerPolicy.humanActorClaim}"; authenticated CI workload identity alone cannot grant human approval.`
    );
  }
  if (rawHumanActor === subject) {
    throw new ReleaseGateError(
      "REL_IDENTITY_NOT_AUTHORIZED",
      `CI OIDC human approver claim "${issuerPolicy.humanActorClaim}" equals workload subject "${subject}"; workload identity cannot self-approve as a human.`
    );
  }

  let verifiedActor: string;
  try {
    verifiedActor = assertHumanReviewActor(rawHumanActor);
  } catch {
    throw new ReleaseGateError(
      "REL_NON_HUMAN_APPROVER",
      `CI OIDC actor "${rawHumanActor}" is not a permitted human identity.`
    );
  }

  if (target.expectedActor !== undefined && target.expectedActor.trim() !== verifiedActor) {
    throw new ReleaseGateError(
      "REL_IDENTITY_BINDING_MISMATCH",
      `Caller-supplied --actor "${target.expectedActor}" disagrees with OIDC verified human approver "${verifiedActor}".`
    );
  }

  // Mandatory explicit authorization in trustedApprovers (separates workload auth from human approval authority!)
  assertTrustedHumanApproverPolicy(trustConfig, verifiedActor, target, true);

  // 3. Replay protection check (jti / one-way token digest)
  const policy = trustConfig.policy ?? DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY;
  const targetArtifactId =
    target.action === "release_approval" ? target.artifactId : target.signedArtifactId;
  if (policy.enforceReplayProtection && options.replayGuard !== undefined) {
    const replayCheck = await options.replayGuard({
      action: target.action,
      verificationMethod: "verified_ci_oidc",
      evidenceDigestSha256,
      nonceOrJti: jti ?? evidenceDigestSha256,
      idempotencyKey: target.expectedIdempotencyKey ?? null,
      projectId: target.projectId,
      featureRecordId: target.featureRecordId,
      specRevisionId: target.specRevisionId,
      artifactId: targetArtifactId,
      releaseChannel: target.releaseChannel,
      ...(target.action === "publish_approval" ? { storeTarget: target.storeTarget } : {})
    });
    if (replayCheck.replayed) {
      throw new ReleaseGateError(
        "REL_IDENTITY_REPLAY_DETECTED",
        replayCheck.reason ??
          "CI OIDC JWT (jti or token digest) has already been consumed for a different approval."
      );
    }
  }

  const issuedAtUtc = new Date(iat * 1000).toISOString();
  const expiresAtUtc = new Date(exp * 1000).toISOString();
  const workloadAuth: VerifiedWorkloadAuthentication = {
    issuerId: issuerPolicy.id,
    issuer: iss,
    audience: issuerPolicy.audience,
    subject,
    jwtId: jti,
    repository,
    workflowRef,
    environment,
    gitRef,
    issuedAtUtc,
    expiresAtUtc,
    keyId: kid,
    algorithm: alg,
    publicKeySha256
  };

  return {
    identityAssuranceLevel: "verified_ci_oidc",
    verificationMethod: "ci_oidc_jwt",
    action: target.action,
    actor: verifiedActor,
    humanAuthorizationVerified: true,
    keyId: kid,
    publicKeySha256,
    algorithm: alg,
    evidenceDigestSha256,
    canonicalPayloadSha256: null,
    nonceOrJti: jti,
    idempotencyKey: target.expectedIdempotencyKey ?? null,
    issuedAtUtc,
    expiresAtUtc,
    verifiedAtUtc: new Date(nowMs).toISOString(),
    workloadAuth
  };
}

/**
 * Converts a `VerifiedApproverIdentityResult` into a strictly non-secret audit object
 * safe for persistence in `audit_events.payload_json` and CLI JSON output.
 */
export function buildVerifiedApprovalAuditMetadata(
  verified: VerifiedApproverIdentityResult
): VerifiedApprovalAuditMetadata {
  return {
    identity_assurance_level: verified.identityAssuranceLevel,
    verification_method: verified.verificationMethod,
    action: verified.action,
    verified_actor: verified.actor,
    human_authorization_verified: true,
    key_id: verified.keyId,
    public_key_sha256: verified.publicKeySha256,
    algorithm: verified.algorithm,
    evidence_digest_sha256: verified.evidenceDigestSha256,
    canonical_payload_sha256: verified.canonicalPayloadSha256,
    nonce_or_jti: verified.nonceOrJti,
    issued_at_utc: verified.issuedAtUtc,
    expires_at_utc: verified.expiresAtUtc,
    verified_at_utc: verified.verifiedAtUtc,
    oidc_issuer_id: verified.workloadAuth?.issuerId ?? null,
    oidc_issuer: verified.workloadAuth?.issuer ?? null,
    oidc_workload_subject: verified.workloadAuth?.subject ?? null,
    oidc_repository: verified.workloadAuth?.repository ?? null,
    oidc_workflow_ref: verified.workloadAuth?.workflowRef ?? null,
    oidc_environment: verified.workloadAuth?.environment ?? null
  };
}

/**
 * Safely parses `identity_verification` non-secret metadata from an `audit_events.payload_json`
 * row when inspecting persisted approvals during `release sign` or `publish check`.
 */
export function extractVerifiedApprovalAuditMetadata(
  auditPayload: Readonly<Record<string, unknown>> | undefined
): VerifiedApprovalAuditMetadata | null {
  if (auditPayload === undefined) {
    return null;
  }
  const raw = auditPayload["identity_verification"];
  if (!isPlainObject(raw)) {
    return null;
  }
  const level = raw["identity_assurance_level"];
  const method = raw["verification_method"];
  const action = raw["action"];
  const verifiedActor = raw["verified_actor"];
  const humanAuth = raw["human_authorization_verified"];
  const keyId = raw["key_id"];
  const pubSha = raw["public_key_sha256"];
  const alg = raw["algorithm"];
  const evSha = raw["evidence_digest_sha256"];
  const issuedAt = raw["issued_at_utc"];
  const expiresAt = raw["expires_at_utc"];
  const verifiedAt = raw["verified_at_utc"];

  if (
    (level !== "verified_signed_approver" && level !== "verified_ci_oidc") ||
    (method !== "signed_approval_envelope" && method !== "ci_oidc_jwt") ||
    (action !== "release_approval" && action !== "publish_approval") ||
    typeof verifiedActor !== "string" ||
    humanAuth !== true ||
    typeof keyId !== "string" ||
    typeof pubSha !== "string" ||
    typeof alg !== "string" ||
    typeof evSha !== "string" ||
    typeof issuedAt !== "string" ||
    typeof expiresAt !== "string" ||
    typeof verifiedAt !== "string"
  ) {
    return null;
  }

  return {
    identity_assurance_level: level,
    verification_method: method,
    action,
    verified_actor: verifiedActor,
    human_authorization_verified: true,
    key_id: keyId,
    public_key_sha256: pubSha,
    algorithm: alg,
    evidence_digest_sha256: evSha,
    canonical_payload_sha256:
      typeof raw["canonical_payload_sha256"] === "string"
        ? raw["canonical_payload_sha256"]
        : null,
    nonce_or_jti: typeof raw["nonce_or_jti"] === "string" ? raw["nonce_or_jti"] : null,
    issued_at_utc: issuedAt,
    expires_at_utc: expiresAt,
    verified_at_utc: verifiedAt,
    oidc_issuer_id: typeof raw["oidc_issuer_id"] === "string" ? raw["oidc_issuer_id"] : null,
    oidc_issuer: typeof raw["oidc_issuer"] === "string" ? raw["oidc_issuer"] : null,
    oidc_workload_subject:
      typeof raw["oidc_workload_subject"] === "string" ? raw["oidc_workload_subject"] : null,
    oidc_repository: typeof raw["oidc_repository"] === "string" ? raw["oidc_repository"] : null,
    oidc_workflow_ref:
      typeof raw["oidc_workflow_ref"] === "string" ? raw["oidc_workflow_ref"] : null,
    oidc_environment: typeof raw["oidc_environment"] === "string" ? raw["oidc_environment"] : null
  };
}
