import type { ReviewGateMode } from "@game-factory/contracts";
import { runReadOnlySnapshotOrFallback } from "../repositories/lock-order.js";
import type { ProjectFeatureRepository } from "../repositories/projects.js";
import type {
  BaselineQuarantineEventRecord,
  MissingSourceBaselineRevisionSummary,
  QuarantineSourceBaselineResult,
  RecordRejectedBaselineProposalResult,
  RecordVerifiedSourceBaselineResult,
  RejectedBaselineProposalRecord,
  SourceBaselineRepository,
  SourceBaselineVerificationMethod,
  SpecRevisionApprovalStatusSummary,
  VerifiedSourceBaselineRecord
} from "../repositories/source-baselines.js";
import type { SpecRevisionRepository } from "../repositories/spec-revisions.js";
import type {
  AttemptKind,
  FeatureRecord,
  SpecRevisionRecord,
  SqlExecutor,
  StaticCheckStatus,
  TaskState,
  TransactionalDatabase
} from "../repositories/types.js";
import type { GitCommandRunner } from "../worktrees/types.js";
import {
  SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
  WorkflowError,
  type SourceBaselineActorAuthBoundary,
  type WorkflowErrorCode
} from "./errors.js";
import { assertHumanReviewActor } from "./state-machine.js";

export const SOURCE_BASELINE_VERDICTS = [
  "VERIFIED_CLEAN_BASELINE",
  "VERIFIED_REMEDIATED_BASELINE",
  "UNVERIFIED_BASELINE",
  "INVALIDATED_BASELINE",
  "CONTAMINATED_BASELINE",
  "SOURCE_IDENTITY_MISMATCH",
  "STALE_BASELINE",
  "STALE_SUPERSEDED_REVISION"
] as const;

export type SourceBaselineVerdict = (typeof SOURCE_BASELINE_VERDICTS)[number];

const GIT_SHA40_PATTERN = /^[0-9a-f]{40}$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\u0000-\u0020\u007f]/;
const SAFE_GIT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@~:-]{0,255}$/;
const DEFAULT_QUARANTINE_CANCELLATION_TIMEOUT_MS = 5_000;

const MISSING_GIT_OBJECT_STDERR_PATTERN =
  /(?:needed a single revision|not a valid object name|unknown revision|not a valid commit name|bad revision|ambiguous argument)/i;
const FATAL_GIT_INFRA_STDERR_PATTERN =
  /(?:not a git repository|corrupt|bad object|permission denied|unable to read|failed to read|invalid object|loose object.*is corrupt|packfile)/i;

export function isExecutableSourceBaselineVerdict(verdict: SourceBaselineVerdict): boolean {
  return verdict === "VERIFIED_CLEAN_BASELINE" || verdict === "VERIFIED_REMEDIATED_BASELINE";
}

function assertStrictGitSha40(sha: string, fieldName: string): string {
  const normalized = sha.trim().toLowerCase();
  if (!GIT_SHA40_PATTERN.test(normalized)) {
    throw new WorkflowError(
      "WF_INVALID_INPUT",
      `${fieldName} must be a 40-character hexadecimal Git SHA (received ${JSON.stringify(sha)}).`
    );
  }
  return normalized;
}

function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    CONTROL_OR_WHITESPACE_PATTERN.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.includes("\\") ||
    !SAFE_GIT_REF_PATTERN.test(trimmed)
  ) {
    throw new WorkflowError(
      "WF_INVALID_INPUT",
      `Invalid or unsafe Git reference ${JSON.stringify(ref)} (option-like refs, whitespace, control characters, and range syntax are forbidden).`
    );
  }
  return trimmed;
}

export interface GitCommitIdentity {
  readonly commitSha: string;
  readonly treeSha: string;
}

export interface SourceBaselineGitInspector {
  resolveCommitAndTree(ref: string): Promise<GitCommitIdentity | null>;
  isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean>;
  listCommitRange(baseSha: string, headSha: string): Promise<readonly string[]>;
}

/**
 * Deterministic read-only Git inspector built on top of `GitCommandRunner` (zero LLM).
 *
 * AUDIT-P4T05-01 fail-closed guarantees:
 * - Rejects option-like/unsafe refs and uses Git `--end-of-options` protection.
 * - `isAncestor`: exit `0` -> true, exit `1` -> false, ANY other exit code/signal/spawn error -> throws
 *   `WorkflowError("WF_SOURCE_IDENTITY_MISMATCH", ...)` (NEVER silently returns `false`).
 * - `resolveCommitAndTree`: distinguishes legitimate missing ref/object (`null`) from fatal repository/
 *   infrastructure failure (throws).
 * - `listCommitRange`: rejects malformed SHAs and propagates Git errors (NEVER returns `[]` on invalid SHA).
 */
export function createGitSourceBaselineInspector(
  git: GitCommandRunner,
  cwd: string
): SourceBaselineGitInspector {
  async function execGitOrThrow(args: readonly string[], label: string) {
    try {
      return await git.exec(args, cwd);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new WorkflowError(
        "WF_SOURCE_IDENTITY_MISMATCH",
        `Git evidence error during ${label}: ${msg}`
      );
    }
  }

  return {
    async resolveCommitAndTree(ref: string): Promise<GitCommitIdentity | null> {
      const safeRef = assertSafeGitRef(ref);
      const commitRes = await execGitOrThrow(
        ["rev-parse", "--verify", "--end-of-options", `${safeRef}^{commit}`],
        `rev-parse commit (${safeRef})`
      );
      if (commitRes.exitCode !== 0) {
        const stderr = commitRes.stderr.trim();
        const isLegitimateMissingObject =
          MISSING_GIT_OBJECT_STDERR_PATTERN.test(stderr) &&
          !FATAL_GIT_INFRA_STDERR_PATTERN.test(stderr);
        if (isLegitimateMissingObject) {
          return null;
        }
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          `Git fatal error resolving commit "${safeRef}" (exit=${String(commitRes.exitCode)}): ${stderr || "unknown git rev-parse failure"}.`
        );
      }

      const commitSha = commitRes.stdout.trim().toLowerCase();
      if (!GIT_SHA40_PATTERN.test(commitSha)) {
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          `Git rev-parse returned malformed commit SHA ${JSON.stringify(commitRes.stdout.trim())} for ref "${safeRef}".`
        );
      }

      const treeRes = await execGitOrThrow(
        ["rev-parse", "--verify", "--end-of-options", `${commitSha}^{tree}`],
        `rev-parse tree (${commitSha})`
      );
      if (treeRes.exitCode !== 0) {
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          `Git fatal error resolving tree for commit "${commitSha}" (exit=${String(treeRes.exitCode)}): ${treeRes.stderr.trim() || "git rev-parse tree failed"}.`
        );
      }

      const treeSha = treeRes.stdout.trim().toLowerCase();
      if (!GIT_SHA40_PATTERN.test(treeSha)) {
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          `Git rev-parse returned malformed tree SHA ${JSON.stringify(treeRes.stdout.trim())} for commit "${commitSha}".`
        );
      }
      return { commitSha, treeSha };
    },

    async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
      const a = assertStrictGitSha40(ancestorSha, "ancestorSha");
      const d = assertStrictGitSha40(descendantSha, "descendantSha");
      const res = await execGitOrThrow(
        ["merge-base", "--is-ancestor", "--", a, d],
        `merge-base --is-ancestor (${a}, ${d})`
      );
      if (res.exitCode === 0) {
        return true;
      }
      if (res.exitCode === 1) {
        return false;
      }
      throw new WorkflowError(
        "WF_SOURCE_IDENTITY_MISMATCH",
        `Git ancestry check failed for ${a} -> ${d} (exit=${String(res.exitCode)}): ${res.stderr.trim() || "fatal git merge-base error"}.`
      );
    },

    async listCommitRange(baseSha: string, headSha: string): Promise<readonly string[]> {
      const base = assertStrictGitSha40(baseSha, "baseSha");
      const head = assertStrictGitSha40(headSha, "headSha");
      // Always execute git rev-list (even when base === head) so missing objects fail closed with exit 128
      // while a legitimate empty range on an existing commit returns exit 0 with empty stdout.
      const res = await execGitOrThrow(
        ["rev-list", "--reverse", `${base}..${head}`],
        `rev-list (${base}..${head})`
      );
      if (res.exitCode !== 0) {
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          `Unable to inspect Git commit range ${base}..${head} (exit=${String(res.exitCode)}): ${res.stderr.trim() || "git rev-list failed"}.`
        );
      }
      const lines = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .filter((line) => line.length > 0);
      for (const line of lines) {
        if (!GIT_SHA40_PATTERN.test(line)) {
          throw new WorkflowError(
            "WF_SOURCE_IDENTITY_MISMATCH",
            `Git rev-list returned malformed commit SHA ${JSON.stringify(line)} in range ${base}..${head}.`
          );
        }
      }
      return lines;
    }
  };
}

export interface GitAncestryCandidate {
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly commitSha: string | null;
}

