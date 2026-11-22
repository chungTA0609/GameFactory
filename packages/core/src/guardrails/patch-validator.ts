import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { unquoteGitPath } from "../worktrees/git-runner.js";
import { GuardrailError } from "./errors.js";
import {
  compileDenylistPatterns,
  compileScopeAllowlist,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  normalizeUnityProjectRootPrefix,
  resolveGuardrailPolicyForUnityProject,
  resolveScopedAllowlistForUnityProject,
  validateConcreteRelativePath,
  verifyCandidatePathInWorktree
} from "./path-guard.js";
import {
  DEFAULT_ALLOWED_GIT_FILE_MODES,
  DEFAULT_GUARDRAIL_POLICY,
  PERMITTED_REGULAR_GIT_FILE_MODES
} from "./policy.js";
import type {
  GuardrailPolicyConfig,
  GuardrailViolation,
  PatchFileStats,
  PatchValidationInput,
  PatchValidationResult
} from "./types.js";

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const OCTAL_GIT_MODE_PATTERN = /^[0-7]{6}$/;
const INDEX_HEADER_PATTERN = /^([0-9a-f]{4,64})\.\.([0-9a-f]{4,64})(?: (\S+))?$/i;
const SIMILARITY_INDEX_PATTERN = /^(similarity|dissimilarity) index (100|[1-9]?\d)%$/;

const HIGH_CONFIDENCE_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/
];

function pathsMatchForPlatform(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function getErrnoCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function readRegularFileLineCount(
  absPath: string,
  normalizedPath: string
):
  | { readonly ok: true; readonly lineCount: number }
  | { readonly ok: false; readonly violation: GuardrailViolation } {
  let stat;
  try {
    stat = lstatSync(absPath);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === null) {
      throw error;
    }
    if (code === "ELOOP") {
      return {
        ok: false,
        violation: {
          code: "GRD_SYMLINK_FORBIDDEN",
          path: normalizedPath,
          message: `Symbolic link loop detected while inspecting "${normalizedPath}".`
        }
      };
    }
    const detail = error instanceof Error ? error.message : "lstat failure";
    return {
      ok: false,
      violation: {
        code: "GRD_PATH_VERIFICATION_FAILED",
        path: normalizedPath,
        message: `Failed to inspect existing file "${normalizedPath}" (${code}): ${detail}`
      }
    };
  }

  if (stat.isSymbolicLink()) {
    return {
      ok: false,
      violation: {
        code: "GRD_SYMLINK_FORBIDDEN",
        path: normalizedPath,
        message: `Existing target "${normalizedPath}" is a symbolic link or NTFS junction.`
      }
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      violation: {
        code: "GRD_PATH_INVALID",
        path: normalizedPath,
        message: `Existing target "${normalizedPath}" is not a regular file (directories and special files cannot be text-patched).`
      }
    };
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0);

  let fd: number | undefined;
  try {
    fd = openSync(absPath, openFlags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return {
        ok: false,
        violation: {
          code: "GRD_PATH_INVALID",
          path: normalizedPath,
          message: `Existing target "${normalizedPath}" is not a regular file.`
        }
      };
    }
    const raw = readFileSync(fd, "utf8");
    if (raw.length === 0) {
      return { ok: true, lineCount: 0 };
    }
    const normalized = raw.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    return {
      ok: true,
      lineCount: normalized.endsWith("\n") ? lines.length - 1 : lines.length
    };
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === null) {
      throw error;
    }
    if (code === "ELOOP") {
      return {
        ok: false,
        violation: {
          code: "GRD_SYMLINK_FORBIDDEN",
          path: normalizedPath,
          message: `Refused to open symbolic link "${normalizedPath}".`
        }
      };
    }
    if (code === "EISDIR" || code === "ENOTDIR") {
      return {
        ok: false,
        violation: {
          code: "GRD_PATH_INVALID",
          path: normalizedPath,
          message: `Existing target "${normalizedPath}" cannot be read as a regular text file (${code}).`
        }
      };
    }
    const detail = error instanceof Error ? error.message : "read failure";
    return {
      ok: false,
      violation: {
        code: "GRD_PATH_VERIFICATION_FAILED",
        path: normalizedPath,
        message: `Failed to read existing file "${normalizedPath}" (${code}): ${detail}`
      }
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read completion.
      }
    }
  }
}

function readQuotedToken(
  input: string,
  startIndex: number
): { readonly token: string; readonly endIndex: number } | null {
  if (input[startIndex] !== '"') {
    return null;
  }
  let escaped = false;
  for (let i = startIndex + 1; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      return {
        token: input.slice(startIndex, i + 1),
        endIndex: i + 1
      };
    }
  }
  return null;
}

function parseDiffGitHeader(
  rest: string
): { readonly oldPath: string; readonly newPath: string } | null {
  if (rest.length === 0) {
    return null;
  }

  let rawOld: string;
  let rawNew: string;

  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0);
    if (first === null || rest[first.endIndex] !== " ") {
      return null;
    }
    rawOld = first.token;
    rawNew = rest.slice(first.endIndex + 1);
    if (rawNew.length === 0) {
      return null;
    }
    if (rawNew.startsWith('"')) {
      const second = readQuotedToken(rawNew, 0);
      if (second === null || second.endIndex !== rawNew.length) {
        return null;
      }
    }
  } else {
    if (!rest.startsWith("a/")) {
      return null;
    }
    const quotedSecondIdx = rest.indexOf(' "b/');
    if (quotedSecondIdx !== -1) {
      if (rest.indexOf(' "b/', quotedSecondIdx + 1) !== -1) {
        return null;
      }
      rawOld = rest.slice(0, quotedSecondIdx);
      rawNew = rest.slice(quotedSecondIdx + 1);
      const second = readQuotedToken(rawNew, 0);
      if (second === null || second.endIndex !== rawNew.length) {
        return null;
      }
    } else {
      const splitIndices: number[] = [];
      let searchFrom = 2;
      while (searchFrom < rest.length) {
        const idx = rest.indexOf(" b/", searchFrom);
        if (idx === -1) {
          break;
        }
        splitIndices.push(idx);
        searchFrom = idx + 1;
      }

      if (splitIndices.length === 0) {
        return null;
      }
      if (splitIndices.length === 1) {
        const splitAt = splitIndices[0]!;
        rawOld = rest.slice(0, splitAt);
        rawNew = rest.slice(splitAt + 1);
      } else {
        const matchingSplits = splitIndices.filter(
          (idx) => rest.slice(2, idx) === rest.slice(idx + 3)
        );
        if (matchingSplits.length !== 1) {
          return null;
        }
        const splitAt = matchingSplits[0]!;
        rawOld = rest.slice(0, splitAt);
        rawNew = rest.slice(splitAt + 1);
      }
    }
  }

  const unquotedOld = unquoteGitPath(rawOld);
  const unquotedNew = unquoteGitPath(rawNew);
  if (!unquotedOld.startsWith("a/") || !unquotedNew.startsWith("b/")) {
    return null;
  }

  const oldPath = unquotedOld.slice(2);
  const newPath = unquotedNew.slice(2);
  if (oldPath.length === 0 || newPath.length === 0) {
    return null;
  }

  return { oldPath, newPath };
}

