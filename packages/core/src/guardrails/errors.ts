export type GuardrailErrorCode =
  | "GRD_INVALID_POLICY"
  | "GRD_POLICY_INLINE_SECRET"
  | "GRD_INVALID_INPUT"
  | "GRD_OVERBROAD_WILDCARD"
  | "GRD_PATH_OUTSIDE_REPO"
  | "GRD_SYMLINK_FORBIDDEN"
  | "GRD_PATH_OUTSIDE_SCOPE"
  | "GRD_FORBIDDEN_PATH"
  | "GRD_DIRECT_UNITY_YAML_EDIT"
  | "GRD_INVALID_UNITY_PROVENANCE"
  | "GRD_UNITY_OUTPUT_TAMPERED"
  | "GRD_PATCH_REJECTED"
  | "GRD_DIFF_VIOLATION"
  | "GRD_STATIC_CHECK_REQUIRED"
  | "GRD_DUPLICATE_COMMIT"
  | "GRD_UNRELATED_STAGED_FILES";

export interface GuardrailErrorDetails {
  readonly taskId?: string;
  readonly taskKey?: string;
  readonly attemptId?: string;
  readonly worktreePath?: string;
  readonly rejectedPaths?: readonly string[];
  readonly violationCodes?: readonly string[];
}

export class GuardrailError extends Error {
  public readonly code: GuardrailErrorCode;
  public readonly details: GuardrailErrorDetails;

  public constructor(
    code: GuardrailErrorCode,
    message: string,
    details: GuardrailErrorDetails = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "GuardrailError";
    this.code = code;
    this.details = details;
  }
}
