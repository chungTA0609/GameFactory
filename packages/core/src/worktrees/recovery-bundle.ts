import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  compileScopeAllowlist,
  matchScopeRule,
  resolveScopedAllowlistForUnityProject,
  type CompiledScopeRule
} from "../guardrails/index.js";
import { WorktreeError } from "./errors.js";
import {
  ChildProcessGitRunner,
  normalizeGitNullPath,
  parseGitNullPaths,
  parseGitStatusPorcelainZ
} from "./git-runner.js";
import type {
  ArchivedUntrackedFileEntry,
  GitCommandRunner,
  PersistedRecoveryEvidence,
  RecoveryBundleManifest,
  RestoreRecoveryBundleInput,
  RestoreRecoveryBundleResult,
  RollbackTaskProvenance,
  WorktreeSlotLockFile
} from "./types.js";
import { executeWithP3I003WindowsRetry } from "./windows-retry.js";

const PROTECTED_ROLLBACK_SEGMENTS: ReadonlySet<string> = new Set(["library", ".git"]);
const MTIME_CLOCK_SKEW_TOLERANCE_MS = 2_000;

export function normalizeRollbackRepoPath(rawPath: string): string {
  return normalizeGitNullPath(rawPath).replace(/\/+$/, "");
}

function pathKey(repoRelPath: string): string {
  const norm = normalizeRollbackRepoPath(repoRelPath);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/**
 * Returns true if a repository-relative path targets Unity `Library/`, `.git/`,
 * or any nested `**\/Library\/` directory that rollback must NEVER delete.
 */
export function isProtectedRollbackPath(rawPath: string): boolean {
  const normalized = normalizeRollbackRepoPath(rawPath);
  if (normalized.length === 0) {
    return true;
  }
  for (const segment of normalized.split("/")) {
    if (PROTECTED_ROLLBACK_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function assertSafeRepoRelativePath(repoRelPath: string, label: string): string {
  const normalized = normalizeRollbackRepoPath(repoRelPath);
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    /[\u0000-\u001F\u007F]/.test(normalized)
  ) {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      `Refusing unsafe ${label} path "${repoRelPath}".`
    );
  }
  for (const segment of normalized.split("/")) {
    if (segment === "" || segment === "." || segment === ".." || segment.includes(":")) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Refusing traversal or malformed segment "${segment}" in ${label} path "${repoRelPath}".`
      );
    }
  }
  return normalized;
}

function isWithinWorktreeCanonical(worktreeAbs: string, candidateAbs: string): boolean {
  const realRoot = realpathSync.native(resolve(worktreeAbs));
  const realCandidate = realpathSync.native(resolve(candidateAbs));
  const rootCmp = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const candCmp = process.platform === "win32" ? realCandidate.toLowerCase() : realCandidate;
  const rel = relative(rootCmp, candCmp);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Verifies that NO path component between `worktreePath` and `repoRelPath` is a symlink/junction,
 * that the target is a regular file strictly contained inside `worktreePath`, and returns its
 * exact raw bytes and SHA-256 hash. Fails closed on symlinks, junctions, special files, or escapes.
 */
export function inspectRegularWorktreeFile(
  worktreePath: string,
  repoRelPath: string,
  slotId?: string
): {
  readonly repoRelativePath: string;
  readonly absolutePath: string;
  readonly bytes: Buffer;
  readonly byteLength: number;
  readonly sha256: string;
  readonly mode: number;
  readonly mtimeMs: number;
} {
  const normalized = assertSafeRepoRelativePath(repoRelPath, "worktree");
  if (isProtectedRollbackPath(normalized)) {
    throw new WorktreeError(
      "WT_EXCLUDED_CACHE_PATH",
      `Refusing rollback inspection/deletion on protected path "${normalized}".`,
      { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
    );
  }

  const rootAbs = resolve(worktreePath);
  const segments = normalized.split("/");
  let cursor = rootAbs;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = resolve(cursor, segments[i]!);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      throw new WorktreeError(
        "WT_ROLLBACK_INVENTORY_DRIFT",
        `Cannot lstat "${normalized}" during rollback verification: ${error instanceof Error ? error.message : String(error)}`,
        { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
      );
    }
    if (stat.isSymbolicLink()) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Refusing automated rollback on symlink/junction path "${normalized}".`,
        { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
      );
    }
    const isLeaf = i === segments.length - 1;
    if (isLeaf) {
      if (!stat.isFile()) {
        throw new WorktreeError(
          "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
          `Refusing automated rollback on non-regular file "${normalized}".`,
          { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
        );
      }
      if (!isWithinWorktreeCanonical(rootAbs, cursor)) {
        throw new WorktreeError(
          "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
          `Refusing automated rollback: canonical path of "${normalized}" escapes isolated worktree "${worktreePath}".`,
          { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
        );
      }
      const bytes = readFileSync(cursor);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      return {
        repoRelativePath: normalized,
        absolutePath: cursor,
        bytes,
        byteLength: bytes.length,
        sha256,
        mode: stat.mode,
        mtimeMs: stat.mtimeMs
      };
    } else if (!stat.isDirectory()) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Intermediate component of "${normalized}" is not a directory.`,
        { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
      );
    }
  }

  throw new WorktreeError(
    "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
    `Failed to resolve worktree file "${normalized}".`,
    { ...(slotId !== undefined ? { slotId } : {}), worktreePath }
  );
}

/**
 * Enumerates non-ignored untracked files via machine-readable NUL-delimited Git output
 * (`git ls-files --others --exclude-standard -z`), excluding protected `Library/` and `.git/` paths.
 */
export async function enumerateUntrackedRollbackCandidates(
  git: GitCommandRunner,
  worktreePath: string,
  slotId?: string
): Promise<readonly string[]> {
  const res = await git.exec(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    worktreePath
  );
  if (res.exitCode !== 0) {
    throw new WorktreeError(
      "WT_GIT_COMMAND_FAILED",
      `git ls-files --others --exclude-standard -z failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
      { ...(slotId !== undefined ? { slotId } : {}), worktreePath, exitCode: res.exitCode }
    );
  }
  const rawPaths = parseGitNullPaths(res.stdout);
  const filtered: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPaths) {
    const normalized = normalizeRollbackRepoPath(raw);
    if (normalized.length === 0 || isProtectedRollbackPath(normalized)) {
      continue;
    }
    const key = pathKey(normalized);
    if (!seen.has(key)) {
      seen.add(key);
      filtered.push(normalized);
    }
  }
  return filtered.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function matchesCompiledScopeOrUnityMeta(
  compiledRules: readonly CompiledScopeRule[],
  repoRelPath: string
): boolean {
  const normalized = normalizeRollbackRepoPath(repoRelPath);
  if (compiledRules.some((rule) => matchScopeRule(rule, normalized))) {
    return true;
  }
  if (normalized.toLowerCase().endsWith(".meta")) {
    const baseAsset = normalized.slice(0, -5);
    if (baseAsset.length > 0 && compiledRules.some((rule) => matchScopeRule(rule, baseAsset))) {
      return true;
    }
  }
  return false;
}

export interface InspectedUntrackedRollbackTarget {
  readonly repoRelativePath: string;
  readonly absolutePath: string;
  readonly bytes: Buffer;
  readonly byteLength: number;
  readonly sha256: string;
  readonly mode: number;
  readonly mtimeMs: number;
}

export interface ValidatedRollbackInventory {
  readonly trackedModifiedPaths: readonly string[];
  readonly untrackedTargets: readonly InspectedUntrackedRollbackTarget[];
  readonly headDiffersFromBeforeRef: boolean;
  readonly hasTrackedChanges: boolean;
}

/**
 * Enforces F01 Scope & Provenance invariants before ANY destructive Git reset or untracked deletion:
 * - Never trusts `confirmNoUserChanges` or Git untracked status alone.
 * - Verifies EVERY modified tracked file AND EVERY untracked candidate is inside approved task scope.
 * - Rejects pre-existing untracked files and any untracked file whose task ownership cannot be
 *   positively established via `knownTaskOwnedPaths` or verified clean pre-task baseline provenance.
 * - Rejects symlinks/junctions and protected `Library/` / `.git/` paths.
 */
export async function validateRollbackInventoryScopeAndProvenance(params: {
  readonly git: GitCommandRunner;
  readonly worktreePath: string;
  readonly slotId: string;
  readonly beforeTaskRef: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly taskScope: readonly string[] | undefined;
  readonly unityProjectRelativePath: string;
  readonly taskProvenance?: RollbackTaskProvenance;
  readonly slotLockFile?: WorktreeSlotLockFile | null;
}): Promise<ValidatedRollbackInventory> {
  const headRes = await params.git.exec(["rev-parse", "HEAD"], params.worktreePath);
  if (headRes.exitCode !== 0) {
    throw new WorktreeError(
      "WT_GIT_COMMAND_FAILED",
      `git rev-parse HEAD failed (exit ${headRes.exitCode}): ${headRes.stderr.trim()}`,
      { slotId: params.slotId, worktreePath: params.worktreePath, exitCode: headRes.exitCode }
    );
  }
  const currentHead = headRes.stdout.trim().toLowerCase();
  const headDiffersFromBeforeRef = currentHead !== params.beforeTaskRef.toLowerCase();

  const statusRes = await params.git.exec(
    ["status", "--porcelain", "-z", "--untracked-files=all"],
    params.worktreePath
  );
  if (statusRes.exitCode !== 0) {
    throw new WorktreeError(
      "WT_GIT_COMMAND_FAILED",
      `git status --porcelain -z failed (exit ${statusRes.exitCode}): ${statusRes.stderr.trim()}`,
      { slotId: params.slotId, worktreePath: params.worktreePath, exitCode: statusRes.exitCode }
    );
  }
  const parsedStatus = parseGitStatusPorcelainZ(statusRes.stdout);

  const diffNamesRes = await params.git.exec(
    ["diff", "--name-only", "-z", params.beforeTaskRef],
    params.worktreePath
  );
  if (diffNamesRes.exitCode !== 0) {
    throw new WorktreeError(
      "WT_GIT_COMMAND_FAILED",
      `git diff --name-only -z ${params.beforeTaskRef} failed (exit ${diffNamesRes.exitCode}): ${diffNamesRes.stderr.trim()}`,
      { slotId: params.slotId, worktreePath: params.worktreePath, exitCode: diffNamesRes.exitCode }
    );
  }

  const trackedSet = new Map<string, string>();
  for (const p of [
    ...parsedStatus.stagedPaths,
    ...parsedStatus.unstagedPaths,
    ...parsedStatus.conflictedPaths,
    ...parseGitNullPaths(diffNamesRes.stdout)
  ]) {
    const norm = normalizeRollbackRepoPath(p);
    if (norm.length > 0 && !isProtectedRollbackPath(norm)) {
      trackedSet.set(pathKey(norm), norm);
    }
  }
  const trackedModifiedPaths = [...trackedSet.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hasTrackedChanges =
    headDiffersFromBeforeRef ||
    parsedStatus.stagedPaths.length > 0 ||
    parsedStatus.unstagedPaths.length > 0 ||
    parsedStatus.conflictedPaths.length > 0 ||
    trackedModifiedPaths.length > 0;

  const untrackedCandidates = await enumerateUntrackedRollbackCandidates(
    params.git,
    params.worktreePath,
    params.slotId
  );

  // If nothing tracked or untracked needs mutation, return clean no-op inventory immediately.
  if (!hasTrackedChanges && untrackedCandidates.length === 0) {
    return {
      trackedModifiedPaths: [],
      untrackedTargets: [],
      headDiffersFromBeforeRef: false,
      hasTrackedChanges: false
    };
  }

  // Compile authoritative task scope (projected for nested Unity project roots if configured).
  const rawScope = params.taskProvenance?.authorizedScope ?? params.taskScope;
  if (rawScope === undefined || rawScope.length === 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Refusing destructive rollback: no approved task scope is available for task "${params.taskId}".`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: [...trackedModifiedPaths, ...untrackedCandidates]
      }
    );
  }

  const projectedScope = resolveScopedAllowlistForUnityProject(
    rawScope,
    params.unityProjectRelativePath
  );
  let compiledScope: readonly CompiledScopeRule[];
  try {
    compiledScope = compileScopeAllowlist(projectedScope, { label: "rollback_task_scope" });
  } catch (error) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Invalid task scope for rollback: ${error instanceof Error ? error.message : String(error)}`,
      { slotId: params.slotId, worktreePath: params.worktreePath, taskId: params.taskId }
    );
  }

  // 1. Validate EVERY tracked modification affected by `git reset --hard` is within task scope.
  const outOfScopeTracked = trackedModifiedPaths.filter(
    (p) => !matchesCompiledScopeOrUnityMeta(compiledScope, p)
  );
  if (outOfScopeTracked.length > 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Refusing destructive git reset --hard: tracked modification(s) fall outside approved task scope: ${outOfScopeTracked.join(", ")}.`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: outOfScopeTracked
      }
    );
  }

  // 2. Validate EVERY non-ignored untracked file for scope, regular-file safety, and ownership provenance.
  if (untrackedCandidates.length === 0) {
    return {
      trackedModifiedPaths,
      untrackedTargets: [],
      headDiffersFromBeforeRef,
      hasTrackedChanges
    };
  }

  const outOfScopeUntracked = untrackedCandidates.filter(
    (p) => !matchesCompiledScopeOrUnityMeta(compiledScope, p)
  );
  if (outOfScopeUntracked.length > 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Refusing automated cleanup: untracked file(s) fall outside approved task scope (preserving potentially unrelated operator files): ${outOfScopeUntracked.join(", ")}.`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: outOfScopeUntracked
      }
    );
  }

  const lockMatchesAttempt =
    params.slotLockFile !== undefined &&
    params.slotLockFile !== null &&
    params.slotLockFile.taskId === params.taskId &&
    params.slotLockFile.attemptId === params.attemptId;

  const knownOwnedSet = new Set(
    (params.taskProvenance?.knownTaskOwnedPaths ?? []).map((p) => pathKey(p))
  );
  const preExistingSet = new Set(
    [
      ...(params.taskProvenance?.preExistingUntrackedPaths ?? []),
      ...(lockMatchesAttempt ? (params.slotLockFile?.preTaskUntrackedPaths ?? []) : [])
    ].map((p) => pathKey(p))
  );
  const cleanBeforeTaskStart =
    params.taskProvenance?.cleanBeforeTaskStart === true ||
    (params.taskProvenance?.cleanBeforeTaskStart !== false &&
      lockMatchesAttempt &&
      params.slotLockFile?.preTaskCleanVerified === true);
  const taskStartedAtMs =
    params.taskProvenance?.taskStartedAtMs ??
    (lockMatchesAttempt ? params.slotLockFile?.preparedAtMs : undefined);

  const untrackedTargets: InspectedUntrackedRollbackTarget[] = [];
  const unverifiedPaths: string[] = [];

  for (const relPath of untrackedCandidates) {
    // Inspect filesystem entry (rejects symlinks/junctions/escapes/special files immediately).
    const inspected = inspectRegularWorktreeFile(params.worktreePath, relPath, params.slotId);
    const key = pathKey(inspected.repoRelativePath);

    if (preExistingSet.has(key)) {
      unverifiedPaths.push(`${inspected.repoRelativePath} (pre-existing before task start)`);
      continue;
    }

    const explicitlyOwned = knownOwnedSet.has(key);
    const provenByCleanBaseline =
      cleanBeforeTaskStart &&
      (taskStartedAtMs === undefined ||
        inspected.mtimeMs >= taskStartedAtMs - MTIME_CLOCK_SKEW_TOLERANCE_MS);

    if (!explicitlyOwned && !provenByCleanBaseline) {
      const reasonDetail = !cleanBeforeTaskStart
        ? "no verified clean-start baseline or explicit task ownership provenance"
        : `file mtime (${new Date(inspected.mtimeMs).toISOString()}) predates task start (${new Date(taskStartedAtMs!).toISOString()})`;
      unverifiedPaths.push(`${inspected.repoRelativePath} (${reasonDetail})`);
      continue;
    }

    untrackedTargets.push(inspected);
  }

  if (unverifiedPaths.length > 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      `Refusing automated deletion of untracked file(s) with unverified ownership/provenance: ${unverifiedPaths.join("; ")}.`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: untrackedCandidates
      }
    );
  }

  return {
    trackedModifiedPaths,
    untrackedTargets,
    headDiffersFromBeforeRef,
    hasTrackedChanges
  };
}

