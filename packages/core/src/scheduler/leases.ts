import { createHash } from "node:crypto";
import type {
  FactoryRepositories,
  LeaseResourceType,
  ResourceLeaseRecord,
  SqlExecutor,
  TransactionalDatabase
} from "../repositories/index.js";
import { RepositoryError } from "../repositories/errors.js";
import { assertHumanReviewActor } from "../workflow/state-machine.js";
import { SchedulerError } from "./errors.js";
import {
  DEFAULT_SLOT_RESOURCE_TYPE,
  type LeaseClaimToken,
  type LeaseFencingGuard,
  type LeaseHeartbeatHandle,
  type LeaseRecoveryResult,
  type SlotLivenessVerifier,
  type StartLeaseHeartbeatOptions
} from "./types.js";

/**
 * Computes a deterministic renewal interval strictly shorter than `ttlMs`
 * (one-third of TTL capped at 60 seconds, giving multiple renewals before expiry).
 */
export function computeSafeLeaseHeartbeatIntervalMs(ttlMs: number): number {
  if (!Number.isInteger(ttlMs) || ttlMs < 2) {
    throw new SchedulerError(
      "SCH_INVALID_INPUT",
      `Lease ttlMs must be an integer >= 2 ms to compute a safe heartbeat interval (received ${String(ttlMs)}).`
    );
  }
  const third = Math.floor(ttlMs / 3);
  const bounded = Math.min(Math.max(third, 1), 60_000);
  return Math.min(bounded, ttlMs - 1);
}

export function formatScopedSlotLeaseKey(projectId: string, slotId: string): string {
  const cleanProjectId = projectId.trim();
  const cleanSlotId = slotId.trim();
  return cleanSlotId.startsWith(`${cleanProjectId}:`)
    ? cleanSlotId
    : `${cleanProjectId}:${cleanSlotId}`;
}

/**
 * Authoritative PostgreSQL advisory lock key for global cross-project concurrency
 * admission per resource type. Shared by both `DagScheduler` and `ResourceLeaseManager`
 * so no execution-lease acquisition path can bypass the global ceiling (FRR-006).
 */
export function globalConcurrencyAdvisoryLockKey(resourceType: LeaseResourceType): string {
  const digest = createHash("sha256")
    .update(`factory:global_concurrency:${resourceType}`, "utf8")
    .digest();
  return digest.readBigInt64BE(0).toString();
}

export interface AcquireSlotLeaseInput {
  readonly projectId: string;
  readonly slotId: string;
  /** Optional explicit DB resourceKey; defaults to project-scoped `<projectId>:<slotId>` (FCR-004). */
  readonly resourceKey?: string;
  readonly resourceType?: LeaseResourceType;
  readonly holderId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly ttlMs: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly actor: string;
  /**
   * Optional explicit global concurrency ceiling override (defaults to `ResourceLeaseManager`'s
   * configured `defaultGlobalMaxConcurrency`, which defaults safely to `1`).
   */
  readonly globalMaxConcurrency?: number;
  /**
   * Internal flag set ONLY when the calling transaction already acquired
   * `pg_advisory_xact_lock(globalConcurrencyAdvisoryLockKey(resourceType))` and verified
   * global capacity (e.g., `DagScheduler.scheduleNextTask`).
   */
  readonly globalCapacityVerifiedInTx?: boolean;
}

export function toLeaseClaimToken(lease: ResourceLeaseRecord): LeaseClaimToken {
  if (lease.taskId === null || lease.attemptId === null) {
    throw new SchedulerError(
      "SCH_INVALID_INPUT",
      `Lease "${lease.id}" is missing taskId or attemptId binding.`,
      { leaseId: lease.id, slotId: lease.slotId }
    );
  }
  return {
    leaseId: lease.id,
    projectId: lease.projectId,
    resourceType: lease.resourceType,
    resourceKey: lease.resourceKey,
    slotId: lease.slotId,
    holderId: lease.holderId,
    fencingToken: lease.fencingToken,
    taskId: lease.taskId,
    attemptId: lease.attemptId,
    expiresAt: lease.expiresAt
  };
}

