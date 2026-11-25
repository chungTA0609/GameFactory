import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync
} from "node:fs";
import { extname } from "node:path";
import { assertNoSecretsInPromptPayload } from "../config/secrets.js";
import {
  canonicalizeWorktreeRoot,
  inspectPathInCanonicalWorktree,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS,
  MANDATORY_SECRET_DIRECTORY_SEGMENTS,
  normalizeUnityProjectRootPrefix,
  projectUnityScopePatternToRepositoryScope,
  validateConcreteRelativePath
} from "../guardrails/index.js";
import {
  evaluateEffectiveSourceLineage,
  type LineageAttemptSnapshot,
  type LineageTaskSnapshot
} from "../workflow/source-baseline.js";
import { extractInterfaceSignatures } from "./csharp-signatures.js";
import { ContextError } from "./errors.js";
import {
  UPSTREAM_CONTEXT_SCHEMA_VERSION,
  type BuildUpstreamContextRequest,
  type UpstreamContextDiagnostic,
  type UpstreamContextFileEntry,
  type UpstreamTaskContextEntry,
  type UpstreamTaskContextPacket
} from "./types.js";

const ALLOWED_UPSTREAM_SIGNATURE_EXTENSIONS = new Set([
  ".cs",
  ".asmdef",
  ".asmref",
  ".shader",
  ".compute",
  ".hlsl",
  ".cginc",
  ".uss",
  ".uxml"
]);

const MAX_UPSTREAM_SOURCE_FILE_BYTES = 256 * 1024;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SECRET_FILENAME_PATTERN =
  /(?:^\.env(?:\..+)?$|secret|credential|keystore|\.p12$|\.pfx$|\.jks$|\.pem$|\.key$|id_rsa|id_ed25519)/i;

function sha256Buffer(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function getFilePathsForTask(
  source: BuildUpstreamContextRequest["upstreamFilePathsByTaskId"],
  taskId: string
): readonly string[] {
  if (source instanceof Map) {
    return source.get(taskId) ?? [];
  }
  const record = source as Readonly<Record<string, readonly string[] | undefined>>;
  return record[taskId] ?? [];
}

function getExpectedFileHash(
  source: BuildUpstreamContextRequest["expectedFileHashes"],
  normalizedPath: string
): string | undefined {
  if (source === undefined) {
    return undefined;
  }
  if (source instanceof Map) {
    return source.get(normalizedPath);
  }
  const record = source as Readonly<Record<string, string | undefined>>;
  return record[normalizedPath];
}

function isForbiddenPathSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS.has(lower) ||
    MANDATORY_SECRET_DIRECTORY_SEGMENTS.has(lower) ||
    lower.startsWith(".env") ||
    SECRET_FILENAME_PATTERN.test(segment)
  );
}

