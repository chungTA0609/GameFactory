import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mapPostgresError, RepositoryError } from "./errors.js";
import type { TransactionalDatabase } from "./types.js";

const MIGRATION_FILE_PATTERN = /^(\d{4}_[a-z0-9_]+)\.sql$/;
// Fixed 64-bit advisory lock key for sequential migration application.
const MIGRATION_ADVISORY_LOCK_KEY = "741908236140192837";

export interface MigrationDescriptor {
  readonly version: string;
  readonly filename: string;
  readonly filePath: string;
  readonly checksumSha256: string;
  readonly sql: string;
}

export interface ApplyMigrationsResult {
  readonly migrationsDir?: string;
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

export interface MigrationChecksumMismatch {
  readonly version: string;
  readonly storedChecksumSha256: string;
  readonly expectedChecksumSha256: string;
}

export interface MigrationInspectionResult {
  readonly migrationsDir: string;
  readonly schemaMigrationsTableExists: boolean;
  readonly expectedVersions: readonly string[];
  readonly appliedVersions: readonly string[];
  readonly missingVersions: readonly string[];
  readonly missingRequiredOnDisk: readonly string[];
  readonly unknownAppliedVersions: readonly string[];
  readonly checksumMismatches: readonly MigrationChecksumMismatch[];
  readonly upToDate: boolean;
}

export function resolveDefaultMigrationsDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  // packages/core/dist/repositories (and packages/core/src/repositories) -> repo root /migrations
  return resolve(currentDir, "..", "..", "..", "..", "migrations");
}

function resolveValidatedMigrationsDir(migrationsDir?: string): string {
  if (migrationsDir === undefined) {
    return resolveDefaultMigrationsDir();
  }
  const trimmed = migrationsDir.trim();
  if (trimmed.length === 0) {
    throw new RepositoryError(
      "DB_MIGRATION_DIR_NOT_FOUND",
      "Explicit migrations directory path must be non-empty (refusing to fall back to current working directory)."
    );
  }
  return resolve(trimmed);
}

export function discoverMigrations(
  migrationsDir?: string
): readonly MigrationDescriptor[] {
  const resolvedDir = resolveValidatedMigrationsDir(migrationsDir);
  let dirStat;
  try {
    dirStat = statSync(resolvedDir);
  } catch {
    throw new RepositoryError(
      "DB_MIGRATION_DIR_NOT_FOUND",
      `Migrations directory not found at "${resolvedDir}".`
    );
  }
  if (!dirStat.isDirectory()) {
    throw new RepositoryError(
      "DB_MIGRATION_DIR_NOT_FOUND",
      `Migrations path "${resolvedDir}" is not a directory.`
    );
  }

  let dirEntries;
  try {
    dirEntries = readdirSync(resolvedDir, { withFileTypes: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unable to read directory";
    throw new RepositoryError(
      "DB_MIGRATION_DIR_NOT_FOUND",
      `Unable to read migrations directory "${resolvedDir}": ${detail}`
    );
  }

  const entries = dirEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const descriptors: MigrationDescriptor[] = [];
  for (const filename of entries) {
    const match = MIGRATION_FILE_PATTERN.exec(filename);
    if (match === null || match[1] === undefined) {
      throw new RepositoryError(
        "DB_MIGRATION_FAILED",
        `Migration file "${filename}" does not match required naming pattern ${MIGRATION_FILE_PATTERN.source}.`
      );
    }
    const filePath = resolve(resolvedDir, filename);
    const sql = readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
    const checksumSha256 = createHash("sha256").update(sql, "utf8").digest("hex");

    descriptors.push({
      version: match[1],
      filename,
      filePath,
      checksumSha256,
      sql
    });
  }

  return descriptors;
}

interface AppliedMigrationRow {
  readonly version: string;
  readonly checksum_sha256: string;
}

export async function applyMigrations(
  db: TransactionalDatabase,
  options: { readonly migrationsDir?: string } = {}
): Promise<ApplyMigrationsResult> {
  const migrationsDir = resolveValidatedMigrationsDir(options.migrationsDir);
  const migrations = discoverMigrations(migrationsDir);

  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      checksum_sha256 CHAR(64) NOT NULL CHECK (checksum_sha256 ~ '^[a-f0-9]{64}$'),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of migrations) {
    try {
      const wasApplied = await db.withTransaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [MIGRATION_ADVISORY_LOCK_KEY]);

        const existing = await tx.query<AppliedMigrationRow>(
          "SELECT version, checksum_sha256 FROM schema_migrations WHERE version = $1",
          [migration.version]
        );

        const row = existing.rows[0];
        if (row !== undefined) {
          if (row.checksum_sha256 !== migration.checksumSha256) {
            throw new RepositoryError(
              "DB_MIGRATION_CHECKSUM_MISMATCH",
              `Applied migration "${migration.version}" checksum mismatch (stored=${row.checksum_sha256}, disk=${migration.checksumSha256}). Never edit an already-applied migration.`
            );
          }
          return false;
        }

        await tx.query(migration.sql);
        await tx.query(
          "INSERT INTO schema_migrations (version, filename, checksum_sha256) VALUES ($1, $2, $3)",
          [migration.version, migration.filename, migration.checksumSha256]
        );
        return true;
      });

      if (wasApplied) {
        applied.push(migration.version);
      } else {
        skipped.push(migration.version);
      }
    } catch (error) {
      if (error instanceof RepositoryError) {
        throw error;
      }
      throw mapPostgresError(error, `Migration "${migration.version}" failed`);
    }
  }

  return { migrationsDir, applied, skipped };
}

