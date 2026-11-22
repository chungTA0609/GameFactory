import type { GitWorkingTreeStatus, CommitTaskChangesResult } from "../worktrees/types.js";
import type { WorktreeSlotBinding } from "../scheduler/types.js";

export type GuardrailViolationCode =
  | "GRD_PATH_INVALID"
  | "GRD_PATH_TRAVERSAL"
  | "GRD_ABSOLUTE_PATH"
  | "GRD_PATH_OUTSIDE_REPO"
  | "GRD_SYMLINK_FORBIDDEN"
  | "GRD_REPARSE_OR_ESCAPE_FORBIDDEN"
  | "GRD_PATH_VERIFICATION_FAILED"
  | "GRD_OVERBROAD_WILDCARD"
  | "GRD_SECRET_PATH_FORBIDDEN"
  | "GRD_EXCLUDED_CACHE_PATH"
  | "GRD_DENIED_BY_POLICY"
  | "GRD_OUTSIDE_TASK_SCOPE"
  | "GRD_OUTSIDE_POLICY_ALLOWLIST"
  | "GRD_DIRECT_UNITY_YAML_FORBIDDEN"
  | "GRD_DIRECT_META_EDIT_FORBIDDEN"
  | "GRD_UNTRUSTED_UNITY_YAML_CHANGE"
  | "GRD_UNTRUSTED_META_CHANGE"
  | "GRD_INVALID_UNITY_PROVENANCE"
  | "GRD_UNITY_OUTPUT_TAMPERED"
  | "GRD_MERGE_CONFLICT_PRESENT"
  | "GRD_UNRELATED_STAGED_FILES"
  | "GRD_PATCH_SYNTAX_INVALID"
  | "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE"
  | "GRD_PATCH_SIZE_EXCEEDED"
  | "GRD_PATCH_SECRET_CONTENT"
  | "GRD_FULL_FILE_REWRITE_DISCOURAGED"
  | "GRD_STATIC_CHECK_NOT_PASSED";

export interface GuardrailViolation {
  readonly code: GuardrailViolationCode;
  readonly path: string;
  readonly message: string;
}

export interface PatchPolicyThresholds {
  /** Maximum unified-diff byte size per patch submission. */
  readonly maxPatchBytes: number;
  /** Maximum number of files modified in one text patch submission. */
  readonly maxFilesPerPatch: number;
  /** Maximum added + removed lines in a single existing text/C# file patch. */
  readonly maxChangedLinesPerFile: number;
  /** Existing files with at least this many lines are checked for full-file rewrites. */
  readonly fullFileRewriteMinLines: number;
  /** Reject when deleted-line ratio on an existing file meets or exceeds this threshold (0..1). */
  readonly maxDeletedLineRatioForExistingFile: number;
  /** Permitted text extensions for localized worker patches (never .unity/.prefab/.meta). */
  readonly allowedTextPatchExtensions: readonly string[];
  /**
   * Explicitly authorized regular Git file modes for unified diff headers
   * (subset of ["100644", "100755"]; defaults to ["100644"]).
   * Symlink (120000) and gitlink/submodule (160000) modes are always forbidden.
   */
  readonly allowedGitFileModes?: readonly string[];
}

export interface GuardrailPolicyConfig {
  readonly schemaVersion: "1.0";
  /**
   * Optional global allowlist of repository-relative prefixes/globs.
   * Task-level allowlists must stay inside these prefixes when non-empty.
   */
  readonly globalAllowlist: readonly string[];
  /** Additional repository-relative denylist prefixes/globs layered over mandatory safety rules. */
  readonly additionalDenylist: readonly string[];
  /** Minimum explicit directory segments required before any wildcard (* or **). Defaults to 2. */
  readonly minWildcardPrefixSegments: number;
  /** Localized text/C# patch constraints (ADR-10). */
  readonly patchPolicy: PatchPolicyThresholds;
}

export type ScopeRuleMatchKind = "exact_file" | "directory_prefix" | "glob";

export interface CompiledScopeRule {
  readonly raw: string;
  readonly normalized: string;
  readonly matchKind: ScopeRuleMatchKind;
  readonly hasWildcard: boolean;
  readonly staticPrefixSegments: readonly string[];
  readonly segments: readonly string[];
}

export interface CanonicalPathCheckResult {
  readonly allowed: boolean;
  readonly rawPath: string;
  readonly normalizedPath: string | null;
  readonly canonicalAbsolutePath: string | null;
  readonly existsOnDisk: boolean;
  readonly isUnitySerializedYaml: boolean;
  readonly isUnityMeta: boolean;
  readonly violations: readonly GuardrailViolation[];
}

export type WorktreeLeafKind = "file" | "directory" | "other" | "missing";

export interface WorktreePathInspectionResult {
  readonly safe: boolean;
  readonly existsOnDisk: boolean;
  readonly expectedAbsolutePath: string;
  readonly canonicalAbsolutePath: string | null;
  readonly leafKind: WorktreeLeafKind;
  readonly violations: readonly GuardrailViolation[];
}

