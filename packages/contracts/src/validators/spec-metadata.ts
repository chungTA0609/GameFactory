import {
  ContractValidationError,
  createDiagnostic,
  failResult,
  okResult,
  type ValidationDiagnostic,
  type ValidationResult
} from "./errors.js";
import { SUPPORTED_RUNTIME_SCHEMA_VERSION } from "./schemas.js";

const FEATURE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SPEC_REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{3,127}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const PLACEHOLDER_REVISION_PATTERN = /^<[^>]+>$|\b(REPLACE_ME|CHANGE_ME|TODO)\b/i;

const MUTABLE_REVISION_ALIASES = new Set([
  "latest",
  "head",
  "current",
  "main",
  "master",
  "default",
  "draft",
  "wip",
  "unapproved"
]);

const FORBIDDEN_AI_APPROVERS = new Set([
  "ai",
  "llm",
  "bot",
  "agent",
  "codex",
  "antigravity",
  "system",
  "auto"
]);

export const SPEC_DOC_TYPES = ["gdd", "tech_spec"] as const;
export type SpecDocType = (typeof SPEC_DOC_TYPES)[number];

export const SPEC_APPROVAL_STATUSES = [
  "draft",
  "approved",
  "rejected",
  "superseded"
] as const;
export type SpecApprovalStatus = (typeof SPEC_APPROVAL_STATUSES)[number];

const ALLOWED_METADATA_KEYS = new Set([
  "schema_version",
  "doc_type",
  "feature_id",
  "spec_revision",
  "content_sha256",
  "approval_status",
  "approved_by",
  "approved_at"
]);

export interface SpecDocumentMetadata {
  readonly schema_version: typeof SUPPORTED_RUNTIME_SCHEMA_VERSION;
  readonly doc_type: SpecDocType;
  readonly feature_id: string;
  readonly spec_revision: string;
  readonly content_sha256?: string;
  readonly approval_status: SpecApprovalStatus;
  readonly approved_by?: string;
  readonly approved_at?: string;
}

export interface ValidateSpecMetadataOptions {
  readonly expectedDocType?: SpecDocType;
  readonly expectedFeatureId?: string;
  readonly expectedSpecRevision?: string;
  /** When true, enforces approval_status === "approved" with human approver + timestamp. */
  readonly requireApproved?: boolean;
}

export interface FeatureSpecBundleInput {
  readonly gdd: SpecDocumentMetadata;
  readonly techSpec: SpecDocumentMetadata;
  readonly assetManifest: {
    readonly feature_id: string;
    readonly spec_revision: string;
    readonly assets?: readonly { readonly id: string }[];
  };
  readonly tasks: {
    readonly feature_id: string;
    readonly spec_revision: string;
    readonly tasks?: readonly { readonly id: string; readonly asset_ids?: readonly string[] }[];
  };
}

export interface FeatureSpecBundleSummary {
  readonly featureId: string;
  readonly specRevision: string;
  readonly approved: boolean;
}

export function validateImmutableSpecRevision(
  raw: unknown,
  path: string
): ValidationDiagnostic[] {
  if (raw === undefined) {
    return [createDiagnostic("CTR_MISSING_REQUIRED", path, 'Missing required "spec_revision".')];
  }
  if (typeof raw !== "string") {
    return [createDiagnostic("CTR_INVALID_TYPE", path, "spec_revision must be a string.")];
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed !== raw) {
    return [
      createDiagnostic(
        "CTR_INVALID_VALUE",
        path,
        "spec_revision must be a non-empty string without leading/trailing whitespace."
      )
    ];
  }
  if (MUTABLE_REVISION_ALIASES.has(trimmed.toLowerCase())) {
    return [
      createDiagnostic(
        "CTR_MUTABLE_SPEC_REVISION_FORBIDDEN",
        path,
        `Mutable revision pointer "${trimmed}" is forbidden; bind specifications to an immutable revision ID or hash.`
      )
    ];
  }
  if (PLACEHOLDER_REVISION_PATTERN.test(trimmed)) {
    return [
      createDiagnostic(
        "CTR_INVALID_VALUE",
        path,
        `Unreplaced placeholder "${trimmed}" cannot be used as spec_revision.`
      )
    ];
  }
  if (!SPEC_REVISION_PATTERN.test(trimmed)) {
    return [
      createDiagnostic(
        "CTR_INVALID_VALUE",
        path,
        `spec_revision "${trimmed}" must match ${SPEC_REVISION_PATTERN.source}.`
      )
    ];
  }
  return [];
}

