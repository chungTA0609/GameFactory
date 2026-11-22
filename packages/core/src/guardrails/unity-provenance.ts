import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync
} from "node:fs";
import { resolve } from "node:path";
import { GuardrailError, type GuardrailErrorCode } from "./errors.js";
import {
  canonicalizeWorktreeRoot,
  inspectPathInCanonicalWorktree,
  isUnityMetaPath,
  isUnitySerializedYamlPath,
  validateConcreteRelativePath
} from "./path-guard.js";
import type {
  GuardrailViolation,
  IssueTrustedUnityReceiptInput,
  TrustedUnityOperationReceipt,
  TrustedUnityOutputEntry,
  UnityOutputChangeKind
} from "./types.js";

function getErrnoCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function normalizeWorktreeKey(worktreePath: string): string {
  const resolved = resolve(worktreePath);
  let canonical = resolved;
  if (existsSync(resolved)) {
    try {
      canonical = realpathSync.native(resolved);
    } catch (error) {
      if (getErrnoCode(error) === null) {
        throw error;
      }
      canonical = resolved;
    }
  }
  const cleaned = canonical.replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function normalizePathKey(repoRelativePath: string): string {
  const cleaned = repoRelativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function mapFsErrorToGuardrailViolation(
  error: unknown,
  normalizedPath: string,
  operation: string
): GuardrailViolation {
  const code = getErrnoCode(error);
  if (code === null) {
    throw error;
  }
  const detail = error instanceof Error ? error.message : operation;
  if (code === "ELOOP") {
    return {
      code: "GRD_SYMLINK_FORBIDDEN",
      path: normalizedPath,
      message: `Symbolic link or loop blocked while ${operation} "${normalizedPath}": ${detail}`
    };
  }
  if (code === "EISDIR") {
    return {
      code: "GRD_UNITY_OUTPUT_TAMPERED",
      path: normalizedPath,
      message: `Unity output "${normalizedPath}" is a directory rather than a regular file (EISDIR).`
    };
  }
  if (code === "ENOENT") {
    return {
      code: "GRD_UNITY_OUTPUT_TAMPERED",
      path: normalizedPath,
      message: `Unity output "${normalizedPath}" is missing on disk (${code}).`
    };
  }
  if (code === "ENOTDIR") {
    return {
      code: "GRD_PATH_INVALID",
      path: normalizedPath,
      message: `Unity output path "${normalizedPath}" traverses through a non-directory entry (ENOTDIR).`
    };
  }
  return {
    code: "GRD_PATH_VERIFICATION_FAILED",
    path: normalizedPath,
    message: `Filesystem error (${code}) while ${operation} "${normalizedPath}": ${detail}`
  };
}

function mapViolationToErrorCode(violation: GuardrailViolation): GuardrailErrorCode {
  switch (violation.code) {
    case "GRD_SYMLINK_FORBIDDEN":
    case "GRD_REPARSE_OR_ESCAPE_FORBIDDEN":
      return "GRD_SYMLINK_FORBIDDEN";
    case "GRD_PATH_OUTSIDE_REPO":
    case "GRD_PATH_TRAVERSAL":
    case "GRD_ABSOLUTE_PATH":
      return "GRD_PATH_OUTSIDE_REPO";
    case "GRD_UNITY_OUTPUT_TAMPERED":
      return "GRD_UNITY_OUTPUT_TAMPERED";
    default:
      return "GRD_INVALID_UNITY_PROVENANCE";
  }
}

/**
 * Safely hashes an already-verified canonical file path inside the worktree.
 * Re-checks `lstatSync`, opens with `O_NOFOLLOW` where supported, confirms regular file
 * via `fstatSync(fd)`, and converts expected filesystem failures (`EISDIR`, `ENOENT`,
 * `EACCES`, `EPERM`, `ELOOP`, `ENOTDIR`) into controlled guardrail violations.
 */
function safeSha256RegularFile(
  canonicalAbsPath: string,
  normalizedPath: string
):
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: false; readonly violation: GuardrailViolation } {
  let preStat;
  try {
    preStat = lstatSync(canonicalAbsPath);
  } catch (error) {
    return {
      ok: false,
      violation: mapFsErrorToGuardrailViolation(error, normalizedPath, "inspecting")
    };
  }

  if (preStat.isSymbolicLink()) {
    return {
      ok: false,
      violation: {
        code: "GRD_SYMLINK_FORBIDDEN",
        path: normalizedPath,
        message: `Unity output "${normalizedPath}" is a symbolic link or NTFS junction; symlinks are forbidden.`
      }
    };
  }

  if (!preStat.isFile()) {
    return {
      ok: false,
      violation: {
        code: "GRD_UNITY_OUTPUT_TAMPERED",
        path: normalizedPath,
        message: `Unity output "${normalizedPath}" is a ${preStat.isDirectory() ? "directory" : "non-regular special file"} instead of a regular file.`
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
    fd = openSync(canonicalAbsPath, openFlags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return {
        ok: false,
        violation: {
          code: "GRD_UNITY_OUTPUT_TAMPERED",
          path: normalizedPath,
          message: `Unity output "${normalizedPath}" resolved to a ${fdStat.isDirectory() ? "directory" : "non-regular file"} upon open.`
        }
      };
    }
    const bytes = readFileSync(fd);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { ok: true, sha256 };
  } catch (error) {
    return {
      ok: false,
      violation: mapFsErrorToGuardrailViolation(error, normalizedPath, "hashing")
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

const VALID_UNITY_OPERATION_KINDS = new Set<string>([
  "unity_batchmode_import",
  "unity_batchmode_builder",
  "unity_mcp_editor_op"
]);

const VALID_UNITY_OUTPUT_CHANGE_KINDS = new Set<string>(["created", "modified", "deleted"]);
const SHA256_OR_HMAC_HEX_PATTERN = /^[a-f0-9]{64}$/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Authoritative structural validator for `TrustedUnityOperationReceipt`.
 *
 * Security note: structural shape validation NEVER establishes authenticity by itself.
 * Callers MUST pass validated receipts through `TrustedUnityProvenanceAuthority.verifyReceiptSignature`
 * / `validateAndVerifyReceipts` / `verifyUnityChangedPath` so the in-process HMAC key and live
 * post-Unity disk SHA-256 hashes are verified before authorizing any `.unity`, `.prefab`, or `.meta` change.
 */
export function isTrustedUnityOperationReceipt(
  value: unknown
): value is TrustedUnityOperationReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    !isNonEmptyString(obj["receiptId"]) ||
    !isNonEmptyString(obj["taskId"]) ||
    !isNonEmptyString(obj["attemptId"]) ||
    !isNonEmptyString(obj["specRevisionId"]) ||
    !isNonEmptyString(obj["worktreePath"]) ||
    !isNonEmptyString(obj["executionLabel"]) ||
    !isNonEmptyString(obj["recordedAt"]) ||
    obj["unityExitCode"] !== 0 ||
    typeof obj["operationKind"] !== "string" ||
    !VALID_UNITY_OPERATION_KINDS.has(obj["operationKind"]) ||
    typeof obj["attestationMac"] !== "string" ||
    !SHA256_OR_HMAC_HEX_PATTERN.test(obj["attestationMac"]) ||
    !Array.isArray(obj["outputs"])
  ) {
    return false;
  }

  for (const entry of obj["outputs"]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return false;
    }
    const item = entry as Record<string, unknown>;
    if (
      !isNonEmptyString(item["path"]) ||
      typeof item["changeKind"] !== "string" ||
      !VALID_UNITY_OUTPUT_CHANGE_KINDS.has(item["changeKind"])
    ) {
      return false;
    }
    if (item["changeKind"] === "deleted") {
      if (item["sha256"] !== null) {
        return false;
      }
    } else if (
      typeof item["sha256"] !== "string" ||
      !SHA256_OR_HMAC_HEX_PATTERN.test(item["sha256"])
    ) {
      return false;
    }
  }

  return true;
}

function canonicalReceiptPayload(
  receipt: Omit<TrustedUnityOperationReceipt, "attestationMac">
): string {
  const sortedOutputs = [...receipt.outputs].sort((a, b) => a.path.localeCompare(b.path));
  return JSON.stringify({
    receiptId: receipt.receiptId,
    taskId: receipt.taskId,
    attemptId: receipt.attemptId,
    specRevisionId: receipt.specRevisionId,
    worktreePath: normalizeWorktreeKey(receipt.worktreePath),
    operationKind: receipt.operationKind,
    executionLabel: receipt.executionLabel,
    unityExitCode: receipt.unityExitCode,
    recordedAt: receipt.recordedAt,
    outputs: sortedOutputs.map((output) => ({
      path: normalizePathKey(output.path),
      changeKind: output.changeKind,
      sha256: output.sha256
    }))
  });
}

/**
 * Control-Plane provenance authority for Unity Editor-generated `.unity`, `.prefab`,
 * and `.meta` outputs (ADR-08).
 *
 * Security boundary:
 * - Holds an ephemeral in-process 256-bit HMAC key that is NEVER passed to LLM workers,
 *   environment variables, prompts, or disk.
 * - Issues signed receipts ONLY when a trusted Unity Editor step exits 0 and hashes
 *   the exact post-Unity regular-file bytes on disk.
 * - Verification checks BOTH the HMAC signature (preventing worker self-attestation)
 *   AND the live canonical regular-file SHA-256 on disk (catching post-Unity manual/worker
 *   YAML tampering, symlink/junction substitution, and directory replacement).
 */
export class TrustedUnityProvenanceAuthority {
  readonly #ephemeralKey: Buffer;

  public constructor() {
    this.#ephemeralKey = randomBytes(32);
  }

  #signPayload(payload: string): string {
    return createHmac("sha256", this.#ephemeralKey).update(payload, "utf8").digest("hex");
  }

  public issueTrustedReceipt(
    input: IssueTrustedUnityReceiptInput
  ): TrustedUnityOperationReceipt {
    if (input.unityExitCode !== 0) {
      throw new GuardrailError(
        "GRD_INVALID_UNITY_PROVENANCE",
        `Cannot issue trusted Unity provenance receipt: Unity exited with non-zero code ${input.unityExitCode}.`,
        { taskId: input.taskId, attemptId: input.attemptId, worktreePath: input.worktreePath }
      );
    }

    const label = input.executionLabel.trim();
    if (label.length === 0) {
      throw new GuardrailError(
        "GRD_INVALID_UNITY_PROVENANCE",
        "Trusted Unity provenance receipt requires a non-empty executionLabel.",
        { taskId: input.taskId, attemptId: input.attemptId }
      );
    }

    const rootCheck = canonicalizeWorktreeRoot(input.worktreePath);
    if (!rootCheck.ok) {
      throw new GuardrailError(
        "GRD_INVALID_UNITY_PROVENANCE",
        rootCheck.reason,
        { taskId: input.taskId, attemptId: input.attemptId, worktreePath: input.worktreePath }
      );
    }
    const realRoot = rootCheck.canonicalRoot;

    const outputs: TrustedUnityOutputEntry[] = [];
    const seen = new Set<string>();

    for (const rawPath of input.affectedPaths) {
      const lexical = validateConcreteRelativePath(rawPath);
      if (lexical.normalized === null) {
        const firstViolation = lexical.violations[0];
        const errorCode =
          firstViolation !== undefined
            ? mapViolationToErrorCode(firstViolation)
            : "GRD_INVALID_UNITY_PROVENANCE";
        throw new GuardrailError(
          errorCode,
          firstViolation?.message ?? `Invalid Unity output path "${rawPath}".`,
          { taskId: input.taskId, attemptId: input.attemptId, rejectedPaths: [rawPath] }
        );
      }

      const normalized = lexical.normalized;
      if (!isUnitySerializedYamlPath(normalized) && !isUnityMetaPath(normalized)) {
        throw new GuardrailError(
          "GRD_INVALID_UNITY_PROVENANCE",
          `Trusted Unity receipt may record only .unity, .prefab, or .meta outputs (received "${rawPath}").`,
          { taskId: input.taskId, rejectedPaths: [rawPath] }
        );
      }

      const key = normalizePathKey(normalized);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      const inspection = inspectPathInCanonicalWorktree(realRoot, normalized);
      if (!inspection.safe) {
        const firstViolation = inspection.violations[0]!;
        throw new GuardrailError(
          mapViolationToErrorCode(firstViolation),
          firstViolation.message,
          { taskId: input.taskId, attemptId: input.attemptId, rejectedPaths: [normalized] }
        );
      }

      let changeKind: UnityOutputChangeKind;
      let sha256: string | null;

      if (inspection.existsOnDisk) {
        if (inspection.leafKind !== "file" || inspection.canonicalAbsolutePath === null) {
          throw new GuardrailError(
            "GRD_UNITY_OUTPUT_TAMPERED",
            `Unity output "${normalized}" must be a regular non-symlink file (found ${inspection.leafKind}).`,
            { taskId: input.taskId, attemptId: input.attemptId, rejectedPaths: [normalized] }
          );
        }
        const hashResult = safeSha256RegularFile(inspection.canonicalAbsolutePath, normalized);
        if (!hashResult.ok) {
          throw new GuardrailError(
            mapViolationToErrorCode(hashResult.violation),
            hashResult.violation.message,
            { taskId: input.taskId, attemptId: input.attemptId, rejectedPaths: [normalized] }
          );
        }
        changeKind = "modified";
        sha256 = hashResult.sha256;
      } else {
        changeKind = "deleted";
        sha256 = null;
      }

      outputs.push({ path: normalized, changeKind, sha256 });
    }

    const unsignedReceipt: Omit<TrustedUnityOperationReceipt, "attestationMac"> = {
      receiptId: randomUUID(),
      taskId: input.taskId,
      attemptId: input.attemptId,
      specRevisionId: input.specRevisionId,
      worktreePath: realRoot,
      operationKind: input.operationKind,
      executionLabel: label,
      unityExitCode: 0,
      recordedAt: new Date().toISOString(),
      outputs
    };

    const attestationMac = this.#signPayload(canonicalReceiptPayload(unsignedReceipt));
    return { ...unsignedReceipt, attestationMac };
  }

  public verifyReceiptSignature(
    receipt: TrustedUnityOperationReceipt,
    expectedBinding: {
      readonly taskId: string;
      readonly attemptId: string;
      readonly specRevisionId: string;
      readonly worktreePath: string;
    }
  ): { readonly valid: boolean; readonly reason?: string } {
    if (receipt.unityExitCode !== 0) {
      return { valid: false, reason: "Receipt does not record Unity exit code 0." };
    }
    if (
      receipt.taskId !== expectedBinding.taskId ||
      receipt.attemptId !== expectedBinding.attemptId ||
      receipt.specRevisionId !== expectedBinding.specRevisionId ||
      normalizeWorktreeKey(receipt.worktreePath) !==
        normalizeWorktreeKey(expectedBinding.worktreePath)
    ) {
      return {
        valid: false,
        reason: "Receipt task/attempt/revision/worktree binding does not match current execution."
      };
    }

    const { attestationMac, ...unsigned } = receipt;
    if (typeof attestationMac !== "string" || !/^[a-f0-9]{64}$/i.test(attestationMac)) {
      return { valid: false, reason: "Receipt attestation MAC is missing or malformed." };
    }

    const expectedMac = this.#signPayload(canonicalReceiptPayload(unsigned));
    const providedBuf = Buffer.from(attestationMac.toLowerCase(), "hex");
    const expectedBuf = Buffer.from(expectedMac, "hex");
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return {
        valid: false,
        reason:
          "Receipt HMAC attestation failed: untrusted or worker-forged Unity provenance rejected."
      };
    }

    return { valid: true };
  }

  /**
   * Validates unknown receipt objects against the authoritative `TrustedUnityOperationReceipt`
   * contract AND verifies their Control-Plane HMAC signature and task/attempt/spec/worktree
   * binding. Fails closed (`ok: false`) if any provided receipt is malformed or forged.
   */
  public validateAndVerifyReceipts(
    candidates: readonly unknown[],
    expectedBinding: {
      readonly taskId: string;
      readonly attemptId: string;
      readonly specRevisionId: string;
      readonly worktreePath: string;
    }
  ): {
    readonly ok: boolean;
    readonly receipts: readonly TrustedUnityOperationReceipt[];
    readonly rejectedReasons: readonly string[];
  } {
    const receipts: TrustedUnityOperationReceipt[] = [];
    const rejectedReasons: string[] = [];

    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (!isTrustedUnityOperationReceipt(candidate)) {
        rejectedReasons.push(
          `Receipt[${i}] does not conform to TrustedUnityOperationReceipt contract (missing or invalid fields/attestationMac).`
        );
        continue;
      }
      const sigCheck = this.verifyReceiptSignature(candidate, expectedBinding);
      if (!sigCheck.valid) {
        rejectedReasons.push(
          `Receipt[${i}] ("${candidate.receiptId}") failed Control-Plane provenance verification: ${sigCheck.reason ?? "invalid signature"}`
        );
        continue;
      }
      receipts.push(candidate);
    }

    return {
      ok: rejectedReasons.length === 0,
      receipts,
      rejectedReasons
    };
  }

  /**
   * Verifies that a `.unity`, `.prefab`, or `.meta` change in `worktreePath` matches
   * a valid signed Control-Plane Unity receipt AND that its current canonical regular-file
   * bytes on disk match the post-Unity SHA-256 recorded in the receipt (blocking post-Unity
   * worker YAML edits, symlink/junction substitution, and directory replacement).
   */
  public verifyUnityChangedPath(input: {
    readonly worktreePath: string;
    readonly normalizedPath: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly specRevisionId: string;
    readonly receipts: readonly TrustedUnityOperationReceipt[];
  }): { readonly trusted: boolean; readonly violation?: GuardrailViolation } {
    const lexical = validateConcreteRelativePath(input.normalizedPath);
    if (lexical.normalized === null) {
      return {
        trusted: false,
        violation: lexical.violations[0] ?? {
          code: "GRD_PATH_INVALID",
          path: input.normalizedPath,
          message: `Invalid normalized path "${input.normalizedPath}" passed to Unity provenance verification.`
        }
      };
    }

    const normalizedPath = lexical.normalized;
    const isYaml = isUnitySerializedYamlPath(normalizedPath);
    const isMeta = isUnityMetaPath(normalizedPath);
    if (!isYaml && !isMeta) {
      return { trusted: true };
    }

    const targetKey = normalizePathKey(normalizedPath);
    let matchedOutput: TrustedUnityOutputEntry | undefined;

    for (const receipt of input.receipts) {
      const sigCheck = this.verifyReceiptSignature(receipt, {
        taskId: input.taskId,
        attemptId: input.attemptId,
        specRevisionId: input.specRevisionId,
        worktreePath: input.worktreePath
      });
      if (!sigCheck.valid) {
        // Check if this invalid receipt tried to claim the target path -> explicit invalid provenance.
        const claimsPath = receipt.outputs.some((o) => normalizePathKey(o.path) === targetKey);
        if (claimsPath) {
          return {
            trusted: false,
            violation: {
              code: "GRD_INVALID_UNITY_PROVENANCE",
              path: normalizedPath,
              message: `Rejected untrusted Unity provenance for "${normalizedPath}": ${sigCheck.reason ?? "invalid signature"}.`
            }
          };
        }
        continue;
      }

      // Later valid receipt for the same path supersedes earlier receipts within the same attempt.
      for (const output of receipt.outputs) {
        if (normalizePathKey(output.path) === targetKey) {
          matchedOutput = output;
        }
      }
    }

    if (matchedOutput === undefined) {
      return {
        trusted: false,
        violation: {
          code: isYaml ? "GRD_UNTRUSTED_UNITY_YAML_CHANGE" : "GRD_UNTRUSTED_META_CHANGE",
          path: normalizedPath,
          message: isYaml
            ? `Blocked direct or unverified edit to Unity YAML file "${normalizedPath}": changes to .unity/.prefab require a verified Control-Plane Unity Editor provenance receipt (ADR-08).`
            : `Blocked direct or unverified edit to Unity metadata file "${normalizedPath}": .meta files must be produced by a verified Unity Editor step (ADR-08).`
        }
      };
    }

    const rootCheck = canonicalizeWorktreeRoot(input.worktreePath);
    if (!rootCheck.ok) {
      return {
        trusted: false,
        violation: {
          code: "GRD_PATH_VERIFICATION_FAILED",
          path: normalizedPath,
          message: rootCheck.reason
        }
      };
    }

    const inspection = inspectPathInCanonicalWorktree(rootCheck.canonicalRoot, normalizedPath);
    if (!inspection.safe) {
      return {
        trusted: false,
        violation: inspection.violations[0] ?? {
          code: "GRD_PATH_VERIFICATION_FAILED",
          path: normalizedPath,
          message: `Canonical path verification failed for Unity output "${normalizedPath}".`
        }
      };
    }

    if (matchedOutput.changeKind === "deleted" || matchedOutput.sha256 === null) {
      if (inspection.existsOnDisk) {
        return {
          trusted: false,
          violation: {
            code: "GRD_UNITY_OUTPUT_TAMPERED",
            path: normalizedPath,
            message: `Path "${normalizedPath}" exists on disk (${inspection.leafKind}) despite Unity provenance receipt recording deletion.`
          }
        };
      }
      return { trusted: true };
    }

    if (!inspection.existsOnDisk) {
      return {
        trusted: false,
        violation: {
          code: "GRD_UNITY_OUTPUT_TAMPERED",
          path: normalizedPath,
          message: `File "${normalizedPath}" recorded in Unity provenance receipt is missing on disk.`
        }
      };
    }

    if (inspection.leafKind !== "file" || inspection.canonicalAbsolutePath === null) {
      return {
        trusted: false,
        violation: {
          code: "GRD_UNITY_OUTPUT_TAMPERED",
          path: normalizedPath,
          message: `Unity output "${normalizedPath}" was replaced by a ${inspection.leafKind === "directory" ? "directory" : "non-regular special file"} (expected regular file).`
        }
      };
    }

    const hashResult = safeSha256RegularFile(inspection.canonicalAbsolutePath, normalizedPath);
    if (!hashResult.ok) {
      return {
        trusted: false,
        violation: hashResult.violation
      };
    }

    if (hashResult.sha256 !== matchedOutput.sha256) {
      return {
        trusted: false,
        violation: {
          code: "GRD_UNITY_OUTPUT_TAMPERED",
          path: normalizedPath,
          message: `Post-Unity tampering detected on "${normalizedPath}": disk SHA-256 (${hashResult.sha256}) does not match signed Unity provenance receipt (${matchedOutput.sha256}).`
        }
      };
    }

    return { trusted: true };
  }
}
