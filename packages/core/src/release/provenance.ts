import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import {
  assertNoSymlinkInRootChain,
  assertRegularNonSymlinkFile,
  canonicalizePathSafely,
  isCanonicalPathStrictlyInside
} from "../artifacts/fs-guard.js";
import type {
  ArtifactStorageBackend,
  BuildRecord,
  ProductArtifactRecord,
  ProductArtifactType
} from "../artifacts/types.js";
import type {
  ArtifactsReleaseRepository,
  BaselineQuarantineEventRecord,
  FactoryRepositories,
  FeatureRecord,
  SourceBaselineRepository,
  SpecRevisionApprovalStatusSummary,
  SpecRevisionRecord,
  SqlExecutor,
  Tier4bSourceBaselineLockHook,
  VerifiedSourceBaselineRecord
} from "../repositories/index.js";
import { WorkflowError } from "../workflow/errors.js";
import {
  evaluateActiveRevisionSourceBaseline,
  evaluateEffectiveSourceLineage,
  type EffectiveSourceLineageResult,
  type GitCommitIdentity,
  type LineageAttemptSnapshot,
  type LineageTaskSnapshot,
  type SourceBaselineGitInspector,
  type SourceBaselineVerdict
} from "../workflow/source-baseline.js";
import { assertHumanReviewActor } from "../workflow/state-machine.js";
import type { TaskOutputManifestEntryInput } from "../workflow/types.js";
import { ReleaseGateError, type ReleaseGateErrorCode } from "./errors.js";
import { evaluateReleaseSigningGate } from "./policy.js";
import {
  captureRegularFileIdentity,
  unlinkRegularFileIfIdentityMatches,
  type FileIdentitySnapshot
} from "./signer.js";
import type {
  AndroidReleaseSignResult,
  IdentityAssuranceLevel,
  ReleaseApprovalDecision,
  ReleaseApprovalRecord,
  ReleaseSigningPolicy,
  SigningEventRecord
} from "./types.js";

function normalizeForFsCompare(filePath: string): string {
  const normalized = resolve(filePath).replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export const TASK_OUTPUT_MANIFEST_EVENT_TYPE = "task.output_manifest.recorded" as const;

/** Exact append-only audit event emitted by P4-T07 Option A cascade invalidation (`workflow/engine.ts`). */
export const TASK_CASCADE_INVALIDATED_EVENT_TYPE = "task.invalidated_by_upstream_rework" as const;

export const NON_BUILD_PRODUCT_ARTIFACT_TYPES = [
  "source_ref",
  "asset_ref",
  "unity_scene",
  "unity_prefab"
] as const;

export type NonBuildProductArtifactType = (typeof NON_BUILD_PRODUCT_ARTIFACT_TYPES)[number];

const NON_BUILD_TYPE_SET = new Set<string>(NON_BUILD_PRODUCT_ARTIFACT_TYPES);
const GIT_SHA40_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isNonBuildProductArtifactType(
  value: string
): value is NonBuildProductArtifactType {
  return NON_BUILD_TYPE_SET.has(value);
}

export interface TaskOutputManifestEntry {
  readonly relativePath: string;
  readonly artifactType: ProductArtifactType;
  readonly sha256: string;
  readonly byteLength: number;
  readonly storageRef?: string;
}

export interface TaskOutputManifestPayload {
  readonly schemaVersion: "1.0";
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly baselineId: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly idempotencyKey: string;
  readonly outputs: readonly TaskOutputManifestEntry[];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function normalizeGitSha40(raw: string, fieldName: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!GIT_SHA40_RE.test(normalized)) {
    throw new WorkflowError(
      "WF_SOURCE_IDENTITY_MISMATCH",
      `${fieldName} must be a 40-character hexadecimal Git SHA (received ${JSON.stringify(raw)}).`
    );
  }
  return normalized;
}

function normalizeSha256(raw: string, fieldName: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new WorkflowError(
      "WF_SOURCE_IDENTITY_MISMATCH",
      `${fieldName} must be a 64-character hexadecimal SHA-256 digest (received ${JSON.stringify(raw)}).`
    );
  }
  return normalized;
}

function normalizeManifestRelativePath(raw: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new WorkflowError("WF_INVALID_INPUT", "Manifest output relativePath must be non-empty.");
  }
  if (raw !== raw.trim() || CONTROL_CHAR_RE.test(raw)) {
    throw new WorkflowError(
      "WF_SOURCE_IDENTITY_MISMATCH",
      `Manifest output relativePath ${JSON.stringify(raw)} contains whitespace or control characters.`
    );
  }
  if (
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    /^[A-Za-z]:/.test(raw) ||
    raw.includes(":") ||
    raw.includes("\\")
  ) {
    throw new WorkflowError(
      "WF_SOURCE_IDENTITY_MISMATCH",
      `Manifest output relativePath ${JSON.stringify(raw)} must be a safe relative POSIX path.`
    );
  }
  const segments = raw.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("..")) {
      throw new WorkflowError(
        "WF_SOURCE_IDENTITY_MISMATCH",
        `Manifest output relativePath ${JSON.stringify(raw)} contains empty or traversal segment "${seg}".`
      );
    }
  }
  return segments.join("/");
}

async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => rejectPromise(err));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/**
 * Validates and normalizes `TaskOutputManifestEntryInput` items deterministically (sorted by
 * `relativePath`, rejecting duplicate paths, invalid SHAs, path traversal, and invalid byte sizes).
 */
export function normalizeTaskOutputManifestEntries(
  outputs: readonly TaskOutputManifestEntryInput[]
): readonly TaskOutputManifestEntry[] {
  const seenPaths = new Set<string>();
  const normalized: TaskOutputManifestEntry[] = [];
  for (const entry of outputs) {
    const relativePath = normalizeManifestRelativePath(entry.relativePath);
    if (seenPaths.has(relativePath)) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        `Duplicate manifest output relativePath "${relativePath}".`
      );
    }
    seenPaths.add(relativePath);
    const sha256 = normalizeSha256(entry.sha256, `output(${relativePath}).sha256`);
    if (!Number.isInteger(entry.byteLength) || entry.byteLength < 0) {
      throw new WorkflowError(
        "WF_INVALID_INPUT",
        `Manifest output "${relativePath}" byteLength must be a non-negative integer.`
      );
    }
    const storageRef =
      entry.storageRef !== undefined && entry.storageRef.trim().length > 0
        ? entry.storageRef.trim()
        : undefined;
    normalized.push({
      relativePath,
      artifactType: entry.artifactType,
      sha256,
      byteLength: entry.byteLength,
      ...(storageRef !== undefined ? { storageRef } : {})
    });
  }
  return normalized.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0
  );
}

/**
 * Verifies every declared manifest output file against actual regular non-symlink bytes on disk
 * inside `worktreePath` (strictly OUTSIDE PostgreSQL transactions — 3-phase external-I/O separation).
 *
 * Fails closed on missing files, symlinks/junctions, path escapes, byte-length drift, or forged SHA-256.
 */
export async function verifyManifestOutputsOnDisk(params: {
  readonly worktreePath: string;
  readonly outputs: readonly TaskOutputManifestEntry[];
}): Promise<readonly TaskOutputManifestEntry[]> {
  const canonicalRoot = canonicalizePathSafely(params.worktreePath, "Task worktree root");
  const verified: TaskOutputManifestEntry[] = [];

  for (const entry of params.outputs) {
    const relativePath = normalizeManifestRelativePath(entry.relativePath);
    const absoluteTarget = resolve(canonicalRoot, relativePath);
    assertNoSymlinkInRootChain(canonicalRoot, absoluteTarget);
    const stats = assertRegularNonSymlinkFile(
      absoluteTarget,
      `Task output manifest entry "${relativePath}"`
    );
    const canonicalTarget = canonicalizePathSafely(
      absoluteTarget,
      `Task output manifest entry "${relativePath}"`
    );
    if (!isCanonicalPathStrictlyInside(canonicalRoot, canonicalTarget)) {
      throw new WorkflowError(
        "WF_SOURCE_IDENTITY_MISMATCH",
        `Manifest output "${relativePath}" escapes worktree root "${canonicalRoot}".`
      );
    }
    if (stats.size !== entry.byteLength) {
      throw new WorkflowError(
        "WF_SOURCE_IDENTITY_MISMATCH",
        `Manifest output "${relativePath}" byteLength mismatch: declared ${entry.byteLength}, actual on disk ${stats.size}.`
      );
    }
    const actualSha256 = await computeFileSha256(canonicalTarget);
    if (actualSha256.toLowerCase() !== entry.sha256.toLowerCase()) {
      throw new WorkflowError(
        "WF_SOURCE_IDENTITY_MISMATCH",
        `Manifest output "${relativePath}" SHA-256 mismatch: declared ${entry.sha256}, actual on disk ${actualSha256}.`
      );
    }
    verified.push({
      ...entry,
      relativePath,
      sha256: actualSha256.toLowerCase(),
      byteLength: stats.size
    });
  }

  return verified;
}

/**
 * Serializes a validated A2 baseline-bound `TaskOutputManifestPayload` into deterministic
 * snake_case JSON suitable for append-only `audit_events.payload_json` and exact idempotency checks.
 */
export function buildTaskOutputManifestAuditPayload(
  manifest: TaskOutputManifestPayload
): Readonly<Record<string, unknown>> {
  const normalizedOutputs = normalizeTaskOutputManifestEntries(manifest.outputs);
  return {
    schema_version: "1.0",
    project_id: manifest.projectId,
    feature_record_id: manifest.featureRecordId,
    spec_revision_id: manifest.specRevisionId,
    spec_revision: manifest.specRevision,
    snapshot_hash: normalizeSha256(manifest.snapshotHash, "snapshotHash"),
    baseline_id: manifest.baselineId.trim(),
    baseline_commit_sha: normalizeGitSha40(manifest.baselineCommitSha, "baselineCommitSha"),
    baseline_tree_sha: normalizeGitSha40(manifest.baselineTreeSha, "baselineTreeSha"),
    task_id: manifest.taskId,
    attempt_id: manifest.attemptId,
    commit_sha: normalizeGitSha40(manifest.commitSha, "commitSha"),
    tree_sha: normalizeGitSha40(manifest.treeSha, "treeSha"),
    idempotency_key: manifest.idempotencyKey.trim(),
    outputs: normalizedOutputs.map((entry) => ({
      relative_path: entry.relativePath,
      artifact_type: entry.artifactType,
      sha256: entry.sha256,
      byte_length: entry.byteLength,
      ...(entry.storageRef !== undefined ? { storage_ref: entry.storageRef } : {})
    }))
  };
}

