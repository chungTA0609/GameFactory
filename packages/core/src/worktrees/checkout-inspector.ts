import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import type {
  FactoryRepositories,
  LeaseResourceType,
  ResourceLeaseRecord
} from "../repositories/index.js";
import { DEFAULT_SLOT_RESOURCE_TYPE } from "../scheduler/index.js";
import { WorktreeError } from "./errors.js";
import {
  ChildProcessGitRunner,
  parseGitStatusPorcelainZ,
  parseWorktreeListPorcelain
} from "./git-runner.js";
import { WindowsUnityProcessDetector } from "./process-guard.js";
import type {
  BranchCheckoutOwnership,
  GitCommandRunner,
  GitProcessDetector,
  GitProcessInfo,
  GitProcessProbeResult,
  GitWorktreeListEntry,
  PrimaryCheckoutState,
  StickyAffinityResolution,
  UnityProcessDetector,
  WorktreeCheckoutInspectorConfig,
  WorktreeClusterInspection,
  WorktreeSlotCheckoutState
} from "./types.js";

const execFileAsync = promisify(execFile);

function normalizeForPathCompare(targetPath: string): string {
  const resolved = resolve(targetPath);
  let canonical = resolved;
  if (existsSync(resolved)) {
    try {
      canonical = realpathSync.native(resolved);
    } catch {
      canonical = resolved;
    }
  }
  const normalized = canonical.replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function worktreePathsEqual(a: string, b: string): boolean {
  return normalizeForPathCompare(a) === normalizeForPathCompare(b);
}

function stripRefsHeads(branchRef: string | null): string | null {
  if (branchRef === null) {
    return null;
  }
  return branchRef.replace(/^refs\/heads\//, "");
}

function pathsOverlapNormalized(a: string, b: string): boolean {
  const normA = normalizeForPathCompare(a);
  const normB = normalizeForPathCompare(b);
  if (normA === normB) {
    return true;
  }
  const relAB = relative(normA, normB);
  if (relAB.length > 0 && !relAB.startsWith("..") && !isAbsolute(relAB)) {
    return true;
  }
  const relBA = relative(normB, normA);
  return relBA.length > 0 && !relBA.startsWith("..") && !isAbsolute(relBA);
}

function tokenizeCommandLineStrict(commandLine: string): {
  readonly reliable: boolean;
  readonly tokens: readonly string[];
  readonly reason?: string;
} {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let sawTokenChar = false;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === "\\") {
        // Win32 CommandLineToArgvW consecutive-backslash quoting rules (REAUDIT4-F02-03 E3):
        // 2n backslashes followed by `"` -> n literal backslashes + closing quote;
        // 2n+1 backslashes followed by `"` -> n literal backslashes + literal `"`;
        // k backslashes NOT followed by `"` -> k literal backslashes.
        let slashCount = 1;
        while (i + slashCount < commandLine.length && commandLine[i + slashCount] === "\\") {
          slashCount += 1;
        }
        if (commandLine[i + slashCount] === '"') {
          current += "\\".repeat(Math.floor(slashCount / 2));
          if (slashCount % 2 === 1) {
            current += '"';
            i += slashCount;
            continue;
          }
          i += slashCount - 1;
          continue;
        }
        current += "\\".repeat(slashCount);
        i += slashCount - 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      sawTokenChar = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (sawTokenChar) {
        tokens.push(current);
        current = "";
        sawTokenChar = false;
      }
      continue;
    }
    current += ch;
    sawTokenChar = true;
  }
  if (quote !== null) {
    return {
      reliable: false,
      tokens,
      reason: `Unclosed ${quote} quote in Git command line.`
    };
  }
  if (sawTokenChar) {
    tokens.push(current);
  }
  return { reliable: true, tokens };
}

function isDriveRelativeWindowsPath(value: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(value);
}

function isAbsoluteWindowsOrPosixPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.startsWith("/");
}

export interface GitCommandAttributionAnalysis {
  readonly parseReliable: boolean;
  readonly reason?: string;
  /** Final provable absolute working-tree path (null if cwd-dependent, relative, or bare --git-dir). */
  readonly resolvedWorkTreePath: string | null;
  /** All absolute paths touched/referenced via -C, --work-tree, -c core.worktree, or env overrides. */
  readonly candidateWorkTreePaths: readonly string[];
  /** Explicit absolute --git-dir / GIT_DIR paths (used for conflict detection, NEVER disjointness proof alone). */
  readonly explicitGitDirPaths: readonly string[];
  /** True when --git-dir or GIT_DIR was supplied without an unambiguous absolute working tree. */
  readonly bareGitDirOnly: boolean;
  /** True when any relative -C, relative --work-tree, -c core.worktree, or env override could not be resolved unambiguously. */
  readonly hasUnresolvedTarget: boolean;
}

const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--list-cmds"
]);

/**
 * Analyzes Git global command-line options (strictly before the subcommand) and optional process
 * environment variables (`GIT_WORK_TREE`, `GIT_DIR`) with full fail-closed semantics (REAUDIT-F02-03):
 * - Evaluates multiple `-C` options sequentially (relative `-C` resolves against prior absolute `-C`,
 *   never silently dropped!).
 * - Recognizes `--work-tree`, `-c core.worktree=...`, `--config-env=...`, and `GIT_WORK_TREE`.
 * - Treats bare `--git-dir=<abs>` (without an unambiguous absolute working tree) as INSUFFICIENT
 *   to prove worktree disjointness (while still detecting conflicts if it overlaps `targetPath`).
 * - Fails closed on unclosed quotes or missing option values.
 */
