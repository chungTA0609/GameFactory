import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync
} from "node:fs";
import { extname, resolve } from "node:path";
import {
  canonicalizeWorktreeRoot,
  compileDenylistPatterns,
  compileScopeAllowlist,
  DEFAULT_GUARDRAIL_POLICY,
  inspectPathInCanonicalWorktree,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  isWithinDirectory,
  MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS,
  MANDATORY_SECRET_DIRECTORY_SEGMENTS,
  normalizeForFsCompare,
  normalizeUnityProjectRootPrefix,
  projectUnityScopePatternToRepositoryScope,
  resolveGuardrailPolicyForUnityProject,
  resolveScopedAllowlistForUnityProject,
  validateConcreteRelativePath,
  verifyCandidatePathInWorktree,
  type CompiledScopeRule,
  type GuardrailPolicyConfig,
  type WorktreeLeafKind
} from "../guardrails/index.js";
import { extractInterfaceSignatures } from "./csharp-signatures.js";
import { ContextError } from "./errors.js";
import type {
  BuildScopedIndexInput,
  ContextTraversalStats,
  FileSlice,
  FileSliceRequest,
  IndexedFileEntry,
  ScopedContextIndex
} from "./types.js";

const INDEXABLE_TEXT_EXTENSIONS = new Set([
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
  ".md"
]);

const DEFAULT_MAX_INDEXED_FILES = 100;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_VISITED_DIRECTORIES = 500;
const DEFAULT_MAX_VISITED_ENTRIES = 5_000;
const DEFAULT_MAX_TRAVERSAL_DEPTH = 32;
const DEFAULT_MAX_LINES_PER_SLICE = 160;
const DEFAULT_MAX_TOTAL_SLICE_BYTES = 48 * 1024;

function sha256Buffer(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function getErrnoCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function assertPositiveInt(value: number, label: string, specRevisionId?: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ContextError(
      "CTX_INVALID_INPUT",
      `${label} must be a positive integer (received ${String(value)}).`,
      specRevisionId !== undefined ? { specRevisionId } : {}
    );
  }
  return value;
}

function isMandatoryExcludedOrSecretSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS.has(lower) ||
    MANDATORY_SECRET_DIRECTORY_SEGMENTS.has(lower) ||
    lower.startsWith(".env.")
  );
}

function readVerifiedRegularFileBytes(
  canonicalAbsPath: string,
  normalizedPath: string,
  options: {
    readonly maxBytes?: number;
    readonly allowMissing?: boolean;
    readonly specRevisionId?: string;
  } = {}
): Buffer | null {
  let preStat;
  try {
    preStat = lstatSync(canonicalAbsPath);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === null) {
      throw error;
    }
    if (code === "ENOENT" && options.allowMissing === true) {
      return null;
    }
    const detail = error instanceof Error ? error.message : "lstat failure";
    throw new ContextError(
      "CTX_SCOPE_VIOLATION",
      `Refused to read "${normalizedPath}" (${code}): ${detail}`,
      options.specRevisionId !== undefined ? { specRevisionId: options.specRevisionId } : {}
    );
  }

  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new ContextError(
      "CTX_SCOPE_VIOLATION",
      `Refused to read "${normalizedPath}": target is a symbolic link, directory, or non-regular file.`,
      options.specRevisionId !== undefined ? { specRevisionId: options.specRevisionId } : {}
    );
  }

  if (options.maxBytes !== undefined && preStat.size > options.maxBytes) {
    return null;
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0);

  let fd: number | undefined;
  try {
    fd = openSync(canonicalAbsPath, openFlags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new ContextError(
        "CTX_SCOPE_VIOLATION",
        `Refused to read "${normalizedPath}": opened descriptor is not a regular file.`,
        options.specRevisionId !== undefined ? { specRevisionId: options.specRevisionId } : {}
      );
    }
    if (options.maxBytes !== undefined && fdStat.size > options.maxBytes) {
      return null;
    }
    return readFileSync(fd);
  } catch (error) {
    if (error instanceof ContextError) {
      throw error;
    }
    const code = getErrnoCode(error);
    if (code === null) {
      throw error;
    }
    if (code === "ENOENT" && options.allowMissing === true) {
      return null;
    }
    const detail = error instanceof Error ? error.message : "read failure";
    throw new ContextError(
      "CTX_SCOPE_VIOLATION",
      `Failed to read verified file "${normalizedPath}" (${code}): ${detail}`,
      options.specRevisionId !== undefined ? { specRevisionId: options.specRevisionId } : {}
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read completion.
      }
    }
  }
}

