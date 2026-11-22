import { randomUUID } from "node:crypto";
import type {
  ArtifactSigningStatus,
  ArtifactStorageBackend,
  BuildRecord,
  PersistedBuildStatus,
  ProductArtifactRecord,
  ProductArtifactType
} from "../artifacts/types.js";
import type {
  IdentityAssuranceLevel,
  PublishApprovalRecord,
  ReleaseApprovalDecision,
  ReleaseApprovalRecord,
  SigningEventRecord,
  SigningToolKind,
  StorePublishTarget
} from "../release/types.js";
import { RepositoryError } from "./errors.js";
import type { SqlExecutor, TransactionalDatabase } from "./types.js";

interface BuildRecordRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly git_commit_sha: string | null;
  readonly build_target: "android" | "ios";
  readonly output_format: "apk" | "aab" | "xcode_project" | "ipa";
  readonly unity_version: string | null;
  readonly build_configuration: string;
  readonly build_status: PersistedBuildStatus;
  readonly signing_status: ArtifactSigningStatus;
  readonly summary: string;
  readonly error_slice: string | null;
  readonly duration_ms: number | null;
  readonly created_by: string;
  readonly created_at: Date | string;
}

interface ProductArtifactRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly build_record_id: string | null;
  readonly git_commit_sha: string | null;
  readonly artifact_type: ProductArtifactType;
  readonly storage_backend: ArtifactStorageBackend;
  readonly storage_ref: string;
  readonly file_name: string;
  readonly byte_length: string | number | null;
  readonly sha256: string;
  readonly build_target: "android" | "ios" | null;
  readonly unity_version: string | null;
  readonly build_configuration: string | null;
  readonly signing_status: ArtifactSigningStatus;
  readonly metadata_json: Readonly<Record<string, unknown>>;
  readonly created_by: string;
  readonly created_at: Date | string;
}

interface ReleaseApprovalRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
  readonly artifact_id: string;
  readonly artifact_sha256: string;
  readonly release_channel: string;
  readonly decision: ReleaseApprovalDecision;
  readonly actor: string;
  readonly identity_assurance_level: IdentityAssuranceLevel;
  readonly note: string | null;
  readonly idempotency_key: string;
  readonly decided_at: Date | string;
}

interface SigningEventRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly release_approval_id: string | null;
  readonly source_artifact_id: string;
  readonly source_artifact_sha256: string;
  readonly signed_artifact_id: string | null;
  readonly signed_artifact_sha256: string | null;
  readonly release_channel: string;
  readonly signing_tool: SigningToolKind;
  readonly status: "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";
  readonly actor: string;
  readonly summary: string;
  readonly created_at: Date | string;
}

interface PublishApprovalRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly release_approval_id: string;
  readonly signed_artifact_id: string;
  readonly signed_artifact_sha256: string;
  readonly store_target: StorePublishTarget;
  readonly release_channel: string;
  readonly decision: ReleaseApprovalDecision;
  readonly actor: string;
  readonly identity_assurance_level: IdentityAssuranceLevel;
  readonly note: string | null;
  readonly idempotency_key: string;
  readonly decided_at: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

const RELEASE_ELIGIBLE_ARTIFACT_TYPES: ReadonlySet<ProductArtifactType> = new Set([
  "apk",
  "aab",
  "ipa"
]);

function mapBuildRow(row: BuildRecordRow): BuildRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    specRevision: row.spec_revision,
    snapshotHash: row.snapshot_hash,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    gitCommitSha: row.git_commit_sha,
    buildTarget: row.build_target,
    outputFormat: row.output_format,
    unityVersion: row.unity_version,
    buildConfiguration: row.build_configuration,
    buildStatus: row.build_status,
    signingStatus: row.signing_status,
    summary: row.summary,
    errorSlice: row.error_slice,
    durationMs: row.duration_ms,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at)
  };
}