export function canonicalizeTaskOutputManifestAuditPayload(
  payload: Readonly<Record<string, unknown>>
): string {
  return canonicalJson(payload);
}

// ---------------------------------------------------------------------------
// Central Artifact Provenance & Quarantine Release Guard Evaluator (P4-T09)
// ---------------------------------------------------------------------------

export interface ArtifactProvenanceTarget {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly gitCommitSha: string | null;
  readonly artifactType: ProductArtifactType;
  readonly sha256: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface EvaluateArtifactProvenanceValidityInput {
  readonly artifact: ArtifactProvenanceTarget;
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
  /** Optional explicitly declared baseline binding (e.g. from TaskOutputManifest or metadata). */
  readonly declaredBaselineId?: string | null;
  readonly declaredBaselineCommitSha?: string | null;
  readonly declaredBaselineTreeSha?: string | null;
  readonly declaredTreeSha?: string | null;
  /** When true, requires an explicit baselineId on artifact metadata or declaredBaselineId. */
  readonly requireExplicitBaselineBinding?: boolean;
  /** Current feature branch or artifact commit/tree identity (or resolved via gitInspector). */
  readonly headIdentity?: GitCommitIdentity | null;
  readonly gitInspector?: SourceBaselineGitInspector;
  readonly tasks?: readonly LineageTaskSnapshot[];
  readonly attempts?: readonly LineageAttemptSnapshot[];
  readonly directUpstreamTaskIds?: readonly string[];
  readonly invalidatedArtifactIds?: ReadonlySet<string> | readonly string[];
}

export interface ArtifactProvenanceValidityResult {
  readonly valid: boolean;
  readonly errorCode: ReleaseGateErrorCode | null;
  readonly reason: string;
  readonly baselineVerdict: SourceBaselineVerdict;
  readonly baselineId: string | null;
  readonly quarantineEventIds: readonly string[];
  readonly lineageResult: EffectiveSourceLineageResult | null;
  readonly contaminatedAttemptIds: readonly string[];
  readonly contaminatedTaskIds: readonly string[];
}

function readOptionalStringMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[]
): string | null {
  if (metadata === undefined) {
    return null;
  }
  for (const key of keys) {
    const val = metadata[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function mapBaselineVerdictToReleaseErrorCode(
  verdict: SourceBaselineVerdict
): ReleaseGateErrorCode {
  switch (verdict) {
    case "INVALIDATED_BASELINE":
      return "REL_BASELINE_INVALIDATED";
    case "STALE_SUPERSEDED_REVISION":
      return "REL_STALE_SUPERSEDED_REVISION";
    case "CONTAMINATED_BASELINE":
      return "REL_ARTIFACT_CONTAMINATED_BY_REWORK";
    case "SOURCE_IDENTITY_MISMATCH":
      return "REL_SOURCE_IDENTITY_MISMATCH";
    case "UNVERIFIED_BASELINE":
    case "STALE_BASELINE":
    default:
      return "REL_BASELINE_UNVERIFIED";
  }
}

/**
 * Central deterministic provenance & quarantine validator for builds, non-build outputs,
 * release approvals, and release signing (Architecture v1.0 Sections 6.3, 6.6, 8.2, P4-T09).
 *
 * Verifies:
 * 1. Project, feature, and active immutable spec revision ownership & snapshot hash.
 * 2. Spec approval precondition (when `specApprovalStatus` is supplied).
 * 3. Accepted, non-quarantined A2 source baseline via `evaluateActiveRevisionSourceBaseline()`.
 * 4. Explicit baseline ID / commit SHA / tree SHA binding (never allows cross-baseline substitution).
 * 5. Permanent artifact invalidation immutability (invalidated/contaminated artifacts NEVER revalidate).
 * 6. Task & attempt provenance, Git commit/tree identity, and full `evaluateEffectiveSourceLineage()`.
 * 7. Feature-level contamination check against rejected/invalidated attempts in ancestry.
 */
export async function evaluateArtifactProvenanceValidity(
  input: EvaluateArtifactProvenanceValidityInput
): Promise<ArtifactProvenanceValidityResult> {
  const { artifact, feature, revision, baseline } = input;
  const tasks = input.tasks ?? [];
  const attempts = input.attempts ?? [];
  const invalidatedArtifactSet = new Set<string>(
    input.invalidatedArtifactIds !== undefined ? [...input.invalidatedArtifactIds] : []
  );

  const fail = (
    errorCode: ReleaseGateErrorCode,
    baselineVerdict: SourceBaselineVerdict,
    reason: string,
    extra: Partial<{
      quarantineEventIds: readonly string[];
      lineageResult: EffectiveSourceLineageResult | null;
      contaminatedAttemptIds: readonly string[];
      contaminatedTaskIds: readonly string[];
    }> = {}
  ): ArtifactProvenanceValidityResult => ({
    valid: false,
    errorCode,
    reason,
    baselineVerdict,
    baselineId: baseline?.id ?? null,
    quarantineEventIds: extra.quarantineEventIds ?? [],
    lineageResult: extra.lineageResult ?? null,
    contaminatedAttemptIds: extra.contaminatedAttemptIds ?? [],
    contaminatedTaskIds: extra.contaminatedTaskIds ?? []
  });

  // 1. Project / feature / revision ownership & snapshot binding
  if (
    artifact.projectId !== feature.projectId ||
    artifact.featureRecordId !== feature.id ||
    revision.projectId !== feature.projectId ||
    revision.featureRecordId !== feature.id ||
    artifact.specRevisionId !== revision.id ||
    artifact.specRevision !== revision.specRevision ||
    artifact.snapshotHash.trim().toLowerCase() !== revision.snapshotHash.trim().toLowerCase()
  ) {
    return fail(
      "REL_SOURCE_IDENTITY_MISMATCH",
      "SOURCE_IDENTITY_MISMATCH",
      `Artifact "${artifact.id}" project/feature/spec-revision/snapshot binding does not match active target (${feature.featureId}/${revision.specRevision}).`
    );
  }

  // 2. Active immutable spec revision check
  if (
    feature.activeSpecRevisionId === null ||
    feature.activeSpecRevisionId !== revision.id ||
    artifact.specRevisionId !== feature.activeSpecRevisionId
  ) {
    return fail(
      "REL_STALE_SUPERSEDED_REVISION",
      "STALE_SUPERSEDED_REVISION",
      `Artifact "${artifact.id}" belongs to superseded or inactive spec revision "${revision.specRevision}" (${revision.id}); active revision is "${feature.activeSpecRevisionId ?? "none"}".`
    );
  }

  // 3. Permanent artifact-level invalidation immutability
  if (
    invalidatedArtifactSet.has(artifact.id) ||
    artifact.metadata?.["invalidated"] === true ||
    artifact.metadata?.["contaminatedByRework"] === true
  ) {
    return fail(
      "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
      baseline !== null ? "VERIFIED_CLEAN_BASELINE" : "UNVERIFIED_BASELINE",
      `Artifact "${artifact.id}" is permanently marked invalidated/contaminated and can never be revalidated for release.`
    );
  }

  // 4. Resolve authoritative commit/tree identity if gitInspector + artifact.gitCommitSha supplied
  let artifactCommitSha: string | null = null;
  if (artifact.gitCommitSha !== null && artifact.gitCommitSha.trim().length > 0) {
    const candidate = artifact.gitCommitSha.trim().toLowerCase();
    if (!GIT_SHA40_RE.test(candidate)) {
      return fail(
        "REL_SOURCE_IDENTITY_MISMATCH",
        "SOURCE_IDENTITY_MISMATCH",
        `Artifact "${artifact.id}" has malformed gitCommitSha "${artifact.gitCommitSha}".`
      );
    }
    artifactCommitSha = candidate;
  }

  let resolvedHeadIdentity: GitCommitIdentity | null = input.headIdentity ?? null;
  if (resolvedHeadIdentity === null && artifactCommitSha !== null && input.gitInspector !== undefined) {
    resolvedHeadIdentity = await input.gitInspector.resolveCommitAndTree(artifactCommitSha);
    if (resolvedHeadIdentity === null) {
      return fail(
        "REL_SOURCE_IDENTITY_MISMATCH",
        "STALE_BASELINE",
        `Artifact "${artifact.id}" commit "${artifactCommitSha}" could not be resolved in Git.`
      );
    }
  } else if (resolvedHeadIdentity === null && baseline !== null) {
    resolvedHeadIdentity = {
      commitSha: artifactCommitSha ?? baseline.baselineCommitSha.trim().toLowerCase(),
      treeSha: baseline.baselineTreeSha.trim().toLowerCase()
    };
  }

  const authorizedPostBaselineCommitShas = new Set<string>();
  for (const att of attempts) {
    if (att.specRevisionId === revision.id && att.commitSha !== null) {
      const sha = att.commitSha.trim().toLowerCase();
      if (GIT_SHA40_RE.test(sha)) {
        authorizedPostBaselineCommitShas.add(sha);
      }
    }
  }

  const contaminatedCommitShas: string[] = [];
  const contaminatedAttemptIds: string[] = [];
  for (const att of attempts) {
    if (
      att.rejectedByHuman === true ||
      att.invalidatedByUpstreamRework === true ||
      att.supersededByRevision === true
    ) {
      contaminatedAttemptIds.push(att.id);
      if (att.commitSha !== null && GIT_SHA40_RE.test(att.commitSha.trim().toLowerCase())) {
        contaminatedCommitShas.push(att.commitSha.trim().toLowerCase());
      }
    }
  }

  // 5. Evaluate active revision A2 source baseline & quarantine state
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
    headIdentity: resolvedHeadIdentity,
    ...(input.gitInspector !== undefined ? { gitInspector: input.gitInspector } : {}),
    ...(input.gitInspector !== undefined || attempts.length > 0
      ? { authorizedPostBaselineCommitShas }
      : {}),
    ...(contaminatedCommitShas.length > 0 ? { contaminatedCommitShas } : {})
  });

  if (!baselineResult.allowed) {
    const mappedCode =
      baselineResult.errorCode === "WF_SPEC_APPROVAL_REQUIRED" ||
        baselineResult.errorCode === "WF_SPEC_REVISION_REJECTED"
        ? "REL_SPEC_NOT_APPROVED"
        : mapBaselineVerdictToReleaseErrorCode(baselineResult.verdict);
    return fail(mappedCode, baselineResult.verdict, baselineResult.reason, {
      quarantineEventIds: baselineResult.quarantineEventIds,
      contaminatedAttemptIds
    });
  }

  // Safe non-null baseline guaranteed here
  const verifiedBaseline = baseline!;

  // P4-T09 P1-02 fail-closed guard (evaluated AFTER baseline quarantine/approval checks so
  // quarantined baselines always report REL_BASELINE_INVALIDATED): never treat missing/unloaded
  // attempt provenance as an empty valid history for post-baseline commits.
  if (
    artifactCommitSha !== null &&
    artifactCommitSha !== verifiedBaseline.baselineCommitSha.trim().toLowerCase() &&
    attempts.length === 0
  ) {
    return fail(
      "REL_SOURCE_IDENTITY_MISMATCH",
      "SOURCE_IDENTITY_MISMATCH",
      `Artifact "${artifact.id}" references post-baseline commit "${artifactCommitSha}", but authoritative task-attempt provenance records were not loaded/supplied.`
    );
  }

  // 6. Explicit baseline binding check (artifact metadata or declared baseline fields)
  const declaredBaselineId =
    input.declaredBaselineId ??
    readOptionalStringMetadata(artifact.metadata, ["baselineId", "baseline_id"]);
  const declaredBaselineCommitSha =
    input.declaredBaselineCommitSha ??
    readOptionalStringMetadata(artifact.metadata, ["baselineCommitSha", "baseline_commit_sha"]);
  const declaredBaselineTreeSha =
    input.declaredBaselineTreeSha ??
    readOptionalStringMetadata(artifact.metadata, ["baselineTreeSha", "baseline_tree_sha"]);
  const declaredTreeSha =
    input.declaredTreeSha ??
    readOptionalStringMetadata(artifact.metadata, ["gitTreeSha", "git_tree_sha", "treeSha", "tree_sha"]);

  if (input.requireExplicitBaselineBinding === true && declaredBaselineId === null) {
    return fail(
      "REL_BASELINE_UNVERIFIED",
      baselineResult.verdict,
      `Artifact "${artifact.id}" lacks mandatory A2 baselineId binding.`
    );
  }
  if (declaredBaselineId !== null && declaredBaselineId !== verifiedBaseline.id) {
    const declaredQuarantined = input.quarantineEvents.some(
      (ev) => ev.baselineId === declaredBaselineId
    );
    return fail(
      declaredQuarantined ? "REL_BASELINE_INVALIDATED" : "REL_SOURCE_IDENTITY_MISMATCH",
      declaredQuarantined ? "INVALIDATED_BASELINE" : "SOURCE_IDENTITY_MISMATCH",
      `Artifact "${artifact.id}" is bound to baseline "${declaredBaselineId}", which does not match active verified baseline "${verifiedBaseline.id}".`
    );
  }
  if (
    declaredBaselineCommitSha !== null &&
    declaredBaselineCommitSha.toLowerCase() !== verifiedBaseline.baselineCommitSha.toLowerCase()
  ) {
    return fail(
      "REL_SOURCE_IDENTITY_MISMATCH",
      "SOURCE_IDENTITY_MISMATCH",
      `Artifact "${artifact.id}" baselineCommitSha "${declaredBaselineCommitSha}" disagrees with verified baseline commit "${verifiedBaseline.baselineCommitSha}".`
    );
  }
  if (
    declaredBaselineTreeSha !== null &&
    declaredBaselineTreeSha.toLowerCase() !== verifiedBaseline.baselineTreeSha.toLowerCase()
  ) {
    return fail(
      "REL_SOURCE_IDENTITY_MISMATCH",
      "SOURCE_IDENTITY_MISMATCH",
      `Artifact "${artifact.id}" baselineTreeSha "${declaredBaselineTreeSha}" disagrees with verified baseline tree "${verifiedBaseline.baselineTreeSha}".`
    );
  }
  if (
    declaredTreeSha !== null &&
    resolvedHeadIdentity !== null &&
    declaredTreeSha.toLowerCase() !== resolvedHeadIdentity.treeSha.toLowerCase()
  ) {
    return fail(
      "REL_SOURCE_IDENTITY_MISMATCH",
      "SOURCE_IDENTITY_MISMATCH",
      `Artifact "${artifact.id}" treeSha "${declaredTreeSha}" disagrees with authoritative Git tree "${resolvedHeadIdentity.treeSha}".`
    );
  }

  // 7. Task & attempt provenance + full Effective Source Lineage evaluation (P4-T05 / P4-T07)
  let lineageResult: EffectiveSourceLineageResult | null = null;

  if (artifact.taskId !== null || artifact.attemptId !== null) {
    const taskRecord =
      artifact.taskId !== null ? tasks.find((t) => t.id === artifact.taskId) : undefined;
    const attemptRecord =
      artifact.attemptId !== null ? attempts.find((a) => a.id === artifact.attemptId) : undefined;

    if (tasks.length > 0 && artifact.taskId !== null && taskRecord === undefined) {
      return fail(
        "REL_SOURCE_IDENTITY_MISMATCH",
        baselineResult.verdict,
        `Artifact "${artifact.id}" references task "${artifact.taskId}" not found on active revision "${revision.specRevision}".`
      );
    }
    if (attempts.length > 0 && artifact.attemptId !== null && attemptRecord === undefined) {
      return fail(
        "REL_SOURCE_IDENTITY_MISMATCH",
        baselineResult.verdict,
        `Artifact "${artifact.id}" references attempt "${artifact.attemptId}" not found on active revision "${revision.specRevision}".`
      );
    }

    if (taskRecord !== undefined) {
      if (taskRecord.specRevisionId !== revision.id) {
        return fail(
          "REL_STALE_SUPERSEDED_REVISION",
          "STALE_SUPERSEDED_REVISION",
          `Artifact "${artifact.id}" task "${taskRecord.taskKey}" belongs to superseded revision "${taskRecord.specRevisionId}".`
        );
      }
      if (taskRecord.currentState === "Blocked" || taskRecord.currentState === "Failed") {
        return fail(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          baselineResult.verdict,
          `Artifact "${artifact.id}" originates from task "${taskRecord.taskKey}" in terminal/contaminated state "${taskRecord.currentState}".`,
          { contaminatedTaskIds: [taskRecord.id], contaminatedAttemptIds }
        );
      }
    }

    if (attemptRecord !== undefined) {
      if (
        attemptRecord.rejectedByHuman === true ||
        attemptRecord.invalidatedByUpstreamRework === true ||
        attemptRecord.supersededByRevision === true
      ) {
        return fail(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          baselineResult.verdict,
          `Artifact "${artifact.id}" originates from permanently rejected/invalidated attempt "${attemptRecord.id}" and can never be revalidated.`,
          {
            contaminatedAttemptIds: [attemptRecord.id],
            ...(taskRecord !== undefined ? { contaminatedTaskIds: [taskRecord.id] } : {})
          }
        );
      }
      if (
        artifactCommitSha !== null &&
        attemptRecord.commitSha !== null &&
        attemptRecord.commitSha.trim().toLowerCase() !== artifactCommitSha
      ) {
        return fail(
          "REL_SOURCE_IDENTITY_MISMATCH",
          "SOURCE_IDENTITY_MISMATCH",
          `Artifact "${artifact.id}" gitCommitSha "${artifactCommitSha}" disagrees with persisted attempt commit "${attemptRecord.commitSha}".`
        );
      }
    }

    if (
      input.gitInspector !== undefined &&
      taskRecord !== undefined &&
      attemptRecord !== undefined
    ) {
      const effectiveTargetCommit =
        artifactCommitSha ?? attemptRecord.commitSha ?? verifiedBaseline.baselineCommitSha;
      lineageResult = await evaluateEffectiveSourceLineage({
        feature,
        revision,
        baseline: verifiedBaseline,
        quarantineEvents: input.quarantineEvents,
        ...(input.priorRevisionBaselines !== undefined
          ? { priorRevisionBaselines: input.priorRevisionBaselines }
          : {}),
        ...(input.specApprovalStatus !== undefined
          ? { specApprovalStatus: input.specApprovalStatus }
          : {}),
        target: {
          taskId: taskRecord.id,
          taskKey: taskRecord.taskKey,
          attemptId: attemptRecord.id,
          attemptNumber: attemptRecord.attemptNumber,
          attemptKind: attemptRecord.attemptKind,
          specRevisionId: revision.id,
          commitSha: effectiveTargetCommit,
          ...(declaredTreeSha !== null ? { treeSha: declaredTreeSha } : {})
        },
        tasks,
        attempts,
        directUpstreamTaskIds: input.directUpstreamTaskIds ?? [],
        gitInspector: input.gitInspector
      });

      if (!lineageResult.valid) {
        const mappedError: ReleaseGateErrorCode =
          lineageResult.reasonCode === "INVALIDATED_BASELINE"
            ? "REL_BASELINE_INVALIDATED"
            : lineageResult.reasonCode === "STALE_SUPERSEDED_REVISION"
              ? "REL_STALE_SUPERSEDED_REVISION"
              : lineageResult.reasonCode === "UNVERIFIED_BASELINE" ||
                lineageResult.reasonCode === "STALE_BASELINE"
                ? "REL_BASELINE_UNVERIFIED"
                : lineageResult.reasonCode === "SOURCE_IDENTITY_MISMATCH"
                  ? "REL_SOURCE_IDENTITY_MISMATCH"
                  : "REL_ARTIFACT_CONTAMINATED_BY_REWORK";
        return fail(mappedError, lineageResult.baselineVerdict, lineageResult.reason, {
          lineageResult,
          contaminatedAttemptIds: lineageResult.unremediatedAncestorAttemptIds,
          contaminatedTaskIds: lineageResult.unsatisfiedUpstreamTaskIds
        });
      }
    }
  } else if (artifactCommitSha !== null && attempts.length > 0) {
    // Feature-level build artifact (taskId === null): ensure commit does not match or descend
    // from any unremediated rejected/invalidated attempt commit.
    const unremediatedContaminated: string[] = [];
    for (const att of attempts) {
      const isBad =
        att.rejectedByHuman === true ||
        att.invalidatedByUpstreamRework === true ||
        att.supersededByRevision === true;
      if (!isBad || att.commitSha === null) {
        continue;
      }
      const badSha = att.commitSha.trim().toLowerCase();
      if (!GIT_SHA40_RE.test(badSha)) {
        continue;
      }
      const isAncestorOrSame =
        badSha === artifactCommitSha ||
        (input.gitInspector !== undefined &&
          (await input.gitInspector.isAncestor(badSha, artifactCommitSha)));
      if (!isAncestorOrSame) {
        continue;
      }
      // Check whether a later clean, non-rejected, non-invalidated Completed/Human Review
      // remediation attempt on the same task sits between badSha and artifactCommitSha.
      const hasCleanRemediation = await (async (): Promise<boolean> => {
        const laterAttempts = attempts.filter(
          (candidate) =>
            candidate.taskId === att.taskId &&
            candidate.specRevisionId === revision.id &&
            candidate.attemptNumber > att.attemptNumber &&
            candidate.rejectedByHuman !== true &&
            candidate.invalidatedByUpstreamRework !== true &&
            candidate.supersededByRevision !== true &&
            (candidate.state === "Completed" || candidate.state === "Human Review") &&
            candidate.commitSha !== null
        );
        for (const clean of laterAttempts) {
          const cleanSha = clean.commitSha!.trim().toLowerCase();
          if (cleanSha === artifactCommitSha) {
            return true;
          }
          if (
            input.gitInspector !== undefined &&
            (await input.gitInspector.isAncestor(badSha, cleanSha)) &&
            (await input.gitInspector.isAncestor(cleanSha, artifactCommitSha))
          ) {
            return true;
          }
        }
        return false;
      })();
      if (!hasCleanRemediation) {
        unremediatedContaminated.push(att.id);
      }
    }
    if (unremediatedContaminated.length > 0) {
      return fail(
        "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
        baselineResult.verdict,
        `Artifact "${artifact.id}" commit "${artifactCommitSha}" descends from unremediated rejected/invalidated attempt(s): ${unremediatedContaminated.join(", ")}.`,
        { contaminatedAttemptIds: unremediatedContaminated }
      );
    }
  }

  return {
    valid: true,
    errorCode: null,
    reason: `Artifact "${artifact.id}" provenance verified against active A2 baseline "${verifiedBaseline.id}" (${verifiedBaseline.baselineCommitSha}).`,
    baselineVerdict: baselineResult.verdict,
    baselineId: verifiedBaseline.id,
    quarantineEventIds: [],
    lineageResult,
    contaminatedAttemptIds: [],
    contaminatedTaskIds: []
  };
}

export function assertArtifactProvenanceValid(result: ArtifactProvenanceValidityResult): void {
  if (!result.valid) {
    throw new ReleaseGateError(
      result.errorCode ?? "REL_BASELINE_UNVERIFIED",
      result.reason
    );
  }
}

// ---------------------------------------------------------------------------
// Reusable Tier 4b Release/Build/Artifact Quarantine Guard Hook
// ---------------------------------------------------------------------------

export interface ReleaseBaselineTier4bGuardOptions {
  readonly sourceBaselines: SourceBaselineRepository;
  readonly expectedBaselineId?: string | null;
  readonly expectedBaselineCommitSha?: string | null;
  readonly expectedBaselineTreeSha?: string | null;
  readonly onVerifiedBaseline?: (baseline: VerifiedSourceBaselineRecord) => void;
}

/**
 * Builds a canonical Tier 4b `FOR SHARE` lock hook for `recordVerifiedBuildAndArtifact`,
 * `registerVerifiedNonBuildArtifact`, `recordReleaseApproval`, and
 * `recordSignedArtifactAndSigningEvent`.
 *
 * Inside the locked DB transaction:
 * 1. Locks `spec_revision_source_baselines FOR SHARE` for `specRevisionId`.
 * 2. Fails closed with `REL_BASELINE_UNVERIFIED` when no verified A2 baseline exists.
 * 3. Fails closed with `REL_SOURCE_IDENTITY_MISMATCH` on any baseline ID/commit/tree/scope mismatch.
 * 4. Checks append-only `spec_revision.source_baseline_invalidated` quarantine events and fails
 *    closed with `REL_BASELINE_INVALIDATED` if quarantined (including mid-signing Phase B -> Phase C!).
 */
export function createReleaseBaselineTier4bGuardHook(
  options: ReleaseBaselineTier4bGuardOptions
): Tier4bSourceBaselineLockHook {
  return async (tx, context) => {
    const specRevisionId = context.specRevisionId;
    if (specRevisionId === undefined) {
      throw new ReleaseGateError(
        "REL_BASELINE_UNVERIFIED",
        "Cannot verify A2 source baseline without specRevisionId in Tier 4b lock context."
      );
    }

    const baseline = await options.sourceBaselines.lockSourceBaselineForShare(tx, specRevisionId);
    if (baseline === undefined) {
      throw new ReleaseGateError(
        "REL_BASELINE_UNVERIFIED",
        `Spec revision "${specRevisionId}" has no human-verified A2 source baseline in spec_revision_source_baselines.`
      );
    }

    if (
      (context.projectId !== undefined && baseline.projectId !== context.projectId) ||
      (context.featureRecordId !== undefined &&
        baseline.featureRecordId !== context.featureRecordId) ||
      baseline.specRevisionId !== specRevisionId
    ) {
      throw new ReleaseGateError(
        "REL_SOURCE_IDENTITY_MISMATCH",
        `Verified A2 baseline "${baseline.id}" ownership does not match locked feature/revision scope.`
      );
    }

    if (
      options.expectedBaselineId !== undefined &&
      options.expectedBaselineId !== null &&
      baseline.id !== options.expectedBaselineId
    ) {
      throw new ReleaseGateError(
        "REL_SOURCE_IDENTITY_MISMATCH",
        `Verified A2 baseline "${baseline.id}" disagrees with expected baseline "${options.expectedBaselineId}".`
      );
    }
    if (
      options.expectedBaselineCommitSha !== undefined &&
      options.expectedBaselineCommitSha !== null &&
      baseline.baselineCommitSha.toLowerCase() !== options.expectedBaselineCommitSha.toLowerCase()
    ) {
      throw new ReleaseGateError(
        "REL_SOURCE_IDENTITY_MISMATCH",
        `Verified A2 baseline commit "${baseline.baselineCommitSha}" disagrees with expected commit "${options.expectedBaselineCommitSha}".`
      );
    }
    if (
      options.expectedBaselineTreeSha !== undefined &&
      options.expectedBaselineTreeSha !== null &&
      baseline.baselineTreeSha.toLowerCase() !== options.expectedBaselineTreeSha.toLowerCase()
    ) {
      throw new ReleaseGateError(
        "REL_SOURCE_IDENTITY_MISMATCH",
        `Verified A2 baseline tree "${baseline.baselineTreeSha}" disagrees with expected tree "${options.expectedBaselineTreeSha}".`
      );
    }

    const quarantines = await options.sourceBaselines.listQuarantineEventsForRevision(
      specRevisionId,
      tx
    );
    const matchingQuarantines = quarantines.filter((ev) => ev.baselineId === baseline.id);
    if (matchingQuarantines.length > 0) {
      throw new ReleaseGateError(
        "REL_BASELINE_INVALIDATED",
        `Verified source baseline "${baseline.id}" for spec revision "${specRevisionId}" has been quarantined/invalidated by audit event(s): ${matchingQuarantines.map((e) => e.id).join(", ")}.`
      );
    }

    options.onVerifiedBaseline?.(baseline);
  };
}

// ---------------------------------------------------------------------------
// Authoritative DB Provenance Context Loader & Mandatory In-Tx Validator (P4-T09 P1-02 / P1-03)
// ---------------------------------------------------------------------------

export interface LoadAuthoritativeRevisionProvenanceInput {
  readonly db: SqlExecutor;
  readonly repos: Pick<FactoryRepositories, "sourceBaselines" | "tasks">;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly targetTaskId?: string | null;
}

export interface AuthoritativeRevisionProvenanceContext {
  readonly baseline: VerifiedSourceBaselineRecord | null;
  readonly quarantineEvents: readonly BaselineQuarantineEventRecord[];
  readonly priorRevisionBaselines: readonly VerifiedSourceBaselineRecord[];
  readonly specApprovalStatus: SpecRevisionApprovalStatusSummary;
  readonly tasks: readonly LineageTaskSnapshot[];
  readonly attempts: readonly LineageAttemptSnapshot[];
  readonly directUpstreamTaskIds: readonly string[];
  readonly rejectedAttemptIds: ReadonlySet<string>;
  readonly cascadeInvalidatedAttemptIds: ReadonlySet<string>;
}

function parseAuditPayloadObject(
  raw: Readonly<Record<string, unknown>> | string | null | undefined
): Readonly<Record<string, unknown>> {
  if (raw === null || raw === undefined) {
    return {};
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Readonly<Record<string, unknown>>;
      }
    } catch {
      return {};
    }
    return {};
  }
  return raw;
}

