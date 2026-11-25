import {
  DETERMINISTIC_HANDLERS,
  LLM_HANDLERS,
  REVIEW_GATE_MODES,
  type DeterministicHandler,
  type LlmHandler,
  type ReviewGateMode,
  type TaskBudgetPolicyInput,
  type TaskHandler
} from "@game-factory/contracts";

export {
  DETERMINISTIC_HANDLERS,
  LLM_HANDLERS,
  REVIEW_GATE_MODES,
  type DeterministicHandler,
  type LlmHandler,
  type ReviewGateMode,
  type TaskBudgetPolicyInput,
  type TaskHandler
};

export const CONFIG_SCHEMA_VERSION = "1.0" as const;

export const CONFIG_PRECEDENCE = [
  "working_default",
  "file",
  "env",
  "override"
] as const;

export type ConfigValueSource = (typeof CONFIG_PRECEDENCE)[number];

export const TARGET_PLATFORMS = ["android", "ios"] as const;
export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];

export const BRIDGE_TRANSPORTS = ["stdio", "http", "sse"] as const;
export type BridgeTransport = (typeof BRIDGE_TRANSPORTS)[number];

export const SECRET_SOURCES = ["env", "vault"] as const;
export type SecretSource = (typeof SECRET_SOURCES)[number];

export const CONFIG_VALIDATION_STAGES = [
  "global",
  "control_plane_db",
  "worktree",
  "unity_cli",
  "spec_generator",
  "worker_codex",
  "worker_antigravity",
  "release_sign"
] as const;
export type ConfigValidationStage = (typeof CONFIG_VALIDATION_STAGES)[number];

export interface SecretRef {
  readonly source: SecretSource;
  readonly key: string;
}

export type SecretRefInput = string | SecretRef;

export interface PathsConfig {
  readonly factoryRepoRoot: string | undefined;
  readonly unityProjectPath: string | undefined;
  readonly worktreesRoot: string | undefined;
  readonly artifactsRoot: string | undefined;
  readonly gitBaseBranch: string | undefined;
  readonly gitFeatureBranchPattern: string;
  readonly mvpConcurrency: number;
}

export interface UnityConfig {
  readonly executablePath: string | undefined;
  readonly editorVersion: string | undefined;
  readonly targetPlatform: TargetPlatform;
  readonly logDirectory: string | undefined;
  readonly batchmodeTimeoutMs: number | undefined;
  readonly dotnetExecutablePath: string | undefined;
}

export const DATABASE_ROLE_PROFILES = ["runtime", "migrator", "readonly"] as const;
export type DatabaseRoleProfile = (typeof DATABASE_ROLE_PROFILES)[number];

export interface DatabaseConfig {
  /** Runtime DML connection URL SecretRef (`factory_runtime` least-privilege role). */
  readonly urlSecretRef: SecretRef | undefined;
  /** Optional dedicated schema-migration connection URL SecretRef (`factory_migrator` role; used only by `db migrate`). */
  readonly migrationUrlSecretRef: SecretRef | undefined;
  /** Optional dedicated read-only connection URL SecretRef (`factory_readonly` role; used by read-only CLI queries). */
  readonly readOnlyUrlSecretRef: SecretRef | undefined;
  readonly host: string | undefined;
  readonly port: number | undefined;
  readonly database: string | undefined;
  readonly user: string | undefined;
  readonly passwordSecretRef: SecretRef | undefined;
  readonly sslMode: "disable" | "prefer" | "require" | undefined;
  readonly poolMax: number | undefined;
  /**
   * When true (recommended for staging/production per DB-HARDEN-01):
   * - Requires separate distinct SecretRefs for migrator, runtime, and readonly profiles (forbids legacy single-role fallback).
   * - Enforces least-privilege role checks in `factory doctor`.
   * Default: false (preserves backward-compatible local dev single-URL configs).
   */
  readonly requireLeastPrivilegeRole: boolean;
}

export interface LlmHandlerBudgetConfig {
  readonly maxTokens: number | undefined;
  readonly maxTurns: number | undefined;
  readonly compileRetries: number | undefined;
}

export interface DeterministicBudgetConfig {
  readonly maxTokens: 0;
  readonly maxTurns: 0;
  readonly compileRetries: 0;
}

