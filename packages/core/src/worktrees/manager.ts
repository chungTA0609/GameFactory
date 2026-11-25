import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  lockFeatureGovernanceRowsForShare,
  runPureDbTransaction,
  type AppendAuditEventInput,
  type FactoryRepositories,
  type SqlExecutor,
  type TaskState,
  type TransactionalDatabase
} from "../repositories/index.js";
import {
  DEFAULT_SLOT_RESOURCE_TYPE,
  formatFeatureBranchLeaseKey,
  MVP_DEFAULT_SLOT_ID,
  ResourceLeaseManager,
  SchedulerError,
  toResourceLeaseToken,
  type LeaseFencingGuard,
  type ResourceLeaseToken
} from "../scheduler/index.js";
import { WorkflowEngine } from "../workflow/engine.js";
import {
  WindowsGitProcessDetector,
  WorktreeCheckoutInspector
} from "./checkout-inspector.js";
import { WorktreeError } from "./errors.js";
import {
  assertValidCommitSha,
  ChildProcessGitRunner,
  isExcludedCacheOrSecretPath,
  normalizeRepoRelativePath,
  parseGitNullPaths,
  parseGitStatusPorcelainZ,
  parseWorktreeListPorcelain,
  resolveFeatureBranchName
} from "./git-runner.js";
import { WindowsUnityProcessDetector } from "./process-guard.js";
import {
  compileScopeAllowlist,
  matchScopeRule,
  resolveScopedAllowlistForUnityProject
} from "../guardrails/index.js";
import {
  captureAndVerifyLosslessRecoveryBundle,
  computeControlPlaneOwnershipMac,
  deleteVerifiedUntrackedFilesSafely,
  isProtectedRollbackPath,
  validateRollbackInventoryScopeAndProvenance,
  verifyPersistedFileSha256Strict,
  verifyUntrackedInventoryUnchangedBeforeDelete
} from "./recovery-bundle.js";
import { SupervisedGitProcessRunner } from "./supervised-git-runner.js";
import { executeWithP3I003WindowsRetry } from "./windows-retry.js";
import type {
  BootstrapFeatureBranchInput,
  BootstrapFeatureBranchResult,
  CommitTaskChangesInput,
  CommitTaskChangesResult,
  ControlPlaneFileOwnershipReceipt,
  CreateControlPlaneTaskOwnedFileInput,
  EnsureSlotInitializedInput,
  FixedWorktreeManagerConfig,
  GitCommandRunner,
  GitExecResult,
  GitProcessDetector,
  GitWorktreeListEntry,
  LeaseDispositionStatus,
  MergeFeatureBranchInput,
  MergeFeatureBranchResult,
  PersistedRecoveryEvidence,
  PrepareTaskWorktreeInput,
  PrepareTaskWorktreeResult,
  ProtectedLeaseDispositionEvidence,
  ReconcileCommittedTaskShaInput,
  RemoveSlotWorktreeInput,
  RollbackFailedTaskInput,
  RollbackFailedTaskResult,
  RollbackFailedTaskUnderFencedLeaseInput,
  RollbackFailedTaskUnderFencedLeaseResult,
  SupervisedGitExecResult,
  UnityProcessDetector,
  UnityProcessProbeResult,
  VerifiedTaskOwnedFileRecord,
  WorktreeSlotInspection,
  WorktreeSlotLockFile
} from "./types.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const AUTHORIZED_WORKTREE_SLOT_IDS: ReadonlySet<string> = new Set(["slot-1", "slot-2"]);

function slotInitAdvisoryLockKey(projectId: string, slotId: string): string {
  const digest = createHash("sha256")
    .update(`factory:worktree_slot_init:${projectId}:${slotId}`, "utf8")
    .digest();
  return digest.readBigInt64BE(0).toString();
}

function pathsEqual(a: string, b: string): boolean {
  const normA = resolve(a).replaceAll("/", "\\").replace(/\\+$/, "");
  const normB = resolve(b).replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function isSubpath(parent: string, child: string): boolean {
  const normParent =
    process.platform === "win32" ? resolve(parent).toLowerCase() : resolve(parent);
  const normChild =
    process.platform === "win32" ? resolve(child).toLowerCase() : resolve(child);
  const rel = relative(normParent, normChild);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function canonicalizeExistingAncestorPath(targetPath: string): string {
  const resolvedTarget = resolve(targetPath);
  const suffixSegments: string[] = [];
  let cursor = resolvedTarget;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolvedTarget;
    }
    const seg = relative(parent, cursor);
    suffixSegments.unshift(seg);
    cursor = parent;
  }
  try {
    const realBase = realpathSync.native(cursor);
    return suffixSegments.length > 0 ? resolve(realBase, ...suffixSegments) : realBase;
  } catch {
    return resolvedTarget;
  }
}

function normalizeUnityProjectRelativePathInput(rawRel: string): string {
  const trimmed = rawRel.trim();
  if (trimmed.length === 0 || trimmed === ".") {
    return "";
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      "unityProjectRelativePath contains forbidden control characters."
    );
  }
  if (
    WINDOWS_DRIVE_PATTERN.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `unityProjectRelativePath must be repository-relative, not absolute ("${rawRel}").`
    );
  }
  const slashNormalized = trimmed.replaceAll("\\", "/").replace(/\/+$/, "");
  if (slashNormalized.length === 0 || slashNormalized === ".") {
    return "";
  }
  if (slashNormalized.includes("//")) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `unityProjectRelativePath "${rawRel}" contains empty path segments.`
    );
  }
  const segments = slashNormalized.split("/");
  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.includes(":")) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `unityProjectRelativePath "${rawRel}" contains forbidden traversal or colon segment "${segment}".`
      );
    }
  }
  return slashNormalized;
}

/**
 * Derives the validated repository-relative Unity project directory from `repoRoot`
 * and a configured `unityProjectPath` (either absolute inside `repoRoot` or relative
 * to `repoRoot`). Supports both root-level (`""`) and subdirectory (e.g. `"unity"`)
 * Unity projects and rejects paths escaping `repoRoot`.
 */
export function resolveUnityProjectRelativePath(
  repoRoot: string,
  configuredUnityProjectPath: string
): string {
  const trimmedRepo = repoRoot.trim();
  const trimmedUnity = configuredUnityProjectPath.trim();
  if (trimmedRepo.length === 0 || trimmedUnity.length === 0) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      "Both repoRoot and unityProjectPath must be non-empty paths."
    );
  }
  if (CONTROL_CHAR_PATTERN.test(trimmedRepo) || CONTROL_CHAR_PATTERN.test(trimmedUnity)) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      "repoRoot or unityProjectPath contains forbidden control characters."
    );
  }

  const absRepo = resolve(trimmedRepo);
  const absUnity = isAbsolute(trimmedUnity)
    ? resolve(trimmedUnity)
    : resolve(absRepo, trimmedUnity);
  const rel = relative(absRepo, absUnity);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `Configured Unity project path "${configuredUnityProjectPath}" escapes repository root "${absRepo}".`
    );
  }
  return normalizeUnityProjectRelativePathInput(rel);
}

/**
 * Fixed Git worktree manager & Unity Library/ cache guard (FCT-P0-07).
 *
 * MVP design:
 * - Manages ONE persistent secondary worktree slot (`slot-1`).
 * - Option A: one `feat/<feature-id>` branch per feature with sequential task commits
 *   after Static Check PASS; no per-task branches or per-task merges.
 * - Keeps Unity's `Library/` strictly local to the persistent slot, excluded from Git,
 *   and never deleted across branch switches or failure rollbacks.
 * - Guards checkout/switch/reset/remove/merge against dirty trees, active Unity
 *   processes, active/recovery-blocked leases, and uncertain ownership.
 */