type ParsedDiffFileHeader =
  | { readonly kind: "dev_null" }
  | { readonly kind: "path"; readonly rawPath: string }
  | { readonly kind: "invalid"; readonly reason: string };

function parseDiffFileHeaderTarget(
  rawHeaderTarget: string,
  expectedSide: "old" | "new"
): ParsedDiffFileHeader {
  let targetToken: string;
  if (rawHeaderTarget.startsWith('"')) {
    const quoted = readQuotedToken(rawHeaderTarget, 0);
    if (quoted === null) {
      return { kind: "invalid", reason: "Unterminated quoted path in unified diff file header." };
    }
    const trailing = rawHeaderTarget.slice(quoted.endIndex);
    if (trailing.length > 0 && !trailing.startsWith("\t")) {
      return { kind: "invalid", reason: "Unexpected trailing text after quoted path in unified diff file header." };
    }
    targetToken = unquoteGitPath(quoted.token);
  } else {
    targetToken = (rawHeaderTarget.split("\t")[0] ?? "").trim();
  }

  if (targetToken.length === 0) {
    return { kind: "invalid", reason: "Empty path in unified diff file header." };
  }
  if (targetToken === "/dev/null") {
    return { kind: "dev_null" };
  }

  const expectedPrefix = expectedSide === "old" ? "a/" : "b/";
  const stripped = targetToken.startsWith(expectedPrefix)
    ? targetToken.slice(expectedPrefix.length)
    : targetToken;

  if (stripped.length === 0) {
    return { kind: "invalid", reason: `Empty target path after stripping "${expectedPrefix}" prefix.` };
  }

  return { kind: "path", rawPath: stripped };
}

function parseRenameOrCopyTarget(rawTarget: string): string | null {
  if (rawTarget.length === 0) {
    return null;
  }
  if (rawTarget.startsWith('"')) {
    const quoted = readQuotedToken(rawTarget, 0);
    if (quoted === null || quoted.endIndex !== rawTarget.length) {
      return null;
    }
    const unquoted = unquoteGitPath(quoted.token);
    return unquoted.length > 0 ? unquoted : null;
  }
  return rawTarget;
}

interface DeclaredGitMode {
  readonly headerLabel: string;
  readonly mode: string;
}

interface ParsedUnifiedDiff {
  readonly hunkCount: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly addedLineContents: readonly string[];
  readonly hasNonZeroOldHunk: boolean;
  readonly hasNonZeroNewHunk: boolean;
  readonly diffGitHeader: { readonly oldPath: string; readonly newPath: string } | null;
  readonly oldHeader: { readonly kind: "dev_null" } | { readonly kind: "path"; readonly rawPath: string } | null;
  readonly newHeader: { readonly kind: "dev_null" } | { readonly kind: "path"; readonly rawPath: string } | null;
  readonly renameFrom: string | null;
  readonly renameTo: string | null;
  readonly copyFrom: string | null;
  readonly copyTo: string | null;
  readonly similarityIndex: number | null;
  readonly newFileMode: string | null;
  readonly deletedFileMode: string | null;
  readonly oldMode: string | null;
  readonly newMode: string | null;
  readonly indexOldIsZero: boolean;
  readonly indexNewIsZero: boolean;
  readonly indexMode: string | null;
  readonly declaredModes: readonly DeclaredGitMode[];
  readonly binaryErrors: readonly string[];
  readonly syntaxErrors: readonly string[];
}