/**
 * Extracts leading `--- ... ---` frontmatter metadata from GDD.md or TECH_SPEC.md
 * without external dependencies.
 */
export function parseMarkdownSpecFrontmatter(
  markdownContent: string
): ValidationResult<{ readonly metadata: Record<string, string>; readonly body: string }> {
  const normalized = markdownContent.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return failResult([
      createDiagnostic(
        "CTR_INVALID_FRONTMATTER",
        "$",
        'Specification Markdown must begin with a "---" metadata frontmatter header linking it to an immutable spec_revision.'
      )
    ]);
  }

  const endMarkerIndex = normalized.indexOf("\n---\n", 4);
  const endMarkerAtEof =
    endMarkerIndex === -1 && normalized.endsWith("\n---")
      ? normalized.length - 4
      : endMarkerIndex;

  if (endMarkerAtEof === -1) {
    return failResult([
      createDiagnostic(
        "CTR_INVALID_FRONTMATTER",
        "$",
        'Unterminated frontmatter block; expected closing "---" line.'
      )
    ]);
  }

  const headerBlock = normalized.slice(4, endMarkerAtEof);
  const body =
    endMarkerIndex === -1 ? "" : normalized.slice(endMarkerIndex + "\n---\n".length);

  const metadata: Record<string, string> = {};
  const diagnostics: ValidationDiagnostic[] = [];
  const lines = headerBlock.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_FRONTMATTER",
          `frontmatter[line ${i + 2}]`,
          `Invalid metadata line "${line}"; expected "key: value".`
        )
      );
      continue;
    }
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key in metadata) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_FRONTMATTER",
          `frontmatter.${key}`,
          `Duplicate metadata key "${key}" in frontmatter.`
        )
      );
      continue;
    }
    metadata[key] = value;
  }

  if (diagnostics.length > 0) {
    return failResult(diagnostics);
  }

  return okResult({ metadata, body });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateSpecDocumentMetadata(
  input: unknown,
  options: ValidateSpecMetadataOptions = {}
): ValidationResult<SpecDocumentMetadata> {
  const diagnostics: ValidationDiagnostic[] = [];

  if (!isPlainObject(input)) {
    return failResult([
      createDiagnostic("CTR_INVALID_TYPE", "$", "Spec metadata must be an object.")
    ]);
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) {
      diagnostics.push(
        createDiagnostic("CTR_UNKNOWN_KEY", `$.${key}`, `Unknown spec metadata key "${key}".`)
      );
    }
  }

  const schemaVersion = input["schema_version"];
  if (schemaVersion === undefined) {
    diagnostics.push(
      createDiagnostic("CTR_MISSING_REQUIRED", "$.schema_version", 'Missing required "schema_version".')
    );
  } else if (schemaVersion !== SUPPORTED_RUNTIME_SCHEMA_VERSION) {
    diagnostics.push(
      createDiagnostic(
        "CTR_UNSUPPORTED_SCHEMA_VERSION",
        "$.schema_version",
        `Unsupported schema_version ${JSON.stringify(schemaVersion)}; expected "${SUPPORTED_RUNTIME_SCHEMA_VERSION}".`
      )
    );
  }

  const docType = input["doc_type"];
  const validDocType =
    typeof docType === "string" && (SPEC_DOC_TYPES as readonly string[]).includes(docType);
  if (!validDocType) {
    diagnostics.push(
      createDiagnostic(
        docType === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
        "$.doc_type",
        `doc_type must be one of: ${SPEC_DOC_TYPES.join(", ")}.`
      )
    );
  } else if (options.expectedDocType !== undefined && docType !== options.expectedDocType) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        "$.doc_type",
        `Expected doc_type "${options.expectedDocType}" (received "${docType}").`
      )
    );
  }

  const featureId = input["feature_id"];
  if (typeof featureId !== "string" || !FEATURE_ID_PATTERN.test(featureId)) {
    diagnostics.push(
      createDiagnostic(
        featureId === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
        "$.feature_id",
        `feature_id must match ${FEATURE_ID_PATTERN.source}.`
      )
    );
  } else if (options.expectedFeatureId !== undefined && featureId !== options.expectedFeatureId) {
    diagnostics.push(
      createDiagnostic(
        "CTR_FEATURE_ID_MISMATCH",
        "$.feature_id",
        `feature_id "${featureId}" does not match expected feature "${options.expectedFeatureId}".`
      )
    );
  }

  const specRevision = input["spec_revision"];
  diagnostics.push(...validateImmutableSpecRevision(specRevision, "$.spec_revision"));
  if (
    options.expectedSpecRevision !== undefined &&
    typeof specRevision === "string" &&
    specRevision !== options.expectedSpecRevision
  ) {
    diagnostics.push(
      createDiagnostic(
        "CTR_SPEC_REVISION_MISMATCH",
        "$.spec_revision",
        `spec_revision "${specRevision}" does not match expected revision "${options.expectedSpecRevision}".`
      )
    );
  }

  let contentSha256: string | undefined;
  if (input["content_sha256"] !== undefined) {
    const hash = input["content_sha256"];
    if (typeof hash !== "string" || !SHA256_HEX_PATTERN.test(hash)) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "$.content_sha256",
          "content_sha256 must be a 64-character lowercase SHA-256 hex digest."
        )
      );
    } else {
      contentSha256 = hash;
    }
  }

  const approvalStatus = input["approval_status"];
  const validStatus =
    typeof approvalStatus === "string" &&
    (SPEC_APPROVAL_STATUSES as readonly string[]).includes(approvalStatus);
  if (!validStatus) {
    diagnostics.push(
      createDiagnostic(
        approvalStatus === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
        "$.approval_status",
        `approval_status must be one of: ${SPEC_APPROVAL_STATUSES.join(", ")}.`
      )
    );
  } else if (options.requireApproved && approvalStatus !== "approved") {
    diagnostics.push(
      createDiagnostic(
        "CTR_SPEC_APPROVAL_REQUIRED",
        "$.approval_status",
        `Specification must have approval_status "approved" before production (received "${approvalStatus}").`
      )
    );
  }

  let approvedBy: string | undefined;
  if (input["approved_by"] !== undefined) {
    const rawApprover = input["approved_by"];
    if (typeof rawApprover !== "string" || rawApprover.trim().length === 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_APPROVER",
          "$.approved_by",
          "approved_by must be a non-empty human approver identifier."
        )
      );
    } else if (FORBIDDEN_AI_APPROVERS.has(rawApprover.trim().toLowerCase())) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_APPROVER",
          "$.approved_by",
          `Approver "${rawApprover}" is not permitted; specification approval must be performed by a human (ADR-11).`
        )
      );
    } else {
      approvedBy = rawApprover.trim();
    }
  }

  let approvedAt: string | undefined;
  if (input["approved_at"] !== undefined) {
    const rawAt = input["approved_at"];
    if (typeof rawAt !== "string" || Number.isNaN(Date.parse(rawAt))) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          "$.approved_at",
          "approved_at must be a valid ISO-8601 timestamp."
        )
      );
    } else {
      approvedAt = rawAt;
    }
  }

  if (approvalStatus === "approved") {
    if (approvedBy === undefined) {
      diagnostics.push(
        createDiagnostic(
          "CTR_MISSING_REQUIRED",
          "$.approved_by",
          'approved_by is required when approval_status is "approved".'
        )
      );
    }
    if (approvedAt === undefined) {
      diagnostics.push(
        createDiagnostic(
          "CTR_MISSING_REQUIRED",
          "$.approved_at",
          'approved_at is required when approval_status is "approved".'
        )
      );
    }
  }

  if (diagnostics.length > 0) {
    return failResult(diagnostics);
  }

  return okResult({
    schema_version: SUPPORTED_RUNTIME_SCHEMA_VERSION,
    doc_type: docType as SpecDocType,
    feature_id: featureId as string,
    spec_revision: specRevision as string,
    ...(contentSha256 !== undefined ? { content_sha256: contentSha256 } : {}),
    approval_status: approvalStatus as SpecApprovalStatus,
    ...(approvedBy !== undefined ? { approved_by: approvedBy } : {}),
    ...(approvedAt !== undefined ? { approved_at: approvedAt } : {})
  });
}