function extractInvalidatedAttemptIdsFromAuditRow(row: {
  readonly attempt_id?: string | null;
  readonly payload_json?: Readonly<Record<string, unknown>> | string | null;
}): readonly string[] {
  const ids = new Set<string>();
  if (typeof row.attempt_id === "string" && row.attempt_id.trim().length > 0) {
    ids.add(row.attempt_id.trim());
  }
  const payload = parseAuditPayloadObject(row.payload_json);
  if (
    typeof payload["invalidated_attempt_id"] === "string" &&
    payload["invalidated_attempt_id"].trim().length > 0
  ) {
    ids.add(payload["invalidated_attempt_id"].trim());
  }
  if (Array.isArray(payload["invalidated_attempt_ids"])) {
    for (const item of payload["invalidated_attempt_ids"]) {
      if (typeof item === "string" && item.trim().length > 0) {
        ids.add(item.trim());
      }
    }
  }
  return [...ids];
}

/**
 * Loads complete, authoritative revision provenance evidence directly from PostgreSQL for
 * `evaluateArtifactProvenanceValidity()` (P4-T09 P1-02):
 * - Verified A2 baseline, quarantine events, prior-revision baselines, and `spec_approvals` status.
 * - All active-revision `tasks`, `task_dependencies`, and `task_attempts`.
 * - Authoritative human `review_actions` with `decision IN ('rework', 'block')`.
 * - Authoritative `audit_events` with `event_type = 'task.invalidated_by_upstream_rework'`.
 *
 * Fails closed if required repositories are absent or queries fail; never fabricates empty history.
 */
