import { createHash, randomUUID } from "node:crypto";
import { RepositoryError } from "./errors.js";
import type {
  AcquireLeaseInput,
  AppendAuditEventInput,
  AuditEventRecord,
  CompleteLeaseRecoveryInput,
  CostCategory,
  LeaseResourceType,
  LeaseStatus,
  RecordToolUsageInput,
  RenewLeaseInput,
  ResourceLeaseRecord,
  SqlExecutor,
  ToolExecutionStatus,
  ToolUsageRecord,
  TransactionalDatabase,
  VerifyLeaseInput
} from "./types.js";

interface AuditEventRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string | null;
  readonly spec_revision_id: string | null;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly review_action_id: string | null;
  readonly event_type: string;
  readonly actor: string;
  readonly payload_json: Readonly<Record<string, unknown>>;
  readonly created_at: Date | string;
}

interface ToolUsageRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly cost_category: CostCategory;
  readonly handler: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly tool_name: string | null;
  readonly input_tokens: number | null;
  readonly cached_input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly turns_used: number;
  readonly estimated_cost_usd: string | null;
  readonly execution_status: ToolExecutionStatus;
  readonly duration_ms: number | null;
  readonly idempotency_key: string;
  readonly recorded_at: Date | string;
}

interface ResourceLeaseRow {
  readonly id: string;
  readonly project_id: string;
  readonly resource_type: LeaseResourceType;
  readonly resource_key: string;
  readonly slot_id: string;
  readonly holder_id: string;
  readonly fencing_token: string | number;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly owner_pid: number | null;
  readonly owner_hostname: string | null;
  readonly status: LeaseStatus;
  readonly acquired_at: Date | string;
  readonly heartbeat_at: Date | string;
  readonly expires_at: Date | string;
  readonly released_at: Date | string | null;
  readonly recovery_reason: string | null;
  readonly recovered_by: string | null;
  readonly recovered_at: Date | string | null;
}

function leaseAdvisoryLockKey(
  projectId: string,
  resourceType: LeaseResourceType,
  resourceKey: string
): string {
  const digest = createHash("sha256")
    .update(`${projectId}:${resourceType}:${resourceKey}`, "utf8")
    .digest();
  // Signed 64-bit integer string compatible with pg_advisory_xact_lock($1::bigint)
  return digest.readBigInt64BE(0).toString();
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toNullableIsoString(value: Date | string | null): string | null {
  return value === null ? null : toIsoString(value);
}

function mapAuditRow(row: AuditEventRow): AuditEventRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    reviewActionId: row.review_action_id,
    eventType: row.event_type,
    actor: row.actor,
    payload: row.payload_json,
    createdAt: toIsoString(row.created_at)
  };
}

function mapUsageRow(row: ToolUsageRow): ToolUsageRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    costCategory: row.cost_category,
    handler: row.handler,
    provider: row.provider,
    model: row.model,
    toolName: row.tool_name,
    inputTokens: row.input_tokens,
    cachedInputTokens: row.cached_input_tokens,
    outputTokens: row.output_tokens,
    turnsUsed: row.turns_used,
    estimatedCostUsd: row.estimated_cost_usd,
    executionStatus: row.execution_status,
    durationMs: row.duration_ms,
    idempotencyKey: row.idempotency_key,
    recordedAt: toIsoString(row.recorded_at)
  };
}

function mapLeaseRow(row: ResourceLeaseRow): ResourceLeaseRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    resourceType: row.resource_type,
    resourceKey: row.resource_key,
    slotId: row.slot_id,
    holderId: row.holder_id,
    fencingToken: Number(row.fencing_token),
    taskId: row.task_id,
    attemptId: row.attempt_id,
    ownerPid: row.owner_pid,
    ownerHostname: row.owner_hostname,
    status: row.status,
    acquiredAt: toIsoString(row.acquired_at),
    heartbeatAt: toIsoString(row.heartbeat_at),
    expiresAt: toIsoString(row.expires_at),
    releasedAt: toNullableIsoString(row.released_at),
    recoveryReason: row.recovery_reason,
    recoveredBy: row.recovered_by,
    recoveredAt: toNullableIsoString(row.recovered_at)
  };
}

