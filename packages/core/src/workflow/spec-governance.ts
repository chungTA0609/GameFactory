import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import {
  validateAssetManifestDocument,
  validateFeatureSpecBundleConsistency,
  validateImmutableSpecRevision,
  validateMarkdownSpecDocument,
  validateSpecDocumentMetadata,
  validateTasksDocument,
  type ReviewGateMode
} from "@game-factory/contracts";
import type { ScopedContextIndexer } from "../context/indexer.js";
import {
  canonicalSpecJson,
  computeSpecArtifactDigests,
  computeSpecSnapshotHash,
  runPureDbTransaction,
  sha256NormalizedSpecText,
  type AuditEventRecord,
  type ComputedSpecArtifactDigests,
  type FactoryRepositories,
  type FeatureRecord,
  type ProjectRecord,
  type ResourceLeaseRecord,
  type SpecApprovalDecision,
  type SpecApprovalRecord,
  type SpecRevisionRecord,
  type SqlExecutor,
  type TaskRecord,
  type TaskState,
  type TransactionalDatabase
} from "../repositories/index.js";
import { WorkflowError } from "./errors.js";
import {
  assertHumanReviewActor,
  assertImmutableRevisionValue,
  assertValidReviewGateMode
} from "./state-machine.js";

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Documents the truthful trusted-actor boundary of the local Control Plane CLI.
 * The local CLI validates human actor syntax and rejects forbidden AI/system actors,
 * but does not perform cryptographic identity authentication.
 */
export const SPEC_ACTOR_AUTH_BOUNDARY = "trusted_local_cli_unauthenticated" as const;

export const REVISION_DEPENDENT_CACHE_SCOPES = [
  "scoped_context_index",
  "task_packets",
  "asset_manifest_plan",
  "scheduler_queue",
  "pending_tasks"
] as const;

export type RevisionDependentCacheScope = (typeof REVISION_DEPENDENT_CACHE_SCOPES)[number];

export type SpecRevisionGovernanceStatus =
  | "draft_pending_approval"
  | "approved_active"
  | "approved_superseded"
  | "rejected"
  | "conflicting_blocked";

export interface DiskSpecArtifactPaths {
  /** Optional directory containing GDD.md, TECH_SPEC.md, ASSET_MANIFEST.json, and TASKS.json. */
  readonly specDir?: string;
  readonly gddPath?: string;
  readonly techSpecPath?: string;
  readonly assetManifestPath?: string;
  readonly tasksPath?: string;
}

export interface DiskSpecVerificationResult {
  readonly verified: true;
  readonly resolvedPaths: {
    readonly gddPath: string;
    readonly techSpecPath: string;
    readonly assetManifestPath: string;
    readonly tasksPath: string;
  };
  readonly digests: ComputedSpecArtifactDigests;
}

export interface PersistedSpecIntegrityResult {
  readonly valid: boolean;
  readonly recomputedAssetManifestSha256: string;
  readonly recomputedTasksJsonSha256: string;
  readonly recomputedSnapshotHash: string;
  readonly issues: readonly string[];
}

export interface SpecRevisionHistoryEntry {
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly governanceStatus: SpecRevisionGovernanceStatus;
  readonly isActive: boolean;
  readonly decision: SpecApprovalDecision | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface SpecRevisionInspection {
  readonly project: ProjectRecord;
  readonly feature: FeatureRecord;
  readonly revision: SpecRevisionRecord;
  readonly governanceStatus: SpecRevisionGovernanceStatus;
  readonly isActiveRevision: boolean;
  readonly activeSpecRevisionId: string | null;
  readonly activeSpecRevision: string | null;
  readonly decision: SpecApprovalRecord | null;
  readonly integrity: PersistedSpecIntegrityResult;
  readonly diskVerification: DiskSpecVerificationResult | null;
  readonly productionEligible: boolean;
  readonly productionBlockers: readonly string[];
  readonly taskCounts: Readonly<Record<TaskState, number>>;
  readonly totalTasks: number;
  readonly holdingLeases: readonly ResourceLeaseRecord[];
  readonly revisionHistory: readonly SpecRevisionHistoryEntry[];
  readonly actorAuthBoundary: typeof SPEC_ACTOR_AUTH_BOUNDARY;
}

export interface SpecRevisionInvalidationSummary {
  readonly supersededSpecRevisionId: string | null;
  readonly supersededSpecRevision: string | null;
  readonly supersededSnapshotHash: string | null;
  readonly invalidatedTaskIds: readonly string[];
  readonly invalidatedTaskKeys: readonly string[];
  readonly preservedCompletedTaskIds: readonly string[];
  readonly invalidatedContextCacheEntries: number;
  readonly invalidatedDependentScopes: readonly RevisionDependentCacheScope[];
}

export interface InspectSpecRevisionInput {
  readonly projectId: string;
  readonly featureId: string;
  /** Optional immutable spec revision key (defaults to most recently created revision). */
  readonly specRevision?: string;
  readonly specRevisionId?: string;
  readonly diskArtifacts?: DiskSpecArtifactPaths;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
}

export interface ApproveSpecRevisionInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  readonly note?: string | null;
  readonly idempotencyKey: string;
  readonly diskArtifacts?: DiskSpecArtifactPaths;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
  /** Optional in-process P0-09 context indexer to invalidate when superseding an older revision. */
  readonly contextIndexer?: ScopedContextIndexer;
}

export interface ApproveSpecRevisionResult {
  readonly decision: "approved";
  readonly governanceStatus: "approved_active";
  /** Spec approval authorizes eligible future production only; it NEVER starts production. */
  readonly productionStarted: false;
  readonly productionEligible: true;
  readonly idempotentReplay: boolean;
  readonly project: ProjectRecord;
  readonly feature: FeatureRecord;
  readonly revision: SpecRevisionRecord;
  readonly approval: SpecApprovalRecord;
  readonly diskVerification: DiskSpecVerificationResult | null;
  readonly invalidation: SpecRevisionInvalidationSummary;
  readonly auditEvent: AuditEventRecord | null;
  readonly actorAuthBoundary: typeof SPEC_ACTOR_AUTH_BOUNDARY;
}

export interface RejectSpecRevisionInput {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
  readonly actor: string;
  /** Mandatory non-empty human rejection reason persisted durably on spec_approvals.note. */
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly diskArtifacts?: DiskSpecArtifactPaths;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
}

export interface RejectSpecRevisionResult {
  readonly decision: "rejected";
  readonly governanceStatus: "rejected";
  readonly productionBlocked: true;
  /** Rejection NEVER automatically launches an LLM rework session. */
  readonly llmReworkStarted: false;
  readonly idempotentReplay: boolean;
  readonly project: ProjectRecord;
  readonly feature: FeatureRecord;
  readonly revision: SpecRevisionRecord;
  readonly rejection: SpecApprovalRecord;
  readonly diskVerification: DiskSpecVerificationResult | null;
  readonly auditEvent: AuditEventRecord | null;
  readonly nextRequiredStep: string;
  readonly actorAuthBoundary: typeof SPEC_ACTOR_AUTH_BOUNDARY;
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function assertValidSnapshotHashFormat(hash: string, context: { readonly specRevision?: string }): string {
  const trimmed = hash.trim();
  if (!SHA256_HEX_PATTERN.test(trimmed)) {
    throw new WorkflowError(
      "WF_SPEC_HASH_MISMATCH",
      `Invalid snapshot hash "${hash}": expected a 64-character lowercase SHA-256 hex digest.`,
      {
        ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {}),
        expectedSnapshotHash: hash
      }
    );
  }
  return trimmed;
}

