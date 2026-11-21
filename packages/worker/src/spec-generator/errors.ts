import type { ValidationDiagnostic } from "@game-factory/contracts";
import {
  redactSecretsFromText,
  type AccumulatedBudgetUsage,
  type ProviderUsageMetrics,
  type RedactedSecret
} from "@game-factory/core";

export type SpecGeneratorErrorCode =
  | "SPEC_GEN_INVALID_INPUT"
  | "SPEC_GEN_PROVIDER_UNCONFIGURED"
  | "SPEC_GEN_BUDGET_BLOCKED"
  | "SPEC_GEN_CONTEXT_VIOLATION"
  | "SPEC_GEN_SECRET_LEAK_BLOCKED"
  | "SPEC_GEN_PROVIDER_CALL_FAILED"
  | "SPEC_GEN_PARSE_FAILED"
  | "SPEC_GEN_VALIDATION_FAILED"
  | "SPEC_GEN_PERSISTENCE_FAILED"
  | "SPEC_GEN_ARTIFACT_WRITE_PARTIAL_FAILURE";

export interface PartialDiskExportRecoveryInfo {
  readonly dbCommitted: true;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly outputDirectory: string;
  readonly writtenFiles: readonly string[];
  readonly failedFile: string;
  readonly recoveryGuidance: string;
}

export interface SpecGeneratorErrorDetails {
  readonly projectId?: string;
  readonly featureId?: string;
  readonly specRevision?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly diagnostics?: readonly ValidationDiagnostic[];
  readonly usage?: {
    readonly reportedMetrics: ProviderUsageMetrics;
    readonly accumulated: AccumulatedBudgetUsage;
    readonly durationMs: number | null;
  };
  readonly partialExportRecovery?: PartialDiskExportRecoveryInfo;
  readonly causeCode?: string;
}

export class SpecGeneratorError extends Error {
  public readonly code: SpecGeneratorErrorCode;
  public readonly details: SpecGeneratorErrorDetails;

  public constructor(
    code: SpecGeneratorErrorCode,
    message: string,
    options?: {
      readonly details?: SpecGeneratorErrorDetails;
      readonly knownSecrets?: readonly (RedactedSecret | string)[];
    }
  ) {
    super(`[${code}] ${redactSecretsFromText(message, options?.knownSecrets)}`);
    this.name = "SpecGeneratorError";
    this.code = code;
    this.details = options?.details ?? {};
  }
}
