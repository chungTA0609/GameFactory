import { redactSecretsFromText, type RedactedSecret } from "../config/secrets.js";

export type RepositoryErrorCode =
  | "DB_CONFIG_INVALID"
  | "DB_CONNECTION_FAILED"
  | "DB_MIGRATION_DIR_NOT_FOUND"
  | "DB_MIGRATION_CHECKSUM_MISMATCH"
  | "DB_MIGRATION_FAILED"
  | "DB_TRANSACTION_FAILED"
  | "DB_NOT_FOUND"
  | "DB_DUPLICATE_CONFLICT"
  | "DB_CONSTRAINT_VIOLATION"
  | "DB_IMMUTABLE_RECORD"
  | "DB_INVALID_INPUT"
  | "DB_LEASE_CONFLICT";

export class RepositoryError extends Error {
  public readonly code: RepositoryErrorCode;
  public readonly pgCode?: string;
  public readonly constraint?: string;

  public constructor(
    code: RepositoryErrorCode,
    message: string,
    options?: {
      readonly pgCode?: string;
      readonly constraint?: string;
      readonly knownSecrets?: readonly (RedactedSecret | string)[];
    }
  ) {
    super(redactSecretsFromText(message, options?.knownSecrets));
    this.name = "RepositoryError";
    this.code = code;
    if (options?.pgCode !== undefined) {
      this.pgCode = options.pgCode;
    }
    if (options?.constraint !== undefined) {
      this.constraint = options.constraint;
    }
  }
}

interface PgErrorShape {
  readonly code?: unknown;
  readonly constraint?: unknown;
  readonly message?: unknown;
}

export function mapPostgresError(
  error: unknown,
  context: string,
  knownSecrets?: readonly (RedactedSecret | string)[]
): RepositoryError {
  if (error instanceof RepositoryError) {
    return error;
  }

  const pgErr = (typeof error === "object" && error !== null ? error : {}) as PgErrorShape;
  const pgCode = typeof pgErr.code === "string" ? pgErr.code : undefined;
  const constraint = typeof pgErr.constraint === "string" ? pgErr.constraint : undefined;
  const rawMessage =
    typeof pgErr.message === "string" ? pgErr.message : "Unexpected PostgreSQL error";

  const opts = {
    ...(pgCode !== undefined ? { pgCode } : {}),
    ...(constraint !== undefined ? { constraint } : {}),
    ...(knownSecrets !== undefined ? { knownSecrets } : {})
  };

  if (pgCode === "23505") {
    if (
      constraint === "uq_resource_leases_one_active_per_resource" ||
      constraint === "uq_resource_leases_one_holding_per_resource" ||
      constraint === "uq_resource_leases_monotonic_fencing"
    ) {
      return new RepositoryError(
        "DB_LEASE_CONFLICT",
        `${context}: active or recovery-blocked lease already held for requested resource.`,
        opts
      );
    }
    return new RepositoryError(
      "DB_DUPLICATE_CONFLICT",
      `${context}: unique constraint violation${constraint ? ` (${constraint})` : ""}.`,
      opts
    );
  }

  if (pgCode === "55000" && rawMessage.toLowerCase().includes("immutable/append-only")) {
    return new RepositoryError(
      "DB_IMMUTABLE_RECORD",
      `${context}: attempted mutation of immutable/append-only record.`,
      opts
    );
  }

  if (pgCode === "23503" || pgCode === "23514" || pgCode === "23502" || pgCode === "22P02") {
    return new RepositoryError(
      "DB_CONSTRAINT_VIOLATION",
      `${context}: database constraint violation${constraint ? ` (${constraint})` : ""}: ${rawMessage}`,
      opts
    );
  }

  if (pgCode !== undefined && pgCode.startsWith("08")) {
    return new RepositoryError(
      "DB_CONNECTION_FAILED",
      `${context}: PostgreSQL connection failure (${pgCode}).`,
      opts
    );
  }

  return new RepositoryError("DB_TRANSACTION_FAILED", `${context}: ${rawMessage}`, opts);
}
