import {
  assertNoSecretsInPromptPayload,
  FactoryConfigError,
  type RedactedSecret
} from "@game-factory/core";
import { SpecGeneratorError } from "./errors.js";
import {
  REQUIRED_SPEC_ARTIFACT_NAMES,
  type FeatureSpecLlmResponse,
  type ParsedSpecArtifacts,
  type SpecArtifactFileName
} from "./types.js";

const REQUIRED_ARTIFACT_SET: ReadonlySet<string> = new Set(REQUIRED_SPEC_ARTIFACT_NAMES);
const OPTIONAL_RATIONALE_KEY = "task_granularity_rationale";

const DELIMITED_BLOCK_START_PATTERN = /^<<<ARTIFACT:([^\r\n>]+)>>>$/;
const DELIMITED_BLOCK_END = "<<<END_ARTIFACT>>>";
const DELIMITED_RATIONALE_START = "<<<META:task_granularity_rationale>>>";
const DELIMITED_RATIONALE_END = "<<<END_META>>>";

type JsonScopeFrame =
  | {
      readonly kind: "object";
      readonly keys: Set<string>;
      state: "expect_key_or_end" | "expect_colon" | "expect_value" | "expect_comma_or_end";
    }
  | {
      readonly kind: "array";
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deterministic RFC 8259 duplicate-key detector invoked AFTER `JSON.parse` confirms valid syntax.
 * Rejects duplicate keys at any object nesting depth so an untrusted LLM response cannot hide
 * duplicate artifact entries or duplicate schema properties behind silent last-key-wins parsing.
 */
function findDuplicateJsonObjectKey(validJsonText: string): string | null {
  const stack: JsonScopeFrame[] = [];
  const len = validJsonText.length;
  let i = 0;

  while (i < len) {
    const ch = validJsonText[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }

    const top = stack[stack.length - 1];

    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        const cur = validJsonText[i]!;
        if (cur === "\\") {
          i += 2;
          continue;
        }
        if (cur === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      const decoded = JSON.parse(validJsonText.slice(start, i)) as string;
      if (top !== undefined && top.kind === "object") {
        if (top.state === "expect_key_or_end") {
          if (top.keys.has(decoded)) {
            return decoded;
          }
          top.keys.add(decoded);
          top.state = "expect_colon";
        } else if (top.state === "expect_value") {
          top.state = "expect_comma_or_end";
        }
      }
      continue;
    }

    if (ch === "{") {
      if (top !== undefined && top.kind === "object" && top.state === "expect_value") {
        top.state = "expect_comma_or_end";
      }
      stack.push({ kind: "object", keys: new Set(), state: "expect_key_or_end" });
      i += 1;
      continue;
    }

    if (ch === "[") {
      if (top !== undefined && top.kind === "object" && top.state === "expect_value") {
        top.state = "expect_comma_or_end";
      }
      stack.push({ kind: "array" });
      i += 1;
      continue;
    }

    if (ch === "}" || ch === "]") {
      stack.pop();
      i += 1;
      continue;
    }

    if (ch === ":") {
      if (top !== undefined && top.kind === "object") {
        top.state = "expect_value";
      }
      i += 1;
      continue;
    }

    if (ch === ",") {
      if (top !== undefined && top.kind === "object") {
        top.state = "expect_key_or_end";
      }
      i += 1;
      continue;
    }

    // Primitive value: number, true, false, null
    while (i < len) {
      const c = validJsonText[i]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === "," ||
        c === "}" ||
        c === "]"
      ) {
        break;
      }
      i += 1;
    }
    if (top !== undefined && top.kind === "object" && top.state === "expect_value") {
      top.state = "expect_comma_or_end";
    }
  }

  return null;
}

function parseStrictJsonObject(
  rawText: string,
  label: string,
  context: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON syntax";
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      `Failed to parse ${label} as valid JSON: ${detail}`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }

  const duplicateKey = findDuplicateJsonObjectKey(rawText);
  if (duplicateKey !== null) {
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      `Rejected ${label} because it contains duplicate JSON object key "${duplicateKey}".`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }

  if (!isPlainObject(parsed)) {
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      `${label} must decode to a JSON object.`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }

  return parsed;
}

