import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { GuardrailError } from "./errors.js";
import {
  DEFAULT_GUARDRAIL_POLICY,
  MANDATORY_EXCLUDED_BUILD_OR_IDE_FILE_PATTERNS,
  MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS,
  MANDATORY_SECRET_DIRECTORY_SEGMENTS,
  MANDATORY_SECRET_FILE_PATTERNS,
  UNITY_META_FILE_PATTERN,
  UNITY_SERIALIZED_YAML_PATTERN
} from "./policy.js";
import type {
  CanonicalPathCheckResult,
  CompiledScopeRule,
  GuardrailPolicyConfig,
  GuardrailViolation,
  ScopeRuleMatchKind,
  WorktreeLeafKind,
  WorktreePathInspectionResult
} from "./types.js";

const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const EXACT_FILE_LEAF_PATTERN = /^[^.].*\.[^.]+$/;
const APPROVED_UNITY_ROOT_PREFIXES = ["Assets/", "Packages/", "ProjectSettings/"] as const;

/**
 * Path relative to the Unity project directory (e.g. `Assets/Scenes/ItemSelectionSlice.unity`).
 * Used exclusively by Unity Editor APIs and Unity job descriptors.
 */
export type UnityProjectRelativePath = string;

/**
 * Path relative to the Git repository / worktree root (e.g. `unity/Assets/Scenes/ItemSelectionSlice.unity`).
 * Used exclusively by Git diff inspection, scope guardrails, and worktree enforcement.
 */
export type RepositoryRelativePath = string;

/**
 * Validates and normalizes the Control-Plane-approved repository-relative prefix of a
 * Unity project (e.g. `""` for root-level Unity projects or `"unity"` for a nested project).
 * Rejects traversal, absolute/drive paths, wildcards, control chars, colons, and forbidden segments.
 */
export function normalizeUnityProjectRootPrefix(rawPrefix: string | undefined): string {
  if (rawPrefix === undefined) {
    return "";
  }
  const trimmed = rawPrefix.trim();
  if (trimmed.length === 0 || trimmed === ".") {
    return "";
  }
  const lexical = validateLexicalRelativePath(trimmed, { allowWildcards: false });
  if (lexical.normalized === null) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `Invalid unityProjectRelativePath "${rawPrefix}": ${lexical.violations.map((v) => v.message).join("; ")}`,
      { rejectedPaths: [rawPrefix] }
    );
  }
  for (const seg of lexical.normalized.split("/")) {
    const lower = seg.toLowerCase();
    if (
      MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS.has(lower) ||
      MANDATORY_SECRET_DIRECTORY_SEGMENTS.has(lower) ||
      lower.startsWith(".env.")
    ) {
      throw new GuardrailError(
        "GRD_INVALID_POLICY",
        `unityProjectRelativePath "${rawPrefix}" contains forbidden segment "${seg}".`,
        { rejectedPaths: [rawPrefix] }
      );
    }
  }
  return lexical.normalized;
}

/**
 * Authoritative conversion from `UnityProjectRelativePath` (`Assets/...`) to
 * `RepositoryRelativePath` (`<prefix>/Assets/...` or `Assets/...` when root-level).
 */
export function unityRelativePathToRepositoryRelativePath(
  unityProjectRelativePrefix: string | undefined,
  unityRelativePath: UnityProjectRelativePath
): RepositoryRelativePath {
  const prefix = normalizeUnityProjectRootPrefix(unityProjectRelativePrefix);
  const lexical = validateConcreteRelativePath(unityRelativePath);
  if (lexical.normalized === null) {
    throw new GuardrailError(
      "GRD_INVALID_INPUT",
      `Invalid UnityProjectRelativePath "${unityRelativePath}": ${lexical.violations.map((v) => v.message).join("; ")}`,
      { rejectedPaths: [unityRelativePath] }
    );
  }
  return prefix.length > 0 ? `${prefix}/${lexical.normalized}` : lexical.normalized;
}

/**
 * Authoritative conversion from `RepositoryRelativePath` to `UnityProjectRelativePath`.
 * Returns `null` if the repository path lies outside the approved Unity project directory.
 */
