import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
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
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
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
  VerifiedTaskOwnedFileRecord,
  WorktreeSlotLockFile
} from "./types.js";
import { executeWithP3I003WindowsRetry } from "./windows-retry.js";

const PROTECTED_ROLLBACK_SEGMENTS: ReadonlySet<string> = new Set(["library", ".git"]);
const MTIME_CLOCK_SKEW_TOLERANCE_MS = 2_000;
const SAFE_ARCHIVE_FILENAME_PATTERN = /^[A-Za-z0-9._-]+$/;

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

function canonicalPathsEqual(a: string, b: string): boolean {
  const realA = realpathSync.native(resolve(a));
  const realB = realpathSync.native(resolve(b));
  return process.platform === "win32"
    ? realA.toLowerCase() === realB.toLowerCase()
    : realA === realB;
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
 * Verifies every intermediate directory segment between `rootAbs` and `repoRelPath` via `lstatSync`
 * (rejecting symlinks, junctions, and canonical escapes). Stops cleanly on `ENOENT` only when
 * `allowMissingTail === true`.
 */
function assertNoSymlinkAncestors(
  rootAbs: string,
  segments: readonly string[],
  options: {
    readonly allowMissingTail: boolean;
    readonly label: string;
    readonly slotId?: string;
    readonly worktreePath: string;
    readonly fullRelPath: string;
  }
): { readonly existingDepth: number } {
  const rootStat = lstatSync(rootAbs);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      `Refusing ${options.label}: root "${rootAbs}" is a symlink/junction or not a directory.`,
      {
        ...(options.slotId !== undefined ? { slotId: options.slotId } : {}),
        worktreePath: options.worktreePath
      }
    );
  }

  let cursor = rootAbs;
  let existingDepth = 0;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = resolve(cursor, segments[i]!);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      const code = (error as { readonly code?: unknown }).code;
      if (options.allowMissingTail && code === "ENOENT") {
        return { existingDepth };
      }
      throw new WorktreeError(
        "WT_ROLLBACK_INVENTORY_DRIFT",
        `Cannot lstat "${options.fullRelPath}" during ${options.label}: ${error instanceof Error ? error.message : String(error)}`,
        {
          ...(options.slotId !== undefined ? { slotId: options.slotId } : {}),
          worktreePath: options.worktreePath,
          blockedPaths: [options.fullRelPath]
        }
      );
    }

    if (stat.isSymbolicLink()) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Refusing ${options.label} on symlink/junction path "${options.fullRelPath}".`,
        {
          ...(options.slotId !== undefined ? { slotId: options.slotId } : {}),
          worktreePath: options.worktreePath,
          blockedPaths: [options.fullRelPath]
        }
      );
    }
    if (!stat.isDirectory()) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Intermediate component "${segments[i]}" of "${options.fullRelPath}" is not a directory.`,
        {
          ...(options.slotId !== undefined ? { slotId: options.slotId } : {}),
          worktreePath: options.worktreePath,
          blockedPaths: [options.fullRelPath]
        }
      );
    }
    if (!isWithinWorktreeCanonical(rootAbs, cursor)) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Intermediate directory of "${options.fullRelPath}" canonically escapes "${options.worktreePath}".`,
        {
          ...(options.slotId !== undefined ? { slotId: options.slotId } : {}),
          worktreePath: options.worktreePath,
          blockedPaths: [options.fullRelPath]
        }
      );
    }
    existingDepth = i + 1;
  }

  return { existingDepth };
}

/**
 * Verifies that NO path component between `worktreePath` and `repoRelPath` is a symlink/junction,
 * that the target is a regular file strictly contained inside `worktreePath`, and returns its
 * exact raw bytes, OS filesystem identity (`dev`, `ino`), and SHA-256 hash. Fails closed on
 * symlinks, junctions, special files, or escapes.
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
  readonly dev: number;
  readonly ino: number;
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
  const parentSegments = segments.slice(0, -1);
  assertNoSymlinkAncestors(rootAbs, parentSegments, {
    allowMissingTail: false,
    label: "rollback file inspection",
    ...(slotId !== undefined ? { slotId } : {}),
    worktreePath,
    fullRelPath: normalized
  });

  const absTarget = resolve(rootAbs, normalized);
  let stat;
  try {
    stat = lstatSync(absTarget);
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
  if (!stat.isFile()) {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      `Refusing automated rollback on non-regular file "${normalized}".`,
      { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
    );
  }
  if (!isWithinWorktreeCanonical(rootAbs, absTarget)) {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      `Refusing automated rollback: canonical path of "${normalized}" escapes isolated worktree "${worktreePath}".`,
      { ...(slotId !== undefined ? { slotId } : {}), worktreePath, blockedPaths: [normalized] }
    );
  }

  const bytes = readFileSync(absTarget);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    repoRelativePath: normalized,
    absolutePath: absTarget,
    bytes,
    byteLength: bytes.length,
    sha256,
    mode: stat.mode,
    mtimeMs: stat.mtimeMs,
    dev: stat.dev,
    ino: stat.ino
  };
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

function matchesExactFileScopeRuleOrUnityMeta(
  compiledRules: readonly CompiledScopeRule[],
  repoRelPath: string
): boolean {
  const exactRules = compiledRules.filter((r) => r.matchKind === "exact_file");
  if (exactRules.length === 0) {
    return false;
  }
  return matchesCompiledScopeOrUnityMeta(exactRules, repoRelPath);
}

export interface InspectedUntrackedRollbackTarget {
  readonly repoRelativePath: string;
  readonly absolutePath: string;
  readonly bytes: Buffer;
  readonly byteLength: number;
  readonly sha256: string;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly dev: number;
  readonly ino: number;
}

export interface ValidatedRollbackInventory {
  readonly trackedModifiedPaths: readonly string[];
  readonly untrackedTargets: readonly InspectedUntrackedRollbackTarget[];
  readonly headDiffersFromBeforeRef: boolean;
  readonly hasTrackedChanges: boolean;
}

export interface ControlPlaneRollbackBinding {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly leaseId?: string;
  readonly holderId?: string;
  readonly fencingToken?: number;
}

export interface ControlPlaneOwnershipMacContext {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly slotId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly beforeTaskRef: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fencingToken: number;
}

/**
 * REAUDIT4-F01-01: Computes an HMAC-SHA256 authentication tag over a Control-Plane-created
 * file ownership record bound to the exact project/feature/spec/slot/task/attempt/lease/fencing
 * generation and file `(repoRelativePath, sha256, byteLength, dev, ino, mtimeMs, receiptId, issuedBy)`.
 * Uses a private in-memory Control-Plane key never exposed to workers or persisted on disk.
 */
export function computeControlPlaneOwnershipMac(
  macKey: Buffer,
  ctx: ControlPlaneOwnershipMacContext,
  record: Omit<VerifiedTaskOwnedFileRecord, "ownershipMac">
): string {
  const payload = JSON.stringify([
    "gf-cp-file-ownership-v1",
    ctx.projectId,
    ctx.featureRecordId,
    ctx.specRevisionId,
    ctx.slotId,
    ctx.taskId,
    ctx.attemptId,
    ctx.beforeTaskRef.toLowerCase(),
    ctx.leaseId,
    ctx.holderId,
    ctx.fencingToken,
    record.repoRelativePath,
    record.sha256,
    record.byteLength,
    record.dev,
    record.ino,
    Math.trunc(record.mtimeMs),
    record.recordedAtMs,
    record.provenanceSource,
    record.receiptId,
    record.issuedBy
  ]);
  return createHmac("sha256", macKey).update(payload, "utf8").digest("hex");
}

export function verifyControlPlaneOwnershipMac(
  macKey: Buffer | undefined,
  ctx: ControlPlaneOwnershipMacContext,
  record: VerifiedTaskOwnedFileRecord
): boolean {
  if (
    macKey === undefined ||
    macKey.length < 32 ||
    record.provenanceSource !== "control_plane_exclusive_create" ||
    typeof record.ownershipMac !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.ownershipMac)
  ) {
    return false;
  }
  const expectedHex = computeControlPlaneOwnershipMac(macKey, ctx, {
    repoRelativePath: record.repoRelativePath,
    sha256: record.sha256,
    byteLength: record.byteLength,
    dev: record.dev,
    ino: record.ino,
    mtimeMs: record.mtimeMs,
    recordedAtMs: record.recordedAtMs,
    provenanceSource: record.provenanceSource,
    receiptId: record.receiptId,
    issuedBy: record.issuedBy
  });
  const actualBuf = Buffer.from(record.ownershipMac, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Verifies that `slotLockFile` is a genuine, strictly bound Control-Plane pre-task preparation
 * record matching slot, task, attempt, beforeTaskRef, project/feature/specRevision, and (in fenced
 * mode) active lease/holder/fencingToken, with affirmative `preTaskCleanVerified === true` and valid
 * finite `preparedAtMs`.
 */
function verifyControlPlaneSlotLockProvenance(params: {
  readonly slotLockFile: WorktreeSlotLockFile | null | undefined;
  readonly slotId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly beforeTaskRef: string;
  readonly binding?: ControlPlaneRollbackBinding;
}):
  | {
      readonly valid: true;
      readonly preparedAtMs: number;
      readonly preTaskUntrackedPaths: readonly string[];
      readonly recordedTaskOwnedFiles: readonly VerifiedTaskOwnedFileRecord[];
      readonly macContext: ControlPlaneOwnershipMacContext;
    }
  | { readonly valid: false; readonly reason: string } {
  const lock = params.slotLockFile;
  if (lock === undefined || lock === null) {
    return {
      valid: false,
      reason: "missing Control-Plane pre-task slot lockfile (worktree was not prepared through Control Plane)"
    };
  }
  if (lock.slotId !== params.slotId) {
    return {
      valid: false,
      reason: `slot lockfile slotId "${lock.slotId}" does not match "${params.slotId}"`
    };
  }
  if (lock.taskId !== params.taskId || lock.attemptId !== params.attemptId) {
    return {
      valid: false,
      reason: `slot lockfile binding (${lock.taskId}/${lock.attemptId}) does not match (${params.taskId}/${params.attemptId})`
    };
  }
  if (
    typeof lock.beforeTaskRef !== "string" ||
    lock.beforeTaskRef.trim().toLowerCase() !== params.beforeTaskRef.trim().toLowerCase()
  ) {
    return {
      valid: false,
      reason: `slot lockfile beforeTaskRef (${lock.beforeTaskRef ?? "missing"}) does not match "${params.beforeTaskRef}"`
    };
  }
  if (typeof lock.leaseId !== "string" || lock.leaseId.trim().length === 0) {
    return { valid: false, reason: "slot lockfile is missing required leaseId" };
  }
  if (typeof lock.holderId !== "string" || lock.holderId.trim().length === 0) {
    return { valid: false, reason: "slot lockfile is missing required holderId" };
  }
  if (
    typeof lock.fencingToken !== "number" ||
    !Number.isInteger(lock.fencingToken) ||
    lock.fencingToken <= 0
  ) {
    return { valid: false, reason: "slot lockfile is missing a valid positive fencingToken" };
  }
  if (params.binding === undefined) {
    return {
      valid: false,
      reason: "missing Control-Plane rollback binding (projectId/featureRecordId/specRevisionId required)"
    };
  }
  // REAUDIT3-F01-01: ALL identity fields are strictly mandatory — missing/undefined fields MUST fail closed!
  if (typeof lock.projectId !== "string" || lock.projectId !== params.binding.projectId) {
    return {
      valid: false,
      reason: `slot lockfile projectId (${lock.projectId ?? "missing"}) does not match "${params.binding.projectId}"`
    };
  }
  if (
    typeof lock.featureRecordId !== "string" ||
    lock.featureRecordId !== params.binding.featureRecordId
  ) {
    return {
      valid: false,
      reason: `slot lockfile featureRecordId (${lock.featureRecordId ?? "missing"}) does not match "${params.binding.featureRecordId}"`
    };
  }
  if (
    typeof lock.specRevisionId !== "string" ||
    lock.specRevisionId !== params.binding.specRevisionId
  ) {
    return {
      valid: false,
      reason: `slot lockfile specRevisionId (${lock.specRevisionId ?? "missing"}) does not match "${params.binding.specRevisionId}"`
    };
  }
  if (params.binding.leaseId !== undefined && lock.leaseId !== params.binding.leaseId) {
    return {
      valid: false,
      reason: `slot lockfile leaseId "${lock.leaseId}" does not match active lease "${params.binding.leaseId}"`
    };
  }
  if (params.binding.holderId !== undefined && lock.holderId !== params.binding.holderId) {
    return {
      valid: false,
      reason: `slot lockfile holderId "${lock.holderId}" does not match active holder "${params.binding.holderId}"`
    };
  }
  if (
    params.binding.fencingToken !== undefined &&
    lock.fencingToken !== params.binding.fencingToken
  ) {
    return {
      valid: false,
      reason: `slot lockfile fencingToken (${lock.fencingToken}) does not match active fencingToken (${params.binding.fencingToken})`
    };
  }
  if (lock.preTaskCleanVerified !== true) {
    return {
      valid: false,
      reason: "slot lockfile does not confirm preTaskCleanVerified=true"
    };
  }
  if (
    typeof lock.preparedAtMs !== "number" ||
    !Number.isFinite(lock.preparedAtMs) ||
    lock.preparedAtMs <= 0
  ) {
    return {
      valid: false,
      reason: "slot lockfile is missing a valid positive preparedAtMs timestamp"
    };
  }

  return {
    valid: true,
    preparedAtMs: lock.preparedAtMs,
    preTaskUntrackedPaths: lock.preTaskUntrackedPaths ?? [],
    recordedTaskOwnedFiles: lock.recordedTaskOwnedFiles ?? [],
    macContext: {
      projectId: lock.projectId,
      featureRecordId: lock.featureRecordId,
      specRevisionId: lock.specRevisionId,
      slotId: lock.slotId,
      taskId: lock.taskId,
      attemptId: lock.attemptId,
      beforeTaskRef: lock.beforeTaskRef,
      leaseId: lock.leaseId,
      holderId: lock.holderId,
      fencingToken: lock.fencingToken
    }
  };
}

/**
 * Enforces F01 + REAUDIT-F01-01 Scope & Provenance invariants before ANY destructive Git reset
 * or untracked deletion:
 * - Persisted `taskRecord.scope` (`params.taskScope`) is ALWAYS the authoritative maximum ceiling.
 *   Caller-supplied `taskProvenance.authorizedScope` can ONLY narrow it, NEVER widen or replace it!
 * - NEVER trusts bare caller-supplied `confirmNoUserChanges`, `cleanBeforeTaskStart`, `knownTaskOwnedPaths`,
 *   or `taskStartedAtMs` without verified Control-Plane lockfile provenance!
 * - Even with a clean-start Control-Plane lockfile, an untracked file inside a wildcard/directory
 *   scope is NOT blindly assumed task-owned: it requires either exact-file scope authorization OR
 *   explicit Control-Plane `recordedTaskOwnedPaths` attribution on the verified lockfile, preserving
 *   any concurrent operator-created file inside an allowed directory!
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
  readonly controlPlaneBinding?: ControlPlaneRollbackBinding;
  /** REAUDIT4-F01-01: Control-Plane-private HMAC key required to authenticate wildcard ownership records. */
  readonly controlPlaneProvenanceMacKey?: Buffer;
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

  // REAUDIT-F01-01: Persisted `params.taskScope` is ALWAYS the authoritative scope ceiling!
  // NEVER fall back to caller-supplied `taskProvenance.authorizedScope` to bypass missing/narrow task.scope!
  if (params.taskScope === undefined || params.taskScope.length === 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Refusing destructive rollback: no persisted authoritative task scope is available for task "${params.taskId}".`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: [...trackedModifiedPaths, ...untrackedCandidates]
      }
    );
  }

  const projectedAuthoritativeScope = resolveScopedAllowlistForUnityProject(
    params.taskScope,
    params.unityProjectRelativePath
  );
  let authoritativeRules: readonly CompiledScopeRule[];
  try {
    authoritativeRules = compileScopeAllowlist(projectedAuthoritativeScope, {
      label: "authoritative_task_scope"
    });
  } catch (error) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Invalid persisted task scope for rollback: ${error instanceof Error ? error.message : String(error)}`,
      { slotId: params.slotId, worktreePath: params.worktreePath, taskId: params.taskId }
    );
  }

  // Optional caller narrowing scope: MUST only narrow (intersect with) authoritativeRules, NEVER widen!
  let narrowedRules: readonly CompiledScopeRule[] | null = null;
  if (params.taskProvenance?.authorizedScope !== undefined) {
    if (params.taskProvenance.authorizedScope.length === 0) {
      throw new WorktreeError(
        "WT_ROLLBACK_SCOPE_VIOLATION",
        `Caller supplied an empty narrowing authorizedScope for task "${params.taskId}"; refusing rollback.`,
        { slotId: params.slotId, worktreePath: params.worktreePath, taskId: params.taskId }
      );
    }
    const projectedNarrow = resolveScopedAllowlistForUnityProject(
      params.taskProvenance.authorizedScope,
      params.unityProjectRelativePath
    );
    try {
      narrowedRules = compileScopeAllowlist(projectedNarrow, { label: "narrowed_rollback_scope" });
    } catch (error) {
      throw new WorktreeError(
        "WT_ROLLBACK_SCOPE_VIOLATION",
        `Invalid narrowing authorizedScope for rollback: ${error instanceof Error ? error.message : String(error)}`,
        { slotId: params.slotId, worktreePath: params.worktreePath, taskId: params.taskId }
      );
    }
  }

  const isAuthorizedByEffectiveScope = (repoRelPath: string): { readonly ok: boolean; readonly reason?: string } => {
    const inAuthoritative = matchesCompiledScopeOrUnityMeta(authoritativeRules, repoRelPath);
    if (!inAuthoritative) {
      return { ok: false, reason: "outside persisted authoritative task.scope" };
    }
    if (narrowedRules !== null && !matchesCompiledScopeOrUnityMeta(narrowedRules, repoRelPath)) {
      return { ok: false, reason: "outside caller-narrowed authorizedScope" };
    }
    return { ok: true };
  };

  // 1. Validate EVERY tracked modification affected by `git reset --hard` is within authoritative (& narrowed) scope.
  const outOfScopeTracked: string[] = [];
  for (const p of trackedModifiedPaths) {
    const check = isAuthorizedByEffectiveScope(p);
    if (!check.ok) {
      outOfScopeTracked.push(`${p} (${check.reason})`);
    }
  }
  if (outOfScopeTracked.length > 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Refusing destructive git reset --hard: tracked modification(s) violate authorized rollback scope: ${outOfScopeTracked.join(", ")}.`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: trackedModifiedPaths
      }
    );
  }

  // 2. Validate EVERY non-ignored untracked file for scope, regular-file safety, and Control-Plane ownership provenance.
  if (untrackedCandidates.length === 0) {
    return {
      trackedModifiedPaths,
      untrackedTargets: [],
      headDiffersFromBeforeRef,
      hasTrackedChanges
    };
  }

  const outOfScopeUntracked: string[] = [];
  for (const p of untrackedCandidates) {
    const check = isAuthorizedByEffectiveScope(p);
    if (!check.ok) {
      outOfScopeUntracked.push(`${p} (${check.reason})`);
    }
  }
  if (outOfScopeUntracked.length > 0) {
    throw new WorktreeError(
      "WT_ROLLBACK_SCOPE_VIOLATION",
      `Refusing automated cleanup: untracked file(s) violate authorized rollback scope (preserving potentially unrelated operator files): ${outOfScopeUntracked.join(", ")}.`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: untrackedCandidates
      }
    );
  }

  // REAUDIT-F01-01: Require genuine Control-Plane pre-task provenance (slot lockfile bound to exact
  // slot/task/attempt/beforeTaskRef/lease). Bare caller booleans or unverified caller lists are NEVER trusted!
  const cpProvenance = verifyControlPlaneSlotLockProvenance({
    slotLockFile: params.slotLockFile,
    slotId: params.slotId,
    taskId: params.taskId,
    attemptId: params.attemptId,
    beforeTaskRef: params.beforeTaskRef,
    ...(params.controlPlaneBinding !== undefined ? { binding: params.controlPlaneBinding } : {})
  });
  if (!cpProvenance.valid) {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      `Refusing automated deletion of untracked file(s): Control-Plane provenance check failed (${cpProvenance.reason}).`,
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: untrackedCandidates
      }
    );
  }

  if (params.taskProvenance?.cleanBeforeTaskStart === false) {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      "Refusing automated deletion of untracked file(s): caller explicitly reported cleanBeforeTaskStart=false.",
      {
        slotId: params.slotId,
        worktreePath: params.worktreePath,
        taskId: params.taskId,
        attemptId: params.attemptId,
        blockedPaths: untrackedCandidates
      }
    );
  }

  const preExistingSet = new Set(
    [
      ...cpProvenance.preTaskUntrackedPaths,
      ...(params.taskProvenance?.preExistingUntrackedPaths ?? [])
    ].map((p) => pathKey(p))
  );

  // Control-Plane cryptographically authenticated per-file ownership records ONLY (REAUDIT4-F01-01):
  // NEVER trust bare caller knownTaskOwnedPaths, unauthenticated caller receipts, or tampered lockfile entries!
  const cpOwnedByKey = new Map<string, VerifiedTaskOwnedFileRecord>();
  for (const rec of cpProvenance.recordedTaskOwnedFiles) {
    if (
      rec !== null &&
      typeof rec === "object" &&
      typeof rec.repoRelativePath === "string" &&
      typeof rec.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(rec.sha256) &&
      typeof rec.receiptId === "string" &&
      rec.receiptId.trim().length > 0 &&
      typeof rec.issuedBy === "string" &&
      rec.issuedBy.trim().length > 0 &&
      typeof rec.byteLength === "number" &&
      Number.isInteger(rec.byteLength) &&
      rec.byteLength >= 0 &&
      verifyControlPlaneOwnershipMac(
        params.controlPlaneProvenanceMacKey,
        cpProvenance.macContext,
        rec
      )
    ) {
      cpOwnedByKey.set(pathKey(rec.repoRelativePath), rec);
    }
  }

  // Effective start-time lower bound: max of Control-Plane preparedAtMs and any stricter caller taskStartedAtMs.
  const effectiveStartFloorMs =
    params.taskProvenance?.taskStartedAtMs !== undefined &&
    Number.isFinite(params.taskProvenance.taskStartedAtMs)
      ? Math.max(cpProvenance.preparedAtMs, params.taskProvenance.taskStartedAtMs)
      : cpProvenance.preparedAtMs;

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

    if (inspected.mtimeMs < effectiveStartFloorMs - MTIME_CLOCK_SKEW_TOLERANCE_MS) {
      unverifiedPaths.push(
        `${inspected.repoRelativePath} (file mtime ${new Date(inspected.mtimeMs).toISOString()} predates Control-Plane preparation ${new Date(effectiveStartFloorMs).toISOString()})`
      );
      continue;
    }

    // Exact per-file ownership check (REAUDIT3-F01-01):
    // Require EITHER:
    //  (1) exact-file rule in persisted authoritative task.scope, OR
    //  (2) verified Control-Plane ownership record on the lockfile whose exact (sha256, byteLength, dev, ino)
    //      still matches the live file on disk (so an operator file or operator-overwritten file is NEVER deleted!).
    const exactFileAuthorized = matchesExactFileScopeRuleOrUnityMeta(
      authoritativeRules,
      inspected.repoRelativePath
    );
    const cpRecord = cpOwnedByKey.get(key);
    const cpReceiptMatchesLiveFile =
      cpRecord !== undefined &&
      cpRecord.sha256 === inspected.sha256 &&
      cpRecord.byteLength === inspected.byteLength &&
      (cpRecord.ino <= 0 || cpRecord.ino === inspected.ino) &&
      (cpRecord.dev <= 0 || cpRecord.dev === inspected.dev);

    if (!exactFileAuthorized && !cpReceiptMatchesLiveFile) {
      unverifiedPaths.push(
        cpRecord !== undefined
          ? `${inspected.repoRelativePath} (live file digest/identity diverged from Control-Plane ownership receipt "${cpRecord.receiptId}"; preserving file)`
          : `${inspected.repoRelativePath} (matched only wildcard/directory scope without verified Control-Plane ownership receipt; preserving potential operator file)`
      );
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
  canRetryBeforeAttempt?: () => Promise<{ readonly allowed: boolean; readonly reason?: string }>,
  options?: { readonly exclusiveCreate?: boolean }
): Promise<{ readonly sha256: string; readonly byteLength: number }> {
  const expectedSha256 = createHash("sha256").update(buffer).digest("hex");
  const openFlags =
    options?.exclusiveCreate === true
      ? fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
      : "w";

  try {
    await executeWithP3I003WindowsRetry(
      () => {
        const fd = openSync(filePath, openFlags, 0o600);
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
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    if (options?.exclusiveCreate === true && code === "EEXIST") {
      throw new WorktreeError(
        "WT_RESTORE_CONFLICT",
        `Refusing to overwrite existing file "${filePath}" during exclusive creation (OS error: ${error instanceof Error ? error.message : String(error)}).`,
        { blockedPaths: [filePath] }
      );
    }
    throw error;
  }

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
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`target is a symlink or non-regular file`);
    }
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
 * - Complete restoration manifest (`<baseName>.json`) with per-file SHA-256 + `(dev, ino)` identity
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
        mtimeMs: target.mtimeMs,
        dev: target.dev,
        ino: target.ino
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
 * 2. Every live file on disk is still a non-symlink regular file matching `(dev, ino, byteLength, sha256)`.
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

    // Re-inspect live worktree file and verify identity + byte-for-byte SHA-256 match!
    const liveFile = inspectRegularWorktreeFile(
      params.worktreePath,
      entry.repoRelativePath,
      params.slotId
    );
    if (
      liveFile.sha256 !== entry.sha256 ||
      liveFile.byteLength !== entry.byteLength ||
      (entry.ino !== undefined && entry.ino > 0 && liveFile.ino !== entry.ino) ||
      (entry.dev !== undefined && entry.dev > 0 && liveFile.dev !== entry.dev)
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_INVENTORY_DRIFT",
        `Refusing untracked cleanup: "${entry.repoRelativePath}" changed identity or contents between archive capture and deletion (archived ${entry.sha256}, live ${liveFile.sha256}).`,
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
 * Safely deletes ONLY the exact verified archived untracked files (REAUDIT-F01-03 TOCTOU hardened):
 * - Immediately before EVERY `unlinkSync` attempt, re-verifies exclusive ownership/fencing gate
 *   (`canRetryFs`), re-walks every intermediate parent directory via `lstatSync` rejecting symlinks
 *   and canonical escapes, verifies regular file + `(dev, ino, size, mtimeMs)` + live SHA-256 match
 *   against the archived bundle, and performs single-target `unlinkSync`.
 * - Note: Pathname-based `unlinkSync` after `lstatSync`+SHA-256 minimizes the race window under
 *   exclusive lease + Unity/Git liveness guards; it is not claimed to be kernel-atomic against an
 *   out-of-band malicious local filesystem actor.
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

    // Re-check exclusive fencing/liveness right before deleting this file!
    if (params.canRetryFs !== undefined) {
      const gate = await params.canRetryFs();
      if (!gate.allowed) {
        throw new WorktreeError(
          "WT_STALE_LEASE_FENCING",
          `Refusing to unlink "${normalized}": pre-delete safety/fencing gate failed (${gate.reason ?? "unsafe"}).`,
          { slotId: params.slotId, worktreePath: params.worktreePath, blockedPaths: [normalized] }
        );
      }
    }

    // Full pre-unlink validation (parent symlink walk + canonical containment + dev/ino/size/sha256).
    const revalidateBeforeUnlink = (): string => {
      const live = inspectRegularWorktreeFile(rootAbs, normalized, params.slotId);
      if (
        live.sha256 !== entry.sha256 ||
        live.byteLength !== entry.byteLength ||
        Math.abs(live.mtimeMs - entry.mtimeMs) > MTIME_CLOCK_SKEW_TOLERANCE_MS ||
        (entry.ino !== undefined && entry.ino > 0 && live.ino !== entry.ino) ||
        (entry.dev !== undefined && entry.dev > 0 && live.dev !== entry.dev)
      ) {
        throw new WorktreeError(
          "WT_ROLLBACK_INVENTORY_DRIFT",
          `Refusing to unlink "${normalized}": file identity/metadata/hash changed right before deletion.`,
          { slotId: params.slotId, worktreePath: params.worktreePath, blockedPaths: [normalized] }
        );
      }
      return live.absolutePath;
    };

    const absTarget = revalidateBeforeUnlink();
    // Single-shot unlink (no unsafe blind retry loop on destructive delete).
    unlinkSync(absTarget);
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

  // Prune strictly empty parent directories deepest-first (rmdirSync refuses non-empty dirs safely).
  const sortedDirs = [...candidateParentDirs].sort((a, b) => b.length - a.length);
  for (const dir of sortedDirs) {
    if (!existsSync(dir)) {
      continue;
    }
    try {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory() || !isWithinWorktreeCanonical(rootAbs, dir)) {
        continue;
      }
      if (readdirSync(dir).length === 0) {
        rmdirSync(dir);
      }
    } catch {
      // Non-empty or concurrently populated directory -> preserve safely.
    }
  }

  return deletedPaths;
}

