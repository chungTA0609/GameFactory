import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { createIssue, FactoryConfigError, type ConfigIssue } from "./errors.js";
import {
  isPositiveInteger,
  validateRequiredNonPlaceholderString,
  validateReviewGateInput,
  validateRoutingPolicyInput,
  validateTaskBudgetForReady,
  validateToolAllowlistArray,
  validateToolAllowlistOverlap
} from "./policy.js";
import {
  detectInlineSecretIssues,
  EnvSecretStore,
  parseSecretRef,
  RedactedSecret,
  SecretStoreRegistry
} from "./secrets.js";
import {
  ANDROID_AAB_SIGNATURE_ALGORITHMS,
  APPROVAL_ACTIONS,
  BRIDGE_TRANSPORTS,
  CONFIG_PRECEDENCE,
  CONFIG_SCHEMA_VERSION,
  DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY,
  OIDC_JWT_ALGORITHMS,
  REVIEW_GATE_MODES,
  SIGNED_APPROVER_ALGORITHMS,
  TARGET_PLATFORMS,
  type ApprovalAction,
  type ApprovalExpiryReplayPolicyConfig,
  type ApproverIdentityTrustConfig,
  type AssetsConfig,
  type BridgeTransport,
  type CiOidcIssuerPolicyConfig,
  type ConfigValidationStage,
  type ConfigValueSource,
  type DatabaseRoleProfile,
  type FactoryConfig,
  type FactoryConfigOverrides,
  type LlmHandlerBudgetConfig,
  type LoadedFactoryConfig,
  type MultiProjectEntryConfig,
  type MultiProjectFactoryConfig,
  type OidcJwtAlgorithm,
  type OidcPinnedPublicKeyConfig,
  type ReviewGateMode,
  type SecretRef,
  type SignedApproverAlgorithm,
  type SignedApproverKeyConfig,
  type TargetPlatform,
  type TrustedHumanApproverConfig
} from "./types.js";

export interface LoadFactoryConfigOptions {
  /** Explicit path to factory.config.yaml. Takes precedence over FACTORY_CONFIG_PATH. */
  readonly configPath?: string;
  /** Environment variable map; defaults to process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Explicit highest-precedence programmatic or CLI overrides. */
  readonly overrides?: FactoryConfigOverrides;
  /**
   * Validation stages to enforce. "global" is always enforced.
   * Defaults to ["global"] so placeholder CLI commands remain usable without runtime secrets/paths.
   */
  readonly stages?: readonly ConfigValidationStage[];
  /** Optional secret store registry used when resolving secrets for requested stages. */
  readonly secretStores?: SecretStoreRegistry;
  /**
   * When true, validates that every SecretRef required by requested stages can actually be resolved
   * (without returning plaintext secrets on the LoadedFactoryConfig object).
   * Defaults to true for non-global stages that require secrets.
   */
  readonly verifyRequiredSecrets?: boolean;
  /**
   * Optional PostgreSQL connection role profile validated for stage `"control_plane_db"`.
   * Defaults to `"runtime"`. Ensures read-only or runtime hosts only need their own profile's
   * credential resolved while still enforcing structural separation when `requireLeastPrivilegeRole=true`.
   */
  readonly databaseRoleProfile?: DatabaseRoleProfile;
}

const ALLOWED_ROOT_KEYS = new Set([
  "schemaVersion",
  "paths",
  "unity",
  "database",
  "budgets",
  "routing",
  "providers",
  "toolAllowlists",
  "reviewGate",
  "signing",
  "assets",
  "multiProject"
]);

const ALLOWED_SECTION_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  paths: new Set([
    "factoryRepoRoot",
    "unityProjectPath",
    "worktreesRoot",
    "artifactsRoot",
    "gitBaseBranch",
    "gitFeatureBranchPattern",
    "mvpConcurrency"
  ]),
  unity: new Set([
    "executablePath",
    "editorVersion",
    "targetPlatform",
    "logDirectory",
    "batchmodeTimeoutMs",
    "dotnetExecutablePath"
  ]),
  database: new Set([
    "urlSecretRef",
    "migrationUrlSecretRef",
    "readOnlyUrlSecretRef",
    "host",
    "port",
    "database",
    "user",
    "passwordSecretRef",
    "sslMode",
    "poolMax",
    "requireLeastPrivilegeRole"
  ]),
  budgets: new Set(["deterministic", "llm", "errorSliceMaxBytes"]),
  routing: new Set([
    "deterministicKinds",
    "complexityToHandler",
    "disallowDualLlmChain",
    "onUnknownClassification"
  ]),
  providers: new Set(["specGenerator", "codex", "antigravity"]),
  toolAllowlists: new Set([
    "spec_generator",
    "antigravity",
    "codex",
    "asset_script",
    "deniedTools"
  ]),
  reviewGate: new Set([
    "mode",
    "requireSpecApprovalBeforeProduction",
    "requireHumanReleaseApproval"
  ]),
  signing: new Set(["android", "approverIdentity"]),
  assets: new Set([
    "localPackRoots",
    "cacheRoot",
    "maxAssetBytes",
    "providerTimeoutMs",
    "allowOverwriteExistingContent",
    "remotePolicy",
    "licensePolicy"
  ]),
  multiProject: new Set(["globalMaxConcurrency", "configPath", "projects"])
};

const ALLOWED_SSL_MODES = ["disable", "prefer", "require"] as const;
const ALLOWED_STORE_TARGETS = [
  "google_play",
  "app_store_connect",
  "internal_distribution"
] as const;
const FORBIDDEN_APPROVER_ACTORS = new Set([
  "ai",
  "llm",
  "bot",
  "agent",
  "codex",
  "antigravity",
  "system",
  "auto"
]);
const DEFAULT_OIDC_ALLOWED_ALGORITHMS: readonly OidcJwtAlgorithm[] = [
  "RS256",
  "PS256",
  "ES256",
  "ES384",
  "EdDSA"
];
const SHA256_HEX_64_RE = /^[a-f0-9]{64}$/;
const PRIVATE_KEY_PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;

function normalizeOptionalSha256Fingerprint(
  raw: string,
  fieldPath: string,
  issues: ConfigIssue[]
): string | undefined {
  const cleaned = raw.trim().replaceAll(":", "").toLowerCase();
  if (!SHA256_HEX_64_RE.test(cleaned)) {
    issues.push(
      createIssue(
        "CFG_INVALID_VALUE",
        fieldPath,
        "global",
        `${fieldPath} must be a 64-character hex SHA-256 fingerprint (optional colons).`
      )
    );
    return undefined;
  }
  return cleaned;
}

function validateHttpsUrlWithoutCredentials(
  raw: string,
  fieldPath: string,
  issues: ConfigIssue[]
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    issues.push(
      createIssue(
        "CFG_INVALID_VALUE",
        fieldPath,
        "global",
        `${fieldPath} must be a valid HTTPS URL.`
      )
    );
    return undefined;
  }
  if (parsed.protocol !== "https:") {
    issues.push(
      createIssue(
        "CFG_INVALID_VALUE",
        fieldPath,
        "global",
        `${fieldPath} must use the "https:" scheme (received "${parsed.protocol}").`
      )
    );
    return undefined;
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    issues.push(
      createIssue(
        "CFG_INLINE_SECRET_FORBIDDEN",
        fieldPath,
        "global",
        `${fieldPath} must not embed credentials in URL.`
      )
    );
    return undefined;
  }
  return raw;
}

function validateHumanApproverActorString(
  raw: string | undefined,
  fieldPath: string,
  issues: ConfigIssue[]
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || FORBIDDEN_APPROVER_ACTORS.has(trimmed.toLowerCase())) {
    issues.push(
      createIssue(
        "CFG_INVALID_VALUE",
        fieldPath,
        "global",
        `${fieldPath} must identify a human approver (AI/bot/system identifier "${trimmed}" is forbidden).`
      )
    );
    return undefined;
  }
  return trimmed;
}

function readOptionalEnumArray<T extends string>(
  obj: PlainObject | undefined,
  key: string,
  fieldPath: string,
  allowedValues: readonly T[],
  issues: ConfigIssue[]
): readonly T[] | undefined {
  const rawList = readOptionalStringArray(obj, key, fieldPath, issues);
  if (rawList === undefined) {
    return undefined;
  }
  const result: T[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i]!;
    if (!(allowedValues as readonly string[]).includes(item)) {
      issues.push(
        createIssue(
          "CFG_INVALID_VALUE",
          `${fieldPath}[${i}]`,
          "global",
          `${fieldPath}[${i}] must be one of [${allowedValues.join(", ")}] (received "${item}").`
        )
      );
      continue;
    }
    if (!result.includes(item as T)) {
      result.push(item as T);
    }
  }
  return result;
}