export interface FindGitAncestryDescendantsInput {
  readonly gitInspector: SourceBaselineGitInspector;
  readonly targetCommitSha: string;
  readonly candidates: readonly GitAncestryCandidate[];
  /** Defaults to false so the target commit itself is excluded unless requested. */
  readonly includeExactMatch?: boolean;
}

/**
 * Discovers raw Git ancestry descendants of `targetCommitSha` across candidate task commits
 * via `git merge-base --is-ancestor` (Architecture v1.0 Section 8.1).
 * Fails closed on malformed SHAs or Git execution errors.
 */
export async function findGitAncestryDescendants(
  input: FindGitAncestryDescendantsInput
): Promise<readonly GitAncestryCandidate[]> {
  const target = assertStrictGitSha40(input.targetCommitSha, "targetCommitSha");
  const includeExact = input.includeExactMatch === true;
  const descendants: GitAncestryCandidate[] = [];
  for (const candidate of input.candidates) {
    if (candidate.commitSha === null) {
      continue;
    }
    const candidateSha = assertStrictGitSha40(
      candidate.commitSha,
      `candidate(${candidate.attemptId}).commitSha`
    );
    if (candidateSha === target) {
      if (includeExact) {
        // Still verify the commit exists in Git (propagates fatal errors)
        if (await input.gitInspector.isAncestor(target, candidateSha)) {
          descendants.push(candidate);
        }
      }
      continue;
    }
    if (await input.gitInspector.isAncestor(target, candidateSha)) {
      descendants.push(candidate);
    }
  }
  return descendants;
}

export interface EvaluateActiveRevisionSourceBaselineInput {
  readonly feature: Pick<
    FeatureRecord,
    "id" | "projectId" | "featureId" | "gitBranch" | "activeSpecRevisionId"
  >;
  readonly revision: Pick<
    SpecRevisionRecord,
    "id" | "projectId" | "featureRecordId" | "specRevision" | "snapshotHash"
  >;
  readonly baseline: VerifiedSourceBaselineRecord | null;
  readonly quarantineEvents: readonly BaselineQuarantineEventRecord[];
  readonly rejectedProposals?: readonly RejectedBaselineProposalRecord[];
  readonly priorRevisionBaselines?: readonly VerifiedSourceBaselineRecord[];
  /** Optional authoritative spec_approvals status for the active revision. */
  readonly specApprovalStatus?: SpecRevisionApprovalStatusSummary;
  /** Current feature-branch HEAD commit/tree identity (or null if branch does not exist). */
  readonly headIdentity: GitCommitIdentity | null;
  /** Optional Git inspector for ancestry, baseline tree, and post-baseline commit-range checks. */
  readonly gitInspector?: SourceBaselineGitInspector;
  /**
   * Authoritative set of active-revision task commit SHAs permitted to appear in
   * `baselineCommitSha..headCommitSha`.
   *
   * AUDIT-P4T05-02: When `headCommitSha !== baselineCommitSha` and this set is omitted
   * (`undefined`), missing provenance evidence fails closed as `SOURCE_IDENTITY_MISMATCH`
   * (`allowed: false`) — NEVER producing `VERIFIED_CLEAN_BASELINE`.
   */
  readonly authorizedPostBaselineCommitShas?: ReadonlySet<string> | readonly string[];
  /**
   * Optional commits from prior/superseded revisions known to be rejected or invalidated.
   * When no accepted A2 baseline exists for the active revision and HEAD matches or descends
   * from any of these commits, verdict fails closed as `CONTAMINATED_BASELINE`.
   */
  readonly contaminatedCommitShas?: readonly string[];
}

export interface SourceBaselineVerificationResult {
  readonly verdict: SourceBaselineVerdict;
  readonly allowed: boolean;
  readonly errorCode: WorkflowErrorCode | null;
  readonly reason: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly featureBranch: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly baseline: VerifiedSourceBaselineRecord | null;
  readonly headCommitSha: string | null;
  readonly headTreeSha: string | null;
  readonly quarantineEventIds: readonly string[];
  readonly rejectedProposalCount: number;
  readonly unaccountedCommitShas: readonly string[];
  readonly contaminatedAncestorShas: readonly string[];
  readonly stalePriorBaselineId: string | null;
  readonly actorAuthBoundary: SourceBaselineActorAuthBoundary;
}

function normalizeShaSet(
  input: ReadonlySet<string> | readonly string[] | undefined
): ReadonlySet<string> | undefined {
  if (input === undefined) {
    return undefined;
  }
  const set = new Set<string>();
  for (const sha of input) {
    set.add(assertStrictGitSha40(sha, "authorizedPostBaselineCommitSha"));
  }
  return set;
}

/**
 * Pure deterministic evaluator for `verifyActiveRevisionSourceBaseline()`.
 *
 * Universal across `rev-0001`, `rev-0002+`, and legacy Phase 3 features (Architecture v1.0 Section 6.3):
 * 1. Superseded/non-active revision -> `STALE_SUPERSEDED_REVISION` (`allowed: false`).
 * 2. Rejected/unapproved `spec_approvals` (when supplied) -> `UNVERIFIED_BASELINE` (`allowed: false`).
 * 3. Missing A2 baseline row:
 *    - Prior rejected/invalidated commit in HEAD ancestry -> `CONTAMINATED_BASELINE` (`allowed: false`).
 *    - Superseded revision holds a prior baseline -> `STALE_BASELINE` (`allowed: false`).
 *    - Otherwise -> `UNVERIFIED_BASELINE` (`allowed: false`).
 * 4. Accepted A2 baseline row:
 *    - Metadata/binding mismatch -> `SOURCE_IDENTITY_MISMATCH` (`allowed: false`).
 *    - Quarantined via `spec_revision.source_baseline_invalidated` -> `INVALIDATED_BASELINE` (`allowed: false`).
 *    - Missing baseline commit or non-descendant HEAD -> `STALE_BASELINE` (`allowed: false`).
 *    - Tree mismatch, out-of-band post-baseline commits, or missing post-baseline authorization evidence -> `SOURCE_IDENTITY_MISMATCH` (`allowed: false`).
 *    - Otherwise -> `VERIFIED_CLEAN_BASELINE` or `VERIFIED_REMEDIATED_BASELINE` (`allowed: true`).
 */