export async function loadAuthoritativeRevisionProvenanceContext(
  input: LoadAuthoritativeRevisionProvenanceInput
): Promise<AuthoritativeRevisionProvenanceContext> {
  if (input.repos.sourceBaselines === undefined || input.repos.tasks === undefined) {
    throw new ReleaseGateError(
      "REL_SOURCE_IDENTITY_MISMATCH",
      "Cannot load authoritative revision provenance: sourceBaselines and tasks repositories are required."
    );
  }

  const [
    baseline,
    quarantineEvents,
    priorRevisionBaselines,
    specApprovalStatus,
    rawTasks,
    dependencies,
    featureAttempts,
    reworkReviewRes,
    cascadeAuditRes
  ] = await Promise.all([
    input.repos.sourceBaselines.getVerifiedSourceBaselineByRevision(input.specRevisionId, input.db),
    input.repos.sourceBaselines.listQuarantineEventsForRevision(input.specRevisionId, input.db),
    input.repos.sourceBaselines.listPriorRevisionBaselines(
      input.featureRecordId,
      input.specRevisionId,
      input.db
    ),
    input.repos.sourceBaselines.getSpecRevisionApprovalStatus(input.specRevisionId, input.db),
    input.repos.tasks.listTasksBySpecRevision(input.specRevisionId, input.db),
    input.repos.tasks.listDependenciesBySpecRevision(input.specRevisionId, input.db),
    input.repos.tasks.listAttemptsByFeature(input.projectId, input.featureRecordId, input.db),
    input.db.query<{ readonly attempt_id: string; readonly decision: string }>(
      `
      SELECT attempt_id, decision
      FROM review_actions
      WHERE spec_revision_id = $1
        AND decision IN ('rework', 'block')
      `,
      [input.specRevisionId]
    ),
    input.db.query<{
      readonly id: string;
      readonly task_id: string | null;
      readonly attempt_id: string | null;
      readonly event_type: string;
      readonly payload_json: Readonly<Record<string, unknown>> | string;
    }>(
      `
      SELECT id, task_id, attempt_id, event_type, payload_json
      FROM audit_events
      WHERE spec_revision_id = $1
        AND event_type = $2
      `,
      [input.specRevisionId, TASK_CASCADE_INVALIDATED_EVENT_TYPE]
    )
  ]);

  const rejectedAttemptIds = new Set<string>();
  for (const row of reworkReviewRes.rows) {
    if (
      typeof row.attempt_id === "string" &&
      row.attempt_id.trim().length > 0 &&
      (row.decision === "rework" || row.decision === "block")
    ) {
      rejectedAttemptIds.add(row.attempt_id.trim());
    }
  }

  const cascadeInvalidatedAttemptIds = new Set<string>();
  for (const row of cascadeAuditRes.rows) {
    if (row.event_type !== undefined && row.event_type !== TASK_CASCADE_INVALIDATED_EVENT_TYPE) {
      continue;
    }
    for (const invalidatedId of extractInvalidatedAttemptIdsFromAuditRow(row)) {
      cascadeInvalidatedAttemptIds.add(invalidatedId);
    }
  }

  const tasks: LineageTaskSnapshot[] = rawTasks.map((t) => ({
    id: t.id,
    taskKey: t.taskKey,
    specRevisionId: t.specRevisionId,
    currentState: t.currentState,
    staticCheckStatus: t.staticCheckStatus,
    isMilestone: t.isMilestone,
    isEndOfFeature: t.isEndOfFeature
  }));

  const taskById = new Map(rawTasks.map((t) => [t.id, t]));
  const revisionAttempts = featureAttempts.filter(
    (a) => a.specRevisionId === input.specRevisionId
  );
  const attempts: LineageAttemptSnapshot[] = revisionAttempts.map((a) => {
    const parentTask = taskById.get(a.taskId);
    return {
      id: a.id,
      taskId: a.taskId,
      specRevisionId: a.specRevisionId,
      attemptNumber: a.attemptNumber,
      attemptKind: a.attemptKind,
      state: a.state,
      commitSha: a.commitSha,
      staticCheckStatus: parentTask?.staticCheckStatus ?? null,
      rejectedByHuman: rejectedAttemptIds.has(a.id),
      invalidatedByUpstreamRework: cascadeInvalidatedAttemptIds.has(a.id)
    };
  });

  const directUpstreamTaskIds =
    input.targetTaskId !== undefined && input.targetTaskId !== null
      ? dependencies
        .filter((d) => d.taskId === input.targetTaskId)
        .map((d) => d.dependsOnTaskId)
      : [];

  return {
    baseline: baseline ?? null,
    quarantineEvents,
    priorRevisionBaselines,
    specApprovalStatus,
    tasks,
    attempts,
    directUpstreamTaskIds,
    rejectedAttemptIds,
    cascadeInvalidatedAttemptIds
  };
}