function canonicalScopeKey(scope: readonly string[]): string {
  return [...scope].map((s) => s.trim()).sort((a, b) => a.localeCompare(b)).join("|");
}

function buildIndexKey(parts: {
  readonly specRevisionId: string;
  readonly snapshotHash: string;
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
  readonly unityProjectRelativePath: string;
  readonly taskScope: readonly string[];
}): string {
  return sha256Buffer(
    [
      `spec_revision_id=${parts.specRevisionId}`,
      `snapshot_hash=${parts.snapshotHash}`,
      `policy_version=${parts.policyVersion}`,
      `unity_editor_version=${parts.unityEditorVersion}`,
      `unity_project_rel=${parts.unityProjectRelativePath}`,
      `scope=${canonicalScopeKey(parts.taskScope)}`
    ].join("\n")
  );
}

interface CachedIndexRecord {
  readonly index: ScopedContextIndex;
  readonly fileHashMap: ReadonlyMap<string, string>;
}

interface DiscoveryResult {
  readonly eligible: readonly { readonly normalizedPath: string; readonly absPath: string }[];
  readonly visitedDirectories: number;
  readonly visitedEntries: number;
  readonly truncatedByTraversalLimit: boolean;
}

/**
 * Deterministic, scope-bounded file & interface-signature indexer with content-hash
 * and revision invalidation (FCT-P0-09).
 *
 * Security & token-minimization guarantees:
 * - Validates EVERY ancestor from the canonical worktree root to each scope root before
 *   starting any recursive discovery; rejects symlinks, NTFS junctions, reparse points,
 *   and worktree escapes immediately without recursing.
 * - Never follows symlinks or canonical escapes during recursive traversal, and bounds
 *   visited directories, inspected entries, and recursion depth independently of accepted files.
 * - Preserves H-01 scope semantics (`exact_file` never recurses into a directory).
 * - Excludes `.unity`, `.prefab`, and `.meta` YAML files from text indexing.
 * - Invalidates cached entries immediately whenever any eligible file hash, file list,
 *   policyVersion, unityEditorVersion, or approved spec revision changes.
 */
export class ScopedContextIndexer {
  readonly #rawPolicy: GuardrailPolicyConfig;
  readonly #policy: GuardrailPolicyConfig;
  readonly #unityProjectRelativePath: string;
  readonly #cache = new Map<string, CachedIndexRecord>();

