/**
 * Shared least-privilege subprocess environment policy (V4R-002).
 *
 * Security invariants:
 * - NEVER spreads full `process.env` into child processes.
 * - Constructs an explicit allowlisted environment tailored to the operation profile:
 *   - `unity_execution` (Profile A): Unity Editor batchmode / build execution (zero DB, LLM, or signing secrets).
 *   - `signing_verify`  (Profile B): `zipalign`, `apksigner verify`, `jarsigner -verify`, `keytool` (zero signing passwords or unrelated secrets).
 *   - `signing_execute` (Profile C): `apksigner sign`, `jarsigner` sign ONLY (Profile B + explicitly scoped ephemeral signing env vars).
 *   - `static_check`    (Profile D): `dotnet`, `git`, `doctor`, and read-only OS probes (zero DB, LLM, or signing secrets).
 * - Deduplicates Windows environment variable names case-insensitively (preventing duplicate `PATH`/`Path` keys).
 * - Blocks sensitive runtime injection variables (`NODE_OPTIONS`, `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`).
 * - Blocks configured secret-store environment variable names and sensitive credential key patterns even if passed in `additionalEnv`.
 * - Never mutates the caller's or global `process.env` object.
 *
 * Important boundary:
 *   Environment filtering prevents unnecessary credential inheritance across subprocesses,
 *   but is NOT an OS-level filesystem or kernel sandbox.
 */

export type SubprocessEnvProfile =
  | "unity_execution"
  | "signing_verify"
  | "signing_execute"
  | "static_check";

export interface BuildSanitizedSubprocessEnvInput {
  readonly profile: SubprocessEnvProfile;
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  /** Optional non-secret operation overrides (still subject to secret & runtime-injection denylist). */
  readonly additionalEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * Ephemeral signing credential env vars admitted ONLY when `profile === "signing_execute"`.
   * Keys MUST match `FACTORY_SIGN_<NAME>_EPHEMERAL`.
   */
  readonly ephemeralSigningEnv?: Readonly<Record<string, string>>;
  /** Additional explicit env var names to exclude (e.g., all SecretRef keys configured in FactoryConfig). */
  readonly excludedKeys?: readonly string[];
  /** Target platform string (e.g., `process.platform`; defaults to `"win32"` when omitted). */
  readonly platform?: string;
}

const EPHEMERAL_SIGNING_KEY_PATTERN = /^FACTORY_SIGN_[A-Z0-9_]+_EPHEMERAL$/;

/**
 * Minimum OS variables required for legitimate Windows & POSIX process launch,
 * temp files, DLL/command lookup, and user profile directories.
 */
const BASE_OS_ALLOWLIST = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMDRIVE",
  "WINDIR",
  "ComSpec",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "USERNAME",
  "USER",
  "LOGNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "ALLUSERSPROFILE",
  "PUBLIC",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "ProgramW6432",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "CommonProgramW6432",
  "COMPUTERNAME",
  "USERDOMAIN",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ"
] as const;

const PROFILE_SPECIFIC_ALLOWLIST: Readonly<Record<SubprocessEnvProfile, readonly string[]>> = {
  unity_execution: [
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "ANDROID_NDK_HOME",
    "ANDROID_NDK_ROOT",
    "JAVA_HOME",
    "JDK_HOME",
    "GRADLE_USER_HOME",
    "DOTNET_ROOT",
    "DOTNET_CLI_HOME",
    "UNITY_EXECUTABLE_PATH",
    "UNITY_EDITOR_VERSION",
    "UNITY_HUB_PATH"
  ],
  signing_verify: [
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "JAVA_HOME",
    "JDK_HOME"
  ],
  signing_execute: [
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "JAVA_HOME",
    "JDK_HOME"
  ],
  static_check: [
    "ANDROID_HOME",
    "ANDROID_SDK_ROOT",
    "ANDROID_NDK_HOME",
    "ANDROID_NDK_ROOT",
    "JAVA_HOME",
    "JDK_HOME",
    "DOTNET_ROOT",
    "DOTNET_CLI_HOME",
    "DOTNET_CLI_TELEMETRY_OPTOUT",
    "DOTNET_NOLOGO",
    "DOTNET_SKIP_FIRST_TIME_EXPERIENCE",
    "MSBUILDSDKSPATH",
    "NUGET_PACKAGES",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "PSModulePath"
  ]
};

/**
 * Runtime option / library injection variables that must never be forwarded
 * indiscriminately to child toolchains (JDK, Node, native binaries).
 */
const FORBIDDEN_RUNTIME_INJECTION_KEYS = new Set<string>([
  "node_options",
  "node_extra_ca_certs",
  "java_tool_options",
  "_java_options",
  "jdk_java_options",
  "ibm_java_options",
  "gradle_opts",
  "ld_preload",
  "ld_library_path",
  "dyld_insert_libraries",
  "dyld_library_path"
]);

/**
 * Explicit credential & secret env-var patterns rejected across all profiles
 * (even if mistakenly supplied via `additionalEnv`).
 */
