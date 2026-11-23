import { Pool, type PoolClient, type PoolConfig, type QueryResult } from "pg";
import { resolveConfiguredSecret } from "../config/loader.js";
import { RedactedSecret, SecretStoreRegistry } from "../config/secrets.js";
import type { FactoryConfig } from "../config/types.js";
import { mapPostgresError, RepositoryError } from "./errors.js";
import {
  executeWithBoundedDbLockRetry,
  normalizeLockTimeoutMs,
  normalizeMaxDbLockRetries
} from "./lock-order.js";
import type {
  ReadOnlySnapshotOptions,
  SqlExecutor,
  SqlQueryResult,
  TransactionalDatabase,
  TransactionExecutionOptions
} from "./types.js";

export interface CreatePostgresDatabaseOptions {
  readonly secretStores?: SecretStoreRegistry;
  readonly connectionTimeoutMs?: number;
}

/**
 * Normalizes a `pg` driver query response into the single-result `SqlQueryResult<TRow>` contract (P1I-001).
 *
 * `node-postgres` returns a single `QueryResult` for single-statement SQL and a `QueryResult[]` array
 * for unparameterized multi-statement SQL strings (such as SQL migration files).
 * - Single-statement queries preserve exact `rows` and `rowCount` semantics.
 * - Multi-statement queries return the final statement's result set (or `{ rows: [], rowCount: 0 }`
 *   for an empty result array).
 * - Malformed driver payloads fail closed with `RepositoryError("DB_TRANSACTION_FAILED")`.
 */
function normalizePgQueryResult<TRow>(
  raw: QueryResult | readonly QueryResult[]
): SqlQueryResult<TRow> {
  const target: QueryResult | undefined = Array.isArray(raw)
    ? raw.length === 0
      ? undefined
      : raw[raw.length - 1]
    : raw;

  if (Array.isArray(raw) && raw.length === 0) {
    return { rows: [], rowCount: 0 };
  }

  if (typeof target !== "object" || target === null || !Array.isArray(target.rows)) {
    throw new RepositoryError(
      "DB_TRANSACTION_FAILED",
      Array.isArray(raw)
        ? "Unexpected PostgreSQL multi-statement query result shape."
        : "Unexpected PostgreSQL query result shape."
    );
  }

  const rows = target.rows as readonly TRow[];
  const rowCount =
    typeof target.rowCount === "number" && !Number.isNaN(target.rowCount)
      ? target.rowCount
      : rows.length;
  return { rows, rowCount };
}

class PgClientExecutor implements SqlExecutor {
  readonly #client: PoolClient;
  readonly #knownSecrets: readonly RedactedSecret[];

  public constructor(client: PoolClient, knownSecrets: readonly RedactedSecret[]) {
    this.#client = client;
    this.#knownSecrets = knownSecrets;
  }

  public async query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<SqlQueryResult<TRow>> {
    try {
      const result = (await this.#client.query(
        sql,
        params ? [...params] : undefined
      )) as QueryResult | readonly QueryResult[];
      return normalizePgQueryResult<TRow>(result);
    } catch (error) {
      throw mapPostgresError(error, "PostgreSQL query failed", this.#knownSecrets);
    }
  }
}

export class PostgresDatabase implements TransactionalDatabase {
  readonly #pool: Pool;
  readonly #knownSecrets: readonly RedactedSecret[];

  public constructor(pool: Pool, knownSecrets: readonly RedactedSecret[] = []) {
    this.#pool = pool;
    this.#knownSecrets = knownSecrets;
  }

  public async query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<SqlQueryResult<TRow>> {
    try {
      const result = (await this.#pool.query(
        sql,
        params ? [...params] : undefined
      )) as QueryResult | readonly QueryResult[];
      return normalizePgQueryResult<TRow>(result);
    } catch (error) {
      throw mapPostgresError(error, "PostgreSQL query failed", this.#knownSecrets);
    }
  }