export function analyzeGitCommandWorktreeAttribution(
  commandLine: string,
  processEnv?: Readonly<Record<string, string | undefined>>
): GitCommandAttributionAnalysis {
  const tokenized = tokenizeCommandLineStrict(commandLine);
  if (!tokenized.reliable) {
    return {
      parseReliable: false,
      ...(tokenized.reason !== undefined ? { reason: tokenized.reason } : {}),
      resolvedWorkTreePath: null,
      candidateWorkTreePaths: [],
      explicitGitDirPaths: [],
      bareGitDirOnly: false,
      hasUnresolvedTarget: true
    };
  }

  const tokens = tokenized.tokens;
  if (tokens.length === 0) {
    return {
      parseReliable: false,
      reason: "Empty Git command line.",
      resolvedWorkTreePath: null,
      candidateWorkTreePaths: [],
      explicitGitDirPaths: [],
      bareGitDirOnly: false,
      hasUnresolvedTarget: true
    };
  }

  let effectiveCwd: string | null = null;
  let sawUnresolvedRelativeC = false;
  let explicitWorkTreeRaw: string | null = null;
  let configCoreWorkTreeRaw: string | null = null;
  let hasUnresolvedConfigEnvWorkTree = false;
  const candidateWorkTreePaths: string[] = [];
  const explicitGitDirRaws: string[] = [];
  const explicitGitDirPaths: string[] = [];
  let sawAnyGitDir = false;

  const applyDashC = (dirValue: string): void => {
    if (dirValue.length === 0 || isDriveRelativeWindowsPath(dirValue)) {
      sawUnresolvedRelativeC = true;
      effectiveCwd = null;
      return;
    }
    if (isAbsoluteWindowsOrPosixPath(dirValue)) {
      effectiveCwd = resolve(dirValue);
      candidateWorkTreePaths.push(effectiveCwd);
    } else if (effectiveCwd !== null) {
      effectiveCwd = resolve(effectiveCwd, dirValue);
      candidateWorkTreePaths.push(effectiveCwd);
    } else {
      sawUnresolvedRelativeC = true;
      effectiveCwd = null;
    }
  };

  const applyConfigPair = (pair: string): void => {
    const eqIdx = pair.indexOf("=");
    const key = (eqIdx >= 0 ? pair.slice(0, eqIdx) : pair).trim().toLowerCase();
    const val = eqIdx >= 0 ? pair.slice(eqIdx + 1) : "";
    if (key === "core.worktree") {
      configCoreWorkTreeRaw = val;
      if (isAbsoluteWindowsOrPosixPath(val)) {
        candidateWorkTreePaths.push(resolve(val));
      }
    }
  };

  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") {
      break;
    }
    if (!token.startsWith("-")) {
      // First non-option token is the Git subcommand; global worktree flags end here.
      break;
    }

    if (token === "-C") {
      const next = tokens[i + 1];
      if (next === undefined) {
        return {
          parseReliable: false,
          reason: "Trailing -C without directory argument.",
          resolvedWorkTreePath: null,
          candidateWorkTreePaths,
          explicitGitDirPaths,
          bareGitDirOnly: false,
          hasUnresolvedTarget: true
        };
      }
      applyDashC(next);
      i += 1;
      continue;
    }
    if (token.startsWith("-C") && token.length > 2) {
      applyDashC(token.slice(2));
      continue;
    }

    if (token === "--work-tree") {
      const next = tokens[i + 1];
      if (next === undefined) {
        return {
          parseReliable: false,
          reason: "Trailing --work-tree without directory argument.",
          resolvedWorkTreePath: null,
          candidateWorkTreePaths,
          explicitGitDirPaths,
          bareGitDirOnly: false,
          hasUnresolvedTarget: true
        };
      }
      explicitWorkTreeRaw = next;
      if (isAbsoluteWindowsOrPosixPath(next)) {
        candidateWorkTreePaths.push(resolve(next));
      }
      i += 1;
      continue;
    }
    if (token.startsWith("--work-tree=")) {
      const val = token.slice("--work-tree=".length);
      explicitWorkTreeRaw = val;
      if (isAbsoluteWindowsOrPosixPath(val)) {
        candidateWorkTreePaths.push(resolve(val));
      }
      continue;
    }

    if (token === "--git-dir") {
      const next = tokens[i + 1];
      if (next === undefined) {
        return {
          parseReliable: false,
          reason: "Trailing --git-dir without directory argument.",
          resolvedWorkTreePath: null,
          candidateWorkTreePaths,
          explicitGitDirPaths,
          bareGitDirOnly: false,
          hasUnresolvedTarget: true
        };
      }
      sawAnyGitDir = true;
      explicitGitDirRaws.push(next);
      i += 1;
      continue;
    }
    if (token.startsWith("--git-dir=")) {
      const val = token.slice("--git-dir=".length);
      sawAnyGitDir = true;
      explicitGitDirRaws.push(val);
      continue;
    }

    if (token === "-c") {
      const next = tokens[i + 1];
      if (next === undefined) {
        return {
          parseReliable: false,
          reason: "Trailing -c without config argument.",
          resolvedWorkTreePath: null,
          candidateWorkTreePaths,
          explicitGitDirPaths,
          bareGitDirOnly: false,
          hasUnresolvedTarget: true
        };
      }
      applyConfigPair(next);
      i += 1;
      continue;
    }
    if (token.startsWith("-c") && token.length > 2) {
      applyConfigPair(token.slice(2));
      continue;
    }

    if (token === "--config-env") {
      const next = tokens[i + 1];
      if (next === undefined) {
        return {
          parseReliable: false,
          reason: "Trailing --config-env without config argument.",
          resolvedWorkTreePath: null,
          candidateWorkTreePaths,
          explicitGitDirPaths,
          bareGitDirOnly: false,
          hasUnresolvedTarget: true
        };
      }
      if (next.toLowerCase().startsWith("core.worktree=")) {
        hasUnresolvedConfigEnvWorkTree = true;
      }
      i += 1;
      continue;
    }
    if (token.startsWith("--config-env=")) {
      const val = token.slice("--config-env=".length).toLowerCase();
      if (val.startsWith("core.worktree=")) {
        hasUnresolvedConfigEnvWorkTree = true;
      }
      continue;
    }

    if (GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      i += 1;
    }
  }

  // Evaluate optional process environment overrides (`GIT_WORK_TREE`, `GIT_DIR`).
  const envWorkTreeRaw =
    processEnv?.["GIT_WORK_TREE"] !== undefined && processEnv["GIT_WORK_TREE"].trim().length > 0
      ? processEnv["GIT_WORK_TREE"].trim()
      : null;
  const envGitDirRaw =
    processEnv?.["GIT_DIR"] !== undefined && processEnv["GIT_DIR"].trim().length > 0
      ? processEnv["GIT_DIR"].trim()
      : null;
  if (envGitDirRaw !== null) {
    sawAnyGitDir = true;
  }

  // REAUDIT3-F02-03 (E1) + REAUDIT4-F02-03 (E5): Resolve ALL --git-dir / GIT_DIR values (including
  // relative paths!) against effectiveCwd after chained -C options, preserving real Git precedence
  // (CLI --git-dir takes precedence over GIT_DIR env for effectiveResolvedGitDir while BOTH are
  // recorded in explicitGitDirPaths so neither can cause a false negative!).
  let hasUnresolvedTarget = sawUnresolvedRelativeC || hasUnresolvedConfigEnvWorkTree;
  let envResolvedGitDir: string | null = null;
  let cliResolvedGitDir: string | null = null;

  const resolveRawGitDir = (rawGd: string): string | null => {
    const trimmedGd = rawGd.trim();
    if (trimmedGd.length === 0 || isDriveRelativeWindowsPath(trimmedGd)) {
      hasUnresolvedTarget = true;
      return null;
    }
    if (isAbsoluteWindowsOrPosixPath(trimmedGd)) {
      const absGd = resolve(trimmedGd);
      explicitGitDirPaths.push(absGd);
      return absGd;
    }
    if (effectiveCwd !== null && !sawUnresolvedRelativeC) {
      const absGd = resolve(effectiveCwd, trimmedGd);
      explicitGitDirPaths.push(absGd);
      return absGd;
    }
    hasUnresolvedTarget = true;
    return null;
  };

  if (envGitDirRaw !== null) {
    envResolvedGitDir = resolveRawGitDir(envGitDirRaw);
  }
  for (const rawGd of explicitGitDirRaws) {
    cliResolvedGitDir = resolveRawGitDir(rawGd);
  }
  const effectiveResolvedGitDir: string | null =
    explicitGitDirRaws.length > 0 ? cliResolvedGitDir : envResolvedGitDir;

  // Resolve effective worktree precedence: --work-tree > GIT_WORK_TREE > -c core.worktree > -C.
  let resolvedWorkTreePath: string | null = null;

  const resolveWorkTreeAgainstCwd = (raw: string): string | null => {
    if (raw.trim().length === 0 || isDriveRelativeWindowsPath(raw)) {
      hasUnresolvedTarget = true;
      return null;
    }
    if (isAbsoluteWindowsOrPosixPath(raw)) {
      const abs = resolve(raw);
      candidateWorkTreePaths.push(abs);
      return abs;
    }
    if (effectiveCwd !== null && !sawUnresolvedRelativeC) {
      const abs = resolve(effectiveCwd, raw);
      candidateWorkTreePaths.push(abs);
      return abs;
    }
    hasUnresolvedTarget = true;
    return null;
  };

  // REAUDIT3-F02-03 (E2): Git resolves relative `core.worktree` against GIT_DIR (NOT process cwd)!
  const resolveConfigCoreWorkTree = (raw: string): string | null => {
    if (raw.trim().length === 0 || isDriveRelativeWindowsPath(raw)) {
      hasUnresolvedTarget = true;
      return null;
    }
    if (isAbsoluteWindowsOrPosixPath(raw)) {
      const abs = resolve(raw);
      candidateWorkTreePaths.push(abs);
      return abs;
    }
    if (effectiveResolvedGitDir !== null && !hasUnresolvedTarget) {
      const abs = resolve(effectiveResolvedGitDir, raw);
      candidateWorkTreePaths.push(abs);
      return abs;
    }
    // Without an explicitly resolved GIT_DIR, Git discovers .git by walking parent directories
    // (including linked worktree `.git` pointer files) -> fail closed!
    hasUnresolvedTarget = true;
    return null;
  };

  if (explicitWorkTreeRaw !== null) {
    resolvedWorkTreePath = resolveWorkTreeAgainstCwd(explicitWorkTreeRaw);
  } else if (envWorkTreeRaw !== null) {
    resolvedWorkTreePath = resolveWorkTreeAgainstCwd(envWorkTreeRaw);
  } else if (configCoreWorkTreeRaw !== null) {
    resolvedWorkTreePath = resolveConfigCoreWorkTree(configCoreWorkTreeRaw);
  } else if (effectiveCwd !== null && !sawUnresolvedRelativeC) {
    resolvedWorkTreePath = effectiveCwd;
  }

  // Bare --git-dir / GIT_DIR without an explicit resolved working tree CANNOT prove disjointness!
  const bareGitDirOnly = sawAnyGitDir && resolvedWorkTreePath === null;
  if (bareGitDirOnly || resolvedWorkTreePath === null) {
    hasUnresolvedTarget = true;
  }

  return {
    parseReliable: true,
    resolvedWorkTreePath: hasUnresolvedTarget ? null : resolvedWorkTreePath,
    candidateWorkTreePaths: [...new Set(candidateWorkTreePaths)],
    explicitGitDirPaths: [...new Set(explicitGitDirPaths)],
    bareGitDirOnly,
    hasUnresolvedTarget
  };
}