export interface AuthoritativeInTxProvenanceValidatorOptions {
  readonly sourceBaselines: SourceBaselineRepository;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedBaselineId?: string | null;
  readonly artifactTaskId: string | null;
  readonly artifactAttemptId: string | null;
  readonly artifactGitCommitSha: string | null;
  /**
   * When true (release approval / release signing), requires zero Blocked/Failed tasks across
   * the active revision in addition to target task/attempt checks.
   */
  readonly requireNoContaminatedRevisionTasks?: boolean;
  /** Optional additional caller validator chained strictly after the mandatory default checks. */
  readonly additionalValidator?: (tx: SqlExecutor) => Promise<void>;
}

/**
 * Pure-SQL authoritative in-transaction provenance validator (P4-T09 P1-03).
 *
 * Runs strictly INSIDE a locked PostgreSQL transaction with ZERO Git or filesystem I/O,
 * querying live transaction state (never stale CLI snapshots):
 * 1. Active spec revision (`features.active_spec_revision_id === specRevisionId`).
 * 2. Approved & non-rejected `spec_approvals`.
 * 3. Accepted & non-quarantined A2 baseline in `spec_revision_source_baselines` + `audit_events`.
 * 4. Task state (`tasks.current_state`) for target task (and revision-wide when required).
 * 5. Attempt ownership, `commit_sha` consistency, human `review_actions (decision IN ('rework', 'block'))`,
 *    and `audit_events (event_type = 'task.invalidated_by_upstream_rework')`.
 */
export function createAuthoritativeInTxProvenanceValidator(
  options: AuthoritativeInTxProvenanceValidatorOptions
): (tx: SqlExecutor) => Promise<void> {
  const normalizedCommit =
    options.artifactGitCommitSha !== null && options.artifactGitCommitSha.trim().length > 0
      ? options.artifactGitCommitSha.trim().toLowerCase()
      : null;

  return async (tx: SqlExecutor): Promise<void> => {
    // 1. Active revision check (already locked FOR SHARE at T2)
    const featureRes = await tx.query<{
      readonly id: string;
      readonly project_id?: string;
      readonly active_spec_revision_id?: string | null;
    }>(
      `
      SELECT id, project_id, active_spec_revision_id
      FROM features
      WHERE id = $1
      `,
      [options.featureRecordId]
    );
    const featureRow = featureRes.rows[0];
    if (
      featureRow === undefined ||
      (featureRow.project_id !== undefined && featureRow.project_id !== options.projectId) ||
      featureRow.active_spec_revision_id !== options.specRevisionId
    ) {
      throw new ReleaseGateError(
        "REL_STALE_SUPERSEDED_REVISION",
        `In-transaction revalidation rejected: spec_revision "${options.specRevisionId}" is not the active revision on feature "${options.featureRecordId}".`
      );
    }

    // 2. Spec approvals check (already locked FOR SHARE at T4a)
    const approvalStatus = await options.sourceBaselines.getSpecRevisionApprovalStatus(
      options.specRevisionId,
      tx
    );
    if (approvalStatus.hasRejected || !approvalStatus.hasApproved) {
      throw new ReleaseGateError(
        "REL_SPEC_NOT_APPROVED",
        `In-transaction revalidation rejected: spec_revision "${options.specRevisionId}" is not human-approved.`
      );
    }

    // 3. Verified non-quarantined A2 baseline check (already locked FOR SHARE at T4b)
    const baseline = await options.sourceBaselines.getVerifiedSourceBaselineByRevision(
      options.specRevisionId,
      tx
    );
    if (baseline === undefined) {
      throw new ReleaseGateError(
        "REL_BASELINE_UNVERIFIED",
        `In-transaction revalidation rejected: spec_revision "${options.specRevisionId}" lacks a human-verified A2 source baseline.`
      );
    }
    if (
      options.expectedBaselineId !== undefined &&
      options.expectedBaselineId !== null &&
      baseline.id !== options.expectedBaselineId
    ) {
      throw new ReleaseGateError(
        "REL_SOURCE_IDENTITY_MISMATCH",
        `In-transaction revalidation rejected: verified baseline "${baseline.id}" disagrees with expected baseline "${options.expectedBaselineId}".`
      );
    }
    const quarantines = await options.sourceBaselines.listQuarantineEventsForRevision(
      options.specRevisionId,
      tx
    );
    const activeQuarantine = quarantines.find((ev) => ev.baselineId === baseline.id);
    if (activeQuarantine !== undefined) {
      throw new ReleaseGateError(
        "REL_BASELINE_INVALIDATED",
        `In-transaction revalidation rejected: verified source baseline "${baseline.id}" was quarantined (${activeQuarantine.id}).`
      );
    }

    // 4. Authoritative revision task state check (already locked FOR SHARE at T5)
    const tasksRes = await tx.query<{
      readonly id: string;
      readonly current_state?: string;
    }>(
      `
      SELECT id, current_state
      FROM tasks
      WHERE spec_revision_id = $1
      `,
      [options.specRevisionId]
    );
    if (options.artifactTaskId !== null) {
      const targetTask = tasksRes.rows.find((r) => r.id === options.artifactTaskId);
      if (targetTask === undefined) {
        throw new ReleaseGateError(
          "REL_SOURCE_IDENTITY_MISMATCH",
          `In-transaction revalidation rejected: target task "${options.artifactTaskId}" not found on spec_revision "${options.specRevisionId}".`
        );
      }
      if (targetTask.current_state === "Blocked" || targetTask.current_state === "Failed") {
        throw new ReleaseGateError(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          `In-transaction revalidation rejected: target task "${options.artifactTaskId}" is in ineligible state "${targetTask.current_state}".`
        );
      }
    }
    if (options.requireNoContaminatedRevisionTasks === true) {
      const contaminatedTask = tasksRes.rows.find(
        (r) => r.current_state === "Blocked" || r.current_state === "Failed"
      );
      if (contaminatedTask !== undefined) {
        throw new ReleaseGateError(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          `In-transaction revalidation rejected: revision "${options.specRevisionId}" contains contaminated/ineligible task "${contaminatedTask.id}" (${contaminatedTask.current_state}).`
        );
      }
    }

    // 5. Authoritative review_actions (rework/block) & task.invalidated_by_upstream_rework audit check
    const reworkRes = await tx.query<{
      readonly attempt_id: string;
      readonly task_id?: string;
      readonly decision: string;
    }>(
      `
      SELECT attempt_id, task_id, decision
      FROM review_actions
      WHERE spec_revision_id = $1
        AND decision IN ('rework', 'block')
      `,
      [options.specRevisionId]
    );
    const rejectedAttemptIds = new Set<string>();
    for (const row of reworkRes.rows) {
      if (
        typeof row.attempt_id === "string" &&
        row.attempt_id.trim().length > 0 &&
        (row.decision === "rework" || row.decision === "block")
      ) {
        rejectedAttemptIds.add(row.attempt_id.trim());
      }
    }

    const cascadeRes = await tx.query<{
      readonly id: string;
      readonly task_id?: string | null;
      readonly attempt_id?: string | null;
      readonly event_type?: string;
      readonly payload_json?: Readonly<Record<string, unknown>> | string;
    }>(
      `
      SELECT id, task_id, attempt_id, event_type, payload_json
      FROM audit_events
      WHERE spec_revision_id = $1
        AND event_type = $2
      `,
      [options.specRevisionId, TASK_CASCADE_INVALIDATED_EVENT_TYPE]
    );
    const invalidatedAttemptIds = new Set<string>();
    for (const row of cascadeRes.rows) {
      if (row.event_type !== undefined && row.event_type !== TASK_CASCADE_INVALIDATED_EVENT_TYPE) {
        continue;
      }
      for (const attId of extractInvalidatedAttemptIdsFromAuditRow(row)) {
        invalidatedAttemptIds.add(attId);
      }
    }

    if (options.artifactAttemptId !== null) {
      if (rejectedAttemptIds.has(options.artifactAttemptId)) {
        throw new ReleaseGateError(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          `In-transaction revalidation rejected: attempt "${options.artifactAttemptId}" has a human rework/block review action.`
        );
      }
      if (invalidatedAttemptIds.has(options.artifactAttemptId)) {
        throw new ReleaseGateError(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          `In-transaction revalidation rejected: attempt "${options.artifactAttemptId}" was permanently invalidated by upstream cascade rework.`
        );
      }

      const attemptRes = await tx.query<{
        readonly id: string;
        readonly task_id: string;
        readonly spec_revision_id: string;
        readonly state?: string;
        readonly commit_sha?: string | null;
      }>(
        `
        SELECT id, task_id, spec_revision_id, state, commit_sha
        FROM task_attempts
        WHERE id = $1
        `,
        [options.artifactAttemptId]
      );
      const attemptRow = attemptRes.rows[0];
      if (
        attemptRow === undefined ||
        attemptRow.spec_revision_id !== options.specRevisionId ||
        (options.artifactTaskId !== null && attemptRow.task_id !== options.artifactTaskId)
      ) {
        throw new ReleaseGateError(
          "REL_SOURCE_IDENTITY_MISMATCH",
          `In-transaction revalidation rejected: attempt "${options.artifactAttemptId}" does not match active revision/task ownership.`
        );
      }
      if (attemptRow.state === "Blocked" || attemptRow.state === "Failed") {
        throw new ReleaseGateError(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          `In-transaction revalidation rejected: attempt "${options.artifactAttemptId}" is in ineligible state "${attemptRow.state}".`
        );
      }
      if (
        normalizedCommit !== null &&
        attemptRow.commit_sha !== undefined &&
        attemptRow.commit_sha !== null &&
        attemptRow.commit_sha.trim().toLowerCase() !== normalizedCommit
      ) {
        throw new ReleaseGateError(
          "REL_SOURCE_IDENTITY_MISMATCH",
          `In-transaction revalidation rejected: artifact commit "${normalizedCommit}" disagrees with persisted attempt commit "${attemptRow.commit_sha}".`
        );
      }
    } else if (normalizedCommit !== null && (rejectedAttemptIds.size > 0 || invalidatedAttemptIds.size > 0)) {
      const badIds = new Set([...rejectedAttemptIds, ...invalidatedAttemptIds]);
      const attemptsRes = await tx.query<{
        readonly id: string;
        readonly task_id: string;
        readonly commit_sha: string | null;
      }>(
        `
        SELECT id, task_id, commit_sha
        FROM task_attempts
        WHERE spec_revision_id = $1
        `,
        [options.specRevisionId]
      );
      const matchingBad = attemptsRes.rows.find(
        (r) =>
          badIds.has(r.id) &&
          r.commit_sha !== null &&
          r.commit_sha.trim().toLowerCase() === normalizedCommit
      );
      if (matchingBad !== undefined) {
        throw new ReleaseGateError(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          `In-transaction revalidation rejected: feature-level artifact commit "${normalizedCommit}" matches rejected/invalidated attempt "${matchingBad.id}".`
        );
      }
    }

    if (options.additionalValidator !== undefined) {
      await options.additionalValidator(tx);
    }
  };
}