function parseUnifiedDiff(diffText: string): ParsedUnifiedDiff {
  const binaryErrors: string[] = [];
  const syntaxErrors: string[] = [];
  const declaredModes: DeclaredGitMode[] = [];
  const addedLineContents: string[] = [];

  const baseEmpty = (): ParsedUnifiedDiff => ({
    hunkCount: 0,
    addedLines: 0,
    removedLines: 0,
    addedLineContents,
    hasNonZeroOldHunk: false,
    hasNonZeroNewHunk: false,
    diffGitHeader: null,
    oldHeader: null,
    newHeader: null,
    renameFrom: null,
    renameTo: null,
    copyFrom: null,
    copyTo: null,
    similarityIndex: null,
    newFileMode: null,
    deletedFileMode: null,
    oldMode: null,
    newMode: null,
    indexOldIsZero: false,
    indexNewIsZero: false,
    indexMode: null,
    declaredModes,
    binaryErrors,
    syntaxErrors
  });

  if (diffText.includes("\0")) {
    binaryErrors.push(
      "Unified diff contains NUL bytes (binary content is not allowed in text patches)."
    );
    return baseEmpty();
  }

  const lines = diffText.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let hunkCount = 0;
  let addedLines = 0;
  let removedLines = 0;
  let hasNonZeroOldHunk = false;
  let hasNonZeroNewHunk = false;

  let diffGitHeader: { readonly oldPath: string; readonly newPath: string } | null = null;
  let oldHeader: { readonly kind: "dev_null" } | { readonly kind: "path"; readonly rawPath: string } | null = null;
  let newHeader: { readonly kind: "dev_null" } | { readonly kind: "path"; readonly rawPath: string } | null = null;
  let renameFrom: string | null = null;
  let renameTo: string | null = null;
  let copyFrom: string | null = null;
  let copyTo: string | null = null;
  let similarityIndex: number | null = null;
  let dissimilarityIndex: number | null = null;
  let newFileMode: string | null = null;
  let deletedFileMode: string | null = null;
  let oldMode: string | null = null;
  let newMode: string | null = null;
  let indexOldHash: string | null = null;
  let indexNewHash: string | null = null;
  let indexMode: string | null = null;

  let hasSeenAnyHeader = false;
  let hasSeenHunk = false;
  let inHunk = false;
  let expectedOldRemaining = 0;
  let expectedNewRemaining = 0;

  const parseModeHeader = (
    rawValue: string,
    headerLabel: string,
    existing: string | null,
    lineNumber: number
  ): string | null => {
    if (existing !== null) {
      syntaxErrors.push(
        `Duplicate "${headerLabel}" header at line ${lineNumber}.`
      );
      return existing;
    }
    if (rawValue !== rawValue.trim() || !OCTAL_GIT_MODE_PATTERN.test(rawValue)) {
      syntaxErrors.push(
        `Malformed Git mode "${rawValue}" in "${headerLabel}" header at line ${lineNumber}; expected a 6-digit octal Git file mode.`
      );
      return null;
    }
    declaredModes.push({ headerLabel, mode: rawValue });
    return rawValue;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNumber = i + 1;

    if (!inHunk) {
      const hunkMatch = HUNK_HEADER_PATTERN.exec(line);
      if (hunkMatch !== null) {
        const oldStart = Number.parseInt(hunkMatch[1]!, 10);
        const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
        const newStart = Number.parseInt(hunkMatch[3]!, 10);
        const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

        if (
          !Number.isSafeInteger(oldStart) ||
          !Number.isSafeInteger(oldCount) ||
          !Number.isSafeInteger(newStart) ||
          !Number.isSafeInteger(newCount) ||
          (oldStart === 0 && oldCount > 0) ||
          (newStart === 0 && newCount > 0) ||
          (oldCount === 0 && newCount === 0)
        ) {
          syntaxErrors.push(
            `Malformed unified diff hunk header at line ${lineNumber}: "${line.slice(0, 80)}".`
          );
          break;
        }

        if (oldStart > 0 || oldCount > 0) {
          hasNonZeroOldHunk = true;
        }
        if (newStart > 0 || newCount > 0) {
          hasNonZeroNewHunk = true;
        }

        hunkCount += 1;
        hasSeenHunk = true;
        inHunk = true;
        expectedOldRemaining = oldCount;
        expectedNewRemaining = newCount;
        continue;
      }

      if (hasSeenHunk) {
        if (line === "\\ No newline at end of file") {
          continue;
        }
        syntaxErrors.push(
          `Unexpected line outside unified diff hunk after hunks began at line ${lineNumber}: "${line.slice(0, 80)}" (multi-file or post-hunk headers are forbidden).`
        );
        break;
      }

      if (line.trim().length === 0) {
        continue;
      }

      if (line === "GIT binary patch" || /^Binary files .+ and .+ differ$/.test(line)) {
        binaryErrors.push(
          `Binary patch indicator at line ${lineNumber} ("${line.slice(0, 80)}") is not allowed in localized text patches.`
        );
        break;
      }

      if (line.startsWith("diff --git ")) {
        if (diffGitHeader !== null || hasSeenAnyHeader) {
          syntaxErrors.push(
            `Unexpected duplicate or out-of-order "diff --git" header at line ${lineNumber} (each patch entry must target exactly one file).`
          );
          break;
        }
        const parsedGitHeader = parseDiffGitHeader(line.slice("diff --git ".length));
        if (parsedGitHeader === null) {
          syntaxErrors.push(
            `Malformed or ambiguous "diff --git" header at line ${lineNumber}: "${line.slice(0, 100)}".`
          );
          break;
        }
        diffGitHeader = parsedGitHeader;
        hasSeenAnyHeader = true;
        continue;
      }

      if (line.startsWith("new file mode ")) {
        hasSeenAnyHeader = true;
        newFileMode = parseModeHeader(
          line.slice("new file mode ".length),
          "new file mode",
          newFileMode,
          lineNumber
        );
        continue;
      }

      if (line.startsWith("deleted file mode ")) {
        hasSeenAnyHeader = true;
        deletedFileMode = parseModeHeader(
          line.slice("deleted file mode ".length),
          "deleted file mode",
          deletedFileMode,
          lineNumber
        );
        continue;
      }

      if (line.startsWith("old mode ")) {
        hasSeenAnyHeader = true;
        oldMode = parseModeHeader(
          line.slice("old mode ".length),
          "old mode",
          oldMode,
          lineNumber
        );
        continue;
      }

      if (line.startsWith("new mode ")) {
        hasSeenAnyHeader = true;
        newMode = parseModeHeader(
          line.slice("new mode ".length),
          "new mode",
          newMode,
          lineNumber
        );
        continue;
      }

      if (line.startsWith("index ")) {
        hasSeenAnyHeader = true;
        if (indexOldHash !== null) {
          syntaxErrors.push(`Duplicate "index" header at line ${lineNumber}.`);
          continue;
        }
        const idxMatch = INDEX_HEADER_PATTERN.exec(line.slice("index ".length));
        if (idxMatch === null) {
          syntaxErrors.push(
            `Malformed Git "index" header at line ${lineNumber}: "${line.slice(0, 80)}".`
          );
          continue;
        }
        indexOldHash = idxMatch[1]!;
        indexNewHash = idxMatch[2]!;
        if (idxMatch[3] !== undefined) {
          if (!OCTAL_GIT_MODE_PATTERN.test(idxMatch[3])) {
            syntaxErrors.push(
              `Malformed Git mode "${idxMatch[3]}" in "index" header at line ${lineNumber}; expected a 6-digit octal Git file mode.`
            );
          } else {
            indexMode = idxMatch[3];
            declaredModes.push({ headerLabel: "index", mode: idxMatch[3] });
          }
        }
        continue;
      }

      const simMatch = SIMILARITY_INDEX_PATTERN.exec(line);
      if (simMatch !== null) {
        hasSeenAnyHeader = true;
        const pct = Number.parseInt(simMatch[2]!, 10);
        if (simMatch[1] === "similarity") {
          if (similarityIndex !== null) {
            syntaxErrors.push(`Duplicate "similarity index" header at line ${lineNumber}.`);
          } else {
            similarityIndex = pct;
          }
        } else if (dissimilarityIndex !== null) {
          syntaxErrors.push(`Duplicate "dissimilarity index" header at line ${lineNumber}.`);
        } else {
          dissimilarityIndex = pct;
        }
        continue;
      }

      if (line.startsWith("rename from ")) {
        hasSeenAnyHeader = true;
        if (renameFrom !== null) {
          syntaxErrors.push(`Duplicate "rename from" header at line ${lineNumber}.`);
          continue;
        }
        const parsedTarget = parseRenameOrCopyTarget(line.slice("rename from ".length));
        if (parsedTarget === null) {
          syntaxErrors.push(`Malformed "rename from" header at line ${lineNumber}.`);
        } else {
          renameFrom = parsedTarget;
        }
        continue;
      }

      if (line.startsWith("rename to ")) {
        hasSeenAnyHeader = true;
        if (renameTo !== null) {
          syntaxErrors.push(`Duplicate "rename to" header at line ${lineNumber}.`);
          continue;
        }
        const parsedTarget = parseRenameOrCopyTarget(line.slice("rename to ".length));
        if (parsedTarget === null) {
          syntaxErrors.push(`Malformed "rename to" header at line ${lineNumber}.`);
        } else {
          renameTo = parsedTarget;
        }
        continue;
      }

      if (line.startsWith("copy from ")) {
        hasSeenAnyHeader = true;
        if (copyFrom !== null) {
          syntaxErrors.push(`Duplicate "copy from" header at line ${lineNumber}.`);
          continue;
        }
        const parsedTarget = parseRenameOrCopyTarget(line.slice("copy from ".length));
        if (parsedTarget === null) {
          syntaxErrors.push(`Malformed "copy from" header at line ${lineNumber}.`);
        } else {
          copyFrom = parsedTarget;
        }
        continue;
      }

      if (line.startsWith("copy to ")) {
        hasSeenAnyHeader = true;
        if (copyTo !== null) {
          syntaxErrors.push(`Duplicate "copy to" header at line ${lineNumber}.`);
          continue;
        }
        const parsedTarget = parseRenameOrCopyTarget(line.slice("copy to ".length));
        if (parsedTarget === null) {
          syntaxErrors.push(`Malformed "copy to" header at line ${lineNumber}.`);
        } else {
          copyTo = parsedTarget;
        }
        continue;
      }

      if (line.startsWith("--- ")) {
        hasSeenAnyHeader = true;
        if (oldHeader !== null) {
          syntaxErrors.push(`Duplicate "---" header at line ${lineNumber}.`);
          continue;
        }
        const parsedTarget = parseDiffFileHeaderTarget(line.slice(4), "old");
        if (parsedTarget.kind === "invalid") {
          syntaxErrors.push(`Malformed "---" header at line ${lineNumber}: ${parsedTarget.reason}`);
        } else {
          oldHeader = parsedTarget;
        }
        continue;
      }

      if (line.startsWith("+++ ")) {
        hasSeenAnyHeader = true;
        if (newHeader !== null) {
          syntaxErrors.push(`Duplicate "+++" header at line ${lineNumber}.`);
          continue;
        }
        const parsedTarget = parseDiffFileHeaderTarget(line.slice(4), "new");
        if (parsedTarget.kind === "invalid") {
          syntaxErrors.push(`Malformed "+++" header at line ${lineNumber}: ${parsedTarget.reason}`);
        } else {
          newHeader = parsedTarget;
        }
        continue;
      }

      syntaxErrors.push(
        `Unexpected line outside unified diff hunk at line ${lineNumber}: "${line.slice(0, 80)}".`
      );
      break;
    }

    // Inside an active hunk: reject premature hunk headers when counts haven't finished.
    if (HUNK_HEADER_PATTERN.test(line)) {
      syntaxErrors.push(
        `Previous unified diff hunk line counts did not match header (oldRemaining=${expectedOldRemaining}, newRemaining=${expectedNewRemaining}).`
      );
      break;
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
      syntaxErrors.push(
        `Malformed unified diff hunk body at line ${lineNumber}: expected ' ', '+', or '-' prefix.`
      );
      break;
    }

    if (expectedOldRemaining < 0 || expectedNewRemaining < 0) {
      syntaxErrors.push(
        `Unified diff hunk exceeded declared line counts at line ${lineNumber}.`
      );
      break;
    }

    if (expectedOldRemaining === 0 && expectedNewRemaining === 0) {
      inHunk = false;
    }
  }

  if (inHunk && (expectedOldRemaining !== 0 || expectedNewRemaining !== 0)) {
    syntaxErrors.push(
      `Final unified diff hunk line counts did not match header (oldRemaining=${expectedOldRemaining}, newRemaining=${expectedNewRemaining}).`
    );
  }

  const indexOldIsZero = indexOldHash !== null && /^0+$/.test(indexOldHash);
  const indexNewIsZero = indexNewHash !== null && /^0+$/.test(indexNewHash);
  const isRename = renameFrom !== null || renameTo !== null;
  const isCopy = copyFrom !== null || copyTo !== null;

  // Validate mode and header cross-consistency (fail closed on contradictory metadata).
  if (newFileMode !== null && deletedFileMode !== null) {
    syntaxErrors.push(
      'Contradictory Git mode metadata: patch declares both "new file mode" and "deleted file mode".'
    );
  }
  if ((newFileMode !== null || deletedFileMode !== null) && (oldMode !== null || newMode !== null)) {
    syntaxErrors.push(
      'Contradictory Git mode metadata: cannot combine "new/deleted file mode" with "old mode"/"new mode".'
    );
  }
  if ((oldMode !== null) !== (newMode !== null)) {
    syntaxErrors.push(
      'Malformed Git mode metadata: "old mode" and "new mode" headers must appear together as a pair.'
    );
  }
  if (oldMode !== null && newMode !== null && oldMode === newMode) {
    syntaxErrors.push(
      `Contradictory Git mode metadata: "old mode" and "new mode" declare identical mode "${oldMode}".`
    );
  }
  if (indexMode !== null) {
    if (newFileMode !== null && indexMode !== newFileMode) {
      syntaxErrors.push(
        `Contradictory Git mode metadata: "index" mode "${indexMode}" conflicts with "new file mode" "${newFileMode}".`
      );
    }
    if (deletedFileMode !== null && indexMode !== deletedFileMode) {
      syntaxErrors.push(
        `Contradictory Git mode metadata: "index" mode "${indexMode}" conflicts with "deleted file mode" "${deletedFileMode}".`
      );
    }
    if (newMode !== null && indexMode !== newMode) {
      syntaxErrors.push(
        `Contradictory Git mode metadata: "index" mode "${indexMode}" conflicts with "new mode" "${newMode}".`
      );
    }
  }
  if (indexOldIsZero && indexNewIsZero) {
    syntaxErrors.push(
      'Malformed Git "index" header: both old and new object hashes are all zeros.'
    );
  }
  if (newFileMode !== null && indexOldHash !== null && !indexOldIsZero) {
    syntaxErrors.push(
      'Contradictory Git metadata: "new file mode" requires an all-zero old object hash in the "index" header.'
    );
  }
  if (deletedFileMode !== null && indexNewHash !== null && !indexNewIsZero) {
    syntaxErrors.push(
      'Contradictory Git metadata: "deleted file mode" requires an all-zero new object hash in the "index" header.'
    );
  }
  if (indexOldIsZero && (deletedFileMode !== null || oldMode !== null || newMode !== null)) {
    syntaxErrors.push(
      'Contradictory Git metadata: all-zero old hash in "index" header conflicts with delete/mode-change headers.'
    );
  }
  if (indexNewIsZero && (newFileMode !== null || oldMode !== null || newMode !== null)) {
    syntaxErrors.push(
      'Contradictory Git metadata: all-zero new hash in "index" header conflicts with new-file/mode-change headers.'
    );
  }

  if ((renameFrom !== null) !== (renameTo !== null)) {
    syntaxErrors.push(
      'Malformed rename metadata: "rename from" and "rename to" must appear together.'
    );
  }
  if ((copyFrom !== null) !== (copyTo !== null)) {
    syntaxErrors.push(
      'Malformed copy metadata: "copy from" and "copy to" must appear together.'
    );
  }
  if (isRename && isCopy) {
    syntaxErrors.push(
      'Contradictory patch metadata: cannot mix "rename" and "copy" headers in the same file diff.'
    );
  }
  if ((isRename || isCopy) && (newFileMode !== null || deletedFileMode !== null)) {
    syntaxErrors.push(
      'Contradictory patch metadata: rename/copy cannot declare "new file mode" or "deleted file mode".'
    );
  }
  if ((isRename || isCopy) && (oldHeader?.kind === "dev_null" || newHeader?.kind === "dev_null")) {
    syntaxErrors.push(
      'Contradictory patch metadata: rename/copy cannot use "/dev/null" in "---" or "+++" headers.'
    );
  }

  if ((oldHeader !== null) !== (newHeader !== null)) {
    syntaxErrors.push(
      'Malformed unified diff headers: "---" and "+++" headers must appear together.'
    );
  }
  if (oldHeader?.kind === "dev_null" && newHeader?.kind === "dev_null") {
    syntaxErrors.push(
      'Contradictory unified diff headers: both "---" and "+++" target "/dev/null".'
    );
  }
  if (newFileMode !== null && oldHeader !== null && oldHeader.kind !== "dev_null") {
    syntaxErrors.push(
      'Contradictory unified diff metadata: "new file mode" requires "--- /dev/null".'
    );
  }
  if (newFileMode !== null && newHeader?.kind === "dev_null") {
    syntaxErrors.push(
      'Contradictory unified diff metadata: "new file mode" cannot pair with "+++ /dev/null".'
    );
  }
  if (deletedFileMode !== null && newHeader !== null && newHeader.kind !== "dev_null") {
    syntaxErrors.push(
      'Contradictory unified diff metadata: "deleted file mode" requires "+++ /dev/null".'
    );
  }
  if (deletedFileMode !== null && oldHeader?.kind === "dev_null") {
    syntaxErrors.push(
      'Contradictory unified diff metadata: "deleted file mode" cannot pair with "--- /dev/null".'
    );
  }
  if ((oldMode !== null || newMode !== null) && (oldHeader?.kind === "dev_null" || newHeader?.kind === "dev_null")) {
    syntaxErrors.push(
      'Contradictory unified diff metadata: "old mode"/"new mode" cannot pair with "/dev/null".'
    );
  }
  if (indexOldIsZero && oldHeader !== null && oldHeader.kind !== "dev_null") {
    syntaxErrors.push(
      'Contradictory unified diff metadata: zero old "index" hash requires "--- /dev/null".'
    );
  }
  if (indexNewIsZero && newHeader !== null && newHeader.kind !== "dev_null") {
    syntaxErrors.push(
      'Contradictory unified diff metadata: zero new "index" hash requires "+++ /dev/null".'
    );
  }

  if (oldHeader?.kind === "dev_null" && (hasNonZeroOldHunk || removedLines > 0)) {
    syntaxErrors.push(
      'Contradictory unified diff hunks: "--- /dev/null" new-file diff cannot reference non-zero old hunk ranges or remove lines.'
    );
  }
  if (newHeader?.kind === "dev_null" && (hasNonZeroNewHunk || addedLines > 0)) {
    syntaxErrors.push(
      'Contradictory unified diff hunks: "+++ /dev/null" deleted-file diff cannot reference non-zero new hunk ranges or add lines.'
    );
  }

  const isPureExactRenameOrCopy =
    ((renameFrom !== null && renameTo !== null) || (copyFrom !== null && copyTo !== null)) &&
    similarityIndex === 100 &&
    oldHeader === null &&
    newHeader === null &&
    hunkCount === 0;

  if (binaryErrors.length === 0 && hunkCount === 0 && !isPureExactRenameOrCopy) {
    syntaxErrors.push("Unified diff contains zero valid @@ hunks.");
  }

  return {
    hunkCount,
    addedLines,
    removedLines,
    addedLineContents,
    hasNonZeroOldHunk,
    hasNonZeroNewHunk,
    diffGitHeader,
    oldHeader,
    newHeader,
    renameFrom,
    renameTo,
    copyFrom,
    copyTo,
    similarityIndex,
    newFileMode,
    deletedFileMode,
    oldMode,
    newMode,
    indexOldIsZero,
    indexNewIsZero,
    indexMode,
    declaredModes,
    binaryErrors,
    syntaxErrors
  };
}