/**
 * Extracts provably resolved absolute Git working-tree path(s) from a Git command line.
 * Bare `--git-dir` paths and unresolved relative `-C` / `--work-tree` paths are NOT returned
 * as provably disjoint worktree targets (REAUDIT-F02-03).
 */
export function extractExplicitAbsoluteGitTargetPaths(
  commandLine: string,
  processEnv?: Readonly<Record<string, string | undefined>>
): readonly string[] {
  const analysis = analyzeGitCommandWorktreeAttribution(commandLine, processEnv);
  if (!analysis.parseReliable || analysis.hasUnresolvedTarget || analysis.resolvedWorkTreePath === null) {
    return [];
  }
  return [analysis.resolvedWorkTreePath];
}

interface ResolvedGitWorktreeMetadata {
  readonly worktreeRoot: string;
  readonly worktreeGitDir: string | null;
  readonly commonGitDir: string | null;
  readonly primaryRepoRoot: string | null;
  /** True when a `.git` entry exists on disk but could not be parsed reliably (fail closed). */
  readonly hasUnreadableDotGit: boolean;
}

function resolveCommonDirFromGitDir(gitDirAbs: string): string | null {
  try {
    const commonDirFile = resolve(gitDirAbs, "commondir");
    if (existsSync(commonDirFile) && lstatSync(commonDirFile).isFile()) {
      const commonRel = readFileSync(commonDirFile, "utf8").trim();
      if (commonRel.length > 0) {
        return resolve(gitDirAbs, commonRel);
      }
    }
  } catch {
    // Non-fatal lookup.
  }
  return null;
}