export function validateMarkdownSpecDocument(
  markdownContent: string,
  options: ValidateSpecMetadataOptions = {}
): ValidationResult<{ readonly metadata: SpecDocumentMetadata; readonly body: string }> {
  const parsed = parseMarkdownSpecFrontmatter(markdownContent);
  if (!parsed.ok) {
    return parsed;
  }
  const validated = validateSpecDocumentMetadata(parsed.value.metadata, options);
  if (!validated.ok) {
    return validated;
  }
  return okResult({ metadata: validated.value, body: parsed.value.body });
}

/**
 * Verifies that all four feature outputs (GDD.md, TECH_SPEC.md, ASSET_MANIFEST.json,
 * and TASKS.json) belong to the exact same feature_id and immutable spec_revision.
 */
export function validateFeatureSpecBundleConsistency(
  bundle: FeatureSpecBundleInput,
  options: { readonly requireApproved?: boolean } = {}
): ValidationResult<FeatureSpecBundleSummary> {
  const diagnostics: ValidationDiagnostic[] = [];
  const featureId = bundle.tasks.feature_id;
  const specRevision = bundle.tasks.spec_revision;

  diagnostics.push(...validateImmutableSpecRevision(specRevision, "tasks.spec_revision"));

  if (bundle.gdd.doc_type !== "gdd") {
    diagnostics.push(
      createDiagnostic("CTR_INVALID_VALUE", "gdd.doc_type", 'GDD metadata must have doc_type "gdd".')
    );
  }
  if (bundle.techSpec.doc_type !== "tech_spec") {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        "techSpec.doc_type",
        'TECH_SPEC metadata must have doc_type "tech_spec".'
      )
    );
  }

  const members: readonly { readonly name: string; readonly feature_id: string; readonly spec_revision: string }[] = [
    { name: "gdd", feature_id: bundle.gdd.feature_id, spec_revision: bundle.gdd.spec_revision },
    {
      name: "techSpec",
      feature_id: bundle.techSpec.feature_id,
      spec_revision: bundle.techSpec.spec_revision
    },
    {
      name: "assetManifest",
      feature_id: bundle.assetManifest.feature_id,
      spec_revision: bundle.assetManifest.spec_revision
    }
  ];

  for (const member of members) {
    if (member.feature_id !== featureId) {
      diagnostics.push(
        createDiagnostic(
          "CTR_FEATURE_ID_MISMATCH",
          `${member.name}.feature_id`,
          `${member.name}.feature_id "${member.feature_id}" does not match tasks.feature_id "${featureId}".`
        )
      );
    }
    if (member.spec_revision !== specRevision) {
      diagnostics.push(
        createDiagnostic(
          "CTR_SPEC_REVISION_MISMATCH",
          `${member.name}.spec_revision`,
          `${member.name}.spec_revision "${member.spec_revision}" does not match tasks.spec_revision "${specRevision}".`
        )
      );
    }
  }

  if (bundle.tasks.tasks !== undefined && bundle.assetManifest.assets !== undefined) {
    const manifestAssetIds = new Set(bundle.assetManifest.assets.map((asset) => asset.id));
    for (let i = 0; i < bundle.tasks.tasks.length; i++) {
      const task = bundle.tasks.tasks[i]!;
      if (task.asset_ids === undefined) {
        continue;
      }
      for (let j = 0; j < task.asset_ids.length; j++) {
        const assetId = task.asset_ids[j]!;
        if (!manifestAssetIds.has(assetId)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_UNKNOWN_ASSET_ID",
              `tasks.tasks[${i}].asset_ids[${j}]`,
              `Task "${task.id}" references asset_id "${assetId}" which does not exist in ASSET_MANIFEST.json.`
            )
          );
        }
      }
    }
  }

  const approved =
    bundle.gdd.approval_status === "approved" && bundle.techSpec.approval_status === "approved";

  if (options.requireApproved && !approved) {
    diagnostics.push(
      createDiagnostic(
        "CTR_SPEC_APPROVAL_REQUIRED",
        "bundle.approval_status",
        "Both GDD.md and TECH_SPEC.md must be human-approved for the exact spec_revision before production begins."
      )
    );
  }

  if (diagnostics.length > 0) {
    return failResult(diagnostics);
  }

  return okResult({ featureId, specRevision, approved });
}

export function assertValidSpecMetadata(
  input: unknown,
  options?: ValidateSpecMetadataOptions
): SpecDocumentMetadata {
  const result = validateSpecDocumentMetadata(input, options);
  if (!result.ok) {
    throw new ContractValidationError(result.diagnostics, "Spec document metadata validation failed.");
  }
  return result.value;
}
