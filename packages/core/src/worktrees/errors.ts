export type WorktreeErrorCode =
  | "WT_INVALID_SLOT"
  | "WT_NOT_ISOLATED_WORKTREE"
  | "WT_DIRTY_WORKING_TREE"
  | "WT_UNITY_PROCESS_ACTIVE"
  | "WT_UNITY_PROBE_UNCERTAIN"
  | "WT_ACTIVE_LEASE_BLOCKS_OP"
  | "WT_OWNERSHIP_UNCERTAIN"
  | "WT_STALE_LEASE_FENCING"
  | "WT_INVALID_BRANCH_NAME"
  | "WT_BEFORE_REF_MISSING"
  | "WT_ROLLBACK_PRECONDITION_FAILED"
  | "WT_STATIC_CHECK_REQUIRED"
  | "WT_DUPLICATE_COMMIT"
  | "WT_COMMIT_PERSISTENCE_FAILED"
  | "WT_EXCLUDED_CACHE_PATH"
  | "WT_GUARDRAIL_REJECTED"
  | "WT_MERGE_APPROVAL_REQUIRED"
  | "WT_MERGE_CONFLICT_BLOCKED"
  | "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO"
  | "WT_BOOTSTRAP_BRANCH_DIVERGED"
  | "WT_GIT_PROCESS_ACTIVE"
  | "WT_GIT_PROBE_UNCERTAIN"
  | "WT_HANDOFF_FAILED"
  | "WT_RECOVERY_DIR_INSIDE_WORKTREE"
  | "WT_RECOVERY_EVIDENCE_FAILED"
  | "WT_ROLLBACK_SCOPE_VIOLATION"
  | "WT_ROLLBACK_PROVENANCE_UNCERTAIN"
  | "WT_ROLLBACK_INVENTORY_DRIFT"
  | "WT_RESTORE_CONFLICT"
  | "WT_GIT_PROCESS_TIMEOUT"
  | "WT_GIT_PROCESS_UNCERTAIN"
  | "WT_GIT_COMMAND_FAILED"
  | "WT_INVALID_INPUT";

export interface WorktreeErrorDetails {
  readonly slotId?: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly beforeTaskRef?: string;
  readonly commitSha?: string;
  readonly exitCode?: number | null;
  readonly conflictedFiles?: readonly string[];
  readonly blockedPaths?: readonly string[];
}

export class WorktreeError extends Error {
  public readonly code: WorktreeErrorCode;
  public readonly details: WorktreeErrorDetails;

  public constructor(
    code: WorktreeErrorCode,
    message: string,
    details: WorktreeErrorDetails = {}
  ) {
    super(`[${code}] ${message}`);
    this.name = "WorktreeError";
    this.code = code;
    this.details = details;
  }
}