export function repositoryRelativePathToUnityRelativePath(
  unityProjectRelativePrefix: string | undefined,
  repoRelativePath: RepositoryRelativePath
): UnityProjectRelativePath | null {
  const prefix = normalizeUnityProjectRootPrefix(unityProjectRelativePrefix);
  const lexical = validateConcreteRelativePath(repoRelativePath);
  if (lexical.normalized === null) {
    throw new GuardrailError(
      "GRD_INVALID_INPUT",
      `Invalid RepositoryRelativePath "${repoRelativePath}": ${lexical.violations.map((v) => v.message).join("; ")}`,
      { rejectedPaths: [repoRelativePath] }
    );
  }
  if (prefix.length === 0) {
    return lexical.normalized;
  }
  const normalizedTarget = lexical.normalized;
  const targetCmp = process.platform === "win32" ? normalizedTarget.toLowerCase() : normalizedTarget;
  const prefixCmp = `${process.platform === "win32" ? prefix.toLowerCase() : prefix}/`;
  if (!targetCmp.startsWith(prefixCmp)) {
    return null;
  }
  return normalizedTarget.slice(prefix.length + 1);
}

/**
 * Projects a single Unity-project-relative scope rule (starting with `Assets/`, `Packages/`,
 * or `ProjectSettings/`) into repository-relative coordinates for an approved nested Unity
 * project root (e.g. `unity/Assets/Scenes/**`).
 *
 * Security invariants:
 * - Only the Control Plane's validated `unityProjectRelativePrefix` is applied.
 * - Never widens scope to `<prefix>/**` or outside approved Unity roots.
 * - Preserves traversal/wildcard/exact-file validation unchanged.
 */
export function projectUnityScopePatternToRepositoryScope(
  rawPattern: string,
  unityProjectRelativePrefix: string | undefined
): string {
  const prefix = normalizeUnityProjectRootPrefix(unityProjectRelativePrefix);
  const trimmed = rawPattern.trim();
  if (prefix.length === 0 || trimmed.length === 0) {
    return trimmed;
  }
  const slashNormalized = trimmed.replaceAll("\\", "/");
  const lower = slashNormalized.toLowerCase();
  const prefixLower = `${prefix.toLowerCase()}/`;
  if (lower.startsWith(prefixLower)) {
    return slashNormalized;
  }
  const matchesUnityRoot = APPROVED_UNITY_ROOT_PREFIXES.some((root) =>
    lower.startsWith(root.toLowerCase())
  );
  return matchesUnityRoot ? `${prefix}/${slashNormalized}` : trimmed;
}

/**
 * Projects an allowlist or denylist into repository-relative coordinates when a project's
 * Unity root resides in an approved repository subdirectory.
 */
export function resolveScopedAllowlistForUnityProject(
  patterns: readonly string[],
  unityProjectRelativePrefix: string | undefined
): readonly string[] {
  const prefix = normalizeUnityProjectRootPrefix(unityProjectRelativePrefix);
  if (prefix.length === 0) {
    return patterns;
  }
  const projected: string[] = [];
  const seen = new Set<string>();
  for (const raw of patterns) {
    const mapped = projectUnityScopePatternToRepositoryScope(raw, prefix);
    const key = process.platform === "win32" ? mapped.toLowerCase() : mapped;
    if (!seen.has(key)) {
      seen.add(key);
      projected.push(mapped);
    }
  }
  return projected;
}

/**
 * Returns a repository-relative view of a `GuardrailPolicyConfig` for an approved nested
 * Unity project root while preserving all mandatory denylist and patch policy constraints.
 */
export function resolveGuardrailPolicyForUnityProject(
  policy: GuardrailPolicyConfig,
  unityProjectRelativePrefix: string | undefined
): GuardrailPolicyConfig {
  const prefix = normalizeUnityProjectRootPrefix(unityProjectRelativePrefix);
  if (prefix.length === 0) {
    return policy;
  }
  return {
    ...policy,
    globalAllowlist: resolveScopedAllowlistForUnityProject(policy.globalAllowlist, prefix),
    additionalDenylist: resolveScopedAllowlistForUnityProject(policy.additionalDenylist, prefix)
  };
}

export function normalizeForFsCompare(absPath: string): string {
  const resolved = resolve(absPath);
  if (process.platform === "win32") {
    return resolved.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  }
  return resolved.replace(/\/+$/, "");
}

export function isWithinDirectory(rootAbs: string, candidateAbs: string): boolean {
  const rel = relative(resolve(rootAbs), resolve(candidateAbs));
  if (rel === "") {
    return false;
  }
  return !rel.startsWith("..") && !isAbsolute(rel);
}

