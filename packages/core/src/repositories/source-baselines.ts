import { randomUUID } from "node:crypto";
import {
  SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
  WorkflowError,
  type SourceBaselineActorAuthBoundary
} from "../workflow/errors.js";
import { assertHumanReviewActor } from "../workflow/state-machine.js";
import { mapPostgresError, RepositoryError } from "./errors.js";
import {
  extractPostgresSqlState,
  runEmergencyBaselineQuarantineTransaction,
  runPureDbTransaction,
  type BoundedDbRetryEvent,
  type Tier4bSourceBaselineLockHook
} from "./lock-order.js";
import type {
  AuditEventRecord,
  FeatureStatus,
  SpecApprovalDecision,
  SqlExecutor,
  TransactionalDatabase
} from "./types.js";

export const SPEC_REVISION_SOURCE_BASELINES_TABLE = "spec_revision_source_baselines" as const;

export const SOURCE_BASELINE_VERIFICATION_METHODS = [
  "verified_clean_base",
  "verified_remediation_commit"
] as const;

export type SourceBaselineVerificationMethod =
  (typeof SOURCE_BASELINE_VERIFICATION_METHODS)[number];

export const SOURCE_BASELINE_AUDIT_EVENT_TYPES = {
  VERIFIED: "spec_revision.source_baseline_verified",
  REJECTED: "spec_revision.source_baseline_rejected",
  INVALIDATED: "spec_revision.source_baseline_invalidated"
} as const;

const ALL_BASELINE_AUDIT_EVENT_TYPES = [
  SOURCE_BASELINE_AUDIT_EVENT_TYPES.VERIFIED,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES.REJECTED,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED
] as const;

const GIT_SHA40_PATTERN = /^[0-9a-f]{40}$/;

const MISSING_BASELINE_TABLE_MSG_PATTERN =
  /relation\s+"(?:[^"]+\.)?spec_revision_source_baselines"\s+does\s+not\s+exist/i;

const BASELINE_REV_UNIQUE_CONSTRAINT_NAMES = new Set([
  "uq_source_baselines_one_verified_per_revision",
  "uq_spec_revision_source_baselines_rev"
]);

const BASELINE_IDEM_UNIQUE_CONSTRAINT_NAMES = new Set([
  "uq_source_baselines_idempotency_key",
  "uq_spec_revision_source_baselines_idem"
]);

export interface VerifiedSourceBaselineRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly featureBranch: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly verificationMethod: SourceBaselineVerificationMethod;
  readonly remediationSummary: string | null;
  readonly resolvedInvalidationIds: readonly string[];
  readonly actor: string;
  readonly idempotencyKey: string;
  readonly verifiedAt: string;
}

export interface RejectedBaselineProposalRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly featureBranch: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly verificationMethod: SourceBaselineVerificationMethod;
  readonly reason: string;
  readonly actor: string;
  readonly idempotencyKey: string;
  readonly rejectedAt: string;
}

export interface BaselineQuarantineEventRecord {
  readonly id: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly baselineId: string;
  readonly actor: string;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly quarantinedAt: string;
  readonly invalidatedAt: string;
}

export interface SpecRevisionApprovalStatusSummary {
  readonly hasApproved: boolean;
  readonly hasRejected: boolean;
  readonly approvalCount: number;
}

export interface MissingSourceBaselineRevisionSummary {
  readonly projectId: string;
  readonly projectKey: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly featureBranch: string;
  readonly featureStatus: FeatureStatus;
  readonly activeSpecRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
}

export interface RecordVerifiedSourceBaselineInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly featureBranch: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly verificationMethod: SourceBaselineVerificationMethod;
  readonly remediationSummary?: string | null;
  readonly resolvedInvalidationIds?: readonly string[];
  readonly actor: string;
  readonly idempotencyKey: string;
  readonly lockTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly onLockRetry?: (event: BoundedDbRetryEvent) => void;
}

export interface RecordVerifiedSourceBaselineResult {
  readonly baseline: VerifiedSourceBaselineRecord;
  readonly auditEvent: AuditEventRecord | null;
  readonly idempotentReplay: boolean;
  readonly actorAuthBoundary: SourceBaselineActorAuthBoundary;
}

export interface RecordRejectedBaselineProposalInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly featureBranch: string;
  readonly baselineCommitSha: string;
  readonly baselineTreeSha: string;
  readonly verificationMethod: SourceBaselineVerificationMethod;
  readonly reason: string;
  readonly actor: string;
  readonly idempotencyKey: string;
  readonly lockTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly onLockRetry?: (event: BoundedDbRetryEvent) => void;
}

export interface RecordRejectedBaselineProposalResult {
  readonly rejection: RejectedBaselineProposalRecord;
  readonly auditEvent: AuditEventRecord;
  readonly idempotentReplay: boolean;
  readonly actorAuthBoundary: SourceBaselineActorAuthBoundary;
}

export interface QuarantineSourceBaselineInput {
  readonly id?: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly baselineId: string;
  readonly actor: string;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly lockTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly onLockRetry?: (event: BoundedDbRetryEvent) => void;
}

export interface QuarantineSourceBaselineResult {
  readonly quarantineEvent: BaselineQuarantineEventRecord;
  readonly baseline: VerifiedSourceBaselineRecord;
  readonly auditEvent: AuditEventRecord;
  readonly idempotentReplay: boolean;
  readonly alreadyQuarantined: boolean;
  readonly actorAuthBoundary: SourceBaselineActorAuthBoundary;
}

interface SourceBaselineRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
  readonly feature_branch: string;
  readonly baseline_commit_sha: string;
  readonly baseline_tree_sha: string;
  readonly verification_method: SourceBaselineVerificationMethod;
  readonly remediation_summary: string | null;
  readonly resolved_invalidation_ids_json: readonly string[] | string | null;
  readonly actor: string;
  readonly idempotency_key: string;
  readonly verified_at: Date | string;
}

interface AuditEventRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string | null;
  readonly spec_revision_id: string | null;
  readonly task_id: string | null;
  readonly attempt_id: string | null;
  readonly review_action_id: string | null;
  readonly event_type: string;
  readonly actor: string;
  readonly payload_json: Record<string, unknown> | string;
  readonly created_at: Date | string;
}

interface FeatureLockRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_id: string;
  readonly git_branch: string;
  readonly active_spec_revision_id: string | null;
}

interface SpecRevisionLockRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
}

interface SpecApprovalLockRow {
  readonly id: string;
  readonly decision: SpecApprovalDecision;
}

interface MissingBaselineQueryRow {
  readonly project_id: string;
  readonly project_key: string;
  readonly feature_record_id: string;
  readonly feature_id: string;
  readonly git_branch: string;
  readonly feature_status: FeatureStatus;
  readonly active_spec_revision_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function normalizeGitSha40(value: string, fieldName: string): string {
  const normalized = value.trim().toLowerCase();
  if (!GIT_SHA40_PATTERN.test(normalized)) {
    throw new WorkflowError(
      "WF_INVALID_INPUT",
      `${fieldName} must be a 40-character hexadecimal Git SHA (received ${JSON.stringify(value)}).`
    );
  }
  return normalized;
}

function assertVerificationMethod(method: unknown): SourceBaselineVerificationMethod {
  if (
    typeof method !== "string" ||
    !(SOURCE_BASELINE_VERIFICATION_METHODS as readonly string[]).includes(method)
  ) {
    throw new WorkflowError(
      "WF_INVALID_INPUT",
      `verification_method must be "verified_clean_base" or "verified_remediation_commit" (received ${JSON.stringify(method)}).`
    );
  }
  return method as SourceBaselineVerificationMethod;
}

function normalizeResolvedInvalidationIds(raw: readonly string[] | undefined): readonly string[] {
  if (raw === undefined || raw.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized.sort();
}

function parseJsonStringArray(value: readonly string[] | string | null): readonly string[] {
  if (value === null || value === undefined) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item));
      }
    } catch {
      return [];
    }
  }
  return [];
}

