import { createDiagnostic, type ValidationDiagnostic } from "./errors.js";

const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

const FORBIDDEN_SEGMENT_NAMES = new Set([
  ".git",
  ".env",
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

const FORBIDDEN_SECRET_EXTENSION_PATTERN =
  /\.(?:keystore|jks|p12|mobileprovision|pem|key)$/i;

const UNITY_SERIALIZED_YAML_EXTENSION_PATTERN = /\.(?:unity|prefab|meta)$/i;
const EXACT_FILE_LEAF_PATTERN = /^[^.].*\.[^.]+$/;
const DEFAULT_MIN_DIRECTORY_PREFIX_SEGMENTS = 2;

export interface PathScopeValidationOptions {
  /**
   * Optional allowlist prefixes or glob patterns (for example ["Assets/Scripts/**", "Assets/Editor/**"]).
   * Every validated path/pattern must reside within at least one allowlist entry when provided.
   */
  readonly allowedScopePrefixes?: readonly string[];
  /** Optional denylist prefixes or glob patterns. */
  readonly deniedScopePrefixes?: readonly string[];
  /** Reject direct targeting of .unity, .prefab, or .meta files (ADR-08). Defaults to true. */
  readonly forbidUnityYamlTargets?: boolean;
  /** Whether glob wildcards (* or **) are permitted in the validated value. Defaults to true. */
  readonly allowGlobWildcards?: boolean;
  /**
   * Minimum explicit static directory segments required for any rule authorizing a directory
   * subtree (whether via wildcards like `Assets/**` or bare directory prefixes like `Assets`).
   * Defaults to 2 (matching FCT-P0-08 `minWildcardPrefixSegments`).
   */
  readonly minDirectoryPrefixSegments?: number;
}

export interface NormalizedScopeEntry {
  readonly raw: string;
  readonly normalized: string;
  readonly staticPrefix: string;
}

function extractStaticPrefix(normalized: string): string {
  const segments = normalized.split("/");
  const prefixSegments: string[] = [];
  for (const segment of segments) {
    if (segment.includes("*") || segment.includes("?")) {
      break;
    }
    prefixSegments.push(segment);
  }
  return prefixSegments.join("/");
}

function normalizeAllowlistPattern(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const slashNormalized = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  if (
    slashNormalized.startsWith("/") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed) ||
    slashNormalized.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    return undefined;
  }
  const stripped = slashNormalized.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
  if (stripped.includes("*") || stripped.includes("?")) {
    return extractStaticPrefix(stripped);
  }
  return stripped;
}

function isWithinPrefix(candidatePath: string, allowedPrefix: string): boolean {
  const candidateLower = candidatePath.toLowerCase();
  const prefixLower = allowedPrefix.toLowerCase();
  if (prefixLower.length === 0) {
    return false;
  }
  return candidateLower === prefixLower || candidateLower.startsWith(`${prefixLower}/`);
}

export function validateScopedPath(
  rawInput: unknown,
  diagnosticPath: string,
  options: PathScopeValidationOptions = {}
): { entry?: NormalizedScopeEntry; diagnostics: ValidationDiagnostic[] } {
  const diagnostics: ValidationDiagnostic[] = [];
  const forbidUnityYamlTargets = options.forbidUnityYamlTargets ?? true;
  const allowGlobWildcards = options.allowGlobWildcards ?? true;

  if (typeof rawInput !== "string") {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_TYPE",
        diagnosticPath,
        "Path scope entry must be a string."
      )
    );
    return { diagnostics };
  }

  if (rawInput.length === 0 || rawInput !== rawInput.trim()) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        "Path scope entry must be non-empty without leading or trailing whitespace."
      )
    );
    return { diagnostics };
  }

  if (CONTROL_CHAR_PATTERN.test(rawInput)) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        "Path scope entry contains forbidden control characters."
      )
    );
    return { diagnostics };
  }

  // Reject Windows drive-qualified (C:\..., C:/..., C:foo), UNC (\\server\share), device (\\?\...),
  // root-relative (/..., \...), and home-relative (~, ~/...) paths.
  if (
    WINDOWS_DRIVE_PATTERN.test(rawInput) ||
    rawInput.startsWith("/") ||
    rawInput.startsWith("\\") ||
    rawInput === "~" ||
    rawInput.startsWith("~/") ||
    rawInput.startsWith("~\\")
  ) {
    diagnostics.push(
      createDiagnostic(
        "CTR_ABSOLUTE_PATH_FORBIDDEN",
        diagnosticPath,
        `Absolute, UNC, or drive-qualified path "${rawInput}" is forbidden; use a repository-relative path.`
      )
    );
    return { diagnostics };
  }

  const normalized = rawInput.replaceAll("\\", "/");
  if (normalized.includes("//")) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        `Path "${rawInput}" contains empty path segments ("//").`
      )
    );
    return { diagnostics };
  }

  const hasTrailingSlash = normalized.endsWith("/");
  const withoutTrailingSlash = normalized.replace(/\/+$/, "");
  if (withoutTrailingSlash.length === 0) {
    diagnostics.push(
      createDiagnostic(
        "CTR_ABSOLUTE_PATH_FORBIDDEN",
        diagnosticPath,
        `Path "${rawInput}" resolves to repository root and is forbidden.`
      )
    );
    return { diagnostics };
  }

  const segments = withoutTrailingSlash.split("/");
  for (const segment of segments) {
    if (segment === ".." || segment === ".") {
      diagnostics.push(
        createDiagnostic(
          "CTR_PATH_TRAVERSAL_FORBIDDEN",
          diagnosticPath,
          `Path traversal segment "${segment}" is forbidden in "${rawInput}".`
        )
      );
      return { diagnostics };
    }
    if (segment.includes(":")) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          diagnosticPath,
          `Path segment "${segment}" in "${rawInput}" contains forbidden colon character.`
        )
      );
      return { diagnostics };
    }
  }

  const hasWildcard = withoutTrailingSlash.includes("*") || withoutTrailingSlash.includes("?");
  if (!allowGlobWildcards && hasWildcard) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        `Glob wildcards are not permitted in concrete path "${rawInput}".`
      )
    );
    return { diagnostics };
  }

  const minDirectoryPrefixSegments =
    options.minDirectoryPrefixSegments ?? DEFAULT_MIN_DIRECTORY_PREFIX_SEGMENTS;
  if (!Number.isInteger(minDirectoryPrefixSegments) || minDirectoryPrefixSegments < 1) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        `minDirectoryPrefixSegments must be a positive integer (received ${String(minDirectoryPrefixSegments)}).`
      )
    );
    return { diagnostics };
  }
  const staticPrefix = extractStaticPrefix(withoutTrailingSlash);
  const staticPrefixSegments = staticPrefix.length > 0 ? staticPrefix.split("/") : [];

  if (staticPrefixSegments.length === 0) {
    diagnostics.push(
      createDiagnostic(
        "CTR_OVERBROAD_SCOPE_WILDCARD",
        diagnosticPath,
        `Uncontrolled root wildcard "${rawInput}" is forbidden; scope must start with an explicit allowed directory prefix.`
      )
    );
    return { diagnostics };
  }

  const leafSegment = segments[segments.length - 1] ?? "";
  const isExactFileRule =
    !hasWildcard && !hasTrailingSlash && EXACT_FILE_LEAF_PATTERN.test(leafSegment);

  if (hasWildcard) {
    if (staticPrefixSegments.length < minDirectoryPrefixSegments) {
      diagnostics.push(
        createDiagnostic(
          "CTR_OVERBROAD_SCOPE_WILDCARD",
          diagnosticPath,
          `Overbroad wildcard scope "${rawInput}" is forbidden; wildcard scopes must anchor at least ${minDirectoryPrefixSegments} explicit directory segment(s).`
        )
      );
      return { diagnostics };
    }
    if (segments.filter((segment) => segment === "**").length > 1) {
      diagnostics.push(
        createDiagnostic(
          "CTR_OVERBROAD_SCOPE_WILDCARD",
          diagnosticPath,
          `Scope "${rawInput}" uses multiple "**" wildcards and is overly broad.`
        )
      );
      return { diagnostics };
    }
  } else if (!isExactFileRule && segments.length < minDirectoryPrefixSegments) {
    diagnostics.push(
      createDiagnostic(
        "CTR_OVERBROAD_SCOPE_WILDCARD",
        diagnosticPath,
        `Overbroad directory scope "${rawInput}" is forbidden; directory scopes must anchor at least ${minDirectoryPrefixSegments} explicit directory segment(s).`
      )
    );
    return { diagnostics };
  }

  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (FORBIDDEN_SEGMENT_NAMES.has(lower) || lower.startsWith(".env.")) {
      diagnostics.push(
        createDiagnostic(
          "CTR_FORBIDDEN_SCOPE_PATH",
          diagnosticPath,
          `Protected directory or secret file segment "${segment}" is forbidden in scope "${rawInput}".`
        )
      );
      return { diagnostics };
    }
    if (FORBIDDEN_SECRET_EXTENSION_PATTERN.test(segment)) {
      diagnostics.push(
        createDiagnostic(
          "CTR_FORBIDDEN_SCOPE_PATH",
          diagnosticPath,
          `Credential or signing key file "${rawInput}" cannot be targeted by task scope.`
        )
      );
      return { diagnostics };
    }
  }

  if (forbidUnityYamlTargets && UNITY_SERIALIZED_YAML_EXTENSION_PATTERN.test(withoutTrailingSlash)) {
    diagnostics.push(
      createDiagnostic(
        "CTR_UNITY_YAML_SCOPE_FORBIDDEN",
        diagnosticPath,
        `Direct targeting of Unity serialized YAML or .meta file "${rawInput}" is forbidden (ADR-08).`
      )
    );
    return { diagnostics };
  }

  if (options.deniedScopePrefixes !== undefined) {
    for (const rawDenied of options.deniedScopePrefixes) {
      const deniedPrefix = normalizeAllowlistPattern(rawDenied);
      if (deniedPrefix !== undefined && isWithinPrefix(staticPrefix, deniedPrefix)) {
        diagnostics.push(
          createDiagnostic(
            "CTR_FORBIDDEN_SCOPE_PATH",
            diagnosticPath,
            `Path "${rawInput}" matches denied scope prefix "${rawDenied}".`
          )
        );
        return { diagnostics };
      }
    }
  }

  if (options.allowedScopePrefixes !== undefined) {
    const normalizedAllowlist = options.allowedScopePrefixes
      .map((entry) => normalizeAllowlistPattern(entry))
      .filter((entry): entry is string => entry !== undefined && entry.length > 0);

    const allowed = normalizedAllowlist.some((prefix) => isWithinPrefix(staticPrefix, prefix));
    if (!allowed) {
      diagnostics.push(
        createDiagnostic(
          "CTR_SCOPE_OUTSIDE_ALLOWLIST",
          diagnosticPath,
          `Path "${rawInput}" is outside configured allowed scope prefixes (${options.allowedScopePrefixes.join(", ") || "none"}).`
        )
      );
      return { diagnostics };
    }
  }

  return {
    entry: {
      raw: rawInput,
      normalized: withoutTrailingSlash,
      staticPrefix
    },
    diagnostics
  };
}