function matchSegmentWildcard(patternSegment: string, targetSegment: string): boolean {
  const p = process.platform === "win32" ? patternSegment.toLowerCase() : patternSegment;
  const t = process.platform === "win32" ? targetSegment.toLowerCase() : targetSegment;

  // Linear-time wildcard matcher for '*' and '?' inside one path segment (no RegExp ReDoS).
  let pi = 0;
  let ti = 0;
  let starIndex = -1;
  let matchIndex = 0;

  while (ti < t.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === t[ti])) {
      pi += 1;
      ti += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIndex = pi;
      matchIndex = ti;
      pi += 1;
    } else if (starIndex !== -1) {
      pi = starIndex + 1;
      matchIndex += 1;
      ti = matchIndex;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") {
    pi += 1;
  }
  return pi === p.length;
}

function matchSegmentsRecursive(
  patternSegments: readonly string[],
  targetSegments: readonly string[],
  pi: number,
  ti: number,
  memo: Map<string, boolean>
): boolean {
  const key = `${pi}:${ti}`;
  const cached = memo.get(key);
  if (cached !== undefined) {
    return cached;
  }

  let matched = false;
  if (pi === patternSegments.length && ti === targetSegments.length) {
    matched = true;
  } else if (pi < patternSegments.length && patternSegments[pi] === "**") {
    // '**' matches zero or more path segments.
    matched =
      matchSegmentsRecursive(patternSegments, targetSegments, pi + 1, ti, memo) ||
      (ti < targetSegments.length &&
        matchSegmentsRecursive(patternSegments, targetSegments, pi, ti + 1, memo));
  } else if (pi < patternSegments.length && ti < targetSegments.length) {
    if (matchSegmentWildcard(patternSegments[pi]!, targetSegments[ti]!)) {
      matched = matchSegmentsRecursive(patternSegments, targetSegments, pi + 1, ti + 1, memo);
    }
  }

  memo.set(key, matched);
  return matched;
}

