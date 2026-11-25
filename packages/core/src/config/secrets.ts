import { createIssue, FactoryConfigError, type ConfigIssue } from "./errors.js";
import {
  SECRET_SOURCES,
  type ConfigValidationStage,
  type FactoryConfig,
  type SecretRef,
  type SecretSource
} from "./types.js";

const REDACTED_MARKER = "[REDACTED]";

const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const VAULT_KEY_PATTERN = /^[A-Za-z0-9._:/#-]+$/;

const FORBIDDEN_INLINE_SECRET_KEY_PATTERN =
  /(password|passwd|secret|api_?key|private_?key|keystore_?password|key_?password|credential|connection_?string|(?:^|[_-])token$|(?:auth|access|refresh|bearer|api|session|client)_?token)/i;

const EMBEDDED_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
];

const PLACEHOLDER_TOKEN_PATTERN =
  /^<[^>]+>$|\b(REPLACE_ME|CHANGE_ME|YOUR_[A-Z0-9_]+_HERE|TODO_REPLACE)\b/i;

export function isPlaceholderSecretOrValue(value: string): boolean {
  const trimmed = value.trim();
  return PLACEHOLDER_TOKEN_PATTERN.test(trimmed);
}

/**
 * Opaque wrapper for resolved secrets so accidental console.log, JSON.stringify,
 * template interpolation, or error formatting never emits the plaintext secret.
 */
export class RedactedSecret {
  readonly #value: string;
  public readonly ref: SecretRef;

  public constructor(ref: SecretRef, rawValue: string) {
    this.ref = ref;
    this.#value = rawValue;
  }

  public expose(): string {
    return this.#value;
  }

  public toString(): string {
    return REDACTED_MARKER;
  }

  public toJSON(): string {
    return REDACTED_MARKER;
  }

  public [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `RedactedSecret(${this.ref.source}:${this.ref.key} => ${REDACTED_MARKER})`;
  }
}

export interface SecretStoreProvider {
  readonly source: SecretSource;
  getSecret(key: string): string | undefined;
}

export class EnvSecretStore implements SecretStoreProvider {
  public readonly source = "env" as const;
  readonly #env: Readonly<Record<string, string | undefined>>;

  public constructor(env: Readonly<Record<string, string | undefined>> = process.env) {
    this.#env = env;
  }

  public getSecret(key: string): string | undefined {
    return this.#env[key];
  }
}

export class SecretStoreRegistry {
  readonly #providers = new Map<SecretSource, SecretStoreProvider>();

  public constructor(providers?: readonly SecretStoreProvider[]) {
    if (providers !== undefined) {
      for (const provider of providers) {
        this.#providers.set(provider.source, provider);
      }
    }
    if (!this.#providers.has("env")) {
      this.#providers.set("env", new EnvSecretStore());
    }
  }

  public register(provider: SecretStoreProvider): void {
    this.#providers.set(provider.source, provider);
  }

  public has(source: SecretSource): boolean {
    return this.#providers.has(source);
  }

  public resolve(
    ref: SecretRef,
    configPath: string,
    stage: ConfigValidationStage
  ): { secret?: RedactedSecret; issue?: ConfigIssue } {
    const provider = this.#providers.get(ref.source);
    if (provider === undefined) {
      return {
        issue: createIssue(
          "CFG_SECRET_STORE_UNAVAILABLE",
          configPath,
          stage,
          `Secret reference "${ref.source}:${ref.key}" requires a configured "${ref.source}" secret store provider.`
        )
      };
    }

    const raw = provider.getSecret(ref.key);
    if (raw === undefined || raw.trim().length === 0) {
      return {
        issue: createIssue(
          "CFG_SECRET_NOT_FOUND",
          configPath,
          stage,
          `Required secret "${ref.source}:${ref.key}" is missing or empty.`
        )
      };
    }

    if (isPlaceholderSecretOrValue(raw)) {
      return {
        issue: createIssue(
          "CFG_UNREPLACED_PLACEHOLDER",
          configPath,
          stage,
          `Secret "${ref.source}:${ref.key}" still contains a template placeholder; provide a real value via environment or secret store.`
        )
      };
    }

    return { secret: new RedactedSecret(ref, raw) };
  }
}

export function formatSecretRef(ref: SecretRef | undefined): string | undefined {
  return ref === undefined ? undefined : `${ref.source}:${ref.key}`;
}