export async function writeDurableBufferWithP3I003Retry(
  filePath: string,
  buffer: Buffer,
  operation: string,
  canRetryBeforeAttempt?: () => Promise<{ readonly allowed: boolean; readonly reason?: string }>
): Promise<{ readonly sha256: string; readonly byteLength: number }> {
  const expectedSha256 = createHash("sha256").update(buffer).digest("hex");

  await executeWithP3I003WindowsRetry(
    () => {
      const fd = openSync(filePath, "w");
      try {
        let offset = 0;
        while (offset < buffer.length) {
          const written = writeSync(fd, buffer, offset, buffer.length - offset);
          if (written <= 0) {
            throw new Error(`Short write while persisting "${filePath}".`);
          }
          offset += written;
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    {
      operation,
      ...(canRetryBeforeAttempt !== undefined ? { canRetryBeforeAttempt } : {})
    }
  );

  return { sha256: expectedSha256, byteLength: buffer.length };
}

export function verifyPersistedFileSha256Strict(
  filePath: string,
  expectedSha256: string,
  label: string,
  details?: { readonly slotId?: string; readonly worktreePath?: string }
): void {
  let actualSha256: string;
  try {
    const onDisk = readFileSync(filePath);
    actualSha256 = createHash("sha256").update(onDisk).digest("hex");
  } catch (error) {
    throw new WorktreeError(
      "WT_RECOVERY_EVIDENCE_FAILED",
      `Cannot read back persisted ${label} at "${filePath}" for SHA-256 verification: ${error instanceof Error ? error.message : String(error)}`,
      details
    );
  }
  if (actualSha256 !== expectedSha256) {
    throw new WorktreeError(
      "WT_RECOVERY_EVIDENCE_FAILED",
      `Persisted ${label} at "${filePath}" failed SHA-256 integrity check (expected ${expectedSha256}, actual ${actualSha256}). Refusing destructive rollback.`,
      details
    );
  }
}

/**
 * Captures and readback-verifies the complete lossless recovery bundle strictly OUTSIDE
 * all Git worktrees:
 * - Tracked diff patch (`<baseName>.patch`)
 * - Full raw bytes of every authorized untracked file (`<baseName>-untracked/<index>.bin`)
 * - Complete restoration manifest (`<baseName>.json`) with per-file SHA-256 checksums
 */
export async function captureAndVerifyLosslessRecoveryBundle(params: {
  readonly git: GitCommandRunner;
  readonly worktreePath: string;
  readonly slotId: string;
  readonly recoveryDiffsDir: string;
  readonly assertRecoveryDiffsDirExternal: () => void;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly beforeTaskRef: string;
  readonly actor: string;
  readonly fencingToken?: number;
  readonly inventory: ValidatedRollbackInventory;
  readonly canRetryFs?: () => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
  readonly beforeEvidenceVerify?: (paths: {
    readonly preservedDiffPath: string;
    readonly preservedManifestPath: string;
    readonly preservedBundleDir: string | null;
    readonly archivedUntrackedFiles: readonly ArchivedUntrackedFileEntry[];
  }) => Promise<void>;
}): Promise<PersistedRecoveryEvidence> {
  params.assertRecoveryDiffsDirExternal();

  await executeWithP3I003WindowsRetry(
    () => {
      mkdirSync(params.recoveryDiffsDir, { recursive: true });
    },
    {
      operation: "mkdir_recovery_diffs_dir",
      ...(params.canRetryFs !== undefined ? { canRetryBeforeAttempt: params.canRetryFs } : {})
    }
  );
  // Re-verify canonical path AFTER creating directory (blocks post-mkdir junction tricks).
  params.assertRecoveryDiffsDirExternal();

  const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const safeTaskKey = params.taskKey.replace(/[^A-Za-z0-9_-]/g, "_");
  const uniqueSuffix = randomUUID().slice(0, 8);
  const baseName = `${safeTaskKey}-${params.attemptId}-${stamp}-${uniqueSuffix}`;
  const preservedDiffPath = resolve(params.recoveryDiffsDir, `${baseName}.patch`);
  const preservedManifestPath = resolve(params.recoveryDiffsDir, `${baseName}.json`);

  const diffRes = await params.git.exec(["diff", params.beforeTaskRef], params.worktreePath);
  if (diffRes.exitCode !== 0) {
    throw new WorktreeError(
      "WT_GIT_COMMAND_FAILED",
      `git diff ${params.beforeTaskRef} failed (exit ${diffRes.exitCode}): ${diffRes.stderr.trim()}`,
      { slotId: params.slotId, worktreePath: params.worktreePath, exitCode: diffRes.exitCode }
    );
  }
  const statusRes = await params.git.exec(
    ["status", "--porcelain", "-z", "--untracked-files=all"],
    params.worktreePath
  );
  if (statusRes.exitCode !== 0) {
    throw new WorktreeError(
      "WT_GIT_COMMAND_FAILED",
      `git status --porcelain -z failed (exit ${statusRes.exitCode}): ${statusRes.stderr.trim()}`,
      { slotId: params.slotId, worktreePath: params.worktreePath, exitCode: statusRes.exitCode }
    );
  }
  const parsedStatus = parseGitStatusPorcelainZ(statusRes.stdout);

  const diffWrite = await writeDurableBufferWithP3I003Retry(
    preservedDiffPath,
    Buffer.from(diffRes.stdout, "utf8"),
    "write_recovery_diff_patch",
    params.canRetryFs
  );

  // Archive complete raw bytes of EVERY authorized untracked target file!
  let preservedBundleDir: string | null = null;
  const archivedUntrackedFiles: ArchivedUntrackedFileEntry[] = [];

  if (params.inventory.untrackedTargets.length > 0) {
    preservedBundleDir = resolve(params.recoveryDiffsDir, `${baseName}-untracked`);
    await executeWithP3I003WindowsRetry(
      () => {
        mkdirSync(preservedBundleDir!, { recursive: true });
      },
      {
        operation: "mkdir_recovery_untracked_bundle_dir",
        ...(params.canRetryFs !== undefined ? { canRetryBeforeAttempt: params.canRetryFs } : {})
      }
    );
    params.assertRecoveryDiffsDirExternal();

    for (let i = 0; i < params.inventory.untrackedTargets.length; i += 1) {
      const target = params.inventory.untrackedTargets[i]!;
      const archiveFileName = `${String(i).padStart(4, "0")}-${target.sha256.slice(0, 12)}.bin`;
      const archiveFilePath = resolve(preservedBundleDir, archiveFileName);
      const written = await writeDurableBufferWithP3I003Retry(
        archiveFilePath,
        target.bytes,
        `write_recovery_untracked_${i}`,
        params.canRetryFs
      );
      if (written.sha256 !== target.sha256 || written.byteLength !== target.byteLength) {
        throw new WorktreeError(
          "WT_RECOVERY_EVIDENCE_FAILED",
          `Archived untracked file "${target.repoRelativePath}" hash mismatch during write.`,
          { slotId: params.slotId, worktreePath: params.worktreePath }
        );
      }
      archivedUntrackedFiles.push({
        repoRelativePath: target.repoRelativePath,
        archiveFileName,
        archiveFilePath,
        byteLength: target.byteLength,
        sha256: target.sha256,
        mode: target.mode,
        mtimeMs: target.mtimeMs
      });
    }
  }

  const manifestObj: RecoveryBundleManifest = {
    schemaVersion: "2.0",
    slotId: params.slotId,
    worktreePath: params.worktreePath,
    taskId: params.taskId,
    taskKey: params.taskKey,
    attemptId: params.attemptId,
    beforeTaskRef: params.beforeTaskRef,
    capturedAt: new Date().toISOString(),
    actor: params.actor,
    ...(params.fencingToken !== undefined ? { fencingToken: params.fencingToken } : {}),
    status: parsedStatus,
    diffPath: preservedDiffPath,
    diffSha256: diffWrite.sha256,
    diffByteLength: diffWrite.byteLength,
    untrackedBundleDir: preservedBundleDir,
    archivedUntrackedFiles,
    trackedModifiedPaths: params.inventory.trackedModifiedPaths
  };

  const manifestJson = `${JSON.stringify(manifestObj, null, 2)}\n`;
  const manifestWrite = await writeDurableBufferWithP3I003Retry(
    preservedManifestPath,
    Buffer.from(manifestJson, "utf8"),
    "write_recovery_manifest_json",
    params.canRetryFs
  );

  if (params.beforeEvidenceVerify !== undefined) {
    await params.beforeEvidenceVerify({
      preservedDiffPath,
      preservedManifestPath,
      preservedBundleDir,
      archivedUntrackedFiles
    });
  }

  const errDetails = { slotId: params.slotId, worktreePath: params.worktreePath };
  verifyPersistedFileSha256Strict(
    preservedDiffPath,
    diffWrite.sha256,
    "recovery diff patch",
    errDetails
  );
  verifyPersistedFileSha256Strict(
    preservedManifestPath,
    manifestWrite.sha256,
    "recovery manifest",
    errDetails
  );
  for (const archived of archivedUntrackedFiles) {
    verifyPersistedFileSha256Strict(
      archived.archiveFilePath,
      archived.sha256,
      `archived untracked file "${archived.repoRelativePath}"`,
      errDetails
    );
  }

  return {
    preservedDiffPath,
    preservedManifestPath,
    preservedBundleDir,
    diffSha256: diffWrite.sha256,
    manifestSha256: manifestWrite.sha256,
    diffByteLength: diffWrite.byteLength,
    archivedUntrackedFiles,
    trackedModifiedPaths: params.inventory.trackedModifiedPaths
  };
}

/**
 * Re-verifies right before untracked deletion that:
 * 1. The live untracked file set in `worktreePath` matches the archived set 1-for-1 (no new files appeared!).
 * 2. Every live file on disk is still a non-symlink regular file whose SHA-256 matches its verified archive.
 * 3. Every external archive file still exists with its verified SHA-256.
 */
export async function verifyUntrackedInventoryUnchangedBeforeDelete(params: {
  readonly git: GitCommandRunner;
  readonly worktreePath: string;
  readonly slotId: string;
  readonly archivedUntrackedFiles: readonly ArchivedUntrackedFileEntry[];
}): Promise<void> {
  const liveCandidates = await enumerateUntrackedRollbackCandidates(
    params.git,
    params.worktreePath,
    params.slotId
  );

  const expectedByKey = new Map<string, ArchivedUntrackedFileEntry>();
  for (const entry of params.archivedUntrackedFiles) {
    expectedByKey.set(pathKey(entry.repoRelativePath), entry);
  }

  const unexpectedPaths: string[] = [];
  const liveKeys = new Set<string>();
  for (const livePath of liveCandidates) {
    const key = pathKey(livePath);
    liveKeys.add(key);
    if (!expectedByKey.has(key)) {
      unexpectedPaths.push(livePath);
    }
  }
  if (unexpectedPaths.length > 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_INVENTORY_DRIFT",
      `Refusing untracked cleanup: new unarchived untracked file(s) appeared between inventory and deletion: ${unexpectedPaths.join(", ")}.`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        blockedPaths: unexpectedPaths
      }
    );
  }

  for (const entry of params.archivedUntrackedFiles) {
    const key = pathKey(entry.repoRelativePath);
    if (!liveKeys.has(key)) {
      throw new WorktreeError(
        "WT_ROLLBACK_INVENTORY_DRIFT",
        `Refusing untracked cleanup: archived file "${entry.repoRelativePath}" disappeared or changed status before deletion.`,
        {
          slotId: params.slotId,
          worktreePath: params.worktreePath,
          blockedPaths: [entry.repoRelativePath]
        }
      );
    }

    // Re-verify external archive still intact before deleting worktree copy.
    verifyPersistedFileSha256Strict(
      entry.archiveFilePath,
      entry.sha256,
      `pre-delete archived untracked file "${entry.repoRelativePath}"`,
      { slotId: params.slotId, worktreePath: params.worktreePath }
    );

    // Re-inspect live worktree file and verify byte-for-byte SHA-256 match!
    const liveFile = inspectRegularWorktreeFile(
      params.worktreePath,
      entry.repoRelativePath,
      params.slotId
    );
    if (liveFile.sha256 !== entry.sha256 || liveFile.byteLength !== entry.byteLength) {
      throw new WorktreeError(
        "WT_ROLLBACK_INVENTORY_DRIFT",
        `Refusing untracked cleanup: "${entry.repoRelativePath}" was modified between archive capture and deletion (archived ${entry.sha256}, live ${liveFile.sha256}).`,
        {
          slotId: params.slotId,
          worktreePath: params.worktreePath,
          blockedPaths: [entry.repoRelativePath]
        }
      );
    }
  }
}

/**
 * Safely deletes ONLY the exact verified archived untracked files (never broad `git clean -fd`)
 * and prunes strictly empty subdirectories left behind inside `worktreePath` (never touching
 * `worktreePath`, `Library/`, `.git/`, or any non-empty directory).
 */
export async function deleteVerifiedUntrackedFilesSafely(params: {
  readonly worktreePath: string;
  readonly slotId: string;
  readonly archivedUntrackedFiles: readonly ArchivedUntrackedFileEntry[];
  readonly canRetryFs?: () => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
}): Promise<readonly string[]> {
  const deletedPaths: string[] = [];
  const candidateParentDirs = new Set<string>();
  const rootAbs = resolve(params.worktreePath);
  const rootCmp = process.platform === "win32" ? rootAbs.toLowerCase() : rootAbs;

  for (const entry of params.archivedUntrackedFiles) {
    const normalized = assertSafeRepoRelativePath(entry.repoRelativePath, "untracked_delete");
    if (isProtectedRollbackPath(normalized)) {
      throw new WorktreeError(
        "WT_EXCLUDED_CACHE_PATH",
        `Refusing to delete protected path "${normalized}".`,
        { slotId: params.slotId, worktreePath: params.worktreePath, blockedPaths: [normalized] }
      );
    }

    const absTarget = resolve(rootAbs, normalized);
    const stat = lstatSync(absTarget);
    if (stat.isSymbolicLink() || !stat.isFile() || !isWithinWorktreeCanonical(rootAbs, absTarget)) {
      throw new WorktreeError(
        "WT_ROLLBACK_INVENTORY_DRIFT",
        `Refusing to unlink "${normalized}": target is no longer a verified regular file inside worktree.`,
        { slotId: params.slotId, worktreePath: params.worktreePath, blockedPaths: [normalized] }
      );
    }

    await executeWithP3I003WindowsRetry(
      () => {
        unlinkSync(absTarget);
      },
      {
        operation: `unlink_verified_untracked_${normalized}`,
        ...(params.canRetryFs !== undefined ? { canRetryBeforeAttempt: params.canRetryFs } : {})
      }
    );
    deletedPaths.push(normalized);

    let parentDir = dirname(absTarget);
    while (true) {
      const parentCmp = process.platform === "win32" ? parentDir.toLowerCase() : parentDir;
      if (parentCmp === rootCmp || parentDir === dirname(parentDir)) {
        break;
      }
      const relParent = normalizeRollbackRepoPath(relative(rootAbs, parentDir));
      if (relParent.length === 0 || relParent.startsWith("..") || isProtectedRollbackPath(relParent)) {
        break;
      }
      candidateParentDirs.add(parentDir);
      parentDir = dirname(parentDir);
    }
  }

  // Prune empty parent directories deepest-first (rmdirSync refuses non-empty directories safely).
  const sortedDirs = [...candidateParentDirs].sort((a, b) => b.length - a.length);
  for (const dir of sortedDirs) {
    if (!existsSync(dir)) {
      continue;
    }
    try {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        continue;
      }
      if (readdirSync(dir).length === 0) {
        await executeWithP3I003WindowsRetry(
          () => {
            rmdirSync(dir);
          },
          {
            operation: `prune_empty_dir_${relative(rootAbs, dir)}`,
            ...(params.canRetryFs !== undefined ? { canRetryBeforeAttempt: params.canRetryFs } : {})
          }
        );
      }
    } catch {
      // Non-empty or concurrently populated directory -> preserve safely.
    }
  }

  return deletedPaths;
}

