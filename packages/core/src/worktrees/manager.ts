import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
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
  type FactoryRepositories,
  type SqlExecutor,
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
import { SupervisedGitProcessRunner } from "./supervised-git-runner.js";
import { executeWithP3I003WindowsRetry } from "./windows-retry.js";
import type {
  BootstrapFeatureBranchInput,
  BootstrapFeatureBranchResult,
  CommitTaskChangesInput,
  CommitTaskChangesResult,
  EnsureSlotInitializedInput,
  FixedWorktreeManagerConfig,
  GitCommandRunner,
  GitExecResult,
  GitProcessDetector,
  GitWorktreeListEntry,
  MergeFeatureBranchInput,
  MergeFeatureBranchResult,
  PersistedRecoveryEvidence,
  PrepareTaskWorktreeInput,
  PrepareTaskWorktreeResult,
  ReconcileCommittedTaskShaInput,
  RemoveSlotWorktreeInput,
  RollbackFailedTaskInput,
  RollbackFailedTaskResult,
  RollbackFailedTaskUnderFencedLeaseInput,
  RollbackFailedTaskUnderFencedLeaseResult,
  SupervisedGitExecResult,
  UnityProcessDetector,
  UnityProcessProbeResult,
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
    this.#writeLockFile({
      slotId: this.slotId,
      leaseId: validLease.id,
      holderId: validLease.holderId,
      fencingToken: validLease.fencingToken,
      taskId: input.slot.lease.taskId,
      attemptId: input.slot.lease.attemptId,
      ownerPid: input.ownerPid ?? process.pid,
      ownerHostname: input.ownerHostname ?? hostname(),
      writtenAt: new Date().toISOString()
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

  async #writeDurableFileWithP3I003Retry(
    filePath: string,
    content: string,
    operation: string,
    canRetryBeforeAttempt?: () => Promise<{ readonly allowed: boolean; readonly reason?: string }>
  ): Promise<{ readonly sha256: string; readonly byteLength: number }> {
    const buffer = Buffer.from(content, "utf8");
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

  #verifyPersistedFileSha256(filePath: string, expectedSha256: string, label: string): void {
    let actualSha256: string;
    try {
      const onDisk = readFileSync(filePath);
      actualSha256 = createHash("sha256").update(onDisk).digest("hex");
    } catch (error) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Cannot read back persisted ${label} at "${filePath}" for SHA-256 verification: ${error instanceof Error ? error.message : String(error)}`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }
    if (actualSha256 !== expectedSha256) {
      throw new WorktreeError(
        "WT_RECOVERY_EVIDENCE_FAILED",
        `Persisted ${label} at "${filePath}" failed SHA-256 integrity check (expected ${expectedSha256}, actual ${actualSha256}). Refusing destructive rollback.`,
        { slotId: this.slotId, worktreePath: this.worktreePath }
      );
    }
  }

  async #captureAndVerifyRecoveryEvidence(params: {
    readonly taskId: string;
    readonly taskKey: string;
    readonly attemptId: string;
    readonly beforeTaskRef: string;
    readonly actor: string;
    readonly fencingToken?: number;
    readonly canRetryFs?: () => Promise<{ readonly allowed: boolean; readonly reason?: string }>;
    readonly beforeEvidenceVerify?: (paths: {
      readonly preservedDiffPath: string;
      readonly preservedManifestPath: string;
    }) => Promise<void>;
  }): Promise<PersistedRecoveryEvidence> {
    this.#assertRecoveryDiffsDirExternal();

    await executeWithP3I003WindowsRetry(
      () => {
        mkdirSync(this.#config.recoveryDiffsDir, { recursive: true });
      },
      {
        operation: "mkdir_recovery_diffs_dir",
        ...(params.canRetryFs !== undefined ? { canRetryBeforeAttempt: params.canRetryFs } : {})
      }
    );
    // Re-verify canonical path AFTER creating directory (blocks post-mkdir junction tricks).
    this.#assertRecoveryDiffsDirExternal();

    const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
    const safeTaskKey = params.taskKey.replace(/[^A-Za-z0-9_-]/g, "_");
    const uniqueSuffix = randomUUID().slice(0, 8);
    const baseName = `${safeTaskKey}-${params.attemptId}-${stamp}-${uniqueSuffix}`;
    const preservedDiffPath = resolve(this.#config.recoveryDiffsDir, `${baseName}.patch`);
    const preservedManifestPath = resolve(this.#config.recoveryDiffsDir, `${baseName}.json`);

    const diffRes = await this.#gitOrThrow(["diff", params.beforeTaskRef], this.worktreePath);
    const statusRes = await this.#gitOrThrow(
      ["status", "--porcelain", "-z", "--untracked-files=all"],
      this.worktreePath
    );
    const parsedStatus = parseGitStatusPorcelainZ(statusRes.stdout);

    const diffWrite = await this.#writeDurableFileWithP3I003Retry(
      preservedDiffPath,
      diffRes.stdout,
      "write_recovery_diff_patch",
      params.canRetryFs
    );

    const manifestJson = `${JSON.stringify(
      {
        slotId: this.slotId,
        worktreePath: this.worktreePath,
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
        diffByteLength: diffWrite.byteLength
      },
      null,
      2
    )}\n`;

    const manifestWrite = await this.#writeDurableFileWithP3I003Retry(
      preservedManifestPath,
      manifestJson,
      "write_recovery_manifest_json",
      params.canRetryFs
    );

    if (params.beforeEvidenceVerify !== undefined) {
      await params.beforeEvidenceVerify({ preservedDiffPath, preservedManifestPath });
    }

    this.#verifyPersistedFileSha256(preservedDiffPath, diffWrite.sha256, "recovery diff patch");
    this.#verifyPersistedFileSha256(
      preservedManifestPath,
      manifestWrite.sha256,
      "recovery manifest"
    );

    return {
      preservedDiffPath,
      preservedManifestPath,
      diffSha256: diffWrite.sha256,
      manifestSha256: manifestWrite.sha256,
      diffByteLength: diffWrite.byteLength
    };
  }

  /**
   * Conditional, non-destructive-by-default OFFLINE rollback to `before_task_ref`:
   * 1. Verifies isolated secondary worktree (never resets primary repository).
   * 2. Requires `confirmNoUserChanges === true`.
   * 3. Refuses while Unity.exe is active OR any active/recovery-blocked lease exists on the slot.
   * 4. Durably preserves (`fsync` + SHA-256 verified) external Git diff + status manifest BEFORE resetting.
   * 5. Restores tracked files to `before_task_ref` and cleans ONLY untracked non-ignored files
   *    (`git clean -fd` with `Library/` exclusions, NEVER `-fdx`) so Unity `Library/` stays intact.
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

    // Strict offline guard: never reset while Unity OR any slot lease is active/recovery-blocked.
    await this.#assertNoActiveUnity("rollbackFailedTaskToBeforeRef");
    await this.#assertNoHoldingLeases(input.projectId, "rollbackFailedTaskToBeforeRef");

    // Verify beforeTaskRef resolves to a valid commit in this worktree.
    await this.#gitOrThrow(["rev-parse", "--verify", `${beforeTaskRef}^{commit}`], this.worktreePath);

    // Durably preserve & SHA-256 verify external diff + manifest BEFORE any reset/clean.
    const evidence = await this.#captureAndVerifyRecoveryEvidence({
      taskId: input.taskId,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      beforeTaskRef,
      actor: input.actor
    });

    const libraryExistedBefore = existsSync(this.unityLibraryPath);

    // Restore tracked files to exact beforeTaskRef and remove untracked non-ignored files only
    // (never `-x`, preserving gitignored Unity Library/ cache).
    await this.#gitOrThrow(["reset", "--hard", beforeTaskRef], this.worktreePath);
    await this.#gitOrThrow(
      ["clean", "-fd", "-e", "Library/", "-e", "**/Library/"],
      this.worktreePath
    );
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
      diffSha256: evidence.diffSha256,
      manifestSha256: evidence.manifestSha256,
      unityLibraryPreserved
    };
  }

  /**
   * Supervised Fenced Rollback (`P4-T04`, Architecture v1.0 Section 11):
   *
   * Automated rollback path under continuously held fenced slot (+ optional branch) lease(s):
   * - Phase A: Verifies task/attempt/ref/lease identity, absence of Unity/Git processes, and
   *   durably persists (`fsync` + SHA-256) external `.recovery-diffs/` evidence BEFORE any reset.
   * - Phase B: Runs supervised `git reset --hard` and `git clean -fd -e Library/ -e **\/Library/`
   *   with child PID tracking, Windows `taskkill /T /F` termination + verified PID exit, and
   *   between-command fencing revalidation (zero open PG tx during Git).
   * - Phase C: Proves clean worktree at `beforeTaskRef`, zero active Unity/Git, intact `Library/`
   *   and recovery evidence, valid fencing, and persisted lawful task resolution BEFORE releasing
   *   protected leases. On ANY uncertainty, transitions protected leases to `recovery_blocked`
   *   (NEVER unconditional `finally` release!) and resolves the task to `Blocked`.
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

    // Phase A.1 — Fail closed BEFORE any work if leases are already stale/expired.
    await assertAllProtectedLeasesValid();

    // Phase A.2 — Verify exact task/attempt identity and lawful failure state in DB.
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
      throw new WorktreeError(
        "WT_ROLLBACK_PRECONDITION_FAILED",
        `Fenced rollback requires task "${input.taskKey}" in lawful state "Failed" (found "${taskRecord.currentState}").`,
        { slotId: this.slotId, taskId: input.taskId, attemptId: input.attemptId }
      );
    }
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

    const libraryExistedBefore = existsSync(this.unityLibraryPath);
    const supervisedGitOutcomes: SupervisedGitExecResult[] = [];
    let evidence: PersistedRecoveryEvidence | null = null;

    const failClosedToRecoveryBlocked = async (params: {
      readonly errorCode: string;
      readonly reason: string;
      readonly skipResolveTask?: boolean;
    }): Promise<RollbackFailedTaskUnderFencedLeaseResult> => {
      // NEVER release uncertain leases! Transition every still-active protected lease to recovery_blocked.
      for (const token of protectedLeases) {
        try {
          await this.#leaseManager.markResourceLeaseRecoveryBlocked(
            token,
            `Fenced rollback uncertain/blocked [${params.errorCode}]: ${params.reason}`,
            input.actor
          );
        } catch {
          // Lease may already be expired or recovery_blocked; never release it.
        }
      }

      let finalTaskState: import("../repositories/types.js").TaskState | null = taskRecord.currentState;
      if (input.resolveTask !== undefined && params.skipResolveTask !== true) {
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
          // Preserve recovery_blocked status even if task resolution persistence fails.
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
          eventType: "worktree.fenced_rollback_blocked",
          actor: input.actor,
          payload: {
            slot_id: this.slotId,
            restored_ref: beforeTaskRef,
            error_code: params.errorCode,
            reason: params.reason,
            preserved_diff_path: evidence?.preservedDiffPath ?? null,
            preserved_manifest_path: evidence?.preservedManifestPath ?? null,
            diff_sha256: evidence?.diffSha256 ?? null,
            manifest_sha256: evidence?.manifestSha256 ?? null,
            unity_library_preserved: unityLibraryPreserved,
            supervised_git_outcomes: supervisedGitOutcomes.map((o) => ({
              outcome: o.outcome,
              exit_code: o.exitCode,
              child_pid: o.childPid,
              termination_requested: o.terminationRequested,
              pid_exit_confirmed: o.pidExitConfirmed,
              uncertain: o.uncertain
            }))
          }
        });
      } catch {
        // Never allow secondary audit errors to trigger lease release.
      }

      return {
        status: "recovery_blocked",
        slotId: this.slotId,
        worktreePath: this.worktreePath,
        restoredRef: beforeTaskRef,
        preservedDiffPath: evidence?.preservedDiffPath ?? null,
        preservedManifestPath: evidence?.preservedManifestPath ?? null,
        diffSha256: evidence?.diffSha256 ?? null,
        manifestSha256: evidence?.manifestSha256 ?? null,
        unityLibraryPreserved,
        leasesReleased: false,
        leasesBlockedForRecovery: true,
        finalTaskState,
        idempotentNoOp: false,
        errorCode: params.errorCode,
        reason: params.reason,
        supervisedGitOutcomes
      };
    };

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

      // Phase A.4 — Durably capture & SHA-256 verify external `.recovery-diffs/` evidence BEFORE any destructive Git.
      evidence = await this.#captureAndVerifyRecoveryEvidence({
        taskId: input.taskId,
        taskKey: input.taskKey,
        attemptId: input.attemptId,
        beforeTaskRef,
        actor: input.actor,
        fencingToken: input.slot.lease.fencingToken,
        canRetryFs: canRetryFsSafely,
        ...(input.hooks?.beforeEvidenceVerify !== undefined
          ? { beforeEvidenceVerify: input.hooks.beforeEvidenceVerify }
          : {})
      });

      // Re-verify protected lease fencing before Phase B destructive commands.
      await assertAllProtectedLeasesValid();

      // Phase B — Check for idempotent duplicate recovery (already clean at exact beforeTaskRef).
      const preHeadRes = await this.#gitOrThrow(["rev-parse", "HEAD"], this.worktreePath);
      const preHeadSha = assertValidCommitSha(preHeadRes.stdout, "current_head");
      const preStatusRes = await this.#gitOrThrow(
        ["status", "--porcelain", "-z", "--untracked-files=all"],
        this.worktreePath
      );
      const alreadyCleanAtRef =
        preHeadSha === beforeTaskRef && parseGitStatusPorcelainZ(preStatusRes.stdout).clean;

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

        // Phase B.1 — Supervised `git reset --hard <beforeTaskRef>`.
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

        // Between-command boundary: re-check hooks, abort, fencing, and Unity/Git liveness BEFORE launching git clean!
        if (input.hooks?.betweenResetAndClean !== undefined) {
          await input.hooks.betweenResetAndClean();
        }
        if (isAbortSignaled()) {
          return await failClosedToRecoveryBlocked({
            errorCode: "WT_GIT_PROCESS_UNCERTAIN",
            reason: "AbortSignal triggered between git reset and git clean; git clean was not launched."
          });
        }
        await assertAllProtectedLeasesValid();
        await this.#assertNoActiveUnity("rollbackFailedTaskUnderFencedLease.preClean");
        await this.#assertNoActiveGitProcesses("rollbackFailedTaskUnderFencedLease.preClean");

        // Phase B.2 — Supervised `git clean -fd` (NEVER `-x`, preserving Unity Library/).
        const cleanResult = await this.#supervisedGit.execSupervised({
          args: ["clean", "-fd", "-e", "Library/", "-e", "**/Library/"],
          cwd: this.worktreePath,
          ...(input.gitTimeoutMs !== undefined ? { timeoutMs: input.gitTimeoutMs } : {}),
          ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {}),
          ...(input.leaseCheckIntervalMs !== undefined
            ? { leaseCheckIntervalMs: input.leaseCheckIntervalMs }
            : {}),
          verifyLeaseStillValid: areAllProtectedLeasesValid
        });
        supervisedGitOutcomes.push(cleanResult);

        if (cleanResult.outcome !== "completed" || cleanResult.uncertain || !cleanResult.pidExitConfirmed) {
          return await failClosedToRecoveryBlocked({
            errorCode:
              cleanResult.outcome === "lease_expired"
                ? "SCH_LEASE_EXPIRED"
                : cleanResult.outcome === "timeout"
                  ? "WT_GIT_PROCESS_TIMEOUT"
                  : cleanResult.uncertain
                    ? "WT_GIT_PROCESS_UNCERTAIN"
                    : "WT_GIT_COMMAND_FAILED",
            reason: `Supervised git clean -fd failed (${cleanResult.outcome}): ${cleanResult.reason}`
          });
        }
      }

      // Phase C — Post-cleanup verification, lawful task resolution, and conditional lease release.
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
          reason: "Worktree remained dirty after supervised rollback cleanup."
        });
      }

      // Verify external recovery evidence survived git clean intact with matching SHA-256!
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

      // Persist lawful task resolution BEFORE releasing leases (failed persistence MUST NOT release!).
      let finalTaskState: import("../repositories/types.js").TaskState | null = taskRecord.currentState;
      if (input.resolveTask !== undefined) {
        try {
          const resolved = await input.resolveTask({
            rollbackClean: true,
            rollbackReason: alreadyCleanAtRef
              ? `Worktree already clean at ${beforeTaskRef} (idempotent recovery).`
              : `Supervised fenced rollback restored clean worktree to ${beforeTaskRef}.`,
            preservedDiffPath: evidence.preservedDiffPath,
            preservedManifestPath: evidence.preservedManifestPath,
            diffSha256: evidence.diffSha256,
            manifestSha256: evidence.manifestSha256
          });
          finalTaskState = resolved.finalTaskState;
        } catch (resolveErr) {
          return await failClosedToRecoveryBlocked({
            errorCode:
              resolveErr instanceof Error && "code" in resolveErr && typeof (resolveErr as { code?: unknown }).code === "string"
                ? ((resolveErr as { code: string }).code)
                : "WF_STALE_STATE",
            reason: `Task resolution persistence failed after rollback: ${resolveErr instanceof Error ? resolveErr.message : String(resolveErr)}`,
            skipResolveTask: true
          });
        }
      }

      // Record completion audit strictly under valid Tier 7 fencing (T7 -> T9).
      await runPureDbTransaction(
        this.#db,
        async (tx) => {
          await assertAllProtectedLeasesValid(tx);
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
                diff_sha256: evidence!.diffSha256,
                manifest_sha256: evidence!.manifestSha256,
                unity_library_preserved: unityLibraryPreserved,
                final_task_state: finalTaskState
              }
            },
            tx
          );
        },
        { operation: "rollbackFailedTaskUnderFencedLease.audit", retryOnLockFailure: true }
      );

      // Conditional Lease Release: release protected leases ONLY after ALL safety checks & persistence succeeded!
      for (const token of protectedLeases) {
        await this.#leaseManager.releaseResourceLease(token, input.actor);
      }

      return {
        status: "rolled_back_clean",
        slotId: this.slotId,
        worktreePath: this.worktreePath,
        restoredRef: beforeTaskRef,
        preservedDiffPath: evidence.preservedDiffPath,
        preservedManifestPath: evidence.preservedManifestPath,
        diffSha256: evidence.diffSha256,
        manifestSha256: evidence.manifestSha256,
        unityLibraryPreserved,
        leasesReleased: true,
        leasesBlockedForRecovery: false,
        finalTaskState,
        idempotentNoOp: alreadyCleanAtRef,
        errorCode: null,
        reason: alreadyCleanAtRef
          ? `Worktree already clean at ${beforeTaskRef}; verified evidence and released protected lease(s).`
          : `Supervised fenced rollback restored clean worktree to ${beforeTaskRef} and released protected lease(s).`,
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

    await this.#assertNoActiveUnity("mergeFeatureBranchIntoBase", this.worktreePath);
    await this.#assertNoActiveUnity("mergeFeatureBranchIntoBase", this.#config.repoRoot);
    await this.#assertNoHoldingLeases(input.projectId, "mergeFeatureBranchIntoBase");
    await this.#assertCleanWorktree("mergeFeatureBranchIntoBase");

    const featureBranch = resolveFeatureBranchName(
      input.featureId,
      this.#config.featureBranchPattern
    );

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

    // Phase C (Post-Operation Locked Revalidation, P4-T02):
    // Re-lock T2..T5 FOR SHARE and revalidate Model A + F03 active revision eligibility inside
    // one short DB transaction BEFORE persisting `worktree.feature_merged` (zero PG tx was held during Git!).
    await runPureDbTransaction(
      this.#db,
      async (tx) => {
        await lockFeatureGovernanceRowsForShare(tx, {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId
        });
        await tx.query(
          "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
          [input.specRevisionId]
        );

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
            `Post-merge locked revalidation failed for feature "${input.featureId}" (merge commit ${mergeCommitSha} requires operator inspection): ${postMergeEligibility.blockingReasons.join("; ")}`,
            { slotId: this.slotId, branch: this.#config.baseBranch }
          );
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
              merge_commit_sha: mergeCommitSha
            }
          },
          tx
        );
      },
      { operation: "mergeFeatureBranchIntoBase.phaseC", retryOnLockFailure: true }
    );

    return {
      status: "merged",
      baseBranch: this.#config.baseBranch,
      featureBranch,
      mergeCommitSha
    };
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