export function parseSecretRef(
  input: unknown,
  path: string,
  stage: ConfigValidationStage
): { ref?: SecretRef; issue?: ConfigIssue } {
  if (typeof input === "string") {
    const trimmed = input.trim();
    const separatorIndex = trimmed.indexOf(":");
    if (separatorIndex <= 0) {
      return {
        issue: createIssue(
          "CFG_INVALID_SECRET_REF",
          path,
          stage,
          'Secret reference must use "<source>:<key>" syntax (for example "env:FACTORY_DATABASE_URL" or "vault:factory/db#url").'
        )
      };
    }
    const sourceRaw = trimmed.slice(0, separatorIndex);
    const key = trimmed.slice(separatorIndex + 1).trim();
    return validateSecretRefParts(sourceRaw, key, path, stage);
  }

  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const allowed = new Set(["source", "key"]);
    for (const k of Object.keys(obj)) {
      if (!allowed.has(k)) {
        return {
          issue: createIssue(
            "CFG_UNKNOWN_KEY",
            `${path}.${k}`,
            stage,
            `Unknown property "${k}" on SecretRef object; expected only "source" and "key".`
          )
        };
      }
    }
    if (typeof obj["source"] !== "string" || typeof obj["key"] !== "string") {
      return {
        issue: createIssue(
          "CFG_INVALID_SECRET_REF",
          path,
          stage,
          'SecretRef object must provide string properties "source" ("env" | "vault") and "key".'
        )
      };
    }
    return validateSecretRefParts(obj["source"].trim(), obj["key"].trim(), path, stage);
  }

  return {
    issue: createIssue(
      "CFG_INVALID_SECRET_REF",
      path,
      stage,
      'Secret reference must be a "<source>:<key>" string or { source, key } object.'
    )
  };
}

function validateSecretRefParts(
  sourceRaw: string,
  key: string,
  path: string,
  stage: ConfigValidationStage
): { ref?: SecretRef; issue?: ConfigIssue } {
  if (!(SECRET_SOURCES as readonly string[]).includes(sourceRaw)) {
    return {
      issue: createIssue(
        "CFG_INVALID_SECRET_REF",
        path,
        stage,
        `Unsupported secret source "${sourceRaw}". Allowed sources: ${SECRET_SOURCES.join(", ")}.`
      )
    };
  }

  const source = sourceRaw as SecretSource;
  if (key.length === 0) {
    return {
      issue: createIssue(
        "CFG_INVALID_SECRET_REF",
        path,
        stage,
        `Secret reference for source "${source}" must include a non-empty key.`
      )
    };
  }

  if (source === "env" && !ENV_KEY_PATTERN.test(key)) {
    return {
      issue: createIssue(
        "CFG_INVALID_SECRET_REF",
        path,
        stage,
        `Environment secret key "${key}" must match ${ENV_KEY_PATTERN.source}.`
      )
    };
  }

  if (source === "vault" && !VAULT_KEY_PATTERN.test(key)) {
    return {
      issue: createIssue(
        "CFG_INVALID_SECRET_REF",
        path,
        stage,
        `Vault secret key "${key}" contains invalid characters.`
      )
    };
  }

  return { ref: { source, key } };
}

/**
 * Recursively inspects raw parsed YAML / override input and rejects any inline
 * secret keys (that are not *SecretRef) or embedded credential strings.
 * Never includes the offending secret value in the resulting error message.
 */
export function detectInlineSecretIssues(
  input: unknown,
  basePath = "",
  stage: ConfigValidationStage = "global"
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  walkForInlineSecrets(input, basePath, stage, issues);
  return issues;
}

function walkForInlineSecrets(
  node: unknown,
  path: string,
  stage: ConfigValidationStage,
  issues: ConfigIssue[]
): void {
  if (typeof node === "string") {
    for (const pattern of EMBEDDED_CREDENTIAL_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(node)) {
        issues.push(
          createIssue(
            "CFG_INLINE_SECRET_FORBIDDEN",
            path || "<root>",
            stage,
            "Embedded credentials or private keys are forbidden in configuration files; supply secrets exclusively through env/vault SecretRef."
          )
        );
        return;
      }
    }
    return;
  }

  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      walkForInlineSecrets(item, `${path}[${index}]`, stage, issues);
    });
    return;
  }

  if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key;
      const isSecretRefField = key.endsWith("SecretRef");

      if (!isSecretRefField && FORBIDDEN_INLINE_SECRET_KEY_PATTERN.test(key)) {
        issues.push(
          createIssue(
            "CFG_INLINE_SECRET_FORBIDDEN",
            childPath,
            stage,
            `Plaintext secret key "${key}" is forbidden in configuration; use a "*SecretRef" pointing to an environment variable or vault entry.`
          )
        );
        continue;
      }

      walkForInlineSecrets(value, childPath, stage, issues);
    }
  }
}

