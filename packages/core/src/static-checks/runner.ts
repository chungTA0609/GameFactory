import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { extractBoundedDiagnostics } from "../diagnostics/slicer.js";
import type { ScopeDiffGuardrails } from "../guardrails/diff-guardrails.js";
import type { StaticCheckStatus } from "../repositories/types.js";
import { analyzeUnityCsprojCoverage } from "./csproj-analyzer.js";
import {
  STATIC_CHECK_RESULT_SCHEMA_VERSION,
  type CommandProcessRunner,
  type OverallStaticCheckOutcome,
  type ProcessExecutionOutput,
  type StaticCheckRunInput,
  type StaticCheckRunResult,
  type StaticCheckStageResult,
  type UnityBatchmodeCompileContext,
  type UnityBatchmodeCompileHook
} from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_BATCHMODE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_DOTNET_TIMEOUT_MS = 3 * 60 * 1000;
const DEFAULT_ERROR_SLICE_MAX_BYTES = 8 * 1024;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errObj = error as { code?: unknown; name?: unknown };
  return errObj.code === "ABORT_ERR" || errObj.name === "AbortError";
}

function abortReasonMessage(signal?: AbortSignal): string {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason.message;
  }
  if (typeof reason === "string" && reason.trim().length > 0) {
    return reason.trim();
  }
  return "Execution aborted via AbortSignal (lease fencing/heartbeat lost).";
}

function mapChangedCsFilesToUnityRoot(
  worktreePath: string,
  unityProjectPath: string,
  repoRelativeChangedPaths: readonly string[]
): readonly string[] {
  const relUnity = relative(resolve(worktreePath), resolve(unityProjectPath))
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  const hasSubdirPrefix =
    relUnity.length > 0 && relUnity !== "." && !relUnity.startsWith("..") && !isAbsolute(relUnity);
  const prefixWithSlash = hasSubdirPrefix ? `${relUnity}/` : "";
  const prefixCompare =
    process.platform === "win32" ? prefixWithSlash.toLowerCase() : prefixWithSlash;

  return repoRelativeChangedPaths
    .filter((p) => p.toLowerCase().endsWith(".cs"))
    .map((raw) => {
      const normalized = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
      if (!hasSubdirPrefix) {
        return normalized;
      }
      const candidateCompare = process.platform === "win32" ? normalized.toLowerCase() : normalized;
      if (candidateCompare.startsWith(prefixCompare)) {
        return normalized.slice(prefixWithSlash.length);
      }
      return normalized;
    });
}

export class ChildProcessCommandRunner implements CommandProcessRunner {
  public async run(
    executable: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly timeoutMs: number; readonly abortSignal?: AbortSignal }
  ): Promise<ProcessExecutionOutput> {
    if (options.abortSignal?.aborted === true) {
      return {
        executed: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: 0,
        aborted: true,
        spawnError: abortReasonMessage(options.abortSignal)
      };
    }

    const start = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync(executable, [...args], {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        ...(options.abortSignal !== undefined ? { signal: options.abortSignal } : {})
      });
      return {
        executed: true,
        exitCode: 0,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        durationMs: Date.now() - start
      };
    } catch (error) {
      const errObj = error as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        message?: unknown;
      };
      if (isAbortFailure(error, options.abortSignal)) {
        return {
          executed: false,
          exitCode: null,
          stdout: typeof errObj.stdout === "string" ? errObj.stdout : "",
          stderr: typeof errObj.stderr === "string" ? errObj.stderr : "",
          durationMs: Date.now() - start,
          aborted: true,
          spawnError: abortReasonMessage(options.abortSignal)
        };
      }
      if (typeof errObj.code === "number") {
        return {
          executed: true,
          exitCode: errObj.code,
          stdout: typeof errObj.stdout === "string" ? errObj.stdout : "",
          stderr: typeof errObj.stderr === "string" ? errObj.stderr : "",
          durationMs: Date.now() - start
        };
      }
      return {
        executed: false,
        exitCode: null,
        stdout: typeof errObj.stdout === "string" ? errObj.stdout : "",
        stderr: typeof errObj.stderr === "string" ? errObj.stderr : "",
        durationMs: Date.now() - start,
        spawnError: typeof errObj.message === "string" ? errObj.message : "Process failed to spawn"
      };
    }
  }
}