/**
 * Deterministic, lossless restoration of archived untracked files (and optionally tracked diff patch)
 * from a verified external recovery bundle manifest into a target isolated worktree (REAUDIT-F01-02).
 *
 * Safety invariants:
 * - Reconstructs archive paths STRICTLY from `dirname(manifestPath)` + expected bundle directory +
 *   validated single filename (`archiveFileName`). Rejects any manifest trying to redirect outside
 *   the recovery bundle directory (zero arbitrary host file reads).
 * - Uses `lstatSync` (NEVER `existsSync` alone) across EVERY existing intermediate segment and leaf
 *   BEFORE any `mkdirSync` or write — blocking broken symlinks, file symlinks, directory symlinks,
 *   and Windows junctions with zero out-of-root filesystem side effects!
 * - Rejects duplicate/case-equivalent target paths in manifest.
 * - Uses OS exclusive file creation (`O_CREAT | O_EXCL`) when `overwriteExisting !== true` so
 *   existing operator files are NEVER overwritten.
 */
export async function restoreRecoveryEvidenceBundle(
  input: RestoreRecoveryBundleInput,
  deps: { readonly git?: GitCommandRunner } = {}
): Promise<RestoreRecoveryBundleResult> {
  const manifestAbs = resolve(input.manifestPath);
  const targetRootAbs = resolve(input.targetWorktreePath);

  let manifestStat;
  try {
    manifestStat = lstatSync(manifestAbs);
  } catch {
    throw new WorktreeError(
      "WT_RECOVERY_EVIDENCE_FAILED",
      `Recovery manifest "${manifestAbs}" does not exist.`
    );
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new WorktreeError(
      "WT_RECOVERY_EVIDENCE_FAILED",
      `Recovery manifest "${manifestAbs}" must be a regular non-symlink file.`
    );
  }

  let targetRootStat;
  try {
    targetRootStat = lstatSync(targetRootAbs);
  } catch {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `Target restoration worktree "${targetRootAbs}" does not exist.`
    );
  }
  if (targetRootStat.isSymbolicLink() || !targetRootStat.isDirectory()) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `Target restoration worktree "${targetRootAbs}" must be a non-symlink directory.`
    );
  }

  const manifestDirCanonical = realpathSync.native(dirname(manifestAbs));
  const manifestFileName = basename(manifestAbs);
  const manifestStem = manifestFileName.endsWith(".json")
    ? manifestFileName.slice(0, -5)
    : manifestFileName;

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

  // Confine trusted untracked bundle directory strictly to `<manifestDir>/<manifestStem>-untracked`!
  let trustedBundleDir: string | null = null;
  if (manifest.archivedUntrackedFiles.length > 0) {
    const expectedBundleDirName = `${manifestStem}-untracked`;
    const candidateBundleDir = resolve(manifestDirCanonical, expectedBundleDirName);

    // If manifest specifies untrackedBundleDir, verify it matches the expected confined bundle directory!
    if (manifest.untrackedBundleDir !== null && manifest.untrackedBundleDir !== undefined) {
      const declaredAbs = resolve(manifest.untrackedBundleDir);
      let declaredStat;
      try {
        declaredStat = lstatSync(declaredAbs);
      } catch {
        throw new WorktreeError(
          "WT_RECOVERY_EVIDENCE_FAILED",
          `Declared untrackedBundleDir "${manifest.untrackedBundleDir}" does not exist.`
        );
      }
      if (
        declaredStat.isSymbolicLink() ||
        !declaredStat.isDirectory() ||
        !isWithinWorktreeCanonical(manifestDirCanonical, declaredAbs) ||
        !canonicalPathsEqual(declaredAbs, candidateBundleDir)
      ) {
        throw new WorktreeError(
          "WT_RECOVERY_EVIDENCE_FAILED",
          `Declared untrackedBundleDir "${manifest.untrackedBundleDir}" escapes or does not match confined bundle "${candidateBundleDir}".`
        );
      }
    }

    let bundleStat;
    try {
      bundleStat = lstatSync(candidateBundleDir);
    } catch {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Confined untracked recovery bundle directory "${candidateBundleDir}" does not exist.`
      );
    }
    if (
      bundleStat.isSymbolicLink() ||
      !bundleStat.isDirectory() ||
      !isWithinWorktreeCanonical(manifestDirCanonical, candidateBundleDir)
    ) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Untracked recovery bundle directory "${candidateBundleDir}" is a symlink or escapes "${manifestDirCanonical}".`
      );
    }
    trustedBundleDir = realpathSync.native(candidateBundleDir);
  }

  // 1. Pre-verify ALL archived untracked files, archive confinement, and destination symlink/conflict rules
  //    BEFORE creating a single directory or writing a single byte!
  const verifiedPayloads: Array<{
    readonly entry: ArchivedUntrackedFileEntry;
    readonly normalizedRelPath: string;
    readonly destinationPath: string;
    readonly bytes: Buffer;
  }> = [];
  const conflictingPaths: string[] = [];
  const seenDestinationKeys = new Set<string>();

  for (const entry of manifest.archivedUntrackedFiles) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.repoRelativePath !== "string" ||
      typeof entry.archiveFileName !== "string" ||
      typeof entry.sha256 !== "string" ||
      typeof entry.byteLength !== "number"
    ) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Recovery manifest "${manifestAbs}" contains a malformed archivedUntrackedFiles entry.`
      );
    }

    const normalizedRelPath = assertSafeRepoRelativePath(entry.repoRelativePath, "restore_target");
    if (isProtectedRollbackPath(normalizedRelPath)) {
      throw new WorktreeError(
        "WT_EXCLUDED_CACHE_PATH",
        `Refusing to restore protected path "${normalizedRelPath}".`,
        { worktreePath: targetRootAbs, blockedPaths: [normalizedRelPath] }
      );
    }

    // Reject duplicate or case-equivalent destination paths (Windows collision safety).
    const destKey = normalizedRelPath.toLowerCase();
    if (seenDestinationKeys.has(destKey)) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Recovery manifest contains duplicate or case-equivalent destination path "${normalizedRelPath}".`,
        { worktreePath: targetRootAbs, blockedPaths: [normalizedRelPath] }
      );
    }
    seenDestinationKeys.add(destKey);

    // Reconstruct archive path strictly from validated bundle-relative filename!
    if (
      !SAFE_ARCHIVE_FILENAME_PATTERN.test(entry.archiveFileName) ||
      entry.archiveFileName === "." ||
      entry.archiveFileName === ".." ||
      entry.archiveFileName.includes("..")
    ) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Invalid archiveFileName "${entry.archiveFileName}" in recovery manifest.`,
        { worktreePath: targetRootAbs }
      );
    }

    const trustedArchivePath = resolve(trustedBundleDir!, entry.archiveFileName);
    let archiveStat;
    try {
      archiveStat = lstatSync(trustedArchivePath);
    } catch (error) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Archived restore file "${entry.archiveFileName}" is missing or unreadable in "${trustedBundleDir!}" (${error instanceof Error ? error.message : String(error)}).`,
        { worktreePath: targetRootAbs }
      );
    }
    if (archiveStat.isSymbolicLink() || !archiveStat.isFile()) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Archived restore file "${entry.archiveFileName}" must be a regular non-symlink file.`,
        { worktreePath: targetRootAbs }
      );
    }
    if (!isWithinWorktreeCanonical(trustedBundleDir!, trustedArchivePath)) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Archive file "${entry.archiveFileName}" escapes confined recovery bundle "${trustedBundleDir!}".`,
        { worktreePath: targetRootAbs }
      );
    }

    // Reject tampered manifest entries whose declared archiveFilePath points anywhere else!
    if (typeof entry.archiveFilePath === "string" && entry.archiveFilePath.trim().length > 0) {
      const declaredArchiveAbs = resolve(entry.archiveFilePath);
      if (
        !existsSync(declaredArchiveAbs) ||
        lstatSync(declaredArchiveAbs).isSymbolicLink() ||
        !canonicalPathsEqual(declaredArchiveAbs, trustedArchivePath)
      ) {
        throw new WorktreeError(
          "WT_RECOVERY_EVIDENCE_FAILED",
          `Manifest archiveFilePath "${entry.archiveFilePath}" does not match confined bundle file "${trustedArchivePath}"; refusing arbitrary host file read.`,
          { worktreePath: targetRootAbs }
        );
      }
    }

    verifyPersistedFileSha256Strict(
      trustedArchivePath,
      entry.sha256,
      `archived restore source "${normalizedRelPath}"`,
      { worktreePath: targetRootAbs }
    );
    const bytes = readFileSync(trustedArchivePath);
    if (bytes.length !== entry.byteLength) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Archived restore source "${normalizedRelPath}" byte length mismatch (expected ${entry.byteLength}, actual ${bytes.length}).`,
        { worktreePath: targetRootAbs }
      );
    }

    // Inspect EVERY existing intermediate directory segment using lstatSync BEFORE any mkdirSync!
    const segments = normalizedRelPath.split("/");
    const parentSegments = segments.slice(0, -1);
    const { existingDepth } = assertNoSymlinkAncestors(targetRootAbs, parentSegments, {
      allowMissingTail: true,
      label: "recovery restoration",
      worktreePath: targetRootAbs,
      fullRelPath: normalizedRelPath
    });

    const destinationPath = resolve(targetRootAbs, normalizedRelPath);
    const relFromRoot = relative(targetRootAbs, destinationPath);
    if (relFromRoot.length === 0 || relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Restore destination "${normalizedRelPath}" escapes target worktree "${targetRootAbs}".`,
        { worktreePath: targetRootAbs, blockedPaths: [normalizedRelPath] }
      );
    }

    // Use lstatSync (NOT existsSync!) so broken symlinks at the destination are caught and REJECTED!
    if (existingDepth === parentSegments.length) {
      let leafStat = null;
      try {
        leafStat = lstatSync(destinationPath);
      } catch (error) {
        const code = (error as { readonly code?: unknown }).code;
        if (code !== "ENOENT") {
          throw new WorktreeError(
            "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
            `Cannot inspect restore destination "${normalizedRelPath}": ${error instanceof Error ? error.message : String(error)}`,
            { worktreePath: targetRootAbs, blockedPaths: [normalizedRelPath] }
          );
        }
      }

      if (leafStat !== null) {
        if (leafStat.isSymbolicLink()) {
          throw new WorktreeError(
            "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
            `Refusing restoration onto symlink/broken-symlink destination "${normalizedRelPath}".`,
            { worktreePath: targetRootAbs, blockedPaths: [normalizedRelPath] }
          );
        }
        if (!leafStat.isFile() || input.overwriteExisting !== true) {
          conflictingPaths.push(normalizedRelPath);
          continue;
        }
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

  let confinedPatchPath: string | null = null;
  if (input.applyTrackedPatch === true && manifest.diffByteLength > 0) {
    const expectedPatchPath = resolve(manifestDirCanonical, `${manifestStem}.patch`);
    if (
      typeof manifest.diffPath === "string" &&
      (!existsSync(resolve(manifest.diffPath)) ||
        lstatSync(resolve(manifest.diffPath)).isSymbolicLink() ||
        !canonicalPathsEqual(resolve(manifest.diffPath), expectedPatchPath))
    ) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Manifest diffPath "${manifest.diffPath}" escapes or does not match confined patch "${expectedPatchPath}".`,
        { worktreePath: targetRootAbs }
      );
    }
    verifyPersistedFileSha256Strict(
      expectedPatchPath,
      manifest.diffSha256,
      "recovery tracked diff patch",
      { worktreePath: targetRootAbs }
    );
    confinedPatchPath = expectedPatchPath;
  }

  // 2. Restore every archived untracked file byte-for-byte with segment-by-segment safe mkdir,
  //    exclusive OS file creation (`O_CREAT | O_EXCL` when overwriteExisting !== true), fsync,
  //    and readback SHA-256 verification!
  const restoredUntrackedFiles: Array<{
    readonly repoRelativePath: string;
    readonly restoredPath: string;
    readonly byteLength: number;
    readonly sha256: string;
  }> = [];

  for (const item of verifiedPayloads) {
    const segments = item.normalizedRelPath.split("/");
    const parentSegments = segments.slice(0, -1);

    // Create missing directories one segment at a time, validating non-symlink containment at every step!
    let cursor = targetRootAbs;
    for (const seg of parentSegments) {
      cursor = resolve(cursor, seg);
      let segStat = null;
      try {
        segStat = lstatSync(cursor);
      } catch (error) {
        const code = (error as { readonly code?: unknown }).code;
        if (code !== "ENOENT") {
          throw error;
        }
      }
      if (segStat === null) {
        mkdirSync(cursor);
        segStat = lstatSync(cursor);
      }
      if (
        segStat.isSymbolicLink() ||
        !segStat.isDirectory() ||
        !isWithinWorktreeCanonical(targetRootAbs, cursor)
      ) {
        throw new WorktreeError(
          "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
          `Restore parent directory "${seg}" for "${item.normalizedRelPath}" is a symlink or escapes target worktree.`,
          { worktreePath: targetRootAbs, blockedPaths: [item.normalizedRelPath] }
        );
      }
    }

    await writeDurableBufferWithP3I003Retry(
      item.destinationPath,
      item.bytes,
      `restore_untracked_${item.normalizedRelPath}`,
      undefined,
      { exclusiveCreate: input.overwriteExisting !== true }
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
  if (input.applyTrackedPatch === true && confinedPatchPath !== null) {
    const git = deps.git ?? new ChildProcessGitRunner();
    const applyRes = await git.exec(["apply", "--whitespace=nowarn", confinedPatchPath], targetRootAbs);
    if (applyRes.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `Failed to apply preserved recovery diff patch "${confinedPatchPath}": ${applyRes.stderr.trim() || applyRes.stdout.trim()}`,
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