const FORBIDDEN_SECRET_KEY_PATTERNS: readonly RegExp[] = [
  /^FACTORY_DATABASE/i,
  /^DATABASE_URL$/i,
  /^PG(?:PASSWORD|USER|HOST|PORT|DATABASE|PASSFILE|SSLKEY)$/i,
  /^FACTORY_(?:SPEC|CODEX|ANTIGRAVITY)_/i,
  /^FACTORY_ANDROID_(?:KEYSTORE|KEY)_/i,
  /^FACTORY_IOS_/i,
  /^FACTORY_SIGN_/i,
  /^FACTORY_OIDC_/i,
  /^ACTIONS_ID_TOKEN_/i,
  /^FACTORY_DEV_PG_/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^GEMINI_API_KEY$/i,
  /^GOOGLE_API_KEY$/i,
  /^AZURE_OPENAI/i,
  /^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /(?:^|_)(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|ID_TOKEN|OIDC_TOKEN|PRIVATE_KEY|CREDENTIAL|CLIENT_SECRET)(?:$|_)/i
];

function normalizeEnvKey(key: string, isWindows: boolean): string {
  return isWindows ? key.toLowerCase() : key;
}

export function isForbiddenSubprocessEnvKey(
  key: string,
  extraExcludedLower: ReadonlySet<string> = new Set()
): boolean {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (FORBIDDEN_RUNTIME_INJECTION_KEYS.has(lower) || extraExcludedLower.has(lower)) {
    return true;
  }
  for (const pattern of FORBIDDEN_SECRET_KEY_PATTERNS) {
    if (pattern.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function buildParentLookup(
  parentEnv: Readonly<Record<string, string | undefined>>,
  isWindows: boolean
): ReadonlyMap<string, string> {
  const lookup = new Map<string, string>();
  for (const [rawKey, rawVal] of Object.entries(parentEnv)) {
    if (typeof rawVal !== "string") {
      continue;
    }
    const norm = normalizeEnvKey(rawKey, isWindows);
    // Preserve first match on Windows case collisions unless exact uppercase PATH matches later.
    if (!lookup.has(norm) || (isWindows && rawKey === "PATH")) {
      lookup.set(norm, rawVal);
    }
  }
  return lookup;
}

/**
 * Constructs a minimal, deterministic, least-privilege environment object for a child process.
 * Returns a brand-new plain object without mutating `parentEnv` or global `process.env`.
 */
export function buildSanitizedSubprocessEnv(
  input: BuildSanitizedSubprocessEnvInput
): Record<string, string> {
  const isWindows = (input.platform ?? "win32") === "win32";
  const excludedLower = new Set<string>();
  if (input.excludedKeys !== undefined) {
    for (const k of input.excludedKeys) {
      const trimmed = k.trim().toLowerCase();
      if (trimmed.length > 0) {
        excludedLower.add(trimmed);
      }
    }
  }

  const parentLookup = buildParentLookup(input.parentEnv, isWindows);
  const entries = new Map<string, { readonly key: string; readonly value: string }>();

  const setSafeEntry = (canonicalKey: string, value: string): void => {
    const norm = normalizeEnvKey(canonicalKey, isWindows);
    // On Windows, enforce single canonical key casing (e.g., never emit both PATH and Path).
    const existing = entries.get(norm);
    const finalKey = existing !== undefined ? existing.key : canonicalKey;
    entries.set(norm, { key: finalKey, value });
  };

  const allowedKeys = [
    ...BASE_OS_ALLOWLIST,
    ...PROFILE_SPECIFIC_ALLOWLIST[input.profile]
  ];

  for (const allowedKey of allowedKeys) {
    if (isForbiddenSubprocessEnvKey(allowedKey, excludedLower)) {
      continue;
    }
    const norm = normalizeEnvKey(allowedKey, isWindows);
    const value = parentLookup.get(norm);
    if (value !== undefined) {
      setSafeEntry(allowedKey, value);
    }
  }

  if (input.additionalEnv !== undefined) {
    for (const [rawKey, rawVal] of Object.entries(input.additionalEnv)) {
      if (typeof rawVal !== "string") {
        continue;
      }
      const trimmedKey = rawKey.trim();
      if (trimmedKey.length === 0) {
        continue;
      }
      if (isForbiddenSubprocessEnvKey(trimmedKey, excludedLower)) {
        continue;
      }
      setSafeEntry(trimmedKey, rawVal);
    }
  }

  // Ephemeral signing secrets are admitted STRICTLY for `signing_execute` (Profile C)
  // and ONLY for explicit `FACTORY_SIGN_*_EPHEMERAL` variable names.
  if (input.profile === "signing_execute" && input.ephemeralSigningEnv !== undefined) {
    for (const [rawKey, rawVal] of Object.entries(input.ephemeralSigningEnv)) {
      const trimmedKey = rawKey.trim();
      if (!EPHEMERAL_SIGNING_KEY_PATTERN.test(trimmedKey)) {
        throw new Error(
          `Refusing to inject non-ephemeral signing environment variable "${rawKey}" into signing subprocess.`
        );
      }
      if (typeof rawVal !== "string" || rawVal.length === 0) {
        continue;
      }
      setSafeEntry(trimmedKey, rawVal);
    }
  }

  const result: Record<string, string> = {};
  for (const { key, value } of entries.values()) {
    result[key] = value;
  }
  return result;
}