export class AuditUsageLeaseRepository {
  readonly #db: TransactionalDatabase;

  public constructor(db: TransactionalDatabase) {
    this.#db = db;
  }

  #runInTx<T>(
    executor: SqlExecutor | undefined,
    fn: (tx: SqlExecutor) => Promise<T>
  ): Promise<T> {
    return executor !== undefined ? fn(executor) : this.#db.withTransaction(fn);
  }

  public async appendAuditEvent(
    input: AppendAuditEventInput,
    executor: SqlExecutor = this.#db
  ): Promise<AuditEventRecord> {
    const id = input.id ?? randomUUID();
    const result = await executor.query<AuditEventRow>(
      `
      INSERT INTO audit_events (
        id, project_id, feature_record_id, spec_revision_id,
        task_id, attempt_id, review_action_id, event_type, actor, payload_json
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
      RETURNING *
      `,
      [
        id,
        input.projectId,
        input.featureRecordId ?? null,
        input.specRevisionId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.reviewActionId ?? null,
        input.eventType.trim(),
        input.actor.trim(),
        JSON.stringify(input.payload ?? {})
      ]
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to append audit event.");
    }
    return mapAuditRow(row);
  }

  public async listAuditEventsByTask(
    taskId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly AuditEventRecord[]> {
    const result = await executor.query<AuditEventRow>(
      "SELECT * FROM audit_events WHERE task_id = $1 ORDER BY created_at ASC",
      [taskId]
    );
    return result.rows.map(mapAuditRow);
  }

  public async recordToolUsage(
    input: RecordToolUsageInput,
    executor: SqlExecutor = this.#db
  ): Promise<ToolUsageRecord> {
    const id = input.id ?? randomUUID();
    const defaultMissingToken = input.costCategory === "llm" ? null : 0;
    const result = await executor.query<ToolUsageRow>(
      `
      INSERT INTO tool_usage_records (
        id, project_id, feature_record_id, spec_revision_id, task_id, attempt_id,
        cost_category, handler, provider, model, tool_name,
        input_tokens, cached_input_tokens, output_tokens, turns_used,
        estimated_cost_usd, execution_status, duration_ms, idempotency_key
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11,
        $12, $13, $14, $15,
        $16, $17, $18, $19
      )
      RETURNING *
      `,
      [
        id,
        input.projectId,
        input.featureRecordId,
        input.specRevisionId,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.costCategory,
        input.handler,
        input.provider ?? null,
        input.model ?? null,
        input.toolName ?? null,
        input.inputTokens !== undefined ? input.inputTokens : defaultMissingToken,
        input.cachedInputTokens !== undefined ? input.cachedInputTokens : defaultMissingToken,
        input.outputTokens !== undefined ? input.outputTokens : defaultMissingToken,
        input.turnsUsed ?? 0,
        input.estimatedCostUsd ?? null,
        input.executionStatus,
        input.durationMs ?? null,
        input.idempotencyKey
      ]
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist tool usage record.");
    }
    return mapUsageRow(row);
  }

  public async listToolUsageByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ToolUsageRecord[]> {
    const result = await executor.query<ToolUsageRow>(
      "SELECT * FROM tool_usage_records WHERE feature_record_id = $1 ORDER BY recorded_at ASC",
      [featureRecordId]
    );
    return result.rows.map(mapUsageRow);
  }

  public async listToolUsageByTask(
    taskId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ToolUsageRecord[]> {
    const result = await executor.query<ToolUsageRow>(
      "SELECT * FROM tool_usage_records WHERE task_id = $1 ORDER BY recorded_at ASC, id ASC",
      [taskId]
    );
    return result.rows.map(mapUsageRow);
  }

  public async listToolUsageByAttempt(
    attemptId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ToolUsageRecord[]> {
    const result = await executor.query<ToolUsageRow>(
      "SELECT * FROM tool_usage_records WHERE attempt_id = $1 ORDER BY recorded_at ASC, id ASC",
      [attemptId]
    );
    return result.rows.map(mapUsageRow);
  }

  public async listToolUsageByAttemptIds(
    attemptIds: readonly string[],
    executor: SqlExecutor = this.#db
  ): Promise<readonly ToolUsageRecord[]> {
    if (attemptIds.length === 0) {
      return [];
    }
    const result = await executor.query<ToolUsageRow>(
      `
      SELECT * FROM tool_usage_records
      WHERE attempt_id = ANY($1::uuid[])
      ORDER BY recorded_at ASC, id ASC
      `,
      [[...attemptIds]]
    );
    return result.rows.map(mapUsageRow);
  }

  public async acquireLease(
    input: AcquireLeaseInput,
    executor?: SqlExecutor
  ): Promise<ResourceLeaseRecord> {
    if (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "Lease ttlMs must be a positive integer.");
    }

    const leaseId = input.id ?? randomUUID();
    const resourceKey = input.resourceKey.trim();
    const slotId = (input.slotId ?? resourceKey).trim();
    const holderId = input.holderId.trim();
    // Lock by (projectId, resourceType, slotId) so legacy unscoped keys ("slot-1") and
    // current scoped keys ("<projectId>:slot-1") share one serialization boundary and preserve
    // strictly monotonic fencing tokens across key-format transitions (FRR-006).
    const lockKey = leaseAdvisoryLockKey(input.projectId, input.resourceType, slotId);

    return this.#runInTx(executor, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [lockKey]);

      const nextTokenResult = await tx.query<{ next_token: string | number }>(
        `
        SELECT COALESCE(MAX(fencing_token), 0) + 1 AS next_token
        FROM resource_leases
        WHERE project_id = $1
          AND resource_type = $2
          AND (slot_id = $3 OR resource_key = $3 OR resource_key = $4)
        `,
        [input.projectId, input.resourceType, slotId, resourceKey]
      );
      const fencingToken = Number(nextTokenResult.rows[0]?.next_token ?? 1);

      const inserted = await tx.query<ResourceLeaseRow>(
        `
        INSERT INTO resource_leases (
          id, project_id, resource_type, resource_key, slot_id, holder_id, fencing_token,
          task_id, attempt_id, owner_pid, owner_hostname,
          status, acquired_at, heartbeat_at, expires_at
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8, $9, $10, $11,
          'active',
          clock_timestamp(),
          clock_timestamp(),
          clock_timestamp() + ($12::double precision * INTERVAL '1 millisecond')
        )
        RETURNING *
        `,
        [
          leaseId,
          input.projectId,
          input.resourceType,
          resourceKey,
          slotId,
          holderId,
          fencingToken,
          input.taskId ?? null,
          input.attemptId ?? null,
          input.ownerPid ?? null,
          input.ownerHostname ?? null,
          input.ttlMs
        ]
      );
      const row = inserted.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to acquire resource lease.");
      }
      return mapLeaseRow(row);
    });
  }

  public async renewLease(
    input: RenewLeaseInput,
    executor: SqlExecutor = this.#db
  ): Promise<ResourceLeaseRecord | undefined> {
    if (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "Lease ttlMs must be a positive integer.");
    }

    // Use PostgreSQL clock_timestamp() (real wall-clock time at statement evaluation, not
    // transaction start NOW()) so lock waits cannot renew an already-expired lease (V3R-002).
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET
        heartbeat_at = clock_timestamp(),
        expires_at = clock_timestamp() + ($4::double precision * INTERVAL '1 millisecond')
      WHERE id = $1
        AND holder_id = $2
        AND fencing_token = $3
        AND status = 'active'
        AND expires_at > clock_timestamp()
        AND ($5::text IS NULL OR slot_id = $5::text)
        AND ($6::uuid IS NULL OR task_id = $6::uuid)
        AND ($7::uuid IS NULL OR attempt_id = $7::uuid)
        AND ($8::uuid IS NULL OR project_id = $8::uuid)
        AND ($9::text IS NULL OR resource_type = $9::text)
        AND ($10::text IS NULL OR resource_key = $10::text)
      RETURNING *
      `,
      [
        input.leaseId,
        input.holderId,
        input.fencingToken,
        input.ttlMs,
        input.slotId ?? null,
        input.taskId ?? null,
        input.attemptId ?? null,
        input.projectId ?? null,
        input.resourceType ?? null,
        input.resourceKey ?? null
      ]
    );
    return result.rows[0] !== undefined ? mapLeaseRow(result.rows[0]) : undefined;
  }

  public async verifyActiveLease(
    input: VerifyLeaseInput,
    executor?: SqlExecutor
  ): Promise<ResourceLeaseRecord | undefined> {
    return this.#runInTx(executor, async (tx) => {
      // Step 1: Acquire FOR SHARE row lock on the lease BEFORE evaluating expiration time
      // so any wait on a concurrent lease update cannot reuse a stale pre-wait timestamp (V3R-002).
      const lockedRes = await tx.query<ResourceLeaseRow>(
        `
        SELECT * FROM resource_leases
        WHERE id = $1
        FOR SHARE
        `,
        [input.leaseId]
      );
      const row = lockedRes.rows[0];
      if (row === undefined) {
        return undefined;
      }

      // Step 2: Evaluate expiration strictly AFTER lock acquisition using fresh DB clock_timestamp().
      const freshnessRes = await tx.query<{ readonly is_unexpired: boolean }>(
        `
        SELECT (status = 'active' AND expires_at IS NOT NULL AND expires_at > clock_timestamp()) AS is_unexpired
        FROM resource_leases
        WHERE id = $1
        `,
        [input.leaseId]
      );
      if (freshnessRes.rows[0]?.is_unexpired !== true) {
        return undefined;
      }

      if (
        row.status !== "active" ||
        row.holder_id !== input.holderId ||
        Number(row.fencing_token) !== input.fencingToken
      ) {
        return undefined;
      }
      if (input.projectId !== undefined && row.project_id !== input.projectId) {
        return undefined;
      }
      if (input.resourceType !== undefined && row.resource_type !== input.resourceType) {
        return undefined;
      }
      if (input.resourceKey !== undefined && row.resource_key !== input.resourceKey) {
        return undefined;
      }
      if (input.slotId !== undefined && row.slot_id !== input.slotId) {
        return undefined;
      }
      if (input.taskId !== undefined && input.taskId !== null && row.task_id !== input.taskId) {
        return undefined;
      }
      if (
        input.attemptId !== undefined &&
        input.attemptId !== null &&
        row.attempt_id !== input.attemptId
      ) {
        return undefined;
      }

      return mapLeaseRow(row);
    });
  }

  public async getLeaseById(
    leaseId: string,
    executor: SqlExecutor = this.#db
  ): Promise<ResourceLeaseRecord | undefined> {
    const result = await executor.query<ResourceLeaseRow>(
      "SELECT * FROM resource_leases WHERE id = $1",
      [leaseId]
    );
    return result.rows[0] !== undefined ? mapLeaseRow(result.rows[0]) : undefined;
  }

  public async releaseLease(
    leaseId: string,
    holderId: string,
    executor: SqlExecutor = this.#db,
    expectedFencingToken?: number
  ): Promise<ResourceLeaseRecord> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET status = 'released', released_at = clock_timestamp()
      WHERE id = $1
        AND holder_id = $2
        AND status = 'active'
        AND ($3::bigint IS NULL OR fencing_token = $3::bigint)
      RETURNING *
      `,
      [leaseId, holderId, expectedFencingToken ?? null]
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new RepositoryError(
        "DB_NOT_FOUND",
        `Active lease "${leaseId}" owned by holder "${holderId}" was not found or fencing token did not match.`
      );
    }
    return mapLeaseRow(row);
  }

  public async getActiveLease(
    projectId: string,
    resourceType: LeaseResourceType,
    resourceKey: string,
    executor: SqlExecutor = this.#db
  ): Promise<ResourceLeaseRecord | undefined> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      SELECT * FROM resource_leases
      WHERE project_id = $1 AND resource_type = $2 AND resource_key = $3 AND status = 'active'
      LIMIT 1
      `,
      [projectId, resourceType, resourceKey]
    );
    return result.rows[0] !== undefined ? mapLeaseRow(result.rows[0]) : undefined;
  }

  public async listHoldingLeases(
    projectId: string,
    resourceType?: LeaseResourceType,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ResourceLeaseRecord[]> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      SELECT * FROM resource_leases
      WHERE project_id = $1
        AND status IN ('active', 'recovery_blocked')
        AND ($2::text IS NULL OR resource_type = $2::text)
      ORDER BY resource_key ASC, acquired_at ASC
      `,
      [projectId, resourceType ?? null]
    );
    return result.rows.map(mapLeaseRow);
  }

  /**
   * Fail-safe expiry sweep: transitions expired active leases into 'recovery_blocked'
   * instead of freeing the slot immediately, preventing concurrent writes by a stalled
   * worker or running Unity.exe until liveness/operator recovery confirms safety.
   */
  public async blockExpiredLeasesForRecovery(
    projectId: string,
    reason: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ResourceLeaseRecord[]> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET status = 'recovery_blocked', recovery_reason = $2
      WHERE project_id = $1 AND status = 'active' AND expires_at <= clock_timestamp()
      RETURNING *
      `,
      [projectId, reason]
    );
    return result.rows.map(mapLeaseRow);
  }

  public async markLeaseRecoveryBlocked(
    leaseId: string,
    holderId: string,
    expectedFencingToken: number,
    reason: string,
    executor: SqlExecutor = this.#db
  ): Promise<ResourceLeaseRecord | undefined> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET status = 'recovery_blocked', recovery_reason = $4
      WHERE id = $1
        AND holder_id = $2
        AND fencing_token = $3
        AND status = 'active'
      RETURNING *
      `,
      [leaseId, holderId, expectedFencingToken, reason]
    );
    return result.rows[0] !== undefined ? mapLeaseRow(result.rows[0]) : undefined;
  }

  public async completeLeaseRecovery(
    input: CompleteLeaseRecoveryInput,
    executor: SqlExecutor = this.#db
  ): Promise<ResourceLeaseRecord> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET
        status = 'expired',
        recovered_by = $3,
        recovery_reason = $4,
        recovered_at = clock_timestamp()
      WHERE id = $1
        AND fencing_token = $2
        AND status = 'recovery_blocked'
      RETURNING *
      `,
      [input.leaseId, input.expectedFencingToken, input.recoveredBy, input.recoveryReason]
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new RepositoryError(
        "DB_NOT_FOUND",
        `Recovery-blocked lease "${input.leaseId}" with fencing_token=${input.expectedFencingToken} was not found.`
      );
    }
    return mapLeaseRow(row);
  }

  public async markExpiredLeases(
    executor: SqlExecutor = this.#db
  ): Promise<readonly ResourceLeaseRecord[]> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET status = 'recovery_blocked', recovery_reason = 'Lease TTL elapsed; blocked pending safe recovery'
      WHERE status = 'active' AND expires_at <= clock_timestamp()
      RETURNING *
      `
    );
    return result.rows.map(mapLeaseRow);
  }

  public async listAuditEventsByFeature(
    featureRecordId: string,
    limit = 100,
    executor: SqlExecutor = this.#db
  ): Promise<readonly AuditEventRecord[]> {
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 500);
    const result = await executor.query<AuditEventRow>(
      `
      SELECT * FROM audit_events
      WHERE feature_record_id = $1
      ORDER BY created_at DESC
      LIMIT $2
      `,
      [featureRecordId, safeLimit]
    );
    return result.rows.map(mapAuditRow);
  }

  public async listAllHoldingLeases(
    resourceType?: LeaseResourceType,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ResourceLeaseRecord[]> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      SELECT * FROM resource_leases
      WHERE status IN ('active', 'recovery_blocked')
        AND ($1::text IS NULL OR resource_type = $1::text)
      ORDER BY project_id ASC, resource_key ASC, acquired_at ASC
      `,
      [resourceType ?? null]
    );
    return result.rows.map(mapLeaseRow);
  }

  public async listToolUsageByProject(
    projectId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ToolUsageRecord[]> {
    const result = await executor.query<ToolUsageRow>(
      `
      SELECT * FROM tool_usage_records
      WHERE project_id = $1
      ORDER BY recorded_at DESC
      `,
      [projectId]
    );
    return result.rows.map(mapUsageRow);
  }
}