function parsePayloadJson(value: Record<string, unknown> | string): Readonly<Record<string, unknown>> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
    return {};
  }
  return value ?? {};
}

function mapSourceBaselineRow(row: SourceBaselineRow): VerifiedSourceBaselineRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    specRevision: row.spec_revision,
    snapshotHash: row.snapshot_hash,
    featureBranch: row.feature_branch,
    baselineCommitSha: row.baseline_commit_sha,
    baselineTreeSha: row.baseline_tree_sha,
    verificationMethod: row.verification_method,
    remediationSummary: row.remediation_summary ?? null,
    resolvedInvalidationIds: parseJsonStringArray(row.resolved_invalidation_ids_json),
    actor: row.actor,
    idempotencyKey: row.idempotency_key,
    verifiedAt: toIsoTimestamp(row.verified_at)
  };
}

function mapAuditEventRow(row: AuditEventRow): AuditEventRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    reviewActionId: row.review_action_id,
    eventType: row.event_type,
    actor: row.actor,
    payload: parsePayloadJson(row.payload_json),
    createdAt: toIsoTimestamp(row.created_at)
  };
}

function mapRejectedAuditEvent(event: AuditEventRecord): RejectedBaselineProposalRecord {
  const p = event.payload;
  return {
    id: event.id,
    projectId: event.projectId,
    featureRecordId: event.featureRecordId ?? String(p["feature_record_id"] ?? ""),
    specRevisionId: event.specRevisionId ?? String(p["spec_revision_id"] ?? ""),
    specRevision: String(p["spec_revision"] ?? ""),
    snapshotHash: String(p["snapshot_hash"] ?? ""),
    featureBranch: String(p["feature_branch"] ?? ""),
    baselineCommitSha: String(p["baseline_commit_sha"] ?? ""),
    baselineTreeSha: String(p["baseline_tree_sha"] ?? ""),
    verificationMethod:
      p["verification_method"] === "verified_remediation_commit"
        ? "verified_remediation_commit"
        : "verified_clean_base",
    reason: String(p["reason"] ?? ""),
    actor: event.actor,
    idempotencyKey: String(p["idempotency_key"] ?? ""),
    rejectedAt: event.createdAt
  };
}

function mapQuarantineAuditEvent(event: AuditEventRecord): BaselineQuarantineEventRecord {
  const p = event.payload;
  const quarantinedAt =
    typeof p["quarantined_at"] === "string" && p["quarantined_at"].trim().length > 0
      ? p["quarantined_at"]
      : event.createdAt;
  return {
    id: event.id,
    projectId: event.projectId,
    featureRecordId: event.featureRecordId ?? String(p["feature_record_id"] ?? ""),
    specRevisionId: event.specRevisionId ?? String(p["spec_revision_id"] ?? ""),
    baselineId: String(p["baseline_id"] ?? ""),
    actor: event.actor,
    reason: String(p["reason"] ?? ""),
    idempotencyKey: String(p["idempotency_key"] ?? ""),
    quarantinedAt,
    invalidatedAt: event.createdAt
  };
}

interface PgDiagnosticErrorShape {
  readonly code?: unknown;
  readonly pgCode?: unknown;
  readonly table?: unknown;
  readonly constraint?: unknown;
  readonly message?: unknown;
}

function extractPostgresConstraintName(error: unknown): string | undefined {
  if (error instanceof RepositoryError && typeof error.constraint === "string" && error.constraint.length > 0) {
    return error.constraint.trim().toLowerCase();
  }
  if (typeof error === "object" && error !== null) {
    const candidate = error as PgDiagnosticErrorShape;
    if (typeof candidate.constraint === "string" && candidate.constraint.trim().length > 0) {
      return candidate.constraint.trim().toLowerCase();
    }
  }
  return undefined;
}

/**
 * AUDIT-P4T05-03: Returns true ONLY when PostgreSQL SQLSTATE `42P01` (`undefined_table`)
 * specifically identifies `spec_revision_source_baselines` as the missing relation (via
 * structured PG `table` diagnostic when present, or the primary PG undefined-relation message).
 *
 * Unrelated missing tables (`audit_events`, `features`, `projects`, `spec_revisions`,
 * `spec_approvals`) and ambiguous `42P01` errors without relation identity return `false`
 * so they preserve generic `RepositoryError` classification instead of blaming migration 0009.
 */
export function isMissingBaselineSchemaError(error: unknown): boolean {
  const sqlState =
    extractPostgresSqlState(error) ??
    (error instanceof RepositoryError ? error.pgCode : undefined);
  if (sqlState !== "42P01") {
    return false;
  }

  if (typeof error === "object" && error !== null) {
    const candidate = error as PgDiagnosticErrorShape;
    if (typeof candidate.table === "string" && candidate.table.trim().length > 0) {
      return candidate.table.trim().toLowerCase() === SPEC_REVISION_SOURCE_BASELINES_TABLE;
    }
    if (typeof candidate.message === "string" && candidate.message.trim().length > 0) {
      return MISSING_BASELINE_TABLE_MSG_PATTERN.test(candidate.message);
    }
  }

  return false;
}

function rethrowBaselineStorageError(error: unknown, context: string): never {
  if (error instanceof WorkflowError) {
    throw error;
  }
  if (isMissingBaselineSchemaError(error)) {
    throw new WorkflowError(
      "WF_BASELINE_SCHEMA_UNAVAILABLE",
      `PostgreSQL table "${SPEC_REVISION_SOURCE_BASELINES_TABLE}" is unavailable (${context}). ` +
        "Apply approved migration 0009_spec_revision_source_baselines.sql before recording or verifying source baselines; substitute persistence is forbidden."
    );
  }
  throw mapPostgresError(error, context);
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function isExactVerifiedBaselineMatch(
  existing: VerifiedSourceBaselineRecord,
  expected: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly specRevision: string;
    readonly snapshotHash: string;
    readonly featureBranch: string;
    readonly baselineCommitSha: string;
    readonly baselineTreeSha: string;
    readonly verificationMethod: SourceBaselineVerificationMethod;
    readonly remediationSummary: string | null;
    readonly resolvedInvalidationIds: readonly string[];
    readonly actor: string;
  }
): boolean {
  return (
    existing.projectId === expected.projectId &&
    existing.featureRecordId === expected.featureRecordId &&
    existing.specRevisionId === expected.specRevisionId &&
    existing.specRevision === expected.specRevision &&
    existing.snapshotHash === expected.snapshotHash &&
    existing.featureBranch === expected.featureBranch &&
    existing.baselineCommitSha === expected.baselineCommitSha &&
    existing.baselineTreeSha === expected.baselineTreeSha &&
    existing.verificationMethod === expected.verificationMethod &&
    existing.remediationSummary === expected.remediationSummary &&
    sameStringArray(existing.resolvedInvalidationIds, expected.resolvedInvalidationIds) &&
    existing.actor === expected.actor
  );
}