function parseApproverIdentitySection(
  rawSection: unknown,
  issues: ConfigIssue[]
): ApproverIdentityTrustConfig {
  const basePath = "signing.approverIdentity";
  if (rawSection === undefined || rawSection === null) {
    return {
      trustedApprovers: [],
      signedApprovers: [],
      revokedKeyIds: [],
      revokedPublicKeySha256s: [],
      ciOidcIssuers: [],
      policy: { ...DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY }
    };
  }
  if (!isPlainObject(rawSection)) {
    issues.push(
      createIssue("CFG_INVALID_TYPE", basePath, "global", `${basePath} must be an object.`)
    );
    return {
      trustedApprovers: [],
      signedApprovers: [],
      revokedKeyIds: [],
      revokedPublicKeySha256s: [],
      ciOidcIssuers: [],
      policy: { ...DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY }
    };
  }

  checkUnknownKeys(
    rawSection,
    new Set([
      "trustedApprovers",
      "signedApprovers",
      "revokedKeyIds",
      "revokedPublicKeySha256s",
      "ciOidcIssuers",
      "policy"
    ]),
    basePath,
    issues
  );

  // 1. trustedApprovers
  const trustedApprovers: TrustedHumanApproverConfig[] = [];
  const seenTrustedActors = new Set<string>();
  if (rawSection["trustedApprovers"] !== undefined && rawSection["trustedApprovers"] !== null) {
    const rawList = rawSection["trustedApprovers"];
    if (!Array.isArray(rawList)) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          `${basePath}.trustedApprovers`,
          "global",
          `${basePath}.trustedApprovers must be an array.`
        )
      );
    } else {
      const allowedKeys = new Set([
        "actor",
        "enabled",
        "revoked",
        "allowedActions",
        "allowedChannels",
        "allowedStoreTargets"
      ]);
      for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        const prefix = `${basePath}.trustedApprovers[${i}]`;
        if (!isPlainObject(entry)) {
          issues.push(createIssue("CFG_INVALID_TYPE", prefix, "global", `${prefix} must be an object.`));
          continue;
        }
        checkUnknownKeys(entry, allowedKeys, prefix, issues);
        const actor = validateHumanApproverActorString(
          readOptionalString(entry, "actor", `${prefix}.actor`, issues),
          `${prefix}.actor`,
          issues
        );
        const enabled = readOptionalBoolean(entry, "enabled", `${prefix}.enabled`, true, issues);
        const revoked = readOptionalBoolean(entry, "revoked", `${prefix}.revoked`, false, issues);
        const allowedActions = readOptionalEnumArray<ApprovalAction>(
          entry,
          "allowedActions",
          `${prefix}.allowedActions`,
          APPROVAL_ACTIONS,
          issues
        );
        const allowedChannels =
          readOptionalStringArray(entry, "allowedChannels", `${prefix}.allowedChannels`, issues) ?? [];
        const allowedStoreTargets =
          readOptionalEnumArray(
            entry,
            "allowedStoreTargets",
            `${prefix}.allowedStoreTargets`,
            ALLOWED_STORE_TARGETS,
            issues
          ) ?? [];

        if (actor === undefined) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              `${prefix}.actor`,
              "global",
              `${prefix}.actor is required.`
            )
          );
          continue;
        }
        const actorKey = actor.toLowerCase();
        if (seenTrustedActors.has(actorKey)) {
          issues.push(
            createIssue(
              "CFG_INVALID_VALUE",
              `${prefix}.actor`,
              "global",
              `Duplicate trusted approver actor "${actor}".`
            )
          );
          continue;
        }
        seenTrustedActors.add(actorKey);

        if (allowedActions === undefined || allowedActions.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              `${prefix}.allowedActions`,
              "global",
              `${prefix}.allowedActions must specify at least one action (${APPROVAL_ACTIONS.join(", ")}).`
            )
          );
          continue;
        }

        trustedApprovers.push({
          actor,
          enabled,
          revoked,
          allowedActions,
          allowedChannels,
          allowedStoreTargets
        });
      }
    }
  }

  // 2. signedApprovers
  const signedApprovers: SignedApproverKeyConfig[] = [];
  const seenSignedKeyIds = new Set<string>();
  if (rawSection["signedApprovers"] !== undefined && rawSection["signedApprovers"] !== null) {
    const rawList = rawSection["signedApprovers"];
    if (!Array.isArray(rawList)) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          `${basePath}.signedApprovers`,
          "global",
          `${basePath}.signedApprovers must be an array.`
        )
      );
    } else {
      const allowedKeys = new Set([
        "keyId",
        "actor",
        "algorithm",
        "publicKeyPath",
        "publicKeyPem",
        "enabled",
        "revoked",
        "allowedActions",
        "allowedChannels",
        "allowedStoreTargets"
      ]);
      for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        const prefix = `${basePath}.signedApprovers[${i}]`;
        if (!isPlainObject(entry)) {
          issues.push(createIssue("CFG_INVALID_TYPE", prefix, "global", `${prefix} must be an object.`));
          continue;
        }
        checkUnknownKeys(entry, allowedKeys, prefix, issues);
        const keyId = readOptionalString(entry, "keyId", `${prefix}.keyId`, issues);
        const actor = validateHumanApproverActorString(
          readOptionalString(entry, "actor", `${prefix}.actor`, issues),
          `${prefix}.actor`,
          issues
        );
        const algorithm = readOptionalEnum<SignedApproverAlgorithm>(
          entry,
          "algorithm",
          `${prefix}.algorithm`,
          SIGNED_APPROVER_ALGORITHMS,
          issues
        );
        const publicKeyPath = readOptionalString(
          entry,
          "publicKeyPath",
          `${prefix}.publicKeyPath`,
          issues
        );
        const publicKeyPem = readOptionalString(
          entry,
          "publicKeyPem",
          `${prefix}.publicKeyPem`,
          issues
        );
        const enabled = readOptionalBoolean(entry, "enabled", `${prefix}.enabled`, true, issues);
        const revoked = readOptionalBoolean(entry, "revoked", `${prefix}.revoked`, false, issues);
        const allowedActions = readOptionalEnumArray<ApprovalAction>(
          entry,
          "allowedActions",
          `${prefix}.allowedActions`,
          APPROVAL_ACTIONS,
          issues
        );
        const allowedChannels =
          readOptionalStringArray(entry, "allowedChannels", `${prefix}.allowedChannels`, issues) ?? [];
        const allowedStoreTargets =
          readOptionalEnumArray(
            entry,
            "allowedStoreTargets",
            `${prefix}.allowedStoreTargets`,
            ALLOWED_STORE_TARGETS,
            issues
          ) ?? [];

        if (publicKeyPem !== undefined && PRIVATE_KEY_PEM_HEADER_RE.test(publicKeyPem)) {
          issues.push(
            createIssue(
              "CFG_INLINE_SECRET_FORBIDDEN",
              `${prefix}.publicKeyPem`,
              "global",
              `${prefix}.publicKeyPem must contain a public key only; private keys are forbidden.`
            )
          );
          continue;
        }

        if ((publicKeyPath === undefined) === (publicKeyPem === undefined)) {
          issues.push(
            createIssue(
              "CFG_INVALID_VALUE",
              prefix,
              "global",
              `${prefix} must specify exactly one of "publicKeyPath" or "publicKeyPem".`
            )
          );
          continue;
        }

        if (keyId === undefined || actor === undefined || algorithm === undefined) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              prefix,
              "global",
              `${prefix} requires keyId, human actor, and approved algorithm (${SIGNED_APPROVER_ALGORITHMS.join(", ")}).`
            )
          );
          continue;
        }

        if (seenSignedKeyIds.has(keyId)) {
          issues.push(
            createIssue(
              "CFG_INVALID_VALUE",
              `${prefix}.keyId`,
              "global",
              `Duplicate signed approver keyId "${keyId}".`
            )
          );
          continue;
        }
        seenSignedKeyIds.add(keyId);

        if (allowedActions === undefined || allowedActions.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              `${prefix}.allowedActions`,
              "global",
              `${prefix}.allowedActions must specify at least one action (${APPROVAL_ACTIONS.join(", ")}).`
            )
          );
          continue;
        }

        signedApprovers.push({
          keyId,
          actor,
          algorithm,
          publicKeyPath,
          publicKeyPem,
          enabled,
          revoked,
          allowedActions,
          allowedChannels,
          allowedStoreTargets
        });
      }
    }
  }

  // 3. Revocation lists
  const revokedKeyIds =
    readOptionalStringArray(rawSection, "revokedKeyIds", `${basePath}.revokedKeyIds`, issues) ?? [];
  const rawRevokedFingerprints =
    readOptionalStringArray(
      rawSection,
      "revokedPublicKeySha256s",
      `${basePath}.revokedPublicKeySha256s`,
      issues
    ) ?? [];
  const revokedPublicKeySha256s: string[] = [];
  for (let i = 0; i < rawRevokedFingerprints.length; i += 1) {
    const normalized = normalizeOptionalSha256Fingerprint(
      rawRevokedFingerprints[i]!,
      `${basePath}.revokedPublicKeySha256s[${i}]`,
      issues
    );
    if (normalized !== undefined) {
      revokedPublicKeySha256s.push(normalized);
    }
  }

  // 4. ciOidcIssuers
  const ciOidcIssuers: CiOidcIssuerPolicyConfig[] = [];
  const seenOidcIds = new Set<string>();
  if (rawSection["ciOidcIssuers"] !== undefined && rawSection["ciOidcIssuers"] !== null) {
    const rawList = rawSection["ciOidcIssuers"];
    if (!Array.isArray(rawList)) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          `${basePath}.ciOidcIssuers`,
          "global",
          `${basePath}.ciOidcIssuers must be an array.`
        )
      );
    } else {
      const allowedKeys = new Set([
        "id",
        "issuer",
        "audience",
        "enabled",
        "allowedAlgorithms",
        "jwksPath",
        "jwksUri",
        "publicKeys",
        "allowedWorkloadSubjects",
        "allowedRepositories",
        "allowedWorkflowRefs",
        "allowedEnvironments",
        "allowedRefs",
        "humanActorClaim",
        "requiredClaims",
        "requireProtectedEnvironment",
        "allowedActions",
        "allowedChannels",
        "allowedStoreTargets",
        "maxClockSkewSeconds",
        "maxTokenLifetimeSeconds",
        "requireJti"
      ]);
      for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        const prefix = `${basePath}.ciOidcIssuers[${i}]`;
        if (!isPlainObject(entry)) {
          issues.push(createIssue("CFG_INVALID_TYPE", prefix, "global", `${prefix} must be an object.`));
          continue;
        }
        checkUnknownKeys(entry, allowedKeys, prefix, issues);
        const id = readOptionalString(entry, "id", `${prefix}.id`, issues);
        const rawIssuer = readOptionalString(entry, "issuer", `${prefix}.issuer`, issues);
        const issuer =
          rawIssuer !== undefined
            ? validateHttpsUrlWithoutCredentials(rawIssuer, `${prefix}.issuer`, issues)
            : undefined;
        const audience = readOptionalString(entry, "audience", `${prefix}.audience`, issues);
        const enabled = readOptionalBoolean(entry, "enabled", `${prefix}.enabled`, true, issues);
        const allowedAlgorithms =
          readOptionalEnumArray<OidcJwtAlgorithm>(
            entry,
            "allowedAlgorithms",
            `${prefix}.allowedAlgorithms`,
            OIDC_JWT_ALGORITHMS,
            issues
          ) ?? [...DEFAULT_OIDC_ALLOWED_ALGORITHMS];
        const jwksPath = readOptionalString(entry, "jwksPath", `${prefix}.jwksPath`, issues);
        const rawJwksUri = readOptionalString(entry, "jwksUri", `${prefix}.jwksUri`, issues);
        const jwksUri =
          rawJwksUri !== undefined
            ? validateHttpsUrlWithoutCredentials(rawJwksUri, `${prefix}.jwksUri`, issues)
            : undefined;

        const publicKeys: OidcPinnedPublicKeyConfig[] = [];
        if (entry["publicKeys"] !== undefined && entry["publicKeys"] !== null) {
          if (!Array.isArray(entry["publicKeys"])) {
            issues.push(
              createIssue(
                "CFG_INVALID_TYPE",
                `${prefix}.publicKeys`,
                "global",
                `${prefix}.publicKeys must be an array.`
              )
            );
          } else {
            const seenPinKids = new Set<string>();
            const allowedPinKeys = new Set([
              "keyId",
              "algorithm",
              "publicKeyPath",
              "publicKeyPem"
            ]);
            for (let k = 0; k < entry["publicKeys"].length; k += 1) {
              const pkEntry = entry["publicKeys"][k];
              const pkPrefix = `${prefix}.publicKeys[${k}]`;
              if (!isPlainObject(pkEntry)) {
                issues.push(
                  createIssue("CFG_INVALID_TYPE", pkPrefix, "global", `${pkPrefix} must be an object.`)
                );
                continue;
              }
              checkUnknownKeys(pkEntry, allowedPinKeys, pkPrefix, issues);
              const pkId = readOptionalString(pkEntry, "keyId", `${pkPrefix}.keyId`, issues);
              const pkAlg = readOptionalEnum<OidcJwtAlgorithm>(
                pkEntry,
                "algorithm",
                `${pkPrefix}.algorithm`,
                OIDC_JWT_ALGORITHMS,
                issues
              );
              const pkPath = readOptionalString(
                pkEntry,
                "publicKeyPath",
                `${pkPrefix}.publicKeyPath`,
                issues
              );
              const pkPem = readOptionalString(
                pkEntry,
                "publicKeyPem",
                `${pkPrefix}.publicKeyPem`,
                issues
              );
              if (pkPem !== undefined && PRIVATE_KEY_PEM_HEADER_RE.test(pkPem)) {
                issues.push(
                  createIssue(
                    "CFG_INLINE_SECRET_FORBIDDEN",
                    `${pkPrefix}.publicKeyPem`,
                    "global",
                    `${pkPrefix}.publicKeyPem must contain a public key only.`
                  )
                );
                continue;
              }
              if ((pkPath === undefined) === (pkPem === undefined)) {
                issues.push(
                  createIssue(
                    "CFG_INVALID_VALUE",
                    pkPrefix,
                    "global",
                    `${pkPrefix} must specify exactly one of "publicKeyPath" or "publicKeyPem".`
                  )
                );
                continue;
              }
              if (pkId === undefined) {
                issues.push(
                  createIssue("CFG_MISSING_REQUIRED", `${pkPrefix}.keyId`, "global", `${pkPrefix}.keyId is required.`)
                );
                continue;
              }
              if (seenPinKids.has(pkId)) {
                issues.push(
                  createIssue(
                    "CFG_INVALID_VALUE",
                    `${pkPrefix}.keyId`,
                    "global",
                    `Duplicate pinned OIDC keyId "${pkId}".`
                  )
                );
                continue;
              }
              seenPinKids.add(pkId);
              publicKeys.push({
                keyId: pkId,
                algorithm: pkAlg,
                publicKeyPath: pkPath,
                publicKeyPem: pkPem
              });
            }
          }
        }

        const allowedWorkloadSubjects =
          readOptionalStringArray(
            entry,
            "allowedWorkloadSubjects",
            `${prefix}.allowedWorkloadSubjects`,
            issues
          ) ?? [];
        const allowedRepositories =
          readOptionalStringArray(
            entry,
            "allowedRepositories",
            `${prefix}.allowedRepositories`,
            issues
          ) ?? [];
        const allowedWorkflowRefs =
          readOptionalStringArray(
            entry,
            "allowedWorkflowRefs",
            `${prefix}.allowedWorkflowRefs`,
            issues
          ) ?? [];
        const allowedEnvironments =
          readOptionalStringArray(
            entry,
            "allowedEnvironments",
            `${prefix}.allowedEnvironments`,
            issues
          ) ?? [];
        const allowedRefs =
          readOptionalStringArray(entry, "allowedRefs", `${prefix}.allowedRefs`, issues) ?? [];
        const humanActorClaim =
          readOptionalString(entry, "humanActorClaim", `${prefix}.humanActorClaim`, issues) ??
          "actor";
        if (humanActorClaim.toLowerCase() === "sub") {
          issues.push(
            createIssue(
              "CFG_INVALID_VALUE",
              `${prefix}.humanActorClaim`,
              "global",
              `${prefix}.humanActorClaim must not be "sub"; workload subject authentication must remain strictly separated from human approval actor claims.`
            )
          );
        }

        const requiredClaims: Record<string, readonly string[]> = {};
        if (entry["requiredClaims"] !== undefined && entry["requiredClaims"] !== null) {
          if (!isPlainObject(entry["requiredClaims"])) {
            issues.push(
              createIssue(
                "CFG_INVALID_TYPE",
                `${prefix}.requiredClaims`,
                "global",
                `${prefix}.requiredClaims must be a mapping of claim name to string or string array.`
              )
            );
          } else {
            for (const [claimKey, claimVal] of Object.entries(entry["requiredClaims"])) {
              const claimPath = `${prefix}.requiredClaims.${claimKey}`;
              if (typeof claimVal === "string" && claimVal.trim().length > 0) {
                requiredClaims[claimKey] = [claimVal.trim()];
              } else if (Array.isArray(claimVal) && claimVal.length > 0) {
                const vals: string[] = [];
                for (let j = 0; j < claimVal.length; j += 1) {
                  const v = claimVal[j];
                  if (typeof v !== "string" || v.trim().length === 0) {
                    issues.push(
                      createIssue(
                        "CFG_INVALID_VALUE",
                        `${claimPath}[${j}]`,
                        "global",
                        `${claimPath}[${j}] must be a non-empty string.`
                      )
                    );
                  } else {
                    vals.push(v.trim());
                  }
                }
                if (vals.length > 0) {
                  requiredClaims[claimKey] = vals;
                }
              } else {
                issues.push(
                  createIssue(
                    "CFG_INVALID_VALUE",
                    claimPath,
                    "global",
                    `${claimPath} must be a non-empty string or array of non-empty strings.`
                  )
                );
              }
            }
          }
        }

        const requireProtectedEnvironment = readOptionalBoolean(
          entry,
          "requireProtectedEnvironment",
          `${prefix}.requireProtectedEnvironment`,
          true,
          issues
        );
        const allowedActions = readOptionalEnumArray<ApprovalAction>(
          entry,
          "allowedActions",
          `${prefix}.allowedActions`,
          APPROVAL_ACTIONS,
          issues
        );
        const allowedChannels =
          readOptionalStringArray(entry, "allowedChannels", `${prefix}.allowedChannels`, issues) ?? [];
        const allowedStoreTargets =
          readOptionalEnumArray(
            entry,
            "allowedStoreTargets",
            `${prefix}.allowedStoreTargets`,
            ALLOWED_STORE_TARGETS,
            issues
          ) ?? [];
        const maxClockSkewSeconds =
          readOptionalNonNegativeInt(
            entry,
            "maxClockSkewSeconds",
            `${prefix}.maxClockSkewSeconds`,
            issues,
            300
          ) ?? 60;
        const maxTokenLifetimeSeconds =
          readOptionalPositiveInt(
            entry,
            "maxTokenLifetimeSeconds",
            `${prefix}.maxTokenLifetimeSeconds`,
            issues
          ) ?? 900;
        if (maxTokenLifetimeSeconds > 3600) {
          issues.push(
            createIssue(
              "CFG_INVALID_VALUE",
              `${prefix}.maxTokenLifetimeSeconds`,
              "global",
              `${prefix}.maxTokenLifetimeSeconds must not exceed 3600 seconds.`
            )
          );
        }
        const requireJti = readOptionalBoolean(
          entry,
          "requireJti",
          `${prefix}.requireJti`,
          true,
          issues
        );

        if (id === undefined || issuer === undefined || audience === undefined) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              prefix,
              "global",
              `${prefix} requires id, https issuer, and audience.`
            )
          );
          continue;
        }
        if (seenOidcIds.has(id)) {
          issues.push(
            createIssue("CFG_INVALID_VALUE", `${prefix}.id`, "global", `Duplicate CI OIDC issuer id "${id}".`)
          );
          continue;
        }
        seenOidcIds.add(id);

        if (allowedAlgorithms.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              `${prefix}.allowedAlgorithms`,
              "global",
              `${prefix}.allowedAlgorithms must include at least one asymmetric JWT algorithm.`
            )
          );
          continue;
        }
        if (jwksPath === undefined && jwksUri === undefined && publicKeys.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              prefix,
              "global",
              `${prefix} must configure at least one key verification source: jwksPath, jwksUri, or publicKeys[].`
            )
          );
          continue;
        }
        if (allowedWorkloadSubjects.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              `${prefix}.allowedWorkloadSubjects`,
              "global",
              `${prefix}.allowedWorkloadSubjects must list at least one authorized CI workload subject.`
            )
          );
          continue;
        }
        if (allowedActions === undefined || allowedActions.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              `${prefix}.allowedActions`,
              "global",
              `${prefix}.allowedActions must specify at least one action (${APPROVAL_ACTIONS.join(", ")}).`
            )
          );
          continue;
        }

        ciOidcIssuers.push({
          id,
          issuer,
          audience,
          enabled,
          allowedAlgorithms,
          jwksPath,
          jwksUri,
          publicKeys,
          allowedWorkloadSubjects,
          allowedRepositories,
          allowedWorkflowRefs,
          allowedEnvironments,
          allowedRefs,
          humanActorClaim,
          requiredClaims,
          requireProtectedEnvironment,
          allowedActions,
          allowedChannels,
          allowedStoreTargets,
          maxClockSkewSeconds,
          maxTokenLifetimeSeconds,
          requireJti
        });
      }
    }
  }

  // 5. policy
  let policy: ApprovalExpiryReplayPolicyConfig = { ...DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY };
  if (rawSection["policy"] !== undefined && rawSection["policy"] !== null) {
    const rawPolicy = rawSection["policy"];
    const pPath = `${basePath}.policy`;
    if (!isPlainObject(rawPolicy)) {
      issues.push(createIssue("CFG_INVALID_TYPE", pPath, "global", `${pPath} must be an object.`));
    } else {
      checkUnknownKeys(
        rawPolicy,
        new Set([
          "maxSignedApprovalValiditySeconds",
          "maxClockSkewSeconds",
          "requireNonce",
          "enforceReplayProtection"
        ]),
        pPath,
        issues
      );
      const maxSignedApprovalValiditySeconds =
        readOptionalPositiveInt(
          rawPolicy,
          "maxSignedApprovalValiditySeconds",
          `${pPath}.maxSignedApprovalValiditySeconds`,
          issues
        ) ?? DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY.maxSignedApprovalValiditySeconds;
      if (maxSignedApprovalValiditySeconds > 86400) {
        issues.push(
          createIssue(
            "CFG_INVALID_VALUE",
            `${pPath}.maxSignedApprovalValiditySeconds`,
            "global",
            `${pPath}.maxSignedApprovalValiditySeconds must not exceed 86400 seconds (24h).`
          )
        );
      }
      const maxClockSkewSeconds =
        readOptionalNonNegativeInt(
          rawPolicy,
          "maxClockSkewSeconds",
          `${pPath}.maxClockSkewSeconds`,
          issues,
          300
        ) ?? DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY.maxClockSkewSeconds;
      const requireNonce = readOptionalBoolean(
        rawPolicy,
        "requireNonce",
        `${pPath}.requireNonce`,
        DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY.requireNonce,
        issues
      );
      const enforceReplayProtection = readOptionalBoolean(
        rawPolicy,
        "enforceReplayProtection",
        `${pPath}.enforceReplayProtection`,
        DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY.enforceReplayProtection,
        issues
      );
      policy = {
        maxSignedApprovalValiditySeconds,
        maxClockSkewSeconds,
        requireNonce,
        enforceReplayProtection
      };
    }
  }

  return {
    trustedApprovers,
    signedApprovers,
    revokedKeyIds,
    revokedPublicKeySha256s,
    ciOidcIssuers,
    policy
  };
}

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkUnknownKeys(
  obj: PlainObject,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ConfigIssue[]
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const path = prefix ? `${prefix}.${key}` : key;
      issues.push(
        createIssue(
          "CFG_UNKNOWN_KEY",
          path,
          "global",
          `Unknown configuration key "${path}". Remove the key or verify spelling against factory.config.example.yaml.`
        )
      );
    }
  }
}

