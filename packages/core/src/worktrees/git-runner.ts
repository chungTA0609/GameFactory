import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import { redactSecretsFromText } from "../config/secrets.js";
import { WorktreeError } from "./errors.js";
import type {
  GitCommandRunner,
  GitExecResult,
  GitWorkingTreeStatus,
  GitWorktreeListEntry
} from "./types.js";

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const FEATURE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/i;

const EXCLUDED_CACHE_DIRECTORY_SEGMENTS = new Set([
  "library",
  "temp",
  "obj",
  "logs",
  "usersettings",
  "memorycaptures",
  "recordings",
  "build",
  "builds",
  ".utmp",
  "node_modules",
  ".git"
]);

const EXCLUDED_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.(?:keystore|jks|p12|mobileprovision|pem|key|csproj|unityproj|sln|suo|user|userprefs|pidb|pdb|mdb|apk|aab|ipa|unitypackage)$/i
];

export class ChildProcessGitRunner implements GitCommandRunner {
  readonly #gitExecutable: string;
  readonly #sourceEnv: Readonly<Record<string, string | undefined>> | undefined;

  public constructor(
    gitExecutable = "git",
    sourceEnv?: Readonly<Record<string, string | undefined>>
  ) {
    this.#gitExecutable = gitExecutable;
    this.#sourceEnv = sourceEnv;
  }

  public async exec(args: readonly string[], cwd: string): Promise<GitExecResult> {
    try {
      const sanitizedEnv = buildSanitizedSubprocessEnv({
        profile: "static_check",
        parentEnv: this.#sourceEnv ?? process.env,
        platform: process.platform
      });
      const effectiveArgs =
        /^(?:.*[/\\])?git(?:\.exe)?$/i.test(this.#gitExecutable.trim()) && args[0] !== "-C"
          ? ["-C", cwd, ...args]
          : [...args];
      const { stdout, stderr } = await execFileAsync(this.#gitExecutable, effectiveArgs, {
        cwd,
        windowsHide: true,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        env: sanitizedEnv
      });
      return {
        exitCode: 0,
        stdout: stdout ?? "",
        stderr: stderr ?? ""
      };
    } catch (error) {
      const errObj = error as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        message?: unknown;
      };
      if (typeof errObj.code === "number") {
        return {
          exitCode: errObj.code,
          stdout: typeof errObj.stdout === "string" ? errObj.stdout : "",
          stderr: typeof errObj.stderr === "string" ? errObj.stderr : ""
        };
      }
      const msg = redactSecretsFromText(
        typeof errObj.message === "string" ? errObj.message : "Failed to execute git command"
      );
      throw new WorktreeError("WT_GIT_COMMAND_FAILED", `git ${args.join(" ")} failed: ${msg}`, {
        exitCode: null
      });
    }
  }
}

export function resolveFeatureBranchName(
  featureId: string,
  pattern = "feat/<feature-id>"
): string {
  if (!FEATURE_ID_PATTERN.test(featureId)) {
    throw new WorktreeError(
      "WT_INVALID_BRANCH_NAME",
      `Invalid feature_id "${featureId}" for Option A feature branch.`,
      { branch: featureId }
    );
  }
  const branch = pattern.replace("<feature-id>", featureId);
  if (
    !SAFE_BRANCH_PATTERN.test(branch) ||
    branch.includes("..") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock")
  ) {
    throw new WorktreeError(
      "WT_INVALID_BRANCH_NAME",
      `Resolved feature branch "${branch}" is not a safe Git branch name.`,
      { branch }
    );
  }
  return branch;
}

export function assertValidCommitSha(ref: string, label = "before_task_ref"): string {
  const trimmed = ref.trim();
  if (!COMMIT_SHA_PATTERN.test(trimmed)) {
    throw new WorktreeError(
      "WT_BEFORE_REF_MISSING",
      `${label} must be a 40-character hexadecimal Git commit SHA (received "${ref}").`,
      { beforeTaskRef: ref }
    );
  }
  return trimmed.toLowerCase();
}

