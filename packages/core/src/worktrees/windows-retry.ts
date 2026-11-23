import { SchedulerError } from "../scheduler/errors.js";
import { WorkflowError } from "../workflow/errors.js";
import { WorktreeError } from "./errors.js";

/**
 * Bounded Windows transient filesystem-lock retry constants (`P3I-003` / `P4-T04`).
 * Targets ONLY verified transient OS file-lock errors on safe non-destructive
 * filesystem operations; NEVER retries uncertain destructive Git commands or
 * non-retryable domain/permission/path errors.
 */
export const DEFAULT_P3I003_MAX_RETRIES = 3;
export const MAX_ALLOWED_P3I003_RETRIES = 5;
export const DEFAULT_P3I003_BASE_DELAY_MS = 100;
export const DEFAULT_P3I003_MAX_DELAY_MS = 1_000;

export const RETRYABLE_WINDOWS_FS_ERROR_CODES = [
  "EBUSY",
  "EPERM",
  "EACCES",
  "EMFILE",
  "ENFILE"
] as const;

const RETRYABLE_FS_CODE_SET: ReadonlySet<string> = new Set(RETRYABLE_WINDOWS_FS_ERROR_CODES);

export interface P3I003RetryClassification {
  readonly retryable: boolean;
  readonly errorCode: string | null;
  readonly reason: string;
}

export interface P3I003RetryAttemptEvent {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly delayMs: number;
  readonly errorCode: string;
  readonly operation: string;
}

export interface P3I003WindowsRetryOptions {
  readonly operation?: string;
  /** Maximum retries after the initial attempt (bounded 0..5, defaults to 3). */
  readonly maxRetries?: number;
  /** Linear backoff base delay in milliseconds (defaults to 100ms). */
  readonly baseDelayMs?: number;
  /** Upper bound for per-retry delay in milliseconds (defaults to 1000ms). */
  readonly maxDelayMs?: number;
  /**
   * Pre-retry safety gate evaluated before every retry (e.g. verifying active lease
   * fencing and absence of active Unity/Git processes). Returning `{ allowed: false }`
   * immediately stops retrying and rethrows the original error.
   */
  readonly canRetryBeforeAttempt?: () => Promise<{
    readonly allowed: boolean;
    readonly reason?: string;
  }>;
  readonly onRetry?: (event: P3I003RetryAttemptEvent) => void;
  /** Injectable deterministic sleep hook for Tier A tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/**
 * Classifies whether an error is a verified transient Windows filesystem-lock error
 * eligible for bounded `P3I-003` retry.
 *
 * Strictly rejects:
 * - Any domain error (`WorktreeError`, `SchedulerError`, `WorkflowError`).
 * - Any uncertain Git execution outcome (`uncertain === true`).
 * - Any non-transient OS error (`ENOENT`, `EISDIR`, `EINVAL`, `ENOSPC`, `ENOTDIR`, etc.).
 */
export function classifyP3I003WindowsLockError(error: unknown): P3I003RetryClassification {
  if (
    error instanceof WorktreeError ||
    error instanceof SchedulerError ||
    error instanceof WorkflowError
  ) {
    return {
      retryable: false,
      errorCode: error.code,
      reason: `Control Plane domain error "${error.code}" is never retryable under P3I-003.`
    };
  }

  if (typeof error === "object" && error !== null) {
    const candidate = error as { readonly code?: unknown; readonly uncertain?: unknown };
    if (candidate.uncertain === true) {
      return {
        retryable: false,
        errorCode: typeof candidate.code === "string" ? candidate.code : null,
        reason: "Uncertain Git/subprocess outcome is strictly non-retryable under P3I-003."
      };
    }

    const code = typeof candidate.code === "string" ? candidate.code.toUpperCase() : null;
    if (code !== null && RETRYABLE_FS_CODE_SET.has(code)) {
      return {
        retryable: true,
        errorCode: code,
        reason: `Transient Windows filesystem lock code "${code}" is eligible for bounded retry.`
      };
    }

    return {
      retryable: false,
      errorCode: code,
      reason:
        code !== null
          ? `OS error code "${code}" is not in the P3I-003 transient lock allowlist.`
          : "Error lacks an allowlisted transient filesystem error code."
    };
  }

  return {
    retryable: false,
    errorCode: null,
    reason: "Non-object error is not retryable under P3I-003."
  };
}

/**
 * Executes a safe, idempotent filesystem operation (e.g. writing/fsyncing external recovery
 * evidence or unlinking a stale lockfile) with bounded deterministic `P3I-003` Windows lock
 * retries. Never retries uncertain destructive Git commands, never retries after fencing loss,
 * and never retries while Unity/Git processes are active.
 */
export async function executeWithP3I003WindowsRetry<T>(
  fn: (attemptIndex: number) => Promise<T> | T,
  options: P3I003WindowsRetryOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_P3I003_MAX_RETRIES;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_ALLOWED_P3I003_RETRIES) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `P3I-003 maxRetries must be an integer between 0 and ${MAX_ALLOWED_P3I003_RETRIES} (received ${String(maxRetries)}).`
    );
  }
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_P3I003_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_P3I003_MAX_DELAY_MS;
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 0 || !Number.isInteger(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new WorktreeError(
      "WT_INVALID_INPUT",
      `Invalid P3I-003 backoff bounds (baseDelayMs=${String(baseDelayMs)}, maxDelayMs=${String(maxDelayMs)}).`
    );
  }
  const operation = options.operation ?? "windows_fs_operation";
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      const classification = classifyP3I003WindowsLockError(error);
      if (!classification.retryable || attempt >= maxRetries) {
        throw error;
      }

      if (options.canRetryBeforeAttempt !== undefined) {
        const gate = await options.canRetryBeforeAttempt();
        if (!gate.allowed) {
          throw error;
        }
      }

      const delayMs = Math.min(baseDelayMs * (attempt + 1), maxDelayMs);
      options.onRetry?.({
        attempt: attempt + 1,
        maxRetries,
        delayMs,
        errorCode: classification.errorCode ?? "UNKNOWN",
        operation
      });

      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }
  }
}
