import type {
  FactoryBuilderJobDescriptor,
  FactoryBuilderResultPayload,
  ProcessTerminationKind,
  SubprocessEnvProfile,
  UnityBuildTarget,
  UnityBuildTargetModuleStatus,
  UnityBuilderOperation,
  UnityProjectMetadata,
  UnityVerificationStatus
} from "@game-factory/contracts";
import type { UnityRunnerErrorCode } from "./errors.js";

/**
 * Structurally aligned with `@game-factory/core` `ProcessExecutionOutput` (M-05)
 * so existing Control Plane process runners plug in directly without duplication.
 */
export interface UnityProcessExecutionOutput {
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly spawnError?: string;
  readonly aborted?: boolean;
  readonly timedOut?: boolean;
  readonly signal?: string | null;
  readonly terminationKind?: ProcessTerminationKind;
}

/**
 * Structurally aligned with `@game-factory/core` `CommandProcessRunner`.
 */
export interface UnityCommandProcessRunner {
  run(
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly abortSignal?: AbortSignal;
      readonly envProfile?: SubprocessEnvProfile;
      readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
      readonly excludedEnvKeys?: readonly string[];
    }
  ): Promise<UnityProcessExecutionOutput>;
}

/**
 * Structurally aligned with `@game-factory/core` `UnityProcessInfo` / `UnityProcessDetector`.
 */
export interface UnityActiveProcessInfo {
  readonly pid: number;
  readonly name: string;
  readonly commandLine: string;
}

export interface UnityActiveProcessProbeResult {
  readonly probeReliable: boolean;
  readonly activeProcesses: readonly UnityActiveProcessInfo[];
  readonly reason?: string;
}

export interface UnityActiveProcessDetector {
  findActiveUnityProcesses(targetPath: string): Promise<UnityActiveProcessProbeResult>;
}

/**
 * Narrow lease & fencing authorization hook enforced BEFORE and AFTER mutating Unity runs
 * (FCT-P0-06 / FCT-P0-07).
 */
export interface UnityLeaseVerificationInput {
  readonly slotId: string;
  readonly worktreePath: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly taskId: string;
  readonly attemptId: string;
  readonly phase: "pre_execution" | "post_execution";
}

export interface UnityLeaseVerificationResult {
  readonly valid: boolean;
  readonly reason: string;
}

export interface UnityLeaseAuthorizer {
  verifyActiveLease(input: UnityLeaseVerificationInput): Promise<UnityLeaseVerificationResult>;
}

/**
 * Narrow approved-spec authorization hook enforced BEFORE mutating Unity runs
 * (FCT-P1-02 immutable spec revision + exact snapshot hash verification).
 */
export interface UnityApprovedSpecVerificationInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
}

export interface UnityApprovedSpecVerificationResult {
  readonly approved: boolean;
  readonly reason: string;
}

export interface UnityApprovedSpecAuthorizer {
  verifyApprovedSpecRevision(
    input: UnityApprovedSpecVerificationInput
  ): Promise<UnityApprovedSpecVerificationResult>;
}

/**
 * Narrow provenance receipt hook structurally compatible with
 * `@game-factory/core` `TrustedUnityProvenanceAuthority.issueTrustedReceipt`.
 */
export interface UnityProvenanceIssueInput {
  readonly taskId: string;
  readonly attemptId: string;
  readonly specRevisionId: string;
  readonly worktreePath: string;
  readonly operationKind: "unity_batchmode_import" | "unity_batchmode_builder";
  readonly executionLabel: string;
  readonly unityExitCode: number;
  readonly affectedPaths: readonly string[];
}

export interface UnityProvenanceReceiptRecorder {
  issueTrustedReceipt(input: UnityProvenanceIssueInput): unknown;
}

/**
 * Explicitly distinguishes read-only diagnostic verification from mutating task execution.
 * Mutating operations (`import_assets`, `build_scene`, `build_prefabs`) MUST provide
 * `mode: "authorized_task"`.
 */
export type UnityExecutionAuthorization =
  | {
      readonly mode: "diagnostic_probe";
      readonly actor: string;
      readonly abortSignal?: AbortSignal;
    }
  | {
      readonly mode: "authorized_task";
      readonly projectId: string;
      readonly featureRecordId: string;
      readonly specRevisionId: string;
      readonly specRevision: string;
      readonly expectedSnapshotHash: string;
      readonly taskId: string;
      readonly taskKey: string;
      readonly attemptId: string;
      readonly slotId: string;
      readonly worktreePath: string;
      readonly leaseId: string;
      readonly holderId: string;
      readonly fencingToken: number;
      readonly actor: string;
      readonly taskScope?: readonly string[];
      readonly abortSignal?: AbortSignal;
    };

export type UnityDiagnosticSeverity = "error" | "warning" | "fatal";

export type UnityDiagnosticCategory =
  | "csharp_compiler"
  | "dotnet_msbuild"
  | "unity_import"
  | "unity_batchmode"
  | "guardrail"
  | "runtime_exception"
  | "unknown";

export interface ExtractedUnityDiagnostic {
  readonly category: UnityDiagnosticCategory;
  readonly severity: UnityDiagnosticSeverity;
  readonly code: string | null;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly message: string;
}

/**
 * Structurally identical to `@game-factory/core` `DiagnosticSliceResult` (FCT-P0-10 / H-02).
 */
export interface UnityDiagnosticSliceResult {
  readonly sourceKind: "roslyn" | "unity_batchmode" | "guardrail" | "generic";
  readonly diagnostics: readonly ExtractedUnityDiagnostic[];
  readonly stackTraceLines: readonly string[];
  readonly formattedPayload: string;
  readonly byteLength: number;
  readonly maxBytes: number;
  readonly truncated: boolean;
  readonly droppedDiagnosticCount: number;
  readonly rawLogOmitted: true;
}