export function redactSecretsFromText(
  text: string,
  knownSecrets: readonly (RedactedSecret | string)[] = []
): string {
  let sanitized = text;

  for (const item of knownSecrets) {
    const raw = item instanceof RedactedSecret ? item.expose() : item;
    if (raw.length > 0) {
      sanitized = sanitized.split(raw).join(REDACTED_MARKER);
    }
  }

  for (const pattern of EMBEDDED_CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    sanitized = sanitized.replace(pattern, (match) => {
      if (match.includes("://")) {
        const schemeEnd = match.indexOf("://");
        return `${match.slice(0, schemeEnd + 3)}${REDACTED_MARKER}@`;
      }
      return REDACTED_MARKER;
    });
  }

  return sanitized;
}

export function assertNoSecretsInPromptPayload(
  payload: unknown,
  knownSecrets: readonly (RedactedSecret | string)[] = []
): void {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (serialized === undefined) {
    return;
  }

  for (const item of knownSecrets) {
    const raw = item instanceof RedactedSecret ? item.expose() : item;
    if (raw.length > 0 && serialized.includes(raw)) {
      throw new FactoryConfigError([
        createIssue(
          "CFG_SECRET_LEAK_PREVENTED",
          "promptPayload",
          "global",
          "Blocked outbound prompt payload because it contained a resolved secret value."
        )
      ]);
    }
  }

  for (const pattern of EMBEDDED_CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(serialized)) {
      throw new FactoryConfigError([
        createIssue(
          "CFG_SECRET_LEAK_PREVENTED",
          "promptPayload",
          "global",
          "Blocked outbound prompt payload because it matched a credential or private key pattern."
        )
      ]);
    }
  }
}

