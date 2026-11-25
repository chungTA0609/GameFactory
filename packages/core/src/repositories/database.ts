import { Pool, type PoolClient, type PoolConfig, type QueryResult } from "pg";
import { resolveConfiguredSecret } from "../config/loader.js";
import { formatSecretRef, RedactedSecret, SecretStoreRegistry } from "../config/secrets.js";
import type { DatabaseRoleProfile, FactoryConfig, SecretRef } from "../config/types.js";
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
  /**
   * Least-privilege PostgreSQL connection profile (DB-HARDEN-01):
   * - `"runtime"` (default): uses `database.urlSecretRef` or discrete runtime credentials; NEVER falls back to `migrationUrlSecretRef`.
   * - `"migrator"`: uses `database.migrationUrlSecretRef` (legacy fallback to runtime allowed ONLY when `requireLeastPrivilegeRole=false` and `migrationUrlSecretRef` is omitted).
   * - `"readonly"`: uses `database.readOnlyUrlSecretRef` (legacy fallback to runtime allowed ONLY when `requireLeastPrivilegeRole=false` and `readOnlyUrlSecretRef` is omitted; NEVER falls back to `migrationUrlSecretRef`).
   */
  readonly roleProfile?: DatabaseRoleProfile;
}

export interface DatabaseProfileResolution {
  readonly requestedProfile: DatabaseRoleProfile;
  readonly effectiveProfile: DatabaseRoleProfile;
  readonly configPath: string;
  readonly connectionMode: "url_secret_ref" | "discrete";
  readonly secretRefLabel: string | null;
  readonly usedLegacyFallback: boolean;
  readonly requireLeastPrivilegeRole: boolean;
}

export interface DatabaseRolePostureReport {
  readonly currentUser: string;
  readonly sessionUser: string;
  readonly currentSchema: string;
  readonly schemaOwner: string | null;
  readonly isSchemaOwner: boolean;
  readonly isSuperuser: boolean;
  readonly canCreateRole: boolean;
  readonly canCreateDb: boolean;
  readonly canBypassRls: boolean;
  readonly canReplication: boolean;
  readonly memberOfRoles: readonly string[];
  readonly unexpectedPrivilegedMemberships: readonly string[];
  readonly hasSchemaUsagePrivilege: boolean;
  readonly hasSchemaCreatePrivilege: boolean;
  readonly existingFactoryTableCount: number;
  readonly ownedFactoryTableCount: number;
  readonly ownedFactoryTables: readonly string[];
  readonly tablesWithInsertPrivilege: readonly string[];
  readonly tablesWithUpdatePrivilege: readonly string[];
  readonly tablesWithDeletePrivilege: readonly string[];
  readonly tablesWithTruncatePrivilege: readonly string[];
  readonly tablesWithTriggerPrivilege: readonly string[];
  readonly canMutateSchemaMigrations: boolean;
  readonly leastPrivilegeRuntimeCompliant: boolean;
  readonly leastPrivilegeReadOnlyCompliant: boolean;
  readonly migratorRoleCompliant: boolean;
  readonly violationsForRuntime: readonly string[];
  readonly violationsForReadOnly: readonly string[];
  readonly violationsForMigrator: readonly string[];
}

/**
 * Complete inventory of Factory Control Plane tables across migrations 0001..0009
 * plus the `schema_migrations` tracking table.
 */
export const FACTORY_SCHEMA_TABLE_NAMES = [
  "schema_migrations",
  "projects",
  "features",
  "spec_revisions",
  "spec_approvals",
  "spec_revision_source_baselines",
  "tasks",
  "task_dependencies",
  "task_runs",
  "task_attempts",
  "review_actions",
  "audit_events",
  "tool_usage_records",
  "resource_leases",
  "build_records",
  "product_artifacts",
  "release_approvals",
  "signing_events",
  "publish_approvals"
] as const;