/**
 * Inspects a directory (walking upward to locate `.git` if invoked inside a subdirectory) to resolve
 * canonical worktree root, worktree-specific Git directory, `$GIT_COMMON_DIR`, and primary repo root
 * (REAUDIT4-F02-01).
 */
function inspectGitWorktreeMetadata(dirPath: string): ResolvedGitWorktreeMetadata {
  const startAbs = resolve(dirPath);
  if (!existsSync(startAbs)) {
    return {
      worktreeRoot: startAbs,
      worktreeGitDir: null,
      commonGitDir: null,
      primaryRepoRoot: null,
      hasUnreadableDotGit: false
    };
  }

  let cursor = startAbs;
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGitPath = resolve(cursor, ".git");
    if (existsSync(dotGitPath)) {
      try {
        const stat = lstatSync(dotGitPath);
        if (stat.isDirectory()) {
          return {
            worktreeRoot: cursor,
            worktreeGitDir: dotGitPath,
            commonGitDir: dotGitPath,
            primaryRepoRoot: cursor,
            hasUnreadableDotGit: false
          };
        }
        if (stat.isFile()) {
          const content = readFileSync(dotGitPath, "utf8");
          const match = /^gitdir:\s*(.+)$/im.exec(content);
          if (match !== null && match[1] !== undefined && match[1].trim().length > 0) {
            const worktreeGitDir = resolve(cursor, match[1].trim());
            const commonGitDir = resolveCommonDirFromGitDir(worktreeGitDir) ?? worktreeGitDir;
            const primaryRepoRoot =
              basename(commonGitDir).toLowerCase() === ".git" ? dirname(commonGitDir) : null;
            return {
              worktreeRoot: cursor,
              worktreeGitDir,
              commonGitDir,
              primaryRepoRoot,
              hasUnreadableDotGit: false
            };
          }
          return {
            worktreeRoot: cursor,
            worktreeGitDir: null,
            commonGitDir: null,
            primaryRepoRoot: null,
            hasUnreadableDotGit: true
          };
        }
        return {
          worktreeRoot: cursor,
          worktreeGitDir: null,
          commonGitDir: null,
          primaryRepoRoot: null,
          hasUnreadableDotGit: true
        };
      } catch {
        return {
          worktreeRoot: cursor,
          worktreeGitDir: null,
          commonGitDir: null,
          primaryRepoRoot: null,
          hasUnreadableDotGit: true
        };
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  return {
    worktreeRoot: startAbs,
    worktreeGitDir: null,
    commonGitDir: null,
    primaryRepoRoot: null,
    hasUnreadableDotGit: false
  };
}

function isEqualOrAncestorNormalized(possibleAncestor: string, target: string): boolean {
  const normAnc = normalizeForPathCompare(possibleAncestor);
  const normTgt = normalizeForPathCompare(target);
  return normAnc === normTgt || normTgt.startsWith(`${normAnc}\\`);
}

export interface WindowsGitProcessDetectorDeps {
  readonly platform?: NodeJS.Platform;
  readonly listGitProcesses?: () => Promise<readonly GitProcessInfo[]>;
}

/**
 * Native Windows PowerShell CIM probe for active `git.exe` processes operating against
 * a target worktree path (F02 hardened).
 *
 * Fail-closed classification:
 * 1. If a `git.exe` command line references `targetPath` or an overlapping explicit `-C`/`--work-tree`/`--git-dir`
 *    path -> reports it as an active conflicting Git process (`activeProcesses`).
 * 2. If a `git.exe` command line specifies explicit absolute `-C`/`--work-tree` path(s) that are
 *    positively disjoint from `targetPath` -> safely classified as unrelated.
 * 3. If a `git.exe` process has NO explicit absolute `-C`/`--work-tree` path (for example `git reset`
 *    invoked with `cwd = slot-1` and no `-C`, or an external `git.exe` with unknown target) ->
 *    association CANNOT be disproved reliably -> fails CLOSED (`probeReliable: false`)!
 */
export class WindowsGitProcessDetector implements GitProcessDetector {
  readonly #platform: NodeJS.Platform;
  readonly #listGitProcesses: (() => Promise<readonly GitProcessInfo[]>) | undefined;

  public constructor(deps: WindowsGitProcessDetectorDeps = {}) {
    this.#platform = deps.platform ?? process.platform;
    this.#listGitProcesses = deps.listGitProcesses;
  }

  async #queryLiveWindowsGitProcesses(): Promise<readonly GitProcessInfo[]> {
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^git(\\.exe)?$' } | Select-Object ProcessId, Name, CommandLine",
      "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }"
    ].join("; ");

    const probeEnv = buildSanitizedSubprocessEnv({
      profile: "static_check",
      parentEnv: process.env,
      platform: this.#platform
    });
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: probeEnv }
    );

    const trimmed = stdout.trim();
    const parsed: unknown = trimmed.length === 0 ? [] : JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const results: GitProcessInfo[] = [];
    for (const item of list) {
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const row = item as {
        ProcessId?: unknown;
        Name?: unknown;
        CommandLine?: unknown;
      };
      const pid = typeof row.ProcessId === "number" ? row.ProcessId : -1;
      const name = typeof row.Name === "string" ? row.Name : "git.exe";
      const commandLine = typeof row.CommandLine === "string" ? row.CommandLine : "";
      results.push({ pid, name, commandLine });
    }
    return results;
  }

  public async findActiveGitProcesses(targetPath: string): Promise<GitProcessProbeResult> {
    if (this.#platform !== "win32") {
      return {
        probeReliable: false,
        activeProcesses: [],
        reason: `WindowsGitProcessDetector requires win32 platform (current: ${this.#platform}).`
      };
    }

    const normalizedTarget = normalizeForPathCompare(targetPath);
    const gitMeta = inspectGitWorktreeMetadata(targetPath);

    try {
      const processes =
        this.#listGitProcesses !== undefined
          ? await this.#listGitProcesses()
          : await this.#queryLiveWindowsGitProcesses();

      if (gitMeta.hasUnreadableDotGit && processes.length > 0) {
        return {
          probeReliable: false,
          activeProcesses: processes,
          reason: `Protected worktree "${targetPath}" has an unreadable or malformed .git entry while active Git process(es) exist; failing closed.`
        };
      }

      const confirmedTargetProcesses: GitProcessInfo[] = [];
      const unattributableProcesses: GitProcessInfo[] = [];

      for (const proc of processes) {
        const cmdLine = proc.commandLine ?? "";
        const cmdNormalized = cmdLine.replaceAll("/", "\\").toLowerCase();
        const procEnv = (proc as { readonly env?: Readonly<Record<string, string | undefined>> }).env;
        const analysis = analyzeGitCommandWorktreeAttribution(cmdLine, procEnv);

        const allMentionedAbsPaths = [
          ...analysis.candidateWorkTreePaths,
          ...analysis.explicitGitDirPaths
        ];
        const overlapsTargetWorktree = allMentionedAbsPaths.some((explicitPath) =>
          pathsOverlapNormalized(explicitPath, targetPath)
        );
        const normWorktreeGitDir =
          gitMeta.worktreeGitDir !== null ? normalizeForPathCompare(gitMeta.worktreeGitDir) : null;
        const normCommonGitDir =
          gitMeta.commonGitDir !== null ? normalizeForPathCompare(gitMeta.commonGitDir) : null;
        const overlapsLinkedWorktreeGitDir =
          normWorktreeGitDir !== null &&
          allMentionedAbsPaths.some((explicitPath) => {
            const normExplicit = normalizeForPathCompare(explicitPath);
            // Direct linked-worktree gitdir match if equal to or inside worktreeGitDir.
            return (
              normExplicit === normWorktreeGitDir ||
              normExplicit.startsWith(`${normWorktreeGitDir}\\`)
            );
          });
        const matchesTargetSubstring =
          cmdLine.trim().length > 0 &&
          (cmdNormalized.includes(normalizedTarget) ||
            (normWorktreeGitDir !== null && cmdNormalized.includes(normWorktreeGitDir)));

        if (overlapsTargetWorktree || overlapsLinkedWorktreeGitDir || matchesTargetSubstring) {
          confirmedTargetProcesses.push(proc);
          continue;
        }

        // REAUDIT4-F02-01: Detect ANY shared repository / $GIT_COMMON_DIR / primary-repo overlap!
        // Covers:
        // 1. Explicit `--git-dir` / `GIT_DIR` overlapping commonGitDir or worktreeGitDir (or whose `commondir` matches commonGitDir).
        // 2. Candidate worktree path that is an ancestor of worktreeGitDir or commonGitDir (e.g. `git -C <repoRoot> gc`).
        // 3. Candidate worktree path equal to or inside primaryRepoRoot (e.g. `git -C <repoRoot>/Assets fetch`).
        // 4. Candidate worktree path whose discovered `.git` / `commondir` shares the same commonGitDir or worktreeGitDir!
        let touchesSharedGitMetadata = false;
        if (normCommonGitDir !== null || normWorktreeGitDir !== null) {
          for (const explicitGd of analysis.explicitGitDirPaths) {
            if (
              (gitMeta.commonGitDir !== null &&
                pathsOverlapNormalized(explicitGd, gitMeta.commonGitDir)) ||
              (gitMeta.worktreeGitDir !== null &&
                pathsOverlapNormalized(explicitGd, gitMeta.worktreeGitDir))
            ) {
              touchesSharedGitMetadata = true;
              break;
            }
            const candidateGdCommon = resolveCommonDirFromGitDir(explicitGd);
            if (
              candidateGdCommon !== null &&
              gitMeta.commonGitDir !== null &&
              pathsOverlapNormalized(candidateGdCommon, gitMeta.commonGitDir)
            ) {
              touchesSharedGitMetadata = true;
              break;
            }
          }

          if (!touchesSharedGitMetadata) {
            for (const candWt of analysis.candidateWorkTreePaths) {
              if (
                (gitMeta.worktreeGitDir !== null &&
                  isEqualOrAncestorNormalized(candWt, gitMeta.worktreeGitDir)) ||
                (gitMeta.commonGitDir !== null &&
                  isEqualOrAncestorNormalized(candWt, gitMeta.commonGitDir)) ||
                (gitMeta.primaryRepoRoot !== null &&
                  pathsOverlapNormalized(candWt, gitMeta.primaryRepoRoot))
              ) {
                touchesSharedGitMetadata = true;
                break;
              }
              const candMeta = inspectGitWorktreeMetadata(candWt);
              if (candMeta.hasUnreadableDotGit) {
                touchesSharedGitMetadata = true;
                break;
              }
              if (
                gitMeta.commonGitDir !== null &&
                ((candMeta.commonGitDir !== null &&
                  pathsOverlapNormalized(candMeta.commonGitDir, gitMeta.commonGitDir)) ||
                  (candMeta.worktreeGitDir !== null &&
                    pathsOverlapNormalized(candMeta.worktreeGitDir, gitMeta.commonGitDir)))
              ) {
                touchesSharedGitMetadata = true;
                break;
              }
            }
          }
        }

        if (touchesSharedGitMetadata) {
          unattributableProcesses.push(proc);
          continue;
        }

        // Only consider a running git.exe positively unrelated if:
        // 1. Global option parsing succeeded with zero syntax/quote errors,
        // 2. There are ZERO unresolved relative `-C` / `--git-dir` / `--work-tree` / `-c core.worktree` / env overrides,
        // 3. It has a provably resolved absolute working-tree path (NEVER bare `--git-dir` alone!), AND
        // 4. Both the resolved working-tree path and any explicit/implicit Git metadata are strictly disjoint from targetPath and its shared repository.
        if (
          analysis.parseReliable &&
          !analysis.hasUnresolvedTarget &&
          !analysis.bareGitDirOnly &&
          analysis.resolvedWorkTreePath !== null &&
          !pathsOverlapNormalized(analysis.resolvedWorkTreePath, targetPath)
        ) {
          continue;
        }

        // Association cannot be disproved reliably -> fail closed!
        unattributableProcesses.push(proc);
      }

      if (confirmedTargetProcesses.length > 0) {
        return {
          probeReliable: true,
          activeProcesses: [...confirmedTargetProcesses, ...unattributableProcesses]
        };
      }

      if (unattributableProcesses.length > 0) {
        const summary = unattributableProcesses.map((p) => `${p.name}(${p.pid})`).join(", ");
        return {
          probeReliable: false,
          activeProcesses: unattributableProcesses,
          reason: `Detected active Git process(es) without explicit worktree attribution (${summary}); cannot prove target "${targetPath}" is unaffected.`
        };
      }

      return { probeReliable: true, activeProcesses: [] };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown probe failure";
      return {
        probeReliable: false,
        activeProcesses: [],
        reason: `Failed to inspect running Git processes: ${detail}`
      };
    }
  }
}