export function sanitizeConfigForLogging(config: FactoryConfig): Record<string, unknown> {
  return {
    schemaVersion: config.schemaVersion,
    paths: { ...config.paths },
    unity: { ...config.unity },
    database: {
      urlSecretRef: formatSecretRef(config.database.urlSecretRef),
      migrationUrlSecretRef: formatSecretRef(config.database.migrationUrlSecretRef),
      readOnlyUrlSecretRef: formatSecretRef(config.database.readOnlyUrlSecretRef),
      host: config.database.host,
      port: config.database.port,
      database: config.database.database,
      user: config.database.user,
      passwordSecretRef: formatSecretRef(config.database.passwordSecretRef),
      sslMode: config.database.sslMode,
      poolMax: config.database.poolMax,
      requireLeastPrivilegeRole: config.database.requireLeastPrivilegeRole
    },
    budgets: {
      deterministic: { ...config.budgets.deterministic },
      llm: {
        spec_generator: { ...config.budgets.llm.spec_generator },
        antigravity: { ...config.budgets.llm.antigravity },
        codex: { ...config.budgets.llm.codex }
      },
      errorSliceMaxBytes: config.budgets.errorSliceMaxBytes
    },
    routing: {
      deterministicKinds: [...config.routing.deterministicKinds],
      complexityToHandler: { ...config.routing.complexityToHandler },
      disallowDualLlmChain: config.routing.disallowDualLlmChain,
      onUnknownClassification: config.routing.onUnknownClassification
    },
    providers: {
      specGenerator: {
        provider: config.providers.specGenerator.provider,
        model: config.providers.specGenerator.model,
        endpoint: config.providers.specGenerator.endpoint,
        apiKeySecretRef: formatSecretRef(config.providers.specGenerator.apiKeySecretRef),
        promptCaching: config.providers.specGenerator.promptCaching
      },
      codex: {
        provider: config.providers.codex.provider,
        model: config.providers.codex.model,
        endpoint: config.providers.codex.endpoint,
        apiKeySecretRef: formatSecretRef(config.providers.codex.apiKeySecretRef),
        promptCaching: config.providers.codex.promptCaching
      },
      antigravity: {
        provider: config.providers.antigravity.provider,
        model: config.providers.antigravity.model,
        bridgeTransport: config.providers.antigravity.bridgeTransport,
        bridgeEndpoint: config.providers.antigravity.bridgeEndpoint,
        authTokenSecretRef: formatSecretRef(config.providers.antigravity.authTokenSecretRef),
        promptCaching: config.providers.antigravity.promptCaching
      }
    },
    toolAllowlists: {
      spec_generator: [...config.toolAllowlists.spec_generator],
      antigravity: [...config.toolAllowlists.antigravity],
      codex: [...config.toolAllowlists.codex],
      asset_script: [...config.toolAllowlists.asset_script],
      deniedTools: [...config.toolAllowlists.deniedTools]
    },
    reviewGate: { ...config.reviewGate },
    signing: {
      android: {
        keystorePathSecretRef: formatSecretRef(config.signing.android.keystorePathSecretRef),
        keystorePasswordSecretRef: formatSecretRef(
          config.signing.android.keystorePasswordSecretRef
        ),
        keyAliasSecretRef: formatSecretRef(config.signing.android.keyAliasSecretRef),
        keyPasswordSecretRef: formatSecretRef(config.signing.android.keyPasswordSecretRef),
        uploadCertSha256: config.signing.android.uploadCertSha256,
        uploadCertPath: config.signing.android.uploadCertPath,
        releaseCertSha256: config.signing.android.releaseCertSha256,
        releaseCertPath: config.signing.android.releaseCertPath,
        playAppSigningCertSha256: config.signing.android.playAppSigningCertSha256,
        allowedDebugCertSha256s: [...config.signing.android.allowedDebugCertSha256s],
        aabSignatureAlgorithm: config.signing.android.aabSignatureAlgorithm,
        zipalignPath: config.signing.android.zipalignPath,
        apksignerPath: config.signing.android.apksignerPath,
        jarsignerPath: config.signing.android.jarsignerPath,
        keytoolPath: config.signing.android.keytoolPath
      },
      approverIdentity:
        config.signing.approverIdentity !== undefined
          ? {
              trustedApprovers: config.signing.approverIdentity.trustedApprovers.map((entry) => ({
                actor: entry.actor,
                enabled: entry.enabled,
                revoked: entry.revoked,
                allowedActions: [...entry.allowedActions],
                allowedChannels: [...entry.allowedChannels],
                allowedStoreTargets: [...entry.allowedStoreTargets]
              })),
              signedApprovers: config.signing.approverIdentity.signedApprovers.map((entry) => ({
                keyId: entry.keyId,
                actor: entry.actor,
                algorithm: entry.algorithm,
                publicKeySource: entry.publicKeyPath !== undefined ? "file" : "inline_pem",
                publicKeyPath: entry.publicKeyPath,
                enabled: entry.enabled,
                revoked: entry.revoked,
                allowedActions: [...entry.allowedActions],
                allowedChannels: [...entry.allowedChannels],
                allowedStoreTargets: [...entry.allowedStoreTargets]
              })),
              revokedKeyIds: [...config.signing.approverIdentity.revokedKeyIds],
              revokedPublicKeySha256Count:
                config.signing.approverIdentity.revokedPublicKeySha256s.length,
              ciOidcIssuers: config.signing.approverIdentity.ciOidcIssuers.map((issuer) => ({
                id: issuer.id,
                issuer: issuer.issuer,
                audience: issuer.audience,
                enabled: issuer.enabled,
                allowedAlgorithms: [...issuer.allowedAlgorithms],
                hasJwksPath: issuer.jwksPath !== undefined,
                hasJwksUri: issuer.jwksUri !== undefined,
                pinnedPublicKeyCount: issuer.publicKeys.length,
                allowedWorkloadSubjects: [...issuer.allowedWorkloadSubjects],
                allowedRepositories: [...issuer.allowedRepositories],
                allowedWorkflowRefs: [...issuer.allowedWorkflowRefs],
                allowedEnvironments: [...issuer.allowedEnvironments],
                allowedRefs: [...issuer.allowedRefs],
                humanActorClaim: issuer.humanActorClaim,
                requireProtectedEnvironment: issuer.requireProtectedEnvironment,
                allowedActions: [...issuer.allowedActions],
                allowedChannels: [...issuer.allowedChannels],
                allowedStoreTargets: [...issuer.allowedStoreTargets],
                maxClockSkewSeconds: issuer.maxClockSkewSeconds,
                maxTokenLifetimeSeconds: issuer.maxTokenLifetimeSeconds,
                requireJti: issuer.requireJti
              })),
              policy: { ...config.signing.approverIdentity.policy }
            }
          : undefined
    }
  };
}

/**
 * Collects all `env:` SecretRef variable names configured in a `FactoryConfig`
 * so subprocess environment sanitizers (V4R-002) explicitly exclude them even if
 * they use custom operator-defined names.
 */
export function collectConfiguredSecretEnvKeys(config: FactoryConfig): readonly string[] {
  const refs: readonly (SecretRef | undefined)[] = [
    config.database.urlSecretRef,
    config.database.migrationUrlSecretRef,
    config.database.readOnlyUrlSecretRef,
    config.database.passwordSecretRef,
    config.providers.specGenerator.apiKeySecretRef,
    config.providers.codex.apiKeySecretRef,
    config.providers.antigravity.authTokenSecretRef,
    config.signing.android.keystorePathSecretRef,
    config.signing.android.keystorePasswordSecretRef,
    config.signing.android.keyAliasSecretRef,
    config.signing.android.keyPasswordSecretRef
  ];
  const keys = new Set<string>();
  for (const ref of refs) {
    if (ref !== undefined && ref.source === "env" && ref.key.trim().length > 0) {
      keys.add(ref.key.trim());
    }
  }
  return [...keys];
}