export async function evaluateActiveRevisionSourceBaseline(
  input: EvaluateActiveRevisionSourceBaselineInput
): Promise<SourceBaselineVerificationResult> {
  const { feature, revision, baseline } = input;
  const rejectedProposals = input.rejectedProposals ?? [];
  const priorBaselines = input.priorRevisionBaselines ?? [];
  const stalePriorBaselineId = priorBaselines[0]?.id ?? null;
  const headCommitSha = input.headIdentity?.commitSha.trim().toLowerCase() ?? null;
  const headTreeSha = input.headIdentity?.treeSha.trim().toLowerCase() ?? null;

  const baseResult = {
    featureRecordId: feature.id,
    featureId: feature.featureId,
    featureBranch: feature.gitBranch,
    specRevisionId: revision.id,
    specRevision: revision.specRevision,
    snapshotHash: revision.snapshotHash,
    baseline,
    headCommitSha,
    headTreeSha,
    quarantineEventIds: [] as readonly string[],
    rejectedProposalCount: rejectedProposals.length,
    unaccountedCommitShas: [] as readonly string[],
    contaminatedAncestorShas: [] as readonly string[],
    stalePriorBaselineId,
    actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
  };

  // 1. Active revision check (F03)
  if (
    feature.activeSpecRevisionId === null ||
    feature.activeSpecRevisionId !== revision.id ||
    revision.featureRecordId !== feature.id ||
    revision.projectId !== feature.projectId
  ) {
    return {
      ...baseResult,
      verdict: "STALE_SUPERSEDED_REVISION",
      allowed: false,
      errorCode: "WF_STALE_SUPERSEDED_REVISION",
      reason: `Spec revision "${revision.specRevision}" (${revision.id}) is superseded or not active (active=${feature.activeSpecRevisionId ?? "none"}).`
    };
  }

  // 2. Spec approval precondition check (when authoritative spec_approvals status supplied)
  if (input.specApprovalStatus !== undefined) {
    if (input.specApprovalStatus.hasRejected) {
      return {
        ...baseResult,
        verdict: "UNVERIFIED_BASELINE",
        allowed: false,
        errorCode: "WF_SPEC_REVISION_REJECTED",
        reason: `Active spec revision "${revision.specRevision}" has a rejected spec_approvals record.`
      };
    }
    if (!input.specApprovalStatus.hasApproved) {
      return {
        ...baseResult,
        verdict: "UNVERIFIED_BASELINE",
        allowed: false,
        errorCode: "WF_SPEC_APPROVAL_REQUIRED",
        reason: `Active spec revision "${revision.specRevision}" lacks an approved spec_approvals record.`
      };
    }
  }

  // 3. Missing A2 baseline row (applies universally to rev-0001, rev-0002+, and legacy Phase 3 data)
  if (baseline === null) {
    const contaminatedMatches: string[] = [];
    if (headCommitSha !== null && input.contaminatedCommitShas !== undefined) {
      for (const rawSha of input.contaminatedCommitShas) {
        const sha = assertStrictGitSha40(rawSha, "contaminatedCommitSha");
        if (sha === headCommitSha) {
          contaminatedMatches.push(sha);
          continue;
        }
        if (input.gitInspector !== undefined) {
          // Propagates fatal Git errors (never silently suppresses contamination!)
          if (await input.gitInspector.isAncestor(sha, headCommitSha)) {
            contaminatedMatches.push(sha);
          }
        }
      }
    }

    if (contaminatedMatches.length > 0) {
      return {
        ...baseResult,
        verdict: "CONTAMINATED_BASELINE",
        allowed: false,
        errorCode: "WF_BASELINE_CONTAMINATED",
        contaminatedAncestorShas: contaminatedMatches,
        reason: `Active spec revision "${revision.specRevision}" has no verified A2 source baseline and branch HEAD (${headCommitSha}) is contaminated by prior rejected/invalidated commit(s): ${contaminatedMatches.join(", ")}.`
      };
    }

    // AUDIT-P4T05-02 / Architecture v1.0 Section 6.3: Only a superseded revision holds a baseline -> STALE_BASELINE
    if (priorBaselines.length > 0) {
      return {
        ...baseResult,
        verdict: "STALE_BASELINE",
        allowed: false,
        errorCode: "WF_STALE_BASELINE",
        reason: `Active spec revision "${revision.specRevision}" (${revision.id}) has no verified source baseline; only superseded revision baseline "${priorBaselines[0]!.id}" (${priorBaselines[0]!.specRevision}) exists.`
      };
    }

    return {
      ...baseResult,
      verdict: "UNVERIFIED_BASELINE",
      allowed: false,
      errorCode: "WF_BASELINE_UNVERIFIED",
      reason: `Active spec revision "${revision.specRevision}" (${revision.id}) has no human-verified source baseline in spec_revision_source_baselines (mandatory for rev-0001, rev-0002+, and legacy Phase 3 features).`
    };
  }

  // 4. Binding integrity between A2 baseline row and active feature/revision
  if (
    baseline.projectId !== feature.projectId ||
    baseline.featureRecordId !== feature.id ||
    baseline.specRevisionId !== revision.id ||
    baseline.specRevision !== revision.specRevision ||
    baseline.snapshotHash !== revision.snapshotHash ||
    baseline.featureBranch !== feature.gitBranch
  ) {
    return {
      ...baseResult,
      verdict: "SOURCE_IDENTITY_MISMATCH",
      allowed: false,
      errorCode: "WF_SOURCE_IDENTITY_MISMATCH",
      reason: `Verified baseline "${baseline.id}" metadata does not match active feature "${feature.featureId}" / revision "${revision.specRevision}" / branch "${feature.gitBranch}".`
    };
  }

  // 5. Emergency quarantine / invalidation check (append-only audit_events; A2 row stays immutable)
  const matchingQuarantines = input.quarantineEvents.filter(
    (ev) => ev.baselineId === baseline.id && ev.specRevisionId === revision.id
  );
  if (matchingQuarantines.length > 0) {
    const quarantineIds = matchingQuarantines.map((ev) => ev.id);
    return {
      ...baseResult,
      quarantineEventIds: quarantineIds,
      verdict: "INVALIDATED_BASELINE",
      allowed: false,
      errorCode: "WF_BASELINE_INVALIDATED",
      reason: `Verified source baseline "${baseline.id}" for "${revision.specRevision}" was quarantined/invalidated by human audit event(s): ${quarantineIds.join(", ")}.`
    };
  }

  // 6. Git baseline commit & tree identity verification
  const expectedBaselineCommit = assertStrictGitSha40(
    baseline.baselineCommitSha,
    "baseline.baselineCommitSha"
  );
  const expectedBaselineTree = assertStrictGitSha40(
    baseline.baselineTreeSha,
    "baseline.baselineTreeSha"
  );

  if (input.gitInspector !== undefined) {
    const resolvedBaseline = await input.gitInspector.resolveCommitAndTree(expectedBaselineCommit);
    if (resolvedBaseline === null) {
      return {
        ...baseResult,
        verdict: "STALE_BASELINE",
        allowed: false,
        errorCode: "WF_STALE_BASELINE",
        reason: `Verified baseline commit "${expectedBaselineCommit}" is no longer reachable in the repository.`
      };
    }
    if (resolvedBaseline.treeSha !== expectedBaselineTree) {
      return {
        ...baseResult,
        verdict: "SOURCE_IDENTITY_MISMATCH",
        allowed: false,
        errorCode: "WF_SOURCE_IDENTITY_MISMATCH",
        reason: `Verified baseline commit "${expectedBaselineCommit}" tree mismatch: expected "${expectedBaselineTree}", observed "${resolvedBaseline.treeSha}".`
      };
    }
  }

  if (headCommitSha === null || headTreeSha === null) {
    return {
      ...baseResult,
      verdict: "STALE_BASELINE",
      allowed: false,
      errorCode: "WF_STALE_BASELINE",
      reason: `Feature branch "${feature.gitBranch}" has no resolvable HEAD commit.`
    };
  }

  // 7. Branch HEAD exact match OR ancestry descent + MANDATORY post-baseline commit accounting (AUDIT-P4T05-02)
  if (headCommitSha === expectedBaselineCommit) {
    if (headTreeSha !== expectedBaselineTree) {
      return {
        ...baseResult,
        verdict: "SOURCE_IDENTITY_MISMATCH",
        allowed: false,
        errorCode: "WF_SOURCE_IDENTITY_MISMATCH",
        reason: `Feature branch HEAD "${headCommitSha}" matches baseline commit SHA but tree SHA "${headTreeSha}" mismatches verified "${expectedBaselineTree}".`
      };
    }
  } else {
    if (input.gitInspector === undefined) {
      return {
        ...baseResult,
        verdict: "STALE_BASELINE",
        allowed: false,
        errorCode: "WF_STALE_BASELINE",
        reason: `Feature branch HEAD "${headCommitSha}" differs from verified baseline "${expectedBaselineCommit}" and no Git inspector was supplied to prove ancestry.`
      };
    }

    const descends = await input.gitInspector.isAncestor(expectedBaselineCommit, headCommitSha);
    if (!descends) {
      return {
        ...baseResult,
        verdict: "STALE_BASELINE",
        allowed: false,
        errorCode: "WF_STALE_BASELINE",
        reason: `Feature branch HEAD "${headCommitSha}" does not descend from verified baseline commit "${expectedBaselineCommit}" (branch reset/rebase detected).`
      };
    }

    // Always enumerate post-baseline commits (fails closed on Git error)
    const rangeCommits = await input.gitInspector.listCommitRange(
      expectedBaselineCommit,
      headCommitSha
    );

    const authorizedSet = normalizeShaSet(input.authorizedPostBaselineCommitShas);
    if (authorizedSet === undefined) {
      return {
        ...baseResult,
        unaccountedCommitShas: rangeCommits,
        verdict: "SOURCE_IDENTITY_MISMATCH",
        allowed: false,
        errorCode: "WF_SOURCE_IDENTITY_MISMATCH",
        reason: `Feature branch HEAD "${headCommitSha}" has ${rangeCommits.length} post-baseline commit(s) after "${expectedBaselineCommit}" without authoritative post-baseline commit authorization evidence: ${rangeCommits.join(", ")}.`
      };
    }

    const unaccounted = rangeCommits.filter((sha) => !authorizedSet.has(sha));
    if (unaccounted.length > 0) {
      return {
        ...baseResult,
        unaccountedCommitShas: unaccounted,
        verdict: "SOURCE_IDENTITY_MISMATCH",
        allowed: false,
        errorCode: "WF_SOURCE_IDENTITY_MISMATCH",
        reason: `Detected ${unaccounted.length} out-of-band unaccounted commit(s) after verified baseline "${expectedBaselineCommit}": ${unaccounted.join(", ")}.`
      };
    }
  }

  const verdict: SourceBaselineVerdict =
    baseline.verificationMethod === "verified_remediation_commit"
      ? "VERIFIED_REMEDIATED_BASELINE"
      : "VERIFIED_CLEAN_BASELINE";

  return {
    ...baseResult,
    verdict,
    allowed: true,
    errorCode: null,
    reason:
      verdict === "VERIFIED_REMEDIATED_BASELINE"
        ? `Active revision "${revision.specRevision}" is anchored to human-verified remediated source baseline "${baseline.id}" (${expectedBaselineCommit}).`
        : `Active revision "${revision.specRevision}" is anchored to human-verified clean source baseline "${baseline.id}" (${expectedBaselineCommit}).`
  };
}

// ---------------------------------------------------------------------------
// Effective Source Lineage Evaluation (Architecture v1.0 Section 8.2)
// ---------------------------------------------------------------------------