/**
 * Deterministic live Git worktree checkout inspector (P4-T03).
 *
 * Uses `git worktree list --porcelain` as authoritative live checkout evidence instead of
 * trusting cached PostgreSQL slot metadata alone. Reports primary checkout state, fixed
 * secondary slot state, detached HEAD status, branch ownership, dirty worktrees, Unity/Git
 * liveness, and holding leases (`active` and `recovery_blocked`).
 */
export class WorktreeCheckoutInspector {
  readonly #repoRoot: string;
  readonly #worktreesRoot: string;
  readonly #slotIds: readonly string[];
  readonly #slotResourceType: LeaseResourceType;
  readonly #repos: FactoryRepositories;
  readonly #git: GitCommandRunner;
  readonly #unityDetector: UnityProcessDetector;
  readonly #gitProcessDetector: GitProcessDetector;

  public constructor(
    config: WorktreeCheckoutInspectorConfig,
    deps: {
      readonly repos: FactoryRepositories;
      readonly git?: GitCommandRunner;
      readonly unityDetector?: UnityProcessDetector;
      readonly gitProcessDetector?: GitProcessDetector;
    }
  ) {
    const uniqueSlotIds = [
      ...new Set(config.slotIds.map((id) => id.trim()).filter((id) => id.length > 0))
    ];
    if (uniqueSlotIds.length === 0) {
      throw new WorktreeError(
        "WT_INVALID_SLOT",
        "WorktreeCheckoutInspector requires at least one non-empty slotId."
      );
    }

    this.#repoRoot = resolve(config.repoRoot);
    this.#worktreesRoot = resolve(config.worktreesRoot);
    this.#slotIds = uniqueSlotIds;
    this.#slotResourceType = config.slotResourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;
    this.#repos = deps.repos;
    this.#git = deps.git ?? new ChildProcessGitRunner();
    this.#unityDetector = deps.unityDetector ?? new WindowsUnityProcessDetector();
    this.#gitProcessDetector = deps.gitProcessDetector ?? new WindowsGitProcessDetector();
  }