function assertNoSymlinkedFilePath(filePath: string, artifactName: string): string {
  if (filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_INVALID",
      `Artifact path for "${artifactName}" must be a non-empty path without NUL bytes.`
    );
  }
  const resolved = resolve(filePath);
  const root = parse(resolved).root;
  let cursor = resolved;

  while (cursor !== root) {
    let stats;
    try {
      stats = lstatSync(cursor);
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") {
        throw new WorkflowError(
          "WF_SPEC_ARTIFACT_MISSING",
          `Required specification artifact "${artifactName}" not found at "${resolved}".`,
          { missingArtifacts: [artifactName] }
        );
      }
      const detail = error instanceof Error ? error.message : "filesystem stat failed";
      throw new WorkflowError(
        "WF_SPEC_ARTIFACT_INVALID",
        `Unable to inspect specification artifact "${artifactName}" at "${resolved}": ${detail}`
      );
    }

    if (stats.isSymbolicLink()) {
      throw new WorkflowError(
        "WF_SPEC_ARTIFACT_INVALID",
        `Refusing symlink or junction while verifying specification artifact "${artifactName}": "${cursor}".`
      );
    }
    if (cursor === resolved && !stats.isFile()) {
      throw new WorkflowError(
        "WF_SPEC_ARTIFACT_INVALID",
        `Specification artifact "${artifactName}" at "${resolved}" must be a regular file.`
      );
    }

    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  return resolved;
}

function resolveDiskArtifactPaths(paths: DiskSpecArtifactPaths): {
  readonly gddPath: string;
  readonly techSpecPath: string;
  readonly assetManifestPath: string;
  readonly tasksPath: string;
} {
  const baseDir = paths.specDir?.trim();
  const gddRaw = paths.gddPath?.trim() || (baseDir ? join(baseDir, "GDD.md") : undefined);
  const techSpecRaw =
    paths.techSpecPath?.trim() || (baseDir ? join(baseDir, "TECH_SPEC.md") : undefined);
  const assetManifestRaw =
    paths.assetManifestPath?.trim() ||
    (baseDir ? join(baseDir, "ASSET_MANIFEST.json") : undefined);
  const tasksRaw = paths.tasksPath?.trim() || (baseDir ? join(baseDir, "TASKS.json") : undefined);

  const missing: string[] = [];
  if (gddRaw === undefined) missing.push("GDD.md");
  if (techSpecRaw === undefined) missing.push("TECH_SPEC.md");
  if (assetManifestRaw === undefined) missing.push("ASSET_MANIFEST.json");
  if (tasksRaw === undefined) missing.push("TASKS.json");

  if (missing.length > 0) {
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_MISSING",
      `Incomplete four-file specification bundle on disk; missing path(s) for: ${missing.join(", ")}. Supply --spec-dir or all four artifact paths (--gdd, --tech-spec, --assets, --tasks).`,
      { missingArtifacts: missing }
    );
  }

  return {
    gddPath: assertNoSymlinkedFilePath(gddRaw!, "GDD.md"),
    techSpecPath: assertNoSymlinkedFilePath(techSpecRaw!, "TECH_SPEC.md"),
    assetManifestPath: assertNoSymlinkedFilePath(assetManifestRaw!, "ASSET_MANIFEST.json"),
    tasksPath: assertNoSymlinkedFilePath(tasksRaw!, "TASKS.json")
  };
}

/**
 * Verifies the authoritative persisted four-artifact revision record in PostgreSQL:
 * - Re-validates stored GDD/TECH_SPEC metadata, ASSET_MANIFEST.json, TASKS.json (including
 *   DAG acyclicity, routing, scope, and review_gate_mode), and cross-document consistency.
 * - Recomputes canonical asset_manifest_sha256, tasks_json_sha256, and snapshot_hash via
 *   P0-04 `computeSpecSnapshotHash` and verifies exact equality with stored hashes.
 */
