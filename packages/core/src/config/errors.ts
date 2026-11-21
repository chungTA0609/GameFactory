import type { ConfigValidationStage } from "./types.js";

export type ConfigErrorCode =
  | "CFG_FILE_NOT_FOUND"
  | "CFG_FILE_READ_FAILED"
  | "CFG_YAML_PARSE_ERROR"
  | "CFG_UNKNOWN_KEY"
  | "CFG_UNSUPPORTED_SCHEMA_VERSION"
  | "CFG_MISSING_REQUIRED"
  | "CFG_UNREPLACED_PLACEHOLDER"
  | "CFG_INVALID_TYPE"
  | "CFG_INVALID_VALUE"
  | "CFG_INVALID_REVIEW_GATE_MODE"
  | "CFG_SPEC_APPROVAL_MANDATORY"
  | "CFG_RELEASE_APPROVAL_MANDATORY"
  | "CFG_INVALID_LLM_BUDGET"
  | "CFG_INVALID_COMPILE_RETRIES"
  | "CFG_DETERMINISTIC_LLM_BUDGET_FORBIDDEN"
  | "CFG_INVALID_ROUTING_POLICY"
  | "CFG_INVALID_TOOL_ALLOWLIST"
  | "CFG_INLINE_SECRET_FORBIDDEN"
  | "CFG_INVALID_SECRET_REF"
  | "CFG_SECRET_NOT_FOUND"
  | "CFG_SECRET_STORE_UNAVAILABLE"
  | "CFG_SECRET_LEAK_PREVENTED";

export interface ConfigIssue {
  readonly code: ConfigErrorCode;
  readonly path: string;
  readonly stage: ConfigValidationStage;
  readonly message: string;
}

export class FactoryConfigError extends Error {
  public readonly code: ConfigErrorCode;
  public readonly issues: readonly ConfigIssue[];

  public constructor(issues: readonly ConfigIssue[], summary?: string) {
    const primaryCode = issues[0]?.code ?? "CFG_INVALID_VALUE";
    const formattedIssues = issues
      .map((issue) => `[${issue.code}] (${issue.stage}) ${issue.path}: ${issue.message}`)
      .join("\n");
    const message =
      summary !== undefined
        ? `${summary}\n${formattedIssues}`
        : `Factory configuration validation failed (${issues.length} issue(s)):\n${formattedIssues}`;

    super(message);
    this.name = "FactoryConfigError";
    this.code = primaryCode;
    this.issues = [...issues];
  }
}

export function createIssue(
  code: ConfigErrorCode,
  path: string,
  stage: ConfigValidationStage,
  message: string
): ConfigIssue {
  return { code, path, stage, message };
}