  public get repoRoot(): string {
    return this.#repoRoot;
  }

  public get worktreesRoot(): string {
    return this.#worktreesRoot;
  }

  public get slotIds(): readonly string[] {
    return this.#slotIds;
  }

  public resolveSlotPath(slotId: string): string {
    return resolve(this.#worktreesRoot, slotId);
  }

  public async listLivePorcelainEntries(): Promise<readonly GitWorktreeListEntry[]> {
    const res = await this.#git.exec(["worktree", "list", "--porcelain"], this.#repoRoot);
    if (res.exitCode !== 0) {
      throw new WorktreeError(
        "WT_GIT_COMMAND_FAILED",
        `git worktree list --porcelain failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
        { worktreePath: this.#repoRoot, exitCode: res.exitCode }
      );
    }
    return parseWorktreeListPorcelain(res.stdout);
  }

  public async inspectCluster(
    projectId: string,
    options?: {
      readonly resolveBranchResourceKey?: (branchName: string) => string;
    }
  ): Promise<WorktreeClusterInspection> {
    const rawEntries = await this.listLivePorcelainEntries();

    const primaryEntry = rawEntries.find((entry) =>
      worktreePathsEqual(entry.worktreePath, this.#repoRoot)
    );
    const primaryCheckout: PrimaryCheckoutState | null =
      primaryEntry !== undefined
        ? {
            worktreePath: primaryEntry.worktreePath,
            headSha: primaryEntry.headSha,
            currentBranch: stripRefsHeads(primaryEntry.branchRef),
            detached: primaryEntry.detached,
            bare: primaryEntry.bare,
            locked: primaryEntry.locked,
            prunable: primaryEntry.prunable
          }
        : null;

    const holdingSlotTypeLeases = await this.#repos.telemetryLeases.listHoldingLeases(
      projectId,
      this.#slotResourceType
    );
    const extraWorktreeSlotLeases =
      this.#slotResourceType !== "worktree_slot"
        ? await this.#repos.telemetryLeases.listHoldingLeases(projectId, "worktree_slot")
        : [];
    const allSlotLeases = [...holdingSlotTypeLeases, ...extraWorktreeSlotLeases];
    const holdingFeatureBranchLeases = await this.#repos.telemetryLeases.listHoldingLeases(
      projectId,
      "feature_branch"
    );

    const matchedEntryPaths = new Set<string>();
    if (primaryEntry !== undefined) {
      matchedEntryPaths.add(normalizeForPathCompare(primaryEntry.worktreePath));
    }

    const slots: WorktreeSlotCheckoutState[] = [];
    for (const slotId of this.#slotIds) {
      const slotPath = this.resolveSlotPath(slotId);
      const existsOnDisk = existsSync(slotPath);
      const registered = rawEntries.find((entry) => worktreePathsEqual(entry.worktreePath, slotPath));
      if (registered !== undefined) {
        matchedEntryPaths.add(normalizeForPathCompare(registered.worktreePath));
      }

      const isIsolatedSecondaryWorktree =
        registered !== undefined && !worktreePathsEqual(registered.worktreePath, this.#repoRoot);
      const currentBranch = registered !== undefined ? stripRefsHeads(registered.branchRef) : null;
      const detached = registered?.detached ?? false;

      let gitStatus = null;
      if (existsOnDisk && isIsolatedSecondaryWorktree) {
        const statusRes = await this.#git.exec(
          ["status", "--porcelain", "-z", "--untracked-files=all"],
          slotPath
        );
        if (statusRes.exitCode === 0) {
          gitStatus = parseGitStatusPorcelainZ(statusRes.stdout);
        }
      }

      const unityProbe = await this.#unityDetector.findActiveUnityProcesses(slotPath);
      const gitProcessProbe = await this.#gitProcessDetector.findActiveGitProcesses(slotPath);

      const holdingSlotLeases: ResourceLeaseRecord[] = allSlotLeases.filter(
        (lease) =>
          lease.slotId === slotId ||
          lease.resourceKey === slotId ||
          lease.resourceKey === `${projectId}:${slotId}`
      );

      const holdingBranchLeases: ResourceLeaseRecord[] =
        currentBranch !== null
          ? holdingFeatureBranchLeases.filter((lease) => {
              const resolvedKey = options?.resolveBranchResourceKey?.(currentBranch);
              return (
                lease.slotId === currentBranch ||
                lease.resourceKey === currentBranch ||
                lease.resourceKey === `${projectId}:${currentBranch}` ||
                (resolvedKey !== undefined && lease.resourceKey === resolvedKey)
              );
            })
          : [];

      const combinedLeases = [...holdingSlotLeases, ...holdingBranchLeases];
      const hasActiveLease = combinedLeases.some((lease) => lease.status === "active");
      const hasRecoveryBlockedLease = combinedLeases.some(
        (lease) => lease.status === "recovery_blocked"
      );
      const isClean = gitStatus !== null && gitStatus.clean;

      const unsafeReasons: string[] = [];
      if (!existsOnDisk) {
        unsafeReasons.push(`worktree directory "${slotPath}" does not exist on disk`);
      }
      if (registered === undefined) {
        unsafeReasons.push(`slot "${slotId}" is not registered in git worktree list`);
      } else if (!isIsolatedSecondaryWorktree) {
        unsafeReasons.push(`slot "${slotId}" resolves to primary repository root`);
      }
      if (registered?.locked) {
        unsafeReasons.push(`slot "${slotId}" is locked in Git worktree metadata`);
      }
      if (registered?.prunable) {
        unsafeReasons.push(`slot "${slotId}" is marked prunable in Git worktree metadata`);
      }
      if (existsOnDisk && isIsolatedSecondaryWorktree && gitStatus === null) {
        unsafeReasons.push(`failed to read live git status for slot "${slotId}"`);
      } else if (gitStatus !== null && !gitStatus.clean) {
        unsafeReasons.push(`slot "${slotId}" working tree is dirty`);
      }
      if (!unityProbe.probeReliable) {
        unsafeReasons.push(
          `Unity process probe unreliable for slot "${slotId}": ${unityProbe.reason ?? "unknown"}`
        );
      } else if (unityProbe.activeProcesses.length > 0) {
        unsafeReasons.push(
          `active Unity process(es) in slot "${slotId}": ${unityProbe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ")}`
        );
      }
      if (!gitProcessProbe.probeReliable) {
        unsafeReasons.push(
          `Git process probe unreliable for slot "${slotId}": ${gitProcessProbe.reason ?? "unknown"}`
        );
      } else if (gitProcessProbe.activeProcesses.length > 0) {
        unsafeReasons.push(
          `active Git process(es) in slot "${slotId}": ${gitProcessProbe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ")}`
        );
      }
      if (hasRecoveryBlockedLease) {
        unsafeReasons.push(`slot "${slotId}" or its branch holds a recovery_blocked lease`);
      }
      if (hasActiveLease) {
        unsafeReasons.push(`slot "${slotId}" or its branch holds an active lease`);
      }

      slots.push({
        slotId,
        worktreePath: slotPath,
        existsOnDisk,
        registeredInGit: registered !== undefined,
        isIsolatedSecondaryWorktree,
        headSha: registered?.headSha ?? null,
        currentBranch,
        detached,
        locked: registered?.locked ?? false,
        prunable: registered?.prunable ?? false,
        gitStatus,
        isClean,
        unityProbe,
        gitProcessProbe,
        holdingSlotLeases,
        holdingBranchLeases,
        hasActiveLease,
        hasRecoveryBlockedLease,
        isSafeIdle: unsafeReasons.length === 0,
        unsafeReasons
      });
    }

    const unmanagedWorktrees = rawEntries.filter(
      (entry) => !matchedEntryPaths.has(normalizeForPathCompare(entry.worktreePath))
    );

    return {
      repoRoot: this.#repoRoot,
      worktreesRoot: this.#worktreesRoot,
      primaryCheckout,
      slots,
      unmanagedWorktrees,
      rawEntries,
      holdingFeatureBranchLeases
    };
  }

  public findBranchOwnership(
    inspection: WorktreeClusterInspection,
    branchName: string
  ): BranchCheckoutOwnership {
    const cleanBranch = stripRefsHeads(branchName.trim()) ?? branchName.trim();
    const checkedOutInPrimary =
      inspection.primaryCheckout !== null &&
      inspection.primaryCheckout.currentBranch === cleanBranch;
    const owningSlots = inspection.slots.filter((slot) => slot.currentBranch === cleanBranch);
    const unmanagedOwners = inspection.unmanagedWorktrees.filter(
      (entry) => stripRefsHeads(entry.branchRef) === cleanBranch
    );
    const totalOwners =
      (checkedOutInPrimary ? 1 : 0) + owningSlots.length + unmanagedOwners.length;

    return {
      branchName: cleanBranch,
      checkedOutInPrimary,
      owningSlots,
      unmanagedOwners,
      conflictingMultipleCheckouts: totalOwners > 1
    };
  }

  /**
   * Resolves sticky feature-to-slot affinity purely from live `git worktree list --porcelain`
   * ownership, worktree cleanliness, Unity/Git liveness, and holding lease state.
   */
  public resolveStickyAffinity(
    inspection: WorktreeClusterInspection,
    branchName: string
  ): StickyAffinityResolution {
    const ownership = this.findBranchOwnership(inspection, branchName);

    if (ownership.checkedOutInPrimary && inspection.primaryCheckout !== null) {
      return {
        status: "primary_repo_conflict",
        primaryCheckout: inspection.primaryCheckout,
        reason: `Feature branch "${ownership.branchName}" is checked out in primary repository "${inspection.primaryCheckout.worktreePath}". Primary repo checkout is never mutated automatically.`
      };
    }

    if (ownership.unmanagedOwners.length > 0 || ownership.conflictingMultipleCheckouts) {
      return {
        status: "ownership_conflict",
        ownership,
        reason: `Feature branch "${ownership.branchName}" has conflicting or unmanaged worktree checkout ownership.`
      };
    }

    if (ownership.owningSlots.length === 0) {
      return {
        status: "unowned",
        reason: `Feature branch "${ownership.branchName}" is not currently checked out in any worktree.`
      };
    }

    const slot = ownership.owningSlots[0]!;
    const blockedLeases = [...slot.holdingSlotLeases, ...slot.holdingBranchLeases].filter(
      (lease) => lease.status === "recovery_blocked"
    );
    if (blockedLeases.length > 0) {
      return {
        status: "blocked_for_recovery",
        slot,
        blockedLeases,
        reason: `Sticky slot "${slot.slotId}" holding "${ownership.branchName}" is recovery_blocked.`
      };
    }

    const activeLeases = [...slot.holdingSlotLeases, ...slot.holdingBranchLeases].filter(
      (lease) => lease.status === "active"
    );
    if (activeLeases.length > 0) {
      return {
        status: "slots_busy",
        slot,
        activeLeases,
        reason: `Sticky slot "${slot.slotId}" holding "${ownership.branchName}" is actively leased.`
      };
    }

    if (!slot.isSafeIdle) {
      return {
        status: "unsafe_slot",
        slot,
        unsafeReasons: slot.unsafeReasons,
        reason: `Sticky slot "${slot.slotId}" holding "${ownership.branchName}" is unsafe for reuse: ${slot.unsafeReasons.join("; ")}`
      };
    }

    return {
      status: "sticky_slot",
      slot,
      reason: `Sticky slot "${slot.slotId}" already owns clean idle checkout of "${ownership.branchName}"; preserving warm Library/ cache.`
    };
  }
}