export type TrustedUnityOperationKind =
  | "unity_batchmode_import"
  | "unity_batchmode_builder"
  | "unity_mcp_editor_op";

export type UnityOutputChangeKind = "created" | "modified" | "deleted";

export interface TrustedUnityOutputEntry {
  /** Normalized repository-relative path of the Unity-generated .unity, .prefab, or .meta file. */
  readonly path: string;
  readonly changeKind: UnityOutputChangeKind;
  /** Lowercase hex SHA-256 of exact post-Unity file bytes on disk, or null when deleted. */
  readonly sha256: string | null;
}

/**
 * Verifiable provenance receipt issued ONLY by the Control Plane's
 * TrustedUnityProvenanceAuthority after an authoritative Unity Editor step exits 0.
 * Workers cannot forge `attestationMac` because the HMAC key stays strictly in-process.
 */
export interface TrustedUnityOperationReceipt {
  readonly receiptId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly worktreePath: string;
  readonly operationKind: TrustedUnityOperationKind;
  readonly executionLabel: string;
  readonly unityExitCode: 0;
  readonly recordedAt: string;
  readonly outputs: readonly TrustedUnityOutputEntry[];
  readonly attestationMac: string;
}

export interface IssueTrustedUnityReceiptInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly worktreePath: string;
  readonly operationKind: TrustedUnityOperationKind;
  readonly executionLabel: string;
  readonly unityExitCode: number;
  readonly affectedPaths: readonly string[];
}

export interface TextPatchFileInput {
  /** Repository-relative target path of the C# or permitted text file. */
  readonly path: string;
  /** Unified diff text for this file. */
  readonly unifiedDiff: string;
  /** Whether the patch creates a brand-new file (exempt from existing-file rewrite ratio). */
  readonly isNewFile?: boolean;
  /** Optional total line count of the existing file before patching (read from disk if omitted). */
  readonly existingLineCount?: number;
}

export interface PatchValidationInput {
  readonly worktreePath: string;
  readonly taskScope: readonly string[];
  readonly files: readonly TextPatchFileInput[];
  readonly knownSecrets?: readonly string[];
  /**
   * Optional Control-Plane-verified repository-relative prefix of the Unity project
   * (e.g. "" for root-level or "unity" for a nested project). When non-empty, Unity-relative
   * taskScope and policy allowlist/denylist rules are projected into repository-relative
   * coordinates before validating repository-relative patch paths.
   */
  readonly unityProjectRelativePath?: string;
}

export interface PatchFileStats {
  readonly path: string;
  readonly hunkCount: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly existingLineCount: number | null;
  readonly byteLength: number;
}

export interface PatchValidationResult {
  readonly allowed: boolean;
  readonly files: readonly PatchFileStats[];
  readonly violations: readonly GuardrailViolation[];
  readonly summary: string;
}

export interface WorktreeDiffInspection {
  readonly worktreePath: string;
  readonly status: GitWorkingTreeStatus;
  readonly preStagedPaths: readonly string[];
  readonly allChangedPaths: readonly string[];
}

export interface GuardrailEvidenceRecord {
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly worktreePath: string;
  readonly evaluatedAt: string;
  readonly allowed: boolean;
  readonly summary: string;
  readonly inspectedPaths: readonly string[];
  readonly approvedPaths: readonly string[];
  readonly trustedUnityPaths: readonly string[];
  readonly rejectedPaths: readonly string[];
  readonly violations: readonly GuardrailViolation[];
}

export interface GuardrailEvaluationInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly taskScope: readonly string[];
  readonly candidatePaths?: readonly string[];
  readonly unityReceipts?: readonly TrustedUnityOperationReceipt[];
  readonly actor: string;
  /** Persist evidence to PostgreSQL audit_events when repositories are available. Defaults to true. */
  readonly persistAuditEvidence?: boolean;
}

export interface GuardrailEvaluationResult {
  readonly allowed: boolean;
  readonly diff: WorktreeDiffInspection;
  readonly approvedPaths: readonly string[];
  readonly trustedUnityPaths: readonly string[];
  readonly rejectedPaths: readonly string[];
  readonly violations: readonly GuardrailViolation[];
  readonly evidence: GuardrailEvidenceRecord;
}

export interface GuardedCommitInput {
  readonly slot: WorktreeSlotBinding;
  readonly taskId: string;
  readonly taskKey: string;
  readonly taskRunId: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly staticCheckPassed: boolean;
  readonly commitSummary: string;
  readonly actor: string;
  /**
   * Optional explicit subset of repository-relative paths to stage.
   * When omitted, stages all guardrail-verified changed paths in the worktree.
   */
  readonly candidatePaths?: readonly string[];
  /** Signed Control-Plane Unity receipts authorizing any .unity/.prefab/.meta outputs. */
  readonly unityReceipts?: readonly TrustedUnityOperationReceipt[];
}

export interface GuardedCommitResult {
  readonly commit: CommitTaskChangesResult;
  readonly guardrails: GuardrailEvaluationResult;
}
