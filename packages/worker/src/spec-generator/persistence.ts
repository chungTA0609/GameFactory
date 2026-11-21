import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { ContractValidationError } from "@game-factory/contracts";
import {
  redactSecretsFromText,
  RepositoryError,
  type AccumulatedBudgetUsage,
  type FactoryRepositories,
  type ProviderUsageMetrics,
  type RedactedSecret,
  type TransactionalDatabase
} from "@game-factory/core";
import { SpecGeneratorError, type PartialDiskExportRecoveryInfo } from "./errors.js";
import {
  REQUIRED_SPEC_ARTIFACT_NAMES,
  type ExistingFeatureRevisionLookup,
  type ExportedSpecArtifactFile,
  type PersistedSpecDraftResult,
  type PersistSpecDraftInput,
  type RecordFailedSpecGenerationAuditInput,
  type SpecArtifactFileName,
  type SpecDraftPersistenceAdapter,
  type ValidatedSpecArtifactBundle
} from "./types.js";

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function assertSafeOutputDirectoryPath(targetDir: string): string {
  if (targetDir.trim().length === 0 || targetDir.includes("\0")) {
    throw new Error("outputDirectory must be a non-empty path without NUL bytes.");
  }

  const resolved = resolve(targetDir);
  const root = parse(resolved).root;
  let cursor = resolved;

  while (cursor !== root) {
    let stats;
    try {
      stats = lstatSync(cursor);
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") {
        const parent = dirname(cursor);
        if (parent === cursor) {
          break;
        }
        cursor = parent;
        continue;
      }
      throw error;
    }

    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symlink or junction in outputDirectory path: "${cursor}".`);
    }
    if (cursor === resolved && !stats.isDirectory()) {
      throw new Error(`outputDirectory "${resolved}" already exists and is not a directory.`);
    }

    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  return resolved;
}

function assertNoExistingArtifactFiles(resolvedDir: string): void {
  for (const artifact of REQUIRED_SPEC_ARTIFACT_NAMES) {
    const filePath = join(resolvedDir, artifact);
    try {
      lstatSync(filePath);
      throw new Error(
        `Target artifact file "${filePath}" already exists; immutable spec revisions must never overwrite existing files.`
      );
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Validates `outputDirectory` before invoking the strong LLM so invalid paths,
 * symlink/junction directories, or pre-existing revision files fail fast with 0 tokens spent.
 */
export function validateOutputDirectoryPreFlight(
  outputDirectory: string,
  context: {
    readonly projectId?: string;
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets?: readonly (RedactedSecret | string)[];
  } = {}
): string {
  try {
    const resolved = assertSafeOutputDirectoryPath(outputDirectory);
    assertNoExistingArtifactFiles(resolved);
    return resolved;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid output directory";
    throw new SpecGeneratorError(
      "SPEC_GEN_INVALID_INPUT",
      `Invalid outputDirectory "${outputDirectory}": ${detail}`,
      {
        details: {
          ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        ...(context.knownSecrets !== undefined ? { knownSecrets: context.knownSecrets } : {})
      }
    );
  }
}

/**
 * Exports the four validated draft artifacts to disk AFTER PostgreSQL persistence commits.
 *
 * Conservative filesystem/DB boundary:
 * - Never overwrites existing files (uses atomic `wx` exclusive creation).
 * - Rejects symlink/junction directories.
 * - If any write fails after PostgreSQL has already committed the immutable revision,
 *   throws `SPEC_GEN_ARTIFACT_WRITE_PARTIAL_FAILURE` with explicit recovery metadata
 *   instead of fabricating cross-system atomicity.
 */
export function exportDraftArtifactsToDirectory(input: {
  readonly outputDirectory: string;
  readonly bundle: ValidatedSpecArtifactBundle;
  readonly persistedDraft: PersistedSpecDraftResult;
  readonly usage?: {
    readonly reportedMetrics: ProviderUsageMetrics;
    readonly accumulated: AccumulatedBudgetUsage;
    readonly durationMs: number | null;
  };
  readonly knownSecrets?: readonly (RedactedSecret | string)[];
}): readonly ExportedSpecArtifactFile[] {
  const knownSecrets = input.knownSecrets ?? [];
  const writtenFiles: ExportedSpecArtifactFile[] = [];
  let resolvedDir = input.outputDirectory;
  let currentTargetFile = input.outputDirectory;

  const artifactsToWrite: readonly { readonly name: SpecArtifactFileName; readonly content: string }[] =
    [
      { name: "GDD.md", content: input.bundle.gddMarkdown },
      { name: "TECH_SPEC.md", content: input.bundle.techSpecMarkdown },
      { name: "ASSET_MANIFEST.json", content: input.bundle.assetManifestJson },
      { name: "TASKS.json", content: input.bundle.tasksJson }
    ];

  try {
    resolvedDir = assertSafeOutputDirectoryPath(input.outputDirectory);
    mkdirSync(resolvedDir, { recursive: true });
    assertSafeOutputDirectoryPath(resolvedDir);
    assertNoExistingArtifactFiles(resolvedDir);

    for (const item of artifactsToWrite) {
      const filePath = join(resolvedDir, item.name);
      currentTargetFile = filePath;
      writeFileSync(filePath, item.content, { encoding: "utf8", flag: "wx" });
      writtenFiles.push({
        artifact: item.name,
        filePath,
        sha256: sha256Text(item.content),
        byteLength: Buffer.byteLength(item.content, "utf8")
      });
    }

    return writtenFiles;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "filesystem write failed";
    const recovery: PartialDiskExportRecoveryInfo = {
      dbCommitted: true,
      featureRecordId: input.persistedDraft.feature.id,
      featureId: input.persistedDraft.feature.featureId,
      specRevisionId: input.persistedDraft.revision.id,
      specRevision: input.persistedDraft.revision.specRevision,
      snapshotHash: input.persistedDraft.revision.snapshotHash,
      outputDirectory: resolvedDir,
      writtenFiles: writtenFiles.map((entry) => entry.filePath),
      failedFile: currentTargetFile,
      recoveryGuidance:
        `PostgreSQL already committed immutable draft revision "${input.persistedDraft.revision.specRevision}" (id=${input.persistedDraft.revision.id}, snapshot_hash=${input.persistedDraft.revision.snapshotHash}). Do NOT re-run LLM generation for the same spec_revision; clean up partial files in "${resolvedDir}" and re-export from the persisted revision record.`
    };

    const causeCode = getErrnoCode(error);
    throw new SpecGeneratorError(
      "SPEC_GEN_ARTIFACT_WRITE_PARTIAL_FAILURE",
      `PostgreSQL draft commit succeeded, but exporting artifact "${currentTargetFile}" failed: ${detail}`,
      {
        details: {
          projectId: input.persistedDraft.feature.projectId,
          featureId: input.persistedDraft.feature.featureId,
          specRevision: input.persistedDraft.revision.specRevision,
          partialExportRecovery: recovery,
          ...(input.usage !== undefined ? { usage: input.usage } : {}),
          ...(causeCode !== undefined ? { causeCode } : {})
        },
        knownSecrets
      }
    );
  }
}

/**
 * PostgreSQL draft persistence adapter reusing P0-04 `SpecRevisionRepository`
 * (`importFeatureSpecRevision`) and `AuditUsageLeaseRepository` (`recordToolUsage`,
 * `appendAuditEvent`) inside a single atomic database transaction.
 *
 * Approval invariant:
 * - Never writes to `spec_approvals`.
 * - Never transitions tasks out of `Created`.
 */
export class PostgresSpecDraftPersistenceAdapter implements SpecDraftPersistenceAdapter {
  readonly #db: TransactionalDatabase;
  readonly #repos: FactoryRepositories;

  public constructor(deps: {
    readonly db: TransactionalDatabase;
    readonly repos: FactoryRepositories;
  }) {
    this.#db = deps.db;
    this.#repos = deps.repos;
  }

  public async inspectExistingFeatureAndRevision(
    projectId: string,
    featureId: string,
    specRevision: string
  ): Promise<ExistingFeatureRevisionLookup> {
    try {
      const existingFeature = await this.#repos.projects.getFeatureByKey(projectId, featureId);
      if (existingFeature === undefined) {
        return {
          featureExists: false,
          revisionAlreadyExists: false
        };
      }
      const existingRevision = await this.#repos.specRevisions.getSpecRevisionByKey(
        existingFeature.id,
        specRevision
      );
      return {
        featureExists: true,
        reviewGateMode: existingFeature.reviewGateMode,
        revisionAlreadyExists: existingRevision !== undefined
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "database feature lookup failed";
      const causeCode = error instanceof RepositoryError ? error.code : undefined;
      throw new SpecGeneratorError(
        "SPEC_GEN_PERSISTENCE_FAILED",
        `Failed to inspect existing feature "${featureId}" / revision "${specRevision}" before spec generation: ${detail}`,
        {
          details: {
            projectId,
            featureId,
            specRevision,
            ...(causeCode !== undefined ? { causeCode } : {})
          }
        }
      );
    }
  }

  public async persistDraftRevision(
    input: PersistSpecDraftInput
  ): Promise<PersistedSpecDraftResult> {
    try {
      return await this.#db.withTransaction(async (tx) => {
        const imported = await this.#repos.specRevisions.importFeatureSpecRevision(
          {
            projectId: input.projectId,
            featureId: input.featureId,
            title: input.featureTitle,
            gitBranch: input.gitBranch,
            ...(input.requestedReviewGateMode !== undefined
              ? { requestedReviewGateMode: input.requestedReviewGateMode }
              : {}),
            defaultReviewGateMode: input.defaultReviewGateMode,
            gddContent: input.validatedBundle.gddMarkdown,
            techSpecContent: input.validatedBundle.techSpecMarkdown,
            assetManifest: input.validatedBundle.assetManifest,
            tasksDocument: input.validatedBundle.tasksDocument,
            ...(input.allowedScopePrefixes !== undefined
              ? { allowedScopePrefixes: input.allowedScopePrefixes }
              : {}),
            ...(input.deniedScopePrefixes !== undefined
              ? { deniedScopePrefixes: input.deniedScopePrefixes }
              : {}),
            createdBy: input.createdBy
          },
          tx
        );

        // Verify exact snapshot hash consistency between pre-persistence validation and P0-04 row.
        if (imported.revision.snapshotHash !== input.validatedBundle.digests.snapshotHash) {
          throw new SpecGeneratorError(
            "SPEC_GEN_PERSISTENCE_FAILED",
            `Snapshot hash mismatch during draft persistence: expected ${input.validatedBundle.digests.snapshotHash}, stored ${imported.revision.snapshotHash}.`,
            {
              details: {
                projectId: input.projectId,
                featureId: input.featureId,
                specRevision: input.validatedBundle.specRevision
              }
            }
          );
        }

        // Defense-in-depth: persisted draft metadata must remain strictly unapproved ("draft").
        if (
          imported.revision.gddMetadata.approval_status !== "draft" ||
          imported.revision.techSpecMetadata.approval_status !== "draft"
        ) {
          throw new SpecGeneratorError(
            "SPEC_GEN_PERSISTENCE_FAILED",
            "Refused to commit non-draft specification metadata from Spec Generator (ADR-11).",
            {
              details: {
                projectId: input.projectId,
                featureId: input.featureId,
                specRevision: input.validatedBundle.specRevision
              }
            }
          );
        }

        const usageRecord = await this.#repos.telemetryLeases.recordToolUsage(
          {
            projectId: input.projectId,
            featureRecordId: imported.feature.id,
            specRevisionId: imported.revision.id,
            taskId: null,
            attemptId: null,
            costCategory: "llm",
            handler: "spec_generator",
            provider: input.provider,
            model: input.model,
            toolName: "spec_generator.generate_feature_bundle",
            inputTokens:
              input.usageMetrics.inputTokens === "unknown"
                ? null
                : input.usageMetrics.inputTokens,
            cachedInputTokens:
              input.usageMetrics.cachedInputTokens === "unknown"
                ? null
                : input.usageMetrics.cachedInputTokens,
            outputTokens:
              input.usageMetrics.outputTokens === "unknown"
                ? null
                : input.usageMetrics.outputTokens,
            turnsUsed: input.usageMetrics.turnsUsed,
            estimatedCostUsd: input.usageMetrics.estimatedCostUsd ?? null,
            executionStatus: "succeeded",
            durationMs: input.durationMs,
            idempotencyKey: input.idempotencyKey
          },
          tx
        );

        const auditEvent = await this.#repos.telemetryLeases.appendAuditEvent(
          {
            projectId: input.projectId,
            featureRecordId: imported.feature.id,
            specRevisionId: imported.revision.id,
            eventType: "spec_generator.draft_generated",
            actor: input.createdBy,
            payload: {
              feature_id: input.featureId,
              feature_created: imported.featureCreated,
              spec_revision: imported.revision.specRevision,
              snapshot_hash: imported.revision.snapshotHash,
              review_gate_mode: imported.feature.reviewGateMode,
              approval_status: "draft",
              human_approval_required: true,
              provider: input.provider,
              model: input.model,
              prompt_prefix_version: input.promptPrefix.prefixVersion,
              stable_prefix_hash: input.promptPrefix.stablePrefixHash,
              prompt_caching_enabled: input.promptPrefix.promptCachingEnabled,
              context_aggregate_hash: input.contextAggregateHash,
              task_count: imported.taskCount,
              task_granularity: input.validatedBundle.taskGranularity,
              milestone_task_ids: input.validatedBundle.milestoneTaskIds,
              terminal_task_ids: input.validatedBundle.terminalTaskIds,
              usage_record_id: usageRecord.id,
              input_tokens: usageRecord.inputTokens,
              cached_input_tokens: usageRecord.cachedInputTokens,
              output_tokens: usageRecord.outputTokens,
              turns_used: usageRecord.turnsUsed,
              provider_request_id: input.providerRequestId,
              duration_ms: input.durationMs
            }
          },
          tx
        );

        return {
          feature: imported.feature,
          featureCreated: imported.featureCreated,
          revision: imported.revision,
          taskCount: imported.taskCount,
          usageRecord,
          auditEvent
        };
      });
    } catch (error) {
      if (error instanceof SpecGeneratorError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : "database persistence failed";
      const causeCode =
        error instanceof RepositoryError
          ? error.code
          : error instanceof ContractValidationError
            ? "CONTRACT_VALIDATION_ERROR"
            : undefined;
      throw new SpecGeneratorError(
        "SPEC_GEN_PERSISTENCE_FAILED",
        `Failed to persist immutable draft spec revision "${input.validatedBundle.specRevision}" for feature "${input.featureId}": ${detail}`,
        {
          details: {
            projectId: input.projectId,
            featureId: input.featureId,
            specRevision: input.validatedBundle.specRevision,
            provider: input.provider,
            model: input.model,
            ...(error instanceof ContractValidationError
              ? { diagnostics: error.diagnostics }
              : {}),
            ...(causeCode !== undefined ? { causeCode } : {})
          }
        }
      );
    }
  }

  public async recordFailedGenerationAudit(
    input: RecordFailedSpecGenerationAuditInput
  ): Promise<void> {
    try {
      const existing = await this.#repos.projects.getFeatureByKey(input.projectId, input.featureId);
      await this.#repos.telemetryLeases.appendAuditEvent({
        projectId: input.projectId,
        featureRecordId: existing?.id ?? null,
        specRevisionId: null,
        eventType: "spec_generator.generation_failed",
        actor: input.actor,
        payload: {
          feature_id: input.featureId,
          spec_revision: input.specRevision,
          error_code: input.errorCode,
          reason: redactSecretsFromText(input.reason),
          provider: input.provider,
          model: input.model,
          usage:
            input.usageMetrics !== undefined
              ? {
                  input_tokens:
                    input.usageMetrics.inputTokens === "unknown"
                      ? null
                      : input.usageMetrics.inputTokens,
                  cached_input_tokens:
                    input.usageMetrics.cachedInputTokens === "unknown"
                      ? null
                      : input.usageMetrics.cachedInputTokens,
                  output_tokens:
                    input.usageMetrics.outputTokens === "unknown"
                      ? null
                      : input.usageMetrics.outputTokens,
                  turns_used: input.usageMetrics.turnsUsed
                }
              : null,
          duration_ms: input.durationMs ?? null
        }
      });
    } catch {
      // Best-effort failure telemetry: never mask the original generation/validation/DB error.
    }
  }
}