function parseOptionalEnvInt(
  env: Readonly<Record<string, string | undefined>>,
  envKey: string,
  configPath: string,
  issues: ConfigIssue[]
): number | undefined {
  const raw = env[envKey];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    issues.push(
      createIssue(
        "CFG_INVALID_TYPE",
        configPath,
        "global",
        `Environment variable "${envKey}" must be an integer string.`
      )
    );
    return undefined;
  }
  return Number.parseInt(trimmed, 10);
}

function parseOptionalEnvBoolean(
  env: Readonly<Record<string, string | undefined>>,
  envKey: string,
  configPath: string,
  issues: ConfigIssue[]
): boolean | undefined {
  const raw = env[envKey];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  issues.push(
    createIssue(
      "CFG_INVALID_TYPE",
      configPath,
      "global",
      `Environment variable "${envKey}" must be "true" or "false".`
    )
  );
  return undefined;
}

function parseOptionalEnvString(
  env: Readonly<Record<string, string | undefined>>,
  envKey: string
): string | undefined {
  const raw = env[envKey];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  return raw.trim();
}

function parseOptionalEnvList(
  env: Readonly<Record<string, string | undefined>>,
  envKey: string
): string[] | undefined {
  const raw = env[envKey];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function buildEnvLayer(
  env: Readonly<Record<string, string | undefined>>,
  issues: ConfigIssue[]
): PlainObject {
  const setNested = (root: PlainObject, path: readonly string[], value: unknown): void => {
    if (value === undefined) {
      return;
    }
    let current = root;
    for (let i = 0; i < path.length - 1; i++) {
      const segment = path[i]!;
      const existing = current[segment];
      if (!isPlainObject(existing)) {
        const next: PlainObject = {};
        current[segment] = next;
        current = next;
      } else {
        current = existing;
      }
    }
    const leaf = path[path.length - 1]!;
    current[leaf] = value;
  };

  const out: PlainObject = {};

  setNested(out, ["paths", "factoryRepoRoot"], parseOptionalEnvString(env, "FACTORY_REPO_ROOT"));
  setNested(out, ["paths", "unityProjectPath"], parseOptionalEnvString(env, "UNITY_PROJECT_PATH"));
  setNested(out, ["paths", "worktreesRoot"], parseOptionalEnvString(env, "FACTORY_WORKTREES_ROOT"));
  setNested(out, ["paths", "artifactsRoot"], parseOptionalEnvString(env, "FACTORY_ARTIFACTS_ROOT"));
  setNested(out, ["paths", "gitBaseBranch"], parseOptionalEnvString(env, "FACTORY_GIT_BASE_BRANCH"));
  setNested(
    out,
    ["paths", "gitFeatureBranchPattern"],
    parseOptionalEnvString(env, "FACTORY_GIT_FEATURE_BRANCH_PATTERN")
  );
  setNested(
    out,
    ["paths", "mvpConcurrency"],
    parseOptionalEnvInt(env, "FACTORY_MVP_CONCURRENCY", "paths.mvpConcurrency", issues)
  );

  setNested(out, ["unity", "executablePath"], parseOptionalEnvString(env, "UNITY_EXECUTABLE_PATH"));
  setNested(out, ["unity", "editorVersion"], parseOptionalEnvString(env, "UNITY_EDITOR_VERSION"));
  setNested(out, ["unity", "targetPlatform"], parseOptionalEnvString(env, "UNITY_TARGET_PLATFORM"));
  setNested(out, ["unity", "logDirectory"], parseOptionalEnvString(env, "UNITY_LOG_DIRECTORY"));
  setNested(
    out,
    ["unity", "batchmodeTimeoutMs"],
    parseOptionalEnvInt(env, "UNITY_BATCHMODE_TIMEOUT_MS", "unity.batchmodeTimeoutMs", issues)
  );
  setNested(
    out,
    ["unity", "dotnetExecutablePath"],
    parseOptionalEnvString(env, "DOTNET_EXECUTABLE_PATH")
  );

  setNested(
    out,
    ["database", "urlSecretRef"],
    parseOptionalEnvString(env, "FACTORY_DATABASE_URL_SECRET_REF")
  );
  setNested(
    out,
    ["database", "migrationUrlSecretRef"],
    parseOptionalEnvString(env, "FACTORY_DATABASE_MIGRATION_URL_SECRET_REF")
  );
  setNested(
    out,
    ["database", "readOnlyUrlSecretRef"],
    parseOptionalEnvString(env, "FACTORY_DATABASE_READONLY_URL_SECRET_REF")
  );
  setNested(out, ["database", "host"], parseOptionalEnvString(env, "FACTORY_DATABASE_HOST"));
  setNested(
    out,
    ["database", "port"],
    parseOptionalEnvInt(env, "FACTORY_DATABASE_PORT", "database.port", issues)
  );
  setNested(out, ["database", "database"], parseOptionalEnvString(env, "FACTORY_DATABASE_NAME"));
  setNested(out, ["database", "user"], parseOptionalEnvString(env, "FACTORY_DATABASE_USER"));
  setNested(
    out,
    ["database", "passwordSecretRef"],
    parseOptionalEnvString(env, "FACTORY_DATABASE_PASSWORD_SECRET_REF")
  );
  setNested(out, ["database", "sslMode"], parseOptionalEnvString(env, "FACTORY_DATABASE_SSL_MODE"));
  setNested(
    out,
    ["database", "poolMax"],
    parseOptionalEnvInt(env, "FACTORY_DATABASE_POOL_MAX", "database.poolMax", issues)
  );
  setNested(
    out,
    ["database", "requireLeastPrivilegeRole"],
    parseOptionalEnvBoolean(
      env,
      "FACTORY_DATABASE_REQUIRE_LEAST_PRIVILEGE_ROLE",
      "database.requireLeastPrivilegeRole",
      issues
    )
  );

  setNested(
    out,
    ["budgets", "llm", "spec_generator", "maxTokens"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_SPEC_MAX_TOKENS",
      "budgets.llm.spec_generator.maxTokens",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "llm", "spec_generator", "maxTurns"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_SPEC_MAX_TURNS",
      "budgets.llm.spec_generator.maxTurns",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "llm", "antigravity", "maxTokens"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_ANTIGRAVITY_MAX_TOKENS",
      "budgets.llm.antigravity.maxTokens",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "llm", "antigravity", "maxTurns"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_ANTIGRAVITY_MAX_TURNS",
      "budgets.llm.antigravity.maxTurns",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "llm", "antigravity", "compileRetries"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_ANTIGRAVITY_COMPILE_RETRIES",
      "budgets.llm.antigravity.compileRetries",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "llm", "codex", "maxTokens"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_CODEX_MAX_TOKENS",
      "budgets.llm.codex.maxTokens",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "llm", "codex", "maxTurns"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_CODEX_MAX_TURNS",
      "budgets.llm.codex.maxTurns",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "llm", "codex", "compileRetries"],
    parseOptionalEnvInt(
      env,
      "FACTORY_BUDGET_CODEX_COMPILE_RETRIES",
      "budgets.llm.codex.compileRetries",
      issues
    )
  );
  setNested(
    out,
    ["budgets", "errorSliceMaxBytes"],
    parseOptionalEnvInt(
      env,
      "FACTORY_ERROR_SLICE_MAX_BYTES",
      "budgets.errorSliceMaxBytes",
      issues
    )
  );

  setNested(
    out,
    ["providers", "specGenerator", "provider"],
    parseOptionalEnvString(env, "FACTORY_SPEC_PROVIDER")
  );
  setNested(
    out,
    ["providers", "specGenerator", "model"],
    parseOptionalEnvString(env, "FACTORY_SPEC_MODEL")
  );
  setNested(
    out,
    ["providers", "specGenerator", "endpoint"],
    parseOptionalEnvString(env, "FACTORY_SPEC_ENDPOINT")
  );
  setNested(
    out,
    ["providers", "specGenerator", "promptCaching"],
    parseOptionalEnvBoolean(
      env,
      "FACTORY_SPEC_PROMPT_CACHING",
      "providers.specGenerator.promptCaching",
      issues
    )
  );

  setNested(
    out,
    ["providers", "codex", "provider"],
    parseOptionalEnvString(env, "FACTORY_CODEX_PROVIDER")
  );
  setNested(
    out,
    ["providers", "codex", "model"],
    parseOptionalEnvString(env, "FACTORY_CODEX_MODEL")
  );
  setNested(
    out,
    ["providers", "codex", "endpoint"],
    parseOptionalEnvString(env, "FACTORY_CODEX_ENDPOINT")
  );
  setNested(
    out,
    ["providers", "codex", "promptCaching"],
    parseOptionalEnvBoolean(
      env,
      "FACTORY_CODEX_PROMPT_CACHING",
      "providers.codex.promptCaching",
      issues
    )
  );

  setNested(
    out,
    ["providers", "antigravity", "provider"],
    parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_PROVIDER")
  );
  setNested(
    out,
    ["providers", "antigravity", "model"],
    parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_MODEL")
  );
  setNested(
    out,
    ["providers", "antigravity", "bridgeTransport"],
    parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_BRIDGE_TRANSPORT")
  );
  setNested(
    out,
    ["providers", "antigravity", "bridgeEndpoint"],
    parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_BRIDGE_ENDPOINT")
  );
  setNested(
    out,
    ["providers", "antigravity", "bridgeCommand"],
    parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_BRIDGE_COMMAND") ??
      parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_BRIDGE_CMD")
  );
  setNested(
    out,
    ["providers", "antigravity", "bridgeRoot"],
    parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_BRIDGE_ROOT")
  );
  setNested(
    out,
    ["providers", "antigravity", "modelPriority"],
    parseOptionalEnvList(env, "FACTORY_ANTIGRAVITY_MODEL_PRIORITY")
  );
  setNested(
    out,
    ["providers", "antigravity", "modelCooldownSeconds"],
    parseOptionalEnvInt(
      env,
      "FACTORY_ANTIGRAVITY_MODEL_COOLDOWN_SECONDS",
      "providers.antigravity.modelCooldownSeconds",
      issues
    )
  );
  setNested(
    out,
    ["providers", "antigravity", "modelMaxRetries"],
    parseOptionalEnvInt(
      env,
      "FACTORY_ANTIGRAVITY_MODEL_MAX_RETRIES",
      "providers.antigravity.modelMaxRetries",
      issues
    )
  );
  setNested(
    out,
    ["providers", "antigravity", "agyBinary"],
    parseOptionalEnvString(env, "FACTORY_ANTIGRAVITY_BINARY") ??
      parseOptionalEnvString(env, "AGY_BINARY")
  );
  setNested(
    out,
    ["providers", "antigravity", "toolTimeoutMs"],
    parseOptionalEnvInt(
      env,
      "FACTORY_ANTIGRAVITY_TOOL_TIMEOUT_MS",
      "providers.antigravity.toolTimeoutMs",
      issues
    )
  );
  setNested(
    out,
    ["providers", "antigravity", "promptCaching"],
    parseOptionalEnvBoolean(
      env,
      "FACTORY_ANTIGRAVITY_PROMPT_CACHING",
      "providers.antigravity.promptCaching",
      issues
    )
  );

  setNested(
    out,
    ["assets", "localPackRoots"],
    parseOptionalEnvList(env, "FACTORY_ASSETS_LOCAL_PACK_ROOTS")
  );
  setNested(
    out,
    ["assets", "cacheRoot"],
    parseOptionalEnvString(env, "FACTORY_ASSETS_CACHE_ROOT")
  );
  setNested(
    out,
    ["multiProject", "configPath"],
    parseOptionalEnvString(env, "FACTORY_MULTI_PROJECT_CONFIG_PATH")
  );
  setNested(
    out,
    ["multiProject", "globalMaxConcurrency"],
    parseOptionalEnvInt(
      env,
      "FACTORY_GLOBAL_MAX_CONCURRENCY",
      "multiProject.globalMaxConcurrency",
      issues
    )
  );

  setNested(
    out,
    ["toolAllowlists", "spec_generator"],
    parseOptionalEnvList(env, "FACTORY_TOOLS_SPEC_GENERATOR")
  );
  setNested(
    out,
    ["toolAllowlists", "antigravity"],
    parseOptionalEnvList(env, "FACTORY_TOOLS_ANTIGRAVITY")
  );
  setNested(out, ["toolAllowlists", "codex"], parseOptionalEnvList(env, "FACTORY_TOOLS_CODEX"));
  setNested(
    out,
    ["toolAllowlists", "asset_script"],
    parseOptionalEnvList(env, "FACTORY_TOOLS_ASSET_SCRIPT")
  );
  setNested(
    out,
    ["toolAllowlists", "deniedTools"],
    parseOptionalEnvList(env, "FACTORY_TOOLS_DENIED")
  );

  setNested(
    out,
    ["reviewGate", "mode"],
    parseOptionalEnvString(env, "FACTORY_REVIEW_GATE_MODE")
  );

  setNested(
    out,
    ["signing", "android", "uploadCertSha256"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_UPLOAD_CERT_SHA256")
  );
  setNested(
    out,
    ["signing", "android", "uploadCertPath"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_UPLOAD_CERT_PATH")
  );
  setNested(
    out,
    ["signing", "android", "releaseCertSha256"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_RELEASE_CERT_SHA256")
  );
  setNested(
    out,
    ["signing", "android", "releaseCertPath"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_RELEASE_CERT_PATH")
  );
  setNested(
    out,
    ["signing", "android", "playAppSigningCertSha256"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_PLAY_APP_SIGNING_CERT_SHA256")
  );
  setNested(
    out,
    ["signing", "android", "allowedDebugCertSha256s"],
    parseOptionalEnvList(env, "FACTORY_ANDROID_ALLOWED_DEBUG_CERT_SHA256S")
  );
  setNested(
    out,
    ["signing", "android", "aabSignatureAlgorithm"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_AAB_SIGNATURE_ALGORITHM")
  );
  setNested(
    out,
    ["signing", "android", "zipalignPath"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_ZIPALIGN_PATH")
  );
  setNested(
    out,
    ["signing", "android", "apksignerPath"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_APKSIGNER_PATH")
  );
  setNested(
    out,
    ["signing", "android", "jarsignerPath"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_JARSIGNER_PATH")
  );
  setNested(
    out,
    ["signing", "android", "keytoolPath"],
    parseOptionalEnvString(env, "FACTORY_ANDROID_KEYTOOL_PATH")
  );

  return out;
}

function mergeLayers(
  layers: readonly { source: ConfigValueSource; data: PlainObject | undefined }[]
): { merged: PlainObject; sources: Record<string, ConfigValueSource> } {
  const merged: PlainObject = {};
  const sources: Record<string, ConfigValueSource> = {};

  const apply = (
    target: PlainObject,
    incoming: PlainObject,
    source: ConfigValueSource,
    prefix: string
  ): void => {
    for (const [key, value] of Object.entries(incoming)) {
      if (value === undefined) {
        continue;
      }
      const path = prefix ? `${prefix}.${key}` : key;
      const existing = target[key];
      if (isPlainObject(value) && !key.endsWith("SecretRef")) {
        const nextTarget: PlainObject = isPlainObject(existing) ? existing : {};
        target[key] = nextTarget;
        apply(nextTarget, value, source, path);
      } else {
        target[key] = value;
        sources[path] = source;
      }
    }
  };

  for (const layer of layers) {
    if (layer.data !== undefined) {
      apply(merged, layer.data, layer.source, "");
    }
  }

  return { merged, sources };
}

function readOptionalString(
  obj: PlainObject | undefined,
  key: string,
  path: string,
  issues: ConfigIssue[]
): string | undefined {
  if (obj === undefined || obj[key] === undefined || obj[key] === null) {
    return undefined;
  }
  const value = obj[key];
  if (typeof value !== "string") {
    issues.push(
      createIssue("CFG_INVALID_TYPE", path, "global", `Expected "${path}" to be a string.`)
    );
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    issues.push(
      createIssue("CFG_INVALID_VALUE", path, "global", `"${path}" cannot be an empty string.`)
    );
    return undefined;
  }
  return trimmed;
}

function readOptionalEnum<T extends string>(
  obj: PlainObject | undefined,
  key: string,
  fieldPath: string,
  allowedValues: readonly T[],
  issues: ConfigIssue[]
): T | undefined {
  const raw = readOptionalString(obj, key, fieldPath, issues);
  if (raw === undefined) {
    return undefined;
  }
  if (!allowedValues.includes(raw as T)) {
    issues.push(
      createIssue(
        "CFG_INVALID_VALUE",
        fieldPath,
        "global",
        `${fieldPath} must be one of [${allowedValues.join(", ")}] (received "${raw}").`
      )
    );
    return undefined;
  }
  return raw as T;
}

function readOptionalPositiveInt(
  obj: PlainObject | undefined,
  key: string,
  path: string,
  issues: ConfigIssue[]
): number | undefined {
  if (obj === undefined || obj[key] === undefined || obj[key] === null) {
    return undefined;
  }
  const value = obj[key];
  if (!isPositiveInteger(value)) {
    issues.push(
      createIssue(
        "CFG_INVALID_VALUE",
        path,
        "global",
        `Expected "${path}" to be a positive integer.`
      )
    );
    return undefined;
  }
  return value;
}

function readOptionalNonNegativeInt(
  obj: PlainObject | undefined,
  key: string,
  path: string,
  issues: ConfigIssue[],
  maxValue?: number
): number | undefined {
  if (obj === undefined || obj[key] === undefined || obj[key] === null) {
    return undefined;
  }
  const value = obj[key];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    (maxValue !== undefined && value > maxValue)
  ) {
    issues.push(
      createIssue(
        "CFG_INVALID_VALUE",
        path,
        "global",
        maxValue !== undefined
          ? `Expected "${path}" to be an integer between 0 and ${maxValue}.`
          : `Expected "${path}" to be a non-negative integer.`
      )
    );
    return undefined;
  }
  return value;
}

function readOptionalStringArray(
  obj: PlainObject | undefined,
  key: string,
  path: string,
  issues: ConfigIssue[]
): readonly string[] | undefined {
  if (obj === undefined || obj[key] === undefined || obj[key] === null) {
    return undefined;
  }
  const raw = obj[key];
  if (!Array.isArray(raw)) {
    issues.push(
      createIssue("CFG_INVALID_TYPE", path, "global", `Expected "${path}" to be an array of strings.`)
    );
    return undefined;
  }
  const result: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      issues.push(
        createIssue(
          "CFG_INVALID_VALUE",
          `${path}[${i}]`,
          "global",
          `Expected "${path}[${i}]" to be a non-empty string.`
        )
      );
      continue;
    }
    result.push(item.trim());
  }
  return result;
}

function readOptionalBoolean(
  obj: PlainObject | undefined,
  key: string,
  path: string,
  defaultValue: boolean,
  issues: ConfigIssue[]
): boolean {
  if (obj === undefined || obj[key] === undefined || obj[key] === null) {
    return defaultValue;
  }
  const value = obj[key];
  if (typeof value !== "boolean") {
    issues.push(
      createIssue("CFG_INVALID_TYPE", path, "global", `Expected "${path}" to be a boolean.`)
    );
    return defaultValue;
  }
  return value;
}

function readOptionalSecretRef(
  obj: PlainObject | undefined,
  key: string,
  path: string,
  issues: ConfigIssue[]
): SecretRef | undefined {
  if (obj === undefined || obj[key] === undefined || obj[key] === null) {
    return undefined;
  }
  const parsed = parseSecretRef(obj[key], path, "global");
  if (parsed.issue !== undefined) {
    issues.push(parsed.issue);
    return undefined;
  }
  return parsed.ref;
}

function readSectionObject(
  root: PlainObject,
  key: string,
  issues: ConfigIssue[]
): PlainObject | undefined {
  const value = root[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    issues.push(
      createIssue("CFG_INVALID_TYPE", key, "global", `Section "${key}" must be a YAML mapping/object.`)
    );
    return undefined;
  }
  const allowed = ALLOWED_SECTION_KEYS[key];
  if (allowed !== undefined) {
    checkUnknownKeys(value, allowed, key, issues);
  }
  return value;
}

function parseLlmBudgetSection(
  raw: unknown,
  handler: "spec_generator" | "antigravity" | "codex",
  issues: ConfigIssue[]
): LlmHandlerBudgetConfig {
  const basePath = `budgets.llm.${handler}`;
  if (raw === undefined || raw === null) {
    return { maxTokens: undefined, maxTurns: undefined, compileRetries: undefined };
  }
  if (!isPlainObject(raw)) {
    issues.push(
      createIssue("CFG_INVALID_TYPE", basePath, "global", `${basePath} must be an object.`)
    );
    return { maxTokens: undefined, maxTurns: undefined, compileRetries: undefined };
  }

  checkUnknownKeys(raw, new Set(["maxTokens", "maxTurns", "compileRetries"]), basePath, issues);

  let maxTokens: number | undefined;
  if (raw["maxTokens"] !== undefined && raw["maxTokens"] !== null) {
    if (!isPositiveInteger(raw["maxTokens"])) {
      issues.push(
        createIssue(
          "CFG_INVALID_LLM_BUDGET",
          `${basePath}.maxTokens`,
          "global",
          `${basePath}.maxTokens must be a positive integer (never 0 or negative for LLM handlers).`
        )
      );
    } else {
      maxTokens = raw["maxTokens"];
    }
  }

  let maxTurns: number | undefined;
  if (raw["maxTurns"] !== undefined && raw["maxTurns"] !== null) {
    if (!isPositiveInteger(raw["maxTurns"])) {
      issues.push(
        createIssue(
          "CFG_INVALID_LLM_BUDGET",
          `${basePath}.maxTurns`,
          "global",
          `${basePath}.maxTurns must be a positive integer (never 0 or negative for LLM handlers).`
        )
      );
    } else {
      maxTurns = raw["maxTurns"];
    }
  }

  let compileRetries: number | undefined;
  if (raw["compileRetries"] !== undefined && raw["compileRetries"] !== null) {
    const retries = raw["compileRetries"];
    if (handler === "spec_generator") {
      if (retries !== 0) {
        issues.push(
          createIssue(
            "CFG_INVALID_COMPILE_RETRIES",
            `${basePath}.compileRetries`,
            "global",
            'budgets.llm.spec_generator.compileRetries must be 0 or omitted.'
          )
        );
      } else {
        compileRetries = 0;
      }
    } else if (retries !== 1 && retries !== 2) {
      issues.push(
        createIssue(
          "CFG_INVALID_COMPILE_RETRIES",
          `${basePath}.compileRetries`,
          "global",
          `${basePath}.compileRetries allows only 1 or 2 for LLM compile-retry policy (ADR-09).`
        )
      );
    } else {
      compileRetries = retries;
    }
  }

  return { maxTokens, maxTurns, compileRetries };
}

function loadYamlConfigFile(
  configPath: string,
  issues: ConfigIssue[]
): PlainObject | undefined {
  const resolved = resolve(configPath);
  if (!existsSync(resolved)) {
    issues.push(
      createIssue(
        "CFG_FILE_NOT_FOUND",
        "configPath",
        "global",
        `Configuration file not found at "${resolved}".`
      )
    );
    return undefined;
  }

  let rawText: string;
  try {
    rawText = readFileSync(resolved, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown read error";
    issues.push(
      createIssue(
        "CFG_FILE_READ_FAILED",
        "configPath",
        "global",
        `Failed to read configuration file "${resolved}": ${detail}`
      )
    );
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid YAML";
    issues.push(
      createIssue(
        "CFG_YAML_PARSE_ERROR",
        "configPath",
        "global",
        `Failed to parse YAML in "${resolved}": ${detail}`
      )
    );
    return undefined;
  }

  if (parsed === null || parsed === undefined) {
    return {};
  }

  if (!isPlainObject(parsed)) {
    issues.push(
      createIssue(
        "CFG_YAML_PARSE_ERROR",
        "configPath",
        "global",
        `Root of "${resolved}" must be a YAML mapping/object.`
      )
    );
    return undefined;
  }

  return parsed;
}

function secretRefKeyEqual(a: SecretRef | undefined, b: SecretRef | undefined): boolean {
  return a !== undefined && b !== undefined && a.source === b.source && a.key === b.key;
}

function validateStageRequirements(
  config: FactoryConfig,
  stages: readonly ConfigValidationStage[],
  secretStores: SecretStoreRegistry,
  verifyRequiredSecrets: boolean,
  databaseRoleProfile: DatabaseRoleProfile,
  issues: ConfigIssue[]
): void {
  const checkSecret = (
    ref: SecretRef | undefined,
    path: string,
    stage: ConfigValidationStage,
    description: string
  ): void => {
    if (ref === undefined) {
      issues.push(
        createIssue(
          "CFG_MISSING_REQUIRED",
          path,
          stage,
          `Missing required ${description} SecretRef for stage "${stage}".`
        )
      );
      return;
    }
    if (verifyRequiredSecrets) {
      const resolved = secretStores.resolve(ref, path, stage);
      if (resolved.issue !== undefined) {
        issues.push(resolved.issue);
      }
    }
  };

  for (const stage of stages) {
    switch (stage) {
      case "global":
        break;

      case "control_plane_db": {
        const dbCfg = config.database;
        const hasRuntimeUrlRef = dbCfg.urlSecretRef !== undefined;
        const hasMigrationUrlRef = dbCfg.migrationUrlSecretRef !== undefined;
        const hasReadOnlyUrlRef = dbCfg.readOnlyUrlSecretRef !== undefined;
        const hasDiscrete =
          dbCfg.host !== undefined ||
          dbCfg.database !== undefined ||
          dbCfg.user !== undefined ||
          dbCfg.passwordSecretRef !== undefined;

        // Enforce strict profile separation when requireLeastPrivilegeRole=true (DB-HARDEN-01).
        if (dbCfg.requireLeastPrivilegeRole) {
          if (!hasMigrationUrlRef) {
            issues.push(
              createIssue(
                "CFG_MISSING_REQUIRED",
                "database.migrationUrlSecretRef",
                stage,
                'database.requireLeastPrivilegeRole=true requires a dedicated "database.migrationUrlSecretRef" separated from runtime and readonly credentials.'
              )
            );
          }
          if (!hasReadOnlyUrlRef) {
            issues.push(
              createIssue(
                "CFG_MISSING_REQUIRED",
                "database.readOnlyUrlSecretRef",
                stage,
                'database.requireLeastPrivilegeRole=true requires a dedicated "database.readOnlyUrlSecretRef" separated from runtime and migrator credentials.'
              )
            );
          }
          if (!hasRuntimeUrlRef && !hasDiscrete) {
            issues.push(
              createIssue(
                "CFG_MISSING_REQUIRED",
                "database.urlSecretRef",
                stage,
                'database.requireLeastPrivilegeRole=true requires dedicated runtime credentials ("database.urlSecretRef" or discrete host/port/database/user/passwordSecretRef).'
              )
            );
          }
          if (secretRefKeyEqual(dbCfg.urlSecretRef, dbCfg.migrationUrlSecretRef)) {
            issues.push(
              createIssue(
                "CFG_INVALID_VALUE",
                "database.migrationUrlSecretRef",
                stage,
                "database.migrationUrlSecretRef must not reuse database.urlSecretRef when requireLeastPrivilegeRole=true."
              )
            );
          }
          if (secretRefKeyEqual(dbCfg.urlSecretRef, dbCfg.readOnlyUrlSecretRef)) {
            issues.push(
              createIssue(
                "CFG_INVALID_VALUE",
                "database.readOnlyUrlSecretRef",
                stage,
                "database.readOnlyUrlSecretRef must not reuse database.urlSecretRef when requireLeastPrivilegeRole=true."
              )
            );
          }
          if (secretRefKeyEqual(dbCfg.migrationUrlSecretRef, dbCfg.readOnlyUrlSecretRef)) {
            issues.push(
              createIssue(
                "CFG_INVALID_VALUE",
                "database.readOnlyUrlSecretRef",
                stage,
                "database.readOnlyUrlSecretRef must not reuse database.migrationUrlSecretRef when requireLeastPrivilegeRole=true."
              )
            );
          }
        }

        const validateRuntimeFallback = (): void => {
          if (!hasRuntimeUrlRef && !hasDiscrete) {
            issues.push(
              createIssue(
                "CFG_MISSING_REQUIRED",
                "database.urlSecretRef",
                stage,
                'Configure either "database.urlSecretRef" or discrete PostgreSQL settings (host, port, database, user, passwordSecretRef).'
              )
            );
          } else if (hasRuntimeUrlRef) {
            checkSecret(
              dbCfg.urlSecretRef,
              "database.urlSecretRef",
              stage,
              "PostgreSQL runtime connection URL"
            );
          } else {
            const hostIssue = validateRequiredNonPlaceholderString(
              dbCfg.host,
              "database.host",
              stage,
              "PostgreSQL host"
            );
            if (hostIssue !== undefined) issues.push(hostIssue);

            if (dbCfg.port === undefined) {
              issues.push(
                createIssue(
                  "CFG_MISSING_REQUIRED",
                  "database.port",
                  stage,
                  "Missing required PostgreSQL port."
                )
              );
            }

            const dbIssue = validateRequiredNonPlaceholderString(
              dbCfg.database,
              "database.database",
              stage,
              "PostgreSQL database name"
            );
            if (dbIssue !== undefined) issues.push(dbIssue);

            const userIssue = validateRequiredNonPlaceholderString(
              dbCfg.user,
              "database.user",
              stage,
              "PostgreSQL user"
            );
            if (userIssue !== undefined) issues.push(userIssue);

            checkSecret(
              dbCfg.passwordSecretRef,
              "database.passwordSecretRef",
              stage,
              "PostgreSQL password"
            );
          }
        };

        // Resolve ONLY the requested role profile's credential so runtime/readonly hosts
        // never need higher-privileged credentials present in their environment.
        if (databaseRoleProfile === "migrator") {
          if (hasMigrationUrlRef) {
            checkSecret(
              dbCfg.migrationUrlSecretRef,
              "database.migrationUrlSecretRef",
              stage,
              "PostgreSQL migrator connection URL"
            );
          } else if (!dbCfg.requireLeastPrivilegeRole) {
            validateRuntimeFallback();
          }
        } else if (databaseRoleProfile === "readonly") {
          if (hasReadOnlyUrlRef) {
            checkSecret(
              dbCfg.readOnlyUrlSecretRef,
              "database.readOnlyUrlSecretRef",
              stage,
              "PostgreSQL read-only connection URL"
            );
          } else if (!dbCfg.requireLeastPrivilegeRole) {
            validateRuntimeFallback();
          }
        } else {
          // "runtime" profile NEVER falls back to migrationUrlSecretRef.
          validateRuntimeFallback();
        }
        break;
      }

      case "worktree": {
        const checks = [
          validateRequiredNonPlaceholderString(
            config.paths.factoryRepoRoot,
            "paths.factoryRepoRoot",
            stage,
            "factory repository root path"
          ),
          validateRequiredNonPlaceholderString(
            config.paths.worktreesRoot,
            "paths.worktreesRoot",
            stage,
            "fixed Git worktrees root directory"
          ),
          validateRequiredNonPlaceholderString(
            config.paths.gitBaseBranch,
            "paths.gitBaseBranch",
            stage,
            "Git base branch name"
          )
        ];
        for (const issue of checks) {
          if (issue !== undefined) issues.push(issue);
        }
        break;
      }

      case "unity_cli": {
        const checks = [
          validateRequiredNonPlaceholderString(
            config.paths.unityProjectPath,
            "paths.unityProjectPath",
            stage,
            "Unity project path"
          ),
          validateRequiredNonPlaceholderString(
            config.unity.executablePath,
            "unity.executablePath",
            stage,
            "Unity.exe executable path"
          ),
          validateRequiredNonPlaceholderString(
            config.unity.editorVersion,
            "unity.editorVersion",
            stage,
            "pinned Unity Editor version"
          )
        ];
        for (const issue of checks) {
          if (issue !== undefined) issues.push(issue);
        }
        if (config.unity.batchmodeTimeoutMs === undefined) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              "unity.batchmodeTimeoutMs",
              stage,
              "Missing required positive integer unity.batchmodeTimeoutMs for Unity CLI execution."
            )
          );
        }
        break;
      }

      case "spec_generator": {
        const providerIssue = validateRequiredNonPlaceholderString(
          config.providers.specGenerator.provider,
          "providers.specGenerator.provider",
          stage,
          "Spec Generator provider ID"
        );
        if (providerIssue !== undefined) issues.push(providerIssue);

        const modelIssue = validateRequiredNonPlaceholderString(
          config.providers.specGenerator.model,
          "providers.specGenerator.model",
          stage,
          "Spec Generator model ID"
        );
        if (modelIssue !== undefined) issues.push(modelIssue);

        checkSecret(
          config.providers.specGenerator.apiKeySecretRef,
          "providers.specGenerator.apiKeySecretRef",
          stage,
          "Spec Generator API key"
        );

        issues.push(
          ...validateTaskBudgetForReady(
            {
              handler: "spec_generator",
              maxTokens: config.budgets.llm.spec_generator.maxTokens,
              maxTurns: config.budgets.llm.spec_generator.maxTurns,
              compileRetries: config.budgets.llm.spec_generator.compileRetries ?? 0
            },
            "budgets.llm.spec_generator",
            stage
          )
        );

        if (config.toolAllowlists.spec_generator.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              "toolAllowlists.spec_generator",
              stage,
              "Configure an explicit non-empty toolAllowlists.spec_generator list before running Spec Generator."
            )
          );
        }
        break;
      }

      case "worker_codex": {
        const providerIssue = validateRequiredNonPlaceholderString(
          config.providers.codex.provider,
          "providers.codex.provider",
          stage,
          "Codex provider ID"
        );
        if (providerIssue !== undefined) issues.push(providerIssue);

        const modelIssue = validateRequiredNonPlaceholderString(
          config.providers.codex.model,
          "providers.codex.model",
          stage,
          "Codex model ID"
        );
        if (modelIssue !== undefined) issues.push(modelIssue);

        checkSecret(
          config.providers.codex.apiKeySecretRef,
          "providers.codex.apiKeySecretRef",
          stage,
          "Codex API key"
        );

        issues.push(
          ...validateTaskBudgetForReady(
            {
              handler: "codex",
              maxTokens: config.budgets.llm.codex.maxTokens,
              maxTurns: config.budgets.llm.codex.maxTurns,
              compileRetries: config.budgets.llm.codex.compileRetries
            },
            "budgets.llm.codex",
            stage
          )
        );

        if (config.budgets.errorSliceMaxBytes === undefined) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              "budgets.errorSliceMaxBytes",
              stage,
              "Missing required positive integer budgets.errorSliceMaxBytes (never send full build logs to an LLM)."
            )
          );
        }

        if (config.toolAllowlists.codex.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              "toolAllowlists.codex",
              stage,
              "Configure an explicit non-empty toolAllowlists.codex list before running Codex worker tasks."
            )
          );
        }
        break;
      }

      case "worker_antigravity": {
        const providerIssue = validateRequiredNonPlaceholderString(
          config.providers.antigravity.provider,
          "providers.antigravity.provider",
          stage,
          "Antigravity provider ID"
        );
        if (providerIssue !== undefined) issues.push(providerIssue);

        const modelIssue = validateRequiredNonPlaceholderString(
          config.providers.antigravity.model,
          "providers.antigravity.model",
          stage,
          "Antigravity model ID"
        );
        if (modelIssue !== undefined) issues.push(modelIssue);

        if (config.providers.antigravity.bridgeTransport === undefined) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              "providers.antigravity.bridgeTransport",
              stage,
              'Missing required providers.antigravity.bridgeTransport ("stdio" | "http" | "sse").'
            )
          );
        } else if (config.providers.antigravity.bridgeTransport === "stdio") {
          const cmdIssue = validateRequiredNonPlaceholderString(
            config.providers.antigravity.bridgeCommand,
            "providers.antigravity.bridgeCommand",
            stage,
            "Antigravity stdio MCP bridge executable/command"
          );
          if (cmdIssue !== undefined) issues.push(cmdIssue);
        } else if (
          config.providers.antigravity.bridgeTransport === "http" ||
          config.providers.antigravity.bridgeTransport === "sse"
        ) {
          const endpointIssue = validateRequiredNonPlaceholderString(
            config.providers.antigravity.bridgeEndpoint,
            "providers.antigravity.bridgeEndpoint",
            stage,
            "Antigravity MCP bridge endpoint"
          );
          if (endpointIssue !== undefined) issues.push(endpointIssue);
        }

        if (config.providers.antigravity.authTokenSecretRef !== undefined) {
          checkSecret(
            config.providers.antigravity.authTokenSecretRef,
            "providers.antigravity.authTokenSecretRef",
            stage,
            "Antigravity bridge auth token"
          );
        }

        issues.push(
          ...validateTaskBudgetForReady(
            {
              handler: "antigravity",
              maxTokens: config.budgets.llm.antigravity.maxTokens,
              maxTurns: config.budgets.llm.antigravity.maxTurns,
              compileRetries: config.budgets.llm.antigravity.compileRetries
            },
            "budgets.llm.antigravity",
            stage
          )
        );

        if (config.budgets.errorSliceMaxBytes === undefined) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              "budgets.errorSliceMaxBytes",
              stage,
              "Missing required positive integer budgets.errorSliceMaxBytes (never send full build logs to an LLM)."
            )
          );
        }

        if (config.toolAllowlists.antigravity.length === 0) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              "toolAllowlists.antigravity",
              stage,
              "Configure an explicit non-empty toolAllowlists.antigravity list before running Antigravity worker tasks."
            )
          );
        }
        break;
      }

      case "release_sign": {
        if (config.unity.targetPlatform === "android") {
          checkSecret(
            config.signing.android.keystorePathSecretRef,
            "signing.android.keystorePathSecretRef",
            stage,
            "Android release keystore path"
          );
          checkSecret(
            config.signing.android.keystorePasswordSecretRef,
            "signing.android.keystorePasswordSecretRef",
            stage,
            "Android release keystore password"
          );
          checkSecret(
            config.signing.android.keyAliasSecretRef,
            "signing.android.keyAliasSecretRef",
            stage,
            "Android release key alias"
          );
          checkSecret(
            config.signing.android.keyPasswordSecretRef,
            "signing.android.keyPasswordSecretRef",
            stage,
            "Android release key password"
          );
          const hasTrustedExpectedCert =
            config.signing.android.uploadCertSha256 !== undefined ||
            config.signing.android.uploadCertPath !== undefined ||
            config.signing.android.releaseCertSha256 !== undefined ||
            config.signing.android.releaseCertPath !== undefined;
          if (!hasTrustedExpectedCert) {
            issues.push(
              createIssue(
                "CFG_MISSING_REQUIRED",
                "signing.android.uploadCertSha256",
                stage,
                "Configure an independently trusted signing certificate reference (signing.android.uploadCertSha256 / uploadCertPath for Google Play AAB uploads, and/or releaseCertSha256 / releaseCertPath for direct APK releases)."
              )
            );
          }
        }
        break;
      }
    }
  }
}