function validateDeclaredGitMode(
  decl: DeclaredGitMode,
  targetPath: string,
  allowedGitModeSet: ReadonlySet<string>
): GuardrailViolation | null {
  if (decl.mode === "120000") {
    return {
      code: "GRD_SYMLINK_FORBIDDEN",
      path: targetPath,
      message: `Unified diff "${decl.headerLabel}" declares symbolic link mode "120000" on "${targetPath}", which is forbidden.`
    };
  }
  if (decl.mode === "160000") {
    return {
      code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
      path: targetPath,
      message: `Unified diff "${decl.headerLabel}" declares Git submodule/gitlink mode "160000" on "${targetPath}", which is forbidden.`
    };
  }
  if (!PERMITTED_REGULAR_GIT_FILE_MODES.has(decl.mode)) {
    return {
      code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
      path: targetPath,
      message: `Unified diff "${decl.headerLabel}" declares unsupported non-regular Git mode "${decl.mode}" on "${targetPath}".`
    };
  }
  if (!allowedGitModeSet.has(decl.mode)) {
    return {
      code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
      path: targetPath,
      message: `Unified diff "${decl.headerLabel}" declares Git mode "${decl.mode}" on "${targetPath}", which is not authorized by patchPolicy.allowedGitFileModes ([${[...allowedGitModeSet].join(", ")}]).`
    };
  }
  return null;
}

