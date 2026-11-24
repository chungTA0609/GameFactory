import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import type { ResourceLeaseRecord } from "../repositories/types.js";
import type { SlotLivenessVerifier } from "../scheduler/types.js";
import { WindowsGitProcessDetector } from "./checkout-inspector.js";
import {
  probeLocalPidLiveness,
  processIdentitiesMatch,
  readLocalProcessIdentity
} from "./supervised-git-runner.js";
import type {
  GitProcessDetector,
  PidLivenessState,
  ProcessIdentity,
  UnityProcessDetector,
  UnityProcessInfo,
  UnityProcessProbeResult
} from "./types.js";

const execFileAsync = promisify(execFile);
const PROCESS_REUSE_TIME_TOLERANCE_MS = 2_000;

function normalizeForMatch(input: string): string {
  return resolve(input).replaceAll("/", "\\").toLowerCase();
}

/**
 * Returns true ONLY when BOTH `expected` and `actual` carry complete, reliable process
 * identity metadata (finite `creationTimeMs` + non-empty `imageName`) AND positively prove
 * that the currently running PID belongs to a DIFFERENT (reused) OS process rather than the
 * original lease owner. Missing or partial identity ALWAYS returns `false` (fail closed).
 */
function isPositivelyDifferentReusedProcess(
  expected: ProcessIdentity | null | undefined,
  actual: ProcessIdentity | null | undefined
): boolean {
  if (expected === null || expected === undefined || actual === null || actual === undefined) {
    return false;
  }
  if (!Number.isInteger(expected.pid) || expected.pid <= 0 || expected.pid !== actual.pid) {
    return false;
  }
  if (
    expected.creationTimeMs === null ||
    actual.creationTimeMs === null ||
    !Number.isFinite(expected.creationTimeMs) ||
    !Number.isFinite(actual.creationTimeMs)
  ) {
    return false;
  }
  const expImage = expected.imageName?.trim().toLowerCase() ?? "";
  const actImage = actual.imageName?.trim().toLowerCase() ?? "";
  if (expImage.length === 0 || actImage.length === 0) {
    return false;
  }
  if (processIdentitiesMatch(expected, actual)) {
    return false;
  }
  // Positively different image OR strictly newer OS process creation time proves PID reuse.
  return (
    expImage !== actImage ||
    actual.creationTimeMs > expected.creationTimeMs + PROCESS_REUSE_TIME_TOLERANCE_MS
  );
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

export interface WindowsWorktreeLivenessVerifierOptions {
  /** P4-T06: Active `git.exe` child detector (defaults to P4-T04 `WindowsGitProcessDetector`). */
  readonly gitDetector?: GitProcessDetector;
  /** Optional primary repository root for shared `$GIT_COMMON_DIR` Git attribution. */
  readonly primaryRepoRoot?: string;
  /** Optional injectable local PID liveness probe (defaults to `probeLocalPidLiveness`). */
  readonly probePidLiveness?: (pid: number) => Promise<PidLivenessState>;
  /** Optional injectable OS process identity reader for PID-reuse discrimination. */
  readonly readProcessIdentity?: (pid: number) => Promise<ProcessIdentity | null>;
  /** Optional lookup returning the expected recorded ProcessIdentity for a lease owner. */
  readonly resolveExpectedOwnerIdentity?: (
    lease: ResourceLeaseRecord
  ) => ProcessIdentity | null | undefined | Promise<ProcessIdentity | null | undefined>;
}

/**
 * Concrete FCT-P0-06 + P4-T06 `SlotLivenessVerifier` backed by:
 * 1. Local host & strict PID liveness (`exited` vs `alive` vs `unknown` — never treating `unknown` as safe),
 * 2. PID-reuse process identity verification (never killing or misattributing unrelated processes,
 *    and failing closed when identity is missing/partial),
 * 3. Active Unity process detection (`WindowsUnityProcessDetector`), and
 * 4. Active `git.exe` child process detection (`WindowsGitProcessDetector`, honoring shared Git
 *    metadata across linked worktrees and primary repository).
 *
 * Fails CLOSED whenever safety cannot be affirmatively proven.
 */
export class WindowsWorktreeLivenessVerifier implements SlotLivenessVerifier {
  readonly #slotPathResolver: (slotId: string) => string;
  readonly #unityDetector: UnityProcessDetector;
  readonly #gitDetector: GitProcessDetector;
  readonly #primaryRepoRoot: string | undefined;
  readonly #localHostname: string;
  readonly #probePidLiveness: (pid: number) => Promise<PidLivenessState>;
  readonly #readProcessIdentity: (pid: number) => Promise<ProcessIdentity | null>;
  readonly #resolveExpectedOwnerIdentity:
    | ((
        lease: ResourceLeaseRecord
      ) => ProcessIdentity | null | undefined | Promise<ProcessIdentity | null | undefined>)
    | undefined;

  public constructor(
    slotPathResolver: (slotId: string) => string,
    unityDetector: UnityProcessDetector = new WindowsUnityProcessDetector(),
    localHostname: string = hostname(),
    options: WindowsWorktreeLivenessVerifierOptions = {}
  ) {
    this.#slotPathResolver = slotPathResolver;
    this.#unityDetector = unityDetector;
    this.#gitDetector = options.gitDetector ?? new WindowsGitProcessDetector();
    this.#primaryRepoRoot = options.primaryRepoRoot;
    this.#localHostname = localHostname;
    this.#probePidLiveness = options.probePidLiveness ?? probeLocalPidLiveness;
    this.#readProcessIdentity = options.readProcessIdentity ?? readLocalProcessIdentity;
    this.#resolveExpectedOwnerIdentity = options.resolveExpectedOwnerIdentity;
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

    if (lease.ownerPid === null || !Number.isInteger(lease.ownerPid) || lease.ownerPid <= 0) {
      return {
        safeToRecover: false,
        reason: "Expired lease lacks a valid positive ownerPid; cannot prove previous worker terminated."
      };
    }

    let pidState: PidLivenessState;
    try {
      pidState = await this.#probePidLiveness(lease.ownerPid);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        safeToRecover: false,
        reason: `Owner PID ${lease.ownerPid} liveness probe failed (${detail}); failing closed.`
      };
    }

    if (pidState === "unknown") {
      return {
        safeToRecover: false,
        reason: `Owner PID ${lease.ownerPid} liveness state is unknown on "${this.#localHostname}"; refusing recovery.`
      };
    }

    let ownerExitNote = `Verified owner PID ${lease.ownerPid} exited on "${this.#localHostname}"`;
    if (pidState === "alive") {
      // PID is currently alive. Only safe to continue if we have a complete recorded owner
      // identity AND a complete live OS identity that positively proves PID reuse by an
      // unrelated process (never killing the unrelated process, and never bypassing Unity/Git checks).
      const expectedIdentity =
        this.#resolveExpectedOwnerIdentity !== undefined
          ? await this.#resolveExpectedOwnerIdentity(lease)
          : null;
      let actualIdentity: ProcessIdentity | null = null;
      if (expectedIdentity !== null && expectedIdentity !== undefined) {
        try {
          actualIdentity = await this.#readProcessIdentity(lease.ownerPid);
        } catch {
          actualIdentity = null;
        }
      }

      if (!isPositivelyDifferentReusedProcess(expectedIdentity, actualIdentity)) {
        return {
          safeToRecover: false,
          reason: `Previous lease owner PID ${lease.ownerPid} is still alive on "${this.#localHostname}" (or PID-reuse identity could not be affirmatively distinguished).`
        };
      }
      ownerExitNote = `Verified PID ${lease.ownerPid} was reused by unrelated process "${actualIdentity?.imageName ?? "unknown"}" (original owner exited; unrelated process untouched)`;
    }

    const slotPath = this.#slotPathResolver(lease.slotId);

    // Check active Unity processes targeting this slot
    let unityProbe: UnityProcessProbeResult;
    try {
      unityProbe = await this.#unityDetector.findActiveUnityProcesses(slotPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        safeToRecover: false,
        reason: `Unity process probe threw unexpectedly (${detail}); failing closed.`
      };
    }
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

    // P4-T06: Check active git.exe child processes targeting this slot or shared Git metadata
    let gitProbe;
    try {
      gitProbe = await this.#gitDetector.findActiveGitProcesses(slotPath);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        safeToRecover: false,
        reason: `Git process probe threw unexpectedly (${detail}); failing closed.`
      };
    }
    if (!gitProbe.probeReliable) {
      return {
        safeToRecover: false,
        reason: gitProbe.reason ?? "Git process probe was unreliable; failing closed."
      };
    }
    if (gitProbe.activeProcesses.length > 0) {
      const pids = gitProbe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ");
      return {
        safeToRecover: false,
        reason: `Active Git process(es) still reference slot "${lease.slotId}" or shared Git metadata: ${pids}.`
      };
    }
    if (this.#primaryRepoRoot !== undefined && this.#primaryRepoRoot !== slotPath) {
      let primaryGitProbe;
      try {
        primaryGitProbe = await this.#gitDetector.findActiveGitProcesses(this.#primaryRepoRoot);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          safeToRecover: false,
          reason: `Primary-repo Git process probe threw unexpectedly (${detail}); failing closed.`
        };
      }
      if (!primaryGitProbe.probeReliable) {
        return {
          safeToRecover: false,
          reason: primaryGitProbe.reason ?? "Primary-repo Git process probe was unreliable; failing closed."
        };
      }
      if (primaryGitProbe.activeProcesses.length > 0) {
        const pids = primaryGitProbe.activeProcesses.map((p) => `${p.name}(${p.pid})`).join(", ");
        return {
          safeToRecover: false,
          reason: `Active Git process(es) still reference primary repo / shared Git metadata for slot "${lease.slotId}": ${pids}.`
        };
      }
    }

    return {
      safeToRecover: true,
      reason: `${ownerExitNote}; zero active Unity or Git processes target "${slotPath}".`
    };
  }
}