// ---------------------------------------------------------------------------
// Guarded Release Approve & 3-Phase Release Sign Orchestrators (P4-T09)
// ---------------------------------------------------------------------------

export interface ExecuteGuardedReleaseApproveInput {
  readonly artifactsRelease: ArtifactsReleaseRepository;
  readonly sourceBaselines: SourceBaselineRepository;
  readonly feature: Pick<
    FeatureRecord,
    "id" | "projectId" | "featureId" | "gitBranch" | "activeSpecRevisionId" | "reviewGateMode"
  >;
  readonly revision: Pick<
    SpecRevisionRecord,
    "id" | "projectId" | "featureRecordId" | "specRevision" | "snapshotHash"
  >;
  readonly artifact: ProductArtifactRecord;
  readonly releaseChannel: string;
  readonly decision: ReleaseApprovalDecision;
  readonly actor: string;
  readonly identityAssuranceLevel: IdentityAssuranceLevel;
  readonly note: string | null;
  readonly idempotencyKey: string;
  readonly specApprovalStatus?: SpecRevisionApprovalStatusSummary;
  readonly gitInspector?: SourceBaselineGitInspector;
  readonly tasks?: readonly LineageTaskSnapshot[];
  readonly attempts?: readonly LineageAttemptSnapshot[];
  readonly directUpstreamTaskIds?: readonly string[];
  readonly invalidatedArtifactIds?: ReadonlySet<string> | readonly string[];
  readonly revalidateInTx?: (tx: SqlExecutor) => Promise<void>;
}

export interface ExecuteGuardedReleaseApproveResult {
  readonly approval: ReleaseApprovalRecord;
  readonly provenance: ArtifactProvenanceValidityResult | null;
}

/**
 * Executes a provenance- and quarantine-guarded `release approve` decision:
 * - Always validates human actor (`assertHumanReviewActor`).
 * - When `decision === "approved"`, verifies A2 baseline, non-quarantined status, active
 *   revision, and lineage/contamination BOTH pre-tx (`evaluateArtifactProvenanceValidity`)
 *   AND inside the locked DB transaction via Tier 4b `FOR SHARE` + `provenanceValidator`.
 * - Rejections (`decision === "rejected"`) remain allowed even on quarantined baselines.
 */
export async function executeGuardedReleaseApprove(
  input: ExecuteGuardedReleaseApproveInput
): Promise<ExecuteGuardedReleaseApproveResult> {
  const actor = assertHumanReviewActor(input.actor);

  let provenance: ArtifactProvenanceValidityResult | null = null;
  let tier4bLockHook: Tier4bSourceBaselineLockHook | undefined;
  let provenanceValidator: ((tx: SqlExecutor) => Promise<void>) | undefined;

  if (input.decision === "approved") {
    const [baseline, quarantineEvents, priorRevisionBaselines] = await Promise.all([
      input.sourceBaselines.getVerifiedSourceBaselineByRevision(input.revision.id),
      input.sourceBaselines.listQuarantineEventsForRevision(input.revision.id),
      input.sourceBaselines.listPriorRevisionBaselines(input.feature.id, input.revision.id)
    ]);

    provenance = await evaluateArtifactProvenanceValidity({
      artifact: input.artifact,
      feature: input.feature,
      revision: input.revision,
      baseline: baseline ?? null,
      quarantineEvents,
      priorRevisionBaselines,
      ...(input.specApprovalStatus !== undefined
        ? { specApprovalStatus: input.specApprovalStatus }
        : {}),
      ...(input.gitInspector !== undefined ? { gitInspector: input.gitInspector } : {}),
      ...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
      ...(input.attempts !== undefined ? { attempts: input.attempts } : {}),
      ...(input.directUpstreamTaskIds !== undefined
        ? { directUpstreamTaskIds: input.directUpstreamTaskIds }
        : {}),
      ...(input.invalidatedArtifactIds !== undefined
        ? { invalidatedArtifactIds: input.invalidatedArtifactIds }
        : {})
    });
    assertArtifactProvenanceValid(provenance);

    tier4bLockHook = createReleaseBaselineTier4bGuardHook({
      sourceBaselines: input.sourceBaselines,
      expectedBaselineId: provenance.baselineId
    });
    provenanceValidator = createAuthoritativeInTxProvenanceValidator({
      sourceBaselines: input.sourceBaselines,
      projectId: input.feature.projectId,
      featureRecordId: input.feature.id,
      specRevisionId: input.artifact.specRevisionId,
      expectedBaselineId: provenance.baselineId,
      artifactTaskId: input.artifact.taskId,
      artifactAttemptId: input.artifact.attemptId,
      artifactGitCommitSha: input.artifact.gitCommitSha,
      requireNoContaminatedRevisionTasks: true,
      ...(input.revalidateInTx !== undefined ? { additionalValidator: input.revalidateInTx } : {})
    });
  }

  const approval = await input.artifactsRelease.recordReleaseApproval({
    projectId: input.feature.projectId,
    featureRecordId: input.feature.id,
    specRevisionId: input.artifact.specRevisionId,
    specRevision: input.artifact.specRevision,
    snapshotHash: input.artifact.snapshotHash,
    artifactId: input.artifact.id,
    artifactSha256: input.artifact.sha256,
    releaseChannel: input.releaseChannel,
    decision: input.decision,
    actor,
    identityAssuranceLevel: input.identityAssuranceLevel,
    note: input.note,
    idempotencyKey: input.idempotencyKey,
    ...(tier4bLockHook !== undefined ? { tier4bLockHook } : {}),
    ...(provenanceValidator !== undefined ? { provenanceValidator } : {})
  });

  return { approval, provenance };
}

export interface GuardedReleaseSignCleanupReport {
  readonly attempted: boolean;
  readonly deletedPaths: readonly string[];
  readonly skippedPaths: readonly string[];
  readonly limitations: readonly string[];
}

