export type MultiProjectErrorCode =
  | "MP_INVALID_CONFIG"
  | "MP_DUPLICATE_PROJECT_ID"
  | "MP_DUPLICATE_PROJECT_KEY"
  | "MP_PROJECT_NOT_FOUND"
  | "MP_INVALID_SLOT_COUNT"
  | "MP_CONCURRENCY_EXCEEDS_SLOTS"
  | "MP_SHARED_WORKTREE_FORBIDDEN"
  | "MP_SHARED_UNITY_LIBRARY_FORBIDDEN"
  | "MP_OVERLAPPING_PATH_FORBIDDEN"
  | "MP_SYMLINK_ESCAPE_FORBIDDEN"
  | "MP_CROSS_PROJECT_ACCESS_DENIED"
  | "MP_UNSUPPORTED_ENGINE";

export class MultiProjectError extends Error {
  public readonly code: MultiProjectErrorCode;
  public readonly details: Readonly<Record<string, unknown>>;

  public constructor(
    code: MultiProjectErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {}
  ) {
    super(message);
    this.name = "MultiProjectError";
    this.code = code;
    this.details = details;
  }
}
