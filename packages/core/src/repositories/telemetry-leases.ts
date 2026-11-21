import { randomUUID } from "node:crypto";
import { RepositoryError } from "./errors.js";
import type {
  AcquireLeaseInput,
  AppendAuditEventInput,
  AuditEventRecord,
  CostCategory,
  LeaseResourceType,
  LeaseStatus,
  RecordToolUsageInput,
  ResourceLeaseRecord,
  SqlExecutor,
  ToolExecutionStatus,
  ToolUsageRecord,
  TransactionalDatabase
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
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly output_tokens: number;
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
  readonly holder_id: string;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly status: LeaseStatus;
  readonly acquired_at: Date | string;
  readonly heartbeat_at: Date | string;
  readonly expires_at: Date | string;
  readonly released_at: Date | string | null;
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
    holderId: row.holder_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    status: row.status,
    acquiredAt: toIsoString(row.acquired_at),
    heartbeatAt: toIsoString(row.heartbeat_at),
    expiresAt: toIsoString(row.expires_at),
    releasedAt: toNullableIsoString(row.released_at)
  };
}

export class AuditUsageLeaseRepository {
  readonly #db: TransactionalDatabase;

  public constructor(db: TransactionalDatabase) {
    this.#db = db;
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
        input.inputTokens ?? 0,
        input.cachedInputTokens ?? 0,
        input.outputTokens ?? 0,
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

  public async acquireLease(input: AcquireLeaseInput): Promise<ResourceLeaseRecord> {
    if (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "Lease ttlMs must be a positive integer.");
    }

    const leaseId = input.id ?? randomUUID();

    return this.#db.withTransaction(async (tx) => {
      const inserted = await tx.query<ResourceLeaseRow>(
        `
        INSERT INTO resource_leases (
          id, project_id, resource_type, resource_key, holder_id,
          task_id, attempt_id, status, acquired_at, heartbeat_at, expires_at
        )
        VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, 'active', NOW(), NOW(), NOW() + ($8::double precision * INTERVAL '1 millisecond')
        )
        RETURNING *
        `,
        [
          leaseId,
          input.projectId,
          input.resourceType,
          input.resourceKey.trim(),
          input.holderId.trim(),
          input.taskId ?? null,
          input.attemptId ?? null,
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

  public async releaseLease(
    leaseId: string,
    holderId: string,
    executor: SqlExecutor = this.#db
  ): Promise<ResourceLeaseRecord> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET status = 'released', released_at = NOW()
      WHERE id = $1 AND holder_id = $2 AND status = 'active'
      RETURNING *
      `,
      [leaseId, holderId]
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new RepositoryError(
        "DB_NOT_FOUND",
        `Active lease "${leaseId}" owned by holder "${holderId}" was not found.`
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

  public async markExpiredLeases(
    executor: SqlExecutor = this.#db
  ): Promise<readonly ResourceLeaseRecord[]> {
    const result = await executor.query<ResourceLeaseRow>(
      `
      UPDATE resource_leases
      SET status = 'expired'
      WHERE status = 'active' AND expires_at <= NOW()
      RETURNING *
      `
    );
    return result.rows.map(mapLeaseRow);
  }
}
