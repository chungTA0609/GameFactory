import { createHash } from "node:crypto";
import {
  assertNoSecretsInPromptPayload,
  ContextError,
  DEFAULT_GUARDRAIL_POLICY,
  FactoryConfigError,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  ScopedContextIndexer,
  validateConcreteRelativePath,
  type FileSlice,
  type GuardrailPolicyConfig,
  type RedactedSecret,
  type ScopedContextIndex
} from "@game-factory/core";
import { SpecGeneratorError } from "./errors.js";
import type {
  AssembledCodeSignatureEntry,
  AssembledFeatureContext,
  FeatureDesignReference,
  FeatureScopedContextInput
} from "./types.js";

const DEFAULT_SPEC_MAX_INDEXED_FILES = 40;
const DEFAULT_SPEC_MAX_FILE_BYTES = 128 * 1024;
const DEFAULT_SPEC_MAX_CODE_SLICE_FILES = 6;
const DEFAULT_SPEC_MAX_LINES_PER_SLICE = 120;
const DEFAULT_SPEC_MAX_CODE_SLICE_BYTES = 24 * 1024;
const DEFAULT_SPEC_MAX_DESIGN_REF_SLICE_BYTES = 16 * 1024;
const MAX_INLINE_DESIGN_REF_BYTES = 16 * 1024;

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function validateInlineDesignReferences(
  refs: readonly FeatureDesignReference[] | undefined,
  featureId: string,
  specRevision: string,
  knownSecrets: readonly (RedactedSecret | string)[]
): readonly FeatureDesignReference[] {
  if (refs === undefined || refs.length === 0) {
    return [];
  }

  const normalized: FeatureDesignReference[] = [];
  let totalBytes = 0;

  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i]!;
    const title = ref.title.trim();
    const summary = ref.summary.trim();
    if (title.length === 0 || summary.length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `designReferences[${i}] must provide non-empty title and summary.`,
        { details: { featureId, specRevision }, knownSecrets }
      );
    }

    let sourcePath: string | undefined;
    if (ref.sourcePath !== undefined && ref.sourcePath.trim().length > 0) {
      const lexical = validateConcreteRelativePath(ref.sourcePath);
      if (lexical.normalized === null) {
        throw new SpecGeneratorError(
          "SPEC_GEN_CONTEXT_VIOLATION",
          `designReferences[${i}].sourcePath "${ref.sourcePath}" is invalid: ${lexical.violations.map((v) => v.message).join("; ")}`,
          { details: { featureId, specRevision }, knownSecrets }
        );
      }
      sourcePath = lexical.normalized;
    }

    const entryBytes = Buffer.byteLength(`${title}\n${summary}\n${sourcePath ?? ""}`, "utf8");
    totalBytes += entryBytes;
    if (totalBytes > MAX_INLINE_DESIGN_REF_BYTES) {
      throw new SpecGeneratorError(
        "SPEC_GEN_CONTEXT_VIOLATION",
        `Inline designReferences exceed maximum bounded context budget of ${MAX_INLINE_DESIGN_REF_BYTES} bytes.`,
        { details: { featureId, specRevision }, knownSecrets }
      );
    }

    normalized.push({
      title,
      summary,
      ...(sourcePath !== undefined ? { sourcePath } : {})
    });
  }

  return normalized;
}

/**
 * Assembles strictly bounded, secret-checked, P0-09 scoped context for FCT-P1-01.
 * - Reuses `ScopedContextIndexer` (preserving M-03 ancestor symlink/junction protection,
 *   mandatory secret/cache denylists, and exclusion of `.unity`/`.prefab`/`.meta` files).
 * - Never scans the full repository or loads conversation histories.
 * - Treats all indexed content and design references as untrusted data and runs secret-leak
 *   detection before returning.
 */
