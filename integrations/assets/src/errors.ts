import type { UnityVerificationStatus } from "@game-factory/contracts";

export type AssetPipelineErrorCode =
  | "ASSET_CONFIG_INVALID"
  | "ASSET_MANIFEST_INVALID"
  | "ASSET_SPEC_NOT_APPROVED"
  | "ASSET_REVISION_MISMATCH"
  | "ASSET_DEPENDENCY_MISSING"
  | "ASSET_SOURCE_MISSING"
  | "ASSET_SOURCE_UNSUPPORTED"
  | "ASSET_ARCHIVE_UNSUPPORTED"
  | "ASSET_LICENSE_METADATA_MISSING"
  | "ASSET_CONTENT_INVALID"
  | "ASSET_SIZE_EXCEEDED"
  | "ASSET_HASH_MISMATCH"
  | "ASSET_CACHE_CORRUPT"
  | "ASSET_CACHE_LOCK_TIMEOUT"
  | "ASSET_PATH_OUT_OF_SCOPE"
  | "ASSET_COLLISION"
  | "ASSET_DOWNLOAD_FAILED"
  | "ASSET_SSRF_BLOCKED"
  | "ASSET_PROVIDER_UNAVAILABLE"
  | "ASSET_RATE_LIMITED"
  | "ASSET_STAGING_FAILED"
  | "ASSET_IMPORT_BLOCKED"
  | "ASSET_UNITY_IMPORT_FAILED"
  | "ASSET_PREFAB_BUILD_FAILED"
  | "ASSET_LEASE_LOST";

export interface AssetPipelineErrorDetails {
  readonly assetId?: string;
  readonly targetPath?: string;
  readonly sourceUri?: string;
  readonly provider?: string;
  readonly expectedSha256?: string;
  readonly actualSha256?: string;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly collidingPaths?: readonly string[];
}

export class AssetPipelineError extends Error {
  public readonly code: AssetPipelineErrorCode;
  public readonly status: UnityVerificationStatus;
  public readonly retryable: boolean;
  public readonly details: AssetPipelineErrorDetails;

  public constructor(
    code: AssetPipelineErrorCode,
    status: UnityVerificationStatus,
    message: string,
    options: {
      readonly retryable?: boolean;
      readonly details?: AssetPipelineErrorDetails;
    } = {}
  ) {
    super(message);
    this.name = "AssetPipelineError";
    this.code = code;
    this.status = status;
    this.retryable = options.retryable === true;
    this.details = options.details ?? {};
  }
}