export function unquoteGitPath(rawPath: string): string {
  if (rawPath.length < 2 || !rawPath.startsWith('"') || !rawPath.endsWith('"')) {
    return rawPath;
  }
  const inner = rawPath.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== "\\" || i + 1 >= inner.length) {
      const cp = inner.codePointAt(i)!;
      const charStr = String.fromCodePoint(cp);
      if (cp > 0xffff) {
        i += 1;
      }
      for (const b of Buffer.from(charStr, "utf8")) {
        bytes.push(b);
      }
      continue;
    }
    if (i + 3 < inner.length && /^[0-3][0-7]{2}$/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    const next = inner[i + 1]!;
    i += 1;
    switch (next) {
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      default:
        for (const b of Buffer.from(next, "utf8")) {
          bytes.push(b);
        }
        break;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Normalizes a verbatim path emitted by Git `-z` commands without trimming
 * valid leading/trailing spaces or stripping literal quote characters.
 */
export function normalizeGitNullPath(rawPath: string): string {
  return rawPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function normalizeRepoRelativePath(rawPath: string): string {
  return unquoteGitPath(rawPath).replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Returns true if the repository-relative path targets an excluded Unity cache
 * (Library/, Temp/, Obj/, etc.), build/IDE artifact, node_modules, or secret file.
 * Unity-generated source files and `.meta` files return false (permitted for tracking).
 */
export function isExcludedCacheOrSecretPath(rawPath: string): boolean {
  const normalized = normalizeRepoRelativePath(rawPath);
  if (normalized.trim().length === 0) {
    return true;
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (EXCLUDED_CACHE_DIRECTORY_SEGMENTS.has(lower)) {
      return true;
    }
  }
  const filename = segments[segments.length - 1] ?? "";
  for (const pattern of EXCLUDED_FILE_PATTERNS) {
    if (pattern.test(filename)) {
      return true;
    }
  }
  return false;
}

/**
 * Parses NUL-delimited path output from Git commands such as:
 * - `git diff --cached --name-only --no-renames -z`
 * - `git diff --name-only --diff-filter=U -z`
 * Preserves spaces, non-ASCII UTF-8 characters, quotes, and filenames containing ` -> `.
 */
export function parseGitNullPaths(stdout: string): readonly string[] {
  const paths: string[] = [];
  for (const token of stdout.split("\0")) {
    if (token.length === 0) {
      continue;
    }
    paths.push(normalizeGitNullPath(token));
  }
  return paths;
}

export function parseWorktreeListPorcelain(stdout: string): readonly GitWorktreeListEntry[] {
  const entries: GitWorktreeListEntry[] = [];
  const blocks = stdout
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  for (const block of blocks) {
    let worktreePath = "";
    let headSha: string | null = null;
    let branchRef: string | null = null;
    let bare = false;
    let detached = false;
    let locked = false;
    let prunable = false;

    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        worktreePath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        headSha = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        branchRef = line.slice("branch ".length).trim();
      } else if (line === "bare") {
        bare = true;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
      }
    }

    if (worktreePath.length > 0) {
      entries.push({
        worktreePath,
        headSha,
        branchRef,
        bare,
        detached,
        locked,
        prunable
      });
    }
  }

  return entries;
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function recordPorcelainStatusEntry(
  x: string,
  y: string,
  primaryPath: string,
  originalPath: string | null,
  buckets: {
    readonly stagedPaths: string[];
    readonly unstagedPaths: string[];
    readonly untrackedPaths: string[];
    readonly conflictedPaths: string[];
  }
): void {
  if (x === "?" && y === "?") {
    pushUnique(buckets.untrackedPaths, primaryPath);
    return;
  }

  if (
    x === "U" ||
    y === "U" ||
    (x === "A" && y === "A") ||
    (x === "D" && y === "D")
  ) {
    pushUnique(buckets.conflictedPaths, primaryPath);
    if (originalPath !== null) {
      pushUnique(buckets.conflictedPaths, originalPath);
    }
    return;
  }

  if (x !== " ") {
    // For staged renames/copies (R/C), include BOTH source and destination paths
    // so downstream scope guardrails never miss an out-of-scope file move/copy.
    if (originalPath !== null && (x === "R" || x === "C")) {
      pushUnique(buckets.stagedPaths, originalPath);
    }
    pushUnique(buckets.stagedPaths, primaryPath);
  }

  if (y !== " ") {
    if (originalPath !== null && (y === "R" || y === "C")) {
      pushUnique(buckets.unstagedPaths, originalPath);
    }
    pushUnique(buckets.unstagedPaths, primaryPath);
  }
}

/**
 * Parses NUL-delimited `git status --porcelain -z --untracked-files=all` output.
 *
 * Porcelain v1 `-z` specification:
 * - Normal entry: `XY <path>\0`
 * - Rename/Copy (`R`/`C` in X or Y): `XY <new-path>\0<orig-path>\0`
 *
 * Emits BOTH source and destination paths for renames/copies without trimming
 * valid filename characters or relying on quote unescaping.
 */
export function parseGitStatusPorcelainZ(stdout: string): GitWorkingTreeStatus {
  const stagedPaths: string[] = [];
  const unstagedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  const conflictedPaths: string[] = [];

  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length < 4) {
      continue;
    }

    const x = token[0]!;
    const y = token[1]!;
    const primaryPath = normalizeGitNullPath(token.slice(3));
    const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";

    let originalPath: string | null = null;
    if (isRenameOrCopy && i + 1 < tokens.length) {
      const nextToken = tokens[i + 1]!;
      if (nextToken.length > 0) {
        originalPath = normalizeGitNullPath(nextToken);
        i += 1;
      }
    }

    recordPorcelainStatusEntry(x, y, primaryPath, originalPath, {
      stagedPaths,
      unstagedPaths,
      untrackedPaths,
      conflictedPaths
    });
  }

  const clean =
    stagedPaths.length === 0 &&
    unstagedPaths.length === 0 &&
    untrackedPaths.length === 0 &&
    conflictedPaths.length === 0;

  return {
    clean,
    stagedPaths,
    unstagedPaths,
    untrackedPaths,
    conflictedPaths
  };
}

function splitPorcelainRenameArrow(payload: string): readonly [string, string] | null {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i <= payload.length - 4; i += 1) {
    const ch = payload[i]!;
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (payload.startsWith(" -> ", i)) {
      return [payload.slice(0, i), payload.slice(i + 4)];
    }
  }
  return null;
}

