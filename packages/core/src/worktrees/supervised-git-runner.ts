import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import { redactSecretsFromText } from "../config/secrets.js";
import { WorktreeError } from "./errors.js";
import {
  executeInWindowsJobObject,
  type WindowsJobObjectExecInput,
  type WindowsJobObjectExecResult
} from "./win32-job-host.js";
import type {
  GitCommandRunner,
  GitExecResult,
  PidLivenessState,
  ProcessIdentity,
  ProcessTreeInspectionResult,
  SupervisedGitExecInput,
  SupervisedGitExecResult,
  SupervisedGitOutcome,
  SupervisedGitProcessRunnerDeps
} from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_KILL_VERIFY_TIMEOUT_MS = 5_000;
const DEFAULT_KILL_POLL_INTERVAL_MS = 50;
const DEFAULT_LEASE_CHECK_INTERVAL_MS = 250;
const MAX_OUTPUT_CAPTURE_BYTES = 16 * 1024 * 1024;
const PROCESS_CREATION_TIME_TOLERANCE_MS = 2_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function isGitBinaryExecutable(executable: string): boolean {
  return /^(?:.*[/\\])?git(?:\.exe)?$/i.test(executable.trim());
}

function normalizeImageName(name: string | null | undefined): string | null {
  if (typeof name !== "string") {
    return null;
  }
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

/**
 * Strict fail-closed OS process identity comparison (REAUDIT-F02-01).
 * Returns `true` ONLY when BOTH identities are present, PIDs match, BOTH OS `creationTimeMs`
 * values are finite and within tolerance, AND BOTH normalized `imageName` values are non-empty
 * and equal. Missing/null/partial identity ALWAYS fails closed (`false`)!
 */
export function processIdentitiesMatch(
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
  if (
    Math.abs(expected.creationTimeMs - actual.creationTimeMs) > PROCESS_CREATION_TIME_TOLERANCE_MS
  ) {
    return false;
  }
  const expName = normalizeImageName(expected.imageName);
  const actName = normalizeImageName(actual.imageName);
  if (expName === null || actName === null || expName !== actName) {
    return false;
  }
  return true;
}

/**
 * Probes whether a specific local OS PID is still alive.
 * Returns `"exited"` only when `process.kill(pid, 0)` affirmatively yields `ESRCH`;
 * returns `"alive"` on success or `EPERM`; returns `"unknown"` for invalid PIDs or unexpected errors.
 */
export async function probeLocalPidLiveness(pid: number): Promise<PidLivenessState> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return "unknown";
  }
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "ESRCH") {
      return "exited";
    }
    if (code === "EPERM") {
      return "alive";
    }
    return "unknown";
  }
}

interface RawWin32ProcessRow {
  readonly ProcessId?: unknown;
  readonly ParentProcessId?: unknown;
  readonly Name?: unknown;
  readonly CreationUtc?: unknown;
  readonly CommandLine?: unknown;
}

function parseWin32ProcessRow(row: RawWin32ProcessRow): ProcessIdentity | null {
  if (typeof row.ProcessId !== "number" || !Number.isInteger(row.ProcessId) || row.ProcessId <= 0) {
    return null;
  }
  const parentPid =
    typeof row.ParentProcessId === "number" && Number.isInteger(row.ParentProcessId)
      ? row.ParentProcessId
      : null;
  const imageName = typeof row.Name === "string" && row.Name.trim().length > 0 ? row.Name.trim() : null;
  let creationTimeMs: number | null = null;
  if (typeof row.CreationUtc === "string" && row.CreationUtc.trim().length > 0) {
    const parsed = Date.parse(row.CreationUtc.trim());
    if (Number.isFinite(parsed)) {
      creationTimeMs = parsed;
    }
  }
  const commandLine = typeof row.CommandLine === "string" ? row.CommandLine : null;
  return {
    pid: row.ProcessId,
    parentPid,
    imageName,
    creationTimeMs,
    commandLine
  };
}

async function queryWindowsProcessesViaCim(
  filterPid?: number,
  sourceEnv?: Readonly<Record<string, string | undefined>>
): Promise<readonly ProcessIdentity[]> {
  const filterClause =
    filterPid !== undefined && Number.isInteger(filterPid) && filterPid > 0
      ? ` -Filter 'ProcessId = ${filterPid}'`
      : "";
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    `$procs = Get-CimInstance Win32_Process${filterClause} | Select-Object ProcessId, ParentProcessId, Name, @{N='CreationUtc';E={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{''}}}, CommandLine`,
    "if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress }"
  ].join("; ");

  const probeEnv = buildSanitizedSubprocessEnv({
    profile: "static_check",
    parentEnv: sourceEnv ?? process.env,
    platform: "win32"
  });
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    {
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
      env: probeEnv
    }
  );
  const trimmed = stdout.trim();
  const parsed: unknown = trimmed.length === 0 ? [] : JSON.parse(trimmed);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const identities: ProcessIdentity[] = [];
  for (const item of list) {
    if (typeof item === "object" && item !== null) {
      const id = parseWin32ProcessRow(item as RawWin32ProcessRow);
      if (id !== null) {
        identities.push(id);
      }
    }
  }
  return identities;
}

/**
 * Reads OS process identity (`pid`, `parentPid`, `imageName`, `creationTimeMs`) for PID-reuse
 * verification. Returns `null` if the process has already exited or cannot be queried.
 */
export async function readLocalProcessIdentity(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  sourceEnv?: Readonly<Record<string, string | undefined>>
): Promise<ProcessIdentity | null> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (platform === "win32") {
    try {
      const rows = await queryWindowsProcessesViaCim(pid, sourceEnv);
      return rows.find((r) => r.pid === pid) ?? null;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "pid=,ppid=,comm=", "-p", String(pid)], {
      timeout: 5_000,
      maxBuffer: 256 * 1024
    });
    const line = stdout.trim();
    if (line.length === 0) {
      return null;
    }
    const parts = line.split(/\s+/);
    const parsedPid = Number.parseInt(parts[0] ?? "", 10);
    const parsedPpid = Number.parseInt(parts[1] ?? "", 10);
    const imageName = parts.slice(2).join(" ") || null;
    if (parsedPid !== pid) {
      return null;
    }
    return {
      pid,
      parentPid: Number.isInteger(parsedPpid) ? parsedPpid : null,
      imageName,
      // Never synthesize Node Date.now() as verified OS creation time (REAUDIT-F02-01).
      creationTimeMs: null
    };
  } catch {
    return null;
  }
}

