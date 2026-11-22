import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  buildSanitizedSubprocessEnv,
  type SubprocessEnvProfile
} from "@game-factory/contracts";
import { redactSecretsFromText } from "../config/secrets.js";
import { extractBoundedDiagnostics } from "../diagnostics/slicer.js";
import type { ScopeDiffGuardrails } from "../guardrails/diff-guardrails.js";
import {
  canonicalizeWorktreeRoot,
  inspectPathInCanonicalWorktree,
  normalizeForFsCompare,
  validateConcreteRelativePath
} from "../guardrails/path-guard.js";
import type { StaticCheckStatus } from "../repositories/types.js";
import { analyzeUnityCsprojCoverage } from "./csproj-analyzer.js";
import {
  STATIC_CHECK_RESULT_SCHEMA_VERSION,
  type CommandProcessRunner,
  type OverallStaticCheckOutcome,
  type ProcessExecutionOutput,
  type ProcessTerminationKind,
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
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

const SPAWN_FAILURE_ERROR_CODES = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ENOEXEC",
  "EISDIR",
  "E2BIG",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "EINVAL",
  "UNKNOWN"
]);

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
    return redactSecretsFromText(reason.message);
  }
  if (typeof reason === "string" && reason.trim().length > 0) {
    return redactSecretsFromText(reason.trim());
  }
  return "Execution aborted via AbortSignal (lease fencing/heartbeat lost).";
}