export interface LineageTaskSnapshot {
  readonly id: string;
  readonly taskKey: string;
  readonly specRevisionId: string;
  readonly currentState: TaskState;
  readonly staticCheckStatus: StaticCheckStatus | null;
  readonly isMilestone: boolean;
  readonly isEndOfFeature: boolean;
}

export interface LineageAttemptSnapshot {
  readonly id: string;
  readonly taskId: string;
  readonly specRevisionId: string;
  readonly attemptNumber: number;
  readonly attemptKind: AttemptKind;
  readonly state: TaskState;
  readonly commitSha: string | null;
  readonly staticCheckStatus?: StaticCheckStatus | null;
  readonly rejectedByHuman?: boolean;
  readonly invalidatedByUpstreamRework?: boolean;
  readonly supersededByRevision?: boolean;
}

export interface LineageEvaluationTarget {
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly attemptKind: AttemptKind;
  readonly specRevisionId: string;
  readonly commitSha: string;
  /** Optional caller-claimed tree SHA; ALWAYS verified against authoritative Git object resolution. */
  readonly treeSha?: string;
}

export type EffectiveSourceLineageReasonCode =
  | "EFFECTIVE_LINEAGE_VALID"
  | "STALE_SUPERSEDED_REVISION"
  | "UNVERIFIED_BASELINE"
  | "INVALIDATED_BASELINE"
  | "SOURCE_IDENTITY_MISMATCH"
  | "STALE_BASELINE"
  | "ATTEMPT_PERMANENTLY_INVALIDATED"
  | "UPSTREAM_DEPENDENCY_UNSATISFIED"
  | "UNREMEDIATED_CONTAMINATED_ANCESTOR";

export interface EvaluateEffectiveSourceLineageInput {
  readonly feature: Pick<
    FeatureRecord,
    "id" | "projectId" | "featureId" | "gitBranch" | "activeSpecRevisionId" | "reviewGateMode"
  >;
  readonly revision: Pick<
    SpecRevisionRecord,
    "id" | "projectId" | "featureRecordId" | "specRevision" | "snapshotHash"
  >;
  readonly baseline: VerifiedSourceBaselineRecord | null;
  readonly quarantineEvents: readonly BaselineQuarantineEventRecord[];
  readonly priorRevisionBaselines?: readonly VerifiedSourceBaselineRecord[];
  readonly specApprovalStatus?: SpecRevisionApprovalStatusSummary;
  readonly target: LineageEvaluationTarget;
  readonly tasks: readonly LineageTaskSnapshot[];
  readonly attempts: readonly LineageAttemptSnapshot[];
  readonly directUpstreamTaskIds: readonly string[];
  readonly gitInspector: SourceBaselineGitInspector;
  /**
   * Optional explicit flag indicating this evaluation is for task U's own lawful pre-commit
   * rework / compile_retry-inside-rework run (allows U's own prior rejected commit in ancestry;
   * NEVER unlocks any downstream/other task D != U or unrecorded out-of-band commits).
   */
  readonly isSelfRemediationRun?: boolean;
}

export interface EffectiveSourceLineageResult {
  readonly valid: boolean;
  readonly reasonCode: EffectiveSourceLineageReasonCode;
  readonly reason: string;
  readonly baselineVerdict: SourceBaselineVerdict;
  readonly remediatedAncestorAttemptIds: readonly string[];
  readonly unremediatedAncestorAttemptIds: readonly string[];
  readonly unaccountedCommitShas: readonly string[];
  readonly unsatisfiedUpstreamTaskIds: readonly string[];
}

function isTaskSatisfyingReleaseBoundary(
  task: LineageTaskSnapshot,
  reviewGateMode: ReviewGateMode
): boolean {
  if (reviewGateMode === "per_task") {
    return task.currentState === "Completed" && task.staticCheckStatus === "pass";
  }
  if (task.isMilestone || task.isEndOfFeature) {
    return task.currentState === "Completed" && task.staticCheckStatus === "pass";
  }
  return (
    (task.currentState === "Completed" || task.currentState === "Human Review") &&
    task.staticCheckStatus === "pass"
  );
}

function isTargetSelfRemediationForAttempt(
  target: LineageEvaluationTarget,
  rejectedAttempt: LineageAttemptSnapshot,
  taskAttempts: readonly LineageAttemptSnapshot[],
  explicitSelfRemediation?: boolean
): boolean {
  if (target.taskId !== rejectedAttempt.taskId) {
    return false;
  }
  if (target.attemptId === rejectedAttempt.id) {
    return false;
  }
  if (target.attemptNumber <= rejectedAttempt.attemptNumber) {
    return false;
  }
  if (explicitSelfRemediation === true) {
    return true;
  }
  if (target.attemptKind === "rework") {
    return true;
  }
  if (target.attemptKind === "compile_retry") {
    // Allowed only if an active rework cycle started after the rejected attempt
    return taskAttempts.some(
      (a) =>
        a.taskId === target.taskId &&
        a.attemptKind === "rework" &&
        a.attemptNumber > rejectedAttempt.attemptNumber &&
        a.attemptNumber <= target.attemptNumber
    );
  }
  return false;
}

/**
 * Evaluates Architecture v1.0 Section 8.2 Effective Source Lineage Validity:
 *
 * 1. Active revision check (`feature.activeSpecRevisionId`).
 * 2. Authoritative Git resolution of `target.commitSha` & verification against any caller-supplied `target.treeSha` (AUDIT-P4T05-05).
 * 3. Truthful active-revision baseline verification (never fabricates `VERIFIED_CLEAN_BASELINE` on invalidated attempts).
 * 4. Permanent immutability of rejected (`C1`) and invalidated (`C2`) attempts/artifacts.
 * 5. Authorized target commit provenance (target commit MUST be backed by an active-revision attempt record or verified baseline; never blindly whitelisted).
 * 6. Direct DAG upstream ancestry & full attempt eligibility (`state`, `staticCheckStatus`, non-rejected/non-invalidated, `reviewGateMode`).
 * 7. Scoped self-remediation exception & remediation boundary for rejected/invalidated ancestors.
 */
