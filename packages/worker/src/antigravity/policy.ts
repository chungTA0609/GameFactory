import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import {
  compileScopeAllowlist,
  inspectPathInCanonicalWorktree,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  matchScopeRule,
  TASK_PACKET_SCHEMA_VERSION,
  validateConcreteRelativePath,
  type FactoryConfig
} from "@game-factory/core";
import { AntigravityAdapterError } from "./errors.js";
import type {
  AntigravityEditKind,
  AntigravitySmallTaskPolicy,
  AntigravityTaskExecutionInput
} from "./types.js";

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const FORBIDDEN_CODEX_TOOL_PATTERN = /\bcodex\b/i;

const CODE_FILE_EXTENSIONS = new Set([
  ".cs",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".shader",
  ".hlsl",
  ".cginc",
  ".compute"
]);

const FORBIDDEN_SECRET_OR_BINARY_EXTENSIONS = new Set([
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".keystore",
  ".jks",
  ".mobileprovision",
  ".sqlite",
  ".db",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".png",
  ".jpg",
  ".jpeg",
  ".wav",
  ".ogg",
  ".mp3",
  ".fbx",
  ".glb"
]);

const CSHARP_LOGIC_CONSTRUCT_PATTERN =
  /\b(?:if|else|for|foreach|while|do|switch|case|return|throw|try|catch|finally|break|continue|await|async|new|class|struct|interface|enum|record|namespace|using|public|private|protected|internal|static|override|virtual|abstract|sealed|readonly|var|void|bool|int|float|double|decimal|string)\b|[=<>!]=|&&|\|\||=>|\+\+|--|\+=|-=|\*=|\/=|;/;

export interface ValidatedTargetFileContext {
  readonly normalizedPath: string;
  readonly canonicalAbsolutePath: string;
  readonly byteLength: number;
  readonly originalSha256: string;
  readonly originalUtf8Text: string;
}

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function isCommentOrBlankLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("*/") ||
    trimmed.startsWith("#")
  );
}

/**
 * Validates `small_local` + `antigravity` eligibility, packet integrity, tool allowlists,
 * single-file limits, symlink/traversal safety, ADR-08 Unity YAML prohibitions, and 50 KiB
 * UTF-8 read limit BEFORE invoking the Antigravity MCP bridge.
 */