/**
 * Deterministic repository targeting the approved Architecture v1.0 A2
 * `spec_revision_source_baselines` schema contract (P4-T05 Stage 1).
 *
 * Governance & safety guarantees:
 * - Never fabricates substitute persistence when migration 0009 is absent:
 *   SQLSTATE `42P01` specifically identifying `spec_revision_source_baselines` fails closed as
 *   `WF_BASELINE_SCHEMA_UNAVAILABLE`; missing unrelated tables preserve generic `RepositoryError`.
 * - Accepted baselines are immutable append-only records in `spec_revision_source_baselines`
 *   (no UPDATE/DELETE); emergency invalidation appends immutable `audit_events` only.
 * - Rejected baseline proposals are recorded strictly in `audit_events` so they NEVER consume
 *   `UNIQUE (spec_revision_id)` on `spec_revision_source_baselines`.
 * - Global `idempotency_key` checks span revisions, features, projects, and all 3 baseline
 *   decision types without acquiring foreign-feature Tier 4b locks (preserving strict
 *   `T2 -> T3 -> T4a -> T4b -> T9` canonical lock order).
 * - Emergency quarantine runs strictly inside `runEmergencyBaselineQuarantineTransaction()`
 *   (`T2(U) -> T3(U) -> T4a(S) -> T4b(S) -> T9(I)`) with zero `T5 tasks` or `T7 resource_leases` locks.
 * - Stage 1 / Tier B boundary: PostgreSQL-enforced `UNIQUE` / `CHECK` / trigger concurrency
 *   guarantees require separately authorized migration 0009 & Tier B verification
 *   (`BLOCKED_NOT_AUTHORIZED_TIER_B`).
 */
export class SourceBaselineRepository {
  public constructor(private readonly db: TransactionalDatabase) {}

  private executor(tx?: SqlExecutor): SqlExecutor {
    return tx ?? this.db;
  }

