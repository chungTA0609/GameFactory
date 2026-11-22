import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { detectInlineSecretIssues } from "../config/secrets.js";
import { GuardrailError } from "./errors.js";
import type { GuardrailPolicyConfig, PatchPolicyThresholds } from "./types.js";

export const DEFAULT_GUARDRAILS_POLICY_FILENAMES = [
  "guardrails.policy.yaml",
  "guardrails.policy.yml",
  "guardrails.policy.json"
] as const;

/**
 * Mandatory non-overridable directory segments blocked across all worker tasks
 * and runtime commits (aligned with FCT-P0-03 path-scope and FCT-P0-07 git-runner).
 */
export const MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  "library",
  "temp",
  "obj",
  "logs",
  "usersettings",
  "memorycaptures",
  "recordings",
  "build",
  "builds",
  "node_modules"
]);

export const MANDATORY_SECRET_DIRECTORY_SEGMENTS: ReadonlySet<string> = new Set([
  ".env",
  ".ssh",
  ".aws",
  ".gnupg",
  "secrets"
]);

export const MANDATORY_SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.(?:keystore|jks|p12|pfx|mobileprovision|pem|key|crt|cer|p8)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:credentials|service-account|keystore-passwords)\.(?:json|yaml|yml|properties|txt)$/i
];

export const MANDATORY_EXCLUDED_BUILD_OR_IDE_FILE_PATTERNS: readonly RegExp[] = [
  /\.(?:csproj|unityproj|sln|suo|user|userprefs|pidb|pdb|mdb|apk|aab|ipa|unitypackage)$/i
];

export const UNITY_SERIALIZED_YAML_PATTERN = /\.(?:unity|prefab)$/i;
export const UNITY_META_FILE_PATTERN = /\.meta$/i;

export const DEFAULT_ALLOWED_TEXT_PATCH_EXTENSIONS: readonly string[] = [
  ".cs",
  ".asmdef",
  ".asmref",
  ".shader",
  ".compute",
  ".hlsl",
  ".cginc",
  ".uss",
  ".uxml",
  ".json",
  ".txt",
  ".md",
  ".xml",
  ".yaml",
  ".yml"
];

export const PERMITTED_REGULAR_GIT_FILE_MODES: ReadonlySet<string> = new Set([
  "100644",
  "100755"
]);

export const DEFAULT_ALLOWED_GIT_FILE_MODES: readonly string[] = ["100644"];

export const DEFAULT_PATCH_POLICY: PatchPolicyThresholds = {
  maxPatchBytes: 256 * 1024,
  maxFilesPerPatch: 50,
  maxChangedLinesPerFile: 400,
  fullFileRewriteMinLines: 40,
  maxDeletedLineRatioForExistingFile: 0.9,
  allowedTextPatchExtensions: DEFAULT_ALLOWED_TEXT_PATCH_EXTENSIONS,
  allowedGitFileModes: DEFAULT_ALLOWED_GIT_FILE_MODES
};

export const DEFAULT_GUARDRAIL_POLICY: GuardrailPolicyConfig = {
  schemaVersion: "1.0",
  globalAllowlist: [
    "Assets/Scripts/**",
    "Assets/Editor/**",
    "Assets/Art/**",
    "Assets/Audio/**",
    "Assets/UI/**",
    "Assets/Shaders/**",
    "Assets/Resources/**",
    "Assets/Prefabs/**",
    "Assets/Scenes/**",
    "Packages/manifest.json",
    "Packages/packages-lock.json"
  ],
  additionalDenylist: [
    "ProjectSettings/ProjectVersion.txt",
    "factory.config.yaml",
    ".env",
    ".env.*"
  ],
  minWildcardPrefixSegments: 2,
  patchPolicy: DEFAULT_PATCH_POLICY
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown, fieldPath: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Guardrail policy field "${fieldPath}" must be an array of strings.`
    );
  }
  return value.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

function readPositiveInt(value: unknown, fieldPath: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Guardrail policy field "${fieldPath}" must be a positive integer.`
    );
  }
  return value;
}