  public constructor(
    policy: GuardrailPolicyConfig = DEFAULT_GUARDRAIL_POLICY,
    options?: { readonly unityProjectRelativePath?: string }
  ) {
    this.#rawPolicy = policy;
    this.#unityProjectRelativePath = normalizeUnityProjectRootPrefix(
      options?.unityProjectRelativePath
    );
    this.#policy = resolveGuardrailPolicyForUnityProject(policy, this.#unityProjectRelativePath);
  }

  public get unityProjectRelativePath(): string {
    return this.#unityProjectRelativePath;
  }

  public clearCache(): void {
    this.#cache.clear();
  }

  public invalidateBySpecRevision(specRevisionId: string): number {
    let removed = 0;
    for (const [key, record] of this.#cache.entries()) {
      if (record.index.specRevisionId === specRevisionId) {
        this.#cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  #discoverEligiblePaths(params: {
    readonly worktreePath: string;
    readonly specRevisionId: string;
    readonly policy: GuardrailPolicyConfig;
    readonly taskScopeRules: readonly CompiledScopeRule[];
    readonly globalAllowlistRules: readonly CompiledScopeRule[];
    readonly denylistRules: readonly CompiledScopeRule[];
    readonly maxIndexedFiles: number;
    readonly maxVisitedDirectories: number;
    readonly maxVisitedEntries: number;
    readonly maxTraversalDepth: number;
  }): DiscoveryResult {
    const rootCheck = canonicalizeWorktreeRoot(params.worktreePath);
    if (!rootCheck.ok) {
      throw new ContextError("CTX_SCOPE_VIOLATION", rootCheck.reason, {
        specRevisionId: params.specRevisionId
      });
    }
    const realRoot = rootCheck.canonicalRoot;

    // Deduplicate scope roots while preserving H-01 exact_file vs directory_prefix/glob semantics.
    const rootSpecs = new Map<string, { readonly prefix: string; allowsRecursion: boolean }>();
    for (const rule of params.taskScopeRules) {
      const rawPrefix = rule.staticPrefixSegments.join("/");
      if (rawPrefix.length === 0) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Scope rule "${rule.raw}" does not anchor a non-empty static prefix; refusing repository-wide scan.`,
          { specRevisionId: params.specRevisionId }
        );
      }

      const lexicalPrefix = validateConcreteRelativePath(rawPrefix);
      if (lexicalPrefix.normalized === null) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Invalid scope root "${rawPrefix}": ${lexicalPrefix.violations.map((v) => v.message).join("; ")}`,
          { specRevisionId: params.specRevisionId }
        );
      }

      const prefix = lexicalPrefix.normalized;
      for (const segment of prefix.split("/")) {
        if (isMandatoryExcludedOrSecretSegment(segment)) {
          throw new ContextError(
            "CTX_SCOPE_VIOLATION",
            `Scope root "${prefix}" traverses forbidden cache or secret directory "${segment}".`,
            { specRevisionId: params.specRevisionId }
          );
        }
      }

      const dedupeKey = process.platform === "win32" ? prefix.toLowerCase() : prefix;
      const allowsRecursion = rule.matchKind !== "exact_file";
      const existing = rootSpecs.get(dedupeKey);
      if (existing === undefined) {
        rootSpecs.set(dedupeKey, { prefix, allowsRecursion });
      } else if (allowsRecursion) {
        existing.allowsRecursion = true;
      }
    }

    const sortedRoots = [...rootSpecs.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));

    // Phase 1: Validate EVERY scope root and ALL of its ancestors from canonical realRoot
    // BEFORE initiating any directory traversal. Any symlink, NTFS junction, reparse point,
    // worktree escape, or inaccessible ancestor fails closed immediately without recursion.
    const verifiedExistingRoots: {
      readonly prefix: string;
      readonly allowsRecursion: boolean;
      readonly leafKind: WorktreeLeafKind;
      readonly canonicalAbsolutePath: string;
    }[] = [];

    for (const root of sortedRoots) {
      const inspection = inspectPathInCanonicalWorktree(realRoot, root.prefix);
      if (!inspection.safe) {
        const detail = inspection.violations
          .map((v) => `${v.code}: ${v.message}`)
          .join("; ");
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Rejected unsafe scope root "${root.prefix}" without recursion: ${detail}`,
          { specRevisionId: params.specRevisionId }
        );
      }

      if (!inspection.existsOnDisk || inspection.canonicalAbsolutePath === null) {
        // Non-existent scope root whose existing ancestors were verified safe (e.g., new-file task):
        // do not fall back to scanning any parent or repository root.
        continue;
      }

      verifiedExistingRoots.push({
        prefix: root.prefix,
        allowsRecursion: root.allowsRecursion,
        leafKind: inspection.leafKind,
        canonicalAbsolutePath: inspection.canonicalAbsolutePath
      });
    }

    // Phase 2: Bounded discovery across verified scope roots only.
    const discovered = new Map<string, { readonly normalizedPath: string; readonly absPath: string }>();
    const visitedCanonicalDirs = new Set<string>();
    let visitedDirectories = 0;
    let visitedEntries = 0;
    let truncatedByTraversalLimit = false;

    const tryIndexFile = (relPath: string): void => {
      if (discovered.size >= params.maxIndexedFiles) {
        return;
      }
      const ext = extname(relPath).toLowerCase();
      if (!INDEXABLE_TEXT_EXTENSIONS.has(ext)) {
        return;
      }
      if (isUnitySerializedYamlPath(relPath) || isUnityMetaPath(relPath)) {
        return;
      }
      const check = verifyCandidatePathInWorktree({
        worktreePath: realRoot,
        rawPath: relPath,
        taskScopeRules: params.taskScopeRules,
        policy: params.policy,
        globalAllowlistRules: params.globalAllowlistRules,
        denylistRules: params.denylistRules,
        matchMetaViaCompanion: false
      });
      if (check.allowed && check.normalizedPath !== null && check.canonicalAbsolutePath !== null) {
        discovered.set(check.normalizedPath, {
          normalizedPath: check.normalizedPath,
          absPath: check.canonicalAbsolutePath
        });
      }
    };

    const visitVerifiedDirectory = (
      relDir: string,
      canonicalAbsDir: string,
      depth: number
    ): void => {
      if (discovered.size >= params.maxIndexedFiles) {
        return;
      }
      if (depth > params.maxTraversalDepth || visitedDirectories >= params.maxVisitedDirectories) {
        truncatedByTraversalLimit = true;
        return;
      }
      if (!isWithinDirectory(realRoot, canonicalAbsDir)) {
        return;
      }

      const dirKey = normalizeForFsCompare(canonicalAbsDir);
      if (visitedCanonicalDirs.has(dirKey)) {
        return;
      }
      visitedCanonicalDirs.add(dirKey);
      visitedDirectories += 1;

      let entries;
      try {
        entries = readdirSync(canonicalAbsDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name)
        );
      } catch (error) {
        if (getErrnoCode(error) === null) {
          throw error;
        }
        return;
      }

      for (const entry of entries) {
        if (discovered.size >= params.maxIndexedFiles) {
          break;
        }
        if (visitedEntries >= params.maxVisitedEntries) {
          truncatedByTraversalLimit = true;
          break;
        }
        visitedEntries += 1;

        if (entry.isSymbolicLink()) {
          continue;
        }
        if (
          entry.name === "." ||
          entry.name === ".." ||
          entry.name.includes("/") ||
          entry.name.includes("\\") ||
          entry.name.includes(":")
        ) {
          continue;
        }
        if (isMandatoryExcludedOrSecretSegment(entry.name)) {
          continue;
        }

        const childRel = `${relDir}/${entry.name}`;
        const childLexical = resolve(canonicalAbsDir, entry.name);

        let childStat;
        try {
          childStat = lstatSync(childLexical);
        } catch (error) {
          if (getErrnoCode(error) === null) {
            throw error;
          }
          continue;
        }

        if (childStat.isSymbolicLink()) {
          continue;
        }

        let childCanonical: string;
        try {
          childCanonical = realpathSync.native(childLexical);
        } catch (error) {
          if (getErrnoCode(error) === null) {
            throw error;
          }
          continue;
        }

        // Refuse NTFS junctions, mount points, reparse points, and canonical escapes immediately.
        if (
          !isWithinDirectory(realRoot, childCanonical) ||
          normalizeForFsCompare(childCanonical) !== normalizeForFsCompare(childLexical)
        ) {
          continue;
        }

        if (childStat.isDirectory()) {
          if (
            depth + 1 > params.maxTraversalDepth ||
            visitedDirectories >= params.maxVisitedDirectories
          ) {
            truncatedByTraversalLimit = true;
            continue;
          }
          visitVerifiedDirectory(childRel, childCanonical, depth + 1);
        } else if (childStat.isFile()) {
          tryIndexFile(childRel);
        }
      }
    };

    for (const root of verifiedExistingRoots) {
      if (discovered.size >= params.maxIndexedFiles) {
        break;
      }
      if (root.leafKind === "file") {
        tryIndexFile(root.prefix);
      } else if (root.leafKind === "directory" && root.allowsRecursion) {
        visitVerifiedDirectory(root.prefix, root.canonicalAbsolutePath, 0);
      }
    }

    return {
      eligible: [...discovered.values()].sort((a, b) =>
        a.normalizedPath.localeCompare(b.normalizedPath)
      ),
      visitedDirectories,
      visitedEntries,
      truncatedByTraversalLimit
    };
  }

  public buildOrReuseIndex(input: BuildScopedIndexInput): ScopedContextIndex {
    const maxIndexedFiles = assertPositiveInt(
      input.maxIndexedFiles ?? DEFAULT_MAX_INDEXED_FILES,
      "maxIndexedFiles",
      input.specRevisionId
    );
    const maxFileBytes = assertPositiveInt(
      input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      "maxFileBytes",
      input.specRevisionId
    );
    const maxVisitedDirectories = assertPositiveInt(
      input.maxVisitedDirectories ?? DEFAULT_MAX_VISITED_DIRECTORIES,
      "maxVisitedDirectories",
      input.specRevisionId
    );
    const maxVisitedEntries = assertPositiveInt(
      input.maxVisitedEntries ?? DEFAULT_MAX_VISITED_ENTRIES,
      "maxVisitedEntries",
      input.specRevisionId
    );
    const maxTraversalDepth = assertPositiveInt(
      input.maxTraversalDepth ?? DEFAULT_MAX_TRAVERSAL_DEPTH,
      "maxTraversalDepth",
      input.specRevisionId
    );

    if (input.taskScope.length === 0) {
      throw new ContextError(
        "CTX_SCOPE_VIOLATION",
        "Task scope allowlist must contain at least one valid entry; failing closed without scanning.",
        { specRevisionId: input.specRevisionId }
      );
    }

    let effectiveUnityPrefix: string;
    let effectivePolicy: GuardrailPolicyConfig;
    let effectiveTaskScope: readonly string[];
    let taskScopeRules: readonly CompiledScopeRule[];
    let globalAllowlistRules: readonly CompiledScopeRule[];
    let denylistRules: readonly CompiledScopeRule[];
    try {
      effectiveUnityPrefix =
        input.unityProjectRelativePath !== undefined
          ? normalizeUnityProjectRootPrefix(input.unityProjectRelativePath)
          : this.#unityProjectRelativePath;
      effectivePolicy =
        input.unityProjectRelativePath !== undefined
          ? resolveGuardrailPolicyForUnityProject(this.#rawPolicy, effectiveUnityPrefix)
          : this.#policy;
      effectiveTaskScope = resolveScopedAllowlistForUnityProject(
        input.taskScope,
        effectiveUnityPrefix
      );
      taskScopeRules = compileScopeAllowlist(effectiveTaskScope, {
        minWildcardPrefixSegments: effectivePolicy.minWildcardPrefixSegments,
        label: "task.scope"
      });
      globalAllowlistRules = compileScopeAllowlist(effectivePolicy.globalAllowlist, {
        minWildcardPrefixSegments: effectivePolicy.minWildcardPrefixSegments,
        label: "globalAllowlist"
      });
      denylistRules = compileDenylistPatterns(effectivePolicy.additionalDenylist);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "invalid task scope";
      throw new ContextError("CTX_SCOPE_VIOLATION", detail, {
        specRevisionId: input.specRevisionId
      });
    }

    const indexKey = buildIndexKey({
      specRevisionId: input.specRevisionId,
      snapshotHash: input.snapshotHash,
      policyVersion: input.policyVersion,
      unityEditorVersion: input.unityEditorVersion,
      unityProjectRelativePath: effectiveUnityPrefix,
      taskScope: effectiveTaskScope
    });

    const discovery = this.#discoverEligiblePaths({
      worktreePath: input.worktreePath,
      specRevisionId: input.specRevisionId,
      policy: effectivePolicy,
      taskScopeRules,
      globalAllowlistRules,
      denylistRules,
      maxIndexedFiles,
      maxVisitedDirectories,
      maxVisitedEntries,
      maxTraversalDepth
    });

    // Hash current eligible files to validate whether cached index is still fresh.
    const currentHashes = new Map<string, { readonly sha256: string; readonly bytes: Buffer }>();
    for (const file of discovery.eligible) {
      const bytes = readVerifiedRegularFileBytes(file.absPath, file.normalizedPath, {
        maxBytes: maxFileBytes,
        allowMissing: true,
        specRevisionId: input.specRevisionId
      });
      if (bytes === null || bytes.byteLength > maxFileBytes || bytes.includes(0)) {
        continue;
      }
      currentHashes.set(file.normalizedPath, {
        sha256: sha256Buffer(bytes),
        bytes
      });
    }

    const traversalStats: ContextTraversalStats = {
      visitedDirectories: discovery.visitedDirectories,
      visitedEntries: discovery.visitedEntries,
      indexedFiles: currentHashes.size,
      truncatedByTraversalLimit: discovery.truncatedByTraversalLimit
    };

    const cached = this.#cache.get(indexKey);
    if (cached !== undefined && cached.fileHashMap.size === currentHashes.size) {
      let unchanged = true;
      for (const [path, { sha256 }] of currentHashes.entries()) {
        if (cached.fileHashMap.get(path) !== sha256) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        return { ...cached.index, cacheHit: true, traversalStats };
      }
      // Content hash changed -> invalidate stale entry.
      this.#cache.delete(indexKey);
    }

    const now = new Date().toISOString();
    const entries: IndexedFileEntry[] = [];
    const hashMap = new Map<string, string>();

    for (const [normalizedPath, { sha256, bytes }] of currentHashes.entries()) {
      const text = bytes.toString("utf8");
      const normalizedText = text.replace(/\r\n/g, "\n");
      const lineCount = normalizedText.length === 0 ? 0 : normalizedText.split("\n").length;
      const signatures = extractInterfaceSignatures(normalizedPath, normalizedText);
      entries.push({
        path: normalizedPath,
        sha256,
        byteLength: bytes.byteLength,
        lineCount,
        signatures,
        indexedAt: now
      });
      hashMap.set(normalizedPath, sha256);
    }

    const aggregateHash = sha256Buffer(
      entries
        .map((e) => `${e.path}:${e.sha256}:${e.signatures.map((s) => s.signature).join(";")}`)
        .join("\n")
    );

    const index: ScopedContextIndex = {
      indexKey,
      specRevisionId: input.specRevisionId,
      specRevision: input.specRevision,
      snapshotHash: input.snapshotHash,
      policyVersion: input.policyVersion,
      unityEditorVersion: input.unityEditorVersion,
      taskScope: [...effectiveTaskScope],
      files: entries,
      aggregateHash,
      builtAt: now,
      cacheHit: false,
      traversalStats
    };

    this.#cache.set(indexKey, { index, fileHashMap: hashMap });
    return index;
  }

  public readScopedFileSlices(input: {
    readonly worktreePath: string;
    readonly index: ScopedContextIndex;
    readonly unityProjectRelativePath?: string;
    readonly requestedSlices?: readonly FileSliceRequest[];
    readonly maxDefaultSliceFiles?: number;
    readonly maxLinesPerSlice?: number;
    readonly maxTotalSliceBytes?: number;
  }): readonly FileSlice[] {
    let effectiveUnityPrefix: string;
    try {
      effectiveUnityPrefix =
        input.unityProjectRelativePath !== undefined
          ? normalizeUnityProjectRootPrefix(input.unityProjectRelativePath)
          : this.#unityProjectRelativePath;
    } catch (error) {
      const detail = error instanceof Error ? error.message : "invalid unityProjectRelativePath";
      throw new ContextError("CTX_SCOPE_VIOLATION", detail, {
        specRevisionId: input.index.specRevisionId
      });
    }
    const maxLinesPerSlice = assertPositiveInt(
      input.maxLinesPerSlice ?? DEFAULT_MAX_LINES_PER_SLICE,
      "maxLinesPerSlice",
      input.index.specRevisionId
    );
    const maxTotalSliceBytes = assertPositiveInt(
      input.maxTotalSliceBytes ?? DEFAULT_MAX_TOTAL_SLICE_BYTES,
      "maxTotalSliceBytes",
      input.index.specRevisionId
    );
    const maxDefaultSliceFiles = assertPositiveInt(
      input.maxDefaultSliceFiles ?? 8,
      "maxDefaultSliceFiles",
      input.index.specRevisionId
    );

    const rootCheck = canonicalizeWorktreeRoot(input.worktreePath);
    if (!rootCheck.ok) {
      throw new ContextError("CTX_SCOPE_VIOLATION", rootCheck.reason, {
        specRevisionId: input.index.specRevisionId
      });
    }
    const realRoot = rootCheck.canonicalRoot;
    const indexedByPath = new Map(input.index.files.map((f) => [f.path, f]));

    const requests: readonly FileSliceRequest[] =
      input.requestedSlices !== undefined && input.requestedSlices.length > 0
        ? input.requestedSlices
        : input.index.files.slice(0, maxDefaultSliceFiles).map((f) => ({ path: f.path }));

    const slices: FileSlice[] = [];
    let usedBytes = 0;

    for (const req of requests) {
      const lexical = validateConcreteRelativePath(req.path);
      if (lexical.normalized === null) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Requested file slice path "${req.path}" is invalid: ${lexical.violations.map((v) => v.message).join("; ")}`,
          { specRevisionId: input.index.specRevisionId }
        );
      }

      const projectedSlicePath = projectUnityScopePatternToRepositoryScope(
        lexical.normalized,
        effectiveUnityPrefix
      );
      const indexed =
        indexedByPath.get(lexical.normalized) ?? indexedByPath.get(projectedSlicePath);
      if (indexed === undefined) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Requested file slice "${req.path}" is not present in the task's verified scoped context index.`,
          { specRevisionId: input.index.specRevisionId }
        );
      }

      // Re-verify all ancestors and target file prior to reading (mitigates TOCTOU symlink swaps).
      const inspection = inspectPathInCanonicalWorktree(realRoot, indexed.path);
      if (
        !inspection.safe ||
        !inspection.existsOnDisk ||
        inspection.leafKind !== "file" ||
        inspection.canonicalAbsolutePath === null
      ) {
        const detail =
          inspection.violations.length > 0
            ? inspection.violations.map((v) => `${v.code}: ${v.message}`).join("; ")
            : `expected regular file, found ${inspection.leafKind}`;
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Refused to read file slice "${indexed.path}": ${detail}`,
          { specRevisionId: input.index.specRevisionId }
        );
      }

      const bytes = readVerifiedRegularFileBytes(inspection.canonicalAbsolutePath, indexed.path, {
        specRevisionId: input.index.specRevisionId
      });
      if (bytes === null) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Failed to read verified file slice "${indexed.path}".`,
          { specRevisionId: input.index.specRevisionId }
        );
      }

      const raw = bytes.toString("utf8").replace(/\r\n/g, "\n");
      const allLines = raw.split("\n");
      const totalLines = allLines.length;

      const startLine = Math.max(1, req.startLine ?? 1);
      const requestedEnd = req.endLine ?? Math.min(totalLines, startLine + maxLinesPerSlice - 1);
      const endLine = Math.min(
        totalLines,
        Math.max(startLine, Math.min(requestedEnd, startLine + maxLinesPerSlice - 1))
      );

      const selectedLines = allLines.slice(startLine - 1, endLine);
      let content = selectedLines.join("\n");
      let truncated = startLine > 1 || endLine < totalLines;

      const remainingBytes = maxTotalSliceBytes - usedBytes;
      if (remainingBytes <= 0) {
        break;
      }

      const contentBytes = Buffer.byteLength(content, "utf8");
      if (contentBytes > remainingBytes) {
        content = Buffer.from(content, "utf8").subarray(0, remainingBytes).toString("utf8");
        truncated = true;
      }

      usedBytes += Buffer.byteLength(content, "utf8");
      slices.push({
        path: indexed.path,
        sha256: indexed.sha256,
        startLine,
        endLine,
        totalLines,
        truncated,
        content
      });
    }

    return slices;
  }
}
