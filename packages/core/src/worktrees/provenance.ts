import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertValidCommitSha,
  ChildProcessGitRunner,
  parseGitStatusPorcelainZ
} from "./git-runner.js";
import type { GitCommandRunner, GitWorkingTreeStatus } from "./types.js";

export type WorktreeSourceProvenanceErrorCode =
  | "CI_BUILD_WORKTREE_INVALID"
  | "CI_BUILD_WORKTREE_MISMATCH"
  | "CI_BUILD_BRANCH_MISMATCH"
  | "CI_BUILD_HEAD_UNRESOLVABLE"
  | "CI_BUILD_PROVENANCE_MISMATCH"
  | "CI_BUILD_DIRTY_WORKTREE"
  | "CI_BUILD_GIT_FAILED";

export interface VerifyWorktreeSourceProvenanceInput {
  /** On-disk worktree directory actually used by the build. */
  readonly worktreePath: string;
  /** Expected primary repository root (used to confirm the worktree belongs to the intended Git repo). */
  readonly expectedRepoRoot?: string;
  /** When true and expectedRepoRoot is provided, refuses running directly in the primary repo root. Defaults to true. */
  readonly requireIsolatedWorktree?: boolean;
  /** Expected checked-out branch name (e.g. "feat/phase3-integration-probe"). Rejects detached HEAD when set. */
  readonly expectedBranch?: string;
  /** Expected full 40-hex Git commit SHA (e.g. beforeTaskRef pre-build or verified pre-build HEAD post-build). */
  readonly expectedCommitSha?: string;
  /** When true (default), rejects any staged, unstaged, untracked (non-ignored), or conflicted working-tree changes. */
  readonly requireCleanTree?: boolean;
  /** Optional Git runner override for deterministic tests. */
  readonly git?: GitCommandRunner;
}

export interface VerifiedWorktreeSourceProvenanceOk {
  readonly ok: true;
  readonly canonicalWorktreePath: string;
  readonly canonicalGitCommonDir: string;
  readonly branchName: string | null;
  readonly commitSha: string;
  readonly clean: boolean;
}

export interface VerifiedWorktreeSourceProvenanceFailure {
  readonly ok: false;
  readonly errorCode: WorktreeSourceProvenanceErrorCode;
  readonly reason: string;
  readonly observedCommitSha: string | null;
  readonly observedBranch: string | null;
  readonly dirtyPaths: readonly string[];
}

export type WorktreeSourceProvenanceResult =
  | VerifiedWorktreeSourceProvenanceOk
  | VerifiedWorktreeSourceProvenanceFailure;

function canonicalizeExistingDirectory(rawPath: string): string | null {
  const abs = resolve(rawPath);
  if (!existsSync(abs)) {
    return null;
  }
  try {
    const stat = statSync(abs);
    if (!stat.isDirectory()) {
      return null;
    }
    return realpathSync.native(abs);
  } catch {
    return null;
  }
}

function canonicalizeExistingPath(rawPath: string): string | null {
  const abs = resolve(rawPath);
  if (!existsSync(abs)) {
    return null;
  }
  try {
    return realpathSync.native(abs);
  } catch {
    return null;
  }
}

