import { validateDependencyGraph } from "./dag.js";
import {
  ContractValidationError,
  createDiagnostic,
  failResult,
  okResult,
  type ValidationDiagnostic,
  type ValidationResult
} from "./errors.js";
import { validateScopedPath } from "./path-scope.js";
import { SUPPORTED_RUNTIME_SCHEMA_VERSION } from "./schemas.js";
import { validateImmutableSpecRevision } from "./spec-metadata.js";

const FEATURE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const ASSET_ID_PATTERN = /^[A-Z][A-Z0-9_-]{1,63}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const EMBEDDED_CREDENTIAL_URI_PATTERN =
  /\b(?:https?|postgres(?:ql)?|s3|ftp):\/\/[^/\s:@]+:[^/\s@]+@/i;

export const ASSET_TYPES = [
  "sprite",
  "texture",
  "ui",
  "audio",
  "material_source",
  "font",
  "model"
] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const ASSET_SOURCE_KINDS = [
  "reuse_existing",
  "local_copy",
  "script_api",
  "procedural_script"
] as const;
export type AssetSourceKind = (typeof ASSET_SOURCE_KINDS)[number];

export const UNITY_IMPORTERS = [
  "texture_2d",
  "sprite_2d",
  "audio_clip",
  "model",
  "font",
  "default"
] as const;
export type UnityImporterKind = (typeof UNITY_IMPORTERS)[number];

export const ASSET_TEXTURE_COMPRESSIONS = ["none", "low", "normal", "high"] as const;
export type AssetTextureCompression = (typeof ASSET_TEXTURE_COMPRESSIONS)[number];

const FILTER_MODES = ["point", "bilinear", "trilinear"] as const;
const AUDIO_LOAD_TYPES = [
  "decompress_on_load",
  "compressed_in_memory",
  "streaming"
] as const;

const ALLOWED_ROOT_KEYS = new Set(["schema_version", "feature_id", "spec_revision", "assets"]);
const ALLOWED_ASSET_KEYS = new Set([
  "id",
  "type",
  "source",
  "generation_params",
  "target_path",
  "import_config",
  "depends_on",
  "content_hash"
]);
const ALLOWED_SOURCE_KEYS = new Set(["kind", "provider", "uri", "provenance", "license"]);
const ALLOWED_IMPORT_CONFIG_KEYS = new Set([
  "importer",
  "texture_type",
  "pixels_per_unit",
  "compression",
  "filter_mode",
  "generate_mipmaps",
  "audio_load_type",
  "extra"
]);

export interface AssetSourceSpec {
  readonly kind: AssetSourceKind;
  readonly provider?: string;
  readonly uri?: string;
  readonly provenance: string;
  readonly license: string;
}

export interface AssetImportConfig {
  readonly importer: UnityImporterKind;
  readonly texture_type?: string;
  readonly pixels_per_unit?: number;
  readonly compression?: AssetTextureCompression;
  readonly filter_mode?: (typeof FILTER_MODES)[number];
  readonly generate_mipmaps?: boolean;
  readonly audio_load_type?: (typeof AUDIO_LOAD_TYPES)[number];
  readonly extra?: Readonly<Record<string, string | number | boolean>>;
}

export interface AssetManifestItem {
  readonly id: string;
  readonly type: AssetType;
  readonly source: AssetSourceSpec;
  readonly generation_params?: Readonly<Record<string, string | number | boolean | null>>;
  readonly target_path: string;
  readonly import_config: AssetImportConfig;
  readonly depends_on: readonly string[];
  readonly content_hash?: string;
}

export interface AssetManifestDocument {
  readonly schema_version: typeof SUPPORTED_RUNTIME_SCHEMA_VERSION;
  readonly feature_id: string;
  readonly spec_revision: string;
  readonly assets: readonly AssetManifestItem[];
}

export interface ValidatedAssetManifest {
  readonly document: AssetManifestDocument;
  readonly topologicalOrder: readonly string[];
}

