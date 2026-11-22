import { lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { ArtifactStoreError } from "./errors.js";

export type PathLstatInspection =
  | { readonly status: "missing" }
  | { readonly status: "present"; readonly stats: Stats };

function readErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Authoritative `lstatSync`-first filesystem probe (V4R-003).
 *
 * NEVER gates `lstatSync()` behind `existsSync()` because `existsSync()` returns `false`
 * for dangling symbolic links. Treats ONLY `ENOENT` as absence and fails closed on
 * unexpected filesystem errors (`EACCES`, `EPERM`, `ELOOP`, `ENOTDIR`, `EIO`, etc.).
 */
export function inspectPathLstat(targetPath: string): PathLstatInspection {
  try {
    const stats = lstatSync(targetPath);
    return { status: "present", stats };
  } catch (error) {
    const code = readErrnoCode(error);
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    throw new ArtifactStoreError(
      code === "ENOTDIR" ? "ART_INVALID_INPUT" : "ART_IO_FAILED",
      `Failed to inspect filesystem entry "${targetPath}" (${code ?? "unknown"}): ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

export function normalizeCanonicalFsKey(absPath: string): string {
  const normalized = resolve(absPath).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isCanonicalPathInsideOrEqual(
  parentCanonical: string,
  candidateCanonical: string
): boolean {
  const normParent = normalizeCanonicalFsKey(parentCanonical);
  const normCandidate = normalizeCanonicalFsKey(candidateCanonical);
  if (normParent === normCandidate) {
    return true;
  }
  const sep = normParent.endsWith("/") ? "" : "/";
  return normCandidate.startsWith(`${normParent}${sep}`);
}

export function isCanonicalPathStrictlyInside(
  parentCanonical: string,
  candidateCanonical: string
): boolean {
  const normParent = normalizeCanonicalFsKey(parentCanonical);
  const normCandidate = normalizeCanonicalFsKey(candidateCanonical);
  if (normParent === normCandidate) {
    return false;
  }
  const sep = normParent.endsWith("/") ? "" : "/";
  return normCandidate.startsWith(`${normParent}${sep}`);
}

/**
 * Walks every segment from `rootDir` down to `targetPath` (inclusive) using `lstatSync()`
 * directly, rejecting both live symlinks, dangling symlinks, and Windows NTFS junctions/reparse points.
 */
export function assertNoSymlinkInRootChain(rootDir: string, targetPath: string): void {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Target path "${resolvedTarget}" escapes authorized root "${resolvedRoot}".`
    );
  }

  const rootCheck = inspectPathLstat(resolvedRoot);
  if (rootCheck.status === "present" && rootCheck.stats.isSymbolicLink()) {
    throw new ArtifactStoreError(
      "ART_SYMLINK_FORBIDDEN",
      `Authorized root "${resolvedRoot}" is a symlink/reparse point; refusing operation.`
    );
  }

  const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0);
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = resolve(cursor, seg);
    const inspection = inspectPathLstat(cursor);
    if (inspection.status === "missing") {
      break;
    }
    if (inspection.stats.isSymbolicLink()) {
      throw new ArtifactStoreError(
        "ART_SYMLINK_FORBIDDEN",
        `Symlink/reparse point (live or dangling) encountered at "${cursor}"; refusing artifact operation.`
      );
    }
  }
}

/**
 * Walks every existing ancestor from filesystem root down to `absPath` (inclusive) using
 * `lstatSync()` directly. Rejects live symlinks, dangling symlinks, and Windows NTFS junctions
 * at any existing path component, including a dangling leaf target.
 */
