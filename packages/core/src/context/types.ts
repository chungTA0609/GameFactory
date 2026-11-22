import type { RuntimeTaskHandler, TaskComplexity, TaskKind } from "@game-factory/contracts";
import type { AttemptKind } from "../repositories/types.js";

export const TASK_PACKET_SCHEMA_VERSION = "1.0" as const;
export const PROMPT_PREFIX_SCHEMA_VERSION = "1.0" as const;

export interface PromptPrefixMetadata {
  readonly prefixSchemaVersion: typeof PROMPT_PREFIX_SCHEMA_VERSION;
  readonly prefixVersion: string;
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
  readonly handler: RuntimeTaskHandler;
  readonly stablePrefixHash: string;
  readonly cachingNote: string;
}

export type InterfaceSymbolKind =
  | "namespace"
  | "interface"
  | "class"
  | "struct"
  | "enum"
  | "method"
  | "property"
  | "asmdef";

export interface ExtractedInterfaceSignature {
  readonly kind: InterfaceSymbolKind;
  readonly name: string;
  readonly signature: string;
  readonly lineNumber: number;
}

export interface IndexedFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly lineCount: number;
  readonly signatures: readonly ExtractedInterfaceSignature[];
  readonly indexedAt: string;
}

export interface ContextTraversalStats {
  /** Number of verified directories entered during discovery (distinct from indexed files). */
  readonly visitedDirectories: number;
  /** Number of directory entries inspected during discovery (distinct from indexed files). */
  readonly visitedEntries: number;
  /** Number of eligible files ultimately indexed. */
  readonly indexedFiles: number;
  /** True when discovery stopped early due to directory, entry, or depth traversal bounds. */
  readonly truncatedByTraversalLimit: boolean;
}

export interface ScopedContextIndex {
  readonly indexKey: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
  readonly taskScope: readonly string[];
  readonly files: readonly IndexedFileEntry[];
  readonly aggregateHash: string;
  readonly builtAt: string;
  readonly cacheHit: boolean;
  readonly traversalStats?: ContextTraversalStats;
}

export interface FileSlice {
  readonly path: string;
  readonly sha256: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly content: string;
}

export interface FileSliceRequest {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

/**
 * Latest single linked human feedback for a rework attempt (FCT-P0-09).
 * Contains NO earlier feedback, NO audit trail, and NO prior LLM conversation.
 */
export interface ReworkFeedbackContext {
  readonly sourceReviewActionId: string;
  readonly reviewedAttemptId: string;
  readonly specRevision: string;
  readonly actor: string;
  readonly decidedAt: string;
  readonly humanFeedback: string;
}

export interface StatelessTaskPacket {
  readonly packetSchemaVersion: typeof TASK_PACKET_SCHEMA_VERSION;
  /** Workers MUST launch a fresh LLM session per task/attempt and discard it afterward (ADR-07). */
  readonly sessionMode: "fresh_stateless_session";
  readonly packetHash: string;
  readonly indexKey: string;
  readonly indexAggregateHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly attemptKind: AttemptKind;
  readonly approvedSpecRevisionId: string;
  readonly approvedSpecRevision: string;
  readonly approvedSnapshotHash: string;
  readonly kind: TaskKind;
  readonly complexity: TaskComplexity;
  readonly handler: RuntimeTaskHandler;
  readonly objective: string;
  readonly acceptanceCriteria: readonly string[];
  readonly allowedPaths: readonly string[];
  readonly toolAllowlist: readonly string[];
  readonly budgetPolicy: {
    readonly maxTokens: number;
    readonly maxTurns: number;
    readonly compileRetries: number;
  };
  readonly promptPrefix: PromptPrefixMetadata;
  readonly signatures: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly symbols: readonly ExtractedInterfaceSignature[];
  }[];
  readonly fileSlices: readonly FileSlice[];
  /** Non-null ONLY for rework attempts backed by a verified source_review_action_id. */
  readonly reworkFeedback: ReworkFeedbackContext | null;
  /** Optional bounded diagnostic slice on compile_retry attempts only (never full Editor.log). */
  readonly errorSlice: string | null;
  readonly outputContract: {
    readonly editFormat: "localized_diff_or_unity_editor_builder";
    readonly forbidDirectUnityYamlEdits: true;
    readonly forbidAutomatedQaOrTests: true;
  };
}

export interface BuildScopedIndexInput {
  readonly worktreePath: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly taskScope: readonly string[];
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
  /**
   * Optional Control-Plane-verified repository-relative prefix of the Unity project
   * (e.g. "" for root-level or "unity" for a nested project). Overrides indexer default when set.
   */
  readonly unityProjectRelativePath?: string;
  readonly maxIndexedFiles?: number;
  readonly maxFileBytes?: number;
  /** Maximum number of directories visited during discovery, independent of accepted files. */
  readonly maxVisitedDirectories?: number;
  /** Maximum total directory entries inspected during discovery, independent of accepted files. */
  readonly maxVisitedEntries?: number;
  /** Maximum directory recursion depth beneath a verified scope root. */
  readonly maxTraversalDepth?: number;
}

export interface BuildTaskPacketInput {
  readonly worktreePath: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly expectedSpecRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly policyVersion: string;
  readonly unityEditorVersion: string;
  /**
   * Optional Control-Plane-verified repository-relative prefix of the Unity project
   * (e.g. "" or "unity"). Defaults to the configured ScopedContextIndexer prefix.
   */
  readonly unityProjectRelativePath?: string;
  readonly toolAllowlist: readonly string[];
  readonly deniedTools?: readonly string[];
  readonly requestedSlices?: readonly FileSliceRequest[];
  readonly maxDefaultSliceFiles?: number;
  readonly maxLinesPerSlice?: number;
  readonly maxTotalSliceBytes?: number;
  /** Optional max UTF-8 bytes allowed for compile_retry errorSlice (defaults to 8192). */
  readonly errorSliceMaxBytes?: number;
  readonly knownSecrets?: readonly string[];
}