export interface ExecuteGuardedReleaseSignInput {
  readonly artifactsRelease: ArtifactsReleaseRepository;
  readonly sourceBaselines: SourceBaselineRepository;
  readonly policy: ReleaseSigningPolicy;
  readonly feature: Pick<
    FeatureRecord,
    "id" | "projectId" | "featureId" | "gitBranch" | "activeSpecRevisionId" | "reviewGateMode"
  >;
  readonly revision: Pick<
    SpecRevisionRecord,
    "id" | "projectId" | "featureRecordId" | "specRevision" | "snapshotHash"
  >;
  readonly artifact: ProductArtifactRecord;
  readonly linkedBuild?: BuildRecord | null;
  readonly sourceArtifactPath: string;
  readonly specApproved: boolean;
  readonly humanReviewCompleted: boolean;
  readonly releaseChannel: string;
  readonly releaseApproval: ReleaseApprovalRecord | undefined;
  readonly actor: string;
  readonly specApprovalStatus?: SpecRevisionApprovalStatusSummary;
  readonly gitInspector?: SourceBaselineGitInspector;
  readonly tasks?: readonly LineageTaskSnapshot[];
  readonly attempts?: readonly LineageAttemptSnapshot[];
  readonly directUpstreamTaskIds?: readonly string[];
  readonly invalidatedArtifactIds?: ReadonlySet<string> | readonly string[];
  /**
   * Phase B external signing port (executed strictly OUTSIDE any DB transaction/lock).
   * Returns an `AndroidReleaseSignResult` pointing at the newly created temporary signed file.
   */
  readonly signArtifact: () => Promise<AndroidReleaseSignResult>;
  /**
   * Optional hook invoked strictly AFTER Phase B produces a signed output and captures its
   * OS file identity, right BEFORE Phase C opens its authoritative DB transaction (also useful
   * for staging the file into a content-addressed store).
   */
  readonly stageSignedOutput?: (params: {
    readonly signedArtifactPath: string;
    readonly signedArtifactSha256: string;
  }) => Promise<{
    readonly storageBackend: ArtifactStorageBackend;
    readonly storageRef: string;
    readonly fileName: string;
    readonly byteLength: number;
    readonly newlyCreatedStorePath?: string | null;
  }>;
  /** Optional Phase C in-transaction provenance/lineage revalidation callback. */
  readonly revalidateInPhaseCTx?: (tx: SqlExecutor) => Promise<void>;
  /** Optional signing tool override for blocked/failed reporting. */
  readonly signingTool?: "apksigner" | "jarsigner";
}

export interface ExecuteGuardedReleaseSignResult {
  readonly signResult: AndroidReleaseSignResult;
  readonly signedArtifact: ProductArtifactRecord | null;
  readonly signingEvent: SigningEventRecord | null;
  readonly phaseAProvenance: ArtifactProvenanceValidityResult;
  readonly phaseBInvoked: boolean;
  readonly phaseC1ValidatedBeforePromotion: boolean;
  readonly storePromoted: boolean;
  readonly phaseCRolledBack: boolean;
  readonly cleanup: GuardedReleaseSignCleanupReport;
}

function buildBlockedSignOutcome(params: {
  readonly status: "BLOCKED" | "FAIL";
  readonly errorCode: ReleaseGateErrorCode;
  readonly summary: string;
  readonly signingTool: "apksigner" | "jarsigner";
  readonly artifact: ProductArtifactRecord;
  readonly releaseApproval: ReleaseApprovalRecord | undefined;
  readonly releaseChannel: string;
}): AndroidReleaseSignResult {
  return {
    status: params.status,
    executed: false,
    errorCode: params.errorCode,
    summary: params.summary,
    signingTool: params.signingTool,
    signingKeyRole: null,
    sourceArtifactId: params.artifact.id,
    sourceArtifactSha256: params.artifact.sha256,
    signedArtifactPath: null,
    signedArtifactSha256: null,
    releaseApprovalId: params.releaseApproval?.id ?? null,
    releaseChannel: params.releaseChannel,
    signatureVerified: false,
    verifiedSignerSha256: null,
    verifiedSignerSubject: null,
    strippedExistingSignatureFiles: [],
    apkAlignedBeforeSigning: params.artifact.artifactType === "aab" ? null : false,
    published: false,
    publishAuthorizationRequired: true,
    completedAtUtc: new Date().toISOString()
  };
}

/**
 * 3-Phase Provenance- & Quarantine-Guarded Release Signing Orchestrator (Architecture v1.0
 * Sections 6.6 & 12, P4-T09):
 *
 * - **Phase A (Short DB read, zero locks held across signing):**
 *   Evaluates release signing policy gate (`evaluateReleaseSigningGate`) + A2 baseline /
 *   quarantine / effective source lineage (`evaluateArtifactProvenanceValidity`) + source
 *   regular-file SHA-256 verification. Blocks BEFORE invoking `signArtifact` if invalid.
 * - **Phase B (External signing, zero DB locks held):**
 *   Invokes `signArtifact()` and captures `FileIdentitySnapshot` (`captureRegularFileIdentity`)
 *   on the newly produced temporary signed output file(s).
 * - **Phase C (Short authoritative DB transaction):**
 *   Locks `T2 -> T3 -> T4a -> T4b (A2 baseline + quarantine check) -> T5 -> T8` and atomically
 *   inserts `product_artifacts(production_signed)` + `signing_events(PASS)`.
 *   If quarantine or contamination occurred during Phase B or before Phase C commit, the DB
 *   transaction rolls back completely (ZERO `signing_events(PASS)` committed) and ONLY the
 *   unpromoted temporary signed file(s) whose OS identity & SHA-256 still match are unlinked
 *   via `unlinkRegularFileIfIdentityMatches` (NEVER deleting sourceArtifactPath, already-promoted
 *   artifacts, symlinks, or identity-changed files).
 */
