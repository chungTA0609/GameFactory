import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { MultiProjectError } from "./errors.js";
import {
  DEFAULT_GLOBAL_CONCURRENCY,
  DEFAULT_PROJECT_SLOT_COUNT,
  MAX_SLOTS_PER_PROJECT,
  type ManagedProjectConfig,
  type MultiProjectIsolationValidationResult,
  type MultiProjectRegistryConfig,
  type ProjectIsolationFinding,
  type ProjectSlotDescriptor,
  type ProjectSlotId
} from "./types.js";

const PROJECT_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

export function normalizeFsComparisonKey(absPath: string): string {
  const normalized = resolve(absPath).replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function pathsEqualOrNested(pathA: string, pathB: string): boolean {
  const keyA = normalizeFsComparisonKey(pathA);
  const keyB = normalizeFsComparisonKey(pathB);
  if (keyA === keyB) {
    return true;
  }
  const relAB = relative(resolve(pathA), resolve(pathB));
  if (relAB.length > 0 && !relAB.startsWith("..") && !isAbsolute(relAB)) {
    return true;
  }
  const relBA = relative(resolve(pathB), resolve(pathA));
  if (relBA.length > 0 && !relBA.startsWith("..") && !isAbsolute(relBA)) {
    return true;
  }
  return false;
}

/**
 * Canonicalizes a filesystem path (resolving existing ancestor symlinks via realpathSync.native)
 * and detects whether any existing segment — including a dangling symlink or Windows junction —
 * is a symbolic link/reparse point using `lstatSync()` directly (never gated by `existsSync()`).
 */
export function canonicalizeAndCheckSymlink(rawPath: string): {
  readonly canonicalPath: string;
  readonly hasSymlinkSegment: boolean;
  readonly symlinkPath: string | null;
} {
  const abs = resolve(rawPath);
  const tailSegments: string[] = [];
  let cursor = abs;
  let hasSymlinkSegment = false;
  let symlinkPath: string | null = null;
  let cursorExistsOnDisk = false;

  const probeLstat = (target: string):
    | { readonly kind: "missing" }
    | { readonly kind: "symlink" }
    | { readonly kind: "present" }
    | { readonly kind: "error" } => {
    try {
      const stat = lstatSync(target);
      return stat.isSymbolicLink() ? { kind: "symlink" } : { kind: "present" };
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      return code === "ENOENT" ? { kind: "missing" } : { kind: "error" };
    }
  };

  while (true) {
    const probe = probeLstat(cursor);
    if (probe.kind === "symlink") {
      hasSymlinkSegment = true;
      symlinkPath = cursor;
      cursorExistsOnDisk = true;
      break;
    }
    if (probe.kind === "present") {
      cursorExistsOnDisk = true;
      break;
    }
    if (probe.kind === "error") {
      hasSymlinkSegment = true;
      symlinkPath = cursor;
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    const base = cursor.slice(parent.length).replace(/^[\\/]+/, "");
    if (base.length > 0) {
      tailSegments.unshift(base);
    }
    cursor = parent;
  }

  let checkCursor = cursor;
  while (!hasSymlinkSegment) {
    const probe = probeLstat(checkCursor);
    if (probe.kind === "symlink" || probe.kind === "error") {
      hasSymlinkSegment = true;
      symlinkPath = checkCursor;
      break;
    }
    if (probe.kind === "missing") {
      break;
    }
    const parent = dirname(checkCursor);
    if (parent === checkCursor) {
      break;
    }
    checkCursor = parent;
  }

  let canonicalAnchor = cursor;
  if (cursorExistsOnDisk && !hasSymlinkSegment) {
    try {
      canonicalAnchor = realpathSync.native(cursor);
    } catch {
      canonicalAnchor = cursor;
    }
  }

  const canonicalPath =
    tailSegments.length > 0 ? resolve(canonicalAnchor, ...tailSegments) : canonicalAnchor;
  return { canonicalPath, hasSymlinkSegment, symlinkPath };
}

function normalizeUnityRelativePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === ".") {
    return "";
  }
  const posix = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  if (
    isAbsolute(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    posix.split("/").some((seg) => seg === ".." || seg === ".")
  ) {
    throw new MultiProjectError(
      "MP_INVALID_CONFIG",
      `unityProjectRelativePath "${raw}" must be a clean repository-relative path without traversal.`
    );
  }
  return posix;
}

export function buildProjectSlotDescriptors(
  project: ManagedProjectConfig
): readonly ProjectSlotDescriptor[] {
  const slotCount = project.slotCount ?? DEFAULT_PROJECT_SLOT_COUNT;
  if (slotCount !== 1 && slotCount !== MAX_SLOTS_PER_PROJECT) {
    throw new MultiProjectError(
      "MP_INVALID_SLOT_COUNT",
      `Project "${project.projectKey}" slotCount must be 1 or ${MAX_SLOTS_PER_PROJECT} (received ${String(slotCount)}).`,
      { projectId: project.projectId, projectKey: project.projectKey, slotCount }
    );
  }

  const unityRel = normalizeUnityRelativePath(project.unityProjectRelativePath);
  const canonicalRepoRoot = canonicalizeAndCheckSymlink(project.repoRoot).canonicalPath;
  const projectWorktreesRoot = resolve(
    canonicalizeAndCheckSymlink(project.worktreesRoot).canonicalPath,
    project.projectKey
  );
  const projectArtifactScopeRoot = resolve(
    canonicalizeAndCheckSymlink(project.artifactsRoot).canonicalPath,
    project.projectKey
  );

  const slotIds: readonly ProjectSlotId[] =
    slotCount === 2 ? ["slot-1", "slot-2"] : ["slot-1"];

  return slotIds.map((slotId) => {
    const worktreePath = resolve(projectWorktreesRoot, slotId);
    const unityProjectPath =
      unityRel.length > 0 ? resolve(worktreePath, unityRel) : worktreePath;
    const unityLibraryPath = resolve(unityProjectPath, "Library");

    return {
      projectId: project.projectId,
      projectKey: project.projectKey,
      slotId,
      canonicalRepoRoot,
      canonicalWorktreesRoot: projectWorktreesRoot,
      canonicalWorktreePath: worktreePath,
      canonicalUnityProjectPath: unityProjectPath,
      canonicalUnityLibraryPath: unityLibraryPath,
      canonicalArtifactScopeRoot: projectArtifactScopeRoot,
      scopedLeaseKey: `${project.projectId}:${slotId}`
    };
  });
}

/**
 * Deterministically validates multi-project isolation invariants (FCT-P3-01):
 * - Canonical projectId and projectKey uniqueness (no reliance on display names).
 * - Unity-only engine check (FCT-P3-03 compatibility).
 * - Slot count bounded to 1–2 per project, maxConcurrency <= slotCount, globalMaxConcurrency >= 1.
 * - ZERO shared or nested worktrees across any two `(project, slot)` identities.
 * - ZERO shared or nested mutable Unity `Library/` directories across any two `(project, slot)` identities.
 * - Symlink/junction escape rejection on configured worktree/artifact/repo paths.
 */
export function validateMultiProjectIsolation(
  config: MultiProjectRegistryConfig
): MultiProjectIsolationValidationResult {
  const findings: ProjectIsolationFinding[] = [];
  const globalMaxConcurrency = config.globalMaxConcurrency ?? DEFAULT_GLOBAL_CONCURRENCY;

  if (!Number.isInteger(globalMaxConcurrency) || globalMaxConcurrency < 1) {
    findings.push({
      severity: "error",
      code: "MP_INVALID_CONFIG",
      projectIds: [],
      paths: [],
      message: `globalMaxConcurrency must be a positive integer (received ${String(globalMaxConcurrency)}).`
    });
  }

  const seenProjectIds = new Set<string>();
  const seenProjectKeys = new Set<string>();
  const allSlots: ProjectSlotDescriptor[] = [];
  const seenRepoRoots: { readonly projectId: string; readonly canonicalRepoRoot: string }[] = [];

  for (const project of config.projects) {
    const id = project.projectId.trim();
    const key = project.projectKey.trim();

    if (id.length === 0 || CONTROL_CHAR_PATTERN.test(id)) {
      findings.push({
        severity: "error",
        code: "MP_INVALID_CONFIG",
        projectIds: [project.projectId],
        paths: [],
        message: `Project has invalid empty or control-character projectId "${project.projectId}".`
      });
      continue;
    }

    if (!PROJECT_KEY_PATTERN.test(key)) {
      findings.push({
        severity: "error",
        code: "MP_INVALID_CONFIG",
        projectIds: [id],
        paths: [],
        message: `Project "${id}" has invalid projectKey "${project.projectKey}".`
      });
      continue;
    }

    if (seenProjectIds.has(id)) {
      findings.push({
        severity: "error",
        code: "MP_DUPLICATE_PROJECT_ID",
        projectIds: [id],
        paths: [],
        message: `Duplicate canonical projectId "${id}" detected in multi-project registry.`
      });
    }
    seenProjectIds.add(id);

    const keyNorm = key.toLowerCase();
    if (seenProjectKeys.has(keyNorm)) {
      findings.push({
        severity: "error",
        code: "MP_DUPLICATE_PROJECT_KEY",
        projectIds: [id],
        paths: [],
        message: `Duplicate projectKey "${key}" detected (case-insensitive collision on Windows).`
      });
    }
    seenProjectKeys.add(keyNorm);

    const engine = (project.engine ?? "unity").trim().toLowerCase();
    if (engine !== "unity") {
      findings.push({
        severity: "error",
        code: "MP_UNSUPPORTED_ENGINE",
        projectIds: [id],
        paths: [],
        message: `Project "${key}" requested unsupported engine "${project.engine}"; only "unity" is implemented (Architecture Change Request required per FCT-P3-03).`
      });
    }

    const slotCount = project.slotCount ?? DEFAULT_PROJECT_SLOT_COUNT;
    const maxConcurrency = project.maxConcurrency ?? DEFAULT_PROJECT_SLOT_COUNT;
    if (slotCount !== 1 && slotCount !== MAX_SLOTS_PER_PROJECT) {
      findings.push({
        severity: "error",
        code: "MP_INVALID_SLOT_COUNT",
        projectIds: [id],
        paths: [],
        message: `Project "${key}" slotCount must be 1 or 2 (received ${String(slotCount)}).`
      });
      continue;
    }
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > slotCount) {
      findings.push({
        severity: "error",
        code: "MP_CONCURRENCY_EXCEEDS_SLOTS",
        projectIds: [id],
        paths: [],
        message: `Project "${key}" maxConcurrency (${String(maxConcurrency)}) must be an integer between 1 and slotCount (${slotCount}).`
      });
    }

    for (const [label, rawPath] of [
      ["repoRoot", project.repoRoot],
      ["worktreesRoot", project.worktreesRoot],
      ["artifactsRoot", project.artifactsRoot]
    ] as const) {
      const check = canonicalizeAndCheckSymlink(rawPath);
      if (check.hasSymlinkSegment) {
        findings.push({
          severity: "error",
          code: "MP_SYMLINK_ESCAPE_FORBIDDEN",
          projectIds: [id],
          paths: [rawPath, check.symlinkPath ?? check.canonicalPath],
          message: `Project "${key}" ${label} traverses symlink/junction "${check.symlinkPath}"; refusing unsafe path.`
        });
      }
    }

    let descriptors: readonly ProjectSlotDescriptor[];
    try {
      descriptors = buildProjectSlotDescriptors(project);
    } catch (error) {
      findings.push({
        severity: "error",
        code: error instanceof MultiProjectError ? error.code : "MP_INVALID_CONFIG",
        projectIds: [id],
        paths: [project.repoRoot, project.worktreesRoot],
        message: error instanceof Error ? error.message : String(error)
      });
      continue;
    }

    // Check repo root overlap across distinct projects (prevent shared mutable repo roots).
    const canonicalRepo = descriptors[0]!.canonicalRepoRoot;
    for (const prior of seenRepoRoots) {
      if (pathsEqualOrNested(prior.canonicalRepoRoot, canonicalRepo)) {
        findings.push({
          severity: "error",
          code: "MP_OVERLAPPING_PATH_FORBIDDEN",
          projectIds: [prior.projectId, id],
          paths: [prior.canonicalRepoRoot, canonicalRepo],
          message: `Projects "${prior.projectId}" and "${id}" have identical or nested repoRoot paths.`
        });
      }
    }
    seenRepoRoots.push({ projectId: id, canonicalRepoRoot: canonicalRepo });

    // Check every slot's worktree & Library/ isolation against repo root and all other slots.
    for (const slot of descriptors) {
      if (pathsEqualOrNested(slot.canonicalRepoRoot, slot.canonicalWorktreePath)) {
        findings.push({
          severity: "error",
          code: "MP_OVERLAPPING_PATH_FORBIDDEN",
          projectIds: [slot.projectId],
          paths: [slot.canonicalRepoRoot, slot.canonicalWorktreePath],
          message: `Slot "${slot.projectKey}/${slot.slotId}" worktree path overlaps primary repoRoot; worktree slots must be isolated.`
        });
      }

      for (const existing of allSlots) {
        if (pathsEqualOrNested(existing.canonicalWorktreePath, slot.canonicalWorktreePath)) {
          findings.push({
            severity: "error",
            code: "MP_SHARED_WORKTREE_FORBIDDEN",
            projectIds: [existing.projectId, slot.projectId],
            paths: [existing.canonicalWorktreePath, slot.canonicalWorktreePath],
            message: `Worktree collision between "${existing.projectKey}/${existing.slotId}" and "${slot.projectKey}/${slot.slotId}".`
          });
        }

        if (pathsEqualOrNested(existing.canonicalUnityLibraryPath, slot.canonicalUnityLibraryPath)) {
          findings.push({
            severity: "error",
            code: "MP_SHARED_UNITY_LIBRARY_FORBIDDEN",
            projectIds: [existing.projectId, slot.projectId],
            paths: [existing.canonicalUnityLibraryPath, slot.canonicalUnityLibraryPath],
            message: `Mutable Unity Library/ cache collision between "${existing.projectKey}/${existing.slotId}" and "${slot.projectKey}/${slot.slotId}".`
          });
        }
      }

      allSlots.push(slot);
    }
  }

  return {
    valid: findings.every((f) => f.severity !== "error"),
    globalMaxConcurrency,
    totalConfiguredSlots: allSlots.length,
    slotDescriptors: allSlots,
    findings
  };
}
