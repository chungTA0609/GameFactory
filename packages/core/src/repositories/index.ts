import { ArtifactsReleaseRepository } from "./artifacts-release.js";
import { ProjectFeatureRepository } from "./projects.js";
import { SourceBaselineRepository } from "./source-baselines.js";
import { SpecRevisionRepository } from "./spec-revisions.js";
import { TaskPersistenceRepository } from "./tasks.js";
import { AuditUsageLeaseRepository } from "./telemetry-leases.js";
import type { TransactionalDatabase } from "./types.js";

export {
  mapPostgresError,
  RepositoryError,
  type RepositoryErrorCode
} from "./errors.js";

export {
  createPostgresDatabaseFromConfig,
  FACTORY_SCHEMA_TABLE_NAMES,
  inspectDatabaseRolePosture,
  PostgresDatabase,
  resolveDatabaseProfileConnectionInfo,
  type CreatePostgresDatabaseOptions,
  type DatabaseProfileResolution,
  type DatabaseRolePostureReport
} from "./database.js";

export {
  CANONICAL_LOCK_TIERS,
  DEFAULT_DB_LOCK_TIMEOUT_MS,
  executeWithBoundedDbLockRetry,
  extractPostgresSqlState,
  isRetryableDbLockError,
  lockFeatureGovernanceRowsForShare,
  MAX_DB_LOCK_RETRIES,
  normalizeLockTimeoutMs,
  normalizeMaxDbLockRetries,
  RETRYABLE_DB_LOCK_SQLSTATES,
  runEmergencyBaselineQuarantineTransaction,
  runPureDbTransaction,
  runReadOnlySnapshotOrFallback,
  type BoundedDbRetryEvent,
  type BoundedDbRetryOptions,
  type CanonicalLockTierName,
  type EmergencyBaselineQuarantineTxContext,
  type EmergencyBaselineQuarantineTxParams,
  type RetryableDbLockSqlState,
  type Tier4bSourceBaselineLockContext,
  type Tier4bSourceBaselineLockHook
} from "./lock-order.js";

export {
  applyMigrations,
  discoverMigrations,
  inspectMigrationStatus,
  resolveDefaultMigrationsDir,
  type ApplyMigrationsResult,
  type MigrationChecksumMismatch,
  type MigrationDescriptor,
  type MigrationInspectionResult
} from "./migrations.js";

export { ProjectFeatureRepository } from "./projects.js";

export {
  canonicalSpecJson,
  computeSpecArtifactDigests,
  computeSpecSnapshotHash,
  sha256NormalizedSpecText,
  SpecRevisionRepository,
  type ComputedSpecArtifactDigests
} from "./spec-revisions.js";

export { TaskPersistenceRepository } from "./tasks.js";

export { AuditUsageLeaseRepository } from "./telemetry-leases.js";
export { ArtifactsReleaseRepository } from "./artifacts-release.js";
export {
  isMissingBaselineSchemaError,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  SOURCE_BASELINE_VERIFICATION_METHODS,
  SourceBaselineRepository,
  SPEC_REVISION_SOURCE_BASELINES_TABLE,
  type BaselineQuarantineEventRecord,
  type MissingSourceBaselineRevisionSummary,
  type QuarantineSourceBaselineInput,
  type QuarantineSourceBaselineResult,
  type RecordRejectedBaselineProposalInput,
  type RecordRejectedBaselineProposalResult,
  type RecordVerifiedSourceBaselineInput,
  type RecordVerifiedSourceBaselineResult,
  type RejectedBaselineProposalRecord,
  type SourceBaselineVerificationMethod,
  type SpecRevisionApprovalStatusSummary,
  type VerifiedSourceBaselineRecord
} from "./source-baselines.js";

export type {
  AcquireLeaseInput,
  AppendAuditEventInput,
  AttemptKind,
  AuditEventRecord,
  CompleteLeaseRecoveryInput,
  CostCategory,
  CreateFeatureInput,
  CreateProjectInput,
  CreateSpecRevisionInput,
  CreateTaskAttemptInput,
  CreateTaskRunInput,
  FeatureRecord,
  FeatureStatus,
  ImportFeatureSpecRevisionInput,
  ImportFeatureSpecRevisionResult,
  LeaseResourceType,
  LeaseStatus,
  ProjectRecord,
  ReadOnlySnapshotOptions,
  RecordReviewActionInput,
  RecordReworkReviewAndAttemptInput,
  RecordSpecApprovalInput,
  RecordToolUsageInput,
  RenewLeaseInput,
  ResourceLeaseRecord,
  ReviewActionRecord,
  ReviewDecision,
  ReworkPersistenceResult,
  SpecApprovalDecision,
  SpecApprovalRecord,
  SpecRevisionRecord,
  SqlExecutor,
  SqlQueryResult,
  StaticCheckStatus,
  TaskAttemptRecord,
  TaskDependencyRecord,
  TaskRecord,
  TaskRunRecord,
  TaskRunStatus,
  TaskState,
  ToolExecutionStatus,
  ToolUsageRecord,
  TransactionalDatabase,
  TransactionExecutionOptions,
  VerifyLeaseInput
} from "./types.js";

export interface FactoryRepositories {
  readonly projects: ProjectFeatureRepository;
  readonly specRevisions: SpecRevisionRepository;
  readonly sourceBaselines: SourceBaselineRepository;
  readonly tasks: TaskPersistenceRepository;
  readonly telemetryLeases: AuditUsageLeaseRepository;
  readonly artifactsRelease: ArtifactsReleaseRepository;
}

export function createFactoryRepositories(db: TransactionalDatabase): FactoryRepositories {
  return {
    projects: new ProjectFeatureRepository(db),
    specRevisions: new SpecRevisionRepository(db),
    sourceBaselines: new SourceBaselineRepository(db),
    tasks: new TaskPersistenceRepository(db),
    telemetryLeases: new AuditUsageLeaseRepository(db),
    artifactsRelease: new ArtifactsReleaseRepository(db)
  };
}