export function assembleFeatureScopedContext(input: {
  readonly featureId: string;
  readonly specRevision: string;
  readonly unityEditorVersion: string;
  readonly designReferences?: readonly FeatureDesignReference[];
  readonly scopedContext?: FeatureScopedContextInput;
  readonly codeIndexer?: ScopedContextIndexer;
  readonly knownSecrets?: readonly (RedactedSecret | string)[];
}): AssembledFeatureContext {
  const knownSecrets = input.knownSecrets ?? [];
  const inlineDesignReferences = validateInlineDesignReferences(
    input.designReferences,
    input.featureId,
    input.specRevision,
    knownSecrets
  );

  let codeIndex: ScopedContextIndex | null = null;
  let codeSignatures: readonly AssembledCodeSignatureEntry[] = [];
  let codeSlices: readonly FileSlice[] = [];
  let designReferenceSlices: readonly FileSlice[] = [];
  let truncated = false;

  const ctx = input.scopedContext;
  if (ctx !== undefined) {
    if (ctx.worktreePath.trim().length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_CONTEXT_VIOLATION",
        "scopedContext.worktreePath must be non-empty when scopedContext is provided.",
        { details: { featureId: input.featureId, specRevision: input.specRevision }, knownSecrets }
      );
    }

    const basePolicy = ctx.guardrailPolicy ?? DEFAULT_GUARDRAIL_POLICY;
    const policyVersion = ctx.policyVersion?.trim() || "1.0";
    const draftSpecKey = `spec-draft:${input.featureId}:${input.specRevision}`;
    const draftScopeSalt = sha256Text(
      `${input.featureId}:${input.specRevision}:${policyVersion}:${input.unityEditorVersion}`
    );

    // 1. Index explicitly scoped code interfaces & bounded slices via P0-09 ScopedContextIndexer.
    const codeScopePaths = (ctx.codeScopePaths ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    if (codeScopePaths.length > 0) {
      const indexer = input.codeIndexer ?? new ScopedContextIndexer(basePolicy);
      try {
        codeIndex = indexer.buildOrReuseIndex({
          worktreePath: ctx.worktreePath,
          specRevisionId: draftSpecKey,
          specRevision: input.specRevision,
          snapshotHash: draftScopeSalt,
          taskScope: codeScopePaths,
          policyVersion,
          unityEditorVersion: input.unityEditorVersion,
          maxIndexedFiles: ctx.maxIndexedFiles ?? DEFAULT_SPEC_MAX_INDEXED_FILES,
          maxFileBytes: ctx.maxFileBytes ?? DEFAULT_SPEC_MAX_FILE_BYTES
        });

        codeSignatures = codeIndex.files.map((file) => ({
          path: file.path,
          sha256: file.sha256,
          symbols: file.signatures
        }));

        if (codeIndex.files.length > 0) {
          codeSlices = indexer.readScopedFileSlices({
            worktreePath: ctx.worktreePath,
            index: codeIndex,
            ...(ctx.requestedSlices !== undefined ? { requestedSlices: ctx.requestedSlices } : {}),
            maxDefaultSliceFiles: ctx.maxDefaultSliceFiles ?? DEFAULT_SPEC_MAX_CODE_SLICE_FILES,
            maxLinesPerSlice: ctx.maxLinesPerSlice ?? DEFAULT_SPEC_MAX_LINES_PER_SLICE,
            maxTotalSliceBytes: ctx.maxTotalSliceBytes ?? DEFAULT_SPEC_MAX_CODE_SLICE_BYTES
          });
        }

        if (
          codeIndex.traversalStats?.truncatedByTraversalLimit === true ||
          codeSlices.some((slice) => slice.truncated)
        ) {
          truncated = true;
        }
      } catch (error) {
        if (error instanceof ContextError) {
          throw new SpecGeneratorError(
            "SPEC_GEN_CONTEXT_VIOLATION",
            `Scoped code context assembly failed: ${error.message}`,
            {
              details: {
                featureId: input.featureId,
                specRevision: input.specRevision,
                causeCode: error.code
              },
              knownSecrets
            }
          );
        }
        throw error;
      }
    }

    // 2. Read explicitly named concrete design reference files via a strictly narrowed
    //    ScopedContextIndexer (reusing P0-09/M-03 symlink, traversal, secret, and YAML guards).
    const rawDesignPaths = (ctx.designReferencePaths ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    if (rawDesignPaths.length > 0) {
      const concreteRefPaths: string[] = [];
      const seenRefs = new Set<string>();
      for (const rawPath of rawDesignPaths) {
        const lexical = validateConcreteRelativePath(rawPath);
        if (lexical.normalized === null) {
          throw new SpecGeneratorError(
            "SPEC_GEN_CONTEXT_VIOLATION",
            `Design reference path "${rawPath}" is invalid: ${lexical.violations.map((v) => v.message).join("; ")}`,
            {
              details: { featureId: input.featureId, specRevision: input.specRevision },
              knownSecrets
            }
          );
        }
        if (
          isUnitySerializedYamlPath(lexical.normalized) ||
          isUnityMetaPath(lexical.normalized)
        ) {
          throw new SpecGeneratorError(
            "SPEC_GEN_CONTEXT_VIOLATION",
            `Design reference path "${lexical.normalized}" cannot target Unity YAML or .meta files.`,
            {
              details: { featureId: input.featureId, specRevision: input.specRevision },
              knownSecrets
            }
          );
        }
        if (!seenRefs.has(lexical.normalized)) {
          seenRefs.add(lexical.normalized);
          concreteRefPaths.push(lexical.normalized);
        }
      }

      const refOnlyPolicy: GuardrailPolicyConfig = {
        ...basePolicy,
        globalAllowlist: concreteRefPaths
      };
      const refIndexer = new ScopedContextIndexer(refOnlyPolicy);

      try {
        const refIndex = refIndexer.buildOrReuseIndex({
          worktreePath: ctx.worktreePath,
          specRevisionId: `${draftSpecKey}:refs`,
          specRevision: input.specRevision,
          snapshotHash: draftScopeSalt,
          taskScope: concreteRefPaths,
          policyVersion,
          unityEditorVersion: input.unityEditorVersion,
          maxIndexedFiles: concreteRefPaths.length,
          maxFileBytes: ctx.maxFileBytes ?? DEFAULT_SPEC_MAX_FILE_BYTES
        });

        const indexedRefSet = new Set(refIndex.files.map((f) => f.path));
        const missingRefs = concreteRefPaths.filter((p) => !indexedRefSet.has(p));
        if (missingRefs.length > 0) {
          throw new SpecGeneratorError(
            "SPEC_GEN_CONTEXT_VIOLATION",
            `Design reference file(s) could not be indexed safely (missing, non-text, denied, or outside policy): ${missingRefs.join(", ")}.`,
            {
              details: { featureId: input.featureId, specRevision: input.specRevision },
              knownSecrets
            }
          );
        }

        designReferenceSlices = refIndexer.readScopedFileSlices({
          worktreePath: ctx.worktreePath,
          index: refIndex,
          requestedSlices: concreteRefPaths.map((path) => ({ path })),
          maxDefaultSliceFiles: concreteRefPaths.length,
          maxLinesPerSlice: ctx.maxLinesPerSlice ?? DEFAULT_SPEC_MAX_LINES_PER_SLICE,
          maxTotalSliceBytes:
            ctx.maxDesignRefSliceBytes ?? DEFAULT_SPEC_MAX_DESIGN_REF_SLICE_BYTES
        });

        if (designReferenceSlices.some((slice) => slice.truncated)) {
          truncated = true;
        }
      } catch (error) {
        if (error instanceof SpecGeneratorError) {
          throw error;
        }
        if (error instanceof ContextError) {
          throw new SpecGeneratorError(
            "SPEC_GEN_CONTEXT_VIOLATION",
            `Scoped design reference assembly failed: ${error.message}`,
            {
              details: {
                featureId: input.featureId,
                specRevision: input.specRevision,
                causeCode: error.code
              },
              knownSecrets
            }
          );
        }
        throw error;
      }
    }
  }

  const contextAggregateHash = sha256Text(
    JSON.stringify({
      codeIndexHash: codeIndex?.aggregateHash ?? null,
      codeSlices: codeSlices.map((s) => `${s.path}:${s.sha256}:${s.startLine}-${s.endLine}`),
      designReferenceSlices: designReferenceSlices.map(
        (s) => `${s.path}:${s.sha256}:${s.startLine}-${s.endLine}`
      ),
      inlineDesignReferences
    })
  );

  const assembled: AssembledFeatureContext = {
    codeIndex,
    codeSignatures,
    codeSlices,
    designReferenceSlices,
    inlineDesignReferences,
    contextAggregateHash,
    truncated
  };

  try {
    assertNoSecretsInPromptPayload(
      {
        codeSlices: assembled.codeSlices,
        designReferenceSlices: assembled.designReferenceSlices,
        inlineDesignReferences: assembled.inlineDesignReferences
      },
      knownSecrets
    );
  } catch (error) {
    const detail =
      error instanceof FactoryConfigError ? error.message : "secret detected in scoped context";
    const causeCode = error instanceof FactoryConfigError ? error.issues[0]?.code : undefined;
    throw new SpecGeneratorError(
      "SPEC_GEN_SECRET_LEAK_BLOCKED",
      `Blocked scoped context assembly to prevent secret leakage: ${detail}`,
      {
        details: {
          featureId: input.featureId,
          specRevision: input.specRevision,
          ...(causeCode !== undefined ? { causeCode } : {})
        },
        knownSecrets
      }
    );
  }

  return assembled;
}