const PREDEFINED_PRIVILEGED_PG_ROLES = new Set([
  "pg_read_server_files",
  "pg_write_server_files",
  "pg_execute_server_program",
  "pg_signal_backend",
  "pg_checkpoint",
  "pg_create_subscription",
  "pg_maintain",
  "pg_database_owner"
]);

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
  public readonly roleProfile: DatabaseRoleProfile;

  public constructor(
    pool: Pool,
    knownSecrets: readonly RedactedSecret[] = [],
    roleProfile: DatabaseRoleProfile = "runtime"
  ) {
    this.#pool = pool;
    this.#knownSecrets = knownSecrets;
    this.roleProfile = roleProfile;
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

function secretRefsIdentical(a: SecretRef | undefined, b: SecretRef | undefined): boolean {
  return a !== undefined && b !== undefined && a.source === b.source && a.key === b.key;
}

/**
 * Resolves which PostgreSQL connection profile and SecretRef (without resolving plaintext secrets)
 * will be used for a requested `DatabaseRoleProfile`.
 *
 * Enforces DB-HARDEN-01 non-fallback invariants:
 * - `"runtime"` NEVER falls back to `migrationUrlSecretRef`.
 * - `"readonly"` uses `readOnlyUrlSecretRef` when configured and NEVER falls back to `migrationUrlSecretRef`;
 *   legacy fallback to runtime is allowed ONLY when `requireLeastPrivilegeRole=false` and `readOnlyUrlSecretRef` is omitted.
 * - `"migrator"` uses `migrationUrlSecretRef` when configured; legacy fallback to runtime is allowed
 *   ONLY when `requireLeastPrivilegeRole=false` and `migrationUrlSecretRef` is omitted.
 * - Duplicate SecretRefs across profiles are rejected fail-closed when `requireLeastPrivilegeRole=true`.
 */
export function resolveDatabaseProfileConnectionInfo(
  config: FactoryConfig,
  requestedProfile: DatabaseRoleProfile = "runtime"
): {
  readonly resolution: DatabaseProfileResolution;
  readonly urlSecretRef: SecretRef | undefined;
} {
  const dbCfg = config.database;
  const requireLeastPrivilegeRole = dbCfg.requireLeastPrivilegeRole === true;

  if (requireLeastPrivilegeRole) {
    if (
      secretRefsIdentical(dbCfg.urlSecretRef, dbCfg.migrationUrlSecretRef) ||
      secretRefsIdentical(dbCfg.urlSecretRef, dbCfg.readOnlyUrlSecretRef) ||
      secretRefsIdentical(dbCfg.migrationUrlSecretRef, dbCfg.readOnlyUrlSecretRef)
    ) {
      throw new RepositoryError(
        "DB_CONFIG_INVALID",
        "Unsafe PostgreSQL role profile configuration: database.urlSecretRef, migrationUrlSecretRef, and readOnlyUrlSecretRef must reference distinct credentials when requireLeastPrivilegeRole=true."
      );
    }
  }

  if (requestedProfile === "migrator") {
    if (dbCfg.migrationUrlSecretRef !== undefined) {
      return {
        resolution: {
          requestedProfile,
          effectiveProfile: "migrator",
          configPath: "database.migrationUrlSecretRef",
          connectionMode: "url_secret_ref",
          secretRefLabel: formatSecretRef(dbCfg.migrationUrlSecretRef) ?? null,
          usedLegacyFallback: false,
          requireLeastPrivilegeRole
        },
        urlSecretRef: dbCfg.migrationUrlSecretRef
      };
    }
    if (requireLeastPrivilegeRole) {
      throw new RepositoryError(
        "DB_CONFIG_INVALID",
        'PostgreSQL profile "migrator" requires explicit database.migrationUrlSecretRef when database.requireLeastPrivilegeRole=true (refusing silent fallback).'
      );
    }
  }

  if (requestedProfile === "readonly") {
    if (dbCfg.readOnlyUrlSecretRef !== undefined) {
      return {
        resolution: {
          requestedProfile,
          effectiveProfile: "readonly",
          configPath: "database.readOnlyUrlSecretRef",
          connectionMode: "url_secret_ref",
          secretRefLabel: formatSecretRef(dbCfg.readOnlyUrlSecretRef) ?? null,
          usedLegacyFallback: false,
          requireLeastPrivilegeRole
        },
        urlSecretRef: dbCfg.readOnlyUrlSecretRef
      };
    }
    if (requireLeastPrivilegeRole) {
      throw new RepositoryError(
        "DB_CONFIG_INVALID",
        'PostgreSQL profile "readonly" requires explicit database.readOnlyUrlSecretRef when database.requireLeastPrivilegeRole=true (refusing silent fallback to runtime credentials).'
      );
    }
  }

  // Runtime profile (or explicit legacy local dev fallback when requireLeastPrivilegeRole=false and role ref is omitted)
  const usedLegacyFallback = requestedProfile !== "runtime";
  if (dbCfg.urlSecretRef !== undefined) {
    return {
      resolution: {
        requestedProfile,
        effectiveProfile: "runtime",
        configPath: "database.urlSecretRef",
        connectionMode: "url_secret_ref",
        secretRefLabel: formatSecretRef(dbCfg.urlSecretRef) ?? null,
        usedLegacyFallback,
        requireLeastPrivilegeRole
      },
      urlSecretRef: dbCfg.urlSecretRef
    };
  }

  return {
    resolution: {
      requestedProfile,
      effectiveProfile: "runtime",
      configPath: "database.passwordSecretRef",
      connectionMode: "discrete",
      secretRefLabel: formatSecretRef(dbCfg.passwordSecretRef) ?? null,
      usedLegacyFallback,
      requireLeastPrivilegeRole
    },
    urlSecretRef: undefined
  };
}

export function createPostgresDatabaseFromConfig(
  config: FactoryConfig,
  options: CreatePostgresDatabaseOptions = {}
): PostgresDatabase {
  const secretStores = options.secretStores ?? new SecretStoreRegistry();
  const roleProfile: DatabaseRoleProfile = options.roleProfile ?? "runtime";
  const { resolution, urlSecretRef } = resolveDatabaseProfileConnectionInfo(config, roleProfile);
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

  if (urlSecretRef !== undefined) {
    const urlSecret = resolveConfiguredSecret(
      urlSecretRef,
      resolution.configPath,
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
  return new PostgresDatabase(pool, knownSecrets, roleProfile);
}

interface RoleAttributeRow {
  readonly current_user_name: string;
  readonly session_user_name: string;
  readonly current_schema_name: string | null;
  readonly schema_owner: string | null;
  readonly rolsuper: boolean;
  readonly rolcreaterole: boolean;
  readonly rolcreatedb: boolean;
  readonly rolbypassrls: boolean;
  readonly rolreplication: boolean;
  readonly has_schema_usage: boolean;
  readonly has_schema_create: boolean;
}

interface RoleMembershipRow {
  readonly role_name: string;
  readonly rolsuper: boolean;
  readonly rolcreaterole: boolean;
  readonly rolcreatedb: boolean;
  readonly rolbypassrls: boolean;
  readonly rolreplication: boolean;
}

interface FactoryTablePrivilegeRow {
  readonly table_name: string;
  readonly table_owner: string;
  readonly can_select: boolean;
  readonly can_insert: boolean;
  readonly can_update: boolean;
  readonly can_delete: boolean;
  readonly can_truncate: boolean;
  readonly can_trigger: boolean;
}

/**
 * Strictly read-only PostgreSQL role, membership, schema ownership, and effective table privilege
 * diagnostic inspection (`DB-HARDEN-01` / `factory doctor`).
 * Never provisions roles, runs DDL, or mutates database state.
 */
export async function inspectDatabaseRolePosture(
  db: TransactionalDatabase
): Promise<DatabaseRolePostureReport> {
  const roleAttrRes = await db.query<RoleAttributeRow>(
    `
    SELECT
      current_user::text AS current_user_name,
      session_user::text AS session_user_name,
      current_schema()::text AS current_schema_name,
      pg_get_userbyid(ns.nspowner)::text AS schema_owner,
      r.rolsuper,
      r.rolcreaterole,
      r.rolcreatedb,
      r.rolbypassrls,
      r.rolreplication,
      CASE WHEN current_schema() IS NOT NULL
        THEN has_schema_privilege(current_user, current_schema(), 'USAGE')
        ELSE FALSE
      END AS has_schema_usage,
      CASE WHEN current_schema() IS NOT NULL
        THEN has_schema_privilege(current_user, current_schema(), 'CREATE')
        ELSE FALSE
      END AS has_schema_create
    FROM pg_roles r
    LEFT JOIN pg_namespace ns ON ns.nspname = current_schema()
    WHERE r.rolname = current_user
    LIMIT 1
    `
  );
  const attr = roleAttrRes.rows[0];
  if (attr === undefined) {
    throw new RepositoryError(
      "DB_TRANSACTION_FAILED",
      "Unable to inspect current PostgreSQL role attributes from pg_roles."
    );
  }

  const currentUser = attr.current_user_name;
  const sessionUser = attr.session_user_name;
  const currentSchema = attr.current_schema_name ?? "public";
  const schemaOwner = attr.schema_owner;
  const isSchemaOwner = schemaOwner !== null && schemaOwner === currentUser;

  const membershipRes = await db.query<RoleMembershipRow>(
    `
    WITH RECURSIVE role_tree AS (
      SELECT m.roleid
      FROM pg_auth_members m
      JOIN pg_roles self_r ON self_r.oid = m.member
      WHERE self_r.rolname = current_user
      UNION
      SELECT m.roleid
      FROM pg_auth_members m
      JOIN role_tree rt ON rt.roleid = m.member
    )
    SELECT
      r.rolname::text AS role_name,
      r.rolsuper,
      r.rolcreaterole,
      r.rolcreatedb,
      r.rolbypassrls,
      r.rolreplication
    FROM role_tree rt
    JOIN pg_roles r ON r.oid = rt.roleid
    ORDER BY r.rolname ASC
    `
  );

  const memberOfRoles: string[] = [];
  const unexpectedPrivilegedMemberships: string[] = [];
  for (const m of membershipRes.rows) {
    memberOfRoles.push(m.role_name);
    if (
      m.rolsuper ||
      m.rolcreaterole ||
      m.rolcreatedb ||
      m.rolbypassrls ||
      m.rolreplication ||
      PREDEFINED_PRIVILEGED_PG_ROLES.has(m.role_name)
    ) {
      unexpectedPrivilegedMemberships.push(m.role_name);
    }
  }

  const tablePrivRes = await db.query<FactoryTablePrivilegeRow>(
    `
    SELECT
      t.tablename::text AS table_name,
      t.tableowner::text AS table_owner,
      has_table_privilege(current_user, format('%I.%I', t.schemaname, t.tablename), 'SELECT') AS can_select,
      has_any_column_privilege(current_user, format('%I.%I', t.schemaname, t.tablename), 'INSERT') AS can_insert,
      has_any_column_privilege(current_user, format('%I.%I', t.schemaname, t.tablename), 'UPDATE') AS can_update,
      has_table_privilege(current_user, format('%I.%I', t.schemaname, t.tablename), 'DELETE') AS can_delete,
      has_table_privilege(current_user, format('%I.%I', t.schemaname, t.tablename), 'TRUNCATE') AS can_truncate,
      has_table_privilege(current_user, format('%I.%I', t.schemaname, t.tablename), 'TRIGGER') AS can_trigger
    FROM pg_tables t
    WHERE t.schemaname = $1
      AND t.tablename = ANY($2::text[])
    ORDER BY t.tablename ASC
    `,
    [currentSchema, [...FACTORY_SCHEMA_TABLE_NAMES]]
  );

  const ownedFactoryTables: string[] = [];
  const tablesWithInsertPrivilege: string[] = [];
  const tablesWithUpdatePrivilege: string[] = [];
  const tablesWithDeletePrivilege: string[] = [];
  const tablesWithTruncatePrivilege: string[] = [];
  const tablesWithTriggerPrivilege: string[] = [];
  let canMutateSchemaMigrations = false;

  for (const row of tablePrivRes.rows) {
    if (row.table_owner === currentUser) {
      ownedFactoryTables.push(row.table_name);
    }
    if (row.can_insert) {
      tablesWithInsertPrivilege.push(row.table_name);
    }
    if (row.can_update) {
      tablesWithUpdatePrivilege.push(row.table_name);
    }
    if (row.can_delete) {
      tablesWithDeletePrivilege.push(row.table_name);
    }
    if (row.can_truncate) {
      tablesWithTruncatePrivilege.push(row.table_name);
    }
    if (row.can_trigger) {
      tablesWithTriggerPrivilege.push(row.table_name);
    }
    if (
      row.table_name === "schema_migrations" &&
      (row.can_insert || row.can_update || row.can_delete || row.can_truncate)
    ) {
      canMutateSchemaMigrations = true;
    }
  }

  const baseAdminViolations: string[] = [];
  if (attr.rolsuper) baseAdminViolations.push("role has SUPERUSER");
  if (attr.rolcreaterole) baseAdminViolations.push("role has CREATEROLE");
  if (attr.rolcreatedb) baseAdminViolations.push("role has CREATEDB");
  if (attr.rolbypassrls) baseAdminViolations.push("role has BYPASSRLS");
  if (attr.rolreplication) baseAdminViolations.push("role has REPLICATION");
  if (unexpectedPrivilegedMemberships.length > 0) {
    baseAdminViolations.push(
      `member of privileged role(s): ${unexpectedPrivilegedMemberships.join(", ")}`
    );
  }

  const violationsForMigrator: string[] = [...baseAdminViolations];

  const violationsForRuntime: string[] = [...baseAdminViolations];
  if (isSchemaOwner) {
    violationsForRuntime.push(`owns schema "${currentSchema}"`);
  }
  if (attr.has_schema_create) {
    violationsForRuntime.push(`holds CREATE privilege on schema "${currentSchema}" (DDL permitted)`);
  }
  if (ownedFactoryTables.length > 0) {
    violationsForRuntime.push(`owns ${ownedFactoryTables.length} Factory table(s)`);
  }
  if (tablesWithDeletePrivilege.length > 0) {
    violationsForRuntime.push(
      `holds DELETE privilege on ${tablesWithDeletePrivilege.length} Factory table(s)`
    );
  }
  if (tablesWithTruncatePrivilege.length > 0) {
    violationsForRuntime.push(
      `holds TRUNCATE privilege on ${tablesWithTruncatePrivilege.length} Factory table(s)`
    );
  }
  if (tablesWithTriggerPrivilege.length > 0) {
    violationsForRuntime.push(
      `holds TRIGGER privilege on ${tablesWithTriggerPrivilege.length} Factory table(s)`
    );
  }
  if (canMutateSchemaMigrations) {
    violationsForRuntime.push("can mutate schema_migrations table");
  }

  const violationsForReadOnly: string[] = [...violationsForRuntime];
  if (tablesWithInsertPrivilege.length > 0) {
    violationsForReadOnly.push(
      `holds INSERT privilege on ${tablesWithInsertPrivilege.length} Factory table(s)`
    );
  }
  if (tablesWithUpdatePrivilege.length > 0) {
    violationsForReadOnly.push(
      `holds UPDATE privilege on ${tablesWithUpdatePrivilege.length} Factory table(s)`
    );
  }

  return {
    currentUser,
    sessionUser,
    currentSchema,
    schemaOwner,
    isSchemaOwner,
    isSuperuser: attr.rolsuper,
    canCreateRole: attr.rolcreaterole,
    canCreateDb: attr.rolcreatedb,
    canBypassRls: attr.rolbypassrls,
    canReplication: attr.rolreplication,
    memberOfRoles,
    unexpectedPrivilegedMemberships,
    hasSchemaUsagePrivilege: attr.has_schema_usage,
    hasSchemaCreatePrivilege: attr.has_schema_create,
    existingFactoryTableCount: tablePrivRes.rows.length,
    ownedFactoryTableCount: ownedFactoryTables.length,
    ownedFactoryTables,
    tablesWithInsertPrivilege,
    tablesWithUpdatePrivilege,
    tablesWithDeletePrivilege,
    tablesWithTruncatePrivilege,
    tablesWithTriggerPrivilege,
    canMutateSchemaMigrations,
    leastPrivilegeRuntimeCompliant: violationsForRuntime.length === 0,
    leastPrivilegeReadOnlyCompliant: violationsForReadOnly.length === 0,
    migratorRoleCompliant: violationsForMigrator.length === 0,
    violationsForRuntime,
    violationsForReadOnly,
    violationsForMigrator
  };
}
