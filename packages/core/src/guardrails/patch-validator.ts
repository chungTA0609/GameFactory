import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { GuardrailError } from "./errors.js";
import {
  compileDenylistPatterns,
  compileScopeAllowlist,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  verifyCandidatePathInWorktree
} from "./path-guard.js";
import { DEFAULT_GUARDRAIL_POLICY } from "./policy.js";
import type {
  GuardrailPolicyConfig,
  GuardrailViolation,
  PatchFileStats,
  PatchValidationInput,
  PatchValidationResult
} from "./types.js";

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const HIGH_CONFIDENCE_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/
];

function normalizeHeaderPath(rawHeaderTarget: string): string | null {
  const withoutTab = rawHeaderTarget.split("\t")[0] ?? "";
  const cleaned = withoutTab.trim();
  if (cleaned === "/dev/null") {
    return null;
  }
  const strippedPrefix =
    cleaned.startsWith("a/") || cleaned.startsWith("b/") ? cleaned.slice(2) : cleaned;
  return strippedPrefix.replaceAll("\\", "/").replace(/^\.\//, "");
}

function pathsMatchForPlatform(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function countFileLines(absPath: string): number {
  const raw = readFileSync(absPath, "utf8");
  if (raw.length === 0) {
    return 0;
  }
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  return normalized.endsWith("\n") ? lines.length - 1 : lines.length;
}

interface ParsedUnifiedDiff {
  readonly valid: boolean;
  readonly reason?: string;
  readonly hunkCount: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly addedLineContents: readonly string[];
  readonly headerPaths: readonly string[];
}

function parseUnifiedDiff(diffText: string): ParsedUnifiedDiff {
  if (diffText.includes("\0")) {
    return {
      valid: false,
      reason: "Unified diff contains NUL bytes (binary content is not allowed in text patches).",
      hunkCount: 0,
      addedLines: 0,
      removedLines: 0,
      addedLineContents: [],
      headerPaths: []
    };
  }

  const lines = diffText.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let hunkCount = 0;
  let addedLines = 0;
  let removedLines = 0;
  const addedLineContents: string[] = [];
  const headerPaths: string[] = [];

  let inHunk = false;
  let expectedOldRemaining = 0;
  let expectedNewRemaining = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (!inHunk) {
      if (line.startsWith("--- ")) {
        const target = normalizeHeaderPath(line.slice(4));
        if (target !== null) {
          headerPaths.push(target);
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        const target = normalizeHeaderPath(line.slice(4));
        if (target !== null) {
          headerPaths.push(target);
        }
        continue;
      }
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.trim().length === 0
      ) {
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(line);
    if (hunkMatch !== null) {
      if (inHunk && (expectedOldRemaining !== 0 || expectedNewRemaining !== 0)) {
        return {
          valid: false,
          reason: `Previous unified diff hunk line counts did not match header (oldRemaining=${expectedOldRemaining}, newRemaining=${expectedNewRemaining}).`,
          hunkCount,
          addedLines,
          removedLines,
          addedLineContents,
          headerPaths
        };
      }
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      hunkCount += 1;
      inHunk = true;
      expectedOldRemaining = oldCount;
      expectedNewRemaining = newCount;
      if (expectedOldRemaining === 0 && expectedNewRemaining === 0) {
        inHunk = false;
      }
      continue;
    }

    if (!inHunk) {
      return {
        valid: false,
        reason: `Unexpected line outside unified diff hunk at line ${i + 1}: "${line.slice(0, 80)}".`,
        hunkCount,
        addedLines,
        removedLines,
        addedLineContents,
        headerPaths
      };
    }

    if (line === "\\ No newline at end of file") {
      continue;
    }

    const prefix = line[0];
    if (prefix === " ") {
      expectedOldRemaining -= 1;
      expectedNewRemaining -= 1;
    } else if (prefix === "-") {
      expectedOldRemaining -= 1;
      removedLines += 1;
    } else if (prefix === "+") {
      expectedNewRemaining -= 1;
      addedLines += 1;
      addedLineContents.push(line.slice(1));
    } else {
      return {
        valid: false,
        reason: `Malformed unified diff hunk body at line ${i + 1}: expected ' ', '+', or '-' prefix.`,
        hunkCount,
        addedLines,
        removedLines,
        addedLineContents,
        headerPaths
      };
    }

    if (expectedOldRemaining < 0 || expectedNewRemaining < 0) {
      return {
        valid: false,
        reason: `Unified diff hunk exceeded declared line counts at line ${i + 1}.`,
        hunkCount,
        addedLines,
        removedLines,
        addedLineContents,
        headerPaths
      };
    }

    if (expectedOldRemaining === 0 && expectedNewRemaining === 0) {
      inHunk = false;
    }
  }

  if (hunkCount === 0) {
    return {
      valid: false,
      reason: "Unified diff contains zero valid @@ hunks.",
      hunkCount,
      addedLines,
      removedLines,
      addedLineContents,
      headerPaths
    };
  }

  if (inHunk && (expectedOldRemaining !== 0 || expectedNewRemaining !== 0)) {
    return {
      valid: false,
      reason: `Final unified diff hunk line counts did not match header (oldRemaining=${expectedOldRemaining}, newRemaining=${expectedNewRemaining}).`,
      hunkCount,
      addedLines,
      removedLines,
      addedLineContents,
      headerPaths
    };
  }

  return {
    valid: true,
    hunkCount,
    addedLines,
    removedLines,
    addedLineContents,
    headerPaths
  };
}

/**
 * Deterministic localized text/C# patch validator (ADR-08, ADR-10, FCT-P0-08).
 * - Blocks direct text/YAML edits to `.unity`, `.prefab`, and `.meta`.
 * - Enforces canonical worktree/symlink/allowlist/denylist rules on every target path.
 * - Rejects binary/NUL content, header path spoofing, inline secret leaks, and
 *   unnecessary full-file rewrites on existing C#/text files.
 */
export function validateTextPatch(
  input: PatchValidationInput,
  policy: GuardrailPolicyConfig = DEFAULT_GUARDRAIL_POLICY
): PatchValidationResult {
  const violations: GuardrailViolation[] = [];
  const fileStats: PatchFileStats[] = [];

  if (input.files.length === 0) {
    violations.push({
      code: "GRD_PATCH_SYNTAX_INVALID",
      path: "",
      message: "Patch submission must contain at least one file."
    });
    return {
      allowed: false,
      files: fileStats,
      violations,
      summary: "Rejected empty patch submission."
    };
  }

  if (input.files.length > policy.patchPolicy.maxFilesPerPatch) {
    violations.push({
      code: "GRD_PATCH_SIZE_EXCEEDED",
      path: "",
      message: `Patch modifies ${input.files.length} files, exceeding maxFilesPerPatch (${policy.patchPolicy.maxFilesPerPatch}).`
    });
  }

  let taskScopeRules;
  let globalAllowlistRules;
  let denylistRules;
  try {
    taskScopeRules = compileScopeAllowlist(input.taskScope, {
      minWildcardPrefixSegments: policy.minWildcardPrefixSegments,
      label: "task.scope"
    });
    globalAllowlistRules = compileScopeAllowlist(policy.globalAllowlist, {
      minWildcardPrefixSegments: policy.minWildcardPrefixSegments,
      label: "globalAllowlist"
    });
    denylistRules = compileDenylistPatterns(policy.additionalDenylist);
  } catch (error) {
    if (error instanceof GuardrailError) {
      violations.push({
        code: error.code === "GRD_OVERBROAD_WILDCARD" ? "GRD_OVERBROAD_WILDCARD" : "GRD_PATH_INVALID",
        path: error.details.rejectedPaths?.[0] ?? "",
        message: error.message
      });
      return {
        allowed: false,
        files: fileStats,
        violations,
        summary: `Rejected patch due to invalid scope policy: ${error.message}`
      };
    }
    throw error;
  }

  const allowedExtSet = new Set(policy.patchPolicy.allowedTextPatchExtensions.map((e) => e.toLowerCase()));
  let totalPatchBytes = 0;

  for (const file of input.files) {
    const byteLength = Buffer.byteLength(file.unifiedDiff, "utf8");
    totalPatchBytes += byteLength;

    const pathCheck = verifyCandidatePathInWorktree({
      worktreePath: input.worktreePath,
      rawPath: file.path,
      taskScopeRules,
      policy,
      globalAllowlistRules,
      denylistRules,
      matchMetaViaCompanion: false
    });

    if (pathCheck.violations.length > 0) {
      violations.push(...pathCheck.violations);
    }

    const normalizedPath = pathCheck.normalizedPath ?? file.path;

    // ADR-08: Unconditionally block direct text/YAML patches to .unity, .prefab, and .meta.
    if (isUnitySerializedYamlPath(normalizedPath)) {
      violations.push({
        code: "GRD_DIRECT_UNITY_YAML_FORBIDDEN",
        path: normalizedPath,
        message: `Direct text/YAML patching of "${normalizedPath}" is forbidden (ADR-08). Use Unity Editor Builder scripts or Unity MCP.`
      });
      continue;
    }
    if (isUnityMetaPath(normalizedPath)) {
      violations.push({
        code: "GRD_DIRECT_META_EDIT_FORBIDDEN",
        path: normalizedPath,
        message: `Direct patching of Unity metadata file "${normalizedPath}" is forbidden (ADR-08); let Unity Editor generate/manage .meta files.`
      });
      continue;
    }

    const ext = extname(normalizedPath).toLowerCase();
    if (!allowedExtSet.has(ext)) {
      violations.push({
        code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
        path: normalizedPath,
        message: `File extension "${ext || "(none)"}" on "${normalizedPath}" is not permitted for localized text patches.`
      });
      continue;
    }

    const parsed = parseUnifiedDiff(file.unifiedDiff);
    if (!parsed.valid) {
      violations.push({
        code: "GRD_PATCH_SYNTAX_INVALID",
        path: normalizedPath,
        message: parsed.reason ?? `Invalid unified diff syntax for "${normalizedPath}".`
      });
      continue;
    }

    // Prevent diff header path spoofing (declaring in-scope path while diff headers target another path).
    for (const headerPath of parsed.headerPaths) {
      if (!pathsMatchForPlatform(headerPath, normalizedPath)) {
        violations.push({
          code: "GRD_PATCH_SYNTAX_INVALID",
          path: normalizedPath,
          message: `Unified diff header path "${headerPath}" does not match declared patch target "${normalizedPath}".`
        });
      }
    }

    // Scan added lines for high-confidence leaked secrets or known secret values.
    for (const addedLine of parsed.addedLineContents) {
      const matchedPattern = HIGH_CONFIDENCE_SECRET_PATTERNS.some((p) => p.test(addedLine));
      const matchedKnown =
        input.knownSecrets?.some((secret) => secret.length >= 6 && addedLine.includes(secret)) ??
        false;
      if (matchedPattern || matchedKnown) {
        violations.push({
          code: "GRD_PATCH_SECRET_CONTENT",
          path: normalizedPath,
          message: `Patch for "${normalizedPath}" appears to introduce a credential, private key, or known secret value.`
        });
        break;
      }
    }

    let existingLineCount: number | null = file.existingLineCount ?? null;
    if (
      existingLineCount === null &&
      file.isNewFile !== true &&
      pathCheck.existsOnDisk &&
      pathCheck.canonicalAbsolutePath !== null
    ) {
      try {
        existingLineCount = countFileLines(pathCheck.canonicalAbsolutePath);
      } catch {
        existingLineCount = null;
      }
    }

    const changedLines = parsed.addedLines + parsed.removedLines;
    if (file.isNewFile !== true && changedLines > policy.patchPolicy.maxChangedLinesPerFile) {
      violations.push({
        code: "GRD_PATCH_SIZE_EXCEEDED",
        path: normalizedPath,
        message: `Patch for existing file "${normalizedPath}" changes ${changedLines} lines, exceeding maxChangedLinesPerFile (${policy.patchPolicy.maxChangedLinesPerFile}). Split into narrower edits (ADR-10).`
      });
    }

    if (
      file.isNewFile !== true &&
      existingLineCount !== null &&
      existingLineCount >= policy.patchPolicy.fullFileRewriteMinLines
    ) {
      const deletedRatio = parsed.removedLines / existingLineCount;
      if (deletedRatio >= policy.patchPolicy.maxDeletedLineRatioForExistingFile) {
        violations.push({
          code: "GRD_FULL_FILE_REWRITE_DISCOURAGED",
          path: normalizedPath,
          message: `Patch for "${normalizedPath}" deletes ${parsed.removedLines}/${existingLineCount} lines (${Math.round(deletedRatio * 100)}%); use narrow localized hunks instead of full-file rewrites (ADR-10).`
        });
      }
    }

    fileStats.push({
      path: normalizedPath,
      hunkCount: parsed.hunkCount,
      addedLines: parsed.addedLines,
      removedLines: parsed.removedLines,
      existingLineCount,
      byteLength
    });
  }

  if (totalPatchBytes > policy.patchPolicy.maxPatchBytes) {
    violations.push({
      code: "GRD_PATCH_SIZE_EXCEEDED",
      path: "",
      message: `Total patch size (${totalPatchBytes} bytes) exceeds maxPatchBytes (${policy.patchPolicy.maxPatchBytes} bytes).`
    });
  }

  const allowed = violations.length === 0;
  const summary = allowed
    ? `Validated localized text patch across ${fileStats.length} file(s) (${totalPatchBytes} bytes).`
    : `Rejected text patch with ${violations.length} violation(s): ${violations.map((v) => `${v.code}(${v.path || "patch"})`).slice(0, 6).join(", ")}.`;

  return {
    allowed,
    files: fileStats,
    violations,
    summary
  };
}
