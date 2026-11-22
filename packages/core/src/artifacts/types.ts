export const PRODUCT_ARTIFACT_TYPES = [
  "apk",
  "aab",
  "ipa",
  "source_ref",
  "asset_ref",
  "unity_scene",
  "unity_prefab"
] as const;

export type ProductArtifactType = (typeof PRODUCT_ARTIFACT_TYPES)[number];

export type ArtifactSigningStatus = "unsigned" | "debug_internal" | "production_signed";

export type ArtifactStorageBackend = "local_fs" | "object_storage";

export type PersistedBuildStatus =
  | "PASS"
  | "FAIL"
  | "BLOCKED"
  | "NOT_VERIFIED"
  | "DEFERRED_PLATFORM_UNAVAILABLE";

export interface BuildRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly gitCommitSha: string | null;
  readonly buildTarget: "android" | "ios";
  readonly outputFormat: "apk" | "aab" | "xcode_project" | "ipa";
  readonly unityVersion: string | null;
  readonly buildConfiguration: string;
  readonly buildStatus: PersistedBuildStatus;
  readonly signingStatus: ArtifactSigningStatus;
  readonly summary: string;
  readonly errorSlice: string | null;
  readonly durationMs: number | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface ProductArtifactRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  readonly buildRecordId: string | null;
  readonly gitCommitSha: string | null;
  readonly artifactType: ProductArtifactType;
  readonly storageBackend: ArtifactStorageBackend;
  readonly storageRef: string;
  readonly fileName: string;
  readonly byteLength: number | null;
  readonly sha256: string;
  readonly buildTarget: "android" | "ios" | null;
  readonly unityVersion: string | null;
  readonly buildConfiguration: string | null;
  readonly signingStatus: ArtifactSigningStatus;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface StoreLocalArtifactInput {
  readonly projectKey: string;
  readonly featureId: string;
  readonly artifactType: ProductArtifactType;
  readonly sourceFilePath: string;
  readonly preferredFileName?: string;
  readonly expectedSha256?: string;
}

export interface StoredArtifactDescriptor {
  readonly storageBackend: ArtifactStorageBackend;
  readonly storageRef: string;
  readonly absolutePath: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly deduplicated: boolean;
}

export interface VerifyArtifactIntegrityResult {
  readonly valid: boolean;
  readonly exists: boolean;
  readonly actualSha256: string | null;
  readonly actualByteLength: number | null;
  readonly reason: string;
}

export interface ResolveStoredArtifactPathOptions {
  readonly expectedProjectKey?: string;
  readonly expectedFeatureId?: string;
  readonly expectedArtifactType?: ProductArtifactType;
  readonly requireExists?: boolean;
}

export interface ResolvedStoredArtifactResult {
  readonly storageRef: string;
  readonly absolutePath: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface ResolveSignedOutputPathInput {
  readonly projectKey: string;
  readonly featureId: string;
  readonly sourceArtifactId: string;
  readonly format: "apk" | "aab";
  readonly allowExisting?: boolean;
}

export interface ArtifactRetentionPolicy {
  /** Maximum non-release internal artifacts to retain per (project, feature, artifactType). */
  readonly maxInternalArtifactsPerGroup: number;
  /** Optional age ceiling in days for unapproved internal build artifacts. */
  readonly maxInternalAgeDays?: number;
  /** Protected storage refs (e.g., release-approved or signed candidates) that MUST NEVER be pruned. */
  readonly protectedStorageRefs?: ReadonlySet<string>;
}

export interface ArtifactRetentionCleanupResult {
  readonly scannedCount: number;
  readonly retainedCount: number;
  readonly prunedStorageRefs: readonly string[];
  readonly protectedCount: number;
}

/**
 * Storage abstraction implemented locally for MVP (`LocalContentAddressedArtifactStore`)
 * and structured cleanly for future object storage (S3/GCS/R2) without changing Control Plane callers.
 */
export interface ArtifactStoragePort {
  readonly backend: ArtifactStorageBackend;
  storeArtifactFile(input: StoreLocalArtifactInput): Promise<StoredArtifactDescriptor>;
  verifyArtifactIntegrity(
    storageRef: string,
    expectedSha256: string
  ): Promise<VerifyArtifactIntegrityResult>;
}