/**
 * Fail-safe PostgreSQL-backed resource lease manager for Unity Editor / worktree slots.
 *
 * Safety invariants:
 * 1. Atomic acquisition backed by uq_resource_leases_one_holding_per_resource covering
 *    BOTH 'active' and 'recovery_blocked' rows.
 * 2. Monotonic fencing_token per (project_id, resource_type, resource_key) checked at
 *    every execution boundary (assertLeaseFencingValid / renewClaimedLease / releaseClaimedLease).
 * 3. Lease expiration transitions the row to 'recovery_blocked' (never freeing the slot
 *    silently) until a SlotLivenessVerifier proves the stale owner/Unity.exe is gone OR
 *    a human operator explicitly clears the blocked slot.
 */
export class ResourceLeaseManager implements LeaseFencingGuard {
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;
  readonly #defaultGlobalMaxConcurrency: number;

  public constructor(
    db: TransactionalDatabase,
    repos: FactoryRepositories,
    options: { readonly defaultGlobalMaxConcurrency?: number } = {}
  ) {
    this.#db = db;
    this.#repos = repos;
    const rawGlobal = options.defaultGlobalMaxConcurrency ?? 1;
    if (!Number.isInteger(rawGlobal) || rawGlobal < 1) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `ResourceLeaseManager defaultGlobalMaxConcurrency must be an integer >= 1 (received ${String(rawGlobal)}).`
      );
    }
    this.#defaultGlobalMaxConcurrency = rawGlobal;
  }

  public async acquireSlotLease(
    input: AcquireSlotLeaseInput,
    executor?: SqlExecutor
  ): Promise<ResourceLeaseRecord> {
    if (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
      throw new SchedulerError("SCH_INVALID_INPUT", "Lease ttlMs must be a positive integer.", {
        projectId: input.projectId,
        slotId: input.slotId
      });
    }
    const effectiveGlobalMax = input.globalMaxConcurrency ?? this.#defaultGlobalMaxConcurrency;
    if (!Number.isInteger(effectiveGlobalMax) || effectiveGlobalMax < 1) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `globalMaxConcurrency must be an integer >= 1 (received ${String(effectiveGlobalMax)}).`,
        { projectId: input.projectId, slotId: input.slotId }
      );
    }
    const resourceType = input.resourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;
    const scopedResourceKey =
      input.resourceKey !== undefined && input.resourceKey.trim().length > 0
        ? input.resourceKey.trim()
        : formatScopedSlotLeaseKey(input.projectId, input.slotId);

    const run = async (tx: SqlExecutor): Promise<ResourceLeaseRecord> => {
      try {
        if (input.globalCapacityVerifiedInTx !== true) {
          await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
            globalConcurrencyAdvisoryLockKey(resourceType)
          ]);
          const globalHolding = await this.#repos.telemetryLeases.listAllHoldingLeases(
            resourceType,
            tx
          );
          if (globalHolding.length >= effectiveGlobalMax) {
            throw new SchedulerError(
              "SCH_SLOT_CONFLICT",
              `Global concurrency ceiling reached (${globalHolding.length}/${effectiveGlobalMax} holding ${resourceType} leases).`,
              { projectId: input.projectId, slotId: input.slotId, taskId: input.taskId }
            );
          }
        }

        const lease = await this.#repos.telemetryLeases.acquireLease(
          {
            projectId: input.projectId,
            resourceType,
            resourceKey: scopedResourceKey,
            slotId: input.slotId,
            holderId: input.holderId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            ownerPid: input.ownerPid ?? null,
            ownerHostname: input.ownerHostname ?? null,
            ttlMs: input.ttlMs
          },
          tx
        );

        await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: input.projectId,
            taskId: input.taskId,
            attemptId: input.attemptId,
            eventType: "lease.acquired",
            actor: input.actor,
            payload: {
              lease_id: lease.id,
              resource_type: lease.resourceType,
              slot_id: lease.slotId,
              holder_id: lease.holderId,
              fencing_token: lease.fencingToken,
              expires_at: lease.expiresAt
            }
          },
          tx
        );

        return lease;
      } catch (error) {
        if (error instanceof RepositoryError && error.code === "DB_LEASE_CONFLICT") {
          throw new SchedulerError(
            "SCH_SLOT_CONFLICT",
            `Slot "${input.slotId}" (${resourceType}) is already held by an active or recovery-blocked lease.`,
            { projectId: input.projectId, slotId: input.slotId, taskId: input.taskId }
          );
        }
        throw error;
      }
    };

    return executor !== undefined ? run(executor) : this.#db.withTransaction(run);
  }

  public async assertLeaseFencingValid(
    claim: LeaseClaimToken,
    executor?: SqlExecutor
  ): Promise<ResourceLeaseRecord> {
    const valid = await this.#repos.telemetryLeases.verifyActiveLease(
      {
        leaseId: claim.leaseId,
        projectId: claim.projectId,
        resourceType: claim.resourceType,
        resourceKey: claim.resourceKey,
        slotId: claim.slotId,
        holderId: claim.holderId,
        fencingToken: claim.fencingToken,
        taskId: claim.taskId,
        attemptId: claim.attemptId
      },
      executor
    );

    if (valid !== undefined) {
      return valid;
    }

    const current = await this.#repos.telemetryLeases.getLeaseById(
      claim.leaseId,
      executor ?? this.#db
    );
    if (current === undefined) {
      throw new SchedulerError(
        "SCH_STALE_LEASE_FENCING",
        `Lease "${claim.leaseId}" does not exist; stale owner must abort immediately.`,
        {
          leaseId: claim.leaseId,
          slotId: claim.slotId,
          fencingToken: claim.fencingToken,
          taskId: claim.taskId,
          attemptId: claim.attemptId
        }
      );
    }

    if (current.status === "recovery_blocked" || current.status === "expired") {
      throw new SchedulerError(
        "SCH_LEASE_EXPIRED",
        `Lease "${claim.leaseId}" (token=${claim.fencingToken}) is no longer active (status=${current.status}); aborting execution to prevent concurrent writes.`,
        {
          leaseId: claim.leaseId,
          slotId: claim.slotId,
          fencingToken: claim.fencingToken,
          taskId: claim.taskId,
          attemptId: claim.attemptId
        }
      );
    }

    throw new SchedulerError(
      "SCH_STALE_LEASE_FENCING",
      `Lease "${claim.leaseId}" failed ownership/fencing/TTL validation (status=${current.status}, expiresAt=${current.expiresAt}); stale worker fenced out.`,
      {
        leaseId: claim.leaseId,
        slotId: claim.slotId,
        fencingToken: claim.fencingToken,
        taskId: claim.taskId,
        attemptId: claim.attemptId
      }
    );
  }

  public async renewClaimedLease(
    claim: LeaseClaimToken,
    ttlMs: number
  ): Promise<ResourceLeaseRecord> {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new SchedulerError("SCH_INVALID_INPUT", "Renewal ttlMs must be a positive integer.", {
        leaseId: claim.leaseId,
        slotId: claim.slotId
      });
    }

    const renewed = await this.#repos.telemetryLeases.renewLease({
      leaseId: claim.leaseId,
      projectId: claim.projectId,
      resourceType: claim.resourceType,
      resourceKey: claim.resourceKey,
      holderId: claim.holderId,
      fencingToken: claim.fencingToken,
      slotId: claim.slotId,
      taskId: claim.taskId,
      attemptId: claim.attemptId,
      ttlMs
    });

    if (renewed === undefined) {
      const current = await this.#repos.telemetryLeases.getLeaseById(claim.leaseId);
      if (current !== undefined && (current.status === "recovery_blocked" || current.status === "expired")) {
        throw new SchedulerError(
          "SCH_LEASE_EXPIRED",
          `Cannot renew lease "${claim.leaseId}" (holder=${claim.holderId}, slot=${claim.slotId}, token=${claim.fencingToken}): lease status is "${current.status}".`,
          {
            leaseId: claim.leaseId,
            slotId: claim.slotId,
            fencingToken: claim.fencingToken,
            taskId: claim.taskId,
            attemptId: claim.attemptId
          }
        );
      }
      throw new SchedulerError(
        "SCH_STALE_LEASE_FENCING",
        `Cannot renew lease "${claim.leaseId}" (holder=${claim.holderId}, slot=${claim.slotId}, token=${claim.fencingToken}): lease expired, released, or ownership/fencing mismatch.`,
        {
          leaseId: claim.leaseId,
          slotId: claim.slotId,
          fencingToken: claim.fencingToken,
          taskId: claim.taskId,
          attemptId: claim.attemptId
        }
      );
    }

    if (
      renewed.projectId !== claim.projectId ||
      renewed.resourceType !== claim.resourceType ||
      renewed.resourceKey !== claim.resourceKey ||
      renewed.holderId !== claim.holderId ||
      renewed.slotId !== claim.slotId ||
      renewed.taskId !== claim.taskId ||
      renewed.attemptId !== claim.attemptId ||
      renewed.fencingToken !== claim.fencingToken
    ) {
      throw new SchedulerError(
        "SCH_STALE_LEASE_FENCING",
        `Renewed lease "${claim.leaseId}" ownership metadata diverged from claimed token; aborting execution.`,
        {
          leaseId: claim.leaseId,
          slotId: claim.slotId,
          fencingToken: claim.fencingToken,
          taskId: claim.taskId,
          attemptId: claim.attemptId
        }
      );
    }

    return renewed;
  }

  /**
   * Starts a non-overlapping deterministic lease renewal heartbeat for a claimed slot.
   * - Validates holder, slot, task, attempt, and fencing token on every renewal.
   * - Stops cleanly via `await handle.stop()` (awaiting any in-flight renewal so release never races).
   * - On renewal failure, aborts `handle.signal` immediately and stops scheduling renewals.
   */
  public startLeaseHeartbeat(
    claim: LeaseClaimToken,
    options: StartLeaseHeartbeatOptions
  ): LeaseHeartbeatHandle {
    if (!Number.isInteger(options.ttlMs) || options.ttlMs < 2) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `Heartbeat ttlMs must be an integer >= 2 ms (received ${String(options.ttlMs)}).`,
        {
          leaseId: claim.leaseId,
          slotId: claim.slotId,
          taskId: claim.taskId,
          attemptId: claim.attemptId
        }
      );
    }

    const intervalMs =
      options.intervalMs ?? computeSafeLeaseHeartbeatIntervalMs(options.ttlMs);
    if (!Number.isInteger(intervalMs) || intervalMs <= 0 || intervalMs >= options.ttlMs) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `Heartbeat intervalMs (${String(intervalMs)}) must be a positive integer strictly less than ttlMs (${String(options.ttlMs)}).`,
        {
          leaseId: claim.leaseId,
          slotId: claim.slotId,
          taskId: claim.taskId,
          attemptId: claim.attemptId
        }
      );
    }

    const abortController = new AbortController();
    let currentClaim: LeaseClaimToken = claim;
    let renewalCount = 0;
    let stopped = false;
    let failed = false;
    let failureError: Error | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: Promise<void> | null = null;

    const scheduleNext = (): void => {
      if (stopped || failed) {
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        if (stopped || failed) {
          return;
        }
        inFlight = runTick();
      }, intervalMs);
      timer.unref?.();
    };

    const runTick = async (): Promise<void> => {
      try {
        const renewed = await this.renewClaimedLease(currentClaim, options.ttlMs);
        currentClaim = {
          ...currentClaim,
          expiresAt: renewed.expiresAt
        };
        renewalCount += 1;
        if (!stopped && !failed) {
          scheduleNext();
        }
      } catch (error) {
        if (stopped) {
          return;
        }
        const err =
          error instanceof Error
            ? error
            : new SchedulerError(
                "SCH_STALE_LEASE_FENCING",
                `Lease heartbeat renewal failed: ${String(error)}`,
                {
                  leaseId: currentClaim.leaseId,
                  slotId: currentClaim.slotId,
                  fencingToken: currentClaim.fencingToken,
                  taskId: currentClaim.taskId,
                  attemptId: currentClaim.attemptId
                }
              );
        failed = true;
        failureError = err;
        if (!abortController.signal.aborted) {
          abortController.abort(err);
        }
        try {
          options.onRenewalFailure?.(err, currentClaim);
        } catch {
          // Never allow observer errors to leave heartbeat state inconsistent.
        }
      } finally {
        inFlight = null;
      }
    };

    scheduleNext();

    return {
      signal: abortController.signal,
      ttlMs: options.ttlMs,
      intervalMs,
      get currentClaim(): LeaseClaimToken {
        return currentClaim;
      },
      get renewalCount(): number {
        return renewalCount;
      },
      get failed(): boolean {
        return failed;
      },
      get failureError(): Error | null {
        return failureError;
      },
      assertHealthy(): void {
        if (failed) {
          throw (
            failureError ??
            new SchedulerError(
              "SCH_STALE_LEASE_FENCING",
              `Lease "${currentClaim.leaseId}" heartbeat failed; refusing further execution.`,
              {
                leaseId: currentClaim.leaseId,
                slotId: currentClaim.slotId,
                fencingToken: currentClaim.fencingToken,
                taskId: currentClaim.taskId,
                attemptId: currentClaim.attemptId
              }
            )
          );
        }
      },
      async stop(): Promise<void> {
        stopped = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (inFlight !== null) {
          await inFlight;
        }
      }
    };
  }

  /**
   * Idempotent safe release:
   * - If the lease is active and owned by (holderId, fencingToken), releases it and logs audit.
   * - If the exact same (leaseId, holderId, fencingToken) is already 'released', returns
   *   alreadyReleased=true idempotently without error.
   * - If held by another owner or in recovery_blocked/expired state, throws SCH_STALE_LEASE_FENCING.
   */
  public async releaseClaimedLease(
    claim: LeaseClaimToken,
    actor = claim.holderId
  ): Promise<{ readonly lease: ResourceLeaseRecord; readonly alreadyReleased: boolean }> {
    return this.#db.withTransaction(async (tx) => {
      const existing = await this.#repos.telemetryLeases.getLeaseById(claim.leaseId, tx);
      if (existing === undefined) {
        throw new SchedulerError(
          "SCH_ENTITY_NOT_FOUND",
          `Lease "${claim.leaseId}" not found for release.`,
          { leaseId: claim.leaseId, slotId: claim.slotId }
        );
      }

      if (
        existing.holderId !== claim.holderId ||
        existing.fencingToken !== claim.fencingToken
      ) {
        throw new SchedulerError(
          "SCH_STALE_LEASE_FENCING",
          `Cannot release lease "${claim.leaseId}": holder or fencing token mismatch.`,
          {
            leaseId: claim.leaseId,
            slotId: claim.slotId,
            fencingToken: claim.fencingToken
          }
        );
      }

      if (existing.status === "released") {
        return { lease: existing, alreadyReleased: true };
      }

      if (existing.status !== "active") {
        throw new SchedulerError(
          "SCH_STALE_LEASE_FENCING",
          `Cannot release lease "${claim.leaseId}" in status "${existing.status}"; use recovery flow if blocked.`,
          {
            leaseId: claim.leaseId,
            slotId: claim.slotId,
            fencingToken: claim.fencingToken
          }
        );
      }

      const released = await this.#repos.telemetryLeases.releaseLease(
        claim.leaseId,
        claim.holderId,
        tx,
        claim.fencingToken
      );

      await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: released.projectId,
          taskId: released.taskId,
          attemptId: released.attemptId,
          eventType: "lease.released",
          actor,
          payload: {
            lease_id: released.id,
            slot_id: released.slotId,
            holder_id: released.holderId,
            fencing_token: released.fencingToken
          }
        },
        tx
      );

      return { lease: released, alreadyReleased: false };
    });
  }

  /**
   * Transitions expired active leases for a project into 'recovery_blocked' and
   * appends audit events. Never silently frees an expired slot.
   */
  public async sweepExpiredLeases(
    projectId: string,
    actor = "scheduler"
  ): Promise<readonly ResourceLeaseRecord[]> {
    return this.#db.withTransaction(async (tx) => {
      const newlyBlocked = await this.#repos.telemetryLeases.blockExpiredLeasesForRecovery(
        projectId,
        "Lease TTL expired without release; slot blocked pending liveness verification or operator clearance.",
        tx
      );

      for (const lease of newlyBlocked) {
        await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId,
            taskId: lease.taskId,
            attemptId: lease.attemptId,
            eventType: "lease.expired_blocked_for_recovery",
            actor,
            payload: {
              lease_id: lease.id,
              slot_id: lease.slotId,
              holder_id: lease.holderId,
              fencing_token: lease.fencingToken,
              owner_pid: lease.ownerPid,
              owner_hostname: lease.ownerHostname,
              expires_at: lease.expiresAt
            }
          },
          tx
        );
      }

      return newlyBlocked;
    });
  }

  /**
   * Automated safe recovery path for FCT-P0-07 / FCT-P1-03: clears a 'recovery_blocked'
   * lease ONLY if the supplied SlotLivenessVerifier affirmatively proves the previous
   * owner and Unity process are terminated. Otherwise keeps the slot blocked and throws
   * SCH_UNSAFE_RECOVERY.
   */
  public async recoverBlockedLeaseWithVerifier(
    leaseId: string,
    expectedFencingToken: number,
    verifier: SlotLivenessVerifier,
    actor = "scheduler-recovery"
  ): Promise<LeaseRecoveryResult> {
    const existing = await this.#repos.telemetryLeases.getLeaseById(leaseId);
    if (existing === undefined) {
      throw new SchedulerError("SCH_ENTITY_NOT_FOUND", `Lease "${leaseId}" not found.`, {
        leaseId
      });
    }
    if (existing.status !== "recovery_blocked" || existing.fencingToken !== expectedFencingToken) {
      throw new SchedulerError(
        "SCH_STALE_LEASE_FENCING",
        `Lease "${leaseId}" is not recovery_blocked with fencing_token=${expectedFencingToken} (status=${existing.status}, token=${existing.fencingToken}).`,
        { leaseId, slotId: existing.slotId, fencingToken: expectedFencingToken }
      );
    }

    const probe = await verifier.verifyOwnerTerminated(existing);
    if (!probe.safeToRecover) {
      throw new SchedulerError(
        "SCH_UNSAFE_RECOVERY",
        `Refusing to reclaim slot "${existing.slotId}": ${probe.reason}. Slot remains recovery_blocked for operator intervention.`,
        { leaseId, slotId: existing.slotId, fencingToken: expectedFencingToken }
      );
    }

    return this.#db.withTransaction(async (tx) => {
      const recovered = await this.#repos.telemetryLeases.completeLeaseRecovery(
        {
          leaseId,
          expectedFencingToken,
          recoveredBy: actor,
          recoveryReason: `Verified safe recovery: ${probe.reason}`
        },
        tx
      );

      const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: recovered.projectId,
          taskId: recovered.taskId,
          attemptId: recovered.attemptId,
          eventType: "lease.recovery_cleared_verified",
          actor,
          payload: {
            lease_id: recovered.id,
            slot_id: recovered.slotId,
            fencing_token: recovered.fencingToken,
            reason: probe.reason
          }
        },
        tx
      );

      return { lease: recovered, auditEvent };
    });
  }

  /**
   * Explicit human operator clearance for a recovery_blocked slot after manually
   * verifying that no stale worker or Unity.exe process is writing to the worktree.
   */
  public async clearBlockedLeaseByOperator(
    leaseId: string,
    expectedFencingToken: number,
    operatorActor: string,
    reason: string
  ): Promise<LeaseRecoveryResult> {
    let humanActor: string;
    try {
      humanActor = assertHumanReviewActor(operatorActor);
    } catch {
      throw new SchedulerError(
        "SCH_UNAUTHORIZED_OPERATOR",
        `Actor "${operatorActor}" is not permitted for manual operator slot recovery clearance.`,
        { leaseId }
      );
    }

    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        "Manual operator slot recovery clearance requires a non-empty reason.",
        { leaseId }
      );
    }

    return this.#db.withTransaction(async (tx) => {
      const recovered = await this.#repos.telemetryLeases.completeLeaseRecovery(
        {
          leaseId,
          expectedFencingToken,
          recoveredBy: humanActor,
          recoveryReason: `Operator clearance: ${trimmedReason}`
        },
        tx
      );

      const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: recovered.projectId,
          taskId: recovered.taskId,
          attemptId: recovered.attemptId,
          eventType: "lease.recovery_cleared_by_operator",
          actor: humanActor,
          payload: {
            lease_id: recovered.id,
            slot_id: recovered.slotId,
            fencing_token: recovered.fencingToken,
            reason: trimmedReason
          }
        },
        tx
      );

      return { lease: recovered, auditEvent };
    });
  }
}