export interface BudgetsConfig {
  readonly deterministic: DeterministicBudgetConfig;
  readonly llm: {
    readonly spec_generator: LlmHandlerBudgetConfig;
    readonly antigravity: LlmHandlerBudgetConfig;
    readonly codex: LlmHandlerBudgetConfig;
  };
  readonly errorSliceMaxBytes: number | undefined;
}

export interface RoutingPolicyConfig {
  readonly deterministicKinds: readonly ("asset" | "build")[];
  readonly complexityToHandler: {
    readonly deterministic: "asset_script";
    readonly small_local: "antigravity";
    readonly core_complex: "codex";
  };
  readonly disallowDualLlmChain: true;
  readonly onUnknownClassification: "block";
}

export interface LlmProviderConfig {
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly endpoint: string | undefined;
  readonly apiKeySecretRef: SecretRef | undefined;
  readonly promptCaching: boolean;
}

export interface AntigravityProviderConfig {
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly bridgeTransport: BridgeTransport | undefined;
  readonly bridgeEndpoint: string | undefined;
  readonly bridgeCommand: string | undefined;
  readonly bridgeArgs: readonly string[] | undefined;
  readonly bridgeRoot: string | undefined;
  readonly modelPriority: readonly string[] | undefined;
  readonly modelCooldownSeconds: number | undefined;
  readonly modelMaxRetries: number | undefined;
  readonly agyBinary: string | undefined;
  /** Optional binding wall-clock execution limit for Antigravity MCP tool calls (ms; UNRES-01 Option B). */
  readonly toolTimeoutMs: number | undefined;
  readonly authTokenSecretRef: SecretRef | undefined;
  readonly promptCaching: boolean;
}

export interface ProvidersConfig {
  readonly specGenerator: LlmProviderConfig;
  readonly codex: LlmProviderConfig;
  readonly antigravity: AntigravityProviderConfig;
}

export interface ToolAllowlistsConfig {
  readonly spec_generator: readonly string[];
  readonly antigravity: readonly string[];
  readonly codex: readonly string[];
  readonly asset_script: readonly string[];
  readonly deniedTools: readonly string[];
}

export interface ReviewGateConfig {
  readonly mode: ReviewGateMode;
  readonly requireSpecApprovalBeforeProduction: true;
  readonly requireHumanReleaseApproval: true;
}

export const ANDROID_AAB_SIGNATURE_ALGORITHMS = [
  "SHA256withRSA",
  "SHA256withECDSA",
  "SHA256withDSA"
] as const;
export type AndroidAabSignatureAlgorithm = (typeof ANDROID_AAB_SIGNATURE_ALGORITHMS)[number];

export interface AndroidSigningConfig {
  readonly keystorePathSecretRef: SecretRef | undefined;
  readonly keystorePasswordSecretRef: SecretRef | undefined;
  readonly keyAliasSecretRef: SecretRef | undefined;
  readonly keyPasswordSecretRef: SecretRef | undefined;
  /**
   * Independently trusted SHA-256 fingerprint (64 hex chars, colons optional) of the
   * Google Play Upload Key certificate used to verify signed AAB uploads.
   * Strictly distinct from `playAppSigningCertSha256`.
   */
  readonly uploadCertSha256: string | undefined;
  /** Optional path to the public X.509 upload certificate (.pem/.crt/.cer/.der). */
  readonly uploadCertPath: string | undefined;
  /**
   * Independently trusted SHA-256 fingerprint of the release signing certificate
   * used to verify direct APK / non-Play release builds.
   */
  readonly releaseCertSha256: string | undefined;
  /** Optional path to the public X.509 release certificate (.pem/.crt/.cer/.der). */
  readonly releaseCertPath: string | undefined;
  /**
   * Optional informational SHA-256 fingerprint of the Google Play managed App Signing Key.
   * Distinct from `uploadCertSha256`; never substituted as an upload signing expectation.
   */
  readonly playAppSigningCertSha256: string | undefined;
  /**
   * Optional allowlist of SHA-256 fingerprints for known internal Unity debug certificates
   * permitted to be stripped during controlled AAB re-signing.
   */
  readonly allowedDebugCertSha256s: readonly string[];
  /**
   * Optional explicit JAR signature algorithm for AAB `jarsigner` signing
   * (`SHA256withRSA`, `SHA256withECDSA`, or `SHA256withDSA`).
   * Automatically derived and cross-checked against `uploadCertPath` public key algorithm when present.
   */
  readonly aabSignatureAlgorithm: AndroidAabSignatureAlgorithm | undefined;
  /** Optional explicit Android/JDK signing toolchain paths. */
  readonly zipalignPath: string | undefined;
  readonly apksignerPath: string | undefined;
  readonly jarsignerPath: string | undefined;
  readonly keytoolPath: string | undefined;
}

