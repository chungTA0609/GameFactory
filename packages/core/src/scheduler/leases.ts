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
  type LeaseRecoveryResult,
  type SlotLivenessVerifier
} from "./types.js";

export interface AcquireSlotLeaseInput {
  readonly projectId: string;
  readonly slotId: string;
  readonly resourceType?: LeaseResourceType;
  readonly holderId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly ttlMs: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly actor: string;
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

  public constructor(db: TransactionalDatabase, repos: FactoryRepositories) {
    this.#db = db;
    this.#repos = repos;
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
    const resourceType = input.resourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;

    const run = async (tx: SqlExecutor): Promise<ResourceLeaseRecord> => {
      try {
        const lease = await this.#repos.telemetryLeases.acquireLease(
          {
            projectId: input.projectId,
            resourceType,
            resourceKey: input.slotId,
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
    executor: SqlExecutor = this.#db
  ): Promise<ResourceLeaseRecord> {
    const valid = await this.#repos.telemetryLeases.verifyActiveLease(
      {
        leaseId: claim.leaseId,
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

    const current = await this.#repos.telemetryLeases.getLeaseById(claim.leaseId, executor);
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
      holderId: claim.holderId,
      fencingToken: claim.fencingToken,
      ttlMs
    });

    if (renewed === undefined) {
      throw new SchedulerError(
        "SCH_STALE_LEASE_FENCING",
        `Cannot renew lease "${claim.leaseId}" (holder=${claim.holderId}, token=${claim.fencingToken}): lease expired, released, or fenced out.`,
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