export function validateAntigravityTaskPreconditions(input: {
  readonly taskInput: AntigravityTaskExecutionInput;
  readonly factoryConfig: FactoryConfig;
  readonly canonicalWorktreeRoot: string;
  readonly policy: AntigravitySmallTaskPolicy;
}): {
  readonly targetFile: ValidatedTargetFileContext;
  readonly editKind: AntigravityEditKind | null;
} {
  const { taskInput, factoryConfig, canonicalWorktreeRoot, policy } = input;
  const { packet } = taskInput;

  const missingFields: string[] = [];
  if (packet.packetSchemaVersion !== TASK_PACKET_SCHEMA_VERSION) missingFields.push("packetSchemaVersion");
  if (packet.sessionMode !== "fresh_stateless_session") missingFields.push("sessionMode");
  if (packet.taskId.trim().length === 0) missingFields.push("taskId");
  if (packet.taskKey.trim().length === 0) missingFields.push("taskKey");
  if (packet.attemptId.trim().length === 0) missingFields.push("attemptId");
  if (packet.approvedSpecRevisionId.trim().length === 0) missingFields.push("approvedSpecRevisionId");
  if (packet.approvedSpecRevision.trim().length === 0) missingFields.push("approvedSpecRevision");
  if (!SHA256_HEX_PATTERN.test(packet.approvedSnapshotHash)) missingFields.push("approvedSnapshotHash");
  if (packet.objective.trim().length === 0) missingFields.push("objective");
  if (packet.allowedPaths.length === 0) missingFields.push("allowedPaths");
  if (taskInput.projectId.trim().length === 0) missingFields.push("projectId");
  if (taskInput.featureRecordId.trim().length === 0) missingFields.push("featureRecordId");
  if (taskInput.featureId.trim().length === 0) missingFields.push("featureId");

  if (missingFields.length > 0) {
    throw new AntigravityAdapterError(
      "AGY_INVALID_TASK_PACKET",
      "BLOCKED",
      "guardrail_violation",
      `Invalid StatelessTaskPacket fields: ${missingFields.join(", ")}.`,
      { details: { taskId: packet.taskId, attemptId: packet.attemptId } }
    );
  }

  // Strict ADR-06 routing: small_local + antigravity ONLY (never Codex / core_complex).
  if (packet.handler !== "antigravity" || packet.complexity !== "small_local") {
    throw new AntigravityAdapterError(
      "AGY_INELIGIBLE_TASK_ROUTING",
      "BLOCKED",
      "guardrail_violation",
      `Antigravity adapter accepts ONLY handler="antigravity" and complexity="small_local" (received handler="${packet.handler}", complexity="${packet.complexity}").`,
      { details: { taskId: packet.taskId, attemptId: packet.attemptId } }
    );
  }

  if (
    !Number.isInteger(packet.budgetPolicy.maxTokens) ||
    packet.budgetPolicy.maxTokens <= 0 ||
    !Number.isInteger(packet.budgetPolicy.maxTurns) ||
    packet.budgetPolicy.maxTurns <= 0
  ) {
    throw new AntigravityAdapterError(
      "AGY_BUDGET_EXCEEDED",
      "BLOCKED",
      "budget_exceeded",
      `Antigravity task requires positive integer maxTokens and maxTurns (received maxTokens=${String(packet.budgetPolicy.maxTokens)}, maxTurns=${String(packet.budgetPolicy.maxTurns)}).`
    );
  }

  // Tool allowlist / denylist check.
  const deniedTools = new Set(
    factoryConfig.toolAllowlists.deniedTools.map((t) => t.trim().toLowerCase())
  );
  const allowedAgyTools = new Set(
    factoryConfig.toolAllowlists.antigravity.map((t) => t.trim().toLowerCase())
  );
  for (const tool of packet.toolAllowlist) {
    const lower = tool.trim().toLowerCase();
    if (FORBIDDEN_CODEX_TOOL_PATTERN.test(lower)) {
      throw new AntigravityAdapterError(
        "AGY_TOOL_ALLOWLIST_VIOLATION",
        "BLOCKED",
        "guardrail_violation",
        `Refused tool "${tool}" on Antigravity task: Codex tools must not be mounted into small_local tasks.`
      );
    }
    if (deniedTools.has(lower)) {
      throw new AntigravityAdapterError(
        "AGY_TOOL_ALLOWLIST_VIOLATION",
        "BLOCKED",
        "guardrail_violation",
        `Task packet requested denied tool "${tool}".`
      );
    }
    if (allowedAgyTools.size > 0 && !allowedAgyTools.has(lower)) {
      throw new AntigravityAdapterError(
        "AGY_TOOL_ALLOWLIST_VIOLATION",
        "BLOCKED",
        "guardrail_violation",
        `Task packet tool "${tool}" is outside factoryConfig.toolAllowlists.antigravity.`
      );
    }
  }

  // Operation and editKind validation.
  if (taskInput.operation !== "read" && taskInput.operation !== "edit") {
    throw new AntigravityAdapterError(
      "AGY_POLICY_UNSUPPORTED_OPERATION",
      "BLOCKED",
      "guardrail_violation",
      `Unsupported Antigravity operation "${String(taskInput.operation)}"; only "read" and "edit" are supported by the MCP bridge.`
    );
  }

  let resolvedEditKind: AntigravityEditKind | null = null;
  if (taskInput.operation === "edit") {
    if (taskInput.editKind !== "text" && taskInput.editKind !== "logic") {
      throw new AntigravityAdapterError(
        "AGY_POLICY_UNSUPPORTED_OPERATION",
        "BLOCKED",
        "guardrail_violation",
        'Antigravity operation="edit" requires an explicit editKind ("text" or "logic"); refusing silent classification. Set explicit "edit_kind": "text" or "logic" on the task in TASKS.json.'
      );
    }
    resolvedEditKind = taskInput.editKind;
  }

  // Single-file restriction (both bridge.py schema and logic-edit 1-file policy).
  if (taskInput.targetFiles.length === 0) {
    throw new AntigravityAdapterError(
      "AGY_INVALID_TASK_PACKET",
      "BLOCKED",
      "guardrail_violation",
      "Antigravity task requires exactly one target file inside packet.allowedPaths."
    );
  }
  if (taskInput.targetFiles.length > 1) {
    throw new AntigravityAdapterError(
      resolvedEditKind === "logic"
        ? "AGY_POLICY_LOGIC_LIMIT_EXCEEDED"
        : "AGY_POLICY_UNSUPPORTED_OPERATION",
      "BLOCKED",
      "guardrail_violation",
      `Antigravity small-task policy and bridge tool accept at most 1 target file per call (received ${taskInput.targetFiles.length} files). Do not silently split or reroute to Codex.`
    );
  }

  const rawTarget = taskInput.targetFiles[0]!;
  const lexical = validateConcreteRelativePath(rawTarget);
  if (lexical.normalized === null) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      lexical.violations[0]?.message ?? `Invalid relative target path "${rawTarget}".`,
      { details: { filePath: rawTarget } }
    );
  }
  const normalizedTarget = lexical.normalized;

  if (isUnitySerializedYamlPath(normalizedTarget) || isUnityMetaPath(normalizedTarget)) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      `Direct Antigravity modification/targeting of Unity serialized YAML or .meta file "${normalizedTarget}" is forbidden (ADR-08).`,
      { details: { filePath: normalizedTarget } }
    );
  }

  const ext = extname(normalizedTarget).toLowerCase();
  const baseLower = normalizedTarget.split("/").pop()?.toLowerCase() ?? "";
  if (
    FORBIDDEN_SECRET_OR_BINARY_EXTENSIONS.has(ext) ||
    baseLower === ".env" ||
    baseLower.startsWith(".env.")
  ) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      `Target file "${normalizedTarget}" has a forbidden secret or binary extension.`,
      { details: { filePath: normalizedTarget } }
    );
  }

  // Enforce taskScope allowlist using P0-08 compiled scope rules.
  let compiledRules;
  try {
    compiledRules = compileScopeAllowlist(packet.allowedPaths);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "scope allowlist compilation failed";
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      `Task allowedPaths failed P0-08 scope compilation: ${detail}`
    );
  }
  const inScope = compiledRules.some((rule) => matchScopeRule(rule, normalizedTarget));
  if (!inScope) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      `Target file "${normalizedTarget}" is outside authorized task allowedPaths [${packet.allowedPaths.join(", ")}].`,
      { details: { filePath: normalizedTarget } }
    );
  }

  // Canonical filesystem + symlink/NTFS-junction check inside worktree.
  const inspection = inspectPathInCanonicalWorktree(canonicalWorktreeRoot, normalizedTarget);
  if (!inspection.safe) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      inspection.violations[0]?.message ?? `Unsafe target file "${normalizedTarget}".`,
      { details: { filePath: normalizedTarget } }
    );
  }
  if (!inspection.existsOnDisk || inspection.leafKind !== "file" || inspection.canonicalAbsolutePath === null) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      `Target file "${normalizedTarget}" does not exist as a regular file inside canonical worktree "${canonicalWorktreeRoot}".`,
      { details: { filePath: normalizedTarget } }
    );
  }

  const rawBytes = readFileSync(inspection.canonicalAbsolutePath);
  if (rawBytes.byteLength > policy.maxReadBytes) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FILE_TOO_LARGE",
      "BLOCKED",
      "guardrail_violation",
      `Target file "${normalizedTarget}" (${rawBytes.byteLength} bytes) exceeds Antigravity small-task read limit (${policy.maxReadBytes} bytes / 50 KiB). Do not silently split or reroute to Codex.`,
      {
        details: {
          filePath: normalizedTarget,
          fileBytes: rawBytes.byteLength,
          maxReadBytes: policy.maxReadBytes
        }
      }
    );
  }

  if (rawBytes.includes(0)) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      `Target file "${normalizedTarget}" appears to be binary (contains NUL byte); Antigravity bridge supports UTF-8 text files only.`,
      { details: { filePath: normalizedTarget } }
    );
  }

  let originalUtf8Text: string;
  try {
    originalUtf8Text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FORBIDDEN_FILE",
      "BLOCKED",
      "guardrail_violation",
      `Target file "${normalizedTarget}" is not valid UTF-8.`,
      { details: { filePath: normalizedTarget } }
    );
  }

  return {
    targetFile: {
      normalizedPath: normalizedTarget,
      canonicalAbsolutePath: inspection.canonicalAbsolutePath,
      byteLength: rawBytes.byteLength,
      originalSha256: createHash("sha256").update(rawBytes).digest("hex"),
      originalUtf8Text
    },
    editKind: resolvedEditKind
  };
}