/**
 * Default P0-12 Unity batchmode compilation hook invoking:
 * `Unity.exe -batchmode -quit -projectPath <unityProjectPath> -logFile <temporary-log-path>`
 *
 * Returns BLOCKED / NOT_VERIFIED if Unity.exe or a valid Unity project is unavailable;
 * NEVER fabricates PASS from file existence or Roslyn precheck alone.
 * Full Unity Editor Builder integration is implemented in FCT-P1-03.
 */
export class UnityBatchmodeCliHook implements UnityBatchmodeCompileHook {
  readonly #runner: CommandProcessRunner;

  public constructor(runner: CommandProcessRunner = new ChildProcessCommandRunner()) {
    this.#runner = runner;
  }

  public async runUnityCompile(
    context: UnityBatchmodeCompileContext
  ): Promise<StaticCheckStageResult> {
    if (context.abortSignal?.aborted === true) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `Unity batchmode compilation aborted before launch: ${abortReasonMessage(context.abortSignal)}`,
        nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
        diagnostics: null
      };
    }

    if (
      context.unityExecutablePath === undefined ||
      context.unityExecutablePath.trim().length === 0
    ) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason:
          "Unity executable path is not configured; authoritative Unity batchmode compilation cannot run (never substituting dotnet build PASS).",
        nonExecutionReason: "UNITY_EXECUTABLE_NOT_CONFIGURED",
        diagnostics: null
      };
    }

    const unityExe = resolve(context.unityExecutablePath);
    if (!existsSync(unityExe)) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `Configured Unity executable does not exist at "${unityExe}".`,
        nonExecutionReason: "UNITY_EXECUTABLE_NOT_FOUND",
        diagnostics: null
      };
    }

    const projectRoot = resolve(context.unityProjectPath);
    const projectVersionFile = resolve(projectRoot, "ProjectSettings", "ProjectVersion.txt");
    if (!existsSync(projectVersionFile)) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `Unity project path "${projectRoot}" is missing ProjectSettings/ProjectVersion.txt; refusing to claim Unity compilation.`,
        nonExecutionReason: "UNITY_PROJECT_INVALID",
        diagnostics: null
      };
    }

    const logDir = resolve(context.logDirectory ?? tmpdir());
    mkdirSync(logDir, { recursive: true });
    const tempLogPath = resolve(logDir, `factory-unity-compile-${randomUUID()}.log`);

    const proc = await this.#runner.run(
      unityExe,
      ["-batchmode", "-quit", "-projectPath", projectRoot, "-logFile", tempLogPath],
      {
        cwd: projectRoot,
        timeoutMs: context.timeoutMs,
        ...(context.abortSignal !== undefined ? { abortSignal: context.abortSignal } : {})
      }
    );

    let logText = "";
    if (existsSync(tempLogPath)) {
      try {
        logText = readFileSync(tempLogPath, "utf8");
      } catch {
        logText = "";
      }
      try {
        rmSync(tempLogPath, { force: true });
      } catch {
        // Ignore cleanup failures on locked temp files.
      }
    }

    const combinedOutput = [proc.stderr, proc.stdout, logText].filter((s) => s.length > 0).join("\n");

    if (proc.aborted === true) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: proc.durationMs,
        reason: `Unity batchmode compilation aborted to prevent unsafe concurrent writes: ${proc.spawnError ?? abortReasonMessage(context.abortSignal)}`,
        nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
        diagnostics: null
      };
    }

    if (!proc.executed) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: proc.durationMs,
        reason: `Failed to execute Unity batchmode process: ${proc.spawnError ?? "unknown error"}.`,
        nonExecutionReason: "UNITY_SPAWN_FAILED",
        diagnostics: null
      };
    }

    if (proc.exitCode === 0) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "PASS",
        executed: true,
        exitCode: 0,
        durationMs: proc.durationMs,
        reason: "Unity Editor -batchmode -quit import/compile exited with code 0.",
        diagnostics: null
      };
    }

    const diagnostics = extractBoundedDiagnostics({
      rawOutput: combinedOutput,
      sourceKind: "unity_batchmode",
      maxBytes: context.errorSliceMaxBytes,
      taskScopePrefixes: context.taskScope
    });

    return {
      stage: "unity_batchmode_compile",
      outcome: "FAIL",
      executed: true,
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      reason: `Unity Editor -batchmode -quit exited with code ${String(proc.exitCode)}.`,
      diagnostics
    };
  }
}