function normalizeRationale(
  raw: unknown,
  context: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      `"${OPTIONAL_RATIONALE_KEY}" must be a string or null when provided.`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractExactFourArtifactsMap(
  record: Record<string, unknown>,
  sourceLabel: string,
  context: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): Readonly<Record<SpecArtifactFileName, unknown>> {
  const keys = Object.keys(record);
  const extraKeys = keys.filter((key) => !REQUIRED_ARTIFACT_SET.has(key));
  const missingKeys = REQUIRED_SPEC_ARTIFACT_NAMES.filter((name) => !(name in record));

  if (extraKeys.length > 0 || missingKeys.length > 0) {
    const parts: string[] = [];
    if (missingKeys.length > 0) {
      parts.push(`missing required artifact(s): ${missingKeys.join(", ")}`);
    }
    if (extraKeys.length > 0) {
      parts.push(`unexpected extra artifact(s): ${extraKeys.join(", ")}`);
    }
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      `${sourceLabel} must contain exactly the four artifacts (${REQUIRED_SPEC_ARTIFACT_NAMES.join(", ")}); ${parts.join("; ")}.`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }

  return {
    "GDD.md": record["GDD.md"],
    "TECH_SPEC.md": record["TECH_SPEC.md"],
    "ASSET_MANIFEST.json": record["ASSET_MANIFEST.json"],
    "TASKS.json": record["TASKS.json"]
  };
}

function parseDelimitedArtifactBlocks(
  rawText: string,
  context: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): {
  readonly artifacts: Readonly<Record<SpecArtifactFileName, unknown>>;
  readonly taskGranularityRationale: string | null;
} {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const extracted: Record<string, string> = {};
  let rationale: string | null = null;
  let rationaleSeen = false;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    if (trimmed === DELIMITED_RATIONALE_START) {
      if (rationaleSeen) {
        throw new SpecGeneratorError(
          "SPEC_GEN_PARSE_FAILED",
          "Duplicate task_granularity_rationale block in delimited model response.",
          {
            details: {
              ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
              ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
            },
            knownSecrets: context.knownSecrets
          }
        );
      }
      rationaleSeen = true;
      const bodyLines: string[] = [];
      i += 1;
      let closed = false;
      while (i < lines.length) {
        if (lines[i]!.trim() === DELIMITED_RATIONALE_END) {
          closed = true;
          i += 1;
          break;
        }
        bodyLines.push(lines[i]!);
        i += 1;
      }
      if (!closed) {
        throw new SpecGeneratorError(
          "SPEC_GEN_PARSE_FAILED",
          `Unterminated ${DELIMITED_RATIONALE_START} block; expected ${DELIMITED_RATIONALE_END}.`,
          {
            details: {
              ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
              ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
            },
            knownSecrets: context.knownSecrets
          }
        );
      }
      const joined = bodyLines.join("\n").trim();
      rationale = joined.length > 0 ? joined : null;
      continue;
    }

    const headerMatch = DELIMITED_BLOCK_START_PATTERN.exec(trimmed);
    if (headerMatch === null) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Unexpected non-delimited content outside artifact blocks near line ${i + 1}.`,
        {
          details: {
            ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
            ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
          },
          knownSecrets: context.knownSecrets
        }
      );
    }

    const artifactName = headerMatch[1]!.trim();
    if (!REQUIRED_ARTIFACT_SET.has(artifactName)) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Unexpected artifact block "${artifactName}"; allowed artifacts are ${REQUIRED_SPEC_ARTIFACT_NAMES.join(", ")}.`,
        {
          details: {
            ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
            ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
          },
          knownSecrets: context.knownSecrets
        }
      );
    }
    if (artifactName in extracted) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Duplicate artifact block "${artifactName}" in model response.`,
        {
          details: {
            ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
            ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
          },
          knownSecrets: context.knownSecrets
        }
      );
    }

    const contentLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < lines.length) {
      if (lines[i]!.trim() === DELIMITED_BLOCK_END) {
        closed = true;
        i += 1;
        break;
      }
      contentLines.push(lines[i]!);
      i += 1;
    }
    if (!closed) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Unterminated artifact block "${artifactName}"; expected ${DELIMITED_BLOCK_END}.`,
        {
          details: {
            ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
            ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
          },
          knownSecrets: context.knownSecrets
        }
      );
    }
    extracted[artifactName] = contentLines.join("\n");
  }

  return {
    artifacts: extractExactFourArtifactsMap(extracted, "Delimited model response", context),
    taskGranularityRationale: rationale
  };
}