function readUnitRatio(value: unknown, fieldPath: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Guardrail policy field "${fieldPath}" must be a number in (0, 1].`
    );
  }
  return value;
}

export function createGuardrailPolicy(
  overrides: Partial<{
    readonly globalAllowlist: readonly string[];
    readonly additionalDenylist: readonly string[];
    readonly minWildcardPrefixSegments: number;
    readonly patchPolicy: Partial<PatchPolicyThresholds>;
  }> = {}
): GuardrailPolicyConfig {
  const minWildcardPrefixSegments =
    overrides.minWildcardPrefixSegments ?? DEFAULT_GUARDRAIL_POLICY.minWildcardPrefixSegments;
  if (!Number.isInteger(minWildcardPrefixSegments) || minWildcardPrefixSegments < 1) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `minWildcardPrefixSegments must be an integer >= 1 (received ${String(minWildcardPrefixSegments)}).`
    );
  }

  const patchOverrides = overrides.patchPolicy ?? {};
  const allowedTextPatchExtensions = (
    patchOverrides.allowedTextPatchExtensions ?? DEFAULT_PATCH_POLICY.allowedTextPatchExtensions
  ).map((ext) => ext.trim().toLowerCase());

  for (const ext of allowedTextPatchExtensions) {
    if (ext === ".unity" || ext === ".prefab" || ext === ".meta") {
      throw new GuardrailError(
        "GRD_INVALID_POLICY",
        `Guardrail policy cannot enable direct text patches for "${ext}" (ADR-08).`
      );
    }
  }

  const rawAllowedModes =
    patchOverrides.allowedGitFileModes ?? DEFAULT_ALLOWED_GIT_FILE_MODES;
  const allowedGitFileModes: string[] = [];
  const seenModes = new Set<string>();
  for (const rawMode of rawAllowedModes) {
    const mode = rawMode.trim();
    if (!PERMITTED_REGULAR_GIT_FILE_MODES.has(mode)) {
      throw new GuardrailError(
        "GRD_INVALID_POLICY",
        `Guardrail policy field "patchPolicy.allowedGitFileModes" contains forbidden or invalid Git mode "${rawMode}"; only regular-file modes 100644 and 100755 may be authorized.`
      );
    }
    if (!seenModes.has(mode)) {
      seenModes.add(mode);
      allowedGitFileModes.push(mode);
    }
  }
  if (allowedGitFileModes.length === 0) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      'Guardrail policy field "patchPolicy.allowedGitFileModes" must authorize at least one regular Git file mode (100644 or 100755).'
    );
  }

  return {
    schemaVersion: "1.0",
    globalAllowlist: overrides.globalAllowlist ?? DEFAULT_GUARDRAIL_POLICY.globalAllowlist,
    additionalDenylist: overrides.additionalDenylist ?? DEFAULT_GUARDRAIL_POLICY.additionalDenylist,
    minWildcardPrefixSegments,
    patchPolicy: {
      maxPatchBytes: readPositiveInt(
        patchOverrides.maxPatchBytes ?? DEFAULT_PATCH_POLICY.maxPatchBytes,
        "patchPolicy.maxPatchBytes"
      ),
      maxFilesPerPatch: readPositiveInt(
        patchOverrides.maxFilesPerPatch ?? DEFAULT_PATCH_POLICY.maxFilesPerPatch,
        "patchPolicy.maxFilesPerPatch"
      ),
      maxChangedLinesPerFile: readPositiveInt(
        patchOverrides.maxChangedLinesPerFile ?? DEFAULT_PATCH_POLICY.maxChangedLinesPerFile,
        "patchPolicy.maxChangedLinesPerFile"
      ),
      fullFileRewriteMinLines: readPositiveInt(
        patchOverrides.fullFileRewriteMinLines ?? DEFAULT_PATCH_POLICY.fullFileRewriteMinLines,
        "patchPolicy.fullFileRewriteMinLines"
      ),
      maxDeletedLineRatioForExistingFile: readUnitRatio(
        patchOverrides.maxDeletedLineRatioForExistingFile ??
          DEFAULT_PATCH_POLICY.maxDeletedLineRatioForExistingFile,
        "patchPolicy.maxDeletedLineRatioForExistingFile"
      ),
      allowedTextPatchExtensions,
      allowedGitFileModes
    }
  };
}

export function loadGuardrailPolicyFromYaml(filePath: string): GuardrailPolicyConfig {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown read error";
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Failed to read guardrail policy file "${filePath}": ${detail}`
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "YAML syntax error";
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Failed to parse guardrail policy YAML "${filePath}": ${detail}`
    );
  }

  if (!isRecord(parsed)) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Guardrail policy "${filePath}" must be a YAML mapping object.`
    );
  }

  const inlineSecretIssues = detectInlineSecretIssues(parsed, "guardrails", "global");
  if (inlineSecretIssues.length > 0) {
    throw new GuardrailError(
      "GRD_POLICY_INLINE_SECRET",
      inlineSecretIssues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")
    );
  }

  if (parsed["schemaVersion"] !== "1.0") {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Unsupported guardrail policy schemaVersion "${String(parsed["schemaVersion"])}"; expected "1.0".`
    );
  }

  const patchRaw = parsed["patchPolicy"];
  let patchOverrides: Partial<PatchPolicyThresholds> | undefined;
  if (patchRaw !== undefined) {
    if (!isRecord(patchRaw)) {
      throw new GuardrailError("GRD_INVALID_POLICY", "patchPolicy must be a mapping object.");
    }
    patchOverrides = {
      ...(patchRaw["maxPatchBytes"] !== undefined
        ? { maxPatchBytes: readPositiveInt(patchRaw["maxPatchBytes"], "patchPolicy.maxPatchBytes") }
        : {}),
      ...(patchRaw["maxFilesPerPatch"] !== undefined
        ? {
            maxFilesPerPatch: readPositiveInt(
              patchRaw["maxFilesPerPatch"],
              "patchPolicy.maxFilesPerPatch"
            )
          }
        : {}),
      ...(patchRaw["maxChangedLinesPerFile"] !== undefined
        ? {
            maxChangedLinesPerFile: readPositiveInt(
              patchRaw["maxChangedLinesPerFile"],
              "patchPolicy.maxChangedLinesPerFile"
            )
          }
        : {}),
      ...(patchRaw["fullFileRewriteMinLines"] !== undefined
        ? {
            fullFileRewriteMinLines: readPositiveInt(
              patchRaw["fullFileRewriteMinLines"],
              "patchPolicy.fullFileRewriteMinLines"
            )
          }
        : {}),
      ...(patchRaw["maxDeletedLineRatioForExistingFile"] !== undefined
        ? {
            maxDeletedLineRatioForExistingFile: readUnitRatio(
              patchRaw["maxDeletedLineRatioForExistingFile"],
              "patchPolicy.maxDeletedLineRatioForExistingFile"
            )
          }
        : {}),
      ...(patchRaw["allowedTextPatchExtensions"] !== undefined
        ? {
            allowedTextPatchExtensions: readStringArray(
              patchRaw["allowedTextPatchExtensions"],
              "patchPolicy.allowedTextPatchExtensions"
            )
          }
        : {}),
      ...(patchRaw["allowedGitFileModes"] !== undefined
        ? {
            allowedGitFileModes: readStringArray(
              patchRaw["allowedGitFileModes"],
              "patchPolicy.allowedGitFileModes"
            )
          }
        : {})
    };
  }

  return createGuardrailPolicy({
    ...(parsed["globalAllowlist"] !== undefined
      ? { globalAllowlist: readStringArray(parsed["globalAllowlist"], "globalAllowlist") }
      : {}),
    ...(parsed["additionalDenylist"] !== undefined
      ? { additionalDenylist: readStringArray(parsed["additionalDenylist"], "additionalDenylist") }
      : {}),
    ...(parsed["minWildcardPrefixSegments"] !== undefined
      ? {
          minWildcardPrefixSegments: readPositiveInt(
            parsed["minWildcardPrefixSegments"],
            "minWildcardPrefixSegments"
          )
        }
      : {}),
    ...(patchOverrides !== undefined ? { patchPolicy: patchOverrides } : {})
  });
}

export interface ResolveGuardrailPolicyOptions {
  /** Highest precedence: explicit CLI --guardrails-policy path. */
  readonly explicitPath?: string | undefined;
  /** Candidate roots checked in order for default filenames (e.g. project repoRoot, cwd). */
  readonly searchRoots?: readonly string[];
  /** Environment map checked for FACTORY_GUARDRAILS_POLICY_PATH. Defaults to process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolvedGuardrailPolicyResult {
  readonly policy: GuardrailPolicyConfig;
  readonly source: "explicit" | "env" | "discovered" | "default";
  readonly resolvedPath: string | null;
}

/**
 * Deterministically resolves and loads the active guardrail policy (FCR-006).
 *
 * Precedence:
 * 1. Explicit CLI flag (`explicitPath`)
 * 2. Environment variable (`FACTORY_GUARDRAILS_POLICY_PATH`)
 * 3. Default file discovery (`guardrails.policy.yaml`, `guardrails.policy.yml`, `guardrails.policy.json`)
 * 4. Built-in `DEFAULT_GUARDRAIL_POLICY`
 *
 * Fails closed on any unreadable, invalid, or secret-bearing policy file (never silently falls back).
 */
export function resolveAndLoadGuardrailPolicy(
  options: ResolveGuardrailPolicyOptions = {}
): ResolvedGuardrailPolicyResult {
  const env = options.env ?? process.env;

  const explicitTrimmed = options.explicitPath?.trim();
  if (explicitTrimmed !== undefined && explicitTrimmed.length > 0) {
    const resolvedPath = resolve(explicitTrimmed);
    return {
      policy: loadGuardrailPolicyFromYaml(resolvedPath),
      source: "explicit",
      resolvedPath
    };
  }

  const envPath = env["FACTORY_GUARDRAILS_POLICY_PATH"]?.trim();
  if (envPath !== undefined && envPath.length > 0) {
    const resolvedPath = resolve(envPath);
    return {
      policy: loadGuardrailPolicyFromYaml(resolvedPath),
      source: "env",
      resolvedPath
    };
  }

  const candidateRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const rawRoot of options.searchRoots ?? [process.cwd()]) {
    const trimmed = rawRoot.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const resolvedRoot = resolve(trimmed);
    const key = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
    if (!seenRoots.has(key)) {
      seenRoots.add(key);
      candidateRoots.push(resolvedRoot);
    }
  }

  for (const root of candidateRoots) {
    for (const filename of DEFAULT_GUARDRAILS_POLICY_FILENAMES) {
      const candidatePath = resolve(root, filename);
      if (existsSync(candidatePath)) {
        return {
          policy: loadGuardrailPolicyFromYaml(candidatePath),
          source: "discovered",
          resolvedPath: candidatePath
        };
      }
    }
  }

  return {
    policy: DEFAULT_GUARDRAIL_POLICY,
    source: "default",
    resolvedPath: null
  };
}