export interface ValidatedProposedDiff {
  readonly normalizedPatch: string;
  readonly removedLinesCount: number;
  readonly addedLinesCount: number;
  readonly changedLogicLines: number;
  readonly patchedContent: string;
  readonly expectedResultSha256: string;
}

/**
 * Independently validates the unified diff returned by `antigravity_small_task(operation="edit", apply=false)`:
 * - Verifies single-file targeting matching the authorized `targetFile`.
 * - Enforces the 5-changed-logic-lines policy client-side for `editKind === "logic"` (since
 *   `bridge.py` v3 does not enforce logic line caps server-side).
 * - Prevents bypassing logic restrictions by labeling code-logic changes on code files as `"text"`.
 * - Simulates exact patch application to compute `expectedResultSha256` before any persistent write.
 */
export function validateProposedAntigravityDiff(input: {
  readonly targetFile: ValidatedTargetFileContext;
  readonly editKind: AntigravityEditKind;
  readonly diffText: string;
  readonly policy: AntigravitySmallTaskPolicy;
}): ValidatedProposedDiff {
  const { targetFile, editKind, diffText, policy } = input;
  if (diffText.trim().length === 0) {
    throw new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      `Antigravity no-op edit rejected for "${targetFile.normalizedPath}" (editKind="${editKind}"): bridge returned an empty unified diff (old_text == new_text or no effective file change). No patch was applied.`,
      { details: { filePath: targetFile.normalizedPath } }
    );
  }

  const rawLines = diffText.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const removedLines: string[] = [];
  const addedLines: string[] = [];
  let headerFileCount = 0;

  let hunkRemovedLogic = 0;
  let hunkAddedLogic = 0;
  let totalChangedLogicLines = 0;
  let detectedCodeLogicChange = false;

  const flushHunk = (): void => {
    totalChangedLogicLines += Math.max(hunkRemovedLogic, hunkAddedLogic);
    hunkRemovedLogic = 0;
    hunkAddedLogic = 0;
  };

  const isCodeFile = CODE_FILE_EXTENSIONS.has(extname(targetFile.normalizedPath).toLowerCase());

  for (const line of rawLines) {
    if (line.startsWith("--- ")) {
      headerFileCount += 1;
      const headerTarget = line.slice(4).trim().replace(/^[ab]\//, "").replaceAll("\\", "/");
      if (
        headerTarget.length > 0 &&
        headerTarget !== targetFile.normalizedPath &&
        headerTarget.toLowerCase() !== targetFile.normalizedPath.toLowerCase()
      ) {
        throw new AntigravityAdapterError(
          "AGY_POLICY_FORBIDDEN_FILE",
          "FAILED",
          "guardrail_violation",
          `Proposed diff header targets "${headerTarget}" instead of authorized file "${targetFile.normalizedPath}".`
        );
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const headerTarget = line.slice(4).trim().replace(/^[ab]\//, "").replaceAll("\\", "/");
      if (
        headerTarget.length > 0 &&
        headerTarget !== targetFile.normalizedPath &&
        headerTarget.toLowerCase() !== targetFile.normalizedPath.toLowerCase()
      ) {
        throw new AntigravityAdapterError(
          "AGY_POLICY_FORBIDDEN_FILE",
          "FAILED",
          "guardrail_violation",
          `Proposed diff header targets "${headerTarget}" instead of authorized file "${targetFile.normalizedPath}".`
        );
      }
      continue;
    }
    if (line.startsWith("@@")) {
      flushHunk();
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      const body = line.slice(1);
      removedLines.push(body);
      if (!isCommentOrBlankLine(body)) {
        hunkRemovedLogic += 1;
        if (isCodeFile && CSHARP_LOGIC_CONSTRUCT_PATTERN.test(body)) {
          detectedCodeLogicChange = true;
        }
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const body = line.slice(1);
      addedLines.push(body);
      if (!isCommentOrBlankLine(body)) {
        hunkAddedLogic += 1;
        if (isCodeFile && CSHARP_LOGIC_CONSTRUCT_PATTERN.test(body)) {
          detectedCodeLogicChange = true;
        }
      }
    }
  }
  flushHunk();

  if (headerFileCount > 1) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_LOGIC_LIMIT_EXCEEDED",
      "FAILED",
      "guardrail_violation",
      `Proposed diff spans ${headerFileCount} files; only single-file edits are permitted.`
    );
  }

  if (removedLines.length === 0) {
    throw new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      "Proposed diff contains no removable context lines required by bridge apply_patch."
    );
  }

  if (editKind === "logic" && totalChangedLogicLines > policy.maxLogicChangedLines) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_LOGIC_LIMIT_EXCEEDED",
      "BLOCKED",
      "guardrail_violation",
      `Proposed logic edit modifies ${totalChangedLogicLines} logic line(s), exceeding the maximum allowed ${policy.maxLogicChangedLines} changed logic lines for Antigravity small_local tasks.`,
      {
        details: {
          filePath: targetFile.normalizedPath,
          changedLogicLines: totalChangedLogicLines,
          maxLogicChangedLines: policy.maxLogicChangedLines
        }
      }
    );
  }

  if (editKind === "text" && isCodeFile && detectedCodeLogicChange) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_LOGIC_LIMIT_EXCEEDED",
      "BLOCKED",
      "guardrail_violation",
      `Proposed diff modifies code logic constructs in "${targetFile.normalizedPath}" while editKind="text". Do not label logic edits as text edits to bypass logic limits.`,
      {
        details: {
          filePath: targetFile.normalizedPath,
          changedLogicLines: totalChangedLogicLines,
          maxLogicChangedLines: policy.maxLogicChangedLines
        }
      }
    );
  }

  // Simulate exact patch application matching bridge.py apply_patch semantics.
  const oldBlock = removedLines.join("");
  const newBlock = addedLines.join("");
  const occurrences = targetFile.originalUtf8Text.split(oldBlock).length - 1;
  if (occurrences !== 1) {
    throw new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      `Proposed diff context matched ${occurrences} time(s) in "${targetFile.normalizedPath}" (must match exactly once for atomic apply_patch).`
    );
  }

  const patchedContent = targetFile.originalUtf8Text.replace(oldBlock, newBlock);
  if (oldBlock === newBlock || patchedContent === targetFile.originalUtf8Text) {
    throw new AntigravityAdapterError(
      "AGY_MALFORMED_RESPONSE",
      "FAILED",
      "unknown_fatal",
      `Antigravity no-op edit rejected for "${targetFile.normalizedPath}" (editKind="${editKind}"): proposed patch leaves file content unchanged (old_text == new_text). No patch was applied.`,
      { details: { filePath: targetFile.normalizedPath } }
    );
  }
  const patchedBytes = Buffer.byteLength(patchedContent, "utf8");
  if (patchedBytes > policy.maxWriteBytes) {
    throw new AntigravityAdapterError(
      "AGY_POLICY_FILE_TOO_LARGE",
      "BLOCKED",
      "guardrail_violation",
      `Patched file size (${patchedBytes} bytes) exceeds maxWriteBytes (${policy.maxWriteBytes}).`
    );
  }

  return {
    normalizedPatch: diffText,
    removedLinesCount: removedLines.length,
    addedLinesCount: addedLines.length,
    changedLogicLines: totalChangedLogicLines,
    patchedContent,
    expectedResultSha256: sha256Utf8(patchedContent)
  };
}