function readVerifiedRegularUpstreamFile(
  canonicalAbsPath: string,
  normalizedPath: string,
  specRevisionId: string
): Buffer {
  let preStat;
  try {
    preStat = lstatSync(canonicalAbsPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ContextError(
      "CTX_UPSTREAM_CONTEXT_INVALID",
      `Failed to stat upstream context file "${normalizedPath}": ${detail}`,
      { specRevisionId, path: normalizedPath }
    );
  }

  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new ContextError(
      "CTX_SCOPE_VIOLATION",
      `Refused upstream context file "${normalizedPath}": target is a symbolic link or non-regular file.`,
      { specRevisionId, path: normalizedPath }
    );
  }

  if (preStat.size > MAX_UPSTREAM_SOURCE_FILE_BYTES) {
    throw new ContextError(
      "CTX_UPSTREAM_CONTEXT_INVALID",
      `Upstream context file "${normalizedPath}" exceeds maximum readable size (${preStat.size} > ${MAX_UPSTREAM_SOURCE_FILE_BYTES} bytes).`,
      { specRevisionId, path: normalizedPath }
    );
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0);

  let fd: number | undefined;
  try {
    fd = openSync(canonicalAbsPath, openFlags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new ContextError(
        "CTX_SCOPE_VIOLATION",
        `Refused upstream context file "${normalizedPath}": opened descriptor is not a regular file.`,
        { specRevisionId, path: normalizedPath }
      );
    }
    if (fdStat.size > MAX_UPSTREAM_SOURCE_FILE_BYTES) {
      throw new ContextError(
        "CTX_UPSTREAM_CONTEXT_INVALID",
        `Upstream context file "${normalizedPath}" exceeds maximum readable size.`,
        { specRevisionId, path: normalizedPath }
      );
    }
    const bytes = readFileSync(fd);
    if (bytes.includes(0)) {
      throw new ContextError(
        "CTX_UPSTREAM_CONTEXT_INVALID",
        `Refused binary upstream file "${normalizedPath}" containing NUL bytes.`,
        { specRevisionId, path: normalizedPath }
      );
    }
    return bytes;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function selectLatestAuthoritativeAttempt(
  taskId: string,
  specRevisionId: string,
  attempts: readonly LineageAttemptSnapshot[]
): LineageAttemptSnapshot | undefined {
  const candidates = attempts
    .filter((a) => a.taskId === taskId && a.specRevisionId === specRevisionId)
    .sort((a, b) => b.attemptNumber - a.attemptNumber);
  return candidates[0];
}

function isUpstreamAttemptStateEligible(
  task: LineageTaskSnapshot,
  attempt: LineageAttemptSnapshot,
  reviewGateMode: "per_task" | "milestone_only"
): { readonly eligible: boolean; readonly reason: string } {
  if (
    attempt.rejectedByHuman === true ||
    attempt.invalidatedByUpstreamRework === true ||
    attempt.supersededByRevision === true
  ) {
    return {
      eligible: false,
      reason: `Upstream attempt "${attempt.id}" (${task.taskKey}) is permanently rejected, invalidated, or superseded.`
    };
  }
  if (attempt.commitSha === null || attempt.commitSha.trim().length === 0) {
    return {
      eligible: false,
      reason: `Upstream attempt "${attempt.id}" (${task.taskKey}) has no committed Git SHA.`
    };
  }
  if (task.staticCheckStatus !== "pass" || (attempt.staticCheckStatus !== undefined && attempt.staticCheckStatus !== "pass")) {
    return {
      eligible: false,
      reason: `Upstream task "${task.taskKey}" has not passed Static Check (staticCheckStatus=${String(task.staticCheckStatus)}).`
    };
  }
  if (reviewGateMode === "per_task") {
    if (task.currentState !== "Completed") {
      return {
        eligible: false,
        reason: `Under review_gate_mode="per_task", upstream task "${task.taskKey}" must be in state "Completed" (found "${task.currentState}").`
      };
    }
    return { eligible: true, reason: "Completed under per_task." };
  }
  if (task.isMilestone || task.isEndOfFeature) {
    if (task.currentState !== "Completed") {
      return {
        eligible: false,
        reason: `Milestone/end-of-feature upstream task "${task.taskKey}" must be "Completed" (found "${task.currentState}").`
      };
    }
    return { eligible: true, reason: "Completed milestone under milestone_only." };
  }
  if (task.currentState !== "Completed" && task.currentState !== "Human Review") {
    return {
      eligible: false,
      reason: `Upstream task "${task.taskKey}" must be in "Human Review" or "Completed" under milestone_only (found "${task.currentState}").`
    };
  }
  return { eligible: true, reason: `Eligible (${task.currentState}) under milestone_only.` };
}

function finalizeUpstreamContextPacket(params: {
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly baselineId: string;
  readonly baselineVerdict: "VERIFIED_CLEAN_BASELINE" | "VERIFIED_REMEDIATED_BASELINE";
  readonly maxUpstreamContextBytes: number;
  readonly truncated: boolean;
  readonly omittedTaskIds: readonly string[];
  readonly omittedFilePaths: readonly string[];
  readonly entries: readonly UpstreamTaskContextEntry[];
  readonly diagnostics: readonly UpstreamContextDiagnostic[];
}): UpstreamTaskContextPacket {
  const withoutHashes = {
    schemaVersion: UPSTREAM_CONTEXT_SCHEMA_VERSION,
    readOnly: true as const,
    specRevisionId: params.specRevisionId,
    specRevision: params.specRevision,
    baselineId: params.baselineId,
    baselineVerdict: params.baselineVerdict,
    maxUpstreamContextBytes: params.maxUpstreamContextBytes,
    truncated: params.truncated,
    omittedTaskIds: params.omittedTaskIds,
    omittedFilePaths: params.omittedFilePaths,
    entries: params.entries,
    diagnostics: params.diagnostics
  };
  const aggregateHash = sha256Json(withoutHashes);

  // Measure actual UTF-8 serialized byte length including serializedByteLength & aggregateHash!
  const draft: UpstreamTaskContextPacket = {
    ...withoutHashes,
    serializedByteLength: 0,
    aggregateHash
  };
  const pass1Len = Buffer.byteLength(JSON.stringify(draft), "utf8");
  const pass2Draft: UpstreamTaskContextPacket = {
    ...draft,
    serializedByteLength: pass1Len
  };
  const finalLen = Buffer.byteLength(JSON.stringify(pass2Draft), "utf8");
  return {
    ...pass2Draft,
    serializedByteLength: finalLen
  };
}

export interface BuildVerifiedUpstreamContextInput {
  readonly worktreePath: string;
  readonly targetTaskId: string;
  readonly targetTaskKey: string;
  readonly targetSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly unityProjectRelativePath?: string;
  readonly knownSecrets?: readonly string[];
  readonly request: BuildUpstreamContextRequest;
}

/**
 * Builds a bounded, hash-verified, strictly READ-ONLY `UpstreamTaskContextPacket` (`P4-T08`,
 * `P4-DEC-001 Option B`) backed by `P4-T05` `evaluateEffectiveSourceLineage()`.
 *
 * Security & correctness invariants:
 * - Zero LLM calls, zero code execution/compilation.
 * - Fails closed on missing/invalid `maxUpstreamContextBytes`, missing/quarantined baseline,
 *   superseded revision, tampered file SHA-256, unsafe/symlink paths, or secret leaks.
 * - Excludes `.unity`, `.prefab`, `.meta` YAML files and secret-bearing files/directories.
 * - Never merges upstream paths into writable `allowedPaths`.
 * - Enforces actual serialized UTF-8 byte length `<= maxUpstreamContextBytes` with zero
 *   partial or malformed signature records.
 */
export async function buildVerifiedUpstreamContext(
  input: BuildVerifiedUpstreamContextInput
): Promise<UpstreamTaskContextPacket> {
  const { request } = input;

  // 1. Fail closed on missing or invalid maxUpstreamContextBytes (never fall back to unlimited!).
  if (
    typeof request.maxUpstreamContextBytes !== "number" ||
    !Number.isInteger(request.maxUpstreamContextBytes) ||
    request.maxUpstreamContextBytes <= 0
  ) {
    throw new ContextError(
      "CTX_UPSTREAM_CONTEXT_INVALID",
      `maxUpstreamContextBytes must be a positive integer (received ${String(request.maxUpstreamContextBytes)}); failing closed without unlimited fallback.`,
      { taskId: input.targetTaskId, taskKey: input.targetTaskKey, specRevisionId: input.targetSpecRevisionId }
    );
  }

  // 2. Verify active project, feature, and immutable spec revision identity (reject superseded!).
  if (
    request.feature.projectId !== request.revision.projectId ||
    request.feature.id !== request.revision.featureRecordId ||
    request.revision.id !== input.targetSpecRevisionId ||
    request.revision.specRevision !== input.expectedSpecRevision ||
    request.revision.snapshotHash !== input.expectedSnapshotHash
  ) {
    throw new ContextError(
      "CTX_UPSTREAM_BASELINE_INVALID",
      `Upstream context revision identity mismatch for "${input.targetTaskKey}" (expected revision "${input.expectedSpecRevision}" / "${input.targetSpecRevisionId}").`,
      { taskId: input.targetTaskId, taskKey: input.targetTaskKey, specRevisionId: input.targetSpecRevisionId }
    );
  }

  if (
    request.feature.activeSpecRevisionId === null ||
    request.feature.activeSpecRevisionId !== request.revision.id
  ) {
    throw new ContextError(
      "CTX_UPSTREAM_BASELINE_INVALID",
      `Spec revision "${request.revision.specRevision}" (${request.revision.id}) is superseded or inactive (active="${request.feature.activeSpecRevisionId ?? "none"}"); refusing upstream context.`,
      {
        taskId: input.targetTaskId,
        taskKey: input.targetTaskKey,
        specRevisionId: input.targetSpecRevisionId,
        baselineVerdict: "STALE_SUPERSEDED_REVISION"
      }
    );
  }

  // 3. Require verified, non-quarantined A2 source baseline (fail closed on missing or quarantined!).
  if (request.baseline === null) {
    throw new ContextError(
      "CTX_UPSTREAM_BASELINE_INVALID",
      `Active spec revision "${request.revision.specRevision}" lacks an accepted human-verified source baseline in spec_revision_source_baselines (UNVERIFIED_BASELINE).`,
      {
        taskId: input.targetTaskId,
        taskKey: input.targetTaskKey,
        specRevisionId: input.targetSpecRevisionId,
        baselineVerdict: "UNVERIFIED_BASELINE"
      }
    );
  }

  if (request.quarantineEvents.length > 0) {
    throw new ContextError(
      "CTX_UPSTREAM_BASELINE_INVALID",
      `Active spec revision "${request.revision.specRevision}" source baseline "${request.baseline.id}" is quarantined (INVALIDATED_BASELINE); refusing upstream context.`,
      {
        taskId: input.targetTaskId,
        taskKey: input.targetTaskKey,
        specRevisionId: input.targetSpecRevisionId,
        baselineVerdict: "INVALIDATED_BASELINE"
      }
    );
  }

  if (
    request.baseline.projectId !== request.feature.projectId ||
    request.baseline.featureRecordId !== request.feature.id ||
    request.baseline.specRevisionId !== request.revision.id ||
    request.baseline.snapshotHash !== request.revision.snapshotHash
  ) {
    throw new ContextError(
      "CTX_UPSTREAM_BASELINE_INVALID",
      `Source baseline "${request.baseline.id}" does not match active revision "${request.revision.specRevision}" identity.`,
      {
        taskId: input.targetTaskId,
        taskKey: input.targetTaskKey,
        specRevisionId: input.targetSpecRevisionId,
        baselineVerdict: "SOURCE_IDENTITY_MISMATCH"
      }
    );
  }

  // Validate optional read_only_scope against ADR-08 (.unity/.prefab/.meta forbidden, no traversal)
  const effectiveUnityPrefix = normalizeUnityProjectRootPrefix(input.unityProjectRelativePath);
  if (request.readOnlyScope !== undefined) {
    for (const rawRoPath of request.readOnlyScope) {
      const lexical = validateConcreteRelativePath(rawRoPath);
      if (lexical.normalized === null) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Invalid read_only_scope path "${rawRoPath}": ${lexical.violations.map((v) => v.message).join("; ")}`,
          { taskId: input.targetTaskId, specRevisionId: input.targetSpecRevisionId, path: rawRoPath }
        );
      }
      if (isUnitySerializedYamlPath(lexical.normalized) || isUnityMetaPath(lexical.normalized)) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `ADR-08 violation: read_only_scope forbids Unity serialized YAML / .meta file "${rawRoPath}".`,
          { taskId: input.targetTaskId, specRevisionId: input.targetSpecRevisionId, path: rawRoPath }
        );
      }
      for (const seg of lexical.normalized.split("/")) {
        if (isForbiddenPathSegment(seg)) {
          throw new ContextError(
            "CTX_SCOPE_VIOLATION",
            `read_only_scope path "${rawRoPath}" references forbidden directory or secret file "${seg}".`,
            { taskId: input.targetTaskId, specRevisionId: input.targetSpecRevisionId, path: rawRoPath }
          );
        }
      }
    }
  }

  // 4. Validate direct DAG upstream selection.
  const directUpstreamSet = new Set(request.directUpstreamTaskIds);
  if (directUpstreamSet.has(input.targetTaskId)) {
    throw new ContextError(
      "CTX_UPSTREAM_CONTEXT_INVALID",
      `Task "${input.targetTaskKey}" cannot declare itself as an upstream context source.`,
      { taskId: input.targetTaskId, taskKey: input.targetTaskKey, specRevisionId: input.targetSpecRevisionId }
    );
  }

  const selectedUpstreamIds =
    request.requestedContextFromTaskIds !== undefined
      ? [...new Set(request.requestedContextFromTaskIds)]
      : [...new Set(request.directUpstreamTaskIds)];

  for (const requestedId of selectedUpstreamIds) {
    if (requestedId === input.targetTaskId || !directUpstreamSet.has(requestedId)) {
      throw new ContextError(
        "CTX_UPSTREAM_CONTEXT_INVALID",
        `Requested upstream context task "${requestedId}" is not a verified direct DAG upstream of "${input.targetTaskKey}".`,
        {
          taskId: input.targetTaskId,
          taskKey: input.targetTaskKey,
          specRevisionId: input.targetSpecRevisionId,
          upstreamTaskId: requestedId
        }
      );
    }
  }

  const baselineVerdict: "VERIFIED_CLEAN_BASELINE" | "VERIFIED_REMEDIATED_BASELINE" =
    request.baseline.verificationMethod === "verified_remediation_commit"
      ? "VERIFIED_REMEDIATED_BASELINE"
      : "VERIFIED_CLEAN_BASELINE";

  if (selectedUpstreamIds.length === 0) {
    const emptyPacket = finalizeUpstreamContextPacket({
      specRevisionId: request.revision.id,
      specRevision: request.revision.specRevision,
      baselineId: request.baseline.id,
      baselineVerdict,
      maxUpstreamContextBytes: request.maxUpstreamContextBytes,
      truncated: false,
      omittedTaskIds: [],
      omittedFilePaths: [],
      entries: [],
      diagnostics: []
    });
    if (emptyPacket.serializedByteLength > request.maxUpstreamContextBytes) {
      throw new ContextError(
        "CTX_UPSTREAM_CONTEXT_INVALID",
        `maxUpstreamContextBytes (${request.maxUpstreamContextBytes}) is smaller than the minimum upstream context envelope (${emptyPacket.serializedByteLength} bytes).`,
        { taskId: input.targetTaskId, specRevisionId: input.targetSpecRevisionId }
      );
    }
    return emptyPacket;
  }

  // Canonicalize worktree root before reading any upstream file.
  const rootCheck = canonicalizeWorktreeRoot(input.worktreePath);
  if (!rootCheck.ok) {
    throw new ContextError("CTX_SCOPE_VIOLATION", rootCheck.reason, {
      taskId: input.targetTaskId,
      specRevisionId: input.targetSpecRevisionId
    });
  }
  const canonicalRoot = rootCheck.canonicalRoot;

  const tasksById = new Map(request.tasks.map((t) => [t.id, t]));
  const onIneligible = request.onIneligibleUpstream ?? "fail_closed";
  const diagnostics: UpstreamContextDiagnostic[] = [];
  const eligibleEntries: UpstreamTaskContextEntry[] = [];

  // Deterministic ordering by (taskKey ASC, taskId ASC)
  const orderedUpstreamIds = [...selectedUpstreamIds].sort((a, b) => {
    const ka = tasksById.get(a)?.taskKey ?? a;
    const kb = tasksById.get(b)?.taskKey ?? b;
    const cmp = ka.localeCompare(kb);
    return cmp !== 0 ? cmp : a.localeCompare(b);
  });

  for (const upstreamId of orderedUpstreamIds) {
    const upstreamTask = tasksById.get(upstreamId);
    if (upstreamTask === undefined || upstreamTask.specRevisionId !== request.revision.id) {
      const msg = `Direct upstream task "${upstreamId}" was not found on active revision "${request.revision.specRevision}".`;
      if (onIneligible === "omit_with_diagnostic") {
        diagnostics.push({
          taskId: upstreamId,
          taskKey: upstreamTask?.taskKey ?? upstreamId,
          code: "MISSING_SOURCE_EVIDENCE",
          message: msg
        });
        continue;
      }
      throw new ContextError("CTX_UPSTREAM_LINEAGE_INVALID", msg, {
        taskId: input.targetTaskId,
        specRevisionId: input.targetSpecRevisionId,
        upstreamTaskId: upstreamId
      });
    }

    const latestAttempt = selectLatestAuthoritativeAttempt(
      upstreamTask.id,
      request.revision.id,
      request.attempts
    );
    if (latestAttempt === undefined) {
      const msg = `Direct upstream task "${upstreamTask.taskKey}" has no persisted attempt on active revision "${request.revision.specRevision}".`;
      if (onIneligible === "omit_with_diagnostic") {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "MISSING_SOURCE_EVIDENCE",
          message: msg
        });
        continue;
      }
      throw new ContextError("CTX_UPSTREAM_LINEAGE_INVALID", msg, {
        taskId: input.targetTaskId,
        specRevisionId: input.targetSpecRevisionId,
        upstreamTaskId: upstreamTask.id
      });
    }

    const stateCheck = isUpstreamAttemptStateEligible(
      upstreamTask,
      latestAttempt,
      request.feature.reviewGateMode
    );
    if (!stateCheck.eligible) {
      if (onIneligible === "omit_with_diagnostic") {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "INELIGIBLE_ATTEMPT_STATE",
          message: stateCheck.reason
        });
        continue;
      }
      throw new ContextError("CTX_UPSTREAM_LINEAGE_INVALID", stateCheck.reason, {
        taskId: input.targetTaskId,
        specRevisionId: input.targetSpecRevisionId,
        upstreamTaskId: upstreamTask.id,
        upstreamAttemptId: latestAttempt.id
      });
    }

    // Evaluate authoritative Effective Source Lineage (`P4-T05`, Architecture Section 8.2)!
    const lineage = await evaluateEffectiveSourceLineage({
      feature: request.feature,
      revision: request.revision,
      baseline: request.baseline,
      quarantineEvents: request.quarantineEvents,
      ...(request.priorRevisionBaselines !== undefined
        ? { priorRevisionBaselines: request.priorRevisionBaselines }
        : {}),
      ...(request.specApprovalStatus !== undefined
        ? { specApprovalStatus: request.specApprovalStatus }
        : {}),
      target: {
        taskId: upstreamTask.id,
        taskKey: upstreamTask.taskKey,
        attemptId: latestAttempt.id,
        attemptNumber: latestAttempt.attemptNumber,
        attemptKind: latestAttempt.attemptKind,
        specRevisionId: request.revision.id,
        commitSha: latestAttempt.commitSha!
      },
      tasks: request.tasks,
      attempts: request.attempts,
      directUpstreamTaskIds: [],
      gitInspector: request.gitInspector
    });

    if (!lineage.valid) {
      const isBaselineFatal =
        lineage.reasonCode === "INVALIDATED_BASELINE" ||
        lineage.reasonCode === "UNVERIFIED_BASELINE" ||
        lineage.reasonCode === "STALE_SUPERSEDED_REVISION" ||
        lineage.reasonCode === "STALE_BASELINE";
      if (isBaselineFatal) {
        throw new ContextError(
          "CTX_UPSTREAM_BASELINE_INVALID",
          `Upstream "${upstreamTask.taskKey}" failed authoritative baseline verification (${lineage.reasonCode}): ${lineage.reason}`,
          {
            taskId: input.targetTaskId,
            specRevisionId: input.targetSpecRevisionId,
            upstreamTaskId: upstreamTask.id,
            upstreamAttemptId: latestAttempt.id,
            baselineVerdict: lineage.baselineVerdict,
            reasonCode: lineage.reasonCode
          }
        );
      }
      if (onIneligible === "omit_with_diagnostic") {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "INELIGIBLE_LINEAGE",
          message: `${lineage.reasonCode}: ${lineage.reason}`
        });
        continue;
      }
      throw new ContextError(
        "CTX_UPSTREAM_LINEAGE_INVALID",
        `Upstream "${upstreamTask.taskKey}" failed effective source lineage check (${lineage.reasonCode}): ${lineage.reason}`,
        {
          taskId: input.targetTaskId,
          specRevisionId: input.targetSpecRevisionId,
          upstreamTaskId: upstreamTask.id,
          upstreamAttemptId: latestAttempt.id,
          baselineVerdict: lineage.baselineVerdict,
          reasonCode: lineage.reasonCode
        }
      );
    }

    const resolvedCommit = await request.gitInspector.resolveCommitAndTree(latestAttempt.commitSha!);
    if (resolvedCommit === null) {
      throw new ContextError(
        "CTX_UPSTREAM_LINEAGE_INVALID",
        `Upstream "${upstreamTask.taskKey}" commit "${latestAttempt.commitSha}" could not be resolved in Git.`,
        {
          taskId: input.targetTaskId,
          specRevisionId: input.targetSpecRevisionId,
          upstreamTaskId: upstreamTask.id,
          upstreamAttemptId: latestAttempt.id
        }
      );
    }

    // Extract deterministic read-only C# / .asmdef signatures for verified upstream files.
    const rawPaths = [...new Set(getFilePathsForTask(request.upstreamFilePathsByTaskId, upstreamTask.id))].sort(
      (a, b) => a.localeCompare(b)
    );
    const extractedFiles: UpstreamContextFileEntry[] = [];

    for (const rawPath of rawPaths) {
      const lexical = validateConcreteRelativePath(rawPath);
      if (lexical.normalized === null) {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "OMITTED_EXCLUDED_FILE",
          message: `Excluded invalid upstream path "${rawPath}".`
        });
        continue;
      }

      const projectedPath = projectUnityScopePatternToRepositoryScope(
        lexical.normalized,
        effectiveUnityPrefix
      );

      // Strictly exclude Unity serialized YAML (.unity, .prefab, .meta) and forbidden/secret paths!
      if (isUnitySerializedYamlPath(projectedPath) || isUnityMetaPath(projectedPath)) {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "OMITTED_EXCLUDED_FILE",
          message: `Excluded Unity serialized YAML/.meta file "${projectedPath}" (ADR-08).`
        });
        continue;
      }

      const segments = projectedPath.split("/");
      if (segments.some((seg) => isForbiddenPathSegment(seg))) {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "OMITTED_EXCLUDED_FILE",
          message: `Excluded forbidden or secret-bearing file "${projectedPath}".`
        });
        continue;
      }

      const ext = extname(projectedPath).toLowerCase();
      if (!ALLOWED_UPSTREAM_SIGNATURE_EXTENSIONS.has(ext)) {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "OMITTED_EXCLUDED_FILE",
          message: `Excluded unsupported upstream context file extension "${ext || "(none)"}" for "${projectedPath}".`
        });
        continue;
      }

      const inspection = inspectPathInCanonicalWorktree(canonicalRoot, projectedPath);
      if (!inspection.safe) {
        throw new ContextError(
          "CTX_SCOPE_VIOLATION",
          `Refused unsafe upstream path "${projectedPath}": ${inspection.violations.map((v) => v.message).join("; ")}`,
          { taskId: input.targetTaskId, specRevisionId: input.targetSpecRevisionId, path: projectedPath }
        );
      }
      if (!inspection.existsOnDisk || inspection.canonicalAbsolutePath === null || inspection.leafKind !== "file") {
        diagnostics.push({
          taskId: upstreamTask.id,
          taskKey: upstreamTask.taskKey,
          code: "MISSING_SOURCE_EVIDENCE",
          message: `Upstream file "${projectedPath}" does not exist as a regular file on disk.`
        });
        continue;
      }

      const bytes = readVerifiedRegularUpstreamFile(
        inspection.canonicalAbsolutePath,
        projectedPath,
        input.targetSpecRevisionId
      );
      const actualSha256 = sha256Buffer(bytes);

      // Verify authoritative expected SHA-256 when provided (tamper detection -> ALWAYS FAIL CLOSED!).
      const expectedHash =
        getExpectedFileHash(request.expectedFileHashes, projectedPath) ??
        getExpectedFileHash(request.expectedFileHashes, lexical.normalized);
      if (expectedHash !== undefined) {
        const normalizedExpected = expectedHash.trim().toLowerCase();
        if (!SHA256_HEX_PATTERN.test(normalizedExpected) || normalizedExpected !== actualSha256) {
          throw new ContextError(
            "CTX_UPSTREAM_CONTEXT_INVALID",
            `Upstream file "${projectedPath}" SHA-256 mismatch (expected "${normalizedExpected}", actual "${actualSha256}"); rejecting tampered upstream context.`,
            {
              taskId: input.targetTaskId,
              specRevisionId: input.targetSpecRevisionId,
              upstreamTaskId: upstreamTask.id,
              path: projectedPath
            }
          );
        }
      }

      const normalizedText = bytes.toString("utf8").replace(/\r\n/g, "\n");
      // Secret check on raw upstream source before extracting signatures!
      try {
        assertNoSecretsInPromptPayload(normalizedText, input.knownSecrets);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "secret detected in upstream source";
        throw new ContextError(
          "CTX_SECRET_LEAK_PREVENTED",
          `Blocked upstream context file "${projectedPath}": ${detail}`,
          {
            taskId: input.targetTaskId,
            specRevisionId: input.targetSpecRevisionId,
            upstreamTaskId: upstreamTask.id,
            path: projectedPath
          }
        );
      }

      const lineCount = normalizedText.length === 0 ? 0 : normalizedText.split("\n").length;
      const symbols = extractInterfaceSignatures(projectedPath, normalizedText);

      extractedFiles.push({
        path: projectedPath,
        sha256: actualSha256,
        byteLength: bytes.byteLength,
        lineCount,
        symbols,
        readOnly: true
      });
    }

    const contentAggregateHash = sha256Json(
      extractedFiles.map((f) => ({
        path: f.path,
        sha256: f.sha256,
        symbols: f.symbols
      }))
    );

    eligibleEntries.push({
      taskId: upstreamTask.id,
      taskKey: upstreamTask.taskKey,
      attemptId: latestAttempt.id,
      attemptNumber: latestAttempt.attemptNumber,
      attemptKind: latestAttempt.attemptKind,
      specRevisionId: request.revision.id,
      commitSha: resolvedCommit.commitSha,
      treeSha: resolvedCommit.treeSha,
      contentAggregateHash,
      lineageValid: true,
      baselineVerdict:
        lineage.baselineVerdict === "VERIFIED_REMEDIATED_BASELINE"
          ? "VERIFIED_REMEDIATED_BASELINE"
          : "VERIFIED_CLEAN_BASELINE",
      files: extractedFiles,
      readOnly: true
    });
  }

  // 5. Enforce strict actual serialized UTF-8 byte budget (`maxUpstreamContextBytes`).
  //    Add complete entries and complete file records in deterministic order; NEVER emit
  //    partial/malformed signature records; accurately report omittedTaskIds / omittedFilePaths.
  const includedEntries: UpstreamTaskContextEntry[] = [];
  const omittedTaskIds: string[] = [];
  const omittedFilePaths: string[] = [];
  let truncated = false;

  const baseEnvelopeCheck = finalizeUpstreamContextPacket({
    specRevisionId: request.revision.id,
    specRevision: request.revision.specRevision,
    baselineId: request.baseline.id,
    baselineVerdict,
    maxUpstreamContextBytes: request.maxUpstreamContextBytes,
    truncated: false,
    omittedTaskIds: [],
    omittedFilePaths: [],
    entries: [],
    diagnostics
  });
  if (baseEnvelopeCheck.serializedByteLength > request.maxUpstreamContextBytes) {
    throw new ContextError(
      "CTX_UPSTREAM_CONTEXT_INVALID",
      `maxUpstreamContextBytes (${request.maxUpstreamContextBytes}) cannot fit even the upstream context metadata envelope (${baseEnvelopeCheck.serializedByteLength} bytes).`,
      { taskId: input.targetTaskId, specRevisionId: input.targetSpecRevisionId }
    );
  }

  for (const entry of eligibleEntries) {
    // Try fitting the complete entry first.
    const tryFull = finalizeUpstreamContextPacket({
      specRevisionId: request.revision.id,
      specRevision: request.revision.specRevision,
      baselineId: request.baseline.id,
      baselineVerdict,
      maxUpstreamContextBytes: request.maxUpstreamContextBytes,
      truncated,
      omittedTaskIds,
      omittedFilePaths,
      entries: [...includedEntries, entry],
      diagnostics
    });
    if (tryFull.serializedByteLength <= request.maxUpstreamContextBytes) {
      includedEntries.push(entry);
      continue;
    }

    // Otherwise try fitting a deterministic prefix of COMPLETE file signature records for this entry.
    const fittedFiles: UpstreamContextFileEntry[] = [];
    const entryOmittedFiles: string[] = [];
    for (const file of entry.files) {
      const candidateFiles = [...fittedFiles, file];
      const candidateEntry: UpstreamTaskContextEntry = {
        ...entry,
        files: candidateFiles,
        contentAggregateHash: sha256Json(
          candidateFiles.map((f) => ({ path: f.path, sha256: f.sha256, symbols: f.symbols }))
        )
      };
      const nextOmittedFiles = [
        ...omittedFilePaths,
        ...entryOmittedFiles,
        ...entry.files.slice(candidateFiles.length + entryOmittedFiles.length).map((f) => f.path)
      ];
      const probe = finalizeUpstreamContextPacket({
        specRevisionId: request.revision.id,
        specRevision: request.revision.specRevision,
        baselineId: request.baseline.id,
        baselineVerdict,
        maxUpstreamContextBytes: request.maxUpstreamContextBytes,
        truncated: true,
        omittedTaskIds,
        omittedFilePaths: nextOmittedFiles,
        entries: [...includedEntries, candidateEntry],
        diagnostics
      });
      if (probe.serializedByteLength <= request.maxUpstreamContextBytes) {
        fittedFiles.push(file);
      } else {
        entryOmittedFiles.push(file.path);
      }
    }

    truncated = true;
    if (fittedFiles.length > 0) {
      includedEntries.push({
        ...entry,
        files: fittedFiles,
        contentAggregateHash: sha256Json(
          fittedFiles.map((f) => ({ path: f.path, sha256: f.sha256, symbols: f.symbols }))
        )
      });
      omittedFilePaths.push(...entryOmittedFiles);
      const diag: UpstreamContextDiagnostic = {
        taskId: entry.taskId,
        taskKey: entry.taskKey,
        code: "OMITTED_BY_BYTE_BUDGET",
        message: `Omitted ${entryOmittedFiles.length} file(s) from upstream "${entry.taskKey}" to honor maxUpstreamContextBytes=${request.maxUpstreamContextBytes}.`
      };
      const withDiag = finalizeUpstreamContextPacket({
        specRevisionId: request.revision.id,
        specRevision: request.revision.specRevision,
        baselineId: request.baseline.id,
        baselineVerdict,
        maxUpstreamContextBytes: request.maxUpstreamContextBytes,
        truncated: true,
        omittedTaskIds,
        omittedFilePaths,
        entries: includedEntries,
        diagnostics: [...diagnostics, diag]
      });
      if (withDiag.serializedByteLength <= request.maxUpstreamContextBytes) {
        diagnostics.push(diag);
      }
    } else {
      omittedTaskIds.push(entry.taskId);
      const diag: UpstreamContextDiagnostic = {
        taskId: entry.taskId,
        taskKey: entry.taskKey,
        code: "OMITTED_BY_BYTE_BUDGET",
        message: `Omitted upstream task "${entry.taskKey}" to honor maxUpstreamContextBytes=${request.maxUpstreamContextBytes}.`
      };
      const withDiag = finalizeUpstreamContextPacket({
        specRevisionId: request.revision.id,
        specRevision: request.revision.specRevision,
        baselineId: request.baseline.id,
        baselineVerdict,
        maxUpstreamContextBytes: request.maxUpstreamContextBytes,
        truncated: true,
        omittedTaskIds,
        omittedFilePaths,
        entries: includedEntries,
        diagnostics: [...diagnostics, diag]
      });
      if (withDiag.serializedByteLength <= request.maxUpstreamContextBytes) {
        diagnostics.push(diag);
      }
    }
  }

  const finalPacket = finalizeUpstreamContextPacket({
    specRevisionId: request.revision.id,
    specRevision: request.revision.specRevision,
    baselineId: request.baseline.id,
    baselineVerdict,
    maxUpstreamContextBytes: request.maxUpstreamContextBytes,
    truncated,
    omittedTaskIds,
    omittedFilePaths,
    entries: includedEntries,
    diagnostics
  });

  if (finalPacket.serializedByteLength > request.maxUpstreamContextBytes) {
    throw new ContextError(
      "CTX_UPSTREAM_CONTEXT_INVALID",
      `Serialized upstream context (${finalPacket.serializedByteLength} bytes) exceeded maxUpstreamContextBytes (${request.maxUpstreamContextBytes}).`,
      { taskId: input.targetTaskId, specRevisionId: input.targetSpecRevisionId }
    );
  }

  // Final secret scan on the complete serialized upstream context packet.
  try {
    assertNoSecretsInPromptPayload(finalPacket, input.knownSecrets);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "secret detected in upstream context";
    throw new ContextError("CTX_SECRET_LEAK_PREVENTED", detail, {
      taskId: input.targetTaskId,
      taskKey: input.targetTaskKey,
      specRevisionId: input.targetSpecRevisionId
    });
  }

  return finalPacket;
}