/**
 * Deterministic localized text/C# patch validator (ADR-08, ADR-10, FCT-P0-08).
 * - Blocks direct text/YAML edits to `.unity`, `.prefab`, and `.meta`.
 * - Enforces canonical worktree/symlink/allowlist/denylist rules on target, rename, and copy paths.
 * - Strictly parses and validates Git file modes (rejecting symlinks 120000, gitlinks 160000,
 *   unauthorized executable modes, and malformed/contradictory mode metadata).
 * - Derives new-file eligibility from trusted filesystem + diff evidence (preventing false
 *   `isNewFile: true` bypass of line-change and full-file-rewrite thresholds).
 * - Rejects binary/NUL content, header path spoofing, and inline secret leaks.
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

  // Validate configured authorized Git file modes (fail closed if policy was bypassed).
  const configuredGitModes =
    policy.patchPolicy.allowedGitFileModes ?? DEFAULT_ALLOWED_GIT_FILE_MODES;
  const allowedGitModeSet = new Set<string>();
  for (const rawMode of configuredGitModes) {
    const mode = rawMode.trim();
    if (!PERMITTED_REGULAR_GIT_FILE_MODES.has(mode)) {
      violations.push({
        code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
        path: "",
        message: `Guardrail policy authorizes unsafe or invalid Git mode "${rawMode}"; only regular-file modes 100644 and 100755 may be permitted.`
      });
      return {
        allowed: false,
        files: fileStats,
        violations,
        summary: `Rejected patch due to unsafe allowedGitFileModes policy entry "${rawMode}".`
      };
    }
    allowedGitModeSet.add(mode);
  }
  if (allowedGitModeSet.size === 0) {
    violations.push({
      code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
      path: "",
      message: "Guardrail policy must authorize at least one regular Git file mode (100644 or 100755)."
    });
    return {
      allowed: false,
      files: fileStats,
      violations,
      summary: "Rejected patch due to empty allowedGitFileModes policy."
    };
  }

  if (input.files.length > policy.patchPolicy.maxFilesPerPatch) {
    violations.push({
      code: "GRD_PATCH_SIZE_EXCEEDED",
      path: "",
      message: `Patch modifies ${input.files.length} files, exceeding maxFilesPerPatch (${policy.patchPolicy.maxFilesPerPatch}).`
    });
  }

  let effectivePolicy = policy;
  let effectiveTaskScope: readonly string[] = input.taskScope;
  let taskScopeRules;
  let globalAllowlistRules;
  let denylistRules;
  try {
    const unityPrefix = normalizeUnityProjectRootPrefix(input.unityProjectRelativePath);
    effectivePolicy = resolveGuardrailPolicyForUnityProject(policy, unityPrefix);
    effectiveTaskScope = resolveScopedAllowlistForUnityProject(input.taskScope, unityPrefix);
    taskScopeRules = compileScopeAllowlist(effectiveTaskScope, {
      minWildcardPrefixSegments: effectivePolicy.minWildcardPrefixSegments,
      label: "task.scope"
    });
    globalAllowlistRules = compileScopeAllowlist(effectivePolicy.globalAllowlist, {
      minWildcardPrefixSegments: effectivePolicy.minWildcardPrefixSegments,
      label: "globalAllowlist"
    });
    denylistRules = compileDenylistPatterns(effectivePolicy.additionalDenylist);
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

  const allowedExtSet = new Set(
    effectivePolicy.patchPolicy.allowedTextPatchExtensions.map((e) => e.toLowerCase())
  );
  let totalPatchBytes = 0;

  const validatePatchPathTypeAndScope = (rawCandidatePath: string) => {
    const check = verifyCandidatePathInWorktree({
      worktreePath: input.worktreePath,
      rawPath: rawCandidatePath,
      taskScopeRules,
      policy: effectivePolicy,
      globalAllowlistRules,
      denylistRules,
      matchMetaViaCompanion: false
    });
    const pathViolations: GuardrailViolation[] = [...check.violations];
    const effectivePath = check.normalizedPath ?? rawCandidatePath;

    if (check.normalizedPath !== null) {
      if (isUnitySerializedYamlPath(effectivePath)) {
        pathViolations.push({
          code: "GRD_DIRECT_UNITY_YAML_FORBIDDEN",
          path: effectivePath,
          message: `Direct text/YAML patching of "${effectivePath}" is forbidden (ADR-08). Use Unity Editor Builder scripts or Unity MCP.`
        });
      } else if (isUnityMetaPath(effectivePath)) {
        pathViolations.push({
          code: "GRD_DIRECT_META_EDIT_FORBIDDEN",
          path: effectivePath,
          message: `Direct patching of Unity metadata file "${effectivePath}" is forbidden (ADR-08); let Unity Editor generate/manage .meta files.`
        });
      } else {
        const ext = extname(effectivePath).toLowerCase();
        if (!allowedExtSet.has(ext)) {
          pathViolations.push({
            code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
            path: effectivePath,
            message: `File extension "${ext || "(none)"}" on "${effectivePath}" is not permitted for localized text patches.`
          });
        }
      }
    }

    return { check, pathViolations };
  };

  for (const file of input.files) {
    const byteLength = Buffer.byteLength(file.unifiedDiff, "utf8");
    totalPatchBytes += byteLength;

    const { check: pathCheck, pathViolations } = validatePatchPathTypeAndScope(file.path);
    if (pathViolations.length > 0) {
      violations.push(...pathViolations);
    }

    if (pathCheck.normalizedPath === null) {
      continue;
    }

    const normalizedPath = pathCheck.normalizedPath;
    if (
      isUnitySerializedYamlPath(normalizedPath) ||
      isUnityMetaPath(normalizedPath) ||
      !allowedExtSet.has(extname(normalizedPath).toLowerCase())
    ) {
      continue;
    }

    const parsed = parseUnifiedDiff(file.unifiedDiff);

    // 1. Validate EVERY declared Git mode before short-circuiting on syntax errors.
    for (const decl of parsed.declaredModes) {
      const modeViolation = validateDeclaredGitMode(decl, normalizedPath, allowedGitModeSet);
      if (modeViolation !== null) {
        violations.push(modeViolation);
      }
    }

    // 2. Reject explicit binary patch indicators.
    for (const binError of parsed.binaryErrors) {
      violations.push({
        code: "GRD_PATCH_BINARY_OR_DISALLOWED_TYPE",
        path: normalizedPath,
        message: binError
      });
    }

    // 3. Validate all header paths (including BOTH source and destination on rename/copy).
    const normalizeHeaderCandidate = (rawPath: string, headerLabel: string): string | null => {
      const lexical = validateConcreteRelativePath(rawPath);
      if (lexical.normalized === null) {
        for (const v of lexical.violations) {
          violations.push({
            code: v.code,
            path: rawPath,
            message: `Invalid path in unified diff "${headerLabel}" header: ${v.message}`
          });
        }
        return null;
      }
      return lexical.normalized;
    };

    const validatedExtraPaths = new Set<string>();
    const validateExtraHeaderPath = (
      rawHeaderPath: string,
      headerLabel: string
    ): ReturnType<typeof validatePatchPathTypeAndScope> | null => {
      const norm = normalizeHeaderCandidate(rawHeaderPath, headerLabel);
      if (norm === null) {
        return null;
      }
      if (pathsMatchForPlatform(norm, normalizedPath)) {
        return null;
      }
      const dedupeKey = process.platform === "win32" ? norm.toLowerCase() : norm;
      if (validatedExtraPaths.has(dedupeKey)) {
        return null;
      }
      validatedExtraPaths.add(dedupeKey);
      const extraResult = validatePatchPathTypeAndScope(norm);
      if (extraResult.pathViolations.length > 0) {
        violations.push(...extraResult.pathViolations);
      }
      return extraResult;
    };

    const rawSourcePath = parsed.renameFrom ?? parsed.copyFrom;
    const rawDestPath = parsed.renameTo ?? parsed.copyTo;
    const isRenameOrCopy = rawSourcePath !== null || rawDestPath !== null;

    let normalizedSourcePath: string | null = null;
    let sourcePathCheck: ReturnType<typeof validatePatchPathTypeAndScope> | null = null;
    if (rawSourcePath !== null) {
      normalizedSourcePath = normalizeHeaderCandidate(
        rawSourcePath,
        parsed.renameFrom !== null ? "rename from" : "copy from"
      );
      if (normalizedSourcePath !== null) {
        sourcePathCheck = validateExtraHeaderPath(
          normalizedSourcePath,
          parsed.renameFrom !== null ? "rename from" : "copy from"
        );
      }
    }

    let normalizedDestPath: string | null = null;
    if (rawDestPath !== null) {
      normalizedDestPath = normalizeHeaderCandidate(
        rawDestPath,
        parsed.renameTo !== null ? "rename to" : "copy to"
      );
      if (normalizedDestPath !== null) {
        validateExtraHeaderPath(
          normalizedDestPath,
          parsed.renameTo !== null ? "rename to" : "copy to"
        );
        if (!pathsMatchForPlatform(normalizedDestPath, normalizedPath)) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff rename/copy destination "${normalizedDestPath}" does not match declared patch target "${normalizedPath}".`
          });
        }
        if (
          normalizedSourcePath !== null &&
          pathsMatchForPlatform(normalizedSourcePath, normalizedDestPath)
        ) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff rename/copy source and destination cannot be identical ("${normalizedDestPath}").`
          });
        }
      }
    }

    if (parsed.diffGitHeader !== null) {
      const gitOldNorm = normalizeHeaderCandidate(parsed.diffGitHeader.oldPath, "diff --git (old)");
      const gitNewNorm = normalizeHeaderCandidate(parsed.diffGitHeader.newPath, "diff --git (new)");
      if (gitOldNorm !== null) {
        validateExtraHeaderPath(gitOldNorm, "diff --git (old)");
      }
      if (gitNewNorm !== null) {
        validateExtraHeaderPath(gitNewNorm, "diff --git (new)");
      }

      if (isRenameOrCopy) {
        if (
          gitOldNorm !== null &&
          normalizedSourcePath !== null &&
          !pathsMatchForPlatform(gitOldNorm, normalizedSourcePath)
        ) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff "diff --git" source path "${gitOldNorm}" does not match rename/copy source "${normalizedSourcePath}".`
          });
        }
        if (
          gitNewNorm !== null &&
          normalizedDestPath !== null &&
          !pathsMatchForPlatform(gitNewNorm, normalizedDestPath)
        ) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff "diff --git" destination path "${gitNewNorm}" does not match rename/copy destination "${normalizedDestPath}".`
          });
        }
      } else {
        if (gitOldNorm !== null && !pathsMatchForPlatform(gitOldNorm, normalizedPath)) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff "diff --git" source path "${gitOldNorm}" does not match declared patch target "${normalizedPath}".`
          });
        }
        if (gitNewNorm !== null && !pathsMatchForPlatform(gitNewNorm, normalizedPath)) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff "diff --git" destination path "${gitNewNorm}" does not match declared patch target "${normalizedPath}".`
          });
        }
        if (
          gitOldNorm !== null &&
          gitNewNorm !== null &&
          !pathsMatchForPlatform(gitOldNorm, gitNewNorm)
        ) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff "diff --git" specifies differing paths ("${gitOldNorm}" -> "${gitNewNorm}") without explicit rename/copy headers.`
          });
        }
      }
    }

    if (parsed.oldHeader?.kind === "path") {
      const oldHdrNorm = normalizeHeaderCandidate(parsed.oldHeader.rawPath, "---");
      if (oldHdrNorm !== null) {
        validateExtraHeaderPath(oldHdrNorm, "---");
        const expectedOld = isRenameOrCopy ? (normalizedSourcePath ?? normalizedPath) : normalizedPath;
        if (!pathsMatchForPlatform(oldHdrNorm, expectedOld)) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff "---" header path "${oldHdrNorm}" does not match expected path "${expectedOld}".`
          });
        }
      }
    }

    if (parsed.newHeader?.kind === "path") {
      const newHdrNorm = normalizeHeaderCandidate(parsed.newHeader.rawPath, "+++");
      if (newHdrNorm !== null) {
        validateExtraHeaderPath(newHdrNorm, "+++");
        const expectedNew = isRenameOrCopy ? (normalizedDestPath ?? normalizedPath) : normalizedPath;
        if (!pathsMatchForPlatform(newHdrNorm, expectedNew)) {
          violations.push({
            code: "GRD_PATCH_SYNTAX_INVALID",
            path: normalizedPath,
            message: `Unified diff "+++" header path "${newHdrNorm}" does not match expected path "${expectedNew}".`
          });
        }
      }
    }

    // 4. Report syntax / metadata consistency errors and stop before line stats if malformed.
    for (const syntaxError of parsed.syntaxErrors) {
      violations.push({
        code: "GRD_PATCH_SYNTAX_INVALID",
        path: normalizedPath,
        message: syntaxError
      });
    }
    if (parsed.binaryErrors.length > 0 || parsed.syntaxErrors.length > 0) {
      continue;
    }

    // 5. Scan added lines for high-confidence leaked secrets or known secret values.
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

    // 6. Validate optional existingLineCount input if provided.
    if (
      file.existingLineCount !== undefined &&
      (!Number.isInteger(file.existingLineCount) || file.existingLineCount < 0)
    ) {
      violations.push({
        code: "GRD_PATCH_SYNTAX_INVALID",
        path: normalizedPath,
        message: `existingLineCount for "${normalizedPath}" must be a non-negative integer.`
      });
    }

    // 7. Derive trusted new-file eligibility from filesystem + diff evidence (never solely isNewFile).
    const fileExistsOnDisk = pathCheck.existsOnDisk;
    const diffIndicatesNewFile =
      parsed.newFileMode !== null ||
      parsed.oldHeader?.kind === "dev_null" ||
      parsed.indexOldIsZero;
    const diffIndicatesExistingFile =
      parsed.oldHeader?.kind === "path" ||
      parsed.deletedFileMode !== null ||
      parsed.oldMode !== null ||
      parsed.newMode !== null ||
      isRenameOrCopy ||
      parsed.removedLines > 0 ||
      parsed.hasNonZeroOldHunk;

    if (fileExistsOnDisk) {
      if (file.isNewFile === true) {
        violations.push({
          code: "GRD_PATCH_SYNTAX_INVALID",
          path: normalizedPath,
          message: `Patch declares isNewFile=true for "${normalizedPath}", but the target file already exists on disk.`
        });
      }
      if (diffIndicatesNewFile) {
        violations.push({
          code: "GRD_PATCH_SYNTAX_INVALID",
          path: normalizedPath,
          message: `Unified diff declares new-file creation for "${normalizedPath}", but the target file already exists on disk.`
        });
      }
    } else {
      if (file.isNewFile === true && diffIndicatesExistingFile) {
        violations.push({
          code: "GRD_PATCH_SYNTAX_INVALID",
          path: normalizedPath,
          message: `Patch declares isNewFile=true for "${normalizedPath}", contradicting existing-file diff metadata or line deletions.`
        });
      }
      if (file.isNewFile === true && file.existingLineCount !== undefined && file.existingLineCount > 0) {
        violations.push({
          code: "GRD_PATCH_SYNTAX_INVALID",
          path: normalizedPath,
          message: `Patch declares isNewFile=true for "${normalizedPath}" alongside positive existingLineCount (${file.existingLineCount}).`
        });
      }
      if (file.isNewFile === false && diffIndicatesNewFile) {
        violations.push({
          code: "GRD_PATCH_SYNTAX_INVALID",
          path: normalizedPath,
          message: `Patch declares isNewFile=false for "${normalizedPath}", contradicting new-file creation metadata in the unified diff.`
        });
      }
    }

    const effectiveIsNewFile =
      pathCheck.allowed &&
      !fileExistsOnDisk &&
      !diffIndicatesExistingFile &&
      (file.existingLineCount === undefined || file.existingLineCount === 0) &&
      file.isNewFile !== false &&
      (diffIndicatesNewFile ||
        (file.isNewFile === true &&
          parsed.oldHeader === null &&
          !parsed.hasNonZeroOldHunk &&
          parsed.removedLines === 0));

    // Read authoritative existing line count from disk whenever the file (or rename source) exists.
    let existingLineCount: number | null =
      file.existingLineCount !== undefined &&
      Number.isInteger(file.existingLineCount) &&
      file.existingLineCount >= 0
        ? file.existingLineCount
        : null;

    if (fileExistsOnDisk && pathCheck.canonicalAbsolutePath !== null) {
      const diskCount = readRegularFileLineCount(pathCheck.canonicalAbsolutePath, normalizedPath);
      if (diskCount.ok) {
        existingLineCount = diskCount.lineCount;
      } else {
        violations.push(diskCount.violation);
      }
    } else if (
      isRenameOrCopy &&
      sourcePathCheck !== null &&
      sourcePathCheck.check.allowed &&
      sourcePathCheck.check.existsOnDisk &&
      sourcePathCheck.check.canonicalAbsolutePath !== null &&
      sourcePathCheck.check.normalizedPath !== null
    ) {
      const sourceDiskCount = readRegularFileLineCount(
        sourcePathCheck.check.canonicalAbsolutePath,
        sourcePathCheck.check.normalizedPath
      );
      if (sourceDiskCount.ok) {
        existingLineCount = sourceDiskCount.lineCount;
      } else {
        violations.push(sourceDiskCount.violation);
      }
    }

    const changedLines = parsed.addedLines + parsed.removedLines;
    if (!effectiveIsNewFile && changedLines > policy.patchPolicy.maxChangedLinesPerFile) {
      violations.push({
        code: "GRD_PATCH_SIZE_EXCEEDED",
        path: normalizedPath,
        message: `Patch for existing file "${normalizedPath}" changes ${changedLines} lines, exceeding maxChangedLinesPerFile (${policy.patchPolicy.maxChangedLinesPerFile}). Split into narrower edits (ADR-10).`
      });
    }

    if (
      !effectiveIsNewFile &&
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
