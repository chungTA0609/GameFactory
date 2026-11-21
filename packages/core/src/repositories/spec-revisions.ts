import { createHash, randomUUID } from "node:crypto";
import {
  ContractValidationError,
  createDiagnostic,
  validateAssetManifestDocument,
  validateFeatureSpecBundleConsistency,
  validateMarkdownSpecDocument,
  validateTasksDocument,
  type AssetManifestDocument,
  type ReviewGateMode,
  type RuntimeTasksDocument,
  type SpecDocumentMetadata,
  type ValidationDiagnostic
} from "@game-factory/contracts";
import { RepositoryError } from "./errors.js";
import type {
  CreateSpecRevisionInput,
  FeatureRecord,
  FeatureStatus,
  ImportFeatureSpecRevisionInput,
  ImportFeatureSpecRevisionResult,
  RecordSpecApprovalInput,
  SpecApprovalDecision,
  SpecApprovalRecord,
  SpecRevisionRecord,
  SqlExecutor,
  TransactionalDatabase
} from "./types.js";

const FEATURE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const VALID_REVIEW_GATE_MODES: ReadonlySet<ReviewGateMode> = new Set([
  "per_task",
  "milestone_only"
]);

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

interface FeatureRow {
  readonly id: string;
  readonly project_id: string;
  readonly feature_id: string;
  readonly title: string;
  readonly review_gate_mode: ReviewGateMode;
  readonly git_branch: string;
  readonly status: FeatureStatus;
  readonly active_spec_revision_id?: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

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

interface ValidatedSpecBundle {
  readonly featureId: string;
  readonly specRevision: string;
  readonly gddMetadata: SpecDocumentMetadata;
  readonly techSpecMetadata: SpecDocumentMetadata;
  readonly assetManifest: AssetManifestDocument;
  readonly tasksDocument: RuntimeTasksDocument;
  readonly gddSha256: string;
  readonly techSpecSha256: string;
  readonly assetManifestSha256: string;
  readonly tasksJsonSha256: string;
  readonly snapshotHash: string;
}

function featureImportAdvisoryLockKey(projectId: string, featureId: string): string {
  const digest = createHash("sha256")
    .update(`factory:feature_import:${projectId}:${featureId}`, "utf8")
    .digest();
  // Signed 64-bit integer string compatible with pg_advisory_xact_lock($1::bigint)
  return digest.readBigInt64BE(0).toString();
}

function assertValidReviewGateMode(
  mode: ReviewGateMode | undefined,
  fieldName: string
): void {
  if (mode !== undefined && !VALID_REVIEW_GATE_MODES.has(mode)) {
    throw new RepositoryError(
      "DB_INVALID_INPUT",
      `Invalid ${fieldName} ${JSON.stringify(mode)}: expected "per_task" or "milestone_only".`
    );
  }
}

function assertNotFactoryImplementationBacklog(tasksDocument: unknown): void {
  if (
    typeof tasksDocument === "object" &&
    tasksDocument !== null &&
    (tasksDocument as Record<string, unknown>)["document_type"] ===
      "factory_implementation_backlog"
  ) {
    throw new ContractValidationError(
      [
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "$.document_type",
          'Refused to import FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json as a runtime feature bundle; runtime TASKS.json (schema_version="1.0") is required.'
        )
      ],
      "Factory implementation backlog cannot be imported as a runtime feature TASKS.json."
    );
  }
}

