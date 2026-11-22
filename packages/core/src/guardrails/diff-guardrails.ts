import { redactSecretsFromText } from "../config/secrets.js";
import type { FactoryRepositories } from "../repositories/index.js";
import {
  ChildProcessGitRunner,
  parseGitNullPaths,
  parseGitStatusPorcelainZ
} from "../worktrees/git-runner.js";
import type { GitCommandRunner } from "../worktrees/types.js";
import { GuardrailError } from "./errors.js";
import {
  compileDenylistPatterns,
  compileScopeAllowlist,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  normalizeUnityProjectRootPrefix,
  resolveScopedAllowlistForUnityProject,
  verifyCandidatePathInWorktree
} from "./path-guard.js";
import { DEFAULT_GUARDRAIL_POLICY } from "./policy.js";
import type {
  GuardrailEvaluationInput,
  GuardrailEvaluationResult,
  GuardrailEvidenceRecord,
  GuardrailPolicyConfig,
  GuardrailViolation,
  WorktreeDiffInspection
} from "./types.js";
import { TrustedUnityProvenanceAuthority } from "./unity-provenance.js";

function pathKey(repoRelPath: string): string {
  const normalized = repoRelPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function uniquePaths(lists: readonly (readonly string[])[]): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const p of list) {
      const k = pathKey(p);
      if (!seen.has(k)) {
        seen.add(k);
        result.push(p);
      }
    }
  }
  return result;
}

/**
 * Deterministic scope allowlist, Git diff (including untracked files), symlink/reparse,
 * and Unity YAML provenance verifier (FCT-P0-08).
 *
 * Uses P0-07 NUL-delimited Git inspection (`-z`, `--no-renames`) so renames/copies expose
 * both source and destination paths and non-ASCII/spaced filenames are never corrupted.
 */
export class ScopeDiffGuardrails {
  readonly #policy: GuardrailPolicyConfig;
  readonly #git: GitCommandRunner;
  readonly #unityAuthority: TrustedUnityProvenanceAuthority;
  readonly #repos: FactoryRepositories | undefined;
  readonly #unityProjectRelativePath: string;