function mapArtifactRow(row: ProductArtifactRow): ProductArtifactRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    specRevision: row.spec_revision,
    snapshotHash: row.snapshot_hash,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    buildRecordId: row.build_record_id,
    gitCommitSha: row.git_commit_sha,
    artifactType: row.artifact_type,
    storageBackend: row.storage_backend,
    storageRef: row.storage_ref,
    fileName: row.file_name,
    byteLength: row.byte_length === null ? null : Number(row.byte_length),
    sha256: row.sha256,
    buildTarget: row.build_target,
    unityVersion: row.unity_version,
    buildConfiguration: row.build_configuration,
    signingStatus: row.signing_status,
    metadata: row.metadata_json,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at)
  };
}

function mapReleaseApprovalRow(row: ReleaseApprovalRow): ReleaseApprovalRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    specRevision: row.spec_revision,
    snapshotHash: row.snapshot_hash,
    artifactId: row.artifact_id,
    artifactSha256: row.artifact_sha256,
    releaseChannel: row.release_channel,
    decision: row.decision,
    actor: row.actor,
    identityAssuranceLevel: row.identity_assurance_level,
    note: row.note,
    idempotencyKey: row.idempotency_key,
    decidedAt: toIso(row.decided_at)
  };
}

function mapSigningEventRow(row: SigningEventRow): SigningEventRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    releaseApprovalId: row.release_approval_id,
    sourceArtifactId: row.source_artifact_id,
    sourceArtifactSha256: row.source_artifact_sha256,
    signedArtifactId: row.signed_artifact_id,
    signedArtifactSha256: row.signed_artifact_sha256,
    releaseChannel: row.release_channel,
    signingTool: row.signing_tool,
    status: row.status,
    actor: row.actor,
    summary: row.summary,
    createdAt: toIso(row.created_at)
  };
}

function mapPublishApprovalRow(row: PublishApprovalRow): PublishApprovalRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    releaseApprovalId: row.release_approval_id,
    signedArtifactId: row.signed_artifact_id,
    signedArtifactSha256: row.signed_artifact_sha256,
    storeTarget: row.store_target,
    releaseChannel: row.release_channel,
    decision: row.decision,
    actor: row.actor,
    identityAssuranceLevel: row.identity_assurance_level,
    note: row.note,
    idempotencyKey: row.idempotency_key,
    decidedAt: toIso(row.decided_at)
  };
}

/**
 * Authoritative PostgreSQL repository for Phase P2 builds, product artifacts,
 * immutable human release approvals, signing audit trails, and separate publishing approvals
 * (`migrations/0005_artifacts_and_release_gates.sql`).
 */
export class ArtifactsReleaseRepository {
  readonly #db: TransactionalDatabase;

  public constructor(db: TransactionalDatabase) {
    this.#db = db;
  }

  public async recordBuild(
    input: Omit<BuildRecord, "id" | "createdAt"> & { readonly id?: string }
  ): Promise<BuildRecord> {
    const id = input.id ?? randomUUID();
    return this.#db.withTransaction(async (tx) => {
      const res = await tx.query<BuildRecordRow>(
        `
        INSERT INTO build_records (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          task_id, attempt_id, git_commit_sha, build_target, output_format, unity_version,
          build_configuration, build_status, signing_status, summary, error_slice, duration_ms, created_by
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
        RETURNING *
        `,
        [
          id,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.specRevision,
          input.snapshotHash,
          input.taskId,
          input.attemptId,
          input.gitCommitSha,
          input.buildTarget,
          input.outputFormat,
          input.unityVersion,
          input.buildConfiguration,
          input.buildStatus,
          input.signingStatus,
          input.summary,
          input.errorSlice,
          input.durationMs,
          input.createdBy
        ]
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to insert build_records row.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, task_id, attempt_id, event_type, actor, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.taskId,
          input.attemptId,
          "build.recorded",
          input.createdBy,
          JSON.stringify({
            build_id: id,
            build_target: input.buildTarget,
            output_format: input.outputFormat,
            build_status: input.buildStatus,
            signing_status: input.signingStatus
          })
        ]
      );