function segmentsEqualForPlatform(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function matchScopeRule(rule: CompiledScopeRule, normalizedPath: string): boolean {
  const targetSegments = normalizedPath.split("/");
  if (rule.matchKind === "exact_file") {
    // Exact-file rule matches ONLY that concrete path, never descendants beneath it.
    if (targetSegments.length !== rule.segments.length) {
      return false;
    }
    for (let i = 0; i < rule.segments.length; i += 1) {
      if (!segmentsEqualForPlatform(rule.segments[i]!, targetSegments[i]!)) {
        return false;
      }
    }
    return true;
  }

  if (rule.matchKind === "directory_prefix") {
    // Directory-prefix rule matches the directory itself (for companion .meta) or descendants.
    if (targetSegments.length < rule.segments.length) {
      return false;
    }
    for (let i = 0; i < rule.segments.length; i += 1) {
      if (!segmentsEqualForPlatform(rule.segments[i]!, targetSegments[i]!)) {
        return false;
      }
    }
    return true;
  }

  return matchSegmentsRecursive(rule.segments, targetSegments, 0, 0, new Map());
}

function validateLexicalRelativePath(
  rawPath: string,
  options: { readonly allowWildcards: boolean }
): { readonly normalized: string | null; readonly violations: readonly GuardrailViolation[] } {
  const violations: GuardrailViolation[] = [];

  if (rawPath.length === 0 || rawPath.trim().length === 0) {
    violations.push({
      code: "GRD_PATH_INVALID",
      path: rawPath,
      message: "Path must be non-empty."
    });
    return { normalized: null, violations };
  }

  if (CONTROL_CHAR_PATTERN.test(rawPath)) {
    violations.push({
      code: "GRD_PATH_INVALID",
      path: rawPath,
      message: "Path contains forbidden control characters or NUL bytes."
    });
    return { normalized: null, violations };
  }

  if (
    WINDOWS_DRIVE_PATTERN.test(rawPath) ||
    rawPath.startsWith("/") ||
    rawPath.startsWith("\\") ||
    rawPath === "~" ||
    rawPath.startsWith("~/") ||
    rawPath.startsWith("~\\")
  ) {
    violations.push({
      code: "GRD_ABSOLUTE_PATH",
      path: rawPath,
      message: `Absolute, UNC, drive-qualified, or home-relative path "${rawPath}" is forbidden.`
    });
    return { normalized: null, violations };
  }

  const slashNormalized = rawPath.replaceAll("\\", "/");
  if (slashNormalized.includes("//")) {
    violations.push({
      code: "GRD_PATH_INVALID",
      path: rawPath,
      message: `Path "${rawPath}" contains empty segments ("//").`
    });
    return { normalized: null, violations };
  }

  const withoutTrailingSlash = slashNormalized.replace(/\/+$/, "");
  if (withoutTrailingSlash.length === 0) {
    violations.push({
      code: "GRD_ABSOLUTE_PATH",
      path: rawPath,
      message: `Path "${rawPath}" resolves to the repository root.`
    });
    return { normalized: null, violations };
  }

  const segments = withoutTrailingSlash.split("/");
  for (const segment of segments) {
    if (segment === ".." || segment === ".") {
      violations.push({
        code: "GRD_PATH_TRAVERSAL",
        path: rawPath,
        message: `Path traversal segment "${segment}" is forbidden in "${rawPath}".`
      });
      return { normalized: null, violations };
    }
    if (segment.includes(":")) {
      violations.push({
        code: "GRD_PATH_INVALID",
        path: rawPath,
        message: `Path segment "${segment}" contains forbidden colon / alternate data stream syntax.`
      });
      return { normalized: null, violations };
    }
    if (!options.allowWildcards && (segment.includes("*") || segment.includes("?"))) {
      violations.push({
        code: "GRD_PATH_INVALID",
        path: rawPath,
        message: `Concrete path "${rawPath}" cannot contain wildcard characters.`
      });
      return { normalized: null, violations };
    }
  }

  return { normalized: withoutTrailingSlash, violations };
}

function classifyScopeMatchKind(
  trimmedRaw: string,
  segments: readonly string[],
  hasWildcard: boolean
): ScopeRuleMatchKind {
  if (hasWildcard) {
    return "glob";
  }
  const hasTrailingSlash = trimmedRaw.endsWith("/") || trimmedRaw.endsWith("\\");
  if (hasTrailingSlash) {
    return "directory_prefix";
  }
  const leaf = segments[segments.length - 1] ?? "";
  return EXACT_FILE_LEAF_PATTERN.test(leaf) ? "exact_file" : "directory_prefix";
}

/**
 * Compiles task-scoped or policy allowlist patterns and rejects path traversal,
 * absolute paths, uncontrolled wildcards (`*`, `**`, `Assets/**`), AND overbroad
 * bare directory roots (`Assets`, `Assets/`) that authorize a subtree below the
 * configured `minWildcardPrefixSegments` depth.
 */
export function compileScopeAllowlist(
  patterns: readonly string[],
  options: { readonly minWildcardPrefixSegments?: number; readonly label?: string } = {}
): readonly CompiledScopeRule[] {
  const minPrefix = options.minWildcardPrefixSegments ?? DEFAULT_GUARDRAIL_POLICY.minWildcardPrefixSegments;
  if (!Number.isInteger(minPrefix) || minPrefix < 1) {
    throw new GuardrailError(
      "GRD_INVALID_POLICY",
      `minWildcardPrefixSegments must be an integer >= 1 (received ${String(minPrefix)}).`
    );
  }
  const label = options.label ?? "allowlist";
  const compiled: CompiledScopeRule[] = [];

  for (const raw of patterns) {
    const trimmed = raw.trim();
    const lexical = validateLexicalRelativePath(trimmed, { allowWildcards: true });
    if (lexical.normalized === null) {
      throw new GuardrailError(
        "GRD_INVALID_POLICY",
        `Invalid ${label} entry "${raw}": ${lexical.violations.map((v) => v.message).join("; ")}`,
        { rejectedPaths: [raw] }
      );
    }

    const segments = lexical.normalized.split("/");
    const hasWildcard = segments.some((seg) => seg.includes("*") || seg.includes("?"));
    const staticPrefixSegments: string[] = [];
    for (const seg of segments) {
      if (seg.includes("*") || seg.includes("?")) {
        break;
      }
      staticPrefixSegments.push(seg);
    }

    const matchKind = classifyScopeMatchKind(trimmed, segments, hasWildcard);

    if (matchKind === "glob") {
      if (staticPrefixSegments.length === 0 || staticPrefixSegments.length < minPrefix) {
        throw new GuardrailError(
          "GRD_OVERBROAD_WILDCARD",
          `Overbroad wildcard "${raw}" in ${label} is forbidden: wildcard patterns must anchor at least ${minPrefix} explicit directory segment(s).`,
          { rejectedPaths: [raw] }
        );
      }
      if (segments.filter((seg) => seg === "**").length > 1) {
        throw new GuardrailError(
          "GRD_OVERBROAD_WILDCARD",
          `Allowlist entry "${raw}" in ${label} uses multiple "**" segments and is overly broad.`,
          { rejectedPaths: [raw] }
        );
      }
    } else if (matchKind === "directory_prefix") {
      if (segments.length < minPrefix) {
        throw new GuardrailError(
          "GRD_OVERBROAD_WILDCARD",
          `Overbroad directory scope "${raw}" in ${label} is forbidden: directory prefix rules must anchor at least ${minPrefix} explicit directory segment(s) (equivalent to "${lexical.normalized}/**").`,
          { rejectedPaths: [raw] }
        );
      }
    }

    compiled.push({
      raw,
      normalized: lexical.normalized,
      matchKind,
      hasWildcard,
      staticPrefixSegments,
      segments
    });
  }

  return compiled;
}

/**
 * Compiles denylist patterns (allows narrow root patterns such as `.env` or `.env.*`
 * because denylists only restrict access rather than grant access).
 */
export function compileDenylistPatterns(patterns: readonly string[]): readonly CompiledScopeRule[] {
  const compiled: CompiledScopeRule[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const lexical = validateLexicalRelativePath(trimmed, { allowWildcards: true });
    if (lexical.normalized === null) {
      throw new GuardrailError(
        "GRD_INVALID_POLICY",
        `Invalid denylist entry "${raw}": ${lexical.violations.map((v) => v.message).join("; ")}`,
        { rejectedPaths: [raw] }
      );
    }
    const segments = lexical.normalized.split("/");
    const hasWildcard = segments.some((seg) => seg.includes("*") || seg.includes("?"));
    const staticPrefixSegments: string[] = [];
    for (const seg of segments) {
      if (seg.includes("*") || seg.includes("?")) {
        break;
      }
      staticPrefixSegments.push(seg);
    }
    const matchKind = classifyScopeMatchKind(trimmed, segments, hasWildcard);
    compiled.push({
      raw,
      normalized: lexical.normalized,
      matchKind,
      hasWildcard,
      staticPrefixSegments,
      segments
    });
  }
  return compiled;
}

export function isUnitySerializedYamlPath(normalizedPath: string): boolean {
  return UNITY_SERIALIZED_YAML_PATTERN.test(normalizedPath);
}

export function isUnityMetaPath(normalizedPath: string): boolean {
  return UNITY_META_FILE_PATTERN.test(normalizedPath);
}

/**
 * Validates a concrete repository-relative path lexically (no wildcards, traversal,
 * drive letters, UNC/root prefixes, control chars, empty segments, or colons/ADS).
 */
export function validateConcreteRelativePath(
  rawPath: string
): { readonly normalized: string | null; readonly violations: readonly GuardrailViolation[] } {
  return validateLexicalRelativePath(rawPath, { allowWildcards: false });
}

function getErrnoCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * Canonicalizes a worktree root via `realpathSync.native` and confirms it is a directory.
 * Converts expected filesystem errors into structured failures without swallowing
 * unexpected programming errors.
 */
export function canonicalizeWorktreeRoot(
  worktreePath: string
):
  | { readonly ok: true; readonly canonicalRoot: string }
  | { readonly ok: false; readonly reason: string; readonly fsErrorCode?: string } {
  if (worktreePath.trim().length === 0) {
    return { ok: false, reason: "Worktree root path must be non-empty." };
  }
  try {
    const canonicalRoot = realpathSync.native(resolve(worktreePath));
    const rootStat = lstatSync(canonicalRoot);
    if (!rootStat.isDirectory()) {
      return {
        ok: false,
        reason: `Worktree root "${worktreePath}" is not a directory.`
      };
    }
    return { ok: true, canonicalRoot };
  } catch (error) {
    const fsCode = getErrnoCode(error);
    if (fsCode === null) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : "worktree root inaccessible";
    return {
      ok: false,
      reason: `Cannot canonicalize worktree root "${worktreePath}": ${detail}`,
      fsErrorCode: fsCode
    };
  }
}

/**
 * Walks EVERY ancestor component from `realWorktreeRoot` down to `normalizedPath` using
 * `lstatSync` + `realpathSync.native` + canonical boundary comparison.
 *
 * Detects and fails closed on:
 * - POSIX symlinks, Windows symlinks, and NTFS directory junctions (`isSymbolicLink()` / `ELOOP`)
 * - Mount points / reparse points whose `realpathSync.native` diverges from the lexical subpath
 * - Any target resolving outside `realWorktreeRoot`
 * - Non-directory intermediate ancestors (caught consistently on Windows and POSIX)
 * - Expected filesystem access errors (`EACCES`, `EPERM`, `ENOTDIR`, etc.)
 */
export function inspectPathInCanonicalWorktree(
  realWorktreeRoot: string,
  normalizedPath: string
): WorktreePathInspectionResult {
  const violations: GuardrailViolation[] = [];
  const expectedAbs = resolve(realWorktreeRoot, normalizedPath);

  if (!isWithinDirectory(realWorktreeRoot, expectedAbs)) {
    violations.push({
      code: "GRD_PATH_OUTSIDE_REPO",
      path: normalizedPath,
      message: `Resolved path "${expectedAbs}" escapes worktree root "${realWorktreeRoot}".`
    });
    return {
      safe: false,
      existsOnDisk: false,
      expectedAbsolutePath: expectedAbs,
      canonicalAbsolutePath: null,
      leafKind: "missing",
      violations
    };
  }

  const segments = normalizedPath.split("/");
  let currentLexical = realWorktreeRoot;
  let existsOnDisk = true;
  let leafKind: WorktreeLeafKind = "missing";
  let leafCanonicalAbs: string | null = null;

  for (let i = 0; i < segments.length; i += 1) {
    currentLexical = resolve(currentLexical, segments[i]!);
    const partialRel = segments.slice(0, i + 1).join("/");
    let stat;
    try {
      stat = lstatSync(currentLexical);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === null) {
        throw error;
      }
      if (code === "ENOENT") {
        existsOnDisk = false;
        leafKind = "missing";
        break;
      }
      if (code === "ELOOP") {
        violations.push({
          code: "GRD_SYMLINK_FORBIDDEN",
          path: normalizedPath,
          message: `Symbolic link loop detected at "${partialRel}"; symlinks/reparse points are forbidden.`
        });
        existsOnDisk = false;
        break;
      }
      if (code === "ENOTDIR") {
        violations.push({
          code: "GRD_PATH_INVALID",
          path: normalizedPath,
          message: `Path "${normalizedPath}" traverses through a non-directory entry.`
        });
        existsOnDisk = false;
        break;
      }
      const detail = error instanceof Error ? error.message : "lstat failure";
      violations.push({
        code: "GRD_PATH_VERIFICATION_FAILED",
        path: normalizedPath,
        message: `Failed to inspect path component "${currentLexical}" (${code}): ${detail}`
      });
      existsOnDisk = false;
      break;
    }

    if (stat.isSymbolicLink()) {
      violations.push({
        code: "GRD_SYMLINK_FORBIDDEN",
        path: normalizedPath,
        message: `Symbolic link or NTFS junction detected at "${partialRel}"; symlinks/reparse points are forbidden.`
      });
      if (i < segments.length - 1) {
        existsOnDisk = false;
      }
      break;
    }

    let realCurrent: string;
    try {
      realCurrent = realpathSync.native(currentLexical);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === null) {
        throw error;
      }
      if (i < segments.length - 1) {
        existsOnDisk = false;
      }
      if (code === "ELOOP") {
        violations.push({
          code: "GRD_SYMLINK_FORBIDDEN",
          path: normalizedPath,
          message: `Symbolic link loop detected while canonicalizing "${partialRel}"; symlinks/reparse points are forbidden.`
        });
        break;
      }
      if (code === "ENOENT") {
        violations.push({
          code: "GRD_REPARSE_OR_ESCAPE_FORBIDDEN",
          path: normalizedPath,
          message: `Path component "${partialRel}" could not be canonicalized (dangling reparse target or concurrent removal).`
        });
        break;
      }
      const detail = error instanceof Error ? error.message : "realpath failure";
      violations.push({
        code: "GRD_PATH_VERIFICATION_FAILED",
        path: normalizedPath,
        message: `Failed to canonicalize "${currentLexical}" (${code}): ${detail}`
      });
      break;
    }

    if (
      !isWithinDirectory(realWorktreeRoot, realCurrent) ||
      normalizeForFsCompare(realCurrent) !== normalizeForFsCompare(currentLexical)
    ) {
      violations.push({
        code: "GRD_REPARSE_OR_ESCAPE_FORBIDDEN",
        path: normalizedPath,
        message: `Path component "${partialRel}" resolves to "${realCurrent}", diverging from worktree path "${currentLexical}".`
      });
      if (i < segments.length - 1) {
        existsOnDisk = false;
      }
      break;
    }

    if (i < segments.length - 1 && !stat.isDirectory()) {
      violations.push({
        code: "GRD_PATH_INVALID",
        path: normalizedPath,
        message: `Path "${normalizedPath}" traverses through non-directory entry "${partialRel}".`
      });
      existsOnDisk = false;
      break;
    }

    if (i === segments.length - 1) {
      leafKind = stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";
      leafCanonicalAbs = realCurrent;
    }
  }

  return {
    safe: violations.length === 0,
    existsOnDisk,
    expectedAbsolutePath: expectedAbs,
    canonicalAbsolutePath: violations.length === 0 && existsOnDisk ? leafCanonicalAbs : null,
    leafKind,
    violations
  };
}