/**
 * Inspects the full owned process tree (root + all transitive descendants, including orphaned
 * descendants whose parent already exited!).
 *
 * - On Windows (`win32`): enumerates `Win32_Process`, checks root `(CreationDate, Name)` identity
 *   to detect PID reuse, and walks BFS over `ParentProcessId` from `[rootPid, ...observedOwnedPids]`
 *   filtering out recycled-PID coincidences via `CreationDate`. Fails CLOSED (`reliable: false`)
 *   if CIM inspection fails.
 * - On POSIX: probes dedicated process group `-rootPid` (`process.kill(-rootPid, 0)`), which
 *   affirmatively confirms `ESRCH` only when ZERO processes remain in the process group.
 */
export async function inspectLocalProcessTree(
  rootPid: number,
  expectedRootIdentity: ProcessIdentity | null,
  observedOwnedPids: ReadonlyMap<number, ProcessIdentity> = new Map(),
  platform: NodeJS.Platform = process.platform,
  sourceEnv?: Readonly<Record<string, string | undefined>>
): Promise<ProcessTreeInspectionResult> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return {
      reliable: false,
      rootAlive: false,
      rootIdentityMatched: false,
      survivingDescendants: [],
      reason: `Invalid root PID (${String(rootPid)}).`
    };
  }

  if (platform === "win32") {
    try {
      const allProcesses = await queryWindowsProcessesViaCim(undefined, sourceEnv);
      const byPid = new Map<number, ProcessIdentity>();
      const childrenByParent = new Map<number, ProcessIdentity[]>();
      for (const proc of allProcesses) {
        byPid.set(proc.pid, proc);
        if (proc.parentPid !== null && proc.parentPid > 0) {
          const bucket = childrenByParent.get(proc.parentPid) ?? [];
          bucket.push(proc);
          childrenByParent.set(proc.parentPid, bucket);
        }
      }

      const currentRoot = byPid.get(rootPid) ?? null;
      let rootAlive = false;
      let rootIdentityMatched = true;
      if (currentRoot !== null) {
        if (processIdentitiesMatch(expectedRootIdentity, currentRoot)) {
          rootAlive = true;
          rootIdentityMatched = true;
        } else {
          // Root PID is currently occupied by a different process (OS PID reuse)!
          rootAlive = false;
          rootIdentityMatched = false;
        }
      }

      // BFS from rootPid and every previously observed owned PID to catch orphaned descendants
      // even after the parent process has already exited (Windows preserves ParentProcessId).
      const rootCreationFloor = expectedRootIdentity?.creationTimeMs ?? null;
      const visited = new Set<number>([rootPid]);
      const queue: Array<{ readonly pid: number; readonly minChildCreationMs: number | null }> = [
        { pid: rootPid, minChildCreationMs: rootCreationFloor }
      ];

      for (const [knownPid, knownIdentity] of observedOwnedPids.entries()) {
        if (!visited.has(knownPid)) {
          visited.add(knownPid);
          queue.push({
            pid: knownPid,
            minChildCreationMs: knownIdentity.creationTimeMs ?? rootCreationFloor
          });
        }
      }

      const survivingDescendants: ProcessIdentity[] = [];
      const survivingDescendantPids = new Set<number>();

      // First check if any previously observed descendant PID is STILL alive with matching identity!
      for (const [knownPid, knownIdentity] of observedOwnedPids.entries()) {
        if (knownPid === rootPid) {
          continue;
        }
        const liveKnown = byPid.get(knownPid);
        if (liveKnown !== undefined && processIdentitiesMatch(knownIdentity, liveKnown)) {
          if (!survivingDescendantPids.has(liveKnown.pid)) {
            survivingDescendantPids.add(liveKnown.pid);
            survivingDescendants.push(liveKnown);
          }
        }
      }

      while (queue.length > 0) {
        const current = queue.shift()!;
        const directChildren = childrenByParent.get(current.pid) ?? [];
        for (const child of directChildren) {
          if (child.pid === rootPid) {
            continue;
          }
          // Guard against recycled ParentProcessId: child must not predate its owned parent.
          if (
            current.minChildCreationMs !== null &&
            child.creationTimeMs !== null &&
            child.creationTimeMs < current.minChildCreationMs - PROCESS_CREATION_TIME_TOLERANCE_MS
          ) {
            continue;
          }
          if (!survivingDescendantPids.has(child.pid)) {
            survivingDescendantPids.add(child.pid);
            survivingDescendants.push(child);
          }
          if (!visited.has(child.pid)) {
            visited.add(child.pid);
            queue.push({
              pid: child.pid,
              minChildCreationMs: child.creationTimeMs ?? current.minChildCreationMs
            });
          }
        }
      }

      return {
        reliable: true,
        rootAlive,
        rootIdentityMatched,
        survivingDescendants
      };
    } catch (error) {
      return {
        reliable: false,
        rootAlive: true,
        rootIdentityMatched: false,
        survivingDescendants: [],
        reason: `Windows CIM process-tree inspection failed: ${redactSecretsFromText(error instanceof Error ? error.message : String(error))}`
      };
    }
  }

  // POSIX dedicated process-group inspection (`-rootPid`).
  const rootState = await probeLocalPidLiveness(rootPid);
  if (rootState === "unknown") {
    return {
      reliable: false,
      rootAlive: true,
      rootIdentityMatched: false,
      survivingDescendants: [],
      reason: `POSIX liveness probe returned unknown for PID ${rootPid}.`
    };
  }
  try {
    process.kill(-rootPid, 0);
    // Process group still has at least one live member.
    return {
      reliable: true,
      rootAlive: rootState === "alive",
      rootIdentityMatched: true,
      survivingDescendants:
        rootState === "alive"
          ? []
          : [
              {
                pid: -rootPid,
                parentPid: rootPid,
                imageName: "posix-process-group-member",
                creationTimeMs: null
              }
            ]
    };
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === "ESRCH") {
      return {
        reliable: true,
        rootAlive: false,
        rootIdentityMatched: true,
        survivingDescendants: []
      };
    }
    if (code === "EPERM") {
      return {
        reliable: true,
        rootAlive: rootState === "alive",
        rootIdentityMatched: true,
        survivingDescendants:
          rootState === "alive"
            ? []
            : [
                {
                  pid: -rootPid,
                  parentPid: rootPid,
                  imageName: "posix-process-group-member",
                  creationTimeMs: null
                }
              ]
      };
    }
    return {
      reliable: false,
      rootAlive: rootState === "alive",
      rootIdentityMatched: false,
      survivingDescendants: [],
      reason: `POSIX process-group probe failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

async function taskkillPidTreeWindows(
  pid: number,
  sourceEnv?: Readonly<Record<string, string | undefined>>
): Promise<{ readonly ok: boolean; readonly notFound: boolean; readonly detail: string }> {
  try {
    const sanitizedEnv = buildSanitizedSubprocessEnv({
      profile: "static_check",
      parentEnv: sourceEnv ?? process.env,
      platform: "win32"
    });
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env: sanitizedEnv
    });
    return { ok: true, notFound: false, detail: `taskkill /PID ${pid} /T /F succeeded.` };
  } catch (error) {
    const errObj = error as { readonly code?: unknown; readonly stderr?: unknown; readonly message?: unknown };
    const stderr = typeof errObj.stderr === "string" ? errObj.stderr.trim() : "";
    const detail = stderr.length > 0 ? stderr : (error instanceof Error ? error.message : String(error));
    if (errObj.code === 128 || /not found/i.test(detail)) {
      return {
        ok: true,
        notFound: true,
        detail: `PID ${pid} already exited before taskkill (${detail}).`
      };
    }
    return {
      ok: false,
      notFound: false,
      detail: `taskkill /PID ${pid} /T /F failed: ${redactSecretsFromText(detail)}`
    };
  }
}

/**
 * Identity-validated termination of strictly the owned child process tree:
 * - On Windows (`win32`): verifies OS process identity (`CreationDate` + `Name`) before killing
 *   `pid` (preventing PID-reuse termination of unrelated processes!), AND enumerates/terminates
 *   any surviving owned descendants even if the parent PID already exited.
 * - On POSIX: terminates the entire dedicated process group (`SIGKILL` to `-pid`).
 */
export async function terminateOwnedProcessTree(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  sourceEnv?: Readonly<Record<string, string | undefined>>,
  expectedIdentity?: ProcessIdentity | null,
  observedOwnedPids?: ReadonlyMap<number, ProcessIdentity>
): Promise<{
  readonly requested: boolean;
  readonly ok: boolean;
  readonly detail: string;
  readonly identityMismatch?: boolean;
}> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      requested: false,
      ok: false,
      detail: `Invalid child PID (${String(pid)}); cannot request termination.`
    };
  }

  if (platform === "win32") {
    // Fail closed if caller cannot supply verified OS identity (REAUDIT-F02-01):
    // NEVER issue PID-targeted taskkill without verified (creationTimeMs + imageName)!
    if (
      expectedIdentity === null ||
      expectedIdentity === undefined ||
      expectedIdentity.creationTimeMs === null ||
      !Number.isFinite(expectedIdentity.creationTimeMs) ||
      normalizeImageName(expectedIdentity.imageName) === null
    ) {
      return {
        requested: false,
        ok: false,
        identityMismatch: true,
        detail: `Refusing PID-targeted Windows termination for PID ${pid}: missing verified OS process identity (creationTimeMs + imageName).`
      };
    }

    // 1. Inspect current process tree & validate root PID identity BEFORE issuing any kill!
    const snapshot = await inspectLocalProcessTree(
      pid,
      expectedIdentity,
      observedOwnedPids ?? new Map(),
      "win32",
      sourceEnv
    );
    if (!snapshot.reliable) {
      return {
        requested: false,
        ok: false,
        detail: `Refusing blind termination: ${snapshot.reason ?? "unable to inspect Windows process tree safely."}`
      };
    }

    const details: string[] = [];
    let allOk = true;
    let requestedAny = false;
    let identityMismatch = false;

    if (!snapshot.rootIdentityMatched) {
      identityMismatch = true;
      details.push(
        `PID ${pid} identity mismatch (OS PID reuse detected); refused to terminate unrelated process.`
      );
    } else if (snapshot.rootAlive) {
      requestedAny = true;
      const rootRes = await taskkillPidTreeWindows(pid, sourceEnv);
      details.push(rootRes.detail);
      if (!rootRes.ok) {
        allOk = false;
      }
    } else {
      details.push(`Root PID ${pid} already exited; checking surviving descendants.`);
    }

    // Terminate any verified surviving descendants (critical when parent exited before taskkill!).
    for (const descendant of [...snapshot.survivingDescendants].reverse()) {
      requestedAny = true;
      const descRes = await taskkillPidTreeWindows(descendant.pid, sourceEnv);
      details.push(`descendant ${descendant.imageName ?? "proc"}(${descendant.pid}): ${descRes.detail}`);
      if (!descRes.ok) {
        allOk = false;
      }
    }

    return {
      requested: requestedAny || snapshot.survivingDescendants.length === 0,
      ok: allOk && !identityMismatch,
      detail: details.join(" | "),
      ...(identityMismatch ? { identityMismatch: true } : {})
    };
  }

  // POSIX dedicated process group termination (`-pid` kills parent + all descendants).
  try {
    process.kill(-pid, "SIGKILL");
    return {
      requested: true,
      ok: true,
      detail: `SIGKILL sent to POSIX process group -${pid}.`
    };
  } catch (groupError) {
    const groupCode = (groupError as { readonly code?: unknown }).code;
    if (groupCode === "ESRCH") {
      return {
        requested: true,
        ok: true,
        detail: `POSIX process group -${pid} already exited before SIGKILL.`
      };
    }
    try {
      process.kill(pid, "SIGKILL");
      return {
        requested: true,
        ok: true,
        detail: `SIGKILL sent to PID ${pid} (group kill returned ${String(groupCode)}).`
      };
    } catch (error) {
      const code = (error as { readonly code?: unknown }).code;
      if (code === "ESRCH") {
        return {
          requested: true,
          ok: true,
          detail: `PID ${pid} already exited before SIGKILL.`
        };
      }
      return {
        requested: true,
        ok: false,
        detail: `SIGKILL failed for PID ${pid}: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
}