function assertFeatureIdMatchesAllDocuments(
  expectedFeatureId: string,
  docs: {
    readonly gddFeatureId: string;
    readonly techSpecFeatureId: string;
    readonly assetManifestFeatureId: string;
    readonly tasksFeatureId?: string;
  }
): void {
  const diagnostics: ValidationDiagnostic[] = [];
  if (docs.gddFeatureId !== expectedFeatureId) {
    diagnostics.push(
      createDiagnostic(
        "CTR_FEATURE_ID_MISMATCH",
        "gdd.feature_id",
        `GDD.md feature_id "${docs.gddFeatureId}" does not match target feature "${expectedFeatureId}".`
      )
    );
  }
  if (docs.techSpecFeatureId !== expectedFeatureId) {
    diagnostics.push(
      createDiagnostic(
        "CTR_FEATURE_ID_MISMATCH",
        "techSpec.feature_id",
        `TECH_SPEC.md feature_id "${docs.techSpecFeatureId}" does not match target feature "${expectedFeatureId}".`
      )
    );
  }
  if (docs.assetManifestFeatureId !== expectedFeatureId) {
    diagnostics.push(
      createDiagnostic(
        "CTR_FEATURE_ID_MISMATCH",
        "assetManifest.feature_id",
        `ASSET_MANIFEST.json feature_id "${docs.assetManifestFeatureId}" does not match target feature "${expectedFeatureId}".`
      )
    );
  }
  if (docs.tasksFeatureId !== undefined && docs.tasksFeatureId !== expectedFeatureId) {
    diagnostics.push(
      createDiagnostic(
        "CTR_FEATURE_ID_MISMATCH",
        "tasks.feature_id",
        `TASKS.json feature_id "${docs.tasksFeatureId}" does not match target feature "${expectedFeatureId}".`
      )
    );
  }
  if (diagnostics.length > 0) {
    throw new ContractValidationError(
      diagnostics,
      `Specification bundle feature_id mismatch against selected feature "${expectedFeatureId}".`
    );
  }
}

function validateSpecBundle(input: {
  readonly gddContent: string;
  readonly techSpecContent: string;
  readonly assetManifest: unknown;
  readonly tasksDocument: unknown;
  readonly expectedFeatureId?: string;
  readonly reviewGateMode?: ReviewGateMode;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
}): ValidatedSpecBundle {
  assertNotFactoryImplementationBacklog(input.tasksDocument);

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

  if (input.expectedFeatureId !== undefined) {
    assertFeatureIdMatchesAllDocuments(input.expectedFeatureId, {
      gddFeatureId: gddResult.value.metadata.feature_id,
      techSpecFeatureId: techSpecResult.value.metadata.feature_id,
      assetManifestFeatureId: assetResult.value.document.feature_id,
      tasksFeatureId: tasksResult.value.document.feature_id
    });
    if (bundleResult.value.featureId !== input.expectedFeatureId) {
      throw new ContractValidationError(
        [
          createDiagnostic(
            "CTR_FEATURE_ID_MISMATCH",
            "bundle.feature_id",
            `Bundle feature_id "${bundleResult.value.featureId}" does not match target feature "${input.expectedFeatureId}".`
          )
        ],
        `Specification bundle feature_id mismatch against selected feature "${input.expectedFeatureId}".`
      );
    }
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

  return {
    featureId: bundleResult.value.featureId,
    specRevision: bundleResult.value.specRevision,
    gddMetadata: gddResult.value.metadata,
    techSpecMetadata: techSpecResult.value.metadata,
    assetManifest: assetResult.value.document,
    tasksDocument: tasksResult.value.document,
    gddSha256,
    techSpecSha256,
    assetManifestSha256,
    tasksJsonSha256,
    snapshotHash
  };
}

/**
 * Validates all review-gate-independent spec bundle invariants BEFORE opening a database
 * transaction, rejecting Factory backlog mixups, invalid GDD/TECH_SPEC/ASSET_MANIFEST files,
 * and feature_id mismatches across all four documents before any DB interaction occurs.
 */
function preValidateBundleBeforeDb(input: {
  readonly gddContent: string;
  readonly techSpecContent: string;
  readonly assetManifest: unknown;
  readonly tasksDocument: unknown;
  readonly expectedFeatureId?: string;
  readonly reviewGateMode?: ReviewGateMode;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
}): ValidatedSpecBundle | undefined {
  if (input.reviewGateMode !== undefined) {
    return validateSpecBundle(input);
  }

  assertNotFactoryImplementationBacklog(input.tasksDocument);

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

  if (
    typeof input.tasksDocument !== "object" ||
    input.tasksDocument === null ||
    Array.isArray(input.tasksDocument)
  ) {
    throw new ContractValidationError(
      [createDiagnostic("CTR_INVALID_TYPE", "$", "TASKS.json root must be a JSON object.")],
      "TASKS.json validation failed."
    );
  }

  const rawTasksFeatureId = (input.tasksDocument as Record<string, unknown>)["feature_id"];
  if (typeof rawTasksFeatureId !== "string" || !FEATURE_ID_PATTERN.test(rawTasksFeatureId)) {
    throw new ContractValidationError(
      [
        createDiagnostic(
          rawTasksFeatureId === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          "$.feature_id",
          `TASKS.json feature_id must match ${FEATURE_ID_PATTERN.source}.`
        )
      ],
      "TASKS.json validation failed."
    );
  }

  if (input.expectedFeatureId !== undefined) {
    assertFeatureIdMatchesAllDocuments(input.expectedFeatureId, {
      gddFeatureId: gddResult.value.metadata.feature_id,
      techSpecFeatureId: techSpecResult.value.metadata.feature_id,
      assetManifestFeatureId: assetResult.value.document.feature_id,
      tasksFeatureId: rawTasksFeatureId
    });
  }

  return undefined;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapFeatureRow(row: FeatureRow): FeatureRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    featureId: row.feature_id,
    title: row.title,
    reviewGateMode: row.review_gate_mode,
    gitBranch: row.git_branch,
    status: row.status,
    activeSpecRevisionId: row.active_spec_revision_id ?? null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at)
  };
}

