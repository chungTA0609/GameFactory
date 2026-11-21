import { createHash, randomUUID } from "node:crypto";
import {
  ContractValidationError,
  validateAssetManifestDocument,
  validateFeatureSpecBundleConsistency,
  validateMarkdownSpecDocument,
  validateTasksDocument,
  type AssetManifestDocument,
  type RuntimeTasksDocument,
  type SpecDocumentMetadata
} from "@game-factory/contracts";
import { RepositoryError } from "./errors.js";
import type {
  CreateSpecRevisionInput,
  RecordSpecApprovalInput,
  SpecApprovalDecision,
  SpecApprovalRecord,
  SpecRevisionRecord,
  SqlExecutor,
  TransactionalDatabase
} from "./types.js";

const FORBIDDEN_AI_ACTORS = new Set([
  "ai",
  "llm",
  "bot",
  "agent",
  "codex",
  "antigravity",
  "system",
  "auto"
]);

interface SpecRevisionRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
  readonly gdd_sha256: string;
  readonly tech_spec_sha256: string;
  readonly asset_manifest_sha256: string;
  readonly tasks_json_sha256: string;
  readonly gdd_metadata_json: SpecDocumentMetadata;
  readonly tech_spec_metadata_json: SpecDocumentMetadata;
  readonly asset_manifest_json: AssetManifestDocument;
  readonly tasks_json: RuntimeTasksDocument;
  readonly created_by: string;
  readonly created_at: Date | string;
}

interface SpecApprovalRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_record_id: string;
  readonly spec_revision_id: string;
  readonly spec_revision: string;
  readonly snapshot_hash: string;
  readonly decision: SpecApprovalDecision;
  readonly actor: string;
  readonly note: string | null;
  readonly idempotency_key: string;
  readonly decided_at: Date | string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function computeSpecSnapshotHash(parts: {
  readonly featureId: string;
  readonly specRevision: string;
  readonly gddSha256: string;
  readonly techSpecSha256: string;
  readonly assetManifestSha256: string;
  readonly tasksJsonSha256: string;
}): string {
  const payload = [
    `feature_id=${parts.featureId}`,
    `spec_revision=${parts.specRevision}`,
    `gdd_sha256=${parts.gddSha256}`,
    `tech_spec_sha256=${parts.techSpecSha256}`,
    `asset_manifest_sha256=${parts.assetManifestSha256}`,
    `tasks_json_sha256=${parts.tasksJsonSha256}`
  ].join("\n");
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function mapSpecRevisionRow(row: SpecRevisionRow): SpecRevisionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevision: row.spec_revision,
    snapshotHash: row.snapshot_hash,
    gddSha256: row.gdd_sha256,
    techSpecSha256: row.tech_spec_sha256,
    assetManifestSha256: row.asset_manifest_sha256,
    tasksJsonSha256: row.tasks_json_sha256,
    gddMetadata: row.gdd_metadata_json,
    techSpecMetadata: row.tech_spec_metadata_json,
    assetManifest: row.asset_manifest_json,
    tasksDocument: row.tasks_json,
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at)
  };
}

function mapSpecApprovalRow(row: SpecApprovalRow): SpecApprovalRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureRecordId: row.feature_record_id,
    specRevisionId: row.spec_revision_id,
    specRevision: row.spec_revision,
    snapshotHash: row.snapshot_hash,
    decision: row.decision,
    actor: row.actor,
    note: row.note,
    idempotencyKey: row.idempotency_key,
    decidedAt: toIsoString(row.decided_at)
  };
}

export class SpecRevisionRepository {
  readonly #db: TransactionalDatabase;

  public constructor(db: TransactionalDatabase) {
    this.#db = db;
  }