export interface UnityEditorDiscoveryOptions {
  readonly configuredExecutablePath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * When true, also scans standard local Unity Hub install roots purely for discovery/reporting.
   * Defaults to false so discovery remains strictly explicit unless opted in.
   */
  readonly allowStandardDiscovery?: boolean;
  readonly customHubRoots?: readonly string[];
}

export interface UnityEditorInstallationInfo {
  readonly executablePath: string;
  readonly source: "configured" | "env" | "unity_hub_discovery";
  readonly exists: boolean;
  readonly isRegularFile: boolean;
  readonly versionHintFromPath: string | null;
}

export type UnityVersionVerificationState =
  | "verified_by_editor_api"
  | "path_hint_matches"
  | "mismatch"
  | "not_verified";

export interface UnityEnvironmentReport {
  readonly overallStatus: UnityVerificationStatus;
  readonly executableAvailable: boolean;
  readonly executablePath: string | null;
  readonly executableSource: "configured" | "env" | "unity_hub_discovery" | null;
  readonly projectValid: boolean;
  readonly projectMetadata: UnityProjectMetadata | null;
  readonly expectedEditorVersion: string | null;
  readonly detectedEditorVersionHint: string | null;
  readonly versionVerification: UnityVersionVerificationState;
  readonly versionDetail: string;
  /** Always false for static inspection; true only after a real Unity Editor invocation succeeds. */
  readonly launchVerified: boolean;
  readonly builderScriptPresent: boolean;
  readonly buildTargetModules: readonly UnityBuildTargetModuleStatus[];
  readonly discoveredEditors: readonly UnityEditorInstallationInfo[];
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly errorCode: UnityRunnerErrorCode | null;
}

export interface UnityCliAdapterConfig {
  /** Configured path to Unity Editor executable (e.g. `.../Editor/Unity.exe`). Never hard-coded. */
  readonly unityExecutablePath?: string | undefined;
  /** Optional explicit expected Unity Editor version from config (`unity.editorVersion`). */
  readonly expectedEditorVersion?: string | undefined;
  /** Optional target platform from config (`unity.targetPlatform`), defaults to `"android"`. */
  readonly targetPlatform?: UnityBuildTarget | undefined;
  /** Optional directory for temporary per-invocation logs and job/result descriptors (outside Assets/). */
  readonly logDirectory?: string | undefined;
  /** Batchmode command timeout in milliseconds (defaults to 10 minutes). */
  readonly batchmodeTimeoutMs?: number | undefined;
  /** Maximum UTF-8 bytes for bounded retry diagnostic slices (defaults to 8 KiB). */
  readonly errorSliceMaxBytes?: number | undefined;
  /** Optional `-nographics` flag; defaults to false unless explicitly enabled. */
  readonly noGraphics?: boolean | undefined;
  /** Optional environment map for non-global config/secret-free lookup. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Optional known secret values to redact from bounded diagnostics. */
  readonly knownSecrets?: readonly string[];
  /** Optional explicit flag to keep temporary log/job/result files when execution fails (default false). */
  readonly preserveTempFilesOnFailure?: boolean | undefined;
}

export interface UnityCliAdapterDependencies {
  readonly processRunner?: UnityCommandProcessRunner;
  readonly processDetector?: UnityActiveProcessDetector;
  readonly leaseAuthorizer?: UnityLeaseAuthorizer;
  readonly specAuthorizer?: UnityApprovedSpecAuthorizer;
  readonly provenanceRecorder?: UnityProvenanceReceiptRecorder;
}

export interface UnityOperationExecutionResult {
  readonly operation: UnityBuilderOperation;
  readonly executeMethod: string;
  readonly invocationId: string;
  readonly status: UnityVerificationStatus;
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly terminationKind: ProcessTerminationKind | null;
  readonly errorCode: UnityRunnerErrorCode | null;
  readonly summary: string;
  readonly projectMetadata: UnityProjectMetadata | null;
  readonly jobDescriptor: FactoryBuilderJobDescriptor | null;
  readonly builderResult: FactoryBuilderResultPayload | null;
  readonly diagnostics: UnityDiagnosticSliceResult | null;
  readonly provenanceReceipt: unknown | null;
  readonly preservedTempDir: string | null;
}

/**
 * Structurally compatible with `@game-factory/core` `UnityBatchmodeCompileContext`.
 */
export interface UnityStaticCheckCompileContext {
  readonly unityExecutablePath: string | undefined;
  readonly unityProjectPath: string;
  readonly worktreePath: string;
  readonly timeoutMs: number;
  readonly logDirectory?: string;
  readonly errorSliceMaxBytes: number;
  readonly taskScope: readonly string[];
  readonly abortSignal?: AbortSignal;
}

/**
 * Structurally compatible with `@game-factory/core` `StaticCheckStageResult`.
 */
export interface UnityStaticCheckStageResult {
  readonly stage: "unity_batchmode_compile";
  readonly outcome: "PASS" | "FAIL" | "PARTIAL" | "BLOCKED" | "NOT_APPLICABLE" | "NOT_VERIFIED";
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut?: boolean;
  readonly terminationKind?: ProcessTerminationKind;
  readonly reason: string;
  readonly nonExecutionReason?: string;
  readonly diagnostics: UnityDiagnosticSliceResult | null;
}

/**
 * Structurally compatible with `@game-factory/core` `UnityBatchmodeCompileHook`.
 */
export interface UnityStaticCheckCompileHook {
  runUnityCompile(context: UnityStaticCheckCompileContext): Promise<UnityStaticCheckStageResult>;
}
