import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { assertRegularNonSymlinkFile } from "../artifacts/fs-guard.js";
import type {
  ArtifactSigningStatus,
  ArtifactStorageBackend,
  BuildRecord,
  PersistedBuildStatus,
  ProductArtifactRecord,
  ProductArtifactType
} from "../artifacts/types.js";
import { ReleaseGateError } from "../release/errors.js";
import { extractVerifiedApprovalAuditMetadata } from "../release/identity-verifier.js";
import { isProductionEligibleBuildConfiguration } from "../release/policy.js";
import type {
  ApprovalReplayCheckInput,
  ApprovalReplayCheckResult,
  IdentityAssuranceLevel,
  PublishApprovalRecord,
  ReleaseApprovalDecision,
  ReleaseApprovalRecord,
  SigningEventRecord,
  SigningToolKind,
  StorePublishTarget,
  VerifiedApprovalAuditMetadata
} from "../release/types.js";
import { RepositoryError } from "./errors.js";
import {
  lockFeatureGovernanceRowsForShare,
  runPureDbTransaction,
  type Tier4bSourceBaselineLockHook
} from "./lock-order.js";
import type { LeaseResourceType, SqlExecutor, TransactionalDatabase } from "./types.js";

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

/**
 * Execution slot lease resource types allowed to authorize artifact promotion (V3R-002).
 * Supports both `"worktree_slot"` and `"unity_editor"` (the scheduler's `DEFAULT_SLOT_RESOURCE_TYPE`),
 * while strictly rejecting non-slot resource types such as `"feature_branch"`.
 */
const ALLOWED_ARTIFACT_PROMOTION_LEASE_RESOURCE_TYPES: ReadonlySet<LeaseResourceType> = new Set([
  "worktree_slot",
  "unity_editor"
]);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const GIT_COMMIT_SHA_RE = /^[a-f0-9]{40}$/;