/**
 * Walks every path ancestor inside `worktreeRoot` to detect:
 * - POSIX symlinks, Windows symlinks, and NTFS directory junctions (`lstatSync.isSymbolicLink()`)
 * - Mount points / reparse points whose `realpathSync.native` diverges from the lexical subpath
 * - Any target escaping outside `worktreeRoot`
 *
 * Also checks mandatory secret/cache denylists, configured denylists, global policy allowlist,
 * and task-scoped allowlist.
 */
export function verifyCandidatePathInWorktree(input: {
  readonly worktreePath: string;
  readonly rawPath: string;
  readonly taskScopeRules: readonly CompiledScopeRule[];
  readonly policy?: GuardrailPolicyConfig;
  readonly globalAllowlistRules?: readonly CompiledScopeRule[];
  readonly denylistRules?: readonly CompiledScopeRule[];
  /**
   * When true, a Unity `.meta` file satisfies allowlist matching if its companion
   * asset path (`path.slice(0, -5)`) matches the allowlist (required for concrete file scopes).
   */
  readonly matchMetaViaCompanion?: boolean;
}): CanonicalPathCheckResult {
  const policy = input.policy ?? DEFAULT_GUARDRAIL_POLICY;
  const violations: GuardrailViolation[] = [];

  const lexical = validateConcreteRelativePath(input.rawPath);
  if (lexical.normalized === null) {
    return {
      allowed: false,
      rawPath: input.rawPath,
      normalizedPath: null,
      canonicalAbsolutePath: null,
      existsOnDisk: false,
      isUnitySerializedYaml: false,
      isUnityMeta: false,
      violations: lexical.violations
    };
  }

  const normalizedPath = lexical.normalized;
  const isUnitySerializedYaml = isUnitySerializedYamlPath(normalizedPath);
  const isUnityMeta = isUnityMetaPath(normalizedPath);

  const rootCheck = canonicalizeWorktreeRoot(input.worktreePath);
  if (!rootCheck.ok) {
    violations.push({
      code: "GRD_PATH_VERIFICATION_FAILED",
      path: normalizedPath,
      message: rootCheck.reason
    });
    return {
      allowed: false,
      rawPath: input.rawPath,
      normalizedPath,
      canonicalAbsolutePath: null,
      existsOnDisk: false,
      isUnitySerializedYaml,
      isUnityMeta,
      violations
    };
  }

  const realWorktreeRoot = rootCheck.canonicalRoot;
  const inspection = inspectPathInCanonicalWorktree(realWorktreeRoot, normalizedPath);
  const expectedAbs = inspection.expectedAbsolutePath;
  const existsOnDisk = inspection.existsOnDisk;

  if (inspection.violations.length > 0) {
    violations.push(...inspection.violations);
    // Preserve early return when the resolved path itself escapes worktree root.
    if (inspection.violations[0]?.code === "GRD_PATH_OUTSIDE_REPO") {
      return {
        allowed: false,
        rawPath: input.rawPath,
        normalizedPath,
        canonicalAbsolutePath: null,
        existsOnDisk: false,
        isUnitySerializedYaml,
        isUnityMeta,
        violations
      };
    }
  }

  const segments = normalizedPath.split("/");

  // Mandatory secret & excluded cache checks (non-overridable).
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (MANDATORY_SECRET_DIRECTORY_SEGMENTS.has(lower) || lower.startsWith(".env.")) {
      violations.push({
        code: "GRD_SECRET_PATH_FORBIDDEN",
        path: normalizedPath,
        message: `Secret or private path segment "${segment}" is forbidden.`
      });
      break;
    }
    if (MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS.has(lower)) {
      violations.push({
        code: "GRD_EXCLUDED_CACHE_PATH",
        path: normalizedPath,
        message: `Excluded Unity cache, repository metadata, or build directory "${segment}" is forbidden.`
      });
      break;
    }
  }

  const leafName = segments[segments.length - 1] ?? "";
  if (MANDATORY_SECRET_FILE_PATTERNS.some((pattern) => pattern.test(leafName))) {
    violations.push({
      code: "GRD_SECRET_PATH_FORBIDDEN",
      path: normalizedPath,
      message: `Credential, certificate, or signing key file "${normalizedPath}" is forbidden.`
    });
  }
  if (MANDATORY_EXCLUDED_BUILD_OR_IDE_FILE_PATTERNS.some((pattern) => pattern.test(leafName))) {
    violations.push({
      code: "GRD_EXCLUDED_CACHE_PATH",
      path: normalizedPath,
      message: `Excluded generated IDE/build artifact "${normalizedPath}" is forbidden.`
    });
  }

  // Policy denylist checks.
  const denylistRules =
    input.denylistRules ?? compileDenylistPatterns(policy.additionalDenylist);
  for (const rule of denylistRules) {
    if (matchScopeRule(rule, normalizedPath)) {
      violations.push({
        code: "GRD_DENIED_BY_POLICY",
        path: normalizedPath,
        message: `Path "${normalizedPath}" matches denied policy rule "${rule.raw}".`
      });
      break;
    }
  }

  const allowlistTargets: readonly string[] =
    isUnityMeta && input.matchMetaViaCompanion === true && normalizedPath.length > 5
      ? [normalizedPath, normalizedPath.slice(0, -5)]
      : [normalizedPath];

  // Policy global allowlist checks (when configured non-empty).
  const globalAllowlistRules =
    input.globalAllowlistRules ??
    compileScopeAllowlist(policy.globalAllowlist, {
      minWildcardPrefixSegments: policy.minWildcardPrefixSegments,
      label: "globalAllowlist"
    });
  if (globalAllowlistRules.length > 0) {
    const matchesGlobal = allowlistTargets.some((target) =>
      globalAllowlistRules.some((rule) => matchScopeRule(rule, target))
    );
    if (!matchesGlobal) {
      violations.push({
        code: "GRD_OUTSIDE_POLICY_ALLOWLIST",
        path: normalizedPath,
        message: `Path "${normalizedPath}" is outside the configured global guardrail allowlist.`
      });
    }
  }

  // Task-scoped allowlist check (mandatory; empty task scope denies everything).
  if (input.taskScopeRules.length === 0) {
    violations.push({
      code: "GRD_OUTSIDE_TASK_SCOPE",
      path: normalizedPath,
      message: `Task has no valid allowlist entries; path "${normalizedPath}" cannot be authorized.`
    });
  } else {
    const matchesTaskScope = allowlistTargets.some((target) =>
      input.taskScopeRules.some((rule) => matchScopeRule(rule, target))
    );
    if (!matchesTaskScope) {
      violations.push({
        code: "GRD_OUTSIDE_TASK_SCOPE",
        path: normalizedPath,
        message: `Path "${normalizedPath}" is outside the task's authorized scope allowlist.`
      });
    }
  }

  return {
    allowed: violations.length === 0,
    rawPath: input.rawPath,
    normalizedPath,
    canonicalAbsolutePath: violations.length === 0 ? expectedAbs : null,
    existsOnDisk,
    isUnitySerializedYaml,
    isUnityMeta,
    violations
  };
}