export const APPROVAL_ACTIONS = ["release_approval", "publish_approval"] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const SIGNED_APPROVER_ALGORITHMS = [
  "ed25519",
  "ecdsa-p256",
  "ecdsa-p384",
  "rsa-pss-sha256"
] as const;
export type SignedApproverAlgorithm = (typeof SIGNED_APPROVER_ALGORITHMS)[number];

export const OIDC_JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA"
] as const;
export type OidcJwtAlgorithm = (typeof OIDC_JWT_ALGORITHMS)[number];

export interface TrustedHumanApproverConfig {
  readonly actor: string;
  readonly enabled: boolean;
  readonly revoked: boolean;
  readonly allowedActions: readonly ApprovalAction[];
  readonly allowedChannels: readonly string[];
  readonly allowedStoreTargets: readonly string[];
}

export interface SignedApproverKeyConfig {
  readonly keyId: string;
  readonly actor: string;
  readonly algorithm: SignedApproverAlgorithm;
  readonly publicKeyPath: string | undefined;
  readonly publicKeyPem: string | undefined;
  readonly enabled: boolean;
  readonly revoked: boolean;
  readonly allowedActions: readonly ApprovalAction[];
  readonly allowedChannels: readonly string[];
  readonly allowedStoreTargets: readonly string[];
}

export interface OidcPinnedPublicKeyConfig {
  readonly keyId: string;
  readonly algorithm: OidcJwtAlgorithm | undefined;
  readonly publicKeyPath: string | undefined;
  readonly publicKeyPem: string | undefined;
}

export interface CiOidcIssuerPolicyConfig {
  readonly id: string;
  readonly issuer: string;
  readonly audience: string;
  readonly enabled: boolean;
  readonly allowedAlgorithms: readonly OidcJwtAlgorithm[];
  readonly jwksPath: string | undefined;
  readonly jwksUri: string | undefined;
  readonly publicKeys: readonly OidcPinnedPublicKeyConfig[];
  readonly allowedWorkloadSubjects: readonly string[];
  readonly allowedRepositories: readonly string[];
  readonly allowedWorkflowRefs: readonly string[];
  readonly allowedEnvironments: readonly string[];
  readonly allowedRefs: readonly string[];
  /** Claim supplying the human approver identity (must NEVER be "sub" — separates workload auth from human approval). */
  readonly humanActorClaim: string;
  readonly requiredClaims: Readonly<Record<string, readonly string[]>>;
  readonly requireProtectedEnvironment: boolean;
  readonly allowedActions: readonly ApprovalAction[];
  readonly allowedChannels: readonly string[];
  readonly allowedStoreTargets: readonly string[];
  readonly maxClockSkewSeconds: number;
  readonly maxTokenLifetimeSeconds: number;
  readonly requireJti: boolean;
}

export interface ApprovalExpiryReplayPolicyConfig {
  readonly maxSignedApprovalValiditySeconds: number;
  readonly maxClockSkewSeconds: number;
  readonly requireNonce: boolean;
  readonly enforceReplayProtection: boolean;
}

export interface ApproverIdentityTrustConfig {
  readonly trustedApprovers: readonly TrustedHumanApproverConfig[];
  readonly signedApprovers: readonly SignedApproverKeyConfig[];
  readonly revokedKeyIds: readonly string[];
  readonly revokedPublicKeySha256s: readonly string[];
  readonly ciOidcIssuers: readonly CiOidcIssuerPolicyConfig[];
  readonly policy: ApprovalExpiryReplayPolicyConfig;
}