function isConsistentBuildFormatAndArtifactType(
  outputFormat: BuildRecord["outputFormat"],
  artifactType: ProductArtifactType
): boolean {
  if (outputFormat === "apk") {
    return artifactType === "apk";
  }
  if (outputFormat === "aab") {
    return artifactType === "aab";
  }
  if (outputFormat === "ipa") {
    return artifactType === "ipa";
  }
  return false;
}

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
    if (input.gitCommitSha !== null && !GIT_COMMIT_SHA_RE.test(input.gitCommitSha)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused build record: gitCommitSha "${input.gitCommitSha}" must be null or a 40-character lowercase Git commit SHA.`
      );
    }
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

  public async getBuildById(
    buildRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<BuildRecord | undefined> {
    const res = await executor.query<BuildRecordRow>(
      "SELECT * FROM build_records WHERE id = $1",
      [buildRecordId]
    );
    return res.rows[0] !== undefined ? mapBuildRow(res.rows[0]) : undefined;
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
   * Registers an immutable, baseline-bound non-build product artifact (`source_ref`, `asset_ref`,
   * `unity_scene`, `unity_prefab`) inside `product_artifacts` (P4-T09 / P4-DEC-005 A2).
   *
   * Guarantees:
   * - Preserves `trg_product_artifacts_immutable` (never mutates/deletes existing rows).
   * - Enforces exact idempotency replay via `idempotencyKey` (same payload replays existing row;
   *   conflicting payload throws `RepositoryError("DB_DUPLICATE_CONFLICT")`).
   * - Enforces canonical ascending locks:
   *   `T2 features(S) -> T3 spec_revisions(S) -> T4a spec_approvals(S) -> [T4b hook(S)] -> T5 tasks(S) -> T6 task_attempts(S) -> T8 product_artifacts(I) -> T9 audit_events(I)`.
   * - Verifies active spec revision, non-build artifact type, SHA-256 content hash (including
   *   pre-transaction on-disk regular-file verification when `sourceFilePath` is provided),
   *   baseline/attempt binding, and rejects rejected/invalidated attempt provenance.
   */
  public async registerVerifiedNonBuildArtifact(input: {
    readonly id?: string;
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly specRevision: string;
    readonly snapshotHash: string;
    readonly baselineId: string;
    readonly baselineCommitSha: string;
    readonly baselineTreeSha: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly gitCommitSha: string;
    readonly gitTreeSha?: string;
    readonly artifactType: "source_ref" | "asset_ref" | "unity_scene" | "unity_prefab";
    readonly storageBackend: ArtifactStorageBackend;
    readonly storageRef: string;
    readonly fileName: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly idempotencyKey: string;
    readonly manifestEventId?: string | null;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly createdBy: string;
    /** Optional on-disk file path verified pre-tx (strictly outside DB locks). */
    readonly sourceFilePath?: string;
    readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
    readonly provenanceValidator?: (tx: SqlExecutor) => Promise<void>;
  }): Promise<{ readonly artifact: ProductArtifactRecord; readonly idempotentReplay: boolean }> {
    const NON_BUILD_TYPES = new Set<string>([
      "source_ref",
      "asset_ref",
      "unity_scene",
      "unity_prefab"
    ]);
    if (!NON_BUILD_TYPES.has(input.artifactType)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused non-build artifact registration: artifactType="${String(input.artifactType)}" is not an eligible non-build product artifact type (expected source_ref, asset_ref, unity_scene, or unity_prefab).`
      );
    }
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused non-build artifact registration: idempotencyKey must be non-empty."
      );
    }
    const baselineId = input.baselineId.trim();
    if (baselineId.length === 0) {
      throw new ReleaseGateError(
        "REL_BASELINE_UNVERIFIED",
        "Refused non-build artifact registration: baselineId must be non-empty."
      );
    }
    const normalizedSnapshotHash = input.snapshotHash.trim().toLowerCase();
    const normalizedSha256 = input.sha256.trim().toLowerCase();
    const normalizedCommitSha = input.gitCommitSha.trim().toLowerCase();
    const normalizedBaselineCommitSha = input.baselineCommitSha.trim().toLowerCase();
    const normalizedBaselineTreeSha = input.baselineTreeSha.trim().toLowerCase();
    const normalizedTreeSha =
      input.gitTreeSha !== undefined ? input.gitTreeSha.trim().toLowerCase() : undefined;

    if (!SHA256_HEX_RE.test(normalizedSnapshotHash)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused non-build artifact registration: snapshotHash must be a 64-character lowercase SHA-256 hex digest."
      );
    }
    if (!SHA256_HEX_RE.test(normalizedSha256)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused non-build artifact registration: sha256 must be a 64-character lowercase SHA-256 hex digest."
      );
    }
    if (!GIT_COMMIT_SHA_RE.test(normalizedCommitSha)) {
      throw new ReleaseGateError(
        "REL_SOURCE_IDENTITY_MISMATCH",
        `Refused non-build artifact registration: gitCommitSha "${input.gitCommitSha}" must be a 40-character hexadecimal Git SHA.`
      );
    }
    if (
      !GIT_COMMIT_SHA_RE.test(normalizedBaselineCommitSha) ||
      !GIT_COMMIT_SHA_RE.test(normalizedBaselineTreeSha) ||
      (normalizedTreeSha !== undefined && !GIT_COMMIT_SHA_RE.test(normalizedTreeSha))
    ) {
      throw new ReleaseGateError(
        "REL_SOURCE_IDENTITY_MISMATCH",
        "Refused non-build artifact registration: baseline/output Git commit and tree SHAs must be 40-character hexadecimal digests."
      );
    }
    if (!Number.isInteger(input.byteLength) || input.byteLength < 0) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused non-build artifact registration: byteLength (${String(input.byteLength)}) must be a non-negative integer.`
      );
    }
    if (input.storageRef.trim().length === 0 || input.fileName.trim().length === 0) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused non-build artifact registration: storageRef and fileName must be non-empty."
      );
    }

    // Pre-tx on-disk content verification (3-phase external-I/O separation: zero DB locks held).
    if (input.sourceFilePath !== undefined) {
      const stats = assertRegularNonSymlinkFile(input.sourceFilePath, "Non-build product artifact");
      if (stats.size !== input.byteLength) {
        throw new ReleaseGateError(
          "REL_SOURCE_IDENTITY_MISMATCH",
          `Refused non-build artifact registration: on-disk byte length (${stats.size}) disagrees with declared byteLength (${input.byteLength}).`
        );
      }
      const actualDiskSha256 = await new Promise<string>((resolvePromise, rejectPromise) => {
        const hash = createHash("sha256");
        const stream = createReadStream(input.sourceFilePath!);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", (err) => rejectPromise(err));
        stream.on("end", () => resolvePromise(hash.digest("hex")));
      });
      if (actualDiskSha256.toLowerCase() !== normalizedSha256) {
        throw new ReleaseGateError(
          "REL_SOURCE_IDENTITY_MISMATCH",
          `Refused non-build artifact registration: on-disk SHA-256 (${actualDiskSha256}) disagrees with declared sha256 (${normalizedSha256}).`
        );
      }
    }

    const id = input.id ?? randomUUID();

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Canonical Tier 2 -> Tier 3 -> Tier 4a -> [Tier 4b]
        const gov = await lockFeatureGovernanceRowsForShare(tx, {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          ...(input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : {})
        });
        if (
          gov.featureRow !== undefined &&
          gov.featureRow.active_spec_revision_id !== undefined &&
          gov.featureRow.active_spec_revision_id !== input.specRevisionId
        ) {
          throw new ReleaseGateError(
            "REL_STALE_SUPERSEDED_REVISION",
            `Refused non-build artifact registration: spec_revision "${input.specRevisionId}" is not the active approved revision on feature "${input.featureRecordId}".`
          );
        }

        // Re-read spec_revisions ownership fields WITHOUT re-locking FOR SHARE (T3 was already
        // locked strictly before T4a/T4b inside lockFeatureGovernanceRowsForShare).
        const revRes = await tx.query<{
          readonly id: string;
          readonly project_id: string;
          readonly feature_record_id: string;
          readonly spec_revision: string;
          readonly snapshot_hash: string;
        }>(
          `
          SELECT id, project_id, feature_record_id, spec_revision, snapshot_hash
          FROM spec_revisions
          WHERE id = $1
          `,
          [input.specRevisionId]
        );
        const revRow = revRes.rows[0];
        if (
          revRow === undefined ||
          revRow.project_id !== input.projectId ||
          revRow.feature_record_id !== input.featureRecordId ||
          revRow.spec_revision !== input.specRevision ||
          revRow.snapshot_hash.toLowerCase() !== normalizedSnapshotHash
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused non-build artifact registration: spec_revision "${input.specRevisionId}" does not match persisted project/feature/revision/snapshot ownership.`
          );
        }

        // Tier 5: tasks (FOR SHARE)
        const taskRes = await tx.query<{
          readonly id: string;
          readonly project_id: string;
          readonly feature_record_id: string;
          readonly spec_revision_id: string;
          readonly current_state?: string;
        }>(
          `
          SELECT id, project_id, feature_record_id, spec_revision_id, current_state
          FROM tasks
          WHERE id = $1
          FOR SHARE
          `,
          [input.taskId]
        );
        const taskRow = taskRes.rows[0];
        if (
          taskRow === undefined ||
          taskRow.project_id !== input.projectId ||
          taskRow.feature_record_id !== input.featureRecordId ||
          taskRow.spec_revision_id !== input.specRevisionId
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused non-build artifact registration: task "${input.taskId}" does not match persisted project/feature/specRevision ownership.`
          );
        }
        if (taskRow.current_state === "Blocked" || taskRow.current_state === "Failed") {
          throw new ReleaseGateError(
            "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
            `Refused non-build artifact registration: task "${input.taskId}" is in ineligible state "${taskRow.current_state}".`
          );
        }

        // Tier 6: task_attempts (FOR SHARE)
        const attemptRes = await tx.query<{
          readonly id: string;
          readonly task_id: string;
          readonly spec_revision_id: string;
          readonly state?: string;
          readonly commit_sha?: string | null;
        }>(
          `
          SELECT id, task_id, spec_revision_id, state, commit_sha
          FROM task_attempts
          WHERE id = $1
          FOR SHARE
          `,
          [input.attemptId]
        );
        const attemptRow = attemptRes.rows[0];
        if (
          attemptRow === undefined ||
          attemptRow.task_id !== input.taskId ||
          attemptRow.spec_revision_id !== input.specRevisionId
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused non-build artifact registration: task_attempt "${input.attemptId}" does not match persisted task/specRevision ownership.`
          );
        }
        if (
          attemptRow.commit_sha !== undefined &&
          attemptRow.commit_sha !== null &&
          attemptRow.commit_sha.trim().toLowerCase() !== normalizedCommitSha
        ) {
          throw new ReleaseGateError(
            "REL_SOURCE_IDENTITY_MISMATCH",
            `Refused non-build artifact registration: gitCommitSha "${normalizedCommitSha}" disagrees with persisted attempt commit_sha "${attemptRow.commit_sha}".`
          );
        }

        // Check for human rework/block review_actions or cascade-invalidated audit_events on this attempt
        const rejRes = await tx.query<{ readonly id: string; readonly decision?: string }>(
          `
          SELECT id, decision
          FROM review_actions
          WHERE task_id = $1
            AND attempt_id = $2
            AND decision IN ('rework', 'block')
          LIMIT 1
          `,
          [input.taskId, input.attemptId]
        );
        const rejRow = rejRes.rows[0];
        if (
          rejRow !== undefined &&
          (rejRow.decision === undefined ||
            rejRow.decision === "rework" ||
            rejRow.decision === "block")
        ) {
          throw new ReleaseGateError(
            "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
            `Refused non-build artifact registration: attempt "${input.attemptId}" was rejected/blocked by human review.`
          );
        }

        const invRes = await tx.query<{
          readonly id: string;
          readonly event_type?: string;
          readonly attempt_id?: string | null;
          readonly payload_json?: Readonly<Record<string, unknown>> | string;
        }>(
          `
          SELECT id, event_type, attempt_id, payload_json
          FROM audit_events
          WHERE spec_revision_id = $1
            AND task_id = $2
            AND event_type = 'task.invalidated_by_upstream_rework'
          `,
          [input.specRevisionId, input.taskId]
        );
        const matchingInvalidation = invRes.rows.find((row) => {
          if (row.event_type !== undefined && row.event_type !== "task.invalidated_by_upstream_rework") {
            return false;
          }
          if (row.attempt_id === input.attemptId) {
            return true;
          }
          const payload =
            typeof row.payload_json === "string"
              ? (() => {
                  try {
                    return JSON.parse(row.payload_json) as Record<string, unknown>;
                  } catch {
                    return {};
                  }
                })()
              : (row.payload_json ?? {});
          if (payload["invalidated_attempt_id"] === input.attemptId) {
            return true;
          }
          if (
            Array.isArray(payload["invalidated_attempt_ids"]) &&
            payload["invalidated_attempt_ids"].includes(input.attemptId)
          ) {
            return true;
          }
          return false;
        });
        if (matchingInvalidation !== undefined) {
          throw new ReleaseGateError(
            "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
            `Refused non-build artifact registration: attempt "${input.attemptId}" was permanently invalidated by upstream cascade rework.`
          );
        }

        if (input.provenanceValidator !== undefined) {
          await input.provenanceValidator(tx);
        }

        // Tier 8 idempotency check (read existing immutable row by idempotencyKey)
        const existingRes = await tx.query<ProductArtifactRow>(
          `
          SELECT *
          FROM product_artifacts
          WHERE metadata_json->>'idempotencyKey' = $1
          LIMIT 1
          `,
          [idempotencyKey]
        );
        const existingRow = existingRes.rows[0];
        if (existingRow !== undefined && typeof existingRow.artifact_type === "string") {
          const existing = mapArtifactRow(existingRow);
          const existingMeta = existing.metadata;
          const exactMatch =
            existing.projectId === input.projectId &&
            existing.featureRecordId === input.featureRecordId &&
            existing.specRevisionId === input.specRevisionId &&
            existing.specRevision === input.specRevision &&
            existing.snapshotHash.toLowerCase() === normalizedSnapshotHash &&
            existing.taskId === input.taskId &&
            existing.attemptId === input.attemptId &&
            existing.buildRecordId === null &&
            existing.gitCommitSha?.toLowerCase() === normalizedCommitSha &&
            existing.artifactType === input.artifactType &&
            existing.storageBackend === input.storageBackend &&
            existing.storageRef === input.storageRef &&
            existing.fileName === input.fileName &&
            existing.byteLength === input.byteLength &&
            existing.sha256.toLowerCase() === normalizedSha256 &&
            existingMeta["baselineId"] === baselineId &&
            existingMeta["baselineCommitSha"] === normalizedBaselineCommitSha &&
            existingMeta["baselineTreeSha"] === normalizedBaselineTreeSha &&
            (normalizedTreeSha === undefined || existingMeta["gitTreeSha"] === normalizedTreeSha);

          if (!exactMatch) {
            throw new RepositoryError(
              "DB_DUPLICATE_CONFLICT",
              `Conflicting duplicate non-build artifact registration for idempotencyKey "${idempotencyKey}" (existing artifact "${existing.id}").`
            );
          }

          return { artifact: existing, idempotentReplay: true };
        }

        const mergedMetadata: Record<string, unknown> = {
          ...(input.metadata ?? {}),
          idempotencyKey,
          baselineId,
          baselineCommitSha: normalizedBaselineCommitSha,
          baselineTreeSha: normalizedBaselineTreeSha,
          ...(normalizedTreeSha !== undefined ? { gitTreeSha: normalizedTreeSha } : {}),
          ...(input.manifestEventId !== undefined ? { manifestEventId: input.manifestEventId } : {})
        };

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
            normalizedSnapshotHash,
            input.taskId,
            input.attemptId,
            null,
            normalizedCommitSha,
            input.artifactType,
            input.storageBackend,
            input.storageRef,
            input.fileName,
            input.byteLength,
            normalizedSha256,
            null,
            null,
            null,
            "not_applicable",
            JSON.stringify(mergedMetadata),
            input.createdBy
          ]
        );
        const row = res.rows[0];
        if (row === undefined) {
          throw new RepositoryError(
            "DB_TRANSACTION_FAILED",
            "Failed to register non-build product_artifacts row."
          );
        }

        // Tier 9: Append-only audit_events strictly LAST.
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
              sha256: normalizedSha256,
              signing_status: "not_applicable",
              baseline_id: baselineId,
              baseline_commit_sha: normalizedBaselineCommitSha,
              baseline_tree_sha: normalizedBaselineTreeSha,
              git_commit_sha: normalizedCommitSha,
              idempotency_key: idempotencyKey
            })
          ]
        );

        return { artifact: mapArtifactRow(row), idempotentReplay: false };
      },
      { operation: "registerVerifiedNonBuildArtifact", retryOnLockFailure: true }
    );
  }

  /**
   * Atomically persists a verified PASS build record and its immutable product artifact
   * within a single PostgreSQL transaction, strictly enforcing canonical ascending lock order
   * (Phase 4 Architecture v1.0 Section 12.3, P4-T02):
   *   1. Pure in-memory build/artifact consistency checks (fast fail before locking)
   *   2. `T2 features (FOR SHARE)` -> `T3 spec_revisions (FOR SHARE)` -> `T4a spec_approvals (ORDER BY id ASC FOR SHARE)` -> `[T4b hook]`
   *   3. `T5 tasks (FOR SHARE)` -> `T6 task_attempts (FOR SHARE)`
   *   4. `T7 resource_leases (FOR SHARE)` -> fresh `clock_timestamp()` & all 11 lease ownership checks
   *   5. `T8 build_records (INSERT)` -> `T8 product_artifacts (INSERT)`
   *   6. Pre-commit fresh `clock_timestamp()` lease recheck on already-locked `T7` row
   *   7. `T9 audit_events (INSERT x2)` strictly last
   */
  public async recordVerifiedBuildAndArtifact(input: {
    readonly build: Omit<BuildRecord, "id" | "createdAt"> & { readonly id?: string };
    readonly artifact: Omit<ProductArtifactRecord, "id" | "createdAt" | "buildRecordId"> & {
      readonly id?: string;
    };
    readonly activeLease?: {
      readonly leaseId: string;
      readonly projectId: string;
      readonly resourceType: LeaseResourceType;
      readonly resourceKey: string;
      readonly slotId: string;
      readonly holderId: string;
      readonly fencingToken: number;
      readonly taskId: string;
      readonly attemptId: string;
    };
    readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
    readonly requireActiveSpecRevision?: boolean;
    readonly provenanceValidator?: (tx: SqlExecutor) => Promise<void>;
  }): Promise<{ readonly build: BuildRecord; readonly artifact: ProductArtifactRecord }> {
    const buildId = input.build.id ?? randomUUID();
    const artifactId = input.artifact.id ?? randomUUID();

    // Fast-fail pure in-memory checks before acquiring any PostgreSQL lock.
    if (
      input.activeLease !== undefined &&
      !ALLOWED_ARTIFACT_PROMOTION_LEASE_RESOURCE_TYPES.has(input.activeLease.resourceType)
    ) {
      throw new RepositoryError(
        "DB_LEASE_CONFLICT",
        `Refused artifact promotion: lease "${input.activeLease.leaseId}" has non-slot resource_type="${input.activeLease.resourceType}" (expected "worktree_slot" or "unity_editor").`
      );
    }
    if (input.build.buildStatus !== "PASS") {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused artifact promotion: build_status="${input.build.buildStatus}" must be "PASS".`
      );
    }
    if (
      input.build.projectId !== input.artifact.projectId ||
      input.build.featureRecordId !== input.artifact.featureRecordId ||
      input.build.specRevisionId !== input.artifact.specRevisionId ||
      input.build.specRevision !== input.artifact.specRevision ||
      input.build.snapshotHash !== input.artifact.snapshotHash ||
      input.build.taskId !== input.artifact.taskId ||
      input.build.attemptId !== input.artifact.attemptId
    ) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused artifact promotion: build and artifact ownership/revision/task/attempt fields disagree."
      );
    }
    if (!SHA256_HEX_RE.test(input.build.snapshotHash)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused artifact promotion: snapshotHash must be a 64-character lowercase SHA-256 hex digest."
      );
    }
    if (!SHA256_HEX_RE.test(input.artifact.sha256)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused artifact promotion: artifact sha256 must be a 64-character lowercase SHA-256 hex digest."
      );
    }
    if (input.build.buildTarget !== input.artifact.buildTarget) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused artifact promotion: buildTarget "${input.build.buildTarget}" disagrees with artifact buildTarget "${String(input.artifact.buildTarget)}".`
      );
    }
    if (!isConsistentBuildFormatAndArtifactType(input.build.outputFormat, input.artifact.artifactType)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused artifact promotion: build outputFormat "${input.build.outputFormat}" disagrees with artifactType "${input.artifact.artifactType}".`
      );
    }
    if (
      input.artifact.buildConfiguration === null ||
      input.build.buildConfiguration !== input.artifact.buildConfiguration
    ) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused artifact promotion: buildConfiguration "${input.build.buildConfiguration}" disagrees with artifact buildConfiguration "${String(input.artifact.buildConfiguration)}".`
      );
    }
    if (input.build.signingStatus !== input.artifact.signingStatus) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused artifact promotion: build signingStatus "${input.build.signingStatus}" disagrees with artifact signingStatus "${input.artifact.signingStatus}".`
      );
    }
    if (input.build.gitCommitSha !== input.artifact.gitCommitSha) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused artifact promotion: build gitCommitSha "${String(input.build.gitCommitSha)}" disagrees with artifact gitCommitSha "${String(input.artifact.gitCommitSha)}".`
      );
    }
    if (input.build.gitCommitSha !== null && !GIT_COMMIT_SHA_RE.test(input.build.gitCommitSha)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused artifact promotion: gitCommitSha "${input.build.gitCommitSha}" must be null or a 40-character lowercase Git commit SHA.`
      );
    }

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Tier 2: features (FOR SHARE)
        const featureRes = await tx.query<{
          readonly id: string;
          readonly project_id?: string;
          readonly active_spec_revision_id?: string | null;
        }>(
          `
          SELECT id, project_id, active_spec_revision_id
          FROM features
          WHERE id = $1
          FOR SHARE
          `,
          [input.build.featureRecordId]
        );
        const featureRow = featureRes.rows[0];
        if (featureRow !== undefined) {
          if (featureRow.project_id !== undefined && featureRow.project_id !== input.build.projectId) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Refused artifact promotion: feature "${input.build.featureRecordId}" does not belong to project "${input.build.projectId}".`
            );
          }
          if (
            input.requireActiveSpecRevision === true &&
            featureRow.active_spec_revision_id !== input.build.specRevisionId
          ) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Refused artifact promotion: spec_revision "${input.build.specRevisionId}" is not the active approved revision on feature "${input.build.featureRecordId}".`
            );
          }
        }

        // Tier 3: spec_revisions (FOR SHARE) + authoritative relational ownership verification.
        const revRes = await tx.query<{
          readonly id: string;
          readonly project_id: string;
          readonly feature_record_id: string;
          readonly spec_revision: string;
          readonly snapshot_hash: string;
        }>(
          `
          SELECT id, project_id, feature_record_id, spec_revision, snapshot_hash
          FROM spec_revisions
          WHERE id = $1
          FOR SHARE
          `,
          [input.build.specRevisionId]
        );
        const revRow = revRes.rows[0];
        if (
          revRow === undefined ||
          revRow.project_id !== input.build.projectId ||
          revRow.feature_record_id !== input.build.featureRecordId ||
          revRow.spec_revision !== input.build.specRevision ||
          revRow.snapshot_hash !== input.build.snapshotHash
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused artifact promotion: spec_revision "${input.build.specRevisionId}" does not match persisted project/feature/revision/snapshot ownership.`
          );
        }

        // Tier 4a: spec_approvals (ORDER BY id ASC FOR SHARE)
        await tx.query(
          "SELECT id FROM spec_approvals WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
          [input.build.specRevisionId]
        );

        // Tier 4b: optional P4-T05 source baseline lock hook
        if (input.tier4bLockHook !== undefined) {
          await input.tier4bLockHook(tx, {
            projectId: input.build.projectId,
            featureRecordId: input.build.featureRecordId,
            specRevisionId: input.build.specRevisionId,
            lockMode: "FOR SHARE"
          });
        }

        // Tier 5: tasks (FOR SHARE)
        if (input.build.taskId !== null) {
          const taskRes = await tx.query<{
            readonly id: string;
            readonly project_id: string;
            readonly feature_record_id: string;
            readonly spec_revision_id: string;
          }>(
            `
            SELECT id, project_id, feature_record_id, spec_revision_id
            FROM tasks
            WHERE id = $1
            FOR SHARE
            `,
            [input.build.taskId]
          );
          const taskRow = taskRes.rows[0];
          if (
            taskRow === undefined ||
            taskRow.project_id !== input.build.projectId ||
            taskRow.feature_record_id !== input.build.featureRecordId ||
            taskRow.spec_revision_id !== input.build.specRevisionId
          ) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Refused artifact promotion: task "${input.build.taskId}" does not match persisted project/feature/specRevision ownership.`
            );
          }
        }

        // Tier 6: task_attempts (FOR SHARE)
        if (input.build.attemptId !== null) {
          const attemptRes = await tx.query<{
            readonly id: string;
            readonly task_id: string;
            readonly spec_revision_id: string;
          }>(
            `
            SELECT id, task_id, spec_revision_id
            FROM task_attempts
            WHERE id = $1
            FOR SHARE
            `,
            [input.build.attemptId]
          );
          const attemptRow = attemptRes.rows[0];
          if (
            attemptRow === undefined ||
            attemptRow.task_id !== input.build.taskId ||
            attemptRow.spec_revision_id !== input.build.specRevisionId
          ) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Refused artifact promotion: task_attempt "${input.build.attemptId}" does not match persisted task/specRevision ownership.`
            );
          }
        }

        // Tier 7: Acquire resource_leases FOR SHARE strictly AFTER T2..T6, then evaluate
        // fresh DB clock_timestamp() and verify all 11 authoritative lease fields (V3R-002 / P4-T02).
        if (input.activeLease !== undefined) {
          const leaseRes = await tx.query<{
            readonly id: string;
            readonly project_id: string;
            readonly resource_type: LeaseResourceType;
            readonly resource_key: string;
            readonly slot_id: string;
            readonly holder_id: string | null;
            readonly fencing_token: string | number;
            readonly task_id: string | null;
            readonly attempt_id: string | null;
            readonly status: string;
            readonly expires_at: Date | string | null;
          }>(
            `
            SELECT
              id,
              project_id,
              resource_type,
              resource_key,
              slot_id,
              holder_id,
              fencing_token,
              task_id,
              attempt_id,
              status,
              expires_at
            FROM resource_leases
            WHERE id = $1
            FOR SHARE
            `,
            [input.activeLease.leaseId]
          );
          const leaseRow = leaseRes.rows[0];
          if (leaseRow === undefined) {
            throw new RepositoryError(
              "DB_LEASE_CONFLICT",
              `Active lease fencing check failed at artifact promotion boundary: lease "${input.activeLease.leaseId}" does not exist.`
            );
          }

          const freshnessRes = await tx.query<{ readonly is_unexpired: boolean }>(
            `
            SELECT
              (status = 'active' AND expires_at IS NOT NULL AND expires_at > clock_timestamp()) AS is_unexpired
            FROM resource_leases
            WHERE id = $1
            `,
            [input.activeLease.leaseId]
          );
          const isUnexpired = freshnessRes.rows[0]?.is_unexpired === true;

          const identityMismatchReasons: string[] = [];
          if (leaseRow.status !== "active") {
            identityMismatchReasons.push(`status="${leaseRow.status}" (expected "active")`);
          }
          if (!isUnexpired) {
            identityMismatchReasons.push("lease expired per fresh PostgreSQL clock_timestamp()");
          }
          if (leaseRow.project_id !== input.activeLease.projectId) {
            identityMismatchReasons.push(
              `project_id="${leaseRow.project_id}" !== claimed "${input.activeLease.projectId}"`
            );
          }
          if (leaseRow.project_id !== input.build.projectId) {
            identityMismatchReasons.push(
              `lease project_id="${leaseRow.project_id}" !== build projectId="${input.build.projectId}"`
            );
          }
          if (
            !ALLOWED_ARTIFACT_PROMOTION_LEASE_RESOURCE_TYPES.has(leaseRow.resource_type) ||
            leaseRow.resource_type !== input.activeLease.resourceType
          ) {
            identityMismatchReasons.push(
              `resource_type="${leaseRow.resource_type}" !== expected "${input.activeLease.resourceType}"`
            );
          }
          if (leaseRow.resource_key !== input.activeLease.resourceKey) {
            identityMismatchReasons.push(
              `resource_key="${leaseRow.resource_key}" !== claimed "${input.activeLease.resourceKey}"`
            );
          }
          if (leaseRow.slot_id !== input.activeLease.slotId) {
            identityMismatchReasons.push(
              `slot_id="${leaseRow.slot_id}" !== claimed "${input.activeLease.slotId}"`
            );
          }
          if (leaseRow.holder_id !== input.activeLease.holderId) {
            identityMismatchReasons.push("holder_id mismatch");
          }
          if (Number(leaseRow.fencing_token) !== input.activeLease.fencingToken) {
            identityMismatchReasons.push(
              `fencing_token=${String(leaseRow.fencing_token)} !== claimed ${input.activeLease.fencingToken}`
            );
          }
          if (
            leaseRow.task_id !== input.activeLease.taskId ||
            leaseRow.task_id !== input.build.taskId
          ) {
            identityMismatchReasons.push("task_id mismatch between lease and build");
          }
          if (
            leaseRow.attempt_id !== input.activeLease.attemptId ||
            leaseRow.attempt_id !== input.build.attemptId
          ) {
            identityMismatchReasons.push("attempt_id mismatch between lease and build");
          }

          if (identityMismatchReasons.length > 0) {
            throw new RepositoryError(
              "DB_LEASE_CONFLICT",
              `Active lease fencing check failed at artifact promotion boundary for lease "${input.activeLease.leaseId}" (fencingToken=${input.activeLease.fencingToken}): ${identityMismatchReasons.join("; ")}.`
            );
          }
        }

        if (input.provenanceValidator !== undefined) {
          await input.provenanceValidator(tx);
        }

        // Tier 8: Atomic authoritative inserts (`build_records` -> `product_artifacts`) BEFORE Tier 9.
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

        // Pre-commit fresh-time lease recheck on already-locked T7 row (no new lock acquired).
        if (input.activeLease !== undefined) {
          const preCommitCheck = await tx.query<{ readonly still_valid: boolean }>(
            `
            SELECT (
              status = 'active'
              AND expires_at IS NOT NULL
              AND expires_at > clock_timestamp()
              AND project_id = $2
              AND resource_type = $3
              AND resource_key = $4
              AND slot_id = $5
              AND holder_id = $6
              AND fencing_token = $7
              AND task_id = $8
              AND attempt_id = $9
            ) AS still_valid
            FROM resource_leases
            WHERE id = $1
            `,
            [
              input.activeLease.leaseId,
              input.activeLease.projectId,
              input.activeLease.resourceType,
              input.activeLease.resourceKey,
              input.activeLease.slotId,
              input.activeLease.holderId,
              input.activeLease.fencingToken,
              input.activeLease.taskId,
              input.activeLease.attemptId
            ]
          );
          if (preCommitCheck.rows[0]?.still_valid !== true) {
            throw new RepositoryError(
              "DB_LEASE_CONFLICT",
              `Pre-commit fresh clock_timestamp() lease check failed for lease "${input.activeLease.leaseId}" (fencingToken=${input.activeLease.fencingToken}); rolling back build/artifact promotion.`
            );
          }
        }

        // Tier 9: Append-only audit_events strictly LAST.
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
              git_commit_sha: input.build.gitCommitSha,
              build_target: input.build.buildTarget,
              output_format: input.build.outputFormat,
              build_configuration: input.build.buildConfiguration,
              build_status: input.build.buildStatus,
              signing_status: input.build.signingStatus
            })
          ]
        );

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
              git_commit_sha: input.artifact.gitCommitSha,
              artifact_type: input.artifact.artifactType,
              build_configuration: input.artifact.buildConfiguration,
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
      },
      { operation: "recordVerifiedBuildAndArtifact", retryOnLockFailure: true }
    );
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
    input: Omit<ReleaseApprovalRecord, "id" | "decidedAt"> & {
      readonly id?: string;
      readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
      readonly provenanceValidator?: (tx: SqlExecutor) => Promise<void>;
      readonly identityVerificationAudit?: VerifiedApprovalAuditMetadata | undefined;
    }
  ): Promise<ReleaseApprovalRecord> {
    const id = input.id ?? randomUUID();
    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Canonical Tier 2 -> Tier 3 -> Tier 4a -> [Tier 4b] -> Tier 5 pre-locking BEFORE Tier 8
        // so migrations/0006..0008 BEFORE INSERT triggers (`spec_revisions FOR SHARE`) are strictly
        // re-entrant with zero T8 -> T3 lock inversion (P4-T02).
        const gov = await lockFeatureGovernanceRowsForShare(tx, {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          ...(input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : {})
        });
        if (
          input.decision === "approved" &&
          gov.featureRow !== undefined &&
          gov.featureRow.active_spec_revision_id !== undefined &&
          gov.featureRow.active_spec_revision_id !== input.specRevisionId
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused release approval: spec_revision "${input.specRevisionId}" is not the active approved revision on feature "${input.featureRecordId}".`
          );
        }

        await tx.query(
          "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
          [input.specRevisionId]
        );

        // Tier 8 ascending: lock linked build_records BEFORE product_artifacts (no T8b -> T8a inversion).
        let lockedBuildRow: BuildRecordRow | undefined;
        if (input.decision === "approved") {
          const buildRes = await tx.query<BuildRecordRow>(
            `
            SELECT br.*
            FROM build_records br
            WHERE br.id = (SELECT build_record_id FROM product_artifacts WHERE id = $1)
            FOR SHARE OF br
            `,
            [input.artifactId]
          );
          lockedBuildRow = buildRes.rows[0];
        }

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

        // Enforce non-development build eligibility at the authoritative release approval boundary (V3R-001).
        if (input.decision === "approved") {
          if (!isProductionEligibleBuildConfiguration(artifact.build_configuration)) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Refused release approval: artifact "${input.artifactId}" has ineligible build_configuration="${String(artifact.build_configuration)}". Development builds cannot be approved for production release signing.`
            );
          }
          if (artifact.build_record_id !== null) {
            const buildRow = lockedBuildRow;
            if (
              buildRow === undefined ||
              buildRow.id !== artifact.build_record_id ||
              buildRow.project_id !== input.projectId ||
              buildRow.feature_record_id !== input.featureRecordId ||
              buildRow.spec_revision_id !== input.specRevisionId ||
              buildRow.build_status !== "PASS" ||
              !isProductionEligibleBuildConfiguration(buildRow.build_configuration)
            ) {
              throw new RepositoryError(
                "DB_CONSTRAINT_VIOLATION",
                `Refused release approval: linked build_records row "${artifact.build_record_id}" is missing, non-PASS, mismatched, or built with development configuration.`
              );
            }
          }
          if (input.provenanceValidator !== undefined) {
            await input.provenanceValidator(tx);
          }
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
              identity_assurance_level: input.identityAssuranceLevel,
              ...(input.identityVerificationAudit !== undefined
                ? { identity_verification: input.identityVerificationAudit }
                : {})
            })
          ]
        );

        return mapReleaseApprovalRow(row);
      },
      { operation: "recordReleaseApproval", retryOnLockFailure: true }
    );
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

  public async getReleaseApprovalById(
    releaseApprovalId: string,
    executor: SqlExecutor = this.#db
  ): Promise<ReleaseApprovalRecord | undefined> {
    const res = await executor.query<ReleaseApprovalRow>(
      "SELECT * FROM release_approvals WHERE id = $1",
      [releaseApprovalId]
    );
    return res.rows[0] !== undefined ? mapReleaseApprovalRow(res.rows[0]) : undefined;
  }

  public async getApprovedPublishForArtifact(
    signedArtifactId: string,
    storeTarget: StorePublishTarget,
    releaseChannel: string,
    executor: SqlExecutor = this.#db
  ): Promise<PublishApprovalRecord | undefined> {
    const res = await executor.query<PublishApprovalRow>(
      `
      SELECT * FROM publish_approvals
      WHERE signed_artifact_id = $1
        AND store_target = $2
        AND release_channel = $3
        AND decision = 'approved'
      LIMIT 1
      `,
      [signedArtifactId, storeTarget, releaseChannel]
    );
    return res.rows[0] !== undefined ? mapPublishApprovalRow(res.rows[0]) : undefined;
  }

  public async findPassSigningEventForSignedArtifact(
    input: {
      readonly projectId: string;
      readonly featureRecordId: string;
      readonly specRevisionId: string;
      readonly signedArtifactId: string;
      readonly releaseChannel: string;
      readonly releaseApprovalId?: string | undefined;
    },
    executor: SqlExecutor = this.#db
  ): Promise<SigningEventRecord | undefined> {
    const res = await executor.query<SigningEventRow>(
      `
      SELECT *
      FROM signing_events
      WHERE status = 'PASS'
        AND project_id = $1
        AND feature_record_id = $2
        AND spec_revision_id = $3
        AND signed_artifact_id = $4
        AND release_channel = $5
        AND ($6::uuid IS NULL OR release_approval_id = $6::uuid)
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [
        input.projectId,
        input.featureRecordId,
        input.specRevisionId,
        input.signedArtifactId,
        input.releaseChannel,
        input.releaseApprovalId ?? null
      ]
    );
    return res.rows[0] !== undefined ? mapSigningEventRow(res.rows[0]) : undefined;
  }

  public async findApprovalIdentityAuditMetadata(
    input: {
      readonly projectId: string;
      readonly featureRecordId: string;
      readonly approvalKind: "release" | "publish";
      readonly approvalId: string;
    },
    executor: SqlExecutor = this.#db
  ): Promise<VerifiedApprovalAuditMetadata | null> {
    const idField = input.approvalKind === "release" ? "release_approval_id" : "publish_approval_id";
    const eventTypes =
      input.approvalKind === "release"
        ? ["release.approved", "release.rejected"]
        : ["publish.approved", "publish.rejected"];
    const res = await executor.query<{ readonly payload_json: Readonly<Record<string, unknown>> }>(
      `
      SELECT payload_json
      FROM audit_events
      WHERE project_id = $1
        AND feature_record_id = $2
        AND event_type = ANY($3::text[])
        AND payload_json->>$4 = $5
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [input.projectId, input.featureRecordId, eventTypes, idField, input.approvalId]
    );
    return extractVerifiedApprovalAuditMetadata(res.rows[0]?.payload_json);
  }

  /**
   * Read-only durable replay guard backed by append-only `audit_events` (`SEC-CLI-01`).
   * Detects any prior consumption of the same cryptographic evidence digest or nonce/jti
   * across release and publish approvals.
   */
  public async checkApprovalIdentityReplay(
    input: ApprovalReplayCheckInput,
    executor: SqlExecutor = this.#db
  ): Promise<ApprovalReplayCheckResult> {
    const res = await executor.query<{
      readonly id: string;
      readonly event_type: string;
    }>(
      `
      SELECT id, event_type
      FROM audit_events
      WHERE event_type IN ('release.approved', 'release.rejected', 'publish.approved', 'publish.rejected')
        AND (
          payload_json->'identity_verification'->>'evidence_digest_sha256' = $1
          OR ($2::text IS NOT NULL AND payload_json->'identity_verification'->>'nonce_or_jti' = $2::text)
        )
      LIMIT 1
      `,
      [input.evidenceDigestSha256, input.nonceOrJti]
    );
    const conflict = res.rows[0];
    if (conflict !== undefined) {
      return {
        replayed: true,
        reason: `Approval identity evidence digest or nonce/jti was already consumed by audit event "${conflict.id}" (${conflict.event_type}); approval evidence cannot be replayed.`
      };
    }
    return { replayed: false };
  }

  public async recordSigningEvent(
    input: Omit<SigningEventRecord, "id" | "createdAt"> & {
      readonly id?: string;
      readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
    }
  ): Promise<SigningEventRecord> {
    const id = input.id ?? randomUUID();
    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Canonical Tier 2 -> Tier 3 -> Tier 4a -> [Tier 4b] -> Tier 5 pre-locking BEFORE Tier 8 (P4-T02).
        const gov = await lockFeatureGovernanceRowsForShare(tx, {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          ...(input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : {})
        });
        if (
          input.status === "PASS" &&
          gov.featureRow !== undefined &&
          gov.featureRow.active_spec_revision_id !== undefined &&
          gov.featureRow.active_spec_revision_id !== input.specRevisionId
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signing event PASS: spec_revision "${input.specRevisionId}" is not the active approved revision on feature "${input.featureRecordId}".`
          );
        }

        await tx.query(
          "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
          [input.specRevisionId]
        );

        // Tier 8 ascending: build_records -> product_artifacts (ORDER BY id ASC) -> release_approvals -> signing_events.
        let lockedBuildRow: BuildRecordRow | undefined;
        if (input.status === "PASS") {
          const linkedBuildRes = await tx.query<BuildRecordRow>(
            `
            SELECT br.*
            FROM build_records br
            WHERE br.id = (SELECT build_record_id FROM product_artifacts WHERE id = $1)
            FOR SHARE OF br
            `,
            [input.sourceArtifactId]
          );
          lockedBuildRow = linkedBuildRes.rows[0];
        }

        const artifactIdsToLock =
          input.signedArtifactId !== null && input.signedArtifactId !== input.sourceArtifactId
            ? [input.sourceArtifactId, input.signedArtifactId].sort((a, b) => a.localeCompare(b))
            : [input.sourceArtifactId];
        const lockedArtifactsRes = await tx.query<ProductArtifactRow>(
          "SELECT * FROM product_artifacts WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR SHARE",
          [artifactIdsToLock]
        );
        const artifactMap = new Map(lockedArtifactsRes.rows.map((r) => [r.id, r]));

        const sourceArtifact = artifactMap.get(input.sourceArtifactId);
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
          if (!isProductionEligibleBuildConfiguration(sourceArtifact.build_configuration)) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Refused signing event PASS: source artifact "${input.sourceArtifactId}" has ineligible build_configuration="${String(sourceArtifact.build_configuration)}". Development builds cannot produce PASS production signing events.`
            );
          }
          if (sourceArtifact.build_record_id !== null) {
            const linkedBuild = lockedBuildRow;
            if (
              linkedBuild === undefined ||
              linkedBuild.id !== sourceArtifact.build_record_id ||
              linkedBuild.project_id !== input.projectId ||
              linkedBuild.feature_record_id !== input.featureRecordId ||
              linkedBuild.spec_revision_id !== input.specRevisionId ||
              linkedBuild.build_status !== "PASS" ||
              !isProductionEligibleBuildConfiguration(linkedBuild.build_configuration)
            ) {
              throw new RepositoryError(
                "DB_CONSTRAINT_VIOLATION",
                `Refused signing event PASS: linked build_records row "${sourceArtifact.build_record_id}" is ineligible for production signing.`
              );
            }
          }
        }

        if (input.signedArtifactId !== null) {
          if (input.signedArtifactSha256 === null) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              "Refused signing event: signedArtifactId requires non-null signedArtifactSha256."
            );
          }
          const signedArtifact = artifactMap.get(input.signedArtifactId);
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
      },
      { operation: "recordSigningEvent", retryOnLockFailure: true }
    );
  }

  /**
   * Authoritative Phase C-1 pre-promotion DB revalidation for release signing (P4-T09 P1-04).
   *
   * Executes strictly BEFORE any persistent artifact-store promotion (`storeArtifactFile` /
   * `stageSignedOutput`) in canonical ascending lock order (`T2(S) -> T3(S) -> T4a(S) ->
   * T4b(S) -> T5(S) -> T8(FOR SHARE)`) with zero writes and zero external I/O.
   */
  public async revalidateReleaseSignPhaseC(input: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly sourceArtifactId: string;
    readonly sourceArtifactSha256: string;
    readonly releaseApprovalId: string | null;
    readonly releaseChannel: string;
    readonly requireVerifiedApproverIdentity?: boolean;
    readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
    readonly provenanceValidator?: (tx: SqlExecutor) => Promise<void>;
  }): Promise<void> {
    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        const gov = await lockFeatureGovernanceRowsForShare(tx, {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          ...(input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : {})
        });
        if (
          gov.featureRow !== undefined &&
          gov.featureRow.active_spec_revision_id !== undefined &&
          gov.featureRow.active_spec_revision_id !== input.specRevisionId
        ) {
          throw new ReleaseGateError(
            "REL_STALE_SUPERSEDED_REVISION",
            `Phase C pre-promotion revalidation rejected: spec_revision "${input.specRevisionId}" is no longer the active approved revision on feature "${input.featureRecordId}".`
          );
        }

        await tx.query(
          "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
          [input.specRevisionId]
        );

        const linkedBuildRes = await tx.query<BuildRecordRow>(
          `
          SELECT br.*
          FROM build_records br
          WHERE br.id = (SELECT build_record_id FROM product_artifacts WHERE id = $1)
          FOR SHARE OF br
          `,
          [input.sourceArtifactId]
        );
        const linkedBuild = linkedBuildRes.rows[0];

        const sourceRes = await tx.query<ProductArtifactRow>(
          "SELECT * FROM product_artifacts WHERE id = $1 FOR SHARE",
          [input.sourceArtifactId]
        );
        const sourceArtifact = sourceRes.rows[0];
        if (sourceArtifact === undefined) {
          throw new RepositoryError(
            "DB_NOT_FOUND",
            `Phase C pre-promotion revalidation rejected: source artifact "${input.sourceArtifactId}" was not found.`
          );
        }
        if (
          !RELEASE_ELIGIBLE_ARTIFACT_TYPES.has(sourceArtifact.artifact_type) ||
          sourceArtifact.project_id !== input.projectId ||
          sourceArtifact.feature_record_id !== input.featureRecordId ||
          sourceArtifact.spec_revision_id !== input.specRevisionId ||
          sourceArtifact.sha256 !== input.sourceArtifactSha256
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Phase C pre-promotion revalidation rejected: source artifact "${input.sourceArtifactId}" ownership, type, or SHA-256 mismatch.`
          );
        }
        if (!isProductionEligibleBuildConfiguration(sourceArtifact.build_configuration)) {
          throw new ReleaseGateError(
            "REL_DEVELOPMENT_BUILD_FORBIDDEN",
            `Phase C pre-promotion revalidation rejected: source artifact "${input.sourceArtifactId}" has ineligible build_configuration="${String(sourceArtifact.build_configuration)}".`
          );
        }
        if (sourceArtifact.build_record_id !== null) {
          if (
            linkedBuild === undefined ||
            linkedBuild.id !== sourceArtifact.build_record_id ||
            linkedBuild.project_id !== input.projectId ||
            linkedBuild.feature_record_id !== input.featureRecordId ||
            linkedBuild.spec_revision_id !== input.specRevisionId ||
            linkedBuild.build_status !== "PASS" ||
            !isProductionEligibleBuildConfiguration(linkedBuild.build_configuration)
          ) {
            throw new ReleaseGateError(
              "REL_DEVELOPMENT_BUILD_FORBIDDEN",
              `Phase C pre-promotion revalidation rejected: linked build_records row "${sourceArtifact.build_record_id}" is ineligible for production signing.`
            );
          }
        }

        if (input.releaseApprovalId === null) {
          throw new ReleaseGateError(
            "REL_APPROVAL_MISSING",
            "Phase C pre-promotion revalidation rejected: an approved release_approval_id is mandatory."
          );
        }
        const approvalRes = await tx.query<ReleaseApprovalRow>(
          "SELECT * FROM release_approvals WHERE id = $1 FOR SHARE",
          [input.releaseApprovalId]
        );
        const approval = approvalRes.rows[0];
        if (
          approval === undefined ||
          approval.decision !== "approved" ||
          approval.project_id !== input.projectId ||
          approval.feature_record_id !== input.featureRecordId ||
          approval.spec_revision_id !== input.specRevisionId ||
          approval.artifact_id !== input.sourceArtifactId ||
          approval.artifact_sha256 !== input.sourceArtifactSha256 ||
          approval.release_channel !== input.releaseChannel
        ) {
          throw new ReleaseGateError(
            "REL_APPROVAL_MISSING",
            `Phase C pre-promotion revalidation rejected: release approval "${input.releaseApprovalId}" is missing, not approved, or does not match source artifact/channel.`
          );
        }
        if (
          input.requireVerifiedApproverIdentity === true &&
          approval.identity_assurance_level !== "verified_ci_oidc" &&
          approval.identity_assurance_level !== "verified_signed_approver"
        ) {
          throw new ReleaseGateError(
            "REL_UNTRUSTED_APPROVER_IDENTITY",
            `Phase C pre-promotion revalidation rejected: release approval "${input.releaseApprovalId}" used unverified identity level "${approval.identity_assurance_level}".`
          );
        }

        if (input.provenanceValidator !== undefined) {
          await input.provenanceValidator(tx);
        }
      },
      { operation: "revalidateReleaseSignPhaseC", retryOnLockFailure: true }
    );
  }

  /**
   * Atomically registers a new immutable `production_signed` `product_artifacts` record AND
   * its linked `PASS` `signing_events` record (plus audit events) inside ONE PostgreSQL
   * transaction (V3R-001 Failure Scenario 15).
   *
   * If either insert or any ownership/approval/build-configuration check fails, the entire
   * transaction rolls back so no orphaned `production_signed` artifact or dangling `PASS`
   * signing event is ever committed.
   */
  public async recordSignedArtifactAndSigningEvent(input: {
    readonly signedArtifact: Omit<ProductArtifactRecord, "id" | "createdAt"> & {
      readonly id?: string;
    };
    readonly signingEvent: Omit<
      SigningEventRecord,
      "id" | "createdAt" | "signedArtifactId" | "signedArtifactSha256" | "status"
    > & {
      readonly id?: string;
    };
    readonly requireVerifiedApproverIdentity?: boolean;
    readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
    readonly provenanceValidator?: (tx: SqlExecutor) => Promise<void>;
  }): Promise<{
    readonly signedArtifact: ProductArtifactRecord;
    readonly signingEvent: SigningEventRecord;
  }> {
    const signedArtifactId = input.signedArtifact.id ?? randomUUID();
    const signingEventId = input.signingEvent.id ?? randomUUID();

    if (input.signedArtifact.signingStatus !== "production_signed") {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        `Refused atomic signed artifact registration: signingStatus="${input.signedArtifact.signingStatus}" must be "production_signed".`
      );
    }
    if (!SHA256_HEX_RE.test(input.signedArtifact.sha256)) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused atomic signed artifact registration: signed artifact sha256 must be 64 lowercase hex characters."
      );
    }
    if (signedArtifactId === input.signingEvent.sourceArtifactId) {
      throw new RepositoryError(
        "DB_CONSTRAINT_VIOLATION",
        "Refused atomic signed artifact registration: signed artifact ID must be distinct from sourceArtifactId."
      );
    }

    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        // Phase C Canonical Pre-Locking: T2(S) -> T3(S) -> T4a(S) -> [T4b(S)] -> T5(S) BEFORE T8 (P4-T02).
        const gov = await lockFeatureGovernanceRowsForShare(tx, {
          projectId: input.signingEvent.projectId,
          featureRecordId: input.signingEvent.featureRecordId,
          specRevisionId: input.signingEvent.specRevisionId,
          ...(input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : {})
        });
        if (
          gov.featureRow !== undefined &&
          gov.featureRow.active_spec_revision_id !== undefined &&
          gov.featureRow.active_spec_revision_id !== input.signingEvent.specRevisionId
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signed artifact registration: spec_revision "${input.signingEvent.specRevisionId}" is no longer the active approved revision on feature "${input.signingEvent.featureRecordId}".`
          );
        }

        await tx.query(
          "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
          [input.signingEvent.specRevisionId]
        );

        // Tier 8 ascending: build_records -> product_artifacts -> release_approvals -> INSERTs.
        const linkedBuildRes = await tx.query<BuildRecordRow>(
          `
          SELECT br.*
          FROM build_records br
          WHERE br.id = (SELECT build_record_id FROM product_artifacts WHERE id = $1)
          FOR SHARE OF br
          `,
          [input.signingEvent.sourceArtifactId]
        );
        const linkedBuild = linkedBuildRes.rows[0];

        const sourceRes = await tx.query<ProductArtifactRow>(
          "SELECT * FROM product_artifacts WHERE id = $1 FOR SHARE",
          [input.signingEvent.sourceArtifactId]
        );
        const sourceArtifact = sourceRes.rows[0];
        if (sourceArtifact === undefined) {
          throw new RepositoryError(
            "DB_NOT_FOUND",
            `Cannot register signed artifact: source artifact "${input.signingEvent.sourceArtifactId}" was not found.`
          );
        }
        if (!RELEASE_ELIGIBLE_ARTIFACT_TYPES.has(sourceArtifact.artifact_type)) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signed artifact registration: source artifact "${input.signingEvent.sourceArtifactId}" has non-release artifact_type="${sourceArtifact.artifact_type}".`
          );
        }
        if (
          sourceArtifact.project_id !== input.signingEvent.projectId ||
          sourceArtifact.feature_record_id !== input.signingEvent.featureRecordId ||
          sourceArtifact.spec_revision_id !== input.signingEvent.specRevisionId ||
          sourceArtifact.sha256 !== input.signingEvent.sourceArtifactSha256 ||
          input.signedArtifact.projectId !== input.signingEvent.projectId ||
          input.signedArtifact.featureRecordId !== input.signingEvent.featureRecordId ||
          input.signedArtifact.specRevisionId !== input.signingEvent.specRevisionId ||
          input.signedArtifact.artifactType !== sourceArtifact.artifact_type
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signed artifact registration: source/signed artifact ownership, type, or SHA-256 mismatch.`
          );
        }
        if (!isProductionEligibleBuildConfiguration(sourceArtifact.build_configuration)) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signed artifact registration: source artifact "${input.signingEvent.sourceArtifactId}" has ineligible build_configuration="${String(sourceArtifact.build_configuration)}".`
          );
        }
        if (sourceArtifact.build_record_id !== null) {
          if (
            linkedBuild === undefined ||
            linkedBuild.id !== sourceArtifact.build_record_id ||
            linkedBuild.project_id !== input.signingEvent.projectId ||
            linkedBuild.feature_record_id !== input.signingEvent.featureRecordId ||
            linkedBuild.spec_revision_id !== input.signingEvent.specRevisionId ||
            linkedBuild.build_status !== "PASS" ||
            !isProductionEligibleBuildConfiguration(linkedBuild.build_configuration)
          ) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Refused signed artifact registration: linked build_records row "${sourceArtifact.build_record_id}" is ineligible for production signing.`
            );
          }
        }

        if (input.signingEvent.releaseApprovalId === null) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            "Refused signed artifact registration: an approved release_approval_id is mandatory."
          );
        }
        const approvalRes = await tx.query<ReleaseApprovalRow>(
          "SELECT * FROM release_approvals WHERE id = $1 FOR SHARE",
          [input.signingEvent.releaseApprovalId]
        );
        const approval = approvalRes.rows[0];
        if (
          approval === undefined ||
          approval.decision !== "approved" ||
          approval.project_id !== input.signingEvent.projectId ||
          approval.feature_record_id !== input.signingEvent.featureRecordId ||
          approval.spec_revision_id !== input.signingEvent.specRevisionId ||
          approval.artifact_id !== input.signingEvent.sourceArtifactId ||
          approval.artifact_sha256 !== input.signingEvent.sourceArtifactSha256 ||
          approval.release_channel !== input.signingEvent.releaseChannel
        ) {
          throw new RepositoryError(
            "DB_CONSTRAINT_VIOLATION",
            `Refused signed artifact registration: release approval "${input.signingEvent.releaseApprovalId}" is missing, not approved, or does not match source artifact/channel.`
          );
        }
        if (
          input.requireVerifiedApproverIdentity === true &&
          approval.identity_assurance_level !== "verified_ci_oidc" &&
          approval.identity_assurance_level !== "verified_signed_approver"
        ) {
          throw new ReleaseGateError(
            "REL_UNTRUSTED_APPROVER_IDENTITY",
            `Refused signed artifact registration: release approval "${input.signingEvent.releaseApprovalId}" used unverified identity level "${approval.identity_assurance_level}".`
          );
        }

        if (input.provenanceValidator !== undefined) {
          await input.provenanceValidator(tx);
        }

        // Tier 8 INSERTs (`product_artifacts` -> `signing_events`) strictly BEFORE Tier 9 `audit_events`.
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
            signedArtifactId,
            input.signedArtifact.projectId,
            input.signedArtifact.featureRecordId,
            input.signedArtifact.specRevisionId,
            input.signedArtifact.specRevision,
            input.signedArtifact.snapshotHash,
            input.signedArtifact.taskId,
            input.signedArtifact.attemptId,
            input.signedArtifact.buildRecordId,
            input.signedArtifact.gitCommitSha,
            input.signedArtifact.artifactType,
            input.signedArtifact.storageBackend,
            input.signedArtifact.storageRef,
            input.signedArtifact.fileName,
            input.signedArtifact.byteLength,
            input.signedArtifact.sha256,
            input.signedArtifact.buildTarget,
            input.signedArtifact.unityVersion,
            input.signedArtifact.buildConfiguration,
            input.signedArtifact.signingStatus,
            JSON.stringify(input.signedArtifact.metadata),
            input.signedArtifact.createdBy
          ]
        );
        const artRow = artRes.rows[0];
        if (artRow === undefined) {
          throw new RepositoryError(
            "DB_TRANSACTION_FAILED",
            "Failed to insert production_signed product_artifacts row."
          );
        }

        const evRes = await tx.query<SigningEventRow>(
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
            signingEventId,
            input.signingEvent.projectId,
            input.signingEvent.featureRecordId,
            input.signingEvent.specRevisionId,
            input.signingEvent.releaseApprovalId,
            input.signingEvent.sourceArtifactId,
            input.signingEvent.sourceArtifactSha256,
            signedArtifactId,
            input.signedArtifact.sha256,
            input.signingEvent.releaseChannel,
            input.signingEvent.signingTool,
            "PASS",
            input.signingEvent.actor,
            input.signingEvent.summary
          ]
        );
        const evRow = evRes.rows[0];
        if (evRow === undefined) {
          throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist PASS signing_events row.");
        }

        // Tier 9: Append-only audit_events strictly LAST.
        await tx.query(
          `
          INSERT INTO audit_events (
            id, project_id, feature_record_id, spec_revision_id, task_id, attempt_id, event_type, actor, payload_json
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
          `,
          [
            randomUUID(),
            input.signedArtifact.projectId,
            input.signedArtifact.featureRecordId,
            input.signedArtifact.specRevisionId,
            input.signedArtifact.taskId,
            input.signedArtifact.attemptId,
            "artifact.registered",
            input.signedArtifact.createdBy,
            JSON.stringify({
              artifact_id: signedArtifactId,
              source_artifact_id: input.signingEvent.sourceArtifactId,
              artifact_type: input.signedArtifact.artifactType,
              build_configuration: input.signedArtifact.buildConfiguration,
              storage_ref: input.signedArtifact.storageRef,
              sha256: input.signedArtifact.sha256,
              signing_status: input.signedArtifact.signingStatus
            })
          ]
        );

        await tx.query(
          `
          INSERT INTO audit_events (
            id, project_id, feature_record_id, spec_revision_id, event_type, actor, payload_json
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
          `,
          [
            randomUUID(),
            input.signingEvent.projectId,
            input.signingEvent.featureRecordId,
            input.signingEvent.specRevisionId,
            "signing.pass",
            input.signingEvent.actor,
            JSON.stringify({
              signing_event_id: signingEventId,
              release_approval_id: input.signingEvent.releaseApprovalId,
              source_artifact_id: input.signingEvent.sourceArtifactId,
              signed_artifact_id: signedArtifactId,
              signing_tool: input.signingEvent.signingTool,
              release_channel: input.signingEvent.releaseChannel
            })
          ]
        );

        return {
          signedArtifact: mapArtifactRow(artRow),
          signingEvent: mapSigningEventRow(evRow)
        };
      },
      { operation: "recordSignedArtifactAndSigningEvent", retryOnLockFailure: true }
    );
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
    input: Omit<PublishApprovalRecord, "id" | "decidedAt"> & {
      readonly id?: string;
      readonly requireVerifiedApproverIdentity?: boolean;
      readonly tier4bLockHook?: Tier4bSourceBaselineLockHook;
      readonly provenanceValidator?: (tx: SqlExecutor) => Promise<void>;
      readonly identityVerificationAudit?: VerifiedApprovalAuditMetadata | undefined;
    }
  ): Promise<PublishApprovalRecord> {
    const id = input.id ?? randomUUID();
    return runPureDbTransaction(
      this.#db,
      async (tx) => {
        if (
          input.requireVerifiedApproverIdentity === true &&
          input.decision === "approved" &&
          input.identityAssuranceLevel !== "verified_ci_oidc" &&
          input.identityAssuranceLevel !== "verified_signed_approver"
        ) {
          throw new ReleaseGateError(
            "REL_UNTRUSTED_APPROVER_IDENTITY",
            `Refused publish approval: identityAssuranceLevel="${input.identityAssuranceLevel}" is unverified.`
          );
        }

        // Canonical ascending pre-locking: T2(S) -> T3(S) -> T4a(S) -> [T4b(S)] -> T5(S) BEFORE T8.
        if (input.tier4bLockHook !== undefined || input.provenanceValidator !== undefined) {
          const gov = await lockFeatureGovernanceRowsForShare(tx, {
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            specRevisionId: input.specRevisionId,
            ...(input.tier4bLockHook !== undefined ? { tier4bLockHook: input.tier4bLockHook } : {})
          });
          if (
            input.decision === "approved" &&
            gov.featureRow !== undefined &&
            gov.featureRow.active_spec_revision_id !== undefined &&
            gov.featureRow.active_spec_revision_id !== input.specRevisionId
          ) {
            throw new ReleaseGateError(
              "REL_STALE_SUPERSEDED_REVISION",
              `Refused publish approval: spec_revision "${input.specRevisionId}" is not the active approved revision on feature "${input.featureRecordId}".`
            );
          }
          await tx.query(
            "SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR SHARE",
            [input.specRevisionId]
          );
        }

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
        if (
          input.requireVerifiedApproverIdentity === true &&
          input.decision === "approved" &&
          releaseApproval.identity_assurance_level !== "verified_ci_oidc" &&
          releaseApproval.identity_assurance_level !== "verified_signed_approver"
        ) {
          throw new ReleaseGateError(
            "REL_UNTRUSTED_APPROVER_IDENTITY",
            `Refused publish approval: underlying release approval "${input.releaseApprovalId}" used unverified identity "${releaseApproval.identity_assurance_level}".`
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

        if (input.decision === "approved" && input.provenanceValidator !== undefined) {
          await input.provenanceValidator(tx);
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
          throw new RepositoryError(
            "DB_TRANSACTION_FAILED",
            "Failed to persist publish_approvals row."
          );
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
              signed_artifact_sha256: input.signedArtifactSha256,
              store_target: input.storeTarget,
              release_channel: input.releaseChannel,
              identity_assurance_level: input.identityAssuranceLevel,
              ...(input.identityVerificationAudit !== undefined
                ? { identity_verification: input.identityVerificationAudit }
                : {})
            })
          ]
        );

        return mapPublishApprovalRow(row);
      },
      { operation: "recordPublishApproval", retryOnLockFailure: true }
    );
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
