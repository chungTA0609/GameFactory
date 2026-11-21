export type DiagnosticSeverity = "error" | "warning" | "fatal";

export type DiagnosticCategory =
  | "csharp_compiler"
  | "dotnet_msbuild"
  | "unity_import"
  | "unity_batchmode"
  | "guardrail"
  | "runtime_exception"
  | "unknown";

export interface ExtractedDiagnostic {
  readonly category: DiagnosticCategory;
  readonly severity: DiagnosticSeverity;
  readonly code: string | null;
  readonly filePath: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly message: string;
}

export interface ExtractDiagnosticsInput {
  /** Raw stdout/stderr/log excerpt from dotnet, Unity.exe -logFile, or guardrail failure. */
  readonly rawOutput: string;
  readonly sourceKind: "roslyn" | "unity_batchmode" | "guardrail" | "generic";
  /** Hard UTF-8 byte limit for the formatted retry diagnostic payload (must be positive). */
  readonly maxBytes: number;
  /** Optional conservative estimated token cap (~4 chars/token). */
  readonly maxEstimatedTokens?: number;
  /** Optional task-allowed path prefixes to prioritize task-relevant diagnostics first. */
  readonly taskScopePrefixes?: readonly string[];
  /** Optional known secrets to redact before emitting diagnostics. */
  readonly knownSecrets?: readonly string[];
}

export interface DiagnosticSliceResult {
  readonly sourceKind: ExtractDiagnosticsInput["sourceKind"];
  readonly diagnostics: readonly ExtractedDiagnostic[];
  readonly stackTraceLines: readonly string[];
  readonly formattedPayload: string;
  readonly byteLength: number;
  readonly maxBytes: number;
  readonly truncated: boolean;
  readonly droppedDiagnosticCount: number;
  /** Always true: raw Editor.log / full stdout is never forwarded verbatim to LLM workers. */
  readonly rawLogOmitted: true;
}