export async function evaluateEffectiveSourceLineage(
  input: EvaluateEffectiveSourceLineageInput
): Promise<EffectiveSourceLineageResult> {
  const { feature, revision, baseline, target } = input;
  const targetCommit = assertStrictGitSha40(target.commitSha, "target.commitSha");

  const makeFailure = (
    reasonCode: EffectiveSourceLineageReasonCode,
    baselineVerdict: SourceBaselineVerdict,
    reason: string,
    extra: Partial<{
      remediatedAncestorAttemptIds: readonly string[];
      unremediatedAncestorAttemptIds: readonly string[];
      unaccountedCommitShas: readonly string[];
      unsatisfiedUpstreamTaskIds: readonly string[];
    }> = {}
  ): EffectiveSourceLineageResult => ({
    valid: false,
    reasonCode,
    reason,
    baselineVerdict,
    remediatedAncestorAttemptIds: extra.remediatedAncestorAttemptIds ?? [],
    unremediatedAncestorAttemptIds: extra.unremediatedAncestorAttemptIds ?? [],
    unaccountedCommitShas: extra.unaccountedCommitShas ?? [],
    unsatisfiedUpstreamTaskIds: extra.unsatisfiedUpstreamTaskIds ?? []
  });

  // 1. Active revision check
  if (
    feature.activeSpecRevisionId === null ||
    feature.activeSpecRevisionId !== revision.id ||
    target.specRevisionId !== feature.activeSpecRevisionId
  ) {
    return makeFailure(
      "STALE_SUPERSEDED_REVISION",
      "STALE_SUPERSEDED_REVISION",
      `Target attempt "${target.attemptId}" (specRevisionId=${target.specRevisionId}) does not belong to active revision "${feature.activeSpecRevisionId ?? "none"}".`
    );
  }

  // 2. Authoritative Git resolution of targetCommit (NEVER blindly trust caller target.treeSha!)
  const resolvedTargetIdentity = await input.gitInspector.resolveCommitAndTree(targetCommit);

  // Build authorized active-revision commit set STRICTLY from persisted active-revision attempts
  // (AUDIT-P4T05-05: NO unconditional `activeRevisionCommitSet.add(targetCommit)`!)
  const activeRevisionCommitSet = new Set<string>();
  for (const attempt of input.attempts) {
    if (attempt.specRevisionId === revision.id && attempt.commitSha !== null) {
      activeRevisionCommitSet.add(
        assertStrictGitSha40(attempt.commitSha, `attempt(${attempt.id}).commitSha`)
      );
    }
  }

  // Evaluate truthful baseline verdict FIRST so even invalidated targets report real baselineVerdict
  const baselineResult = await evaluateActiveRevisionSourceBaseline({
    feature,
    revision,
    baseline,
    quarantineEvents: input.quarantineEvents,
    ...(input.priorRevisionBaselines !== undefined
      ? { priorRevisionBaselines: input.priorRevisionBaselines }
      : {}),
    ...(input.specApprovalStatus !== undefined
      ? { specApprovalStatus: input.specApprovalStatus }
      : {}),
    headIdentity: resolvedTargetIdentity,
    gitInspector: input.gitInspector,
    authorizedPostBaselineCommitShas: activeRevisionCommitSet
  });

  // 3. Target attempt permanent immutability check (C1 / C2 can NEVER be revalidated)
  const targetRecord = input.attempts.find((a) => a.id === target.attemptId);
  if (targetRecord !== undefined) {
    if (
      targetRecord.rejectedByHuman === true ||
      targetRecord.invalidatedByUpstreamRework === true ||
      targetRecord.supersededByRevision === true
    ) {
      return makeFailure(
        "ATTEMPT_PERMANENTLY_INVALIDATED",
        baselineResult.verdict,
        `Attempt "${target.attemptId}" (${target.taskKey}) is permanently rejected/invalidated/superseded and can never be revalidated by subsequent commits or revisions.`
      );
    }
  }

  // 4. Verify Git object existence and caller-claimed treeSha (if provided)
  if (resolvedTargetIdentity === null) {
    return makeFailure(
      "STALE_BASELINE",
      baselineResult.verdict,
      `Target commit "${targetCommit}" does not exist or is not a commit object in Git.`
    );
  }
  if (target.treeSha !== undefined) {
    const claimedTreeSha = assertStrictGitSha40(target.treeSha, "target.treeSha");
    if (resolvedTargetIdentity.treeSha !== claimedTreeSha) {
      return makeFailure(
        "SOURCE_IDENTITY_MISMATCH",
        "SOURCE_IDENTITY_MISMATCH",
        `Caller-supplied target tree SHA "${claimedTreeSha}" mismatches authoritative Git tree "${resolvedTargetIdentity.treeSha}" for commit "${targetCommit}".`
      );
    }
  }

  // 5. Require verified, non-quarantined A2 baseline & full post-baseline commit accounting
  if (!baselineResult.allowed) {
    const mappedCode: EffectiveSourceLineageReasonCode =
      baselineResult.verdict === "INVALIDATED_BASELINE"
        ? "INVALIDATED_BASELINE"
        : baselineResult.verdict === "SOURCE_IDENTITY_MISMATCH"
          ? "SOURCE_IDENTITY_MISMATCH"
          : baselineResult.verdict === "STALE_BASELINE"
            ? "STALE_BASELINE"
            : baselineResult.verdict === "STALE_SUPERSEDED_REVISION"
              ? "STALE_SUPERSEDED_REVISION"
              : "UNVERIFIED_BASELINE";
    return makeFailure(mappedCode, baselineResult.verdict, baselineResult.reason, {
      unaccountedCommitShas: baselineResult.unaccountedCommitShas
    });
  }

  // 6. Target commit provenance check (AUDIT-P4T05-05 F2):
  //    Target commit MUST either:
  //    (a) match the verified baseline commit (clean pre-commit baseline check), OR
  //    (b) match a recorded active-revision attempt for this target (recorded attempt evaluation), OR
  //    (c) match an existing active-revision attempt commit ONLY during an explicit pre-commit
  //        self-remediation run (`isSelfRemediationRun === true`).
  const expectedBaselineCommit = baseline!.baselineCommitSha.trim().toLowerCase();
  const targetMatchesBaseline = targetCommit === expectedBaselineCommit;
  const targetMatchesOwnRecordedAttempt =
    targetRecord !== undefined &&
    targetRecord.specRevisionId === revision.id &&
    targetRecord.taskId === target.taskId &&
    targetRecord.commitSha !== null &&
    targetRecord.commitSha.trim().toLowerCase() === targetCommit;
  const targetAllowedAsSelfRemediationHead =
    input.isSelfRemediationRun === true && activeRevisionCommitSet.has(targetCommit);

  if (
    !targetMatchesBaseline &&
    !targetMatchesOwnRecordedAttempt &&
    !targetAllowedAsSelfRemediationHead
  ) {
    return makeFailure(
      "SOURCE_IDENTITY_MISMATCH",
      "SOURCE_IDENTITY_MISMATCH",
      `Target commit "${targetCommit}" is not backed by an active-revision attempt record for "${target.taskKey}" (${target.attemptId}) or verified baseline "${expectedBaselineCommit}".`,
      { unaccountedCommitShas: [targetCommit] }
    );
  }

  const taskById = new Map<string, LineageTaskSnapshot>();
  for (const task of input.tasks) {
    taskById.set(task.id, task);
  }

  const attemptsByTaskId = new Map<string, LineageAttemptSnapshot[]>();
  for (const attempt of input.attempts) {
    const list = attemptsByTaskId.get(attempt.taskId) ?? [];
    list.push(attempt);
    attemptsByTaskId.set(attempt.taskId, list);
  }
  for (const list of attemptsByTaskId.values()) {
    list.sort((a, b) => a.attemptNumber - b.attemptNumber);
  }

  // 7. Direct DAG upstream ancestry & complete attempt eligibility verification (AUDIT-P4T05-05 F4)
  const unsatisfiedUpstreamTaskIds: string[] = [];
  for (const upstreamTaskId of input.directUpstreamTaskIds) {
    const upstreamTask = taskById.get(upstreamTaskId);
    if (
      upstreamTask === undefined ||
      upstreamTask.specRevisionId !== revision.id ||
      !isTaskSatisfyingReleaseBoundary(upstreamTask, feature.reviewGateMode)
    ) {
      unsatisfiedUpstreamTaskIds.push(upstreamTaskId);
      continue;
    }

    const upstreamAttempts = (attemptsByTaskId.get(upstreamTaskId) ?? []).filter(
      (a) => a.specRevisionId === revision.id
    );
    const latestUpstream = upstreamAttempts[upstreamAttempts.length - 1];
    if (
      latestUpstream === undefined ||
      latestUpstream.commitSha === null ||
      latestUpstream.rejectedByHuman === true ||
      latestUpstream.invalidatedByUpstreamRework === true ||
      latestUpstream.supersededByRevision === true ||
      latestUpstream.state === "Failed" ||
      latestUpstream.state === "Blocked" ||
      (latestUpstream.staticCheckStatus !== undefined &&
        latestUpstream.staticCheckStatus !== "pass")
    ) {
      unsatisfiedUpstreamTaskIds.push(upstreamTaskId);
      continue;
    }

    const upstreamSha = assertStrictGitSha40(
      latestUpstream.commitSha,
      `upstream(${upstreamTaskId}).commitSha`
    );
    const isAnc = await input.gitInspector.isAncestor(upstreamSha, targetCommit);
    if (!isAnc) {
      unsatisfiedUpstreamTaskIds.push(upstreamTaskId);
    }
  }

  if (unsatisfiedUpstreamTaskIds.length > 0) {
    return makeFailure(
      "UPSTREAM_DEPENDENCY_UNSATISFIED",
      baselineResult.verdict,
      `Direct DAG upstream task(s) are not validly completed/ancestral to "${targetCommit}": ${unsatisfiedUpstreamTaskIds.join(", ")}.`,
      { unsatisfiedUpstreamTaskIds }
    );
  }

  // 8. Rejected / invalidated ancestor remediation check
  const remediatedAncestorAttemptIds: string[] = [];
  const unremediatedAncestorAttemptIds: string[] = [];

  for (const attempt of input.attempts) {
    if (attempt.commitSha === null) {
      continue;
    }
    const isContaminated =
      attempt.rejectedByHuman === true || attempt.invalidatedByUpstreamRework === true;
    if (!isContaminated) {
      continue;
    }

    const contaminatedSha = assertStrictGitSha40(
      attempt.commitSha,
      `attempt(${attempt.id}).commitSha`
    );
    // Propagates fatal Git errors (AUDIT-P4T05-01: NEVER fails open!)
    const isAnc = await input.gitInspector.isAncestor(contaminatedSha, targetCommit);
    if (!isAnc) {
      continue;
    }

    // Case A: scoped self-remediation exception for task U's own rework cycle ONLY
    if (attempt.taskId === target.taskId) {
      const taskAttempts = attemptsByTaskId.get(attempt.taskId) ?? [];
      if (
        isTargetSelfRemediationForAttempt(
          target,
          attempt,
          taskAttempts,
          input.isSelfRemediationRun
        )
      ) {
        remediatedAncestorAttemptIds.push(attempt.id);
        continue;
      }
      unremediatedAncestorAttemptIds.push(attempt.id);
      continue;
    }

    // Case B: ancestor belongs to another task U != target.taskId -> must have remediating successor S
    const ownerTask = taskById.get(attempt.taskId);
    const ownerAttempts = (attemptsByTaskId.get(attempt.taskId) ?? []).filter(
      (a) => a.specRevisionId === revision.id
    );
    const latestOwnerAttempt = ownerAttempts[ownerAttempts.length - 1];

    const ownerBoundaryValid =
      ownerTask !== undefined &&
      ownerTask.specRevisionId === revision.id &&
      isTaskSatisfyingReleaseBoundary(ownerTask, feature.reviewGateMode);

    const successorValid =
      latestOwnerAttempt !== undefined &&
      latestOwnerAttempt.attemptNumber > attempt.attemptNumber &&
      latestOwnerAttempt.commitSha !== null &&
      latestOwnerAttempt.rejectedByHuman !== true &&
      latestOwnerAttempt.invalidatedByUpstreamRework !== true &&
      latestOwnerAttempt.supersededByRevision !== true &&
      latestOwnerAttempt.state !== "Failed" &&
      latestOwnerAttempt.state !== "Blocked" &&
      (latestOwnerAttempt.staticCheckStatus === undefined ||
        latestOwnerAttempt.staticCheckStatus === "pass");

    if (!ownerBoundaryValid || !successorValid) {
      unremediatedAncestorAttemptIds.push(attempt.id);
      continue;
    }

    const successorSha = assertStrictGitSha40(
      latestOwnerAttempt.commitSha!,
      `successor(${latestOwnerAttempt.id}).commitSha`
    );
    const supersedesContaminated =
      successorSha !== contaminatedSha &&
      (await input.gitInspector.isAncestor(contaminatedSha, successorSha));
    const precedesOrEqualsTarget = await input.gitInspector.isAncestor(successorSha, targetCommit);

    if (supersedesContaminated && precedesOrEqualsTarget) {
      remediatedAncestorAttemptIds.push(attempt.id);
    } else {
      unremediatedAncestorAttemptIds.push(attempt.id);
    }
  }

  if (unremediatedAncestorAttemptIds.length > 0) {
    return makeFailure(
      "UNREMEDIATED_CONTAMINATED_ANCESTOR",
      baselineResult.verdict,
      `Commit "${targetCommit}" descends from unremediated rejected/invalidated attempt(s): ${unremediatedAncestorAttemptIds.join(", ")}.`,
      {
        remediatedAncestorAttemptIds,
        unremediatedAncestorAttemptIds
      }
    );
  }

  return {
    valid: true,
    reasonCode: "EFFECTIVE_LINEAGE_VALID",
    reason: `Commit "${targetCommit}" has valid effective source lineage anchored to verified baseline "${baseline!.id}" (${baselineResult.verdict}).`,
    baselineVerdict: baselineResult.verdict,
    remediatedAncestorAttemptIds,
    unremediatedAncestorAttemptIds: [],
    unaccountedCommitShas: [],
    unsatisfiedUpstreamTaskIds: []
  };
}

