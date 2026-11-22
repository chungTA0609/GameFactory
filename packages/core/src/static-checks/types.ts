import type { ProcessTerminationKind, SubprocessEnvProfile } from "@game-factory/contracts";
import type { DiagnosticSliceResult } from "../diagnostics/types.js";
import type { GuardrailEvaluationResult, TrustedUnityOperationReceipt } from "../guardrails/types.js";
import type { StaticCheckStatus } from "../repositories/types.js";

export type { ProcessTerminationKind };

export const STATIC_CHECK_RESULT_SCHEMA_VERSION = "1.0" as const;

export type StaticCheckStageName =
  | "scope_diff_guardrails"
  | "roslyn_precheck"
  | "unity_batchmode_compile";

export type StaticCheckStageOutcome =
  | "PASS"
  | "FAIL"
  | "PARTIAL"
  | "NOT_APPLICABLE"
  | "BLOCKED"
  | "NOT_VERIFIED";

export type OverallStaticCheckOutcome = "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";

export interface CsprojProjectCoverage {
  readonly csprojFile: string;
  readonly readable: boolean;
  readonly usesExplicitCompileIncludes: boolean;
  readonly hasWildcardCompileIncludes: boolean;
  /** True only when at least one UnityEngine/UnityEditor reference resolved to a verified file on disk and no Unity reference is unverified. */
  readonly hasUnityEngineRef: boolean;
  readonly verifiedUnityRefCount?: number;
  readonly unresolvedHintPaths: readonly string[];
  /** Assembly references lacking a verified on-disk HintPath (e.g., bare <Reference Include="UnityEngine" />). */
  readonly unverifiedReferences?: readonly string[];
  /** Non-standard or unexpanded <Import Project="..." /> declarations whose references cannot be statically verified. */
  readonly unverifiedImports?: readonly string[];
  /** Changed .cs files explicitly owned/included by this .csproj. */
  readonly matchedCsFiles: readonly string[];
  /** True only when this .csproj is readable, has verified Unity assemblies, and has zero broken HintPaths or unverified references. */
  readonly buildable: boolean;
  readonly issues: readonly string[];
}

export interface CsprojCoverageAnalysis {
  readonly unityProjectRoot: string;
  readonly csprojFilesScanned: readonly string[];
  /** Per-.csproj ownership, reference validity, and buildability breakdown. */
  readonly projectCoverages: readonly CsprojProjectCoverage[];
  /** Exact .csproj file(s) owning one or more changed .cs files. */
  readonly owningCsprojFiles: readonly string[];
  readonly usesExplicitCompileIncludes: boolean;
  readonly checkedCsFiles: readonly string[];
  readonly coveredCsFiles: readonly string[];
  /** Newly created or modified .cs files omitted from explicit <Compile Include="..." /> lists. */
  readonly missingFromCompileInclude: readonly string[];
  /** Changed .cs files not covered by any unambiguous buildable owning .csproj. */
  readonly uncoveredOrAmbiguousCsFiles: readonly string[];
  readonly missingUnityReferences: readonly string[];
  readonly unresolvedHintPaths: readonly string[];
  readonly unverifiedReferences?: readonly string[];
  readonly unverifiedImports?: readonly string[];
  readonly asmdefFilesDetected: readonly string[];
  readonly defineConstantsDetected: readonly string[];
  /** False whenever coverage is incomplete, references are broken/unverified, or explicit includes omit new .cs files. */
  readonly canProduceCompleteRoslynCoverage: boolean;
  readonly coverageReasons: readonly string[];
}

