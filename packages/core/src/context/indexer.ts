import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
  compileDenylistPatterns,
  compileScopeAllowlist,
  DEFAULT_GUARDRAIL_POLICY,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  verifyCandidatePathInWorktree,
  type CompiledScopeRule,
  type GuardrailPolicyConfig
} from "../guardrails/index.js";
import { extractInterfaceSignatures } from "./csharp-signatures.js";
import { ContextError } from "./errors.js";
import type {
  BuildScopedIndexInput,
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
const DEFAULT_MAX_LINES_PER_SLICE = 160;
const DEFAULT_MAX_TOTAL_SLICE_BYTES = 48 * 1024;

function sha256Buffer(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function canonicalScopeKey(scope: readonly string[]): string {
  return [...scope].map((s) => s.trim()).sort((a, b) => a.localeCompare(b)).join("|");
}

function buildIndexKey(parts: {
  readonly specRevisionId: string;
  readonly snapshotHash: string;
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
  readonly taskScope: readonly string[];
}): string {
  return sha256Buffer(
    [
      `spec_revision_id=${parts.specRevisionId}`,
      `snapshot_hash=${parts.snapshotHash}`,
      `policy_version=${parts.policyVersion}`,
      `unity_editor_version=${parts.unityEditorVersion}`,
      `scope=${canonicalScopeKey(parts.taskScope)}`
    ].join("\n")
  );
}

interface CachedIndexRecord {
  readonly index: ScopedContextIndex;
  readonly fileHashMap: ReadonlyMap<string, string>;
}

/**
 * Deterministic, scope-bounded file & interface-signature indexer with content-hash
 * and revision invalidation (FCT-P0-09).
 *
 * Security & token-minimization guarantees:
 * - Walks ONLY the static prefix roots derived from `taskScope` (never scans the entire repo).
 * - Uses P0-08 `verifyCandidatePathInWorktree` so symlinks, junctions, Library/, secrets,
 *   and out-of-scope files are never read.
 * - Excludes `.unity`, `.prefab`, and `.meta` YAML files from text indexing.
 * - Invalidates cached entries immediately whenever any eligible file hash, file list,
 *   policyVersion, unityEditorVersion, or approved spec revision changes.
 */
export class ScopedContextIndexer {
  readonly #policy: GuardrailPolicyConfig;
  readonly #cache = new Map<string, CachedIndexRecord>();

  public constructor(policy: GuardrailPolicyConfig = DEFAULT_GUARDRAIL_POLICY) {
    this.#policy = policy;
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

  #discoverEligiblePaths(
    worktreePath: string,
    taskScopeRules: readonly CompiledScopeRule[],
    globalAllowlistRules: readonly CompiledScopeRule[],
    denylistRules: readonly CompiledScopeRule[],
    maxIndexedFiles: number
  ): readonly { readonly normalizedPath: string; readonly absPath: string }[] {
    const realRoot = realpathSync.native(resolve(worktreePath));
    const discovered = new Map<string, { readonly normalizedPath: string; readonly absPath: string }>();

    const visit = (relPath: string, allowDirectoryRecursion: boolean): void => {
      if (discovered.size >= maxIndexedFiles) {
        return;
      }

      const absPath = resolve(realRoot, relPath);
      let stat;
      try {
        stat = lstatSync(absPath);
      } catch {
        return;
      }

      if (stat.isSymbolicLink()) {
        return;
      }

      if (stat.isFile()) {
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
          taskScopeRules,
          policy: this.#policy,
          globalAllowlistRules,
          denylistRules,
          matchMetaViaCompanion: false
        });
        if (check.allowed && check.normalizedPath !== null && check.canonicalAbsolutePath !== null) {
          discovered.set(check.normalizedPath, {
            normalizedPath: check.normalizedPath,
            absPath: check.canonicalAbsolutePath
          });
        }
        return;
      }

      if (stat.isDirectory() && allowDirectoryRecursion) {
        let entries;
        try {
          entries = readdirSync(absPath, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name)
          );
        } catch {
          return;
        }
        for (const entry of entries) {
          if (discovered.size >= maxIndexedFiles) {
            break;
          }
          if (entry.isSymbolicLink()) {
            continue;
          }
          const lower = entry.name.toLowerCase();
          if (
            lower === ".git" ||
            lower === "library" ||
            lower === "temp" ||
            lower === "obj" ||
            lower === "node_modules" ||
            lower === "logs"
          ) {
            continue;
          }
          visit(`${relPath}/${entry.name}`, true);
        }
      }
    };

    // Track whether each scope root permits directory recursion (directory_prefix / glob)
    // vs exact-file-only matching (exact_file never traverses into a directory subtree).
    const rootRecursionByPrefix = new Map<string, boolean>();
    for (const rule of taskScopeRules) {
      const prefix = rule.staticPrefixSegments.join("/");
      if (prefix.length === 0) {
        continue;
      }
      const allowsRecursion = rule.matchKind !== "exact_file";
      rootRecursionByPrefix.set(
        prefix,
        (rootRecursionByPrefix.get(prefix) ?? false) || allowsRecursion
      );
    }

    for (const rootRel of [...rootRecursionByPrefix.keys()].sort((a, b) => a.localeCompare(b))) {
      visit(rootRel, rootRecursionByPrefix.get(rootRel) ?? false);
    }

    return [...discovered.values()].sort((a, b) =>
      a.normalizedPath.localeCompare(b.normalizedPath)
    );
  }

  public buildOrReuseIndex(input: BuildScopedIndexInput): ScopedContextIndex {
    const maxIndexedFiles = input.maxIndexedFiles ?? DEFAULT_MAX_INDEXED_FILES;
    const maxFileBytes = input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

    let taskScopeRules: readonly CompiledScopeRule[];
    let globalAllowlistRules: readonly CompiledScopeRule[];
    let denylistRules: readonly CompiledScopeRule[];
    try {
      taskScopeRules = compileScopeAllowlist(input.taskScope, {
        minWildcardPrefixSegments: this.#policy.minWildcardPrefixSegments,
        label: "task.scope"
      });
      globalAllowlistRules = compileScopeAllowlist(this.#policy.globalAllowlist, {
        minWildcardPrefixSegments: this.#policy.minWildcardPrefixSegments,
        label: "globalAllowlist"
      });
      denylistRules = compileDenylistPatterns(this.#policy.additionalDenylist);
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
      taskScope: input.taskScope
    });

    const eligible = this.#discoverEligiblePaths(
      input.worktreePath,
      taskScopeRules,
      globalAllowlistRules,
      denylistRules,
      maxIndexedFiles
    );

    // Hash current eligible files to validate whether cached index is still fresh.
    const currentHashes = new Map<string, { readonly sha256: string; readonly bytes: Buffer }>();
    for (const file of eligible) {
      const bytes = readFileSync(file.absPath);
      if (bytes.byteLength > maxFileBytes || bytes.includes(0)) {
        continue;
      }
      currentHashes.set(file.normalizedPath, {
        sha256: sha256Buffer(bytes),
        bytes
      });
    }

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
        return { ...cached.index, cacheHit: true };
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
      taskScope: [...input.taskScope],
      files: entries,
      aggregateHash,
      builtAt: now,
      cacheHit: false
    };

    this.#cache.set(indexKey, { index, fileHashMap: hashMap });
    return index;
  }

  public readScopedFileSlices(input: {
    readonly worktreePath: string;
    readonly index: ScopedContextIndex;
    readonly requestedSlices?: readonly FileSliceRequest[];
    readonly maxDefaultSliceFiles?: number;
    readonly maxLinesPerSlice?: number;
    readonly maxTotalSliceBytes?: number;
  }): readonly FileSlice[] {
    const maxLinesPerSlice = input.maxLinesPerSlice ?? DEFAULT_MAX_LINES_PER_SLICE;
    const maxTotalSliceBytes = input.maxTotalSliceBytes ?? DEFAULT_MAX_TOTAL_SLICE_BYTES;
    const maxDefaultSliceFiles = input.maxDefaultSliceFiles ?? 8;

    const indexedByPath = new Map(input.index.files.map((f) => [f.path, f]));
    const realRoot = realpathSync.native(resolve(input.worktreePath));

    const requests: readonly FileSliceRequest[] =
      input.requestedSlices !== undefined && input.requestedSlices.length > 0
        ? input.requestedSlices
        : input.index.files.slice(0, maxDefaultSliceFiles).map((f) => ({ path: f.path }));

    const slices: FileSlice[] = [];
    let usedBytes = 0;

    for (const req of requests) {
      const normalized = req.path.replaceAll("\\", "/").replace(/^\.\//, "");
      const indexed = indexedByPath.get(normalized);
      if (indexed === undefined) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Requested file slice "${req.path}" is not present in the task's verified scoped context index.`
        );
      }

      const absPath = resolve(realRoot, indexed.path);
      const raw = readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");
      const allLines = raw.split("\n");
      const totalLines = allLines.length;

      const startLine = Math.max(1, req.startLine ?? 1);
      const requestedEnd = req.endLine ?? Math.min(totalLines, startLine + maxLinesPerSlice - 1);
      const endLine = Math.min(totalLines, Math.max(startLine, Math.min(requestedEnd, startLine + maxLinesPerSlice - 1)));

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
