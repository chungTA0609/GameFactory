export type ContractValidationErrorCode =
  | "CTR_SCHEMA_LOAD_FAILED"
  | "CTR_INVALID_TYPE"
  | "CTR_MISSING_REQUIRED"
  | "CTR_UNKNOWN_KEY"
  | "CTR_UNSUPPORTED_SCHEMA_VERSION"
  | "CTR_INVALID_VALUE"
  | "CTR_MUTABLE_SPEC_REVISION_FORBIDDEN"
  | "CTR_SPEC_REVISION_MISMATCH"
  | "CTR_SPEC_APPROVAL_REQUIRED"
  | "CTR_INVALID_APPROVER"
  | "CTR_DUPLICATE_TASK_ID"
  | "CTR_DUPLICATE_ASSET_ID"
  | "CTR_DUPLICATE_DEPENDENCY"
  | "CTR_SELF_DEPENDENCY"
  | "CTR_MISSING_DEPENDENCY"
  | "CTR_CONTEXT_FROM_NOT_ANCESTOR"
  | "CTR_UNKNOWN_ASSET_ID"
  | "CTR_DAG_CYCLE"
  | "CTR_ABSOLUTE_PATH_FORBIDDEN"
  | "CTR_PATH_TRAVERSAL_FORBIDDEN"
  | "CTR_OVERBROAD_SCOPE_WILDCARD"
  | "CTR_FORBIDDEN_SCOPE_PATH"
  | "CTR_UNITY_YAML_SCOPE_FORBIDDEN"
  | "CTR_SCOPE_OUTSIDE_ALLOWLIST"
  | "CTR_KIND_HANDLER_MISMATCH"
  | "CTR_HANDLER_COMPLEXITY_MISMATCH"
  | "CTR_DETERMINISTIC_LLM_BUDGET_FORBIDDEN"
  | "CTR_INVALID_LLM_BUDGET"
  | "CTR_INVALID_COMPILE_RETRIES"
  | "CTR_INVALID_REVIEW_GATE_MODE"
  | "CTR_REVIEW_GATE_MODE_MISMATCH"
  | "CTR_MILESTONE_REVIEW_MANDATORY"
  | "CTR_MILESTONE_REQUIRED_FOR_MODE"
  | "CTR_UNREVIEWED_TERMINAL_TASK"
  | "CTR_INLINE_CREDENTIAL_FORBIDDEN"
  | "CTR_INVALID_FRONTMATTER"
  | "CTR_FEATURE_ID_MISMATCH";

export interface ValidationDiagnostic {
  readonly code: ContractValidationErrorCode;
  readonly path: string;
  readonly message: string;
}

export type ValidationResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly diagnostics: readonly [];
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly ValidationDiagnostic[];
    };

export class ContractValidationError extends Error {
  public readonly code: ContractValidationErrorCode;
  public readonly diagnostics: readonly ValidationDiagnostic[];

  public constructor(diagnostics: readonly ValidationDiagnostic[], summary?: string) {
    const primaryCode = diagnostics[0]?.code ?? "CTR_INVALID_VALUE";
    const lines = diagnostics
      .map((item) => `[${item.code}] ${item.path}: ${item.message}`)
      .join("\n");
    const message =
      summary !== undefined
        ? `${summary}\n${lines}`
        : `Contract validation failed (${diagnostics.length} diagnostic(s)):\n${lines}`;

    super(message);
    this.name = "ContractValidationError";
    this.code = primaryCode;
    this.diagnostics = [...diagnostics];
  }
}

export function createDiagnostic(
  code: ContractValidationErrorCode,
  path: string,
  message: string
): ValidationDiagnostic {
  return { code, path, message };
}

export function okResult<T>(value: T): ValidationResult<T> {
  return { ok: true, value, diagnostics: [] };
}

export function failResult<T>(diagnostics: readonly ValidationDiagnostic[]): ValidationResult<T> {
  return { ok: false, diagnostics: [...diagnostics] };
}