/**
 * Strictly read-only inspection of PostgreSQL `schema_migrations` against disk migrations
 * discovered via `discoverMigrations`. Never creates tables or applies migrations.
 */
export async function inspectMigrationStatus(
  db: TransactionalDatabase,
  options: {
    readonly migrationsDir?: string;
    readonly requiredVersions?: readonly string[];
  } = {}
): Promise<MigrationInspectionResult> {
  const migrationsDir = resolveValidatedMigrationsDir(options.migrationsDir);
  const discovered = discoverMigrations(migrationsDir);
  const discoveredByVersion = new Map(discovered.map((m) => [m.version, m]));

  const expectedSet = new Set(discovered.map((m) => m.version));
  for (const requiredVersion of options.requiredVersions ?? []) {
    expectedSet.add(requiredVersion);
  }
  const expectedVersions = [...expectedSet].sort((a, b) => a.localeCompare(b));

  const missingRequiredOnDisk = (options.requiredVersions ?? []).filter(
    (requiredVersion) => !discoveredByVersion.has(requiredVersion)
  );

  const tableProbe = await db.query<{ table_name: string | null }>(
    "SELECT to_regclass('schema_migrations')::text AS table_name"
  );
  const schemaMigrationsTableExists =
    tableProbe.rows[0]?.table_name !== null && tableProbe.rows[0]?.table_name !== undefined;

  if (!schemaMigrationsTableExists) {
    return {
      migrationsDir,
      schemaMigrationsTableExists: false,
      expectedVersions,
      appliedVersions: [],
      missingVersions: expectedVersions,
      missingRequiredOnDisk,
      unknownAppliedVersions: [],
      checksumMismatches: [],
      upToDate: false
    };
  }

  const appliedRes = await db.query<AppliedMigrationRow>(
    "SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version ASC"
  );

  const appliedByVersion = new Map<string, string>();
  const appliedVersions: string[] = [];
  for (const row of appliedRes.rows) {
    appliedByVersion.set(row.version, row.checksum_sha256);
    appliedVersions.push(row.version);
  }

  const missingVersions: string[] = [];
  const checksumMismatches: MigrationChecksumMismatch[] = [];
  for (const expectedVersion of expectedVersions) {
    const storedChecksum = appliedByVersion.get(expectedVersion);
    if (storedChecksum === undefined) {
      missingVersions.push(expectedVersion);
      continue;
    }
    const descriptor = discoveredByVersion.get(expectedVersion);
    if (descriptor !== undefined && storedChecksum !== descriptor.checksumSha256) {
      checksumMismatches.push({
        version: expectedVersion,
        storedChecksumSha256: storedChecksum,
        expectedChecksumSha256: descriptor.checksumSha256
      });
    }
  }

  const unknownAppliedVersions = appliedVersions.filter((version) => !discoveredByVersion.has(version));

  return {
    migrationsDir,
    schemaMigrationsTableExists: true,
    expectedVersions,
    appliedVersions,
    missingVersions,
    missingRequiredOnDisk,
    unknownAppliedVersions,
    checksumMismatches,
    upToDate:
      missingVersions.length === 0 &&
      missingRequiredOnDisk.length === 0 &&
      unknownAppliedVersions.length === 0 &&
      checksumMismatches.length === 0
  };
}
