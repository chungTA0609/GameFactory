import { createHash } from "node:crypto";
import {
  createDiagnostic,
  validateAssetManifestDocument,
  validateFeatureSpecBundleConsistency,
  validateMarkdownSpecDocument,
  validateTasksDocument,
  type ReviewGateMode,
  type ValidationDiagnostic
} from "@game-factory/contracts";
import {
  computeSpecSnapshotHash,
  redactSecretsFromText,
  type RedactedSecret
} from "@game-factory/core";
import { SpecGeneratorError } from "./errors.js";
import {
  RECOMMENDED_FEATURE_TASK_RANGE,
  type ParsedSpecArtifacts,
  type SpecArtifactDigests,
  type TaskGranularityAssessment,
  type ValidatedSpecArtifactBundle
} from "./types.js";

function sha256Text(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

/**
 * Matches P0-04 SpecRevisionRepository canonical JSON serialization so pre-persistence
 * digests and persisted PostgreSQL snapshot hashes are byte-for-byte identical.
 */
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

function buildTaskGranularityAssessment(
  taskCount: number,
  deviationReason: string | null
): TaskGranularityAssessment {
  const { min, max } = RECOMMENDED_FEATURE_TASK_RANGE;
  const withinRecommendedRange = taskCount >= min && taskCount <= max;
  const advisoryNote = withinRecommendedRange
    ? `Task count (${taskCount}) is within the recommended ${min}-${max} meaningful, human-reviewable tasks per feature guideline.`
    : deviationReason !== null
      ? `Task count (${taskCount}) is outside the recommended ${min}-${max} tasks/feature guideline; rationale provided: ${deviationReason}`
      : `Advisory notice: task count (${taskCount}) is outside the recommended ${min}-${max} tasks/feature guideline and no task_granularity_rationale was provided. This is an advisory design guideline, not a hard schema failure; human reviewer should verify granularity before approval.`;

  return {
    taskCount,
    recommendedMin: min,
    recommendedMax: max,
    withinRecommendedRange,
    deviationReason,
    advisoryNote
  };
}

/**
 * Deterministic validation of all four generated feature artifacts reusing P0-03 contract
 * validators and P0-04 canonical snapshot hashing.
 *
 * Enforces:
 * - Rejection of Factory implementation backlog mixups (`document_type === "factory_implementation_backlog"`).
 * - Draft-only approval boundary on GDD.md and TECH_SPEC.md (`approval_status === "draft"`,
 *   no `approved_by` / `approved_at`, preventing forged approval from untrusted LLM output).
 * - P0-03 schema validation for GDD.md, TECH_SPEC.md, ASSET_MANIFEST.json, and TASKS.json
 *   (including DAG acyclicity, ADR-06 routing, ADR-08 Unity YAML/meta prohibition, ADR-09 budgets,
 *   and per_task / milestone_only review semantics).
 * - Cross-document `feature_id` and immutable `spec_revision` consistency.
 * - Explicit terminal `end_of_feature` human-review marker.
 */
export function validateGeneratedSpecBundle(input: {
  readonly parsed: ParsedSpecArtifacts;
  readonly expectedFeatureId: string;
  readonly expectedSpecRevision: string;
  readonly reviewGateMode: ReviewGateMode;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
  readonly knownSecrets?: readonly (RedactedSecret | string)[];
}): ValidatedSpecArtifactBundle {
  const knownSecrets = input.knownSecrets ?? [];
  const diagnostics: ValidationDiagnostic[] = [];

  // Guard against confusing the Factory implementation backlog with a runtime feature TASKS.json.
  if (
    typeof input.parsed.tasksDocumentRaw === "object" &&
    input.parsed.tasksDocumentRaw !== null &&
    (input.parsed.tasksDocumentRaw as Record<string, unknown>)["document_type"] ===
      "factory_implementation_backlog"
  ) {
    const diag = createDiagnostic(
      "CTR_INVALID_VALUE",
      "tasks.document_type",
      'Refused FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json as a runtime feature TASKS.json; generated TASKS.json must use runtime schema_version="1.0".'
    );
    throw new SpecGeneratorError("SPEC_GEN_VALIDATION_FAILED", diag.message, {
      details: {
        featureId: input.expectedFeatureId,
        specRevision: input.expectedSpecRevision,
        diagnostics: [diag]
      },
      knownSecrets
    });
  }

  // 1. Validate GDD.md via P0-03
  const gddResult = validateMarkdownSpecDocument(input.parsed.gddMarkdown, {
    expectedDocType: "gdd",
    expectedFeatureId: input.expectedFeatureId,
    expectedSpecRevision: input.expectedSpecRevision
  });
  if (!gddResult.ok) {
    for (const d of gddResult.diagnostics) {
      diagnostics.push(createDiagnostic(d.code, `GDD.md:${d.path}`, d.message));
    }
  } else {
    if (gddResult.value.metadata.approval_status !== "draft") {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "GDD.md:$.approval_status",
          `Generated GDD.md MUST set approval_status="draft" (received "${gddResult.value.metadata.approval_status}"); Spec Generator cannot self-approve specifications (ADR-11).`
        )
      );
    }
    if (gddResult.value.metadata.approved_by !== undefined) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_APPROVER",
          "GDD.md:$.approved_by",
          "Generated draft GDD.md MUST NOT include approved_by; human approval is recorded separately."
        )
      );
    }
    if (gddResult.value.metadata.approved_at !== undefined) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "GDD.md:$.approved_at",
          "Generated draft GDD.md MUST NOT include approved_at; human approval is recorded separately."
        )
      );
    }
    if (gddResult.value.body.trim().length === 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "GDD.md:body",
          "Generated GDD.md must contain substantive Markdown design content after frontmatter."
        )
      );
    }
    if (gddResult.value.metadata.content_sha256 !== undefined) {
      const actualBodySha = sha256Text(gddResult.value.body);
      if (gddResult.value.metadata.content_sha256 !== actualBodySha) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            "GDD.md:$.content_sha256",
            `GDD.md frontmatter content_sha256 (${gddResult.value.metadata.content_sha256}) does not match body SHA-256 (${actualBodySha}).`
          )
        );
      }
    }
  }

  // 2. Validate TECH_SPEC.md via P0-03
  const techSpecResult = validateMarkdownSpecDocument(input.parsed.techSpecMarkdown, {
    expectedDocType: "tech_spec",
    expectedFeatureId: input.expectedFeatureId,
    expectedSpecRevision: input.expectedSpecRevision
  });
  if (!techSpecResult.ok) {
    for (const d of techSpecResult.diagnostics) {
      diagnostics.push(createDiagnostic(d.code, `TECH_SPEC.md:${d.path}`, d.message));
    }
  } else {
    if (techSpecResult.value.metadata.approval_status !== "draft") {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "TECH_SPEC.md:$.approval_status",
          `Generated TECH_SPEC.md MUST set approval_status="draft" (received "${techSpecResult.value.metadata.approval_status}"); Spec Generator cannot self-approve specifications (ADR-11).`
        )
      );
    }
    if (techSpecResult.value.metadata.approved_by !== undefined) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_APPROVER",
          "TECH_SPEC.md:$.approved_by",
          "Generated draft TECH_SPEC.md MUST NOT include approved_by; human approval is recorded separately."
        )
      );
    }
    if (techSpecResult.value.metadata.approved_at !== undefined) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "TECH_SPEC.md:$.approved_at",
          "Generated draft TECH_SPEC.md MUST NOT include approved_at; human approval is recorded separately."
        )
      );
    }
    if (techSpecResult.value.body.trim().length === 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "TECH_SPEC.md:body",
          "Generated TECH_SPEC.md must contain substantive Unity-first technical specification content after frontmatter."
        )
      );
    }
    if (techSpecResult.value.metadata.content_sha256 !== undefined) {
      const actualBodySha = sha256Text(techSpecResult.value.body);
      if (techSpecResult.value.metadata.content_sha256 !== actualBodySha) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            "TECH_SPEC.md:$.content_sha256",
            `TECH_SPEC.md frontmatter content_sha256 (${techSpecResult.value.metadata.content_sha256}) does not match body SHA-256 (${actualBodySha}).`
          )
        );
      }
    }
  }

  // 3. Validate ASSET_MANIFEST.json via P0-03
  const assetResult = validateAssetManifestDocument(input.parsed.assetManifestRaw, {
    ...(input.allowedScopePrefixes !== undefined
      ? { allowedScopePrefixes: input.allowedScopePrefixes }
      : {}),
    ...(input.deniedScopePrefixes !== undefined
      ? { deniedScopePrefixes: input.deniedScopePrefixes }
      : {})
  });
  if (!assetResult.ok) {
    for (const d of assetResult.diagnostics) {
      diagnostics.push(createDiagnostic(d.code, `ASSET_MANIFEST.json:${d.path}`, d.message));
    }
  } else {
    if (assetResult.value.document.feature_id !== input.expectedFeatureId) {
      diagnostics.push(
        createDiagnostic(
          "CTR_FEATURE_ID_MISMATCH",
          "ASSET_MANIFEST.json:$.feature_id",
          `ASSET_MANIFEST.json feature_id "${assetResult.value.document.feature_id}" does not match expected feature "${input.expectedFeatureId}".`
        )
      );
    }
    if (assetResult.value.document.spec_revision !== input.expectedSpecRevision) {
      diagnostics.push(
        createDiagnostic(
          "CTR_SPEC_REVISION_MISMATCH",
          "ASSET_MANIFEST.json:$.spec_revision",
          `ASSET_MANIFEST.json spec_revision "${assetResult.value.document.spec_revision}" does not match expected revision "${input.expectedSpecRevision}".`
        )
      );
    }
  }

  // 4. Validate TASKS.json via P0-03 (includes DAG acyclicity, routing, budgets, scope, review gates)
  const tasksResult = validateTasksDocument(input.parsed.tasksDocumentRaw, {
    reviewGateMode: input.reviewGateMode,
    ...(input.allowedScopePrefixes !== undefined
      ? { allowedScopePrefixes: input.allowedScopePrefixes }
      : {}),
    ...(input.deniedScopePrefixes !== undefined
      ? { deniedScopePrefixes: input.deniedScopePrefixes }
      : {})
  });
  if (!tasksResult.ok) {
    for (const d of tasksResult.diagnostics) {
      diagnostics.push(createDiagnostic(d.code, `TASKS.json:${d.path}`, d.message));
    }
  } else {
    if (tasksResult.value.document.feature_id !== input.expectedFeatureId) {
      diagnostics.push(
        createDiagnostic(
          "CTR_FEATURE_ID_MISMATCH",
          "TASKS.json:$.feature_id",
          `TASKS.json feature_id "${tasksResult.value.document.feature_id}" does not match expected feature "${input.expectedFeatureId}".`
        )
      );
    }
    if (tasksResult.value.document.spec_revision !== input.expectedSpecRevision) {
      diagnostics.push(
        createDiagnostic(
          "CTR_SPEC_REVISION_MISMATCH",
          "TASKS.json:$.spec_revision",
          `TASKS.json spec_revision "${tasksResult.value.document.spec_revision}" does not match expected revision "${input.expectedSpecRevision}".`
        )
      );
    }

    const terminalSet = new Set(tasksResult.value.terminalTaskIds);
    const hasTerminalEndOfFeature = tasksResult.value.document.tasks.some(
      (task) => terminalSet.has(task.id) && task.end_of_feature && task.requires_human_review
    );
    if (!hasTerminalEndOfFeature) {
      diagnostics.push(
        createDiagnostic(
          "CTR_MILESTONE_REQUIRED_FOR_MODE",
          "TASKS.json:$.tasks",
          "Generated TASKS.json must mark at least one terminal task with end_of_feature=true and requires_human_review=true."
        )
      );
    }
  }

  // 5. Cross-document consistency via P0-03
  if (gddResult.ok && techSpecResult.ok && assetResult.ok && tasksResult.ok) {
    const consistency = validateFeatureSpecBundleConsistency({
      gdd: gddResult.value.metadata,
      techSpec: techSpecResult.value.metadata,
      assetManifest: assetResult.value.document,
      tasks: tasksResult.value.document
    });
    if (!consistency.ok) {
      diagnostics.push(...consistency.diagnostics);
    }
  }

  if (diagnostics.length > 0 || !gddResult.ok || !techSpecResult.ok || !assetResult.ok || !tasksResult.ok) {
    const redactedDiagnostics = diagnostics.map((d) =>
      createDiagnostic(d.code, d.path, redactSecretsFromText(d.message, knownSecrets))
    );
    const summary = redactedDiagnostics
      .slice(0, 6)
      .map((d) => `[${d.code}] ${d.path}: ${d.message}`)
      .join(" | ");
    throw new SpecGeneratorError(
      "SPEC_GEN_VALIDATION_FAILED",
      `Generated four-artifact specification bundle failed P0-03 validation (${redactedDiagnostics.length} diagnostic(s)): ${summary}`,
      {
        details: {
          featureId: input.expectedFeatureId,
          specRevision: input.expectedSpecRevision,
          diagnostics: redactedDiagnostics
        },
        knownSecrets
      }
    );
  }

  // 6. Compute canonical P0-04 digests and snapshot hash
  const gddSha256 = sha256Text(input.parsed.gddMarkdown);
  const techSpecSha256 = sha256Text(input.parsed.techSpecMarkdown);
  const assetManifestSha256 = sha256Text(canonicalJson(assetResult.value.document));
  const tasksJsonSha256 = sha256Text(canonicalJson(tasksResult.value.document));
  const snapshotHash = computeSpecSnapshotHash({
    featureId: input.expectedFeatureId,
    specRevision: input.expectedSpecRevision,
    gddSha256,
    techSpecSha256,
    assetManifestSha256,
    tasksJsonSha256
  });

  const digests: SpecArtifactDigests = {
    gddSha256,
    techSpecSha256,
    assetManifestSha256,
    tasksJsonSha256,
    snapshotHash
  };

  const taskGranularity = buildTaskGranularityAssessment(
    tasksResult.value.document.tasks.length,
    input.parsed.taskGranularityRationale
  );

  return {
    featureId: input.expectedFeatureId,
    specRevision: input.expectedSpecRevision,
    reviewGateMode: tasksResult.value.effectiveReviewGateMode,
    gddMarkdown: input.parsed.gddMarkdown,
    techSpecMarkdown: input.parsed.techSpecMarkdown,
    assetManifest: assetResult.value.document,
    assetManifestJson: `${JSON.stringify(assetResult.value.document, null, 2)}\n`,
    tasksDocument: tasksResult.value.document,
    tasksJson: `${JSON.stringify(tasksResult.value.document, null, 2)}\n`,
    gddMetadata: gddResult.value.metadata,
    techSpecMetadata: techSpecResult.value.metadata,
    validatedTasks: tasksResult.value,
    digests,
    taskGranularity,
    milestoneTaskIds: tasksResult.value.milestoneTaskIds,
    terminalTaskIds: tasksResult.value.terminalTaskIds
  };
}