  public constructor(options: {
    readonly policy?: GuardrailPolicyConfig;
    readonly git?: GitCommandRunner;
    readonly unityAuthority?: TrustedUnityProvenanceAuthority;
    readonly repos?: FactoryRepositories;
    /**
     * Control-Plane-verified repository-relative prefix of the Unity project (e.g. "" or "unity").
     * When non-empty, Unity-relative scope/policy entries (`Assets/...`, `Packages/...`,
     * `ProjectSettings/...`) are projected into repository-relative coordinates consistently.
     */
    readonly unityProjectRelativePath?: string;
  } = {}) {
    this.#policy = options.policy ?? DEFAULT_GUARDRAIL_POLICY;
    this.#git = options.git ?? new ChildProcessGitRunner();
    this.#unityAuthority = options.unityAuthority ?? new TrustedUnityProvenanceAuthority();
    this.#repos = options.repos;
    this.#unityProjectRelativePath = normalizeUnityProjectRootPrefix(
      options.unityProjectRelativePath
    );
  }

  public get policy(): GuardrailPolicyConfig {
    return this.#policy;
  }

  public get unityAuthority(): TrustedUnityProvenanceAuthority {
    return this.#unityAuthority;
  }

  public get unityProjectRelativePath(): string {
    return this.#unityProjectRelativePath;
  }

  public async inspectWorktreeDiff(worktreePath: string): Promise<WorktreeDiffInspection> {
    const statusRes = await this.#git.exec(
      ["status", "--porcelain", "-z", "--untracked-files=all"],
      worktreePath
    );
    if (statusRes.exitCode !== 0) {
      throw new GuardrailError(
        "GRD_DIFF_VIOLATION",
        `git status --porcelain -z failed in "${worktreePath}" (exit ${statusRes.exitCode}): ${redactSecretsFromText(statusRes.stderr.trim() || statusRes.stdout.trim())}`,
        { worktreePath }
      );
    }

    const preStagedRes = await this.#git.exec(
      ["diff", "--cached", "--name-only", "--no-renames", "-z"],
      worktreePath
    );
    if (preStagedRes.exitCode !== 0) {
      throw new GuardrailError(
        "GRD_DIFF_VIOLATION",
        `git diff --cached --name-only --no-renames -z failed in "${worktreePath}" (exit ${preStagedRes.exitCode}): ${redactSecretsFromText(preStagedRes.stderr.trim() || preStagedRes.stdout.trim())}`,
        { worktreePath }
      );
    }

    const status = parseGitStatusPorcelainZ(statusRes.stdout);
    const preStagedPaths = parseGitNullPaths(preStagedRes.stdout);
    const allChangedPaths = uniquePaths([
      status.conflictedPaths,
      status.stagedPaths,
      status.unstagedPaths,
      status.untrackedPaths,
      preStagedPaths
    ]);

    return {
      worktreePath,
      status,
      preStagedPaths,
      allChangedPaths
    };
  }

  public async evaluateWorktreeChanges(
    input: GuardrailEvaluationInput
  ): Promise<GuardrailEvaluationResult> {
    const diff = await this.inspectWorktreeDiff(input.worktreePath);
    const violations: GuardrailViolation[] = [];
    const approvedPaths: string[] = [];
    const trustedUnityPaths: string[] = [];
    const rejectedPathSet = new Set<string>();

    const recordViolation = (violation: GuardrailViolation): void => {
      violations.push(violation);
      if (violation.path.length > 0) {
        rejectedPathSet.add(violation.path);
      }
    };

    // 1. Refuse if Git merge conflicts exist in the worktree.
    for (const conflictPath of diff.status.conflictedPaths) {
      recordViolation({
        code: "GRD_MERGE_CONFLICT_PRESENT",
        path: conflictPath,
        message: `Unresolved Git merge conflict on "${conflictPath}" requires manual human resolution.`
      });
    }

    // 2. Compile allowlist/denylist rules strictly (rejecting overbroad wildcards).
    //    When the Unity project lives in an approved repository subdirectory, project
    //    Unity-relative rules (`Assets/...`, `Packages/...`, `ProjectSettings/...`) into
    //    repository-relative coordinates through the single authoritative boundary (FRR-003).
    let taskScopeRules;
    let globalAllowlistRules;
    let denylistRules;
    try {
      const effectiveTaskScope = resolveScopedAllowlistForUnityProject(
        input.taskScope,
        this.#unityProjectRelativePath
      );
      const effectiveGlobalAllowlist = resolveScopedAllowlistForUnityProject(
        this.#policy.globalAllowlist,
        this.#unityProjectRelativePath
      );
      const effectiveDenylist = resolveScopedAllowlistForUnityProject(
        this.#policy.additionalDenylist,
        this.#unityProjectRelativePath
      );
      taskScopeRules = compileScopeAllowlist(effectiveTaskScope, {
        minWildcardPrefixSegments: this.#policy.minWildcardPrefixSegments,
        label: "task.scope"
      });
      globalAllowlistRules = compileScopeAllowlist(effectiveGlobalAllowlist, {
        minWildcardPrefixSegments: this.#policy.minWildcardPrefixSegments,
        label: "globalAllowlist"
      });
      denylistRules = compileDenylistPatterns(effectiveDenylist);
    } catch (error) {
      if (error instanceof GuardrailError) {
        recordViolation({
          code:
            error.code === "GRD_OVERBROAD_WILDCARD"
              ? "GRD_OVERBROAD_WILDCARD"
              : "GRD_PATH_INVALID",
          path: error.details.rejectedPaths?.[0] ?? "",
          message: error.message
        });
        return this.#finalizeResult(input, diff, approvedPaths, trustedUnityPaths, rejectedPathSet, violations);
      }
      throw error;
    }

    // 3. Guard against unrelated pre-staged index entries when explicit candidatePaths are supplied.
    if (input.candidatePaths !== undefined && diff.preStagedPaths.length > 0) {
      const candidateKeySet = new Set(input.candidatePaths.map(pathKey));
      for (const preStaged of diff.preStagedPaths) {
        if (!candidateKeySet.has(pathKey(preStaged))) {
          recordViolation({
            code: "GRD_UNRELATED_STAGED_FILES",
            path: preStaged,
            message: `Git index already contains staged file "${preStaged}" outside the requested commit candidate paths.`
          });
        }
      }
    }

    // 4. Inspect EVERY changed path in the worktree (staged, unstaged, untracked, both rename sides)
    //    plus any explicitly supplied candidatePaths.
    const pathsToInspect = uniquePaths([
      diff.allChangedPaths,
      input.candidatePaths ?? []
    ]);
    const receipts = input.unityReceipts ?? [];

    for (const rawPath of pathsToInspect) {
      const check = verifyCandidatePathInWorktree({
        worktreePath: input.worktreePath,
        rawPath,
        taskScopeRules,
        policy: this.#policy,
        globalAllowlistRules,
        denylistRules,
        // Allow companion .meta matching ONLY while provenance verification below proves Unity created it.
        matchMetaViaCompanion: true
      });

      if (!check.allowed || check.violations.length > 0 || check.normalizedPath === null) {
        if (check.violations.length > 0) {
          for (const v of check.violations) {
            recordViolation(v);
          }
        } else {
          recordViolation({
            code: "GRD_PATH_VERIFICATION_FAILED",
            path: check.normalizedPath ?? rawPath,
            message: `Path verification failed for "${rawPath}".`
          });
        }
        continue;
      }

      const normalizedPath = check.normalizedPath;
      let provenanceFailed = false;
      if (isUnitySerializedYamlPath(normalizedPath) || isUnityMetaPath(normalizedPath)) {
        const provenance = this.#unityAuthority.verifyUnityChangedPath({
          worktreePath: input.worktreePath,
          normalizedPath,
          taskId: input.taskId,
          attemptId: input.attemptId,
          specRevisionId: input.specRevisionId,
          receipts
        });
        if (!provenance.trusted) {
          provenanceFailed = true;
          recordViolation(
            provenance.violation ?? {
              code: "GRD_INVALID_UNITY_PROVENANCE",
              path: normalizedPath,
              message: `Unity provenance verification failed for "${normalizedPath}".`
            }
          );
        } else {
          trustedUnityPaths.push(normalizedPath);
        }
      }

      if (!provenanceFailed) {
        approvedPaths.push(normalizedPath);
      }
    }

    return this.#finalizeResult(
      input,
      diff,
      approvedPaths,
      trustedUnityPaths,
      rejectedPathSet,
      violations
    );
  }

  async #finalizeResult(
    input: GuardrailEvaluationInput,
    diff: WorktreeDiffInspection,
    approvedPaths: readonly string[],
    trustedUnityPaths: readonly string[],
    rejectedPathSet: ReadonlySet<string>,
    violations: readonly GuardrailViolation[]
  ): Promise<GuardrailEvaluationResult> {
    const allowed = violations.length === 0;
    const rejectedPaths = [...rejectedPathSet];
    const inspectedPaths = uniquePaths([diff.allChangedPaths, input.candidatePaths ?? []]);

    const summary = allowed
      ? `Guardrails passed for task "${input.taskKey}": ${approvedPaths.length} authorized path(s) (${trustedUnityPaths.length} trusted Unity output(s)).`
      : redactSecretsFromText(
          `Guardrails rejected task "${input.taskKey}" with ${violations.length} violation(s): ${violations
            .slice(0, 8)
            .map((v) => `${v.code}(${v.path || "policy"})`)
            .join(", ")}.`
        );

    const evidence: GuardrailEvidenceRecord = {
      taskId: input.taskId,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      specRevisionId: input.specRevisionId,
      worktreePath: input.worktreePath,
      evaluatedAt: new Date().toISOString(),
      allowed,
      summary,
      inspectedPaths,
      approvedPaths,
      trustedUnityPaths,
      rejectedPaths,
      violations: violations.map((v) => ({
        code: v.code,
        path: v.path,
        message: redactSecretsFromText(v.message)
      }))
    };

    if (this.#repos !== undefined && input.persistAuditEvidence !== false) {
      await this.#repos.telemetryLeases.appendAuditEvent({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        eventType: allowed ? "guardrails.passed" : "guardrails.rejected",
        actor: input.actor,
        payload: {
          task_key: input.taskKey,
          allowed,
          summary: evidence.summary,
          inspected_count: evidence.inspectedPaths.length,
          approved_count: evidence.approvedPaths.length,
          trusted_unity_count: evidence.trustedUnityPaths.length,
          rejected_paths: evidence.rejectedPaths,
          violations: evidence.violations
        }
      });
    }

    return {
      allowed,
      diff,
      approvedPaths,
      trustedUnityPaths,
      rejectedPaths,
      violations: evidence.violations,
      evidence
    };
  }
}
