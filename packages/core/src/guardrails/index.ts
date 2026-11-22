export {
  GuardrailError,
  type GuardrailErrorCode,
  type GuardrailErrorDetails
} from "./errors.js";

export type {
  CanonicalPathCheckResult,
  CompiledScopeRule,
  GuardedCommitInput,
  GuardedCommitResult,
  GuardrailEvaluationInput,
  GuardrailEvaluationResult,
  GuardrailEvidenceRecord,
  GuardrailPolicyConfig,
  GuardrailViolation,
  GuardrailViolationCode,
  IssueTrustedUnityReceiptInput,
  PatchFileStats,
  PatchPolicyThresholds,
  PatchValidationInput,
  PatchValidationResult,
  ScopeRuleMatchKind,
  TextPatchFileInput,
  TrustedUnityOperationKind,
  TrustedUnityOperationReceipt,
  TrustedUnityOutputEntry,
  UnityOutputChangeKind,
  WorktreeDiffInspection,
  WorktreeLeafKind,
  WorktreePathInspectionResult
} from "./types.js";

export {
  createGuardrailPolicy,
  DEFAULT_ALLOWED_GIT_FILE_MODES,
  DEFAULT_ALLOWED_TEXT_PATCH_EXTENSIONS,
  DEFAULT_GUARDRAIL_POLICY,
  DEFAULT_GUARDRAILS_POLICY_FILENAMES,
  DEFAULT_PATCH_POLICY,
  loadGuardrailPolicyFromYaml,
  MANDATORY_EXCLUDED_BUILD_OR_IDE_FILE_PATTERNS,
  MANDATORY_EXCLUDED_DIRECTORY_SEGMENTS,
  MANDATORY_SECRET_DIRECTORY_SEGMENTS,
  MANDATORY_SECRET_FILE_PATTERNS,
  PERMITTED_REGULAR_GIT_FILE_MODES,
  resolveAndLoadGuardrailPolicy,
  UNITY_META_FILE_PATTERN,
  UNITY_SERIALIZED_YAML_PATTERN,
  type ResolvedGuardrailPolicyResult,
  type ResolveGuardrailPolicyOptions
} from "./policy.js";

export {
  canonicalizeWorktreeRoot,
  compileDenylistPatterns,
  compileScopeAllowlist,
  inspectPathInCanonicalWorktree,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  isWithinDirectory,
  matchScopeRule,
  normalizeForFsCompare,
  normalizeUnityProjectRootPrefix,
  projectUnityScopePatternToRepositoryScope,
  repositoryRelativePathToUnityRelativePath,
  resolveGuardrailPolicyForUnityProject,
  resolveScopedAllowlistForUnityProject,
  unityRelativePathToRepositoryRelativePath,
  validateConcreteRelativePath,
  verifyCandidatePathInWorktree,
  type RepositoryRelativePath,
  type UnityProjectRelativePath
} from "./path-guard.js";

export {
  isTrustedUnityOperationReceipt,
  TrustedUnityProvenanceAuthority
} from "./unity-provenance.js";

export { validateTextPatch } from "./patch-validator.js";

export { ScopeDiffGuardrails } from "./diff-guardrails.js";

export { GuardedCommitPolicy, GuardrailCommitHook } from "./commit-policy.js";
