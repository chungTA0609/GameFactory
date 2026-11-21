import { extname } from "node:path";
import type { ExtractedInterfaceSignature } from "./types.js";

const NAMESPACE_PATTERN = /^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.]*)/;
const TYPE_DECL_PATTERN =
  /^\s*(?:(?:public|internal|protected|private|sealed|abstract|static|partial|readonly|ref)\s+)*(interface|class|struct|enum)\s+([A-Za-z_][A-Za-z0-9_<>]*)(?:\s*:\s*([^{]+))?/;
const MEMBER_DECL_PATTERN =
  /^\s*(?:(?:public|protected|internal)\s+)(?:(?:static|virtual|override|abstract|async|sealed|new|extern|readonly)\s+)*([A-Za-z_][A-Za-z0-9_<>,.\[\]?\s]*?)\s+([A-Za-z_][A-Za-z0-9_<>]*)\s*(\([^)]*\)|\s*\{\s*(?:get|set))/;

const MAX_SIGNATURES_PER_FILE = 80;

/**
 * Deterministic 0-LLM interface/type signature extractor for Unity C# (.cs)
 * and Assembly Definition (.asmdef) files. Never executes code or calls an LLM.
 */
export function extractInterfaceSignatures(
  filePath: string,
  content: string
): readonly ExtractedInterfaceSignature[] {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".asmdef") {
    try {
      const parsed = JSON.parse(content) as {
        name?: unknown;
        rootNamespace?: unknown;
        references?: unknown;
      };
      const name = typeof parsed.name === "string" ? parsed.name : filePath;
      const refs = Array.isArray(parsed.references)
        ? parsed.references.filter((r): r is string => typeof r === "string")
        : [];
      const rootNs =
        typeof parsed.rootNamespace === "string" && parsed.rootNamespace.length > 0
          ? ` rootNamespace=${parsed.rootNamespace}`
          : "";
      return [
        {
          kind: "asmdef",
          name,
          signature: `asmdef ${name}${rootNs} references=[${refs.join(", ")}]`,
          lineNumber: 1
        }
      ];
    } catch {
      return [];
    }
  }

  if (ext !== ".cs") {
    return [];
  }

  const signatures: ExtractedInterfaceSignature[] = [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let inBlockComment = false;

  for (let i = 0; i < lines.length && signatures.length < MAX_SIGNATURES_PER_FILE; i += 1) {
    let line = lines[i]!;
    if (inBlockComment) {
      const endIdx = line.indexOf("*/");
      if (endIdx === -1) {
        continue;
      }
      line = line.slice(endIdx + 2);
      inBlockComment = false;
    }

    const blockStart = line.indexOf("/*");
    if (blockStart !== -1) {
      const blockEnd = line.indexOf("*/", blockStart + 2);
      if (blockEnd === -1) {
        line = line.slice(0, blockStart);
        inBlockComment = true;
      } else {
        line = `${line.slice(0, blockStart)} ${line.slice(blockEnd + 2)}`;
      }
    }

    const slashComment = line.indexOf("//");
    if (slashComment !== -1) {
      line = line.slice(0, slashComment);
    }

    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("[") || trimmed.startsWith("using ")) {
      continue;
    }

    const nsMatch = NAMESPACE_PATTERN.exec(trimmed);
    if (nsMatch !== null) {
      signatures.push({
        kind: "namespace",
        name: nsMatch[1]!,
        signature: `namespace ${nsMatch[1]!}`,
        lineNumber: i + 1
      });
      continue;
    }

    const typeMatch = TYPE_DECL_PATTERN.exec(trimmed);
    if (typeMatch !== null) {
      const kind = typeMatch[1] as "interface" | "class" | "struct" | "enum";
      const name = typeMatch[2]!;
      const bases = typeMatch[3]?.trim().replace(/\{.*$/, "").trim();
      signatures.push({
        kind,
        name,
        signature: bases && bases.length > 0 ? `${kind} ${name} : ${bases}` : `${kind} ${name}`,
        lineNumber: i + 1
      });
      continue;
    }

    const memberMatch = MEMBER_DECL_PATTERN.exec(trimmed);
    if (memberMatch !== null) {
      const returnType = memberMatch[1]!.replace(/\s+/g, " ").trim();
      const name = memberMatch[2]!;
      const tail = memberMatch[3]!.trim();
      if (
        returnType === "return" ||
        returnType === "if" ||
        returnType === "for" ||
        returnType === "while" ||
        returnType === "switch" ||
        returnType === "catch"
      ) {
        continue;
      }
      const isProperty = tail.startsWith("{");
      signatures.push({
        kind: isProperty ? "property" : "method",
        name,
        signature: isProperty ? `${returnType} ${name} { ... }` : `${returnType} ${name}${tail}`,
        lineNumber: i + 1
      });
    }
  }

  return signatures;
}
