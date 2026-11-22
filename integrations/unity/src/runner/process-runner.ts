import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  buildSanitizedSubprocessEnv,
  type SubprocessEnvProfile
} from "@game-factory/contracts";
import type {
  UnityActiveProcessDetector,
  UnityActiveProcessInfo,
  UnityActiveProcessProbeResult,
  UnityCommandProcessRunner,
  UnityProcessExecutionOutput
} from "./types.js";

const execFileAsync = promisify(execFile);
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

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
    return reason.message;
  }
  if (typeof reason === "string" && reason.trim().length > 0) {
    return reason.trim();
  }
  return "Execution aborted via AbortSignal.";
}

/**
 * Safe process runner (`shell: false`, explicit argv array, timeout, AbortSignal,
 * and least-privilege sanitized child environment per V4R-002)
 * matching M-05 `ProcessTerminationKind` classification semantics in `@game-factory/core`.
 */
export class DefaultUnityProcessRunner implements UnityCommandProcessRunner {
  public async run(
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
  ): Promise<UnityProcessExecutionOutput> {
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
    try {
      const sanitizedEnv = buildSanitizedSubprocessEnv({
        profile: options.envProfile ?? "unity_execution",
        parentEnv: options.sourceEnv ?? process.env,
        ...(options.excludedEnvKeys !== undefined
          ? { excludedKeys: options.excludedEnvKeys }
          : {}),
        platform: process.platform
      });
      const { stdout, stderr } = await execFileAsync(command, [...args], {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        env: sanitizedEnv,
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
      const err = error as {
        code?: number | string | null;
        errno?: number;
        syscall?: string;
        killed?: boolean;
        signal?: string | null;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      const stdout = typeof err.stdout === "string" ? err.stdout : "";
      const stderr = typeof err.stderr === "string" ? err.stderr : "";
      const code = err.code ?? null;
      const signal = typeof err.signal === "string" && err.signal.length > 0 ? err.signal : null;
      const rawMessage = err.message ?? "Process execution failed";

      if (isAbortFailure(error, options.abortSignal)) {
        return {
          executed: false,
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

      const isSpawnErrno =
        typeof code === "string" &&
        SPAWN_FAILURE_ERROR_CODES.has(code) &&
        (typeof err.syscall === "string" ? err.syscall.startsWith("spawn") : true);

      if (isSpawnErrno) {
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

      const isMaxBufferExceeded = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const isTimeoutKill =
        err.killed === true &&
        !isMaxBufferExceeded &&
        (signal !== null || durationMs >= Math.max(0, options.timeoutMs - 50));

      if (isTimeoutKill) {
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

function normalizeForMatch(input: string): string {
  return resolve(input).replaceAll("/", "\\").toLowerCase();
}

/**
 * Fail-closed Windows CIM probe for active Unity processes operating against a target
 * worktree or Unity project directory (matches `@game-factory/core` `WindowsUnityProcessDetector`).
 */
export class DefaultWindowsUnityProcessDetector implements UnityActiveProcessDetector {
  public async findActiveUnityProcesses(targetPath: string): Promise<UnityActiveProcessProbeResult> {
    if (process.platform !== "win32") {
      return {
        probeReliable: false,
        activeProcesses: [],
        reason: `DefaultWindowsUnityProcessDetector requires win32 platform (current: ${process.platform}); inject a platform-appropriate UnityActiveProcessDetector.`
      };
    }

    const normalizedTarget = normalizeForMatch(targetPath);
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^Unity(\\.exe)?$' -or $_.Name -match '^UnityShaderCompiler' -or $_.Name -match '^UnityPackageManager' } | Select-Object ProcessId, Name, CommandLine",
      "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }"
    ].join("; ");

    try {
      const probeEnv = buildSanitizedSubprocessEnv({
        profile: "static_check",
        parentEnv: process.env,
        platform: process.platform
      });
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: probeEnv }
      );

      const trimmed = stdout.trim();
      const parsed: unknown = trimmed.length === 0 ? [] : JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];

      const activeProcesses: UnityActiveProcessInfo[] = [];
      for (const item of list) {
        if (typeof item !== "object" || item === null) {
          continue;
        }
        const row = item as {
          ProcessId?: unknown;
          Name?: unknown;
          CommandLine?: unknown;
        };
        const pid = typeof row.ProcessId === "number" ? row.ProcessId : -1;
        const name = typeof row.Name === "string" ? row.Name : "Unity.exe";
        const cmdLine = typeof row.CommandLine === "string" ? row.CommandLine : "";
        const cmdNormalized = cmdLine.replaceAll("/", "\\").toLowerCase();

        // Fail-safe: if a Unity process has no visible command line (privilege boundary),
        // or its command line references the target path, treat it as active.
        if (cmdLine.trim().length === 0 || cmdNormalized.includes(normalizedTarget)) {
          activeProcesses.push({ pid, name, commandLine: cmdLine });
        }
      }

      return { probeReliable: true, activeProcesses };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown probe failure";
      return {
        probeReliable: false,
        activeProcesses: [],
        reason: `Failed to inspect running Unity processes: ${detail}`
      };
    }
  }
}