export function sha256NormalizedSpecText(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

function sha256Text(text: string): string {
  return sha256NormalizedSpecText(text);
}

export function canonicalSpecJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSpecJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalSpecJson(v)}`).join(",")}}`;
}

function canonicalJson(value: unknown): string {
  return canonicalSpecJson(value);
}

export interface ComputedSpecArtifactDigests {
  readonly gddSha256: string;
  readonly techSpecSha256: string;
  readonly assetManifestSha256: string;
  readonly tasksJsonSha256: string;
  readonly snapshotHash: string;
}

export function computeSpecArtifactDigests(input: {
  readonly featureId: string;
  readonly specRevision: string;
  readonly gddContent: string;
  readonly techSpecContent: string;
  readonly assetManifest: AssetManifestDocument;
  readonly tasksDocument: RuntimeTasksDocument;
}): ComputedSpecArtifactDigests {
  const gddSha256 = sha256NormalizedSpecText(input.gddContent);
  const techSpecSha256 = sha256NormalizedSpecText(input.techSpecContent);
  const assetManifestSha256 = sha256NormalizedSpecText(canonicalSpecJson(input.assetManifest));
  const tasksJsonSha256 = sha256NormalizedSpecText(canonicalSpecJson(input.tasksDocument));
  const snapshotHash = computeSpecSnapshotHash({
    featureId: input.featureId,
    specRevision: input.specRevision,
    gddSha256,
    techSpecSha256,
    assetManifestSha256,
    tasksJsonSha256
  });
  return {
    gddSha256,
    techSpecSha256,
    assetManifestSha256,
    tasksJsonSha256,
    snapshotHash
  };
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

  async #runInTx<T>(
    executor: SqlExecutor | undefined,
    fn: (tx: SqlExecutor) => Promise<T>
  ): Promise<T> {
    if (executor !== undefined) {
      return fn(executor);
    }
    return this.#db.withTransaction(fn);
  }

  async #persistValidatedSpecRevisionInTx(
    tx: SqlExecutor,
    params: {
      readonly revisionId: string;
      readonly projectId: string;
      readonly featureRecordId: string;
      readonly validated: ValidatedSpecBundle;
      readonly createdBy: string;
      readonly reviewGateMode: ReviewGateMode;
      readonly featureCreated: boolean;
    }
  ): Promise<SpecRevisionRecord> {
    const { validated } = params;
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
        params.revisionId,
        params.projectId,
        params.featureRecordId,
        validated.specRevision,
        validated.snapshotHash,
        validated.gddSha256,
        validated.techSpecSha256,
        validated.assetManifestSha256,
        validated.tasksJsonSha256,
        JSON.stringify(validated.gddMetadata),
        JSON.stringify(validated.techSpecMetadata),
        JSON.stringify(validated.assetManifest),
        JSON.stringify(validated.tasksDocument),
        params.createdBy
      ]
    );

    const revisionRow = inserted.rows[0];
    if (revisionRow === undefined) {
      throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to insert spec revision.");
    }

    const taskIdByKey = new Map<string, string>();
    for (const task of validated.tasksDocument.tasks) {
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
          params.projectId,
          params.featureRecordId,
          params.revisionId,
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

    for (const task of validated.tasksDocument.tasks) {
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
          [params.revisionId, taskUuid, depUuid]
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
        params.projectId,
        params.featureRecordId,
        params.revisionId,
        params.createdBy,
        JSON.stringify({
          feature_id: validated.featureId,
          feature_created: params.featureCreated,
          review_gate_mode: params.reviewGateMode,
          spec_revision: validated.specRevision,
          snapshot_hash: validated.snapshotHash,
          task_count: validated.tasksDocument.tasks.length
        })
      ]
    );

    return mapSpecRevisionRow(revisionRow);
  }

  /**
   * Validates all four feature spec artifacts with FCT-P0-03 contracts, verifies feature_id
   * and review_gate_mode consistency against the persisted parent feature row, computes an
   * immutable SHA-256 snapshot hash, and atomically persists the spec revision, runtime tasks,
   * DAG dependency edges, and audit event in one transaction (or caller's transaction executor).
   */
  public async createImmutableSpecRevision(
    input: CreateSpecRevisionInput,
    executor?: SqlExecutor
  ): Promise<SpecRevisionRecord> {
    const createdBy = input.createdBy.trim();
    if (createdBy.length === 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "createdBy must be non-empty.");
    }
    assertValidReviewGateMode(input.reviewGateMode, "reviewGateMode");

    const preValidated = preValidateBundleBeforeDb({
      gddContent: input.gddContent,
      techSpecContent: input.techSpecContent,
      assetManifest: input.assetManifest,
      tasksDocument: input.tasksDocument,
      ...(input.expectedFeatureId !== undefined
        ? { expectedFeatureId: input.expectedFeatureId }
        : {}),
      ...(input.reviewGateMode !== undefined ? { reviewGateMode: input.reviewGateMode } : {}),
      ...(input.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: input.allowedScopePrefixes }
        : {}),
      ...(input.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: input.deniedScopePrefixes }
        : {})
    });

    const revisionId = input.id ?? randomUUID();

    return this.#runInTx(executor, async (tx) => {
      const featureLookup = await tx.query<FeatureRow>(
        `
        SELECT *
        FROM features
        WHERE id = $1 AND project_id = $2
        FOR SHARE
        `,
        [input.featureRecordId, input.projectId]
      );

      const featureRow = featureLookup.rows[0];
      if (featureRow === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Feature record "${input.featureRecordId}" not found in project "${input.projectId}".`
        );
      }

      if (
        input.reviewGateMode !== undefined &&
        input.reviewGateMode !== featureRow.review_gate_mode
      ) {
        throw new RepositoryError(
          "DB_INVALID_INPUT",
          `Feature "${featureRow.feature_id}" already uses review_gate_mode="${featureRow.review_gate_mode}", which conflicts with requested reviewGateMode="${input.reviewGateMode}".`
        );
      }

      const validated =
        preValidated !== undefined &&
        preValidated.featureId === featureRow.feature_id &&
        input.reviewGateMode === featureRow.review_gate_mode
          ? preValidated
          : validateSpecBundle({
              gddContent: input.gddContent,
              techSpecContent: input.techSpecContent,
              assetManifest: input.assetManifest,
              tasksDocument: input.tasksDocument,
              expectedFeatureId: featureRow.feature_id,
              reviewGateMode: featureRow.review_gate_mode,
              ...(input.allowedScopePrefixes !== undefined
                ? { allowedScopePrefixes: input.allowedScopePrefixes }
                : {}),
              ...(input.deniedScopePrefixes !== undefined
                ? { deniedScopePrefixes: input.deniedScopePrefixes }
                : {})
            });

      return this.#persistValidatedSpecRevisionInTx(tx, {
        revisionId,
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        validated,
        createdBy,
        reviewGateMode: featureRow.review_gate_mode,
        featureCreated: false
      });
    });
  }

  /**
   * Atomically imports a four-file runtime feature specification bundle for a new or existing
   * feature in ONE PostgreSQL transaction:
   * - Pre-validates document contracts and feature_id consistency across all 4 files before DB access.
   * - Serializes concurrent imports for the same (projectId, featureId) via pg_advisory_xact_lock.
   * - Preserves existing feature review_gate_mode and rejects conflicting explicit requests instead
   *   of silently ignoring or weakening governance policy.
   * - Creates the feature (when new), immutable spec revision, runtime tasks, DAG dependency edges,
   *   and audit event together so any validation or persistence error rolls back completely.
   */
  public async importFeatureSpecRevision(
    input: ImportFeatureSpecRevisionInput,
    executor?: SqlExecutor
  ): Promise<ImportFeatureSpecRevisionResult> {
    const featureId = input.featureId.trim();
    if (!FEATURE_ID_PATTERN.test(featureId)) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        `Invalid featureId "${input.featureId}": must match ${FEATURE_ID_PATTERN.source}.`
      );
    }

    const title = input.title.trim();
    if (title.length === 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "Feature title must be non-empty.");
    }

    const createdBy = input.createdBy.trim();
    if (createdBy.length === 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "createdBy actor must be non-empty.");
    }

    assertValidReviewGateMode(input.requestedReviewGateMode, "requestedReviewGateMode");
    assertValidReviewGateMode(input.defaultReviewGateMode, "defaultReviewGateMode");

    const gitBranch =
      input.gitBranch !== undefined ? input.gitBranch.trim() : `feat/${featureId}`;
    if (gitBranch.length === 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "gitBranch must be non-empty when provided.");
    }

    // Validate document integrity and feature_id match across all 4 docs BEFORE opening a DB transaction.
    const preValidated = preValidateBundleBeforeDb({
      gddContent: input.gddContent,
      techSpecContent: input.techSpecContent,
      assetManifest: input.assetManifest,
      tasksDocument: input.tasksDocument,
      expectedFeatureId: featureId,
      ...(input.requestedReviewGateMode !== undefined
        ? { reviewGateMode: input.requestedReviewGateMode }
        : {}),
      ...(input.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: input.allowedScopePrefixes }
        : {}),
      ...(input.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: input.deniedScopePrefixes }
        : {})
    });

    const revisionId = input.specRevisionId ?? randomUUID();

    return this.#runInTx(executor, async (tx) => {
      // Serialize concurrent imports targeting the same (projectId, featureId).
      await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
        featureImportAdvisoryLockKey(input.projectId, featureId)
      ]);

      const existingLookup = await tx.query<FeatureRow>(
        `
        SELECT *
        FROM features
        WHERE project_id = $1 AND feature_id = $2
        FOR UPDATE
        `,
        [input.projectId, featureId]
      );

      const existingRow = existingLookup.rows[0];
      let feature: FeatureRecord;
      let featureCreated: boolean;
      let effectiveReviewGateMode: ReviewGateMode;
      let validated: ValidatedSpecBundle;

      if (existingRow !== undefined) {
        if (
          input.requestedReviewGateMode !== undefined &&
          input.requestedReviewGateMode !== existingRow.review_gate_mode
        ) {
          throw new RepositoryError(
            "DB_INVALID_INPUT",
            `Feature "${featureId}" already exists with review_gate_mode="${existingRow.review_gate_mode}", which conflicts with requested --review-gate-mode="${input.requestedReviewGateMode}". Updating review_gate_mode during task import is not authorized because existing revisions and tasks depend on this gate policy; omit --review-gate-mode or supply "${existingRow.review_gate_mode}".`
          );
        }

        effectiveReviewGateMode = existingRow.review_gate_mode;
        validated =
          preValidated !== undefined &&
          input.requestedReviewGateMode === effectiveReviewGateMode
            ? preValidated
            : validateSpecBundle({
                gddContent: input.gddContent,
                techSpecContent: input.techSpecContent,
                assetManifest: input.assetManifest,
                tasksDocument: input.tasksDocument,
                expectedFeatureId: featureId,
                reviewGateMode: effectiveReviewGateMode,
                ...(input.allowedScopePrefixes !== undefined
                  ? { allowedScopePrefixes: input.allowedScopePrefixes }
                  : {}),
                ...(input.deniedScopePrefixes !== undefined
                  ? { deniedScopePrefixes: input.deniedScopePrefixes }
                  : {})
              });

        feature = mapFeatureRow(existingRow);
        featureCreated = false;
      } else {
        effectiveReviewGateMode =
          input.requestedReviewGateMode ?? input.defaultReviewGateMode ?? "per_task";

        // Validate complete bundle BEFORE inserting the new feature row so invalid bundles
        // never create a feature row (and any subsequent failure rolls back atomically).
        validated =
          preValidated !== undefined &&
          input.requestedReviewGateMode === effectiveReviewGateMode
            ? preValidated
            : validateSpecBundle({
                gddContent: input.gddContent,
                techSpecContent: input.techSpecContent,
                assetManifest: input.assetManifest,
                tasksDocument: input.tasksDocument,
                expectedFeatureId: featureId,
                reviewGateMode: effectiveReviewGateMode,
                ...(input.allowedScopePrefixes !== undefined
                  ? { allowedScopePrefixes: input.allowedScopePrefixes }
                  : {}),
                ...(input.deniedScopePrefixes !== undefined
                  ? { deniedScopePrefixes: input.deniedScopePrefixes }
                  : {})
              });

        const featureUuid = input.featureRecordId ?? randomUUID();
        const insertedFeature = await tx.query<FeatureRow>(
          `
          INSERT INTO features (
            id, project_id, feature_id, title, review_gate_mode, git_branch
          )
          VALUES ($1, $2, $3, $4, $5, $6)
          RETURNING *
          `,
          [
            featureUuid,
            input.projectId,
            featureId,
            title,
            effectiveReviewGateMode,
            gitBranch
          ]
        );

        const insertedFeatureRow = insertedFeature.rows[0];
        if (insertedFeatureRow === undefined) {
          throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to insert feature row.");
        }

        feature = mapFeatureRow(insertedFeatureRow);
        featureCreated = true;
      }

      const revision = await this.#persistValidatedSpecRevisionInTx(tx, {
        revisionId,
        projectId: input.projectId,
        featureRecordId: feature.id,
        validated,
        createdBy,
        reviewGateMode: effectiveReviewGateMode,
        featureCreated
      });

      return {
        feature,
        featureCreated,
        revision,
        taskCount: validated.tasksDocument.tasks.length
      };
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

  public async listSpecRevisionsByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly SpecRevisionRecord[]> {
    const result = await executor.query<SpecRevisionRow>(
      `
      SELECT *
      FROM spec_revisions
      WHERE feature_record_id = $1
      ORDER BY created_at DESC, id DESC
      `,
      [featureRecordId]
    );
    return result.rows.map(mapSpecRevisionRow);
  }

  public async listSpecDecisionsByRevision(
    specRevisionId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly SpecApprovalRecord[]> {
    const result = await executor.query<SpecApprovalRow>(
      `
      SELECT *
      FROM spec_approvals
      WHERE spec_revision_id = $1
      ORDER BY decided_at ASC, id ASC
      `,
      [specRevisionId]
    );
    return result.rows.map(mapSpecApprovalRow);
  }

  public async listSpecDecisionsByFeature(
    featureRecordId: string,
    executor: SqlExecutor = this.#db
  ): Promise<readonly SpecApprovalRecord[]> {
    const result = await executor.query<SpecApprovalRow>(
      `
      SELECT *
      FROM spec_approvals
      WHERE feature_record_id = $1
      ORDER BY decided_at DESC, id DESC
      `,
      [featureRecordId]
    );
    return result.rows.map(mapSpecApprovalRow);
  }

  /**
   * Records an immutable human approval or rejection bound to an exact immutable spec revision
   * and snapshot hash (never a mutable 'latest' pointer). Locks the owning feature and revision
   * rows to prevent concurrent conflicting approve/reject races, requires a non-empty rejection
   * reason when decision="rejected", and supports exact idempotency-key replay without ever
   * overwriting an existing decision.
   */
  public async recordSpecApproval(
    input: RecordSpecApprovalInput,
    executor?: SqlExecutor
  ): Promise<SpecApprovalRecord> {
    const actor = input.actor.trim();
    if (actor.length === 0 || FORBIDDEN_AI_ACTORS.has(actor.toLowerCase())) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        `Actor "${input.actor}" is not permitted to record spec approval/rejection; human actor required (ADR-11).`
      );
    }

    if (input.decision !== "approved" && input.decision !== "rejected") {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        `Invalid spec decision ${JSON.stringify(input.decision)}; expected "approved" or "rejected".`
      );
    }

    const expectedSnapshotHash = input.expectedSnapshotHash.trim();
    if (!SHA256_HEX_PATTERN.test(expectedSnapshotHash)) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        `Invalid expectedSnapshotHash "${input.expectedSnapshotHash}": expected 64-character lowercase SHA-256 hex digest.`
      );
    }

    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length === 0) {
      throw new RepositoryError("DB_INVALID_INPUT", "idempotencyKey must be non-empty.");
    }

    const normalizedNote =
      input.note !== undefined && input.note !== null && input.note.trim().length > 0
        ? input.note.trim()
        : null;

    if (input.decision === "rejected" && normalizedNote === null) {
      throw new RepositoryError(
        "DB_INVALID_INPUT",
        'Spec revision rejection requires a non-empty rejection reason ("note").'
      );
    }

    const approvalId = input.id ?? randomUUID();

    return this.#runInTx(executor, async (tx) => {
      // Lock feature first, then revision (consistent lock order across governance & workflow).
      const featureLock = await tx.query<FeatureRow>(
        `
        SELECT *
        FROM features
        WHERE id = $1 AND project_id = $2
        FOR UPDATE
        `,
        [input.featureRecordId, input.projectId]
      );
      const featureRow = featureLock.rows[0];
      if (featureRow === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Feature "${input.featureRecordId}" not found under project "${input.projectId}".`
        );
      }

      const revisionCheck = await tx.query<{
        id: string;
        project_id: string;
        feature_record_id: string;
        spec_revision: string;
        snapshot_hash: string;
      }>(
        `
        SELECT id, project_id, feature_record_id, spec_revision, snapshot_hash
        FROM spec_revisions
        WHERE id = $1
        FOR UPDATE
        `,
        [input.specRevisionId]
      );

      const rev = revisionCheck.rows[0];
      if (rev === undefined) {
        throw new RepositoryError(
          "DB_NOT_FOUND",
          `Spec revision "${input.specRevisionId}" not found for feature "${input.featureRecordId}".`
        );
      }

      if (rev.project_id !== input.projectId || rev.feature_record_id !== input.featureRecordId) {
        throw new RepositoryError(
          "DB_INVALID_INPUT",
          `Spec revision "${input.specRevisionId}" does not belong to feature "${input.featureRecordId}" in project "${input.projectId}".`
        );
      }

      if (
        rev.spec_revision !== input.expectedSpecRevision ||
        rev.snapshot_hash !== expectedSnapshotHash
      ) {
        throw new RepositoryError(
          "DB_INVALID_INPUT",
          `Approval target mismatch: expected revision "${input.expectedSpecRevision}" (${expectedSnapshotHash}) does not match stored immutable revision "${rev.spec_revision}" (${rev.snapshot_hash}).`
        );
      }

      const existingRows = await tx.query<SpecApprovalRow>(
        `
        SELECT *
        FROM spec_approvals
        WHERE spec_revision_id = $1 OR idempotency_key = $2
        ORDER BY decided_at ASC, id ASC
        `,
        [input.specRevisionId, idempotencyKey]
      );

      for (const existing of existingRows.rows) {
        if (existing.idempotency_key === idempotencyKey) {
          const sameRequest =
            existing.spec_revision_id === input.specRevisionId &&
            existing.spec_revision === rev.spec_revision &&
            existing.snapshot_hash === rev.snapshot_hash &&
            existing.decision === input.decision &&
            existing.actor === actor &&
            (existing.note ?? null) === normalizedNote;
          if (sameRequest) {
            return mapSpecApprovalRow(existing);
          }
          throw new RepositoryError(
            "DB_DUPLICATE_CONFLICT",
            `Idempotency key "${idempotencyKey}" already exists for a different spec governance decision.`
          );
        }
      }

      const existingForRevision = existingRows.rows.filter(
        (row) => row.spec_revision_id === input.specRevisionId
      );
      if (existingForRevision.length > 0) {
        const first = existingForRevision[0]!;
        if (first.decision === input.decision) {
          throw new RepositoryError(
            "DB_DUPLICATE_CONFLICT",
            `Spec revision "${rev.spec_revision}" (${rev.snapshot_hash}) has already been ${first.decision} by "${first.actor}" at ${toIsoString(first.decided_at)}.`
          );
        }
        throw new RepositoryError(
          "DB_DUPLICATE_CONFLICT",
          `Conflicting decision "${input.decision}" for spec revision "${rev.spec_revision}": revision was already "${first.decision}" by "${first.actor}" at ${toIsoString(first.decided_at)}.`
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
          normalizedNote,
          idempotencyKey
        ]
      );

      const approvalRow = inserted.rows[0];
      if (approvalRow === undefined) {
        throw new RepositoryError("DB_TRANSACTION_FAILED", "Failed to persist spec approval.");
      }

      if (input.manageFeatureState !== false) {
        if (input.decision === "approved") {
          const currentActiveId = featureRow.active_spec_revision_id ?? null;
          if (currentActiveId !== null && currentActiveId !== rev.id) {
            throw new RepositoryError(
              "DB_CONSTRAINT_VIOLATION",
              `Feature "${featureRow.feature_id}" already has active approved spec revision "${currentActiveId}". Use SpecRevisionGovernanceService.approveSpecRevision to safely switch active revisions and invalidate dependent tasks.`
            );
          }
          await tx.query(
            `
            UPDATE features
            SET
              active_spec_revision_id = $1,
              status = CASE WHEN status IN ('spec_pending', 'blocked') THEN 'spec_approved' ELSE status END,
              updated_at = NOW()
            WHERE id = $2
            `,
            [rev.id, featureRow.id]
          );
        } else if ((featureRow.active_spec_revision_id ?? null) === null) {
          await tx.query(
            `
            UPDATE features
            SET
              status = CASE WHEN status = 'spec_pending' THEN 'blocked' ELSE status END,
              updated_at = NOW()
            WHERE id = $1
            `,
            [featureRow.id]
          );
        }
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
            decision: input.decision,
            note: normalizedNote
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
      SELECT *
      FROM spec_approvals
      WHERE spec_revision_id = $1
      ORDER BY decided_at ASC, id ASC
      `,
      [specRevisionId]
    );
    // Fail closed if ANY rejection row exists on this immutable spec revision.
    if (result.rows.some((row) => row.decision === "rejected")) {
      return undefined;
    }
    const approvedRow = result.rows.find((row) => row.decision === "approved");
    return approvedRow !== undefined ? mapSpecApprovalRow(approvedRow) : undefined;
  }
}