export function loadFactoryConfig(options: LoadFactoryConfigOptions = {}): LoadedFactoryConfig {
  const env = options.env ?? process.env;
  const issues: ConfigIssue[] = [];

  const requestedStages: ConfigValidationStage[] = ["global"];
  if (options.stages !== undefined) {
    for (const stage of options.stages) {
      if (stage === "release_sign" && !requestedStages.includes("unity_cli")) {
        requestedStages.push("unity_cli");
      }
      if (!requestedStages.includes(stage)) {
        requestedStages.push(stage);
      }
    }
  }

  const effectiveConfigPath =
    options.configPath ?? parseOptionalEnvString(env, "FACTORY_CONFIG_PATH");

  let fileData: PlainObject | undefined;
  if (effectiveConfigPath !== undefined) {
    fileData = loadYamlConfigFile(effectiveConfigPath, issues);
  }

  if (fileData !== undefined) {
    issues.push(...detectInlineSecretIssues(fileData, "", "global"));
    checkUnknownKeys(fileData, ALLOWED_ROOT_KEYS, "", issues);
  }

  const envData = buildEnvLayer(env, issues);

  let overrideData: PlainObject | undefined;
  if (options.overrides !== undefined) {
    overrideData = options.overrides as PlainObject;
    issues.push(...detectInlineSecretIssues(overrideData, "", "global"));
    checkUnknownKeys(overrideData, ALLOWED_ROOT_KEYS, "", issues);
  }

  const { merged, sources } = mergeLayers([
    { source: "file", data: fileData },
    { source: "env", data: envData },
    { source: "override", data: overrideData }
  ]);

  if (
    merged["schemaVersion"] !== undefined &&
    merged["schemaVersion"] !== CONFIG_SCHEMA_VERSION
  ) {
    issues.push(
      createIssue(
        "CFG_UNSUPPORTED_SCHEMA_VERSION",
        "schemaVersion",
        "global",
        `Unsupported schemaVersion ${JSON.stringify(merged["schemaVersion"])}; expected "${CONFIG_SCHEMA_VERSION}".`
      )
    );
  }
  if (sources["schemaVersion"] === undefined) {
    sources["schemaVersion"] = "working_default";
  }

  const pathsObj = readSectionObject(merged, "paths", issues);
  const unityObj = readSectionObject(merged, "unity", issues);
  const databaseObj = readSectionObject(merged, "database", issues);
  const budgetsObj = readSectionObject(merged, "budgets", issues);
  const routingObj = readSectionObject(merged, "routing", issues);
  const providersObj = readSectionObject(merged, "providers", issues);
  const toolAllowlistsObj = readSectionObject(merged, "toolAllowlists", issues);
  const reviewGateObj = readSectionObject(merged, "reviewGate", issues);
  const signingObj = readSectionObject(merged, "signing", issues);
  const assetsObj = readSectionObject(merged, "assets", issues);
  const multiProjectObj = readSectionObject(merged, "multiProject", issues);

  // Paths
  const mvpConcurrencyRaw = pathsObj?.["mvpConcurrency"];
  let mvpConcurrency = 1;
  if (mvpConcurrencyRaw !== undefined && mvpConcurrencyRaw !== null) {
    if (mvpConcurrencyRaw !== 1 && mvpConcurrencyRaw !== 2) {
      issues.push(
        createIssue(
          "CFG_INVALID_VALUE",
          "paths.mvpConcurrency",
          "global",
          "paths.mvpConcurrency must be 1 (MVP working default) or 2 (max fixed worktree slots per ADR-07)."
        )
      );
    } else {
      mvpConcurrency = mvpConcurrencyRaw;
    }
  } else {
    sources["paths.mvpConcurrency"] = "working_default";
  }

  const gitFeatureBranchPattern =
    readOptionalString(
      pathsObj,
      "gitFeatureBranchPattern",
      "paths.gitFeatureBranchPattern",
      issues
    ) ?? "feat/<feature-id>";
  if (sources["paths.gitFeatureBranchPattern"] === undefined) {
    sources["paths.gitFeatureBranchPattern"] = "working_default";
  }

  // Unity
  let targetPlatform: TargetPlatform = "android";
  const rawPlatform = unityObj?.["targetPlatform"];
  if (rawPlatform !== undefined && rawPlatform !== null) {
    if (
      typeof rawPlatform !== "string" ||
      !(TARGET_PLATFORMS as readonly string[]).includes(rawPlatform)
    ) {
      issues.push(
        createIssue(
          "CFG_INVALID_VALUE",
          "unity.targetPlatform",
          "global",
          `unity.targetPlatform must be one of: ${TARGET_PLATFORMS.join(", ")}.`
        )
      );
    } else {
      targetPlatform = rawPlatform as TargetPlatform;
    }
  } else {
    sources["unity.targetPlatform"] = "working_default";
  }

  // Database
  let dbPort: number | undefined;
  if (databaseObj?.["port"] !== undefined && databaseObj["port"] !== null) {
    const rawPort = databaseObj["port"];
    if (!isPositiveInteger(rawPort) || rawPort > 65535) {
      issues.push(
        createIssue(
          "CFG_INVALID_VALUE",
          "database.port",
          "global",
          "database.port must be an integer between 1 and 65535."
        )
      );
    } else {
      dbPort = rawPort;
    }
  }

  let sslMode: "disable" | "prefer" | "require" | undefined;
  if (databaseObj?.["sslMode"] !== undefined && databaseObj["sslMode"] !== null) {
    const rawSsl = databaseObj["sslMode"];
    if (
      typeof rawSsl !== "string" ||
      !(ALLOWED_SSL_MODES as readonly string[]).includes(rawSsl)
    ) {
      issues.push(
        createIssue(
          "CFG_INVALID_VALUE",
          "database.sslMode",
          "global",
          `database.sslMode must be one of: ${ALLOWED_SSL_MODES.join(", ")}.`
        )
      );
    } else {
      sslMode = rawSsl as "disable" | "prefer" | "require";
    }
  }

  // Budgets
  if (budgetsObj?.["deterministic"] !== undefined && budgetsObj["deterministic"] !== null) {
    const det = budgetsObj["deterministic"];
    if (!isPlainObject(det)) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          "budgets.deterministic",
          "global",
          "budgets.deterministic must be an object."
        )
      );
    } else {
      checkUnknownKeys(
        det,
        new Set(["maxTokens", "maxTurns", "compileRetries"]),
        "budgets.deterministic",
        issues
      );
      issues.push(
        ...validateTaskBudgetForReady(
          {
            handler: "asset_script",
            maxTokens: det["maxTokens"] ?? 0,
            maxTurns: det["maxTurns"] ?? 0,
            compileRetries: det["compileRetries"] ?? 0
          },
          "budgets.deterministic",
          "global"
        )
      );
    }
  } else {
    sources["budgets.deterministic"] = "working_default";
  }

  const llmBudgetsObj = budgetsObj?.["llm"];
  let llmBudgetsPlain: PlainObject | undefined;
  if (llmBudgetsObj !== undefined && llmBudgetsObj !== null) {
    if (!isPlainObject(llmBudgetsObj)) {
      issues.push(
        createIssue("CFG_INVALID_TYPE", "budgets.llm", "global", "budgets.llm must be an object.")
      );
    } else {
      checkUnknownKeys(
        llmBudgetsObj,
        new Set(["spec_generator", "antigravity", "codex"]),
        "budgets.llm",
        issues
      );
      llmBudgetsPlain = llmBudgetsObj;
    }
  }

  const specBudget = parseLlmBudgetSection(llmBudgetsPlain?.["spec_generator"], "spec_generator", issues);
  const antigravityBudget = parseLlmBudgetSection(llmBudgetsPlain?.["antigravity"], "antigravity", issues);
  const codexBudget = parseLlmBudgetSection(llmBudgetsPlain?.["codex"], "codex", issues);

  // Routing
  const routingResult = validateRoutingPolicyInput(routingObj, "global");
  issues.push(...routingResult.issues);
  if (routingObj === undefined) {
    sources["routing"] = "working_default";
  }

  // Providers (no hard-coded model names or providers)
  const readProviderObj = (key: string, allowed: readonly string[]): PlainObject | undefined => {
    const raw = providersObj?.[key];
    if (raw === undefined || raw === null) {
      return undefined;
    }
    if (!isPlainObject(raw)) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          `providers.${key}`,
          "global",
          `providers.${key} must be an object.`
        )
      );
      return undefined;
    }
    checkUnknownKeys(raw, new Set(allowed), `providers.${key}`, issues);
    return raw;
  };

  const specProviderObj = readProviderObj("specGenerator", [
    "provider",
    "model",
    "endpoint",
    "apiKeySecretRef",
    "promptCaching"
  ]);
  const codexProviderObj = readProviderObj("codex", [
    "provider",
    "model",
    "endpoint",
    "apiKeySecretRef",
    "promptCaching"
  ]);
  const antigravityProviderObj = readProviderObj("antigravity", [
    "provider",
    "model",
    "bridgeTransport",
    "bridgeEndpoint",
    "bridgeCommand",
    "bridgeArgs",
    "bridgeRoot",
    "modelPriority",
    "modelCooldownSeconds",
    "modelMaxRetries",
    "agyBinary",
    "toolTimeoutMs",
    "authTokenSecretRef",
    "promptCaching"
  ]);

  let bridgeTransport: BridgeTransport | undefined;
  const rawTransport = antigravityProviderObj?.["bridgeTransport"];
  if (rawTransport !== undefined && rawTransport !== null) {
    if (
      typeof rawTransport !== "string" ||
      !(BRIDGE_TRANSPORTS as readonly string[]).includes(rawTransport)
    ) {
      issues.push(
        createIssue(
          "CFG_INVALID_VALUE",
          "providers.antigravity.bridgeTransport",
          "global",
          `providers.antigravity.bridgeTransport must be one of: ${BRIDGE_TRANSPORTS.join(", ")}.`
        )
      );
    } else {
      bridgeTransport = rawTransport as BridgeTransport;
    }
  }

  // Tool allowlists
  const specTools = validateToolAllowlistArray(
    toolAllowlistsObj?.["spec_generator"],
    "toolAllowlists.spec_generator",
    "global"
  );
  const antigravityTools = validateToolAllowlistArray(
    toolAllowlistsObj?.["antigravity"],
    "toolAllowlists.antigravity",
    "global"
  );
  const codexTools = validateToolAllowlistArray(
    toolAllowlistsObj?.["codex"],
    "toolAllowlists.codex",
    "global"
  );
  const assetTools = validateToolAllowlistArray(
    toolAllowlistsObj?.["asset_script"],
    "toolAllowlists.asset_script",
    "global"
  );
  const deniedTools = validateToolAllowlistArray(
    toolAllowlistsObj?.["deniedTools"],
    "toolAllowlists.deniedTools",
    "global"
  );
  issues.push(
    ...specTools.issues,
    ...antigravityTools.issues,
    ...codexTools.issues,
    ...assetTools.issues,
    ...deniedTools.issues
  );

  const toolAllowlists = {
    spec_generator: specTools.tools,
    antigravity: antigravityTools.tools,
    codex: codexTools.tools,
    asset_script: assetTools.tools,
    deniedTools: deniedTools.tools
  };
  issues.push(...validateToolAllowlistOverlap(toolAllowlists, "global"));

  // Review gate
  const reviewGateResult = validateReviewGateInput(
    reviewGateObj?.["mode"],
    reviewGateObj?.["requireSpecApprovalBeforeProduction"],
    reviewGateObj?.["requireHumanReleaseApproval"],
    "global"
  );
  issues.push(...reviewGateResult.issues);
  if (sources["reviewGate.mode"] === undefined) {
    sources["reviewGate.mode"] = "working_default";
  }

  // Signing
  let androidSigningObj: PlainObject | undefined;
  if (signingObj?.["android"] !== undefined && signingObj["android"] !== null) {
    if (!isPlainObject(signingObj["android"])) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          "signing.android",
          "global",
          "signing.android must be an object."
        )
      );
    } else {
      checkUnknownKeys(
        signingObj["android"],
        new Set([
          "keystorePathSecretRef",
          "keystorePasswordSecretRef",
          "keyAliasSecretRef",
          "keyPasswordSecretRef",
          "uploadCertSha256",
          "uploadCertPath",
          "releaseCertSha256",
          "releaseCertPath",
          "playAppSigningCertSha256",
          "allowedDebugCertSha256s",
          "aabSignatureAlgorithm",
          "zipalignPath",
          "apksignerPath",
          "jarsignerPath",
          "keytoolPath"
        ]),
        "signing.android",
        issues
      );
      androidSigningObj = signingObj["android"];
    }
  }

  // Assets pipeline (FCR-010)
  let remotePolicyObj: PlainObject | undefined;
  if (assetsObj?.["remotePolicy"] !== undefined && assetsObj["remotePolicy"] !== null) {
    if (!isPlainObject(assetsObj["remotePolicy"])) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          "assets.remotePolicy",
          "global",
          "assets.remotePolicy must be an object."
        )
      );
    } else {
      checkUnknownKeys(
        assetsObj["remotePolicy"],
        new Set([
          "allowedOrigins",
          "allowedHosts",
          "allowHttpsOnly",
          "timeoutMs",
          "maxBytes",
          "maxRedirects",
          "maxRetries"
        ]),
        "assets.remotePolicy",
        issues
      );
      remotePolicyObj = assetsObj["remotePolicy"];
    }
  }

  let licensePolicyObj: PlainObject | undefined;
  if (assetsObj?.["licensePolicy"] !== undefined && assetsObj["licensePolicy"] !== null) {
    if (!isPlainObject(assetsObj["licensePolicy"])) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          "assets.licensePolicy",
          "global",
          "assets.licensePolicy must be an object."
        )
      );
    } else {
      checkUnknownKeys(
        assetsObj["licensePolicy"],
        new Set(["approvedLicenses", "deniedLicenses"]),
        "assets.licensePolicy",
        issues
      );
      licensePolicyObj = assetsObj["licensePolicy"];
    }
  }

  const assetsConfig: AssetsConfig = {
    localPackRoots:
      readOptionalStringArray(assetsObj, "localPackRoots", "assets.localPackRoots", issues) ?? [],
    cacheRoot: readOptionalString(assetsObj, "cacheRoot", "assets.cacheRoot", issues),
    maxAssetBytes: readOptionalPositiveInt(
      assetsObj,
      "maxAssetBytes",
      "assets.maxAssetBytes",
      issues
    ),
    providerTimeoutMs: readOptionalPositiveInt(
      assetsObj,
      "providerTimeoutMs",
      "assets.providerTimeoutMs",
      issues
    ),
    allowOverwriteExistingContent: readOptionalBoolean(
      assetsObj,
      "allowOverwriteExistingContent",
      "assets.allowOverwriteExistingContent",
      false,
      issues
    ),
    remotePolicy: {
      allowedOrigins:
        readOptionalStringArray(
          remotePolicyObj,
          "allowedOrigins",
          "assets.remotePolicy.allowedOrigins",
          issues
        ) ?? [],
      allowedHosts:
        readOptionalStringArray(
          remotePolicyObj,
          "allowedHosts",
          "assets.remotePolicy.allowedHosts",
          issues
        ) ?? [],
      allowHttpsOnly: readOptionalBoolean(
        remotePolicyObj,
        "allowHttpsOnly",
        "assets.remotePolicy.allowHttpsOnly",
        true,
        issues
      ),
      timeoutMs: readOptionalPositiveInt(
        remotePolicyObj,
        "timeoutMs",
        "assets.remotePolicy.timeoutMs",
        issues
      ),
      maxBytes: readOptionalPositiveInt(
        remotePolicyObj,
        "maxBytes",
        "assets.remotePolicy.maxBytes",
        issues
      ),
      maxRedirects: readOptionalNonNegativeInt(
        remotePolicyObj,
        "maxRedirects",
        "assets.remotePolicy.maxRedirects",
        issues,
        10
      ),
      maxRetries: readOptionalNonNegativeInt(
        remotePolicyObj,
        "maxRetries",
        "assets.remotePolicy.maxRetries",
        issues,
        5
      )
    },
    licensePolicy: {
      approvedLicenses:
        readOptionalStringArray(
          licensePolicyObj,
          "approvedLicenses",
          "assets.licensePolicy.approvedLicenses",
          issues
        ) ?? [],
      deniedLicenses:
        readOptionalStringArray(
          licensePolicyObj,
          "deniedLicenses",
          "assets.licensePolicy.deniedLicenses",
          issues
        ) ?? []
    }
  };

  // Multi-project configuration (FCR-010, MVP single-project safe default: globalMaxConcurrency=1)
  const globalMaxConcurrency =
    readOptionalPositiveInt(
      multiProjectObj,
      "globalMaxConcurrency",
      "multiProject.globalMaxConcurrency",
      issues
    ) ?? 1;
  if (sources["multiProject.globalMaxConcurrency"] === undefined) {
    sources["multiProject.globalMaxConcurrency"] = "working_default";
  }

  const parsedMultiProjects: MultiProjectEntryConfig[] = [];
  if (multiProjectObj?.["projects"] !== undefined && multiProjectObj["projects"] !== null) {
    const rawProjects = multiProjectObj["projects"];
    if (!Array.isArray(rawProjects)) {
      issues.push(
        createIssue(
          "CFG_INVALID_TYPE",
          "multiProject.projects",
          "global",
          "multiProject.projects must be an array of project entries."
        )
      );
    } else {
      const allowedProjectKeys = new Set([
        "projectId",
        "projectKey",
        "displayName",
        "engine",
        "repoRoot",
        "unityProjectRelativePath",
        "worktreesRoot",
        "artifactsRoot",
        "baseBranch",
        "featureBranchPattern",
        "slotCount",
        "maxConcurrency",
        "unityEditorVersion",
        "defaultReviewGateMode"
      ]);
      for (let i = 0; i < rawProjects.length; i += 1) {
        const entry = rawProjects[i];
        const prefix = `multiProject.projects[${i}]`;
        if (!isPlainObject(entry)) {
          issues.push(
            createIssue("CFG_INVALID_TYPE", prefix, "global", `${prefix} must be an object.`)
          );
          continue;
        }
        checkUnknownKeys(entry, allowedProjectKeys, prefix, issues);
        const projectId = readOptionalString(entry, "projectId", `${prefix}.projectId`, issues);
        const projectKey = readOptionalString(entry, "projectKey", `${prefix}.projectKey`, issues);
        const displayName = readOptionalString(
          entry,
          "displayName",
          `${prefix}.displayName`,
          issues
        );
        const engine = readOptionalString(entry, "engine", `${prefix}.engine`, issues);
        const repoRoot = readOptionalString(entry, "repoRoot", `${prefix}.repoRoot`, issues);
        const rawUnityRel = entry["unityProjectRelativePath"];
        let unityProjectRelativePath = "";
        if (rawUnityRel !== undefined && rawUnityRel !== null) {
          if (typeof rawUnityRel !== "string") {
            issues.push(
              createIssue(
                "CFG_INVALID_TYPE",
                `${prefix}.unityProjectRelativePath`,
                "global",
                `Expected "${prefix}.unityProjectRelativePath" to be a string.`
              )
            );
          } else {
            unityProjectRelativePath = rawUnityRel.trim();
          }
        }
        const worktreesRoot = readOptionalString(
          entry,
          "worktreesRoot",
          `${prefix}.worktreesRoot`,
          issues
        );
        const artifactsRoot = readOptionalString(
          entry,
          "artifactsRoot",
          `${prefix}.artifactsRoot`,
          issues
        );
        const baseBranch =
          readOptionalString(entry, "baseBranch", `${prefix}.baseBranch`, issues) ?? "main";
        const featureBranchPattern = readOptionalString(
          entry,
          "featureBranchPattern",
          `${prefix}.featureBranchPattern`,
          issues
        );
        const unityEditorVersion = readOptionalString(
          entry,
          "unityEditorVersion",
          `${prefix}.unityEditorVersion`,
          issues
        );

        let slotCount: 1 | 2 = 1;
        if (entry["slotCount"] !== undefined && entry["slotCount"] !== null) {
          if (entry["slotCount"] !== 1 && entry["slotCount"] !== 2) {
            issues.push(
              createIssue(
                "CFG_INVALID_VALUE",
                `${prefix}.slotCount`,
                "global",
                `${prefix}.slotCount must be 1 or 2.`
              )
            );
          } else {
            slotCount = entry["slotCount"];
          }
        }

        let maxConcurrency: 1 | 2 = 1;
        if (entry["maxConcurrency"] !== undefined && entry["maxConcurrency"] !== null) {
          if (entry["maxConcurrency"] !== 1 && entry["maxConcurrency"] !== 2) {
            issues.push(
              createIssue(
                "CFG_INVALID_VALUE",
                `${prefix}.maxConcurrency`,
                "global",
                `${prefix}.maxConcurrency must be 1 or 2.`
              )
            );
          } else {
            maxConcurrency = entry["maxConcurrency"];
          }
        }
        if (maxConcurrency > slotCount) {
          issues.push(
            createIssue(
              "CFG_INVALID_VALUE",
              `${prefix}.maxConcurrency`,
              "global",
              `${prefix}.maxConcurrency (${maxConcurrency}) cannot exceed slotCount (${slotCount}).`
            )
          );
        }

        let defaultReviewGateMode: ReviewGateMode | undefined;
        if (
          entry["defaultReviewGateMode"] !== undefined &&
          entry["defaultReviewGateMode"] !== null
        ) {
          const rawMode = entry["defaultReviewGateMode"];
          if (
            typeof rawMode !== "string" ||
            !(REVIEW_GATE_MODES as readonly string[]).includes(rawMode)
          ) {
            issues.push(
              createIssue(
                "CFG_INVALID_VALUE",
                `${prefix}.defaultReviewGateMode`,
                "global",
                `${prefix}.defaultReviewGateMode must be one of: ${REVIEW_GATE_MODES.join(", ")}.`
              )
            );
          } else {
            defaultReviewGateMode = rawMode as ReviewGateMode;
          }
        }

        if (
          projectId === undefined ||
          projectKey === undefined ||
          displayName === undefined ||
          repoRoot === undefined ||
          worktreesRoot === undefined ||
          artifactsRoot === undefined
        ) {
          issues.push(
            createIssue(
              "CFG_MISSING_REQUIRED",
              prefix,
              "global",
              `${prefix} requires projectId, projectKey, displayName, repoRoot, worktreesRoot, and artifactsRoot.`
            )
          );
          continue;
        }

        parsedMultiProjects.push({
          projectId,
          projectKey,
          displayName,
          engine,
          repoRoot,
          unityProjectRelativePath,
          worktreesRoot,
          artifactsRoot,
          baseBranch,
          featureBranchPattern,
          slotCount,
          maxConcurrency,
          unityEditorVersion,
          defaultReviewGateMode
        });
      }
    }
  }

  const multiProjectConfig: MultiProjectFactoryConfig = {
    globalMaxConcurrency,
    configPath: readOptionalString(multiProjectObj, "configPath", "multiProject.configPath", issues),
    projects: parsedMultiProjects
  };

  const config: FactoryConfig = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    paths: {
      factoryRepoRoot: readOptionalString(
        pathsObj,
        "factoryRepoRoot",
        "paths.factoryRepoRoot",
        issues
      ),
      unityProjectPath: readOptionalString(
        pathsObj,
        "unityProjectPath",
        "paths.unityProjectPath",
        issues
      ),
      worktreesRoot: readOptionalString(pathsObj, "worktreesRoot", "paths.worktreesRoot", issues),
      artifactsRoot: readOptionalString(pathsObj, "artifactsRoot", "paths.artifactsRoot", issues),
      gitBaseBranch: readOptionalString(pathsObj, "gitBaseBranch", "paths.gitBaseBranch", issues),
      gitFeatureBranchPattern,
      mvpConcurrency
    },
    unity: {
      executablePath: readOptionalString(
        unityObj,
        "executablePath",
        "unity.executablePath",
        issues
      ),
      editorVersion: readOptionalString(unityObj, "editorVersion", "unity.editorVersion", issues),
      targetPlatform,
      logDirectory: readOptionalString(unityObj, "logDirectory", "unity.logDirectory", issues),
      batchmodeTimeoutMs: readOptionalPositiveInt(
        unityObj,
        "batchmodeTimeoutMs",
        "unity.batchmodeTimeoutMs",
        issues
      ),
      dotnetExecutablePath: readOptionalString(
        unityObj,
        "dotnetExecutablePath",
        "unity.dotnetExecutablePath",
        issues
      )
    },
    database: {
      urlSecretRef: readOptionalSecretRef(
        databaseObj,
        "urlSecretRef",
        "database.urlSecretRef",
        issues
      ),
      migrationUrlSecretRef: readOptionalSecretRef(
        databaseObj,
        "migrationUrlSecretRef",
        "database.migrationUrlSecretRef",
        issues
      ),
      readOnlyUrlSecretRef: readOptionalSecretRef(
        databaseObj,
        "readOnlyUrlSecretRef",
        "database.readOnlyUrlSecretRef",
        issues
      ),
      host: readOptionalString(databaseObj, "host", "database.host", issues),
      port: dbPort,
      database: readOptionalString(databaseObj, "database", "database.database", issues),
      user: readOptionalString(databaseObj, "user", "database.user", issues),
      passwordSecretRef: readOptionalSecretRef(
        databaseObj,
        "passwordSecretRef",
        "database.passwordSecretRef",
        issues
      ),
      sslMode,
      poolMax: readOptionalPositiveInt(databaseObj, "poolMax", "database.poolMax", issues),
      requireLeastPrivilegeRole: readOptionalBoolean(
        databaseObj,
        "requireLeastPrivilegeRole",
        "database.requireLeastPrivilegeRole",
        false,
        issues
      )
    },
    budgets: {
      deterministic: { maxTokens: 0, maxTurns: 0, compileRetries: 0 },
      llm: {
        spec_generator: specBudget,
        antigravity: antigravityBudget,
        codex: codexBudget
      },
      errorSliceMaxBytes: readOptionalPositiveInt(
        budgetsObj,
        "errorSliceMaxBytes",
        "budgets.errorSliceMaxBytes",
        issues
      )
    },
    routing: routingResult.routing ?? {
      deterministicKinds: ["asset", "build"],
      complexityToHandler: {
        deterministic: "asset_script",
        small_local: "antigravity",
        core_complex: "codex"
      },
      disallowDualLlmChain: true,
      onUnknownClassification: "block"
    },
    providers: {
      specGenerator: {
        provider: readOptionalString(
          specProviderObj,
          "provider",
          "providers.specGenerator.provider",
          issues
        ),
        model: readOptionalString(
          specProviderObj,
          "model",
          "providers.specGenerator.model",
          issues
        ),
        endpoint: readOptionalString(
          specProviderObj,
          "endpoint",
          "providers.specGenerator.endpoint",
          issues
        ),
        apiKeySecretRef: readOptionalSecretRef(
          specProviderObj,
          "apiKeySecretRef",
          "providers.specGenerator.apiKeySecretRef",
          issues
        ),
        promptCaching: readOptionalBoolean(
          specProviderObj,
          "promptCaching",
          "providers.specGenerator.promptCaching",
          true,
          issues
        )
      },
      codex: {
        provider: readOptionalString(codexProviderObj, "provider", "providers.codex.provider", issues),
        model: readOptionalString(codexProviderObj, "model", "providers.codex.model", issues),
        endpoint: readOptionalString(codexProviderObj, "endpoint", "providers.codex.endpoint", issues),
        apiKeySecretRef: readOptionalSecretRef(
          codexProviderObj,
          "apiKeySecretRef",
          "providers.codex.apiKeySecretRef",
          issues
        ),
        promptCaching: readOptionalBoolean(
          codexProviderObj,
          "promptCaching",
          "providers.codex.promptCaching",
          true,
          issues
        )
      },
      antigravity: {
        provider: readOptionalString(
          antigravityProviderObj,
          "provider",
          "providers.antigravity.provider",
          issues
        ),
        model: readOptionalString(
          antigravityProviderObj,
          "model",
          "providers.antigravity.model",
          issues
        ),
        bridgeTransport,
        bridgeEndpoint: readOptionalString(
          antigravityProviderObj,
          "bridgeEndpoint",
          "providers.antigravity.bridgeEndpoint",
          issues
        ),
        bridgeCommand: readOptionalString(
          antigravityProviderObj,
          "bridgeCommand",
          "providers.antigravity.bridgeCommand",
          issues
        ),
        bridgeArgs: readOptionalStringArray(
          antigravityProviderObj,
          "bridgeArgs",
          "providers.antigravity.bridgeArgs",
          issues
        ),
        bridgeRoot: readOptionalString(
          antigravityProviderObj,
          "bridgeRoot",
          "providers.antigravity.bridgeRoot",
          issues
        ),
        modelPriority: readOptionalStringArray(
          antigravityProviderObj,
          "modelPriority",
          "providers.antigravity.modelPriority",
          issues
        ),
        modelCooldownSeconds: readOptionalNonNegativeInt(
          antigravityProviderObj,
          "modelCooldownSeconds",
          "providers.antigravity.modelCooldownSeconds",
          issues
        ),
        modelMaxRetries: readOptionalNonNegativeInt(
          antigravityProviderObj,
          "modelMaxRetries",
          "providers.antigravity.modelMaxRetries",
          issues,
          5
        ),
        agyBinary: readOptionalString(
          antigravityProviderObj,
          "agyBinary",
          "providers.antigravity.agyBinary",
          issues
        ),
        toolTimeoutMs: readOptionalPositiveInt(
          antigravityProviderObj,
          "toolTimeoutMs",
          "providers.antigravity.toolTimeoutMs",
          issues
        ),
        authTokenSecretRef: readOptionalSecretRef(
          antigravityProviderObj,
          "authTokenSecretRef",
          "providers.antigravity.authTokenSecretRef",
          issues
        ),
        promptCaching: readOptionalBoolean(
          antigravityProviderObj,
          "promptCaching",
          "providers.antigravity.promptCaching",
          true,
          issues
        )
      }
    },
    toolAllowlists,
    reviewGate: reviewGateResult.reviewGate ?? {
      mode: "per_task",
      requireSpecApprovalBeforeProduction: true,
      requireHumanReleaseApproval: true
    },
    signing: {
      android: {
        keystorePathSecretRef: readOptionalSecretRef(
          androidSigningObj,
          "keystorePathSecretRef",
          "signing.android.keystorePathSecretRef",
          issues
        ),
        keystorePasswordSecretRef: readOptionalSecretRef(
          androidSigningObj,
          "keystorePasswordSecretRef",
          "signing.android.keystorePasswordSecretRef",
          issues
        ),
        keyAliasSecretRef: readOptionalSecretRef(
          androidSigningObj,
          "keyAliasSecretRef",
          "signing.android.keyAliasSecretRef",
          issues
        ),
        keyPasswordSecretRef: readOptionalSecretRef(
          androidSigningObj,
          "keyPasswordSecretRef",
          "signing.android.keyPasswordSecretRef",
          issues
        ),
        uploadCertSha256: readOptionalString(
          androidSigningObj,
          "uploadCertSha256",
          "signing.android.uploadCertSha256",
          issues
        ),
        uploadCertPath: readOptionalString(
          androidSigningObj,
          "uploadCertPath",
          "signing.android.uploadCertPath",
          issues
        ),
        releaseCertSha256: readOptionalString(
          androidSigningObj,
          "releaseCertSha256",
          "signing.android.releaseCertSha256",
          issues
        ),
        releaseCertPath: readOptionalString(
          androidSigningObj,
          "releaseCertPath",
          "signing.android.releaseCertPath",
          issues
        ),
        playAppSigningCertSha256: readOptionalString(
          androidSigningObj,
          "playAppSigningCertSha256",
          "signing.android.playAppSigningCertSha256",
          issues
        ),
        allowedDebugCertSha256s:
          readOptionalStringArray(
            androidSigningObj,
            "allowedDebugCertSha256s",
            "signing.android.allowedDebugCertSha256s",
            issues
          ) ?? [],
        aabSignatureAlgorithm: readOptionalEnum(
          androidSigningObj,
          "aabSignatureAlgorithm",
          "signing.android.aabSignatureAlgorithm",
          ANDROID_AAB_SIGNATURE_ALGORITHMS,
          issues
        ),
        zipalignPath: readOptionalString(
          androidSigningObj,
          "zipalignPath",
          "signing.android.zipalignPath",
          issues
        ),
        apksignerPath: readOptionalString(
          androidSigningObj,
          "apksignerPath",
          "signing.android.apksignerPath",
          issues
        ),
        jarsignerPath: readOptionalString(
          androidSigningObj,
          "jarsignerPath",
          "signing.android.jarsignerPath",
          issues
        ),
        keytoolPath: readOptionalString(
          androidSigningObj,
          "keytoolPath",
          "signing.android.keytoolPath",
          issues
        )
      },
      approverIdentity: parseApproverIdentitySection(signingObj?.["approverIdentity"], issues)
    },
    assets: assetsConfig,
    multiProject: multiProjectConfig
  };

  const secretStores =
    options.secretStores ?? new SecretStoreRegistry([new EnvSecretStore(env)]);
  const verifyRequiredSecrets = options.verifyRequiredSecrets ?? true;
  const databaseRoleProfile: DatabaseRoleProfile = options.databaseRoleProfile ?? "runtime";

  validateStageRequirements(
    config,
    requestedStages,
    secretStores,
    verifyRequiredSecrets,
    databaseRoleProfile,
    issues
  );

  if (issues.length > 0) {
    throw new FactoryConfigError(issues);
  }

  return {
    config,
    configPath: effectiveConfigPath !== undefined ? resolve(effectiveConfigPath) : undefined,
    validatedStages: requestedStages,
    precedence: CONFIG_PRECEDENCE,
    sources
  };
}

/**
 * Resolves a SecretRef on demand into a RedactedSecret wrapper.
 * Throws FactoryConfigError with stable error code if unavailable, missing, or placeholder.
 */
export function resolveConfiguredSecret(
  ref: SecretRef | undefined,
  configPath: string,
  stage: ConfigValidationStage,
  secretStores: SecretStoreRegistry = new SecretStoreRegistry()
): RedactedSecret {
  if (ref === undefined) {
    throw new FactoryConfigError([
      createIssue(
        "CFG_MISSING_REQUIRED",
        configPath,
        stage,
        `Missing required secret reference at "${configPath}" for stage "${stage}".`
      )
    ]);
  }
  const result = secretStores.resolve(ref, configPath, stage);
  if (result.issue !== undefined || result.secret === undefined) {
    throw new FactoryConfigError([
      result.issue ??
        createIssue(
          "CFG_SECRET_NOT_FOUND",
          configPath,
          stage,
          `Secret "${ref.source}:${ref.key}" could not be resolved.`
        )
    ]);
  }
  return result.secret;
}