export async function executeGuardedReleaseSign(
  input: ExecuteGuardedReleaseSignInput
): Promise<ExecuteGuardedReleaseSignResult> {
  const actor = assertHumanReviewActor(input.actor);
  const defaultTool: "apksigner" | "jarsigner" =
    input.signingTool ?? (input.artifact.artifactType === "aab" ? "jarsigner" : "apksigner");

  const emptyCleanup: GuardedReleaseSignCleanupReport = {
    attempted: false,
    deletedPaths: [],
    skippedPaths: [],
    limitations: []
  };

  // ---------------- Phase A: Preflight (zero DB locks held into Phase B) ----------------
  const [baseline, quarantineEvents, priorRevisionBaselines] = await Promise.all([
    input.sourceBaselines.getVerifiedSourceBaselineByRevision(input.revision.id),
    input.sourceBaselines.listQuarantineEventsForRevision(input.revision.id),
    input.sourceBaselines.listPriorRevisionBaselines(input.feature.id, input.revision.id)
  ]);

  const phaseAProvenance = await evaluateArtifactProvenanceValidity({
    artifact: input.artifact,
    feature: input.feature,
    revision: input.revision,
    baseline: baseline ?? null,
    quarantineEvents,
    priorRevisionBaselines,
    ...(input.specApprovalStatus !== undefined
      ? { specApprovalStatus: input.specApprovalStatus }
      : {}),
    ...(input.gitInspector !== undefined ? { gitInspector: input.gitInspector } : {}),
    ...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
    ...(input.attempts !== undefined ? { attempts: input.attempts } : {}),
    ...(input.directUpstreamTaskIds !== undefined
      ? { directUpstreamTaskIds: input.directUpstreamTaskIds }
      : {}),
    ...(input.invalidatedArtifactIds !== undefined
      ? { invalidatedArtifactIds: input.invalidatedArtifactIds }
      : {})
  });

  if (!phaseAProvenance.valid) {
    const blocked = buildBlockedSignOutcome({
      status: "BLOCKED",
      errorCode: phaseAProvenance.errorCode ?? "REL_BASELINE_UNVERIFIED",
      summary: phaseAProvenance.reason,
      signingTool: defaultTool,
      artifact: input.artifact,
      releaseApproval: input.releaseApproval,
      releaseChannel: input.releaseChannel
    });
    return {
      signResult: blocked,
      signedArtifact: null,
      signingEvent: null,
      phaseAProvenance,
      phaseBInvoked: false,
      phaseC1ValidatedBeforePromotion: false,
      storePromoted: false,
      phaseCRolledBack: false,
      cleanup: emptyCleanup
    };
  }

  const preGate = evaluateReleaseSigningGate({
    policy: input.policy,
    projectId: input.feature.projectId,
    featureRecordId: input.feature.id,
    specRevisionId: input.artifact.specRevisionId,
    specRevision: input.artifact.specRevision,
    snapshotHash: input.artifact.snapshotHash,
    specApproved: input.specApproved,
    humanReviewCompleted: input.humanReviewCompleted,
    artifactId: input.artifact.id,
    artifactFormat: input.artifact.artifactType === "aab" ? "aab" : "apk",
    artifactBuildConfiguration: input.artifact.buildConfiguration,
    ...(input.linkedBuild !== undefined && input.linkedBuild !== null
      ? { linkedBuildConfiguration: input.linkedBuild.buildConfiguration }
      : {}),
    sourceSigningStatus: input.artifact.signingStatus,
    actualArtifactSha256: input.artifact.sha256,
    releaseChannel: input.releaseChannel,
    releaseApproval: input.releaseApproval
  });

  if (!preGate.allowed) {
    const blocked = buildBlockedSignOutcome({
      status: "BLOCKED",
      errorCode: preGate.errorCode ?? "REL_SIGNING_DISABLED",
      summary: preGate.reason,
      signingTool: defaultTool,
      artifact: input.artifact,
      releaseApproval: input.releaseApproval,
      releaseChannel: input.releaseChannel
    });
    return {
      signResult: blocked,
      signedArtifact: null,
      signingEvent: null,
      phaseAProvenance,
      phaseBInvoked: false,
      phaseC1ValidatedBeforePromotion: false,
      storePromoted: false,
      phaseCRolledBack: false,
      cleanup: emptyCleanup
    };
  }

  // Verify source artifact is a regular non-symlink file matching persisted SHA-256
  try {
    assertRegularNonSymlinkFile(input.sourceArtifactPath, "Source release artifact");
    const actualSourceSha = await computeFileSha256(input.sourceArtifactPath);
    if (actualSourceSha.toLowerCase() !== input.artifact.sha256.toLowerCase()) {
      const blocked = buildBlockedSignOutcome({
        status: "BLOCKED",
        errorCode: "REL_APPROVAL_HASH_MISMATCH",
        summary: `Source artifact on-disk SHA-256 (${actualSourceSha}) disagrees with persisted artifact SHA-256 (${input.artifact.sha256}).`,
        signingTool: defaultTool,
        artifact: input.artifact,
        releaseApproval: input.releaseApproval,
        releaseChannel: input.releaseChannel
      });
      return {
        signResult: blocked,
        signedArtifact: null,
        signingEvent: null,
        phaseAProvenance,
        phaseBInvoked: false,
        phaseC1ValidatedBeforePromotion: false,
        storePromoted: false,
        phaseCRolledBack: false,
        cleanup: emptyCleanup
      };
    }
  } catch (err) {
    const blocked = buildBlockedSignOutcome({
      status: "BLOCKED",
      errorCode: "REL_SOURCE_ARTIFACT_MISSING",
      summary: err instanceof Error ? err.message : String(err),
      signingTool: defaultTool,
      artifact: input.artifact,
      releaseApproval: input.releaseApproval,
      releaseChannel: input.releaseChannel
    });
    return {
      signResult: blocked,
      signedArtifact: null,
      signingEvent: null,
      phaseAProvenance,
      phaseBInvoked: false,
      phaseC1ValidatedBeforePromotion: false,
      storePromoted: false,
      phaseCRolledBack: false,
      cleanup: emptyCleanup
    };
  }

  // ---------------- Phase B: External Signing (ZERO DB locks held) ----------------
  const signResult = await input.signArtifact();

  if (
    signResult.status !== "PASS" ||
    signResult.signedArtifactPath === null ||
    signResult.signedArtifactSha256 === null ||
    !signResult.signatureVerified
  ) {
    return {
      signResult,
      signedArtifact: null,
      signingEvent: null,
      phaseAProvenance,
      phaseBInvoked: true,
      phaseC1ValidatedBeforePromotion: false,
      storePromoted: false,
      phaseCRolledBack: false,
      cleanup: emptyCleanup
    };
  }

  const tempSignedPath = signResult.signedArtifactPath;
  const tempSignedIdentity: FileIdentitySnapshot | null = captureRegularFileIdentity(tempSignedPath);
  let newlyCreatedStorePath: string | null = null;
  let newlyCreatedStoreIdentity: FileIdentitySnapshot | null = null;
  let phaseC1ValidatedBeforePromotion = false;
  let storePromoted = false;

  // ---------------- Phase C: Authoritative Revalidation BEFORE Store Promotion & Atomic Commit ----------------
  // P4-T09 P1-03 & P1-04:
  //   C-1: Short locked DB revalidation strictly BEFORE calling `stageSignedOutput` (zero FS/Git I/O inside DB tx).
  //   C-2: Persistent artifact store staging strictly OUTSIDE DB locks (only after C-1 passes).
  //   C-3: Short authoritative DB commit (`recordSignedArtifactAndSigningEvent`) re-running Tier 4b & rework checks.
  try {
    const tier4bLockHook = createReleaseBaselineTier4bGuardHook({
      sourceBaselines: input.sourceBaselines,
      expectedBaselineId: phaseAProvenance.baselineId
    });
    const mandatoryPhaseCValidator = createAuthoritativeInTxProvenanceValidator({
      sourceBaselines: input.sourceBaselines,
      projectId: input.feature.projectId,
      featureRecordId: input.feature.id,
      specRevisionId: input.artifact.specRevisionId,
      expectedBaselineId: phaseAProvenance.baselineId,
      artifactTaskId: input.artifact.taskId,
      artifactAttemptId: input.artifact.attemptId,
      artifactGitCommitSha: input.artifact.gitCommitSha,
      requireNoContaminatedRevisionTasks: true,
      ...(input.revalidateInPhaseCTx !== undefined
        ? { additionalValidator: input.revalidateInPhaseCTx }
        : {})
    });

    // Phase C-1: Authoritative DB revalidation strictly BEFORE any persistent store promotion!
    await input.artifactsRelease.revalidateReleaseSignPhaseC({
      projectId: input.feature.projectId,
      featureRecordId: input.feature.id,
      specRevisionId: input.artifact.specRevisionId,
      sourceArtifactId: input.artifact.id,
      sourceArtifactSha256: signResult.sourceArtifactSha256 ?? input.artifact.sha256,
      releaseApprovalId: input.releaseApproval?.id ?? null,
      releaseChannel: input.releaseChannel,
      tier4bLockHook,
      provenanceValidator: mandatoryPhaseCValidator
    });
    phaseC1ValidatedBeforePromotion = true;

    // Phase C-2: Persistent store staging (strictly AFTER C-1 validation and OUTSIDE DB locks)
    let storageBackend: ArtifactStorageBackend = "local_fs";
    let storageRef = tempSignedPath;
    let fileName = `${input.artifact.id}-signed.${input.artifact.artifactType}`;
    let byteLength: number | null = assertRegularNonSymlinkFile(
      tempSignedPath,
      "Temporary signed artifact"
    ).size;

    if (input.stageSignedOutput !== undefined) {
      const staged = await input.stageSignedOutput({
        signedArtifactPath: tempSignedPath,
        signedArtifactSha256: signResult.signedArtifactSha256
      });
      storageBackend = staged.storageBackend;
      storageRef = staged.storageRef;
      fileName = staged.fileName;
      byteLength = staged.byteLength;
      storePromoted = true;
      if (
        staged.newlyCreatedStorePath !== undefined &&
        staged.newlyCreatedStorePath !== null
      ) {
        newlyCreatedStorePath = staged.newlyCreatedStorePath;
        newlyCreatedStoreIdentity = captureRegularFileIdentity(staged.newlyCreatedStorePath);
      }
    }

    const effectiveBuildConfiguration =
      input.artifact.buildConfiguration ??
      input.linkedBuild?.buildConfiguration ??
      "release_candidate";

    // Phase C-3: Authoritative atomic DB commit re-checking Tier 4b + rework provenance inside the committing tx
    const persisted = await input.artifactsRelease.recordSignedArtifactAndSigningEvent({
      signedArtifact: {
        projectId: input.feature.projectId,
        featureRecordId: input.feature.id,
        specRevisionId: input.artifact.specRevisionId,
        specRevision: input.artifact.specRevision,
        snapshotHash: input.artifact.snapshotHash,
        taskId: input.artifact.taskId,
        attemptId: input.artifact.attemptId,
        buildRecordId: input.artifact.buildRecordId,
        gitCommitSha: input.artifact.gitCommitSha,
        artifactType: input.artifact.artifactType,
        storageBackend,
        storageRef,
        fileName,
        byteLength,
        sha256: signResult.signedArtifactSha256,
        buildTarget: input.artifact.buildTarget ?? "android",
        unityVersion: input.artifact.unityVersion,
        buildConfiguration: effectiveBuildConfiguration,
        signingStatus: "production_signed",
        metadata: {
          sourceArtifactId: input.artifact.id,
          sourceArtifactSha256: signResult.sourceArtifactSha256 ?? input.artifact.sha256,
          releaseApprovalId: input.releaseApproval?.id ?? null,
          releaseChannel: input.releaseChannel,
          baselineId: phaseAProvenance.baselineId,
          signingTool: signResult.signingTool,
          signingKeyRole: signResult.signingKeyRole,
          verifiedSignerSha256: signResult.verifiedSignerSha256,
          verifiedSignerSubject: signResult.verifiedSignerSubject
        },
        createdBy: actor
      },
      signingEvent: {
        projectId: input.feature.projectId,
        featureRecordId: input.feature.id,
        specRevisionId: input.artifact.specRevisionId,
        releaseApprovalId: input.releaseApproval?.id ?? null,
        sourceArtifactId: input.artifact.id,
        sourceArtifactSha256: signResult.sourceArtifactSha256 ?? input.artifact.sha256,
        releaseChannel: input.releaseChannel,
        signingTool: signResult.signingTool,
        actor,
        summary: signResult.summary
      },
      tier4bLockHook,
      provenanceValidator: mandatoryPhaseCValidator
    });

    return {
      signResult,
      signedArtifact: persisted.signedArtifact,
      signingEvent: persisted.signingEvent,
      phaseAProvenance,
      phaseBInvoked: true,
      phaseC1ValidatedBeforePromotion,
      storePromoted,
      phaseCRolledBack: false,
      cleanup: emptyCleanup
    };
  } catch (phaseCError) {
    // Phase C rolled back: safely clean up ONLY unpromoted temp signed files whose OS identity
    // & SHA-256 still match this exact invocation. NEVER delete sourceArtifactPath, symlinks,
    // already-promoted files, or replaced files!
    const deletedPaths: string[] = [];
    const skippedPaths: string[] = [];
    const limitations: string[] = [];

    const candidates: readonly {
      readonly label: string;
      readonly path: string | null;
      readonly identity: FileIdentitySnapshot | null;
    }[] = [
        { label: "tempSignedOutput", path: tempSignedPath, identity: tempSignedIdentity },
        {
          label: "stagedStoreOutput",
          path: newlyCreatedStorePath,
          identity: newlyCreatedStoreIdentity
        }
      ];

    const normalizedSourcePath = normalizeForFsCompare(input.sourceArtifactPath);

    for (const candidate of candidates) {
      if (candidate.path === null) {
        continue;
      }
      if (normalizeForFsCompare(candidate.path) === normalizedSourcePath) {
        skippedPaths.push(candidate.path);
        limitations.push(
          `Refused to delete ${candidate.label} "${candidate.path}" because it equals sourceArtifactPath.`
        );
        continue;
      }
      if (candidate.identity === null) {
        skippedPaths.push(candidate.path);
        limitations.push(
          `Skipped cleanup of ${candidate.label} "${candidate.path}": no valid regular-file OS identity snapshot was captured.`
        );
        continue;
      }
      const unlinked = await unlinkRegularFileIfIdentityMatches(
        candidate.path,
        candidate.identity,
        signResult.signedArtifactSha256
      );
      if (unlinked) {
        deletedPaths.push(candidate.path);
      } else {
        skippedPaths.push(candidate.path);
        limitations.push(
          `Refused to delete ${candidate.label} "${candidate.path}": OS file identity (dev/ino/birthtimeNs), non-symlink status, or SHA-256 no longer matched this invocation.`
        );
      }
    }

    const errorCode: ReleaseGateErrorCode =
      phaseCError instanceof ReleaseGateError
        ? phaseCError.code
        : "REL_SIGNING_EXECUTION_FAILED";
    const summary = `Phase C post-signing revalidation rolled back signing commit: ${phaseCError instanceof Error ? phaseCError.message : String(phaseCError)}`;

    return {
      signResult: {
        ...signResult,
        status: "FAIL",
        errorCode,
        summary,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      },
      signedArtifact: null,
      signingEvent: null,
      phaseAProvenance,
      phaseBInvoked: true,
      phaseC1ValidatedBeforePromotion,
      storePromoted,
      phaseCRolledBack: true,
      cleanup: {
        attempted: true,
        deletedPaths,
        skippedPaths,
        limitations
      }
    };
  }
}
