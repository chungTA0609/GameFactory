import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { GuardrailError } from "./errors.js";
import { isUnityMetaPath, isUnitySerializedYamlPath } from "./path-guard.js";
import type {
  GuardrailViolation,
  IssueTrustedUnityReceiptInput,
  TrustedUnityOperationReceipt,
  TrustedUnityOutputEntry,
  UnityOutputChangeKind
} from "./types.js";

function normalizeWorktreeKey(worktreePath: string): string {
  const abs = existsSync(worktreePath)
    ? realpathSync.native(resolve(worktreePath))
    : resolve(worktreePath);
  const cleaned = abs.replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function normalizePathKey(repoRelativePath: string): string {
  const cleaned = repoRelativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function sha256FileBytes(absPath: string): string {
  const bytes = readFileSync(absPath);
  return createHash("sha256").update(bytes).digest("hex");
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
 *   the exact post-Unity file bytes on disk.
 * - Verification checks BOTH the HMAC signature (preventing worker self-attestation)
 *   AND the live file SHA-256 on disk (catching post-Unity manual/worker YAML tampering).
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

    const realRoot = realpathSync.native(resolve(input.worktreePath));
    const outputs: TrustedUnityOutputEntry[] = [];
    const seen = new Set<string>();

    for (const rawPath of input.affectedPaths) {
      const normalized = rawPath.replaceAll("\\", "/").replace(/^\.\//, "");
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

      const absPath = resolve(realRoot, normalized);
      const rel = relative(realRoot, absPath);
      if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
        throw new GuardrailError(
          "GRD_PATH_OUTSIDE_REPO",
          `Unity output "${rawPath}" escapes worktree "${realRoot}".`,
          { taskId: input.taskId, rejectedPaths: [rawPath] }
        );
      }

      let changeKind: UnityOutputChangeKind;
      let sha256: string | null;

      if (existsSync(absPath)) {
        const stat = lstatSync(absPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new GuardrailError(
            "GRD_SYMLINK_FORBIDDEN",
            `Unity output "${normalized}" must be a regular non-symlink file.`,
            { taskId: input.taskId, rejectedPaths: [normalized] }
          );
        }
        const realFile = realpathSync.native(absPath);
        const relReal = relative(realRoot, realFile);
        if (relReal.length === 0 || relReal.startsWith("..") || isAbsolute(relReal)) {
          throw new GuardrailError(
            "GRD_PATH_OUTSIDE_REPO",
            `Unity output "${normalized}" resolves outside worktree "${realRoot}".`,
            { taskId: input.taskId, rejectedPaths: [normalized] }
          );
        }
        changeKind = "modified";
        sha256 = sha256FileBytes(absPath);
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
   * Verifies that a `.unity`, `.prefab`, or `.meta` change in `worktreePath` matches
   * a valid signed Control-Plane Unity receipt AND that its current bytes on disk match
   * the post-Unity SHA-256 recorded in the receipt (blocking post-Unity worker YAML edits).
   */
  public verifyUnityChangedPath(input: {
    readonly worktreePath: string;
    readonly normalizedPath: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly specRevisionId: string;
    readonly receipts: readonly TrustedUnityOperationReceipt[];
  }): { readonly trusted: boolean; readonly violation?: GuardrailViolation } {
    const isYaml = isUnitySerializedYamlPath(input.normalizedPath);
    const isMeta = isUnityMetaPath(input.normalizedPath);
    if (!isYaml && !isMeta) {
      return { trusted: true };
    }

    const targetKey = normalizePathKey(input.normalizedPath);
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
              path: input.normalizedPath,
              message: `Rejected untrusted Unity provenance for "${input.normalizedPath}": ${sigCheck.reason ?? "invalid signature"}.`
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
          path: input.normalizedPath,
          message: isYaml
            ? `Blocked direct or unverified edit to Unity YAML file "${input.normalizedPath}": changes to .unity/.prefab require a verified Control-Plane Unity Editor provenance receipt (ADR-08).`
            : `Blocked direct or unverified edit to Unity metadata file "${input.normalizedPath}": .meta files must be produced by a verified Unity Editor step (ADR-08).`
        }
      };
    }

    const realRoot = realpathSync.native(resolve(input.worktreePath));
    const absPath = resolve(realRoot, input.normalizedPath);
    const exists = existsSync(absPath);

    if (matchedOutput.changeKind === "deleted" || matchedOutput.sha256 === null) {
      if (exists) {
        return {
          trusted: false,
          violation: {
            code: "GRD_UNITY_OUTPUT_TAMPERED",
            path: input.normalizedPath,
            message: `File "${input.normalizedPath}" exists on disk despite Unity provenance receipt recording deletion.`
          }
        };
      }
      return { trusted: true };
    }

    if (!exists) {
      return {
        trusted: false,
        violation: {
          code: "GRD_UNITY_OUTPUT_TAMPERED",
          path: input.normalizedPath,
          message: `File "${input.normalizedPath}" recorded in Unity provenance receipt is missing on disk.`
        }
      };
    }

    const actualSha256 = sha256FileBytes(absPath);
    if (actualSha256 !== matchedOutput.sha256) {
      return {
        trusted: false,
        violation: {
          code: "GRD_UNITY_OUTPUT_TAMPERED",
          path: input.normalizedPath,
          message: `Post-Unity tampering detected on "${input.normalizedPath}": disk SHA-256 (${actualSha256}) does not match signed Unity provenance receipt (${matchedOutput.sha256}).`
        }
      };
    }

    return { trusted: true };
  }
}