/**
 * Supervised Git subprocess runner (`P4-T04`, Architecture v1.0 Section 11 + F02 Repair).
 *
 * Key invariants:
 * 1. Uses `spawn()` with explicit child PID + OS process identity tracking (`creationTimeMs`, `imageName`).
 * 2. Attributes real `git` invocations explicitly with `-C <cwd>` so OS process probes can identify
 *    the target worktree reliably.
 * 3. Supervises the FULL owned process tree (parent + descendants), NOT just parent `childPid`.
 *    Parent PID exit alone NEVER proves that potentially mutating descendants have exited!
 * 4. Validates OS process identity before termination so recycled PIDs NEVER kill unrelated processes.
 * 5. Fails CLOSED (`uncertain: true`) on timeout, abort, lease expiry, spawn error, termination
 *    failure, identity mismatch, surviving descendant (`pid_still_alive`), or unknown state (`pid_state_unknown`).
 */
export class SupervisedGitProcessRunner implements GitCommandRunner {
  readonly #gitExecutable: string;
  readonly #customGitExecutableProvided: boolean;
  readonly #platform: NodeJS.Platform;
  readonly #sourceEnv: Readonly<Record<string, string | undefined>> | undefined;
  readonly #useWindowsJobObject: boolean;
  readonly #executeInJobObject: (
    input: WindowsJobObjectExecInput
  ) => Promise<WindowsJobObjectExecResult>;
  readonly #usesCustomSinglePidProbeOnly: boolean;
  readonly #spawnProcess: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly windowsHide: boolean;
      readonly detached?: boolean;
    }
  ) => ChildProcess;
  readonly #terminateProcessTree: (
    pid: number,
    identity?: ProcessIdentity | null,
    observedOwnedPids?: ReadonlyMap<number, ProcessIdentity>
  ) => Promise<{
    readonly requested: boolean;
    readonly ok: boolean;
    readonly detail: string;
    readonly identityMismatch?: boolean;
  }>;
  readonly #isPidAlive: (pid: number) => Promise<PidLivenessState>;
  readonly #inspectProcessTree: (
    rootPid: number,
    expectedRootIdentity: ProcessIdentity | null,
    observedOwnedPids?: ReadonlyMap<number, ProcessIdentity>
  ) => Promise<ProcessTreeInspectionResult>;
  readonly #readProcessIdentity: (pid: number) => Promise<ProcessIdentity | null>;
  readonly #sleep: (ms: number) => Promise<void>;

  public constructor(deps: SupervisedGitProcessRunnerDeps = {}) {
    this.#gitExecutable = deps.gitExecutable ?? "git";
    this.#customGitExecutableProvided = deps.gitExecutable !== undefined;
    this.#platform = deps.platform ?? process.platform;
    this.#sourceEnv = deps.sourceEnv;
    this.#usesCustomSinglePidProbeOnly =
      deps.isPidAlive !== undefined && deps.inspectProcessTree === undefined;
    this.#useWindowsJobObject =
      deps.executeInJobObject !== undefined ||
      (this.#platform === "win32" &&
        deps.spawnProcess === undefined &&
        deps.terminateProcessTree === undefined &&
        deps.isPidAlive === undefined &&
        deps.inspectProcessTree === undefined &&
        deps.readProcessIdentity === undefined);
    this.#executeInJobObject = deps.executeInJobObject ?? executeInWindowsJobObject;

    this.#spawnProcess =
      deps.spawnProcess ??
      ((command, args, options) => {
        const effectiveArgs =
          isGitBinaryExecutable(command) && args[0] !== "-C"
            ? ["-C", options.cwd, ...args]
            : [...args];
        return spawn(command, effectiveArgs, {
          cwd: options.cwd,
          env: options.env,
          windowsHide: options.windowsHide,
          // On POSIX, spawn in its own process group so `-pid` contains/kills all descendants.
          ...(this.#platform !== "win32" ? { detached: true } : {}),
          stdio: ["ignore", "pipe", "pipe"]
        });
      });

    this.#terminateProcessTree =
      deps.terminateProcessTree !== undefined
        ? (pid, identity) => deps.terminateProcessTree!(pid, identity)
        : (pid, identity, observed) =>
            terminateOwnedProcessTree(pid, this.#platform, this.#sourceEnv, identity, observed);

    this.#isPidAlive = deps.isPidAlive ?? probeLocalPidLiveness;

    this.#inspectProcessTree =
      deps.inspectProcessTree ??
      (this.#usesCustomSinglePidProbeOnly
        ? async (rootPid) => {
            const state = await this.#isPidAlive(rootPid);
            if (state === "unknown") {
              return {
                reliable: false,
                rootAlive: true,
                rootIdentityMatched: false,
                survivingDescendants: [],
                reason: `Injected isPidAlive returned unknown for PID ${rootPid}.`
              };
            }
            return {
              reliable: true,
              rootAlive: state === "alive",
              rootIdentityMatched: true,
              survivingDescendants: []
            };
          }
        : (rootPid, expectedIdentity, observed) =>
            inspectLocalProcessTree(
              rootPid,
              expectedIdentity,
              observed,
              this.#platform,
              this.#sourceEnv
            ));

    // NEVER synthesize Node Date.now() as verified OS process identity (REAUDIT-F02-01).
    this.#readProcessIdentity =
      deps.readProcessIdentity ??
      ((pid) => readLocalProcessIdentity(pid, this.#platform, this.#sourceEnv));

    this.#sleep = deps.sleep ?? defaultSleep;
  }

  /** Backward-compatible `GitCommandRunner.exec` delegating to supervised execution. */
  public async exec(args: readonly string[], cwd: string): Promise<GitExecResult> {
    const res = await this.execSupervised({ args, cwd });
    if (res.outcome === "completed" || res.outcome === "nonzero_exit") {
      return {
        exitCode: res.exitCode ?? 1,
        stdout: res.stdout,
        stderr: res.stderr
      };
    }
    throw new WorktreeError(
      res.outcome === "timeout" ? "WT_GIT_PROCESS_TIMEOUT" : "WT_GIT_PROCESS_UNCERTAIN",
      `Supervised git ${args.join(" ")} ended with uncertain outcome "${res.outcome}": ${res.reason}`,
      { worktreePath: cwd, exitCode: res.exitCode }
    );
  }

  async #waitForVerifiedProcessTreeExit(
    rootPid: number,
    expectedIdentity: ProcessIdentity | null,
    observedOwnedPids: Map<number, ProcessIdentity>,
    timeoutMs: number,
    pollIntervalMs: number
  ): Promise<{
    readonly state: PidLivenessState;
    readonly survivingDescendantPids: readonly number[];
    readonly identityMismatch: boolean;
    readonly detail?: string;
  }> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const snapshot = await this.#inspectProcessTree(rootPid, expectedIdentity, observedOwnedPids);
      if (!snapshot.reliable) {
        return {
          state: "unknown",
          survivingDescendantPids: snapshot.survivingDescendants.map((d) => d.pid),
          identityMismatch: false,
          ...(snapshot.reason !== undefined ? { detail: snapshot.reason } : {})
        };
      }

      for (const desc of snapshot.survivingDescendants) {
        observedOwnedPids.set(desc.pid, desc);
      }

      const anyAlive = snapshot.rootAlive || snapshot.survivingDescendants.length > 0;
      if (!anyAlive) {
        return {
          state: "exited",
          survivingDescendantPids: [],
          identityMismatch: !snapshot.rootIdentityMatched
        };
      }

      if (Date.now() >= deadline) {
        return {
          state: "alive",
          survivingDescendantPids: snapshot.survivingDescendants.map((d) => d.pid),
          identityMismatch: !snapshot.rootIdentityMatched,
          detail: snapshot.survivingDescendants.length > 0
            ? `Surviving descendant PID(s): ${snapshot.survivingDescendants.map((d) => `${d.imageName ?? "proc"}(${d.pid})`).join(", ")}`
            : `Root PID ${rootPid} still alive`
        };
      }
      await this.#sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  }

  public async execSupervised(input: SupervisedGitExecInput): Promise<SupervisedGitExecResult> {
    const timeoutMs = input.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    const killVerifyTimeoutMs = input.killVerifyTimeoutMs ?? DEFAULT_KILL_VERIFY_TIMEOUT_MS;
    const killPollIntervalMs = input.killPollIntervalMs ?? DEFAULT_KILL_POLL_INTERVAL_MS;
    const leaseCheckIntervalMs = input.leaseCheckIntervalMs ?? DEFAULT_LEASE_CHECK_INTERVAL_MS;
    const startedAtMs = Date.now();

    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new WorktreeError(
        "WT_INVALID_INPUT",
        `Supervised Git timeoutMs must be a positive integer (received ${String(timeoutMs)}).`
      );
    }

    // Check pre-spawn abort or lease loss before launching any child process.
    if (input.abortSignal?.aborted === true) {
      return {
        outcome: "aborted",
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        childPid: null,
        terminationRequested: false,
        pidExitConfirmed: true,
        uncertain: true,
        durationMs: 0,
        reason: "AbortSignal was already aborted before spawning Git subprocess."
      };
    }

    if (input.verifyLeaseStillValid !== undefined) {
      let validBeforeSpawn = false;
      try {
        validBeforeSpawn = await input.verifyLeaseStillValid();
      } catch {
        validBeforeSpawn = false;
      }
      if (!validBeforeSpawn) {
        return {
          outcome: "lease_expired",
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          childPid: null,
          terminationRequested: false,
          pidExitConfirmed: true,
          uncertain: true,
          durationMs: Date.now() - startedAtMs,
          reason: "Lease fencing validation failed before spawning Git subprocess."
        };
      }
    }

    const sanitizedEnv = buildSanitizedSubprocessEnv({
      profile: "static_check",
      parentEnv: this.#sourceEnv ?? process.env,
      platform: this.#platform
    });

    // Primary Windows path (REAUDIT-F02-02): execute strictly inside a Win32 Kernel Job Object
    // (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, no breakaway, CREATE_SUSPENDED + AssignProcessToJobObject
    // before ResumeThread). Fails closed if containment cannot be established or ANY descendant survives!
    if (this.#useWindowsJobObject) {
      const effectiveArgs =
        isGitBinaryExecutable(this.#gitExecutable) && input.args[0] !== "-C"
          ? ["-C", input.cwd, ...input.args]
          : [...input.args];
      const jobRes = await this.#executeInJobObject({
        executable: this.#gitExecutable,
        args: effectiveArgs,
        cwd: input.cwd,
        env: sanitizedEnv,
        timeoutMs,
        killVerifyTimeoutMs,
        leaseCheckIntervalMs,
        ...(this.#customGitExecutableProvided ? { _testOnlyAllowNonGitExecutable: true } : {}),
        ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {}),
        ...(input.verifyLeaseStillValid !== undefined
          ? { verifyLeaseStillValid: input.verifyLeaseStillValid }
          : {}),
        ...(input.onProcessSpawned !== undefined
          ? { onProcessSpawned: input.onProcessSpawned }
          : {}),
        ...(this.#sourceEnv !== undefined ? { sourceEnv: this.#sourceEnv } : {})
      });

      if (!jobRes.ok || !jobRes.kernelContainmentUsed) {
        // Distinguish explicit pre-resume timeout/abort/lease_expired with confirmed empty Job
        // from host/protocol/containment errors (both remain strictly fail-closed `uncertain: true`!).
        if (
          jobRes.interruptReason !== null &&
          jobRes.kernelContainmentUsed &&
          jobRes.jobEmptyConfirmed &&
          !jobRes.protocolViolation &&
          !jobRes.supervisorDisconnected &&
          jobRes.controlChannelError === null
        ) {
          return {
            outcome: jobRes.interruptReason,
            exitCode: null,
            signal: null,
            stdout: jobRes.stdout,
            stderr: jobRes.stderr,
            childPid: jobRes.childPid,
            processIdentity: jobRes.processIdentity,
            survivingDescendantPids: [],
            identityMismatchDetected: false,
            kernelContainmentUsed: true,
            terminationRequested: true,
            pidExitConfirmed: true,
            uncertain: true,
            durationMs: jobRes.durationMs,
            reason: `${jobRes.interruptDetail}; suspended child terminated before RESUME and verified empty Job.`
          };
        }
        return {
          outcome:
            jobRes.interruptReason !== null && !jobRes.jobEmptyConfirmed
              ? "pid_still_alive"
              : "spawn_error",
          exitCode: jobRes.exitCode,
          signal: null,
          stdout: jobRes.stdout,
          stderr: jobRes.stderr,
          childPid: jobRes.childPid,
          processIdentity: jobRes.processIdentity,
          survivingDescendantPids: jobRes.survivingDescendantPids,
          identityMismatchDetected: false,
          kernelContainmentUsed: jobRes.kernelContainmentUsed,
          terminationRequested: jobRes.terminationRequested,
          pidExitConfirmed: false,
          uncertain: true,
          durationMs: jobRes.durationMs,
          reason: `Windows Kernel Job Object containment failed (${jobRes.stage || "unknown"}): ${jobRes.errorMessage || "unable to guarantee process containment"}`
        };
      }

      if (jobRes.interruptReason !== null) {
        if (!jobRes.jobEmptyConfirmed) {
          return {
            outcome: "pid_still_alive",
            exitCode: jobRes.exitCode,
            signal: null,
            stdout: jobRes.stdout,
            stderr: jobRes.stderr,
            childPid: jobRes.childPid,
            processIdentity: jobRes.processIdentity,
            survivingDescendantPids: jobRes.survivingDescendantPids,
            identityMismatchDetected: false,
            kernelContainmentUsed: true,
            terminationRequested: true,
            pidExitConfirmed: false,
            uncertain: true,
            durationMs: jobRes.durationMs,
            reason: `${jobRes.interruptDetail}; Windows Job Object did not confirm empty process list after TerminateJobObject.`
          };
        }
        return {
          outcome: jobRes.interruptReason,
          exitCode: jobRes.exitCode,
          signal: null,
          stdout: jobRes.stdout,
          stderr: jobRes.stderr,
          childPid: jobRes.childPid,
          processIdentity: jobRes.processIdentity,
          survivingDescendantPids: [],
          identityMismatchDetected: false,
          kernelContainmentUsed: true,
          terminationRequested: true,
          pidExitConfirmed: true,
          uncertain: true,
          durationMs: jobRes.durationMs,
          reason: `${jobRes.interruptDetail}; Windows Job Object terminated and verified zero remaining processes.`
        };
      }

      if (!jobRes.resumed) {
        return {
          outcome: "aborted",
          exitCode: jobRes.exitCode,
          signal: null,
          stdout: jobRes.stdout,
          stderr: jobRes.stderr,
          childPid: jobRes.childPid,
          processIdentity: jobRes.processIdentity,
          survivingDescendantPids: jobRes.survivingDescendantPids,
          identityMismatchDetected: false,
          kernelContainmentUsed: true,
          terminationRequested: true,
          pidExitConfirmed: jobRes.jobEmptyConfirmed,
          uncertain: true,
          durationMs: jobRes.durationMs,
          reason: `Suspended child was never resumed (${jobRes.stage || "pre_resume_abort"}): ${jobRes.errorMessage}`
        };
      }

      if (jobRes.descendantsSurvivedParentExit) {
        return {
          outcome: "pid_still_alive",
          exitCode: jobRes.exitCode,
          signal: null,
          stdout: jobRes.stdout,
          stderr: jobRes.stderr,
          childPid: jobRes.childPid,
          processIdentity: jobRes.processIdentity,
          survivingDescendantPids: jobRes.survivingDescendantPids,
          identityMismatchDetected: false,
          kernelContainmentUsed: true,
          terminationRequested: true,
          pidExitConfirmed: false,
          uncertain: true,
          durationMs: jobRes.durationMs,
          reason: `Descendant process(es) (${jobRes.survivingDescendantPids.join(", ")}) survived parent exit inside Windows Job Object; TerminateJobObject invoked and rollback fails closed.`
        };
      }

      if (!jobRes.jobEmptyConfirmed) {
        return {
          outcome: "pid_state_unknown",
          exitCode: jobRes.exitCode,
          signal: null,
          stdout: jobRes.stdout,
          stderr: jobRes.stderr,
          childPid: jobRes.childPid,
          processIdentity: jobRes.processIdentity,
          survivingDescendantPids: jobRes.survivingDescendantPids,
          identityMismatchDetected: false,
          kernelContainmentUsed: true,
          terminationRequested: jobRes.terminationRequested,
          pidExitConfirmed: false,
          uncertain: true,
          durationMs: jobRes.durationMs,
          reason: `Unable to confirm empty Windows Job Object process list after exit (${jobRes.errorMessage || "query failed"}).`
        };
      }

      if (jobRes.exitCode === 0) {
        return {
          outcome: "completed",
          exitCode: 0,
          signal: null,
          stdout: jobRes.stdout,
          stderr: jobRes.stderr,
          childPid: jobRes.childPid,
          processIdentity: jobRes.processIdentity,
          survivingDescendantPids: [],
          identityMismatchDetected: false,
          kernelContainmentUsed: true,
          terminationRequested: false,
          pidExitConfirmed: true,
          uncertain: false,
          durationMs: jobRes.durationMs,
          reason: `git ${input.args.join(" ")} completed cleanly (exit 0) inside Windows Kernel Job Object with verified empty process list.`
        };
      }

      return {
        outcome: "nonzero_exit",
        exitCode: jobRes.exitCode,
        signal: null,
        stdout: jobRes.stdout,
        stderr: jobRes.stderr,
        childPid: jobRes.childPid,
        processIdentity: jobRes.processIdentity,
        survivingDescendantPids: [],
        identityMismatchDetected: false,
        kernelContainmentUsed: true,
        terminationRequested: false,
        pidExitConfirmed: true,
        uncertain: false,
        durationMs: jobRes.durationMs,
        reason: `git ${input.args.join(" ")} exited with code ${String(jobRes.exitCode)} inside Windows Kernel Job Object: ${redactSecretsFromText(jobRes.stderr.trim() || jobRes.stdout.trim())}`
      };
    }

    let child: ChildProcess;
    try {
      child = this.#spawnProcess(this.#gitExecutable, input.args, {
        cwd: input.cwd,
        env: sanitizedEnv,
        windowsHide: true,
        ...(this.#platform !== "win32" ? { detached: true } : {})
      });
    } catch (error) {
      const msg = redactSecretsFromText(error instanceof Error ? error.message : String(error));
      return {
        outcome: "spawn_error",
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        childPid: null,
        terminationRequested: false,
        pidExitConfirmed: true,
        uncertain: true,
        durationMs: Date.now() - startedAtMs,
        reason: `Failed to spawn Git subprocess: ${msg}`
      };
    }

    const childPid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;
    const observedOwnedPids = new Map<number, ProcessIdentity>();
    // NEVER synthesize Node startedAtMs/Date.now() as verified OS process identity (REAUDIT-F02-01)!
    let rootIdentity: ProcessIdentity | null = null;

    let identityReadPromise: Promise<void> = Promise.resolve();
    if (childPid !== null) {
      identityReadPromise = this.#readProcessIdentity(childPid)
        .then((id) => {
          if (id !== null) {
            rootIdentity = id;
            observedOwnedPids.set(childPid, id);
          }
        })
        .catch(() => {
          rootIdentity = null;
        });
      try {
        input.onProcessSpawned?.(childPid);
      } catch {
        // Observer errors must not break supervision.
      }
    }

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnErrorMessage: string | null = null;
    let interruptReason: "timeout" | "aborted" | "lease_expired" | null = null;
    let interruptDetail = "";
    let terminationRequested = false;
    let terminationOk = true;
    let terminationDetail = "";
    let terminationIdentityMismatch = false;
    let killPromise: Promise<void> | null = null;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const byteLen = Buffer.byteLength(text, "utf8");
      if (stdoutBytes + byteLen <= MAX_OUTPUT_CAPTURE_BYTES) {
        stdout += text;
        stdoutBytes += byteLen;
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const byteLen = Buffer.byteLength(text, "utf8");
      if (stderrBytes + byteLen <= MAX_OUTPUT_CAPTURE_BYTES) {
        stderr += text;
        stderrBytes += byteLen;
      }
    });

    return await new Promise<SupervisedGitExecResult>((resolvePromise) => {
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let leaseTimer: ReturnType<typeof setInterval> | undefined;
      let leaseCheckInFlight = false;

      const clearTimersAndListeners = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (leaseTimer !== undefined) {
          clearInterval(leaseTimer);
          leaseTimer = undefined;
        }
        if (input.abortSignal !== undefined) {
          input.abortSignal.removeEventListener("abort", onAbort);
        }
      };

      const finish = async (): Promise<void> => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimersAndListeners();

        await identityReadPromise;
        if (killPromise !== null) {
          await killPromise;
        }

        const durationMs = Math.max(0, Date.now() - startedAtMs);

        // Spawn/runtime error path: STILL verify OS process-tree exit when childPid was assigned!
        if (spawnErrorMessage !== null) {
          let pidExitConfirmed = childPid === null;
          let survivingDescendantPids: readonly number[] = [];
          let identityMismatch = false;
          if (childPid !== null) {
            const check = await this.#waitForVerifiedProcessTreeExit(
              childPid,
              rootIdentity,
              observedOwnedPids,
              Math.min(killVerifyTimeoutMs, 500),
              killPollIntervalMs
            );
            pidExitConfirmed = check.state === "exited";
            survivingDescendantPids = check.survivingDescendantPids;
            identityMismatch = check.identityMismatch;
          }
          resolvePromise({
            outcome: "spawn_error",
            exitCode: null,
            signal: null,
            stdout,
            stderr,
            childPid,
            processIdentity: rootIdentity,
            survivingDescendantPids,
            identityMismatchDetected: identityMismatch,
            terminationRequested,
            pidExitConfirmed,
            uncertain: true,
            durationMs,
            reason: `Git subprocess spawn/runtime error: ${spawnErrorMessage}`
          });
          return;
        }

        // Interrupt path (timeout / abort / lease_expired): verify ENTIRE process tree exited!
        if (interruptReason !== null) {
          let checkResult: {
            readonly state: PidLivenessState;
            readonly survivingDescendantPids: readonly number[];
            readonly identityMismatch: boolean;
            readonly detail?: string;
          } = {
            state: "unknown",
            survivingDescendantPids: [],
            identityMismatch: terminationIdentityMismatch
          };
          if (childPid !== null) {
            checkResult = await this.#waitForVerifiedProcessTreeExit(
              childPid,
              rootIdentity,
              observedOwnedPids,
              killVerifyTimeoutMs,
              killPollIntervalMs
            );
          }

          const anyIdentityMismatch = terminationIdentityMismatch || checkResult.identityMismatch;
          let outcome: SupervisedGitOutcome = interruptReason;
          let pidExitConfirmed = checkResult.state === "exited" && !anyIdentityMismatch;
          let reason = interruptDetail;

          if (anyIdentityMismatch) {
            outcome = "termination_failed";
            pidExitConfirmed = false;
            reason = `${interruptDetail}; PID reuse/identity mismatch detected for PID ${String(childPid)}; refused to kill unrelated OS process (${terminationDetail}).`;
          } else if (!terminationOk && checkResult.state !== "exited") {
            outcome = "termination_failed";
            pidExitConfirmed = false;
            reason = `${interruptDetail}; ${terminationDetail}`;
          } else if (checkResult.state === "alive") {
            outcome = "pid_still_alive";
            pidExitConfirmed = false;
            reason = `${interruptDetail}; owned process tree for PID ${String(childPid)} remained active (${checkResult.detail ?? "still alive"}).`;
          } else if (checkResult.state === "unknown") {
            outcome = "pid_state_unknown";
            pidExitConfirmed = false;
            reason = `${interruptDetail}; unable to verify exit of process tree for PID ${String(childPid)} (${checkResult.detail ?? "unknown"}).`;
          } else {
            reason = `${interruptDetail}; verified entire owned process tree for PID ${String(childPid)} exited.`;
          }

          resolvePromise({
            outcome,
            exitCode,
            signal: exitSignal,
            stdout,
            stderr,
            childPid,
            processIdentity: rootIdentity,
            survivingDescendantPids: checkResult.survivingDescendantPids,
            identityMismatchDetected: anyIdentityMismatch,
            terminationRequested,
            pidExitConfirmed,
            uncertain: true,
            durationMs,
            reason
          });
          return;
        }

        // Normal completion: parent exit alone is NOT sufficient — verify ZERO surviving descendants!
        if (childPid !== null) {
          const postExitCheck = await this.#waitForVerifiedProcessTreeExit(
            childPid,
            rootIdentity,
            observedOwnedPids,
            Math.min(killVerifyTimeoutMs, 500),
            killPollIntervalMs
          );
          if (postExitCheck.state === "alive") {
            // A descendant (or root) survived parent close! Request cleanup of surviving owned
            // descendants AND fail closed as uncertain (`pid_still_alive`) so worktree is NOT reused!
            terminationRequested = true;
            try {
              await this.#terminateProcessTree(childPid, rootIdentity, observedOwnedPids);
            } catch {
              // Fail closed regardless.
            }
            resolvePromise({
              outcome: "pid_still_alive",
              exitCode,
              signal: exitSignal,
              stdout,
              stderr,
              childPid,
              processIdentity: rootIdentity,
              survivingDescendantPids: postExitCheck.survivingDescendantPids,
              identityMismatchDetected: postExitCheck.identityMismatch,
              terminationRequested,
              pidExitConfirmed: false,
              uncertain: true,
              durationMs,
              reason: `Process tree for PID ${childPid} remained active after parent close (${postExitCheck.detail ?? "surviving descendant"}).`
            });
            return;
          }
          if (postExitCheck.state === "unknown") {
            resolvePromise({
              outcome: "pid_state_unknown",
              exitCode,
              signal: exitSignal,
              stdout,
              stderr,
              childPid,
              processIdentity: rootIdentity,
              survivingDescendantPids: postExitCheck.survivingDescendantPids,
              identityMismatchDetected: postExitCheck.identityMismatch,
              terminationRequested: false,
              pidExitConfirmed: false,
              uncertain: true,
              durationMs,
              reason: `Cannot confirm process-tree exit for PID ${childPid}: ${postExitCheck.detail ?? "unknown"}.`
            });
            return;
          }
        } else {
          // Spawned process had no observable PID -> fail closed as pid_state_unknown!
          resolvePromise({
            outcome: "pid_state_unknown",
            exitCode,
            signal: exitSignal,
            stdout,
            stderr,
            childPid: null,
            processIdentity: null,
            survivingDescendantPids: [],
            identityMismatchDetected: false,
            terminationRequested: false,
            pidExitConfirmed: false,
            uncertain: true,
            durationMs,
            reason: "Spawned Git subprocess had no observable OS PID; failing closed."
          });
          return;
        }

        if (exitCode === 0 && exitSignal === null) {
          resolvePromise({
            outcome: "completed",
            exitCode: 0,
            signal: null,
            stdout,
            stderr,
            childPid,
            processIdentity: rootIdentity,
            survivingDescendantPids: [],
            identityMismatchDetected: false,
            terminationRequested: false,
            pidExitConfirmed: true,
            uncertain: false,
            durationMs,
            reason: `git ${input.args.join(" ")} completed cleanly (exit 0) with verified empty process tree.`
          });
          return;
        }

        resolvePromise({
          outcome: "nonzero_exit",
          exitCode,
          signal: exitSignal,
          stdout,
          stderr,
          childPid,
          processIdentity: rootIdentity,
          survivingDescendantPids: [],
          identityMismatchDetected: false,
          terminationRequested: false,
          pidExitConfirmed: true,
          uncertain: false,
          durationMs,
          reason: `git ${input.args.join(" ")} exited with code ${String(exitCode)} (signal=${String(exitSignal)}): ${redactSecretsFromText(stderr.trim() || stdout.trim())}`
        });
      };

      const triggerInterrupt = (
        reasonCode: "timeout" | "aborted" | "lease_expired",
        detail: string
      ): void => {
        if (interruptReason !== null || settled) {
          return;
        }
        interruptReason = reasonCode;
        interruptDetail = detail;
        clearTimersAndListeners();

        killPromise = (async () => {
          await identityReadPromise;
          if (childPid !== null) {
            terminationRequested = true;
            const termRes = await this.#terminateProcessTree(
              childPid,
              rootIdentity,
              observedOwnedPids
            );
            terminationOk = termRes.ok;
            terminationDetail = termRes.detail;
            terminationIdentityMismatch = termRes.identityMismatch === true;
          } else {
            terminationRequested = false;
            terminationOk = false;
            terminationDetail = "Missing child PID; cannot terminate process tree.";
          }
        })();
        void killPromise.then(() => finish());
      };

      const onAbort = (): void => {
        triggerInterrupt(
          "aborted",
          `AbortSignal triggered while executing git ${input.args.join(" ")}`
        );
      };

      if (input.abortSignal !== undefined) {
        input.abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      timeoutTimer = setTimeout(() => {
        triggerInterrupt(
          "timeout",
          `Git subprocess exceeded timeout (${timeoutMs}ms): git ${input.args.join(" ")}`
        );
      }, timeoutMs);
      timeoutTimer.unref?.();

      if (input.verifyLeaseStillValid !== undefined) {
        leaseTimer = setInterval(() => {
          if (leaseCheckInFlight || settled || interruptReason !== null) {
            return;
          }
          leaseCheckInFlight = true;
          Promise.resolve()
            .then(() => input.verifyLeaseStillValid!())
            .then((valid) => {
              leaseCheckInFlight = false;
              if (!valid) {
                triggerInterrupt(
                  "lease_expired",
                  `Lease fencing became invalid while executing git ${input.args.join(" ")}`
                );
              }
            })
            .catch((err) => {
              leaseCheckInFlight = false;
              const detail = err instanceof Error ? err.message : String(err);
              triggerInterrupt(
                "lease_expired",
                `Lease fencing check failed while executing git ${input.args.join(" ")}: ${redactSecretsFromText(detail)}`
              );
            });
        }, leaseCheckIntervalMs);
        leaseTimer.unref?.();
      }

      child.once("error", (error: Error) => {
        spawnErrorMessage = redactSecretsFromText(error.message);
        void finish();
      });

      child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
        exitCode = code;
        exitSignal = signal;
        void finish();
      });
    });
  }
}