  /**
   * Validates all four feature spec artifacts with FCT-P0-03 contracts, computes an
   * immutable SHA-256 snapshot hash, and atomically persists the spec revision,
   * runtime tasks, DAG dependency edges, and an audit event in one transaction.
   */
  public async createImmutableSpecRevision(
    input: CreateSpecRevisionInput
  ): Promise<SpecRevisionRecord> {
    const gddResult = validateMarkdownSpecDocument(input.gddContent, { expectedDocType: "gdd" });
    if (!gddResult.ok) {
      throw new ContractValidationError(gddResult.diagnostics, "GDD.md validation failed.");
    }

    const techSpecResult = validateMarkdownSpecDocument(input.techSpecContent, {
      expectedDocType: "tech_spec"
    });
    if (!techSpecResult.ok) {
      throw new ContractValidationError(
        techSpecResult.diagnostics,
        "TECH_SPEC.md validation failed."
      );
    }

    const assetResult = validateAssetManifestDocument(input.assetManifest, {
      ...(input.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: input.allowedScopePrefixes }
        : {}),
      ...(input.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: input.deniedScopePrefixes }
        : {})
    });
    if (!assetResult.ok) {
      throw new ContractValidationError(
        assetResult.diagnostics,
        "ASSET_MANIFEST.json validation failed."
      );
    }

    const tasksResult = validateTasksDocument(input.tasksDocument, {
      ...(input.reviewGateMode !== undefined ? { reviewGateMode: input.reviewGateMode } : {}),
      ...(input.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: input.allowedScopePrefixes }
        : {}),
      ...(input.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: input.deniedScopePrefixes }
        : {})
    });
    if (!tasksResult.ok) {
      throw new ContractValidationError(tasksResult.diagnostics, "TASKS.json validation failed.");
    }

    const bundleResult = validateFeatureSpecBundleConsistency({
      gdd: gddResult.value.metadata,
      techSpec: techSpecResult.value.metadata,
      assetManifest: assetResult.value.document,
      tasks: tasksResult.value.document
    });
    if (!bundleResult.ok) {
      throw new ContractValidationError(
        bundleResult.diagnostics,
        "Feature specification bundle consistency check failed."
      );
    }

    const gddSha256 = sha256Text(input.gddContent);
    const techSpecSha256 = sha256Text(input.techSpecContent);
    const assetManifestSha256 = sha256Text(canonicalJson(assetResult.value.document));
    const tasksJsonSha256 = sha256Text(canonicalJson(tasksResult.value.document));
    const snapshotHash = computeSpecSnapshotHash({
      featureId: bundleResult.value.featureId,
      specRevision: bundleResult.value.specRevision,
      gddSha256,
      techSpecSha256,
      assetManifestSha256,
      tasksJsonSha256
    });

    const revisionId = input.id ?? randomUUID();

    return this.#db.withTransaction(async (tx) => {
      const inserted = await tx.query<SpecRevisionRow>(
        `
        INSERT INTO spec_revisions (
          id, project_id, feature_record_id, spec_revision, snapshot_hash,
          gdd_sha256, tech_spec_sha256, asset_manifest_sha256, tasks_json_sha256,
          gdd_metadata_json, tech_spec_metadata_json, asset_manifest_json, tasks_json,
          created_by
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14)
        RETURNING *
        `,
        [
          revisionId,
          input.projectId,
          input.featureRecordId,
          bundleResult.value.specRevision,
          snapshotHash,
          gddSha256,
          techSpecSha256,
          assetManifestSha256,
          tasksJsonSha256,
          JSON.stringify(gddResult.value.metadata),
          JSON.stringify(techSpecResult.value.metadata),
          JSON.stringify(assetResult.value.document),
          JSON.stringify(tasksResult.value.document),
          input.createdBy.trim()
        ]
      );

      const revisionRow = inserted.rows[0];
      if (revisionRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to insert spec revision.");
      }

      const taskIdByKey = new Map<string, string>();
      for (const task of tasksResult.value.document.tasks) {
        const taskUuid = randomUUID();
        taskIdByKey.set(task.id, taskUuid);
        await tx.query(
          `
          INSERT INTO tasks (
            id, project_id, feature_record_id, spec_revision_id, task_key, title,
            kind, complexity, handler, scope_json, acceptance_json, outputs_json,
            max_tokens, max_turns, compile_retries, priority,
            is_milestone, is_end_of_feature, requires_human_review, current_state
          )
          VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb,
            $13, $14, $15, $16,
            $17, $18, $19, 'Created'
          )
          `,
          [
            taskUuid,
            input.projectId,
            input.featureRecordId,
            revisionId,
            task.id,
            task.title ?? null,
            task.kind,
            task.complexity,
            task.handler,
            JSON.stringify(task.scope),
            JSON.stringify(task.acceptance),
            task.outputs !== undefined ? JSON.stringify(task.outputs) : null,
            task.max_tokens,
            task.max_turns,
            task.compile_retries,
            task.priority ?? 100,
            task.milestone,
            task.end_of_feature,
            task.requires_human_review
          ]
        );
      }

      for (const task of tasksResult.value.document.tasks) {
        const taskUuid = taskIdByKey.get(task.id)!;
        for (const depKey of task.depends_on) {
          const depUuid = taskIdByKey.get(depKey);
          if (depUuid === undefined) {
            throw new RepositoryError(
              "DB_INVALID_INPUT",
              `Dependency task "${depKey}" missing when persisting DAG for "${task.id}".`
            );
          }
          await tx.query(
            `
            INSERT INTO task_dependencies (spec_revision_id, task_id, depends_on_task_id)
            VALUES ($1, $2, $3)
            `,
            [revisionId, taskUuid, depUuid]
          );
        }
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, event_type, actor, payload_json
        )
        VALUES ($1, $2, $3, $4, 'spec_revision.created', $5, $6::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          revisionId,
          input.createdBy.trim(),
          JSON.stringify({
            spec_revision: bundleResult.value.specRevision,
            snapshot_hash: snapshotHash,
            task_count: tasksResult.value.document.tasks.length
          })
        ]
      );

      return mapSpecRevisionRow(revisionRow);
    });
  }

  public async getSpecRevisionById(
    id: string,
    executor: SqlExecutor = this.#db
  ): Promise<SpecRevisionRecord | undefined> {
    const result = await executor.query<SpecRevisionRow>(
      "SELECT * FROM spec_revisions WHERE id = $1",
      [id]
    );
    return result.rows[0] !== undefined ? mapSpecRevisionRow(result.rows[0]) : undefined;
  }

  public async getSpecRevisionByKey(
    featureRecordId: string,
    specRevision: string,
    executor: SqlExecutor = this.#db
  ): Promise<SpecRevisionRecord | undefined> {
    const result = await executor.query<SpecRevisionRow>(
      "SELECT * FROM spec_revisions WHERE feature_record_id = $1 AND spec_revision = $2",
      [featureRecordId, specRevision]
    );
    return result.rows[0] !== undefined ? mapSpecRevisionRow(result.rows[0]) : undefined;
  }

  /**
   * Records a human approval or rejection bound to an exact immutable spec revision
   * and snapshot hash (never a mutable 'latest' pointer). Duplicate approvals for the
   * same revision or idempotency key are rejected by database unique constraints.
   */
  public async recordSpecApproval(input: RecordSpecApprovalInput): Promise<SpecApprovalRecord> {
    const actor = input.actor.trim();
    if (actor.length === 0 || FORBIDDEN_AI_ACTORS.has(actor.toLowerCase())) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        `Actor "${input.actor}" is not permitted to record spec approval; human actor required (ADR-11).`
      );
    }

    const approvalId = input.id ?? randomUUID();

    return this.#db.withTransaction(async (tx) => {
      const revisionCheck = await tx.query<{
        id: string;
        spec_revision: string;
        snapshot_hash: string;
      }>(
        `
        SELECT id, spec_revision, snapshot_hash
        FROM spec_revisions
        WHERE id = $1 AND project_id = $2 AND feature_record_id = $3
        `,
        [input.specRevisionId, input.projectId, input.featureRecordId]
      );

      const rev = revisionCheck.rows[0];
      if (rev === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Spec revision "${input.specRevisionId}" not found for feature "${input.featureRecordId}".`
        );
      }

      if (
        rev.spec_revision !== input.expectedSpecRevision ||
        rev.snapshot_hash !== input.expectedSnapshotHash
      ) {
        throw new RepositoryError(
          "DB_INVALID_INPUT",
          `Approval target mismatch: expected revision "${input.expectedSpecRevision}" (${input.expectedSnapshotHash}) does not match stored immutable revision.`
        );
      }

      const inserted = await tx.query<SpecApprovalRow>(
        `
        INSERT INTO spec_approvals (
          id, project_id, feature_record_id, spec_revision_id, spec_revision,
          snapshot_hash, decision, actor, note, idempotency_key
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *
        `,
        [
          approvalId,
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          rev.spec_revision,
          rev.snapshot_hash,
          input.decision,
          actor,
          input.note ?? null,
          input.idempotencyKey
        ]
      );

      const approvalRow = inserted.rows[0];
      if (approvalRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist spec approval.");
      }

      await tx.query(
        `
        INSERT INTO audit_events (
          id, project_id, feature_record_id, spec_revision_id, event_type, actor, payload_json
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
        `,
        [
          randomUUID(),
          input.projectId,
          input.featureRecordId,
          input.specRevisionId,
          `spec_revision.${input.decision}`,
          actor,
          JSON.stringify({
            approval_id: approvalId,
            spec_revision: rev.spec_revision,
            snapshot_hash: rev.snapshot_hash,
            decision: input.decision
          })
        ]
      );

      return mapSpecApprovalRow(approvalRow);
    });
  }

  public async getApprovedSpecRevision(
    specRevisionId: string,
    executor: SqlExecutor = this.#db
  ): Promise<SpecApprovalRecord | undefined> {
    const result = await executor.query<SpecApprovalRow>(
      `
      SELECT * FROM spec_approvals
      WHERE spec_revision_id = $1 AND decision = 'approved'
      LIMIT 1
      `,
      [specRevisionId]
    );
    return result.rows[0] !== undefined ? mapSpecApprovalRow(result.rows[0]) : undefined;
  }
}