function sameFsPath(a: string, b: string): boolean {
  const normA = resolve(a).replaceAll("/", "\\").replace(/\\+$/, "");
  const normB = resolve(b).replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function collectDirtyPaths(status: GitWorkingTreeStatus): readonly string[] {
  return [
    ...status.stagedPaths,
    ...status.unstagedPaths,
    ...status.untrackedPaths,
    ...status.conflictedPaths
  ];
}

/**
 * Verifies authoritative Git source provenance directly against the on-disk worktree
 * used by a Factory build (P3H-002).
 *
 * Enforces fail-closed:
 * 1. Worktree directory exists and is the exact Git toplevel (never a subdirectory or unrelated repo).
 * 2. When `expectedRepoRoot` is supplied, confirms the worktree shares the exact Git common dir
 *    and (by default) is an isolated secondary worktree distinct from the primary repo root.
 * 3. When `expectedBranch` is supplied, confirms HEAD is attached to that exact branch.
 * 4. Resolves full 40-hex commit SHA via `git rev-parse --verify HEAD^{commit}` and verifies
 *    it matches `expectedCommitSha` when supplied (never substituting branch names or Control Plane HEAD).
 * 5. When `requireCleanTree` is enabled (default), verifies `git status --porcelain=v1 -z --untracked-files=all`
 *    is clean (respecting `.gitignore` so ignored Unity `Library/` caches do not cause false failures).
 */
export async function verifyWorktreeSourceProvenance(
  input: VerifyWorktreeSourceProvenanceInput
): Promise<WorktreeSourceProvenanceResult> {
  const git = input.git ?? new ChildProcessGitRunner();
  const requireIsolatedWorktree = input.requireIsolatedWorktree ?? true;
  const requireCleanTree = input.requireCleanTree ?? true;

  const fail = (
    errorCode: WorktreeSourceProvenanceErrorCode,
    reason: string,
    observed: {
      readonly commitSha?: string | null;
      readonly branch?: string | null;
      readonly dirtyPaths?: readonly string[];
    } = {}
  ): VerifiedWorktreeSourceProvenanceFailure => ({
    ok: false,
    errorCode,
    reason,
    observedCommitSha: observed.commitSha ?? null,
    observedBranch: observed.branch ?? null,
    dirtyPaths: observed.dirtyPaths ?? []
  });

  if (input.worktreePath.trim().length === 0) {
    return fail("CI_BUILD_WORKTREE_INVALID", "Build worktree path must be a non-empty directory path.");
  }

  const canonicalWorktree = canonicalizeExistingDirectory(input.worktreePath);
  if (canonicalWorktree === null) {
    return fail(
      "CI_BUILD_WORKTREE_INVALID",
      `Build worktree path "${input.worktreePath}" does not exist as a directory.`
    );
  }

  // 1. Verify worktreePath is the exact Git worktree toplevel.
  let toplevelRes;
  try {
    toplevelRes = await git.exec(["rev-parse", "--show-toplevel"], canonicalWorktree);
  } catch (error) {
    return fail(
      "CI_BUILD_GIT_FAILED",
      `Failed to invoke git rev-parse --show-toplevel in "${canonicalWorktree}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (toplevelRes.exitCode !== 0 || toplevelRes.stdout.trim().length === 0) {
    return fail(
      "CI_BUILD_WORKTREE_INVALID",
      `Directory "${canonicalWorktree}" is not a valid Git worktree (exit ${toplevelRes.exitCode}): ${toplevelRes.stderr.trim() || "no git toplevel"}.`
    );
  }
  const canonicalToplevel = canonicalizeExistingDirectory(toplevelRes.stdout.trim());
  if (canonicalToplevel === null || !sameFsPath(canonicalToplevel, canonicalWorktree)) {
    return fail(
      "CI_BUILD_WORKTREE_MISMATCH",
      `Build worktree "${canonicalWorktree}" disagrees with Git toplevel "${toplevelRes.stdout.trim()}".`
    );
  }

  // 2. Verify Git common directory and repository identity.
  let commonDirRes;
  try {
    commonDirRes = await git.exec(["rev-parse", "--git-common-dir"], canonicalWorktree);
  } catch (error) {
    return fail(
      "CI_BUILD_GIT_FAILED",
      `Failed to invoke git rev-parse --git-common-dir in "${canonicalWorktree}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (commonDirRes.exitCode !== 0 || commonDirRes.stdout.trim().length === 0) {
    return fail(
      "CI_BUILD_GIT_FAILED",
      `Could not resolve Git common directory for worktree "${canonicalWorktree}" (exit ${commonDirRes.exitCode}).`
    );
  }
  const resolvedWorktreeCommonDir = resolve(canonicalWorktree, commonDirRes.stdout.trim());
  const canonicalWorktreeCommonDir =
    canonicalizeExistingPath(resolvedWorktreeCommonDir) ?? resolvedWorktreeCommonDir;

  if (input.expectedRepoRoot !== undefined) {
    const canonicalExpectedRepo = canonicalizeExistingDirectory(input.expectedRepoRoot);
    if (canonicalExpectedRepo === null) {
      return fail(
        "CI_BUILD_WORKTREE_MISMATCH",
        `Expected repository root "${input.expectedRepoRoot}" does not exist as a directory.`
      );
    }

    if (requireIsolatedWorktree && sameFsPath(canonicalWorktree, canonicalExpectedRepo)) {
      return fail(
        "CI_BUILD_WORKTREE_MISMATCH",
        `Refusing build in primary repository root "${canonicalExpectedRepo}"; an isolated worktree is required.`
      );
    }

    let repoCommonDirRes;
    try {
      repoCommonDirRes = await git.exec(["rev-parse", "--git-common-dir"], canonicalExpectedRepo);
    } catch (error) {
      return fail(
        "CI_BUILD_GIT_FAILED",
        `Failed to resolve Git common dir for repository "${canonicalExpectedRepo}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (repoCommonDirRes.exitCode !== 0 || repoCommonDirRes.stdout.trim().length === 0) {
      return fail(
        "CI_BUILD_WORKTREE_MISMATCH",
        `Expected repository root "${canonicalExpectedRepo}" is not a valid Git repository.`
      );
    }
    const resolvedRepoCommonDir = resolve(canonicalExpectedRepo, repoCommonDirRes.stdout.trim());
    const canonicalRepoCommonDir =
      canonicalizeExistingPath(resolvedRepoCommonDir) ?? resolvedRepoCommonDir;

    if (!sameFsPath(canonicalWorktreeCommonDir, canonicalRepoCommonDir)) {
      return fail(
        "CI_BUILD_WORKTREE_MISMATCH",
        `Build worktree "${canonicalWorktree}" belongs to Git repository "${canonicalWorktreeCommonDir}", not expected repository "${canonicalRepoCommonDir}".`
      );
    }
  }

  // 3. Resolve full HEAD commit SHA directly from the worktree.
  let headRes;
  try {
    headRes = await git.exec(["rev-parse", "--verify", "HEAD^{commit}"], canonicalWorktree);
  } catch (error) {
    return fail(
      "CI_BUILD_GIT_FAILED",
      `Failed to invoke git rev-parse HEAD^{commit} in "${canonicalWorktree}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (headRes.exitCode !== 0) {
    return fail(
      "CI_BUILD_HEAD_UNRESOLVABLE",
      `Could not resolve Git HEAD commit in worktree "${canonicalWorktree}" (exit ${headRes.exitCode}): ${headRes.stderr.trim() || "unresolvable HEAD"}.`
    );
  }

  let observedCommitSha: string;
  try {
    observedCommitSha = assertValidCommitSha(headRes.stdout, "verified_worktree_head");
  } catch (error) {
    return fail(
      "CI_BUILD_HEAD_UNRESOLVABLE",
      `Resolved Git HEAD in "${canonicalWorktree}" is not a valid 40-hex commit SHA: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  // 4. Verify checked-out branch name when required.
  let observedBranch: string | null = null;
  let branchRes;
  try {
    branchRes = await git.exec(["symbolic-ref", "--quiet", "--short", "HEAD"], canonicalWorktree);
  } catch (error) {
    return fail(
      "CI_BUILD_GIT_FAILED",
      `Failed to inspect checked-out branch in "${canonicalWorktree}": ${error instanceof Error ? error.message : String(error)}`,
      { commitSha: observedCommitSha }
    );
  }
  if (branchRes.exitCode === 0 && branchRes.stdout.trim().length > 0) {
    observedBranch = branchRes.stdout.trim();
  }

  if (input.expectedBranch !== undefined) {
    const expectedBranch = input.expectedBranch.trim();
    if (expectedBranch.length === 0) {
      return fail("CI_BUILD_BRANCH_MISMATCH", "Expected feature branch name must not be empty.", {
        commitSha: observedCommitSha,
        branch: observedBranch
      });
    }
    if (observedBranch === null) {
      return fail(
        "CI_BUILD_BRANCH_MISMATCH",
        `Worktree "${canonicalWorktree}" is in detached HEAD state (${observedCommitSha}), expected branch "${expectedBranch}".`,
        { commitSha: observedCommitSha, branch: null }
      );
    }
    if (observedBranch !== expectedBranch) {
      return fail(
        "CI_BUILD_BRANCH_MISMATCH",
        `Worktree "${canonicalWorktree}" is on branch "${observedBranch}", expected "${expectedBranch}".`,
        { commitSha: observedCommitSha, branch: observedBranch }
      );
    }
  }

  // 5. Compare resolved HEAD against expected commit SHA when supplied.
  if (input.expectedCommitSha !== undefined) {
    let normalizedExpectedSha: string;
    try {
      normalizedExpectedSha = assertValidCommitSha(
        input.expectedCommitSha,
        "expected_source_commit_sha"
      );
    } catch (error) {
      return fail(
        "CI_BUILD_PROVENANCE_MISMATCH",
        `Expected source commit reference is invalid: ${error instanceof Error ? error.message : String(error)}`,
        { commitSha: observedCommitSha, branch: observedBranch }
      );
    }

    if (observedCommitSha !== normalizedExpectedSha) {
      return fail(
        "CI_BUILD_PROVENANCE_MISMATCH",
        `Worktree "${canonicalWorktree}" HEAD (${observedCommitSha}) does not match expected source commit (${normalizedExpectedSha}).`,
        { commitSha: observedCommitSha, branch: observedBranch }
      );
    }
  }

  // 6. Verify clean working tree (respecting .gitignore so ignored Unity Library/ caches are allowed).
  if (requireCleanTree) {
    let statusRes;
    try {
      statusRes = await git.exec(
        ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        canonicalWorktree
      );
    } catch (error) {
      return fail(
        "CI_BUILD_GIT_FAILED",
        `Failed to inspect working tree status in "${canonicalWorktree}": ${error instanceof Error ? error.message : String(error)}`,
        { commitSha: observedCommitSha, branch: observedBranch }
      );
    }
    if (statusRes.exitCode !== 0) {
      return fail(
        "CI_BUILD_GIT_FAILED",
        `git status failed in "${canonicalWorktree}" (exit ${statusRes.exitCode}): ${statusRes.stderr.trim() || "unknown error"}.`,
        { commitSha: observedCommitSha, branch: observedBranch }
      );
    }
    const parsedStatus = parseGitStatusPorcelainZ(statusRes.stdout);
    if (!parsedStatus.clean) {
      const dirtyPaths = collectDirtyPaths(parsedStatus);
      return fail(
        "CI_BUILD_DIRTY_WORKTREE",
        `Worktree "${canonicalWorktree}" has unexpected source modification(s): ${dirtyPaths.slice(0, 5).join(", ")}.`,
        { commitSha: observedCommitSha, branch: observedBranch, dirtyPaths }
      );
    }
  }

  return {
    ok: true,
    canonicalWorktreePath: canonicalWorktree,
    canonicalGitCommonDir: canonicalWorktreeCommonDir,
    branchName: observedBranch,
    commitSha: observedCommitSha,
    clean: true
  };
}