export interface ValidateAssetManifestOptions {
  /** Allowed Unity asset path prefixes (defaults to ["Assets/**"]). */
  readonly allowedScopePrefixes?: readonly string[];
  /** Denied path prefixes. */
  readonly deniedScopePrefixes?: readonly string[];
  /** Expected approved spec revision ID when validating for production. */
  readonly approvedSpecRevision?: string;
  /** Require approvedSpecRevision to be present and match spec_revision. */
  readonly requireApprovedSpecRevision?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateAssetManifestDocument(
  input: unknown,
  options: ValidateAssetManifestOptions = {}
): ValidationResult<ValidatedAssetManifest> {
  const diagnostics: ValidationDiagnostic[] = [];

  if (!isPlainObject(input)) {
    return failResult([
      createDiagnostic("CTR_INVALID_TYPE", "$", "ASSET_MANIFEST.json root must be a JSON object.")
    ]);
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      diagnostics.push(
        createDiagnostic(
          "CTR_UNKNOWN_KEY",
          `$.${key}`,
          `Unknown top-level key "${key}" in ASSET_MANIFEST.json.`
        )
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

  const featureId = input["feature_id"];
  if (typeof featureId !== "string" || !FEATURE_ID_PATTERN.test(featureId)) {
    diagnostics.push(
      createDiagnostic(
        featureId === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
        "$.feature_id",
        `feature_id must match ${FEATURE_ID_PATTERN.source}.`
      )
    );
  }

  const specRevision = input["spec_revision"];
  diagnostics.push(...validateImmutableSpecRevision(specRevision, "$.spec_revision"));

  if (options.requireApprovedSpecRevision) {
    if (
      options.approvedSpecRevision === undefined ||
      options.approvedSpecRevision.trim().length === 0
    ) {
      diagnostics.push(
        createDiagnostic(
          "CTR_SPEC_APPROVAL_REQUIRED",
          "$.spec_revision",
          "Production validation requires an approved spec revision before asset generation begins."
        )
      );
    }
  }
  if (
    options.approvedSpecRevision !== undefined &&
    typeof specRevision === "string" &&
    specRevision !== options.approvedSpecRevision
  ) {
    diagnostics.push(
      createDiagnostic(
        "CTR_SPEC_REVISION_MISMATCH",
        "$.spec_revision",
        `ASSET_MANIFEST.json spec_revision "${specRevision}" does not match approved spec revision "${options.approvedSpecRevision}".`
      )
    );
  }

  const rawAssets = input["assets"];
  if (!Array.isArray(rawAssets)) {
    diagnostics.push(
      createDiagnostic(
        rawAssets === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_TYPE",
        "$.assets",
        "ASSET_MANIFEST.json must contain an assets array."
      )
    );
    return failResult(diagnostics);
  }

  const allowedScopePrefixes = options.allowedScopePrefixes ?? ["Assets/**"];
  const parsedAssets: AssetManifestItem[] = [];
  const dagNodes: { id: string; dependsOn: readonly string[]; pathPrefix: string }[] = [];

  for (let i = 0; i < rawAssets.length; i++) {
    const rawAsset = rawAssets[i];
    const pathPrefix = `$.assets[${i}]`;

    if (!isPlainObject(rawAsset)) {
      diagnostics.push(
        createDiagnostic("CTR_INVALID_TYPE", pathPrefix, "Asset entry must be an object.")
      );
      continue;
    }

    for (const key of Object.keys(rawAsset)) {
      if (!ALLOWED_ASSET_KEYS.has(key)) {
        diagnostics.push(
          createDiagnostic("CTR_UNKNOWN_KEY", `${pathPrefix}.${key}`, `Unknown asset key "${key}".`)
        );
      }
    }

    const id = rawAsset["id"];
    const validId = typeof id === "string" && ASSET_ID_PATTERN.test(id);
    if (!validId) {
      diagnostics.push(
        createDiagnostic(
          id === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.id`,
          `Asset id must match ${ASSET_ID_PATTERN.source}.`
        )
      );
    }

    const typeRaw = rawAsset["type"];
    const validType =
      typeof typeRaw === "string" && (ASSET_TYPES as readonly string[]).includes(typeRaw);
    if (!validType) {
      diagnostics.push(
        createDiagnostic(
          typeRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.type`,
          `Asset type must be one of: ${ASSET_TYPES.join(", ")}.`
        )
      );
    }

    // source
    let parsedSource: AssetSourceSpec | undefined;
    const rawSource = rawAsset["source"];
    if (!isPlainObject(rawSource)) {
      diagnostics.push(
        createDiagnostic(
          rawSource === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_TYPE",
          `${pathPrefix}.source`,
          "Asset source must be an object."
        )
      );
    } else {
      for (const key of Object.keys(rawSource)) {
        if (!ALLOWED_SOURCE_KEYS.has(key)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_UNKNOWN_KEY",
              `${pathPrefix}.source.${key}`,
              `Unknown source property "${key}".`
            )
          );
        }
      }

      const kind = rawSource["kind"];
      const validKind =
        typeof kind === "string" && (ASSET_SOURCE_KINDS as readonly string[]).includes(kind);
      if (!validKind) {
        diagnostics.push(
          createDiagnostic(
            kind === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
            `${pathPrefix}.source.kind`,
            `source.kind must be one of: ${ASSET_SOURCE_KINDS.join(", ")}.`
          )
        );
      }

      const provenance = rawSource["provenance"];
      if (typeof provenance !== "string" || provenance.trim().length === 0) {
        diagnostics.push(
          createDiagnostic(
            provenance === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
            `${pathPrefix}.source.provenance`,
            "source.provenance must be a non-empty string."
          )
        );
      }

      const license = rawSource["license"];
      if (typeof license !== "string" || license.trim().length === 0) {
        diagnostics.push(
          createDiagnostic(
            license === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
            `${pathPrefix}.source.license`,
            "source.license must be a non-empty string."
          )
        );
      }

      let provider: string | undefined;
      if (rawSource["provider"] !== undefined) {
        if (typeof rawSource["provider"] !== "string" || rawSource["provider"].trim().length === 0) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.source.provider`,
              "source.provider must be a non-empty string when provided."
            )
          );
        } else {
          provider = rawSource["provider"].trim();
        }
      }

      let uri: string | undefined;
      if (rawSource["uri"] !== undefined) {
        if (typeof rawSource["uri"] !== "string" || rawSource["uri"].trim().length === 0) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.source.uri`,
              "source.uri must be a non-empty string when provided."
            )
          );
        } else if (EMBEDDED_CREDENTIAL_URI_PATTERN.test(rawSource["uri"])) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INLINE_CREDENTIAL_FORBIDDEN",
              `${pathPrefix}.source.uri`,
              "source.uri must not contain embedded credentials."
            )
          );
        } else {
          uri = rawSource["uri"].trim();
        }
      }

      if (
        validKind &&
        typeof provenance === "string" &&
        provenance.trim().length > 0 &&
        typeof license === "string" &&
        license.trim().length > 0
      ) {
        parsedSource = {
          kind: kind as AssetSourceKind,
          ...(provider !== undefined ? { provider } : {}),
          ...(uri !== undefined ? { uri } : {}),
          provenance: provenance.trim(),
          license: license.trim()
        };
      }
    }

    // generation_params
    let generationParams: Record<string, string | number | boolean | null> | undefined;
    if (rawAsset["generation_params"] !== undefined) {
      const rawParams = rawAsset["generation_params"];
      if (!isPlainObject(rawParams)) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_TYPE",
            `${pathPrefix}.generation_params`,
            "generation_params must be a key-value object of primitive values."
          )
        );
      } else {
        generationParams = {};
        for (const [k, v] of Object.entries(rawParams)) {
          if (
            v !== null &&
            typeof v !== "string" &&
            typeof v !== "number" &&
            typeof v !== "boolean"
          ) {
            diagnostics.push(
              createDiagnostic(
                "CTR_INVALID_TYPE",
                `${pathPrefix}.generation_params.${k}`,
                "generation_params values must be string, number, boolean, or null."
              )
            );
          } else {
            generationParams[k] = v;
          }
        }
      }
    }

    // target_path (concrete path only; no wildcards, no .meta/.unity/.prefab)
    const targetPathResult = validateScopedPath(
      rawAsset["target_path"],
      `${pathPrefix}.target_path`,
      {
        allowedScopePrefixes,
        ...(options.deniedScopePrefixes !== undefined
          ? { deniedScopePrefixes: options.deniedScopePrefixes }
          : {}),
        forbidUnityYamlTargets: true,
        allowGlobWildcards: false
      }
    );
    diagnostics.push(...targetPathResult.diagnostics);

    // import_config
    let parsedImportConfig: AssetImportConfig | undefined;
    const rawImport = rawAsset["import_config"];
    if (!isPlainObject(rawImport)) {
      diagnostics.push(
        createDiagnostic(
          rawImport === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_TYPE",
          `${pathPrefix}.import_config`,
          "import_config must be an object."
        )
      );
    } else {
      for (const key of Object.keys(rawImport)) {
        if (!ALLOWED_IMPORT_CONFIG_KEYS.has(key)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_UNKNOWN_KEY",
              `${pathPrefix}.import_config.${key}`,
              `Unknown import_config property "${key}".`
            )
          );
        }
      }

      const importer = rawImport["importer"];
      const validImporter =
        typeof importer === "string" && (UNITY_IMPORTERS as readonly string[]).includes(importer);
      if (!validImporter) {
        diagnostics.push(
          createDiagnostic(
            importer === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
            `${pathPrefix}.import_config.importer`,
            `import_config.importer must be one of: ${UNITY_IMPORTERS.join(", ")}.`
          )
        );
      }

      let pixelsPerUnit: number | undefined;
      if (rawImport["pixels_per_unit"] !== undefined) {
        const ppu = rawImport["pixels_per_unit"];
        if (typeof ppu !== "number" || !Number.isFinite(ppu) || ppu <= 0) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.import_config.pixels_per_unit`,
              "pixels_per_unit must be a positive number."
            )
          );
        } else {
          pixelsPerUnit = ppu;
        }
      }

      let filterMode: (typeof FILTER_MODES)[number] | undefined;
      if (rawImport["filter_mode"] !== undefined) {
        const fm = rawImport["filter_mode"];
        if (typeof fm !== "string" || !(FILTER_MODES as readonly string[]).includes(fm)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.import_config.filter_mode`,
              `filter_mode must be one of: ${FILTER_MODES.join(", ")}.`
            )
          );
        } else {
          filterMode = fm as (typeof FILTER_MODES)[number];
        }
      }

      let audioLoadType: (typeof AUDIO_LOAD_TYPES)[number] | undefined;
      if (rawImport["audio_load_type"] !== undefined) {
        const alt = rawImport["audio_load_type"];
        if (typeof alt !== "string" || !(AUDIO_LOAD_TYPES as readonly string[]).includes(alt)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.import_config.audio_load_type`,
              `audio_load_type must be one of: ${AUDIO_LOAD_TYPES.join(", ")}.`
            )
          );
        } else {
          audioLoadType = alt as (typeof AUDIO_LOAD_TYPES)[number];
        }
      }

      let generateMipmaps: boolean | undefined;
      if (rawImport["generate_mipmaps"] !== undefined) {
        if (typeof rawImport["generate_mipmaps"] !== "boolean") {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_TYPE",
              `${pathPrefix}.import_config.generate_mipmaps`,
              "generate_mipmaps must be a boolean."
            )
          );
        } else {
          generateMipmaps = rawImport["generate_mipmaps"];
        }
      }

      let textureType: string | undefined;
      if (rawImport["texture_type"] !== undefined) {
        if (
          typeof rawImport["texture_type"] !== "string" ||
          rawImport["texture_type"].trim().length === 0
        ) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.import_config.texture_type`,
              "texture_type must be a non-empty string."
            )
          );
        } else {
          textureType = rawImport["texture_type"].trim();
        }
      }

      let compression: AssetTextureCompression | undefined;
      if (rawImport["compression"] !== undefined) {
        const comp = rawImport["compression"];
        if (
          typeof comp !== "string" ||
          !(ASSET_TEXTURE_COMPRESSIONS as readonly string[]).includes(comp)
        ) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.import_config.compression`,
              `compression must be one of: ${ASSET_TEXTURE_COMPRESSIONS.join(", ")}.`
            )
          );
        } else {
          compression = comp as AssetTextureCompression;
        }
      }

      let extra: Record<string, string | number | boolean> | undefined;
      if (rawImport["extra"] !== undefined) {
        const rawExtra = rawImport["extra"];
        if (!isPlainObject(rawExtra)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_TYPE",
              `${pathPrefix}.import_config.extra`,
              "import_config.extra must be a key-value object."
            )
          );
        } else {
          extra = {};
          for (const [k, v] of Object.entries(rawExtra)) {
            if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
              diagnostics.push(
                createDiagnostic(
                  "CTR_INVALID_TYPE",
                  `${pathPrefix}.import_config.extra.${k}`,
                  "import_config.extra values must be string, number, or boolean."
                )
              );
            } else {
              extra[k] = v;
            }
          }
        }
      }

      if (validImporter) {
        parsedImportConfig = {
          importer: importer as UnityImporterKind,
          ...(textureType !== undefined ? { texture_type: textureType } : {}),
          ...(pixelsPerUnit !== undefined ? { pixels_per_unit: pixelsPerUnit } : {}),
          ...(compression !== undefined ? { compression } : {}),
          ...(filterMode !== undefined ? { filter_mode: filterMode } : {}),
          ...(generateMipmaps !== undefined ? { generate_mipmaps: generateMipmaps } : {}),
          ...(audioLoadType !== undefined ? { audio_load_type: audioLoadType } : {}),
          ...(extra !== undefined ? { extra } : {})
        };
      }
    }

    // depends_on
    const dependsOnRaw = rawAsset["depends_on"];
    const dependsOn: string[] = [];
    if (!Array.isArray(dependsOnRaw)) {
      diagnostics.push(
        createDiagnostic(
          dependsOnRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_TYPE",
          `${pathPrefix}.depends_on`,
          "Asset depends_on must be an array of asset IDs."
        )
      );
    } else {
      for (let j = 0; j < dependsOnRaw.length; j++) {
        const dep = dependsOnRaw[j];
        if (typeof dep !== "string" || !ASSET_ID_PATTERN.test(dep)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.depends_on[${j}]`,
              `Asset dependency ID must match ${ASSET_ID_PATTERN.source}.`
            )
          );
        } else {
          dependsOn.push(dep);
        }
      }
    }

    // optional content_hash
    let contentHash: string | undefined;
    if (rawAsset["content_hash"] !== undefined) {
      const ch = rawAsset["content_hash"];
      if (typeof ch !== "string" || !SHA256_HEX_PATTERN.test(ch)) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            `${pathPrefix}.content_hash`,
            "content_hash must be a 64-character lowercase SHA-256 hex digest."
          )
        );
      } else {
        contentHash = ch;
      }
    }

    if (validId) {
      dagNodes.push({ id: id as string, dependsOn, pathPrefix });
    }

    if (
      validId &&
      validType &&
      parsedSource !== undefined &&
      targetPathResult.entry !== undefined &&
      parsedImportConfig !== undefined
    ) {
      parsedAssets.push({
        id: id as string,
        type: typeRaw as AssetType,
        source: parsedSource,
        ...(generationParams !== undefined ? { generation_params: generationParams } : {}),
        target_path: targetPathResult.entry.normalized,
        import_config: parsedImportConfig,
        depends_on: dependsOn,
        ...(contentHash !== undefined ? { content_hash: contentHash } : {})
      });
    }
  }

  const dagResult = validateDependencyGraph(dagNodes, "CTR_DUPLICATE_ASSET_ID");
  diagnostics.push(...dagResult.diagnostics);

  if (diagnostics.length > 0) {
    return failResult(diagnostics);
  }

  return okResult({
    document: {
      schema_version: SUPPORTED_RUNTIME_SCHEMA_VERSION,
      feature_id: featureId as string,
      spec_revision: specRevision as string,
      assets: parsedAssets
    },
    topologicalOrder: dagResult.topologicalOrder
  });
}

export function assertValidAssetManifest(
  input: unknown,
  options?: ValidateAssetManifestOptions
): ValidatedAssetManifest {
  const result = validateAssetManifestDocument(input, options);
  if (!result.ok) {
    throw new ContractValidationError(result.diagnostics, "ASSET_MANIFEST.json validation failed.");
  }
  return result.value;
}
