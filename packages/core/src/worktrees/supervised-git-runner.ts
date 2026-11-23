import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import { redactSecretsFromText } from "../config/secrets.js";
import { WorktreeError } from "./errors.js";
import type {
  GitCommandRunner,
  GitExecResult,
  PidLivenessState,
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

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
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

/**
 * Terminates strictly the owned child process tree:
 * - On Windows (`win32`): executes `taskkill /PID <pid> /T /F` (never kills unrelated PIDs).
 * - On POSIX: sends `SIGKILL` to the exact child PID.
 */
export async function terminateOwnedProcessTree(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  sourceEnv?: Readonly<Record<string, string | undefined>>
): Promise<{ readonly requested: boolean; readonly ok: boolean; readonly detail: string }> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      requested: false,
      ok: false,
      detail: `Invalid child PID (${String(pid)}); cannot request termination.`
    };
  }

  if (platform === "win32") {
    try {
      const sanitizedEnv = buildSanitizedSubprocessEnv({
        profile: "static_check",
        parentEnv: sourceEnv ?? process.env,
        platform
      });
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        env: sanitizedEnv
      });
      return {
        requested: true,
        ok: true,
        detail: `taskkill /PID ${pid} /T /F succeeded.`
      };
    } catch (error) {
      // taskkill exits 128 if the process already exited before taskkill ran;
      // caller STILL verifies actual PID exit via `probeLocalPidLiveness`!
      const errObj = error as { readonly code?: unknown; readonly stderr?: unknown; readonly message?: unknown };
      const stderr = typeof errObj.stderr === "string" ? errObj.stderr.trim() : "";
      const detail = stderr.length > 0 ? stderr : (error instanceof Error ? error.message : String(error));
      if (errObj.code === 128 || /not found/i.test(detail)) {
        return {
          requested: true,
          ok: true,
          detail: `Process ${pid} not found during taskkill (${detail}); verifying liveness.`
        };
      }
      return {
        requested: true,
        ok: false,
        detail: `taskkill /PID ${pid} /T /F failed: ${redactSecretsFromText(detail)}`
      };
    }
  }

  try {
    process.kill(pid, "SIGKILL");
    return {
      requested: true,
      ok: true,
      detail: `SIGKILL sent to PID ${pid}.`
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

/**
 * Supervised Git subprocess runner (`P4-T04`, Architecture v1.0 Section 11).
 *
 * Key invariants:
 * 1. Uses `spawn()` with explicit child PID ownership tracking (`childPid`).
 * 2. Enforces wall-clock timeout, external `AbortSignal`, and optional periodic lease fencing checks.
 * 3. NEVER infers termination merely because an `AbortSignal` was emitted: requests Windows
 *    process-tree termination (`taskkill /PID <pid> /T /F`) and affirmatively verifies PID exit
 *    via `isPidAlive(pid)` before concluding termination succeeded.
 * 4. Fails CLOSED (`uncertain: true`) on timeout, abort, lease expiry, termination failure,
 *    lingering child PID (`pid_still_alive`), or unknown PID state (`pid_state_unknown`).
 */
export class SupervisedGitProcessRunner implements GitCommandRunner {
  readonly #gitExecutable: string;
  readonly #platform: NodeJS.Platform;
  readonly #sourceEnv: Readonly<Record<string, string | undefined>> | undefined;
  readonly #spawnProcess: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly windowsHide: boolean;
    }
  ) => ChildProcess;
  readonly #terminateProcessTree: (
    pid: number
  ) => Promise<{ readonly requested: boolean; readonly ok: boolean; readonly detail: string }>;
  readonly #isPidAlive: (pid: number) => Promise<PidLivenessState>;
  readonly #sleep: (ms: number) => Promise<void>;

  public constructor(deps: SupervisedGitProcessRunnerDeps = {}) {
    this.#gitExecutable = deps.gitExecutable ?? "git";
    this.#platform = deps.platform ?? process.platform;
    this.#sourceEnv = deps.sourceEnv;
    this.#spawnProcess =
      deps.spawnProcess ??
      ((command, args, options) =>
        spawn(command, [...args], {
          cwd: options.cwd,
          env: options.env,
          windowsHide: options.windowsHide,
          stdio: ["ignore", "pipe", "pipe"]
        }));
    this.#terminateProcessTree =
      deps.terminateProcessTree ??
      ((pid) => terminateOwnedProcessTree(pid, this.#platform, this.#sourceEnv));
    this.#isPidAlive = deps.isPidAlive ?? probeLocalPidLiveness;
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

  async #waitForVerifiedPidExit(
    pid: number,
    timeoutMs: number,
    pollIntervalMs: number
  ): Promise<PidLivenessState> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const state = await this.#isPidAlive(pid);
      if (state === "exited" || state === "unknown") {
        return state;
      }
      if (Date.now() >= deadline) {
        return "alive";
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

    let child: ChildProcess;
    try {
      child = this.#spawnProcess(this.#gitExecutable, input.args, {
        cwd: input.cwd,
        env: sanitizedEnv,
        windowsHide: true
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
    if (childPid !== null) {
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
    let childExited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnErrorMessage: string | null = null;
    let interruptReason: "timeout" | "aborted" | "lease_expired" | null = null;
    let interruptDetail = "";
    let terminationRequested = false;
    let terminationOk = true;
    let terminationDetail = "";
    let terminatingPromise: Promise<void> | null = null;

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

        if (terminatingPromise !== null) {
          await terminatingPromise;
        }

        const durationMs = Math.max(0, Date.now() - startedAtMs);

        if (spawnErrorMessage !== null) {
          resolvePromise({
            outcome: "spawn_error",
            exitCode: null,
            signal: null,
            stdout,
            stderr,
            childPid,
            terminationRequested,
            pidExitConfirmed: childExited,
            uncertain: true,
            durationMs,
            reason: `Git subprocess spawn/runtime error: ${spawnErrorMessage}`
          });
          return;
        }

        // If an interrupt occurred (timeout / abort / lease_expired), NEVER trust AbortSignal
        // or child close alone — explicitly verify child PID exit liveness!
        if (interruptReason !== null) {
          let pidState: PidLivenessState = "unknown";
          if (childPid !== null) {
            pidState = await this.#waitForVerifiedPidExit(
              childPid,
              killVerifyTimeoutMs,
              killPollIntervalMs
            );
          }

          let outcome: SupervisedGitOutcome = interruptReason;
          let pidExitConfirmed = pidState === "exited";
          let reason = interruptDetail;

          if (!terminationOk && pidState !== "exited") {
            outcome = "termination_failed";
            pidExitConfirmed = false;
            reason = `${interruptDetail}; ${terminationDetail}`;
          } else if (pidState === "alive") {
            outcome = "pid_still_alive";
            pidExitConfirmed = false;
            reason = `${interruptDetail}; supervised child PID ${String(childPid)} remained alive after termination request.`;
          } else if (pidState === "unknown") {
            outcome = "pid_state_unknown";
            pidExitConfirmed = false;
            reason = `${interruptDetail}; unable to verify exit state of child PID ${String(childPid)}.`;
          } else {
            reason = `${interruptDetail}; verified child PID ${String(childPid)} exited.`;
          }

          resolvePromise({
            outcome,
            exitCode,
            signal: exitSignal,
            stdout,
            stderr,
            childPid,
            terminationRequested,
            pidExitConfirmed,
            uncertain: true,
            durationMs,
            reason
          });
          return;
        }

        // Normal completion: confirm PID is no longer alive (when PID was known).
        if (childPid !== null) {
          const postExitState = await this.#waitForVerifiedPidExit(
            childPid,
            Math.min(killVerifyTimeoutMs, 500),
            killPollIntervalMs
          );
          if (postExitState === "alive") {
            resolvePromise({
              outcome: "pid_still_alive",
              exitCode,
              signal: exitSignal,
              stdout,
              stderr,
              childPid,
              terminationRequested: false,
              pidExitConfirmed: false,
              uncertain: true,
              durationMs,
              reason: `Child PID ${childPid} still reports alive after close event.`
            });
            return;
          }
          if (postExitState === "unknown") {
            resolvePromise({
              outcome: "pid_state_unknown",
              exitCode,
              signal: exitSignal,
              stdout,
              stderr,
              childPid,
              terminationRequested: false,
              pidExitConfirmed: false,
              uncertain: true,
              durationMs,
              reason: `Cannot confirm exit state for child PID ${childPid}.`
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
            terminationRequested: false,
            pidExitConfirmed: true,
            uncertain: false,
            durationMs,
            reason: `git ${input.args.join(" ")} completed cleanly (exit 0).`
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

        terminatingPromise = (async () => {
          if (childPid !== null) {
            terminationRequested = true;
            const termRes = await this.#terminateProcessTree(childPid);
            terminationOk = termRes.ok;
            terminationDetail = termRes.detail;
          } else {
            terminationRequested = false;
            terminationOk = false;
            terminationDetail = "Missing child PID; cannot terminate process tree.";
          }
          await finish();
        })();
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
        childExited = true;
        exitCode = code;
        exitSignal = signal;
        void finish();
      });
    });
  }
}