function mapOutcomeToPersistedStatus(outcome: OverallStaticCheckOutcome): StaticCheckStatus {
  switch (outcome) {
    case "PASS":
      return "pass";
    case "FAIL":
      return "fail";
    case "BLOCKED":
    case "NOT_VERIFIED":
      return "blocked";
  }
}

/**
 * Deterministic 0-LLM Static Check Runner (ADR-04, ADR-05, FCT-P0-12).
 *
 * Mandatory stage sequence:
 * 1. `scope_diff_guardrails` (FCT-P0-08 ScopeDiffGuardrails)
 * 2. `roslyn_precheck` (`dotnet build` when `.csproj` references are valid; marks `PARTIAL`
 *    or `NOT_APPLICABLE` if new `.cs` files are omitted from explicit `<Compile Include>`
 *    lists or Unity references are missing — NEVER fabricates a full PASS)
 * 3. `unity_batchmode_compile` (authoritative Unity CLI hook; missing Unity yields
 *    `BLOCKED` / `NOT_VERIFIED`, never PASS)
 *
 * Contains ZERO unit, functional, visual, or automated gameplay test execution.
 */
export class StaticCheckRunner {
  readonly #guardrails: ScopeDiffGuardrails;
  readonly #processRunner: CommandProcessRunner;
  readonly #unityHook: UnityBatchmodeCompileHook;

  public constructor(deps: {
    readonly guardrails: ScopeDiffGuardrails;
    readonly processRunner?: CommandProcessRunner;
    readonly unityHook?: UnityBatchmodeCompileHook;
  }) {
    this.#guardrails = deps.guardrails;
    this.#processRunner = deps.processRunner ?? new ChildProcessCommandRunner();
    this.#unityHook = deps.unityHook ?? new UnityBatchmodeCliHook(this.#processRunner);
  }