export function assertNoSymlinkInAncestorsAndTarget(absPath: string, label: string): void {
  const normalized = resolve(absPath);
  const chain: string[] = [];
  let cursor = normalized;
  while (true) {
    chain.unshift(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  for (const segmentPath of chain) {
    const inspection = inspectPathLstat(segmentPath);
    if (inspection.status === "missing") {
      break;
    }
    if (inspection.stats.isSymbolicLink()) {
      throw new ArtifactStoreError(
        "ART_SYMLINK_FORBIDDEN",
        `${label} encounters symlink/reparse point (live or dangling) at "${segmentPath}"; refusing operation.`
      );
    }
  }
}

/**
 * Canonicalizes `absPath` using `lstatSync()` directly (never `existsSync()`), rejecting
 * any live or dangling symlink along the existing ancestor chain or at the target leaf itself,
 * then resolves `realpathSync.native` on the deepest existing ancestor and appends any missing tail.
 */
export function canonicalizePathSafely(absPath: string, label = "Path"): string {
  const normalized = resolve(absPath);
  assertNoSymlinkInAncestorsAndTarget(normalized, label);

  const missingTail: string[] = [];
  let cursor = normalized;
  while (true) {
    const inspection = inspectPathLstat(cursor);
    if (inspection.status === "present") {
      if (inspection.stats.isSymbolicLink()) {
        throw new ArtifactStoreError(
          "ART_SYMLINK_FORBIDDEN",
          `${label} encounters symlink/reparse point at "${cursor}"; refusing operation.`
        );
      }
      const canonicalExisting = realpathSync.native(cursor);
      return missingTail.length > 0 ? resolve(canonicalExisting, ...missingTail) : canonicalExisting;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return normalized;
    }
    missingTail.unshift(basename(cursor));
    cursor = parent;
  }
}

/**
 * Verifies that `targetPath` does not exist on disk AND is not a dangling symlink.
 */
export function assertPathAbsentAndNotSymlink(targetPath: string, label: string): void {
  const inspection = inspectPathLstat(targetPath);
  if (inspection.status === "missing") {
    return;
  }
  if (inspection.stats.isSymbolicLink()) {
    throw new ArtifactStoreError(
      "ART_SYMLINK_FORBIDDEN",
      `${label} "${targetPath}" is an existing or dangling symlink/reparse point; refusing operation.`
    );
  }
  throw new ArtifactStoreError(
    "ART_COLLISION_DETECTED",
    `${label} "${targetPath}" already exists; refusing to overwrite existing artifact data.`
  );
}

/**
 * Verifies that `filePath` exists as a regular, non-symlink file via `lstatSync()`.
 */
export function assertRegularNonSymlinkFile(filePath: string, label: string): Stats {
  const inspection = inspectPathLstat(filePath);
  if (inspection.status === "missing") {
    throw new ArtifactStoreError(
      "ART_SOURCE_MISSING",
      `${label} not found on disk: "${filePath}".`
    );
  }
  if (inspection.stats.isSymbolicLink()) {
    throw new ArtifactStoreError(
      "ART_SYMLINK_FORBIDDEN",
      `${label} "${filePath}" is a symlink/reparse point; refusing access.`
    );
  }
  if (!inspection.stats.isFile()) {
    throw new ArtifactStoreError(
      "ART_INVALID_INPUT",
      `${label} "${filePath}" must be a regular file.`
    );
  }
  return inspection.stats;
}

/**
 * Ensures `dirPath` exists as a real non-symlink directory, rejecting any symlink or
 * dangling symlink along the ancestor chain or at `dirPath` itself.
 */
export function ensureSafeDirectoryNoSymlinks(dirPath: string, label: string): string {
  const resolvedDir = resolve(dirPath);
  assertNoSymlinkInAncestorsAndTarget(resolvedDir, label);

  const missingSegments: string[] = [];
  let cursor = resolvedDir;
  while (true) {
    const inspection = inspectPathLstat(cursor);
    if (inspection.status === "present") {
      if (inspection.stats.isSymbolicLink()) {
        throw new ArtifactStoreError(
          "ART_SYMLINK_FORBIDDEN",
          `${label} encounters symlink/reparse point at "${cursor}"; refusing directory creation.`
        );
      }
      if (!inspection.stats.isDirectory()) {
        throw new ArtifactStoreError(
          "ART_INVALID_INPUT",
          `${label} parent "${cursor}" exists and is not a directory.`
        );
      }
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    missingSegments.unshift(basename(cursor));
    cursor = parent;
  }

  for (const segment of missingSegments) {
    cursor = resolve(cursor, segment);
    const before = inspectPathLstat(cursor);
    if (before.status === "present") {
      if (before.stats.isSymbolicLink() || !before.stats.isDirectory()) {
        throw new ArtifactStoreError(
          before.stats.isSymbolicLink() ? "ART_SYMLINK_FORBIDDEN" : "ART_INVALID_INPUT",
          `${label} directory segment "${cursor}" is unsafe (symlink or non-directory).`
        );
      }
      continue;
    }
    try {
      mkdirSync(cursor);
    } catch (error) {
      if (readErrnoCode(error) !== "EEXIST") {
        throw new ArtifactStoreError(
          "ART_IO_FAILED",
          `Failed to create directory "${cursor}": ${error instanceof Error ? error.message : String(error)}`,
          error
        );
      }
    }
    const after = inspectPathLstat(cursor);
    if (after.status !== "present" || after.stats.isSymbolicLink() || !after.stats.isDirectory()) {
      throw new ArtifactStoreError(
        "ART_SYMLINK_FORBIDDEN",
        `${label} directory segment "${cursor}" failed post-create non-symlink directory verification.`
      );
    }
  }

  return realpathSync.native(resolvedDir);
}
