export type ArtifactStoreErrorCode =
  | "ART_INVALID_INPUT"
  | "ART_UNSUPPORTED_TYPE"
  | "ART_FORBIDDEN_SECRET_MATERIAL"
  | "ART_PATH_ESCAPE"
  | "ART_SYMLINK_FORBIDDEN"
  | "ART_SOURCE_MISSING"
  | "ART_HASH_MISMATCH"
  | "ART_COLLISION_DETECTED"
  | "ART_IO_FAILED";

export class ArtifactStoreError extends Error {
  public readonly code: ArtifactStoreErrorCode;

  public constructor(code: ArtifactStoreErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "ArtifactStoreError";
    this.code = code;
  }
}
