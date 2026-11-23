import { RepositoryError } from "./errors.js";
import type {
  ReadOnlySnapshotOptions,
  SqlExecutor,
  TransactionalDatabase,
  TransactionExecutionOptions
} from "./types.js";

/**
 * Canonical 9-tier ascending PostgreSQL lock order (Phase 4 Architecture v1.0 Section 12.1).
 * Every Control Plane transaction MUST acquire locks strictly in non-decreasing tier order.
 */
export const CANONICAL_LOCK_TIERS = {
  T1_GLOBAL_CONCURRENCY_ADVISORY: 1,
  T2_FEATURES: 2,
  T3_SPEC_REVISIONS: 3,
  T4A_SPEC_APPROVALS: 4,
  T4B_SPEC_REVISION_SOURCE_BASELINES: 5,
  T5_TASKS: 6,
  T6_TASK_EXECUTION_AND_REVIEWS: 7,
  T7_RESOURCE_LEASES: 8,
  T8_BUILDS_ARTIFACTS_RELEASE_SIGNING: 9,
  T9_AUDIT_EVENTS: 10
} as const;

export type CanonicalLockTierName = keyof typeof CANONICAL_LOCK_TIERS;

/** Default bounded PostgreSQL per-transaction lock timeout (Architecture v1.0 Section 12.3). */
export const DEFAULT_DB_LOCK_TIMEOUT_MS = 5_000;

/** Maximum retries for pure DB-only transactions on SQLSTATE 40P01 / 55P03. */
export const MAX_DB_LOCK_RETRIES = 2;

/** PostgreSQL SQLSTATE codes eligible for bounded pure-DB retry after clean ROLLBACK. */
export const RETRYABLE_DB_LOCK_SQLSTATES = ["40P01", "55P03"] as const;
export type RetryableDbLockSqlState = (typeof RETRYABLE_DB_LOCK_SQLSTATES)[number];

const RETRYABLE_SQLSTATE_SET: ReadonlySet<string> = new Set(RETRYABLE_DB_LOCK_SQLSTATES);

export interface Tier4bSourceBaselineLockContext {
  readonly projectId?: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly lockMode: "FOR SHARE" | "FOR UPDATE";
}

/**
 * Safe P4-T02 integration hook for Tier 4b (`spec_revision_source_baselines`, owned by future
 * separately authorized P4-T05 / migration 0009). In P4-T02 no nonexistent table is queried unless
 * an explicit P4-T05 hook is supplied by the caller.
 */
export type Tier4bSourceBaselineLockHook = (
  tx: SqlExecutor,
  context: Tier4bSourceBaselineLockContext
) => Promise<void>;

export interface BoundedDbRetryEvent {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly sqlState: RetryableDbLockSqlState;
  readonly operation: string;
}

export interface BoundedDbRetryOptions {
  readonly operation?: string;
  readonly maxRetries?: number;
  readonly onRetry?: (event: BoundedDbRetryEvent) => void;
}

export function extractPostgresSqlState(error: unknown): string | undefined {
  if (error instanceof RepositoryError && typeof error.pgCode === "string" && error.pgCode.length > 0) {
    return error.pgCode;
  }
  if (typeof error === "object" && error !== null) {
    const candidate = error as { readonly pgCode?: unknown; readonly code?: unknown };
    if (typeof candidate.pgCode === "string" && candidate.pgCode.length > 0) {
      return candidate.pgCode;
    }
    if (typeof candidate.code === "string" && candidate.code.length > 0) {
      return candidate.code;
    }
  }
  return undefined;
}

export function isRetryableDbLockError(error: unknown): boolean {
  const sqlState = extractPostgresSqlState(error);
  return sqlState !== undefined && RETRYABLE_SQLSTATE_SET.has(sqlState);
}

export function normalizeLockTimeoutMs(lockTimeoutMs: number | undefined): number {
  const effective = lockTimeoutMs ?? DEFAULT_DB_LOCK_TIMEOUT_MS;
  if (!Number.isInteger(effective) || effective <= 0) {
    throw new RepositoryError(
      "DB_INVALID_INPUT",
      `lockTimeoutMs must be a positive integer (received ${String(lockTimeoutMs)}).`
    );
  }
  return effective;
}

export function normalizeMaxDbLockRetries(maxRetries: number | undefined): number {
  const effective = maxRetries ?? MAX_DB_LOCK_RETRIES;
  if (!Number.isInteger(effective) || effective < 0 || effective > MAX_DB_LOCK_RETRIES) {
    throw new RepositoryError(
      "DB_INVALID_INPUT",
      `maxRetries must be an integer between 0 and ${MAX_DB_LOCK_RETRIES} (received ${String(maxRetries)}).`
    );
  }
  return effective;
}