  public async run(input: StaticCheckRunInput): Promise<StaticCheckRunResult> {
    const stages: StaticCheckStageResult[] = [];
    const errorSliceMaxBytes = input.errorSliceMaxBytes ?? DEFAULT_ERROR_SLICE_MAX_BYTES;
    const unityProjectPath = input.unityProjectPath ?? input.worktreePath;
    const requireUnityCompile = input.requireUnityCompile ?? true;

    // Stage 1: Scope & diff guardrails (P0-08) — mandatory and non-bypassable.
    const guardStart = Date.now();
    const guardrailEvaluation = await this.#guardrails.evaluateWorktreeChanges({
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      taskId: input.taskId,
      taskKey: input.taskKey,
      attemptId: input.attemptId,
      worktreePath: input.worktreePath,
      taskScope: input.taskScope,
      ...(input.candidatePaths !== undefined ? { candidatePaths: input.candidatePaths } : {}),
      ...(input.unityReceipts !== undefined ? { unityReceipts: input.unityReceipts } : {}),
      actor: input.actor,
      persistAuditEvidence: true
    });

    const guardDiagnostics = guardrailEvaluation.allowed
      ? null
      : extractBoundedDiagnostics({
          rawOutput: guardrailEvaluation.violations
            .map((v) => `${v.code} (${v.path || "policy"}): ${v.message}`)
            .join("\n"),
          sourceKind: "guardrail",
          maxBytes: errorSliceMaxBytes,
          taskScopePrefixes: input.taskScope
        });

    const guardStage: StaticCheckStageResult = {
      stage: "scope_diff_guardrails",
      outcome: guardrailEvaluation.allowed ? "PASS" : "FAIL",
      executed: true,
      exitCode: guardrailEvaluation.allowed ? 0 : 1,
      durationMs: Date.now() - guardStart,
      reason: guardrailEvaluation.evidence.summary,
      diagnostics: guardDiagnostics
    };
    stages.push(guardStage);

    if (!guardrailEvaluation.allowed) {
      return {
        schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
        overallOutcome: "FAIL",
        persistedStatus: "fail",
        authoritativeStage: "scope_diff_guardrails",
        canCommit: false,
        summary: `Static Check FAILED at stage scope_diff_guardrails: ${guardrailEvaluation.evidence.summary}`,
        guardrailEvaluation,
        stages,
        diagnostics: guardDiagnostics
      };
    }

    if (input.abortSignal?.aborted === true) {
      const reason = `Static Check BLOCKED before Roslyn precheck: ${abortReasonMessage(input.abortSignal)}`;
      return {
        schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
        overallOutcome: "BLOCKED",
        persistedStatus: "blocked",
        authoritativeStage: "scope_diff_guardrails",
        canCommit: false,
        summary: reason,
        guardrailEvaluation,
        stages,
        diagnostics: null
      };
    }

    // Stage 2: Roslyn / dotnet build precheck (fast precheck; NEVER replaces Unity compile).
    const changedCsFiles =
      input.changedCsFiles ??
      mapChangedCsFilesToUnityRoot(
        input.worktreePath,
        unityProjectPath,
        guardrailEvaluation.diff.allChangedPaths
      );

    const roslynStage = await this.#runRoslynPrecheckStage({
      unityProjectPath,
      changedCsFiles,
      dotnetExecutablePath: input.dotnetExecutablePath ?? "dotnet",
      errorSliceMaxBytes,
      taskScope: input.taskScope,
      ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {})
    });
    stages.push(roslynStage);

    if (roslynStage.outcome === "BLOCKED") {
      return {
        schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
        overallOutcome: "BLOCKED",
        persistedStatus: "blocked",
        authoritativeStage: "roslyn_precheck",
        canCommit: false,
        summary: `Static Check BLOCKED at roslyn_precheck: ${roslynStage.reason}`,
        guardrailEvaluation,
        stages,
        diagnostics: roslynStage.diagnostics
      };
    }

    if (roslynStage.outcome === "FAIL") {
      return {
        schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
        overallOutcome: "FAIL",
        persistedStatus: "fail",
        authoritativeStage: "roslyn_precheck",
        canCommit: false,
        summary: `Static Check FAILED fast at Roslyn precheck (exit ${String(roslynStage.exitCode)}): ${roslynStage.reason}`,
        guardrailEvaluation,
        stages,
        diagnostics: roslynStage.diagnostics
      };
    }

    // Stage 3: Authoritative Unity Editor batchmode compile/import hook.
    if (!requireUnityCompile) {
      const skippedUnity: StaticCheckStageResult = {
        stage: "unity_batchmode_compile",
        outcome: "NOT_APPLICABLE",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: "Unity batchmode compile explicitly marked not required for this task.",
        nonExecutionReason: "UNITY_NOT_REQUIRED_BY_CALLER",
        diagnostics: null
      };
      stages.push(skippedUnity);

      // Even when Unity is not required, incomplete Roslyn coverage on .cs files cannot yield PASS.
      if (changedCsFiles.length > 0 && roslynStage.outcome !== "PASS") {
        return {
          schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
          overallOutcome: "NOT_VERIFIED",
          persistedStatus: "blocked",
          authoritativeStage: "roslyn_precheck",
          canCommit: false,
          summary: `C# changes could not be fully verified (Roslyn=${roslynStage.outcome}, Unity not required); refusing false PASS.`,
          guardrailEvaluation,
          stages,
          diagnostics: roslynStage.diagnostics
        };
      }

      return {
        schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
        overallOutcome: "PASS",
        persistedStatus: "pass",
        authoritativeStage: "scope_diff_guardrails",
        canCommit: true,
        summary: "Static Check PASSED (scope/diff guardrails verified; Unity compile not required).",
        guardrailEvaluation,
        stages,
        diagnostics: null
      };
    }

    const unityStage = await this.#unityHook.runUnityCompile({
      unityExecutablePath: input.unityExecutablePath,
      unityProjectPath,
      worktreePath: input.worktreePath,
      timeoutMs: input.unityBatchmodeTimeoutMs ?? DEFAULT_BATCHMODE_TIMEOUT_MS,
      ...(input.unityLogDirectory !== undefined ? { logDirectory: input.unityLogDirectory } : {}),
      errorSliceMaxBytes,
      taskScope: input.taskScope,
      ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {})
    });
    stages.push(unityStage);

    let overallOutcome: OverallStaticCheckOutcome;
    if (unityStage.outcome === "PASS") {
      overallOutcome = "PASS";
    } else if (unityStage.outcome === "FAIL") {
      overallOutcome = "FAIL";
    } else if (unityStage.outcome === "NOT_VERIFIED") {
      overallOutcome = "NOT_VERIFIED";
    } else {
      overallOutcome = "BLOCKED";
    }

    const summary =
      overallOutcome === "PASS"
        ? `Static Check PASSED (guardrails=PASS, roslyn=${roslynStage.outcome}, unity_batchmode=PASS exit 0).`
        : `Static Check ${overallOutcome} at authoritative unity_batchmode_compile (roslyn=${roslynStage.outcome}, unity=${unityStage.outcome}): ${unityStage.reason}`;

    return {
      schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
      overallOutcome,
      persistedStatus: mapOutcomeToPersistedStatus(overallOutcome),
      authoritativeStage: "unity_batchmode_compile",
      canCommit: overallOutcome === "PASS",
      summary,
      guardrailEvaluation,
      stages,
      diagnostics: unityStage.diagnostics
    };
  }

  async #runRoslynPrecheckStage(input: {
    readonly unityProjectPath: string;
    readonly changedCsFiles: readonly string[];
    readonly dotnetExecutablePath: string;
    readonly errorSliceMaxBytes: number;
    readonly taskScope: readonly string[];
    readonly abortSignal?: AbortSignal;
  }): Promise<StaticCheckStageResult> {
    if (input.changedCsFiles.length === 0) {
      return {
        stage: "roslyn_precheck",
        outcome: "NOT_APPLICABLE",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: "No changed .cs files require Roslyn precheck.",
        nonExecutionReason: "NO_CSHARP_CHANGES",
        diagnostics: null
      };
    }

    const coverage = analyzeUnityCsprojCoverage({
      unityProjectRoot: input.unityProjectPath,
      changedCsFiles: input.changedCsFiles
    });

    if (
      coverage.csprojFilesScanned.length === 0 ||
      coverage.missingUnityReferences.length > 0
    ) {
      return {
        stage: "roslyn_precheck",
        outcome: "NOT_APPLICABLE",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `Roslyn precheck not applicable: ${coverage.coverageReasons.join(" ")}`,
        nonExecutionReason: "INVALID_OR_MISSING_CSPROJ_REFERENCES",
        coverage,
        diagnostics: null
      };
    }

    // If explicit <Compile Include> lists omit EVERY changed .cs file, running dotnet build
    // cannot check any of them -> mark NOT_APPLICABLE immediately (never false PASS).
    if (
      coverage.usesExplicitCompileIncludes &&
      coverage.coveredCsFiles.length === 0 &&
      coverage.missingFromCompileInclude.length > 0
    ) {
      return {
        stage: "roslyn_precheck",
        outcome: "NOT_APPLICABLE",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `None of the changed/new .cs files are included in explicit .csproj <Compile Include> lists (${coverage.missingFromCompileInclude.join(", ")}); Unity batchmode compilation must decide.`,
        nonExecutionReason: "ALL_NEW_CS_FILES_OMITTED_FROM_CSPROJ",
        coverage,
        diagnostics: null
      };
    }

    // Build EVERY buildable .csproj that owns one or more changed .cs files (e.g., both
    // Assembly-CSharp.csproj and Assembly-CSharp-Editor.csproj when both are touched).
    const buildableOwningProjects = coverage.projectCoverages.filter(
      (project) => project.matchedCsFiles.length > 0 && project.buildable
    );

    if (buildableOwningProjects.length === 0) {
      return {
        stage: "roslyn_precheck",
        outcome: "NOT_APPLICABLE",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `No buildable owning .csproj found for changed .cs file(s): ${coverage.coverageReasons.join(" ")}`,
        nonExecutionReason: "INVALID_OR_MISSING_CSPROJ_REFERENCES",
        coverage,
        diagnostics: null
      };
    }

    const builtProjects: string[] = [];
    const compiledCsFiles = new Set<string>();
    let totalDurationMs = 0;

    for (const project of buildableOwningProjects) {
      if (input.abortSignal?.aborted === true) {
        return {
          stage: "roslyn_precheck",
          outcome: "BLOCKED",
          executed: builtProjects.length > 0,
          exitCode: null,
          durationMs: totalDurationMs,
          reason: `Roslyn precheck aborted before building ${project.csprojFile}: ${abortReasonMessage(input.abortSignal)}`,
          nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
          ...(builtProjects.length > 0 ? { builtProjects } : {}),
          coverage,
          diagnostics: null
        };
      }

      const proc = await this.#processRunner.run(
        input.dotnetExecutablePath,
        ["build", project.csprojFile, "--no-restore", "-nologo", "-v", "minimal"],
        {
          cwd: coverage.unityProjectRoot,
          timeoutMs: DEFAULT_DOTNET_TIMEOUT_MS,
          ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {})
        }
      );
      totalDurationMs += proc.durationMs;

      if (proc.aborted === true) {
        return {
          stage: "roslyn_precheck",
          outcome: "BLOCKED",
          executed: builtProjects.length > 0,
          exitCode: null,
          durationMs: totalDurationMs,
          reason: `Roslyn precheck aborted while building ${project.csprojFile}: ${proc.spawnError ?? abortReasonMessage(input.abortSignal)}`,
          nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
          ...(builtProjects.length > 0 ? { builtProjects } : {}),
          coverage,
          diagnostics: null
        };
      }

      if (!proc.executed) {
        return {
          stage: "roslyn_precheck",
          outcome: "NOT_VERIFIED",
          executed: builtProjects.length > 0,
          exitCode: null,
          durationMs: totalDurationMs,
          reason: `dotnet CLI unavailable while building ${project.csprojFile} (${proc.spawnError ?? "failed to spawn"}); deferring to authoritative Unity compilation.`,
          nonExecutionReason: "DOTNET_UNAVAILABLE",
          ...(builtProjects.length > 0 ? { builtProjects } : {}),
          coverage,
          diagnostics: null
        };
      }

      builtProjects.push(project.csprojFile);

      if (proc.exitCode !== 0) {
        const diagnostics = extractBoundedDiagnostics({
          rawOutput: `${proc.stdout}\n${proc.stderr}`,
          sourceKind: "roslyn",
          maxBytes: input.errorSliceMaxBytes,
          taskScopePrefixes: input.taskScope
        });
        return {
          stage: "roslyn_precheck",
          outcome: "FAIL",
          executed: true,
          exitCode: proc.exitCode,
          durationMs: totalDurationMs,
          reason: `dotnet build ${project.csprojFile} failed with exit code ${String(proc.exitCode)}.`,
          builtProjects,
          coverage,
          diagnostics
        };
      }

      for (const csFile of project.matchedCsFiles) {
        compiledCsFiles.add(csFile);
      }
    }

    const uncompiledChangedCsFiles = coverage.checkedCsFiles.filter(
      (csFile) => !compiledCsFiles.has(csFile)
    );

    // CRITICAL FCT-P0-12 INVARIANT:
    // NEVER report full Roslyn PASS unless EVERY changed .cs file was compiled by an executed
    // owning .csproj that exited 0 with complete coverage and zero asmdef uncertainty.
    if (
      uncompiledChangedCsFiles.length > 0 ||
      !coverage.canProduceCompleteRoslynCoverage ||
      coverage.missingFromCompileInclude.length > 0 ||
      coverage.uncoveredOrAmbiguousCsFiles.length > 0 ||
      coverage.asmdefFilesDetected.length > 0
    ) {
      const partialDetail =
        uncompiledChangedCsFiles.length > 0
          ? `Uncompiled changed .cs file(s): ${uncompiledChangedCsFiles.join(", ")}. ${coverage.coverageReasons.join(" ")}`
          : coverage.coverageReasons.join(" ");
      return {
        stage: "roslyn_precheck",
        outcome: "PARTIAL",
        executed: true,
        exitCode: 0,
        durationMs: totalDurationMs,
        reason: `dotnet build [${builtProjects.join(", ")}] exited 0, but Roslyn coverage is PARTIAL (not a full project compile PASS): ${partialDetail}`,
        builtProjects,
        coverage,
        diagnostics: null
      };
    }

    return {
      stage: "roslyn_precheck",
      outcome: "PASS",
      executed: true,
      exitCode: 0,
      durationMs: totalDurationMs,
      reason: `dotnet build [${builtProjects.join(", ")}] precheck exited 0 across all ${compiledCsFiles.size} changed .cs file(s); proceeding to authoritative Unity compile.`,
      builtProjects,
      coverage,
      diagnostics: null
    };
  }
}