export function verifyPersistedSpecRevisionIntegrity(
  feature: FeatureRecord,
  revision: SpecRevisionRecord,
  options: {
    readonly allowedScopePrefixes?: readonly string[];
    readonly deniedScopePrefixes?: readonly string[];
  } = {}
): PersistedSpecIntegrityResult {
  const issues: string[] = [];

  if (revision.projectId !== feature.projectId || revision.featureRecordId !== feature.id) {
    issues.push(
      `Revision "${revision.specRevision}" (${revision.id}) does not belong to feature "${feature.featureId}" (${feature.id}).`
    );
  }

  const revDiagnostics = validateImmutableSpecRevision(revision.specRevision, "spec_revision");
  for (const d of revDiagnostics) {
    issues.push(`[${d.code}] ${d.path}: ${d.message}`);
  }

  const digestFields: readonly { readonly name: string; readonly value: string }[] = [
    { name: "gdd_sha256", value: revision.gddSha256 },
    { name: "tech_spec_sha256", value: revision.techSpecSha256 },
    { name: "asset_manifest_sha256", value: revision.assetManifestSha256 },
    { name: "tasks_json_sha256", value: revision.tasksJsonSha256 },
    { name: "snapshot_hash", value: revision.snapshotHash }
  ];
  for (const field of digestFields) {
    if (!SHA256_HEX_PATTERN.test(field.value)) {
      issues.push(`Persisted ${field.name} "${field.value}" is not a valid 64-hex SHA-256 digest.`);
    }
  }

  if (
    typeof revision.tasksDocument === "object" &&
    revision.tasksDocument !== null &&
    (revision.tasksDocument as unknown as Record<string, unknown>)["document_type"] ===
    "factory_implementation_backlog"
  ) {
    issues.push(
      "Persisted tasks_json is FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json instead of a runtime feature TASKS.json."
    );
  }

  const gddMetaResult = validateSpecDocumentMetadata(revision.gddMetadata, {
    expectedDocType: "gdd",
    expectedFeatureId: feature.featureId,
    expectedSpecRevision: revision.specRevision
  });
  if (!gddMetaResult.ok) {
    for (const d of gddMetaResult.diagnostics) {
      issues.push(`GDD.md[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  const techMetaResult = validateSpecDocumentMetadata(revision.techSpecMetadata, {
    expectedDocType: "tech_spec",
    expectedFeatureId: feature.featureId,
    expectedSpecRevision: revision.specRevision
  });
  if (!techMetaResult.ok) {
    for (const d of techMetaResult.diagnostics) {
      issues.push(`TECH_SPEC.md[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  const assetResult = validateAssetManifestDocument(revision.assetManifest, {
    ...(options.allowedScopePrefixes !== undefined
      ? { allowedScopePrefixes: options.allowedScopePrefixes }
      : {}),
    ...(options.deniedScopePrefixes !== undefined
      ? { deniedScopePrefixes: options.deniedScopePrefixes }
      : {})
  });
  if (!assetResult.ok) {
    for (const d of assetResult.diagnostics) {
      issues.push(`ASSET_MANIFEST.json[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  const tasksResult = validateTasksDocument(revision.tasksDocument, {
    reviewGateMode: assertValidReviewGateMode(feature.reviewGateMode),
    ...(options.allowedScopePrefixes !== undefined
      ? { allowedScopePrefixes: options.allowedScopePrefixes }
      : {}),
    ...(options.deniedScopePrefixes !== undefined
      ? { deniedScopePrefixes: options.deniedScopePrefixes }
      : {})
  });
  if (!tasksResult.ok) {
    for (const d of tasksResult.diagnostics) {
      issues.push(`TASKS.json[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  if (gddMetaResult.ok && techMetaResult.ok && assetResult.ok && tasksResult.ok) {
    const bundleResult = validateFeatureSpecBundleConsistency({
      gdd: gddMetaResult.value,
      techSpec: techMetaResult.value,
      assetManifest: assetResult.value.document,
      tasks: tasksResult.value.document
    });
    if (!bundleResult.ok) {
      for (const d of bundleResult.diagnostics) {
        issues.push(`bundle[${d.code}] ${d.path}: ${d.message}`);
      }
    }
  }

  const recomputedAssetManifestSha256 = sha256NormalizedSpecText(
    canonicalSpecJson(assetResult.ok ? assetResult.value.document : revision.assetManifest)
  );
  const recomputedTasksJsonSha256 = sha256NormalizedSpecText(
    canonicalSpecJson(tasksResult.ok ? tasksResult.value.document : revision.tasksDocument)
  );
  const recomputedSnapshotHash = computeSpecSnapshotHash({
    featureId: feature.featureId,
    specRevision: revision.specRevision,
    gddSha256: revision.gddSha256,
    techSpecSha256: revision.techSpecSha256,
    assetManifestSha256: recomputedAssetManifestSha256,
    tasksJsonSha256: recomputedTasksJsonSha256
  });

  if (recomputedAssetManifestSha256 !== revision.assetManifestSha256) {
    issues.push(
      `Stored asset_manifest_sha256 (${revision.assetManifestSha256}) does not match canonical asset_manifest_json (${recomputedAssetManifestSha256}).`
    );
  }
  if (recomputedTasksJsonSha256 !== revision.tasksJsonSha256) {
    issues.push(
      `Stored tasks_json_sha256 (${revision.tasksJsonSha256}) does not match canonical tasks_json (${recomputedTasksJsonSha256}).`
    );
  }
  if (recomputedSnapshotHash !== revision.snapshotHash) {
    issues.push(
      `Stored snapshot_hash (${revision.snapshotHash}) does not match recomputed four-artifact snapshot hash (${recomputedSnapshotHash}).`
    );
  }

  return {
    valid: issues.length === 0,
    recomputedAssetManifestSha256,
    recomputedTasksJsonSha256,
    recomputedSnapshotHash,
    issues
  };
}

/**
 * Verifies four filesystem-exported specification files (`GDD.md`, `TECH_SPEC.md`,
 * `ASSET_MANIFEST.json`, `TASKS.json`) against an authoritative persisted `SpecRevisionRecord`.
 * Rejects missing files, symlinks/junctions, schema/DAG violations, Factory backlog mixups,
 * and ANY post-generation/post-import file modification relative to the persisted snapshot.
 */
export function verifyDiskSpecArtifactsAgainstRevision(input: {
  readonly paths: DiskSpecArtifactPaths;
  readonly featureId: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly revision: SpecRevisionRecord;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
}): DiskSpecVerificationResult {
  const resolvedPaths = resolveDiskArtifactPaths(input.paths);

  let gddContent: string;
  let techSpecContent: string;
  let assetManifestRaw: unknown;
  let tasksDocumentRaw: unknown;

  try {
    gddContent = readFileSync(resolvedPaths.gddPath, "utf8");
    techSpecContent = readFileSync(resolvedPaths.techSpecPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "read failed";
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_INVALID",
      `Failed to read Markdown specification artifact from disk: ${detail}`,
      { specRevisionId: input.revision.id, specRevision: input.revision.specRevision }
    );
  }

  try {
    assetManifestRaw = JSON.parse(readFileSync(resolvedPaths.assetManifestPath, "utf8")) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON";
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_INVALID",
      `Disk artifact ASSET_MANIFEST.json is not valid JSON: ${detail}`,
      { specRevisionId: input.revision.id, specRevision: input.revision.specRevision }
    );
  }

  try {
    tasksDocumentRaw = JSON.parse(readFileSync(resolvedPaths.tasksPath, "utf8")) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON";
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_INVALID",
      `Disk artifact TASKS.json is not valid JSON: ${detail}`,
      { specRevisionId: input.revision.id, specRevision: input.revision.specRevision }
    );
  }

  if (
    typeof tasksDocumentRaw === "object" &&
    tasksDocumentRaw !== null &&
    (tasksDocumentRaw as Record<string, unknown>)["document_type"] ===
    "factory_implementation_backlog"
  ) {
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_INVALID",
      "Refused FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json as a runtime feature TASKS.json.",
      { specRevisionId: input.revision.id, specRevision: input.revision.specRevision }
    );
  }

  const validationIssues: string[] = [];

  const gddResult = validateMarkdownSpecDocument(gddContent, {
    expectedDocType: "gdd",
    expectedFeatureId: input.featureId,
    expectedSpecRevision: input.revision.specRevision
  });
  if (!gddResult.ok) {
    for (const d of gddResult.diagnostics) {
      validationIssues.push(`GDD.md[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  const techSpecResult = validateMarkdownSpecDocument(techSpecContent, {
    expectedDocType: "tech_spec",
    expectedFeatureId: input.featureId,
    expectedSpecRevision: input.revision.specRevision
  });
  if (!techSpecResult.ok) {
    for (const d of techSpecResult.diagnostics) {
      validationIssues.push(`TECH_SPEC.md[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  const assetResult = validateAssetManifestDocument(assetManifestRaw, {
    ...(input.allowedScopePrefixes !== undefined
      ? { allowedScopePrefixes: input.allowedScopePrefixes }
      : {}),
    ...(input.deniedScopePrefixes !== undefined
      ? { deniedScopePrefixes: input.deniedScopePrefixes }
      : {})
  });
  if (!assetResult.ok) {
    for (const d of assetResult.diagnostics) {
      validationIssues.push(`ASSET_MANIFEST.json[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  const tasksResult = validateTasksDocument(tasksDocumentRaw, {
    reviewGateMode: assertValidReviewGateMode(input.reviewGateMode),
    ...(input.allowedScopePrefixes !== undefined
      ? { allowedScopePrefixes: input.allowedScopePrefixes }
      : {}),
    ...(input.deniedScopePrefixes !== undefined
      ? { deniedScopePrefixes: input.deniedScopePrefixes }
      : {})
  });
  if (!tasksResult.ok) {
    for (const d of tasksResult.diagnostics) {
      validationIssues.push(`TASKS.json[${d.code}] ${d.path}: ${d.message}`);
    }
  }

  if (gddResult.ok && techSpecResult.ok && assetResult.ok && tasksResult.ok) {
    const consistency = validateFeatureSpecBundleConsistency({
      gdd: gddResult.value.metadata,
      techSpec: techSpecResult.value.metadata,
      assetManifest: assetResult.value.document,
      tasks: tasksResult.value.document
    });
    if (!consistency.ok) {
      for (const d of consistency.diagnostics) {
        validationIssues.push(`bundle[${d.code}] ${d.path}: ${d.message}`);
      }
    }
  }

  if (
    validationIssues.length > 0 ||
    !gddResult.ok ||
    !techSpecResult.ok ||
    !assetResult.ok ||
    !tasksResult.ok
  ) {
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_INVALID",
      `Disk specification artifacts failed P0-03 validation: ${validationIssues.slice(0, 6).join(" | ")}`,
      {
        featureId: input.featureId,
        specRevisionId: input.revision.id,
        specRevision: input.revision.specRevision
      }
    );
  }

  const digests = computeSpecArtifactDigests({
    featureId: input.featureId,
    specRevision: input.revision.specRevision,
    gddContent,
    techSpecContent,
    assetManifest: assetResult.value.document,
    tasksDocument: tasksResult.value.document
  });

  const modifiedArtifacts: string[] = [];
  if (digests.gddSha256 !== input.revision.gddSha256) modifiedArtifacts.push("GDD.md");
  if (digests.techSpecSha256 !== input.revision.techSpecSha256) modifiedArtifacts.push("TECH_SPEC.md");
  if (digests.assetManifestSha256 !== input.revision.assetManifestSha256) {
    modifiedArtifacts.push("ASSET_MANIFEST.json");
  }
  if (digests.tasksJsonSha256 !== input.revision.tasksJsonSha256) {
    modifiedArtifacts.push("TASKS.json");
  }

  if (modifiedArtifacts.length > 0 || digests.snapshotHash !== input.revision.snapshotHash) {
    throw new WorkflowError(
      "WF_SPEC_ARTIFACT_MODIFIED",
      `Filesystem specification artifact(s) [${modifiedArtifacts.join(", ") || "snapshot"}] have been modified relative to immutable revision "${input.revision.specRevision}" (disk=${digests.snapshotHash}, persisted=${input.revision.snapshotHash}). Create a new immutable spec revision instead of approving modified files under an existing revision.`,
      {
        featureId: input.featureId,
        specRevisionId: input.revision.id,
        specRevision: input.revision.specRevision,
        expectedSnapshotHash: input.revision.snapshotHash,
        actualSnapshotHash: digests.snapshotHash,
        modifiedArtifacts
      }
    );
  }

  return {
    verified: true,
    resolvedPaths,
    digests
  };
}

export function classifySpecRevisionGovernanceStatus(params: {
  readonly specRevisionId: string;
  readonly activeSpecRevisionId: string | null;
  readonly decisions: readonly SpecApprovalRecord[];
}): {
  readonly status: SpecRevisionGovernanceStatus;
  readonly primaryDecision: SpecApprovalRecord | null;
} {
  const approved = params.decisions.find((d) => d.decision === "approved");
  const rejected = params.decisions.find((d) => d.decision === "rejected");

  if (approved !== undefined && rejected !== undefined) {
    return { status: "conflicting_blocked", primaryDecision: rejected };
  }
  if (rejected !== undefined) {
    return { status: "rejected", primaryDecision: rejected };
  }
  if (approved !== undefined) {
    if (params.activeSpecRevisionId === null) {
      return { status: "conflicting_blocked", primaryDecision: approved };
    }
    if (params.activeSpecRevisionId !== params.specRevisionId) {
      return { status: "approved_superseded", primaryDecision: approved };
    }
    return { status: "approved_active", primaryDecision: approved };
  }
  return { status: "draft_pending_approval", primaryDecision: null };
}

function emptyTaskStateCounts(): Record<TaskState, number> {
  return {
    Created: 0,
    Ready: 0,
    Running: 0,
    "Static Check": 0,
    "Human Review": 0,
    Completed: 0,
    Failed: 0,
    Blocked: 0
  };
}

/**
 * Deterministic, 0-LLM Control Plane governance service for FCT-P1-02:
 * - Inspects immutable spec revisions, snapshot hashes, four-artifact integrity, and history.
 * - Executes atomic human-only approval bound to exact (project, feature, revision, snapshot_hash).
 * - Executes atomic human-only rejection with mandatory reason (stopping production without LLM rework).
 * - Enforces revision-switch reconciliation guards (blocks if prior revision has Running/Static Check
 *   tasks or holding leases) and invalidates superseded non-terminal tasks while preserving completed work.
 */
export class SpecRevisionGovernanceService {
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;

  public constructor(db: TransactionalDatabase, repos: FactoryRepositories) {
    this.#db = db;
    this.#repos = repos;
  }

  async #resolveProjectAndFeatureInTx(
    projectId: string,
    featureId: string,
    tx: SqlExecutor,
    lockFeatureForUpdate: boolean
  ): Promise<{ readonly project: ProjectRecord; readonly feature: FeatureRecord }> {
    const project = await this.#repos.projects.getProjectById(projectId, tx);
    if (project === undefined) {
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${projectId}" not found.`, {
        projectId
      });
    }

    if (lockFeatureForUpdate) {
      await tx.query(
        "SELECT id FROM features WHERE project_id = $1 AND feature_id = $2 FOR UPDATE",
        [project.id, featureId]
      );
    }

    const feature = await this.#repos.projects.getFeatureByKey(project.id, featureId, tx);
    if (feature === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `Feature "${featureId}" not found in project "${project.projectKey}" (${project.id}).`,
        { projectId: project.id, featureId }
      );
    }

    return { project, feature };
  }

  /**
   * Read-only inspection of an immutable spec revision, its four-artifact snapshot hashes,
   * governance status (draft/approved_active/approved_superseded/rejected), optional disk
   * verification, and production eligibility blockers.
   */
  public async inspectSpecRevision(
    input: InspectSpecRevisionInput
  ): Promise<SpecRevisionInspection> {
    if (input.specRevision !== undefined) {
      assertImmutableRevisionValue(input.specRevision);
    }

    const project = await this.#repos.projects.getProjectById(input.projectId);
    if (project === undefined) {
      throw new WorkflowError("WF_ENTITY_NOT_FOUND", `Project "${input.projectId}" not found.`, {
        projectId: input.projectId
      });
    }

    const feature = await this.#repos.projects.getFeatureByKey(project.id, input.featureId);
    if (feature === undefined) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `Feature "${input.featureId}" not found in project "${project.projectKey}".`,
        { projectId: project.id, featureId: input.featureId }
      );
    }

    const allRevisions = await this.#repos.specRevisions.listSpecRevisionsByFeature(feature.id);
    if (allRevisions.length === 0) {
      throw new WorkflowError(
        "WF_ENTITY_NOT_FOUND",
        `No spec revisions found for feature "${feature.featureId}".`,
        { projectId: project.id, featureId: feature.featureId, featureRecordId: feature.id }
      );
    }

    let revision: SpecRevisionRecord | undefined;
    if (input.specRevisionId !== undefined) {
      revision = await this.#repos.specRevisions.getSpecRevisionById(input.specRevisionId);
      if (revision === undefined) {
        throw new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Spec revision "${input.specRevisionId}" not found.`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            featureRecordId: feature.id,
            specRevisionId: input.specRevisionId
          }
        );
      }
      if (revision.projectId !== project.id || revision.featureRecordId !== feature.id) {
        throw new WorkflowError(
          "WF_SPEC_FEATURE_MISMATCH",
          `Spec revision "${revision.specRevision}" (${revision.id}) does not belong to feature "${feature.featureId}".`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            featureRecordId: feature.id,
            specRevisionId: revision.id,
            specRevision: revision.specRevision
          }
        );
      }
    } else if (input.specRevision !== undefined) {
      revision = await this.#repos.specRevisions.getSpecRevisionByKey(
        feature.id,
        input.specRevision
      );
      if (revision === undefined) {
        throw new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Spec revision "${input.specRevision}" not found for feature "${feature.featureId}".`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            featureRecordId: feature.id,
            specRevision: input.specRevision
          }
        );
      }
    } else {
      revision = allRevisions[0]!;
    }

    const allDecisions = await this.#repos.specRevisions.listSpecDecisionsByFeature(feature.id);
    const decisionsByRevId = new Map<string, SpecApprovalRecord[]>();
    for (const dec of allDecisions) {
      const bucket = decisionsByRevId.get(dec.specRevisionId) ?? [];
      bucket.push(dec);
      decisionsByRevId.set(dec.specRevisionId, bucket);
    }

    const targetDecisions = decisionsByRevId.get(revision.id) ?? [];
    const classified = classifySpecRevisionGovernanceStatus({
      specRevisionId: revision.id,
      activeSpecRevisionId: feature.activeSpecRevisionId,
      decisions: targetDecisions
    });

    const integrity = verifyPersistedSpecRevisionIntegrity(feature, revision, {
      ...(input.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: input.allowedScopePrefixes }
        : {}),
      ...(input.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: input.deniedScopePrefixes }
        : {})
    });

    const diskVerification =
      input.diskArtifacts !== undefined
        ? verifyDiskSpecArtifactsAgainstRevision({
          paths: input.diskArtifacts,
          featureId: feature.featureId,
          reviewGateMode: feature.reviewGateMode,
          revision,
          ...(input.allowedScopePrefixes !== undefined
            ? { allowedScopePrefixes: input.allowedScopePrefixes }
            : {}),
          ...(input.deniedScopePrefixes !== undefined
            ? { deniedScopePrefixes: input.deniedScopePrefixes }
            : {})
        })
        : null;

    const tasks = await this.#repos.tasks.listTasksBySpecRevision(revision.id);
    const taskCounts = emptyTaskStateCounts();
    for (const task of tasks) {
      taskCounts[task.currentState] += 1;
    }

    const holdingLeases = await this.#repos.telemetryLeases.listHoldingLeases(project.id);
    const activeRevRecord =
      feature.activeSpecRevisionId !== null
        ? allRevisions.find((r) => r.id === feature.activeSpecRevisionId)
        : undefined;

    const productionBlockers: string[] = [];
    if (!integrity.valid) {
      productionBlockers.push(
        `Persisted four-artifact snapshot integrity check failed: ${integrity.issues.join("; ")}`
      );
    }
    if (classified.status === "draft_pending_approval") {
      productionBlockers.push(
        `Immutable spec revision "${revision.specRevision}" (${revision.snapshotHash}) awaits explicit human approval.`
      );
    } else if (classified.status === "rejected") {
      productionBlockers.push(
        `Spec revision "${revision.specRevision}" was REJECTED by "${classified.primaryDecision?.actor ?? "human"}": ${classified.primaryDecision?.note ?? "(no reason recorded)"}. Create a new immutable draft revision to proceed.`
      );
    } else if (classified.status === "approved_superseded") {
      productionBlockers.push(
        `Spec revision "${revision.specRevision}" has been superseded by active revision "${activeRevRecord?.specRevision ?? feature.activeSpecRevisionId ?? "unknown"}"; tasks on superseded revisions cannot execute.`
      );
    } else if (classified.status === "conflicting_blocked") {
      const hasApproved = targetDecisions.some((d) => d.decision === "approved");
      const hasRejected = targetDecisions.some((d) => d.decision === "rejected");
      if (hasApproved && !hasRejected && feature.activeSpecRevisionId === null) {
        productionBlockers.push(
          `Spec revision "${revision.specRevision}" has an approval record, but feature "${feature.featureId}" has no active spec revision (activeSpecRevisionId is null); revision is fail-closed blocked.`
        );
      } else {
        productionBlockers.push(
          `Spec revision "${revision.specRevision}" has conflicting approval/rejection records and is fail-closed blocked.`
        );
      }
    }

    const revisionHistory: SpecRevisionHistoryEntry[] = allRevisions.map((rev) => {
      const revDecisions = decisionsByRevId.get(rev.id) ?? [];
      const revClass = classifySpecRevisionGovernanceStatus({
        specRevisionId: rev.id,
        activeSpecRevisionId: feature.activeSpecRevisionId,
        decisions: revDecisions
      });
      return {
        specRevisionId: rev.id,
        specRevision: rev.specRevision,
        snapshotHash: rev.snapshotHash,
        governanceStatus: revClass.status,
        isActive: feature.activeSpecRevisionId === rev.id,
        decision: revClass.primaryDecision?.decision ?? null,
        decidedBy: revClass.primaryDecision?.actor ?? null,
        decidedAt: revClass.primaryDecision?.decidedAt ?? null,
        decisionNote: revClass.primaryDecision?.note ?? null,
        createdBy: rev.createdBy,
        createdAt: rev.createdAt
      };
    });

    return {
      project,
      feature,
      revision,
      governanceStatus: classified.status,
      isActiveRevision: classified.status === "approved_active",
      activeSpecRevisionId: feature.activeSpecRevisionId,
      activeSpecRevision: activeRevRecord?.specRevision ?? null,
      decision: classified.primaryDecision,
      integrity,
      diskVerification,
      productionEligible: productionBlockers.length === 0 && classified.status === "approved_active",
      productionBlockers,
      taskCounts,
      totalTasks: tasks.length,
      holdingLeases,
      revisionHistory,
      actorAuthBoundary: SPEC_ACTOR_AUTH_BOUNDARY
    };
  }

  /**
   * Atomically approves an exact immutable spec revision snapshot (human-only, 0 LLM tokens).
   * - Verifies project/feature ownership, exact snapshot hash, stored 4-artifact integrity,
   *   and optional filesystem-exported artifact files.
   * - Rejects AI/system actors, rejected revisions, duplicate approvals, and conflicting decisions.
   * - When superseding a previously approved revision, blocks if any prior-revision task is
   *   Running/Static Check or holds a resource lease; otherwise safely invalidates remaining
   *   non-terminal tasks on the superseded revision while preserving all completed work & history.
   * - Never starts production workers.
   */
  public async approveSpecRevision(
    input: ApproveSpecRevisionInput
  ): Promise<ApproveSpecRevisionResult> {
    const actor = assertHumanReviewActor(input.actor);
    assertImmutableRevisionValue(input.specRevision);
    const expectedSnapshotHash = assertValidSnapshotHashFormat(input.expectedSnapshotHash, {
      specRevision: input.specRevision
    });
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "idempotencyKey must be non-empty.");
    }
    const normalizedNote =
      input.note !== undefined && input.note !== null && input.note.trim().length > 0
        ? input.note.trim()
        : null;

    // Phase A (Pre-Tx External I/O): Verify optional filesystem-exported four artifacts BEFORE
    // opening the PostgreSQL locking transaction so filesystem reads never occur under DB locks (P4-T02).
    let preTxDiskVerification: {
      readonly specRevisionId: string;
      readonly snapshotHash: string;
      readonly result: DiskSpecVerificationResult;
    } | null = null;
    if (input.diskArtifacts !== undefined) {
      const preFeature = await this.#repos.projects.getFeatureByKey(input.projectId, input.featureId);
      if (preFeature !== undefined) {
        const preRevision = await this.#repos.specRevisions.getSpecRevisionByKey(
          preFeature.id,
          input.specRevision
        );
        if (preRevision !== undefined) {
          const verified = verifyDiskSpecArtifactsAgainstRevision({
            paths: input.diskArtifacts,
            featureId: preFeature.featureId,
            reviewGateMode: preFeature.reviewGateMode,
            revision: preRevision,
            ...(input.allowedScopePrefixes !== undefined
              ? { allowedScopePrefixes: input.allowedScopePrefixes }
              : {}),
            ...(input.deniedScopePrefixes !== undefined
              ? { deniedScopePrefixes: input.deniedScopePrefixes }
              : {})
          });
          preTxDiskVerification = {
            specRevisionId: preRevision.id,
            snapshotHash: preRevision.snapshotHash,
            result: verified
          };
        }
      }
    }

    const txResult = await runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Tier 2: Lock feature row FOR UPDATE (serializes concurrent approve/reject/switch operations).
        const { project, feature } = await this.#resolveProjectAndFeatureInTx(
          input.projectId,
          input.featureId,
          tx,
          true
        );

        // Tier 3: Lock target immutable spec_revisions row FOR UPDATE.
        const revisionLookup = await tx.query<{ id: string }>(
          `
        SELECT id
        FROM spec_revisions
        WHERE feature_record_id = $1 AND spec_revision = $2
        FOR UPDATE
        `,
          [feature.id, input.specRevision]
        );
        const revId = revisionLookup.rows[0]?.id;
        if (revId === undefined) {
          throw new WorkflowError(
            "WF_ENTITY_NOT_FOUND",
            `Spec revision "${input.specRevision}" not found for feature "${feature.featureId}".`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              featureRecordId: feature.id,
              specRevision: input.specRevision
            }
          );
        }

        const revision = await this.#repos.specRevisions.getSpecRevisionById(revId, tx);
        if (revision === undefined) {
          throw new WorkflowError(
            "WF_ENTITY_NOT_FOUND",
            `Spec revision "${input.specRevision}" (${revId}) disappeared during transaction.`,
            { projectId: project.id, featureId: feature.featureId, specRevisionId: revId }
          );
        }
        if (revision.projectId !== project.id || revision.featureRecordId !== feature.id) {
          throw new WorkflowError(
            "WF_SPEC_FEATURE_MISMATCH",
            `Spec revision "${revision.specRevision}" does not belong to feature "${feature.featureId}".`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision
            }
          );
        }

        // 3. Verify stored four-artifact integrity and exact snapshot hash.
        const integrity = verifyPersistedSpecRevisionIntegrity(feature, revision, {
          ...(input.allowedScopePrefixes !== undefined
            ? { allowedScopePrefixes: input.allowedScopePrefixes }
            : {}),
          ...(input.deniedScopePrefixes !== undefined
            ? { deniedScopePrefixes: input.deniedScopePrefixes }
            : {})
        });
        if (!integrity.valid) {
          throw new WorkflowError(
            "WF_SPEC_ARTIFACT_INVALID",
            `Cannot approve spec revision "${revision.specRevision}": persisted four-artifact bundle integrity failed: ${integrity.issues.slice(0, 6).join(" | ")}`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision
            }
          );
        }

        if (revision.snapshotHash !== expectedSnapshotHash) {
          throw new WorkflowError(
            "WF_SPEC_HASH_MISMATCH",
            `Snapshot hash mismatch for spec revision "${revision.specRevision}": caller supplied "${expectedSnapshotHash}", authoritative snapshot hash is "${revision.snapshotHash}".`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision,
              expectedSnapshotHash,
              actualSnapshotHash: revision.snapshotHash
            }
          );
        }

        // Revalidate pre-tx filesystem verification matches the locked immutable revision snapshot.
        const diskVerification =
          input.diskArtifacts === undefined
            ? null
            : preTxDiskVerification !== null &&
              preTxDiskVerification.specRevisionId === revision.id &&
              preTxDiskVerification.snapshotHash === revision.snapshotHash
              ? preTxDiskVerification.result
              : (() => {
                throw new WorkflowError(
                  "WF_SPEC_HASH_MISMATCH",
                  `Pre-transaction disk artifact verification did not match locked immutable spec revision "${revision.specRevision}" (${revision.snapshotHash}).`,
                  {
                    projectId: project.id,
                    featureId: feature.featureId,
                    featureRecordId: feature.id,
                    specRevisionId: revision.id,
                    specRevision: revision.specRevision,
                    expectedSnapshotHash,
                    actualSnapshotHash: revision.snapshotHash
                  }
                );
              })();

        // Tier 4a: Lock existing spec_approvals rows in deterministic ID order BEFORE T5..T7.
        await tx.query(
          `
        SELECT id
        FROM spec_approvals
        WHERE spec_revision_id = $1
        ORDER BY id ASC
        FOR SHARE
        `,
          [revision.id]
        );

        // Inspect existing decisions / idempotency collisions on this revision.
        const existingByKeyRes = await tx.query<{
          id: string;
          spec_revision_id: string;
          spec_revision: string;
          snapshot_hash: string;
          decision: SpecApprovalDecision;
          actor: string;
          note: string | null;
        }>(
          `
        SELECT id, spec_revision_id, spec_revision, snapshot_hash, decision, actor, note
        FROM spec_approvals
        WHERE idempotency_key = $1
        `,
          [idempotencyKey]
        );
        const existingByKey = existingByKeyRes.rows[0];
        if (existingByKey !== undefined) {
          const exactReplay =
            existingByKey.spec_revision_id === revision.id &&
            existingByKey.spec_revision === revision.specRevision &&
            existingByKey.snapshot_hash === revision.snapshotHash &&
            existingByKey.decision === "approved" &&
            existingByKey.actor === actor &&
            (existingByKey.note ?? null) === normalizedNote;
          if (exactReplay) {
            if (feature.activeSpecRevisionId === null) {
              throw new WorkflowError(
                "WF_SPEC_CONFLICTING_DECISION",
                `Historical approval for spec revision "${revision.specRevision}" cannot be replayed as active because feature "${feature.featureId}" has no active spec revision (activeSpecRevisionId is null).`,
                {
                  projectId: project.id,
                  featureId: feature.featureId,
                  featureRecordId: feature.id,
                  specRevisionId: revision.id,
                  specRevision: revision.specRevision,
                  decision: "approved",
                  existingDecision: "approved"
                }
              );
            }
            if (feature.activeSpecRevisionId !== revision.id) {
              throw new WorkflowError(
                "WF_SPEC_REVISION_SUPERSEDED",
                `Historical approval for spec revision "${revision.specRevision}" has been superseded by active revision "${feature.activeSpecRevisionId}".`,
                {
                  projectId: project.id,
                  featureId: feature.featureId,
                  featureRecordId: feature.id,
                  specRevisionId: revision.id,
                  specRevision: revision.specRevision,
                  activeSpecRevisionId: feature.activeSpecRevisionId
                }
              );
            }
            const decisions = await this.#repos.specRevisions.listSpecDecisionsByRevision(
              revision.id,
              tx
            );
            const replayRecord = decisions.find((d) => d.id === existingByKey.id)!;
            return {
              decision: "approved" as const,
              governanceStatus: "approved_active" as const,
              productionStarted: false as const,
              productionEligible: true as const,
              idempotentReplay: true,
              project,
              feature,
              revision,
              approval: replayRecord,
              diskVerification,
              invalidation: {
                supersededSpecRevisionId: null,
                supersededSpecRevision: null,
                supersededSnapshotHash: null,
                invalidatedTaskIds: [],
                invalidatedTaskKeys: [],
                preservedCompletedTaskIds: [],
                invalidatedContextCacheEntries: 0,
                invalidatedDependentScopes: []
              },
              auditEvent: null,
              actorAuthBoundary: SPEC_ACTOR_AUTH_BOUNDARY
            };
          }
          throw new WorkflowError(
            "WF_SPEC_CONFLICTING_DECISION",
            `Idempotency key "${idempotencyKey}" already belongs to a different spec governance decision.`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              specRevisionId: revision.id,
              specRevision: revision.specRevision,
              decision: "approved",
              existingDecision: existingByKey.decision
            }
          );
        }

        const existingDecisions = await this.#repos.specRevisions.listSpecDecisionsByRevision(
          revision.id,
          tx
        );
        if (existingDecisions.length > 0) {
          const first = existingDecisions[0]!;
          if (first.decision === "rejected") {
            throw new WorkflowError(
              "WF_SPEC_CONFLICTING_DECISION",
              `Cannot approve spec revision "${revision.specRevision}": revision was already REJECTED by "${first.actor}" at ${first.decidedAt} (reason: ${first.note ?? "none"}). Create a new immutable draft revision to proceed.`,
              {
                projectId: project.id,
                featureId: feature.featureId,
                featureRecordId: feature.id,
                specRevisionId: revision.id,
                specRevision: revision.specRevision,
                decision: "approved",
                existingDecision: "rejected"
              }
            );
          }
          throw new WorkflowError(
            "WF_SPEC_ALREADY_APPROVED",
            `Spec revision "${revision.specRevision}" (${revision.snapshotHash}) was already APPROVED by "${first.actor}" at ${first.decidedAt}.`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision,
              decision: "approved",
              existingDecision: "approved"
            }
          );
        }

        // Tier 4a INSERT: Record immutable human approval strictly at Tier 4a (BEFORE T5..T7).
        // If any Tier 5 active-task or Tier 7 holding-lease check fails below, PostgreSQL rolls back
        // this uncommitted INSERT atomically (Phase 4 Architecture v1.0 Section 12.3).
        const approval = await this.#repos.specRevisions.recordSpecApproval(
          {
            projectId: project.id,
            featureRecordId: feature.id,
            specRevisionId: revision.id,
            expectedSpecRevision: revision.specRevision,
            expectedSnapshotHash: revision.snapshotHash,
            decision: "approved",
            actor,
            note: normalizedNote,
            idempotencyKey,
            manageFeatureState: false
          },
          tx
        );

        // Revision-switch reconciliation guard & dependent-task invalidation for superseded revisions.
        const previousActiveRevisionId =
          feature.activeSpecRevisionId !== null && feature.activeSpecRevisionId !== revision.id
            ? feature.activeSpecRevisionId
            : null;
        const previousActiveRevision =
          previousActiveRevisionId !== null
            ? await this.#repos.specRevisions.getSpecRevisionById(previousActiveRevisionId, tx)
            : undefined;

        // Tier 5: Lock all tasks belonging to OTHER revisions of this feature in deterministic ID order.
        const priorTaskRows = await tx.query<{
          id: string;
          task_key: string;
          spec_revision_id: string;
          current_state: TaskState;
        }>(
          `
        SELECT id, task_key, spec_revision_id, current_state
        FROM tasks
        WHERE feature_record_id = $1 AND spec_revision_id <> $2
        ORDER BY id ASC
        FOR UPDATE
        `,
          [feature.id, revision.id]
        );

        const inFlightPriorTasks = priorTaskRows.rows.filter(
          (t) => t.current_state === "Running" || t.current_state === "Static Check"
        );

        const priorTaskIds = priorTaskRows.rows.map((t) => t.id);

        // Tier 6: Lock prior task_runs and task_attempts in deterministic ID order BEFORE Tier 7.
        if (priorTaskIds.length > 0) {
          await tx.query(
            `
          SELECT id
          FROM task_runs
          WHERE task_id = ANY($1::uuid[])
          ORDER BY id ASC
          FOR UPDATE
          `,
            [priorTaskIds]
          );
          await tx.query(
            `
          SELECT id
          FROM task_attempts
          WHERE task_id = ANY($1::uuid[])
          ORDER BY id ASC
          FOR UPDATE
          `,
            [priorTaskIds]
          );
        }

        // Tier 7: Lock holding prior resource_leases in deterministic ID order (FOR SHARE).
        const holdingPriorLeasesRes =
          priorTaskIds.length > 0
            ? await tx.query<{ id: string; slot_id: string; task_id: string; status: string }>(
              `
              SELECT id, slot_id, task_id, status
              FROM resource_leases
              WHERE project_id = $1
                AND status IN ('active', 'recovery_blocked')
                AND task_id = ANY($2::uuid[])
              ORDER BY id ASC
              FOR SHARE
              `,
              [project.id, priorTaskIds]
            )
            : { rows: [] as readonly { id: string; slot_id: string; task_id: string; status: string }[] };

        if (inFlightPriorTasks.length > 0 || holdingPriorLeasesRes.rows.length > 0) {
          const taskSummary = inFlightPriorTasks
            .map((t) => `${t.task_key}(${t.current_state})`)
            .join(", ");
          const leaseSummary = holdingPriorLeasesRes.rows
            .map((l) => `${l.slot_id}:${l.status}(${l.id})`)
            .join(", ");
          throw new WorkflowError(
            "WF_SPEC_ACTIVE_TASKS_BLOCKING_SWITCH",
            `Cannot approve and activate spec revision "${revision.specRevision}" while prior revision has active in-flight tasks [${taskSummary || "none"}] or holding worktree/Unity leases [${leaseSummary || "none"}]. Finish or safely reconcile/block active work and release leases first; running Unity worktrees will not be mutated.`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision,
              ...(previousActiveRevisionId !== null
                ? { activeSpecRevisionId: previousActiveRevisionId }
                : {}),
              blockingTaskIds: inFlightPriorTasks.map((t) => t.id),
              blockingLeaseIds: holdingPriorLeasesRes.rows.map((l) => l.id)
            }
          );
        }

        const invalidatedTaskIds: string[] = [];
        const invalidatedTaskKeys: string[] = [];
        const preservedCompletedTaskIds: string[] = [];
        const pendingInvalidationAudits: Array<{
          readonly taskId: string;
          readonly specRevisionId: string;
          readonly previousState: TaskState;
        }> = [];

        // Updates on already-locked Tier 5 (tasks) and Tier 6 (task_runs, task_attempts) rows.
        for (const priorTask of priorTaskRows.rows) {
          if (priorTask.current_state === "Completed") {
            preservedCompletedTaskIds.push(priorTask.id);
            continue;
          }
          if (
            priorTask.current_state === "Ready" ||
            priorTask.current_state === "Failed" ||
            priorTask.current_state === "Human Review"
          ) {
            await tx.query(
              `
            UPDATE tasks
            SET current_state = 'Blocked', updated_at = NOW()
            WHERE id = $1
            `,
              [priorTask.id]
            );
            await tx.query(
              `
            UPDATE task_runs
            SET status = 'blocked', finished_at = COALESCE(finished_at, NOW()), updated_at = NOW()
            WHERE task_id = $1 AND status IN ('ready', 'failed', 'human_review')
            `,
              [priorTask.id]
            );
            await tx.query(
              `
            UPDATE task_attempts
            SET state = 'Blocked', finished_at = COALESCE(finished_at, NOW()), updated_at = NOW()
            WHERE task_id = $1 AND state = 'Ready'
            `,
              [priorTask.id]
            );
            pendingInvalidationAudits.push({
              taskId: priorTask.id,
              specRevisionId: priorTask.spec_revision_id,
              previousState: priorTask.current_state
            });
            invalidatedTaskIds.push(priorTask.id);
            invalidatedTaskKeys.push(priorTask.task_key);
          }
        }

        // Activate this approved revision on the already-locked Tier 2 features row (atomic switch).
        await tx.query(
          `
        UPDATE features
        SET
          active_spec_revision_id = $1,
          status = 'spec_approved',
          updated_at = NOW()
        WHERE id = $2
        `,
          [revision.id, feature.id]
        );
        const updatedFeature = (await this.#repos.projects.getFeatureById(feature.id, tx)) ?? {
          ...feature,
          activeSpecRevisionId: revision.id,
          status: "spec_approved" as const
        };

        // Tier 9: Append immutable invalidation & approval audit_events strictly last.
        for (const entry of pendingInvalidationAudits) {
          await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: project.id,
              featureRecordId: feature.id,
              specRevisionId: entry.specRevisionId,
              taskId: entry.taskId,
              eventType: "task.invalidated_by_spec_revision",
              actor,
              payload: {
                previous_state: entry.previousState,
                new_state: "Blocked",
                superseded_spec_revision_id: entry.specRevisionId,
                superseded_by_spec_revision_id: revision.id,
                superseded_by_spec_revision: revision.specRevision,
                superseded_by_snapshot_hash: revision.snapshotHash
              }
            },
            tx
          );
        }

        const invalidatedDependentScopes: readonly RevisionDependentCacheScope[] =
          previousActiveRevisionId !== null || invalidatedTaskIds.length > 0
            ? [...REVISION_DEPENDENT_CACHE_SCOPES]
            : [];

        const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: project.id,
            featureRecordId: feature.id,
            specRevisionId: revision.id,
            eventType: "spec_revision.governance_approved",
            actor,
            payload: {
              approval_id: approval.id,
              feature_id: feature.featureId,
              spec_revision: revision.specRevision,
              snapshot_hash: revision.snapshotHash,
              gdd_sha256: revision.gddSha256,
              tech_spec_sha256: revision.techSpecSha256,
              asset_manifest_sha256: revision.assetManifestSha256,
              tasks_json_sha256: revision.tasksJsonSha256,
              note: normalizedNote,
              disk_verified: diskVerification !== null,
              superseded_spec_revision_id: previousActiveRevisionId,
              superseded_spec_revision: previousActiveRevision?.specRevision ?? null,
              superseded_snapshot_hash: previousActiveRevision?.snapshotHash ?? null,
              invalidated_task_ids: invalidatedTaskIds,
              preserved_completed_task_ids: preservedCompletedTaskIds,
              invalidated_dependent_scopes: invalidatedDependentScopes,
              production_started: false,
              actor_auth_boundary: SPEC_ACTOR_AUTH_BOUNDARY
            }
          },
          tx
        );

        return {
          decision: "approved" as const,
          governanceStatus: "approved_active" as const,
          productionStarted: false as const,
          productionEligible: true as const,
          idempotentReplay: false,
          project,
          feature: updatedFeature,
          revision,
          approval,
          diskVerification,
          invalidation: {
            supersededSpecRevisionId: previousActiveRevisionId,
            supersededSpecRevision: previousActiveRevision?.specRevision ?? null,
            supersededSnapshotHash: previousActiveRevision?.snapshotHash ?? null,
            invalidatedTaskIds,
            invalidatedTaskKeys,
            preservedCompletedTaskIds,
            invalidatedContextCacheEntries: 0,
            invalidatedDependentScopes
          },
          auditEvent,
          actorAuthBoundary: SPEC_ACTOR_AUTH_BOUNDARY
        };
      },
      { operation: "approveSpecRevision", retryOnLockFailure: true }
    );

    // 9. Invalidate in-process P0-09 context cache for superseded revision after DB commit.
    if (
      !txResult.idempotentReplay &&
      input.contextIndexer !== undefined &&
      txResult.invalidation.supersededSpecRevisionId !== null
    ) {
      const removed = input.contextIndexer.invalidateBySpecRevision(
        txResult.invalidation.supersededSpecRevisionId
      );
      return {
        ...txResult,
        invalidation: {
          ...txResult.invalidation,
          invalidatedContextCacheEntries: removed
        }
      };
    }

    return txResult;
  }

  /**
   * Atomically rejects an exact immutable spec revision snapshot (human-only, 0 LLM tokens).
   * - Requires a non-empty rejection reason.
   * - Verifies project/feature ownership, exact snapshot hash, and optional disk artifacts.
   * - Rejects AI/system actors, already-approved revisions, and duplicate rejections.
   * - Persists an immutable `spec_approvals` row (`decision="rejected"`, `note=reason`) and
   *   blocks production on this revision without starting any LLM rework session.
   */
  public async rejectSpecRevision(
    input: RejectSpecRevisionInput
  ): Promise<RejectSpecRevisionResult> {
    const actor = assertHumanReviewActor(input.actor);
    assertImmutableRevisionValue(input.specRevision);
    const expectedSnapshotHash = assertValidSnapshotHashFormat(input.expectedSnapshotHash, {
      specRevision: input.specRevision
    });

    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new WorkflowError(
        "WF_SPEC_REJECTION_REASON_REQUIRED",
        "Spec revision rejection requires a non-empty --reason explaining what must be revised.",
        {
          projectId: input.projectId,
          featureId: input.featureId,
          specRevision: input.specRevision
        }
      );
    }

    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "idempotencyKey must be non-empty.");
    }

    return this.#db.withTransaction(async (tx) => {
      // 1. Lock feature row FOR UPDATE, then spec_revisions row FOR UPDATE.
      const { project, feature } = await this.#resolveProjectAndFeatureInTx(
        input.projectId,
        input.featureId,
        tx,
        true
      );

      const revisionLookup = await tx.query<{ id: string }>(
        `
        SELECT id
        FROM spec_revisions
        WHERE feature_record_id = $1 AND spec_revision = $2
        FOR UPDATE
        `,
        [feature.id, input.specRevision]
      );
      const revId = revisionLookup.rows[0]?.id;
      if (revId === undefined) {
        throw new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Spec revision "${input.specRevision}" not found for feature "${feature.featureId}".`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            featureRecordId: feature.id,
            specRevision: input.specRevision
          }
        );
      }

      const revision = await this.#repos.specRevisions.getSpecRevisionById(revId, tx);
      if (revision === undefined) {
        throw new WorkflowError(
          "WF_ENTITY_NOT_FOUND",
          `Spec revision "${input.specRevision}" (${revId}) disappeared during transaction.`,
          { projectId: project.id, featureId: feature.featureId, specRevisionId: revId }
        );
      }
      if (revision.projectId !== project.id || revision.featureRecordId !== feature.id) {
        throw new WorkflowError(
          "WF_SPEC_FEATURE_MISMATCH",
          `Spec revision "${revision.specRevision}" does not belong to feature "${feature.featureId}".`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            featureRecordId: feature.id,
            specRevisionId: revision.id,
            specRevision: revision.specRevision
          }
        );
      }

      if (revision.snapshotHash !== expectedSnapshotHash) {
        throw new WorkflowError(
          "WF_SPEC_HASH_MISMATCH",
          `Snapshot hash mismatch for spec revision "${revision.specRevision}": caller supplied "${expectedSnapshotHash}", authoritative snapshot hash is "${revision.snapshotHash}".`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            featureRecordId: feature.id,
            specRevisionId: revision.id,
            specRevision: revision.specRevision,
            expectedSnapshotHash,
            actualSnapshotHash: revision.snapshotHash
          }
        );
      }

      const diskVerification =
        input.diskArtifacts !== undefined
          ? verifyDiskSpecArtifactsAgainstRevision({
            paths: input.diskArtifacts,
            featureId: feature.featureId,
            reviewGateMode: feature.reviewGateMode,
            revision,
            ...(input.allowedScopePrefixes !== undefined
              ? { allowedScopePrefixes: input.allowedScopePrefixes }
              : {}),
            ...(input.deniedScopePrefixes !== undefined
              ? { deniedScopePrefixes: input.deniedScopePrefixes }
              : {})
          })
          : null;

      // 2. Check idempotency key and existing decisions on this revision.
      const existingByKeyRes = await tx.query<{
        id: string;
        spec_revision_id: string;
        spec_revision: string;
        snapshot_hash: string;
        decision: SpecApprovalDecision;
        actor: string;
        note: string | null;
      }>(
        `
        SELECT id, spec_revision_id, spec_revision, snapshot_hash, decision, actor, note
        FROM spec_approvals
        WHERE idempotency_key = $1
        `,
        [idempotencyKey]
      );
      const existingByKey = existingByKeyRes.rows[0];
      if (existingByKey !== undefined) {
        const exactReplay =
          existingByKey.spec_revision_id === revision.id &&
          existingByKey.spec_revision === revision.specRevision &&
          existingByKey.snapshot_hash === revision.snapshotHash &&
          existingByKey.decision === "rejected" &&
          existingByKey.actor === actor &&
          (existingByKey.note ?? null) === reason;
        if (exactReplay) {
          const decisions = await this.#repos.specRevisions.listSpecDecisionsByRevision(
            revision.id,
            tx
          );
          const replayRecord = decisions.find((d) => d.id === existingByKey.id)!;
          return {
            decision: "rejected" as const,
            governanceStatus: "rejected" as const,
            productionBlocked: true as const,
            llmReworkStarted: false as const,
            idempotentReplay: true,
            project,
            feature,
            revision,
            rejection: replayRecord,
            diskVerification,
            auditEvent: null,
            nextRequiredStep: `Revision "${revision.specRevision}" is permanently rejected. Generate or import a new immutable draft spec revision for feature "${feature.featureId}" and inspect/approve it before production.`,
            actorAuthBoundary: SPEC_ACTOR_AUTH_BOUNDARY
          };
        }
        throw new WorkflowError(
          "WF_SPEC_CONFLICTING_DECISION",
          `Idempotency key "${idempotencyKey}" already belongs to a different spec governance decision.`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            specRevisionId: revision.id,
            specRevision: revision.specRevision,
            decision: "rejected",
            existingDecision: existingByKey.decision
          }
        );
      }

      const existingDecisions = await this.#repos.specRevisions.listSpecDecisionsByRevision(
        revision.id,
        tx
      );
      if (existingDecisions.length > 0) {
        const first = existingDecisions[0]!;
        if (first.decision === "approved") {
          throw new WorkflowError(
            "WF_SPEC_CONFLICTING_DECISION",
            `Cannot reject spec revision "${revision.specRevision}": revision was already APPROVED by "${first.actor}" at ${first.decidedAt}. Immutable approved revisions cannot be overwritten; create and approve a new immutable spec revision to supersede it.`,
            {
              projectId: project.id,
              featureId: feature.featureId,
              featureRecordId: feature.id,
              specRevisionId: revision.id,
              specRevision: revision.specRevision,
              decision: "rejected",
              existingDecision: "approved"
            }
          );
        }
        throw new WorkflowError(
          "WF_SPEC_ALREADY_REJECTED",
          `Spec revision "${revision.specRevision}" (${revision.snapshotHash}) was already REJECTED by "${first.actor}" at ${first.decidedAt} (reason: ${first.note ?? "none"}).`,
          {
            projectId: project.id,
            featureId: feature.featureId,
            featureRecordId: feature.id,
            specRevisionId: revision.id,
            specRevision: revision.specRevision,
            decision: "rejected",
            existingDecision: "rejected"
          }
        );
      }

      // 3. Persist immutable rejection decision (never deletes revision or starts LLM rework).
      const rejection = await this.#repos.specRevisions.recordSpecApproval(
        {
          projectId: project.id,
          featureRecordId: feature.id,
          specRevisionId: revision.id,
          expectedSpecRevision: revision.specRevision,
          expectedSnapshotHash: revision.snapshotHash,
          decision: "rejected",
          actor,
          note: reason,
          idempotencyKey,
          manageFeatureState: false
        },
        tx
      );

      // 4. Mark feature blocked ONLY if no other active approved revision exists.
      let updatedFeature = feature;
      if (feature.activeSpecRevisionId === null && feature.status === "spec_pending") {
        await tx.query(
          `
          UPDATE features
          SET status = 'blocked', updated_at = NOW()
          WHERE id = $1
          `,
          [feature.id]
        );
        updatedFeature = (await this.#repos.projects.getFeatureById(feature.id, tx)) ?? {
          ...feature,
          status: "blocked"
        };
      }

      const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: project.id,
          featureRecordId: feature.id,
          specRevisionId: revision.id,
          eventType: "spec_revision.governance_rejected",
          actor,
          payload: {
            rejection_id: rejection.id,
            feature_id: feature.featureId,
            spec_revision: revision.specRevision,
            snapshot_hash: revision.snapshotHash,
            reason,
            disk_verified: diskVerification !== null,
            production_blocked: true,
            llm_rework_started: false,
            active_spec_revision_preserved: feature.activeSpecRevisionId,
            actor_auth_boundary: SPEC_ACTOR_AUTH_BOUNDARY
          }
        },
        tx
      );

      return {
        decision: "rejected" as const,
        governanceStatus: "rejected" as const,
        productionBlocked: true as const,
        llmReworkStarted: false as const,
        idempotentReplay: false,
        project,
        feature: updatedFeature,
        revision,
        rejection,
        diskVerification,
        auditEvent,
        nextRequiredStep: `Revision "${revision.specRevision}" is permanently rejected and production is blocked. Generate or import a new immutable draft spec revision for feature "${feature.featureId}" and approve it before production.`,
        actorAuthBoundary: SPEC_ACTOR_AUTH_BOUNDARY
      };
    });
  }
}
