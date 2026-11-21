import { redactSecretsFromText } from "../config/secrets.js";
import type {
  DiagnosticCategory,
  DiagnosticSeverity,
  DiagnosticSliceResult,
  ExtractDiagnosticsInput,
  ExtractedDiagnostic
} from "./types.js";

// Matches Roslyn/MSBuild/Unity C# errors such as:
//   Assets/Scripts/Player.cs(42,13): error CS1002: ; expected [Assembly-CSharp.csproj]
//   Assets\Scripts\Player.cs(42,13): warning CS0168: ...
const CSHARP_DIAG_PATTERN =
  /^\s*(.+?\.(?:cs|shader|compute|hlsl|cginc|asmdef|csproj))\s*\((\d+)(?:,(\d+))?\)\s*:\s*(error|warning)\s+([A-Z]{2,6}\d{3,6})\s*:\s*(.+)$/i;

// Matches standalone MSBuild/Roslyn errors without file/line:
//   MSBUILD : error MSB1009: Project file does not exist.
const GENERIC_CODE_DIAG_PATTERN =
  /^\s*(?:[^:\r\n]+:\s*)?(error|warning)\s+([A-Z]{2,6}\d{3,6})\s*:\s*(.+)$/i;

// Matches Unity batchmode fatal/import/compile failure markers.
const UNITY_ERROR_MARKER_PATTERN =
  /\b(Scripts have compiler errors|Error building Player|Compilation failed|Aborting batchmode|Asset import failed|Fatal error|Unhandled exception|MissingReferenceException|NullReferenceException|ArgumentException|InvalidOperationException|TypeLoadException|CS\d{4})\b/i;