function isAbsoluteOrDrivePath(raw: string): boolean {
  return (
    isAbsolute(raw) ||
    WINDOWS_DRIVE_PATTERN.test(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("\\")
  );
}

type CanonicalUnityRootResolution =
  | {
      readonly ok: true;
      readonly canonicalWorktreeRoot: string;
      readonly canonicalUnityRoot: string;
      readonly unityRelativePrefix: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function resolveCanonicalUnityRootInWorktree(
  worktreePath: string,
  unityProjectPath: string
): CanonicalUnityRootResolution {
  const rootCheck = canonicalizeWorktreeRoot(worktreePath);
  if (!rootCheck.ok) {
    return { ok: false, reason: rootCheck.reason };
  }
  const canonicalWorktreeRoot = rootCheck.canonicalRoot;
  const trimmedUnity = unityProjectPath.trim();
  if (trimmedUnity.length === 0 || trimmedUnity === ".") {
    return {
      ok: true,
      canonicalWorktreeRoot,
      canonicalUnityRoot: canonicalWorktreeRoot,
      unityRelativePrefix: ""
    };
  }

  let rawRelUnity: string;
  if (isAbsoluteOrDrivePath(trimmedUnity)) {
    const resolvedUnity = resolve(trimmedUnity);
    const resolvedWorktree = resolve(worktreePath);
    if (
      normalizeForFsCompare(resolvedUnity) === normalizeForFsCompare(canonicalWorktreeRoot) ||
      normalizeForFsCompare(resolvedUnity) === normalizeForFsCompare(resolvedWorktree)
    ) {
      return {
        ok: true,
        canonicalWorktreeRoot,
        canonicalUnityRoot: canonicalWorktreeRoot,
        unityRelativePrefix: ""
      };
    }

    const relFromCanonical = relative(canonicalWorktreeRoot, resolvedUnity);
    const relFromLexical = relative(resolvedWorktree, resolvedUnity);
    const candidateRel =
      !relFromCanonical.startsWith("..") && !isAbsolute(relFromCanonical)
        ? relFromCanonical
        : !relFromLexical.startsWith("..") && !isAbsolute(relFromLexical)
          ? relFromLexical
          : null;

    if (candidateRel === null) {
      return {
        ok: false,
        reason: `Configured Unity project path "${unityProjectPath}" escapes authorized worktree "${canonicalWorktreeRoot}".`
      };
    }
    rawRelUnity = candidateRel;
  } else {
    rawRelUnity = trimmedUnity;
  }

  const normalizedRel = rawRelUnity.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalizedRel.length === 0 || normalizedRel === ".") {
    return {
      ok: true,
      canonicalWorktreeRoot,
      canonicalUnityRoot: canonicalWorktreeRoot,
      unityRelativePrefix: ""
    };
  }

  const lexical = validateConcreteRelativePath(normalizedRel);
  if (lexical.normalized === null) {
    return {
      ok: false,
      reason: `Unity project path "${unityProjectPath}" is invalid: ${lexical.violations.map((v) => v.message).join("; ")}`
    };
  }

  const inspection = inspectPathInCanonicalWorktree(canonicalWorktreeRoot, lexical.normalized);
  if (!inspection.safe) {
    return {
      ok: false,
      reason: `Unity project path "${unityProjectPath}" failed canonical worktree/symlink verification: ${inspection.violations.map((v) => v.message).join("; ")}`
    };
  }
  if (
    !inspection.existsOnDisk ||
    inspection.leafKind !== "directory" ||
    inspection.canonicalAbsolutePath === null
  ) {
    return {
      ok: false,
      reason: `Unity project path "${unityProjectPath}" does not resolve to an existing directory inside worktree "${canonicalWorktreeRoot}".`
    };
  }

  return {
    ok: true,
    canonicalWorktreeRoot,
    canonicalUnityRoot: inspection.canonicalAbsolutePath,
    unityRelativePrefix: lexical.normalized
  };
}

type MapChangedCsFilesResult =
  | {
      readonly ok: true;
      readonly canonicalWorktreeRoot: string;
      readonly canonicalUnityRoot: string;
      readonly unityRelativePrefix: string;
      readonly mappedCsFiles: readonly string[];
      readonly outsideUnityCsFiles: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/**
 * Single authoritative C# path rebasing helper (H-08 + M-05):
 * - Canonicalizes worktree and Unity project roots while enforcing symlink/junction boundaries.
 * - Supports both root-level (`unityRelativePrefix === ""`) and subdirectory (e.g. `"unity"`)
 *   Unity projects.
 * - Rejects `.cs` paths outside the actual Unity project instead of silently aliasing them
 *   onto Unity-relative `.csproj` entries.
 */
function mapChangedCsFilesToUnityRoot(
  worktreePath: string,
  unityProjectPath: string,
  candidatePaths: readonly string[],
  sourceMode: "repo_relative" | "explicit" = "repo_relative"
): MapChangedCsFilesResult {
  const rootResolution = resolveCanonicalUnityRootInWorktree(worktreePath, unityProjectPath);
  if (!rootResolution.ok) {
    return rootResolution;
  }

  const { canonicalWorktreeRoot, canonicalUnityRoot, unityRelativePrefix } = rootResolution;
  const hasSubdirPrefix = unityRelativePrefix.length > 0;
  const prefixWithSlash = hasSubdirPrefix ? `${unityRelativePrefix}/` : "";
  const prefixCompare =
    process.platform === "win32" ? prefixWithSlash.toLowerCase() : prefixWithSlash;

  const mappedCsFiles: string[] = [];
  const mappedKeys = new Set<string>();
  const outsideUnityCsFiles: string[] = [];
  const outsideKeys = new Set<string>();

  const recordMapped = (unityRel: string): void => {
    const key = process.platform === "win32" ? unityRel.toLowerCase() : unityRel;
    if (!mappedKeys.has(key)) {
      mappedKeys.add(key);
      mappedCsFiles.push(unityRel);
    }
  };

  const recordOutside = (label: string): void => {
    const key = process.platform === "win32" ? label.toLowerCase() : label;
    if (!outsideKeys.has(key)) {
      outsideKeys.add(key);
      outsideUnityCsFiles.push(label);
    }
  };

  for (const raw of candidatePaths) {
    const trimmed = raw.trim();
    if (!trimmed.toLowerCase().endsWith(".cs")) {
      continue;
    }

    const lexical = validateConcreteRelativePath(trimmed);
    if (lexical.normalized === null) {
      recordOutside(trimmed);
      continue;
    }
    const normalized = lexical.normalized;

    if (!hasSubdirPrefix) {
      const inspection = inspectPathInCanonicalWorktree(canonicalUnityRoot, normalized);
      if (!inspection.safe || (inspection.existsOnDisk && inspection.leafKind !== "file")) {
        recordOutside(normalized);
        continue;
      }
      recordMapped(normalized);
      continue;
    }

    const candidateCompare = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (candidateCompare.startsWith(prefixCompare)) {
      const unityRel = normalized.slice(prefixWithSlash.length);
      const unityLexical = validateConcreteRelativePath(unityRel);
      if (unityLexical.normalized === null) {
        recordOutside(normalized);
        continue;
      }
      const inspection = inspectPathInCanonicalWorktree(
        canonicalUnityRoot,
        unityLexical.normalized
      );
      if (!inspection.safe || (inspection.existsOnDisk && inspection.leafKind !== "file")) {
        recordOutside(normalized);
        continue;
      }
      recordMapped(unityLexical.normalized);
      continue;
    }

    if (sourceMode === "explicit") {
      // Explicit caller-supplied paths may already be Unity-relative (e.g. "Assets/Scripts/Player.cs")
      // ONLY when the file resolves unambiguously inside the canonical Unity project root and
      // does not collide with an outside-Unity file at the worktree root.
      const unityInspection = inspectPathInCanonicalWorktree(canonicalUnityRoot, normalized);
      const repoInspection = inspectPathInCanonicalWorktree(canonicalWorktreeRoot, normalized);
      if (
        unityInspection.safe &&
        unityInspection.existsOnDisk &&
        unityInspection.leafKind === "file" &&
        !repoInspection.existsOnDisk
      ) {
        recordMapped(normalized);
        continue;
      }
    }

    recordOutside(normalized);
  }

  return {
    ok: true,
    canonicalWorktreeRoot,
    canonicalUnityRoot,
    unityRelativePrefix,
    mappedCsFiles,
    outsideUnityCsFiles
  };
}

export class ChildProcessCommandRunner implements CommandProcessRunner {
  public async run(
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
  ): Promise<ProcessExecutionOutput> {
    if (options.abortSignal?.aborted === true) {
      return {
        executed: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: 0,
        aborted: true,
        timedOut: false,
        signal: null,
        terminationKind: "aborted",
        spawnError: abortReasonMessage(options.abortSignal)
      };
    }

    const start = Date.now();
    const ephemeralSecretValues =
      options.ephemeralSigningEnv !== undefined
        ? Object.values(options.ephemeralSigningEnv).filter((v) => v.length > 0)
        : [];
    try {
      const childEnv = buildSanitizedSubprocessEnv({
        profile: options.envProfile ?? "static_check",
        parentEnv: options.sourceEnv ?? process.env,
        ...(options.env !== undefined ? { additionalEnv: options.env } : {}),
        ...(options.ephemeralSigningEnv !== undefined
          ? { ephemeralSigningEnv: options.ephemeralSigningEnv }
          : {}),
        ...(options.excludedEnvKeys !== undefined
          ? { excludedKeys: options.excludedEnvKeys }
          : {}),
        platform: process.platform
      });
      const { stdout, stderr } = await execFileAsync(executable, [...args], {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        env: childEnv,
        ...(options.abortSignal !== undefined ? { signal: options.abortSignal } : {})
      });
      return {
        executed: true,
        exitCode: 0,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        durationMs: Date.now() - start,
        aborted: false,
        timedOut: false,
        signal: null,
        terminationKind: "succeeded"
      };
    } catch (error) {
      const durationMs = Date.now() - start;
      const errObj = error as {
        code?: unknown;
        syscall?: unknown;
        killed?: unknown;
        signal?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        message?: unknown;
      };
      const stdout = typeof errObj.stdout === "string" ? errObj.stdout : "";
      const stderr = typeof errObj.stderr === "string" ? errObj.stderr : "";
      const signal =
        typeof errObj.signal === "string" && errObj.signal.length > 0 ? errObj.signal : null;
      const killed = errObj.killed === true;
      const code = errObj.code;
      const syscall = typeof errObj.syscall === "string" ? errObj.syscall : null;
      const rawMessage =
        typeof errObj.message === "string" && errObj.message.trim().length > 0
          ? redactSecretsFromText(errObj.message, ephemeralSecretValues)
          : "Process execution failed";

      // 1. Abort via AbortSignal (e.g., lease heartbeat/fencing loss — H-09).
      if (isAbortFailure(error, options.abortSignal)) {
        const startedBeforeAbort =
          stdout.length > 0 || stderr.length > 0 || killed || signal !== null;
        return {
          executed: startedBeforeAbort,
          exitCode: null,
          stdout,
          stderr,
          durationMs,
          aborted: true,
          timedOut: false,
          signal,
          terminationKind: "aborted",
          spawnError: abortReasonMessage(options.abortSignal)
        };
      }

      const isMaxBufferExceeded = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const isExplicitSpawnFailure =
        !killed &&
        signal === null &&
        ((syscall !== null && syscall.toLowerCase().startsWith("spawn")) ||
          (typeof code === "string" && SPAWN_FAILURE_ERROR_CODES.has(code)));

      // 2. Spawn failure (binary missing, EACCES, ENOEXEC, bad cwd, etc.).
      if (isExplicitSpawnFailure) {
        return {
          executed: false,
          exitCode: null,
          stdout,
          stderr,
          durationMs,
          aborted: false,
          timedOut: false,
          signal: null,
          terminationKind: "spawn_failed",
          spawnError: rawMessage
        };
      }

      // 3. Timeout after process startup (execFile sets killed=true, code=null/ETIMEDOUT,
      //    and signal=SIGTERM/killSignal; preserve stdout/stderr evidence instead of spawn_failed).
      const isTimeoutFailure =
        !isMaxBufferExceeded &&
        (code === "ETIMEDOUT" ||
          (killed && options.timeoutMs > 0) ||
          (signal !== null && options.timeoutMs > 0 && durationMs >= options.timeoutMs));

      if (isTimeoutFailure) {
        return {
          executed: true,
          exitCode: typeof code === "number" ? code : null,
          stdout,
          stderr,
          durationMs,
          aborted: false,
          timedOut: true,
          signal,
          terminationKind: "timed_out",
          spawnError: rawMessage
        };
      }

      // 4. Process started and exited with a non-zero exit code.
      if (typeof code === "number") {
        return {
          executed: true,
          exitCode: code,
          stdout,
          stderr,
          durationMs,
          aborted: false,
          timedOut: false,
          signal,
          terminationKind: "non_zero_exit"
        };
      }

      // 5. Process started and was terminated externally by signal or exceeded stdio maxBuffer.
      if (signal !== null || isMaxBufferExceeded || stdout.length > 0 || stderr.length > 0) {
        return {
          executed: true,
          exitCode: null,
          stdout,
          stderr,
          durationMs,
          aborted: false,
          timedOut: false,
          signal,
          terminationKind: "signal_terminated",
          spawnError: rawMessage
        };
      }

      // 6. Fallback spawn failure when no process startup evidence exists.
      return {
        executed: false,
        exitCode: null,
        stdout,
        stderr,
        durationMs,
        aborted: false,
        timedOut: false,
        signal: null,
        terminationKind: "spawn_failed",
        spawnError: rawMessage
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
        timedOut: false,
        terminationKind: "aborted",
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

    const rootResolution = resolveCanonicalUnityRootInWorktree(
      context.worktreePath,
      context.unityProjectPath
    );
    if (!rootResolution.ok) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `Unity project path validation failed: ${redactSecretsFromText(rootResolution.reason)}`,
        nonExecutionReason: "UNITY_PROJECT_INVALID",
        diagnostics: null
      };
    }

    const projectRoot = rootResolution.canonicalUnityRoot;
    const projectVersionInspection = inspectPathInCanonicalWorktree(
      projectRoot,
      "ProjectSettings/ProjectVersion.txt"
    );
    if (
      !projectVersionInspection.safe ||
      !projectVersionInspection.existsOnDisk ||
      projectVersionInspection.leafKind !== "file"
    ) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: `Unity project path "${projectRoot}" is missing a valid regular ProjectSettings/ProjectVersion.txt; refusing to claim Unity compilation.`,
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
        envProfile: "unity_execution",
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
    const hasDiagnosticOutput = combinedOutput.trim().length > 0;
    const sliceDiagnostics = () =>
      hasDiagnosticOutput
        ? extractBoundedDiagnostics({
            rawOutput: combinedOutput,
            sourceKind: "unity_batchmode",
            maxBytes: context.errorSliceMaxBytes,
            taskScopePrefixes: context.taskScope
          })
        : null;

    if (proc.aborted === true || proc.terminationKind === "aborted") {
      const abortDetail = redactSecretsFromText(
        proc.spawnError ?? abortReasonMessage(context.abortSignal)
      );
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: proc.executed,
        exitCode: null,
        durationMs: proc.durationMs,
        timedOut: false,
        terminationKind: "aborted",
        reason: `Unity batchmode compilation aborted to prevent unsafe concurrent writes: ${abortDetail}`,
        nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
        diagnostics: sliceDiagnostics()
      };
    }

    if (proc.timedOut === true || proc.terminationKind === "timed_out") {
      const signalSuffix = proc.signal ? `, signal=${proc.signal}` : "";
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: true,
        exitCode: proc.exitCode,
        durationMs: proc.durationMs,
        timedOut: true,
        terminationKind: "timed_out",
        reason: `Unity Editor -batchmode -quit timed out after ${proc.durationMs}ms (limit ${context.timeoutMs}ms${signalSuffix}); refusing PASS.`,
        nonExecutionReason: "UNITY_BATCHMODE_TIMED_OUT",
        diagnostics: sliceDiagnostics()
      };
    }

    if (!proc.executed || proc.terminationKind === "spawn_failed") {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: proc.durationMs,
        timedOut: false,
        terminationKind: "spawn_failed",
        reason: `Failed to execute Unity batchmode process: ${redactSecretsFromText(proc.spawnError ?? "unknown error")}.`,
        nonExecutionReason: "UNITY_SPAWN_FAILED",
        diagnostics: null
      };
    }

    if (proc.exitCode === 0 && proc.terminationKind !== "signal_terminated") {
      return {
        stage: "unity_batchmode_compile",
        outcome: "PASS",
        executed: true,
        exitCode: 0,
        durationMs: proc.durationMs,
        timedOut: false,
        terminationKind: "succeeded",
        reason: "Unity Editor -batchmode -quit import/compile exited with code 0.",
        diagnostics: null
      };
    }

    const terminationKind: ProcessTerminationKind =
      proc.terminationKind === "signal_terminated" ? "signal_terminated" : "non_zero_exit";
    const diagnostics = extractBoundedDiagnostics({
      rawOutput: hasDiagnosticOutput
        ? combinedOutput
        : redactSecretsFromText(proc.spawnError ?? "Unity batchmode terminated without output."),
      sourceKind: "unity_batchmode",
      maxBytes: context.errorSliceMaxBytes,
      taskScopePrefixes: context.taskScope
    });

    const reason =
      terminationKind === "signal_terminated"
        ? `Unity Editor -batchmode -quit terminated abnormally (${proc.signal ? `signal ${proc.signal}` : redactSecretsFromText(proc.spawnError ?? "terminated")}).`
        : `Unity Editor -batchmode -quit exited with code ${String(proc.exitCode)}.`;

    return {
      stage: "unity_batchmode_compile",
      outcome: "FAIL",
      executed: true,
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      timedOut: false,
      terminationKind,
      reason,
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
    const csMapping = mapChangedCsFilesToUnityRoot(
      input.worktreePath,
      unityProjectPath,
      input.changedCsFiles ?? guardrailEvaluation.diff.allChangedPaths,
      input.changedCsFiles !== undefined ? "explicit" : "repo_relative"
    );

    if (!csMapping.ok) {
      const reason = `Invalid Unity project path for static check: ${redactSecretsFromText(csMapping.reason)}`;
      const invalidUnityStage: StaticCheckStageResult = {
        stage: "roslyn_precheck",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason,
        nonExecutionReason: "UNITY_PROJECT_PATH_INVALID",
        diagnostics: null
      };
      stages.push(invalidUnityStage);
      return {
        schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
        overallOutcome: "BLOCKED",
        persistedStatus: "blocked",
        authoritativeStage: "roslyn_precheck",
        canCommit: false,
        summary: `Static Check BLOCKED: ${reason}`,
        guardrailEvaluation,
        stages,
        diagnostics: null
      };
    }

    if (csMapping.outsideUnityCsFiles.length > 0) {
      const outsideSummary = `Changed C# file(s) reside outside configured Unity project root "${csMapping.unityRelativePrefix || "."}" or violate canonical worktree boundaries: ${csMapping.outsideUnityCsFiles.join(", ")}.`;
      const outsideDiagnostics = extractBoundedDiagnostics({
        rawOutput: csMapping.outsideUnityCsFiles
          .map(
            (p) =>
              `CS_OUTSIDE_UNITY_PROJECT (${p}): C# file is outside Unity project root "${csMapping.unityRelativePrefix || "."}".`
          )
          .join("\n"),
        sourceKind: "guardrail",
        maxBytes: errorSliceMaxBytes,
        taskScopePrefixes: input.taskScope
      });
      const outsideStage: StaticCheckStageResult = {
        stage: "roslyn_precheck",
        outcome: "FAIL",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: outsideSummary,
        nonExecutionReason: "CS_FILES_OUTSIDE_UNITY_PROJECT",
        diagnostics: outsideDiagnostics
      };
      stages.push(outsideStage);
      return {
        schemaVersion: STATIC_CHECK_RESULT_SCHEMA_VERSION,
        overallOutcome: "FAIL",
        persistedStatus: "fail",
        authoritativeStage: "roslyn_precheck",
        canCommit: false,
        summary: `Static Check FAILED: ${outsideSummary}`,
        guardrailEvaluation,
        stages,
        diagnostics: outsideDiagnostics
      };
    }

    const verifiedUnityProjectPath = csMapping.canonicalUnityRoot;
    const changedCsFiles = csMapping.mappedCsFiles;

    const roslynStage = await this.#runRoslynPrecheckStage({
      unityProjectPath: verifiedUnityProjectPath,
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
      unityProjectPath: verifiedUnityProjectPath,
      worktreePath: csMapping.canonicalWorktreeRoot,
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
          timedOut: false,
          terminationKind: "aborted",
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

      const combinedProcOutput = [proc.stdout, proc.stderr].filter((s) => s.length > 0).join("\n");
      const hasProcOutput = combinedProcOutput.trim().length > 0;
      const sliceRoslynDiagnostics = () =>
        hasProcOutput
          ? extractBoundedDiagnostics({
              rawOutput: combinedProcOutput,
              sourceKind: "roslyn",
              maxBytes: input.errorSliceMaxBytes,
              taskScopePrefixes: input.taskScope
            })
          : null;

      if (proc.aborted === true || proc.terminationKind === "aborted") {
        const abortDetail = redactSecretsFromText(
          proc.spawnError ?? abortReasonMessage(input.abortSignal)
        );
        return {
          stage: "roslyn_precheck",
          outcome: "BLOCKED",
          executed: builtProjects.length > 0 || proc.executed,
          exitCode: null,
          durationMs: totalDurationMs,
          timedOut: false,
          terminationKind: "aborted",
          reason: `Roslyn precheck aborted while building ${project.csprojFile}: ${abortDetail}`,
          nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
          ...(builtProjects.length > 0 ? { builtProjects } : {}),
          coverage,
          diagnostics: sliceRoslynDiagnostics()
        };
      }

      if (proc.timedOut === true || proc.terminationKind === "timed_out") {
        const signalSuffix = proc.signal ? `, signal=${proc.signal}` : "";
        return {
          stage: "roslyn_precheck",
          outcome: "BLOCKED",
          executed: true,
          exitCode: proc.exitCode,
          durationMs: totalDurationMs,
          timedOut: true,
          terminationKind: "timed_out",
          reason: `dotnet build ${project.csprojFile} timed out after ${proc.durationMs}ms (limit ${DEFAULT_DOTNET_TIMEOUT_MS}ms${signalSuffix}); refusing PASS.`,
          nonExecutionReason: "ROSLYN_PRECHECK_TIMED_OUT",
          ...(builtProjects.length > 0 ? { builtProjects } : {}),
          coverage,
          diagnostics: sliceRoslynDiagnostics()
        };
      }

      if (!proc.executed || proc.terminationKind === "spawn_failed") {
        return {
          stage: "roslyn_precheck",
          outcome: "NOT_VERIFIED",
          executed: builtProjects.length > 0,
          exitCode: null,
          durationMs: totalDurationMs,
          timedOut: false,
          terminationKind: "spawn_failed",
          reason: `dotnet CLI unavailable while building ${project.csprojFile} (${redactSecretsFromText(proc.spawnError ?? "failed to spawn")}); deferring to authoritative Unity compilation.`,
          nonExecutionReason: "DOTNET_UNAVAILABLE",
          ...(builtProjects.length > 0 ? { builtProjects } : {}),
          coverage,
          diagnostics: null
        };
      }

      builtProjects.push(project.csprojFile);

      if (proc.exitCode !== 0 || proc.terminationKind === "signal_terminated") {
        const terminationKind: ProcessTerminationKind =
          proc.terminationKind === "signal_terminated" ? "signal_terminated" : "non_zero_exit";
        const diagnostics = extractBoundedDiagnostics({
          rawOutput: hasProcOutput
            ? combinedProcOutput
            : redactSecretsFromText(proc.spawnError ?? `dotnet build ${project.csprojFile} failed.`),
          sourceKind: "roslyn",
          maxBytes: input.errorSliceMaxBytes,
          taskScopePrefixes: input.taskScope
        });
        const reason =
          terminationKind === "signal_terminated"
            ? `dotnet build ${project.csprojFile} terminated abnormally (${proc.signal ? `signal ${proc.signal}` : redactSecretsFromText(proc.spawnError ?? "terminated")}).`
            : `dotnet build ${project.csprojFile} failed with exit code ${String(proc.exitCode)}.`;
        return {
          stage: "roslyn_precheck",
          outcome: "FAIL",
          executed: true,
          exitCode: proc.exitCode,
          durationMs: totalDurationMs,
          timedOut: false,
          terminationKind,
          reason,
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
    // owning .csproj that exited 0 with complete coverage, verified Unity references, and zero
    // asmdef or external import uncertainty.
    if (
      uncompiledChangedCsFiles.length > 0 ||
      !coverage.canProduceCompleteRoslynCoverage ||
      coverage.missingFromCompileInclude.length > 0 ||
      coverage.uncoveredOrAmbiguousCsFiles.length > 0 ||
      (coverage.unverifiedReferences?.length ?? 0) > 0 ||
      (coverage.unverifiedImports?.length ?? 0) > 0 ||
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
        timedOut: false,
        terminationKind: "succeeded",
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
      timedOut: false,
      terminationKind: "succeeded",
      reason: `dotnet build [${builtProjects.join(", ")}] precheck exited 0 across all ${compiledCsFiles.size} changed .cs file(s); proceeding to authoritative Unity compile.`,
      builtProjects,
      coverage,
      diagnostics: null
    };
  }
}