      return mapBuildRow(row);
    });
  }

  public async listBuildsByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly BuildRecord[]> {
    const res = await executor.query<BuildRecordRow>(
      "SELECT * FROM build_records WHERE feature_record_id = $1 ORDER BY created_at DESC",
      [featureRecordId]
    );
    return res.rows.map(mapBuildRow);
  }

  public async listBuildsByProject(
    projectId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly BuildRecord[]> {
    const res = await executor.query<BuildRecordRow>(
      "SELECT * FROM build_records WHERE project_id = $1 ORDER BY created_at DESC",
      [projectId]
    );
    return res.rows.map(mapBuildRow);
  }

  public async registerProductArtifact(
    input: Omit<ProductArtifactRecord, "id" | "createdAt"> & { readonly id?: string }
  ): Promise<ProductArtifactRecord> {
    const id = input.id ?? randomUUID();
    return this.#db.withTransaction(async (tx) => {
      const res = await tx.query<ProductArtifactRow>(
        `
        INSERT INTO product_artifacts (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          task_id, attempt_id, build_record_id, git_commit_sha, artifact_type, storage_backend,
          storage_ref, file_name, byte_length, sha256, build_target, unity_version,
          build_configuration, signing_status, metadata_json, created_by
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22)
        RETURNING *
        `,
        [
          id,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.specRevision,
          input.snapshotHash,
          input.taskId,
          input.attemptId,
          input.buildRecordId,
          input.gitCommitSha,
          input.artifactType,
          input.storageBackend,
          input.storageRef,
          input.fileName,
          input.byteLength,
          input.sha256,
          input.buildTarget,
          input.unityVersion,
          input.buildConfiguration,
          input.signingStatus,
          JSON.stringify(input.metadata),
          input.createdBy
        ]
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to register product_artifacts row.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, task_id, attempt_id, event_type, actor, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.taskId,
          input.attemptId,
          "artifact.registered",
          input.createdBy,
          JSON.stringify({
            artifact_id: id,
            artifact_type: input.artifactType,
            storage_ref: input.storageRef,
            sha256: input.sha256,
            signing_status: input.signingStatus
          })
        ]
      );

      return mapArtifactRow(row);
    });
  }

  /**
   * Atomically persists a verified PASS build record and its immutable product artifact
   * within a single PostgreSQL transaction, optionally re-verifying an active fenced lease
   * row (`FOR SHARE`) at the database persistence boundary (V2R-001).
   *
   * If lease fencing has lapsed or either insert fails, the entire transaction rolls back
   * so no unverified or stale-lease `build_records` or `product_artifacts` row is committed.
   */
  public async recordVerifiedBuildAndArtifact(input: {
    readonly build: Omit<BuildRecord, "id" | "createdAt"> & { readonly id?: string };
    readonly artifact: Omit<ProductArtifactRecord, "id" | "createdAt" | "buildRecordId"> & {
      readonly id?: string;
    };
    readonly activeLease?: {
      readonly leaseId: string;
      readonly holderId: string;
      readonly fencingToken: number;
      readonly taskId: string;
      readonly attemptId: string;
    };
  }): Promise<{ readonly build: BuildRecord; readonly artifact: ProductArtifactRecord }> {
    const buildId = input.build.id ?? randomUUID();
    const artifactId = input.artifact.id ?? randomUUID();

    return this.#db.withTransaction(async (tx) => {
      if (input.activeLease !== undefined) {
        const leaseRes = await tx.query<{
          readonly id: string;
          readonly status: string;
          readonly holder_id: string | null;
          readonly fencing_token: string | number;
          readonly task_id: string | null;
          readonly attempt_id: string | null;
          readonly is_unexpired: boolean;
        }>(
          `
          SELECT
            id,
            status,
            holder_id,
            fencing_token,
            task_id,
            attempt_id,
            (expires_at IS NOT NULL AND expires_at > NOW()) AS is_unexpired
          FROM resource_leases
          WHERE id = $1
          FOR SHARE
          `,
          [input.activeLease.leaseId]
        );
        const leaseRow = leaseRes.rows[0];
        if (
          leaseRow === undefined ||
          leaseRow.status !== "active" ||
          !leaseRow.is_unexpired ||
          leaseRow.holder_id !== input.activeLease.holderId ||
          Number(leaseRow.fencing_token) !== input.activeLease.fencingToken ||
          leaseRow.task_id !== input.activeLease.taskId ||
          leaseRow.attempt_id !== input.activeLease.attemptId
        ) {
          throw new RepositoryError(
            "DB_LEASE_CONFLICT",
            `Active lease fencing check failed at artifact promotion boundary for lease "${input.activeLease.leaseId}" (fencingToken=${input.activeLease.fencingToken}).`
          );
        }
      }

      const buildRes = await tx.query<BuildRecordRow>(
        `
        INSERT INTO build_records (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          task_id, attempt_id, git_commit_sha, build_target, output_format, unity_version,
          build_configuration, build_status, signing_status, summary, error_slice, duration_ms, created_by
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
        RETURNING *
        `,
        [
          buildId,
          input.build.projectId,
          input.build.featureRecordId,
          input.build.specRevisionId,
          input.build.specRevision,
          input.build.snapshotHash,
          input.build.taskId,
          input.build.attemptId,
          input.build.gitCommitSha,
          input.build.buildTarget,
          input.build.outputFormat,
          input.build.unityVersion,
          input.build.buildConfiguration,
          input.build.buildStatus,
          input.build.signingStatus,
          input.build.summary,
          input.build.errorSlice,
          input.build.durationMs,
          input.build.createdBy
        ]
      );
      const buildRow = buildRes.rows[0];
      if (buildRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to insert build_records row.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, task_id, attempt_id, event_type, actor, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
        `,
        [
          randomUUID(),
          input.build.projectId,
          input.build.featureRecordId,
          input.build.specRevisionId,
          input.build.taskId,
          input.build.attemptId,
          "build.recorded",
          input.build.createdBy,
          JSON.stringify({
            build_id: buildId,
            build_target: input.build.buildTarget,
            output_format: input.build.outputFormat,
            build_status: input.build.buildStatus,
            signing_status: input.build.signingStatus
          })
        ]
      );

      const artRes = await tx.query<ProductArtifactRow>(
        `
        INSERT INTO product_artifacts (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          task_id, attempt_id, build_record_id, git_commit_sha, artifact_type, storage_backend,
          storage_ref, file_name, byte_length, sha256, build_target, unity_version,
          build_configuration, signing_status, metadata_json, created_by
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22)
        RETURNING *
        `,
        [
          artifactId,
          input.artifact.projectId,
          input.artifact.featureRecordId,
          input.artifact.specRevisionId,
          input.artifact.specRevision,
          input.artifact.snapshotHash,
          input.artifact.taskId,
          input.artifact.attemptId,
          buildId,
          input.artifact.gitCommitSha,
          input.artifact.artifactType,
          input.artifact.storageBackend,
          input.artifact.storageRef,
          input.artifact.fileName,
          input.artifact.byteLength,
          input.artifact.sha256,
          input.artifact.buildTarget,
          input.artifact.unityVersion,
          input.artifact.buildConfiguration,
          input.artifact.signingStatus,
          JSON.stringify(input.artifact.metadata),
          input.artifact.createdBy
        ]
      );
      const artRow = artRes.rows[0];
      if (artRow === undefined) {
        throw new RepositoryError(
          "DB_TRANSACTION_FAILED",
          "Failed to register product_artifacts row."
        );
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, task_id, attempt_id, event_type, actor, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
        `,
        [
          randomUUID(),
          input.artifact.projectId,
          input.artifact.featureRecordId,
          input.artifact.specRevisionId,
          input.artifact.taskId,
          input.artifact.attemptId,
          "artifact.registered",
          input.artifact.createdBy,
          JSON.stringify({
            artifact_id: artifactId,
            build_record_id: buildId,
            artifact_type: input.artifact.artifactType,
            storage_ref: input.artifact.storageRef,
            sha256: input.artifact.sha256,
            signing_status: input.artifact.signingStatus
          })
        ]
      );

      return {
        build: mapBuildRow(buildRow),
        artifact: mapArtifactRow(artRow)
      };
    });
  }

  public async getArtifactById(
    artifactId: string,
    executor: SqlExecutor = this.#db
  ): Promise<ProductArtifactRecord | undefined> {
    const res = await executor.query<ProductArtifactRow>(
      "SELECT * FROM product_artifacts WHERE id = $1",
      [artifactId]
    );
    return res.rows[0] !== undefined ? mapArtifactRow(res.rows[0]) : undefined;
  }

  public async listArtifactsByFeature(
    featureRecordId: string,
    artifactType?: ProductArtifactType,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ProductArtifactRecord[]> {
    const res = await executor.query<ProductArtifactRow>(
      `
      SELECT * FROM product_artifacts
      WHERE feature_record_id = $1
        AND ($2::text IS NULL OR artifact_type = $2::text)
      ORDER BY created_at DESC
      `,
      [featureRecordId, artifactType ?? null]
    );
    return res.rows.map(mapArtifactRow);
  }

  public async recordReleaseApproval(
    input: Omit<ReleaseApprovalRecord, "id" | "decidedAt"> & { readonly id?: string }
  ): Promise<ReleaseApprovalRecord> {
    const id = input.id ?? randomUUID();
    return this.#db.withTransaction(async (tx) => {
      const artifactRes = await tx.query<ProductArtifactRow>(
        "SELECT * FROM product_artifacts WHERE id = $1 FOR SHARE",
        [input.artifactId]
      );
      const artifact = artifactRes.rows[0];
      if (artifact === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Cannot record release approval: product artifact "${input.artifactId}" was not found.`
        );
      }
      if (!RELEASE_ELIGIBLE_ARTIFACT_TYPES.has(artifact.artifact_type)) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused release approval: artifact "${input.artifactId}" has non-release artifact_type="${artifact.artifact_type}" (expected apk, aab, or ipa).`
        );
      }
      if (
        artifact.project_id !== input.projectId ||
        artifact.feature_record_id !== input.featureRecordId ||
        artifact.spec_revision_id !== input.specRevisionId ||
        artifact.spec_revision !== input.specRevision ||
        artifact.snapshot_hash !== input.snapshotHash
      ) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused release approval: artifact "${input.artifactId}" ownership/spec revision does not match requested project/feature/revision.`
        );
      }
      if (artifact.sha256 !== input.artifactSha256) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused release approval: artifact_sha256 (${input.artifactSha256}) does not match persisted artifact sha256 (${artifact.sha256}).`
        );
      }

      const res = await tx.query<ReleaseApprovalRow>(
        `
        INSERT INTO release_approvals (
          id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
          artifact_id, artifact_sha256, release_channel, decision, actor, identity_assurance_level,
          note, idempotency_key
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING *
        `,
        [
          id,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.specRevision,
          input.snapshotHash,
          input.artifactId,
          input.artifactSha256,
          input.releaseChannel,
          input.decision,
          input.actor,
          input.identityAssuranceLevel,
          input.note,
          input.idempotencyKey
        ]
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist release_approvals row.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, event_type, actor, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          `release.${input.decision}`,
          input.actor,
          JSON.stringify({
            release_approval_id: id,
            artifact_id: input.artifactId,
            artifact_sha256: input.artifactSha256,
            release_channel: input.releaseChannel,
            identity_assurance_level: input.identityAssuranceLevel
          })
        ]
      );

      return mapReleaseApprovalRow(row);
    });
  }

  public async listReleaseApprovalsByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly ReleaseApprovalRecord[]> {
    const res = await executor.query<ReleaseApprovalRow>(
      "SELECT * FROM release_approvals WHERE feature_record_id = $1 ORDER BY decided_at DESC",
      [featureRecordId]
    );
    return res.rows.map(mapReleaseApprovalRow);
  }

  public async getApprovedReleaseForArtifact(
    artifactId: string,
    releaseChannel: string,
    executor: SqlExecutor = this.#db
  ): Promise<ReleaseApprovalRecord | undefined> {
    const res = await executor.query<ReleaseApprovalRow>(
      `
      SELECT * FROM release_approvals
      WHERE artifact_id = $1 AND release_channel = $2 AND decision = 'approved'
      LIMIT 1
      `,
      [artifactId, releaseChannel]
    );
    return res.rows[0] !== undefined ? mapReleaseApprovalRow(res.rows[0]) : undefined;
  }

  public async recordSigningEvent(
    input: Omit<SigningEventRecord, "id" | "createdAt"> & { readonly id?: string }
  ): Promise<SigningEventRecord> {
    const id = input.id ?? randomUUID();
    return this.#db.withTransaction(async (tx) => {
      const sourceRes = await tx.query<ProductArtifactRow>(
        "SELECT * FROM product_artifacts WHERE id = $1 FOR SHARE",
        [input.sourceArtifactId]
      );
      const sourceArtifact = sourceRes.rows[0];
      if (sourceArtifact === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Cannot record signing event: source artifact "${input.sourceArtifactId}" was not found.`
        );
      }
      if (!RELEASE_ELIGIBLE_ARTIFACT_TYPES.has(sourceArtifact.artifact_type)) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused signing event: source artifact "${input.sourceArtifactId}" has non-release artifact_type="${sourceArtifact.artifact_type}" (expected apk, aab, or ipa).`
        );
      }
      if (
        sourceArtifact.project_id !== input.projectId ||
        sourceArtifact.feature_record_id !== input.featureRecordId ||
        sourceArtifact.spec_revision_id !== input.specRevisionId ||
        sourceArtifact.sha256 !== input.sourceArtifactSha256
      ) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused signing event: source artifact "${input.sourceArtifactId}" ownership or SHA-256 mismatch.`
        );
      }

      if (input.status !== "PASS") {
        if (input.signedArtifactId !== null || input.signedArtifactSha256 !== null) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused non-PASS signing event (status="${input.status}"): signedArtifactId and signedArtifactSha256 must be null.`
          );
        }
      } else {
        if (input.signedArtifactId === null || input.signedArtifactSha256 === null) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            "Refused signing event PASS: signedArtifactId and signedArtifactSha256 are mandatory."
          );
        }
        if (input.signedArtifactId === input.sourceArtifactId) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            "Refused signing event PASS: signedArtifactId must reference a distinct registered signed artifact, not sourceArtifactId in place."
          );
        }
      }

      if (input.signedArtifactId !== null) {
        if (input.signedArtifactSha256 === null) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            "Refused signing event: signedArtifactId requires non-null signedArtifactSha256."
          );
        }
        const signedRes = await tx.query<ProductArtifactRow>(
          "SELECT * FROM product_artifacts WHERE id = $1 FOR SHARE",
          [input.signedArtifactId]
        );
        const signedArtifact = signedRes.rows[0];
        if (signedArtifact === undefined) {
          throw new RepositoryError(
            "DB_NOT_FOUND",
            `Cannot record signing event: signed artifact "${input.signedArtifactId}" was not found.`
          );
        }
        if (
          signedArtifact.project_id !== input.projectId ||
          signedArtifact.feature_record_id !== input.featureRecordId ||
          signedArtifact.spec_revision_id !== input.specRevisionId ||
          signedArtifact.sha256 !== input.signedArtifactSha256
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signing event: signed artifact "${input.signedArtifactId}" ownership or SHA-256 mismatch.`
          );
        }
        if (signedArtifact.signing_status !== "production_signed") {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signing event: signed artifact "${input.signedArtifactId}" has signing_status="${signedArtifact.signing_status}", expected "production_signed".`
          );
        }
        if (signedArtifact.artifact_type !== sourceArtifact.artifact_type) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signing event: signed artifact "${input.signedArtifactId}" artifact_type="${signedArtifact.artifact_type}" does not match source artifact_type="${sourceArtifact.artifact_type}".`
          );
        }
      }

      if (input.releaseApprovalId !== null) {
        const approvalRes = await tx.query<ReleaseApprovalRow>(
          "SELECT * FROM release_approvals WHERE id = $1 FOR SHARE",
          [input.releaseApprovalId]
        );
        const approval = approvalRes.rows[0];
        if (approval === undefined) {
          throw new RepositoryError(
            "DB_NOT_FOUND",
            `Cannot record signing event: release approval "${input.releaseApprovalId}" was not found.`
          );
        }
        if (
          approval.project_id !== input.projectId ||
          approval.feature_record_id !== input.featureRecordId ||
          approval.spec_revision_id !== input.specRevisionId ||
          approval.artifact_id !== input.sourceArtifactId ||
          approval.release_channel !== input.releaseChannel
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signing event: release approval "${input.releaseApprovalId}" does not match source artifact, ownership, or release channel.`
          );
        }
        if (input.status === "PASS" && approval.decision !== "approved") {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signing event PASS: release approval "${input.releaseApprovalId}" has decision="${approval.decision}", not "approved".`
          );
        }
      } else if (input.status === "PASS") {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          "Refused signing event PASS: an approved release_approval_id is mandatory."
        );
      }

      const res = await tx.query<SigningEventRow>(
        `
        INSERT INTO signing_events (
          id, project_id, feature_record_id, spec_revision_id, release_approval_id,
          source_artifact_id, source_artifact_sha256, signed_artifact_id, signed_artifact_sha256,
          release_channel, signing_tool, status, actor, summary
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING *
        `,
        [
          id,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.releaseApprovalId,
          input.sourceArtifactId,
          input.sourceArtifactSha256,
          input.signedArtifactId,
          input.signedArtifactSha256,
          input.releaseChannel,
          input.signingTool,
          input.status,
          input.actor,
          input.summary
        ]
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist signing_events row.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, event_type, actor, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          `signing.${input.status.toLowerCase()}`,
          input.actor,
          JSON.stringify({
            signing_event_id: id,
            release_approval_id: input.releaseApprovalId,
            source_artifact_id: input.sourceArtifactId,
            signed_artifact_id: input.signedArtifactId,
            signing_tool: input.signingTool,
            release_channel: input.releaseChannel
          })
        ]
      );

      return mapSigningEventRow(row);
    });
  }

  public async listSigningEventsByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly SigningEventRecord[]> {
    const res = await executor.query<SigningEventRow>(
      "SELECT * FROM signing_events WHERE feature_record_id = $1 ORDER BY created_at DESC",
      [featureRecordId]
    );
    return res.rows.map(mapSigningEventRow);
  }

  public async recordPublishApproval(
    input: Omit<PublishApprovalRecord, "id" | "decidedAt"> & { readonly id?: string }
  ): Promise<PublishApprovalRecord> {
    const id = input.id ?? randomUUID();
    return this.#db.withTransaction(async (tx) => {
      const releaseRes = await tx.query<ReleaseApprovalRow>(
        "SELECT * FROM release_approvals WHERE id = $1 FOR SHARE",
        [input.releaseApprovalId]
      );
      const releaseApproval = releaseRes.rows[0];
      if (releaseApproval === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Cannot record publish approval: release approval "${input.releaseApprovalId}" was not found.`
        );
      }
      if (
        releaseApproval.project_id !== input.projectId ||
        releaseApproval.feature_record_id !== input.featureRecordId ||
        releaseApproval.spec_revision_id !== input.specRevisionId ||
        releaseApproval.release_channel !== input.releaseChannel
      ) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused publish approval: release approval "${input.releaseApprovalId}" ownership or release channel mismatch.`
        );
      }
      if (releaseApproval.decision !== "approved") {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused publish approval: release approval "${input.releaseApprovalId}" has decision="${releaseApproval.decision}", expected "approved".`
        );
      }

      const signedRes = await tx.query<ProductArtifactRow>(
        "SELECT * FROM product_artifacts WHERE id = $1 FOR SHARE",
        [input.signedArtifactId]
      );
      const signedArtifact = signedRes.rows[0];
      if (signedArtifact === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Cannot record publish approval: signed artifact "${input.signedArtifactId}" was not found.`
        );
      }
      if (
        signedArtifact.project_id !== input.projectId ||
        signedArtifact.feature_record_id !== input.featureRecordId ||
        signedArtifact.spec_revision_id !== input.specRevisionId ||
        signedArtifact.sha256 !== input.signedArtifactSha256
      ) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused publish approval: signed artifact "${input.signedArtifactId}" ownership or SHA-256 mismatch.`
        );
      }
      if (signedArtifact.signing_status !== "production_signed") {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused publish approval: artifact "${input.signedArtifactId}" has signing_status="${signedArtifact.signing_status}", expected "production_signed".`
        );
      }

      const signingChainRes = await tx.query<{ id: string }>(
        `
        SELECT id
        FROM signing_events
        WHERE status = 'PASS'
          AND project_id = $1
          AND feature_record_id = $2
          AND spec_revision_id = $3
          AND release_approval_id = $4
          AND source_artifact_id = $5
          AND signed_artifact_id = $6
          AND signed_artifact_sha256 = $7
          AND release_channel = $8
        LIMIT 1
        FOR SHARE
        `,
        [
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.releaseApprovalId,
          releaseApproval.artifact_id,
          input.signedArtifactId,
          input.signedArtifactSha256,
          input.releaseChannel
        ]
      );
      if (signingChainRes.rows.length === 0) {
        throw new RepositoryError(
          "DB_CONSTRAINT_VIOLATION",
          `Refused publish approval: no authoritative PASS signing_events record links release_approval_id="${input.releaseApprovalId}", source_artifact_id="${releaseApproval.artifact_id}", signed_artifact_id="${input.signedArtifactId}", and release_channel="${input.releaseChannel}".`
        );
      }

      const res = await tx.query<PublishApprovalRow>(
        `
        INSERT INTO publish_approvals (
          id, project_id, feature_record_id, spec_revision_id, release_approval_id,
          signed_artifact_id, signed_artifact_sha256, store_target, release_channel,
          decision, actor, identity_assurance_level, note, idempotency_key
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING *
        `,
        [
          id,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          input.releaseApprovalId,
          input.signedArtifactId,
          input.signedArtifactSha256,
          input.storeTarget,
          input.releaseChannel,
          input.decision,
          input.actor,
          input.identityAssuranceLevel,
          input.note,
          input.idempotencyKey
        ]
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist publish_approvals row.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, event_type, actor, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          `publish.${input.decision}`,
          input.actor,
          JSON.stringify({
            publish_approval_id: id,
            release_approval_id: input.releaseApprovalId,
            signed_artifact_id: input.signedArtifactId,
            store_target: input.storeTarget,
            release_channel: input.releaseChannel
          })
        ]
      );

      return mapPublishApprovalRow(row);
    });
  }

  public async listPublishApprovalsByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly PublishApprovalRecord[]> {
    const res = await executor.query<PublishApprovalRow>(
      "SELECT * FROM publish_approvals WHERE feature_record_id = $1 ORDER BY decided_at DESC",
      [featureRecordId]
    );
    return res.rows.map(mapPublishApprovalRow);
  }
}