/**
 * Executes a strictly pure DB-only operation with bounded retries on PostgreSQL
 * SQLSTATE `40P01` (deadlock_detected) and `55P03` (lock_not_available / lock_timeout).
 *
 * Callers MUST NEVER wrap external Git, filesystem, Unity, LLM, or signing side effects
 * inside this retry helper.
 */
export async function executeWithBoundedDbLockRetry<T>(
  fn: () => Promise<T>,
  options: BoundedDbRetryOptions = {}
): Promise<T> {
  const maxRetries = normalizeMaxDbLockRetries(options.maxRetries);
  const operation = options.operation ?? "db_transaction";

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const sqlState = extractPostgresSqlState(error);
      if (
        sqlState !== undefined &&
        RETRYABLE_SQLSTATE_SET.has(sqlState) &&
        attempt < maxRetries
      ) {
        options.onRetry?.({
          attempt: attempt + 1,
          maxRetries,
          sqlState: sqlState as RetryableDbLockSqlState,
          operation
        });
        continue;
      }
      throw error;
    }
  }
}

/**
 * Runs a pure DB-only transaction with canonical bounded retry (`40P01`/`55P03`) and
 * `SET LOCAL lock_timeout` enforcement. Works consistently across both `PostgresDatabase`
 * and deterministic mock `TransactionalDatabase` implementations.
 */
export async function runPureDbTransaction<T>(
  db: TransactionalDatabase,
  fn: (tx: SqlExecutor) => Promise<T>,
  options: TransactionExecutionOptions & { readonly operation?: string } = {}
): Promise<T> {
  const maxRetries =
    options.retryOnLockFailure === false ? 0 : normalizeMaxDbLockRetries(options.maxRetries);
  const lockTimeoutMs = normalizeLockTimeoutMs(options.lockTimeoutMs);

  return executeWithBoundedDbLockRetry(
    () =>
      db.withTransaction(fn, {
        lockTimeoutMs,
        retryOnLockFailure: false
      }),
    {
      ...(options.operation !== undefined ? { operation: options.operation } : {}),
      maxRetries,
      ...(options.onLockRetry !== undefined ? { onRetry: options.onLockRetry } : {})
    }
  );
}

/**
 * Runs a read-only snapshot transaction (`REPEATABLE READ READ ONLY`) when supported by
 * `db.withReadOnlySnapshotTransaction`, falling back to read-only queries on legacy mocks
 * that do not implement snapshot transactions (never invoking write `withTransaction`).
 */
export async function runReadOnlySnapshotOrFallback<T>(
  db: TransactionalDatabase,
  fn: (tx: SqlExecutor) => Promise<T>,
  options: ReadOnlySnapshotOptions & { readonly operation?: string } = {}
): Promise<T> {
  if (db.withReadOnlySnapshotTransaction === undefined) {
    return fn(db);
  }
  const maxRetries =
    options.retryOnLockFailure === false ? 0 : normalizeMaxDbLockRetries(options.maxRetries);
  const lockTimeoutMs = normalizeLockTimeoutMs(options.lockTimeoutMs);

  return executeWithBoundedDbLockRetry(
    () =>
      db.withReadOnlySnapshotTransaction!(fn, {
        lockTimeoutMs,
        retryOnLockFailure: false
      }),
    {
      ...(options.operation !== undefined ? { operation: options.operation } : {}),
      maxRetries,
      ...(options.onLockRetry !== undefined ? { onRetry: options.onLockRetry } : {})
    }
  );
}

/**
 * Acquires canonical ascending `FOR SHARE` governance locks:
 * `T2 features(S) -> T3 spec_revisions(S) -> T4a spec_approvals(S, ORDER BY id ASC) -> [T4b hook(S)]`.
 */
export async function lockFeatureGovernanceRowsForShare(
  tx: SqlExecutor,
  params: {
    readonly projectId?: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  }
): Promise<{
  readonly featureRow?: {
    readonly id: string;
    readonly project_id?: string;
    readonly active_spec_revision_id?: string | null;
  };
}> {
  // Tier 2: features (FOR SHARE)
  const featureRes = await tx.query<{
    readonly id: string;
    readonly project_id?: string;
    readonly active_spec_revision_id?: string | null;
  }>(
    `
    SELECT id, project_id, active_spec_revision_id
    FROM features
    WHERE id = $1
    FOR SHARE
    `,
    [params.featureRecordId]
  );

  // Tier 3: spec_revisions (FOR SHARE)
  await tx.query("SELECT id FROM spec_revisions WHERE id = $1 FOR SHARE", [
    params.specRevisionId
  ]);

  // Tier 4a: spec_approvals (ORDER BY id ASC FOR SHARE)
  await tx.query(
    "SELECT id FROM spec_approvals WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
    [params.specRevisionId]
  );

  // Tier 4b: optional P4-T05 source baseline hook (never queries nonexistent 0009 table in P4-T02)
  if (params.tier4bLockHook !== undefined) {
    await params.tier4bLockHook(tx, {
      ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
      featureRecordId: params.featureRecordId,
      specRevisionId: params.specRevisionId,
      lockMode: "FOR SHARE"
    });
  }

  return {
    ...(featureRes.rows[0] !== undefined ? { featureRow: featureRes.rows[0] } : {})
  };
}

