import type {
  ExtractedUnityDiagnostic,
  UnityDiagnosticCategory,
  UnityDiagnosticSeverity,
  UnityDiagnosticSliceResult
} from "./types.js";

export const DEFAULT_UNITY_ERROR_SLICE_MAX_BYTES = 8 * 1024;
const MAX_DIAGNOSTICS_EXTRACTED = 25;
const MAX_STACK_LINES = 12;

const CSHARP_DIAG_PATTERN =
  /^\s*(.+?\.(?:cs|shader|compute|hlsl|cginc|asmdef|csproj))\s*\((\d+)(?:,(\d+))?\)\s*:\s*(error|warning)\s+([A-Z]{2,6}\d{3,6})\s*:\s*(.+)$/i;

const GENERIC_CODE_DIAG_PATTERN =
  /^\s*(?:[^:\r\n]+:\s*)?(error|warning)\s+([A-Z]{2,6}\d{3,6})\s*:\s*(.+)$/i;

const UNITY_ERROR_MARKER_PATTERN =
  /(\[FactoryBuilder:ERROR\]|\b(?:Scripts have compiler errors|Error building Player|Compilation failed|Aborting batchmode|Asset import failed|Fatal error|Unhandled exception|MissingReferenceException|NullReferenceException|ArgumentException|InvalidOperationException|TypeLoadException|ExecuteMethod\b.*failed|CS\d{4})\b)/i;

const STACK_FRAME_PATTERN =
  /^\s*(?:at\s+[\w.<>`+,\[\]\s]+\(.*\)|[\w.<>`+]+\:[\w.<>`+]+\s*\(.*\)\s*\(at\s+.+:\d+\))/;

const SECRET_REDACTION_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi,
  /(postgres(?:ql)?:\/\/[^:\s/]+:)([^@\s]+)(@)/gi,
  /((?:api[_-]?key|password|passwd|secret|token|auth[_-]?token|keystore[_-]?password|key[_-]?password)\s*[:=]\s*["']?)([^\s"',;}{]{4,})/gi,
  /\b(?:sk-[A-Za-z0-9_\-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_\-]{20,})\b/g
];

export function redactUnitySecretsFromText(
  raw: string,
  knownSecrets: readonly string[] = []
): string {
  let output = raw;
  for (const secret of knownSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      output = output.split(trimmed).join("[REDACTED]");
    }
  }
  output = output.replace(SECRET_REDACTION_PATTERNS[0]!, "$1[REDACTED]");
  output = output.replace(SECRET_REDACTION_PATTERNS[1]!, "$1[REDACTED]$3");
  output = output.replace(SECRET_REDACTION_PATTERNS[2]!, "$1[REDACTED]");
  output = output.replace(SECRET_REDACTION_PATTERNS[3]!, "[REDACTED]");
  return output;
}

export function truncateUtf8ToMaxBytes(
  text: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(
      `truncateUtf8ToMaxBytes requires a positive integer maxBytes (received ${String(maxBytes)}).`
    );
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const suffix = "\n...[diagnostics truncated to configured byte budget]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const buf = Buffer.from(text, "utf8");
  if (maxBytes <= suffixBytes) {
    let sliceLen = maxBytes;
    while (sliceLen > 0 && (buf[sliceLen]! & 0xc0) === 0x80) {
      sliceLen -= 1;
    }
    return { text: buf.subarray(0, sliceLen).toString("utf8"), truncated: true };
  }
  let sliceLen = maxBytes - suffixBytes;
  while (sliceLen > 0 && (buf[sliceLen]! & 0xc0) === 0x80) {
    sliceLen -= 1;
  }
  return {
    text: `${buf.subarray(0, sliceLen).toString("utf8")}${suffix}`,
    truncated: true
  };
}

function normalizePathSlashes(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function inferCategory(code: string | null, line: string): UnityDiagnosticCategory {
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
  if (/import/i.test(line)) {
    return "unity_import";
  }
  return "unity_batchmode";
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

/**
 * Deterministic bounded Unity diagnostic extractor (ADR-09, FCT-P0-10, FCT-P1-03).
 * Never forwards full raw Unity Editor.log; redacts secrets and strictly caps UTF-8 bytes.
 */
export function extractBoundedUnityDiagnostics(input: {
  readonly rawOutput: string;
  readonly maxBytes?: number;
  readonly taskScopePrefixes?: readonly string[];
  readonly knownSecrets?: readonly string[];
}): UnityDiagnosticSliceResult {
  const maxBytes = input.maxBytes ?? DEFAULT_UNITY_ERROR_SLICE_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(
      `extractBoundedUnityDiagnostics requires a positive integer maxBytes (received ${String(maxBytes)}).`
    );
  }

  const redacted = redactUnitySecretsFromText(input.rawOutput, input.knownSecrets ?? []);
  const lines = redacted.replace(/\r\n/g, "\n").split("\n");

  const extracted: ExtractedUnityDiagnostic[] = [];
  const stackTraceLines: string[] = [];
  const seenKeys = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    const csMatch = CSHARP_DIAG_PATTERN.exec(line);
    if (csMatch !== null) {
      const severity = csMatch[4]!.toLowerCase() as UnityDiagnosticSeverity;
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
            category: inferCategory(code, line),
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
      const severity = genericCodeMatch[1]!.toLowerCase() as UnityDiagnosticSeverity;
      if (severity === "error") {
        const code = genericCodeMatch[2]!.toUpperCase();
        const message = genericCodeMatch[3]!.trim();
        const dedupKey = `${code}|${message}`;
        if (!seenKeys.has(dedupKey)) {
          seenKeys.add(dedupKey);
          extracted.push({
            category: inferCategory(code, line),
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
          category: inferCategory(null, line),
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

  const ordered = [...extracted].sort((a, b) => {
    const aScoped = matchesScopePrefix(a.filePath, input.taskScopePrefixes) ? 0 : 1;
    const bScoped = matchesScopePrefix(b.filePath, input.taskScopePrefixes) ? 0 : 1;
    return aScoped - bScoped;
  });

  const keptDiagnostics = ordered.slice(0, MAX_DIAGNOSTICS_EXTRACTED);
  const droppedDiagnosticCount = Math.max(0, ordered.length - keptDiagnostics.length);

  const formattedLines: string[] = ["[diagnostics source=unity_batchmode]"];
  if (keptDiagnostics.length === 0) {
    const tail = lines
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .slice(-6);
    if (tail.length === 0) {
      formattedLines.push("No structured diagnostics captured in Unity output.");
    } else {
      formattedLines.push("Summary tail (no structured Unity compiler diagnostic matched):");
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

  const capped = truncateUtf8ToMaxBytes(formattedLines.join("\n"), maxBytes);

  return {
    sourceKind: "unity_batchmode",
    diagnostics: keptDiagnostics,
    stackTraceLines,
    formattedPayload: capped.text,
    byteLength: Buffer.byteLength(capped.text, "utf8"),
    maxBytes,
    truncated: capped.truncated || droppedDiagnosticCount > 0,
    droppedDiagnosticCount,
    rawLogOmitted: true
  };
}
