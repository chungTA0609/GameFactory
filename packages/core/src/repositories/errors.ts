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
  readonly errors?: unknown;
}

const NETWORK_CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "EPIPE",
  "57P03"
]);

function extractErrorCodeAndMessage(error: unknown): {
  readonly pgCode?: string;
  readonly constraint?: string;
  readonly rawMessage: string;
} {
  const pgErr = (typeof error === "object" && error !== null ? error : {}) as PgErrorShape;
  let pgCode = typeof pgErr.code === "string" && pgErr.code.length > 0 ? pgErr.code : undefined;
  const constraint =
    typeof pgErr.constraint === "string" && pgErr.constraint.length > 0
      ? pgErr.constraint
      : undefined;
  let rawMessage =
    typeof pgErr.message === "string" && pgErr.message.trim().length > 0
      ? pgErr.message
      : "";

  // Node.js 20/22 pg sockets may throw AggregateError (e.g., localhost ::1 + 127.0.0.1 ECONNREFUSED)
  // with an empty top-level message and error codes on inner errors.
  if (Array.isArray(pgErr.errors) && pgErr.errors.length > 0) {
    const innerMessages: string[] = [];
    for (const inner of pgErr.errors) {
      if (typeof inner === "object" && inner !== null) {
        const innerObj = inner as PgErrorShape;
        if (pgCode === undefined && typeof innerObj.code === "string" && innerObj.code.length > 0) {
          pgCode = innerObj.code;
        }
        if (typeof innerObj.message === "string" && innerObj.message.trim().length > 0) {
          innerMessages.push(innerObj.message.trim());
        }
      }
    }
    if (rawMessage.length === 0 && innerMessages.length > 0) {
      rawMessage = innerMessages.join("; ");
    }
  }

  return {
    ...(pgCode !== undefined ? { pgCode } : {}),
    ...(constraint !== undefined ? { constraint } : {}),
    rawMessage: rawMessage.length > 0 ? rawMessage : "Unexpected PostgreSQL error"
  };
}

export function mapPostgresError(
  error: unknown,
  context: string,
  knownSecrets?: readonly (RedactedSecret | string)[]
): RepositoryError {
  if (error instanceof RepositoryError) {
    return error;
  }

  const { pgCode, constraint, rawMessage } = extractErrorCodeAndMessage(error);

  const opts = {
    ...(pgCode !== undefined ? { pgCode } : {}),
    ...(constraint !== undefined ? { constraint } : {}),
    ...(knownSecrets !== undefined ? { knownSecrets } : {})
  };

  if (pgCode === "23505") {
    if (
      constraint === "uq_resource_leases_one_active_per_resource" ||
      constraint === "uq_resource_leases_one_holding_per_resource" ||
      constraint === "uq_resource_leases_one_holding_per_project_slot" ||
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

  if (
    pgCode !== undefined &&
    (pgCode.startsWith("08") || NETWORK_CONNECTION_ERROR_CODES.has(pgCode))
  ) {
    return new RepositoryError(
      "DB_CONNECTION_FAILED",
      `${context}: PostgreSQL connection failure (${pgCode}): ${rawMessage}`,
      opts
    );
  }

  return new RepositoryError("DB_TRANSACTION_FAILED", `${context}: ${rawMessage}`, opts);
}
