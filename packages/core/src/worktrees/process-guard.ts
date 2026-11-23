import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import type { ResourceLeaseRecord } from "../repositories/types.js";
import type { SlotLivenessVerifier } from "../scheduler/types.js";
import type {
  UnityProcessDetector,
  UnityProcessInfo,
  UnityProcessProbeResult
} from "./types.js";

const execFileAsync = promisify(execFile);

function normalizeForMatch(input: string): string {
  return resolve(input).replaceAll("/", "\\").toLowerCase();
}

function isLocalPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    // EPERM indicates the process exists under another privilege context.
    return code === "EPERM";
  }
}

/**
 * Native Windows PowerShell CIM probe for active Unity.exe / Unity child processes
 * operating against a specific worktree or Unity project path.
 * Fails CLOSED (probeReliable=false) if process inspection fails so guarded Git
 * operations refuse rather than risking concurrent Unity Library/ corruption.
 */
export class WindowsUnityProcessDetector implements UnityProcessDetector {
  public async findActiveUnityProcesses(targetPath: string): Promise<UnityProcessProbeResult> {
    if (process.platform !== "win32") {
      return {
        probeReliable: false,
        activeProcesses: [],
        reason: `WindowsUnityProcessDetector requires win32 platform (current: ${process.platform}).`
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

      const activeProcesses: UnityProcessInfo[] = [];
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
        // or its command line references the target worktree path, treat it as active.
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

/**
 * Concrete FCT-P0-06 SlotLivenessVerifier backed by local Windows PID checks and
 * Unity process detection. Fails closed whenever safety cannot be proven.
 */
export class WindowsWorktreeLivenessVerifier implements SlotLivenessVerifier {
  readonly #slotPathResolver: (slotId: string) => string;
  readonly #unityDetector: UnityProcessDetector;
  readonly #localHostname: string;

  public constructor(
    slotPathResolver: (slotId: string) => string,
    unityDetector: UnityProcessDetector = new WindowsUnityProcessDetector(),
    localHostname: string = hostname()
  ) {
    this.#slotPathResolver = slotPathResolver;
    this.#unityDetector = unityDetector;
    this.#localHostname = localHostname;
  }

  public async verifyOwnerTerminated(
    lease: ResourceLeaseRecord
  ): Promise<{ readonly safeToRecover: boolean; readonly reason: string }> {
    if (lease.ownerHostname === null || lease.ownerHostname.trim().length === 0) {
      return {
        safeToRecover: false,
        reason: "Expired lease lacks ownerHostname; operator must verify manually."
      };
    }

    if (lease.ownerHostname.toLowerCase() !== this.#localHostname.toLowerCase()) {
      return {
        safeToRecover: false,
        reason: `Lease was held on remote host "${lease.ownerHostname}" (local host: "${this.#localHostname}"); cannot verify remote PID locally.`
      };
    }

    if (lease.ownerPid === null) {
      return {
        safeToRecover: false,
        reason: "Expired lease lacks ownerPid; cannot prove previous worker terminated."
      };
    }

    if (isLocalPidAlive(lease.ownerPid)) {
      return {
        safeToRecover: false,
        reason: `Previous lease owner PID ${lease.ownerPid} is still alive on "${this.#localHostname}".`
      };
    }

    const slotPath = this.#slotPathResolver(lease.slotId);
    const unityProbe = await this.#unityDetector.findActiveUnityProcesses(slotPath);
    if (!unityProbe.probeReliable) {
      return {
        safeToRecover: false,
        reason: unityProbe.reason ?? "Unity process probe was unreliable."
      };
    }

    if (unityProbe.activeProcesses.length > 0) {
      const pids = unityProbe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ");
      return {
        safeToRecover: false,
        reason: `Active Unity process(es) still reference slot "${lease.slotId}": ${pids}.`
      };
    }

    return {
      safeToRecover: true,
      reason: `Verified owner PID ${lease.ownerPid} exited on "${this.#localHostname}" and zero Unity processes target "${slotPath}".`
    };
  }
}