export interface StaticCheckStageResult {
  readonly stage: StaticCheckStageName;
  readonly outcome: StaticCheckStageOutcome;
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly reason: string;
  readonly nonExecutionReason?: string;
  /** True when the underlying compiler/editor process started and was terminated due to timeout. */
  readonly timedOut?: boolean;
  /** Deterministic classification of how the underlying process ended, when applicable. */
  readonly terminationKind?: ProcessTerminationKind;
  /** Exact .csproj project(s) compiled during roslyn_precheck when executed. */
  readonly builtProjects?: readonly string[];
  readonly coverage?: CsprojCoverageAnalysis;
  readonly diagnostics: DiagnosticSliceResult | null;
}

export interface StaticCheckRunInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly worktreePath: string;
  /** Path to the Unity project directory inside the worktree (defaults to worktreePath). */
  readonly unityProjectPath?: string;
  readonly taskScope: readonly string[];
  readonly candidatePaths?: readonly string[];
  readonly unityReceipts?: readonly TrustedUnityOperationReceipt[];
  readonly actor: string;
  /** Configured dotnet CLI executable (defaults to "dotnet"). */
  readonly dotnetExecutablePath?: string;
  /** Configured Unity.exe path for authoritative batchmode compilation. */
  readonly unityExecutablePath?: string;
  /** Batchmode timeout in milliseconds (defaults to 600_000). */
  readonly unityBatchmodeTimeoutMs?: number;
  /** Directory for temporary Unity -logFile outputs (defaults to OS tmpdir). */
  readonly unityLogDirectory?: string;
  /** Max UTF-8 bytes for sliced diagnostics (defaults to 8192). */
  readonly errorSliceMaxBytes?: number;
  /** Whether authoritative Unity compilation is mandatory for this task (defaults to true). */
  readonly requireUnityCompile?: boolean;
  /** Optional explicit list of changed .cs files (auto-detected from Git diff if omitted). */
  readonly changedCsFiles?: readonly string[];
  /** Optional abort signal (e.g., from lease heartbeat failure) to stop/isolate running compilation. */
  readonly abortSignal?: AbortSignal;
}

export interface StaticCheckRunResult {
  readonly schemaVersion: typeof STATIC_CHECK_RESULT_SCHEMA_VERSION;
  readonly overallOutcome: OverallStaticCheckOutcome;
  /** Mapped persistence status compatible with tasks.static_check_status. */
  readonly persistedStatus: StaticCheckStatus;
  readonly authoritativeStage: StaticCheckStageName;
  /** True ONLY when overallOutcome === "PASS" (never true from Roslyn alone when Unity is required). */
  readonly canCommit: boolean;
  readonly summary: string;
  readonly guardrailEvaluation: GuardrailEvaluationResult;
  readonly stages: readonly StaticCheckStageResult[];
  readonly diagnostics: DiagnosticSliceResult | null;
}

export interface ProcessExecutionOutput {
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly spawnError?: string;
  /** True when the process was aborted via AbortSignal (e.g., lease renewal/fencing loss). */
  readonly aborted?: boolean;
  /** True when the process started and was terminated due to timeoutMs expiration. */
  readonly timedOut?: boolean;
  /** OS termination signal when terminated by signal (e.g., SIGTERM). */
  readonly signal?: string | null;
  /** Explicit deterministic process termination classification. */
  readonly terminationKind?: ProcessTerminationKind;
}

export interface CommandProcessRunner {
  run(
    executable: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly abortSignal?: AbortSignal;
      readonly env?: Readonly<Record<string, string | undefined>>;
      readonly envProfile?: SubprocessEnvProfile;
      readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
      readonly ephemeralSigningEnv?: Readonly<Record<string, string>>;
      readonly excludedEnvKeys?: readonly string[];
    }
  ): Promise<ProcessExecutionOutput>;
}

export interface UnityBatchmodeCompileContext {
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
 * Decisive Unity Editor batchmode compilation hook (FCT-P0-12 contract;
 * extended with full Editor Builder execution in FCT-P1-03).
 */
export interface UnityBatchmodeCompileHook {
  runUnityCompile(context: UnityBatchmodeCompileContext): Promise<StaticCheckStageResult>;
}