/**
 * Boolean convenience wrapper for `evaluateEffectiveSourceLineage()` (Architecture v1.0 Section 8.2).
 */
export async function isSourceLineageCurrentlyValid(
  input: EvaluateEffectiveSourceLineageInput
): Promise<boolean> {
  const result = await evaluateEffectiveSourceLineage(input);
  return result.valid;
}

// ---------------------------------------------------------------------------
// SourceBaselineVerificationService (Human Review + Emergency Quarantine + Diagnostics)
// ---------------------------------------------------------------------------

export interface VerifyBaselineProposalInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
  readonly decision: "verify" | "reject";
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly verificationMethod: SourceBaselineVerificationMethod;
  readonly actor: string;
  readonly remediationSummary?: string | null;
  readonly reason?: string | null;
  readonly resolvedInvalidationIds?: readonly string[];
  readonly idempotencyKey: string;
  /** Optional Git inspector; when supplied on `decision="verify"`, verifies live branch HEAD + commit/tree identity. */
  readonly gitInspector?: SourceBaselineGitInspector;
  /** Optional deterministic hook invoked right before final pre-DB branch HEAD recheck (for drift tests). */
  readonly beforePersistHook?: () => Promise<void>;
}

export type VerifyBaselineProposalResult =
  | ({ readonly decision: "verify" } & RecordVerifiedSourceBaselineResult)
  | ({ readonly decision: "reject" } & RecordRejectedBaselineProposalResult);

export interface QuarantineActiveBaselineInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevision: string;
  readonly baselineId: string;
  readonly actor: string;
  readonly reason: string;
  readonly idempotencyKey: string;
  /** Optional per-call timeout override (ms) for Operation B async cancellation hook. */
  readonly cancellationTimeoutMs?: number;
}

export type QuarantineCancellationStatus =
  | "not_configured"
  | "dispatched"
  | "failed"
  | "timed_out";

export interface QuarantineActiveBaselineResult extends QuarantineSourceBaselineResult {
  readonly cancellationStatus: QuarantineCancellationStatus;
  readonly cancellationError: string | null;
}

export interface DiagnoseRevisionBaselineInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevision?: string;
  readonly headIdentity?: GitCommitIdentity | null;
  readonly gitInspector?: SourceBaselineGitInspector;
  readonly authorizedPostBaselineCommitShas?: ReadonlySet<string> | readonly string[];
  readonly contaminatedCommitShas?: readonly string[];
  readonly includeMissingActiveRevisions?: boolean;
  /** Optional caller-supplied transaction executor (prevents nested transactions). */
  readonly tx?: SqlExecutor;
}

export interface DiagnoseRevisionBaselineResult {
  readonly verification: SourceBaselineVerificationResult;
  readonly rejectedProposals: readonly RejectedBaselineProposalRecord[];
  readonly quarantineEvents: readonly BaselineQuarantineEventRecord[];
  readonly missingActiveRevisions: readonly MissingSourceBaselineRevisionSummary[];
  readonly actorAuthBoundary: SourceBaselineActorAuthBoundary;
}

export interface SourceBaselineVerificationServiceDeps {
  /** Optional TransactionalDatabase for consistent `REPEATABLE READ READ ONLY` snapshot reads. */
  readonly db?: TransactionalDatabase;
  readonly projects: Pick<ProjectFeatureRepository, "getFeatureByKey">;
  readonly specRevisions: Pick<
    SpecRevisionRepository,
    "getSpecRevisionByKey" | "getSpecRevisionById"
  >;
  readonly sourceBaselines: SourceBaselineRepository;
  /** Default timeout (ms) for Operation B async cancellation hook (defaults to 5000ms). */
  readonly cancellationTimeoutMs?: number;
  /**
   * Optional decoupled Operation B hook invoked strictly AFTER Operation A's short-tx
   * emergency quarantine commits. Any error or timeout in this hook is captured and NEVER
   * rolls back or fails the persisted quarantine.
   */
  readonly onAsyncQuarantineCancellation?: (context: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly featureId: string;
    readonly specRevisionId: string;
    readonly baselineId: string;
    readonly quarantineEventId: string;
    readonly actor: string;
    readonly reason: string;
  }) => Promise<void>;
}

/**
 * Coordinates human source-baseline verification, read-only diagnostics, and decoupled
 * emergency quarantine (`P4-T05 Stage 1`).
 *
 * DB / Git Coordination Honesty Boundary:
 * - PostgreSQL and Git do NOT participate in a single distributed atomic transaction.
 * - Read-only DB snapshots (`REPEATABLE READ READ ONLY` or caller-supplied `tx`) are kept
 *   strictly pure-DB with zero Git I/O held inside DB transactions.
 * - `verifyBaselineProposal` validates authoritative DB identity/hash/approval BEFORE Git I/O,
 *   verifies `feature.gitBranch` HEAD + commit/tree identity, re-verifies `feature.gitBranch`
 *   HEAD immediately before DB persistence, and relies on PostgreSQL `T2..T4b` locking inside
 *   `recordVerifiedSourceBaseline` to detect concurrent DB drift.
 */
export class SourceBaselineVerificationService {
  public constructor(private readonly deps: SourceBaselineVerificationServiceDeps) {}

  private async runConsistentReadOnlyDb<T>(
    tx: SqlExecutor | undefined,
    fn: (executor: SqlExecutor | undefined) => Promise<T>
  ): Promise<T> {
    if (tx !== undefined) {
      return fn(tx);
    }
    if (this.deps.db !== undefined) {
      return runReadOnlySnapshotOrFallback(this.deps.db, (snapTx) => fn(snapTx));
    }
    return fn(undefined);
  }

  private async resolveFeatureAndRevision(
    projectId: string,
    featureId: string,
    explicitSpecRevision?: string,
    tx?: SqlExecutor
  ): Promise<{ readonly feature: FeatureRecord; readonly revision: SpecRevisionRecord }> {
    const feature = await this.deps.projects.getFeatureByKey(projectId, featureId, tx);
    if (feature === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `Feature "${featureId}" not found under project "${projectId}".`,
        { projectId, featureId }
      );
    }

    let revision: SpecRevisionRecord | undefined;
    if (explicitSpecRevision !== undefined) {
      revision = await this.deps.specRevisions.getSpecRevisionByKey(
        feature.id,
        explicitSpecRevision,
        tx
      );
    } else if (feature.activeSpecRevisionId !== null) {
      revision = await this.deps.specRevisions.getSpecRevisionById(
        feature.activeSpecRevisionId,
        tx
      );
    }

