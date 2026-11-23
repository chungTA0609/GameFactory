export type SchedulerErrorCode =
  | "SCH_INVALID_CONCURRENCY"
  | "SCH_SPEC_NOT_APPROVED"
  | "SCH_TASKS_CONTRACT_INVALID"
  | "SCH_DAG_INCONSISTENT"
  | "SCH_SLOT_CONFLICT"
  | "SCH_SLOT_RECOVERY_BLOCKED"
  | "SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT"
  | "SCH_STALE_LEASE_FENCING"
  | "SCH_LEASE_EXPIRED"
  | "SCH_UNSAFE_RECOVERY"
  | "SCH_UNAUTHORIZED_OPERATOR"
  | "SCH_INVALID_INPUT"
  | "SCH_ENTITY_NOT_FOUND";

export interface SchedulerErrorDetails {
  readonly projectId?: string;
  readonly featureRecordId?: string;
  readonly specRevisionId?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly leaseId?: string;
  readonly slotId?: string;
  readonly fencingToken?: number;
}

export class SchedulerError extends Error {
  public readonly code: SchedulerErrorCode;
  public readonly details: SchedulerErrorDetails;

  public constructor(
    code: SchedulerErrorCode,
    message: string,
    details: SchedulerErrorDetails = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "SchedulerError";
    this.code = code;
    this.details = details;
  }
}