  async #runTransactionOnce<T>(
    beginSql: string,
    lockTimeoutMs: number,
    fn: (tx: SqlExecutor) => Promise<T>
  ): Promise<T> {
    let client: PoolClient;
    try {
      client = await this.#pool.connect();
    } catch (error) {
      throw mapPostgresError(error, "Failed to acquire PostgreSQL client", this.#knownSecrets);
    }

    let destroyClient = false;
    try {
      try {
        await client.query(beginSql);
        await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          destroyClient = true;
        }
        destroyClient = true;
        throw mapPostgresError(
          error,
          "Failed to begin PostgreSQL transaction",
          this.#knownSecrets
        );
      }

      let value: T;
      try {
        const executor = new PgClientExecutor(client, this.#knownSecrets);
        value = await fn(executor);
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          destroyClient = true;
          // Preserve original failure while discarding broken client from pool.
        }
        // SQL errors from PgClientExecutor.query are already mapped to RepositoryError;
        // domain errors (SchedulerError, WorkflowError, WorktreeError, etc.) propagate unchanged.
        throw error;
      }

      try {
        await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          destroyClient = true;
        }
        throw mapPostgresError(
          error,
          "Failed to commit PostgreSQL transaction",
          this.#knownSecrets
        );
      }

      return value;
    } finally {
      client.release(destroyClient);
    }
  }

  public async withTransaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    options: TransactionExecutionOptions = {}
  ): Promise<T> {
    const lockTimeoutMs = normalizeLockTimeoutMs(options.lockTimeoutMs);
    const maxRetries =
      options.retryOnLockFailure === true ? normalizeMaxDbLockRetries(options.maxRetries) : 0;

    return executeWithBoundedDbLockRetry(
      () => this.#runTransactionOnce("BEGIN", lockTimeoutMs, fn),
      {
        operation: "withTransaction",
        maxRetries,
        ...(options.onLockRetry !== undefined ? { onRetry: options.onLockRetry } : {})
      }
    );
  }

  /**
   * Executes a strictly read-only snapshot transaction (`REPEATABLE READ READ ONLY`) for
   * Model A computed feature completion and read-only governance snapshots (ADR P3H-001 F05).
   * PostgreSQL enforces `READ ONLY` at the SQL boundary (`25006 read_only_sql_transaction`).
   */
  public async withReadOnlySnapshotTransaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    options: ReadOnlySnapshotOptions = {}
  ): Promise<T> {
    const lockTimeoutMs = normalizeLockTimeoutMs(options.lockTimeoutMs);
    const maxRetries =
      options.retryOnLockFailure === false ? 0 : normalizeMaxDbLockRetries(options.maxRetries);

    return executeWithBoundedDbLockRetry(
      () =>
        this.#runTransactionOnce(
          "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
          lockTimeoutMs,
          fn
        ),
      {
        operation: "withReadOnlySnapshotTransaction",
        maxRetries,
        ...(options.onLockRetry !== undefined ? { onRetry: options.onLockRetry } : {})
      }
    );
  }

  public async close(): Promise<void> {
    await this.#pool.end();
  }
}

export function createPostgresDatabaseFromConfig(
  config: FactoryConfig,
  options: CreatePostgresDatabaseOptions = {}
): PostgresDatabase {
  const secretStores = options.secretStores ?? new SecretStoreRegistry();
  const knownSecrets: RedactedSecret[] = [];
  const poolConfig: PoolConfig = {};

  if (config.database.poolMax !== undefined) {
    poolConfig.max = config.database.poolMax;
  }
  if (options.connectionTimeoutMs !== undefined) {
    poolConfig.connectionTimeoutMillis = options.connectionTimeoutMs;
  }
  if (config.database.sslMode === "require") {
    poolConfig.ssl = { rejectUnauthorized: true };
  }

  if (config.database.urlSecretRef !== undefined) {
    const urlSecret = resolveConfiguredSecret(
      config.database.urlSecretRef,
      "database.urlSecretRef",
      "control_plane_db",
      secretStores
    );
    knownSecrets.push(urlSecret);
    poolConfig.connectionString = urlSecret.expose();
  } else {
    if (
      config.database.host === undefined ||
      config.database.port === undefined ||
      config.database.database === undefined ||
      config.database.user === undefined
    ) {
      throw new RepositoryError(
        "DB_CONFIG_INVALID",
        'PostgreSQL configuration requires either "database.urlSecretRef" or discrete host/port/database/user/passwordSecretRef.'
      );
    }
    const passwordSecret = resolveConfiguredSecret(
      config.database.passwordSecretRef,
      "database.passwordSecretRef",
      "control_plane_db",
      secretStores
    );
    knownSecrets.push(passwordSecret);
    poolConfig.host = config.database.host;
    poolConfig.port = config.database.port;
    poolConfig.database = config.database.database;
    poolConfig.user = config.database.user;
    poolConfig.password = passwordSecret.expose();
  }

  const pool = new Pool(poolConfig);
  return new PostgresDatabase(pool, knownSecrets);
}