// Matches C# / .NET / Unity stack trace lines.
const STACK_FRAME_PATTERN =
  /^\s*(?:at\s+[\w.<>`+,\[\]\s]+\(.*\)|[\w.<>`+]+\:[\w.<>`+]+\s*\(.*\)\s*\(at\s+.+:\d+\))/;

const MAX_DIAGNOSTICS_EXTRACTED = 25;
const MAX_STACK_LINES = 12;
export const DEFAULT_ERROR_SLICE_MAX_BYTES = 8 * 1024;

function normalizePathSlashes(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function inferCategory(
  sourceKind: ExtractDiagnosticsInput["sourceKind"],
  code: string | null,
  line: string
): DiagnosticCategory {
  if (sourceKind === "guardrail") {
    return "guardrail";
  }
  if (code !== null) {
    const upper = code.toUpperCase();
    if (upper.startsWith("CS")) {
      return "csharp_compiler";
    }
    if (upper.startsWith("MSB") || upper.startsWith("NETSDK") || upper.startsWith("NU")) {
      return "dotnet_msbuild";
    }
  }
  if (/Exception\b/.test(line)) {
    return "runtime_exception";
  }
  if (sourceKind === "unity_batchmode") {
    return /import/i.test(line) ? "unity_import" : "unity_batchmode";
  }
  if (sourceKind === "roslyn") {
    return "dotnet_msbuild";
  }
  return "unknown";
}

function matchesScopePrefix(
  filePath: string | null,
  prefixes: readonly string[] | undefined
): boolean {
  if (filePath === null || prefixes === undefined || prefixes.length === 0) {
    return false;
  }
  const lower = filePath.toLowerCase();
  return prefixes.some((raw) => {
    const clean = raw
      .trim()
      .replaceAll("\\", "/")
      .replace(/\/\*\*$/, "")
      .replace(/\/\*$/, "")
      .toLowerCase();
    return clean.length > 0 && (lower === clean || lower.startsWith(`${clean}/`) || lower.includes(clean));
  });
}

export function truncateUtf8ToMaxBytes(
  text: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`truncateUtf8ToMaxBytes requires a positive integer maxBytes (received ${String(maxBytes)}).`);
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const suffix = "\n...[diagnostics truncated to configured byte budget]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    let sliceLen = maxBytes;
    const buf = Buffer.from(text, "utf8");
    while (sliceLen > 0 && (buf[sliceLen]! & 0xc0) === 0x80) {
      sliceLen -= 1;
    }
    return {
      text: buf.subarray(0, sliceLen).toString("utf8"),
      truncated: true
    };
  }
  let sliceLen = maxBytes - suffixBytes;
  const buf = Buffer.from(text, "utf8");
  // Avoid splitting a multi-byte UTF-8 character in the middle.
  while (sliceLen > 0 && (buf[sliceLen]! & 0xc0) === 0x80) {
    sliceLen -= 1;
  }
  return {
    text: `${buf.subarray(0, sliceLen).toString("utf8")}${suffix}`,
    truncated: true
  };
}

/**
 * Normalizes, optionally redacts secrets from, and UTF-8 byte-caps a diagnostic error slice
 * before persisting to `task_attempts.error_slice` or attaching to a `compile_retry` packet.
 */
export function boundDiagnosticErrorSlice(
  rawText: string,
  options: {
    readonly maxBytes?: number;
    readonly knownSecrets?: readonly string[];
    readonly redactSecrets?: boolean;
  } = {}
): string {
  const maxBytes = options.maxBytes ?? DEFAULT_ERROR_SLICE_MAX_BYTES;
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  const sanitized =
    options.redactSecrets === false
      ? normalized
      : redactSecretsFromText(normalized, options.knownSecrets ?? []);
  return truncateUtf8ToMaxBytes(sanitized, maxBytes).text;
}

/**
 * Deterministic diagnostic & stack-trace slicer (ADR-09, FCT-P0-10).
 * Extracts ONLY relevant error diagnostics (category, code, file, line, message)
 * and a narrow stack trace, redacted for secrets and strictly capped by UTF-8 byte budget.
 * Never returns full Unity Editor.log or unbounded stdout/stderr to an LLM worker.
 */
export function extractBoundedDiagnostics(
  input: ExtractDiagnosticsInput
): DiagnosticSliceResult {
  if (!Number.isInteger(input.maxBytes) || input.maxBytes <= 0) {
    throw new Error(`extractBoundedDiagnostics requires a positive integer maxBytes (received ${String(input.maxBytes)}).`);
  }

  const effectiveMaxBytes =
    input.maxEstimatedTokens !== undefined && input.maxEstimatedTokens > 0
      ? Math.min(input.maxBytes, Math.floor(input.maxEstimatedTokens * 4))
      : input.maxBytes;

  const redacted = redactSecretsFromText(input.rawOutput, input.knownSecrets ?? []);
  const lines = redacted.replace(/\r\n/g, "\n").split("\n");

  const extracted: ExtractedDiagnostic[] = [];
  const stackTraceLines: string[] = [];
  const seenKeys = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    const csMatch = CSHARP_DIAG_PATTERN.exec(line);
    if (csMatch !== null) {
      const severity = csMatch[4]!.toLowerCase() as DiagnosticSeverity;
      if (severity === "error") {
        const filePath = normalizePathSlashes(csMatch[1]!);
        const lineNum = Number.parseInt(csMatch[2]!, 10);
        const colNum = csMatch[3] !== undefined ? Number.parseInt(csMatch[3], 10) : null;
        const code = csMatch[5]!.toUpperCase();
        const message = csMatch[6]!.trim();
        const dedupKey = `${code}|${filePath}|${lineNum}|${message}`;
        if (!seenKeys.has(dedupKey)) {
          seenKeys.add(dedupKey);
          extracted.push({
            category: inferCategory(input.sourceKind, code, line),
            severity,
            code,
            filePath,
            line: lineNum,
            column: colNum,
            message
          });
        }
      }
      continue;
    }

    const genericCodeMatch = GENERIC_CODE_DIAG_PATTERN.exec(line);
    if (genericCodeMatch !== null) {
      const severity = genericCodeMatch[1]!.toLowerCase() as DiagnosticSeverity;
      if (severity === "error") {
        const code = genericCodeMatch[2]!.toUpperCase();
        const message = genericCodeMatch[3]!.trim();
        const dedupKey = `${code}|${message}`;
        if (!seenKeys.has(dedupKey)) {
          seenKeys.add(dedupKey);
          extracted.push({
            category: inferCategory(input.sourceKind, code, line),
            severity,
            code,
            filePath: null,
            line: null,
            column: null,
            message
          });
        }
      }
      continue;
    }

    if (STACK_FRAME_PATTERN.test(line)) {
      if (stackTraceLines.length < MAX_STACK_LINES) {
        stackTraceLines.push(line);
      }
      continue;
    }

    if (UNITY_ERROR_MARKER_PATTERN.test(line)) {
      const dedupKey = `marker|${line}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        extracted.push({
          category: inferCategory(input.sourceKind, null, line),
          severity: /fatal|aborting/i.test(line) ? "fatal" : "error",
          code: null,
          filePath: null,
          line: null,
          column: null,
          message: line
        });
      }
    }
  }

  // Prioritize task-scoped diagnostics first while retaining referenced/compiler diagnostics.
  const ordered = [...extracted].sort((a, b) => {
    const aScoped = matchesScopePrefix(a.filePath, input.taskScopePrefixes) ? 0 : 1;
    const bScoped = matchesScopePrefix(b.filePath, input.taskScopePrefixes) ? 0 : 1;
    return aScoped - bScoped;
  });

  const keptDiagnostics = ordered.slice(0, MAX_DIAGNOSTICS_EXTRACTED);
  const droppedDiagnosticCount = Math.max(0, ordered.length - keptDiagnostics.length);

  const formattedLines: string[] = [`[diagnostics source=${input.sourceKind}]`];

  if (keptDiagnostics.length === 0) {
    // Fallback: include only the last few non-empty lines, never the full raw log.
    const tail = lines
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(-6);
    if (tail.length === 0) {
      formattedLines.push("No structured diagnostics captured in process output.");
    } else {
      formattedLines.push("Summary tail (no structured compiler diagnostic matched):");
      for (const t of tail) {
        formattedLines.push(`- ${t}`);
      }
    }
  } else {
    for (const d of keptDiagnostics) {
      const loc =
        d.filePath !== null
          ? `${d.filePath}${d.line !== null ? `:${d.line}${d.column !== null ? `:${d.column}` : ""}` : ""}`
          : "general";
      const codeTag = d.code !== null ? ` ${d.code}` : "";
      formattedLines.push(`- [${d.category}/${d.severity}${codeTag}] ${loc}: ${d.message}`);
    }
  }

  if (stackTraceLines.length > 0) {
    formattedLines.push("[stack_trace]");
    for (const frame of stackTraceLines) {
      formattedLines.push(`  ${frame}`);
    }
  }

  const rawFormatted = formattedLines.join("\n");
  const capped = truncateUtf8ToMaxBytes(rawFormatted, effectiveMaxBytes);

  return {
    sourceKind: input.sourceKind,
    diagnostics: keptDiagnostics,
    stackTraceLines,
    formattedPayload: capped.text,
    byteLength: Buffer.byteLength(capped.text, "utf8"),
    maxBytes: effectiveMaxBytes,
    truncated: capped.truncated || droppedDiagnosticCount > 0,
    droppedDiagnosticCount,
    rawLogOmitted: true
  };
}