export class FixedWorktreeManager {
  /**
   * REAUDIT4-F01-01: Ephemeral in-memory Control-Plane-private HMAC key (never serialized to disk,
   * never exposed to workers or callers). Authenticates `VerifiedTaskOwnedFileRecord` entries created
   * exclusively by `createControlPlaneTaskOwnedFile`; after a process restart or lockfile tampering,
   * wildcard untracked deletion fails closed safely.
   */
  readonly #provenanceMacKey: Buffer = randomBytes(32);
  readonly #config: {
    readonly repoRoot: string;
    readonly worktreesRoot: string;
    readonly baseBranch: string;
    readonly featureBranchPattern: string;
    readonly slotId: string;
    readonly unityProjectRelativePath: string;
    readonly recoveryDiffsDir: string;
  };
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;
  readonly #workflow: WorkflowEngine;
  readonly #leaseGuard: LeaseFencingGuard;
  readonly #leaseManager: ResourceLeaseManager;
  readonly #git: GitCommandRunner;
  readonly #supervisedGit: SupervisedGitProcessRunner;
  readonly #unityDetector: UnityProcessDetector;
  readonly #gitProcessDetector: GitProcessDetector;

  public constructor(
    config: FixedWorktreeManagerConfig,
    deps: {
      readonly db: TransactionalDatabase;
      readonly repos: FactoryRepositories;
      readonly workflow?: WorkflowEngine;
      readonly leaseGuard?: LeaseFencingGuard;
      readonly leaseManager?: ResourceLeaseManager;
      readonly git?: GitCommandRunner;
      readonly supervisedGit?: SupervisedGitProcessRunner;
      readonly unityDetector?: UnityProcessDetector;
      readonly gitProcessDetector?: GitProcessDetector;
    }
  ) {
    const slotId = (config.slotId ?? MVP_DEFAULT_SLOT_ID).trim();
    if (!AUTHORIZED_WORKTREE_SLOT_IDS.has(slotId)) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `FixedWorktreeManager supports only authorized persistent slots "slot-1" or "slot-2" (default "slot-1"); received "${slotId}".`,
        { slotId }
      );
    }

    const repoRoot = resolve(config.repoRoot);
    const worktreesRoot = resolve(config.worktreesRoot);
    const slotPath = resolve(worktreesRoot, slotId);

    const canonicalRepoRoot = canonicalizeExistingAncestorPath(repoRoot);
    const canonicalWorktreesRoot = canonicalizeExistingAncestorPath(worktreesRoot);
    const canonicalSlotPath = canonicalizeExistingAncestorPath(slotPath);

    const overlapsRepo = (candidateRepo: string, candidateTarget: string): boolean =>
      pathsEqual(candidateRepo, candidateTarget) ||
      isSubpath(candidateRepo, candidateTarget) ||
      isSubpath(candidateTarget, candidateRepo);

    if (
      overlapsRepo(repoRoot, slotPath) ||
      overlapsRepo(canonicalRepoRoot, canonicalSlotPath) ||
      pathsEqual(repoRoot, worktreesRoot) ||
      isSubpath(repoRoot, worktreesRoot) ||
      pathsEqual(canonicalRepoRoot, canonicalWorktreesRoot) ||
      isSubpath(canonicalRepoRoot, canonicalWorktreesRoot)
    ) {
      throw new WorktreeError(
        "WT_NOT_ISOLATED_WORKTREE",
        `Persistent slot path "${slotPath}" (under worktreesRoot "${worktreesRoot}") must be isolated from primary repository root "${repoRoot}".`,
        { slotId, worktreePath: slotPath }
      );
    }

    const unityProjectRelativePath = normalizeUnityProjectRelativePathInput(
      config.unityProjectRelativePath ?? ""
    );
    const resolvedUnityProjectPath =
      unityProjectRelativePath.length > 0
        ? resolve(slotPath, unityProjectRelativePath)
        : slotPath;
    if (
      !pathsEqual(slotPath, resolvedUnityProjectPath) &&
      !isSubpath(slotPath, resolvedUnityProjectPath)
    ) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `Unity project path "${resolvedUnityProjectPath}" escapes isolated worktree slot "${slotPath}".`,
        { slotId, worktreePath: slotPath }
      );
    }

    const rawRecoveryDiffsDir =
      config.recoveryDiffsDir !== undefined ? config.recoveryDiffsDir.trim() : "";
    if (config.recoveryDiffsDir !== undefined && (rawRecoveryDiffsDir.length === 0 || CONTROL_CHAR_PATTERN.test(rawRecoveryDiffsDir))) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        "recoveryDiffsDir must be a non-empty path without control characters.",
        { slotId }
      );
    }
    const recoveryDiffsDir = resolve(
      config.recoveryDiffsDir !== undefined
        ? rawRecoveryDiffsDir
        : resolve(worktreesRoot, ".recovery-diffs")
    );
    const canonicalRecoveryDiffsDir = canonicalizeExistingAncestorPath(recoveryDiffsDir);

    // Constructor-level external `.recovery-diffs/` confinement (P4-T04 / Architecture §11):
    // Rejects any lexical OR canonical (realpathSync.native / symlink / junction) overlap with
    // the primary repository root or any authorized fixed worktree slot (`slot-1`, `slot-2`).
    const protectedCheckouts = [
      { label: "primary repository root", path: repoRoot, canonical: canonicalRepoRoot },
      ...[...AUTHORIZED_WORKTREE_SLOT_IDS].map((id) => {
        const p = resolve(worktreesRoot, id);
        return {
          label: `worktree slot "${id}"`,
          path: p,
          canonical: canonicalizeExistingAncestorPath(p)
        };
      })
    ];
    for (const target of protectedCheckouts) {
      if (
        overlapsRepo(target.path, recoveryDiffsDir) ||
        overlapsRepo(target.canonical, canonicalRecoveryDiffsDir) ||
        overlapsRepo(target.path, canonicalRecoveryDiffsDir) ||
        overlapsRepo(target.canonical, recoveryDiffsDir)
      ) {
        throw new WorktreeError(
          "WT_RECOVERY_DIR_INSIDE_WORKTREE",
          `Configured recoveryDiffsDir "${recoveryDiffsDir}" (canonical "${canonicalRecoveryDiffsDir}") overlaps protected ${target.label} "${target.path}". Recovery evidence MUST reside strictly outside every Git worktree.`,
          { slotId, worktreePath: target.path }
        );
      }
    }

    this.#config = {
      repoRoot,
      worktreesRoot,
      baseBranch: config.baseBranch.trim(),
      featureBranchPattern: config.featureBranchPattern ?? "feat/<feature-id>",
      slotId,
      unityProjectRelativePath,
      recoveryDiffsDir
    };
    this.#db = deps.db;
    this.#repos = deps.repos;
    this.#workflow = deps.workflow ?? new WorkflowEngine(deps.db, deps.repos);
    const defaultLeaseManager = deps.leaseManager ?? new ResourceLeaseManager(deps.db, deps.repos);
    this.#leaseManager = defaultLeaseManager;
    this.#leaseGuard = deps.leaseGuard ?? defaultLeaseManager;
    this.#git = deps.git ?? new ChildProcessGitRunner();
    this.#supervisedGit = deps.supervisedGit ?? new SupervisedGitProcessRunner();
    this.#unityDetector = deps.unityDetector ?? new WindowsUnityProcessDetector();
    this.#gitProcessDetector = deps.gitProcessDetector ?? new WindowsGitProcessDetector();
  }

  public get recoveryDiffsDir(): string {
    return this.#config.recoveryDiffsDir;
  }

  public get slotId(): string {
    return this.#config.slotId;
  }

  public get worktreePath(): string {
    return resolve(this.#config.worktreesRoot, this.#config.slotId);
  }

  public get unityProjectRelativePath(): string {
    return this.#config.unityProjectRelativePath;
  }

  public get unityProjectPath(): string {
    return this.#config.unityProjectRelativePath.length > 0
      ? resolve(this.worktreePath, this.#config.unityProjectRelativePath)
      : this.worktreePath;
  }

  public get unityLibraryPath(): string {
    return resolve(this.unityProjectPath, "Library");
  }

  public get lockFilePath(): string {
    return resolve(this.#config.worktreesRoot, ".locks", `${this.#config.slotId}.lock.json`);
  }

  /**
   * Probes whether any Unity.exe / Unity child process is actively operating against this slot.
   * Fails closed (`probeReliable: false`) when process inspection cannot verify safety.
   */
  public async probeActiveUnityInSlot(): Promise<UnityProcessProbeResult> {
    return this.#unityDetector.findActiveUnityProcesses(this.worktreePath);
  }

  /**
   * Resolves and verifies the configured Unity project directory inside the prepared worktree:
   * - Canonicalizes worktree root and walks every relative path segment without following symlinks/junctions.
   * - Rejects paths escaping the worktree root.
   * - Verifies required Unity structure (`Assets/`, `ProjectSettings/`, `ProjectSettings/ProjectVersion.txt`).
   */
  public resolveVerifiedUnityProjectPath(): string {
    let realWorktreeRoot: string;
    try {
      realWorktreeRoot = realpathSync.native(resolve(this.worktreePath));
      if (!lstatSync(realWorktreeRoot).isDirectory()) {
        throw new Error("worktree root is not a directory");
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "worktree inaccessible";
      throw new WorktreeError(
        "WT_NOT_ISOLATED_WORKTREE",
        `Cannot canonicalize worktree "${this.worktreePath}" for Unity project resolution: ${detail}`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }

    const verifyInsideWorktree = (
      relPath: string,
      expectedKind: "directory" | "file",
      description: string
    ): string => {
      const segments = relPath.length > 0 ? relPath.split("/") : [];
      let currentLexical = realWorktreeRoot;
      for (let i = 0; i < segments.length; i += 1) {
        currentLexical = resolve(currentLexical, segments[i]!);
        let stat;
        try {
          stat = lstatSync(currentLexical);
        } catch {
          throw new WorktreeError(
            "WT_INVALID_INPUT",
            `Expected ${description} at "${relPath}" inside worktree "${realWorktreeRoot}" is missing.`,
            { slotId: this.slotId, worktreePath: this.worktreePath }
          );
        }
        if (stat.isSymbolicLink()) {
          throw new WorktreeError(
            "WT_INVALID_INPUT",
            `Refusing symlink or NTFS junction at "${segments.slice(0, i + 1).join("/")}" while resolving Unity project path.`,
            { slotId: this.slotId, worktreePath: this.worktreePath }
          );
        }
        let realCurrent: string;
        try {
          realCurrent = realpathSync.native(currentLexical);
        } catch (error) {
          const detail = error instanceof Error ? error.message : "realpath failed";
          throw new WorktreeError(
            "WT_INVALID_INPUT",
            `Cannot canonicalize "${currentLexical}" inside worktree: ${detail}`,
            { slotId: this.slotId, worktreePath: this.worktreePath }
          );
        }
        if (
          (!pathsEqual(realWorktreeRoot, realCurrent) && !isSubpath(realWorktreeRoot, realCurrent)) ||
          !pathsEqual(realCurrent, currentLexical)
        ) {
          throw new WorktreeError(
            "WT_INVALID_INPUT",
            `Path "${segments.slice(0, i + 1).join("/")}" resolves to "${realCurrent}" outside worktree "${realWorktreeRoot}".`,
            { slotId: this.slotId, worktreePath: this.worktreePath }
          );
        }
      }

      const finalStat = lstatSync(currentLexical);
      if (expectedKind === "directory" && !finalStat.isDirectory()) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `Expected ${description} at "${relPath || "."}" to be a directory.`,
          { slotId: this.slotId, worktreePath: this.worktreePath }
        );
      }
      if (expectedKind === "file" && !finalStat.isFile()) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `Expected ${description} at "${relPath}" to be a regular file.`,
          { slotId: this.slotId, worktreePath: this.worktreePath }
        );
      }
      return currentLexical;
    };

    const prefix = this.#config.unityProjectRelativePath;
    const unityRoot =
      prefix.length > 0
        ? verifyInsideWorktree(prefix, "directory", "Unity project directory")
        : realWorktreeRoot;
    const joinRel = (sub: string): string => (prefix.length > 0 ? `${prefix}/${sub}` : sub);

    verifyInsideWorktree(joinRel("Assets"), "directory", "Unity Assets directory");
    verifyInsideWorktree(joinRel("ProjectSettings"), "directory", "Unity ProjectSettings directory");
    verifyInsideWorktree(
      joinRel("ProjectSettings/ProjectVersion.txt"),
      "file",
      "Unity ProjectSettings/ProjectVersion.txt"
    );

    return unityRoot;
  }

  async #gitOrThrow(args: readonly string[], cwd: string): Promise<GitExecResult> {
    const res = await this.#git.exec(args, cwd);
    if (res.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `git ${args.join(" ")} exited with code ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
        { slotId: this.slotId, worktreePath: cwd, exitCode: res.exitCode }
      );
    }
    return res;
  }

  #readLockFile(): WorktreeSlotLockFile | null {
    if (!existsSync(this.lockFilePath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.lockFilePath, "utf8")) as WorktreeSlotLockFile;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.leaseId !== "string" ||
        typeof parsed.fencingToken !== "number"
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  #writeLockFile(lock: WorktreeSlotLockFile): void {
    mkdirSync(dirname(this.lockFilePath), { recursive: true });
    writeFileSync(this.lockFilePath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  }

  #removeLockFileIfExists(): void {
    if (existsSync(this.lockFilePath)) {
      rmSync(this.lockFilePath, { force: true });
    }
  }

  async #findRegisteredSlotEntry(): Promise<GitWorktreeListEntry | undefined> {
    const res = await this.#gitOrThrow(["worktree", "list", "--porcelain"], this.#config.repoRoot);
    const entries = parseWorktreeListPorcelain(res.stdout);
    return entries.find((entry) => pathsEqual(entry.worktreePath, this.worktreePath));
  }

  async #assertNoActiveUnity(
    operation: string,
    targetPath: string = this.worktreePath
  ): Promise<void> {
    const probe = await this.#unityDetector.findActiveUnityProcesses(targetPath);
    if (!probe.probeReliable) {
      throw new WorktreeError(
        "WT_UNITY_PROBE_UNCERTAIN",
        `Refusing "${operation}": cannot reliably verify whether Unity.exe is active for "${targetPath}" (${probe.reason ?? "probe failed"}).`,
        { slotId: this.slotId, worktreePath: targetPath }
      );
    }
    if (probe.activeProcesses.length > 0) {
      const summary = probe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ");
      throw new WorktreeError(
        "WT_UNITY_PROCESS_ACTIVE",
        `Refusing "${operation}": active Unity process(es) detected for "${targetPath}": ${summary}.`,
        { slotId: this.slotId, worktreePath: targetPath }
      );
    }
  }

  async #assertNoHoldingLeases(
    projectId: string,
    operation: string,
    executor?: SqlExecutor
  ): Promise<void> {
    const holding = await this.#repos.telemetryLeases.listHoldingLeases(
      projectId,
      DEFAULT_SLOT_RESOURCE_TYPE,
      executor
    );
    const slotLeases = holding.filter(
      (lease) => lease.slotId === this.slotId || lease.resourceKey === this.slotId
    );
    if (slotLeases.length > 0) {
      const desc = slotLeases.map((l) => `${l.id}(${l.status},token=${l.fencingToken})`).join(", ");
      throw new WorktreeError(
        "WT_ACTIVE_LEASE_BLOCKS_OP",
        `Refusing "${operation}": slot "${this.slotId}" still has active/recovery-blocked lease(s): ${desc}.`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }
  }

  async #assertCleanWorktree(operation: string): Promise<void> {
    const statusRes = await this.#gitOrThrow(
      ["status", "--porcelain", "-z", "--untracked-files=all"],
      this.worktreePath
    );
    const parsed = parseGitStatusPorcelainZ(statusRes.stdout);
    if (!parsed.clean) {
      const sample = [
        ...parsed.conflictedPaths,
        ...parsed.stagedPaths,
        ...parsed.unstagedPaths,
        ...parsed.untrackedPaths
      ].slice(0, 10);
      throw new WorktreeError(
        "WT_DIRTY_WORKING_TREE",
        `Refusing "${operation}": worktree "${this.worktreePath}" has uncommitted or untracked changes (${sample.join(", ")}).`,
        { slotId: this.slotId, worktreePath: this.worktreePath, blockedPaths: sample }
      );
    }
  }

  public async inspectSlot(projectId: string): Promise<WorktreeSlotInspection> {
    const existsOnDisk = existsSync(this.worktreePath);
    const registered = await this.#findRegisteredSlotEntry();
    const isIsolatedSecondaryWorktree =
      registered !== undefined && !pathsEqual(registered.worktreePath, this.#config.repoRoot);

    let gitStatus = null;
    if (existsOnDisk && isIsolatedSecondaryWorktree) {
      const statusRes = await this.#git.exec(
        ["status", "--porcelain", "-z", "--untracked-files=all"],
        this.worktreePath
      );
      if (statusRes.exitCode === 0) {
        gitStatus = parseGitStatusPorcelainZ(statusRes.stdout);
      }
    }

    const unityProbe = await this.#unityDetector.findActiveUnityProcesses(this.worktreePath);
    const holdingLeases = (
      await this.#repos.telemetryLeases.listHoldingLeases(projectId, DEFAULT_SLOT_RESOURCE_TYPE)
    ).filter((l) => l.slotId === this.slotId || l.resourceKey === this.slotId);

    const currentBranch =
      registered?.branchRef !== null && registered?.branchRef !== undefined
        ? registered.branchRef.replace(/^refs\/heads\//, "")
        : null;

    return {
      slotId: this.slotId,
      worktreePath: this.worktreePath,
      unityLibraryPath: this.unityLibraryPath,
      existsOnDisk,
      registeredInGit: registered !== undefined,
      isIsolatedSecondaryWorktree,
      libraryDirectoryExists: existsSync(this.unityLibraryPath),
      headSha: registered?.headSha ?? null,
      currentBranch,
      gitStatus,
      unityProbe,
      lockFile: this.#readLockFile(),
      holdingLeases
    };
  }

  /**
   * Initializes the persistent worktree slot if not yet registered.
   * Uses a PostgreSQL transaction-scoped advisory lock per `(projectId, slotId)` so
   * competing processes cannot initialize the same slot simultaneously, preserves
   * dirty/existing worktrees and Unity `Library/`, and never bypasses `WT_ACTIVE_LEASE_BLOCKS_OP`.
   */
  public async ensureSlotInitialized(
    input: EnsureSlotInitializedInput
  ): Promise<WorktreeSlotInspection> {
    await this.#db.withTransaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
        slotInitAdvisoryLockKey(input.projectId, this.slotId)
      ]);

      await this.#assertNoActiveUnity("ensureSlotInitialized");
      await this.#assertNoHoldingLeases(input.projectId, "ensureSlotInitialized", tx);

      const existing = await this.#findRegisteredSlotEntry();
      if (existing !== undefined) {
        if (pathsEqual(existing.worktreePath, this.#config.repoRoot)) {
          throw new WorktreeError(
            "WT_NOT_ISOLATED_WORKTREE",
            `Registered slot "${this.slotId}" points to primary repository root "${this.#config.repoRoot}".`,
            { slotId: this.slotId, worktreePath: this.worktreePath }
          );
        }
        if (!existsSync(this.worktreePath)) {
          throw new WorktreeError(
            "WT_OWNERSHIP_UNCERTAIN",
            `Slot "${this.slotId}" is registered in Git but missing on disk at "${this.worktreePath}".`,
            { slotId: this.slotId, worktreePath: this.worktreePath }
          );
        }
        return;
      }

      if (existsSync(this.worktreePath)) {
        throw new WorktreeError(
          "WT_OWNERSHIP_UNCERTAIN",
          `Path "${this.worktreePath}" exists on disk but is not registered as a Git worktree. Refusing to overwrite.`,
          { slotId: this.slotId, worktreePath: this.worktreePath }
        );
      }

      mkdirSync(this.#config.worktreesRoot, { recursive: true });
      const startRef = input.initialBranch ?? this.#config.baseBranch;
      await this.#gitOrThrow(
        ["worktree", "add", "--detach", this.worktreePath, startRef],
        this.#config.repoRoot
      );

      await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: input.projectId,
          eventType: "worktree.slot_initialized",
          actor: input.actor,
          payload: {
            slot_id: this.slotId,
            worktree_path: this.worktreePath,
            start_ref: startRef
          }
        },
        tx
      );
    });

    return this.inspectSlot(input.projectId);
  }

  /**
   * Option A task preparation:
   * 1. Verifies the caller's P0-06 fenced lease token is active and valid.
   * 2. Refuses if Unity.exe is active, working tree is dirty, or slot ownership is ambiguous.
   * 3. Switches to (or creates from baseBranch) `feat/<feature-id>` WITHOUT deleting `Library/`.
   * 4. Records exact `before_task_ref = HEAD` on task_runs, task_attempts, and audit_events.
   */
  public async prepareTaskOnFeatureBranch(
    input: PrepareTaskWorktreeInput
  ): Promise<PrepareTaskWorktreeResult> {
    if (input.slot.slotId !== this.slotId) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `Bound slot "${input.slot.slotId}" does not match manager slot "${this.slotId}".`,
        { slotId: input.slot.slotId, taskId: input.slot.lease.taskId }
      );
    }

    const validLease = await this.#leaseGuard.assertLeaseFencingValid(input.slot.lease);

    // REAUDIT3-F01-01 (B2): Require complete, consistent persisted task & specRevision identity
    // BEFORE mutating Git/DB or writing a trusted pre-task provenance lockfile!
    const preparedTaskRecord = await this.#repos.tasks.getTaskById(input.slot.lease.taskId);
    if (
      preparedTaskRecord === undefined ||
      preparedTaskRecord.projectId !== input.slot.projectId ||
      preparedTaskRecord.featureRecordId !== input.slot.featureRecordId ||
      typeof preparedTaskRecord.specRevisionId !== "string" ||
      preparedTaskRecord.specRevisionId.trim().length === 0
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        `Cannot prepare worktree slot "${this.slotId}": persisted task "${input.slot.lease.taskId}" is missing or has inconsistent project/feature/specRevision identity.`,
        {
          slotId: this.slotId,
          worktreePath: this.worktreePath,
          taskId: input.slot.lease.taskId,
          attemptId: input.slot.lease.attemptId
        }
      );
    }

    await this.#assertNoActiveUnity("prepareTaskOnFeatureBranch");

    const existingLock = this.#readLockFile();
    if (
      existingLock !== null &&
      (existingLock.leaseId !== validLease.id ||
        existingLock.fencingToken !== validLease.fencingToken)
    ) {
      // If a stale lockfile remains from an earlier fencing token, verify no other holding lease owns it.
      const holding = await this.#repos.telemetryLeases.listHoldingLeases(
        input.slot.projectId,
        DEFAULT_SLOT_RESOURCE_TYPE
      );
      const conflict = holding.find(
        (l) =>
          (l.slotId === this.slotId || l.resourceKey === this.slotId) &&
          l.id !== validLease.id
      );
      if (conflict !== undefined) {
        throw new WorktreeError(
          "WT_OWNERSHIP_UNCERTAIN",
          `Slot lockfile references lease "${existingLock.leaseId}" while conflicting holding lease "${conflict.id}" exists.`,
          { slotId: this.slotId, worktreePath: this.worktreePath }
        );
      }
    }

    const registered = await this.#findRegisteredSlotEntry();
    if (registered === undefined || pathsEqual(registered.worktreePath, this.#config.repoRoot)) {
      throw new WorktreeError(
        "WT_NOT_ISOLATED_WORKTREE",
        `Persistent worktree slot "${this.slotId}" is not initialized at "${this.worktreePath}". Run ensureSlotInitialized first.`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }

    await this.#assertCleanWorktree("prepareTaskOnFeatureBranch");

    const branchName = resolveFeatureBranchName(
      input.featureId,
      this.#config.featureBranchPattern
    );
    const currentBranch =
      registered.branchRef !== null ? registered.branchRef.replace(/^refs\/heads\//, "") : null;

    if (currentBranch !== branchName) {
      // Check if feat/<feature-id> already exists; if so, switch cleanly (inheriting prior task HEAD);
      // otherwise create feat/<feature-id> from baseBranch. Unity Library/ is preserved intact.
      const branchCheck = await this.#git.exec(
        ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
        this.#config.repoRoot
      );
      if (branchCheck.exitCode === 0) {
        await this.#gitOrThrow(["switch", branchName], this.worktreePath);
      } else {
        await this.#gitOrThrow(
          ["switch", "-c", branchName, this.#config.baseBranch],
          this.worktreePath
        );
      }
    }

    const headRes = await this.#gitOrThrow(["rev-parse", "HEAD"], this.worktreePath);
    const beforeTaskRef = assertValidCommitSha(headRes.stdout, "before_task_ref");

    await this.#db.withTransaction(async (tx) => {
      const runUpdated = await tx.query<{ id: string }>(
        "UPDATE task_runs SET before_task_ref = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3 RETURNING id",
        [beforeTaskRef, input.taskRunId, input.slot.lease.taskId]
      );
      if (runUpdated.rows[0] === undefined) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `Task run "${input.taskRunId}" not found for task "${input.slot.lease.taskId}".`,
          {
            slotId: this.slotId,
            taskId: input.slot.lease.taskId,
            attemptId: input.slot.lease.attemptId
          }
        );
      }

      const attemptUpdated = await tx.query<{ id: string }>(
        "UPDATE task_attempts SET before_task_ref = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3 RETURNING id",
        [beforeTaskRef, input.slot.lease.attemptId, input.slot.lease.taskId]
      );
      if (attemptUpdated.rows[0] === undefined) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `Task attempt "${input.slot.lease.attemptId}" not found for task "${input.slot.lease.taskId}".`,
          {
            slotId: this.slotId,
            taskId: input.slot.lease.taskId,
            attemptId: input.slot.lease.attemptId
          }
        );
      }

      await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: input.slot.projectId,
          featureRecordId: input.slot.featureRecordId,
          taskId: input.slot.lease.taskId,
          attemptId: input.slot.lease.attemptId,
          eventType: "worktree.before_task_ref_recorded",
          actor: input.actor,
          payload: {
            slot_id: this.slotId,
            branch: branchName,
            before_task_ref: beforeTaskRef,
            fencing_token: validLease.fencingToken,
            library_preserved: existsSync(this.unityLibraryPath)
          }
        },
        tx
      );
    });

    // Write external slot lockfile ONLY after before_task_ref DB persistence commits.
    // Records mandatory Control-Plane identity & clean pre-task baseline provenance for F01 rollback.
    this.#writeLockFile({
      slotId: this.slotId,
      leaseId: validLease.id,
      holderId: validLease.holderId,
      fencingToken: validLease.fencingToken,
      projectId: preparedTaskRecord.projectId,
      featureRecordId: preparedTaskRecord.featureRecordId,
      specRevisionId: preparedTaskRecord.specRevisionId,
      taskId: input.slot.lease.taskId,
      attemptId: input.slot.lease.attemptId,
      beforeTaskRef,
      ownerPid: input.ownerPid ?? process.pid,
      ownerHostname: input.ownerHostname ?? hostname(),
      writtenAt: new Date().toISOString(),
      preTaskCleanVerified: true,
      preTaskUntrackedPaths: [],
      recordedTaskOwnedFiles: [],
      preparedAtMs: Date.now()
    });

    return {
      slotId: this.slotId,
      worktreePath: this.worktreePath,
      unityProjectPath: this.unityProjectPath,
      unityLibraryPath: this.unityLibraryPath,
      branchName,
      beforeTaskRef,
      lease: validLease
    };
  }

  /**
   * REAUDIT4-F01-01: Control-Plane-performed exclusive (`O_CREAT | O_EXCL`) creation of a brand-new
   * task-owned file inside the isolated secondary worktree.
   *
   * Security guarantees:
   * - Verifies active lease fencing, persisted task identity, persisted `task.scope`, strict
   *   Control-Plane lockfile binding, non-protected path, and symlink/junction-free parent chain.
   * - Uses OS-atomic `O_WRONLY | O_CREAT | O_EXCL`, making it IMPOSSIBLE to overwrite or claim
   *   ownership of an existing operator file (`EEXIST` -> `WT_RESTORE_CONFLICT`).
   * - Captures exact `(dev, ino, mtimeMs, byteLength)` via `fstatSync(fd)` on the created file
   *   descriptor and signs the lockfile entry with the Control Plane's private ephemeral HMAC key
   *   (`#provenanceMacKey`) so neither callers nor on-disk lockfile editors can forge ownership.
   */
  public async createControlPlaneTaskOwnedFile(
    input: CreateControlPlaneTaskOwnedFileInput
  ): Promise<VerifiedTaskOwnedFileRecord> {
    if (input.slot.slotId !== this.slotId) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `Bound slot "${input.slot.slotId}" does not match manager slot "${this.slotId}".`,
        { slotId: input.slot.slotId, taskId: input.slot.lease.taskId, attemptId: input.slot.lease.attemptId }
      );
    }

    const validLease = await this.#leaseGuard.assertLeaseFencingValid(input.slot.lease);

    const taskRecord = await this.#repos.tasks.getTaskById(input.slot.lease.taskId);
    if (
      taskRecord === undefined ||
      taskRecord.projectId !== input.slot.projectId ||
      taskRecord.featureRecordId !== input.slot.featureRecordId ||
      typeof taskRecord.specRevisionId !== "string" ||
      taskRecord.specRevisionId.trim().length === 0
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Cannot create Control-Plane task-owned file: persisted task "${input.slot.lease.taskId}" is missing or has inconsistent project/feature/specRevision identity.`,
        { slotId: this.slotId, worktreePath: this.worktreePath, taskId: input.slot.lease.taskId }
      );
    }
    if (taskRecord.scope.length === 0) {
      throw new WorktreeError(
        "WT_ROLLBACK_SCOPE_VIOLATION",
        `Cannot create Control-Plane task-owned file: persisted task "${input.slot.lease.taskId}" has an empty scope.`,
        { slotId: this.slotId, worktreePath: this.worktreePath, taskId: input.slot.lease.taskId }
      );
    }

    const existingLock = this.#readLockFile();
    if (
      existingLock === null ||
      existingLock.slotId !== this.slotId ||
      existingLock.leaseId !== validLease.id ||
      existingLock.holderId !== validLease.holderId ||
      existingLock.fencingToken !== validLease.fencingToken ||
      existingLock.projectId !== taskRecord.projectId ||
      existingLock.featureRecordId !== taskRecord.featureRecordId ||
      existingLock.specRevisionId !== taskRecord.specRevisionId ||
      existingLock.taskId !== input.slot.lease.taskId ||
      existingLock.attemptId !== input.slot.lease.attemptId ||
      typeof existingLock.beforeTaskRef !== "string" ||
      existingLock.beforeTaskRef.trim().length === 0 ||
      existingLock.preTaskCleanVerified !== true ||
      typeof existingLock.preparedAtMs !== "number" ||
      !Number.isFinite(existingLock.preparedAtMs) ||
      existingLock.preparedAtMs <= 0
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Cannot create Control-Plane task-owned file for slot "${this.slotId}": Control-Plane slot lockfile is missing or fails strict identity binding.`,
        {
          slotId: this.slotId,
          worktreePath: this.worktreePath,
          taskId: input.slot.lease.taskId,
          attemptId: input.slot.lease.attemptId
        }
      );
    }

    const norm = normalizeRepoRelativePath(input.repoRelativePath);
    if (
      norm.length === 0 ||
      norm.startsWith("/") ||
      WINDOWS_DRIVE_PATTERN.test(norm) ||
      CONTROL_CHAR_PATTERN.test(norm) ||
      norm.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg.includes(":"))
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
        `Refusing unsafe repository-relative path "${input.repoRelativePath}".`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }
    if (isProtectedRollbackPath(norm) || isExcludedCacheOrSecretPath(norm)) {
      throw new WorktreeError(
        "WT_EXCLUDED_CACHE_PATH",
        `Refusing to create protected/excluded path "${norm}" as task-owned rollback target.`,
        { slotId: this.slotId, taskId: input.slot.lease.taskId, blockedPaths: [norm] }
      );
    }

    const projectedScope = resolveScopedAllowlistForUnityProject(
      taskRecord.scope,
      this.#config.unityProjectRelativePath
    );
    const compiledRules = compileScopeAllowlist(projectedScope, {
      label: "create_cp_task_owned_scope"
    });
    const inPersistedScope = (p: string): boolean => {
      if (compiledRules.some((rule) => matchScopeRule(rule, p))) {
        return true;
      }
      if (p.toLowerCase().endsWith(".meta")) {
        const base = p.slice(0, -5);
        return base.length > 0 && compiledRules.some((rule) => matchScopeRule(rule, base));
      }
      return false;
    };
    if (!inPersistedScope(norm)) {
      throw new WorktreeError(
        "WT_ROLLBACK_SCOPE_VIOLATION",
        `Refusing to create out-of-scope path "${norm}" (outside persisted authoritative task.scope).`,
        { slotId: this.slotId, taskId: input.slot.lease.taskId, blockedPaths: [norm] }
      );
    }

    // Walk and create missing parent directories segment-by-segment, rejecting any symlink/junction/escape!
    const rootAbs = resolve(this.worktreePath);
    const rootReal = realpathSync.native(rootAbs);
    const rootRealCmp = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
    const segments = norm.split("/");
    const parentSegments = segments.slice(0, -1);
    let cursor = rootAbs;
    for (const seg of parentSegments) {
      cursor = resolve(cursor, seg);
      let segStat = null;
      try {
        segStat = lstatSync(cursor);
      } catch (err) {
        if ((err as { readonly code?: unknown }).code !== "ENOENT") {
          throw err;
        }
      }
      if (segStat === null) {
        mkdirSync(cursor);
        segStat = lstatSync(cursor);
      }
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        throw new WorktreeError(
          "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
          `Refusing Control-Plane file creation through symlink/junction or non-directory "${seg}" for "${norm}".`,
          { slotId: this.slotId, worktreePath: this.worktreePath, blockedPaths: [norm] }
        );
      }
      const curReal = realpathSync.native(cursor);
      const curRealCmp = process.platform === "win32" ? curReal.toLowerCase() : curReal;
      const relCur = relative(rootRealCmp, curRealCmp);
      if (relCur.length === 0 || relCur.startsWith("..") || isAbsolute(relCur)) {
        throw new WorktreeError(
          "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
          `Parent directory "${seg}" for "${norm}" canonically escapes worktree "${this.worktreePath}".`,
          { slotId: this.slotId, worktreePath: this.worktreePath, blockedPaths: [norm] }
        );
      }
    }

    const absTarget = resolve(rootAbs, norm);
    // Reject any pre-existing symlink/file BEFORE opening and enforce OS-atomic O_CREAT | O_EXCL!
    try {
      const existingTarget = lstatSync(absTarget);
      throw new WorktreeError(
        existingTarget.isSymbolicLink() ? "WT_ROLLBACK_PROVENANCE_UNCERTAIN" : "WT_RESTORE_CONFLICT",
        `Refusing Control-Plane exclusive file creation for "${norm}": path already exists (never claims ownership of pre-existing or operator-created files).`,
        { slotId: this.slotId, worktreePath: this.worktreePath, blockedPaths: [norm] }
      );
    } catch (err) {
      if (err instanceof WorktreeError) {
        throw err;
      }
      if ((err as { readonly code?: unknown }).code !== "ENOENT") {
        throw err;
      }
    }

    const bytes = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : Buffer.from(input.content);
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    let fd: number;
    try {
      fd = openSync(absTarget, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    } catch (err) {
      if ((err as { readonly code?: unknown }).code === "EEXIST") {
        throw new WorktreeError(
          "WT_RESTORE_CONFLICT",
          `Refusing Control-Plane exclusive file creation for "${norm}": file already exists on disk (O_EXCL conflict).`,
          { slotId: this.slotId, worktreePath: this.worktreePath, blockedPaths: [norm] }
        );
      }
      throw err;
    }

    let createdStat;
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset);
        if (written <= 0) {
          throw new Error(`Short write while creating "${norm}".`);
        }
        offset += written;
      }
      fsyncSync(fd);
      createdStat = fstatSync(fd);
    } finally {
      closeSync(fd);
    }

    const nowMs = Date.now();
    const receiptId = `cp-excl-${randomUUID()}`;
    const issuedBy = `FixedWorktreeManager:${this.slotId}`;
    const unsignedRecord: Omit<VerifiedTaskOwnedFileRecord, "ownershipMac"> = {
      repoRelativePath: norm,
      sha256,
      byteLength: bytes.length,
      dev: createdStat.dev,
      ino: createdStat.ino,
      mtimeMs: createdStat.mtimeMs,
      recordedAtMs: nowMs,
      provenanceSource: "control_plane_exclusive_create",
      receiptId,
      issuedBy
    };
    const ownershipMac = computeControlPlaneOwnershipMac(
      this.#provenanceMacKey,
      {
        projectId: existingLock.projectId,
        featureRecordId: existingLock.featureRecordId,
        specRevisionId: existingLock.specRevisionId,
        slotId: existingLock.slotId,
        taskId: existingLock.taskId,
        attemptId: existingLock.attemptId,
        beforeTaskRef: existingLock.beforeTaskRef,
        leaseId: existingLock.leaseId,
        holderId: existingLock.holderId,
        fencingToken: existingLock.fencingToken
      },
      unsignedRecord
    );
    const verifiedRecord: VerifiedTaskOwnedFileRecord = {
      ...unsignedRecord,
      ownershipMac
    };

    const toKey = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
    const merged = new Map<string, VerifiedTaskOwnedFileRecord>();
    for (const existing of existingLock.recordedTaskOwnedFiles ?? []) {
      merged.set(toKey(normalizeRepoRelativePath(existing.repoRelativePath)), existing);
    }
    merged.set(toKey(norm), verifiedRecord);
    const updatedFiles = [...merged.values()].sort((a, b) =>
      a.repoRelativePath < b.repoRelativePath ? -1 : a.repoRelativePath > b.repoRelativePath ? 1 : 0
    );
    this.#writeLockFile({
      ...existingLock,
      recordedTaskOwnedFiles: updatedFiles
    });
    return verifiedRecord;
  }

  /**
   * REAUDIT4-F01-01: Caller-supplied plain-object receipts (`ControlPlaneFileOwnershipReceipt`)
   * are NEVER trusted as Control-Plane creation authority and ALWAYS fail closed without modifying
   * the external slot lockfile. Matching taskId, attemptId, fencingToken, SHA-256, `issuedBy`,
   * or `source` does NOT prove task creation and cannot authorize deletion of operator files.
   */
  public async recordVerifiedTaskOwnedPaths(input: {
    readonly slot: PrepareTaskWorktreeInput["slot"];
    readonly paths: readonly string[];
    readonly receipt?: ControlPlaneFileOwnershipReceipt;
  }): Promise<never> {
    throw new WorktreeError(
      "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
      `Refusing self-asserted file ownership registration for slot "${input.slot.slotId}": caller-supplied receipts (regardless of taskId, attemptId, fencingToken, SHA-256, issuedBy, or source) cannot grant rollback deletion authority. Automated wildcard untracked deletion requires Control-Plane-performed exclusive file creation (createControlPlaneTaskOwnedFile); otherwise rollback fails closed for manual review.`,
      {
        slotId: input.slot.slotId,
        worktreePath: this.worktreePath,
        taskId: input.slot.lease.taskId,
        attemptId: input.slot.lease.attemptId,
        blockedPaths: [...input.paths]
      }
    );
  }

  async #inspectHeadCommitForAttempt(params: {
    readonly taskId: string;
    readonly taskKey: string;
    readonly attemptId: string;
    readonly specRevision: string;
    readonly beforeTaskRef: string | null;
  }): Promise<{ readonly matches: boolean; readonly headSha: string | null }> {
    const headRes = await this.#git.exec(["rev-parse", "HEAD"], this.worktreePath);
    if (headRes.exitCode !== 0) {
      return { matches: false, headSha: null };
    }
    const headSha = assertValidCommitSha(headRes.stdout, "head_sha");
    if (params.beforeTaskRef !== null && headSha === params.beforeTaskRef.toLowerCase()) {
      return { matches: false, headSha };
    }
    const msgRes = await this.#git.exec(["log", "-1", "--format=%B", "HEAD"], this.worktreePath);
    if (msgRes.exitCode !== 0) {
      return { matches: false, headSha };
    }
    const lines = new Set(
      msgRes.stdout
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.trim())
    );
    const matches =
      lines.has(`Task-Id: ${params.taskId}`) &&
      lines.has(`Task-Key: ${params.taskKey}`) &&
      lines.has(`Attempt-Id: ${params.attemptId}`) &&
      lines.has(`Spec-Revision: ${params.specRevision}`);
    return { matches, headSha };
  }

  /**
   * Runtime Factory commit-after-Static-Check-PASS boundary (FCT-P0-07 interface;
   * full scope/diff/YAML guardrail rules plug in via `guardrailHook` in FCT-P0-08).
   * - Commits strictly while in `"Static Check"` with persisted `static_check_status = 'pass'`
   *   (BEFORE transitioning to `"Human Review"` or releasing `milestone_only` dependencies).
   * - Prevents duplicate commits by verifying both DB `attempt.commitSha === null` and Git HEAD trailers.
   * - Excludes Library/, Temp/, Obj/, secrets, and build caches while permitting Unity `.meta` & source.
   * - Persists resulting commit SHA onto tasks, task_runs, task_attempts, and audit_events; surfaces
   *   `WT_COMMIT_PERSISTENCE_FAILED` with the exact `commitSha` if DB persistence fails after Git commit.
   */
  public async commitVerifiedTaskChanges(
    input: CommitTaskChangesInput
  ): Promise<CommitTaskChangesResult> {
    if (input.slot.slotId !== this.slotId) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `Bound slot "${input.slot.slotId}" does not match manager slot "${this.slotId}".`,
        { slotId: input.slot.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    if (
      input.slot.lease.taskId !== input.taskId ||
      input.slot.lease.attemptId !== input.attemptId
    ) {
      throw new WorktreeError(
        "WT_STALE_LEASE_FENCING",
        `Slot lease "${input.slot.lease.leaseId}" is bound to task/attempt (${input.slot.lease.taskId}/${input.slot.lease.attemptId}), not (${input.taskId}/${input.attemptId}).`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    if (!input.staticCheckPassed) {
      throw new WorktreeError(
        "WT_STATIC_CHECK_REQUIRED",
        `Refusing runtime commit for task "${input.taskKey}": Static Check PASS is mandatory before committing.`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const validLease = await this.#leaseGuard.assertLeaseFencingValid(input.slot.lease);
    await this.#assertNoActiveUnity("commitVerifiedTaskChanges");

    const task = await this.#repos.tasks.getTaskById(input.taskId);
    if (task === undefined) {
      throw new WorktreeError("WT_INVALID_INPUT", `Task "${input.taskId}" not found.`, {
        taskId: input.taskId
      });
    }
    if (task.specRevisionId !== input.specRevisionId) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `Task "${input.taskKey}" belongs to spec revision "${task.specRevisionId}", not "${input.specRevisionId}".`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
    if (task.currentState !== "Static Check") {
      throw new WorktreeError(
        "WT_STATIC_CHECK_REQUIRED",
        `Persisted task "${input.taskKey}" is in state "${task.currentState}"; runtime commits must occur strictly in "Static Check" after Static Check PASS and before transitioning to "Human Review".`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
    if (task.staticCheckStatus !== "pass") {
      throw new WorktreeError(
        "WT_STATIC_CHECK_REQUIRED",
        `Persisted task "${input.taskKey}" has staticCheckStatus="${task.staticCheckStatus ?? "none"}"; Static Check PASS must be persisted before committing.`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
    const latestAttempt = await this.#repos.tasks.getLatestAttemptForTask(input.taskId);
    if (
      latestAttempt === undefined ||
      latestAttempt.id !== input.attemptId ||
      latestAttempt.taskRunId !== input.taskRunId ||
      latestAttempt.state !== "Static Check"
    ) {
      throw new WorktreeError(
        "WT_STATIC_CHECK_REQUIRED",
        `Attempt "${input.attemptId}" is not the latest verified attempt in "Static Check" for task "${input.taskKey}".`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
    if (latestAttempt.commitSha !== null) {
      throw new WorktreeError(
        "WT_DUPLICATE_COMMIT",
        `Attempt "${input.attemptId}" for task "${input.taskKey}" already has persisted commit SHA "${latestAttempt.commitSha}"; refusing duplicate commit.`,
        {
          slotId: this.slotId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          commitSha: latestAttempt.commitSha
        }
      );
    }

    const headCheck = await this.#inspectHeadCommitForAttempt({
      taskId: input.taskId,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      specRevision: input.specRevision,
      beforeTaskRef: latestAttempt.beforeTaskRef
    });
    if (headCheck.matches && headCheck.headSha !== null) {
      throw new WorktreeError(
        "WT_DUPLICATE_COMMIT",
        `Git HEAD (${headCheck.headSha}) already contains a commit matching Task-Id "${input.taskId}" and Attempt-Id "${input.attemptId}"; refusing duplicate commit. Use reconcileCommittedTaskSha to recover DB persistence.`,
        {
          slotId: this.slotId,
          worktreePath: this.worktreePath,
          taskId: input.taskId,
          attemptId: input.attemptId,
          commitSha: headCheck.headSha
        }
      );
    }

    if (input.stagePaths.length === 0) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        "commitVerifiedTaskChanges requires at least one explicit repository-relative path to stage.",
        { slotId: this.slotId, taskId: input.taskId }
      );
    }

    const normalizedPaths = input.stagePaths.map(normalizeRepoRelativePath);
    const blockedCachePaths = normalizedPaths.filter(isExcludedCacheOrSecretPath);
    if (blockedCachePaths.length > 0) {
      throw new WorktreeError(
        "WT_EXCLUDED_CACHE_PATH",
        `Refusing to stage excluded Unity cache, IDE, or secret path(s): ${blockedCachePaths.join(", ")}.`,
        { slotId: this.slotId, taskId: input.taskId, blockedPaths: blockedCachePaths }
      );
    }

    if (input.guardrailHook !== undefined) {
      const decision = await input.guardrailHook.evaluateBeforeCommit({
        worktreePath: this.worktreePath,
        taskId: input.taskId,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        specRevisionId: input.specRevisionId,
        candidatePaths: normalizedPaths
      });
      if (!decision.allowed) {
        throw new WorktreeError(
          "WT_GUARDRAIL_REJECTED",
          `Pre-commit guardrail rejected commit for task "${input.taskKey}": ${decision.reason}`,
          {
            slotId: this.slotId,
            taskId: input.taskId,
            ...(decision.rejectedPaths !== undefined
              ? { blockedPaths: decision.rejectedPaths }
              : {})
          }
        );
      }
    }

    // Re-verify lease fencing immediately prior to mutating Git index/HEAD.
    await this.#leaseGuard.assertLeaseFencingValid(input.slot.lease);

    await this.#gitOrThrow(["add", "--", ...normalizedPaths], this.worktreePath);

    const stagedCheck = await this.#gitOrThrow(
      ["diff", "--cached", "--name-only", "--no-renames", "-z"],
      this.worktreePath
    );
    const stagedPaths = parseGitNullPaths(stagedCheck.stdout);

    if (stagedPaths.length === 0) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `No staged changes found for task "${input.taskKey}" across requested paths.`,
        { slotId: this.slotId, taskId: input.taskId }
      );
    }

    const badStaged = stagedPaths.filter(isExcludedCacheOrSecretPath);
    if (badStaged.length > 0) {
      await this.#git.exec(["reset", "HEAD", "--", ...badStaged], this.worktreePath);
      throw new WorktreeError(
        "WT_EXCLUDED_CACHE_PATH",
        `Staged index contained excluded cache/secret path(s) (${badStaged.join(", ")}); aborted commit.`,
        { slotId: this.slotId, taskId: input.taskId, blockedPaths: badStaged }
      );
    }

    const commitMessage = [
      `feat(${input.taskKey}): ${input.commitSummary.trim()}`,
      "",
      `Task-Id: ${input.taskId}`,
      `Task-Key: ${input.taskKey}`,
      `Attempt-Id: ${input.attemptId}`,
      `Spec-Revision: ${input.specRevision}`,
      `Fencing-Token: ${validLease.fencingToken}`
    ].join("\n");

    try {
      await this.#gitOrThrow(["commit", "-m", commitMessage], this.worktreePath);
    } catch (error) {
      // Non-destructive index unstage (never touches working tree edits) if git commit failed before HEAD moved.
      await this.#git.exec(["reset", "HEAD", "--", ...normalizedPaths], this.worktreePath);
      throw error;
    }

    const headRes = await this.#gitOrThrow(["rev-parse", "HEAD"], this.worktreePath);
    const commitSha = assertValidCommitSha(headRes.stdout, "commit_sha");
    const branchRes = await this.#gitOrThrow(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      this.worktreePath
    );
    const branchName = branchRes.stdout.trim();

    try {
      await this.#db.withTransaction(async (tx) => {
        await tx.query(
          "UPDATE tasks SET latest_commit_sha = $1, updated_at = NOW() WHERE id = $2",
          [commitSha, input.taskId]
        );
        await tx.query(
          "UPDATE task_runs SET commit_sha = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3",
          [commitSha, input.taskRunId, input.taskId]
        );
        await tx.query(
          "UPDATE task_attempts SET commit_sha = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3",
          [commitSha, input.attemptId, input.taskId]
        );
        await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: input.slot.projectId,
            featureRecordId: input.slot.featureRecordId,
            specRevisionId: input.specRevisionId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            eventType: "worktree.task_committed",
            actor: input.actor,
            payload: {
              slot_id: this.slotId,
              branch: branchName,
              commit_sha: commitSha,
              staged_count: stagedPaths.length,
              fencing_token: validLease.fencingToken
            }
          },
          tx
        );
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "database persistence failed";
      throw new WorktreeError(
        "WT_COMMIT_PERSISTENCE_FAILED",
        `Git commit "${commitSha}" succeeded on branch "${branchName}", but persisting the commit SHA to PostgreSQL failed (${detail}). Task remains in "Static Check" (NOT Human Review); recover with reconcileCommittedTaskSha without creating a duplicate commit.`,
        {
          slotId: this.slotId,
          worktreePath: this.worktreePath,
          branch: branchName,
          taskId: input.taskId,
          attemptId: input.attemptId,
          commitSha
        }
      );
    }

    return {
      commitSha,
      branchName,
      stagedPaths,
      taskId: input.taskId,
      attemptId: input.attemptId
    };
  }

  /**
   * Explicit partial-failure recovery path when Git commit succeeded on the feature branch
   * (`WT_COMMIT_PERSISTENCE_FAILED`) and PostgreSQL commit SHA persistence must be reconciled
   * without creating a duplicate Git commit.
   */
  public async reconcileCommittedTaskSha(
    input: ReconcileCommittedTaskShaInput
  ): Promise<CommitTaskChangesResult> {
    if (input.slot.slotId !== this.slotId) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `Bound slot "${input.slot.slotId}" does not match manager slot "${this.slotId}".`,
        { slotId: input.slot.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    if (
      input.slot.lease.taskId !== input.taskId ||
      input.slot.lease.attemptId !== input.attemptId
    ) {
      throw new WorktreeError(
        "WT_STALE_LEASE_FENCING",
        `Slot lease "${input.slot.lease.leaseId}" does not match task/attempt (${input.taskId}/${input.attemptId}).`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const validLease = await this.#leaseGuard.assertLeaseFencingValid(input.slot.lease);
    await this.#assertNoActiveUnity("reconcileCommittedTaskSha");

    const task = await this.#repos.tasks.getTaskById(input.taskId);
    if (task === undefined) {
      throw new WorktreeError("WT_INVALID_INPUT", `Task "${input.taskId}" not found.`, {
        taskId: input.taskId
      });
    }
    if (
      task.specRevisionId !== input.specRevisionId ||
      task.currentState !== "Static Check" ||
      task.staticCheckStatus !== "pass"
    ) {
      throw new WorktreeError(
        "WT_STATIC_CHECK_REQUIRED",
        `Cannot reconcile commit SHA for task "${input.taskKey}": expected state="Static Check" and staticCheckStatus="pass" (found state="${task.currentState}", staticCheckStatus="${task.staticCheckStatus ?? "none"}").`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const latestAttempt = await this.#repos.tasks.getLatestAttemptForTask(input.taskId);
    if (
      latestAttempt === undefined ||
      latestAttempt.id !== input.attemptId ||
      latestAttempt.taskRunId !== input.taskRunId ||
      latestAttempt.state !== "Static Check"
    ) {
      throw new WorktreeError(
        "WT_STATIC_CHECK_REQUIRED",
        `Attempt "${input.attemptId}" is not the latest attempt in "Static Check" for task "${input.taskKey}".`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const headCheck = await this.#inspectHeadCommitForAttempt({
      taskId: input.taskId,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      specRevision: input.specRevision,
      beforeTaskRef: latestAttempt.beforeTaskRef
    });
    if (!headCheck.matches || headCheck.headSha === null) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `Git HEAD (${headCheck.headSha ?? "unknown"}) does not contain verified trailers matching Task-Id "${input.taskId}", Attempt-Id "${input.attemptId}", and Spec-Revision "${input.specRevision}".`,
        {
          slotId: this.slotId,
          worktreePath: this.worktreePath,
          taskId: input.taskId,
          attemptId: input.attemptId
        }
      );
    }

    if (input.expectedCommitSha !== undefined) {
      const expected = assertValidCommitSha(input.expectedCommitSha, "expected_commit_sha");
      if (headCheck.headSha !== expected) {
        throw new WorktreeError(
          "WT_INVALID_INPUT",
          `Git HEAD (${headCheck.headSha}) does not match expected commit SHA (${expected}).`,
          {
            slotId: this.slotId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            commitSha: headCheck.headSha
          }
        );
      }
    }

    const branchRes = await this.#gitOrThrow(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      this.worktreePath
    );
    const branchName = branchRes.stdout.trim();

    if (latestAttempt.commitSha !== null) {
      if (latestAttempt.commitSha.toLowerCase() === headCheck.headSha) {
        return {
          commitSha: headCheck.headSha,
          branchName,
          stagedPaths: [],
          taskId: input.taskId,
          attemptId: input.attemptId
        };
      }
      throw new WorktreeError(
        "WT_DUPLICATE_COMMIT",
        `Attempt "${input.attemptId}" already has persisted commit SHA "${latestAttempt.commitSha}", conflicting with HEAD "${headCheck.headSha}".`,
        {
          slotId: this.slotId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          commitSha: headCheck.headSha
        }
      );
    }

    await this.#db.withTransaction(async (tx) => {
      await tx.query(
        "UPDATE tasks SET latest_commit_sha = $1, updated_at = NOW() WHERE id = $2",
        [headCheck.headSha, input.taskId]
      );
      await tx.query(
        "UPDATE task_runs SET commit_sha = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3",
        [headCheck.headSha, input.taskRunId, input.taskId]
      );
      await tx.query(
        "UPDATE task_attempts SET commit_sha = $1, updated_at = NOW() WHERE id = $2 AND task_id = $3",
        [headCheck.headSha, input.attemptId, input.taskId]
      );
      await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: input.slot.projectId,
          featureRecordId: input.slot.featureRecordId,
          specRevisionId: input.specRevisionId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          eventType: "worktree.task_commit_reconciled",
          actor: input.actor,
          payload: {
            slot_id: this.slotId,
            branch: branchName,
            commit_sha: headCheck.headSha,
            fencing_token: validLease.fencingToken
          }
        },
        tx
      );
    });

    return {
      commitSha: headCheck.headSha,
      branchName,
      stagedPaths: [],
      taskId: input.taskId,
      attemptId: input.attemptId
    };
  }

  async #assertNoActiveGitProcesses(
    operation: string,
    targetPath: string = this.worktreePath
  ): Promise<void> {
    const probe = await this.#gitProcessDetector.findActiveGitProcesses(targetPath);
    if (!probe.probeReliable) {
      throw new WorktreeError(
        "WT_GIT_PROBE_UNCERTAIN",
        `Refusing "${operation}": cannot reliably verify whether git.exe is active for "${targetPath}" (${probe.reason ?? "probe failed"}).`,
        { slotId: this.slotId, worktreePath: targetPath }
      );
    }
    if (probe.activeProcesses.length > 0) {
      const summary = probe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ");
      throw new WorktreeError(
        "WT_GIT_PROCESS_ACTIVE",
        `Refusing "${operation}": active Git process(es) detected for "${targetPath}": ${summary}.`,
        { slotId: this.slotId, worktreePath: targetPath }
      );
    }
  }

  #assertRecoveryDiffsDirExternal(): void {
    const recoveryDir = this.#config.recoveryDiffsDir;
    const canonicalRecoveryDir = canonicalizeExistingAncestorPath(recoveryDir);
    const overlaps = (a: string, b: string): boolean =>
      pathsEqual(a, b) || isSubpath(a, b) || isSubpath(b, a);

    const protectedPaths = [
      this.#config.repoRoot,
      ...[...AUTHORIZED_WORKTREE_SLOT_IDS].map((id) => resolve(this.#config.worktreesRoot, id))
    ];
    for (const protectedPath of protectedPaths) {
      const canonicalProtected = canonicalizeExistingAncestorPath(protectedPath);
      if (
        overlaps(protectedPath, recoveryDir) ||
        overlaps(canonicalProtected, canonicalRecoveryDir) ||
        overlaps(protectedPath, canonicalRecoveryDir) ||
        overlaps(canonicalProtected, recoveryDir)
      ) {
        throw new WorktreeError(
          "WT_RECOVERY_DIR_INSIDE_WORKTREE",
          `Runtime recovery evidence directory "${recoveryDir}" (canonical "${canonicalRecoveryDir}") overlaps protected worktree "${protectedPath}".`,
          { slotId: this.slotId, worktreePath: protectedPath }
        );
      }
    }
  }

  #verifyPersistedFileSha256(filePath: string, expectedSha256: string, label: string): void {
    verifyPersistedFileSha256Strict(filePath, expectedSha256, label, {
      slotId: this.slotId,
      worktreePath: this.worktreePath
    });
  }

  /**
   * Conditional, lossless, task-scoped OFFLINE rollback to `before_task_ref` (F01 hardened):
   * 1. Verifies isolated secondary worktree (never resets primary repository).
   * 2. Requires `confirmNoUserChanges === true` (precondition only; NEVER treated as ownership proof).
   * 3. Refuses while Unity.exe or active/unattributable Git process is running OR any holding lease exists.
   * 4. Enforces strict task scope & creation provenance for EVERY modified tracked file and EVERY
   *    non-ignored untracked file; refuses symlinks/junctions, out-of-scope files, and pre-existing files.
   * 5. Durably persists (`fsync` + SHA-256 readback verified) external tracked `.patch`, FULL raw bytes
   *    of every authorized untracked file, and schemaVersion `"2.0"` restoration manifest BEFORE mutation.
   * 6. Restores tracked files to `before_task_ref` and deletes ONLY exact verified archived untracked files
   *    after re-checking inventory drift (NEVER runs unscoped `git clean -fd`), keeping `Library/` intact.
   */
  public async rollbackFailedTaskToBeforeRef(
    input: RollbackFailedTaskInput
  ): Promise<RollbackFailedTaskResult> {
    if (!input.confirmNoUserChanges) {
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        "Refusing rollback: caller must explicitly confirm no unsaved user changes exist in the isolated slot.",
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const beforeTaskRef = assertValidCommitSha(input.beforeTaskRef, "before_task_ref");

    const registered = await this.#findRegisteredSlotEntry();
    if (registered === undefined || pathsEqual(registered.worktreePath, this.#config.repoRoot)) {
      throw new WorktreeError(
        "WT_NOT_ISOLATED_WORKTREE",
        `Refusing rollback: "${this.worktreePath}" is not a registered isolated secondary worktree.`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }

    // Strict offline guard: never reset while Unity, Git, OR any slot lease is active/recovery-blocked.
    await this.#assertNoActiveUnity("rollbackFailedTaskToBeforeRef");
    await this.#assertNoActiveGitProcesses("rollbackFailedTaskToBeforeRef");
    await this.#assertNoHoldingLeases(input.projectId, "rollbackFailedTaskToBeforeRef");

    // Verify beforeTaskRef resolves to a valid commit in this worktree.
    await this.#gitOrThrow(["rev-parse", "--verify", `${beforeTaskRef}^{commit}`], this.worktreePath);

    // Load persisted task scope (authoritative ceiling) and verify exact task/project/feature/spec identity.
    const taskRecord = await this.#repos.tasks.getTaskById(input.taskId);
    if (
      taskRecord === undefined ||
      taskRecord.projectId !== input.projectId ||
      taskRecord.featureRecordId !== input.featureRecordId ||
      taskRecord.specRevisionId !== input.specRevisionId
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        `Task "${input.taskId}" not found or does not match project/feature/specRevision identity for offline rollback.`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
    const slotLockFile = this.#readLockFile();
    const inventory = await validateRollbackInventoryScopeAndProvenance({
      git: this.#git,
      worktreePath: this.worktreePath,
      slotId: this.slotId,
      beforeTaskRef,
      taskId: input.taskId,
      attemptId: input.attemptId,
      taskScope: taskRecord.scope,
      unityProjectRelativePath: this.#config.unityProjectRelativePath,
      ...(input.taskProvenance !== undefined ? { taskProvenance: input.taskProvenance } : {}),
      slotLockFile,
      controlPlaneBinding: {
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId
      },
      controlPlaneProvenanceMacKey: this.#provenanceMacKey
    });

    // Durably preserve & SHA-256 verify external diff + full untracked contents + manifest BEFORE any mutation!
    const evidence = await captureAndVerifyLosslessRecoveryBundle({
      git: this.#git,
      worktreePath: this.worktreePath,
      slotId: this.slotId,
      recoveryDiffsDir: this.#config.recoveryDiffsDir,
      assertRecoveryDiffsDirExternal: () => this.#assertRecoveryDiffsDirExternal(),
      taskId: input.taskId,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      beforeTaskRef,
      actor: input.actor,
      inventory,
      ...(input.hooks?.beforeEvidenceVerify !== undefined
        ? { beforeEvidenceVerify: input.hooks.beforeEvidenceVerify }
        : {})
    });

    const libraryExistedBefore = existsSync(this.unityLibraryPath);

    if (input.hooks?.beforeCleanup !== undefined) {
      await input.hooks.beforeCleanup();
    }

    // Re-verify untracked inventory did not drift between archive capture and cleanup!
    if (evidence.archivedUntrackedFiles.length > 0) {
      await verifyUntrackedInventoryUnchangedBeforeDelete({
        git: this.#git,
        worktreePath: this.worktreePath,
        slotId: this.slotId,
        archivedUntrackedFiles: evidence.archivedUntrackedFiles
      });
    }

    // Restore verified in-scope tracked files to exact beforeTaskRef.
    if (inventory.hasTrackedChanges) {
      await this.#gitOrThrow(["reset", "--hard", beforeTaskRef], this.worktreePath);
    }

    // Targeted lossless cleanup: unlink ONLY verified archived untracked files (NEVER broad `git clean -fd`).
    let deletedUntrackedPaths: readonly string[] = [];
    if (evidence.archivedUntrackedFiles.length > 0) {
      await verifyUntrackedInventoryUnchangedBeforeDelete({
        git: this.#git,
        worktreePath: this.worktreePath,
        slotId: this.slotId,
        archivedUntrackedFiles: evidence.archivedUntrackedFiles
      });
      deletedUntrackedPaths = await deleteVerifiedUntrackedFilesSafely({
        worktreePath: this.worktreePath,
        slotId: this.slotId,
        archivedUntrackedFiles: evidence.archivedUntrackedFiles
      });
    }

    await executeWithP3I003WindowsRetry(
      () => {
        this.#removeLockFileIfExists();
      },
      { operation: "remove_slot_lockfile_offline_rollback" }
    );

    const unityLibraryPreserved = !libraryExistedBefore || existsSync(this.unityLibraryPath);

    await this.#repos.telemetryLeases.appendAuditEvent({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      eventType: "worktree.rollback_completed",
      actor: input.actor,
      payload: {
        slot_id: this.slotId,
        restored_ref: beforeTaskRef,
        preserved_diff_path: evidence.preservedDiffPath,
        preserved_manifest_path: evidence.preservedManifestPath,
        preserved_bundle_dir: evidence.preservedBundleDir,
        archived_untracked_count: evidence.archivedUntrackedFiles.length,
        deleted_untracked_paths: deletedUntrackedPaths,
        diff_sha256: evidence.diffSha256,
        manifest_sha256: evidence.manifestSha256,
        unity_library_preserved: unityLibraryPreserved
      }
    });

    return {
      slotId: this.slotId,
      worktreePath: this.worktreePath,
      restoredRef: beforeTaskRef,
      preservedDiffPath: evidence.preservedDiffPath,
      preservedManifestPath: evidence.preservedManifestPath,
      preservedBundleDir: evidence.preservedBundleDir,
      diffSha256: evidence.diffSha256,
      manifestSha256: evidence.manifestSha256,
      archivedUntrackedCount: evidence.archivedUntrackedFiles.length,
      deletedUntrackedPaths,
      unityLibraryPreserved
    };
  }

  /**
   * Supervised Fenced Rollback (`P4-T04`, Architecture v1.0 Section 11 + F01/F02/F03 Safety Repairs):
   *
   * - Phase A: Verifies durable task/attempt/ref/lease state, absence of active Unity/Git processes,
   *   strict task-scope & provenance of EVERY tracked and untracked change, and durably archives +
   *   SHA-256 readback-verifies external `.patch` + full untracked file contents + manifest BEFORE mutation.
   * - Phase B: Runs supervised `git reset --hard` (with OS process identity & full descendant-tree
   *   verification) and targeted drift-checked deletion of ONLY exact verified archived untracked files
   *   (NEVER unscoped `git clean -fd`), preserving `Library/` and revalidating fencing at every boundary.
   * - Phase C: After verifying clean worktree, intact evidence, intact `Library/`, and zero active
   *   Unity/Git processes OUTSIDE PostgreSQL, executes ONE single atomic pure-DB transaction in strict
   *   canonical lock order (`T2 -> T3 -> T4a [-> T4b] -> T5 -> T6 -> T7 -> T9`) committing task
   *   resolution, ALL protected-lease releases, and ALL audit events together — or rolling back all of
   *   them together. On ANY uncertainty, reports honest per-lease recovery quarantine dispositions
   *   (`recovery_blocked` only when positively confirmed; otherwise `recovery_unconfirmed`).
   */
  public async rollbackFailedTaskUnderFencedLease(
    input: RollbackFailedTaskUnderFencedLeaseInput
  ): Promise<RollbackFailedTaskUnderFencedLeaseResult> {
    if (input.slot.slotId !== this.slotId) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        `Bound slot "${input.slot.slotId}" does not match manager slot "${this.slotId}".`,
        { slotId: input.slot.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
    if (!input.confirmNoUserChanges) {
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        "Refusing fenced rollback: confirmNoUserChanges=true is required to protect unsaved user edits.",
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
    if (input.slot.lease.taskId !== input.taskId || input.slot.lease.attemptId !== input.attemptId) {
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        `Slot lease "${input.slot.lease.leaseId}" binding (${input.slot.lease.taskId}/${input.slot.lease.attemptId}) does not match rollback target (${input.taskId}/${input.attemptId}).`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const beforeTaskRef = assertValidCommitSha(input.beforeTaskRef, "before_task_ref");

    const protectedLeases: readonly ResourceLeaseToken[] = [
      input.slot.lease,
      ...(input.slot.branchLease !== undefined ? [input.slot.branchLease] : [])
    ].sort((a, b) => (a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0));

    const assertAllProtectedLeasesValid = async (executor?: SqlExecutor): Promise<void> => {
      for (const token of protectedLeases) {
        await this.#leaseManager.assertResourceLeaseFencingValid(token, executor);
      }
    };

    const areAllProtectedLeasesValid = async (): Promise<boolean> => {
      try {
        await assertAllProtectedLeasesValid();
        return true;
      } catch {
        return false;
      }
    };

    const libraryExistedBefore = existsSync(this.unityLibraryPath);
    const supervisedGitOutcomes: SupervisedGitExecResult[] = [];
    let evidence: PersistedRecoveryEvidence | null = null;
    let deletedUntrackedPaths: readonly string[] = [];

    /**
     * Honestly transitions every still-active protected lease to `recovery_blocked` and verifies
     * the resulting durable disposition of EACH lease. NEVER fabricates `leasesBlockedForRecovery: true`
     * when a write throws, returns `undefined`, or observes a non-`recovery_blocked` status!
     */
    const quarantineAndInspectLeases = async (
      errorCode: string,
      reason: string
    ): Promise<{
      readonly allConfirmed: boolean;
      readonly dispositions: readonly ProtectedLeaseDispositionEvidence[];
    }> => {
      const dispositions: ProtectedLeaseDispositionEvidence[] = [];
      for (const token of protectedLeases) {
        try {
          const updated = await this.#leaseManager.markResourceLeaseRecoveryBlocked(
            token,
            `Fenced rollback uncertain/blocked [${errorCode}]: ${reason}`,
            input.actor
          );
          if (
            updated !== undefined &&
            updated.status === "recovery_blocked" &&
            updated.fencingToken === token.fencingToken
          ) {
            dispositions.push({
              leaseId: token.leaseId,
              resourceType: token.resourceType,
              resourceKey: token.resourceKey,
              slotId: token.slotId,
              expectedFencingToken: token.fencingToken,
              observedStatus: "recovery_blocked",
              observedFencingToken: updated.fencingToken,
              confirmedQuarantined: true,
              detail: "Lease positively confirmed recovery_blocked with matching fencing token."
            });
            continue;
          }

          // Inspect durable state if markResourceLeaseRecoveryBlocked returned undefined or different status.
          const current =
            updated ?? (await this.#repos.telemetryLeases.getLeaseById(token.leaseId));
          if (current === undefined) {
            dispositions.push({
              leaseId: token.leaseId,
              resourceType: token.resourceType,
              resourceKey: token.resourceKey,
              slotId: token.slotId,
              expectedFencingToken: token.fencingToken,
              observedStatus: "not_found",
              observedFencingToken: null,
              confirmedQuarantined: false,
              detail: `Lease "${token.leaseId}" was not found when confirming recovery_blocked quarantine.`
            });
          } else {
            const observedStatus: LeaseDispositionStatus =
              current.status === "active" ||
              current.status === "released" ||
              current.status === "expired" ||
              current.status === "recovery_blocked"
                ? current.status
                : "unknown";
            const confirmedQuarantined =
              observedStatus === "recovery_blocked" &&
              current.fencingToken === token.fencingToken;
            dispositions.push({
              leaseId: token.leaseId,
              resourceType: token.resourceType,
              resourceKey: token.resourceKey,
              slotId: token.slotId,
              expectedFencingToken: token.fencingToken,
              observedStatus,
              observedFencingToken: current.fencingToken,
              confirmedQuarantined,
              detail: confirmedQuarantined
                ? "Lease already confirmed recovery_blocked with matching fencing token."
                : `Expected recovery_blocked (token=${token.fencingToken}), observed status="${observedStatus}" (token=${current.fencingToken}).`
            });
          }
        } catch (err) {
          dispositions.push({
            leaseId: token.leaseId,
            resourceType: token.resourceType,
            resourceKey: token.resourceKey,
            slotId: token.slotId,
            expectedFencingToken: token.fencingToken,
            observedStatus: "unknown",
            observedFencingToken: null,
            confirmedQuarantined: false,
            detail: `Failed to quarantine lease "${token.leaseId}": ${err instanceof Error ? err.message : String(err)}`
          });
        }
      }

      const allConfirmed =
        dispositions.length > 0 && dispositions.every((d) => d.confirmedQuarantined);
      return { allConfirmed, dispositions };
    };

    const failClosedToRecoveryBlocked = async (params: {
      readonly errorCode: string;
      readonly reason: string;
      readonly skipResolveTask?: boolean;
      readonly observedTaskState?: TaskState | null;
      readonly commitOutcomeUnknown?: boolean;
    }): Promise<RollbackFailedTaskUnderFencedLeaseResult> => {
      // NEVER release uncertain leases! Quarantine every protected lease and verify actual dispositions.
      const quarantine = await quarantineAndInspectLeases(params.errorCode, params.reason);

      let finalTaskState: TaskState | null =
        params.observedTaskState !== undefined
          ? params.observedTaskState
          : params.commitOutcomeUnknown === true
            ? null
            : "Failed";

      if (input.resolveTask !== undefined && params.skipResolveTask !== true) {
        // Inspect durable DB state first so we NEVER invoke resolveTask a second time on an
        // already-transitioned task!
        let stillFailedInDb = true;
        try {
          const latestTask = await this.#repos.tasks.getTaskById(input.taskId);
          if (latestTask !== undefined) {
            finalTaskState = latestTask.currentState;
            stillFailedInDb = latestTask.currentState === "Failed";
          } else {
            stillFailedInDb = false;
            finalTaskState = null;
          }
        } catch {
          stillFailedInDb = false;
          finalTaskState = null;
        }

        if (stillFailedInDb) {
          try {
            const resolved = await input.resolveTask({
              rollbackClean: false,
              rollbackReason: params.reason,
              preservedDiffPath: evidence?.preservedDiffPath ?? null,
              preservedManifestPath: evidence?.preservedManifestPath ?? null,
              diffSha256: evidence?.diffSha256 ?? null,
              manifestSha256: evidence?.manifestSha256 ?? null
            });
            finalTaskState = resolved.finalTaskState;
          } catch {
            // Preserve honest unconfirmed/blocked status even if task resolution persistence fails.
          }
        }
      }

      const unityLibraryPreserved = !libraryExistedBefore || existsSync(this.unityLibraryPath);

      try {
        await this.#repos.telemetryLeases.appendAuditEvent({
          projectId: input.slot.projectId,
          featureRecordId: input.slot.featureRecordId,
          specRevisionId: input.specRevisionId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          eventType: quarantine.allConfirmed
            ? "worktree.fenced_rollback_blocked"
            : "worktree.fenced_rollback_unconfirmed",
          actor: input.actor,
          payload: {
            slot_id: this.slotId,
            restored_ref: beforeTaskRef,
            error_code: params.errorCode,
            reason: params.reason,
            preserved_diff_path: evidence?.preservedDiffPath ?? null,
            preserved_manifest_path: evidence?.preservedManifestPath ?? null,
            preserved_bundle_dir: evidence?.preservedBundleDir ?? null,
            archived_untracked_count: evidence?.archivedUntrackedFiles.length ?? 0,
            diff_sha256: evidence?.diffSha256 ?? null,
            manifest_sha256: evidence?.manifestSha256 ?? null,
            unity_library_preserved: unityLibraryPreserved,
            recovery_quarantine_confirmed: quarantine.allConfirmed,
            lease_dispositions: quarantine.dispositions,
            supervised_git_outcomes: supervisedGitOutcomes.map((o) => ({
              outcome: o.outcome,
              exit_code: o.exitCode,
              child_pid: o.childPid,
              surviving_descendant_pids: o.survivingDescendantPids ?? [],
              identity_mismatch_detected: o.identityMismatchDetected ?? false,
              termination_requested: o.terminationRequested,
              pid_exit_confirmed: o.pidExitConfirmed,
              uncertain: o.uncertain
            }))
          }
        });
      } catch {
        // Never allow secondary audit errors to trigger lease release or fabricate confirmation.
      }

      return {
        status: quarantine.allConfirmed ? "recovery_blocked" : "recovery_unconfirmed",
        slotId: this.slotId,
        worktreePath: this.worktreePath,
        restoredRef: beforeTaskRef,
        preservedDiffPath: evidence?.preservedDiffPath ?? null,
        preservedManifestPath: evidence?.preservedManifestPath ?? null,
        preservedBundleDir: evidence?.preservedBundleDir ?? null,
        diffSha256: evidence?.diffSha256 ?? null,
        manifestSha256: evidence?.manifestSha256 ?? null,
        archivedUntrackedCount: evidence?.archivedUntrackedFiles.length ?? 0,
        deletedUntrackedPaths,
        unityLibraryPreserved,
        leasesReleased: false,
        leasesBlockedForRecovery: quarantine.allConfirmed,
        recoveryQuarantineConfirmed: quarantine.allConfirmed,
        leaseDispositions: quarantine.dispositions,
        finalTaskState,
        idempotentNoOp: false,
        errorCode: params.errorCode,
        reason: quarantine.allConfirmed
          ? params.reason
          : `${params.reason} | Quarantine unconfirmed for one or more protected leases.`,
        supervisedGitOutcomes
      };
    };

    // Phase A.0 — Inspect durable task & lease state BEFORE failing pre-admission so duplicate
    // post-crash rollbacks converge idempotently or fail closed without stranding active leases!
    const taskRecord = await this.#repos.tasks.getTaskById(input.taskId);
    if (
      taskRecord === undefined ||
      taskRecord.projectId !== input.slot.projectId ||
      taskRecord.featureRecordId !== input.slot.featureRecordId ||
      taskRecord.specRevisionId !== input.specRevisionId
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        `Task "${input.taskId}" not found or does not match project/feature/specRevision identity.`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    if (taskRecord.currentState !== "Failed") {
      // Check whether this is a duplicate retry after a crash/lost response on an already-completed rollback.
      const leaseRecords = await Promise.all(
        protectedLeases.map((token) => this.#repos.telemetryLeases.getLeaseById(token.leaseId))
      );
      const allLeasesAlreadyReleased =
        leaseRecords.length > 0 &&
        leaseRecords.every(
          (rec, idx) =>
            rec !== undefined &&
            rec.status === "released" &&
            rec.fencingToken === protectedLeases[idx]!.fencingToken
        );
      const anyLeaseStillActive = leaseRecords.some((rec) => rec?.status === "active");

      if (
        (taskRecord.currentState === "Ready" || taskRecord.currentState === "Blocked") &&
        allLeasesAlreadyReleased
      ) {
        // Verify worktree is actually clean at beforeTaskRef without running destructive Git!
        const headCheck = await this.#git.exec(["rev-parse", "HEAD"], this.worktreePath);
        const statusCheck = await this.#git.exec(
          ["status", "--porcelain", "-z", "--untracked-files=all"],
          this.worktreePath
        );
        const cleanAtRef =
          headCheck.exitCode === 0 &&
          headCheck.stdout.trim().toLowerCase() === beforeTaskRef &&
          statusCheck.exitCode === 0 &&
          parseGitStatusPorcelainZ(statusCheck.stdout).clean;

        if (cleanAtRef) {
          const unityLibraryPreserved = !libraryExistedBefore || existsSync(this.unityLibraryPath);
          return {
            status: "rolled_back_clean",
            slotId: this.slotId,
            worktreePath: this.worktreePath,
            restoredRef: beforeTaskRef,
            preservedDiffPath: null,
            preservedManifestPath: null,
            preservedBundleDir: null,
            diffSha256: null,
            manifestSha256: null,
            archivedUntrackedCount: 0,
            deletedUntrackedPaths: [],
            unityLibraryPreserved,
            leasesReleased: true,
            leasesBlockedForRecovery: false,
            recoveryQuarantineConfirmed: false,
            leaseDispositions: protectedLeases.map((token, idx) => ({
              leaseId: token.leaseId,
              resourceType: token.resourceType,
              resourceKey: token.resourceKey,
              slotId: token.slotId,
              expectedFencingToken: token.fencingToken,
              observedStatus: "released",
              observedFencingToken: leaseRecords[idx]?.fencingToken ?? token.fencingToken,
              confirmedQuarantined: false,
              detail: "Already released in prior committed Phase C transaction."
            })),
            finalTaskState: taskRecord.currentState,
            idempotentNoOp: true,
            errorCode: null,
            reason: `Duplicate rollback converged idempotently: task "${input.taskKey}" is already "${taskRecord.currentState}", all protected leases are released, and worktree is clean at ${beforeTaskRef}.`,
            supervisedGitOutcomes: []
          };
        }
      }

      if (anyLeaseStillActive) {
        return await failClosedToRecoveryBlocked({
          errorCode: "WT_ROLLBACK_PRECONDITION_FAILED",
          reason: `Duplicate or post-crash rollback found task "${input.taskKey}" in state "${taskRecord.currentState}" (expected "Failed") while protected lease(s) remained active; quarantining leases without repeating destructive Git.`,
          skipResolveTask: true,
          observedTaskState: taskRecord.currentState
        });
      }

      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        `Fenced rollback requires task "${input.taskKey}" in lawful state "Failed" (found "${taskRecord.currentState}").`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    // Phase A.1 — Fail closed BEFORE any work if leases are already stale/expired.
    await assertAllProtectedLeasesValid();

    // Phase A.2 — Verify exact attempt identity and isolated secondary worktree registration.
    const attemptRecord = await this.#repos.tasks.getAttemptById(input.attemptId);
    if (
      attemptRecord === undefined ||
      attemptRecord.taskId !== input.taskId ||
      attemptRecord.specRevisionId !== input.specRevisionId
    ) {
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        `Attempt "${input.attemptId}" does not match task "${input.taskId}" / specRevision "${input.specRevisionId}".`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const registered = await this.#findRegisteredSlotEntry();
    if (registered === undefined || pathsEqual(registered.worktreePath, this.#config.repoRoot)) {
      throw new WorktreeError(
        "WT_NOT_ISOLATED_WORKTREE",
        `Refusing fenced rollback: "${this.worktreePath}" is not a registered isolated secondary worktree.`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }

    const isAbortSignaled = (): boolean => input.abortSignal?.aborted === true;

    const canRetryFsSafely = async (): Promise<{ readonly allowed: boolean; readonly reason?: string }> => {
      if (isAbortSignaled()) {
        return { allowed: false, reason: "AbortSignal aborted" };
      }
      if (!(await areAllProtectedLeasesValid())) {
        return { allowed: false, reason: "Protected lease fencing lost" };
      }
      const unityProbe = await this.#unityDetector.findActiveUnityProcesses(this.worktreePath);
      if (!unityProbe.probeReliable || unityProbe.activeProcesses.length > 0) {
        return { allowed: false, reason: "Active or unverified Unity process" };
      }
      const gitProbe = await this.#gitProcessDetector.findActiveGitProcesses(this.worktreePath);
      if (!gitProbe.probeReliable || gitProbe.activeProcesses.length > 0) {
        return { allowed: false, reason: "Active or unverified Git process" };
      }
      return { allowed: true };
    };

    try {
      // Phase A.3 — Verify absence of active Unity/Git processes, abort status, and beforeTaskRef.
      if (isAbortSignaled()) {
        return await failClosedToRecoveryBlocked({
          errorCode: "WT_GIT_PROCESS_UNCERTAIN",
          reason: "AbortSignal was already aborted before Phase A rollback checks."
        });
      }
      await this.#assertNoActiveUnity("rollbackFailedTaskUnderFencedLease");
      await this.#assertNoActiveGitProcesses("rollbackFailedTaskUnderFencedLease");
      await this.#gitOrThrow(["rev-parse", "--verify", `${beforeTaskRef}^{commit}`], this.worktreePath);

      // Phase A.4 — Enforce strict F01 + REAUDIT-F01-01 scope & Control-Plane provenance on ALL tracked & untracked changes!
      const slotLockFile = this.#readLockFile();
      const inventory = await validateRollbackInventoryScopeAndProvenance({
        git: this.#git,
        worktreePath: this.worktreePath,
        slotId: this.slotId,
        beforeTaskRef,
        taskId: input.taskId,
        attemptId: input.attemptId,
        taskScope: taskRecord.scope,
        unityProjectRelativePath: this.#config.unityProjectRelativePath,
        ...(input.taskProvenance !== undefined ? { taskProvenance: input.taskProvenance } : {}),
        slotLockFile,
        controlPlaneBinding: {
          projectId: input.slot.projectId,
          featureRecordId: input.slot.featureRecordId,
          specRevisionId: input.specRevisionId,
          leaseId: input.slot.lease.leaseId,
          holderId: input.slot.lease.holderId,
          fencingToken: input.slot.lease.fencingToken
        },
        controlPlaneProvenanceMacKey: this.#provenanceMacKey
      });

      // Phase A.5 — Durably capture & SHA-256 verify external `.recovery-diffs/` lossless bundle BEFORE any mutation!
      evidence = await captureAndVerifyLosslessRecoveryBundle({
        git: this.#git,
        worktreePath: this.worktreePath,
        slotId: this.slotId,
        recoveryDiffsDir: this.#config.recoveryDiffsDir,
        assertRecoveryDiffsDirExternal: () => this.#assertRecoveryDiffsDirExternal(),
        taskId: input.taskId,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        beforeTaskRef,
        actor: input.actor,
        fencingToken: input.slot.lease.fencingToken,
        inventory,
        canRetryFs: canRetryFsSafely,
        ...(input.hooks?.beforeEvidenceVerify !== undefined
          ? { beforeEvidenceVerify: input.hooks.beforeEvidenceVerify }
          : {})
      });

      // Re-verify protected lease fencing before Phase B destructive commands.
      await assertAllProtectedLeasesValid();

      // Phase B — Idempotent check: already clean at exact beforeTaskRef?
      const alreadyCleanAtRef =
        !inventory.hasTrackedChanges && inventory.untrackedTargets.length === 0;

      if (!alreadyCleanAtRef) {
        if (input.hooks?.beforeReset !== undefined) {
          await input.hooks.beforeReset();
        }
        if (isAbortSignaled()) {
          return await failClosedToRecoveryBlocked({
            errorCode: "WT_GIT_PROCESS_UNCERTAIN",
            reason: "AbortSignal triggered before git reset --hard; refusing to start destructive reset."
          });
        }
        await assertAllProtectedLeasesValid();

        // Phase B.1 — Supervised `git reset --hard <beforeTaskRef>` (only if tracked files / HEAD changed).
        if (inventory.hasTrackedChanges) {
          const resetResult = await this.#supervisedGit.execSupervised({
            args: ["reset", "--hard", beforeTaskRef],
            cwd: this.worktreePath,
            ...(input.gitTimeoutMs !== undefined ? { timeoutMs: input.gitTimeoutMs } : {}),
            ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {}),
            ...(input.leaseCheckIntervalMs !== undefined
              ? { leaseCheckIntervalMs: input.leaseCheckIntervalMs }
              : {}),
            verifyLeaseStillValid: areAllProtectedLeasesValid
          });
          supervisedGitOutcomes.push(resetResult);

          if (resetResult.outcome !== "completed" || resetResult.uncertain || !resetResult.pidExitConfirmed) {
            return await failClosedToRecoveryBlocked({
              errorCode:
                resetResult.outcome === "lease_expired"
                  ? "SCH_LEASE_EXPIRED"
                  : resetResult.outcome === "timeout"
                    ? "WT_GIT_PROCESS_TIMEOUT"
                    : resetResult.uncertain
                      ? "WT_GIT_PROCESS_UNCERTAIN"
                      : "WT_GIT_COMMAND_FAILED",
              reason: `Supervised git reset --hard failed (${resetResult.outcome}): ${resetResult.reason}`
            });
          }
        }

        // Between-command boundary: re-check hooks, abort, fencing, and Unity/Git liveness BEFORE untracked deletion!
        if (input.hooks?.betweenResetAndClean !== undefined) {
          await input.hooks.betweenResetAndClean();
        }
        if (isAbortSignaled()) {
          return await failClosedToRecoveryBlocked({
            errorCode: "WT_GIT_PROCESS_UNCERTAIN",
            reason: "AbortSignal triggered between git reset and untracked cleanup; untracked cleanup was not started."
          });
        }
        await assertAllProtectedLeasesValid();
        await this.#assertNoActiveUnity("rollbackFailedTaskUnderFencedLease.preClean");
        await this.#assertNoActiveGitProcesses("rollbackFailedTaskUnderFencedLease.preClean");

        // Phase B.2 — Targeted, drift-checked lossless deletion of ONLY verified archived untracked files!
        if (evidence.archivedUntrackedFiles.length > 0) {
          if (input.hooks?.beforeUntrackedDelete !== undefined) {
            await input.hooks.beforeUntrackedDelete();
          }
          if (isAbortSignaled()) {
            return await failClosedToRecoveryBlocked({
              errorCode: "WT_GIT_PROCESS_UNCERTAIN",
              reason: "AbortSignal triggered before verified untracked file deletion."
            });
          }
          await assertAllProtectedLeasesValid();

          // Re-verify live untracked inventory & SHA-256 match archived bundle 1-for-1!
          await verifyUntrackedInventoryUnchangedBeforeDelete({
            git: this.#git,
            worktreePath: this.worktreePath,
            slotId: this.slotId,
            archivedUntrackedFiles: evidence.archivedUntrackedFiles
          });

          deletedUntrackedPaths = await deleteVerifiedUntrackedFilesSafely({
            worktreePath: this.worktreePath,
            slotId: this.slotId,
            archivedUntrackedFiles: evidence.archivedUntrackedFiles,
            canRetryFs: canRetryFsSafely
          });
        }
      }

      // Phase C (Pre-TX External Verification — strictly zero DB locks held during Git/FS!)
      if (input.hooks?.afterCleanBeforeResolve !== undefined) {
        await input.hooks.afterCleanBeforeResolve();
      }

      await assertAllProtectedLeasesValid();
      await this.#assertNoActiveUnity("rollbackFailedTaskUnderFencedLease.postClean");
      await this.#assertNoActiveGitProcesses("rollbackFailedTaskUnderFencedLease.postClean");

      const postHeadRes = await this.#gitOrThrow(["rev-parse", "HEAD"], this.worktreePath);
      const postHeadSha = assertValidCommitSha(postHeadRes.stdout, "post_rollback_head");
      if (postHeadSha !== beforeTaskRef) {
        return await failClosedToRecoveryBlocked({
          errorCode: "WT_GIT_PROCESS_UNCERTAIN",
          reason: `Post-rollback HEAD (${postHeadSha}) does not match expected beforeTaskRef (${beforeTaskRef}).`
        });
      }

      const postStatusRes = await this.#gitOrThrow(
        ["status", "--porcelain", "-z", "--untracked-files=all"],
        this.worktreePath
      );
      const postStatus = parseGitStatusPorcelainZ(postStatusRes.stdout);
      if (!postStatus.clean) {
        return await failClosedToRecoveryBlocked({
          errorCode: "WT_DIRTY_WORKING_TREE",
          reason: "Worktree remained dirty after supervised scoped rollback cleanup."
        });
      }

      // Verify external recovery bundle (patch + manifest + EVERY archived untracked file) survived intact!
      this.#verifyPersistedFileSha256(
        evidence.preservedDiffPath,
        evidence.diffSha256,
        "post-clean recovery diff patch"
      );
      this.#verifyPersistedFileSha256(
        evidence.preservedManifestPath,
        evidence.manifestSha256,
        "post-clean recovery manifest"
      );
      for (const archived of evidence.archivedUntrackedFiles) {
        this.#verifyPersistedFileSha256(
          archived.archiveFilePath,
          archived.sha256,
          `post-clean archived untracked file "${archived.repoRelativePath}"`
        );
      }

      const unityLibraryPreserved = !libraryExistedBefore || existsSync(this.unityLibraryPath);
      if (!unityLibraryPreserved) {
        return await failClosedToRecoveryBlocked({
          errorCode: "WT_ROLLBACK_PRECONDITION_FAILED",
          reason: `Unity Library/ directory "${this.unityLibraryPath}" did not survive rollback.`
        });
      }

      await executeWithP3I003WindowsRetry(
        () => {
          this.#removeLockFileIfExists();
        },
        {
          operation: "remove_slot_lockfile_fenced_rollback",
          canRetryBeforeAttempt: canRetryFsSafely
        }
      );

      // Phase C (Single Atomic Pure-DB Transaction — strict ascending T2 -> T3 -> T4a [-> T4b] -> T5 -> T6 -> T7 -> T9!)
      // ZERO Git or filesystem I/O inside this transaction!
      let finalTaskState: TaskState | null = taskRecord.currentState;
      let releasedLeaseDispositions: ProtectedLeaseDispositionEvidence[] = [];
      try {
        const phaseCResult = await runPureDbTransaction(
          this.#db,
          async (tx) => {
            const deferredAudits: AppendAuditEventInput[] = [];
            let resolvedState: TaskState | null = taskRecord.currentState;

            // 1. Canonical Tier 2 -> Tier 3 -> Tier 4a [-> Tier 4b] -> Tier 5 -> Tier 6:
            //    Prepare lawful task resolution inside this exact transaction (NO early commit, NO T9 before T7!).
            if (input.resolveTask !== undefined) {
              const resolved = await input.resolveTask({
                rollbackClean: true,
                rollbackReason: alreadyCleanAtRef
                  ? `Worktree already clean at ${beforeTaskRef} (idempotent recovery).`
                  : `Supervised fenced rollback restored clean worktree to ${beforeTaskRef}.`,
                preservedDiffPath: evidence!.preservedDiffPath,
                preservedManifestPath: evidence!.preservedManifestPath,
                diffSha256: evidence!.diffSha256,
                manifestSha256: evidence!.manifestSha256,
                tx,
                deferAuditEvent: true
              });
              resolvedState = resolved.finalTaskState;
              if (resolved.deferredAuditEvents !== undefined) {
                deferredAudits.push(...resolved.deferredAuditEvents);
              }
            } else {
              await lockFeatureGovernanceRowsForShare(tx, {
                projectId: input.slot.projectId,
                featureRecordId: input.slot.featureRecordId,
                specRevisionId: input.specRevisionId,
                ...(input.tier4bLockHook !== undefined
                  ? { tier4bLockHook: input.tier4bLockHook }
                  : {})
              });
              await tx.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [input.taskId]);
            }

            if (input.hooks?.afterResolveBeforeLeaseRelease !== undefined) {
              await input.hooks.afterResolveBeforeLeaseRelease(tx);
            }

            // 2. Canonical Tier 7: verify ALL protected leases in deterministic leaseId ASC order!
            //    If ANY lease expired or its fencing token changed, throwing rolls back T5/T6!
            await assertAllProtectedLeasesValid(tx);

            // 3. Canonical Tier 7: release ALL protected leases atomically inside this SAME transaction!
            //    If releasing protectedLeases[1] fails, protectedLeases[0] AND T5/T6 roll back together!
            const atomicRelease = await this.#leaseManager.releaseMultipleResourceLeasesAtomically(
              protectedLeases,
              input.actor,
              tx,
              { deferAuditEvent: true }
            );

            // 4. Canonical Tier 9: append ALL audit events strictly AFTER all T5/T6/T7 mutations succeed!
            if (input.hooks?.beforePhaseCAudit !== undefined) {
              await input.hooks.beforePhaseCAudit(tx);
            }

            for (const deferredAudit of deferredAudits) {
              await this.#repos.telemetryLeases.appendAuditEvent(deferredAudit, tx);
            }

            await this.#repos.telemetryLeases.appendAuditEvent(
              {
                projectId: input.slot.projectId,
                featureRecordId: input.slot.featureRecordId,
                specRevisionId: input.specRevisionId,
                taskId: input.taskId,
                attemptId: input.attemptId,
                eventType: "worktree.fenced_rollback_completed",
                actor: input.actor,
                payload: {
                  slot_id: this.slotId,
                  restored_ref: beforeTaskRef,
                  idempotent_no_op: alreadyCleanAtRef,
                  preserved_diff_path: evidence!.preservedDiffPath,
                  preserved_manifest_path: evidence!.preservedManifestPath,
                  preserved_bundle_dir: evidence!.preservedBundleDir,
                  archived_untracked_count: evidence!.archivedUntrackedFiles.length,
                  deleted_untracked_paths: deletedUntrackedPaths,
                  diff_sha256: evidence!.diffSha256,
                  manifest_sha256: evidence!.manifestSha256,
                  unity_library_preserved: unityLibraryPreserved,
                  final_task_state: resolvedState
                }
              },
              tx
            );

            for (const leaseAudit of atomicRelease.deferredAuditEvents) {
              await this.#repos.telemetryLeases.appendAuditEvent(leaseAudit, tx);
            }

            const dispositions: ProtectedLeaseDispositionEvidence[] = atomicRelease.releases.map(
              (rel) => ({
                leaseId: rel.lease.id,
                resourceType: rel.lease.resourceType,
                resourceKey: rel.lease.resourceKey,
                slotId: rel.lease.slotId,
                expectedFencingToken: rel.lease.fencingToken,
                observedStatus: "released",
                observedFencingToken: rel.lease.fencingToken,
                confirmedQuarantined: false,
                detail: rel.alreadyReleased
                  ? "Lease was already released."
                  : "Lease released atomically in Phase C transaction."
              })
            );

            return { resolvedState, dispositions };
          },
          { operation: "rollbackFailedTaskUnderFencedLease.phaseC", retryOnLockFailure: true }
        );
        finalTaskState = phaseCResult.resolvedState;
        releasedLeaseDispositions = phaseCResult.dispositions;
      } catch (phaseCErr) {
        // Phase C failed or commit acknowledgment was lost. NEVER repeat destructive Git!
        // Inspect durable DB state before taking fail-closed recovery action.
        const errCode =
          phaseCErr instanceof Error &&
          "code" in phaseCErr &&
          typeof (phaseCErr as { code?: unknown }).code === "string"
            ? (phaseCErr as { code: string }).code
            : "WF_STALE_STATE";
        const errMsg = phaseCErr instanceof Error ? phaseCErr.message : String(phaseCErr);

        try {
          const durableTask = await this.#repos.tasks.getTaskById(input.taskId);
          const durableLeases = await Promise.all(
            protectedLeases.map((token) => this.#repos.telemetryLeases.getLeaseById(token.leaseId))
          );
          const allAlreadyReleased =
            durableLeases.length > 0 &&
            durableLeases.every(
              (rec, idx) =>
                rec !== undefined &&
                rec.status === "released" &&
                rec.fencingToken === protectedLeases[idx]!.fencingToken
            );
          if (
            durableTask !== undefined &&
            (durableTask.currentState === "Ready" || durableTask.currentState === "Blocked") &&
            allAlreadyReleased
          ) {
            // Commit actually succeeded before the error/disconnect -> converge idempotently!
            return {
              status: "rolled_back_clean",
              slotId: this.slotId,
              worktreePath: this.worktreePath,
              restoredRef: beforeTaskRef,
              preservedDiffPath: evidence.preservedDiffPath,
              preservedManifestPath: evidence.preservedManifestPath,
              preservedBundleDir: evidence.preservedBundleDir,
              diffSha256: evidence.diffSha256,
              manifestSha256: evidence.manifestSha256,
              archivedUntrackedCount: evidence.archivedUntrackedFiles.length,
              deletedUntrackedPaths,
              unityLibraryPreserved,
              leasesReleased: true,
              leasesBlockedForRecovery: false,
              recoveryQuarantineConfirmed: false,
              leaseDispositions: protectedLeases.map((token, idx) => ({
                leaseId: token.leaseId,
                resourceType: token.resourceType,
                resourceKey: token.resourceKey,
                slotId: token.slotId,
                expectedFencingToken: token.fencingToken,
                observedStatus: "released",
                observedFencingToken: durableLeases[idx]?.fencingToken ?? token.fencingToken,
                confirmedQuarantined: false,
                detail: "Verified released in durable DB after Phase C commit-ack uncertainty."
              })),
              finalTaskState: durableTask.currentState,
              idempotentNoOp: true,
              errorCode: null,
              reason: `Phase C commit confirmed durably after response error (${errMsg}); converged idempotently.`,
              supervisedGitOutcomes
            };
          }

          return await failClosedToRecoveryBlocked({
            errorCode: errCode,
            reason: `Atomic Phase C persistence failed after rollback: ${errMsg}`,
            skipResolveTask: true,
            observedTaskState: durableTask?.currentState ?? null
          });
        } catch {
          // DB completely unreachable -> commit result unknown; report honest unconfirmed outcome!
          return await failClosedToRecoveryBlocked({
            errorCode: errCode,
            reason: `Atomic Phase C commit result unknown (DB unreachable during post-error verification): ${errMsg}`,
            skipResolveTask: true,
            commitOutcomeUnknown: true
          });
        }
      }

      return {
        status: "rolled_back_clean",
        slotId: this.slotId,
        worktreePath: this.worktreePath,
        restoredRef: beforeTaskRef,
        preservedDiffPath: evidence.preservedDiffPath,
        preservedManifestPath: evidence.preservedManifestPath,
        preservedBundleDir: evidence.preservedBundleDir,
        diffSha256: evidence.diffSha256,
        manifestSha256: evidence.manifestSha256,
        archivedUntrackedCount: evidence.archivedUntrackedFiles.length,
        deletedUntrackedPaths,
        unityLibraryPreserved,
        leasesReleased: true,
        leasesBlockedForRecovery: false,
        recoveryQuarantineConfirmed: false,
        leaseDispositions: releasedLeaseDispositions,
        finalTaskState,
        idempotentNoOp: alreadyCleanAtRef,
        errorCode: null,
        reason: alreadyCleanAtRef
          ? `Worktree already clean at ${beforeTaskRef}; verified evidence and released protected lease(s) atomically.`
          : `Supervised scoped rollback restored clean worktree to ${beforeTaskRef} and committed atomic Phase C resolution + lease release.`,
        supervisedGitOutcomes
      };
    } catch (error) {
      const code =
        error instanceof WorktreeError || error instanceof SchedulerError
          ? error.code
          : "WT_GIT_PROCESS_UNCERTAIN";
      const message = error instanceof Error ? error.message : String(error);
      return await failClosedToRecoveryBlocked({
        errorCode: code,
        reason: message
      });
    }
  }

  /**
   * Option A feature merge into base branch:
   * - Requires explicit human milestone/feature approval verified via P0-05
   *   `WorkflowEngine.checkFeatureCompletionEligibility`.
   * - Refuses while dirty, active Unity, or active/recovery-blocked lease exists.
   * - Never force-merges; on conflict aborts cleanly and returns status="blocked" for manual resolution.
   */
  public async mergeFeatureBranchIntoBase(
    input: MergeFeatureBranchInput
  ): Promise<MergeFeatureBranchResult> {
    const featureBranch = resolveFeatureBranchName(
      input.featureId,
      this.#config.featureBranchPattern
    );
    const featureBranchLeaseKey = formatFeatureBranchLeaseKey(
      input.projectId,
      input.featureRecordId
    );
    const useFencedBranchLease = input.acquireFeatureBranchLease === true;
    const requireVerifiedBaseline = input.requireVerifiedBaseline === true;

    let branchLeaseToken: ResourceLeaseToken | null = null;
    let gitMergeCommittedSha: string | null = null;

    const assertNonQuarantinedBaseline = async (tx?: SqlExecutor): Promise<void> => {
      if (!requireVerifiedBaseline) {
        return;
      }
      if (this.#repos.sourceBaselines === undefined) {
        throw new WorktreeError(
          "WT_MERGE_APPROVAL_REQUIRED",
          "Cannot verify A2 source baseline for feature merge: SourceBaselineRepository is unavailable.",
          { slotId: this.slotId, branch: featureBranch }
        );
      }
      const baseline = await this.#repos.sourceBaselines.getVerifiedSourceBaselineByRevision(
        input.specRevisionId,
        tx
      );
      if (baseline === undefined) {
        throw new WorktreeError(
          "WT_MERGE_APPROVAL_REQUIRED",
          `Cannot merge feature "${input.featureId}": no human-verified A2 source baseline exists for spec revision "${input.expectedSpecRevision}".`,
          { slotId: this.slotId, branch: featureBranch }
        );
      }
      if (
        baseline.specRevision !== input.expectedSpecRevision ||
        baseline.snapshotHash !== input.expectedSnapshotHash ||
        baseline.featureBranch !== featureBranch
      ) {
        throw new WorktreeError(
          "WT_MERGE_APPROVAL_REQUIRED",
          `Cannot merge feature "${input.featureId}": verified source baseline "${baseline.id}" identity mismatches active revision/branch.`,
          { slotId: this.slotId, branch: featureBranch }
        );
      }
      const quarantines = await this.#repos.sourceBaselines.listQuarantineEventsForRevision(
        input.specRevisionId,
        tx
      );
      const activeQuarantine = quarantines.find((q) => q.baselineId === baseline.id);
      if (activeQuarantine !== undefined) {
        throw new WorktreeError(
          "WT_MERGE_APPROVAL_REQUIRED",
          `Cannot merge feature "${input.featureId}": source baseline "${baseline.id}" is quarantined (${activeQuarantine.reason}).`,
          { slotId: this.slotId, branch: featureBranch }
        );
      }
    };

    try {
      // Phase 1: Acquire continuous fenced `feature_branch` lease (when enabled) + verify Model A
      // completion eligibility, non-quarantined A2 baseline, liveness, and clean worktrees.
      if (useFencedBranchLease) {
        const acquiredLease = await this.#leaseManager.acquireResourceLease({
          projectId: input.projectId,
          resourceType: "feature_branch",
          resourceKey: featureBranchLeaseKey,
          slotId: "feature-branch",
          holderId:
            input.holderId ??
            `feature-merge-${input.featureId}-${process.pid}-${Date.now()}`,
          actor: input.actor,
          ttlMs: 5 * 60 * 1000,
          ownerPid: process.pid,
          ownerHostname: hostname(),
          taskId: null,
          attemptId: null
        });
        branchLeaseToken = toResourceLeaseToken(acquiredLease);
      }

      const eligibility = await this.#workflow.checkFeatureCompletionEligibility({
        expectedProjectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash
      });

      if (!eligibility.eligibleForCompletion) {
        throw new WorktreeError(
          "WT_MERGE_APPROVAL_REQUIRED",
          `Cannot merge feature "${input.featureId}" into "${this.#config.baseBranch}" before human milestone/feature approval: ${eligibility.blockingReasons.join("; ")}`,
          { slotId: this.slotId, branch: this.#config.baseBranch }
        );
      }

      await assertNonQuarantinedBaseline();
      await this.#assertNoActiveUnity("mergeFeatureBranchIntoBase", this.worktreePath);
      await this.#assertNoActiveUnity("mergeFeatureBranchIntoBase", this.#config.repoRoot);
      await this.#assertNoHoldingLeases(input.projectId, "mergeFeatureBranchIntoBase");
      await this.#assertCleanWorktree("mergeFeatureBranchIntoBase");

      // Ensure primary repository checkout is clean before merging into baseBranch.
      const primaryStatus = await this.#gitOrThrow(
        ["status", "--porcelain", "-z", "--untracked-files=all"],
        this.#config.repoRoot
      );
      if (!parseGitStatusPorcelainZ(primaryStatus.stdout).clean) {
        throw new WorktreeError(
          "WT_DIRTY_WORKING_TREE",
          `Refusing feature merge: primary repository "${this.#config.repoRoot}" has uncommitted changes.`,
          { branch: this.#config.baseBranch }
        );
      }

      // Phase 2: Supervised Git merge strictly OUTSIDE any PostgreSQL transaction.
      await this.#gitOrThrow(["switch", this.#config.baseBranch], this.#config.repoRoot);
      const mergeRes = await this.#git.exec(
        [
          "merge",
          "--no-ff",
          "-m",
          `merge(${input.featureId}): approved feature revision ${input.expectedSpecRevision}`,
          featureBranch
        ],
        this.#config.repoRoot
      );

      if (mergeRes.exitCode !== 0) {
        const conflictStatus = await this.#git.exec(
          ["diff", "--name-only", "--diff-filter=U", "-z"],
          this.#config.repoRoot
        );
        const conflictedFiles = parseGitNullPaths(conflictStatus.stdout);

        await this.#git.exec(["merge", "--abort"], this.#config.repoRoot);

        const reason =
          conflictedFiles.length > 0
            ? `Merge conflict merging "${featureBranch}" into "${this.#config.baseBranch}" (${conflictedFiles.join(", ")}); merge aborted for manual resolution.`
            : `Merge of "${featureBranch}" into "${this.#config.baseBranch}" failed (exit ${mergeRes.exitCode}); aborted for manual resolution.`;

        await this.#repos.telemetryLeases.appendAuditEvent({
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          eventType: "worktree.merge_conflict_blocked",
          actor: input.actor,
          payload: {
            base_branch: this.#config.baseBranch,
            feature_branch: featureBranch,
            conflicted_files: conflictedFiles,
            reason
          }
        });

        if (branchLeaseToken !== null) {
          await this.#leaseManager.releaseResourceLease(branchLeaseToken, input.actor);
          branchLeaseToken = null;
        }

        return {
          status: "blocked",
          baseBranch: this.#config.baseBranch,
          featureBranch,
          reason,
          conflictedFiles
        };
      }

      const headRes = await this.#gitOrThrow(["rev-parse", "HEAD"], this.#config.repoRoot);
      const mergeCommitSha = assertValidCommitSha(headRes.stdout, "merge_commit_sha");
      gitMergeCommittedSha = mergeCommitSha;

      if (input.beforePhaseCHook !== undefined) {
        await input.beforePhaseCHook({ mergeCommitSha });
      }

      // Phase 3 (Post-Operation Locked Revalidation, P4-T02 + P4-T14):
      // Re-lock T2..T4b..T5 FOR SHARE, verify lease fencing, revalidate non-quarantined A2 baseline
      // and Model A + F03 active revision eligibility inside one short DB transaction BEFORE
      // persisting `worktree.feature_merged` (zero PG tx was held during Git!).
      await runPureDbTransaction(
        this.#db,
        async (tx) => {
          await lockFeatureGovernanceRowsForShare(tx, {
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            specRevisionId: input.specRevisionId,
            ...(requireVerifiedBaseline && this.#repos.sourceBaselines !== undefined
              ? { tier4bLockHook: this.#repos.sourceBaselines.createTier4bLockHook() }
              : {})
          });
          await tx.query(
            "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
            [input.specRevisionId]
          );

          await assertNonQuarantinedBaseline(tx);

          const postMergeEligibility = await this.#workflow.checkFeatureCompletionEligibility(
            {
              expectedProjectId: input.projectId,
              featureRecordId: input.featureRecordId,
              specRevisionId: input.specRevisionId,
              expectedSpecRevision: input.expectedSpecRevision,
              expectedSnapshotHash: input.expectedSnapshotHash
            },
            tx
          );
          if (!postMergeEligibility.eligibleForCompletion) {
            throw new WorktreeError(
              "WT_MERGE_APPROVAL_REQUIRED",
              `Post-merge locked revalidation failed for feature "${input.featureId}" (merge commit ${mergeCommitSha} was created locally; PostgreSQL rollback did NOT undo Git/filesystem changes — operator inspection required): ${postMergeEligibility.blockingReasons.join("; ")}`,
              { slotId: this.slotId, branch: this.#config.baseBranch, commitSha: mergeCommitSha }
            );
          }

          if (branchLeaseToken !== null) {
            await this.#leaseManager.assertResourceLeaseFencingValid(branchLeaseToken, tx);
          }

          await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: input.projectId,
              featureRecordId: input.featureRecordId,
              specRevisionId: input.specRevisionId,
              eventType: "worktree.feature_merged",
              actor: input.actor,
              payload: {
                base_branch: this.#config.baseBranch,
                feature_branch: featureBranch,
                merge_commit_sha: mergeCommitSha,
                fencing_token: branchLeaseToken?.fencingToken ?? null,
                baseline_verified_enforced: requireVerifiedBaseline
              }
            },
            tx
          );
        },
        { operation: "mergeFeatureBranchIntoBase.phaseC", retryOnLockFailure: true }
      );

      if (branchLeaseToken !== null) {
        await this.#leaseManager.releaseResourceLease(branchLeaseToken, input.actor);
        branchLeaseToken = null;
      }

      return {
        status: "merged",
        baseBranch: this.#config.baseBranch,
        featureBranch,
        mergeCommitSha
      };
    } catch (error) {
      if (branchLeaseToken !== null) {
        if (gitMergeCommittedSha !== null) {
          // Git HEAD already moved before Phase 3 failed (e.g. mid-merge quarantine): NEVER release
          // the lease blindly and NEVER pretend DB rollback undid Git/FS state; retain `recovery_blocked`.
          try {
            await this.#leaseManager.markResourceLeaseRecoveryBlocked(
              branchLeaseToken,
              `Post-merge revalidation failed after local Git merge commit ${gitMergeCommittedSha} (DB rollback did NOT undo Git/filesystem changes): ${error instanceof Error ? error.message : String(error)}`,
              input.actor
            );
          } catch {
            // Preserve original error
          }
          if (error instanceof WorktreeError && !error.message.includes("did NOT undo Git/filesystem")) {
            throw new WorktreeError(
              error.code,
              `${error.message} | Local Git merge commit ${gitMergeCommittedSha} already exists on "${this.#config.baseBranch}"; PostgreSQL rollback did NOT undo Git/filesystem changes and feature_branch lease was retained as recovery_blocked.`,
              { slotId: this.slotId, branch: this.#config.baseBranch, commitSha: gitMergeCommittedSha }
            );
          }
        } else {
          // Pre-merge validation failure (zero Git refs modified): cleanly release temporary branch lease.
          try {
            await this.#leaseManager.releaseResourceLease(branchLeaseToken, input.actor);
          } catch {
            // Preserve original error
          }
        }
      }
      throw error;
    }
  }

  /**
   * Pre-Execution Feature Branch Bootstrap (`P4-CLOSE-F01` / `P4-T03`, Architecture v1.0 Section 6.2):
   *
   * Narrowly scoped, deterministic, 0-LLM Git ref provisioning primitive resolving the
   * `Task claim -> Verified baseline -> Feature branch exists -> Task claim` cycle BEFORE
   * any production task is claimed or any worker is invoked.
   *
   * Strict safety boundaries:
   * - NOT production task execution, worker dispatch, Unity execution, or Human Source Baseline Verification.
   * - Introduces ZERO generic baseline-verification bypass flag; always returns
   *   `baselineVerificationStatus: "UNVERIFIED_BASELINE"`.
   * - Acquires a temporary fenced `feature_branch` lease (`taskId = null`, `attemptId = null`)
   *   respecting `globalMaxConcurrency` and `recovery_blocked` capacity accounting.
   * - Uses pure ref creation (`git branch <featureBranch> <originCommitSha>`) without modifying
   *   the primary repository working tree, and NEVER resets/rebases/overwrites an existing diverged branch.
   */
  public async bootstrapFeatureBranchForBaseline(
    input: BootstrapFeatureBranchInput
  ): Promise<BootstrapFeatureBranchResult> {
    if (
      input.projectId.trim().length === 0 ||
      input.featureRecordId.trim().length === 0 ||
      input.featureId.trim().length === 0 ||
      input.specRevisionId.trim().length === 0 ||
      input.actor.trim().length === 0
    ) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        "bootstrapFeatureBranchForBaseline requires non-empty projectId, featureRecordId, featureId, specRevisionId, and actor."
      );
    }

    const featureBranch = resolveFeatureBranchName(
      input.featureId,
      this.#config.featureBranchPattern
    );

    // 1. Verify project and feature identity (including canonical Option A git_branch).
    const feature = await this.#repos.projects.getFeatureById(input.featureRecordId);
    if (feature === undefined || feature.projectId !== input.projectId) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `Feature "${input.featureRecordId}" not found under project "${input.projectId}".`,
        { branch: featureBranch }
      );
    }
    if (feature.featureId !== input.featureId || feature.gitBranch !== featureBranch) {
      throw new WorktreeError(
        "WT_INVALID_BRANCH_NAME",
        `Feature "${input.featureRecordId}" identity/branch mismatch: expected (${input.featureId}, ${featureBranch}), found (${feature.featureId}, ${feature.gitBranch}).`,
        { branch: featureBranch }
      );
    }

    // 2 & 3. Verify active immutable spec revision (F03) and approved spec_approvals row
    //        independently of source baseline verification.
    await this.#workflow.assertSpecRevisionApproved(
      input.specRevisionId,
      input.expectedSpecRevision,
      input.expectedSnapshotHash,
      undefined,
      {
        expectedProjectId: input.projectId,
        expectedFeatureRecordId: input.featureRecordId
      }
    );

    // 4. Resolve intended trusted origin commit & tree from configured baseBranch (or explicit originRef).
    const originBaseRef =
      input.originRef !== undefined && input.originRef.trim().length > 0
        ? input.originRef.trim()
        : this.#config.baseBranch;
    if (originBaseRef.length === 0 || CONTROL_CHAR_PATTERN.test(originBaseRef)) {
      throw new WorktreeError(
        "WT_INVALID_BRANCH_NAME",
        `Invalid origin base ref "${originBaseRef}" for branch bootstrap.`,
        { branch: featureBranch }
      );
    }

    const originCommitRes = await this.#gitOrThrow(
      ["rev-parse", "--verify", `${originBaseRef}^{commit}`],
      this.#config.repoRoot
    );
    const originCommitSha = assertValidCommitSha(originCommitRes.stdout, "origin_commit_sha");

    const originTreeRes = await this.#gitOrThrow(
      ["rev-parse", "--verify", `${originBaseRef}^{tree}`],
      this.#config.repoRoot
    );
    const originTreeSha = assertValidCommitSha(originTreeRes.stdout, "origin_tree_sha");

    if (input.expectedOriginCommitSha !== undefined) {
      const expectedSha = assertValidCommitSha(
        input.expectedOriginCommitSha,
        "expected_origin_commit_sha"
      );
      if (expectedSha !== originCommitSha) {
        throw new WorktreeError(
          "WT_BOOTSTRAP_BRANCH_DIVERGED",
          `Origin ref "${originBaseRef}" resolved to commit ${originCommitSha}, expected ${expectedSha}.`,
          { branch: featureBranch, commitSha: originCommitSha }
        );
      }
    }
    if (input.expectedOriginTreeSha !== undefined) {
      const expectedTree = assertValidCommitSha(
        input.expectedOriginTreeSha,
        "expected_origin_tree_sha"
      );
      if (expectedTree !== originTreeSha) {
        throw new WorktreeError(
          "WT_BOOTSTRAP_BRANCH_DIVERGED",
          `Origin ref "${originBaseRef}" resolved to tree ${originTreeSha}, expected ${expectedTree}.`,
          { branch: featureBranch, commitSha: originCommitSha }
        );
      }
    }

    // 5. Acquire temporary fenced `feature_branch` lease (nullable taskId/attemptId;
    //    respects globalMaxConcurrency and recovery_blocked with zero capacity bypass).
    const leaseTtlMs = input.leaseTtlMs ?? 60_000;
    const holderId =
      input.holderId !== undefined && input.holderId.trim().length > 0
        ? input.holderId.trim()
        : `bootstrap-${randomUUID()}`;
    const branchLeaseKey = formatFeatureBranchLeaseKey(input.projectId, input.featureRecordId);

    const branchLease = await this.#leaseManager.acquireResourceLease({
      projectId: input.projectId,
      slotId: featureBranch,
      resourceType: "feature_branch",
      resourceKey: branchLeaseKey,
      holderId,
      taskId: null,
      attemptId: null,
      ttlMs: leaseTtlMs,
      ownerPid: input.ownerPid ?? process.pid,
      ownerHostname: input.ownerHostname ?? hostname(),
      actor: input.actor,
      ...(input.globalMaxConcurrency !== undefined
        ? { globalMaxConcurrency: input.globalMaxConcurrency }
        : {})
    });
    const leaseToken = toResourceLeaseToken(branchLease);
    let refMutated = false;

    const inspectSlotIds =
      input.inspectSlotIds !== undefined && input.inspectSlotIds.length > 0
        ? input.inspectSlotIds
        : ["slot-1", "slot-2"];
    const inspector = new WorktreeCheckoutInspector(
      {
        repoRoot: this.#config.repoRoot,
        worktreesRoot: this.#config.worktreesRoot,
        slotIds: inspectSlotIds
      },
      {
        repos: this.#repos,
        git: this.#git,
        unityDetector: this.#unityDetector,
        gitProcessDetector: this.#gitProcessDetector
      }
    );

    try {
      // 6. Inspect live `git worktree list --porcelain` checkout ownership & safety.
      const preInspection = await inspector.inspectCluster(input.projectId, {
        resolveBranchResourceKey: () => branchLeaseKey
      });
      const preOwnership = inspector.findBranchOwnership(preInspection, featureBranch);

      if (preOwnership.checkedOutInPrimary) {
        throw new WorktreeError(
          "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO",
          `Cannot bootstrap feature branch "${featureBranch}": it is checked out in primary repository "${this.#config.repoRoot}". Primary checkout is never mutated automatically.`,
          { branch: featureBranch, worktreePath: this.#config.repoRoot }
        );
      }

      if (preOwnership.unmanagedOwners.length > 0 || preOwnership.conflictingMultipleCheckouts) {
        throw new WorktreeError(
          "WT_OWNERSHIP_UNCERTAIN",
          `Cannot bootstrap feature branch "${featureBranch}": branch has conflicting or unmanaged worktree checkout ownership.`,
          { branch: featureBranch }
        );
      }

      let checkedOutWorktreePath: string | null = null;
      if (preOwnership.owningSlots.length === 1) {
        const secondarySlot = preOwnership.owningSlots[0]!;
        checkedOutWorktreePath = secondarySlot.worktreePath;

        const blockedSlotLease = secondarySlot.holdingSlotLeases.find(
          (l) => l.status === "recovery_blocked"
        );
        if (blockedSlotLease !== undefined) {
          throw new SchedulerError(
            "SCH_SLOT_RECOVERY_BLOCKED",
            `Cannot bootstrap "${featureBranch}": secondary slot "${secondarySlot.slotId}" is recovery_blocked (lease "${blockedSlotLease.id}").`,
            {
              projectId: input.projectId,
              slotId: secondarySlot.slotId,
              leaseId: blockedSlotLease.id,
              fencingToken: blockedSlotLease.fencingToken
            }
          );
        }
        const activeSlotLease = secondarySlot.holdingSlotLeases.find(
          (l) => l.status === "active"
        );
        if (activeSlotLease !== undefined) {
          throw new WorktreeError(
            "WT_ACTIVE_LEASE_BLOCKS_OP",
            `Cannot bootstrap "${featureBranch}": secondary slot "${secondarySlot.slotId}" holds active lease "${activeSlotLease.id}".`,
            { slotId: secondarySlot.slotId, worktreePath: secondarySlot.worktreePath, branch: featureBranch }
          );
        }
        if (!secondarySlot.unityProbe.probeReliable) {
          throw new WorktreeError(
            "WT_UNITY_PROBE_UNCERTAIN",
            `Cannot bootstrap "${featureBranch}": Unity probe unreliable on secondary slot "${secondarySlot.slotId}".`,
            { slotId: secondarySlot.slotId, worktreePath: secondarySlot.worktreePath, branch: featureBranch }
          );
        }
        if (secondarySlot.unityProbe.activeProcesses.length > 0) {
          throw new WorktreeError(
            "WT_UNITY_PROCESS_ACTIVE",
            `Cannot bootstrap "${featureBranch}": active Unity process detected on secondary slot "${secondarySlot.slotId}".`,
            { slotId: secondarySlot.slotId, worktreePath: secondarySlot.worktreePath, branch: featureBranch }
          );
        }
        if (!secondarySlot.gitProcessProbe.probeReliable) {
          throw new WorktreeError(
            "WT_GIT_PROBE_UNCERTAIN",
            `Cannot bootstrap "${featureBranch}": Git probe unreliable on secondary slot "${secondarySlot.slotId}".`,
            { slotId: secondarySlot.slotId, worktreePath: secondarySlot.worktreePath, branch: featureBranch }
          );
        }
        if (secondarySlot.gitProcessProbe.activeProcesses.length > 0) {
          throw new WorktreeError(
            "WT_GIT_PROCESS_ACTIVE",
            `Cannot bootstrap "${featureBranch}": active Git process detected on secondary slot "${secondarySlot.slotId}".`,
            { slotId: secondarySlot.slotId, worktreePath: secondarySlot.worktreePath, branch: featureBranch }
          );
        }
        if (!secondarySlot.isClean) {
          throw new WorktreeError(
            "WT_DIRTY_WORKING_TREE",
            `Cannot bootstrap "${featureBranch}": secondary slot "${secondarySlot.slotId}" has uncommitted changes.`,
            { slotId: secondarySlot.slotId, worktreePath: secondarySlot.worktreePath, branch: featureBranch }
          );
        }
      }

      // 7. Create or locate `feat/<feature-id>` via pure ref creation (`git branch`) without
      //    mutating primary working tree or overwriting any existing diverged branch.
      const refCheck = await this.#git.exec(
        ["show-ref", "--verify", "--quiet", `refs/heads/${featureBranch}`],
        this.#config.repoRoot
      );

      let created = false;
      let matchedExisting = false;

      if (refCheck.exitCode !== 0) {
        await this.#leaseManager.assertResourceLeaseFencingValid(leaseToken);
        refMutated = true;
        await this.#gitOrThrow(
          ["branch", featureBranch, originCommitSha],
          this.#config.repoRoot
        );
        created = true;
      } else {
        const existingCommitRes = await this.#gitOrThrow(
          ["rev-parse", "--verify", `refs/heads/${featureBranch}^{commit}`],
          this.#config.repoRoot
        );
        const existingCommitSha = assertValidCommitSha(
          existingCommitRes.stdout,
          "existing_branch_commit_sha"
        );
        const existingTreeRes = await this.#gitOrThrow(
          ["rev-parse", "--verify", `refs/heads/${featureBranch}^{tree}`],
          this.#config.repoRoot
        );
        const existingTreeSha = assertValidCommitSha(
          existingTreeRes.stdout,
          "existing_branch_tree_sha"
        );

        if (existingCommitSha !== originCommitSha || existingTreeSha !== originTreeSha) {
          throw new WorktreeError(
            "WT_BOOTSTRAP_BRANCH_DIVERGED",
            `Existing branch "${featureBranch}" (${existingCommitSha} / tree ${existingTreeSha}) diverges from expected origin "${originBaseRef}" (${originCommitSha} / tree ${originTreeSha}). Refusing to reset, rebase, or overwrite existing branch.`,
            { branch: featureBranch, commitSha: existingCommitSha }
          );
        }
        matchedExisting = true;
      }

      if (input.afterBranchCreateHook !== undefined) {
        await input.afterBranchCreateHook({
          featureBranch,
          created,
          leaseToken
        });
      }

      // 8. Verify exact branch commit/tree & non-conflicting live checkout ownership.
      const verifiedCommitRes = await this.#gitOrThrow(
        ["rev-parse", "--verify", `refs/heads/${featureBranch}^{commit}`],
        this.#config.repoRoot
      );
      const baselineCommitSha = assertValidCommitSha(
        verifiedCommitRes.stdout,
        "baseline_commit_sha"
      );
      const verifiedTreeRes = await this.#gitOrThrow(
        ["rev-parse", "--verify", `refs/heads/${featureBranch}^{tree}`],
        this.#config.repoRoot
      );
      const baselineTreeSha = assertValidCommitSha(verifiedTreeRes.stdout, "baseline_tree_sha");

      if (baselineCommitSha !== originCommitSha || baselineTreeSha !== originTreeSha) {
        throw new WorktreeError(
          "WT_BOOTSTRAP_BRANCH_DIVERGED",
          `Post-bootstrap verification failed for "${featureBranch}": resolved (${baselineCommitSha}, ${baselineTreeSha}) != expected (${originCommitSha}, ${originTreeSha}).`,
          { branch: featureBranch, commitSha: baselineCommitSha }
        );
      }

      const postEntries = await inspector.listLivePorcelainEntries();
      const postPrimary = postEntries.find((entry) =>
        pathsEqual(entry.worktreePath, this.#config.repoRoot)
      );
      if (postPrimary?.branchRef === `refs/heads/${featureBranch}`) {
        throw new WorktreeError(
          "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO",
          `Post-bootstrap verification detected "${featureBranch}" checked out in primary repository.`,
          { branch: featureBranch, worktreePath: this.#config.repoRoot }
        );
      }
      const postBranchOwners = postEntries.filter(
        (entry) => entry.branchRef === `refs/heads/${featureBranch}`
      );
      if (postBranchOwners.length > 1) {
        throw new WorktreeError(
          "WT_OWNERSHIP_UNCERTAIN",
          `Post-bootstrap verification detected duplicate worktree checkouts for "${featureBranch}".`,
          { branch: featureBranch }
        );
      }

      // 9. Inspect Unity source scope read-only to produce deterministic evidence bundle.
      const lsTreeArgs =
        this.#config.unityProjectRelativePath.length > 0
          ? ["ls-tree", "-r", "--name-only", baselineCommitSha, "--", this.#config.unityProjectRelativePath]
          : ["ls-tree", "-r", "--name-only", baselineCommitSha];
      const lsTreeRes = await this.#git.exec(lsTreeArgs, this.#config.repoRoot);
      const sourcePaths =
        lsTreeRes.exitCode === 0
          ? lsTreeRes.stdout
              .replace(/\r\n/g, "\n")
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => line.length > 0)
              .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          : [];

      const diffRes = await this.#git.exec(
        ["diff", "--name-only", `${originCommitSha}..${baselineCommitSha}`],
        this.#config.repoRoot
      );
      const diffFromOriginPaths =
        diffRes.exitCode === 0
          ? diffRes.stdout
              .replace(/\r\n/g, "\n")
              .split("\n")
              .map((line) => line.trim())
              .filter((line) => line.length > 0)
              .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          : [];

      // 10. Verify lease fencing & record immutable audit event (T7 -> T9).
      const auditEvent = await runPureDbTransaction(
        this.#db,
        async (tx) => {
          await this.#leaseManager.assertResourceLeaseFencingValid(leaseToken, tx);
          return this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: input.projectId,
              featureRecordId: input.featureRecordId,
              specRevisionId: input.specRevisionId,
              taskId: null,
              attemptId: null,
              eventType: "worktree.feature_branch_bootstrapped",
              actor: input.actor,
              payload: {
                feature_id: input.featureId,
                spec_revision: input.expectedSpecRevision,
                snapshot_hash: input.expectedSnapshotHash,
                feature_branch: featureBranch,
                origin_base_ref: originBaseRef,
                origin_commit_sha: originCommitSha,
                origin_tree_sha: originTreeSha,
                baseline_commit_sha: baselineCommitSha,
                baseline_tree_sha: baselineTreeSha,
                created,
                matched_existing: matchedExisting,
                idempotency_key: input.idempotencyKey ?? null,
                lease_id: leaseToken.leaseId,
                fencing_token: leaseToken.fencingToken,
                baseline_verification_status: "UNVERIFIED_BASELINE"
              }
            },
            tx
          );
        },
        { operation: "bootstrapFeatureBranchForBaseline.audit", retryOnLockFailure: true }
      );

      // 11. Release temporary `feature_branch` lease ONLY after clean verification & audit!
      await this.#leaseManager.releaseResourceLease(leaseToken, input.actor);

      return {
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        featureId: input.featureId,
        specRevisionId: input.specRevisionId,
        specRevision: input.expectedSpecRevision,
        snapshotHash: input.expectedSnapshotHash,
        featureBranch,
        originBaseRef,
        originCommitSha,
        originTreeSha,
        baselineCommitSha,
        baselineTreeSha,
        created,
        matchedExisting,
        idempotentReplay: !created && matchedExisting,
        baselineVerificationStatus: "UNVERIFIED_BASELINE",
        evidenceBundle: {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          featureId: input.featureId,
          specRevisionId: input.specRevisionId,
          specRevision: input.expectedSpecRevision,
          snapshotHash: input.expectedSnapshotHash,
          featureBranch,
          originBaseRef,
          originCommitSha,
          originTreeSha,
          baselineCommitSha,
          baselineTreeSha,
          unityProjectRelativePath: this.#config.unityProjectRelativePath,
          unitySourceFileCount: sourcePaths.length,
          sampleUnitySourcePaths: sourcePaths.slice(0, 25),
          diffFromOriginPaths,
          checkedOutWorktreePath,
          auditEventId: auditEvent.id,
          bootstrappedAt: auditEvent.createdAt
        }
      };
    } catch (error) {
      if (refMutated) {
        // Crash or failure AFTER `git branch` mutation: NEVER blindly release in `finally`;
        // leave the temporary lease `recovery_blocked` for WorkflowRecoveryService (P4-T06).
        try {
          await this.#leaseManager.markResourceLeaseRecoveryBlocked(
            leaseToken,
            `Bootstrap interrupted after branch creation: ${error instanceof Error ? error.message : String(error)}`,
            input.actor
          );
        } catch {
          // Preserve original failure; lease remains active/expired/recovery_blocked for recovery.
        }
      } else {
        // Pre-mutation validation failure (zero Git refs modified): release clean temporary lease.
        try {
          await this.#leaseManager.releaseResourceLease(leaseToken, input.actor);
        } catch {
          // Preserve original failure.
        }
      }
      throw error;
    }
  }

  /** Guarded administrative worktree removal; refuses while dirty, Unity active, or leased. */
  public async removeSlotWorktree(input: RemoveSlotWorktreeInput): Promise<void> {
    if (!input.confirmExplicitRemoval) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        "Worktree removal requires confirmExplicitRemoval=true (persistent slots are normally retained to preserve Unity Library/ cache).",
        { slotId: this.slotId }
      );
    }

    const registered = await this.#findRegisteredSlotEntry();
    if (registered === undefined) {
      return;
    }
    if (pathsEqual(registered.worktreePath, this.#config.repoRoot)) {
      throw new WorktreeError(
        "WT_NOT_ISOLATED_WORKTREE",
        "Refusing to remove primary repository root.",
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }

    await this.#assertNoActiveUnity("removeSlotWorktree");
    await this.#assertNoHoldingLeases(input.projectId, "removeSlotWorktree");
    await this.#assertCleanWorktree("removeSlotWorktree");

    await this.#gitOrThrow(["worktree", "remove", this.worktreePath], this.#config.repoRoot);
    this.#removeLockFileIfExists();

    await this.#repos.telemetryLeases.appendAuditEvent({
      projectId: input.projectId,
      eventType: "worktree.slot_removed",
      actor: input.actor,
      payload: {
        slot_id: this.slotId,
        worktree_path: this.worktreePath
      }
    });
  }
}