export const DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY: ApprovalExpiryReplayPolicyConfig = {
  maxSignedApprovalValiditySeconds: 3600,
  maxClockSkewSeconds: 60,
  requireNonce: true,
  enforceReplayProtection: true
};

export const DEFAULT_APPROVER_IDENTITY_TRUST_CONFIG: ApproverIdentityTrustConfig = {
  trustedApprovers: [],
  signedApprovers: [],
  revokedKeyIds: [],
  revokedPublicKeySha256s: [],
  ciOidcIssuers: [],
  policy: DEFAULT_APPROVAL_EXPIRY_REPLAY_POLICY
};

export interface SigningConfig {
  readonly android: AndroidSigningConfig;
  readonly approverIdentity: ApproverIdentityTrustConfig;
}

export interface AssetRemotePolicyConfig {
  readonly allowedOrigins: readonly string[];
  readonly allowedHosts: readonly string[];
  readonly allowHttpsOnly: boolean;
  readonly timeoutMs: number | undefined;
  readonly maxBytes: number | undefined;
  readonly maxRedirects: number | undefined;
  readonly maxRetries: number | undefined;
}

export interface AssetLicensePolicyConfig {
  readonly approvedLicenses: readonly string[];
  readonly deniedLicenses: readonly string[];
}

export interface AssetsConfig {
  readonly localPackRoots: readonly string[];
  readonly cacheRoot: string | undefined;
  readonly maxAssetBytes: number | undefined;
  readonly providerTimeoutMs: number | undefined;
  readonly allowOverwriteExistingContent: boolean;
  readonly remotePolicy: AssetRemotePolicyConfig;
  readonly licensePolicy: AssetLicensePolicyConfig;
}

export interface MultiProjectEntryConfig {
  readonly projectId: string;
  readonly projectKey: string;
  readonly displayName: string;
  readonly engine: string | undefined;
  readonly repoRoot: string;
  readonly unityProjectRelativePath: string;
  readonly worktreesRoot: string;
  readonly artifactsRoot: string;
  readonly baseBranch: string;
  readonly featureBranchPattern: string | undefined;
  readonly slotCount: 1 | 2;
  readonly maxConcurrency: 1 | 2;
  readonly unityEditorVersion: string | undefined;
  readonly defaultReviewGateMode: ReviewGateMode | undefined;
}

export interface MultiProjectFactoryConfig {
  readonly globalMaxConcurrency: number;
  readonly configPath: string | undefined;
  readonly projects: readonly MultiProjectEntryConfig[];
}

export interface FactoryConfig {
  readonly schemaVersion: typeof CONFIG_SCHEMA_VERSION;
  readonly paths: PathsConfig;
  readonly unity: UnityConfig;
  readonly database: DatabaseConfig;
  readonly budgets: BudgetsConfig;
  readonly routing: RoutingPolicyConfig;
  readonly providers: ProvidersConfig;
  readonly toolAllowlists: ToolAllowlistsConfig;
  readonly reviewGate: ReviewGateConfig;
  readonly signing: SigningConfig;
  readonly assets: AssetsConfig;
  readonly multiProject: MultiProjectFactoryConfig;
}

export interface FactoryConfigOverrides {
  readonly schemaVersion?: unknown;
  readonly paths?: Record<string, unknown>;
  readonly unity?: Record<string, unknown>;
  readonly database?: Record<string, unknown>;
  readonly budgets?: Record<string, unknown>;
  readonly routing?: Record<string, unknown>;
  readonly providers?: Record<string, unknown>;
  readonly toolAllowlists?: Record<string, unknown>;
  readonly reviewGate?: Record<string, unknown>;
  readonly signing?: Record<string, unknown>;
  readonly assets?: Record<string, unknown>;
  readonly multiProject?: Record<string, unknown>;
}

export interface LoadedFactoryConfig {
  readonly config: FactoryConfig;
  readonly configPath: string | undefined;
  readonly validatedStages: readonly ConfigValidationStage[];
  readonly precedence: readonly ConfigValueSource[];
  readonly sources: Readonly<Record<string, ConfigValueSource>>;
}