/**
 * Parses newline-delimited `git status --porcelain` output (retained for compatibility).
 * Machine-parsed paths should prefer `git status --porcelain -z` with `parseGitStatusPorcelainZ`.
 */
export function parseGitStatusPorcelain(stdout: string): GitWorkingTreeStatus {
  const stagedPaths: string[] = [];
  const unstagedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  const conflictedPaths: string[] = [];

  const lines = stdout
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.length >= 4);

  for (const line of lines) {
    const x = line[0]!;
    const y = line[1]!;
    const rawPayload = line.slice(3);
    const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";

    let primaryPath: string;
    let originalPath: string | null = null;

    if (isRenameOrCopy) {
      const split = splitPorcelainRenameArrow(rawPayload);
      if (split !== null) {
        originalPath = normalizeRepoRelativePath(split[0]);
        primaryPath = normalizeRepoRelativePath(split[1]);
      } else {
        primaryPath = normalizeRepoRelativePath(rawPayload);
      }
    } else {
      primaryPath = normalizeRepoRelativePath(rawPayload);
    }

    recordPorcelainStatusEntry(x, y, primaryPath, originalPath, {
      stagedPaths,
      unstagedPaths,
      untrackedPaths,
      conflictedPaths
    });
  }

  const clean =
    stagedPaths.length === 0 &&
    unstagedPaths.length === 0 &&
    untrackedPaths.length === 0 &&
    conflictedPaths.length === 0;

  return {
    clean,
    stagedPaths,
    unstagedPaths,
    untrackedPaths,
    conflictedPaths
  };
}