  public async getVerifiedSourceBaselineByRevision(
    specRevisionId: string,
    tx?: SqlExecutor
  ): Promise<VerifiedSourceBaselineRecord | undefined> {
    try {
      const res = await this.executor(tx).query<SourceBaselineRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          spec_revision,
          snapshot_hash,
          feature_branch,
          baseline_commit_sha,
          baseline_tree_sha,
          verification_method,
          remediation_summary,
          resolved_invalidation_ids_json,
          actor,
          idempotency_key,
          verified_at
        FROM spec_revision_source_baselines
        WHERE spec_revision_id = $1
        LIMIT 1
        `,
        [specRevisionId]
      );
      return res.rows[0] !== undefined ? mapSourceBaselineRow(res.rows[0]) : undefined;
    } catch (error) {
      rethrowBaselineStorageError(error, "getVerifiedSourceBaselineByRevision");
    }
  }

  public async getVerifiedSourceBaselineById(
    baselineId: string,
    tx?: SqlExecutor
  ): Promise<VerifiedSourceBaselineRecord | undefined> {
    try {
      const res = await this.executor(tx).query<SourceBaselineRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          spec_revision,
          snapshot_hash,
          feature_branch,
          baseline_commit_sha,
          baseline_tree_sha,
          verification_method,
          remediation_summary,
          resolved_invalidation_ids_json,
          actor,
          idempotency_key,
          verified_at
        FROM spec_revision_source_baselines
        WHERE id = $1
        LIMIT 1
        `,
        [baselineId]
      );
      return res.rows[0] !== undefined ? mapSourceBaselineRow(res.rows[0]) : undefined;
    } catch (error) {
      rethrowBaselineStorageError(error, "getVerifiedSourceBaselineById");
    }
  }

  /**
   * Non-locking lookup by global `idempotency_key` (never acquires foreign-feature T4b row locks).
   */
  public async getVerifiedSourceBaselineByIdempotencyKey(
    idempotencyKey: string,
    tx?: SqlExecutor
  ): Promise<VerifiedSourceBaselineRecord | undefined> {
    try {
      const res = await this.executor(tx).query<SourceBaselineRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          spec_revision,
          snapshot_hash,
          feature_branch,
          baseline_commit_sha,
          baseline_tree_sha,
          verification_method,
          remediation_summary,
          resolved_invalidation_ids_json,
          actor,
          idempotency_key,
          verified_at
        FROM spec_revision_source_baselines
        WHERE idempotency_key = $1
        LIMIT 1
        `,
        [idempotencyKey]
      );
      return res.rows[0] !== undefined ? mapSourceBaselineRow(res.rows[0]) : undefined;
    } catch (error) {
      rethrowBaselineStorageError(error, "getVerifiedSourceBaselineByIdempotencyKey");
    }
  }

  public async getSpecRevisionApprovalStatus(
    specRevisionId: string,
    tx?: SqlExecutor
  ): Promise<SpecRevisionApprovalStatusSummary> {
    try {
      const res = await this.executor(tx).query<SpecApprovalLockRow>(
        `
        SELECT id, decision
        FROM spec_approvals
        WHERE spec_revision_id = $1
        ORDER BY id ASC
        `,
        [specRevisionId]
      );
      return {
        hasApproved: res.rows.some((row) => row.decision === "approved"),
        hasRejected: res.rows.some((row) => row.decision === "rejected"),
        approvalCount: res.rows.length
      };
    } catch (error) {
      rethrowBaselineStorageError(error, "getSpecRevisionApprovalStatus");
    }
  }

  public async listPriorRevisionBaselines(
    featureRecordId: string,
    excludeSpecRevisionId: string,
    tx?: SqlExecutor
  ): Promise<readonly VerifiedSourceBaselineRecord[]> {
    try {
      const res = await this.executor(tx).query<SourceBaselineRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          spec_revision,
          snapshot_hash,
          feature_branch,
          baseline_commit_sha,
          baseline_tree_sha,
          verification_method,
          remediation_summary,
          resolved_invalidation_ids_json,
          actor,
          idempotency_key,
          verified_at
        FROM spec_revision_source_baselines
        WHERE feature_record_id = $1
          AND spec_revision_id <> $2
        ORDER BY verified_at DESC, id DESC
        `,
        [featureRecordId, excludeSpecRevisionId]
      );
      return res.rows.map(mapSourceBaselineRow);
    } catch (error) {
      rethrowBaselineStorageError(error, "listPriorRevisionBaselines");
    }
  }

  public async lockSourceBaselineForShare(
    tx: SqlExecutor,
    specRevisionId: string
  ): Promise<VerifiedSourceBaselineRecord | undefined> {
    try {
      const res = await tx.query<SourceBaselineRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          spec_revision,
          snapshot_hash,
          feature_branch,
          baseline_commit_sha,
          baseline_tree_sha,
          verification_method,
          remediation_summary,
          resolved_invalidation_ids_json,
          actor,
          idempotency_key,
          verified_at
        FROM spec_revision_source_baselines
        WHERE spec_revision_id = $1
        ORDER BY id ASC
        FOR SHARE
        `,
        [specRevisionId]
      );
      return res.rows[0] !== undefined ? mapSourceBaselineRow(res.rows[0]) : undefined;
    } catch (error) {
      rethrowBaselineStorageError(error, "lockSourceBaselineForShare");
    }
  }

  /**
   * Produces a canonical Tier 4b `Tier4bSourceBaselineLockHook` compatible with
   * `lockFeatureGovernanceRowsForShare()` and `runEmergencyBaselineQuarantineTransaction()`.
   */
  public createTier4bLockHook(): Tier4bSourceBaselineLockHook {
    return async (tx, context) => {
      if (context.specRevisionId === undefined) {
        return;
      }
      const lockClause = context.lockMode === "FOR UPDATE" ? "FOR UPDATE" : "FOR SHARE";
      try {
        await tx.query(
          `
          SELECT id
          FROM spec_revision_source_baselines
          WHERE spec_revision_id = $1
          ORDER BY id ASC
          ${lockClause}
          `,
          [context.specRevisionId]
        );
      } catch (error) {
        rethrowBaselineStorageError(error, "tier4bSourceBaselineLockHook");
      }
    };
  }

  public async listRejectedProposalsForRevision(
    specRevisionId: string,
    tx?: SqlExecutor
  ): Promise<readonly RejectedBaselineProposalRecord[]> {
    try {
      const res = await this.executor(tx).query<AuditEventRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          task_id,
          attempt_id,
          review_action_id,
          event_type,
          actor,
          payload_json,
          created_at
        FROM audit_events
        WHERE spec_revision_id = $1
          AND event_type = $2
        ORDER BY created_at ASC, id ASC
        `,
        [specRevisionId, SOURCE_BASELINE_AUDIT_EVENT_TYPES.REJECTED]
      );
      return res.rows.map((row) => mapRejectedAuditEvent(mapAuditEventRow(row)));
    } catch (error) {
      rethrowBaselineStorageError(error, "listRejectedProposalsForRevision");
    }
  }

  public async listQuarantineEventsForRevision(
    specRevisionId: string,
    tx?: SqlExecutor
  ): Promise<readonly BaselineQuarantineEventRecord[]> {
    try {
      const res = await this.executor(tx).query<AuditEventRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          task_id,
          attempt_id,
          review_action_id,
          event_type,
          actor,
          payload_json,
          created_at
        FROM audit_events
        WHERE spec_revision_id = $1
          AND event_type = $2
        ORDER BY created_at ASC, id ASC
        `,
        [specRevisionId, SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED]
      );
      return res.rows.map((row) => mapQuarantineAuditEvent(mapAuditEventRow(row)));
    } catch (error) {
      rethrowBaselineStorageError(error, "listQuarantineEventsForRevision");
    }
  }

  /**
   * AUDIT-P4T05-04: Global baseline decision idempotency lookup across ALL three baseline
   * audit event types (`VERIFIED`, `REJECTED`, `INVALIDATED`) and across revisions/features/projects.
   */
  public async listBaselineAuditEventsByIdempotencyKey(
    idempotencyKey: string,
    tx?: SqlExecutor
  ): Promise<readonly AuditEventRecord[]> {
    try {
      const res = await this.executor(tx).query<AuditEventRow>(
        `
        SELECT
          id,
          project_id,
          feature_record_id,
          spec_revision_id,
          task_id,
          attempt_id,
          review_action_id,
          event_type,
          actor,
          payload_json,
          created_at
        FROM audit_events
        WHERE event_type IN ($1, $2, $3)
          AND payload_json->>'idempotency_key' = $4
        ORDER BY created_at ASC, id ASC
        `,
        [
          ALL_BASELINE_AUDIT_EVENT_TYPES[0],
          ALL_BASELINE_AUDIT_EVENT_TYPES[1],
          ALL_BASELINE_AUDIT_EVENT_TYPES[2],
          idempotencyKey
        ]
      );
      return res.rows.map(mapAuditEventRow);
    } catch (error) {
      rethrowBaselineStorageError(error, "listBaselineAuditEventsByIdempotencyKey");
    }
  }

  /**
   * Strictly read-only diagnostic query identifying active feature revisions (including legacy
   * Phase 3 features) that have no accepted A2 `spec_revision_source_baselines` row.
   * Performs ZERO backfill and creates ZERO synthetic approvals.
   */
  public async listActiveRevisionsMissingSourceBaseline(
    projectId?: string,
    tx?: SqlExecutor
  ): Promise<readonly MissingSourceBaselineRevisionSummary[]> {
    try {
      const hasProjectFilter = projectId !== undefined && projectId.trim().length > 0;
      const res = await this.executor(tx).query<MissingBaselineQueryRow>(
        `
        SELECT
          p.id AS project_id,
          p.project_key,
          f.id AS feature_record_id,
          f.feature_id,
          f.git_branch,
          f.status AS feature_status,
          f.active_spec_revision_id,
          sr.spec_revision,
          sr.snapshot_hash
        FROM features f
        JOIN projects p ON p.id = f.project_id
        JOIN spec_revisions sr ON sr.id = f.active_spec_revision_id
        LEFT JOIN spec_revision_source_baselines sb ON sb.spec_revision_id = sr.id
        WHERE f.active_spec_revision_id IS NOT NULL
          AND sb.id IS NULL
          ${hasProjectFilter ? "AND f.project_id = $1" : ""}
        ORDER BY f.created_at ASC, f.id ASC
        `,
        hasProjectFilter ? [projectId] : []
      );
      return res.rows.map((row) => ({
        projectId: row.project_id,
        projectKey: row.project_key,
        featureRecordId: row.feature_record_id,
        featureId: row.feature_id,
        featureBranch: row.git_branch,
        featureStatus: row.feature_status,
        activeSpecRevisionId: row.active_spec_revision_id,
        specRevision: row.spec_revision,
        snapshotHash: row.snapshot_hash
      }));
    } catch (error) {
      rethrowBaselineStorageError(error, "listActiveRevisionsMissingSourceBaseline");
    }
  }

  /**
   * Records an immutable accepted human source-baseline verification row in
   * `spec_revision_source_baselines` and appends a `spec_revision.source_baseline_verified`
   * audit event under canonical lock order `T2(U) -> T3(U) -> T4a(S) -> T4b(U) -> T9(I)`.
   *
   * AUDIT-P4T05-04: Never acquires a foreign feature's Tier 4b lock; enforces global
   * cross-revision / cross-feature / cross-decision idempotency checks and constraint-aware
   * `23505` post-rollback mapping.
   */
  public async recordVerifiedSourceBaseline(
    input: RecordVerifiedSourceBaselineInput
  ): Promise<RecordVerifiedSourceBaselineResult> {
    const actor = assertHumanReviewActor(input.actor);
    const baselineCommitSha = normalizeGitSha40(input.baselineCommitSha, "baseline_commit_sha");
    const baselineTreeSha = normalizeGitSha40(input.baselineTreeSha, "baseline_tree_sha");
    const verificationMethod = assertVerificationMethod(input.verificationMethod);
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "idempotency_key must be non-empty.");
    }
    const featureBranch = input.featureBranch.trim();
    if (featureBranch.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "feature_branch must be non-empty.");
    }
    const remediationSummaryRaw =
      input.remediationSummary !== undefined && input.remediationSummary !== null
        ? input.remediationSummary.trim()
        : null;
    const remediationSummary =
      remediationSummaryRaw !== null && remediationSummaryRaw.length > 0
        ? remediationSummaryRaw
        : null;
    if (verificationMethod === "verified_remediation_commit" && remediationSummary === null) {
      throw new WorkflowError(
        "WF_BASELINE_REMEDIATION_SUMMARY_REQUIRED",
        'verification_method="verified_remediation_commit" requires a non-empty remediation_summary.',
        {
          specRevisionId: input.specRevisionId,
          specRevision: input.expectedSpecRevision,
          baselineCommitSha,
          baselineTreeSha
        }
      );
    }
    const resolvedInvalidationIds = normalizeResolvedInvalidationIds(input.resolvedInvalidationIds);

    const expectedSnapshot = {
      projectId: input.projectId,
      featureRecordId: input.featureRecordId,
      specRevisionId: input.specRevisionId,
      specRevision: input.expectedSpecRevision,
      snapshotHash: input.expectedSnapshotHash,
      featureBranch,
      baselineCommitSha,
      baselineTreeSha,
      verificationMethod,
      remediationSummary,
      resolvedInvalidationIds,
      actor
    };

    try {
      return await runPureDbTransaction(
        this.db,
        async (tx) => {
          // Tier 2: features FOR UPDATE
          const featureRes = await tx.query<FeatureLockRow>(
            `
            SELECT id, project_id, feature_id, git_branch, active_spec_revision_id
            FROM features
            WHERE id = $1
            FOR UPDATE
            `,
            [input.featureRecordId]
          );
          const feature = featureRes.rows[0];
          if (feature === undefined || feature.project_id !== input.projectId) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Feature "${input.featureRecordId}" not found under project "${input.projectId}".`,
              { projectId: input.projectId, featureRecordId: input.featureRecordId }
            );
          }

          // Tier 3: spec_revisions FOR UPDATE
          const revRes = await tx.query<SpecRevisionLockRow>(
            `
            SELECT id, project_id, feature_record_id, spec_revision, snapshot_hash
            FROM spec_revisions
            WHERE id = $1
            FOR UPDATE
            `,
            [input.specRevisionId]
          );
          const revision = revRes.rows[0];
          if (
            revision === undefined ||
            revision.project_id !== input.projectId ||
            revision.feature_record_id !== input.featureRecordId
          ) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Spec revision "${input.specRevisionId}" not found under feature "${input.featureRecordId}".`,
              {
                projectId: input.projectId,
                featureRecordId: input.featureRecordId,
                specRevisionId: input.specRevisionId
              }
            );
          }
          if (revision.spec_revision !== input.expectedSpecRevision) {
            throw new WorkflowError(
              "WF_STALE_SPEC_REVISION",
              `Spec revision mismatch: expected "${input.expectedSpecRevision}", persisted "${revision.spec_revision}".`,
              {
                specRevisionId: revision.id,
                specRevision: revision.spec_revision
              }
            );
          }
          if (revision.snapshot_hash !== input.expectedSnapshotHash) {
            throw new WorkflowError(
              "WF_SPEC_HASH_MISMATCH",
              `Snapshot hash mismatch for spec revision "${revision.spec_revision}".`,
              {
                specRevisionId: revision.id,
                specRevision: revision.spec_revision,
                expectedSnapshotHash: input.expectedSnapshotHash,
                actualSnapshotHash: revision.snapshot_hash
              }
            );
          }
          if (feature.git_branch !== featureBranch) {
            throw new WorkflowError(
              "WF_SOURCE_IDENTITY_MISMATCH",
              `Feature branch mismatch: feature expects "${feature.git_branch}", verification referenced "${featureBranch}".`,
              {
                featureRecordId: feature.id,
                specRevisionId: revision.id,
                baselineCommitSha,
                baselineTreeSha,
                verdict: "SOURCE_IDENTITY_MISMATCH"
              }
            );
          }

          // Tier 4a: spec_approvals (ORDER BY id ASC FOR SHARE) — must be approved and not rejected
          const approvalRes = await tx.query<SpecApprovalLockRow>(
            `
            SELECT id, decision
            FROM spec_approvals
            WHERE spec_revision_id = $1
            ORDER BY id ASC
            FOR SHARE
            `,
            [revision.id]
          );
          const hasApproved = approvalRes.rows.some((row) => row.decision === "approved");
          const hasRejected = approvalRes.rows.some((row) => row.decision === "rejected");
          if (hasRejected) {
            throw new WorkflowError(
              "WF_SPEC_REVISION_REJECTED",
              `Spec revision "${revision.spec_revision}" was rejected and cannot receive a verified source baseline.`,
              { specRevisionId: revision.id, specRevision: revision.spec_revision }
            );
          }
          if (!hasApproved) {
            throw new WorkflowError(
              "WF_SPEC_APPROVAL_REQUIRED",
              `Spec revision "${revision.spec_revision}" must be approved by a human before recording a verified source baseline.`,
              { specRevisionId: revision.id, specRevision: revision.spec_revision }
            );
          }

          // Check active revision (F03): superseded revisions cannot be newly verified as active
          if (feature.active_spec_revision_id !== revision.id) {
            throw new WorkflowError(
              "WF_STALE_SUPERSEDED_REVISION",
              `Spec revision "${revision.spec_revision}" (${revision.id}) is not the active revision (${feature.active_spec_revision_id ?? "none"}) for feature "${feature.feature_id}".`,
              {
                featureRecordId: feature.id,
                specRevisionId: revision.id,
                specRevision: revision.spec_revision,
                ...(feature.active_spec_revision_id !== null
                  ? { activeSpecRevisionId: feature.active_spec_revision_id }
                  : {}),
                verdict: "STALE_SUPERSEDED_REVISION"
              }
            );
          }

          // Tier 4b: lock ONLY THIS revision's baseline row FOR UPDATE (strict T2 -> T3 -> T4a -> T4b order;
          // NEVER acquires FOR UPDATE on a foreign feature/revision row!).
          const existingByRevRes = await tx.query<SourceBaselineRow>(
            `
            SELECT
              id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
              feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method,
              remediation_summary, resolved_invalidation_ids_json, actor, idempotency_key, verified_at
            FROM spec_revision_source_baselines
            WHERE spec_revision_id = $1
            ORDER BY id ASC
            FOR UPDATE
            `,
            [revision.id]
          );
          if (existingByRevRes.rows[0] !== undefined) {
            const existing = mapSourceBaselineRow(existingByRevRes.rows[0]);
            if (existing.idempotencyKey === idempotencyKey) {
              if (!isExactVerifiedBaselineMatch(existing, expectedSnapshot)) {
                throw new WorkflowError(
                  "WF_BASELINE_CONFLICTING_DECISION",
                  `Idempotency key "${idempotencyKey}" was already used for a different source baseline verification.`,
                  {
                    specRevisionId: revision.id,
                    baselineId: existing.id,
                    idempotencyKey
                  }
                );
              }
              return {
                baseline: existing,
                auditEvent: null,
                idempotentReplay: true,
                actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
              };
            }
            throw new WorkflowError(
              "WF_BASELINE_ALREADY_VERIFIED",
              `Spec revision "${revision.spec_revision}" already has an immutable verified source baseline (${existing.id} at ${existing.baselineCommitSha}). Create a new spec revision to change the baseline.`,
              {
                specRevisionId: revision.id,
                specRevision: revision.spec_revision,
                baselineId: existing.id,
                baselineCommitSha: existing.baselineCommitSha,
                baselineTreeSha: existing.baselineTreeSha
              }
            );
          }

          // Non-locking global idempotency check on spec_revision_source_baselines (zero foreign row lock!)
          const existingForeignByKey = await this.getVerifiedSourceBaselineByIdempotencyKey(
            idempotencyKey,
            tx
          );
          if (existingForeignByKey !== undefined) {
            throw new WorkflowError(
              "WF_BASELINE_CONFLICTING_DECISION",
              `Idempotency key "${idempotencyKey}" was already used for a different source baseline verification (baseline=${existingForeignByKey.id}, spec_revision_id=${existingForeignByKey.specRevisionId}).`,
              {
                specRevisionId: revision.id,
                baselineId: existingForeignByKey.id,
                idempotencyKey
              }
            );
          }

          // Global cross-revision / cross-decision audit_events idempotency check
          const priorAuditByKey = await this.listBaselineAuditEventsByIdempotencyKey(
            idempotencyKey,
            tx
          );
          if (priorAuditByKey.length > 0) {
            throw new WorkflowError(
              "WF_BASELINE_CONFLICTING_DECISION",
              `Idempotency key "${idempotencyKey}" was already used for a prior baseline audit decision (${priorAuditByKey[0]!.eventType}, audit_event=${priorAuditByKey[0]!.id}).`,
              {
                specRevisionId: revision.id,
                baselineCommitSha,
                baselineTreeSha,
                idempotencyKey
              }
            );
          }

          // Check rejected proposals for THIS revision (forbid re-submitting rejected commit+tree)
          const priorRejections = await this.listRejectedProposalsForRevision(revision.id, tx);
          for (const rej of priorRejections) {
            if (
              rej.baselineCommitSha === baselineCommitSha &&
              rej.baselineTreeSha === baselineTreeSha
            ) {
              throw new WorkflowError(
                "WF_BASELINE_PROPOSAL_ALREADY_REJECTED",
                `Baseline proposal commit=${baselineCommitSha} tree=${baselineTreeSha} was previously rejected for spec revision "${revision.spec_revision}" (audit_event=${rej.id}); inspect and submit a corrected commit/tree.`,
                {
                  specRevisionId: revision.id,
                  specRevision: revision.spec_revision,
                  baselineCommitSha,
                  baselineTreeSha
                }
              );
            }
          }

          // Insert immutable verified source baseline row (Tier 4b)
          const baselineId = input.id ?? randomUUID();
          const insertBaselineRes = await tx.query<SourceBaselineRow>(
            `
            INSERT INTO spec_revision_source_baselines (
              id,
              project_id,
              feature_record_id,
              spec_revision_id,
              spec_revision,
              snapshot_hash,
              feature_branch,
              baseline_commit_sha,
              baseline_tree_sha,
              verification_method,
              remediation_summary,
              resolved_invalidation_ids_json,
              actor,
              idempotency_key
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
            RETURNING
              id, project_id, feature_record_id, spec_revision_id, spec_revision, snapshot_hash,
              feature_branch, baseline_commit_sha, baseline_tree_sha, verification_method,
              remediation_summary, resolved_invalidation_ids_json, actor, idempotency_key, verified_at
            `,
            [
              baselineId,
              input.projectId,
              input.featureRecordId,
              revision.id,
              revision.spec_revision,
              revision.snapshot_hash,
              featureBranch,
              baselineCommitSha,
              baselineTreeSha,
              verificationMethod,
              remediationSummary,
              JSON.stringify(resolvedInvalidationIds),
              actor,
              idempotencyKey
            ]
          );
          const insertedBaseline = mapSourceBaselineRow(insertBaselineRes.rows[0]!);

          // Tier 9: append immutable audit event
          const auditId = randomUUID();
          const auditPayload = {
            baseline_id: insertedBaseline.id,
            spec_revision_id: revision.id,
            spec_revision: revision.spec_revision,
            snapshot_hash: revision.snapshot_hash,
            feature_branch: featureBranch,
            baseline_commit_sha: baselineCommitSha,
            baseline_tree_sha: baselineTreeSha,
            verification_method: verificationMethod,
            remediation_summary: remediationSummary,
            resolved_invalidation_ids: resolvedInvalidationIds,
            idempotency_key: idempotencyKey,
            actor_auth_boundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
          };
          const auditRes = await tx.query<AuditEventRow>(
            `
            INSERT INTO audit_events (
              id, project_id, feature_record_id, spec_revision_id,
              event_type, actor, payload_json
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
            RETURNING
              id, project_id, feature_record_id, spec_revision_id, task_id,
              attempt_id, review_action_id, event_type, actor, payload_json, created_at
            `,
            [
              auditId,
              input.projectId,
              input.featureRecordId,
              revision.id,
              SOURCE_BASELINE_AUDIT_EVENT_TYPES.VERIFIED,
              actor,
              JSON.stringify(auditPayload)
            ]
          );
          const auditEvent = mapAuditEventRow(auditRes.rows[0]!);

          return {
            baseline: insertedBaseline,
            auditEvent,
            idempotentReplay: false,
            actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
          };
        },
        {
          ...(input.lockTimeoutMs !== undefined ? { lockTimeoutMs: input.lockTimeoutMs } : {}),
          ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
          ...(input.onLockRetry !== undefined ? { onLockRetry: input.onLockRetry } : {})
        }
      );
    } catch (error) {
      // AUDIT-P4T05-04: Post-rollback SQLSTATE 23505 handling strictly AFTER the aborted tx rolled back
      // (never executes queries inside an aborted transaction).
      const sqlState =
        extractPostgresSqlState(error) ??
        (error instanceof RepositoryError ? error.pgCode : undefined);
      if (sqlState === "23505") {
        const constraint = extractPostgresConstraintName(error);
        if (constraint !== undefined && BASELINE_REV_UNIQUE_CONSTRAINT_NAMES.has(constraint)) {
          throw new WorkflowError(
            "WF_BASELINE_ALREADY_VERIFIED",
            `Spec revision "${input.expectedSpecRevision}" already has an immutable verified source baseline (constraint=${constraint}).`,
            {
              specRevisionId: input.specRevisionId,
              specRevision: input.expectedSpecRevision,
              baselineCommitSha,
              baselineTreeSha
            }
          );
        }
        if (constraint !== undefined && BASELINE_IDEM_UNIQUE_CONSTRAINT_NAMES.has(constraint)) {
          // Perform a clean read outside the rolled-back transaction to distinguish exact replay vs conflict
          let committed: VerifiedSourceBaselineRecord | undefined;
          try {
            committed = await this.getVerifiedSourceBaselineByIdempotencyKey(idempotencyKey);
          } catch {
            committed = undefined;
          }
          if (committed !== undefined && isExactVerifiedBaselineMatch(committed, expectedSnapshot)) {
            return {
              baseline: committed,
              auditEvent: null,
              idempotentReplay: true,
              actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
            };
          }
          throw new WorkflowError(
            "WF_BASELINE_CONFLICTING_DECISION",
            `Idempotency key "${idempotencyKey}" conflicted with an existing source baseline verification (constraint=${constraint}).`,
            {
              specRevisionId: input.specRevisionId,
              ...(committed !== undefined ? { baselineId: committed.id } : {}),
              idempotencyKey
            }
          );
        }
      }
      rethrowBaselineStorageError(error, "recordVerifiedSourceBaseline");
    }
  }

  /**
   * Records a human rejection of a proposed source baseline STRICTLY as an immutable
   * `audit_events` record (`spec_revision.source_baseline_rejected`).
   *
   * NEVER inserts into `spec_revision_source_baselines`, so it does NOT consume
   * `UNIQUE (spec_revision_id)` — allowing the human to later verify a corrected
   * commit/tree for the same `spec_revision_id` (Architecture v1.0 Section 6.5).
   */
  public async recordRejectedBaselineProposal(
    input: RecordRejectedBaselineProposalInput
  ): Promise<RecordRejectedBaselineProposalResult> {
    const actor = assertHumanReviewActor(input.actor);
    const baselineCommitSha = normalizeGitSha40(input.baselineCommitSha, "baseline_commit_sha");
    const baselineTreeSha = normalizeGitSha40(input.baselineTreeSha, "baseline_tree_sha");
    const verificationMethod = assertVerificationMethod(input.verificationMethod);
    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new WorkflowError(
        "WF_BASELINE_REJECTION_REASON_REQUIRED",
        "Rejecting a source baseline proposal requires a non-empty reason.",
        {
          specRevisionId: input.specRevisionId,
          specRevision: input.expectedSpecRevision,
          baselineCommitSha,
          baselineTreeSha
        }
      );
    }
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "idempotency_key must be non-empty.");
    }
    const featureBranch = input.featureBranch.trim();
    if (featureBranch.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "feature_branch must be non-empty.");
    }

    try {
      return await runPureDbTransaction(
        this.db,
        async (tx) => {
          // Tier 2: features FOR UPDATE
          const featureRes = await tx.query<FeatureLockRow>(
            `
            SELECT id, project_id, feature_id, git_branch, active_spec_revision_id
            FROM features
            WHERE id = $1
            FOR UPDATE
            `,
            [input.featureRecordId]
          );
          const feature = featureRes.rows[0];
          if (feature === undefined || feature.project_id !== input.projectId) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Feature "${input.featureRecordId}" not found under project "${input.projectId}".`,
              { projectId: input.projectId, featureRecordId: input.featureRecordId }
            );
          }

          // Tier 3: spec_revisions FOR UPDATE
          const revRes = await tx.query<SpecRevisionLockRow>(
            `
            SELECT id, project_id, feature_record_id, spec_revision, snapshot_hash
            FROM spec_revisions
            WHERE id = $1
            FOR UPDATE
            `,
            [input.specRevisionId]
          );
          const revision = revRes.rows[0];
          if (
            revision === undefined ||
            revision.project_id !== input.projectId ||
            revision.feature_record_id !== input.featureRecordId
          ) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `Spec revision "${input.specRevisionId}" not found under feature "${input.featureRecordId}".`,
              {
                projectId: input.projectId,
                featureRecordId: input.featureRecordId,
                specRevisionId: input.specRevisionId
              }
            );
          }
          if (revision.spec_revision !== input.expectedSpecRevision) {
            throw new WorkflowError(
              "WF_STALE_SPEC_REVISION",
              `Spec revision mismatch: expected "${input.expectedSpecRevision}", persisted "${revision.spec_revision}".`,
              { specRevisionId: revision.id, specRevision: revision.spec_revision }
            );
          }
          if (revision.snapshot_hash !== input.expectedSnapshotHash) {
            throw new WorkflowError(
              "WF_SPEC_HASH_MISMATCH",
              `Snapshot hash mismatch for spec revision "${revision.spec_revision}".`,
              {
                specRevisionId: revision.id,
                specRevision: revision.spec_revision,
                expectedSnapshotHash: input.expectedSnapshotHash,
                actualSnapshotHash: revision.snapshot_hash
              }
            );
          }
          if (feature.git_branch !== featureBranch) {
            throw new WorkflowError(
              "WF_SOURCE_IDENTITY_MISMATCH",
              `Feature branch mismatch: feature expects "${feature.git_branch}", rejection referenced "${featureBranch}".`,
              {
                featureRecordId: feature.id,
                specRevisionId: revision.id,
                baselineCommitSha,
                baselineTreeSha,
                verdict: "SOURCE_IDENTITY_MISMATCH"
              }
            );
          }

          // Tier 4a: spec_approvals FOR SHARE
          const approvalRes = await tx.query<SpecApprovalLockRow>(
            `
            SELECT id, decision
            FROM spec_approvals
            WHERE spec_revision_id = $1
            ORDER BY id ASC
            FOR SHARE
            `,
            [revision.id]
          );
          const hasApproved = approvalRes.rows.some((row) => row.decision === "approved");
          const hasRejected = approvalRes.rows.some((row) => row.decision === "rejected");
          if (hasRejected) {
            throw new WorkflowError(
              "WF_SPEC_REVISION_REJECTED",
              `Spec revision "${revision.spec_revision}" was rejected.`,
              { specRevisionId: revision.id, specRevision: revision.spec_revision }
            );
          }
          if (!hasApproved) {
            throw new WorkflowError(
              "WF_SPEC_APPROVAL_REQUIRED",
              `Spec revision "${revision.spec_revision}" must be approved before baseline review.`,
              { specRevisionId: revision.id, specRevision: revision.spec_revision }
            );
          }

          if (feature.active_spec_revision_id !== revision.id) {
            throw new WorkflowError(
              "WF_STALE_SUPERSEDED_REVISION",
              `Spec revision "${revision.spec_revision}" (${revision.id}) is not the active revision.`,
              {
                featureRecordId: feature.id,
                specRevisionId: revision.id,
                specRevision: revision.spec_revision,
                ...(feature.active_spec_revision_id !== null
                  ? { activeSpecRevisionId: feature.active_spec_revision_id }
                  : {}),
                verdict: "STALE_SUPERSEDED_REVISION"
              }
            );
          }

          // Tier 4b: lock ONLY THIS revision's baseline row FOR SHARE (no foreign T4b lock!)
          const existingVerified = await this.lockSourceBaselineForShare(tx, revision.id);
          if (existingVerified !== undefined) {
            if (existingVerified.idempotencyKey === idempotencyKey) {
              throw new WorkflowError(
                "WF_BASELINE_CONFLICTING_DECISION",
                `Idempotency key "${idempotencyKey}" was already used to verify a source baseline.`,
                {
                  specRevisionId: revision.id,
                  baselineId: existingVerified.id,
                  idempotencyKey
                }
              );
            }
            throw new WorkflowError(
              "WF_BASELINE_ALREADY_VERIFIED",
              `Spec revision "${revision.spec_revision}" already has a verified source baseline (${existingVerified.id}); use emergency quarantine/invalidation instead of proposal rejection.`,
              {
                specRevisionId: revision.id,
                specRevision: revision.spec_revision,
                baselineId: existingVerified.id
              }
            );
          }

          // Non-locking global idempotency check on spec_revision_source_baselines (zero foreign lock!)
          const existingVerifiedByKey = await this.getVerifiedSourceBaselineByIdempotencyKey(
            idempotencyKey,
            tx
          );
          if (existingVerifiedByKey !== undefined) {
            throw new WorkflowError(
              "WF_BASELINE_CONFLICTING_DECISION",
              `Idempotency key "${idempotencyKey}" was already used to verify a source baseline (baseline=${existingVerifiedByKey.id}).`,
              {
                specRevisionId: revision.id,
                baselineId: existingVerifiedByKey.id,
                idempotencyKey
              }
            );
          }

          // Global cross-revision / cross-feature / cross-decision audit_events idempotency check
          const priorAuditByKey = await this.listBaselineAuditEventsByIdempotencyKey(
            idempotencyKey,
            tx
          );
          if (priorAuditByKey.length > 0) {
            const first = priorAuditByKey[0]!;
            if (first.eventType !== SOURCE_BASELINE_AUDIT_EVENT_TYPES.REJECTED) {
              throw new WorkflowError(
                "WF_BASELINE_CONFLICTING_DECISION",
                `Idempotency key "${idempotencyKey}" was already used for a "${first.eventType}" baseline decision.`,
                {
                  specRevisionId: revision.id,
                  baselineCommitSha,
                  baselineTreeSha,
                  idempotencyKey
                }
              );
            }
            const rej = mapRejectedAuditEvent(first);
            const exactMatch =
              rej.projectId === input.projectId &&
              rej.featureRecordId === input.featureRecordId &&
              rej.specRevisionId === revision.id &&
              rej.specRevision === revision.spec_revision &&
              rej.snapshotHash === revision.snapshot_hash &&
              rej.featureBranch === featureBranch &&
              rej.baselineCommitSha === baselineCommitSha &&
              rej.baselineTreeSha === baselineTreeSha &&
              rej.verificationMethod === verificationMethod &&
              rej.reason === reason &&
              rej.actor === actor;
            if (!exactMatch) {
              throw new WorkflowError(
                "WF_BASELINE_CONFLICTING_DECISION",
                `Idempotency key "${idempotencyKey}" was already used for a different baseline rejection proposal.`,
                {
                  specRevisionId: revision.id,
                  baselineCommitSha,
                  baselineTreeSha,
                  idempotencyKey
                }
              );
            }
            return {
              rejection: rej,
              auditEvent: first,
              idempotentReplay: true,
              actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
            };
          }

          // Tier 9: append immutable rejection audit event (NEVER inserts into spec_revision_source_baselines)
          const auditId = input.id ?? randomUUID();
          const auditPayload = {
            feature_record_id: input.featureRecordId,
            spec_revision_id: revision.id,
            spec_revision: revision.spec_revision,
            snapshot_hash: revision.snapshot_hash,
            feature_branch: featureBranch,
            baseline_commit_sha: baselineCommitSha,
            baseline_tree_sha: baselineTreeSha,
            verification_method: verificationMethod,
            reason,
            idempotency_key: idempotencyKey,
            actor_auth_boundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
          };
          const insertedRes = await tx.query<AuditEventRow>(
            `
            INSERT INTO audit_events (
              id, project_id, feature_record_id, spec_revision_id,
              event_type, actor, payload_json
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
            RETURNING
              id, project_id, feature_record_id, spec_revision_id, task_id,
              attempt_id, review_action_id, event_type, actor, payload_json, created_at
            `,
            [
              auditId,
              input.projectId,
              input.featureRecordId,
              revision.id,
              SOURCE_BASELINE_AUDIT_EVENT_TYPES.REJECTED,
              actor,
              JSON.stringify(auditPayload)
            ]
          );
          const auditEvent = mapAuditEventRow(insertedRes.rows[0]!);
          return {
            rejection: mapRejectedAuditEvent(auditEvent),
            auditEvent,
            idempotentReplay: false,
            actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
          };
        },
        {
          ...(input.lockTimeoutMs !== undefined ? { lockTimeoutMs: input.lockTimeoutMs } : {}),
          ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
          ...(input.onLockRetry !== undefined ? { onLockRetry: input.onLockRetry } : {})
        }
      );
    } catch (error) {
      rethrowBaselineStorageError(error, "recordRejectedBaselineProposal");
    }
  }

  /**
   * Emergency Source Baseline Quarantine (`P4-CLOSE-F02`, Architecture v1.0 Section 6.6).
   *
   * Operation A (Synchronous Short DB Transaction):
   * - Uses `runEmergencyBaselineQuarantineTransaction()` strictly in order:
   *   `T2 features(U) -> T3 spec_revisions(U) -> T4a spec_approvals(S) -> T4b spec_revision_source_baselines(S) -> T9 audit_events(I)`.
   * - NEVER acquires `T5 tasks` or `T7 resource_leases` locks so running tasks/leases cannot block revocation.
   * - NEVER mutates or deletes `spec_revision_source_baselines`.
   * - AUDIT-P4T05-08: Resets retry-local `lockedBaseline` on every attempt and records `quarantined_at`.
   */
  public async quarantineSourceBaseline(
    input: QuarantineSourceBaselineInput
  ): Promise<QuarantineSourceBaselineResult> {
    const actor = assertHumanReviewActor(input.actor);
    const baselineId = input.baselineId.trim();
    if (baselineId.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "baseline_id must be non-empty.");
    }
    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new WorkflowError(
        "WF_BASELINE_QUARANTINE_REASON_REQUIRED",
        "Emergency baseline quarantine/invalidation requires a non-empty reason.",
        { specRevisionId: input.specRevisionId, baselineId }
      );
    }
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new WorkflowError("WF_INVALID_INPUT", "idempotency_key must be non-empty.");
    }

    let lockedBaseline: VerifiedSourceBaselineRecord | undefined;

    try {
      return await runEmergencyBaselineQuarantineTransaction(
        this.db,
        {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          specRevisionId: input.specRevisionId,
          tier4bLockHook: async (tx, context) => {
            // Reset attempt-local state on every retry attempt (AUDIT-P4T05-08)
            lockedBaseline = undefined;
            if (context.specRevisionId !== undefined) {
              lockedBaseline = await this.lockSourceBaselineForShare(tx, context.specRevisionId);
            }
          },
          ...(input.lockTimeoutMs !== undefined ? { lockTimeoutMs: input.lockTimeoutMs } : {}),
          ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
          ...(input.onLockRetry !== undefined ? { onLockRetry: input.onLockRetry } : {})
        },
        async ({ tx, specRevisionRow }) => {
          const currentBaseline = lockedBaseline;
          if (currentBaseline === undefined) {
            throw new WorkflowError(
              "WF_ENTITY_NOT_FOUND",
              `No verified source baseline exists for spec revision "${specRevisionRow.spec_revision}" (${specRevisionRow.id}).`,
              {
                specRevisionId: specRevisionRow.id,
                specRevision: specRevisionRow.spec_revision,
                baselineId
              }
            );
          }
          if (currentBaseline.id !== baselineId) {
            throw new WorkflowError(
              "WF_SOURCE_IDENTITY_MISMATCH",
              `Baseline ID mismatch for spec revision "${specRevisionRow.spec_revision}": expected "${currentBaseline.id}", received "${baselineId}".`,
              {
                specRevisionId: specRevisionRow.id,
                specRevision: specRevisionRow.spec_revision,
                baselineId
              }
            );
          }

          // Non-locking global idempotency check against verified baselines (zero foreign lock!)
          const existingVerifiedByKey = await this.getVerifiedSourceBaselineByIdempotencyKey(
            idempotencyKey,
            tx
          );
          if (existingVerifiedByKey !== undefined) {
            throw new WorkflowError(
              "WF_BASELINE_CONFLICTING_DECISION",
              `Idempotency key "${idempotencyKey}" was already used to verify source baseline "${existingVerifiedByKey.id}".`,
              {
                specRevisionId: specRevisionRow.id,
                baselineId: currentBaseline.id,
                idempotencyKey
              }
            );
          }

          // Global cross-revision / cross-feature / cross-decision audit_events idempotency check
          const priorAuditByKey = await this.listBaselineAuditEventsByIdempotencyKey(
            idempotencyKey,
            tx
          );
          if (priorAuditByKey.length > 0) {
            const first = priorAuditByKey[0]!;
            if (first.eventType !== SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED) {
              throw new WorkflowError(
                "WF_BASELINE_CONFLICTING_DECISION",
                `Idempotency key "${idempotencyKey}" was already used for a "${first.eventType}" baseline decision.`,
                {
                  specRevisionId: specRevisionRow.id,
                  baselineId: currentBaseline.id,
                  idempotencyKey
                }
              );
            }
            const parsed = mapQuarantineAuditEvent(first);
            const exactMatch =
              parsed.projectId === input.projectId &&
              parsed.featureRecordId === input.featureRecordId &&
              parsed.specRevisionId === specRevisionRow.id &&
              parsed.baselineId === currentBaseline.id &&
              parsed.actor === actor &&
              parsed.reason === reason;
            if (!exactMatch) {
              throw new WorkflowError(
                "WF_BASELINE_CONFLICTING_DECISION",
                `Idempotency key "${idempotencyKey}" was already used for a different baseline quarantine request.`,
                {
                  specRevisionId: specRevisionRow.id,
                  baselineId: currentBaseline.id,
                  idempotencyKey
                }
              );
            }
            return {
              quarantineEvent: parsed,
              baseline: currentBaseline,
              auditEvent: first,
              idempotentReplay: true,
              alreadyQuarantined: true,
              actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
            };
          }

          // Check whether this baseline already has any prior quarantine event (with a different key)
          const priorForRevision = await this.listQuarantineEventsForRevision(
            specRevisionRow.id,
            tx
          );
          const alreadyQuarantined = priorForRevision.some(
            (ev) => ev.baselineId === currentBaseline.id
          );

          // Tier 9: append immutable quarantine audit event (never mutates T4b, never locks T5/T7)
          const auditId = input.id ?? randomUUID();
          const quarantinedAt = new Date().toISOString();
          const auditPayload = {
            baseline_id: currentBaseline.id,
            feature_record_id: input.featureRecordId,
            spec_revision_id: specRevisionRow.id,
            spec_revision: specRevisionRow.spec_revision,
            snapshot_hash: specRevisionRow.snapshot_hash,
            feature_branch: currentBaseline.featureBranch,
            baseline_commit_sha: currentBaseline.baselineCommitSha,
            baseline_tree_sha: currentBaseline.baselineTreeSha,
            actor,
            reason,
            idempotency_key: idempotencyKey,
            quarantined_at: quarantinedAt,
            actor_auth_boundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY,
            emergency_quarantine: true
          };
          const insertedRes = await tx.query<AuditEventRow>(
            `
            INSERT INTO audit_events (
              id, project_id, feature_record_id, spec_revision_id,
              event_type, actor, payload_json
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
            RETURNING
              id, project_id, feature_record_id, spec_revision_id, task_id,
              attempt_id, review_action_id, event_type, actor, payload_json, created_at
            `,
            [
              auditId,
              input.projectId,
              input.featureRecordId,
              specRevisionRow.id,
              SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED,
              actor,
              JSON.stringify(auditPayload)
            ]
          );
          const auditEvent = mapAuditEventRow(insertedRes.rows[0]!);
          return {
            quarantineEvent: mapQuarantineAuditEvent(auditEvent),
            baseline: currentBaseline,
            auditEvent,
            idempotentReplay: false,
            alreadyQuarantined,
            actorAuthBoundary: SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY
          };
        }
      );
    } catch (error) {
      rethrowBaselineStorageError(error, "quarantineSourceBaseline");
    }
  }
}