function extractStandaloneJsonText(
  rawText: string,
  context: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): string {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      "Strong LLM response was empty; expected a JSON object containing the four required artifacts.",
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }

  if (normalized.startsWith("{") && normalized.endsWith("}")) {
    return normalized;
  }

  const singleFenceMatch = /^```(?:json)?\n([\s\S]*?)\n```$/.exec(normalized);
  if (singleFenceMatch !== null) {
    const inner = singleFenceMatch[1]!.trim();
    if (inner.startsWith("{") && inner.endsWith("}")) {
      return inner;
    }
  }

  throw new SpecGeneratorError(
    "SPEC_GEN_PARSE_FAILED",
    "Model response must be a single unambiguous JSON object (optionally wrapped in one standalone ```json fence) or four <<<ARTIFACT:<NAME>>>> blocks.",
    {
      details: {
        ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
        ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
      },
      knownSecrets: context.knownSecrets
    }
  );
}

function parseJsonArtifactField(
  value: unknown,
  artifactName: "ASSET_MANIFEST.json" | "TASKS.json",
  context: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): Record<string, unknown> {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Artifact "${artifactName}" is an empty string; expected a JSON object.`,
        {
          details: {
            ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
            ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
          },
          knownSecrets: context.knownSecrets
        }
      );
    }
    return parseStrictJsonObject(trimmed, artifactName, context);
  }

  if (isPlainObject(value)) {
    return value;
  }

  throw new SpecGeneratorError(
    "SPEC_GEN_PARSE_FAILED",
    `Artifact "${artifactName}" must be a JSON object or JSON object string.`,
    {
      details: {
        ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
        ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
      },
      knownSecrets: context.knownSecrets
    }
  );
}

function parseMarkdownArtifactField(
  value: unknown,
  artifactName: "GDD.md" | "TECH_SPEC.md",
  context: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): string {
  if (typeof value !== "string") {
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      `Artifact "${artifactName}" must be a non-empty Markdown string.`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    throw new SpecGeneratorError(
      "SPEC_GEN_PARSE_FAILED",
      `Artifact "${artifactName}" must not be empty.`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }
  return `${normalized}\n`;
}

/**
 * Deterministically parses a strong-LLM feature spec response into the exact four required
 * artifacts (`GDD.md`, `TECH_SPEC.md`, `ASSET_MANIFEST.json`, `TASKS.json`).
 *
 * Rejects missing, duplicate, extra, malformed, ambiguous, or secret-bearing artifacts.
 */
export function parseSpecGenerationResponse(
  response: FeatureSpecLlmResponse,
  options?: {
    readonly featureId?: string;
    readonly specRevision?: string;
    readonly knownSecrets?: readonly (RedactedSecret | string)[];
  }
): ParsedSpecArtifacts {
  const context = {
    ...(options?.featureId !== undefined ? { featureId: options.featureId } : {}),
    ...(options?.specRevision !== undefined ? { specRevision: options.specRevision } : {}),
    knownSecrets: options?.knownSecrets ?? []
  };

  let rawArtifacts: Readonly<Record<SpecArtifactFileName, unknown>>;
  let taskGranularityRationale: string | null = null;
  let format: ParsedSpecArtifacts["format"];

  if (response.structuredArtifacts !== undefined) {
    if (!isPlainObject(response.structuredArtifacts)) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        "response.structuredArtifacts must be a plain object keyed by the four required artifact names.",
        {
          details: {
            ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
            ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {})
          },
          knownSecrets: context.knownSecrets
        }
      );
    }
    rawArtifacts = extractExactFourArtifactsMap(
      response.structuredArtifacts,
      "response.structuredArtifacts",
      context
    );
    taskGranularityRationale = normalizeRationale(response.taskGranularityRationale, context);
    format = "structured";
  } else {
    const trimmed = response.rawText.trim();
    if (trimmed.startsWith("<<<ARTIFACT:") || trimmed.startsWith(DELIMITED_RATIONALE_START)) {
      const parsedBlocks = parseDelimitedArtifactBlocks(response.rawText, context);
      rawArtifacts = parsedBlocks.artifacts;
      taskGranularityRationale =
        parsedBlocks.taskGranularityRationale ??
        normalizeRationale(response.taskGranularityRationale, context);
      format = "delimited_blocks";
    } else {
      const jsonText = extractStandaloneJsonText(response.rawText, context);
      const root = parseStrictJsonObject(jsonText, "model response JSON envelope", context);

      if ("artifacts" in root) {
        const extraRootKeys = Object.keys(root).filter(
          (k) => k !== "artifacts" && k !== OPTIONAL_RATIONALE_KEY
        );
        if (extraRootKeys.length > 0) {
          throw new SpecGeneratorError(
            "SPEC_GEN_PARSE_FAILED",
            `Unexpected top-level key(s) in response envelope: ${extraRootKeys.join(", ")}. Expected only "artifacts" and optional "${OPTIONAL_RATIONALE_KEY}".`,
            {
              details: {
                ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
                ...(context.specRevision !== undefined
                  ? { specRevision: context.specRevision }
                  : {})
              },
              knownSecrets: context.knownSecrets
            }
          );
        }
        const nested = root["artifacts"];
        if (!isPlainObject(nested)) {
          throw new SpecGeneratorError(
            "SPEC_GEN_PARSE_FAILED",
            'Response envelope property "artifacts" must be a JSON object.',
            {
              details: {
                ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
                ...(context.specRevision !== undefined
                  ? { specRevision: context.specRevision }
                  : {})
              },
              knownSecrets: context.knownSecrets
            }
          );
        }
        rawArtifacts = extractExactFourArtifactsMap(nested, "response.artifacts", context);
        taskGranularityRationale =
          normalizeRationale(root[OPTIONAL_RATIONALE_KEY], context) ??
          normalizeRationale(response.taskGranularityRationale, context);
      } else {
        const filteredArtifacts: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(root)) {
          if (key === OPTIONAL_RATIONALE_KEY) {
            continue;
          }
          filteredArtifacts[key] = value;
        }
        rawArtifacts = extractExactFourArtifactsMap(
          filteredArtifacts,
          "model response root object",
          context
        );
        taskGranularityRationale =
          normalizeRationale(root[OPTIONAL_RATIONALE_KEY], context) ??
          normalizeRationale(response.taskGranularityRationale, context);
      }
      format = "json_envelope";
    }
  }

  const gddMarkdown = parseMarkdownArtifactField(rawArtifacts["GDD.md"], "GDD.md", context);
  const techSpecMarkdown = parseMarkdownArtifactField(
    rawArtifacts["TECH_SPEC.md"],
    "TECH_SPEC.md",
    context
  );
  const assetManifestRaw = parseJsonArtifactField(
    rawArtifacts["ASSET_MANIFEST.json"],
    "ASSET_MANIFEST.json",
    context
  );
  const tasksDocumentRaw = parseJsonArtifactField(
    rawArtifacts["TASKS.json"],
    "TASKS.json",
    context
  );

  // Guard against untrusted LLM responses embedding credentials, private keys, or echoed secrets.
  try {
    assertNoSecretsInPromptPayload(
      {
        gddMarkdown,
        techSpecMarkdown,
        assetManifestRaw,
        tasksDocumentRaw,
        taskGranularityRationale
      },
      context.knownSecrets
    );
  } catch (error) {
    const detail =
      error instanceof FactoryConfigError ? error.message : "secret detected in generated output";
    const causeCode = error instanceof FactoryConfigError ? error.issues[0]?.code : undefined;
    throw new SpecGeneratorError(
      "SPEC_GEN_SECRET_LEAK_BLOCKED",
      `Rejected generated specification artifacts because they contained credential/secret material: ${detail}`,
      {
        details: {
          ...(context.featureId !== undefined ? { featureId: context.featureId } : {}),
          ...(context.specRevision !== undefined ? { specRevision: context.specRevision } : {}),
          ...(causeCode !== undefined ? { causeCode } : {})
        },
        knownSecrets: context.knownSecrets
      }
    );
  }

  return {
    gddMarkdown,
    techSpecMarkdown,
    assetManifestRaw,
    tasksDocumentRaw,
    taskGranularityRationale,
    format
  };
}
