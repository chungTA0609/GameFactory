import { createHash } from "node:crypto";
import {
  runPureDbTransaction,
  type AppendAuditEventInput,
  type FactoryRepositories,
  type LeaseResourceType,
  type ResourceLeaseRecord,
  type SqlExecutor,
  type TransactionalDatabase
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
  type ResourceLeaseToken,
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
 * Formats a canonical project-scoped `feature_branch` resource key (`<projectId>:<featureKey>`).
 */
export function formatFeatureBranchLeaseKey(projectId: string, featureKey: string): string {
  const cleanProjectId = projectId.trim();
  const cleanKey = featureKey.trim();
  return cleanKey.startsWith(`${cleanProjectId}:`)
    ? cleanKey
    : `${cleanProjectId}:${cleanKey}`;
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

export interface AcquireResourceLeaseInput {
  readonly projectId: string;
  readonly slotId: string;
  /** Optional explicit DB resourceKey; defaults to project-scoped `<projectId>:<slotId>` (FCR-004). */
  readonly resourceKey?: string;
  readonly resourceType?: LeaseResourceType;
  readonly holderId: string;
  /** Nullable for non-task leases (e.g. pre-execution branch bootstrap and branch handoff). */
  readonly taskId?: string | null;
  /** Nullable for non-task leases (e.g. pre-execution branch bootstrap and branch handoff). */
  readonly attemptId?: string | null;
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
   * global capacity (e.g., `DagScheduler.scheduleNextTask` or atomic multi-lease helpers).
   */
  readonly globalCapacityVerifiedInTx?: boolean;
  /**
   * Internal flag set ONLY when a multi-lease transaction defers appending Tier 9 `audit_events`
   * until all Tier 7 `resource_leases` writes have completed (preserving strict `T7 -> T9` order).
   */
  readonly deferAuditEvent?: boolean;
}

export interface AcquireSlotLeaseInput extends AcquireResourceLeaseInput {
  readonly taskId: string;
  readonly attemptId: string;
}

export interface SwapLeasesAtomicallyInput {
  /** Continuously held lease that MUST remain active throughout the swap (e.g. `L_branch` in 4A, `L_slot_k` in 4B). */
  readonly anchorLease: ResourceLeaseToken;
  /** Existing active lease to release atomically inside the swap transaction. */
  readonly outgoingLease: ResourceLeaseToken;
  /** New lease to acquire atomically inside the same swap transaction. */
  readonly incomingLease: AcquireResourceLeaseInput;
  readonly actor: string;
  readonly globalMaxConcurrency?: number;
}

export interface SwapLeasesAtomicallyResult {
  readonly anchorLease: ResourceLeaseRecord;
  readonly releasedLease: ResourceLeaseRecord;
  readonly acquiredLease: ResourceLeaseRecord;
}

export function toResourceLeaseToken(lease: ResourceLeaseRecord): ResourceLeaseToken {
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

  public get defaultGlobalMaxConcurrency(): number {
    return this.#defaultGlobalMaxConcurrency;
  }

  /**
   * Acquires a fenced resource lease supporting nullable `taskId` / `attemptId`
   * (used by pre-execution branch bootstrap and concurrency-aware handoff) while
   * strictly enforcing independent per-`resource_type` `globalMaxConcurrency`
   * (counting BOTH `active` and `recovery_blocked` leases).
   */
  public async acquireResourceLease(
    input: AcquireResourceLeaseInput,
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
    const taskId = input.taskId ?? null;
    const attemptId = input.attemptId ?? null;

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
          const blockedSameResource = globalHolding.find(
            (lease) =>
              lease.projectId === input.projectId &&
              lease.resourceKey === scopedResourceKey &&
              lease.status === "recovery_blocked"
          );
          if (blockedSameResource !== undefined) {
            throw new SchedulerError(
              "SCH_SLOT_RECOVERY_BLOCKED",
              `Resource "${scopedResourceKey}" (${resourceType}) is recovery_blocked (lease "${blockedSameResource.id}", token=${blockedSameResource.fencingToken}).`,
              {
                projectId: input.projectId,
                slotId: input.slotId,
                leaseId: blockedSameResource.id,
                fencingToken: blockedSameResource.fencingToken,
                ...(taskId !== null ? { taskId } : {})
              }
            );
          }
          if (globalHolding.length >= effectiveGlobalMax) {
            throw new SchedulerError(
              "SCH_SLOT_CONFLICT",
              `Global concurrency ceiling reached (${globalHolding.length}/${effectiveGlobalMax} holding ${resourceType} leases).`,
              {
                projectId: input.projectId,
                slotId: input.slotId,
                ...(taskId !== null ? { taskId } : {})
              }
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
            taskId,
            attemptId,
            ownerPid: input.ownerPid ?? null,
            ownerHostname: input.ownerHostname ?? null,
            ttlMs: input.ttlMs
          },
          tx
        );

        if (input.deferAuditEvent !== true) {
          await this.#repos.telemetryLeases.appendAuditEvent(
            {
              projectId: input.projectId,
              taskId,
              attemptId,
              eventType: "lease.acquired",
              actor: input.actor,
              payload: {
                lease_id: lease.id,
                resource_type: lease.resourceType,
                resource_key: lease.resourceKey,
                slot_id: lease.slotId,
                holder_id: lease.holderId,
                fencing_token: lease.fencingToken,
                expires_at: lease.expiresAt
              }
            },
            tx
          );
        }

        return lease;
      } catch (error) {
        if (error instanceof RepositoryError && error.code === "DB_LEASE_CONFLICT") {
          throw new SchedulerError(
            "SCH_SLOT_CONFLICT",
            `Slot "${input.slotId}" (${resourceType}) is already held by an active or recovery-blocked lease.`,
            {
              projectId: input.projectId,
              slotId: input.slotId,
              ...(taskId !== null ? { taskId } : {})
            }
          );
        }
        throw error;
      }
    };

    return executor !== undefined
      ? run(executor)
      : runPureDbTransaction(this.#db, run, {
          operation: "acquireResourceLease",
          retryOnLockFailure: true
        });
  }

  /**
   * Atomically acquires multiple leases across one or more `resource_type`s in a single
   * transaction:
   * - Acquires Tier 1 advisory locks in deterministic sorted `resource_type` order.
   * - Enforces `holding(type) + requested(type) <= globalMaxConcurrency` independently per type
   *   (refusing simultaneous multi-branch acquisitions that exceed capacity with
   *   `SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT`).
   * - Acquires rows deterministically in `(resourceType ASC, resourceKey ASC)` order so concurrent
   *   2-branch handoffs can never deadlock.
   * - Rolls back all leases atomically if any acquisition fails (zero leaked leases).
   */
  public async acquireMultipleResourceLeasesAtomically(
    inputs: readonly AcquireResourceLeaseInput[],
    options: { readonly globalMaxConcurrency?: number } = {},
    executor?: SqlExecutor
  ): Promise<readonly ResourceLeaseRecord[]> {
    if (inputs.length === 0) {
      return [];
    }
    const effectiveGlobalMax = options.globalMaxConcurrency ?? this.#defaultGlobalMaxConcurrency;
    if (!Number.isInteger(effectiveGlobalMax) || effectiveGlobalMax < 1) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `globalMaxConcurrency must be an integer >= 1 (received ${String(effectiveGlobalMax)}).`
      );
    }

    const normalized = inputs.map((item, originalIndex) => {
      const resourceType: LeaseResourceType = item.resourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;
      const resourceKey =
        item.resourceKey !== undefined && item.resourceKey.trim().length > 0
          ? item.resourceKey.trim()
          : formatScopedSlotLeaseKey(item.projectId, item.slotId);
      return {
        originalIndex,
        input: item,
        resourceType,
        resourceKey
      };
    });

    const byType = new Map<LeaseResourceType, typeof normalized>();
    for (const entry of normalized) {
      const bucket = byType.get(entry.resourceType) ?? [];
      bucket.push(entry);
      byType.set(entry.resourceType, bucket);
    }

    const sortedTypes = [...byType.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    // Pre-check structural concurrency impossibility (e.g. 2 feature_branch leases at limit=1).
    for (const rt of sortedTypes) {
      const countForType = byType.get(rt)!.length;
      if (countForType > effectiveGlobalMax) {
        throw new SchedulerError(
          "SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT",
          `Cannot acquire ${countForType} simultaneous "${rt}" leases under globalMaxConcurrency=${effectiveGlobalMax}.`
        );
      }
    }

    const run = async (tx: SqlExecutor): Promise<readonly ResourceLeaseRecord[]> => {
      // Tier 1: acquire global concurrency advisory locks in deterministic sorted resourceType order.
      for (const rt of sortedTypes) {
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
          globalConcurrencyAdvisoryLockKey(rt)
        ]);
      }

      // Verify capacity & recovery_blocked constraints for every resourceType before inserting any lease.
      for (const rt of sortedTypes) {
        const entries = byType.get(rt)!;
        const holding = await this.#repos.telemetryLeases.listAllHoldingLeases(rt, tx);
        for (const entry of entries) {
          const blocked = holding.find(
            (lease) =>
              lease.projectId === entry.input.projectId &&
              lease.resourceKey === entry.resourceKey &&
              lease.status === "recovery_blocked"
          );
          if (blocked !== undefined) {
            throw new SchedulerError(
              "SCH_SLOT_RECOVERY_BLOCKED",
              `Resource "${entry.resourceKey}" (${rt}) is recovery_blocked (lease "${blocked.id}", token=${blocked.fencingToken}).`,
              {
                projectId: entry.input.projectId,
                slotId: entry.input.slotId,
                leaseId: blocked.id,
                fencingToken: blocked.fencingToken
              }
            );
          }
        }
        if (holding.length + entries.length > effectiveGlobalMax) {
          const code =
            entries.length >= 2 && rt === "feature_branch"
              ? "SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT"
              : "SCH_SLOT_CONFLICT";
          throw new SchedulerError(
            code,
            `Global concurrency ceiling reached for "${rt}": ${holding.length} holding + ${entries.length} requested > limit ${effectiveGlobalMax}.`
          );
        }
      }

      // Tier 7: acquire leases in deterministic (resourceType ASC, resourceKey ASC) order.
      const ordered = [...normalized].sort((a, b) => {
        if (a.resourceType !== b.resourceType) {
          return a.resourceType < b.resourceType ? -1 : 1;
        }
        return a.resourceKey < b.resourceKey ? -1 : a.resourceKey > b.resourceKey ? 1 : 0;
      });

      const results = new Array<ResourceLeaseRecord>(inputs.length);
      const acquiredEntries: Array<{ readonly lease: ResourceLeaseRecord; readonly actor: string }> = [];
      for (const entry of ordered) {
        const acquired = await this.acquireResourceLease(
          {
            ...entry.input,
            resourceType: entry.resourceType,
            resourceKey: entry.resourceKey,
            globalMaxConcurrency: effectiveGlobalMax,
            globalCapacityVerifiedInTx: true,
            deferAuditEvent: true
          },
          tx
        );
        results[entry.originalIndex] = acquired;
        acquiredEntries.push({ lease: acquired, actor: entry.input.actor });
      }

      // Tier 9: Append all audit_events strictly AFTER all Tier 7 resource_leases writes complete.
      for (const { lease, actor } of acquiredEntries) {
        await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: lease.projectId,
            taskId: lease.taskId,
            attemptId: lease.attemptId,
            eventType: "lease.acquired",
            actor,
            payload: {
              lease_id: lease.id,
              resource_type: lease.resourceType,
              resource_key: lease.resourceKey,
              slot_id: lease.slotId,
              holder_id: lease.holderId,
              fencing_token: lease.fencingToken,
              expires_at: lease.expiresAt
            }
          },
          tx
        );
      }

      return results;
    };

    return executor !== undefined
      ? run(executor)
      : runPureDbTransaction(this.#db, run, {
          operation: "acquireMultipleResourceLeasesAtomically",
          retryOnLockFailure: true
        });
  }

  /**
   * Atomically swaps `outgoingLease` -> `incomingLease` within a single PostgreSQL transaction
   * while verifying that `anchorLease` stays continuously active (`FOR SHARE` + `clock_timestamp()`).
   * Used by Rule 4A (slot swap under continuous `L_branch`) and Rule 4B (branch swap under
   * continuous `L_slot_k`) so peak lease count stays `1` at `globalMaxConcurrency = 1`.
   */
  public async swapLeasesAtomically(
    input: SwapLeasesAtomicallyInput,
    executor?: SqlExecutor
  ): Promise<SwapLeasesAtomicallyResult> {
    const incomingType: LeaseResourceType =
      input.incomingLease.resourceType ?? DEFAULT_SLOT_RESOURCE_TYPE;
    const effectiveGlobalMax =
      input.globalMaxConcurrency ??
      input.incomingLease.globalMaxConcurrency ??
      this.#defaultGlobalMaxConcurrency;
    if (!Number.isInteger(effectiveGlobalMax) || effectiveGlobalMax < 1) {
      throw new SchedulerError(
        "SCH_INVALID_INPUT",
        `globalMaxConcurrency must be an integer >= 1 (received ${String(effectiveGlobalMax)}).`
      );
    }

    const run = async (tx: SqlExecutor): Promise<SwapLeasesAtomicallyResult> => {
      // Tier 1: serialize global capacity admission for the swapped resource type.
      await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
        globalConcurrencyAdvisoryLockKey(incomingType)
      ]);

      // Tier 7: verify continuously held anchor lease and outgoing lease in deterministic leaseId order.
      const orderedChecks = [
        { role: "anchor" as const, token: input.anchorLease },
        { role: "outgoing" as const, token: input.outgoingLease }
      ].sort((a, b) =>
        a.token.leaseId < b.token.leaseId ? -1 : a.token.leaseId > b.token.leaseId ? 1 : 0
      );

      let validAnchor: ResourceLeaseRecord | undefined;
      for (const check of orderedChecks) {
        const verified = await this.assertResourceLeaseFencingValid(check.token, tx);
        if (check.role === "anchor") {
          validAnchor = verified;
        }
      }

      if (validAnchor === undefined) {
        throw new SchedulerError(
          "SCH_LEASE_EXPIRED",
          `Anchor lease "${input.anchorLease.leaseId}" failed validation during atomic lease swap.`,
          { leaseId: input.anchorLease.leaseId, slotId: input.anchorLease.slotId }
        );
      }

      // Tier 7: Release outgoing lease inside the same transaction so capacity opens atomically.
      const releasedLease = await this.#repos.telemetryLeases.releaseLease(
        input.outgoingLease.leaseId,
        input.outgoingLease.holderId,
        tx,
        input.outgoingLease.fencingToken
      );

      // Re-verify global capacity after releasing outgoing lease (allows 1->1 swap at limit=1).
      const incomingKey =
        input.incomingLease.resourceKey !== undefined &&
        input.incomingLease.resourceKey.trim().length > 0
          ? input.incomingLease.resourceKey.trim()
          : formatScopedSlotLeaseKey(input.incomingLease.projectId, input.incomingLease.slotId);
      const holdingAfterRelease = await this.#repos.telemetryLeases.listAllHoldingLeases(
        incomingType,
        tx
      );
      const blockedIncoming = holdingAfterRelease.find(
        (lease) =>
          lease.projectId === input.incomingLease.projectId &&
          lease.resourceKey === incomingKey &&
          lease.status === "recovery_blocked"
      );
      if (blockedIncoming !== undefined) {
        throw new SchedulerError(
          "SCH_SLOT_RECOVERY_BLOCKED",
          `Target resource "${incomingKey}" (${incomingType}) is recovery_blocked (lease "${blockedIncoming.id}").`,
          {
            projectId: input.incomingLease.projectId,
            slotId: input.incomingLease.slotId,
            leaseId: blockedIncoming.id,
            fencingToken: blockedIncoming.fencingToken
          }
        );
      }
      if (holdingAfterRelease.length >= effectiveGlobalMax) {
        throw new SchedulerError(
          "SCH_SLOT_CONFLICT",
          `Global concurrency ceiling reached during lease swap (${holdingAfterRelease.length}/${effectiveGlobalMax} holding ${incomingType} leases).`,
          { projectId: input.incomingLease.projectId, slotId: input.incomingLease.slotId }
        );
      }

      const acquiredLease = await this.acquireResourceLease(
        {
          ...input.incomingLease,
          resourceType: incomingType,
          resourceKey: incomingKey,
          globalMaxConcurrency: effectiveGlobalMax,
          globalCapacityVerifiedInTx: true,
          deferAuditEvent: true
        },
        tx
      );

      // Tier 9: Append both lease audit events strictly AFTER all Tier 7 writes complete.
      await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: releasedLease.projectId,
          taskId: releasedLease.taskId,
          attemptId: releasedLease.attemptId,
          eventType: "lease.released",
          actor: input.actor,
          payload: {
            lease_id: releasedLease.id,
            resource_type: releasedLease.resourceType,
            resource_key: releasedLease.resourceKey,
            slot_id: releasedLease.slotId,
            holder_id: releasedLease.holderId,
            fencing_token: releasedLease.fencingToken,
            swap_anchor_lease_id: validAnchor.id
          }
        },
        tx
      );
      await this.#repos.telemetryLeases.appendAuditEvent(
        {
          projectId: acquiredLease.projectId,
          taskId: acquiredLease.taskId,
          attemptId: acquiredLease.attemptId,
          eventType: "lease.acquired",
          actor: input.incomingLease.actor,
          payload: {
            lease_id: acquiredLease.id,
            resource_type: acquiredLease.resourceType,
            resource_key: acquiredLease.resourceKey,
            slot_id: acquiredLease.slotId,
            holder_id: acquiredLease.holderId,
            fencing_token: acquiredLease.fencingToken,
            expires_at: acquiredLease.expiresAt,
            swap_anchor_lease_id: validAnchor.id
          }
        },
        tx
      );

      return {
        anchorLease: validAnchor,
        releasedLease,
        acquiredLease
      };
    };

    return executor !== undefined
      ? run(executor)
      : runPureDbTransaction(this.#db, run, {
          operation: "swapLeasesAtomically",
          retryOnLockFailure: true
        });
  }

  public async acquireSlotLease(
    input: AcquireSlotLeaseInput,
    executor?: SqlExecutor
  ): Promise<ResourceLeaseRecord> {
    return this.acquireResourceLease(input, executor);
  }

  public async assertResourceLeaseFencingValid(
    claim: ResourceLeaseToken,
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
    const details = {
      leaseId: claim.leaseId,
      slotId: claim.slotId,
      fencingToken: claim.fencingToken,
      ...(claim.taskId !== null ? { taskId: claim.taskId } : {}),
      ...(claim.attemptId !== null ? { attemptId: claim.attemptId } : {})
    };
    if (current === undefined) {
      throw new SchedulerError(
        "SCH_STALE_LEASE_FENCING",
        `Lease "${claim.leaseId}" does not exist; stale owner must abort immediately.`,
        details
      );
    }

    if (current.status === "recovery_blocked" || current.status === "expired") {
      throw new SchedulerError(
        "SCH_LEASE_EXPIRED",
        `Lease "${claim.leaseId}" (token=${claim.fencingToken}) is no longer active (status=${current.status}); aborting execution to prevent concurrent writes.`,
        details
      );
    }

    throw new SchedulerError(
      "SCH_STALE_LEASE_FENCING",
      `Lease "${claim.leaseId}" failed ownership/fencing/TTL validation (status=${current.status}, expiresAt=${current.expiresAt}); stale worker fenced out.`,
      details
    );
  }

  public async assertLeaseFencingValid(
    claim: LeaseClaimToken,
    executor?: SqlExecutor
  ): Promise<ResourceLeaseRecord> {
    return this.assertResourceLeaseFencingValid(claim, executor);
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
   * Idempotent safe release for any resource lease (including nullable taskId/attemptId
   * leases such as pre-execution branch bootstrap and branch handoff leases).
   * When `options.deferAuditEvent === true`, Tier 9 audit insertion is deferred and returned
   * so multi-lease / Phase C transactions preserve strict `T7 -> T9` ordering.
   */
  public async releaseResourceLease(
    claim: ResourceLeaseToken,
    actor = claim.holderId,
    executor?: SqlExecutor,
    options?: { readonly deferAuditEvent?: boolean }
  ): Promise<{
    readonly lease: ResourceLeaseRecord;
    readonly alreadyReleased: boolean;
    readonly deferredAuditEvent?: AppendAuditEventInput;
  }> {
    const run = async (
      tx: SqlExecutor
    ): Promise<{
      readonly lease: ResourceLeaseRecord;
      readonly alreadyReleased: boolean;
      readonly deferredAuditEvent?: AppendAuditEventInput;
    }> => {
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

      const auditInput: AppendAuditEventInput = {
        projectId: released.projectId,
        taskId: released.taskId,
        attemptId: released.attemptId,
        eventType: "lease.released",
        actor,
        payload: {
          lease_id: released.id,
          resource_type: released.resourceType,
          resource_key: released.resourceKey,
          slot_id: released.slotId,
          holder_id: released.holderId,
          fencing_token: released.fencingToken
        }
      };

      if (options?.deferAuditEvent === true) {
        return { lease: released, alreadyReleased: false, deferredAuditEvent: auditInput };
      }

      await this.#repos.telemetryLeases.appendAuditEvent(auditInput, tx);

      return { lease: released, alreadyReleased: false };
    };

    return executor !== undefined
      ? run(executor)
      : runPureDbTransaction(this.#db, run, {
          operation: "releaseResourceLease",
          retryOnLockFailure: true
        });
  }

  /**
   * Atomically releases multiple resource leases (for example `[slotLease, branchLease]`)
   * in a single pure-DB transaction with deterministic `leaseId ASC` Tier 7 lock ordering.
   *
   * - If ANY lease fails fencing or release, ALL earlier lease releases in this call roll back!
   * - All Tier 9 `lease.released` audit events are emitted strictly AFTER all Tier 7 releases
   *   succeed (or returned deferred when `options.deferAuditEvent === true`).
   */
  public async releaseMultipleResourceLeasesAtomically(
    claims: readonly ResourceLeaseToken[],
    actor?: string,
    executor?: SqlExecutor,
    options?: { readonly deferAuditEvent?: boolean }
  ): Promise<{
    readonly releases: readonly {
      readonly lease: ResourceLeaseRecord;
      readonly alreadyReleased: boolean;
    }[];
    readonly deferredAuditEvents: readonly AppendAuditEventInput[];
  }> {
    if (claims.length === 0) {
      return { releases: [], deferredAuditEvents: [] };
    }

    // Deduplicate and order deterministically by leaseId ASC (strict Tier 7 lock order).
    const deduped = new Map<string, ResourceLeaseToken>();
    for (const c of claims) {
      if (!deduped.has(c.leaseId)) {
        deduped.set(c.leaseId, c);
      }
    }
    const orderedClaims = [...deduped.values()].sort((a, b) =>
      a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0
    );

    const run = async (tx: SqlExecutor) => {
      const releases: Array<{ readonly lease: ResourceLeaseRecord; readonly alreadyReleased: boolean }> = [];
      const deferredAuditEvents: AppendAuditEventInput[] = [];

      // Tier 7: release ALL leases atomically first (zero T9 writes between lease releases!).
      for (const claim of orderedClaims) {
        const res = await this.releaseResourceLease(
          claim,
          actor ?? claim.holderId,
          tx,
          { deferAuditEvent: true }
        );
        releases.push({ lease: res.lease, alreadyReleased: res.alreadyReleased });
        if (res.deferredAuditEvent !== undefined) {
          deferredAuditEvents.push(res.deferredAuditEvent);
        }
      }

      // Tier 9: append all lease.released audits strictly AFTER all Tier 7 updates succeed!
      if (options?.deferAuditEvent !== true) {
        for (const audit of deferredAuditEvents) {
          await this.#repos.telemetryLeases.appendAuditEvent(audit, tx);
        }
      }

      return { releases, deferredAuditEvents };
    };

    return executor !== undefined
      ? run(executor)
      : runPureDbTransaction(this.#db, run, {
          operation: "releaseMultipleResourceLeasesAtomically",
          retryOnLockFailure: true
        });
  }

  /**
   * Transitions an active lease to `recovery_blocked` on uncertain failure (mid-handoff
   * Git error, lease expiry uncertainty, or crash post-mutation) instead of releasing it
   * blindly in a `finally` block. Idempotent if the lease is already `recovery_blocked`.
   */
  public async markResourceLeaseRecoveryBlocked(
    claim: ResourceLeaseToken,
    reason: string,
    actor = claim.holderId,
    executor?: SqlExecutor
  ): Promise<ResourceLeaseRecord | undefined> {
    const trimmedReason =
      reason.trim().length > 0
        ? reason.trim()
        : "Uncertain resource state; lease marked recovery_blocked pending safe recovery.";
    const run = async (tx: SqlExecutor): Promise<ResourceLeaseRecord | undefined> => {
      const blocked = await this.#repos.telemetryLeases.markLeaseRecoveryBlocked(
        claim.leaseId,
        claim.holderId,
        claim.fencingToken,
        trimmedReason,
        tx
      );
      if (blocked !== undefined) {
        await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: blocked.projectId,
            taskId: blocked.taskId,
            attemptId: blocked.attemptId,
            eventType: "lease.handoff_blocked_for_recovery",
            actor,
            payload: {
              lease_id: blocked.id,
              resource_type: blocked.resourceType,
              resource_key: blocked.resourceKey,
              slot_id: blocked.slotId,
              holder_id: blocked.holderId,
              fencing_token: blocked.fencingToken,
              reason: trimmedReason
            }
          },
          tx
        );
        return blocked;
      }
      return this.#repos.telemetryLeases.getLeaseById(claim.leaseId, tx);
    };

    return executor !== undefined
      ? run(executor)
      : runPureDbTransaction(this.#db, run, {
          operation: "markResourceLeaseRecoveryBlocked",
          retryOnLockFailure: true
        });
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
    return this.releaseResourceLease(claim, actor);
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