    if (revision === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        explicitSpecRevision !== undefined
          ? `Spec revision "${explicitSpecRevision}" not found for feature "${featureId}".`
          : `Feature "${featureId}" has no active spec revision.`,
        {
          projectId,
          featureId,
          featureRecordId: feature.id,
          ...(explicitSpecRevision !== undefined ? { specRevision: explicitSpecRevision } : {})
        }
      );
    }

    return { feature, revision };
  }

  private async loadBaselineDbSnapshot(
    projectId: string,
    featureId: string,
    explicitSpecRevision: string | undefined,
    includeMissingActiveRevisions: boolean,
    tx?: SqlExecutor
  ): Promise<{
    readonly feature: FeatureRecord;
    readonly revision: SpecRevisionRecord;
    readonly specApprovalStatus: SpecRevisionApprovalStatusSummary;
    readonly baseline: VerifiedSourceBaselineRecord | undefined;
    readonly quarantineEvents: readonly BaselineQuarantineEventRecord[];
    readonly rejectedProposals: readonly RejectedBaselineProposalRecord[];
    readonly priorBaselines: readonly VerifiedSourceBaselineRecord[];
    readonly missingActiveRevisions: readonly MissingSourceBaselineRevisionSummary[];
  }> {
    return this.runConsistentReadOnlyDb(tx, async (snapTx) => {
      const { feature, revision } = await this.resolveFeatureAndRevision(
        projectId,
        featureId,
        explicitSpecRevision,
        snapTx
      );
      const specApprovalStatus = await this.deps.sourceBaselines.getSpecRevisionApprovalStatus(
        revision.id,
        snapTx
      );
      const baseline = await this.deps.sourceBaselines.getVerifiedSourceBaselineByRevision(
        revision.id,
        snapTx
      );
      const quarantineEvents = await this.deps.sourceBaselines.listQuarantineEventsForRevision(
        revision.id,
        snapTx
      );
      const rejectedProposals = await this.deps.sourceBaselines.listRejectedProposalsForRevision(
        revision.id,
        snapTx
      );
      const priorBaselines = await this.deps.sourceBaselines.listPriorRevisionBaselines(
        feature.id,
        revision.id,
        snapTx
      );
      const missingActiveRevisions = includeMissingActiveRevisions
        ? await this.deps.sourceBaselines.listActiveRevisionsMissingSourceBaseline(
            projectId,
            snapTx
          )
        : [];
      return {
        feature,
        revision,
        specApprovalStatus,
        baseline,
        quarantineEvents,
        rejectedProposals,
        priorBaselines,
        missingActiveRevisions
      };
    });
  }

  public async verifyActiveRevisionSourceBaseline(input: {
    readonly projectId: string;
    readonly featureId: string;
    readonly specRevision?: string;
    readonly headIdentity?: GitCommitIdentity | null;
    readonly gitInspector?: SourceBaselineGitInspector;
    readonly authorizedPostBaselineCommitShas?: ReadonlySet<string> | readonly string[];
    readonly contaminatedCommitShas?: readonly string[];
    /** Optional caller-supplied transaction executor (no nested transactions). */
    readonly tx?: SqlExecutor;
  }): Promise<SourceBaselineVerificationResult> {
    // Pure DB consistent snapshot FIRST (zero Git I/O held inside DB transaction!)
    const snap = await this.loadBaselineDbSnapshot(
      input.projectId,
      input.featureId,
      input.specRevision,
      false,
      input.tx
    );

    const headIdentity =
      input.headIdentity !== undefined
        ? input.headIdentity
        : input.gitInspector !== undefined
          ? await input.gitInspector.resolveCommitAndTree(snap.feature.gitBranch)
          : null;

    return evaluateActiveRevisionSourceBaseline({
      feature: snap.feature,
      revision: snap.revision,
      specApprovalStatus: snap.specApprovalStatus,
      baseline: snap.baseline ?? null,
      quarantineEvents: snap.quarantineEvents,
      rejectedProposals: snap.rejectedProposals,
      priorRevisionBaselines: snap.priorBaselines,
      headIdentity,
      ...(input.gitInspector !== undefined ? { gitInspector: input.gitInspector } : {}),
      ...(input.authorizedPostBaselineCommitShas !== undefined
        ? { authorizedPostBaselineCommitShas: input.authorizedPostBaselineCommitShas }
        : {}),
      ...(input.contaminatedCommitShas !== undefined
        ? { contaminatedCommitShas: input.contaminatedCommitShas }
        : {})
    });
  }

  /**
   * AUDIT-P4T05-06 Validation Order:
   * 1. Validate human actor, 40-hex commit/tree SHAs, and method preconditions.
   * 2. Read authoritative feature, revision, and spec_approvals in one consistent DB snapshot.
   * 3. Validate expected snapshot hash, active revision, and spec approval BEFORE any Git I/O.
   * 4. For `verify` with `gitInspector`, verify `feature.gitBranch` exists, matches candidate
   *    `(commitSha, treeSha)`, verify commit object identity, and re-verify branch HEAD right
   *    before DB mutation (failing closed on mid-validation branch drift).
   * 5. Persist via atomic `T2..T4b -> T9` repository mutation.
   */
  public async verifyBaselineProposal(
    input: VerifyBaselineProposalInput
  ): Promise<VerifyBaselineProposalResult> {
    const actor = assertHumanReviewActor(input.actor);
    const normalizedCommit = assertStrictGitSha40(input.baselineCommitSha, "baselineCommitSha");
    const normalizedTree = assertStrictGitSha40(input.baselineTreeSha, "baselineTreeSha");

    // Steps 1-3: Authoritative DB snapshot + hash/active/approval checks strictly BEFORE Git I/O
    const precheck = await this.runConsistentReadOnlyDb(undefined, async (snapTx) => {
      const { feature, revision } = await this.resolveFeatureAndRevision(
        input.projectId,
        input.featureId,
        input.specRevision,
        snapTx
      );
      const specApprovalStatus = await this.deps.sourceBaselines.getSpecRevisionApprovalStatus(
        revision.id,
        snapTx
      );
      return { feature, revision, specApprovalStatus };
    });

    const { feature, revision, specApprovalStatus } = precheck;

    if (revision.specRevision !== input.specRevision) {
      throw new WorkflowError(
        "WF_STALE_SPEC_REVISION",
        `Spec revision mismatch: expected "${input.specRevision}", persisted "${revision.specRevision}".`,
        { specRevisionId: revision.id, specRevision: revision.specRevision }
      );
    }
    if (revision.snapshotHash !== input.expectedSnapshotHash) {
      throw new WorkflowError(
        "WF_SPEC_HASH_MISMATCH",
        `Snapshot hash mismatch for spec revision "${revision.specRevision}".`,
        {
          specRevisionId: revision.id,
          specRevision: revision.specRevision,
          expectedSnapshotHash: input.expectedSnapshotHash,
          actualSnapshotHash: revision.snapshotHash
        }
      );
    }
    if (specApprovalStatus.hasRejected) {
      throw new WorkflowError(
        "WF_SPEC_REVISION_REJECTED",
        `Spec revision "${revision.specRevision}" was rejected and cannot receive baseline review.`,
        { specRevisionId: revision.id, specRevision: revision.specRevision }
      );
    }
    if (!specApprovalStatus.hasApproved) {
      throw new WorkflowError(
        "WF_SPEC_APPROVAL_REQUIRED",
        `Spec revision "${revision.specRevision}" must be approved by a human before baseline review.`,
        { specRevisionId: revision.id, specRevision: revision.specRevision }
      );
    }
    if (feature.activeSpecRevisionId !== revision.id) {
      throw new WorkflowError(
        "WF_STALE_SUPERSEDED_REVISION",
        `Spec revision "${revision.specRevision}" (${revision.id}) is not the active revision (${feature.activeSpecRevisionId ?? "none"}).`,
        {
          featureRecordId: feature.id,
          specRevisionId: revision.id,
          specRevision: revision.specRevision,
          ...(feature.activeSpecRevisionId !== null
            ? { activeSpecRevisionId: feature.activeSpecRevisionId }
            : {}),
          verdict: "STALE_SUPERSEDED_REVISION"
        }
      );
    }

    if (input.decision === "reject") {
      const rejected = await this.deps.sourceBaselines.recordRejectedBaselineProposal({
        projectId: input.projectId,
        featureRecordId: feature.id,
        specRevisionId: revision.id,
        expectedSpecRevision: input.specRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        featureBranch: feature.gitBranch,
        baselineCommitSha: normalizedCommit,
        baselineTreeSha: normalizedTree,
        verificationMethod: input.verificationMethod,
        reason: input.reason ?? "",
        actor,
        idempotencyKey: input.idempotencyKey
      });
      return { decision: "reject", ...rejected };
    }

    // Step 4: Live Git feature-branch binding & commit/tree verification (strictly outside DB tx)
    if (input.gitInspector !== undefined) {
      const verifyBranchHeadMatches = async (phase: string): Promise<void> => {
        const branchHead = await input.gitInspector!.resolveCommitAndTree(feature.gitBranch);
        if (branchHead === null) {
          throw new WorkflowError(
            "WF_STALE_BASELINE",
            `Feature branch "${feature.gitBranch}" does not exist or has no resolvable HEAD commit (${phase}).`,
            {
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision,
              baselineCommitSha: normalizedCommit,
              baselineTreeSha: normalizedTree,
              verdict: "STALE_BASELINE"
            }
          );
        }
        if (branchHead.commitSha !== normalizedCommit || branchHead.treeSha !== normalizedTree) {
          throw new WorkflowError(
            "WF_SOURCE_IDENTITY_MISMATCH",
            `Feature branch "${feature.gitBranch}" HEAD (${branchHead.commitSha} / tree ${branchHead.treeSha}) does not match proposed baseline (${normalizedCommit} / tree ${normalizedTree}) (${phase}).`,
            {
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision,
              baselineCommitSha: normalizedCommit,
              baselineTreeSha: normalizedTree,
              verdict: "SOURCE_IDENTITY_MISMATCH"
            }
          );
        }
      };

      await verifyBranchHeadMatches("initial branch verification");

      const actualCommit = await input.gitInspector.resolveCommitAndTree(normalizedCommit);
      if (actualCommit === null) {
        throw new WorkflowError(
          "WF_STALE_BASELINE",
          `Proposed baseline commit "${normalizedCommit}" could not be resolved in Git.`,
          {
            specRevisionId: revision.id,
            specRevision: revision.specRevision,
            baselineCommitSha: normalizedCommit,
            baselineTreeSha: normalizedTree,
            verdict: "STALE_BASELINE"
          }
        );
      }
      if (actualCommit.treeSha !== normalizedTree) {
        throw new WorkflowError(
          "WF_SOURCE_IDENTITY_MISMATCH",
          `Proposed baseline tree "${normalizedTree}" does not match Git commit "${normalizedCommit}" tree "${actualCommit.treeSha}".`,
          {
            specRevisionId: revision.id,
            specRevision: revision.specRevision,
            baselineCommitSha: normalizedCommit,
            baselineTreeSha: normalizedTree,
            verdict: "SOURCE_IDENTITY_MISMATCH"
          }
        );
      }

      if (input.beforePersistHook !== undefined) {
        await input.beforePersistHook();
      }

      // Immediate pre-DB revalidation to catch mid-validation branch HEAD drift
      await verifyBranchHeadMatches("pre-persist branch revalidation");
    }

    // Step 5: Persist immutable baseline under T2..T4b -> T9 locks
    const verified = await this.deps.sourceBaselines.recordVerifiedSourceBaseline({
      projectId: input.projectId,
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      expectedSpecRevision: input.specRevision,
      expectedSnapshotHash: input.expectedSnapshotHash,
      featureBranch: feature.gitBranch,
      baselineCommitSha: normalizedCommit,
      baselineTreeSha: normalizedTree,
      verificationMethod: input.verificationMethod,
      ...(input.remediationSummary !== undefined
        ? { remediationSummary: input.remediationSummary }
        : {}),
      ...(input.resolvedInvalidationIds !== undefined
        ? { resolvedInvalidationIds: input.resolvedInvalidationIds }
        : {}),
      actor,
      idempotencyKey: input.idempotencyKey
    });
    return { decision: "verify", ...verified };
  }

  /**
   * Executes decoupled Emergency Source Baseline Quarantine (`P4-CLOSE-F02`):
   * - Operation A: Synchronous short DB transaction (`T2(U) -> T3(U) -> T4a(S) -> T4b(S) -> T9(I)`).
   * - Operation B: Best-effort bounded asynchronous cancellation hook invoked AFTER Operation A commits.
   *   Failure or timeout in Operation B NEVER rolls back or fails the persisted quarantine, and late
   *   rejections after timeout are safely caught without unhandled promise rejections (AUDIT-P4T05-08).
   */
  public async quarantineBaseline(
    input: QuarantineActiveBaselineInput
  ): Promise<QuarantineActiveBaselineResult> {
    const actor = assertHumanReviewActor(input.actor);
    const { feature, revision } = await this.resolveFeatureAndRevision(
      input.projectId,
      input.featureId,
      input.specRevision
    );

    const quarantineResult = await this.deps.sourceBaselines.quarantineSourceBaseline({
      projectId: input.projectId,
      featureRecordId: feature.id,
      specRevisionId: revision.id,
      baselineId: input.baselineId,
      actor,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey
    });

    if (this.deps.onAsyncQuarantineCancellation === undefined) {
      return {
        ...quarantineResult,
        cancellationStatus: "not_configured",
        cancellationError: null
      };
    }

    const timeoutMs =
      input.cancellationTimeoutMs ??
      this.deps.cancellationTimeoutMs ??
      DEFAULT_QUARANTINE_CANCELLATION_TIMEOUT_MS;
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_QUARANTINE_CANCELLATION_TIMEOUT_MS;

    const hookContext = {
      projectId: input.projectId,
      featureRecordId: feature.id,
      featureId: feature.featureId,
      specRevisionId: revision.id,
      baselineId: quarantineResult.baseline.id,
      quarantineEventId: quarantineResult.quarantineEvent.id,
      actor,
      reason: input.reason
    };

    let hookPromise: Promise<void>;
    try {
      hookPromise = Promise.resolve(this.deps.onAsyncQuarantineCancellation(hookContext));
    } catch (syncError) {
      return {
        ...quarantineResult,
        cancellationStatus: "failed",
        cancellationError: syncError instanceof Error ? syncError.message : String(syncError)
      };
    }

    // Attach permanent rejection sink so a late rejection after timeout NEVER becomes unhandled
    hookPromise.catch(() => {
      // Observed via race below or safely suppressed if timeout already returned.
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race<
        | { readonly status: "dispatched" }
        | { readonly status: "failed"; readonly error: string }
        | { readonly status: "timed_out" }
      >([
        hookPromise.then(
          () => ({ status: "dispatched" as const }),
          (err: unknown) => ({
            status: "failed" as const,
            error: err instanceof Error ? err.message : String(err)
          })
        ),
        new Promise<{ readonly status: "timed_out" }>((resolvePromise) => {
          timer = setTimeout(() => resolvePromise({ status: "timed_out" }), effectiveTimeoutMs);
          if (typeof timer.unref === "function") {
            timer.unref();
          }
        })
      ]);

      if (outcome.status === "dispatched") {
        return {
          ...quarantineResult,
          cancellationStatus: "dispatched",
          cancellationError: null
        };
      }
      if (outcome.status === "timed_out") {
        return {
          ...quarantineResult,
          cancellationStatus: "timed_out",
          cancellationError:
            `Operation B cancellation hook did not settle within ${effectiveTimeoutMs}ms ` +
            "(Operation A quarantine remains durably committed; underlying hook was not forcibly aborted)."
        };
      }
      return {
        ...quarantineResult,
        cancellationStatus: "failed",
        cancellationError: outcome.error
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Strictly read-only diagnostic view (`factory spec verify-baseline --diagnose`).
   * Executes ONE consistent read-only DB snapshot (no redundant double reads, zero writes, zero backfill).
   */
  public async diagnoseRevisionBaseline(
    input: DiagnoseRevisionBaselineInput
  ): Promise<DiagnoseRevisionBaselineResult> {
    const snap = await this.loadBaselineDbSnapshot(
      input.projectId,
      input.featureId,
      input.specRevision,
      input.includeMissingActiveRevisions !== false,
      input.tx
    );

    const headIdentity =
      input.headIdentity !== undefined
        ? input.headIdentity
        : input.gitInspector !== undefined
          ? await input.gitInspector.resolveCommitAndTree(snap.feature.gitBranch)
          : null;

    const verification = await evaluateActiveRevisionSourceBaseline({
      feature: snap.feature,
      revision: snap.revision,
      specApprovalStatus: snap.specApprovalStatus,
      baseline: snap.baseline ?? null,
      quarantineEvents: snap.quarantineEvents,
      rejectedProposals: snap.rejectedProposals,
      priorRevisionBaselines: snap.priorBaselines,
      headIdentity,
      ...(input.gitInspector !== undefined ? { gitInspector: input.gitInspector } : {}),
      ...(input.authorizedPostBaselineCommitShas !== undefined
        ? { authorizedPostBaselineCommitShas: input.authorizedPostBaselineCommitShas }
        : {}),
      ...(input.contaminatedCommitShas !== undefined
        ? { contaminatedCommitShas: input.contaminatedCommitShas }
        : {})
    });

    return {
      verification,
      rejectedProposals: snap.rejectedProposals,
      quarantineEvents: snap.quarantineEvents,
      missingActiveRevisions: snap.missingActiveRevisions,
      actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
    };
  }
}
