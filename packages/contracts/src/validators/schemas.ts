import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractValidationError, createDiagnostic } from "./errors.js";

export const SUPPORTED_RUNTIME_SCHEMA_VERSION = "1.0" as const;

export const TASKS_SCHEMA_VERSION_V1 = "1.0" as const;
export const TASKS_SCHEMA_VERSION_V1_1 = "1.1" as const;
export const SUPPORTED_TASKS_SCHEMA_VERSIONS = [
  TASKS_SCHEMA_VERSION_V1,
  TASKS_SCHEMA_VERSION_V1_1
] as const;
export type TasksSchemaVersion = (typeof SUPPORTED_TASKS_SCHEMA_VERSIONS)[number];

export type RuntimeSchemaName = "tasks" | "asset-manifest" | "spec-metadata";

const SCHEMA_FILENAMES: Readonly<Record<RuntimeSchemaName, string>> = {
  tasks: "tasks.schema.json",
  "asset-manifest": "asset-manifest.schema.json",
  "spec-metadata": "spec-metadata.schema.json"
};

export interface JsonSchemaDocument {
  readonly $schema: string;
  readonly $id: string;
  readonly title: string;
  readonly type: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

function defaultSchemasDirectory(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  // packages/contracts/dist/validators -> repo root /schemas
  return resolve(currentDir, "..", "..", "..", "..", "schemas");
}

export function resolveRuntimeSchemaPath(
  name: RuntimeSchemaName,
  schemasDir: string = defaultSchemasDirectory()
): string {
  return resolve(schemasDir, SCHEMA_FILENAMES[name]);
}

export function loadRuntimeSchema(
  name: RuntimeSchemaName,
  schemasDir?: string
): JsonSchemaDocument {
  const filePath = resolveRuntimeSchemaPath(name, schemasDir);
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "read error";
    throw new ContractValidationError([
      createDiagnostic(
        "CTR_SCHEMA_LOAD_FAILED",
        filePath,
        `Failed to load schema "${name}" from "${filePath}": ${detail}`
      )
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON";
    throw new ContractValidationError([
      createDiagnostic(
        "CTR_SCHEMA_LOAD_FAILED",
        filePath,
        `Schema "${name}" is not valid JSON: ${detail}`
      )
    ]);
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>)["$schema"] !== "string" ||
    typeof (parsed as Record<string, unknown>)["$id"] !== "string"
  ) {
    throw new ContractValidationError([
      createDiagnostic(
        "CTR_SCHEMA_LOAD_FAILED",
        filePath,
        `Schema "${name}" must be a JSON Schema object containing "$schema" and "$id".`
      )
    ]);
  }

  return parsed as JsonSchemaDocument;
}

export function loadTasksSchema(schemasDir?: string): JsonSchemaDocument {
  return loadRuntimeSchema("tasks", schemasDir);
}

export function loadAssetManifestSchema(schemasDir?: string): JsonSchemaDocument {
  return loadRuntimeSchema("asset-manifest", schemasDir);
}

export function loadSpecMetadataSchema(schemasDir?: string): JsonSchemaDocument {
  return loadRuntimeSchema("spec-metadata", schemasDir);
}
