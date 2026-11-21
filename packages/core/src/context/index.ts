export {
  ContextError,
  type ContextErrorCode,
  type ContextErrorDetails
} from "./errors.js";

export {
  PROMPT_PREFIX_SCHEMA_VERSION,
  TASK_PACKET_SCHEMA_VERSION,
  type BuildScopedIndexInput,
  type BuildTaskPacketInput,
  type ContextTraversalStats,
  type ExtractedInterfaceSignature,
  type FileSlice,
  type FileSliceRequest,
  type IndexedFileEntry,
  type InterfaceSymbolKind,
  type PromptPrefixMetadata,
  type ReworkFeedbackContext,
  type ScopedContextIndex,
  type StatelessTaskPacket
} from "./types.js";

export { extractInterfaceSignatures } from "./csharp-signatures.js";
export { ScopedContextIndexer } from "./indexer.js";
export { buildStablePromptPrefixMetadata, StatelessTaskPacketBuilder } from "./packet-builder.js";