export interface EmergencyBaselineQuarantineTxParams {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
  readonly lockTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly onLockRetry?: (event: BoundedDbRetryEvent) => void;
}

export interface EmergencyBaselineQuarantineTxContext {
  readonly tx: SqlExecutor;
  readonly featureRow: {
    readonly id: string;
    readonly project_id: string;
    readonly active_spec_revision_id: string | null;
  };
  readonly specRevisionRow: {
    readonly id: string;
    readonly project_id: string;
    readonly feature_record_id: string;
    readonly spec_revision: string;
    readonly snapshot_hash: string;
  };
  readonly specApprovalIds: readonly string[];
}

/**
 * P4-T02 short-transaction locking foundation for future P4-T05 Emergency Source Baseline
 * Quarantine (`P4-CLOSE-F02`, Architecture v1.0 Section 6.6 & Section 12.2).
 *
 * Strictly enforces:
 *   `T2 features(U) -> T3 spec_revisions(U) -> T4a spec_approvals(S, ORDER BY id ASC) -> [T4b(S) hook] -> caller T9 audit_events(I)`
 *
 * NEVER acquires `T5 tasks` or `T7 resource_leases` locks so active workers and holding leases
 * can NEVER block immediate authorization revocation.
 */
export async function runEmergencyBaselineQuarantineTransaction<T>(
  db: TransactionalDatabase,
  params: EmergencyBaselineQuarantineTxParams,
  fn: (context: EmergencyBaselineQuarantineTxContext) => Promise<T>
): Promise<T> {
  return runPureDbTransaction(
    db,
    async (tx) => {
      // Tier 2: features (FOR UPDATE)
      const featureRes = await tx.query<{
        readonly id: string;
        readonly project_id: string;
        readonly active_spec_revision_id: string | null;
      }>(
        `
        SELECT id, project_id, active_spec_revision_id
        FROM features
        WHERE id = $1
        FOR UPDATE
        `,
        [params.featureRecordId]
      );
      const featureRow = featureRes.rows[0];
      if (featureRow === undefined || featureRow.project_id !== params.projectId) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Feature "${params.featureRecordId}" not found under project "${params.projectId}" for emergency quarantine.`
        );
      }

      // Tier 3: spec_revisions (FOR UPDATE)
      const revRes = await tx.query<{
        readonly id: string;
        readonly project_id: string;
        readonly feature_record_id: string;
        readonly spec_revision: string;
        readonly snapshot_hash: string;
      }>(
        `
        SELECT id, project_id, feature_record_id, spec_revision, snapshot_hash
        FROM spec_revisions
        WHERE id = $1
        FOR UPDATE
        `,
        [params.specRevisionId]
      );
      const specRevisionRow = revRes.rows[0];
      if (
        specRevisionRow === undefined ||
        specRevisionRow.project_id !== params.projectId ||
        specRevisionRow.feature_record_id !== params.featureRecordId
      ) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Spec revision "${params.specRevisionId}" not found under feature "${params.featureRecordId}" for emergency quarantine.`
        );
      }

      // Tier 4a: spec_approvals (ORDER BY id ASC FOR SHARE)
      const approvalRes = await tx.query<{ readonly id: string }>(
        `
        SELECT id
        FROM spec_approvals
        WHERE spec_revision_id = $1
        ORDER BY id ASC
        FOR SHARE
        `,
        [params.specRevisionId]
      );

      // Tier 4b: optional P4-T05 source baseline FOR SHARE lock (never mutates T4b!)
      if (params.tier4bLockHook !== undefined) {
        await params.tier4bLockHook(tx, {
          projectId: params.projectId,
          featureRecordId: params.featureRecordId,
          specRevisionId: params.specRevisionId,
          lockMode: "FOR SHARE"
        });
      }

      // Caller persists immutable T9 audit_events without touching T5 tasks or T7 resource_leases.
      return fn({
        tx,
        featureRow,
        specRevisionRow,
        specApprovalIds: approvalRes.rows.map((row) => row.id)
      });
    },
    {
      operation: "quarantineSourceBaseline",
      retryOnLockFailure: true,
      ...(params.lockTimeoutMs !== undefined ? { lockTimeoutMs: params.lockTimeoutMs } : {}),
      ...(params.maxRetries !== undefined ? { maxRetries: params.maxRetries } : {}),
      ...(params.onLockRetry !== undefined ? { onLockRetry: params.onLockRetry } : {})
    }
  );
}