/**
 * Deterministic, lossless restoration of archived untracked files (and optionally tracked diff patch)
 * from a verified external recovery bundle manifest into a target isolated worktree.
 *
 * Safety invariants:
 * - Verifies manifest structure AND SHA-256 of EVERY archived file before writing a single byte.
 * - Never writes to `Library/`, `.git/`, symlinks/junctions, or paths escaping `targetWorktreePath`.
 * - NEVER overwrites existing files unless `overwriteExisting === true` (defaults to false -> throws `WT_RESTORE_CONFLICT`).
 * - Verifies post-restore SHA-256 of every restored file byte-for-byte.
 */
export async function restoreRecoveryEvidenceBundle(
  input: RestoreRecoveryBundleInput,
  deps: { readonly git?: GitCommandRunner } = {}
): Promise<RestoreRecoveryBundleResult> {
  const manifestAbs = resolve(input.manifestPath);
  const targetRootAbs = resolve(input.targetWorktreePath);
  if (!existsSync(manifestAbs)) {
    throw new WorktreeError(
      "WT_RECOVERY_EVIDENCE_FAILED",
      `Recovery manifest "${manifestAbs}" does not exist.`
    );
  }
  if (!existsSync(targetRootAbs) || !lstatSync(targetRootAbs).isDirectory()) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `Target restoration worktree "${targetRootAbs}" does not exist or is not a directory.`
    );
  }

  let manifest: RecoveryBundleManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestAbs, "utf8")) as RecoveryBundleManifest;
  } catch (error) {
    throw new WorktreeError(
      "WT_RECOVERY_EVIDENCE_FAILED",
      `Failed to parse recovery manifest "${manifestAbs}": ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (
    manifest === null ||
    typeof manifest !== "object" ||
    manifest.schemaVersion !== "2.0" ||
    !Array.isArray(manifest.archivedUntrackedFiles) ||
    typeof manifest.beforeTaskRef !== "string"
  ) {
    throw new WorktreeError(
      "WT_RECOVERY_EVIDENCE_FAILED",
      `Recovery manifest "${manifestAbs}" is missing required schemaVersion "2.0" restoration metadata.`
    );
  }

  // 1. Pre-verify ALL archived untracked files & destination conflict rules BEFORE mutating disk.
  const verifiedPayloads: Array<{
    readonly entry: ArchivedUntrackedFileEntry;
    readonly normalizedRelPath: string;
    readonly destinationPath: string;
    readonly bytes: Buffer;
  }> = [];
  const conflictingPaths: string[] = [];

  for (const entry of manifest.archivedUntrackedFiles) {
    const normalizedRelPath = assertSafeRepoRelativePath(entry.repoRelativePath, "restore_target");
    if (isProtectedRollbackPath(normalizedRelPath)) {
      throw new WorktreeError(
        "WT_EXCLUDED_CACHE_PATH",
        `Refusing to restore protected path "${normalizedRelPath}".`,
        { worktreePath: targetRootAbs, blockedPaths: [normalizedRelPath] }
      );
    }

    const archiveAbs = resolve(entry.archiveFilePath);
    verifyPersistedFileSha256Strict(
      archiveAbs,
      entry.sha256,
      `archived restore source "${normalizedRelPath}"`,
      { worktreePath: targetRootAbs }
    );
    const bytes = readFileSync(archiveAbs);
    if (bytes.length !== entry.byteLength) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Archived restore source "${normalizedRelPath}" byte length mismatch (expected ${entry.byteLength}, actual ${bytes.length}).`,
        { worktreePath: targetRootAbs }
      );
    }

    const destinationPath = resolve(targetRootAbs, normalizedRelPath);
    const relFromRoot = relative(targetRootAbs, destinationPath);
    if (relFromRoot.length === 0 || relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Restore destination "${normalizedRelPath}" escapes target worktree "${targetRootAbs}".`,
        { worktreePath: targetRootAbs, blockedPaths: [normalizedRelPath] }
      );
    }

    if (existsSync(destinationPath)) {
      const existingStat = lstatSync(destinationPath);
      if (existingStat.isSymbolicLink() || input.overwriteExisting !== true) {
        conflictingPaths.push(normalizedRelPath);
        continue;
      }
    }

    verifiedPayloads.push({
      entry,
      normalizedRelPath,
      destinationPath,
      bytes
    });
  }

  if (conflictingPaths.length > 0) {
    throw new WorktreeError(
      "WT_RESTORE_CONFLICT",
      `Refusing to overwrite existing file(s) during recovery bundle restoration (set overwriteExisting=true explicitly if intended): ${conflictingPaths.join(", ")}.`,
      { worktreePath: targetRootAbs, blockedPaths: conflictingPaths }
    );
  }

  if (input.applyTrackedPatch === true && manifest.diffByteLength > 0) {
    verifyPersistedFileSha256Strict(
      resolve(manifest.diffPath),
      manifest.diffSha256,
      "recovery tracked diff patch",
      { worktreePath: targetRootAbs }
    );
  }

  // 2. Restore every archived untracked file byte-for-byte with fsync + readback SHA-256 check.
  const restoredUntrackedFiles: Array<{
    readonly repoRelativePath: string;
    readonly restoredPath: string;
    readonly byteLength: number;
    readonly sha256: string;
  }> = [];

  for (const item of verifiedPayloads) {
    const parentDir = dirname(item.destinationPath);
    mkdirSync(parentDir, { recursive: true });
    if (!isWithinWorktreeCanonical(targetRootAbs, parentDir) && resolve(parentDir) !== resolve(targetRootAbs)) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Restore parent directory for "${item.normalizedRelPath}" resolves outside target worktree.`,
        { worktreePath: targetRootAbs, blockedPaths: [item.normalizedRelPath] }
      );
    }
    await writeDurableBufferWithP3I003Retry(
      item.destinationPath,
      item.bytes,
      `restore_untracked_${item.normalizedRelPath}`
    );
    verifyPersistedFileSha256Strict(
      item.destinationPath,
      item.entry.sha256,
      `restored file "${item.normalizedRelPath}"`,
      { worktreePath: targetRootAbs }
    );
    restoredUntrackedFiles.push({
      repoRelativePath: item.normalizedRelPath,
      restoredPath: item.destinationPath,
      byteLength: item.bytes.length,
      sha256: item.entry.sha256
    });
  }

  let trackedPatchApplied = false;
  if (input.applyTrackedPatch === true && manifest.diffByteLength > 0) {
    const git = deps.git ?? new ChildProcessGitRunner();
    const applyRes = await git.exec(["apply", "--whitespace=nowarn", resolve(manifest.diffPath)], targetRootAbs);
    if (applyRes.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `Failed to apply preserved recovery diff patch "${manifest.diffPath}": ${applyRes.stderr.trim() || applyRes.stdout.trim()}`,
        { worktreePath: targetRootAbs, exitCode: applyRes.exitCode }
      );
    }
    trackedPatchApplied = true;
  }

  return {
    manifestPath: manifestAbs,
    targetWorktreePath: targetRootAbs,
    beforeTaskRef: manifest.beforeTaskRef,
    restoredUntrackedFiles,
    trackedPatchApplied
  };
}
